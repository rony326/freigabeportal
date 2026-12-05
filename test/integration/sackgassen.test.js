// Prüfbericht 2026-12-05, M1: Vorgänge, die niemand mehr bearbeiten kann, müssen in Admin → Laufende Vorgänge
// als «hängt» erscheinen (Filter «Probleme»), und Aufgabenlisten/Mails dürfen nicht in eine Sperrseite führen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, setFerienmodus, deactivatePerson } from '../../src/db/personenRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { createFreigabe } from '../../src/db/freigabenRepo.js';
import { createJob, getJobById, listFreigabe2JobsForPerson, loeschenJob, loescheLeereSplitGruppe } from '../../src/db/jobsRepo.js';
import { markiereAlsRapport } from '../../src/db/rapporteRepo.js';
import { beschreibeVorgang, listLaufendeVorgaenge } from '../../src/services/vorgaengeUebersicht.js';

const CONFIG = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' } };
const HEUTE = new Date().toISOString().slice(0, 10);
const Z = '2026-10-02T00:00:00.000Z';

// Konto 3000: Freigeber 1 = 1, Stellvertreter 1 = 2, Freigeber 2 = 3, Stellvertreter 2 = 4. Person 9 = einziger Superadmin.
function seed(db) {
  seedDefaults(db);
  for (const id of ['1', '2', '3', '4', '5']) upsertPerson(db, { id, vorname: `P${id}`, nachname: 'M', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: true });
  upsertPerson(db, { id: '9', vorname: 'Ad', nachname: 'Min', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  return createKonto(db, { kontonummer: '3000', bezeichnung: 'U', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
}
function neuerJob(db, felder) {
  const id = createJob(db, { eingangAm: new Date().toISOString(), quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  for (const [spalte, wert] of Object.entries(felder)) db.prepare(`UPDATE jobs SET ${spalte} = ? WHERE id = ?`).run(wert, id);
  return id;
}
const freigabe = (db, jobId, personId, rolle) => createFreigabe(db, { jobId, personId, rolle, zeitpunkt: Z, ip: 'x', interessenskonflikt: rolle.endsWith('_eskalation'), kommentar: 'k', eskaliertVon: null });
const beschreibe = (db, jobId) => beschreibeVorgang(db, getJobById(db, jobId), { config: CONFIG });
const problemIds = (db) => listLaufendeVorgaenge(db, { nurProbleme: true }, CONFIG).map((v) => v.id);

test('M1: ein normaler Vorgang in Freigabe 2 hängt nicht', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const id = neuerJob(db, { status: 'freigabe2', konto_id: kontoId, zugewiesen_an: '1', freigabe2_seit: new Date().toISOString() });
  freigabe(db, id, '1', 'freigeber1');
  assert.equal(beschreibe(db, id).haengt, false);
  assert.equal(beschreibe(db, id).haengtGrund, null);
  assert.deepEqual(problemIds(db), []);
  db.close();
});

test('M1: Freigeber 2 hat (nach einem Rollenwechsel am Konto) selbst Freigabe 1 erteilt → hängt, mit Grund', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const id = neuerJob(db, { status: 'freigabe2', konto_id: kontoId, zugewiesen_an: '3', freigabe2_seit: new Date().toISOString() });
  freigabe(db, id, '3', 'freigeber1');
  const v = beschreibe(db, id);
  assert.equal(v.haengt, true);
  assert.match(v.haengtGrund, /P3 M.*bereits Freigabe 1 erteilt/);
  assert.deepEqual(problemIds(db), [id]);
  db.close();
});

test('M1: Freigeber 2 hat für den Beleg einen Interessenskonflikt erklärt → hängt', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const id = neuerJob(db, { status: 'freigabe2', konto_id: kontoId, zugewiesen_an: '2', freigabe2_seit: new Date().toISOString() });
  freigabe(db, id, '3', 'freigabe1_eskalation');
  freigabe(db, id, '2', 'freigeber1');
  assert.match(beschreibe(db, id).haengtGrund, /Interessenskonflikt/);
  db.close();
});

test('M1: Freigeber 2 abwesend, Ferienvertretung hat Freigabe 1 erteilt → hängt, und steht nicht in der Aufgabenliste der Vertretung', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const id = neuerJob(db, { status: 'freigabe2', konto_id: kontoId, zugewiesen_an: '1', freigabe2_seit: new Date().toISOString() });
  freigabe(db, id, '1', 'freigeber1');
  setFerienmodus(db, '3', { von: HEUTE, bis: HEUTE, stellvertreterId: '1' });
  const v = beschreibe(db, id);
  assert.equal(v.haengt, true);
  assert.match(v.haengtGrund, /P3 M ist abwesend.*Ferienvertretung.*P1 M/);
  assert.equal(listFreigabe2JobsForPerson(db, '1').length, 0, 'kein Eintrag, der nur zu einer Sperrseite führt');
  assert.equal(listFreigabe2JobsForPerson(db, '3').length, 1);
  db.close();
});

test('M1: Ferienvertretung, die freigeben darf, lässt den Vorgang nicht hängen und sieht ihn in ihrer Liste', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const id = neuerJob(db, { status: 'freigabe2', konto_id: kontoId, zugewiesen_an: '1', freigabe2_seit: new Date().toISOString() });
  freigabe(db, id, '1', 'freigeber1');
  setFerienmodus(db, '3', { von: HEUTE, bis: HEUTE, stellvertreterId: '5' });
  assert.equal(beschreibe(db, id).haengt, false);
  assert.equal(listFreigabe2JobsForPerson(db, '5').length, 1);
  db.close();
});

test('M1: an die Admin-Gruppe eskaliert, der einzige Superadmin hat Freigabe 1 erteilt → hängt; mit zweitem Superadmin nicht', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const id = neuerJob(db, { status: 'freigabe2', konto_id: kontoId, zugewiesen_an: '9', freigabe2_eskaliert_an_admin: 1, freigabe2_seit: new Date().toISOString() });
  freigabe(db, id, '9', 'freigeber1');
  assert.match(beschreibe(db, id).haengtGrund, /Kein Superadmin darf/);
  upsertPerson(db, { id: '8', vorname: 'Zwei', nachname: 'Admin', email: 'a2@example.org', gruppen: ['20'], loggedInNow: true });
  assert.equal(beschreibe(db, id).haengt, false);
  db.close();
});

test('M1: zugewiesene Person hat einen Interessenskonflikt erklärt und kann nicht kontieren → hängt', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const id = neuerJob(db, { status: 'zugewiesen', konto_id: kontoId, zugewiesen_an: '1' });
  freigabe(db, id, '1', 'freigabe2_eskalation');
  assert.match(beschreibe(db, id).haengtGrund, /P1 M.*Interessenskonflikt/);
  db.close();
});

test('M1: Rapport wartet auf eine deaktivierte Person → hängt', () => {
  const db = openDatabase(':memory:');
  seed(db);
  const id = neuerJob(db, { status: 'zugewiesen', zugewiesen_an: '1' });
  markiereAlsRapport(db, id, { markiertVon: '1', empfaengerIds: ['4', '5'], bemerkung: 'zur Info', zeitpunkt: new Date().toISOString() });
  assert.equal(getJobById(db, id).status, 'kenntnisnahme');
  assert.equal(beschreibe(db, id).haengt, false);
  deactivatePerson(db, '5');
  assert.match(beschreibe(db, id).haengtGrund, /P5 M.*nicht mehr aktiv/);
  assert.deepEqual(problemIds(db), [id]);
  db.close();
});

test('M1: Sind alle Teile einer Splitrechnung gelöscht, wird auch die Ursprungsrechnung gelöscht statt für immer «aufgesplittet» zu bleiben', () => {
  const db = openDatabase(':memory:');
  const kontoId = seed(db);
  const parentId = neuerJob(db, { status: 'aufgesplittet', betrag: '100.00' });
  const a = neuerJob(db, { status: 'abgelehnt', konto_id: kontoId, aufgesplittet_von: parentId, betrag: '60.00' });
  const b = neuerJob(db, { status: 'abgelehnt', konto_id: kontoId, aufgesplittet_von: parentId, betrag: '40.00' });
  assert.ok(loeschenJob(db, a));
  assert.equal(loescheLeereSplitGruppe(db, parentId), null, 'solange ein Teil übrig ist, bleibt die Ursprungsrechnung');
  assert.equal(getJobById(db, parentId).status, 'aufgesplittet');
  assert.ok(loeschenJob(db, b));
  assert.equal(loescheLeereSplitGruppe(db, parentId)?.id, parentId);
  assert.equal(getJobById(db, parentId).status, 'geloescht');
  db.close();
});
