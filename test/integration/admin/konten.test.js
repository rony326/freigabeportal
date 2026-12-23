import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { upsertPerson } from '../../../src/db/personenRepo.js';
import { loadCurrentPerson } from '../../../src/middleware/roles.js';
import { loadNavFlags } from '../../../src/middleware/nav.js';
import { requirePermission } from '../../../src/middleware/permissions.js';
import { setBerechtigungenForPerson } from '../../../src/db/personBerechtigungenRepo.js';
import { createKontenRouter } from '../../../src/routes/admin/konten.js';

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
  app.use('/admin/konten', requirePermission(db, config, 'konten_verwalten'), createKontenRouter({ db }));
  return app;
}

function seedPersonen(db) {
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  for (const id of ['1', '2', '3', '4', '5']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
}

const KONTEN_ROUTES = [
  { method: 'get', path: '/admin/konten' },
  { method: 'get', path: '/admin/konten/neu' },
  { method: 'post', path: '/admin/konten' },
  { method: 'get', path: '/admin/konten/1/bearbeiten' },
  { method: 'post', path: '/admin/konten/1' },
  { method: 'post', path: '/admin/konten/1/deaktivieren' },
  { method: 'post', path: '/admin/konten/1/aktivieren' },
];

test('every Konten route returns 401 without any session, and no Konto is created', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  for (const { method, path } of KONTEN_ROUTES) {
    const res = await request(app)[method](path).type('form').send({ kontonummer: '3000', bezeichnung: 'X', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
    assert.equal(res.status, 401, `${method.toUpperCase()} ${path} should be 401 without a session`);
  }
  const count = db.prepare('SELECT COUNT(*) AS n FROM konten').get().n;
  assert.equal(count, 0, 'no Konto should have been created by the unauthenticated POST attempts');
  db.close();
});

test('every Konten route returns 403 for a logged-in non-admin (buchhaltung only)', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  upsertPerson(db, { id: '77', vorname: 'Nur', nachname: 'Buchhaltung', email: 'b@example.org', gruppen: ['10'], loggedInNow: true });
  const app = buildTestApp(db);
  for (const { method, path } of KONTEN_ROUTES) {
    const res = await request(app)[method](path).set('x-test-person-id', '77').type('form').send({ kontonummer: '3000', bezeichnung: 'X', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
    assert.equal(res.status, 403, `${method.toUpperCase()} ${path} should be 403 for a non-admin`);
  }
  db.close();
});

test('GET /admin/konten as portal-admin lists konten', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  db.close();
});

test('POST /admin/konten with valid data creates a Konto and redirects with a gespeichert marker', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const res = await request(app)
    .post('/admin/konten')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/admin/konten?gespeichert=1');
  const listRes = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.match(listRes.text, /Unterhalt/);
  db.close();
});

test('POST /admin/konten with two identical roles is rejected with a German error, no row created', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const res = await request(app)
    .post('/admin/konten')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ kontonummer: '3000', bezeichnung: 'X', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '1' });
  assert.equal(res.status, 400);
  assert.match(res.text, /unterschiedliche Personen/);
  const listRes = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.doesNotMatch(listRes.text, />X</);
  db.close();
});

test('GET /admin/konten/:id/bearbeiten pre-fills the form, POST /admin/konten/:id updates it', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  await request(app)
    .post('/admin/konten')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });

  const listRes = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  const idMatch = listRes.text.match(/\/admin\/konten\/(\d+)\/bearbeiten/);
  assert.ok(idMatch, 'expected an edit link in the list');
  const id = idMatch[1];

  const editRes = await request(app).get(`/admin/konten/${id}/bearbeiten`).set('x-test-person-id', '99');
  assert.equal(editRes.status, 200);
  assert.match(editRes.text, /value="3000"/);

  const updateRes = await request(app)
    .post(`/admin/konten/${id}`)
    .set('x-test-person-id', '99')
    .type('form')
    .send({ kontonummer: '3001', bezeichnung: 'Unterhalt neu', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  assert.equal(updateRes.status, 302);
  assert.equal(updateRes.headers.location, '/admin/konten?gespeichert=1');

  const listAfter = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.match(listAfter.text, /3001/);
  db.close();
});

test('a deactivated Konto is hidden from the default list, shown with ?alle=1, and Freigeber names (not raw ids) are rendered', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  await request(app)
    .post('/admin/konten')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });

  const listBefore = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  const idMatch = listBefore.text.match(/\/admin\/konten\/(\d+)\/bearbeiten/);
  const id = idMatch[1];
  const editAktiv = await request(app).get(`/admin/konten/${id}/bearbeiten`).set('x-test-person-id', '99');
  assert.match(editAktiv.text, /Konto deaktivieren/);
  assert.match(editAktiv.text, new RegExp(`action="/admin/konten/${id}/deaktivieren"[^>]*data-bestaetigen=`));
  assert.doesNotMatch(listBefore.text, /\/deaktivieren/, 'Deaktivieren steht nicht mehr in der Listenzeile');
  // Freigeber names, resolved from the seeded persons, appear instead of raw ids.
  assert.match(listBefore.text, /Person1 Muster/);
  assert.match(listBefore.text, /Person3 Muster/);

  const deactivateRes = await request(app).post(`/admin/konten/${id}/deaktivieren`).set('x-test-person-id', '99');
  assert.equal(deactivateRes.status, 302);

  const defaultList = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.doesNotMatch(defaultList.text, /Unterhalt/, 'the deactivated Konto should not appear in the default list');

  const allList = await request(app).get('/admin/konten?alle=1').set('x-test-person-id', '99');
  assert.match(allList.text, /Unterhalt/, 'the deactivated Konto should appear when ?alle=1 is requested');
  assert.match(allList.text, /Person1 Muster/);
  db.close();
});

test('POST /admin/konten/:id/aktivieren reactivates a deactivated Konto, which then reappears in the default list', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  await request(app)
    .post('/admin/konten')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });

  const listRes = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  const idMatch = listRes.text.match(/\/admin\/konten\/(\d+)\/bearbeiten/);
  const id = idMatch[1];
  await request(app).post(`/admin/konten/${id}/deaktivieren`).set('x-test-person-id', '99');

  const allListAfterDeactivate = await request(app).get('/admin/konten?alle=1').set('x-test-person-id', '99');
  assert.match(allListAfterDeactivate.text, new RegExp(`/admin/konten/${id}/aktivieren`), 'a Reaktivieren form should be rendered for the inactive Konto');
  assert.doesNotMatch(allListAfterDeactivate.text, new RegExp(`/admin/konten/${id}/deaktivieren`), 'no Deaktivieren form should be rendered in the list');
  const editInaktiv = await request(app).get(`/admin/konten/${id}/bearbeiten`).set('x-test-person-id', '99');
  assert.match(editInaktiv.text, new RegExp(`/admin/konten/${id}/aktivieren`), 'edit page offers Reaktivieren for an inactive Konto');
  assert.doesNotMatch(editInaktiv.text, new RegExp(`/admin/konten/${id}/deaktivieren`));
  const onlyInactive = await request(app).get('/admin/konten?inaktiv=1').set('x-test-person-id', '99');
  assert.match(onlyInactive.text, /Unterhalt/);
  assert.match(onlyInactive.text, /Inaktiv <span class="opacity-75">1<\/span>/);

  const reactivateRes = await request(app).post(`/admin/konten/${id}/aktivieren`).set('x-test-person-id', '99');
  assert.equal(reactivateRes.status, 302);

  const row = db.prepare('SELECT * FROM konten WHERE id = ?').get(Number(id));
  assert.equal(row.aktiv, 1);
  const defaultListAfter = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.match(defaultListAfter.text, /Unterhalt/, 'the reactivated Konto should reappear in the default list');
  db.close();
});

test('POST /admin/konten/:id/deaktivieren removes it from the default list but keeps the row', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  await request(app)
    .post('/admin/konten')
    .set('x-test-person-id', '99')
    .type('form')
    .send({ kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });

  const listRes = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  const idMatch = listRes.text.match(/\/admin\/konten\/(\d+)\/bearbeiten/);
  const id = idMatch[1];

  const deactivateRes = await request(app).post(`/admin/konten/${id}/deaktivieren`).set('x-test-person-id', '99');
  assert.equal(deactivateRes.status, 302);

  const listAfter = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.doesNotMatch(listAfter.text, /Unterhalt/);
  const row = db.prepare('SELECT * FROM konten WHERE id = ?').get(Number(id));
  assert.equal(row.aktiv, 0);
  db.close();
});

test('GET /admin/konten?gespeichert=1 shows the save confirmation; without it, it does not', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const withMarker = await request(app).get('/admin/konten?gespeichert=1').set('x-test-person-id', '99');
  assert.match(withMarker.text, /Gespeichert\./);
  const withoutMarker = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.doesNotMatch(withoutMarker.text, /Gespeichert\./);
  db.close();
});

test('GET /admin/konten returns 200 for a Manager', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/konten').set('x-test-person-id', '55');
  assert.equal(res.status, 200);
  assert.match(res.text, /href="\/admin\/konten"/);
  assert.match(res.text, /href="\/admin\/kreditoren"/);
  assert.doesNotMatch(res.text, /href="\/admin\/eskalation"/);
  assert.doesNotMatch(res.text, /href="\/admin\/erscheinungsbild"/);
  assert.doesNotMatch(res.text, /href="\/admin\/zeitstempel"/);
  db.close();
});

test('GET /admin/konten returns 200 for a plain person with exactly this individual grant, and 403 for a different one', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'Nur', nachname: 'Kreditoren', email: 'nur@example.org', gruppen: [], loggedInNow: true });
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/konten').set('x-test-person-id', '1');
  assert.equal(res.status, 403);

  setBerechtigungenForPerson(db, '1', ['konten_verwalten']);
  const res2 = await request(app).get('/admin/konten').set('x-test-person-id', '1');
  assert.equal(res2.status, 200);
  db.close();
});

const KONTO_FORM = { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' };

test('Konto anlegen mit Buchungsart Gutschrift: gespeichert und in der Liste sichtbar', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const res = await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...KONTO_FORM, buchungsart: 'gutschrift' });
  assert.equal(res.status, 302);
  assert.equal(db.prepare('SELECT buchungsart FROM konten').get().buchungsart, 'gutschrift');
  const liste = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.match(liste.text, /<th>Buchungsart<\/th>/);
  assert.match(liste.text, /Gutschrift/);
  db.close();
});

test('Konto ohne angegebene Buchungsart bekommt beides; ungültiger Wert wird mit 400 abgelehnt', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send(KONTO_FORM);
  assert.equal(db.prepare('SELECT buchungsart FROM konten').get().buchungsart, 'beides');
  const res = await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...KONTO_FORM, kontonummer: '3001', buchungsart: 'bar' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Buchungsart/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM konten').get().n, 1);
  db.close();
});

test('Bearbeiten zeigt die Buchungsart vorausgewählt; Änderung wird gespeichert und steht im Audit-Log', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...KONTO_FORM, buchungsart: 'rechnung' });
  const id = db.prepare('SELECT id FROM konten').get().id;
  const form = await request(app).get(`/admin/konten/${id}/bearbeiten`).set('x-test-person-id', '99');
  assert.match(form.text, /<option value="rechnung" selected>/);
  const res = await request(app).post(`/admin/konten/${id}`).set('x-test-person-id', '99').type('form').send({ ...KONTO_FORM, buchungsart: 'gutschrift' });
  assert.equal(res.status, 302);
  assert.equal(db.prepare('SELECT buchungsart FROM konten WHERE id = ?').get(id).buchungsart, 'gutschrift');
  const audit = db.prepare("SELECT vorher, nachher FROM audit_ereignisse WHERE objekt = 'konten' AND aktion = 'UPDATE'").all();
  assert.equal(audit.length, 1);
  assert.match(audit[0].vorher, /"buchungsart":"rechnung"/);
  assert.match(audit[0].nachher, /"buchungsart":"gutschrift"/);
  db.close();
});

test('M3: POST /admin/konten lehnt eine bereits vergebene Kontonummer ab (auch mit Leerzeichen und bei deaktiviertem Konto)', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const konto = { bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' };
  assert.equal((await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...konto, kontonummer: '3000' })).status, 302);

  const doppelt = await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...konto, kontonummer: ' 3000 ', bezeichnung: 'Zweites' });
  assert.equal(doppelt.status, 400);
  assert.match(doppelt.text, /Kontonummer 3000 ist bereits vergeben \(Unterhalt\)/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM konten').get().n, 1);

  db.prepare('UPDATE konten SET aktiv = 0').run();
  const deaktiviert = await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...konto, kontonummer: '3000', bezeichnung: 'Drittes' });
  assert.equal(deaktiviert.status, 400);
  assert.match(deaktiviert.text, /deaktiviert/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM konten').get().n, 1);
  db.close();
});

test('M3: POST /admin/konten/:id lehnt den Wechsel auf die Nummer eines anderen Kontos ab, die eigene Nummer bleibt speicherbar', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const konto = { freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' };
  await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...konto, kontonummer: '3000', bezeichnung: 'Unterhalt' });
  await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send({ ...konto, kontonummer: '4000', bezeichnung: 'Jugend' });
  const [a, b] = db.prepare('SELECT id FROM konten ORDER BY id').all().map((k) => k.id);

  const wechsel = await request(app).post(`/admin/konten/${b}`).set('x-test-person-id', '99').type('form').send({ ...konto, kontonummer: '3000', bezeichnung: 'Jugend' });
  assert.equal(wechsel.status, 400);
  assert.match(wechsel.text, /Kontonummer 3000 ist bereits vergeben/);
  assert.equal(db.prepare('SELECT kontonummer FROM konten WHERE id = ?').get(b).kontonummer, '4000');

  const eigen = await request(app).post(`/admin/konten/${a}`).set('x-test-person-id', '99').type('form').send({ ...konto, kontonummer: '3000', bezeichnung: 'Unterhalt neu' });
  assert.equal(eigen.status, 302);
  db.close();
});

test('Niedrig: mehrfach gesendete Felder im Kontoformular ergeben einen Eingabefehler (400) statt Fehler 500', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  const basis = 'freigeber1Id=1&stellvertreter1Id=2&freigeber2Id=3&stellvertreter2Id=4';
  const neu = await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send(`kontonummer=3000&bezeichnung=a&bezeichnung=b&${basis}`);
  assert.equal(neu.status, 400);
  assert.match(neu.text, /Bezeichnung: Bitte genau einen Text angeben/);
  const nummer = await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form').send(`kontonummer=1&kontonummer=2&bezeichnung=a&${basis}`);
  assert.equal(nummer.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM konten').get().n, 0);
  db.close();
});

test('M5: beim Deaktivieren eines Kontos mit laufenden Belegen sagt die Liste, wie viele es sind und was mit ihnen geschieht', async () => {
  const db = openDatabase(':memory:');
  seedPersonen(db);
  const app = buildTestApp(db);
  await request(app).post('/admin/konten').set('x-test-person-id', '99').type('form')
    .send({ kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kontoId = db.prepare('SELECT id FROM konten').get().id;
  const beleg = (status) => db.prepare("INSERT INTO jobs (eingang_am, quelle, dateiname, pdf_pfad, status, konto_id, zugewiesen_an) VALUES ('2026-12-01T08:00:00.000Z', 'scanner', 'a.pdf', '/tmp/a.pdf', ?, ?, '1')").run(status, kontoId);
  beleg('zugewiesen'); beleg('freigabe2'); beleg('freigabe2'); beleg('abgeholt');

  const res = await request(app).post(`/admin/konten/${kontoId}/deaktivieren`).set('x-test-person-id', '99');
  assert.equal(res.status, 302);
  const liste = await request(app).get(res.headers.location).set('x-test-person-id', '99');
  assert.match(liste.text, /Konto 3000 ist deaktiviert/);
  assert.match(liste.text, /2 Belege in Freigabe 2 laufen normal zu Ende/);
  assert.match(liste.text, /1 Beleg wartet noch auf die Kontierung und braucht ein anderes Konto/);

  const ohne = await request(app).get('/admin/konten').set('x-test-person-id', '99');
  assert.doesNotMatch(ohne.text, /ist deaktiviert\./);
  db.close();
});
