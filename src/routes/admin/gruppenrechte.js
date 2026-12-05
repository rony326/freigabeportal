// Admin → Gruppenrechte (`/admin/gruppenrechte`, festes Recht nur für Superadmin, docs/auth-und-rechte.md): Matrix, welche Admin-Rechte die ChurchTools-Gruppen Superadmin, Manager und Buchhaltung haben. Änderungen werden im Audit festgehalten (services/rechteAudit.js).

import { Router } from 'express';
import { GRUPPEN, FESTE_RECHTE, BERECHTIGUNG_BEREICHE, BERECHTIGUNG_LABELS, GRANTABLE_BERECHTIGUNGEN } from '../../services/berechtigungKatalog.js';
import { listAlleGruppenBerechtigungen, setGruppenBerechtigungen } from '../../db/gruppenBerechtigungenRepo.js';
import { auditiereGruppenrechte } from '../../services/rechteAudit.js';

const GRUPPEN_LABEL = { superadmin: 'Superadmin', manager: 'Manager', buchhaltung: 'Buchhaltung' };

export function createGruppenrechteRouter({ db, config, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // GET /admin/gruppenrechte – die Matrix (nach Bereichen gruppiert).
  router.get('/', (req, res) => {
    res.render('admin/gruppenrechte', {
      gruppen: GRUPPEN,
      gruppenLabel: GRUPPEN_LABEL,
      bereiche: BERECHTIGUNG_BEREICHE,
      labels: BERECHTIGUNG_LABELS,
      festeRechte: FESTE_RECHTE,
      rechte: listAlleGruppenBerechtigungen(db),
      gespeichert: req.query.gespeichert === '1',
    });
  });

  // POST /admin/gruppenrechte – speichert die Rechte aller Gruppen (nur vergebbare Rechte; Superadmin behält das feste Recht).
  router.post('/', csrfProtection, (req, res, next) => {
    const vorher = listAlleGruppenBerechtigungen(db);
    // Rückfrage vor einer ungewöhnlich grossen Änderung: Eine Gruppe verliert alle ihre Rechte, oder die
    // Superadmin-Gruppe verliert überhaupt eines (dann sind die betroffenen Adminseiten für alle Admins gesperrt).
    // Auslöser war ein versehentlich ohne Haken gesendetes Formular, das allen Gruppen alles entzog.
    if (req.body.bestaetigt !== 'ja') {
      const gewuenscht = Object.fromEntries(GRUPPEN.map((gruppe) => [gruppe, [].concat(req.body[`recht_${gruppe}`] || []).map(String).filter((recht) => GRANTABLE_BERECHTIGUNGEN.includes(recht))]));
      const punkte = [];
      for (const gruppe of GRUPPEN) {
        const verlust = vorher[gruppe].filter((recht) => GRANTABLE_BERECHTIGUNGEN.includes(recht) && !gewuenscht[gruppe].includes(recht));
        if (verlust.length === 0) continue;
        if (gruppe === 'superadmin') {
          punkte.push(`${GRUPPEN_LABEL[gruppe]} verliert: ${verlust.map((recht) => BERECHTIGUNG_LABELS[recht]).join(', ')}. Diese Bereiche sind danach für alle Admins gesperrt, bis das Recht hier wieder vergeben wird.`);
        } else if (gewuenscht[gruppe].length === 0) {
          punkte.push(`${GRUPPEN_LABEL[gruppe]} verliert alle Rechte (${verlust.length}).`);
        }
      }
      if (punkte.length > 0) {
        return res.render('admin/rueckfrage', {
          titel: 'Gruppenrechte',
          frage: 'Wirklich so viele Rechte entziehen?',
          punkte,
          hinweis: 'Noch ist nichts gespeichert. Die Gruppenrechte selbst bleiben dem Superadmin immer erhalten, die Änderung lässt sich also hier rückgängig machen.',
          aktion: '/admin/gruppenrechte',
          felder: GRUPPEN.flatMap((gruppe) => gewuenscht[gruppe].map((recht) => [`recht_${gruppe}`, recht])),
          knopf: 'Ja, Rechte entziehen',
        });
      }
    }
    // Rechte und Audit in einer Transaktion: scheitert das Audit, wird auch die Änderung zurückgenommen.
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const gruppe of GRUPPEN) {
        const angefordert = [].concat(req.body[`recht_${gruppe}`] || []).map(String);
        // Feste Rechte kommen nie aus dem Formular; setGruppenBerechtigungen erzwingt sie bei superadmin.
        const gueltig = angefordert.filter((recht) => GRANTABLE_BERECHTIGUNGEN.includes(recht));
        setGruppenBerechtigungen(db, gruppe, gueltig);
        const nachher = listAlleGruppenBerechtigungen(db)[gruppe];
        auditiereGruppenrechte(db, gruppe, vorher[gruppe], nachher);
      }
      db.exec('COMMIT');
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      return next(err);
    }
    res.redirect('/admin/gruppenrechte?gespeichert=1');
  });

  return router;
}
