// Admin-Übersicht (GET /admin): wird aus denselben Gruppen und Einträgen wie die Admin-Seitenleiste erzeugt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';
import { openDatabase } from '../../src/db/index.js';
import { createApp } from '../../src/app.js';
import { setBerechtigungenForPerson } from '../../src/db/personBerechtigungenRepo.js';
import { baueAdminGruppen } from '../../src/services/navigation.js';

const ALLE_FLAGS = [
  'vorgaenge', 'konten', 'kreditoren', 'benachrichtigungen', 'erscheinungsbild', 'zeitstempel', 'personen', 'mails', 'sync',
  'geplanteJobs', 'abgelehnt', 'auditLog', 'backup', 'dateiquarantaene', 'module', 'ersteinrichtung', 'gruppenrechte',
  'kreditkarten', 'budgets', 'altfaelle', 'betrieb', 'testmodus', 'wartungsmodus',
];

// Meldet eine Person per ChurchTools-Mock an; `gruppe` ist 'admin' (Superadmin) oder 'buchhaltung'.
async function melde({ gruppe, rechte }) {
  const config = {
    sessionSecret: 'test-secret', env: 'test',
    churchtools: { baseUrl: 'https://ct.example.org', groupIdBuchhaltung: '10', groupIdAdmin: '20', clientId: 'client-id', clientSecret: 'client-secret', redirectUri: 'https://portal.example.org/auth/callback' },
    n8nApiKey: 'k', downloadSigningSecret: 's', jobsDir: '/tmp/freigabeportal-uebersicht-test-jobs',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client.intercept({ path: '/oauth/userinfo', method: 'GET' }).reply(200, { id: 2, firstName: 'Ad', lastName: 'Min', email: 'a@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: gruppe === 'buchhaltung' ? [{ personId: 2 }] : [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: gruppe === 'admin' ? [{ personId: 2 }] : [] });
  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const login = await agent.get('/auth/login');
  const state = new URL(login.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'c', state });
  if (rechte) setBerechtigungenForPerson(db, '2', rechte);
  const res = await agent.get('/admin');
  return { res, db };
}

const zeilen = (html) => [...html.matchAll(/<a class="einst-zeile[^"]*" href="([^"]+)"/g)].map((m) => m[1]);

test('Superadmin sieht in der Übersicht genau die Ziele der Seitenleiste, in derselben Reihenfolge', async () => {
  const { res, db } = await melde({ gruppe: 'admin' });
  assert.equal(res.status, 200);
  const erwartet = baueAdminGruppen({ pfad: '/admin', adminNav: Object.fromEntries(ALLE_FLAGS.map((f) => [f, true])) })
    .flatMap((g) => g.punkte.map((p) => p.href));
  assert.ok(erwartet.length >= 25);
  assert.deepEqual(zeilen(res.text), erwartet);
  // Die 8 früher fehlenden Ziele sind jetzt da.
  for (const h of ['/admin/export', '/admin/budgets', '/admin/waehrungen', '/admin/ersteinrichtung', '/admin/gruppenrechte', '/admin/dateiquarantaene', '/admin/testmodus', '/admin/wartungsmodus']) {
    assert.ok(zeilen(res.text).includes(h), h);
  }
  db.close();
});

test('Gruppentitel stehen wie in der Seitenleiste und jede Zeile hat Symbol, Beschreibung und Chevron', async () => {
  const { res, db } = await melde({ gruppe: 'admin' });
  const titel = [...res.text.matchAll(/<h2 class="einst-titel[^"]*">([^<]+)<\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(titel, ['Vorgänge', 'Stammdaten', 'Einstellungen', 'Betrieb']);
  const zeilenHtml = [...res.text.matchAll(/<a class="einst-zeile[^"]*" href="[^"]+"[^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);
  assert.equal(zeilenHtml.length, zeilen(res.text).length);
  for (const z of zeilenHtml) {
    assert.match(z, /<svg class="symbol"/);
    assert.match(z, /class="einst-zeile-text">[^<\s][^<]*</, 'Beschreibung nicht leer');
    assert.match(z, /einst-chevron/);
  }
  db.close();
});

test('Eingeschränkte Person sieht nur Ziele mit passendem Recht', async () => {
  const { res, db } = await melde({ gruppe: 'buchhaltung', rechte: ['kreditoren_verwalten', 'budgets_verwalten'] });
  assert.equal(res.status, 200);
  const links = zeilen(res.text);
  assert.ok(links.includes('/admin/kreditoren') && links.includes('/admin/budgets'));
  for (const verboten of ['/admin/gruppenrechte', '/admin/backup', '/admin/personen', '/admin/wartungsmodus', '/admin/testmodus', '/admin/konten']) {
    assert.ok(!links.includes(verboten), `${verboten} darf nicht erscheinen`);
  }
  // Gruppen ohne sichtbares Ziel fehlen ganz.
  assert.doesNotMatch(res.text, />Betrieb<\/h2>/);
  db.close();
});

test('Jedes Admin-Ziel der Navigation hat eine nicht leere Beschreibung', () => {
  const alle = Object.fromEntries(ALLE_FLAGS.map((f) => [f, true]));
  for (const g of baueAdminGruppen({ pfad: '/admin', adminNav: alle })) {
    for (const p of g.punkte) assert.ok(p.beschreibung && p.beschreibung.trim().length > 10, `${p.href} ohne Beschreibung`);
  }
});

test('Die Seitenleiste ändert sich durch die Beschreibung nicht (kein beschreibung-Text im Menü)', async () => {
  const { res, db } = await melde({ gruppe: 'admin' });
  const nav = res.text.match(/<nav class="portal-seitenleiste[\s\S]*?<\/nav>/)[0];
  assert.doesNotMatch(nav, /einst-zeile-text/);
  db.close();
});
