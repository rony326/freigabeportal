import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { upsertPerson } from '../../../src/db/personenRepo.js';
import { seedDefaults } from '../../../src/db/adminConfigRepo.js';
import { getKreditkarteById, listErfasserIds, createKreditkarte } from '../../../src/db/kreditkartenRepo.js';
import { loadCurrentPerson } from '../../../src/middleware/roles.js';
import { loadNavFlags } from '../../../src/middleware/nav.js';
import { requirePermission } from '../../../src/middleware/permissions.js';
import { createKreditkartenAdminRouter } from '../../../src/routes/admin/kreditkarten.js';
import { setBerechtigungenForPerson } from '../../../src/db/personBerechtigungenRepo.js';

const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' } };

function buildApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../../views', import.meta.url).pathname);
  app.use((req, res, next) => { res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null }; next(); });
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => { req.session = { personId: req.headers['x-test-person-id'] }; next(); });
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/admin/kreditkarten', requirePermission(db, config, 'kreditkarten_verwalten'), createKreditkartenAdminRouter({ db }));
  return app;
}

function setup() {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Ad', nachname: 'Min', email: 'a@example.org', gruppen: ['20'] });
  upsertPerson(db, { id: '2', vorname: 'Ver', nachname: 'Antwortlich', email: 'v@example.org', gruppen: [] });
  upsertPerson(db, { id: '3', vorname: 'Er', nachname: 'Fasser', email: 'e@example.org', gruppen: [] });
  return db;
}

test('GET /admin/kreditkarten is 403 without kreditkarten_verwalten, 200 with it', async () => {
  const db = setup();
  const app = buildApp(db);
  assert.equal((await request(app).get('/admin/kreditkarten').set('x-test-person-id', '3')).status, 403);
  setBerechtigungenForPerson(db, '3', ['kreditkarten_verwalten']);
  assert.equal((await request(app).get('/admin/kreditkarten').set('x-test-person-id', '3')).status, 200);
  db.close();
});

test('POST /admin/kreditkarten creates a card in Modus B with an Erfasser list', async () => {
  const db = setup();
  const res = await request(buildApp(db))
    .post('/admin/kreditkarten')
    .set('x-test-person-id', '1')
    .type('form')
    .send({ bezeichnung: 'Visa Jugend', karteEndziffern: '4242', karteninhaberName: 'Anna', verantwortlichId: '2', erfasserIds: ['3'] });
  assert.equal(res.status, 302);
  const karte = getKreditkarteById(db, 1);
  assert.equal(karte.erfassung_offen, 0);
  assert.equal(karte.verantwortlich_id, '2');
  assert.deepEqual(listErfasserIds(db, 1), ['3']);
  db.close();
});

test('POST /admin/kreditkarten rejects bad Endziffern and a missing Bezeichnung with 400', async () => {
  const db = setup();
  const res = await request(buildApp(db))
    .post('/admin/kreditkarten')
    .set('x-test-person-id', '1')
    .type('form')
    .send({ bezeichnung: '', karteEndziffern: '4242 1111', verantwortlichId: '2', erfassungOffen: '1' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Bezeichnung/);
  assert.match(res.text, /vier Ziffern/);
  assert.equal(getKreditkarteById(db, 1), null);
  db.close();
});

test('deaktivieren/aktivieren toggles the card', async () => {
  const db = setup();
  const id = createKreditkarte(db, { bezeichnung: 'A', verantwortlichId: '2', erfassungOffen: true });
  const app = buildApp(db);
  await request(app).post(`/admin/kreditkarten/${id}/deaktivieren`).set('x-test-person-id', '1');
  assert.equal(getKreditkarteById(db, id).aktiv, 0);
  await request(app).post(`/admin/kreditkarten/${id}/aktivieren`).set('x-test-person-id', '1');
  assert.equal(getKreditkarteById(db, id).aktiv, 1);
  db.close();
});

test('POST /admin/kreditkarten validates the Absender-Muster like the Zuweisungsregeln', async () => {
  const db = setup();
  const app = buildApp(db);
  const karte = (absenderMuster) => ({ bezeichnung: 'Visa', verantwortlichId: '2', erfassungOffen: '1', absenderMuster });
  for (const ungueltig of ['ch', 'abrechnung@bank', 'viseca ch']) {
    const res = await request(app).post('/admin/kreditkarten').set('x-test-person-id', '1').type('form').send(karte(ungueltig));
    assert.equal(res.status, 400, ungueltig);
    assert.match(res.text, /Absender-Muster muss eine gültige E-Mail-Adresse oder Domain sein/);
  }
  assert.equal(listKreditkartenCount(db), 0);
  for (const gueltig of ['viseca.ch', 'abrechnung@bank.ch']) {
    const res = await request(app).post('/admin/kreditkarten').set('x-test-person-id', '1').type('form').send(karte(gueltig));
    assert.equal(res.status, 302, gueltig);
  }
  const id = createKreditkarte(db, { bezeichnung: 'Alt', verantwortlichId: '2', erfassungOffen: true });
  const edit = await request(app).post(`/admin/kreditkarten/${id}`).set('x-test-person-id', '1').type('form').send(karte('ch'));
  assert.equal(edit.status, 400);
  assert.equal(getKreditkarteById(db, id).absender_muster, null);
  db.close();
});

function listKreditkartenCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM kreditkarten').get().n;
}

test('M3: zwei Karten mit demselben Absender-Muster brauchen je eigene Endziffern, sonst sind ihre Abrechnungen nicht zu unterscheiden', async () => {
  const db = setup();
  const app = buildApp(db);
  const karte = (felder) => ({ bezeichnung: 'Visa', verantwortlichId: '2', erfassungOffen: '1', absenderMuster: 'viseca.ch', ...felder });
  const senden = (felder, id = '') => request(app).post(`/admin/kreditkarten${id}`).set('x-test-person-id', '1').type('form').send(karte(felder));
  assert.equal((await senden({ bezeichnung: 'Visa Jugend' })).status, 302);

  const ohneZiffern = await senden({ bezeichnung: 'Visa Büro' });
  assert.equal(ohneZiffern.status, 400);
  assert.match(ohneZiffern.text, /«Visa Jugend» hat denselben Absender/);
  assert.match(ohneZiffern.text, /Endziffern/);

  const andereOhne = await senden({ bezeichnung: 'Visa Büro', karteEndziffern: '2222' });
  assert.equal(andereOhne.status, 400, 'die bestehende Karte hat noch keine Endziffern');
  assert.match(andereOhne.text, /bei «Visa Jugend» zuerst die Endziffern/);
  assert.equal(listKreditkartenCount(db), 1);

  assert.equal((await senden({ bezeichnung: 'Visa Jugend', karteEndziffern: '1111' }, '/1')).status, 302, 'die eigene Karte bleibt speicherbar');
  const gleiche = await senden({ bezeichnung: 'Visa Büro', karteEndziffern: '1111' });
  assert.equal(gleiche.status, 400);
  assert.match(gleiche.text, /dieselben Endziffern/);
  assert.equal((await senden({ bezeichnung: 'Visa Büro', karteEndziffern: '2222' })).status, 302);
  assert.equal(listKreditkartenCount(db), 2);
  db.close();
});

test('Niedrig: mehrfach gesendete Felder im Kartenformular ergeben einen Eingabefehler (400) statt Fehler 500', async () => {
  const db = setup();
  const res = await request(buildApp(db)).post('/admin/kreditkarten').set('x-test-person-id', '1').type('form').send('bezeichnung=a&bezeichnung=b&verantwortlichId=2&erfassungOffen=1');
  assert.equal(res.status, 400);
  assert.match(res.text, /Bezeichnung: Bitte genau einen Text angeben/);
  assert.equal(listKreditkartenCount(db), 0);
  db.close();
});
