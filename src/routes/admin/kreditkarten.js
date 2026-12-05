// Admin → Kreditkarten (`/admin/kreditkarten`, Recht `kreditkarten_verwalten`, docs/kreditkarten-belege.md): Karten mit Bezeichnung, Endziffern, Karteninhaber, verantwortlicher Person, offener oder eingeschränkter Erfassung (Erfasser-Liste) und Absender-Muster für die Erkennung anlegen, ändern, (de)aktivieren.

import { Router } from 'express';
import {
  createKreditkarte, updateKreditkarte, setKreditkarteAktiv, getKreditkarteById, listKreditkarten, listErfasserIds, setErfasser,
} from '../../db/kreditkartenRepo.js';
import { listActivePersons, getPersonById } from '../../db/personenRepo.js';
import { isValidAbsenderMuster, ABSENDER_MUSTER_FEHLER } from '../../utils/absenderMuster.js';
import { leseText, MAX_LAENGE } from '../../utils/eingabe.js';

const ENDZIFFERN_PATTERN = /^\d{4}$/;

// Liest und bereinigt die Formularwerte. Ein mehrfach gesendetes Feld (Liste statt Einzelwert) ergibt einen
// Eingabefehler in `errors` statt eines Absturzes.
function formWerte(body, errors = []) {
  const text = (wert, feld, max = MAX_LAENGE.einzeilig) => {
    const gelesen = leseText(wert, { max, feld });
    if (gelesen.fehler) errors.push(gelesen.fehler);
    return gelesen.wert;
  };
  return {
    bezeichnung: text(body.bezeichnung, 'Bezeichnung'),
    karteEndziffern: text(body.karteEndziffern, 'Endziffern', MAX_LAENGE.kennung),
    karteninhaberName: text(body.karteninhaberName, 'Karteninhaber'),
    verantwortlichId: text(body.verantwortlichId, 'Verantwortliche Person', MAX_LAENGE.kennung),
    // Keine Checkbox-Übermittlung = Modus B (nur Liste) -- gleiche Konvention wie die anderen Schalter.
    erfassungOffen: Boolean(body.erfassungOffen),
    erfasserIds: [].concat(body.erfasserIds || []).filter((id) => typeof id === 'string'),
    absenderMuster: text(body.absenderMuster, 'Absender-Muster'),
  };
}

export function createKreditkartenAdminRouter({ db, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // Zwei Karten desselben Herausgebers haben denselben Absender. Ihre Abrechnungen lassen sich dann nur über
  // die Endziffern der richtigen Karte zuordnen (kkErkennung.js): Beide Karten brauchen eigene, verschiedene
  // Endziffern. Eine bestehende Karte ohne Endziffern bleibt bearbeitbar, damit sich der Zustand auflösen lässt.
  function gleicherAbsenderFehler(werte, eigeneId) {
    if (!werte.absenderMuster) return [];
    const muster = werte.absenderMuster.toLowerCase();
    const andere = listKreditkarten(db).filter((k) => k.id !== eigeneId && (k.absender_muster || '').trim().toLowerCase() === muster);
    const errors = [];
    for (const karte of andere) {
      if (!werte.karteEndziffern) {
        errors.push(`Die Karte «${karte.bezeichnung}» hat denselben Absender. Abrechnungen lassen sich dann nur über die Endziffern der richtigen Karte zuordnen: Bitte hier die vier Endziffern erfassen.`);
      } else if (karte.karte_endziffern === werte.karteEndziffern) {
        errors.push(`Die Karte «${karte.bezeichnung}» hat denselben Absender und dieselben Endziffern. Das ist dieselbe Karte: Bitte die bestehende Karte bearbeiten.`);
      } else if (!karte.karte_endziffern && eigeneId === null) {
        errors.push(`Die Karte «${karte.bezeichnung}» hat denselben Absender, aber keine Endziffern. Bitte bei «${karte.bezeichnung}» zuerst die Endziffern erfassen, sonst lassen sich die Abrechnungen nicht unterscheiden.`);
      }
    }
    return errors;
  }

  // Prüft die Werte (Bezeichnung, 4 Endziffern, verantwortliche Person, Absender-Muster).
  // `eigeneId`: beim Bearbeiten die Karte selbst. `errors`: bereits beim Lesen entstandene Eingabefehler.
  function validiere(werte, eigeneId = null, errors = []) {
    if (!werte.bezeichnung && errors.length === 0) errors.push('Bitte eine Bezeichnung angeben.');
    if (werte.karteEndziffern && !ENDZIFFERN_PATTERN.test(werte.karteEndziffern)) errors.push('Endziffern müssen genau vier Ziffern sein (nie die ganze Kartennummer).');
    if (werte.absenderMuster && !isValidAbsenderMuster(werte.absenderMuster)) errors.push(ABSENDER_MUSTER_FEHLER);
    errors.push(...gleicherAbsenderFehler(werte, eigeneId));
    const verantwortlich = werte.verantwortlichId ? getPersonById(db, werte.verantwortlichId) : null;
    if (!verantwortlich || !verantwortlich.aktiv) errors.push('Bitte eine aktive verantwortliche Person wählen.');
    const aktiveIds = new Set(listActivePersons(db).map((p) => p.churchtools_person_id));
    if (werte.erfasserIds.some((id) => !aktiveIds.has(id))) errors.push('Die Erfasser-Liste enthält eine unbekannte Person.');
    return errors;
  }

  // Rendert das Formular.
  function renderForm(res, status, { karte, werte, errors }) {
    res.status(status).render('admin/kreditkarten-form', { karte, werte, errors, personen: listActivePersons(db) });
  }

  // GET /admin/kreditkarten – Liste.
  router.get('/', (req, res) => {
    const karten = listKreditkarten(db, { includeInactive: true }).map((k) => ({ ...k, verantwortlich: getPersonById(db, k.verantwortlich_id) }));
    res.render('admin/kreditkarten-liste', { karten });
  });

  // GET /admin/kreditkarten/neu – Formular.
  router.get('/neu', (req, res) => {
    renderForm(res, 200, { karte: null, werte: formWerte({ erfassungOffen: '1' }), errors: [] });
  });

  // POST /admin/kreditkarten – legt eine Karte an.
  router.post('/', csrfProtection, (req, res) => {
    const eingabeFehler = [];
    const werte = formWerte(req.body, eingabeFehler);
    const errors = validiere(werte, null, eingabeFehler);
    if (errors.length > 0) return renderForm(res, 400, { karte: null, werte, errors });
    const id = createKreditkarte(db, werte);
    setErfasser(db, id, werte.erfassungOffen ? [] : werte.erfasserIds);
    res.redirect('/admin/kreditkarten');
  });

  // GET /admin/kreditkarten/:id/bearbeiten – Bearbeitungsformular.
  router.get('/:id/bearbeiten', (req, res) => {
    const karte = getKreditkarteById(db, Number(req.params.id));
    if (!karte) return res.status(404).render('error', { message: 'Kreditkarte nicht gefunden.' });
    renderForm(res, 200, {
      karte,
      werte: {
        bezeichnung: karte.bezeichnung,
        karteEndziffern: karte.karte_endziffern || '',
        karteninhaberName: karte.karteninhaber_name || '',
        verantwortlichId: karte.verantwortlich_id,
        erfassungOffen: Boolean(karte.erfassung_offen),
        erfasserIds: listErfasserIds(db, karte.id),
        absenderMuster: karte.absender_muster || '',
      },
      errors: [],
    });
  });

  // POST /admin/kreditkarten/:id – speichert Änderungen (Erfasser-Liste wird komplett ersetzt).
  router.post('/:id', csrfProtection, (req, res) => {
    const karte = getKreditkarteById(db, Number(req.params.id));
    if (!karte) return res.status(404).render('error', { message: 'Kreditkarte nicht gefunden.' });
    const eingabeFehler = [];
    const werte = formWerte(req.body, eingabeFehler);
    const errors = validiere(werte, karte.id, eingabeFehler);
    if (errors.length > 0) return renderForm(res, 400, { karte, werte, errors });
    updateKreditkarte(db, karte.id, werte);
    setErfasser(db, karte.id, werte.erfassungOffen ? [] : werte.erfasserIds);
    res.redirect('/admin/kreditkarten');
  });

  // POST /admin/kreditkarten/:id/deaktivieren – Karte abschalten.
  router.post('/:id/deaktivieren', csrfProtection, (req, res) => {
    setKreditkarteAktiv(db, Number(req.params.id), false);
    res.redirect('/admin/kreditkarten');
  });

  // POST /admin/kreditkarten/:id/aktivieren – Karte wieder einschalten.
  router.post('/:id/aktivieren', csrfProtection, (req, res) => {
    setKreditkarteAktiv(db, Number(req.params.id), true);
    res.redirect('/admin/kreditkarten');
  });

  return router;
}
