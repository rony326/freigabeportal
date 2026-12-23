// Rückmeldungen 2026-10-26 (Live-Portal, Dunkelmodus): statische Absicherung der CSS-Korrekturen.
// Die Browserprüfung (npm run test:responsive: schliessen, kontrast) misst die Wirkung.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const css = readFileSync(new URL('../../public/css/portal.css', import.meta.url), 'utf8');

test('kompakte "Gespeichert."-Meldung: ✕ im Fluss statt absolut darunter heraushängend, Touch 44 px', () => {
  assert.match(css, /\.alert-kompakt\.alert-dismissible \.btn-close \{[^}]*position: static;/);
  const touch = css.slice(css.indexOf('@media (pointer: coarse)'));
  assert.match(touch, /\.alert-kompakt\.alert-dismissible \.btn-close \{\s*padding: calc\(\(44px - 1em\) \/ 2\);/);
});

test('jede einzeilige Erfolgsmeldung neben einem Knopf trägt alert-kompakt', () => {
  const dir = new URL('../../views/admin/', import.meta.url);
  for (const datei of readdirSync(dir).filter((d) => d.endsWith('.ejs'))) {
    const src = readFileSync(new URL(datei, dir), 'utf8');
    for (const m of src.matchAll(/class="alert [^"]*alert-dismissible[^"]*d-inline-flex[^"]*"/g)) {
      assert.match(m[0], /alert-kompakt/, `${datei}: ${m[0]}`);
    }
  }
});

test('farbig hinterlegte Tabellenzeilen: gedämpfte Schrift, Links und Umriss-Knopf aus der Zeilenschrift', () => {
  assert.match(css, /\.table > tbody > tr\[class\*="table-"\] \{\s*--bs-secondary-color: color-mix\(in srgb, var\(--bs-table-color\) 72%, transparent\);/);
  assert.match(css, /\.table > tbody > tr\[class\*="table-"\] \.btn-outline-primary \{\s*--bs-btn-color: var\(--bs-table-color\);/);
  assert.match(css, /\.table > tbody > tr\[class\*="table-"\] a:not\(\.btn\) \{/);
});

test('Spesen einreichen: ab xl hat "Beleg" Platz für die Dateiauswahl (Formular und Zeilen-Markup im Skript gleich)', () => {
  const quellen = [
    readFileSync(new URL('../../views/spesen-neu.ejs', import.meta.url), 'utf8'),
    readFileSync(new URL('../../public/js/spesen-positionen.js', import.meta.url), 'utf8'),
  ];
  for (const src of quellen) {
    const beleg = [...src.matchAll(/<div class="(col-12 col-xl-\d+)"[^>]*>\s*'?\s*(?:\+\s*')?<label class="form-label small">Beleg/g)].map((m) => m[1]);
    assert.equal(beleg.length, 1, 'Beleg-Spalte');
    assert.equal(beleg[0], 'col-12 col-xl-6');
  }
});

test('Touch: die grösseren Klickflächen (.btn-sm, .portal-punkt) unterbieten die 44 px für Finger nicht', () => {
  // Gleiche Spezifität, die spätere Regel gewinnt: Nach der allgemeinen Regel muss deshalb eine Touch-Regel folgen.
  const ab = css.indexOf('.btn-sm { --bs-btn-padding-y: .4rem;');
  assert.ok(ab > 0, 'allgemeine .btn-sm-Regel fehlt');
  const danach = css.slice(ab);
  const touch = /@media \(pointer: coarse\) \{([\s\S]*?)\n\}/.exec(danach);
  assert.ok(touch, 'nach der allgemeinen .btn-sm-Regel fehlt eine Touch-Regel');
  assert.match(touch[1], /\.btn-sm \{ --bs-btn-padding-y: max\(\.4rem, calc\(22px - \.75em - 1px\)\); \}/);
  assert.match(touch[1], /\.portal-punkt \{ min-height: 44px; \}/);
  // Hilfe-Knopf: am Handy nur das Symbol (Text ausgeblendet), die Zeile ist dann niedriger als bei Textknöpfen.
  assert.match(touch[1], /\.hilfe-knopf \{ min-height: 44px; justify-content: center; \}/);
});
