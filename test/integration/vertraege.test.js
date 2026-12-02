import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults } from '../../src/db/adminConfigRepo.js';
import { createApp } from '../../src/app.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { listKategorien, createKategorie, setKategorieAktiv, createVertrag, getVertrag } from '../../src/db/vertraegeRepo.js';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';
import { fetchCsrfToken } from '../helpers/csrf.js';

function testConfig(brandingDir) {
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

async function loginAs(app, client, { id, vorname, nachname, email, gruppen }) {
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: `tok-${id}` });
  client.intercept({ path: '/oauth/userinfo', method: 'GET' }).reply(200, { id, firstName: vorname, lastName: nachname, email });
  for (const g of ['10', '20', '30']) {
    client.intercept({ path: `/api/groups/${g}/members`, method: 'GET' }).reply(200, { data: gruppen.includes(g) ? [{ personId: id }] : [] });
  }
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  const callbackRes = await agent.get('/auth/callback').query({ code: `code-${id}`, state });
  assert.equal(callbackRes.status, 302, `login for person ${id} should succeed: ${callbackRes.text.slice(0, 3000)}`);
  return agent;
}

const ADMIN = { id: 99, vorname: 'Admina', nachname: 'Portal', email: 'a@example.org', gruppen: ['20'] };
const EIGEN = { id: 11, vorname: 'Eva', nachname: 'Eigen', email: 'eva@example.org', gruppen: [] };
const FREMD = { id: 12, vorname: 'Fritz', nachname: 'Fremd', email: 'fritz@example.org', gruppen: [] };

function setup(t) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const brandingDir = mkdtempSync(join(tmpdir(), 'branding-test-'));
  const config = testConfig(brandingDir);
  const app = createApp({ db, config });
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  t.after(() => { db.close(); rmSync(brandingDir, { recursive: true, force: true }); });
  for (const p of [ADMIN, EIGEN, FREMD]) upsertPerson(db, { id: String(p.id), vorname: p.vorname, nachname: p.nachname, email: p.email, gruppen: p.gruppen, loggedInNow: false });
  const kat = listKategorien(db, { nurAktive: true }).find((k) => k.name === 'Internet').id;
  const neu = (extra = {}) => createVertrag(db, {
    anbieter: 'Swisscom', kategorie_id: kat, eigentuemer_person_id: '11', vertragsbeginn: '2026-01-01',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 90, naechster_verlaengerungstermin: '2027-01-01', ...extra,
  });
  return { db, app, client, kat, neu };
}

function formular(kat, extra = {}) {
  return {
    anbieter: 'Sunrise', kategorie_id: String(kat), eigentuemer_person_id: '11', vertragsbeginn: '2026-03-01',
    verlaengerungsintervall_monate: '12', kuendigungsfrist_tage: '60', naechster_verlaengerungstermin: '2027-03-01',
    vertragsart: 'sonstiges', ...extra,
  };
}

test('Verwaltung sieht alle Verträge, Eigentümer nur eigene, Fremde 403', async (t) => {
  const { app, client, neu } = setup(t);
  neu();
  neu({ anbieter: 'Salt', eigentuemer_person_id: '12' });
  const admin = await loginAs(app, client, ADMIN);
  let res = await admin.get('/vertraege');
  assert.equal(res.status, 200);
  assert.match(res.text, /Swisscom/);
  assert.match(res.text, /Salt/);
  const eigen = await loginAs(app, client, EIGEN);
  res = await eigen.get('/vertraege');
  assert.equal(res.status, 200);
  assert.match(res.text, /Swisscom/);
  assert.doesNotMatch(res.text, /Salt/);
  const andere = await loginAs(app, client, { id: 13, vorname: 'N', nachname: 'N', email: 'n@example.org', gruppen: [] });
  assert.equal((await andere.get('/vertraege')).status, 403);
});

test('Detail: Eigentümer fremder Vertrag 403, ungültige ID 404, nicht existent 404', async (t) => {
  const { app, client, neu } = setup(t);
  const fremd = neu({ eigentuemer_person_id: '12' });
  const eigen = neu();
  const agent = await loginAs(app, client, EIGEN);
  assert.equal((await agent.get(`/vertraege/${fremd}`)).status, 403);
  const ok = await agent.get(`/vertraege/${eigen}`);
  assert.equal(ok.status, 200);
  assert.match(ok.text, /Swisscom/);
  assert.match(ok.text, /03\.10\.2026/); // Kündigungsfrist
  assert.equal((await agent.get('/vertraege/abc')).status, 404);
  const admin = await loginAs(app, client, ADMIN);
  assert.equal((await admin.get('/vertraege/9999')).status, 404);
});

test('Anlegen nur für Verwaltung; Betrag normalisiert; Intervall «andere»', async (t) => {
  const { db, app, client, kat } = setup(t);
  const eigen = await loginAs(app, client, EIGEN);
  // Eigentümer hat (noch) keinen Vertrag -> schon die Übersicht ist gesperrt
  assert.equal((await eigen.get('/vertraege/neu')).status, 403);
  const admin = await loginAs(app, client, ADMIN);
  const token = await fetchCsrfToken(admin, '/vertraege/neu');
  const res = await admin.post('/vertraege').type('form').send({ _csrf: token, ...formular(kat, { kosten_betrag: "1'200,50", verlaengerungsintervall_monate: 'andere', verlaengerungsintervall_andere: '18' }) });
  assert.equal(res.status, 302, res.text);
  const id = Number(res.headers.location.split('/').pop());
  const v = getVertrag(db, id);
  assert.equal(v.anbieter, 'Sunrise');
  assert.equal(v.kosten_betrag, '1200.50');
  assert.equal(v.verlaengerungsintervall_monate, 18);
  // Eigentümer darf nicht anlegen, auch wenn er inzwischen Verträge hat
  const token2 = await fetchCsrfToken(eigen, `/vertraege/${id}`);
  assert.equal((await eigen.post('/vertraege').type('form').send({ _csrf: token2, ...formular(kat) })).status, 403);
});

test('Validierung: inaktive Kategorie, ungültiger Betrag, inaktiver Eigentümer, Pflichtfelder', async (t) => {
  const { db, app, client, kat } = setup(t);
  const inaktiv = createKategorie(db, 'Alt');
  setKategorieAktiv(db, inaktiv, false);
  const admin = await loginAs(app, client, ADMIN);
  const token = await fetchCsrfToken(admin, '/vertraege/neu');
  const vorher = db.prepare('SELECT COUNT(*) AS n FROM vertraege').get().n;
  let res = await admin.post('/vertraege').type('form').send({ _csrf: token, ...formular(inaktiv) });
  assert.equal(res.status, 400);
  assert.match(res.text, /Kategorie/);
  res = await admin.post('/vertraege').type('form').send({ _csrf: token, ...formular(kat, { kosten_betrag: '12abc' }) });
  assert.equal(res.status, 400);
  assert.match(res.text, /Betrag/);
  res = await admin.post('/vertraege').type('form').send({ _csrf: token, ...formular(kat, { anbieter: '', verlaengerungsintervall_monate: 'andere', verlaengerungsintervall_andere: '0' }) });
  assert.equal(res.status, 400);
  assert.match(res.text, /Anbieter/);
  assert.match(res.text, /Verlängerungsintervall/);
  db.prepare("UPDATE personen SET aktiv = 0 WHERE churchtools_person_id = '12'").run();
  res = await admin.post('/vertraege').type('form').send({ _csrf: token, ...formular(kat, { eigentuemer_person_id: '12' }) });
  assert.equal(res.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertraege').get().n, vorher);
});

test('Eigentümer bearbeitet nur eigene Felder; Eigentümerwechsel per POST wird ignoriert', async (t) => {
  const { db, app, client, kat, neu } = setup(t);
  const id = neu();
  const agent = await loginAs(app, client, EIGEN);
  const seite = await agent.get(`/vertraege/${id}/bearbeiten`);
  assert.equal(seite.status, 200);
  const token = await fetchCsrfToken(agent, `/vertraege/${id}/bearbeiten`);
  const res = await agent.post(`/vertraege/${id}`).type('form').send({
    _csrf: token, beschreibung: 'Glasfaser 10G', kosten_betrag: '79.90', kosten_intervall: 'monatlich',
    eigentuemer_person_id: '12', anbieter: 'Gehackt', kategorie_id: String(kat), kuendigungsfrist_tage: '1',
  });
  assert.equal(res.status, 302, res.text);
  const v = getVertrag(db, id);
  assert.equal(v.beschreibung, 'Glasfaser 10G');
  assert.equal(v.kosten_betrag, '79.90');
  assert.equal(v.eigentuemer_person_id, '11');
  assert.equal(v.anbieter, 'Swisscom');
  assert.equal(v.kuendigungsfrist_tage, 90);
  // fremde Person darf nicht bearbeiten
  const fremd = await loginAs(app, client, FREMD);
  neu({ eigentuemer_person_id: '12' });
  const t2 = await fetchCsrfToken(fremd, '/vertraege');
  assert.equal((await fremd.post(`/vertraege/${id}`).type('form').send({ _csrf: t2, beschreibung: 'x' })).status, 403);
  assert.equal((await fremd.get(`/vertraege/${id}/bearbeiten`)).status, 403);
});

test('Verwaltung wechselt Eigentümer, Kategorie behält inaktive bestehende', async (t) => {
  const { db, app, client, neu } = setup(t);
  const altKat = createKategorie(db, 'Alt');
  const id = neu({ kategorie_id: altKat });
  setKategorieAktiv(db, altKat, false);
  const admin = await loginAs(app, client, ADMIN);
  const token = await fetchCsrfToken(admin, `/vertraege/${id}/bearbeiten`);
  const res = await admin.post(`/vertraege/${id}`).type('form').send({ _csrf: token, ...formular(altKat, { eigentuemer_person_id: '12', anbieter: 'Swisscom' }) });
  assert.equal(res.status, 302, res.text);
  const v = getVertrag(db, id);
  assert.equal(v.eigentuemer_person_id, '12');
  assert.equal(v.kategorie_id, altKat);
});

test('Kündigen: Status gesetzt, zweites Mal Fehlermeldung', async (t) => {
  const { db, app, client, neu } = setup(t);
  const id = neu();
  const agent = await loginAs(app, client, EIGEN);
  let token = await fetchCsrfToken(agent, `/vertraege/${id}`);
  let res = await agent.post(`/vertraege/${id}/kuendigen`).type('form').send({ _csrf: token });
  assert.equal(res.status, 302);
  const v = getVertrag(db, id);
  assert.equal(v.status, 'gekuendigt');
  assert.equal(v.gekuendigt_von_person_id, '11');
  const detail = await agent.get(`/vertraege/${id}`);
  assert.match(detail.text, /läuft aus am 01\.01\.2027/);
  token = await fetchCsrfToken(agent, `/vertraege/${id}`);
  res = await agent.post(`/vertraege/${id}/kuendigen`).type('form').send({ _csrf: token });
  assert.equal(res.status, 409);
  assert.match(res.text, /nicht aktiv/);
  assert.equal(getVertrag(db, id).gekuendigt_am, v.gekuendigt_am);
});

test('Löschen: Eigentümer 403, Verwaltung löscht mit Audit-Ereignis', async (t) => {
  const { db, app, client, neu } = setup(t);
  const id = neu();
  const eigen = await loginAs(app, client, EIGEN);
  let token = await fetchCsrfToken(eigen, `/vertraege/${id}`);
  assert.equal((await eigen.post(`/vertraege/${id}/loeschen`).type('form').send({ _csrf: token })).status, 403);
  assert.ok(getVertrag(db, id));
  const admin = await loginAs(app, client, ADMIN);
  token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  const res = await admin.post(`/vertraege/${id}/loeschen`).type('form').send({ _csrf: token });
  assert.equal(res.status, 302);
  assert.equal(getVertrag(db, id), undefined);
  const audit = db.prepare("SELECT person_id FROM audit_ereignisse WHERE objekt = 'vertraege' AND aktion = 'DELETE' AND objekt_id = ?").get(String(id));
  assert.equal(audit.person_id, '99');
});

test('Filter: Status, Kategorie, Frist in 90 Tagen', async (t) => {
  const { db, app, client, neu } = setup(t);
  const heute = new Date().toISOString().slice(0, 10);
  const bald = new Date(Date.now() + 100 * 86400000).toISOString().slice(0, 10); // Frist = +10 Tage
  neu({ anbieter: 'Bald AG', naechster_verlaengerungstermin: bald });
  neu({ anbieter: 'Spaet AG', naechster_verlaengerungstermin: '2099-01-01' });
  assert.ok(heute);
  const admin = await loginAs(app, client, ADMIN);
  const res = await admin.get('/vertraege?frist=90');
  assert.match(res.text, /Bald AG/);
  assert.doesNotMatch(res.text, /Spaet AG/);
  const res2 = await admin.get('/vertraege?status=gekuendigt');
  assert.doesNotMatch(res2.text, /Bald AG/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertraege').get().n, 2);
});

test('Menüpunkt «Verträge» für Eigentümer und Verwaltung, nicht für andere', async (t) => {
  const { app, client, neu } = setup(t);
  neu();
  const admin = await loginAs(app, client, ADMIN);
  assert.match((await admin.get('/pool')).text, /href="\/vertraege"/);
  const eigen = await loginAs(app, client, EIGEN);
  assert.match((await eigen.get('/pool')).text, /href="\/vertraege"/);
  const fremd = await loginAs(app, client, FREMD);
  assert.doesNotMatch((await fremd.get('/pool')).text, /href="\/vertraege"/);
});
