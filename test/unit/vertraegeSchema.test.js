import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { getVorlage } from '../../src/services/mailTemplates.js';
import { DEFAULTS, seedDefaults } from '../../src/db/adminConfigRepo.js';

function person(db, id = '1') {
  upsertPerson(db, { id, vorname: 'Eva', nachname: 'Eigen', email: `p${id}@x.ch`, gruppen: [], loggedInNow: false });
}
function kategorieId(db) {
  return db.prepare("SELECT id FROM vertrag_kategorien WHERE name = 'Internet'").get().id;
}
function vertragEinfuegen(db, extra = {}) {
  const felder = {
    anbieter: 'Swisscom', kategorie_id: kategorieId(db), eigentuemer_person_id: '1', vertragsbeginn: '2026-01-01',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 90, naechster_verlaengerungstermin: '2027-01-01',
    erstellt_am: '2026-01-01T00:00:00Z', aktualisiert_am: '2026-01-01T00:00:00Z', ...extra,
  };
  const keys = Object.keys(felder);
  return db.prepare(`INSERT INTO vertraege (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(felder)).lastInsertRowid;
}

test('frische DB: Tabellen existieren, Kategorien vorbelegt', () => {
  const db = openDatabase(':memory:');
  const namen = db.prepare('SELECT name FROM vertrag_kategorien ORDER BY id').all().map((r) => r.name);
  assert.deepEqual(namen, ['Internet', 'Versicherung', 'Software-Abo', 'Miete', 'Wartung', 'Sonstiges']);
  person(db);
  const id = vertragEinfuegen(db);
  const v = db.prepare('SELECT * FROM vertraege WHERE id = ?').get(id);
  assert.equal(v.status, 'aktiv');
  assert.equal(v.vertragsart, 'sonstiges');
  assert.equal(v.automatische_verlaengerung, 1);
  for (const spalte of ['produkt', 'lizenzplaetze', 'konto_email', 'verwaltungslink', 'passwortmanager_ref', 'zahlungsweg', 'kreditkarte_id', 'kostenstelle', 'nutzungsende', 'lizenz_ablauf']) {
    assert.ok(spalte in v, spalte);
  }
  db.close();
});

test('CHECKs: status, vertragsart, zahlungsweg', () => {
  const db = openDatabase(':memory:');
  person(db);
  assert.throws(() => vertragEinfuegen(db, { status: 'bogus' }));
  assert.throws(() => vertragEinfuegen(db, { vertragsart: 'bogus' }));
  assert.throws(() => vertragEinfuegen(db, { zahlungsweg: 'bar' }));
  vertragEinfuegen(db, { vertragsart: 'abo', zahlungsweg: 'firmenkarte' });
  db.close();
});

test('zweites Öffnen belegt Kategorien nicht doppelt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
  const datei = path.join(dir, 't.db');
  openDatabase(datei).close();
  const db = openDatabase(datei);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertrag_kategorien').get().n, 6);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mail_log und cron_log akzeptieren die neuen Werte, auch nach CHECK-Erweiterung einer alten DB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
  const datei = path.join(dir, 't.db');
  let db = openDatabase(datei);
  // Alte DB simulieren: CHECK ohne die neuen Werte, mit einer bestehenden Zeile.
  db.exec('PRAGMA foreign_keys = OFF');
  for (const tabelle of ['mail_log', 'cron_log']) {
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(tabelle).sql
      .replace(", 'vertrag-erinnerung', 'vertrag-eskalation'", '').replace(", 'vertrag-erinnerungen'", '');
    db.exec(`ALTER TABLE ${tabelle} RENAME TO ${tabelle}_alt; ${sql}; INSERT INTO ${tabelle} SELECT * FROM ${tabelle}_alt; DROP TABLE ${tabelle}_alt;`);
  }
  db.prepare("INSERT INTO cron_log (job, gestartet_am, status) VALUES ('mail-digest', '2026-01-01', 'erfolg')").run();
  db.close();
  db = openDatabase(datei);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cron_log WHERE job = 'mail-digest'").get().n, 1);
  for (const typ of ['vertrag-erinnerung', 'vertrag-eskalation']) {
    db.prepare("INSERT INTO mail_log (typ, empfaenger, betreff, text, status, versucht_am) VALUES (?, 'a@b.ch', 'b', 't', 'versendet', '2026-01-01')").run(typ);
  }
  db.prepare("INSERT INTO cron_log (job, gestartet_am, status) VALUES ('vertrag-erinnerungen', '2026-01-01', 'erfolg')").run();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('INSERT/UPDATE/DELETE auf vertraege und vertrag_kategorien erzeugen Audit-Ereignisse', () => {
  const db = openDatabase(':memory:');
  person(db);
  const id = vertragEinfuegen(db);
  db.prepare("UPDATE vertraege SET status = 'gekuendigt' WHERE id = ?").run(id);
  db.prepare('DELETE FROM vertraege WHERE id = ?').run(id);
  const aktionen = db.prepare("SELECT aktion FROM audit_ereignisse WHERE objekt = 'vertraege' AND objekt_id = ? ORDER BY id").all(String(id)).map((r) => r.aktion);
  assert.deepEqual(aktionen, ['INSERT', 'UPDATE', 'DELETE']);
  db.prepare("INSERT INTO vertrag_kategorien (name) VALUES ('Strom')").run();
  assert.ok(db.prepare("SELECT 1 FROM audit_ereignisse WHERE objekt = 'vertrag_kategorien'").get());
  db.close();
});

test('Mailvorlagen und Standardwerte', () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const e = getVorlage(db, 'vertrag-erinnerung');
  for (const v of ['%anbieter%', '%kategorie%', '%fristDatum%', '%link%', '%portalName%']) assert.ok((e.betreff + e.text).includes(v), v);
  const s = getVorlage(db, 'vertrag-eskalation');
  for (const v of ['%anbieter%', '%kategorie%', '%eigentuemerName%', '%fristDatum%', '%link%', '%portalName%']) assert.ok((s.betreff + s.text).includes(v), v);
  assert.equal(DEFAULTS.vertrag_erinnerung_vorlauf_tage, '30');
  assert.equal(DEFAULTS.vertrag_eskalation_vorlauf_tage, '7');
  assert.equal(DEFAULTS.cron_vertrag_erinnerungen_stunde, '6');
  assert.equal(DEFAULTS.cron_vertrag_erinnerungen_minute, '0');
  assert.equal(DEFAULTS.vertrag_erinnerungen_aktiv, '1');
  db.close();
});
