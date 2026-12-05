// Der Ferienmodus ist rein additiv (siehe docs/superpowers/specs/2026-09-07-ferienmodus-design.md): an jobs/konten wird nie etwas
// umgehängt. "Aktiv" wird immer gegen das heutige Datum berechnet und nie als eigenes Flag gespeichert — es braucht keinen Cron-Job, der
// es wieder ausschaltet. Eine Person trägt Zeitraum (von/bis) und Stellvertreter:in ein (Seite /ferienmodus); Mails und Berechtigungen
// der vertretenen Person gelten dann zusätzlich für die Stellvertretung.
//
// Mit einem zweiten Join auf personen (Alias "stellvertreter") wird verlangt, dass die gewählte Stellvertretung noch aktiv = 1 ist —
// jeder andere Rollenträger-Pfad in diesem Code (z. B. listActivePersons, listVertretungsKandidaten) wendet denselben Filter an. Ohne
// ihn bekäme eine Stellvertretung, die die Organisation verlässt und vom nächtlichen Sync deaktiviert wird, weiter Benachrichtigungsmails
// und könnte weiter als Vertretung handeln, solange das Datumsfenster der abwesenden Person läuft. Das aktiv-Flag der abwesenden Person
// (personId) wird bewusst NICHT geprüft — das ist eine davon unabhängige Frage, die dieser Helfer auch nie beantwortet hat.
// @returns {string|null} id der aktiven Stellvertretung oder null
export function getAktivenVertreter(db, personId) {
  const row = db
    .prepare(
      `SELECT p.ferienmodus_von, p.ferienmodus_bis, p.ferienmodus_stellvertreter_id
       FROM personen p
       JOIN personen stellvertreter ON stellvertreter.churchtools_person_id = p.ferienmodus_stellvertreter_id
       WHERE p.churchtools_person_id = ? AND stellvertreter.aktiv = 1`
    )
    .get(personId);
  if (!row || !row.ferienmodus_stellvertreter_id || !row.ferienmodus_von || !row.ferienmodus_bis) return null;
  const heute = new Date().toISOString().slice(0, 10);
  if (heute < row.ferienmodus_von || heute > row.ferienmodus_bis) return null;
  return row.ferienmodus_stellvertreter_id;
}

// true, wenn `kandidatId` heute die aktive Stellvertretung der Person ist.
export function istAktiveVertretungFuer(db, kandidatId, urspruenglichePersonId) {
  if (!kandidatId || !urspruenglichePersonId) return false;
  return getAktivenVertreter(db, urspruenglichePersonId) === kandidatId;
}

// --- Sperre gegen Vertretungen, die ins Leere laufen (Prüfbericht 2026-12-05) ---
// Die Vertretung wird immer nur einen Schritt weit aufgelöst (getAktivenVertreter): Ist die Stellvertretung im selben Zeitraum
// selbst abwesend, bleibt die Arbeit liegen, ohne dass es jemand merkt — auch wenn sich zwei Personen gegenseitig eintragen.
// Deshalb wird beim Speichern (routes/ferienmodus.js) in beide Richtungen geprüft. Zwei Zeiträume überschneiden sich, sobald sie
// einen gemeinsamen Tag haben (Vergleich der ISO-Datumstexte wie oben).

// Eingetragene Abwesenheit der Person, die sich mit von..bis überschneidet.
// @returns {{von: string, bis: string}|null}
export function abwesenheitImZeitraum(db, personId, von, bis) {
  const row = db
    .prepare(
      `SELECT ferienmodus_von AS von, ferienmodus_bis AS bis FROM personen
       WHERE churchtools_person_id = ? AND ferienmodus_von IS NOT NULL AND ferienmodus_bis IS NOT NULL
         AND ferienmodus_von <= ? AND ferienmodus_bis >= ?`
    )
    .get(personId, bis, von);
  return row || null;
}

// Aktive Personen, die `stellvertreterId` für einen Zeitraum eingetragen haben, der sich mit von..bis überschneidet.
// Deaktivierte Personen zählen nicht: ihr Eintrag vertritt niemanden mehr und soll keine Ferien blockieren.
// @returns {{vorname: string, nachname: string, von: string, bis: string}[]}
export function vertreteneImZeitraum(db, stellvertreterId, von, bis) {
  return db
    .prepare(
      `SELECT vorname, nachname, ferienmodus_von AS von, ferienmodus_bis AS bis FROM personen
       WHERE ferienmodus_stellvertreter_id = ? AND churchtools_person_id != ? AND aktiv = 1
         AND ferienmodus_von IS NOT NULL AND ferienmodus_bis IS NOT NULL
         AND ferienmodus_von <= ? AND ferienmodus_bis >= ?
       ORDER BY ferienmodus_von, nachname, vorname`
    )
    .all(stellvertreterId, stellvertreterId, bis, von);
}
