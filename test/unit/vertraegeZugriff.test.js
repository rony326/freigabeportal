import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, getPersonById, deactivatePerson } from '../../src/db/personenRepo.js';
import { setBerechtigungenForPerson } from '../../src/db/personBerechtigungenRepo.js';
import { listKategorien, createVertrag } from '../../src/db/vertraegeRepo.js';
import {
  kannVerwalten, kannSehen, kannNeuAnlegen, kannEigentuemerWechseln, kannLoeschen, personenMitVerwaltungsrecht,
} from '../../src/services/vertraegeZugriff.js';

const CONFIG = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' } };

function setup() {
  const db = openDatabase(':memory:');
  const p = (id, gruppen = []) => upsertPerson(db, { id, vorname: `V${id}`, nachname: `N${id}`, email: `${id}@x.ch`, gruppen, loggedInNow: false });
  p('1', ['20']); p('2'); p('3'); p('4'); p('5', ['30']);
  setBerechtigungenForPerson(db, '2', ['vertraege_verwalten']);
  const kat = listKategorien(db, { nurAktive: true })[0].id;
  const id = createVertrag(db, {
    anbieter: 'X', kategorie_id: kat, eigentuemer_person_id: '3', vertragsbeginn: '2026-01-01',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 30, naechster_verlaengerungstermin: '2027-01-01',
  });
  const vertrag = { id, eigentuemer_person_id: '3' };
  return { db, vertrag, person: (id) => getPersonById(db, id) };
}

test('Superadmin und Einzelrecht verwalten und sehen alles', () => {
  const { db, vertrag, person } = setup();
  for (const id of ['1', '2']) {
    assert.equal(kannVerwalten(db, CONFIG, person(id)), true, id);
    assert.equal(kannSehen(db, CONFIG, person(id), vertrag), true, id);
    assert.equal(kannNeuAnlegen(db, CONFIG, person(id)), true);
    assert.equal(kannEigentuemerWechseln(db, CONFIG, person(id)), true);
    assert.equal(kannLoeschen(db, CONFIG, person(id)), true);
  }
  db.close();
});

test('Eigentümer sieht nur eigenen, Fremder und Manager ohne Recht nichts', () => {
  const { db, vertrag, person } = setup();
  assert.equal(kannSehen(db, CONFIG, person('3'), vertrag), true);
  assert.equal(kannVerwalten(db, CONFIG, person('3')), false);
  assert.equal(kannLoeschen(db, CONFIG, person('3')), false);
  assert.equal(kannSehen(db, CONFIG, person('4'), vertrag), false);
  assert.equal(kannSehen(db, CONFIG, person('5'), vertrag), false);
  assert.equal(kannSehen(db, CONFIG, null, vertrag), false);
  db.close();
});

test('personenMitVerwaltungsrecht: aktive mit Gruppen- oder Einzelrecht', () => {
  const { db } = setup();
  assert.deepEqual(personenMitVerwaltungsrecht(db, CONFIG).map((p) => p.churchtools_person_id).sort(), ['1', '2']);
  deactivatePerson(db, '2');
  assert.deepEqual(personenMitVerwaltungsrecht(db, CONFIG).map((p) => p.churchtools_person_id), ['1']);
  db.close();
});
