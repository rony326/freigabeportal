# Vertragsverwaltung

Verträge und Abos (Internet, Versicherungen, Software, Miete, Wartung …) an einer Stelle: wer verantwortlich ist,
was sie kosten und bis wann gekündigt werden muss. Das Portal erinnert rechtzeitig an die Kündigungsfrist und
eskaliert, wenn niemand reagiert. Dokumente (Vertrag, AGB, Kündigungsbestätigung) liegen optional in Nextcloud;
Software-Abos lassen sich optional mit einer Lizenz in Snipe-IT verknüpfen.

Entwurf: [superpowers/specs/2026-09-10-vertragsmanagement-design.md](superpowers/specs/2026-09-10-vertragsmanagement-design.md).

## Bedienung

| Seite | Wer | Was |
|---|---|---|
| `/vertraege` | Recht `vertraege_verwalten`: alle Verträge · verantwortliche Person: nur eigene | Übersicht, sortiert nach Kündigungsfrist; Filter Kategorie, Status, «Frist in 90 Tagen» |
| `/vertraege/neu` | `vertraege_verwalten` | Vertrag anlegen |
| `/vertraege/:id` | Verwaltung, verantwortliche Person | Detail: Fristen, Angaben, Dokumente, Snipe-IT (nur Verwaltung) |
| `/vertraege/:id/bearbeiten` | Verwaltung: alle Felder · verantwortliche Person: Beschreibung, Kosten, Abo-Angaben (Produkt, Lizenzplätze, Konto-E-Mail, Verwaltungslink, Passwortmanager-Verweis), Zahlungsweg, Karte, Kostenstelle, Nutzungsende | Bearbeiten; Felder ausserhalb der eigenen Befugnis werden ignoriert |
| «Kündigung erfassen» | Verwaltung, verantwortliche Person | Status `gekuendigt`: keine Erinnerungen mehr, Vertrag läuft am Verlängerungstermin aus. Die Kündigung beim Anbieter macht man selbst |
| «Vertrag löschen» | `vertraege_verwalten` | Endgültig (für Fehlerfassungen); löscht zuerst alle Dokumente in Nextcloud. Bleibt eines offen, bleibt der Vertrag. Der letzte Stand steht im Audit-Log |
| Admin → Verträge (`/admin/vertraege`) | `vertraege_verwalten` | Kategorien, Vorlaufzeiten, Nextcloud-Verbindungstest und Bereinigung, Snipe-IT-Einstellungen |

Andere Personen bekommen 403. Der Menüpunkt «Verträge» erscheint für die Verwaltung und für Personen mit mindestens
einem eigenen Vertrag.

**Fristen.** Kündigungsfrist-Datum = nächster Verlängerungstermin − Kündigungsfrist (Tage). Es wird nicht gespeichert,
sondern bei jeder Abfrage berechnet. Der Termin rückt nach Ablauf automatisch um das Verlängerungsintervall weiter
(Monatsende wird geklemmt, Tag des Vertragsbeginns bleibt Anker). «Nutzungsende» ist eine reine Notiz (z. B. bis wann
ein Abo intern gebraucht wird) und löst nichts aus.

**Erinnerungen.** Täglicher Job `vertrag-erinnerungen` (Standard 06:00): ab 30 Tagen vor der Frist eine Mail an die
verantwortliche Person, ab 7 Tagen eine Eskalation an alle mit «Verträge verwalten»; je Verlängerungszyklus höchstens
eine von beiden. Vorlaufzeiten unter Admin → Verträge, Zeitpunkt und Schalter unter Admin → Geplante Jobs, Mailtexte
unter Admin → Benachrichtigungen. Ablauf: [geplante-jobs-und-benachrichtigungen.md](geplante-jobs-und-benachrichtigungen.md#vertrag-erinnerungen).

## Rechte

Neues vergebbares Recht `vertraege_verwalten` («Verträge verwalten», Bereich Stammdaten). Startwert: nur Superadmin;
**nicht** im Manager-Bündel. Superadmin erhält es bei jedem Start (falls es in einer bestehenden Datenbank fehlt).
Die Prüfungen liegen in `src/services/vertraegeZugriff.js`; Snipe-IT-Aktionen sind ausschliesslich der Verwaltung
vorbehalten. Siehe [auth-und-rechte.md](auth-und-rechte.md#vertragsverwaltung).

## Dokumente in Nextcloud

Ohne `NEXTCLOUD_URL` ist die Ablage aus: Verträge funktionieren, die Detailseite zeigt «Dokumentablage nicht
eingerichtet».

### Einrichtung

1. In Nextcloud ein **technisches Konto** anlegen (kein persönliches) und dafür ein **App-Passwort** erzeugen
   (Einstellungen → Sicherheit).
2. Den Basisordner (Standard `Vertraege`) im technischen Konto anlegen. Wer in Nextcloud direkt hineinschauen soll,
   bekommt eine Freigabe dieses Ordners — **nur lesend**. Änderungen dort erkennt das Portal (Prüfsumme), verhindert
   sie aber nicht.
3. Umgebungsvariablen setzen (siehe `.env.example`):

| Variable | Bedeutung |
|---|---|
| `NEXTCLOUD_URL` | Adresse der Nextcloud, muss mit `https://` beginnen |
| `NEXTCLOUD_USER` | Benutzername des technischen Kontos |
| `NEXTCLOUD_APP_PASSWORD` | App-Passwort des technischen Kontos |
| `NEXTCLOUD_BASE_FOLDER` | Basisordner relativ zum Konto, Standard `Vertraege` (ohne `..`) |

4. Portal neu starten, unter Admin → Verträge «Verbindung testen».

### Verhalten

- Erlaubt: PDF, JPG, PNG bis 20 MB; geprüft wird der Dateiinhalt, nicht die Endung.
- Ablage: `<Basisordner>/<Vertrags-ID>-<anbieter>/<zufällige ID>.<endung>`; der Originalname steht nur in der
  Datenbank. Dateien werden nie überschrieben.
- Zu jeder Datei speichert das Portal SHA-256-Prüfsumme, ETag und Datei-ID. Beim Öffnen wird die Prüfsumme
  kontrolliert; weicht sie ab oder fehlt die Datei, wird **nichts ausgeliefert** und das Dokument bekommt einen
  Prüfhinweis. Die Verwaltung kann dann «Geänderte Fassung übernehmen» (neue Prüfsumme, Audit-Log hält alt und neu
  fest) oder eine verschobene Datei im Vertragsordner «Neu zuordnen».
- Ein Upload gilt erst nach bestätigter Speicherung. Abgebrochene Uploads und unbestätigte Löschungen bleiben als
  «offene Bereinigung» sichtbar (Admin → Verträge) und werden vom täglichen Job bzw. über «Jetzt bereinigen»
  aufgeräumt (Uploads nach 60 Minuten).
- Nextcloud-Ausfall: Vertragsdaten, Bearbeitung und Erinnerungen laufen weiter; Hoch-/Herunterladen meldet
  «Nextcloud ist gerade nicht erreichbar».
- Zugangsdaten erscheinen nie in Fehlermeldungen, Logs oder Seiten.

### Sicherung und Wiederherstellung — Betriebsabnahme

Das Portal-Backup enthält **nur die Metadaten** (Zuordnung, Pfad, Prüfsumme), **nicht die Dateien**. Nextcloud braucht
eine eigene Sicherung. Vor dem Produktivbetrieb einmal gemeinsam wiederherstellen und abhaken:

- [ ] Nextcloud-Sicherung des Basisordners existiert und ihr Zeitplan passt zum Portal-Backup.
- [ ] Portal-Sicherung und Nextcloud-Sicherung eines gemeinsamen Zeitpunkts in eine Testumgebung zurückspielen.
- [ ] Im Portal (Testumgebung) unter Admin → Verträge «Verbindung testen»: ok.
- [ ] Jedes Dokument eines Stichproben-Vertrags öffnen: wird ausgeliefert (Prüfsumme stimmt), kein Prüfhinweis.
- [ ] Ein Dokument, das nach dem Portal-Backup hochgeladen wurde, fehlt im Portal oder erscheint als offene
      Bereinigung — nie als ungeprüfte Datei.
- [ ] Ergebnis (Datum, Stichprobe, Abweichungen) im Betriebsprotokoll festhalten.

## Snipe-IT (optional)

Snipe-IT führt Lizenzen und Zuweisungen; das Portal führt Verantwortlichkeit, Kosten und Fristen. Die Anbindung ist
standardmässig aus und wird unter Admin → Verträge eingeschaltet (Adresse `https://…`, API-Token, Nummer der
Lizenzkategorie). Der Token wird nie angezeigt (nur «gesetzt / nicht gesetzt»), leeres Feld behält ihn, im Audit-Log
steht `[redacted]`.

Auf der Detailseite eines Abos (Vertragsart «Abo») sieht die Verwaltung den Status und kann:

- **Vorhandene Lizenz verknüpfen** (Lizenz-Nummer aus Snipe-IT): die Lizenz wird nicht verändert. Eine Lizenz kann
  nur an einem Vertrag hängen.
- **Neue Lizenz anlegen**: sucht zuerst nach dem Marker `Portal-Vertrag #<id>` in den Notizen und verknüpft einen
  Treffer, statt doppelt anzulegen. Bleibt die Antwort aus, steht der Status auf «Anlage unklar»; ein erneuter Klick
  gleicht ab.
- **Erneut übertragen**: schreibt die Felder unten auf die Lizenz.

Speichert die Verwaltung einen verknüpften Vertrag, wird automatisch übertragen; ein Fehler blockiert das Speichern
nie und steht in der Statuszeile. Speichert die verantwortliche Person (oder ist die Anbindung aus), wird die
Verknüpfung als «veraltet» markiert. Kündigen und Löschen rufen Snipe-IT nicht auf; die Lizenz bleibt unangetastet.

### Feldzuordnung Portal → Snipe-IT

| Snipe-IT | Portal | Bemerkung |
|---|---|---|
| `name` | Produkt, sonst Anbieter | |
| `seats` | Lizenzplätze | nur wenn gepflegt |
| `license_email` | Konto-E-Mail | nur wenn gepflegt |
| `manufacturer_id` | Anbieter | nur bei exakt gleichnamigem Hersteller in Snipe-IT; sonst steht «Anbieter: …» in den Notizen |
| `category_id` | Admin-Einstellung «Lizenzkategorie» | |
| `expiration_date` | Lizenzablauf | nur wenn gepflegt |
| `notes` | `Portal-Vertrag #<id> · <Link zum Vertrag>` | Marker für den Abgleich |

Nie übertragen: Kosten, Kündigungsfrist, Verlängerungstermin, Nutzungsende, Zuweisungen.

### Abnahme gegen die echte Installation (offen)

Vor dem Produktivbetrieb mit einem eingeschränkten Token prüfen und hier festhalten:

- [ ] Snipe-IT-Version; `POST`/`PUT /api/v1/licenses` akzeptieren `name, seats, license_email, expiration_date,
      category_id, manufacturer_id, notes`.
- [ ] `GET /api/v1/licenses?search=Portal-Vertrag #<id>` findet Lizenzen über die Notizen. Falls nicht: `sucheLizenzen`
      in `src/services/snipeitClient.js` auf Abruf aller Lizenzen mit Filterung im Portal umstellen.
- [ ] Ein `PUT` mit weniger Plätzen als zugewiesen wird abgelehnt; der Fehler ist im Portal sichtbar, Zuweisungen
      bleiben.
- [ ] Wegwerf-Lizenz: verknüpfen, übertragen, Vertrag kündigen und löschen → Lizenz bleibt unangetastet.

## Technik

| Datei | Inhalt |
|---|---|
| `src/db/vertraegeSchema.js` | Tabellen `vertrag_kategorien`, `vertraege`, `vertrag_dokumente`, `vertrag_snipeit` |
| `src/db/vertraegeRepo.js`, `vertragDokumenteRepo.js`, `vertragSnipeitRepo.js` | SQL-Zugriffe |
| `src/services/vertraege.js` | Datumslogik (Frist, Weiterrücken, Zürcher «heute»), Betrag |
| `src/services/vertraegeZugriff.js` | Wer darf was |
| `src/services/nextcloudClient.js`, `vertragDokumente.js` | WebDAV-Client; Upload/Auslieferung/Löschung/Bereinigung mit Prüfsumme |
| `src/services/snipeitClient.js`, `snipeitSync.js` | REST-Client; Verknüpfen, Anlegen ohne Doppelung, Übertragen |
| `src/routes/vertraege.js`, `src/routes/admin/vertraege.js` | Seiten und Aktionen |
| `src/services/cronJobs.js` (`runVertragErinnerungenJob`) | Täglicher Job inkl. Dokumentbereinigung |

Alle Tabellen haben Audit-Trigger (`src/db/securitySchema.js`). Tabellen im Detail:
[datenmodell.md](datenmodell.md#vertragsverwaltung).
