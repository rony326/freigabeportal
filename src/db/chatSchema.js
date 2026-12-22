// Chat-Benachrichtigungen (Matrix/ChurchTools-Chat): Raumzustand je Person, Warteschlange/Protokoll,
// Kanalwahl und Taktung je Person. Die personen-Spalten (ct_guid, Ruhezeit) stehen in
// PERSONEN_TABLE_MIGRATIONS (db/index.js). Bewusst ohne Fremdschlüssel (wie mail_anhaenge).
export function migrateChatSchema(db) {
  db.exec('SAVEPOINT chat_schema');
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS chat_raeume (
      person_id TEXT PRIMARY KEY,
      raum_id TEXT,
      status TEXT NOT NULL DEFAULT 'nicht_eingeladen' CHECK(status IN ('nicht_eingeladen', 'eingeladen', 'aktiv', 'fehler')),
      eingeladen_am TEXT,
      aktiv_seit TEXT,
      letzter_fehler TEXT,
      letzter_fehler_am TEXT,
      letzter_check_am TEXT
    );
    CREATE TABLE IF NOT EXISTS chat_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person_id TEXT NOT NULL,
      typ TEXT NOT NULL,
      job_id INTEGER,
      text TEXT NOT NULL,
      status TEXT CHECK(status IN ('eingereiht', 'geplant', 'versendet', 'fehlgeschlagen')),
      fehler_details TEXT,
      eingereiht_am TEXT NOT NULL,
      versuche INTEGER DEFAULT 0,
      naechster_versuch_am TEXT,
      sperre_token TEXT,
      sperre_bis TEXT,
      versendet_am TEXT,
      mail_betreff TEXT NOT NULL,
      mail_text TEXT NOT NULL,
      mail_empfaenger TEXT NOT NULL,
      rueckfall_mail_id INTEGER,
      rueckfall_noetig INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS chat_log_faellig_idx ON chat_log(status, naechster_versuch_am);
    CREATE TABLE IF NOT EXISTS person_kanal_wahl (
      person_id TEXT,
      bereich TEXT,
      kanal TEXT CHECK(kanal IN ('mail', 'chat')),
      aktiv INTEGER NOT NULL,
      PRIMARY KEY (person_id, bereich, kanal)
    );
    CREATE TABLE IF NOT EXISTS person_kanal_takt (
      person_id TEXT,
      kanal TEXT CHECK(kanal IN ('mail', 'chat')),
      taktung TEXT CHECK(taktung IN ('sofort', 'taeglich', 'woechentlich')),
      uhrzeit TEXT,
      wochentag INTEGER,
      digest_zuletzt_am TEXT,
      PRIMARY KEY (person_id, kanal)
    );
    `);
    // Ältere Datenbanken: Spalte nachziehen (idempotent). 0 = die Person bekommt dieselbe Nachricht schon als Mail.
    const spalten = new Set(db.prepare('PRAGMA table_info(chat_log)').all().map((c) => c.name));
    if (!spalten.has('rueckfall_noetig')) db.exec('ALTER TABLE chat_log ADD COLUMN rueckfall_noetig INTEGER NOT NULL DEFAULT 1');
    db.exec('RELEASE chat_schema');
  } catch (err) {
    db.exec('ROLLBACK TO chat_schema; RELEASE chat_schema');
    throw err;
  }
}
