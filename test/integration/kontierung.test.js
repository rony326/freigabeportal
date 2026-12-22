import { test } from 'node:test';
import { setBerechtigungenForPerson } from '../../src/db/personBerechtigungenRepo.js';
import { kreditorOhneIbanPflicht, kreditorMitIban } from '../helpers/kreditor.js';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import * as mupdf from 'mupdf';
import { buildPdfFixture } from '../helpers/pdfFixture.js';

// Ein echtes PDF als Dokument eines regulär eingegangenen Jobs: eine "%PDF"-Attrappe würde der
// Rechnungseingang (services/pdfEingang.js) inzwischen abweisen.
const ECHTES_PDF = await buildPdfFixture(['Testrechnung']);
import { PNG_1X1, buildPngHeaderOnly } from '../helpers/imageFixture.js';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, setFerienmodus } from '../../src/db/personenRepo.js';
import { createKonto, getKontoById, deactivateKonto } from '../../src/db/kontenRepo.js';
import { createJob, claimJob, getJobById, setKontierung, eskalierenFreigabe1, eskalierenFreigabe2, ablehnenJob, wiederOeffnenJob, listSplitKinder, updateKontierungMetadaten, setQrDaten, createSplitJob, createSpesenPosition } from '../../src/db/jobsRepo.js';
import { createSpesenabrechnung } from '../../src/db/spesenabrechnungenRepo.js';
import { listFreigabenByJob, createFreigabe } from '../../src/db/freigabenRepo.js';
import { buildAuditLog } from '../../src/services/auditLog.js';
import { loadCurrentPerson, requireLogin } from '../../src/middleware/roles.js';
import { loadNavFlags } from '../../src/middleware/nav.js';
import { createKontierungRouter } from '../../src/routes/kontierung.js';
import { createApp } from '../../src/app.js';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';
import { fetchCsrfToken } from '../helpers/csrf.js';
import { stampAndFinalize } from '../../src/services/pdfStamp.js';
import { pruefeUndFinalisiereSplitGruppe } from '../../src/services/splitGruppenExport.js';
import { bestimmeZahlungsart } from '../../src/services/paymentApproval.js';
import { setConfigValue, seedDefaults } from '../../src/db/adminConfigRepo.js';
import { freigabeSnapshotsFuerTest } from '../helpers/freigabeSnapshot.js';

function extrahierterSeitenText(pdfBytes, pageIndex) {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  try {
    const page = doc.loadPage(pageIndex);
    try {
      return page.toStructuredText().asText();
    } finally {
      page.destroy();
    }
  } finally {
    doc.destroy();
  }
}

function alleSeitenText(pdfBytes, seitenzahl) {
  return Array.from({ length: seitenzahl }, (_, i) => extrahierterSeitenText(pdfBytes, i)).join('\n');
}

function createStubMailer() {
  const sent = [];
  return { sent, async sendMail(mail) { sent.push(mail); } };
}

// Full-app helpers (matching freigabeWorkflowEndToEnd.test.js conventions) — used by the SYNC-8
// tests below, which need the real /auth login flow so a Portal-Admin (verified via group
// membership inside the route's own per-job authorization) can reach an admin-escalated job.
// Deliberately omits publicBaseUrl: app.js derives the session cookie's Secure flag from it, and
// express-session refuses to ever send Set-Cookie for a Secure cookie over the plain-HTTP
// requests supertest makes, which would break the /auth/login + /auth/callback flow entirely.
function testConfig() {
  return {
    sessionSecret: 'test-secret',
    env: 'test',
    churchtools: {
      baseUrl: 'https://ct.example.org',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      redirectUri: 'https://portal.example.org/auth/callback',
      groupIdBuchhaltung: '10',
      groupIdAdmin: '20',
      syncServiceToken: 'token',
    },
    cronSecret: 'cron-secret',
    n8nApiKey: 'n8n-key',
    smtp: { host: 'smtp.example.org', port: 587, user: 'user', pass: 'pass', from: 'portal@example.org' },
    downloadSigningSecret: 'download-secret',
  };
}

async function loginAs(app, client, { id, vorname, nachname, email, gruppen }) {
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: `tok-${id}` });
  client.intercept({ path: '/oauth/userinfo', method: 'GET' }).reply(200, { id, firstName: vorname, lastName: nachname, email });
  client
    .intercept({ path: '/api/groups/10/members', method: 'GET' })
    .reply(200, { data: gruppen.includes('10') ? [{ personId: id }] : [] });
  client
    .intercept({ path: '/api/groups/20/members', method: 'GET' })
    .reply(200, { data: gruppen.includes('20') ? [{ personId: id }] : [] });

  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  const callbackRes = await agent.get('/auth/callback').query({ code: `code-${id}`, state });
  assert.equal(callbackRes.status, 302, `login for person ${id} should succeed`);
  return agent;
}

function buildTestApp(db, mailer) {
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
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' }, downloadSigningSecret: 'test-secret', publicBaseUrl: 'https://portal.example.org' };
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/kontierung', requireLogin(), createKontierungRouter({ db, config, mailer }));
  return app;
}

function seedKontoAndPersonen(db) {
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  return createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
}

function buildTestAppMitDateien(db, mailer, jobsDir) {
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
  const config = {
    churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' },
    downloadSigningSecret: 'test-secret',
    publicBaseUrl: 'https://portal.example.org',
    jobsDir,
  };
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/kontierung', requireLogin(), createKontierungRouter({ db, config, mailer }));
  return app;
}

test('GET /kontierung/:id is reachable for the assigned person with no group membership at all', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber', email: 'frei@example.org', gruppen: [], loggedInNow: true });
  for (const id of ['2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  db.close();
});

test('GET /kontierung/:id embeds the preview through the PDF.js viewer, not a raw /downloads iframe', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber', email: 'frei@example.org', gruppen: [], loggedInNow: true });
  for (const id of ['2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="kontierung-preview-frame" data-preview-url="\/downloads\/\d+\?expires=\d+&amp;signature=[0-9a-f]{64}"/);
  // Der PDF.js-Aufruf steht in public/js/belegUmschalter.js (geprüft in belegUmschalter.test.js).
  assert.match(res.text, /<script src="\/js\/belegUmschalter\.js\?v=[^"]+" defer><\/script>/);
  assert.match(res.text, /id="preview-refresh-btn"/);
  assert.match(res.text, new RegExp(`/downloads/${id}/refresh-url`));
  db.close();
});

test('GET /kontierung/:id drops the Konto select\'s required attribute on click of Ablehnen, so the browser does not block that submission', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber', email: 'frei@example.org', gruppen: [], loggedInNow: true });
  for (const id of ['2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /<select class="form-select" id="kontoId" name="kontoId" required data-searchable>/);
  assert.match(res.text, /<button type="submit" form="kontierung-form" name="aktion" value="ablehnen" id="ablehnen-btn"/);
  assert.match(res.text, /function entferneKontierungsPflicht\(\) \{\s*\[[^\]]*'kontoId'[^\]]*\]\.forEach\(function \(id\) \{\s*document\.getElementById\(id\)\.required = false;/);
  assert.match(res.text, /getElementById\('ablehnen-btn'\)\.addEventListener\('click'/);
  assert.match(res.text, /id="ablehnen-dialog"/);
  db.close();
});

test('GET /kontierung/:id shows the quelle and absender that n8n submitted with the job', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, {
    eingangAm: '2026-08-15T08:00:00.000Z',
    quelle: 'lieferant',
    absender: 'buchhaltung@lieferant.example',
    dateiname: 'a.pdf',
    pdfPfad: '/tmp/a.pdf',
  });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Lieferant/);
  assert.match(res.text, /buchhaltung@lieferant\.example/);
  db.close();
});

test('GET /kontierung/:id shows an Audit-Log with the prior Freigabe 1 and Ablehnung history after Überarbeiten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  createFreigabe(db, { jobId: id, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-15T09:00:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '1' WHERE id = ?").run(id);
  ablehnenJob(db, id, { abgelehntVon: '3', grund: 'Falsches Konto' });
  createFreigabe(db, { jobId: id, personId: '3', rolle: 'ablehnung', zeitpunkt: '2026-08-15T10:00:00.000Z', ip: '5.6.7.8', interessenskonflikt: false, kommentar: 'Falsches Konto', eskaliertVon: null });
  wiederOeffnenJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Audit-Log/);
  assert.match(res.text, /Freigabe 1 erteilt/);
  assert.match(res.text, /Abgelehnt/);
  db.close();
});

test('GET /kontierung/:id returns 403 for a person the job is not assigned to', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '2');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /kontierung/:id returns 403 for a Spesen position even when status/zugewiesen_an would otherwise match', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '2', eingereichtAm: '2026-08-15T08:00:00.000Z', titel: null });
  const id = createSpesenPosition(db, {
    eingangAm: '2026-08-15T08:00:00.000Z', eingereichtVon: '2', kontoId, betrag: '10.00', auslageDatum: '2026-08-10',
    beschreibung: 'Taxi', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  // Sanity check: status is 'zugewiesen' and zugewiesen_an is '1', exactly what loadAuthorizedJob
  // would otherwise accept for an ordinary invoice.
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(getJobById(db, id).zugewiesen_an, '1');

  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 403, 'a Spesen position must be reviewed via /spesen-freigabe1, never /kontierung');
  db.close();
});

test('GET /kontierung/:id returns 403 once the job has left status zugewiesen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  db.prepare("UPDATE jobs SET status = 'freigabe2', konto_id = ? WHERE id = ?").run(kontoId, id);
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /kontierung/:id shows only the assigned person\'s own Konten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /3000/);
  db.close();
});

test('GET /kontierung/:id shows an empty Konto dropdown for a pool-claim by someone with no Konten of their own, and they can release it back to the pool', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db); // Konto 3000 belongs to persons '1'/'2'/'3'/'4' only
  upsertPerson(db, { id: '5', vorname: 'Ohne', nachname: 'Konto', email: 'p5@example.org', gruppen: ['10'], loggedInNow: true });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '5');
  const app = buildTestApp(db, createStubMailer());

  const getRes = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '5');
  assert.equal(getRes.status, 200);
  // Konto 3000 legitimately appears elsewhere on the page now (the Zurück-in-den-Pool
  // Hinweis-Konto picker deliberately lists every active Konto, not just this person's own) — so
  // scope this assertion to the actual Kontierung <select> itself, not the whole page.
  const kontoSelect = getRes.text.match(/<select class="form-select" id="kontoId"[\s\S]*?<\/select>/)[0];
  assert.doesNotMatch(kontoSelect, /3000/, 'person 5 has no role on Konto 3000, so it must not appear in their dropdown');

  const releaseRes = await request(app).post(`/kontierung/${id}/zurueck-in-pool`).set('x-test-person-id', '5');
  assert.equal(releaseRes.status, 302);
  assert.equal(releaseRes.headers.location, '/pool');
  assert.equal(getJobById(db, id).status, 'unzugewiesen');
  db.close();
});

test('POST /kontierung/:id without a conflict creates the Freigabe-1 row and advances status to freigabe2', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.konto_id, kontoId);
  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben.length, 1);
  assert.equal(freigaben[0].rolle, 'freigeber1');
  assert.equal(freigaben[0].person_id, '1');
  assert.equal(freigaben[0].interessenskonflikt, 0);
  db.close();
});

test('POST /kontierung/:id without a conflict still saves an optional Begründung as the Freigabe-1 Kommentar', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: 'Rechnung geprüft, alles korrekt.' });

  assert.equal(res.status, 302);
  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben[0].kommentar, 'Rechnung geprüft, alles korrekt.');
  db.close();
});

test('POST /kontierung/:id persists an edited absender plus betrag, zahlungsziel, rechnungsnummer and the selected Kreditor as lieferant', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'alt@example.org', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kontoId: String(kontoId),
      interessenskonflikt: 'nein',
      begruendung: '',
      absender: 'neu@example.org',
      betrag: '123,45',
      zahlungsziel: '2026-09-01',
      rechnungsnummer: 'RE-2026-042',
      kreditorId: String(kreditorId),
    });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.absender, 'neu@example.org');
  assert.equal(job.betrag, '123.45', 'a comma decimal separator should be normalized to a dot');
  assert.equal(job.zahlungsziel, '2026-09-01');
  assert.equal(job.rechnungsnummer, 'RE-2026-042');
  assert.equal(job.lieferant, 'Muster AG');
  assert.equal(job.kreditor_id, kreditorId);
  db.close();
});

test('POST /kontierung/:id rejects an invalid betrag, nothing persisted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), interessenskonflikt: 'nein', begruendung: '', betrag: 'nicht-eine-zahl' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Betrag muss eine gültige Zahl sein/);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.betrag, null);
  db.close();
});

test('POST /kontierung/:id rejects an invalid zahlungsziel, nothing persisted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), interessenskonflikt: 'nein', begruendung: '', zahlungsziel: 'nicht-ein-datum' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Zahlungsziel ist kein gültiges Datum/);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.zahlungsziel, null);
  db.close();
});

test('POST /kontierung/:id with typ=gutschrift does not require a Zahlungsziel and persists the type', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'GS-1', betrag: '50.00', typ: 'gutschrift', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.typ, 'gutschrift');
  assert.equal(job.zahlungsziel, null);
  db.close();
});

test('POST /kontierung/:id defaults typ to rechnung when omitted, so Zahlungsziel stays required', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Bitte ein Zahlungsziel angeben/);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  db.close();
});

test('GET /kontierung/:id pre-fills the Typ radio as Rechnung by default', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="typRechnung"[^>]*checked/);
  db.close();
});

test('POST /kontierung/:id aktion=ablehnen rejects the job directly from the Kontierung stage, no Konto needed', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ aktion: 'ablehnen', begruendung: 'Duplikat, bereits bezahlt' });

  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  const job = getJobById(db, id);
  assert.equal(job.status, 'abgelehnt');
  assert.equal(job.abgelehnt_von, '1');
  assert.equal(job.ablehnungsgrund, 'Duplikat, bereits bezahlt');
  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben.length, 1);
  assert.equal(freigaben[0].rolle, 'ablehnung');
  db.close();
});

test('POST /kontierung/:id aktion=ablehnen without a Begründung is rejected, job untouched', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ aktion: 'ablehnen', begruendung: '' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Bei einer Ablehnung ist eine Begründung Pflicht/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('POST /kontierung/:id with a conflict reassigns to stellvertreter1 and records a freigabe1_eskalation audit entry with the Begründung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Befangen' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.konto_id, kontoId);
  assert.equal(job.zugewiesen_an, '2');
  assert.equal(job.freigabe1_eskaliert_von, '1');
  assert.equal(job.freigabe1_eskalationsgrund, 'Befangen');

  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben.length, 1);
  assert.equal(freigaben[0].rolle, 'freigabe1_eskalation');
  assert.equal(freigaben[0].person_id, '1');
  assert.equal(freigaben[0].interessenskonflikt, 1);
  assert.equal(freigaben[0].kommentar, 'Befangen');
  assert.equal(freigaben[0].eskaliert_von, null);

  const auditLog = buildAuditLog(db, id);
  const eintrag = auditLog.find((e) => e.ereignis === 'Freigabe 1: Interessenskonflikt gemeldet');
  assert.ok(eintrag, 'the escalation must appear in the audit log');
  assert.equal(eintrag.kommentar, 'Befangen');
  db.close();
});

test('POST /kontierung/:id from an already-escalated stellvertreter1 declaring another conflict now escalates to Portal-Admin instead of being rejected', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  eskalierenFreigabe1(db, id, { eskaliertVon: '1', grund: 'Erster Konflikt', stellvertreterId: '2' });
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '2')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Zweiter Konflikt' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.freigabe1_eskaliert_an_admin, 1);
  assert.equal(job.status, 'zugewiesen');

  const eskalation = listFreigabenByJob(db, id).find((f) => f.rolle === 'freigabe1_eskalation');
  assert.ok(eskalation, 'the second-tier escalation must also be recorded in the audit trail');
  assert.equal(eskalation.person_id, '2');
  assert.equal(eskalation.kommentar, 'Zweiter Konflikt');
  assert.equal(eskalation.eskaliert_von, '1', 'chains back to the person who escalated to this stellvertreter1 in the first place');
  db.close();
});

test('POST /kontierung/:id declaring a conflict while already being the Konto\'s own Stellvertretung now escalates to Portal-Admin instead of self-reassigning', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id: '1', stellvertreter1Id: '2'
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  // Represents the post-rework state: person '2' (the Konto's own stellvertreter1) is now the
  // current owner of this cycle's job, e.g. after reopening a rejected job they reworked.
  claimJob(db, id, '2');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '2')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Befangen' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.freigabe1_eskaliert_an_admin, 1);
  assert.equal(job.zugewiesen_an, '2', 'must not silently self-reassign the Stellvertretung to themselves; zugewiesen_an is left untouched by the admin-escalation write');
  db.close();
});

test('POST /kontierung/:id with a conflict but no Begründung is rejected, nothing persisted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), interessenskonflikt: 'ja', begruendung: '' });

  assert.equal(res.status, 400);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.konto_id, null);
  db.close();
});

test('POST /kontierung/:id with a Konto the person has no role on is rejected, nothing persisted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const anderesKontoId = createKonto(db, { kontonummer: '9999', bezeichnung: 'Fremd', freigeber1Id: '3', stellvertreter1Id: '4', freigeber2Id: '1', stellvertreter2Id: '2' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(anderesKontoId), interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 400);
  assert.equal(getJobById(db, id).konto_id, null);
  db.close();
});

test('POST /kontierung/:id: toggle off (default) — a non-Freigeber1 person still grants Freigabe 1 directly, unchanged behavior', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db); // Konto 3000: freigeber1=1, stellvertreter1=2, freigeber2=3, stellvertreter2=4
  upsertPerson(db, { id: '99', vorname: 'Ohne', nachname: 'Rolle', email: 'ohne@example.org', gruppen: ['10'], loggedInNow: true });
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '99');
  // Person '99' holds no freigeber1/stellvertreter1 role on Konto 1 at all, so the Kontierung
  // form's Konto dropdown would normally not offer it (ladeKontenFuerJob is role-filtered) —
  // pre-assigning the job's konto_id, mirroring the self-escalation fallback documented on
  // ladeKontenFuerJob, is what makes this Konto selectable in the first place, exactly as the
  // unit test for weiterleitenAnEchtenFreigeber1 sets up via setKontierung.
  setKontierung(db, jobId, 1);
  const app = buildTestApp(db, { async sendMail() {} });

  const res = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '99')
    .type('form')
    .send({ aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '10.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'freigabe2', 'toggle off must keep the old behavior: any kontierende person without a declared conflict grants Freigabe 1');
  assert.equal(listFreigabenByJob(db, jobId).some((f) => f.rolle === 'freigeber1' && f.person_id === '99'), true);
  db.close();
});

test('POST /kontierung/:id: toggle on — the real Freigeber1 kontiert grants Freigabe 1 as usual', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setConfigValue(db, 'kontierung_strikte_freigeber1_pruefung', '1');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1'); // person '1' IS Konto 3000's freigeber1
  const app = buildTestApp(db, { async sendMail() {} });

  const res = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '10.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'freigabe2');
  assert.equal(listFreigabenByJob(db, jobId).some((f) => f.rolle === 'freigeber1'), true);
  db.close();
});

test('POST /kontierung/:id: toggle on — a person who only holds Freigeber2 on the chosen Konto is forwarded to the real Freigeber1 instead of granting Freigabe 1', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setConfigValue(db, 'kontierung_strikte_freigeber1_pruefung', '1');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '3'); // person '3' is Konto 3000's freigeber2, NOT freigeber1
  // Same reasoning as the toggle-off test above: person '3' holds no freigeber1/stellvertreter1
  // role on Konto 1, so it must already be the job's konto_id for the dropdown/validation to
  // accept it at all.
  setKontierung(db, jobId, 1);
  const mailer = { sent: [], async sendMail(mail) { this.sent.push(mail); } };
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '10.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'zugewiesen', 'must NOT advance to freigabe2 — Freigabe 1 was not granted');
  assert.equal(job.zugewiesen_an, '1', 'must be handed to the real Freigeber1');
  assert.equal(listFreigabenByJob(db, jobId).some((f) => f.rolle === 'freigeber1'), false);
  assert.equal(listFreigabenByJob(db, jobId).some((f) => f.rolle === 'freigabe1_weiterleitung'), true);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p1@example.org');

  // The real Freigeber1 now kontiert the same job and grants Freigabe 1 normally.
  const res2 = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '10.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' });
  assert.equal(res2.status, 302);
  assert.equal(getJobById(db, jobId).status, 'freigabe2');
  db.close();
});

test('POST /kontierung/:id: toggle on — nach Konfliktmeldung von Freigeber1 geht die strikte Weiterleitung an Stellvertreter1, nie zurück an Freigeber1', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setConfigValue(db, 'kontierung_strikte_freigeber1_pruefung', '1');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '3');
  setKontierung(db, jobId, 1);
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigabe1_eskalation', zeitpunkt: '2026-09-06T09:00:00.000Z', ip: '1', interessenskonflikt: true, kommentar: 'befangen', eskaliertVon: null });
  db.prepare("UPDATE jobs SET freigabe1_eskaliert_von = '1' WHERE id = ?").run(jobId);
  const mailer = { sent: [], async sendMail(mail) { this.sent.push(mail); } };
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '10.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.zugewiesen_an, '2');
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p2@example.org');
  db.close();
});

test('POST /kontierung/:id with a Beleg PDF attached merges it into the job\'s PDF before completing Kontierung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'beleg-test-'));
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const pdfPfad = join(jobsDir, 'original.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Kreditkartenabrechnung']));
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const beleg = await buildPdfFixture(['Restaurantquittung']);

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .field('kontoId', String(kontoId))
    .field('kreditorId', String(kreditorId))
    .field('absender', 'Muster AG')
    .field('rechnungsnummer', 'RE-1')
    .field('betrag', '100.00')
    .field('zahlungsziel', '2026-09-01')
    .field('interessenskonflikt', 'nein')
    .field('begruendung', '')
    .attach('beleg', beleg, { filename: 'beleg.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).status, 'freigabe2');
  const merged = await PDFDocument.load(readFileSync(pdfPfad));
  assert.equal(merged.getPageCount(), 2, 'original page + appended Beleg page');
  rmSync(jobsDir, { recursive: true, force: true });
  db.close();
});

test('POST /kontierung/:id with a non-PDF/image Beleg is rejected, nothing persisted or merged', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'beleg-test-'));
  const kontoId = seedKontoAndPersonen(db);
  const pdfPfad = join(jobsDir, 'original.pdf');
  const originalBytes = await buildPdfFixture(['Kreditkartenabrechnung']);
  writeFileSync(pdfPfad, originalBytes);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .field('kontoId', String(kontoId))
    .field('interessenskonflikt', 'nein')
    .field('begruendung', '')
    .attach('beleg', Buffer.from('not a real file'), { filename: 'evil.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Beleg muss eine PDF-, PNG- oder JPEG-Datei sein/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.deepEqual(readFileSync(pdfPfad), originalBytes);
  rmSync(jobsDir, { recursive: true, force: true });
  db.close();
});

test('POST /kontierung/:id aktion=ablehnen with a Beleg image attached still merges it, even though the job is being rejected', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'beleg-test-'));
  seedKontoAndPersonen(db);
  const pdfPfad = join(jobsDir, 'original.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Kreditkartenabrechnung']));
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .field('aktion', 'ablehnen')
    .field('begruendung', 'Fehlerhafte Rechnung')
    .attach('beleg', PNG_1X1, { filename: 'beleg.png', contentType: 'image/png' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).status, 'abgelehnt');
  const merged = await PDFDocument.load(readFileSync(pdfPfad));
  assert.equal(merged.getPageCount(), 2, 'original page + appended Beleg image page');
  rmSync(jobsDir, { recursive: true, force: true });
  db.close();
});

test('POST /kontierung/:id on a Split-Kind with a newly attached Beleg accumulates onto beleg_seitenzahl instead of overwriting it, and both Belege reach the final Splitgruppen-Merge', async () => {
  // Full chain: a Split-Kind (aufgesplittet_von set) that already carries a Beleg recorded at
  // Aufsplitten time reaches this normal Kontierung POST after an Ablehnung + Überarbeiten (see
  // ablehnung.js's wiederOeffnenJob, which is the only way a Split-Kind's status goes back to
  // 'zugewiesen'). A second Beleg attached here must add to beleg_seitenzahl, not replace it —
  // otherwise the later, asynchronous Splitgruppen-Merge would silently drop the first Beleg's
  // pages from the archival document. This test proves both the DB bookkeeping (addBelegSeiten)
  // and that the resulting value actually locates the right pages once merged.
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'split-kontierung-beleg-test-'));
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });

  // The parent invoice has 1 page — every Split-Kind's own PDF starts as a copy of exactly those
  // pages (see splitGruppenExport.js's basisSeitenzahl, derived from the parent's PDF).
  const parentPdfPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPdfPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const parentId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad: parentPdfPfad });
  db.prepare("UPDATE jobs SET status = 'aufgesplittet' WHERE id = ?").run(parentId);
  const parentJob = getJobById(db, parentId);

  // Split-Kind with a Beleg already recorded from Aufsplitten time (1 page).
  const kindPdfPfad = join(dir, 'kind.pdf');
  writeFileSync(kindPdfPfad, await buildPdfFixture(['Rechnung Seite 1', 'Beleg A Seite 1']));
  const kindId = createSplitJob(db, parentJob, {
    pdfPfad: kindPdfPfad,
    kontoId,
    betrag: '50.00',
    zugewiesenAn: '1',
    position: 'Pos. 1',
    belegSeitenzahl: 1,
  });
  assert.equal(getJobById(db, kindId).status, 'zugewiesen', 'sanity: this is the state a Split-Kind is in when it reaches Kontierung again after Ablehnung + Überarbeiten');

  const app = buildTestApp(db, createStubMailer());
  const belegB = await buildPdfFixture(['Beleg B Seite 1', 'Beleg B Seite 2']);

  const res = await request(app)
    .post(`/kontierung/${kindId}`)
    .set('x-test-person-id', '1')
    .field('kontoId', String(kontoId))
    .field('kreditorId', String(kreditorId))
    .field('absender', 'Muster AG')
    .field('rechnungsnummer', 'RE-1')
    .field('betrag', '50.00')
    .field('zahlungsziel', '2026-09-01')
    .field('interessenskonflikt', 'nein')
    .field('begruendung', '')
    .attach('beleg', belegB, { filename: 'beleg-b.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 302);
  const kindNachKontierung = getJobById(db, kindId);
  assert.equal(kindNachKontierung.status, 'freigabe2');
  assert.equal(
    kindNachKontierung.beleg_seitenzahl,
    3,
    "accumulates onto the 1 page already recorded at Aufsplitten time — must not overwrite it with just the new Beleg's own 2 pages"
  );

  const kindDocNachMerge = await PDFDocument.load(readFileSync(kindPdfPfad));
  assert.equal(kindDocNachMerge.getPageCount(), 4, '1 Rechnungsseite + Beleg A (1) + Beleg B (2), appended in that order');

  // Drive the Split-Kind through its own Freigabe-2 stamping (mirrors freigabe2.js: it stamps
  // the child's PDF in place BEFORE any group merge ever runs), then finalize the whole Gruppe.
  createFreigabe(db, { jobId: kindId, personId: '3', rolle: 'freigeber2', zeitpunkt: '2026-08-15T10:00:00.000Z', ip: '5.6.7.8', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const gestempelt = await stampAndFinalize(readFileSync(kindPdfPfad), {
    jobId: kindId,
    konto: { nummer: '3000', bezeichnung: 'Unterhalt' },
    freigeber1: { name: 'Person1 Muster', identitaet: '1', zeitpunkt: '2026-08-15T09:00:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null },
    freigeber2: { name: 'Person3 Muster', identitaet: '3', zeitpunkt: '2026-08-15T10:00:00.000Z', ip: '5.6.7.8', interessenskonflikt: false, kommentar: null },
    verlauf: [],
  });
  writeFileSync(kindPdfPfad, gestempelt);
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(kindId);
  await freigabeSnapshotsFuerTest(db);

  const ergebnis = await pruefeUndFinalisiereSplitGruppe(db, parentId);
  assert.equal(ergebnis.status, 'exportiert');

  const gruppenBytes = readFileSync(getJobById(db, parentId).gruppe_pdf_pfad);
  const gruppenDoc = await PDFDocument.load(gruppenBytes);
  const allText = alleSeitenText(gruppenBytes, gruppenDoc.getPageCount());
  assert.match(allText, /Beleg A Seite 1/, 'the Beleg recorded at Aufsplitten time must still reach the merged archival document');
  assert.match(allText, /Beleg B Seite 1/, 'the Beleg attached later, through this Kontierung POST, must also reach it');
  assert.match(allText, /Beleg B Seite 2/, 'including its second page');
  // Negative check: a beleg_seitenzahl that over-counts (e.g. incremented before the merge that
  // justifies it, then left stale by a failed merge) would make haengeBelegSeitenAn's slice
  // over-reach past the Belege into the Kind's own Freigabe-2 stamp page. The Kind's individual
  // stamp always reads "Job-ID: <kindId>" with no "Splitgruppe —" prefix (see pdfStamp.js), so
  // its presence here — with the exactly-right page count above already passing — would mean
  // pages leaked in beyond what was actually attached.
  assert.doesNotMatch(allText, new RegExp(`Job-ID: ${kindId}\\b`), "the Kind's own individual stamp page must never leak into the combined archival document");

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /kontierung/:id aktion=ablehnen on a Split-Kind with a newly attached Beleg accumulates onto beleg_seitenzahl too, not just the normal Kontierung path', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'split-kontierung-ablehnen-beleg-test-'));
  const kontoId = seedKontoAndPersonen(db);

  const parentPdfPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPdfPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const parentId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad: parentPdfPfad });
  const parentJob = getJobById(db, parentId);

  const kindPdfPfad = join(dir, 'kind.pdf');
  writeFileSync(kindPdfPfad, await buildPdfFixture(['Rechnung Seite 1', 'Beleg A Seite 1']));
  const kindId = createSplitJob(db, parentJob, {
    pdfPfad: kindPdfPfad,
    kontoId,
    betrag: '50.00',
    zugewiesenAn: '1',
    position: 'Pos. 1',
    belegSeitenzahl: 1,
  });

  const app = buildTestApp(db, createStubMailer());
  const belegB = await buildPdfFixture(['Beleg B Seite 1', 'Beleg B Seite 2']);

  const res = await request(app)
    .post(`/kontierung/${kindId}`)
    .set('x-test-person-id', '1')
    .field('aktion', 'ablehnen')
    .field('begruendung', 'Nochmals fehlerhaft')
    .attach('beleg', belegB, { filename: 'beleg-b.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 302);
  const kind = getJobById(db, kindId);
  assert.equal(kind.status, 'abgelehnt');
  assert.equal(kind.beleg_seitenzahl, 3, 'the Ablehnung-Pfad must accumulate onto the 1 page recorded at Aufsplitten time too, not overwrite it');
  const kindDoc = await PDFDocument.load(readFileSync(kindPdfPfad));
  assert.equal(kindDoc.getPageCount(), 4);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /kontierung/:id/zurueck-in-pool releases the job and redirects to /pool', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).post(`/kontierung/${id}/zurueck-in-pool`).set('x-test-person-id', '1');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  const job = getJobById(db, id);
  assert.equal(job.status, 'unzugewiesen');
  assert.equal(job.zugewiesen_an, null);
  db.close();
});

test('POST /kontierung/:id/zurueck-in-pool with a hinweisKontoId sets it on the job and emails that Konto\'s Freigeber1', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id: '1', ...
  const kinderbereichId = createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '3', stellvertreter1Id: '4', freigeber2Id: '1', stellvertreter2Id: '2' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'brack.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}/zurueck-in-pool`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ hinweisKontoId: String(kinderbereichId) });

  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  const job = getJobById(db, id);
  assert.equal(job.hinweis_konto_id, kinderbereichId);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p3@example.org', 'Freigeber1 of the hinted Konto, not the releasing person\'s own Konto');
  assert.match(mailer.sent[0].text, /brack\.pdf/);
  assert.match(mailer.sent[0].text, /\/pool/);
  db.close();
});

test('POST /kontierung/:id/zurueck-in-pool without a hinweisKontoId behaves exactly as before, no mail sent', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app).post(`/kontierung/${id}/zurueck-in-pool`).set('x-test-person-id', '1');
  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).hinweis_konto_id, null);
  assert.equal(mailer.sent.length, 0);
  db.close();
});

test('POST /kontierung/:id/zurueck-in-pool silently ignores an invalid hinweisKontoId, still releases, no mail sent', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}/zurueck-in-pool`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ hinweisKontoId: '999999' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'unzugewiesen');
  assert.equal(job.hinweis_konto_id, null);
  assert.equal(mailer.sent.length, 0);
  db.close();
});

test('POST /kontierung/:id/zurueck-in-pool silently ignores an inactive hinweisKontoId, still releases, no mail sent', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const inaktivKontoId = createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '3', stellvertreter1Id: '4', freigeber2Id: '1', stellvertreter2Id: '2' });
  deactivateKonto(db, inaktivKontoId);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}/zurueck-in-pool`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ hinweisKontoId: String(inaktivKontoId) });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.hinweis_konto_id, null);
  assert.equal(mailer.sent.length, 0);
  db.close();
});

test('POST /kontierung/:id/zurueck-in-pool returns 403 for a person the job is not assigned to', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).post(`/kontierung/${id}/zurueck-in-pool`).set('x-test-person-id', '2');
  assert.equal(res.status, 403);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('POST /kontierung/:id/an-gruppe-zurueck requires a non-empty Bemerkung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');
  const app = buildTestApp(db, { async sendMail() {} });
  const res = await request(app).post(`/kontierung/${jobId}/an-gruppe-zurueck`).set('x-test-person-id', '1').type('form').send({ bemerkung: '  ' });
  assert.equal(res.status, 400);
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'zugewiesen', 'a rejected empty Bemerkung must not release the job');
  db.close();
});

test('POST /kontierung/:id/an-gruppe-zurueck sends the job back to unzugewiesen with the Bemerkung stored, no mail', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');
  const mailer = { sent: [], async sendMail(mail) { this.sent.push(mail); } };
  const app = buildTestApp(db, mailer);
  const res = await request(app)
    .post(`/kontierung/${jobId}/an-gruppe-zurueck`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ bemerkung: 'Falsche Person, bitte an Buchhaltung' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'unzugewiesen');
  assert.equal(job.pool_rueckgesendet_bemerkung, 'Falsche Person, bitte an Buchhaltung');
  assert.equal(listFreigabenByJob(db, jobId).some((f) => f.rolle === 'pool_ruecksendung'), true);
  assert.equal(mailer.sent.length, 0);
  db.close();
});

test('POST /kontierung/:id/an-gruppe-zurueck returns 403 for a job not assigned to the current person', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');
  const app = buildTestApp(db, { async sendMail() {} });
  const res = await request(app).post(`/kontierung/${jobId}/an-gruppe-zurueck`).set('x-test-person-id', '2').type('form').send({ bemerkung: 'x' });
  assert.equal(res.status, 403);
  db.close();
});

test('POST /kontierung/:id with a conflict sends a Zuweisungs-Mail to stellvertreter1', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4'
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Befangen' });

  assert.equal(res.status, 302);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p2@example.org');
  assert.match(mailer.sent[0].text, /rechnung\.pdf/);
  assert.match(mailer.sent[0].text, new RegExp(`/kontierung/${id}`));
  db.close();
});

test('POST /kontierung/:id without a conflict sends a Zuweisungs-Mail to freigeber2', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p3@example.org');
  assert.match(mailer.sent[0].text, new RegExp(`/freigabe2/${id}`));
  db.close();
});

test('POST /kontierung/:id after a Freigabe-2 conflict + rejection + rework emails the effective stellvertreter2, not the original (recused) freigeber2', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4'
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');

  // Round 1: owner ('1') completes Kontierung without a conflict -> job advances to freigabe2,
  // owner ('1') remains the job's zugewiesen_an for a later rework cycle.
  const setupApp = buildTestApp(db, createStubMailer());
  await request(setupApp)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' });

  // Freigeber2 ('3') declares a conflict -> the effective Freigabe-2 approver becomes
  // stellvertreter2 ('4'), recorded via freigabe2_eskaliert_von.
  eskalierenFreigabe2(db, id, { eskaliertVon: '3', grund: 'Befangen' });

  // Stellvertreter2 ('4'), now the effective approver, rejects the job.
  ablehnenJob(db, id, { abgelehntVon: '4', grund: 'Falsches Konto' });

  // Owner ('1') reopens the rejected job for rework. wiederOeffnenJob deliberately does NOT
  // clear freigabe2_eskaliert_von (see jobsRepo.js) -- the conflict is still real after rework.
  wiederOeffnenJob(db, id, '1');
  assert.equal(getJobById(db, id).freigabe2_eskaliert_von, '3', 'sanity: still set after reopening for rework');

  // Owner redoes Kontierung, this time without declaring a conflict. The completion mail must
  // go to the effective approver (stellvertreter2, '4'), not the recused freigeber2 ('3').
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);
  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p4@example.org', 'must notify the effective stellvertreter2, not the original recused freigeber2');
  db.close();
});

test('a Stellvertreter1 who is escalated to and ALSO has a conflict escalates to Portal-Admin instead of being blocked', async () => {
  // Setup: freigeber1 (person 1) claims a job, picks a konto, declares a conflict -> escalates
  // to stellvertreter1 (person 2). Then person 2 logs in, sees the same job, ALSO declares a
  // conflict -> should now escalate to admin instead of hitting the old dead-end block.
  const config = testConfig();
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { createJob, getJobById } = await import('../../src/db/jobsRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');

  upsertPerson(db, { id: '1', vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '4', vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '1' WHERE id = ?").run(jobId);

  const app = createApp({ db, config });
  const freigeber1Agent = await loginAs(app, client, { id: 1, vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'] });
  const freigeber1Token = await fetchCsrfToken(freigeber1Agent, `/kontierung/${jobId}`);
  await freigeber1Agent.post(`/kontierung/${jobId}`).type('form').send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Ich bin befangen.', _csrf: freigeber1Token });
  assert.equal(getJobById(db, jobId).zugewiesen_an, '2');

  const stellvertreter1Agent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const stellvertreter1Token = await fetchCsrfToken(stellvertreter1Agent, `/kontierung/${jobId}`);
  const res = await stellvertreter1Agent
    .post(`/kontierung/${jobId}`)
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Ich bin auch befangen.', _csrf: stellvertreter1Token });

  assert.equal(res.status, 302, 'the second escalation should succeed, not render the form with an error');
  const job = getJobById(db, jobId);
  assert.equal(job.freigabe1_eskaliert_an_admin, 1);
  assert.equal(job.status, 'zugewiesen');

  const adminMails = listMailLog(db).filter((m) => m.typ === 'zuweisung' && m.empfaenger === 'admin@example.org');
  assert.equal(adminMails.length, 1);
  // The notification must link directly to the job, not the generic /pool page — a Portal-Admin
  // clicking through from this email is the only realistic way they discover an escalated job.
  assert.match(adminMails[0].text, new RegExp(`/kontierung/${jobId}(?!\\d)`));
  assert.doesNotMatch(adminMails[0].text, /\/pool/);

  // The (now-excluded) Stellvertreter1 can no longer act on this job...
  const blockedAgent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const blockedRes = await blockedAgent.get(`/kontierung/${jobId}`);
  assert.equal(blockedRes.status, 403);

  // ...but an admin can.
  const adminAgent = await loginAs(app, client, { id: 99, vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'] });
  const adminRes = await adminAgent.get(`/kontierung/${jobId}`);
  assert.equal(adminRes.status, 200);
  db.close();
});

test('a plain, non-conflict resubmission after a prior escalation succeeds normally', async () => {
  const config = testConfig();
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { createJob } = await import('../../src/db/jobsRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');

  upsertPerson(db, { id: '1', vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '4', vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '1' WHERE id = ?").run(jobId);

  const app = createApp({ db, config });
  const freigeber1Agent = await loginAs(app, client, { id: 1, vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'] });
  const freigeber1Token = await fetchCsrfToken(freigeber1Agent, `/kontierung/${jobId}`);
  await freigeber1Agent.post(`/kontierung/${jobId}`).type('form').send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Ich bin befangen.', _csrf: freigeber1Token });

  const stellvertreter1Agent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const stellvertreter1Token = await fetchCsrfToken(stellvertreter1Agent, `/kontierung/${jobId}`);
  // No conflict this time, just an ordinary attempt to escalate again (e.g. a stray double
  // form submit) — still needs handling. This drives the branch that used to always error;
  // now it goes through the normal non-conflict completion path since hatKonflikt is false.
  const res = await stellvertreter1Agent
    .post(`/kontierung/${jobId}`)
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', _csrf: stellvertreter1Token });
  assert.equal(res.status, 302);
  db.close();
});

test('a person who picks a Konto where they are themselves the stellvertreter1 and declares a conflict escalates straight to admin', async () => {
  const config = testConfig();
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { createJob, getJobById } = await import('../../src/db/jobsRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');

  upsertPerson(db, { id: '1', vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  // Person 2 is stellvertreter1 for THIS konto, but claims the job directly (listKontenForPerson
  // includes konten where they're stellvertreter1 too).
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '4', vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '2' WHERE id = ?").run(jobId);

  const app = createApp({ db, config });
  const agent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const token = await fetchCsrfToken(agent, `/kontierung/${jobId}`);
  const res = await agent
    .post(`/kontierung/${jobId}`)
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Ich bin selbst die Stellvertretung.', _csrf: token });

  assert.equal(res.status, 302, 'this is a first-ever escalation for this job, but self-targeting -> should go straight to admin, not error');
  const job = getJobById(db, jobId);
  assert.equal(job.freigabe1_eskaliert_an_admin, 1);
  db.close();
});

test('a job admin-escalated in Freigabe 1, then rejected in Freigabe 2 and reopened for rework, remains locked to Portal-Admin (conflict-of-interest persists)', async () => {
  const config = testConfig();
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { createJob, getJobById, setKontierung, ablehnenJob, wiederOeffnenJob, abschliessenFreigabe1 } = await import('../../src/db/jobsRepo.js');
  const { createFreigabe } = await import('../../src/db/freigabenRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');

  upsertPerson(db, { id: '1', vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '4', vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  // Person 2 is the Konto's own stellvertreter1, so their first-ever conflict declaration on
  // this Konto escalates straight to admin (the same case covered above).
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '2' WHERE id = ?").run(jobId);

  const app = createApp({ db, config });
  const stellvertreterAgent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const stellvertreterToken = await fetchCsrfToken(stellvertreterAgent, `/kontierung/${jobId}`);
  await stellvertreterAgent
    .post(`/kontierung/${jobId}`)
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Ich bin selbst die Stellvertretung.', _csrf: stellvertreterToken });
  const escalatedJob = getJobById(db, jobId);
  assert.equal(escalatedJob.freigabe1_eskaliert_an_admin, 1, 'sanity: escalated to admin');

  // The admin (authorized via the flag branch) completes Freigabe 1 (no further conflict). This
  // reproduces exactly what the router's non-conflict completion branch does; done via direct
  // repo calls here rather than an admin HTTP POST because listKontenForPerson (a separate,
  // pre-existing constraint unrelated to this fix) only returns Konten the caller holds a role
  // on, and a Portal-Admin resolving someone else's conflict generally holds no role on the
  // job's Konto -- not something this task's authorization fix touches.
  setKontierung(db, jobId, kontoId);
  createFreigabe(db, {
    jobId,
    personId: '99',
    rolle: 'freigeber1',
    zeitpunkt: new Date().toISOString(),
    ip: '127.0.0.1',
    interessenskonflikt: false,
    kommentar: null,
    eskaliertVon: escalatedJob.freigabe1_eskaliert_von,
  });
  abschliessenFreigabe1(db, jobId);
  const afterFreigabe1 = getJobById(db, jobId);
  assert.equal(afterFreigabe1.status, 'freigabe2');
  assert.equal(afterFreigabe1.freigabe1_eskaliert_an_admin, 1, 'flag must survive Freigabe 1 completion — the conflict-of-interest belongs to the invoice, not one submission attempt');
  assert.equal(afterFreigabe1.zugewiesen_an, '2', 'zugewiesen_an is untouched throughout the admin-escalation path');

  // Freigabe 2 rejects the job; the owner ('2') reopens it for an unrelated rework cycle.
  ablehnenJob(db, jobId, { abgelehntVon: '3', grund: 'Falsches Konto' });
  wiederOeffnenJob(db, jobId, '2');
  const reopened = getJobById(db, jobId);
  assert.equal(reopened.status, 'zugewiesen');
  assert.equal(reopened.freigabe1_eskaliert_an_admin, 1, 'a fresh rework cycle stays locked to Portal-Admin-only access because the conflict persists');

  // The original owner ('2'), who is not a Portal-Admin, cannot open the job anymore — it is
  // legitimately excluded until a Portal-Admin releases it or the conflict is otherwise resolved.
  const ownerAgent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const ownerRes = await ownerAgent.get(`/kontierung/${jobId}`);
  assert.equal(ownerRes.status, 403, 'owner is no longer authorized; the job is locked to Portal-Admin');
  db.close();
});

test('a Portal-Admin authorized via the freigabe1_eskaliert_an_admin flag can release the job back to the pool', async () => {
  const config = testConfig();
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { createJob, getJobById } = await import('../../src/db/jobsRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');

  upsertPerson(db, { id: '1', vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '4', vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '2' WHERE id = ?").run(jobId);

  const app = createApp({ db, config });
  const stellvertreterAgent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const stellvertreterToken = await fetchCsrfToken(stellvertreterAgent, `/kontierung/${jobId}`);
  await stellvertreterAgent
    .post(`/kontierung/${jobId}`)
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Ich bin selbst die Stellvertretung.', _csrf: stellvertreterToken });
  assert.equal(getJobById(db, jobId).freigabe1_eskaliert_an_admin, 1, 'sanity: escalated to admin');

  // The admin (not a member of Buchhaltung, authorized only via the flag branch) decides to
  // send the job back to the pool instead of completing it.
  const adminAgent = await loginAs(app, client, { id: 99, vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'] });
  const adminToken = await fetchCsrfToken(adminAgent, `/kontierung/${jobId}`);
  const releaseRes = await adminAgent.post(`/kontierung/${jobId}/zurueck-in-pool`).type('form').send({ _csrf: adminToken });
  assert.equal(releaseRes.status, 302);
  assert.equal(releaseRes.headers.location, '/pool');

  const job = getJobById(db, jobId);
  assert.equal(job.status, 'unzugewiesen', 'the job must actually be released, not silently no-op');
  assert.equal(job.zugewiesen_an, null);
  assert.equal(job.konto_id, null);
  assert.equal(job.freigabe1_eskaliert_an_admin, 0, 'the admin-only lock must not survive back into the pool for the next claimer');
  db.close();
});

test('a Portal-Admin with zero roles on the job\'s Konto can still complete Kontierung through the real form for a self-escalated job', async () => {
  // Case B (self-escalation): the job's own Konto's stellvertreter1 IS the person who claims and
  // Kontiert the job, so it escalates straight to admin. The admin who then gets authorized via
  // loadAuthorizedJob's flag branch holds, BY DEFINITION, no freigeber1/stellvertreter1 role on
  // that Konto -- listKontenForPerson alone would return an empty list for them, making the
  // Konto dropdown unselectable and the POST handler's konten.find(...) always fail. This proves
  // ladeKontenFuerJob's fix (appending the job's already-assigned Konto) makes the admin's own
  // real HTTP resubmission actually succeed.
  const config = testConfig();
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { createJob, getJobById } = await import('../../src/db/jobsRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');

  upsertPerson(db, { id: '1', vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '4', vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'], loggedInNow: false });
  // Admin '99' is a Portal-Admin only -- no group '10' (Buchhaltung) membership, and no
  // freigeber1/stellvertreter1/freigeber2/stellvertreter2 role on the Konto below.
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '2' WHERE id = ?").run(jobId);

  const app = createApp({ db, config });
  const stellvertreterAgent = await loginAs(app, client, { id: 2, vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'] });
  const stellvertreterToken = await fetchCsrfToken(stellvertreterAgent, `/kontierung/${jobId}`);
  await stellvertreterAgent
    .post(`/kontierung/${jobId}`)
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'ja', begruendung: 'Ich bin selbst die Stellvertretung.', _csrf: stellvertreterToken });
  const escalated = getJobById(db, jobId);
  assert.equal(escalated.freigabe1_eskaliert_an_admin, 1, 'sanity: escalated to admin');
  assert.equal(escalated.konto_id, kontoId, 'sanity: the job already carries the Konto the admin must resubmit');

  const adminAgent = await loginAs(app, client, { id: 99, vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'] });

  // Confirm the dropdown actually offers the Konto (not just that GET returns 200).
  const getRes = await adminAgent.get(`/kontierung/${jobId}`);
  assert.equal(getRes.status, 200);
  assert.match(getRes.text, /3000/, 'the admin must be able to see/select the job\'s own Konto despite holding no role on it');
  const adminToken = getRes.text.match(/name="_csrf" value="([^"]+)"/)[1];

  const postRes = await adminAgent
    .post(`/kontierung/${jobId}`)
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', _csrf: adminToken });

  assert.equal(postRes.status, 302, 'the admin must be able to actually submit the form, not just view it');
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'freigabe2', 'Freigabe 1 must actually complete, not just redirect');
  assert.equal(job.konto_id, kontoId);
  db.close();
});

// Aufsplitten verlangt einen vollständigen, aktiven Lieferanten aus dem Formular (Abschluss-Review
// 2026-11-11). Für Tests, die nicht den Lieferanten selbst prüfen: der erste wählbare, sonst ein
// neuer Lastschrift-Lieferant «Muster AG» (braucht keine IBAN).
function splitLieferant(db) {
  const vorhanden = db.prepare(`SELECT k.id FROM kreditoren k WHERE k.aktiv = 1
    AND (k.zahlungsart NOT IN ('ueberweisung', 'dauerauftrag') OR EXISTS (SELECT 1 FROM kreditor_ibans i WHERE i.kreditor_id = k.id))
    ORDER BY k.id LIMIT 1`).get();
  return String(vorhanden ? vorhanden.id : kreditorOhneIbanPflicht(db, { name: 'Muster AG' }));
}

function seedJobMitDateien(db, jobsDir, { betrag = '200.00' } = {}) {
  const kontoId = seedKontoAndPersonen(db);
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  claimJob(db, id, '1');
  updateKontierungMetadaten(db, id, { absender: 'lief@example.org', betrag, zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId: null });
  return { id, kontoId, pdfPfad };
}

// Same as seedJobMitDateien, but with a fresh, distinct PDF per call — needed for the
// Beleg-Anhängen tests below, which assert on getPageCount() growing after a merge.
async function seedJobMitEchtemPdf(db, jobsDir, { betrag = '200.00' } = {}) {
  const kontoId = seedKontoAndPersonen(db);
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, await buildPdfFixture(['Kreditkartenabrechnung']));
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  claimJob(db, id, '1');
  updateKontierungMetadaten(db, id, { absender: 'lief@example.org', betrag, zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId: null });
  return { id, kontoId, pdfPfad };
}

// --- Aufsplitten-Assistent auf der Kontierungsseite (neben dem Beleg) ---

// Ausschnitt der Seite: nur das Formular des Assistenten (inkl. Zeilenvorlage) – das Kontierungsformular hat gleich benannte Felder.
function splitFormular(html) {
  const i = html.indexOf('<form id="aufsplitten-form"');
  assert.ok(i > -1, 'aufsplitten-form fehlt');
  return html.slice(i, html.indexOf('</form>', i));
}

const startSchritt = (html) => html.match(/id="aufsplitten-bereich"[^>]*data-start-schritt="(\d)"/)?.[1];
const klasseVon = (html, id) => {
  const tag = html.match(new RegExp(`<div[^>]*id="${id}"[^>]*>`));
  assert.ok(tag, `#${id} fehlt`);
  return tag[0].match(/class="([^"]*)"/)?.[1] ?? '';
};

test('GET /kontierung/:id/aufsplitten leitet auf die Kontierung mit offenem Assistenten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const res = await request(buildTestAppMitDateien(db, createStubMailer(), jobsDir)).get(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, `/kontierung/${id}?aufsplitten=1`);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id enthält Beleg, Kontierungsformular und ausgeblendeten Assistenten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const zu = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(zu.status, 200);
  assert.match(zu.text, /id="kontierung-preview-frame"/);
  assert.match(zu.text, /<form id="kontierung-form"/);
  assert.match(zu.text, /<form id="aufsplitten-form"[^>]*action="\/kontierung\/\d+\/aufsplitten"/);
  assert.doesNotMatch(zu.text, /aufsplitten-modal|aufsplitten-frame/);
  assert.match(klasseVon(zu.text, 'aufsplitten-bereich'), /\bd-none\b/);
  assert.doesNotMatch(klasseVon(zu.text, 'kontierung-bereich'), /\bd-none\b/);
  assert.match(zu.text, new RegExp(`<a class="dropdown-item" href="/kontierung/${id}\\?aufsplitten=1" data-aufsplitten-oeffnen>Rechnung aufsplitten</a>`));
  assert.match(splitFormular(zu.text), new RegExp(`<a href="/kontierung/${id}"[^>]*data-aufsplitten-abbrechen`));
  assert.match(splitFormular(zu.text), /name="_csrf"/);
  for (const n of ['1', '2', '3']) assert.match(splitFormular(zu.text), new RegExp(`<section[^>]*data-schritt="${n}"`));
  assert.match(splitFormular(zu.text), /<template id="split-zeile-vorlage">[\s\S]*teil-zeile[\s\S]*<\/template>/);
  assert.match(splitFormular(zu.text), /name="versandkosten"/);
  assert.match(splitFormular(zu.text), /Wird gleichmässig auf alle Teile verteilt\./);
  assert.match(splitFormular(zu.text), /Teilbetrag ohne Versand/);
  assert.match(splitFormular(zu.text), /id="split-zusammenfassung"/);
  assert.match(zu.text, /src="\/js\/aufsplitten-assistent\.js/);

  const offen = await request(app).get(`/kontierung/${id}?aufsplitten=1`).set('x-test-person-id', '1');
  assert.equal(offen.status, 200);
  assert.match(klasseVon(offen.text, 'kontierung-bereich'), /\bd-none\b/);
  assert.doesNotMatch(klasseVon(offen.text, 'aufsplitten-bereich'), /\bd-none\b/);
  assert.equal(startSchritt(offen.text), '1');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('Aufsplitten-Assistent: Schritt-Kopf, Restanzeige, Schritt-Titel als h3, Hilfetext des Gesamtbetrags verknüpft, eigene Konten markiert', async () => {
  const db = openDatabase(':memory:');
  const { id } = seedMitKiWerten(db);
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}?aufsplitten=1`).set('x-test-person-id', '1');
  const form = splitFormular(res.text);
  // Ohne Skript bleibt der Schritt-Kopf verborgen.
  assert.match(form, /<div id="split-kopf"[^>]* hidden>/);
  assert.match(form, /<button type="button"[^>]*id="split-zurueck"/);
  assert.match(form, /<button type="button"[^>]*id="split-weiter"/);
  // Dieselben Knöpfe am Ende von Schritt 1 und 2, ebenfalls erst mit Skript sichtbar.
  for (const knopf of ['split-weiter-unten-1', 'split-zurueck-unten-2', 'split-weiter-unten-2']) {
    assert.match(form, new RegExp(`<div data-split-fuss hidden>(?:(?!</section>)[\\s\\S])*<button type="button"[^>]*id="${knopf}"`), knopf);
  }
  assert.match(form, /id="split-stand"[^>]*aria-live="polite"/);
  for (const n of ['1', '2', '3']) assert.match(form, new RegExp(`<h3 class="h6[^"]*" id="split-schritt-${n}-titel" tabindex="-1">`));
  assert.match(form, /id="gesamtbetrag"[^>]*aria-describedby="split-betrag-ki-hinweis split-gesamtbetrag-hinweis"/);
  assert.match(form, /id="split-gesamtbetrag-hinweis">Teilbeträge und Versandkosten müssen/);
  db.close();
});

test('Aufsplitten-Zeilen: nur Konten, bei denen ein Konflikt zählt, tragen data-eigenes-konto', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const fremd = createKonto(db, { kontonummer: '7777', bezeichnung: 'Fremdes Konto', freigeber1Id: '3', stellvertreter1Id: '4', freigeber2Id: '1', stellvertreter2Id: '2' });
  const res = await request(buildTestAppMitDateien(db, createStubMailer(), jobsDir)).get(`/kontierung/${id}?aufsplitten=1`).set('x-test-person-id', '1');
  const vorlage = res.text.match(/<template id="split-zeile-vorlage">([\s\S]*?)<\/template>/)[1];
  assert.match(vorlage, new RegExp(`<option value="${kontoId}"[^>]* data-eigenes-konto`));
  assert.doesNotMatch(vorlage.match(new RegExp(`<option value="${fremd}"[^>]*>`))[0], /data-eigenes-konto/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('jede id auf der Kontierungsseite ist eindeutig (mit KI-Feldern, ohne QR-Code, Assistent zu und offen)', async () => {
  const db = openDatabase(':memory:');
  const { id } = seedMitKiWerten(db);
  setConfigValue(db, 'modul_kreditkarten_aktiv', '1');
  setConfigValue(db, 'modul_rapporte_aktiv', '1');
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const app = buildTestApp(db, createStubMailer());
  for (const pfad of [`/kontierung/${id}`, `/kontierung/${id}?aufsplitten=1`]) {
    const res = await request(app).get(pfad).set('x-test-person-id', '1');
    assert.equal(res.status, 200);
    const ohneVorlagen = res.text.replace(/<template[\s\S]*?<\/template>/g, '');
    const ids = [...ohneVorlagen.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(ids.includes('split-bestaetigt-rechnungsnummer') && ids.includes('bestaetigt-rechnungsnummer'));
    assert.ok(ids.includes('split-iban-manuell-kasten') && ids.includes('iban-manuell-kasten'));
    assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], pfad);
    // Jede Verknüpfung auf eine id (label for, aria-describedby) zeigt auf ein vorhandenes Element.
    for (const m of ohneVorlagen.matchAll(/\s(?:for|aria-describedby)="([^"]+)"/g)) {
      for (const ziel of m[1].split(' ')) assert.ok(ids.includes(ziel) || /-suche$/.test(ziel), `${pfad}: Verweis auf fehlende id ${ziel}`);
    }
  }
  db.close();
});

test('POST /kontierung/:id/aufsplitten: Fehler in den Rechnungsangaben → Kontierungsseite mit offenem Assistenten in Schritt 1, Eingaben erhalten', async () => {
  for (const [name, extra, meldung] of [
    ['Gesamtbetrag', { gesamtbetrag: 'abc' }, /Bitte einen gültigen Gesamtbetrag erfassen/],
    ['Versandkosten', { versandkosten: '-5' }, /Bitte gültige Versandkosten erfassen/],
    ['Versandkosten zu hoch', { versandkosten: '500.00' }, /Die Versandkosten müssen kleiner als der Gesamtbetrag sein/],
    ['Versandkosten als Liste', { versandkosten: ['1', '2'] }, /genau einen Text/],
    ['Lieferant', { kreditorId: '' }, /Bitte einen gültigen Lieferanten/],
  ]) {
    const db = openDatabase(':memory:');
    seedDefaults(db);
    const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
    const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
    const res = await request(buildTestAppMitDateien(db, createStubMailer(), jobsDir)).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
      .send({ kreditorId: splitLieferant(db), gesamtbetrag: '200.00', versandkosten: '7.50', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['111.11', '81.39'], teilPosition: ['Pos. A', 'Pos. B'], begruendung: 'Notiz zum Splitten', ...extra });
    assert.equal(res.status, 400, name);
    assert.match(res.text, meldung, name);
    assert.equal(startSchritt(res.text), '1', name);
    assert.match(klasseVon(res.text, 'kontierung-bereich'), /\bd-none\b/, name);
    assert.doesNotMatch(klasseVon(res.text, 'aufsplitten-bereich'), /\bd-none\b/, name);
    assert.match(res.text, /id="kontierung-preview-frame"/, name);
    const form = splitFormular(res.text);
    assert.match(form, /name="teilBetrag" value="111\.11"/, name);
    assert.match(form, /name="teilBetrag" value="81\.39"/, name);
    assert.match(form, /value="Pos\. B"/, name);
    assert.match(form, />Notiz zum Splitten<\/textarea>/, name);
    if (!Array.isArray(extra.versandkosten)) assert.match(form, new RegExp(`name="versandkosten" value="${extra.versandkosten ?? '7.50'}"`), name);
    // Die Fehler gehören zum Assistenten: nicht auch noch in der (ausgeblendeten) Kontierung.
    const kontierungBereich = res.text.slice(res.text.indexOf('id="kontierung-bereich"'), res.text.indexOf('id="aufsplitten-bereich"'));
    assert.match(kontierungBereich, /<form id="kontierung-form"/, name);
    assert.doesNotMatch(kontierungBereich, /alert-danger/, name);
    assert.equal(listSplitKinder(db, id).length, 0, name);
    db.close();
    rmSync(jobsDir, { recursive: true, force: true });
  }
});

test('POST /kontierung/:id/aufsplitten: Zahlungsziel- und KI-Fehler → Schritt 1', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedSplitMitKiWerten(db, jobsDir);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const basis = { kreditorId: splitLieferant(db), gesamtbetrag: '100.00', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '40.00'], rechnungsnummer: 'KI-88', bestaetigt_betrag: '1', bestaetigt_rechnungsnummer: '1' };
  for (const extra of [{ zahlungsziel: 'morgen' }, { zahlungsziel: '2026-12-31' }]) {
    const res = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form').send({ ...basis, ...extra });
    assert.equal(res.status, 400);
    assert.equal(startSchritt(res.text), '1', extra.zahlungsziel);
  }
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten: fehlende IBAN-Endung → Schritt 1', async () => {
  const { form, senden, aufraeumen } = await splitPopupAufbau({ qr: false });
  const res = await senden(form);
  assert.equal(res.status, 400);
  assert.equal(startSchritt(res.text), '1');
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten: falsche Summe → Schritt 2, Teile und Versandkosten erhalten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const res = await request(buildTestAppMitDateien(db, createStubMailer(), jobsDir)).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: splitLieferant(db), gesamtbetrag: '200.00', versandkosten: '10,00', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['120.00', '80.00'] });
  assert.equal(res.status, 400);
  assert.equal(startSchritt(res.text), '2');
  assert.match(splitFormular(res.text), /name="versandkosten" value="10,00"/);
  assert.match(splitFormular(res.text), /name="teilBetrag" value="120\.00"/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten: Prüf-Popup → Schritt 3; Versandkosten bleiben und gelten beim bestätigten Absenden', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau();
  const mitVersand = { ...form, versandkosten: '10.00', teilBetrag: ['110.00', '80.00'] };
  const popup = await senden(mitVersand);
  assert.equal(popup.status, 200);
  assert.equal(startSchritt(popup.text), '3');
  assert.match(klasseVon(popup.text, 'kontierung-bereich'), /\bd-none\b/);
  assert.match(popup.text, /name="auffaelligkeitenHash" form="aufsplitten-form"/);
  assert.equal(popup.text.split('id="auffaelligkeiten-modal"').length - 1, 1);
  assert.match(popup.text, /src="\/js\/auffaelligkeiten\.js/);
  const versand = splitFormular(popup.text).match(/name="versandkosten" value="([^"]*)"/)[1];
  assert.equal(versand, '10.00');
  // Wie der Browser: das neu angezeigte Formular samt Hash absenden.
  const res = await senden({ ...mitVersand, versandkosten: versand, auffaelligkeitenHash: hashAusAntwort(popup.text) });
  assert.equal(res.status, 302);
  assert.deepEqual(listSplitKinder(db, id).sort((a, b) => a.id - b.id).map((k) => k.betrag), ['115.00', '85.00']);
  aufraeumen();
});

test('GET /kontierung/:id: Gesamtbetrag des Assistenten ist leer, wenn der Vorgang noch keinen Betrag hat', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /name="gesamtbetrag"/);
  assert.match(res.text, /id="gesamtbetrag"[^>]*value=""/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id: Gesamtbetrag des Assistenten ist aus dem Vorgang vorbelegt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /name="teilKontoId"/);
  assert.match(res.text, /name="teilBetrag"/);
  assert.match(res.text, /id="gesamtbetrag"[^>]*value="200\.00"/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id: Gesamtbetrag des Assistenten aus QR-Betrag bzw. n8n-Vorschlag, wenn noch keiner gespeichert ist', async () => {
  const db = openDatabase(':memory:');
  const { id } = seedMitKiWerten(db);
  const app = buildTestApp(db, createStubMailer());
  const seite = () => request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.match((await seite()).text, /id="gesamtbetrag"[^>]*value="50\.00"/);
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrBetrag: '75.00' });
  assert.match((await seite()).text, /id="gesamtbetrag"[^>]*value="75\.00"/);
  db.close();
});

test('GET /kontierung/:id: der Assistent bietet jedes aktive Konto an, je Zeile ein Konflikt-Kästchen und eine gemeinsame Begründung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  upsertPerson(db, { id: '5', vorname: 'Kinder', nachname: 'Bereich', email: 'kinder@example.org', gruppen: ['10'], loggedInNow: true });
  createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '5', stellvertreter1Id: '5', freigeber2Id: '5', stellvertreter2Id: '5' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(splitFormular(res.text), /4200 — Kinderbereich/, 'a Konto this person has no role on must still be selectable');
  assert.match(res.text, /class="[^"]*konflikt-checkbox/);
  assert.match(res.text, /name="teilInteressenskonflikt"/);
  assert.match(res.text, /name="begruendung"/);
  db.close();
});

test('POST /kontierung/:id/aufsplitten creates independent split jobs, each with its own file, Freigabe 1 already granted, marks the parent aufgesplittet', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId, pdfPfad } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
    });

  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');

  const parent = getJobById(db, id);
  assert.equal(parent.status, 'aufgesplittet');
  assert.ok(existsSync(pdfPfad), 'the parent PDF must survive — children get their own copies');

  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  const betraege = kinder.map((k) => k.betrag).sort();
  assert.deepEqual(betraege, ['120.00', '80.00'].sort());
  for (const kind of kinder) {
    assert.equal(kind.status, 'freigabe2', 'Freigabe 1 should already be granted for each split part');
    assert.equal(kind.konto_id, kontoId);
    assert.equal(kind.zahlungsziel, '2026-09-01');
    assert.equal(kind.lieferant, 'Muster AG');
    assert.equal(kind.rechnungsnummer, 'RE-1');
    assert.equal(kind.aufgesplittet_von, id);
    assert.notEqual(kind.pdf_pfad, pdfPfad, 'each split part must own its own copy of the PDF, not share the parent\'s');
    assert.ok(existsSync(kind.pdf_pfad));
    const freigaben = listFreigabenByJob(db, kind.id);
    assert.equal(freigaben.length, 1);
    assert.equal(freigaben[0].rolle, 'freigeber1');
    assert.equal(freigaben[0].person_id, '1');
  }
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten persists teilPosition as rechnungsposition on each split child', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '100.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['60.00', '40.00'],
      teilPosition: ['Pos. 1', 'Pos. 2'],
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  assert.deepEqual(kinder.map((k) => k.rechnungsposition).sort(), ['Pos. 1', 'Pos. 2']);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id: der Assistent offers a Typ choice (Rechnung/Gutschrift), Rechnung preselected by default', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(splitFormular(res.text), /name="typ"[^>]*value="rechnung"[^>]*checked/);
  assert.doesNotMatch(splitFormular(res.text), /name="typ"[^>]*value="gutschrift"[^>]*checked/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id: der Assistent preselects Gutschrift when the job is already saved as Gutschrift', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  db.prepare("UPDATE jobs SET typ = 'gutschrift' WHERE id = ?").run(id);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(splitFormular(res.text), /name="typ"[^>]*value="gutschrift"[^>]*checked/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten with typ=gutschrift marks every split child and the parent as Gutschrift', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kreditorId: splitLieferant(db), gesamtbetrag: '100.00', typ: 'gutschrift', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '40.00'] });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).typ, 'gutschrift');
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) assert.equal(kind.typ, 'gutschrift');
  // Die Zahlung einer Splitgruppe richtet sich nach dem Elternjob — ohne dessen Typ würde eine
  // aufgeteilte Gutschrift wie eine zu bezahlende Rechnung exportiert.
  assert.equal(bestimmeZahlungsart(kinder[0], getJobById(db, id)), 'keine_zahlung');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten without (or with an unknown) typ saves the split children as Rechnung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kreditorId: splitLieferant(db), gesamtbetrag: '100.00', typ: 'quatsch', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '40.00'] });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).typ, 'rechnung');
  for (const kind of listSplitKinder(db, id)) assert.equal(kind.typ, 'rechnung');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten keeps the Gutschrift selection when the form is re-rendered with errors', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kreditorId: splitLieferant(db), gesamtbetrag: '100.00', typ: 'gutschrift', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '30.00'] });

  assert.equal(res.status, 400);
  assert.match(splitFormular(res.text), /name="typ"[^>]*value="gutschrift"[^>]*checked/);
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten rejects a teilPosition with characters the Splitgruppen-Stempel cannot render (e.g. an emoji), nothing persisted', async () => {
  // Ohne diese Prüfung würde die Zeile klaglos angelegt und erst der spätere, asynchrone
  // Gruppen-Merge am WinAnsi-only-Helvetica scheitern -- dauerhaft, weil der Nachhol-Cron-Job
  // immer wieder dieselbe Eingabe vorfindet und niemand eine Rückmeldung bekommt.
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '100.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['60.00', '40.00'],
      teilPosition: ['Pos. 1 \u{1F600}', 'Pos. 2'],
    });

  assert.equal(res.status, 400);
  assert.match(res.text, /Position auf der Rechnung darf keine Sonderzeichen enthalten/);
  assert.equal(listSplitKinder(db, id).length, 0);
  assert.equal(getJobById(db, id).status, 'zugewiesen', 'der Elternjob darf nicht aufgesplittet werden');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten accepts a teilPosition with German letters, digits and ordinary punctuation', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '100.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['60.00', '40.00'],
      teilPosition: ['Pos. 3.1 (Gebäude-Unterhalt), Nr. 7/8 – Zuschlag', 'Pos. 2'],
    });

  assert.equal(res.status, 302);
  assert.equal(listSplitKinder(db, id).length, 2);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten accepts teilPosition characters the old \\p{L}/\\p{N} pattern wrongly rejected (regression check for the WinAnsi-safe rewrite)', async () => {
  // & % + ' are all plain WinAnsi/ASCII and perfectly stampable, but the earlier
  // \p{L}\p{N}\s.,;:()/#\-–— pattern didn't list them, so ordinary business text like "50%
  // Anteil" or "Müller's Anteil" was rejected outright. The new explicit character class must
  // not have overcorrected and re-introduced that regression.
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const positionen = ['Zürich Straße ÄÖÜ ß', 'Pos. 1 & 2', '50% Anteil', 'Nr. 7+8', "Müller's Anteil"];
  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '100.00',
      teilKontoId: positionen.map(() => String(kontoId)),
      teilBetrag: positionen.map(() => '20.00'),
      teilPosition: positionen,
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 5);
  assert.deepEqual(kinder.map((k) => k.rechnungsposition).sort(), [...positionen].sort());
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten rejects teilPosition characters that would crash the WinAnsi-only Splitgruppen-Stempel (Cyrillic, Latin-Extended-A, circled digits, a raw tab), nothing persisted', async () => {
  // These all matched the old \p{L}/\p{N}/\s pattern (Unicode letters/digits/whitespace go far
  // beyond what Helvetica/WinAnsi can encode) and would have sailed through Aufsplitten, only to
  // permanently wedge the invoice's later, asynchronous Splitgruppen-Merge.
  const boeseWerte = [
    'Позиция 1', // Cyrillic
    'Řada', // Latin-Extended-A (Czech)
    'Łódź', // Latin-Extended-A (Polish)
    'Pos ①', // circled digit
    'Pos\tX', // raw tab character
  ];

  for (const wert of boeseWerte) {
    const db = openDatabase(':memory:');
    seedDefaults(db);
    const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
    const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
    const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

    const res = await request(app)
      .post(`/kontierung/${id}/aufsplitten`)
      .set('x-test-person-id', '1')
      .type('form')
      .send({
        kreditorId: splitLieferant(db), gesamtbetrag: '100.00',
        teilKontoId: [String(kontoId), String(kontoId)],
        teilBetrag: ['60.00', '40.00'],
        teilPosition: [wert, 'Pos. 2'],
      });

    assert.equal(res.status, 400, `"${wert}" should have been rejected`);
    assert.match(res.text, /Position auf der Rechnung darf keine Sonderzeichen enthalten/);
    assert.equal(listSplitKinder(db, id).length, 0, `"${wert}" must not have persisted a split child`);
    db.close();
    rmSync(jobsDir, { recursive: true, force: true });
  }
});

test('POST /kontierung/:id/aufsplitten records the Beleg page count on the split child so a later Splitgruppen-Merge can locate those pages exactly', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = await seedJobMitEchtemPdf(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const beleg = await buildPdfFixture(['Quittung Seite 1', 'Quittung Seite 2']);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .field('kreditorId', splitLieferant(db)).field('gesamtbetrag', '200.00')
    .field('teilKontoId', String(kontoId))
    .field('teilKontoId', String(kontoId))
    .field('teilBetrag', '120.00')
    .field('teilBetrag', '80.00')
    .attach('teilBeleg_0', beleg, { filename: 'beleg.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.find((k) => k.betrag === '120.00').beleg_seitenzahl, 2);
  assert.equal(kinder.find((k) => k.betrag === '80.00').beleg_seitenzahl, null);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten merges a per-Zeile Beleg into just that split part\'s own PDF copy', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = await seedJobMitEchtemPdf(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const beleg = await buildPdfFixture(['Restaurantquittung']);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .field('kreditorId', splitLieferant(db)).field('gesamtbetrag', '200.00')
    .field('teilKontoId', String(kontoId))
    .field('teilKontoId', String(kontoId))
    .field('teilBetrag', '120.00')
    .field('teilBetrag', '80.00')
    .attach('teilBeleg_0', beleg, { filename: 'beleg.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  const mitBeleg = kinder.find((k) => k.betrag === '120.00');
  const ohneBeleg = kinder.find((k) => k.betrag === '80.00');
  const mitBelegPdf = await PDFDocument.load(readFileSync(mitBeleg.pdf_pfad));
  const ohneBelegPdf = await PDFDocument.load(readFileSync(ohneBeleg.pdf_pfad));
  assert.equal(mitBelegPdf.getPageCount(), 2, 'the row with a Beleg gets the extra page');
  assert.equal(ohneBelegPdf.getPageCount(), 1, 'the row without a Beleg is untouched');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten rejects an invalid per-Zeile Beleg, nothing persisted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = await seedJobMitEchtemPdf(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .field('kreditorId', splitLieferant(db)).field('gesamtbetrag', '200.00')
    .field('teilKontoId', String(kontoId))
    .field('teilKontoId', String(kontoId))
    .field('teilBetrag', '120.00')
    .field('teilBetrag', '80.00')
    .attach('teilBeleg_1', Buffer.from('not a real file'), { filename: 'evil.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Beleg muss eine PDF-, PNG- oder JPEG-Datei sein/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten rejects a request carrying more attached files than MAX_BELEG_FILES, nothing persisted', async () => {
  // .any() has no field-name allowlist, so without a files cap a forged request could attach
  // arbitrarily many parts (each up to MAX_BELEG_SIZE) and force a large in-memory allocation —
  // see MAX_BELEG_FILES in kontierung.js. No real Aufsplitten form ever sends this many rows.
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = await seedJobMitEchtemPdf(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  let req = request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .field('kreditorId', splitLieferant(db)).field('gesamtbetrag', '200.00')
    .field('teilKontoId', String(kontoId))
    .field('teilKontoId', String(kontoId))
    .field('teilBetrag', '120.00')
    .field('teilBetrag', '80.00');
  for (let i = 0; i < 26; i++) {
    req = req.attach(`teilBeleg_${i}`, Buffer.from('x'), { filename: 'x.pdf', contentType: 'application/pdf' });
  }
  const res = await req;

  assert.equal(res.status, 400);
  assert.match(res.text, /Fehler beim Datei-Upload/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten rejects Teilbeträge that do not sum to the original Betrag, nothing persisted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '90.00'],
    });

  assert.equal(res.status, 400);
  assert.match(res.text, /Summe der Teilbeträge/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

// Versandkosten (Aufsplitten-Assistent, 2026-11-27): Teilbeträge ohne Versand, der Server verteilt ihn gleichmässig.
async function splitteMitVersand(felder) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kreditorId: splitLieferant(db), teilKontoId: felder.teilBetrag.map((b) => (b ? String(kontoId) : '')), ...felder });
  const kinder = listSplitKinder(db, id).sort((a, b) => a.id - b.id);
  const eltern = getJobById(db, id);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
  return { res, kinder, eltern };
}

test('POST /kontierung/:id/aufsplitten: versandkosten wird gleichmässig auf die Teile verteilt', async () => {
  const { res, kinder, eltern } = await splitteMitVersand({
    gesamtbetrag: '210.00', versandkosten: '10,00', teilBetrag: ['120.00', '80.00'], teilPosition: ['Pos. 1', ''],
  });
  assert.equal(res.status, 302);
  assert.deepEqual(kinder.map((k) => k.betrag), ['125.00', '85.00']);
  assert.deepEqual(kinder.map((k) => k.rechnungsposition), ['Pos. 1 (inkl. Versand 5.00)', 'inkl. Versand 5.00']);
  assert.equal(eltern.betrag, '210.00');
});

test('POST /kontierung/:id/aufsplitten: Rundungsrest der Versandkosten geht an den letzten Teil, leere Zeile zählt nicht', async () => {
  const { res, kinder } = await splitteMitVersand({
    gesamtbetrag: '40.00', versandkosten: '10.00', teilBetrag: ['10.00', '', '10.00', '10.00'],
  });
  assert.equal(res.status, 302);
  assert.deepEqual(kinder.map((k) => k.betrag), ['13.33', '13.33', '13.34']);
});

test('POST /kontierung/:id/aufsplitten: Teilbeträge 0.10 und 0.20 ergeben trotz Gleitkomma 0.30', async () => {
  const { res, kinder } = await splitteMitVersand({ gesamtbetrag: '0.30', teilBetrag: ['0.10', '0.20'] });
  assert.equal(res.status, 302);
  assert.deepEqual(kinder.map((k) => k.betrag), ['0.10', '0.20']);
  assert.deepEqual(kinder.map((k) => k.rechnungsposition), [null, null]);
});

// Live-Befund 2026-12-04: Ein Teilbeleg wurde erneut aufgesplittet (Gruppe in der Gruppe). Die Elterngruppe wartet dann für immer
// auf einen Teil im Status 'abgeschlossen' (der Teil bleibt 'aufgesplittet'), n8n bekommt nie etwas, und der Gesamtbetrag des
// Teils wird mit dem Rechnungstotal überschrieben. Ein Teilbeleg darf deshalb nicht noch einmal aufgesplittet werden.
test('Teilbeleg einer Splitgruppe kann nicht erneut aufgesplittet werden; Menüeintrag fehlt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const lieferant = splitLieferant(db);
  const erster = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: lieferant, gesamtbetrag: '200.00', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['120.00', '80.00'] });
  assert.equal(erster.status, 302);
  const [teil] = listSplitKinder(db, id).sort((a, b) => a.id - b.id);
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '1' WHERE id = ?").run(teil.id);

  const seite = await request(app).get(`/kontierung/${teil.id}`).set('x-test-person-id', '1');
  assert.equal(seite.status, 200);
  assert.doesNotMatch(seite.text, /data-aufsplitten-oeffnen/);
  assert.doesNotMatch(seite.text, /<form id="aufsplitten-form"/);

  const umleitung = await request(app).get(`/kontierung/${teil.id}/aufsplitten`).set('x-test-person-id', '1');
  assert.equal(umleitung.status, 409);

  const zweiter = await request(app).post(`/kontierung/${teil.id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: lieferant, gesamtbetrag: '120.00', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '60.00'] });
  assert.equal(zweiter.status, 409);
  assert.match(zweiter.text, /Teil einer aufgesplitteten Rechnung/);
  assert.equal(listSplitKinder(db, teil.id).length, 0);
  const nachher = getJobById(db, teil.id);
  assert.equal(nachher.status, 'zugewiesen');
  assert.equal(nachher.betrag, '120.00');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten: ungültige Versandkosten werden abgewiesen, nichts angelegt', async () => {
  for (const [versandkosten, meldung] of [
    ['abc', /Bitte gültige Versandkosten erfassen \(z\.B\. 9\.50\)\./],
    ['-5', /Bitte gültige Versandkosten erfassen \(z\.B\. 9\.50\)\./],
    ['210.00', /Die Versandkosten müssen kleiner als der Gesamtbetrag sein\./],
  ]) {
    const { res, kinder, eltern } = await splitteMitVersand({ gesamtbetrag: '210.00', versandkosten, teilBetrag: ['120.00', '80.00'] });
    assert.equal(res.status, 400, versandkosten);
    assert.match(res.text, meldung, versandkosten);
    assert.equal(kinder.length, 0, versandkosten);
    assert.equal(eltern.status, 'zugewiesen', versandkosten);
  }
});

test('POST /kontierung/:id/aufsplitten: Summe ohne Versand passt nicht zum Gesamtbetrag abzüglich Versandkosten', async () => {
  const { res, kinder, eltern } = await splitteMitVersand({ gesamtbetrag: '210.00', versandkosten: '10.00', teilBetrag: ['130.00', '80.00'] });
  assert.equal(res.status, 400);
  assert.match(res.text, /Die Summe der Teilbeträge \(210\.00\) muss dem Gesamtbetrag abzüglich Versandkosten \(200\.00\) entsprechen\./);
  assert.equal(kinder.length, 0);
  assert.equal(eltern.status, 'zugewiesen');
});

test('POST /kontierung/:id/aufsplitten rejects a missing or invalid Gesamtbetrag, nothing persisted', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
    });

  assert.equal(res.status, 400);
  assert.match(res.text, /gültigen Gesamtbetrag/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten succeeds for a job that never had a Betrag saved — the Gesamtbetrag field on the split page itself is enough, no prior save step needed', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const kontoId = seedKontoAndPersonen(db);
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  claimJob(db, id, '1');
  assert.equal(getJobById(db, id).betrag, null, 'sanity check: no Betrag has ever been saved for this job');
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), rechnungsnummer: 'RE-1', zahlungsziel: '2026-09-01', gesamtbetrag: '150.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['100.00', '50.00'],
    });

  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  const parent = getJobById(db, id);
  assert.equal(parent.status, 'aufgesplittet');
  assert.equal(parent.betrag, '150.00', 'the Gesamtbetrag entered on the split page should be saved onto the parent too');
  assert.equal(listSplitKinder(db, id).length, 2);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten rejects fewer than two Teilbeträge', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId)],
      teilBetrag: ['200.00'],
    });

  assert.equal(res.status, 400);
  assert.match(res.text, /Mindestens zwei Teilbeträge/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('M2: POST /kontierung/:id/aufsplitten lehnt mehr als 25 Teile ab, es entsteht kein einziger Teilbeleg', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '26.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '26.00',
      teilKontoId: Array.from({ length: 26 }, () => String(kontoId)),
      teilBetrag: Array.from({ length: 26 }, () => '1.00'),
    });

  assert.equal(res.status, 400);
  assert.match(res.text, /höchstens 25 Teile/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('M2: POST /kontierung/:id/aufsplitten nimmt genau 25 Teile an', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '25.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '25.00',
      teilKontoId: Array.from({ length: 25 }, () => String(kontoId)),
      teilBetrag: Array.from({ length: 25 }, () => '1.00'),
    });

  assert.equal(res.status, 302);
  assert.equal(listSplitKinder(db, id).length, 25);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten sends a part on a Konto the person is not authorized on to the Pool with a Konto-Hinweis, instead of rejecting the whole split', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  upsertPerson(db, { id: '5', vorname: 'Kinder', nachname: 'Bereich', email: 'kinder@example.org', gruppen: ['10'], loggedInNow: true });
  const fremdKontoId = createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '5', stellvertreter1Id: '5', freigeber2Id: '5', stellvertreter2Id: '5' });
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(fremdKontoId)],
      teilBetrag: ['100.00', '100.00'],
    });

  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');

  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  const eigenerTeil = kinder.find((k) => k.konto_id === kontoId);
  const fremderTeil = kinder.find((k) => k.konto_id === null);

  assert.ok(eigenerTeil, 'the own-Konto part should still be created with a real Konto');
  assert.equal(eigenerTeil.status, 'freigabe2', 'still self-approved as before');

  assert.ok(fremderTeil, 'the foreign-Konto part should be created without a Konto');
  assert.equal(fremderTeil.status, 'unzugewiesen');
  assert.equal(fremderTeil.hinweis_konto_id, fremdKontoId);
  assert.equal(fremderTeil.betrag, '100.00');
  assert.equal(fremderTeil.zugewiesen_an, null);

  const hinweisMail = mailer.sent.find((m) => m.to === 'kinder@example.org');
  assert.ok(hinweisMail, "the foreign Konto's Freigeber1 must be notified");
  assert.match(hinweisMail.text, /4200 — Kinderbereich/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten escalates a part with a declared Interessenskonflikt to that Konto\'s Stellvertretung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' }); // stellvertreter1Id: '2'
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
      teilInteressenskonflikt: ['false', 'true'],
      begruendung: 'Befangen beim zweiten Teil',
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  const normal = kinder.find((k) => k.betrag === '120.00');
  const eskaliert = kinder.find((k) => k.betrag === '80.00');

  assert.equal(normal.status, 'freigabe2');

  assert.equal(eskaliert.status, 'zugewiesen', 'still needs Freigabe 1 from the Stellvertretung');
  assert.equal(eskaliert.konto_id, kontoId);
  assert.equal(eskaliert.zugewiesen_an, '2');
  assert.equal(eskaliert.freigabe1_eskaliert_von, '1');
  assert.equal(eskaliert.freigabe1_eskalationsgrund, 'Befangen beim zweiten Teil');

  const mail = mailer.sent.find((m) => m.to === 'p2@example.org');
  assert.ok(mail, 'the Stellvertretung must be notified');
  assert.match(mail.text, /Interessenskonflikt/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten escalates to Portal-Admin, not back to the declaring Stellvertretung, when the splitter is that Konto\'s own Stellvertretung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id: '1', stellvertreter1Id: '2'
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad });
  claimJob(db, id, '2'); // person '2' is this Konto's own stellvertreter1
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '2')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), rechnungsnummer: 'RE-1', zahlungsziel: '2026-09-01', gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
      teilInteressenskonflikt: ['false', 'true'],
      begruendung: 'Befangen',
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  const eskaliert = kinder.find((k) => k.betrag === '80.00');
  assert.equal(eskaliert.freigabe1_eskaliert_an_admin, 1, 'must escalate to Portal-Admin, not hand the conflicted part back to the declaring Stellvertretung');
  assert.equal(eskaliert.zugewiesen_an, '2', 'zugewiesen_an is left untouched by the admin-escalation write, not silently reassigned to the conflicted person');
  const adminMail = mailer.sent.find((m) => /Portal-Admin/.test(m.text));
  assert.ok(adminMail, 'Portal-Admin group must be notified');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten keeps escalating to Portal-Admin on a Zeile whose Konto\'s Stellvertretung caused the original admin escalation', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id: '1', stellvertreter1Id: '2'
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '2', konto_id = ?, betrag = '200.00', freigabe1_eskaliert_an_admin = 1, freigabe1_eskaliert_von = '2' WHERE id = ?").run(kontoId, id);
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '99')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), rechnungsnummer: 'RE-1', zahlungsziel: '2026-09-01', gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
      teilInteressenskonflikt: ['false', 'true'],
      begruendung: 'Nochmals befangen',
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  const eskaliert = kinder.find((k) => k.betrag === '80.00');
  assert.equal(eskaliert.freigabe1_eskaliert_an_admin, 1, 'must stay locked to Portal-Admin, not be handed to the Stellvertreter1 whose conflict caused the original escalation');
  // The split child row is newly created (unlike the main handler's single persistent job row),
  // and createSplitJob always sets its zugewiesen_an to the person doing the splitting ('99',
  // the admin) at creation time — eskalierenFreigabe1AnAdmin then deliberately leaves that value
  // untouched, exactly as the main handler leaves an existing job's zugewiesen_an untouched.
  assert.equal(eskaliert.zugewiesen_an, '99', 'zugewiesen_an is left untouched by the admin-escalation write');
  const adminMail = mailer.sent.find((m) => /Portal-Admin/.test(m.text));
  assert.ok(adminMail, 'Portal-Admin group must be notified again');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten requires a Begründung when any Zeile declares an Interessenskonflikt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
      teilInteressenskonflikt: ['false', 'true'],
      begruendung: '',
    });

  assert.equal(res.status, 400);
  assert.match(res.text, /Bei einem Interessenskonflikt ist eine Begründung Pflicht\./);
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten handles all three outcomes in a single mixed split', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '300.00' }); // freigeber1Id: '1', stellvertreter1Id: '2'
  upsertPerson(db, { id: '5', vorname: 'Kinder', nachname: 'Bereich', email: 'kinder@example.org', gruppen: ['10'], loggedInNow: true });
  const fremdKontoId = createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '5', stellvertreter1Id: '5', freigeber2Id: '5', stellvertreter2Id: '5' });
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '300.00',
      teilKontoId: [String(kontoId), String(kontoId), String(fremdKontoId)],
      teilBetrag: ['100.00', '100.00', '100.00'],
      teilInteressenskonflikt: ['false', 'true', 'false'],
      begruendung: 'Befangen beim zweiten Teil',
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 3);

  const selbst = kinder.find((k) => k.konto_id === kontoId && k.status === 'freigabe2');
  const eskaliert = kinder.find((k) => k.konto_id === kontoId && k.status === 'zugewiesen');
  const fremd = kinder.find((k) => k.konto_id === null);

  assert.ok(selbst, 'self-approved part');
  assert.ok(eskaliert, 'escalated part');
  assert.equal(eskaliert.zugewiesen_an, '2');
  assert.ok(fremd, 'foreign-Konto part');
  assert.equal(fremd.hinweis_konto_id, fremdKontoId);
  assert.equal(fremd.status, 'unzugewiesen');

  assert.equal(mailer.sent.length, 3, 'one mail per non-trivial outcome: Freigabe2, Stellvertretung, and Konto-Hinweis');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id/aufsplitten lets an admin-escalated Portal-Admin still self-approve a part on the job\'s originally-assigned Konto, despite holding no role there', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id:'1', stellvertreter1Id:'2', freigeber2Id:'3', stellvertreter2Id:'4'
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '2', konto_id = ?, betrag = '200.00', freigabe1_eskaliert_an_admin = 1 WHERE id = ?").run(kontoId, id);
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '99')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), rechnungsnummer: 'RE-1', zahlungsziel: '2026-09-01', gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
    });

  assert.equal(res.status, 302, "the admin should be able to self-approve the job's own already-assigned Konto, not have it treated as foreign");
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    assert.equal(kind.konto_id, kontoId, 'must NOT fall back to the foreign-Konto pool path');
    assert.equal(kind.status, 'freigabe2');
  }
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

// --- Prüf-Popup beim Aufsplitten --------------------------------------------------------
// Der Lieferant steht am Elternjob (kein Lieferant pro Zeile): Befunde werden einmal für
// job.kreditor_id mit dem Gesamtbetrag berechnet, ein Hash, ein ibanEndung-Feld.

async function splitPopupAufbau({ qr = true, zahlungsart = 'ueberweisung', iban = 'CH0000000000000000000', kontoFremd = false, lieferantAmBeleg = true } = {}) {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'iban_abweichung_empfaenger', 'revision@example.org');
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const kontoId = seedKontoAndPersonen(db); // Freigeber 1 = '1' (splittet selbst), Freigeber 2 = '3'
  let zweitesKontoId = kontoId;
  if (kontoFremd) {
    // Ein Konto, auf dem die splittende Person keine Rolle hat: der Teil geht in den Pool.
    for (const pid of ['5', '6']) {
      upsertPerson(db, { id: pid, vorname: `Person${pid}`, nachname: 'Muster', email: `p${pid}@example.org`, gruppen: ['10'], loggedInNow: true });
    }
    zweitesKontoId = createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '5', stellvertreter1Id: '5', freigeber2Id: '6', stellvertreter2Id: '5' });
  }
  const kreditorId = zahlungsart === 'lastschrift'
    ? kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId })
    : kreditorMitIban(db, { name: 'Muster AG', kontoId, iban, zahlungsart });
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  claimJob(db, id, '1');
  // lieferantAmBeleg: false ist der Normalfall aus dem Pool (n8n setzt kreditor_id nur über eine
  // Zuweisungsregel) — der Lieferant kommt dann allein aus dem Formular.
  updateKontierungMetadaten(db, id, { absender: 'lief@example.org', betrag: '200.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: lieferantAmBeleg ? 'Muster AG' : null, kreditorId: lieferantAmBeleg ? kreditorId : null });
  if (qr) setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '200.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);
  const form = { kreditorId: String(kreditorId), gesamtbetrag: '200.00', teilKontoId: [String(kontoId), String(zweitesKontoId)], teilBetrag: ['120.00', '80.00'] };
  const senden = (body) => request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form').send(body);
  const aufraeumen = () => { db.close(); rmSync(jobsDir, { recursive: true, force: true }); };
  return { db, app, id, kontoId, kreditorId, zweitesKontoId, mailer, form, senden, aufraeumen };
}

test('GET /kontierung/:id: der Assistent zeigt ohne QR-Code bei einem Überweisungs-Lieferanten ein Feld für die letzten 4 Zeichen der IBAN, ohne die hinterlegte IBAN', async () => {
  const { app, id, aufraeumen } = await splitPopupAufbau({ qr: false, iban: 'CH9300762011623852957' });
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="split-iban-manuell-kasten"/);
  assert.match(splitFormular(res.text), /name="ibanEndung"/);
  assert.doesNotMatch(res.text, /name="ibanEndung_\d+"/, 'nur ein Feld, nicht eins pro Zeile');
  assert.doesNotMatch(splitFormular(res.text), /2957|CH93/, 'die hinterlegte IBAN erscheint nie, auch nicht teilweise');
  aufraeumen();
});

test('GET /kontierung/:id: der Assistent zeigt mit QR-Code kein IBAN-Feld, bei Lastschrift-Lieferant nur verborgen und nicht Pflicht', async () => {
  const mitQr = await splitPopupAufbau({ qr: true });
  const res = await request(mitQr.app).get(`/kontierung/${mitQr.id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /name="ibanEndung"/);
  mitQr.aufraeumen();

  // Ohne QR-Code steht der Kasten im Formular, damit er beim Wechsel auf einen Überweisungs-
  // Lieferanten erscheinen kann (kontierung-iban.js); für den vorgewählten Lastschrift-Lieferanten verborgen.
  const lastschrift = await splitPopupAufbau({ qr: false, zahlungsart: 'lastschrift' });
  const res2 = await request(lastschrift.app).get(`/kontierung/${lastschrift.id}`).set('x-test-person-id', '1');
  assert.equal(res2.status, 200);
  assert.match(res2.text, /class="alert alert-warning d-none" id="split-iban-manuell-kasten"/);
  assert.doesNotMatch(splitFormular(res2.text), /name="ibanEndung"[^>]*required/);
  assert.match(res2.text, /src="\/js\/kontierung-iban\.js/);
  lastschrift.aufraeumen();
});

test('POST /kontierung/:id/aufsplitten mit fremder QR-IBAN und ohne Bestätigung zeigt das Prüf-Popup, legt keine Kinder an und lässt den Elternjob unverändert', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, mailer, form, senden, aufraeumen } = await splitPopupAufbau();

  const res = await senden(form);

  assert.equal(res.status, 200);
  assert.match(res.text, /id="auffaelligkeiten-modal"/);
  assert.match(res.text, /IBAN nicht hinterlegt/);
  assert.doesNotMatch(res.text, /Teil \d+ ·/, 'kein Teil-Präfix: die Befunde gelten für die ganze Rechnung');
  assert.match(res.text, /<form id="aufsplitten-form"/);
  assert.match(res.text, /name="auffaelligkeitenHash" form="aufsplitten-form"/);
  assert.match(res.text, /name="pruefBemerkung" form="aufsplitten-form"/);
  assert.match(res.text, /type="submit" form="aufsplitten-form" class="btn btn-danger"[^>]*>Geprüft, trotzdem speichern/);
  assert.doesNotMatch(res.text, /name="(auffaelligkeitenHash|pruefBemerkung)" form="kontierung-form"/);
  assert.match(res.text, /name="teilBetrag" value="120\.00"/, 'Zeilenwerte bleiben erhalten');
  assert.match(res.text, /src="\/js\/auffaelligkeiten\.js/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listSplitKinder(db, id).length, 0);
  assert.equal(listFreigabenByJob(db, id).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kontierung_auffaelligkeiten').get().n, 0);
  assert.equal(listMailLog(db).length, 0);
  assert.equal(mailer.sent.length, 0);
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten mit passendem Hash legt die Kinder an, protokolliert die Bestätigung je Kind und schickt eine Mail-Runde', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ kontoFremd: true });
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const hash = hashAusAntwort((await senden(form)).text);

  const res = await senden({ ...form, auffaelligkeitenHash: hash, pruefBemerkung: 'telefonisch bestätigt' });

  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  assert.equal(getJobById(db, id).status, 'aufgesplittet');
  const kinder = listSplitKinder(db, id).sort((a, b) => a.id - b.id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    const zeilen = db.prepare('SELECT * FROM kontierung_auffaelligkeiten WHERE job_id = ?').all(kind.id);
    assert.equal(zeilen.length, 1, `Bestätigung an Kind #${kind.id}`);
    assert.equal(zeilen[0].bemerkung, 'telefonisch bestätigt');
    assert.equal(zeilen[0].person_id, '1');
    assert.deepEqual(JSON.parse(zeilen[0].befunde_json).map((b) => b.code), ['iban_fremd']);
    const bestaetigt = listFreigabenByJob(db, kind.id).filter((f) => f.rolle === 'auffaelligkeiten_bestaetigt');
    assert.equal(bestaetigt.length, 1);
    assert.equal(bestaetigt[0].kommentar, 'IBAN nicht hinterlegt — Wie geprüft: telefonisch bestätigt');
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM freigaben WHERE rolle = 'iban_abweichung'").get().n, 0, 'der alte iban_abweichung-Eintrag entfällt');

  const warnungen = listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung');
  assert.deepEqual(warnungen.map((m) => m.empfaenger).sort(),
    ['p1@example.org', 'p3@example.org', 'p5@example.org', 'p6@example.org', 'revision@example.org'],
    'eine Mail pro Empfänger: Freigeber 1 + 2 aller Teil-Konten, die splittende Person, Revision');
  assert.ok(warnungen.every((m) => m.job_id === id), 'protokolliert am Elternjob (Originalrechnung)');
  assert.ok(warnungen.every((m) => m.text.includes('- IBAN nicht hinterlegt: ') && m.text.includes('Wie geprüft: telefonisch bestätigt')));
  assert.ok(warnungen.every((m) => m.text.includes(`https://portal.example.org/freigabe2/${kinder[0].id}`)), 'Link aufs erste Kind');
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten mit veraltetem Hash zeigt das Popup erneut und legt nichts an', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau();
  const hash = hashAusAntwort((await senden(form)).text);
  const res = await senden({ ...form, gesamtbetrag: '210.00', teilBetrag: ['130.00', '80.00'], auffaelligkeitenHash: hash });
  assert.equal(res.status, 200);
  assert.match(res.text, /Betrag weicht ab/);
  assert.notEqual(hashAusAntwort(res.text), hash);
  assert.equal(listSplitKinder(db, id).length, 0);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten vergleicht den QR-Betrag mit dem Gesamtbetrag, nicht mit den Teilbeträgen', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ iban: 'CH4431999123000889012' }); // QR-IBAN hinterlegt
  const res = await senden(form); // QR 200.00 = Gesamtbetrag, Teile 120/80
  assert.equal(res.status, 302, 'keine Auffälligkeit, kein Popup');
  assert.equal(listSplitKinder(db, id).length, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kontierung_auffaelligkeiten').get().n, 0);
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten ohne QR-Code und ohne ibanEndung bei Überweisungs-Lieferant → 400, nichts angelegt', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ qr: false, iban: 'CH9300762011623852957' });
  const res = await senden(form);
  assert.equal(res.status, 400);
  assert.match(res.text, /Bitte gib die letzten 4 Zeichen der IBAN auf der Rechnung ein\./);
  assert.match(res.text, /name="teilBetrag" value="120\.00"/);
  assert.equal(listSplitKinder(db, id).length, 0);
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten als Gutschrift ohne QR-Code braucht keine ibanEndung', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ qr: false, iban: 'CH9300762011623852957' });
  const res = await senden({ ...form, typ: 'gutschrift' });
  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  assert.ok(kinder.every((k) => !listFreigabenByJob(db, k.id).some((f) => f.rolle === 'iban_manuell_geprueft')));
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten mit passender ibanEndung splittet ohne Popup und protokolliert die manuelle Prüfung je Kind', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ qr: false, iban: 'CH9300762011623852957' });
  const res = await senden({ ...form, ibanEndung: '2957' });
  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    const zeilen = listFreigabenByJob(db, kind.id).filter((f) => f.rolle === 'iban_manuell_geprueft');
    assert.equal(zeilen.length, 1);
    assert.equal(zeilen[0].kommentar, 'IBAN manuell geprüft: Übereinstimmung (Eingabe 2957)');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kontierung_auffaelligkeiten').get().n, 0);
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten mit falscher ibanEndung zeigt das Popup; nach Bestätigung je Kind „keine Übereinstimmung“', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ qr: false, iban: 'CH9300762011623852957' });
  const erste = await senden({ ...form, ibanEndung: '0000' });
  assert.equal(erste.status, 200);
  assert.match(erste.text, /IBAN nicht hinterlegt \(manuelle Prüfung\)/);
  assert.match(erste.text, /name="ibanEndung"[^>]*value="0000"/, 'die Eingabe bleibt erhalten');
  assert.equal(listSplitKinder(db, id).length, 0);

  const res = await senden({ ...form, ibanEndung: '0000', auffaelligkeitenHash: hashAusAntwort(erste.text) });
  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    const freigaben = listFreigabenByJob(db, kind.id);
    assert.equal(freigaben.find((f) => f.rolle === 'iban_manuell_geprueft').kommentar, 'IBAN manuell geprüft: keine Übereinstimmung (Eingabe 0000)');
    assert.ok(freigaben.some((f) => f.rolle === 'auffaelligkeiten_bestaetigt'));
  }
  assert.ok(listMailLog(db).some((m) => m.typ === 'auffaelligkeiten-warnung' && m.text.includes('IBAN nicht hinterlegt (manuelle Prüfung)')));
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten mit Zeilen-Beleg in der Popup-Runde bietet im Modal ein Feld für genau diese Zeile an', async () => {
  const { db, app, id, kontoId, aufraeumen } = await splitPopupAufbau();
  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .field('kreditorId', splitLieferant(db)).field('gesamtbetrag', '200.00')
    .field('teilKontoId', String(kontoId))
    .field('teilKontoId', String(kontoId))
    .field('teilBetrag', '120.00')
    .field('teilBetrag', '80.00')
    .attach('teilBeleg_1', PNG_1X1, { filename: 'beleg.png', contentType: 'image/png' });
  assert.equal(res.status, 200);
  assert.match(res.text, /id="auffaelligkeiten-modal"/);
  assert.match(res.text, /Einen Beleg für Zeile 2 hast du noch nicht gespeichert/);
  assert.match(res.text, /name="teilBeleg_1" form="aufsplitten-form"/);
  assert.doesNotMatch(res.text, /name="teilBeleg_0"/);
  assert.equal(listSplitKinder(db, id).length, 0);
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten: ein im Modal nochmals gewählter Zeilen-Beleg landet im PDF genau dieses Kindes', async () => {
  const { db, app, id, kontoId, form, senden, aufraeumen } = await splitPopupAufbau();
  const hash = hashAusAntwort((await senden(form)).text);
  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .field('kreditorId', splitLieferant(db)).field('gesamtbetrag', '200.00')
    .field('teilKontoId', String(kontoId))
    .field('teilKontoId', String(kontoId))
    .field('teilBetrag', '120.00')
    .field('teilBetrag', '80.00')
    .field('auffaelligkeitenHash', hash)
    .attach('teilBeleg_1', PNG_1X1, { filename: 'beleg.png', contentType: 'image/png' });
  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id).sort((a, b) => a.id - b.id);
  assert.equal(kinder[0].beleg_seitenzahl ?? 0, 0);
  assert.equal(kinder[1].beleg_seitenzahl, 1);
  aufraeumen();
});

test('POST /kontierung/:id/aufsplitten sends no IBAN-Abweichung mail when the QR-IBAN matches the hinterlegte IBAN', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const { createKreditorIban } = await import('../../src/db/kreditorIbanRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = createKreditor(db, { name: 'Muster AG', kontoId });
  createKreditorIban(db, { kreditorId, iban: 'CH4431999123000889012' });
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  claimJob(db, id, '1');
  updateKontierungMetadaten(db, id, { absender: 'lief@example.org', betrag: '200.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId });
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '200.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
    });

  assert.equal(res.status, 302);
  const mailLog = listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung');
  assert.equal(mailLog.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM freigaben WHERE job_id = ? AND rolle = 'iban_abweichung'").get(id).n, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test("POST /kontierung/:id/aufsplitten copies the parent's QR-decoded data onto each split child", async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const kontoId = seedKontoAndPersonen(db);
  const pdfPfad = join(jobsDir, `original-${Date.now()}.pdf`);
  writeFileSync(pdfPfad, ECHTES_PDF);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'rechnung.pdf', pdfPfad });
  claimJob(db, id, '1');
  updateKontierungMetadaten(db, id, { absender: 'lief@example.org', betrag: '200.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId: null });
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: 'REF-1', qrBetrag: '200.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const kreditorId = kreditorMitIban(db, { name: 'Muster AG', iban: 'CH4431999123000889012' }); // QR-IBAN hinterlegt: kein Popup

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: String(kreditorId), gesamtbetrag: '200.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['120.00', '80.00'],
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    assert.equal(kind.qr_iban, 'CH4431999123000889012');
    assert.equal(kind.qr_referenz, 'REF-1');
    assert.equal(kind.qr_betrag, '200.00');
    assert.equal(kind.qr_waehrung, 'CHF');
    assert.equal(kind.qr_creditor_name, 'Muster AG');
    assert.ok(kind.qr_erkannt_am, 'qr_erkannt_am must be copied too');
  }
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id marks the Konto and Lieferant dropdowns as searchable and offers a "+ Neu" trigger plus a matching Lieferant-anlegen modal', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="neuer-lieferant-zahlungsart"/);
  assert.match(res.text, /id="neuer-lieferant-iban"/);
  assert.doesNotMatch(res.text, /Neue Lieferanten legt die Administration an\./);
  assert.match(res.text, /<select class="form-select" id="kreditorId" name="kreditorId" required data-searchable>/);
  assert.match(res.text, /data-bs-target="#neuer-lieferant-modal"/);
  assert.match(res.text, /id="neuer-lieferant-modal"/);
  assert.match(res.text, /id="neuer-lieferant-name"/);
  // The modal's "Anlegen" button must actually call the new endpoint, not just look like a form.
  assert.match(res.text, /fetch\('\/kontierung\/lieferanten'/);
  // Neu angelegter Lieferant: Option trägt data-iban-pflicht und löst ein change aus, damit der
  // IBAN-Kasten (kontierung-iban.js) sofort reagiert. Echtes Verhalten nur im Browser prüfbar.
  assert.match(res.text, /option\.setAttribute\('data-iban-pflicht'/);
  assert.match(res.text, /kreditorSelect\.dispatchEvent\(new Event\('change', \{ bubbles: true \}\)\)/);
  db.close();
});

test('GET /kontierung/:id offers a Konto-Hinweis picker on "Zurück in den Pool legen" that lists every active Konto, not just this person\'s own', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db); // freigeber1Id: '1' -- the assigned person below
  upsertPerson(db, { id: '9', vorname: 'Fremd', nachname: 'Person', email: 'fremd@example.org', gruppen: ['10'], loggedInNow: true });
  createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '9', stellvertreter1Id: '9', freigeber2Id: '9', stellvertreter2Id: '9' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'brack@example.com', dateiname: 'brack.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="zurueck-in-pool-modal"/);
  assert.match(res.text, /name="hinweisKontoId"/);
  // Person 1 holds no role on Kinderbereich, unlike the main Konto-select — the hint picker must
  // still offer it, since the whole point is routing to a Konto this person can't touch.
  assert.match(res.text, /4200 — Kinderbereich/);
  assert.match(res.text, /id="zurueck-in-pool-form"/);
  assert.match(res.text, new RegExp(`action="/kontierung/${id}/zurueck-in-pool"`));
  db.close();
});

test('GET /kontierung/:id renders the An-Gruppe-zurücksenden form', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');
  const app = buildTestApp(db, { async sendMail() {} });
  const res = await request(app).get(`/kontierung/${jobId}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /an-gruppe-zurueck-form/);
  assert.match(res.text, /name="bemerkung"/);
  db.close();
});

test('GET /kontierung/:id shows the QR-decoded suggestion and prefills Betrag when no Betrag is saved yet', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: '210000000003139471430009017', qrBetrag: '1949.75', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /CH4431999123000889012/);
  assert.match(res.text, /Muster AG/);
  assert.match(res.text, /value="1949\.75"/);
  db.close();
});

test('GET /kontierung/:id pre-selects a Lieferant found via QR-IBAN when no Absender-Regel assigned one', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const { createKreditorIban } = await import('../../src/db/kreditorIbanRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const kreditorId = createKreditor(db, { name: 'Erkannte AG', kontoId: null });
  createKreditorIban(db, { kreditorId, iban: 'CH4431999123000889012' });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: null, qrWaehrung: null, qrCreditorName: 'Erkannte AG' });
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`<option value="${kreditorId}" data-iban-pflicht="[01]" selected>Erkannte AG</option>`));
  db.close();
});

test('GET /kontierung/:id warns when the QR-IBAN resolves to a different Lieferant than already assigned', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const { createKreditorIban } = await import('../../src/db/kreditorIbanRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const zugewiesenerKreditor = kreditorOhneIbanPflicht(db, { name: 'Zugewiesen AG', kontoId });
  const erkannterKreditor = createKreditor(db, { name: 'Erkannte AG', kontoId: null });
  createKreditorIban(db, { kreditorId: erkannterKreditor, iban: 'CH4431999123000889012' });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  updateKontierungMetadaten(db, id, { absender: null, betrag: null, zahlungsziel: null, rechnungsnummer: null, lieferant: 'Zugewiesen AG', kreditorId: zugewiesenerKreditor });
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: null, qrWaehrung: null, qrCreditorName: 'Erkannte AG' });
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Erkannte AG/);
  assert.match(res.text, /Zugewiesen AG/);
  assert.match(res.text, /bitte prüfen/i);
  db.close();
});

test('GET /kontierung/:id shows no QR box at all when no QR-Code was decoded', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /Aus QR-Code erkannt/);
  db.close();
});

test('GET /kontierung/:id shows the IBAN as its own field but no longer offers to remember it (IBANs entstehen nur im Admin)', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '100.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /IBAN \(aus QR-Code\)/);
  assert.match(res.text, /id="qrIban"[^>]*value="CH4431999123000889012"/);
  assert.doesNotMatch(res.text, /name="ibanMerken"/);
  assert.doesNotMatch(res.text, /künftig automatisch/);
  db.close();
});

// --- Prüf-Popup (Auffälligkeiten) ---------------------------------------------------------

function hashAusAntwort(text) {
  const treffer = text.match(/name="auffaelligkeitenHash"[^>]*value="([0-9a-f]{64})"/);
  assert.ok(treffer, 'erwartet ein auffaelligkeitenHash-Feld mit Hash im Modal');
  return treffer[1];
}

async function popupAufbau() {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'iban_abweichung_empfaenger', 'revision@example.org');
  const kontoId = seedKontoAndPersonen(db); // Freigeber 1 = '1' (kontiert selbst), Freigeber 2 = '3'
  const kreditorId = kreditorMitIban(db, { name: 'Muster AG', kontoId, iban: 'CH0000000000000000000' }); // hinterlegte IBAN weicht ab
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '100.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);
  const form = { kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' };
  const senden = (body) => request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send(body);
  return { db, id, mailer, form, senden };
}

function anzahlBestaetigungen(db, id) {
  return db.prepare('SELECT COUNT(*) AS n FROM kontierung_auffaelligkeiten WHERE job_id = ?').get(id).n;
}

test('POST /kontierung/:id mit fremder QR-IBAN und ohne Bestätigung zeigt das Prüf-Popup und speichert nichts', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, mailer, form, senden } = await popupAufbau();

  const res = await senden(form);

  assert.equal(res.status, 200);
  assert.match(res.text, /id="auffaelligkeiten-modal"/);
  assert.match(res.text, /Bitte Rechnung nochmals prüfen/);
  assert.match(res.text, /IBAN nicht hinterlegt/);
  assert.match(res.text, /Prüfe die Bankverbindung <strong>telefonisch beim Lieferanten<\/strong>/);
  assert.match(res.text, /Wie hast du geprüft\?/);
  assert.match(res.text, /Beim Speichern werden Freigeber 1 und 2 per Mail informiert\./);
  assert.match(res.text, /name="pruefBemerkung"[^>]*form="kontierung-form"|form="kontierung-form"[^>]*name="pruefBemerkung"/);
  assert.match(res.text, /type="submit" form="kontierung-form" name="aktion" value="kontieren"[^>]*>Geprüft, trotzdem speichern/);
  assert.doesNotMatch(res.text, /Einen angehängten Beleg/);
  assert.match(res.text, /name="absender" value="Muster AG"/, 'Formularwerte bleiben erhalten');
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(getJobById(db, id).konto_id, null);
  assert.equal(listFreigabenByJob(db, id).length, 0);
  assert.equal(anzahlBestaetigungen(db, id), 0);
  assert.equal(listMailLog(db).length, 0);
  assert.equal(mailer.sent.length, 0);
  db.close();
});

test('POST /kontierung/:id mit passendem Hash speichert, protokolliert die Bestätigung und schickt eine Warn-Mail pro Empfänger', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, mailer, form, senden } = await popupAufbau();
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const hash = hashAusAntwort((await senden(form)).text);

  const res = await senden({ ...form, auffaelligkeitenHash: hash, pruefBemerkung: 'telefonisch bestätigt' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).status, 'freigabe2');
  const zeilen = db.prepare('SELECT * FROM kontierung_auffaelligkeiten WHERE job_id = ?').all(id);
  assert.equal(zeilen.length, 1);
  assert.equal(zeilen[0].bemerkung, 'telefonisch bestätigt');
  assert.equal(zeilen[0].person_id, '1');
  assert.equal(JSON.parse(zeilen[0].befunde_json)[0].code, 'iban_fremd');
  const bestaetigt = listFreigabenByJob(db, id).filter((f) => f.rolle === 'auffaelligkeiten_bestaetigt');
  assert.equal(bestaetigt.length, 1);
  assert.equal(bestaetigt[0].kommentar, 'IBAN nicht hinterlegt — Wie geprüft: telefonisch bestätigt');
  assert.ok(!listFreigabenByJob(db, id).some((f) => f.rolle === 'iban_abweichung'), 'der alte iban_abweichung-Eintrag entfällt');
  assert.ok(buildAuditLog(db, id).some((e) => e.ereignis === 'Auffälligkeiten bestätigt'));

  const warnungen = listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung');
  assert.deepEqual(warnungen.map((m) => m.empfaenger).sort(), ['p1@example.org', 'p3@example.org', 'revision@example.org']);
  assert.ok(warnungen.every((m) => /Auffälligkeiten/.test(m.betreff)));
  assert.ok(warnungen.every((m) => m.text.includes('- IBAN nicht hinterlegt: ') && m.text.includes('Wie geprüft: telefonisch bestätigt') && m.text.includes('Person1 Muster hat die Rechnung "a.pdf" (Lieferant: Muster AG)')));
  assert.ok(warnungen.every((m) => m.text.includes(`https://portal.example.org/freigabe2/${id}`)));
  assert.equal(listMailLog(db).filter((m) => m.typ === 'iban-warnung').length, 0);
  assert.ok(mailer.sent.length >= 3);
  db.close();
});

test('POST /kontierung/:id ohne Bemerkung schreibt „–“ in die Warn-Mail', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, form, senden } = await popupAufbau();
  const hash = hashAusAntwort((await senden(form)).text);
  const res = await senden({ ...form, auffaelligkeitenHash: hash, pruefBemerkung: '  ' });
  assert.equal(res.status, 302);
  assert.equal(db.prepare('SELECT bemerkung FROM kontierung_auffaelligkeiten WHERE job_id = ?').get(id).bemerkung, null);
  assert.equal(listFreigabenByJob(db, id).find((f) => f.rolle === 'auffaelligkeiten_bestaetigt').kommentar, 'IBAN nicht hinterlegt');
  assert.ok(listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung').every((m) => m.text.includes('Wie geprüft: –')));
  db.close();
});

test('POST /kontierung/:id mit veraltetem Hash (Betrag geändert, neuer Befund) zeigt das Popup erneut und speichert nichts', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, form, senden } = await popupAufbau();
  const hash = hashAusAntwort((await senden(form)).text);

  const res = await senden({ ...form, betrag: '120.00', auffaelligkeitenHash: hash, pruefBemerkung: 'telefonisch bestätigt' });

  assert.equal(res.status, 200);
  assert.match(res.text, /id="auffaelligkeiten-modal"/);
  assert.match(res.text, /Betrag weicht ab/);
  assert.notEqual(hashAusAntwort(res.text), hash);
  assert.match(res.text, /telefonisch bestätigt/, 'die Bemerkung bleibt im Feld erhalten');
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listFreigabenByJob(db, id).length, 0);
  assert.equal(anzahlBestaetigungen(db, id), 0);
  assert.equal(listMailLog(db).length, 0);
  db.close();
});

test('POST /kontierung/:id mit Beleg in der Popup-Runde weist im Modal auf den nicht gespeicherten Beleg hin', async () => {
  const { db, id, form } = await popupAufbau();
  const app = buildTestApp(db, createStubMailer());
  let req = request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1');
  for (const [k, v] of Object.entries(form)) req = req.field(k, v);
  const res = await req.attach('beleg', PNG_1X1, { filename: 'beleg.png', contentType: 'image/png' });
  assert.equal(res.status, 200);
  assert.match(res.text, /id="auffaelligkeiten-modal"/);
  assert.match(res.text, /Einen angehängten Beleg/);
  assert.match(res.text, /id="auffaelligkeiten-beleg"[^>]*name="beleg"[^>]*form="kontierung-form"|form="kontierung-form"[^>]*name="beleg"/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('POST /kontierung/:id mit Interessenskonflikt zeigt bei Auffälligkeiten ebenfalls das Popup, mit Hash wird eskaliert und bestätigt', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, form, senden } = await popupAufbau();
  const konflikt = { ...form, interessenskonflikt: 'ja', begruendung: 'Mein Bruder' };
  const erste = await senden(konflikt);
  assert.equal(erste.status, 200);
  assert.match(erste.text, /id="auffaelligkeiten-modal"/);
  assert.equal(getJobById(db, id).freigabe1_eskaliert_von, null);

  const res = await senden({ ...konflikt, auffaelligkeitenHash: hashAusAntwort(erste.text) });
  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).freigabe1_eskaliert_von, '1');
  assert.equal(anzahlBestaetigungen(db, id), 1);
  assert.ok(listFreigabenByJob(db, id).some((f) => f.rolle === 'auffaelligkeiten_bestaetigt'));
  assert.ok(listMailLog(db).some((m) => m.typ === 'auffaelligkeiten-warnung'));
  db.close();
});

test('POST /kontierung/:id Ablehnen mit Auffälligkeiten zeigt kein Popup', async () => {
  const { db, id, form, senden } = await popupAufbau();
  const res = await senden({ ...form, aktion: 'ablehnen', begruendung: 'Falsche Rechnung' });
  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).status, 'abgelehnt');
  assert.equal(anzahlBestaetigungen(db, id), 0);
  db.close();
});

test('POST /kontierung/:id mit strikter Freigeber-1-Prüfung: Auffälligkeiten zeigen das Popup, mit Hash wird weitergeleitet, bestätigt und gewarnt', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  setConfigValue(db, 'iban_abweichung_empfaenger', 'revision@example.org');
  setConfigValue(db, 'kontierung_strikte_freigeber1_pruefung', '1');
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorMitIban(db, { name: 'Muster AG', kontoId, iban: 'CH0000000000000000000' });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '3'); // Freigeber 2, nicht Freigeber 1 → strikte Weiterleitung an '1'
  setKontierung(db, id, kontoId);
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '100.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestApp(db, createStubMailer());
  const form = { kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' };
  const senden = (body) => request(app).post(`/kontierung/${id}`).set('x-test-person-id', '3').type('form').send(body);

  const erste = await senden(form);
  assert.equal(erste.status, 200);
  assert.match(erste.text, /id="auffaelligkeiten-modal"/);
  assert.equal(getJobById(db, id).zugewiesen_an, '3', 'nichts weitergeleitet');
  assert.equal(listFreigabenByJob(db, id).length, 0);
  assert.equal(anzahlBestaetigungen(db, id), 0);
  assert.equal(listMailLog(db).length, 0);

  const res = await senden({ ...form, auffaelligkeitenHash: hashAusAntwort(erste.text), pruefBemerkung: 'Rückruf' });
  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.zugewiesen_an, '1', 'an den echten Freigeber 1 weitergeleitet');
  const rollen = listFreigabenByJob(db, id).map((f) => f.rolle);
  assert.ok(rollen.includes('freigabe1_weiterleitung'));
  assert.ok(rollen.includes('auffaelligkeiten_bestaetigt'));
  assert.ok(!rollen.includes('freigeber1'));
  assert.equal(anzahlBestaetigungen(db, id), 1);
  const warnungen = listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung');
  assert.deepEqual(warnungen.map((m) => m.empfaenger).sort(), ['p1@example.org', 'p3@example.org', 'revision@example.org']);
  assert.ok(warnungen.every((m) => m.text.includes(`https://portal.example.org/kontierung/${id}`)), 'noch nicht in Freigabe 2: Link auf die Kontierung');
  db.close();
});

test('POST /kontierung/:id sends no IBAN-Abweichung mail when the QR-IBAN matches the hinterlegte IBAN', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const { createKreditorIban } = await import('../../src/db/kreditorIbanRepo.js');
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = createKreditor(db, { name: 'Muster AG', kontoId });
  createKreditorIban(db, { kreditorId, iban: 'CH4431999123000889012' });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '100.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });

  assert.equal(res.status, 302);
  assert.equal(listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung').length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kontierung_auffaelligkeiten WHERE job_id = ?').get(id).n, 0);
  assert.ok(!listFreigabenByJob(db, id).some((f) => f.rolle === 'auffaelligkeiten_bestaetigt'));
  db.close();
});

test('POST /kontierung/:id warns when the Rechnungsnummer is already recorded for the same Kreditor on another job, without blocking the Kontierung', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  const bestehenderId = createJob(db, { eingangAm: '2026-08-20T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'alt.pdf', pdfPfad: '/tmp/alt.pdf' });
  updateKontierungMetadaten(db, bestehenderId, { absender: 'Muster AG', betrag: '50.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });

  assert.equal(res.status, 302, 'Kontierung must still complete despite the duplicate Rechnungsnummer');
  assert.equal(getJobById(db, id).status, 'freigabe2', 'the job must proceed through the normal flow, not be blocked');

  const auditEintrag = db.prepare("SELECT * FROM freigaben WHERE job_id = ? AND rolle = 'rechnungsnummer_duplikat'").get(id);
  assert.ok(auditEintrag, 'expected a rechnungsnummer_duplikat freigaben row');
  assert.match(auditEintrag.kommentar, new RegExp(`#${bestehenderId}`));

  const mailLog = listMailLog(db).filter((m) => m.typ === 'rechnungsnummer-warnung');
  assert.ok(mailLog.length > 0, 'expected at least one rechnungsnummer-warnung mail to be logged');
  assert.ok(mailer.sent.some((m) => /Doppelte Rechnungsnummer/.test(m.subject)));
  db.close();
});

test('POST /kontierung/:id warns about a possible double scan (same Kreditor, Betrag, Zahlungsziel within 14 days, different Rechnungsnummer), without blocking', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  const bestehenderId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'scan1.pdf', pdfPfad: '/tmp/scan1.pdf' });
  updateKontierungMetadaten(db, bestehenderId, { absender: 'Muster AG', betrag: '100.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'scan2.pdf', pdfPfad: '/tmp/scan2.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE 1', betrag: '100', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).status, 'freigabe2', 'nur Warnung, kein Stopp');
  const eintrag = db.prepare("SELECT * FROM freigaben WHERE job_id = ? AND rolle = 'duplikat_verdacht'").get(id);
  assert.ok(eintrag, 'expected a duplikat_verdacht freigaben row');
  assert.match(eintrag.kommentar, new RegExp(`#${bestehenderId}`));
  assert.ok(listMailLog(db).some((m) => m.typ === 'duplikat-warnung'));
  assert.ok(mailer.sent.some((m) => /Mögliche doppelte Rechnung/.test(m.subject) && new RegExp(`#${bestehenderId}`).test(m.text)));
  const verlauf = buildAuditLog(db, id);
  assert.ok(JSON.stringify(verlauf).includes('Mögliche doppelte Rechnung festgestellt'));
  db.close();
});

test('POST /kontierung/:id gives no double-scan warning for a monthly invoice with the same amount received more than 14 days earlier', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  const alt = createJob(db, { eingangAm: '2026-07-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'juli.pdf', pdfPfad: '/tmp/juli.pdf' });
  updateKontierungMetadaten(db, alt, { absender: 'Muster AG', betrag: '100.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-7', lieferant: 'Muster AG', kreditorId });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'aug.pdf', pdfPfad: '/tmp/aug.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-8', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM freigaben WHERE job_id = ? AND rolle = 'duplikat_verdacht'").get(id).n, 0);
  db.close();
});

test('POST /kontierung/:id sends only the Rechnungsnummer warning when both checks would match', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  const bestehenderId = createJob(db, { eingangAm: '2026-08-20T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'alt.pdf', pdfPfad: '/tmp/alt.pdf' });
  updateKontierungMetadaten(db, bestehenderId, { absender: 'Muster AG', betrag: '100.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM freigaben WHERE job_id = ? AND rolle = 'rechnungsnummer_duplikat'").get(id).n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM freigaben WHERE job_id = ? AND rolle = 'duplikat_verdacht'").get(id).n, 0);
  assert.equal(listMailLog(db).filter((m) => m.typ === 'duplikat-warnung').length, 0);
  db.close();
});

test('POST /kontierung/:id sends no Rechnungsnummer-Duplikat warning when the Rechnungsnummer is new for this Kreditor', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });

  assert.equal(res.status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM freigaben WHERE job_id = ? AND rolle = 'rechnungsnummer_duplikat'").get(id).n, 0);
  assert.equal(listMailLog(db).filter((m) => m.typ === 'rechnungsnummer-warnung').length, 0);
  db.close();
});

test('POST /kontierung/:id sends no Rechnungsnummer-Duplikat warning when the only other match was soft-deleted (status geloescht)', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  const geloeschtId = createJob(db, { eingangAm: '2026-08-20T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'alt.pdf', pdfPfad: '/tmp/alt.pdf' });
  updateKontierungMetadaten(db, geloeschtId, { absender: 'Muster AG', betrag: '50.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId });
  db.prepare("UPDATE jobs SET status = 'geloescht' WHERE id = ?").run(geloeschtId);
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });

  assert.equal(res.status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM freigaben WHERE job_id = ? AND rolle = 'rechnungsnummer_duplikat'").get(id).n, 0);
  assert.equal(listMailLog(db).filter((m) => m.typ === 'rechnungsnummer-warnung').length, 0);
  db.close();
});

test('POST /kontierung/:id with a stale ibanMerken=on creates no kreditor_ibans row', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const { listKreditorIbansByKreditor } = await import('../../src/db/kreditorIbanRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  const id = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '100.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestApp(db, createStubMailer());

  const body = { kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren', ibanMerken: 'on' };
  // Lastschrift-Lieferant mit Einzahlungsschein: Auffälligkeit „zahlungsart_ohne_iban“, also erst bestätigen.
  const popup = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send(body);
  assert.equal(popup.status, 200);
  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ ...body, auffaelligkeitenHash: hashAusAntwort(popup.text) });

  assert.equal(res.status, 302);
  assert.equal(listKreditorIbansByKreditor(db, kreditorId).length, 0);
  db.close();
});

test('a Ferienmodus-Stellvertreter can open and submit /kontierung/:id for the absent zugewiesene person', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = createStubMailer();
  const kontoId = seedKontoAndPersonen(db); // freigeber1Id: '1', freigeber2Id: '3'
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Lieferant AG', kontoId: null });
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  const app = buildTestApp(db, mailer);
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'x@example.org', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');

  const getRes = await request(app).get(`/kontierung/${jobId}`).set('x-test-person-id', '2');
  assert.equal(getRes.status, 200);

  const postRes = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '2')
    .type('form')
    .send({
      kontoId: String(kontoId), typ: 'rechnung', interessenskonflikt: 'nein', absender: 'Lieferant AG',
      betrag: '100.00', zahlungsziel: '2026-12-31', rechnungsnummer: 'RE-1', kreditorId: String(kreditorId),
    });
  assert.equal(postRes.status, 302);

  const freigaben = listFreigabenByJob(db, jobId);
  const freigeber1Eintrag = freigaben.find((f) => f.rolle === 'freigeber1');
  assert.equal(freigeber1Eintrag.person_id, '2');
  assert.equal(freigeber1Eintrag.vertretung_fuer, '1');
  db.close();
});

test('the Freigabe-2-fällig mail also reaches the Freigeber2\'s active Stellvertreter', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = createStubMailer();
  const kontoId = seedKontoAndPersonen(db); // freigeber2Id: '3'
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Lieferant AG', kontoId: null });
  setFerienmodus(db, '3', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '4' });
  const app = buildTestApp(db, mailer);
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'x@example.org', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');

  await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kontoId: String(kontoId), typ: 'rechnung', interessenskonflikt: 'nein', absender: 'Lieferant AG',
      betrag: '100.00', zahlungsziel: '2026-12-31', rechnungsnummer: 'RE-2', kreditorId: String(kreditorId),
    });

  const freigabe2Mails = mailer.sent.filter((m) => /Freigabe 2/.test(m.text));
  assert.equal(freigabe2Mails.length, 2);
  assert.ok(freigabe2Mails.some((m) => m.to === 'p3@example.org'));
  assert.ok(freigabe2Mails.some((m) => m.to === 'p4@example.org'));
  db.close();
});

test('a Ferienmodus-Stellvertreter can aufsplitten the absent person\'s job; each self-approved split child\'s freigeber1-Freigabe carries vertretung_fuer', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  // seedJobMitDateien claims the job for '1' on the Konto seeded by seedKontoAndPersonen
  // (freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4') --
  // person '2' already legitimately holds stellvertreter1 on this Konto (unrelated to
  // Ferienmodus), which is what makes ladeKontenFuerJob/istEigenesKonto resolve the split as
  // self-approved for them, exactly like the plain-Kontierung Ferienmodus test above.
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const getRes = await request(app).get(`/kontierung/${id}?aufsplitten=1`).set('x-test-person-id', '2');
  assert.equal(getRes.status, 200);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '2')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '100.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['60.00', '40.00'],
    });

  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    const freigeber1Eintrag = listFreigabenByJob(db, kind.id).find((f) => f.rolle === 'freigeber1');
    assert.equal(freigeber1Eintrag.person_id, '2');
    assert.equal(freigeber1Eintrag.vertretung_fuer, '1');
  }
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('a split child\'s Freigabe-2-fällig mail also reaches the target Konto\'s Freigeber2 active Stellvertreter', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' }); // freigeber2Id: '3'
  setFerienmodus(db, '3', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '4' });
  const mailer = createStubMailer();
  const app = buildTestAppMitDateien(db, mailer, jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({
      kreditorId: splitLieferant(db), gesamtbetrag: '100.00',
      teilKontoId: [String(kontoId), String(kontoId)],
      teilBetrag: ['60.00', '40.00'],
    });

  assert.equal(res.status, 302);
  const freigabe2Mails = mailer.sent.filter((m) => /Freigabe 2/.test(m.text));
  assert.equal(freigabe2Mails.length, 4, 'two split children, each mailing both the Freigeber2 and their active Stellvertreter');
  assert.ok(freigabe2Mails.some((m) => m.to === 'p3@example.org'));
  assert.ok(freigabe2Mails.some((m) => m.to === 'p4@example.org'));
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/:id: toggle on — the strikte-Freigeber1-Prüfung forwarding mail also reaches the real Freigeber1\'s active Stellvertreter', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db); // freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4'
  setConfigValue(db, 'kontierung_strikte_freigeber1_pruefung', '1');
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '3'); // person '3' is Konto 3000's freigeber2, NOT freigeber1
  setKontierung(db, jobId, 1);
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '10.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, jobId).zugewiesen_an, '1', 'must still be handed to the real Freigeber1');
  const weiterleitungsMails = mailer.sent.filter((m) => /wartet auf deine Freigabe 1/.test(m.text));
  assert.equal(weiterleitungsMails.length, 2);
  assert.ok(weiterleitungsMails.some((m) => m.to === 'p1@example.org'));
  assert.ok(weiterleitungsMails.some((m) => m.to === 'p2@example.org'));
  db.close();
});

test('POST /kontierung/:id accepts the legacy debitorId field and stores the Kreditor under kreditor_id', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Alt-Formular AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const res = await request(buildTestApp(db, createStubMailer()))
    .post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send({ kontoId: String(kontoId), debitorId: String(kreditorId), absender: 'Alt', rechnungsnummer: 'RE-9', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.kreditor_id, kreditorId);
  assert.equal(job.lieferant, 'Alt-Formular AG');
  assert.equal(job.betrag, '100.00');
  assert.equal(Object.hasOwn(job, 'debitor_id'), false);
  db.close();
});

test('POST /kontierung/:id rejects contradicting kreditorId and debitorId without changing the job', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const a = kreditorOhneIbanPflicht(db, { name: 'A AG', kontoId: null });
  const b = kreditorOhneIbanPflicht(db, { name: 'B AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const vorher = { ...getJobById(db, id) };
  const res = await request(buildTestApp(db, createStubMailer()))
    .post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(a), debitorId: String(b), absender: 'X', rechnungsnummer: 'RE-2', betrag: '50.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Widerspruechliche Angaben/);
  assert.deepEqual({ ...getJobById(db, id) }, vorher);
  assert.equal(listFreigabenByJob(db, id).length, 0);
  db.close();
});

test('kontierung: Fehler stehen am Feld', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res.status, 400);
  assert.match(res.text, /id="betrag"[^>]*is-invalid|is-invalid[^>]*id="betrag"/);
  assert.match(res.text, /id="betrag-fehler"[^>]*>\s*Bitte einen Betrag angeben\./);
  assert.match(res.text, /aria-invalid="true" aria-describedby="betrag-fehler"/);
  assert.match(res.text, /href="#betrag"/);
  db.close();
});

test('kontierung: Nebenaktionen im Menü Weitere Aktionen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'modul_kreditkarten_aktiv', '1');
  seedKontoAndPersonen(db);
  const { createKreditkarte } = await import('../../src/db/kreditkartenRepo.js');
  createKreditkarte(db, { bezeichnung: 'Visa Jugend', verantwortlichId: '1', erfassungOffen: true });
  const id = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  const html = res.text;
  assert.match(html, /dropdown-toggle[^>]*>\s*Weitere Aktionen/);
  const menue = html.match(/class="dropdown-menu[\s\S]*?<\/ul>/);
  assert.ok(menue, 'dropdown-menu vorhanden');
  for (const text of ['Zurück in den Pool legen', 'An Gruppe zurücksenden', 'Rechnung aufsplitten', 'Als Kreditkartenabrechnung übergeben']) {
    assert.ok(menue[0].includes(text), `${text} im Menü`);
  }
  assert.ok(menue[0].includes(`href="/kontierung/${id}?aufsplitten=1" data-aufsplitten-oeffnen`));
  assert.ok(!html.includes('Vorgangsnummer:'));
  assert.match(html, /<button[^>]*id="ablehnen-btn"[^>]*btn-outline-danger/);
  assert.doesNotMatch(html, /<button[^>]*value="kontieren"[^>]*btn-sm/);
  const modal = html.match(/id="kk-abrechnung-modal"[\s\S]*?(?=<div class="modal fade"|<script)/);
  assert.ok(modal, 'kk-abrechnung-modal vorhanden');
  assert.ok(modal[0].includes(`action="/kontierung/${id}/als-kk-abrechnung"`));
  assert.ok(modal[0].includes('name="_csrf"'));
  db.close();
});


test('GET /kontierung/:id zeigt Buchhaltung ohne Recht keine Schnellanlage, sondern den Hinweis', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /id="neuer-lieferant-modal"/);
  assert.doesNotMatch(res.text, /data-bs-target="#neuer-lieferant-modal"/);
  assert.match(res.text, /Neue Lieferanten legt die Administration an\./);
  db.close();
});

test('POST /kontierung/lieferanten: Buchhaltung ohne Recht kreditoren_verwalten → 403, nichts angelegt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db); // Person 1 in der Buchhaltungsgruppe, mit offener Kontierung
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).post('/kontierung/lieferanten').set('x-test-person-id', '1').type('form')
    .send({ name: 'Fremde AG', zahlungsart: 'ueberweisung', iban: 'CH9300762011623852957' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'Neue Lieferanten legt die Administration an.');
  const { listKreditoren } = await import('../../src/db/kreditorenRepo.js');
  assert.equal(listKreditoren(db).length, 0);
  db.close();
});

test('POST /kontierung/lieferanten: Recht kreditoren_verwalten ohne IBAN bei Überweisung → 400, nichts angelegt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).post('/kontierung/lieferanten').set('x-test-person-id', '1').type('form')
    .send({ name: 'Neue AG', zahlungsart: 'ueberweisung' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /IBAN Pflicht/);
  const { listKreditoren } = await import('../../src/db/kreditorenRepo.js');
  assert.equal(listKreditoren(db).length, 0);
  db.close();
});

test('POST /kontierung/lieferanten: ohne oder mit ungültiger Zahlungsart, ungültiger oder doppelter IBAN → 400', async () => {
  const { kreditorMitIban } = await import('../helpers/kreditor.js');
  const { listKreditoren } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  kreditorMitIban(db, { name: 'Bestand AG' });
  const app = buildTestApp(db, createStubMailer());
  const post = (body) => request(app).post('/kontierung/lieferanten').set('x-test-person-id', '1').type('form').send(body);
  assert.equal((await post({ name: 'A AG', iban: 'CH9300762011623852957' })).status, 400);
  assert.equal((await post({ name: 'A AG', zahlungsart: 'bar', iban: 'CH9300762011623852957' })).status, 400);
  assert.equal((await post({ name: 'A AG', zahlungsart: 'ueberweisung', iban: 'CH0000000000000000000' })).status, 400);
  assert.equal((await post({ name: 'A AG', zahlungsart: 'ueberweisung', iban: 'CH93 0076 2011 6238 5295 7' })).status, 400, 'IBAN bereits vergeben');
  assert.equal((await post({ name: '   ', zahlungsart: 'lastschrift' })).status, 400);
  assert.equal(listKreditoren(db).length, 1);
  db.close();
});

test('POST /kontierung/lieferanten: Recht kreditoren_verwalten mit gültiger IBAN → 201, Kreditor + IBAN (manuell) angelegt und wählbar', async () => {
  const { getKreditorById } = await import('../../src/db/kreditorenRepo.js');
  const { listKreditorIbansByKreditor } = await import('../../src/db/kreditorIbanRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).post('/kontierung/lieferanten').set('x-test-person-id', '1').type('form')
    .send({ name: '  Neue Firma AG  ', zahlungsart: 'ueberweisung', iban: 'CH93 0076 2011 6238 5295 7', kontoId: String(kontoId) });
  assert.equal(res.status, 201);
  assert.equal(res.body.name, 'Neue Firma AG');
  const kreditor = getKreditorById(db, res.body.id);
  assert.equal(kreditor.zahlungsart, 'ueberweisung');
  assert.equal(kreditor.konto_id, kontoId);
  const ibans = listKreditorIbansByKreditor(db, res.body.id);
  assert.equal(ibans.length, 1);
  assert.equal(ibans[0].iban, 'CH9300762011623852957');
  assert.equal(ibans[0].quelle, 'manuell');
  const seite = await request(app).get(`/kontierung/${jobId}`).set('x-test-person-id', '1');
  assert.match(seite.text, new RegExp(`<option value="${res.body.id}"[^>]*>Neue Firma AG</option>`));
  db.close();
});

test('POST /kontierung/lieferanten: Lastschrift braucht keine IBAN; Superadmin darf ohne Einzelrecht anlegen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '9', vorname: 'Super', nachname: 'Admin', email: 'sa@example.org', gruppen: ['20'], loggedInNow: true });
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).post('/kontierung/lieferanten').set('x-test-person-id', '9').type('form')
    .send({ name: 'Abo AG', zahlungsart: 'lastschrift' });
  assert.equal(res.status, 201);
  db.close();
});

test('GET /kontierung/:id listet einen Lieferanten ohne IBAN nicht im Dropdown; POST mit ihm → 400 und nichts gespeichert', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const unvollstaendig = createKreditor(db, { name: 'Ohne IBAN AG', kontoId });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const seite = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.doesNotMatch(seite.text, /Ohne IBAN AG/);
  const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(unvollstaendig), absender: 'X', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Dieser Lieferant hat noch keine IBAN\. Bitte melde dich bei der Administration\./);
  assert.equal(db.prepare('SELECT status, kreditor_id FROM jobs WHERE id = ?').get(id).kreditor_id, null);
  db.close();
});

test('POST /kontierung/:id/aufsplitten mit einem gewählten Lieferanten ohne IBAN → 400, nichts aufgeteilt', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const unvollstaendig = createKreditor(db, { name: 'Ohne IBAN AG', kontoId });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  db.prepare('UPDATE jobs SET kreditor_id = ? WHERE id = ?').run(unvollstaendig, id);
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: String(unvollstaendig), gesamtbetrag: '200.00', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['100.00', '100.00'] });
  assert.equal(res.status, 400);
  assert.match(res.text, /Dieser Lieferant hat noch keine IBAN\. Bitte melde dich bei der Administration\./);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1);
  db.close();
});


// --- Manuelle IBAN-Kontrolle ohne QR-Code ---------------------------------------------------

function ibanTestAufbau({ zahlungsart = 'ueberweisung', qr = false } = {}) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorMitIban(db, { name: 'Muster AG', zahlungsart });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  if (qr) db.prepare("UPDATE jobs SET qr_iban = 'CH9300762011623852957', qr_erkannt_am = '2026-08-15T08:00:00.000Z' WHERE id = ?").run(id);
  const form = { kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '' };
  return { db, id, kreditorId, form, app: buildTestApp(db, createStubMailer()) };
}

test('GET /kontierung/:id ohne QR-Code zeigt den IBAN-Kasten, aber nie die hinterlegte IBAN-Endung', async () => {
  const { db, id, kreditorId, app } = ibanTestAufbau();
  db.prepare('UPDATE jobs SET kreditor_id = ? WHERE id = ?').run(kreditorId, id);
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /Kein QR-Code: IBAN bitte von Hand prüfen/);
  assert.match(res.text, /name="ibanEndung"/);
  assert.match(res.text, /Letzte 4 Zeichen der IBAN/);
  assert.doesNotMatch(res.text, /id="iban-manuell-kasten"[^>]*d-none/);
  assert.match(res.text, /data-iban-pflicht="1"/);
  assert.ok(!res.text.includes('2957'), 'die hinterlegte IBAN-Endung darf nicht in der Antwort stehen');
  db.close();
});

test('GET /kontierung/:id mit QR-Code rendert keinen IBAN-Kasten', async () => {
  const { db, id, app } = ibanTestAufbau({ qr: true });
  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /name="ibanEndung"/);
  db.close();
});

test('POST /kontierung/:id ohne ibanEndung wird mit Feldfehler abgewiesen und speichert nichts', async () => {
  const { db, id, form, app } = ibanTestAufbau();
  const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send(form);
  assert.equal(res.status, 400);
  assert.match(res.text, /Bitte gib die letzten 4 Zeichen der IBAN auf der Rechnung ein\./);
  assert.match(res.text, /id="ibanEndung-fehler"/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listFreigabenByJob(db, id).length, 0);
  db.close();
});

test('POST /kontierung/:id mit ungültiger ibanEndung (falsche Länge) wird ebenfalls abgewiesen', async () => {
  const { db, id, form, app } = ibanTestAufbau();
  const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send({ ...form, ibanEndung: '295' });
  assert.equal(res.status, 400);
  assert.equal(listFreigabenByJob(db, id).length, 0);
  db.close();
});

test('POST /kontierung/:id mit passender ibanEndung protokolliert iban_manuell_geprueft', async () => {
  const { db, id, form, app } = ibanTestAufbau();
  const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send({ ...form, ibanEndung: ' 2957' });
  assert.equal(res.status, 302);
  const eintrag = listFreigabenByJob(db, id).find((f) => f.rolle === 'iban_manuell_geprueft');
  assert.ok(eintrag);
  assert.equal(eintrag.kommentar, 'IBAN manuell geprüft: Übereinstimmung (Eingabe 2957)');
  assert.ok(buildAuditLog(db, id).some((e) => e.ereignis === 'IBAN von Hand geprüft'));
  db.close();
});

test('POST /kontierung/:id mit falscher ibanEndung zeigt das Popup; nach Bestätigung speichert es, Kommentar „keine Übereinstimmung“', async () => {
  const { db, id, form, app } = ibanTestAufbau();
  const senden = (body) => request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send(body);
  const erste = await senden({ ...form, ibanEndung: '0000', aktion: 'kontieren' });
  assert.equal(erste.status, 200);
  assert.match(erste.text, /id="auffaelligkeiten-modal"/);
  assert.match(erste.text, /IBAN nicht hinterlegt \(manuelle Prüfung\)/);
  assert.match(erste.text, /telefonisch beim Lieferanten/);
  assert.match(erste.text, /name="ibanEndung"[^>]*value="0000"/);
  assert.equal(listFreigabenByJob(db, id).length, 0);

  const res = await senden({ ...form, ibanEndung: '0000', aktion: 'kontieren', auffaelligkeitenHash: hashAusAntwort(erste.text) });
  assert.equal(res.status, 302);
  const eintrag = listFreigabenByJob(db, id).find((f) => f.rolle === 'iban_manuell_geprueft');
  assert.equal(eintrag.kommentar, 'IBAN manuell geprüft: keine Übereinstimmung (Eingabe 0000)');
  assert.ok(listFreigabenByJob(db, id).some((f) => f.rolle === 'auffaelligkeiten_bestaetigt'));
  db.close();
});

test('POST /kontierung/:id verlangt keine ibanEndung bei QR-Code, Lastschrift oder Gutschrift', async () => {
  for (const variante of ['qr', 'lastschrift', 'gutschrift']) {
    const { db, id, form, app } = ibanTestAufbau({ qr: variante === 'qr', zahlungsart: variante === 'lastschrift' ? 'lastschrift' : 'ueberweisung' });
    const body = variante === 'gutschrift' ? { ...form, typ: 'gutschrift' } : form;
    const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send(body);
    assert.equal(res.status, 302, variante);
    assert.ok(!listFreigabenByJob(db, id).some((f) => f.rolle === 'iban_manuell_geprueft'), variante);
    db.close();
  }
});

test('GET /kontierung/:id zeigt bei erneuter Kontierung die bestätigten Auffälligkeiten der letzten Kontierung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber', email: 'frei@example.org', gruppen: [], loggedInNow: true });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());
  const ohne = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.doesNotMatch(ohne.text, /bewusst bestätigt/);
  db.prepare('INSERT INTO kontierung_auffaelligkeiten (job_id, person_id, zeitpunkt, befunde_json, bemerkung) VALUES (?, ?, ?, ?, ?)')
    .run(id, '1', '2026-11-10T13:32:00.000Z', JSON.stringify([{ code: 'iban_neu', schwere: 'rot', titel: 'IBAN nicht hinterlegt', text: 'CH93' }]), null);
  const mit = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.match(mit.text, /1 Auffälligkeit, bewusst bestätigt/);
  assert.match(mit.text, /Bestätigt von <strong>Frei Geber<\/strong> am 10\.11\.2026, 14:32/);
  db.close();
});

test('POST /kontierung/:id: der Kasten mit bestätigten Auffälligkeiten bleibt nach einem Validierungsfehler sichtbar', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const { speichereBestaetigung } = await import('../../src/db/auffaelligkeitenRepo.js');
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');
  speichereBestaetigung(db, { jobId, personId: '1', befunde: [{ code: 'x', titel: 'Betrag ungewöhnlich', text: 'Mehr als üblich.' }], bemerkung: 'Telefonisch geprüft' });
  const app = buildTestApp(db, { async sendMail() {} });

  const res = await request(app)
    .post(`/kontierung/${jobId}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ aktion: 'kontieren', kontoId: '', absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '10.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' });

  assert.equal(res.status, 400);
  assert.match(res.text, /data-auffaelligkeiten-bestaetigt/);
  assert.match(res.text, /Telefonisch geprüft/);
  db.close();
});

// --- Abschluss-Review 2026-11-11 ---------------------------------------------------------
// Aufsplitten verlangt einen vollständigen Lieferanten aus dem Formular (der Normalfall aus dem
// Pool hat keinen am Beleg); geprüft wird gegen diesen Lieferanten.

test('Aufsplitten ohne Lieferant am Beleg: gewählter Lieferant mit fremder QR-IBAN → Prüf-Popup, nichts angelegt', async () => {
  const { db, id, mailer, form, senden, aufraeumen } = await splitPopupAufbau({ lieferantAmBeleg: false });
  assert.equal(getJobById(db, id).kreditor_id, null);
  const res = await senden(form);
  assert.equal(res.status, 200);
  assert.match(res.text, /id="auffaelligkeiten-modal"/);
  assert.match(res.text, /IBAN nicht hinterlegt/);
  assert.match(res.text, new RegExp(`<option value="${form.kreditorId}"[^>]*selected`), 'der gewählte Lieferant bleibt im Modal-Durchgang gewählt');
  assert.equal(listSplitKinder(db, id).length, 0);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(getJobById(db, id).kreditor_id, null);
  assert.equal(mailer.sent.length, 0);
  aufraeumen();
});

test('Aufsplitten ohne Lieferant am Beleg: mit Hash → Kinder mit kreditor_id, Bestätigung je Kind, eine Mail-Runde', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, kreditorId, form, senden, aufraeumen } = await splitPopupAufbau({ lieferantAmBeleg: false });
  const hash = hashAusAntwort((await senden(form)).text);
  const res = await senden({ ...form, auffaelligkeitenHash: hash, pruefBemerkung: 'telefonisch bestätigt' });
  assert.equal(res.status, 302);
  const eltern = getJobById(db, id);
  assert.equal(eltern.status, 'aufgesplittet');
  assert.equal(eltern.kreditor_id, kreditorId, 'der gewählte Lieferant wird am Elternjob gespeichert');
  assert.equal(eltern.lieferant, 'Muster AG');
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    assert.equal(kind.kreditor_id, kreditorId, `Kind #${kind.id} erbt den Lieferanten`);
    assert.equal(kind.lieferant, 'Muster AG');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kontierung_auffaelligkeiten WHERE job_id = ?').get(kind.id).n, 1);
    assert.equal(listFreigabenByJob(db, kind.id).filter((f) => f.rolle === 'auffaelligkeiten_bestaetigt').length, 1);
  }
  const warnungen = listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung');
  assert.deepEqual(warnungen.map((m) => m.empfaenger).sort(), ['p1@example.org', 'p3@example.org', 'revision@example.org'], 'eine Mail-Runde');
  aufraeumen();
});

test('Aufsplitten ohne gewählten Lieferanten → Feldfehler, nichts angelegt', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ lieferantAmBeleg: false, iban: 'CH4431999123000889012' });
  const { kreditorId: _weg, ...ohne } = form;
  for (const body of [ohne, { ...form, kreditorId: '' }, { ...form, kreditorId: '99999' }]) {
    const res = await senden(body);
    assert.equal(res.status, 400);
    assert.match(res.text, /Bitte einen gültigen Lieferanten aus der Liste auswählen\./);
    assert.match(res.text, /name="teilBetrag" value="120\.00"/);
  }
  assert.equal(listSplitKinder(db, id).length, 0);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  aufraeumen();
});

test('Aufsplitten mit unvollständigem Lieferanten (Überweisung ohne IBAN) → Fehler, nichts angelegt', async () => {
  const { createKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ lieferantAmBeleg: false });
  const unvollstaendig = createKreditor(db, { name: 'Ohne IBAN AG', kontoId: null, zahlungsart: 'ueberweisung' });
  const res = await senden({ ...form, kreditorId: String(unvollstaendig) });
  assert.equal(res.status, 400);
  assert.match(res.text, /Dieser Lieferant hat noch keine IBAN\. Bitte melde dich bei der Administration\./);
  assert.equal(listSplitKinder(db, id).length, 0);
  aufraeumen();
});

test('Aufsplitten mit deaktiviertem Lieferanten → Fehler, nichts angelegt', async () => {
  const { deactivateKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { db, id, kreditorId, form, senden, aufraeumen } = await splitPopupAufbau({ lieferantAmBeleg: false, iban: 'CH4431999123000889012' });
  deactivateKreditor(db, kreditorId);
  const res = await senden(form);
  assert.equal(res.status, 400);
  assert.match(res.text, /Bitte einen gültigen Lieferanten aus der Liste auswählen\./);
  assert.equal(listSplitKinder(db, id).length, 0);
  aufraeumen();
});

test('Kontierung mit deaktiviertem Lieferanten → Feldfehler, nichts gespeichert', async () => {
  const { deactivateKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { db, id, form, senden } = await popupAufbau();
  deactivateKreditor(db, Number(form.kreditorId));
  const res = await senden(form);
  assert.equal(res.status, 400);
  assert.match(res.text, /Bitte einen gültigen Lieferanten aus der Liste auswählen\./);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listFreigabenByJob(db, id).length, 0);
  db.close();
});

test('GET /kontierung/:id: der Assistent bietet nur wählbare Lieferanten an, vorgewählt ist der Lieferant am Beleg', async () => {
  const { createKreditor, deactivateKreditor } = await import('../../src/db/kreditorenRepo.js');
  const { app, id, db, kreditorId, aufraeumen } = await splitPopupAufbau();
  kreditorOhneIbanPflicht(db, { name: 'Andere AG' });
  const unvollstaendig = createKreditor(db, { name: 'Ohne IBAN AG', kontoId: null, zahlungsart: 'ueberweisung' });
  const inaktiv = kreditorOhneIbanPflicht(db, { name: 'Alte AG' });
  deactivateKreditor(db, inaktiv);

  const res = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  const form = splitFormular(res.text);
  assert.match(form, /<select[^>]*name="kreditorId"[^>]*required/);
  assert.match(form, new RegExp(`<option value="${kreditorId}"[^>]*selected`), 'vorgewählt: Lieferant am Beleg');
  assert.match(form, /Andere AG/);
  assert.doesNotMatch(form, /Ohne IBAN AG/);
  assert.doesNotMatch(form, /Alte AG/);
  assert.doesNotMatch(form, new RegExp(`value="${unvollstaendig}"`));
  aufraeumen();
});

// Ein Splitkind trägt den QR-Betrag der ganzen Rechnung: ihn mit dem Teilbetrag zu vergleichen,
// ergäbe bei jeder Kontierung eines Kindes einen falschen „Betrag weicht ab“.
test('Kontierung eines Splitkinds mit passender QR-IBAN: kein „Betrag weicht ab“, kein Popup', async () => {
  const { setQrDaten } = await import('../../src/db/jobsRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  const kreditorId = kreditorMitIban(db, { name: 'Muster AG', kontoId, iban: 'CH4431999123000889012' });
  const elternId = createJob(db, { eingangAm: '2026-08-22T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  setQrDaten(db, elternId, { qrIban: 'CH4431999123000889012', qrReferenz: null, qrBetrag: '200.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  updateKontierungMetadaten(db, elternId, { absender: 'Muster AG', betrag: '200.00', zahlungsziel: '2026-09-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId });
  db.prepare("UPDATE jobs SET status = 'aufgesplittet' WHERE id = ?").run(elternId);
  const kindId = createSplitJob(db, getJobById(db, elternId), { pdfPfad: '/tmp/a-kind.pdf', hinweisKontoId: kontoId, betrag: '80.00' });
  assert.equal(getJobById(db, kindId).qr_betrag, '200.00', 'Voraussetzung: das Kind trägt den QR-Betrag der ganzen Rechnung');
  claimJob(db, kindId, '1');
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).post(`/kontierung/${kindId}`).set('x-test-person-id', '1').type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '80.00', zahlungsziel: '2026-09-01', interessenskonflikt: 'nein', begruendung: '', aktion: 'kontieren' });
  assert.equal(res.status, 302, 'kein Popup');
  assert.equal(getJobById(db, kindId).status, 'freigabe2');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kontierung_auffaelligkeiten').get().n, 0);
  db.close();
});

// Ein unbestätigter Popup-Durchgang hinterlässt eine Spur (nur Befund-Codes, nie die Eingabe),
// damit das Popup nicht unbemerkt als Orakel für die letzten 4 IBAN-Zeichen dienen kann.
function angezeigtEreignisse(db) {
  return db.prepare("SELECT * FROM audit_ereignisse WHERE objekt = 'kontierung' AND aktion = 'auffaelligkeiten_angezeigt' ORDER BY id").all();
}

test('Popup-Durchgang ohne Bestätigung schreibt ein Audit-Ereignis mit den Befund-Codes, ohne IBAN-Eingabe', async () => {
  const { db, id, form, senden } = await popupAufbau();
  db.prepare("UPDATE jobs SET qr_iban = NULL WHERE id = ?").run(id);
  const res = await senden({ ...form, ibanEndung: '7777' });
  assert.equal(res.status, 200);
  assert.match(res.text, /id="auffaelligkeiten-modal"/);
  const ereignisse = angezeigtEreignisse(db);
  assert.equal(ereignisse.length, 1);
  assert.equal(ereignisse[0].objekt_id, String(id));
  assert.equal(ereignisse[0].person_id, '1');
  const nachher = JSON.parse(ereignisse[0].nachher);
  assert.ok(nachher.codes.includes('iban_manuell_fremd'));
  assert.doesNotMatch(ereignisse[0].nachher + (ereignisse[0].begruendung || '') + ereignisse[0].person_name, /7777|CH\d\d/);
  db.close();
});

test('Bestätigter Durchgang schreibt kein weiteres auffaelligkeiten_angezeigt-Ereignis', async () => {
  const { db, form, senden } = await popupAufbau();
  const hash = hashAusAntwort((await senden(form)).text);
  assert.equal(angezeigtEreignisse(db).length, 1);
  const res = await senden({ ...form, auffaelligkeitenHash: hash, pruefBemerkung: 'ok' });
  assert.equal(res.status, 302);
  assert.equal(angezeigtEreignisse(db).length, 1);
  db.close();
});

test('Aufsplitten: Popup-Durchgang ohne Bestätigung schreibt ebenfalls ein Audit-Ereignis', async () => {
  const { db, id, form, senden, aufraeumen } = await splitPopupAufbau({ lieferantAmBeleg: false });
  const res = await senden(form);
  assert.equal(res.status, 200);
  const ereignisse = angezeigtEreignisse(db);
  assert.equal(ereignisse.length, 1);
  assert.equal(ereignisse[0].objekt_id, String(id));
  assert.deepEqual(JSON.parse(ereignisse[0].nachher).codes, ['iban_fremd']);
  aufraeumen();
});

// Mail-Link nach dem Aufsplitten: aufs erste Kind, das die splittende Person selbst freigegeben
// hat (alle Empfänger können /freigabe2 öffnen); gibt es keins, auf den Pool.
test('Aufsplitten-Warnmail verlinkt das erste selbst freigegebene Kind, nicht ein fremdes Pool-Kind', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, kontoId, zweitesKontoId, form, senden, aufraeumen } = await splitPopupAufbau({ kontoFremd: true });
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const umgedreht = { ...form, teilKontoId: [String(zweitesKontoId), String(kontoId)] }; // erstes Kind: fremdes Konto
  const hash = hashAusAntwort((await senden(umgedreht)).text);
  const res = await senden({ ...umgedreht, auffaelligkeitenHash: hash });
  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id).sort((a, b) => a.id - b.id);
  assert.equal(kinder[0].status, 'unzugewiesen');
  assert.equal(kinder[1].status, 'freigabe2');
  const warnungen = listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung');
  assert.ok(warnungen.length > 0);
  assert.ok(warnungen.every((m) => m.text.includes(`https://portal.example.org/freigabe2/${kinder[1].id}`)));
  assert.ok(warnungen.every((m) => !m.text.includes(`/kontierung/${kinder[0].id}`)));
  aufraeumen();
});

test('Aufsplitten-Warnmail ohne selbst freigegebenes Kind verlinkt den Pool', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const { db, id, zweitesKontoId, form, senden, aufraeumen } = await splitPopupAufbau({ kontoFremd: true });
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const nurFremd = { ...form, teilKontoId: [String(zweitesKontoId), String(zweitesKontoId)] };
  const hash = hashAusAntwort((await senden(nurFremd)).text);
  const res = await senden({ ...nurFremd, auffaelligkeitenHash: hash });
  assert.equal(res.status, 302);
  assert.equal(listSplitKinder(db, id).length, 2);
  const warnungen = listMailLog(db).filter((m) => m.typ === 'auffaelligkeiten-warnung');
  assert.ok(warnungen.length > 0);
  assert.ok(warnungen.every((m) => m.text.includes('https://portal.example.org/pool')));
  aufraeumen();
});

// --- Buchungsart der Konten: Kontierung und Aufsplitten ---

function kontierungFormular(extra = {}) {
  return { absender: 'Muster AG', rechnungsnummer: 'R-1', betrag: '50.00', zahlungsziel: '2026-12-31', interessenskonflikt: 'nein', begruendung: '', ...extra };
}

function seedKontierbaren(db, buchungsart) {
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const kontoId = seedKontoAndPersonen(db);
  db.prepare('UPDATE konten SET buchungsart = ? WHERE id = ?').run(buchungsart, kontoId);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  return { kontoId, kreditorId, id };
}

test('Kontierung als Rechnung mit einem reinen Gutschrift-Konto wird serverseitig abgelehnt, Job unverändert', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedKontierbaren(db, 'gutschrift');
  const res = await request(buildTestApp(db, createStubMailer())).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung' }));
  assert.equal(res.status, 400);
  assert.match(res.text, /Dieses Konto kann nicht für Rechnungen verwendet werden/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('Kontierung als Gutschrift mit einem reinen Rechnungs-Konto wird abgelehnt', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedKontierbaren(db, 'rechnung');
  const res = await request(buildTestApp(db, createStubMailer())).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'gutschrift' }));
  assert.equal(res.status, 400);
  assert.match(res.text, /Dieses Konto kann nicht für Gutschriften verwendet werden/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('Kontierung: passende Buchungsart (rechnung für Rechnung, gutschrift für Gutschrift, beides für beide) wird angenommen', async () => {
  for (const [art, typ] of [['rechnung', 'rechnung'], ['gutschrift', 'gutschrift'], ['beides', 'rechnung'], ['beides', 'gutschrift']]) {
    const db = openDatabase(':memory:');
    const { kontoId, kreditorId, id } = seedKontierbaren(db, art);
    const res = await request(buildTestApp(db, createStubMailer())).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
      .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), typ }));
    assert.equal(res.status, 302, `${art} für ${typ}`);
    db.close();
  }
});

test('Kontierung mit einem deaktivierten Konto wird abgelehnt', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedKontierbaren(db, 'beides');
  deactivateKonto(db, kontoId);
  const res = await request(buildTestApp(db, createStubMailer())).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung' }));
  assert.equal(res.status, 400);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('M5: ein Beleg, der schon einem inzwischen deaktivierten Konto zugeordnet ist, lässt sich darauf nicht mehr kontieren', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedKontierbaren(db, 'beides');
  db.prepare('UPDATE jobs SET konto_id = ? WHERE id = ?').run(kontoId, id);
  deactivateKonto(db, kontoId);
  const app = buildTestApp(db, createStubMailer());

  const formular = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(formular.status, 200);
  assert.match(formular.text, /Konto «3000 Unterhalt» wurde deaktiviert/);
  assert.doesNotMatch(formular.text, new RegExp(`<option value="${kontoId}"[^>]*data-buchungsart`), 'das deaktivierte Konto steht nicht mehr in der Kontoauswahl');

  const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung' }));
  assert.equal(res.status, 400);
  assert.match(res.text, /Konto «3000 Unterhalt» wurde deaktiviert/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('Niedrig: Kontierung lehnt ein Zahlungsziel ab, das es nicht gibt (31.02.) oder das mehr als zehn Jahre entfernt liegt (9999)', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedKontierbaren(db, 'beides');
  const app = buildTestApp(db, createStubMailer());
  const senden = (zahlungsziel) => request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung', zahlungsziel }));
  for (const zahlungsziel of ['2026-02-31', '9999-12-31', '1900-01-01']) {
    const res = await senden(zahlungsziel);
    assert.equal(res.status, 400, zahlungsziel);
    assert.match(res.text, /Zahlungsziel/, zahlungsziel);
  }
  assert.match((await senden('9999-12-31')).text, /Bitte das Jahr prüfen/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('Niedrig: Kontierung lehnt einen Betrag von 0 und absurd hohe Beträge ab', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedKontierbaren(db, 'beides');
  const app = buildTestApp(db, createStubMailer());
  const senden = (betrag) => request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung', betrag }));
  assert.match((await senden('0.00')).text, /Der Betrag muss grösser als 0 sein/);
  assert.match((await senden('99999999999.99')).text, /Der Betrag ist zu hoch/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('Niedrig: Aufsplitten lehnt Teilbeträge von 0 ab', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const res = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: splitLieferant(db), gesamtbetrag: '100.00', teilKontoId: [String(kontoId), String(kontoId), String(kontoId)], teilBetrag: ['100.00', '0.00', '0'] });
  assert.equal(res.status, 400);
  assert.match(res.text, /Jeder Teilbetrag muss grösser als 0 sein/);
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id: jede Konto-Option trägt data-buchungsart', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, id } = seedKontierbaren(db, 'gutschrift');
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`<option value="${kontoId}"[^>]*data-buchungsart="gutschrift"`));
  assert.match(res.text, /kontierung-konto-filter\.js/);
  db.close();
});

test('Aufsplitten: Zeile mit nicht passendem Konto wird abgelehnt, nichts gespeichert; passender Typ geht durch', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  db.prepare("UPDATE konten SET buchungsart = 'gutschrift' WHERE id = ?").run(kontoId);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const senden = (typ) => request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: splitLieferant(db), gesamtbetrag: '100.00', typ, teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '40.00'] });

  const abgelehnt = await senden('rechnung');
  assert.equal(abgelehnt.status, 400);
  assert.match(abgelehnt.text, /nicht für Rechnungen verwendet werden/);
  assert.equal(listSplitKinder(db, id).length, 0);

  const ok = await senden('gutschrift');
  assert.equal(ok.status, 302);
  assert.equal(listSplitKinder(db, id).length, 2);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /kontierung/:id: Konto-Optionen des Assistenten tragen data-buchungsart und der Filter-Skript ist eingebunden', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  db.prepare("UPDATE konten SET buchungsart = 'rechnung' WHERE id = ?").run(kontoId);
  const res = await request(buildTestAppMitDateien(db, createStubMailer(), jobsDir)).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.match(splitFormular(res.text), new RegExp(`<option value="${kontoId}"[^>]*data-buchungsart="rechnung"`));
  assert.match(res.text, /kontierung-konto-filter\.js/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /kontierung/lieferanten: Standard-Konto mit reiner Gutschrift-Buchungsart wird abgelehnt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  db.prepare("UPDATE konten SET buchungsart = 'gutschrift' WHERE id = ?").run(kontoId);
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const app = buildTestApp(db, createStubMailer());
  const res = await request(app).post('/kontierung/lieferanten').set('x-test-person-id', '1').type('form')
    .send({ name: 'Neue AG', zahlungsart: 'kreditkarte', kontoId: String(kontoId) });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Standard-Konto muss Rechnungen erlauben/);
  db.close();
});

test('GET /kontierung/:id: die Typ-Auswahl (Rechnung/Gutschrift) steht vor der Konto-Auswahl', async () => {
  const db = openDatabase(':memory:');
  const { id } = seedKontierbaren(db, 'beides');
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  const typ = res.text.indexOf('name="typ" id="typRechnung"');
  const konto = res.text.indexOf('id="kontoId"');
  assert.ok(typ > -1 && konto > -1);
  assert.ok(typ < konto, 'Typ-Radio muss im HTML vor dem Konto-Feld stehen');
  assert.match(res.text.slice(Math.max(0, typ - 400), typ), /Art des Belegs/);
  db.close();
});

test('GET /kontierung/:id: die Typ-Auswahl liegt ausserhalb der kontierung-block-Container (bei Rapport werden diese ausgeblendet)', async () => {
  const db = openDatabase(':memory:');
  const { id } = seedKontierbaren(db, 'beides');
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  const typ = res.text.indexOf('name="typ" id="typRechnung"');
  const ersterBlock = res.text.indexOf('class="kontierung-block"');
  assert.ok(typ < ersterBlock, 'Typ-Radio steht vor dem ersten kontierung-block');
  db.close();
});

test('POST /kontierung/:id lehnt einen Bildbeleg über 40 Megapixel verständlich ab (400, kein 500), PDF bleibt unverändert', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'beleg-test-'));
  const kontoId = seedKontoAndPersonen(db);
  const pdfPfad = join(jobsDir, 'original.pdf');
  const originalBytes = await buildPdfFixture(['Kreditkartenabrechnung']);
  writeFileSync(pdfPfad, originalBytes);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad });
  claimJob(db, id, '1');
  const app = buildTestApp(db, createStubMailer());

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .field('kontoId', String(kontoId))
    .field('interessenskonflikt', 'nein')
    .field('begruendung', '')
    .attach('beleg', buildPngHeaderOnly(14000, 14000), { filename: 'gross.png', contentType: 'image/png' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Das Bild ist zu gross/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.deepEqual(readFileSync(pdfPfad), originalBytes);
  rmSync(jobsDir, { recursive: true, force: true });
  db.close();
});

test('POST /kontierung/:id/aufsplitten lehnt einen Bildbeleg über 40 Megapixel verständlich ab (400, kein 500), Elternvorgang bleibt zugewiesen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app)
    .post(`/kontierung/${id}/aufsplitten`)
    .set('x-test-person-id', '1')
    .field('kreditorId', String(splitLieferant(db)))
    .field('gesamtbetrag', '200.00')
    .field('teilKontoId', String(kontoId)).field('teilBetrag', '120.00')
    .field('teilKontoId', String(kontoId)).field('teilBetrag', '80.00')
    .attach('teilBeleg_0', buildPngHeaderOnly(14000, 14000), { filename: 'gross.png', contentType: 'image/png' });

  assert.equal(res.status, 400);
  assert.match(res.text, /Das Bild ist zu gross/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  rmSync(jobsDir, { recursive: true, force: true });
  db.close();
});

// S4: Auch die Schnellanlage eines Lieferanten mit Erst-IBAN in der Kontierung meldet die neue IBAN (wie POST /admin/kreditoren).
test('POST /kontierung/lieferanten: Lieferant mit IBAN löst die Meldung «IBAN geändert» an Admin aus; ohne IBAN keine Meldung', async () => {
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoId = seedKontoAndPersonen(db);
  upsertPerson(db, { id: '9', vorname: 'Super', nachname: 'Admin', email: 'sa@example.org', gruppen: ['20'], loggedInNow: true });
  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const app = buildTestApp(db, createStubMailer());
  const post = (body) => request(app).post('/kontierung/lieferanten').set('x-test-person-id', '1').type('form').send(body);
  assert.equal((await post({ name: 'Abo AG', zahlungsart: 'lastschrift' })).status, 201);
  assert.equal(listMailLog(db).filter((m) => m.typ === 'iban-aenderung').length, 0, 'ohne IBAN keine Meldung');
  assert.equal((await post({ name: 'Neue Firma AG', zahlungsart: 'ueberweisung', iban: 'CH93 0076 2011 6238 5295 7', kontoId: String(kontoId) })).status, 201);
  const meldungen = listMailLog(db).filter((m) => m.typ === 'iban-aenderung');
  assert.ok(meldungen.some((m) => m.empfaenger === 'sa@example.org'), 'Admin wird informiert');
  db.close();
});

// --- KI-Werte aus dem n8n-Upload müssen in der Kontierung bestätigt werden ---

function seedMitKiWerten(db) {
  const { kontoId, kreditorId, id } = seedKontierbaren(db, 'beides');
  db.prepare("UPDATE jobs SET rechnungsnummer = 'KI-77', zahlungsziel = '2026-12-31', betrag_vorschlag = '50.00' WHERE id = ?").run(id);
  return { kontoId, kreditorId, id };
}

test('Kontierung: unbestätigte KI-Werte werden abgelehnt, Job bleibt unverändert', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedMitKiWerten(db);
  const res = await request(buildTestApp(db, createStubMailer())).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ aktion: 'kontieren', kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung', rechnungsnummer: 'KI-77', zahlungsziel: '2026-12-31', betrag: '50.00', bestaetigt_betrag: '1' }));
  assert.equal(res.status, 400);
  assert.match(res.text, /Rechnungsnummer wurde automatisch erkannt/);
  assert.match(res.text, /Zahlungsziel wurde automatisch erkannt/);
  assert.doesNotMatch(res.text, /Betrag wurde automatisch erkannt/);
  // Der gesetzte Haken bleibt beim erneuten Anzeigen erhalten.
  assert.match(res.text, /id="bestaetigt-betrag"[^>]*checked/);
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  db.close();
});

test('Kontierung: bestätigte oder selbst geänderte KI-Werte werden gespeichert', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedMitKiWerten(db);
  const res = await request(buildTestApp(db, createStubMailer())).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ aktion: 'kontieren', kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung', rechnungsnummer: 'KI-77-korrigiert', zahlungsziel: '2026-12-31', betrag: '50.00', bestaetigt_zahlungsziel: '1', bestaetigt_betrag: '1' }));
  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.rechnungsnummer, 'KI-77-korrigiert');
  assert.equal(job.betrag, '50.00');
  db.close();
});

test('Kontierungsformular: KI-Felder rot mit Bestätigungs-Haken, normale Felder ohne', async () => {
  const db = openDatabase(':memory:');
  const { id } = seedMitKiWerten(db);
  setQrDaten(db, id, { qrIban: 'CH4431999123000889012', qrBetrag: '50.00' });
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, /class="[^"]*feld-erkannt[^"]*" id="rechnungsnummer"/);
  assert.match(res.text, /id="bestaetigt-rechnungsnummer"/);
  assert.match(res.text, /id="bestaetigt-zahlungsziel"/);
  // Betrag kommt aus dem QR-Code: verlässlich, kein Haken nötig.
  assert.doesNotMatch(res.text, /id="bestaetigt-betrag"/);
  db.close();
});

function seedSplitMitKiWerten(db, jobsDir) {
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '100.00' });
  // Noch nicht kontiert, Werte nur aus dem n8n-Upload.
  db.prepare("UPDATE jobs SET betrag = NULL, rechnungsnummer = 'KI-88', zahlungsziel = '2026-12-31', betrag_vorschlag = '100.00' WHERE id = ?").run(id);
  return { id, kontoId };
}

test('Aufsplitten: KI-Werte müssen bestätigt werden, bevor die Teile sie übernehmen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedSplitMitKiWerten(db, jobsDir);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const basis = { kreditorId: splitLieferant(db), gesamtbetrag: '100.00', typ: 'rechnung', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '40.00'], rechnungsnummer: 'KI-88', zahlungsziel: '2026-12-31' };
  const senden = (extra) => request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form').send({ ...basis, ...extra });

  const formular = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.match(formular.text, /id="split-bestaetigt-rechnungsnummer"/);
  assert.match(formular.text, /id="split-bestaetigt-zahlungsziel"/);
  assert.match(formular.text, /id="split-bestaetigt-betrag"/);

  const abgelehnt = await senden({});
  assert.equal(abgelehnt.status, 400);
  assert.match(abgelehnt.text, /Rechnungsnummer wurde automatisch erkannt/);
  assert.equal(listSplitKinder(db, id).length, 0);

  const ok = await senden({ rechnungsnummer: 'KI-88-korr', bestaetigt_zahlungsziel: '1', bestaetigt_betrag: '1' });
  assert.equal(ok.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  assert.ok(kinder.every((k) => k.rechnungsnummer === 'KI-88-korr' && k.zahlungsziel === '2026-12-31'));
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('Kontierung: offene KI-Bestätigungen stehen als ruhiges Banner unter «Quelle», nicht in der roten Fehlerliste', async () => {
  const db = openDatabase(':memory:');
  const { kontoId, kreditorId, id } = seedMitKiWerten(db);
  const res = await request(buildTestApp(db, createStubMailer())).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ aktion: 'kontieren', kontoId: String(kontoId), kreditorId: String(kreditorId), typ: 'rechnung', rechnungsnummer: 'KI-77', zahlungsziel: '2026-12-31', betrag: '50.00', bestaetigt_betrag: '1' }));
  assert.equal(res.status, 400);
  const quelle = res.text.indexOf('Quelle:');
  const banner = res.text.indexOf('data-ki-banner');
  const splitview = res.text.indexOf('id="beleg-umschalter-formular"');
  assert.ok(quelle > 0 && banner > quelle && banner < splitview, 'Banner zwischen «Quelle» und der geteilten Ansicht');
  const bannerHtml = res.text.slice(banner, res.text.indexOf('</div>', banner));
  assert.match(bannerHtml, /<a href="#rechnungsnummer"[^>]*>Rechnungsnummer wurde automatisch erkannt/);
  assert.match(bannerHtml, /<a href="#zahlungsziel"/);
  assert.doesNotMatch(bannerHtml, /<strong>|alert-link|alert-danger/);
  // Nicht zusätzlich in der roten Liste «Bitte korrigieren».
  assert.doesNotMatch(res.text, /Bitte korrigieren:/);
  db.close();
});

test('Aufsplitten: offene KI-Bestätigungen als ruhiges Banner über dem Assistenten, nicht in der roten Fehlerliste', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedSplitMitKiWerten(db, jobsDir);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const res = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: splitLieferant(db), gesamtbetrag: '100.00', typ: 'rechnung', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['60.00', '40.00'], rechnungsnummer: 'KI-88', zahlungsziel: '2026-12-31' });
  assert.equal(res.status, 400);
  const bereich = res.text.indexOf('id="aufsplitten-bereich"');
  const banner = res.text.indexOf('data-ki-banner');
  assert.ok(banner > bereich && banner < res.text.indexOf('<form id="aufsplitten-form"'));
  assert.equal(res.text.split('data-ki-banner').length - 1, 1);
  const bannerHtml = res.text.slice(banner, res.text.indexOf('</div>', banner));
  assert.match(bannerHtml, /<a href="#split-rechnungsnummer"/);
  assert.match(bannerHtml, /<a href="#split-zahlungsziel"/);
  assert.match(bannerHtml, /<a href="#gesamtbetrag"/);
  assert.doesNotMatch(res.text, /alert-danger[\s\S]{0,200}automatisch erkannt/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('Kontierungsformular: Platz für die Pflichtfeld-Prüfung im Browser unter «Quelle», Skript eingebunden', async () => {
  const db = openDatabase(':memory:');
  const { id } = seedMitKiWerten(db);
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  const quelle = res.text.indexOf('Quelle:');
  const banner = res.text.indexOf('data-pflicht-banner');
  assert.ok(quelle > 0 && banner > quelle && banner < res.text.indexOf('id="beleg-umschalter-formular"'));
  assert.match(res.text, /<form id="kontierung-form"[^>]*data-pflicht-pruefung/);
  assert.match(res.text, /value="kontieren"[^>]*data-pflicht-pruefen|data-pflicht-pruefen[^>]*value="kontieren"/);
  assert.match(res.text, /kontierung-pflicht\.js/);
  // Je Formular ein eigenes Banner (public/js/kontierung-pflicht.js).
  assert.match(res.text, /data-pflicht-banner="kontierung-form"/);
  assert.match(res.text, /data-pflicht-banner="aufsplitten-form"/);
  assert.match(res.text, /<form id="aufsplitten-form"[^>]*data-pflicht-pruefung/);
  db.close();
});

// Schlussprüfung 1.4.13: die Mail an die Admin-Gruppe darf bei der Vier-Augen-Umleitung keinen Interessenskonflikt behaupten.
test('POST /kontierung/:id: Admin-Mail nach Vier-Augen-Umleitung nennt das Vier-Augen-Prinzip, keinen Interessenskonflikt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3100', bezeichnung: 'Eng', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '1', stellvertreter2Id: '1' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: null });
  const id = createJob(db, { eingangAm: '2026-11-27T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);

  const res = await request(app)
    .post(`/kontierung/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ kontoId: String(kontoId), kreditorId: String(kreditorId), absender: 'Muster AG', rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-12-01', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).freigabe2_eskaliert_an_admin, 1);
  const mail = mailer.sent.find((m) => m.to === 'admin@example.org');
  assert.ok(mail, 'die Admin-Gruppe wird benachrichtigt');
  assert.match(mail.text, /bereits Freigabe 1 erteilt hat \(Vier-Augen-Prinzip\) und keine Stellvertretung übernehmen kann/);
  assert.doesNotMatch(mail.text, /Interessenskonflikt/);
  db.close();
});

// --- Prüfbericht 2026-12-05, H3: Aufsplitten verlangt Rechnungsnummer und Zahlungsziel wie die Kontierung ---

function seedSplitOhneRechnungsangaben(db, jobsDir) {
  const seed = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  db.prepare('UPDATE jobs SET rechnungsnummer = NULL, zahlungsziel = NULL WHERE id = ?').run(seed.id);
  return seed;
}
const splitBasis = (db, kontoId) => ({ kreditorId: splitLieferant(db), gesamtbetrag: '200.00', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['120.00', '80.00'] });

test('H3: Aufsplitten ohne Rechnungsnummer und Zahlungsziel wird abgelehnt (Schritt 1), nichts wird aufgesplittet', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-h3-'));
  const { id, kontoId } = seedSplitOhneRechnungsangaben(db, jobsDir);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  for (const felder of [{}, { rechnungsnummer: '', zahlungsziel: '' }, { rechnungsnummer: '   ', zahlungsziel: '' }]) {
    const res = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form').send({ ...splitBasis(db, kontoId), ...felder });
    assert.equal(res.status, 400, JSON.stringify(felder));
    assert.match(res.text, /Bitte eine Rechnungsnummer angeben\./);
    assert.match(res.text, /Bitte ein Zahlungsziel angeben\./);
    assert.equal(startSchritt(res.text), '1');
  }
  assert.equal(getJobById(db, id).status, 'zugewiesen');
  assert.equal(listSplitKinder(db, id).length, 0);
  db.close();
});

test('H3: Im Assistenten erfasste Rechnungsnummer und Zahlungsziel gehen an alle Teile, auch ohne KI-Werte', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-h3-'));
  const { id, kontoId } = seedSplitOhneRechnungsangaben(db, jobsDir);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const res = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ ...splitBasis(db, kontoId), rechnungsnummer: 'RE-2026-77', zahlungsziel: '2026-12-31' });
  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const kind of kinder) {
    assert.equal(kind.rechnungsnummer, 'RE-2026-77');
    assert.equal(kind.zahlungsziel, '2026-12-31');
  }
  assert.equal(getJobById(db, id).rechnungsnummer, 'RE-2026-77');
  db.close();
});

test('H3: Eine Gutschrift lässt sich ohne Zahlungsziel aufsplitten, aber nicht ohne Rechnungsnummer', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-h3-'));
  const { id, kontoId } = seedSplitOhneRechnungsangaben(db, jobsDir);
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);

  const ohneNummer = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form').send({ ...splitBasis(db, kontoId), typ: 'gutschrift' });
  assert.equal(ohneNummer.status, 400);
  assert.match(ohneNummer.text, /Bitte eine Rechnungsnummer angeben\./);
  assert.doesNotMatch(ohneNummer.text, /Bitte ein Zahlungsziel angeben\./);
  const mitNummer = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form').send({ ...splitBasis(db, kontoId), typ: 'gutschrift', rechnungsnummer: 'GS-1' });
  assert.equal(mitNummer.status, 302);
  db.close();
});

test('H3: Der Aufsplitten-Assistent zeigt Rechnungsnummer und Zahlungsziel auch ohne KI-Werte', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-h3-'));
  const { id } = seedSplitOhneRechnungsangaben(db, jobsDir);
  const res = await request(buildTestAppMitDateien(db, createStubMailer(), jobsDir)).get(`/kontierung/${id}?aufsplitten=1`).set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  const formular = splitFormular(res.text);
  assert.match(formular, /id="split-rechnungsnummer"[^>]*name="rechnungsnummer"/);
  assert.match(formular, /id="split-zahlungsziel"[^>]*name="zahlungsziel"/);
  db.close();
});

// --- Prüfbericht 2026-12-05, H2: Lieferant und Typ eines Teilbelegs gelten für die ganze Rechnung ---

async function seedUeberarbeitbarenTeilbeleg(db, jobsDir, app) {
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const kreditorId = splitLieferant(db);
  const split = await request(app).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId, gesamtbetrag: '200.00', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['120.00', '80.00'] });
  assert.equal(split.status, 302);
  const teil = listSplitKinder(db, id).find((k) => k.betrag === '120.00');
  // In Freigabe 2 abgelehnt und zur Überarbeitung wieder geöffnet.
  assert.ok(ablehnenJob(db, teil.id, { abgelehntVon: '3', grund: 'bitte prüfen' }));
  assert.ok(wiederOeffnenJob(db, teil.id, '1'));
  return { teilId: teil.id, kontoId, kreditorId };
}

test('H2: Ein Teilbeleg lässt sich nicht mit einem anderen Lieferanten neu kontieren', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-h2-'));
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const { teilId, kontoId, kreditorId } = await seedUeberarbeitbarenTeilbeleg(db, jobsDir, app);
  const anderer = kreditorOhneIbanPflicht(db, { name: 'Andere GmbH' });

  const res = await request(app).post(`/kontierung/${teilId}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(anderer), betrag: '120.00', rechnungsnummer: 'RE-1' }));
  assert.equal(res.status, 400);
  assert.match(res.text, /Teil einer aufgesplitteten Rechnung[^<]*Lieferant/);
  assert.equal(getJobById(db, teilId).status, 'zugewiesen');
  assert.equal(String(getJobById(db, teilId).kreditor_id), String(kreditorId));
  db.close();
});

test('H2: Ein Teilbeleg lässt sich nicht als Gutschrift neu kontieren, wenn die Rechnung eine Rechnung ist', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-h2-'));
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const { teilId, kontoId, kreditorId } = await seedUeberarbeitbarenTeilbeleg(db, jobsDir, app);

  const res = await request(app).post(`/kontierung/${teilId}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), betrag: '120.00', rechnungsnummer: 'RE-1', typ: 'gutschrift' }));
  assert.equal(res.status, 400);
  assert.match(res.text, /Teil einer aufgesplitteten Rechnung[^<]*Typ/);
  assert.equal(getJobById(db, teilId).typ, 'rechnung');
  db.close();
});

test('H2: Ein Teilbeleg mit unverändertem Lieferanten und Typ lässt sich neu kontieren', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-h2-'));
  const app = buildTestAppMitDateien(db, createStubMailer(), jobsDir);
  const { teilId, kontoId, kreditorId } = await seedUeberarbeitbarenTeilbeleg(db, jobsDir, app);

  const res = await request(app).post(`/kontierung/${teilId}`).set('x-test-person-id', '1').type('form')
    .send(kontierungFormular({ kontoId: String(kontoId), kreditorId: String(kreditorId), betrag: '120.00', rechnungsnummer: 'RE-1' }));
  assert.equal(res.status, 302);
  assert.equal(getJobById(db, teilId).status, 'freigabe2');
  db.close();
});

// --- Prüfbericht 2026-12-05, M1: keine Mail mit einem Link, den die Person nicht öffnen kann ---

test('M1: «Zurück in den Pool» mit Hinweis-Konto mailt Freigeber 1 nur, wenn er den Pool sehen kann (Buchhaltung)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const kontoMitBuchhaltung = seedKontoAndPersonen(db);
  upsertPerson(db, { id: '5', vorname: 'Person5', nachname: 'Muster', email: 'p5@example.org', gruppen: ['10'], loggedInNow: true });
  for (const id of ['6', '7', '8', '9']) upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: true });
  const kontoOhneBuchhaltung = createKonto(db, { kontonummer: '4000', bezeichnung: 'Jugend', freigeber1Id: '6', stellvertreter1Id: '7', freigeber2Id: '8', stellvertreter2Id: '9' });
  const mailer = createStubMailer();
  const app = buildTestApp(db, mailer);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });

  claimJob(db, id, '5');
  const ohne = await request(app).post(`/kontierung/${id}/zurueck-in-pool`).set('x-test-person-id', '5').type('form').send({ hinweisKontoId: String(kontoOhneBuchhaltung) });
  assert.equal(ohne.status, 302);
  assert.equal(getJobById(db, id).hinweis_konto_id, kontoOhneBuchhaltung, 'der Hinweis bleibt am Beleg');
  assert.deepEqual(mailer.sent.map((m) => m.to), [], 'Person 6 sieht den Pool nicht und bekommt keinen Link dorthin');

  claimJob(db, id, '5');
  const mit = await request(app).post(`/kontierung/${id}/zurueck-in-pool`).set('x-test-person-id', '5').type('form').send({ hinweisKontoId: String(kontoMitBuchhaltung) });
  assert.equal(mit.status, 302);
  assert.deepEqual(mailer.sent.map((m) => m.to), ['p1@example.org']);
  db.close();
});

test('Gestaltung: the Kontierung heading names the step and the Beleg number; the file name is a secondary line with a short explanation', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'upload.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(res.text)[1];
  assert.match(h1, /^\s*Kontierung\s*<span class="beleg-nr"/);
  assert.doesNotMatch(h1, /upload\.pdf/);
  assert.match(res.text, /Quelle: Scanner · Datei: upload\.pdf/);
  assert.match(res.text, /Kontieren heisst: dem Beleg Konto, Lieferant und Betrag zuordnen\./);
  db.close();
});

test('Gestaltung: the search fields for Konto and Lieferant take over the label of their select', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'upload.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const res = await request(buildTestApp(db, createStubMailer())).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.match(res.text, /input\.setAttribute\('aria-label', beschriftung\.textContent\.trim\(\)\)/);
  db.close();
});

// ---------- Fremdwährungen (docs/waehrungen.md) ----------

test('Währungsauswahl: ohne aktive Fremdwährung kein Feld; mit EUR steht sie zur Wahl, QR-EUR ist vorgewählt', async () => {
  const { setzeWaehrung } = await import('../../src/db/waehrungenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: null, qrReferenz: null, qrBetrag: '50.00', qrWaehrung: 'EUR', qrCreditorName: 'X' });
  const app = buildTestApp(db, createStubMailer());
  const ohne = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.doesNotMatch(ohne.text, /name="waehrung"/);
  setzeWaehrung(db, { code: 'EUR', kurs: 0.93, aktiv: true });
  const mit = await request(app).get(`/kontierung/${id}`).set('x-test-person-id', '1');
  assert.match(mit.text, /<select[^>]*name="waehrung"/);
  assert.match(mit.text, /<option value="EUR" selected>EUR<\/option>/);
  assert.match(mit.text, /<option value="CHF">CHF<\/option>/);
  db.close();
});

test('POST /kontierung/:id in EUR: speichert Währung und eingefrorenen Kurs; spätere Kursänderung ändert den Beleg nicht', async () => {
  const { setzeWaehrung } = await import('../../src/db/waehrungenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setzeWaehrung(db, { code: 'EUR', kurs: 0.93, aktiv: true });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const id = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, { async sendMail() {} });
  const body = { aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '', waehrung: 'EUR' };
  const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send(body);
  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.waehrung, 'EUR');
  assert.equal(job.kurs_zu_chf, 0.93);
  assert.equal(job.betrag, '100.00');
  setzeWaehrung(db, { code: 'EUR', kurs: 0.8, aktiv: true });
  assert.equal(getJobById(db, id).kurs_zu_chf, 0.93);
  db.close();
});

test('POST /kontierung/:id: unbekannte oder inaktive Währung wird abgelehnt, nichts gespeichert; CHF bleibt NULL', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const id = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  const app = buildTestApp(db, { async sendMail() {} });
  const body = { aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '' };
  for (const waehrung of ['EUR', 'XYZ', "'; DROP"]) {
    const res = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send({ ...body, waehrung });
    assert.equal(res.status, 400, waehrung);
    assert.equal(getJobById(db, id).betrag, null);
  }
  const ok = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send({ ...body, waehrung: 'CHF' });
  assert.equal(ok.status, 302);
  assert.equal(getJobById(db, id).waehrung, null);
  db.close();
});

test('POST /kontierung/:id: QR-Währung CHF, kontiert in EUR → Prüf-Popup «Währung weicht vom QR-Code ab», erst nach Bestätigung gespeichert', async () => {
  const { setzeWaehrung } = await import('../../src/db/waehrungenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedKontoAndPersonen(db);
  setzeWaehrung(db, { code: 'EUR', kurs: 0.93, aktiv: true });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId: 1 });
  const id = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '1');
  setQrDaten(db, id, { qrIban: null, qrReferenz: null, qrBetrag: '100.00', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestApp(db, { async sendMail() {} });
  const body = { aktion: 'kontieren', kontoId: '1', absender: 'Muster AG', kreditorId: String(kreditorId), rechnungsnummer: 'RE-1', betrag: '100.00', zahlungsziel: '2026-10-01', typ: 'rechnung', interessenskonflikt: '', waehrung: 'EUR' };
  const popup = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send(body);
  assert.equal(popup.status, 200);
  assert.match(popup.text, /Währung weicht vom QR-Code ab/);
  assert.equal(getJobById(db, id).betrag, null);
  const hash = popup.text.match(/name="auffaelligkeitenHash"[^>]*value="([0-9a-f]{64})"/)[1];
  const ok = await request(app).post(`/kontierung/${id}`).set('x-test-person-id', '1').type('form').send({ ...body, auffaelligkeitenHash: hash });
  assert.equal(ok.status, 302);
  assert.equal(getJobById(db, id).waehrung, 'EUR');
  db.close();
});

test('POST /kontierung/:id/aufsplitten in EUR: Teilbelege erben Währung und Kurs', async () => {
  const { setzeWaehrung } = await import('../../src/db/waehrungenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setzeWaehrung(db, { code: 'EUR', kurs: 0.93, aktiv: true });
  const jobsDir = mkdtempSync(join(tmpdir(), 'split-test-'));
  const { id, kontoId } = seedJobMitDateien(db, jobsDir, { betrag: '200.00' });
  const res = await request(buildTestAppMitDateien(db, createStubMailer(), jobsDir)).post(`/kontierung/${id}/aufsplitten`).set('x-test-person-id', '1').type('form')
    .send({ kreditorId: splitLieferant(db), waehrung: 'EUR', gesamtbetrag: '200.00', rechnungsnummer: 'RE-1', zahlungsziel: '2026-09-01', teilKontoId: [String(kontoId), String(kontoId)], teilBetrag: ['120.00', '80.00'] });
  assert.equal(res.status, 302);
  const kinder = listSplitKinder(db, id);
  assert.equal(kinder.length, 2);
  for (const k of kinder) {
    assert.equal(k.waehrung, 'EUR');
    assert.equal(k.kurs_zu_chf, 0.93);
  }
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});
