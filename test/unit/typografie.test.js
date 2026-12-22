// Schriftskala und Druck-Feedback (portal.css): die Regeln müssen in der richtigen Reihenfolge und Absicherung stehen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../public/css/portal.css', import.meta.url), 'utf8');

test('Abschnittsüberschriften: die Regel nimmt .einst-titel aus (dritte Stufe bleibt)', () => {
  const m = css.match(/\.portal-inhalt h2\.h5([^{]*),\s*\.portal-inhalt \.card-title\s*\{([^}]*)\}/);
  assert.ok(m, 'Regel für h2.h5 und .card-title fehlt');
  assert.match(m[1], /:not\(\.einst-titel\)/);
  assert.match(m[2], /font-weight:\s*600/);
  assert.match(m[2], /letter-spacing:\s*-\.01em/);
  assert.match(m[2], /line-height:\s*1\.25/);
  // .einst-titel behält Versalien und Gewicht aus seiner eigenen Regel.
  assert.match(css, /\.einst-titel \{[^}]*text-transform: uppercase/);
});

test('Druckzustand: Hintergrund sofort, Skalierung nur ohne reduzierte Bewegung', () => {
  const aktiv = css.match(/\.portal-punkt:active:not\(\.aktiv\),[^{]*\{([^}]*)\}/);
  assert.ok(aktiv);
  assert.match(aktiv[1], /background:\s*var\(--bs-secondary-bg\)/);
  assert.match(aktiv[1], /transition:\s*none/);
  const ohneScale = css.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}\n/g, '');
  assert.doesNotMatch(ohneScale, /\.konflikt-wahl:active\s*\{[^}]*transform/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{\s*\.konflikt-wahl \{[^}]*\}\s*\.konflikt-wahl:active \{[^}]*scale\(\.985\)/);
});
