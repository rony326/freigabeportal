// Vertragsverwaltung: reine Datums- und Betragslogik (keine DB, keine Abhängigkeiten). Alle Datumswerte sind ISO-Strings
// `YYYY-MM-DD`; gerechnet wird in UTC (Date.UTC), damit Sommerzeitwechsel keine Tage verschieben.

const ISO_DATUM = /^(\d{4})-(\d{2})-(\d{2})$/;

function zerlege(iso) {
  const m = ISO_DATUM.exec(String(iso ?? ''));
  if (!m) throw new Error(`Ungültiges Datum: ${iso}`);
  return { jahr: Number(m[1]), monat: Number(m[2]), tag: Number(m[3]) };
}

function iso(jahr, monat, tag) {
  return `${String(jahr).padStart(4, '0')}-${String(monat).padStart(2, '0')}-${String(tag).padStart(2, '0')}`;
}

function tageImMonat(jahr, monat) {
  return new Date(Date.UTC(jahr, monat, 0)).getUTCDate();
}

// Datum plus `monate` Monate. Fehlt der Tag im Zielmonat (31.01. + 1 Monat), wird auf das Monatsende geklemmt.
// `ankerTag` (Standard: Tag von `iso`) ist der gewünschte Tag: nach einem geklemmten Monat springt der Termin
// wieder darauf zurück (28.02. mit Anker 31 + 1 Monat = 31.03.).
export function addMonate(datum, monate, ankerTag) {
  const { jahr, monat, tag } = zerlege(datum);
  const anker = ankerTag ?? tag;
  const index = jahr * 12 + (monat - 1) + monate;
  const zielJahr = Math.floor(index / 12);
  const zielMonat = (index % 12) + 1;
  return iso(zielJahr, zielMonat, Math.min(anker, tageImMonat(zielJahr, zielMonat)));
}

// Kündigungsfrist-Stichtag: Verlängerungstermin minus Kündigungsfrist in Tagen.
export function fristDatum(termin, kuendigungsfristTage) {
  const { jahr, monat, tag } = zerlege(termin);
  const d = new Date(Date.UTC(jahr, monat - 1, tag - Number(kuendigungsfristTage)));
  return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

// Rückt einen vergangenen Verlängerungstermin auf den ersten Termin >= `heute` vor (auch über mehrere Zyklen, falls
// der Job eine Weile nicht lief). Ein Termin, der nicht in der Vergangenheit liegt, bleibt unverändert.
export function ruecktTermin(termin, intervallMonate, heute, ankerTag) {
  const n = Number(intervallMonate);
  if (!Number.isInteger(n) || n < 1) throw new Error('Verlängerungsintervall muss mindestens 1 Monat sein');
  zerlege(heute);
  let neu = termin;
  // Jeder Schritt rechnet vom ursprünglichen Termin aus, damit die Klemmung nicht kumuliert.
  for (let k = 1; neu < heute; k += 1) neu = addMonate(termin, k * n, ankerTag);
  return neu;
}

// Heutiges Datum in der Zeitzone Europe/Zurich.
export function zuerichHeute(jetzt = new Date()) {
  // en-CA formatiert als YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' }).format(jetzt);
}

// Betrag in CHF normalisieren: akzeptiert Apostroph als Tausendertrenner und Komma oder Punkt als Dezimaltrenner
// (höchstens zwei Nachkommastellen). Leer → null; alles andere (Text, negativ, mehrere Trenner) wirft.
export function normalisiereBetrag(eingabe) {
  const roh = String(eingabe ?? '').trim();
  if (roh === '') return null;
  const ohneTausender = roh.replace(/['’\s]/g, '');
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(ohneTausender);
  if (!m) throw new Error('Ungültiger Betrag');
  const franken = m[1].replace(/^0+(?=\d)/, '');
  const rappen = (m[2] ?? '').padEnd(2, '0');
  return `${franken}.${rappen}`;
}
