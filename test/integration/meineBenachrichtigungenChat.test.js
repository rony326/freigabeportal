import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, setzeCtGuid } from '../../src/db/personenRepo.js';
import { loadCurrentPerson, requireLogin } from '../../src/middleware/roles.js';
import { createMeineBenachrichtigungenRouter } from '../../src/routes/meineBenachrichtigungen.js';
import { registriereChatTransport } from '../../src/services/chatZustellung.js';
import { createMemoryTransport } from '../../src/services/chatTransport.js';
import { getChatRaum, speichereChatRaum, listKanalWahl, getKanalTakt } from '../../src/db/chatRepo.js';

const GUID = '11111111-2222-3333-4444-555555555555';
const MATRIX = { serverName: 'chat.example', baseUrl: 'https://matrix.example', botUserId: '@bot:chat.example', accessToken: 'x' };

function app({ mitMatrix = true, csrf } = {}) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Anna', nachname: 'Muster', email: 'anna@example.org', gruppen: [], loggedInNow: true });
  upsertPerson(db, { id: '2', vorname: 'Bruno', nachname: 'Muster', email: 'bruno@example.org', gruppen: [], loggedInNow: true });
  setzeCtGuid(db, '1', GUID);
  setConfigValue(db, 'chat_aktiv', '1');
  const a = express();
  a.set('view engine', 'ejs');
  a.set('views', new URL('../../views', import.meta.url).pathname);
  a.use((req, res, next) => { res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null }; next(); });
  a.use(express.urlencoded({ extended: false }));
  a.use((req, res, next) => { req.session = { personId: req.headers['x-test-person-id'] }; next(); });
  a.use(loadCurrentPerson(db));
  const mailer = { async sendMail() {} };
  const config = { publicBaseUrl: 'http://portal.example.org', ...(mitMatrix ? { matrix: MATRIX } : {}) };
  a.use('/meine-benachrichtigungen', requireLogin(), createMeineBenachrichtigungenRouter({ db, config, mailer, ...(csrf ? { csrfProtection: csrf } : {}) }));
  return { a, db };
}

const transport = (verhalten) => { const t = createMemoryTransport({ verhalten }); registriereChatTransport(t); return t; };
const get = (a, id = '1') => request(a).get('/meine-benachrichtigungen').set('x-test-person-id', id);
const post = (a, pfad, body, id = '1') => request(a).post(`/meine-benachrichtigungen${pfad}`).set('x-test-person-id', id).type('form').send(body);

test('ohne Chat (chat_aktiv aus) kein Chat-Block', async () => {
  const { a, db } = app();
  setConfigValue(db, 'chat_aktiv', '0');
  const res = await get(a);
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /Chat/);
  db.close();
});

test('ohne Matrix-Konfiguration kein Chat-Block', async () => {
  const { a, db } = app({ mitMatrix: false });
  const res = await get(a);
  assert.doesNotMatch(res.text, /Chat/);
  db.close();
});

test('mit Chat: Block mit Status nicht eingeladen und Knopf Chat aktivieren', async () => {
  transport();
  const { a, db } = app();
  const res = await get(a);
  assert.match(res.text, /Chat aktivieren/);
  assert.match(res.text, /nicht eingeladen/);
  assert.doesNotMatch(res.text, /Testnachricht senden/);
  assert.match(res.text, /name="chat_bereich"[^>]*disabled|disabled[^>]*name="chat_bereich"/);
  db.close();
});

test('Aktivieren legt Raum an und zeigt Einladung annehmen', async () => {
  transport({ beitrittsStatus: () => 'invite' });
  const { a, db } = app();
  const r = await post(a, '/chat/aktivieren', {});
  assert.equal(r.status, 302);
  assert.equal(getChatRaum(db, '1').status, 'eingeladen');
  const res = await get(a);
  assert.match(res.text, /Einladung im CT-Chat annehmen/);
  db.close();
});

test('GET frischt eingeladen auf aktiv auf', async () => {
  transport({ beitrittsStatus: () => 'join' });
  const { a, db } = app();
  await post(a, '/chat/aktivieren', {});
  const res = await get(a);
  assert.equal(getChatRaum(db, '1').status, 'aktiv');
  assert.match(res.text, /Testnachricht senden/);
  db.close();
});

test('Doppelklick: zweites gleichzeitiges Aktivieren legt keinen zweiten Raum an', async () => {
  let freigeben;
  const warten = new Promise((r) => { freigeben = r; });
  let anzahl = 0;
  transport({ legeDirektraumAn: async () => { anzahl += 1; await warten; } });
  const { a, db } = app();
  const p1 = post(a, '/chat/aktivieren', {}).then((r) => r);
  await new Promise((r) => setTimeout(r, 100));
  const r2 = await post(a, '/chat/aktivieren', {});
  assert.equal(r2.status, 200);
  freigeben();
  await p1;
  assert.equal(anzahl, 1);
  db.close();
});

test('Aktivieren ohne Chat-Verfügbarkeit: 404/409, nichts angelegt', async () => {
  transport();
  const { a, db } = app();
  setConfigValue(db, 'chat_aktiv', '0');
  const r = await post(a, '/chat/aktivieren', {});
  assert.ok([404, 409].includes(r.status));
  assert.equal(getChatRaum(db, '1'), null);
  db.close();
});

test('Testnachricht: aktiv sendet, nicht aktiv 409', async () => {
  const t = transport();
  const { a, db } = app();
  assert.equal((await post(a, '/chat/test', {})).status, 409);
  speichereChatRaum(db, '1', { status: 'aktiv', raum_id: '!r:x' });
  const r = await post(a, '/chat/test', {});
  assert.equal(r.status, 302);
  assert.equal(t.gesendet.length, 1);
  assert.match((await get(a)).text, /Testnachricht/);
  db.close();
});

test('Kanäle speichern persistiert Mail, Taktung, Ruhezeit; Chat-Haken nur bei aktiv', async () => {
  transport();
  const { a, db } = app();
  const body = { mail_bereich: ['Rechnungen'], chat_bereich: ['Rechnungen'], mail_taktung: 'taeglich', mail_uhrzeit: '08:15', chat_taktung: 'woechentlich', chat_uhrzeit: '09:30', chat_wochentag: '3', ruhe_von: '22:00', ruhe_bis: '06:30' };
  const r = await post(a, '/kanaele', body);
  assert.equal(r.status, 302);
  let wahl = listKanalWahl(db, '1');
  assert.ok(wahl.some((w) => w.kanal === 'mail' && w.bereich === 'Rechnungen' && w.aktiv === 1));
  assert.ok(wahl.some((w) => w.kanal === 'mail' && w.bereich === 'Spesen' && w.aktiv === 0));
  assert.ok(!wahl.some((w) => w.kanal === 'chat'), 'Chat inaktiv: nichts gespeichert');
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, 'taeglich');
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, '08:15');
  assert.equal(db.prepare('SELECT benachrichtigung FROM personen WHERE churchtools_person_id = ?').get('1').benachrichtigung, 'taeglich');
  assert.equal(getKanalTakt(db, '1', 'chat').wochentag, 3);
  const p = db.prepare('SELECT chat_ruhezeit_von v, chat_ruhezeit_bis b FROM personen WHERE churchtools_person_id = ?').get('1');
  assert.deepEqual({ ...p }, { v: '22:00', b: '06:30' });
  speichereChatRaum(db, '1', { status: 'aktiv', raum_id: '!r:x' });
  await post(a, '/kanaele', { ...body, mail_taktung: 'standard' });
  wahl = listKanalWahl(db, '1');
  assert.ok(wahl.some((w) => w.kanal === 'chat' && w.bereich === 'Rechnungen' && w.aktiv === 1));
  assert.ok(wahl.some((w) => w.kanal === 'chat' && w.bereich === 'Rapporte' && w.aktiv === 0));
  assert.ok(!wahl.some((w) => w.kanal === 'chat' && w.bereich === 'Spesen'), 'kein Chat-Bereich ohne chatfähiges Ereignis');
  assert.equal(db.prepare('SELECT benachrichtigung FROM personen WHERE churchtools_person_id = ?').get('1').benachrichtigung, null);
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, null);
  db.close();
});

for (const [name, body] of [
  ['Uhrzeit 08:07', { chat_taktung: 'taeglich', chat_uhrzeit: '08:07' }],
  ['Uhrzeit 24:00', { chat_taktung: 'taeglich', chat_uhrzeit: '24:00' }],
  ['Wochentag 8', { chat_taktung: 'woechentlich', chat_uhrzeit: '08:00', chat_wochentag: '8' }],
  ['Taktung unbekannt', { chat_taktung: 'stuendlich' }],
  ['Ruhezeit nur Von', { ruhe_von: '22:00', ruhe_bis: '' }],
  ['Bereich unbekannt', { mail_bereich: ['Quatsch'] }],
]) {
  test(`ungültig (${name}) -> 422 und nichts gespeichert`, async () => {
    transport();
    const { a, db } = app();
    const r = await post(a, '/kanaele', { mail_bereich: ['Spesen'], ...body });
    assert.equal(r.status, 422);
    assert.match(r.text, /alert-danger/);
    assert.equal(listKanalWahl(db, '1').length, 0);
    assert.equal(getKanalTakt(db, '1', 'chat'), null);
    db.close();
  });
}

test('fremde person_id im Body wird ignoriert', async () => {
  transport();
  const { a, db } = app();
  await post(a, '/kanaele', { person_id: '2', personId: '2', mail_bereich: ['Spesen'] });
  assert.equal(listKanalWahl(db, '2').length, 0);
  assert.ok(listKanalWahl(db, '1').length > 0);
  await post(a, '/chat/aktivieren', { person_id: '2' }, '1');
  assert.equal(getChatRaum(db, '2'), null);
  db.close();
});

test('POST ohne CSRF-Token wird abgewiesen (403)', async () => {
  transport();
  const csrf = (req, res) => res.status(403).send('csrf');
  const { a, db } = app({ csrf });
  for (const pfad of ['/chat/aktivieren', '/chat/test', '/kanaele']) assert.equal((await post(a, pfad, {})).status, 403);
  db.close();
});

test('Hinweis: Mail gilt trotzdem, wenn alle Mail-Haken weg und Chat inaktiv', async () => {
  transport();
  const { a, db } = app();
  await post(a, '/kanaele', {});
  assert.match((await get(a)).text, /Mail gilt trotzdem|Mail trotzdem/);
  db.close();
});
