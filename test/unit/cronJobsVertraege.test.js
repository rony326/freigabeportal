import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, deactivatePerson } from '../../src/db/personenRepo.js';
import { setBerechtigungenForPerson } from '../../src/db/personBerechtigungenRepo.js';
import { listKategorien, createVertrag, getVertrag, kuendige } from '../../src/db/vertraegeRepo.js';
import { listRecentCronLog } from '../../src/db/cronLogRepo.js';
import { runVertragErinnerungenJob } from '../../src/services/cronJobs.js';

const CONFIG = { publicBaseUrl: 'https://portal.example', portalName: 'Freigabeportal', churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' } };
const JETZT = new Date('2026-11-12T07:00:00Z'); // heute = 2026-11-12 in Zürich

function mailer() {
  const sent = [];
  return { sent, async sendMail(mail) { sent.push(mail); } };
}

// Datum heute + n Tage.
function plus(n, basis = '2026-11-12') {
  const d = new Date(`${basis}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function setup() {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const p = (id, email, gruppen = []) => upsertPerson(db, { id, vorname: `V${id}`, nachname: `N${id}`, email, gruppen, loggedInNow: false });
  p('1', 'admin@x.ch', ['20']);
  p('2', 'verwalter@x.ch');
  p('3', 'eigen@x.ch');
  setBerechtigungenForPerson(db, '2', ['vertraege_verwalten']);
  const kat = listKategorien(db, { nurAktive: true })[0].id;
  const vertrag = (extra = {}) => createVertrag(db, {
    anbieter: 'Swisscom', kategorie_id: kat, eigentuemer_person_id: '3', vertragsbeginn: '2026-01-15',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 30, naechster_verlaengerungstermin: plus(100), ...extra,
  });
  return { db, vertrag };
}

const nachTyp = (db, typ) => db.prepare('SELECT empfaenger FROM mail_log WHERE typ = ? ORDER BY empfaenger').all(typ).map((r) => r.empfaenger);

test('40 Tage vor Frist: keine Mail', async () => {
  const { db, vertrag } = setup();
  vertrag({ naechster_verlaengerungstermin: plus(70) }); // Frist = heute + 40
  const r = await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.equal(r.status, 'erfolg');
  assert.equal(r.erinnerungen, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mail_log').get().n, 0);
});

test('30 Tage vor Frist: genau eine Erinnerung an den Eigentümer, auch beim zweiten Lauf', async () => {
  const { db, vertrag } = setup();
  const id = vertrag({ naechster_verlaengerungstermin: plus(60) }); // Frist = heute + 30
  const m = mailer();
  const r = await runVertragErinnerungenJob(db, CONFIG, m, JETZT);
  assert.equal(r.erinnerungen, 1);
  assert.deepEqual(nachTyp(db, 'vertrag-erinnerung'), ['eigen@x.ch']);
  assert.deepEqual(nachTyp(db, 'vertrag-eskalation'), []);
  assert.ok(getVertrag(db, id).erinnerung_gesendet_am);
  const mail = m.sent.find((x) => x.to === 'eigen@x.ch');
  assert.ok(mail.text.includes('Swisscom'));
  assert.ok(mail.text.includes(`https://portal.example/vertraege/${id}`));
  assert.ok(mail.text.includes('12.12.2026'), mail.text);
  await runVertragErinnerungenJob(db, CONFIG, m, JETZT);
  assert.equal(nachTyp(db, 'vertrag-erinnerung').length, 1);
});

test('7 Tage vor Frist: Eskalation an alle Verwaltungsberechtigten (im selben Lauf auch die Erinnerung)', async () => {
  const { db, vertrag } = setup();
  vertrag({ naechster_verlaengerungstermin: plus(37) }); // Frist = heute + 7
  const r = await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.equal(r.eskalationen, 1);
  assert.deepEqual(nachTyp(db, 'vertrag-eskalation'), ['admin@x.ch', 'verwalter@x.ch']);
  assert.deepEqual(nachTyp(db, 'vertrag-erinnerung'), ['eigen@x.ch']);
  const text = db.prepare("SELECT text FROM mail_log WHERE typ = 'vertrag-eskalation' LIMIT 1").get().text;
  assert.ok(text.includes('V3 N3'), text);
  await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.equal(nachTyp(db, 'vertrag-eskalation').length, 2);
});

test('Termin gestern: rückt einen Zyklus vor, Marker leer, Anker = Tag des Vertragsbeginns', async () => {
  const { db, vertrag } = setup();
  const id = vertrag({ vertragsbeginn: '2025-11-11', naechster_verlaengerungstermin: '2026-11-11' });
  db.prepare("UPDATE vertraege SET erinnerung_gesendet_am = 'x', eskalation_gesendet_am = 'y' WHERE id = ?").run(id);
  const r = await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.equal(r.verlaengert, 1);
  const v = getVertrag(db, id);
  assert.equal(v.naechster_verlaengerungstermin, '2027-11-11');
  assert.equal(v.erinnerung_gesendet_am, null);
  assert.equal(v.eskalation_gesendet_am, null);
  assert.ok(db.prepare("SELECT 1 FROM audit_ereignisse WHERE objekt = 'vertraege' AND aktion = 'UPDATE' AND objekt_id = ?").get(String(id)));
});

test('Portal 3 Zyklen aus (monatlich): Termin springt auf den ersten Termin >= heute, Monatsende-Anker', async () => {
  const { db, vertrag } = setup();
  const id = vertrag({ vertragsbeginn: '2026-01-31', verlaengerungsintervall_monate: 1, kuendigungsfrist_tage: 0, naechster_verlaengerungstermin: '2026-08-31' });
  await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.equal(getVertrag(db, id).naechster_verlaengerungstermin, '2026-11-30');
});

test('gekündigt: nie Mails, nach dem Termin ausgelaufen; ausgelaufen bleibt unberührt', async () => {
  const { db, vertrag } = setup();
  const a = vertrag({ naechster_verlaengerungstermin: plus(10) });
  kuendige(db, a, '3', '2026-11-01T00:00:00Z');
  const b = vertrag({ naechster_verlaengerungstermin: plus(-1) });
  kuendige(db, b, '3', '2026-11-01T00:00:00Z');
  const c = vertrag({ naechster_verlaengerungstermin: plus(-5) });
  db.prepare("UPDATE vertraege SET status = 'ausgelaufen' WHERE id = ?").run(c);
  const r = await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.equal(r.ausgelaufen, 1);
  assert.equal(getVertrag(db, a).status, 'gekuendigt');
  assert.equal(getVertrag(db, b).status, 'ausgelaufen');
  assert.equal(getVertrag(db, c).naechster_verlaengerungstermin, plus(-5));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mail_log').get().n, 0);
});

test('Eigentümer deaktiviert: Erinnerung geht an die Verwaltung', async () => {
  const { db, vertrag } = setup();
  const id = vertrag({ naechster_verlaengerungstermin: plus(50) }); // Frist = heute + 20
  deactivatePerson(db, '3');
  await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.deepEqual(nachTyp(db, 'vertrag-erinnerung'), ['admin@x.ch', 'verwalter@x.ch']);
  assert.ok(getVertrag(db, id).erinnerung_gesendet_am);
});

test('Frist länger als Intervall: genau eine Erinnerung und eine Eskalation pro Zyklus', async () => {
  const { db, vertrag } = setup();
  const id = vertrag({ vertragsbeginn: '2026-01-20', verlaengerungsintervall_monate: 1, kuendigungsfrist_tage: 90, naechster_verlaengerungstermin: '2026-11-20' });
  await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  await runVertragErinnerungenJob(db, CONFIG, mailer(), new Date('2026-11-13T07:00:00Z'));
  assert.equal(nachTyp(db, 'vertrag-erinnerung').length, 1);
  assert.equal(nachTyp(db, 'vertrag-eskalation').length, 2);
  // Nächster Zyklus: neue Mails.
  await runVertragErinnerungenJob(db, CONFIG, mailer(), new Date('2026-11-21T07:00:00Z'));
  assert.equal(getVertrag(db, id).naechster_verlaengerungstermin, '2026-12-20');
  assert.equal(nachTyp(db, 'vertrag-erinnerung').length, 2);
  assert.equal(nachTyp(db, 'vertrag-eskalation').length, 4);
});

test('Modul aus: übersprungen', async () => {
  const { db, vertrag } = setup();
  vertrag({ naechster_verlaengerungstermin: plus(10) });
  setConfigValue(db, 'vertrag_erinnerungen_aktiv', '0');
  const r = await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  assert.equal(r.status, 'uebersprungen');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mail_log').get().n, 0);
});

test('zwei parallele Läufe: nur eine Mail pro Typ und Empfänger', async () => {
  const { db, vertrag } = setup();
  vertrag({ naechster_verlaengerungstermin: plus(37) });
  await Promise.all([runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT), runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT)]);
  assert.equal(nachTyp(db, 'vertrag-erinnerung').length, 1);
  assert.equal(nachTyp(db, 'vertrag-eskalation').length, 2);
});

test('cron_log erhält einen Eintrag mit Bilanz', async () => {
  const { db, vertrag } = setup();
  vertrag({ naechster_verlaengerungstermin: plus(60) });
  await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT);
  const log = listRecentCronLog(db, 'vertrag-erinnerungen', 5);
  assert.equal(log.length, 1);
  assert.equal(log[0].status, 'erfolg');
  assert.match(log[0].details, /Erinnerungen: 1/);
});

test('Nextcloud-Ausfall: Erinnerungen gehen trotzdem raus, Status erfolg, details nennen den Ausfall', async () => {
  const { fakeNextcloud } = await import('../helpers/fakeNextcloud.js');
  const { db, vertrag } = setup();
  vertrag({ naechster_verlaengerungstermin: plus(60) });
  const nc = fakeNextcloud();
  nc.ausfall = true;
  // offene Bereinigung, damit Nextcloud überhaupt angefragt wird
  db.prepare(`INSERT INTO vertrag_dokumente (vertrag_id, dateiname, nextcloud_pfad, mime_typ, groesse_bytes, status, erstellt_am)
    VALUES ((SELECT MIN(id) FROM vertraege), 'a.pdf', '1-x/a.pdf', 'application/pdf', 1, 'loeschung_offen', '2026-01-01T00:00:00Z')`).run();
  const r = await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT, { nextcloudClient: nc });
  assert.equal(r.status, 'erfolg');
  assert.equal(nachTyp(db, 'vertrag-erinnerung').length, 1);
  const log = listRecentCronLog(db, 'vertrag-erinnerungen', 1)[0];
  assert.match(log.details, /Dokumente: bereinigt 0, offen 1/);
  assert.match(log.details, /Nextcloud-Fehler: ausfall/);
});

test('Alte ausstehende Dokumentzeile wird im Job bereinigt und gezählt', async () => {
  const { fakeNextcloud } = await import('../helpers/fakeNextcloud.js');
  const { db, vertrag } = setup();
  const id = vertrag();
  const nc = fakeNextcloud();
  nc.dateien.set(`${id}-x/a.pdf`, { buffer: Buffer.from('x'), etag: 'e', fileId: '1' });
  db.prepare(`INSERT INTO vertrag_dokumente (vertrag_id, dateiname, nextcloud_pfad, mime_typ, groesse_bytes, status, erstellt_am)
    VALUES (?, 'a.pdf', ?, 'application/pdf', 1, 'ausstehend', '2026-01-01T00:00:00Z')`).run(id, `${id}-x/a.pdf`);
  await runVertragErinnerungenJob(db, CONFIG, mailer(), JETZT, { nextcloudClient: nc });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertrag_dokumente').get().n, 0);
  assert.equal(nc.dateien.size, 0);
  assert.match(listRecentCronLog(db, 'vertrag-erinnerungen', 1)[0].details, /Dokumente: bereinigt 1, offen 0/);
});
