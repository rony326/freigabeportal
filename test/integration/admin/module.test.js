import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { seedDefaults, getConfigValue, setConfigValue } from '../../../src/db/adminConfigRepo.js';
import { upsertPerson } from '../../../src/db/personenRepo.js';
import { loadCurrentPerson, requireRole } from '../../../src/middleware/roles.js';
import { loadNavFlags } from '../../../src/middleware/nav.js';
import { createModuleRouter } from '../../../src/routes/admin/module.js';

function buildTestApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../../views', import.meta.url).pathname);
  app.use((req, res, next) => {
    res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null };
    next();
  });
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.session = { personId: req.headers['x-test-person-id'] };
    next();
  });
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' } };
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/admin/module', requireRole(config, 'superadmin'), createModuleRouter({ db }));
  return app;
}

function seedAdmin(db) {
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
}

const MODULE_ROUTES = [
  { method: 'get', path: '/admin/module' },
  { method: 'post', path: '/admin/module' },
];

test('every Module route returns 401 without any session, and config is untouched', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const app = buildTestApp(db);
  for (const { method, path } of MODULE_ROUTES) {
    const res = await request(app)[method](path).type('form').send({ spesenAktiv: '1' });
    assert.equal(res.status, 401, `${method.toUpperCase()} ${path} should be 401 without a session`);
  }
  assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '1');
  db.close();
});

test('every Module route returns 403 for a logged-in non-admin (Manager)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const app = buildTestApp(db);
  for (const { method, path } of MODULE_ROUTES) {
    const res = await request(app)[method](path).set('x-test-person-id', '55').type('form').send({ spesenAktiv: '1' });
    assert.equal(res.status, 403, `${method.toUpperCase()} ${path} should be 403 for a non-superadmin`);
  }
  db.close();
});

test('GET /admin/module shows the Spesenmodul checkbox checked when the module is enabled', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/module').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.match(res.text, /name="spesenAktiv"[^>]*checked/);
  db.close();
});

test('GET /admin/module shows the Spesenmodul checkbox unchecked when disabled', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  setConfigValue(db, 'modul_spesen_aktiv', '0');
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/module').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /name="spesenAktiv"[^>]*checked/);
  db.close();
});

test('POST /admin/module with the checkbox unchecked (absent field) disables the module', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  const app = buildTestApp(db);
  const res = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({});
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/admin/module?gespeichert=1');
  assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '0');
  db.close();
});

test('POST /admin/module with the checkbox checked re-enables the module', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  setConfigValue(db, 'modul_spesen_aktiv', '0');
  const app = buildTestApp(db);
  const res = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ spesenAktiv: '1' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '1');
  db.close();
});

test('GET /admin/module shows the strikte Freigeber1-Prüfung checkbox unchecked by default', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/module').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /name="strikteFreigeber1Pruefung"[^>]*checked/);
  db.close();
});

test('POST /admin/module with strikteFreigeber1Pruefung checked activates it, independently of spesenAktiv', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  const app = buildTestApp(db);
  const res = await request(app)
    .post('/admin/module')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ spesenAktiv: '1', strikteFreigeber1Pruefung: '1' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'kontierung_strikte_freigeber1_pruefung'), '1');
  assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '1');
  db.close();
});

test('POST /admin/module without strikteFreigeber1Pruefung (unchecked) turns it off', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  setConfigValue(db, 'kontierung_strikte_freigeber1_pruefung', '1');
  const app = buildTestApp(db);
  const res = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ spesenAktiv: '1' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'kontierung_strikte_freigeber1_pruefung'), '0');
  db.close();
});

test('GET /admin/module shows the audit_log_lokale_zeit checkbox pre-checked when enabled', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  setConfigValue(db, 'audit_log_lokale_zeit', '1');
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/module').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="auditLogLokaleZeit"[^>]*checked/);
  db.close();
});

test('POST /admin/module persists audit_log_lokale_zeit as "1" when the checkbox is sent, "0" when omitted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  const app = buildTestApp(db);

  const checked = await request(app)
    .post('/admin/module')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ spesenAktiv: '1', auditLogLokaleZeit: '1' });
  assert.equal(checked.status, 302);
  assert.equal(getConfigValue(db, 'audit_log_lokale_zeit'), '1');

  const unchecked = await request(app)
    .post('/admin/module')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ spesenAktiv: '1' });
  assert.equal(unchecked.status, 302);
  assert.equal(getConfigValue(db, 'audit_log_lokale_zeit'), '0', 'an omitted checkbox field must clear the flag, not leave the old value in place');

  db.close();
});

test('POST /admin/module speichert modul_rapporte_aktiv aus der Checkbox rapporteAktiv', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  const app = buildTestApp(db);
  assert.equal(getConfigValue(db, 'modul_rapporte_aktiv'), '0');
  const get = await request(app).get('/admin/module').set('x-test-person-id', '99');
  assert.doesNotMatch(get.text, /name="rapporteAktiv"[^>]*checked/);
  await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ rapporteAktiv: '1' });
  assert.equal(getConfigValue(db, 'modul_rapporte_aktiv'), '1');
  const get2 = await request(app).get('/admin/module').set('x-test-person-id', '99');
  assert.match(get2.text, /name="rapporteAktiv"[^>]*checked/);
  await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({});
  assert.equal(getConfigValue(db, 'modul_rapporte_aktiv'), '0');
  db.close();
});

test('Auswertung: Schwelle "länger offen" hat Default 14 und wird auf Module angezeigt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  assert.equal(getConfigValue(db, 'auswertung_offen_schwelle_tage'), '14');
  const res = await request(buildTestApp(db)).get('/admin/module').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.match(res.text, /name="auswertungOffenSchwelleTage"[^>]*value="14"/);
  db.close();
});

test('Auswertung: Schwelle speichern (gültig) und ablehnen (ausserhalb 1–365) ohne Teilspeicherung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  const app = buildTestApp(db);
  const ok = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ spesenAktiv: '1', auswertungOffenSchwelleTage: '30' });
  assert.equal(ok.status, 302);
  assert.equal(getConfigValue(db, 'auswertung_offen_schwelle_tage'), '30');
  for (const wert of ['0', '366', 'abc', '2.5']) {
    const res = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ auswertungOffenSchwelleTage: wert });
    assert.equal(res.status, 400, wert);
    assert.match(res.text, /zwischen 1 und 365/);
    assert.equal(getConfigValue(db, 'auswertung_offen_schwelle_tage'), '30');
    assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '1', 'nichts anderes gespeichert');
  }
  db.close();
});

test('M7: ein Formular ohne Haken schaltet nicht mehrere Module auf einmal ab, sondern fragt zuerst nach', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  for (const schluessel of ['modul_spesen_aktiv', 'modul_kreditkarten_aktiv', 'modul_rapporte_aktiv', 'kontierung_strikte_freigeber1_pruefung']) setConfigValue(db, schluessel, '1');
  const app = buildTestApp(db);

  const res = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ auswertungOffenSchwelleTage: '14' });
  assert.equal(res.status, 200);
  assert.match(res.text, /Wirklich mehrere Schalter auf einmal ausschalten\?/);
  assert.match(res.text, /Spesen/);
  assert.match(res.text, /Kreditkarten/);
  assert.match(res.text, /Rapporte/);
  assert.match(res.text, /name="bestaetigt" value="ja"/);
  assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '1', 'noch nichts gespeichert');
  assert.equal(getConfigValue(db, 'modul_rapporte_aktiv'), '1');

  const ja = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ auswertungOffenSchwelleTage: '14', bestaetigt: 'ja' });
  assert.equal(ja.status, 302);
  assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '0');
  assert.equal(getConfigValue(db, 'modul_rapporte_aktiv'), '0');
  db.close();
});

test('M7: ein einzelnes Modul ausschalten geht ohne Rückfrage, die Rückfrage trägt die übrigen Haken weiter', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedAdmin(db);
  for (const schluessel of ['modul_spesen_aktiv', 'modul_kreditkarten_aktiv', 'modul_rapporte_aktiv']) setConfigValue(db, schluessel, '1');
  const app = buildTestApp(db);

  const eins = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ spesenAktiv: '1', kreditkartenAktiv: '1' });
  assert.equal(eins.status, 302);
  assert.equal(getConfigValue(db, 'modul_rapporte_aktiv'), '0');

  const zwei = await request(app).post('/admin/module').set('x-test-person-id', '99').type('form').send({ auditLogLokaleZeit: '1' });
  assert.equal(zwei.status, 200);
  assert.match(zwei.text, /name="auditLogLokaleZeit" value="1"/);
  assert.equal(getConfigValue(db, 'modul_spesen_aktiv'), '1');
  db.close();
});
