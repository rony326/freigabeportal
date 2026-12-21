// test/integration/admin/personen.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { upsertPerson, setFerienmodus, deactivatePerson } from '../../../src/db/personenRepo.js';
import { loadCurrentPerson, requireAnyRole, requireRole } from '../../../src/middleware/roles.js';
import { loadNavFlags } from '../../../src/middleware/nav.js';
import { createPersonenRouter } from '../../../src/routes/admin/personen.js';
import { listBerechtigungenForPerson } from '../../../src/db/personBerechtigungenRepo.js';

function buildTestApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../../views', import.meta.url).pathname);
  app.use((req, res, next) => {
    res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null };
    next();
  });
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.session = { personId: req.headers['x-test-person-id'] };
    next();
  });
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' } };
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/admin/personen', requireAnyRole(config, ['superadmin', 'manager']), createPersonenRouter({ db, config }));
  return app;
}

test('GET /admin/personen without a logged-in session returns 401', async () => {
  const db = openDatabase(':memory:');
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/personen');
  assert.equal(res.status, 401);
  db.close();
});

test('GET /admin/personen returns 403 for a logged-in non-admin (buchhaltung only)', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '77', vorname: 'Nur', nachname: 'Buchhaltung', email: 'b@example.org', gruppen: ['10'], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/personen').set('x-test-person-id', '77');
  assert.equal(res.status, 403);
  db.close();
});

test('GET /admin/personen returns 200 for a Manager', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/personen').set('x-test-person-id', '55');
  assert.equal(res.status, 200);
  db.close();
});

test('GET /admin/personen lists all persons including inactive ones, and flags unresolved persons', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '1', vorname: 'Aktiv', nachname: 'Person', email: 'a@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Inaktiv', nachname: 'Person', email: 'i@example.org', gruppen: ['10'], loggedInNow: false });
  db.prepare('UPDATE personen SET aktiv = 0 WHERE churchtools_person_id = ?').run('2');
  upsertPerson(db, { id: '3', vorname: 'Unresolved', nachname: 'Person', email: 'u@example.org', gruppen: ['10'], loggedInNow: false });
  db.prepare('UPDATE personen SET ct_person_unresolved = 1 WHERE churchtools_person_id = ?').run('3');

  const app = buildTestApp(db);
  const res = await request(app).get('/admin/personen').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.match(res.text, /Aktiv Person/);
  assert.match(res.text, /Inaktiv Person/);
  assert.match(res.text, /Unresolved Person/);
  assert.match(res.text, /nicht auflösbar/);
  db.close();
});

test('GET /admin/personen labels portal users without an administrative group neutrally, and shows why access was withdrawn', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '4', vorname: 'Konto', nachname: 'Referenziert', email: 'k@example.org', gruppen: [], loggedInNow: false });
  upsertPerson(db, { id: '5', vorname: 'Geloescht', nachname: 'Person', email: 'g@example.org', gruppen: [], loggedInNow: false });
  deactivatePerson(db, '5', 'churchtools_geloescht');

  const app = buildTestApp(db);
  const res = await request(app).get('/admin/personen').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.match(res.text, /Keine Verwaltungsgruppe – Portalzugang über ChurchTools-Login/);
  assert.match(res.text, /Zugang entzogen: Person in ChurchTools gelöscht/);

  const adminRow = res.text.slice(res.text.indexOf('Admina Portal'), res.text.indexOf('Admina Portal') + 500);
  assert.doesNotMatch(adminRow, /Keine Verwaltungsgruppe/, 'a person still in a real ChurchTools group must not be labelled');
  db.close();
});

test('Liste zeigt je Person die Rolle; die Detailseite hat Formular für Superadmin, gesperrte Checkboxen für Manager', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: false });
  const app = buildTestApp(db);

  const liste = await request(app).get('/admin/personen').set('x-test-person-id', '99');
  assert.match(liste.text, /Superadmin/);
  assert.match(liste.text, /Manager/);
  assert.doesNotMatch(liste.text, /name="berechtigungen"/, 'die Liste enthält keine Rechte-Checkboxen mehr');
  assert.match(liste.text, /href="\/admin\/personen\/55"[^>]*>Mana Ger/);
  assert.match(liste.text, /Rechte bearbeiten/);

  // Rechte aus einer Gruppe sind auch für den Superadmin grau; frei vergebbare Rechte bleiben bedienbar.
  // (Der Test sucht gezielt die Checkbox: das Wort "disabled" steht in _brand_styles.ejs auf jeder Seite.)
  const asSuperadmin = await request(app).get('/admin/personen/55').set('x-test-person-id', '99');
  assert.equal(asSuperadmin.status, 200);
  assert.match(asSuperadmin.text, /<form[^>]*berechtigungen/, 'superadmin gets an editable form');
  assert.doesNotMatch(asSuperadmin.text.match(/<input[^>]*id="berechtigung-55-sync_verwalten"[^>]*>/)[0], /disabled/, 'superadmin must be able to edit rights no group grants');

  const asManager = await request(app).get('/admin/personen/55').set('x-test-person-id', '55');
  assert.equal(asManager.status, 200);
  assert.match(asManager.text.match(/<input[^>]*id="berechtigung-55-sync_verwalten"[^>]*>/)[0], /disabled/, 'manager must see read-only checkboxes');
  const managerListe = await request(app).get('/admin/personen').set('x-test-person-id', '55');
  assert.match(managerListe.text, /Rechte ansehen/);
  db.close();
});

test('GET /admin/personen/:id gibt 404 für eine unbekannte Person', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  const res = await request(buildTestApp(db)).get('/admin/personen/12345').set('x-test-person-id', '99');
  assert.equal(res.status, 404);
  db.close();
});

test('POST /admin/personen/:id/berechtigungen returns 403 for a Manager', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  upsertPerson(db, { id: '1', vorname: 'Ziel', nachname: 'Person', email: 'z@example.org', gruppen: [], loggedInNow: false });
  const app = buildTestApp(db);
  const res = await request(app)
    .post('/admin/personen/1/berechtigungen')
    .type('form')
    .set('x-test-person-id', '55')
    .send({ berechtigungen: ['konten_verwalten'] });
  assert.equal(res.status, 403);
  db.close();
});

test('POST /admin/personen/:id/berechtigungen sets the given rights for a Superadmin, and clears them when none are submitted', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '1', vorname: 'Ziel', nachname: 'Person', email: 'z@example.org', gruppen: [], loggedInNow: false });
  const app = buildTestApp(db);

  const res = await request(app)
    .post('/admin/personen/1/berechtigungen')
    .type('form')
    .set('x-test-person-id', '99')
    .send({ berechtigungen: ['konten_verwalten', 'mails_einsehen'] });
  assert.equal(res.status, 302);
  assert.deepEqual(listBerechtigungenForPerson(db, '1').sort(), ['konten_verwalten', 'mails_einsehen']);

  await request(app).post('/admin/personen/1/berechtigungen').type('form').set('x-test-person-id', '99').send({});
  assert.deepEqual(listBerechtigungenForPerson(db, '1'), []);
  db.close();
});

test('POST /admin/personen/:id/berechtigungen ignores a value outside the catalog instead of crashing', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '1', vorname: 'Ziel', nachname: 'Person', email: 'z@example.org', gruppen: [], loggedInNow: false });
  const app = buildTestApp(db);
  const res = await request(app)
    .post('/admin/personen/1/berechtigungen')
    .type('form')
    .set('x-test-person-id', '99')
    .send({ berechtigungen: ['konten_verwalten', 'basis_einstellungen'] });
  assert.equal(res.status, 302);
  assert.deepEqual(listBerechtigungenForPerson(db, '1'), ['konten_verwalten']);
  db.close();
});

test('POST /admin/personen/:id/berechtigungen returns 404 for a person that does not exist', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  const app = buildTestApp(db);
  const res = await request(app)
    .post('/admin/personen/does-not-exist/berechtigungen')
    .type('form')
    .set('x-test-person-id', '99')
    .send({ berechtigungen: ['konten_verwalten'] });
  assert.equal(res.status, 404);
  db.close();
});

test('GET /admin/personen shows the Ferienmodus period and Stellvertreter name for a person with an active/planned vacation', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '2', vorname: 'Bo', nachname: 'Muster', email: 'bo@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '3', vorname: 'Cé', nachname: 'Muster', email: 'ce@example.org', gruppen: ['10'], loggedInNow: false });
  // Relativ zu heute, weil die Liste nur laufende oder geplante Ferien zeigt.
  const tag = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  setFerienmodus(db, '2', { von: tag(-1), bis: tag(10), stellvertreterId: '3' });

  const app = buildTestApp(db);
  const res = await request(app).get('/admin/personen').set('x-test-person-id', '1');
  assert.equal(res.status, 200);
  assert.match(res.text, new RegExp(`Ferien bis ${tag(10)} → Cé Muster`));
  // Die Ferienvertretung steht bei der vertretenden Person.
  assert.match(res.text, /Vertritt Bo Muster bis/);
  const detail = await request(app).get('/admin/personen/2').set('x-test-person-id', '1');
  assert.match(detail.text, new RegExp(`${tag(-1)} – ${tag(10)}`));
  assert.match(detail.text, /Stellvertretung: Cé Muster/);
  db.close();
});

const checkbox = (html, personId, recht) => (html.match(new RegExp(`<input[^>]*id="berechtigung-${personId}-${recht}"[^>]*>`)) || [''])[0];
const rechtZelle = (html, personId, recht) => (html.match(new RegExp(`<div[^>]*data-recht="${personId}-${recht}"[^>]*>[\\s\\S]*?</div>`)) || [''])[0];

test('Personenliste: die Herkunftsliste entfällt', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const res = await request(buildTestApp(db)).get('/admin/personen').set('x-test-person-id', '99');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /personen-herkunft/);
  assert.doesNotMatch(res.text, /data-herkunft=/);
  db.close();
});

test('Recht aus einer Gruppe: Checkbox angehakt, grau (disabled) und mit «über Gruppe Manager»', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const res = await request(buildTestApp(db)).get('/admin/personen/55').set('x-test-person-id', '99');
  const box = checkbox(res.text, '55', 'konten_verwalten');
  assert.match(box, /\bchecked\b/);
  assert.match(box, /\bdisabled\b/);
  assert.match(box, /title="über Gruppe Manager"/);
  const zelle = rechtZelle(res.text, '55', 'konten_verwalten');
  assert.match(zelle, /über Gruppe Manager/);
  assert.doesNotMatch(zelle, /auch direkt/);
  assert.doesNotMatch(zelle, /type="hidden"/, 'ohne direktes Recht kein verstecktes Feld');
  db.close();
});

test('Recht aus mehreren Gruppen: Hinweis nennt alle Gruppen mit Komma', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20', '10'], loggedInNow: true });
  db.prepare("INSERT INTO gruppen_berechtigungen (gruppe, berechtigung) VALUES ('buchhaltung', 'kreditoren_verwalten')").run();
  const res = await request(buildTestApp(db)).get('/admin/personen/99').set('x-test-person-id', '99');
  assert.match(rechtZelle(res.text, '99', 'kreditoren_verwalten'), /über Gruppe Superadmin, Buchhaltung/);
  db.close();
});

test('Reines Direktrecht bleibt bedienbar und angehakt', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '1', vorname: 'Ziel', nachname: 'Person', email: 'z@example.org', gruppen: [], loggedInNow: false });
  db.prepare("INSERT INTO person_berechtigungen (person_id, berechtigung) VALUES ('1', 'mails_einsehen')").run();
  const res = await request(buildTestApp(db)).get('/admin/personen/1').set('x-test-person-id', '99');
  const box = checkbox(res.text, '1', 'mails_einsehen');
  assert.match(box, /\bchecked\b/);
  assert.doesNotMatch(box, /disabled/);
  assert.doesNotMatch(rechtZelle(res.text, '1', 'mails_einsehen'), /über Gruppe/);
  const leer = checkbox(res.text, '1', 'konten_verwalten');
  assert.doesNotMatch(leer, /checked|disabled/);
  db.close();
});

test('Direktes Recht plus Gruppenrecht: verstecktes Feld hält das direkte Recht beim Speichern fest', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  db.prepare("INSERT INTO person_berechtigungen (person_id, berechtigung) VALUES ('55', 'konten_verwalten')").run();
  db.prepare("INSERT INTO person_berechtigungen (person_id, berechtigung) VALUES ('55', 'workflow_eingreifen')").run();
  const app = buildTestApp(db);
  const res = await request(app).get('/admin/personen/55').set('x-test-person-id', '99');
  const zelle = rechtZelle(res.text, '55', 'konten_verwalten');
  assert.match(checkbox(res.text, '55', 'konten_verwalten'), /\bdisabled\b/);
  assert.match(zelle, /<input type="hidden" name="berechtigungen" value="konten_verwalten">/);
  assert.match(zelle, /auch direkt/);

  // Formular so absenden, wie der Browser es täte: aktive, angehakte Checkboxen + versteckte Felder, ohne disabled-Felder.
  const formular = res.text.match(/<form[^>]*action="\/admin\/personen\/55\/berechtigungen"[\s\S]*?<\/form>/)[0];
  const werte = [];
  for (const feld of formular.match(/<input[^>]*>/g)) {
    if (!/name="berechtigungen"/.test(feld) || /\bdisabled\b/.test(feld)) continue;
    if (/type="checkbox"/.test(feld) && !/\bchecked\b/.test(feld)) continue;
    werte.push(feld.match(/value="([^"]+)"/)[1]);
  }
  assert.deepEqual(werte.sort(), ['konten_verwalten', 'workflow_eingreifen']);
  const post = await request(app).post('/admin/personen/55/berechtigungen').set('x-test-person-id', '99').type('form').send({ berechtigungen: werte });
  assert.equal(post.status, 302);
  assert.deepEqual(listBerechtigungenForPerson(db, '55').sort(), ['konten_verwalten', 'workflow_eingreifen']);
  db.close();
});

test('Festes Recht ohne Checkbox erscheint als Textzeile mit Herkunft', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const res = await request(buildTestApp(db)).get('/admin/personen/99').set('x-test-person-id', '99');
  assert.match(res.text, /data-festes-recht="99-gruppenrechte_verwalten"[^>]*>\s*Gruppenrechte verwalten – über Gruppe Superadmin/);
  assert.doesNotMatch(res.text, /data-festes-recht="55-/);
  assert.doesNotMatch(res.text, /id="berechtigung-99-gruppenrechte_verwalten"/);
  db.close();
});

test('Nur-Lese-Ansicht (Manager): Gruppenrecht mit Hinweis, festes Recht als Textzeile, kein Formular', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const res = await request(buildTestApp(db)).get('/admin/personen/55').set('x-test-person-id', '55');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /action="\/admin\/personen\/\d+\/berechtigungen"/);
  assert.match(rechtZelle(res.text, '55', 'konten_verwalten'), /über Gruppe Manager/);
  const superadmin = await request(buildTestApp(db)).get('/admin/personen/99').set('x-test-person-id', '55');
  assert.match(superadmin.text, /Gruppenrechte verwalten – über Gruppe Superadmin/);
  db.close();
});

test('Speichern der Einzelrechte ist im Audit-Log nachvollziehbar (Trigger auf person_berechtigungen)', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const res = await request(buildTestApp(db)).post('/admin/personen/55/berechtigungen').set('x-test-person-id', '99').type('form').send({ berechtigungen: ['workflow_eingreifen'] });
  assert.equal(res.status, 302);
  const z = db.prepare("SELECT nachher FROM audit_ereignisse WHERE objekt = 'person_berechtigungen'").all();
  assert.equal(z.length, 1);
  assert.match(z[0].nachher, /workflow_eingreifen/);
  db.close();
});

test('Liste: Chips für Verantwortung heute, Filter und Suche', async () => {
  const db = openDatabase(':memory:');
  const person = (id, vorname, gruppen = []) => upsertPerson(db, { id, vorname, nachname: 'Test', email: `${vorname.toLowerCase()}@example.org`, gruppen, loggedInNow: false });
  person('99', 'Admina', ['20']);
  person('1', 'Frieda'); person('2', 'Gustav'); person('3', 'Sonja'); person('4', 'Karla'); person('5', 'Ohne'); person('6', 'Weg');
  db.prepare('INSERT INTO konten (kontonummer, bezeichnung, freigeber1_id, stellvertreter1_id, freigeber2_id, stellvertreter2_id) VALUES (?,?,?,?,?,?)').run('4100', 'Jugend', '1', '3', '2', '3');
  db.prepare('INSERT INTO konten (kontonummer, bezeichnung, freigeber1_id, stellvertreter1_id, freigeber2_id, stellvertreter2_id, aktiv) VALUES (?,?,?,?,?,?,0)').run('9999', 'Alt', '5', '5', '5', '5');
  db.prepare("INSERT INTO kreditkarten (bezeichnung, verantwortlich_id, erstellt_am) VALUES ('Visa', '4', '2026-01-01')").run();
  db.prepare("INSERT INTO person_berechtigungen (person_id, berechtigung) VALUES ('6', 'mails_einsehen')").run();
  deactivatePerson(db, '6', 'churchtools_geloescht');
  const app = buildTestApp(db);
  const hole = (query = '') => request(app).get(`/admin/personen${query}`).set('x-test-person-id', '99');

  const alle = await hole();
  assert.match(alle.text, /Freigeber 1 · 1 Konto/);
  assert.match(alle.text, /Freigeber 2 · 1 Konto/);
  assert.match(alle.text, /Stellvertretung · 1 Konto/, 'zwei Stellvertretungen auf demselben Konto zählen einmal');
  assert.match(alle.text, /Kartenverantwortlich · 1/);
  assert.match(alle.text, /Keine Verantwortung/);

  const mit = await hole('?filter=verantwortung');
  for (const name of ['Frieda', 'Gustav', 'Sonja', 'Karla']) assert.match(mit.text, new RegExp(name));
  assert.doesNotMatch(mit.text, />Ohne Test</, 'inaktives Konto zählt nicht');
  const ohne = await hole('?filter=ohne');
  assert.match(ohne.text, />Ohne Test</);
  assert.doesNotMatch(ohne.text, />Frieda Test</);
  const sonder = await hole('?filter=sonderrechte');
  assert.match(sonder.text, />Weg Test</);
  assert.doesNotMatch(sonder.text, />Frieda Test</);
  const inaktiv = await hole('?filter=inaktiv');
  assert.match(inaktiv.text, />Weg Test</);
  const suche = await hole('?q=gust');
  assert.match(suche.text, />Gustav Test</);
  assert.doesNotMatch(suche.text, />Frieda Test</);
  const unbekannt = await hole('?filter=__proto__');
  assert.equal(unbekannt.status, 200);

  const detail = await request(app).get('/admin/personen/3').set('x-test-person-id', '99');
  assert.match(detail.text, /4100 Jugend/);
  assert.match(detail.text, /Stellvertretung Freigeber 1 und 2/);
  db.close();
});

test('Speichern leitet auf die Detailseite der Person zurück', async () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '1', vorname: 'Ziel', nachname: 'Person', email: 'z@example.org', gruppen: [], loggedInNow: false });
  const res = await request(buildTestApp(db)).post('/admin/personen/1/berechtigungen').set('x-test-person-id', '99').type('form').send({ berechtigungen: ['mails_einsehen'] });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/admin/personen/1?gespeichert=1');
  db.close();
});
