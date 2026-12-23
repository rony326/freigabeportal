# Admin-Bereich

Der gesamte Admin-Bereich hängt unter `/admin`. Der äussere Zugriffsschutz
(`requireAdminAreaAccess`) lässt jede aktive Person hinein, die entweder
`superadmin`, `manager` ist, oder mindestens ein additives Einzelrecht
besitzt — pro Unterbereich entscheidet danach eine **eigene, feinere**
Prüfung, ob die Seite tatsächlich sichtbar/bedienbar ist. Das
Übersichtsseite selbst (`GET /admin`) zeigt nur eine
Zeitstempel-Rückstands-Warnung, keine geschützten Daten. Seit 1.4.22 ist sie
das Inhaltsverzeichnis des Admin-Bereichs: dieselben Gruppen und Einträge wie
die Admin-Seitenleiste (nach Rechten gefiltert, mit Statusmarke beim Betrieb);
der Eintrag «Übersicht» steht nicht mehr in der Navigation. Module, Rechte,
Wartungsmodus, Währungen, Erscheinungsbild, Konto bearbeiten und die
Benachrichtigungs-Schalter sind gruppierte Einstellungslisten (Bezeichnung und
Erklärung links, Schalter oder Feld rechts). «Konto deaktivieren» steht auf
der Bearbeiten-Seite des Kontos, die Kontenliste hat einen Filter mit Zählern.

Hintergrund: Bis zur Einführung der additiven Einzelrechte
(`person_berechtigungen`) war der gesamte Admin-Bereich ausschliesslich
über eine einzige ChurchTools-Gruppe erreichbar. Das ist heute
feingranularer — siehe [auth-und-rechte.md](auth-und-rechte.md).

## Navigation und Layout

Alle Seiten teilen dasselbe Grundgerüst:

- **Obere Leiste:** Logo (Ausrichtung aus dem Erscheinungsbild), die Reiter
  „Portal“ und „Admin“ (Admin nur mit mindestens einem Admin-Recht), rechts
  „Angemeldet als“, Farbmodus, Hilfe, Schriftgrösse und Abmelden. Unter 992 px öffnet „☰“ die
  Seitenleiste als Offcanvas.
- **Seitenleiste mit Gruppen** (Quelle: `src/services/navigation.js`). Portal:
  Arbeit (Aufgaben, mit Zähler offener Aufgaben), Spesen, Belege, Persönlich.
  Admin: Vorgänge, Stammdaten, Einstellungen, Betrieb. Menüpfade in der
  Doku folgen dieser Struktur, z. B. „Admin → Stammdaten → Konten“. Seiten
  mit PDF-Vorschau (Kontierung, Freigabe 2, Spesen-Freigabe 1,
  KK-Abgleich) zeigen die Seitenleiste auf Icons eingeklappt; ihre
  Schaltflächen (Zurück, Vorschau neu laden, + Lieferant) stehen in einer
  Aktionszeile über dem Inhalt.
- **Einheitliche Breite** (max. 1320 px) und derselbe Seitenkopf (Titel,
  Hauptaktion, Ansichtsumschalter) auf jeder Seite. Der Titel von `/admin`
  lautet „Übersicht“.

### Einfache Bedienung (für Gelegenheitsnutzer)

- **Schriftgrösse:** Menü „A“ in der oberen Leiste (Normal, Gross, Sehr gross),
  pro Person im Cookie `schrift`. Es skaliert die Wurzelschrift in `portal.css`.
- **Hilfe:** Der Knopf „Hilfe“ öffnet eine Seitenleiste mit „Worum geht’s“ und
  „So gehst du vor“. Die Texte stehen in `src/services/hilfetexte.js`; eine neue
  Seite bekommt dort einen Eintrag (sonst gibt es keinen Knopf). Ansprache: „du“.
- **Bestätigung:** Nach Freigeben, Ablehnen, Kontieren oder Weitergabe wegen
  Befangenheit zeigt `/pool` einmal einen grünen Hinweis
  (`src/middleware/erledigtHinweis.js`, Cookie `erledigt`, 60 s).
- **Befangenheits-Frage:** Kontierung, Freigabe 2 und Spesen-Freigabe 1 fragen
  „Betrifft dieser Beleg dich oder jemanden aus deinem Umfeld persönlich?“
  (gemeinsamer Baustein `views/_konflikt_frage.ejs`). Bei „Ja, ich bin befangen“
  erscheint der Hinweis zur Folge, der Hauptknopf heisst „An andere Person
  weitergeben“ und „Ablehnen“ verschwindet. Formularfelder und Server-Logik
  (`interessenskonflikt` = `ja`/`nein`) sind unverändert.
- **Leere Listen** (Aufgaben, Meine Spesen, Abgeschlossene Rechnungen) erklären,
  was zu tun ist oder dass nichts zu tun ist.

### Farbmodus, Symbole, Kopfleiste

- **Farbmodus-Menü** in der oberen Leiste: Hell, Dunkel, System. Die
  persönliche Wahl „System“ folgt dem Betriebssystem und überschreibt das
  Standard-Theme aus dem Erscheinungsbild; ohne Wahl gilt der Admin-Standard.
- **Symbole** sind SVG aus dem Bootstrap-Icons-Sprite (1.13.2). Das Sprite
  wird mit `node scripts/baueSymbole.js` neu erzeugt, wenn die Symbolliste
  sich ändert; es gibt keinen Build-Schritt zur Laufzeit.
- **Kopfleiste** ab 992 px: haftend und leicht durchscheinend.
- **Ablehnen** verlangt überall im Dialog eine Begründung (sonst nur beim
  Interessenskonflikt Pflicht); der Sendestatus gibt einen Knopf nach 15
  Sekunden oder bei „Zurück“ wieder frei. Kontierung zeigt
  Nebenaktionen unter „Weitere Aktionen“ (siehe
  [rechnungs-workflow.md](rechnungs-workflow.md)). Bestätigungen (Backup
  löschen, Prüfnummer senden) laufen über einen Dialog.

### Kachelansicht

Sieben Listen bieten den Umschalter „☰ Tabelle | ▦ Kacheln“: Aufgaben,
Meine Spesen, Abgeschlossene Rechnungen, Kreditkartenbelege sowie
Admin → Vorgänge → Laufende Vorgänge, Abgelehnte Rechnungen und Altfälle.
Die Wahl wird pro Liste und pro Gerät im Cookie `ansicht_<schluessel>`
gespeichert (1 Jahr). Ohne Wahl gilt: Tabelle auf grossen, Kacheln auf
kleinen Bildschirmen. Schlüsseltabelle und Cookie-Logik:
`src/middleware/ansicht.js`.

## Rechte-Matrix

Welche Gruppe welches Recht hat, stellt ein Superadmin unter [Gruppenrechte](#gruppenrechte-admingruppenrechte) ein; Startwerte und die Regel «Vereinigung aus Gruppen- und Einzelrechten» stehen in [auth-und-rechte.md](auth-und-rechte.md). Die Spalte nennt das Recht, das die Route prüft.

| Seite | Route | benötigtes Recht |
|---|---|---|
| Übersicht | `/admin` | mindestens ein Recht (aus Gruppe oder Einzelrecht) |
| Konten | `/admin/konten` (+ `/admin/konten/import`, `/import/vorlage`, `/import/vorschau`, `/import/zuordnen`, `/import/bestaetigen`) | Recht `konten_verwalten`; pro Konto die **Buchungsart** (Rechnung / Gutschrift / Rechnung / Gutschrift), siehe [rechnungs-workflow.md](rechnungs-workflow.md) |
| Kreditoren | `/admin/kreditoren` | Recht `kreditoren_verwalten`; das Standard-Konto muss Rechnungen erlauben (Buchungsart `rechnung` oder `beides`), reine Gutschrift-Konten stehen nicht zur Auswahl |
| Benachrichtigungen | `/admin/benachrichtigungen` (+ `/:id`, `/:id/zuruecksetzen`, `/:id/test-mail`, `/zusammenfassung/jetzt-ausfuehren`, CT-Chat: `/chat`, `POST /chat/einstellungen`, `POST /chat/testnachricht`, `POST /:id/chat-text`) | `benachrichtigungen_verwalten`; ersetzt Eskalationszeiten und Mail-Einstellungen (alte URLs leiten per GET weiter) |
| Erscheinungsbild | `/admin/erscheinungsbild` | `erscheinungsbild_verwalten` |
| Zeitstempel | `/admin/zeitstempel` | `zeitstempel_verwalten` |
| Personen | `/admin/personen` (+ `/:id`) | `personen_einsehen`; Einzelrechte setzen: `gruppenrechte_verwalten` |
| Gruppenrechte | `/admin/gruppenrechte` | `gruppenrechte_verwalten` (fest für `superadmin`) |
| Mail-Protokoll | `/admin/mails` | Einzelrecht `mails_einsehen` |
| Personen-Sync | `/admin/sync` | `sync_einsehen`; Konfiguration zusätzlich `sync_verwalten`, Force-Aktionen zusätzlich `workflow_eingreifen` |
| Laufende Vorgänge | `/admin/vorgaenge` | Einzelrecht `vorgaenge_einsehen` (Umhängen: `workflow_eingreifen`); `superadmin` ✓, `manager` ✓ (nur ansehen); bei Rapporten Ersetzen/Entfernen/Aufheben ebenfalls `workflow_eingreifen` |
| Export-Übersicht | `/admin/export`, `/admin/export/:id` | Einzelrecht `vorgaenge_einsehen` (nur ansehen); `superadmin` ✓, `manager` ✓ |
| Abgelehnte Rechnungen | `/admin/abgelehnt` | Einzelrecht `abgelehnt_verwalten` |
| Altfälle | `/admin/altfaelle` | Recht `workflow_eingreifen` (Startwert: nicht für Manager) |
| Geplante Jobs | `/admin/geplante-jobs` | Einzelrecht `geplante_jobs_verwalten` |
| Audit-Log | `/admin/audit-log` | Einzelrecht `audit_log_einsehen` |
| Datenbank-Backup | `/admin/backup` | `backup_verwalten` |
| Datei-Quarantäne | `/admin/dateiquarantaene` | `dateiquarantaene_verwalten` (verwaiste finale Dokumente zurückholen/löschen, Begründung Pflicht) |
| Betrieb & Nutzung | `/admin/betrieb` (+ `/personen/:id`, `/fehler`, `/fehler/:requestId`, `/meldungen`, `/meldungen/:id`, `/banner`, `/datenschutz`, `/status`) | Einzelrecht `betrieb_einsehen`; `superadmin` ✓, `manager` ✗ — siehe [betrieb-und-nutzung.md](betrieb-und-nutzung.md); Status: [statusseite-und-monitoring.md](statusseite-und-monitoring.md) |
| Kreditkarten | `/admin/kreditkarten` | Einzelrecht `kreditkarten_verwalten` |
| Budgets | `/admin/budgets` (+ `/import`, `/import/vorschau`, `/import/bestaetigen`) | Einzelrecht `budgets_verwalten`; `superadmin` ✓, `manager` ✓ — Budget pro Konto und Jahr, Import aus Excel/CSV mit Vorschau, siehe [auswertung.md](auswertung.md#budgets-pflegen) |
| Währungen | `/admin/waehrungen` | `module_verwalten`; feste Kurse (CHF je 1 Einheit) und Aktiv-Schalter je Fremdwährung, neue Währung anlegen, siehe [waehrungen.md](waehrungen.md) |
| Module | `/admin/module` | `module_verwalten`; enthält auch die Schwelle «länger offen» der Auswertung (`auswertung_offen_schwelle_tage`, 1–365, Standard 14) |
| Ersteinrichtung | `/admin/ersteinrichtung` | `ersteinrichtung_verwalten`; geführter Assistent mit 14 Schritten (8 Pflicht), technische Prüfung, ChurchTools-Test, Testmail, Kernjobs auslösen; Hinweis auf dem Admin-Dashboard ("später" blendet ihn 7 Tage aus); Statusdienst `einrichtung` |
| Wartungsmodus | `/admin/wartungsmodus` | `wartungsmodus_schalten` (Standard nur Superadmin); siehe [betrieb-und-nutzung.md](betrieb-und-nutzung.md#wartungsmodus-für-updates) |
| Testmodus | `/admin/testmodus` | `testmodus_nutzen`; Spielwiese zum gefahrlosen Ausprobieren, siehe [testmodus.md](testmodus.md) |

Die Seite **Laufende Vorgänge** zeigt alle Vorgänge in `unzugewiesen`, `zugewiesen`, `freigabe2` und `abgelehnt`; mit `workflow_eingreifen` lassen sie sich umhängen. Details: [rechnungs-workflow.md](rechnungs-workflow.md#8-admin-eingriff-laufende-vorgänge-umhängen).

**Export-Übersicht** (`/admin/export`, seit 1.4.15): zeigt, wo freigegebene Belege nach der letzten Freigabe stehen, und findet jeden Beleg wieder, auch wenn er in keiner Liste mehr erscheint.

- **Beleg suchen:** über alle Status (auch abgeholt, archiviert, gelöscht) nach Belegnummer (`#123`), Lieferant, Absender, QR-Empfänger, Rechnungsnummer, Dateiname, Beschreibung oder Betrag (`120.50`, `120,5`, `CHF 120.50`); neueste zuerst, höchstens 50 Treffer.
- **Offene Übergaben an n8n**, je Stufe filterbar und gezählt: *Splitgruppe nicht fertig* (seit 1.4.16: Elternbeleg ohne gemeinsames Gruppen-PDF, mit Grund – Teile noch offen, Teil abgelehnt, Altfall, Zeitstempeldienst fehlt oder Erzeugung fehlgeschlagen samt letzter Fehlermeldung des Jobs `split-gruppen-nachholen`; Gruppen in normaler Bearbeitung bleiben neutral), *Wartet auf Abholung* (dieselbe Menge wie die Statusprüfung `archivuebergabe`), *Archivquittung fehlt* (wie `GET /api/n8n/jobs/archivierung-ausstehend`), *Bexio-Quittung fehlt* (wie `GET /api/n8n/jobs/bexio-versand-ausstehend`). Bei *Wartet auf Abholung* steht der Grund: Zeitstempel fehlt, Export gesperrt (Altfall, mit Link zu Admin → Altfälle für `workflow_eingreifen`), von n8n abgerufen aber nicht bestätigt (der n8n-Ablauf ist danach abgebrochen) oder noch nie abgerufen. Gelb/rot nach denselben Grenzen wie die Statusprüfung (`status_archiv_warnung_stunden`, `status_archiv_fehler_tage`).
- **Detailseite** `/admin/export/:id` für einen Beleg in jedem Status: Stammdaten, Exportweg (Eingang, letzte Freigabe, Zeitstempel, letzter Abruf durch n8n, Exportnachweis, Abholung, Archivquittung, Bexio-Versand), Teilbelege einer Splitgruppe und Freigabeverlauf. Bei einem Teilbeleg zeigt der Exportweg die Splitgruppe, über die exportiert wird.

Die Seite ist rein lesend. Auf der Statusseite führt «Öffnen» bei der Prüfung «Archivübergabe» hierher; im Audit-Log ist die Belegnummer ein Link auf die Detailseite.

**Rapporte im Dashboard:** Die Liste zeigt auch Rapporte (Status `kenntnisnahme`) mit der Art «Rapport» und dem Stand «n von m» bestätigt; Filter `?typ=rapport`. Auf der Detailseite kann man mit `workflow_eingreifen` je offener Empfängerin bzw. offenem Empfänger **Ersetzen** (neue Person, per Mail informiert) oder **Entfernen** (Begründung mindestens 10 Zeichen) und die ganze Markierung **Aufheben**. Das allgemeine Umhängen ist für Rapporte nicht vorgesehen. Siehe [rechnungs-workflow.md](rechnungs-workflow.md#9-rapporte-status-kenntnisnahme).

Jeder Bereich hat genau ein Recht, das einer Gruppe oder einer Person zugewiesen werden kann; nur `gruppenrechte_verwalten` ist fest für `superadmin` und nicht vergebbar (siehe [auth-und-rechte.md](auth-und-rechte.md)).

## Knöpfe

Die Admin-Seiten (und die übrigen Portalseiten) folgen einer festen Knopfregel:

- **Hauptaktion:** höchstens eine je Seite, `btn-primary` (im Seitenkopf `btn-primary btn-sm`).
- **Zeilenaktion** in Listen und Tabellen: `btn-outline-primary btn-sm` (z. B. «Bearbeiten», «Reaktivieren», «Rechte bearbeiten»).
- **Neutral oder zurück:** `btn-outline-secondary`.
- **Destruktive Aktionen** (deaktivieren, löschen) stehen **nicht in Listenzeilen**, sondern auf der Bearbeiten-Seite in einer eigenen, dezent rot gerahmten Gruppe (`.einst-gruppe-gefahr`, z. B. «Konto deaktivieren») und fragen vorher nach (`data-bestaetigen`).
- **Filter** mit Zählern sind Knöpfe (`btn-dark` für die gewählte Ansicht, sonst `btn-outline-secondary`), wie bei den Personen und den Konten («Aktiv 12 · Inaktiv 2 · Alle 14»).

GET-Filterformulare (`.filterzeile`) sind am Handy eingeklappt («Filter · N aktiv», `views/_filter_klappe.ejs`) und ab 576 px immer offen.

## Konten (`/admin/konten`)

Verwaltet die Kostenstellen ("Konten") mit ihren vier Rollen (Freigeber
1/2 + je ein Stellvertreter). `validateKontoRoles` erzwingt vier
unterschiedliche, aktive Personen; eine bereits zugewiesene, in
ChurchTools nicht mehr auflösbare Person bleibt erhalten, kann aber nicht
neu zugewiesen werden. Konten lassen sich deaktivieren statt löschen
(historische Rechnungen bleiben referenzierbar). «Konto deaktivieren» (bzw. bei einem inaktiven Konto «Reaktivieren») steht auf der Bearbeiten-Seite; die Liste filtert mit Knöpfen «Aktiv · Inaktiv · Alle» (`?inaktiv=1`, `?alle=1`) und zeigt in der Zeile nur «Bearbeiten» (inaktive Konten zusätzlich «Reaktivieren»).

Eine **Kontonummer gibt es nur einmal**, auch gegenüber deaktivierten Konten («Reaktiviere
dieses Konto, statt ein zweites anzulegen»). Nach dem **Deaktivieren** zeigt die Liste, was
mit den laufenden Belegen des Kontos geschieht: Belege in Freigabe 2 laufen normal zu Ende,
zugewiesene und abgelehnte Belege brauchen ein anderes Konto. In der Kontierung steht das
deaktivierte Konto nicht mehr zur Wahl; die Seite sagt das mit einem Hinweis und bietet
«anderes Konto wählen» oder «zurück in den Pool» an.

### Import (`/admin/konten/import`)

Mit dem Import legst du viele Konten auf einmal an. Das Recht ist `konten_verwalten`. Die Vorlage (CSV) gibt es unter
`/admin/konten/import/vorlage`.

**Ablauf:**

1. Datei hochladen: CSV (UTF-8 oder Windows-1252, wie Excel sie unter «CSV (Trennzeichen-getrennt)» speichert) oder `.xlsx`, höchstens 2 MB und 2000 Zeilen.
2. Das Portal erkennt die Spalten an der Kopfzeile. Passt etwas nicht, ordnest du die Spalten von Hand zu.
3. Die Vorschau zeigt je Zeile, ob sie angelegt wird oder übersprungen wird (mit Grund). Sie läuft 15 Minuten nach deiner letzten Aktion ab (Vorschau öffnen oder Namen zuordnen); danach lädst du die Datei neu hoch.
4. «Bestätigen» prüft alles noch einmal und legt die Konten an. Ergebnis zum Beispiel «1 Konto angelegt, 1 Zeile übersprungen» oder «3 Konten angelegt, 2 Zeilen übersprungen» (Einzahl und Mehrzahl passend). Wurde keine Zeile übersprungen, steht nur der erste Teil, etwa «3 Konten angelegt.».

**Namensabgleich:** Die vier Rollen (Freigeber 1/2 und je ein Stellvertreter) stehen als Namen in der Datei. Das Portal
gleicht sie mit den Personen ab, ohne auf Gross-/Kleinschreibung, Umlaute oder Akzente zu achten. Erlaubt sind «Vorname
Nachname» und «Nachname, Vorname». Es zählen nur aktive Personen, die in ChurchTools nicht als nicht auflösbar markiert
sind. Gibt es genau einen aktiven Treffer, wird die Person automatisch gewählt. Ein Bindestrich zählt wie ein Leerzeichen
(«Hans-Peter» = «Hans Peter»). Gibt es mehrere Personen mit gleichem Namen, steht in der Auswahl und in der Vorschau die
E-Mail-Adresse dahinter (sonst die ChurchTools-ID). Ist ein Name nur bei einer inaktiven Person vorhanden, meldet die
Vorschau genau das («nur als inaktive Person vorhanden») statt «nicht gefunden».

**Zuordnungs-Assistent:** Ist ein Name nicht oder mehrdeutig zuzuordnen, fragt der Assistent einmal pro Name nach. Die
Wahl gilt für alle Zeilen mit diesem Namen und geht einem automatischen Treffer vor.

**Regeln für übersprungene Zeilen:**

- Pro Konto braucht es vier verschiedene Personen.
- Es werden nur neue Konten angelegt. Bestehende Kontonummern (auch deaktivierte) werden übersprungen und nie verändert.
- Kommt eine Kontonummer in der Datei mehrfach vor, wird nur die erste Zeile verwendet, die weiteren werden übersprungen.

Der Import schreibt keinen eigenen Audit-Eintrag, wie beim manuellen Anlegen.

## Kreditkarten (`/admin/kreditkarten`)

Liste, Neu, Bearbeiten, Deaktivieren/Reaktivieren der Kreditkarten für die
Vorab-Erfassung von Belegen (Bezeichnung, Endziffern, verantwortliche
Person, Erfass-Modus, optionale Erfasser-Liste, sowie optional
**Absender der Abrechnungs-Mail** — z. B. `viseca.ch` oder
`abrechnung@bank.ch`, Basis der automatischen Kartenerkennung beim
n8n-Eingang). Einzelrecht `kreditkarten_verwalten`. Details:
[kreditkarten-belege.md](kreditkarten-belege.md#2-verwaltung-adminkreditkarten)
und [kreditkarten-belege.md](kreditkarten-belege.md#6b-automatische-kartenerkennung).
Haben zwei Karten denselben Absender, braucht jede eigene, unterschiedliche Endziffern, sonst
lässt sich eine Abrechnung nicht eindeutig zuordnen (Meldung beim Speichern).

## Kreditoren (`/admin/kreditoren`)

Die **Liste** zeigt nur die Kreditoren (Lieferanten mit **Zahlungsart**
Überweisung, Dauerauftrag, Lastschrift oder Kreditkarte, optional mit
Default-Konto und „Beträge schwanken stark“) samt Anzahl hinterlegter IBANs und
Regeln („2 IBANs · 1 Regel“), Deaktivieren/Reaktivieren und dem Knopf
**Öffnen**. Er führt auf die **Kreditor-Seite** (`/admin/kreditoren/:id/bearbeiten`,
Titel = Name) mit drei Karten: **Lieferant & Bezahlung** (Stammdaten),
**IBANs** dieses Kreditors (Basis des Betrugserkennungs-Abgleichs, siehe
[qr-bill-und-betrugserkennung.md](qr-bill-und-betrugserkennung.md); hinzufügen
und löschen) und **Zuweisungsregeln** dieses Kreditors (Absender-Adresse/-Domain
→ Kreditor, steuert die Auto-Zuweisung beim Rechnungseingang; hinzufügen,
bearbeiten, löschen). Hinzufügen, Löschen und Speichern führen auf die
Kreditor-Seite zurück, Fehler erscheinen dort in der betroffenen Karte. Bei
einem deaktivierten Kreditor fehlen die Formulare zum Hinzufügen; die
Kreditor-ID aus dem Formular prüft der Server (bestehend, aktiv). Neue
Ein **Name gibt es nur einmal** (Gross-/Kleinschreibung und Leerzeichen egal, auch gegenüber
deaktivierten Kreditoren, `pruefeKreditorName` in `src/services/kreditorAnlegen.js`): zwei
gleichnamige Lieferanten mit verschiedener IBAN wären in der Auswahl nicht zu unterscheiden.
Das gilt auch für das Schnell-Anlegen in der Kontierung und beim Umbenennen. Neue
Kreditoren legst du über den Knopf **Neuer Kreditor** an
(`/admin/kreditoren/neu`, Abschnitte „Lieferant“ und „Bezahlung“); das
optionale Feld **Absender (E-Mail-Adresse oder Domain)** legt gleich die erste
Zuweisungsregel an – Kreditor, erste IBAN und Regel entstehen gemeinsam oder gar
nicht (gleiche Prüfung wie bei „Regel hinzufügen“). Bei einem Fehler bleibst du
auf dem Formular, die Eingaben bleiben stehen. Neue
IBANs entstehen **nur hier** (aus unabhängiger Quelle wie Vertrag oder
Telefonat), nicht mehr von einer Rechnung („IBAN merken“ entfällt). Bei
Überweisung und Dauerauftrag ist mindestens eine IBAN Pflicht (Feldfehler
beim Speichern; die letzte IBAN lässt sich nicht löschen); die Liste zeigt
die Zahlungsart und das Abzeichen „IBAN fehlt“, die Kreditor-Seite die
gekürzten IBANs. Unvollständige Kreditoren sind bei der Kontierung nicht wählbar.
Ein
Kreditor lässt sich auch direkt aus der Kontierungs-Seite heraus neu
anlegen (`POST /kontierung/lieferanten`) — erlaubt nur für `superadmin` und das
Einzelrecht `kreditoren_verwalten` (sonst 403) und nur mit Zahlungsart und,
bei Überweisung/Dauerauftrag, einer gültigen IBAN.

## Benachrichtigungen (`/admin/benachrichtigungen`)

Eine Seite für alle Mail-Ereignisse; sie ersetzt die früheren Seiten
„Eskalationszeiten“ (`/admin/eskalation`) und „Mail-Einstellungen“
(`/admin/mail-einstellungen`). Beide alten URLs leiten per GET auf das passende
Ereignis weiter (Lesezeichen funktionieren), POSTs auf die alten URLs gibt es
nicht mehr. **Nur `superadmin`.** Menü: Admin → Einstellungen → Benachrichtigungen.
Die Unterseite **CT-Chat** (`/admin/benachrichtigungen/chat`) schaltet den Chat als zweiten Kanal ein
(`chat_aktiv`, `chat_links_aktiv`, Standard-Bereiche, Testnachricht); die Chat-Texte je Ereignis stehen
auf der jeweiligen Ereignisseite. Regeln und Einrichtung:
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#ct-chat-als-zweiter-kanal),
[betrieb-und-nutzung.md](betrieb-und-nutzung.md#ct-chat-einrichten).

**Links in Mails:** Unter «Allgemein» schaltet das Ereignis «Links in Mails» global um, ob Mails
anklickbare Portal-Adressen enthalten (ein) oder nur Verweise auf den Ort im Portal (aus, Standard); siehe
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#links-in-mails-oder-verweise).

**Aufbau:** links die Ereignisliste nach Bereichen (Allgemein, Rechnungen,
Freigabe 2, Warnungen, Spesen, Rapporte, Kreditkarten, System & Sicherheit) mit
Suchfeld. Ein Ereignis pro URL (`/admin/benachrichtigungen/<id>`, z. B.
`reminder`), gespeichert wird pro Ereignis. Das Abzeichen „angepasst“ markiert
Ereignisse, deren Text vom Standard abweicht. Auf älteren Installationen mit
früheren Standardtexten kann es fälschlich erscheinen; „Text auf Standard
zurücksetzen“ behebt das. Rechts das gewählte Ereignis mit drei Blöcken:

- **Wann:** die Stunden-Werte bzw. Schwellen des Ereignisses (Reminder und
  Eskalation im Pool, Freigabe 2, Rapporte, Wiederholung des
  Sicherheitsalarms; beim Ereignis „Auffälligkeiten bei Kontierung“ die
  Schwellen der Betragsprüfungen E/F/G). Bei sofort verschickten Ereignissen
  steht der Hinweis, dass die Mail sofort geht. Werte und Validierung wie
  zuvor.
- **Wer:** fester Text, wer automatisch eine Mail bekommt, und bei Ereignissen
  mit konfigurierbaren Empfängern die **zusätzlichen Empfänger** als Kärtchen
  mit ×. Das Suchfeld bietet Gruppen (Buchhaltung, Admin), aktive Personen
  (Name, Mail) und „Andere E-Mail-Adresse eingeben …“. Gespeichert wird als
  Liste mit `gruppe:buchhaltung`, `gruppe:admin`, `person:<ID>` oder
  E-Mail-Adresse; Personen werden beim Versand zur aktuellen Adresse
  aufgelöst, inaktive Personen still übersprungen. Ohne JavaScript bleibt ein
  Textfeld (ein Eintrag pro Zeile). Ein Hinweis „ungespeichert“ erscheint, wenn
  die Liste von der gespeicherten abweicht.
- **Was:** Betreff und Text. Die Variablen stehen als Knöpfe mit lesbaren
  Namen („Name“, „Dateiname“, „Link“ …) bereit und fügen `%variable%` an der
  Cursorposition ein. Eine Live-Vorschau zeigt Beispieldaten; unbekannte
  Variablen werden gewarnt, Pflicht-Hinweise (z. B. `%zusammenfassung%` in der
  Zusammenfassungs-Mail) bleiben. **Test-Mail an mich** schickt den
  gespeicherten Text mit Beispieldaten sofort an die Adresse der angemeldeten
  Person (Betreff „[Test] …“, Typ `testmail`) und wird im Audit-Log
  festgehalten. **Text auf Standard zurücksetzen** fragt per Dialog nach.
  Ereignisse ohne Vorlage (z. B. Sicherheitsalarm) haben keinen Block „Was“.

**Umgezogene Einstellungen:** Die Empfänger der Sync-Fehler-Mails
(`sync_fehler_empfaenger`) und der Audit-Prüfnummer
(`audit_revision_empfaenger`) werden jetzt hier gepflegt; `/admin/sync` und
`/admin/zeitstempel` verlinken nur noch hierher. Die Prüfnummer-Empfänger
akzeptieren **ausschliesslich E-Mail-Adressen** (externe Revision hat kein
Konto); die bestehende Änderungsmail an bisherige und neue Revision bleibt.
Das Ereignis „Zusammenfassung & Versandzeit“ enthält Standard
(sofort/täglich/wöchentlich), Wochentag, Versandzeit, die Digest-Vorlage und
den Knopf „Jetzt ausführen“ für den `mail-digest`-Job. Der Standard gilt für
alle, die auf
[Meine Benachrichtigungen](geplante-jobs-und-benachrichtigungen.md#persönliche-benachrichtigungen-meine-benachrichtigungen)
nichts anderes gewählt haben. `kk_beleg_erinnerung_tage` bleibt unter
`/admin/geplante-jobs`.

Die Zeit-Werte für Freigabe 2 (`freigabe2_reminder_stunden` 24,
`freigabe2_eskalation_stunden` 48, `freigabe2_eskalation_empfaenger`
Default `gruppe:admin`) und Rapporte (`rapport_reminder_stunden` 72,
`rapport_eskalation_stunden` 168, `rapport_eskalation_empfaenger`, leer =
Admin-Gruppe) liegen als eigene Ereignisse auf derselben Seite. Siehe
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#admin-seite-benachrichtigungen).
Das Ereignis „IBAN eines Lieferanten geändert“ (Mail-Typ `iban-aenderung`, Empfänger
`iban_aenderung_empfaenger`, Standard Buchhaltung und Administration, immer sofort) meldet jedes Hinzufügen und
Löschen einer Lieferanten-IBAN, siehe [qr-bill-und-betrugserkennung.md](qr-bill-und-betrugserkennung.md).
Der Mail-Typ `iban-warnung` wurde durch `auffaelligkeiten-warnung` ersetzt;
alte `mail_vorlage_iban_warnung_*`-Schlüssel bleiben in bestehenden
Datenbanken ungenutzt liegen.

Das Ereignis „Spesen freigegeben“ (Bereich „Spesen“, Mail-Typ
`spesen-bestaetigung`, immer sofort, Empfänger ist fest die einreichende
Person) hat im Block „Wann“ den Schalter **Spesen-Bestätigung an
Einreichende** (`spesen_bestaetigung_aktiv`, Standard an). Ist er aus, wird
eine in dieser Zeit erledigte Abrechnung als `deaktiviert` abgehakt — beim
Wiedereinschalten wird nichts nachgeschickt. Siehe
[spesen-einreichung.md](spesen-einreichung.md#4-bestätigung-an-die-einreichende-person).

## Erscheinungsbild (`/admin/erscheinungsbild`)

Corporate-Design-Anpassung: Primär-/Sekundärfarbe, Standard-Theme
(hell/dunkel/System), Logo-Upload (max. 2 MB, Magic-Byte-geprüft
PNG/JPEG, nicht nur der deklarierte MIME-Typ), Logo-Ausrichtung,
optional ein zweites „Logo dunkel“ für den Dunkelmodus (ohne dunkles
Logo erscheint dort das helle; die gedruckte Prüfbescheinigung nutzt
immer das helle; das dunkle lässt sich per Häkchen wieder entfernen),
Footer-Text, Seitentitel, sowie ob das Audit-Log lokale Zeit
(Europe/Zürich) statt UTC anzeigt.

## Zeitstempel (`/admin/zeitstempel`)

RFC3161-TSA-Konfiguration (URL, optionale Basic-Auth-Zugangsdaten,
Warnschwelle in Stunden) — siehe
[zeitstempel-und-pruefbescheinigung.md](zeitstempel-und-pruefbescheinigung.md).

Abschnitt **Audit-Nachweis für die Revision** (nur Superadmin, Hintergrund in
[audit-externe-nachweise.md](audit-externe-nachweise.md)):

- Funktion aktiv (`modul_audit_nachweis_aktiv`, Default an) — bewusst hier und nicht unter Module.
- Empfänger der Prüfnummer (`audit_revision_empfaenger`): werden unter [Benachrichtigungen](#benachrichtigungen-adminbenachrichtigungen) → „Audit-Prüfnummer“ gepflegt (nur E-Mail-Adressen), hier nur Link. Ein Wechsel geht per Mail
  an alte und neue Adresse; Warnung, wenn eine Adresse zu einer Person mit Admin-Rechten gehört;
  Hinweis (auch im Admin-Dashboard), wenn kein Empfänger festgelegt ist.
- Versandrhythmus (`audit_pruefnummer_rhythmus`: monatlich, quartalsweise Jan/Apr/Jul/Okt, jährlich
  Januar) und Versandtag (`audit_pruefnummer_tag`, 1–28). Abschalten sowie Änderung von Rhythmus/Tag
  lösen eine Mail an die Empfänger aus.
- Uhrzeit des nächtlichen Exports (`cron_audit_export_stunde`/`_minute`, Default 03:15) und des
  Mailversands (`cron_audit_pruefnummer_stunde`/`_minute`, Default 07:00), wirksam ohne Neustart.
- Alarmschwelle (`audit_zeitstempel_alarm_tage`, 1–30, Default 3).
- Knopf „Jetzt exportieren und stempeln“ (`POST /admin/zeitstempel/audit-export-jetzt`): führt
  den nächtlichen Lauf `audit-export` sofort aus und zeigt das Ergebnis samt Fehlergrund an.
- Knopf „Prüfnummer jetzt senden“ (`POST /admin/zeitstempel/audit-pruefnummer-senden`).
- Anzeige des letzten Pakets.

## Datenbank-Backup (`/admin/backup`)

Zeitplan (täglich, Default 03:00, Europe/Zürich), Aufbewahrung (Default: die
letzten 14 `.fpbak`) und manuelles Auslösen der Sicherung von DB +
`JOBS_DIR` + `BRANDING_DIR`. Sicherungen entstehen ausschließlich als
authentifiziert verschlüsselte `.fpbak`-Dateien (AES-256-GCM) in
`BACKUP_DIR`; dafür muss der separat verwahrte Schlüsselbund
`BACKUP_KEYRING_FILE` bereitstehen, sonst scheitert die Sicherung sichtbar
im Verlauf. Die Retention entfernt nur `.fpbak`-Dateien (mit
Lösch-Protokoll); alte Klartext-ZIPs bleiben liegen, bis ein Superadmin sie
ausdrücklich löscht. Einzelne Sicherungen können heruntergeladen oder
gelöscht und ungeklärte Löschabsichten begründet geprüft werden.

**Keine Wiederherstellung im laufenden Betrieb:** `POST
/admin/backup/wiederherstellen` antwortet mit `423`. Restore und Rückwechsel
laufen nur offline über `npm run backup:verify` / `backup:restore` /
`backup:rollback` bei gestopptem Server. Verbindliche Anleitungen:
[backup-verschluesselung.md](backup-verschluesselung.md) (Schlüsselbund,
Aufbewahrung der Schlüssel, Rotation, n8n-Abholung) und
[offline-restore.md](offline-restore.md) (Ablauf, Prozesssperre, verwaiste
Sperren). Ein verpasster Sicherungstermin (Server gestoppt) wird nicht
nachgeholt — siehe
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#neustart-verpasste-termine-und-verwaiste-sperren).
**Nur `superadmin`** — kein vergebbares Einzelrecht. Das historische Design
([2026-08-24-datenbank-backup-design.md](superpowers/specs/2026-08-24-datenbank-backup-design.md))
beschreibt noch den früheren ZIP-/Live-Restore-Stand.

## Module (`/admin/module`)

Ein/Aus-Schalter für optionale Portal-Bereiche, gespeichert im
`admin_config`-Key/Value-Store wie jeder andere Schalter. Aktuell vier
Modul-Einträge (Default: **Spesenmodul aktiv**, **Kreditkartenmodul
deaktiviert**, **Rapporte-Modul deaktiviert**):

- **Spesenmodul** (`modul_spesen_aktiv`) — deaktiviert blendet "Spesen einreichen" in der Seitenleiste (Reiter Portal, Gruppe Spesen) aus und lässt `GET /spesen/neu`/`POST /spesen` mit `403` abweisen; bereits eingereichte Spesen-Positionen laufen unverändert durch Freigabe 1/2 (siehe [spesen-einreichung.md](spesen-einreichung.md)).
- **Kreditkartenmodul** (`modul_kreditkarten_aktiv`, Default aus) — deaktiviert blendet "Kreditkartenbelege" in der Seitenleiste (Reiter Portal, Gruppe Belege) aus, blockiert neue Uploads (`GET /kreditkarte`/`POST /kreditkarte/belege` → `403`) und neue Markierungen als Kreditkartenabrechnung; bereits markierte Abrechnungen lassen sich weiter abgleichen, bestehende Teil-Jobs laufen unverändert weiter (siehe [kreditkarten-belege.md](kreditkarten-belege.md#modul-schalter-adminmodule)).
- **Rapporte-Modul** (`modul_rapporte_aktiv`, Default aus) — eingeschaltet erscheint in der Kontierung der dritte Typ «Nur zur Kenntnis (Rapport)»; ausgeschaltet verschwindet die Auswahl, und ein Markieren als Rapport wird mit `409` abgewiesen. Bereits markierte Rapporte laufen unverändert weiter (Bestätigung, Erinnerung, Archivierung). Siehe [rechnungs-workflow.md](rechnungs-workflow.md#9-rapporte-status-kenntnisnahme).
- **Strikte Freigeber1-Prüfung** (`kontierung_strikte_freigeber1_pruefung`, Default aus) — siehe [rechnungs-workflow.md](rechnungs-workflow.md#2-kontierung-status-zugewiesen).

Gedacht als Sammelstelle für künftige, ebenfalls unabhängig einführbare Module.

Werden **zwei oder mehr Schalter auf einmal ausgeschaltet** (zum Beispiel durch ein Formular
ohne Haken), fragt eine Zwischenseite mit den Folgen je Schalter nach
(`views/admin/rueckfrage.ejs`, dasselbe Formular noch einmal mit `bestaetigt=ja`). Ein
einzelner Schalter wird ohne Rückfrage gespeichert.

## Ersteinrichtung (`/admin/ersteinrichtung`)

Nur Superadmin. Geführter Assistent mit 14 Schritten (8 Pflicht), technischer Prüfung, ChurchTools-Test, Testmail und
Auslösen der Kernjobs; Hinweis auf dem Dashboard, den "später" 7 Tage ausblendet. Details: [ersteinrichtung.md](ersteinrichtung.md).

## Gruppenrechte (`/admin/gruppenrechte`)

Recht `gruppenrechte_verwalten` (fest für `superadmin`, nicht abschaltbar). Eine Matrix mit allen Rechten
(gruppiert nach Vorgänge, Stammdaten, Einstellungen, Betrieb) und den drei Gruppen `superadmin`, `manager`
und `buchhaltung`; pro Zelle eine Checkbox. «Speichern» ersetzt die Rechte aller drei Gruppen, die Wirkung
gilt sofort. Jede Änderung steht im Audit-Log (ein Eintrag pro Recht und Gruppe). Details:
[auth-und-rechte.md](auth-und-rechte.md).
Verlöre eine Gruppe dabei **alle** ihre Rechte oder die Gruppe `superadmin` irgendeines, fragt
vor dem Speichern eine Zwischenseite nach («Wirklich so viele Rechte entziehen?»).

## Personen (`/admin/personen`)

**Liste:** alle aus ChurchTools synchronisierten Personen, eine Zeile je Person mit abgeleiteter Rolle
(Superadmin/Manager/Benutzer), farbigen Chips für die **Verantwortung heute** (Freigeber 1 blau, Freigeber 2
türkis, Stellvertretung und Ferienvertretung gelb, Kreditkarte violett — jeweils mit Anzahl; die Farbe ist nie die
einzige Information), der Anzahl Rechte und dem Link «Rechte bearbeiten» (ohne `gruppenrechte_verwalten`:
«Rechte ansehen»). Verantwortung = aktive Konten (Freigeber 1/2, Stellvertretung), aktive Kreditkarten
(verantwortliche Person) und eine laufende Ferienvertretung; der eigene Ferienmodus steht als Chip, zählt aber nicht
als Verantwortung. Filter per GET (`?filter=alle|verantwortung|ohne|sonderrechte|inaktiv`, mit Zählern) und
Namens-/E-Mail-Suche (`?q=`); die Berechnung steht in `services/personenVerantwortung.js`, nichts davon wird gespeichert.

**Detailseite** `GET /admin/personen/:id`: links «Verantwortung heute» (Konten mit Rolle, Karten, Ferienvertretung,
Ferienmodus), rechts die Rechte nach Bereichen wie bei den Gruppenrechten (Vorgänge, Stammdaten, Einstellungen,
Betrieb): Rechte aus einer Gruppe als angehakte, graue Checkbox mit «über Gruppe X», feste Rechte als Textzeile.
Nach dem Speichern führt die Seite zur Detailseite zurück («Einzelrechte gespeichert»). Aktive Personen ohne
Verwaltungsgruppe werden neutral als „Portalzugang über ChurchTools-Login“
gekennzeichnet (kein Fehlerzustand); bei deaktivierten Personen steht der
Grund (in ChurchTools gelöscht bzw. archiviert) samt Datum — siehe
[personen-sync.md](personen-sync.md). Wer `gruppenrechte_verwalten` hat,
kann hier zusätzlich die additiven Einzelrechte pro Person setzen
(`POST /admin/personen/:id/berechtigungen`) — siehe
[auth-und-rechte.md](auth-und-rechte.md).

## E-Mail-Protokoll (`/admin/mails`)

Vollständiges Protokoll aller Benachrichtigungen (`mail_log`, siehe
[datenmodell.md](datenmodell.md)) mit Volltext, Status (`eingereiht`,
`geplant`, `versendet`, `fehlgeschlagen`), Anzahl Versuche, nächstem
Versuch und Fehlerdetails. „Erneut versenden“ für `fehlgeschlagen`e Zeilen
legt eine neue Zeile an (samt den Anhängen der ursprünglichen Mail); „Jetzt erneut versuchen“ versucht eine noch
eingereihte Zeile sofort, ohne Duplikat. Eine Spesen-Bestätigung ohne jeden
Anhang (Belege zusammen über 10 MB oder keine Kopie möglich) trägt unter
„Typ“ das Abzeichen **Ohne Belege eingereiht**, eine mit weniger Anhängen als
an Bexio gemeldeten Positionen der Abrechnung das Abzeichen **Nicht alle Belege
dabei** — dann der Person die fehlenden Belege auf Anfrage anderweitig
zukommen lassen. Semantik und Wiederholungslogik:
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#benachrichtigungen-e-mail).

## Personen-Sync (`/admin/sync`)

Zeigt den Verlauf der letzten Sync-Läufe, erlaubt das Konfigurieren der
Sicherheitsschwellen (SYNC-1) (die Empfänger der Fehler-Mails stehen unter [Benachrichtigungen](#benachrichtigungen-adminbenachrichtigungen) → „Sync-Fehler“) und listet **blockierte Rechnungen**
("stalled jobs") mit einer Force-Freigeben-Funktion. Abgelehnte
Spesenpositionen sind endgültig: sie erscheinen dort nicht und lassen sich
nicht freigeben. Hängende Spesen in `zugewiesen` werden gelistet, aber nie in
den Pool freigegeben; die Seite verweist auf
[Laufende Vorgänge](rechnungs-workflow.md#8-admin-eingriff-laufende-vorgänge-umhängen)
zum Umhängen. Details:
[personen-sync.md](personen-sync.md).

## Abgelehnte Rechnungen (`/admin/abgelehnt`)

Übersicht aller Rechnungen im Status `abgelehnt` mit der Möglichkeit, sie
endgültig zu löschen (Soft-Delete + Protokoll) — mit eingebautem
Selbstschutz gegen Löschung durch den eigenen Ablehner. Siehe
[rechnungs-workflow.md](rechnungs-workflow.md#4-ablehnung-überarbeitung-löschung).

**Zurück in den Pool** (`GET/POST /admin/abgelehnt/:id/pool`): bringt eine
abgelehnte Rechnung ohne Überarbeitung wieder in Umlauf. Begründung Pflicht
(mind. 10 Zeichen); Konto, Zuweisung, Eskalationen und Ablehnung werden
zurückgesetzt (`forceReleaseJob`), der Vorgang erscheint wieder im Pool.
Verlaufseintrag `admin_umzuweisung`, Audit-Ereignis `workflow_eingriff`, Mail an
die bisher zuständige Person (nicht, wenn sie inaktiv ist oder selbst handelt;
die Bestätigungsseite kündigt die Mail nur an, wenn sie verschickt wird). Nicht für Spesen (Ablehnung endgültig) und
Kreditkartenabrechnungen (laufen über den Abgleich).

## Altfälle (`/admin/altfaelle`)

Abgeschlossene, noch nicht an n8n übergebene Belege und Splitgruppen ohne
belastbaren Freigabe- oder Zahlungsnachweis. Sie bleiben für den Export
gesperrt, bis hier mit Pflichtbegründung entschieden wird: *nachbestätigen*
(angezeigter Stand wird Übergabestand) oder *nur archivieren* (keine
Zahlung). Jeder Wert zeigt seine Herkunft; Entscheidungen sind
unveränderlich. Siehe
[export-und-zahlungsintegritaet.md](export-und-zahlungsintegritaet.md#altfälle).

## Geplante Jobs (`/admin/geplante-jobs`)

Zeitplan-Konfiguration und manuelles Sofort-Auslösen von neun der sechzehn
Hintergrund-Jobs (`datenbank-sicherung` und `mail-digest` haben eigene
Konfigurationsseiten, siehe oben; `sicherheitsalarme` nur über
`admin_config`), inklusive ihrer Lauf-Historie — einschließlich des
Wiederholungslaufs `mail-zustellung`. Läufe mit Zustellfehlern stehen dort
auf `fehler`. Dazu
gehören auch der eigene An/Aus-Schalter und die Tage-Schwelle für
`kk-beleg-erinnerungen`, sowie — als Teil der Konfiguration von
`pdf-bereinigung` — die Aufbewahrungsfrist, nach der Dateien verworfener
Kreditkartenbelege gelöscht werden (`kk_beleg_verworfen_loeschen_tage`,
Default 90 Tage). Details:
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md).

## Testmodus (`/admin/testmodus`)

Schaltet die Spielwiese ein oder aus, setzt sie zurück und zeigt die fünf
Beispielpersonen. Im Testmodus laufen alle Seiten ausser den echten Pfaden
(`/auth`, `/healthz`, `/admin/testmodus`, `/admin/betrieb/status`,
`/api/n8n`, `/internal`) in einer abgeschotteten Kopie; Backup-Seite und
Zeitstempel-Einstellungen sind dort gesperrt. Details: [testmodus.md](testmodus.md).

## Audit-Log (`/admin/audit-log`)

Durchsuchbare, paginierte Gesamtsicht über alle Rechnungen hinweg — führt
drei Quellen in einer gemeinsamen Zeitleiste zusammen: `freigaben` (jedes
Freigabe-, Ablehnungs-, Eskalations- und IBAN-Abweichungs-Ereignis über
alle Jobs) und `job_loeschungen` (das Löschprotokoll endgültig gelöschter
Rechnungen) sowie `kk_beleg_ereignisse` (Kreditkartenbelege vor ihrer
Zuordnung zu einem Job). Filterbar nach Person, Konto, Zeitraum (Von/Bis) sowie
Ereignis-Typ, zusätzlich eine Freitext-Suche über Kommentar/Begründung,
Dateiname, Lieferant und Rechnungsnummer; `#123` bzw. `123` trifft auch die Belegnummer (seit 1.4.15). Einzelrecht `audit_log_einsehen` — Gruppen und Personen erhalten es über die
Gruppenrechte bzw. als Einzelrecht (additiv wie bei den übrigen Bereichen)
(siehe [auth-und-rechte.md](auth-und-rechte.md)).

Zusätzlich zeigt die ungefilterte Seite die zentralen Änderungen aus
`audit_ereignisse` mit Vorher-/Nachher-Daten, Akteur sowie Request- und
Lauf-ID an (50 Einträge je Cursor-Seite). Der Bereich hat eigene Filter
(Parameter `h_*`): Objekt, Hintergrundlauf (`lauf_typ`, z. B. `audit-export`),
Aktion, Person (Name oder ID), Zeitraum und Freitext über Objekt-ID,
Vorher/Nachher, Begründung, Request- und Lauf-ID. „Ältere Änderungen“ behält
die Filter. Ist nur ein Filter der Zeitleiste gesetzt, wird der
Änderungsbereich ausgeblendet; die beiden Filter sind voneinander unabhängig.
Laufeinträge (`hintergrundlauf`) halten nur den Status fest, nicht den
Fehlergrund. Lokale Audit-Exportpakete
werden über die CLI erzeugt, siehe [externe Audit-Nachweise](audit-externe-nachweise.md).
