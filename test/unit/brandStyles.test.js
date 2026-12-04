import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

const datei = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../views/_brand_styles.ejs');

// Bootstrap-Link-Knöpfe (.btn-link, z. B. "Zurücksetzen" in Export-Übersicht und Audit-Log) nehmen ihre Farbe
// aus --bs-link-color, nicht aus der Regel `a { color }`. Ohne Überschreibung bleiben sie Bootstrap-Blau.
test('Link-Variablen von Bootstrap folgen der Markenfarbe', async () => {
  const html = await ejs.renderFile(datei, { branding: { primaryColor: '#7a1f3d' }, cspNonce: 'n' });
  assert.match(html, /--bs-link-color:\s*#7a1f3d/);
  assert.match(html, /--bs-link-color-rgb:\s*122, 31, 61/);
  assert.match(html, /--bs-link-hover-color:/);
  assert.match(html, /--bs-link-hover-color-rgb:/);
});
