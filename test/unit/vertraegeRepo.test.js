import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import {
  listKategorien, createKategorie, setKategorieAktiv, createVertrag, updateVertrag, getVertrag, deleteVertrag,
  listVertraege, kuendige, listFaelligeFuerJob, hatEigeneVertraege,
} from '../../src/db/vertraegeRepo.js';

function setup() {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'Eva', nachname: 'Eigen', email: 'eva@x.ch', gruppen: [], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Max', nachname: 'Muster', email: 'max@x.ch', gruppen: [], loggedInNow: false });
  const kat = listKategorien(db, { nurAktive: true })[0].id;
  const basis = (extra = {}) => ({
    anbieter: 'Swisscom', kategorie_id: kat, eigentuemer_person_id: '1', vertragsbeginn: '2026-01-01',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 90, naechster_verlaengerungstermin: '2027-01-01', ...extra,
  });
  return { db, kat, basis };
}

test('Anlegen, Lesen, Aktualisieren, Löschen', () => {
  const { db, basis } = setup();
  const id = createVertrag(db, basis({ kosten_betrag: "1'200,50" }));
  let v = getVertrag(db, id);
  assert.equal(v.anbieter, 'Swisscom');
  assert.equal(v.kosten_betrag, '1200.50');
  assert.equal(v.kategorie_name, 'Internet');
  assert.equal(v.eigentuemer_name, 'Eva Eigen');
  assert.equal(v.frist_datum, '2026-10-03');
  const vorher = v.aktualisiert_am;
  updateVertrag(db, id, { beschreibung: 'Glasfaser', kosten_betrag: '' });
  v = getVertrag(db, id);
  assert.equal(v.beschreibung, 'Glasfaser');
  assert.equal(v.kosten_betrag, null);
  assert.ok(v.aktualisiert_am >= vorher);
  assert.throws(() => updateVertrag(db, id, { kosten_betrag: 'abc' }), /Ungültiger Betrag/);
  deleteVertrag(db, id);
  assert.equal(getVertrag(db, id), undefined);
  db.close();
});

test('updateVertrag ignoriert unbekannte Spalten', () => {
  const { db, basis } = setup();
  const id = createVertrag(db, basis());
  updateVertrag(db, id, { id: 999, status: 'ausgelaufen', 'anbieter; DROP TABLE vertraege': 'x' });
  const v = getVertrag(db, id);
  assert.equal(v.id, id);
  assert.equal(v.status, 'aktiv');
  db.close();
});

test('listVertraege: Eigentümer-Filter, Status, Kategorie, Sortierung nach Frist', () => {
  const { db, basis } = setup();
  const a = createVertrag(db, basis({ naechster_verlaengerungstermin: '2027-06-01' }));
  const b = createVertrag(db, basis({ eigentuemer_person_id: '2', naechster_verlaengerungstermin: '2027-02-01' }));
  assert.deepEqual(listVertraege(db, { heute: '2026-11-01' }).map((v) => v.id), [b, a]);
  assert.deepEqual(listVertraege(db, { eigentuemerId: '1', heute: '2026-11-01' }).map((v) => v.id), [a]);
  kuendige(db, a, '1', '2026-11-01T10:00:00Z');
  assert.deepEqual(listVertraege(db, { status: 'gekuendigt', heute: '2026-11-01' }).map((v) => v.id), [a]);
  const andereKat = createKategorie(db, 'Strom');
  assert.deepEqual(listVertraege(db, { kategorieId: andereKat, heute: '2026-11-01' }), []);
  db.close();
});

test('fristInTagen: genau N Tage enthalten, N+1 nicht, nur aktive', () => {
  const { db, basis } = setup();
  // Frist = 2027-01-01 - 90 Tage = 2026-10-03
  const id = createVertrag(db, basis());
  assert.deepEqual(listVertraege(db, { fristInTagen: 90, heute: '2026-07-05' }).map((v) => v.id), [id]);
  assert.deepEqual(listVertraege(db, { fristInTagen: 89, heute: '2026-07-05' }), []);
  kuendige(db, id, '1', '2026-07-05T00:00:00Z');
  assert.deepEqual(listVertraege(db, { fristInTagen: 90, heute: '2026-07-05' }), []);
  db.close();
});

test('kuendige nur aus aktiv', () => {
  const { db, basis } = setup();
  const id = createVertrag(db, basis());
  kuendige(db, id, '2', '2026-11-01T10:00:00Z');
  const v = getVertrag(db, id);
  assert.equal(v.status, 'gekuendigt');
  assert.equal(v.gekuendigt_von_person_id, '2');
  assert.equal(v.gekuendigt_am, '2026-11-01T10:00:00Z');
  assert.throws(() => kuendige(db, id, '2', '2026-11-02T10:00:00Z'), /Vertrag ist nicht aktiv/);
  db.close();
});

test('Kategorien: Duplikat wirft, deaktivierte fehlt bei nurAktive', () => {
  const { db } = setup();
  const id = createKategorie(db, 'Strom');
  assert.throws(() => createKategorie(db, 'Strom'), /Kategorie existiert bereits/);
  setKategorieAktiv(db, id, false);
  assert.ok(!listKategorien(db, { nurAktive: true }).some((k) => k.id === id));
  assert.ok(listKategorien(db).some((k) => k.id === id));
  db.close();
});

test('listFaelligeFuerJob und hatEigeneVertraege', () => {
  const { db, basis } = setup();
  const a = createVertrag(db, basis());
  const b = createVertrag(db, basis());
  const c = createVertrag(db, basis());
  kuendige(db, b, '1', '2026-11-01T00:00:00Z');
  db.prepare("UPDATE vertraege SET status = 'ausgelaufen' WHERE id = ?").run(c);
  assert.deepEqual(listFaelligeFuerJob(db).map((v) => v.id).sort(), [a, b].sort());
  assert.equal(hatEigeneVertraege(db, '1'), true);
  assert.equal(hatEigeneVertraege(db, '2'), false);
  db.close();
});
