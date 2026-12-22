import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { starteBrowser } from './helfer.js';

let b;
before(async () => { b = await starteBrowser(); });
after(async () => { await b.stop(); });

async function seite() {
  const page = await b.neueSeite(`/kontierung/${b.server.ids.anna}`, { als: 'test-1' });
  const feld = page.locator('textarea[name=text][data-erwaehnbar]');
  const personen = JSON.parse(await feld.getAttribute('data-erwaehnbar'));
  return { page, feld, personen, liste: page.locator('.erwaehnen-liste') };
}

test('@ öffnet die Personenauswahl, Weitertippen filtert, Enter übernimmt den Namen', async () => {
  const { page, feld, personen, liste } = await seite();
  assert.ok(personen.length > 1);
  await feld.click();
  await feld.pressSequentially('Bitte ');
  await feld.pressSequentially('@');
  assert.ok(await liste.isVisible(), 'Liste nach dem @ sichtbar');
  assert.equal(await feld.getAttribute('aria-expanded'), 'true');
  const ziel = personen[personen.length - 1];
  await feld.pressSequentially(ziel.name.split(' ')[0].slice(0, 3).toLowerCase());
  const eintraege = liste.locator('[role=option]');
  assert.ok(await eintraege.count() >= 1);
  assert.ok((await eintraege.allTextContents()).some((t) => t.includes(ziel.name)), 'gefilterte Liste enthält die gesuchte Person');
  // Ziel mit Pfeiltasten ansteuern und mit Enter übernehmen.
  const namen = (await eintraege.allTextContents()).map((t) => t.replace('wird hinzugezogen', ''));
  for (let i = 0; i < namen.findIndex((n) => n === ziel.name); i++) await feld.press('ArrowDown');
  await feld.press('Enter');
  assert.ok(!(await liste.isVisible()), 'Liste nach der Übernahme zu');
  assert.equal(await feld.inputValue(), `Bitte @${ziel.name} `);
  await page.close();
});

test('Esc schliesst die Auswahl, ein @ mitten im Wort öffnet sie nicht', async () => {
  const { page, feld, liste } = await seite();
  await feld.click();
  await feld.pressSequentially('@');
  assert.ok(await liste.isVisible());
  await feld.press('Escape');
  assert.ok(!(await liste.isVisible()));
  await feld.fill('');
  await feld.pressSequentially('mail@');
  assert.ok(!(await liste.isVisible()), 'E-Mail-Adresse löst nichts aus');
  await page.close();
});

test('Hinweis nennt, wer durch den Kommentar hinzugezogen wird', async () => {
  const { page, feld, personen } = await seite();
  const extern = personen.find((p) => p.extern);
  assert.ok(extern, 'mindestens eine Person ausserhalb des Bereichs in den Testdaten');
  const hinweis = page.locator('[id^=erwaehnen-hinweis-]');
  assert.ok(await hinweis.isHidden());
  await feld.fill(`Frage an @${extern.name} bitte`);
  assert.ok(await hinweis.isVisible());
  assert.match(await hinweis.textContent(), new RegExp(extern.name));
  await page.close();
});
