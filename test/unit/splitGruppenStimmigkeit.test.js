// Prüfbericht 2026-12-05, H2: Eine Splitgruppe wird nur exportiert, wenn ihre Teile noch zur Gesamtrechnung passen
// (Summe, Lieferant, Typ). Sonst entscheidet ein Admin unter Admin → Altfälle (Nachprüfung).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults } from '../../src/db/adminConfigRepo.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { createJob, getJobById, listSplitKinder } from '../../src/db/jobsRepo.js';
import { bereiteGruppenSnapshotVor } from '../../src/services/exportSnapshot.js';
import { listAltfaelle } from '../../src/services/altfaelle.js';
import { kreditorOhneIbanPflicht } from '../helpers/kreditor.js';
import { setzeFreigabeSnapshot } from '../helpers/freigabeSnapshot.js';

function gruppe(db, { gesamt = '100.00', teile = ['60.00', '40.00'] } = {}) {
  seedDefaults(db);
  for (const id of ['1', '2', '3', '4']) upsertPerson(db, { id, vorname: `P${id}`, nachname: 'M', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'U', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const kreditorId = kreditorOhneIbanPflicht(db, { name: 'Muster AG' });
  const neu = (felder) => {
    const id = createJob(db, { eingangAm: '2026-10-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
    for (const [spalte, wert] of Object.entries(felder)) db.prepare(`UPDATE jobs SET ${spalte} = ? WHERE id = ?`).run(wert, id);
    return id;
  };
  const gemeinsam = { kreditor_id: kreditorId, lieferant: 'Muster AG', typ: 'rechnung', rechnungsnummer: 'RE-1', zahlungsziel: '2026-11-01' };
  const parentId = neu({ ...gemeinsam, status: 'aufgesplittet', betrag: gesamt });
  const kindIds = teile.map((betrag) => neu({ ...gemeinsam, status: 'abgeschlossen', betrag, konto_id: kontoId, aufgesplittet_von: parentId }));
  return { parentId, kindIds, kreditorId };
}

function vorbereiten(db, parentId) {
  const kinder = listSplitKinder(db, parentId).filter((k) => k.status !== 'geloescht');
  for (const kind of kinder) setzeFreigabeSnapshot(db, kind.id);
  return bereiteGruppenSnapshotVor(db, getJobById(db, parentId), listSplitKinder(db, parentId).filter((k) => k.status !== 'geloescht'));
}

test('H2: stimmige Splitgruppe ergibt einen Gruppen-Snapshot', () => {
  const db = openDatabase(':memory:');
  const { parentId } = gruppe(db);
  const ergebnis = vorbereiten(db, parentId);
  assert.equal(ergebnis.nachpruefung, undefined);
  assert.equal(ergebnis.snapshot.positionen.length, 2);
  db.close();
});

test('H2: nachträglich geänderter Teilbetrag hält die Gruppe an', () => {
  const db = openDatabase(':memory:');
  const { parentId, kindIds } = gruppe(db);
  db.prepare("UPDATE jobs SET betrag = '10.00' WHERE id = ?").run(kindIds[0]);
  const ergebnis = vorbereiten(db, parentId);
  assert.equal(ergebnis.snapshot, undefined);
  assert.match(ergebnis.nachpruefung, /Teilbelege ergeben zusammen 50\.00.*Gesamtrechnung.*100\.00/);
  db.close();
});

test('H2: gelöschter Teilbeleg hält die Gruppe an, statt sie mit fehlendem Betrag zu exportieren', () => {
  const db = openDatabase(':memory:');
  const { parentId, kindIds } = gruppe(db);
  db.prepare("UPDATE jobs SET status = 'geloescht' WHERE id = ?").run(kindIds[1]);
  const ergebnis = vorbereiten(db, parentId);
  assert.match(ergebnis.nachpruefung, /Teilbelege ergeben zusammen 60\.00.*100\.00/);
  db.close();
});

test('H2: Teilbeleg mit anderem Lieferanten hält die Gruppe an', () => {
  const db = openDatabase(':memory:');
  const { parentId, kindIds } = gruppe(db);
  const anderer = kreditorOhneIbanPflicht(db, { name: 'Andere GmbH' });
  db.prepare("UPDATE jobs SET kreditor_id = ?, lieferant = 'Andere GmbH' WHERE id = ?").run(anderer, kindIds[0]);
  const ergebnis = vorbereiten(db, parentId);
  assert.match(ergebnis.nachpruefung, new RegExp(`Teilbeleg ${kindIds[0]} hat einen anderen Lieferanten`));
  db.close();
});

test('H2: nachträglich zur Gutschrift gemachter Teil kippt die Summe und hält die Gruppe an', () => {
  const db = openDatabase(':memory:');
  const { parentId, kindIds } = gruppe(db);
  db.prepare("UPDATE jobs SET typ = 'gutschrift' WHERE id = ?").run(kindIds[0]);
  const ergebnis = vorbereiten(db, parentId);
  assert.match(ergebnis.nachpruefung, /Teilbelege ergeben zusammen -20\.00.*100\.00/);
  db.close();
});

test('H2: Rückvergütungs-Zeile (Gutschrift) einer Kreditkartenabrechnung zählt negativ und ist stimmig', () => {
  const db = openDatabase(':memory:');
  const { parentId, kindIds } = gruppe(db, { gesamt: '18.50', teile: ['30.00', '11.50'] });
  db.prepare("UPDATE jobs SET typ = 'gutschrift' WHERE id = ?").run(kindIds[1]);
  assert.ok(vorbereiten(db, parentId).snapshot);
  db.close();
});

test('H2: aufgesplittete Gutschrift (alle Teile Gutschrift) ist stimmig', () => {
  const db = openDatabase(':memory:');
  const { parentId, kindIds } = gruppe(db);
  db.prepare("UPDATE jobs SET typ = 'gutschrift' WHERE id IN (?, ?, ?)").run(parentId, ...kindIds);
  assert.ok(vorbereiten(db, parentId).snapshot);
  db.close();
});

test('H2: Rappen-genaue Summe (0.10 + 0.20 = 0.30) gilt als stimmig', () => {
  const db = openDatabase(':memory:');
  const { parentId } = gruppe(db, { gesamt: '0.30', teile: ['0.10', '0.20'] });
  assert.ok(vorbereiten(db, parentId).snapshot);
  db.close();
});

test('H2: ohne Gesamtbetrag am Ursprungsbeleg (alte Daten) entfällt die Summenprüfung', () => {
  const db = openDatabase(':memory:');
  const { parentId } = gruppe(db);
  db.prepare('UPDATE jobs SET betrag = NULL WHERE id = ?').run(parentId);
  assert.ok(vorbereiten(db, parentId).snapshot);
  db.close();
});

test('H2: eine angehaltene Gruppe erscheint mit dem Grund unter Admin → Altfälle', () => {
  const db = openDatabase(':memory:');
  const { parentId, kindIds } = gruppe(db);
  db.prepare("UPDATE jobs SET status = 'geloescht' WHERE id = ?").run(kindIds[1]);
  for (const kind of listSplitKinder(db, parentId)) if (kind.status !== 'geloescht') setzeFreigabeSnapshot(db, kind.id);
  const altfall = listAltfaelle(db).find((a) => a.job.id === parentId);
  assert.ok(altfall, 'Gruppe steht in der Liste');
  assert.match(altfall.grund, /ergeben zusammen 60\.00/);
  db.close();
});
