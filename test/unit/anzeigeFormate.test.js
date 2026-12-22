// Einheitliche Anzeige von Datum, Zeit und Status (Design-Durchgang 2, Vorschläge 2 und 7).
import test from 'node:test';
import assert from 'node:assert/strict';
import { datum, statusAnzeige } from '../../src/services/anzeige.js';
import { formatZeitpunkt } from '../../src/services/auditLog.js';

test('datum: ISO-Zeitpunkt und reines Datum werden TT.MM.JJJJ', () => {
  assert.equal(datum('2026-12-22T21:19:01.936Z'), '22.12.2026'); // 22:19 in Zürich
  assert.equal(datum('2026-12-22T23:30:00.000Z'), '23.12.2026'); // schon nächster Tag in Zürich
  assert.equal(datum('2026-12-31'), '31.12.2026');
});

test('datum: leer oder ungültig ergibt leeren Text, nie Invalid Date', () => {
  for (const wert of [null, undefined, '', 'kein Datum', 'NaN', 42]) {
    const text = datum(wert);
    assert.equal(text, '');
    assert.doesNotMatch(text, /Invalid|NaN|undefined/);
  }
});

test('formatZeitpunkt ohne Lokalzeit: TT.MM.JJJJ HH:MM UTC statt rohem ISO-Text', () => {
  assert.equal(formatZeitpunkt('2026-12-22T21:19:01.936Z', false), '22.12.2026 21:19 UTC');
  assert.equal(formatZeitpunkt('2026-12-22T21:19:01.936Z', true), '22.12.2026 22:19');
});

test('formatZeitpunkt: leer ergibt leeren Text, Unlesbares bleibt unverändert, nie Invalid Date', () => {
  assert.equal(formatZeitpunkt(null, true), '');
  assert.equal(formatZeitpunkt('', false), '');
  assert.equal(formatZeitpunkt('quatsch', true), 'quatsch');
  assert.equal(formatZeitpunkt('quatsch', false), 'quatsch');
});

test('statusAnzeige: lesbare Namen für Einreichende mit Farbton', () => {
  assert.deepEqual(statusAnzeige({ status: 'zugewiesen' }), { text: 'Bei Freigabe 1', farbe: 'eingeladen' });
  assert.deepEqual(statusAnzeige({ status: 'freigabe2' }), { text: 'Bei Freigabe 2', farbe: 'eingeladen' });
  assert.deepEqual(statusAnzeige({ status: 'abgeschlossen' }), { text: 'Freigegeben', farbe: 'aktiv' });
  assert.deepEqual(statusAnzeige({ status: 'abgelehnt' }), { text: 'Abgelehnt', farbe: 'fehler' });
});

test('statusAnzeige: nie ein interner Code und nie undefined', () => {
  for (const status of ['unzugewiesen', 'zugewiesen', 'kontiert', 'freigabe1', 'freigabe2', 'abgeschlossen', 'abgeholt', 'archiviert', 'abgelehnt', 'aufgesplittet', 'geloescht', 'kenntnisnahme']) {
    const { text, farbe } = statusAnzeige({ status });
    assert.notEqual(text, status, status);
    assert.ok(text && !/undefined/.test(text), status);
    assert.equal(typeof farbe, 'string');
  }
  assert.deepEqual(statusAnzeige(null), { text: '', farbe: '' });
  assert.equal(statusAnzeige({ status: 'neuer_status' }).text, 'neuer_status');
});

test('_datum.ejs: formatiert mit Helfer, zeigt ohne Helfer den Rohwert und nie «undefined»', async () => {
  const ejs = (await import('ejs')).default;
  const datei = new URL('../../views/_datum.ejs', import.meta.url).pathname;
  assert.equal(await ejs.renderFile(datei, { wert: '2026-12-31', datum }), '31.12.2026');
  assert.equal(await ejs.renderFile(datei, { wert: null, datum }), '');
  assert.equal(await ejs.renderFile(datei, { wert: '2026-12-31' }), '2026-12-31');
  assert.equal(await ejs.renderFile(datei, { wert: undefined }), '');
});
