// Chat-Digest (eine Sammelnachricht je Person), persönliche Digest-Uhrzeiten für Chat und Mail und der Hintergrundlauf
// mail-zustellung, der die Chat-Arbeit mit erledigt (services/chatZustellung.js, services/mailZustellung.js, services/cronJobs.js).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, setzeCtGuid } from '../../src/db/personenRepo.js';
import { setzeBenachrichtigung } from '../../src/services/benachrichtigung.js';
import { getChatRaum, getKanalTakt, setzeKanalTakt, setzeRuhezeit, speichereChatRaum } from '../../src/db/chatRepo.js';
import { createJob } from '../../src/db/jobsRepo.js';
import { listMailLog } from '../../src/db/mailLogRepo.js';
import { createMemoryTransport, ChatTransportFehler } from '../../src/services/chatTransport.js';
import { reiheChatEin, stelleChatDigestsZu, stelleFaelligeChatsZu, registriereChatTransport } from '../../src/services/chatZustellung.js';
import { reiheBenachrichtigungEin } from '../../src/services/notify.js';
import { runMailDigestJob, runMailZustellungJob } from '../../src/services/cronJobs.js';

const CONFIG = { publicBaseUrl: 'https://portal.example.org', matrix: { serverName: 'chat.church.tools' } };
const MAIL = { betreff: 'Mail-Betreff', text: 'Mail-Text', empfaenger: 'm7@example.org' };
// Winter: Zürich = UTC+1. 2026-12-22 ist ein Dienstag.
const UM = (hhmm, tag = '2026-12-22') => Date.parse(`${tag}T${hhmm}:00+01:00`);

afterEach(() => registriereChatTransport(null));

function stubMailer() {
  const sent = [];
  return { sent, async sendMail(mail) { sent.push(mail); } };
}

function neueDb({ chatAktiv = true } = {}) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '7', vorname: 'Max', nachname: 'Muster', email: 'm7@example.org', gruppen: [], loggedInNow: false });
  setzeCtGuid(db, '7', 'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4');
  if (chatAktiv) setConfigValue(db, 'chat_aktiv', '1');
  speichereChatRaum(db, '7', { status: 'aktiv', raum_id: '!raum7:memory', aktiv_seit: '2026-12-01T00:00:00Z' });
  createJob(db, { eingangAm: '2026-12-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'b1.pdf', pdfPfad: '/tmp/b1.pdf' });
  createJob(db, { eingangAm: '2026-12-01T00:00:00.000Z', quelle: 'spesen', absender: null, dateiname: 'b2.pdf', pdfPfad: '/tmp/b2.pdf' });
  return db;
}
const person = (db, id = '7') => db.prepare('SELECT * FROM personen WHERE churchtools_person_id = ?').get(id);
const chats = (db) => db.prepare('SELECT * FROM chat_log ORDER BY id').all();
function geplant(db, jobId, jetzt, extra = {}) {
  return reiheChatEin(db, { person: person(db), typ: 'zuweisung', jobId, variablen: { belegArt: 'Rechnung' }, mail: { ...MAIL, betreff: `Betreff ${jobId}` }, geplant: true, jetzt, ...extra }).id;
}

test('Chat-Digest: zwei geplante Zeilen einer Person ergeben eine Sammelnachricht', async () => {
  const db = neueDb();
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:15', wochentag: null });
  geplant(db, 1, UM('07:00'));
  geplant(db, 2, UM('07:30'));
  const t = createMemoryTransport();
  const r = await stelleChatDigestsZu(db, t, { jetzt: UM('08:15'), publicBaseUrl: CONFIG.publicBaseUrl });
  assert.equal(r.versendet, 2);
  assert.equal(r.fehlgeschlagen, 0);
  assert.equal(t.gesendet.length, 1);
  const text = t.gesendet[0].text;
  assert.match(text, /^2 Ereignisse warten auf dich:/);
  assert.match(text, /- Rechnung Nr\. 1 \(Neue Rechnung zugewiesen\)/);
  assert.match(text, /- Spesen-Position Nr\. 2 \(Neue Rechnung zugewiesen\)/);
  // Links im Chat aus (Standard): Verweis statt Adresse
  assert.match(text, /Menü «Arbeit» → «Aufgaben»/);
  assert.ok(!text.includes('https://'));
  assert.ok(!/Dich/.test(text));
  assert.ok(chats(db).every((z) => z.status === 'versendet'));
  assert.equal(getKanalTakt(db, '7', 'chat').digest_zuletzt_am, new Date(UM('08:15')).toISOString());
  assert.equal(listMailLog(db).length, 0);
  db.close();
});

test('Chat-Digest mit Links im Chat: Adresse der Aufgaben', async () => {
  const db = neueDb();
  setConfigValue(db, 'chat_links_aktiv', '1');
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:15', wochentag: null });
  geplant(db, 1, UM('07:00'));
  const t = createMemoryTransport();
  await stelleChatDigestsZu(db, t, { jetzt: UM('08:15'), publicBaseUrl: CONFIG.publicBaseUrl });
  assert.match(t.gesendet[0].text, /^1 Ereignis wartet auf dich:\n- Rechnung Nr\. 1/);
  assert.match(t.gesendet[0].text, /https:\/\/portal\.example\.org\/pool/);
  db.close();
});

test('Chat-Digest: Uhrzeit 08:15 -> um 08:10 nichts, um 08:15 die Sammelnachricht, danach nichts mehr', async () => {
  const db = neueDb();
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:15', wochentag: null });
  geplant(db, 1, UM('07:00'));
  const t = createMemoryTransport();
  assert.deepEqual(await stelleChatDigestsZu(db, t, { jetzt: UM('08:10') }), { versendet: 0, wiederholung: 0, fehlgeschlagen: 0 });
  assert.equal(t.gesendet.length, 0);
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('08:15') })).versendet, 1);
  assert.equal(t.gesendet.length, 1);
  geplant(db, 2, UM('08:20'));
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('08:20') })).versendet, 0);
  assert.equal(t.gesendet.length, 1);
  assert.equal(chats(db)[1].status, 'geplant');
  // Am Folgetag zur Uhrzeit geht die neue Zeile hinaus
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('08:15', '2026-12-23') })).versendet, 1);
  assert.equal(t.gesendet.length, 2);
  db.close();
});

test('Chat-Digest wöchentlich: nur am gewählten Wochentag', async () => {
  const db = neueDb();
  setzeKanalTakt(db, '7', 'chat', { taktung: 'woechentlich', uhrzeit: '07:00', wochentag: 4 }); // Donnerstag
  geplant(db, 1, UM('06:00'));
  const t = createMemoryTransport();
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('09:00') })).versendet, 0); // Dienstag
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('09:00', '2026-12-23') })).versendet, 0); // Mittwoch
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('07:00', '2026-12-24') })).versendet, 1); // Donnerstag
  assert.equal(t.gesendet.length, 1);
  db.close();
});

test('Chat-Digest: Taktung auf sofort gewechselt -> Geplantes geht im nächsten Lauf', async () => {
  const db = neueDb();
  setzeKanalTakt(db, '7', 'chat', { taktung: 'woechentlich', uhrzeit: '07:00', wochentag: 4 });
  geplant(db, 1, UM('06:00'));
  setzeKanalTakt(db, '7', 'chat', { taktung: 'sofort', uhrzeit: null, wochentag: null });
  const t = createMemoryTransport();
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('09:00') })).versendet, 1);
  db.close();
});

test('Chat-Digest endgültig fehlgeschlagen: Rückfall als Mail je Zeile', async () => {
  const db = neueDb();
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:00', wochentag: null });
  geplant(db, 1, UM('07:00'));
  geplant(db, 2, UM('07:10'));
  const t = createMemoryTransport({ verhalten: { sendeText: () => new ChatTransportFehler('weg', { code: 'M_FORBIDDEN', dauerhaft: true }) } });
  const r = await stelleChatDigestsZu(db, t, { jetzt: UM('08:00') });
  assert.equal(r.fehlgeschlagen, 2);
  assert.ok(chats(db).every((z) => z.status === 'fehlgeschlagen' && z.rueckfall_mail_id != null));
  assert.deepEqual(listMailLog(db).map((m) => m.betreff).sort(), ['Betreff 1', 'Betreff 2']);
  db.close();
});

test('Chat-Digest vorübergehend fehlgeschlagen: Zeilen gehen in die Wiederholung der Outbox', async () => {
  const db = neueDb();
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:00', wochentag: null });
  geplant(db, 1, UM('07:00'));
  geplant(db, 2, UM('07:10'));
  let kaputt = true;
  const t = createMemoryTransport({ verhalten: { sendeText: () => (kaputt ? new ChatTransportFehler('Zeitlimit', { code: 'ZEITLIMIT' }) : undefined) } });
  const r = await stelleChatDigestsZu(db, t, { jetzt: UM('08:00') });
  assert.equal(r.wiederholung, 2);
  assert.ok(chats(db).every((z) => z.status === 'eingereiht' && z.versuche === 1));
  kaputt = false;
  const bilanz = await stelleFaelligeChatsZu(db, t, { jetzt: UM('09:00'), publicBaseUrl: CONFIG.publicBaseUrl });
  assert.equal(bilanz.versendet, 2);
  assert.equal(t.gesendet.length, 1);
  assert.match(t.gesendet[0].text, /^2 Ereignisse warten auf dich:/);
  assert.equal(listMailLog(db).length, 0);
  db.close();
});

test('Chat-Digest bei ausgeschaltetem Chat oder ohne Transport: sofort Mail-Rückfall', async () => {
  for (const fall of ['aus', 'ohneTransport']) {
    const db = neueDb({ chatAktiv: fall !== 'aus' });
    setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:00', wochentag: null });
    geplant(db, 1, UM('07:00'));
    const t = fall === 'aus' ? createMemoryTransport() : null;
    const r = await stelleChatDigestsZu(db, t, { jetzt: UM('08:00') });
    assert.equal(r.fehlgeschlagen, 1, fall);
    assert.equal(chats(db)[0].fehler_details, 'Chat ausgeschaltet oder nicht konfiguriert');
    assert.equal(chats(db)[0].versuche, 0);
    assert.equal(listMailLog(db).length, 1);
    if (t) assert.equal(t.gesendet.length, 0);
    db.close();
  }
});

test('Ruhezeit-zurückgehaltene Sofort-Nachrichten kommen nach dem Ende als eine Sammelnachricht', async () => {
  const db = neueDb();
  setzeRuhezeit(db, '7', '22:00', '07:00');
  for (const [jobId, zeit] of [[1, '23:00'], [2, '23:30']]) {
    reiheChatEin(db, { person: person(db), typ: 'zuweisung', jobId, variablen: { belegArt: 'Rechnung' }, mail: MAIL, jetzt: UM(zeit) });
  }
  const t = createMemoryTransport();
  assert.equal((await stelleFaelligeChatsZu(db, t, { jetzt: UM('06:55', '2026-12-23') })).versendet, 0);
  const bilanz = await stelleFaelligeChatsZu(db, t, { jetzt: UM('07:00', '2026-12-23'), publicBaseUrl: CONFIG.publicBaseUrl });
  assert.equal(bilanz.versendet, 2);
  assert.equal(t.gesendet.length, 1);
  assert.match(t.gesendet[0].text, /^2 Ereignisse warten auf dich:\n- Rechnung Nr\. 1 \(Neue Rechnung zugewiesen\)\n- Spesen-Position Nr\. 2/);
  db.close();
});

// --- Persönliche Mail-Digest-Uhrzeit ---

function mailPerson(db, id, email, wahl) {
  upsertPerson(db, { id, vorname: `V${id}`, nachname: `N${id}`, email, gruppen: [], loggedInNow: false });
  setzeBenachrichtigung(db, id, wahl);
}
// Einreihzeit auf die simulierte Uhr setzen (reiheBenachrichtigungEin nimmt die echte Uhr).
function zuweisung(db, to, n, eingereihtAm = UM('06:00')) {
  const r = reiheBenachrichtigungEin(db, { to, typ: 'zuweisung', jobId: null, variablen: { empfaengerName: 'X', jobDateiname: `r${n}.pdf`, grund: 'G', link: 'L' } });
  db.prepare('UPDATE mail_log SET eingereiht_am = ? WHERE id = ?').run(new Date(eingereihtAm).toISOString(), r.id);
  return r;
}

test('eigene Mail-Digest-Uhrzeit: Tagesjob überspringt, mail-zustellung bedient zur gewählten Zeit', async () => {
  const db = neueDb({ chatAktiv: false });
  mailPerson(db, '1', 'eigen@example.org', 'taeglich');
  mailPerson(db, '2', 'standard@example.org', 'taeglich');
  setzeKanalTakt(db, '1', 'mail', { taktung: 'taeglich', uhrzeit: '16:30', wochentag: null });
  zuweisung(db, 'eigen@example.org', 1);
  zuweisung(db, 'standard@example.org', 2);

  const morgen = stubMailer();
  const r = await runMailDigestJob(db, CONFIG, morgen, { jetzt: new Date(UM('07:00')) });
  assert.equal(r.status, 'erfolg');
  assert.deepEqual(morgen.sent.map((m) => m.to), ['standard@example.org']);
  assert.equal(listMailLog(db).find((m) => m.empfaenger === 'eigen@example.org').status, 'geplant');

  const frueh = stubMailer();
  await runMailZustellungJob(db, CONFIG, frueh, { jetzt: UM('16:15') });
  assert.equal(frueh.sent.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cron_log WHERE job = 'mail-zustellung'").get().n, 0);

  const zeit = stubMailer();
  const r2 = await runMailZustellungJob(db, CONFIG, zeit, { jetzt: UM('16:30') });
  assert.equal(r2.status, 'erfolg');
  assert.deepEqual(zeit.sent.map((m) => m.to), ['eigen@example.org']);
  assert.match(zeit.sent[0].subject, /Zusammenfassung/);
  assert.equal(listMailLog(db).find((m) => m.empfaenger === 'eigen@example.org').status, 'versendet');
  assert.equal(getKanalTakt(db, '1', 'mail').digest_zuletzt_am, new Date(UM('16:30')).toISOString());
  const log = db.prepare("SELECT details FROM cron_log WHERE job = 'mail-zustellung'").all();
  assert.equal(log.length, 1);
  assert.match(log[0].details, /persönliche Digest-Mails: 1/);

  // Neuer Eintrag am selben Abend wartet bis morgen 16:30
  zuweisung(db, 'eigen@example.org', 3, UM('16:45'));
  const abend = stubMailer();
  await runMailZustellungJob(db, CONFIG, abend, { jetzt: UM('17:00') });
  assert.equal(abend.sent.length, 0);
  const folgetag = stubMailer();
  await runMailZustellungJob(db, CONFIG, folgetag, { jetzt: UM('16:30', '2026-12-23') });
  assert.deepEqual(folgetag.sent.map((m) => m.to), ['eigen@example.org']);
  db.close();
});

test('geteilte Adresse mit eigener Uhrzeit: alter Weg über den Tagesjob', async () => {
  const db = neueDb({ chatAktiv: false });
  mailPerson(db, '1', 'geteilt@example.org', 'taeglich');
  mailPerson(db, '2', 'geteilt@example.org', 'taeglich');
  setzeKanalTakt(db, '1', 'mail', { taktung: 'taeglich', uhrzeit: '16:30', wochentag: null });
  zuweisung(db, 'geteilt@example.org', 1);
  const zeit = stubMailer();
  await runMailZustellungJob(db, CONFIG, zeit, { jetzt: UM('16:30') });
  assert.equal(zeit.sent.length, 0);
  const morgen = stubMailer();
  await runMailDigestJob(db, CONFIG, morgen, { jetzt: new Date(UM('07:00', '2026-12-23')) });
  assert.deepEqual(morgen.sent.map((m) => m.to), ['geteilt@example.org']);
  db.close();
});

// --- Hintergrundlauf mail-zustellung erledigt die Chat-Arbeit ---

test('mail-zustellung: Chat-Wiederholung, Chat-Digest und Beitrittsprüfung im selben Lauf; ohne Arbeit kein Protokoll', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  registriereChatTransport(t);
  const mailer = stubMailer();

  // Ohne Arbeit: kein cron_log-Eintrag
  const leer = await runMailZustellungJob(db, CONFIG, mailer, { jetzt: UM('09:00') });
  assert.equal(leer.status, 'uebersprungen');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cron_log WHERE job = 'mail-zustellung'").get().n, 0);

  // Fällige Sofort-Zeile und fälliger Digest einer zweiten Person
  upsertPerson(db, { id: '8', vorname: 'Eva', nachname: 'Beispiel', email: 'e8@example.org', gruppen: [], loggedInNow: false });
  setzeCtGuid(db, '8', 'AB21E4FD-183A-4AED-A7E7-35D0D4BFB0E4');
  speichereChatRaum(db, '8', { status: 'aktiv', raum_id: '!raum8:memory', aktiv_seit: '2026-12-01T00:00:00Z' });
  setzeKanalTakt(db, '8', 'chat', { taktung: 'taeglich', uhrzeit: '09:00', wochentag: null });
  reiheChatEin(db, { person: person(db), typ: 'zuweisung', jobId: 1, variablen: { belegArt: 'Rechnung' }, mail: MAIL, jetzt: UM('08:00') });
  reiheChatEin(db, { person: person(db, '8'), typ: 'zuweisung', jobId: 2, variablen: { belegArt: 'Rechnung' }, mail: { ...MAIL, empfaenger: 'e8@example.org' }, geplant: true, jetzt: UM('08:00') });
  // Eingeladene Person 9: Beitritt wird geprüft
  upsertPerson(db, { id: '9', vorname: 'Ida', nachname: 'Neu', email: 'i9@example.org', gruppen: [], loggedInNow: false });
  setzeCtGuid(db, '9', 'BB21E4FD-183A-4AED-A7E7-35D0D4BFB0E4');
  speichereChatRaum(db, '9', { status: 'eingeladen', raum_id: '!raum9:memory' });

  const r = await runMailZustellungJob(db, CONFIG, mailer, { jetzt: UM('09:00') });
  assert.equal(r.status, 'erfolg');
  assert.equal(t.gesendet.length, 2);
  assert.ok(chats(db).every((z) => z.status === 'versendet'));
  assert.equal(getChatRaum(db, '9').status, 'aktiv');
  const log = db.prepare("SELECT details FROM cron_log WHERE job = 'mail-zustellung'").all();
  assert.equal(log.length, 1);
  assert.match(log[0].details, /Chat versendet: 1/);
  assert.match(log[0].details, /Chat-Digests versendet: 1/);
  assert.match(log[0].details, /Chat-Räume geändert: 1/);
  db.close();
});

test('mail-zustellung: fällige Chat-Zeilen ohne registrierten Transport fallen sofort auf Mail zurück', async () => {
  const db = neueDb();
  reiheChatEin(db, { person: person(db), typ: 'zuweisung', jobId: 1, variablen: { belegArt: 'Rechnung' }, mail: MAIL, jetzt: UM('08:00') });
  const mailer = stubMailer();
  const r = await runMailZustellungJob(db, CONFIG, mailer, { jetzt: UM('09:00') });
  assert.notEqual(r.status, 'uebersprungen');
  assert.equal(chats(db)[0].status, 'fehlgeschlagen');
  assert.equal(chats(db)[0].fehler_details, 'Chat ausgeschaltet oder nicht konfiguriert');
  assert.equal(listMailLog(db).length, 1);
  db.close();
});

test('Chat-Digest täglich: kommt eine Zeile erst nach der Uhrzeit (ohne Digest an diesem Tag), wartet sie bis zum nächsten Tag', async () => {
  const db = neueDb();
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:15', wochentag: null });
  geplant(db, 1, UM('14:00'));
  const t = createMemoryTransport();
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('14:05') })).versendet, 0);
  assert.equal((await stelleChatDigestsZu(db, t, { jetzt: UM('08:15', '2026-12-23') })).versendet, 1);
  db.close();
});

test('Wartungsmodus: mail-zustellung schreibt für Chat-/Digest-Arbeit keinen Lauf', async () => {
  const db = neueDb();
  setConfigValue(db, 'wartungsmodus_aktiv', '1');
  setzeKanalTakt(db, '7', 'chat', { taktung: 'taeglich', uhrzeit: '08:00', wochentag: null });
  geplant(db, 1, UM('07:00'));
  reiheChatEin(db, { person: person(db), typ: 'zuweisung', jobId: 2, variablen: { belegArt: 'Rechnung' }, mail: MAIL, jetzt: UM('08:00') });
  const r = await runMailZustellungJob(db, CONFIG, stubMailer(), { jetzt: UM('09:00') });
  assert.equal(r.status, 'uebersprungen');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cron_log WHERE job = 'mail-zustellung'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_ereignisse WHERE objekt = 'hintergrundlauf'").get().n, 0);
  db.close();
});

test('persönlicher Mail-Digest: Zeile nach der Uhrzeit ohne Digest am selben Tag wartet bis morgen', async () => {
  const db = neueDb({ chatAktiv: false });
  mailPerson(db, '1', 'eigen@example.org', 'taeglich');
  setzeKanalTakt(db, '1', 'mail', { taktung: 'taeglich', uhrzeit: '08:15', wochentag: null });
  zuweisung(db, 'eigen@example.org', 1, UM('14:00'));
  const mittag = stubMailer();
  assert.equal((await runMailZustellungJob(db, CONFIG, mittag, { jetzt: UM('14:05') })).status, 'uebersprungen');
  assert.equal(mittag.sent.length, 0);
  const morgen = stubMailer();
  await runMailZustellungJob(db, CONFIG, morgen, { jetzt: UM('08:15', '2026-12-23') });
  assert.equal(morgen.sent.length, 1);
  db.close();
});
