// Admin → Währungen (`/admin/waehrungen`, Recht `module_verwalten`, docs/waehrungen.md): feste Kurse (CHF je 1 Einheit) für Fremdwährungen pflegen,
// Währungen (de)aktivieren und neue anlegen. CHF ist fest (Kurs 1). Ein Kurs gilt für neue Kontierungen; bereits kontierte Belege behalten ihren Kurs.

import { Router } from 'express';
import { listWaehrungen, setzeWaehrung, istWaehrungsCode, HAUSWAEHRUNG } from '../../db/waehrungenRepo.js';

// «1,0850» oder «1.085» → Zahl; sonst null.
function leseKurs(text) {
  const t = String(text ?? '').trim().replace(',', '.');
  if (t === '') return { leer: true, wert: null };
  if (!/^\d{1,5}(\.\d{1,6})?$/.test(t)) return { leer: false, wert: null };
  const n = Number(t);
  return { leer: false, wert: n > 0 && n <= 100000 ? n : null };
}

export function createWaehrungenRouter({ db, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  const seite = (res, status, extra = {}) => res.status(status).render('admin/waehrungen', {
    waehrungen: listWaehrungen(db), fehler: null, gespeichert: false, neu: { code: '', kurs: '' }, ...extra,
  });

  // GET /admin/waehrungen – Liste der Fremdwährungen.
  router.get('/', (req, res) => seite(res, 200, { gespeichert: req.query.gespeichert === '1' }));

  // POST /admin/waehrungen – speichert Kurse und Aktiv-Schalter aller Zeilen sowie optional eine neue Währung.
  router.post('/', csrfProtection, (req, res) => {
    const personId = req.currentPerson?.churchtools_person_id;
    const fehler = [];
    const aenderungen = [];
    for (const w of listWaehrungen(db)) {
      const kurs = leseKurs(req.body[`kurs_${w.code}`]);
      const aktiv = req.body[`aktiv_${w.code}`] === '1';
      if (!kurs.leer && kurs.wert === null) { fehler.push(`${w.code}: Kein gültiger Kurs. Beispiel: 0.9350`); continue; }
      if (aktiv && kurs.leer) { fehler.push(`${w.code}: Für eine aktive Währung braucht es einen Kurs.`); continue; }
      aenderungen.push({ code: w.code, kurs: kurs.wert, aktiv, geaendert: kurs.wert !== w.kurs || aktiv !== w.aktiv });
    }
    const neuCode = String(req.body.neuCode ?? '').trim().toUpperCase();
    const neuKursText = String(req.body.neuKurs ?? '');
    if (neuCode) {
      const bekannt = listWaehrungen(db).some((w) => w.code === neuCode);
      const kurs = leseKurs(neuKursText);
      if (!istWaehrungsCode(neuCode) || neuCode === HAUSWAEHRUNG) fehler.push('Neue Währung: Bitte einen dreistelligen Code wie USD angeben (CHF ist fest).');
      else if (bekannt) fehler.push(`Neue Währung: ${neuCode} gibt es schon in der Liste.`);
      else if (kurs.wert === null) fehler.push('Neue Währung: Bitte einen gültigen Kurs angeben. Beispiel: 0.9350');
      else aenderungen.push({ code: neuCode, kurs: kurs.wert, aktiv: req.body.neuAktiv === '1', geaendert: true });
    }
    if (fehler.length) return seite(res, 400, { fehler, neu: { code: neuCode, kurs: neuKursText } });
    for (const a of aenderungen) {
      if (a.geaendert) setzeWaehrung(db, { code: a.code, kurs: a.kurs, aktiv: a.aktiv, personId });
    }
    res.redirect('/admin/waehrungen?gespeichert=1');
  });

  return router;
}
