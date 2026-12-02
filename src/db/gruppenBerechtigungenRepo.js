// Rechte pro ChurchTools-Gruppe (Tabelle `gruppen_berechtigungen`); Verwaltung unter Admin → Gruppenrechte.
// Der Katalog gültiger Rechte steht in services/berechtigungKatalog.js, Modell: docs/auth-und-rechte.md.

import { GRUPPEN, GRANTABLE_BERECHTIGUNGEN, FESTE_RECHTE, startwerteFuerGruppe } from '../services/berechtigungKatalog.js';

// Wirft bei einer Gruppe, die der Katalog nicht kennt.
function pruefeGruppe(gruppe) {
  if (!GRUPPEN.includes(gruppe)) throw new Error(`Unbekannte Gruppe: ${gruppe}`);
}

// Rechte einer Gruppe, alphabetisch.
export function listGruppenBerechtigungen(db, gruppe) {
  return db.prepare('SELECT berechtigung FROM gruppen_berechtigungen WHERE gruppe = ? ORDER BY berechtigung').all(gruppe).map((r) => r.berechtigung);
}

// @returns {Object<string, string[]>} Gruppe → Rechte (alle bekannten Gruppen, auch leere)
export function listAlleGruppenBerechtigungen(db) {
  const alle = Object.fromEntries(GRUPPEN.map((g) => [g, []]));
  for (const row of db.prepare('SELECT gruppe, berechtigung FROM gruppen_berechtigungen ORDER BY berechtigung').all()) {
    if (alle[row.gruppe]) alle[row.gruppe].push(row.berechtigung);
  }
  return alle;
}

// Ersetzt die Rechte einer Gruppe. Gespeichert werden nur vergebbare Rechte; das feste Recht
// (gruppenrechte_verwalten) steht immer und ausschliesslich bei superadmin.
export function setGruppenBerechtigungen(db, gruppe, berechtigungen) {
  pruefeGruppe(gruppe);
  const gueltig = new Set(berechtigungen.filter((b) => GRANTABLE_BERECHTIGUNGEN.includes(b)));
  if (gruppe === 'superadmin') for (const recht of FESTE_RECHTE) gueltig.add(recht);
  // Läuft schon eine Transaktion (z. B. Rechteänderung + Audit in der Route), gehört die Änderung dazu.
  const eigene = !db.isTransaction;
  if (eigene) db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM gruppen_berechtigungen WHERE gruppe = ?').run(gruppe);
    const insert = db.prepare('INSERT INTO gruppen_berechtigungen (gruppe, berechtigung) VALUES (?, ?)');
    for (const recht of gueltig) insert.run(gruppe, recht);
    if (eigene) db.exec('COMMIT');
  } catch (err) {
    if (eigene && db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

// Einmalig: Startwerte = Verhalten vor Einführung der Gruppenrechte. Ob schon initialisiert wurde,
// zeigt die Tabelle selbst: Superadmin behält das feste Recht immer, ein leerer Bestand heisst also
// «noch nie gesetzt». (Ein Kennzeichen in admin_config wäre per Trigger auditiert und würde bei
// jeder neuen Datenbank ein Audit-Ereignis erzeugen.)
export function seedGruppenBerechtigungen(db) {
  if (db.prepare('SELECT 1 FROM gruppen_berechtigungen LIMIT 1').get()) return;
  for (const gruppe of GRUPPEN) setGruppenBerechtigungen(db, gruppe, startwerteFuerGruppe(gruppe));
}

// Nachträglich eingeführtes Recht für bestehende Installationen: seedGruppenBerechtigungen läuft nur auf
// einer leeren Tabelle, ein neues Recht würde bestehenden Superadmins sonst fehlen. Idempotent; entzieht
// Admin → Gruppenrechte das Recht später wieder, kommt es beim nächsten Start zurück (Superadmin = alles).
export function ergaenzeSuperadminRecht(db, recht) {
  db.prepare("INSERT OR IGNORE INTO gruppen_berechtigungen (gruppe, berechtigung) VALUES ('superadmin', ?)").run(recht);
}
