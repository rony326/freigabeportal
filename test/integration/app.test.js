import { test } from 'node:test';
import { setBerechtigungenForPerson } from '../../src/db/personBerechtigungenRepo.js';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';
import { openDatabase } from '../../src/db/index.js';
import { createApp } from '../../src/app.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { createJob, claimJob } from '../../src/db/jobsRepo.js';
import { setConfigValue } from '../../src/db/adminConfigRepo.js';

function testConfig() {
  return {
    sessionSecret: 'test-secret',
    env: 'test',
    churchtools: {
      baseUrl: 'https://ct.example.org',
      groupIdBuchhaltung: '10',
      groupIdAdmin: '20',
    },
    n8nApiKey: 'test-n8n-key',
    downloadSigningSecret: 'test-signing-secret',
    jobsDir: '/tmp/freigabeportal-app-test-jobs',
  };
}

test('GET /healthz returns ok', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: 'ok' });
  db.close();
});

test('GET /vendor/bootstrap/bootstrap.min.css is served as a static asset', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/vendor/bootstrap/bootstrap.min.css');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /css/);
  db.close();
});

test('GET /vendor/bootstrap/bootstrap.bundle.min.js is served as a static asset', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/vendor/bootstrap/bootstrap.bundle.min.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /javascript/);
  db.close();
});

test('every top-level view carries a viewport meta tag', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const errorRes = await request(app).get('/nonexistent-route-xyz');
  assert.match(errorRes.text, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  db.close();
});

test('GET / redirects an anonymous visitor to /auth/login (no standalone landing page)', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/auth/login');
  db.close();
});

test('GET / redirects a logged-in person straight to /pool, the only dashboard', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');
  db.close();
});

test('GET /pool renders the logo in the centered header cell when logoAusrichtung is "mitte"', async () => {
  const db = openDatabase(':memory:');
  setConfigValue(db, 'branding_logo_pfad', '/data/branding/logo.png');
  setConfigValue(db, 'branding_logo_mimetype', 'image/png');
  setConfigValue(db, 'branding_logo_ausrichtung', 'mitte');
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  assert.equal(res.status, 200);
  assert.match(res.text, /<div class="portal-kopf-mitte text-center">\s*<a href="\/" class="portal-logo-link" aria-label="Zur Startseite">\s*<img src="\/branding\/logo" alt="" height="48" class="mt-2 mx-2 logo-hell">/);
  assert.doesNotMatch(res.text, /<div class="text-start">\s*<img/, 'the left cell should stay empty when alignment is "mitte"');
  db.close();
});

test('GET /nonexistent-route-xyz renders the logo in the right header cell alongside the theme toggle when logoAusrichtung is "rechts" (anonymous)', async () => {
  const db = openDatabase(':memory:');
  setConfigValue(db, 'branding_logo_pfad', '/data/branding/logo.png');
  setConfigValue(db, 'branding_logo_mimetype', 'image/png');
  setConfigValue(db, 'branding_logo_ausrichtung', 'rechts');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/nonexistent-route-xyz');
  assert.equal(res.status, 404);
  assert.match(res.text, /<img src="\/branding\/logo" alt="" height="48" class="mt-2 mx-2 logo-hell">\s*<\/a>\s*<div class="dropdown farbmodus-menue">\s*<button type="button" id="theme-toggle"/);
  db.close();
});

test('GET /nonexistent-route-xyz resolves data-bs-theme from the system color scheme on load when no theme cookie/admin-default exists, before any Bootstrap-styled markup renders', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/nonexistent-route-xyz');
  assert.equal(res.status, 404);
  // <html> itself carries no data-bs-theme (branding.themeAttr is null: no cookie, no admin
  // default) — Bootstrap's own components (e.g. .table) would otherwise stay light forever
  // regardless of the OS's prefers-color-scheme, since Bootstrap 5.3 has no built-in auto-detection.
  assert.doesNotMatch(res.text, /<html[^>]*data-bs-theme/);
  const headerIndex = res.text.indexOf('<header');
  const scriptIndex = res.text.indexOf('matchMedia');
  assert.ok(scriptIndex >= 0, 'a matchMedia-based theme resolution script must be present');
  assert.ok(scriptIndex < headerIndex, 'the resolution script must run before any Bootstrap-styled markup (e.g. <header>) is parsed, to avoid a flash of the wrong theme');
  assert.match(res.text, /hasAttribute\(['"]data-bs-theme['"]\)/, 'must not override an already-explicit theme (from a cookie or admin default)');
  db.close();
});

test('GET /nonexistent-route-xyz does not emit the system-preference resolution logic redundantly when a theme cookie already resolved data-bs-theme server-side', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/nonexistent-route-xyz').set('Cookie', 'theme=dunkel');
  assert.equal(res.status, 404);
  assert.match(res.text, /<html[^>]*data-bs-theme="dark"/, 'the cookie must still resolve data-bs-theme server-side as before');
  db.close();
});

test('GET /pool shows a logout link for a logged-in person', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  assert.match(res.text, /action="\/auth\/logout"/);
  db.close();
});

test('every response carries the baseline security headers', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/healthz');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  // SAMEORIGIN, not DENY: kontierung.ejs/freigabe2.ejs/pool.ejs all embed the PDF preview in a
  // same-origin <iframe>, and DENY would blank every one of them — this value is load-bearing,
  // not a style preference, do not "harden" it back to DENY.
  assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  // AUS-03: kein Technologie-Fingerprint.
  assert.equal(res.headers['x-powered-by'], undefined);
  // AUS-02: Browser-Funktionen, die das Portal nie nutzt, ausdrücklich gesperrt.
  assert.equal(res.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  // AUS-07: COOP/CORP same-origin (die eigene same-origin-PDF/Thumbnail-Einbettung bleibt erlaubt).
  assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin');
  // AUS-01: HSTS nur auf einer HTTPS-Anfrage — im lokalen HTTP-Dev (hier: keine X-Forwarded-Proto)
  // darf der Header fehlen, sonst wird der Browser dauerhaft auf HTTPS festgelegt.
  assert.equal(res.headers['strict-transport-security'], undefined);
  const httpsRes = await request(app).get('/healthz').set('X-Forwarded-Proto', 'https');
  assert.equal(httpsRes.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'self'/);
  // data: only for images (Bootstrap's data-URI SVG icons); nothing else widened.
  const img = res.headers['content-security-policy'].split(';').map((d) => d.trim()).find((d) => d.startsWith('img-src'));
  assert.equal(img, "img-src 'self' data:");
  assert.equal(res.headers['content-security-policy'].match(/data:/g).length, 1);
  db.close();
});

test('Navigation marks Aufgaben (sidebar) and Portal (tab) as current on /pool for a Buchhaltung-only member, without an Admin tab', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  const seitenleiste = res.text.match(/<nav class="portal-seitenleiste[\s\S]*?<\/nav>/);
  assert.ok(seitenleiste, 'expected the sidebar');
  assert.match(seitenleiste[0], /href="\/pool" aria-current="page"/);
  assert.match(res.text, /<nav class="portal-reiter[\s\S]*?href="\/pool" aria-current="page">Portal</);
  assert.doesNotMatch(res.text, /href="\/admin"/);
  // Nur ein Reiter: am Handy keine eigene Kopfzeile dafür (portal.css blendet ihn dort aus).
  assert.match(res.text, /<nav class="portal-reiter nav nav-underline portal-reiter-einzeln"/);
  db.close();
});

test('Hauptmenü shows both Aufgaben and Admin entries for a Portal-Admin, Admin active on /admin', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 2, firstName: 'Admin', lastName: 'Only', email: 'admin@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [{ personId: 2 }] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/admin');
  const reiter = res.text.match(/<nav class="portal-reiter[\s\S]*?<\/nav>/);
  assert.ok(reiter, 'Reiter fehlen');
  assert.match(reiter[0], /<a [^>]*href="\/pool"[^>]*>Portal<\/a>/);
  assert.match(reiter[0], /<a [^>]*href="\/admin"[^>]*aria-current="page"[^>]*>Admin<\/a>/);
  assert.doesNotMatch(reiter[0], /portal-reiter-einzeln/);
  db.close();
});

test('Hauptmenü hides "Spesen einreichen" when the Spesenmodul is deactivated', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 3, firstName: 'Norm', lastName: 'Ale', email: 'normale@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  setConfigValue(db, 'modul_spesen_aktiv', '0');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  assert.doesNotMatch(res.text, /href="\/spesen\/neu"/);
  db.close();
});

test('Hauptmenü shows "Spesen einreichen" by default (Spesenmodul enabled)', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 4, firstName: 'Norm', lastName: 'Ale', email: 'normale2@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  assert.match(res.text, /href="\/spesen\/neu"/);
  db.close();
});

test('Hauptmenü renders no menu at all for an anonymous visitor', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/nonexistent-route-xyz');
  assert.doesNotMatch(res.text, /class="dropdown-menu/); // das Farbmodus-Menü im Kopf ist kein Hauptmenü
  assert.doesNotMatch(res.text, />Aufgaben</);
  db.close();
});

test('session cookie is marked Secure when publicBaseUrl is https', async () => {
  const db = openDatabase(':memory:');
  const config = { ...testConfig(), publicBaseUrl: 'https://portal.example.org' };
  const app = createApp({ db, config });
  // express-session refuses to emit Set-Cookie for a `secure: true` cookie unless the request
  // is itself detected as secure — app.js sets `trust proxy: 1`, so X-Forwarded-Proto (exactly
  // what Infomaniak's TLS-terminating reverse proxy sends in production) makes req.secure true.
  const res = await request(app).get('/auth/login').set('X-Forwarded-Proto', 'https');
  const cookie = res.headers['set-cookie'][0];
  assert.match(cookie, /Secure/);
  db.close();
});

test('session cookie is not marked Secure when publicBaseUrl is not https (or is absent)', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/auth/login');
  const cookie = res.headers['set-cookie'][0];
  assert.doesNotMatch(cookie, /Secure/);
  db.close();
});

test('GET / redirects a logged-in Portal-Admin (not also in Buchhaltung) to /pool, which shows their name in the header', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 2, firstName: 'Admin', lastName: 'Only', email: 'admin@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [{ personId: 2 }] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');

  const poolRes = await agent.get('/pool');
  assert.equal(poolRes.status, 200);
  assert.match(poolRes.text, /Angemeldet als Admin Only/);
  db.close();
});

test('GET / redirects a logged-in person in neither Buchhaltung nor Portal-Admin to /pool too, where the Pool section and /admin link are hidden', async () => {
  // AUTH-WIDEN-1: Freigeber1/2 need no group membership at all. Since the old landing page is
  // gone, /pool is now their dashboard as well — just without the company-wide Pool section.
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 30, firstName: 'Ohne', lastName: 'Gruppe', email: 'ohne@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/pool');

  const poolRes = await agent.get('/pool');
  assert.equal(poolRes.status, 200);
  assert.doesNotMatch(poolRes.text, /<h2 class="h5 mt-4">Pool <span class="abschnitt-zahl"/);
  assert.doesNotMatch(poolRes.text, /href="\/admin"/);
  db.close();
});

test('GET /pool returns 200 for a Portal-Admin who is not also a Buchhaltung member', async () => {
  // SYNC-8: an admin-escalated job's notification email links straight into /kontierung or
  // /freigabe2, and both of those redirect to /pool on successful submission — so /pool itself
  // must not 403 a Portal-Admin.
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 2, firstName: 'Admin', lastName: 'Only', email: 'admin@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [{ personId: 2 }] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  assert.equal(res.status, 200);
  db.close();
});

test('GET /admin renders a dashboard with links to all eleven admin areas for a Portal-Admin', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 2, firstName: 'Admin', lastName: 'Only', email: 'admin@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [{ personId: 2 }] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/admin');
  assert.equal(res.status, 200);
  for (const path of ['/admin/konten', '/admin/kreditoren', '/admin/benachrichtigungen', '/admin/erscheinungsbild', '/admin/zeitstempel', '/admin/personen', '/admin/mails', '/admin/sync', '/admin/geplante-jobs', '/admin/abgelehnt', '/admin/audit-log']) {
    assert.match(res.text, new RegExp(`href="${path}"`), `expected a link to ${path}`);
  }
  db.close();
});

test('GET /admin shows no Zeitstempel warning banner when no TSA is configured', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 2, firstName: 'Admin', lastName: 'Only', email: 'admin@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [{ personId: 2 }] });

  const db = openDatabase(':memory:');
  const jobId = createJob(db, { eingangAm: '2026-08-20T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen', abgeschlossen_am = ? WHERE id = ?").run(
    new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
    jobId
  );

  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/admin');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /ohne Zeitstempel/);
  db.close();
});

test('GET /admin shows a Zeitstempel warning banner for abgeschlossen jobs past the configured threshold, once a TSA is configured', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 2, firstName: 'Admin', lastName: 'Only', email: 'admin@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [{ personId: 2 }] });

  const db = openDatabase(':memory:');
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  setConfigValue(db, 'zeitstempel_warnung_ab_stunden', '2');
  const jobId = createJob(db, { eingangAm: '2026-08-20T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen', abgeschlossen_am = ? WHERE id = ?").run(
    new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
    jobId
  );

  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/admin');
  assert.equal(res.status, 200);
  assert.match(res.text, /1 abgeschlossene Rechnung seit über 2 Stunden ohne Zeitstempel/);
  assert.match(res.text, /href="\/admin\/zeitstempel"/);
  db.close();
});

test('GET /admin returns 403 for a logged-in Buchhaltung-only member', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/admin');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /admin returns 401 for an anonymous visitor', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/admin');
  assert.equal(res.status, 401);
  db.close();
});

test('GET /kontierung/:id is reachable through the real app for the assigned person, even without Buchhaltung or Portal-Admin group membership', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 5, firstName: 'Frei', lastName: 'Geber', email: 'frei@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  for (const id of ['5', '6', '7']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  }
  createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '5', stellvertreter1Id: '6', freigeber2Id: '7', stellvertreter2Id: '6' });
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '5');

  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get(`/kontierung/${jobId}`);
  assert.equal(res.status, 200);
  // The Zurück button must show on /kontierung even for a person with no Buchhaltung/Portal-Admin
  // group membership (no Menü dropdown for them at all) — it's gated on the current path, not on role.
  assert.match(res.text, /<a href="\/pool" class="btn btn-outline-secondary btn-sm">← Zurück<\/a>/);
  db.close();
});

test('on /kontierung, the Zurück button renders first in the action row, after the sidebar, both btn-sm', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'Buch', nachname: 'Halter', email: 'buch@example.org', gruppen: ['10'], loggedInNow: false });
  for (const id of ['2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  }
  createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '2' });
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');

  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get(`/kontierung/${jobId}`);
  assert.equal(res.status, 200);
  const seitenleisteIndex = res.text.indexOf('portal-seitenleiste');
  const zurueckIndex = res.text.indexOf('← Zurück');
  assert.ok(seitenleisteIndex >= 0 && zurueckIndex >= 0, 'both the sidebar and the Zurück button should be present');
  assert.ok(seitenleisteIndex < zurueckIndex, 'the sidebar should render before (to the left of) the Zurück button');
  const aktionen = res.text.match(/<div class="portal-aktionen[^"]*">([\s\S]*?)<\/div>/);
  assert.ok(aktionen, 'expected the .portal-aktionen row');
  assert.match(aktionen[1].trim(), /^<a href="\/pool" class="btn btn-outline-secondary btn-sm">← Zurück<\/a>/, 'Zurück should be the first action, btn-sm');
  assert.match(aktionen[1], /id="preview-refresh-btn" class="btn btn-outline-secondary btn-sm"/, 'Vorschau neu laden should be btn-sm, matching Zurück');
  db.close();
});

test('on /kontierung, a "+ Lieferant" button sits in the action row after Zurück/Vorschau neu laden, not down in the form', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'Buch', nachname: 'Halter', email: 'buch@example.org', gruppen: ['10'], loggedInNow: false });
  for (const id of ['2', '3']) {
    upsertPerson(db, { id, vorname: `Person${id}`, nachname: 'Muster', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  }
  createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '2' });
  const jobId = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  claimJob(db, jobId, '1');

  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  setBerechtigungenForPerson(db, '1', ['kreditoren_verwalten']);
  const res = await agent.get(`/kontierung/${jobId}`);
  assert.equal(res.status, 200);
  const aktionen = res.text.match(/<div class="portal-aktionen[^"]*">[\s\S]*?<\/div>/);
  assert.ok(aktionen, 'expected the .portal-aktionen row');
  assert.match(aktionen[0], /data-bs-target="#neuer-lieferant-modal"/, 'the Lieferant trigger should live inside the action row');
  const zurueckIndex = aktionen[0].indexOf('← Zurück');
  const refreshIndex = aktionen[0].indexOf('id="preview-refresh-btn"');
  const lieferantIndex = aktionen[0].indexOf('data-bs-target="#neuer-lieferant-modal"');
  assert.ok(zurueckIndex >= 0 && zurueckIndex < refreshIndex && refreshIndex < lieferantIndex, 'Zurück, then Vorschau neu laden, then + Lieferant, left to right');
  db.close();
});

test('the "+ Lieferant" nav button does not appear on /pool, where the modal it opens does not exist', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  assert.doesNotMatch(res.text, /data-bs-target="#neuer-lieferant-modal"/);
  db.close();
});

test('the Zurück button does not appear on /pool itself', async () => {
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 1, firstName: 'Buch', lastName: 'Halter', email: 'buch@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 1 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const res = await agent.get('/pool');
  assert.doesNotMatch(res.text, /← Zurück/);
  db.close();
});

test('a logged-in person with zero relevant ChurchTools groups reaches /pool (their dashboard) but is still refused by /api/pool and /admin/*', async () => {
  // AUTHZ-3/AUTH-WIDEN-1 widened who can even get a session (a session no longer implies
  // Buchhaltung/Portal-Admin membership). /pool itself is now everyone's dashboard (no landing
  // page left to fall back to) — but the company-wide pool data (/api/pool) and admin areas stay
  // group-gated. This is a test-only check; it does not touch app.js's route wiring.
  const config = testConfig();
  config.churchtools = {
    ...config.churchtools,
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://portal.example.org/auth/callback',
  };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client
    .intercept({ path: '/oauth/userinfo', method: 'GET' })
    .reply(200, { id: 42, firstName: 'Ohne', lastName: 'Gruppe', email: 'ohne@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });

  const db = openDatabase(':memory:');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  const poolRes = await agent.get('/pool');
  assert.equal(poolRes.status, 200);

  const apiPoolRes = await agent.get('/api/pool');
  assert.equal(apiPoolRes.status, 403);

  const adminRes = await agent.get('/admin/konten');
  assert.equal(adminRes.status, 403);

  db.close();
});

test('Phase C routes are gated exactly as wired in the real app', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });

  const poolRes = await request(app).get('/api/pool');
  assert.equal(poolRes.status, 401);

  const abholRes = await request(app).get('/api/n8n/jobs/abholbereit');
  assert.equal(abholRes.status, 401);

  const downloadRes = await request(app).get('/downloads/1');
  assert.equal(downloadRes.status, 403);

  db.close();
});

test('GET /admin zeigt den Hinweis auf fehlenden Revisions-Empfänger, bis einer festgelegt ist', async () => {
  const config = testConfig();
  config.churchtools = { ...config.churchtools, clientId: 'client-id', clientSecret: 'client-secret', redirectUri: 'https://portal.example.org/auth/callback' };
  const client = setupMockChurchTools(config.churchtools.baseUrl);
  client.intercept({ path: '/oauth/access_token', method: 'POST' }).reply(200, { access_token: 'tok' });
  client.intercept({ path: '/oauth/userinfo', method: 'GET' }).reply(200, { id: 2, firstName: 'Admin', lastName: 'Only', email: 'admin@example.org' });
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [{ personId: 2 }] });

  const db = openDatabase(':memory:');
  setConfigValue(db, 'modul_audit_nachweis_aktiv', '1');
  const app = createApp({ db, config });
  const agent = request.agent(app);
  const loginRes = await agent.get('/auth/login');
  const state = new URL(loginRes.headers.location).searchParams.get('state');
  await agent.get('/auth/callback').query({ code: 'the-code', state });

  let res = await agent.get('/admin');
  assert.match(res.text, /kein Revisions-Empfänger festgelegt/);
  setConfigValue(db, 'audit_revision_empfaenger', 'revision@example.org');
  res = await agent.get('/admin');
  assert.doesNotMatch(res.text, /kein Revisions-Empfänger festgelegt/);
  db.close();
});

test('Statische Dateien: mit ?v= ein Jahr immutable gecacht, ohne Version nur per ETag geprüft', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const versioniert = await request(app).get(`/css/portal.css?v=${app.locals.assetVersion}`);
  assert.equal(versioniert.status, 200);
  assert.equal(versioniert.headers['cache-control'], 'public, max-age=31536000, immutable');
  const ohne = await request(app).get('/css/portal.css');
  assert.equal(ohne.status, 200);
  assert.doesNotMatch(ohne.headers['cache-control'] || '', /immutable/);
  assert.ok(ohne.headers.etag);
  db.close();
});

test('Statische Dateien und Seiten werden komprimiert ausgeliefert', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/vendor/bootstrap/bootstrap.min.css').set('Accept-Encoding', 'gzip');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], 'gzip');
  db.close();
});

test('Vorlagen-Cache ist auch ohne NODE_ENV=production eingeschaltet', () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  assert.equal(app.enabled('view cache'), true);
  db.close();
});

function cspDirektiven(header) {
  return Object.fromEntries(header.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const [name, ...werte] = d.split(/\s+/);
    return [name, werte];
  }));
}

test('CSP: Skripte und <style>-Blöcke nur mit Nonce, kein unsafe-inline für Skripte', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const a = cspDirektiven((await request(app).get('/audit-pruefen')).headers['content-security-policy']);
  const b = cspDirektiven((await request(app).get('/audit-pruefen')).headers['content-security-policy']);
  const nonceA = a['script-src'].find((w) => w.startsWith("'nonce-"));
  assert.ok(nonceA, 'script-src ohne Nonce');
  assert.ok(!a['script-src'].includes("'unsafe-inline'"), 'script-src erlaubt noch unsafe-inline');
  assert.deepEqual(a['script-src'], ["'self'", nonceA]);
  assert.deepEqual(a['style-src-elem'], ["'self'", nonceA]);
  assert.deepEqual(a['style-src-attr'], ["'unsafe-inline'"]);
  assert.match(nonceA, /^'nonce-[A-Za-z0-9+/]{22,}={0,2}'$/);
  assert.notEqual(nonceA, b['script-src'].find((w) => w.startsWith("'nonce-")), 'Nonce muss pro Anfrage neu sein');
  db.close();
});

test('CSP: jedes Inline-Skript und jeder <style>-Block der gerenderten Seite trägt die Nonce aus dem Header', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, config: testConfig() });
  const res = await request(app).get('/audit-pruefen');
  assert.equal(res.status, 200);
  const nonce = cspDirektiven(res.headers['content-security-policy'])['script-src'][1].slice(7, -1);
  const inline = [...res.text.matchAll(/<(script|style)\b([^>]*)>/g)].filter((m) => !/\bsrc=/.test(m[2]));
  assert.ok(inline.length >= 2, 'erwartet Theme-Skript und Markenfarben');
  for (const m of inline) assert.ok(m[2].includes(`nonce="${nonce}"`), `ohne passende Nonce: ${m[0]}`);
  assert.doesNotMatch(res.text, /\son[a-z]+="/, 'Inline-Ereignis-Attribut (onclick=…) in der Seite');
  db.close();
});
