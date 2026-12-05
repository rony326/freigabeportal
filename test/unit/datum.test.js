import { test } from 'node:test';
import assert from 'node:assert/strict';
import { istKalenderdatum, verschiebeJahre, datumsFehler } from '../../src/utils/datum.js';

test('istKalenderdatum: nur echte Kalendertage im Format JJJJ-MM-TT', () => {
  for (const gut of ['2026-12-05', '2024-02-29', '2000-01-01']) assert.equal(istKalenderdatum(gut), true, gut);
  for (const schlecht of ['2026-02-31', '2025-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '05.12.2026', '2026-1-5', '', null, undefined, ['2026-12-05'], 20261205]) {
    assert.equal(istKalenderdatum(schlecht), false, String(schlecht));
  }
});

test('verschiebeJahre: gleiches Datum im anderen Jahr, 29. Februar weicht auf den 28. aus', () => {
  assert.equal(verschiebeJahre('2026-12-05', 2), '2028-12-05');
  assert.equal(verschiebeJahre('2026-12-05', -2), '2024-12-05');
  assert.equal(verschiebeJahre('2024-02-29', 1), '2025-02-28');
});

test('datumsFehler: kein Datum, kein Kalendertag, zu früh, zu spät, sonst null', () => {
  const grenzen = { fruehestens: '2024-12-05', spaetestens: '2026-12-05' };
  assert.equal(datumsFehler('2026-02-31', grenzen), 'ungueltig');
  assert.equal(datumsFehler('quatsch', grenzen), 'ungueltig');
  assert.equal(datumsFehler('1900-01-01', grenzen), 'zu_frueh');
  assert.equal(datumsFehler('9999-01-01', grenzen), 'zu_spaet');
  assert.equal(datumsFehler('2024-12-05', grenzen), null);
  assert.equal(datumsFehler('2026-12-05', grenzen), null);
  assert.equal(datumsFehler('2026-12-05', {}), null);
});
