// Admin-Einstellungen für den CT-Chat auf /admin/benachrichtigungen: Block «CT-Chat» (Schalter, Links, Bereiche, Testnachricht)
// und Chat-Text je Ereignis. Gegen die echte App-Verdrahtung (Rechte, CSRF).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, getConfigValue, setConfigValue, DEFAULTS } from '../../src/db/adminConfigRepo.js';
import { upsertPerson, setzeCtGuid } from '../../src/db/personenRepo.js';
import { speichereChatRaum } from '../../src/db/chatRepo.js';
import { registriereChatTransport } from '../../src/services/chatZustellung.js';
import { createMemoryTransport } from '../../src/services/chatTransport.js';
import { createApp } from '../../src/app.js';

const MATRIX = { serverName: 'chat.example', homeserverUrl: 'https://matrix.example', botUserId: '@bot:chat.example', botAccessToken: 'geheim-token' };

function testConfig(dir, mitMatrix) {
  return {
    sessionSecret: 'test-secret',
    env: 'test',
    publicBaseUrl: 'http://portal.example.org',
    churchtools: {
      baseUrl: 'https://ct.example.org', clientId: 'client-id', clientSecret: 'client-secret',
      redirectUri: 'https://portal.example.org/auth/callback', groupIdBuchhaltung: '10', groupIdAdmin: '20', groupIdManager: '30', syncServiceToken: 'token',
    },
    cronSecret: 'cron-secret',
    n8nApiKey: 'n8n-key',
    smtp: { host: 'smtp.example.org', port: 587, user: 'user', pass: 'pass', from: 'portal@example.org' },
    brandingDir: dir, jobsDir: dir, backupDir: dir,
    downloadSigningSecret: 'download-secret',
    ...(mitMatrix ? { matrix: MATRIX } : {}),
  };
}

function umgebung(t, { mitMatrix = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'admin-chat-'));
  const db = openDatabase(':memory:');
  seedDefaults(db);
  upsertPerson(db, { id: '1', vorname: 'Paula', nachname: 'Person', email: 'paula@example.org', gruppen: ['10'], loggedInNow: true });
  upsertPerson(db, { id: '99', vorname: 'Admina', nachname: 'Portal', email: 'admin@example.org', gruppen: ['20'], loggedInNow: true });
  setzeCtGuid(db, '99', 'AAAAAAAA-1111-2222-3333-444444444444');
  const transport = createMemoryTransport({});
  registriereChatTransport(transport);
  const mailer = { sent: [], async sendMail(m) { this.sent.push(m); } };
  const app = createApp({ db, config: testConfig(dir, mitMatrix), mailer });
  const aussen = express();
  aussen.use((req, res, next) => {
    const personId = req.headers['x-test-person-id'];
    req.session = { id: `sitzung-${personId}`, personId };
    app(req, res, next);
  });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const als = (personId = '99') => request.agent(aussen).set('x-test-person-id', personId);
  return { db, transport, als };
}

const csrfAus = (text) => {
  const m = text.match(/name="_csrf" value="([^"]+)"/);
  if (!m) throw new Error('kein _csrf-Feld');
  return m[1];
};

// Lädt die Seite (für das CSRF-Token) und schickt dann das Formular.
async function sende(agent, id, pfad, felder = {}) {
  const seite = await agent.get(`/admin/benachrichtigungen/${id}`);
  assert.equal(seite.status, 200, `GET ${id}`);
  return agent.post(`/admin/benachrichtigungen/${pfad}`).type('form').send({ _csrf: csrfAus(seite.text), ...felder });
}

test('Einstellungen ohne Berechtigung: 403', async (t) => {
  const { db, als } = umgebung(t);
  const res = await als('1').post('/admin/benachrichtigungen/chat/einstellungen').type('form').send({ chat_aktiv: '1' });
  assert.equal(res.status, 403);
  assert.equal(getConfigValue(db, 'chat_aktiv'), '0');
});

test('chat_aktiv und chat_links_aktiv lassen sich unabhängig von mail_links_aktiv schalten', async (t) => {
  const { db, als } = umgebung(t);
  const agent = als();
  const res = await sende(agent, 'chat', 'chat/einstellungen', { chat_aktiv: '1', chat_links_aktiv: '1' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'chat_aktiv'), '1');
  assert.equal(getConfigValue(db, 'chat_links_aktiv'), '1');
  assert.equal(getConfigValue(db, 'mail_links_aktiv'), '0');
  // Aus: nicht angehakte Schalter fehlen im Formular.
  await sende(agent, 'chat', 'chat/einstellungen', {});
  assert.equal(getConfigValue(db, 'chat_aktiv'), '0');
  assert.equal(getConfigValue(db, 'chat_links_aktiv'), '0');
  // Mail-Schalter bleibt unberührt, auch umgekehrt.
  setConfigValue(db, 'mail_links_aktiv', '1');
  await sende(agent, 'chat', 'chat/einstellungen', { chat_links_aktiv: '1' });
  assert.equal(getConfigValue(db, 'mail_links_aktiv'), '1');
  assert.equal(getConfigValue(db, 'chat_links_aktiv'), '1');
});

test('Seite zeigt Beschriftung der Link-Schalters und Erklärung', async (t) => {
  const { als } = umgebung(t);
  const res = await als().get('/admin/benachrichtigungen/chat');
  assert.equal(res.status, 200);
  assert.match(res.text, /Links im Chat senden \(aus: nur Verweise ohne anklickbaren Link\)/);
  assert.match(res.text, /Testnachricht an mich/);
});

test('ohne config.matrix lässt sich chat_aktiv nicht einschalten (422), Hinweis auf MATRIX_*', async (t) => {
  const { db, als } = umgebung(t, { mitMatrix: false });
  const agent = als();
  const seite = await agent.get('/admin/benachrichtigungen/chat');
  assert.match(seite.text, /CT-Chat ist nicht eingerichtet \(MATRIX_\* in der Umgebung\)/);
  assert.doesNotMatch(seite.text, /Testnachricht an mich/);
  const res = await sende(agent, 'chat', 'chat/einstellungen', { chat_aktiv: '1' });
  assert.equal(res.status, 422);
  assert.match(res.text, /nicht eingerichtet/);
  assert.equal(getConfigValue(db, 'chat_aktiv'), '0');
});

test('ohne config.matrix: kein Chat-Text-Feld auf Ereignisseiten', async (t) => {
  const { als } = umgebung(t, { mitMatrix: false });
  const res = await als().get('/admin/benachrichtigungen/zuweisung');
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /Chat-Text/);
});

test('Standard-Bereiche werden kommagetrennt gespeichert, Unbekanntes wird abgelehnt', async (t) => {
  const { db, als } = umgebung(t);
  const agent = als();
  let res = await sende(agent, 'chat', 'chat/einstellungen', { chat_standard_bereiche: ['Rechnungen', 'Warnungen'] });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'chat_standard_bereiche'), 'Rechnungen,Warnungen');
  res = await sende(agent, 'chat', 'chat/einstellungen', { chat_standard_bereiche: 'Gibt es nicht' });
  assert.equal(res.status, 422);
  assert.equal(getConfigValue(db, 'chat_standard_bereiche'), 'Rechnungen,Warnungen');
  const seite = await agent.get('/admin/benachrichtigungen/chat');
  assert.match(seite.text, /name="chat_standard_bereiche" value="Rechnungen"[^>]* checked/);
  assert.doesNotMatch(seite.text, /name="chat_standard_bereiche" value="Spesen"[^>]* checked/);
});

test('Chat-Text mit unbekanntem Platzhalter wird abgelehnt (422) und nicht gespeichert', async (t) => {
  const { db, als } = umgebung(t);
  const res = await sende(als(), 'zuweisung', 'zuweisung/chat-text', { chat_text: 'Betrag %betrag% und %iban%' });
  assert.equal(res.status, 422);
  assert.match(res.text, /%betrag%/);
  assert.match(res.text, /%iban%/);
  assert.equal(getConfigValue(db, 'chat_vorlage_zuweisung'), DEFAULTS.chat_vorlage_zuweisung);
});

test('gültiger Chat-Text wird gespeichert, in der Vorschau gerendert und ins Audit geschrieben', async (t) => {
  const { db, als } = umgebung(t);
  const agent = als();
  const res = await sende(agent, 'zuweisung', 'zuweisung/chat-text', { chat_text: 'Neu: %belegArt% Nr. %vorgangsnummer%' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'chat_vorlage_zuweisung'), 'Neu: %belegArt% Nr. %vorgangsnummer%');
  const seite = await agent.get(res.headers.location);
  assert.match(seite.text, /Chat-Text/);
  assert.match(seite.text, /id="chatVorschau"[^>]*>Neu: Rechnung Nr\. 4711</);
  assert.match(seite.text, /%vorgangsnummer%/);
  const audit = db.prepare("SELECT * FROM audit_ereignisse WHERE objekt = 'benachrichtigung' AND aktion = 'chat_text'").all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].objekt_id, 'zuweisung');
});

test('leerer Chat-Text stellt den Standard wieder her', async (t) => {
  const { db, als } = umgebung(t);
  const agent = als();
  await sende(agent, 'zuweisung', 'zuweisung/chat-text', { chat_text: 'Eigener Text %link%' });
  assert.equal(getConfigValue(db, 'chat_vorlage_zuweisung'), 'Eigener Text %link%');
  const res = await sende(agent, 'zuweisung', 'zuweisung/chat-text', { chat_text: '  ' });
  assert.equal(res.status, 302);
  assert.equal(getConfigValue(db, 'chat_vorlage_zuweisung'), DEFAULTS.chat_vorlage_zuweisung);
});

test('Ereignis sync-fehler zeigt kein Chat-Feld und nimmt keinen Chat-Text an', async (t) => {
  const { als } = umgebung(t);
  const agent = als();
  const seite = await agent.get('/admin/benachrichtigungen/sync-fehler');
  assert.equal(seite.status, 200);
  assert.doesNotMatch(seite.text, /Chat-Text/);
  const res = await sende(agent, 'sync-fehler', 'sync-fehler/chat-text', { chat_text: 'x %link%' });
  assert.equal(res.status, 404);
});

test('Ereignis ohne Vorlagentyp mit Chat-Standard (Sicherheitsalarm) hat ein Chat-Feld', async (t) => {
  const { als } = umgebung(t);
  const seite = await als().get('/admin/benachrichtigungen/sicherheitsalarm');
  assert.match(seite.text, /Chat-Text/);
});

test('Chat-Text-Seite nennt nur die erlaubten Variablen', async (t) => {
  const { als } = umgebung(t);
  const seite = await als().get('/admin/benachrichtigungen/zuweisung');
  assert.match(seite.text, /data-chatvar="vorgangsnummer"/);
  assert.doesNotMatch(seite.text, /data-chatvar="jobDateiname"/);
  assert.doesNotMatch(seite.text, /data-chatvar="grund"/);
});

test('Testnachricht: Chat des Admins nicht aktiv, klare Meldung und nichts gesendet', async (t) => {
  const { transport, als } = umgebung(t);
  const res = await sende(als(), 'chat', 'chat/testnachricht');
  assert.equal(res.status, 409);
  assert.match(res.text, /noch nicht aktiv/);
  assert.equal(transport.gesendet?.length ?? 0, 0);
});

test('Testnachricht: bei aktivem Chat des Admins wird gesendet und im Audit festgehalten (ohne Token)', async (t) => {
  const { db, transport, als } = umgebung(t);
  speichereChatRaum(db, '99', { raum_id: '!raum:chat.example', status: 'aktiv' });
  const res = await sende(als(), 'chat', 'chat/testnachricht');
  assert.equal(res.status, 302);
  assert.match(res.headers.location, /testnachricht=ok/);
  assert.equal(transport.gesendet.length, 1);
  const audit = db.prepare("SELECT * FROM audit_ereignisse WHERE objekt = 'benachrichtigung' AND aktion = 'chat_test'").all();
  assert.equal(audit.length, 1);
  assert.doesNotMatch(JSON.stringify(audit), /geheim-token/);
});

test('Einstellungen schreiben Audit ohne Geheimnisse', async (t) => {
  const { db, als } = umgebung(t);
  await sende(als(), 'chat', 'chat/einstellungen', { chat_aktiv: '1', chat_standard_bereiche: 'Rechnungen' });
  const audit = db.prepare("SELECT * FROM audit_ereignisse WHERE objekt = 'benachrichtigung' AND aktion = 'chat_einstellungen'").all();
  assert.equal(audit.length, 1);
  assert.doesNotMatch(JSON.stringify(audit), /geheim-token/);
});
