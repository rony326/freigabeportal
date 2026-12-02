// Sicherheits-Schema: Manipulationsschutz und lückenloses Audit per Datenbank-Trigger.
//   - Unveränderliche Felder (Zeitstempel, Freigabe-Snapshot, Endhash) und append-only Nachweistabellen
//   - Die Audit-Tabelle `audit_ereignisse` (unveränderlich) und die Trigger, die jede Änderung wichtiger Tabellen
//     (Konten, Kreditoren, Jobs, Freigaben, Einstellungen …) mit Vorher/Nachher-Stand protokollieren
// Muss NACH allen Tabellen-Neuaufbauten laufen und läuft bei jedem Start (Trigger werden neu erzeugt, damit sie die
// aktuelle Spaltenliste kennen). Neue auditierte Tabelle: in `tables` (unten) mit ihrem Schlüsselfeld eintragen.
// Hintergrund: docs/auth-und-rechte.md (Audit) und docs/datenmodell.md.

import { GRANTABLE_BERECHTIGUNGEN } from '../services/berechtigungKatalog.js';

// Alle vergebbaren Einzelrechte (Quelle: services/berechtigungKatalog.js); der CHECK der Tabelle wird daraus gebaut.
const RIGHTS = GRANTABLE_BERECHTIGUNGEN;

// Legt Schutz-Trigger, Audit-Tabelle und Audit-Trigger an (siehe Kopfkommentar). Idempotent.
export function migrateSecuritySchema(db) {
  const jobColumns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
  for (const [column, type] of Object.entries({ freigabe_snapshot: 'TEXT', final_datei_hash: 'TEXT', gruppe_final_datei_hash: 'TEXT', zeitstempel_erforderlich: 'INTEGER NOT NULL DEFAULT 0' })) {
    if (!jobColumns.has(column)) db.exec(`ALTER TABLE jobs ADD COLUMN ${column} ${type}`);
  }
  for (const [trigger, column] of Object.entries({
    trg_zeitstempel_hash_unveraenderlich: 'zeitstempel_datei_hash',
    trg_zeitstempel_gesetzt_am_unveraenderlich: 'zeitstempel_gesetzt_am',
    trg_gruppe_zeitstempel_hash_unveraenderlich: 'gruppe_zeitstempel_datei_hash',
    trg_gruppe_zeitstempel_gesetzt_am_unveraenderlich: 'gruppe_zeitstempel_gesetzt_am',
    trg_freigabe_snapshot_unveraenderlich: 'freigabe_snapshot',
    trg_gruppe_final_hash_unveraenderlich: 'gruppe_final_datei_hash',
  })) {
    db.exec(`DROP TRIGGER IF EXISTS ${trigger};
      CREATE TRIGGER ${trigger} BEFORE UPDATE OF ${column} ON jobs
      WHEN OLD.${column} IS NOT NULL AND NEW.${column} IS NOT OLD.${column}
      BEGIN SELECT RAISE(ABORT, '${column} ist unveraenderlich, sobald gesetzt'); END;`);
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_zeitstempel_pflicht_bleibt
    BEFORE UPDATE OF zeitstempel_erforderlich ON jobs
    WHEN OLD.zeitstempel_erforderlich = 1 AND NEW.zeitstempel_erforderlich IS NOT 1
    BEGIN SELECT RAISE(ABORT, 'Zeitstempelpflicht darf nicht aufgehoben werden'); END;`);
  // Einzige Migration, die person_berechtigungen besitzt. Geprüft wird, dass der CHECK jeden Wert
  // aus RIGHTS kennt (inkl. des neuesten, 'kreditkarten_verwalten'): so wird auch eine DB neu
  // aufgebaut, die schon 'workflow_eingreifen', aber noch nicht 'kreditkarten_verwalten' kennt.
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'person_berechtigungen'").get().sql;
  let umbenannteRechte = [];
  if (!RIGHTS.every((right) => sql.includes(`'${right}'`))) {
    // Gleiches Muster wie die Tabellen-Neuaufbauten in db/index.js: foreign_keys muss ausserhalb
    // der Transaktion abgeschaltet werden (innerhalb ist das Pragma wirkungslos), sonst bricht eine
    // einzige Zeile einer nicht mehr existierenden Person den Kopiervorgang und damit den Start ab.
    // Fachliche Korrektur: das Recht heisst jetzt kreditoren_verwalten. Bestehende Zuweisungen
    // werden beim Neuaufbau abgebildet (nicht verworfen) und unten einmalig protokolliert.
    umbenannteRechte = db.prepare("SELECT person_id FROM person_berechtigungen WHERE berechtigung = 'debitoren_verwalten' ORDER BY person_id").all().map((row) => row.person_id);
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(`CREATE TABLE person_berechtigungen_security (
          person_id TEXT NOT NULL REFERENCES personen(churchtools_person_id),
          berechtigung TEXT NOT NULL CHECK (berechtigung IN (${RIGHTS.map((r) => `'${r}'`).join(',')})),
          PRIMARY KEY (person_id, berechtigung)
        );
        INSERT INTO person_berechtigungen_security (person_id, berechtigung)
          SELECT person_id, CASE berechtigung WHEN 'debitoren_verwalten' THEN 'kreditoren_verwalten' ELSE berechtigung END FROM person_berechtigungen;
        DROP TABLE person_berechtigungen;
        ALTER TABLE person_berechtigungen_security RENAME TO person_berechtigungen;`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS audit_ereignisse (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    zeitpunkt TEXT NOT NULL,
    person_id TEXT NOT NULL,
    person_name TEXT NOT NULL,
    objekt TEXT NOT NULL,
    objekt_id TEXT NOT NULL,
    aktion TEXT NOT NULL,
    vorher TEXT,
    nachher TEXT,
    begruendung TEXT
  );
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_ereignisse
  BEGIN SELECT RAISE(ABORT, 'Audit-Ereignisse sind unveraenderlich'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_ereignisse
  BEGIN SELECT RAISE(ABORT, 'Audit-Ereignisse sind unveraenderlich'); END;`);
  if (umbenannteRechte.length) {
    db.prepare(`INSERT INTO audit_ereignisse (zeitpunkt, person_id, person_name, objekt, objekt_id, aktion, nachher, begruendung)
      VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'), audit_actor_id(), audit_actor_name(), 'person_berechtigungen', 'debitoren_verwalten', 'recht_umbenannt', ?, ?)`)
      .run(JSON.stringify({ von: 'debitoren_verwalten', nach: 'kreditoren_verwalten', personen: umbenannteRechte }), 'Fachliche Korrektur: Kreditoren statt Debitoren.');
  }

  db.exec(`CREATE TABLE IF NOT EXISTS export_nachweise (
    id TEXT PRIMARY KEY,
    job_id INTEGER NOT NULL UNIQUE REFERENCES jobs(id),
    sha256 TEXT NOT NULL,
    manifest TEXT NOT NULL,
    erstellt_am TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS archiv_quittungen (
    export_id TEXT PRIMARY KEY REFERENCES export_nachweise(id),
    dokument_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bestaetigt_am TEXT NOT NULL
  );
  -- Versandquittung für Bexio (services/bexioVersand.js): je gemeldetem Mailversand eine Zeile, ein
  -- erneuter Versand (neue Message-ID) ist eine weitere Zeile. Gehört wie archiv_quittungen zu genau
  -- einem Exportnachweis desselben Vorgangs.
  CREATE TABLE IF NOT EXISTS bexio_versand (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    export_id TEXT NOT NULL REFERENCES export_nachweise(id),
    empfaenger TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    smtp_antwort TEXT NOT NULL,
    gesendet_am TEXT NOT NULL,
    gemeldet_am TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bexio_versand_job_idx ON bexio_versand(job_id);`);
  for (const table of ['export_nachweise', 'archiv_quittungen', 'bexio_versand']) {
    for (const action of ['UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${action} BEFORE ${action} ON ${table}
        BEGIN SELECT RAISE(ABORT, '${table} ist unveraenderlich'); END;`);
    }
  }

  // FUND T3-INT-1: `freigaben` sind die Vier-Augen-Nachweise (wer Freigabe 1/2 erteilt hat,
  // Interessenskonflikt, IP, Zeitpunkt) und müssen wie jede andere Nachweis-Tabelle append-only
  // sein. Der App-Pfad schreibt sie nur per INSERT/SELECT (freigabenRepo), eine UPDATE/DELETE war
  // bisher aber nur protokolliert, nicht abgewiesen. IF NOT EXISTS, damit die Migration die Trigger
  // auch auf bestehenden Datenbanken anlegt; läuft bei jedem Start. Die AFTER-Audit-Trigger auf
  // freigaben bleiben für den legitimen INSERT erhalten (BEFORE-ABORT greift nur bei UPDATE/DELETE).
  for (const action of ['UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS freigaben_no_${action} BEFORE ${action} ON freigaben
      BEGIN SELECT RAISE(ABORT, 'freigaben ist unveraenderlich'); END;`);
  }

  // Tabelle → Schlüsselspalte, die als `objekt_id` ins Audit-Ereignis geschrieben wird.
  const tables = {
    person_berechtigungen: 'person_id', konten: 'id', kreditoren: 'id',
    kreditor_ibans: 'id', zuweisungsregeln: 'id', admin_config: 'key',
    personen: 'churchtools_person_id', jobs: 'id', freigaben: 'id',
    export_nachweise: 'id', archiv_quittungen: 'export_id', bexio_versand: 'id',
    kreditkarten: 'id', kreditkarte_erfasser: 'kreditkarte_id', kk_belege: 'id',
    altfall_entscheidungen: 'id', banner: 'id', betrieb_fehlermeldungen: 'id',
    kommentare: 'id', kenntnisnahmen: 'id', konto_budgets: 'konto_id', kontierung_auffaelligkeiten: 'id',
    vertraege: 'id', vertrag_kategorien: 'id', vertrag_dokumente: 'id', vertrag_snipeit: 'vertrag_id',
  };
  // Inhalte, die nach Ablauf der Aufbewahrung nicht im (unveränderlichen) Audit-Log bleiben dürfen.
  // (Kennwörter, Geheimnisse und Token in admin_config werden unten ebenfalls als '[redacted]' protokolliert.)
  const GESCHWAERZT = { betrieb_fehlermeldungen: ['beschreibung', 'seite', 'user_agent'] };
  // Die Trigger machen das Ereignis zum Teil derselben Anweisung/Transaktion wie die Änderung selbst. Sie werden immer
  // gelöscht und neu angelegt: der Snapshot friert die Spaltenliste beim Anlegen ein, ein vor einem späteren
  // ALTER TABLE ADD COLUMN (z. B. jobs.kreditkarte_id) angelegter Trigger würde die neue Spalte in vorher/nachher
  // still weglassen.
  // Eine Transaktion für alle DROP/CREATE-Paare: sonst gäbe es zwischen zwei Anweisungen (oder nach
  // einem Fehler mitten in der Schleife) Tabellen ganz ohne Audit-Trigger.
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [table, key] of Object.entries(tables)) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      function snapshot(prefix) {
        return `json_object(${columns.flatMap((column) => {
          let wert = `${prefix}."${column}"`;
          if (table === 'admin_config' && column === 'value') {
            wert = `CASE WHEN lower(${prefix}.key) GLOB '*pass*' OR lower(${prefix}.key) GLOB '*secret*' OR lower(${prefix}.key) GLOB '*token*' THEN '[redacted]' ELSE ${prefix}.value END`;
          } else if (GESCHWAERZT[table]?.includes(column)) {
            wert = `'[redacted]'`;
          }
          return [`'${column}'`, wert];
        }).join(',')})`;
      }
      for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
        const prefix = action === 'DELETE' ? 'OLD' : 'NEW';
        db.exec(`DROP TRIGGER IF EXISTS audit_${table}_${action};
          CREATE TRIGGER audit_${table}_${action} AFTER ${action} ON ${table}
          BEGIN INSERT INTO audit_ereignisse
            (zeitpunkt, person_id, person_name, objekt, objekt_id, aktion, vorher, nachher)
          VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'), audit_actor_id(), audit_actor_name(),
            '${table}', CAST(${prefix}."${key}" AS TEXT), '${action}',
            ${action === 'INSERT' ? 'NULL' : snapshot('OLD')},
            ${action === 'DELETE' ? 'NULL' : snapshot('NEW')}); END;`);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
