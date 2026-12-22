import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, getPersonById, setFerienmodus } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { setQrDaten, updateKontierungMetadaten } from '../../src/db/jobsRepo.js';
import { createKreditor } from '../../src/db/kreditorenRepo.js';
import { createKreditorIban } from '../../src/db/kreditorIbanRepo.js';
import { createJob, setKontierung, getJobById, eskalierenFreigabe2, abschliessenFreigabe1, ablehnenJob, createSplitJob, createSpesenPosition, listAbholbereitJobs } from '../../src/db/jobsRepo.js';
import { createSpesenabrechnung } from '../../src/db/spesenabrechnungenRepo.js';
import { createFreigabe, listFreigabenByJob } from '../../src/db/freigabenRepo.js';
import { buildAuditLog } from '../../src/services/auditLog.js';
import { loadCurrentPerson, requireLogin } from '../../src/middleware/roles.js';
import { loadNavFlags } from '../../src/middleware/nav.js';
import { createFreigabe2Router } from '../../src/routes/freigabe2.js';
import { buildPdfFixture } from '../helpers/pdfFixture.js';
import * as mupdf from 'mupdf';
import { createApp } from '../../src/app.js';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';
import { setConfigValue, seedDefaults } from '../../src/db/adminConfigRepo.js';
import { setupMockTsa, signedTsaResponse } from '../helpers/mockTsa.js';
import { fetchCsrfToken } from '../helpers/csrf.js';
import { createChainedTsa } from '../helpers/chainedTsa.js';
import { ladeTsaNachweis } from '../../src/services/tsaNachweis.js';
import { listMailLog, listMailAnhaenge } from '../../src/db/mailLogRepo.js';
import { spesenPosition } from '../helpers/spesenVersand.js';
import { warteBis } from '../helpers/warteBis.js';

function createStubMailer() {
  const sent = [];
  return { sent, async sendMail(mail) { sent.push(mail); } };
}

// Full-app helpers (matching kontierung.test.js conventions) — used by the SYNC-8 test below,
// which needs the real /auth login flow so a Portal-Admin (verified via group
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

function buildTestApp(db, { withErrorHandler = false, mailer, churchtoolsConfig, trustConfig = { tsaTrustRequired: false } } = {}) {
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
  // churchtoolsConfig lets a test opt into the fields the Spesen Zahlungsdaten lookup needs
  // (baseUrl, syncServiceToken, customFieldIban, customFieldKontoinhaber) without dragging every
  // other test in this file through the full createApp()+OAuth-login dance just to set them.
  const config = {
    tsaTrustRequired: true,
    ...trustConfig,
    churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', ...churchtoolsConfig },
    downloadSigningSecret: 'test-secret',
    publicBaseUrl: 'https://portal.example.org',
  };
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/freigabe2', requireLogin(), createFreigabe2Router({ db, config, mailer }));
  if (withErrorHandler) {
    // Mirrors src/app.js's generic error middleware: anything reaching next(err) gets a
    // German 500 page instead of crashing the process.
    app.use((err, req, res, next) => {
      res.status(500).render('error', { message: 'Es ist ein unerwarteter Fehler aufgetreten. Bitte versuche es später erneut.' });
    });
  }
  return app;
}

async function seedFreigabe2Job(db, { pdfPfad }) {
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad });
  setKontierung(db, id, kontoId);
  createFreigabe(db, { jobId: id, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-15T08:30:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  // zugewiesen_an mirrors what claimJob + Kontierung leave behind in the real flow (the owner
  // who submitted Kontierung stays the job's owner through Freigabe 2, per kontierung.js /
  // ablehnung.js's own reliance on this field) — Task 5's Ablehnungs-Benachrichtigung needs it.
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '1' WHERE id = ?").run(id);
  return { id, kontoId };
}

for (const scenario of ['missing-iban', 'invalid-iban', 'missing-owner', 'unchecked', 'forged-review', 'changed-owner', 'changed-amount', 'reject', 'escalate']) {
  test(`Spesen payment gate: ${scenario}`, async (t) => {
    const db = openDatabase(':memory:');
    seedDefaults(db);
    const dir = mkdtempSync(join(tmpdir(), 'payment-gate-'));
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const pdfPfad = join(dir, 'receipt.pdf');
    const original = await buildPdfFixture(['Receipt']);
    writeFileSync(pdfPfad, original);
    const { id } = await seedFreigabe2Job(db, { pdfPfad });
    upsertPerson(db, { id: '5', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
    db.prepare("UPDATE jobs SET quelle = 'spesen', eingereicht_von = '5', betrag = '12.00' WHERE id = ?").run(id);
    const churchtoolsConfig = { baseUrl: 'https://ct.example.org', syncServiceToken: 'sync-token', customFieldIban: 'iban_1', customFieldKontoinhaber: 'kontoinhaber' };
    const client = setupMockChurchTools(churchtoolsConfig.baseUrl);
    const app = buildTestApp(db, { churchtoolsConfig, mailer: createStubMailer() });
    const post = (body) => request(app).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send(body);
    if (scenario === 'reject' || scenario === 'escalate') {
      const res = await post({ aktion: scenario === 'reject' ? 'ablehnen' : 'freigeben', interessenskonflikt: scenario === 'escalate' ? 'ja' : 'nein', begruendung: 'Testgrund' });
      assert.equal(res.status, 302);
      assert.equal(getJobById(db, id).status, scenario === 'reject' ? 'abgelehnt' : 'freigabe2');
      assert.equal(getJobById(db, id).freigabe_snapshot, null);
      return;
    }
    const data = { id: 5, iban_1: 'CH9300762011623852957', kontoinhaber: 'Ein Reicher' };
    if (scenario === 'missing-iban') data.iban_1 = null;
    if (scenario === 'invalid-iban') data.iban_1 = 'CH9400762011623852957';
    if (scenario === 'missing-owner') data.kontoinhaber = '  ';
    client.intercept({ path: '/api/persons/5', method: 'GET' }).reply(200, { data });
    const review = await post({ interessenskonflikt: 'nein' });
    assert.equal(review.status, 400);
    if (['unchecked', 'forged-review', 'changed-owner', 'changed-amount'].includes(scenario)) {
      const stand = review.text.match(/name="zahlungsdaten_stand" value="([a-f0-9]+)"/)[1];
      if (scenario === 'changed-owner') data.kontoinhaber = 'Andere Person';
      if (scenario === 'changed-amount') db.prepare("UPDATE jobs SET betrag = '99.00' WHERE id = ?").run(id);
      client.intercept({ path: '/api/persons/5', method: 'GET' }).reply(200, { data });
      const res = await post({ interessenskonflikt: 'nein', zahlungsdaten_stand: scenario === 'forged-review' ? '0'.repeat(64) : stand, zahlungsdaten_bestaetigt: scenario === 'unchecked' ? '' : 'ja' });
      assert.equal(res.status, 409);
      assert.doesNotMatch(res.text, /id="zahlungsdatenBestaetigt"[^>]*checked/);
      if (scenario === 'changed-owner') assert.match(res.text, /Andere Person/);
    } else {
      assert.match(review.text, /Freigabe gesperrt/);
      assert.doesNotMatch(review.text, /name="zahlungsdaten_stand"/);
    }
    assert.equal(getJobById(db, id).status, 'freigabe2');
    assert.equal(getJobById(db, id).freigabe_snapshot, null);
    assert.deepEqual(readFileSync(pdfPfad), original);
    assert.equal(listFreigabenByJob(db, id).filter((entry) => entry.rolle === 'freigeber2').length, 0);
  });
}

async function seedFreigabe2JobMitAdminEskalation(db, { pdfPfad }) {
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  upsertPerson(db, { id: '5', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad });
  setKontierung(db, id, kontoId);
  createFreigabe(db, { jobId: id, personId: '2', rolle: 'freigeber1', zeitpunkt: '2026-08-15T08:30:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: '1' });
  const { eskalierenFreigabe1AnAdmin } = await import('../../src/db/jobsRepo.js');
  eskalierenFreigabe1AnAdmin(db, id, { eskaliertVon: '2', grund: 'Auch befangen' });
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '2' WHERE id = ?").run(id);
  return { id, kontoId };
}

test('GET /freigabe2/:id is reachable for the effective freigeber2 with no group membership at all', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  upsertPerson(db, { id: '3', vorname: 'Person3', nachname: 'Muster', email: 'p3@example.org', gruppen: [], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  db.close();
});

test('GET and POST /freigabe2/:id reject the person who already approved Freigabe 1 on this job, even if the Konto is edited to resolve them as Freigabe-2 approver (Vier-Augen-Prinzip)', async () => {
  const { updateKonto } = await import('../../src/db/kontenRepo.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id, kontoId } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  // Simulate an admin editing the Konto after Freigabe 1 completed, so person '1' (who already
  // approved Freigabe 1) is now also resolved as freigeber2 for this Konto.
  updateKonto(db, kontoId, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '1', stellvertreter2Id: '4' });
  const app = buildTestApp(db);

  const getRes = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '1');
  assert.equal(getRes.status, 403);
  assert.match(getRes.text, /Vier-Augen-Prinzip/);

  const postRes = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '1')
    .type('form')
    .send({ aktion: 'freigeben', interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(postRes.status, 403);

  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2', 'the job must not have been approved by the same person twice');
  db.close();
});

test('POST /freigabe2/:id ablehnen sends the rejection email to the admin group with a direct /abgelehnt link when freigabe1_eskaliert_an_admin is set', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const { id } = await seedFreigabe2JobMitAdminEskalation(db, { pdfPfad: '/tmp/a.pdf' });
  const mailer = createStubMailer();
  const app = buildTestApp(db, { mailer });
  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: 'Falsches Konto' });
  assert.equal(res.status, 302);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'admin@example.org');
  assert.match(mailer.sent[0].text, new RegExp(`/abgelehnt/${id}`));
  db.close();
});

test('GET /freigabe2/:id returns 403 for the wrong person even with the buchhaltung role', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '2');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /freigabe2/:id returns 403 when the job is not in status freigabe2', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen' WHERE id = ?").run(id);
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /freigabe2/:id shows the Kontierung summary to the correct freigeber2', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /3000/);
  assert.match(res.text, /Person1/);
  db.close();
});

test('GET /freigabe2/:id shows betrag, zahlungsziel, lieferant and rechnungsnummer captured during Kontierung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const { updateKontierungMetadaten } = await import('../../src/db/jobsRepo.js');
  updateKontierungMetadaten(db, id, {
    absender: 'lieferant@example.org',
    betrag: '123.45',
    zahlungsziel: '2026-09-01',
    lieferant: 'Muster AG',
    rechnungsnummer: 'RE-2026-042',
  });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /123\.45/);
  assert.match(res.text, /2026-09-01/);
  assert.match(res.text, /Muster AG/);
  assert.match(res.text, /RE-2026-042/);
  db.close();
});

test('GET /freigabe2/:id shows Typ: Gutschrift for a credit note', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const { updateKontierungMetadaten } = await import('../../src/db/jobsRepo.js');
  updateKontierungMetadaten(db, id, {
    absender: 'lieferant@example.org',
    betrag: '50.00',
    rechnungsnummer: 'GS-1',
    lieferant: 'Muster AG',
    typ: 'gutschrift',
  });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /Gutschrift/);
  db.close();
});

test('GET /freigabe2/:id embeds the preview through the PDF.js viewer, not a raw /downloads iframe', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="freigabe2-preview-frame" data-preview-url="\/downloads\/\d+\?expires=\d+&amp;signature=[0-9a-f]{64}"/);
  // Der PDF.js-Aufruf steht in public/js/belegUmschalter.js (geprüft in belegUmschalter.test.js).
  assert.match(res.text, /<script src="\/js\/belegUmschalter\.js\?v=[^"]+" defer><\/script>/);
  assert.match(res.text, /id="preview-refresh-btn"/);
  assert.match(res.text, new RegExp(`/downloads/${id}/refresh-url`));
  db.close();
});

test('GET /freigabe2/:id shows an Audit-Log with the Freigabe 1 entry', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /Audit-Log/);
  assert.match(res.text, /Freigabe 1 erteilt/);
  assert.match(res.text, /Person1/);
  db.close();
});

test('GET /freigabe2/:id shows the quelle and absender that n8n submitted with the job', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, {
    eingangAm: '2026-08-15T08:00:00.000Z',
    quelle: 'lieferant',
    absender: 'buchhaltung@lieferant.example',
    dateiname: 'a.pdf',
    pdfPfad: '/tmp/a.pdf',
  });
  setKontierung(db, id, kontoId);
  createFreigabe(db, { jobId: id, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-15T08:30:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '1' WHERE id = ?").run(id);
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /Lieferant/);
  assert.match(res.text, /buchhaltung@lieferant\.example/);
  db.close();
});

test('POST /freigabe2/:id without conflict approves, stamps the PDF and completes the job', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'abgeschlossen');
  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben.length, 2);
  assert.equal(freigaben[1].rolle, 'freigeber2');
  assert.equal(freigaben[1].person_id, '3');

  const { readFileSync } = await import('node:fs');
  const stampedBytes = readFileSync(getJobById(db, id).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  // stampAndFinalize appends one new page carrying both the Freigaben and the Verlauf, always last.
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.match(stampPageText, /Person1/);
  assert.match(stampPageText, /Person3/);
  assert.match(stampPageText, /Konto: 3000 — Unterhalt/, 'the Kontonummer must be visible on the stamped PDF');
  assert.match(stampPageText, new RegExp(`Job-ID: ${id}`), 'the Job-ID must be printed on the stamped PDF so the record can be identified without portal access');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id without a conflict still saves an optional Begründung as the Freigabe-2 Kommentar, and it appears on the stamped PDF', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: 'Betrag und Konto passen, Freigabe erteilt.' });

  assert.equal(res.status, 302);
  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben[1].kommentar, 'Betrag und Konto passen, Freigabe erteilt.');

  const stampedBytes = readFileSync(getJobById(db, id).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.match(stampPageText, /Betrag und Konto passen, Freigabe erteilt\./);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('Freigabe 2 propagates pinned trust anchors and keeps missing-anchor exports blocked', async (t) => {
  const tsa = createChainedTsa(t);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  t.after(() => db.close());
  const pdfPfad = join(tsa.dir, 'approval.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Trust-gated invoice']));
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, tsa.reply);
  const config = { tsaTrustAnchorsFile: tsa.rootFile, tsaTrustAnchorsSha256: tsa.rootSha256, tsaCrlFile: tsa.crlFile };
  const res = await request(buildTestApp(db, { trustConfig: config })).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', aktion: 'freigeben' });
  assert.equal(res.status, 302);
  assert.ok(getJobById(db, id).zeitstempel_gesetzt_am);

  const secondPath = join(tsa.dir, 'missing-anchor.pdf');
  writeFileSync(secondPath, await buildPdfFixture(['No trust anchor']));
  // Reuse the first invoice's role assignments without creating a duplicate account.
  const job = getJobById(db, id);
  const second = createJob(db, { eingangAm: new Date().toISOString(), quelle: 'scanner', dateiname: 'missing-anchor.pdf', pdfPfad: secondPath });
  setKontierung(db, second, job.konto_id);
  createFreigabe(db, { jobId: second, personId: '1', rolle: 'freigeber1', zeitpunkt: new Date().toISOString(), ip: '127.0.0.1', interessenskonflikt: false });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(second);
  const blocked = await request(buildTestApp(db, { trustConfig: {} })).post(`/freigabe2/${second}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', aktion: 'freigeben' });
  assert.equal(blocked.status, 302);
  assert.equal(getJobById(db, second).zeitstempel_gesetzt_am, null);
  assert.equal(getJobById(db, second).zeitstempel_erforderlich, 1);
  assert.ok(!listAbholbereitJobs(db).some((entry) => entry.id === second));
});

for (const mode of ['revoked', 'missing']) {
  test(`Freigabe 2 keeps export blocked with ${mode} revocation evidence`, async (t) => {
    const tsa = createChainedTsa(t);
    const db = openDatabase(':memory:');
    seedDefaults(db);
    t.after(() => db.close());
    const pdfPfad = join(tsa.dir, 'blocked.pdf');
    writeFileSync(pdfPfad, await buildPdfFixture(['CRL-gated invoice']));
    const { id } = await seedFreigabe2Job(db, { pdfPfad });
    setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
    const client = setupMockTsa('https://tsa.example.org/tsr');
    if (mode === 'revoked') {
      tsa.writeCrlBundle({ revoke: ['intermediate'] });
      client.intercept({ path: '/tsr', method: 'POST' }).reply(200, tsa.reply);
    }
    const trustConfig = {
      tsaTrustAnchorsFile: tsa.rootFile, tsaTrustAnchorsSha256: tsa.rootSha256,
      tsaCrlFile: mode === 'revoked' ? tsa.crlFile : undefined,
    };
    const res = await request(buildTestApp(db, { trustConfig })).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', aktion: 'freigeben' });
    assert.equal(res.status, 302);
    const job = getJobById(db, id);
    assert.equal(job.zeitstempel_gesetzt_am, null);
    assert.equal(job.zeitstempel_datei_hash, null);
    assert.equal(job.zeitstempel_erforderlich, 1);
    assert.ok(!listAbholbereitJobs(db).some((entry) => entry.id === id));
  });
}

test('Freigabe 2 does not accept an unrelated TSA response as a timestamp or unlock export', async (t) => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'approval-tsa-reject-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'a.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Invoice']));
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, readFileSync(new URL('../fixtures/rfc3161-response.der', import.meta.url)));
  const res = await request(buildTestApp(db)).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', aktion: 'freigeben' });
  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'abgeschlossen');
  assert.equal(job.zeitstempel_gesetzt_am, null);
  assert.equal(job.zeitstempel_datei_hash, null);
  assert.equal(job.zeitstempel_erforderlich, 1);
  setConfigValue(db, 'zeitstempel_tsa_url', '');
  assert.deepEqual(listAbholbereitJobs(db), []);
});

test('POST /freigabe2/:id sets zeitstempel_gesetzt_am when a TSA is configured and reachable', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-zeitstempel-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');

  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, signedTsaResponse, { headers: { 'content-type': 'application/timestamp-reply' } });

  const app = buildTestApp(db);
  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'abgeschlossen');
  assert.ok(job.zeitstempel_gesetzt_am, 'zeitstempel_gesetzt_am must be set after a successful TSA call');
  assert.match(job.zeitstempel_datei_hash, /^[0-9a-f]{64}$/, 'zeitstempel_datei_hash must be a sha256 hex digest');
  assert.equal(job.zeitstempel_datei_hash, createHash('sha256').update(readFileSync(job.pdf_pfad)).digest('hex'), 'the stored hash must match the final bytes on disk');
  const nachweis = ladeTsaNachweis(db, { jobId: id, bezug: 'einzel', dokumentSha256: job.zeitstempel_datei_hash });
  assert.equal(nachweis.integritaet, 'lokal_konsistent', 'timestamp evidence is committed together with the hash');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id rolls back when the source document disappears during finalization', async () => {
  // The DB must never claim a timestamp that is not actually on disk: markZeitstempelGesetzt runs
  // inside the completion transaction, which commits *before* the .tmp file is renamed onto
  // job.pdf_pfad. If that rename fails, the file still sitting at job.pdf_pfad is the untimestamped
  // original — leaving zeitstempel_gesetzt_am set would open the n8n pickup gate for it and make
  // /zeitstempel-pruefen show "✓ gesetzt am …" next to a verification that finds nothing.
  const { mkdtempSync, rmSync, readFileSync, unlinkSync, mkdirSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-zeitstempel-rename-fail-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');

  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(
    200,
    (options) => {
      // Runs mid-request, while the route awaits the TSA: job.pdf_pfad has already been read
      // (that happens before the TSA call) and the .tmp file has not been written yet. Turning
      // job.pdf_pfad into a *directory* here makes the route's final renameSync(tmp, pdf_pfad)
      // fail with EISDIR — deterministic on every platform and for every user (unlike a
      // chmod-based denial, which root ignores), the same trick cron.test.js uses to force a
      // filesystem error. Writing the .tmp file itself is unaffected: it is a different name in
      // the same, still-writable directory.
      unlinkSync(pdfPfad);
      mkdirSync(pdfPfad);
      return signedTsaResponse(options);
    },
    { headers: { 'content-type': 'application/timestamp-reply' } }
  );

  const app = buildTestApp(db);
  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 500, 'a changed source must prevent finalization');
  assert.ok(statSync(pdfPfad).isDirectory(), 'the rename really must have failed for this test to mean anything');
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(
    job.zeitstempel_gesetzt_am,
    null,
    'no timestamp may be published for a failed finalization'
  );
  assert.equal(
    job.zeitstempel_datei_hash,
    null,
    'zeitstempel_datei_hash must be cleared right alongside zeitstempel_gesetzt_am — a hash without a matching timestamp claim would be meaningless'
  );

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id still completes the Freigabe when the configured TSA is unreachable — zeitstempel_gesetzt_am stays null for the nachhol-job to pick up later', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-zeitstempel-fail-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  setupMockTsa('https://tsa.example.org/tsr'); // no .intercept() registered -> unreachable

  const app = buildTestApp(db);
  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302, 'the Freigabe must complete despite the TSA being unreachable');
  const job = getJobById(db, id);
  assert.equal(job.status, 'abgeschlossen');
  assert.equal(job.zeitstempel_gesetzt_am, null);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id rolls back when an existing final hash conflicts with the new document', async () => {
  // This should never happen via the normal flow (abschliessenFreigabe2's status guard already
  // prevents a job from completing Freigabe 2 twice) — it simulates the anomaly the DB-level
  // immutability trigger (schema.sql) exists to guard against: a bug, a race condition, or a
  // direct DB write that would otherwise silently replace an already-recorded hash.
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-zeitstempel-immutable-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  db.prepare("UPDATE jobs SET zeitstempel_gesetzt_am = '2026-08-01T00:00:00.000Z', zeitstempel_datei_hash = 'bereits-vorhandener-hash' WHERE id = ?").run(id);

  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, signedTsaResponse, { headers: { 'content-type': 'application/timestamp-reply' } });

  const app = buildTestApp(db);
  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 500, 'conflicting integrity evidence must prevent completion');
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.zeitstempel_datei_hash, 'bereits-vorhandener-hash', 'the original hash must survive untouched — the trigger rejected the conflicting overwrite');
  assert.equal(job.zeitstempel_gesetzt_am, '2026-08-01T00:00:00.000Z', 'the original timestamp must survive untouched for the same reason');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id leaves zeitstempel_gesetzt_am null and makes no TSA request when no TSA URL is configured', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-zeitstempel-unconfigured-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  // Deliberately no setConfigValue(db, 'zeitstempel_tsa_url', ...) call and no setupMockTsa
  // registered at all -- getConfigValue returns null for the unset key, so the route's `if
  // (tsaUrl)` guard must skip the TSA step entirely. If it didn't, this test would attempt a real
  // network call against undici's untouched default dispatcher and fail/error instead of the
  // route completing normally.
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).zeitstempel_gesetzt_am, null);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('a prior Freigabe-1 Interessenskonflikt-Eskalation in the Verlauf is labelled correctly on the stamped PDF, not "undefined"', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-eskalation-verlauf-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  // Person '1' declared a conflict and escalated Freigabe 1 to stellvertreter1 ('2') before '2'
  // actually completed it — this is the row that would otherwise render as "undefined" in the
  // Verlauf (freigabe2.js's rolleLabel lookup previously had no entry for this rolle).
  createFreigabe(db, { jobId: id, personId: '1', rolle: 'freigabe1_eskalation', zeitpunkt: '2026-08-15T08:15:00.000Z', ip: '1.2.3.4', interessenskonflikt: true, kommentar: 'Befangen', eskaliertVon: null });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);

  const stampedBytes = readFileSync(getJobById(db, id).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.doesNotMatch(stampPageText, /undefined/, 'a missing rolleLabel entry must never surface as the literal word "undefined"');
  assert.match(stampPageText, /Freigabe 1: Interessenskonflikt gemeldet/, 'the escalation must appear under its own event label, not as an approval');
  assert.match(stampPageText, /Befangen/);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('the top Freigabe-1 block always reflects the person who actually completed it, never the person who escalated a conflict — their declaration only appears in the Verlauf', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-eskalation-top-block-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, pdf);

  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad });
  setKontierung(db, id, kontoId);
  // Person '1' (the Konto's own Freigeber 1) declares a conflict and escalates to stellvertreter1 ('2').
  createFreigabe(db, { jobId: id, personId: '1', rolle: 'freigabe1_eskalation', zeitpunkt: '2026-08-15T08:15:00.000Z', ip: '1.2.3.4', interessenskonflikt: true, kommentar: 'Befangen', eskaliertVon: null });
  // Person '2' then actually completes Freigabe 1, with no conflict of their own.
  createFreigabe(db, { jobId: id, personId: '2', rolle: 'freigeber1', zeitpunkt: '2026-08-15T08:30:00.000Z', ip: '9.9.9.9', interessenskonflikt: false, kommentar: null, eskaliertVon: '1' });
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '2' WHERE id = ?").run(id);

  const app = buildTestApp(db);
  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res.status, 302);

  const stampedBytes = readFileSync(getJobById(db, id).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();

  // The top Freigabe-1 block sits between the "Freigabe 1" and "Freigabe 2" headings.
  const freigabe1BlockIndex = stampPageText.indexOf('Freigabe 1');
  const freigabe2BlockIndex = stampPageText.indexOf('Freigabe 2', freigabe1BlockIndex + 1);
  const topBlockText = stampPageText.slice(freigabe1BlockIndex, freigabe2BlockIndex);
  assert.match(topBlockText, /Person2 Muster/, 'the top Freigabe-1 block must show the person who actually completed it');
  assert.match(topBlockText, /Interessenskonflikt: Nein/);
  assert.doesNotMatch(topBlockText, /Person1 Muster/, 'the escalating person must not appear in the top Freigabe-1 block');

  // The Verlauf, further down, is where Person1's conflict declaration belongs instead.
  const verlaufText = stampPageText.slice(stampPageText.indexOf('Verlauf'));
  assert.match(verlaufText, /Freigabe 1: Interessenskonflikt gemeldet.*Person1 Muster/);
  assert.match(verlaufText, /\[Interessenskonflikt\]/);
  assert.match(verlaufText, /Befangen/);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

// Fires two requests for the same job "concurrently" (Promise.all), mirroring the pattern used
// for the analogous claimJob race in test/integration/pool.test.js. Real HTTP requests via
// supertest were tried first, but two independent connections to a local Express server reliably
// serialize in this environment (the whole first request/response cycle, including the async PDF
// stamp, finishes before the second connection's data is even dispatched — confirmed empirically
// across many runs) so that test never actually reached the transaction-level race the fix
// guards against. Calling the router's own dispatch function directly, the way Express itself
// invokes a mounted router, reproduces the real race deterministically instead: both calls are
// made back-to-back in the same synchronous tick, so both pass loadAuthorized's synchronous
// status check before either has awaited stampAndFinalize and written anything — the exact
// interleaving described in Finding 2.
function makeRaceContext(req) {
  let resolve;
  const done = new Promise((r) => {
    resolve = r;
  });
  const res = {
    statusCode: 200,
    renderedView: null,
    redirectedTo: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    render(view) {
      this.renderedView = view;
      resolve();
      return this;
    },
    redirect(url) {
      this.redirectedTo = url;
      resolve();
      return this;
    },
  };
  const next = (err) => {
    res.error = err;
    resolve();
  };
  return { req, res, next, done };
}

test('two concurrent POST /freigabe2/:id requests for the same job complete it exactly once', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-race-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' }, downloadSigningSecret: 'test-secret' };
  const router = createFreigabe2Router({ db, config });
  const freigeber2 = getPersonById(db, '3');

  const baseReq = { method: 'POST', url: `/${id}`, originalUrl: `/${id}`, baseUrl: '', params: { id: String(id) }, body: { interessenskonflikt: 'nein', begruendung: '' }, currentPerson: freigeber2 };
  const ctxA = makeRaceContext({ ...baseReq, ip: '1.2.3.4' });
  const ctxB = makeRaceContext({ ...baseReq, ip: '1.2.3.5' });

  router(ctxA.req, ctxA.res, ctxA.next);
  router(ctxB.req, ctxB.res, ctxB.next);
  await Promise.all([ctxA.done, ctxB.done]);

  const outcomes = [ctxA.res, ctxB.res];
  const winners = outcomes.filter((r) => r.redirectedTo === '/pool');
  const losers = outcomes.filter((r) => r.statusCode === 409);
  assert.equal(winners.length, 1, `expected exactly one winning redirect, got ${JSON.stringify(outcomes)}`);
  assert.equal(losers.length, 1, `expected exactly one 409 loser, got ${JSON.stringify(outcomes)}`);
  assert.equal(losers[0].renderedView, 'error');

  const job = getJobById(db, id);
  assert.equal(job.status, 'abgeschlossen');
  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben.filter((f) => f.rolle === 'freigeber2').length, 1);

  // Prove the fix for the ordering/tmp-path bug, not just the DB-level "exactly once" outcome:
  // the file actually stamped and left on disk must be the WINNER's attempt, not the loser's.
  // Before the fix, renameSync ran before the COMMIT guard, so whichever request's
  // writeFileSync/renameSync happened to run last could clobber the file with the loser's
  // stamp even though the winner's row is the one recorded in the DB.
  const { readFileSync } = await import('node:fs');
  const winnerIp = ctxA.res.redirectedTo === '/pool' ? '1.2.3.4' : '1.2.3.5';
  const loserIp = winnerIp === '1.2.3.4' ? '1.2.3.5' : '1.2.3.4';
  const stampedBytes = readFileSync(getJobById(db, id).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  // stampAndFinalize appends one new page carrying the Freigaben (with their "IP: ..." lines) and
  // the Verlauf, always last.
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.match(stampPageText, new RegExp(`IP: ${winnerIp.replace(/\./g, '\\.')}`), 'the stamped file on disk must carry the winning attempt\'s IP');
  assert.doesNotMatch(stampPageText, new RegExp(`IP: ${loserIp.replace(/\./g, '\\.')}`), 'the stamped file on disk must not carry the losing attempt\'s IP');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id with a conflict reassigns to stellvertreter2 and records a freigabe2_eskalation audit entry with the Begründung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'ja', begruendung: 'Befangen' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.freigabe2_eskaliert_von, '3');
  assert.equal(job.freigabe2_eskalationsgrund, 'Befangen');

  const freigaben = listFreigabenByJob(db, id);
  assert.equal(freigaben.length, 2, 'the pre-seeded freigeber1 row plus the new escalation row');
  const eskalation = freigaben.find((f) => f.rolle === 'freigabe2_eskalation');
  assert.ok(eskalation);
  assert.equal(eskalation.person_id, '3');
  assert.equal(eskalation.interessenskonflikt, 1);
  assert.equal(eskalation.kommentar, 'Befangen');
  assert.equal(eskalation.eskaliert_von, null);

  const auditLog = buildAuditLog(db, id);
  const eintrag = auditLog.find((e) => e.ereignis === 'Freigabe 2: Interessenskonflikt gemeldet');
  assert.ok(eintrag, 'the escalation must appear in the audit log');
  assert.equal(eintrag.kommentar, 'Befangen');

  const followUp = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(followUp.status, 403);
  const nowAllowed = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '4');
  assert.equal(nowAllowed.status, 200);

  db.close();
});

test('POST /freigabe2/:id from an already-escalated stellvertreter2 declaring another conflict now escalates to Portal-Admin instead of being rejected', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  eskalierenFreigabe2(db, id, { eskaliertVon: '3', grund: 'Erster Konflikt' });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '4')
    .type('form')
    .send({ interessenskonflikt: 'ja', begruendung: 'Zweiter Konflikt' });

  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.freigabe2_eskaliert_an_admin, 1);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.freigabe2_eskaliert_von, '4');
  assert.equal(job.freigabe2_eskalationsgrund, 'Zweiter Konflikt');

  const eskalation = listFreigabenByJob(db, id).find((f) => f.rolle === 'freigabe2_eskalation' && f.person_id === '4');
  assert.ok(eskalation, 'the second-tier escalation must also be recorded in the audit trail');
  assert.equal(eskalation.kommentar, 'Zweiter Konflikt');
  assert.equal(eskalation.eskaliert_von, '3', 'chains back to the person who escalated to this stellvertreter2 in the first place');
  db.close();
});

test('POST /freigabe2/:id declaring a conflict while also clicking Ablehnen is rejected, not silently escalated', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'ja', aktion: 'ablehnen', begruendung: 'Falsches Konto' });

  assert.equal(res.status, 400);
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.freigabe2_eskaliert_von, null);
  assert.equal(job.abgelehnt_von, null);
  db.close();
});

test('POST /freigabe2/:id with an unstampable PDF leaves the job in freigabe2, creates no row', async () => {
  const { mkdtempSync, rmSync, writeFileSync: write } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-fail-test-'));
  const pdfPfad = join(dir, 'kaputt.pdf');
  write(pdfPfad, Buffer.alloc(0));
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 400);
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(listFreigabenByJob(db, id).length, 1);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id with a missing source PDF forwards to error middleware (500) without leaking the file path', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const pdfPfad = '/tmp/freigabe2-does-not-exist-' + Date.now() + '.pdf';
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db, { withErrorHandler: true });

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 500);
  assert.match(res.text, /unerwarteter Fehler/);
  assert.doesNotMatch(res.text, new RegExp(pdfPfad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  db.close();
});

test('POST /freigabe2/:id forwards a genuine post-stamp write failure to error middleware instead of crashing', async () => {
  const { mkdtempSync, rmSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-writefail-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db, { withErrorHandler: true });

  // The PDF is readable (stampAndFinalize succeeds) but the directory is read-only, so
  // writeFileSync(tmpPfad, stamped) throws EACCES -- a genuine unexpected disk-write failure,
  // not a "this PDF is unstampable" business error. Without Finding 1's fix this throws inside
  // an async handler with nothing to catch it.
  chmodSync(dir, 0o500);
  try {
    const res = await request(app)
      .post(`/freigabe2/${id}`)
      .set('x-test-person-id', '3')
      .type('form')
      .send({ interessenskonflikt: 'nein', begruendung: '' });

    assert.equal(res.status, 500);
    assert.match(res.text, /unerwarteter Fehler/);
    const job = getJobById(db, id);
    assert.equal(job.status, 'freigabe2');
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test('POST /freigabe2/:id with aktion=ablehnen and a Begründung rejects the job', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-ablehnen-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: 'Falsches Konto gewählt' });

  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  const job = getJobById(db, id);
  assert.equal(job.status, 'abgelehnt');
  assert.equal(job.abgelehnt_von, '3');
  assert.equal(job.ablehnungsgrund, 'Falsches Konto gewählt');

  const freigaben = listFreigabenByJob(db, id);
  const ablehnung = freigaben.find((f) => f.rolle === 'ablehnung');
  assert.ok(ablehnung, 'the rejection must be logged in freigaben for the audit trail');
  assert.equal(ablehnung.person_id, '3');
  assert.equal(ablehnung.kommentar, 'Falsches Konto gewählt');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id with aktion=ablehnen and no Begründung is rejected with 400', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 400);
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  db.close();
});

test('POST /freigabe2/:id with aktion=ablehnen on a job with an unstampable PDF still rejects cleanly (no stamping is attempted)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/nonexistent/path.pdf' });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: 'zu spät' });

  assert.equal(res.status, 302);
  assert.equal(getJobById(db, id).status, 'abgelehnt');
  db.close();
});

test('after a rejected job is reworked and resubmitted through Kontierung, Freigabe 2 shows and stamps the newest Freigabe-1 row, not the stale one', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-findlast-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);
  writeFileSync(pdfPfad, pdf);
  const { id, kontoId } = await seedFreigabe2Job(db, { pdfPfad });

  // Reject the job, then simulate the rework cycle directly at the repo level (Task 4 builds
  // the actual /abgelehnt route; this test only needs the resulting data shape).
  const { ablehnenJob, wiederOeffnenJob } = await import('../../src/db/jobsRepo.js');
  ablehnenJob(db, id, { abgelehntVon: '3', grund: 'Falsches Konto' });
  // jobsRepo's ablehnenJob only updates the jobs row (Task 1's scope); the audit trail row is
  // created by the POST /freigabe2 route's own createFreigabe call (see Step 3 above). Since this
  // test bypasses that route to simulate the rework cycle directly, it must add the same audit
  // row here to match the data shape a real rejection would have left behind.
  createFreigabe(db, { jobId: id, personId: '3', rolle: 'ablehnung', zeitpunkt: '2026-08-15T09:00:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: 'Falsches Konto', eskaliertVon: null });
  wiederOeffnenJob(db, id, '1');
  // A second, newer Freigabe-1 approval for the same job — this is what .find() would miss.
  createFreigabe(db, { jobId: id, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-15T10:00:00.000Z', ip: '9.9.9.9', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(id);

  const app = buildTestApp(db);
  const viewRes = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(viewRes.status, 200);

  const freigebenRes = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'freigeben', interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(freigebenRes.status, 302);

  const stampedPdf = readFileSync(getJobById(db, id).pdf_pfad);
  const doc = mupdf.Document.openDocument(stampedPdf, 'application/pdf');
  // stampAndFinalize appends one new last page carrying both the Freigabe blocks and the Verlauf.
  // The Freigabe-1 block must carry the NEW row's IP (9.9.9.9), not the original, superseded
  // row's IP (1.2.3.4) — this is the assertion that actually distinguishes .find() (would pick
  // the old row) from .findLast() (picks the new one); both rows belong to the same person, so
  // name alone can't tell them apart.
  const stampPageText = doc.loadPage(doc.countPages() - 1).toStructuredText().asText();
  assert.match(stampPageText, /9\.9\.9\.9/, 'the operative Freigabe-1 block must use the newest row (proves .findLast, not .find)');
  assert.doesNotMatch(stampPageText, /1\.2\.3\.4/, 'the stale, superseded Freigabe-1 row must not be the one stamped as operative');

  assert.match(stampPageText, /Abgelehnt/, 'the Verlauf section must include the original rejection');
  assert.match(stampPageText, /Falsches Konto/);
  // Verlauf entries (unlike the Freigabe block) carry no IP — pdfStamp.js's verlaufEntryLines only
  // renders timestamp/role/name/comment (see src/services/pdfStamp.js, out of this task's scope).
  // So the superseded Freigabe-1 row is identified here by its original timestamp (10:30, i.e.
  // 2026-08-15T08:30:00.000Z from seedFreigabe2Job) rather than by IP.
  assert.match(stampPageText, /10:30 — Freigabe 1/, 'the Verlauf, unlike the Freigabe block, must still show the superseded row for the full audit trail');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id with aktion=ablehnen on a job someone else already handled returns 403 via loadAuthorized, no double transition', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  // Simulate another process having already moved the job out of freigabe2 (e.g. a concurrent
  // Freigeben) between this request's authorization check and its ablehnenJob call.
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(id);

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: 'zu spät' });

  // loadAuthorized itself already 403s once status !== 'freigabe2', so this is the same
  // access-control path as any other stale-status request — confirms no partial state change.
  assert.equal(res.status, 403);
  assert.equal(getJobById(db, id).status, 'abgeschlossen');
  db.close();
});

test('POST /freigabe2/:id with a conflict sends a Zuweisungs-Mail to stellvertreter2', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' }); // freigeber2Id: '3', stellvertreter2Id: '4'
  const mailer = createStubMailer();
  const app = buildTestApp(db, { mailer });

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'ja', begruendung: 'Befangen' });

  assert.equal(res.status, 302);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p4@example.org');
  assert.match(mailer.sent[0].text, new RegExp(`/freigabe2/${id}`));
  db.close();
});

test('POST /freigabe2/:id with aktion=ablehnen sends an Ablehnungs-Benachrichtigung to the job owner, including the reason', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-mail-ablehnen-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const mailer = createStubMailer();
  const app = buildTestApp(db, { mailer });

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: 'Falsches Konto gewählt' });

  assert.equal(res.status, 302);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p1@example.org'); // seedFreigabe2Job's zugewiesen_an is person '1'
  assert.match(mailer.sent[0].text, /Falsches Konto gewählt/);
  assert.match(mailer.sent[0].text, new RegExp(`/abgelehnt/${id}`));

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id with aktion=freigeben (no conflict, no rejection) sends no mail — job completion needs no human notification', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-mail-freigeben-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  const pdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);
  writeFileSync(pdfPfad, pdf);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const mailer = createStubMailer();
  const app = buildTestApp(db, { mailer });

  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'freigeben', interessenskonflikt: 'nein', begruendung: '' });

  assert.equal(res.status, 302);
  assert.equal(mailer.sent.length, 0);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('a Stellvertreter2 who is escalated to and ALSO has a conflict escalates to Portal-Admin instead of being blocked', async () => {
  const config = testConfig();
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { createJob, getJobById } = await import('../../src/db/jobsRepo.js');
  const { createFreigabe } = await import('../../src/db/freigabenRepo.js');
  const { listMailLog } = await import('../../src/db/mailLogRepo.js');

  upsertPerson(db, { id: '1', vorname: 'Freigeber', nachname: 'Eins', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '4', vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'freigabe2', konto_id = ? WHERE id = ?").run(kontoId, jobId);
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: new Date().toISOString(), ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });

  const app = createApp({ db, config });
  const freigeber2Agent = await loginAs(app, client, { id: 3, vorname: 'Freigeber', nachname: 'Zwei', email: 'f2@example.org', gruppen: ['10'] });
  const freigeber2Token = await fetchCsrfToken(freigeber2Agent, `/freigabe2/${jobId}`);
  await freigeber2Agent.post(`/freigabe2/${jobId}`).type('form').send({ interessenskonflikt: 'ja', begruendung: 'Ich bin befangen.', _csrf: freigeber2Token });
  assert.equal(getJobById(db, jobId).freigabe2_eskaliert_von, '3');

  const stellvertreter2Agent = await loginAs(app, client, { id: 4, vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'] });
  const stellvertreter2Token = await fetchCsrfToken(stellvertreter2Agent, `/freigabe2/${jobId}`);
  const res = await stellvertreter2Agent.post(`/freigabe2/${jobId}`).type('form').send({ interessenskonflikt: 'ja', begruendung: 'Ich bin auch befangen.', _csrf: stellvertreter2Token });

  assert.equal(res.status, 302, 'the second escalation should succeed, not render the form with an error');
  const job = getJobById(db, jobId);
  assert.equal(job.freigabe2_eskaliert_an_admin, 1);
  assert.equal(job.status, 'freigabe2');

  const adminMails = listMailLog(db).filter((m) => m.typ === 'zuweisung' && m.empfaenger === 'admin@example.org');
  assert.equal(adminMails.length, 1);
  // The notification must link directly to the job, not the generic /pool page — a Portal-Admin
  // clicking through from this email is the only realistic way they discover an escalated job.
  assert.match(adminMails[0].text, new RegExp(`/freigabe2/${jobId}(?!\\d)`));
  assert.doesNotMatch(adminMails[0].text, /\/pool/);

  const blockedAgent = await loginAs(app, client, { id: 4, vorname: 'Stellvertreter', nachname: 'Zwei', email: 's2@example.org', gruppen: ['10'] });
  const blockedRes = await blockedAgent.get(`/freigabe2/${jobId}`);
  assert.equal(blockedRes.status, 403);

  const adminAgent = await loginAs(app, client, { id: 99, vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'] });
  const adminRes = await adminAgent.get(`/freigabe2/${jobId}`);
  assert.equal(adminRes.status, 200);
  db.close();
});

test('POST /freigabe2/:id triggers the Splitgruppe merge once the LAST sibling completes, and does nothing while a sibling remains open', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-splitgruppe-test-'));
  const kindPfad2 = join(dir, 'kind2.pdf');
  writeFileSync(kindPfad2, await buildPdfFixture(['Rechnung Seite 1']));
  const { id: kind2, kontoId } = await seedFreigabe2Job(db, { pdfPfad: kindPfad2 });

  const parentPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const parentId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'r.pdf', pdfPfad: parentPfad });
  db.prepare("UPDATE jobs SET status = 'aufgesplittet' WHERE id = ?").run(parentId);
  db.prepare('UPDATE jobs SET aufgesplittet_von = ?, rechnungsposition = ? WHERE id = ?').run(parentId, 'Pos. 2', kind2);

  // kind1 shares the same Konto/Freigeber (person '1' = freigeber1, person '3' = freigeber2) and
  // has already been through the auto-Freigabe-1 path (see kontierung.js's istEigenesKonto
  // branch, Task 3), landing it in 'freigabe2' too -- exactly like a real Aufsplitten result.
  const kindPfad1 = join(dir, 'kind1.pdf');
  writeFileSync(kindPfad1, await buildPdfFixture(['Rechnung Seite 1']));
  const parentJob = getJobById(db, parentId);
  const kind1 = createSplitJob(db, parentJob, { pdfPfad: kindPfad1, kontoId, betrag: '10.00', zugewiesenAn: '1', position: 'Pos. 1' });
  createFreigabe(db, { jobId: kind1, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-15T08:30:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(kind1);

  const app = buildTestApp(db);

  // Completing kind1's Freigabe 2 first -- kind2 is still open, so the group must NOT export yet.
  const res1 = await request(app).post(`/freigabe2/${kind1}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res1.status, 302);
  assert.equal(getJobById(db, parentId).gruppe_pdf_pfad, null);

  // Completing kind2's Freigabe 2 (the last remaining sibling) must trigger the merge.
  const res2 = await request(app).post(`/freigabe2/${kind2}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res2.status, 302);
  assert.ok(getJobById(db, parentId).gruppe_pdf_pfad, 'the group must be merged and exported once the last sibling completes Freigabe 2');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('GET /freigabe2/:id shows Verwendungszweck/Auslage-Datum/Eingereicht-von instead of Lieferant/Rechnungsnummer/Zahlungsziel for a Spesen position', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber1', email: 'f1@example.org', gruppen: [] });
  upsertPerson(db, { id: '2', vorname: 'Stell', nachname: 'Vertreter1', email: 's1@example.org', gruppen: [] });
  upsertPerson(db, { id: '3', vorname: 'Frei', nachname: 'Geber2', email: 'f2@example.org', gruppen: [] });
  upsertPerson(db, { id: '4', vorname: 'Stell', nachname: 'Vertreter2', email: 's2@example.org', gruppen: [] });
  upsertPerson(db, { id: '5', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Bahnticket', dateiname: 'ticket.pdf', pdfPfad: '/tmp/ticket.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);

  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${jobId}`).set('x-test-person-id', '3');

  assert.equal(res.status, 200);
  assert.match(res.text, /Verwendungszweck/);
  assert.match(res.text, /Bahnticket/);
  assert.match(res.text, /Auslage-Datum/);
  assert.match(res.text, /2026-08-20/);
  assert.match(res.text, /Eingereicht von/);
  assert.match(res.text, /Ein Reicher/);
  assert.doesNotMatch(res.text, /Rechnungsnummer/);
  assert.doesNotMatch(res.text, /Zahlungsziel/);
  assert.doesNotMatch(res.text, /<strong>Titel:<\/strong>/, 'no Titel line when the Spesenabrechnung has none');
  db.close();
});

test('GET /freigabe2/:id shows the Spesenabrechnung Titel when one was given at submission', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber1', email: 'f1@example.org', gruppen: [] });
  upsertPerson(db, { id: '3', vorname: 'Frei', nachname: 'Geber2', email: 'f2@example.org', gruppen: [] });
  upsertPerson(db, { id: '5', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '1', freigeber2Id: '3', stellvertreter2Id: '3' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: 'Reise Zürich 12.–14.8.' });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Bahnticket', dateiname: 'ticket.pdf', pdfPfad: '/tmp/ticket.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);

  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${jobId}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /<dt>Titel<\/dt><dd>Reise Zürich 12.–14.8.<\/dd>/);
  db.close();
});

test('POST /freigabe2/:id prints the submitter\'s live-looked-up IBAN and Kontoinhaber on the stamped PDF for a Spesen position', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-spesen-zahlungsdaten-test-'));
  const pdfPfad = join(dir, 'beleg.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Taxiquittung']));

  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber1', email: 'f1@example.org', gruppen: [] });
  upsertPerson(db, { id: '2', vorname: 'Stell', nachname: 'Vertreter1', email: 's1@example.org', gruppen: [] });
  upsertPerson(db, { id: '3', vorname: 'Frei', nachname: 'Geber2', email: 'f2@example.org', gruppen: [] });
  upsertPerson(db, { id: '4', vorname: 'Stell', nachname: 'Vertreter2', email: 's2@example.org', gruppen: [] });
  upsertPerson(db, { id: '5', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'beleg.pdf', pdfPfad, thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);

  const churchtoolsConfig = { baseUrl: 'https://ct.example.org', syncServiceToken: 'sync-token', customFieldIban: 'iban_1', customFieldKontoinhaber: 'kontoinhaber' };
  const client = setupMockChurchTools(churchtoolsConfig.baseUrl);
  // ChurchTools has no separate customFields array — custom fields are flat properties directly
  // on the person object (confirmed against a live instance).
  client.intercept({ path: '/api/persons/5', method: 'GET' }).reply(200, {
    data: { id: 5, iban_1: 'CH93 0076 2011 6238 5295 7', kontoinhaber: 'Ein Reicher' },
  }).times(2);
  const app = buildTestApp(db, { churchtoolsConfig });

  const review = await request(app).post(`/freigabe2/${jobId}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein' });
  assert.equal(review.status, 400);
  assert.equal(getJobById(db, jobId).status, 'freigabe2');
  const stand = review.text.match(/name="zahlungsdaten_stand" value="([a-f0-9]+)"/)[1];
  const res = await request(app)
    .post(`/freigabe2/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '', zahlungsdaten_bestaetigt: 'ja', zahlungsdaten_stand: stand });
  assert.equal(res.status, 302);
  assert.equal(getJobById(db, jobId).status, 'abgeschlossen');
  assert.equal(JSON.parse(getJobById(db, jobId).freigabe_snapshot).zahlungsdaten_bestaetigung.personId, '3');

  const stampedBytes = readFileSync(getJobById(db, jobId).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.match(stampPageText, /Zahlungsdaten/);
  assert.match(stampPageText, /Kontoinhaber: Ein Reicher/);
  assert.match(stampPageText, /IBAN: CH9300762011623852957/, 'normalizeIban strips spaces before it reaches the stamp page, matching the n8n /abholbereit response');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id blocks Spesen approval without changing the PDF when ChurchTools fails', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-spesen-zahlungsdaten-fail-test-'));
  const pdfPfad = join(dir, 'beleg.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Taxiquittung']));

  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber1', email: 'f1@example.org', gruppen: [] });
  upsertPerson(db, { id: '2', vorname: 'Stell', nachname: 'Vertreter1', email: 's1@example.org', gruppen: [] });
  upsertPerson(db, { id: '3', vorname: 'Frei', nachname: 'Geber2', email: 'f2@example.org', gruppen: [] });
  upsertPerson(db, { id: '4', vorname: 'Stell', nachname: 'Vertreter2', email: 's2@example.org', gruppen: [] });
  upsertPerson(db, { id: '5', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'beleg.pdf', pdfPfad, thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);

  const churchtoolsConfig = { baseUrl: 'https://ct.example.org', syncServiceToken: 'sync-token', customFieldIban: 'iban_1', customFieldKontoinhaber: 'kontoinhaber' };
  const client = setupMockChurchTools(churchtoolsConfig.baseUrl);
  client.intercept({ path: '/api/persons/5', method: 'GET' }).reply(500, {});
  const app = buildTestApp(db, { churchtoolsConfig });

  const res = await request(app)
    .post(`/freigabe2/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res.status, 400);
  assert.equal(getJobById(db, jobId).status, 'freigabe2');
  assert.equal(getJobById(db, jobId).freigabe_snapshot, null);
  assert.equal(listFreigabenByJob(db, jobId).filter((entry) => entry.rolle === 'freigeber2').length, 0);

  const stampedBytes = readFileSync(getJobById(db, jobId).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.doesNotMatch(stampPageText, /Zahlungsdaten/);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id prints the Spesenabrechnung Titel and Verwendungszweck on the stamped PDF for a Spesen position', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-spesen-titel-test-'));
  const pdfPfad = join(dir, 'beleg.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Taxiquittung']));

  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber1', email: 'f1@example.org', gruppen: [] });
  upsertPerson(db, { id: '2', vorname: 'Stell', nachname: 'Vertreter1', email: 's1@example.org', gruppen: [] });
  upsertPerson(db, { id: '3', vorname: 'Frei', nachname: 'Geber2', email: 'f2@example.org', gruppen: [] });
  upsertPerson(db, { id: '4', vorname: 'Stell', nachname: 'Vertreter2', email: 's2@example.org', gruppen: [] });
  upsertPerson(db, { id: '5', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: 'Reise Zürich 12.–14.8.' });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'beleg.pdf', pdfPfad, thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);

  const churchtoolsConfig = { baseUrl: 'https://ct.example.org', syncServiceToken: 'sync-token', customFieldIban: 'iban_1', customFieldKontoinhaber: 'kontoinhaber' };
  const client = setupMockChurchTools(churchtoolsConfig.baseUrl);
  client.intercept({ path: '/api/persons/5', method: 'GET' }).reply(200, {
    data: { id: 5, iban_1: 'CH9300762011623852957', kontoinhaber: 'Ein Reicher' },
  }).times(2);
  const app = buildTestApp(db, { churchtoolsConfig });
  const review = await request(app).post(`/freigabe2/${jobId}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein' });
  assert.equal(review.status, 400);
  const stand = review.text.match(/name="zahlungsdaten_stand" value="([a-f0-9]+)"/)[1];
  const res = await request(app)
    .post(`/freigabe2/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '', zahlungsdaten_bestaetigt: 'ja', zahlungsdaten_stand: stand });
  assert.equal(res.status, 302);
  assert.equal(getJobById(db, jobId).status, 'abgeschlossen');

  const stampedBytes = readFileSync(getJobById(db, jobId).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.match(stampPageText, /Titel: Reise Zürich 12.–14.8./);
  assert.match(stampPageText, /Verwendungszweck: Taxi/);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /freigabe2/:id prints neither Titel nor Verwendungszweck for a non-Spesen (Lieferant) job', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-lieferant-titel-test-'));
  const pdfPfad = join(dir, 'rechnung.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const { id: jobId } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db);

  const res = await request(app)
    .post(`/freigabe2/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res.status, 302);

  const stampedBytes = readFileSync(getJobById(db, jobId).pdf_pfad);
  const mdoc = mupdf.Document.openDocument(stampedBytes, 'application/pdf');
  const stampPageText = mdoc.loadPage(mdoc.countPages() - 1).toStructuredText().asText();
  assert.doesNotMatch(stampPageText, /Titel:/);
  assert.doesNotMatch(stampPageText, /Verwendungszweck:/);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('a Ferienmodus-Stellvertreter of the effective Freigeber2 can open and submit /freigabe2/:id', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = createStubMailer();
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  setFerienmodus(db, '3', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '4' });
  const pdfBytes = await buildPdfFixture(['Rechnung Seite 1']);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-vertretung-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  writeFileSync(pdfPfad, pdfBytes);
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'x@example.org', dateiname: 'a.pdf', pdfPfad });
  setKontierung(db, jobId, kontoId);
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-15T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);
  const app = buildTestApp(db, { mailer });

  const getRes = await request(app).get(`/freigabe2/${jobId}`).set('x-test-person-id', '4');
  assert.equal(getRes.status, 200);

  const postRes = await request(app)
    .post(`/freigabe2/${jobId}`)
    .set('x-test-person-id', '4')
    .type('form')
    .send({ aktion: 'freigeben', interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(postRes.status, 302);

  const freigaben = listFreigabenByJob(db, jobId);
  const freigeber2Eintrag = freigaben.find((f) => f.rolle === 'freigeber2');
  assert.equal(freigeber2Eintrag.person_id, '4');
  assert.equal(freigeber2Eintrag.vertretung_fuer, '3');
  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('the Ablehnungs-Mail also reaches the zugewiesenen person\'s active Stellvertreter', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = createStubMailer();
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  const pdfBytes = await buildPdfFixture(['Rechnung Seite 1']);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-ablehnung-vertretung-test-'));
  const pdfPfad = join(dir, 'a.pdf');
  writeFileSync(pdfPfad, pdfBytes);
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'x@example.org', dateiname: 'a.pdf', pdfPfad });
  setKontierung(db, jobId, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '1' WHERE id = ?").run(jobId);
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-15T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const app = buildTestApp(db, { mailer });

  await request(app)
    .post(`/freigabe2/${jobId}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: 'Doppelt erfasst.' });

  const ablehnungsMails = mailer.sent.filter((m) => /abgelehnt/.test(m.text));
  assert.ok(ablehnungsMails.some((m) => m.to === 'p1@example.org'));
  assert.ok(ablehnungsMails.some((m) => m.to === 'p2@example.org'));
  rmSync(dir, { recursive: true, force: true });
  db.close();
});

function seedKommentar(db, jobId, personId, text, erstelltAm) {
  db.prepare('INSERT INTO kommentare (job_id, person_id, text, erwaehnt, erstellt_am) VALUES (?, ?, ?, ?, ?)').run(jobId, personId, text, '[]', erstelltAm);
}

// Stand der Kommentare, den die Freigabe-2-Seite beim Rendern ins Formular schreibt.
const kommentarStandAus = (html) => html.match(/name="kommentar_stand" value="([0-9]+:[0-9]+)"/)[1];
async function kommentarStandSeite(app, id, personId = '3') {
  const seite = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', personId);
  assert.equal(seite.status, 200);
  return kommentarStandAus(seite.text);
}

test('Kommentar → Freigabe 2 → gespeichertes PDF enthält den Kommentar, DB-Hash passt zur Datei, Zeitstempel-Prüfung ok', async (t) => {
  const { createHash } = await import('node:crypto');
  const { extrahierePdfText } = await import('../../src/services/pdfText.js');
  const { verifyZeitstempel } = await import('../../src/services/zeitstempel.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-kommentare-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'a.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  seedKommentar(db, id, '1', 'Bitte den Lieferschein prüfen 😀', '2026-08-15T08:40:00.000Z');
  seedKommentar(db, id, '3', 'Geprüft,\nalles in Ordnung.', '2026-08-15T09:05:00.000Z');
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, signedTsaResponse, { headers: { 'content-type': 'application/timestamp-reply' } });

  const app = buildTestApp(db);
  const kommentar_stand = await kommentarStandSeite(app, id);
  const res = await request(app).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '', kommentar_stand });
  assert.equal(res.status, 302);
  const job = getJobById(db, id);
  assert.equal(job.status, 'abgeschlossen');

  const bytes = readFileSync(job.pdf_pfad);
  const text = extrahierePdfText(bytes);
  assert.match(text, /Rückfragen und Kommentare/);
  assert.match(text, /15\.08\.2026 10:40 — Person1 Muster:/);
  assert.match(text, /Bitte den Lieferschein prüfen \?/);
  assert.match(text, /15\.08\.2026 11:05 — Person3 Muster:/);
  assert.match(text, /Geprüft,\s*\n\s*alles in Ordnung\./);

  assert.equal(job.zeitstempel_datei_hash, createHash('sha256').update(bytes).digest('hex'), 'DB-Hash passt zum gespeicherten PDF');
  const pruefung = await verifyZeitstempel(bytes, job.zeitstempel_datei_hash);
  assert.equal(pruefung.vorhanden, true);
  assert.equal(pruefung.gueltig, true, 'Zeitstempel deckt das Dokument samt Kommentarseite ab');
  assert.equal(pruefung.hashUebereinstimmung, true);
  assert.equal(JSON.parse(job.freigabe_snapshot).stampData.kommentare.length, 2, 'Kommentare sind Teil des eingefrorenen Stempel-Snapshots');
});

test('Freigabe 2 ohne Kommentare druckt keinen Kommentar-Abschnitt', async (t) => {
  const { extrahierePdfText } = await import('../../src/services/pdfText.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-ohne-kommentare-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'a.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const res = await request(buildTestApp(db)).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(res.status, 302);
  const bytes = readFileSync(getJobById(db, id).pdf_pfad);
  assert.doesNotMatch(extrahierePdfText(bytes), /Rückfragen und Kommentare/);
  assert.equal(mupdf.Document.openDocument(bytes, 'application/pdf').countPages(), 2);
});

test('Spesen-Position: Kommentare erscheinen auf dem finalen PDF', async (t) => {
  const { extrahierePdfText } = await import('../../src/services/pdfText.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-spesen-kommentare-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'beleg.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Taxiquittung']));
  for (const [id, vorname, nachname] of [['1', 'Frei', 'Geber1'], ['2', 'Stell', 'Vertreter1'], ['3', 'Frei', 'Geber2'], ['4', 'Stell', 'Vertreter2'], ['5', 'Ein', 'Reicher']]) {
    upsertPerson(db, { id, vorname, nachname, email: `p${id}@example.org`, gruppen: [] });
  }
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: 'Reise' });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'beleg.pdf', pdfPfad, thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);
  seedKommentar(db, jobId, '1', 'Quittung ist schwer lesbar.', '2026-08-31T08:20:00.000Z');
  seedKommentar(db, jobId, '5', 'Original liegt im Fach.', '2026-08-31T08:25:00.000Z');

  const churchtoolsConfig = { baseUrl: 'https://ct.example.org', syncServiceToken: 'sync-token', customFieldIban: 'iban_1', customFieldKontoinhaber: 'kontoinhaber' };
  const client = setupMockChurchTools(churchtoolsConfig.baseUrl);
  client.intercept({ path: '/api/persons/5', method: 'GET' }).reply(200, { data: { id: 5, iban_1: 'CH9300762011623852957', kontoinhaber: 'Ein Reicher' } }).times(2);
  const app = buildTestApp(db, { churchtoolsConfig });
  const kommentar_stand = await kommentarStandSeite(app, jobId);
  const review = await request(app).post(`/freigabe2/${jobId}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', kommentar_stand });
  const stand = review.text.match(/name="zahlungsdaten_stand" value="([a-f0-9]+)"/)[1];
  const res = await request(app).post(`/freigabe2/${jobId}`).set('x-test-person-id', '3').type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '', zahlungsdaten_bestaetigt: 'ja', zahlungsdaten_stand: stand, kommentar_stand: kommentarStandAus(review.text) });
  assert.equal(res.status, 302);
  const text = extrahierePdfText(readFileSync(getJobById(db, jobId).pdf_pfad));
  assert.match(text, /Rückfragen und Kommentare/);
  assert.match(text, /31\.08\.2026 10:20 — Frei Geber1:/);
  assert.match(text, /Quittung ist schwer lesbar\./);
  assert.match(text, /31\.08\.2026 10:25 — Ein Reicher:/);
  assert.match(text, /Original liegt im Fach\./);
});

test('geht während Stempeln/TSA ein neuer Kommentar ein, wird nicht abgeschlossen: 409, nichts geschrieben, erneute Freigabe druckt ihn', async (t) => {
  const { readdirSync } = await import('node:fs');
  const { extrahierePdfText } = await import('../../src/services/pdfText.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-kommentar-race-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'a.pdf');
  const original = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, original);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  seedKommentar(db, id, '1', 'Erste Rückfrage.', '2026-08-15T08:40:00.000Z');
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const client = setupMockTsa('https://tsa.example.org/tsr');
  // Der Kommentar trifft genau im Fenster zwischen Stempeln und Abschluss-Transaktion ein.
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, (opts) => {
    seedKommentar(db, id, '1', 'Halt, bitte noch nicht freigeben!', '2026-08-15T09:01:00.000Z');
    return signedTsaResponse(opts);
  }, { headers: { 'content-type': 'application/timestamp-reply' } });
  const app = buildTestApp(db);

  const kommentar_stand = await kommentarStandSeite(app, id);
  const res = await request(app).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '', kommentar_stand });
  assert.equal(res.status, 409);
  assert.match(res.text, /Während der Freigabe ist ein neuer Kommentar eingegangen\. Bitte lesen und erneut freigeben\./);
  assert.match(res.text, /Halt, bitte noch nicht freigeben!/, 'die Seite zeigt den neuen Kommentar');
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.pdf_pfad, pdfPfad);
  assert.equal(job.zeitstempel_gesetzt_am, null);
  assert.equal(job.freigabe_snapshot, null);
  assert.deepEqual(readFileSync(pdfPfad), original, 'Quelldokument unverändert');
  assert.deepEqual(readdirSync(dir), ['a.pdf'], 'kein liegengebliebenes final-*.pdf');
  assert.equal(listFreigabenByJob(db, id).filter((f) => f.rolle === 'freigeber2').length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tsa_pruefnachweise WHERE job_id = ?').get(id).n, 0, 'kein TSA-Nachweis gespeichert');

  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, signedTsaResponse, { headers: { 'content-type': 'application/timestamp-reply' } });
  const erneut = await request(app).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form')
    .send({ interessenskonflikt: 'nein', begruendung: '', kommentar_stand: kommentarStandAus(res.text) });
  assert.equal(erneut.status, 302);
  const fertig = getJobById(db, id);
  assert.equal(fertig.status, 'abgeschlossen');
  const text = extrahierePdfText(readFileSync(fertig.pdf_pfad));
  assert.match(text, /Erste Rückfrage\./);
  assert.match(text, /Halt, bitte noch nicht freigeben!/);
});

test('Abschlussprüfung 2: Kommentar zwischen Öffnen der Seite und Freigeben → 409 mit dem neuen Kommentar, nichts gestempelt, erneute Freigabe klappt', async (t) => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-kommentar-stand-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'a.pdf');
  const original = await buildPdfFixture(['Rechnung Seite 1']);
  writeFileSync(pdfPfad, original);
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const app = buildTestApp(db);

  // 10:00 Seite offen (noch ohne Kommentar), 10:01 Einwand von F1, 10:03 Freigeben.
  const kommentar_stand = await kommentarStandSeite(app, id);
  assert.equal(kommentar_stand, '0:0');
  seedKommentar(db, id, '1', 'Nicht freigeben, IBAN falsch', '2026-08-15T10:01:00.000Z');
  const res = await request(app).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '', kommentar_stand });
  assert.equal(res.status, 409);
  assert.match(res.text, /Während der Freigabe ist ein neuer Kommentar eingegangen\. Bitte lesen und erneut freigeben\./);
  assert.match(res.text, /Nicht freigeben, IBAN falsch/);
  const job = getJobById(db, id);
  assert.equal(job.status, 'freigabe2');
  assert.equal(job.freigabe_snapshot, null);
  assert.deepEqual(readFileSync(pdfPfad), original);
  assert.equal(listFreigabenByJob(db, id).filter((f) => f.rolle === 'freigeber2').length, 0);

  // Ohne Feld (z. B. alter Browser-Tab) gilt der Stand "keine Kommentare gesehen".
  const ohneFeld = await request(app).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '' });
  assert.equal(ohneFeld.status, 409);

  const neu = kommentarStandAus(res.text);
  assert.notEqual(neu, '0:0');
  const erneut = await request(app).post(`/freigabe2/${id}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '', kommentar_stand: neu });
  assert.equal(erneut.status, 302);
  assert.equal(getJobById(db, id).status, 'abgeschlossen');
});

test('Abschlussprüfung 7: Freigabe 2 warnt vor ungespeicherten Angaben beim Absenden eines Kommentars', async (t) => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-ungespeichert-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'a.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const { id } = await seedFreigabe2Job(db, { pdfPfad });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /<form method="post" action="\/freigabe2\/\d+" id="freigabe2-form">/);
  assert.match(res.text, /<form method="post" action="\/kommentare\/\d+" class="kommentar-form" id="kommentar-form-\d+" data-ungespeichert-warnung="freigabe2-form">/);
  assert.match(res.text, /Portal\.bestaetigen\(\{[\s\S]*Ungespeicherte Angaben/);
});

test('freigabe2: Begründung bei Konflikt am Feld', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  const res = await request(app)
    .post(`/freigabe2/${id}`)
    .set('x-test-person-id', '3')
    .type('form')
    .send({ aktion: 'freigeben', interessenskonflikt: 'ja', begruendung: '' });
  assert.equal(res.status, 400);
  assert.match(res.text, /id="f2begruendung"[^>]*is-invalid|is-invalid[^>]*id="f2begruendung"/);
  assert.match(res.text, /id="f2begruendung-fehler"/);
  assert.match(res.text, /href="#f2begruendung"/);
  db.close();
});

test('freigabe2: Betrag im Entscheidungsblock', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET betrag = '1234.50', lieferant = 'Muster AG' WHERE id = ?").run(id);
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /<div class="entscheidung">/);
  assert.match(res.text, /class="entscheidung-betrag"[^>]*>\s*1234\.50\s*</);
  assert.match(res.text, /<dl class="kachel-angaben">/);
});

test('freigabe2: IBAN-Abweichung rot', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id, kontoId } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const kreditorId = createKreditor(db, { name: 'Muster AG', kontoId });
  createKreditorIban(db, { kreditorId, iban: 'CH5604835012345678009' });
  updateKontierungMetadaten(db, id, { absender: 'l@example.org', betrag: '120.50', zahlungsziel: '2026-10-01', rechnungsnummer: 'RE-1', lieferant: 'Muster AG', kreditorId, typ: 'rechnung' });
  setQrDaten(db, id, { qrIban: 'CH9300762011623852957', qrReferenz: '210000000003139471430009017', qrBetrag: '120.50', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  const app = buildTestApp(db);
  const res = await request(app).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /<div class="alert alert-danger py-2[^"]*"[^>]*>[^<]*(?:<[^>]+>[^<]*)*?NICHT bei diesem Lieferanten hinterlegt/);
});

function legeBestaetigungAn(db, jobId, { personId = '1', zeitpunkt, befunde, bemerkung = null }) {
  db.prepare('INSERT INTO kontierung_auffaelligkeiten (job_id, person_id, zeitpunkt, befunde_json, bemerkung) VALUES (?, ?, ?, ?, ?)')
    .run(jobId, personId, zeitpunkt, JSON.stringify(befunde), bemerkung);
}
const BEFUND_A = { code: 'iban_neu', schwere: 'rot', titel: 'IBAN nicht hinterlegt', text: 'CH93 … 5295 7' };
const BEFUND_B = { code: 'betrag_hoch', schwere: 'gelb', titel: 'Ungewöhnlich hoch', text: '5-mal der Durchschnitt' };

test('GET /freigabe2/:id zeigt den Kasten mit bestätigten Auffälligkeiten, Person, Zeit und Bemerkung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  legeBestaetigungAn(db, id, { zeitpunkt: '2026-11-10T13:32:00.000Z', befunde: [BEFUND_A, BEFUND_B], bemerkung: 'telefonisch <b>bestätigt</b>' });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /2 Auffälligkeiten, bewusst bestätigt/);
  assert.match(res.text, /IBAN nicht hinterlegt/);
  assert.match(res.text, /Ungewöhnlich hoch/);
  assert.match(res.text, /Bestätigt von <strong>Person1 Muster<\/strong> am 10\.11\.2026, 14:32/);
  assert.match(res.text, /Wie geprüft:<\/span> «telefonisch &lt;b&gt;bestätigt&lt;\/b&gt;»/);
  db.close();
});

test('GET /freigabe2/:id: Singular bei einer Auffälligkeit, ohne Bemerkung kein "Wie geprüft"', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  legeBestaetigungAn(db, id, { zeitpunkt: '2026-11-10T13:32:00.000Z', befunde: [BEFUND_A] });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.match(res.text, /1 Auffälligkeit, bewusst bestätigt/);
  assert.doesNotMatch(res.text, /Wie geprüft/);
  db.close();
});

test('GET /freigabe2/:id ohne Bestätigung zeigt keinen Kasten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /bewusst bestätigt/);
  db.close();
});

test('GET /freigabe2/:id zeigt bei zwei Bestätigungen (Überarbeitung) nur die jüngste', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  legeBestaetigungAn(db, id, { personId: '2', zeitpunkt: '2026-11-01T08:00:00.000Z', befunde: [BEFUND_A, BEFUND_B], bemerkung: 'alte Prüfung' });
  legeBestaetigungAn(db, id, { personId: '1', zeitpunkt: '2026-11-05T08:00:00.000Z', befunde: [BEFUND_B], bemerkung: 'neue Prüfung' });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.match(res.text, /1 Auffälligkeit, bewusst bestätigt/);
  assert.match(res.text, /neue Prüfung/);
  assert.doesNotMatch(res.text, /alte Prüfung/);
  assert.doesNotMatch(res.text, /IBAN nicht hinterlegt/);
  db.close();
});

// --- S4: Hinweis auf eine junge IBAN (< 14 Tage) ---
async function seedJobMitIban(db, { alterTage, qrIban = 'CH9300762011623852957' }) {
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  const kreditorId = createKreditor(db, { name: 'Muster AG', kontoId: null, zahlungsart: 'ueberweisung' });
  const ibanId = createKreditorIban(db, { kreditorId, iban: 'CH9300762011623852957', erstelltVon: '1' });
  db.prepare('UPDATE kreditor_ibans SET erstellt_am = ? WHERE id = ?').run(new Date(Date.now() - alterTage * 24 * 3600 * 1000).toISOString(), ibanId);
  db.prepare('UPDATE jobs SET kreditor_id = ? WHERE id = ?').run(kreditorId, id);
  setQrDaten(db, id, { qrIban, qrReferenz: null, qrBetrag: null, qrWaehrung: null, qrCreditorName: 'Muster AG' });
  return id;
}

test('S4: GET /freigabe2/:id zeigt bei einer IBAN, die jünger als 14 Tage ist, einen Warnkasten mit Datum und Erfasser', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const id = await seedJobMitIban(db, { alterTage: 2 });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /id="ibanNeuHinweis"/);
  assert.match(res.text, /Neue IBAN beim Lieferanten/);
  assert.match(res.text, /CH93 … 2957/);
  assert.match(res.text, /Person1 Muster/);
  db.close();
});

test('S4: GET /freigabe2/:id zeigt bei einer älteren IBAN (15 Tage) keinen Warnkasten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const id = await seedJobMitIban(db, { alterTage: 15 });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /id="ibanNeuHinweis"/);
  db.close();
});

test('Ablehnung der letzten offenen Spesenposition löst Bestätigung aus', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-spesen-bestaetigung-'));
  const db = openDatabase(':memory:');
  seedDefaults(db);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const id of ['1', '2', '3', '4', '5']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [] });
  }
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Bahnticket', dateiname: 'ticket.pdf', pdfPfad: join(dir, 'ticket.pdf'), thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);
  spesenPosition(db, { spesenabrechnungId, eingereichtVon: '5', pdfPfad: join(dir, 'versandt.pdf'), versandt: true });
  const mailer = createStubMailer();
  const app = buildTestApp(db, { mailer, trustConfig: { jobsDir: dir } });

  const res = await request(app).post(`/freigabe2/${jobId}`).set('x-test-person-id', '3').type('form')
    .send({ aktion: 'ablehnen', interessenskonflikt: 'nein', begruendung: 'Privat bezahlt' });

  assert.equal(res.status, 302);
  const mail = listMailLog(db).find((m) => m.typ === 'spesen-bestaetigung');
  assert.ok(mail, 'Bestätigung erwartet');
  assert.equal(mail.empfaenger, 'p5@example.org');
  assert.match(mail.text, /Privat bezahlt/);
  assert.equal(listMailAnhaenge(db, mail.id).length, 1);
  await warteBis(() => mailer.sent.some((m) => m.attachments?.length === 1));
});

test('GET /freigabe2/:id erklärt der Stellvertretung die Vier-Augen-Umleitung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: id, personId: '3', rolle: 'freigeber1', zeitpunkt: '2026-11-27T08:30:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null, vertretungFuer: '1' });
  abschliessenFreigabe1(db, id);
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '4');
  assert.equal(res.status, 200);
  assert.match(res.text, /Diese Freigabe 2 wurde an dich weitergeleitet, weil Person3 Muster bereits Freigabe 1 erteilt hat \(Vier-Augen-Prinzip\)\./);
  db.close();
});

test('GET /freigabe2/:id nach Konflikt-Eskalation zeigt keinen Vier-Augen-Hinweis', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  eskalierenFreigabe2(db, id, { eskaliertVon: '3', grund: 'Befangen' });
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '4');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /weitergeleitet, weil/);
  db.close();
});

// M8: Spesenposition in Freigabe 2 (Einreicher «Ein Reicher», Freigeber 2 = Person 3) mit wählbarem Kontoinhaber in ChurchTools.
async function spesenInFreigabe2(t, kontoinhaber, ctZusatz = {}) {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'freigabe2-m8-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const pdfPfad = join(dir, 'beleg.pdf');
  writeFileSync(pdfPfad, await buildPdfFixture(['Taxiquittung']));
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber1', email: 'f1@example.org', gruppen: [] });
  upsertPerson(db, { id: '2', vorname: 'Stell', nachname: 'Vertreter1', email: 's1@example.org', gruppen: [] });
  upsertPerson(db, { id: '3', vorname: 'Frei', nachname: 'Geber2', email: 'f2@example.org', gruppen: [] });
  upsertPerson(db, { id: '4', vorname: 'Stell', nachname: 'Vertreter2', email: 's2@example.org', gruppen: [] });
  upsertPerson(db, { id: '5', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '5', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '5', kontoId, betrag: '61.75', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'beleg.pdf', pdfPfad, thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  createFreigabe(db, { jobId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-31T08:10:00.000Z', ip: '1.2.3.4', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(jobId);
  const churchtoolsConfig = { baseUrl: 'https://ct.example.org', syncServiceToken: 'sync-token', customFieldIban: 'iban_1', customFieldKontoinhaber: 'kontoinhaber', ...ctZusatz };
  const client = setupMockChurchTools(churchtoolsConfig.baseUrl);
  client.intercept({ path: '/api/persons/5', method: 'GET' }).reply(200, { data: { id: 5, iban_1: 'CH93 0076 2011 6238 5295 7', kontoinhaber } }).times(3);
  const app = buildTestApp(db, { churchtoolsConfig });
  const senden = (felder) => request(app).post(`/freigabe2/${jobId}`).set('x-test-person-id', '3').type('form').send({ interessenskonflikt: 'nein', begruendung: '', ...felder });
  return { db, jobId, senden };
}

test('M8: weicht der Kontoinhaber vom Namen der einreichenden Person ab, muss Freigeber 2 die Abweichung eigens bestätigen', async (t) => {
  const { db, jobId, senden } = await spesenInFreigabe2(t, 'Andere Person');
  const review = await senden({});
  assert.match(review.text, /Kontoinhaber «Andere Person» weicht vom Namen der einreichenden Person «Ein Reicher» ab/);
  assert.match(review.text, /name="zahlungshinweise_bestaetigt"/);
  const stand = review.text.match(/name="zahlungsdaten_stand" value="([a-f0-9]+)"/)[1];

  const ohneKlaerung = await senden({ zahlungsdaten_bestaetigt: 'ja', zahlungsdaten_stand: stand });
  assert.equal(ohneKlaerung.status, 409, 'wie jede unvollständige Bestätigung der Zahlungsdaten');
  assert.match(ohneKlaerung.text, /Bitte die Zahlungsdaten prüfen und bestätigen/);
  assert.equal(getJobById(db, jobId).status, 'freigabe2');

  const geklaert = await senden({ zahlungsdaten_bestaetigt: 'ja', zahlungsdaten_stand: stand, zahlungshinweise_bestaetigt: 'ja' });
  assert.equal(geklaert.status, 302);
  assert.equal(getJobById(db, jobId).status, 'abgeschlossen');
});

test('M8: passt der Kontoinhaber zum Namen, gibt es keinen Hinweis und keine zusätzliche Bestätigung', async (t) => {
  const { senden } = await spesenInFreigabe2(t, 'Reicher Ein');
  const review = await senden({});
  assert.doesNotMatch(review.text, /weicht vom Namen/);
  assert.doesNotMatch(review.text, /name="zahlungshinweise_bestaetigt"/);
});

test('Niedrig: der erste Klick «Zahlungsdaten prüfen» zeigt die Daten mit einer ruhigen Aufforderung, nicht als roten Fehlerkasten', async (t) => {
  const { senden } = await spesenInFreigabe2(t, 'Ein Reicher');
  const review = await senden({});
  assert.match(review.text, /id="zahlungsdatenPruefung"/);
  assert.doesNotMatch(review.text, /Bitte korrigieren/);
  assert.match(review.text, /Bitte prüfe die Zahlungsdaten und bestätige sie/);
  const stand = review.text.match(/name="zahlungsdaten_stand" value="([a-f0-9]+)"/)[1];
  const ohneHaken = await senden({ zahlungsdaten_stand: stand });
  assert.match(ohneHaken.text, /Bitte korrigieren/, 'ein vergessener Haken bleibt ein Fehler');
});

test('M8: in der Spielwiese (Testmodus) trägt das Beispielkonto den Namen der einreichenden Person, es gibt also keinen falschen Hinweis', async (t) => {
  const { senden } = await spesenInFreigabe2(t, 'egal', { testmodus: true });
  const review = await senden({});
  assert.match(review.text, /id="zahlungsdatenPruefung"/);
  assert.match(review.text, /Kontoinhaber:<\/strong> <span class="text-break">Ein Reicher<\/span>/);
  assert.doesNotMatch(review.text, /weicht vom Namen/);
});

test('Gestaltung: Freigabe 2 labels the amount, shows the QR currency and keeps the file name out of the heading', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET betrag = '1234.50', lieferant = 'Muster AG', qr_waehrung = 'CHF', dateiname = 'upload.pdf' WHERE id = ?").run(id);
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.match(res.text, /<div class="entscheidung-label">Betrag<\/div>\s*<div class="entscheidung-betrag">\s*1234\.50\s*<span class="entscheidung-waehrung">CHF<\/span>/);
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(res.text)[1];
  assert.match(h1, /^\s*Freigabe 2\s*<span class="beleg-nr"/);
  assert.match(res.text, /<dt>Datei<\/dt><dd>upload\.pdf<\/dd>/);
  db.close();
});

test('Gestaltung: without a QR currency Freigabe 2 claims none for invoices', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const { id } = await seedFreigabe2Job(db, { pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET betrag = '80.00' WHERE id = ?").run(id);
  const res = await request(buildTestApp(db)).get(`/freigabe2/${id}`).set('x-test-person-id', '3');
  assert.match(res.text, /<div class="entscheidung-label">Betrag<\/div>/);
  assert.doesNotMatch(res.text, /entscheidung-waehrung/);
  db.close();
});
