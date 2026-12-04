import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { upsertPerson, deactivatePerson } from '../../../src/db/personenRepo.js';
import { createKonto, listKonten } from '../../../src/db/kontenRepo.js';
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
  assert.match(res.text, /9999;Beispiel \(Zeile löschen\);Person A;Person B;Person C;Person D/);
  assert.doesNotMatch(res.text, /Hans Muster/);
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

const zuordnen = (app, body) => request(app).post('/admin/konten/import/zuordnen').set('x-test-person-id', '9').type('form').send(body);
const bestaetigen = (app) => request(app).post('/admin/konten/import/bestaetigen').set('x-test-person-id', '9').type('form').send({});
const konto = (db, nr) => listKonten(db, { includeInactive: true }).find((k) => k.kontonummer === nr);

test('Konten-Import: Bestätigen legt gültige Zeilen an', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  await zuordnen(app, { schluessel: 'meier', person: '5' });
  const res = await bestaetigen(app);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/admin/konten?angelegt=2&uebersprungen=1');
  const k = konto(db, '4100');
  assert.deepEqual([k.freigeber1_id, k.stellvertreter1_id, k.freigeber2_id, k.stellvertreter2_id], ['1', '2', '3', '4']);
  assert.equal(k.buchungsart, 'beides');
  assert.equal(konto(db, '4200').freigeber1_id, '5');
  assert.equal(konto(db, '4000').bezeichnung, 'Jugend');
  db.close();
});

test('Konten-Import: zweites Bestätigen → abgelaufen, nichts doppelt', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  await bestaetigen(app);
  const anzahl = listKonten(db, { includeInactive: true }).length;
  const res = await bestaetigen(app);
  assert.equal(res.status, 400);
  assert.match(res.text, /abgelaufen/);
  assert.equal(listKonten(db, { includeInactive: true }).length, anzahl);
  db.close();
});

test('Konten-Import: nach der Vorschau deaktivierte Person → Zeile übersprungen', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  await zuordnen(app, { schluessel: 'meier', person: '5' });
  deactivatePerson(db, '5');
  const res = await bestaetigen(app);
  assert.equal(res.headers.location, '/admin/konten?angelegt=1&uebersprungen=2');
  assert.equal(konto(db, '4200'), undefined);
  db.close();
});

test('Konten-Liste: Erfolgsmeldung mit Singular und Plural', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  const get = (q) => request(app).get(`/admin/konten${q}`).set('x-test-person-id', '9');
  assert.match((await get('?angelegt=2&uebersprungen=1')).text, /2 Konten angelegt, 1 Zeile übersprungen/);
  assert.match((await get('?angelegt=1&uebersprungen=2')).text, /1 Konto angelegt, 2 Zeilen übersprungen/);
  const nur = (await get('?angelegt=3&uebersprungen=0')).text;
  assert.match(nur, /3 Konten angelegt\./);
  assert.doesNotMatch(nur, /übersprungen/);
  db.close();
});

test('Konten-Import: mehrere Zuordnungen in einer Anfrage werden alle übernommen', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  upsertPerson(db, { id: '7', vorname: 'Max', nachname: 'Keller', email: 'p7@x.ch', gruppen: [], loggedInNow: true });
  const app = buildTestApp(db);
  const csv = 'Kontonummer;Bezeichnung;Freigeber 1;Stellvertreter 1;Freigeber 2;Stellvertreter 2;Buchungsart\n'
    + '4200;Kinder;Meier;Anna Müller;Eva Brun;Hans Muster;\n'
    + '4300;Senioren;Hans Muster;Anna Müller;Eva Brun;Keller;\n';
  await hochladen(app, csv);
  const res = await zuordnen(app, { schluessel: ['meier', 'keller'], person: ['5', '7'] });
  assert.equal(res.status, 302);
  const bestaet = await bestaetigen(app);
  assert.equal(bestaet.headers.location, '/admin/konten?angelegt=2&uebersprungen=0');
  assert.equal(konto(db, '4200').freigeber1_id, '5');
  assert.equal(konto(db, '4300').stellvertreter2_id, '7');
  db.close();
});

test('Konten-Import: unbekannter Schlüssel in /zuordnen wird ignoriert', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  const res = await zuordnen(app, { schluessel: ['constructor', 'meier'], person: ['6', '5'] });
  assert.equal(res.status, 302);
  const vor = (await vorschau(app)).text;
  assert.match(vor, /<option value="5" selected>Lea Meier<\/option>/);
  assert.doesNotMatch(vor, /<option value="6" selected>Tom Meier/);
  db.close();
});

test('Konten-Import: leere spalte_x= in der Vorschau wird ignoriert', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  await request(app).get('/admin/konten/import/vorschau?spalte_bezeichnung=').set('x-test-person-id', '9');
  const res = await bestaetigen(app);
  assert.equal(res.headers.location, '/admin/konten?angelegt=1&uebersprungen=2');
  assert.equal(konto(db, '4100').bezeichnung, 'Musik');
  db.close();
});

test('Konten-Import: Namensvettern werden mit E-Mail unterschieden (Assistent und Tabelle)', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  upsertPerson(db, { id: '8', vorname: 'Hans', nachname: 'Muster', email: 'zweiter.muster@x.ch', gruppen: [], loggedInNow: true });
  const app = buildTestApp(db);
  await hochladen(app);
  await zuordnen(app, { schluessel: 'hans muster', person: '8' });
  const res = await vorschau(app);
  assert.match(res.text, /Hans Muster \(p1@x\.ch\)/);
  assert.match(res.text, /Hans Muster \(zweiter\.muster@x\.ch\)/);
  const angelegt = res.text.split('Wird angelegt')[1].split('Wird nicht übernommen')[0];
  assert.match(angelegt, /zweiter\.muster@x\.ch/);
  assert.doesNotMatch(res.text, /Anna Müller \(/);
  db.close();
});

test('Konten-Import: Vorschau zählt ab der letzten Aktion (gleitende 15 Minuten)', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  // Zeit über Date.now steuern.
  const echt = Date.now;
  try {
    const t0 = echt();
    Date.now = () => t0 + 10 * 60 * 1000;
    assert.equal((await vorschau(app)).status, 200); // frischt auf
    Date.now = () => t0 + 20 * 60 * 1000; // 20 Min nach Upload, 10 Min nach letzter Aktion
    assert.equal((await zuordnen(app, { schluessel: 'meier', person: '5' })).status, 302);
    Date.now = () => t0 + 30 * 60 * 1000; // 10 Min nach Zuordnen
    const res = await bestaetigen(app);
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /angelegt=2/);
  } finally {
    Date.now = echt;
  }
  db.close();
});

test('Konten-Import: ohne Aktion läuft die Vorschau nach 15 Minuten ab', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  await hochladen(app);
  const echt = Date.now;
  try {
    const t0 = echt();
    Date.now = () => t0 + 16 * 60 * 1000;
    assert.equal((await vorschau(app)).status, 400);
  } finally {
    Date.now = echt;
  }
  db.close();
});

test('Konten-Import: nur als inaktive Person vorhanden', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  upsertPerson(db, { id: '7', vorname: 'Kurt', nachname: 'Alt', email: 'k@x.ch', gruppen: [], loggedInNow: true });
  deactivatePerson(db, '7');
  const app = buildTestApp(db);
  const csv = CSV.replace('4100;Musik;Hans Muster', '4100;Musik;Kurt Alt');
  await hochladen(app, csv);
  const res = await vorschau(app);
  assert.match(res.text, /nur als inaktive Person vorhanden/);
  const zeileKurt = res.text.split('<tr>').find((z) => z.includes('Kurt Alt') && z.includes('name="schluessel"'));
  assert.match(zeileKurt, /nur als inaktive Person vorhanden/);
  assert.doesNotMatch(zeileKurt, /nicht gefunden/);
  db.close();
});

test('Konten-Import: Spaltenbezeichnungen jenseits von Z und Platzhalter für Pflichtfelder', async () => {
  const db = openDatabase(':memory:');
  seed(db);
  const app = buildTestApp(db);
  const kopf = Array.from({ length: 28 }, (_, i) => (i < 7 ? ['Kontonummer', 'Bezeichnung', 'Freigeber 1', 'Stellvertreter 1', 'Freigeber 2', 'Stellvertreter 2', 'Buchungsart'][i] : `X${i}`));
  await hochladen(app, `${kopf.join(';')}\n`);
  const res = await vorschau(app);
  assert.match(res.text, /AA: X26/);
  assert.match(res.text, /AB: X27/);
  const gewaehlt = await request(app).get('/admin/konten/import/vorschau?spalte_kontonummer=-1').set('x-test-person-id', '9');
  assert.match(gewaehlt.text, /<select class="form-select" id="spalte_kontonummer"[^>]*>\s*<option value="-1" selected>— bitte wählen —<\/option>/);
  assert.match(res.text, /<select class="form-select" id="spalte_kontonummer"[^>]*>\s*<option value="-1">— bitte wählen —<\/option>/);
  db.close();
});
