// Währungen und feste Kurse (docs/waehrungen.md). CHF ist die Hauswährung (Kurs 1) und steht nicht in der Tabelle `waehrungen`.
// Ein Beleg ohne Währung (NULL) gilt als CHF.

export const HAUSWAEHRUNG = 'CHF';

// ISO-4217-förmiger Code: drei Grossbuchstaben.
export function istWaehrungsCode(code) {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code);
}

// @returns {{code:string, kurs:number|null, aktiv:boolean, geaendert_am:string|null, geaendert_von:string|null}[]} alle Fremdwährungen
export function listWaehrungen(db) {
  return db.prepare('SELECT code, kurs, aktiv, geaendert_am, geaendert_von FROM waehrungen ORDER BY code').all()
    .map((z) => ({ ...z, aktiv: z.aktiv === 1 }));
}

// Wählbare Währungen für die Kontierung: CHF zuerst, dann aktive Fremdwährungen mit gesetztem Kurs.
// @returns {{code:string, kurs:number}[]}
export function listWaehlbareWaehrungen(db) {
  const fremd = db.prepare('SELECT code, kurs FROM waehrungen WHERE aktiv = 1 AND kurs IS NOT NULL AND kurs > 0 ORDER BY code').all();
  return [{ code: HAUSWAEHRUNG, kurs: 1 }, ...fremd];
}

// @returns {number|null} Kurs (CHF je 1 Einheit) einer wählbaren Währung; null, wenn unbekannt, inaktiv oder ohne Kurs
export function waehlbarerKurs(db, code) {
  if (!code || code === HAUSWAEHRUNG) return 1;
  const z = db.prepare('SELECT kurs FROM waehrungen WHERE code = ? AND aktiv = 1 AND kurs IS NOT NULL AND kurs > 0').get(code);
  return z ? z.kurs : null;
}

// Legt eine Fremdwährung an oder ändert Kurs und Aktiv-Schalter. Wirft bei ungültigem Code, CHF oder ungültigem Kurs.
// Aktiv ohne Kurs ist nicht möglich.
export function setzeWaehrung(db, { code, kurs, aktiv, personId }) {
  if (!istWaehrungsCode(code) || code === HAUSWAEHRUNG) throw new Error('Ungültiger Währungscode');
  const kursZahl = kurs === null || kurs === undefined || kurs === '' ? null : Number(kurs);
  if (kursZahl !== null && (!Number.isFinite(kursZahl) || kursZahl <= 0 || kursZahl > 100000)) throw new Error('Ungültiger Kurs');
  if (aktiv && kursZahl === null) throw new Error('Eine aktive Währung braucht einen Kurs');
  db.prepare(`INSERT INTO waehrungen (code, kurs, aktiv, geaendert_am, geaendert_von) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET kurs = excluded.kurs, aktiv = excluded.aktiv, geaendert_am = excluded.geaendert_am, geaendert_von = excluded.geaendert_von`)
    .run(code, kursZahl, aktiv ? 1 : 0, new Date().toISOString(), personId ?? null);
}

// Umrechnung in CHF-Gegenwert (zwei Nachkommastellen genügen für Auswertung und Prüfungen).
export function inChf(betrag, kurs) {
  return betrag * (kurs ?? 1);
}
