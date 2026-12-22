import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { seedDefaults } from '../../../src/db/adminConfigRepo.js';
import { upsertPerson } from '../../../src/db/personenRepo.js';
import { loadCurrentPerson, requireRole } from '../../../src/middleware/roles.js';
import { loadNavFlags } from '../../../src/middleware/nav.js';
import { createWaehrungenRouter } from '../../../src/routes/admin/waehrungen.js';
import { listWaehrungen, listWaehlbareWaehrungen, waehlbarerKurs, setzeWaehrung } from '../../../src/db/waehrungenRepo.js';

function buildTestApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../../views', import.meta.url).pathname);
  app.use((req, res, next) => {
    res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null };
    next();
  });
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => { req.session = { personId: req.headers['x-test-person-id'] }; next(); });
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' } };
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/admin/waehrungen', requireRole(config, 'superadmin'), createWaehrungenRouter({ db }));
  return app;
}

function setup() {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  return { db, app: buildTestApp(db) };
}

test('EUR ist vorbereitet, aber nicht wählbar; nur CHF steht zur Wahl', () => {
  const { db } = setup();
  assert.deepEqual(listWaehrungen(db).map((w) => [w.code, w.kurs, w.aktiv]), [['EUR', null, false]]);
  assert.deepEqual(listWaehlbareWaehrungen(db), [{ code: 'CHF', kurs: 1 }]);
  assert.equal(waehlbarerKurs(db, 'EUR'), null);
  assert.equal(waehlbarerKurs(db, 'CHF'), 1);
});

test('setzeWaehrung: aktiv braucht Kurs, CHF und ungültige Codes werden abgelehnt', () => {
  const { db } = setup();
  assert.throws(() => setzeWaehrung(db, { code: 'EUR', kurs: null, aktiv: true }));
  assert.throws(() => setzeWaehrung(db, { code: 'CHF', kurs: 1, aktiv: true }));
  assert.throws(() => setzeWaehrung(db, { code: 'eur', kurs: 1, aktiv: true }));
  assert.throws(() => setzeWaehrung(db, { code: 'EUR', kurs: -1, aktiv: false }));
  setzeWaehrung(db, { code: 'EUR', kurs: 0.935, aktiv: true, personId: '99' });
  assert.equal(waehlbarerKurs(db, 'EUR'), 0.935);
  setzeWaehrung(db, { code: 'EUR', kurs: 0.935, aktiv: false });
  assert.equal(waehlbarerKurs(db, 'EUR'), null);
});

test('Admin speichert Kurs, aktiviert EUR und legt USD an; Änderung steht im Audit-Log', async () => {
  const { db, app } = setup();
  const res = await request(app).post('/admin/waehrungen').set('x-test-person-id', '99').type('form')
    .send({ kurs_EUR: '0,9350', aktiv_EUR: '1', neuCode: 'usd', neuKurs: '0.88', neuAktiv: '1' });
  assert.equal(res.status, 302);
  assert.deepEqual(JSON.parse(JSON.stringify(listWaehlbareWaehrungen(db))), [{ code: 'CHF', kurs: 1 }, { code: 'EUR', kurs: 0.935 }, { code: 'USD', kurs: 0.88 }]);
  const audit = db.prepare("SELECT COUNT(*) AS n FROM audit_ereignisse WHERE objekt = 'waehrungen'").get().n;
  assert.ok(audit >= 2);
  const seite = await request(app).get('/admin/waehrungen').set('x-test-person-id', '99');
  assert.equal(seite.status, 200);
  assert.match(seite.text, /Währungen/);
});

test('Aktiv ohne Kurs, ungültiger Kurs, CHF und doppelte Währung werden mit Fehler abgelehnt, nichts gespeichert', async () => {
  const { db, app } = setup();
  for (const body of [
    { aktiv_EUR: '1', kurs_EUR: '' },
    { kurs_EUR: 'abc' },
    { neuCode: 'CHF', neuKurs: '1' },
    { neuCode: 'EUR', neuKurs: '1' },
    { neuCode: 'US', neuKurs: '1' },
    { neuCode: 'USD', neuKurs: '0' },
  ]) {
    const res = await request(app).post('/admin/waehrungen').set('x-test-person-id', '99').type('form').send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(listWaehrungen(db).map((w) => w.code), ['EUR']);
});

test('Ohne Anmeldung 401, als Manager 403', async () => {
  const { db, app } = setup();
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'm@example.org', gruppen: ['30'], loggedInNow: true });
  assert.equal((await request(app).get('/admin/waehrungen')).status, 401);
  assert.equal((await request(app).post('/admin/waehrungen').type('form').send({})).status, 401);
  assert.equal((await request(app).get('/admin/waehrungen').set('x-test-person-id', '55')).status, 403);
});
