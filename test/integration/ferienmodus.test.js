import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, getPersonById, setFerienmodus, deactivatePerson } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { loadCurrentPerson, requireLogin } from '../../src/middleware/roles.js';
import { createFerienmodusRouter } from '../../src/routes/ferienmodus.js';

function buildTestApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../views', import.meta.url).pathname);
  app.use((req, res, next) => {
    res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null };
    next();
  });
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.session = { personId: req.headers['x-test-person-id'] };
    next();
  });
  app.use(loadCurrentPerson(db));
  // Feste Uhr: Die Tests rechnen mit Daten im September 2026 (Abwesenheiten in der Vergangenheit werden abgelehnt).
  app.use('/ferienmodus', requireLogin(), createFerienmodusRouter({ db, heute: () => '2026-09-01' }));
  return app;
}

function seedKontoAndPersonen(db) {
  for (const id of ['1', '2', '3', '4', '5']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  // Person 5 shares no Konto role with person 1 — not a valid Stellvertreter candidate for them.
  return createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
}

test('GET /ferienmodus shows no active period by default', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const app = buildTestApp(db);

  const res = await request(app).get('/ferienmodus').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /kein Ferienmodus/i);
  db.close();
});

test('POST /ferienmodus sets the period and stellvertreter, then GET reflects it', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const app = buildTestApp(db);

  const postRes = await request(app)
    .post('/ferienmodus')
    .set('x-test-person-id', '1')
    .type('form')
    .send({ von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });
  assert.equal(postRes.status, 302);

  const person = getPersonById(db, '1');
  assert.equal(person.ferienmodus_von, '2026-09-10');
  assert.equal(person.ferienmodus_stellvertreter_id, '2');

  const getRes = await request(app).get('/ferienmodus').set('x-test-person-id', '1');
  assert.match(getRes.text, /2026-09-10/);
  assert.match(getRes.text, /Person2 Muster/);
  db.close();
});

test('POST /ferienmodus with aktion=beenden clears the period', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const app = buildTestApp(db);
  await request(app).post('/ferienmodus').set('x-test-person-id', '1').type('form').send({ von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });

  const res = await request(app).post('/ferienmodus').set('x-test-person-id', '1').type('form').send({ aktion: 'beenden' });
  assert.equal(res.status, 302);
  const person = getPersonById(db, '1');
  assert.equal(person.ferienmodus_von, null);
  db.close();
});

test('POST /ferienmodus rejects a stellvertreter outside the candidate list', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const app = buildTestApp(db);

  const res = await request(app)
    .post('/ferienmodus')
    .set('x-test-person-id', '1')
    .type('form')
    .send({ von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '5' });
  assert.equal(res.status, 400);
  assert.match(res.text, /gültigen Stellvertreter/);
  const person = getPersonById(db, '1');
  assert.equal(person.ferienmodus_von, null);
  db.close();
});

test('POST /ferienmodus rejects bis before von', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const app = buildTestApp(db);

  const res = await request(app)
    .post('/ferienmodus')
    .set('x-test-person-id', '1')
    .type('form')
    .send({ von: '2026-09-24', bis: '2026-09-10', stellvertreterId: '2' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Bis-Datum/);
  db.close();
});

test('GET /ferienmodus shows a distinct "geplant" banner when the period starts in the future', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '1', { von: '2999-01-01', bis: '2999-01-31', stellvertreterId: '2' });
  const app = buildTestApp(db);

  const res = await request(app).get('/ferienmodus').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Geplanter Ferienmodus/);
  assert.doesNotMatch(res.text, /Aktueller Ferienmodus/);
  db.close();
});

test('GET /ferienmodus shows a distinct "aktiv" banner when today falls within the period', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  const app = buildTestApp(db);

  const res = await request(app).get('/ferienmodus').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Aktueller Ferienmodus/);
  assert.doesNotMatch(res.text, /Geplanter Ferienmodus/);
  assert.doesNotMatch(res.text, /Ferienmodus beendet/);
  db.close();
});

test('GET /ferienmodus shows a distinct "abgelaufen" banner once the period has already ended', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2000-01-31', stellvertreterId: '2' });
  const app = buildTestApp(db);

  const res = await request(app).get('/ferienmodus').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Ferienmodus beendet/);
  assert.doesNotMatch(res.text, /Aktueller Ferienmodus/);
  db.close();
});

test('GET /ferienmodus still shows the Stellvertreter\'s name once they drop out of the candidate list (deactivated)', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  deactivatePerson(db, '2');
  const app = buildTestApp(db);

  const res = await request(app).get('/ferienmodus').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Person2 Muster/, 'the name must still render even though person 2 no longer appears in kandidaten');
  db.close();
});

// --- Sperre: Stellvertretung darf im selben Zeitraum nicht selbst abwesend sein (Prüfbericht 2026-12-05) ---

const ferienSetzen = (app, personId, body) => request(app).post('/ferienmodus').set('x-test-person-id', personId).type('form').send(body);

test('POST /ferienmodus rejects a stellvertreter who is absent in an overlapping period (gegenseitige Vertretung)', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '2', { von: '2026-09-20', bis: '2026-09-30', stellvertreterId: '1' });
  const app = buildTestApp(db);

  const res = await ferienSetzen(app, '1', { von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Person2 Muster ist vom 2026-09-20 bis 2026-09-30 selbst abwesend/);
  assert.equal(getPersonById(db, '1').ferienmodus_von, null, 'nothing may be saved');
  db.close();
});

test('POST /ferienmodus rejects a stellvertreter whose absence only touches the period on a single day', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '2', { von: '2026-09-01', bis: '2026-09-10', stellvertreterId: '3' });
  const app = buildTestApp(db);

  const res = await ferienSetzen(app, '1', { von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });
  assert.equal(res.status, 400);
  assert.match(res.text, /selbst abwesend/);
  db.close();
});

test('POST /ferienmodus accepts mutual stellvertreter when the two periods do not overlap', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '2', { von: '2026-09-01', bis: '2026-09-09', stellvertreterId: '1' });
  const app = buildTestApp(db);

  const res = await ferienSetzen(app, '1', { von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });
  assert.equal(res.status, 302);
  assert.equal(getPersonById(db, '1').ferienmodus_stellvertreter_id, '2');
  db.close();
});

test('POST /ferienmodus rejects an absence that overlaps a period in which the person is someone else\'s stellvertreter', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '1', { von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });
  const app = buildTestApp(db);

  const res = await ferienSetzen(app, '2', { von: '2026-09-15', bis: '2026-09-20', stellvertreterId: '3' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Du vertrittst vom 2026-09-10 bis 2026-09-24 Person1 Muster/);
  assert.equal(getPersonById(db, '2').ferienmodus_von, null, 'nothing may be saved');
  db.close();
});

test('POST /ferienmodus ignores the entry of a deactivated person when checking whom the person covers for', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '1', { von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });
  deactivatePerson(db, '1');
  const app = buildTestApp(db);

  const res = await ferienSetzen(app, '2', { von: '2026-09-15', bis: '2026-09-20', stellvertreterId: '3' });
  assert.equal(res.status, 302);
  db.close();
});

test('POST /ferienmodus lets a person change their own existing period', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  setFerienmodus(db, '1', { von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '2' });
  const app = buildTestApp(db);

  const res = await ferienSetzen(app, '1', { von: '2026-09-12', bis: '2026-09-26', stellvertreterId: '2' });
  assert.equal(res.status, 302);
  assert.equal(getPersonById(db, '1').ferienmodus_bis, '2026-09-26');
  db.close();
});

test('Niedrig: Ferienmodus lehnt Kalendertage ab, die es nicht gibt (31.02.)', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const res = await ferienSetzen(buildTestApp(db), '1', { von: '2027-02-31', bis: '2027-03-05', stellvertreterId: '2' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Bitte ein gültiges Von-Datum angeben/);
  db.close();
});

test('Niedrig: Ferienmodus lehnt eine Abwesenheit ab, die schon vorbei ist (1990)', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const res = await ferienSetzen(buildTestApp(db), '1', { von: '1990-01-01', bis: '1990-01-31', stellvertreterId: '2' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Das Bis-Datum liegt in der Vergangenheit/);
  db.close();
});

test('Niedrig: Ferienmodus lehnt ein Bis-Datum ab, das mehr als zwei Jahre in der Zukunft liegt (9999)', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const app = buildTestApp(db);
  const res = await ferienSetzen(app, '1', { von: '2026-09-10', bis: '9999-12-31', stellvertreterId: '2' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Das Bis-Datum liegt mehr als zwei Jahre in der Zukunft/);
  const heuteBisInZweiJahren = await ferienSetzen(app, '1', { von: '2026-09-01', bis: '2028-09-01', stellvertreterId: '2' });
  assert.equal(heuteBisInZweiJahren.status, 302, 'die Grenzen selbst sind erlaubt');
  db.close();
});

test('Niedrig: wer keine Kontorolle hat, bekommt statt des Formulars eine Erklärung, und ein Absenden nennt den wahren Grund', async () => {
  const db = openDatabase(':memory:');
  seedKontoAndPersonen(db);
  const app = buildTestApp(db);
  const seite = await request(app).get('/ferienmodus').set('x-test-person-id', '5');
  assert.equal(seite.status, 200);
  assert.match(seite.text, /Du hast keine Freigabe-Rolle auf einem Konto/);
  assert.doesNotMatch(seite.text, /name="stellvertreterId"/);

  const res = await ferienSetzen(app, '5', { von: '2026-09-10', bis: '2026-09-24', stellvertreterId: '' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Du hast keine Freigabe-Rolle auf einem Konto/);
  assert.doesNotMatch(res.text, /gültigen Stellvertreter aus der Liste/);
  db.close();
});
