import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getVertrag } from '../../src/db/vertraegeRepo.js';
import { listDokumente, getDokument } from '../../src/db/vertragDokumenteRepo.js';
import { fetchCsrfToken } from '../helpers/csrf.js';
import { fakeNextcloud } from '../helpers/fakeNextcloud.js';
import { setupVertraege, loginAs, ADMIN, EIGEN, FREMD } from '../helpers/vertraegeApp.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

function setup(t, client = fakeNextcloud()) {
  const umgebung = setupVertraege(t, { nextcloudClient: client });
  return { ...umgebung, nc: client };
}

async function hochladen(agent, id, { buffer = PDF, name = 'Vertrag.pdf', typ = 'application/pdf' } = {}) {
  const token = await fetchCsrfToken(agent, `/vertraege/${id}`);
  return agent.post(`/vertraege/${id}/dokumente`).field('_csrf', token).attach('datei', buffer, { filename: name, contentType: typ });
}

test('Eigentümer lädt PDF hoch und lädt es wieder herunter (exakte Bytes, sichere Header)', async (t) => {
  const { db, app, client, neu, nc } = setup(t);
  const id = neu();
  const agent = await loginAs(app, client, EIGEN);
  const res = await hochladen(agent, id);
  assert.equal(res.status, 302, res.text);
  const [dok] = listDokumente(db, id);
  assert.equal(dok.status, 'aktiv');
  const detail = await agent.get(`/vertraege/${id}`);
  assert.match(detail.text, /Vertrag\.pdf/);
  for (const geheim of ['remote.php', 'cloud.example', nc.dateien.keys().next().value]) assert.ok(!detail.text.includes(geheim), geheim);
  const dl = await agent.get(`/vertraege/${id}/dokumente/${dok.id}`).buffer(true).parse((r, cb) => { const teile = []; r.on('data', (c) => teile.push(c)); r.on('end', () => cb(null, Buffer.concat(teile))); });
  assert.equal(dl.status, 200);
  assert.deepEqual(dl.body, PDF);
  assert.equal(dl.headers['content-type'], 'application/pdf');
  assert.match(dl.headers['content-disposition'], /^inline; filename\*=UTF-8''Vertrag\.pdf$/);
  assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  assert.match(dl.headers['cache-control'], /no-store/);
  assert.ok(!JSON.stringify(dl.headers).includes('remote.php'));
});

test('Fremde Person: Upload und Download 403, ohne Nextcloud-Aufruf', async (t) => {
  const { db, app, client, neu, nc } = setup(t);
  const id = neu();
  const eigen = await loginAs(app, client, EIGEN);
  await hochladen(eigen, id);
  const [dok] = listDokumente(db, id);
  neu({ eigentuemer_person_id: '12' }); // damit Fremd eine Seite mit CSRF-Token hat
  const fremd = await loginAs(app, client, FREMD);
  const vorher = nc.aufrufe;
  assert.equal((await fremd.get(`/vertraege/${id}/dokumente/${dok.id}`)).status, 403);
  const token = await fetchCsrfToken(fremd, '/vertraege');
  const res = await fremd.post(`/vertraege/${id}/dokumente`).field('_csrf', token).attach('datei', PDF, { filename: 'x.pdf', contentType: 'application/pdf' });
  assert.equal(res.status, 403);
  assert.equal((await fremd.post(`/vertraege/${id}/dokumente/${dok.id}/loeschen`).type('form').send({ _csrf: token })).status, 403);
  assert.equal(nc.aufrufe, vorher);
  assert.equal(listDokumente(db, id).length, 1);
});

test('Upload bei Ausfall: 503, keine Zeile, keine Erfolgsmeldung; falscher Typ und keine Datei: Formularfehler', async (t) => {
  const { db, app, client, neu, nc } = setup(t);
  const id = neu();
  const agent = await loginAs(app, client, EIGEN);
  nc.ausfall = true;
  let res = await hochladen(agent, id);
  assert.equal(res.status, 503);
  assert.match(res.text, /Nextcloud ist gerade nicht erreichbar/);
  assert.doesNotMatch(res.text, /hochgeladen\./);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vertrag_dokumente').get().n, 0);
  nc.ausfall = false;
  res = await hochladen(agent, id, { buffer: Buffer.from('MZ boese'), name: 'x.pdf' });
  assert.equal(res.status, 400);
  assert.match(res.text, /PDF, JPG oder PNG/);
  const token = await fetchCsrfToken(agent, `/vertraege/${id}`);
  res = await agent.post(`/vertraege/${id}/dokumente`).field('_csrf', token);
  assert.equal(res.status, 400);
  assert.match(res.text, /Bitte eine Datei auswählen/);
});

test('Dokument eines anderen Vertrags über fremde URL: 404; nicht numerische docId: 404', async (t) => {
  const { db, app, client, neu } = setup(t);
  const a = neu();
  const b = neu({ anbieter: 'Salt' });
  const agent = await loginAs(app, client, EIGEN);
  await hochladen(agent, a);
  const [dok] = listDokumente(db, a);
  assert.equal((await agent.get(`/vertraege/${b}/dokumente/${dok.id}`)).status, 404);
  assert.equal((await agent.get(`/vertraege/${a}/dokumente/abc`)).status, 404);
});

test('Manipulierte Datei: 409 mit Hinweis, Bytes werden nicht geliefert; Verwaltung übernimmt, Eigentümer darf nicht', async (t) => {
  const { db, app, client, neu, nc } = setup(t);
  const id = neu();
  const eigen = await loginAs(app, client, EIGEN);
  await hochladen(eigen, id);
  const [dok] = listDokumente(db, id);
  nc.aendereExtern(dok.nextcloud_pfad, Buffer.from('%PDF-1.4 MANIPULIERT'));
  const res = await eigen.get(`/vertraege/${id}/dokumente/${dok.id}`);
  assert.equal(res.status, 409);
  assert.match(res.text, /geändert\/verschoben oder gelöscht/);
  assert.doesNotMatch(res.text, /MANIPULIERT/);
  let token = await fetchCsrfToken(eigen, `/vertraege/${id}`);
  assert.equal((await eigen.post(`/vertraege/${id}/dokumente/${dok.id}/uebernehmen`).type('form').send({ _csrf: token })).status, 403);
  const admin = await loginAs(app, client, ADMIN);
  const detail = await admin.get(`/vertraege/${id}`);
  assert.match(detail.text, /Prüfsumme/);
  token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  const r2 = await admin.post(`/vertraege/${id}/dokumente/${dok.id}/uebernehmen`).type('form').send({ _csrf: token });
  assert.equal(r2.status, 302);
  assert.notEqual(getDokument(db, dok.id).sha256, dok.sha256);
  const r3 = await admin.post(`/vertraege/${id}/dokumente/${dok.id}/neu-zuordnen`).type('form').send({ _csrf: token, pfad: '../../x' });
  assert.equal(r3.status, 400);
  assert.match(r3.text, /Ungültiger Pfad/);
  assert.equal(getDokument(db, dok.id).nextcloud_pfad, dok.nextcloud_pfad);
});

test('Dokument löschen: Eigentümer darf; bei Ausfall bleibt «Löschung offen» sichtbar', async (t) => {
  const { db, app, client, neu, nc } = setup(t);
  const id = neu();
  const agent = await loginAs(app, client, EIGEN);
  await hochladen(agent, id);
  await hochladen(agent, id);
  const [a, b] = listDokumente(db, id);
  const token = await fetchCsrfToken(agent, `/vertraege/${id}`);
  let res = await agent.post(`/vertraege/${id}/dokumente/${a.id}/loeschen`).type('form').send({ _csrf: token });
  assert.equal(res.status, 302);
  assert.equal(getDokument(db, a.id), undefined);
  nc.ausfall = true;
  res = await agent.post(`/vertraege/${id}/dokumente/${b.id}/loeschen`).type('form').send({ _csrf: token });
  assert.equal(res.status, 503);
  nc.ausfall = false;
  assert.equal(getDokument(db, b.id).status, 'loeschung_offen');
  assert.match((await agent.get(`/vertraege/${id}`)).text, /Löschung offen/);
});

test('Vertrag löschen mit Dokumenten: bei Ausfall bleibt der Vertrag, danach klappt es', async (t) => {
  const { db, app, client, neu, nc } = setup(t);
  const id = neu();
  const admin = await loginAs(app, client, ADMIN);
  await hochladen(admin, id);
  nc.ausfall = true;
  let token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  let res = await admin.post(`/vertraege/${id}/loeschen`).type('form').send({ _csrf: token });
  assert.equal(res.status, 409);
  assert.match(res.text, /Dokumente konnten nicht gelöscht werden, bitte erneut versuchen/);
  assert.ok(getVertrag(db, id));
  assert.equal(listDokumente(db, id)[0].status, 'loeschung_offen');
  nc.ausfall = false;
  token = await fetchCsrfToken(admin, `/vertraege/${id}`);
  res = await admin.post(`/vertraege/${id}/loeschen`).type('form').send({ _csrf: token });
  assert.equal(res.status, 302);
  assert.equal(getVertrag(db, id), undefined);
  assert.equal(nc.dateien.size, 0);
});

test('Ohne Nextcloud: Detail zeigt «Dokumentablage nicht eingerichtet», Upload 409', async (t) => {
  const { app, client, neu } = setup(t, null);
  const id = neu();
  const agent = await loginAs(app, client, EIGEN);
  const detail = await agent.get(`/vertraege/${id}`);
  assert.match(detail.text, /Dokumentablage nicht eingerichtet/);
  assert.doesNotMatch(detail.text, /name="datei"/);
  const res = await hochladen(agent, id);
  assert.equal(res.status, 409);
});
