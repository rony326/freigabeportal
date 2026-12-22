import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, setzeCtGuid } from '../../src/db/personenRepo.js';
import { getChatRaum, speichereChatRaum, setzeRuhezeit } from '../../src/db/chatRepo.js';
import { setConfigValue } from '../../src/db/adminConfigRepo.js';
import { createJob } from '../../src/db/jobsRepo.js';
import { createMemoryTransport, ChatTransportFehler } from '../../src/services/chatTransport.js';
import {
  reiheChatEin, stelleChatZu, stelleFaelligeChatsZu, rueckfallAufMail, registriereChatTransport, holeChatTransport,
} from '../../src/services/chatZustellung.js';

const TOKEN = 'geheim-token-123';
const JETZT = Date.parse('2026-12-22T10:00:00Z'); // 11:00 Zürcher Zeit
const MAIL = { betreff: 'Mail-Betreff Zuweisung', text: 'Mail-Text mit Details', empfaenger: 'm7@example.org' };

function neueDb() {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '7', vorname: 'Max', nachname: 'Muster', email: 'm7@example.org', gruppen: ['10'], loggedInNow: false });
  setzeCtGuid(db, '7', 'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4');
  setConfigValue(db, 'chat_aktiv', '1');
  speichereChatRaum(db, '7', { status: 'aktiv', raum_id: '!raum7:memory', aktiv_seit: '2026-12-01T00:00:00Z' });
  for (const n of [1, 2]) createJob(db, { eingangAm: '2026-12-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: `b${n}.pdf`, pdfPfad: `/tmp/b${n}.pdf` });
  return db;
}
function person(db) {
  return db.prepare("SELECT * FROM personen WHERE churchtools_person_id = '7'").get();
}
function zeile(db, id) {
  return db.prepare('SELECT * FROM chat_log WHERE id = ?').get(id);
}
function mails(db) {
  return db.prepare('SELECT * FROM mail_log ORDER BY id').all();
}
function einreihen(db, jobId = 1, extra = {}) {
  return reiheChatEin(db, { person: person(db), typ: 'zuweisung', jobId, variablen: { belegArt: 'Rechnung' }, mail: MAIL, jetzt: JETZT, ...extra });
}
const transient = () => new ChatTransportFehler('Matrix: Zeitüberschreitung', { code: 'ZEITLIMIT' });

test('Einreihen schreibt Chat-Text, Mail-Rückfalldaten und Fälligkeit', () => {
  const db = neueDb();
  const { id, status } = einreihen(db);
  assert.equal(status, 'eingereiht');
  const z = zeile(db, id);
  assert.equal(z.person_id, '7');
  assert.equal(z.job_id, 1);
  assert.match(z.text, /Rechnung/);
  assert.equal(z.mail_betreff, MAIL.betreff);
  assert.equal(z.mail_empfaenger, MAIL.empfaenger);
  assert.equal(z.naechster_versuch_am, new Date(JETZT).toISOString());
  assert.equal(einreihen(db, 2, { geplant: true }).status, 'geplant');
  db.close();
});

test('Erfolg: versendet, Text im Transport', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  const { id } = einreihen(db);
  const r = await stelleChatZu(db, t, id, { jetzt: JETZT });
  assert.deepEqual(r, { id, status: 'versendet', beansprucht: true });
  assert.equal(t.gesendet.length, 1);
  assert.equal(t.gesendet[0].raumId, '!raum7:memory');
  assert.equal(t.gesendet[0].text, zeile(db, id).text);
  const z = zeile(db, id);
  assert.equal(z.status, 'versendet');
  assert.equal(z.versuche, 1);
  assert.ok(z.versendet_am);
  assert.equal(z.sperre_token, null);
  assert.equal(mails(db).length, 0);
  db.close();
});

test('transienter Fehler: Wiederholung mit wachsendem Abstand, nach 6 Versuchen genau eine Rückfall-Mail', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { sendeText: transient } });
  const { id } = einreihen(db);
  let jetzt = JETZT;
  let vorherAbstand = 0;
  for (let versuch = 1; versuch <= 5; versuch += 1) {
    const r = await stelleChatZu(db, t, id, { jetzt });
    assert.equal(r.status, 'eingereiht');
    const z = zeile(db, id);
    assert.equal(z.versuche, versuch);
    const naechster = Date.parse(z.naechster_versuch_am);
    assert.ok(naechster - jetzt > vorherAbstand, 'Abstand wächst');
    vorherAbstand = naechster - jetzt;
    assert.match(z.fehler_details, /ZEITLIMIT/);
    jetzt = naechster;
  }
  assert.equal(mails(db).length, 0);
  const r = await stelleChatZu(db, t, id, { jetzt });
  assert.equal(r.status, 'fehlgeschlagen');
  const z = zeile(db, id);
  assert.equal(z.status, 'fehlgeschlagen');
  assert.equal(z.versuche, 6);
  const m = mails(db);
  assert.equal(m.length, 1);
  assert.equal(m[0].betreff, MAIL.betreff);
  assert.equal(m[0].text, MAIL.text);
  assert.equal(m[0].empfaenger, MAIL.empfaenger);
  assert.equal(m[0].typ, 'zuweisung');
  assert.equal(m[0].job_id, 1);
  assert.equal(m[0].status, 'eingereiht');
  assert.equal(z.rueckfall_mail_id, m[0].id);
  const audit = db.prepare("SELECT * FROM audit_ereignisse WHERE aktion = 'chat_zustellung_fehlgeschlagen'").all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].objekt_id, String(id));

  // Zweiter Lauf / erneuter Rückfall: keine zweite Mail, kein zweiter Audit-Eintrag.
  await stelleChatZu(db, t, id, { jetzt: jetzt + 86400000 });
  await stelleFaelligeChatsZu(db, t, { jetzt: jetzt + 86400000 });
  assert.equal(rueckfallAufMail(db, zeile(db, id)), null);
  assert.equal(mails(db).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_ereignisse WHERE aktion = 'chat_zustellung_fehlgeschlagen'").get().n, 1);
  db.close();
});

test('chat_max_versuche wird beachtet und retryNachMs respektiert', async () => {
  const db = neueDb();
  setConfigValue(db, 'chat_max_versuche', '2');
  const t = createMemoryTransport({ verhalten: { sendeText: () => new ChatTransportFehler('Matrix: Anfrage fehlgeschlagen (429 M_LIMIT_EXCEEDED)', { code: 'M_LIMIT_EXCEEDED', retryNachMs: 2 * 60 * 60 * 1000 }) } });
  const { id } = einreihen(db);
  await stelleChatZu(db, t, id, { jetzt: JETZT });
  assert.equal(Date.parse(zeile(db, id).naechster_versuch_am), JETZT + 2 * 60 * 60 * 1000);
  const r = await stelleChatZu(db, t, id, { jetzt: JETZT + 2 * 60 * 60 * 1000 });
  assert.equal(r.status, 'fehlgeschlagen');
  assert.equal(mails(db).length, 1);
  db.close();
});

test('dauerhafter Fehler: sofort fehlgeschlagen, Mail, Raum zurückgesetzt', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { sendeText: () => new ChatTransportFehler('Matrix: Anfrage fehlgeschlagen (403 M_FORBIDDEN)', { code: 'M_FORBIDDEN', dauerhaft: true }) } });
  const { id } = einreihen(db);
  const r = await stelleChatZu(db, t, id, { jetzt: JETZT });
  assert.equal(r.status, 'fehlgeschlagen');
  assert.equal(zeile(db, id).versuche, 1);
  assert.equal(mails(db).length, 1);
  const raum = getChatRaum(db, '7');
  assert.equal(raum.status, 'nicht_eingeladen');
  assert.equal(raum.raum_id, null);
  assert.equal(raum.aktiv_seit, null);
  assert.match(raum.letzter_fehler, /M_FORBIDDEN/);
  assert.ok(!raum.letzter_fehler.includes(TOKEN));
  db.close();
});

test('Chat nicht mehr aktiv: kein Transportaufruf, direkt Mail-Rückfall', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  const { id } = einreihen(db);
  speichereChatRaum(db, '7', { status: 'nicht_eingeladen', raum_id: null, aktiv_seit: null });
  const r = await stelleChatZu(db, t, id, { jetzt: JETZT });
  assert.equal(r.status, 'fehlgeschlagen');
  assert.equal(t.gesendet.length, 0);
  assert.equal(zeile(db, id).fehler_details, 'Chat nicht (mehr) aktiv');
  assert.equal(mails(db).length, 1);
  db.close();
});

test('Wartungsmodus: nichts beansprucht, Versuche unverändert', async () => {
  const db = neueDb();
  setConfigValue(db, 'wartungsmodus_aktiv', '1');
  const t = createMemoryTransport();
  const { id } = einreihen(db);
  const r = await stelleChatZu(db, t, id, { jetzt: JETZT });
  assert.equal(r.beansprucht, false);
  assert.equal(t.gesendet.length, 0);
  const z = zeile(db, id);
  assert.equal(z.versuche, 0);
  assert.equal(z.status, 'eingereiht');
  assert.equal(z.sperre_token, null);
  assert.deepEqual(await stelleFaelligeChatsZu(db, t, { jetzt: JETZT }), { versendet: 0, wiederholung: 0, fehlgeschlagen: 0 });
  assert.equal(zeile(db, id).versuche, 0);
  db.close();
});

test('parallele Auslösung derselben Zeile sendet einmal', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  const { id } = einreihen(db);
  const [a, b] = await Promise.all([stelleChatZu(db, t, id, { jetzt: JETZT }), stelleChatZu(db, t, id, { jetzt: JETZT })]);
  assert.equal(t.gesendet.length, 1);
  assert.deepEqual([a.beansprucht, b.beansprucht].sort(), [false, true]);
  db.close();
});

test('Ruhezeit: Fälligkeit am Ruhezeit-Ende, davor wird nichts gesendet', async () => {
  const db = neueDb();
  setzeRuhezeit(db, '7', '22:00', '07:00');
  const nachts = Date.parse('2026-12-22T21:30:00Z'); // 22:30 Zürcher Zeit
  const { id } = einreihen(db, 1, { jetzt: nachts });
  assert.equal(zeile(db, id).naechster_versuch_am, '2026-12-23T06:00:00.000Z');
  const t = createMemoryTransport();
  assert.deepEqual(await stelleFaelligeChatsZu(db, t, { jetzt: Date.parse('2026-12-23T05:59:00Z') }), { versendet: 0, wiederholung: 0, fehlgeschlagen: 0 });
  assert.equal(t.gesendet.length, 0);
  assert.deepEqual(await stelleFaelligeChatsZu(db, t, { jetzt: Date.parse('2026-12-23T06:00:00Z') }), { versendet: 1, wiederholung: 0, fehlgeschlagen: 0 });
  assert.equal(t.gesendet.length, 1);
  db.close();
});

test('mehrere fällige Zeilen derselben Person gehen als eine Nachricht', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  const a = einreihen(db, 1).id;
  const b = einreihen(db, 2).id;
  const bilanz = await stelleFaelligeChatsZu(db, t, { jetzt: JETZT });
  assert.deepEqual(bilanz, { versendet: 2, wiederholung: 0, fehlgeschlagen: 0 });
  assert.equal(t.gesendet.length, 1);
  assert.equal(t.gesendet[0].text, '2 Ereignisse warten auf dich:\n- Rechnung Nr. 1 (Neue Rechnung zugewiesen)\n- Rechnung Nr. 2 (Neue Rechnung zugewiesen)');
  assert.equal(zeile(db, a).status, 'versendet');
  assert.equal(zeile(db, b).status, 'versendet');
  db.close();
});

test('gemeinsamer Fehlschlag einer gebündelten Nachricht: alle Zeilen fehlgeschlagen, je eine Mail', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { sendeText: () => new ChatTransportFehler('x', { code: 'M_FORBIDDEN', dauerhaft: true }) } });
  einreihen(db, 1);
  einreihen(db, 2);
  assert.deepEqual(await stelleFaelligeChatsZu(db, t, { jetzt: JETZT }), { versendet: 0, wiederholung: 0, fehlgeschlagen: 2 });
  assert.deepEqual(mails(db).map((m) => m.job_id), [1, 2]);
  db.close();
});

test('Fehlermeldung in fehler_details enthält den Token nicht', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { sendeText: () => new Error(`Bearer ${TOKEN} kaputt`) } });
  const { id } = einreihen(db);
  await stelleChatZu(db, t, id, { jetzt: JETZT });
  const z = zeile(db, id);
  assert.equal(z.status, 'eingereiht');
  assert.ok(z.fehler_details);
  assert.ok(!z.fehler_details.includes(TOKEN));
  db.close();
});

test('Transport-Registry', () => {
  assert.equal(holeChatTransport(), null);
  const t = createMemoryTransport();
  registriereChatTransport(t);
  assert.equal(holeChatTransport(), t);
  registriereChatTransport(null);
  assert.equal(holeChatTransport(), null);
});

test('stelleChatZu: noch nicht fällige Zeile (Ruhezeit) wird nicht beansprucht, ab Ruhezeit-Ende schon', async () => {
  const db = neueDb();
  setzeRuhezeit(db, '7', '10:00', '12:00'); // JETZT = 11:00 Zürcher Zeit
  const t = createMemoryTransport();
  const { id } = einreihen(db);
  const faellig = Date.parse(zeile(db, id).naechster_versuch_am);
  assert.ok(faellig > JETZT);
  assert.deepEqual(await stelleChatZu(db, t, id, { jetzt: JETZT }), { id, status: 'eingereiht', beansprucht: false });
  assert.equal(t.gesendet.length, 0);
  assert.equal(zeile(db, id).versuche, 0);
  assert.equal(zeile(db, id).sperre_token, null);
  assert.equal((await stelleChatZu(db, t, id, { jetzt: faellig })).status, 'versendet');
  assert.equal(t.gesendet.length, 1);
  db.close();
});

test('eine fehlerhafte Gruppe bricht den Lauf für spätere Personen nicht ab', async (t) => {
  const db = neueDb();
  upsertPerson(db, { id: '8', vorname: 'Eva', nachname: 'B', email: 'e8@example.org', gruppen: ['10'], loggedInNow: false });
  speichereChatRaum(db, '8', { status: 'aktiv', raum_id: '!raum8:memory', aktiv_seit: '2026-12-01T00:00:00Z' });
  const p8 = db.prepare("SELECT * FROM personen WHERE churchtools_person_id = '8'").get();
  einreihen(db, 1);
  const zweite = reiheChatEin(db, { person: p8, typ: 'zuweisung', jobId: 2, variablen: {}, mail: MAIL, jetzt: JETZT }).id;
  // Ein Fehlerobjekt, dessen Auswertung selbst wirft (ausserhalb des Transport-try/catch).
  const gift = { get dauerhaft() { throw new Error('Gift'); } };
  const transport = createMemoryTransport({ verhalten: { sendeText: (raumId) => { if (raumId === '!raum7:memory') throw gift; } } });
  const fehler = t.mock.method(console, 'error', () => {});
  const bilanz = await stelleFaelligeChatsZu(db, transport, { jetzt: JETZT });
  assert.equal(bilanz.versendet, 1);
  assert.equal(zeile(db, zweite).status, 'versendet');
  assert.ok(fehler.mock.callCount() >= 1);
  db.close();
});

test('Chat beim Versand ausgeschaltet oder ohne Transport: sofort Mail-Rückfall statt Wiederholung', async () => {
  let db = neueDb();
  setConfigValue(db, 'chat_aktiv', '0');
  const t = createMemoryTransport();
  let { id } = einreihen(db);
  assert.equal((await stelleChatZu(db, t, id, { jetzt: JETZT })).status, 'fehlgeschlagen');
  assert.equal(t.gesendet.length, 0);
  assert.equal(zeile(db, id).fehler_details, 'Chat ausgeschaltet oder nicht konfiguriert');
  assert.equal(zeile(db, id).versuche, 0);
  assert.equal(mails(db).length, 1);
  db.close();

  db = neueDb();
  ({ id } = einreihen(db));
  assert.deepEqual(await stelleFaelligeChatsZu(db, null, { jetzt: JETZT }), { versendet: 0, wiederholung: 0, fehlgeschlagen: 1 });
  assert.equal(zeile(db, id).status, 'fehlgeschlagen');
  assert.equal(mails(db).length, 1);
  db.close();
});
