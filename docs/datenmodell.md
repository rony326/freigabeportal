# Datenmodell

SQLite-Datenbank aus `schema.sql` und den Migrationen in `src/db/index.js`
sowie `src/db/*Schema.js`. Der konfigurierte `DB_PATH` kann nach einem
Offline-Restore über `<DB_PATH>.active.json` auf den aktiven Datenstand
verweisen. Kein ORM: Repositories und Services verwenden handgeschriebenes SQL.
Das ER-Diagramm zeigt das fachliche Kernmodell; zusätzliche Nachweis- und
Betriebstabellen sind darunter beschrieben.

## ER-Diagramm

```mermaid
erDiagram
    personen ||--o{ jobs : "zugewiesen_an / abgelehnt_von"
    personen ||--o{ konten : "freigeber1/2, stellvertreter1/2"
    personen ||--o{ person_berechtigungen : "hat"
    personen ||--o{ freigaben : "handelt"
    konten ||--o{ jobs : "konto_id"
    konten ||--o{ kreditoren : "default-Konto"
    kreditoren ||--o{ jobs : "kreditor_id"
    kreditoren ||--o{ kreditor_ibans : "hat"
    kreditoren ||--o{ zuweisungsregeln : "Ziel"
    jobs ||--o{ freigaben : "Verlauf"
    jobs ||--o{ kenntnisnahmen : "Rapport: je Empfänger:in eine Zeile"
    personen ||--o{ kenntnisnahmen : "person_id"
    jobs ||--o{ mail_log : "ausgelöste Mails"
    jobs ||--o{ jobs : "aufgesplittet_von (Parent → Teile)"
    jobs ||--o{ job_loeschungen : "Löschprotokoll (kein FK)"
    personen ||--o{ backup_wiederherstellungen : "Restore-Protokoll (kein FK)"
    personen ||--o{ spesenabrechnungen : "eingereicht_von"
    spesenabrechnungen ||--o{ jobs : "spesenabrechnung_id (Sammelabrechnung → Positionen)"
    personen ||--o{ jobs : "eingereicht_von (Spesen)"
    personen ||--o{ kreditkarten : "verantwortlich_id"
    kreditkarten ||--o{ kreditkarte_erfasser : "Modus B"
    kreditkarten ||--o{ kk_belege : "kreditkarte_id"
    kreditkarten ||--o{ jobs : "kreditkarte_id (Abrechnungs-Job)"
    kk_belege ||--o{ kk_beleg_ereignisse : "beleg_id"
    jobs ||--o| kk_belege : "zugeordnet_job_id (Teil-Job ← Beleg)"
    jobs ||--o{ kommentare : "job_id (Rückfragen, unveränderlich)"
    personen ||--o{ kommentare : "person_id (Verfasser, kein FK)"
    jobs ||--o{ vorgang_hinzuziehungen : "job_id (per @Name hinzugezogen, unveränderlich)"
    kommentare ||--o{ vorgang_hinzuziehungen : "kommentar_id"
    jobs ||--o{ kommentar_gelesen : "job_id"
    personen ||--o{ kommentar_gelesen : "person_id (kein FK)"

    personen {
        text churchtools_person_id PK
        text vorname
        text nachname
        text email
        int aktiv
        text gruppen "JSON-Array von Gruppen-IDs"
        int ct_person_unresolved
        text last_synced_at
        text last_login_at
        text ferienmodus_von
        text ferienmodus_bis
        text ferienmodus_stellvertreter_id FK
        text benachrichtigung "NULL/sofort/taeglich/woechentlich"
        text deaktiviert_am
        text deaktivierungsgrund
    }
    person_berechtigungen {
        text person_id PK,FK
        text berechtigung PK "CHECK: 11 feste Werte"
    }
    konten {
        int id PK
        text kontonummer
        text bezeichnung
        text freigeber1_id FK
        text stellvertreter1_id FK
        text freigeber2_id FK
        text stellvertreter2_id FK
        int aktiv
    }
    kreditoren {
        int id PK
        text name
        int konto_id FK "optionales Default-Konto"
        int aktiv
        text zahlungsart "ueberweisung | dauerauftrag | lastschrift | kreditkarte"
        int betrag_schwankt "0/1"
    }
    kreditor_ibans {
        int id PK
        int kreditor_id FK
        text iban UK
        text quelle "manuell | bestaetigt"
        text erstellt_am
        text erstellt_von "Person, NULL = unbekannt (Altbestand)"
    }
    zuweisungsregeln {
        int id PK
        text absender_muster UK
        int kreditor_id FK
    }
    spesenabrechnungen {
        int id PK
        text eingereicht_von FK
        text eingereicht_am
        text titel "optional, Freitext"
        text bestaetigung_am "NULL = noch offen"
        text bestaetigung_vermerk "versendet | keine | deaktiviert | altbestand"
    }
    jobs {
        int id PK
        text eingang_am
        text quelle "scanner | lieferant | spesen"
        text absender
        text dateiname
        text pdf_dateiname "Name des PDF-Teils (n8n)"
        text pdf_pfad
        text status "12 mögliche Werte"
        int konto_id FK
        text zugewiesen_an FK
        int kreditor_id FK
        int aufgesplittet_von FK "Parent-Job"
        text datei_hash "SHA-256, für n8n-Idempotenz"
        text betrag
        text zahlungsziel
        text rechnungsnummer
        text lieferant
        text typ "rechnung | gutschrift | rapport, NULL bei Spesen"
        int hinweis_konto_id FK
        text zeitstempel_gesetzt_am
        text zeitstempel_datei_hash
        text qr_iban
        text qr_referenz
        text qr_betrag
        text qr_creditor_name
        text rechnungsposition "Freitext je Splitkind"
        text gruppe_pdf_pfad "nur auf Splitgruppen-Elternjob"
        text gruppe_zeitstempel_gesetzt_am
        text gruppe_zeitstempel_datei_hash
        int beleg_seitenzahl
        text eingereicht_von FK "nur bei quelle=spesen"
        text auslage_datum "nur bei quelle=spesen"
        text beschreibung "nur bei quelle=spesen"
        int spesenabrechnung_id FK
        text rechnungsdatum "nur bei quelle=spesen befüllt"
        int kreditkarte_id FK "gesetzt auf dem Abrechnungs-Job"
        text kk_eigenbeleg_grund "Teil-Job ohne Beleg: Begründung / 'Gebühr/Zins'"
        text kk_markiert_am
        text kk_erinnert_am "letzte Abrechnungs-Erinnerung"
        text kk_text_betraege "JSON-Cache der PDF-Textanalyse"
        text freigabe2_umgeleitet_an FK "Admin-Umleitung Freigabe 2"
        text rapport_markiert_von FK "Rapport: markierende Person"
        text rapport_markiert_am
        text rapport_bemerkung
        text rapport_eskaliert_am "Rapport: Eskalation gesendet"
        text betrag_vorschlag "Betrag aus dem n8n-Upload (nur Vorschlag)"
    }
    kreditkarten {
        int id PK
        text bezeichnung
        text karte_endziffern "genau 4 Ziffern oder NULL"
        text karteninhaber_name
        text verantwortlich_id FK
        int erfassung_offen "1 = Modus A, 0 = Modus B"
        text absender_muster "optional, automatische Kartenerkennung"
        int aktiv
        text erstellt_am
    }
    kreditkarte_erfasser {
        int kreditkarte_id PK,FK
        text person_id PK,FK
    }
    kk_belege {
        int id PK
        int kreditkarte_id FK "NULL nur bei status=entwurf"
        text hochgeladen_von FK
        text gekauft_von FK
        text quelle "web | mail | abgleich"
        text pdf_pfad
        text thumbnail_pfad
        text betrag "negativ erlaubt (Rückerstattung)"
        text waehrung
        text kaufdatum
        text beschreibung
        int konto_id FK
        text status "entwurf | offen | zugeordnet | verworfen"
        int zugeordnet_job_id FK
        text zugeordnet_am
        text verworfen_grund
        text verworfen_von FK
        text verworfen_am
        text letzte_erinnerung_am "letzte Beleg-Erinnerung"
        text datei_geloescht_am "Fristlöschung nach dem Verwerfen"
    }
    kk_beleg_ereignisse {
        int id PK
        int beleg_id FK
        text person_id FK "NULL = System"
        text aktion "6 mögliche Werte"
        text zeitpunkt
        text kommentar
    }
    freigaben {
        int id PK
        int job_id FK "kein enforced FK, siehe unten"
        text person_id FK
        text rolle "22 mögliche Werte"
        text zeitpunkt
        text ip
        int interessenskonflikt
        text kommentar
        text eskaliert_von FK
        text vertretung_fuer FK
        text vorher_zustaendig FK
        text ziel_person_id FK
    }
    kommentare {
        int id PK
        int job_id FK
        text person_id
        text text "1–2000 Zeichen"
        text erwaehnt "JSON-Array von Personen-IDs"
        text erstellt_am
    }
    kommentar_gelesen {
        int job_id PK,FK
        text person_id PK
        text zuletzt_am
    }
    mail_log {
        int id PK
        text typ "26 mögliche Werte"
        int job_id FK
        text empfaenger
        text status "eingereiht | geplant | versendet | fehlgeschlagen"
        text versucht_am
        int versuche
        text naechster_versuch_am
        text sperre_bis
        text versendet_am
    }
    job_loeschungen {
        int id PK
        int job_id "bewusst KEIN FK"
        text dateiname
        text geloescht_von FK
        text begruendung
        text zeitpunkt
    }
    backup_wiederherstellungen {
        int id PK
        text dateiname
        text wiederhergestellt_von "bewusst KEIN FK"
        text zeitpunkt
    }
    sync_log { int id PK }
    cron_log { int id PK }
    admin_config { text key PK }
    sessions { text sid PK }
```

## Tabellen im Detail

### `personen`
Lokaler Cache von ChurchTools-Personen, befüllt bei Login und beim
nächtlichen Sync. `gruppen` speichert die Liste der relevanten
ChurchTools-Gruppen-IDs als JSON-Array (nicht die komplette
ChurchTools-Gruppenzugehörigkeit). `ct_person_unresolved` markiert eine
Person, die in ChurchTools nicht mehr auffindbar ist (z. B. nach einem
Personen-Merge) — sie bleibt als historischer Datensatz erhalten statt
gelöscht zu werden. `aktiv = 0` heisst deaktiviert: ChurchTools meldet die
Person als gelöscht oder archiviert (`deaktivierungsgrund`
`churchtools_geloescht`/`churchtools_archiviert`, Zeitpunkt in
`deaktiviert_am`). Fehlende Gruppenmitgliedschaft allein deaktiviert nicht,
sie leert nur `gruppen`; ein erneuter Login reaktiviert und löscht beide
Felder — siehe [personen-sync.md](personen-sync.md#zugangsmodell).

**Benachrichtigung** (`benachrichtigung`): persönliche Bündelung der Mails,
`NULL` = Standard der Administration (`admin_config.mail_standard_benachrichtigung`).
Gültig sind `sofort`, `taeglich`, `woechentlich`; gesetzt über
`/meine-benachrichtigungen` — siehe
[Persönliche Benachrichtigungen](geplante-jobs-und-benachrichtigungen.md#persönliche-benachrichtigungen-meine-benachrichtigungen).

**Chat** (`ct_guid`, `chat_ruhezeit_von`, `chat_ruhezeit_bis`): ChurchTools-GUID für die
Chat-Adresse und die persönliche Ruhezeit des Chats — siehe
[Chat-Tabellen](#chat_raeume-chat_log-person_kanal_wahl-person_kanal_takt).

**Ferienmodus** (`ferienmodus_von`, `ferienmodus_bis`, `ferienmodus_stellvertreter_id`):
selbstverwalteter, additiver Abwesenheits-Zeitraum mit gewähltem Stellvertreter — siehe
[Ferienmodus](rechnungs-workflow.md#ferienmodus--abwesenheits-stellvertretung). "Aktiv" wird nie
gespeichert, sondern bei jeder Prüfung aus dem heutigen Datum berechnet
(`src/services/vertretung.js`).

### `person_berechtigungen`
Additive Einzelrechte, siehe [auth-und-rechte.md](auth-und-rechte.md). Ein
`CHECK`-Constraint erlaubt genau die vergebbaren Rechte aus `src/services/berechtigungKatalog.js`
(`GRANTABLE_BERECHTIGUNGEN`); `migrateSecuritySchema` baut die Tabelle neu auf, sobald der Katalog wächst.

### Wartungsmodus (`admin_config`)
Zustand in `admin_config`: `wartungsmodus_aktiv` (`'1'`/`'0'`) und `wartungsmodus_hinweis` (max. 200 Zeichen). Änderungen auditiert der Trigger auf `admin_config`.

### `gruppen_berechtigungen`
Rechte pro ChurchTools-Gruppe: `gruppe` (`superadmin`, `manager`, `buchhaltung`) und `berechtigung`,
Primärschlüssel `(gruppe, berechtigung)`. Bewusst ohne `CHECK` auf `berechtigung`: gültig ist, was der
Katalog kennt (geprüft in `src/db/gruppenBerechtigungenRepo.js`). Superadmin hat dort immer die Zeile
`gruppenrechte_verwalten`. Befüllt einmalig beim Start (Startwerte), dann über Admin → Gruppenrechte; jede
Änderung steht im Audit-Log (`objekt = 'gruppenrechte'`).

### `konten`
Ein "Konto" ist eine Kostenstelle mit genau vier Rollen: Freigeber 1 +
dessen Stellvertreter, Freigeber 2 + dessen Stellvertreter — alle vier
müssen unterschiedliche, aktive Personen sein
(`validateKontoRoles`). Freigeber 1 kontiert/erstfreigibt, Freigeber 2
erteilt die zweite, unabhängige Freigabe (Vier-Augen-Prinzip).

`buchungsart` (`rechnung`, `gutschrift`, `beides`; Standard und Wert bestehender Konten: `beides`, `CHECK`) sagt, was auf das Konto gebucht werden darf. Änderungen stehen über den Audit-Trigger auf `konten` (`vorher`/`nachher`) im Audit-Log. Logik: `kontoErlaubtFuerTyp` / `filterKontenFuerTyp` in `src/db/kontenRepo.js`.

### `konto_budgets`
Budget pro Konto und Kalenderjahr für die [Auswertung](auswertung.md): `konto_id` → `konten`,
`jahr` (CHECK 2000–2100), `betrag` (REAL, CHECK ≥ 0), `geaendert_von`, `geaendert_am`;
Primärschlüssel `(konto_id, jahr)`. Gepflegt unter Admin → Budgets (`budgets_verwalten`), jede
Änderung über den Audit-Trigger in `audit_ereignisse` (`objekt_id` = `konto_id`, Jahr im
Snapshot).

### `kreditoren` und `zuweisungsregeln`
Bis 2026-09-29 hiessen Tabellen und Spalten fachlich falsch `debitoren`,
`debitor_ibans` und `debitor_id`; die Migration und die Leseadapter fuer
historische Snapshots beschreibt [Kreditoren statt Debitoren](kreditoren-statt-debitoren.md).
`kreditoren.id` ist eine interne ID, keine Kreditorennummer der Buchhaltung;
`konto_id` verweist auf das Standard-Konto (`konten`) und wurde nicht veraendert.
Ein Kreditor (Lieferant) kann ein Default-Konto haben. `zuweisungsregeln`
bildet Absender-Muster (exakte E-Mail-Adresse oder Domain) auf einen
Kreditor ab — trifft eine Regel beim Rechnungseingang, wird der Job direkt
diesem Kreditor/Konto zugewiesen statt in den Pool zu fallen (siehe
[rechnungs-workflow.md](rechnungs-workflow.md)).

### `spesenabrechnungen`
Reine Gruppierung für eine Spesen-Sammelabrechnung — kein eigener
Workflow-Status, keine eigene Freigabe. Jede Position lebt und stirbt als
unabhängiger `jobs`-Datensatz; diese Tabelle dient nur dazu, der
einreichenden Person ihre zusammengehörigen Positionen wieder anzuzeigen
(`titel` optional, freier Text).

Zwei Spalten halten fest, ob über die
[Bestätigung an die einreichende Person](spesen-einreichung.md#4-bestätigung-an-die-einreichende-person)
entschieden ist: `bestaetigung_am` (`NULL` = offen; höchstens einmal gesetzt)
und `bestaetigung_vermerk` — `versendet` (Mail in die Outbox eingereiht; den
Zustellstand zeigt `mail_log`), `keine` (keine Position freigegeben, keine
Mailadresse, oder der Beleg einer freigegebenen Position war schon gelöscht
und nicht kopiert), `deaktiviert` (Schalter war aus) oder `altbestand` (beim Anlegen
der Spalten einmalig für schon erledigte Abrechnungen gesetzt: jede Position
`abgelehnt`, `geloescht`, `abgeholt`, `archiviert` oder mit
Bexio-Versandquittung). Details:
[spesen-einreichung.md](spesen-einreichung.md).

### `kreditkarten`, `kreditkarte_erfasser`, `kk_belege`, `kk_beleg_ereignisse`
Dritte Domäne neben Rechnungen und Spesen: Kreditkartenbelege lassen sich
vorab hochladen (`kk_belege`, bewusst **keine** `jobs`-Zeilen) und werden
erst beim Abgleich der Monatsabrechnung zu Teil-Jobs
(`kk_belege.zugeordnet_job_id`). `kreditkarte_erfasser` schränkt das
Erfassen optional auf eine gepflegte Liste ein (Modus B, nur ausgewertet
bei `kreditkarten.erfassung_offen = 0`). `kk_beleg_ereignisse` ist ein
eigenes Audit-Log für Belege, solange sie noch keine `jobs`-Zeile haben
(`person_id = NULL` heisst System). Details:
[kreditkarten-belege.md](kreditkarten-belege.md).

### `kreditor_ibans`
Ein Kreditor kann mehrere bekannte IBANs haben (`quelle`: manuell vom Admin
erfasst; neue IBANs entstehen nur noch im Admin. `bestaetigt` ist ein
Altwert aus der entfernten Funktion „IBAN merken“; solche Zeilen bleiben
gültig). `erstellt_am` und `erstellt_von` (Person, bei Altbestand NULL = unbekannt) liefern den
Hinweis „neue IBAN“ in Freigabe 2. Basis für die Betrugserkennung, siehe
[qr-bill-und-betrugserkennung.md](qr-bill-und-betrugserkennung.md).

`kreditoren.zahlungsart` (`ueberweisung` Default | `dauerauftrag` |
`lastschrift` | `kreditkarte`) legt fest, ob eine IBAN Pflicht ist (nur bei
Überweisung und Dauerauftrag; sonst ist der Lieferant nie „unvollständig“).
`kreditoren.betrag_schwankt` schaltet die Prüfung „ungewöhnlich hoher Betrag“
für diesen Lieferanten ab.

### `kontierung_auffaelligkeiten`
Bewusst bestätigte Auffälligkeiten aus dem Prüf-Popup: `job_id` → `jobs`,
`person_id`, `zeitpunkt`, `befunde_json` (Liste aus `code`, `schwere`, `titel`,
`text`) und `bemerkung` („Wie hast du geprüft?“). Append-only: Trigger
verhindern UPDATE und DELETE. Eine Zeile pro bestätigter Kontierung; beim
Aufsplitten bekommt jedes Teil-Job-Kind eine. Speist den Kasten
„Auffälligkeiten, bewusst bestätigt“ (Freigabe 2, Kontierung, Admin-Vorgang).
Details: [qr-bill-und-betrugserkennung.md](qr-bill-und-betrugserkennung.md).

### `jobs`
Die zentrale Tabelle — eine Zeile pro Rechnung/Beleg/Spesen-Position.
`status` ist eine von zwölf Werten (State Machine, siehe
[rechnungs-workflow.md](rechnungs-workflow.md)). Die vielen
`*_eskaliert_*`-Spalten protokollieren Interessenskonflikt-Eskalationen
getrennt für Freigabe 1 und Freigabe 2. Die Freigabe-2-Spalten tragen auch die
Vier-Augen-Umleitung nach Freigabe 1 (erkennbar am Anfang bzw. Nachsatz in
`freigabe2_eskalationsgrund`; sie gilt nur für eine Runde, siehe
[rechnungs-workflow.md](rechnungs-workflow.md#3-freigabe-2-status-freigabe2)).
`aufgesplittet_von` verweist auf
den ursprünglichen Job, wenn diese Zeile aus einer Aufsplittung entstand —
der Elternjob bleibt (Status `aufgesplittet`) als historische Referenz
erhalten. Die `qr_*`-Spalten cachen die beim Eingang aus dem Swiss-QR-Bill
gelesenen Zahlungsdaten. `typ` (`rechnung`/`gutschrift`, nur bei
`quelle IN ('scanner','lieferant')` gesetzt) unterscheidet Gutschriften
von Rechnungen, ohne den Betrag selbst mit Vorzeichen zu versehen — siehe
[rechnungs-workflow.md](rechnungs-workflow.md#2-kontierung-status-zugewiesen).

**Splitgruppen-Spalten** (`rechnungsposition`, `gruppe_pdf_pfad`,
`gruppe_zeitstempel_gesetzt_am`, `gruppe_zeitstempel_datei_hash`,
`gruppe_abgeholt_am`, `beleg_seitenzahl`): `rechnungsposition` ist Freitext
je Splitkind, die übrigen `gruppe_*`-Spalten leben ausschliesslich auf dem
Elternjob und tragen das Ergebnis des kombinierten Splitgruppen-Exports
(siehe [rechnungs-workflow.md](rechnungs-workflow.md#6-splitgruppen--kombinierter-export-statt-n-einzel-buchungen)).
`beleg_seitenzahl` hält fest, wie viele Seiten der ursprüngliche
Beleg/die Rechnung hatte, bevor eine Stempel- oder Visumseite angehängt
wurde — nötig, um beim Gruppen-Merge exakt die Originalseiten zu
kopieren.

**Spesen-Spalten** (`eingereicht_von`, `auslage_datum`, `beschreibung`,
`spesenabrechnung_id`, `rechnungsdatum`): nur bei `quelle = 'spesen'`
befüllt, siehe [spesen-einreichung.md](spesen-einreichung.md). Alle
rechnungsspezifischen Spalten (`absender`, `lieferant`, `rechnungsnummer`,
`kreditor_id`, `zahlungsziel`, `aufgesplittet_von`, `typ`) bleiben bei
einer Spesen-Position `NULL`.

**Kreditkarten-Spalten** (`kreditkarte_id`, `kk_eigenbeleg_grund`,
`kk_markiert_am`, `kk_erinnert_am`, `kk_text_betraege`): `kreditkarte_id`
steht auf dem Abrechnungs-Job (Elternjob), sobald er einer Karte markiert
wurde; `kk_eigenbeleg_grund` auf einem beim Abgleich entstandenen Teil-Job
ohne Beleg. `kk_erinnert_am` ist der Zeitpunkt der letzten
Abgleich-Erinnerung (`kk-beleg-erinnerungen`-Job). `kk_text_betraege`
cacht das Ergebnis der PDF-Textanalyse der Abrechnung als JSON
`{ betraege, daten, total }` (Fundstellen für Beträge/Daten je Textzeile
plus vorgeschlagenes Abrechnungstotal) — einmal berechnet beim
automatischen n8n-Eingang oder beim ersten Aufruf der Abgleich-Seite,
danach aus der Spalte gelesen statt die Abrechnung erneut zu parsen.
Details: [kreditkarten-belege.md](kreditkarten-belege.md).

**Nachweis-Spalten** (`freigabe_snapshot`, `gruppe_freigabe_snapshot`):
`freigabe_snapshot` friert bei Freigabe 2 Jobzeile, Konto, Stempeldaten und
die bestätigte Zahlung (`zahlung`, Version 2) ein; `gruppe_freigabe_snapshot`
auf dem Elternjob friert Kopf, Positionen und die gemeinsame Zahlung einer
Splitgruppe bei deren Finalisierung ein. Beide sind per Trigger
unveränderlich, sobald gesetzt (auch kein Zurücksetzen auf `NULL`), und die
einzige Quelle für exportierte Metadaten — siehe
[export-und-zahlungsintegritaet.md](export-und-zahlungsintegritaet.md).

**Rapport-Spalten** (`rapport_markiert_von`, `rapport_markiert_am`,
`rapport_bemerkung`, `rapport_eskaliert_am`): nur bei `typ = 'rapport'`
(Status `kenntnisnahme`, danach `abgeschlossen` …) befüllt; `typ` kennt dafür
den zusätzlichen Wert `rapport`. `rapport_eskaliert_am` hält fest, dass die
einmalige Eskalation gesendet wurde; Aufheben der Markierung setzt alle vier
Spalten zurück. Konto, Kreditor, Lieferant, Betrag, Zahlungsziel und
Rechnungsnummer bleiben bei einem Rapport `NULL`. Siehe
[rechnungs-workflow.md](rechnungs-workflow.md#9-rapporte-status-kenntnisnahme).

**Vorbefüllung beim Eingang:** `rechnungsnummer` und `zahlungsziel` können
schon beim n8n-Eingang gesetzt sein (vor der Kontierung, die sie
überschreibt; solange nicht kontiert, verlangt sie für diese KI-Werte einen
Bestätigungs-Haken, `src/services/kiBestaetigung.js`). Ein mitgeschickter
Betrag steht dagegen nur in
`betrag_vorschlag` – `betrag` bleibt bis zur Kontierung `NULL`, damit
Dubletten- und Betragsprüfungen nie mit einem ungeprüften Wert rechnen.
Ob ein Vorgang kontiert ist, erkennen Anzeige und Bestätigungspflicht an
`betrag IS NOT NULL`. `betrag_vorschlag` wird nicht exportiert und nach der
Kontierung nicht mehr angezeigt. Siehe
[n8n-schnittstelle.md](n8n-schnittstelle.md).

### `kenntnisnahmen`
Eine Zeile je zugeteilter Person und Rapport (`job_id`, `person_id`,
`zugeteilt_am`). `bestaetigt_am` ist der Zeitpunkt der Bestätigung;
`entfernt_am`/`entfernt_von`/`begruendung` markieren eine entfernte,
ersetzte oder bei Aufheben der Markierung geschlossene Zeile,
`ersetzt_durch_id` verweist auf die Nachfolgerzeile, `erinnert_am` auf den
gesendeten Reminder. **Append-only:** `DELETE` ist per Trigger gesperrt,
bestätigte Zeilen sind unveränderlich (`UPDATE` verboten). Ein Teil-Unique-
Index erlaubt je Rapport und Person nur **eine offene** Zeile (weder bestätigt
noch entfernt). Mit den zentralen Audit-Triggern protokolliert.
Die `freigaben`-Rollen `rapport_markiert`, `rapport_bestaetigt`,
`rapport_empfaenger_ersetzt`, `rapport_empfaenger_entfernt` und
`rapport_markierung_aufgehoben` ergänzen das Verlaufsprotokoll.

### `altfall_entscheidungen`
Append-only (Trigger gegen `UPDATE`/`DELETE`), höchstens eine Zeile je Job
(`UNIQUE job_id`, bei Splitgruppen der Elternjob). Hält die unter
Admin → Vorgänge → Altfälle getroffene Entscheidung (`nachbestaetigt`/`nur_archiv`),
den angezeigten Stand mit Herkunft je Wert (`angezeigte_daten`, JSON), den
Fingerprint (`stand`), Person, Namen zum Zeitpunkt, Pflichtbegründung und
Zeitpunkt. Jede neue Zeile wird über die zentralen Audit-Trigger zusätzlich
in `audit_ereignisse` protokolliert.

### `freigaben`
Append-only-Protokoll jeder Freigabe-relevanten Aktion (Freigabe 1/2,
Ablehnung, Eskalation, IBAN-Abweichung) — Grundlage sowohl für die
Autorisierungs-Prüfungen (Vier-Augen-Prinzip) als auch für das
menschenlesbare Audit-Log auf jeder Rechnungsseite
(`src/services/auditLog.js`) und für die Verlauf-Seite, die auf das
finale PDF gestempelt wird. `job_id` hat bewusst **keinen** enforced
Foreign Key.

`vertretung_fuer` ist gesetzt, wenn die handelnde Person zum Zeitpunkt der Aktion aktiver
Ferienmodus-Stellvertreter der eigentlich zuständigen Person war — sonst `NULL`.

Die Rollen `iban_manuell_geprueft` (manuelle 4-Zeichen-Kontrolle ohne QR-Code, Ergebnis im
`kommentar`) und `auffaelligkeiten_bestaetigt` (Prüf-Popup bestätigt) sind neu.

`vorher_zustaendig`/`ziel_person_id` sind nur bei `rolle = 'admin_umzuweisung'` gesetzt (vorher zuständige Person — `NULL` bei Pool/Admin-Gruppe — und Zielperson).
Dieselbe Rolle protokolliert «Zurück in den Pool» bei abgelehnten Rechnungen; dort ist `ziel_person_id` `NULL` und der Kommentar beginnt mit «Abgelehnte Rechnung zurück in den Pool gelegt».

### `mail_log`
Persistente Warteschlange und Protokoll jeder Benachrichtigung, inkl.
Volltext — Basis für **Admin → Betrieb → Mail-Protokoll**, die automatische
Wiederholung (`mail-zustellung`) und die "erneut senden"-Funktion. Eine
Zeile je Empfänger. `status`: `eingereiht` (wartet auf Zustellung bzw.
Wiederholung), `geplant` (wartet auf den Digest), `versendet` (vom
SMTP-Server angenommen, `versendet_am`), `fehlgeschlagen` (endgültig).
`versuche`, `naechster_versuch_am` und `fehler_details` dokumentieren die
Wiederholungen; `sperre_token`/`sperre_bis` sind die befristete
Versandsperre gegen parallele Doppelzustellung, `eingereiht_am` der
Einreihungszeitpunkt. Die Aufbewahrungsfrist löscht nur `versendet` und
`fehlgeschlagen`. Details:
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#benachrichtigungen-e-mail).

### `chat_raeume`, `chat_log`, `person_kanal_wahl`, `person_kanal_takt`
Chat-Benachrichtigungen über den ChurchTools-Chat (Schema `src/db/chatSchema.js`, bewusst
ohne Foreign Keys), Regeln in
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#ct-chat-als-zweiter-kanal).

- `chat_raeume`: ein Raum je Person (`person_id`, `raum_id`). `status`:
  `nicht_eingeladen`, `eingeladen`, `aktiv`, `fehler`; dazu `eingeladen_am`, `aktiv_seit`,
  `letzter_fehler(_am)`, `letzter_check_am`.
- `chat_log`: Outbox und Protokoll je Chat-Nachricht (`person_id`, `typ`, `job_id`, `text`).
  `status`: `eingereiht`, `geplant` (wartet auf den Chat-Digest), `versendet`, `fehlgeschlagen`;
  `versuche`, `naechster_versuch_am`, `sperre_token`/`sperre_bis`, `fehler_details`. Die
  Rückfall-Mail steckt in `mail_betreff`/`mail_text`/`mail_empfaenger`; `rueckfall_mail_id`
  verweist auf die dabei eingereihte `mail_log`-Zeile (Schutz vor doppeltem Rückfall).
  `rueckfall_noetig` (0/1): 0, wenn dieselbe Benachrichtigung ohnehin als Mail ging (dann
  kein Rückfall). Nach `versendet` sind die `mail_*`-Felder leer; abgeschlossene Zeilen
  löscht die nächtliche Bereinigung nach `mail_log_aufbewahrung_tage`.
- `person_kanal_wahl`: Kanalwahl je Person, Bereich und Kanal (`mail`/`chat`, `aktiv` 0/1).
  Fehlt eine Zeile, gilt für Mail „an“ und für den Chat `chat_standard_bereiche`.
- `person_kanal_takt`: Taktung je Person und Kanal (`sofort`/`taeglich`/`woechentlich`),
  `uhrzeit`, `wochentag` (1-7), `digest_zuletzt_am`. Fehlende Werte erben vom Admin-Standard.

`personen` hat dafür drei Spalten: `ct_guid` (ChurchTools-GUID in Kleinbuchstaben, aus
`GET /api/persons/{id}`; die Matrix-ID wird daraus abgeleitet, nie gespeichert) sowie
`chat_ruhezeit_von` und `chat_ruhezeit_bis` (`HH:MM`, Zeitzone Europe/Zurich, leer = keine
Ruhezeit).

### `mail_anhaenge`
PDF-Anhänge einer Mail aus der Outbox: `mail_log_id`, `dateiname` (so heisst
der Anhang in der Mail), `pfad` und `sha256`. Die Datei wird bei jedem
Zustellversuch neu gelesen und gegen den Hash geprüft; fehlt sie oder weicht
sie ab, gilt das als Fehlversuch mit Wiederholung. `mail_log_id` ist
**absichtlich kein** Foreign Key (spätere Tabellen-Neuaufbauten von `mail_log`
würden den Verweis umschreiben). Die Aufbewahrungsfrist löscht die Zeilen
zusammen mit ihrer Mail. Reine Hilfstabelle ohne Audit-Trigger; Anhänge gibt
es nur bei sofort versendeten Mails, nicht im Digest.

### `spesen_beleg_kopien`
Kopie des gestempelten End-PDFs je Spesenposition (`job_id` als
Primärschlüssel, `pfad` unter `<JOBS_DIR>/mail-anhaenge/`, `sha256`,
`erstellt_am`) für den Anhang der Bestätigungsmail: Das Original wird nach der
Aufbewahrungsfrist gelöscht, die Abrechnung kann aber erst später erledigt
sein. Kopiert wird nur, was byte-genau dem Hash im Exportnachweis entspricht.
`job_id` ist **absichtlich kein** Foreign Key (spätere Tabellen-Neuaufbauten
von `jobs` würden den Verweis umschreiben). Der Job `pdf-bereinigung` löscht
Datei und Zeile, sobald über die Abrechnung entschieden ist und keine
`mail_anhaenge`-Zeile mehr darauf zeigt. Ohne Audit-Trigger; die Dateilöschung
selbst steht im Audit-Log (Dateiart `mail_anhang`). Der Offline-Restore passt
die Pfade beider Tabellen an den Zielspeicher an.

### `job_loeschungen`
Protokoll jeder endgültigen Löschung einer abgelehnten Rechnung.
`job_id` ist **absichtlich kein** Foreign Key: der Sinn dieser Tabelle ist
gerade, den Datensatz zu überleben, nachdem die zugehörige `jobs`-Zeile
(seit der Umstellung auf Soft-Delete eigentlich nur noch auf Status
`geloescht` gesetzt, nicht mehr physisch entfernt) nicht mehr aussagekräftig
ist. `dateiname` wird dupliziert, weil sie sonst nach der Löschung nicht
mehr rekonstruierbar wäre.

### `backup_wiederherstellungen`
Audit-Trail jeder Datenbank-Wiederherstellung (Dateiname des eingespielten
Archivs, auslösende Person, Zeitpunkt). Geschrieben vom Offline-Restore
(`npm run backup:restore`, siehe [offline-restore.md](offline-restore.md));
**Admin → Betrieb → Datenbank-Backup** zeigt den Verlauf nur an — eine Wiederherstellung
im laufenden Betrieb gibt es nicht mehr.
Eigene schlanke Tabelle statt Zweckentfremdung von `cron_log`, weil hier —
anders als bei den geplanten Jobs — festgehalten werden muss, *welche
Person* die Wiederherstellung ausgelöst hat.

`wiederhergestellt_von` ist **absichtlich kein** Foreign Key auf `personen`
— der Nachweis wird beim Offline-Restore in die wiederhergestellte Datenbank
mit deren historischem Personenbestand geschrieben. Dieser muss die auslösende
Person nicht enthalten. Der Server bleibt während des Restores gestoppt;
der aktive Datenstand wird über die Aktivierungsdatei umgeschaltet.

### `sync_log`, `cron_log`, `admin_config`, `sessions`
Betriebs-/Konfigurationstabellen: Lauf-Historie des nächtlichen
ChurchTools-Syncs (`sync_log`) bzw. der übrigen Hintergrund-Jobs
(`cron_log`; `sicherheitsalarme` protokolliert stattdessen im Audit-Log),
Key-Value-Store
für alle Admin-Einstellungen (Benachrichtigungen, Cron-Zeitpläne,
Branding, TSA-Konfiguration, …), und der Express-Session-Store.

## Zusätzliche Nachweis- und Betriebstabellen

Diese Tabellen entstehen durch die beim Datenbankstart ausgeführten Migrationen
und gehören zur vollständigen Datenbanksicherung.

| Tabelle | Zweck und wichtigste Bindung |
|---|---|
| `audit_ereignisse` | Zentrales Änderungs-/Sicherheitsprotokoll mit Objekt, Aktion, Akteur, Vorher-/Nachher-Werten und Begründung; UPDATE/DELETE gesperrt. |
| `audit_request_zuordnung` | Eine unveränderliche HTTP-Request-Zuordnung je Audit-Ereignis; historische Ereignisse erhalten keine nachträglich erfundene ID. |
| `audit_lauf_zuordnung` | Unveränderliche Lauf-ID und Lauftyp je Audit-Ereignis für Hintergrund-/Wartungsaktionen. |
| `audit_zugriff_drosselung` | Drosselungszustand zur begrenzten Protokollierung wiederholter Zugriffsverweigerungen. |
| `export_nachweise` | Unveränderliches Exportmanifest mit Export-ID, eindeutigem Jobbezug und SHA-256 der finalen Datei. |
| `archiv_quittungen` | Unveränderliche Quittung je Export-ID mit eindeutiger Archiv-Dokument-ID, Task-ID und Datei-Hash. |
| `bexio_versand` | Versandquittung für Bexio, von n8n nach dem Mailversand gemeldet: `id`, `job_id` (Einzelbeleg bzw. Splitgruppen-Elternjob), `export_id` → `export_nachweise.id` (desselben Vorgangs), `empfaenger` (Adressen, kommagetrennt), `message_id` (eindeutig), `smtp_antwort` (einzeilig), `gesendet_am` (UTC), `gemeldet_am`. Mehrere Zeilen je Vorgang möglich (erneuter Versand); UPDATE/DELETE gesperrt; mit Audit-Triggern. Siehe [n8n-schnittstelle.md](n8n-schnittstelle.md#versand-an-bexio-bestätigen). |
| `datei_quarantaene` | Dateiname, Hash, Grösse und Verschiebezeit; genau eine begründete Entscheidung von `quarantaene` zu `wiederhergestellt` oder `geloescht`, keine Zeilenlöschung. |
| `sicherheitsalarme` | Persistenter Versand-/Wiederholungsstand je Alarmtyp und Schlüssel; eine versendete Warnung klärt keine Löschabsicht. |
| `tsa_evidenz_objekte` | Per SHA-256 deduplizierte DER-Objekte für Zertifikate, Sperrlisten und Zeitstempel-Token; UPDATE/DELETE gesperrt. |
| `tsa_pruefnachweise` | Unveränderlicher Prüfnachweis je Job, Dokumentart (`einzel`/`gruppe`) und Dokument-Hash, einschliesslich Prüfzeitpunkt und Evidenzverweisen. |
| `audit_export_pakete` | Unveränderliches lokales Register hashverketteter Audit-Pakete mit Ereignisbereich, Lücken und Vorgängerhash. |
| `audit_export_zeitstempel` | Unveränderlicher RFC3161-Zeitstempel je Audit-Paket (`paket_nr` PK → `audit_export_pakete.id`, `token`, `gen_time`, `nachweis` JSON inkl. beim Stempeln geprüfter Kette, `erstellt_am`); UPDATE/DELETE gesperrt. Wie das Paketregister nicht in der zentralen Audit-Trigger-Liste. |
| `nutzung_seitenaufrufe`, `nutzung_anmeldungen`, `nutzung_geraete` | Nutzungsdaten je Person (Seitenaufrufe 90 Tage, Anmeldungen 365 Tage, Geräte 365 Tage nach `zuletzt_am`); bewusst ohne Audit-Trigger. Siehe [betrieb-und-nutzung.md](betrieb-und-nutzung.md). |
| `kommentare` | Unveränderliche Kommentare je Vorgang (`job_id`, `person_id`, `text` 1–2000 Zeichen, `erwaehnt` als JSON, `erstellt_am`); Trigger sperren UPDATE/DELETE; mit Audit-Triggern. Siehe [kommentare.md](kommentare.md). |
| `vorgang_hinzuziehungen` | Wer per @Name in einem Kommentar zu einem Vorgang hinzugezogen wurde und ihn dadurch lesen darf (`job_id`, `person_id`, `hinzugezogen_von`, `kommentar_id`, `erstellt_am`; eindeutig je Vorgang und Person); Trigger sperren UPDATE/DELETE; mit Audit-Triggern. Siehe [kommentare.md](kommentare.md). |
| `waehrungen` | Fremdwährungen mit festem Kurs (`code`, `kurs` = CHF je 1 Einheit, `aktiv`, `geaendert_am`, `geaendert_von`); CHF steht nicht darin; mit Audit-Trigger. `jobs.waehrung` und `jobs.kurs_zu_chf` (NULL = CHF) halten Währung und eingefrorenen Kurs je Beleg. Siehe [waehrungen.md](waehrungen.md). |
| `kommentar_gelesen` | Je Person und Vorgang der letzte Lesezeitpunkt (Primärschlüssel `job_id`, `person_id`), Basis für das Badge „neu“; bewusst ohne Audit-Trigger. |
| `betrieb_fehler` | Erfasste Fehler mit eindeutiger Anfrage-ID (`request_id`), Stacktrace nur serverseitig; 365 Tage. |
| `betrieb_fehlermeldungen` | Von Personen gemeldete Probleme (Status `offen`/`in_arbeit`/`erledigt`, Notiz); 365 Tage; mit Audit-Triggern. |
| `banner`, `banner_ausgeblendet` | Banner (Art `info`/`wartung`/`warnung`, Zeitraum `von`–`bis`, `aktiv`; mit Audit-Triggern) und die je Person weggeklickten Info-Banner. |

Die `jobs`-Spalten `final_datei_hash` und `gruppe_final_datei_hash` binden
finale Dokumente auch ohne TSA. `zeitstempel_erforderlich` hält die gespeicherte Exportpflicht fest, bei
Splitgruppen auf dem Elternjob; sie darf nach ihrer Aktivierung nicht
aufgehoben werden.

Details: [Archivübergabe](n8n-paperless-archivierung.md),
[Request-/Laufzuordnung](audit-paket-request-korrelation.md),
[Quarantäne, Alarme und TSA-Evidenz](audit-paket-haertung-2026-09-29.md),
[Audit-Export](audit-externe-nachweise.md).
Lokale Unveränderlichkeits-Trigger schützen nicht gegen direkte Eingriffe eines
Datenbankadministrators; sie ersetzen kein extern kontrolliertes Archiv.
