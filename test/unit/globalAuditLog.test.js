import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { createJob, setKontierung } from '../../src/db/jobsRepo.js';
import { createKonto } from '../../src/db/kontenRepo.js';
import { createFreigabe } from '../../src/db/freigabenRepo.js';
import { logJobLoeschung } from '../../src/db/jobLoeschungenRepo.js';
import { createKreditkarte } from '../../src/db/kreditkartenRepo.js';
import { createKkBeleg, logKkBelegEreignis } from '../../src/db/kkBelegeRepo.js';
import { queryGlobalAuditLog } from '../../src/services/globalAuditLog.js';

function seedGrundstock(db) {
  upsertPerson(db, { id: '1', vorname: 'Frei', nachname: 'Geber', email: 'f@example.org', gruppen: [], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Andrea', nachname: 'Admin', email: 'a@example.org', gruppen: [], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '1000', bezeichnung: 'Büromaterial', freigeber1Id: '1', stellvertreter1Id: '1', freigeber2Id: '2', stellvertreter2Id: '2' });
  return { kontoId };
}

test('queryGlobalAuditLog merges freigaben and job_loeschungen, sorted zeitpunkt DESC, with no filter', () => {
  const db = openDatabase(':memory:');
  const { kontoId } = seedGrundstock(db);
  const jobA = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  setKontierung(db, jobA, kontoId);
  createFreigabe(db, { jobId: jobA, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: 'ok', eskaliertVon: null });
  const jobB = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  logJobLoeschung(db, { jobId: jobB, dateiname: 'b.pdf', geloeschtVon: '2', begruendung: 'Duplikat' });

  const { eintraege, gesamtAnzahl } = queryGlobalAuditLog(db);
  assert.equal(gesamtAnzahl, 2);
  assert.equal(eintraege.length, 2);
  assert.equal(eintraege[0].dateiname, 'b.pdf', 'the later job_loeschungen row must come first (DESC)');
  assert.equal(eintraege[0].ereignis, 'Job gelöscht');
  assert.equal(eintraege[0].person, 'Andrea Admin');
  assert.equal(eintraege[0].kommentar, 'Duplikat');
  assert.equal(eintraege[1].dateiname, 'a.pdf');
  assert.equal(eintraege[1].ereignis, 'Freigabe 1 erteilt');
  assert.equal(eintraege[1].kontoBezeichnung, 'Büromaterial');
  db.close();
});

test('queryGlobalAuditLog filters by personId (the acting person on both sources)', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const jobA = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: jobA, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const jobB = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  logJobLoeschung(db, { jobId: jobB, dateiname: 'b.pdf', geloeschtVon: '2', begruendung: 'Duplikat' });

  const { eintraege } = queryGlobalAuditLog(db, { personId: '2' });
  assert.equal(eintraege.length, 1);
  assert.equal(eintraege[0].dateiname, 'b.pdf');
  db.close();
});

test('queryGlobalAuditLog filters by kontoId', () => {
  const db = openDatabase(':memory:');
  const { kontoId } = seedGrundstock(db);
  const jobMitKonto = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'mit-konto.pdf', pdfPfad: '/tmp/x.pdf' });
  setKontierung(db, jobMitKonto, kontoId);
  createFreigabe(db, { jobId: jobMitKonto, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const jobOhneKonto = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'ohne-konto.pdf', pdfPfad: '/tmp/y.pdf' });
  createFreigabe(db, { jobId: jobOhneKonto, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-02T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });

  const { eintraege } = queryGlobalAuditLog(db, { kontoId });
  assert.equal(eintraege.length, 1);
  assert.equal(eintraege[0].dateiname, 'mit-konto.pdf');
  db.close();
});

test('queryGlobalAuditLog filters by von/bis (inclusive) on zeitpunkt', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const job = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: job, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  createFreigabe(db, { jobId: job, personId: '1', rolle: 'freigeber2', zeitpunkt: '2026-08-10T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });

  const nurErste = queryGlobalAuditLog(db, { von: '2026-08-01', bis: '2026-08-05' });
  assert.equal(nurErste.eintraege.length, 1);
  assert.equal(nurErste.eintraege[0].ereignis, 'Freigabe 1 erteilt');

  const beide = queryGlobalAuditLog(db, { von: '2026-08-01', bis: '2026-08-10T23:59:59.999Z' });
  assert.equal(beide.eintraege.length, 2);
  db.close();
});

test('queryGlobalAuditLog filters by ereignisTyp, including the loeschung pseudo-type', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const jobA = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: jobA, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const jobB = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  logJobLoeschung(db, { jobId: jobB, dateiname: 'b.pdf', geloeschtVon: '2', begruendung: 'Duplikat' });

  const nurLoeschung = queryGlobalAuditLog(db, { ereignisTyp: 'loeschung' });
  assert.equal(nurLoeschung.eintraege.length, 1);
  assert.equal(nurLoeschung.eintraege[0].dateiname, 'b.pdf');
  db.close();
});

test('queryGlobalAuditLog filters by suchbegriff across kommentar and dateiname (case-insensitive)', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const jobA = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung-swisscom.pdf', pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: jobA, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const jobB = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  logJobLoeschung(db, { jobId: jobB, dateiname: 'b.pdf', geloeschtVon: '2', begruendung: 'Verdacht auf Duplikat' });

  const perDateiname = queryGlobalAuditLog(db, { suchbegriff: 'SWISSCOM' });
  assert.equal(perDateiname.eintraege.length, 1);
  assert.equal(perDateiname.eintraege[0].dateiname, 'rechnung-swisscom.pdf');

  const perKommentar = queryGlobalAuditLog(db, { suchbegriff: 'duplikat' });
  assert.equal(perKommentar.eintraege.length, 1);
  assert.equal(perKommentar.eintraege[0].dateiname, 'b.pdf');
  db.close();
});

test('queryGlobalAuditLog paginates: proSeite limits results, seite 2 returns the remainder', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const job = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  for (let i = 0; i < 3; i += 1) {
    createFreigabe(db, { jobId: job, personId: '1', rolle: 'freigeber1', zeitpunkt: `2026-08-0${i + 1}T09:00:00.000Z`, ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  }

  const seite1 = queryGlobalAuditLog(db, {}, { seite: 1, proSeite: 2 });
  assert.equal(seite1.eintraege.length, 2);
  assert.equal(seite1.gesamtAnzahl, 3);

  const seite2 = queryGlobalAuditLog(db, {}, { seite: 2, proSeite: 2 });
  assert.equal(seite2.eintraege.length, 1);
  assert.equal(seite2.gesamtAnzahl, 3);
  db.close();
});

test('queryGlobalAuditLog returns an empty result without error when nothing matches', () => {
  const db = openDatabase(':memory:');
  const { eintraege, gesamtAnzahl } = queryGlobalAuditLog(db, { suchbegriff: 'nirgends-vorhanden' });
  assert.deepEqual(eintraege, []);
  assert.equal(gesamtAnzahl, 0);
  db.close();
});

test('queryGlobalAuditLog clamps a negative proSeite instead of returning an unbounded result set', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const job = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  const anzahlSeedRows = 55;
  for (let i = 0; i < anzahlSeedRows; i += 1) {
    createFreigabe(db, {
      jobId: job,
      personId: '1',
      rolle: 'freigeber1',
      zeitpunkt: `2026-08-01T09:${String(i).padStart(2, '0')}:00.000Z`,
      ip: '127.0.0.1',
      interessenskonflikt: false,
      kommentar: null,
      eskaliertVon: null,
    });
  }

  const { eintraege, gesamtAnzahl, proSeite } = queryGlobalAuditLog(db, {}, { proSeite: -1 });
  assert.equal(gesamtAnzahl, anzahlSeedRows, 'all rows were seeded and counted');
  assert.ok(
    eintraege.length < anzahlSeedRows,
    `expected a clamped, bounded page, got all ${eintraege.length} of ${anzahlSeedRows} rows -- SQLite treats a negative LIMIT as "no bound"`
  );
  assert.equal(proSeite, eintraege.length, 'the returned proSeite must reflect the clamped value actually used');
  assert.ok(proSeite >= 1, 'proSeite must clamp to a sane positive value, never stay negative');
  db.close();
});

test('queryGlobalAuditLog exposes quelle distinguishing freigaben from job_loeschungen rows', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const jobA = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: jobA, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const jobB = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  logJobLoeschung(db, { jobId: jobB, dateiname: 'b.pdf', geloeschtVon: '2', begruendung: 'Duplikat' });

  const { eintraege } = queryGlobalAuditLog(db);
  assert.equal(eintraege[0].quelle, 'loeschung');
  assert.equal(eintraege[1].quelle, 'freigabe');
  db.close();
});

test('queryGlobalAuditLog breaks zeitpunkt ties deterministically instead of leaving order unspecified', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const job = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  const gleicherZeitpunkt = '2026-08-01T09:00:00.000Z';
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    ids.push(createFreigabe(db, { jobId: job, personId: '1', rolle: 'freigeber1', zeitpunkt: gleicherZeitpunkt, ip: '127.0.0.1', interessenskonflikt: false, kommentar: `kommentar-${i}`, eskaliertVon: null }));
  }

  const { eintraege } = queryGlobalAuditLog(db);
  const reihenfolge = eintraege.map((e) => e.kommentar);
  assert.deepEqual(reihenfolge, ['kommentar-2', 'kommentar-1', 'kommentar-0'], 'identical zeitpunkt rows must tie-break by insertion order (newest row_id first), not be left unspecified');
  db.close();
});

test('queryGlobalAuditLog escapes LIKE metacharacters in suchbegriff so % and _ match literally', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const jobUnderscore = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a_b.pdf', pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: jobUnderscore, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const jobAnyChar = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'axb.pdf', pdfPfad: '/tmp/b.pdf' });
  createFreigabe(db, { jobId: jobAnyChar, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-02T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });

  const { eintraege } = queryGlobalAuditLog(db, { suchbegriff: 'a_b' });
  assert.equal(eintraege.length, 1, 'literal underscore must not match "axb.pdf" as a LIKE wildcard');
  assert.equal(eintraege[0].dateiname, 'a_b.pdf');
  db.close();
});

test('queryGlobalAuditLog clamps an out-of-range seite to the last valid page instead of returning empty', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const job = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  for (let i = 0; i < 3; i += 1) {
    createFreigabe(db, { jobId: job, personId: '1', rolle: 'freigeber1', zeitpunkt: `2026-08-0${i + 1}T09:00:00.000Z`, ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  }

  const { eintraege, seite } = queryGlobalAuditLog(db, {}, { seite: 5, proSeite: 2 });
  assert.equal(seite, 2, 'seite 5 with only 2 pages of data must clamp down to the last real page');
  assert.equal(eintraege.length, 1, 'the last page holds the one remaining row');
  db.close();
});

test('queryGlobalAuditLog clamps a non-positive/non-integer seite to a valid page number', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const job = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  createFreigabe(db, { jobId: job, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });

  const mitNullSeite = queryGlobalAuditLog(db, {}, { seite: 0 });
  assert.equal(mitNullSeite.seite, 1);
  assert.equal(mitNullSeite.eintraege.length, 1);

  const mitNegativerSeite = queryGlobalAuditLog(db, {}, { seite: -3 });
  assert.equal(mitNegativerSeite.seite, 1);
  db.close();
});

test('queryGlobalAuditLog includes kk_beleg_ereignisse with a readable label', () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'A', nachname: 'B', email: 'a@example.org', gruppen: [] });
  const karte = createKreditkarte(db, { bezeichnung: 'Visa', verantwortlichId: '1', erfassungOffen: true });
  const beleg = createKkBeleg(db, { kreditkarteId: karte, hochgeladenVon: '1', gekauftVon: '1', quelle: 'web', pdfPfad: '/tmp/b.pdf', betrag: '1.00', kaufdatum: '2026-09-01', beschreibung: 'Zugticket', status: 'offen' });
  logKkBelegEreignis(db, { belegId: beleg, personId: '1', aktion: 'kk_beleg_erfasst', kommentar: '1.00 Zugticket' });
  const { eintraege } = queryGlobalAuditLog(db, {});
  assert.equal(eintraege.length, 1);
  assert.equal(eintraege[0].ereignis, 'Kreditkartenbeleg erfasst');
  assert.equal(eintraege[0].quelle, 'kk_beleg');
  assert.match(eintraege[0].dateiname, /Zugticket/);
  const { eintraege: gefiltert } = queryGlobalAuditLog(db, { suchbegriff: 'Zugticket' });
  assert.equal(gefiltert.length, 1);
  db.close();
});

test('queryGlobalAuditLog: Suchbegriff trifft Lieferant, Rechnungsnummer und Belegnummer (#id)', () => {
  const db = openDatabase(':memory:');
  seedGrundstock(db);
  const jobA = createJob(db, { eingangAm: '2026-08-01T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/tmp/a.pdf' });
  db.prepare("UPDATE jobs SET lieferant = 'Elektro Huber AG', rechnungsnummer = 'RE-4711' WHERE id = ?").run(jobA);
  createFreigabe(db, { jobId: jobA, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });
  const jobB = createJob(db, { eingangAm: '2026-08-02T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'b.pdf', pdfPfad: '/tmp/b.pdf' });
  createFreigabe(db, { jobId: jobB, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-02T09:00:00.000Z', ip: '127.0.0.1', interessenskonflikt: false, kommentar: null, eskaliertVon: null });

  assert.deepEqual(queryGlobalAuditLog(db, { suchbegriff: 'huber' }).eintraege.map((e) => e.jobId), [jobA]);
  assert.deepEqual(queryGlobalAuditLog(db, { suchbegriff: 'RE-47' }).eintraege.map((e) => e.jobId), [jobA]);
  assert.deepEqual(queryGlobalAuditLog(db, { suchbegriff: `#${jobB}` }).eintraege.map((e) => e.jobId), [jobB]);
  assert.equal(queryGlobalAuditLog(db, { suchbegriff: 'gibtsnicht' }).gesamtAnzahl, 0);
  db.close();
});
