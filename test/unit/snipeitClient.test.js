import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent, fetch as undiciFetch } from 'undici';
import { createSnipeitClient, SnipeitFehler } from '../../src/services/snipeitClient.js';

const BASIS = 'https://assets.example.org';
const TOKEN = 'geheimer-snipe-token-123';

function setup({ timeoutMs } = {}) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const pool = agent.get(BASIS);
  const client = createSnipeitClient({ url: BASIS, token: TOKEN }, { fetchImpl: (u, o) => undiciFetch(u, { ...o, dispatcher: agent }), timeoutMs });
  return { pool, client };
}
const fehler = (p) => p.then(() => assert.fail('Fehler erwartet'), (e) => e);

test('Bearer-Header, JSON; getLizenz liefert das Objekt', async () => {
  const { pool, client } = setup();
  let headers;
  pool.intercept({ path: '/api/v1/licenses/5', method: 'GET' }).reply((o) => { headers = o.headers; return { statusCode: 200, data: { id: 5, name: 'Adobe' } }; });
  assert.deepEqual(await client.getLizenz(5), { id: 5, name: 'Adobe' });
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(h.authorization, `Bearer ${TOKEN}`);
  assert.equal(h.accept, 'application/json');
});

test('401 -> abgelehnt, 404 -> nicht_gefunden, 200 mit status error -> ungueltig, 500/Timeout -> ausfall; nie Token in Meldung', async () => {
  const { pool, client } = setup({ timeoutMs: 50 });
  pool.intercept({ path: '/api/v1/licenses/1', method: 'GET' }).reply(401, { message: 'Unauthenticated.' });
  let e = await fehler(client.getLizenz(1));
  assert.ok(e instanceof SnipeitFehler);
  assert.equal(e.code, 'abgelehnt');
  pool.intercept({ path: '/api/v1/licenses/2', method: 'GET' }).reply(404, {});
  assert.equal((await fehler(client.getLizenz(2))).code, 'nicht_gefunden');
  pool.intercept({ path: '/api/v1/licenses', method: 'POST' }).reply(200, { status: 'error', messages: { seats: ['zu wenig'] } });
  e = await fehler(client.legeLizenzAn({ name: 'x' }));
  assert.equal(e.code, 'ungueltig');
  assert.match(e.message, /seats/);
  pool.intercept({ path: '/api/v1/licenses/3', method: 'PUT' }).reply(500, {});
  assert.equal((await fehler(client.aktualisiereLizenz(3, {}))).code, 'ausfall');
  pool.intercept({ path: '/api/v1/licenses/4', method: 'GET' }).reply(200, {}).delay(500);
  e = await fehler(client.getLizenz(4));
  assert.equal(e.code, 'ausfall');
  pool.intercept({ path: '/api/v1/licenses/6', method: 'GET' }).replyWithError(new Error(`kaputt ${TOKEN}`));
  e = await fehler(client.getLizenz(6));
  for (const x of [e.message, String(e), JSON.stringify(e)]) assert.ok(!x.includes(TOKEN));
});

test('legeLizenzAn liefert die neue ID, Suche codiert den Suchtext, Hersteller-Suche', async () => {
  const { pool, client } = setup();
  pool.intercept({ path: '/api/v1/licenses', method: 'POST' }).reply(200, { status: 'success', payload: { id: 77 } });
  assert.equal((await client.legeLizenzAn({ name: 'x' })).id, 77);
  pool.intercept({ path: '/api/v1/licenses?search=Portal-Vertrag%20%2312&limit=50', method: 'GET' }).reply(200, { total: 1, rows: [{ id: 9, notes: 'Portal-Vertrag #12' }] });
  assert.deepEqual((await client.sucheLizenzen('Portal-Vertrag #12')).map((l) => l.id), [9]);
  pool.intercept({ path: '/api/v1/manufacturers?search=Adobe&limit=50', method: 'GET' }).reply(200, { total: 1, rows: [{ id: 3, name: 'Adobe' }] });
  assert.deepEqual(await client.sucheHersteller('Adobe'), [{ id: 3, name: 'Adobe' }]);
  pool.intercept({ path: '/api/v1/licenses?limit=1', method: 'GET' }).reply(200, { total: 0, rows: [] });
  await client.ping();
});

test('http-URL und fehlender Token werden abgelehnt', () => {
  assert.throws(() => createSnipeitClient({ url: 'http://assets.example.org', token: TOKEN }), /https/);
  assert.throws(() => createSnipeitClient({ url: BASIS, token: '' }), /Token/);
});
