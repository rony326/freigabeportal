// Konten-Import: Zeilen einer Tabelle prüfen und Personennamen den Personen im Portal zuordnen.
// Reiner Service ohne Datenbankzugriff; Lesen der Datei und Speichern machen die Route bzw. kontenRepo.

import { BUCHUNGSARTEN, BUCHUNGSART_LABEL } from '../db/kontenRepo.js';

// Die vier Freigabe-Rollen eines Kontos (Schlüsselnamen wie in den Spalten und in createKonto).
export const ROLLEN = ['freigeber1', 'stellvertreter1', 'freigeber2', 'stellvertreter2'];

const ROLLEN_LABEL = {
  freigeber1: 'Freigeber 1',
  stellvertreter1: 'Stellvertreter 1',
  freigeber2: 'Freigeber 2',
  stellvertreter2: 'Stellvertreter 2',
};

/**
 * Normalisiert einen Namen für den Vergleich: Umlaute ausgeschrieben, Akzente entfernt,
 * Kleinschreibung, Kommas und Punkte als Leerzeichen, Leerzeichen zusammengezogen.
 * @param {string} text
 * @returns {string}
 */
export function normalisiereName(text) {
  return String(text ?? '')
    .normalize('NFC')
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .replace(/Ä/g, 'ae').replace(/Ö/g, 'oe').replace(/Ü/g, 'ue')
    .replace(/ß/g, 'ss').replace(/ẞ/g, 'ss')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[,.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Tabellenspalte als Buchstaben (0 → A, 25 → Z, 26 → AA, 27 → AB …).
 * @param {number} index
 * @returns {string}
 */
export function spaltenBuchstabe(index) {
  let n = index + 1;
  let text = '';
  while (n > 0) {
    const rest = (n - 1) % 26;
    text = String.fromCharCode(65 + rest) + text;
    n = Math.floor((n - 1) / 26);
  }
  return text;
}

/**
 * Baut einen Index «normalisierter Name → Personen» (Vorname Nachname und Nachname Vorname).
 * @param {{churchtools_person_id: string, vorname: string, nachname: string}[]} personen
 * @returns {Map<string, object[]>}
 */
export function baueNamensIndex(personen) {
  const index = new Map();
  for (const person of personen) {
    const schluessel = new Set([
      normalisiereName(`${person.vorname} ${person.nachname}`),
      normalisiereName(`${person.nachname} ${person.vorname}`),
    ]);
    for (const s of schluessel) {
      if (!index.has(s)) index.set(s, []);
      index.get(s).push(person);
    }
  }
  return index;
}

// Levenshtein-Distanz zweier Zeichenketten.
function distanz(a, b) {
  let vorher = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const aktuell = [i];
    for (let j = 1; j <= b.length; j++) {
      aktuell[j] = Math.min(vorher[j] + 1, aktuell[j - 1] + 1, vorher[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    vorher = aktuell;
  }
  return vorher[b.length];
}

/**
 * Sortiert alle Personen nach Ähnlichkeit zum Namen (ähnlichste zuerst).
 * Rang 0: ein Wort des Namens ist gleich Vor- oder Nachname; sonst nach Levenshtein-Distanz.
 * @param {string} name
 * @param {object[]} personen
 * @returns {object[]}
 */
export function schlageVor(name, personen) {
  const schluessel = normalisiereName(name);
  const woerter = schluessel.split(' ').filter(Boolean);
  const bewertet = personen.map((person) => {
    const vor = normalisiereName(person.vorname);
    const nach = normalisiereName(person.nachname);
    const rang = woerter.some((w) => w === vor || w === nach) ? 0 : 1;
    const d = Math.min(
      distanz(schluessel, normalisiereName(`${person.vorname} ${person.nachname}`)),
      distanz(schluessel, normalisiereName(`${person.nachname} ${person.vorname}`)),
    );
    return { person, rang, d };
  });
  bewertet.sort((x, y) =>
    x.rang - y.rang
    || x.d - y.d
    || String(x.person.nachname).localeCompare(String(y.person.nachname), 'de')
    || String(x.person.vorname).localeCompare(String(y.person.vorname), 'de'));
  return bewertet.map((b) => b.person);
}

/**
 * Liest die Buchungsart aus einer Zelle. Leer = beides, unbekannt = null.
 * @param {string} text
 * @returns {'rechnung'|'gutschrift'|'beides'|null}
 */
export function parseBuchungsart(text) {
  const n = normalisiereName(String(text ?? '').replace(/\//g, ' '));
  if (!n) return 'beides';
  for (const art of BUCHUNGSARTEN) {
    if (n === art || n === normalisiereName(BUCHUNGSART_LABEL[art].replace(/\//g, ' '))) return art;
  }
  return null;
}

/**
 * Erkennt die Spalten anhand der Kopfzeile. Liefert je Feld den Spaltenindex oder -1.
 * @param {string[]} kopf
 * @returns {Record<string, number>}
 */
export function erkenneSpalten(kopf) {
  const spalten = { kontonummer: -1, bezeichnung: -1, freigeber1: -1, stellvertreter1: -1, freigeber2: -1, stellvertreter2: -1, buchungsart: -1 };
  const setze = (feld, i) => { if (spalten[feld] === -1) spalten[feld] = i; };
  kopf.forEach((zelle, i) => {
    const n = normalisiereName(zelle).replace(/-/g, ' ');
    const ziffer = n.match(/[12]/)?.[0];
    if (/\b(stv|stellvertret\w*)/.test(n) && ziffer) setze(`stellvertreter${ziffer}`, i);
    else if (/\b(freigeber|freigabe\w*)/.test(n) && ziffer) setze(`freigeber${ziffer}`, i);
    else if (/bezeichnung|\b(name|beschreibung)\b/.test(n)) setze('bezeichnung', i);
    else if (/\b(buchungsart|kontoart|art|typ)\b/.test(n)) setze('buchungsart', i);
    else if (/\b(konto\w*|nummer|nr)\b/.test(n)) setze('kontonummer', i);
  });
  return spalten;
}

// Zellenwert als getrimmter Text (Zahlen aus Excel eingeschlossen).
function zelle(zeile, index) {
  if (index < 0 || index >= zeile.length) return '';
  const wert = zeile[index];
  return wert == null ? '' : String(wert).trim();
}

/**
 * Prüft die Importzeilen. Liefert gültige Zeilen (passend zu createKonto), Fehler und
 * die Namen, die nicht eindeutig einer Person zugeordnet werden konnten.
 * @param {string[][]} zeilen
 * @param {{spalten: Record<string, number>, hatKopfzeile: boolean}} aufbau
 * @param {{personen: object[], bestehendeNummern: Set<string>, zuordnungen: Record<string, string>, inaktivePersonen?: object[]}} kontext
 *   inaktivePersonen: vorhandene, aber nicht wählbare Personen (nur für den Grund «nur als inaktive Person vorhanden»)
 * @returns {{gueltig: object[], fehler: object[], namen: object[]}}
 */
export function pruefeImport(zeilen, { spalten, hatKopfzeile }, { personen, bestehendeNummern, zuordnungen, inaktivePersonen = [] }) {
  const index = baueNamensIndex(personen);
  const inaktivIndex = baueNamensIndex(inaktivePersonen);
  const nachId = new Map(personen.map((p) => [String(p.churchtools_person_id), p]));
  const gueltig = [];
  const fehler = [];
  const namen = new Map();
  const gesehen = new Set();

  zeilen.forEach((roh, i) => {
    if (hatKopfzeile && i === 0) return;
    if (roh.every((z) => zelle([z], 0) === '')) return;
    const zeile = i + 1;
    const gruende = [];
    const kontonummer = zelle(roh, spalten.kontonummer);
    const bezeichnung = zelle(roh, spalten.bezeichnung);

    if (!kontonummer) gruende.push('Kontonummer fehlt (Pflichtfeld)');
    else if (bestehendeNummern.has(kontonummer)) gruende.push(`Kontonummer ${kontonummer} existiert bereits`);
    else if (gesehen.has(kontonummer)) gruende.push(`Kontonummer ${kontonummer} kommt in der Datei mehrfach vor`);
    if (kontonummer) gesehen.add(kontonummer);
    if (!bezeichnung) gruende.push('Bezeichnung fehlt (Pflichtfeld)');

    let buchungsart = 'beides';
    if (spalten.buchungsart >= 0) {
      buchungsart = parseBuchungsart(zelle(roh, spalten.buchungsart));
      if (!buchungsart) gruende.push(`Buchungsart «${zelle(roh, spalten.buchungsart)}» unbekannt`);
    }

    const ids = {};
    for (const rolle of ROLLEN) {
      const text = zelle(roh, spalten[rolle]);
      if (!text) { gruende.push(`${ROLLEN_LABEL[rolle]} fehlt`); continue; }
      const schluessel = normalisiereName(text);
      const treffer = index.get(schluessel) ?? [];
      // Eine ausdrückliche Zuordnung des Admins geht vor jedem automatischen Treffer.
      const gewaehlt = zuordnungen[schluessel] != null && nachId.has(String(zuordnungen[schluessel])) ? String(zuordnungen[schluessel]) : null;
      const inaktiv = treffer.length === 0 && (inaktivIndex.get(schluessel) ?? []).length > 0;
      let id = null;
      if (treffer.length === 1 && !gewaehlt) {
        id = String(treffer[0].churchtools_person_id);
      } else {
        const eintrag = namen.get(schluessel) ?? { schluessel, name: text, anzahl: 0, treffer: treffer.length, inaktiv, gewaehlt, vorschlaege: schlageVor(text, personen) };
        eintrag.anzahl += 1;
        namen.set(schluessel, eintrag);
        if (gewaehlt) id = gewaehlt;
        else {
          const anzeige = treffer.length > 1 ? `${treffer[0].vorname} ${treffer[0].nachname}` : text;
          const grund = treffer.length > 1 ? 'ist mehrdeutig' : inaktiv ? 'nur als inaktive Person vorhanden' : 'nicht gefunden';
          gruende.push(`${ROLLEN_LABEL[rolle]}: «${anzeige}» ${grund}, bitte zuordnen`);
        }
      }
      ids[rolle] = id;
    }

    const alle = ROLLEN.map((r) => ids[r]);
    if (alle.every(Boolean) && new Set(alle).size < 4) gruende.push('Es braucht vier verschiedene Personen');

    if (gruende.length) {
      fehler.push({ zeile, kontonummer, grund: gruende.join('; ') });
    } else {
      gueltig.push({
        zeile, kontonummer, bezeichnung, buchungsart,
        freigeber1Id: ids.freigeber1, stellvertreter1Id: ids.stellvertreter1,
        freigeber2Id: ids.freigeber2, stellvertreter2Id: ids.stellvertreter2,
      });
    }
  });

  return { gueltig, fehler, namen: [...namen.values()] };
}
