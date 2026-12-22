// Chat-Zugang: GUID, Einladung, Beitrittsstatus, Testnachricht.
import { fetchPersonById } from './churchtools.js';
import { setzeCtGuid } from '../db/personenRepo.js';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { getChatRaum, speichereChatRaum } from '../db/chatRepo.js';
import { ChatTransportFehler, matrixIdFuer } from './chatTransport.js';
import { schreibeChatAudit } from './chatAudit.js';

const MAX_AKTIVE_PRO_LAUF = 50;
const TESTTEXT = 'Testnachricht vom Freigabeportal: Der Chat funktioniert.';

/**
 * Holt die ChurchTools-GUID einer Person (über das Sync-Dienstkonto; `config` ist die Gesamtkonfiguration) und speichert sie in `personen.ct_guid`.
 * Wirft nie: bei ChurchTools-Fehler (und im Testmodus, wo es keine GUID gibt) kommt `null`.
 * @returns {Promise<string|null>} GUID in Kleinbuchstaben
 */
export async function ladeCtGuid(db, config, personId) {
  try {
    const profil = await fetchPersonById(config.churchtools, config.churchtools.syncServiceToken, personId);
    if (!profil?.guid) return null;
    setzeCtGuid(db, personId, profil.guid);
    return db.prepare('SELECT ct_guid FROM personen WHERE churchtools_person_id = ?').get(String(personId))?.ct_guid ?? null;
  } catch {
    return null;
  }
}

/** Chat ist nutzbar: Admin-Schalter an und Matrix konfiguriert. */
export function chatVerfuegbar(db, config) {
  return getConfigValue(db, 'chat_aktiv') === '1' && Boolean(config?.matrix);
}

function guidVon(db, personId) {
  return db.prepare('SELECT ct_guid FROM personen WHERE churchtools_person_id = ?').get(String(personId))?.ct_guid ?? null;
}

// Kurzer, token- und URL-freier Fehlertext für die Anzeige.
function fehlerText(e) {
  if (e instanceof ChatTransportFehler) return `${e.code}: ${e.message}`;
  return 'Unerwarteter Fehler beim Chat-Aufruf';
}

function merkeFehler(db, personId, text, extra = {}) {
  speichereChatRaum(db, personId, { ...extra, letzter_fehler: text, letzter_fehler_am: new Date().toISOString() });
}

/**
 * Lädt die Person in einen Direktraum ein (legt den Raum nur an, wenn noch keiner existiert).
 * @returns {Promise<{status: string}>}
 */
export async function aktiviereChat(db, config, transport, personId) {
  let guid = guidVon(db, personId);
  if (!guid) guid = await ladeCtGuid(db, config, personId);
  if (!guid) {
    merkeFehler(db, personId, 'ChurchTools-GUID der Person konnte nicht ermittelt werden', { status: 'fehler' });
    return { status: 'fehler' };
  }
  try {
    const raum = getChatRaum(db, personId);
    let raumId = raum?.raum_id ?? null;
    if (!raumId) {
      ({ raumId } = await transport.legeDirektraumAn(matrixIdFuer(config.matrix, guid)));
    }
    speichereChatRaum(db, personId, {
      status: 'eingeladen', raum_id: raumId, eingeladen_am: new Date().toISOString(), letzter_fehler: null, letzter_fehler_am: null,
    });
    schreibeChatAudit(db, personId, 'chat_aktiviert', { status: 'eingeladen' });
    return { status: 'eingeladen' };
  } catch (e) {
    merkeFehler(db, personId, fehlerText(e), { status: 'fehler' });
    schreibeChatAudit(db, personId, 'chat_aktiviert', { status: 'fehler' });
    return { status: 'fehler' };
  }
}

/**
 * Prüft den Beitrittsstatus eines eingeladenen/aktiven Raums und aktualisiert den Zustand.
 * Transportfehler lassen den Zustand unverändert (nur `letzter_fehler`).
 * @returns {Promise<string>} aktueller Status
 */
export async function aktualisiereBeitritt(db, config, transport, personId) {
  const raum = getChatRaum(db, personId);
  if (!raum || !raum.raum_id || !['eingeladen', 'aktiv'].includes(raum.status)) return raum?.status ?? 'nicht_eingeladen';
  const jetzt = new Date().toISOString();
  const guid = guidVon(db, personId);
  if (!guid) {
    merkeFehler(db, personId, 'ChurchTools-GUID der Person fehlt', { letzter_check_am: jetzt });
    return raum.status;
  }
  try {
    const m = await transport.beitrittsStatus(raum.raum_id, matrixIdFuer(config.matrix, guid));
    if (m === 'join') {
      speichereChatRaum(db, personId, {
        status: 'aktiv', aktiv_seit: raum.status === 'aktiv' ? raum.aktiv_seit : jetzt, letzter_fehler: null, letzter_fehler_am: null, letzter_check_am: jetzt,
      });
      return 'aktiv';
    }
    if (m === 'leave' || m === 'unbekannt') {
      speichereChatRaum(db, personId, {
        status: 'nicht_eingeladen', raum_id: null, aktiv_seit: null, letzter_check_am: jetzt,
        letzter_fehler: 'Chat-Raum nicht mehr vorhanden oder verlassen', letzter_fehler_am: jetzt,
      });
      schreibeChatAudit(db, personId, 'chat_raum_zurueckgesetzt', { grund: m });
      return 'nicht_eingeladen';
    }
    speichereChatRaum(db, personId, { letzter_check_am: jetzt });
    return raum.status;
  } catch (e) {
    merkeFehler(db, personId, fehlerText(e), { letzter_check_am: jetzt });
    return raum.status;
  }
}

// Aktive Räume werden höchstens so oft erneut geprüft (eingeladene jeden Lauf).
const AKTIV_PRUEFABSTAND_MS = 60 * 60 * 1000;

/**
 * Für den Job: prüft alle eingeladenen Räume und je Lauf höchstens 50 aktive, die seit mindestens 60 Minuten nicht mehr
 * geprüft wurden (ältester Check zuerst).
 * @returns {Promise<number>} Anzahl geprüfter Räume
 */
export async function aktualisiereAlleEingeladenen(db, config, transport, { jetzt = Date.now() } = {}) {
  const eingeladene = db.prepare("SELECT person_id FROM chat_raeume WHERE status = 'eingeladen' AND raum_id IS NOT NULL").all();
  const aktive = db.prepare(
    `SELECT person_id FROM chat_raeume WHERE status = 'aktiv' AND raum_id IS NOT NULL AND (letzter_check_am IS NULL OR letzter_check_am <= ?)
     ORDER BY letzter_check_am IS NOT NULL, letzter_check_am ASC LIMIT ?`
  ).all(new Date(jetzt - AKTIV_PRUEFABSTAND_MS).toISOString(), MAX_AKTIVE_PRO_LAUF);
  let n = 0;
  for (const { person_id } of [...eingeladene, ...aktive]) {
    try {
      await aktualisiereBeitritt(db, config, transport, person_id);
    } catch { /* eine Person darf den Lauf nicht abbrechen */ }
    n += 1;
  }
  return n;
}

/** Schickt eine harmlose Testnachricht (nur bei Zustand aktiv). */
export async function sendeTestnachricht(db, config, transport, personId) {
  const raum = getChatRaum(db, personId);
  if (raum?.status !== 'aktiv' || !raum.raum_id) return { ok: false, fehler: 'Der Chat ist noch nicht aktiv (Einladung noch nicht angenommen).' };
  try {
    await transport.sendeText(raum.raum_id, TESTTEXT, `test-${personId}-${Date.now()}`);
    return { ok: true };
  } catch (e) {
    const text = fehlerText(e);
    merkeFehler(db, personId, text);
    return { ok: false, fehler: text };
  }
}
