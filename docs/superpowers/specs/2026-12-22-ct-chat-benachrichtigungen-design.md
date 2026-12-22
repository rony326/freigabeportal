# CT-Chat-Benachrichtigungen — Design

**Status:** Entwurf, zur Prüfung (im Gespräch am 2026-12-22 abgestimmt, nicht umgesetzt)
**Datum:** 2026-12-22

## Ziel

Das Portal schickt personenbezogene Benachrichtigungen zusätzlich als
Nachricht in den ChurchTools-Chat (CT-Chat). Es muss niemand von Hand
eingetragen werden: Die Zuordnung Portal-Person → Chat-Konto ergibt sich
aus der CT-Personen-ID.

Der Chat ist **Ergänzung**, nicht Ersatz der Mail. Die Mail bleibt Standard
und Rückfall.

## Nicht-Ziele

- Keine Antworten über den Chat. Es wird nur einseitig benachrichtigt;
  Freigaben bleiben im Portal (Login, Audit-Log).
- Keine Admin-Alarme im Chat (`sync-fehler`, `iban-warnung`). Diese bleiben
  vorerst bei Mail.
- Kein n8n als Zwischenschicht. Das Portal spricht direkt mit dem Matrix-Server.
- Kein automatisches Einladen aller Personen.

## Ist-Zustand (Kurzfassung)

- Versand läuft ausschliesslich über Mail: `sendNotification` /
  `reiheBenachrichtigungEin` (`src/services/notify.js`), Outbox `mail_log`
  mit Retry/Backoff (`src/services/mailZustellung.js`), Digest-Job
  `mail-digest` täglich 07:00 (global einstellbar).
- Persönliche Wahl heute nur `personen.benachrichtigung`
  (sofort/täglich/wöchentlich), aufgelöst über die **E-Mail-Adresse**
  (`benachrichtigungFuer`, `src/services/benachrichtigung.js`).
- `IMMER_SOFORT_TYPEN` (`notify.js`) werden nie gebündelt.
- Portal-Person = CT-Person (`personen.churchtools_person_id`).
  `GET /api/persons/{id}` wird schon heute mit `CT_SYNC_SERVICE_TOKEN`
  (`Authorization: Login …`) abgefragt (`src/services/churchtools.js`).
- Es gibt keinen Kanal-Begriff, keinen Chat-Code, keine ausgehenden Webhooks.

## Technische Grundlage (belegt bzw. vom Betreiber bestätigt)

- Der CT-Chat läuft auf Matrix. Chat-ID einer Person:
  `@ct_<guid in Kleinbuchstaben>:chat.church.tools`.
- `GET /api/persons/{id}` liefert `guid` (Grossbuchstaben) sowie `canChat`,
  `chatActive` und `invitationStatus`.
- Ein Bot-Login gegen den Matrix-Server funktioniert (beim Betreiber bereits
  mit n8n im Einsatz).
- Der Empfänger muss den Chat/die Einladung erst annehmen.
- Es gibt keinen dokumentierten CT-REST-Endpunkt zum Nachrichtensenden; der
  Weg läuft über die Matrix-Client-Server-API. Ein CT-Update kann ihn ändern.
  Der Zustellweg liegt deshalb hinter einer eigenen, austauschbaren
  Schnittstelle (`chatTransport`).

## Entwurf

### 1. Zuordnung und Konfiguration

- Neue Spalte `personen.ct_guid` (Text, NULL erlaubt). Wird im
  nächtlichen Personen-Sync und beim Aktivieren des Chats geladen (nicht beim Login), aus `data.guid`.
- Matrix-ID wird nie gespeichert, sondern bei Bedarf abgeleitet:
  `@ct_` + `guid.toLowerCase()` + `:` + `MATRIX_SERVER_NAME`.
- Ohne `ct_guid` gilt die Person als «Chat nicht erreichbar» → Mail.
- Neue Umgebungsvariablen (in `src/config/env.js` und `.env.example`,
  alle optional; fehlen sie, ist das Chat-Feature aus):
  - `MATRIX_HOMESERVER_URL` — Basis-URL des Matrix-Servers
  - `MATRIX_SERVER_NAME` — Serverteil der Matrix-IDs
    (`chat.church.tools`)
  - `MATRIX_BOT_ACCESS_TOKEN` — Zugang des Bot-Kontos (nur `.env`,
    nie in Datenbank, Logs oder Audit-Log; Mindestlänge wie bei den
    bestehenden Secrets prüfen)
- Der Bot ist ein eigenes CT-Konto («Freigabeportal») mit minimalen Rechten.

### 2. Chat-Zugang pro Person (Einwilligung)

Zustände pro Person (Tabelle `chat_raeume`, siehe unten):
`nicht_eingeladen` → `eingeladen` → `aktiv`; zusätzlich `fehler`.

- Seite `/meine-benachrichtigungen`: Statusanzeige, Knopf
  **«Chat aktivieren»** (Bot legt Direktchat an und lädt die Person ein),
  Knopf **«Testnachricht senden»** (nur bei `aktiv`).
- Das Portal fragt den Beitrittsstatus bei Matrix ab (Beitrittsstatus des
  Raums bzw. Mitgliedschaft). Ein kleiner Job aktualisiert Zustände
  `eingeladen` periodisch.
- `canChat`/`chatActive` aus der CT-Personen-API dienen als Vorprüfung:
  Ist der Chat für die Person nicht verfügbar, wird «Chat aktivieren»
  gar nicht angeboten und es gilt Mail. (Bedeutung der Felder beim Bauen an
  einer Person ohne Chat-Nutzung verifizieren, nichts darauf festlegen,
  bevor das geprüft ist.)
- Solange der Zustand nicht `aktiv` ist, geht alles per Mail.
- Kein Zwang und kein automatisches Einladen.

### 3. Raum-Verwaltung

- Ein Direktchat pro Person, wiederverwendet.
- Neue Tabelle `chat_raeume`:
  `person_id` (PK, FK `personen`), `raum_id`, `status`, `eingeladen_am`,
  `aktiv_seit`, `letzter_fehler`, `letzter_fehler_am`.
- Fällt der Raum weg (Person hat ihn verlassen/gelöscht), wird der Zustand
  auf `nicht_eingeladen` zurückgesetzt, ein Hinweis erscheint im Portal,
  Mail übernimmt.

### 4. Persönliche Einstellungen (pro Person)

Erweiterung von `/meine-benachrichtigungen`:

- **Kanalwahl pro Bereich** (Bereiche wie in
  `src/services/benachrichtigungsEreignisse.js`): je ein Haken für Mail und
  Chat. Nicht pro Einzelereignis.
- **Taktung pro Kanal:** sofort, täglich, wöchentlich.
- **Uhrzeit** des Digests pro Person und Kanal (Viertelstunden-Raster);
  bei «wöchentlich» zusätzlich der Wochentag. Der Admin-Wert bleibt
  Standard; die Person kann ihn übersteuern.
- **Ruhezeit nur für den Chat** (Von/Bis, auch über Mitternacht,
  optional Wochenende). Standard: keine. Sofortige Chat-Nachrichten in der
  Ruhezeit werden zurückgehalten und nach deren Ende einmal zugestellt
  (gebündelt, wenn mehrere anstehen).
- **Admin-Standard** (`/admin/...` bei den Benachrichtigungs-Einstellungen):
  globaler Chat-Schalter (Standard aus), Standard-Kanal je Bereich
  (zunächst «nur Mail»), Standard-Digest-Zeit.
- Datenmodell: neue Tabelle `person_benachrichtigung_kanal`
  (`person_id`, `bereich`, `kanal` ∈ {mail, chat}, `aktiv`, `taktung`,
  `uhrzeit`, `wochentag`) und `personen.chat_ruhezeit_von/bis`
  (oder eigene Tabelle). Die bestehende Spalte `personen.benachrichtigung`
  wird für die Mail-Taktung weiter als Rückfall gelesen, damit bestehende
  Wahlen erhalten bleiben (Migration: vorhandene Werte → Kanal «mail»).
- Die Auflösung der Taktung hängt künftig an der **Personen-ID**, nicht an
  der E-Mail-Adresse (`benachrichtigungFuer` wird um eine
  personenbasierte Variante ergänzt; die adressbasierte bleibt für reine
  Adress-Empfänger bestehen).

### 5. Zustellung und Zuverlässigkeit

- Der Versand wird um den Begriff **Kanal** erweitert: `mail_log` bekommt
  `kanal` (`mail`|`chat`, Standard `mail`), `person_id` (Chat-Ziel) und
  `chat_text`; alternativ eine gleichartige Tabelle `chat_log` mit derselben
  Zustellmaschine. Retry/Backoff, Sperre, Wartungsmodus-Stopp und
  Status (`eingereiht`/`geplant`/`versendet`/`fehlgeschlagen`) werden
  wiederverwendet. Die Entscheidung Spalte vs. Tabelle fällt im Plan.
- `stelleMailZu`/`stelleDigestZu` verzweigen nach `kanal`; der Chat-Weg ruft
  `chatTransport.sendeNachricht(personId, text)`.
- **Mail-Fallback:** Schlägt der Chat nach dem letzten Versuch fehl oder ist
  die Person nicht `aktiv`, wird dieselbe Benachrichtigung als Mail zugestellt.
  Eine Benachrichtigung darf nie nur im Chat verloren gehen.
- Dauerhafte Fehler: Eintrag im Audit-Log und `letzter_fehler` in
  `chat_raeume`; die Person sieht im Portal «Chat nicht erreichbar, du
  bekommst Mail».
- **Vertretung:** `sendNotificationMitVertretung` nutzt für die
  Vertretung deren eigene Kanalwahl.
- **Wartungsmodus:** Es wird nichts gesendet, wie bei Mail.
- **Mehrfachversand vermeiden:** Hat eine Person Mail und Chat gewählt,
  entstehen zwei getrennte Zustellungen mit eigener Taktung. Sie ergeben
  zusammen keine doppelte Fehlerbehandlung.

### 6. Zeitpunkt, Ruhezeit, Dringlichkeit

- `IMMER_SOFORT_TYPEN` bleiben im Chat sofort (keine Bündelung).
- **Ruhezeit** hält Chat-Nachrichten zurück; nur
  **sicherheitsrelevante Typen** (`sicherheitsalarm`, `iban-aenderung`)
  durchbrechen sie. `eskalation`, `reminder` und normale Freigabe-Hinweise
  warten bis zum Ende der Ruhezeit.
- Digest im Chat = eine Sammelnachricht pro Person und Lauf.
- Der Digest-Job läuft im Viertelstundenraster und stellt fällige
  personenbezogene Digests zu, statt einmal global.

### 7. Inhalt der Chat-Nachricht

- Minimal: Ereignis, Titel/Vorgangsnummer und Link. **Keine** Beträge,
  IBAN, Kreditorennamen oder Kontoangaben.
- Texte kommen aus den bestehenden `%variable%`-Vorlagen; für den Chat
  gibt es je Ereignis eine eigene, kurze Chat-Vorlage (admin-editierbar,
  mit eingeschränkter Variablenliste ohne sensible Felder).
- **Links im Chat sind einstellbar**, mit eigenem Admin-Schalter
  `chat_links_aktiv` (Standard aus), unabhängig von «Links in Mails»
  (`mail_links_aktiv`). Aus: statt der Adresse steht derselbe Verweis wie in
  Mails («Menü «Belege» → «Beleg öffnen», Nummer 123»; `verweisFuerLink` aus
  `src/services/mailVerweis.js`). Ein: anklickbarer Link. Der Schalter steht
  neben dem Chat-Block der Admin-Seite.
- Nur Klartext, keine HTML-Formatierung.

### 8. Sicherheit und Datenschutz

- Der Matrix-Token steht nur in `.env`, wird nie geloggt und nie in
  Antworten oder Audit-Einträgen ausgegeben.
- Eingaben in Chat-Texte werden als reiner Text behandelt; Variablenwerte
  werden bereinigt (Zeilenumbrüche, Länge begrenzen).
- Chat-Aktivierung, Test, Fehler und Raum-Zurücksetzung werden im
  Audit-Log festgehalten.
- Alle neuen POST-Routen sind CSRF-geschützt (`csrfSweep.test.js`
  deckt neue Routen ab).
- Der Server-Name wird fest aus der Konfiguration gebaut, nie aus
  Nutzereingaben.
- Im Testmodus (wie `churchtools.js`) erfolgt kein Aufruf nach aussen;
  der `chatTransport` hat eine In-Memory-Variante für Tests.

### 9. Dokumentation

Folgende Dokumente werden bei der Umsetzung nachgeführt:
`docs/geplante-jobs-und-benachrichtigungen.md`, `docs/personen-sync.md`
(neue Spalte `ct_guid`), `.env.example`, Betriebsdoku (Bot-Konto anlegen,
Matrix-Variablen), Anwender- und Admin-Anleitung (neue Einstellungen).

## Offene Prüfpunkte (beim Bauen, keine Entscheidungen)

1. Bedeutung von `canChat`, `chatActive`, `invitationStatus` an einer Person
   ohne Chat-Nutzung prüfen.
2. Genauer Ablauf Einladung per Matrix (Raum anlegen als Direktchat,
   `is_direct`, Einladung) und Abfrage des Beitrittsstatus.
3. Ob der Bot-Zugang ein Access-Token oder ein Login mit Passwort
   (Token-Erneuerung) braucht; den bestehenden n8n-Workflow als Vorlage
   nehmen.
4. Ob Direktchats vom Bot an Personen ohne vorherige Zustimmung eine
   Einladung statt einer direkten Nachricht erzeugen (erwartet: Einladung).
5. Ratenbegrenzung des Matrix-Servers (HTTP 429) im Retry berücksichtigen.

## Etappen (Vorschlag für den Plan)

1. **Fundament:** `ct_guid`, Konfiguration, `chatTransport` (Matrix +
   In-Memory), `chat_raeume`, Einladung/Status/Test, nur manuell auslösbar.
2. **Zustellung:** Kanal in der Outbox, Mail-Fallback, Audit-Log,
   personenbasierte Auflösung.
3. **Einstellungen:** Kanalwahl pro Bereich, Taktung, Uhrzeit,
   Ruhezeit, Admin-Standard.
4. **Doku, Browser-QA (`test:responsive`, `test:verhalten`), Test mit
   realer CT-Instanz** durch den Betreiber.

## Tests (Auswahl)

- GUID-Ableitung: Gross→Klein, fehlende GUID → «nicht erreichbar».
- Zustandsautomat der Einladung, Reset bei verlorenem Raum.
- Mail-Fallback nach letztem Fehlversuch; keine Chat-Zustellung bei
  Zustand ≠ `aktiv`.
- Ruhezeit über Mitternacht; sicherheitsrelevante Typen durchbrechen,
  Eskalation und Reminder nicht.
- Digest pro Person mit eigener Uhrzeit/Wochentag.
- Chat-Text enthält keine Betrags-/IBAN-Variablen (Whitelist-Test).
- Migration: bestehende `personen.benachrichtigung`-Werte bleiben gültig.
- CSRF-Abdeckung der neuen Routen; Wartungsmodus sendet nichts.
