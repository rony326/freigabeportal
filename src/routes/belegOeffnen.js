// «Beleg öffnen» (`GET /beleg-oeffnen`, docs/kommentare.md): Belegnummer eingeben und auf die Seite wechseln, die die Person für diesen Vorgang
// öffnen darf (Arbeitsseite, Vorgangsansicht, Prüfseite). Ziel der Verweise in den Mails, die keine Links mehr enthalten (services/mailVerweis.js).
// Ohne Sichtrecht und bei unbekannter Nummer erscheint dieselbe Meldung, damit sich nicht erkennen lässt, welche Belege es gibt. Zugang: angemeldet.

import { Router } from 'express';
import { getJobById } from '../db/jobsRepo.js';
import { ansichtPfadFuer } from '../services/kommentare.js';

const NICHT_GEFUNDEN = 'Diesen Beleg gibt es nicht, oder du hast keinen Zugriff darauf.';

export function createBelegOeffnenRouter({ db, config }) {
  const router = Router();

  // GET /beleg-oeffnen[?nr=123] – ohne Nummer das Formular, mit Nummer die Weiterleitung (404 mit Formular, wenn nicht erlaubt).
  router.get('/', (req, res) => {
    const roh = typeof req.query.nr === 'string' ? req.query.nr.trim().replace(/^#/, '') : '';
    if (!roh) return res.render('beleg-oeffnen', { nr: '', fehler: null });
    if (!/^\d{1,9}$/.test(roh)) return res.status(400).render('beleg-oeffnen', { nr: roh.slice(0, 20), fehler: 'Bitte nur die Belegnummer eingeben (Ziffern).' });
    const job = getJobById(db, Number(roh));
    const pfad = job ? ansichtPfadFuer(db, config, req.currentPerson, job) : null;
    if (!pfad) return res.status(404).render('beleg-oeffnen', { nr: roh, fehler: NICHT_GEFUNDEN });
    res.redirect(pfad);
  });

  return router;
}
