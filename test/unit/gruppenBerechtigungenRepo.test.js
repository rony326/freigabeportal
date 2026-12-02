import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { startwerteFuerGruppe } from '../../src/services/berechtigungKatalog.js';
import {
  listGruppenBerechtigungen, listAlleGruppenBerechtigungen, setGruppenBerechtigungen, seedGruppenBerechtigungen,
} from '../../src/db/gruppenBerechtigungenRepo.js';

test('openDatabase seedet die Gruppenrechte gemäss Startwerten', () => {
  const db = openDatabase(':memory:');
  for (const gruppe of ['superadmin', 'manager', 'buchhaltung']) {
    assert.deepEqual(listGruppenBerechtigungen(db, gruppe).sort(), startwerteFuerGruppe(gruppe).sort(), gruppe);
  }
  db.close();
});

test('erneutes Seeding überschreibt geänderte Rechte nicht', () => {
  const db = openDatabase(':memory:');
  setGruppenBerechtigungen(db, 'manager', ['konten_verwalten']);
  seedGruppenBerechtigungen(db);
  assert.deepEqual(listGruppenBerechtigungen(db, 'manager'), ['konten_verwalten']);
  db.close();
});

test('setGruppenBerechtigungen(superadmin, []) lässt gruppenrechte_verwalten stehen', () => {
  const db = openDatabase(':memory:');
  setGruppenBerechtigungen(db, 'superadmin', []);
  assert.deepEqual(listGruppenBerechtigungen(db, 'superadmin'), ['gruppenrechte_verwalten']);
  db.close();
});

test('setGruppenBerechtigungen speichert nur gültige, vergebbare Rechte', () => {
  const db = openDatabase(':memory:');
  setGruppenBerechtigungen(db, 'manager', ['gruppenrechte_verwalten', 'unbekannt', 'konten_verwalten']);
  assert.deepEqual(listGruppenBerechtigungen(db, 'manager'), ['konten_verwalten']);
  db.close();
});

test('unbekannte Gruppe wird abgelehnt', () => {
  const db = openDatabase(':memory:');
  assert.throws(() => setGruppenBerechtigungen(db, 'admin', ['konten_verwalten']), /Gruppe/);
  db.close();
});

test('listAlleGruppenBerechtigungen liefert alle drei Gruppen, auch leere', () => {
  const db = openDatabase(':memory:');
  const alle = listAlleGruppenBerechtigungen(db);
  assert.deepEqual(Object.keys(alle).sort(), ['buchhaltung', 'manager', 'superadmin']);
  assert.deepEqual(alle.buchhaltung, []);
  db.close();
});

test('setGruppenBerechtigungen funktioniert innerhalb einer äusseren Transaktion', () => {
  const db = openDatabase(':memory:');
  db.exec('BEGIN');
  setGruppenBerechtigungen(db, 'manager', ['konten_verwalten']);
  db.exec('ROLLBACK');
  assert.ok(listGruppenBerechtigungen(db, 'manager').length > 1, 'Rollback macht die Änderung rückgängig');
  db.close();
});

test('ergaenzeSuperadminRecht vergibt ein neues Recht auf bestehender DB genau einmal', async () => {
  const { ergaenzeSuperadminRecht } = await import('../../src/db/gruppenBerechtigungenRepo.js');
  const db = openDatabase(':memory:');
  db.prepare("DELETE FROM gruppen_berechtigungen WHERE gruppe = 'superadmin' AND berechtigung = 'vertraege_verwalten'").run();
  ergaenzeSuperadminRecht(db, 'vertraege_verwalten');
  ergaenzeSuperadminRecht(db, 'vertraege_verwalten');
  const n = db.prepare("SELECT COUNT(*) AS n FROM gruppen_berechtigungen WHERE gruppe = 'superadmin' AND berechtigung = 'vertraege_verwalten'").get().n;
  assert.equal(n, 1);
  assert.ok(!listGruppenBerechtigungen(db, 'manager').includes('vertraege_verwalten'));
  db.close();
});

test('openDatabase ergänzt vertraege_verwalten für Superadmin auf einer bereits geseedeten Datei-DB', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-'));
  const datei = path.join(dir, 't.db');
  let db = openDatabase(datei);
  db.prepare("DELETE FROM gruppen_berechtigungen WHERE gruppe = 'superadmin' AND berechtigung = 'vertraege_verwalten'").run();
  db.close();
  db = openDatabase(datei);
  assert.ok(listGruppenBerechtigungen(db, 'superadmin').includes('vertraege_verwalten'));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
