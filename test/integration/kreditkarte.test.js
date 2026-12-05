import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKonto } from '../../src/db/kontenRepo.js';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, deactivatePerson } from '../../src/db/personenRepo.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { createKreditkarte, setErfasser, setKreditkarteAktiv } from '../../src/db/kreditkartenRepo.js';
import { getKkBelegById, listKkBelegeFuerPerson } from '../../src/db/kkBelegeRepo.js';
import { loadCurrentPerson, requireLogin } from '../../src/middleware/roles.js';
import { loadNavFlags } from '../../src/middleware/nav.js';
import { auditContext } from '../../src/services/auditContext.js';
import { createKreditkarteRouter } from '../../src/routes/kreditkarte.js';
import { buildPdfFixture } from '../helpers/pdfFixture.js';
import { PNG_1X1, buildPngHeaderOnly } from '../helpers/imageFixture.js';
import { mitPdfStoerung } from '../helpers/pdfStoerung.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kk-test-'));
  const config = { churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' }, downloadSigningSecret: 's', jobsDir: dir, publicBaseUrl: 'https://portal.example.org' };
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'modul_kreditkarten_aktiv', '1');
  for (const id of ['1', '2', '3']) upsertPerson(db, { id, vorname: `P${id}`, nachname: 'M', email: `p${id}@example.org`, gruppen: [] });
  const offen = createKreditkarte(db, { bezeichnung: 'Visa Offen', verantwortlichId: '1', erfassungOffen: true });
  const zu = createKreditkarte(db, { bezeichnung: 'Visa Zu', verantwortlichId: '1', erfassungOffen: false });
  setErfasser(db, zu, ['2']);
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../views', import.meta.url).pathname);
  app.use((req, res, next) => { res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null }; next(); });
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => { req.session = { personId: req.headers['x-test-person-id'] }; next(); });
  app.use(loadCurrentPerson(db));
  app.use(auditContext);
  app.use(loadNavFlags(db, config));
  app.use('/kreditkarte', requireLogin(), createKreditkarteRouter({ db, config }));
  return { db, app, dir, offen, zu, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

async function upload(app, personId, felder, datei = { buffer: null, name: 'beleg.pdf', type: 'application/pdf' }) {
  const buffer = datei.buffer ?? (await buildPdfFixture(['Beleg']));
  let req = request(app).post('/kreditkarte/belege').set('x-test-person-id', personId);
  for (const [k, v] of Object.entries(felder)) req = req.field(k, v);
  return req.attach('beleg', buffer, { filename: datei.name, contentType: datei.type });
}

test('GET /kreditkarte lists only cards the person may upload to', async () => {
  const t = setup();
  const res = await request(t.app).get('/kreditkarte').set('x-test-person-id', '3');
  assert.equal(res.status, 200);
  assert.match(res.text, /Visa Offen/);
  assert.doesNotMatch(res.text, /Visa Zu/);
  t.cleanup();
});

test('POST /kreditkarte/belege stores an offen receipt with file and thumbnail, image converted to PDF', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '12,50', kaufdatum: '2026-09-01', beschreibung: 'Zugticket' }, { buffer: PNG_1X1, name: 'foto.png', type: 'image/png' });
  assert.equal(res.status, 302);
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  assert.equal(beleg.status, 'offen');
  assert.equal(beleg.betrag, '12.50');
  assert.equal(beleg.quelle, 'web');
  assert.ok(beleg.pdf_pfad.endsWith('.pdf'));
  assert.ok(existsSync(beleg.pdf_pfad));
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM kk_beleg_ereignisse WHERE aktion = 'kk_beleg_erfasst'").get().n, 1);
  t.cleanup();
});

test('POST /kreditkarte/belege accepts a negative amount (refund)', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '-20.00', kaufdatum: '2026-09-01', beschreibung: 'Rückerstattung' });
  assert.equal(res.status, 302);
  assert.equal(listKkBelegeFuerPerson(t.db, '3')[0].betrag, '-20.00');
  t.cleanup();
});

test('POST /kreditkarte/belege: 403 on a Modus-B card the person is not listed for', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.zu), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'x' });
  assert.equal(res.status, 403);
  assert.equal(listKkBelegeFuerPerson(t.db, '3').length, 0);
  t.cleanup();
});

test('POST /kreditkarte/belege: 400 for a future date, a missing description, and a disguised file', async () => {
  const t = setup();
  const zukunft = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const r1 = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: zukunft, beschreibung: 'x' });
  assert.equal(r1.status, 400);
  const r2 = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: '' });
  assert.equal(r2.status, 400);
  const r3 = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'x' }, { buffer: Buffer.from('not a pdf at all'), name: 'x.pdf', type: 'application/pdf' });
  assert.equal(r3.status, 400);
  assert.equal(listKkBelegeFuerPerson(t.db, '3').length, 0);
  t.cleanup();
});

test('module off: GET / and POST /belege are 403, but viewing an existing receipt still works', async () => {
  const t = setup();
  await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'x' });
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  setConfigValue(t.db, 'modul_kreditkarten_aktiv', '0');
  assert.equal((await request(t.app).get('/kreditkarte').set('x-test-person-id', '3')).status, 403);
  assert.equal((await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'x' })).status, 403);
  const datei = await request(t.app).get(`/kreditkarte/belege/${beleg.id}/datei`).set('x-test-person-id', '3');
  assert.equal(datei.status, 200);
  assert.equal(datei.headers['content-type'], 'application/pdf');
  t.cleanup();
});

test('bearbeiten and verwerfen: allowed for uploader and responsible person, 403 for others, locked afterwards', async () => {
  const t = setup();
  await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'alt' });
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  const fremd = await request(t.app).post(`/kreditkarte/belege/${beleg.id}`).set('x-test-person-id', '2')
    .field('kreditkarteId', String(t.offen)).field('betrag', '2.00').field('kaufdatum', '2026-09-01').field('beschreibung', 'neu');
  assert.equal(fremd.status, 403);
  const ok = await request(t.app).post(`/kreditkarte/belege/${beleg.id}`).set('x-test-person-id', '1')
    .field('kreditkarteId', String(t.offen)).field('betrag', '2.00').field('kaufdatum', '2026-09-01').field('beschreibung', 'neu');
  assert.equal(ok.status, 302);
  assert.equal(getKkBelegById(t.db, beleg.id).beschreibung, 'neu');
  const ohneGrund = await request(t.app).post(`/kreditkarte/belege/${beleg.id}/verwerfen`).set('x-test-person-id', '3').type('form').send({ grund: '' });
  assert.equal(ohneGrund.status, 400);
  const verworfen = await request(t.app).post(`/kreditkarte/belege/${beleg.id}/verwerfen`).set('x-test-person-id', '3').type('form').send({ grund: 'doppelt' });
  assert.equal(verworfen.status, 302);
  assert.equal(getKkBelegById(t.db, beleg.id).status, 'verworfen');
  const danach = await request(t.app).get(`/kreditkarte/belege/${beleg.id}/bearbeiten`).set('x-test-person-id', '3');
  assert.equal(danach.status, 403);
  t.cleanup();
});

test('GET /kreditkarte shows the responsible person all open receipts of their cards', async () => {
  const t = setup();
  await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '9.90', kaufdatum: '2026-09-01', beschreibung: 'Druckerpapier' });
  const res = await request(t.app).get('/kreditkarte').set('x-test-person-id', '1');
  assert.match(res.text, /Offene Belege meiner Karten/);
  assert.match(res.text, /Druckerpapier/);
  t.cleanup();
});

test('POST /kreditkarte/belege and editing: 400 for a description with characters that cannot be stamped', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'Kaffee ☕' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Beschreibung enthält Zeichen, die nicht gestempelt werden können/);
  assert.equal(listKkBelegeFuerPerson(t.db, '3').length, 0);
  await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'Kaffee' });
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  const edit = await request(t.app).post(`/kreditkarte/belege/${beleg.id}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.offen)).field('betrag', '1.00').field('kaufdatum', '2026-09-01').field('beschreibung', 'Kaffee ☕');
  assert.equal(edit.status, 400);
  assert.equal(getKkBelegById(t.db, beleg.id).beschreibung, 'Kaffee');
  t.cleanup();
});

test('editing a receipt whose card was deactivated meanwhile still works, new uploads to that card stay forbidden', async () => {
  const t = setup();
  await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'alt' });
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  setKreditkarteAktiv(t.db, t.offen, false);
  const edit = await request(t.app).post(`/kreditkarte/belege/${beleg.id}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.offen)).field('betrag', '2.00').field('kaufdatum', '2026-09-01').field('beschreibung', 'neu');
  assert.equal(edit.status, 302, edit.text);
  assert.equal(getKkBelegById(t.db, beleg.id).beschreibung, 'neu');
  const neu = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'x' });
  assert.equal(neu.status, 403);
  assert.equal(listKkBelegeFuerPerson(t.db, '3').length, 1);
  t.cleanup();
});

test('upload for someone else: gekauft_von is stored, and the buyer may edit the receipt', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '8.00', kaufdatum: '2026-09-01', beschreibung: 'Taxi', gekauftVon: '2' });
  assert.equal(res.status, 302);
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  assert.equal(beleg.hochgeladen_von, '3');
  assert.equal(beleg.gekauft_von, '2');
  const alsKaeufer = await request(t.app).get(`/kreditkarte/belege/${beleg.id}/bearbeiten`).set('x-test-person-id', '2');
  assert.equal(alsKaeufer.status, 200);
  t.cleanup();
});

test('upload with an unknown gekauftVon person is rejected with 400', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '8.00', kaufdatum: '2026-09-01', beschreibung: 'Taxi', gekauftVon: '999' });
  assert.equal(res.status, 400);
  t.cleanup();
});

test('completing an Entwurf moves it to offen; the Entwurf is not offered on any card list before', async () => {
  const t = setup();
  const pdf = await buildPdfFixture(['Beleg']);
  const { pdfPfad } = await (await import('../../src/services/kkBelegDatei.js')).speichereKkBelegDatei({ jobsDir: t.dir }, pdf, 'application/pdf');
  const { createKkBeleg } = await import('../../src/db/kkBelegeRepo.js');
  const id = createKkBeleg(t.db, { kreditkarteId: null, hochgeladenVon: '3', gekauftVon: '3', quelle: 'mail', pdfPfad, status: 'entwurf' });
  const seite = await request(t.app).get('/kreditkarte').set('x-test-person-id', '3');
  assert.match(seite.text, /Zu ergänzen/);
  const res = await request(t.app).post(`/kreditkarte/belege/${id}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.offen)).field('betrag', '4.20').field('kaufdatum', '2026-09-01').field('beschreibung', 'Kaffee Team');
  assert.equal(res.status, 302);
  const b = getKkBelegById(t.db, id);
  assert.equal(b.status, 'offen');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM kk_beleg_ereignisse WHERE beleg_id = ? AND aktion = 'kk_beleg_ergaenzt'").get(id).n, 1);
  t.cleanup();
});

async function erstelleEntwurf(t, kreditkarteId) {
  const pdf = await buildPdfFixture(['Beleg']);
  const { pdfPfad } = await (await import('../../src/services/kkBelegDatei.js')).speichereKkBelegDatei({ jobsDir: t.dir }, pdf, 'application/pdf');
  const { createKkBeleg } = await import('../../src/db/kkBelegeRepo.js');
  return createKkBeleg(t.db, { kreditkarteId, hochgeladenVon: '3', gekauftVon: '3', quelle: 'mail', pdfPfad, status: 'entwurf' });
}

test('editing a receipt whose buyer became inactive keeps the buyer; switching to another inactive person stays forbidden', async () => {
  const t = setup();
  await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '8.00', kaufdatum: '2026-09-01', beschreibung: 'Taxi', gekauftVon: '2' });
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  deactivatePerson(t.db, '2');
  const seite = await request(t.app).get(`/kreditkarte/belege/${beleg.id}/bearbeiten`).set('x-test-person-id', '3');
  assert.match(seite.text, /<option value="2" selected>P2 M \(inaktiv\)<\/option>/);
  const edit = await request(t.app).post(`/kreditkarte/belege/${beleg.id}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.offen)).field('betrag', '8.00').field('kaufdatum', '2026-09-01').field('beschreibung', 'Taxi Flughafen').field('gekauftVon', '2');
  assert.equal(edit.status, 302, edit.text);
  const nachher = getKkBelegById(t.db, beleg.id);
  assert.equal(nachher.beschreibung, 'Taxi Flughafen');
  assert.equal(nachher.gekauft_von, '2');

  deactivatePerson(t.db, '1');
  const wechsel = await request(t.app).post(`/kreditkarte/belege/${beleg.id}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.offen)).field('betrag', '8.00').field('kaufdatum', '2026-09-01').field('beschreibung', 'Taxi').field('gekauftVon', '1');
  assert.equal(wechsel.status, 400);
  assert.equal(getKkBelegById(t.db, beleg.id).gekauft_von, '2');
  const neu = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '8.00', kaufdatum: '2026-09-01', beschreibung: 'Taxi', gekauftVon: '2' });
  assert.equal(neu.status, 400);
  t.cleanup();
});

test('completing an Entwurf requires upload rights on the chosen card, even if it is the pre-filled one', async () => {
  const t = setup();
  const id = await erstelleEntwurf(t, t.zu); // person 3 is not an Erfasser of the Modus-B card
  const res = await request(t.app).post(`/kreditkarte/belege/${id}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.zu)).field('betrag', '4.20').field('kaufdatum', '2026-09-01').field('beschreibung', 'Kaffee');
  assert.equal(res.status, 400);
  assert.equal(getKkBelegById(t.db, id).status, 'entwurf');

  const id2 = await erstelleEntwurf(t, t.offen);
  setKreditkarteAktiv(t.db, t.offen, false);
  const res2 = await request(t.app).post(`/kreditkarte/belege/${id2}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.offen)).field('betrag', '4.20').field('kaufdatum', '2026-09-01').field('beschreibung', 'Kaffee');
  assert.equal(res2.status, 400);
  assert.equal(getKkBelegById(t.db, id2).status, 'entwurf');
  t.cleanup();
});

test('an Entwurf that cannot be activated is not logged as ergänzt', async () => {
  const t = setup();
  const id = await erstelleEntwurf(t, null);
  // Simuliert, dass die Aktivierung nicht greift (z.B. paralleler Statuswechsel).
  t.db.exec("CREATE TRIGGER kein_aktivieren BEFORE UPDATE OF status ON kk_belege WHEN NEW.status = 'offen' BEGIN SELECT RAISE(IGNORE); END");
  const res = await request(t.app).post(`/kreditkarte/belege/${id}`).set('x-test-person-id', '3')
    .field('kreditkarteId', String(t.offen)).field('betrag', '4.20').field('kaufdatum', '2026-09-01').field('beschreibung', 'Kaffee Team');
  assert.equal(res.status, 302);
  assert.equal(getKkBelegById(t.db, id).status, 'entwurf');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM kk_beleg_ereignisse WHERE beleg_id = ? AND aktion = 'kk_beleg_ergaenzt'").get(id).n, 0);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM kk_beleg_ereignisse WHERE beleg_id = ? AND aktion = 'kk_beleg_geaendert'").get(id).n, 1);
  t.cleanup();
});

test('POST /kreditkarte/belege: the kk_belege audit event carries the logged-in person, not system', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '12,50', kaufdatum: '2026-09-01', beschreibung: 'Zugticket' });
  assert.equal(res.status, 302);
  const [beleg] = listKkBelegeFuerPerson(t.db, '3');
  const event = t.db.prepare("SELECT person_id, person_name FROM audit_ereignisse WHERE objekt = 'kk_belege' AND aktion = 'INSERT' AND objekt_id = ?").get(String(beleg.id));
  assert.equal(event.person_id, '3');
  assert.equal(event.person_name, 'P3 M');
  t.cleanup();
});

// --- Buchungsart: Beleg-Konto passt zum Vorzeichen (positiv = Rechnung, negativ = Rückerstattung = Gutschrift) ---

function kontoMitArt(db, art, nummer) {
  return createKonto(db, { kontonummer: nummer, bezeichnung: `Konto ${art}`, freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '1', buchungsart: art });
}

test('Kreditkarten-Beleg: Betrag positiv verlangt ein Konto für Rechnungen, Rückerstattung ein Konto für Gutschriften', async () => {
  const t = setup();
  const nurGutschrift = kontoMitArt(t.db, 'gutschrift', '5001');
  const nurRechnung = kontoMitArt(t.db, 'rechnung', '5002');
  const basis = { kreditkarteId: String(t.offen), kaufdatum: '2026-09-01', beschreibung: 'Test' };

  const a = await upload(t.app, '3', { ...basis, betrag: '12.50', kontoId: String(nurGutschrift) });
  assert.equal(a.status, 400);
  assert.match(a.text, /kann nicht für Rechnungen verwendet werden/);
  const b = await upload(t.app, '3', { ...basis, betrag: '-12.50', kontoId: String(nurRechnung) });
  assert.equal(b.status, 400);
  assert.match(b.text, /kann nicht für Gutschriften verwendet werden/);
  assert.equal(listKkBelegeFuerPerson(t.db, '3').length, 0);

  assert.equal((await upload(t.app, '3', { ...basis, betrag: '12.50', kontoId: String(nurRechnung) })).status, 302);
  assert.equal((await upload(t.app, '3', { ...basis, betrag: '-12.50', kontoId: String(nurGutschrift) })).status, 302);
  t.cleanup();
});

test('POST /kreditkarte/belege lehnt einen Bildbeleg über 40 Megapixel mit verständlicher Meldung ab (400, kein 500)', async () => {
  const t = setup();
  const res = await upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '12,50', kaufdatum: '2026-09-01', beschreibung: 'Zugticket' }, { buffer: buildPngHeaderOnly(14000, 14000), name: 'gross.png', type: 'image/png' });
  assert.equal(res.status, 400);
  assert.match(res.text, /Das Bild ist zu gross/);
  assert.equal(listKkBelegeFuerPerson(t.db, '3').length, 0);
  t.cleanup();
});

// ---------------------------------------------------------------------------------------------
// B2, Etappe 2: Belegdatei (PDF + Vorschaubild) entsteht im PDF-Worker.

const KK_FELDER = (t) => ({ kreditkarteId: String(t.offen), betrag: '12.50', kaufdatum: '2026-09-01', beschreibung: 'Zugticket' });

test('B2: Zeitlimit beim KK-Beleg-Upload → 503 mit Formular und Hinweis, kein Beleg, keine Datei', async () => {
  const t = setup();
  try {
    const langsam = Buffer.concat([await buildPdfFixture(['Beleg']), Buffer.from('\n%LANGSAM_ERSTELLEN\n')]);
    const res = await mitPdfStoerung('zeitlimit', () => upload(t.app, '3', KK_FELDER(t), { buffer: langsam, name: 'b.pdf', type: 'application/pdf' }));
    assert.equal(res.status, 503);
    assert.equal(res.headers['retry-after'], '60');
    assert.match(res.text, /in einer Minute erneut/);
    assert.match(res.text, /Zugticket/, 'die Eingaben bleiben im Formular');
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM kk_belege').get().n, 0);
    assert.deepEqual(readdirSync(t.dir), []);
  } finally {
    t.cleanup();
  }
});

test('B2: überlastete PDF-Verarbeitung beim KK-Beleg-Upload → 503, kein Beleg, keine Datei', async () => {
  const t = setup();
  try {
    const res = await mitPdfStoerung('ueberlastet', () => upload(t.app, '3', KK_FELDER(t), { buffer: PNG_1X1, name: 'foto.png', type: 'image/png' }));
    assert.equal(res.status, 503);
    assert.match(res.text, /in einer Minute erneut/);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM kk_belege').get().n, 0);
    assert.deepEqual(readdirSync(t.dir), []);
  } finally {
    t.cleanup();
  }
});

test('B2: Zeitlimit beim Ersetzen der Datei eines KK-Belegs → 503, Daten und alte Datei unverändert, keine neue Datei', async () => {
  const t = setup();
  try {
    await upload(t.app, '3', KK_FELDER(t));
    const [vorher] = listKkBelegeFuerPerson(t.db, '3');
    const dateienVorher = readdirSync(t.dir).sort();
    const langsam = Buffer.concat([await buildPdfFixture(['Neu']), Buffer.from('\n%LANGSAM_ERSTELLEN\n')]);
    const res = await mitPdfStoerung('zeitlimit', () => request(t.app).post(`/kreditkarte/belege/${vorher.id}`).set('x-test-person-id', '3')
      .field('kreditkarteId', String(t.offen)).field('betrag', '99.00').field('kaufdatum', '2026-09-02').field('beschreibung', 'Geändert').field('gekauftVon', '3')
      .attach('beleg', langsam, { filename: 'neu.pdf', contentType: 'application/pdf' }));
    assert.equal(res.status, 503);
    assert.match(res.text, /in einer Minute erneut/);
    const nachher = getKkBelegById(t.db, vorher.id);
    assert.equal(nachher.betrag, vorher.betrag, 'keine halbe Änderung: Daten bleiben wie vorher');
    assert.equal(nachher.beschreibung, vorher.beschreibung);
    assert.equal(nachher.pdf_pfad, vorher.pdf_pfad);
    assert.ok(existsSync(vorher.pdf_pfad));
    assert.deepEqual(readdirSync(t.dir).sort(), dateienVorher);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM kk_beleg_ereignisse WHERE aktion = 'kk_beleg_geaendert'").get().n, 0);
  } finally {
    t.cleanup();
  }
});

test('B2: KK-Beleg im Worker-Betrieb – PDF und Vorschaubild werden abgelegt', async () => {
  const t = setup();
  try {
    const res = await upload(t.app, '3', KK_FELDER(t), { buffer: PNG_1X1, name: 'foto.png', type: 'image/png' });
    assert.equal(res.status, 302);
    const [beleg] = listKkBelegeFuerPerson(t.db, '3');
    assert.ok(readFileSync(beleg.pdf_pfad).subarray(0, 4).equals(Buffer.from('%PDF')));
    assert.ok(beleg.thumbnail_pfad && readFileSync(beleg.thumbnail_pfad).subarray(1, 4).equals(Buffer.from('PNG')));
  } finally {
    t.cleanup();
  }
});

test('Niedrig: Kreditkartenbeleg lehnt ein Kaufdatum ab, das es nicht gibt oder das mehr als zwei Jahre zurückliegt, und einen Betrag von 0', async () => {
  const t = setup();
  const senden = (felder) => upload(t.app, '3', { kreditkarteId: String(t.offen), betrag: '12.50', kaufdatum: new Date().toISOString().slice(0, 10), beschreibung: 'Zugticket', ...felder });
  const unmoeglich = await senden({ kaufdatum: '2026-02-31' });
  assert.equal(unmoeglich.status, 400);
  const uralt = await senden({ kaufdatum: '1900-01-01' });
  assert.equal(uralt.status, 400);
  assert.match(uralt.text, /Das Kaufdatum liegt mehr als zwei Jahre zurück/);
  const null0 = await senden({ betrag: '0.00' });
  assert.equal(null0.status, 400);
  assert.match(null0.text, /Der Betrag darf nicht 0 sein/);
  const riesig = await senden({ betrag: '99999999999.99' });
  assert.equal(riesig.status, 400);
  assert.match(riesig.text, /Der Betrag ist zu hoch/);
  assert.equal(listKkBelegeFuerPerson(t.db, '3').length, 0);
  t.cleanup();
});
