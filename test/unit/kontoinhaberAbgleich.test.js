import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kontoinhaberPasstZuPerson } from '../../src/services/paymentApproval.js';

const anna = { vorname: 'Anna', nachname: 'Müller' };

test('M8: Kontoinhaber passt, wenn Vor- und Nachname der Person darin vorkommen', () => {
  for (const inhaber of ['Anna Müller', 'Müller Anna', 'MUELLER ANNA', 'Anna und Peter Müller', 'Müller-Meier Anna', 'Anna  Mueller', 'Frau Anna Müller, Bern']) {
    assert.equal(kontoinhaberPasstZuPerson(inhaber, anna), true, inhaber);
  }
});

test('M8: Kontoinhaber passt nicht, wenn Vor- oder Nachname fehlt oder ein anderer Name dasteht', () => {
  for (const inhaber of ['Peter Müller', 'Anna Meier', 'A. Müller', 'Verein Jugend', 'Annabelle Müllerhans']) {
    assert.equal(kontoinhaberPasstZuPerson(inhaber, anna), false, inhaber);
  }
});

test('M8: mehrteilige Namen und Akzente', () => {
  assert.equal(kontoinhaberPasstZuPerson('Rene von Gunten', { vorname: 'René', nachname: 'von Gunten' }), true);
  assert.equal(kontoinhaberPasstZuPerson('Hans Peter Frei', { vorname: 'Hans-Peter', nachname: 'Frei' }), true);
  assert.equal(kontoinhaberPasstZuPerson('Hans Frei', { vorname: 'Hans-Peter', nachname: 'Frei' }), false);
});

test('M8: ohne bekannte Person gibt es keinen Vergleich (kein Hinweis)', () => {
  assert.equal(kontoinhaberPasstZuPerson('Irgendwer', null), true);
  assert.equal(kontoinhaberPasstZuPerson('Irgendwer', { vorname: '', nachname: '' }), true);
});
