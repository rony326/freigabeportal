# Design-Durchgang Freigabeportal (apple-design), Stand 22.12.2026 – v1.4.21

Grundlage: 234 Bildausschnitte von 42 Seiten aus `test/responsive/seiten.js` (390 px hell, 390 px dunkel, 12 Seiten zusätzlich 1280 px hell; Demo-Instanz `starteResponsiveServer`, locale de-CH).
Bilder: `/tmp/claude-1000/s/378379432083/scratchpad/durchgang/bilder/<variante>-<seite>-<nr>.jpg` (z. B. `390d-spesen-einreichen-2.jpg` = 390 px dunkel, 2. Ausschnitt). Skript: `/tmp/claude-1000/s/378379432083/scratchpad/durchgang/shots.mjs`.
Code gelesen: `public/css/portal.css` (ganz), `views/_brand_styles.ejs`, `views/_seite_anfang.ejs`, `public/js/portal.js`, `src/services/navigation.js`, `src/services/auditLog.js` und die unten genannten Views.

Nicht erneut vorgeschlagen (bereits umgesetzt): die 14 Punkte des Durchgangs vom 06.11.2026 (Sendestatus mit Spinner, Fehler am Feld, Ablehnen-Rückfrage, keine alert/confirm-Dialoge, «Weitere Aktionen», Entscheidungsblock in Freigabe 2, Anzahl+Betrag, SVG-Symbole, Farbmodus System, klebender Kopf mit Material, PDF-Rahmen, Antippen/Kacheln), die Shell mit Seitenleiste und der Tabelle/Kacheln-Umschalter.

Hinweis zu den Bildern: «Choose File / No file chosen» und «mm/dd/yyyy» kommen von der englischen UI-Sprache des Headless-Chromium und sind **kein** Befund.

---

## (a) Was bereits sehr gut ist

- **«Meine Benachrichtigungen»** (`390h-meine-benachrichtigungen-1…3`): klare Gruppen mit Versalien-Titel, Erklärung unter der Gruppe, Schalter rechts, 48-px-Zeilen. Genau das iOS-Einstellungs-Muster, und es funktioniert auch dunkel.
- **Klebender Kopf ab 992 px** mit `backdrop-filter`, sauber abgesichert für `prefers-reduced-transparency` und `prefers-contrast: more` (`portal.css:497–519`).
- **Bewegung mit Bedacht**: Druck-Feedback `scale(.97)` nur bei Touch und ohne reduzierte Bewegung (`portal.css:924–933`), der Vorschau-Dialog öffnet mit `@starting-style` und hat eine eigene Variante für reduzierte Bewegung (`:936–951`), der Farbwechsel ist weich und ohne Bewegung (`:915`).
- **Ziffern mit fester Breite** (`tabular-nums`) bei `.betrag`, `.zeitpunkt` und `.beleg-nr` (`portal.css:918`). Beträge sind in Tabellen rechtsbündig (`_job_table.ejs:28`).
- **Befangenheitsfrage** als zwei grosse Wahlkarten (`_konflikt_frage`), **Entscheidungsblock** mit grossem Betrag in Freigabe 2, **Auswertung** mit ruhigen Kennzahlkacheln (`1280h-auswertung-1`).
- **Touch-Ziele** von mindestens 44 px durchgehend, Leer-Zustände (`.leerzustand`) und eine Fehlerseite mit klarem Ausweg («Zu meinen Aufgaben», `390h-fehlerseite-404-1`).

---

## (b) Priorisierte Vorschläge (14)

### 1. Markenfarbe im Dunkelmodus: Links, Schalter und Auswahl sind kaum sichtbar
- **Wirkung:** hoch · **Aufwand:** S
- **Seiten:** alle im Dunkelmodus, deutlich in `390d-spesen-einreichen-2` (Fusszeile «GitHub», «v1.4.21»), `390d-admin-vorgange-2` (Lieferanten-Links), `390d-meine-benachrichtigungen-2` (eingeschaltete Schalter), `390d-kontierung-2` (gewählte Befangenheitskarte «Nein, kein Bezug»)
- **Dateien:** `views/_brand_styles.ejs` (`a { color: var(--brand-primary); }` gilt ohne Ausnahme für den Dunkelmodus), `portal.css:1166` (`.konflikt-wahl:has(input:checked)`)
- **Vorschlag:** einen Akzent-Token einführen, den der Dunkelmodus aufhellt. Für `.btn-outline-primary` macht ihr das schon (`color-mix(... 30%, #fff)`). Dasselbe soll für Links, `.form-check-input:checked`, die `.konflikt-wahl`-Auswahl und `.portal-punkt.aktiv .portal-symbol` gelten.
  ```css
  :root { --akzent: var(--brand-primary); }
  :root[data-theme="dunkel"] { --akzent: color-mix(in srgb, var(--brand-primary) 30%, #fff); }
  /* + dieselbe @media (prefers-color-scheme: dark)-Variante wie bei den Knöpfen */
  a { color: var(--akzent); }
  .form-check-input:checked { background-color: var(--akzent); border-color: var(--akzent); }
  .konflikt-wahl:has(input:checked) { border-color: var(--akzent); }
  ```
  Im Responsive-Test zusätzlich eine Kontrastprüfung für `a` und `:checked` ergänzen (heute prüft er nur farbige Tabellenzeilen).
- **Begründung:** Craft (Farben, die sich an Hell und Dunkel anpassen). Bei «Familiarity» bedeutet ein Schalter «an» nur dann etwas, wenn man den Zustand auch sieht. Der heutige Kontrast der Markenfarbe auf `#1a1a1a` liegt bei rund 1,6:1 (so schreibt es der Kommentar in `_brand_styles.ejs` selbst).

### 2. Eine einzige Datums- und Zeitdarstellung (keine rohen ISO-Werte mehr)
- **Wirkung:** hoch · **Aufwand:** S
- **Seiten:** Freigabe 2, Kontierung, Abgelehnt und Spesen-Freigabe 1 (Audit-Log-Karte: «2026-12-22T21:19:01.936Z», `1280h-freigabe-2-2`), Vorgang ansehen («Eingang / seit 2026-12-22T21:19:01.862Z / …», `390h-vorgang-ansehen-1`), Admin Vorgänge (Spalte «Eingang / seit» bricht als «2026-/12-12» um, `1280h-admin-vorgange-1`), Globales Audit-Log (`390h-admin-audit-log-2`)
- **Dateien:** siehe Liste in (c). Ursache: `formatZeitpunkt()` gibt ohne die Lokalzeit-Option ISO-Text zurück (`src/services/auditLog.js:56`). Dazu kommen Views mit `.slice(0, 10)` oder Rohwerten.
- **Vorschlag:** In allen Views `_zeitpunkt.ejs` bzw. ein neues `_datum.ejs` (TT.MM.JJJJ) verwenden. Ist die Lokalzeit-Option aus, «22.12.2026 21:19 UTC» anzeigen statt ISO-Text. Datumsspalten in Tabellen bekommen `text-nowrap`.
- **Begründung:** Familiarity und Konsistenz. Auf derselben Karte steht der Kommentar mit «22.12.2026 22:19» direkt unter dem Audit-Eintrag mit ISO-Zeit. Wer zwei Schreibweisen sieht, nimmt zwei Bedeutungen an.

### 3. Das Einstellungslisten-Muster auf die Admin-Einstellungen übertragen
- **Wirkung:** hoch · **Aufwand:** M (je Seite S)
- **Seiten und Bilder:** Admin → Module (`1280h-admin-module-1/2`, `390h-admin-module-1`: Checkboxen mit Textblöcken, `col-lg-6`), Person-Detail «Rechte» (`1280h-admin-person-detail-1/2`: 26 nackte Checkboxen), Wartungsmodus (`390h-admin-wartungsmodus-1`), Währungen (`390h-admin-wahrungen-1`: Tabelle läuft rechts aus dem Bild), Ferienmodus (`390h-ferienmodus-1`), Erscheinungsbild (`390h-admin-erscheinungsbild-1/2`), Admin-Benachrichtigungen Block «1 Wann» (`1280h-admin-benachrichtigungen-1`), Admin-Konto bearbeiten (`390h-admin-konto-bearbeiten-1`)
- **Dateien:** `views/admin/module-form.ejs`, `person-detail.ejs`, `wartungsmodus.ejs`, `waehrungen.ejs`, `erscheinungsbild-form.ejs`, `konten-form.ejs`, `views/ferienmodus.ejs`, `portal.css:548–572`
- **Vorschlag:**
  - Module: Jede Option wird eine `.einst-zeile` mit Schalter rechts. Die Erklärung bekommt eine eigene kleine Zeile (neue Klasse `.einst-zeile-text`) oder steht als `.einst-fuss`. Gruppen: «Module» (Spesen, Kreditkarten, Rapporte), «Prüfungen» (Strikte Freigeber-1-Prüfung), «Anzeige» (Audit-Zeit lokal, «länger offen ab … Tage» als Feld `.einst-feld-schmal` mit Einheit).
  ```html
  <h2 class="einst-titel">Module</h2>
  <div class="einst-gruppe">
    <label class="einst-zeile" for="spesenAktiv">
      <span class="einst-name">Spesen<span class="einst-zeile-text">Spesen einreichen im Menü, neue Einreichungen möglich</span></span>
      <span class="form-check form-switch einst-schalter"><input class="form-check-input" type="checkbox" role="switch" id="spesenAktiv" name="spesenAktiv" value="1" checked></span>
    </label>
    …
  </div>
  <p class="einst-fuss">Laufende Vorgänge laufen unverändert zu Ende, auch wenn ein Modul ausgeschaltet wird.</p>
  ```
  ```css
  .einst-zeile-text { display: block; font-size: .85rem; color: var(--bs-secondary-color); margin-top: .1rem; }
  label.einst-zeile { cursor: pointer; }
  ```
  - Person-Detail «Rechte»: Die vier Bereiche (Vorgänge, Stammdaten, Einstellungen, Betrieb) werden je eine `.einst-gruppe` mit Schaltern. Über die Gruppe rechts kommt «aus Gruppe» als `.einst-pille`, wenn das Recht schon über eine Gruppe besteht (heute: graue Checkbox).
  - Wartungsmodus: Eine Gruppe mit «Zustand» (Pille Normalbetrieb/Wartung) und «Hinweis» (Feld). Die lange Erklärung kommt als `.einst-fuss` unter die Gruppe.
  - Währungen: Jede Währung ist eine Zeile «EUR · Kurs [0.9350] · wählbar [Schalter]», CHF als feste Zeile ohne Bedienelemente. Damit verschwindet das seitliche Scrollen.
  - Erscheinungsbild: die Gruppen «Farben» (Farbfelder rechts), «Logo», «Texte».
  - Konto bearbeiten: die Gruppen «Konto» (Nummer, Bezeichnung, Buchungsart) und «Freigabe» (Freigeber 1 / Stellvertretung 1 / Freigeber 2 / Stellvertretung 2, Auswahl rechts).
  - Die gemeinsamen Teile kommen in ein Partial `views/_einst_zeile.ejs` (Schalter / Feld / Auswahl). Den Kommentar in `portal.css:548` («Meine Benachrichtigungen») verallgemeinern.
  - **Nicht** umbauen: Kontierung und Spesen einreichen (siehe d).
- **Begründung:** Familiarity und Konsistenz (gleiche Dinge sehen gleich aus) sowie Simplicity (Hierarchie durch Gruppierung statt Fliesstext). Der Nutzer hat das Muster auf «Meine Benachrichtigungen» ausdrücklich gelobt.

### 4. Admin-Übersicht als gruppierte Liste aus `navigation.js`
- **Wirkung:** hoch · **Aufwand:** S
- **Seite:** Admin Übersicht (`390h-admin-ubersicht-1…3`): 17 gleich gewichtete Karten, ohne Symbol und ohne Gruppen. Die Reihenfolge weicht von der Seitenleiste ab.
- **Datei:** `views/admin/dashboard.ejs` (Karten von Hand geschrieben). Es fehlen 8 Ziele, die in `src/services/navigation.js:60–90` stehen: Export-Übersicht, Budgets, Währungen, Ersteinrichtung, Gruppenrechte, Datei-Quarantäne, Testmodus, Wartungsmodus.
- **Vorschlag:** Die Übersicht aus denselben Gruppen wie die Seitenleiste rendern (`baue(ADMIN, …)` mit Rechteprüfung): je Gruppe eine `.einst-titel` + `.einst-gruppe`, jede Zeile als Link mit Symbol, Titel, Kurzbeschreibung und Chevron (›). Statusmarken wie «Status: Warnung» oder Zähler stehen rechts als `.einst-pille`. Die Beschreibungen kommen als Feld `beschreibung` in `navigation.js`.
- **Begründung:** Wegfindung (Wo kann ich hin? Was ist dort?) und Spatial Consistency: Dieselben Ziele stehen in derselben Reihenfolge an beiden Orten. Zugleich «Simplicity statt Minimalismus»: weniger Fläche, mehr Information.

### 5. Der Beleg bleibt neben dem Formular stehen (Kontierung, Freigabe 2, Spesen-Freigabe 1)
- **Wirkung:** hoch · **Aufwand:** S
- **Seiten:** `1280h-kontierung-1…3`, `1280h-freigabe-2-1/2`: Das PDF endet bei rund 1150 px, darunter bleiben rund 1300 px Weissraum, während man die Pflichtfelder und Knöpfe ausfüllt. Beim Prüfen von Betrag oder IBAN ist der Beleg dann nicht mehr sichtbar.
- **Datei:** `portal.css:847–856`: Klebeverhalten und Höhe gibt es schon, aber nur bei offenem Aufsplitten-Assistenten.
- **Vorschlag:** Die Bedingung `:has(#aufsplitten-bereich:not(.d-none))` weglassen, also immer ab 992 px auf `.beleg-umschalter`:
  ```css
  @media (min-width: 992px) {
    .beleg-umschalter .beleg-umschalter-beleg > .d-lg-block { position: sticky; top: calc(var(--portal-oben-hoehe, 0px) + 1rem); }
    .beleg-umschalter .pdf-preview { height: min(85vh, calc(100vh - var(--portal-oben-hoehe, 0px) - 7rem)) !important; }
  }
  ```
- **Begründung:** Grouping & Mapping (das Bedienelement steht neben dem, was es betrifft) und Direktheit: Das Vier-Augen-Prinzip lebt vom Vergleich zwischen Beleg und Feld.

### 6. Leere Checkboxen und ausgeschaltete Schalter sichtbar machen (hell)
- **Wirkung:** hoch · **Aufwand:** S
- **Seiten:** Gruppenrechte (`390h-admin-gruppenrechte-1/2`: leere Kästchen fast unsichtbar), Person-Detail (`1280h-admin-person-detail-1`), Module «Strikte Freigeber1-Prüfung» (`1280h-admin-module-1`), Chat-Schalter in «Meine Benachrichtigungen» (`390h-meine-benachrichtigungen-2`)
- **Datei:** Es gibt keine Regel für den Rand: Bootstrap-Standard `--bs-border-color` (#dee2e6) auf Weiss ergibt rund 1,3:1 (WCAG 1.4.11 verlangt 3:1 für Bedienelemente).
- **Vorschlag:**
  ```css
  .form-check-input { border-color: color-mix(in srgb, var(--bs-body-color) 45%, transparent); }
  .form-switch .form-check-input:not(:checked) { background-image: …Knopf in derselben Farbe…; }
  ```
- **Begründung:** Craft und Barrierefreiheit (`prefers-contrast` ist nur ein Teil davon). Ein Zustand, den man nicht sieht, ist keine Rückmeldung.

### 7. Lesbare Statusnamen statt interner Codes
- **Wirkung:** mittel · **Aufwand:** S
- **Seiten:** Meine Spesen (`390h-meine-spesen-1`: Marke «zugewiesen»), Abgeschlossene Rechnungen (Kacheln/Tabelle)
- **Dateien:** `views/_spesen_meine_kacheln.ejs:13`, `_spesen_meine_tabelle.ejs:15`, `_abgeschlossen_kacheln.ejs:8`, `_abgeschlossen_table.ejs:11`. Eine Zuordnung gibt es schon: `STATUS_LABEL` in `src/services/vorgaengeUebersicht.js:189` und `STATUS_ANZEIGE` in `exportUebersicht.js`.
- **Vorschlag:** Die eine Zuordnung über `app.locals` (`statusAnzeige(job)`) anbieten, für Einreichende formuliert («Bei Freigabe 1», «Freigegeben», «Abgelehnt»), mit Farbtönen wie bei `.einst-pille-*`.
- **Begründung:** «Direct, specific labels»; Simplicity: Für Einreichende heisst «zugewiesen» nichts.

### 8. Typografische Hierarchie der Abschnittsüberschriften
- **Wirkung:** mittel · **Aufwand:** S
- **Seiten:** Aufgaben («Pool 1», «Meine offenen Kontierungen 2» in normalem Schnitt, kaum stärker als der Fliesstext: `1280h-aufgaben-anna-1/2`), Kartentitel «Audit-Log», «Rückfragen und Kommentare», «Ferienmodus setzen»
- **Dateien:** 140× `<h2 class="h5">` in den Views (Bootstrap: 1.25rem/500), dazu 27× `card-title`, ohne eigene Regel. Nur `.seitenkopf-titel` hat Tracking (`portal.css:265–279`).
- **Vorschlag:** Eine dreistufige Schriftskala als Klassen:
  ```css
  .seitenkopf-titel { letter-spacing: -.02em; line-height: 1.15; }           /* 1.75rem / 600 */
  .portal-inhalt h2.h5, .portal-inhalt .card-title { font-weight: 600; letter-spacing: -.01em; line-height: 1.25; }
  .abschnitt-zahl { font-weight: 500; }                                        /* Zahl ruhiger als Titel */
  ```
  `.einst-titel` (Versalien, +.04em) bleibt die dritte Stufe für Gruppen.
- **Begründung:** Typografie: Hierarchie entsteht aus Gewicht, Grösse und Zeilenabstand zusammen, und grosse Schrift braucht negatives Tracking.

### 9. Freigabe-2-Angaben am Handy nicht zusammendrücken
- **Wirkung:** mittel · **Aufwand:** S
- **Seite:** Freigabe 2 bei 390 px (`390h-freigabe-2-2`): Die Wertspalte ist rund 90 px schmal, daraus wird «Rechnung / zur / Freigabe / 2.pdf» und «2026-12- / 31». Schuld ist die Bezeichnung «Interessenskonflikt Freigeber 1», die die erste Spalte breit macht.
- **Dateien:** `views/freigabe2.ejs:31–46` (`dl.kachel-angaben`), `portal.css:410–421`
- **Vorschlag:** `grid-template-columns: minmax(0, max-content) minmax(0, 1fr)` und `dt { max-width: 11rem }`. Unter 400 px `dt` und `dd` untereinander stellen. Die Bezeichnung kürzen: «Befangen (Freigabe 1)».
- **Begründung:** Craft (Layouts, die bei schmaler Breite nicht brechen) und Lesbarkeit der entscheidenden Angaben vor der Freigabe.

### 10. Tabelle/Kacheln-Umschalter zeigt im Automatik-Modus keinen Zustand
- **Wirkung:** mittel · **Aufwand:** S
- **Seiten:** Aufgaben 390 px (Kacheln sichtbar, kein Knopf gedrückt: `390h-aufgaben-anna-1`), Admin Vorgänge 1280 px (Tabelle sichtbar, kein Knopf gedrückt: `1280h-admin-vorgange-1`), Meine Spesen, Kreditkarte
- **Datei:** `views/_ansicht_umschalter.ejs:3–6` (`aktuell = 'auto'` → beide `aria-pressed="false"`). Steht schon als «parked polish» im Memory.
- **Vorschlag:** Bei `auto` dem Container die Klasse `ansicht-auto` geben und den tatsächlich gezeigten Knopf per CSS-Breakpoint hervorheben (dieselbe Grenze wie die Automatik). Für Screenreader zusätzlich einen visuell versteckten Hinweis «automatisch».
- **Begründung:** Feedback, Art «Status»: Der aktuelle Zustand muss sichtbar sein.

### 11. Filter am Handy einklappen (Audit-Log, Vorgänge, Export)
- **Wirkung:** mittel · **Aufwand:** M
- **Seiten:** Globales Audit-Log 390 px (`390h-admin-audit-log-1`: 7 Felder, «Filtern» erst bei rund 1100 px; der Inhalt beginnt erst auf dem zweiten Bildschirm), Admin Vorgänge
- **Dateien:** `views/admin/audit-log.ejs`, `vorgaenge-liste.ejs`, `export-uebersicht.ejs`, `.filterzeile` in `portal.css:291–314`
- **Vorschlag:** Unter 576 px die `.filterzeile` in `<details class="filter-klappe"><summary>Filter · 2 aktiv</summary>…</details>` packen, ab 576 px immer offen. Der Zusammenfassungstext nennt die aktiven Filter. Gleichzeitig die Bezeichnung «Hintergrundlauf» (`audit-log.ejs:19`) verständlich machen («Automatischer Lauf»).
- **Begründung:** Simplicity: zuerst der häufige Weg, die Optionen eine Ebene tiefer. Wegfindung: Der Inhalt ist das Ziel.

### 12. Spesen einreichen: nummerierte Positionen und laufende Summe
- **Wirkung:** mittel · **Aufwand:** M
- **Seite:** `1280h-spesen-einreichen-1`, `390d-spesen-einreichen-1/2`: Die Positionen trennt nur eine `<hr>`. Es gibt keine Nummer und keine Gesamtsumme, und «Entfernen» steht in Rot gleich gross neben dem Beleg.
- **Dateien:** `views/spesen-neu.ejs`, `public/js/portal.js` (Positionen hinzufügen)
- **Vorschlag:** Jede Position als Kasten (Radius wie `.einst-gruppe`) mit Kopf «Position 1» und rechts einem leisen ✕ (`btn-link`, Bestätigung nur, wenn die Position Daten enthält). Unter den Positionen eine Zeile «Total CHF 85.15» (`tabular-nums`, rechtsbündig), die beim Tippen mitläuft. Eine neue Position erscheint mit einem kurzen Einblenden (Höhe/Opazität, bei `prefers-reduced-motion` nur Opazität) und bekommt den Fokus im ersten Feld.
- **Begründung:** Feedback «während» der Eingabe statt erst am Ende (Response). Grouping (Proximity). Die Summe ist der zusätzliche Kontext, der die Aufgabe vereinfacht (Simplicity).

### 13. Knopf-Hierarchie vereinheitlichen
- **Wirkung:** mittel · **Aufwand:** S
- **Beobachtung:** Dieselbe Zeilenaktion sieht je nach Seite anders aus: Konten «Bearbeiten» ist grau `btn-outline-secondary` (`konten-liste.ejs:47`), Personen «Rechte bearbeiten» ist `btn-outline-primary` (`1280h-admin-personen-1`). In jeder Kontozeile steht ein rotes «Deaktivieren» gleich gross neben «Bearbeiten» (`1280h-admin-konten-1`, `konten-liste.ejs:49–51`). Auch der Filter ist uneinheitlich: Konten hat «Auch inaktive Konten anzeigen» als Link, Personen hat Filterknöpfe mit Zählern.
- **Vorschlag:** Eine Regel festlegen und in `docs/` notieren: *primär* = eine Hauptaktion je Seite; *Zeilenaktion* = `btn-outline-primary btn-sm`; *zurück/neutral* = `btn-outline-secondary`; *destruktiv* = nicht in Listenzeilen, sondern auf der Bearbeiten-Seite unten in einer eigenen Gruppe «Konto deaktivieren». Den Konten-Filter als dieselben Filterknöpfe wie bei Personen bauen («Aktiv 2 · Inaktiv 0»).
- **Begründung:** Familiarity («Dinge, die gleich aussehen, verhalten sich gleich») und Agency/Forgiveness (Destruktives nicht neben die häufigste Aktion stellen).

### 14. Druck-Feedback und Auswahlzustand für Zeilen und Karten (auch mit Maus)
- **Wirkung:** gering · **Aufwand:** S
- **Beobachtung:** `:active`-Feedback gibt es nur für `.btn` und `.kachel-klickbar` und nur bei `pointer: coarse` (`portal.css:924–929`). Klickbare Zeilen wie `.portal-punkt`, `.benachrichtigung-liste .list-group-item`, `.konflikt-wahl`, das künftige `label.einst-zeile` und die Admin-Übersichtszeilen (Vorschlag 4) haben keinen Druckzustand. Mit der Maus gibt es nur das Bootstrap-Standardverhalten.
- **Vorschlag:**
  ```css
  .portal-punkt:active, .einst-zeile:is(a, label):active, .benachrichtigung-liste .list-group-item:active { background: var(--bs-secondary-bg); }
  @media (prefers-reduced-motion: no-preference) { .konflikt-wahl:active { transform: scale(.985); transition: transform .1s ease-out; } }
  ```
  Die Hintergrundfarbe sofort setzen (ohne Übergang beim Drücken) und erst beim Loslassen in .15 s auslaufen lassen.
- **Begründung:** Response: Rückmeldung beim Drücken, nicht erst beim Loslassen.

---

## (c) Fundstellen: echte Fehler und Inkonsistenzen

| # | Befund | Fundstelle | Bild |
|---|---|---|---|
| 1 | Aktiver Admin-Punkt «Benachrichtigungen» bricht als «Benachrichtigunge / n» um: Beim Admin-Eintrag fehlt `trennung` (der Portal-Eintrag hat sie) | `src/services/navigation.js:75` (vgl. `:52`) | `1280h-admin-benachrichtigungen-1` |
| 2 | Audit-Log-Karte zeigt ISO-Zeit mit Millisekunden | `views/_audit_log.ejs:11` (`eintrag.zeitpunkt`), Quelle `src/services/auditLog.js:56` | `1280h-freigabe-2-2`, `390h-freigabe-2-2` |
| 3 | Vorgang ansehen: «Eingang / seit» roh im ISO-Format | `views/vorgang-ansehen.ejs:17` | `390h-vorgang-ansehen-1` |
| 4 | Admin Vorgänge: ISO-Datum, bricht in der Spalte um; die Tabelle ist bei 1280 px breiter als der Inhalt (letzte Spalte «Voraussichtlich Freigabe 2» abgeschnitten) | `views/admin/vorgaenge-liste.ejs:56,61`, `_vorgaenge_kacheln.ejs:17–18` | `1280h-admin-vorgange-1`, `390d-admin-vorgange-2` |
| 5 | Globales Audit-Log: ISO-Zeit mit Millisekunden, die Spalte «Objekt» ist am Handy abgeschnitten | `views/admin/audit-log.ejs`, `auditLog.js:56` | `390h-admin-audit-log-2` |
| 6 | Zahlungsziel als «2026-12-31» | `views/freigabe2.ejs:43`, `admin/altfall-entscheiden.ejs:18`, `admin/export-beleg.ejs:21` | `1280h-freigabe-2-1`, `390h-freigabe-2-2` |
| 7 | Weitere `.slice(0, 10)`-Datumsangaben im ISO-Format | `admin/_person_hinweise.ejs:4`, `_kk_beleg_status.ejs:3`, `admin/vorgang-detail.ejs:46`, `admin/waehrungen.ejs:19` | – |
| 8 | Kreditkarte «Meine offenen Belege»: Kaufdatum «2026-12-22» | `views/_kk_beleg_kacheln.ejs:15` | `390h-kreditkarte-2` |
| 9 | Interne Statuscodes sichtbar («zugewiesen») | `_spesen_meine_kacheln.ejs:13`, `_spesen_meine_tabelle.ejs:15`, `_abgeschlossen_kacheln.ejs:8`, `_abgeschlossen_table.ejs:11` | `390h-meine-spesen-1` |
| 10 | Freigabe 2 am Handy: Wertspalte rund 90 px schmal, Dateiname und Datum brechen Wort für Wort um | `views/freigabe2.ejs:31–46`, `portal.css:410` | `390h-freigabe-2-2` |
| 11 | Dunkelmodus: Links in Markenfarbe kaum lesbar (Fusszeile, Lieferanten-Links, «Budgets bearbeiten») | `views/_brand_styles.ejs` (`a { color: var(--brand-primary) }`) | `390d-spesen-einreichen-2`, `390d-admin-vorgange-2` |
| 12 | Dunkelmodus: Eingeschaltete Schalter (Markenfarbe) kaum von ausgeschalteten zu unterscheiden | Bootstrap `:checked` mit `--bs-primary` = Marke | `390d-meine-benachrichtigungen-2` |
| 13 | Hell: Leere Checkboxen kaum sichtbar (rund 1,3:1) | Bootstrap `.form-check-input`, keine Regel in `portal.css` | `390h-admin-gruppenrechte-1/2`, `1280h-admin-person-detail-1` |
| 14 | Gruppenrechte am Handy: Spalte «Manager» abgeschnitten (seitliches Scrollen ohne Hinweis) | `views/admin/gruppenrechte.ejs` | `390h-admin-gruppenrechte-1` |
| 15 | Währungen am Handy: Spalte «wählbar» abgeschnitten | `views/admin/waehrungen.ejs` | `390h-admin-wahrungen-1` |
| 16 | Auswertung: «10 Tage» bricht in der Spalte «Älteste» um | `views/auswertung.ejs:165` (Zelle ohne `text-nowrap`) | `1280h-auswertung-2` |
| 17 | Kachel- und Listentitel ohne Lieferant zeigt nur «—», in Admin Vorgänge als unterstrichener Link von rund 10 px Breite | `_job_kacheln.ejs`, `admin/vorgaenge-liste.ejs` / `_vorgaenge_kacheln.ejs` | `390h-aufgaben-anna-1/2`, `1280h-admin-vorgange-1` |
| 18 | Fachjargon «Meine abgelehnten Jobs» (sonst überall «Rechnungen» oder «Belege») | `views/pool.ejs:94` | `1280h-aufgaben-anna-2` |
| 19 | Grammatik: «Leer lassen für kein Text» → «keinen Text» | `views/admin/erscheinungsbild-form.ejs:76` | `390h-admin-erscheinungsbild-2` |
| 20 | Gemischte Anführungszeichen: «…» (Module/Benachrichtigungen), „…“ (Erscheinungsbild, Kommentar-Hinweis), "…" (Module) | `admin/module-form.ejs:11`, `admin/erscheinungsbild-form.ejs:71,76`, `_kommentare.ejs:33` | `1280h-admin-module-1` |
| 21 | Englisch und Fachjargon in Bezeichnungen: «Footer-Text», «Hintergrundlauf» | `erscheinungsbild-form.ejs:74`, `admin/audit-log.ejs:19` | `390h-admin-erscheinungsbild-2`, `390h-admin-audit-log-1` |
| 22 | Fehlerseite 404: Überschrift «Nicht gefunden» und darunter rote Meldung «Seite nicht gefunden.» sagen dasselbe zweimal (rot für einen Normalfall) | `views/error.ejs` | `390h-fehlerseite-404-1` |
| 23 | Uneinheitliche Eckenradien: `.kachel` und `.teil-zeile` `--bs-border-radius` (.375rem), `.einst-gruppe` .75rem, `.leerzustand`/`.konflikt-karte` +4px | `portal.css:382, 554, 817, 1113, 1144` | – |
| 24 | Pool: Formular «Kreditkartenabrechnung» steht ohne Überschrift oder Rahmen zwischen zwei Abschnitten; die Auswahl ist bei 1280 px rund 880 px breit | `views/pool.ejs:28–40` | `1280h-aufgaben-anna-1`, `390h-aufgaben-anna-1/2` |

---

## (d) Bewusst NICHT empfohlen

- **Kontierung und Spesen einreichen nicht als iOS-Einstellungsliste.** Das sind Eingabeformulare mit vielen Freitextfeldern, Validierung am Feld und KI-Haken am Feldrand. Bezeichnung über dem Feld ist hier besser lesbar und robuster als «Bezeichnung links / Wert rechts» bei 390 px. Nur die Gruppierung (Vorschlag 12) übernehmen.
- **Keine Federn (Springs), Wischgesten oder Bottom-Sheets nachbauen.** Das Portal ist eine Formular- und Prüfanwendung ohne direkte Manipulation. Bootstrap-Offcanvas und -Modal öffnen und schliessen auf demselben Weg (Seitenleiste links, Hilfe rechts, Dialoge von oben), das genügt dem Prinzip der Spatial Consistency. Mehr Bewegung brächte Risiko, aber keinen Nutzen.
- **Kein weiteres Glas oder Material** (z. B. Seitenleiste, Karten oder Testmodus-Band durchscheinend). Der klebende Kopf ist die einzige schwebende Ebene. Mehr Durchsicht würde nach dem Skill «leichtes Material auf leichtem Material» stapeln und die Lesbarkeit verschlechtern.
- **Keine Ton- oder Vibrations-Rückmeldung** bei Freigabe oder Ablehnung (Utility-Regel: ein Bürowerkzeug, oft im Sitzungszimmer benutzt).
- **Die Rückfrage vor destruktiven Aktionen nicht abschaffen** (Kontodeaktivierung, Löschen). Vorgeschlagen ist nur, die Knöpfe zu verschieben (Vorschlag 13).
- **Die Währung nicht immer als CHF anzeigen.** Ein Betrag ohne Währung ist bei CHF-Rechnungen bewusst so (Entscheid 05.12.2026, Fremdwährungen). Darum steht hier kein Vorschlag dazu.
- **Die Warnfarbe des Banners der Demo-Daten nicht ändern.** «Wartung am Samstag» ist in der Demo als `warnung` (rot) angelegt (`test/responsive/server.js:107`). Das ist ein Datenbeispiel, kein Designfehler.
