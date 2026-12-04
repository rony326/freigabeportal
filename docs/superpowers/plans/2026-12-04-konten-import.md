# Konten-Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admins legen neue Konten aus einer CSV-/xlsx-Datei an; Personen werden über Namen erkannt, nicht eindeutige Namen weist ein Assistent zu.

**Architecture:** Ein reiner Service `src/services/kontenImport.js` (Namensabgleich, Spaltenerkennung, Zeilenprüfung, ohne DB-Zugriff) und ein eigener Router `src/routes/admin/kontenImport.js`, der im Konten-Router unter `/import` hängt. Dateilesen über `leseTabelle` aus `src/services/budgetImport.js`. Zustand (Tabelle, Spaltenwahl, Zuordnungen) liegt 15 Minuten in `req.session.kontenImport`. Konten-Anlegen erzeugt heute (auch im manuellen Formular) keinen eigenen Audit-Eintrag; der Import hält es gleich.

**Tech Stack:** Node/Express, EJS, multer (memoryStorage), node:test + supertest, node:sqlite via `openDatabase`.

**Spec:** `docs/superpowers/specs/2026-12-04-konten-import-design.md`

## Global Constraints

- Route `/admin/konten/import`, Recht `konten_verwalten` (erbt vom Mount in `src/app.js:352`), jede POST-Route mit `csrfProtection`; beim Upload multer **vor** csrfProtection (Token im multipart-Body), wie `src/routes/admin/budgets.js:94`.
- Upload höchstens 2 MB, CSV oder .xlsx, höchstens 2000 Zeilen (`MAX_ZEILEN` aus budgetImport).
- Session-Vorschau 15 Minuten gültig.
- Nur aktive Personen mit `ct_person_unresolved = 0` sind zuordenbar; vier verschiedene Personen pro Konto.
- Nur neue Konten: bestehende Kontonummer (aktiv oder inaktiv) → Zeile übersprungen, nie geändert.
- Buchungsart leer → `beides`; erlaubt `rechnung`, `gutschrift`, `beides` und die Labels aus `BUCHUNGSART_LABEL` (Gross-/Kleinschreibung egal).
- Alle Texte, Kommentare und Bezeichner deutsch wie im übrigen Code; Kopfkommentar je neuer Datei wie in den Nachbardateien.
- Arbeit im Worktree `.worktrees/konten-import` auf Branch `feature/konten-import`: Commits pro Task dort erlaubt; **kein Merge nach master, kein Push, kein Tag** ohne Freigabe des Nutzers (andere Sessions arbeiten noch an master).
- Tests: `node --test <datei>`; ganze Suite `npm test -- --test-concurrency=2` (~6,5 min).

## Review Focus

1. Namensvetter (zwei aktive Personen „Hans Muster“) → nie automatisch zuordnen, immer Assistent. Test in Task 1.
2. Schreibweisen „Muster, Hans“, „  hans  MUSTER “, „Müller“ vs. „Mueller“ → automatisch erkannt. Test in Task 1.
3. Kontonummer aus xlsx als Zahl (4000) und vorhandenes Konto „4000“ → als bestehend erkannt. Test in Task 1.
4. Person wird zwischen Vorschau und Bestätigen deaktiviert → Zeile nicht angelegt, in der Rückmeldung als übersprungen gezählt. Test in Task 3.
5. Doppelt abgeschickte Bestätigung oder abgelaufene Sitzung → keine doppelten Konten, verständliche Meldung. Test in Task 3.

---

### Task 1: Service für Namensabgleich und Zeilenprüfung

**Files:**
- Create: `src/services/kontenImport.js`
- Test: `test/unit/kontenImport.test.js`

**Interfaces:**
- Consumes: `BUCHUNGSARTEN`, `BUCHUNGSART_LABEL` aus `src/db/kontenRepo.js`.
- Produces:
  - `ROLLEN = ['freigeber1', 'stellvertreter1', 'freigeber2', 'stellvertreter2']`
  - `normalisiereName(text: string): string`: ä→ae, ö→oe, ü→ue, ß→ss (auch Grossbuchstaben), danach NFD und Akzente entfernen, Kleinschreibung, Kommas und Punkte als Leerzeichen, Mehrfach-Leerzeichen zusammenziehen, trimmen.
  - `baueNamensIndex(personen: {churchtools_person_id, vorname, nachname}[]): Map<string, Person[]>`: Schlüssel `normalisiereName(vorname + ' ' + nachname)` und `normalisiereName(nachname + ' ' + vorname)`; eine Person nur einmal pro Schlüssel.
  - `schlageVor(name: string, personen: Person[]): Person[]`: alle Personen, die ähnlichsten zuerst (siehe Step 3).
  - `parseBuchungsart(text: string): 'rechnung'|'gutschrift'|'beides'|null`: leer → `'beides'`, unbekannt → `null`.
  - `erkenneSpalten(kopf: string[]): {kontonummer, bezeichnung, freigeber1, stellvertreter1, freigeber2, stellvertreter2, buchungsart}`: Spaltenindex oder `-1`.
  - `pruefeImport(zeilen: string[][], { spalten, hatKopfzeile }, { personen: Person[], bestehendeNummern: Set<string>, zuordnungen: Record<string, string> }): { gueltig, fehler, namen }`
    - `gueltig: { zeile: number, kontonummer, bezeichnung, buchungsart, freigeber1Id, stellvertreter1Id, freigeber2Id, stellvertreter2Id }[]` (Schlüssel passend zu `createKonto`)
    - `fehler: { zeile: number, kontonummer: string, grund: string }[]`
    - `namen: { schluessel: string, name: string, anzahl: number, treffer: number, gewaehlt: string|null, vorschlaege: Person[] }[]`: jeder Name, der **nicht** genau einen Treffer hat, einmal (erste Schreibweise als `name`), `anzahl` = Zeilen mit diesem Namen, `gewaehlt` = `zuordnungen[schluessel]`, falls die Person in `personen` ist.
    - `zeile` ist 1-basiert, wie in der Datei.

- [ ] **Step 1: Failing Tests schreiben** in `test/unit/kontenImport.test.js` (Personen als einfache Objekte, keine DB):

```js
const P = (id, vorname, nachname) => ({ churchtools_person_id: id, vorname, nachname });
const personen = [P('1', 'Hans', 'Muster'), P('2', 'Anna', 'Müller'), P('3', 'Eva', 'Brun'), P('4', 'Rolf', 'Keller'), P('5', 'Lea', 'Meier'), P('6', 'Tom', 'Meier'), P('7', 'Zoë', 'Huber')];
const spalten = { kontonummer: 0, bezeichnung: 1, freigeber1: 2, stellvertreter1: 3, freigeber2: 4, stellvertreter2: 5, buchungsart: 6 };
const opt = (extra = {}) => ({ personen, bestehendeNummern: new Set(), zuordnungen: {}, ...extra });
```

  - `normalisiereName`: `'  hans  MUSTER '` → `'hans muster'`; `'Müller'` und `'Mueller'` gleich; `'Zoë'` → `'zoe'`; `'Muster, Hans'` → `'muster hans'`.
  - `pruefeImport` erkennt `'Muster, Hans'`, `'anna mueller'`, `'Brun Eva'`, `'ROLF KELLER'` automatisch → `gueltig[0]` hat `freigeber1Id: '1', stellvertreter1Id: '2', freigeber2Id: '3', stellvertreter2Id: '4'`, `namen` leer.
  - Namensvetter: zusätzliche Person `P('8', 'Hans', 'Muster')` → Zeile in `fehler` mit Grund, der `Hans Muster` und `zuordnen` enthält; `namen` enthält `{ treffer: 2, gewaehlt: null }`.
  - `'Meier'` allein → `treffer: 0` (nur ganzer Name zählt); zwei Zeilen mit `'Meier'` → `namen` hat einen Eintrag mit `anzahl: 2`.
  - Mit `zuordnungen: { meier: '5' }` → Zeilen gültig mit Lea Meier; `namen` behält den Eintrag mit `gewaehlt: '5'` (damit der Assistent ihn änderbar zeigt).
  - Zuordnung auf eine Person, die nicht in `personen` ist → `gewaehlt: null`, Zeile in `fehler`.
  - Vier Rollen mit derselben Person → `fehler`, Grund enthält `vier verschiedene`.
  - Leere Rolle → Grund `Stellvertreter 2 fehlt`; leere Kontonummer oder Bezeichnung → Pflichtfeld-Grund; ganz leere Zeile wird ignoriert (weder gueltig noch fehler).
  - `bestehendeNummern: new Set(['4000'])` und Zelle `4000` (Zahl, wie readSheet sie liefert) → `fehler`, Grund enthält `existiert bereits`.
  - Gleiche Kontonummer zweimal in der Datei → zweite Zeile in `fehler`, Grund enthält `mehrfach`.
  - Buchungsart: `''` → `beides`, `'Gutschrift'` → `gutschrift`, `'rechnung / gutschrift'` → `beides`, `'xy'` → fehler mit `Buchungsart`; `spalten.buchungsart = -1` → `beides`.
  - `hatKopfzeile: true` → erste Zeile übersprungen, `zeile`-Nummern bleiben dateibezogen (erste Datenzeile = 2).
  - `erkenneSpalten(['Konto-Nr.', 'Bezeichnung', 'Freigeber 1', 'Stv. 1', 'Freigeber 2', 'Stellvertreter 2'])` → Indizes 0–5, `buchungsart: -1`; unbekannte Köpfe → `-1`.
  - `schlageVor('Meier', personen)` → die ersten zwei sind Lea und Tom Meier; `schlageVor('Hans Mustr', personen)[0].churchtools_person_id === '1'`.

- [ ] **Step 2: Test laufen lassen, schlägt fehl**

Run: `node --test test/unit/kontenImport.test.js`
Expected: FAIL (Modul nicht gefunden)

- [ ] **Step 3: `src/services/kontenImport.js` implementieren**
  - `erkenneSpalten`: Kopf normalisieren; Regeln: `konto|nummer|nr` ohne `bezeichnung` → kontonummer; `bezeichnung|name|beschreibung` → bezeichnung; `stv|stellvertret` + Ziffer 1/2 → stellvertreter1/2; `freigeber|freigabe` + Ziffer 1/2 → freigeber1/2; `buchungsart|art|typ` → buchungsart. Jede Spalte nur einmal vergeben.
  - `schlageVor`: Rang 0, wenn ein Wort des Namens gleich dem normalisierten Nachnamen oder Vornamen ist; sonst Levenshtein-Distanz (eigene kleine Funktion) zum näheren der beiden Schlüssel. Sortieren nach Rang, dann Distanz, dann Nachname/Vorname.
  - `pruefeImport`: Index einmal bauen; pro Rollen-Zelle `schluessel = normalisiereName(zelle)`, Treffer aus Index; genau einer → Id; sonst `zuordnungen[schluessel]`, falls in `personen`; Gründe pro Zeile sammeln, alle in einem `grund` mit „; “ verbinden. Kontonummer als `String(zelle).trim()`. Nummern-Duplikate nur gegen frühere **gültige oder fehlerhafte** Zeilen der Datei mit nicht leerer Nummer.

- [ ] **Step 4: Test laufen lassen, besteht**

Run: `node --test test/unit/kontenImport.test.js`
Expected: PASS

---

### Task 2: Upload, Vorschau, Assistent, Vorlage

**Files:**
- Create: `src/routes/admin/kontenImport.js`
- Create: `views/admin/konten-import.ejs` (Upload-Seite), `views/admin/konten-import-vorschau.ejs` (Spaltenwahl, Assistent, Vorschau)
- Modify: `src/routes/admin/konten.js` (vor allen `/:id`-Routen: `router.use('/import', createKontenImportRouter({ db, csrfProtection }))`, sonst fängt `POST /:id` den Pfad `/import` ab)
- Modify: `views/admin/konten-liste.ejs:5` (Knopf „Importieren“ neben „Neues Konto anlegen“)
- Test: `test/integration/admin/kontenImport.test.js`

**Interfaces:**
- Consumes: alles aus Task 1; `leseTabelle` aus `src/services/budgetImport.js`; `listActivePersons` aus `src/db/personenRepo.js`; `listKonten(db, { includeInactive: true })`.
- Produces:
  - `createKontenImportRouter({ db, csrfProtection }): Router`
  - Session-Form: `req.session.kontenImport = { zeilen: string[][], dateiname: string, erstelltAm: number, spalten: object, hatKopfzeile: boolean, zuordnungen: Record<string,string> }`
  - Routen:
    - `GET /` → Upload-Seite mit Link auf `/admin/konten/import/vorlage`
    - `GET /vorlage` → CSV, `text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="konten-vorlage.csv"`, BOM, Semikolon, Kopf `Kontonummer;Bezeichnung;Freigeber 1;Stellvertreter 1;Freigeber 2;Stellvertreter 2;Buchungsart` und eine Beispielzeile `4000;Jugendarbeit;Hans Muster;Anna Müller;Eva Brun;Rolf Keller;beides`
    - `POST /` → Upload (multer `single('datei')` in `mitAuditKontext`, dann csrf), Spalten per `erkenneSpalten(zeilen[0])`, `hatKopfzeile = true`, wenn mindestens 3 Spalten erkannt wurden; speichert die Session und leitet auf `/admin/konten/import/vorschau` um. Fehler (Grösse, Format, leer) → Upload-Seite mit Status 400 und Meldung.
    - `GET /vorschau` → übernimmt `spalte_<rolle>`- und `kopfzeile`-Query-Parameter, falls vorhanden (Index im Bereich der Tabellenbreite, `-1` nur für buchungsart), in die Session und rendert die Vorschau.
    - `POST /zuordnen` (csrf) → paarweise Felder `schluessel` und `person` (Personen-Id oder leer); nur Ids aktiver, auflösbarer Personen werden übernommen, leer entfernt die Zuordnung; Redirect auf `/vorschau`.
  - Personenliste für alles: `listActivePersons(db).filter((p) => !p.ct_person_unresolved)`.
  - Abgelaufene oder fehlende Session → Upload-Seite, Status 400, „Die Vorschau ist abgelaufen. Bitte die Datei erneut hochladen.“

- [ ] **Step 1: Failing Tests schreiben**: Test-App wie `test/integration/admin/budgets.test.js` (`buildTestApp`), aber mit Mount `/admin/konten` + `requirePermission(..., 'konten_verwalten')` + `createKontenRouter({ db })` und einer Session, die über Anfragen hinweg in einer Map pro `x-test-person-id` erhalten bleibt. Seed: Personen Hans Muster (1), Anna Müller (2), Eva Brun (3), Rolf Keller (4), Lea Meier (5), Tom Meier (6), Admin Kurt (9) mit Recht `konten_verwalten`, ein bestehendes Konto `4000`. Uploads mit `.attach('datei', Buffer.from(csv, 'utf8'), 'konten.csv')`.
  - ohne Recht: `GET /admin/konten/import` → 403
  - `GET /admin/konten/import/vorlage` → 200, Header `content-disposition` enthält `konten-vorlage.csv`, Body enthält `Kontonummer;Bezeichnung;Freigeber 1`
  - Upload mit Kopf + Zeilen `4100;Musik;Hans Muster;Anna Müller;Eva Brun;Rolf Keller;` und `4200;Kinder;Meier;Anna Müller;Eva Brun;Rolf Keller;` und `4000;Alt;Hans Muster;Anna Müller;Eva Brun;Rolf Keller;` → 302 auf `/admin/konten/import/vorschau`; die Vorschau (200) zeigt `4100` unter „Wird angelegt“, `Meier` im Assistenten mit `1 Konto`, `4000` mit `existiert bereits`
  - `POST /admin/konten/import/zuordnen` mit `schluessel=meier&person=5` → 302; die Vorschau zeigt jetzt `4200` als gültig und im Assistenten `Lea Meier` ausgewählt (`selected`)
  - `schluessel=meier&person=999` (unbekannt) → Zuordnung bleibt leer
  - Datei `.xls` → 400 mit `CSV- oder Excel-Datei`
  - `GET /admin/konten/import/vorschau` ohne Upload → 400 mit `abgelaufen`
  - `GET /admin/konten` enthält `href="/admin/konten/import"`

- [ ] **Step 2: Test laufen lassen, schlägt fehl**

Run: `node --test test/integration/admin/kontenImport.test.js`
Expected: FAIL (404 bzw. Modul fehlt)

- [ ] **Step 3: Router und Views implementieren.** Layout über `_seite_anfang`/`_seite_ende` wie `views/admin/budgets-import.ejs`. Vorschau-Seite von oben nach unten:
  1. GET-Formular Spaltenzuordnung: sieben Selects (Buchungsart mit Option „— keine —“ = -1) + Kopfzeile ja/nein
  2. POST-Formular „Namen zuordnen“ (nur wenn `namen.length`): Tabelle Name | Konten | Grund („nicht gefunden“ / „n Personen mit diesem Namen“) | Select mit `<optgroup label="Vorschläge">` (erste 5 aus `vorschlaege`) und `<optgroup label="Alle Personen">` (Rest), erste Option leer „bitte wählen“; Knopf „Zuordnungen übernehmen“
  3. „Wird angelegt (n)“: Tabelle Kontonummer, Bezeichnung, vier Rollen als Namen, Buchungsart-Label
  4. „Wird nicht übernommen (n)“: Zeile, Kontonummer, Grund
  5. POST-Formular `/admin/konten/import/bestaetigen` mit Knopf „n Konten anlegen“ (deaktiviert bei n = 0); die Route kommt in Task 3

  Feldnamen im Assistenten: Schlüssel enthalten Leerzeichen, darum pro Zeile ein verstecktes Feld `schluessel` + ein Select `person` (gleiche Reihenfolge; einzelner Wert oder Array, beides normalisieren) und in der Route paarweise lesen.

- [ ] **Step 4: Test laufen lassen, besteht**

Run: `node --test test/integration/admin/kontenImport.test.js test/integration/admin/konten.test.js`
Expected: PASS

---

### Task 3: Bestätigen und Anlegen

**Files:**
- Modify: `src/routes/admin/kontenImport.js` (Route `POST /bestaetigen`)
- Modify: `src/routes/admin/konten.js` (`GET /` liest `angelegt` und `uebersprungen` aus der Query) und `views/admin/konten-liste.ejs` (Erfolgsmeldung)
- Test: `test/integration/admin/kontenImport.test.js`

**Interfaces:**
- Consumes: `pruefeImport` (Task 1), Session-Form (Task 2), `createKonto` und `validateKontoRoles` aus `src/db/kontenRepo.js`.
- Produces: `POST /admin/konten/import/bestaetigen` → Redirect `/admin/konten?angelegt=<n>&uebersprungen=<m>`; Meldung in der Liste: „n Konten angelegt, m Zeilen übersprungen.“ (m = 0 → nur der erste Teil; Ganzzahl-Prüfung wie `importiert` in budgets.js).

- [ ] **Step 1: Failing Tests schreiben** (in derselben Datei, gleicher Seed):
  - Upload wie in Task 2 + Zuordnung `meier → 5` + `POST /bestaetigen` → 302 auf `/admin/konten?angelegt=2&uebersprungen=1`; danach gibt es Konten `4100` (Rollen 1, 2, 3, 4; buchungsart `beides`) und `4200` (Freigeber 1 = `5`); `4000` ist unverändert („Alt“ nicht übernommen).
  - Zweites `POST /bestaetigen` → 400 mit `abgelaufen`; Konten-Anzahl unverändert.
  - Person 5 nach der Vorschau deaktivieren (`deactivatePerson(db, '5')`), dann bestätigen → `angelegt=1&uebersprungen=2`, kein Konto `4200`.
  - `GET /admin/konten?angelegt=2&uebersprungen=1` zeigt `2 Konten angelegt, 1 Zeilen übersprungen`.

- [ ] **Step 2: Test laufen lassen, schlägt fehl**

Run: `node --test test/integration/admin/kontenImport.test.js`
Expected: FAIL (404 auf `/bestaetigen`)

- [ ] **Step 3: Route implementieren.** Session prüfen; `pruefeImport` mit frisch geladenen Personen und Kontonummern erneut ausführen; in `BEGIN … COMMIT` (bei Fehler `ROLLBACK`, wie budgets.js) für jede gültige Zeile zusätzlich `validateKontoRoles(db, zeile)` – nur bei leerem Ergebnis `createKonto`, sonst zählt die Zeile als übersprungen; `uebersprungen = fehler.length + abgelehnte`. Session löschen, Redirect.

- [ ] **Step 4: Tests laufen lassen, bestehen**

Run: `node --test test/integration/admin/kontenImport.test.js test/integration/admin/konten.test.js test/unit/kontenImport.test.js`
Expected: PASS

---

### Task 4: Doku, Version, Gesamtprüfung

**Files:**
- Modify: `docs/admin-bereich.md` (Abschnitt `## Konten (/admin/konten)`, Zeile 127 ff.: Unterabschnitt „Import“ mit Ablauf, Namensabgleich, Assistent, Regeln für übersprungene Zeilen; Routen-Tabelle Zeile 88 ergänzen)
- Modify: `package.json` und `package-lock.json` Version `1.4.17` → `1.4.18` (`npm version 1.4.18 --no-git-tag-version`)
- Modify: `CHANGELOG.md` (Eintrag 1.4.18) und weitere Stellen mit der Versionsangabe, die `grep -rn "1\.4\.17" docs README.md` findet

- [ ] **Step 1: Doku und Version anpassen** wie oben.
- [ ] **Step 2: CSRF- und Zugriffs-Sweeps laufen lassen**

Run: `node --test test/sicherheit/zugriffSweep.test.js test/sicherheit/asyncHandlerSweep.test.js test/integration/csrfSweep.test.js`
Expected: PASS (neue POST-Routen haben csrfProtection)

- [ ] **Step 3: Ganze Suite**

Run: `npm test -- --test-concurrency=2`
Expected: alle Tests grün

- [ ] **Step 4: Commit auf dem Feature-Branch.** Merge nach master, Tag `v1.4.18` und Push erst nach Freigabe.
