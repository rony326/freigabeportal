// Partial views/_einst_zeile.ejs: Schalter-, Feld- und Auswahlzeile der Einstellungslisten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { fileURLToPath } from 'node:url';

const DATEI = fileURLToPath(new URL('../../views/_einst_zeile.ejs', import.meta.url));
const render = (daten) => ejs.renderFile(DATEI, daten);

test('Schalter: label.einst-zeile mit Schalter, Name vor checked, ohne Hilfstext keine Textzeile', async () => {
  const html = await render({ typ: 'schalter', name: 'spesenAktiv', id: 'spesenAktiv', label: 'Spesen', checked: true });
  assert.match(html, /<label class="einst-zeile" for="spesenAktiv">/);
  assert.match(html, /name="spesenAktiv"[^>]*checked/);
  assert.match(html, /role="switch"/);
  assert.doesNotMatch(html, /einst-zeile-text/);
  const aus = await render({ typ: 'schalter', name: 'x', id: 'x', label: 'X', text: 'Erklärung' });
  assert.doesNotMatch(aus, /checked/);
  assert.match(aus, /<span class="einst-zeile-text">Erklärung<\/span>/);
});

test('Schalter: disabled wird gesetzt', async () => {
  const html = await render({ typ: 'schalter', name: 'x', id: 'x', label: 'X', disabled: true });
  assert.match(html, /<input[^>]*\bdisabled\b/);
});

test('Feld: Wert, Einheit, zusätzliche Attribute und Hilfstext', async () => {
  const html = await render({
    typ: 'feld', name: 'tage', id: 'tage', label: 'Ab', text: 'Hinweis', wert: 30, eingabe: 'number', einheit: 'Tage',
    attribute: { min: 1, max: 365, required: true, step: false },
  });
  assert.match(html, /<div class="einst-zeile">/);
  assert.match(html, /<label class="einst-name" for="tage">Ab<span class="einst-zeile-text">Hinweis<\/span><\/label>/);
  assert.match(html, /type="number"[^>]*id="tage"[^>]*name="tage" value="30" min="1" max="365" required/);
  assert.doesNotMatch(html, /step/);
  assert.match(html, /<span class="einst-einheit">Tage<\/span>/);
  assert.match(html, /einst-feld-schmal/);
});

test('Feld: Fehler setzt is-invalid und verknüpft die Meldung', async () => {
  const html = await render({ typ: 'feld', name: 'a', id: 'a', label: 'A', wert: '', fehler: 'Zu klein' });
  assert.match(html, /is-invalid/);
  assert.match(html, /aria-invalid="true" aria-describedby="aFehler"/);
  assert.match(html, /<div class="invalid-feedback" id="aFehler">Zu klein<\/div>/);
});

test('Auswahl: markiert die gewählte Option, mit und ohne Hilfstext', async () => {
  const optionen = [{ wert: 'links', label: 'Links' }, { wert: 'mitte', label: 'Mitte' }];
  const html = await render({ typ: 'auswahl', name: 'ausr', id: 'ausr', label: 'Ausrichtung', wert: 'mitte', optionen });
  assert.match(html, /<option value="mitte" selected>Mitte<\/option>/);
  assert.match(html, /<option value="links">Links<\/option>/);
  assert.doesNotMatch(html, /einst-zeile-text/);
  const mit = await render({ typ: 'auswahl', name: 'a', id: 'a', label: 'A', text: 'Hilfe', optionen: [{ wert: '1', label: 'Eins', gewaehlt: true }] });
  assert.match(mit, /<option value="1" selected>Eins<\/option>/);
  assert.match(mit, /einst-zeile-text">Hilfe/);
});

test('Escaping: Werte, Beschriftungen und Optionen werden nicht als HTML ausgegeben', async () => {
  const boese = '"><script>alert(1)</script>';
  const feld = await render({ typ: 'feld', name: 'n', id: 'n', label: boese, text: boese, wert: boese, einheit: boese, attribute: { placeholder: boese } });
  assert.doesNotMatch(feld, /<script>/);
  const auswahl = await render({ typ: 'auswahl', name: 'n', id: 'n', label: 'L', wert: 'a', optionen: [{ wert: boese, label: boese }] });
  assert.doesNotMatch(auswahl, /<script>/);
  const schalter = await render({ typ: 'schalter', name: 'n', id: 'n', label: boese, text: boese, wert: boese });
  assert.doesNotMatch(schalter, /<script>/);
});
