import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, setFerienmodus } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { createJob, setKontierung, ablehnenJob, getJobById, createSpesenPosition } from '../../src/db/jobsRepo.js';
import { createSpesenabrechnung } from '../../src/db/spesenabrechnungenRepo.js';
import { createFreigabe } from '../../src/db/freigabenRepo.js';
import { loadCurrentPerson, requireLogin } from '../../src/middleware/roles.js';
import { createAblehnungRouter } from '../../src/routes/ablehnung.js';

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
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' } };
  app.use(loadCurrentPerson(db));
  app.use('/abgelehnt', requireLogin(), createAblehnungRouter({ db, config }));
  return app;
}

const ABLEHNUNG_ZEITPUNKT = '2026-08-15T09:45:00.000Z';

async function seedAbgelehntJob(db) {
  for (const id of ['1', '2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '2' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '1' WHERE id = ?").run(id);
  ablehnenJob(db, id, { abgelehntVon: '3', grund: 'Falsches Konto gewählt' });
  createFreigabe(db, {
    jobId: id,
    personId: '3',
    rolle: 'ablehnung',
    zeitpunkt: ABLEHNUNG_ZEITPUNKT,
    ip: '9.9.9.9',
    interessenskonflikt: false,
    kommentar: 'Falsches Konto gewählt',
    eskaliertVon: null,
  });
  return { id, kontoId };
}

test('GET /abgelehnt/:id is reachable for zugewiesen_an with no group membership at all', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  upsertPerson(db, { id: '1', vorname: 'Person1', nachname: 'Muster', email: 'p1@example.org', gruppen: [], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  db.close();
});

test('GET /abgelehnt/:id is reachable for a Ferienmodus-Stellvertreter of zugewiesen_an', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '2');
  assert.equal(res.status, 200);
  db.close();
});

test('GET /abgelehnt/:id returns 403 for a person other than zugewiesen_an', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /abgelehnt/:id returns 403 for a rejected Spesen position even when status/zugewiesen_an would otherwise match', async () => {
  const db = openDatabase(':memory:');
  for (const id of ['1', '2']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '1', stellvertreter2Id: '2' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '2', eingereichtAm: '2026-08-15T08:00:00.000Z', titel: null });
  const id = createSpesenPosition(db, {
    eingangAm: '2026-08-15T08:00:00.000Z', eingereichtVon: '2', kontoId, betrag: '10.00', auslageDatum: '2026-08-10',
    beschreibung: 'Taxi', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  ablehnenJob(db, id, { abgelehntVon: '1', grund: 'Kein Beleg lesbar' });
  assert.equal(getJobById(db, id).status, 'abgelehnt');
  assert.equal(getJobById(db, id).zugewiesen_an, '1');

  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 403, 'a rejected Spesen position must not be reworked through /abgelehnt/:id/ueberarbeiten -> /kontierung');
  assert.match(res.text, /Abgelehnte Spesen-Positionen werden nicht überarbeitet\. Die einreichende Person kann die Auslage unter «Meine Spesen» neu einreichen\./);

  // Niedrig: die einreichende Person landet statt auf einer Sackgasse bei ihrer Position in «Meine Spesen».
  const eigene = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '2');
  assert.equal(eigene.status, 302);
  assert.equal(eigene.headers.location, `/meine-spesen#spesen-meine-row-${id}`);
  const post = await request(app).post(`/abgelehnt/${id}/ueberarbeiten`).set('x-test-person-id', '2').type('form').send({ _csrf: 'valid-token' });
  assert.notEqual(post.status, 302, 'reworking stays impossible, also for the submitter');
  assert.equal(getJobById(db, id).status, 'abgelehnt');
  db.close();
});

test('GET /abgelehnt/:id returns 403 when the job is not in status abgelehnt', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  const { wiederOeffnenJob } = await import('../../src/db/jobsRepo.js');
  wiederOeffnenJob(db, id, '1');
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /abgelehnt/:id shows the rejection reason and who rejected it', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Falsches Konto gewählt/);
  assert.match(res.text, /Person3/);
  db.close();
});

test('GET /abgelehnt/:id shows when the rejection happened', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.ok(res.text.includes(ABLEHNUNG_ZEITPUNKT), 'expected the response body to include the rejection timestamp');
  db.close();
});

test('GET /abgelehnt/:id renders without crashing when abgelehnt_von and the ablehnung audit row are inconsistent (defensive, not normally reachable)', async () => {
  const db = openDatabase(':memory:');
  for (const id of ['1', '2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '2' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '1' WHERE id = ?").run(id);
  // abgelehntVon is null (a foreign key allows NULL regardless of the referenced table, unlike
  // a nonexistent id which the schema's FK constraint would reject outright), and no freigaben
  // row of rolle 'ablehnung' is created — an inconsistent state that shouldn't occur through
  // normal use, but the view must degrade gracefully rather than crash with a 500 if it ever does.
  ablehnenJob(db, id, { abgelehntVon: null, grund: 'Falsches Konto gewählt' });

  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Unbekannt/);
  db.close();
});

test('GET /abgelehnt/:id shows an Audit-Log with the rejection entry', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Audit-Log/);
  assert.match(res.text, /Abgelehnt/);
  assert.match(res.text, /Person3/);
  db.close();
});

test('POST /abgelehnt/:id/ueberarbeiten reopens the job to zugewiesen and redirects to Kontierung', async () => {
  const db = openDatabase(':memory:');
  const { id, kontoId } = await seedAbgelehntJob(db);
  const app = buildTestApp(db);
  const res = await request(app).post(`/abgelehnt/${id}/ueberarbeiten`).set('x-test-person-id', '1');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, `/kontierung/${id}`);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.abgelehnt_von, null);
  assert.equal(job.ablehnungsgrund, null);
  assert.equal(job.konto_id, kontoId);
  db.close();
});

test('POST /abgelehnt/:id/ueberarbeiten returns 403 for a person other than zugewiesen_an', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  const app = buildTestApp(db);
  const res = await request(app).post(`/abgelehnt/${id}/ueberarbeiten`).set('x-test-person-id', '2');
  assert.equal(res.status, 403);
  assert.equal(getJobById(db, id).status, 'abgelehnt');
  db.close();
});

test('GET /abgelehnt/:id returns 401 without a session', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJob(db);
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`);
  assert.equal(res.status, 401);
  db.close();
});

async function seedAbgelehntJobMitAdminEskalation(db) {
  for (const id of ['1', '2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  upsertPerson(db, { id: '4', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '2' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '1' WHERE id = ?").run(id);
  const { eskalierenFreigabe1AnAdmin } = await import('../../src/db/jobsRepo.js');
  eskalierenFreigabe1AnAdmin(db, id, { eskaliertVon: '2', grund: 'Auch befangen' });
  ablehnenJob(db, id, { abgelehntVon: '3', grund: 'Falsches Konto gewählt' });
  return { id, kontoId };
}

test('GET /abgelehnt/:id returns 403 for the originally-assigned person once freigabe1_eskaliert_an_admin is set', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJobMitAdminEskalation(db);
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /abgelehnt/:id grants access to a Portal-Admin once freigabe1_eskaliert_an_admin is set, even though they are not zugewiesen_an', async () => {
  const db = openDatabase(':memory:');
  const { id } = await seedAbgelehntJobMitAdminEskalation(db);
  const app = buildTestApp(db);
  const res = await request(app).get(`/abgelehnt/${id}`).set('x-test-person-id', '4');
  assert.equal(res.status, 200);
  db.close();
});

test('POST /abgelehnt/:id/ueberarbeiten reopens the job for a Portal-Admin acting via freigabe1_eskaliert_an_admin', async () => {
  const db = openDatabase(':memory:');
  const { id, kontoId } = await seedAbgelehntJobMitAdminEskalation(db);
  const app = buildTestApp(db);
  const res = await request(app).post(`/abgelehnt/${id}/ueberarbeiten`).set('x-test-person-id', '4');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, `/kontierung/${id}`);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.konto_id, kontoId);
  db.close();
});
