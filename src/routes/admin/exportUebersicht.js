// Admin → Export-Übersicht (`/admin/export`, Recht `vorgaenge_einsehen`, docs/admin-bereich.md): Belege, die nach der letzten
// Freigabe noch auf n8n warten (Abholung, Archivquittung, Bexio-Quittung) mit Grund und Alter, eine Belegsuche über alle
// Status sowie je Beleg der Export-Verlauf (`/admin/export/:id`). Rein lesend; Logik in services/exportUebersicht.js.

import { Router } from 'express';
import { getJobById } from '../../db/jobsRepo.js';
import { buildAuditLog } from '../../services/auditLog.js';
import { canViewJobPdf } from '../../services/jobAuthorization.js';
import { buildSignedDownloadUrl, PDF_PREVIEW_TTL_SECONDS } from '../../services/downloadUrl.js';
import { listOffeneUebergaben, sucheBelege, exportVerlauf, STUFE_LABEL, STUFEN } from '../../services/exportUebersicht.js';
import { personHasPermission } from '../../middleware/permissions.js';

export function createExportUebersichtRouter({ db, config }) {
  const router = Router();

  // GET /admin/export – offene Übergaben (Filter `stufe`) und Belegsuche (`q`).
  router.get('/', (req, res) => {
    const stufe = STUFEN.includes(req.query.stufe) ? req.query.stufe : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    const { eintraege, zaehler } = listOffeneUebergaben(db, { stufe });
    res.render('admin/export-uebersicht', {
      eintraege,
      zaehler,
      stufe,
      stufeLabel: STUFE_LABEL,
      q,
      suche: q ? sucheBelege(db, q) : null,
      darfAltfaelle: personHasPermission(db, config, req.currentPerson, 'workflow_eingreifen'),
    });
  });

  // GET /admin/export/:id – Export-Verlauf und Freigabeverlauf eines Belegs in jedem Status.
  router.get('/:id', (req, res) => {
    const id = Number(req.params.id);
    const beleg = Number.isSafeInteger(id) && id > 0 ? exportVerlauf(db, id) : null;
    if (!beleg) return res.status(404).render('error', { message: 'Diesen Beleg gibt es nicht.' });
    const job = getJobById(db, id);
    res.render('admin/export-beleg', {
      beleg,
      auditLog: buildAuditLog(db, id),
      // Archivierte Belege: die lokale PDF ist nach der Archivquittung gelöscht, ein Link liefe ins Leere.
      archiviert: job.status === 'archiviert',
      pdfUrl: job.status !== 'archiviert' && canViewJobPdf(db, config, req.currentPerson, job) ? buildSignedDownloadUrl(config, id, PDF_PREVIEW_TTL_SECONDS) : null,
      darfAltfaelle: personHasPermission(db, config, req.currentPerson, 'workflow_eingreifen'),
    });
  });

  return router;
}
