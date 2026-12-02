import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getConfigValue } from '../../../src/db/adminConfigRepo.js';
import { listKategorien, createKategorie, getVertrag } from '../../../src/db/vertraegeRepo.js';
import { setBerechtigungenForPerson } from '../../../src/db/personBerechtigungenRepo.js';
import { fetchCsrfToken } from '../../helpers/csrf.js';
import { setupVertraege, loginAs, ADMIN, EIGEN } from '../../helpers/vertraegeApp.js';

const MANAGER = { id: 55, vorname: 'Mana', nachname: 'Ger', email: 'm@example.org', gruppen: ['30'] };

test('ohne Recht: 403 auf GET und alle POST-Routen', async (t) => {
  const { db, app, client, neu } = setupVertraege(t);
  neu();
  const kat = listKategorien(db)[0].id;
  const agent = await loginAs(app, client, MANAGER);
  // Manager hat Adminbereich, aber nicht vertraege_verwalten
  assert.equal((await agent.get('/admin/vertraege')).status, 403);
  for (const pfad of ['/admin/vertraege/kategorien', `/admin/vertraege/kategorien/${kat}/aktiv`, '/admin/vertraege/einstellungen']) {
    assert.equal((await agent.post(pfad).type('form').send({ name: 'X', aktiv: '0', erinnerung_vorlauf_tage: '1', eskalation_vorlauf_tage: '1' })).status, 403, pfad);
  }
  assert.equal(listKategorien(db).length, 6);
  // Eigentümer ohne Adminrecht: kein Adminbereich
  const eigen = await loginAs(app, client, EIGEN);
  assert.equal((await eigen.get('/admin/vertraege')).status, 403);
});

test('Person mit Einzelrecht sieht die Seite, Menüpunkt im Adminbereich', async (t) => {
  const { db, app, client } = setupVertraege(t);
  setBerechtigungenForPerson(db, '12', ['vertraege_verwalten']);
  const agent = await loginAs(app, client, { id: 12, vorname: 'Fritz', nachname: 'Fremd', email: 'fritz@example.org', gruppen: [] });
  const res = await agent.get('/admin/vertraege');
  assert.equal(res.status, 200);
  assert.match(res.text, /href="\/admin\/vertraege"/);
  assert.match(res.text, /Software-Abo/);
});

test('Kategorie anlegen, Duplikat ablehnen, deaktivieren -> fehlt im Formular, bestehender Vertrag behält sie', async (t) => {
  const { db, app, client, neu } = setupVertraege(t);
  const agent = await loginAs(app, client, ADMIN);
  let token = await fetchCsrfToken(agent, '/admin/vertraege');
  let res = await agent.post('/admin/vertraege/kategorien').type('form').send({ _csrf: token, name: 'Strom' });
  assert.equal(res.status, 302);
  const strom = listKategorien(db).find((k) => k.name === 'Strom');
  assert.ok(strom);
  res = await agent.post('/admin/vertraege/kategorien').type('form').send({ _csrf: token, name: 'strom' });
  assert.equal(res.status, 400);
  assert.match(res.text, /existiert bereits/);
  const vertrag = neu({ kategorie_id: strom.id });
  token = await fetchCsrfToken(agent, '/admin/vertraege');
  res = await agent.post(`/admin/vertraege/kategorien/${strom.id}/aktiv`).type('form').send({ _csrf: token, aktiv: '0' });
  assert.equal(res.status, 302);
  const formular = await agent.get('/vertraege/neu');
  assert.doesNotMatch(formular.text, />Strom</);
  assert.equal(getVertrag(db, vertrag).kategorie_name, 'Strom');
  // wieder aktivieren
  token = await fetchCsrfToken(agent, '/admin/vertraege');
  await agent.post(`/admin/vertraege/kategorien/${strom.id}/aktiv`).type('form').send({ _csrf: token, aktiv: '1' });
  assert.match((await agent.get('/vertraege/neu')).text, />Strom</);
  // leerer Name
  res = await agent.post('/admin/vertraege/kategorien').type('form').send({ _csrf: token, name: '  ' });
  assert.equal(res.status, 400);
  // unbekannte ID
  assert.equal((await agent.post('/admin/vertraege/kategorien/abc/aktiv').type('form').send({ _csrf: token, aktiv: '0' })).status, 404);
});

test('Vorlaufzeiten speichern und ungültige ablehnen', async (t) => {
  const { db, app, client } = setupVertraege(t);
  const agent = await loginAs(app, client, ADMIN);
  const token = await fetchCsrfToken(agent, '/admin/vertraege');
  let res = await agent.post('/admin/vertraege/einstellungen').type('form').send({ _csrf: token, erinnerung_vorlauf_tage: '45', eskalation_vorlauf_tage: '10' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'vertrag_erinnerung_vorlauf_tage'), '45');
  assert.equal(getConfigValue(db, 'vertrag_eskalation_vorlauf_tage'), '10');
  for (const [e, s] of [['7', '30'], ['0', '0'], ['abc', '5'], ['30', '-1'], ['30', '1.5']]) {
    res = await agent.post('/admin/vertraege/einstellungen').type('form').send({ _csrf: token, erinnerung_vorlauf_tage: e, eskalation_vorlauf_tage: s });
    assert.equal(res.status, 400, `${e}/${s}`);
  }
  assert.equal(getConfigValue(db, 'vertrag_erinnerung_vorlauf_tage'), '45');
  assert.equal(getConfigValue(db, 'vertrag_eskalation_vorlauf_tage'), '10');
  assert.ok(createKategorie);
});

test('Nextcloud-Verbindungstest, offene Bereinigungen, manuelle Bereinigung; ohne Recht 403', async (t) => {
  const { fakeNextcloud } = await import('../../helpers/fakeNextcloud.js');
  const nc = fakeNextcloud();
  const { db, app, client, neu } = setupVertraege(t, { nextcloudClient: nc });
  const id = neu();
  db.prepare(`INSERT INTO vertrag_dokumente (vertrag_id, dateiname, nextcloud_pfad, mime_typ, groesse_bytes, status, erstellt_am)
    VALUES (?, 'offen.pdf', '1-x/a.pdf', 'application/pdf', 1, 'loeschung_offen', '2026-01-01T00:00:00Z')`).run(id);
  const manager = await loginAs(app, client, MANAGER);
  for (const pfad of ['/admin/vertraege/nextcloud-test', '/admin/vertraege/bereinigung']) {
    assert.equal((await manager.post(pfad).type('form').send({})).status, 403, pfad);
  }
  assert.equal(nc.aufrufe, 0);
  const admin = await loginAs(app, client, ADMIN);
  const seite = await admin.get('/admin/vertraege');
  assert.match(seite.text, /offen\.pdf/);
  assert.match(seite.text, /Löschung offen/);
  let token = await fetchCsrfToken(admin, '/admin/vertraege');
  let res = await admin.post('/admin/vertraege/nextcloud-test').type('form').send({ _csrf: token });
  assert.equal(res.status, 200);
  assert.match(res.text, /Verbindung ok/);
  nc.ausfall = true;
  res = await admin.post('/admin/vertraege/nextcloud-test').type('form').send({ _csrf: token });
  assert.match(res.text, /nicht erreichbar/);
  assert.doesNotMatch(res.text, /appPassword|App-Passwort:/);
  nc.ausfall = false;
  token = await fetchCsrfToken(admin, '/admin/vertraege');
  res = await admin.post('/admin/vertraege/bereinigung').type('form').send({ _csrf: token });
  assert.equal(res.status, 200);
  assert.match(res.text, /bereinigt: 1/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertrag_dokumente').get().n, 0);
});

test('Snipe-IT-Einstellungen: Token nie im HTML, leeres Feld behält ihn, http abgelehnt, Audit geschwärzt, Verbindungstest', async (t) => {
  const { fakeSnipeit } = await import('../../helpers/fakeSnipeit.js');
  const fake = fakeSnipeit();
  const { db, app, client } = setupVertraege(t, { snipeitClientFactory: () => fake });
  const agent = await loginAs(app, client, ADMIN);
  let token = await fetchCsrfToken(agent, '/admin/vertraege');
  let res = await agent.post('/admin/vertraege/snipeit').type('form')
    .send({ _csrf: token, aktiv: '1', url: 'https://assets.example.org', kategorie_id: '4', token: 'geheimer-token-123' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'snipeit_token'), 'geheimer-token-123');
  res = await agent.get('/admin/vertraege');
  assert.doesNotMatch(res.text, /geheimer-token-123/);
  assert.match(res.text, /Token gesetzt/);
  token = await fetchCsrfToken(agent, '/admin/vertraege');
  res = await agent.post('/admin/vertraege/snipeit').type('form').send({ _csrf: token, aktiv: '1', url: 'https://assets.example.org', kategorie_id: '5', token: '' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'snipeit_token'), 'geheimer-token-123');
  assert.equal(getConfigValue(db, 'snipeit_kategorie_id'), '5');
  res = await agent.post('/admin/vertraege/snipeit').type('form').send({ _csrf: token, aktiv: '1', url: 'http://assets.example.org', kategorie_id: '5', token: '' });
  assert.equal(res.status, 400);
  assert.match(res.text, /https:\/\//);
  assert.equal(getConfigValue(db, 'snipeit_url'), 'https://assets.example.org');
  res = await agent.post('/admin/vertraege/snipeit').type('form').send({ _csrf: token, aktiv: '1', url: 'https://assets.example.org', kategorie_id: 'x', token: '' });
  assert.equal(res.status, 400);
  const ev = db.prepare("SELECT vorher, nachher FROM audit_ereignisse WHERE objekt = 'admin_config' AND objekt_id = 'snipeit_token'").all();
  assert.ok(ev.length > 0);
  for (const e of ev) assert.ok(!`${e.vorher}${e.nachher}`.includes('geheimer-token-123'));
  res = await agent.post('/admin/vertraege/snipeit-test').type('form').send({ _csrf: token });
  assert.match(res.text, /Verbindung ok/);
  fake.ausfall = true;
  res = await agent.post('/admin/vertraege/snipeit-test').type('form').send({ _csrf: token });
  assert.match(res.text, /Snipe-IT ist nicht erreichbar/);
  // ohne Recht: 403
  const eigen = await loginAs(app, client, EIGEN);
  assert.equal((await eigen.post('/admin/vertraege/snipeit').type('form').send({ aktiv: '1' })).status, 403);
  assert.equal((await eigen.post('/admin/vertraege/snipeit-test').type('form').send({})).status, 403);
});
