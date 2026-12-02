// Snipe-IT-REST-Client (direkt, ohne n8n; docs/vertraege.md) für die optionale Übertragung von Software-Abos als Lizenzen.
// Nur https; Token als Bearer-Header. Fehlermeldungen enthalten nie den Token und nie die Ursprungsmeldung des Netzwerks.
// Snipe-IT antwortet bei Validierungsfehlern teils mit HTTP 200 und {"status":"error"}: das gilt als 'ungueltig'.

const STANDARD_TIMEOUT_MS = 10_000;

// code: 'ausfall' | 'abgelehnt' (401/403) | 'nicht_gefunden' (404) | 'ungueltig' (Daten abgelehnt)
export class SnipeitFehler extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SnipeitFehler';
    this.code = code;
  }
}

function meldungenText(messages) {
  if (!messages) return '';
  if (typeof messages === 'string') return messages;
  try {
    return Object.entries(messages).map(([feld, texte]) => `${feld}: ${[].concat(texte).join(', ')}`).join('; ');
  } catch {
    return '';
  }
}

export function createSnipeitClient({ url, token }, { fetchImpl = fetch, timeoutMs = STANDARD_TIMEOUT_MS } = {}) {
  if (!/^https:\/\/[^/\s]+/i.test(String(url ?? ''))) throw new Error('Snipe-IT-Adresse muss mit https:// beginnen.');
  if (!token) throw new Error('Snipe-IT-Token fehlt.');
  const basis = String(url).replace(/\/+$/, '');

  async function anfrage(methode, pfad, { body, aktion }) {
    const ziel = new URL(pfad, `${basis}/`);
    let res;
    try {
      res = await fetchImpl(ziel, {
        method: methode,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new SnipeitFehler('ausfall', `Snipe-IT ist nicht erreichbar (${aktion}).`);
    }
    let daten = null;
    try {
      daten = await res.json();
    } catch {
      daten = null;
    }
    if (res.status === 401 || res.status === 403) throw new SnipeitFehler('abgelehnt', `Snipe-IT hat den Zugriff abgelehnt (${aktion}).`);
    if (res.status === 404) throw new SnipeitFehler('nicht_gefunden', `Snipe-IT: nicht gefunden (${aktion}).`);
    if (res.status >= 500 || (res.status >= 300 && res.status !== 422)) throw new SnipeitFehler('ausfall', `Snipe-IT: ${aktion} fehlgeschlagen (HTTP ${res.status}).`);
    if (res.status === 422 || daten?.status === 'error') {
      const text = meldungenText(daten?.messages);
      throw new SnipeitFehler('ungueltig', `Snipe-IT hat die Daten abgelehnt${text ? `: ${text}` : ''}.`);
    }
    return daten ?? {};
  }

  return {
    async ping() {
      await anfrage('GET', 'api/v1/licenses?limit=1', { aktion: 'Verbindungstest' });
    },
    async getLizenz(id) {
      return anfrage('GET', `api/v1/licenses/${encodeURIComponent(Number(id))}`, { aktion: 'Lizenz lesen' });
    },
    async sucheLizenzen(suchtext) {
      const daten = await anfrage('GET', `api/v1/licenses?search=${encodeURIComponent(suchtext)}&limit=50`, { aktion: 'Lizenzen suchen' });
      return Array.isArray(daten.rows) ? daten.rows : [];
    },
    async legeLizenzAn(nutzlast) {
      const daten = await anfrage('POST', 'api/v1/licenses', { body: nutzlast, aktion: 'Lizenz anlegen' });
      const id = daten.payload?.id;
      if (!id) throw new SnipeitFehler('ungueltig', 'Snipe-IT hat keine Lizenz-ID geliefert.');
      return { id: Number(id) };
    },
    async aktualisiereLizenz(id, nutzlast) {
      await anfrage('PUT', `api/v1/licenses/${encodeURIComponent(Number(id))}`, { body: nutzlast, aktion: 'Lizenz aktualisieren' });
      return { id: Number(id) };
    },
    async sucheHersteller(name) {
      const daten = await anfrage('GET', `api/v1/manufacturers?search=${encodeURIComponent(name)}&limit=50`, { aktion: 'Hersteller suchen' });
      return Array.isArray(daten.rows) ? daten.rows : [];
    },
  };
}
