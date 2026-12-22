import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupMockChurchTools } from '../helpers/mockChurchTools.js';
import { openDatabase } from '../../src/db/index.js';
import { upsertPerson, setzeCtGuid } from '../../src/db/personenRepo.js';
import { getChatRaum, speichereChatRaum } from '../../src/db/chatRepo.js';
import { setConfigValue } from '../../src/db/adminConfigRepo.js';
import { createMemoryTransport, ChatTransportFehler } from '../../src/services/chatTransport.js';
import {
  chatVerfuegbar, aktiviereChat, aktualisiereBeitritt, aktualisiereAlleEingeladenen, sendeTestnachricht,
} from '../../src/services/chatKonto.js';

const GUID = 'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4';
const CONFIG = {
  churchtools: { baseUrl: 'https://ct.example.org', syncServiceToken: 'tok' },
  matrix: { homeserverUrl: 'https://chat.example.org', serverName: 'chat.example.org', botAccessToken: 'geheim-token' },
};
function neueDb(guid = GUID) {
  const db = openDatabase(':memory:');
  for (const id of ['7', '8']) upsertPerson(db, { id, vorname: 'Max', nachname: 'Muster', email: `m${id}@example.org`, gruppen: ['10'], loggedInNow: false });
  if (guid) setzeCtGuid(db, '7', guid);
  return db;
}

test('chatVerfuegbar braucht Schalter und Matrix-Konfiguration', () => {
  const db = neueDb();
  assert.equal(chatVerfuegbar(db, CONFIG), false);
  setConfigValue(db, 'chat_aktiv', '1');
  assert.equal(chatVerfuegbar(db, CONFIG), true);
  assert.equal(chatVerfuegbar(db, { ...CONFIG, matrix: null }), false);
  db.close();
});

test('Aktivieren legt Raum an, setzt eingeladen und legt keinen zweiten an', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  const angelegt = [];
  const orig = t.legeDirektraumAn;
  t.legeDirektraumAn = async (id) => { angelegt.push(id); return orig(id); };
  assert.deepEqual(await aktiviereChat(db, CONFIG, t, '7'), { status: 'eingeladen' });
  const raum = getChatRaum(db, '7');
  assert.equal(raum.status, 'eingeladen');
  assert.ok(raum.raum_id && raum.eingeladen_am);
  assert.deepEqual(angelegt, [`@ct_${GUID.toLowerCase()}:chat.example.org`]);
  await aktiviereChat(db, CONFIG, t, '7');
  assert.equal(angelegt.length, 1);
  assert.equal(getChatRaum(db, '7').raum_id, raum.raum_id);
  db.close();
});

test('Ohne GUID und ohne CT-Antwort: Status fehler mit Hinweis', async () => {
  const client = setupMockChurchTools(CONFIG.churchtools.baseUrl);
  client.intercept({ path: '/api/persons/7', method: 'GET' }).reply(500, {});
  const db = neueDb(null);
  const r = await aktiviereChat(db, CONFIG, createMemoryTransport(), '7');
  assert.equal(r.status, 'fehler');
  assert.match(getChatRaum(db, '7').letzter_fehler, /ChurchTools/);
  db.close();
});

test('Transportfehler beim Anlegen: fehler ohne Token', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { legeDirektraumAn: () => new ChatTransportFehler('Matrix: Anfrage fehlgeschlagen (403 M_FORBIDDEN)', { code: 'M_FORBIDDEN', dauerhaft: true }) } });
  assert.equal((await aktiviereChat(db, CONFIG, t, '7')).status, 'fehler');
  const raum = getChatRaum(db, '7');
  assert.match(raum.letzter_fehler, /M_FORBIDDEN/);
  assert.ok(!raum.letzter_fehler.includes('geheim-token'));
  assert.ok(raum.letzter_fehler_am);
  db.close();
});

test('join setzt aktiv, invite bleibt eingeladen, leave setzt zurück', async () => {
  const db = neueDb();
  let status = 'invite';
  const t = createMemoryTransport({ verhalten: { beitrittsStatus: () => status } });
  await aktiviereChat(db, CONFIG, t, '7');
  assert.equal(await aktualisiereBeitritt(db, CONFIG, t, '7'), 'eingeladen');
  status = 'join';
  assert.equal(await aktualisiereBeitritt(db, CONFIG, t, '7'), 'aktiv');
  assert.ok(getChatRaum(db, '7').aktiv_seit);
  status = 'leave';
  assert.equal(await aktualisiereBeitritt(db, CONFIG, t, '7'), 'nicht_eingeladen');
  const raum = getChatRaum(db, '7');
  assert.equal(raum.raum_id, null);
  assert.match(raum.letzter_fehler, /nicht mehr vorhanden/);
  db.close();
});

test('Transportfehler bei aktualisiereBeitritt lässt den Status unverändert', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { beitrittsStatus: () => new ChatTransportFehler('Matrix: verloren', { code: 'NETZ' }) } });
  await aktiviereChat(db, CONFIG, t, '7');
  assert.equal(await aktualisiereBeitritt(db, CONFIG, t, '7'), 'eingeladen');
  assert.match(getChatRaum(db, '7').letzter_fehler, /NETZ/);
  db.close();
});

test('Testnachricht: nur bei aktiv', async () => {
  const db = neueDb();
  const t = createMemoryTransport();
  await aktiviereChat(db, CONFIG, t, '7');
  const r1 = await sendeTestnachricht(db, CONFIG, t, '7');
  assert.equal(r1.ok, false);
  assert.ok(r1.fehler);
  assert.equal(t.gesendet.length, 0);
  await aktualisiereBeitritt(db, CONFIG, t, '7');
  assert.equal((await sendeTestnachricht(db, CONFIG, t, '7')).ok, true);
  assert.equal(t.gesendet.length, 1);
  assert.match(t.gesendet[0].text, /Testnachricht/);
  db.close();
});

test('aktualisiereAlleEingeladenen: prüft eingeladene und aktive, höchstens 50 aktive, wirft nie', async () => {
  const db = neueDb();
  const t = createMemoryTransport({ verhalten: { beitrittsStatus: (raum) => (raum === '!kaputt' ? new ChatTransportFehler('Matrix: weg', { code: 'NETZ' }) : 'join') } });
  setzeCtGuid(db, '8', GUID.replace('CF21', 'CF22'));
  speichereChatRaum(db, '7', { status: 'eingeladen', raum_id: '!kaputt' });
  speichereChatRaum(db, '8', { status: 'eingeladen', raum_id: '!ok' });
  assert.equal(await aktualisiereAlleEingeladenen(db, CONFIG, t), 2);
  assert.equal(getChatRaum(db, '8').status, 'aktiv');
  assert.equal(getChatRaum(db, '7').status, 'eingeladen');
  assert.ok(getChatRaum(db, '8').letzter_check_am);
  // aktive Räume: Obergrenze 50
  for (let i = 100; i < 160; i++) {
    upsertPerson(db, { id: String(i), vorname: 'A', nachname: 'B', email: `a${i}@example.org`, gruppen: [], loggedInNow: false });
    setzeCtGuid(db, String(i), GUID.replace('CF21', `CF${i % 100 + 10}`));
    speichereChatRaum(db, String(i), { status: 'aktiv', raum_id: `!r${i}` });
  }
  const n = await aktualisiereAlleEingeladenen(db, CONFIG, t);
  assert.ok(n <= 52 && n >= 50, `n=${n}`);
  db.close();
});

test('aktualisiereAlleEingeladenen: aktive Räume höchstens einmal pro Stunde, eingeladene jeden Lauf', async () => {
  const db = neueDb();
  setzeCtGuid(db, '8', GUID.replace('CF21', 'CF22'));
  const geprueft = [];
  const t = createMemoryTransport({ verhalten: { beitrittsStatus: (raum) => { geprueft.push(raum); return raum === '!ein' ? 'invite' : 'join'; } } });
  const vor = (min) => new Date(Date.now() - min * 60000).toISOString();
  speichereChatRaum(db, '7', { status: 'eingeladen', raum_id: '!ein', letzter_check_am: vor(1) });
  speichereChatRaum(db, '8', { status: 'aktiv', raum_id: '!akt', letzter_check_am: vor(30) });
  assert.equal(await aktualisiereAlleEingeladenen(db, CONFIG, t), 1);
  assert.deepEqual(geprueft, ['!ein']);
  speichereChatRaum(db, '8', { letzter_check_am: vor(61) });
  geprueft.length = 0;
  assert.equal(await aktualisiereAlleEingeladenen(db, CONFIG, t), 2);
  assert.deepEqual(geprueft.sort(), ['!akt', '!ein']);
  db.close();
});
