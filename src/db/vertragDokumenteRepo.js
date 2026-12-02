// Vertragsdokumente: Zuordnung, Pfad, Prüfsumme und Status der Dateien in Nextcloud (Schema: db/vertraegeSchema.js).
// Lebenszyklus (services/vertragDokumente.js): 'ausstehend' (Zeile reserviert, Datei evtl. noch nicht geschrieben) →
// 'aktiv' (Datei bestätigt, Prüfsumme gesetzt) → beim Löschen 'loeschung_offen' (bis Nextcloud die Löschung bestätigt).
// Eine Zeile verschwindet nur aus 'ausstehend' oder 'loeschung_offen'; so bleibt jede Datei in Nextcloud nachvollziehbar.

export function reserviereDokument(db, { vertragId, originalName, mime, groesse, relPfad, personId }) {
  return Number(db.prepare(`INSERT INTO vertrag_dokumente
    (vertrag_id, dateiname, nextcloud_pfad, mime_typ, groesse_bytes, hochgeladen_von_person_id, status, erstellt_am)
    VALUES (?, ?, ?, ?, ?, ?, 'ausstehend', ?)`).run(vertragId, originalName, relPfad, mime, groesse, personId ?? null, new Date().toISOString()).lastInsertRowid);
}

export function markiereAktiv(db, id, { sha256, etag, fileId }) {
  const r = db.prepare(`UPDATE vertrag_dokumente SET status = 'aktiv', sha256 = ?, etag = ?, nextcloud_datei_id = ?, hochgeladen_am = ?
    WHERE id = ? AND status = 'ausstehend'`).run(sha256, etag || null, fileId || null, new Date().toISOString(), id);
  if (r.changes === 0) throw new Error('Dokument ist nicht ausstehend');
}

export function markiereLoeschungOffen(db, id) {
  db.prepare("UPDATE vertrag_dokumente SET status = 'loeschung_offen' WHERE id = ?").run(id);
}

// Nur für 'ausstehend' oder 'loeschung_offen' (aktive Dokumente laufen immer über die bestätigte Dateilöschung).
export function entferneZeile(db, id) {
  const r = db.prepare("DELETE FROM vertrag_dokumente WHERE id = ? AND status IN ('ausstehend', 'loeschung_offen')").run(id);
  if (r.changes === 0) throw new Error('Nur ausstehende oder zur Löschung markierte Dokumente können entfernt werden');
}

export function listDokumente(db, vertragId) {
  return db.prepare("SELECT * FROM vertrag_dokumente WHERE vertrag_id = ? AND status <> 'ausstehend' ORDER BY id").all(vertragId);
}

export function listAlleDokumenteDesVertrags(db, vertragId) {
  return db.prepare('SELECT * FROM vertrag_dokumente WHERE vertrag_id = ? ORDER BY id').all(vertragId);
}

export function getDokument(db, id) {
  return db.prepare('SELECT * FROM vertrag_dokumente WHERE id = ?').get(id);
}

// Offene Bereinigungen: ausstehende Uploads älter als N Minuten und alle Löschungen, die Nextcloud noch nicht bestätigt hat.
export function listOffeneBereinigungen(db, { aelterAlsMinuten }) {
  const grenze = new Date(Date.now() - aelterAlsMinuten * 60_000).toISOString();
  return db.prepare(`SELECT d.*, v.anbieter FROM vertrag_dokumente d JOIN vertraege v ON v.id = d.vertrag_id
    WHERE (d.status = 'ausstehend' AND d.erstellt_am <= ?) OR d.status = 'loeschung_offen' ORDER BY d.id`).all(grenze);
}

export function aktualisiereNachweis(db, id, { sha256, etag }) {
  db.prepare('UPDATE vertrag_dokumente SET sha256 = ?, etag = ?, pruefung_hinweis = NULL WHERE id = ?').run(sha256, etag || null, id);
}

export function aktualisiereEtag(db, id, etag) {
  db.prepare('UPDATE vertrag_dokumente SET etag = ? WHERE id = ?').run(etag || null, id);
}

export function setzePruefHinweis(db, id, hinweis) {
  db.prepare('UPDATE vertrag_dokumente SET pruefung_hinweis = ? WHERE id = ?').run(hinweis, id);
}

export function ordnePfadNeuZu(db, id, { relPfad, sha256, etag, fileId }) {
  db.prepare(`UPDATE vertrag_dokumente SET nextcloud_pfad = ?, sha256 = ?, etag = ?, nextcloud_datei_id = ?, pruefung_hinweis = NULL
    WHERE id = ?`).run(relPfad, sha256, etag || null, fileId || null, id);
}

// Vorhandener Vertragsordner (erstes Segment des ersten Dokuments), damit eine Anbieter-Umbenennung keinen zweiten Ordner erzeugt.
export function vertragsOrdner(db, vertragId) {
  const zeile = db.prepare('SELECT nextcloud_pfad FROM vertrag_dokumente WHERE vertrag_id = ? ORDER BY id LIMIT 1').get(vertragId);
  return zeile ? zeile.nextcloud_pfad.split('/')[0] : null;
}
