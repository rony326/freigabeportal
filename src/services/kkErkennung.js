// Automatische Erkennung der Kreditkarte einer Abrechnung beim Rechnungseingang (Absender-Muster oder Endziffern im PDF-Text).
import { listKreditkarten } from '../db/kreditkartenRepo.js';
import { bewerteAbsenderMuster } from '../db/jobsRepo.js';
import { findeEndziffern } from './kkTextAnalyse.js';

// Automatische Kartenerkennung beim n8n-Eingang (Etappe 2, Spec 6b): trifft genau eine aktive
// Karte per Absender (Absender-Muster der Karte) oder per im PDF-Text gefundenen Endziffern zu,
// wird diese Karte als Treffer zurückgegeben. Bei mehreren Treffern gilt die eine Karte, auf die beides
// passt (zwei Karten desselben Herausgebers); sonst null, damit der Aufrufer keine fachliche
// Entscheidung erzwingt (siehe kkMarkierung.js).
export function erkenneKarte(db, { absender, text }) {
  const karten = listKreditkarten(db);
  const treffer = new Map();
  for (const karte of karten) {
    if (karte.absender_muster && bewerteAbsenderMuster(absender, karte.absender_muster)) treffer.set(karte.id, { karte, grund: 'Absender' });
  }
  const ziffern = findeEndziffern(text);
  for (const karte of karten) {
    if (karte.karte_endziffern && ziffern.has(karte.karte_endziffern)) {
      const vorher = treffer.get(karte.id);
      treffer.set(karte.id, { karte, grund: vorher ? 'Absender + Endziffern' : 'Endziffern' });
    }
  }
  if (treffer.size === 1) return [...treffer.values()][0];
  // Mehrere Karten desselben Herausgebers (gleicher Absender): Es zählt die eine Karte, auf die Absender UND
  // Endziffern passen. Bleibt es mehrdeutig, entscheidet niemand automatisch.
  const beides = [...treffer.values()].filter((t) => t.grund === 'Absender + Endziffern');
  return beides.length === 1 ? beides[0] : null;
}

// Ohne aktive Karte mit Absender-Muster oder Endziffern kann erkenneKarte nie treffen -- der
// Eingang spart sich dann die PDF-Textextraktion.
// (Siehe Kommentar.)
export function hatErkennbareKarten(db) {
  return listKreditkarten(db).some((karte) => karte.absender_muster || karte.karte_endziffern);
}
