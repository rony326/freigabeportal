import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { starteBrowser } from './helfer.js';

let b;
before(async () => { b = await starteBrowser(); });
after(async () => { await b.stop(); });

const titel = (page) => page.locator('.position-zeile .position-nr').allTextContents();

test('Spesen: neue Position bekommt den Fokus, Nummern laufen nach, Total läuft beim Tippen mit', async () => {
  const page = await b.neueSeite('/spesen/neu', { als: 'test-3', breite: 390 });
  const anfang = (await titel(page)).length; // die Seite startet mit einer oder mehr leeren Positionen
  assert.ok(anfang >= 2);
  await page.locator('#zeile-hinzufuegen').click();
  assert.deepEqual(await titel(page), Array.from({ length: anfang + 1 }, (_, i) => String(i + 1)));
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.name), 'posKontoId', 'Fokus im ersten Feld der neuen Position');
  const betraege = page.locator('input[name="posBetrag"]');
  await betraege.nth(0).fill('10.10');
  await betraege.nth(1).fill('20,20');
  await betraege.nth(anfang).fill('abc');
  assert.equal((await page.locator('#positionen-total').textContent()).replace(/\s+/g, ' ').trim(), 'Total CHF 30.30');
  assert.equal(await page.locator('#positionen-total').evaluate((e) => getComputedStyle(e).textAlign), 'right');
  await page.close();
});

test('Spesen: ✕ entfernt eine leere Position sofort, bei Daten erst nach Rückfrage im Portal-Dialog', async () => {
  const page = await b.neueSeite('/spesen/neu', { als: 'test-3', breite: 390 });
  assert.deepEqual(await titel(page), ['1', '2'], 'Ausgangslage: zwei leere Positionen');
  await page.locator('input[name="posBetrag"]').nth(1).fill('5.00');
  // Leere Position 1: sofort weg, Position «2» rutscht auf «1».
  await page.locator('.position-zeile').nth(0).locator('.zeile-entfernen').click();
  assert.deepEqual(await titel(page), ['1']);
  // Position mit Daten: Dialog, Abbrechen behält sie, Bestätigen entfernt sie.
  await page.locator('.position-zeile').nth(0).locator('.zeile-entfernen').click();
  await page.waitForFunction(() => document.getElementById('bestaetigen-dialog').classList.contains('show'));
  await page.waitForTimeout(400);
  await page.click('#bestaetigen-dialog-abbrechen');
  await page.waitForFunction(() => !document.getElementById('bestaetigen-dialog').classList.contains('show'));
  assert.deepEqual(await titel(page), ['1']);
  await page.locator('.position-zeile').nth(0).locator('.zeile-entfernen').click();
  await page.waitForFunction(() => document.getElementById('bestaetigen-dialog').classList.contains('show'));
  await page.waitForTimeout(400);
  await page.click('#bestaetigen-dialog-ok');
  await page.waitForFunction(() => document.querySelectorAll('.position-zeile').length === 0);
  assert.match(await page.locator('#positionen-total').textContent(), /0\.00/);
  await page.close();
});

test('Filter-Klappe: am Handy eingeklappt mit «Filter · N aktiv», ab 576 px offen ohne Zusammenfassung', async () => {
  const klein = await b.neueSeite('/admin/vorgaenge?art=spesen', { als: 'test-4', breite: 390 });
  const kopf = klein.locator('.filter-klappe-kopf');
  assert.equal((await kopf.textContent()).trim(), 'Filter · 1 aktiv');
  assert.equal(await klein.locator('form.filterzeile').isVisible(), false);
  await kopf.click();
  assert.equal(await klein.locator('form.filterzeile').isVisible(), true);
  await klein.close();
  const gross = await b.neueSeite('/admin/vorgaenge?art=spesen', { als: 'test-4', breite: 1280 });
  assert.equal(await gross.locator('.filter-klappe-kopf').isVisible(), false);
  assert.equal(await gross.locator('form.filterzeile').isVisible(), true);
  await gross.close();
});
