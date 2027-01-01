import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { openDatabase } from '../../../src/db/index.js';
import { upsertPerson } from '../../../src/db/personenRepo.js';
import { createKonto } from '../../../src/db/kontenRepo.js';
import { createJob } from '../../../src/db/jobsRepo.js';
import { seedDefaults } from '../../../src/db/adminConfigRepo.js';
import { loadCurrentPerson } from '../../../src/middleware/roles.js';
import { loadNavFlags } from '../../../src/middleware/nav.js';
import { requirePermission } from '../../../src/middleware/permissions.js';
import { createExportUebersichtRouter } from '../../../src/routes/admin/exportUebersicht.js';
import { listOffeneUebergaben, sucheBelege, exportVerlauf } from '../../../src/services/exportUebersicht.js';
import { setzeFreigabeSnapshot } from '../../helpers/freigabeSnapshot.js';

const CONFIG = {
  churchtools: { groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30' },
  publicBaseUrl: 'https://portal.example.org',
  downloadSigningSecret: 'test-secret',
};

function buildApp(db) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', new URL('../../../views', import.meta.url).pathname);
  app.use((req, res, next) => {
    res.locals.branding = { primaryColor: '#000', secondaryColor: '#fff', hasLogo: false, themeAttr: null };
    next();
  });
  app.use((req, res, next) => {
    req.session = { personId: req.headers['x-test-person-id'] };
    next();
  });
  app.use(loadCurrentPerson(db));
  app.use(loadNavFlags(db, CONFIG));
  app.use('/admin/export', requirePermission(db, CONFIG, 'vorgaenge_einsehen'), createExportUebersichtRouter({ db, config: CONFIG }));
  return app;
}

const ALT = '2026-10-01T08:00:00.000Z';

// Belege in jedem Exportzustand:
//   gesperrt  – abgeschlossen ohne Freigabe-Snapshot (Altfall)
//   abgerufen – abgeschlossen mit Snapshot, von n8n abgerufen, aber nicht bestätigt
//   neu       – abgeschlossen mit Snapshot, nie abgerufen
//   archiv    – abgeholt, Exportnachweis ohne Archiv- und Bexio-Quittung
//   fertig    – archiviert, Archiv- und Bexio-Quittung vorhanden
//   laufend   – in Kontierung
function seed(db) {
  seedDefaults(db);
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  upsertPerson(db, { id: '77', vorname: 'Nur', nachname: 'Buchhaltung', email: 'b@example.org', gruppen: ['10'], loggedInNow: true });
  for (const id of ['1', '2', '3', '4']) upsertPerson(db, { id, vorname: `P${id}`, nachname: 'M', email: `p${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  const kontoId = createKonto(db, { kontonummer: '3000', bezeichnung: 'Unterhalt', freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4' });
  const neu = (name, lieferant, status, extra = '') => {
    const id = createJob(db, { eingangAm: ALT, quelle: 'scanner', absender: null, dateiname: `${name}.pdf`, pdfPfad: `/tmp/${name}.pdf` });
    db.prepare(`UPDATE jobs SET status = ?, konto_id = ?, lieferant = ?, betrag = '120.50', rechnungsnummer = ?, abgeschlossen_am = ?${extra} WHERE id = ?`)
      .run(status, kontoId, lieferant, `RE-${name}`, ALT, id);
    return id;
  };
  const ids = {
    gesperrt: neu('gesperrt', 'Gesperrt GmbH', 'abgeschlossen'),
    abgerufen: neu('abgerufen', 'Abgerufen AG', 'abgeschlossen', `, fetched_by_n8n_at = '${ALT}'`),
    neu: neu('neu', 'Neu AG', 'abgeschlossen'),
    archiv: neu('archiv', 'Archiv AG', 'abgeholt'),
    fertig: neu('fertig', 'Fertig AG', 'archiviert'),
    laufend: neu('laufend', 'Laufend AG', 'zugewiesen'),
  };
  setzeFreigabeSnapshot(db, ids.abgerufen);
  setzeFreigabeSnapshot(db, ids.neu);
  db.prepare("INSERT INTO export_nachweise (id, job_id, sha256, manifest, erstellt_am) VALUES ('e-archiv', ?, 's', '{}', ?)").run(ids.archiv, ALT);
  db.prepare("INSERT INTO export_nachweise (id, job_id, sha256, manifest, erstellt_am) VALUES ('e-fertig', ?, 's', '{}', ?)").run(ids.fertig, ALT);
  db.prepare("INSERT INTO archiv_quittungen (export_id, dokument_id, task_id, sha256, bestaetigt_am) VALUES ('e-fertig', 'paperless-17', 't', 's', ?)").run(ALT);
  db.prepare(`INSERT INTO bexio_versand (job_id, export_id, empfaenger, message_id, smtp_antwort, gesendet_am, gemeldet_am)
    VALUES (?, 'e-fertig', 'eingang@bexio.example', '<m1@x>', '250 OK', ?, ?)`).run(ids.fertig, ALT, ALT);
  return ids;
}

test('listOffeneUebergaben: ordnet jeden Beleg seiner Stufe zu und nennt den Grund', () => {
  const db = openDatabase(':memory:');
  const ids = seed(db);
  const { eintraege, zaehler } = listOffeneUebergaben(db, { jetzt: Date.parse('2026-12-01T00:00:00.000Z') });
  const nach = Object.fromEntries(eintraege.map((e) => [e.id, e]));
  assert.deepEqual(zaehler, { gruppe: 0, abholung: 3, archiv: 1, bexio: 1 });
  assert.equal(nach[ids.gesperrt].grund.art, 'gesperrt');
  assert.equal(nach[ids.abgerufen].grund.art, 'abgerufen');
  assert.equal(nach[ids.neu].grund.art, 'nie_abgerufen');
  assert.equal(nach[ids.neu].ampel, 'fehler', 'zwei Monate nicht abgeholt ist rot');
  assert.deepEqual(nach[ids.archiv].stufen, ['archiv', 'bexio']);
  assert.equal(nach[ids.fertig], undefined, 'quittierter Beleg ist nicht offen');
  assert.equal(nach[ids.laufend], undefined, 'laufender Vorgang gehört nicht in die Export-Übersicht');
  assert.deepEqual(listOffeneUebergaben(db, { stufe: 'archiv' }).eintraege.map((e) => e.id), [ids.archiv]);
  db.close();
});

test('listOffeneUebergaben: fehlender Zeitstempel geht vor allen anderen Gründen', () => {
  const db = openDatabase(':memory:');
  const ids = seed(db);
  db.prepare("UPDATE admin_config SET value = 'https://tsa.example' WHERE key = 'zeitstempel_tsa_url'").run();
  db.prepare("INSERT OR IGNORE INTO admin_config (key, value) VALUES ('zeitstempel_tsa_url', 'https://tsa.example')").run();
  const e = listOffeneUebergaben(db).eintraege.find((x) => x.id === ids.neu);
  assert.equal(e.grund.art, 'zeitstempel');
  db.close();
});

test('sucheBelege: findet Belege in jedem Status über Nummer, Lieferant, Rechnungsnummer und Betrag', () => {
  const db = openDatabase(':memory:');
  const ids = seed(db);
  assert.deepEqual(sucheBelege(db, `#${ids.fertig}`).treffer.map((t) => t.id), [ids.fertig]);
  assert.deepEqual(sucheBelege(db, 'fertig ag').treffer.map((t) => t.id), [ids.fertig]);
  assert.deepEqual(sucheBelege(db, 'RE-archiv').treffer.map((t) => t.id), [ids.archiv]);
  assert.equal(sucheBelege(db, '120.5').treffer.length, 6, 'Betrag 120.50 trifft auch als 120.5');
  assert.equal(sucheBelege(db, "CHF 120,50").treffer.length, 6);
  assert.equal(sucheBelege(db, '100%').treffer.length, 0, 'LIKE-Platzhalter werden maskiert');
  assert.equal(sucheBelege(db, '   ').treffer.length, 0);
  db.close();
});

test('exportVerlauf: zeigt Quittungen und offene Schritte', () => {
  const db = openDatabase(':memory:');
  const ids = seed(db);
  const fertig = exportVerlauf(db, ids.fertig);
  const schritt = (b, label) => b.schritte.find((s) => s.label === label);
  assert.equal(schritt(fertig, 'Archivquittung').detail, 'Dokument paperless-17');
  assert.equal(schritt(fertig, 'Bexio-Versand').detail, 'eingang@bexio.example');
  assert.equal(fertig.offen, null);
  const archiv = exportVerlauf(db, ids.archiv);
  assert.equal(schritt(archiv, 'Archivquittung').am, null);
  assert.deepEqual(archiv.offen.stufenLabel, ['Archivquittung fehlt', 'Bexio-Quittung fehlt']);
  assert.equal(exportVerlauf(db, 999999), null);
  db.close();
});

test('Seiten: 401 ohne Session, 403 ohne Recht, Liste, Suche und Detail für Admin', async () => {
  const db = openDatabase(':memory:');
  const ids = seed(db);
  const app = buildApp(db);
  assert.equal((await request(app).get('/admin/export')).status, 401);
  assert.equal((await request(app).get('/admin/export').set('x-test-person-id', '77')).status, 403);
  assert.equal((await request(app).get(`/admin/export/${ids.fertig}`).set('x-test-person-id', '77')).status, 403);

  const liste = await request(app).get('/admin/export').set('x-test-person-id', '99');
  assert.equal(liste.status, 200);
  assert.match(liste.text, /Gesperrt GmbH/);
  assert.match(liste.text, /Export gesperrt/);
  assert.match(liste.text, /href="\/admin\/altfaelle"/, 'Superadmin bekommt den Weg zu den Altfällen');
  assert.match(liste.text, /noch nie abgerufen/);
  assert.doesNotMatch(liste.text, /Fertig AG/, 'erledigter Beleg steht nicht in der offenen Liste');

  const suche = await request(app).get('/admin/export?q=Fertig').set('x-test-person-id', '99');
  assert.match(suche.text, new RegExp(`href="/admin/export/${ids.fertig}"`));
  assert.match(suche.text, /Archiviert/);
  const leer = await request(app).get('/admin/export?q=gibtsnicht').set('x-test-person-id', '99');
  assert.match(leer.text, /Kein Beleg passt/);

  const detail = await request(app).get(`/admin/export/${ids.fertig}`).set('x-test-person-id', '99');
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Dokument paperless-17/);
  assert.doesNotMatch(detail.text, /PDF öffnen/, 'archivierter Beleg: lokale PDF ist gelöscht, kein Link');
  assert.match(detail.text, /Im Archiv/);
  const archiv = await request(app).get(`/admin/export/${ids.archiv}`).set('x-test-person-id', '99');
  assert.match(archiv.text, /PDF öffnen/, 'abgeholter, noch nicht archivierter Beleg behält den Link');
  const laufend = await request(app).get(`/admin/export/${ids.laufend}`).set('x-test-person-id', '99');
  assert.match(laufend.text, new RegExp(`href="/admin/vorgaenge/${ids.laufend}"`));
  assert.equal((await request(app).get('/admin/export/999999').set('x-test-person-id', '99')).status, 404);
  assert.equal((await request(app).get('/admin/export/abc').set('x-test-person-id', '99')).status, 404);
  db.close();
});

// Splitgruppe: Elternbeleg 'aufgesplittet' ohne Gruppen-PDF mit Teilen in den angegebenen Status.
function splitGruppe(db, lieferant, teilStatus) {
  const kontoId = db.prepare('SELECT id FROM konten LIMIT 1').get().id;
  const parent = createJob(db, { eingangAm: ALT, quelle: 'scanner', absender: null, dateiname: `${lieferant}.pdf`, pdfPfad: '/tmp/p.pdf' });
  db.prepare("UPDATE jobs SET status = 'aufgesplittet', lieferant = ? WHERE id = ?").run(lieferant, parent);
  const teile = teilStatus.map((status, i) => {
    const id = createJob(db, { eingangAm: ALT, quelle: 'scanner', absender: null, dateiname: `${lieferant}-${i}.pdf`, pdfPfad: `/tmp/t${i}.pdf` });
    db.prepare('UPDATE jobs SET status = ?, aufgesplittet_von = ?, konto_id = ?, betrag = ?, abgeschlossen_am = ? WHERE id = ?')
      .run(status, parent, kontoId, '50.00', status === 'abgeschlossen' ? ALT : null, id);
    return id;
  });
  return { parent, teile };
}

test('Splitgruppe ohne Gruppen-PDF erscheint mit Grund: Teile offen, Teil abgelehnt, fertig aber nicht erzeugt', () => {
  const db = openDatabase(':memory:');
  seed(db);
  const offen = splitGruppe(db, 'Offen AG', ['abgeschlossen', 'freigabe2']);
  const blockiert = splitGruppe(db, 'Blockiert AG', ['abgeschlossen', 'abgelehnt']);
  const fertig = splitGruppe(db, 'Fertig Split AG', ['abgeschlossen', 'abgeschlossen']);
  for (const id of fertig.teile) setzeFreigabeSnapshot(db, id);
  db.prepare(`INSERT INTO cron_log (job, gestartet_am, beendet_am, status, details) VALUES ('split-gruppen-nachholen', ?, ?, 'erfolg', ?)`)
    .run(ALT, ALT, `Nachgeholt: 0, Fehlgeschlagen: 1, Übersprungen: 2 · Fehler: #${fertig.parent}: Teilbeleg stimmt nicht mit seinem Freigabe-Hash überein.`);

  const { eintraege, zaehler } = listOffeneUebergaben(db, { jetzt: Date.parse('2026-12-01T00:00:00.000Z') });
  const nach = Object.fromEntries(eintraege.map((e) => [e.id, e]));
  assert.equal(zaehler.gruppe, 3);
  assert.equal(nach[offen.parent].grund.art, 'teile_offen');
  assert.match(nach[offen.parent].grund.text, new RegExp(`1 von 2 Teilen abgeschlossen. Noch offen: #${offen.teile[1]} \\(Freigabe 2\\)`));
  assert.equal(nach[offen.parent].ampel, 'ok', 'Gruppe in normaler Bearbeitung ist nicht auffällig');
  assert.equal(nach[blockiert.parent].grund.art, 'abgelehnt');
  assert.equal(nach[blockiert.parent].ampel, 'fehler');
  assert.equal(nach[fertig.parent].grund.art, 'erzeugung');
  assert.match(nach[fertig.parent].grund.text, /Teilbeleg stimmt nicht mit seinem Freigabe-Hash überein/);
  assert.equal(nach[fertig.parent].ampel, 'fehler');
  for (const id of [...offen.teile, ...fertig.teile]) assert.equal(nach[id], undefined, 'Teile stehen nicht einzeln in der Liste');

  // Der Teilbeleg führt auf der Detailseite zum Grund der Gruppe.
  const teil = exportVerlauf(db, fertig.teile[0]);
  assert.equal(teil.teilVon, fertig.parent);
  assert.equal(teil.offen.grund.art, 'erzeugung');
  db.close();
});

test('Statusprüfung Archivübergabe zählt fertige Splitgruppen ohne Gruppen-PDF, nicht aber Gruppen in Arbeit', async () => {
  const { pruefeArchivuebergabe } = await import('../../../src/services/statusPruefungen.js');
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'P', nachname: 'M', email: 'p@example.org', gruppen: [], loggedInNow: false });
  createKonto(db, { kontonummer: '1', bezeichnung: 'K', freigeber1Id: '1', stellvertreter1Id: '1', freigeber2Id: '1', stellvertreter2Id: '1' });
  const jetzt = new Date('2026-12-01T00:00:00.000Z');
  splitGruppe(db, 'In Arbeit', ['abgeschlossen', 'zugewiesen']);
  assert.equal(pruefeArchivuebergabe(db, {}, { jetzt }).grund, 'nichts offen');
  splitGruppe(db, 'Fertig', ['abgeschlossen', 'geloescht', 'abgeschlossen']);
  const r = pruefeArchivuebergabe(db, {}, { jetzt });
  assert.equal(r.status, 'fehler');
  assert.match(r.grund, /^1 Beleg\(e\)/);
  db.close();
});

test('Detail: Manager ohne Rolle im Vorgang kann das PDF öffnen, archivierte Belege bleiben ohne Link', async () => {
  const db = openDatabase(':memory:');
  const ids = seed(db);
  upsertPerson(db, { id: '55', vorname: 'Mana', nachname: 'Ger', email: 'manager@example.org', gruppen: ['30'], loggedInNow: true });
  const app = buildApp(db);
  const oeffnen = (id) => request(app).get(`/admin/export/${id}`).set('x-test-person-id', '55');
  assert.match((await oeffnen(ids.neu)).text, /PDF öffnen/);
  assert.doesNotMatch((await oeffnen(ids.fertig)).text, /PDF öffnen/);
  db.close();
});
