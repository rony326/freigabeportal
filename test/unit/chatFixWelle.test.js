// Fix-Welle CT-Chat: kein doppelter Mail-Rückfall, Bereinigung von chat_log, Audit-Einträge, Kanalwahl ohne Transport, ct_guid-Update.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, setzeCtGuid } from '../../src/db/personenRepo.js';
import { speichereChatRaum, setzeKanalWahl, pruneChatLogOlderThan } from '../../src/db/chatRepo.js';
import { createMemoryTransport, ChatTransportFehler } from '../../src/services/chatTransport.js';
import { registriereChatTransport, stelleFaelligeChatsZu } from '../../src/services/chatZustellung.js';
import { reiheBenachrichtigungEin } from '../../src/services/notify.js';
import { aktiviereChat, aktualisiereBeitritt } from '../../src/services/chatKonto.js';

afterEach(() => registriereChatTransport(null));

const VARIABLEN = { empfaengerName: 'Max Muster', jobDateiname: 'r.pdf', grund: 'G', link: 'https://portal.example.org/x' };
const zuweisung = () => ({ to: 'm7@example.org', typ: 'zuweisung', jobId: null, variablen: VARIABLEN });
const CONFIG = { churchtools: { baseUrl: 'https://ct.example.org', syncServiceToken: 'tok' }, matrix: { serverName: 'chat.example.org' } };

function neueDb({ mail = true } = {}) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '7', vorname: 'Max', nachname: 'Muster', email: 'm7@example.org', gruppen: [], loggedInNow: false });
  setzeCtGuid(db, '7', 'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4');
  setConfigValue(db, 'chat_aktiv', '1');
  speichereChatRaum(db, '7', { status: 'aktiv', raum_id: '!raum7:memory', aktiv_seit: '2026-12-01T00:00:00Z' });
  setzeKanalWahl(db, '7', 'Rechnungen', 'chat', true);
  if (!mail) setzeKanalWahl(db, '7', 'Rechnungen', 'mail', false);
  return db;
}
const mails = (db) => db.prepare('SELECT * FROM mail_log ORDER BY id').all();
const chats = (db) => db.prepare('SELECT * FROM chat_log ORDER BY id').all();
const audit = (db, aktion) => db.prepare('SELECT * FROM audit_ereignisse WHERE aktion = ?').all(aktion);
const forbidden = () => new ChatTransportFehler('Matrix: verboten', { code: 'M_FORBIDDEN', dauerhaft: true });

test('I1: Mail + Chat gewählt, Chat scheitert dauerhaft: genau eine Mail', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { sendeText: forbidden } });
  registriereChatTransport(t);
  reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(mails(db).length, 1);
  await stelleFaelligeChatsZu(db, t);
  assert.equal(chats(db)[0].status, 'fehlgeschlagen');
  assert.equal(mails(db).length, 1);
  db.close();
});

test('I1: Mail + Chat gewählt, Chat ausgeschaltet beim Versand: genau eine Mail', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  registriereChatTransport(t);
  reiheBenachrichtigungEin(db, zuweisung());
  setConfigValue(db, 'chat_aktiv', '0');
  await stelleFaelligeChatsZu(db, t);
  assert.equal(chats(db)[0].status, 'fehlgeschlagen');
  assert.equal(mails(db).length, 1);
  db.close();
});

test('I1: nur Chat gewählt, Chat scheitert: genau ein Rückfall', async () => {
  const db = neueDb({ mail: false });
  const t = createMemoryTransport({ verhalten: { sendeText: forbidden } });
  registriereChatTransport(t);
  reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(mails(db).length, 0);
  await stelleFaelligeChatsZu(db, t);
  assert.equal(mails(db).length, 1);
  db.close();
});

test('I2: Mail-Felder der Chat-Zeile werden nach dem Versand geleert', async () => {
  const db = neueDb({ mail: false });
  const t = createMemoryTransport();
  registriereChatTransport(t);
  reiheBenachrichtigungEin(db, zuweisung());
  assert.notEqual(chats(db)[0].mail_text, '');
  await stelleFaelligeChatsZu(db, t);
  const z = chats(db)[0];
  assert.equal(z.status, 'versendet');
  assert.deepEqual([z.mail_betreff, z.mail_text, z.mail_empfaenger], ['', '', '']);
  db.close();
});

test('I2: pruneChatLogOlderThan löscht nur abgeschlossene alte Zeilen', () => {
  const db = neueDb();
  const ein = (status, am) => db.prepare(
    `INSERT INTO chat_log (person_id, typ, text, status, eingereiht_am, mail_betreff, mail_text, mail_empfaenger) VALUES ('7', 'zuweisung', 't', ?, ?, '', '', '')`
  ).run(status, am);
  ein('versendet', '2026-01-01T00:00:00.000Z');
  ein('fehlgeschlagen', '2026-01-01T00:00:00.000Z');
  ein('eingereiht', '2026-01-01T00:00:00.000Z');
  ein('geplant', '2026-01-01T00:00:00.000Z');
  ein('versendet', '2026-12-01T00:00:00.000Z');
  assert.equal(pruneChatLogOlderThan(db, '2026-06-01T00:00:00.000Z'), 2);
  assert.deepEqual(chats(db).map((z) => z.status), ['eingereiht', 'geplant', 'versendet']);
  db.close();
});

test('M1: chat_aktiv ohne registrierten Transport: nur Mail, keine chat_log-Zeile', () => {
  const db = neueDb({ mail: false });
  registriereChatTransport(null);
  const e = reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(chats(db).length, 0);
  assert.equal(mails(db).length, 1);
  assert.equal(e.chat, null);
  db.close();
});

test('M4: setzeCtGuid ändert nichts bei gleichem Wert (kein Audit-Eintrag)', () => {
  const db = neueDb();
  const vorher = db.prepare('SELECT COUNT(*) AS n FROM audit_ereignisse').get().n;
  setzeCtGuid(db, '7', 'cf21e4fd-183a-4aed-a7e7-35d0d4bfb0e4');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_ereignisse').get().n, vorher);
  setzeCtGuid(db, '7', '11111111-2222-3333-4444-555555555555');
  assert.equal(db.prepare('SELECT ct_guid FROM personen WHERE churchtools_person_id = ?').get('7').ct_guid, '11111111-2222-3333-4444-555555555555');
  db.close();
});

test('I3: Aktivieren schreibt chat_aktiviert (nur IDs/Status)', async () => {
  const db = neueDb();
  speichereChatRaum(db, '7', { status: 'nicht_eingeladen', raum_id: null });
  await aktiviereChat(db, CONFIG, createMemoryTransport(), '7');
  const a = audit(db, 'chat_aktiviert');
  assert.equal(a.length, 1);
  assert.equal(a[0].objekt, 'chat');
  assert.equal(a[0].objekt_id, '7');
  assert.deepEqual(JSON.parse(a[0].nachher), { status: 'eingeladen' });
  db.close();
});

test('I3: Raum-Reset bei leave schreibt chat_raum_zurueckgesetzt', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { beitrittsStatus: () => 'leave' } });
  await aktualisiereBeitritt(db, CONFIG, t, '7');
  const a = audit(db, 'chat_raum_zurueckgesetzt');
  assert.equal(a.length, 1);
  assert.equal(a[0].objekt_id, '7');
  assert.equal(JSON.parse(a[0].nachher).grund, 'leave');
  db.close();
});

test('I3: Raum-Reset bei dauerhaftem Zustellfehler schreibt chat_raum_zurueckgesetzt', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { sendeText: forbidden } });
  registriereChatTransport(t);
  reiheBenachrichtigungEin(db, zuweisung());
  await stelleFaelligeChatsZu(db, t);
  const a = audit(db, 'chat_raum_zurueckgesetzt');
  assert.equal(a.length, 1);
  assert.equal(JSON.parse(a[0].nachher).grund, 'M_FORBIDDEN');
  db.close();
});
