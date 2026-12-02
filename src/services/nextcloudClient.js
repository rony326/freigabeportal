// Nextcloud-WebDAV-Client für die Vertragsdokumente (docs/vertraege.md). Technisches Konto mit App-Passwort; alle Pfade
// sind relativ zum konfigurierten Basisordner und entstehen nur serverseitig (sichererRelPfad). Zugangsdaten tauchen nie
// in Fehlermeldungen auf (auch nicht die Adresse, die den Benutzernamen enthält). Wird nie überschrieben: putFile sendet
// `If-None-Match: *`, eine vorhandene Datei ergibt den Fehler 'konflikt'.

const STANDARD_TIMEOUT_MS = 10_000;

// code: 'ausfall' (Netz, Timeout, 5xx, Unerwartetes) | 'nicht_gefunden' (404) | 'konflikt' (Datei existiert) | 'abgelehnt' (401/403)
export class NextcloudFehler extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'NextcloudFehler';
    this.code = code;
  }
}

// Prüft einen relativen Pfad (Segmente durch «/» getrennt) und codiert jedes Segment. Wirft bei «..», «.», leeren
// Segmenten, führendem/abschliessendem Schrägstrich, Backslash oder Steuerzeichen.
export function sichererRelPfad(relPfad) {
  const pfad = String(relPfad ?? '');
  // eslint-disable-next-line no-control-regex
  if (!pfad || pfad.includes('\\') || /[\u0000-\u001f\u007f]/.test(pfad)) throw new Error('Ungültiger Pfad');
  const segmente = pfad.split('/');
  if (segmente.some((s) => s === '' || s === '.' || s === '..')) throw new Error('Ungültiger Pfad');
  return segmente.map((s) => encodeURIComponent(s)).join('/');
}

function ohneAnfuehrung(etag) {
  if (!etag) return '';
  return String(etag).replace(/^W\//, '').replace(/^"|"$/g, '');
}

function fehlerFuerStatus(status, aktion) {
  if (status === 401 || status === 403) return new NextcloudFehler('abgelehnt', `Nextcloud hat ${aktion} abgelehnt (HTTP ${status}).`);
  if (status === 404) return new NextcloudFehler('nicht_gefunden', `Nextcloud: ${aktion} – Datei nicht gefunden.`);
  if (status === 412) return new NextcloudFehler('konflikt', `Nextcloud: ${aktion} – Datei existiert bereits.`);
  return new NextcloudFehler('ausfall', `Nextcloud: ${aktion} fehlgeschlagen (HTTP ${status}).`);
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:getetag/><oc:fileid/><d:getcontentlength/></d:prop></d:propfind>`;

function xmlWert(xml, tag) {
  const m = new RegExp(`<(?:[a-z]+:)?${tag}[^>]*>([^<]*)</(?:[a-z]+:)?${tag}>`, 'i').exec(xml);
  if (!m) return null;
  return m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
}

/**
 * @param {{url: string, user: string, appPassword: string, baseFolder: string}} konfig
 * @param {{fetchImpl?: Function, timeoutMs?: number}} [optionen]
 */
export function createNextcloudClient({ url, user, appPassword, baseFolder }, { fetchImpl = fetch, timeoutMs = STANDARD_TIMEOUT_MS } = {}) {
  const basis = String(url).replace(/\/+$/, '');
  const basisPfad = `/remote.php/dav/files/${encodeURIComponent(user)}/${sichererRelPfad(baseFolder)}`;
  const auth = `Basic ${Buffer.from(`${user}:${appPassword}`).toString('base64')}`;

  function adresse(rel) {
    return `${basis}${basisPfad}${rel === '' ? '' : `/${sichererRelPfad(rel)}`}`;
  }

  async function anfrage(methode, rel, { headers = {}, body, aktion }) {
    const ziel = adresse(rel); // wirft bei ungültigem Pfad, bevor etwas gesendet wird
    try {
      return await fetchImpl(ziel, { method: methode, headers: { Authorization: auth, ...headers }, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      // Ursprungsfehler bewusst nicht anhängen: er kann Adresse und Benutzernamen enthalten.
      throw new NextcloudFehler('ausfall', `Nextcloud ist nicht erreichbar (${aktion}).`);
    }
  }

  return {
    // Legt den Basisordner und jede Ebene von `relPfad` an (405 = existiert schon).
    async ensureFolder(relPfad) {
      const segmente = relPfad ? relPfad.split('/') : [];
      sichererRelPfad(relPfad);
      const ebenen = [''];
      for (let i = 1; i <= segmente.length; i += 1) ebenen.push(segmente.slice(0, i).join('/'));
      for (const ebene of ebenen) {
        const res = await anfrage('MKCOL', ebene, { aktion: 'Ordner anlegen' });
        await res.arrayBuffer().catch(() => {});
        if (res.status !== 201 && res.status !== 405) throw fehlerFuerStatus(res.status, 'Ordner anlegen');
      }
    },

    async putFile(relPfad, buffer, mime) {
      const res = await anfrage('PUT', relPfad, { headers: { 'If-None-Match': '*', 'Content-Type': mime }, body: buffer, aktion: 'Hochladen' });
      await res.arrayBuffer().catch(() => {});
      if (res.status !== 201 && res.status !== 204) throw fehlerFuerStatus(res.status, 'Hochladen');
      return { etag: ohneAnfuehrung(res.headers.get('etag')), fileId: res.headers.get('oc-fileid') || null };
    },

    async getFile(relPfad) {
      const res = await anfrage('GET', relPfad, { aktion: 'Lesen' });
      if (res.status !== 200) {
        await res.arrayBuffer().catch(() => {});
        throw fehlerFuerStatus(res.status, 'Lesen');
      }
      let buffer;
      try {
        buffer = Buffer.from(await res.arrayBuffer());
      } catch {
        throw new NextcloudFehler('ausfall', 'Nextcloud: Lesen abgebrochen.');
      }
      return { buffer, etag: ohneAnfuehrung(res.headers.get('etag')) };
    },

    async statFile(relPfad) {
      const res = await anfrage('PROPFIND', relPfad, { headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: PROPFIND_BODY, aktion: 'Prüfen' });
      const xml = await res.text().catch(() => '');
      if (res.status === 404) return null;
      if (res.status !== 207) throw fehlerFuerStatus(res.status, 'Prüfen');
      const groesse = Number(xmlWert(xml, 'getcontentlength'));
      return { etag: ohneAnfuehrung(xmlWert(xml, 'getetag')), fileId: xmlWert(xml, 'fileid'), groesse: Number.isFinite(groesse) ? groesse : 0 };
    },

    async deleteFile(relPfad) {
      const res = await anfrage('DELETE', relPfad, { aktion: 'Löschen' });
      await res.arrayBuffer().catch(() => {});
      if (res.status === 404 || res.status === 204 || res.status === 200) return;
      throw fehlerFuerStatus(res.status, 'Löschen');
    },

    // Verbindungstest: PROPFIND auf den Basisordner.
    async ping() {
      const res = await anfrage('PROPFIND', '', { headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: PROPFIND_BODY, aktion: 'Verbindungstest' });
      await res.arrayBuffer().catch(() => {});
      if (res.status !== 207) throw fehlerFuerStatus(res.status, 'Verbindungstest');
    },
  };
}
