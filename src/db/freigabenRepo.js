// Verlauf der Freigaben (Tabelle `freigaben`): jede Aktion einer Person an einem Vorgang – Freigabe 1/2,
// Eskalation, Weiterleitung, Admin-Umhängen, Duplikatverdacht, Betrugs-Rollen usw. (erlaubte Rollen: CHECK in schema.sql
// bzw. migrate*-Funktionen in index.js). Die Tabelle ist per Trigger auditiert und wird nie verändert, nur ergänzt.

/**
 * Fügt einen Verlaufseintrag an.
 * @param {object} e Eintrag: `jobId`, `personId`, `rolle`, `zeitpunkt`, `ip`, `interessenskonflikt`, optional
 *   `kommentar`, `eskaliertVon`, `vertretungFuer` (Stellvertreter-Fall), `vorherZustaendig`/`zielPersonId` (Umhängen)
 * @returns {number} id des neuen Eintrags
 */
export function createFreigabe(db, { jobId, personId, rolle, zeitpunkt, ip, interessenskonflikt, kommentar, eskaliertVon, vertretungFuer = null, vorherZustaendig = null, zielPersonId = null }) {
  const result = db
    .prepare(
      `INSERT INTO freigaben (job_id, person_id, rolle, zeitpunkt, ip, interessenskonflikt, kommentar, eskaliert_von, vertretung_fuer, vorher_zustaendig, ziel_person_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(jobId, personId, rolle, zeitpunkt, ip, interessenskonflikt ? 1 : 0, kommentar ?? null, eskaliertVon ?? null, vertretungFuer ?? null, vorherZustaendig ?? null, zielPersonId ?? null);
  return Number(result.lastInsertRowid);
}

// Gesamter Verlauf eines Vorgangs in zeitlicher Reihenfolge.
export function listFreigabenByJob(db, jobId) {
  return db.prepare('SELECT * FROM freigaben WHERE job_id = ? ORDER BY id').all(jobId);
}

// Rollen im Verlauf, mit denen ein Interessenskonflikt erklärt wird (Stufe 1 und Stufe 2).
export const KONFLIKT_ROLLEN = ['freigabe1_eskalation', 'freigabe2_eskalation'];
// Dieselbe Regel als SQL für Listenabfragen in jobsRepo.js: Alias `f` = freigaben, äussere Tabelle `jobs`.
export const KONFLIKT_ZEILE_SQL = "f.job_id IN (jobs.id, jobs.aufgesplittet_von) AND f.rolle IN ('freigabe1_eskalation', 'freigabe2_eskalation')";

// Wer für diesen Beleg einen Interessenskonflikt erklärt hat -- egal auf welcher Stufe. Ein erklärter
// Konflikt gehört zur Rechnung, nicht zu einer Stufe oder einem Routing-Zustand (Prüfbericht 2026-12-05, H1:
// wer bei Freigabe 1 «befangen» meldete, konnte als Ferienvertretung oder nach Umhängen Freigabe 2 erteilen).
// Gelesen wird deshalb der Verlauf (freigaben), den weder Admin-Umhängen noch Ablehnung oder Überarbeitung
// zurücksetzen; bei einem Teilbeleg zählt auch der Verlauf der Ursprungsrechnung. Zusätzlich zählt
// jobs.freigabe1_eskaliert_von (Eskalation ohne eigenen Verlaufseintrag).
// @returns {Set<string>} Personen-ids
export function listKonfliktmelder(db, jobId) {
  const job = db.prepare('SELECT freigabe1_eskaliert_von, aufgesplittet_von FROM jobs WHERE id = ?').get(jobId);
  const melder = new Set(
    db
      .prepare("SELECT person_id FROM freigaben WHERE job_id IN (?, ?) AND rolle IN ('freigabe1_eskalation', 'freigabe2_eskalation')")
      .all(jobId, job?.aufgesplittet_von ?? null)
      .map((f) => f.person_id)
  );
  if (job?.freigabe1_eskaliert_von) melder.add(job.freigabe1_eskaliert_von);
  return melder;
}

// true, wenn die Person für diesen Beleg einen Interessenskonflikt gemeldet hat (darf ihn dann auf keiner Stufe freigeben).
export function istKonfliktmelder(db, jobId, personId) {
  return Boolean(personId) && listKonfliktmelder(db, jobId).has(personId);
}
