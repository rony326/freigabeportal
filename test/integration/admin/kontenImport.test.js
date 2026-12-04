import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { upsertPerson } from '../../../src/db/personenRepo.js';
import { createKonto } from '../../../src/db/kontenRepo.js';
import { setBerechtigungenForPerson } from '../../../src/db/personBerechtigungenRepo.js';
import { loadCurrentPerson } from '../../../src/middleware/roles.js';
import { loadNavFlags } from '../../../src/middleware/nav.js';
import { requirePermission } from '../../../src/middleware/permissions.js';
import { createKontenRouter } from '../../../src/routes/admin/konten.js';

// Test-App mit Sitzung, die pro x-test-person-id über Anfragen hinweg erhalten bleibt.
function buildTestApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../../views', import.meta.url).pathname);
  app.use((req, res, next) => {
    res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null };
    next();
  });
  app.use(express.urlencoded({ extended: false }));
  const sitzungen = new Map();
  app.use((req, res, next) => {
    const id = req.headers['x-test-person-id'];
    if (!sitzungen.has(id)) sitzungen.set(id, { personId: id });
    req.session = sitzungen.get(id);
    next();
  });
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' } };
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, config));
  app.use('/admin/konten', requirePermission(db, config, 'konten_verwalten'), createKontenRouter({ db }));
  return app;
}

function seed(db) {
  const personen = [['1', 'Hans', 'Muster'], ['2', 'Anna', 'Müller'], ['3', 'Eva', 'Brun'], ['4', 'Rolf', 'Keller'], ['5', 'Lea', 'Meier'], ['6', 'Tom', 'Meier'], ['9', 'Kurt', 'Admin']];
  for (const [id, vorname, nachname] of personen) upsertPerson(db, { id, vorname, nachname, email: `p${id}@x.ch`, gruppen: [], loggedInNow: true });
  setBerechtigungenForPerson(db, '9', ['konten_verwalten']);
  createKonto(db, { kontonummer: '4000', bezeichnung: 'Jugend', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
}

const CSV = 'Kontonummer;Bezeichnung;Freigeber 1;Stellvertreter 1;Freigeber 2;Stellvertreter 2;Buchungsart\n'
  + '4100;Musik;Hans Muster;Anna Müller;Eva Brun;Rolf Keller;\n'
  + '4200;Kinder;Meier;Anna Müller;Eva Brun;Rolf Keller;\n'
  + '4000;Alt;Hans Muster;Anna Müller;Eva Brun;Rolf Keller;\n';

function hochladen(app, csv = CSV, name = 'konten.csv') {
  return request(app).post('/admin/konten/import').set('x-test-person-id', '9').attach('datei', Buffer.from(csv, 'utf8'), name);
}
const vorschau = (app) => request(app).get('/admin/konten/import/vorschau').set('x-test-person-id', '9');

test('Konten-Import: ohne Recht 403', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const res = await request(buildTestApp(db)).get('/admin/konten/import').set('x-test-person-id', '1');
  assert.equal(res.status, 403);
  db.close();
});

test('Konten-Import: Vorlage als CSV', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const res = await request(buildTestApp(db)).get('/admin/konten/import/vorlage').set('x-test-person-id', '9');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-disposition'], /konten-vorlage\.csv/);
  assert.match(res.text, /Kontonummer;Bezeichnung;Freigeber 1/);
  db.close();
});

test('Konten-Import: Upload, Vorschau mit Assistent und bestehendem Konto', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  const up = await hochladen(app);
  assert.equal(up.status, 302);
  assert.equal(up.headers.location, '/admin/konten/import/vorschau');
  const res = await vorschau(app);
  assert.equal(res.status, 200);
  const angelegt = res.text.split('Wird angelegt')[1].split('Wird nicht übernommen')[0];
  assert.match(angelegt, /4100/);
  assert.doesNotMatch(angelegt, /4200/);
  assert.match(res.text, /Meier/);
  assert.match(res.text, /1 Konto/);
  assert.match(res.text, /4000/);
  assert.match(res.text, /existiert bereits/);
  db.close();
});

test('Konten-Import: Zuordnung im Assistenten macht die Zeile gültig, unbekannte Person wird ignoriert', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  const falsch = await request(app).post('/admin/konten/import/zuordnen').set('x-test-person-id', '9').type('form').send({ schluessel: 'meier', person: '999' });
  assert.equal(falsch.status, 302);
  assert.doesNotMatch((await vorschau(app)).text, /<option value="5" selected>Lea Meier/);
  const ok = await request(app).post('/admin/konten/import/zuordnen').set('x-test-person-id', '9').type('form').send({ schluessel: 'meier', person: '5' });
  assert.equal(ok.status, 302);
  const res = await vorschau(app);
  const angelegt = res.text.split('Wird angelegt')[1].split('Wird nicht übernommen')[0];
  assert.match(angelegt, /4200/);
  assert.match(res.text, /<option value="5" selected>Lea Meier<\/option>/);
  db.close();
});

test('Konten-Import: .xls wird abgelehnt', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const res = await hochladen(buildTestApp(db), CSV, 'konten.xls');
  assert.equal(res.status, 400);
  assert.match(res.text, /CSV- oder Excel-Datei/);
  db.close();
});

test('Konten-Import: Vorschau ohne Upload → abgelaufen', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const res = await vorschau(buildTestApp(db));
  assert.equal(res.status, 400);
  assert.match(res.text, /abgelaufen/);
  db.close();
});

test('Konten-Import: Spaltenwahl per Query, Kontenliste verlinkt den Import', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  const res = await request(app).get('/admin/konten/import/vorschau?spalte_buchungsart=-1&spalte_bezeichnung=99&kopfzeile=1').set('x-test-person-id', '9');
  assert.equal(res.status, 200);
  assert.match(res.text, /<option value="-1" selected>/);
  const liste = await request(app).get('/admin/konten').set('x-test-person-id', '9');
  assert.match(liste.text, /href="\/admin\/konten\/import"/);
  db.close();
});
