# Fremdwährungen

Seit 1.4.21 kann eine Rechnung in einer anderen Währung als CHF kontiert werden, mindestens in Euro. Die Rechnung bleibt in ihrer **Originalwährung** und wird auch so bezahlt. Nur Auswertung, Budgets und die Betragsprüfungen rechnen in CHF um.

## Währungen und Kurse (Admin)

- Seite **Admin → Einstellungen → Währungen** (`/admin/waehrungen`, Recht `module_verwalten`).
- Je Fremdwährung ein **fester Kurs**: CHF für 1 Einheit (EUR = 0.9350 heisst: 1 EUR = 0.9350 CHF). Dezimalpunkt oder -komma.
- **Wählbar** ist eine Währung nur, wenn sie aktiv ist und einen Kurs hat. EUR ist vorbereitet, aber inaktiv und ohne Kurs, bis die Administration ihn setzt.
- Weitere Währungen (Code aus drei Grossbuchstaben, z. B. USD) legt die Administration auf derselben Seite an. CHF ist fest (Kurs 1) und steht nicht in der Liste.
- Tabelle `waehrungen` (Code, Kurs, aktiv, geändert am/von) mit Audit-Trigger: jede Änderung steht im Audit-Log.
- Keine automatischen Tageskurse und keine Kurshistorie. Den Kurs pflegt man von Hand, z. B. monatlich.

## Auf dem Beleg

- Bei der **Kontierung** und im **Aufsplitten-Assistenten** erscheint neben dem Betrag eine Währungsauswahl, sobald mindestens eine Fremdwährung wählbar ist. Vorbelegt ist die QR-Währung (wenn wählbar), sonst CHF.
- `jobs.waehrung` und `jobs.kurs_zu_chf` werden bei der Kontierung gesetzt. **CHF wird als leer (`NULL`) gespeichert**, alte Belege gelten damit als CHF.
- Der **Kurs wird auf dem Beleg eingefroren.** Eine spätere Kursänderung verändert bereits kontierte Belege und damit vergangene Auswertungen nicht.
- Aufgesplittete Teilbelege erben Währung und Kurs des Ausgangsbelegs. Eine Splitgruppe hat damit genau eine Währung.
- Spesen und Kreditkartenbelege bleiben immer in CHF.

## Prüfungen

- **Währung weicht vom QR-Code ab** (Befund `waehrung_qr`, rot, im Prüf-Popup): Der QR-Code nennt eine andere Währung als die gewählte. Der Betragsvergleich mit dem QR-Betrag entfällt dann.
- Die **Dublettenprüfung** (gleicher Lieferant, Betrag und Zahlungsziel) vergleicht nur Belege in derselben Währung.
- **Ungewöhnlich hoher Betrag**, **neuer Lieferant mit hohem Betrag** und die Schwellen in CHF rechnen mit dem CHF-Gegenwert (Betrag × eingefrorener Kurs). **Gleicher Betrag kurz hintereinander** vergleicht nur gleiche Währungen.

## Auswertung und Budgets

- Die Auswertung rechnet jeden Betrag mit `kurs_zu_chf` in CHF um; Beträge ohne Währung zählen als CHF. Die Spaltenköpfe bleiben «CHF».
- Hinweis unter den Kennzahlen: «Enthält N Rechnungen in Fremdwährung, mit dem Kurs der Kontierung in CHF umgerechnet.»
- Alte Belege, deren **QR-Code** EUR nannte, die aber vor 1.4.21 ohne Währung kontiert wurden, zählen weiter als CHF mit dem Hinweis «in EUR, nicht umgerechnet».
- Budgets bleiben in CHF.

## Anzeige und Export

- In Listen, Kacheln, Vorgangsansicht und bei Freigabe 2 steht die Währung vor dem Betrag («EUR 50.00»), CHF ohne Zusatz. Auf der Stempelseite einer Splitgruppe steht sie vor dem Teilbetrag.
- **n8n-Export** (`GET /api/n8n/jobs/abholbar`): neue Felder `waehrung` (immer vorhanden, `"CHF"` oder ein Code) und `kurs_zu_chf` (`1` bei CHF) am Beleg und an jeder Position einer Splitgruppe. `betrag` und `betrag_signiert` bleiben in der **Originalwährung**. Der n8n-Workflow muss `waehrung` bei der Bexio-Buchung auswerten, sonst bucht er den Fremdwährungsbetrag als CHF.
- Der Zahlungsteil (`zahlung.betrag`, `zahlung.waehrung`) stammt weiter aus dem QR-Code bzw. den bestätigten Zahlungsdaten.

## Nicht enthalten

Automatische Tageskurse, Kurshistorie pro Tag, Budgets in Fremdwährung, Währungswahl bei Spesen und Kreditkartenbelegen, eine Währungsangabe beim Eingang über n8n.
