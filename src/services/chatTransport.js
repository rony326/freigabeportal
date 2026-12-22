// Transport für Chat-Benachrichtigungen (Matrix-Homeserver von ChurchTools). Zwei Varianten mit derselben Schnittstelle:
// Matrix (echter HTTP-Aufruf) und In-Memory (Tests, Testmodus – nie ein Aufruf nach aussen).
// Der Zugriffstoken steht nur im Authorization-Header und nie in Fehlermeldungen oder URLs.

const MATRIX_FETCH_TIMEOUT_MS = 15000;

// Fehler eines Transport-Aufrufs. `dauerhaft`: Wiederholen ist sinnlos (z. B. M_FORBIDDEN);
// `retryNachMs`: vom Server gewünschte Wartezeit (HTTP 429).
export class ChatTransportFehler extends Error {
  constructor(message, { code = 'M_UNBEKANNT', dauerhaft = false, retryNachMs = null } = {}) {
    super(message);
    this.name = 'ChatTransportFehler';
    this.code = code;
    this.dauerhaft = dauerhaft;
    this.retryNachMs = retryNachMs;
  }
}

// Matrix-ID aus der ChurchTools-GUID abgeleitet (nie gespeichert).
export function matrixIdFuer(matrixConfig, guid) {
  if (!guid || typeof guid !== 'string' || !guid.trim()) return null;
  return `@ct_${guid.trim().toLowerCase()}:${matrixConfig.serverName}`;
}

const DAUERHAFTE_CODES = new Set(['M_FORBIDDEN', 'M_NOT_FOUND']);

export function createMatrixTransport(matrixConfig, { fetchFn = fetch, timeoutMs = MATRIX_FETCH_TIMEOUT_MS } = {}) {
  const basis = new URL(matrixConfig.homeserverUrl);

  // Ein Aufruf; Fehler werden in ChatTransportFehler übersetzt (ohne Token/URL in der Meldung).
  async function aufruf(methode, pfad, body, { notFoundOk = false } = {}) {
    const url = new URL(pfad, basis);
    let antwort;
    try {
      antwort = await fetchFn(url, {
        method: methode,
        headers: { Authorization: `Bearer ${matrixConfig.botAccessToken}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const zeitlimit = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new ChatTransportFehler(zeitlimit ? 'Matrix: Zeitüberschreitung' : 'Matrix: Verbindung fehlgeschlagen', { code: zeitlimit ? 'ZEITLIMIT' : 'NETZ' });
    }
    if (antwort.ok) {
      try {
        return (await antwort.json()) ?? {};
      } catch {
        // Leerer/kein JSON-Body oder Abbruch beim Lesen (z. B. Proxy-Seite): wiederholbar.
        throw new ChatTransportFehler('Matrix: ungültige Antwort', { code: 'M_BAD_RESPONSE' });
      }
    }
    if (notFoundOk && antwort.status === 404) return null;
    let daten = {};
    try { daten = (await antwort.json()) ?? {}; } catch { /* kein JSON */ }
    const code = typeof daten.errcode === 'string' ? daten.errcode : `HTTP_${antwort.status}`;
    throw new ChatTransportFehler(`Matrix: Anfrage fehlgeschlagen (${antwort.status} ${code})`, {
      code,
      dauerhaft: DAUERHAFTE_CODES.has(code),
      retryNachMs: antwort.status === 429 && Number.isFinite(daten.retry_after_ms) ? daten.retry_after_ms : null,
    });
  }

  return {
    async legeDirektraumAn(matrixId) {
      const d = await aufruf('POST', '/_matrix/client/v3/createRoom', {
        is_direct: true, preset: 'trusted_private_chat', invite: [matrixId],
      });
      if (typeof d.room_id !== 'string' || !d.room_id) throw new ChatTransportFehler('Matrix: ungültige Antwort', { code: 'M_BAD_RESPONSE' });
      return { raumId: d.room_id };
    },
    async sendeText(raumId, text, txnId) {
      const pfad = `/_matrix/client/v3/rooms/${encodeURIComponent(raumId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
      const d = await aufruf('PUT', pfad, { msgtype: 'm.text', body: text });
      if (typeof d.event_id !== 'string' || !d.event_id) throw new ChatTransportFehler('Matrix: ungültige Antwort', { code: 'M_BAD_RESPONSE' });
      return { eventId: d.event_id };
    },
    async beitrittsStatus(raumId, matrixId) {
      const pfad = `/_matrix/client/v3/rooms/${encodeURIComponent(raumId)}/state/m.room.member/${encodeURIComponent(matrixId)}`;
      const d = await aufruf('GET', pfad, undefined, { notFoundOk: true });
      return ['invite', 'join', 'leave'].includes(d?.membership) ? d.membership : 'unbekannt';
    },
  };
}

// In-Memory-Transport für Tests und Testmodus. `verhalten.<methode>(...args)` darf einen Fehler zurückgeben/werfen
// (Rückgabe eines Error wird geworfen) oder bei beitrittsStatus einen Status liefern.
export function createMemoryTransport({ verhalten = {} } = {}) {
  let zaehler = 0;
  const gesendet = [];
  async function pruefe(name, ...args) {
    const r = await verhalten[name]?.(...args);
    if (r instanceof Error) throw r;
    return r;
  }
  return {
    gesendet,
    async legeDirektraumAn(matrixId) {
      await pruefe('legeDirektraumAn', matrixId);
      zaehler += 1;
      return { raumId: `!raum${zaehler}:memory` };
    },
    async sendeText(raumId, text, txnId) {
      await pruefe('sendeText', raumId, text, txnId);
      gesendet.push({ raumId, text });
      return { eventId: `$ereignis${gesendet.length}:memory` };
    },
    async beitrittsStatus(raumId, matrixId) {
      return (await pruefe('beitrittsStatus', raumId, matrixId)) ?? 'join';
    },
  };
}

// Wählt den Transport: null ohne Matrix-Konfiguration, im Testmodus In-Memory (kein Aufruf nach aussen).
export function erzeugeChatTransport(config) {
  if (!config?.matrix) return null;
  if (config.testmodus) return createMemoryTransport();
  return createMatrixTransport(config.matrix);
}
