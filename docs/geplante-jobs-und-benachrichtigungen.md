# Geplante Jobs und Benachrichtigungen

## Wie das Scheduling funktioniert

Kein externer Task-Scheduler nötig: Solange der Node-Prozess läuft
(Infomaniaks Node.js-Hosting hält ihn dauerhaft am Leben), plant sich die
App **sechzehn** Hintergrund-Jobs selbst ein (`src/services/scheduler.js`,
gestartet in `src/index.js`). Jeder Zeitplan wird bei **jedem** Tick neu
aus `admin_config` gelesen (nicht einmalig beim Start) — eine gespeicherte
Änderung wirkt ab dem nächsten Lauf, ganz ohne Neustart.

Tägliche Jobs berechnen ihre Verzögerung dynamisch relativ zur
Europe/Zürich-Zeitzone (fest codiert, unabhängig von der Server-Zeitzone,
die z. B. auf Infomaniak in UTC läuft) statt eines festen 24h-Intervalls —
das verhindert eine schleichende Verschiebung über
Sommer-/Winterzeit-Wechsel hinweg.

Dieselben Job-Funktionen (`src/services/cronJobs.js`) sind zusätzlich über
`POST /internal/cron/*` (Header `X-Cron-Secret`) erreichbar — nützlich für
die Go-Live-Checkliste oder falls doch ein externer Scheduler eingerichtet
wird — und über einen manuellen "Jetzt ausführen"-Button pro Job unter
**Admin → Betrieb → Geplante Jobs**. Alle drei Auslösewege rufen exakt dieselbe
Logik auf und schreiben in dasselbe Protokoll.

```mermaid
flowchart LR
    Timer["In-Process-Timer<br/>(scheduler.js)"] --> Fn["cronJobs.js<br/>Job-Funktionen"]
    Manual["Admin-Button<br/>'Jetzt ausführen'"] --> Fn
    Cron["POST /internal/cron/*<br/>(X-Cron-Secret)"] --> Fn
    Fn --> Log[("sync_log / cron_log")]
```

### Neustart, verpasste Termine und verwaiste Sperren

- **Verpasste Termine werden nicht nachgeholt.** Nach einem Prozessstart
  plant `scheduleDaily` einen täglichen Job nur für den **nächsten
  zukünftigen** Termin ein. War der Prozess z. B. um 03:00 gestoppt, entfällt
  die Sicherung dieses Tages; ebenso ein verpasster `sync-personen`-,
  `pdf-bereinigung`-, `mail-digest`- oder `kk-beleg-erinnerungen`-Lauf.
  Intervall-Jobs starten nach dem Neustart erst nach Ablauf ihres ersten
  Intervalls. Nach jedem ungeplanten Ausfall deshalb unter **Admin →
  Betrieb → Geplante Jobs**, **Admin → Betrieb → Datenbank-Backup** und **Admin →
  Einstellungen → Benachrichtigungen** (Ereignis „Zusammenfassung & Versandzeit“) prüfen, ob der letzte Lauf fehlt, und ihn bei Bedarf
  über „Jetzt ausführen“ (bzw. `POST /internal/cron/*`) nachholen. Für die
  Sicherung empfiehlt sich zusätzlich eine externe Überwachung, die das Alter
  der neuesten `.fpbak`-Datei (bzw. des letzten n8n-Abrufs) prüft.
- **Eingereihte Mails gehen nicht verloren.** Einzelmails und Digest-Zeilen
  stehen dauerhaft in `mail_log` und werden nach dem Neustart vom Job
  `mail-zustellung` aufgegriffen (siehe unten).
- **Laufmarker in `cron_log`/`sync_log`.** Jobs mit Überlappungsschutz
  schreiben einen Eintrag `laufend`. Bricht der Prozess mitten im Lauf ab,
  bleibt dieser Eintrag stehen, gilt aber nach 10 Minuten als veraltet — der
  nächste Lauf startet danach normal. Der verwaiste Eintrag behält den Status
  `laufend` und ist im Verlauf als abgebrochener Lauf erkennbar.
- **Prozesssperre des Datenspeichers.** Der Server hält beim Start die
  exklusive Sperre `<DB_PATH>.process-lock`. Nach SIGTERM/SIGINT wird sie
  freigegeben; nach SIGKILL oder Stromausfall übernimmt der nächste Start eine verwaiste
  Server-Sperre automatisch (PID tot oder Heartbeat älter als 45 s). Nur
  Restore-/Rollback-Sperren bleiben bestehen („Datenspeicher ist gesperrt“),
  bis sie nach Prüfung manuell entfernt wurden. Vorgehen und Nachweispflicht:
  [offline-restore.md](offline-restore.md#abbruch-und-sperren). Solange der
  Server deshalb nicht läuft, laufen auch keine Jobs — siehe erster Punkt.

## Die sechzehn Jobs

| Job | Standard-Zeitplan | Einstellbar unter | `POST /internal/cron/…` | Protokoll | Zweck |
|---|---|---|---|---|---|
| `sync-personen` | täglich 02:00 (Europe/Zürich) | Geplante Jobs | ja | `sync_log` | ChurchTools-Personen-/Gruppen-Sync — siehe [personen-sync.md](personen-sync.md) |
| `pool-erinnerungen` | alle 60 Minuten | Geplante Jobs | ja | `cron_log` | Reminder- und Eskalations-Mails für unbeanspruchte Pool-Rechnungen |
| `freigabe2-erinnerungen` | alle 60 Minuten | Geplante Jobs | ja | `cron_log` | Reminder an den effektiven Freigeber 2 und Übergabe an die Admin-Gruppe für seit langem unbeantwortete `freigabe2`-Jobs |
| `pdf-bereinigung` | täglich 02:30 | Geplante Jobs | ja | `cron_log` | holt übersehene Spesen-Bestätigungen nach, archiviert abgeholte Jobs, räumt verwaiste `.tmp`-Dateien, abgeschlossene `mail_log`-Einträge, nicht mehr gebrauchte Spesen-Beleg-Kopien und Dateien verworfener Kreditkartenbelege über der Aufbewahrungsfrist auf |
| `zeitstempel-nachholen` | alle 5 Minuten | Geplante Jobs | ja | `cron_log` | wiederholt fehlgeschlagene RFC3161-Stempelversuche |
| `split-gruppen-nachholen` | alle 15 Minuten | Geplante Jobs | ja | `cron_log` | holt eine noch nicht zusammengeführte Splitgruppe nach (unvollständig oder am TSA gescheitert) |
| `rapport-erinnerungen` | alle 60 Minuten | Geplante Jobs | ja | `cron_log` | Reminder und einmalige Eskalation für Rapporte, die noch nicht von allen Empfänger:innen zur Kenntnis genommen wurden; holt Abschlüsse nach |
| `kk-beleg-erinnerungen` | täglich 08:00 (Europe/Zürich) | Geplante Jobs | ja | `cron_log` | Erinnerungs-Mails für seit langem offene Kreditkartenbelege/-entwürfe und noch nicht abgeglichene Kreditkartenabrechnungen |
| `mail-zustellung` | alle 5 Minuten | Geplante Jobs | ja | `cron_log` (nur Läufe mit fälligen Mails) | wiederholt eingereihte, noch nicht zugestellte Mails und gescheiterte Digests mit wachsendem Abstand |
| `datenbank-sicherung` | täglich 03:00 (Europe/Zürich) | Datenbank-Backup | nein | `cron_log` | verschlüsselte `.fpbak`-Sicherung von DB + `JOBS_DIR` + `BRANDING_DIR` nach `BACKUP_DIR`, Retention nur für `.fpbak` |
| `mail-digest` | täglich 07:00 (Europe/Zürich) | Benachrichtigungen → Zusammenfassung & Versandzeit | nein | `cron_log` | fasst gemäss der persönlichen Wahl (täglich/wöchentlich) eingereihte (`mail_log.status = 'geplant'`) Mails pro Empfänger zu einer Zusammenfassung zusammen |
| `sicherheitsalarme` | alle 30 Minuten | nur `admin_config` (`cron_sicherheitsalarme_intervall_minuten`) | nein | Audit-Log (`hintergrundlauf`), `mail_log` | meldet ungeklärte Backup-Löschabsichten |
| `tsa-crl-aktualisierung` | täglich 04:15 (Europe/Zürich), nur mit `TSA_CRL_AUTO_UPDATE=true` | nur `admin_config` (`cron_tsa_crl_stunde`/`cron_tsa_crl_minute`) | ja | Audit-Log (`hintergrundlauf`), `mail_log` bei Alarm | erneuert `TSA_CRL_FILE` aus der validierten TSA-Kette — siehe [tsa-vertrauensanker.md](tsa-vertrauensanker.md#automatische-sperrlisten-erneuerung) |
| `audit-export` | täglich 03:15 (Europe/Zürich) | nur `admin_config` / Admin → Zeitstempel (`cron_audit_export_stunde`/`_minute`) | nein | Audit-Log (`hintergrundlauf`), kein `cron_log` | erzeugt Audit-Pakete, holt RFC3161-Zeitstempel (auch nachträglich), Alarm bei Rückstand (nur mit konfigurierter TSA-URL) |
| `audit-pruefnummer` | täglich 07:00 (Europe/Zürich), sendet nur am Versandtag | nur `admin_config` / Admin → Zeitstempel (`cron_audit_pruefnummer_stunde`/`_minute`) | nein | Audit-Log (`hintergrundlauf`), `mail_log` | Prüfnummer-Mail an die Revision |
| `nutzungsdaten-bereinigung` | täglich 03:45 (Europe/Zürich) | nur `admin_config` (`cron_nutzungsdaten_bereinigung_stunde`/`_minute`) | nein | Audit-Log (`hintergrundlauf`), kein `cron_log` | löscht Seitenaufrufe nach 90 Tagen; Anmeldungen, Fehler, Fehlermeldungen und Geräte nach 365 Tagen; Ausblend-Merker abgelaufener Banner — siehe [betrieb-und-nutzung.md](betrieb-und-nutzung.md) |

Alle Läufe außer leeren `mail-zustellung`-Läufen (ohne fällige Mails)
erscheinen zusätzlich als `hintergrundlauf` im Audit-Log.

### `pool-erinnerungen`

```mermaid
flowchart TD
    A["Lauf startet"] --> B["Pool-Jobs älter als<br/>reminder_stunden (Default 24h)<br/>OHNE bereits gesendeten Reminder"]
    B --> C["Reminder-Mail an konfigurierte<br/>Empfänger, reminder_gesendet_at setzen"]
    A --> D["Pool-Jobs älter als<br/>eskalation_stunden (Default 48h)<br/>OHNE bereits gesendete Eskalation"]
    D --> E["Eskalations-Mail an konfigurierte<br/>Empfänger, eskalation_gesendet_at setzen"]
```

Beide Schwellen und die jeweiligen Empfängerlisten (E-Mail-Adressen oder
`gruppe:buchhaltung` / `gruppe:admin`) sind unter **Admin →
Einstellungen → Benachrichtigungen** (Ereignisse „Erinnerung“ und „Eskalation“, Block „Wann“ und „Wer“) konfigurierbar. Auswahl der fälligen Jobs, Einreihen der
Mails (`mail_log.status = 'eingereiht'`) und Setzen des Markers geschehen in
**einer** Datenbanktransaktion; parallele Auslöser (Timer und manueller
Aufruf) können dieselbe Erinnerung deshalb nicht doppelt planen. Die
Zustellung folgt danach — ein SMTP-Fehler lässt die Mail eingereiht, der Lauf
endet mit Status `fehler` und nennt die Zustellbilanz, `mail-zustellung`
wiederholt sie. Ohne auflösbare Empfänger wird kein Marker gesetzt. `reminder_gesendet_at` bzw.
`eskalation_gesendet_at` werden bei jedem Beanspruchen/Freilegen des Jobs
zurückgesetzt (siehe [rechnungs-workflow.md](rechnungs-workflow.md)) —
ein neuer Pool-Zyklus bekommt so wieder seinen eigenen Reminder statt vom
vorherigen Zyklus übersprungen zu werden.

### `freigabe2-erinnerungen`

Empfänger des Reminders ist die effektive Freigabe-2-Person, also auch eine per Admin-Eingriff umgeleitete Person.

```mermaid
flowchart TD
    A["Lauf startet"] --> B["Reminder-Phase:<br/>freigabe2-Jobs älter als<br/>freigabe2_reminder_stunden (Default 24h)<br/>OHNE bereits gesendeten Reminder"]
    B --> C["je Job: effektiven Freigeber 2 auflösen<br/>(getEffectiveFreigeber2Id)"]
    C -- "Person aktiv & auflösbar" --> D["Reminder-Mail an genau diese Person,<br/>markFreigabe2ReminderGesendet"]
    C -- "nicht auflösbar/inaktiv" --> E["überspringen<br/>(Fall gehört listStalledJobs / Personen-Sync)"]
    A --> F["Eskalations-Phase:<br/>freigabe2-Jobs älter als<br/>freigabe2_eskalation_stunden (Default 48h)<br/>OHNE bereits gesendete Eskalation"]
    F --> G["forceEskalierenFreigabe2AnAdmin:<br/>Job wird der Admin-Gruppe übergeben<br/>(freigabe2_eskaliert_an_admin = 1)"]
    G --> H["Eskalations-Mail an konfigurierte<br/>Empfänger, markFreigabe2EskalationGesendet"]
```

Anders als bei `pool-erinnerungen` gehen die beiden Phasen hier an
unterschiedliche Ziele:

- **Reminder** geht nicht an eine konfigurierte Gruppe, sondern an die
  tatsächlich zuständige Person selbst — den effektiven Freigeber 2 des
  Kontos (`getEffectiveFreigeber2Id`: `stellvertreter2_id`, falls der Job
  bereits einmal eskaliert wurde, sonst `freigeber2_id`). Ist diese Person
  inaktiv oder in ChurchTools nicht mehr auflösbar, wird der Job in diesem
  Lauf einfach übersprungen statt an irgendjemand anderen geschickt — kein
  Marker wird gesetzt, sodass der nächste Lauf es erneut versucht. Genau
  dieser Fall (deaktivierte/nicht auflösbare Person) bleibt weiterhin
  Aufgabe von `listStalledJobs` bzw. des Personen-Syncs (siehe
  [personen-sync.md](personen-sync.md)) — die beiden Mechanismen ergänzen
  sich: `freigabe2-erinnerungen` kümmert sich um eine **aktive, aber
  untätige** Person, `listStalledJobs` um eine **nicht mehr
  handlungsfähige**.
- **Eskalation** verschickt nicht nur eine Mail, sondern führt eine echte
  Übergabe durch: `forceEskalierenFreigabe2AnAdmin` (`src/db/jobsRepo.js`)
  setzt `freigabe2_eskaliert_an_admin = 1` auf dem Job — dasselbe Feld, das
  auch eine manuelle SYNC-8-Interessenkonflikt-Eskalation bei Freigabe 2
  setzt (siehe [rechnungs-workflow.md](rechnungs-workflow.md#3-freigabe-2-status-freigabe2))
  — danach kann jede `superadmin`-Person den Job freigeben, nicht mehr nur
  der ursprüngliche Freigeber 2. Erst wenn die Übergabe erfolgreich war
  (Rückgabewert `true`; `false` bedeutet, der Job wurde zwischen Abfrage
  und Update bereits anderweitig abgeschlossen oder eskaliert), wird die
  Eskalations-Mail an die konfigurierte Empfängerliste eingereiht — in
  derselben Transaktion wie die Übergabe, sodass es keine Übergabe ohne
  eingereihte Mail gibt.
- **Links:** Reminder und Eskalation verlinken die konkrete Freigabeseite
  `/freigabe2/<Job-ID>`. Eine Übersicht `/freigabe2` ohne ID existiert
  nicht. Der Test `test/integration/mailLinks.test.js` prüft den Link aus
  der tatsächlich versendeten Mail gegen die Anwendung und stellt zusätzlich
  sicher, dass jeder im Quellcode erzeugte Mail-Link auf eine registrierte
  GET-Route zeigt.

Jobs, die beim Deployment dieses Features bereits in `freigabe2` hängen,
werden per Backfill mit `freigabe2_seit` = Deployment-Zeitpunkt versehen
(nicht ihr ursprünglicher Eintrittszeitpunkt) — ihre Reminder-/
Eskalations-Uhr beginnt also erst am Deployment-Tag neu zu laufen, statt für
bereits lange hängende Jobs sofort auszulösen.

Beide Schwellen (`freigabe2_reminder_stunden`, Default 24h;
`freigabe2_eskalation_stunden`, Default 48h) sowie die
Eskalations-Empfängerliste (`freigabe2_eskalation_empfaenger`,
E-Mail-Adressen oder `gruppe:buchhaltung`/`gruppe:admin`, Default
`gruppe:admin`) sind unter **Admin → Einstellungen → Benachrichtigungen** (Bereich „Freigabe 2“) konfigurierbar.
Der Lauf-Intervall selbst (Default 60 Minuten, Config-Key
`cron_freigabe2_erinnerungen_intervall_minuten`) liegt dagegen — wie bei
allen anderen Jobs dieser Liste — unter **Admin → Betrieb → Geplante Jobs**.

### `pdf-bereinigung`

Sechs Schritte in einem Lauf, jeder mit eigenem Fehler-Fangnetz (ein
fehlgeschlagener Schritt stoppt die anderen nicht):

1. **Spesen-Bestätigungen nachholen** — bewusst vor jedem Löschen: Für jede
   noch nicht entschiedene Spesenabrechnung werden fehlende Beleg-Kopien der
   bereits an Bexio gemeldeten Positionen aus den Originalen angelegt (auch
   wenn die Abrechnung noch offen ist), dann wird geprüft, ob die Abrechnung
   erledigt ist (siehe
   [spesen-einreichung.md](spesen-einreichung.md#4-bestätigung-an-die-einreichende-person)).
   Fehlt einer gemeldeten Position die Kopie und ist ihr Original schon
   gelöscht, wird die Abrechnung ohne Mail abgehakt.
   Eine so eingereihte Mail bleibt `eingereiht`; verschickt wird sie vom Job
   `mail-zustellung`.
2. Fuer Jobs im Status `abgeholt` mit Archivquittung und mindestens sieben Tagen
   seit Bestaetigung: Hash erneut pruefen, PDF/Thumbnail entfernen, danach Status
   `archiviert`. Ohne Quittung oder bei Hashabweichung bleiben die Dateien erhalten.
   Gruppen-PDFs unterliegen derselben Quittungs- und Wartepflicht.
3. Verwaiste `.tmp`-Dateien in `JOBS_DIR` und `JOBS_DIR/mail-anhaenge/`
   löschen, die älter als eine Stunde sind (Reste eines abgebrochenen Stempel-
   oder Kopiervorgangs).
4. Abgeschlossene `mail_log`-Einträge (`versendet`/`fehlgeschlagen`) samt
   ihren Anhangszeilen (`mail_anhaenge`) löschen, die älter als die konfigurierte Aufbewahrungsfrist
   (`mail_log_aufbewahrung_tage`) sind. Noch zuzustellende Zeilen
   (`eingereiht`/`geplant`) werden nie durch die Frist entfernt.
5. **Spesen-Beleg-Kopien** löschen (Datei mit Audit-Protokoll, Dateiart
   `mail_anhang`, dazu die Zeile in `spesen_beleg_kopien`), sobald über die
   Abrechnung entschieden ist (`bestaetigung_am` gesetzt) **und** keine
   Anhangszeile mehr auf die Datei zeigt. Solange die Bestätigungsmail im
   Protokoll steht, bleibt die Kopie also für Zustellung und „Erneut
   versenden“ erhalten; Kopien offener Abrechnungen werden nie gelöscht.
6. Von jedem **verworfenen** Kreditkartenbeleg, dessen Verwerfen-Zeitpunkt
   die konfigurierte Frist (`kk_beleg_verworfen_loeschen_tage`, Default 90
   Tage) überschreitet, `pdf_pfad`/`thumbnail_pfad` löschen und
   `datei_geloescht_am` setzen — die Beleg-Zeile selbst und ein
   `zugeordnet`er Beleg bleiben davon unangetastet. Details:
   [kreditkarten-belege.md](kreditkarten-belege.md#6f-fristlöschung-verworfener-belege).

Seit 2026-09-29 verschiebt dieser Lauf ausserdem verwaiste finale Dokumente
(`final-<uuid>.pdf` ohne DB-Referenz, aelter als `verwaiste_dateien_mindestalter_stunden`)
in die Datei-Quarantaene statt sie zu loeschen, und archivierte Dateien werden mit
Absichts-/Ergebnisprotokoll entfernt. Details: [Code-Haertung](audit-paket-haertung-2026-09-29.md).

### `sicherheitsalarme`

Nur im In-Prozess-Scheduler (kein Cron-Endpunkt, kein `cron_log`-Eintrag), Intervall
`cron_sicherheitsalarme_intervall_minuten` (Standard 30). Meldet ungeklaerte
Backup-Loeschabsichten per Mail an `sicherheitsalarm_empfaenger` (Standard `gruppe:admin`),
dedupliziert je Absicht, mit Wiederholung bei Versandfehlern und Erinnerung nach
`sicherheitsalarm_wiederholung_stunden`. Ein Alarm klaert nie die Absicht selbst.
Laeufe erscheinen als `hintergrundlauf` im Audit-Log.

### `zeitstempel-nachholen`

Holt für jeden `abgeschlossen`-Job ohne gesetzten Zeitstempel die
RFC3161-Stempelung nach (nur solange die PDF-Datei noch lokal existiert —
nach der lokalen Bereinigung ist das nicht mehr möglich). Ein ausgestelltes
Exportmanifest sperrt die automatische Aenderung dieser Dokumentversion. Läuft mit
Überlappungsschutz (`hasRecentRunningCronLauf`): ein manueller
"Jetzt ausführen"-Klick während eines laufenden geplanten Durchlaufs
startet keinen zweiten, parallelen Lauf. Details:
[zeitstempel-und-pruefbescheinigung.md](zeitstempel-und-pruefbescheinigung.md).

### `audit-export` und `audit-pruefnummer`

Beide laufen nur, wenn `modul_audit_nachweis_aktiv` = `1`; sonst liefern sie `uebersprungen`.
`audit-export` erzeugt jede Nacht Pakete (`erstelleAuditExportPaket`), stempelt alle Pakete ohne
Nachweis bei der TSA (älteste zuerst; TSA-Fehler → Status `fehler`, Nachholung im nächsten Lauf) und
verschickt bei Rückstand über `audit_zeitstempel_alarm_tage` höchstens alle 24 h eine Mail
(`typ: sicherheitsalarm`) an `sicherheitsalarm_empfaenger`. `audit-pruefnummer` läuft täglich, sendet
aber nur am Versandtag (`audit_pruefnummer_rhythmus`, `audit_pruefnummer_tag`) und höchstens einmal
je Monat (Marker `audit_pruefnummer_zuletzt_monat`). **Bekannte Grenze:** Verpasst der Prozess an
diesem Tag die Versandzeit (z. B. weil er gestoppt war), wird die Periode übersprungen — kein
Nachholen; manuell über Admin → Zeitstempel auslösbar. Der Mail-Typ `audit-pruefnummer` gehört zu
den immer sofort zugestellten Typen (kein Digest); dieselbe Typ-Kennung tragen die Änderungsmails
bei Wechsel von Empfänger/Rhythmus/Abschaltung. Beide Jobs stehen weder unter Geplante Jobs noch
bei `/internal/cron`. Hintergrund: [audit-externe-nachweise.md](audit-externe-nachweise.md).

### `split-gruppen-nachholen`

Sucht Elternjobs im Status `aufgesplittet` ohne `gruppe_pdf_pfad` und
versucht für jeden erneut, die vollständig freigegebene Splitgruppe zu
einem kombinierten, gestempelten und RFC3161-zeitgestempelten Dokument
zusammenzuführen. Unvollständige oder durch eine abgelehnte Zeile
blockierte Gruppen werden dabei einfach übersprungen. Der Merge blockiert
bewusst auf einer konfigurierten, aber nicht erreichbaren TSA — das
zusammengeführte Dokument ist die Archivkopie und soll ohne seinen
Zeitstempel gar nicht erst entstehen; genau dafür existiert dieser
Nachhol-Lauf. Überlappungsschutz und "Jetzt ausführen" wie bei
`zeitstempel-nachholen`; der Verlauf unter **Admin → Betrieb → Geplante Jobs**
zeigt an, ob und woran ein Lauf scheitert.

### `datenbank-sicherung`

Erstellt täglich (Default 03:00, Europe/Zürich) eine **authentifiziert
verschlüsselte** Sicherung (`.fpbak`, AES-256-GCM) von DB + `JOBS_DIR` +
`BRANDING_DIR` in `BACKUP_DIR`. Voraussetzung ist ein separat
bereitgestellter Schlüsselbund in `BACKUP_KEYRING_FILE`; fehlt er oder ist
er ungültig, **scheitert** der Lauf (Status `fehler` im Verlauf) — es gibt
keinen Klartext-Fallback, der Server selbst startet trotzdem. Fehlgeschlagene
oder fehlende Sicherungen müssen deshalb aktiv überwacht werden.

- **Retention:** Nach einer erfolgreichen Sicherung werden die ältesten
  `.fpbak`-Dateien über `backup_aufbewahrung_anzahl` (Default 14) hinaus
  mit Audit-Protokoll gelöscht. Alte Klartext-ZIPs zählen nicht mit und
  werden nie automatisch entfernt.
- **Schlüsselaufbewahrung:** Der Schlüsselbund gehört nicht in Git,
  `JOBS_DIR`, `BRANDING_DIR`, `BACKUP_DIR`, Logs oder n8n; eine separat
  gesicherte Offline-Kopie samt Schlüssel-ID ist Pflicht. Ohne Schlüssel ist
  keine Sicherung wiederherstellbar.
- **Wiederherstellung** ausschließlich offline über
  `npm run backup:verify` / `backup:restore` / `backup:rollback` bei
  gestopptem Server — die Webanwendung lehnt Wiederherstellungen ab (`423`).

Verbindliche Anleitungen: [backup-verschluesselung.md](backup-verschluesselung.md)
(Format, Schlüssel, Rotation, n8n-Abholung) und
[offline-restore.md](offline-restore.md) (Ablauf, Sperren, Rückwechsel).
Zeitplan und Aufbewahrung leben nicht unter **Admin → Betrieb → Geplante Jobs**,
sondern auf der superadmin-only Seite **Admin → Betrieb → Datenbank-Backup**
(siehe [admin-bereich.md](admin-bereich.md#datenbank-backup-adminbackup)).
Überlappungsschutz wie bei `zeitstempel-nachholen`. Ein verpasster
Termin wird nicht nachgeholt (siehe oben).

### `mail-digest`

Läuft täglich zur eingestellten Versandzeit. Relevant ist er für alle Personen,
deren [persönliche Benachrichtigung](#persönliche-benachrichtigungen-meine-benachrichtigungen)
(oder, ohne eigene Wahl, der Admin-Standard `mail_standard_benachrichtigung`)
nicht „sofort“ ist — für sie reiht `sendNotification` (siehe unten) eine Zeile
mit `status = 'geplant'` ein, statt sofort zu versenden. Der Job gruppiert
alle wartenden Zeilen nach Empfänger und prüft pro Empfänger, ob er heute dran
ist:

- **täglich:** jeden Lauf;
- **wöchentlich:** nur am Wochentag `mail_digest_wochentag` (Zürcher Datum,
  1 = Montag … 7 = Sonntag), **oder** sobald die älteste wartende Zeile
  mindestens 7 Tage alt ist (Nachholen, z. B. wenn der Wochentag geändert
  wurde oder ein Lauf ausgefallen ist). Alle anderen wöchentlichen Empfänger
  bleiben `geplant`; die Cron-Details nennen sie als „bis zum Wochentag
  zurückgestellt“. Eine Zeile mit begonnener Wiederholung (`versuche > 0`)
  wartet nie auf die nächste Woche.

Fällige Zeilen werden mit einer befristeten Sperre beansprucht und pro
Empfänger als eine gesammelte Digest-Mail verschickt. Bei Erfolg
werden die Zeilen `versendet`; scheitert der Versand, bleiben sie `geplant`,
erhalten einen Versuchszähler und einen nächsten Versuchszeitpunkt und werden
von `mail-zustellung` erneut als Digest verschickt — erst nach
ausgeschöpften Versuchen werden sie `fehlgeschlagen`. Ein Lauf mit
Zustellfehlern endet mit Status `fehler`. Ist die Digest-Vorlage selbst nicht
renderbar, werden die heute fälligen Zeilen sofort `fehlgeschlagen` (manuell
wiederholbar); wöchentliche Zeilen ausserhalb ihres Wochentags bleiben
`geplant`. Die [immer sofort zugestellten Typen](#benachrichtigungen-e-mail)
ignorieren die persönliche Wahl. Beim Digest zählt die **aktuelle** Wahl der
Person: wer von täglich auf wöchentlich wechselt (oder umgekehrt), verliert
nichts. Überlappungsschutz wie bei `zeitstempel-nachholen`. Zeitplan,
Vorlagen-Bearbeitung und manuelles "Jetzt ausführen" leben — wie bei
`datenbank-sicherung` — nicht unter **Admin → Betrieb → Geplante Jobs**, sondern auf
der Seite **Admin → Einstellungen → Benachrichtigungen** (Ereignis „Zusammenfassung & Versandzeit“).

### `mail-zustellung`

Wiederholungslauf der persistenten Zustellung
(`src/services/mailZustellung.js`). Greift fällige Zeilen auf:

- `eingereiht` mit `naechster_versuch_am` in der Vergangenheit — nach einem
  SMTP-Fehler, einem fehlenden oder veränderten Anhang oder nach einem
  Prozessneustart;
- `geplant` mit mindestens einem gescheiterten Digest-Versuch.

Die erste Digest-Zustellung bleibt dem täglichen `mail-digest`-Termin
vorbehalten; die Wiederholung kennt keinen Wochentag-Filter und stellt auch
wöchentliche Digests sofort wieder zu. Ohne fällige Zeilen läuft nichts und es entsteht weder ein
`cron_log`- noch ein Audit-Eintrag. Intervall
`cron_mail_zustellung_intervall_minuten` (Default 5), Höchstzahl der
Versuche je Mail `mail_zustellung_max_versuche` (Default 8, nur über
`admin_config`). Abstand zwischen zwei Versuchen derselben Mail: 5, 10, 20,
40 … Minuten, höchstens 6 Stunden — mit dem Default also rund 10½ Stunden
bis zur endgültigen Aufgabe.

Derselbe Lauf stellt auch die **Chat-Zeilen** zu (fällige Wiederholungen,
Ende der Ruhezeit, Chat-Digests zur Digest-Zeit der Person) und prüft die
Beitritte der Chat-Räume; siehe [CT-Chat als zweiter Kanal](#ct-chat-als-zweiter-kanal).

### `rapport-erinnerungen`

Läuft immer (auch bei ausgeschaltetem Rapporte-Modul, damit bereits
markierte Rapporte nicht liegenbleiben). Intervall
`cron_rapport_erinnerungen_intervall_minuten` (Default 60). Ein Lauf:

1. **Nachholen:** Rapporte ohne offene Empfänger:innen und mit mindestens
   einer Bestätigung werden abgeschlossen (`schliesseRapporteNach`), bevor
   erinnert oder eskaliert wird.
2. **Reminder:** jede **offene** Person erhält nach `rapport_reminder_stunden`
   (Default 72, ab Zuteilung) einmal die Mail `rapport-reminder`
   (Marker `kenntnisnahmen.erinnert_am`). Inaktive oder in ChurchTools nicht
   mehr auflösbare Personen werden nicht erinnert.
3. **Eskalation:** nach `rapport_eskalation_stunden` (Default 168) geht
   **einmal je Rapport** die Mail `rapport-eskalation` an
   `rapport_eskalation_empfaenger` (leer = Admin-Gruppe, anders als bei
   Freigabe 2) mit den noch offenen Personen und einem Link auf
   `/admin/vorgaenge?typ=rapport` (Marker `jobs.rapport_eskaliert_am`).
   Inaktive Empfänger:innen lösen die Eskalation sofort aus.

Der Ferienmodus wird ignoriert: erinnert wird immer die genannte Person.
Auswahl, Marker und Einreihen geschehen in einer Transaktion; die Zustellung
folgt danach wie bei den übrigen Erinnerungs-Jobs. Einstellung unter
**Admin → Einstellungen → Benachrichtigungen** (Bereich „Rapporte“).

### `kk-beleg-erinnerungen`

Läuft nur, wenn sowohl das Kreditkartenmodul (`modul_kreditkarten_aktiv`)
als auch der eigene Schalter `kk_beleg_erinnerungen_aktiv` (Default an)
aktiv sind. Zwei unabhängige Arbeitslisten mit derselben Schwelle
`kk_beleg_erinnerung_tage` (Default 45 Tage):

- **Offene Belege/Entwürfe**: seit langem offene Kreditkartenbelege
  (Kaufdatum bzw., bei per Mail eingegangenen Entwürfen ohne Kaufdatum,
  Hochladezeitpunkt über der Schwelle) — **eine Mail pro Empfänger**
  bündelt alle seine Belege (hochgeladen von ihm, für ihn gekauft, oder
  auf einer Karte, für die er verantwortlich ist).
- **Markierte, noch nicht abgeglichene Abrechnungen**: ein als
  Kreditkartenabrechnung markierter Job, dessen Markierung
  (`kk_markiert_am`) über der Schwelle liegt und der weiterhin auf den
  Abgleich wartet — geht an die zugewiesene Person, inkl.
  Ferienmodus-Vertretung.

Wie bei `pool-erinnerungen` wird eine Erinnerung erst nach mindestens
einem weiteren Intervall wiederholt, kein zweiter Sonder-Zeitplan wie bei
`datenbank-sicherung`/`mail-digest`: Zeitplan (Default täglich 08:00,
Europe/Zürich) und Schwelle leben unter **Admin → Betrieb → Geplante Jobs**.
Details: [kreditkarten-belege.md](kreditkarten-belege.md#6a-erinnerungen).

### `sync-personen`

Siehe [personen-sync.md](personen-sync.md).

## Benachrichtigungen (E-Mail)

### Links in Mails oder Verweise

Phishing-Mails nutzen anklickbare Portal-Adressen. Darum gibt es die globale
Option **«Links in Mails»** (Admin → Einstellungen → Benachrichtigungen →
Allgemein → «Links in Mails», Schlüssel `mail_links_aktiv`, Standard **aus**):

- **Aus (Standard):** Keine Mail enthält eine Portal-Adresse. Aus jedem Link wird
  ein **Verweis** auf den Ort im Portal, zum Beispiel
  `Menü «Belege» → «Beleg öffnen», Nummer 123, Abschnitt «Rückfragen und Kommentare»`
  oder `Menü «Arbeit» → «Aufgaben»` oder `Admin → «Betrieb» → «Datenbank-Backup»`.
  Die Umwandlung geschieht beim Erzeugen der Mail in `services/mailTemplates.js`
  (`renderTemplate`, Variablen `%link%`, `%einstellungenLink%`, `%pruefseite%`,
  `%portal_url%`) und für Mailtexte ohne Vorlage über `linkOderVerweis`
  (`services/mailVerweis.js`). Texte, die Personen selbst schreiben (z. B. ein
  Kommentar), bleiben unverändert.
- **Ein:** Die Adressen bleiben stehen wie früher.

Die Einstellung gilt für alle neuen Mails; schon eingereihte Mails behalten ihren
Text. Die Vorlagen bleiben unverändert bearbeitbar. Die Seite **«Beleg öffnen»**
(Menü «Belege», `/beleg-oeffnen`) gibt es in beiden Fällen: Man tippt die
Belegnummer ein und kommt auf die Seite, die man für diesen Beleg öffnen darf
(Arbeitsseite, Vorgangsansicht oder Prüfseite). Ohne Zugriff und bei unbekannter
Nummer erscheint dieselbe Meldung, damit sich nicht erkennen lässt, welche Belege
es gibt. Die Prüfnummer-Mail an die Revision nennt die Prüfseite nur als Text,
solange die Option aus ist.

Jeder Mailversand läuft über `sendNotification` bzw. `sendRenderedMail`
(`src/services/notify.js`) und die persistente Zustellung
(`src/services/mailZustellung.js`). Eine Mail wird **vor** dem SMTP-Aufruf
dauerhaft in `mail_log` gespeichert und durchläuft diese Status:

| Status | Bedeutung |
|---|---|
| `eingereiht` | gespeichert, Zustellung läuft oder wird automatisch wiederholt (`versuche`, `naechster_versuch_am`, `fehler_details` zeigen den Stand) |
| `geplant` | gespeichert, wartet auf den Digest (täglich oder wöchentlich, je nach persönlicher Wahl); nach einem gescheiterten Digest ebenfalls mit Versuchszähler |
| `versendet` | vom SMTP-Server angenommen (`versendet_am`) |
| `fehlgeschlagen` | endgültig: Wiederholungen ausgeschöpft oder nicht zustellbar (z. B. Vorlage nicht renderbar) — nur noch manuell wiederholbar |

- **Pro Empfänger eine Zeile:** Teilerfolge sind möglich; nur gescheiterte
  Empfänger werden wiederholt, bereits erreichte nie erneut.
- **Parallele Auslöser:** Jede Zeile wird vor dem Versand mit einer
  befristeten Sperre (`sperre_token`/`sperre_bis`, 10 Minuten) beansprucht;
  das Ergebnis wird nur unter demselben Token gespeichert. Timer, manueller
  Cron-Aufruf, Admin-Klick und Request-Versand versenden dieselbe Zeile
  daher nicht doppelt.
- **Anhänge:** Eine Mail kann PDF-Anhänge tragen (`mail_anhaenge`, derzeit
  nur die Spesen-Bestätigung). Bei jedem Versuch wird die Datei neu gelesen
  und gegen den gespeicherten SHA-256 geprüft. Fehlt sie, ist sie nicht
  lesbar oder weicht sie ab, geht **nichts** raus: das zählt als gewöhnlicher
  Fehlversuch mit Wiederholung, nach den ausgeschöpften Versuchen wird die
  Zeile `fehlgeschlagen`. `fehler_details` nennt den Dateinamen (bei
  Lesefehlern ausser `ENOENT` zusätzlich den Fehlercode), nie den Pfad.
  Mails mit Anhängen werden nie für den Digest eingereiht.
- **Neustart:** Nicht zugestellte Zeilen bleiben erhalten; die Sperre eines
  abgestürzten Prozesses läuft ab und `mail-zustellung` versucht erneut.
- **Restrisiko (mindestens einmal, nicht genau einmal):** Stürzt der
  Prozess ab, nachdem der SMTP-Server die Nachricht angenommen hat, aber
  bevor `versendet` gespeichert wurde, wird dieselbe Nachricht nach Ablauf
  der Sperre erneut verschickt. SMTP bietet keine Idempotenz, mit der sich
  das ausschließen ließe; der Empfänger erhält dann ein Duplikat.
- **Sichtbarkeit:** Erinnerungs-, Digest- und Zustell-Läufe mit
  Zustellfehlern enden im Verlauf mit Status `fehler` und nennen die Bilanz
  (versendet / zur Wiederholung eingereiht / endgültig fehlgeschlagen /
  für Digest geplant). `POST /internal/cron/*` antwortet dann mit `500`.
  **Admin → Betrieb → Mail-Protokoll** zeigt Status, Versuche und nächsten Versuch.
- **Manueller Weg:** „Erneut versenden“ legt für eine `fehlgeschlagen`e
  (oder `versendet`e) Zeile eine neue Zeile an und stellt sie sofort zu;
  die alte bleibt als Nachweis. Für eine noch `eingereiht`e Zeile mit
  gescheitertem Versuch versucht „Jetzt erneut versuchen“ **dieselbe** Zeile
  sofort — ohne Duplikat.
- **Erinnerungsmarker** (`reminder_gesendet_at`, `freigabe2_*_gesendet_at`,
  `kk_erinnert_am`, `letzte_erinnerung_am`) bedeuten „Erinnerung dauerhaft
  eingereiht“, nicht „zugestellt“. Den Zustellstand zeigt `mail_log`.

`resolveEmpfaenger` löst die Tokens `gruppe:buchhaltung`/`gruppe:admin` zur
Versandzeit gegen die **aktuelle** Gruppenmitgliedschaft auf (keine feste
Liste, die veraltet). Betreff und Text jedes Typs kommen aus einer unter
**Admin → Einstellungen → Benachrichtigungen** editierbaren Vorlage mit `%variable%`-
Platzhaltern (`src/services/mailTemplates.js`), nicht mehr aus fest
codierten Strings.

### Admin-Seite „Benachrichtigungen“

Eine Seite für alle Ereignisse: **Admin → Einstellungen → Benachrichtigungen**
(`/admin/benachrichtigungen`, nur `superadmin`; Aufbau und Bedienung:
[admin-bereich.md](admin-bereich.md#benachrichtigungen-adminbenachrichtigungen)).
Sie ersetzt die früheren Seiten „Eskalationszeiten“ und „Mail-Einstellungen“.
Pro Ereignis gibt es drei Blöcke: **Wann** (Zeiten bzw. Schwellen), **Wer**
(automatische Empfänger als fester Text plus zusätzliche Empfänger) und
**Was** (Betreff und Text mit Variablen-Knöpfen, Live-Vorschau, Test-Mail).
Die Werte liegen unverändert in `admin_config`; die Seite ändert nur die
Bedienung. Ereignis-Definitionen (Bereich, Variablen, Konfig-Schlüssel):
`src/services/benachrichtigungsEreignisse.js`.

Zusatzempfänger werden als Liste gespeichert, ein Eintrag pro Zeile oder
komma-getrennt: `gruppe:buchhaltung`, `gruppe:admin`, `person:<ID>` oder eine
E-Mail-Adresse. `person:<ID>` wird beim Versand zur **aktuellen** Mailadresse
aufgelöst (`resolveEmpfaenger`, `src/services/empfaenger.js`); inaktive oder
gelöschte Personen werden beim Versand still übersprungen.

Die Vorlagen `zuweisung` und `ablehnung` gelten auch für Spesen-Positionen. Damit ihr Betreff
dann nicht «Rechnung» sagt, gibt es die Variable **`%belegArt%`** («Rechnung» oder
«Spesen-Position», `belegArtFuerJob` in `src/services/notify.js`); die Standardbetreffe lauten
«Neue %belegArt% zur Bearbeitung» und «%belegArt% abgelehnt». Beim Start wird ein Betreff, der
noch wörtlich dem alten Standard entspricht, darauf umgestellt; ein angepasster Betreff bleibt,
wie er ist (dort lässt sich `%belegArt%` von Hand einsetzen).

| Typ | Auslöser |
|---|---|
| `zuweisung` | automatische Zuweisung beim Eingang, Übergabe an Freigeber 2, Interessenskonflikt-Übergabe, Hinweis-Konto |
| `reminder` | Pool-Rechnung länger als `reminder_stunden` unbeansprucht |
| `eskalation` | Pool-Rechnung länger als `eskalation_stunden` unbeansprucht |
| `freigabe2-reminder` | `freigabe2`-Job länger als `freigabe2_reminder_stunden` unbeantwortet — geht an den effektiven Freigeber 2 |
| `freigabe2-eskalation` | `freigabe2`-Job länger als `freigabe2_eskalation_stunden` unbeantwortet — geht erst nach erfolgter Übergabe an die Admin-Gruppe raus |
| `ablehnung` | Rechnung bei Kontierung oder Freigabe 2 abgelehnt |
| `sync-fehler` | ChurchTools-Sync fehlgeschlagen oder abgebrochen — **immer sofort**, unabhängig von der persönlichen Wahl |
| `auffaelligkeiten-warnung` | Kontierung trotz Auffälligkeiten im Prüf-Popup bestätigt (ersetzt `iban-warnung`; die alten `mail_vorlage_iban_warnung_*`-Schlüssel bleiben in bestehenden Datenbanken ungenutzt liegen); an Freigeber 1 + 2, die kontierende Person und `iban_abweichung_empfaenger` — **immer sofort**, unabhängig von der persönlichen Wahl |
| `iban-aenderung` | Bei einem Lieferanten wurde eine IBAN hinzugefügt oder gelöscht (Admin → Kreditoren, auch beim Anlegen eines Lieferanten mit IBAN); an `iban_aenderung_empfaenger` (Standard: Buchhaltung und Administration, einstellbar). **Immer sofort**; die ändernde Person wird nicht ausgenommen und bekommt die Mail, wenn sie Empfänger ist. Variablen: Lieferant, IBAN (gekürzt), Art der Änderung, wer, wann, Link (auf die Seite des Lieferanten) |
| `rechnungsnummer-warnung` | Rechnungsnummer bei Kontierung bereits für denselben Kreditor erfasst |
| `duplikat-warnung` | Möglicher Doppelscan: gleicher Kreditor, Betrag und Zahlungsziel, Eingang binnen 14 Tagen |
| `kk-abrechnung-zugewiesen` | Kreditkartenabrechnung (manuell oder automatisch erkannt) einer Karte zugeordnet — geht an die verantwortliche Person |
| `spesen-bestaetigung` | alle Positionen einer Spesenabrechnung erledigt und mindestens eine freigegeben — an die einreichende Person, mit den gestempelten Belegen als Anhang; **immer sofort**, auf der Seite ein-/ausschaltbar (`spesen_bestaetigung_aktiv`, Standard an). Variablen: `%name%`, `%titel%`, `%eingereicht_am%`, `%positionen%`, `%summe%`, `%nicht_freigegeben%`, `%anhang_hinweis%`, `%portal_url%`, `%portalName%`. Details: [spesen-einreichung.md](spesen-einreichung.md#4-bestätigung-an-die-einreichende-person) |
| `rapport-zuweisung` | Rapport zur Kenntnis zugeteilt (bzw. Empfänger ersetzt) — an die zugeteilte Person; **folgt** der persönlichen Sofort-/Digest-Wahl; Ferienvertretung wird nicht informiert |
| `rapport-reminder` | offene Kenntnisnahme länger als `rapport_reminder_stunden` unbestätigt — an die Person selbst, **immer sofort** |
| `rapport-eskalation` | Rapport länger als `rapport_eskalation_stunden` nicht vollständig bestätigt — an `rapport_eskalation_empfaenger` (leer = Admin-Gruppe), **immer sofort** |
| `kk-beleg-erinnerung` | seit langem offener Kreditkartenbeleg/-entwurf bzw. noch nicht abgeglichene Kreditkartenabrechnung (Job `kk-beleg-erinnerungen`, siehe oben) |
| `admin-umzuweisung` | Admin hat einen laufenden Vorgang umgehängt; an die neue Person (plus deren Ferienvertretung) und die bisherige. Ebenso, wenn eine abgelehnte Rechnung zurück in den Pool gelegt wurde (nur an die bisher zugewiesene Person); **immer sofort** wie `sync-fehler`/`auffaelligkeiten-warnung`/`kk-beleg-eingegangen` |
| `kk-beleg-eingegangen` | per Mail eingereichter Kreditkartenbeleg als Entwurf angelegt — **immer sofort**, unabhängig von der persönlichen Wahl (Link zum Vervollständigen soll nicht bis zum nächsten Digest warten) |
| `neues-geraet` | Anmeldung von einem für die Person noch unbekannten Gerät (Cookie `fp_geraet`) — an die Person selbst, **immer sofort**; siehe [betrieb-und-nutzung.md](betrieb-und-nutzung.md) |
| `kommentar` | neuer Kommentar an einem Vorgang — an Beteiligte und Erwähnte (nicht an den Schreiber); folgt der persönlichen Wahl; Details und Links: [kommentare.md](kommentare.md) |
| `fehlermeldung` | Person hat über „Problem melden“ ein Problem gemeldet — an alle mit Recht `betrieb_einsehen`, **immer sofort** |

**Sofort oder gesammelt:** Ob eine Mail sofort geht oder als
`status = 'geplant'` auf den `mail-digest`-Job (siehe oben) wartet, entscheidet
die Wahl des Empfängers (siehe nächster Abschnitt) — ausser bei den **immer
sofort zugestellten Typen**, die nie warten. Das sind genau die Typen in
`IMMER_SOFORT_TYPEN` (`src/services/notify.js`):
`sync-fehler`, `auffaelligkeiten-warnung`, `kk-beleg-eingegangen`, `admin-umzuweisung`,
`audit-pruefnummer`, `neues-geraet`, `fehlermeldung`, `testmail`, `reminder`,
`eskalation`, `freigabe2-reminder`, `freigabe2-eskalation`,
`rapport-reminder`, `rapport-eskalation`, `kk-beleg-erinnerung`, `sicherheitsalarm`, `duplikat-warnung`,
`rechnungsnummer-warnung`, `iban-aenderung` und `spesen-bestaetigung` (Anhänge
passen nicht in die Sammelmail). Erinnerungen und Eskalationen sind zeitkritisch
und dürfen nie eine Woche warten; die Warnungen sind sicherheits- oder
betriebsrelevant. Alle übrigen Typen (u. a. `zuweisung`, `rapport-zuweisung`, `ablehnung`,
`kommentar`, `kk-abrechnung-zugewiesen`) folgen der Wahl.

### Persönliche Benachrichtigungen (Meine Benachrichtigungen)

Jede angemeldete Person wählt unter **`/meine-benachrichtigungen`** (Navigation
„Benachrichtigungen“, `GET`/`POST`, mit CSRF-Token), wie sie die nicht
zeitkritischen Mails bekommt:

| Wahl | Spalte `personen.benachrichtigung` | Wirkung |
|---|---|---|
| Standard der Administration | `NULL` | es gilt `mail_standard_benachrichtigung` |
| Sofort | `sofort` | jede Mail einzeln, wie bisher |
| Täglich | `taeglich` | eine Zusammenfassung pro Tag zur Versandzeit |
| Wöchentlich | `woechentlich` | eine Zusammenfassung pro Woche am Wochentag `mail_digest_wochentag` |

**Mit aktivem CT-Chat** (seit 1.4.22) gibt es nur ein Formular mit den Gruppen
«Wohin» (Mail/Chat je Bereich), «Wie oft · Mail», «Wie oft · Chat» und
«Ruhezeit». «Wie oft · Mail» ersetzt die frühere Radio-Auswahl und bietet
dieselben Werte (Standard der Administration, sofort, täglich, wöchentlich);
«Wie oft · Chat» die Taktung des Chats. Gespeichert wird zuerst, danach
zugestellt (Wechsel auf «sofort» stellt Wartendes zu); scheitert die
Zustellung, bleiben die Werte gespeichert und die Seite zeigt einen Hinweis.
Ohne aktiven Chat bleibt die Auswahl wie in der Tabelle.

Die Administration legt den Standard (Default `sofort`) und den Wochentag
(Default `1` = Montag) unter **Admin → Einstellungen → Benachrichtigungen** (Ereignis „Zusammenfassung & Versandzeit“) fest.

- **Wechsel auf „sofort“:** Wartende (`geplant`e) Mails der Person werden
  sofort als Digest zugestellt, die Seite meldet die Anzahl. Auch wer den
  Standard der Administration wählt und dieser „sofort“ ist, bekommt Wartendes
  sofort.
- **Wechsel zwischen täglich und wöchentlich:** Wartendes bleibt erhalten; der
  nächste Digest-Lauf entscheidet nach der aktuellen Wahl.
- **Wöchentlich holt nach:** Auch ausserhalb des Wochentags geht der Digest raus,
  sobald die älteste wartende Mail 7 Tage alt ist.
- **Gemeinsame Adressen:** Die Zuordnung erfolgt über die Mailadresse (ohne
  Gross-/Kleinschreibung; Leerzeichen um die gesuchte Adresse werden ignoriert, gespeicherte Adressen werden nicht getrimmt). Teilen sich mehrere Personen
  eine Adresse, gilt die **kürzeste Bündelung** (sofort vor täglich vor
  wöchentlich); aktive Personen gehen deaktivierten vor. Adressen ohne passende
  Person (z. B. Sammeladressen) erhalten den Admin-Standard.
- **Fristenhinweis:** Ist die gewählte Bündelung länger als die kürzeste
  Erinnerungs-/Eskalationsfrist (`reminder_stunden`, `eskalation_stunden`,
  `freigabe2_reminder_stunden`, `freigabe2_eskalation_stunden`; täglich = 24 h,
  wöchentlich = 168 h), zeigt die Seite einen Hinweis, dass neue Aufgaben
  eventuell erst nach der Erinnerung sichtbar werden — Erinnerungen kommen
  trotzdem sofort. Es werden im Zweifel alle vier Fristen berücksichtigt.
- **Ungültige Eingabe:** `422`; Änderungen sind im Audit-Log (Spalte
  `benachrichtigung` erscheint in vorher/nachher).

**Migration bestehender Installationen** (einmalig und idempotent beim Start,
`migrateBenachrichtigungEinstellung` in `src/db/index.js`): Fehlt
`mail_standard_benachrichtigung`, wird es auf `taeglich` gesetzt, wenn bisher
`mail_batching_aktiv = '1'` war, sonst auf `sofort`. Das Verhalten der
Installation bleibt damit unverändert. `mail_batching_aktiv` bleibt als
Schlüssel in `admin_config` bestehen, wird aber nirgends mehr gelesen. Die
gespeicherte Digest-Vorlage wird auf die neue Fassung gehoben, sofern sie noch
dem alten Standardtext entspricht; angepasste Vorlagen bleiben unberührt.

**Digest-Vorlage:** zusätzlich zu den bisherigen Variablen (`%empfaengerName%`,
`%anzahl%`, `%eintraege%`, `%link%`, `%portalName%`) stehen `%zusammenfassung%`
(klein geschrieben: „tägliche“, „wöchentliche“ nach der aktuellen Wahl; „gesammelte“
bei einer einmaligen Sofort-Zustellung nach dem Wechsel auf „sofort“) und
`%einstellungenLink%` (Link auf `/meine-benachrichtigungen`) zur Verfügung. Da
der Wert klein geschrieben ist, gehört er mitten in einen Satz („Deine
%zusammenfassung% Zusammenfassung“). Standardbetreff:
„Freigabeportal: Deine %zusammenfassung% Zusammenfassung (%anzahl% Ereignisse)“.
Standardtext:

```
Hallo %empfaengerName%,

Deine %zusammenfassung% Zusammenfassung (Einstellung ändern: %einstellungenLink%)

Folgende Ereignisse warten auf dich:

%eintraege%

Bitte im Freigabeportal anmelden: %link%

Freundliche Grüsse
%portalName%
```

Die Admin-Maske speichert Vorlagen mit LF-Zeilenenden (CRLF aus dem Browser wird
normalisiert) und warnt, wenn der Digest-Text `%zusammenfassung%` oder
`%einstellungenLink%` nicht enthält. Die Migration vergleicht Zeilenenden- und
Rand-Leerraum-unabhängig; angepasste Vorlagen bleiben unverändert.

**Weitere Regeln:**

- Personen ohne Mailadresse sehen auf der Seite einen Hinweis; die Wahl lässt
  sich speichern, es wird aber nichts zugestellt.
- Teilen sich Personen eine Adresse, zeigt die Seite den tatsächlich geltenden Wert.
- Stellt die Administration den Standard auf „sofort“, werden Wartende der
  Adressen, für die nun „sofort“ gilt, sofort zugestellt. Scheitert der Versand,
  wiederholt `mail-zustellung` ihn; die persönliche Seite meldet das.
- Das „7 Tage alt“-Nachholen zählt ab `eingereiht_am` (ursprüngliche Einreihung),
  gescheiterte Wiederholungen setzen das Alter nicht zurück.

Wird eine `geplant`e Zeile so als Teil einer Digest-Mail verschickt, wird
ihr `mail_log`-Eintrag trotzdem auf `versendet` gesetzt, obwohl der darin
gespeicherte, individuell gerenderte `text` nie eigenständig als E-Mail
zugestellt wurde — nur die Digest-Sammel-Mail wurde tatsächlich
verschickt. **Admin → Betrieb → Mail-Protokoll** zeigt also, was verschickt worden
*wäre*, nicht wortwörtlich, was verschickt wurde.

Der Mailer ist optional: fehlt eine vollständige SMTP-Konfiguration, fällt
das Portal automatisch auf einen Mailer zurück, dessen Versandversuche
scheitern, statt den ganzen Prozess abstürzen zu lassen
(`createMailerOrFallback`). Die Mails bleiben dann eingereiht und werden bis
zur Höchstzahl der Versuche wiederholt; die betroffenen Läufe stehen im
Verlauf auf `fehler`.

## CT-Chat als zweiter Kanal

Benachrichtigungen können zusätzlich oder statt per Mail im ChurchTools-Chat
ankommen (Matrix, `chat.church.tools`). Der Chat ist eine **Ergänzung**: Standard
bleibt „nur Mail“, der Chat ist einseitig (keine Antworten, keine Freigaben über
den Chat). Code: `src/services/kanalwahl.js` (Entscheidung, Taktung, Ruhezeit),
`chatZustellung.js` (Outbox), `chatKonto.js` (GUID, Einladung, Beitritt),
`chatTransport.js` (Matrix-Aufrufe), `chatTexte.js` (Texte), Schema in
`src/db/chatSchema.js`.

### Voraussetzungen und Schalter

- **`MATRIX_*` in der Umgebung** (siehe `.env.example`): `MATRIX_HOMESERVER_URL`,
  `MATRIX_SERVER_NAME`, `MATRIX_BOT_ACCESS_TOKEN`. Nur wenn alle drei gesetzt
  sind, ist das Feature überhaupt verfügbar; sonst ruft nichts nach aussen. Der
  Token steht nur in `.env`, nie in der Datenbank, in Logs oder im Audit-Log.
- **`chat_aktiv`** (Admin-Schalter, Standard aus): schaltet den Chat global ein.
- **`chat_links_aktiv`** (Standard aus): ob der Chat anklickbare Links enthält.
  Unabhängig von `mail_links_aktiv`; ist er aus, steht derselbe Verweis wie in
  Mails (siehe [Links in Mails oder Verweise](#links-in-mails-oder-verweise)).
- **`chat_standard_bereiche`**: Bereiche (kommagetrennt), für die der Chat ohne
  eigene Wahl der Person gilt (nur bei aktivem Chat der Person). Standard leer.
- **`chat_max_versuche`** (Standard 6, nur über `admin_config`): Versuche je
  Chat-Zeile, bevor der Mail-Rückfall greift.
- **`chat_vorlage_<typ>`**: Chat-Text je Mailtyp, bearbeitbar je Ereignis unter
  Admin → Einstellungen → Benachrichtigungen (leer = Standardtext).

Die Admin-Seite **Admin → Einstellungen → Benachrichtigungen → CT-Chat**
(`/admin/benachrichtigungen/chat`, Recht `benachrichtigungen_verwalten`) hat die
Schalter, die Standard-Bereiche und eine Testnachricht an die eigene Person
(`POST /chat/einstellungen`, `POST /chat/testnachricht`; Texte je Ereignis:
`POST /:id/chat-text`; alle mit CSRF-Token). `chat_aktiv` lässt sich ohne
`MATRIX_*` nicht einschalten (422).

### Pro Person: Zustand, Kanalwahl, Ruhezeit

Die Person richtet den Chat selbst unter **Meine Benachrichtigungen**
(`/meine-benachrichtigungen`) ein:

1. „Chat aktivieren“ (`POST /chat/aktivieren`) lädt die Person in einen
   Direktraum ein. Die Matrix-ID ist `@ct_<guid in Kleinbuchstaben>:<MATRIX_SERVER_NAME>`
   und wird nie gespeichert, sondern aus `personen.ct_guid` abgeleitet. Fehlt die GUID,
   holt sie das Portal über das Sync-Dienstkonto nach.
2. Die Person **nimmt die Einladung im CT-Chat an**. Es gibt kein automatisches Einladen.
   Erst bei Zustand `aktiv` gilt der Chat; bis dahin geht alles per Mail.
3. Pro Bereich wählt die Person Mail und/oder Chat, je Kanal die Taktung
   (sofort / täglich / wöchentlich; Uhrzeit im Viertelstundenraster, bei wöchentlich
   mit Wochentag 1 = Montag … 7 = Sonntag) und optional eine **Ruhezeit** (Von/Bis
   `HH:MM`, auch über Mitternacht, Zeitzone Europe/Zurich). „Testnachricht“
   (`POST /chat/test`) prüft den Weg. Gespeichert wird mit `POST /kanaele`.
   Chat-Haken zählen serverseitig nur bei aktivem Chat.

Zustände des Raums (`chat_raeume.status`): `nicht_eingeladen`, `eingeladen`,
`aktiv`, `fehler`. Der Job `mail-zustellung` prüft eingeladene Räume bei jedem Lauf
(eingeladen → aktiv, sobald die Einladung angenommen ist) und je Lauf höchstens 50
aktive, die seit mindestens 60 Minuten nicht geprüft wurden. Verlässt die Person den
Raum, wird er auf `nicht_eingeladen` zurückgesetzt (die Person kann neu aktivieren).

### Kanalregeln

`kanalEntscheidung` entscheidet je Ereignis und Empfänger:

| Bedingung | Ergebnis |
|---|---|
| Empfängeradresse gehört nicht genau einer aktiven Person (z. B. Sammeladresse) | nur Mail |
| `chat_aktiv` aus, kein `MATRIX_*`, keine GUID oder Raum nicht `aktiv` | nur Mail |
| Typ `sync-fehler`, `iban-warnung`, `spesen-bestaetigung`, `audit-pruefnummer`, `testmail` | immer nur Mail (Betreiber-Meldungen und PDF-Anhänge) |
| Chat gewählt (eigene Wahl, sonst `chat_standard_bereiche`) und möglich | Chat; zusätzlich Mail nur, wenn die Person Mail für den Bereich nicht abgewählt hat |
| Weder Mail noch (möglicher) Chat gewählt | Mail |

Admin-Alarme an die Administration (Empfängerlisten, Sync-Fehler, IBAN-Warnung) bleiben
damit **nur per Mail**.

### Taktung und Ruhezeit

Die Taktung gilt je Kanal (`person_kanal_takt`); der Admin-Wert ist der Standard.
`IMMER_SOFORT_TYPEN` werden nie gebündelt. Gebündelte Chat-Zeilen (`geplant`) gehen
zur Digest-Zeit der Person als **eine Sammelnachricht** hinaus; mehrere gleichzeitig
fällige Zeilen (z. B. nach dem Ende der Ruhezeit) ebenfalls. Der Chat-Digest geht zur
selbst gewählten Uhrzeit hinaus, auch wenn diese in der Ruhezeit liegt: die Person hat
sie bewusst gewählt.

Die **Ruhezeit gilt nur für den Chat**. Nachrichten, die in die Ruhezeit fallen,
warten bis zu deren Ende; **nur `sicherheitsalarm` und `iban-aenderung` durchbrechen
sie**. Mails sind nie betroffen. Im Wartungsmodus wird nichts gesendet und kein
Versuch gezählt; im Testmodus erfolgt kein Aufruf nach aussen (In-Memory-Transport).

### Zustellung und Mail-Rückfall

Der Chat läuft über die Outbox `chat_log` (Wiederholung mit Backoff, befristete
Zeilensperre gegen Doppelversand, wie bei `mail_log`). Status: `eingereiht`,
`geplant`, `versendet`, `fehlgeschlagen`. Ein vorübergehender Fehler wird bis
`chat_max_versuche` wiederholt (länger, wenn der Server eine Wartezeit verlangt);
ein dauerhafter Fehler (z. B. Raum verlassen) setzt den Raum zurück und scheitert
sofort. Ist der Chat beim Versand ausgeschaltet oder der Raum nicht mehr aktiv,
scheitert die Zeile ohne Versuch.

**Mail-Rückfall:** Im Endzustand `fehlgeschlagen` reiht dieselbe Transaktion genau
einmal die ursprünglich gerenderte Mail ein (`chat_log.rueckfall_mail_id`). Eine
Benachrichtigung geht so nie nur im Chat verloren. Hat die Person für den Bereich
Mail **und** Chat gewählt, bekommt sie die Mail ohnehin; dann scheitert die Chat-Zeile
ohne zweite Mail (`chat_log.rueckfall_noetig = 0`, nur Audit-Eintrag). Die Chat-Zeile trägt dafür
`mail_betreff`, `mail_text` und `mail_empfaenger`. Fehlertexte enthalten nie den Token.

Die Zustellung ist **at-least-once**: Läuft ein Aufruf nach der Annahme durch den Server
in ein Timeout, wird wiederholt und die Nachricht kann selten doppelt erscheinen.

Der Anstoss kommt aus `reiheBenachrichtigungEin` (`notify.js`): Sofortzeilen werden
im Hintergrund zugestellt, den Rest (Wiederholungen, Ruhezeit-Ende, Digests, Beitritts-
prüfung) erledigt der Job `mail-zustellung` mit; es gibt keinen eigenen Jobnamen.
Die Cron-Details nennen „Chat versendet“, „Chat zur Wiederholung“, „Chat per
Mail-Rückfall“ und „Chat-Räume geprüft/geändert“.

### Chat-Inhalt

Im Chat stehen nur **Ereignis, Belegart, Vorgangsnummer und Link**. Nie Beträge,
IBAN, Kreditoren, Dateinamen, Namen Dritter oder Kommentar- und Grundtexte. Es sind
nur die Variablen `%empfaengerName%`, `%belegArt%`, `%vorgangsnummer%`, `%link%`,
`%portalName%` und `%stunden%` zulässig (andere bleiben leer, im Admin-Formular
werden unbekannte Platzhalter mit 422 abgewiesen). Nur Klartext.

### Protokoll (`chat_log`)

Jede Chat-Benachrichtigung steht in `chat_log` (Typ, Vorgangsnummer, Text, Status,
Versuche, Fehler). Nach dem Versand werden die Rückfall-Felder (`mail_betreff`,
`mail_text`, `mail_empfaenger`) geleert; abgeschlossene Zeilen (`versendet`,
`fehlgeschlagen`) löscht die nächtliche Bereinigung nach der Aufbewahrungsfrist von
`mail_log` (`mail_log_aufbewahrung_tage`). Audit: `chat_aktiviert`, `chat_test_person`,
`chat_raum_zurueckgesetzt`, `chat_zustellung_fehlgeschlagen` (nur IDs, Status, Codes). Details zum Schema: [datenmodell.md](datenmodell.md#chat_raeume-chat_log-person_kanal_wahl-person_kanal_takt).

### Bekannte Grenze

Das Portal nutzt den Chat-Server von ChurchTools über das Matrix-Protokoll. ChurchTools
dokumentiert und garantiert diese Nutzung **nicht**; ein ChurchTools-Update kann sie
ändern oder einschränken. Fällt der Chat aus, greift der Mail-Rückfall, nichts geht
verloren. Nach einem CT-Update die Testnachricht prüfen.
