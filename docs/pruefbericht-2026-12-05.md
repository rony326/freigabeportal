# Prüfbericht «Anwender ohne Anleitung» (Dezember 2026)

Stand: 2026-12-05, Codestand `735b646` (v1.4.17 + 1 Commit). Geprüft wurde eine
**lokale Instanz** des echten Portals (kein Testmodus) mit nachgebildetem
ChurchTools und abgefangenem Mailversand. Das Live-Portal wurde nicht berührt,
am Code wurde während der Prüfung nichts geändert. Die Behebung danach steht in
Abschnitt 7.

## 1. Kurzfassung

Das Portal ist gegen Angriffe von aussen und gegen neugierige Anwender gut
geschützt: Zugriffsrechte, CSRF, Sitzungen, Datei-Uploads, Downloads und die
Maschinen-Schnittstellen haben jedem Versuch standgehalten, und auf rund
60 Seiten wurde kein einziger eingeschleuster Schadtext ungefiltert angezeigt.
Auch die Wettlauf-Fälle (doppelt klicken, gleichzeitig freigeben und ablehnen)
sind sauber gelöst.

Die Schwächen liegen in der **Fachlogik bei Sonderfällen**. Vier Befunde halte
ich für kritisch:

| Nr. | Befund | Warum kritisch |
|---|---|---|
| H1 | Ein erklärter Interessenskonflikt gilt nur für die Stufe, in der er erklärt wurde. Wer bei Freigabe 1 «befangen» gemeldet hat, kann dieselbe Rechnung später in Freigabe 2 freigeben. | Hebelt die Befangenheitsregel aus, ohne dass jemand etwas Verbotenes tun muss. |
| H2 | Teilbelege einer aufgesplitteten Rechnung lassen sich nachträglich ändern oder löschen. Die Gruppe wird trotzdem exportiert, auch wenn die Teile nicht mehr zur Rechnungssumme passen. | Falsche Buchungsdaten gehen ohne Warnung an n8n/Bexio. |
| H3 | Beim Aufsplitten werden Rechnungsnummer und Zahlungsziel serverseitig nicht verlangt. | Pflichtfelder und die Doppelprüfung der Rechnungsnummer lassen sich über das Aufsplitten umgehen. |
| H4 | Die Vorschaubilder im Pool zählen gegen die Anfragegrenze je Person. Bei 40 Belegen sperrt das Portal eine Person nach etwa sieben Seitenaufrufen für bis zu 15 Minuten aus. | Trifft die Buchhaltung im normalen Alltag, nicht erst bei einem Angriff. |

Dazu kommen mehrere **Sackgassen** (Abschnitt 3, M1): Vorgänge, die niemand
mehr freigeben kann und die in keiner Problemliste erscheinen. Sie sind nicht
gefährlich, aber sie bleiben liegen, bis jemand nachfragt.

## 2. Vorgehen und Grenzen

**Wie geprüft wurde.** Elf Testpersonen mit allen Rollen (Superadmin,
Buchhaltung, Manager, Freigeber 1/2 samt Stellvertretungen, Personen ohne
Rolle, Person ohne IBAN) haben das Portal per Skript und im Browser bedient,
so wie jemand, der die Anleitung nie gesehen hat: Felder leer lassen, Unsinn
eintippen, doppelt klicken, fremde Adressen aufrufen, Formulare manipulieren.
Insgesamt gut 300 gezielte Einzelfälle, dazu 1776 automatische Abfragen mit
Unsinnswerten auf alle Filter und Suchfelder. Sicherheit nach der
VibeSec-Checkliste, Gestaltung nach den Apple-Design-Grundsätzen.

**Was nicht oder nur oberflächlich geprüft wurde.**

- Alles hinter dem Portal: was n8n und Bexio mit den exportierten Daten tun.
  Die Auswirkung von H2 und H3 hängt davon ab.
- Kreditkarten-Abgleich: Eingaben und Zugriffsrechte sind geprüft, der
  eigentliche Abgleich mit der Monatsabrechnung nicht.
- Zeitstempel, Audit-Nachweis, Backup/Wiederherstellung, Budgets,
  Mail-Vorlagen, Ersteinrichtung, Testmodus: nur Zugriffsschutz geprüft.
- Browser: nur Chromium ohne Bildschirm, keine echten Geräte, kein Lasttest.
- H4 wurde mit einem Skript gemessen, das wie ein Browser alle Bilder der
  Seite lädt, nicht mit einem echten Browser.

## 3. Befunde

### Hoch

**H1 – Interessenskonflikt gilt nur für eine Stufe**

- *Fall A (Ferienvertretung):* Clara ist Freigeber 1 und meldet «Lieferant ist
  mein Ehemann». Die Rechnung geht an David, er gibt Freigabe 1. Eva
  (Freigeber 2) ist in den Ferien, Clara ist ihre Vertretung. Clara öffnet die
  Rechnung und gibt Freigabe 2. Das Portal lässt es zu.
- *Fall B (Admin hängt um):* Bei einer Rechnung in Freigabe 2 bietet
  «Umhängen» auch die Personen als Ziel an, die bei Freigabe 1 einen Konflikt
  gemeldet haben. Clara erhält die Rechnung und gibt sie frei.
- *Ursache:* Die Sperre fragt nur die Konfliktmeldungen der jeweiligen Stufe ab.
- *Empfehlung:* Wer zu einem Beleg einen Konflikt gemeldet hat, ist für alle
  Stufen dieses Belegs gesperrt, auch als Vertretung und als Umhänge-Ziel.

**H2 – Splitgruppe wird mit unstimmigen Teilen exportiert**

Ausgangslage jeweils: Rechnung über 100.00, aufgesplittet.

| Weg | Was geschieht | Export an n8n |
|---|---|---|
| Teilbeleg landet im Pool und wird normal kontiert, dabei Betrag 9999.00, anderer Lieferant, Typ Gutschrift | Wird angenommen | Betrag 100.00, Positionen 50.03 + 30.03 − 9999.00 |
| Teil wird in Freigabe 2 abgelehnt, überarbeitet und mit 10.00 statt 60.00 neu kontiert | Wird angenommen | Betrag 100.00, Positionen 10.00 + 40.00 |
| Teil wird abgelehnt und vom Admin gelöscht | Gruppe gilt als vollständig | Betrag 100.00, Position 60.00 |

Die Summenprüfung findet nur beim Aufsplitten statt, danach nie mehr.
*Empfehlung:* Bei Teilbelegen Betrag, Lieferant und Typ sperren oder vor dem
Gruppenexport die Summe erneut prüfen und bei Abweichung anhalten. Beim Löschen
eines Teils die Gruppe nicht still exportieren, sondern dem Admin vorlegen.

**H3 – Aufsplitten ohne Rechnungsnummer und Zahlungsziel**

Eine Rechnung ohne KI-Vorschlagswerte lässt sich aufsplitten, ohne dass
Rechnungsnummer oder Zahlungsziel je abgefragt werden. Die Teile auf eigene
Konten gehen direkt in Freigabe 2 und wurden mit `rechnungsnummer: null`
exportiert. Damit greift auch die Erkennung doppelter Rechnungsnummern nicht.
*Empfehlung:* Beide Felder beim Aufsplitten serverseitig verlangen.

**H4 – Aussperrung durch Vorschaubilder**

Jedes Vorschaubild ist eine eigene Anfrage ohne Cache-Angaben und zählt gegen
die Grenze von 300 Anfragen je 15 Minuten. Messung mit 40 Belegen im Pool:
Sperre beim achten Seitenaufruf, danach antwortet das ganze Portal dieser
Person mit «Zu viele Anfragen, in etwa 15 Minuten erneut». Wer Belege der Reihe
nach beansprucht und jeweils zur Liste zurückkehrt, erreicht das schnell.
*Empfehlung:* Vorschaubilder aus der Zählung nehmen oder im Browser
zwischenspeichern lassen und erst beim Scrollen laden.

### Mittel

**M1 – Sackgassen, die in keiner Problemliste stehen**

| Fall | Was geschieht | Ausweg |
|---|---|---|
| Kontorollen werden geändert, während eine Rechnung in Freigabe 2 liegt (neuer Freigeber 2 hat Freigabe 1 gegeben) | Niemand kann freigeben. Weder «Laufende Vorgänge → Probleme» noch «Sync → hängende Vorgänge» zeigen den Fall. | Admin hängt um |
| Freigabe 2 ist an die Admin-Gruppe eskaliert, der einzige erreichbare Superadmin hat Freigabe 1 gegeben | Er kann weder freigeben noch ablehnen | Zweiter Superadmin oder Umhängen |
| Freigeber 2 in den Ferien, Vertretung ist die Person, die Freigabe 1 gab | Vertretung ist gesperrt, Stellvertreter 2 nicht zuständig. Der Vorgang steht in der Aufgabenliste der Vertretung, der Klick endet mit «nicht zuständig». | Warten oder Umhängen |
| «Zurück in den Pool» mit Hinweis-Konto, oder Split-Teil auf fremdes Konto | Freigeber 1 des Kontos bekommt eine Mail mit Link zum Pool. Ohne Buchhaltungsrolle sieht er den Pool nicht und kann nicht beanspruchen. Beansprucht jemand aus der Buchhaltung, kann er nicht kontieren; die Meldung lautet «Bitte ein gültiges Konto wählen». | «An Person senden» oder Umhängen |
| Alle Teile einer Splitrechnung abgelehnt und gelöscht | Die Ursprungsrechnung bleibt für immer «aufgesplittet» und erscheint in keiner Arbeitsliste. «Laufende Vorgänge» antwortet für sie mit 404, sie ist nur noch in der Export-Übersicht zu finden. | Keiner im Portal |
| Rapport an eine Person, die danach deaktiviert wird | Rapport bleibt offen, nicht in der Problemliste | Admin ersetzt Empfänger |

*Empfehlung:* Eine einzige Prüfung «Gibt es für diesen Vorgang jemanden, der
ihn bearbeiten darf?» für die Problemliste, und Mails nur mit Links
verschicken, die der Empfänger auch öffnen kann.

**M2 – Aufsplitten ohne Obergrenze.** 300 Zeilen à 0.01 wurden angenommen:
300 Belege mit je einer PDF-Kopie, 300 Mails, die Anfrage blockierte rund
11 Sekunden. Bei einem 20-MB-PDF wären das 6 GB. Jeder Freigeber 1 kann das
auslösen. *Empfehlung:* Obergrenze, zum Beispiel 20 Teile.

**M3 – Doppelte Stammdaten.** Zwei Lieferanten mit identischem Namen und
verschiedener IBAN lassen sich anlegen und sind in der Auswahl nicht zu
unterscheiden (klassisches Betrugsmuster). Ebenso doppelte Kontonummern und
zwei Kreditkarten mit gleichem Absender-Muster. *Empfehlung:* beim Anlegen
warnen und in der Auswahl die IBAN-Endung anzeigen.

**M4 – Rapport an sich selbst.** Wer eine Rechnung als «Nur zur Kenntnis»
markiert und sich selbst als einzigen Empfänger wählt, bestätigt selbst und
schliesst den Beleg ab. Eine echte Rechnung verschwindet so ohne zweite Person
aus dem Zahlungsablauf. *Empfehlung:* sich selbst als Empfänger ausschliessen.

**M5 – Deaktiviertes Konto.** Laufende Belege lassen sich auf einem
deaktivierten Konto weiter kontieren und freigeben. Neue Belege gehen korrekt
in den Pool.

**M6 – Eingang ohne Längengrenzen.** Die Schnittstelle nimmt einen Dateinamen
mit 5000 und einen Absender mit 100 000 Zeichen an. Folge: «Laufende Vorgänge»
wird rund eine Million Pixel breit und 1 MB gross, die Kachelansicht
96 000 Pixel hoch. *Empfehlung:* Längen beim Eingang begrenzen, lange Werte in
Listen umbrechen oder kürzen.

**M7 – Gruppenrechte und Module ohne Rückfrage.** Ein Formular ohne angehakte
Felder entzieht allen Gruppen alle Rechte beziehungsweise schaltet alle Module
ab, sofort und ohne Bestätigung. Im Test waren danach alle Adminseiten für
alle Admins gesperrt. Der Superadmin behält den Zugang zu den Gruppenrechten
und kann es rückgängig machen. *Empfehlung:* Rückfrage bei grossen Änderungen.

**M8 – Spesen: Kontoinhaber wird nicht verglichen.** Weicht der Kontoinhaber
in ChurchTools vom Namen der einreichenden Person ab, gibt es keinen Hinweis.
Freigeber 2 sieht den Namen und bestätigt ihn. Eine Person ohne IBAN kann
einreichen und erfährt erst bei Freigabe 2, dass die Auszahlung gesperrt ist.

### Niedrig

| Bereich | Fall | Was geschieht |
|---|---|---|
| Fehlerbehandlung | Listen statt Einzelwerte an `/admin/audit-log` (q, person, typ, von, bis) und an die Formulare Konten, Lieferanten, Kreditkarten | Serverfehler 500 statt Eingabefehler |
| Maschinen-Schnittstelle | Kaputtes JSON oder unbekannte Adresse | Antwort ist eine HTML-Seite statt JSON |
| Datum | Ferien 31.02., Jahr 9999, 1990; Spesen und Kreditkarte 01.01.1900; Eingangsdatum 1970 oder 2099 | Wird gespeichert |
| Beträge | 0.00 bei Spesen, Aufsplitten, Kreditkarte; 99 999 999 999.99 | Wird angenommen |
| Ferienmodus | Abwesende Person als Vertretung gewählt | Keine Warnung, Aufgaben bleiben liegen (keine Weitergabe über zwei Stufen). **Nachtrag 2026-12-05:** wird jetzt beim Speichern abgelehnt, noch nicht veröffentlicht. |
| Ferienmodus | Person ohne Kontorolle | Fehlermeldung «gültigen Stellvertreter wählen» bei leerer Auswahl, keine Erklärung |
| Spesen | Mails zu Spesen | Betreff «Neue Rechnung zur Bearbeitung» und «Rechnung abgelehnt» |
| Spesen | 60 Positionen auf einmal | Meldung «Sicherheitsprüfung fehlgeschlagen»; vermutlich greift eine Upload-Grenze, die Meldung sagt das nicht |
| Spesen | Erster Klick «Zahlungsdaten prüfen» in Freigabe 2 | Roter Kasten «Bitte korrigieren», obwohl nichts falsch war |
| Spesen | Abgelehnte Position | Kein Überarbeiten, nur neu einreichen; die Ablehnungsseite antwortet mit 403 |
| Sitzung | Deaktivierte Person mit offener Sitzung | Meldung «nicht angemeldet» statt «Zugang deaktiviert» |
| Antwortköpfe | Angemeldete Seiten | Kein `Cache-Control: no-store` (Zurück-Taste nach dem Abmelden an geteilten Geräten) |

Bewusst so gebaut, zur Kenntnis: Eine falsche IBAN-Endung lässt sich über das
Prüf-Popup bestätigen (Warnmail geht raus). Ein Admin kann Freigabe 2 auf sich
selbst umhängen und freigeben (wird protokolliert). Signierte PDF-Adressen
gelten fünf Minuten ohne Anmeldung. Die IP-Erkennung der Anfragegrenze stimmt
nur, solange das Portal ausschliesslich hinter genau einem Proxy erreichbar ist:
Bei direktem Zugriff auf den Portal-Port liess sich die Grenze der öffentlichen
Seiten mit einem gefälschten `X-Forwarded-For`-Kopf umgehen. Belege haben
fortlaufende Nummern; das ist unkritisch, weil jeder Zugriff die Berechtigung
prüft (Abschnitt 4, «Fremde Daten»).

## 4. Was standgehalten hat

| Bereich | Versuch | Ergebnis |
|---|---|---|
| Anmeldung | Über 20 Seiten ohne Anmeldung, POST ohne Anmeldung | Umleitung zur Anmeldung bzw. 401; `.env`, `.git`, Quelltext 404 |
| Rechte | 30 Adminseiten je Rolle; Person ohne Rolle, Freigeber, Buchhaltung | Alle 403; Manager erreicht 14 der 30 geprüften Seiten und kann sich keine Rechte geben |
| Fremde Daten | Fremde Belege, Spesen, Rapporte, Kreditkartenbelege, Kommentare per Adresse | 403 oder 404 |
| CSRF | Ohne, falscher, fremder Token; JSON- und Text-Body; GET statt POST | Alle abgelehnt |
| Sitzung | Kennung bei Anmeldung, altes Cookie nach Abmelden, Rücksprung auf fremde Adresse | Kennung wechselt, Cookie ungültig, kein offener Redirect |
| XSS | Schadtext in Dateiname, Absender, Personenname aus ChurchTools, Kommentar, Lieferant, Banner, Begründung, Rechnungsnummer, Position, Suchfelder | Auf rund 60 Seiten in drei Rollen kein roher Treffer; `javascript:`-Links abgelehnt |
| SQL und Filter | 1776 Abfragen mit Unsinnswerten | Keine Einschleusung; einzige Fehler siehe «Niedrig» |
| Pfade | `../` in Backup-, Branding-, Download- und statischen Adressen | Alle 404 oder 403 |
| Uploads | HTML als PDF, SVG mit Skript, falscher Dateityp, PDF-Kopf mit HTML, Bild mit 400 Megapixeln, `../../etc/passwd` als Name | Alle abgelehnt bzw. Name bereinigt |
| Downloads | Signatur für anderen Beleg, verlängerte Laufzeit, leere Signatur | 403 |
| Maschinen-Schlüssel | n8n-Schlüssel an Backup und Cron, Schlüssel in der Adresse, Teilschlüssel | 401 |
| Untergeschobene Felder | `status`, `zugewiesen_an`, `pdf_pfad`, `eingereicht_von` im Formular | Ignoriert |
| Wettläufe | Zweimal gleichzeitig aufsplitten, kontieren, freigeben; freigeben und ablehnen zugleich; dreifach beanspruchen | Je genau eine Aktion gewinnt |
| Vier-Augen | Freigabe 1 und 2 durch dieselbe Person, auch als Vertretung oder Admin | Gesperrt |
| Spesen | Eigene Spese freigeben als Freigeber 1, als Freigeber 2 und als Ferienvertretung auf beiden Stufen | Viermal gesperrt, Weiterleitung an die richtige Person |
| Spesen-Zahlung | IBAN ändert sich zwischen Ansicht und Freigabe; deutsche IBAN; keine IBAN | Erneute Bestätigung bzw. Freigabe gesperrt |
| Aufsplitten | Teilbeleg nochmals aufsplitten; Teilbeleg als Rapport | Gesperrt mit klarer Meldung |
| Ferien-Schleife | A vertritt B, B vertritt A | Beide können arbeiten, keine Endlosschleife |
| Konfliktkette | Freigeber → Stellvertretung → Admin-Gruppe, auf beiden Stufen | Funktioniert, Melder bleiben in ihrer Stufe gesperrt |
| Eingang | Kein PDF, kaputtes PDF, 21 MB, 500 Seiten, dieselbe Datei zweimal | 400, 422, 400, angenommen, als Duplikat erkannt |
| Anfragegrenze | 101. Aufruf der Anmeldung; sechste Fehlermeldung | 429 |
| Wartungsmodus | Anwender, offenes Formular, n8n, Hinweistext mit HTML | 503 mit Hinweis, Text maskiert, Superadmin arbeitet weiter |

## 5. Gestaltung (Apple-Design-Grundsätze)

**Gut gelöst**

- Ruhiger Erstkontakt: «Alles erledigt. Du musst nichts tun.» mit Verweis auf
  die zwei naheliegenden Orte. Die Navigation ist klar gegliedert.
- Fehler erscheinen gesammelt oben, jeder Eintrag springt zum Feld, und stehen
  zusätzlich direkt am Feld.
- Dunkelmodus, einstellbare Schriftgrösse, Systemschrift mit 16 px Grundgrösse,
  kein Text unter 12 px. Bei «Bewegung reduzieren» läuft keine Animation mehr.
- Kein seitliches Scrollen auf normalen Seiten, auch bei 390 px Breite.
- Warnungen sagen, was zu tun ist («zum Beispiel mit einem Anruf unter einer
  bekannten Nummer»).

**Verbesserungswürdig**

| Grundsatz | Beobachtung |
|---|---|
| Hierarchie | Auf den Arbeitsseiten ist «← Zurück» der auffälligste Knopf, die eigentliche Aktion liegt unterhalb des sichtbaren Bereichs. Im Pool hat jede Zeile einen gefüllten Hauptknopf (18 auf einer Seite). |
| Direkte Beschriftung | Auf den Arbeitsseiten schrumpft die Seitenleiste auf Symbole ohne sichtbaren Text. |
| Sorgfalt | Pool-Tabelle bei 1366 px: die Auswahl «an Person senden» ist rechts abgeschnitten, Mailadressen brechen mitten im Wort auf drei Zeilen um. |
| Klarheit | Freigabe 2 zeigt «248.50» ohne Währung und ohne Bezeichnung. Seitentitel ist der Dateiname («Kontierung: upload.pdf»). |
| Vertrautheit | «Kontierung», «Pool», «Beanspruchen» sind für Neulinge Fachsprache ohne Erklärung am Ort. |
| Rückmeldung | Sperrseiten sind Endstationen mit nur «Zurück zur Startseite». Ein Eintrag in der eigenen Aufgabenliste darf nie dorthin führen (siehe M1). |
| Zugänglichkeit | Nach einem Fehler bleibt der Tastaturfokus am Seitenanfang. Die Suchfelder für Konto und Lieferant, die Positionsfelder der Spesen und die Pool-Auswahl haben keine programmatische Beschriftung. Im Dunkelmodus hat «Ablehnen» nur etwa 3.4:1 Kontrast. |

## 6. Empfohlene Reihenfolge

1. H1, weil es eine Kontrollregel betrifft und klein zu beheben ist.
2. H2 und H3 zusammen, vorher klären, was n8n/Bexio mit unstimmigen
   Positionen heute tun.
3. H4 vor dem Go-live, sonst meldet sich die Buchhaltung in der ersten Woche.
4. M1 als eine gemeinsame Prüfung, danach M2 bis M4.
5. Rest nach Gelegenheit.

Die Testskripte liegen nur im temporären Arbeitsordner der Sitzung und gehen
mit ihm verloren.

## 7. Nachtrag: Behebung (Stand 2026-12-05)

Die Befunde aus Abschnitt 3 und 5 sind im Arbeitsstand behoben. Regeln und
Meldungen sind jeweils mit einem Test abgesichert, der vorher fehlschlug; reine
Darstellungsänderungen (Kontrast, Seitenleiste, Tabellenbreite) wurden im
Browser an der lokalen Instanz gemessen. **Noch nicht veröffentlicht:** nichts davon
ist eingecheckt oder auf dem Live-Portal. Die Abschnitte 1 bis 6 beschreiben
den Stand vor der Behebung.

### Hoch

| Nr. | Was jetzt gilt |
|---|---|
| H1 | Ein gemeldeter Interessenskonflikt gilt für alle Stufen des Belegs, auch als Ferienvertretung, als Superadmin und als Umhänge-Ziel. Wäre die gesperrte Person die effektive Freigabe-2-Person, geht der Vorgang an die Admin-Gruppe. Bei Teilbelegen zählt auch der Verlauf der Ursprungsrechnung. |
| H2 | Bei Teilbelegen sind Lieferant und Typ der Ursprungsrechnung fest. Vor dem Gruppenexport wird geprüft, ob die Teile noch zur Gesamtrechnung passen (Summe, Lieferant). Bei Abweichung oder gelöschtem Teil wird nichts exportiert; die Gruppe liegt unter Admin → Vorgänge → Altfälle zur Entscheidung. |
| H3 | Rechnungsnummer und Zahlungsziel sind beim Aufsplitten serverseitig Pflicht; die Doppelprüfung der Rechnungsnummer greift. |
| H4 | Vorschaubilder zählen nicht mehr gegen die Anfragegrenze der Seiten (eigener, grosszügiger Begrenzer) und werden fünf Minuten im Browser zwischengespeichert. |

### Mittel

| Nr. | Was jetzt gilt |
|---|---|
| M1 | «Laufende Vorgänge → Probleme» erkennt Vorgänge, die niemand bearbeiten darf (Rollenwechsel am Konto, gesperrte Ferienvertretung, Admin-Gruppe ohne freigabeberechtigte Person, Rapport an deaktivierte Person). Die Hinweis-Mail mit Pool-Link geht nur an Personen, die den Pool öffnen können. Sind alle Teile einer Splitrechnung gelöscht, gilt die Rechnung als gelöscht. |
| M2 | Höchstens 25 Teile beim Aufsplitten, höchstens 100 Positionen im Kreditkarten-Abgleich. |
| M3 | Lieferantennamen und Kontonummern gibt es nur einmal (auch gegenüber deaktivierten Einträgen). Karten mit gleichem Absender brauchen eigene Endziffern; die Erkennung wählt die Karte, auf die Absender und Endziffern passen. Die IBAN-Endung steht bewusst nicht in der Lieferantenauswahl, weil sie die Gegenprobe in der Kontierung ist. |
| M4 | Niemand kann sich selbst als Rapport-Empfänger wählen, auch die Administration kann die markierende Person nicht einsetzen. |
| M5 | Auf ein deaktiviertes Konto lässt sich nicht mehr kontieren (Hinweis in der Kontierung). Belege in Freigabe 2 laufen zu Ende. Nach dem Deaktivieren zeigt die Kontenliste, wie viele Belege betroffen sind. |
| M6 | Dateiname (200) und Absender (320 Zeichen) werden beim Eingang gekürzt statt abgewiesen. Lange Werte brechen in Tabellen um. Eingangsdatum höchstens einen Tag in der Zukunft und fünf Jahre zurück. |
| M7 | Rückfrage, wenn eine Gruppe alle Rechte oder der Superadmin irgendein Recht verlöre, und wenn zwei oder mehr Module auf einmal ausgehen. |
| M8 | Weicht der Kontoinhaber vom Namen der einreichenden Person ab, sieht Freigeber 2 einen Hinweis und muss ihn eigens bestätigen. Fehlt die IBAN in ChurchTools, steht das schon auf dem Spesenformular. |

### Niedrig

| Fall | Was jetzt gilt |
|---|---|
| Listen statt Einzelwerte | Eingabefehler 400 statt Serverfehler 500 (Audit-Log, Konten, Lieferanten, Kreditkarten) |
| Maschinen-Schnittstelle | Fehlerantworten sind immer JSON |
| Datum | Nur echte Daten; Ferien nicht in der Vergangenheit und höchstens zwei Jahre voraus; Spesen und Kreditkarte höchstens zwei Jahre zurück; Zahlungsziel höchstens zehn Jahre entfernt |
| Beträge | Grösser als 0 (Kreditkarte: nicht 0), höchstens 9 999 999.99 |
| Ferienmodus ohne Kontorolle | Erklärung statt Formular |
| Mails zu Spesen | Betreff «Neue Spesen-Position zur Bearbeitung» und «Spesen-Position abgelehnt» (Variable `%belegArt%`); ein vom Admin angepasster Betreff bleibt unverändert |
| 60 Spesen-Positionen | Klare Meldung zur Obergrenze von 25; die Seite sperrt den Knopf bei 25 |
| Erster Klick «Zahlungsdaten prüfen» | Blauer Hinweis statt rotem Fehlerkasten |
| Abgelehnte Spesen-Position | «Neu einreichen» unter «Meine Spesen» übernimmt Konto, Betrag, Datum und Zweck; die Ablehnungsseite leitet die einreichende Person dorthin |
| Deaktivierte Person | Meldung «Dein Zugang ist deaktiviert» mit Erklärung |
| Antwortköpfe | `Cache-Control: no-store` auf allen Seiten; Logo, Vorschaubilder und signierte PDFs behalten ihre eigene Regel |

### Gestaltung

| Beobachtung | Was jetzt gilt |
|---|---|
| «← Zurück» auffälligster Knopf | Ruhiger Umrissknopf; gefüllt ist nur noch die eigentliche Aktion. Bei langen Formularen liegt sie weiterhin am Ende (nicht geändert). |
| 18 gefüllte Knöpfe im Pool | «Beanspruchen» und «Senden» als Umrissknöpfe |
| Seitenleiste nur mit Symbolen | Klappt mit Beschriftung auf, sobald der Zeiger darauf ruht oder ein Punkt den Tastaturfokus hat; der Inhalt verschiebt sich nicht |
| Pool-Tabelle bei 1366 px | Nichts mehr abgeschnitten (gemessen: Tabelle 1108 px in 1108 px); Mailadressen brechen nach dem @ und an Bindestrichen um |
| Betrag ohne Bezeichnung | Bezeichnung «Betrag»; Währung, wo sie feststeht (QR-Code, Spesen). Für Rechnungen ohne QR-Code erfasst das Portal keine Währung, deshalb steht dort keine. |
| Seitentitel ist der Dateiname | Überschrift «Kontierung #7» bzw. «Freigabe 2 #8»; der Dateiname steht als Angabe darunter |
| Fachsprache | Ein Satz unter «Pool» und unter «Kontierung» erklärt den Begriff; Meldungen sagen «Beleg» statt «Job». Die Überschrift «Meine abgelehnten Jobs» ist geblieben, weil Anleitung und Testdrehbuch sie zitieren. |
| Sperrseiten als Endstation | Überschrift nach Lage («Kein Zugriff», «Nicht gefunden», «Inzwischen geändert»), ein Satz zur Ursache und der Knopf «Zu meinen Aufgaben»; keine Aktionszeile mehr auf Fehlerseiten |
| Fokus nach Fehlern | Die Fehlerliste bekommt den Tastaturfokus (im Browser geprüft) |
| Felder ohne Beschriftung | Suchfelder für Konto und Lieferant, Positionsfelder der Spesen und die Pool-Auswahl haben eine Beschriftung (im Browser gemessen: keine unbeschrifteten Felder mehr auf diesen Seiten) |
| «Ablehnen» im Dunkelmodus | Kontrast 6.1:1 statt 3.4:1 |

### Beim Nachprüfen zusätzlich gefunden

Nach der Behebung liefen die Browserprüfungen des Projekts über alle Seiten
(`npm run test:responsive`, `npm run test:verhalten`). Sie gehören nicht zur
normalen Testreihe und haben Folgendes aufgedeckt:

| Fund | Seit wann | Was jetzt gilt |
|---|---|---|
| Kleine Knöpfe (36 px) und Menüpunkte (40 px) unterschreiten auf Touch-Geräten die 44 px | 2026-11-15, eine spätere CSS-Regel überschrieb die Touch-Regel | Wieder mindestens 44 px; der Hilfe-Knopf, der am Handy nur das Symbol zeigt, ebenfalls |
| Hilfe-Knopf am Handy ohne Namen für Screenreader | schon vorher | `aria-label="Hilfe"` |
| Häkchen der Gruppenrechte-Matrix 16 × 16 px auf Touch-Geräten | schon vorher | Jedes Häkchen steckt in einem Label mit 44 × 44 px Klickfläche; am Desktop unverändert |
| Aufsplitten: fehlende Rechnungsnummer oder fehlendes Zahlungsziel meldete erst der Server nach Schritt 3 | Folge der Behebung von H3 | Der Assistent meldet beides schon in Schritt 1 (Zahlungsziel nur bei Rechnungen) |
| Langer Dateiname unter der Überschrift «Kontierung» lief am Handy über den Rand | Folge der neuen Überschrift | Bricht um |
| Durchlauf-Skript erkannte die Fehlerliste nicht mehr | Folge des Fokus-Merkmals an der Fehlerliste | Erkennung angepasst |

Stand der Prüfläufe am Arbeitsstand: Testreihe 3328 von 3328 bestanden,
Verhaltenstests im Browser 60 von 60, Responsive-Prüfung 492 Prüfungen auf
82 Seiten ohne Verstoss (am letzten eingecheckten Stand meldete dieselbe
Prüfung 8934 Verstösse, fast alle zu den 44 px).
