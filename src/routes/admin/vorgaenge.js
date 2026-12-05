// Admin → Laufende Vorgänge (`/admin/vorgaenge`, Recht `vorgaenge_einsehen`, docs/admin-bereich.md und docs/rechnungs-workflow.md): Übersicht aller laufenden Vorgänge (Pool, Kontierung, Freigabe 2, abgelehnt, Rapporte) mit Zuständigkeit, Prognose, hängend/überfällig;
// mit Recht `workflow_eingreifen` kann ein Vorgang an eine andere Person umgehängt werden (services/vorgangUmhaengen.js, harter Konfliktschutz) bzw. bei Rapporten Empfänger ersetzt/entfernt oder die Markierung aufgehoben werden.

import { Router } from 'express';
import { auffaelligkeitenKasten } from '../../services/auffaelligkeitenAnzeige.js';
import { getJobById } from '../../db/jobsRepo.js';
import { getKontoById } from '../../db/kontenRepo.js';
import { getPersonById } from '../../db/personenRepo.js';
import { getConfigValue } from '../../db/adminConfigRepo.js';
import { personHasPermission, requirePermission } from '../../middleware/permissions.js';
import { buildAuditLog } from '../../services/auditLog.js';
import { canViewJobPdf } from '../../services/jobAuthorization.js';
import { buildSignedDownloadUrl, PDF_PREVIEW_TTL_SECONDS } from '../../services/downloadUrl.js';
import { listLaufendeVorgaenge, beschreibeVorgang, STATUS_LABEL } from '../../services/vorgaengeUebersicht.js';
import { LAUFENDE_STATUS, ermittleZustaendigkeit, standToken } from '../../services/vorgangZustaendigkeit.js';
import { listUmhaengenZiele, umhaengeVorgang, istUmhaengbar, MIN_BEMERKUNG_LAENGE } from '../../services/vorgangUmhaengen.js';
import { ermittleStriktesWeiterleitungsZiel } from '../../services/kontierungZugriff.js';
import { aktuelleKenntnisnahmen, listRapportEmpfaengerKandidaten, ersetzeRapportEmpfaenger, entferneRapportEmpfaenger, hebeRapportAuf } from '../../services/rapporte.js';
import { kommentarBereich } from '../kommentare.js';
import { kommentarInfoFuer } from '../../services/kommentare.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';

// Filterbare Arten; NICHT_LAUFEND = Standardmeldung für einen nicht (mehr) laufenden Vorgang.
const ARTEN = ['rechnung', 'gutschrift', 'spesen', 'rapport'];
const NICHT_LAUFEND = 'Dieser Vorgang existiert nicht oder ist nicht (mehr) in Bearbeitung.';

export function createVorgaengeRouter({ db, config, mailer, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // true, wenn die Person das Recht `workflow_eingreifen` hat.
  function kannEingreifen(req) {
    return personHasPermission(db, config, req.currentPerson, 'workflow_eingreifen');
  }

  // Lädt einen Vorgang in einem laufenden Status oder null.
  function ladeLaufendenJob(id) {
    const job = getJobById(db, Number(id));
    return job && LAUFENDE_STATUS.includes(job.status) ? job : null;
  }

  // Hinweis bei aktiver strikter Freigeber1-Prüfung: der Admin-Eingriff hebelt sie nicht aus. Das
  // Ziel kommt aus derselben Funktion wie die Weiterleitung in der Kontierung, damit der Hinweis
  // nie eine Person nennt, die wegen eines erklärten Konflikts gar nicht in Frage kommt.
  function strikterHinweis(job) {
    if (job.status !== 'zugewiesen' || !job.konto_id) return null;
    if (getConfigValue(db, 'kontierung_strikte_freigeber1_pruefung') !== '1') return null;
    const konto = getKontoById(db, job.konto_id);
    if (!konto) return null;
    const ziel = ermittleStriktesWeiterleitungsZiel(db, job, konto, null);
    if (ziel.anAdmin) return { anAdmin: true };
    const person = getPersonById(db, ziel.personId);
    return person ? { name: `${person.vorname} ${person.nachname}` } : null;
  }

  // Daten für den Abschnitt "Rapport" (Empfänger, offene Zeilen, Ersatz-Kandidaten).
  function rapportDaten(job) {
    if (job.status !== 'kenntnisnahme') return null;
    const person = (id) => getPersonById(db, id);
    const nameVon = (id) => { const p = id ? person(id) : null; return p ? `${p.vorname} ${p.nachname}` : (id || '—'); };
    const zeilen = aktuelleKenntnisnahmen(db, job);
    // Wer offen ist oder schon bestätigt hat, ist bereits Empfänger und kommt nicht als Ersatz in Frage.
    const offeneIds = new Set(zeilen.filter((k) => !k.entfernt_am).map((k) => k.person_id));
    const empfaenger = zeilen.map((k) => ({
      id: k.id,
      name: nameVon(k.person_id),
      status: k.bestaetigt_am ? 'bestaetigt' : k.entfernt_am ? (k.ersetzt_durch_id ? 'ersetzt' : 'entfernt') : 'offen',
      bestaetigtAm: k.bestaetigt_am,
      entferntAm: k.entfernt_am,
      entferntVon: k.entfernt_von ? nameVon(k.entfernt_von) : null,
      begruendung: k.begruendung,
      personId: k.person_id,
    }));
    const kandidaten = listRapportEmpfaengerKandidaten(db)
      .filter((p) => !offeneIds.has(p.churchtools_person_id) && p.churchtools_person_id !== job.rapport_markiert_von)
      .map((p) => ({ id: p.churchtools_person_id, name: `${p.vorname} ${p.nachname}` }));
    return { empfaenger, kandidaten, markiertVon: nameVon(job.rapport_markiert_von), markiertAm: job.rapport_markiert_am, bemerkung: job.rapport_bemerkung };
  }

  // Rendert die Detailseite (Zuständigkeit, mögliche Ziele fürs Umhängen, Verlauf, Kommentare, Rapport-Daten).
  function renderDetail(req, res, status, job, { errors = [], werte = {}, umgehaengt = false, standOverride = null, rapportHinweis = null } = {}) {
    const darfEingreifen = kannEingreifen(req) && istUmhaengbar(job);
    res.status(status).render('admin/vorgang-detail', {
      vorgang: beschreibeVorgang(db, job, { config }),
      auditLog: buildAuditLog(db, job.id),
      auffaelligkeitenBestaetigt: auffaelligkeitenKasten(db, job.id),
      pdfUrl: canViewJobPdf(db, config, req.currentPerson, job) ? buildSignedDownloadUrl(config, job.id, PDF_PREVIEW_TTL_SECONDS) : null,
      darfEingreifen,
      ziele: darfEingreifen ? listUmhaengenZiele(db, job) : [],
      // Bei einer 422-Neuanzeige bleibt der abgeschickte Stand stehen: ein frisch berechneter
      // würde eine zwischenzeitliche Änderung beim nächsten Absenden verschlucken (409 entfiele).
      stand: standOverride ?? standToken(job, ermittleZustaendigkeit(db, job)),
      strikterHinweis: darfEingreifen ? strikterHinweis(job) : null,
      minBemerkung: MIN_BEMERKUNG_LAENGE,
      errors,
      werte: { zielId: '', bemerkung: '', ...werte },
      umgehaengt,
      rapport: rapportDaten(job),
      darfRapportEingreifen: job.status === 'kenntnisnahme' && kannEingreifen(req),
      rapportHinweis,
      kommentarBereich: kommentarBereich(db, config, req.currentPerson, job, `/admin/vorgaenge/${job.id}`),
    });
  }

  // GET /admin/vorgaenge – Liste mit Filtern (Status, Art, Person, nur Probleme).
  router.get('/', (req, res) => {
    const filter = {
      status: LAUFENDE_STATUS.includes(req.query.status) ? req.query.status : '',
      art: ARTEN.includes(req.query.art) ? req.query.art : (req.query.typ === 'rapport' ? 'rapport' : ''),
      personId: typeof req.query.person === 'string' ? req.query.person : '',
      nurProbleme: req.query.probleme === '1',
    };
    const alle = listLaufendeVorgaenge(db, {}, config);
    const personen = [...new Map(alle.filter((v) => v.zustaendig.personId).map((v) => [v.zustaendig.personId, v.zustaendig.name])).entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'de'));
    const vorgaenge = listLaufendeVorgaenge(db, filter, config);
    res.render('admin/vorgaenge-liste', {
      vorgaenge,
      kommentarInfo: kommentarInfoFuer(db, config, req.currentPerson, vorgaenge.map((v) => v.id)),
      filter,
      personen,
      statusLabel: STATUS_LABEL,
      darfEingreifen: kannEingreifen(req),
    });
  });

  // GET /admin/vorgaenge/:id – Detailseite.
  router.get('/:id', (req, res) => {
    const job = ladeLaufendenJob(req.params.id);
    if (!job) return res.status(404).render('error', { message: NICHT_LAUFEND });
    renderDetail(req, res, 200, job, { umgehaengt: req.query.umgehaengt === '1', rapportHinweis: { ersetzt: 'Empfänger ersetzt. Die neue Person wurde per Mail informiert.', entfernt: 'Empfänger entfernt.' }[req.query.rapport] || null });
  });

  // POST /admin/vorgaenge/:id/umhaengen (Recht `workflow_eingreifen`) – hängt den Vorgang an die gewählte Person um; prüft Stand (409 bei Veränderung) und Ziel, Begründung Pflicht.
  router.post('/:id/umhaengen', requirePermission(db, config, 'workflow_eingreifen'), csrfProtection, asyncHandler(async (req, res, next) => {
    try {
      const job = ladeLaufendenJob(req.params.id);
      if (!job || !istUmhaengbar(job)) return res.status(404).render('error', { message: NICHT_LAUFEND });
      const zielId = typeof req.body.zielId === 'string' ? req.body.zielId : '';
      const bemerkung = typeof req.body.bemerkung === 'string' ? req.body.bemerkung.trim() : '';
      const werte = { zielId, bemerkung };
      const errors = [];
      if (bemerkung.length < MIN_BEMERKUNG_LAENGE) errors.push(`Bitte eine Bemerkung mit mindestens ${MIN_BEMERKUNG_LAENGE} Zeichen angeben.`);
      if (req.body.bestaetigung !== 'ja') errors.push('Bitte das Umhängen bestätigen.');
      if (!zielId) errors.push('Bitte eine Zielperson auswählen.');
      const standErwartet = typeof req.body.stand === 'string' ? req.body.stand : '';
      if (errors.length) return renderDetail(req, res, 422, job, { errors, werte, standOverride: standErwartet });

      const ergebnis = await umhaengeVorgang(db, config, mailer, {
        jobId: job.id,
        zielId,
        bemerkung,
        standErwartet,
        admin: req.currentPerson,
        ip: req.ip,
      });
      if (ergebnis.ok) return res.redirect(`/admin/vorgaenge/${job.id}?umgehaengt=1`);

      const aktuell = ladeLaufendenJob(job.id);
      if (ergebnis.fehler === 'phase' || !aktuell) return res.status(404).render('error', { message: NICHT_LAUFEND });
      if (ergebnis.fehler === 'ziel') return renderDetail(req, res, 422, aktuell, { errors: ['Diese Person kann den Vorgang nicht übernehmen. Bitte eine Person aus der Liste wählen.'], werte, standOverride: standErwartet });
      return renderDetail(req, res, 409, aktuell, { errors: ['Der Vorgang hat sich inzwischen geändert. Bitte den aktuellen Stand prüfen und erneut umhängen.'], werte: { bemerkung } });
    } catch (err) {
      next(err);
    }
  }));

  // Rapport-Eingriffe: Fehler (400/409) zeigen die Detailseite mit Meldung neu an.
  // Antwort auf einen Rapport-Eingriff (Fehler zeigen die Detailseite mit Meldung).
  function rapportAntwort(req, res, job, ergebnis, hinweis) {
    if (ergebnis.ok) return res.redirect(`/admin/vorgaenge/${job.id}?rapport=${hinweis}`);
    const aktuell = getJobById(db, job.id);
    if (!aktuell || !LAUFENDE_STATUS.includes(aktuell.status)) return res.status(404).render('error', { message: NICHT_LAUFEND });
    return renderDetail(req, res, ergebnis.status, aktuell, { errors: [ergebnis.fehler] });
  }

  // Lädt den Rapport-Vorgang oder rendert 404.
  function ladeRapportJob(req, res) {
    const job = ladeLaufendenJob(req.params.id);
    if (!job || job.status !== 'kenntnisnahme') {
      res.status(404).render('error', { message: NICHT_LAUFEND });
      return null;
    }
    return job;
  }

  const text = (v) => (typeof v === 'string' ? v : '');

  // POST /admin/vorgaenge/:id/rapport/aufheben – hebt die Rapport-Markierung auf.
  router.post('/:id/rapport/aufheben', requirePermission(db, config, 'workflow_eingreifen'), csrfProtection, asyncHandler(async (req, res) => {
    const job = ladeRapportJob(req, res);
    if (!job) return;
    const ergebnis = await hebeRapportAuf(db, config, { jobId: job.id, person: req.currentPerson, ip: req.ip });
    if (ergebnis.ok) return res.redirect(`/admin/vorgaenge/${job.id}`);
    return rapportAntwort(req, res, job, ergebnis);
  }));

  // POST /admin/vorgaenge/:id/rapport/:kid/ersetzen – ersetzt eine offene Empfänger:in durch eine andere Person.
  router.post('/:id/rapport/:kid/ersetzen', requirePermission(db, config, 'workflow_eingreifen'), csrfProtection, asyncHandler(async (req, res) => {
    const job = ladeRapportJob(req, res);
    if (!job) return;
    const ergebnis = await ersetzeRapportEmpfaenger(db, config, {
      jobId: job.id, kenntnisnahmeId: Number(req.params.kid), neuePersonId: text(req.body.neuePersonId),
      begruendung: text(req.body.begruendung), admin: req.currentPerson, ip: req.ip, mailer,
    });
    return rapportAntwort(req, res, job, ergebnis, 'ersetzt');
  }));

  // POST /admin/vorgaenge/:id/rapport/:kid/entfernen – entfernt eine offene Empfänger:in ohne Ersatz.
  router.post('/:id/rapport/:kid/entfernen', requirePermission(db, config, 'workflow_eingreifen'), csrfProtection, asyncHandler(async (req, res) => {
    const job = ladeRapportJob(req, res);
    if (!job) return;
    const ergebnis = await entferneRapportEmpfaenger(db, config, {
      jobId: job.id, kenntnisnahmeId: Number(req.params.kid), begruendung: text(req.body.begruendung), admin: req.currentPerson, ip: req.ip,
    });
    return rapportAntwort(req, res, job, ergebnis, 'entfernt');
  }));

  return router;
}
