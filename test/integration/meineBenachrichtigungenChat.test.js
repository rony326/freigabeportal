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
import { reiheBenachrichtigungEin } from '../../src/services/notify.js';
import { personMitEigenerMailDigestZeit } from '../../src/services/mailZustellung.js';
import { taktFuer } from '../../src/services/kanalwahl.js';
import { benachrichtigungFuer } from '../../src/services/benachrichtigung.js';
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
  const mailer = { sent: [], async sendMail(m) { this.sent.push(m); } };
  const config = { publicBaseUrl: 'http://portal.example.org', ...(mitMatrix ? { matrix: MATRIX } : {}) };
  a.use('/meine-benachrichtigungen', requireLogin(), createMeineBenachrichtigungenRouter({ db, config, mailer, ...(csrf ? { csrfProtection: csrf } : {}) }));
  return { a, db, mailer };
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
  const au = db.prepare("SELECT * FROM audit_ereignisse WHERE aktion = 'chat_test_person'").all();
  assert.deepEqual(au.map((z) => JSON.parse(z.nachher).ok), [false, true]);
  assert.equal(au[1].objekt_id, '1');
  db.close();
});

test('Kanäle speichern persistiert Mail, Taktung, Ruhezeit; Chat-Haken nur bei aktiv', async () => {
  transport();
  const { a, db } = app();
  const body = { mail_bereich: ['Rechnungen'], chat_bereich: ['Rechnungen'], mail_uhrzeit: '08:15', chat_taktung: 'woechentlich', chat_uhrzeit: '09:30', chat_wochentag: '3', ruhe_von: '22:00', ruhe_bis: '06:30' };
  const r = await post(a, '/kanaele', body);
  assert.equal(r.status, 302);
  let wahl = listKanalWahl(db, '1');
  assert.ok(wahl.some((w) => w.kanal === 'mail' && w.bereich === 'Rechnungen' && w.aktiv === 1));
  assert.ok(wahl.some((w) => w.kanal === 'mail' && w.bereich === 'Spesen' && w.aktiv === 0));
  assert.ok(!wahl.some((w) => w.kanal === 'chat'), 'Chat inaktiv: nichts gespeichert');
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, '08:15');
  assert.equal(getKanalTakt(db, '1', 'chat').wochentag, 3);
  const p = db.prepare('SELECT chat_ruhezeit_von v, chat_ruhezeit_bis b FROM personen WHERE churchtools_person_id = ?').get('1');
  assert.deepEqual({ ...p }, { v: '22:00', b: '06:30' });
  speichereChatRaum(db, '1', { status: 'aktiv', raum_id: '!r:x' });
  await post(a, '/kanaele', body);
  wahl = listKanalWahl(db, '1');
  assert.ok(wahl.some((w) => w.kanal === 'chat' && w.bereich === 'Rechnungen' && w.aktiv === 1));
  assert.ok(wahl.some((w) => w.kanal === 'chat' && w.bereich === 'Rapporte' && w.aktiv === 0));
  assert.ok(!wahl.some((w) => w.kanal === 'chat' && w.bereich === 'Spesen'), 'kein Chat-Bereich ohne chatfähiges Ereignis');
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

const alt = (a, wert) => request(a).post('/meine-benachrichtigungen').set('x-test-person-id', '1').type('form').send({ benachrichtigung: wert });
const benFuer = (db) => db.prepare('SELECT benachrichtigung FROM personen WHERE churchtools_person_id = ?').get('1').benachrichtigung;

test('R14: altes Formular täglich, Chat-Speichern ändert die Mail-Taktung nicht; beide Speicher einig', async () => {
  transport();
  const { a, db } = app();
  await alt(a, 'taeglich');
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, 'taeglich');
  const seite = await get(a);
  assert.doesNotMatch(seite.text, /name="mail_taktung"/);
  assert.equal((seite.text.match(/name="benachrichtigung"/g) ?? []).length, 1);
  await post(a, '/kanaele', { mail_bereich: ['Rechnungen'], mail_uhrzeit: '08:15', chat_taktung: 'sofort', mail_taktung: 'standard' });
  assert.equal(benFuer(db), 'taeglich');
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, 'taeglich');
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, '08:15');
  assert.equal(taktFuer(db, '1', 'mail').taktung, benachrichtigungFuer(db, 'anna@example.org'));
  db.close();
});

test('R14: altes Formular nach vorhandener kanal_takt-Zeile: beide einig, Uhrzeit bleibt', async () => {
  transport();
  const { a, db } = app();
  await post(a, '/kanaele', { mail_uhrzeit: '09:45', mail_wochentag: '4' });
  await alt(a, 'woechentlich');
  assert.equal(taktFuer(db, '1', 'mail').taktung, 'woechentlich');
  assert.equal(benachrichtigungFuer(db, 'anna@example.org'), 'woechentlich');
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, '09:45');
  assert.equal(getKanalTakt(db, '1', 'mail').wochentag, 4);
  await alt(a, 'standard');
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, null);
  assert.equal(benFuer(db), null);
  db.close();
});

test('R13: Wechsel auf sofort über das alte Formular stellt Wartendes zu', async () => {
  transport();
  const { a, db, mailer } = app();
  await alt(a, 'taeglich');
  reiheBenachrichtigungEin(db, { to: 'anna@example.org', typ: 'zuweisung', jobId: null, variablen: { empfaengerName: 'X', jobDateiname: 'a.pdf', grund: 'G', link: 'L' } });
  assert.equal(mailer.sent.length, 0);
  await alt(a, 'sofort');
  assert.ok(mailer.sent.length >= 1);
  db.close();
});

test('422 behält die Eingaben', async () => {
  transport();
  const { a, db } = app();
  const r = await post(a, '/kanaele', { mail_bereich: ['Spesen'], chat_taktung: 'taeglich', chat_uhrzeit: '08:07', ruhe_von: '21:00', ruhe_bis: '06:00' });
  assert.equal(r.status, 422);
  assert.match(r.text, /name="chat_uhrzeit"[^>]*value="08:07"/);
  assert.match(r.text, /value="21:00"/);
  assert.match(r.text, /<option value="taeglich" selected/);
  assert.match(r.text, /name="mail_bereich" value="Spesen"[^>]*checked/);
  assert.doesNotMatch(r.text, /name="mail_bereich" value="Rechnungen"[^>]*checked/);
  db.close();
});

test('Aktivieren mit Fehler zeigt keine Erfolgsmeldung', async () => {
  transport({ legeDirektraumAn: () => new Error('kaputt') });
  const { a, db } = app();
  const r = await post(a, '/chat/aktivieren', {});
  assert.equal(r.status, 302);
  assert.doesNotMatch(r.headers.location, /ok=aktiviert/);
  assert.equal(getChatRaum(db, '1').status, 'fehler');
  db.close();
});

test('R15: Chat-only-Speichern ohne eigene Zeiten speichert keine Standardzeit', async () => {
  transport();
  const { a, db } = app();
  const seite = await get(a);
  assert.match(seite.text, /name="mail_uhrzeit"[^>]*value=""[^>]*placeholder="07:00"/);
  assert.match(seite.text, /<option value="" selected>Standard/);
  // Browser sendet die Felder so, wie sie vorbelegt sind: leer.
  const r = await post(a, '/kanaele', { mail_bereich: ['Rechnungen'], chat_taktung: 'standard', chat_uhrzeit: '', chat_wochentag: '', mail_uhrzeit: '', mail_wochentag: '' });
  assert.equal(r.status, 302);
  for (const kanal of ['mail', 'chat']) {
    assert.equal(getKanalTakt(db, '1', kanal).uhrzeit, null);
    assert.equal(getKanalTakt(db, '1', kanal).wochentag, null);
  }
  assert.equal(personMitEigenerMailDigestZeit(db, 'anna@example.org'), null);
  db.close();
});

test('R15: eigene Zeit wird gespeichert, angezeigt und beim Leeren wieder NULL', async () => {
  transport();
  const { a, db } = app();
  await post(a, '/kanaele', { mail_uhrzeit: '08:15', mail_wochentag: '3' });
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, '08:15');
  assert.ok(personMitEigenerMailDigestZeit(db, 'anna@example.org'));
  const seite = await get(a);
  assert.match(seite.text, /name="mail_uhrzeit"[^>]*value="08:15"/);
  assert.match(seite.text, /<option value="3" selected>/);
  await post(a, '/kanaele', { mail_uhrzeit: '', mail_wochentag: '' });
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, null);
  assert.equal(getKanalTakt(db, '1', 'mail').wochentag, null);
  assert.equal(personMitEigenerMailDigestZeit(db, 'anna@example.org'), null);
  db.close();
});

test('R15: 422 lässt leere Felder leer', async () => {
  transport();
  const { a, db } = app();
  const r = await post(a, '/kanaele', { mail_uhrzeit: '', mail_wochentag: '', chat_uhrzeit: '', chat_wochentag: '', ruhe_von: '22:00', ruhe_bis: '' });
  assert.equal(r.status, 422);
  assert.match(r.text, /name="mail_uhrzeit"[^>]*value=""/);
  assert.match(r.text, /name="chat_uhrzeit"[^>]*value=""/);
  assert.match(r.text, /<option value="" selected>Standard/);
  db.close();
});

// Task 8: mit Chat genau eine Auswahl «Wie oft» je Kanal, ein Formular.
test('Task 8: mit Chat nur ein Feld benachrichtigung (Auswahl), keine Radio-Karte', async () => {
  transport();
  const { a, db } = app();
  const t = (await get(a)).text;
  assert.equal((t.match(/name="benachrichtigung"/g) ?? []).length, 1);
  assert.match(t, /<select[^>]*name="benachrichtigung"/);
  assert.doesNotMatch(t, /type="radio"[^>]*name="benachrichtigung"/);
  assert.doesNotMatch(t, /action="\/meine-benachrichtigungen"/);
  assert.match(t, /<option value="standard" data-sofort selected>Standard der Gemeinde \(Sofort\)/);
  db.close();
});

test('Task 8: ohne Chat bleibt die Radio-Liste mit POST /', async () => {
  const { a, db } = app();
  setConfigValue(db, 'chat_aktiv', '0');
  const t = (await get(a)).text;
  assert.match(t, /type="radio"[^>]*name="benachrichtigung"/);
  assert.match(t, /action="\/meine-benachrichtigungen"/);
  assert.doesNotMatch(t, /<select[^>]*name="benachrichtigung"/);
  db.close();
});

test('Task 8: Zeilen Uhrzeit/Wochentag sind als einst-zeile-zeit markiert, Standard sofort trägt data-sofort', async () => {
  transport();
  const { a, db } = app();
  const t = (await get(a)).text;
  assert.equal((t.match(/einst-zeile-zeit/g) ?? []).length, 4);
  assert.match(t, /<option value="standard" data-sofort[^>]*>/);
  db.close();
});

test('Task 8: /kanaele speichert benachrichtigung in beide Speicher, Uhrzeit wird gesetzt', async () => {
  transport();
  const { a, db } = app();
  const r = await post(a, '/kanaele', { benachrichtigung: 'taeglich', mail_uhrzeit: '08:15', mail_wochentag: '' });
  assert.equal(r.status, 302);
  assert.equal(benFuer(db), 'taeglich');
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, 'taeglich');
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, '08:15');
  assert.match((await get(a)).text, /<option value="taeglich" selected>/);
  await post(a, '/kanaele', { benachrichtigung: 'standard' });
  assert.equal(benFuer(db), null);
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, null);
  db.close();
});

test('Task 8: fehlendes benachrichtigung lässt die Mail-Taktung unverändert', async () => {
  transport();
  const { a, db } = app();
  await alt(a, 'woechentlich');
  await post(a, '/kanaele', { mail_bereich: ['Rechnungen'] });
  assert.equal(benFuer(db), 'woechentlich');
  assert.equal(getKanalTakt(db, '1', 'mail').taktung, 'woechentlich');
  db.close();
});

test('Task 8: Wechsel auf sofort über /kanaele stellt Wartendes zu', async () => {
  transport();
  const { a, db, mailer } = app();
  await alt(a, 'taeglich');
  reiheBenachrichtigungEin(db, { to: 'anna@example.org', typ: 'zuweisung', jobId: null, variablen: { empfaengerName: 'X', jobDateiname: 'a.pdf', grund: 'G', link: 'L' } });
  assert.equal(mailer.sent.length, 0);
  const r = await post(a, '/kanaele', { benachrichtigung: 'sofort' });
  assert.equal(r.status, 302);
  assert.match(r.headers.location, /zugestellt=\d+/);
  assert.ok(mailer.sent.length >= 1);
  db.close();
});

test('Task 8: ungültiger Wert benachrichtigung -> 422, nichts gespeichert, Eingabe bleibt', async () => {
  transport();
  const { a, db } = app();
  const r = await post(a, '/kanaele', { benachrichtigung: 'stuendlich', mail_bereich: ['Spesen'], chat_taktung: 'taeglich' });
  assert.equal(r.status, 422);
  assert.match(r.text, /alert-danger/);
  assert.equal(benFuer(db), null);
  assert.equal(getKanalTakt(db, '1', 'mail'), null);
  assert.match(r.text, /<option value="taeglich" selected/);
  db.close();
});

test('Task 8: 422 an anderer Stelle behält die gewählte Mail-Taktung', async () => {
  transport();
  const { a, db } = app();
  const r = await post(a, '/kanaele', { benachrichtigung: 'woechentlich', ruhe_von: '22:00', ruhe_bis: '' });
  assert.equal(r.status, 422);
  assert.match(r.text, /<option value="woechentlich" selected>/);
  assert.equal(benFuer(db), null);
  db.close();
});

test('Task 8: wirft der Flush, ist alles gespeichert und der Redirect trägt flushFehler=1', async () => {
  transport();
  const { a, db, mailer } = app();
  await alt(a, 'taeglich');
  reiheBenachrichtigungEin(db, { to: 'anna@example.org', typ: 'zuweisung', jobId: null, variablen: { empfaengerName: 'X', jobDateiname: 'a.pdf', grund: 'G', link: 'L' } });
  // Den Flush selbst zum Werfen bringen: Nachschlagen der wartenden Mails schlägt fehl.
  db.exec('ALTER TABLE mail_log RENAME TO mail_log_weg');
  mailer.sendMail = async () => { throw new Error('kaputt'); };
  const r = await post(a, '/kanaele', { benachrichtigung: 'sofort', mail_bereich: ['Rechnungen'], chat_taktung: 'woechentlich', chat_wochentag: '3', mail_uhrzeit: '08:15', ruhe_von: '22:00', ruhe_bis: '06:00' });
  db.exec('ALTER TABLE mail_log_weg RENAME TO mail_log');
  assert.equal(r.status, 302);
  assert.match(r.headers.location, /flushFehler=1/);
  assert.equal(benFuer(db), 'sofort');
  assert.equal(getKanalTakt(db, '1', 'chat').taktung, 'woechentlich');
  assert.equal(getKanalTakt(db, '1', 'chat').wochentag, 3);
  assert.equal(getKanalTakt(db, '1', 'mail').uhrzeit, '08:15');
  const p = db.prepare('SELECT chat_ruhezeit_von v FROM personen WHERE churchtools_person_id = ?').get('1');
  assert.equal(p.v, '22:00');
  db.close();
});

test('Task 8: Wochentag-Zeile hat eigene Klasse, Standard trägt data-taeglich nur bei täglichem Gemeindestandard', async () => {
  transport();
  const { a, db } = app();
  let t = (await get(a)).text;
  assert.equal((t.match(/einst-zeile-wochentag/g) ?? []).length, 2);
  assert.equal((t.match(/einst-zeile-zeit/g) ?? []).length, 4);
  assert.doesNotMatch(t, /data-taeglich/);
  setConfigValue(db, 'mail_standard_benachrichtigung', 'taeglich');
  t = (await get(a)).text;
  assert.match(t, /<option value="standard" data-taeglich/);
  db.close();
});
