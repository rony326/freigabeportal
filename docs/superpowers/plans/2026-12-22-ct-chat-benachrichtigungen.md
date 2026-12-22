# CT-Chat-Benachrichtigungen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Das Portal stellt personenbezogene Benachrichtigungen zusätzlich als Direktnachricht im ChurchTools-Chat (Matrix) zu, mit persönlicher Kanal-, Takt- und Ruhezeit-Wahl und automatischem Mail-Rückfall.

**Architecture:** Eine eigene Chat-Outbox (`chat_log`, gleiche Zustellmuster wie `mail_log`) und ein austauschbarer `chatTransport` (Matrix / In-Memory). `reiheBenachrichtigungEin` (`src/services/notify.js`) bleibt der einzige Einstieg: es löst die E-Mail-Adresse zur Person auf, entscheidet anhand der persönlichen Kanalwahl, ob eine Mail-Zeile, eine Chat-Zeile oder beides entsteht, und liefert beide Ergebnisse. Alle ~87 Aufrufer bleiben unverändert.

**Tech Stack:** Node 22 (ESM, `node:sqlite`, `node:test`), Express, EJS, `fetch` gegen die Matrix-Client-Server-API. Keine neue Abhängigkeit.

**Spec:** `docs/superpowers/specs/2026-12-22-ct-chat-benachrichtigungen-design.md`

## Global Constraints

- Chat ist Ergänzung; Standard bleibt «nur Mail». Globaler Admin-Schalter `chat_aktiv`, Standard aus; ohne `MATRIX_*`-Variablen ist das Feature aus und nichts ruft nach aussen.
- Matrix-ID: `@ct_<guid in Kleinbuchstaben>:<MATRIX_SERVER_NAME>` (Server `chat.church.tools`); nie gespeichert, immer abgeleitet. GUID kommt aus `GET /api/persons/{id}` (`data.guid`, Grossbuchstaben) und liegt in `personen.ct_guid`.
- Der Matrix-Token steht nur in `.env` (`MATRIX_BOT_ACCESS_TOKEN`), nie in der Datenbank, in Logs, Audit-Einträgen oder Antworten.
- Nur einseitig: keine Antworten, keine Freigaben über den Chat.
- Ausgeschlossen vom Chat (immer Mail): `sync-fehler`, `iban-warnung`, `spesen-bestaetigung` (trägt PDF-Anhänge), `audit-pruefnummer`, `testmail`.
- Chat-Text: nur Ereignis, Belegart, Vorgangsnummer (`jobId`) und Link; **keine** Beträge, IBAN, Kreditoren, Dateinamen, Namen Dritter, Kommentar- oder Grundtexte. Link folgt dem eigenen Admin-Schalter `chat_links_aktiv` (Standard '0', unabhängig von `mail_links_aktiv`; aus: derselbe Verweis wie in Mails über `verweisFuerLink`/`LINK_VARIABLEN` aus `src/services/mailVerweis.js`). Nur Klartext.
- Einwilligung: Chat gilt erst bei Zustand `aktiv`; bis dahin Mail. Kein automatisches Einladen.
- Rückfall: Nach dem letzten Fehlversuch (oder bei Zustand ≠ `aktiv` zum Einreihzeitpunkt) wird dieselbe Benachrichtigung als Mail eingereiht. Eine Benachrichtigung darf nie nur im Chat verloren gehen. Ist weder Mail noch (aktiver) Chat gewählt, gilt Mail.
- Taktung pro Kanal: sofort | taeglich | woechentlich; Digest-Uhrzeit im Viertelstundenraster, bei wöchentlich mit Wochentag (1 = Montag … 7 = Sonntag); Admin-Wert ist Standard. `IMMER_SOFORT_TYPEN` (`notify.js`) werden nie gebündelt.
- Ruhezeit nur für den Chat (Von/Bis `HH:MM`, auch über Mitternacht, Zeitzone Europe/Zurich, Standard leer; die in der Spec erwähnte optionale Wochenend-Ruhezeit entfällt vorerst, YAGNI). Nur `sicherheitsalarm` und `iban-aenderung` durchbrechen sie.
- Wartungsmodus (`istWartungsmodusAktiv`): nichts senden, keinen Versuch zählen.
- Alle neuen POST-Routen CSRF-geschützt (`csrfSweep.test.js`); neue Seiten ohne Inline-Skripte ohne Nonce (CSP).
- Im Testmodus (`config.testmodus`) kein Aufruf nach aussen.
- Texte der Oberfläche auf Deutsch (Schweizer Schreibweise, «ss», Du-Form wie im Portal); Code-Kommentare deutsch.
- Version: Patch-Anhebung auf `1.4.22` in `package.json` und Fusszeile (siehe Task 12). Commits enden mit `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Arbeit auf Branch `feature/ct-chat-benachrichtigungen`.

## Review Focus

1. Person teilt die Mailadresse mit einer zweiten aktiven Person → kein Chat (Mail wie bisher), nie an die falsche Person.
2. Person wählt «nur Chat», ist aber nicht `aktiv` oder hat keine `ct_guid` → es geht Mail, nicht nichts.
3. Ruhezeit über Mitternacht und an der Sommer-/Winterzeit-Grenze; mehrere zurückgehaltene Nachrichten kommen als eine Sammelnachricht, nicht als Schwall.
4. Matrix antwortet 429 / 5xx / Netzwerkfehler / Timeout → Retry mit Backoff, nach dem Limit Mail, Token taucht in keiner Fehlermeldung auf.
5. Raum wurde vom Empfänger verlassen oder gelöscht (Matrix-Fehler `M_FORBIDDEN`/`M_NOT_FOUND`) → Zustand zurück auf `nicht_eingeladen`, Mail-Rückfall, Hinweis im Portal.

---

### Task 1: Schema, Konfiguration, Vorgaben

**Files:**
- Create: `src/db/chatSchema.js`
- Modify: `src/db/index.js` (Spalten in `PERSONEN_TABLE_MIGRATIONS` ~Z. 105; `migrateChatSchema(db)` im Start nach `migrateMailZustellung`, vor `migrateSecuritySchema`)
- Modify: `src/config/env.js` (Block `matrix`), `.env.example`
- Modify: `src/db/adminConfigRepo.js` (Standardwerte)
- Test: `test/unit/chatSchema.test.js`

**Interfaces:**
- Produces: Spalten `personen.ct_guid TEXT`, `personen.chat_ruhezeit_von TEXT`, `personen.chat_ruhezeit_bis TEXT`.
- Produces: Tabelle `chat_raeume(person_id TEXT PRIMARY KEY, raum_id TEXT, status TEXT CHECK IN ('nicht_eingeladen','eingeladen','aktiv','fehler') DEFAULT 'nicht_eingeladen', eingeladen_am TEXT, aktiv_seit TEXT, letzter_fehler TEXT, letzter_fehler_am TEXT, letzter_check_am TEXT)` (kein Fremdschlüssel, wie `mail_anhaenge`).
- Produces: Tabelle `chat_log(id INTEGER PK AUTOINCREMENT, person_id TEXT NOT NULL, typ TEXT NOT NULL, job_id INTEGER, text TEXT NOT NULL, status TEXT CHECK IN ('eingereiht','geplant','versendet','fehlgeschlagen'), fehler_details TEXT, eingereiht_am TEXT NOT NULL, versuche INTEGER DEFAULT 0, naechster_versuch_am TEXT, sperre_token TEXT, sperre_bis TEXT, versendet_am TEXT, mail_betreff TEXT NOT NULL, mail_text TEXT NOT NULL, mail_empfaenger TEXT NOT NULL, rueckfall_mail_id INTEGER)`; Index auf `(status, naechster_versuch_am)`.
- Produces: Tabelle `person_kanal_wahl(person_id TEXT, bereich TEXT, kanal TEXT CHECK IN ('mail','chat'), aktiv INTEGER NOT NULL, PRIMARY KEY(person_id, bereich, kanal))`.
- Produces: Tabelle `person_kanal_takt(person_id TEXT, kanal TEXT CHECK IN ('mail','chat'), taktung TEXT NULL CHECK IN ('sofort','taeglich','woechentlich'), uhrzeit TEXT NULL, wochentag INTEGER NULL, digest_zuletzt_am TEXT NULL, PRIMARY KEY(person_id, kanal))`.
- Produces: `config.matrix = { homeserverUrl, serverName, botAccessToken } | null` (null, wenn eine der drei Variablen fehlt).
- Produces: `admin_config`-Schlüssel `chat_aktiv` ('0'), `chat_standard_bereiche` ('' = kommagetrennte Bereiche, für die Chat Standard ist), `chat_max_versuche` ('6'), `chat_links_aktiv` ('0').

- [ ] **Step 1: Failing test** `chatSchema.test.js`: `openDatabase(':memory:')` zweimal migrieren (idempotent) und prüfen, dass die vier Tabellen und die drei `personen`-Spalten existieren; `chat_log.status`-CHECK lehnt `'x'` ab; `loadConfig` mit allen drei `MATRIX_*` liefert `config.matrix`, ohne eine davon `null`.
- [ ] **Step 2: Run** `node --test test/unit/chatSchema.test.js` → FAIL.
- [ ] **Step 3: Implement** `migrateChatSchema(db)` im Muster von `sicherheitsalarmSchema.js` (SAVEPOINT, `CREATE TABLE IF NOT EXISTS`), Spalten über `PERSONEN_TABLE_MIGRATIONS`, `matrix`-Block in `env.js` (`MATRIX_BOT_ACCESS_TOKEN` über `requiredSecret`, nur wenn gesetzt), `.env.example` mit Kommentar, Defaults in `adminConfigRepo.js` nach dem Muster der vorhandenen Schlüssel.
- [ ] **Step 4: Run** Test → PASS; `node --test test/unit/db.test.js test/unit/adminConfigRepo.test.js` → PASS.
- [ ] **Step 5: Commit** `feat: Chat-Schema und Matrix-Konfiguration`.

---

### Task 2: chatTransport (Matrix und In-Memory)

**Files:**
- Create: `src/services/chatTransport.js`
- Test: `test/unit/chatTransport.test.js`

**Interfaces:**
- Produces: `matrixIdFuer(matrixConfig, guid) -> string|null` (`null` bei leerer GUID; `@ct_` + `guid.toLowerCase()` + `:` + `serverName`).
- Produces: `createMatrixTransport(matrixConfig, { fetchFn = fetch, timeoutMs = 15000 }) -> chatTransport`.
- Produces: `createMemoryTransport({ verhalten }) -> chatTransport` mit `gesendet: Array<{raumId, text}>`; `verhalten` darf `fehler`-Callbacks pro Methode setzen (für Tests der anderen Tasks).
- Produces (Schnittstelle `chatTransport`): 
  - `legeDirektraumAn(matrixId) -> Promise<{ raumId: string }>` (`POST /_matrix/client/v3/createRoom` mit `is_direct: true`, `preset: 'trusted_private_chat'`, `invite: [matrixId]`)
  - `sendeText(raumId, text, txnId) -> Promise<{ eventId: string }>` (`PUT /_matrix/client/v3/rooms/{raumId}/send/m.room.message/{txnId}`, `msgtype: 'm.text'`)
  - `beitrittsStatus(raumId, matrixId) -> Promise<'invite'|'join'|'leave'|'unbekannt'>` (Mitgliedschaft aus `GET /_matrix/client/v3/rooms/{raumId}/state/m.room.member/{matrixId}`; 404 → `'unbekannt'`)
  - Fehler: `class ChatTransportFehler extends Error { code, dauerhaft: boolean, retryNachMs }` — `dauerhaft` für `M_FORBIDDEN`/`M_NOT_FOUND`; 429 liest `retry_after_ms`. Fehlermeldung enthält nie den Token oder die URL mit Token.

- [ ] **Step 1: Failing tests** mit gestubbtem `fetchFn`: (a) `matrixIdFuer(cfg,'CF21E4FD-183A-4AED-A7E7-35D0D4BFB0E4')` ergibt `@ct_cf21e4fd-183a-4aed-a7e7-35d0d4bfb0e4:chat.church.tools`; (b) `legeDirektraumAn` sendet `Authorization: Bearer <token>` und Body mit `is_direct:true` und `invite`; (c) `sendeText` nutzt dieselbe `txnId` bei Wiederholung im Pfad; (d) HTTP 429 mit `retry_after_ms: 2000` wirft `ChatTransportFehler` mit `retryNachMs === 2000`, `dauerhaft === false`; (e) `M_FORBIDDEN` wirft `dauerhaft === true`; (f) Netzwerkfehler/Timeout wirft nicht-dauerhaft und `error.message` enthält den Token nicht; (g) im Testmodus (`matrixConfig.testmodus`) kein `fetchFn`-Aufruf — stattdessen Memory-Transport über `erzeugeChatTransport(config)`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** beide Transporte plus `erzeugeChatTransport(config) -> chatTransport|null` (null, wenn `config.matrix` fehlt; Memory-Transport bei `config.testmodus`). URL-Teile mit `encodeURIComponent`; Basis-URL aus `homeserverUrl` über `new URL`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: chatTransport für Matrix mit In-Memory-Variante`.

---

### Task 3: GUID erfassen

**Files:**
- Modify: `src/db/personenRepo.js` (neue Funktion), `src/services/sync.js` (beim Profilabruf speichern)
- Test: `test/unit/personenCtGuid.test.js`, ergänzend in vorhandenem Sync-Test (`test/unit/sync*.test.js`)

**Interfaces:**
- Produces: `setzeCtGuid(db, personId, guid) -> void` (speichert `String(guid).trim().toLowerCase()`; leere/ungültige Werte setzen auf NULL; gültig = UUID-Muster).
- Produces: `ladeCtGuid(db, config, personId) -> Promise<string|null>` in `src/services/chatKonto.js` (ruft `fetchPersonById(config, config.churchtools.syncServiceToken, personId)`, speichert via `setzeCtGuid`, liefert die GUID; wirft nicht, sondern liefert `null` bei CT-Fehler).

- [ ] **Step 1: Failing tests:** `setzeCtGuid` lowercased und verwirft «abc»; Sync-Test: ein gestubbtes `fetchPersonById` mit `guid: 'CF21E4FD-…'` führt zu `personen.ct_guid` in Kleinbuchstaben; fehlendes `guid` überschreibt eine vorhandene GUID **nicht**.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `setzeCtGuid`; in `runPersonenSync` dort, wo das Profil bereits geladen wird, nach dem Speichern der Person aufrufen (nur wenn `data.guid` vorhanden); `ladeCtGuid` in neuer Datei `src/services/chatKonto.js` (Rest in Task 5).
- [ ] **Step 4: Run** Tests + `node --test test/unit/sync*.test.js` → PASS.
- [ ] **Step 5: Commit** `feat: ChurchTools-GUID der Personen speichern`.

---

### Task 4: Kanalwahl, Bereichszuordnung und Zeitlogik

**Files:**
- Create: `src/services/kanalwahl.js`, `src/db/chatRepo.js`
- Test: `test/unit/kanalwahl.test.js`

**Interfaces:**
- Produces (`chatRepo.js`): `getChatRaum(db, personId)`, `speichereChatRaum(db, personId, felder)`, `setzeKanalWahl(db, personId, bereich, kanal, aktiv)`, `listKanalWahl(db, personId)`, `getKanalTakt(db, personId, kanal)`, `setzeKanalTakt(db, personId, kanal, { taktung, uhrzeit, wochentag })`, `setzeRuhezeit(db, personId, von, bis)`, `markiereDigestGesendet(db, personId, kanal, isoZeit)`.
- Produces (`kanalwahl.js`):
  - `CHAT_AUSGESCHLOSSENE_TYPEN: Set<string>`, `DURCHBRICH_RUHEZEIT_TYPEN = new Set(['sicherheitsalarm','iban-aenderung'])`.
  - `bereichFuerTyp(typ) -> string|null` (über `EREIGNISSE.find(e => e.vorlagenTyp === typ)?.bereich`).
  - `personFuerChat(db, email) -> person|null` (genau eine aktive Person mit dieser Adresse, sonst `null`).
  - `kanalEntscheidung(db, { person, typ }) -> { mail: boolean, chat: boolean }` — Regeln: Chat nur wenn `chat_aktiv='1'`, Typ nicht ausgeschlossen, Bereich bekannt, `chat_raeume.status==='aktiv'`, `ct_guid` gesetzt, Chat für den Bereich gewählt (Person-Zeile, sonst Admin-Standard `chat_standard_bereiche`); Mail wenn für den Bereich gewählt (Standard an) **oder** `chat === false`.
  - `taktFuer(db, personId, kanal) -> { taktung, uhrzeit: 'HH:MM', wochentag: 1..7 }` (Person-Wert, sonst Mail: `personen.benachrichtigung`/Admin-Standard; Chat: Admin-Standard `mail_standard_benachrichtigung`; Uhrzeit sonst `mail_batching_stunde/minute`; Wochentag sonst `digestWochentag(db)`).
  - `fruehesterChatZeitpunkt(person, typ, jetzt) -> Date` (Ruhezeit-Ende, sonst `jetzt`; durchbrechende Typen immer `jetzt`).
  - `digestFaellig(takt, { jetzt, zuletztAm }) -> boolean` (Uhrzeit erreicht, heute/Wochentag noch nicht gesendet; Zürcher Zeit).

- [ ] **Step 1: Failing tests** (reine Funktionen, feste `jetzt`-Werte): Entscheidungstabelle (Chat aus global → nur Mail; Typ `sync-fehler` → nur Mail; nicht `aktiv` → nur Mail; nur-Chat gewählt + aktiv → `{mail:false, chat:true}`; nur-Chat gewählt + nicht aktiv → `{mail:true, chat:false}`; beides); `personFuerChat` mit geteilter Adresse → `null`; `fruehesterChatZeitpunkt` für Ruhezeit 22:00–07:00 um 23:30 → nächster Tag 07:00 Zürcher Zeit, um 12:00 → `jetzt`, `sicherheitsalarm` um 23:30 → `jetzt`, sowie ein Fall am 2027-03-28 (Beginn Sommerzeit); `digestFaellig` täglich 07:00: 06:59 → false, 07:00 → true, nach `zuletztAm` heute → false; wöchentlich Montag.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** beide Dateien; Zeitumrechnung über `Intl.DateTimeFormat` mit `Europe/Zurich` wie `zuercherWochentag` in `benachrichtigung.js` (keine neue Bibliothek).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: Kanalwahl, Taktung und Ruhezeit-Logik`.

---

### Task 5: Chat-Zugang (Einladung, Status, Testnachricht)

**Files:**
- Modify: `src/services/chatKonto.js` (aus Task 3)
- Test: `test/unit/chatKonto.test.js`

**Interfaces:**
- Consumes: `erzeugeChatTransport`, `matrixIdFuer` (Task 2), `ladeCtGuid` (Task 3), `getChatRaum`/`speichereChatRaum` (Task 4).
- Produces: `chatVerfuegbar(db, config) -> boolean` (`chat_aktiv==='1'` und `config.matrix`).
- Produces: `aktiviereChat(db, config, transport, personId) -> Promise<{ status }>` — holt fehlende GUID per `ladeCtGuid`; ohne GUID → Status `fehler` mit Hinweis; legt Direktraum an (nur wenn kein `raum_id`), setzt `eingeladen` + `eingeladen_am`; `ChatTransportFehler` → Status `fehler` + `letzter_fehler` (ohne Token).
- Produces: `aktualisiereBeitritt(db, config, transport, personId) -> Promise<status>` — `join` → `aktiv` (+`aktiv_seit`), `leave`/`unbekannt` nach vorheriger Einladung → `nicht_eingeladen` (Raum verlassen/gelöscht), `invite` → bleibt `eingeladen`.
- Produces: `aktualisiereAlleEingeladenen(db, config, transport) -> Promise<number>` (für den Job; auch `aktiv`-Räume werden einmal pro Lauf auf Verlassen geprüft, höchstens 50 pro Lauf, ältester `letzter_check` zuerst — Spalte `letzter_check_am` in `chat_raeume` ergänzen).
- Produces: `sendeTestnachricht(db, config, transport, personId) -> Promise<{ ok: boolean, fehler?: string }>` (nur bei `aktiv`).

- [ ] **Step 1: Failing tests** mit Memory-Transport: Aktivieren legt Raum an und setzt `eingeladen`; zweites Aktivieren legt keinen zweiten Raum an; ohne GUID und ohne CT-Antwort → `fehler`; `join` → `aktiv`; Raum verlassen (`leave`) → `nicht_eingeladen`; Testnachricht bei `eingeladen` → `ok:false`; Testnachricht bei `aktiv` landet in `transport.gesendet`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (`letzter_check_am` ist in Task 1 bereits angelegt).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: Chat aktivieren, Beitrittsstatus und Testnachricht`.

---

### Task 6: Chat-Texte

**Files:**
- Create: `src/services/chatTexte.js`
- Modify: `src/db/adminConfigRepo.js` (Standardtexte `chat_vorlage_<typ>`), `src/services/mailTemplates.js` nur falls ein Typ-Schlüssel-Helfer wiederverwendbar ist
- Test: `test/unit/chatTexte.test.js`

**Interfaces:**
- Produces: `CHAT_VARIABLEN = ['empfaengerName','belegArt','vorgangsnummer','link','portalName','stunden']`.
- Produces: `renderChatText(db, typ, { jobId, variablen }) -> string` — Vorlage aus `admin_config` `chat_vorlage_<typ>`, Rückfall auf einen kurzen Standardtext je Typ («Neue %belegArt% zugewiesen (Nr. %vorgangsnummer%). %link%»); Variablen werden auf `CHAT_VARIABLEN` gefiltert (alles andere wird nicht eingesetzt, Platzhalter unbekannter Variablen bleiben leer); `vorgangsnummer` = `jobId`; Werte ohne Zeilenumbrüche, je höchstens 200 Zeichen; Link nach `chatLinksAktiv(db)` (neu in `chatTexte.js`: `getConfigValue(db,'chat_links_aktiv') === '1'`) über `renderTemplate(..., { links: chatLinksAktiv(db) })`; Verhalten unabhängig von `mail_links_aktiv`.

- [ ] **Step 1: Failing tests:** Text enthält `belegArt` und Nummer; Variablen `kreditorName`, `betrag`, `iban`, `jobDateiname`, `grund` aus `variablen` erscheinen **nie** im Ergebnis, auch nicht wenn die Vorlage `%betrag%` enthält; Zeilenumbruch in `empfaengerName` wird entfernt; bei `chat_links_aktiv='0'` steht kein `http` und der Verweis entspricht dem der Mail (auch wenn `mail_links_aktiv='1'`); bei `chat_links_aktiv='1'` steht der Link auch dann, wenn `mail_links_aktiv='0'`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** über das vorhandene `renderTemplate` (Signatur siehe `mailTemplates.js`); Standardtexte für alle Typen, die Chat dürfen (Typen aus `EREIGNISSE` ohne die ausgeschlossenen).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: Chat-Texte mit Variablen-Whitelist`.

---

### Task 7: Chat-Outbox und Zustellung mit Rückfall

**Files:**
- Create: `src/services/chatZustellung.js`
- Modify: `src/db/chatRepo.js` (Outbox-Funktionen)
- Test: `test/unit/chatZustellung.test.js`

**Interfaces:**
- Consumes: `chatTransport` (Task 2), `fruehesterChatZeitpunkt`/`taktFuer` (Task 4), `renderChatText` (Task 6), `reiheMailEin` (`mailZustellung.js`), `istWartungsmodusAktiv`.
- Produces: `reiheChatEin(db, { person, typ, jobId, variablen, mail: { betreff, text, empfaenger }, geplant = false, jetzt = Date.now() }) -> { id, status }` — schreibt `chat_log` (`status` `'eingereiht'` oder `'geplant'`, `naechster_versuch_am` = `fruehesterChatZeitpunkt`, `mail_*` für den Rückfall).
- Produces: `stelleChatZu(db, transport, id, { jetzt }) -> Promise<{ id, status, beansprucht }>` — Sperre/Token wie `mailZustellung.beanspruche`; Wartungsmodus → nichts; Erfolg → `versendet`; nicht dauerhafter Fehler → Backoff `wartezeitNachVersuch` (aus `mailZustellung.js`, wiederverwenden) bis `chat_max_versuche`, `retryNachMs` wird respektiert; dauerhafter Fehler (`ChatTransportFehler.dauerhaft`) → sofort `fehlgeschlagen` und `chat_raeume` auf `nicht_eingeladen` + `letzter_fehler`.
- Produces: bei Endzustand `fehlgeschlagen` genau einmal `rueckfallAufMail(db, zeile)`: `reiheMailEin(db, { typ, jobId, empfaenger: zeile.mail_empfaenger, betreff: zeile.mail_betreff, text: zeile.mail_text })`, `rueckfall_mail_id` setzen, Audit-Eintrag (gleiches Insert-Muster wie `routes/admin/benachrichtigungen.js:183`, Ereignis `chat_zustellung_fehlgeschlagen`).
- Produces: `stelleFaelligeChatsZu(db, transport, { jetzt }) -> Promise<{ versendet, wiederholung, fehlgeschlagen }>` (höchstens 200 Zeilen je Lauf).

- [ ] **Step 1: Failing tests** (Memory-Transport, feste Zeiten): Erfolg → `versendet`, Text im Transport; transienter Fehler → bleibt `eingereiht`, `naechster_versuch_am` wächst, Versuch 6 → `fehlgeschlagen` und **eine** Mail-Zeile mit Betreff/Text der Mail (nicht des Chats), zweiter Lauf erzeugt keine zweite Mail; `dauerhaft`-Fehler → sofort `fehlgeschlagen` + Mail + `chat_raeume.status === 'nicht_eingeladen'`; Wartungsmodus → nichts beansprucht, `versuche` unverändert; parallele Auslösung derselben Zeile sendet einmal; Ruhezeit: `naechster_versuch_am` liegt am Ruhezeit-Ende, `stelleFaelligeChatsZu` davor sendet nichts; Fehlermeldung in `fehler_details` enthält den Token nicht.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** nach dem Muster von `mailZustellung.js` (Sperre `SPERRE_MS`, `inTransaktion`-Helfer ggf. aus `mailZustellung.js` exportieren statt kopieren).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: Chat-Outbox mit Wiederholung und Mail-Rückfall`.

---

### Task 8: Einbindung in `notify.js` (Aufrufer bleiben unverändert)

**Files:**
- Modify: `src/services/notify.js` (`reiheBenachrichtigungEin`, `sendNotification`, `sendeNotificationsImHintergrund`), `src/services/mailZustellung.js` (`stelleEintraegeZu`)
- Modify: die Aufrufer, die `eintrag.id` ohne Statusprüfung verwenden — per `grep -n "\.id" ` an den Stellen aus `vorgangUmhaengen.js`, `kommentare.js`, `rapporte.js`, `cronJobs.js` (Zeilen ~175–340, ~856–870) prüfen und nur dort anpassen, wo `id === null` Schaden anrichtet
- Test: `test/unit/notifyChat.test.js`

**Interfaces:**
- Consumes: `personFuerChat`, `kanalEntscheidung`, `taktFuer` (Task 4), `reiheChatEin` (Task 7).
- Produces: `reiheBenachrichtigungEin` liefert weiterhin `{ id, status }` für die Mail und zusätzlich `chat: { id, status } | null`. Bei «nur Chat» ist `id: null, status: 'chat'`; sonst unverändert.
- Produces: `sendNotification`, `sendeNotificationsImHintergrund` und `stelleEintraegeZu` behandeln `status === 'chat'` wie `'geplant'` (nichts zu versenden) und stellen `chat` selbst zu (`stelleChatZu` über einen `chatTransport`-Parameter `opts.chatTransport`; ohne Transport bleibt die Zeile `eingereiht`, `mail-zustellung` holt sie).
- Produces: Der Chat nutzt die Taktung des Chat-Kanals (`taktFuer(db, person.id, 'chat')`), `IMMER_SOFORT_TYPEN` bleiben sofort; `geplant` für Digest.

- [ ] **Step 1: Failing tests** (frische DB, Stub-Mailer, Memory-Transport): (a) Person ohne Chatwahl → exakt bisheriges Ergebnis, `chat === null`, keine `chat_log`-Zeile; (b) Mail+Chat → eine `mail_log`- und eine `chat_log`-Zeile, beide zugestellt; (c) nur Chat, `aktiv` → keine `mail_log`-Zeile, `status === 'chat'`, `sendNotification` wirft nicht und stellt zu; (d) nur Chat, nicht `aktiv` → Mail wie bisher; (e) geteilte Adresse → nur Mail; (f) Typ `sync-fehler` → nur Mail; (g) Vertretung: `sendNotificationMitVertretung` stellt der Vertretung über deren **eigene** Wahl zu; (h) Chat-Takt `taeglich` → `chat_log.status === 'geplant'`, `reminder` bleibt sofort; (i) Wartungsmodus → nichts gesendet.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** In `reiheBenachrichtigungEin` nach dem Rendern: `person = personFuerChat(db, to)`; `entscheidung = person ? kanalEntscheidung(...) : { mail: true, chat: false }`; Mail-Zeile nur bei `entscheidung.mail`; Chat-Zeile bei `entscheidung.chat` über `reiheChatEin` mit dem bereits gerenderten Mail-Betreff/-Text als Rückfall. Beide Einreihungen in **einer** Transaktion (`inTransaktion` aus `mailZustellung.js` exportieren), damit nie nur ein Teil gespeichert wird.
- [ ] **Step 4: Run** `node --test test/unit/notifyChat.test.js test/unit/benachrichtigung.test.js test/unit/cronJobs.test.js` → PASS; danach die ganze Suite `node --test --test-concurrency=2 'test/{unit,integration,sicherheit}/**/*.test.js'` → PASS.
- [ ] **Step 5: Commit** `feat: Chat als zweiter Zustellkanal in notify.js`.

---

### Task 9: Chat-Digest, persönliche Digest-Zeiten, Hintergrundlauf

**Files:**
- Modify: `src/services/chatZustellung.js` (`stelleChatDigestsZu`), `src/services/cronJobs.js` (`runMailZustellungJobInternal` ~Z. 799–820, `runMailDigestJobInternal` ~Z. 726), `src/services/scheduler.js` (Job-Übergabe `chatTransport`), `src/index.js` bzw. `src/app.js` (Transport einmal erzeugen)
- Test: `test/unit/chatDigest.test.js`, Ergänzung in `test/unit/benachrichtigung.test.js`

**Interfaces:**
- Consumes: `digestFaellig`, `taktFuer`, `markiereDigestGesendet` (Task 4), `aktualisiereAlleEingeladenen` (Task 5), `stelleFaelligeChatsZu` (Task 7).
- Produces: `stelleChatDigestsZu(db, transport, { jetzt }) -> Promise<{ versendet, fehlgeschlagen }>` — pro Person mit eigener oder Standard-Taktung `taeglich`/`woechentlich`, deren `digestFaellig` zutrifft: alle `geplant`-Zeilen zu **einer** Sammelnachricht («N Ereignisse warten auf Dich» + Liste «Belegart Nr. X» + Link zu `/pool`), Zeilen werden `versendet`, `markiereDigestGesendet`. Schlägt die Sammelnachricht endgültig fehl, geht der Rückfall als Mail pro Zeile.
- Produces: persönliche **Mail**-Digest-Zeit: `runMailDigestJobInternal` überspringt Empfänger, deren Person eine eigene `uhrzeit` in `person_kanal_takt` (Kanal `mail`) hat; diese werden im 5-Minuten-Lauf von `mail-zustellung` über `digestFaellig` bedient (`stelleDigestZu` wie bisher).
- Produces: `mail-zustellung`-Lauf ruft zusätzlich `stelleFaelligeChatsZu`, `stelleChatDigestsZu`, `aktualisiereAlleEingeladenen` und die persönlichen Mail-Digests; das Cron-Protokoll bekommt die Zählung im `details`-Text. Protokolliert wird weiterhin nur bei Arbeit (`cron_log` ändert sich nicht, kein neuer Jobname).

- [ ] **Step 1: Failing tests:** zwei zurückgehaltene Chat-Zeilen einer Person ergeben **eine** Sendung; Person mit Digest-Uhrzeit 08:15 bekommt um 08:10 nichts, um 08:15 die Sammelnachricht, im nächsten Lauf nichts mehr; wöchentlich nur am gewählten Wochentag; Person mit eigener Mail-Digest-Zeit wird vom Tagesjob `mail-digest` übersprungen und im `mail-zustellung`-Lauf bedient; Person ohne eigene Zeit verhält sich unverändert (bestehende Tests grün); Ruhezeit-zurückgehaltene Sofort-Nachrichten kommen nach dem Ende als eine Sammelnachricht.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Ruhezeit-Sammlung: mehrere fällige `eingereiht`-Zeilen derselben Person im selben Lauf werden zu einer Nachricht zusammengefasst (gemeinsame Hilfsfunktion mit dem Digest).
- [ ] **Step 4: Run** neue Tests und `node --test test/unit/benachrichtigung.test.js test/unit/cronJobs.test.js` → PASS.
- [ ] **Step 5: Commit** `feat: Chat-Digest und persönliche Digest-Uhrzeiten`.

---

### Task 10: Persönliche Seite `/meine-benachrichtigungen`

**Files:**
- Modify: `src/routes/meineBenachrichtigungen.js`, `views/meine-benachrichtigungen.ejs`, ggf. `public/css/…` (Stil an vorhandene Formulare anlehnen), `docs/anleitung`-Texte nicht hier (Task 12)
- Test: `test/integration/meineBenachrichtigungenChat.test.js`; Eintrag in `test/integration/csrfSweep.test.js` nur falls der Sweep Routen nicht automatisch erfasst

**Interfaces:**
- Consumes: `aktiviereChat`, `sendeTestnachricht`, `aktualisiereBeitritt` (Task 5), `setzeKanalWahl`/`setzeKanalTakt`/`setzeRuhezeit` (Task 4), `BEREICHE` (`benachrichtigungsEreignisse.js`).
- Produces: Routen (alle CSRF-geschützt, nur eigene Person): `POST /meine-benachrichtigungen/chat/aktivieren`, `POST /meine-benachrichtigungen/chat/test`, `POST /meine-benachrichtigungen/kanaele` (Haken Mail/Chat je Bereich, Taktung/Uhrzeit/Wochentag je Kanal, Ruhezeit Von/Bis). Die bestehende `POST /` (Mail-Bündelung) bleibt kompatibel.
- Produces: Anzeige: Chat-Bereich nur, wenn `chatVerfuegbar`; Status (nicht eingeladen / eingeladen: «Einladung im CT-Chat annehmen» / aktiv / fehler: «Chat nicht erreichbar, Du bekommst Mail»); Knöpfe «Chat aktivieren» (nur wenn nicht aktiv und CT `canChat` nicht ausdrücklich `false`), «Testnachricht senden» (nur aktiv); Tabelle Bereiche × {Mail, Chat}; Chat-Haken deaktiviert, solange nicht `aktiv`.
- Validierung: Uhrzeit `HH:MM` mit Minuten ∈ {00,15,30,45}; Wochentag 1–7; Ruhezeit beide oder keine; ungültig → 422 mit Fehlermeldung, nichts gespeichert; «Mail» aller Bereiche abwählen **und** Chat inaktiv ist erlaubt (Mail gilt trotzdem), die Seite weist darauf hin.

- [ ] **Step 1: Failing tests** (Express-App wie in bestehenden Integrationstests): Aktivieren legt Raum an und zeigt «Einladung im CT-Chat annehmen»; Testnachricht bei `aktiv` → Flash «gesendet», bei nicht aktiv 409/Hinweis; Speichern der Kanäle persistiert; Uhrzeit `08:07` → 422; fremde `person_id` im Body wird ignoriert (immer `req.currentPerson`); POST ohne CSRF-Token → 403; bei `chat_aktiv='0'` fehlt der Chat-Block, die Seite verhält sich wie vorher.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** Routen und View; die View bleibt ohne Inline-Skript; Beitrittsstatus wird beim Seitenaufruf einmalig per `aktualisiereBeitritt` aufgefrischt, wenn `eingeladen`.
- [ ] **Step 4: Run** `node --test test/integration/meineBenachrichtigungenChat.test.js test/integration/csrfSweep.test.js test/integration/cspSweep.test.js` → PASS.
- [ ] **Step 5: Commit** `feat: Chat-Einstellungen in Meine Benachrichtigungen`.

---

### Task 11: Admin-Einstellungen

**Files:**
- Modify: `src/routes/admin/benachrichtigungen.js`, `src/services/benachrichtigungsEreignisse.js` (Chat-Text-Feld je Ereignis), zugehörige View unter `views/admin/…` (per `grep -rn "benachrichtigungen" views/admin` finden)
- Test: `test/integration/adminChat.test.js`

**Interfaces:**
- Consumes: `CHAT_VARIABLEN`, `renderChatText` (Task 6), `chatVerfuegbar`.
- Produces: im Abschnitt «Allgemein» ein Block «CT-Chat»: Schalter `chat_aktiv`, Schalter «Links im Chat senden (aus: nur Verweise ohne anklickbaren Link)» (`chat_links_aktiv`, gleiche Beschriftung und Erläuterung wie bei «Links in Mails»), Bereiche mit Chat als Standard (`chat_standard_bereiche`), Hinweis wenn `MATRIX_*` fehlen (Schalter gesperrt), Knopf «Testnachricht an mich». Pro Ereignis (ausser den ausgeschlossenen Typen) ein Feld «Chat-Text» (`chat_vorlage_<typ>`) mit Live-Vorschau über denselben Renderer und der Hinweisliste der erlaubten Variablen (`CHAT_VARIABLEN`); unbekannte Platzhalter werden beim Speichern abgelehnt (422).
- Rechte: wie die übrige Seite (`requirePermission`-Muster aus der Datei übernehmen); Änderungen ins Audit-Log nach dem vorhandenen Muster der Datei.

- [ ] **Step 1: Failing tests:** Speichern von `chat_aktiv` ohne Berechtigung → 403; `chat_links_aktiv` lässt sich unabhängig von `mail_links_aktiv` ein- und ausschalten; ohne `config.matrix` lässt sich `chat_aktiv` nicht einschalten (422); Chat-Text mit `%betrag%` → 422; gültiger Text wird gespeichert und in der Vorschau gerendert; Ereignis `sync-fehler` zeigt kein Chat-Feld.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** nach dem bestehenden Muster der Seite.
- [ ] **Step 4: Run** → PASS (plus `node --test test/unit/benachrichtigungsEreignisse.test.js`).
- [ ] **Step 5: Commit** `feat: Admin-Einstellungen für den CT-Chat`.

---

### Task 12: Dokumentation, Version, Gesamtprüfung

**Files:**
- Modify: `docs/geplante-jobs-und-benachrichtigungen.md`, `docs/personen-sync.md`, `docs/datenmodell.md`, `docs/betrieb-und-nutzung.md` (Bot-Konto anlegen, `MATRIX_*`, Einladung), `docs/code-landkarte.md`, `.env.example` (schon Task 1), `package.json` (`1.4.22`), Fusszeilen-Version (per `grep -rn "1.4.21" --include=*.js --include=*.ejs --include=*.json .` finden und nachziehen)
- Test: bestehende Suites

- [ ] **Step 1:** Doku nachführen: neue Tabellen/Spalten, Kanalregeln (Entscheidungstabelle), Ruhezeit, Rückfall, Betriebsablauf «Bot-Konto in CT anlegen, Token in `.env`, `chat_aktiv` einschalten, Testnachricht», bekannte Grenze (undokumentierte Matrix-Nutzung, CT-Update kann sie ändern).
- [ ] **Step 2:** Version auf `1.4.22` anheben (alle Fundstellen).
- [ ] **Step 3: Run** `node --test --test-concurrency=2 'test/{unit,integration,sicherheit}/**/*.test.js'` → alles PASS.
- [ ] **Step 4: Run** `npm run test:responsive` und `npm run test:verhalten` (Playwright-Umgebung laut Memory `reference_browser_pruefungen`) → PASS.
- [ ] **Step 5: Commit** `docs: CT-Chat-Benachrichtigungen; Version 1.4.22`.

---

## Offen für den Betreiber (nach dem Bauen)

- Bot-Konto in CT, Matrix-Token in `.env`, `chat_aktiv` einschalten, Test mit einer realen Person (Einladungsablauf, `canChat`/`chatActive`-Bedeutung an einer Person ohne Chat-Nutzung prüfen).
- Browser-QA der neuen Seite; Anwender- und Admin-PDF neu bauen (`docs/anleitung/`).
