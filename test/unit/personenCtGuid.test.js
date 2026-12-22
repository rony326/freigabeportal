import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, setzeCtGuid } from '../../src/db/personenRepo.js';
import { ladeCtGuid } from '../../src/services/chatKonto.js';
import { runPersonenSync } from '../../src/services/sync.js';

const GUID = 'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4';
const CT = { baseUrl: 'https://ct.example.org', groupIdBuchhaltung: '10', groupIdAdmin: '20', syncServiceToken: 'tok' };
const guidVon = (db, id) => db.prepare('SELECT ct_guid FROM personen WHERE churchtools_person_id = ?').get(id).ct_guid;
const neueDb = () => {
  const db = openDatabase(':memory:');
  upsertPerson(db, { id: '7', vorname: 'Max', nachname: 'Muster', email: 'max@example.org', gruppen: ['10'], loggedInNow: false });
  return db;
};

test('setzeCtGuid speichert kleingeschrieben und verwirft Ungültiges', () => {
  const db = neueDb();
  setzeCtGuid(db, '7', ` ${GUID} `);
  assert.equal(guidVon(db, '7'), GUID.toLowerCase());
  setzeCtGuid(db, '7', 'abc');
  assert.equal(guidVon(db, '7'), null);
  setzeCtGuid(db, '7', GUID);
  setzeCtGuid(db, '7', '');
  assert.equal(guidVon(db, '7'), null);
  db.close();
});

function syncMock({ profil }) {
  const client = setupMockChurchTools(CT.baseUrl);
  client.intercept({ path: '/api/groups/10/members', method: 'GET' }).reply(200, { data: [{ personId: 7 }] });
  client.intercept({ path: '/api/groups/20/members', method: 'GET' }).reply(200, { data: [] });
  client.intercept({ path: '/api/persons/7', method: 'GET' }).reply(200, { data: { id: 7, firstName: 'Max', lastName: 'Muster', email: 'max@example.org', ...profil } });
}

test('Sync speichert die GUID kleingeschrieben', async () => {
  syncMock({ profil: { guid: GUID } });
  const db = neueDb();
  await runPersonenSync(db, CT, 'tok');
  assert.equal(guidVon(db, '7'), GUID.toLowerCase());
  db.close();
});

test('Sync ohne guid überschreibt eine vorhandene GUID nicht', async () => {
  syncMock({ profil: {} });
  const db = neueDb();
  setzeCtGuid(db, '7', GUID);
  await runPersonenSync(db, CT, 'tok');
  assert.equal(guidVon(db, '7'), GUID.toLowerCase());
  db.close();
});

test('ladeCtGuid holt und speichert die GUID', async () => {
  const client = setupMockChurchTools(CT.baseUrl);
  client.intercept({ path: '/api/persons/7', method: 'GET', headers: { authorization: 'Login tok' } }).reply(200, { data: { id: 7, guid: GUID } });
  const db = neueDb();
  assert.equal(await ladeCtGuid(db, { churchtools: CT }, '7'), GUID.toLowerCase());
  assert.equal(guidVon(db, '7'), GUID.toLowerCase());
  db.close();
});

test('ladeCtGuid liefert null bei CT-Fehler und im Testmodus', async () => {
  const client = setupMockChurchTools(CT.baseUrl);
  client.intercept({ path: '/api/persons/7', method: 'GET' }).reply(500, {});
  const db = neueDb();
  assert.equal(await ladeCtGuid(db, { churchtools: CT }, '7'), null);
  assert.equal(await ladeCtGuid(db, { churchtools: { ...CT, testmodus: true } }, '7'), null);
  db.close();
});
