# Konten-Import (Design)

Stand 2026-12-04, freigegeben vom Nutzer. Zielversion 1.4.18.

## Zweck

Den bestehenden Kontenplan einmalig ins Portal bringen, ohne jedes Konto von Hand anzulegen. In der Quelldatei stehen die vier Rollen (Freigeber 1, Stellvertreter 1, Freigeber 2, Stellvertreter 2) als **Namen**. Was eindeutig erkannt wird, ordnet das Portal selbst zu; den Rest weist der Admin in einem Assistenten von Hand zu, bevor gespeichert wird.

## Ziele / Nicht-Ziele

- Ziel: neue Konten aus CSV oder .xlsx anlegen, mit Namensabgleich und Zuordnungsassistent.
- Nicht-Ziel: bestehende Konten per Datei ändern, Konten-Export, Zuordnungen für spätere Importe merken.
- Anti-Ziel: falsche Person still zuordnen. Bei Zweifel (kein oder mehr als ein Treffer) entscheidet immer der Admin.

## Rahmen

- Personen kommen nur über den ChurchTools-Sync ins Portal; zuordenbar sind nur aktive Personen, die nicht `ct_person_unresolved` sind. Fehlt jemand, muss er zuerst in ChurchTools in die Gruppe.
- Jedes Konto braucht vier verschiedene aktive Personen (`validateKontoRoles` in `src/db/kontenRepo.js`); der Import nutzt genau diese Prüfung.
- `kontonummer` ist im Schema nicht UNIQUE; der Import prüft Doppel selbst.

## Ansätze

- **A) Datei-Import mit vollständigen Angaben + Assistent (gewählt).** Baut auf dem Budget-Import auf (`src/services/budgetImport.js`, `/admin/budgets/import`): gleiche Datei-Lesung, Spaltenzuordnung, Vorschau in der Session, Bestätigen.
- B) Import nur mit Nummer/Bezeichnung und Standardbesetzung: schneller, aber die Rollen müssten danach einzeln korrigiert werden. Nicht gewählt.
- C) Mehrzeiliges Formular / D) CLI-Skript: mühsam bzw. ohne Serverzugang nicht nutzbar. Nicht gewählt.

## Ablauf

Route `/admin/konten/import`, Recht `konten_verwalten`, CSRF wie beim Budget-Import (multer vor csrfProtection).

1. **Hochladen**: CSV oder .xlsx, höchstens 2 MB, `leseTabelle` wiederverwenden. Vorlage (.xlsx oder CSV mit Spaltenköpfen) zum Herunterladen auf der Upload-Seite.
2. **Spalten zuordnen**: Kontonummer, Bezeichnung, die vier Rollen, optional Buchungsart (leer = `beides`; erkannt werden `rechnung`, `gutschrift`, `beides` und die Anzeigebezeichnungen). Kopfzeile ja/nein. Automatischer Vorschlag aus den Spaltenköpfen.
3. **Namen erkennen**: Normalisierung (Kleinschreibung, Umlaute/Akzente entfernen bzw. ä→ae usw., Mehrfach-Leerzeichen). Treffer, wenn „Vorname Nachname“ oder „Nachname Vorname“ übereinstimmt. Genau ein aktiver Treffer → automatisch zugeordnet.
4. **Assistent**: Jeder nicht erkannte oder mehrdeutige Name erscheint einmal, mit Anzahl betroffener Konten, Grund (kein Treffer / n Treffer) und einer Personenauswahl (aktive Personen, die ähnlichsten zuoberst). Eine Zuordnung gilt für alle Zeilen mit diesem Namen. Zuordnungen bleiben in der Session, bis bestätigt oder die Datei neu hochgeladen wird.
5. **Vorschau**: Zeilen als gültig/fehlerhaft mit Grund: Pflichtfeld fehlt, Name noch nicht zugeordnet, Rolle doppelt besetzt, Person inaktiv, Kontonummer existiert schon (übersprungen), Kontonummer in der Datei doppelt, Buchungsart unbekannt.
6. **Bestätigen**: Alle gültigen Zeilen in einer Transaktion mit `createKonto` anlegen; jede Zeile wird vorher erneut geprüft (Stand der DB kann sich geändert haben). Kein eigener Audit-Eintrag: das manuelle Anlegen schreibt heute auch keinen (Befund 2026-12-04). Weiterleitung auf die Kontenliste mit „n Konten angelegt, m übersprungen“.

Einstieg: Knopf „Importieren“ auf `/admin/konten`.

## Dem Umsetzer überlassen

- Ähnlichkeitsmass für die Vorschlagsreihenfolge (z. B. gleiche Nachnamen zuerst, dann Levenshtein).
- Ob Assistent und Vorschau eine Seite oder zwei Schritte sind; Hauptsache, Zuordnungen und Spaltenwahl gehen beim Neuladen nicht verloren.
- Ablaufzeit der Session-Daten wie beim Budget-Import.
- Doku (`docs/admin-bereich.md`, Anleitung) und Tests (Service-Unit-Tests für Normalisierung/Abgleich, Integrationstest für Upload → Zuordnung → Bestätigen).

## Release

Kein Commit/Push ohne Rückmeldung des Nutzers: es kommen noch Änderungen aus anderen Sessions dazu (Stand 2026-12-04).
