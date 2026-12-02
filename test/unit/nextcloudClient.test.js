import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent, fetch as undiciFetch } from 'undici';
import { createNextcloudClient, NextcloudFehler, sichererRelPfad } from '../../src/services/nextcloudClient.js';

const BASIS = 'https://cloud.example.org';
const KONFIG = { url: BASIS, user: 'portal-bot', appPassword: 'geheim-app-pw', baseFolder: 'Vertraege' };
const AUTH = `Basic ${Buffer.from('portal-bot:geheim-app-pw').toString('base64')}`;
const DAV = '/remote.php/dav/files/portal-bot/Vertraege';

function setup({ timeoutMs } = {}) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const pool = agent.get(BASIS);
  const fetchImpl = (url, opts) => undiciFetch(url, { ...opts, dispatcher: agent });
  const client = createNextcloudClient(KONFIG, { fetchImpl, timeoutMs });
  return { pool, client };
}

async function fehlerVon(promise) {
  try { await promise; } catch (err) { return err; }
  assert.fail('Fehler erwartet');
}

test('sichererRelPfad lehnt Ausbrüche und Unsinn ab und codiert Segmente', () => {
  for (const schlecht of ['../x', 'a//b', '/etc', 'a\\b', 'a/../b', '', 'a/./b', 'a/\u0000b', 'a/b/']) {
    assert.throws(() => sichererRelPfad(schlecht), /Ungültiger Pfad/, JSON.stringify(schlecht));
  }
  assert.equal(sichererRelPfad('123-adobe/uuid.pdf'), '123-adobe/uuid.pdf');
  assert.equal(sichererRelPfad('12-a b/ä.pdf'), '12-a%20b/%C3%A4.pdf');
});

test('putFile: PUT mit Basic-Auth und If-None-Match, liefert ETag ohne Anführungszeichen und OC-FileId', async () => {
  const { pool, client } = setup();
  let headers;
  pool.intercept({ path: `${DAV}/123-adobe/x.pdf`, method: 'PUT' }).reply((opts) => {
    headers = opts.headers;
    return { statusCode: 201, data: '', responseOptions: { headers: { etag: '"abc123"', 'oc-fileid': '00000042ocinst' } } };
  });
  const r = await client.putFile('123-adobe/x.pdf', Buffer.from('%PDF-1.4'), 'application/pdf');
  assert.deepEqual(r, { etag: 'abc123', fileId: '00000042ocinst' });
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(h.authorization, AUTH);
  assert.equal(h['if-none-match'], '*');
  assert.equal(h['content-type'], 'application/pdf');
});

test('putFile: 412 -> konflikt, 503 -> ausfall, 401 -> abgelehnt; Meldungen ohne Zugangsdaten', async () => {
  const { pool, client } = setup();
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'PUT' }).reply(412, '');
  let err = await fehlerVon(client.putFile('a/x.pdf', Buffer.from('x'), 'application/pdf'));
  assert.ok(err instanceof NextcloudFehler);
  assert.equal(err.code, 'konflikt');
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'PUT' }).reply(503, '');
  err = await fehlerVon(client.putFile('a/x.pdf', Buffer.from('x'), 'application/pdf'));
  assert.equal(err.code, 'ausfall');
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'PUT' }).reply(401, '');
  err = await fehlerVon(client.putFile('a/x.pdf', Buffer.from('x'), 'application/pdf'));
  assert.equal(err.code, 'abgelehnt');
  for (const geheim of ['geheim-app-pw', 'portal-bot', AUTH, 'cloud.example.org']) {
    assert.ok(!err.message.includes(geheim), geheim);
    assert.ok(!String(err).includes(geheim), geheim);
    assert.ok(!JSON.stringify(err).includes(geheim), geheim);
  }
});

test('Netzfehler und Timeout -> ausfall', async () => {
  const { pool, client } = setup({ timeoutMs: 50 });
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'GET' }).replyWithError(new Error('ECONNREFUSED portal-bot:geheim-app-pw'));
  let err = await fehlerVon(client.getFile('a/x.pdf'));
  assert.equal(err.code, 'ausfall');
  assert.ok(!String(err).includes('geheim-app-pw'));
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'GET' }).reply(200, 'x').delay(500);
  err = await fehlerVon(client.getFile('a/x.pdf'));
  assert.equal(err.code, 'ausfall');
});

test('getFile: Inhalt und ETag; 404 -> nicht_gefunden', async () => {
  const { pool, client } = setup();
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'GET' }).reply(200, Buffer.from('INHALT'), { headers: { etag: 'W/"e1"' } });
  const r = await client.getFile('a/x.pdf');
  assert.equal(r.buffer.toString(), 'INHALT');
  assert.equal(r.etag, 'e1');
  pool.intercept({ path: `${DAV}/a/y.pdf`, method: 'GET' }).reply(404, '');
  assert.equal((await fehlerVon(client.getFile('a/y.pdf'))).code, 'nicht_gefunden');
});

test('statFile: PROPFIND Depth 0 liest ETag, fileid, Grösse; 404 -> null', async () => {
  const { pool, client } = setup();
  let depth;
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'PROPFIND' }).reply((opts) => {
    depth = Object.fromEntries(Object.entries(opts.headers).map(([k, v]) => [k.toLowerCase(), v])).depth;
    return { statusCode: 207, data: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>${DAV}/a/x.pdf</d:href><d:propstat><d:prop><d:getetag>&quot;e9&quot;</d:getetag><oc:fileid>42</oc:fileid><d:getcontentlength>1234</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>` };
  });
  assert.deepEqual(await client.statFile('a/x.pdf'), { etag: 'e9', fileId: '42', groesse: 1234 });
  assert.equal(depth, '0');
  pool.intercept({ path: `${DAV}/a/y.pdf`, method: 'PROPFIND' }).reply(404, '');
  assert.equal(await client.statFile('a/y.pdf'), null);
});

test('deleteFile: 204 und 404 ok; ensureFolder: MKCOL je Ebene, 405 = vorhanden', async () => {
  const { pool, client } = setup();
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'DELETE' }).reply(204, '');
  await client.deleteFile('a/x.pdf');
  pool.intercept({ path: `${DAV}/a/x.pdf`, method: 'DELETE' }).reply(404, '');
  await client.deleteFile('a/x.pdf');
  const angelegt = [];
  pool.intercept({ path: DAV, method: 'MKCOL' }).reply(() => { angelegt.push('basis'); return { statusCode: 405, data: '' }; });
  pool.intercept({ path: `${DAV}/12-a`, method: 'MKCOL' }).reply(() => { angelegt.push('12-a'); return { statusCode: 201, data: '' }; });
  await client.ensureFolder('12-a');
  assert.deepEqual(angelegt, ['basis', '12-a']);
  pool.intercept({ path: DAV, method: 'PROPFIND' }).reply(207, '<d:multistatus xmlns:d="DAV:"/>');
  await client.ping();
});

test('Fabrik: Pfade mit ../ werden vor jedem Netzaufruf abgelehnt', async () => {
  const { client } = setup();
  await assert.rejects(client.getFile('../x'), /Ungültiger Pfad/);
  await assert.rejects(client.putFile('a/../../x', Buffer.from('x'), 'application/pdf'), /Ungültiger Pfad/);
});
