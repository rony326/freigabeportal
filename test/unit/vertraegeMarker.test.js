import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { listKategorien, createVertrag, updateVertrag } from '../../src/db/vertraegeRepo.js';

function setup() {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@x.ch', gruppen: [], loggedInNow: false });
  const id = createVertrag(db, {
    anbieter: 'X', kategorie_id: listKategorien(db)[0].id, eigentuemer_person_id: '1', vertragsbeginn: '2026-01-01',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 30, naechster_verlaengerungstermin: '2027-01-01',
  });
  db.prepare("UPDATE vertraege SET erinnerung_gesendet_am = '2026-11-01', eskalation_gesendet_am = '2026-11-20' WHERE id = ?").run(id);
  const marker = () => db.prepare('SELECT erinnerung_gesendet_am e, eskalation_gesendet_am s FROM vertraege WHERE id = ?').get(id);
  return { db, id, marker };
}

test('Termin von Hand geändert: Marker des alten Zyklus werden geleert (neuer Zyklus wird wieder erinnert)', () => {
  const { db, id, marker } = setup();
  updateVertrag(db, id, { naechster_verlaengerungstermin: '2028-01-01' });
  assert.deepEqual({ ...marker() }, { e: null, s: null });
});

test('Kündigungsfrist geändert: Marker werden geleert', () => {
  const { db, id, marker } = setup();
  updateVertrag(db, id, { kuendigungsfrist_tage: 60 });
  assert.deepEqual({ ...marker() }, { e: null, s: null });
});

test('Andere Felder oder gleiche Werte: Marker bleiben', () => {
  const { db, id, marker } = setup();
  updateVertrag(db, id, { beschreibung: 'neu', naechster_verlaengerungstermin: '2027-01-01', kuendigungsfrist_tage: 30 });
  assert.deepEqual({ ...marker() }, { e: '2026-11-01', s: '2026-11-20' });
});
