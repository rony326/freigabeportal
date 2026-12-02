// Verknüpfung Vertrag ↔ Snipe-IT-Lizenz (Schema: db/vertraegeSchema.js, Logik: services/snipeitSync.js).

function jetztIso() {
  return new Date().toISOString();
}

export function getSnipeitStatus(db, vertragId) {
  return db.prepare('SELECT * FROM vertrag_snipeit WHERE vertrag_id = ?').get(vertragId);
}

export function vertragFuerLizenz(db, lizenzId) {
  return db.prepare('SELECT vertrag_id FROM vertrag_snipeit WHERE lizenz_id = ?').get(Number(lizenzId))?.vertrag_id ?? null;
}

// Setzt Status (und optional weitere Spalten); legt die Zeile an, wenn sie fehlt.
export function setzeSnipeitStatus(db, vertragId, status, felder = {}) {
  const spalten = ['status', ...Object.keys(felder)];
  const werte = [status, ...Object.values(felder)];
  db.prepare(`INSERT INTO vertrag_snipeit (vertrag_id, ${spalten.join(', ')}) VALUES (?, ${spalten.map(() => '?').join(', ')})
    ON CONFLICT(vertrag_id) DO UPDATE SET ${spalten.map((s) => `${s} = excluded.${s}`).join(', ')}`).run(vertragId, ...werte);
}

export function verknuepfe(db, vertragId, lizenzId, personId) {
  setzeSnipeitStatus(db, vertragId, 'verknuepft', {
    lizenz_id: Number(lizenzId), verknuepft_am: jetztIso(), verknuepft_von: personId ?? null, letzter_fehler: null,
  });
}

export function markiereErfolg(db, vertragId) {
  db.prepare("UPDATE vertrag_snipeit SET status = 'verknuepft', letzter_erfolg_am = ?, letzter_fehler = NULL WHERE vertrag_id = ?")
    .run(jetztIso(), vertragId);
}

export function markiereVeraltetZeile(db, vertragId) {
  db.prepare("UPDATE vertrag_snipeit SET status = 'veraltet' WHERE vertrag_id = ? AND lizenz_id IS NOT NULL").run(vertragId);
}
