// Prüfbericht 2026-12-05, H4: Vorschaubilder dürfen niemanden aus dem Portal aussperren. Jedes Bild im Pool ist eine eigene
// Anfrage; am Sitzungs-Begrenzer (300 je 15 Minuten) gezählt, war eine Person mit 40 Belegen nach acht Seitenaufrufen gesperrt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { createJob, setThumbnailPfad } from '../../src/db/jobsRepo.js';
import { createApp } from '../../src/app.js';
import { createThumbnailRateLimiter } from '../../src/middleware/rateLimit.js';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';

function aufbau() {
  const db = openDatabase(':memory:');
  const config = {
    sessionSecret: 'test-secret', env: 'test', cronSecret: 'cron-secret', n8nApiKey: 'test-n8n-key', downloadSigningSecret: 'test-signing-secret',
    jobsDir: '/tmp/freigabeportal-vorschaubild-test-jobs',
    churchtools: { baseUrl: 'https://ct.example.org', groupIdBuchhaltung: '10', groupIdAdmin: '20', clientId: 'client-id', clientSecret: 'client-secret', redirectUri: 'https://portal.example.org/auth/callback' },
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  upsertPerson(db, { id: '1', vorname: 'Erste', nachname: 'Person', email: 'erste@example.org', gruppen: ['10'], loggedInNow: true });
  const app = createApp({ db, config });
  const dir = mkdtempSync(join(tmpdir(), 'vorschaubild-limit-'));
  const thumbnailPfad = join(dir, 'a.png');
  writeFileSync(thumbnailPfad, Buffer.from('not-really-a-png'));
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  setThumbnailPfad(db, jobId, thumbnailPfad);
  async function anmelden(id) {
    client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: `tok-${id}` });
    client.intercept({ path: '/oauth/userinfo', method: 'GET' }).reply(200, { id, firstName: 'X', lastName: 'Y', email: `p${id}@example.org` });
    client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: id }] });
    client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });
    const agent = request.agent(app);
    const loginRes = await agent.get('/auth/login');
    const state = new URL(loginRes.headers.location).searchParams.get('state');
    await agent.get('/auth/callback').query({ code: `code-${id}`, state });
    return agent;
  }
  return { db, app, jobId, anmelden, aufraeumen: () => { rmSync(dir, { recursive: true, force: true }); db.close(); } };
}

test('H4: 320 Vorschaubilder (8 Seitenaufrufe mit 40 Belegen) sperren die Person nicht aus dem Portal aus', async () => {
  const { jobId, anmelden, aufraeumen } = aufbau();
  const person = await anmelden('1');
  for (let i = 0; i < 320; i++) {
    const res = await person.get(`/downloads/${jobId}/thumbnail`);
    assert.equal(res.status, 200, `Vorschaubild ${i} darf nicht gedrosselt werden`);
  }
  assert.equal((await person.get('/pool')).status, 200, 'die Aufgabenliste bleibt erreichbar');
  aufraeumen();
});

test('H4: Vorschaubilder von Kreditkarten-Belegen zählen ebenfalls nicht gegen den Sitzungs-Begrenzer', async () => {
  const { anmelden, aufraeumen } = aufbau();
  const person = await anmelden('1');
  for (let i = 0; i < 320; i++) {
    const res = await person.get('/kreditkarte/belege/999999/thumbnail');
    assert.notEqual(res.status, 429, `Anfrage ${i}`);
  }
  assert.equal((await person.get('/pool')).status, 200);
  aufraeumen();
});

test('H4: Vorschaubild kommt mit Cache-Angaben und wird bei unverändertem Stand mit 304 beantwortet', async () => {
  const { jobId, anmelden, aufraeumen } = aufbau();
  const person = await anmelden('1');
  const erst = await person.get(`/downloads/${jobId}/thumbnail`);
  assert.equal(erst.status, 200);
  assert.equal(erst.headers['cache-control'], 'private, max-age=300');
  assert.ok(erst.headers.etag, 'ETag gesetzt');
  const wieder = await person.get(`/downloads/${jobId}/thumbnail`).set('If-None-Match', erst.headers.etag);
  assert.equal(wieder.status, 304);
  assert.equal(wieder.text ?? '', '');
  aufraeumen();
});

test('H4: Vorschaubilder der Aufgabenliste werden erst beim Scrollen geladen (loading="lazy")', async () => {
  const { anmelden, aufraeumen } = aufbau();
  const person = await anmelden('1');
  for (const ansicht of ['tabelle', 'kacheln']) {
    const res = await person.get(`/pool?ansicht=${ansicht}`).redirects(2);
    assert.equal(res.status, 200, ansicht);
    const bild = res.text.match(/<img[^>]*class="thumbnail-preview[^>]*>/);
    assert.ok(bild, `Vorschaubild in Ansicht ${ansicht}`);
    assert.match(bild[0], /loading="lazy"/, ansicht);
  }
  aufraeumen();
});

test('H4: Vorschaubilder haben einen eigenen, grosszügigen Begrenzer und bleiben damit begrenzt', async () => {
  const app = express();
  app.use(createThumbnailRateLimiter({ limit: 3 }));
  app.get('/downloads/1/thumbnail', (req, res) => res.send('bild'));
  app.get('/pool', (req, res) => res.send('seite'));
  for (let i = 0; i < 3; i++) assert.equal((await request(app).get('/downloads/1/thumbnail')).status, 200);
  assert.equal((await request(app).get('/downloads/1/thumbnail')).status, 429);
  assert.equal((await request(app).get('/pool')).status, 200, 'andere Seiten zählt dieser Begrenzer nicht');
});
