import { test } from 'node:test';
import { kreditorOhneIbanPflicht } from '../../helpers/kreditor.js';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../../../src/db/index.js';
import { createJob, getJobById, setThumbnailPfad, updateKontierungMetadaten, setQrDaten, createSplitJob, markGruppeExportiert, createSpesenPosition } from '../../../src/db/jobsRepo.js';
import { requireApiKey } from '../../../src/middleware/apiKey.js';
import { createN8nJobsRouter } from '../../../src/routes/n8n/jobs.js';
import { buildPdfFixture, buildTextlosesPdfFixture, buildVerschluesseltesPdfFixture, buildSeitenlosesPdfFixture } from '../../helpers/pdfFixture.js';
import { setConfigValue, seedDefaults } from '../../../src/db/adminConfigRepo.js';
import { upsertPerson } from '../../../src/db/personenRepo.js';
import { createKonto } from '../../../src/db/kontenRepo.js';
import { createSpesenabrechnung } from '../../../src/db/spesenabrechnungenRepo.js';
import { setupMockChurchTools } from '../../helpers/mockChurchTools.js';
import { createKreditkarte } from '../../../src/db/kreditkartenRepo.js';
import { listFreigabenByJob } from '../../../src/db/freigabenRepo.js';
import { freigabeSnapshotsFuerTest, setzeFreigabeSnapshot } from '../../helpers/freigabeSnapshot.js';

// Ein echtes, verarbeitbares PDF -- die frühere "%PDF"-Attrappe war kein gültiges Dokument und wird
// seit der Eingangsprüfung (services/pdfEingang.js) zu Recht abgewiesen.
const PDF_BYTES = await buildPdfFixture(['Testrechnung']);

function buildTestApp(db, config, mailer) {
  const app = express();
  app.use('/api/n8n/jobs', requireApiKey(config), createN8nJobsRouter({ db, config, mailer }));
  return app;
}

function createStubMailer() {
  const sent = [];
  return { sent, async sendMail(mail) { sent.push(mail); } };
}

function testConfig(jobsDir) {
  return { n8nApiKey: 'n8n-key', jobsDir, downloadSigningSecret: 'test-secret' };
}

test('POST /api/n8n/jobs without a valid API key returns 401 and creates nothing', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 401);
  db.close();
});

test('POST /api/n8n/jobs with a valid PDF and API key creates a job', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'unzugewiesen');
  const job = getJobById(db, res.body.id);
  assert.equal(job.dateiname, 'scan.pdf');
  assert.equal(job.quelle, 'scanner');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs submitting the exact same PDF bytes twice returns the original job instead of creating a duplicate', async () => {
  const { mkdtempSync, rmSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const first = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });
  assert.equal(first.status, 201);

  const retry = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(retry.status, 200);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(retry.body.duplikat, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1, 'no second job row should have been created');
  assert.equal(readdirSync(jobsDir).filter((name) => name.endsWith('.pdf')).length, 1, 'no second PDF file should have been written to disk');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs with different PDF bytes (even with identical metadata) creates a separate job', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const first = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  const second = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', await buildPdfFixture(['Ein anderes Dokument']), { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(second.status, 201);
  assert.notEqual(second.body.id, first.body.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 2);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs speichert optionale Rechnungsnummer und Zahlungsziel (z. B. von einem KI-Auslesen)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'lieferant')
    .field('dateiname', 'rechnung.pdf')
    .field('rechnungsnummer', ' RE-2026-0042 ')
    .field('zahlungsziel', '2026-12-31')
    .field('betrag', '1234,50')
    .attach('pdf', PDF_BYTES, { filename: 'rechnung.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.rechnungsnummer, 'RE-2026-0042');
  assert.equal(job.zahlungsziel, '2026-12-31');
  // Nur als Vorschlag gespeichert: der kontierte Betrag bleibt leer bis zur Kontierung.
  assert.equal(job.betrag_vorschlag, '1234.50');
  assert.equal(job.betrag, null);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs verwirft ungültige Rechnungsnummer/Zahlungsziel still und legt den Job trotzdem an', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'lieferant')
    .field('dateiname', 'rechnung.pdf')
    .field('rechnungsnummer', 'X'.repeat(500))
    .field('zahlungsziel', '31.12.2026')
    .field('betrag', "1'234.50")
    .attach('pdf', PDF_BYTES, { filename: 'rechnung.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.rechnungsnummer, null);
  assert.equal(job.zahlungsziel, null);
  assert.equal(job.betrag_vorschlag, null);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs stores a valid eingang_am, normalized to ISO', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .field('eingang_am', '2026-08-15T08:00:00.000Z')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.eingang_am, '2026-08-15T08:00:00.000Z');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs rejects a malformed eingang_am, creates nothing', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .field('eingang_am', 'nicht-ein-datum')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /eingang_am/);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

async function eingangMit(felder) {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  let req = request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key');
  for (const [name, wert] of Object.entries({ quelle: 'lieferant', dateiname: 'scan.pdf', ...felder })) {
    for (const einzel of [].concat(wert)) req = req.field(name, einzel);
  }
  const res = await req.attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });
  const job = res.status === 201 ? getJobById(db, res.body.id) : null;
  const anzahl = db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n;
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
  return { res, job, anzahl };
}

test('M6: POST /api/n8n/jobs kürzt einen überlangen Dateinamen auf 200 Zeichen und behält die Endung', async () => {
  const { res, job } = await eingangMit({ dateiname: `${'x'.repeat(5000)}.pdf` });
  assert.equal(res.status, 201, 'der Beleg geht nicht verloren');
  assert.equal(job.dateiname.length, 200);
  assert.match(job.dateiname, /^x+….pdf$/);
});

test('M6: POST /api/n8n/jobs kürzt einen überlangen Absender auf 320 Zeichen', async () => {
  const { res, job } = await eingangMit({ absender: `${'a'.repeat(100000)}@lieferant.example` });
  assert.equal(res.status, 201);
  assert.equal(job.absender.length, 320);
});

test('M6: POST /api/n8n/jobs lässt normale Namen und Absender unverändert', async () => {
  const { job } = await eingangMit({ dateiname: 'Rechnung 2026-118.pdf', absender: 'Muster AG <rechnung@muster.example>' });
  assert.equal(job.dateiname, 'Rechnung 2026-118.pdf');
  assert.equal(job.absender, 'Muster AG <rechnung@muster.example>');
});

test('M6: POST /api/n8n/jobs lehnt mehrfach gesendete Felder ab (400 als JSON), nichts wird angelegt', async () => {
  const { res, anzahl } = await eingangMit({ dateiname: ['a.pdf', 'b.pdf'] });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /dateiname/);
  const zwei = await eingangMit({ absender: ['a@x.example', 'b@x.example'] });
  assert.equal(zwei.res.status, 400);
  assert.match(zwei.res.body.error, /absender/);
  assert.equal(anzahl + zwei.anzahl, 0);
});

test('Niedrig: POST /api/n8n/jobs lehnt ein Eingangsdatum in der Zukunft oder aus grauer Vorzeit ab', async () => {
  const zukunft = await eingangMit({ eingang_am: '2099-01-01T00:00:00.000Z' });
  assert.equal(zukunft.res.status, 400);
  assert.match(zukunft.res.body.error, /eingang_am liegt in der Zukunft/);
  const vorzeit = await eingangMit({ eingang_am: '1970-01-01T00:00:00.000Z' });
  assert.equal(vorzeit.res.status, 400);
  assert.match(vorzeit.res.body.error, /eingang_am liegt mehr als fünf Jahre zurück/);
  assert.equal(zukunft.anzahl + vorzeit.anzahl, 0);
  const gestern = await eingangMit({ eingang_am: new Date(Date.now() - 86_400_000).toISOString() });
  assert.equal(gestern.res.status, 201);
});

test('POST /api/n8n/jobs rejects a file that is not a real PDF, creates nothing', async () => {
  const { mkdtempSync, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'fake.pdf')
    .attach('pdf', Buffer.from('not a pdf'), { filename: 'fake.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 400);
  assert.equal(readdirSync(jobsDir).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs rejects an invalid quelle value', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'irgendwas')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 400);
  db.close();
});

test('POST /api/n8n/jobs rejects a PDF larger than 20 MB, creates nothing', async () => {
  const { mkdtempSync, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const oversized = Buffer.alloc(20 * 1024 * 1024 + 1, 0x25);

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'huge.pdf')
    .attach('pdf', oversized, { filename: 'huge.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /20 MB/);
  assert.equal(readdirSync(jobsDir).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs rejects a request missing dateiname, creates nothing', async () => {
  const { mkdtempSync, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 400);
  assert.equal(readdirSync(jobsDir).length, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs applies Zuweisungsregel matching and reports the resulting status', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { upsertPerson } = await import('../../../src/db/personenRepo.js');
  const { createKonto } = await import('../../../src/db/kontenRepo.js');
  const { createKreditor } = await import('../../../src/db/kreditorenRepo.js');
  const { createZuweisungsregel } = await import('../../../src/db/zuweisungsregelnRepo.js');

  const db = openDatabase(':memory:');
  seedDefaults(db);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  createZuweisungsregel(db, { absenderMuster: 'lieferant.ch', kreditorId });

  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'lieferant')
    .field('absender', 'rechnungen@lieferant.ch')
    .field('dateiname', 'rechnung.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'rechnung.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'zugewiesen');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

function seedAbgeschlossenJobWithFile(db, jobsDir) {
  const pdfPfad = join(jobsDir, `seed-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  writeFileSync(pdfPfad, PDF_BYTES);
  const id = createJob(db, { eingangAm: '2026-08-14T10:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'a.pdf', pdfPfad });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(id);
  return { id, pdfPfad };
}

// Mirrors listAbholbereitJobs's eligibility gate for a Spesen position: status 'abgeschlossen'
// with aufgesplittet_von left NULL (createSpesenPosition never sets it) — same as
// seedAbgeschlossenJobWithFile above, just via createSpesenPosition instead of createJob so the
// Spesen-only columns (eingereicht_von, auslage_datum, beschreibung) are populated.
function seedAbgeschlossenSpesenJob(db, jobsDir) {
  upsertPerson(db, { id: '60', vorname: 'Ein', nachname: 'Reicher', email: 'e@example.org', gruppen: [], loggedInNow: false });
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Reisespesen', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon: '60', eingereichtAm: '2026-08-20T08:00:00.000Z', titel: null });
  const pdfPfad = join(jobsDir, `spesen-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  writeFileSync(pdfPfad, PDF_BYTES);
  const id = createSpesenPosition(db, {
    // Deliberately different from auslageDatum below — proves rechnungsdatum (Einreichedatum)
    // tracks eingangAm, not auslage_datum (when the two coincide, a test can't tell them apart).
    eingangAm: '2026-08-25T08:00:00.000Z',
    eingereichtVon: '60',
    kontoId,
    betrag: '42.00',
    auslageDatum: '2026-08-20',
    beschreibung: 'Taxi',
    dateiname: 'taxi.pdf',
    pdfPfad,
    thumbnailPfad: null,
    spesenabrechnungId,
    zugewiesenAn: '1',
    freigabe1EskaliertVon: null,
    freigabe1Eskalationsgrund: null,
  });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(id);
  return { id, pdfPfad };
}

test('POST /api/n8n/jobs/:id/abholung-bestaetigen without a valid API key returns 401', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const res = await request(app).post('/api/n8n/jobs/1/abholung-bestaetigen');
  assert.equal(res.status, 401);
  db.close();
});

test('GET /api/n8n/jobs/abholbereit without a valid API key returns 401', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const res = await request(app).get('/api/n8n/jobs/abholbereit');
  assert.equal(res.status, 401);
  db.close();
});

test('GET /api/n8n/jobs/abholbereit returns an abgeschlossen job with a signed download URL, then omits it on an immediate second call', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const { id } = seedAbgeschlossenJobWithFile(db, jobsDir);

  await freigabeSnapshotsFuerTest(db);
  const firstRes = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.body.length, 1);
  assert.equal(firstRes.body[0].id, id);
  assert.match(firstRes.body[0].download_url, /^\/downloads\/\d+\?expires=\d+&signature=[0-9a-f]{64}$/);

  const secondRes = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(secondRes.body.length, 0);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit omits an abgeschlossen job without a Zeitstempel while a TSA is configured', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');

  seedAbgeschlossenJobWithFile(db, jobsDir);

  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 0);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit lists an abgeschlossen job once it has a Zeitstempel, while a TSA is configured', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');

  const { id } = seedAbgeschlossenJobWithFile(db, jobsDir);
  db.prepare('UPDATE jobs SET zeitstempel_gesetzt_am = ? WHERE id = ?').run('2026-08-21T09:00:00.000Z', id);

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].id, id);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit includes lieferant, rechnungsnummer, betrag and zahlungsziel for downstream Paperless/Bexio handoff', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const { id } = seedAbgeschlossenJobWithFile(db, jobsDir);
  updateKontierungMetadaten(db, id, {
    absender: 'lieferant@example.org',
    lieferant: 'Muster AG',
    rechnungsnummer: 'RE-2026-042',
    betrag: '123.45',
    zahlungsziel: '2026-09-01',
  });

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 200);
  assert.equal(res.body[0].lieferant, 'Muster AG');
  assert.equal(res.body[0].rechnungsnummer, 'RE-2026-042');
  assert.equal(res.body[0].betrag, '123.45');
  assert.equal(res.body[0].zahlungsziel, '2026-09-01');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit includes Konto-Details and QR-Bill-Felder for downstream Paperless/Bexio handoff', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });

  const { id } = seedAbgeschlossenJobWithFile(db, jobsDir);
  updateKontierungMetadaten(db, id, { absender: null, lieferant: 'Muster AG', rechnungsnummer: 'RE-2026-042', betrag: '123.45', zahlungsziel: '2026-09-01' });
  db.prepare('UPDATE jobs SET konto_id = ? WHERE id = ?').run(kontoId, id);
  setQrDaten(db, id, { qrIban: 'CH9300762011623852957', qrReferenz: '210000000003139471430009017', qrBetrag: '123.45', qrWaehrung: 'CHF', qrCreditorName: 'Muster AG' });
  setzeFreigabeSnapshot(db, id);
  // Changes after Freigabe 2 must not reach the export: neither master data nor the live job row.
  db.prepare("UPDATE konten SET kontonummer = '9999' WHERE id = ?").run(kontoId);
  db.prepare("UPDATE jobs SET lieferant = 'Andere AG', betrag = '999.00', qr_iban = 'CH5604835012345678009' WHERE id = ?").run(id);

  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 200);
  assert.equal(res.body[0].lieferant, 'Muster AG');
  assert.equal(res.body[0].betrag, '123.45');
  assert.equal(res.body[0].zahlung.art, 'qr_rechnung');
  assert.equal(res.body[0].zahlung.freigegeben, true);
  assert.equal(res.body[0].zahlung.iban, 'CH9300762011623852957');
  assert.equal(res.body[0].zahlung.kontoinhaber, 'Muster AG');
  assert.equal(res.body[0].konto_kontonummer, '3000');
  assert.equal(res.body[0].konto_bezeichnung, 'Unterhalt');
  assert.equal(res.body[0].qr_iban, 'CH9300762011623852957');
  assert.equal(res.body[0].qr_referenz, '210000000003139471430009017');
  assert.equal(res.body[0].qr_betrag, '123.45');
  assert.equal(res.body[0].qr_waehrung, 'CHF');
  assert.equal(res.body[0].qr_creditor_name, 'Muster AG');
  assert.ok(res.body[0].qr_erkannt_am);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit returns null Konto-Details and QR-Felder when neither is set', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  seedAbgeschlossenJobWithFile(db, jobsDir);

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 200);
  assert.equal(res.body[0].konto_kontonummer, null);
  assert.equal(res.body[0].konto_bezeichnung, null);
  assert.equal(res.body[0].qr_iban, null);
  assert.equal(res.body[0].qr_erkannt_am, null);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs/:id/abholung-bestaetigen confirms transport without deleting the file', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const { id, pdfPfad } = seedAbgeschlossenJobWithFile(db, jobsDir);
  assert.ok(existsSync(pdfPfad));

  await freigabeSnapshotsFuerTest(db);
  const firstRes = await request(app).post(`/api/n8n/jobs/${id}/abholung-bestaetigen`).set('X-API-Key', 'n8n-key');
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.body.status, 'abgeholt');
  assert.equal(existsSync(pdfPfad), true);

  const secondRes = await request(app).post(`/api/n8n/jobs/${id}/abholung-bestaetigen`).set('X-API-Key', 'n8n-key');
  assert.equal(secondRes.status, 409);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs/:id/abholung-bestaetigen returns 409 for an abgeschlossen job without a Zeitstempel while a TSA is configured, and does not delete the file', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');

  const { id, pdfPfad } = seedAbgeschlossenJobWithFile(db, jobsDir);

  const res = await request(app).post(`/api/n8n/jobs/${id}/abholung-bestaetigen`).set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 409);
  assert.equal(getJobById(db, id).status, 'abgeschlossen');
  assert.ok(existsSync(pdfPfad), 'the PDF must not be deleted while the Zeitstempel is still pending');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs/:id/abholung-bestaetigen still confirms pickup normally when no TSA is configured (feature disabled)', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const { id, pdfPfad } = seedAbgeschlossenJobWithFile(db, jobsDir);

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).post(`/api/n8n/jobs/${id}/abholung-bestaetigen`).set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 200);
  assert.equal(getJobById(db, id).status, 'abgeholt');
  assert.equal(existsSync(pdfPfad), true);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs/:id/abholung-bestaetigen retains PDF and thumbnail pending archive evidence', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const { id, pdfPfad } = seedAbgeschlossenJobWithFile(db, jobsDir);
  const thumbnailPfad = pdfPfad.replace(/\.pdf$/, '.png');
  writeFileSync(thumbnailPfad, Buffer.from('89504e470d0a1a0a', 'hex'));
  setThumbnailPfad(db, id, thumbnailPfad);
  assert.ok(existsSync(thumbnailPfad));

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).post(`/api/n8n/jobs/${id}/abholung-bestaetigen`).set('X-API-Key', 'n8n-key');
  assert.equal(res.status, 200);
  assert.equal(existsSync(pdfPfad), true);
  assert.equal(existsSync(thumbnailPfad), true, 'transport confirmation must not delete the thumbnail');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs with a real PDF sets thumbnail_pfad to a valid PNG file', async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const realPdf = await buildPdfFixture(['Rechnung Seite 1', 'Visum / Rechnungsfreigabe']);

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', realPdf, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.ok(job.thumbnail_pfad, 'thumbnail_pfad should be set');
  const pngBytes = readFileSync(job.thumbnail_pfad);
  assert.equal(pngBytes.subarray(0, 4).toString('hex'), '89504e47');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

for (const [fall, erzeuge, code] of [
  ['beschädigtes PDF (Reproduktion aus dem Review)', async () => Buffer.from('%PDF kaputt'), 'pdf_beschaedigt'],
  // mupdf repariert die Querverweise, findet aber keine Seite mehr.
  ['abgeschnittenes PDF', async () => (await buildPdfFixture(['Rechnung'])).subarray(0, 300), 'pdf_keine_seiten'],
  ['frühere Test-Attrappe mit %PDF-Kopf', async () => Buffer.from('%PDF-1.4\n%test-fixture-not-a-real-pdf-body\n'), 'pdf_beschaedigt'],
  ['PDF ohne Seiten', buildSeitenlosesPdfFixture, 'pdf_keine_seiten'],
  ['passwortgeschütztes PDF', buildVerschluesseltesPdfFixture, 'pdf_verschluesselt'],
  ['nur mit Besitzerpasswort verschlüsseltes PDF', () => buildVerschluesseltesPdfFixture({ userPasswort: null }), 'pdf_verschluesselt'],
]) {
  test(`POST /api/n8n/jobs lehnt ${fall} mit 422 ab und hinterlässt weder Job noch Datei`, async () => {
    const db = openDatabase(':memory:');
    seedDefaults(db);
    const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
    const mailer = createStubMailer();
    const app = buildTestApp(db, testConfig(jobsDir), mailer);
    const bytes = await erzeuge();

    const res = await request(app)
      .post('/api/n8n/jobs')
      .set('X-API-Key', 'n8n-key')
      .field('quelle', 'scanner')
      .field('dateiname', 'kaputt.pdf')
      .attach('pdf', bytes, { filename: 'kaputt.pdf', contentType: 'application/pdf' });

    assert.equal(res.status, 422);
    assert.equal(res.body.code, code);
    assert.ok(res.body.error.length > 20, 'an understandable message for the n8n flow');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(jobsDir), [], 'no orphaned file');
    assert.equal(mailer.sent?.length ?? 0, 0);

    // Dieselben Bytes erneut: wieder abgelehnt, nicht als "Duplikat" eines Jobs angenommen.
    const erneut = await request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key').field('quelle', 'scanner').field('dateiname', 'kaputt.pdf')
      .attach('pdf', bytes, { filename: 'kaputt.pdf', contentType: 'application/pdf' });
    assert.equal(erneut.status, 422);
    db.close();
    rmSync(jobsDir, { recursive: true, force: true });
  });
}

test('POST /api/n8n/jobs nimmt ein lesbares PDF ohne Textebene und ohne QR-Code als regulären Job an', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const res = await request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key').field('quelle', 'scanner').field('dateiname', 'scan.pdf')
    .attach('pdf', await buildTextlosesPdfFixture(), { filename: 'scan.pdf', contentType: 'application/pdf' });
  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.qr_iban, null);
  assert.ok(job.thumbnail_pfad && existsSync(job.thumbnail_pfad), 'a readable page always yields a preview');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs with a matching Zuweisungsregel sends a Zuweisungs-Mail to freigeber1', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { upsertPerson } = await import('../../../src/db/personenRepo.js');
  const { createKonto } = await import('../../../src/db/kontenRepo.js');
  const { createKreditor } = await import('../../../src/db/kreditorenRepo.js');
  const { createZuweisungsregel } = await import('../../../src/db/zuweisungsregelnRepo.js');
  const { listMailLog } = await import('../../../src/db/mailLogRepo.js');

  const db = openDatabase(':memory:');
  seedDefaults(db);
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-mail-test-'));
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  createZuweisungsregel(db, { absenderMuster: 'lieferant.ch', kreditorId });

  const config = { ...testConfig(jobsDir), publicBaseUrl: 'https://portal.example.org' };
  const mailer = createStubMailer();
  const app = buildTestApp(db, config, mailer);

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'lieferant')
    .field('absender', 'rechnungen@lieferant.ch')
    .field('dateiname', 'rechnung.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'rechnung.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'p1@example.org');
  assert.match(mailer.sent[0].text, /rechnung\.pdf/);
  assert.match(mailer.sent[0].text, new RegExp(`https://portal\\.example\\.org/kontierung/${res.body.id}`));

  const rows = listMailLog(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].typ, 'zuweisung');
  assert.equal(rows[0].status, 'versendet');
  db.close();
});

test('POST /api/n8n/jobs with no matching Zuweisungsregel sends no mail (job lands in the pool, no specific owner yet)', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { listMailLog } = await import('../../../src/db/mailLogRepo.js');

  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-mail-test-'));
  const config = { ...testConfig(jobsDir), publicBaseUrl: 'https://portal.example.org' };
  const mailer = createStubMailer();
  const app = buildTestApp(db, config, mailer);

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  assert.equal(mailer.sent.length, 0);
  assert.equal(listMailLog(db).length, 0);
  db.close();
});

test('legacy transport ACK does not inspect or delete an invalid PDF path', async () => {
  const { mkdtempSync, rmSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'abholung-unlink-fail-test-'));
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const config = testConfig(jobsDir);
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const app = buildTestApp(db, config, createStubMailer());

  // Transport ACK is not archival evidence; the manifest endpoint rejects this path separately.
  const pdfPfad = join(dir, 'job-is-actually-a-dir.pdf');
  mkdirSync(pdfPfad);
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(jobId);

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).post(`/api/n8n/jobs/${jobId}/abholung-bestaetigen`).set('X-API-Key', 'n8n-key');

  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'abgeholt');
  assert.equal(getJobById(db, jobId).status, 'abgeholt');

  rmSync(dir, { recursive: true, force: true });
  rmSync(jobsDir, { recursive: true, force: true });
  db.close();
});

test('POST /api/n8n/jobs decodes a real Swiss QR-Bill PDF and stores the qr_* fields', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { buildQrBillPdfFixture } = await import('../../helpers/qrBillFixture.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const qrBillPdf = await buildQrBillPdfFixture({
    amount: 1949.75,
    creditor: { account: 'CH4431999123000889012', address: 'Musterstrasse', buildingNumber: 7, city: 'Musterstadt', country: 'CH', name: 'Muster AG', zip: 1234 },
    currency: 'CHF',
    debtor: { address: 'Musterstrasse', buildingNumber: 1, city: 'Musterstadt', country: 'CH', name: 'Peter Muster', zip: 1234 },
    reference: '210000000003139471430009017',
  });

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'lieferant')
    .field('dateiname', 'rechnung.pdf')
    .attach('pdf', qrBillPdf, { filename: 'rechnung.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.qr_iban, 'CH4431999123000889012');
  assert.equal(job.qr_creditor_name, 'Muster AG');
  assert.equal(job.qr_betrag, '1949.75');
  assert.equal(job.qr_waehrung, 'CHF');
  assert.equal(job.qr_referenz, '210000000003139471430009017');
  assert.ok(job.qr_erkannt_am);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs still creates the job with qr_* columns null when the PDF has no QR-Code', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'scanner')
    .field('dateiname', 'scan.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'scan.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.qr_iban, null);
  assert.equal(job.qr_erkannt_am, null);

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit includes a group entry with a positionen array for a completed Splitgruppe, and no individual entries for its children', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'n8n-gruppe-test-'));
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '6500', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '3', freigeber2Id: '2', stellvertreter2Id: '4' });
  const parentPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPfad, 'x');
  const parentId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'lieferant', absender: 'lief@example.org', dateiname: 'r.pdf', pdfPfad: parentPfad });
  const parentJob = getJobById(db, parentId);
  const kindPfad1 = join(dir, 'k1.pdf');
  const kindPfad2 = join(dir, 'k2.pdf');
  writeFileSync(kindPfad1, 'x');
  writeFileSync(kindPfad2, 'x');
  const kind1 = createSplitJob(db, parentJob, { pdfPfad: kindPfad1, kontoId, betrag: '10.00', zugewiesenAn: '1', position: 'Pos. 1' });
  const kind2 = createSplitJob(db, parentJob, { pdfPfad: kindPfad2, kontoId, betrag: '20.00', zugewiesenAn: '1', position: 'Pos. 2' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id IN (?, ?)").run(kind1, kind2);
  db.prepare("UPDATE jobs SET status = 'aufgesplittet' WHERE id = ?").run(parentId);
  const gruppenPfad = join(dir, 'gruppe.pdf');
  writeFileSync(gruppenPfad, 'x');
  markGruppeExportiert(db, parentId, { pdfPfad: gruppenPfad, zeitstempelGesetztAm: null, zeitstempelDateiHash: null });

  const config = testConfig(dir);
  const app = buildTestApp(db, config, createStubMailer());
  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', config.n8nApiKey);

  assert.equal(res.status, 200);
  const gruppenEintrag = res.body.find((e) => e.id === parentId);
  assert.ok(gruppenEintrag, 'the parent id must appear as a group entry');
  assert.equal(gruppenEintrag.positionen.length, 2);
  assert.deepEqual(gruppenEintrag.positionen.map((p) => p.position).sort(), ['Pos. 1', 'Pos. 2']);
  assert.ok(!res.body.some((e) => e.id === kind1 || e.id === kind2), 'Splitkinder must never appear as individual entries');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('GET /api/n8n/jobs/abholbereit leaves a normal (non-split) job entry exactly in its current shape, with no positionen field', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'n8n-normal-test-'));
  const pdfPfad = join(dir, 'n.pdf');
  writeFileSync(pdfPfad, 'x');
  const jobId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'n.pdf', pdfPfad });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(jobId);

  const config = testConfig(dir);
  const app = buildTestApp(db, config, createStubMailer());
  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', config.n8nApiKey);
  const eintrag = res.body.find((e) => e.id === jobId);
  assert.ok(eintrag);
  assert.equal('positionen' in eintrag, false);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /api/n8n/jobs/:id/abholung-bestaetigen on a group retains every file and marks children abgeholt', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'n8n-gruppe-bestaetigen-test-'));
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '6500', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '3', freigeber2Id: '2', stellvertreter2Id: '4' });
  const parentPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPfad, 'x');
  const parentId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'r.pdf', pdfPfad: parentPfad });
  const parentJob = getJobById(db, parentId);

  const kindPfad = join(dir, 'k1.pdf');
  writeFileSync(kindPfad, 'x');
  const kindId = createSplitJob(db, parentJob, { pdfPfad: kindPfad, kontoId, betrag: '10.00', zugewiesenAn: '1' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(kindId);

  const gruppenPfad = join(dir, 'gruppe.pdf');
  writeFileSync(gruppenPfad, 'x');
  markGruppeExportiert(db, parentId, { pdfPfad: gruppenPfad, zeitstempelGesetztAm: null, zeitstempelDateiHash: null });

  const config = testConfig(dir);
  const app = buildTestApp(db, config, createStubMailer());
  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).post(`/api/n8n/jobs/${parentId}/abholung-bestaetigen`).set('X-API-Key', config.n8nApiKey);

  assert.equal(res.status, 200);
  assert.equal(getJobById(db, kindId).status, 'abgeholt');
  assert.equal(existsSync(kindPfad), true);
  assert.equal(existsSync(gruppenPfad), true);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('a Splitgruppe is never re-offered after a successful Abholung: it drops out of /abholbereit for good and a second Bestätigung is 409', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'n8n-gruppe-terminal-test-'));
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '6500', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '3', freigeber2Id: '2', stellvertreter2Id: '4' });
  const parentPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPfad, 'x');
  const parentId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'r.pdf', pdfPfad: parentPfad });
  const kindPfad = join(dir, 'k1.pdf');
  writeFileSync(kindPfad, 'x');
  const kindId = createSplitJob(db, getJobById(db, parentId), { pdfPfad: kindPfad, kontoId, betrag: '10.00', zugewiesenAn: '1', position: 'Pos. 1' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(kindId);
  db.prepare("UPDATE jobs SET status = 'aufgesplittet' WHERE id = ?").run(parentId);
  const gruppenPfad = join(dir, 'gruppe.pdf');
  writeFileSync(gruppenPfad, 'x');
  markGruppeExportiert(db, parentId, { pdfPfad: gruppenPfad, zeitstempelGesetztAm: null, zeitstempelDateiHash: null });

  const config = testConfig(dir);
  const app = buildTestApp(db, config, createStubMailer());

  await freigabeSnapshotsFuerTest(db);
  const ersteListe = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', config.n8nApiKey);
  assert.ok(ersteListe.body.some((e) => e.id === parentId), 'Vorbedingung: die fertige Gruppe wird angeboten');

  const bestaetigung = await request(app).post(`/api/n8n/jobs/${parentId}/abholung-bestaetigen`).set('X-API-Key', config.n8nApiKey);
  assert.equal(bestaetigung.status, 200);

  // Das 15-Minuten-Stale-Fenster künstlich überspringen: genau so kam die Gruppe bisher
  // alle 15 Minuten erneut hoch — mit einer download_url auf eine längst gelöschte Datei.
  db.prepare("UPDATE jobs SET fetched_by_n8n_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(parentId);

  const zweiteListe = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', config.n8nApiKey);
  assert.equal(zweiteListe.status, 200);
  assert.ok(!zweiteListe.body.some((e) => e.id === parentId), 'eine abgeholte Gruppe darf nie wieder in /abholbereit auftauchen');

  const zweiteBestaetigung = await request(app).post(`/api/n8n/jobs/${parentId}/abholung-bestaetigen`).set('X-API-Key', config.n8nApiKey);
  assert.equal(zweiteBestaetigung.status, 409);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('GET /api/n8n/jobs/abholbereit includes quelle, eingereicht_von, auslage_datum and beschreibung for a Spesen position', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const { id: jobId } = seedAbgeschlossenSpesenJob(db, jobsDir);
  setzeFreigabeSnapshot(db, jobId, { zahlungsdaten: { iban: 'CH9300762011623852957', kontoinhaber: 'Ein Reicher' } });

  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  const entry = res.body.find((j) => j.id === jobId);
  assert.ok(entry, 'the Spesen job must appear in the abholbereit list');
  assert.equal(entry.quelle, 'spesen');
  assert.equal(entry.eingereicht_von, '60');
  assert.equal(entry.auslage_datum, '2026-08-20');
  assert.equal(entry.beschreibung, 'Taxi');
  assert.equal(entry.rechnungsdatum, '2026-08-25', 'rechnungsdatum is the Einreichedatum (date portion of eingang_am), not auslage_datum');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit uses approved payment data without a live ChurchTools lookup', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const config = {
    ...testConfig(jobsDir),
    churchtools: {
      baseUrl: 'https://ct.example.org',
      syncServiceToken: 'sync-token',
      customFieldIban: 'iban_1',
      customFieldKontoinhaber: 'kontoinhaber',
    },
  };
  const app = buildTestApp(db, config, createStubMailer());

  const { id: jobId } = seedAbgeschlossenSpesenJob(db, jobsDir);
  setzeFreigabeSnapshot(db, jobId, { zahlungsdaten: { iban: 'CH9300762011623852957', kontoinhaber: 'Max Muster' } });

  // ChurchTools has no separate customFields array — custom fields are flat properties directly
  // on the person object (confirmed against a live instance).
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/api/persons/60', method: 'GET' }).reply(200, {
    data: { id: 60, iban_1: 'CH56 0483 5012 3456 7800 9', kontoinhaber: 'Neuer Inhaber' },
  });

  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  const entry = res.body.find((j) => j.id === jobId);
  assert.ok(entry);
  assert.equal(entry.iban, 'CH9300762011623852957');
  assert.equal(entry.kontoinhaber, 'Max Muster');
  assert.equal(entry.zahlung.art, 'spesen');
  assert.equal(entry.zahlung.freigegeben, true);
  assert.equal(entry.zahlung.bestaetigt_von, '3');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

for (const [fall, snapshot] of [
  ['without any snapshot', null],
  ['with a version-1 snapshot lacking the explicit confirmation', (job) => ({ version: 1, job, konto: null, zahlungsdaten: { iban: 'CH9300762011623852957', kontoinhaber: 'Ein Reicher' }, zahlungsdaten_bestaetigung: null })],
  ['with a snapshot without payment data', (job) => ({ version: 1, job, konto: null, zahlungsdaten: null, zahlungsdaten_bestaetigung: null })],
]) {
  test(`GET /api/n8n/jobs/abholbereit blocks a Spesen position ${fall} and never looks up ChurchTools`, async () => {
    const db = openDatabase(':memory:');
    seedDefaults(db);
    const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
    const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
    const { id: jobId } = seedAbgeschlossenSpesenJob(db, jobsDir);
    if (snapshot) db.prepare('UPDATE jobs SET freigabe_snapshot = ? WHERE id = ?').run(JSON.stringify(snapshot(getJobById(db, jobId))), jobId);

    const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
    assert.equal(res.status, 200);
    assert.equal(res.body.some((j) => j.id === jobId), false);
    assert.equal(getJobById(db, jobId).fetched_by_n8n_at, null, 'a blocked job is not marked as offered');
    const ack = await request(app).post(`/api/n8n/jobs/${jobId}/abholung-bestaetigen`).set('X-API-Key', 'n8n-key');
    assert.equal(ack.status, 409);
    assert.equal(getJobById(db, jobId).status, 'abgeschlossen');
    const manifest = await request(app).get(`/api/n8n/jobs/${jobId}/exportnachweis`).set('X-API-Key', 'n8n-key');
    assert.equal(manifest.status, 409);

    db.close();
    rmSync(jobsDir, { recursive: true, force: true });
  });
}

test('GET /api/n8n/jobs/abholbereit omits quelle/eingereicht_von-style Spesen fields as null for a Lieferant job', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  seedAbgeschlossenJobWithFile(db, jobsDir);

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  const entry = res.body.find((j) => j.quelle === 'lieferant');
  assert.ok(entry);
  assert.equal(entry.eingereicht_von, null);
  assert.equal(entry.iban, null);
  assert.equal(entry.rechnungsdatum, null, 'falls back to zahlungsziel, which is also unset here');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit never substitutes a due date for an unknown invoice date', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());

  const { id } = seedAbgeschlossenJobWithFile(db, jobsDir);
  db.prepare("UPDATE jobs SET zahlungsziel = '2026-09-15' WHERE id = ?").run(id);

  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  const entry = res.body.find((j) => j.id === id);
  assert.ok(entry);
  assert.equal(entry.rechnungsdatum, null);
  assert.equal(entry.zahlungsziel, '2026-09-15');

  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit carries the parent job\'s QR-Bill data on a group entry, with the same field names as an individual entry', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'n8n-gruppe-qr-test-'));
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '6500', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '3', freigeber2Id: '2', stellvertreter2Id: '4' });
  const parentPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPfad, 'x');
  const parentId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'r.pdf', pdfPfad: parentPfad });
  // QR-Daten entstehen beim Intake auf dem Elternjob und bleiben beim Aufsplitten unverändert.
  setQrDaten(db, parentId, {
    qrIban: 'CH9300762011623852957',
    qrReferenz: '210000000003139471430009017',
    qrBetrag: '30.00',
    qrWaehrung: 'CHF',
    qrCreditorName: 'Muster Handwerk AG',
  });
  const kindPfad = join(dir, 'k1.pdf');
  writeFileSync(kindPfad, 'x');
  const kindId = createSplitJob(db, getJobById(db, parentId), { pdfPfad: kindPfad, kontoId, betrag: '30.00', zugewiesenAn: '1', position: 'Pos. 1' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(kindId);
  db.prepare("UPDATE jobs SET status = 'aufgesplittet' WHERE id = ?").run(parentId);
  const gruppenPfad = join(dir, 'gruppe.pdf');
  writeFileSync(gruppenPfad, 'x');
  markGruppeExportiert(db, parentId, { pdfPfad: gruppenPfad, zeitstempelGesetztAm: null, zeitstempelDateiHash: null });

  const config = testConfig(dir);
  const app = buildTestApp(db, config, createStubMailer());
  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', config.n8nApiKey);

  const gruppenEintrag = res.body.find((e) => e.id === parentId);
  assert.ok(gruppenEintrag);
  assert.equal(gruppenEintrag.zahlung.art, 'qr_rechnung');
  assert.equal(gruppenEintrag.zahlung.freigegeben, true);
  assert.equal(gruppenEintrag.zahlung.iban, 'CH9300762011623852957');
  assert.equal(gruppenEintrag.qr_iban, 'CH9300762011623852957');
  assert.equal(gruppenEintrag.qr_referenz, '210000000003139471430009017');
  assert.equal(gruppenEintrag.qr_betrag, '30.00');
  assert.equal(gruppenEintrag.qr_waehrung, 'CHF');
  assert.equal(gruppenEintrag.qr_creditor_name, 'Muster Handwerk AG');
  assert.ok(gruppenEintrag.qr_erkannt_am);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('the automatic Zuweisungsregel-assignment mail also reaches the Freigeber1\'s active Stellvertreter', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { upsertPerson, setFerienmodus } = await import('../../../src/db/personenRepo.js');
  const { createKonto } = await import('../../../src/db/kontenRepo.js');
  const { createKreditor } = await import('../../../src/db/kreditorenRepo.js');
  const { createZuweisungsregel } = await import('../../../src/db/zuweisungsregelnRepo.js');

  const db = openDatabase(':memory:');
  seedDefaults(db);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG', kontoId });
  createZuweisungsregel(db, { absenderMuster: 'lieferant.ch', kreditorId });
  setFerienmodus(db, '1', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '2' });

  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const config = { ...testConfig(jobsDir), publicBaseUrl: 'https://portal.example.org' };
  const mailer = createStubMailer();
  const app = buildTestApp(db, config, mailer);

  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'lieferant')
    .field('absender', 'rechnungen@lieferant.ch')
    .field('dateiname', 'rechnung.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'rechnung.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'zugewiesen');
  const zuweisungsMails = mailer.sent.filter((m) => /automatisch zugewiesen/.test(m.text));
  assert.ok(zuweisungsMails.some((m) => m.to === 'p1@example.org'));
  assert.ok(zuweisungsMails.some((m) => m.to === 'p2@example.org'));
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('GET /api/n8n/jobs/abholbereit adds typ and betrag_signiert to single jobs and group positions (Gutschrift negative)', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const dir = mkdtempSync(join(tmpdir(), 'n8n-typ-test-'));
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '6500', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '3', freigeber2Id: '2', stellvertreter2Id: '4' });
  const pfad = (name) => { const p = join(dir, name); writeFileSync(p, 'x'); return p; };
  const gutschriftId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'g.pdf', pdfPfad: pfad('g.pdf') });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen', betrag = '5.00', typ = 'gutschrift' WHERE id = ?").run(gutschriftId);
  const ohneTypId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'n.pdf', pdfPfad: pfad('n.pdf') });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen', betrag = '7.5', typ = NULL WHERE id = ?").run(ohneTypId);

  const parentId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'r.pdf', pdfPfad: pfad('parent.pdf') });
  const parentJob = getJobById(db, parentId);
  const kind1 = createSplitJob(db, parentJob, { pdfPfad: pfad('k1.pdf'), kontoId, betrag: '30.00', zugewiesenAn: '1' });
  const kind2 = createSplitJob(db, parentJob, { pdfPfad: pfad('k2.pdf'), kontoId, betrag: '11.50', zugewiesenAn: '1', typ: 'gutschrift' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id IN (?, ?)").run(kind1, kind2);
  db.prepare("UPDATE jobs SET status = 'aufgesplittet', betrag = '18.50' WHERE id = ?").run(parentId);
  markGruppeExportiert(db, parentId, { pdfPfad: pfad('gruppe.pdf'), zeitstempelGesetztAm: null, zeitstempelDateiHash: null });

  const config = testConfig(dir);
  const app = buildTestApp(db, config, createStubMailer());
  await freigabeSnapshotsFuerTest(db);
  const res = await request(app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', config.n8nApiKey);
  assert.equal(res.status, 200);

  const gutschrift = res.body.find((e) => e.id === gutschriftId);
  assert.equal(gutschrift.typ, 'gutschrift');
  assert.equal(gutschrift.betrag, '5.00');
  assert.equal(gutschrift.betrag_signiert, '-5.00');
  const ohneTyp = res.body.find((e) => e.id === ohneTypId);
  assert.equal(ohneTyp.typ, 'rechnung');
  assert.equal(ohneTyp.betrag_signiert, '7.50');

  const gruppe = res.body.find((e) => e.id === parentId);
  assert.deepEqual(gruppe.positionen.map((p) => [p.typ, p.betrag, p.betrag_signiert]), [['rechnung', '30.00', '30.00'], ['gutschrift', '11.50', '-11.50']]);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('POST /api/n8n/jobs auto-marks a statement when exactly one card matches, mails the responsible person once', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'modul_kreditkarten_aktiv', '1');
  upsertPerson(db, { id: '1', vorname: 'Ver', nachname: 'Antwortlich', email: 'v@example.org', gruppen: [] });
  createKreditkarte(db, { bezeichnung: 'Visa Jugend', karteEndziffern: '4242', verantwortlichId: '1', erfassungOffen: true });
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-kk-'));
  const mailer = createStubMailer();
  const app = buildTestApp(db, { ...testConfig(jobsDir), publicBaseUrl: 'https://p.example.org' }, mailer);
  const pdf = await buildPdfFixture(['Visa Business **** 4242', 'Total 12.50']);
  const res = await request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key').field('quelle', 'scanner').field('dateiname', 'abrechnung.pdf').attach('pdf', pdf, 'abrechnung.pdf');
  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.status, 'zugewiesen');
  assert.equal(job.zugewiesen_an, '1');
  assert.ok(job.kreditkarte_id);
  assert.ok(JSON.parse(job.kk_text_betraege).betraege.length > 0);
  assert.match(listFreigabenByJob(db, job.id).at(-1).kommentar, /automatisch/);
  assert.equal(mailer.sent.length, 1);
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs does not auto-mark when the module is off, and still succeeds for an unreadable-text PDF', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Ver', nachname: 'Antwortlich', email: 'v@example.org', gruppen: [] });
  createKreditkarte(db, { bezeichnung: 'Visa', karteEndziffern: '4242', verantwortlichId: '1', erfassungOffen: true });
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-kk-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const pdf = await buildPdfFixture(['Visa **** 4242']);
  const r1 = await request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key').field('quelle', 'scanner').field('dateiname', 'a.pdf').attach('pdf', pdf, 'a.pdf');
  assert.equal(getJobById(db, r1.body.id).kreditkarte_id, null);
  setConfigValue(db, 'modul_kreditkarten_aktiv', '1');
  const r2 = await request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key').field('quelle', 'scanner').field('dateiname', 'b.pdf').attach('pdf', await buildTextlosesPdfFixture(), 'b.pdf');
  assert.equal(r2.status, 201);
  rmSync(jobsDir, { recursive: true, force: true });
});

test('POST /api/n8n/jobs skips the statement text analysis when no active card has an Absender-Muster or Endziffern', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'modul_kreditkarten_aktiv', '1');
  upsertPerson(db, { id: '1', vorname: 'Ver', nachname: 'Antwortlich', email: 'v@example.org', gruppen: [] });
  createKreditkarte(db, { bezeichnung: 'Visa ohne Erkennung', verantwortlichId: '1', erfassungOffen: true });
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-kk-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const pdf = await buildPdfFixture(['Visa Business **** 4242', 'Total 12.50']);
  const res = await request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key').field('quelle', 'scanner').field('absender', 'abrechnung@viseca.ch').field('dateiname', 'abrechnung.pdf').attach('pdf', pdf, 'abrechnung.pdf');
  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.kk_text_betraege, null);
  assert.equal(job.kreditkarte_id, null);
  rmSync(jobsDir, { recursive: true, force: true });
  db.close();
});

// Rückmeldung 2026-10-26: Anzeigename "image002.png" (Bild-Anhang) statt Rechnungs-PDF. Der
// Dateiname des PDF-Teils wird zusätzlich gespeichert und für die Anzeige bevorzugt;
// jobs.dateiname bleibt unverändert (n8n bekommt ihn zurück, wie übergeben).
test('POST /api/n8n/jobs speichert den Dateinamen des PDF-Teils (auch mit Umlaut) neben dem Anzeigenamen', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  try {
    const res = await request(app)
      .post('/api/n8n/jobs')
      .set('X-API-Key', 'n8n-key')
      .field('quelle', 'lieferant')
      .field('dateiname', 'image002.png')
      .attach('pdf', PDF_BYTES, { filename: 'Rechnung_März_4711.pdf', contentType: 'application/pdf' });
    assert.equal(res.status, 201);
    const job = getJobById(db, res.body.id);
    assert.equal(job.dateiname, 'image002.png');
    assert.equal(job.pdf_dateiname, 'Rechnung_März_4711.pdf');
  } finally {
    db.close();
    rmSync(jobsDir, { recursive: true, force: true });
  }
});

// Anti-Ziel Rapporte: ein Rapport darf über /api/n8n/jobs/* nie sichtbar, exportierbar oder
// bestätigbar sein -- der bestehende n8n-Ablauf würde ihn sonst als Rechnung in Bexio buchen.
async function abgeschlossenerRapport(t) {
  const { claimJob } = await import('../../../src/db/jobsRepo.js');
  const { markiereRapport, bestaetigeRapport } = await import('../../../src/services/rapporte.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'modul_rapporte_aktiv', '1');
  setConfigValue(db, 'zeitstempel_tsa_url', '');
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-rapport-test-'));
  t.after(() => { db.close(); rmSync(jobsDir, { recursive: true, force: true }); });
  upsertPerson(db, { id: '1', vorname: 'Buch', nachname: 'Haltung', email: '1@example.org', gruppen: ['10'] });
  upsertPerson(db, { id: '2', vorname: 'Anna', nachname: 'Empfang', email: '2@example.org', gruppen: [] });
  const config = { ...testConfig(jobsDir), churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' }, publicBaseUrl: 'https://portal.example.org', tsaTrustRequired: false };
  const mailer = createStubMailer();
  async function rapport() {
    const pdfPfad = join(jobsDir, `rapport-${Math.random().toString(36).slice(2)}.pdf`);
    writeFileSync(pdfPfad, PDF_BYTES);
    const jobId = createJob(db, { eingangAm: '2026-11-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rapport.pdf', pdfPfad });
    claimJob(db, jobId, '1');
    assert.equal((await markiereRapport(db, config, mailer, { job: getJobById(db, jobId), person: { churchtools_person_id: '1', vorname: 'Buch', nachname: 'Haltung' }, empfaengerIds: ['2'], bemerkung: null, ip: '' })).ok, true);
    assert.equal((await bestaetigeRapport(db, config, { jobId, person: { churchtools_person_id: '2', vorname: 'Anna', nachname: 'Empfang' }, ip: '' })).abgeschlossen, true);
    return jobId;
  }
  return { db, config, app: buildTestApp(db, config, mailer), rapport };
}

test('Rapport erscheint nie in /api/n8n/jobs/abholbereit und archivierung-ausstehend', async (t) => {
  const s = await abgeschlossenerRapport(t);
  const abgeschlossen = await s.rapport();
  const abgeholt = await s.rapport();
  s.db.prepare("UPDATE jobs SET status = 'abgeholt' WHERE id = ?").run(abgeholt);
  const archiviert = await s.rapport();
  s.db.prepare("UPDATE jobs SET status = 'archiviert' WHERE id = ?").run(archiviert);

  const abholbereit = await request(s.app).get('/api/n8n/jobs/abholbereit').set('X-API-Key', 'n8n-key');
  assert.equal(abholbereit.status, 200);
  assert.deepEqual(abholbereit.body, []);
  assert.equal(getJobById(s.db, abgeschlossen).fetched_by_n8n_at, null);
  const ausstehend = await request(s.app).get('/api/n8n/jobs/archivierung-ausstehend').set('X-API-Key', 'n8n-key');
  assert.equal(ausstehend.status, 200);
  assert.deepEqual(ausstehend.body, []);
});

test('Rapport-ID auf /api/n8n/jobs/:id/exportnachweis, /exportdatei, /abholung-bestaetigen, /archivierung-bestaetigen → 404', async (t) => {
  const s = await abgeschlossenerRapport(t);
  const id = await s.rapport();
  // Eine über /api/n8n/rapporte festgeschriebene Exportversion darf hier ebenfalls nicht greifen.
  const { createExportEvidence } = await import('../../../src/services/archiveReceipt.js');
  const manifest = createExportEvidence(s.db, id, { art: 'rapport' });
  const anfragen = [
    request(s.app).get(`/api/n8n/jobs/${id}/exportnachweis`),
    request(s.app).get(`/api/n8n/jobs/${id}/exportdatei/${manifest.export_id}`),
    request(s.app).post(`/api/n8n/jobs/${id}/abholung-bestaetigen`),
    request(s.app).post(`/api/n8n/jobs/${id}/archivierung-bestaetigen`).send({ export_id: manifest.export_id, sha256: manifest.sha256, dokument_id: 5, task_id: 'b2ba769c-455f-4d97-9fb6-986eac19a334' }),
  ];
  for (const anfrage of anfragen) {
    const res = await anfrage.set('X-API-Key', 'n8n-key');
    assert.equal(res.status, 404, `${res.req.method} ${res.req.path}`);
    assert.deepEqual(res.body, { error: 'Job nicht gefunden.' });
  }
  assert.equal(getJobById(s.db, id).status, 'abgeschlossen');
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM archiv_quittungen').get().n, 0);
});

test('Rapport erscheint nicht in /admin/altfaelle', async (t) => {
  const { listAltfaelle, getAltfall } = await import('../../../src/services/altfaelle.js');
  const s = await abgeschlossenerRapport(t);
  const id = await s.rapport();
  assert.equal(getJobById(s.db, id).status, 'abgeschlossen');
  assert.deepEqual(listAltfaelle(s.db), []);
  assert.equal(getAltfall(s.db, id), null);
});

test('POST /api/n8n/jobs: Zuweisungsregel auf einen Lieferanten ohne IBAN weist nicht zu, Job landet im Pool', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { upsertPerson } = await import('../../../src/db/personenRepo.js');
  const { createKonto } = await import('../../../src/db/kontenRepo.js');
  const { createKreditor } = await import('../../../src/db/kreditorenRepo.js');
  const { createZuweisungsregel } = await import('../../../src/db/zuweisungsregelnRepo.js');
  const { getJobById } = await import('../../../src/db/jobsRepo.js');

  const db = openDatabase(':memory:');
  seedDefaults(db);
  for (const id of ['1', '2', '3', '4']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  }
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = createKreditor(db, { name: 'Ohne IBAN AG', kontoId });
  createZuweisungsregel(db, { absenderMuster: 'lieferant.ch', kreditorId });

  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const res = await request(app)
    .post('/api/n8n/jobs')
    .set('X-API-Key', 'n8n-key')
    .field('quelle', 'lieferant')
    .field('absender', 'rechnungen@lieferant.ch')
    .field('dateiname', 'rechnung.pdf')
    .attach('pdf', PDF_BYTES, { filename: 'rechnung.pdf', contentType: 'application/pdf' });

  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'unzugewiesen');
  const job = getJobById(db, res.body.id);
  assert.equal(job.kreditor_id, null);
  assert.equal(job.zugewiesen_an, null);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// B2: PDF-Arbeit im Worker – Wettlauf bei gleichzeitigen Dubletten, 503 bei vorübergehender Störung.

async function sendePdf(app, bytes, dateiname = 'scan.pdf') {
  return request(app).post('/api/n8n/jobs').set('X-API-Key', 'n8n-key').field('quelle', 'scanner').field('dateiname', dateiname)
    .attach('pdf', bytes, { filename: dateiname, contentType: 'application/pdf' });
}

test('B2: dieselben PDF-Bytes gleichzeitig eingereicht → genau ein Job und eine Datei', async () => {
  const { readdirSync } = await import('node:fs');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = buildTestApp(db, testConfig(jobsDir), createStubMailer());
  const bytes = await buildPdfFixture(['Gleichzeitige Dublette']);

  const antworten = await Promise.all([sendePdf(app, bytes), sendePdf(app, bytes), sendePdf(app, bytes)]);
  const status = antworten.map((r) => r.status).sort();
  assert.deepEqual(status, [200, 200, 201], JSON.stringify(antworten.map((r) => r.body)));
  const ids = new Set(antworten.map((r) => r.body.id));
  assert.equal(ids.size, 1, 'alle Antworten nennen denselben Job');
  assert.ok(antworten.filter((r) => r.status === 200).every((r) => r.body.duplikat === true));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1);
  assert.equal(readdirSync(jobsDir).filter((n) => n.endsWith('.pdf')).length, 1, 'keine verwaiste zweite Datei');
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('B2: Zeitlimit der Eingangsprüfung im Worker → 503 mit Retry-After, weder Job noch Datei', async () => {
  const { erstellePdfArbeit } = await import('../../../src/services/pdfArbeit.js');
  const arbeit = erstellePdfArbeit({
    aufgabenModul: new URL('../../helpers/pdfTestAufgaben.js', import.meta.url).href,
    zeitlimits: { eingangPruefen: 200 },
    logger: { log() {}, warn() {}, error() {} },
  });
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const app = express();
  app.use('/api/n8n/jobs', requireApiKey(testConfig(jobsDir)), createN8nJobsRouter({ db, config: testConfig(jobsDir), mailer: createStubMailer(), pdfArbeit: arbeit }));
  try {
    const res = await sendePdf(app, PDF_BYTES);
    assert.equal(res.status, 503);
    assert.equal(res.headers['retry-after'], '60');
    assert.equal(res.body.code, 'pdf_verarbeitung_ausgelastet');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(jobsDir), []);
  } finally {
    await arbeit.schliessen();
    db.close();
    rmSync(jobsDir, { recursive: true, force: true });
  }
});

test('B2: Überlastung bei der Eingangsprüfung → 503; Prüffehler bleiben 422', async () => {
  const { PdfWorkerUeberlastet } = await import('../../../src/services/pdfArbeit.js');
  const { PdfEingangFehler } = await import('../../../src/services/pdfEingang.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  let fehler = new PdfWorkerUeberlastet('voll');
  const arbeit = { async ausfuehren() { throw fehler; } };
  const app = express();
  app.use('/api/n8n/jobs', requireApiKey(testConfig(jobsDir)), createN8nJobsRouter({ db, config: testConfig(jobsDir), mailer: createStubMailer(), pdfArbeit: arbeit }));
  const res = await sendePdf(app, PDF_BYTES);
  assert.equal(res.status, 503);
  assert.ok(res.headers['retry-after']);
  fehler = new PdfEingangFehler('pdf_beschaedigt', 'kaputt');
  const res422 = await sendePdf(app, PDF_BYTES);
  assert.equal(res422.status, 422);
  assert.equal(res422.body.code, 'pdf_beschaedigt');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});

test('B2: Zeitlimit der Analyse → Job wird trotzdem angelegt, ohne Vorschaubild und QR-Daten', async () => {
  const { pdfArbeit, PdfWorkerZeitueberschreitung } = await import('../../../src/services/pdfArbeit.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-test-'));
  const arbeit = {
    ausfuehren(aufgabe, args, optionen) {
      if (aufgabe === 'eingangAnalysieren') return Promise.reject(new PdfWorkerZeitueberschreitung('zu langsam'));
      return pdfArbeit().ausfuehren(aufgabe, args, optionen);
    },
  };
  const app = express();
  app.use('/api/n8n/jobs', requireApiKey(testConfig(jobsDir)), createN8nJobsRouter({ db, config: testConfig(jobsDir), mailer: createStubMailer(), pdfArbeit: arbeit }));
  const res = await sendePdf(app, PDF_BYTES);
  assert.equal(res.status, 201);
  const job = getJobById(db, res.body.id);
  assert.equal(job.thumbnail_pfad, null);
  assert.equal(job.qr_iban, null);
  db.close();
  rmSync(jobsDir, { recursive: true, force: true });
});
