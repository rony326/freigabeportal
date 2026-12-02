// Vertragsverwaltung (docs/vertraege.md): Tabellen `vertrag_kategorien` und `vertraege`. Idempotent, läuft bei jedem Start
// vor migrateSecuritySchema (das die Audit-Trigger für beide Tabellen anlegt, siehe Trigger-Map dort).
// Personen-IDs sind TEXT (personen.churchtools_person_id), Beträge TEXT (CHF), Datumswerte ISO `YYYY-MM-DD`.
// Das Kündigungsfrist-Datum wird bewusst NICHT gespeichert, sondern zur Laufzeit aus Termin minus Frist berechnet.

const STANDARD_KATEGORIEN = ['Internet', 'Versicherung', 'Software-Abo', 'Miete', 'Wartung', 'Sonstiges'];

export function migrateVertraegeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vertrag_kategorien (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      aktiv INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS vertraege (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anbieter TEXT NOT NULL,
      kategorie_id INTEGER NOT NULL REFERENCES vertrag_kategorien(id),
      beschreibung TEXT,
      eigentuemer_person_id TEXT NOT NULL REFERENCES personen(churchtools_person_id),
      kosten_betrag TEXT,
      kosten_intervall TEXT CHECK (kosten_intervall IN ('monatlich', 'vierteljaehrlich', 'halbjaehrlich', 'jaehrlich', 'einmalig')),
      vertragsbeginn TEXT NOT NULL,
      verlaengerungsintervall_monate INTEGER NOT NULL CHECK (verlaengerungsintervall_monate >= 1),
      kuendigungsfrist_tage INTEGER NOT NULL CHECK (kuendigungsfrist_tage >= 0),
      naechster_verlaengerungstermin TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'aktiv' CHECK (status IN ('aktiv', 'gekuendigt', 'ausgelaufen')),
      gekuendigt_am TEXT,
      gekuendigt_von_person_id TEXT REFERENCES personen(churchtools_person_id),
      erinnerung_gesendet_am TEXT,
      eskalation_gesendet_am TEXT,
      -- Abo-Angaben (Spec-Ergänzung 2026-11-11). Kündigungsfrist, Intervall und Nutzungsende bleiben getrennt.
      vertragsart TEXT NOT NULL DEFAULT 'sonstiges' CHECK (vertragsart IN ('abo', 'versicherung', 'miete', 'wartung', 'sonstiges')),
      produkt TEXT,
      lizenzplaetze INTEGER,
      konto_email TEXT,
      verwaltungslink TEXT,
      passwortmanager_ref TEXT,
      zahlungsweg TEXT CHECK (zahlungsweg IN ('rechnung', 'lastschrift', 'firmenkarte')),
      kreditkarte_id INTEGER REFERENCES kreditkarten(id),
      kostenstelle TEXT,
      automatische_verlaengerung INTEGER NOT NULL DEFAULT 1,
      nutzungsende TEXT,
      -- Nur für die Snipe-IT-Übertragung, ausdrücklich gepflegt; nie aus Kündigungsfrist oder Nutzungsende abgeleitet.
      lizenz_ablauf TEXT,
      erstellt_am TEXT NOT NULL,
      aktualisiert_am TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS vertraege_eigentuemer_idx ON vertraege(eigentuemer_person_id);
    -- Dokumente in Nextcloud (services/vertragDokumente.js). status: 'ausstehend' (reserviert, Datei unbestätigt) →
    -- 'aktiv' (Prüfsumme Pflicht) → 'loeschung_offen'. RESTRICT: ein Vertrag lässt sich erst löschen, wenn alle
    -- Dateien bestätigt gelöscht sind.
    CREATE TABLE IF NOT EXISTS vertrag_dokumente (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vertrag_id INTEGER NOT NULL REFERENCES vertraege(id) ON DELETE RESTRICT,
      dateiname TEXT NOT NULL,
      nextcloud_datei_id TEXT,
      nextcloud_pfad TEXT NOT NULL UNIQUE,
      sha256 TEXT,
      etag TEXT,
      mime_typ TEXT NOT NULL,
      groesse_bytes INTEGER NOT NULL,
      hochgeladen_von_person_id TEXT REFERENCES personen(churchtools_person_id),
      hochgeladen_am TEXT,
      status TEXT NOT NULL DEFAULT 'ausstehend' CHECK (status IN ('ausstehend', 'aktiv', 'loeschung_offen')),
      erstellt_am TEXT NOT NULL,
      pruefung_hinweis TEXT,
      CHECK (status <> 'aktiv' OR sha256 IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS vertrag_dokumente_vertrag_idx ON vertrag_dokumente(vertrag_id);
    -- Optionale Verknüpfung mit einer Snipe-IT-Lizenz (services/snipeitSync.js). lizenz_id UNIQUE: eine Lizenz hängt
    -- an höchstens einem Vertrag. 'anlage_unklar': Anlage gesendet, Antwort fehlt; die Wiederholung gleicht zuerst ab.
    CREATE TABLE IF NOT EXISTS vertrag_snipeit (
      vertrag_id INTEGER PRIMARY KEY REFERENCES vertraege(id) ON DELETE CASCADE,
      lizenz_id INTEGER UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('anlage_laeuft', 'anlage_unklar', 'verknuepft', 'veraltet', 'fehler')),
      letzter_erfolg_am TEXT,
      letzter_fehler TEXT,
      verknuepft_am TEXT,
      verknuepft_von TEXT REFERENCES personen(churchtools_person_id)
    );
  `);
  // Startkategorien nur in eine leere Tabelle (danach pflegt sie Admin → Verträge).
  if (!db.prepare('SELECT 1 FROM vertrag_kategorien LIMIT 1').get()) {
    const insert = db.prepare('INSERT INTO vertrag_kategorien (name) VALUES (?)');
    for (const name of STANDARD_KATEGORIEN) insert.run(name);
  }
}
