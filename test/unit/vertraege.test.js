import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMonate, fristDatum, ruecktTermin, zuerichHeute, normalisiereBetrag } from '../../src/services/vertraege.js';

test('addMonate klemmt auf Monatsende und springt zum Ankertag zurück', () => {
  assert.equal(addMonate('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonate('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonate('2026-02-28', 1, 31), '2026-03-31');
  assert.equal(addMonate('2026-11-30', 3), '2027-02-28');
  assert.equal(addMonate('2026-12-15', 1), '2027-01-15');
  assert.equal(addMonate('2026-05-31', 24), '2028-05-31');
});

test('fristDatum = Termin minus Tage', () => {
  assert.equal(fristDatum('2027-01-01', 30), '2026-12-02');
  assert.equal(fristDatum('2027-01-01', 0), '2027-01-01');
});

test('ruecktTermin: erster Termin >= heute, Anker bleibt erhalten', () => {
  assert.equal(ruecktTermin('2025-01-31', 1, '2026-11-12', 31), '2026-11-30');
  assert.equal(ruecktTermin('2026-12-01', 12, '2026-11-12', 1), '2026-12-01');
  assert.equal(ruecktTermin('2026-11-12', 1, '2026-11-12', 12), '2026-11-12');
  assert.equal(ruecktTermin('2026-11-11', 12, '2026-11-12', 11), '2027-11-11');
  assert.throws(() => ruecktTermin('2026-01-01', 0, '2026-11-12', 1));
});

test('zuerichHeute rechnet in Europe/Zurich', () => {
  assert.equal(zuerichHeute(new Date('2026-06-30T22:30:00Z')), '2026-07-01');
  assert.equal(zuerichHeute(new Date('2026-01-15T10:00:00Z')), '2026-01-15');
});

test('normalisiereBetrag', () => {
  assert.equal(normalisiereBetrag('1200'), '1200.00');
  assert.equal(normalisiereBetrag("1'200.50"), '1200.50');
  assert.equal(normalisiereBetrag('1200,5'), '1200.50');
  assert.equal(normalisiereBetrag("1'200,50"), '1200.50');
  assert.equal(normalisiereBetrag(' 49.9 '), '49.90');
  assert.equal(normalisiereBetrag(''), null);
  assert.equal(normalisiereBetrag(undefined), null);
  assert.throws(() => normalisiereBetrag('abc'), /Ungültiger Betrag/);
  assert.throws(() => normalisiereBetrag('1.2.3'), /Ungültiger Betrag/);
  assert.throws(() => normalisiereBetrag('-5'), /Ungültiger Betrag/);
  assert.throws(() => normalisiereBetrag('1.234'), /Ungültiger Betrag/);
});
