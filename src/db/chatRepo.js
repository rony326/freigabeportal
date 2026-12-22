// Zugriff auf die Chat-Tabellen: Raumzustand (chat_raeume), Kanalwahl und Taktung je Person
// (person_kanal_wahl, person_kanal_takt) sowie die Ruhezeit (personen.chat_ruhezeit_von/_bis).
// Schema: db/chatSchema.js. Entscheidungslogik: services/kanalwahl.js.

const RAUM_FELDER = ['raum_id', 'status', 'eingeladen_am', 'aktiv_seit', 'letzter_fehler', 'letzter_fehler_am', 'letzter_check_am'];

/** @returns {object|null} Raumzeile der Person oder null */
export function getChatRaum(db, personId) {
  return db.prepare('SELECT * FROM chat_raeume WHERE person_id = ?').get(String(personId)) ?? null;
}

/** Legt die Raumzeile an oder aktualisiert nur die übergebenen Felder (Whitelist). */
export function speichereChatRaum(db, personId, felder) {
  const namen = Object.keys(felder).filter((k) => RAUM_FELDER.includes(k));
  const id = String(personId);
  db.prepare('INSERT OR IGNORE INTO chat_raeume (person_id) VALUES (?)').run(id);
  if (!namen.length) return;
  db.prepare(`UPDATE chat_raeume SET ${namen.map((k) => `${k} = ?`).join(', ')} WHERE person_id = ?`)
    .run(...namen.map((k) => felder[k] ?? null), id);
}

/** Persönliche Wahl je Bereich und Kanal ('mail' | 'chat'). */
export function setzeKanalWahl(db, personId, bereich, kanal, aktiv) {
  db.prepare(
    `INSERT INTO person_kanal_wahl (person_id, bereich, kanal, aktiv) VALUES (?, ?, ?, ?)
     ON CONFLICT(person_id, bereich, kanal) DO UPDATE SET aktiv = excluded.aktiv`
  ).run(String(personId), bereich, kanal, aktiv ? 1 : 0);
}

/** @returns {{bereich: string, kanal: string, aktiv: number}[]} */
export function listKanalWahl(db, personId) {
  return db.prepare('SELECT bereich, kanal, aktiv FROM person_kanal_wahl WHERE person_id = ? ORDER BY bereich, kanal').all(String(personId)).map((z) => ({ ...z }));
}

/** @returns {object|null} Taktzeile (taktung, uhrzeit, wochentag, digest_zuletzt_am) oder null */
export function getKanalTakt(db, personId, kanal) {
  return db.prepare('SELECT * FROM person_kanal_takt WHERE person_id = ? AND kanal = ?').get(String(personId), kanal) ?? null;
}

/** Speichert Taktung/Uhrzeit/Wochentag; `digest_zuletzt_am` bleibt unberührt. */
export function setzeKanalTakt(db, personId, kanal, { taktung, uhrzeit = null, wochentag = null }) {
  db.prepare(
    `INSERT INTO person_kanal_takt (person_id, kanal, taktung, uhrzeit, wochentag) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(person_id, kanal) DO UPDATE SET taktung = excluded.taktung, uhrzeit = excluded.uhrzeit, wochentag = excluded.wochentag`
  ).run(String(personId), kanal, taktung, uhrzeit, wochentag);
}

/** Ruhezeit des Chats ('HH:MM'); beide null = keine Ruhezeit. */
export function setzeRuhezeit(db, personId, von, bis) {
  db.prepare('UPDATE personen SET chat_ruhezeit_von = ?, chat_ruhezeit_bis = ? WHERE churchtools_person_id = ?')
    .run(von || null, bis || null, String(personId));
}

/** Merkt den Zeitpunkt des letzten Digests dieses Kanals (legt die Zeile bei Bedarf ohne Taktung an). */
export function markiereDigestGesendet(db, personId, kanal, isoZeit) {
  db.prepare(
    `INSERT INTO person_kanal_takt (person_id, kanal, digest_zuletzt_am) VALUES (?, ?, ?)
     ON CONFLICT(person_id, kanal) DO UPDATE SET digest_zuletzt_am = excluded.digest_zuletzt_am`
  ).run(String(personId), kanal, isoZeit);
}

// --- Outbox (chat_log); Zustelllogik: services/chatZustellung.js ---

/** Legt eine Chat-Benachrichtigung in chat_log ab. @returns {number} id */
export function fuegeChatLogEin(db, { personId, typ, jobId = null, text, status, eingereihtAm, naechsterVersuchAm, mail, rueckfallNoetig = true }) {
  const result = db.prepare(
    `INSERT INTO chat_log (person_id, typ, job_id, text, status, eingereiht_am, versuche, naechster_versuch_am, mail_betreff, mail_text, mail_empfaenger, rueckfall_noetig)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
  ).run(String(personId), typ, jobId ?? null, text, status, eingereihtAm, naechsterVersuchAm, mail.betreff, mail.text, mail.empfaenger, rueckfallNoetig ? 1 : 0);
  return Number(result.lastInsertRowid);
}

/** @returns {object|null} chat_log-Zeile */
export function getChatLog(db, id) {
  return db.prepare('SELECT * FROM chat_log WHERE id = ?').get(id) ?? null;
}

/** Fällige, nicht gesperrte 'eingereiht'-Zeilen (älteste zuerst). @returns {{id: number, person_id: string}[]} */
export function listFaelligeChats(db, jetztIso, limit) {
  return db.prepare(
    `SELECT id, person_id FROM chat_log WHERE status = 'eingereiht' AND naechster_versuch_am <= ? AND (sperre_bis IS NULL OR sperre_bis <= ?)
     ORDER BY naechster_versuch_am, id LIMIT ?`
  ).all(jetztIso, jetztIso, limit).map((z) => ({ ...z }));
}

/**
 * Bereinigung nach der Aufbewahrungsfrist (admin_config `mail_log_aufbewahrung_tage`, wie mail_log): löscht abgeschlossene
 * Zeilen ('versendet', 'fehlgeschlagen') mit `eingereiht_am` vor der Schwelle. Offene Zeilen bleiben immer.
 * @returns {number} Anzahl gelöschter Zeilen
 */
export function pruneChatLogOlderThan(db, isoThreshold) {
  return Number(db.prepare("DELETE FROM chat_log WHERE eingereiht_am < ? AND status IN ('versendet', 'fehlgeschlagen')").run(isoThreshold).changes);
}
