import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase } from '../../src/db/index.js';
import { setConfigValue, seedDefaults } from '../../src/db/adminConfigRepo.js';
import { createJob, getJobById, listAbholbereitJobs, markiereJobAlsKkAbrechnung } from '../../src/db/jobsRepo.js';
import { createKreditkarte } from '../../src/db/kreditkartenRepo.js';
import { createKkBeleg, getKkBelegById } from '../../src/db/kkBelegeRepo.js';
import { upsertPerson, deactivatePerson } from '../../src/db/personenRepo.js';
import { listRecentCronLog, startCronLauf } from '../../src/db/cronLogRepo.js';
import { runZeitstempelNachholenJob as retryTimestamp, runDatenbankSicherungJob, runSplitGruppenNachholenJob, runMailDigestJob, runKkBelegErinnerungenJob, runPdfBereinigungJob, runRapportErinnerungenJob } from '../../src/services/cronJobs.js';
import { createBackupKeyring } from '../helpers/backupKeyring.js';
import { logMailAttempt, listMailLog } from '../../src/db/mailLogRepo.js';
import { setupMockTsa, signedTsaResponse } from '../helpers/mockTsa.js';
import { buildPdfFixture } from '../helpers/pdfFixture.js';
import { BACKUP_DATEINAME_PATTERN } from '../../src/services/backup.js';
import { freigabeSnapshotsFuerTest } from '../helpers/freigabeSnapshot.js';

const runZeitstempelNachholenJob = (db, config) => retryTimestamp(db, { tsaTrustRequired: false, ...config });

function createStubMailer() {
  const sent = [];
  return { sent, async sendMail(mail) { sent.push(mail); } };
}
async function seedAbgeschlossenJob(db, dir, { zeitstempelGesetzt = false } = {}) {
  const pdfPfad = join(dir, `job-${Math.random().toString(36).slice(2)}.pdf`);
  writeFileSync(pdfPfad, await buildPdfFixture(['Rechnung Seite 1']));
  const id = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(id);
  if (zeitstempelGesetzt) {
    db.prepare("UPDATE jobs SET zeitstempel_gesetzt_am = '2026-08-01T00:00:00.000Z' WHERE id = ?").run(id);
  }
  return { id, pdfPfad };
}

test('timestamp retry rejects an unrelated TSA response and keeps original bytes and export lock', async (t) => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'tsa-retry-reject-'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const { id, pdfPfad } = await seedAbgeschlossenJob(db, dir);
  db.prepare('UPDATE jobs SET zeitstempel_erforderlich = 1 WHERE id = ?').run(id);
  const original = readFileSync(pdfPfad);
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, readFileSync(new URL('../fixtures/rfc3161-response.der', import.meta.url)));
  const result = await runZeitstempelNachholenJob(db, {});
  assert.equal(result.fehlgeschlagen, 1);
  assert.equal(result.nachgeholt, 0);
  const job = getJobById(db, id);
  assert.equal(job.zeitstempel_gesetzt_am, null);
  assert.equal(job.zeitstempel_datei_hash, null);
  assert.equal(job.pdf_pfad, pdfPfad);
  assert.deepEqual(readFileSync(pdfPfad), original);
  setConfigValue(db, 'zeitstempel_tsa_url', '');
  assert.deepEqual(listAbholbereitJobs(db), []);
});

test('runZeitstempelNachholenJob returns uebersprungen and writes no cron_log entry when no TSA URL is configured', async () => {
  const db = openDatabase(':memory:');
  const result = await runZeitstempelNachholenJob(db);
  assert.equal(result.status, 'uebersprungen');
  assert.equal(listRecentCronLog(db, 'zeitstempel-nachholen', 10).length, 0);
  db.close();
});

test('runZeitstempelNachholenJob sets zeitstempel_gesetzt_am for a pending abgeschlossen job and logs the run', async () => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'nachholen-test-'));
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const { id, pdfPfad } = await seedAbgeschlossenJob(db, dir);

  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, signedTsaResponse, { headers: { 'content-type': 'application/timestamp-reply' } });

  const result = await runZeitstempelNachholenJob(db, {});
  assert.equal(result.status, 'erfolg');
  assert.equal(result.nachgeholt, 1);
  assert.equal(result.fehlgeschlagen, 0);
  assert.equal(result.dateiFehlt, 0);
  const job = getJobById(db, id);
  assert.ok(job.zeitstempel_gesetzt_am);
  assert.notEqual(job.pdf_pfad, pdfPfad, 'the source file must not be overwritten');
  assert.equal(job.zeitstempel_datei_hash, createHash('sha256').update(readFileSync(job.pdf_pfad)).digest('hex'), 'the stored hash must match the final stamped bytes on disk');

  const log = listRecentCronLog(db, 'zeitstempel-nachholen', 1);
  assert.equal(log.length, 1);
  assert.equal(log[0].status, 'erfolg');
  assert.match(log[0].details, /Nachgeholt: 1/);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('runZeitstempelNachholenJob skips a job that already has a timestamp, without contacting the TSA for it', async () => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'nachholen-test-'));
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  await seedAbgeschlossenJob(db, dir, { zeitstempelGesetzt: true });
  const { id: pendingId } = await seedAbgeschlossenJob(db, dir);

  // A single, non-persistent interceptor: if the already-timestamped job were also (wrongly)
  // retried, the second TSA request would find no matching interceptor left and fail, which
  // would surface as fehlgeschlagen > 0 below.
  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, signedTsaResponse, { headers: { 'content-type': 'application/timestamp-reply' } });

  const result = await runZeitstempelNachholenJob(db, {});
  assert.equal(result.nachgeholt, 1);
  assert.equal(result.fehlgeschlagen, 0);
  assert.ok(getJobById(db, pendingId).zeitstempel_gesetzt_am);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('runZeitstempelNachholenJob counts a job whose PDF file no longer exists as dateiFehlt, without erroring', async () => {
  const db = openDatabase(':memory:');
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const id = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'a.pdf', pdfPfad: '/nonexistent/gone.pdf' });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(id);

  const result = await runZeitstempelNachholenJob(db, {});
  assert.equal(result.status, 'erfolg');
  assert.equal(result.nachgeholt, 0);
  assert.equal(result.dateiFehlt, 1);
  assert.equal(getJobById(db, id).zeitstempel_gesetzt_am, null);

  db.close();
});

test('runZeitstempelNachholenJob skips (uebersprungen) when another zeitstempel-nachholen run is already laufend, without touching pending jobs', async () => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'nachholen-test-'));
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const { id } = await seedAbgeschlossenJob(db, dir);

  // No interceptor registered -- if the guard failed to skip and the job proceeded anyway, the
  // TSA call would find nothing to respond and the job would come back fehlgeschlagen instead of
  // untouched, exposing the bug just as clearly as a hang would.
  setupMockTsa('https://tsa.example.org/tsr');
  // Simulate a scheduled run still mid-batch (Task 5's manual trigger would call this same
  // function while that scheduled run's cron_log row is still 'laufend').
  startCronLauf(db, 'zeitstempel-nachholen');

  const result = await runZeitstempelNachholenJob(db, {});
  assert.equal(result.status, 'uebersprungen');
  assert.equal(result.nachgeholt, 0);
  assert.equal(getJobById(db, id).zeitstempel_gesetzt_am, null, 'the pending job must not have been touched while another run is active');

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('runZeitstempelNachholenJob counts a TSA failure as fehlgeschlagen without aborting the whole run', async () => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'nachholen-test-'));
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const { id } = await seedAbgeschlossenJob(db, dir);
  setupMockTsa('https://tsa.example.org/tsr'); // no .intercept() registered -> unreachable

  const result = await runZeitstempelNachholenJob(db, {});
  assert.equal(result.status, 'erfolg', 'a per-job TSA failure must not turn the whole run into a fehler status');
  assert.equal(result.nachgeholt, 0);
  assert.equal(result.fehlgeschlagen, 1);
  assert.equal(getJobById(db, id).zeitstempel_gesetzt_am, null);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('runZeitstempelNachholenJob counts a rejected hash overwrite as fehlgeschlagen — the immutability trigger protects an already-set hash from an anomalous retry', async () => {
  // Should never happen via the normal flow (this job is only picked up because
  // zeitstempel_gesetzt_am IS NULL) — simulates the anomaly the DB-level immutability trigger
  // (schema.sql) exists to guard against: zeitstempel_datei_hash was somehow already set to a
  // different value while zeitstempel_gesetzt_am stayed NULL.
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'nachholen-test-'));
  setConfigValue(db, 'zeitstempel_tsa_url', 'https://tsa.example.org/tsr');
  const { id } = await seedAbgeschlossenJob(db, dir);
  db.prepare('UPDATE jobs SET zeitstempel_datei_hash = ? WHERE id = ?').run('bereits-vorhandener-hash', id);
  const originalPath = getJobById(db, id).pdf_pfad;
  const originalBytes = readFileSync(originalPath);

  const client = setupMockTsa('https://tsa.example.org/tsr');
  client.intercept({ path: '/tsr', method: 'POST' }).reply(200, signedTsaResponse, { headers: { 'content-type': 'application/timestamp-reply' } });

  const result = await runZeitstempelNachholenJob(db, {});
  assert.equal(result.status, 'erfolg', 'a per-job rejected overwrite must not turn the whole run into a fehler status');
  assert.equal(result.nachgeholt, 0);
  assert.equal(result.fehlgeschlagen, 1);
  const job = getJobById(db, id);
  assert.equal(job.zeitstempel_gesetzt_am, null, 'must stay null — the trigger rejected the write before it could be recorded');
  assert.equal(job.zeitstempel_datei_hash, 'bereits-vorhandener-hash', 'the original hash must survive untouched');
  assert.equal(job.pdf_pfad, originalPath);
  assert.deepEqual(readFileSync(originalPath), originalBytes, 'a failed DB commit must not replace the existing PDF');
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('final-')).length, 0);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('runDatenbankSicherungJob writes a backup file, logs to cron_log, and prunes beyond the retention count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cronjobs-backup-test-'));
  const config = {
    backupKeyringFile: createBackupKeyring(dir),
    jobsDir: join(dir, 'jobs'),
    brandingDir: join(dir, 'branding'),
    backupDir: join(dir, 'backups'),
    dbPath: join(dir, 'db.sqlite'),
  };
  const db = openDatabase(config.dbPath);
  setConfigValue(db, 'backup_aufbewahrung_anzahl', '2');

  const erstesErgebnis = runDatenbankSicherungJob(db, config);
  assert.equal(erstesErgebnis.status, 'erfolg');
  assert.match(erstesErgebnis.dateiname, BACKUP_DATEINAME_PATTERN);
  assert.ok(erstesErgebnis.groesseBytes > 0);
  assert.equal(erstesErgebnis.bereinigt, 0);

  runDatenbankSicherungJob(db, config);
  const drittesErgebnis = runDatenbankSicherungJob(db, config);
  assert.equal(drittesErgebnis.bereinigt, 1, 'retention of 2 must prune the oldest of 3 backups');

  const uebrig = readdirSync(config.backupDir).filter((name) => BACKUP_DATEINAME_PATTERN.test(name));
  assert.equal(uebrig.length, 2);
  assert.ok(!uebrig.includes(erstesErgebnis.dateiname), 'the oldest backup must have been pruned');

  const log = listRecentCronLog(db, 'datenbank-sicherung', 10);
  assert.equal(log.length, 3);
  assert.equal(log[0].status, 'erfolg');

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('runDatenbankSicherungJob still reports erfolg for the new backup when pruning an old file fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cronjobs-backup-prune-fail-test-'));
  const config = {
    backupKeyringFile: createBackupKeyring(dir),
    jobsDir: join(dir, 'jobs'),
    brandingDir: join(dir, 'branding'),
    backupDir: join(dir, 'backups'),
    dbPath: join(dir, 'db.sqlite'),
  };
  const db = openDatabase(config.dbPath);
  setConfigValue(db, 'backup_aufbewahrung_anzahl', '1');

  const erstesErgebnis = runDatenbankSicherungJob(db, config);
  assert.equal(erstesErgebnis.status, 'erfolg');

  // Simulate a stubborn old backup that can't be unlinked: a directory (not a file) whose name
  // still matches BACKUP_DATEINAME_PATTERN and sorts before the real backups, so unlinkSync
  // throws EISDIR on it first during pruning.
  mkdirSync(join(config.backupDir, 'backup-2000-01-01T00-00-00-000Z.fpbak'));

  const zweitesErgebnis = runDatenbankSicherungJob(db, config);
  assert.equal(
    zweitesErgebnis.status,
    'erfolg',
    'a pruning failure must not fail the overall run once the new backup is safely written'
  );
  assert.match(zweitesErgebnis.dateiname, BACKUP_DATEINAME_PATTERN);
  assert.ok(zweitesErgebnis.groesseBytes > 0);
  assert.equal(zweitesErgebnis.bereinigt, 0, 'pruning aborted on the first EISDIR failure, before deleting anything');

  const uebrig = readdirSync(config.backupDir);
  assert.ok(uebrig.includes(erstesErgebnis.dateiname), 'the real first backup must still be present since pruning failed before reaching it');

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seedUnvollstaendigeGruppe(db, dir) {
  const { createKonto } = await import('../../src/db/kontenRepo.js');
  const { upsertPerson } = await import('../../src/db/personenRepo.js');
  const { createFreigabe } = await import('../../src/db/freigabenRepo.js');
  upsertPerson(db, { id: '1', vorname: 'Max', nachname: 'Muster', email: 'max@example.org', gruppen: ['10'], loggedInNow: false });
  upsertPerson(db, { id: '2', vorname: 'Erika', nachname: 'Beispiel', email: 'erika@example.org', gruppen: ['10'], loggedInNow: false });
  const kontoId = createKonto(db, {
    kontonummer: '6500',
    bezeichnung: 'Unterhalt',
    freigeber1Id: '1',
    stellvertreter1Id: '2',
    freigeber2Id: '2',
    stellvertreter2Id: '1',
  });

  const parentPfad = join(dir, 'parent.pdf');
  writeFileSync(parentPfad, await buildPdfFixture(['Rechnung']));
  const parentId = createJob(db, { eingangAm: '2026-08-01T00:00:00.000Z', quelle: 'lieferant', absender: null, dateiname: 'r.pdf', pdfPfad: parentPfad });
  const { createSplitJob } = await import('../../src/db/jobsRepo.js');
  const kindPfad = join(dir, 'kind.pdf');
  writeFileSync(kindPfad, await buildPdfFixture(['Rechnung']));
  const kindId = createSplitJob(db, getJobById(db, parentId), { pdfPfad: kindPfad, kontoId, betrag: '10.00', zugewiesenAn: '1' });
  createFreigabe(db, { jobId: kindId, personId: '1', rolle: 'freigeber1', zeitpunkt: '2026-08-01T08:00:00.000Z', ip: '1.2.3.4', interessenskonflikt: 0 });
  createFreigabe(db, { jobId: kindId, personId: '2', rolle: 'freigeber2', zeitpunkt: '2026-08-01T09:00:00.000Z', ip: '5.6.7.8', interessenskonflikt: 0 });
  db.prepare("UPDATE jobs SET status = 'abgeschlossen' WHERE id = ?").run(kindId);
  // listSplitGruppenAusstehend only picks up parents whose own status is 'aufgesplittet' (set by
  // markJobAufgesplittet at aufsplitten-time, routes/kontierung.js) -- createJob's own default of
  // 'unzugewiesen' would otherwise make this seeded group invisible to the job under test.
  db.prepare("UPDATE jobs SET status = 'aufgesplittet' WHERE id = ?").run(parentId);
  return { parentId };
}

test('runSplitGruppenNachholenJob merges a pending complete group and logs the run', async () => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'split-nachholen-test-'));
  const { parentId } = await seedUnvollstaendigeGruppe(db, dir);
  await freigabeSnapshotsFuerTest(db);

  const result = await runSplitGruppenNachholenJob(db, {});
  assert.equal(result.status, 'erfolg');
  assert.equal(result.nachgeholt, 1);
  assert.ok(getJobById(db, parentId).gruppe_pdf_pfad);
  assert.equal(listRecentCronLog(db, 'split-gruppen-nachholen', 10).length, 1);

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('runSplitGruppenNachholenJob schreibt die Fehlermeldung je Gruppe ins Protokoll', async () => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'split-nachholen-fehler-'));
  const { parentId } = await seedUnvollstaendigeGruppe(db, dir);
  await freigabeSnapshotsFuerTest(db);
  rmSync(join(dir, 'parent.pdf'));

  const result = await runSplitGruppenNachholenJob(db, {});
  assert.equal(result.fehlgeschlagen, 1);
  const [lauf] = listRecentCronLog(db, 'split-gruppen-nachholen', 10);
  assert.match(lauf.details, new RegExp(`Fehlgeschlagen: 1, .* · Fehler: #${parentId}: .*ENOENT`));

  rmSync(dir, { recursive: true, force: true });
  db.close();
});

test('runSplitGruppenNachholenJob skips a group that is still incomplete without counting it as fehlgeschlagen', async () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO jobs (eingang_am, quelle, dateiname, pdf_pfad, status) VALUES ('2026-08-01T00:00:00.000Z', 'lieferant', 'r.pdf', '/tmp/x.pdf', 'aufgesplittet')").run();

  const result = await runSplitGruppenNachholenJob(db, {});
  assert.equal(result.status, 'erfolg');
  assert.equal(result.nachgeholt, 0);
  assert.equal(result.fehlgeschlagen, 0);
  assert.equal(result.uebersprungen, 1);
  db.close();
});

test('runMailDigestJob sends one digest mail per recipient, grouping their geplant rows', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = createStubMailer();
  logMailAttempt(db, { typ: 'zuweisung', jobId: null, empfaenger: 'a@example.org', betreff: 'Freigabeportal: Neue Rechnung zur Bearbeitung', text: 'Hallo Erika,...', status: 'geplant' });
  logMailAttempt(db, { typ: 'ablehnung', jobId: null, empfaenger: 'a@example.org', betreff: 'Freigabeportal: Rechnung abgelehnt', text: 'Hallo Erika,...', status: 'geplant' });
  logMailAttempt(db, { typ: 'reminder', jobId: null, empfaenger: 'b@example.org', betreff: 'Freigabeportal: Rechnung wartet im Pool', text: '...', status: 'geplant' });

  const config = { publicBaseUrl: 'http://portal.example.org' };
  const result = await runMailDigestJob(db, config, mailer);

  assert.equal(result.status, 'erfolg');
  assert.equal(mailer.sent.length, 2, 'one digest mail per distinct recipient');
  const anA = mailer.sent.find((m) => m.to === 'a@example.org');
  assert.match(anA.subject, /2 Ereignisse/);
  assert.match(anA.text, /Freigabeportal: Neue Rechnung zur Bearbeitung/);
  assert.match(anA.text, /Freigabeportal: Rechnung abgelehnt/);

  const rows = listMailLog(db);
  assert.ok(rows.every((r) => r.status === 'versendet'), 'all queued rows flip to versendet on success');
  db.close();
});

test('runMailDigestJob keeps a failed recipient\'s rows geplant for a retry with back-off, without affecting other recipients, and reports the run as fehler', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const failingMailer = {
    sent: [],
    async sendMail(mail) {
      if (mail.to === 'fail@example.org') throw new Error('SMTP down');
      this.sent.push(mail);
    },
  };
  logMailAttempt(db, { typ: 'reminder', jobId: null, empfaenger: 'fail@example.org', betreff: 'B', text: 'T', status: 'geplant' });
  logMailAttempt(db, { typ: 'reminder', jobId: null, empfaenger: 'ok@example.org', betreff: 'B', text: 'T', status: 'geplant' });

  const config = { publicBaseUrl: 'http://portal.example.org' };
  const result = await runMailDigestJob(db, config, failingMailer);

  assert.equal(result.status, 'fehler');
  assert.equal(result.wiederholung, 1);
  const rows = listMailLog(db);
  const fehlgeschlagen = rows.find((r) => r.empfaenger === 'fail@example.org');
  assert.equal(fehlgeschlagen.status, 'geplant', 'still queued, not silently dropped from the automatic path');
  assert.equal(fehlgeschlagen.versuche, 1);
  assert.ok(fehlgeschlagen.naechster_versuch_am);
  assert.equal(rows.find((r) => r.empfaenger === 'ok@example.org').status, 'versendet');
  const lauf = db.prepare("SELECT * FROM cron_log WHERE job = 'mail-digest' ORDER BY id DESC").get();
  assert.equal(lauf.status, 'fehler');
  assert.match(lauf.details, /zur Wiederholung eingereiht: 1/);
  db.close();
});

test('runMailDigestJob distinguishes two queued rows of the same typ by job_id in the digest text', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = createStubMailer();
  const jobId1 = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung-1.pdf', pdfPfad: '/tmp/1.pdf' });
  const jobId2 = createJob(db, { eingangAm: '2026-08-15T08:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rechnung-2.pdf', pdfPfad: '/tmp/2.pdf' });
  logMailAttempt(db, { typ: 'zuweisung', jobId: jobId1, empfaenger: 'a@example.org', betreff: 'Freigabeportal: Neue Rechnung zur Bearbeitung', text: 'Hallo,...', status: 'geplant' });
  logMailAttempt(db, { typ: 'zuweisung', jobId: jobId2, empfaenger: 'a@example.org', betreff: 'Freigabeportal: Neue Rechnung zur Bearbeitung', text: 'Hallo,...', status: 'geplant' });

  const config = { publicBaseUrl: 'http://portal.example.org' };
  const result = await runMailDigestJob(db, config, mailer);

  assert.equal(result.status, 'erfolg');
  assert.equal(mailer.sent.length, 1);
  const mail = mailer.sent[0];
  assert.match(mail.text, new RegExp(`Job #${jobId1}\\b`));
  assert.match(mail.text, new RegExp(`Job #${jobId2}\\b`));

  const zeilen = mail.text.split('\n').filter((zeile) => zeile.startsWith('- '));
  assert.equal(zeilen.length, 2);
  assert.notEqual(zeilen[0], zeilen[1], 'two different invoices of the same typ must not render as identical digest lines');
  db.close();
});

test('runMailDigestJob marks every currently-geplant row (across all recipients) as fehlgeschlagen when the digest template itself is broken, instead of leaving them stuck at geplant', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  // Simulate a missing admin_config key (e.g. a corrupted/partial config) for the digest
  // template's text -- getVorlage(db, 'digest') then comes back with text: null instead of
  // throwing outright, which is exactly the "missing key" gap this fix guards against.
  db.prepare("DELETE FROM admin_config WHERE key = 'mail_vorlage_digest_text'").run();
  const mailer = createStubMailer();
  logMailAttempt(db, { typ: 'zuweisung', jobId: null, empfaenger: 'a@example.org', betreff: 'B', text: 'T', status: 'geplant' });
  logMailAttempt(db, { typ: 'reminder', jobId: null, empfaenger: 'b@example.org', betreff: 'B', text: 'T', status: 'geplant' });

  const config = { publicBaseUrl: 'http://portal.example.org' };
  const result = await runMailDigestJob(db, config, mailer);

  assert.equal(result.status, 'fehler');
  assert.equal(mailer.sent.length, 0, 'no digest mail must be sent when the template is broken');

  const rows = listMailLog(db);
  assert.ok(rows.every((r) => r.status === 'fehlgeschlagen'), 'every previously-geplant row across every recipient must flip to fehlgeschlagen, not stay geplant');
  assert.ok(rows.every((r) => r.fehler_details), 'each row must carry a visible error explanation');

  const log = listRecentCronLog(db, 'mail-digest', 1);
  assert.equal(log[0].status, 'fehler');
  db.close();
});

test('runMailDigestJob is a no-op returning erfolg when no rows are geplant', async () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  const mailer = createStubMailer();
  const result = await runMailDigestJob(db, { publicBaseUrl: 'http://portal.example.org' }, mailer);
  assert.equal(result.status, 'erfolg');
  assert.equal(result.empfaenger, 0);
  assert.equal(mailer.sent.length, 0);
  db.close();
});

function kkSetup() {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'modul_kreditkarten_aktiv', '1');
  upsertPerson(db, { id: '1', vorname: 'Ver', nachname: 'Antwortlich', email: 'v@example.org', gruppen: [] });
  upsertPerson(db, { id: '2', vorname: 'Hoch', nachname: 'Lader', email: 'h@example.org', gruppen: [] });
  const karte = createKreditkarte(db, { bezeichnung: 'Visa', verantwortlichId: '1', erfassungOffen: true });
  const sent = [];
  return { db, karte, sent, mailer: { async sendMail(m) { sent.push(m); } } };
}
const vorTagen = (n) => new Date(Date.now() - n * 86400000).toISOString();

test('runKkBelegErinnerungenJob mails uploader and responsible person once per interval, one mail per recipient', async () => {
  const t = kkSetup();
  const alt1 = createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: '/tmp/a.pdf', betrag: '1.00', kaufdatum: vorTagen(50).slice(0, 10), beschreibung: 'Alt 1', status: 'offen' });
  createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: '/tmp/b.pdf', betrag: '2.00', kaufdatum: vorTagen(60).slice(0, 10), beschreibung: 'Alt 2', status: 'offen' });
  createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: '/tmp/c.pdf', betrag: '3.00', kaufdatum: vorTagen(5).slice(0, 10), beschreibung: 'Neu', status: 'offen' });
  const ergebnis = await runKkBelegErinnerungenJob(t.db, { publicBaseUrl: 'https://p.example.org' }, t.mailer);
  assert.equal(ergebnis.status, 'erfolg');
  assert.equal(ergebnis.belege, 2);
  assert.deepEqual(t.sent.map((m) => m.to).sort(), ['h@example.org', 'v@example.org']);
  assert.match(t.sent[0].text, /Alt 1/);
  assert.doesNotMatch(t.sent[0].text, /Neu/);
  assert.ok(getKkBelegById(t.db, alt1).letzte_erinnerung_am);
  t.sent.length = 0;
  await runKkBelegErinnerungenJob(t.db, { publicBaseUrl: 'https://p.example.org' }, t.mailer);
  assert.equal(t.sent.length, 0, 'no second reminder within the interval');
});

test('runKkBelegErinnerungenJob reminds the assignee of a marked statement that has not been reconciled', async () => {
  const t = kkSetup();
  const jobId = createJob(t.db, { eingangAm: vorTagen(50), quelle: 'scanner', absender: null, dateiname: 'abrechnung.pdf', pdfPfad: '/tmp/x.pdf' });
  markiereJobAlsKkAbrechnung(t.db, jobId, { kreditkarteId: t.karte, verantwortlichId: '1', ausStatus: 'unzugewiesen' });
  t.db.prepare('UPDATE jobs SET kk_markiert_am = ? WHERE id = ?').run(vorTagen(50), jobId);
  const ergebnis = await runKkBelegErinnerungenJob(t.db, { publicBaseUrl: 'https://p.example.org' }, t.mailer);
  assert.equal(ergebnis.abrechnungen, 1);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].to, 'v@example.org');
  assert.match(t.sent[0].text, /abrechnung\.pdf/);
});

test('runKkBelegErinnerungenJob is skipped when the module or the job is off', async () => {
  const t = kkSetup();
  setConfigValue(t.db, 'kk_beleg_erinnerungen_aktiv', '0');
  assert.equal((await runKkBelegErinnerungenJob(t.db, {}, t.mailer)).status, 'uebersprungen');
  setConfigValue(t.db, 'kk_beleg_erinnerungen_aktiv', '1');
  setConfigValue(t.db, 'modul_kreditkarten_aktiv', '0');
  assert.equal((await runKkBelegErinnerungenJob(t.db, {}, t.mailer)).status, 'uebersprungen');
});

test('runPdfBereinigungJob deletes files of receipts discarded longer than the retention period, keeps the row, is idempotent', async () => {
  const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'kk-frist-'));
  const t = kkSetup();
  const datei = (name) => { const p = join(dir, name); writeFileSync(p, 'x'); return p; };
  const alt = createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: datei('alt.pdf'), thumbnailPfad: datei('alt.png'), betrag: '1.00', kaufdatum: '2026-01-01', beschreibung: 'alt', status: 'verworfen' });
  t.db.prepare('UPDATE kk_belege SET verworfen_am = ?, verworfen_grund = ? WHERE id = ?').run(vorTagen(100), 'doppelt', alt);
  const jung = createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: datei('jung.pdf'), betrag: '1.00', kaufdatum: '2026-01-01', beschreibung: 'jung', status: 'verworfen' });
  t.db.prepare('UPDATE kk_belege SET verworfen_am = ? WHERE id = ?').run(vorTagen(10), jung);
  const zugeordnet = createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: datei('zu.pdf'), betrag: '1.00', kaufdatum: '2026-01-01', beschreibung: 'zu', status: 'zugeordnet' });
  const weg = createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: join(dir, 'gibtsnicht.pdf'), betrag: '1.00', kaufdatum: '2026-01-01', beschreibung: 'weg', status: 'verworfen' });
  t.db.prepare('UPDATE kk_belege SET verworfen_am = ? WHERE id = ?').run(vorTagen(100), weg);

  const r1 = runPdfBereinigungJob(t.db, { jobsDir: dir });
  assert.equal(r1.kkBelegeGeloescht, 2);
  const a = getKkBelegById(t.db, alt);
  assert.equal(a.pdf_pfad, null);
  assert.equal(a.thumbnail_pfad, null);
  assert.ok(a.datei_geloescht_am);
  assert.equal(a.verworfen_grund, 'doppelt');
  assert.equal(existsSync(join(dir, 'alt.pdf')), false);
  assert.ok(getKkBelegById(t.db, jung).pdf_pfad);
  assert.ok(getKkBelegById(t.db, zugeordnet).pdf_pfad);
  assert.ok(getKkBelegById(t.db, weg).datei_geloescht_am);
  assert.equal(runPdfBereinigungJob(t.db, { jobsDir: dir }).kkBelegeGeloescht, 0);
  rmSync(dir, { recursive: true, force: true });
});

const setzeOderEntferne = (db, key, wert) => (wert === null ? db.prepare('DELETE FROM admin_config WHERE key = ?').run(key) : setConfigValue(db, key, wert));

for (const wert of ['-5', 'abc', '2.5', '0', null]) {
  test(`runPdfBereinigungJob falls back to 90 days for kk_beleg_verworfen_loeschen_tage = ${wert}`, async () => {
    const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'kk-frist-'));
    const t = kkSetup();
    setzeOderEntferne(t.db, 'kk_beleg_verworfen_loeschen_tage', wert);
    const pfad = join(dir, 'jung.pdf');
    writeFileSync(pfad, 'x');
    const jung = createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: pfad, betrag: '1.00', kaufdatum: '2026-01-01', beschreibung: 'jung', status: 'verworfen' });
    t.db.prepare('UPDATE kk_belege SET verworfen_am = ? WHERE id = ?').run(vorTagen(10), jung);
    assert.equal(runPdfBereinigungJob(t.db, { jobsDir: dir }).kkBelegeGeloescht, 0);
    assert.ok(getKkBelegById(t.db, jung).pdf_pfad);
    assert.equal(existsSync(pfad), true);
    rmSync(dir, { recursive: true, force: true });
  });

  test(`runKkBelegErinnerungenJob falls back to 45 days for kk_beleg_erinnerung_tage = ${wert}`, async () => {
    const t = kkSetup();
    setzeOderEntferne(t.db, 'kk_beleg_erinnerung_tage', wert);
    createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: '/tmp/a.pdf', betrag: '1.00', kaufdatum: vorTagen(50).slice(0, 10), beschreibung: 'Alt', status: 'offen' });
    createKkBeleg(t.db, { kreditkarteId: t.karte, hochgeladenVon: '2', gekauftVon: '2', quelle: 'web', pdfPfad: '/tmp/b.pdf', betrag: '2.00', kaufdatum: vorTagen(10).slice(0, 10), beschreibung: 'Neu', status: 'offen' });
    const ergebnis = await runKkBelegErinnerungenJob(t.db, { publicBaseUrl: 'https://p.example.org' }, t.mailer);
    assert.equal(ergebnis.belege, 1);
    assert.doesNotMatch(t.sent[0].text, /Neu/);
  });
}

// --- rapport-erinnerungen ---------------------------------------------------------------------
const RAPPORT_CONFIG = { publicBaseUrl: 'https://portal.example.org', churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20' }, tsaTrustRequired: false };

async function seedRapport({ dir = null, empfaenger = ['2', '3'], zugeteiltVorStunden = 80 } = {}) {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  setConfigValue(db, 'zeitstempel_tsa_url', '');
  for (const id of ['1', '2', '3']) upsertPerson(db, { id, vorname: `P${id}`, nachname: 'M', email: `p${id}@example.org`, gruppen: [], loggedInNow: false });
  upsertPerson(db, { id: '9', vorname: 'Super', nachname: 'Admin', email: 'admin@example.org', gruppen: ['20'], loggedInNow: false });
  let pdfPfad = '/x.pdf';
  if (dir) {
    pdfPfad = join(dir, 'rapport.pdf');
    writeFileSync(pdfPfad, await buildPdfFixture(['Rapport Seite 1']));
  }
  const jobId = createJob(db, { eingangAm: '2026-11-01T00:00:00.000Z', quelle: 'scanner', absender: null, dateiname: 'rapport.pdf', pdfPfad });
  db.prepare("UPDATE jobs SET status='zugewiesen', zugewiesen_an='1', betrag=10, zahlungsziel='2026-12-01', rechnungsnummer='R1' WHERE id=?").run(jobId);
  const { markiereAlsRapport } = await import('../../src/db/rapporteRepo.js');
  const zeit = new Date(Date.now() - zugeteiltVorStunden * 3600 * 1000).toISOString();
  markiereAlsRapport(db, jobId, { markiertVon: '1', empfaengerIds: empfaenger, bemerkung: 'b', zeitpunkt: zeit });
  return { db, jobId };
}
const mailsVom = (db, typ) => listMailLog(db).filter((m) => m.typ === typ);

test('rapport-erinnerungen: Reminder nach 72h genau einmal pro offener Kenntnisnahme', async () => {
  const { db } = await seedRapport({ zugeteiltVorStunden: 80 });
  const mailer = createStubMailer();
  const erster = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, mailer);
  assert.equal(erster.status, 'erfolg');
  assert.equal(erster.reminder, 2);
  assert.deepEqual(mailsVom(db, 'rapport-reminder').map((m) => m.empfaenger).sort(), ['p2@example.org', 'p3@example.org']);
  const zweiter = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, mailer);
  assert.equal(zweiter.reminder, 0);
  assert.equal(mailsVom(db, 'rapport-reminder').length, 2);
  db.close();
});

test('rapport-erinnerungen: zu junge Kenntnisnahmen werden nicht erinnert', async () => {
  const { db } = await seedRapport({ zugeteiltVorStunden: 10 });
  const r = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, createStubMailer());
  assert.equal(r.reminder, 0);
  assert.equal(r.eskalation, 0);
  db.close();
});

test('rapport-erinnerungen: bestätigte Personen bekommen keinen Reminder', async () => {
  const { db, jobId } = await seedRapport({ zugeteiltVorStunden: 80 });
  const { bestaetigeKenntnisnahme } = await import('../../src/db/rapporteRepo.js');
  bestaetigeKenntnisnahme(db, jobId, '2', new Date().toISOString());
  const r = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, createStubMailer());
  assert.equal(r.reminder, 1);
  assert.deepEqual(mailsVom(db, 'rapport-reminder').map((m) => m.empfaenger), ['p3@example.org']);
  db.close();
});

test('rapport-erinnerungen: Eskalation nach 168h einmal pro Rapport mit offenen Namen im Text', async () => {
  const { db, jobId } = await seedRapport({ zugeteiltVorStunden: 200 });
  db.prepare("INSERT OR REPLACE INTO admin_config (key, value) VALUES ('mail_links_aktiv', '1')").run(); // prüft die Ziele der Mail-Links (Verweise statt Links: test/unit/mailVerweis.test.js)
  const mailer = createStubMailer();
  const r = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, mailer);
  assert.equal(r.eskalation, 1);
  const eskalationen = mailer.sent.filter((m) => /Kenntnisnahme seit langem/.test(m.subject));
  assert.deepEqual(eskalationen.map((m) => m.to), ['admin@example.org']);
  assert.match(eskalationen[0].text, /P2 M, P3 M/);
  assert.match(eskalationen[0].text, /https:\/\/portal\.example\.org\/admin\/vorgaenge\?typ=rapport/);
  assert.ok(getJobById(db, jobId).rapport_eskaliert_am);
  const zweiter = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, mailer);
  assert.equal(zweiter.eskalation, 0);
  assert.equal(mailsVom(db, 'rapport-eskalation').length, 1);
  db.close();
});

test('rapport-erinnerungen: deaktivierter Empfänger → keine Erinnerung, sofortige Eskalation', async () => {
  const { db } = await seedRapport({ zugeteiltVorStunden: 1 });
  deactivatePerson(db, '2');
  const r = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, createStubMailer());
  assert.equal(r.reminder, 0);
  assert.equal(r.eskalation, 1);
  assert.equal(mailsVom(db, 'rapport-reminder').length, 0);
  assert.equal(mailsVom(db, 'rapport-eskalation').length, 1);
  db.close();
});

test('rapport-erinnerungen: nach Ersetzen wird erneut eskalierbar (rapport_eskaliert_am NULL)', async () => {
  const { db, jobId } = await seedRapport({ zugeteiltVorStunden: 200 });
  const { listOffeneKenntnisnahmen, ersetzeEmpfaenger } = await import('../../src/db/rapporteRepo.js');
  await runRapportErinnerungenJob(db, RAPPORT_CONFIG, createStubMailer());
  assert.ok(getJobById(db, jobId).rapport_eskaliert_am);
  const offen = listOffeneKenntnisnahmen(db, jobId)[0];
  ersetzeEmpfaenger(db, offen.id, { neuePersonId: '1', von: '9', begruendung: 'Ersatz wegen Abwesenheit', zeitpunkt: new Date().toISOString() });
  assert.equal(getJobById(db, jobId).rapport_eskaliert_am, null);
  db.prepare('UPDATE kenntnisnahmen SET zugeteilt_am = ? WHERE person_id = ?').run(new Date(Date.now() - 200 * 3600 * 1000).toISOString(), '1');
  const r = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, createStubMailer());
  assert.equal(r.eskalation, 1);
  assert.equal(mailsVom(db, 'rapport-eskalation').length, 2);
  db.close();
});

test('rapport-erinnerungen: Rapport mit 0 offen in kenntnisnahme wird nachgeholt abgeschlossen', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rapport-nachholen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, jobId } = await seedRapport({ dir, empfaenger: ['2', '3'] });
  const { bestaetigeKenntnisnahme, entferneEmpfaenger, listOffeneKenntnisnahmen } = await import('../../src/db/rapporteRepo.js');
  bestaetigeKenntnisnahme(db, jobId, '2', new Date().toISOString());
  entferneEmpfaenger(db, listOffeneKenntnisnahmen(db, jobId)[0].id, { von: '9', begruendung: 'nicht mehr nötig hier', zeitpunkt: new Date().toISOString() });
  assert.equal(getJobById(db, jobId).status, 'kenntnisnahme');
  const r = await runRapportErinnerungenJob(db, { ...RAPPORT_CONFIG, jobsDir: dir }, createStubMailer());
  assert.equal(r.nachgeholt, 1);
  assert.equal(getJobById(db, jobId).status, 'abgeschlossen');
  db.close();
});

test('rapport-erinnerungen: nicht abschliessbarer Rapport wird als Fehler mit Job-ID gemeldet', async () => {
  // pdf_pfad zeigt auf eine nicht vorhandene Datei: das Nachholen scheitert.
  const { db, jobId } = await seedRapport({ empfaenger: ['2', '3'] });
  const { bestaetigeKenntnisnahme, entferneEmpfaenger, listOffeneKenntnisnahmen } = await import('../../src/db/rapporteRepo.js');
  bestaetigeKenntnisnahme(db, jobId, '2', new Date().toISOString());
  entferneEmpfaenger(db, listOffeneKenntnisnahmen(db, jobId)[0].id, { von: '9', begruendung: 'nicht mehr nötig hier', zeitpunkt: new Date().toISOString() });
  const origError = console.error;
  console.error = () => {};
  let r;
  try {
    r = await runRapportErinnerungenJob(db, RAPPORT_CONFIG, createStubMailer());
  } finally {
    console.error = origError;
  }
  assert.equal(r.status, 'fehler');
  assert.equal(r.nachgeholt, 0);
  assert.deepEqual(r.fehlgeschlagen, [jobId]);
  const log = listRecentCronLog(db, 'rapport-erinnerungen', 1)[0];
  assert.equal(log.status, 'fehler');
  assert.match(log.details, new RegExp(`Abschluss fehlgeschlagen.*${jobId}`));
  assert.equal(getJobById(db, jobId).status, 'kenntnisnahme');
  db.close();
});
