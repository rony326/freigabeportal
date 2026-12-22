import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { setConfigValue } from '../../src/db/adminConfigRepo.js';
import { TYP_ZU_KEY_INFIX } from '../../src/services/mailTemplates.js';
import { CHAT_AUSGESCHLOSSENE_TYPEN } from '../../src/services/kanalwahl.js';
import { CHAT_VARIABLEN, renderChatText, chatLinksAktiv } from '../../src/services/chatTexte.js';

const LINK = 'https://portal.example.ch/kontierung/42';

test('Text enthält Belegart und Nummer', () => {
  const db = openDatabase(':memory:');
  const t = renderChatText(db, 'zuweisung', { jobId: 42, variablen: { belegArt: 'Rechnung', link: LINK } });
  assert.match(t, /Rechnung/);
  assert.match(t, /42/);
});

test('nicht erlaubte Variablen erscheinen nie, auch nicht bei Platzhalter in der Vorlage', () => {
  const db = openDatabase(':memory:');
  setConfigValue(db, 'chat_vorlage_zuweisung', 'A %betrag% B %kreditorName% C %iban% D %jobDateiname% E %grund% F %belegArt%');
  const t = renderChatText(db, 'zuweisung', { jobId: 1, variablen: {
    betrag: '99.90', kreditorName: 'Geheim AG', iban: 'CH93', jobDateiname: 'x.pdf', grund: 'Grund', belegArt: 'Rechnung',
  } });
  for (const s of ['99.90', 'Geheim', 'CH93', 'x.pdf', 'Grund', '%']) assert.ok(!t.includes(s), s);
  assert.match(t, /Rechnung/);
});

test('Zeilenumbrüche entfernt, Länge begrenzt', () => {
  const db = openDatabase(':memory:');
  setConfigValue(db, 'chat_vorlage_zuweisung', 'Hallo %empfaengerName%');
  assert.equal(renderChatText(db, 'zuweisung', { jobId: 1, variablen: { empfaengerName: 'Anna\r\nMuster' } }), 'Hallo AnnaMuster');
  const lang = renderChatText(db, 'zuweisung', { jobId: 1, variablen: { empfaengerName: 'x'.repeat(500) } });
  assert.equal(lang, `Hallo ${'x'.repeat(200)}`);
});

test('Links aus: Verweis ohne http, unabhängig von mail_links_aktiv', () => {
  const db = openDatabase(':memory:');
  setConfigValue(db, 'mail_links_aktiv', '1');
  assert.equal(chatLinksAktiv(db), false);
  const t = renderChatText(db, 'zuweisung', { jobId: 42, variablen: { belegArt: 'Rechnung', link: LINK } });
  assert.ok(!t.includes('http'));
  assert.match(t, /Menü «Belege» → «Beleg öffnen», Nummer 42/);
});

test('Links an: Adresse steht, auch wenn mail_links_aktiv aus', () => {
  const db = openDatabase(':memory:');
  setConfigValue(db, 'chat_links_aktiv', '1');
  setConfigValue(db, 'mail_links_aktiv', '0');
  const t = renderChatText(db, 'zuweisung', { jobId: 42, variablen: { belegArt: 'Rechnung', link: LINK } });
  assert.ok(t.includes(LINK));
});

test('jedes chatfähige Mailtyp hat einen Text, kein Wurf, keine Reste', () => {
  const db = openDatabase(':memory:');
  const typen = [...Object.keys(TYP_ZU_KEY_INFIX), 'sicherheitsalarm'].filter((x) => !CHAT_AUSGESCHLOSSENE_TYPEN.has(x));
  for (const typ of typen) {
    const t = renderChatText(db, typ, { jobId: null, variablen: { link: LINK, portalName: 'P', belegArt: 'Rechnung' } });
    assert.ok(t.length > 0 && !t.includes('%') && !t.includes('http'), typ);
  }
  assert.match(renderChatText(db, 'unbekannt', { jobId: null, variablen: { portalName: 'P' } }), /Neue Benachrichtigung im P/);
  assert.deepEqual(CHAT_VARIABLEN, ['empfaengerName', 'belegArt', 'vorgangsnummer', 'link', 'portalName', 'stunden']);
});
