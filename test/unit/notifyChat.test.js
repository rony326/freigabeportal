// Chat als zweiter Zustellkanal in services/notify.js (Kanalwahl, Taktung, Rückfall, Vertretung, Wartungsmodus).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, setzeCtGuid, setFerienmodus } from '../../src/db/personenRepo.js';
import { speichereChatRaum, setzeKanalWahl, setzeKanalTakt, setzeRuhezeit } from '../../src/db/chatRepo.js';
import { createMemoryTransport } from '../../src/services/chatTransport.js';
import { registriereChatTransport } from '../../src/services/chatZustellung.js';
import { stelleEintraegeZu } from '../../src/services/mailZustellung.js';
import {
  reiheBenachrichtigungEin, sendNotification, sendNotificationMitVertretung, sendeNotificationsImHintergrund,
} from '../../src/services/notify.js';

const VARIABLEN = { empfaengerName: 'Max Muster', jobDateiname: 'r.pdf', grund: 'G', link: 'https://portal.example.org/x' };

afterEach(() => registriereChatTransport(null));

function stubMailer() {
  const sent = [];
  return { sent, async sendMail(mail) { sent.push(mail); } };
}

// Person 7 mit GUID; `chat`: Chat global an + aktiver Raum + Wahl «Rechnungen» per Chat; `mail`: Mail-Wahl für «Rechnungen».
function neueDb({ chat = true, mail = true, raum = 'aktiv' } = {}) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '7', vorname: 'Max', nachname: 'Muster', email: 'm7@example.org', gruppen: [], loggedInNow: false });
  setzeCtGuid(db, '7', 'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4');
  setConfigValue(db, 'chat_aktiv', '1');
  speichereChatRaum(db, '7', { status: raum, raum_id: '!raum7:memory', aktiv_seit: '2026-12-01T00:00:00Z' });
  if (chat) setzeKanalWahl(db, '7', 'Rechnungen', 'chat', true);
  registriereChatTransport(createMemoryTransport()); // Chat gilt nur mit registriertem Transport; Tests können ihn ersetzen
  if (!mail) setzeKanalWahl(db, '7', 'Rechnungen', 'mail', false);
  return db;
}
const mails = (db) => db.prepare('SELECT * FROM mail_log ORDER BY id').all();
const chats = (db) => db.prepare('SELECT * FROM chat_log ORDER BY id').all();
// Wartet, bis `bedingung()` wahr ist (Hintergrundzustellung), höchstens ~2 s.
async function warte(bedingung, { timeoutMs = 2000 } = {}) {
  const ende = Date.now() + timeoutMs;
  while (!bedingung()) {
    if (Date.now() > ende) assert.fail('Bedingung nicht rechtzeitig erfüllt');
    await new Promise((r) => setTimeout(r, 5));
  }
}
// Für Negativprüfungen: laufende Hintergrundarbeit abschliessen lassen.
const ruhe = () => new Promise((r) => setTimeout(r, 50));
// Ruhezeit, die jetzt (Zürcher Zeit) aktiv ist: eine Stunde zurück bis eine Stunde voraus.
function ruhezeitJetzt() {
  const teile = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zurich', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date()).map(({ type, value }) => [type, Number(value)]));
  const min = teile.hour * 60 + teile.minute;
  const hhmm = (m) => { const x = ((m % 1440) + 1440) % 1440; return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; };
  return [hhmm(min - 60), hhmm(min + 60)];
}
const zuweisung = (to = 'm7@example.org') => ({ to, typ: 'zuweisung', jobId: null, variablen: VARIABLEN });

test('(a) Person ohne Chatwahl: bisheriges Ergebnis, chat null, keine chat_log-Zeile', async () => {
  const db = neueDb({ chat: false });
  const e = reiheBenachrichtigungEin(db, zuweisung());
  assert.deepEqual(e, { id: e.id, status: 'eingereiht', chat: null });
  assert.equal(mails(db).length, 1);
  assert.equal(chats(db).length, 0);
  const mailer = stubMailer();
  const r = await sendNotification(db, mailer, zuweisung());
  assert.deepEqual(Object.keys(r).sort(), ['beansprucht', 'id', 'status']);
  assert.equal(r.status, 'versendet');
  assert.equal(chats(db).length, 0);
  db.close();
});

test('(a2) unbekannte Adresse: nur Mail wie bisher', () => {
  const db = neueDb();
  const e = reiheBenachrichtigungEin(db, zuweisung('fremd@example.org'));
  assert.equal(e.status, 'eingereiht');
  assert.equal(e.chat, null);
  assert.equal(chats(db).length, 0);
  db.close();
});

test('(b) Mail + Chat: je eine Zeile, beide zugestellt', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  registriereChatTransport(t);
  const mailer = stubMailer();
  const r = await sendNotification(db, mailer, zuweisung());
  assert.equal(r.status, 'versendet');
  assert.equal(r.chat.status, 'eingereiht');
  await warte(() => chats(db)[0].status === 'versendet');
  assert.equal(mails(db).length, 1);
  assert.equal(mails(db)[0].status, 'versendet');
  assert.equal(chats(db).length, 1);
  assert.equal(chats(db)[0].status, 'versendet');
  // Mail und Chat gewählt: kein Rückfall nötig; nach dem Versand sind die Rückfall-Felder geleert.
  assert.equal(chats(db)[0].rueckfall_noetig, 0);
  assert.deepEqual([chats(db)[0].mail_betreff, chats(db)[0].mail_text, chats(db)[0].mail_empfaenger], ['', '', '']);
  assert.equal(mailer.sent.length, 1);
  assert.equal(t.gesendet.length, 1);
  db.close();
});

test('(c) nur Chat, aktiv: keine mail_log-Zeile, status chat, sendNotification stellt zu', async () => {
  const db = neueDb({ mail: false });
  const e = reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(e.id, null);
  assert.equal(e.status, 'chat');
  assert.equal(e.chat.status, 'eingereiht');
  assert.equal(mails(db).length, 0);

  const t = createMemoryTransport();
  registriereChatTransport(t);
  const mailer = stubMailer();
  const r = await sendNotification(db, mailer, zuweisung());
  assert.equal(r.id, null);
  assert.equal(r.status, 'chat');
  await warte(() => chats(db)[1].status === 'versendet');
  assert.equal(mailer.sent.length, 0);
  assert.equal(mails(db).length, 0);
  assert.equal(chats(db)[1].status, 'versendet');
  assert.equal(t.gesendet.length, 1);

  // stelleEintraegeZu: 'chat' ist kein Mailversand und kein Fehler; die Chat-Zeile wird mitzugestellt.
  const bilanz = await stelleEintraegeZu(db, mailer, [e]);
  assert.deepEqual(bilanz, { versendet: 0, wiederholung: 0, fehlgeschlagen: 0, geplant: 0 });
  await warte(() => chats(db)[0].status === 'versendet');
  assert.equal(mailer.sent.length, 0);

  // Ohne registrierten Transport (Chat nicht konfiguriert) geht die Benachrichtigung per Mail, ohne chat_log-Zeile.
  registriereChatTransport(null);
  const ohne = await sendNotification(db, mailer, zuweisung());
  await ruhe();
  assert.equal(ohne.status, 'versendet');
  assert.equal(chats(db).length, 2);
  assert.equal(mails(db).length, 1);
  db.prepare('DELETE FROM mail_log').run();
  // Hintergrundvariante wirft nicht und stellt ebenfalls zu.
  registriereChatTransport(t);
  const [h] = sendeNotificationsImHintergrund(db, mailer, [zuweisung()]);
  assert.equal(h.status, 'chat');
  await warte(() => chats(db)[2].status === 'versendet');
  assert.equal(mails(db).length, 0);
  db.close();
});

test('(d) nur Chat gewählt, Raum nicht aktiv: Mail wie bisher', async () => {
  const db = neueDb({ mail: false, raum: 'eingeladen' });
  const e = reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(e.status, 'eingereiht');
  assert.equal(e.chat, null);
  assert.equal(mails(db).length, 1);
  assert.equal(chats(db).length, 0);
  db.close();
});

test('(e) geteilte Adresse: nur Mail', () => {
  const db = neueDb({ mail: false });
  upsertPerson(db, { id: '8', vorname: 'Eva', nachname: 'Muster', email: 'M7@example.org', gruppen: [], loggedInNow: false });
  const e = reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(e.status, 'eingereiht');
  assert.equal(e.chat, null);
  assert.equal(chats(db).length, 0);
  db.close();
});

test('(f) sync-fehler: nur Mail, auch bei Chat-Wahl im Bereich', () => {
  const db = neueDb({ mail: false });
  setzeKanalWahl(db, '7', 'System & Sicherheit', 'chat', true);
  setzeKanalWahl(db, '7', 'System & Sicherheit', 'mail', false);
  const e = reiheBenachrichtigungEin(db, { to: 'm7@example.org', typ: 'sync-fehler', jobId: null, variablen: { fehlerDetails: 'x', zeitpunkt: 'z', link: 'l' } });
  assert.equal(e.status, 'eingereiht');
  assert.equal(e.chat, null);
  assert.equal(chats(db).length, 0);
  db.close();
});

test('(g) Vertretung: Stellvertretung erhält nach ihrer eigenen Wahl', async () => {
  const db = neueDb({ chat: false }); // Person 7 nur Mail
  upsertPerson(db, { id: '9', vorname: 'Vera', nachname: 'Vertretung', email: 'v9@example.org', gruppen: [], loggedInNow: false });
  setzeCtGuid(db, '9', 'AB21E4FD-183A-4AED-A7E7-35D0D4BFB0E4');
  speichereChatRaum(db, '9', { status: 'aktiv', raum_id: '!raum9:memory', aktiv_seit: '2026-12-01T00:00:00Z' });
  setzeKanalWahl(db, '9', 'Rechnungen', 'chat', true);
  setzeKanalWahl(db, '9', 'Rechnungen', 'mail', false);
  setFerienmodus(db, '7', { von: '2000-01-01', bis: '2999-01-01', stellvertreterId: '9' });
  const t = createMemoryTransport();
  registriereChatTransport(t);
  const mailer = stubMailer();
  const person = db.prepare("SELECT * FROM personen WHERE churchtools_person_id = '7'").get();
  const [eigen, vertretung] = await sendNotificationMitVertretung(db, mailer, { person, typ: 'zuweisung', jobId: null, variablen: VARIABLEN });
  await warte(() => chats(db)[0]?.status === 'versendet');
  assert.equal(eigen.status, 'versendet');
  assert.equal(vertretung.status, 'chat');
  assert.deepEqual(mailer.sent.map((m) => m.to), ['m7@example.org']);
  assert.equal(chats(db).length, 1);
  assert.equal(chats(db)[0].person_id, '9');
  assert.equal(chats(db)[0].status, 'versendet');
  assert.deepEqual(t.gesendet.map((g) => g.raumId), ['!raum9:memory']);
  db.close();
});

test('(h) Chat-Takt täglich: zuweisung geplant, reminder bleibt sofort', () => {
  const db = neueDb({ mail: false });
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '07:00' });
  const e = reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(e.status, 'chat');
  assert.equal(e.chat.status, 'geplant');
  assert.equal(chats(db)[0].status, 'geplant');
  const r = reiheBenachrichtigungEin(db, { to: 'm7@example.org', typ: 'reminder', jobId: null, variablen: { jobDateiname: 'a.pdf', stunden: 24, link: 'L' } });
  assert.equal(r.status, 'chat');
  assert.equal(r.chat.status, 'eingereiht');
  // Mail-Taktung bleibt unabhängig: mit Mail-Wahl geht die Mail sofort, der Chat in den Digest.
  setzeKanalWahl(db, '7', 'Rechnungen', 'mail', true);
  const beide = reiheBenachrichtigungEin(db, zuweisung());
  assert.equal(beide.status, 'eingereiht');
  assert.equal(beide.chat.status, 'geplant');
  db.close();
});

test('(i) Wartungsmodus: nichts gesendet', async () => {
  const db = neueDb();
  setConfigValue(db, 'wartungsmodus_aktiv', '1');
  const t = createMemoryTransport();
  registriereChatTransport(t);
  const mailer = stubMailer();
  await sendNotification(db, mailer, zuweisung());
  await ruhe();
  assert.equal(mailer.sent.length, 0);
  assert.equal(t.gesendet.length, 0);
  assert.equal(mails(db)[0].status, 'eingereiht');
  assert.equal(mails(db)[0].versuche, 0);
  assert.equal(chats(db)[0].status, 'eingereiht');
  assert.equal(chats(db)[0].versuche, 0);
  db.close();
});

test('Einreihen ist atomar: scheitert die Mail-Zeile, bleibt auch keine Chat-Zeile', () => {
  const db = neueDb();
  db.exec("CREATE TRIGGER mail_kaputt BEFORE INSERT ON mail_log BEGIN SELECT RAISE(ABORT, 'kaputt'); END");
  assert.throws(() => reiheBenachrichtigungEin(db, zuweisung()), /kaputt/);
  assert.equal(chats(db).length, 0);
  db.close();
});

test('Chat-Einreihen scheitert: Mail wird trotzdem eingereiht', () => {
  const db = neueDb({ mail: false });
  db.exec("CREATE TRIGGER chat_kaputt BEFORE INSERT ON chat_log BEGIN SELECT RAISE(ABORT, 'kaputt'); END");
  const fehler = console.error;
  console.error = () => {};
  try {
    const e = reiheBenachrichtigungEin(db, zuweisung());
    assert.equal(e.status, 'eingereiht');
    assert.equal(e.chat, null);
  } finally {
    console.error = fehler;
  }
  assert.equal(mails(db).length, 1);
  db.close();
});

test('Ruhezeit aktiv: Sofortzustellung hält sich daran (sendNotification und stelleEintraegeZu)', async () => {
  const db = neueDb({ mail: false });
  setzeRuhezeit(db, '7', ...ruhezeitJetzt());
  const t = createMemoryTransport();
  registriereChatTransport(t);
  const mailer = stubMailer();
  const r = await sendNotification(db, mailer, zuweisung());
  assert.equal(r.status, 'chat');
  const e = reiheBenachrichtigungEin(db, zuweisung());
  await stelleEintraegeZu(db, mailer, [e]);
  await ruhe();
  assert.equal(t.gesendet.length, 0);
  assert.deepEqual(chats(db).map((c) => [c.status, c.versuche]), [['eingereiht', 0], ['eingereiht', 0]]);
  for (const c of chats(db)) assert.ok(Date.parse(c.naechster_versuch_am) > Date.now());
  assert.equal(mailer.sent.length, 0);
  db.close();
});

// sicherheitsalarm hat kein Ereignis mit Vorlagentyp (bereichFuerTyp -> null) und geht deshalb heute nie in den Chat;
// iban-aenderung ist der zweite durchbrechende Typ und chatfähig.
test('Ruhezeit aktiv: iban-aenderung durchbricht sie und geht sofort', async () => {
  const db = neueDb({ mail: false });
  setzeKanalWahl(db, '7', 'Warnungen', 'chat', true);
  setzeKanalWahl(db, '7', 'Warnungen', 'mail', false);
  setzeRuhezeit(db, '7', ...ruhezeitJetzt());
  const t = createMemoryTransport();
  registriereChatTransport(t);
  const r = await sendNotification(db, stubMailer(), { to: 'm7@example.org', typ: 'iban-aenderung', jobId: null, variablen: { iban: 'CH..1', aktion: 'hinzugefügt', geaendertVon: 'X', zeitpunkt: 'Z', link: 'L' } });
  assert.equal(r.status, 'chat');
  await warte(() => t.gesendet.length === 1);
  assert.equal(chats(db)[0].status, 'versendet');
  db.close();
});
