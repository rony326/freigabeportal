// Gemeinsame Datumsprüfung für Formulare. Hintergrund: `new Date('2026-02-31')` ergibt in Node kein ungültiges
// Datum, sondern still den 3. März; ein Format-Muster allein lässt also den 31.02. und das Jahr 9999 durch.

const MUSTER = /^(\d{4})-(\d{2})-(\d{2})$/;

// true bei einem Kalendertag, den es gibt, im Format JJJJ-MM-TT.
export function istKalenderdatum(text) {
  const treffer = typeof text === 'string' ? MUSTER.exec(text) : null;
  if (!treffer) return false;
  const [jahr, monat, tag] = treffer.slice(1).map(Number);
  const datum = new Date(Date.UTC(jahr, monat - 1, tag));
  return datum.getUTCFullYear() === jahr && datum.getUTCMonth() === monat - 1 && datum.getUTCDate() === tag;
}

// Heutiges Datum (UTC) als JJJJ-MM-TT.
export function heuteIso() {
  return new Date().toISOString().slice(0, 10);
}

// Dasselbe Datum `jahre` Jahre später (oder früher, wenn negativ). Der 29. Februar weicht auf den 28. aus.
export function verschiebeJahre(iso, jahre) {
  const [jahr, monat, tag] = iso.split('-').map(Number);
  let ziel = new Date(Date.UTC(jahr + jahre, monat - 1, tag));
  if (ziel.getUTCMonth() !== monat - 1) ziel = new Date(Date.UTC(jahr + jahre, monat, 0));
  return ziel.toISOString().slice(0, 10);
}

/**
 * Prüft ein Datum aus einem Formular.
 * @param {unknown} text Eingabe
 * @param {{fruehestens?: string, spaetestens?: string}} grenzen beide einschliesslich, JJJJ-MM-TT
 * @returns {'ungueltig'|'zu_frueh'|'zu_spaet'|null} null = in Ordnung
 */
export function datumsFehler(text, { fruehestens, spaetestens } = {}) {
  if (!istKalenderdatum(text)) return 'ungueltig';
  if (fruehestens && text < fruehestens) return 'zu_frueh';
  if (spaetestens && text > spaetestens) return 'zu_spaet';
  return null;
}

// Zahlungsziel: ein echter Kalendertag, höchstens zehn Jahre von heute entfernt (fängt Tippfehler im Jahr ab,
// lässt aber längst überfällige Rechnungen zu). @returns {string|null} Fehlermeldung oder null
export function zahlungszielFehler(text, heute = heuteIso()) {
  const fehler = datumsFehler(text, { fruehestens: verschiebeJahre(heute, -10), spaetestens: verschiebeJahre(heute, 10) });
  if (fehler === 'ungueltig') return 'Zahlungsziel ist kein gültiges Datum.';
  return fehler ? 'Das Zahlungsziel liegt mehr als zehn Jahre entfernt. Bitte das Jahr prüfen.' : null;
}
