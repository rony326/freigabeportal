# Design-Durchgang 2 (Version 1.4.22) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** (inkl. Task 8, Rückmeldung des Nutzers zu «Meine Benachrichtigungen») Alle 14 Vorschläge und die 24 Fundstellen aus dem Design-Durchgang vom 2026-12-22 umsetzen und als Version 1.4.22 ausliefern.

**Architecture:** Reine Darstellungsänderungen in EJS-Views, `public/css/portal.css` und kleinen JS-Ergänzungen; neue gemeinsame Bausteine (Akzent-Token, Partial `views/_einst_zeile.ejs`, Datums-/Statushelfer in `app.locals`). Keine Datenbankänderungen, keine neuen Routen ausser, falls nötig, keiner. Fachlogik bleibt unverändert.

**Tech Stack:** Node 22 ESM, Express, EJS, Bootstrap 5 mit eigenem `portal.css`, `node:test`, Playwright (Responsive- und Verhaltenstest).

**Spec:** `docs/superpowers/specs/2026-12-22-design-durchgang-2.md` (der Bericht des Durchgangs: Abschnitt (b) = Vorschläge 1–14, Abschnitt (c) = Fundstellen 1–24 mit Datei:Zeile, Abschnitt (d) = bewusst NICHT umsetzen). Die Spec ist verbindlich; Bildnamen darin verweisen auf Screenshots, die nicht im Repo liegen: Fundstellen im Code prüfen, nicht an den Bildern.

## Global Constraints

- Version wird in Task 9 auf `1.4.22` gehoben (`package.json`, `package-lock.json`, Fusszeile findet sich per `grep -rn "1.4.21" --include=*.js --include=*.ejs --include=*.json .`), vorher in keinem Task.
- Texte auf Deutsch, Du-Form, Schweizer Rechtschreibung (ss, kein ß), «…» als einzige Anführungszeichen, kleines «dich/du».
- Jedes POST-Formular hat `_csrf`; keine Inline-Skripte oder -Event-Handler (CSP mit Nonce); `csrfSweep.test.js`, `csp`-Tests und `duForm.test.js` müssen grün bleiben.
- Fachverhalten, Feldnamen, Routen und Formular-Parameter bleiben unverändert (Tests prüfen Markup-Attribute teils mit Regex, z. B. `name="…" value="…"[^>]*checked`: Attributreihenfolge an bestehenden Stellen beibehalten).
- Touch-Ziele mindestens 44 px, Kontrast Text 4.5:1, Bedienelemente 3:1; Dunkelmodus, `prefers-reduced-motion`, `prefers-reduced-transparency`, `prefers-contrast` bleiben unterstützt.
- Nur compositor-freundliche Animationen (transform/opacity); bei `prefers-reduced-motion: reduce` nur Opazität.
- Keine Live-URL in Repo/Doku/Commits. Commits enden mit `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Nach View-/CSS-/JS-Änderungen müssen `node test/responsive/run.js --seite="<Teil des Namens>"` für die berührten Seiten 0 Verstösse ergeben. Playwright-Umgebung: `export LD_LIBRARY_PATH="$(find /config/.cache/pw-libs -type d | tr '\n' ':')" FONTCONFIG_FILE=/config/.cache/pw-libs/root/fonts.conf`. Kann ein Implementierer sie nicht laufen lassen, meldet er das.
- Testsuite: `node --test --test-concurrency=2 'test/{unit,integration,sicherheit}/**/*.test.js'` (Ausgangslage 3523 Tests, 0 Fehler, 1 übersprungen) muss am Ende jedes Tasks grün sein.
- Bestehende Klassen `.einst-*` (portal.css, «Meine Benachrichtigungen») sind die Grundlage der Einstellungslisten; `public/css/portal.css` wächst nur gezielt, kein Umbau fremder Bereiche.

## Review Focus

- Dunkelmodus: jeder geänderte Bildschirm darf nicht weniger lesbar werden (Akzentfarbe, Pillen, Schalter).
- Datumsformat: Eingabe-/Formularwerte (`<input type="date">`, `value=`) bleiben ISO; nur Anzeigetexte werden TT.MM.JJJJ. Leere/ungültige Werte dürfen nicht «Invalid Date» oder «NaN» ergeben.
- Ein Recht oder Schalter darf durch das Umbauen der Admin-Formulare nie seinen Namen/Wert wechseln (Formular-Roundtrip-Tests der Admin-Seiten).
- Admin-Übersicht: ein Ziel erscheint nur mit passender Berechtigung (kein Link auf eine Seite, die 403 gibt).
- Seitliches Scrollen: kein neuer Überlauf bei 360/390 px.

---

### Task 1: Akzentfarbe im Dunkelmodus und sichtbare Checkboxen (Vorschläge 1, 6; Fundstellen 11, 12, 13)

**Files:**
- Modify: `views/_brand_styles.ejs`, `public/css/portal.css`
- Modify: `test/responsive/run.js` (zusätzliche Kontrastprüfung)
- Test: neue `test/unit/akzentToken.test.js` (prüft, dass `_brand_styles.ejs` bzw. `portal.css` den Token `--akzent` definiert und dunkel aufhellt)

**Interfaces:**
- Produces: CSS-Variable `--akzent` (hell = `var(--brand-primary)`, dunkel aufgehellt wie bei `.btn-outline-primary`, gilt für `[data-theme="dunkel"]` und die `prefers-color-scheme: dark`-Variante genau wie die bestehenden Knopf-Regeln); Klassenregeln für Links, `.form-check-input:checked`, `.konflikt-wahl:has(input:checked)`, `.portal-punkt.aktiv .portal-symbol`.

- [ ] **Step 1:** Spec Vorschlag 1 und 6 lesen; `views/_brand_styles.ejs` und die bestehende Dunkel-Aufhellung der Outline-Knöpfe in `portal.css` untersuchen und Token `--akzent` einführen; `a`, `.form-check-input:checked`, `.konflikt-wahl`-Auswahl, aktives Seitenleisten-Symbol darauf umstellen.
- [ ] **Step 2:** Rand leerer `.form-check-input` auf mindestens 3:1 (Spec Vorschlag 6: `color-mix` mit `--bs-body-color`), ausgeschaltete `.form-switch`-Schalter mit sichtbarem Knopf und Rand, in Hell und Dunkel; `:checked`-Zustand bleibt klar erkennbar.
- [ ] **Step 3:** Responsive-Test: Kontrastprüfung für Links (`a`) und `:checked`-Elemente im Dunkelmodus ergänzen (Muster der bestehenden Kontrastprüfung in `test/responsive/run.js`, Schwelle 3:1 für Bedienelemente, 4.5:1 für Linktext).
- [ ] **Step 4:** Test schreiben (`akzentToken.test.js`), Suite + `node test/responsive/run.js --seite="Benachrichtigungen"` und `--seite="Gruppenrechte"` laufen lassen.
- [ ] **Step 5:** Commit `feat: Akzentfarbe im Dunkelmodus aufgehellt, Checkboxen und Schalter sichtbar`.

### Task 2: Datum, Status und Texte vereinheitlichen (Vorschläge 2, 7; Fundstellen 1–9, 16, 18–22)

**Files:**
- Modify: `src/services/auditLog.js` (`formatZeitpunkt`), `src/services/navigation.js`, `src/app.js` (oder wo `app.locals`/Helfer gesetzt werden), die Views aus Spec (c) Fundstellen 2–9, 16, 18–22 (jeweils mit Datei:Zeile genannt)
- Create: `views/_datum.ejs` (TT.MM.JJJJ-Anzeige) falls sinnvoll, sonst Helfer in `app.locals`
- Test: bestehende Tests nachführen; neue `test/unit/anzeigeFormate.test.js` (Datum/Zeit-Helfer, Statusnamen)

**Interfaces:**
- Produces: `app.locals.datum(isoString) -> 'TT.MM.JJJJ'` (leer/ungültig → `''`), Zeit mit Datum ohne Millisekunden `TT.MM.JJJJ HH:MM`, bei ausgeschalteter Lokalzeit-Option «… UTC»; `app.locals.statusAnzeige(job) -> { text, farbe }` (lesbare Namen aus `STATUS_LABEL`/`STATUS_ANZEIGE`, für Einreichende formuliert: «Bei Freigabe 1», «Freigegeben», «Abgelehnt» …).

- [ ] **Step 1:** Spec Vorschlag 2 + 7 und Fundstellen lesen. `formatZeitpunkt` gibt ohne Lokalzeit-Option statt rohem ISO «22.12.2026 21:19 UTC» zurück (bestehende Tests anpassen); Helfer `datum()` anlegen; alle in Fundstellen 2–8 genannten Views umstellen; Datumsspalten in Tabellen `text-nowrap`.
- [ ] **Step 2:** Statuscodes in `_spesen_meine_kacheln.ejs`, `_spesen_meine_tabelle.ejs`, `_abgeschlossen_kacheln.ejs`, `_abgeschlossen_table.ejs` über `statusAnzeige` darstellen.
- [ ] **Step 3:** `navigation.js:75` (`trennung` beim Admin-Eintrag «Benachrichtigungen», Fundstelle 1); `auswertung.ejs:165` `text-nowrap` (16); «Meine abgelehnten Jobs» → «Rechnungen» (18); «keinen Text» (19); Anführungszeichen vereinheitlichen auf «…» (20); «Footer-Text» → «Fusszeile», «Hintergrundlauf» → «Automatischer Lauf» (21); `error.ejs` ohne doppelte rote Meldung für 404 (22).
- [ ] **Step 4:** Tests ergänzen/nachführen, Suite und Responsive für die berührten Seiten laufen lassen.
- [ ] **Step 5:** Commit `feat: einheitliche Datums- und Statusanzeige, Textkorrekturen`.

### Task 3: Layoutfehler (Vorschläge 5, 9, 10; Fundstellen 10, 14, 15, 17, 23, 24)

**Files:**
- Modify: `public/css/portal.css`, `views/freigabe2.ejs`, `views/_ansicht_umschalter.ejs`, `views/pool.ejs`, `views/admin/gruppenrechte.ejs`, `views/admin/waehrungen.ejs` (nur Überlauf, vollständiger Umbau folgt in Task 5), `views/_job_kacheln.ejs`, `views/admin/vorgaenge-liste.ejs`, `views/admin/_vorgaenge_kacheln.ejs`
- Test: `test/responsive/seiten.js` nur falls neue Seiten nötig, sonst bestehende Responsive-Läufe

- [ ] **Step 1:** Vorschlag 5: Beleg-Klebeverhalten ab 992 px immer (Bedingung `:has(#aufsplitten-bereich…)` in `portal.css` ~847 entfernen), prüfen, dass der Aufsplitten-Assistent unverändert bleibt.
- [ ] **Step 2:** Vorschlag 9 + Fundstelle 10: `dl.kachel-angaben` (freigabe2.ejs, portal.css ~410) mit `minmax(0, max-content) minmax(0, 1fr)`, `dt` max 11rem, unter 400 px untereinander; Bezeichnung kürzen «Befangen (Freigabe 1)».
- [ ] **Step 3:** Vorschlag 10: Tabelle/Kacheln-Umschalter zeigt bei `auto` den tatsächlich sichtbaren Zustand (Container-Klasse `ansicht-auto`, CSS-Breakpoint wie die Automatik, `aria-pressed` bleibt ehrlich, visuell versteckter Hinweis «automatisch»).
- [ ] **Step 4:** Fundstellen 14, 15 (Gruppenrechte/Währungen am Handy ohne Abschneiden: `.table-responsive` mit sichtbarem Hinweis oder Zeilenumbruch), 4 (Admin Vorgänge Tabelle bei 1280 px nicht breiter als Inhalt), 17 (Titel ohne Lieferant: «Ohne Lieferant» statt «—», nie ein 10-px-Link), 23 (Eckenradien auf eine Skala: Kacheln/Zeilen/Gruppen gleicher Radius, Variable), 24 (Pool: Überschrift/Rahmen für das Formular «Kreditkartenabrechnung», Auswahl nicht 880 px breit).
- [ ] **Step 5:** Suite, Responsive für Seiten «Freigabe 2», «Kontierung», «Aufgaben», «Admin Vorgänge», «Gruppenrechte», «Währungen» (Teilnamen aus `test/responsive/seiten.js`) laufen lassen; Commit `fix: Layout bei Beleg, Freigabe 2, Umschalter, Tabellen`.

### Task 4: Typografie und Druck-Feedback (Vorschläge 8, 14)

**Files:**
- Modify: `public/css/portal.css`
- Test: bestehende Suite + Responsive (keine Überläufe durch fetteren Schnitt)

- [ ] **Step 1:** Vorschlag 8: dreistufige Schriftskala (Seitentitel `letter-spacing:-.02em`, `line-height:1.15`; `h2.h5` und `.card-title` in `.portal-inhalt`: 600 / -.01em / 1.25; `.einst-titel` bleibt dritte Stufe); Zähler neben Überschriften ruhiger (`.abschnitt-zahl` falls im Markup vorhanden, sonst in den betroffenen Views ergänzen).
- [ ] **Step 2:** Vorschlag 14: Druckzustand für klickbare Zeilen/Karten (`.portal-punkt`, `.benachrichtigung-liste .list-group-item`, `.einst-zeile` als `a`/`label`, `.konflikt-wahl`): Hintergrund sofort, Auslaufen .15 s; Skalierung nur ohne reduzierte Bewegung.
- [ ] **Step 3:** Responsive-Lauf aller Seiten (`node test/responsive/run.js`), Suite; Commit `feat: Schriftskala und Druck-Feedback`.

### Task 5: Einstellungslisten-Muster im Admin-Bereich (Vorschlag 3)

**Files:**
- Create: `views/_einst_zeile.ejs` (Partial für Schalter-/Feld-/Auswahlzeile)
- Modify: `views/admin/module-form.ejs`, `views/admin/person-detail.ejs`, `views/admin/wartungsmodus.ejs`, `views/admin/waehrungen.ejs`, `views/admin/erscheinungsbild-form.ejs`, `views/admin/konten-form.ejs`, `views/ferienmodus.ejs`, `public/css/portal.css` (`.einst-zeile-text` u. a.; Kommentar bei `.einst-*` allgemein formulieren)
- Test: bestehende Admin-Integrationstests müssen unverändert grün bleiben (Feldnamen/Werte); neue `test/unit/einstZeilePartial.test.js` (Rendern von Schalter, Feld, Auswahl mit/ohne Hilfstext)

**Interfaces:**
- Produces: Partial `_einst_zeile.ejs` mit `typ: 'schalter'|'feld'|'auswahl'`, `name`, `id`, `label`, `text` (optional), `wert`/`checked`/`optionen`, `disabled`; Schalter-Zellen als `label.einst-zeile` mit mindestens 44 px Klickfläche.

- [ ] **Step 1:** Spec Vorschlag 3 lesen (Markup-Skizze). Partial und Hilfsklassen bauen; `@media`-Verhalten wie «Meine Benachrichtigungen».
- [ ] **Step 2:** Module, Wartungsmodus, Erscheinungsbild, Konto bearbeiten, Ferienmodus umstellen. Währungen: je Währung eine Zeile (EUR · Kurs-Feld · wählbar-Schalter), CHF als feste Zeile ohne Bedienelemente; kein seitliches Scrollen.
- [ ] **Step 3:** Person-Detail «Rechte»: vier Bereiche je `.einst-gruppe` mit Schaltern; bereits über eine Gruppe bestehende Rechte mit Pille «aus Gruppe» und deaktiviertem Schalter (heutige graue Checkbox-Semantik beibehalten: nicht abwählbar, nicht gesendet).
- [ ] **Step 4:** Alle Roundtrip-Tests der betroffenen Admin-Seiten laufen lassen, Responsive-Läufe für die sieben Seiten; Commit `feat: Admin-Einstellungen als gruppierte Einstellungslisten`.

### Task 6: Admin-Übersicht aus der Navigation (Vorschlag 4)

**Files:**
- Modify: `src/services/navigation.js` (Feld `beschreibung` je Admin-Eintrag), `views/admin/dashboard.ejs`, `src/routes/admin/*` (nur falls die Übersicht Daten braucht), `public/css/portal.css`
- Test: neue `test/integration/adminUebersicht.test.js` (Ziel erscheint nur mit Berechtigung; alle Seitenleisten-Ziele erscheinen; Reihenfolge = Seitenleiste)

- [ ] **Step 1:** Spec Vorschlag 4 lesen. Die Übersicht rendert aus denselben Gruppen/Einträgen wie die Seitenleiste mit Rechteprüfung: je Gruppe `.einst-titel` + `.einst-gruppe`, jede Zeile Link mit Symbol, Titel, Kurzbeschreibung, Chevron; vorhandene Statusmarken/Zähler der heutigen Karten bleiben als `.einst-pille` rechts erhalten.
- [ ] **Step 2:** Beschreibungen (ein Satz, Du-Form/neutral) für alle Admin-Ziele in `navigation.js`; die 8 bisher fehlenden Ziele erscheinen jetzt.
- [ ] **Step 3:** Test schreiben, Suite, Responsive «Admin Übersicht»; Commit `feat: Admin-Übersicht aus der Navigation`.

### Task 7: Filter, Knopf-Hierarchie, Spesen-Positionen (Vorschläge 11, 12, 13)

**Files:**
- Modify: `views/admin/audit-log.ejs`, `views/admin/vorgaenge-liste.ejs`, `views/admin/export-uebersicht.ejs`, `public/css/portal.css`, `views/admin/konten-liste.ejs`, `views/admin/personen-liste.ejs` (bzw. Dateiname laut Spec), `views/admin/konten-form.ejs`, `views/spesen-neu.ejs`, `public/js/portal.js` (oder die vorhandene Spesen-JS-Datei)
- Test: bestehende Tests, neue `test/unit/spesenPositionen.test.js` nur falls Logik (Summenberechnung) im JS testbar ist; sonst Verhaltenstest-Szenario in `test/verhalten/` ergänzen

- [ ] **Step 1:** Vorschlag 11: `.filterzeile` unter 576 px in `<details class="filter-klappe">` mit Zusammenfassung «Filter · N aktiv», ab 576 px offen (CSS/JS ohne Inline-Skript); Audit-Log, Admin Vorgänge, Export.
- [ ] **Step 2:** Vorschlag 13: Knopfregel festlegen (primär / Zeilenaktion `btn-outline-primary btn-sm` / neutral `btn-outline-secondary` / destruktiv nicht in Listenzeilen); Konten: «Deaktivieren» wandert in eine eigene Gruppe «Konto deaktivieren» auf der Bearbeiten-Seite (Route/Formular bleiben, Rückfrage bleibt), Filter wie bei Personen (Knöpfe mit Zählern). Regel kurz in `docs/admin-bereich.md` (oder `docs/code-landkarte.md`) notieren.
- [ ] **Step 3:** Vorschlag 12: Spesen-Positionen als Kasten mit Kopf «Position N», leises ✕ (Bestätigung nur bei Daten), laufendes «Total CHF …» (`tabular-nums`), sanftes Einblenden neuer Positionen (nur Opazität bei reduzierter Bewegung), Fokus ins erste Feld. Server-seitige Verarbeitung/Feldnamen unverändert.
- [ ] **Step 4:** Suite, `npm run test:verhalten` falls Spesen-Szenarien betroffen, Responsive «Spesen einreichen», «Admin Konten», «Audit-Log»; Commit `feat: Filter einklappbar, einheitliche Knöpfe, Spesen-Positionen`.

### Task 8: «Meine Benachrichtigungen» ohne doppelte Auswahl (Rückmeldung des Nutzers)

**Problem (Nutzer):** Mit aktivem Chat steht oben die alte Mail-Auswahl («Mail: Wie oft?» als Radio-Liste, eigenes Formular `POST /`) und darunter «Zusammenfassung Mail/Chat» mit Uhrzeit/Wochentag: verwirrend, was was bewirkt. Es muss genau EINE Stelle je Kanal für «Wie oft» geben, und Uhrzeit/Wochentag erscheinen nur, wenn sie wirken.

**Files:**
- Modify: `src/routes/meineBenachrichtigungen.js`, `views/meine-benachrichtigungen.ejs`, `public/css/portal.css`
- Test: `test/integration/meineBenachrichtigungenChat.test.js`, `test/integration/meineBenachrichtigungen.test.js` (nachführen), ggf. `test/responsive/server.js` unverändert

**Entscheid (verbindlich):**
- Ist der Chat NICHT verfügbar (`chat === null`), bleibt die Seite exakt wie heute (Radio-Liste, `POST /`).
- Ist der Chat verfügbar, gibt es nur EIN Formular (`POST /meine-benachrichtigungen/kanaele`). Die obere Radio-Karte entfällt. Aufbau: (1) «Wohin soll was kommen?» (Schalter Mail/Chat je Bereich), (2) «Wie oft? · Mail» und (3) «Wie oft? · Chat» je als Gruppe mit Auswahl «Wie oft» (Standard der Gemeinde (<Bezeichnung>) / Sofort / Täglich / Wöchentlich), darunter Zeilen «Uhrzeit» und «Wochentag», die NUR sichtbar sind, wenn die Auswahl «Täglich» oder «Wöchentlich» ist (bzw. «Standard», wenn der Gemeindestandard täglich/wöchentlich ist), (4) «Ruhezeit im Chat». Ein Speichern-Knopf unten. Der Chat-Status/Aktivieren-Block bleibt als eigene kleine Gruppe über «Wohin?».
- Die Auswahl «Wie oft» für Mail heisst `name="benachrichtigung"` mit den Werten `standard|sofort|taeglich|woechentlich` (wie bisher in `POST /`), die für Chat weiter `chat_taktung`. `POST /kanaele` speichert die Mail-Taktung über dieselbe Logik wie `POST /` (gemeinsame Funktion extrahieren: `setzeBenachrichtigung` + `setzeKanalTakt('mail')` in einer Transaktion, Uhrzeit/Wochentag aus dem Formular statt des alten Wertes) und stellt bei Wechsel auf «sofort» Wartendes sofort zu (`stelleWartendeSofortZu`, Redirect mit `zugestellt=`/`flushFehler=1` wie in `POST /`).
- Sichtbarkeit ohne JavaScript per CSS: `.einst-gruppe:has(option[value="sofort"]:checked, option[data-sofort]:checked) .einst-zeile-zeit { display: none; }`; die Option «Standard» trägt `data-sofort`, wenn der Gemeindestandard «sofort» ist. Zeilen sind per Server-Rendering im Ausgangszustand korrekt, `:has` hält sie live aktuell. (Verborgene Felder werden trotzdem gesendet und gespeichert; das ist gewollt, sie bleiben erhalten.)
- Erklärungstexte unter den Gruppen, knapp und konkret (Du-Form): Mail: «Sofort: jede Nachricht einzeln. Täglich oder Wöchentlich: eine Zusammenfassung zur gewählten Zeit. Erinnerungen, Eskalationen und Sicherheitsmeldungen kommen immer sofort.» Chat analog, plus «Zeiten in der Ruhezeit warten bis zu deren Ende». Der Hinweis «Standard verwenden (…)» steht im Auswahltext. Die bestehenden Hinweise (geteilte Adresse, `zeigeHinweis`, keine Adresse) bleiben oben als `alert`.
- Validierung: ungültiger Wert für `benachrichtigung` → 422 wie `POST /`; ein fehlender Wert (alte Clients) lässt die Mail-Taktung unverändert.

- [ ] **Step 1:** Tests zuerst: (a) Chat verfügbar → Seite hat genau ein Feld `name="benachrichtigung"` (Auswahl, kein Radio), kein zweites Mail-Taktungsfeld, keine Radio-Karte; (b) Speichern über `/kanaele` mit `benachrichtigung=taeglich` setzt `personen.benachrichtigung` und `person_kanal_takt` (mail) gleich, `mail_uhrzeit` bleibt erhalten/wird gesetzt; (c) Wechsel auf `sofort` stellt wartende Digest-Mails sofort zu; (d) 422 bei ungültigem Wert, Eingabe bleibt erhalten; (e) Chat nicht verfügbar → Seite unverändert (bestehende Tests).
- [ ] **Step 2:** Route: gemeinsame Funktion für die Mail-Taktung, `POST /kanaele` erweitern; View umbauen (siehe Entscheid); CSS für `.einst-zeile-zeit`-Sichtbarkeit.
- [ ] **Step 3:** Bestehende Tests nachführen (u. a. die Prüfung `doesNotMatch name="mail_taktung"` in meineBenachrichtigungenChat.test.js entfällt bzw. wird durch (a) ersetzt), Suite und `node test/responsive/run.js --seite="Meine Benachrichtigungen"` (hell/dunkel, 0 Verstösse). Screenshot der Seite prüfen (Server per `starteResponsiveServer`; Dora hat aktiven Chat).
- [ ] **Step 4:** Commit `feat: Meine Benachrichtigungen mit einer Auswahl je Kanal`.

---

### Task 9: Dokumentation, Version 1.4.22, Gesamtprüfung

**Files:**
- Modify: `package.json`, `package-lock.json`, Fusszeilen-Version (alle Fundstellen von «1.4.21» ausser historischen Einträgen in `CHANGELOG.md` und `docs/releases/`), `CHANGELOG.md`, `README.md` (Versionsangabe), `docs/README.md` (Release-Tabelle), neue `docs/releases/v1.4.22.md`, betroffene Doku (`docs/admin-bereich.md`, `docs/code-landkarte.md`)

- [ ] **Step 1:** Version auf `1.4.22` überall heben (kein Tag setzen, kein Push).
- [ ] **Step 2:** `CHANGELOG.md` und `docs/releases/v1.4.22.md`: sichtbare Änderungen (Akzentfarbe dunkel, Datums-/Statusanzeige, Layoutkorrekturen, Schriftskala, Einstellungslisten im Admin, Admin-Übersicht, Filter einklappbar, Spesen-Positionen, Knopfregel); «Keine Migration, keine neuen Umgebungsvariablen».
- [ ] **Step 3:** Voller Lauf: Suite, `npm run test:responsive`, `npm run test:verhalten`; alles grün.
- [ ] **Step 4:** Commit `docs: Version 1.4.22`.
