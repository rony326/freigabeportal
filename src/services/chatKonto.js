// Chat-Zugang: Einladung, Status, Testnachricht — Etappe 1: GUID.
import { fetchPersonById } from './churchtools.js';
import { setzeCtGuid } from '../db/personenRepo.js';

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
