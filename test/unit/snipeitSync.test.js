import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { listKategorien, createVertrag, getVertrag } from '../../src/db/vertraegeRepo.js';
import { getSnipeitStatus } from '../../src/db/vertragSnipeitRepo.js';
import {
  baueNutzlast, snipeitClientAusConfig, verknuepfeBestehende, legeNeuAn, uebertrage, markiereVeraltet, PORTAL_MARKER,
} from '../../src/services/snipeitSync.js';
import { fakeSnipeit } from '../helpers/fakeSnipeit.js';

const CTX = { portalBaseUrl: 'https://portal.example.org' };

function setup() {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'snipeit_kategorie_id', '4');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@x.ch', gruppen: [], loggedInNow: false });
  const kat = listKategorien(db, { nurAktive: true })[0].id;
  const neu = (extra = {}) => createVertrag(db, {
    anbieter: 'Adobe', kategorie_id: kat, eigentuemer_person_id: '1', vertragsbeginn: '2026-01-01', verlaengerungsintervall_monate: 12,
    kuendigungsfrist_tage: 30, naechster_verlaengerungstermin: '2027-01-01', vertragsart: 'abo', produkt: 'Creative Cloud', lizenzplaetze: 5,
    konto_email: 'it@x.ch', kosten_betrag: '600', nutzungsende: '2027-06-30', ...extra,
  });
  return { db, neu, client: fakeSnipeit({ hersteller: [{ id: 3, name: 'Adobe' }] }) };
}

test('baueNutzlast: nur erlaubte Felder, nie Kosten/Frist/Nutzungsende; lizenz_ablauf nur wenn gepflegt', () => {
  const v = { id: 12, anbieter: 'Adobe', produkt: 'CC', lizenzplaetze: 5, konto_email: 'it@x.ch', kosten_betrag: '600', kuendigungsfrist_tage: 30,
    nutzungsende: '2027-06-30', naechster_verlaengerungstermin: '2027-01-01', lizenz_ablauf: null };
  const n = baueNutzlast(v, { herstellerId: 3, kategorieId: 4, portalLink: 'https://p/vertraege/12' });
  assert.deepEqual(Object.keys(n).sort(), ['category_id', 'license_email', 'manufacturer_id', 'name', 'notes', 'seats']);
  assert.equal(n.name, 'CC');
  assert.match(n.notes, /^Portal-Vertrag #12 · https:\/\/p\/vertraege\/12$/);
  const ohne = baueNutzlast({ ...v, lizenz_ablauf: '2027-12-31', produkt: null, lizenzplaetze: null }, { herstellerId: null, kategorieId: 4, portalLink: 'x' });
  assert.equal(ohne.expiration_date, '2027-12-31');
  assert.equal(ohne.name, 'Adobe');
  assert.ok(!('seats' in ohne));
  assert.ok(!('manufacturer_id' in ohne));
  assert.match(ohne.notes, /Anbieter: Adobe/);
  for (const k of ['purchase_cost', 'assigned_to', 'termination_date']) assert.ok(!(k in ohne));
});

test('snipeitClientAusConfig: nur aktiv mit https-URL und Token', () => {
  const { db } = setup();
  assert.equal(snipeitClientAusConfig(db), null);
  setConfigValue(db, 'snipeit_aktiv', '1');
  assert.equal(snipeitClientAusConfig(db), null);
  setConfigValue(db, 'snipeit_url', 'https://assets.example.org');
  setConfigValue(db, 'snipeit_token', 'tok');
  assert.ok(snipeitClientAusConfig(db));
  setConfigValue(db, 'snipeit_url', 'http://assets.example.org');
  assert.equal(snipeitClientAusConfig(db), null);
});

test('Neuanlage legt genau eine Lizenz an und verknüpft', async () => {
  const { db, neu, client } = setup();
  const id = neu();
  await legeNeuAn(db, client, id, '1', CTX);
  assert.equal(client.lizenzen.size, 1);
  const s = getSnipeitStatus(db, id);
  assert.equal(s.status, 'verknuepft');
  const l = client.lizenzen.get(s.lizenz_id);
  assert.equal(l.manufacturer_id, 3);
  assert.equal(l.category_id, 4);
  assert.ok(l.notes.includes(PORTAL_MARKER(id)));
});

test('Unklarer Ausgang: anlage_unklar; Wiederholung gleicht ab und legt keine zweite Lizenz an', async () => {
  const { db, neu, client } = setup();
  const id = neu();
  client.ausfallNachAnlage = true;
  await legeNeuAn(db, client, id, '1', CTX);
  assert.equal(getSnipeitStatus(db, id).status, 'anlage_unklar');
  assert.equal(client.lizenzen.size, 1);
  client.ausfallNachAnlage = false;
  await legeNeuAn(db, client, id, '1', CTX);
  assert.equal(client.lizenzen.size, 1);
  const s = getSnipeitStatus(db, id);
  assert.equal(s.status, 'verknuepft');
  assert.equal(s.lizenz_id, [...client.lizenzen.keys()][0]);
});

test('Abgleich verwechselt #1 nicht mit #12', async () => {
  const { db, neu, client } = setup();
  const a = neu();
  for (let i = 0; i < 10; i += 1) neu();
  const zwoelf = neu();
  assert.equal(zwoelf, a + 11);
  client.lizenzen.set(500, { id: 500, name: 'x', notes: `${PORTAL_MARKER(zwoelf)} · link`, zugewiesen: [] });
  await legeNeuAn(db, client, a, '1', CTX);
  assert.notEqual(getSnipeitStatus(db, a).lizenz_id, 500);
});

test('verknuepfeBestehende: ändert die Lizenz nicht; belegte Lizenz wirft', async () => {
  const { db, neu, client } = setup();
  const a = neu();
  const b = neu();
  client.lizenzen.set(7, { id: 7, name: 'Alt', seats: 2, zugewiesen: ['Max'] });
  await verknuepfeBestehende(db, client, a, 7, '1');
  assert.deepEqual(client.lizenzen.get(7), { id: 7, name: 'Alt', seats: 2, zugewiesen: ['Max'] });
  assert.equal(client.updates, 0);
  assert.equal(getSnipeitStatus(db, a).status, 'verknuepft');
  await assert.rejects(verknuepfeBestehende(db, client, b, 7, '1'), /bereits mit einem anderen Vertrag verknüpft/);
  assert.equal(getSnipeitStatus(db, b), undefined);
  await assert.rejects(verknuepfeBestehende(db, client, b, 999, '1'), (e) => e.code === 'nicht_gefunden');
});

test('uebertrage: ein Update je Lauf, keine Neuanlage, Zuweisungen bleiben; Ausfall -> fehler ohne Wurf', async () => {
  const { db, neu, client } = setup();
  const id = neu();
  client.lizenzen.set(7, { id: 7, name: 'Alt', zugewiesen: ['Max', 'Laptop-3'] });
  await verknuepfeBestehende(db, client, id, 7, '1');
  await uebertrage(db, client, id, CTX);
  await uebertrage(db, client, id, CTX);
  assert.equal(client.updates, 2);
  assert.equal(client.lizenzen.size, 1);
  const l = client.lizenzen.get(7);
  assert.deepEqual(l.zugewiesen, ['Max', 'Laptop-3']);
  assert.equal(l.name, 'Creative Cloud');
  assert.equal(l.seats, 5);
  assert.ok(getSnipeitStatus(db, id).letzter_erfolg_am);
  client.ausfall = true;
  await uebertrage(db, client, id, CTX);
  const s = getSnipeitStatus(db, id);
  assert.equal(s.status, 'fehler');
  assert.match(s.letzter_fehler, /nicht erreichbar/);
});

test('markiereVeraltet nur wenn verknüpft; Kündigungsfrist/Nutzungsende landen nie in Snipe-IT', async () => {
  const { db, neu, client } = setup();
  const id = neu();
  markiereVeraltet(db, id);
  assert.equal(getSnipeitStatus(db, id), undefined);
  await legeNeuAn(db, client, id, '1', CTX);
  markiereVeraltet(db, id);
  assert.equal(getSnipeitStatus(db, id).status, 'veraltet');
  const l = client.lizenzen.get(getSnipeitStatus(db, id).lizenz_id);
  assert.ok(!('expiration_date' in l));
  assert.ok(!JSON.stringify(l).includes('2027-06-30'));
  assert.ok(!JSON.stringify(l).includes('600'));
  assert.ok(getVertrag(db, id));
});

test('Audit: snipeit_token wird geschwärzt; vertrag_snipeit wird protokolliert', async () => {
  const { db, neu, client } = setup();
  setConfigValue(db, 'snipeit_token', 'super-geheim-xyz');
  const ev = db.prepare("SELECT vorher, nachher FROM audit_ereignisse WHERE objekt = 'admin_config' AND objekt_id = 'snipeit_token'").all();
  assert.ok(ev.length > 0);
  for (const e of ev) assert.ok(!`${e.vorher}${e.nachher}`.includes('super-geheim-xyz'));
  assert.ok(ev.some((e) => String(e.nachher).includes('[redacted]')));
  const id = neu();
  await legeNeuAn(db, client, id, '1', CTX);
  assert.ok(db.prepare("SELECT 1 FROM audit_ereignisse WHERE objekt = 'vertrag_snipeit' AND objekt_id = ?").get(String(id)));
});
