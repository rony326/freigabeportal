// Niedrig (Prüfbericht 2026-12-05): Seiten des Portals dürfen nicht im Browser-Cache liegen bleiben, sonst zeigt die
// Zurück-Taste nach dem Abmelden an einem geteilten Gerät noch Belege. Statische Dateien bleiben cachebar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { openDatabase } from '../../src/db/index.js';
import { createApp } from '../../src/app.js';

function appFuerTest() {
  const db = openDatabase(':memory:');
  const config = {
    sessionSecret: 'test-secret', env: 'test', publicBaseUrl: 'http://localhost:3000',
    churchtools: { baseUrl: 'https://ct.example.org', clientId: 'id', clientSecret: 's', redirectUri: 'http://localhost:3000/auth/callback',
      groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30', syncServiceToken: 't' },
    cronSecret: 'c', n8nApiKey: 'k', smtp: {},
  };
  return { db, app: createApp({ db, config }) };
}

test('dynamic pages are sent with Cache-Control: no-store (page, redirect, error page, JSON)', async () => {
  const { db, app } = appFuerTest();
  for (const pfad of ['/pool', '/auth/login', '/gibt-es-nicht', '/zeitstempel-pruefen', '/api/n8n/jobs/abholbereit']) {
    const res = await request(app).get(pfad).set('Accept', 'text/html');
    assert.equal(res.headers['cache-control'], 'no-store', `${pfad} (${res.status})`);
  }
  db.close();
});

test('static files stay cacheable', async () => {
  const { db, app } = appFuerTest();
  const versioniert = await request(app).get('/css/portal.css?v=1');
  assert.equal(versioniert.status, 200);
  assert.equal(versioniert.headers['cache-control'], 'public, max-age=31536000, immutable');
  const ohneVersion = await request(app).get('/css/portal.css');
  assert.doesNotMatch(String(ohneVersion.headers['cache-control']), /no-store/);
  db.close();
});
