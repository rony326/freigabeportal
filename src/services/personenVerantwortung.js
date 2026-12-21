// Verantwortung heute je Person (Admin → Personen): auf welchen aktiven Konten steht die Person als Freigeber 1/2 oder
// Stellvertretung, für welche aktiven Kreditkarten ist sie verantwortlich, ist sie im Ferienmodus oder vertritt sie heute
// jemanden. Reine Leseabfrage über bestehende Tabellen, nichts davon wird gespeichert. Als «Verantwortung» zählt, was heute
// Arbeit für die Person erzeugen kann (Konten, Karten, aktive Vertretung); der eigene Ferienmodus ist nur eine Information.

function leer() {
  return { f1: [], f2: [], sv: [], karten: [], ferien: null, vertritt: [], hatVerantwortung: false };
}

// @param {string} heute ISO-Datum (YYYY-MM-DD); nur für Tests überschreibbar
// @returns {Map<string, {f1: object[], f2: object[], sv: object[], karten: object[], ferien: object|null, vertritt: object[], hatVerantwortung: boolean}>}
export function ermittleVerantwortung(db, heute = new Date().toISOString().slice(0, 10)) {
  const nachPerson = new Map();
  const von = (id) => {
    if (!nachPerson.has(id)) nachPerson.set(id, leer());
    return nachPerson.get(id);
  };

  const konten = db
    .prepare('SELECT id, kontonummer, bezeichnung, freigeber1_id, stellvertreter1_id, freigeber2_id, stellvertreter2_id FROM konten WHERE aktiv = 1 ORDER BY kontonummer')
    .all();
  for (const k of konten) {
    const kurz = { id: k.id, kontonummer: k.kontonummer, bezeichnung: k.bezeichnung };
    von(k.freigeber1_id).f1.push(kurz);
    von(k.freigeber2_id).f2.push(kurz);
    // Dieselbe Person kann auf einem Konto beide Stellvertretungen sein; dann steht sie nur einmal da.
    if (k.stellvertreter1_id === k.stellvertreter2_id) {
      von(k.stellvertreter1_id).sv.push({ ...kurz, fuer: 'Freigeber 1 und 2' });
    } else {
      von(k.stellvertreter1_id).sv.push({ ...kurz, fuer: 'Freigeber 1' });
      von(k.stellvertreter2_id).sv.push({ ...kurz, fuer: 'Freigeber 2' });
    }
  }

  for (const karte of db.prepare('SELECT id, bezeichnung, karte_endziffern, verantwortlich_id FROM kreditkarten WHERE aktiv = 1 ORDER BY bezeichnung, id').all()) {
    von(karte.verantwortlich_id).karten.push({ id: karte.id, bezeichnung: karte.bezeichnung, endziffern: karte.karte_endziffern });
  }

  // Ferienmodus: laufend oder geplant (bis heute oder später). Der Vertreter muss aktiv sein, sonst läuft die Vertretung ins Leere.
  const ferien = db
    .prepare(
      `SELECT p.churchtools_person_id AS id, p.vorname, p.nachname, p.ferienmodus_von AS von, p.ferienmodus_bis AS bis,
              p.ferienmodus_stellvertreter_id AS vertreter_id, v.vorname AS v_vorname, v.nachname AS v_nachname, v.aktiv AS v_aktiv
       FROM personen p LEFT JOIN personen v ON v.churchtools_person_id = p.ferienmodus_stellvertreter_id
       WHERE p.ferienmodus_von IS NOT NULL AND p.ferienmodus_bis IS NOT NULL AND p.ferienmodus_bis >= ?`
    )
    .all(heute);
  for (const f of ferien) {
    const vertreterName = f.vertreter_id ? `${f.v_vorname} ${f.v_nachname}` : null;
    von(f.id).ferien = { von: f.von, bis: f.bis, vertreterName, laeuft: f.von <= heute };
    if (f.vertreter_id && f.v_aktiv === 1 && f.von <= heute) {
      von(f.vertreter_id).vertritt.push({ name: `${f.vorname} ${f.nachname}`, bis: f.bis });
    }
  }

  for (const eintrag of nachPerson.values()) {
    eintrag.hatVerantwortung = eintrag.f1.length + eintrag.f2.length + eintrag.sv.length + eintrag.karten.length + eintrag.vertritt.length > 0;
  }
  return nachPerson;
}

export { leer as leereVerantwortung };
