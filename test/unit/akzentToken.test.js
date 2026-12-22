import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { readFileSync } from 'node:fs';

const quelle = readFileSync(new URL('../../views/_brand_styles.ejs', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../public/css/portal.css', import.meta.url), 'utf8');
const html = ejs.render(quelle, { branding: { primaryColor: '#2f4858', secondaryColor: '#4d7ea8' }, cspNonce: 'x' });

test('--akzent ist hell die Markenfarbe und wird im Dunkelmodus aufgehellt', () => {
  assert.match(html, /--akzent:\s*var\(--brand-primary\);/);
  const hell = (html.match(/--akzent:\s*color-mix\(in srgb, var\(--brand-primary\) 30%, #fff\)/g) || []).length;
  assert.ok(hell >= 2, 'aufgehellt für prefers-color-scheme: dark und [data-theme="dunkel"]');
  assert.match(html, /prefers-color-scheme: dark\)\s*{\s*:root:not\(\[data-theme="hell"\]\)\s*{[^}]*--akzent:/);
  assert.match(html, /:root\[data-theme="dunkel"\]\s*{[^}]*--akzent:/);
});

test('Links, angehakte Felder und Auswahl nutzen --akzent', () => {
  assert.match(html, /\n\s*a\s*{\s*color:\s*var\(--akzent\)/);
  assert.match(html, /\.form-check-input:checked[^{]*{[^}]*background-color:\s*var\(--akzent\)/);
  assert.match(css, /\.konflikt-wahl:has\(input:checked\)\s*{[^}]*var\(--akzent/);
  assert.match(css, /\.portal-punkt\.aktiv \.portal-symbol\s*{[^}]*var\(--akzent/);
});

test('leere Kästchen und ausgeschaltete Schalter haben einen sichtbaren Rand und Knopf', () => {
  assert.match(html, /\.form-check-input:not\(:checked\)[^{]*{\s*border-color:\s*var\(--feld-rand\)/);
  assert.match(html, /--feld-rand:\s*color-mix\(in srgb, var\(--bs-body-color\) 55%/);
  assert.match(html, /\.form-switch \.form-check-input:not\(:checked\)/);
});
