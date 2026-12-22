import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { migrateChatSchema } from '../../src/db/chatSchema.js';
import { loadConfig } from '../../src/config/env.js';
import { DEFAULTS } from '../../src/db/adminConfigRepo.js';

const FULL_ENV = {
  SESSION_SECRET: 'test-session-secret-please-ignore-1234567890',
  CT_BASE_URL: 'https://ct.example.org',
  CT_CLIENT_ID: 'client-id',
  CT_CLIENT_SECRET: 'test-ct-client-secret-please-ignore-1234567890',
  CT_REDIRECT_URI: 'https://portal.example.org/auth/callback',
  CT_GROUP_ID_BUCHHALTUNG: '10',
  CT_GROUP_ID_ADMIN: '20',
  CT_SYNC_SERVICE_TOKEN: 'test-ct-sync-service-token-please-ignore-1234567890',
  CT_CUSTOM_FIELD_IBAN: 'IBAN',
  CT_CUSTOM_FIELD_KONTOINHABER: 'Kontoinhaber',
  CRON_SECRET: 'test-cron-secret-please-ignore-1234567890',
  N8N_API_KEY: 'test-n8n-api-key-please-ignore-1234567890',
  DOWNLOAD_SIGNING_SECRET: 'test-download-signing-secret-please-ignore-1234567890',
  PUBLIC_BASE_URL: 'https://portal.example.org',
  SMTP_HOST: 'smtp.example.org',
  SMTP_USER: 'smtp-user',
  SMTP_PASS: 'smtp-pass',
  SMTP_FROM: 'portal@example.org',
};
const MATRIX_ENV = {
  MATRIX_HOMESERVER_URL: 'https://chat.example.org',
  MATRIX_SERVER_NAME: 'chat.example.org',
  MATRIX_BOT_ACCESS_TOKEN: 'test-matrix-bot-token-please-ignore-1234567890',
};

test('Chat-Schema: Tabellen und Spalten, idempotent', () => {
  const db = openDatabase(':memory:');
  migrateChatSchema(db);
  const tabellen = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const t of ['chat_raeume', 'chat_log', 'person_kanal_wahl', 'person_kanal_takt']) assert.ok(tabellen.includes(t), t);
  const spalten = db.prepare('PRAGMA table_info(personen)').all().map((c) => c.name);
  for (const s of ['ct_guid', 'chat_ruhezeit_von', 'chat_ruhezeit_bis']) assert.ok(spalten.includes(s), s);
});

test('Chat-Schema: CHECK-Constraints', () => {
  const db = openDatabase(':memory:');
  const ins = (status) => db.prepare(
    `INSERT INTO chat_log (person_id, typ, text, status, eingereiht_am, mail_betreff, mail_text, mail_empfaenger)
     VALUES ('1', 'zuweisung', 't', ?, 'x', 'b', 't', 'a@b.ch')`).run(status);
  assert.throws(() => ins('x'), /CHECK/);
  ins('eingereiht');
  assert.throws(() => db.prepare("INSERT INTO chat_raeume (person_id, status) VALUES ('1', 'x')").run(), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO person_kanal_wahl VALUES ('1', 'b', 'sms', 1)").run(), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO person_kanal_takt (person_id, kanal, taktung) VALUES ('1', 'chat', 'x')").run(), /CHECK/);
});

test('Chat-Vorgaben in admin_config', () => {
  assert.equal(DEFAULTS.chat_aktiv, '0');
  assert.equal(DEFAULTS.chat_standard_bereiche, '');
  assert.equal(DEFAULTS.chat_max_versuche, '6');
  assert.equal(DEFAULTS.chat_links_aktiv, '0');
});

test('Matrix-Konfiguration nur mit allen drei Variablen', () => {
  assert.equal(loadConfig(FULL_ENV).matrix, null);
  assert.deepEqual(loadConfig({ ...FULL_ENV, ...MATRIX_ENV }).matrix, {
    homeserverUrl: 'https://chat.example.org', serverName: 'chat.example.org', botAccessToken: MATRIX_ENV.MATRIX_BOT_ACCESS_TOKEN,
  });
  for (const k of Object.keys(MATRIX_ENV)) {
    const env = { ...FULL_ENV, ...MATRIX_ENV }; delete env[k];
    assert.equal(loadConfig(env).matrix, null, k);
  }
});
