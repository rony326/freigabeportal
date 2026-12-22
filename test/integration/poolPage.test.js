import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, setFerienmodus } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { createSpesenabrechnung } from '../../src/db/spesenabrechnungenRepo.js';
import {
  createJob,
  claimJob,
  setKontierung,
  setThumbnailPfad,
  ablehnenJob,
  updateKontierungMetadaten,
  eskalierenFreigabe1AnAdmin,
  eskalierenFreigabe2AnAdmin,
  createSpesenPosition,
  getJobById,
  setQrDaten,
} from '../../src/db/jobsRepo.js';
import { kreditorMitIban } from '../helpers/kreditor.js';
import { setBerechtigungenForPerson } from '../../src/db/personBerechtigungenRepo.js';
import { listFreigabenByJob } from '../../src/db/freigabenRepo.js';
import { loadCurrentPerson, requireLogin } from '../../src/middleware/roles.js';
import { loadNavFlags } from '../../src/middleware/nav.js';
import { createPoolPageRouter } from '../../src/routes/poolPage.js';
import { divBereiche, ansichtPaare } from '../helpers/ansichtParitaet.js';
import { seedDefaults } from '../../src/db/adminConfigRepo.js';

function buildTestApp(db, mailer = { async sendMail() {} }) {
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
  const csrfProtection = (req, res, next) => {
    if (req.body?._csrf === 'valid-token') return next();
    return res.status(403).send('invalid csrf');
  };
  app.use((req, res, next) => {
    res.locals.csrfToken = 'valid-token';
    next();
  });
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/pool', requireLogin(), createPoolPageRouter({ db, config, mailer, csrfProtection }));
  return app;
}

function seedBuchhaltungPerson(db, id = '50') {
  upsertPerson(db, { id, vorname: 'Buch', nachname: 'Halter', email: `${id}@example.org`, gruppen: ['10'], loggedInNow: true });
}

function seedPortalAdminPerson(db, id = '99') {
  upsertPerson(db, { id, vorname: 'Admina', nachname: 'Portal', email: `${id}@example.org`, gruppen: ['20'], loggedInNow: true });
}

test('GET /pool returns 401 without a session', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/pool');
  assert.equal(res.status, 401);
  db.close();
});

test('GET /pool carries a viewport meta tag and wraps the Pool table in table-responsive', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.match(res.text, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(res.text, /<div class="table-responsive">/);
  db.close();
});

test('GET /pool renders inside the shared centered container-xxl shell, matching every other page', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.match(res.text, /<div class="container-xxl">\s*<div class="portal-rahmen">/);
  assert.doesNotMatch(res.text, /container-fluid/);
  db.close();
});

test('GET /pool shows the reload button in the page header actions, not in a .portal-aktionen row', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  const kopf = res.text.match(/<main class="portal-inhalt">\s*<div class="seitenkopf">\s*<h1 class="seitenkopf-titel">Aufgaben<\/h1>\s*<div class="seitenkopf-aktionen">[\s\S]*?<\/div>/);
  assert.ok(kopf, 'expected the .seitenkopf with .seitenkopf-aktionen at the top of main');
  assert.match(res.text, /<nav class="portal-seitenleiste/, 'the sidebar replaces the old Menü dropdown');
  assert.match(kopf[0], /<a href="\/pool" class="btn btn-outline-secondary btn-sm" aria-label="Dashboard neu laden">/, 'reload button should be inside .seitenkopf-aktionen');
  assert.doesNotMatch(res.text, /class="portal-aktionen/, 'no .portal-aktionen row on /pool any more');
  assert.equal(res.text.split('aria-label="Dashboard neu laden"').length - 1, 1);
  db.close();
});

test('GET /pool shows the quelle and absender that n8n submitted with the job', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  createJob(db, {
    eingangAm: '2026-08-15T08:00:00.000Z',
    quelle: 'lieferant',
    absender: 'buchhaltung@lieferant.example',
    dateiname: 'rechnung.pdf',
    pdfPfad: '/tmp/a.pdf',
  });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, /Lieferant/);
  assert.match(res.text, /buchhaltung@<wbr>lieferant\.example/);
  db.close();
});

test('GET /pool shows the Kreditor (Lieferant) name in its own column, and an em dash when unset', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const zugewiesenId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'mit-kreditor.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '50' WHERE id = ?").run(zugewiesenId);
  updateKontierungMetadaten(db, zugewiesenId, { absender: null, betrag: null, zahlungsziel: null, rechnungsnummer: null, lieferant: 'ACME Grosshandel', kreditorId: null });
  createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'ohne-kreditor.pdf', pdfPfad: '/tmp/b.pdf' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, /<th>Lieferant<\/th>/);
  assert.doesNotMatch(res.text, /<th>Kreditor<\/th>/);
  assert.match(res.text, /ACME Grosshandel/);
  db.close();
});

test('GET /pool shows an em dash for absender when n8n did not submit one', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, /Scanner/);
  assert.match(res.text, /—/);
  db.close();
});

test('GET /pool returns 200 for a logged-in person without the buchhaltung or portal-admin group, but hides the Pool section', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '77', vorname: 'Frei', nachname: 'Geber', email: 'a@example.org', gruppen: [], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '77');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /<h2 class="h5 mt-4">Pool <span class="abschnitt-zahl"/);
  // No jobs exist anywhere for this person — every section is empty, so the dashboard shows
  // the summary empty-state instead of a heading with nothing under it.
  assert.doesNotMatch(res.text, /Meine offenen Kontierungen/);
  assert.match(res.text, /Alles erledigt\./);
  db.close();
});

test('GET /pool shows the "Zeitstempel prüfen" sidebar item even for a logged-in person with no group membership at all', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '77', vorname: 'Frei', nachname: 'Geber', email: 'a@example.org', gruppen: [], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '77');
  assert.equal(res.status, 200);
  const seitenleiste = res.text.match(/<nav class="portal-seitenleiste[\s\S]*?<\/nav>/);
  assert.ok(seitenleiste, 'the sidebar itself must be shown, not just role-gated');
  assert.match(seitenleiste[0], /href="\/zeitstempel-pruefen"[\s\S]*?<span class="portal-label">Zeitstempel prüfen<\/span>/);
  db.close();
});

test('GET /pool lists an unzugewiesen job in the Pool section with a thumbnail src and preview URL', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  setThumbnailPfad(db, id, '/tmp/a-thumb.png');
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`/downloads/${id}/thumbnail`));
  // EJS's <%= %> HTML-escapes output, so the "&" between query params is rendered as "&amp;"
  // in the actual page source — this asserts the real escaped form, not the raw URL string.
  assert.match(res.text, /\/downloads\/\d+\?expires=\d+&amp;signature=[0-9a-f]{64}/);
  assert.match(res.text, new RegExp(`data-job-id="${id}"`));
  db.close();
});

test('GET /pool zeigt den Beleg in Liste und Kacheln nur als Nummer, ohne Dateiname (Version 1.4.11)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'scan_0042.pdf', pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  const paare = ansichtPaare(res.text);
  assert.ok(paare.length > 0, 'Pool-Liste wird angezeigt');
  for (const { tabelle, kacheln } of paare) {
    for (const bereich of [tabelle, kacheln]) {
      assert.match(bereich, new RegExp(`title="Belegnummer">#${id}<`));
      assert.doesNotMatch(bereich, /scan_0042\.pdf/);
    }
  }
  db.close();
});

test('GET /pool shows the fallback placeholder instead of an <img> for a job with no thumbnail', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'ohne-thumbnail.pdf', pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, /Keine Vorschau/);
  assert.doesNotMatch(res.text, new RegExp(`/downloads/${id}/thumbnail`));
  db.close();
});

test('GET /pool lists a job assigned to the current person under "Meine offenen Kontierungen"', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'zu-kontieren.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '50');
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`/kontierung/${id}`));
  assert.match(res.text, new RegExp(`id="kontierung-row-${id}"`));
  assert.match(res.text, />Kontieren</);
  db.close();
});

test('GET /pool shows an "In den Pool legen" button next to Kontieren, posting to the existing zurueck-in-pool route', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'zu-kontieren.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, id, '50');
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`action="/kontierung/${id}/zurueck-in-pool"`));
  assert.match(res.text, />In den Pool legen</);
  db.close();
});

test('GET /pool shows an em dash for Konto when a Pool job has not been kontiert yet', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  // Konto-Zelle (direkt vor der Betrag-Zelle) zeigt einen Strich.
  assert.match(res.text, /<td>—<\/td>\s*<td class="text-end text-nowrap betrag">/);
  db.close();
});

test('GET /pool shows a "Hinweis: <Konto>" label for a Pool job released with a hinweis_konto_id', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber', email: 'f1@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Stellvertreter', nachname: 'Eins', email: 's1@example.org', gruppen: ['10'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '4200', bezeichnung: 'Kinderbereich', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '1', stellvertreter2Id: '2' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'brack@example.com', dateiname: 'brack.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare('UPDATE jobs SET hinweis_konto_id = ? WHERE id = ?').run(kontoId, id);
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, /Hinweis: 4200 — Kinderbereich/);
  db.close();
});

test('GET /pool lists a job awaiting this person\'s Freigabe 2 under "Meine Freigaben"', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  for (const id of ['1', '2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '50', stellvertreter2Id: '3' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'freizugeben.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(id);
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`/freigabe2/${id}`));
  assert.match(res.text, new RegExp(`id="freigabe2-row-${id}"`));
  assert.match(res.text, />Freigeben</);
  db.close();
});

test('GET /pool lists a job the current person can rework under "Meine abgelehnten Rechnungen"', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  for (const id of ['1', '2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '50', stellvertreter1Id: '1', freigeber2Id: '2', stellvertreter2Id: '3' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'abgelehnt.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2', zugewiesen_an = '50' WHERE id = ?").run(id);
  ablehnenJob(db, id, { abgelehntVon: '2', grund: 'Falsches Konto' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`/abgelehnt/${id}`));
  assert.match(res.text, new RegExp(`id="abgelehnt-row-${id}"`));
  assert.match(res.text, />Ansehen</);
  db.close();
});

test('GET /pool lists a job escalated to the Portal-Admin group at Freigabe 1 under "An Portal-Admin eskalierte Kontierungen", with a link to /kontierung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedPortalAdminPerson(db);
  for (const id of ['1', '2']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '1', stellvertreter2Id: '2' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'eskaliert.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '2' WHERE id = ?").run(id);
  eskalierenFreigabe1AnAdmin(db, id, { eskaliertVon: '2', grund: 'Auch befangen' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.match(res.text, /An Superadmin eskalierte Kontierungen/);
  assert.match(res.text, new RegExp(`/kontierung/${id}`));
  assert.match(res.text, new RegExp(`id="admin-eskalation-kontierung-row-${id}"`));
  db.close();
});

test('GET /pool lists a job escalated to the Portal-Admin group at Freigabe 2 under "An Portal-Admin eskalierte Freigaben", with a link to /freigabe2', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedPortalAdminPerson(db);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'eskaliert2.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2' WHERE id = ?").run(id);
  eskalierenFreigabe2AnAdmin(db, id, { eskaliertVon: '4', grund: 'Auch befangen' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.match(res.text, /An Superadmin eskalierte Freigaben/);
  assert.match(res.text, new RegExp(`/freigabe2/${id}`));
  assert.match(res.text, new RegExp(`id="admin-eskalation-freigabe-row-${id}"`));
  db.close();
});

test('GET /pool hides the admin-escalation sections entirely for a non-Portal-Admin', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /An Superadmin eskalierte/);
  db.close();
});

test('GET /pool re-fetches a fresh signed URL via /downloads/:jobId/refresh-url on thumbnail click, instead of only reusing the one baked in at render time', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  setThumbnailPfad(db, id, '/tmp/a-thumb.png');
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`data-job-id="${id}"`));
  assert.match(res.text, /fetch\(`\/downloads\/\$\{img\.dataset\.jobId\}\/refresh-url`\)/);
  db.close();
});

test('GET /pool wires the thumbnail preview through the PDF.js viewer, not the raw download URL', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung.pdf', pdfPfad: '/tmp/a.pdf' });
  setThumbnailPfad(db, id, '/tmp/a-thumb.png');
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, /new URL\(relativeUrl, window\.location\.origin\)\.href/);
  assert.match(res.text, /'\/vendor\/pdfjs\/web\/viewer\.html\?file=' \+ encodeURIComponent\(absoluteUrl\)/);
  db.close();
});

test('GET /pool renders the footer', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, /<footer/);
  db.close();
});

test('GET /pool hides the "Meine abgelehnten Rechnungen" section entirely when this person has no abgelehnt jobs', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /Meine abgelehnten Rechnungen/);
  // No jobs exist anywhere for this person either — every section is empty.
  assert.match(res.text, /Alles erledigt\./);
  db.close();
});

test('GET /pool shows a Spesen-Freigabe1 job under "Meine offenen Spesen-Freigaben" with a Prüfen link to /spesen-freigabe1', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  upsertPerson(db, { id: '60', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  for (const id of ['51', '52', '53']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [] });
  }
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '50', stellvertreter1Id: '51', freigeber2Id: '52', stellvertreter2Id: '53' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '60', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '60', kontoId, betrag: '10.00', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '50', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.match(res.text, /Meine offenen Spesen-Freigaben/);
  assert.match(res.text, /href="\/spesen-freigabe1\/\d+"/);
  db.close();
});

test('GET /pool no longer shows a "Meine Spesen" section — it moved to its own page at /meine-spesen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  upsertPerson(db, { id: '60', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  for (const id of ['51', '52', '53']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [] });
  }
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '50', stellvertreter1Id: '51', freigeber2Id: '52', stellvertreter2Id: '53' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '60', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '60', kontoId, betrag: '10.00', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '50', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '60');
  assert.doesNotMatch(res.text, /<h2[^>]*>\s*Meine Spesen\b/);
  assert.doesNotMatch(res.text, /Taxi/);
  assert.match(res.text, /href="\/meine-spesen"/);
  db.close();
});

test('GET /pool shows "Alles erledigt" when the only thing for this person is a Spesen submission, since that now lives on its own page', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  upsertPerson(db, { id: '60', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  for (const id of ['51', '52', '53']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [] });
  }
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '50', stellvertreter1Id: '51', freigeber2Id: '52', stellvertreter2Id: '53' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '60', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '60', kontoId, betrag: '10.00', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '50', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '60');
  assert.match(res.text, /Alles erledigt\./);
  db.close();
});

test('GET /pool shows an admin-escalated Spesen position under a Superadmin-only section linking to /spesen-freigabe1', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedPortalAdminPerson(db, '99');
  upsertPerson(db, { id: '50', vorname: 'Frei', nachname: 'Geber1', email: 'f1@example.org', gruppen: [] });
  upsertPerson(db, { id: '60', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  for (const id of ['51', '52', '53']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [] });
  }
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '50', stellvertreter1Id: '51', freigeber2Id: '52', stellvertreter2Id: '53' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '60', eingereichtAm: '2026-08-31T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-08-31T08:00:00.000Z', eingereichtVon: '60', kontoId, betrag: '10.00', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '50', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  eskalierenFreigabe1AnAdmin(db, jobId, { eskaliertVon: '50', grund: 'Befangen' });
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '99');
  assert.match(res.text, /An Superadmin eskalierte Spesen-Freigaben/);
  assert.match(res.text, new RegExp(`href="/spesen-freigabe1/${jobId}"`));
  db.close();
});

test('POST /pool/:id/zuweisen returns 403 for a Buchhaltung person without the pool_zuweisen permission', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  const app = buildTestApp(db);
  const res = await request(app).post(`/pool/${jobId}/zuweisen`).set('x-test-person-id', '50').type('form').send({ _csrf: 'valid-token', personId: '1' });
  assert.equal(res.status, 403);
  db.close();
});

test('POST /pool/:id/zuweisen assigns the job to the chosen person, logs a freigaben entry and sends a mail', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  }
  createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });

  const mailer = { sent: [], async sendMail(mail) { this.sent.push(mail); } };
  const app = buildTestApp(db, mailer);
  const res = await request(app).post(`/pool/${jobId}/zuweisen`).set('x-test-person-id', '50').type('form').send({ _csrf: 'valid-token', personId: '1' });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { id: jobId, status: 'zugewiesen' });
  const job = getJobById(db, jobId);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.zugewiesen_an, '1');
  assert.equal(listFreigabenByJob(db, jobId).some((f) => f.rolle === 'pool_zuweisung'), true);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p1@example.org');
  db.close();
});

test('POST /pool/:id/zuweisen rejects a Spesen-position job with 409 even when its status is unzugewiesen (never reachable via the UI, defense in depth)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  }
  upsertPerson(db, { id: '60', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [] });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '60', eingereichtAm: '2026-09-06T08:00:00.000Z', titel: null });
  const jobId = createSpesenPosition(db, {
    eingangAm: '2026-09-06T08:00:00.000Z', eingereichtVon: '60', kontoId, betrag: '10.00', auslageDatum: '2026-08-20',
    beschreibung: 'Taxi', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf', thumbnailPfad: null, spesenabrechnungId,
    zugewiesenAn: '1', freigabe1EskaliertVon: null, freigabe1Eskalationsgrund: null,
  });
  // createSpesenPosition always starts a position as 'zugewiesen' -- force it to 'unzugewiesen'
  // to simulate a hand-crafted request against the one status check the route otherwise has.
  db.prepare("UPDATE jobs SET status = 'unzugewiesen' WHERE id = ?").run(jobId);

  const app = buildTestApp(db);
  const res = await request(app).post(`/pool/${jobId}/zuweisen`).set('x-test-person-id', '50').type('form').send({ _csrf: 'valid-token', personId: '1' });
  assert.equal(res.status, 409);
  db.close();
});

test('POST /pool/:id/zuweisen rejects a personId that has no Freigeber-role on any active Konto', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  }
  createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  upsertPerson(db, { id: '99', vorname: 'Ohne', nachname: 'Rolle', email: 'ohne@example.org', gruppen: [], loggedInNow: false });
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });

  const app = buildTestApp(db);
  const res = await request(app).post(`/pool/${jobId}/zuweisen`).set('x-test-person-id', '50').type('form').send({ _csrf: 'valid-token', personId: '99' });
  assert.equal(res.status, 400);
  db.close();
});

test('GET /pool shows the An-Person-senden form on Pool rows for a pool_zuweisen holder, not for a plain Buchhaltung person', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  }
  createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });

  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  // The rendered <form> carries several Bootstrap utility classes alongside "zuweisen-form"
  // (e.g. class="zuweisen-form d-inline-flex gap-1 ..."), so match on the class token itself
  // rather than requiring it to be the sole class in the attribute.
  assert.match(res.text, /class="zuweisen-form\b/);
  assert.match(res.text, /Person1 Muster/);

  seedBuchhaltungPerson(db, '51');
  const resOhneRecht = await request(app).get('/pool').set('x-test-person-id', '51');
  assert.doesNotMatch(resOhneRecht.text, /class="zuweisen-form\b/);
  db.close();
});

test('GET /pool wires the Beanspruchen error fallback to the button\'s own row, not a reconstructed pool-row-<id> lookup, so it also works for Rückläufer rows', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET pool_rueckgesendet_bemerkung = 'Falsche Person, bitte prüfen' WHERE id = ?").run(jobId);

  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  // The row that .beanspruchen-btn's error fallback needs to replace is id'd `ruecklaeufer-row-<id>`
  // here (not `pool-row-<id>`), since this job is a Rückläufer — the handler must look it up via
  // the clicked button's own row rather than reconstructing a pool-specific id string.
  assert.match(res.text, new RegExp(`id="ruecklaeufer-row-${jobId}"`));
  // Since the tile view (Task 7) the container is the row or the tile, both marked data-job-container.
  assert.match(res.text, /const container = btn\.closest\('\[data-job-container\]'\);/);
  assert.match(res.text, new RegExp(`id="ruecklaeufer-row-${jobId}" data-job-container`));
  assert.doesNotMatch(res.text, /document\.getElementById\(`pool-row-\$\{id\}`\)/);
  db.close();
});

test('GET /pool includes the Rückläufer section only for a person with pool_zuweisen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db, '50');
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  const jobId = createJob(db, { eingangAm: '2026-09-06T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET pool_rueckgesendet_bemerkung = 'Falsche Person, bitte prüfen' WHERE id = ?").run(jobId);

  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.match(res.text, /Falsche Person, bitte prüfen/);

  seedBuchhaltungPerson(db, '51');
  const resOhneRecht = await request(app).get('/pool').set('x-test-person-id', '51');
  assert.doesNotMatch(resOhneRecht.text, /Falsche Person, bitte prüfen/);
  db.close();
});

test('assigning a Pool Beleg to a person on active Ferienmodus also mails their Stellvertreter', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = { sent: [], async sendMail(mail) { this.sent.push(mail); } };
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  seedBuchhaltungPerson(db, '50');
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });
  const app = buildTestApp(db, mailer);
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'lieferant', absender: 'x@example.org', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });

  const res = await request(app).post(`/pool/${jobId}/zuweisen`).set('x-test-person-id', '50').type('form').send({ _csrf: 'valid-token', personId: '1' });
  assert.equal(res.status, 200);

  const zuweisungsMails = mailer.sent.filter((m) => /zur Kontierung zugewiesen/.test(m.text));
  assert.ok(zuweisungsMails.some((m) => m.to === 'p1@example.org'));
  assert.ok(zuweisungsMails.some((m) => m.to === 'p2@example.org'));
  db.close();
});

test('poolPage: In-den-Pool-Knopf ohne JS bleibt Formular', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'k.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'zugewiesen', zugewiesen_an = '50' WHERE id = ?").run(id);
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  const m = res.text.match(new RegExp(`<form method="post" action="/kontierung/${id}/zurueck-in-pool"[^>]*>([\\s\\S]*?)</form>`));
  assert.ok(m, 'Formular mit POST-action vorhanden');
  assert.match(m[1], /name="_csrf" value="valid-token"/);
  assert.match(m[1], new RegExp(`data-zurueck-in-pool="${id}"`));
  assert.match(res.text, /id="zurueck-in-pool-modal"/);
  db.close();
});

test('poolPage: ohne eigene Kontierungen kein Pool-Dialog', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const app = buildTestApp(db);
  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.doesNotMatch(res.text, /id="zurueck-in-pool-modal"/);
  db.close();
});

function seedFreigabeJob(db, betrag) {
  seedBuchhaltungPerson(db, '50');
  for (const id of ['1', '2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '50', stellvertreter2Id: '3' });
  const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'freizugeben.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, id, kontoId);
  db.prepare("UPDATE jobs SET status = 'freigabe2', betrag = ? WHERE id = ?").run(betrag, id);
  return id;
}

test('pool: Abschnitt zeigt Anzahl', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedFreigabeJob(db, '123.45');
  const res = await request(buildTestApp(db)).get('/pool').set('x-test-person-id', '50');
  assert.match(res.text, /Meine Freigaben <span class="abschnitt-zahl">1<\/span>/);
  db.close();
});

test('pool: Betrag in Tabelle und Kachel', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedFreigabeJob(db, '123.45');
  const res = await request(buildTestApp(db)).get('/pool').set('x-test-person-id', '50');
  const tabelle = divBereiche(res.text, 'ansicht-tabelle').join('');
  const kacheln = divBereiche(res.text, 'ansicht-kacheln').join('');
  assert.match(tabelle, /<th[^>]*>Betrag<\/th>/);
  assert.match(tabelle, /<td class="text-end text-nowrap betrag">123\.45<\/td>/);
  assert.match(kacheln, /<dt>Betrag<\/dt><dd class="betrag">123\.45<\/dd>/);
  db.close();
});

test('pool: Spalte heisst Lieferant', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedFreigabeJob(db, null);
  const res = await request(buildTestApp(db)).get('/pool').set('x-test-person-id', '50');
  assert.match(res.text, /<th>Lieferant<\/th>/);
  assert.doesNotMatch(res.text, /<th>Kreditor<\/th>/);
  assert.match(res.text, /<td class="text-end text-nowrap betrag">—<\/td>/);
  db.close();
});

test('GET /pool: Aufgabenzähler im Menü stimmt mit zaehleOffeneAufgaben überein (Summe aus den Seitenlisten)', async () => {
  const { zaehleOffeneAufgaben } = await import('../../src/services/aufgabenZaehler.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  for (const name of ['a', 'b', 'c']) {
    const id = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: `${name}.pdf`, pdfPfad: `/tmp/${name}.pdf` });
    claimJob(db, id, '50');
  }
  const erwartet = zaehleOffeneAufgaben(db, '50');
  assert.equal(erwartet, 3);
  const res = await request(buildTestApp(db)).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`portal-zaehler">${erwartet}<`));
  db.close();
});

test('GET /pool zeigt Rechnungsnummer, Lieferant (QR-IBAN) und Betrag schon vor der Kontierung; nur KI-Werte rot', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  kreditorMitIban(db, { name: 'IBAN Treffer AG', iban: 'CH4431999123000889012' });
  const mitQr = createJob(db, { eingangAm: '2026-11-19T08:00:00.000Z', quelle: 'lieferant', absender: 'x@example.ch', dateiname: 'r.pdf', pdfPfad: '/tmp/r.pdf', rechnungsnummer: 'RE-2026-0042', betragVorschlag: '99.90' });
  setQrDaten(db, mitQr, { qrIban: 'CH4431999123000889012', qrBetrag: '120.00' });
  const ohneQr = createJob(db, { eingangAm: '2026-11-19T09:00:00.000Z', quelle: 'lieferant', absender: 'y@example.ch', dateiname: 's.pdf', pdfPfad: '/tmp/s.pdf', betragVorschlag: '55.00' });
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  assert.equal(res.status, 200);
  const zeile = (id) => {
    const start = res.text.indexOf(`id="pool-row-${id}"`);
    return res.text.slice(start, res.text.indexOf('</tr>', start));
  };
  // QR-Daten sind verlässlich: Lieferant zur QR-IBAN und QR-Betrag ohne Markierung.
  assert.match(zeile(mitQr), /<td>IBAN Treffer AG<\/td>/);
  assert.match(zeile(mitQr), /betrag">120\.00<\/td>/);
  assert.doesNotMatch(zeile(mitQr), /99\.90/, 'QR-Betrag hat Vorrang vor dem Upload-Betrag');
  // KI-Werte aus dem Upload: rot markiert.
  assert.match(zeile(mitQr), /class="wert-erkannt"[^>]*>RE-2026-0042/);
  assert.match(zeile(ohneQr), /class="wert-erkannt"[^>]*>55\.00/);
  assert.match(res.text, /<th>Rechnungsnr\.<\/th>/);
  db.close();
});

test('GET /pool zeigt den Lieferanten aus der Zuweisungsregel ohne Ungeprüft-Markierung', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const id = createJob(db, { eingangAm: '2026-11-19T08:00:00.000Z', quelle: 'lieferant', absender: 'x@example.ch', dateiname: 'r.pdf', pdfPfad: '/tmp/r.pdf' });
  db.prepare("UPDATE jobs SET lieferant = 'Regel AG' WHERE id = ?").run(id);
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  const zeile = res.text.slice(res.text.indexOf(`id="pool-row-${id}"`), res.text.indexOf('</tr>', res.text.indexOf(`id="pool-row-${id}"`)));
  assert.match(zeile, /<td>Regel AG<\/td>/);
  db.close();
});

test('GET /pool: keine eigene Absender-Spalte; Absender klein in der Lieferanten-Zelle nur ohne bekannten Lieferanten', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const ohne = createJob(db, { eingangAm: '2026-11-19T08:00:00.000Z', quelle: 'lieferant', absender: 'rechnung@unbekannt.example', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  const mit = createJob(db, { eingangAm: '2026-11-19T09:00:00.000Z', quelle: 'lieferant', absender: 'rechnung@regel.example', dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  db.prepare("UPDATE jobs SET lieferant = 'Regel AG' WHERE id = ?").run(mit);
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  const zeile = (id) => {
    const start = res.text.indexOf(`id="pool-row-${id}"`);
    return res.text.slice(start, res.text.indexOf('</tr>', start));
  };
  assert.doesNotMatch(res.text, /<th>Absender<\/th>/);
  assert.match(zeile(ohne), /<td><small class="text-body-secondary absender-angabe" title="Absender">rechnung@<wbr>unbekannt\.example<\/small><\/td>/);
  assert.match(zeile(mit), /<td>Regel AG<\/td>/);
  assert.doesNotMatch(zeile(mit), /rechnung@regel\.example/);
  db.close();
});

test('GET /pool Kacheln: keine Absender-Zeile; Absender klein statt Lieferant nur ohne bekannten Lieferanten (wie Tabelle)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  const ohne = createJob(db, { eingangAm: '2026-11-19T08:00:00.000Z', quelle: 'lieferant', absender: 'rechnung@unbekannt.example', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  const mit = createJob(db, { eingangAm: '2026-11-19T09:00:00.000Z', quelle: 'lieferant', absender: 'rechnung@regel.example', dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  db.prepare("UPDATE jobs SET lieferant = 'Regel AG' WHERE id = ?").run(mit);
  const app = buildTestApp(db);

  const res = await request(app).get('/pool').set('x-test-person-id', '50');
  const kachel = (id) => {
    const start = res.text.indexOf(`id="pool-kachel-${id}"`);
    return res.text.slice(start, res.text.indexOf('</dl>', start));
  };
  assert.doesNotMatch(kachel(mit), /<dt>Absender<\/dt>/);
  assert.doesNotMatch(kachel(mit), /rechnung@regel\.example/);
  assert.match(kachel(mit), /<div class="fw-semibold text-break">Regel AG/);
  assert.match(kachel(ohne), /<small class="text-body-secondary absender-angabe" title="Absender">rechnung@<wbr>unbekannt\.example<\/small>/);
  assert.doesNotMatch(kachel(ohne), /<dt>Absender<\/dt>/);
  db.close();
});

test('Gestaltung: pool rows use quiet buttons, a labelled person select and explain the Pool', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  seedBuchhaltungPerson(db);
  setBerechtigungenForPerson(db, '50', ['pool_zuweisen']);
  const id = createJob(db, { eingangAm: '2026-11-19T08:00:00.000Z', quelle: 'lieferant', absender: 'rechnung@unbekannt.example', dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  const res = await request(buildTestApp(db)).get('/pool?ansicht=tabelle').set('x-test-person-id', '50');
  assert.match(res.text, new RegExp(`class="beanspruchen-btn btn btn-outline-primary btn-sm" data-job-id="${id}"`));
  assert.doesNotMatch(res.text, /beanspruchen-btn btn btn-primary/);
  assert.match(res.text, /Belege, die noch niemandem zugeteilt sind\. Mit «Beanspruchen» übernimmst du einen Beleg/);
  assert.match(/<select[^>]*name="personId"[^>]*>/.exec(res.text)[0], new RegExp(`aria-label="Beleg #${id} an Person senden"`));
  db.close();
});
