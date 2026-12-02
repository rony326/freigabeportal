// Gemeinsame Test-Umgebung für die Vertragsverwaltung (test/integration/vertraege*.test.js, admin/vertraege.test.js):
// echte App (createApp), ChurchTools-Mock für den Login und drei Personen (Superadmin, Eigentümer, Fremder).
import assert from 'node:assert/strict';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults } from '../../src/db/adminConfigRepo.js';
import { createApp } from '../../src/app.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { listKategorien, createVertrag } from '../../src/db/vertraegeRepo.js';
import { setupMockChurchTools } from './mockChurchTools.js';

export const ADMIN = { id: 99, vorname: 'Admina', nachname: 'Portal', email: 'a@example.org', gruppen: ['20'] };
export const EIGEN = { id: 11, vorname: 'Eva', nachname: 'Eigen', email: 'eva@example.org', gruppen: [] };
export const FREMD = { id: 12, vorname: 'Fritz', nachname: 'Fremd', email: 'fritz@example.org', gruppen: [] };

export function testConfig(brandingDir) {
  return {
    sessionSecret: 'test-secret',
    env: 'test',
    churchtools: {
      baseUrl: 'https://ct.example.org', clientId: 'id', clientSecret: 'secret', redirectUri: 'https://portal.example.org/auth/callback',
      groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30', syncServiceToken: 'token',
    },
    cronSecret: 'cron-secret',
    n8nApiKey: 'n8n-key',
    smtp: { host: 'smtp.example.org', port: 587, user: 'user', pass: 'pass', from: 'portal@example.org' },
    brandingDir,
  };
}

export async function loginAs(app, client, { id, vorname, nachname, email, gruppen }) {
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: `tok-${id}` });
  client.intercept({ path: '/oauth/userinfo', method: 'GET' }).reply(200, { id, firstName: vorname, lastName: nachname, email });
  for (const g of ['10', '20', '30']) {
    client.intercept({ path: `/api/groups/${g}/members`, method: 'GET' }).reply(200, { data: gruppen.includes(g) ? [{ personId: id }] : [] });
  }
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  const callbackRes = await agent.get('/auth/callback').query({ code: `code-${id}`, state });
  assert.equal(callbackRes.status, 302, `login for person ${id} should succeed`);
  return agent;
}

// `appOptionen` gehen zusätzlich an createApp (z. B. nextcloudClient, snipeitClientFactory).
export function setupVertraege(t, appOptionen = {}) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const brandingDir = mkdtempSync(join(tmpdir(), 'branding-test-'));
  const config = testConfig(brandingDir);
  const app = createApp({ db, config, ...appOptionen });
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  t.after(() => { db.close(); rmSync(brandingDir, { recursive: true, force: true }); });
  for (const p of [ADMIN, EIGEN, FREMD]) upsertPerson(db, { id: String(p.id), vorname: p.vorname, nachname: p.nachname, email: p.email, gruppen: p.gruppen, loggedInNow: false });
  const kat = listKategorien(db, { nurAktive: true }).find((k) => k.name === 'Internet').id;
  const neu = (extra = {}) => createVertrag(db, {
    anbieter: 'Swisscom', kategorie_id: kat, eigentuemer_person_id: '11', vertragsbeginn: '2026-01-01',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 90, naechster_verlaengerungstermin: '2027-01-01', ...extra,
  });
  return { db, app, client, kat, neu, config };
}
