import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setConfigValue } from '../../src/db/adminConfigRepo.js';
import { getVertrag } from '../../src/db/vertraegeRepo.js';
import { getSnipeitStatus } from '../../src/db/vertragSnipeitRepo.js';
import { fetchCsrfToken } from '../helpers/csrf.js';
import { fakeSnipeit } from '../helpers/fakeSnipeit.js';
import { setupVertraege, loginAs, ADMIN, EIGEN } from '../helpers/vertraegeApp.js';

function setup(t) {
  const fake = fakeSnipeit();
  const umgebung = setupVertraege(t, { snipeitClientFactory: () => fake });
  setConfigValue(umgebung.db, 'snipeit_aktiv', '1');
  const id = umgebung.neu({ vertragsart: 'abo', produkt: 'Creative Cloud', lizenzplaetze: 5 });
  return { ...umgebung, fake, id };
}

const FORMULAR_VERWALTUNG = {
  anbieter: 'Swisscom', kategorie_id: '', eigentuemer_person_id: '11', vertragsbeginn: '2026-01-01', verlaengerungsintervall_monate: '12',
  kuendigungsfrist_tage: '90', naechster_verlaengerungstermin: '2027-01-01', vertragsart: 'abo', produkt: 'Creative Cloud Pro', lizenzplaetze: '8',
};

test('Eigentümer ohne Verwaltungsrecht: 403 auf alle Snipe-IT-Routen, kein Client-Aufruf', async (t) => {
  const { app, client, fake, id } = setup(t);
  const eigen = await loginAs(app, client, EIGEN);
  const token = await fetchCsrfToken(eigen, `/vertraege/${id}`);
  for (const pfad of ['verknuepfen', 'neu', 'uebertragen']) {
    const res = await eigen.post(`/vertraege/${id}/snipeit/${pfad}`).type('form').send({ _csrf: token, lizenz_id: '7' });
    assert.equal(res.status, 403, pfad);
  }
  assert.equal(fake.aufrufe, 0);
  const detail = await eigen.get(`/vertraege/${id}`);
  assert.doesNotMatch(detail.text, /Vorhandene Lizenz verknüpfen/);
});

test('Verwaltung verknüpft vorhandene Lizenz unverändert; zweiter Vertrag mit derselben Lizenz wird abgelehnt; ungültige Nummer 400', async (t) => {
  const { db, app, client, fake, id, neu } = setup(t);
  fake.lizenzen.set(7, { id: 7, name: 'Alt', seats: 2, zugewiesen: ['Max'] });
  const admin = await loginAs(app, client, ADMIN);
  let token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  const detail = await admin.get(`/vertraege/${id}`);
  assert.match(detail.text, /Diese Felder führt das Portal und überschreibt sie in Snipe-IT/);
  let res = await admin.post(`/vertraege/${id}/snipeit/verknuepfen`).type('form').send({ _csrf: token, lizenz_id: '7' });
  assert.equal(res.status, 302);
  assert.equal(getSnipeitStatus(db, id).status, 'verknuepft');
  assert.deepEqual(fake.lizenzen.get(7), { id: 7, name: 'Alt', seats: 2, zugewiesen: ['Max'] });
  const zweiter = neu();
  token = await fetchCsrfToken(admin, `/vertraege/${zweiter}`);
  res = await admin.post(`/vertraege/${zweiter}/snipeit/verknuepfen`).type('form').send({ _csrf: token, lizenz_id: '7' });
  assert.equal(res.status, 409);
  assert.match(res.text, /bereits mit einem anderen Vertrag verknüpft/);
  res = await admin.post(`/vertraege/${zweiter}/snipeit/verknuepfen`).type('form').send({ _csrf: token, lizenz_id: '7x' });
  assert.equal(res.status, 400);
  res = await admin.post(`/vertraege/${zweiter}/snipeit/verknuepfen`).type('form').send({ _csrf: token, lizenz_id: '999' });
  assert.match(res.text, /nicht gefunden/);
});

test('Neu anlegen zweimal (erster Klick mit unklarem Ausgang) ergibt genau eine Lizenz', async (t) => {
  const { db, app, client, fake, id } = setup(t);
  const admin = await loginAs(app, client, ADMIN);
  const token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  fake.ausfallNachAnlage = true;
  await admin.post(`/vertraege/${id}/snipeit/neu`).type('form').send({ _csrf: token });
  assert.equal(getSnipeitStatus(db, id).status, 'anlage_unklar');
  fake.ausfallNachAnlage = false;
  await admin.post(`/vertraege/${id}/snipeit/neu`).type('form').send({ _csrf: token });
  assert.equal(fake.lizenzen.size, 1);
  assert.equal(getSnipeitStatus(db, id).status, 'verknuepft');
  const detail = await admin.get(`/vertraege/${id}`);
  assert.match(detail.text, /verknüpft/);
});

test('Speichern durch Verwaltung überträgt; bei Ausfall gespeichert mit Statuszeile «fehler»', async (t) => {
  const { db, app, client, fake, id, kat } = setup(t);
  fake.lizenzen.set(7, { id: 7, name: 'Alt', zugewiesen: [] });
  const admin = await loginAs(app, client, ADMIN);
  let token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  await admin.post(`/vertraege/${id}/snipeit/verknuepfen`).type('form').send({ _csrf: token, lizenz_id: '7' });
  token = await fetchCsrfToken(admin, `/vertraege/${id}/bearbeiten`);
  let res = await admin.post(`/vertraege/${id}`).type('form').send({ ...FORMULAR_VERWALTUNG, kategorie_id: String(kat), _csrf: token });
  assert.equal(res.status, 302);
  assert.equal(fake.lizenzen.get(7).name, 'Creative Cloud Pro');
  assert.equal(fake.lizenzen.get(7).seats, 8);
  fake.ausfall = true;
  res = await admin.post(`/vertraege/${id}`).type('form').send({ ...FORMULAR_VERWALTUNG, kategorie_id: String(kat), produkt: 'Neu', _csrf: token });
  assert.equal(res.status, 302);
  assert.equal(getVertrag(db, id).produkt, 'Neu');
  assert.equal(getSnipeitStatus(db, id).status, 'fehler');
  const detail = await admin.get(`/vertraege/${id}`);
  assert.match(detail.text, /Snipe-IT ist nicht erreichbar/);
});

test('Speichern durch Eigentümer: nur «veraltet», kein Client-Aufruf; Kündigen und Löschen rufen Snipe-IT nicht auf', async (t) => {
  const { db, app, client, fake, id } = setup(t);
  fake.lizenzen.set(7, { id: 7, name: 'Alt', zugewiesen: ['Max'] });
  const admin = await loginAs(app, client, ADMIN);
  const token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  await admin.post(`/vertraege/${id}/snipeit/verknuepfen`).type('form').send({ _csrf: token, lizenz_id: '7' });
  const vorher = fake.aufrufe;
  const eigen = await loginAs(app, client, EIGEN);
  const eToken = await fetchCsrfToken(eigen, `/vertraege/${id}/bearbeiten`);
  const res = await eigen.post(`/vertraege/${id}`).type('form').send({ _csrf: eToken, produkt: 'Geändert', lizenzplaetze: '3' });
  assert.equal(res.status, 302);
  assert.equal(getSnipeitStatus(db, id).status, 'veraltet');
  assert.equal(fake.aufrufe, vorher);
  await eigen.post(`/vertraege/${id}/kuendigen`).type('form').send({ _csrf: eToken });
  assert.equal(getVertrag(db, id).status, 'gekuendigt');
  await admin.post(`/vertraege/${id}/loeschen`).type('form').send({ _csrf: token });
  assert.equal(getVertrag(db, id), undefined);
  assert.equal(fake.aufrufe, vorher);
  assert.deepEqual(fake.lizenzen.get(7), { id: 7, name: 'Alt', zugewiesen: ['Max'] });
});

test('Snipe-IT nicht aktiv: keine Snipe-IT-Rubrik, Routen 409, Speichern ohne Aufruf', async (t) => {
  const { db, app, client, fake, id } = setup(t);
  setConfigValue(db, 'snipeit_aktiv', '0');
  const admin = await loginAs(app, client, ADMIN);
  const token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  assert.doesNotMatch((await admin.get(`/vertraege/${id}`)).text, /Vorhandene Lizenz verknüpfen/);
  const res = await admin.post(`/vertraege/${id}/snipeit/neu`).type('form').send({ _csrf: token });
  assert.equal(res.status, 409);
  assert.equal(fake.aufrufe, 0);
});
