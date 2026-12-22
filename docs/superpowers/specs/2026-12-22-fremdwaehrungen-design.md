# Fremdwährungen – Design (2026-12-22)

Freigegeben vom Nutzer am 2026-12-22 («passt, auch in v1.4.21»). Auswahl «B» für Budget/Auswertung.

**Ziel:** Rechnungen in EUR (und weiteren Währungen) kontieren können; aus der Schulung 2026-12-22.
**Nicht-Ziele:** automatische Tageskurse, Kurshistorie, Mehrwährungsbudgets, Spesen/Kreditkarten in Fremdwährung, Währungsangabe beim n8n-Eingang.

## Ansätze
- A getrennt ohne Umrechnung – Auswertung zeigt je Währung eigene Summen. Verworfen: Budgets und Betrugsschwellen bleiben ohne Gegenwert unbrauchbar.
- **B fester Kurs je Währung im Admin-Bereich (gewählt)** – Kurs wird beim Kontieren auf dem Beleg eingefroren; Rechnung und Zahlung bleiben in Originalwährung.
- C Kurs pro Rechnung von Hand – verworfen: Mehraufwand und Fehlerquelle bei jeder Kontierung.

## Design
- `waehrungen` (Code, Kurs CHF/Einheit, aktiv, geändert am/von; Audit-Trigger). CHF ist fest und steht nicht in der Tabelle; EUR ist vorbereitet (inaktiv, ohne Kurs). Wählbar: aktiv und Kurs > 0.
- `jobs.waehrung`, `jobs.kurs_zu_chf` (NULL = CHF). Gesetzt bei Kontierung und Aufsplitten; Teilbelege erben.
- Prüfungen: Befund `waehrung_qr` (rot) bei Abweichung zur QR-Währung; Dublette je Währung; Ausreisser/Durchschnitt/Neuer-Lieferant im CHF-Gegenwert; «gleicher Betrag» nur gleiche Währung.
- Auswertung: Betrag × `kurs_zu_chf`; Hinweis «mit Kurs umgerechnet». Alte QR-EUR-Belege ohne Währung bleiben «nicht umgerechnet».
- Anzeige «EUR 50.00» (Vorab-Angaben, Freigabe 2, Splitgruppen-Stempel); n8n-Export `waehrung`, `kurs_zu_chf`.
- Admin-Seite `/admin/waehrungen` unter Recht `module_verwalten` (kein neues Recht).

Siehe [docs/waehrungen.md](../../waehrungen.md).
