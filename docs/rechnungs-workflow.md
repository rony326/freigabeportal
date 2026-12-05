# Rechnungs-Workflow

Der zentrale fachliche Prozess des Portals: eine Rechnung durchläuft
Zuweisung, Kontierung, eine zweistufige, unabhängige Freigabe
(Vier-Augen-Prinzip) und wird danach von n8n abgeholt und archiviert.
Jede Rechnung ist eine Zeile in der `jobs`-Tabelle
(siehe [datenmodell.md](datenmodell.md)); ihr Zustand steckt fast
vollständig in der Spalte `status`.

> Spesen-Einreichungen (Auslagen von Personen selbst erfasst) durchlaufen
> dieselbe `jobs`/Freigabe-Maschinerie, aber mit eigenem Einstieg statt
> Kontierung durch Dritte — eigener Prozess, siehe
> [spesen-einreichung.md](spesen-einreichung.md).

## Status-Modell

| Status | Bedeutung |
|---|---|
| `unzugewiesen` | im Pool, noch niemandem zugewiesen |
| `zugewiesen` | einer Person zur Kontierung zugewiesen |
| `freigabe2` | Kontierung + Freigabe 1 erledigt, wartet auf die zweite, unabhängige Freigabe |
| `kenntnisnahme` | als Rapport (nur zur Kenntnis) weitergegeben, wartet auf die Bestätigung der Empfänger:innen — siehe Abschnitt 9 |
| `abgeschlossen` | beide Freigaben erteilt, PDF final gestempelt (und ggf. zeitgestempelt) |
| `abgeholt` | von n8n abgerufen, lokale PDF-Datei bereits gelöscht |
| `archiviert` | vom nächtlichen Bereinigungs-Job als endgültig archiviert markiert |
| `abgelehnt` | bei Kontierung oder Freigabe 2 zurückgewiesen, wartet auf Überarbeitung |
| `aufgesplittet` | in mehrere unabhängige Teil-Jobs aufgeteilt; bleibt als historische Referenz stehen |
| `geloescht` | endgültig durch einen Admin gelöscht (Soft-Delete, siehe unten) |

> Das Datenbankschema erlaubt per `CHECK`-Constraint zusätzlich die Werte
> `kontiert` und `freigabe1` — diese werden im aktuellen Code nirgends mehr
> gesetzt: Kontierung und Freigabe 1 werden in einem einzigen
> Formular-Submit erledigt und springen direkt von `zugewiesen` zu
> `freigabe2`. Die beiden Werte sind ein Überbleibsel eines früheren
> Entwurfs und aus Kompatibilitätsgründen weiterhin im Constraint erlaubt.

Auf allen Arbeitsseiten und der Zeitstempel-Prüfung lassen sich bei laufenden
Vorgängen Rückfragen und Kommentare hinterlassen; bei `abgeschlossen`, `abgeholt`,
`archiviert` und `geloescht` sind sie nur noch lesbar. Bei `kenntnisnahme` sind Kommentare möglich wie bei laufenden Vorgängen. Details:
[kommentare.md](kommentare.md).

## Status-Diagramm

```mermaid
stateDiagram-v2
    [*] --> unzugewiesen: n8n-Upload, keine Zuweisungsregel
    [*] --> zugewiesen: n8n-Upload, Zuweisungsregel trifft

    unzugewiesen --> zugewiesen: Pool beanspruchen
    zugewiesen --> unzugewiesen: zurück in den Pool legen
    unzugewiesen --> zugewiesen: Pool-Weiterleitung an Person\n(Triage-Team, kein Kontieren)
    zugewiesen --> unzugewiesen: an Gruppe zurücksenden\nmit Bemerkung (Rückläufer)
    zugewiesen --> zugewiesen: Weiterleitung an echten Freigeber1\n(falls strikte Prüfung aktiv, kein Konflikt erklärt)

    zugewiesen --> freigabe2: Kontierung ohne Konflikt\n(= Freigabe 1 erteilt)
    zugewiesen --> zugewiesen: Kontierung mit Interessenskonflikt\n(an Stellvertreter1 / Admin übergeben)
    zugewiesen --> abgelehnt: bei Kontierung ablehnen
    zugewiesen --> aufgesplittet: aufsplitten (erzeugt N Teil-Jobs)
    zugewiesen --> kenntnisnahme: als Rapport markieren\n(nur zur Kenntnis, Modul aktiv)
    kenntnisnahme --> zugewiesen: Markierung aufheben\n(nur vor der ersten Bestätigung)
    kenntnisnahme --> abgeschlossen: alle Empfänger:innen bestätigt\n(Vermerk gestempelt)
    zugewiesen --> zugewiesen: als Kreditkartenabrechnung markiert
    unzugewiesen --> zugewiesen: als Kreditkartenabrechnung markiert

    freigabe2 --> freigabe2: Interessenskonflikt bei Freigabe 2\n(an Stellvertreter2 / Admin übergeben)
    freigabe2 --> abgeschlossen: Freigabe 2 erteilt (PDF gestempelt)
    freigabe2 --> abgelehnt: bei Freigabe 2 ablehnen

    abgelehnt --> zugewiesen: überarbeiten (wiederOeffnenJob)
    abgelehnt --> unzugewiesen: Admin legt zurück in den Pool\n(nicht für Spesen/Kreditkartenabrechnungen)
    abgelehnt --> geloescht: Admin löscht endgültig\n(nicht durch den eigenen Ablehner)
    unzugewiesen --> zugewiesen: Admin hängt um\n(/admin/vorgaenge)
    zugewiesen --> zugewiesen: Admin hängt um
    freigabe2 --> freigabe2: Admin leitet Freigabe 2 um
    abgelehnt --> abgelehnt: Admin hängt um

    abgeschlossen --> abgeholt: n8n bestätigt Abholung
    abgeholt --> archiviert: pdf-bereinigung-Job (Dateien bereits weg)

    aufgesplittet --> [*]: Teil-Jobs laufen unabhängig weiter
    geloescht --> [*]
    archiviert --> [*]
```

## 1. Rechnungseingang und automatische Zuweisung

n8n lädt jede eingehende Rechnung per `POST /api/n8n/jobs`
hoch (Details: [n8n-schnittstelle.md](n8n-schnittstelle.md)). Beim Anlegen
prüft `createJob` (`src/db/jobsRepo.js`), ob der Absender zu einer
hinterlegten Zuweisungsregel passt:

```mermaid
flowchart TD
    A["Neue Rechnung (n8n)"] --> B{"Absender per Regel<br/>(exakte Adresse oder Domain)<br/>einem Kreditor zugeordnet?"}
    B -- nein --> P["Status: unzugewiesen<br/>(landet im Pool)"]
    B -- ja --> C{"Kreditor hat<br/>ein Default-Konto?"}
    C -- nein --> P
    C -- ja --> D["Status: zugewiesen<br/>zugewiesen_an = Freigeber 1 des Kontos<br/>+ Zuweisungs-Mail an Freigeber 1"]
```

Zusätzlich wird beim Eingang automatisch nach einem Swiss-QR-Bill
gesucht (siehe [qr-bill-und-betrugserkennung.md](qr-bill-und-betrugserkennung.md))
und ein Thumbnail gerendert. Der QR-Code wird nicht nur auf der ersten und
letzten Seite gesucht, weil n8n das Mailprotokoll als letzte Seite anhängt.

**Vorbefüllung (optional):** n8n kann `rechnungsnummer`, `zahlungsziel` und
`betrag` mitschicken, z. B. von einem KI-Modell aus dem PDF gelesen. Gültige
Werte stehen in `jobs.rechnungsnummer`/`jobs.zahlungsziel` bzw. – nur als
Vorschlag, getrennt vom kontierten Betrag – in `jobs.betrag_vorschlag` und
erscheinen in der Kontierung vorausgefüllt; ungültige werden still verworfen
(`src/services/eingangVorbefuellung.js`, Regeln in
[n8n-schnittstelle.md](n8n-schnittstelle.md)). Verbindlich werden die Werte
erst mit dem Speichern der Kontierung, das sie wie eine Eingabe von Hand prüft.

**Anzeige vor der Kontierung:** Pool, eigene Aufgaben (Tabelle und Kacheln)
und Admin → Laufende Vorgänge zeigen Lieferant, Rechnungsnummer und Betrag
schon vor der Kontierung (`src/services/vorabAngaben.js`):

| Feld | Herkunft, in dieser Reihenfolge |
|---|---|
| Lieferant | Zuweisungsregel bzw. Kontierung → Lieferant, bei dem die QR-IBAN hinterlegt ist |
| Betrag | Kontierung → QR-Code → `betrag` aus dem n8n-Upload |
| Rechnungsnummer | Kontierung bzw. vorher `rechnungsnummer` aus dem n8n-Upload |

Den Absender zeigen Tabelle und Kacheln nicht mehr eigens (keine Spalte, keine
Kachel-Zeile): Ist kein Lieferant bekannt, steht er klein und grau an der Stelle
des Lieferanten. Kontierungsformular und Detailansicht zeigen ihn weiterhin, er
ist die Grundlage der Zuweisungsregeln.

Rot markiert sind nur **KI-Werte**: was n8n beim Eingang mitgeschickt hat
(Rechnungsnummer, Betrag ohne QR-Code), solange nicht kontiert. Sie erscheinen
**rot und gepunktet unterstrichen** mit dem Hinweis «Automatisch erkannt – bei
der Kontierung prüfen» (auch für Screenreader). Als verlässlich und daher
unmarkiert gelten kontierte Werte, der Lieferant aus einer Zuweisungsregel,
der QR-Betrag und der Lieferant zur QR-IBAN (die IBAN ist maschinenlesbar,
die Zuordnung hat ein Admin hinterlegt; der eigentliche IBAN-Abgleich läuft
erst beim Speichern der Kontierung).

**KI-Werte bestätigen** (`src/services/kiBestaetigung.js`): In der Kontierung
sind Rechnungsnummer, Zahlungsziel und Betrag aus dem Upload rot umrandet und
haben am rechten Feldrand einen **grünen Haken** (`views/_ki_bestaetigen.ejs`).
Ein unverändert übernommener KI-Wert ohne Haken wird beim Speichern
**serverseitig abgelehnt** («… wurde automatisch erkannt: bitte prüfen und mit
dem Haken bestätigen oder korrigieren»), so lassen sich KI-Werte nicht
durchklicken. Wer den Wert selbst ändert, hat ihn geprüft: der Haken setzt
sich dann automatisch (`public/js/kontierung-ki.js`; ohne JS ist der Haken eine
normale Checkbox, die Serverprüfung gilt immer; ein reines Schreibweise-Komma
beim Betrag zählt nicht als Änderung). Offene Bestätigungen stehen nach dem Absenden als ruhiges, gelbes Banner
unter «Quelle», oberhalb der geteilten Ansicht (`views/_ki_banner.ejs`, nicht
fett, jeder Eintrag springt zum Feld) – nicht in der roten Liste «Bitte
korrigieren». Schon vor dem Absenden prüft der Browser
(`public/js/kontierung-pflicht.js`): Fehlen Pflichtfelder oder sind KI-Haken
offen, erscheint dasselbe Banner sofort mit Links zu den Feldern, statt der
flüchtigen Sprechblase des Browsers (die bei den Auswahllisten mit Suchfeld,
Konto und Lieferant, gar nicht erschien – die Seite scrollte nur hoch).
Ablehnen und Rapport prüfen keine KI-Haken. Der Hakenstatus bleibt beim
erneuten Anzeigen nach einem Fehler und im Prüf-Popup erhalten. Nach der Kontierung
(Überarbeitung nach Ablehnung) ist nichts mehr zu bestätigen.
**Aufsplitten:** Da die Teile Rechnungsnummer und Zahlungsziel übernehmen,
zeigt Schritt 1 des Aufsplitten-Assistenten (Abschnitt 5) diese beiden Felder
bei KI-Werten mit demselben Haken, dazu den Gesamtbetrag mit seinem Haken
(beim Öffnen aus dem Kontierungsformular übernommen, samt gesetzter Haken);
die bestätigten oder korrigierten Werte gehen an den Elternvorgang und alle
Teile.

**Korrigieren:** Die erkannten Werte sind nur vorausgefüllt. Im
Kontierungsformular lassen sich Rechnungsnummer, Zahlungsziel, Betrag und
Lieferant frei ändern; beim Speichern gilt, was im Formular steht, und
überschreibt den erkannten Wert. Auch der Rechnungsnummer-Duplikat-Check und
die Betrugserkennung prüfen den Formularwert, nicht den Upload. Nach der
Kontierung ist die Rechnungsnummer nicht mehr direkt änderbar (Freigabe 2
zeigt sie nur an): Ist sie falsch, lehnt Freigabe 2 ab, und die Rechnung
kommt zur Überarbeitung zurück in die Kontierung (Abschnitt 4).

## 1a. Pool-Weiterleitung an Personen

Ein additives Einzelrecht `pool_zuweisen` (siehe
[auth-und-rechte.md](auth-und-rechte.md)) erlaubt es, einen
`unzugewiesen`-Pool-Beleg direkt einer Person zuzuweisen
(`POST /pool/:id/zuweisen`), ohne selbst zu kontieren — identisch zum
Ergebnis von "Beanspruchen", nur mit fremder Zielperson. Wählbar sind
aktive Personen mit einer der vier Konto-Rollen (Freigeber1/2,
Stellvertreter1/2) auf mindestens einem aktiven Konto. Die Zielperson
kann den Beleg mit einer Pflicht-Bemerkung an die Gruppe zurücksenden
(`POST /kontierung/:id/an-gruppe-zurueck`) — er landet als "Rückläufer"
(drei `pool_rueckgesendet_*`-Spalten gesetzt) nicht in der normalen
Pool-Liste, sondern in einer eigenen Rückläufer-Sektion, nur für
`pool_zuweisen`-Inhaber sichtbar.

## 2. Kontierung (Status `zugewiesen`)

Nur die zugewiesene Person (bzw. bei SYNC-8-Eskalation an die
Admin-Gruppe: jede Person mit Rolle `superadmin`) darf
`GET/POST /kontierung/:id` aufrufen. Beim Absenden entscheidet das
Formular über drei mögliche Ausgänge:

```mermaid
flowchart TD
    A["POST /kontierung/:id"] --> B{"Aktion?"}
    B -- ablehnen --> R["Status: abgelehnt<br/>+ Ablehnungs-Mail (bei Admin-Eskalation an Admin-Gruppe)"]
    B -- kontieren --> C{"Interessenskonflikt<br/>erklärt?"}
    C -- nein --> D["Freigabe 1 erteilt (freigeber1)<br/>Status: freigabe2<br/>+ Mail an Freigeber 2"]
    C -- ja --> E{"bereits eskaliert ODER<br/>Stellvertreter1 ausgeschlossen?<br/>(siehe unten)"}
    E -- nein --> F["eskalierenFreigabe1<br/>zugewiesen_an = Stellvertreter1<br/>Status bleibt zugewiesen<br/>+ Mail an Stellvertreter1"]
    E -- ja --> G["eskalierenFreigabe1AnAdmin<br/>(SYNC-8)<br/>Status bleibt zugewiesen<br/>+ Mail an Admin-Gruppe"]
```

**Konto-Auswahl nach Buchungsart**: Jedes Konto hat eine Buchungsart (`rechnung`, `gutschrift` oder `beides`,
Admin → Konten). Bei «Rechnung» bietet die Auswahl nur Konten `rechnung` und `beides`, bei «Gutschrift» nur
`gutschrift` und `beides`; bei «Rapport» gilt kein Filter. Wechselt man den Typ und das gewählte Konto passt
nicht mehr, wird die Auswahl geleert und ein Hinweis erscheint (`public/js/kontierung-konto-filter.js`). Der
Server prüft zusätzlich in Kontierung und Aufsplitten (pro Zeile) und lehnt ein nicht passendes Konto ab
(«Dieses Konto kann nicht für Rechnungen/Gutschriften verwendet werden»). Bereits kontierte Vorgänge bleiben
unverändert, auch wenn ein Konto später umgestellt wird.

**Rechnung oder Gutschrift** (steht als erste Auswahl ganz oben im Formular, noch vor dem Konto, weil sie die Konto-Auswahl bestimmt): ein `typ`-Radio (Default `rechnung`) im
Kontierungsformular setzt `jobs.typ`. Der Betrag bleibt in der Datenbank in
beiden Fällen positiv — allein `typ` trägt die Bedeutung, es gibt keine
Vorzeichen-/Gegenbuchungslogik. Bei `gutschrift` ist das Zahlungsziel
optional (eine Gutschrift hat kein Fälligkeitsdatum), und das
Rechnungsnummer-Feld wird in der UI zu "Gutschriftnummer" umbeschriftet
(gleiche Spalte). Freigabe 1/2 laufen identisch zur normalen Rechnung, kein
Shortcut. Auch beim Aufsplitten (Abschnitt 5) wird der Typ gewählt; er gilt
für alle Teile gemeinsam.

**Strikte Freigeber1-Prüfung (optional, `/admin/module`)**: ist der
Schalter `kontierung_strikte_freigeber1_pruefung` aktiv, gilt Freigabe 1
nur noch als erteilt, wenn die kontierende Person tatsächlich Freigeber1
(oder bei laufender Eskalation: Stellvertreter1) des gewählten Kontos
ist. Andernfalls bleiben die erfassten Daten gespeichert, der Job bleibt
`zugewiesen`, wechselt aber an eine zuständige Person (`freigaben`-Eintrag
`freigabe1_weiterleitung`, Mail an sie) — SYNC-8-Admin-Eskalationen
bleiben davon ausgenommen. Per Default deaktiviert (`'0'`).

Das Weiterleitungsziel (`ermittleStriktesWeiterleitungsZiel` in
`src/services/kontierungZugriff.js`) ist nicht mehr zwingend
`konto.freigeber1_id`: Gewählt wird die erste der Personen
[Stellvertreter 1, falls eine Freigabe-1-Konflikteskalation läuft
(`freigabe1_eskaliert_von` gesetzt), sonst Freigeber 1; danach die jeweils
andere], die auf diesem Job keinen Freigabe-1-Interessenskonflikt erklärt hat
(`freigaben`-Eintrag `freigabe1_eskalation` oder Job-Feld `freigabe1_eskaliert_von`),
nicht die aktuelle Person und aktiv ist. Qualifiziert sich niemand, wird der
Job per `eskalierenFreigabe1AnAdmin` an die Admin-Gruppe eskaliert und diese
erhält die Mail.

Zusätzlich, unabhängig vom Ausgang: ein optional mit hochgeladener
**Beleg** (PDF/PNG/JPEG, z. B. bei Kreditkartenabrechnungen) wird per
`mergeBelegInPdf` (`src/services/belegAnhaengen.js`) als zusätzliche
Seite(n) in die bestehende Rechnungs-PDF eingefügt — als PDF durch
Seiten-Kopie, als Bild durch eine neue, bildgrosse Seite. Bilder dürfen
höchstens 40 Megapixel haben: Breite und Höhe werden vor dem Einbetten aus dem
Bildkopf gelesen (`pruefeBelegBild`), ein zu grosses oder nicht lesbares Bild wird
mit verständlicher Meldung abgelehnt, ohne es zu dekodieren. Beim Kontieren
läuft zuerst die **Betrugserkennung** (Prüfungen gegen die Lieferanten-Stammdaten,
Prüf-Popup, bei Bestätigung genau eine Warn-Mail an Freigeber 1 + 2; ohne QR-Code
die manuelle IBAN-Kontrolle mit den letzten 4 Zeichen; Lieferanten ohne
hinterlegte IBAN sind bei Überweisung/Dauerauftrag nicht wählbar — Details in
[qr-bill-und-betrugserkennung.md](qr-bill-und-betrugserkennung.md)). Danach laufen
mit hinterlegtem Kreditor zwei weitere nicht-blockierende Prüfungen: ein Duplikat-Check auf **Kreditor + Rechnungsnummer** — stimmt die
eingegebene Rechnungsnummer mit einem bereits vorhandenen Job desselben
Kreditors überein (auch ein `abgelehnter`, aber kein `geloescht`-Job zählt
mit), wird ein `freigaben`-Eintrag `rechnungsnummer_duplikat` geschrieben
und Freigeber 1+2 des gewählten Kontos sowie die kontierende Person per
Mail informiert (`typ: 'rechnungsnummer-warnung'`, siehe
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md)) —
die Kontierung wird dadurch nicht blockiert. Verglichen wird **nur innerhalb
desselben Kreditors**: dieselbe Nummer bei zwei verschiedenen Lieferanten löst
keine Warnung aus, weil jeder Lieferant eigenständig nummeriert (kurze Nummern
wie «1001» wären sonst ständige Fehlalarme). Mitgezählt werden auch Vorgänge,
deren Kreditor und Rechnungsnummer schon beim Eingang gesetzt wurden
(Zuweisungsregel + Vorbefüllung durch n8n), auch wenn sie noch nicht kontiert
sind — eine doppelt eingereichte Rechnung wird so schon bei der ersten
Kontierung erkannt. Schlägt diese Prüfung nicht an, folgt ein
**Doppelscan-Check** (`findMoeglicheDoppelrechnungen`): gleicher Kreditor,
gleicher Betrag (numerisch) und gleiches Zahlungsziel bei einem Job, der
höchstens 14 Tage vorher oder nachher eingegangen ist
(`DOPPELRECHNUNG_FENSTER_TAGE`; das Fenster verhindert Fehlalarme bei
monatlich gleichen Beträgen). Ohne Zahlungsziel (z. B. Gutschrift) entfällt
die Prüfung; Teile derselben aufgesplitteten Rechnung zählen nicht. Treffer
erzeugen einen `freigaben`-Eintrag `duplikat_verdacht` ("Mögliche doppelte
Rechnung festgestellt") und eine Mail `duplikat-warnung` an dieselben
Empfänger — ebenfalls ohne Blockade.

**Zurück in den Pool** (`POST /kontierung/:id/zurueck-in-pool`): setzt den
Job auf `unzugewiesen` zurück und löscht alle Konto-/Eskalations-Felder —
ein vollständiger Neustart. Optional kann ein "Hinweis-Konto" mitgegeben
werden, das den vermuteten richtigen Freigeber 1 per Mail informiert, ohne
den Job selbst zuzuweisen.

## 3. Freigabe 2 (Status `freigabe2`)

Autorisiert ist der **effektive Freigeber 2** des Kontos —
`stellvertreter2_id`, wenn der Job bereits einmal eskaliert wurde, sonst
`freigeber2_id` — bzw. die per Admin-Eingriff umgeleitete Person
(`freigabe2_umgeleitet_an`, siehe Abschnitt 8) — bzw. bei
SYNC-8-Eskalation jede `superadmin`-Person. Ein
harter Zusatz-Check verhindert, dass dieselbe Person, die Freigabe 1
erteilt hat, auch Freigabe 2 erteilen kann (Vier-Augen-Prinzip, siehe
[auth-und-rechte.md](auth-und-rechte.md)).

Damit ein Vorgang an dieser Sperre nicht hängen bleibt, prüft
`abschliessenFreigabe1` direkt nach Freigabe 1: Ist die Person, die Freigabe 1
erteilt hat, zugleich der effektive Freigeber 2 (typisch: Freigeber 2 vertritt
Freigeber 1 im Ferienmodus), geht Freigabe 2 sofort an die **Stellvertretung 2**
(`freigabe2_eskaliert_von`, Grund «Freigeber 2 hat bereits Freigabe 1
erteilt»). Ist auch diese ausgeschlossen (fehlt, inaktiv, hat Freigabe 1
erteilt, Konflikt erklärt) oder war Freigabe 2 schon umgeleitet, geht der
Vorgang an die Admin-Gruppe. Es entsteht kein Konflikt-Eintrag.

Die Umleitung gilt **nur für die Runde, in der die Sperre greift**. Erkannt
wird sie am Anfang der Begründung (`VIER_AUGEN_UMLEITUNG_PRAEFIX`):
`abschliessenFreigabe1` nimmt sie zuerst zurück (Ablehnung → Überarbeitung →
Freigabe 1 durch jemand anderen: Freigabe 2 liegt wieder beim Freigeber 2) und
prüft dann neu. Eskalationen wegen Interessenskonflikt oder Selbsteinreichung
bleiben bestehen, auch wenn eine Umleitung auf ihnen aufsetzte (deren Grund
steht dann hinter dem früheren, durch « — » getrennt).

Die umgeleitete Person sieht in Freigabe 2 einen Hinweis, warum der Vorgang
bei ihr liegt. Mail an die Admin-Gruppe und das Kennzeichen unter «Laufende
Vorgänge» («Vier-Augen-Umleitung» statt «Interessenskonflikt») richten sich
nach der Begründung.

Freigabe 2 zeigt die kontierten Angaben (Rechnungsnummer, Zahlungsziel,
Betrag, Konto) nur an und kann sie nicht ändern. Eine falsche Angabe wird per
Ablehnung zur Überarbeitung an die Kontierung zurückgegeben.

**Ein Konflikt gilt für alle Stufen (seit Prüfbericht 2026-12-05, H1):** Wer zu einem Beleg
auf irgendeiner Stufe einen Interessenskonflikt gemeldet hat (`hatKonfliktErklaert` in
`src/db/freigabenRepo.js`: Einträge `freigabe1_eskalation` oder `freigabe2_eskalation`, dazu
`freigabe1_eskaliert_von`; bei einem Teilbeleg zählt auch der Verlauf der Ursprungsrechnung),
darf ihn auf keiner Stufe freigeben, auch nicht als Ferienvertretung, als Superadmin oder nach
«Umhängen». Wer bei Freigabe 1 «befangen» meldete, bekommt den Beleg in Freigabe 2 also nicht
mehr; wäre diese Person die effektive Freigabe-2-Person, geht der Vorgang an die Admin-Gruppe,
und «Umhängen» bietet sie nicht als Ziel an. Die folgenden Absätze beschreiben die Sperre je
Stufe.

**Interessenskonflikt-Sperre, hart erzwungen**: Ein erklärter Konflikt gehört
zur Rechnung. Wer für diesen Job einen `freigaben`-Eintrag
`freigabe2_eskalation` hat, bekommt bei `/freigabe2/:id` immer 403 —
direkt zuständig, als Ferienvertretung oder als Superadmin — und sieht den
Job nicht unter „Meine Freigaben“. Erreicht ein Job Freigabe 2 erneut
(z. B. Admin-Umhängen → Ablehnung → Überarbeitung) und wäre die effektive
Freigabe-2-Person ein solcher Konfliktmelder, setzt `abschliessenFreigabe1`
`freigabe2_eskaliert_an_admin` und die „Freigabe 2 wartet“-Mail geht an die
Admin-Gruppe. Dasselbe gilt bei Freigabe 1: Konfliktmelder (Einträge
`freigabe1_eskalation` plus `freigabe1_eskaliert_von`) bekommen bei
`/kontierung/:id` und `/spesen-freigabe1/:id` 403; zurück in den Pool bzw.
an die Gruppe geben können sie einen Job weiterhin.

**Ausgeschlossene Stellvertretung → Admin-Gruppe**: Bevor eine
Konfliktmeldung an Stellvertreter 1 bzw. 2 geht, prüft
`ausschlussGrundFuerEskalationsziel` (`src/services/eskalationsZiel.js`), ob
diese Person den Vorgang überhaupt bearbeiten dürfte. Ausgeschlossen ist sie,
wenn sie fehlt, selbst die meldende Person ist, auf dieser Stufe schon einen
Konflikt erklärt hat (aus `freigaben`, also auch nach Umhängen oder
Pool-Rückgabe), bei Freigabe 2 schon Freigabe 1 erteilt hat oder die Spesen
selbst eingereicht hat. Dann geht der Vorgang direkt an die Admin-Gruppe; der
Ausschlussgrund steht im Eskalationsgrund und in der Admin-Mail. Gilt für
Kontierung, Aufsplitten (geprüft gegen den Verlauf der Originalrechnung),
Spesen-Freigabe 1, Freigabe 2 und die Umleitung bei Spesen-Selbsteinreichung
durch Freigeber 2.

```mermaid
flowchart TD
    A["POST /freigabe2/:id"] --> B{"Aktion?"}
    B -- ablehnen --> R["Status: abgelehnt<br/>+ Ablehnungs-Mail"]
    B -- Interessenskonflikt --> C{"bereits eskaliert?<br/>(freigabe2_eskaliert_von gesetzt)"}
    C -- nein --> D["eskalierenFreigabe2<br/>an Stellvertreter2<br/>Status bleibt freigabe2"]
    C -- ja --> E["eskalierenFreigabe2AnAdmin (SYNC-8)<br/>Status bleibt freigabe2"]
    B -- freigeben --> F["stampAndFinalize:<br/>Stempel-Seite mit Freigabe 1+2<br/>und vollständigem Verlauf anhängen"]
    F --> G{"RFC3161-TSA<br/>konfiguriert?"}
    G -- ja --> H["setZeitstempel (best effort,<br/>blockiert Abschluss nicht)"]
    G -- nein --> I
    H --> I["Status: abgeschlossen<br/>abgeschlossen_am gesetzt<br/>+ Mail-Trigger für n8n-Abholung entfällt<br/>(n8n pollt selbst)"]
```

Details zur PDF-Stempelung und zum Zeitstempel:
[zeitstempel-und-pruefbescheinigung.md](zeitstempel-und-pruefbescheinigung.md).

**Zahlungsdaten:** Bei einer Rechnung mit Swiss-QR-Bill zeigt Freigabe 2
Empfänger, IBAN, Referenz, QR-Betrag und den Abgleich mit den hinterlegten
Lieferanten-IBANs. Die Freigabe verlangt eine ausdrückliche Bestätigung,
bei Abweichungen eine zweite. Bei Spesen gilt dasselbe für IBAN und
Kontoinhaber aus ChurchTools. Gutschriften und Rechnungen ohne QR-Bill
lösen keine Zahlung aus. Der bestätigte Stand wird im Freigabe-Snapshot
eingefroren und auf die Stempelseite gedruckt; siehe
[export-und-zahlungsintegritaet.md](export-und-zahlungsintegritaet.md).

Ein Job bleibt hier nicht mehr unbegrenzt liegen: der
`freigabe2-erinnerungen`-Job schickt nach einer konfigurierbaren Frist
einen Reminder an den effektiven Freigeber 2 und übergibt den Job nach
einer weiteren Frist automatisch an die Admin-Gruppe (dieselbe
`freigabe2_eskaliert_an_admin`-Übergabe wie beim Interessenskonflikt
oben). Details:
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#freigabe2-erinnerungen).

## Bedienung (Apple-Design-Durchgang)

Was Anwender bei den Schritten sehen:

- **Sendestatus:** Jeder POST-Knopf zeigt nach dem Klick einen Spinner und
  ist gesperrt, bis die Antwort da ist (kein Doppelabsenden). Kommt nach
  15 Sekunden keine Antwort (z. B. Netzfehler) oder geht man mit „Zurück“ auf
  die Seite, wird der Knopf wieder freigegeben.
- **Fehler im Formular:** Fehler stehen direkt am Feld; oben fasst
  „Bitte korrigieren:“ sie zusammen, jeder Eintrag springt zum Feld. Eine
  Begründung ist beim Interessenskonflikt und beim Ablehnen Pflicht (das
  Feld beschriftet das mit „bei Ablehnung Pflicht“).
- **Ablehnen** (Kontierung, Freigabe 2, Spesen-Freigabe 1) fragt in einem
  Dialog nach der Begründung.
- **„In den Pool legen“** aus der Aufgabenliste öffnet denselben
  Hinweis-Konto-Dialog wie in der Kontierung. Das Zuweisen im Pool geschieht
  ohne Seitenneuladen.
- **Kontierung:** „Kontieren“ und „Ablehnen“ sind sichtbar, alle anderen
  Aktionen (Zurück in den Pool, An Gruppe zurücksenden, Aufsplitten,
  KK-Abrechnung übergeben – Letzteres als Dialog) stehen unter
  „Weitere Aktionen“.
- **Freigabe 2:** Ein Entscheidungsblock zeigt Betrag (gross hervorgehoben),
  Lieferant und Konto; eine IBAN-Abweichung ist rot hervorgehoben. Hinweise zu
  den Zahlungsdaten (IBAN, QR-Betrag, ungültiger QR-Code) stehen mit der
  zugehörigen Bestätigung «Ich habe die Abweichung geklärt» in einem gelben
  Kasten «Abweichung — bitte klären und bestätigen».
- **Aufgabenliste:** Abschnitte mit Zähler, Spalte/Kachelwert „Betrag“,
  Begriff „Lieferant“. Ganze Kacheln sind klickbar; der Vorschau-Dialog
  öffnet über das Vorschaubild.
- **Bestätigungen** (Backup löschen, Prüfnummer senden, ungespeicherter
  Kommentar) erscheinen als Bootstrap-Dialog statt als Browser-Popup.

## 4. Ablehnung, Überarbeitung, Löschung

- **Ablehnen** ist sowohl bei der Kontierung (`zugewiesen`) als auch bei
  Freigabe 2 (`freigabe2`) möglich — eine Rechnung muss nicht erst beide
  Stufen durchlaufen, um als ungültig/doppelt erkannt zu werden.
- **Überarbeiten** (`POST /abgelehnt/:id/ueberarbeiten`): nur die Person,
  der die Rechnung zum Zeitpunkt der Ablehnung zugewiesen war (bzw. bei
  Admin-Eskalation: `superadmin`), kann sie zurück auf `zugewiesen`
  setzen und erneut kontieren.
- **Zurück in den Pool** (`GET/POST /admin/abgelehnt/:id/pool`, Recht
  `abgelehnt_verwalten`): Die Administration bringt eine abgelehnte Rechnung
  ohne Überarbeitung wieder in Umlauf. Begründung Pflicht (mindestens 10
  Zeichen); Konto, Zuweisung, Eskalationen und Ablehnung werden zurückgesetzt.
  Verlaufseintrag `admin_umzuweisung`, Audit-Ereignis `workflow_eingriff`, Mail
  an die bisher zugewiesene Person (nicht an inaktive und nicht an die handelnde
  Person selbst). Nicht für Spesen und Kreditkartenabrechnungen.
- **Endgültige Löschung** (`POST /admin/abgelehnt/:id/loeschen`,
  Recht `abgelehnt_verwalten`): nur für Rechnungen im Status `abgelehnt`,
  mit Pflicht-Begründung und Bestätigungs-Checkbox. **Selbstschutz**: wer
  die Rechnung selbst abgelehnt hat, darf sie nicht auch selbst löschen —
  das verhindert, dass eine einzelne Person eine Rechnung komplett aus dem
  System entfernen kann. Technisch ein **Soft-Delete**: die Zeile bleibt
  mit Status `geloescht` erhalten (PDF/Thumbnail ebenfalls), zusätzlich
  wird ein unveränderlicher Protokoll-Eintrag in `job_loeschungen`
  geschrieben (siehe [datenmodell.md](datenmodell.md)).

## 5. Aufsplitten (Status `zugewiesen` → `aufgesplittet`)

> Die Splitting-Logik selbst (Schritte 2–3 unten) lebt seit der
> Kreditkarten-Belege-Erweiterung in einem gemeinsamen Service
> `src/services/aufsplitten.js` (`erzeugeTeilJobs`), den sowohl
> `POST /kontierung/:id/aufsplitten` als auch der Kreditkarten-Abgleich
> nutzen — ein als Kreditkartenabrechnung markierter Job durchläuft nicht
> dieses Aufsplitten-Formular, sondern eine eigene Abgleich-Seite mit
> leicht abweichendem Verhalten bei fremden Konten. Details:
> [kreditkarten-belege.md](kreditkarten-belege.md).

Für Sammelrechnungen/Kreditkartenabrechnungen, die auf mehrere Konten
verteilt werden müssen. Das Aufsplitten ist ein **Assistent auf der
Kontierungsseite** (`views/_aufsplitten_assistent.ejs`,
`public/js/aufsplitten-assistent.js`): «Weitere Aktionen» → «Rechnung
aufsplitten» ersetzt rechts das Kontierungsformular (samt Verlauf und
Kommentaren), der Beleg bleibt links stehen und läuft ab 992 px beim Scrollen
mit; darunter gilt der Umschalter «Beleg / Formular». Eine eigene Seite und
ein Popup gibt es dafür nicht: `GET /kontierung/:id/aufsplitten` prüft die
Zuständigkeit und leitet auf `/kontierung/:id?aufsplitten=1` (offener
Assistent) um; abgesendet wird einmal am Schluss an
`POST /kontierung/:id/aufsplitten`.

Ein **Teilbeleg** (`aufgesplittet_von` gesetzt) kann nicht noch einmal
aufgesplittet werden: Der Menüeintrag und der Assistent fehlen, `GET`/`POST
/kontierung/:id/aufsplitten` antworten mit 409, und `markJobAufgesplittet`
ändert nur Belege ohne `aufgesplittet_von`. Eine Gruppe in der Gruppe würde
nie exportiert, weil die Elterngruppe auf lauter abgeschlossene Teile wartet
(seit 1.4.17). Wer anders aufteilen will, lehnt den Teil ab.

### Die drei Schritte

| Schritt | Inhalt | «Weiter» erst, wenn |
|---|---|---|
| 1. Rechnung | Typ, Lieferant, Gesamtbetrag, Versandkosten (optional), bei KI-Werten Rechnungsnummer/Zahlungsziel, ohne QR-Code ggf. die letzten 4 Zeichen der IBAN | Pflichtfelder gültig, KI-Haken gesetzt, Versandkosten kleiner als der Gesamtbetrag |
| 2. Teile | je Teil Konto, «Teilbetrag ohne Versand», Position, Beleg, «Konflikt»; laufende Anzeige «Verteilt X von Y – offen Z» (bzw. «Z zu viel»), Y = Gesamtbetrag − Versandkosten; Begründung | mindestens zwei Teile mit Konto und Betrag, nichts offen und nichts zu viel; Begründung bei einem Konflikt auf einem eigenen Konto |
| 3. Prüfen | je Teil Konto, Teilbetrag ohne Versand, Versandanteil, Total; Summe gegenüber dem Gesamtbetrag | Knopf «Aufsplitten» |

«Zurück» und «Weiter» stehen oben im Schritt-Kopf («Schritt n von 3») und am
Ende von Schritt 1 und 2; Eingaben bleiben beim Wechseln erhalten, Enter in
einem Eingabefeld wirkt wie «Weiter». Beim ersten Öffnen werden aus dem
Kontierungsformular nur Typ, Gesamtbetrag und Lieferant übernommen, bei
automatisch erkannten Werten auch Rechnungsnummer, Zahlungsziel und die
KI-Haken — nicht Konto, Begründung und Beleg. «Abbrechen» zeigt wieder
das Kontierungsformular mit dessen unveränderten Eingaben, ohne die Seite neu
zu laden. Lehnt der Server das Absenden ab, kommt die Kontierungsseite mit
offenem Assistenten und allen Eingaben zurück: in Schritt 1, wenn ein Fehler
die Angaben zur Rechnung betrifft, sonst in Schritt 2, beim Prüf-Popup und bei
einer PDF-Störung (503) in Schritt 3. Belegdateien müssen neu gewählt werden,
angelegt wird dabei nichts. Ohne JavaScript stehen alle drei Schritte
untereinander.

### Versandkosten

- Freiwilliges Feld, leer = 0, gleiches Zahlenformat wie die Beträge; sie
  müssen kleiner als der Gesamtbetrag sein.
- **Gesamtbetrag = Summe der Teilbeträge + Versandkosten**, geprüft in ganzen
  Rappen. Die Teilbeträge werden also **ohne Versand** erfasst.
- Jeder Teil bekommt den gleichen Anteil (Versandkosten ÷ Anzahl Teile, auf
  Rappen abgerundet), der Rest geht an den **letzten Teil**. Die Höhe des
  Teilbetrags spielt keine Rolle. Beispiel: 10.00 auf drei Teile ergibt
  3.33, 3.33 und 3.34.
- Der gespeicherte Betrag eines Teils ist Teilbetrag + Anteil. Ist der Anteil
  grösser als 0, wird die Position ergänzt: «Pos. 2 (inkl. Versand 3.33)»,
  ohne eigene Position «inkl. Versand 3.33».
- Gilt für Rechnung und Gutschrift gleich. Verbindlich rechnet der Server
  (`verteileVersandkosten`, `positionMitVersand` in
  `src/services/aufsplitten.js`); die Anzeige im Browser ist eine Vorschau.
  Die Versandkosten selbst werden nicht als eigenes Feld gespeichert.
- Der Kreditkarten-Abgleich kennt das Feld nicht.

### Was beim Absenden passiert

1. Die Person hat den **Typ** (Rechnung/Gutschrift, vorbelegt aus dem
   Kontierungsformular bzw. dem gespeicherten `typ`), den
   Gesamtbetrag und mindestens zwei Teile
   (Konto + Betrag, optional eine Freitext-**Position auf der Rechnung**
   wie "Pos. 3", optional eigener Beleg pro Teil) erfasst; die Summe der Teile
   muss dem Gesamtbetrag abzüglich Versandkosten entsprechen. Der Typ wird auf
   dem Ursprungs-Job und auf jedem Teil-Job gespeichert — eine Mischung
   innerhalb eines Belegs gibt es nicht. Der Typ des Ursprungs-Jobs ist
   massgeblich für die Zahlungsart der Splitgruppe.
   Der **Lieferant** ist Pflicht (ein Feld für alle Teile, nur aktive und
   vollständige Lieferanten; vorgewählt aus dem Kontierungsformular bzw.
   `job.kreditor_id`) und wird vor dem Anlegen der Kinder am Ursprungs-Job
   gespeichert, die Teil-Jobs übernehmen ihn.
   Vor dem Anlegen läuft die Betrugserkennung **einmal pro Rechnung**: Lieferant
   ist der gewählte, Betrag der **Gesamtbetrag**, und es gibt
   höchstens eine IBAN-Endung (ohne QR-Code, bei Typ Rechnung und IBAN-pflichtigem
   Lieferanten). Ohne Bestätigung im Prüf-Popup wird nichts angelegt; danach geht
   **eine** Warn-Mail an Freigeber 1 + 2 aller Teil-Konten und die splittende
   Person, und jedes Kind bekommt die bestätigten Auffälligkeiten. Beim
   Kreditkarten-Abgleich gibt es kein Popup, nur eine nicht blockierende
   IBAN-Warnung, unabhängig von der Zahlungsart. Siehe
   [qr-bill-und-betrugserkennung.md](qr-bill-und-betrugserkennung.md#aufsplitten).
   **Pflichtfelder und Grenzen (Prüfbericht 2026-12-05, H3/M2):** Rechnungsnummer und
   Zahlungsziel verlangt der Server auch beim Aufsplitten (bei Typ Rechnung wie in der
   Kontierung), damit die Doppelprüfung der Rechnungsnummer greift. Höchstens **25 Teile**;
   jeder Teilbetrag ist grösser als 0, der Gesamtbetrag höchstens 9 999 999.99; das Zahlungsziel
   muss ein echtes Datum sein und darf höchstens zehn Jahre entfernt liegen.
2. Der Ursprungs-Job wird auf `aufgesplittet` gesetzt und bleibt als
   historische Referenz stehen — er selbst gilt nie als freigegeben oder
   abgelehnt.
3. Für **jeden Teil** entsteht ein komplett unabhängiger neuer Job (eigene
   PDF-Kopie, eigener Freigabe-Verlauf), inkl. des Rechnungsnummer-Duplikat-Checks
   wie im normalen Kontierungsformular (Abschnitt 2):
   - Konto gehört der aufsplittenden Person selbst → sofort Freigabe 1
     erteilt, direkt Status `freigabe2` (analog zum Normalfall ohne
     Konflikt).
   - Konto gehört ihr, aber mit erklärtem Interessenskonflikt → wie beim
     Normalfall an Stellvertreter1 bzw. Admin eskaliert.
   - Konto gehört ihr **nicht** → landet als `unzugewiesen`-Teil-Job mit
     Hinweis-Konto zurück im Pool (Freigeber 1 des Ziel-Kontos bekommt
     eine Hinweis-Mail).


**Teilbelege später ändern (Prüfbericht 2026-12-05, H2):** Wird ein Teilbeleg nach einer
Ablehnung oder aus dem Pool neu kontiert, bleiben **Lieferant und Typ** der Ursprungsrechnung
fest; der Betrag darf sich ändern. Vor dem Gruppenexport prüft `gruppenAbweichung`
(`src/services/exportSnapshot.js`), ob die Teile noch zur Gesamtrechnung passen (Summe der nicht
gelöschten Teile in Rappen, gleicher Lieferant). Stimmt das nicht, etwa weil ein Teil gelöscht
wurde, wird die Gruppe **nicht** exportiert, sondern erscheint unter Admin → Vorgänge → Altfälle zur Entscheidung. Sind **alle**
Teile gelöscht, gilt die ganze Rechnung als gelöscht (sonst bliebe sie für immer `aufgesplittet`
und in keiner Liste sichtbar).

**Hinweis-Mail bei fremdem Konto:** Die Mail mit dem Link zum Pool bekommt Freigeber 1 des
Ziel-Kontos nur, wenn er den Pool auch öffnen kann (Buchhaltung, `siehtPool` in
`src/services/aufsplitten.js`); sonst entfällt sie, weil der Link ins Leere führte. Der Teil
liegt dann mit Hinweis-Konto im Pool, wo ihn die Buchhaltung sieht. Dasselbe gilt für «Zurück in
den Pool» mit Hinweis-Konto.

## 6. Splitgruppen — kombinierter Export statt N Einzel-Buchungen

Ohne weiteres Zutun würde jeder Teil-Job aus Abschnitt 5 einzeln über
Abschnitt 7 an n8n/Bexio geliefert — eine aufgesplittete Rechnung mit drei
Konten entstünde als drei unzusammenhängende Bexio-Buchungen. Stattdessen
führt `pruefeUndFinalisiereSplitGruppe`
(`src/services/splitGruppenExport.js`) eine **Splitgruppe** (alle
Teil-Jobs mit demselben `aufgesplittet_von`-Elternjob) zu einem einzigen
Dokument zusammen, sobald **alle** ihre Teile `abgeschlossen` sind (weder
offen noch abgelehnt/gelöscht):

- Die Original-Belegseiten jedes Teils werden 1:1 kopiert, dahinter **eine
  gemeinsame** Stempel-/Verlaufsseite (`stampGruppenDokument`,
  `src/services/pdfStamp.js`) mit allen Konten, Positionen (Freitext aus
  Abschnitt 5) und allen Freigabe-1/2-Einträgen jedes Teils.
- Das Ergebnis wird RFC3161-zeitgestempelt wie ein normaler Job (siehe
  [zeitstempel-und-pruefbescheinigung.md](zeitstempel-und-pruefbescheinigung.md))
  und in `jobs.gruppe_pdf_pfad`/`gruppe_zeitstempel_*` **auf dem
  Elternjob** abgelegt — der Elternjob (Status bleibt `aufgesplittet`)
  wird dadurch selbst zum Abholobjekt für n8n, nicht mehr seine Kinder
  einzeln (siehe [n8n-schnittstelle.md](n8n-schnittstelle.md)).
- Positionen, Freigaben und die gemeinsame Zahlung stammen aus den
  Freigabe-Snapshots der Teile und werden als unveränderlicher
  Gruppen-Snapshot (`gruppe_freigabe_snapshot`) zusammen mit dem Dokument
  gespeichert. Fehlt ein Snapshot oder haben die Teile unterschiedliche bzw.
  unbestätigte Zahlungsdaten, entsteht kein Dokument; die Gruppe erscheint
  unter Admin → Vorgänge → Altfälle.
- Ausgelöst wird der Merge-Versuch direkt nach Abschluss des jeweils
  letzten offenen Geschwister-Teils und nach Auflösung einer blockierenden
  Ablehnung; der Hintergrund-Job `split-gruppen-nachholen` holt einen
  gescheiterten oder noch unvollständigen Merge alle 15 Minuten nach
  (siehe [geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md)).

## 7. Abholung und Archivierung

Nach `abgeschlossen` übernimmt n8n: `GET /api/n8n/jobs/abholbereit` liefert
die Liste. Der neue Archivablauf schreibt einen Exportnachweis fest und
verlangt nach Ablage in Paperless eine Quittung mit Dokument-ID und Dateihash.
Der alte `abholung-bestaetigen`-Endpunkt setzt nur `abgeholt`, ohne Dateien zu loeschen.
Erst mit Archivquittung, nach sieben Tagen und erneutem Hashvergleich darf
`pdf-bereinigung` die lokale Datei entfernen und `archiviert` setzen.
Siehe [Archivvertrag](n8n-paperless-archivierung.md) und
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md).

## 8. Admin-Eingriff: laufende Vorgänge umhängen

Unter **Admin → Vorgänge → Laufende Vorgänge** (`/admin/vorgaenge`, Recht
`vorgaenge_einsehen`) stehen alle Vorgänge in `unzugewiesen`, `zugewiesen`,
`freigabe2` und `abgelehnt` mit aktuell zuständiger Person und
voraussichtlicher Freigabe-2-Person. Mit `workflow_eingreifen` lässt sich ein
Vorgang auf der Detailseite mit Pflicht-Bemerkung (mind. 10 Zeichen) an eine
andere Person mit Konto-Rolle übergeben:

| Phase | Wirkung |
|---|---|
| `unzugewiesen` | wird `zugewiesen` an die Zielperson (wie Pool-Weiterleitung) |
| `zugewiesen` / `abgelehnt` | `zugewiesen_an` = Zielperson, Admin-Eskalation bei Freigabe 1 aufgehoben |
| `freigabe2` | `freigabe2_umgeleitet_an` = Zielperson, Admin-Eskalation aufgehoben, Erinnerungsuhr startet neu |

Die bisher zuständige Person verliert den Zugriff. Ausgeschlossen sind die
aktuell zuständige Person, bei Freigabe 2 die Person mit Freigabe 1 und alle
Konfliktmelder dieser Stufe, bei Kontierung alle Konfliktmelder bei Freigabe 1,
bei Spesen die einreichende Person. Abgelehnte Spesen sind nicht umhängbar,
ebenso eine Spesenposition ohne Konto. Hängende Spesen vor Freigabe 2 werden
nur hier gelöst, nicht über die [Sync-Übersicht](personen-sync.md).
Die strikte Freigeber1-Prüfung bleibt in Kraft. Jeder Eingriff erzeugt einen
`freigaben`-Eintrag `admin_umzuweisung` und Mails (`admin-umzuweisung`, immer
sofort) an neue und bisherige Person.

**Effektive Freigabe-2-Person**: Admin-Eskalation → `freigabe2_umgeleitet_an`
→ Stellvertreter 2 (nach Konflikt) → Freigeber 2, danach Ferienvertretung.
Umgesetzt einmal als `getEffectiveFreigeber2Id` und einmal als
`EFFEKTIVER_FREIGEBER2_SQL` (`src/db/jobsRepo.js`). Die Umleitung endet bei
Abschluss, Ablehnung, Admin-Eskalation und jedem Pool-Reset. Erklärt die
umgeleitete Person einen Interessenskonflikt, geht der Vorgang direkt an die
Admin-Gruppe.

**Umhängen setzt Konflikte nicht zurück**: Das Umhängen ändert nur
Routing-Felder (`zugewiesen_an`, `freigabe2_umgeleitet_an`, Admin-Flags).
Die Sperre für Konfliktmelder liest den `freigaben`-Verlauf und greift im
Moment des Handelns (siehe Abschnitt 3), auch wenn der Vorgang später über
Ablehnung und Überarbeitung wieder bei einer gesperrten Person landen
würde. Der Hinweis zur strikten Freigeber1-Prüfung auf der Detailseite nennt
das tatsächliche Weiterleitungsziel (`ermittleStriktesWeiterleitungsZiel`)
bzw. die Admin-Gruppe.

**„Hängt“ in der Übersicht** ist exakt die Menge, die `listStalledJobs`
liefert (siehe unten); ein `freigabe2`-Job, der bereits an die Admin-Gruppe
eskaliert wurde, gilt nie als „überfällig“.

**„Meine abgeschlossenen“** (`listAbgeschlossenJobsForPerson`) enthält
zusätzlich Jobs, bei denen die Person einen `freigaben`-Eintrag mit Rolle
`freigeber2` hat — so sieht auch die nach einer Admin-Umleitung freigebende
Person den Vorgang dort.

## 9. Rapporte (Status `kenntnisnahme`)

Ein **Rapport** ist ein Beleg, der nicht bezahlt, sondern nur **zur Kenntnis**
weitergegeben wird (z. B. ein Bericht oder eine Mitteilung, die per Scanner
oder Mail im Pool landete). Er durchläuft weder Freigabe 1 noch Freigabe 2,
hat kein Konto, keinen Kreditor und keinen Betrag; `jobs.typ` ist `rapport`.

**Nie an sich selbst:** Wer einen Beleg als Rapport markiert, kann sich nicht selbst als
Empfänger wählen (die eigene Person fehlt in der Auswahl, und der Server streicht sie); ein
Rapport braucht mindestens eine andere Person. Auch die Administration kann die markierende
Person nicht nachträglich als Empfänger einsetzen.

**Voraussetzung:** Das Modul ist unter **Admin → Module** eingeschaltet
(`modul_rapporte_aktiv`, Default aus). Ist es aus, fehlt die Auswahl in der
Kontierung; bereits markierte Rapporte laufen weiter.

```mermaid
flowchart TD
    A["Kontierung (Status zugewiesen):<br/>Typ «Nur zur Kenntnis (Rapport)»"] --> B["alle aktiven Personen sind Empfänger,<br/>Bemerkung optional"]
    B --> C["Status kenntnisnahme<br/>je Person eine Zeile in kenntnisnahmen<br/>Mail rapport-zuweisung"]
    C --> D{"Person öffnet /rapporte/:id<br/>und bestätigt"}
    D --> E["bestaetigt_am gesetzt<br/>freigaben: rapport_bestaetigt"]
    E --> F{"noch offene<br/>Empfänger:innen?"}
    F -- ja --> D
    F -- nein --> G["finalisiereRapport: Seite<br/>«Zur Kenntnis genommen» stempeln,<br/>TSA falls konfiguriert"]
    G --> H["Status abgeschlossen<br/>→ n8n-Archivierung (Paperless)"]
    C -. "vor der ersten Bestätigung" .-> I["Aufheben: zurück zu zugewiesen<br/>(Markierer:in oder workflow_eingreifen)"]
```

**Markieren.** In der Kontierung gibt es neben Rechnung und Gutschrift den
dritten Typ «Nur zur Kenntnis (Rapport)». Zulässig ist das nur für Belege aus
Scanner/Lieferant, die weder aufgesplittet noch Teil einer Kreditkarten-
Abrechnung sind. Empfänger sind **alle aktiven Personen**; die Bemerkung ist
optional (max. 2000 Zeichen). Es entstehen ein `freigaben`-Eintrag
`rapport_markiert` und je Empfänger:in ein Eintrag in `kenntnisnahmen` sowie
eine Mail `rapport-zuweisung` (folgt der Bündelungswahl). Rechnungs-
spezifische Felder (Konto, Betrag, Eskalationsmerker) werden zurückgesetzt.

**Bestätigen.** Nur die namentlich zugeteilte Person darf bestätigen
(`GET /rapporte/:id`, `POST /rapporte/:id/bestaetigen`); eine Ferienmodus-
Stellvertretung gibt es hier **nicht**. Offene Rapporte erscheinen im Pool in
der Sektion «Zur Kenntnis» und im Badge der Navigation. Mit der letzten
Bestätigung stempelt `finalisiereRapport` eine Seite «Zur Kenntnis
genommen» (Empfänger:innen mit Zeitpunkt, Bemerkung, Kommentare) an das PDF,
holt bei konfigurierter TSA einen Zeitstempel und setzt `abgeschlossen`. Der
Rapport erscheint dann unter **Meine Abgeschlossenen**. Wird der letzte
offene Empfänger entfernt und liegt mindestens eine Bestätigung vor, schliesst
der Job `rapport-erinnerungen` den Rapport nach.

**Aufheben.** `POST /kontierung/:id/rapport-aufheben` — durch die
markierende Person oder mit `workflow_eingreifen` — setzt den Rapport
zurück auf `zugewiesen` (an die markierende Person), solange **keine**
Bestätigung vorliegt. Offene Zeilen werden mit `entfernt_am` markiert,
`freigaben`: `rapport_markierung_aufgehoben`. Nach der ersten Bestätigung ist
Aufheben gesperrt.

**Erinnerung und Eskalation.** Der Job `rapport-erinnerungen` mailt jeder
offenen Person nach `rapport_reminder_stunden` (Default 72) einen Reminder
(`rapport-reminder`) und eskaliert **einmal je Rapport** nach
`rapport_eskalation_stunden` (Default 168) an `rapport_eskalation_empfaenger`
(leer = Admin-Gruppe; Mail `rapport-eskalation`). Inaktive oder nicht
auflösbare Empfänger:innen werden nicht erinnert, aber sofort eskaliert.
Einstellungen: **Admin → Einstellungen → Benachrichtigungen**. Details:
[geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#rapport-erinnerungen).

**Admin-Eingriff.** Unter **Admin → Vorgänge** (`/admin/vorgaenge`) tragen
Rapporte die Art «Rapport» und die Anzeige «n von m» bestätigt; Filter
`?typ=rapport`. Mit `workflow_eingreifen` lassen sich je offener Empfänger:in
**Ersetzen** (neue Person, per Mail informiert) oder **Entfernen** und die
ganze Markierung **Aufheben**; Ersetzen/Entfernen verlangen eine Begründung
von mindestens 10 Zeichen. Das allgemeine Umhängen (Abschnitt 8) gibt es für
Rapporte nicht. Bestätigte Zeilen bleiben unveränderlich.

**Archivierung.** Abgeschlossene Rapporte exportiert n8n über eigene
Endpunkte `/api/n8n/rapporte/*` ausschliesslich nach Paperless (kein Bexio,
keine Zahlung) — siehe [n8n-paperless-archivierung.md](n8n-paperless-archivierung.md#rapporte).
`/api/n8n/jobs/*` liefert für Rapporte 404. `pdf-bereinigung` archiviert
quittierte Rapporte nach sieben Tagen wie Rechnungen.

## "Stalled Jobs" — blockierte Rechnungen

Ein Job "hängt", wenn die für den nächsten Schritt zuständige Person
deaktiviert wurde oder in ChurchTools nicht mehr auflösbar ist (erkannt
vom nächtlichen Personen-Sync). **Admin → Betrieb → Sync-Übersicht** listet solche
Jobs mit einer Force-Freigeben-Funktion — siehe
[personen-sync.md](personen-sync.md#stalled-jobs).

Daneben erkennt **Admin → Vorgänge → Laufende Vorgänge → Probleme** auch Sackgassen, bei denen
die zuständige Person zwar aktiv ist, den Vorgang aber nicht bearbeiten darf (`blockiertGrund`
in `src/services/vorgaengeUebersicht.js`): nach einem Rollenwechsel am Konto, wenn die
Ferienvertretung gesperrt ist (Vier-Augen-Prinzip oder gemeldeter Konflikt), wenn in der
Admin-Gruppe niemand freigeben darf, oder wenn ein Rapport auf eine deaktivierte Person wartet.
Ausweg ist jeweils «Umhängen».

**Deaktiviertes Konto:** Belege in Freigabe 2 laufen normal zu Ende. Ein zugewiesener oder
abgelehnter Beleg lässt sich nicht mehr auf das deaktivierte Konto kontieren; die Kontierung
zeigt einen Hinweis und verlangt ein anderes Konto oder «zurück in den Pool».

## Ferienmodus — Abwesenheits-Stellvertretung

Unabhängig vom oben beschriebenen Status-Modell kann jede Person unter `/ferienmodus` einen
Zeitraum mit gewähltem Stellvertreter hinterlegen (`personen.ferienmodus_von`/`ferienmodus_bis`/
`ferienmodus_stellvertreter_id`). Solange der Zeitraum läuft, gilt additiv — kein Job wird
umgeschrieben (`zugewiesen_an`, `konten.freigeber1_id`/`freigeber2_id` bleiben unverändert):

- der Stellvertreter kann `zugewiesen`-Jobs der abwesenden Person kontieren
- der Stellvertreter kann `freigabe2`-Jobs freigeben, deren effektiver Freigeber2 die abwesende
  Person ist
- beide Aufgaben erscheinen im `/pool`-Dashboard des Stellvertreters, zusätzlich zu dessen eigenen
- die abwesende Person behält währenddessen ihren eigenen Zugriff unverändert
- erteilt die Vertretung Freigabe 1 und ist sie selbst Freigeber 2 des Kontos, geht Freigabe 2
  automatisch an die Stellvertretung 2 bzw. die Admin-Gruppe (siehe Abschnitt 3)

Die Vertretung wird nur einen Schritt weit aufgelöst (keine Kette A → B → C). Damit keine
Vertretung ins Leere läuft, lehnt das Speichern unter `/ferienmodus` zwei Fälle mit einer
Fehlermeldung ab, sobald sich die Zeiträume an mindestens einem Tag überschneiden
(`abwesenheitImZeitraum`, `vertreteneImZeitraum` in `src/services/vertretung.js`):

- die gewählte Stellvertretung hat für diese Zeit selbst einen Ferienmodus eingetragen (deckt
  auch die gegenseitige Vertretung ab)
- die Person ist für diese Zeit selbst als Stellvertretung einer anderen aktiven Person
  eingetragen

Gegenseitige Vertretung in getrennten Zeiträumen bleibt erlaubt. Wer zuerst einträgt, hat
Vorrang; die zweite Person muss sich mit der ersten absprechen.

Details zur Autorisierung: [auth-und-rechte.md](auth-und-rechte.md#ferienmodus--additive-abwesenheits-stellvertretung).
