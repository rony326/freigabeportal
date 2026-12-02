// Vertragsverwaltung: wer was darf (Spec «Zugriffsmodell auf /vertraege»). Verwaltung = Recht `vertraege_verwalten`
// (Superadmin über die Gruppenrechte, andere per Gruppe oder Einzelrecht); Eigentümer sehen und pflegen nur ihre Verträge.
import { personHasPermission } from '../middleware/permissions.js';

export function kannVerwalten(db, config, person) {
  return personHasPermission(db, config, person, 'vertraege_verwalten');
}

export function kannSehen(db, config, person, vertrag) {
  if (!person || !vertrag) return false;
  if (String(vertrag.eigentuemer_person_id) === String(person.churchtools_person_id)) return true;
  return kannVerwalten(db, config, person);
}

export const kannNeuAnlegen = kannVerwalten;
export const kannEigentuemerWechseln = kannVerwalten;
export const kannLoeschen = kannVerwalten;

// Aktive Personen mit Verwaltungsrecht (Empfänger der Eskalation bzw. Ersatzempfänger der Erinnerung).
export function personenMitVerwaltungsrecht(db, config) {
  return db.prepare('SELECT * FROM personen WHERE aktiv = 1 ORDER BY nachname, vorname').all()
    .map((row) => ({ ...row, gruppen: JSON.parse(row.gruppen) }))
    .filter((person) => kannVerwalten(db, config, person));
}
