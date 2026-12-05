// public/js/portal.js läuft im Browser; hier nur die Zusage, dass die Fehlerliste den Tastaturfokus bekommt
// (das Verhalten selbst prüft der Browser-Durchgang, siehe docs/pruefbericht-2026-12-05.md, Abschnitt 5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const wurzel = new URL('../../', import.meta.url).pathname;

test('portal.js focuses the element marked data-fehler-fokus after load', () => {
  const quelle = readFileSync(`${wurzel}public/js/portal.js`, 'utf8');
  assert.match(quelle, /querySelector\('\[data-fehler-fokus\]'\)/);
  assert.match(quelle, /setAttribute\('tabindex', '-1'\)/);
});

test('every view that lists form errors in a red box marks it with data-fehler-fokus', () => {
  const ohne = [];
  for (const ordner of ['views', 'views/admin']) {
    for (const datei of readdirSync(`${wurzel}${ordner}`).filter((d) => d.endsWith('.ejs'))) {
      const zeilen = readFileSync(`${wurzel}${ordner}/${datei}`, 'utf8').split('\n');
      zeilen.forEach((zeile, i) => {
        const block = zeilen.slice(i, i + 4).join(' ');
        const istFehlerliste = /class="alert alert-danger"/.test(zeile) && /(errors|fehler)\.forEach/.test(block);
        if (istFehlerliste && !/data-fehler-fokus/.test(zeile)) ohne.push(`${ordner}/${datei}:${i + 1}`);
      });
    }
  }
  assert.deepEqual(ohne, []);
});
