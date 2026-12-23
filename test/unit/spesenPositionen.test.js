import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Browser-Skript (kein ES-Modul): wie bei aufsplitten-assistent.js als Text laden; die reine Logik steht in module.exports.
const modul = { exports: {} };
new Function('module', readFileSync(new URL('../../public/js/spesen-positionen.js', import.meta.url), 'utf8'))(modul);
const { rappen, summe, formatiere, hatDaten } = modul.exports;

test('rappen: gleiches Betragsformat wie der Server (Punkt oder Komma, höchstens 2 Stellen)', () => {
  assert.equal(rappen('61.75'), 6175);
  assert.equal(rappen(' 61,5 '), 6150);
  assert.equal(rappen('7'), 700);
  for (const ungueltig of ['', 'abc', '-1', '1.234', '1.', "1'000"]) assert.equal(rappen(ungueltig), null, ungueltig);
});

test('summe: leere und ungültige Beträge zählen nicht, Rundung ohne Gleitkommafehler', () => {
  assert.equal(summe(['10.10', '20,20', '', 'x']), 3030);
  assert.equal(summe(['0.10', '0.20']), 30);
  assert.equal(summe([]), 0);
});

test('formatiere: immer zwei Nachkommastellen', () => {
  assert.equal(formatiere(0), '0.00');
  assert.equal(formatiere(3030), '30.30');
  assert.equal(formatiere(5), '0.05');
  assert.equal(formatiere(123456789), '1234567.89');
});

test('hatDaten: eine Position mit irgendeiner Eingabe verlangt eine Rückfrage, eine leere nicht', () => {
  assert.equal(hatDaten({ konto: '', betrag: '', datum: '', zweck: '', beleg: false }), false);
  assert.equal(hatDaten({ konto: '', betrag: ' ', datum: '', zweck: '', beleg: false }), false);
  assert.equal(hatDaten({ konto: '3', betrag: '', datum: '', zweck: '', beleg: false }), true);
  assert.equal(hatDaten({ konto: '', betrag: '1', datum: '', zweck: '', beleg: false }), true);
  assert.equal(hatDaten({ konto: '', betrag: '', datum: '', zweck: '', beleg: true }), true);
});
