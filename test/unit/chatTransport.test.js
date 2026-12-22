// Tests für den Chat-Transport (Matrix mit gestubbtem fetch, In-Memory-Variante).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matrixIdFuer,
  createMatrixTransport,
  createMemoryTransport,
  erzeugeChatTransport,
  ChatTransportFehler,
} from '../../src/services/chatTransport.js';

const cfg = { homeserverUrl: 'https://chat.church.tools', serverName: 'chat.church.tools', botAccessToken: 'GEHEIMER-TOKEN' };

function antwort(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('(a) matrixIdFuer leitet die ID aus der GUID ab', () => {
  assert.equal(matrixIdFuer(cfg, 'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4'), '@ct_cf21e4fd-183a-4aed-a7e7-35d0d4bfb0e4:chat.church.tools');
  assert.equal(matrixIdFuer(cfg, ''), null);
  assert.equal(matrixIdFuer(cfg, null), null);
});

test('(b) legeDirektraumAn sendet Bearer, is_direct und invite', async () => {
  const aufrufe = [];
  const t = createMatrixTransport(cfg, { fetchFn: async (url, opt) => { aufrufe.push({ url: String(url), opt }); return antwort(200, { room_id: '!r:chat.church.tools' }); } });
  const r = await t.legeDirektraumAn('@ct_x:chat.church.tools');
  assert.deepEqual(r, { raumId: '!r:chat.church.tools' });
  assert.equal(aufrufe[0].opt.method, 'POST');
  assert.match(aufrufe[0].url, /\/_matrix\/client\/v3\/createRoom$/);
  assert.equal(aufrufe[0].opt.headers.Authorization, 'Bearer GEHEIMER-TOKEN');
  const body = JSON.parse(aufrufe[0].opt.body);
  assert.equal(body.is_direct, true);
  assert.equal(body.preset, 'trusted_private_chat');
  assert.deepEqual(body.invite, ['@ct_x:chat.church.tools']);
});

test('(c) sendeText nutzt dieselbe txnId im Pfad', async () => {
  const urls = [];
  const t = createMatrixTransport(cfg, { fetchFn: async (url, opt) => { urls.push({ url: String(url), opt }); return antwort(200, { event_id: '$e' }); } });
  const r1 = await t.sendeText('!r:chat.church.tools', 'Hallo', 'txn-1');
  await t.sendeText('!r:chat.church.tools', 'Hallo', 'txn-1');
  assert.deepEqual(r1, { eventId: '$e' });
  assert.equal(urls[0].url, urls[1].url);
  assert.equal(urls[0].opt.method, 'PUT');
  assert.equal(urls[0].url, 'https://chat.church.tools/_matrix/client/v3/rooms/!r%3Achat.church.tools/send/m.room.message/txn-1');
  assert.deepEqual(JSON.parse(urls[0].opt.body), { msgtype: 'm.text', body: 'Hallo' });
});

test('(d) 429 liefert retryNachMs und ist nicht dauerhaft', async () => {
  const t = createMatrixTransport(cfg, { fetchFn: async () => antwort(429, { errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 2000 }) });
  await assert.rejects(t.sendeText('!r:x', 'a', 't'), (e) => e instanceof ChatTransportFehler && e.retryNachMs === 2000 && e.dauerhaft === false);
});

test('(e) M_FORBIDDEN und M_NOT_FOUND sind dauerhaft', async () => {
  for (const [status, code] of [[403, 'M_FORBIDDEN'], [404, 'M_NOT_FOUND']]) {
    const t = createMatrixTransport(cfg, { fetchFn: async () => antwort(status, { errcode: code, error: 'x' }) });
    await assert.rejects(t.sendeText('!r:x', 'a', 't'), (e) => e.code === code && e.dauerhaft === true);
  }
});

test('(f) Netzwerkfehler: nicht dauerhaft, Meldung ohne Token', async () => {
  const t = createMatrixTransport(cfg, { fetchFn: async (url) => { throw new Error(`boom ${url} Bearer GEHEIMER-TOKEN`); } });
  await assert.rejects(t.sendeText('!r:x', 'a', 't'), (e) => e instanceof ChatTransportFehler && e.dauerhaft === false && !e.message.includes('GEHEIMER-TOKEN'));
});

test('beitrittsStatus liest Mitgliedschaft; 404 ergibt unbekannt', async () => {
  let t = createMatrixTransport(cfg, { fetchFn: async () => antwort(200, { membership: 'invite' }) });
  assert.equal(await t.beitrittsStatus('!r:x', '@u:x'), 'invite');
  t = createMatrixTransport(cfg, { fetchFn: async () => antwort(404, { errcode: 'M_NOT_FOUND' }) });
  assert.equal(await t.beitrittsStatus('!r:x', '@u:x'), 'unbekannt');
  t = createMatrixTransport(cfg, { fetchFn: async () => antwort(200, { membership: 'ban' }) });
  assert.equal(await t.beitrittsStatus('!r:x', '@u:x'), 'unbekannt');
});

test('(g) Testmodus: Memory-Transport, kein fetch; ohne matrix null', async () => {
  const orig = globalThis.fetch;
  let gerufen = false;
  globalThis.fetch = async () => { gerufen = true; return antwort(200, {}); };
  try {
    const t = erzeugeChatTransport({ testmodus: true, matrix: cfg });
    assert.ok(t);
    const { raumId } = await t.legeDirektraumAn('@u:x');
    await t.sendeText(raumId, 'Hi', 'tx');
    assert.deepEqual(t.gesendet, [{ raumId, text: 'Hi' }]);
    assert.equal(gerufen, false);
    assert.equal(erzeugeChatTransport({ matrix: null }), null);
    assert.ok(erzeugeChatTransport({ matrix: cfg }));
  } finally { globalThis.fetch = orig; }
});

test('Memory-Transport: deterministische raumIds und Fehlerinjektion', async () => {
  const t = createMemoryTransport({ verhalten: { sendeText: () => new ChatTransportFehler('weg', { code: 'M_FORBIDDEN', dauerhaft: true }) } });
  assert.equal((await t.legeDirektraumAn('@a:x')).raumId, '!raum1:memory');
  assert.equal((await t.legeDirektraumAn('@b:x')).raumId, '!raum2:memory');
  await assert.rejects(t.sendeText('!raum1:memory', 'x', 't'), (e) => e.dauerhaft === true);
  assert.equal(t.gesendet.length, 0);
});

function badResponse(e) {
  return e instanceof ChatTransportFehler && e.code === 'M_BAD_RESPONSE' && e.dauerhaft === false && !e.message.includes('GEHEIMER-TOKEN');
}

test('2xx mit HTML-/leerem Body ergibt M_BAD_RESPONSE', async () => {
  for (const json of [async () => { throw new SyntaxError('Unexpected token <'); }, async () => { throw new SyntaxError('Unexpected end of JSON input'); }]) {
    const t = createMatrixTransport(cfg, { fetchFn: async () => ({ ok: true, status: 200, json }) });
    await assert.rejects(t.sendeText('!r:x', 'a', 't'), badResponse);
    await assert.rejects(t.legeDirektraumAn('@u:x'), badResponse);
  }
});

test('2xx ohne room_id bzw. event_id ergibt M_BAD_RESPONSE', async () => {
  const t = createMatrixTransport(cfg, { fetchFn: async () => antwort(200, {}) });
  await assert.rejects(t.legeDirektraumAn('@u:x'), badResponse);
  await assert.rejects(t.sendeText('!r:x', 'a', 't'), badResponse);
});

test('Abbruch beim Lesen des Bodys ist nicht dauerhaft', async () => {
  const t = createMatrixTransport(cfg, { fetchFn: async () => ({ ok: true, status: 200, json: async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); } }) });
  await assert.rejects(t.sendeText('!r:x', 'a', 't'), (e) => e instanceof ChatTransportFehler && e.dauerhaft === false && !e.message.includes('GEHEIMER-TOKEN'));
});
