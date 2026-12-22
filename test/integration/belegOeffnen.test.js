import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import express from 'express';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults } from '../../src/db/adminConfigRepo.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { createJob, claimJob, setKontierung } from '../../src/db/jobsRepo.js';
import { createApp } from '../../src/app.js';

function testConfig(dir) {
  return {
    port: 0, publicBaseUrl: 'https://portal.example.org', sessionSecret: 'x'.repeat(32), cookieSecure: false, dbPath: ':memory:', dataDir: dir,
    storageDir: join(dir, 'storage'), downloadSecret: 'y'.repeat(32), n8nApiKey: 'k'.repeat(24), churchtools: { baseUrl: 'https://ct.example', groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' },
  };
}

function umgebung() {
  const dir = mkdtempSync(join(tmpdir(), 'beleg-oeffnen-'));
  const db = openDatabase(':memory:');
  seedDefaults(db);
  for (const [id, vorname, nachname] of [['1', 'Anna', 'Beispiel'], ['2', 'Bruno', 'Stell'], ['3', 'Clara', 'Zwei'], ['4', 'Dora', 'Vier'], ['5', 'Emil', 'Fremd']]) {
    upsertPerson(db, { id, vorname, nachname, email: `p${id}@example.org`, gruppen: [], loggedInNow: true });
  }
  const konto = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const jobId = createJob(db, { eingangAm: '2026-10-20T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: join(dir, 'a.pdf') });
  claimJob(db, jobId, '1');
  setKontierung(db, jobId, konto);
  const app = createApp({ db, config: testConfig(dir), mailer: { async sendMail() {} } });
  const aussen = express();
  aussen.use((req, res, next) => {
    const personId = req.headers['x-test-person-id'];
    req.session = { id: `sitzung-${personId}`, personId };
    app(req, res, next);
  });
  return { db, jobId, als: (id) => request.agent(aussen).set('x-test-person-id', id), aufraeumen: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('Beleg öffnen: Formular ohne Nummer, Menüpunkt «Beleg öffnen» steht in der Seitenleiste', async () => {
  const u = umgebung();
  const res = await u.als('1').get('/beleg-oeffnen');
  assert.equal(res.status, 200);
  assert.match(res.text, /<h1[^>]*>Beleg öffnen<\/h1>/);
  assert.match(res.text, /name="nr"/);
  assert.match(res.text, /href="\/beleg-oeffnen"/, 'Menüpunkt');
  u.aufraeumen();
});

test('Beleg öffnen: Person mit Zugriff wird auf ihre Seite geleitet (Kontierung bzw. Freigabe-Seite), # und Leerraum sind egal', async () => {
  const u = umgebung();
  const anna = await u.als('1').get(`/beleg-oeffnen?nr=${u.jobId}`);
  assert.equal(anna.status, 302);
  assert.equal(anna.headers.location, `/kontierung/${u.jobId}`);
  const mitRaute = await u.als('1').get(`/beleg-oeffnen?nr=%23${u.jobId}%20`);
  assert.equal(mitRaute.headers.location, `/kontierung/${u.jobId}`);
  const clara = await u.als('3').get(`/beleg-oeffnen?nr=${u.jobId}`);
  assert.equal(clara.status, 302);
  assert.match(clara.headers.location, new RegExp(`^/(zeitstempel-pruefen\\?jobId=${u.jobId}|vorgang/${u.jobId}|freigabe2/${u.jobId})$`), 'Freigeber 2 sieht den Beleg');
  u.aufraeumen();
});

test('Beleg öffnen: ohne Zugriff und unbekannte Nummer geben dieselbe Meldung, ungültige Eingabe 400', async () => {
  const u = umgebung();
  const fremd = await u.als('5').get(`/beleg-oeffnen?nr=${u.jobId}`);
  const unbekannt = await u.als('5').get('/beleg-oeffnen?nr=999999');
  assert.equal(fremd.status, 404);
  assert.equal(unbekannt.status, 404);
  const meldung = (t) => t.match(/Diesen Beleg gibt es nicht[^<]*/)?.[0];
  assert.ok(meldung(fremd.text));
  assert.equal(meldung(fremd.text), meldung(unbekannt.text));
  assert.equal((await u.als('1').get('/beleg-oeffnen?nr=abc')).status, 400);
  assert.equal((await u.als('1').get('/beleg-oeffnen?nr=1e3')).status, 400);
  assert.equal((await u.als('1').get('/beleg-oeffnen?nr[]=1')).status, 200, 'Array-Parameter wird wie leer behandelt');
  u.aufraeumen();
});

test('Beleg öffnen: Hinzugezogene landet auf der Vorgangsansicht', async () => {
  const u = umgebung();
  u.db.prepare('INSERT INTO kommentare (job_id, person_id, text, erwaehnt, erstellt_am) VALUES (?, ?, ?, ?, ?)').run(u.jobId, '1', '@Emil Fremd', '["5"]', '2026-10-21T08:00:00.000Z');
  u.db.prepare('INSERT INTO vorgang_hinzuziehungen (job_id, person_id, hinzugezogen_von, kommentar_id, erstellt_am) VALUES (?, ?, ?, 1, ?)').run(u.jobId, '5', '1', '2026-10-21T08:00:00.000Z');
  const res = await u.als('5').get(`/beleg-oeffnen?nr=${u.jobId}`);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, `/vorgang/${u.jobId}`);
  u.aufraeumen();
});
