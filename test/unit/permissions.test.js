import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { setBerechtigungenForPerson } from '../../src/db/personBerechtigungenRepo.js';
import { startwerteFuerGruppe } from '../../src/services/berechtigungKatalog.js';
import { loadCurrentPerson } from '../../src/middleware/roles.js';
import { GRANTABLE_BERECHTIGUNGEN, BERECHTIGUNG_LABELS, personHasPermission, requirePermission, requireAdminAreaAccess } from '../../src/middleware/permissions.js';

const CONFIG = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' } };

test('GRANTABLE_BERECHTIGUNGEN lists exactly the catalog permissions, separating sync reading and writing', () => {
  assert.deepEqual(
    [...GRANTABLE_BERECHTIGUNGEN].sort(),
    ['abgelehnt_verwalten', 'audit_log_einsehen', 'betrieb_einsehen', 'geplante_jobs_verwalten', 'konten_verwalten', 'kreditkarten_verwalten', 'kreditoren_verwalten', 'mails_einsehen', 'pool_zuweisen', 'sync_einsehen', 'sync_verwalten', 'vorgaenge_einsehen', 'workflow_eingreifen', 'auswertung_einsehen', 'budgets_verwalten', 'personen_einsehen', 'testmodus_nutzen', 'benachrichtigungen_verwalten', 'erscheinungsbild_verwalten', 'ersteinrichtung_verwalten', 'zeitstempel_verwalten', 'backup_verwalten', 'module_verwalten', 'dateiquarantaene_verwalten', 'wartungsmodus_schalten', 'vertraege_verwalten'].sort()
  );
});

test('vorgaenge_einsehen hat ein Label und workflow_eingreifen heisst jetzt "In laufende Vorgänge eingreifen"', () => {
  assert.equal(BERECHTIGUNG_LABELS.vorgaenge_einsehen, 'Laufende Vorgänge einsehen');
  assert.equal(BERECHTIGUNG_LABELS.workflow_eingreifen, 'In laufende Vorgänge eingreifen');
});

test('kreditkarten_verwalten is grantable and labelled', () => {
  assert.ok(GRANTABLE_BERECHTIGUNGEN.includes('kreditkarten_verwalten'));
  assert.equal(BERECHTIGUNG_LABELS.kreditkarten_verwalten, 'Kreditkarten verwalten');
});

test('personHasPermission: superadmin has every grantable permission without any individual grant', () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@b.ch', gruppen: ['20'], loggedInNow: false });
  const person = { churchtools_person_id: '1', gruppen: ['20'] };
  for (const permission of GRANTABLE_BERECHTIGUNGEN) {
    assert.equal(personHasPermission(db, CONFIG, person, permission), true, permission);
  }
  db.close();
});

test('personHasPermission: manager hat genau die Startwert-Rechte der Gruppe', () => {
  const db = openDatabase(':memory:');
  const person = { churchtools_person_id: '1', gruppen: ['30'] };
  const erwartet = startwerteFuerGruppe('manager');
  for (const permission of GRANTABLE_BERECHTIGUNGEN) {
    assert.equal(personHasPermission(db, CONFIG, person, permission), erwartet.includes(permission), permission);
  }
  db.close();
});

test('personHasPermission: a plain person only has an individually granted permission', () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@b.ch', gruppen: [], loggedInNow: false });
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const person = { churchtools_person_id: '1', gruppen: [] };
  assert.equal(personHasPermission(db, CONFIG, person, 'kreditoren_verwalten'), true);
  assert.equal(personHasPermission(db, CONFIG, person, 'konten_verwalten'), false);
  db.close();
});

test('personHasPermission returns false for a null person', () => {
  const db = openDatabase(':memory:');
  assert.equal(personHasPermission(db, CONFIG, null, 'konten_verwalten'), false);
  db.close();
});

function buildPermissionTestApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../views', import.meta.url).pathname);
  app.use((req, res, next) => {
    req.session = { personId: req.headers['x-test-person-id'] };
    next();
  });
  app.use(loadCurrentPerson(db));
  app.get('/needs-konten', requirePermission(db, CONFIG, 'konten_verwalten'), (req, res) => res.json({ ok: true }));
  app.get('/admin-area', requireAdminAreaAccess(db, CONFIG), (req, res) => res.json({ ok: true }));
  return app;
}

test('requirePermission returns 401 when nobody is logged in', async () => {
  const db = openDatabase(':memory:');
  const app = buildPermissionTestApp(db);
  const res = await request(app).get('/needs-konten');
  assert.equal(res.status, 401);
  db.close();
});

test('requirePermission returns 403 for a logged-in person without the permission', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@b.ch', gruppen: [], loggedInNow: true });
  const app = buildPermissionTestApp(db);
  const res = await request(app).get('/needs-konten').set('x-test-person-id', '1');
  assert.equal(res.status, 403);
  db.close();
});

test('requirePermission calls next for a person with the individual grant', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@b.ch', gruppen: [], loggedInNow: true });
  setBerechtigungenForPerson(db, '1', ['konten_verwalten']);
  const app = buildPermissionTestApp(db);
  const res = await request(app).get('/needs-konten').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  db.close();
});

test('requireAdminAreaAccess rejects a person with zero roles and zero individual grants', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@b.ch', gruppen: [], loggedInNow: true });
  const app = buildPermissionTestApp(db);
  const res = await request(app).get('/admin-area').set('x-test-person-id', '1');
  assert.equal(res.status, 403);
  db.close();
});

test('requireAdminAreaAccess allows a person with exactly one individual grant', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@b.ch', gruppen: [], loggedInNow: true });
  setBerechtigungenForPerson(db, '1', ['mails_einsehen']);
  const app = buildPermissionTestApp(db);
  const res = await request(app).get('/admin-area').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  db.close();
});

test('requireAdminAreaAccess allows a manager with zero individual grants', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@b.ch', gruppen: ['30'], loggedInNow: true });
  const app = buildPermissionTestApp(db);
  const res = await request(app).get('/admin-area').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  db.close();
});

test('auswertung_einsehen und budgets_verwalten sind vergebbar und beschriftet', () => {
  assert.ok(GRANTABLE_BERECHTIGUNGEN.includes('auswertung_einsehen'));
  assert.ok(GRANTABLE_BERECHTIGUNGEN.includes('budgets_verwalten'));
  assert.equal(BERECHTIGUNG_LABELS.auswertung_einsehen, 'Auswertung einsehen (alle Konten)');
  assert.equal(BERECHTIGUNG_LABELS.budgets_verwalten, 'Budgets verwalten');
});

test('auswertung_einsehen kann einer Person in der Datenbank zugewiesen werden', () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '7', vorname: 'K', nachname: 'Assier', email: 'k@b.ch', gruppen: [], loggedInNow: false });
  db.prepare("INSERT INTO person_berechtigungen (person_id, berechtigung) VALUES ('7', 'auswertung_einsehen'), ('7', 'budgets_verwalten')").run();
  const person = { churchtools_person_id: '7', gruppen: [] };
  assert.equal(personHasPermission(db, CONFIG, person, 'auswertung_einsehen'), true);
  assert.equal(personHasPermission(db, CONFIG, person, 'budgets_verwalten'), true);
  db.close();
});
