import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson } from '../../src/db/personenRepo.js';
import { listKategorien, createVertrag, getVertrag } from '../../src/db/vertraegeRepo.js';
import { listDokumente, getDokument, listOffeneBereinigungen } from '../../src/db/vertragDokumenteRepo.js';
import {
  ladeDokumentHoch, liefereDokument, loescheDokument, loescheAlleDokumente, uebernehmeGeaenderteFassung, ordneDateiNeuZu,
  bereinigeDokumente, DokumentFehler,
} from '../../src/services/vertragDokumente.js';
import { fakeNextcloud } from '../helpers/fakeNextcloud.js';
import { PNG_1X1 } from '../helpers/imageFixture.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const sha = (b) => createHash('sha256').update(b).digest('hex');

function setup() {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '1', vorname: 'Eva', nachname: 'Eigen', email: 'e@x.ch', gruppen: [], loggedInNow: false });
  const kat = listKategorien(db, { nurAktive: true })[0].id;
  const id = createVertrag(db, {
    anbieter: 'Adobe Systems (CH) GmbH', kategorie_id: kat, eigentuemer_person_id: '1', vertragsbeginn: '2026-01-01',
    verlaengerungsintervall_monate: 12, kuendigungsfrist_tage: 30, naechster_verlaengerungstermin: '2027-01-01',
  });
  const vertrag = getVertrag(db, id);
  const client = fakeNextcloud();
  const hoch = (datei = {}) => ladeDokumentHoch(db, client, { vertrag, datei: { buffer: PDF, originalname: 'Vertrag.pdf', mimetype: 'application/pdf', ...datei }, personId: '1' });
  return { db, vertrag, client, hoch };
}

test('Upload PDF: Zeile aktiv, Prüfsumme gleich Datei, Datei im Vertragsordner mit internem Namen', async () => {
  const { db, vertrag, client, hoch } = setup();
  const dok = await hoch();
  const zeile = getDokument(db, dok.id);
  assert.equal(zeile.status, 'aktiv');
  assert.equal(zeile.sha256, sha(PDF));
  assert.equal(zeile.dateiname, 'Vertrag.pdf');
  assert.equal(zeile.mime_typ, 'application/pdf');
  assert.equal(zeile.groesse_bytes, PDF.length);
  assert.match(zeile.nextcloud_pfad, new RegExp(`^${vertrag.id}-adobe-systems-ch-gmbh/[0-9a-f-]{36}\\.pdf$`));
  assert.ok(client.dateien.has(zeile.nextcloud_pfad));
  assert.equal(zeile.etag, client.dateien.get(zeile.nextcloud_pfad).etag);
  assert.ok(zeile.nextcloud_datei_id);
  // PNG geht auch, gleicher Ordner
  const png = await hoch({ buffer: PNG_1X1, originalname: 'scan.png', mimetype: 'image/png' });
  assert.equal(getDokument(db, png.id).nextcloud_pfad.split('/')[0], zeile.nextcloud_pfad.split('/')[0]);
  assert.match(getDokument(db, png.id).nextcloud_pfad, /\.png$/);
});

test('Typ per Dateikennung: .exe mit PDF-Endung und -Mime abgelehnt; Mime passt nicht; zu gross', async () => {
  const { db, client, hoch } = setup();
  await assert.rejects(hoch({ buffer: Buffer.from('MZ\x90\x00 boese'), originalname: 'x.pdf' }), /PDF, JPG oder PNG/);
  await assert.rejects(hoch({ buffer: PNG_1X1, originalname: 'x.pdf', mimetype: 'application/pdf' }), /PDF, JPG oder PNG/);
  const gross = Buffer.concat([PDF, Buffer.alloc(20 * 1024 * 1024 + 1 - PDF.length)]);
  await assert.rejects(hoch({ buffer: gross }), /20 MB/);
  assert.equal(client.dateien.size, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertrag_dokumente').get().n, 0);
});

test('Ausfall bei putFile: Fehler, keine Zeile', async () => {
  const { db, client, hoch } = setup();
  client.ausfallNach = 0;
  await assert.rejects(hoch(), (err) => err.code === 'ausfall');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertrag_dokumente').get().n, 0);
  assert.equal(client.dateien.size, 0);
});

test('Aktivieren scheitert: Datei entfernt, Zeile bleibt ausstehend, Bereinigung räumt nach 60 Minuten auf', async () => {
  const { db, client, hoch } = setup();
  db.exec("CREATE TRIGGER test_blockiere BEFORE UPDATE OF status ON vertrag_dokumente WHEN NEW.status = 'aktiv' BEGIN SELECT RAISE(ABORT, 'test'); END");
  await assert.rejects(hoch());
  const zeile = db.prepare('SELECT * FROM vertrag_dokumente').get();
  assert.equal(zeile.status, 'ausstehend');
  db.exec('DROP TRIGGER test_blockiere');
  // noch jung: bleibt
  let r = await bereinigeDokumente(db, client);
  assert.equal(r.bereinigt, 0);
  assert.equal(listOffeneBereinigungen(db, { aelterAlsMinuten: 60 }).length, 0);
  assert.equal(listOffeneBereinigungen(db, { aelterAlsMinuten: 0 }).length, 1);
  db.prepare("UPDATE vertrag_dokumente SET erstellt_am = ? WHERE id = ?").run(new Date(Date.now() - 2 * 3600_000).toISOString(), zeile.id);
  // Datei taucht doch auf (z. B. Löschen scheiterte) -> wird mit entfernt
  client.dateien.set(zeile.nextcloud_pfad, { buffer: PDF, etag: 'x', fileId: '1' });
  r = await bereinigeDokumente(db, client);
  assert.equal(r.bereinigt, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertrag_dokumente').get().n, 0);
  assert.equal(client.dateien.size, 0);
});

test('Zweiter Upload derselben Datei: neuer interner Name, nichts überschrieben', async () => {
  const { db, client, hoch } = setup();
  const a = await hoch();
  const b = await hoch();
  assert.notEqual(getDokument(db, a.id).nextcloud_pfad, getDokument(db, b.id).nextcloud_pfad);
  assert.equal(client.dateien.size, 2);
});

test('liefereDokument: ok, extern geändert -> geaendert ohne Bytes, gelöscht -> fehlt, Ausfall -> ausfall', async () => {
  const { db, client, hoch } = setup();
  const dok = await hoch();
  const pfad = getDokument(db, dok.id).nextcloud_pfad;
  const r = await liefereDokument(db, client, dok.id);
  assert.deepEqual(r.buffer, PDF);
  assert.equal(r.mime, 'application/pdf');
  assert.equal(r.dateiname, 'Vertrag.pdf');
  // gleicher Inhalt, neuer ETag -> ETag wird nachgeführt, Lieferung ok
  client.aendereExtern(pfad, PDF);
  await liefereDokument(db, client, dok.id);
  assert.equal(getDokument(db, dok.id).etag, client.dateien.get(pfad).etag);
  // anderer Inhalt
  client.aendereExtern(pfad, Buffer.from('%PDF-1.4 manipuliert'));
  const err = await liefereDokument(db, client, dok.id).catch((e) => e);
  assert.ok(err instanceof DokumentFehler);
  assert.equal(err.code, 'geaendert');
  assert.equal(err.buffer, undefined);
  assert.ok(getDokument(db, dok.id).pruefung_hinweis);
  client.dateien.delete(pfad);
  assert.equal((await liefereDokument(db, client, dok.id).catch((e) => e)).code, 'fehlt');
  client.ausfall = true;
  assert.equal((await liefereDokument(db, client, dok.id).catch((e) => e)).code, 'ausfall');
});

test('Löschen bei Ausfall: loeschung_offen und sichtbar; danach Bereinigung löscht', async () => {
  const { db, vertrag, client, hoch } = setup();
  const dok = await hoch();
  client.ausfall = true;
  assert.deepEqual(await loescheDokument(db, client, dok.id), { geloescht: false });
  assert.equal(getDokument(db, dok.id).status, 'loeschung_offen');
  assert.equal(listDokumente(db, vertrag.id).length, 1);
  assert.deepEqual(await loescheAlleDokumente(db, client, vertrag.id), { offen: 1 });
  client.ausfall = false;
  const r = await bereinigeDokumente(db, client);
  assert.equal(r.bereinigt, 1);
  assert.equal(listDokumente(db, vertrag.id).length, 0);
  assert.equal(client.dateien.size, 0);
});

test('loescheAlleDokumente ohne Ausfall: alles weg; Vertrag mit Dokument lässt sich nicht direkt löschen (RESTRICT)', async () => {
  const { db, vertrag, client, hoch } = setup();
  await hoch();
  assert.throws(() => db.prepare('DELETE FROM vertraege WHERE id = ?').run(vertrag.id));
  await hoch();
  assert.deepEqual(await loescheAlleDokumente(db, client, vertrag.id), { offen: 0 });
  assert.equal(client.dateien.size, 0);
});

test('uebernehmeGeaenderteFassung setzt neue Prüfsumme mit Audit-UPDATE', async () => {
  const { db, client, hoch } = setup();
  const dok = await hoch();
  const pfad = getDokument(db, dok.id).nextcloud_pfad;
  const neu = Buffer.from('%PDF-1.4 neue Fassung');
  client.aendereExtern(pfad, neu);
  await liefereDokument(db, client, dok.id).catch(() => {});
  await uebernehmeGeaenderteFassung(db, client, dok.id);
  const z = getDokument(db, dok.id);
  assert.equal(z.sha256, sha(neu));
  assert.equal(z.pruefung_hinweis, null);
  assert.ok(db.prepare("SELECT 1 FROM audit_ereignisse WHERE objekt = 'vertrag_dokumente' AND aktion = 'UPDATE' AND objekt_id = ?").get(String(dok.id)));
  // Fassung, die kein PDF/PNG/JPG mehr ist, wird nicht übernommen
  client.aendereExtern(pfad, Buffer.from('kein pdf'));
  await assert.rejects(uebernehmeGeaenderteFassung(db, client, dok.id), /PDF, JPG oder PNG/);
});

test('ordneDateiNeuZu: nur gültige Pfade im Vertragsordner, die existieren', async () => {
  const { db, client, hoch } = setup();
  const dok = await hoch();
  const ordner = getDokument(db, dok.id).nextcloud_pfad.split('/')[0];
  await assert.rejects(ordneDateiNeuZu(db, client, dok.id, '../x'), /Ungültiger Pfad/);
  await assert.rejects(ordneDateiNeuZu(db, client, dok.id, 'anderer-ordner/x.pdf'), /Ordner des Vertrags/);
  await assert.rejects(ordneDateiNeuZu(db, client, dok.id, `${ordner}/fehlt.pdf`), /nicht gefunden/);
  const neu = Buffer.from('%PDF-1.4 verschoben');
  client.dateien.set(`${ordner}/umbenannt.pdf`, { buffer: neu, etag: 'e-neu', fileId: '777' });
  await ordneDateiNeuZu(db, client, dok.id, `${ordner}/umbenannt.pdf`);
  const z = getDokument(db, dok.id);
  assert.equal(z.nextcloud_pfad, `${ordner}/umbenannt.pdf`);
  assert.equal(z.sha256, sha(neu));
  assert.equal(z.nextcloud_datei_id, '777');
});

test('Ohne Client: Nextcloud nicht eingerichtet; aktiv ohne sha256 verboten', async () => {
  const { db, vertrag } = setup();
  await assert.rejects(ladeDokumentHoch(db, null, { vertrag, datei: { buffer: PDF, originalname: 'a.pdf', mimetype: 'application/pdf' }, personId: '1' }), /Nextcloud nicht eingerichtet/);
  assert.throws(() => db.prepare(`INSERT INTO vertrag_dokumente (vertrag_id, dateiname, nextcloud_pfad, mime_typ, groesse_bytes, status, erstellt_am)
    VALUES (?, 'a.pdf', 'x/a.pdf', 'application/pdf', 1, 'aktiv', '2026-01-01')`).run(vertrag.id));
});
