import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalisiereName, schlageVor, erkenneSpalten, pruefeImport } from '../../src/services/kontenImport.js';

const P = (id, vorname, nachname) => ({ churchtools_person_id: id, vorname, nachname });
const personen = [P('1', 'Hans', 'Muster'), P('2', 'Anna', 'Müller'), P('3', 'Eva', 'Brun'), P('4', 'Rolf', 'Keller'), P('5', 'Lea', 'Meier'), P('6', 'Tom', 'Meier'), P('7', 'Zoë', 'Huber')];
const spalten = { kontonummer: 0, bezeichnung: 1, freigeber1: 2, stellvertreter1: 3, freigeber2: 4, stellvertreter2: 5, buchungsart: 6 };
const opt = (extra = {}) => ({ personen, bestehendeNummern: new Set(), zuordnungen: {}, ...extra });
const pruefe = (zeilen, extra = {}, kopf = false, sp = spalten) => pruefeImport(zeilen, { spalten: sp, hatKopfzeile: kopf }, opt(extra));
const ok = ['4000', 'Miete', 'Muster, Hans', 'anna mueller', 'Brun Eva', 'ROLF KELLER'];

test('normalisiereName', () => {
  assert.equal(normalisiereName('  hans  MUSTER '), 'hans muster');
  assert.equal(normalisiereName('Müller'), normalisiereName('Mueller'));
  assert.equal(normalisiereName('Mu\u0308ller'), normalisiereName('M\u00fcller'));
  assert.equal(normalisiereName('Zoë'), 'zoe');
  assert.equal(normalisiereName('Muster, Hans'), 'muster hans');
  assert.equal(normalisiereName('STRASSE Äß'), 'strasse aess');
});

test('automatische Erkennung', () => {
  const r = pruefe([ok]);
  assert.equal(r.fehler.length, 0);
  assert.equal(r.gueltig.length, 1);
  assert.equal(r.gueltig[0].freigeber1Id, '1');
  assert.equal(r.gueltig[0].stellvertreter1Id, '2');
  assert.equal(r.gueltig[0].freigeber2Id, '3');
  assert.equal(r.gueltig[0].stellvertreter2Id, '4');
  assert.deepEqual(r.namen, []);
});

test('Namensvetter', () => {
  const r = pruefe([ok], { personen: [...personen, P('8', 'Hans', 'Muster')] });
  assert.equal(r.gueltig.length, 0);
  assert.match(r.fehler[0].grund, /Hans Muster/);
  assert.match(r.fehler[0].grund, /zuordnen/);
  assert.equal(r.namen.length, 1);
  assert.equal(r.namen[0].treffer, 2);
  assert.equal(r.namen[0].gewaehlt, null);
});

test('Nachname allein zählt nicht, Anzahl zählt Zeilen', () => {
  const z = (n, m) => [n, 'X', m, 'anna mueller', 'Brun Eva', 'ROLF KELLER'];
  const r = pruefe([z('1', 'Meier'), z('2', 'Meier')]);
  assert.equal(r.namen.length, 1);
  assert.equal(r.namen[0].treffer, 0);
  assert.equal(r.namen[0].anzahl, 2);
  assert.equal(r.gueltig.length, 0);
  assert.equal(r.fehler.length, 2);
});

test('Zuordnung löst auf und bleibt in namen', () => {
  const z = ['1', 'X', 'Meier', 'anna mueller', 'Brun Eva', 'ROLF KELLER'];
  const r = pruefe([z], { zuordnungen: { meier: '5' } });
  assert.equal(r.fehler.length, 0);
  assert.equal(r.gueltig[0].freigeber1Id, '5');
  assert.equal(r.namen[0].gewaehlt, '5');
});

test('Zuordnung auf unbekannte Person', () => {
  const z = ['1', 'X', 'Meier', 'anna mueller', 'Brun Eva', 'ROLF KELLER'];
  const r = pruefe([z], { zuordnungen: { meier: '99' } });
  assert.equal(r.namen[0].gewaehlt, null);
  assert.equal(r.fehler.length, 1);
});

test('vier Rollen mit derselben Person', () => {
  const r = pruefe([['1', 'X', 'Hans Muster', 'Hans Muster', 'Hans Muster', 'Hans Muster']]);
  assert.match(r.fehler[0].grund, /vier verschiedene/);
});

test('Pflichtfelder und leere Zeilen', () => {
  const r = pruefe([['1', 'X', 'Hans Muster', 'anna mueller', 'Brun Eva', ''], ['', 'X', ...ok.slice(2)], ['1', '', ...ok.slice(2)], ['', '', '', '', '', '']]);
  assert.match(r.fehler[0].grund, /Stellvertreter 2 fehlt/);
  assert.equal(r.fehler.length, 3);
  assert.match(r.fehler[1].grund, /Kontonummer/);
  assert.match(r.fehler[2].grund, /Bezeichnung/);
  assert.equal(r.gueltig.length, 0);
});

test('bestehende und doppelte Kontonummern', () => {
  const r = pruefe([[4000, ...ok.slice(1)]], { bestehendeNummern: new Set(['4000']) });
  assert.match(r.fehler[0].grund, /existiert bereits/);
  const d = pruefe([ok, ok]);
  assert.equal(d.gueltig.length, 1);
  assert.match(d.fehler[0].grund, /mehrfach/);
  assert.equal(d.fehler[0].zeile, 2);
});

test('Buchungsart', () => {
  const m = (art) => pruefe([[...ok, art]]);
  assert.equal(m('').gueltig[0].buchungsart, 'beides');
  assert.equal(m('Gutschrift').gueltig[0].buchungsart, 'gutschrift');
  assert.equal(m('rechnung / gutschrift').gueltig[0].buchungsart, 'beides');
  assert.match(m('xy').fehler[0].grund, /Buchungsart/);
  assert.equal(pruefe([ok], {}, false, { ...spalten, buchungsart: -1 }).gueltig[0].buchungsart, 'beides');
});

test('Kopfzeile wird übersprungen, Zeilennummern bleiben', () => {
  const r = pruefe([['Konto', 'Bez'], ok], {}, true);
  assert.equal(r.gueltig[0].zeile, 2);
});

test('erkenneSpalten', () => {
  assert.deepEqual(erkenneSpalten(['Konto-Nr.', 'Bezeichnung', 'Freigeber 1', 'Stv. 1', 'Freigeber 2', 'Stellvertreter 2']),
    { kontonummer: 0, bezeichnung: 1, freigeber1: 2, stellvertreter1: 3, freigeber2: 4, stellvertreter2: 5, buchungsart: -1 });
  assert.equal(erkenneSpalten(['foo', 'Art']).buchungsart, 1);
  assert.equal(erkenneSpalten(['foo']).kontonummer, -1);
  for (const k of ['Kontoart', 'Buchungsart', 'Konto-Art']) {
    const r = erkenneSpalten(['Konto-Nr.', k]);
    assert.equal(r.buchungsart, 1);
    assert.equal(r.kontonummer, 0);
  }
});

test('schlageVor', () => {
  const v = schlageVor('Meier', personen).map((p) => p.churchtools_person_id);
  assert.deepEqual(v.slice(0, 2).sort(), ['5', '6']);
  assert.equal(schlageVor('Hans Mustr', personen)[0].churchtools_person_id, '1');
});
