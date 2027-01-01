# Changelog

Alle nennenswerten Änderungen am Freigabeportal. Versionierung nach
[Semantic Versioning](https://semver.org/lang/de/).

## [1.4.24] – 2027-01-01

Release Notes: [docs/releases/v1.4.24.md](docs/releases/v1.4.24.md). Keine Migration, keine neuen Umgebungsvariablen.

- Behoben: Wer «Laufende Vorgänge und Export-Übersicht einsehen» darf (z. B. Manager), kann auf den Detailseiten beider Bereiche jetzt auch das PDF öffnen, ohne selbst am Vorgang beteiligt zu sein.

## [1.4.23] – 2026-12-23

Release Notes: [docs/releases/v1.4.23.md](docs/releases/v1.4.23.md). Keine Migration, keine neuen Umgebungsvariablen.

- Politur nach dem Design-Durchgang: Rand-Schatten breiter Tabellen werden sichtbar, die Auswahlkarten bei Konflikten blenden ihren Hintergrund aus, ein deaktivierter Schalter zeigt keinen Zeiger mehr, das Filter-Skript wird je Seite nur einmal geladen.

## [1.4.22] – 2026-12-23

Release Notes: [docs/releases/v1.4.22.md](docs/releases/v1.4.22.md). Keine Migration, keine neuen Umgebungsvariablen.

- Darstellung: Akzentfarbe im Dunkelmodus aufgehellt (`--akzent`), leere Checkboxen und Schalter sichtbar, einheitliches Datumsformat und einheitliche Statusbezeichnungen, Schriftskala, Layoutkorrekturen.
- Admin: Module, Rechte, Wartungsmodus, Währungen, Erscheinungsbild, Konto bearbeiten, Ferienmodus und Admin-Benachrichtigungen als gruppierte Einstellungslisten; Admin-Übersicht als Inhaltsverzeichnis, nicht mehr in der Navigation.
- Listen: Filter am Handy einklappbar («Filter · N aktiv»), Konten-Filter mit Zählern, einheitliche Zeilenaktionen, Knopf-Hierarchie, «Konto deaktivieren» auf der Bearbeiten-Seite.
- Spesen: Positionen als nummerierte Kästen mit laufendem Total.
- «Meine Benachrichtigungen»: eine Auswahl je Kanal («Wie oft · Mail», «Wie oft · Chat») statt der alten Radio-Auswahl bei aktivem Chat; speichern vor dem Zustellen.

## [1.4.21] – 2026-12-22

Release Notes: [docs/releases/v1.4.21.md](docs/releases/v1.4.21.md). Eine Migration beim Start (neue Tabellen `vorgang_hinzuziehungen`, `waehrungen`, `chat_raeume`, `chat_log`, `person_kanal_wahl`, `person_kanal_takt`, neue Spalten, Standard-Text der Audit-Prüfnummer-Mail), kein manueller Schritt. Optional drei neue Umgebungsvariablen `MATRIX_*` für den CT-Chat.

- Neu: Kommentare über Bereichsgrenzen. `@`-Autocomplete im Kommentarfeld; wer erwähnt wird und den Vorgang nicht sehen durfte, wird hinzugezogen und sieht genau diesen Vorgang schreibgeschützt (`/vorgang/:id`: Details, PDF, Verlauf, Kommentare) und kann antworten. Die Hinzuziehung ist unveränderlich und im Audit-Log.
- Neu: Option «Links in Mails» (Admin → Einstellungen → Benachrichtigungen → Allgemein, Standard **aus**). Aus: Mails enthalten keine Portal-Adressen, sondern Verweise wie «Menü «Belege» → «Beleg öffnen», Nummer 123». Ein: Links wie bisher. Gilt für alle Mails.
- Neu: Seite «Beleg öffnen» (Menü «Belege», `/beleg-oeffnen`): Belegnummer eingeben und auf die passende Seite wechseln; ohne Zugriff dieselbe Meldung wie bei unbekannter Nummer.
- Neu: Fremdwährungen. Rechnungen können in EUR (oder einer anderen vom Admin angelegten Währung) kontiert werden; die Rechnung bleibt in Originalwährung. Admin → Einstellungen → Währungen pflegt feste Kurse (CHF je 1 Einheit); der Kurs wird bei der Kontierung auf dem Beleg eingefroren. Auswertung und Betragsprüfungen rechnen damit in CHF um, die Dublettenprüfung vergleicht je Währung, eine Währung gegen den QR-Code löst ein Prüf-Popup aus. n8n-Export mit neuen Feldern `waehrung` und `kurs_zu_chf`. Migration beim Start (Tabelle `waehrungen`, Spalten `jobs.waehrung`, `jobs.kurs_zu_chf`). Siehe [docs/waehrungen.md](docs/waehrungen.md).
- Neu: CT-Chat als zusätzlicher Benachrichtigungskanal (ChurchTools-Chat über das Matrix-Protokoll, ein Bot-Konto, kein n8n). Standardmässig aus: Admin → Einstellungen → Benachrichtigungen → «CT-Chat» (`chat_aktiv`). Die Chat-ID einer Person folgt aus der CT-GUID, die der Personen-Sync mitführt; jede Person aktiviert den Chat selbst («Meine Benachrichtigungen», Einladung annehmen), bis dahin gilt Mail. Je Bereich Mail, Chat oder beides, Takt je Kanal (sofort, täglich, wöchentlich), eigene Digest-Zeit und Ruhezeit nur für den Chat (nur Sicherheitsalarm und IBAN-Änderung durchbrechen sie). Im Chat stehen nur Belegart, Vorgangsnummer und ein Verweis, nie Beträge, IBAN, Kreditoren, Dateinamen oder Namen. Links im Chat sind getrennt von den Mail-Links schaltbar (`chat_links_aktiv`, Standard aus). Scheitert der Chat endgültig, geht die Benachrichtigung einmal per Mail raus (kein Doppelversand, wenn die Person ohnehin Mail gewählt hat). Admin-Alarme bleiben nur per Mail. Chat-Texte je Ereignis im Admin-Bereich mit Vorschau. Migration beim Start, Einrichtung (Bot-Konto, `MATRIX_HOMESERVER_URL`, `MATRIX_SERVER_NAME`, `MATRIX_BOT_ACCESS_TOKEN`) in [docs/betrieb-und-nutzung.md](docs/betrieb-und-nutzung.md#ct-chat-einrichten).
- Behoben: Rote Hinweistexte (automatisch erkannte Werte, KI-Felder und -Hinweise) waren im Hellmodus fast schwarz und sind nun rot; Dunkelmodus unverändert.
- Geändert: Standardtext der Audit-Prüfnummer-Mail ohne zweiten Link; ein unverändert gespeicherter alter Standard wird beim Start ersetzt.

## [1.4.20] – 2026-12-21

Release Notes: [docs/releases/v1.4.20.md](docs/releases/v1.4.20.md). Keine Migration.

- Geändert: Admin → Personen ist übersichtlich. Die Liste zeigt je Person Rolle, farbige Chips für die heutige Verantwortung (Freigeber 1/2, Stellvertretung, Kreditkarte, Ferienvertretung), Anzahl Rechte und «Rechte bearbeiten»; Filter und Suche. Die Rechte stehen auf einer eigenen Detailseite `/admin/personen/:id` nach Bereichen gruppiert.

## [1.4.19] – 2026-12-21

Release Notes: [docs/releases/v1.4.19.md](docs/releases/v1.4.19.md). Keine Migration.

- Behoben: Verwaiste Datenspeicher-Sperre nach hartem Abbruch blockierte jeden Neustart; der Server übernimmt sie nun automatisch (Heartbeat + PID-Prüfung). Restore-Sperren bleiben bewusst manuell.

## [1.4.18] – 2026-12-05

Konten-Import und Behebung der Befunde aus dem Prüfbericht vom 5. Dezember
([docs/pruefbericht-2026-12-05.md](docs/pruefbericht-2026-12-05.md)). Release Notes:
[docs/releases/v1.4.18.md](docs/releases/v1.4.18.md). Keine Migration, keine neuen Umgebungsvariablen.

- Neu: Konten lassen sich unter Admin → Konten → Import aus einer CSV- oder Excel-Datei (`.xlsx`) anlegen. Mit
  Spaltenerkennung, Namensabgleich mit den Personen, Zuordnungs-Assistent, Vorschau und CSV-Vorlage. Es werden nur neue
  Konten angelegt, bestehende bleiben unverändert.
- Behoben: Export-Detailseite zeigt bei archivierten Belegen keinen toten PDF-Link mehr, sondern «Im Archiv».
- Geändert: Link-Knöpfe (z. B. «Zurücksetzen» in Export-Übersicht und Audit-Log) in der Markenfarbe statt Bootstrap-Blau,
  auch im Dunkelmodus.
- Behoben: Ein gemeldeter Interessenskonflikt gilt für alle Stufen eines Belegs, auch als Ferienvertretung, als
  Superadmin und als Umhänge-Ziel. Wäre die befangene Person für die Freigabe 2 zuständig, geht der Vorgang an die
  Admin-Gruppe.
- Behoben: Bei Teilbelegen einer Splitrechnung sind Lieferant und Typ fest. Vor dem Gruppenexport wird geprüft, ob die
  Teile noch zur Gesamtrechnung passen; bei Abweichung wird nichts exportiert, die Gruppe liegt unter Altfälle.
- Behoben: Aufsplitten verlangt Rechnungsnummer und Zahlungsziel (der Assistent meldet es schon in Schritt 1), die
  Doppelprüfung der Rechnungsnummer greift auch dort.
- Behoben: Vorschaubilder zählen nicht mehr gegen die Anfragegrenze der Seiten; eine volle Aufgabenliste sperrt
  niemanden mehr aus.
- Behoben: «Laufende Vorgänge → Probleme» erkennt Vorgänge, die niemand bearbeiten darf. Niemand kann sich selbst als
  Rapport-Empfänger wählen. Auf ein deaktiviertes Konto lässt sich nicht mehr kontieren.
- Behoben: Kleine Knöpfe und Menüpunkte sind auf Touch-Geräten wieder mindestens 44 px hoch (seit 1.2.3 waren es 36
  bzw. 40 px); die Häkchen der Gruppenrechte haben dort eine Klickfläche von 44 px.
- Geändert: Obergrenzen (25 Teile beim Aufsplitten, 100 Positionen im Kreditkarten-Abgleich), Grenzen für Datum und
  Betrag, eindeutige Lieferantennamen und Kontonummern, Rückfrage vor grossen Änderungen an Gruppenrechten und Modulen.
- Geändert: Spesen: Hinweis für Freigeber 2, wenn der Kontoinhaber vom Namen der einreichenden Person abweicht.
  Abgelehnte Positionen lassen sich unter «Meine Spesen» mit übernommenen Angaben neu einreichen. Mail-Betreffe nennen
  «Spesen-Position» (Variable `%belegArt%`).
- Geändert: n8n-Schnittstelle: zu lange Dateinamen und Absender werden gekürzt statt abgewiesen; `eingang_am` ausserhalb
  von «ein Tag voraus bis fünf Jahre zurück» und Listen statt Einzelwerten ergeben `400`; Fehlerantworten sind immer
  JSON.
- Geändert: Bedienung: ruhigere Knöpfe («← Zurück», «Beanspruchen», «Senden»), Seitenleiste klappt mit Beschriftung
  auf, Überschrift «Kontierung #Nr.» statt Dateiname, Fehlerseiten mit Ursache und Knopf «Zu meinen Aufgaben», Fokus
  auf der Fehlerliste, Beschriftungen für Screenreader, besserer Kontrast von «Ablehnen» im Dunkelmodus.
- Geändert: Alle Seiten senden `Cache-Control: no-store`.

## [1.4.17] – 2026-12-04

Teilbelege nicht erneut aufsplitten. Release Notes: [docs/releases/v1.4.17.md](docs/releases/v1.4.17.md). Keine Migration,
keine neuen Umgebungsvariablen.

- Behoben: Ein Teil einer aufgesplitteten Rechnung liess sich noch einmal aufsplitten. Die Gruppe wartete danach für
  immer auf diesen Teil und kam nie bei n8n an; der Betrag des Teils wurde zudem mit dem Rechnungstotal überschrieben.
  «Rechnung aufsplitten» fehlt jetzt bei Teilbelegen, der Server lehnt es mit 409 ab.

## [1.4.16] – 2026-12-04

Splitrechnungen in der Export-Übersicht. Release Notes: [docs/releases/v1.4.16.md](docs/releases/v1.4.16.md). Keine Migration,
keine neuen Umgebungsvariablen.

- Behoben: Eine Splitrechnung, deren gemeinsames Gruppen-PDF noch nicht erzeugt war, erschien nirgends. Die
  Export-Übersicht hat dafür die Stufe «Splitgruppe nicht fertig» mit Grund (Teile offen, Teil abgelehnt, Altfall,
  Zeitstempeldienst fehlt, Erzeugung fehlgeschlagen).
- Geändert: Die Statusprüfung «Archivübergabe» zählt fertige Splitgruppen ohne Gruppen-PDF mit.
- Geändert: Der Job `split-gruppen-nachholen` schreibt die Fehlermeldung je Gruppe ins Protokoll (Admin → Geplante
  Jobs), nicht mehr nur ins Server-Log.
- Geändert: Die Export-Übersicht hat den gleichen Aufbau wie die anderen Listen: eine Filterzeile (Suche + Stufe),
  Umschalter Tabelle/Kacheln, Lieferant mit Belegnummer statt Dateiname, «hängt»/«überfällig» als Badge. Detailseite:
  Verlauf mit lesbaren Zeitpunkten.

## [1.4.15] – 2026-12-04

Export-Übersicht und bessere Suche. Release Notes: [docs/releases/v1.4.15.md](docs/releases/v1.4.15.md). Keine Migration,
keine neuen Umgebungsvariablen.

- Neu: Admin → Vorgänge → Export-Übersicht (`/admin/export`, Recht `vorgaenge_einsehen`): offene Übergaben an n8n
  (Abholung, Archivquittung, Bexio-Quittung) mit Grund und Alter, Belegsuche über alle Status, Detailseite mit Exportweg.
- Geändert: Die Suche im Audit-Log findet auch Lieferant, Rechnungsnummer und Belegnummer; die Belegnummer verlinkt
  auf die Detailseite. «Öffnen» bei der Statusprüfung «Archivübergabe» führt zur Export-Übersicht.

## [1.4.14] – 2026-11-27

Nur Doku und Versionsnummer. Release Notes: [docs/releases/v1.4.14.md](docs/releases/v1.4.14.md). Keine Migration,
keine neuen Umgebungsvariablen.

- Behoben: Die Fusszeile zeigte nach 1.4.13 einen Commit-Zusatz, weil der Tag nicht auf dem letzten Commit lag.
- Geändert: Doku und Kommentare auf Stand 1.4.13 nachgezogen; empfohlenes Build-Kommando ist `npm ci`.

## [1.4.13] – 2026-11-27

Fünf Rückmeldungen aus dem Test. Release Notes: [docs/releases/v1.4.13.md](docs/releases/v1.4.13.md). Keine Migration,
keine neuen Umgebungsvariablen, keine Änderung an n8n-Schnittstellen.

- Behoben: Vertritt Freigeber 2 im Ferienmodus Freigeber 1 und erteilt Freigabe 1, blieb Freigabe 2 bei ihm hängen
  (Vier-Augen-Sperre). Sie geht jetzt sofort an die Stellvertretung 2, ist diese ausgeschlossen an die Admin-Gruppe.
  Die Umleitung gilt nur für diese Runde (nach Ablehnung und Überarbeitung wird neu entschieden); Admin-Mail,
  Kennzeichen «Vier-Augen-Umleitung» und ein Hinweis in Freigabe 2 nennen den richtigen Grund.
- Neu: Admin → Abgelehnte Rechnungen hat je Rechnung «Zurück in den Pool» (Begründung Pflicht, Verlauf + Audit, Mail an
  die bisher zuständige Person). Nicht für Spesen und Kreditkartenabrechnungen.
- Verbessert: In Freigabe 2 steht die Bestätigung einer Zahlungs-Abweichung (IBAN, Betrag, QR) jetzt in einem
  farbig umrandeten Kasten direkt bei den Hinweisen, mit grösserer Checkbox.
- Verbessert: Aufsplitten als Assistent neben dem Beleg. Drei Schritte («Rechnung», «Teile», «Prüfen») ersetzen auf der
  Kontierungsseite das Formular, der Beleg bleibt sichtbar, der offene Restbetrag läuft mit. Popup und eigene Seite
  entfallen; `GET /kontierung/:id/aufsplitten` leitet auf `?aufsplitten=1` weiter.
- Neu: Feld «Versandkosten» beim Aufsplitten. Teilbeträge werden ohne Versand erfasst, jeder Teil bekommt den gleichen
  Anteil (auf Rappen abgerundet, Rest an den letzten Teil), die Position erhält «(inkl. Versand x.xx)».
- Geändert: `docs/testdrehbuch/` liegt nur noch lokal und ist nicht mehr Teil des Repositorys.

## [1.4.12] – 2026-11-26

Spesen-Bestätigung an die einreichende Person. Release Notes: [docs/releases/v1.4.12.md](docs/releases/v1.4.12.md).
**Datenbank-Migration** (automatisch beim Start, vorher Backup ziehen), keine neuen Umgebungsvariablen. **Vor dem Update
prüfen:** n8n muss `…/bexio-versand-bestaetigen` vor oder mit dem Update aufrufen (Schnittstelle unverändert); ohne die
Meldung abgeschlossene Vorgänge bekommen keine Bestätigung, auch nicht bei Nachmeldung nach der PDF-Bereinigung.

- Neu: Ist eine Spesenabrechnung vollständig erledigt (jede Position an Bexio versandt, abgelehnt oder gelöscht) und
  mindestens eine freigegeben, bekommt die einreichende Person eine Mail mit den gestempelten Belegen als Anhang.
  Schalter und Vorlage unter Admin → Benachrichtigungen (Standard: an). Schon erledigte Abrechnungen bekommen nichts.
- Neu: Mails können PDF-Anhänge tragen; Zustellung mit Hashprüfung und Wiederholung. Das Mail-Protokoll markiert eine
  Bestätigung ohne oder mit unvollständigen Belegen. Ist ein Beleg schon gelöscht und nicht kopiert, geht keine Mail raus.
- Geändert: `pdf-bereinigung` holt vor dem Löschen übersehene Bestätigungen nach und räumt Beleg-Kopien auf.
- Behoben: Spesen lassen sich nicht mehr über die Sync-Übersicht in den Pool zurücksetzen (dort wären sie unsichtbar);
  hängende Positionen werden unter «Laufende Vorgänge» umgehängt.
- Anhänge einer Bestätigung zusammen höchstens 10 MB. Ist der Belegspeicher nicht verfügbar, bleibt die Abrechnung offen.

## [1.4.11] – 2026-11-20

Listen ohne Dateiname. Release Notes: [docs/releases/v1.4.11.md](docs/releases/v1.4.11.md). Keine Migration, keine
neuen Umgebungsvariablen, keine Änderung an n8n-Schnittstellen.

- Pool, eigene Aufgaben und Admin «Vorgänge» (Tabelle und Kacheln) zeigen den Beleg nur noch als Nummer (`#15`), ohne
  PDF-Dateiname. Lieferant, Rechnungsnummer und Betrag stehen in eigenen Spalten. Der Dateiname bleibt im Seitentitel,
  auf der Vorgangs-Detailseite, im Auswahlfeld «Zuweisen» und in Listen ohne Lieferant (Abgeschlossen, Abgelehnt,
  Altfälle, Sync).

## [1.4.10] – 2026-11-19

Unvollständige Kontierung zeigt jetzt einen Hinweis statt nur hochzuscrollen. Release Notes:
[docs/releases/v1.4.10.md](docs/releases/v1.4.10.md). Keine Migration, keine neuen Umgebungsvariablen, keine Änderung an
n8n-Schnittstellen.

- Behoben: Fehlten Pflichtfelder (v. a. Konto oder Lieferant, Auswahllisten mit Suchfeld), hielt der Browser das
  Formular ohne sichtbare Warnung an; die Seite scrollte nur hoch. Jetzt prüft `public/js/kontierung-pflicht.js` vor
  dem Absenden und zeigt fehlende Pflichtfelder und offene KI-Haken im Banner unter «Quelle», mit Links zu den
  Feldern. Gilt für Kontieren und Aufsplitten; Ablehnen und Rapport prüfen keine KI-Haken.

## [1.4.9] – 2026-11-19

Ruhigere Hinweise für offene KI-Bestätigungen. Release Notes: [docs/releases/v1.4.9.md](docs/releases/v1.4.9.md). Keine
Migration, keine neuen Umgebungsvariablen, keine Änderung an n8n-Schnittstellen.

- Kontierung und Aufsplitten: Nicht bestätigte KI-Werte erscheinen nach dem Absenden als gelbes Banner unter «Quelle»,
  oberhalb der geteilten Ansicht, ohne Fettschrift (`views/_ki_banner.ejs`), statt in der roten Liste «Bitte
  korrigieren». Speichern bleibt blockiert. Unter dem Feld steht die Meldung nur noch einmal.

## [1.4.8] – 2026-11-19

Wartungs-Release zu 1.4.7. Release Notes: [docs/releases/v1.4.8.md](docs/releases/v1.4.8.md). Keine Migration, keine
neuen Umgebungsvariablen, keine Änderung an n8n-Schnittstellen.

- Behoben: Der Bestätigungs-Haken für KI-Werte (Kontierung, Aufsplitten) war unsichtbar – das Symbol fehlte im
  Symbol-Sprite. Jetzt `check-lg`; ein neuer Test prüft jedes in Views eingebundene Symbol gegen den Sprite.
- Kacheln: Zeile «Absender» entfällt, identisch zur Tabelle (Absender nur klein und grau, wenn kein Lieferant bekannt).

## [1.4.7] – 2026-11-19

Schlankere Aufgabentabellen, und KI-Werte aus dem Upload müssen in Kontierung und Aufsplitten ausdrücklich bestätigt
werden; QR-Daten gelten als verlässlich. Release Notes: [docs/releases/v1.4.7.md](docs/releases/v1.4.7.md). Keine
Migration, keine neuen Umgebungsvariablen, keine Änderung an n8n-Schnittstellen.

- Pool und eigene Aufgaben (Tabelle): Spalte «Absender» entfällt. Ohne bekannten Lieferanten steht der Absender klein
  und grau in der Lieferanten-Zelle.
- Kontierung: Rechnungsnummer, Zahlungsziel und Betrag aus dem n8n-Upload sind rot umrandet und haben einen grünen
  Haken am Feldrand. Unverändert ohne Haken lehnt der Server das Speichern ab; ein selbst geänderter Wert gilt als
  bestätigt (`src/services/kiBestaetigung.js`, `views/_ki_bestaetigen.ejs`, `public/js/kontierung-ki.js`).
- Aufsplitten: bei KI-Werten Rechnungsnummer und Zahlungsziel zur Bestätigung im Formular (gehen an alle Teile),
  dazu der Gesamtbetrag.
- Listen: QR-Betrag und Lieferant zur QR-IBAN nicht mehr rot; rot bleiben nur KI-Werte.

## [1.4.6] – 2026-11-19

Pool, Aufgaben und Admin-Vorgänge zeigen Lieferant, Rechnungsnummer und Betrag schon vor der Kontierung; automatisch
erkannte Werte sind rot markiert. Release Notes: [docs/releases/v1.4.6.md](docs/releases/v1.4.6.md). Eine neue
Spalte (`jobs.betrag_vorschlag`, wird beim Start automatisch angelegt), keine neuen Umgebungsvariablen; bestehende
n8n-Workflows laufen unverändert.

- Listen: neue Spalte «Rechnungsnr.»; Lieferant ohne Zuweisungsregel aus der QR-IBAN; Betrag aus QR-Code, sonst aus
  dem Upload. Ungeprüfte Werte rot und gepunktet unterstrichen (`src/services/vorabAngaben.js`, `views/_vorab_wert.ejs`).
- `POST /api/n8n/jobs`: neues optionales Feld `betrag` (nur Vorschlag, `jobs.betrag_vorschlag`); ungültig → still
  verworfen. Die Kontierung füllt den Betrag in der Reihenfolge QR-Code → Upload vor.

## [1.4.5] – 2026-11-19

Der Rechnungseingang nimmt optional Rechnungsnummer und Zahlungsziel entgegen (z. B. von einem KI-Modell gelesen).
Release Notes: [docs/releases/v1.4.5.md](docs/releases/v1.4.5.md). Keine Migration, keine neuen Umgebungsvariablen;
bestehende n8n-Workflows laufen unverändert.

- `POST /api/n8n/jobs`: neue optionale Felder `rechnungsnummer` (höchstens 100 Zeichen, eine Zeile) und
  `zahlungsziel` (`JJJJ-MM-TT`, existierendes Datum). Sie füllen das Kontierungsformular vor. Ungültige Werte werden
  still verworfen, nie `400` (`src/services/eingangVorbefuellung.js`).

## [1.4.4] – 2026-11-19

QR-Rechnungen werden wieder erkannt, wenn n8n das Mailprotokoll als letzte Seite anhängt. Release Notes:
[docs/releases/v1.4.4.md](docs/releases/v1.4.4.md). Keine Migration, keine neuen Umgebungsvariablen.

- QR-Erkennung beim Rechnungseingang: Gesucht wurde nur auf der ersten und letzten Seite. Steht dort das angehängte
  Mailprotokoll, blieb der Zahlteil auf der vorletzten Seite unerkannt. Jetzt: erste Seite, letzte Seite, dann von
  hinten nach vorne, höchstens 8 Seiten. Ein QR-Code ohne gültige Zahlteil-Daten beendet die Suche nicht mehr.
- Menü: Ist das Spesenmodul deaktiviert, entfällt auch «Meine Spesen» und damit die leere Gruppe «Spesen».

## [1.4.3] – 2026-11-17

Warnmails bei der Kontierung blockieren die Anfrage nicht mehr, und die Meldung nach dem Speichern stimmt wieder.
Release Notes: [docs/releases/v1.4.3.md](docs/releases/v1.4.3.md). Keine Migration, keine neuen Umgebungsvariablen.

- Warnmails «Auffälligkeiten» (IBAN-Abgleich, Betragsprüfung), «Duplikat» und «Rechnungsnummer»: Die Mails werden
  zuerst eingereiht, der SMTP-Versand läuft im Hintergrund (gemeinsame Funktion `sendeNotificationsImHintergrund`).
  Scheitert der Versand, wiederholt ihn der Job `mail-zustellung`. Betrifft Kontierung, Aufsplitten und QR-IBAN-Abgleich.
- Hinweis nach dem Speichern: «Weitergegeben. Weil du befangen bist …» erschien bei jedem Speichern, weil die
  Radio-Frage «Befangen?» auch mit «nein» einen Wert sendet. Jetzt gilt nur «ja» als Konflikt.

## [1.4.2] – 2026-11-17

Das Anlegen und Löschen einer IBAN wartet nicht mehr auf den Mailversand. Release Notes:
[docs/releases/v1.4.2.md](docs/releases/v1.4.2.md). Keine Migration, keine neuen Umgebungsvariablen.

- Meldung «IBAN geändert»: Die Mails werden zuerst in der Ausgangsablage eingereiht; der SMTP-Versand läuft danach
  im Hintergrund. Bisher wartete die Anfrage nacheinander auf jede Zustellung, bei langsamem oder hängendem
  Mailserver dauerte das Anlegen einer IBAN (oder eines Lieferanten mit IBAN) entsprechend lange. Scheitert der
  Versand, bleibt die Mail «eingereiht» und der Job `mail-zustellung` wiederholt sie.

## [1.4.1] – 2026-11-16

Korrektur und einfachere Verwaltung von Personenrechten und Kreditoren. Release Notes:
[docs/releases/v1.4.1.md](docs/releases/v1.4.1.md). Keine Migration, keine neuen Umgebungsvariablen.

- TSA-Adresse: `http://` ist wieder erlaubt, wenn keine Zugangsdaten hinterlegt sind (z. B. die offizielle
  DigiCert-Adresse `http://timestamp.digicert.com`). Die Prüfung aus 1.3.0 (S6) verlangte pauschal `https://`
  und machte damit die bestehende Regel «http nur ohne Zugangsdaten» unwirksam. Der Schutz vor internen,
  privaten und lokalen Zielen bleibt unverändert; mit Benutzername oder Passwort bleibt `https://` Pflicht.
- Personen: Die Liste «Herkunft der Rechte» entfällt. Liefert eine Gruppe ein Recht, ist dessen Checkbox
  angehakt und grau, daneben «über Gruppe X»; ein zusätzlich direkt vergebenes Recht bleibt beim Speichern
  erhalten («(auch direkt)»). Feste Rechte wie «Gruppenrechte verwalten» stehen als Textzeile darunter.
- Kreditoren: Die Liste zeigt nur noch die Kreditoren mit Anzahl IBANs und Regeln und dem Knopf «Öffnen». IBANs
  und Zuweisungsregeln pflegt man auf der Kreditor-Seite (drei Karten: Lieferant & Bezahlung, IBANs,
  Zuweisungsregeln); Hinzufügen und Löschen führen dorthin zurück, Fehler erscheinen dort. «Neuer Kreditor» hat
  ein optionales Feld «Absender», das gleich die erste Zuweisungsregel anlegt (alles oder nichts). Die
  Kreditor-ID aus den Formularen prüft der Server jetzt ausdrücklich (unbekannt → 400 statt Serverfehler,
  deaktiviert → abgewiesen). Der Link in der Mail «IBAN geändert» führt auf die Seite des Lieferanten.

## [1.4.0] – 2026-11-16

Versandquittung für Bexio und Durchlauf-Test. Release Notes: [docs/releases/v1.4.0.md](docs/releases/v1.4.0.md).
Automatische Datenbank-Migration (neue Tabelle `bexio_versand`), keine neuen Umgebungsvariablen für das Portal.

- Durchlauf-Test (`npm run durchlauf`, [docs/durchlauf-test.md](docs/durchlauf-test.md)): automatischer
  End-to-End-Durchlauf gegen eine Testinstanz mit Playwright. Person A und B melden sich einmal an
  (`npm run durchlauf:anmelden -- a|b`, Sitzung 8 h); nach der von Hand geschickten Testmail kontiert das Werkzeug
  als A, gibt als B frei und wartet auf die Abholung durch n8n (optional Archivquittung über den nur lesenden
  Abruf `archivierung-ausstehend`). Stufe «An Bexio gemeldet»: liest die Versandquittung auf der Belegseite
  `/zeitstempel-pruefen?jobId=` (als B, sonst A); `DURCHLAUF_ENDE=bexio_gemeldet` wartet darauf, sonst nur zur Info.
  Bericht je Beleg und Schritt, Fehlerbilder, Handprüf-Liste für Paperless/Bexio (mit Message-ID, falls gemeldet).
  Konfiguration in `.env.durchlauf` (Vorlage `.env.durchlauf.example`), ohne Standard-Zieladresse. Keine Änderung am Portal.
- Versandquittung für Bexio: n8n meldet nach dem Mailversand an das Bexio-Eingangspostfach die Antwort des
  Mailservers an `POST /api/n8n/jobs/:id/bexio-versand-bestaetigen` (Export-ID, Empfänger, Message-ID,
  SMTP-Antwort, Versandzeitpunkt). Nur 2xx ohne abgelehnten Bexio-Empfänger wird quittiert (sonst 422);
  gleiche Message-ID ist idempotent. Nachzügler über `GET /api/n8n/jobs/bexio-versand-ausstehend`. Die
  Belegseite («Jetzt prüfen») zeigt «An Bexio gesendet: …» bzw. «noch nicht gemeldet». Die SMTP-Antwort belegt
  nur die Annahme durch den eigenen Mailserver, nicht die Zustellung bei Bexio. Automatische Migration: neue
  append-only Tabelle `bexio_versand` (mit Audit). n8n: neuer HTTP-Request-Knoten nach «Send Email»
  ([Anleitung](docs/n8n-schnittstelle.md#versand-an-bexio-bestätigen)).

## [1.3.0] – 2026-11-16

Sicherheits- und Stabilitäts-Release nach der Prüfung vom 15.11.2026 (Befunde S1–S9, U1–U5, B1–B5).
Release Notes: [docs/releases/v1.3.0.md](docs/releases/v1.3.0.md). Neue optionale Umgebungsvariablen,
automatische Datenbank-Migration, neue 503-Antworten für n8n.

- PDF-Verarbeitung in Worker-Threads (B2): n8n-Eingang, Kreditkartenbelege, Spesen, Beleg anhängen,
  Stempel bei Freigabe 2 und Rapport, Splitgruppen-Dokument. Bei Überlastung 503 mit `Retry-After: 60`
  (Personen: Formular mit Hinweis, nichts gespeichert; n8n: `pdf_verarbeitung_ausgelastet`). Neuer Dienst
  `pdf_verarbeitung` auf Statusseite und `/healthz`. Neue Variablen `PDF_WORKER`, `PDF_WORKER_ANZAHL`,
  `PDF_WORKER_SPEICHER_MB`, `PDF_WORKER_ZEITLIMIT_FAKTOR`. Hauptprozess lädt mupdf nicht mehr (~25 MB weniger).
- Gleichzeitigkeit: identische PDFs ergeben einen Vorgang, zwei Kontierungen mit Beleg ergeben einmal 409,
  eine Splitgruppe wird genau einmal exportiert. Beleg wird vor dem Speichern angehängt (bisher 500 bei
  gespeicherter Kontierung ohne Beleg).
- ChurchTools-Gruppen (S1, B1, B5): nur aktive Mitglieder, vollständige Liste (bisher 10), ID aus
  `domainIdentifier`, Abbruch statt halber Liste. Doku zum sofortigen Rollenentzug (S9).
- Bildbelege höchstens 40 Megapixel (S2); PNG muss vollständig sein (abgeschnittenes PNG liess pdf-lib endlos
  hängen). Uploads höchstens 60 MB je Anfrage, Zuständigkeit vor dem Upload (S3). Grenzen auf der Spesen-Seite (U5).
- IBAN-Änderungen lösen sofort die Mail `iban-aenderung` aus; Warnung in Freigabe 2 bei IBAN jünger als
  14 Tage (S4). Migration: `kreditor_ibans.erstellt_von`, Mailtyp im CHECK von `mail_log`.
- Schreib-Limits je Person: 10 Spesenabrechnungen, 5 Fehlermeldungen pro Stunde (S5). Öffentlicher Begrenzer
  zählt Angemeldete je Person statt je IP (Büro hinter einer IP).
- TSA: Adresse nur `https://` und öffentlich (S6), `TSA_PASSWORT` hat Vorrang vor dem Datenbankwert (S7),
  Sperrliste bricht beim Lesen bei 4 MB ab (B4).
- Texteingaben mit Höchstlängen und 400 statt 500 bei mehrfach gesendeten Feldern (S8); Begründung nur aus
  Leerzeichen gilt als leer (B3).
- Rücksprung nach der Anmeldung auf die ursprüngliche Seite (U1), Hinweis vor Sitzungsablauf (U2), Rückfrage
  vor heiklen Aktionen (U3), 429 und Download-Fehler als Fehlerseite statt JSON (U4).
- Abhängigkeiten: mupdf 1.28.6, express-rate-limit 8.7.4, nodemailer 10.6.0, csrf-csrf 4.1.0,
  read-excel-file 9.3.17. Monatlicher Termin für `npm audit` und pdf.js-Prüfung in der Betriebsdoku.

## [1.2.3] – 2026-11-15

Bedienungs-Release für Gelegenheitsnutzer. Release Notes: [docs/releases/v1.2.3.md](docs/releases/v1.2.3.md).
Keine Datenbank-Migration, keine neuen Umgebungsvariablen.

- Schriftgrösse pro Person (Menü „A“: Normal, Gross, Sehr gross), grössere Klickflächen.
- Hilfe-Knopf mit Kurzanleitung je Seite (`src/services/hilfetexte.js`).
- Grüner Bestätigungshinweis nach Freigeben, Ablehnen, Kontieren und Weitergabe wegen Befangenheit.
- Leere Listen erklären, was zu tun ist.
- Befangenheits-Frage als Karte mit zwei Auswahlknöpfen (Kontierung, Freigabe 2, Spesen-Freigabe 1);
  bei „Ja“ erscheint die Folge, „Ablehnen“ verschwindet. Server-Logik unverändert.
- Menü-Design: aktiver Punkt ohne Balken links, als getönte abgerundete Fläche.

## [1.2.2] – 2026-11-11

Dokumentations-Release, keine Code-Änderung. Release Notes: [docs/releases/v1.2.2.md](docs/releases/v1.2.2.md).

- Dokumentation: sämtliche Quelldateien (`src/`) haben jetzt einen Dateikopf, kurze
  Funktionsdoku (JSDoc bei Services und Repos) und Routenkommentare; alle
  Kommentare sind deutsch. Neu: [docs/code-landkarte.md](docs/code-landkarte.md)
  (Einstieg für Übernehmende). Korrigiert: Zahl der Hintergrund-Jobs in
  `architektur.md`, Sitzung/Cookie und Sicherheits-Header in `architektur.md` und
  `auth-und-rechte.md`, fehlende Variablen im README. Keine Code-Änderung.

## [1.2.1] – 2026-11-11

Sicherheits-Wartungsversion nach einem vollständigen Sicherheitsdurchgang (keine
kritischen oder hohen Funde). Release Notes:
[docs/releases/v1.2.1.md](docs/releases/v1.2.1.md). Keine Datenbank-Migration.
**Einmalige Neuanmeldung aller Personen** (neuer Cookie-Name).

- Sitzungs-Cookie hinter HTTPS als `__Host-portal.sid`, Sitzungsdauer 8 statt 24
  Stunden (Rollenentzug aus ChurchTools wirkt früher).
- Wartungsmodus: Warnung im Banner nach über 4 Stunden (Sicherheitsalarme werden
  zurückgehalten), `/downloads/*` antwortet für Nicht-Berechtigte mit JSON-503,
  Pfadprüfungen unabhängig von Gross-/Kleinschreibung.
- n8n-Eingang: abgelehnter Dateiname wird als JSON-Text geloggt (keine
  Log-Injection).
- Superadmin-Prüfung in Freigabe 2, Spesen-Freigabe 1, Ablehnung und
  Kontierungszugriff über `personHasRole` statt handgebauter Gruppenprüfung.

## [1.2.0] – 2026-11-11

Release Notes: [docs/releases/v1.2.0.md](docs/releases/v1.2.0.md). Enthält eine
Datenbank-Migration (läuft beim Start).

- Rechte pro Gruppe: Admin → Gruppenrechte (Superadmin, Manager, Buchhaltung),
  effektive Rechte = Gruppen ∪ Einzelrechte, Herkunft in der Personenliste,
  «Gruppenrechte verwalten» fest für Superadmin, alle bisher rollengebundenen
  Admin-Seiten mit eigenem Recht, Änderungen im Audit-Log.
- Konten mit Buchungsart (Rechnung / Gutschrift / beides): Kontierung und
  Aufsplitten filtern die Konto-Auswahl nach Typ, serverseitige Prüfung; Spesen
  als Rechnung, Kreditkarten nach Vorzeichen; «Art des Belegs» steht in der Kontierung vor dem Konto; Standard-Konto von Lieferanten
  muss Rechnungen erlauben.
- Wartungsmodus für Updates: Wartungsseite (503), Mails zurückgehalten, n8n-Eingang
  503 mit Retry-After, geplante Jobs pausiert (ausser Datenbank-Sicherung).

## [1.1.1] – 2026-11-11

Wartungsversion. Release Notes:
[docs/releases/v1.1.1.md](docs/releases/v1.1.1.md).

- Admin → Kreditoren: «Neuer Kreditor» auf eigener Seite statt Formular unter
  der Liste; Zuweisungsregel und IBAN hinzufügen als Karten.
- Admin → Benachrichtigungen: Empfänger-Kärtchen und gewähltes Ereignis im Look
  des übrigen Portals.
- Markenfarbe statt Standard-Blau für angehakte Felder, Fokusrahmen und
  Nummern-Kreise.
- Release Notes ergänzt um wichtige 1.1.0-Punkte (Aufsplitten verlangt einen
  Lieferanten, Schnellanlage nur für Admins, Benachrichtigungen nur für
  Superadmins).

## [1.1.0] – 2026-11-11

Release Notes: [docs/releases/v1.1.0.md](docs/releases/v1.1.0.md).

- Betrugserkennung: Zahlungsart und Pflicht-IBAN pro Lieferant (Lieferanten
  ohne IBAN sind bei der Kontierung nicht wählbar), internationale IBANs in den
  Stammdaten, „IBAN merken“ entfernt.
- Prüf-Popup vor dem Speichern der Kontierung und beim Aufsplitten
  (Auffälligkeiten A–G, eine gemeinsame Warn-Mail `auffaelligkeiten-warnung`,
  ersetzt `iban-warnung`), manuelle IBAN-Kontrolle ohne QR-Code,
  Anzeige bestätigter Auffälligkeiten für Freigeber und Admin.
- Admin → Benachrichtigungen pro Ereignis (Wann/Wer/Was, Empfänger-Auswahl,
  Variablen-Knöpfe, Live-Vorschau, Test-Mail) ersetzt Eskalationszeiten und
  Mail-Einstellungen; alte URLs leiten weiter.
- Du-Form auf `/audit-pruefen` und in allen Standard-Mailtexten, Logo
  verlinkt auf die Startseite und bleibt mobil links.

## [1.0.1] – 2026-11-10

Wartungsversion. Release Notes:
[docs/releases/v1.0.1.md](docs/releases/v1.0.1.md).

- Audit-Log: Filter für die Änderungshistorie (Objekt, Hintergrundlauf,
  Aktion, Person, Zeitraum, Freitext).
- Admin → Zeitstempel: Knopf „Jetzt exportieren und stempeln“ zeigt das
  Ergebnis des Audit-Exports samt Fehlergrund sofort an.

## [1.0.0] – 2026-11-09

Erste produktive Version. Ausführliche Release Notes:
[docs/releases/v1.0.0.md](docs/releases/v1.0.0.md).

- Rechnungsfreigabe: Eingang über n8n, Pool, Kontierung inkl. Gutschriften
  und Aufsplitten, Freigabe 1/2 im Vier-Augen-Prinzip, Ablehnung,
  Splitgruppen-Export, Rapporte zur Kenntnisnahme, Kommentare.
- Spesen-Einreichung und Kreditkarten-Belege mit Abgleich gegen die
  Monatsabrechnung.
- Auswertung mit Budgets, Durchlaufzeiten und CSV-Export.
- QR-Bill-Erkennung mit IBAN-Betrugsprüfung, Duplikaterkennung.
- RFC3161-Zeitstempel mit lokaler Ketten-/Sperrlistenprüfung,
  snapshot-gebundener Export, Archivquittung, Audit-Log und
  zeitgestempelte Audit-Pakete für die Revision.
- Admin-Bereich mit fünfzehn Einzelrechten, Ersteinrichtungs-Assistent,
  Statusseite, Testmodus, verschlüsselten Backups und Offline-Restore.
- Einheitliches, responsives Layout mit Hell-/Dunkelmodus.
- Mindestversion Node.js 22.23.4.

## [0.1.0-rc.1] – 2026-08-24

Release-Kandidat: Fundament mit ChurchTools-Login, Admin-Bereich,
n8n-Schnittstelle, Freigabe-Workflow und Datenbank-Backup.

[1.1.1]: https://github.com/rony326/freigabeportal/releases/tag/v1.1.1
[1.1.0]: https://github.com/rony326/freigabeportal/releases/tag/v1.1.0
[1.0.1]: https://github.com/rony326/freigabeportal/releases/tag/v1.0.1
[1.0.0]: https://github.com/rony326/freigabeportal/releases/tag/v1.0.0
[0.1.0-rc.1]: https://github.com/rony326/freigabeportal/releases/tag/v0.1.0-rc.1
