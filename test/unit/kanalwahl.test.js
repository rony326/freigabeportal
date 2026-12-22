import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { setConfigValue } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, getPersonById, setzeCtGuid } from '../../src/db/personenRepo.js';
import {
  getChatRaum, speichereChatRaum, setzeKanalWahl, listKanalWahl, getKanalTakt, setzeKanalTakt, setzeRuhezeit, markiereDigestGesendet,
} from '../../src/db/chatRepo.js';
import {
  CHAT_AUSGESCHLOSSENE_TYPEN, DURCHBRICH_RUHEZEIT_TYPEN, bereichFuerTyp, personFuerChat, kanalEntscheidung, taktFuer,
  fruehesterChatZeitpunkt, digestFaellig,
} from '../../src/services/kanalwahl.js';

const GUID = '123e4567-e89b-42d3-a456-426614174000';

function neueDb({ chat = true, aktiv = true } = {}) {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@x.ch', gruppen: [] });
  setzeCtGuid(db, '1', GUID);
  if (chat) setConfigValue(db, 'chat_aktiv', '1');
  speichereChatRaum(db, '1', { status: aktiv ? 'aktiv' : 'eingeladen', raum_id: '!r:x' });
  return db;
}
const person = (db) => getPersonById(db, '1');

test('bereichFuerTyp und Konstanten', () => {
  assert.equal(bereichFuerTyp('zuweisung'), 'Rechnungen');
  assert.equal(bereichFuerTyp('gibts-nicht'), null);
  for (const t of ['sync-fehler', 'iban-warnung', 'spesen-bestaetigung', 'audit-pruefnummer', 'testmail']) assert.ok(CHAT_AUSGESCHLOSSENE_TYPEN.has(t));
  assert.ok(DURCHBRICH_RUHEZEIT_TYPEN.has('sicherheitsalarm') && DURCHBRICH_RUHEZEIT_TYPEN.has('iban-aenderung'));
});

test('kanalEntscheidung: Standard nur Mail, Chat nur nach Wahl', () => {
  const db = neueDb();
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }), { mail: true, chat: false });
  setzeKanalWahl(db, '1', 'Rechnungen', 'chat', true);
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }), { mail: true, chat: true });
  setzeKanalWahl(db, '1', 'Rechnungen', 'mail', false);
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }), { mail: false, chat: true });
});

test('kanalEntscheidung: Admin-Standard für Chat-Bereiche', () => {
  const db = neueDb();
  setConfigValue(db, 'chat_standard_bereiche', 'Rechnungen\nSpesen');
  assert.equal(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }).chat, true);
  setzeKanalWahl(db, '1', 'Rechnungen', 'chat', false);
  assert.equal(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }).chat, false);
});

test('kanalEntscheidung: Chat aus, ausgeschlossen, nicht aktiv, ohne GUID -> Mail', () => {
  let db = neueDb({ chat: false });
  setzeKanalWahl(db, '1', 'Rechnungen', 'chat', true); setzeKanalWahl(db, '1', 'Rechnungen', 'mail', false);
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }), { mail: true, chat: false });
  db = neueDb();
  setzeKanalWahl(db, '1', 'System & Sicherheit', 'chat', true); setzeKanalWahl(db, '1', 'System & Sicherheit', 'mail', false);
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'sync-fehler' }), { mail: true, chat: false });
  db = neueDb({ aktiv: false });
  setzeKanalWahl(db, '1', 'Rechnungen', 'chat', true); setzeKanalWahl(db, '1', 'Rechnungen', 'mail', false);
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }), { mail: true, chat: false });
  db = neueDb();
  setzeKanalWahl(db, '1', 'Rechnungen', 'chat', true); setzeKanalWahl(db, '1', 'Rechnungen', 'mail', false);
  setzeCtGuid(db, '1', null);
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'zuweisung' }), { mail: true, chat: false });
});

test('kanalEntscheidung: unbekannter Typ -> nur Mail', () => {
  const db = neueDb();
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'unbekannt' }), { mail: true, chat: false });
});

test('personFuerChat: genau eine aktive Person', () => {
  const db = neueDb();
  assert.equal(personFuerChat(db, 'A@X.ch').churchtools_person_id, '1');
  assert.equal(personFuerChat(db, 'niemand@x.ch'), null);
  upsertPerson(db, { id: '2', vorname: 'C', nachname: 'D', email: 'a@x.ch', gruppen: [] });
  assert.equal(personFuerChat(db, 'a@x.ch'), null);
  db.prepare('UPDATE personen SET aktiv = 0 WHERE churchtools_person_id = ?').run('2');
  assert.equal(personFuerChat(db, 'a@x.ch').churchtools_person_id, '1');
});

test('taktFuer: Rückfallkette', () => {
  const db = neueDb();
  assert.deepEqual(taktFuer(db, '1', 'chat'), { taktung: 'sofort', uhrzeit: '07:00', wochentag: 1 });
  setConfigValue(db, 'mail_standard_benachrichtigung', 'taeglich');
  assert.equal(taktFuer(db, '1', 'chat').taktung, 'taeglich');
  assert.equal(taktFuer(db, '1', 'mail').taktung, 'taeglich');
  db.prepare("UPDATE personen SET benachrichtigung = 'woechentlich' WHERE churchtools_person_id = '1'").run();
  assert.equal(taktFuer(db, '1', 'mail').taktung, 'woechentlich');
  assert.equal(taktFuer(db, '1', 'chat').taktung, 'taeglich');
  setzeKanalTakt(db, '1', 'chat', { taktung: 'woechentlich', uhrzeit: '18:15', wochentag: 5 });
  assert.deepEqual(taktFuer(db, '1', 'chat'), { taktung: 'woechentlich', uhrzeit: '18:15', wochentag: 5 });
});

test('chatRepo: Raum, Wahl, Takt, Ruhezeit, Digest', () => {
  const db = neueDb();
  assert.equal(getChatRaum(db, '1').status, 'aktiv');
  assert.equal(getChatRaum(db, '9'), null);
  speichereChatRaum(db, '1', { status: 'fehler', letzter_fehler: 'x' });
  assert.equal(getChatRaum(db, '1').raum_id, '!r:x');
  assert.equal(getChatRaum(db, '1').letzter_fehler, 'x');
  setzeKanalWahl(db, '1', 'Spesen', 'chat', true);
  setzeKanalWahl(db, '1', 'Spesen', 'chat', false);
  assert.deepEqual(listKanalWahl(db, '1'), [{ bereich: 'Spesen', kanal: 'chat', aktiv: 0 }]);
  assert.equal(getKanalTakt(db, '1', 'chat'), null);
  setzeKanalTakt(db, '1', 'chat', { taktung: 'taeglich', uhrzeit: '08:00', wochentag: null });
  markiereDigestGesendet(db, '1', 'chat', '2027-01-01T07:00:00.000Z');
  const t = getKanalTakt(db, '1', 'chat');
  assert.equal(t.taktung, 'taeglich'); assert.equal(t.digest_zuletzt_am, '2027-01-01T07:00:00.000Z');
  setzeKanalTakt(db, '1', 'chat', { taktung: 'sofort', uhrzeit: null, wochentag: null });
  assert.equal(getKanalTakt(db, '1', 'chat').digest_zuletzt_am, '2027-01-01T07:00:00.000Z');
  setzeRuhezeit(db, '1', '22:00', '07:00');
  assert.equal(person(db).chat_ruhezeit_von, '22:00');
  setzeRuhezeit(db, '1', null, null);
  assert.equal(person(db).chat_ruhezeit_bis, null);
});

const ruhe = { chat_ruhezeit_von: '22:00', chat_ruhezeit_bis: '07:00' };

test('fruehesterChatZeitpunkt: Ruhezeit 22-07', () => {
  // Winter: Zürich = UTC+1
  assert.equal(fruehesterChatZeitpunkt(ruhe, 'zuweisung', new Date('2027-01-10T22:30:00Z')).toISOString(), '2027-01-11T06:00:00.000Z');
  assert.equal(fruehesterChatZeitpunkt(ruhe, 'zuweisung', new Date('2027-01-11T04:00:00Z')).toISOString(), '2027-01-11T06:00:00.000Z');
  const mittag = new Date('2027-01-11T11:00:00Z');
  assert.equal(fruehesterChatZeitpunkt(ruhe, 'zuweisung', mittag).getTime(), mittag.getTime());
  const nacht = new Date('2027-01-10T22:30:00Z');
  assert.equal(fruehesterChatZeitpunkt(ruhe, 'sicherheitsalarm', nacht).getTime(), nacht.getTime());
  assert.equal(fruehesterChatZeitpunkt(ruhe, 'iban-aenderung', nacht).getTime(), nacht.getTime());
  assert.equal(fruehesterChatZeitpunkt({ chat_ruhezeit_von: null, chat_ruhezeit_bis: null }, 'zuweisung', nacht).getTime(), nacht.getTime());
});

test('fruehesterChatZeitpunkt: Sommerzeitbeginn 2027-03-28', () => {
  // 27.3. 23:30 MEZ (22:30 UTC) -> 28.3. 07:00 MESZ = 05:00 UTC (nicht 06:00)
  assert.equal(fruehesterChatZeitpunkt(ruhe, 'zuweisung', new Date('2027-03-27T22:30:00Z')).toISOString(), '2027-03-28T05:00:00.000Z');
  // Nicht existierende Ortszeit 02:30 -> nächster gültiger Zeitpunkt (03:30 MESZ = 01:30 UTC)
  const luecke = { chat_ruhezeit_von: '22:00', chat_ruhezeit_bis: '02:30' };
  assert.equal(fruehesterChatZeitpunkt(luecke, 'zuweisung', new Date('2027-03-27T22:30:00Z')).toISOString(), '2027-03-28T01:30:00.000Z');
  // Ruhezeit ohne Mitternacht
  const tag = { chat_ruhezeit_von: '12:00', chat_ruhezeit_bis: '13:00' };
  assert.equal(fruehesterChatZeitpunkt(tag, 'zuweisung', new Date('2027-01-10T11:30:00Z')).toISOString(), '2027-01-10T12:00:00.000Z');
});

test('digestFaellig: täglich 07:00', () => {
  const takt = { taktung: 'taeglich', uhrzeit: '07:00', wochentag: 1 };
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-11T05:59:00Z'), zuletztAm: null }), false);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-11T06:00:00Z'), zuletztAm: null }), true);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-11T09:00:00Z'), zuletztAm: '2027-01-11T06:00:10.000Z' }), false);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-11T06:00:00Z'), zuletztAm: '2027-01-10T06:00:10.000Z' }), true);
  assert.equal(digestFaellig({ ...takt, taktung: 'sofort' }, { jetzt: new Date('2027-01-11T09:00:00Z'), zuletztAm: null }), false);
});

test('digestFaellig: wöchentlich Montag', () => {
  const takt = { taktung: 'woechentlich', uhrzeit: '07:00', wochentag: 1 };
  // 2027-01-11 ist ein Montag, 2027-01-12 ein Dienstag
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-11T06:00:00Z'), zuletztAm: null }), true);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-12T06:00:00Z'), zuletztAm: null }), false);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-11T09:00:00Z'), zuletztAm: '2027-01-11T06:00:10.000Z' }), false);
});

test('digestFaellig: Grenzen der Uhrzeit (täglich 08:15)', () => {
  const takt = { taktung: 'taeglich', uhrzeit: '08:15', wochentag: 1 };
  // Winter: Zürich = UTC+1
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-12T07:14:59Z') }), false);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-12T07:15:00Z') }), true);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-12T22:59:00Z') }), true); // 23:59 Zürich
  assert.equal(digestFaellig({ ...takt, uhrzeit: '00:00' }, { jetzt: new Date('2027-01-11T23:00:00Z') }), true); // 00:00 Zürich
});

test('digestFaellig: wöchentlich Mittwoch (Wochentag 3)', () => {
  const takt = { taktung: 'woechentlich', uhrzeit: '18:30', wochentag: 3 };
  // 2027-01-13 ist ein Mittwoch
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-13T17:29:00Z') }), false);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-13T17:30:00Z') }), true);
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-11T17:30:00Z') }), false); // Montag
  assert.equal(digestFaellig(takt, { jetzt: new Date('2027-01-14T17:30:00Z') }), false); // Donnerstag, nichts verpasst
});

test('digestFaellig: wöchentlich holt einen verpassten Termin nach', () => {
  const takt = { taktung: 'woechentlich', uhrzeit: '07:00', wochentag: 1 };
  const dienstag = new Date('2027-01-12T10:00:00Z'); // Termin war Montag 11.1. 07:00 (06:00Z)
  // Zuletzt vor dem Termin gesendet und die älteste Zeile wartete schon zum Termin -> nachholen
  assert.equal(digestFaellig(takt, { jetzt: dienstag, zuletztAm: '2027-01-04T06:00:10.000Z', aeltesteZeile: '2027-01-08T09:00:00.000Z' }), true);
  // Nie gesendet: die älteste wartende Zeile zählt
  assert.equal(digestFaellig(takt, { jetzt: dienstag, aeltesteZeile: '2027-01-08T09:00:00.000Z' }), true);
  // Zeile erst nach dem Termin eingereiht -> bis zum nächsten Montag warten
  assert.equal(digestFaellig(takt, { jetzt: dienstag, zuletztAm: '2027-01-04T06:00:10.000Z', aeltesteZeile: '2027-01-11T08:00:00.000Z' }), false);
  assert.equal(digestFaellig(takt, { jetzt: dienstag, aeltesteZeile: '2027-01-11T08:00:00.000Z' }), false);
  // Termin bedient (zuletzt nach dem Termin gesendet) -> nicht fällig
  assert.equal(digestFaellig(takt, { jetzt: dienstag, zuletztAm: '2027-01-11T06:00:10.000Z' }), false);
  // Nur zuletztAm bekannt und vor dem letzten Termin -> fällig
  assert.equal(digestFaellig(takt, { jetzt: dienstag, zuletztAm: '2027-01-04T06:00:10.000Z' }), true);
  // Am Termintag selbst vor der Uhrzeit zählt der Termin der Vorwoche
  const montagFrueh = new Date('2027-01-11T05:00:00Z');
  assert.equal(digestFaellig(takt, { jetzt: montagFrueh, aeltesteZeile: '2027-01-05T09:00:00.000Z' }), false);
  assert.equal(digestFaellig(takt, { jetzt: montagFrueh, aeltesteZeile: '2027-01-03T09:00:00.000Z' }), true);
  // Am selben Tag schon gesendet (Nachholen am Morgen) -> der Termin am Abend desselben Tages wartet nicht doppelt
  const abend = { ...takt, uhrzeit: '20:00' };
  assert.equal(digestFaellig(abend, { jetzt: new Date('2027-01-11T19:30:00Z'), zuletztAm: '2027-01-11T08:00:00.000Z', aeltesteZeile: '2027-01-11T09:00:00.000Z' }), false);
});

test('Uhrzeiten ausserhalb 00:00-23:59 gelten als ungültig', () => {
  const db = neueDb();
  for (const falsch of ['24:00', '25:99', '07:60', '7:5', 'x']) {
    setzeKanalTakt(db, '1', 'chat', { taktung: 'taeglich', uhrzeit: falsch, wochentag: null });
    assert.equal(taktFuer(db, '1', 'chat').uhrzeit, '07:00', falsch);
    assert.equal(digestFaellig({ taktung: 'taeglich', uhrzeit: falsch, wochentag: 1 }, { jetzt: new Date('2027-01-12T22:00:00Z') }), false, falsch);
  }
  setzeKanalTakt(db, '1', 'chat', { taktung: 'taeglich', uhrzeit: '23:45', wochentag: null });
  assert.equal(taktFuer(db, '1', 'chat').uhrzeit, '23:45');
  assert.equal(fruehesterChatZeitpunkt({ chat_ruhezeit_von: '22:00', chat_ruhezeit_bis: '24:30' }, 'zuweisung', new Date('2027-01-10T22:30:00Z')).toISOString(), '2027-01-10T22:30:00.000Z');
});

test('sicherheitsalarm und iban-aenderung: chatfähig und durchbrechen die Ruhezeit', () => {
  assert.equal(bereichFuerTyp('sicherheitsalarm'), 'System & Sicherheit');
  assert.equal(bereichFuerTyp('iban-aenderung'), 'Warnungen');
  const db = neueDb();
  setzeKanalWahl(db, '1', 'System & Sicherheit', 'chat', true);
  setzeKanalWahl(db, '1', 'Warnungen', 'chat', true);
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'sicherheitsalarm' }), { mail: true, chat: true });
  assert.deepEqual(kanalEntscheidung(db, { person: person(db), typ: 'iban-aenderung' }), { mail: true, chat: true });
  const nacht = new Date('2027-01-10T22:30:00Z');
  for (const typ of ['sicherheitsalarm', 'iban-aenderung']) assert.equal(fruehesterChatZeitpunkt(ruhe, typ, nacht).getTime(), nacht.getTime());
});

test('digestFaellig täglich: wartet auf den gewählten Zeitpunkt (Bezug letzter Digest / älteste Zeile)', () => {
  const takt = { taktung: 'taeglich', uhrzeit: '08:15', wochentag: 1 };
  const um = (tag, hhmm) => new Date(`${tag}T${hhmm}:00+01:00`);
  // (a) um 08:15 wartete nichts; Zeile kommt um 14:00 -> um 14:05 nicht fällig, am Folgetag um 08:15 schon
  const a = { zuletztAm: '2026-12-20T07:15:10.000Z', aeltesteZeile: um('2026-12-22', '14:00').toISOString() };
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '14:05'), ...a }), false);
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-23', '08:10'), ...a }), false);
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-23', '08:15'), ...a }), true);
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '14:05'), aeltesteZeile: a.aeltesteZeile }), false);
  // (b) Zeile wartete schon vor der Uhrzeit, noch nicht gesendet -> ab 08:15 fällig
  const b = { zuletztAm: '2026-12-21T07:15:10.000Z', aeltesteZeile: um('2026-12-22', '07:00').toISOString() };
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '08:14'), ...b }), false);
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '08:15'), ...b }), true);
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '11:00'), ...b }), true);
  // (c) Zeile seit gestern Abend, System um 08:15 aus -> um 09:00 nachholen
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '09:00'), zuletztAm: '2026-12-21T07:15:10.000Z', aeltesteZeile: um('2026-12-21', '20:00').toISOString() }), true);
  // ... auch nach Mitternacht vor der Uhrzeit (Termin von gestern verpasst)
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-23', '07:00'), zuletztAm: '2026-12-21T07:15:10.000Z', aeltesteZeile: um('2026-12-22', '07:00').toISOString() }), true);
  // (d) nach dem Termin schon gesendet -> nicht nochmals
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '15:00'), zuletztAm: um('2026-12-22', '08:15').toISOString(), aeltesteZeile: um('2026-12-22', '07:00').toISOString() }), false);
  // Ohne Bezug: wie bisher (Uhrzeit heute erreicht)
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '14:05') }), true);
  assert.equal(digestFaellig(takt, { jetzt: um('2026-12-22', '08:00') }), false);
});
