// Schreibgeschützte Vorgangsansicht (`GET /vorgang/:id`, docs/kommentare.md): Details, PDF-Link, Verlauf und Kommentare eines Vorgangs für
// Personen, die per @Name in einem Kommentar hinzugezogen wurden (und alle anderen mit PDF-Sichtrecht). Keine Aktionen, nur die Kommentarfunktion.
// Sichtrecht: services/jobAuthorization.js (canViewJobPdf). Zugang: angemeldet.

import { Router } from 'express';
import { getJobById } from '../db/jobsRepo.js';
import { buildAuditLog } from '../services/auditLog.js';
import { canViewJobPdf, istHinzugezogen } from '../services/jobAuthorization.js';
import { buildSignedDownloadUrl, PDF_PREVIEW_TTL_SECONDS } from '../services/downloadUrl.js';
import { beschreibeVorgang } from '../services/vorgaengeUebersicht.js';
import { kommentarBereich } from './kommentare.js';
import { getPersonById } from '../db/personenRepo.js';

export function createVorgangAnsehenRouter({ db, config }) {
  const router = Router();

  // GET /vorgang/:id – lesende Ansicht des Vorgangs (403 ohne Sichtrecht, 404 bei unbekannter Nummer).
  router.get('/:id', (req, res) => {
    const job = /^\d+$/.test(req.params.id) ? getJobById(db, Number(req.params.id)) : null;
    if (!job || !canViewJobPdf(db, config, req.currentPerson, job)) {
      return res.status(403).render('error', { message: 'Kein Zugriff auf diesen Vorgang.' });
    }
    const hinzuzieher = db
      .prepare('SELECT hinzugezogen_von FROM vorgang_hinzuziehungen WHERE job_id = ? AND person_id = ?')
      .get(job.id, req.currentPerson.churchtools_person_id);
    const von = hinzuzieher ? getPersonById(db, hinzuzieher.hinzugezogen_von) : null;
    res.render('vorgang-ansehen', {
      vorgang: beschreibeVorgang(db, job, { config }),
      auditLog: buildAuditLog(db, job.id),
      pdfUrl: job.pdf_pfad || job.gruppe_pdf_pfad ? buildSignedDownloadUrl(config, job.id, PDF_PREVIEW_TTL_SECONDS) : null,
      hinzugezogenVon: istHinzugezogen(db, req.currentPerson.churchtools_person_id, job.id) && von ? `${von.vorname} ${von.nachname}` : null,
      kommentarBereich: kommentarBereich(db, config, req.currentPerson, job, `/vorgang/${job.id}`),
    });
  });

  return router;
}
