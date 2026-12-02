// Vertragsverwaltung: Datenzugriff auf `vertraege` und `vertrag_kategorien` (Schema: db/vertraegeSchema.js).
// Zugriffsregeln liegen in services/vertraegeZugriff.js, die Datumslogik in services/vertraege.js.
// Das Kündigungsfrist-Datum (`frist_datum`) wird in jeder Abfrage aus Termin minus Frist berechnet, nicht gespeichert.
import { normalisiereBetrag } from '../services/vertraege.js';

// Spalten, die createVertrag/updateVertrag schreiben dürfen (Status, Kündigung und Marker nur über eigene Funktionen).
const SCHREIBBARE_SPALTEN = [
  'anbieter', 'kategorie_id', 'beschreibung', 'eigentuemer_person_id', 'kosten_betrag', 'kosten_intervall',
  'vertragsbeginn', 'verlaengerungsintervall_monate', 'kuendigungsfrist_tage', 'naechster_verlaengerungstermin',
  'vertragsart', 'produkt', 'lizenzplaetze', 'konto_email', 'verwaltungslink', 'passwortmanager_ref', 'zahlungsweg',
  'kreditkarte_id', 'kostenstelle', 'automatische_verlaengerung', 'nutzungsende', 'lizenz_ablauf',
];

const FRIST_SQL = "date(v.naechster_verlaengerungstermin, '-' || v.kuendigungsfrist_tage || ' days')";

const SELECT_VERTRAG = `
  SELECT v.*, ${FRIST_SQL} AS frist_datum, k.name AS kategorie_name, k.aktiv AS kategorie_aktiv,
         p.vorname || ' ' || p.nachname AS eigentuemer_name, p.email AS eigentuemer_email, p.aktiv AS eigentuemer_aktiv
  FROM vertraege v
  JOIN vertrag_kategorien k ON k.id = v.kategorie_id
  LEFT JOIN personen p ON p.churchtools_person_id = v.eigentuemer_person_id`;

function jetztIso() {
  return new Date().toISOString();
}

// Nur bekannte Spalten übernehmen; leere Texte werden NULL, der Betrag wird normalisiert (wirft bei ungültiger Eingabe).
function bereinige(felder) {
  const sauber = {};
  for (const spalte of SCHREIBBARE_SPALTEN) {
    if (!Object.hasOwn(felder, spalte)) continue;
    let wert = felder[spalte];
    if (spalte === 'kosten_betrag') wert = normalisiereBetrag(wert);
    else if (typeof wert === 'string' && wert.trim() === '') wert = null;
    else if (typeof wert === 'string') wert = wert.trim();
    sauber[spalte] = wert ?? null;
  }
  return sauber;
}

export function listKategorien(db, { nurAktive = false } = {}) {
  const where = nurAktive ? 'WHERE aktiv = 1' : '';
  return db.prepare(`SELECT id, name, aktiv FROM vertrag_kategorien ${where} ORDER BY name COLLATE NOCASE`).all();
}

export function createKategorie(db, name) {
  const sauber = String(name ?? '').trim();
  if (!sauber) throw new Error('Name fehlt');
  if (db.prepare('SELECT 1 FROM vertrag_kategorien WHERE name = ? COLLATE NOCASE').get(sauber)) throw new Error('Kategorie existiert bereits');
  return Number(db.prepare('INSERT INTO vertrag_kategorien (name) VALUES (?)').run(sauber).lastInsertRowid);
}

export function setKategorieAktiv(db, id, aktiv) {
  db.prepare('UPDATE vertrag_kategorien SET aktiv = ? WHERE id = ?').run(aktiv ? 1 : 0, id);
}

export function getKategorie(db, id) {
  return db.prepare('SELECT id, name, aktiv FROM vertrag_kategorien WHERE id = ?').get(id);
}

export function createVertrag(db, felder) {
  const sauber = bereinige(felder);
  const jetzt = jetztIso();
  const spalten = [...Object.keys(sauber), 'erstellt_am', 'aktualisiert_am'];
  const werte = [...Object.values(sauber), jetzt, jetzt];
  const sql = `INSERT INTO vertraege (${spalten.join(', ')}) VALUES (${spalten.map(() => '?').join(', ')})`;
  return Number(db.prepare(sql).run(...werte).lastInsertRowid);
}

export function updateVertrag(db, id, felder) {
  const sauber = bereinige(felder);
  const spalten = Object.keys(sauber);
  if (spalten.length === 0) return;
  // Ändert sich Termin oder Kündigungsfrist von Hand, beginnt für die Erinnerungen ein neuer Zyklus: sonst bliebe der
  // Marker des alten Zyklus stehen und der Vertrag würde nie mehr erinnert.
  const alt = db.prepare('SELECT naechster_verlaengerungstermin AS t, kuendigungsfrist_tage AS f FROM vertraege WHERE id = ?').get(id);
  const fristGeaendert = alt && (
    (Object.hasOwn(sauber, 'naechster_verlaengerungstermin') && sauber.naechster_verlaengerungstermin !== alt.t)
    || (Object.hasOwn(sauber, 'kuendigungsfrist_tage') && Number(sauber.kuendigungsfrist_tage) !== alt.f));
  const sql = `UPDATE vertraege SET ${spalten.map((s) => `${s} = ?`).join(', ')}${fristGeaendert ? ', erinnerung_gesendet_am = NULL, eskalation_gesendet_am = NULL' : ''}, aktualisiert_am = ? WHERE id = ?`;
  db.prepare(sql).run(...Object.values(sauber), jetztIso(), id);
}

export function getVertrag(db, id) {
  return db.prepare(`${SELECT_VERTRAG} WHERE v.id = ?`).get(id);
}

export function deleteVertrag(db, id) {
  db.prepare('DELETE FROM vertraege WHERE id = ?').run(id);
}

// Übersicht, sortiert nach Kündigungsfrist. `fristInTagen` filtert aktive Verträge mit Frist <= heute + N Tage.
export function listVertraege(db, { eigentuemerId, kategorieId, status, fristInTagen, heute } = {}) {
  const bedingungen = [];
  const params = [];
  if (eigentuemerId !== undefined && eigentuemerId !== null) { bedingungen.push('v.eigentuemer_person_id = ?'); params.push(String(eigentuemerId)); }
  if (kategorieId) { bedingungen.push('v.kategorie_id = ?'); params.push(Number(kategorieId)); }
  if (status) { bedingungen.push('v.status = ?'); params.push(status); }
  if (fristInTagen !== undefined && fristInTagen !== null) {
    bedingungen.push(`v.status = 'aktiv' AND ${FRIST_SQL} <= date(?, '+' || ? || ' days')`);
    params.push(heute, Number(fristInTagen));
  }
  const where = bedingungen.length ? `WHERE ${bedingungen.join(' AND ')}` : '';
  return db.prepare(`${SELECT_VERTRAG} ${where} ORDER BY frist_datum, v.anbieter COLLATE NOCASE, v.id`).all(...params);
}

// Kündigung erfassen: nur aus `aktiv` (atomar per Bedingung im UPDATE, damit zwei gleichzeitige Klicks nicht doppelt zählen).
export function kuendige(db, id, personId, jetzt) {
  const ergebnis = db.prepare(`UPDATE vertraege SET status = 'gekuendigt', gekuendigt_am = ?, gekuendigt_von_person_id = ?, aktualisiert_am = ?
    WHERE id = ? AND status = 'aktiv'`).run(jetzt, String(personId), jetzt, id);
  if (ergebnis.changes === 0) throw new Error('Vertrag ist nicht aktiv');
}

// Für den Tagesjob: aktive (Erinnerung/Verlängerung) und gekündigte (Ablauf) Verträge.
export function listFaelligeFuerJob(db) {
  return db.prepare(`${SELECT_VERTRAG} WHERE v.status IN ('aktiv', 'gekuendigt') ORDER BY v.id`).all();
}

export function hatEigeneVertraege(db, personId) {
  if (!personId) return false;
  return Boolean(db.prepare('SELECT 1 FROM vertraege WHERE eigentuemer_person_id = ? LIMIT 1').get(String(personId)));
}
