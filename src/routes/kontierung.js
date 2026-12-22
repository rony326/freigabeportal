// Kontierung (`/kontierung/…`, docs/rechnungs-workflow.md): die zugewiesene Person (Freigeber 1 des Kontos, Stellvertretung oder bei Admin-Eskalation ein Superadmin) bearbeitet einen Vorgang: Konto, Lieferant, Betrag, Zahlungsziel, Rechnungsnummer, Typ
// (Rechnung/Gutschrift), optional einen Beleg anhängen — und gibt Freigabe 1 oder lehnt ab, meldet einen Interessenskonflikt, legt zurück in den Pool bzw. an die Gruppe, markiert als Kreditkartenabrechnung oder gibt als Rapport zur Kenntnis weiter. Dazu das Aufsplitten
// auf mehrere Konten (`/:id/aufsplitten`). Datei- und TSA-Arbeit läuft immer VOR der Datenbank-Transaktion. Die Prüfung "was ist auffällig?" liefert services/betrugspruefung.js (Prüf-Popup), das Aufsplitten services/aufsplitten.js.
// Zugriffsprüfung: services/kontierungZugriff.js (`ladeKontierbarenJob`). Mount: app.js unter /kontierung (zusammen mit routes/kkAbgleich.js).

import { Router } from 'express';
import { auffaelligkeitenKasten } from '../services/auffaelligkeitenAnzeige.js';
import { personHasRole } from '../middleware/roles.js';
import { personHasPermission } from '../middleware/permissions.js';
import { meldeZugriffVerweigert } from '../services/zugriffsAudit.js';
import multer from 'multer';
import { mitAuditKontext } from '../services/auditContext.js';
import { detectBelegMimetype, pruefeBelegBild, BelegBildFehler } from '../services/belegAnhaengen.js';
import { PdfWorkerFehler, antworteSpaeterErneut, PDF_VORUEBERGEHEND_MELDUNG } from '../services/pdfArbeit.js';
import { ausschlussGrundFuerEskalationsziel, grundMitAusschluss, adminEskalationsText } from '../services/eskalationsZiel.js';
import {
  getJobById,
  setKontierung,
  updateKontierungMetadaten,
  ablehnenJob,
  eskalierenFreigabe1,
  eskalierenFreigabe1AnAdmin,
  abschliessenFreigabe1,
  weiterleitenAnEchtenFreigeber1,
  releaseJob,
  getEffectiveFreigeber2Id,
  markJobAufgesplittet,
  setJobBetrag,
  setJobWaehrung,
  setJobKreditor,
  setJobRechnungsangaben,
  setJobTyp,
  addBelegSeiten,
  findJobsByKreditorUndRechnungsnummer,
  findMoeglicheDoppelrechnungen,
  DOPPELRECHNUNG_FENSTER_TAGE,
  sendJobBackToGroup,
  hebeKkMarkierungAuf,
} from '../db/jobsRepo.js';
import { getKontoById, listKonten, kontoErlaubtFuerTyp } from '../db/kontenRepo.js';
import { listKreditorenWaehlbar, getKreditorById, istKreditorVollstaendig, ZAHLUNGSARTEN, ZAHLUNGSART_LABEL } from '../db/kreditorenRepo.js';
import { findKreditorIbanByIban } from '../db/kreditorIbanRepo.js';
import { listWaehlbareWaehrungen, waehlbarerKurs } from '../db/waehrungenRepo.js';
import { brauchtManuelleIbanPruefung, ibanEndungPasst, ermittleBefunde, befundeHash } from '../services/betrugspruefung.js';
import { speichereBestaetigung } from '../db/auffaelligkeitenRepo.js';
import { sendeAuffaelligkeitenWarnung, bestaetigungsKommentar } from '../services/auffaelligkeitenWarnung.js';
import { normalizeIban } from '../services/ibanUtils.js';
import { kiFelder, fehlendeBestaetigungen, bestaetigungsMeldung, hakenAusBody, trenneKiHinweise } from '../services/kiBestaetigung.js';
import { pruefeNeuenKreditor, legeKreditorAn } from '../services/kreditorAnlegen.js';
import { kreditorIdAusEingabe, kreditorNameVariablen, KreditorFeldKonflikt } from '../services/kreditorFelder.js';
import { getKreditkarteById, listKreditkarten } from '../db/kreditkartenRepo.js';
import { createFreigabe } from '../db/freigabenRepo.js';
import { istRapportModulAktiv, listRapportEmpfaengerKandidaten, markiereRapport, hebeRapportAuf } from '../services/rapporte.js';
import { buildSignedDownloadUrl, PDF_PREVIEW_TTL_SECONDS } from '../services/downloadUrl.js';
import { getPersonById } from '../db/personenRepo.js';
import { sendNotification, sendeNotificationsImHintergrund, sendNotificationMitVertretung, resolveEmpfaenger, freigabe2AnAdminGrund } from '../services/notify.js';
import { istAktiveVertretungFuer } from '../services/vertretung.js';
import { buildAuditLog } from '../services/auditLog.js';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { ladeKontierbarenJob, ermittleStriktesWeiterleitungsZiel, kontoDeaktiviertText, ladeKontenFuerJob as ladeKontenFuerJobService } from '../services/kontierungZugriff.js';
import { markiereAlsKkAbrechnung } from '../services/kkMarkierung.js';
import { kkHinweisFuerJob } from '../services/kkStempel.js';
import { kommentarBereich } from './kommentare.js';
import {
  POSITION_PATTERN,
  bereiteBelegAnhangVor,
  belegAnhangNochAktuell,
  uebernimmBelegAnhang,
  verwirfBelegAnhang,
  BelegAnhangFehler,
  pruefeIbanAbgleich,
  bereiteTeilDateienVor,
  erzeugeTeilJobs,
  benachrichtigeNachAufsplitten,
  siehtPool,
  verteileVersandkosten,
  positionMitVersand,
  alleKindIds,
} from '../services/aufsplitten.js';
import { asyncCallback, asyncHandler } from '../middleware/asyncHandler.js';
import { meldeIbanAenderung } from '../services/ibanAenderung.js';
import { begrenzeUploadGroesse, zustaendigkeitVorUpload } from '../middleware/uploadLimit.js';
import { neueFehler, feldFehlerAttr } from '../utils/feldFehler.js';
import { leseText, MAX_LAENGE, eingabeGrenzen, betragAusserhalb, BETRAG_NULL_FEHLER, BETRAG_ZU_HOCH_FEHLER } from '../utils/eingabe.js';
import { zahlungszielFehler } from '../utils/datum.js';

const BETRAG_PATTERN = /^\d+([.,]\d{1,2})?$/;
const IBAN_ENDUNG_PATTERN = /^[A-Z0-9]{4}$/;
const IBAN_ENDUNG_FEHLER = 'Bitte gib die letzten 4 Zeichen der IBAN auf der Rechnung ein.';
const PRUEF_BEMERKUNG_MAX = 500;
const MAX_BELEG_SIZE = 20 * 1024 * 1024;
// Das Aufsplitten sendet über uploadBeleg.any() je Teil-Zeile eine optionale Belegdatei (teilBeleg_<i>), und .any() hat keine Feldnamen-Positivliste — ohne eine Obergrenze für Dateien könnte eine Anfrage mit vielen gefälschten Teilen je fileSize in den Speicher zwingen. Kein echtes Formular hat annähernd so viele Teile.
const MAX_BELEG_FILES = 25;
// Obergrenze beim Aufsplitten: Jeder Teil wird ein eigener Beleg mit eigener PDF-Kopie und eigener Mail.
// Ohne Grenze liess sich mit einer einzigen Anfrage der Speicher füllen (300 Teile × 20 MB = 6 GB).
const MAX_SPLIT_TEILE = 25;
const TEILBETRAG_NULL_FEHLER = 'Jeder Teilbetrag muss grösser als 0 sein. Bitte Zeilen ohne Betrag entfernen.';

const uploadBeleg = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BELEG_SIZE, files: MAX_BELEG_FILES },
});

// Anzeigedaten zum QR-Befund (QR-IBAN/-Betrag/-Empfänger) und zum Abgleich mit den hinterlegten IBANs des gewählten Lieferanten.
function buildQrInfo(db, job) {
  if (!job.qr_erkannt_am) return null;
  const ibanMapping = job.qr_iban ? findKreditorIbanByIban(db, job.qr_iban) : null;
  const vorschlagKreditor = ibanMapping ? getKreditorById(db, ibanMapping.kreditor_id) : null;
  const kreditorFuerAbgleich = job.kreditor_id ? getKreditorById(db, job.kreditor_id) : vorschlagKreditor;
  const abgleich = job.qr_iban && kreditorFuerAbgleich ? pruefeIbanAbgleich(db, kreditorFuerAbgleich.id, job.qr_iban) : null;
  const konfliktMitZugewiesenemKreditor = Boolean(vorschlagKreditor) && Boolean(job.kreditor_id) && vorschlagKreditor.id !== job.kreditor_id;
  return {
    iban: job.qr_iban,
    referenz: job.qr_referenz,
    betrag: job.qr_betrag,
    waehrung: job.qr_waehrung,
    creditorName: job.qr_creditor_name,
    vorschlagKreditor,
    // Nur sinnvoll (und nur aufgelöst), wenn es wirklich einen Konflikt zu nennen gibt — kreditorFuerAbgleich IST in diesem Fall schon der aktuell zugewiesene Kreditor, da job.kreditor_id immer wahr ist, wenn konfliktMitZugewiesenemKreditor wahr ist.
    zugewiesenerKreditor: konfliktMitZugewiesenemKreditor ? kreditorFuerAbgleich : null,
    kreditorFuerAbgleich,
    konfliktMitZugewiesenemKreditor,
    abgleich,
  };
}

export function createKontierungRouter({ db, config, mailer, csrfProtection = (req, res, next) => next() }) {
  const router = Router();
  router.use(eingabeGrenzen);

  const LIEFERANT_NUR_ADMIN_HINWEIS = 'Neue Lieferanten legt die Administration an.';
  const darfLieferantenAnlegen = (person) => personHasPermission(db, config, person, 'kreditoren_verwalten');

  // Enthält auch die wählbaren Währungen (docs/waehrungen.md), weil jede Kontierungsansicht diese Locals bekommt.
  const lieferantAnsicht = (req) => ({ darfLieferantAnlegen: darfLieferantenAnlegen(req.currentPerson), ZAHLUNGSARTEN, ZAHLUNGSART_LABEL, waehrungen: listWaehlbareWaehrungen(db) });

  const loadAuthorizedJob = (req, res, optionen) => ladeKontierbarenJob(db, config, req, res, optionen);
  const ladeKontenFuerJob = (req, job) => ladeKontenFuerJobService(db, req, job);

  function sperreKkAbrechnung(job, res) {
    if (!job.kreditkarte_id) return false;
    res.status(409).render('error', { message: 'Diese Abrechnung ist einer Kreditkarte zugeordnet und wird über den Abgleich bearbeitet.' });
    return true;
  }

  // Ein Teilbeleg einer Splitgruppe wird nicht noch einmal aufgesplittet: Die Elterngruppe wartet sonst für immer auf einen
  // abgeschlossenen Teil (der Teil bliebe 'aufgesplittet'), n8n bekäme die Gruppe nie, und der Betrag des Teils würde mit dem
  // Rechnungstotal überschrieben (Live-Befund 2026-12-04). Wer anders aufteilen will, lehnt den Teil ab oder lässt ihn löschen.
  function sperreTeilbeleg(job, res) {
    if (!job.aufgesplittet_von) return false;
    res.status(409).render('error', { message: `Dieser Beleg ist bereits Teil einer aufgesplitteten Rechnung (#${job.aufgesplittet_von}) und kann nicht noch einmal aufgesplittet werden. Für eine andere Aufteilung den Teil ablehnen.` });
    return true;
  }

  // Nur bei aktivem Modul bietet das Formular «Nur zur Kenntnis (Rapport)» an.
  // Die Person, die weitergibt, steht nicht in der Auswahl (niemand bestätigt den eigenen Rapport).
  function rapportAnsicht(req) {
    const aktiv = istRapportModulAktiv(db);
    const selbst = req.currentPerson?.churchtools_person_id;
    return { rapportModulAktiv: aktiv, rapportEmpfaengerKandidaten: aktiv ? listRapportEmpfaengerKandidaten(db).filter((p) => p.churchtools_person_id !== selbst) : [] };
  }

  // Eine aufgesplittete Rechnung hat genau einen Typ für alle Teile — eine Mischung aus Rechnung
  // und Gutschrift innerhalb eines Belegs gibt es nicht. Unbekannte Werte gelten als Rechnung,
  // wie in der normalen Kontierung.
  const normalisiereTyp = (typ) => (typ === 'gutschrift' ? 'gutschrift' : 'rechnung');

  // Währung der Kontierung (docs/waehrungen.md): Auswahl aus aktiven Währungen mit Kurs; Vorbelegung = gespeicherte Währung, sonst QR-Währung (wenn wählbar), sonst CHF.
  function vorbelegteWaehrung(job) {
    const wahl = listWaehlbareWaehrungen(db).map((w) => w.code);
    if (job.waehrung && wahl.includes(job.waehrung)) return job.waehrung;
    return job.qr_waehrung && wahl.includes(job.qr_waehrung) ? job.qr_waehrung : 'CHF';
  }

  // Gesendete Währung prüfen: fehlt das Feld (ältere Formulare), gilt die Vorbelegung; sonst muss sie wählbar sein.
  // @returns {{waehrung:string, kurs:number}|{fehler:string}}
  function leseWaehrung(roh, job) {
    const code = typeof roh === 'string' && roh.trim() ? roh.trim().toUpperCase() : vorbelegteWaehrung(job);
    const kurs = waehlbarerKurs(db, code);
    return kurs === null ? { fehler: `Die Währung «${code.slice(0, 3)}» ist nicht wählbar. Die Administration pflegt die Währungen.` } : { waehrung: code, kurs };
  }

  // View-Local `split`: der Aufsplitten-Assistent in der rechten Spalte der Kontierungsseite (views/_aufsplitten_assistent.ejs).
  // Ohne `abweichend` der Ausgangszustand (geschlossen, vorbelegt aus dem Vorgang); `abweichend` trägt die Eingaben eines
  // abgesendeten Formulars. Muss bei jedem Rendern von views/kontierung.ejs gesetzt sein.
  function splitAnsicht(job, qrInfo, abweichend = {}) {
    const typ = abweichend.typ ?? normalisiereTyp(job.typ);
    const kreditorId = abweichend.kreditorId
      ?? String(job.kreditor_id || (qrInfo && qrInfo.vorschlagKreditor ? qrInfo.vorschlagKreditor.id : ''));
    const gewaehlterKreditor = listKreditorenWaehlbar(db).find((k) => String(k.id) === kreditorId) || null;
    return {
      offen: Boolean(abweichend.offen),
      schritt: abweichend.schritt || 1,
      gesamtbetrag: abweichend.gesamtbetrag ?? (job.betrag || job.qr_betrag || job.betrag_vorschlag || ''),
      waehrung: abweichend.waehrung ?? vorbelegteWaehrung(job),
      versandkosten: abweichend.versandkosten || '',
      teile: abweichend.teile ?? [
        { kontoId: '', betrag: '', interessenskonflikt: false },
        { kontoId: '', betrag: '', interessenskonflikt: false },
      ],
      begruendung: abweichend.begruendung || '',
      typ,
      errors: abweichend.errors || [],
      kiHinweise: abweichend.kiHinweise || [],
      // Rechnungsnummer und Zahlungsziel gehen an alle Teile und stehen deshalb immer im Assistenten (Pflicht wie in der
      // Kontierung); KI-Werte aus dem n8n-Upload (services/kiBestaetigung.js) sind dort zusätzlich zu bestätigen.
      rechnungsangaben: abweichend.rechnungsangaben || { rechnungsnummer: job.rechnungsnummer || '', zahlungsziel: job.zahlungsziel || '', bestaetigt: {} },
      values: { kreditorId, ibanEndung: abweichend.ibanEndung || '', pruefBemerkung: abweichend.pruefBemerkung || '' },
      lieferantFehler: Boolean(abweichend.lieferantFehler),
      // Ohne QR-Code steht der IBAN-Kasten immer im Formular; sichtbar und Pflicht nur, wenn der
      // gewählte Lieferant eine IBAN braucht und Typ Rechnung gewählt ist (kontierung-iban.js).
      ibanKasten: !job.qr_iban,
      ibanKastenSichtbar: !job.qr_iban && Boolean(gewaehlterKreditor) && brauchtManuelleIbanPruefung(job, gewaehlterKreditor, typ),
      auffaelligkeiten: abweichend.auffaelligkeiten || null,
    };
  }

  // Alle Locals der Kontierungsseite im Ausgangszustand (GET /:id); das Aufsplitten rendert darauf seinen offenen Assistenten.
  function kontierungLocals(req, job) {
    const qrInfo = buildQrInfo(db, job);
    return {
      job,
      kiFelder: kiFelder(job),
      konten: ladeKontenFuerJob(req, job),
      alleKonten: listKonten(db),
      kreditoren: listKreditorenWaehlbar(db),
      ...lieferantAnsicht(req),
      kkKarten: getConfigValue(db, 'modul_kreditkarten_aktiv') === '1' ? listKreditkarten(db) : [],
      ...rapportAnsicht(req),
      previewUrl: buildSignedDownloadUrl(config, job.id, PDF_PREVIEW_TTL_SECONDS),
      kkHinweis: kkHinweisFuerJob(db, job),
      auffaelligkeitenBestaetigt: auffaelligkeitenKasten(db, job.id),
      values: {
        kontoId: job.konto_id ? String(job.konto_id) : '',
        typ: job.typ || 'rechnung',
        interessenskonflikt: '',
        begruendung: '',
        absender: job.absender || '',
        // Vorrang: kontierter Betrag → QR-Code → Betrag aus dem n8n-Upload (betrag_vorschlag); gleiche Reihenfolge wie die Listen
        // (services/vorabAngaben.js).
        betrag: job.betrag || (qrInfo && qrInfo.betrag) || job.betrag_vorschlag || '',
        waehrung: vorbelegteWaehrung(job),
        // Zahlungsziel/Rechnungsnummer: bei einem neuen Vorgang ggf. schon von n8n vorbefüllt (services/eingangVorbefuellung.js),
        // sonst aus einer früheren Kontierung. KI-Werte (services/kiBestaetigung.js) brauchen beim Speichern einen Haken oder eine Änderung.
        zahlungsziel: job.zahlungsziel || '',
        rechnungsnummer: job.rechnungsnummer || '',
        kreditorId: job.kreditor_id ? String(job.kreditor_id) : (qrInfo && qrInfo.vorschlagKreditor ? String(qrInfo.vorschlagKreditor.id) : ''),
      },
      qrInfo,
      errors: [],
      feldFehler: {},
      feldFehlerAttr,
      auditLog: buildAuditLog(db, job.id),
      kommentarBereich: kommentarBereich(db, config, req.currentPerson, job, `/kontierung/${job.id}`),
      split: splitAnsicht(job, qrInfo),
    };
  }

  // GET /kontierung/:id – das Kontierungsformular (Vorschau, vorbelegte Werte aus QR/Eingang, Verlauf, Kommentare); `?aufsplitten=1` zeigt statt des Formulars den Aufsplitten-Assistenten; Kreditkartenabrechnungen leiten in den Abgleich um.
  router.get('/:id', (req, res) => {
    const job = loadAuthorizedJob(req, res);
    if (!job) return;
    if (job.kreditkarte_id) return res.redirect(`/kontierung/${job.id}/kk-abgleich`);
    const locals = kontierungLocals(req, job);
    locals.split.offen = req.query.aufsplitten === '1' && !job.aufgesplittet_von;
    res.render('kontierung', locals);
  });

  // POST /kontierung/lieferanten – legt einen neuen Lieferanten an (per fetch() aus der Kontierung; Recht `kreditoren_verwalten`, IBAN-Pflicht je Zahlungsart).
  // Muss vor den allgemeinen /:id-Routen unten registriert werden — sonst träfe POST /kontierung/lieferanten zuerst /:id (mit id="lieferanten", einem NaN-Number()) und endete mit 404/403, bevor es diesen Handler erreicht. Neue Lieferanten (mit Pflicht-IBAN) legt nur an,
  // wer Lieferanten verwalten darf; dieselbe Prüfung wie in POST /admin/kreditoren.
  router.post('/lieferanten', csrfProtection, asyncHandler(async (req, res) => {
    const person = req.currentPerson;
    if (!darfLieferantenAnlegen(person)) {
      meldeZugriffVerweigert(req, { grund: 'fehlendes_recht', status: 403, recht: 'kreditoren_verwalten' });
      return res.status(403).json({ error: LIEFERANT_NUR_ADMIN_HINWEIS });
    }
    // Prüfung 2026-11-15 (S8): alle Felder als einzelner Text lesen (Array → 400 statt 500), Name höchstens 200 Zeichen.
    const felder = [
      leseText(req.body.name, { max: MAX_LAENGE.einzeilig, feld: 'Name' }),
      leseText(req.body.kontoId, { max: MAX_LAENGE.kennung, feld: 'Konto' }),
      leseText(req.body.iban, { max: MAX_LAENGE.kennung, feld: 'IBAN' }),
      leseText(req.body.zahlungsart, { max: MAX_LAENGE.kennung, feld: 'Zahlungsart' }),
    ];
    const eingabeFehler = felder.map((f) => f.fehler).filter(Boolean);
    if (eingabeFehler.length > 0) return res.status(400).json({ error: eingabeFehler.join(' ') });
    const [{ wert: name }, { wert: kontoId }, { wert: iban }, { wert: zahlungsart }] = felder;
    const { errors, normalizedIban } = pruefeNeuenKreditor(db, { name, zahlungsart, iban, kontoId });
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join(' ') });
    }
    const id = legeKreditorAn(db, { name, kontoId, zahlungsart, normalizedIban });
    // Prüfung 2026-11-15 (S4): Eine neue Lieferanten-IBAN wird wie in POST /admin/kreditoren an Buchhaltung und Admin gemeldet.
    if (normalizedIban) {
      await meldeIbanAenderung(db, config, mailer, { kreditor: { id, name: name.trim() }, iban: normalizedIban, art: 'hinzugefuegt', person, neuerLieferant: true });
    }
    res.status(201).json({ id, name: name.trim() });
  }));

  // POST /kontierung/:id – Hauptaktion: `aktion` = kontieren | ablehnen | rapport (Zweige siehe unten). Reihenfolge: Upload (multer) → CSRF → Validierung → Prüf-Popup → Datei-Arbeit → Transaktion → Mails.
  // Die Zuständigkeit hängt nur von :id und der Sitzung ab und wird deshalb schon vor dem Upload geprüft (zustaendigkeitVorUpload); der Handler lädt den Vorgang nach dem Upload erneut.
  router.post('/:id', zustaendigkeitVorUpload((req, res) => loadAuthorizedJob(req, res)), (req, res, next) => {
    mitAuditKontext(begrenzeUploadGroesse(uploadBeleg.single('beleg')))(req, res, asyncCallback(next, async (uploadErr) => {
    // csrfProtection läuft, nachdem multer den multipart-Body (inklusive des Felds _csrf) geparst hat — jede frühere Ausführung hätte req.body noch leer und lehnte jede legitime Einreichung ab.
    csrfProtection(req, res, asyncCallback(next, async (csrfErr) => {
    if (csrfErr) return next(csrfErr);
    try {
      const job = loadAuthorizedJob(req, res);
      if (!job) return;
      if (sperreKkAbrechnung(job, res)) return;
      // Vor jeder Kontierungsvalidierung: ein Rapport hat weder Konto noch Betrag, die Felder des
      // Formulars werden hier bewusst nicht gelesen.
      if (req.body.aktion === 'rapport') {
        const empfaengerIds = [].concat(req.body.empfaengerIds ?? []).map(String);
        // Prüfung 2026-11-15 (S8): Bemerkung muss ein einzelner Text sein (kein Array) und höchstens 2000 Zeichen lang.
        const bemerkungGelesen = leseText(req.body.bemerkung, { max: MAX_LAENGE.text, feld: 'Bemerkung' });
        const bemerkung = bemerkungGelesen.wert;
        const ergebnis = bemerkungGelesen.fehler
          ? { ok: false, status: 400, fehler: bemerkungGelesen.fehler }
          : await markiereRapport(db, config, mailer, { job, person: req.currentPerson, empfaengerIds, bemerkung, ip: req.ip });
        if (ergebnis.ok) return res.redirect('/pool');
        if (ergebnis.status !== 400) return res.status(ergebnis.status).render('error', { message: ergebnis.fehler });
        const qrInfo = buildQrInfo(db, job);
        return res.status(400).render('kontierung', {
          job,
          konten: ladeKontenFuerJob(req, job),
          alleKonten: listKonten(db),
          kreditoren: listKreditorenWaehlbar(db),
          ...lieferantAnsicht(req),
          previewUrl: buildSignedDownloadUrl(config, job.id, PDF_PREVIEW_TTL_SECONDS),
          kkHinweis: kkHinweisFuerJob(db, job),
          kkKarten: getConfigValue(db, 'modul_kreditkarten_aktiv') === '1' ? listKreditkarten(db) : [],
          ...rapportAnsicht(req),
          values: { kontoId: '', typ: 'rapport', interessenskonflikt: '', begruendung: '', absender: job.absender || '', betrag: '', zahlungsziel: '', rechnungsnummer: '', kreditorId: '', rapportEmpfaengerIds: empfaengerIds, rapportBemerkung: bemerkung },
          qrInfo,
          errors: [ergebnis.fehler],
          auditLog: buildAuditLog(db, job.id),
          auffaelligkeitenBestaetigt: auffaelligkeitenKasten(db, job.id),
          split: splitAnsicht(job, qrInfo),
        });
      }
      const konten = ladeKontenFuerJob(req, job);
      const kreditoren = listKreditorenWaehlbar(db);
      const qrInfo = buildQrInfo(db, job);
      let kreditorId;
      try {
        // Uebergangsweise auch das alte Feld debitorId aus vor dem Deployment geladenen Formularen.
        kreditorId = kreditorIdAusEingabe(req.body) ?? undefined;
      } catch (err) {
        if (err instanceof KreditorFeldKonflikt) return res.status(400).render('error', { message: err.message });
        throw err;
      }
      // Prüfung 2026-11-15 (S8, B3): Textfelder als einzelner, getrimmter Text lesen (Array/Objekt und zu lange Eingaben
      // ergeben einen Feldfehler statt Fehler 500; eine Begründung nur aus Leerzeichen gilt als leer, B3). Längen: utils/eingabe.js.
      const eingabeFehler = neueFehler();
      const text = (wert, feld, max, id) => {
        const gelesen = leseText(wert, { max, feld });
        if (gelesen.fehler) eingabeFehler.add(id, gelesen.fehler);
        return gelesen.wert;
      };
      const kontoId = text(req.body.kontoId, 'Konto', MAX_LAENGE.kennung, 'kontoId');
      const interessenskonflikt = text(req.body.interessenskonflikt, 'Interessenskonflikt', MAX_LAENGE.kennung, 'interessenskonflikt');
      const begruendung = text(req.body.begruendung, 'Begründung', MAX_LAENGE.text, 'begruendung');
      const absender = text(req.body.absender, 'Absender', MAX_LAENGE.einzeilig, 'absender');
      const betrag = text(req.body.betrag, 'Betrag', MAX_LAENGE.betrag, 'betrag');
      const waehrungWahl = leseWaehrung(req.body.waehrung, job);
      const waehrung = waehrungWahl.waehrung ?? vorbelegteWaehrung(job);
      const kursZuChf = waehrungWahl.kurs ?? 1;
      const zahlungsziel = text(req.body.zahlungsziel, 'Zahlungsziel', MAX_LAENGE.kennung, 'zahlungsziel');
      // Massgeblich ist der Formularwert: Er ersetzt beim Speichern eine von n8n vorbefüllte Rechnungsnummer (ebenso Betrag,
      // Zahlungsziel, Lieferant). Duplikat-Check und Betrugserkennung unten prüfen diesen Wert, nicht den Upload. Ist er
      // unverändert der KI-Wert, muss der Haken gesetzt sein (fehlendeBestaetigungen weiter unten).
      const rechnungsnummer = text(req.body.rechnungsnummer, 'Rechnungsnummer', MAX_LAENGE.rechnungsnummer, 'rechnungsnummer');
      const aktion = text(req.body.aktion, 'Aktion', MAX_LAENGE.kennung, null);
      const typ = text(req.body.typ, 'Typ', MAX_LAENGE.kennung, null);
      const jobTyp = typ === 'gutschrift' ? 'gutschrift' : 'rechnung';
      const ibanEndung = normalizeIban(typeof req.body.ibanEndung === 'string' ? req.body.ibanEndung : '');
      const pruefBemerkung = (typeof req.body.pruefBemerkung === 'string' ? req.body.pruefBemerkung.trim() : '').slice(0, PRUEF_BEMERKUNG_MAX);
      const values = { kontoId, interessenskonflikt, begruendung, absender, betrag, waehrung, zahlungsziel, rechnungsnummer, kreditorId, typ: jobTyp, ibanEndung, pruefBemerkung, bestaetigt: hakenAusBody(req.body) };

      const renderSeite = (status, { fehler = neueFehler(), auffaelligkeiten = null } = {}) => {
        // Offene KI-Bestätigungen als eigenes Banner unter «Quelle», nicht in der roten Fehlerliste (views/_ki_banner.ejs).
        const { hinweise: kiHinweise, uebrige } = trenneKiHinweise(fehler.liste);
        return res.status(status).render('kontierung', {
          job,
          kiFelder: kiFelder(job),
          konten,
          alleKonten: listKonten(db),
          kreditoren,
          ...lieferantAnsicht(req),
          previewUrl: buildSignedDownloadUrl(config, job.id, PDF_PREVIEW_TTL_SECONDS),
          kkHinweis: kkHinweisFuerJob(db, job),
          values,
          qrInfo,
          kkKarten: getConfigValue(db, 'modul_kreditkarten_aktiv') === '1' ? listKreditkarten(db) : [],
          ...rapportAnsicht(req),
          errors: uebrige,
          kiHinweise,
          feldFehler: fehler.proFeld,
          feldFehlerAttr,
          auditLog: buildAuditLog(db, job.id),
          auffaelligkeiten,
          auffaelligkeitenBestaetigt: auffaelligkeitenKasten(db, job.id),
          split: splitAnsicht(job, qrInfo),
        });
      };

      // `messages`: Text oder neueFehler()-Sammler; `feld` ordnet einen einzelnen Text einem Feld zu.
      const renderFehler = (messages, status = 400, feld = null) => {
        const fehler = typeof messages === 'object' && messages && Array.isArray(messages.liste) ? messages : neueFehler();
        if (fehler !== messages) fehler.add(feld, messages);
        return renderSeite(status, { fehler });
      };

      if (uploadErr) {
        return renderFehler(uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Der Beleg darf höchstens 20 MB gross sein.' : 'Fehler beim Datei-Upload.');
      }
      if (eingabeFehler.liste.length > 0) return renderFehler(eingabeFehler);
      // Gilt unabhängig von aktion (kontieren oder ablehnen) — ein zusammen mit einer Ablehnung angehängter Beleg wird trotzdem zusammengeführt, da das ursprüngliche PDF (in dem der Beleg nun enthalten ist) anschliessend überarbeitet und erneut eingereicht wird.
      let belegMimetype = null;
      if (req.file) {
        belegMimetype = detectBelegMimetype(req.file.buffer);
        if (!belegMimetype || belegMimetype !== req.file.mimetype) {
          return renderFehler('Beleg muss eine PDF-, PNG- oder JPEG-Datei sein.');
        }
        const bildFehler = pruefeBelegBild(req.file.buffer, belegMimetype);
        if (bildFehler) return renderFehler(bildFehler);
      }

      // B2, Etappe 4: Ein angehängter Beleg wird im PDF-Worker mit dem Vorgangs-PDF zusammengeführt, BEVOR etwas gespeichert wird
      // (Ablauf: bereiteBelegAnhangVor in services/aufsplitten.js). Ergebnis: der vorbereitete Anhang, null ohne Beleg, oder
      // false, wenn die Antwort schon gesendet ist – 503 bei vorübergehender Störung, 400/422 bei einem unlesbaren Beleg.
      const BELEG_KONFLIKT_MELDUNG = 'Diese Rechnung wurde inzwischen bereits von einem anderen Vorgang bearbeitet.';
      async function bereiteBelegVor() {
        if (!req.file) return null;
        try {
          return await bereiteBelegAnhangVor(job, req.file, belegMimetype);
        } catch (err) {
          if (err instanceof PdfWorkerFehler) {
            antworteSpaeterErneut(res, err, 'Kontierung');
            renderFehler(PDF_VORUEBERGEHEND_MELDUNG, 503);
            return false;
          }
          if (err instanceof BelegBildFehler) {
            renderFehler(err.message);
            return false;
          }
          if (err instanceof BelegAnhangFehler) {
            console.warn(`Kontierung: Beleg für Vorgang ${job.id} nicht anhängbar (${err.cause?.message ?? err.cause})`);
            renderFehler(err.message, 422);
            return false;
          }
          throw err;
        }
      }

      if (aktion === 'ablehnen') {
        if (!begruendung) {
          return renderFehler('Bei einer Ablehnung ist eine Begründung Pflicht.', 400, 'begruendung');
        }

        const anhang = await bereiteBelegVor();
        if (anhang === false) return;

        db.exec('BEGIN');
        let abgelehnt;
        try {
          // Mit Beleg lag ein await (PDF-Worker) zwischen Zuständigkeitsprüfung und hier: hat inzwischen eine andere Anfrage den
          // Vorgang oder sein PDF verändert, wird nichts gespeichert (409 wie beim Wettlauf auf ablehnenJob).
          abgelehnt = (!anhang || belegAnhangNochAktuell(db, job.id, anhang))
            && ablehnenJob(db, job.id, { abgelehntVon: req.currentPerson.churchtools_person_id, grund: begruendung });
          if (abgelehnt) {
            createFreigabe(db, {
              jobId: job.id,
              personId: req.currentPerson.churchtools_person_id,
              rolle: 'ablehnung',
              zeitpunkt: new Date().toISOString(),
              ip: req.ip,
              interessenskonflikt: false,
              kommentar: begruendung,
              eskaliertVon: null,
              vertretungFuer: !job.freigabe1_eskaliert_an_admin && istAktiveVertretungFuer(db, req.currentPerson.churchtools_person_id, job.zugewiesen_an) ? job.zugewiesen_an : null,
            });
            // beleg_seitenzahl mitzuführen ist hier genauso Pflicht wie beim Aufsplitten: auch ein
            // Splitkind (aufgesplittet_von gesetzt) landet auf diesem Pfad, wenn seine Zeile abgelehnt
            // und überarbeitet wird. Ohne die Fortschreibung wüsste der spätere Gruppen-Merge nichts
            // von diesen Belegseiten und liesse sie kommentarlos aus dem Archivdokument weg.
            // Bewusst nicht auf Splitkinder eingeschränkt -- bei einem gewöhnlichen Job liest diese
            // Spalte schlicht niemand. Die Seitenzahl stammt aus demselben Worker-Auftrag, der den Beleg
            // erfolgreich zusammengeführt hat (erst zusammenführen, dann zählen): eine aufgeblähte Zahl liesse
            // später den Ausschnitt von haengeBelegSeitenAn in die Freigabe-2-Stempelseite des Kindes reichen.
            if (anhang) addBelegSeiten(db, job.id, anhang.belegSeiten);
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          verwirfBelegAnhang(anhang);
          throw err;
        }

        if (!abgelehnt) {
          verwirfBelegAnhang(anhang);
          return renderFehler(BELEG_KONFLIKT_MELDUNG, 409);
        }
        // Direkt nach dem COMMIT, ohne await dazwischen: das zusammengeführte PDF ersetzt das bisherige.
        if (anhang) uebernimmBelegAnhang(anhang);

        if (job.freigabe1_eskaliert_an_admin) {
          const empfaenger = resolveEmpfaenger(db, config, 'gruppe:admin');
          for (const email of empfaenger) {
            await sendNotification(db, mailer, {
              to: email,
              typ: 'ablehnung',
              jobId: job.id,
              variablen: {
                empfaengerName: 'Portal-Admin-Team',
                jobDateiname: job.dateiname,
                grund: 'Eine an die Portal-Admin-Gruppe eskalierte Rechnung wurde abgelehnt:',
                begruendung,
                link: `${config.publicBaseUrl}/abgelehnt/${job.id}`,
              },
            });
          }
        }

        return res.redirect('/pool');
      }

      const errors = neueFehler();

      const konto = konten.find((k) => String(k.id) === kontoId);
      if (!konto) {
        const deaktiviert = res.locals.kontoDeaktiviert && String(res.locals.kontoDeaktiviert.id) === kontoId;
        errors.add('kontoId', deaktiviert ? kontoDeaktiviertText(res.locals.kontoDeaktiviert) : 'Bitte ein gültiges Konto aus der Liste auswählen.');
      } else if (!kontoErlaubtFuerTyp(konto, jobTyp)) {
        errors.add('kontoId', `Dieses Konto kann nicht für ${jobTyp === 'gutschrift' ? 'Gutschriften' : 'Rechnungen'} verwendet werden.`);
      }
      if (!absender) {
        errors.add('absender', 'Bitte einen Absender angeben.');
      }
      const gefundenerKreditor = kreditorId ? getKreditorById(db, kreditorId) : null;
      // Deaktivierte Lieferanten stehen nicht in der Auswahl (listKreditorenWaehlbar) und werden auch
      // per manipuliertem Formular nicht angenommen.
      const kreditor = gefundenerKreditor && gefundenerKreditor.aktiv ? gefundenerKreditor : null;
      if (!kreditor) {
        errors.add('kreditorId', 'Bitte einen gültigen Lieferanten aus der Liste auswählen.');
      } else if (!istKreditorVollstaendig(db, kreditor)) {
        errors.add('kreditorId', 'Dieser Lieferant hat noch keine IBAN. Bitte melde dich bei der Administration.');
      }
      // Teilbeleg einer aufgesplitteten Rechnung (Prüfbericht 2026-12-05, H2): Der Lieferant gilt für die ganze Rechnung,
      // der Typ je Teil wurde beim Aufsplitten festgelegt. Ein einzelner Teil darf davon nicht abweichen, sonst ginge die
      // Gruppe mit widersprüchlichen Positionen in den Export. Ist der Lieferant der Rechnung inzwischen deaktiviert oder
      // unvollständig, gilt die Sperre nicht (kein toter Punkt); die Abweichung hält dann den Gruppenexport an
      // (gruppenAbweichung in services/exportSnapshot.js). Ein geänderter Betrag wird ebenfalls erst dort geprüft, weil
      // eine Korrektur der Aufteilung immer mehrere Teile betrifft.
      const ursprung = job.aufgesplittet_von ? getJobById(db, job.aufgesplittet_von) : null;
      if (ursprung) {
        const ursprungKreditor = ursprung.kreditor_id != null ? getKreditorById(db, ursprung.kreditor_id) : null;
        if (kreditor && ursprungKreditor && ursprungKreditor.aktiv && istKreditorVollstaendig(db, ursprungKreditor) && kreditor.id !== ursprungKreditor.id) {
          errors.add('kreditorId', `Dieser Beleg ist Teil einer aufgesplitteten Rechnung. Der Lieferant (${ursprungKreditor.name}) gilt für die ganze Rechnung und kann hier nicht geändert werden.`);
        }
        // Der Typ je Teil steht seit dem Aufsplitten fest (bei einer Kreditkartenabrechnung je Zeile: Rückvergütung = Gutschrift).
        const teilTyp = job.typ === 'gutschrift' ? 'gutschrift' : 'rechnung';
        if (jobTyp !== teilTyp) {
          errors.add('typ', `Dieser Beleg ist Teil einer aufgesplitteten Rechnung. Der Typ (${teilTyp === 'gutschrift' ? 'Gutschrift' : 'Rechnung'}) wurde beim Aufsplitten festgelegt und kann hier nicht geändert werden.`);
        }
      }
      // Ohne QR-Code kann die IBAN nicht automatisch geprüft werden: die kontierende Person liest die
      // letzten 4 Zeichen von der Rechnung ab. Die hinterlegte IBAN wird nie angezeigt.
      const ibanManuellNoetig = Boolean(kreditor) && brauchtManuelleIbanPruefung(job, kreditor, jobTyp);
      if (ibanManuellNoetig && !IBAN_ENDUNG_PATTERN.test(ibanEndung)) {
        errors.add('ibanEndung', IBAN_ENDUNG_FEHLER);
      }
      if (!rechnungsnummer) {
        errors.add('rechnungsnummer', 'Bitte eine Rechnungsnummer angeben.');
      }
      // KI-Werte aus dem n8n-Upload dürfen nicht unbesehen durchgehen: unverändert nur mit Haken (services/kiBestaetigung.js).
      for (const feld of fehlendeBestaetigungen(kiFelder(job), { rechnungsnummer, zahlungsziel, betrag }, req.body)) {
        errors.add(feld, bestaetigungsMeldung(feld));
      }
      const hatKonflikt = interessenskonflikt === 'ja';
      if (hatKonflikt && !begruendung) {
        errors.add('begruendung', 'Bei einem Interessenskonflikt ist eine Begründung Pflicht.');
      }
      if (waehrungWahl.fehler) errors.add('waehrung', waehrungWahl.fehler);
      if (!betrag) {
        errors.add('betrag', 'Bitte einen Betrag angeben.');
      } else if (!BETRAG_PATTERN.test(betrag)) {
        errors.add('betrag', 'Betrag muss eine gültige Zahl sein (z.B. 123.45).');      } else if (betragAusserhalb(betrag)) {
        errors.add('betrag', betragAusserhalb(betrag) === 'null' ? BETRAG_NULL_FEHLER : BETRAG_ZU_HOCH_FEHLER);
      }
      // Eine Gutschrift hat kein Fälligkeitsdatum im eigentlichen Sinn — nur bei einer Rechnung
      // ist das Zahlungsziel Pflicht; ein trotzdem mitgegebener Wert wird aber weiterhin geprüft.
      if (!zahlungsziel) {
        if (jobTyp === 'rechnung') {
          errors.add('zahlungsziel', 'Bitte ein Zahlungsziel angeben.');
        }
      } else if (zahlungszielFehler(zahlungsziel)) {
        errors.add('zahlungsziel', zahlungszielFehler(zahlungsziel));
      }

      if (errors.liste.length > 0) {
        return renderFehler(errors);
      }

      // SYNC-8: Eine durch einen Konflikt ausgelöste Eskalation hat in zwei Fällen keine eigene benannte Person zum Übergeben — dieser Vorgang wurde schon einmal eskaliert (die einzige Person, die laut loadAuthorizedJob überhaupt bis zu dieser Zeile gelangen kann, ist also die zuvor eskalierte Stellvertretung 1,
      // und AUCH sie hat einen Konflikt), oder die Stellvertretung 1 des gewählten Kontos IST die aktuelle Person (die Eskalation träfe sie selbst). Beide gehen an die Portal-Admin-Gruppe, statt wie früher in der Sackgasse "zurück in den Pool / Admin kontaktieren" zu blockieren.
      // Zusätzlich: Stellvertreter 1 darf den Vorgang aus einem anderen Grund nicht bearbeiten
      // (früher erklärter Konflikt, Spesen-Einreicher, ...) — dann ebenfalls an die Admin-Gruppe,
      // siehe services/eskalationsZiel.js.
      const sv1Ausschluss = hatKonflikt && !job.freigabe1_eskaliert_von
        ? ausschlussGrundFuerEskalationsziel(db, job, { stufe: 1, zielId: konto.stellvertreter1_id, meldenderId: req.currentPerson.churchtools_person_id })
        : null;
      const eskaliertAnAdmin = hatKonflikt && Boolean(job.freigabe1_eskaliert_von || sv1Ausschluss);
      const strikteFreigeber1Pruefung = getConfigValue(db, 'kontierung_strikte_freigeber1_pruefung') === '1';
      const istEchterFreigeber1 =
        konto.freigeber1_id === req.currentPerson.churchtools_person_id ||
        istAktiveVertretungFuer(db, req.currentPerson.churchtools_person_id, konto.freigeber1_id) ||
        (Boolean(job.freigabe1_eskaliert_von) && konto.stellvertreter1_id === req.currentPerson.churchtools_person_id);
      const wirdWeitergeleitet = !hatKonflikt && !eskaliertAnAdmin && strikteFreigeber1Pruefung && !job.freigabe1_eskaliert_an_admin && !istEchterFreigeber1;

      const weiterleitungsZiel = wirdWeitergeleitet
        ? ermittleStriktesWeiterleitungsZiel(db, job, konto, req.currentPerson.churchtools_person_id)
        : null;

      // Prüf-Popup (Spec B6): gilt in allen Kontieren-Zweigen. Ohne Bestätigung der aktuell
      // berechneten Befunde wird nichts gespeichert und keine Mail verschickt. Ändert sich ein
      // Befund (anderer Betrag, neue Rechnung im Zeitfenster …), passt der Hash nicht mehr und das
      // Popup erscheint erneut.
      const befunde = ermittleBefunde(db, { job, kreditor, betrag, typ: jobTyp, ibanEndung: ibanManuellNoetig ? ibanEndung : null, rechnungsnummer, waehrung, kurs: kursZuChf });
      const hash = befunde.length > 0 ? befundeHash(befunde) : null;
      if (hash && req.body.auffaelligkeitenHash !== hash) {
        protokolliereAngezeigteAuffaelligkeiten(job.id, req.currentPerson, befunde);
        return renderSeite(200, {
          auffaelligkeiten: {
            befunde,
            hash,
            zeigeTelefonHinweis: befunde.some((b) => b.code.startsWith('iban')),
            // Ein Datei-Feld lässt sich nicht vorbefüllen: der Beleg wird im Modal nochmals gewählt.
            belegFelder: req.file
              ? [{ id: 'auffaelligkeiten-beleg', name: 'beleg', label: 'Einen angehängten Beleg hast du noch nicht gespeichert. Bitte wähle ihn hier nochmals aus, bevor du speicherst.' }]
              : [],
          },
        });
      }

      const anhang = await bereiteBelegVor();
      if (anhang === false) return;

      db.exec('BEGIN');
      try {
        // Siehe Ablehnungs-Pfad: nach dem await auf den PDF-Worker prüfen, ob Vorgang und PDF noch unverändert sind. Sonst
        // ROLLBACK und 409 – zwei gleichzeitige Kontierungen dürfen nicht beide speichern und ihr PDF schreiben.
        if (anhang && !belegAnhangNochAktuell(db, job.id, anhang)) {
          db.exec('ROLLBACK');
          verwirfBelegAnhang(anhang);
          return renderFehler(BELEG_KONFLIKT_MELDUNG, 409);
        }
        setKontierung(db, job.id, konto.id);
        // Überschreibt die Vorbefüllung aus dem Eingang. betrag_vorschlag bleibt unverändert stehen, wird aber nicht mehr
        // angezeigt: Sobald `betrag` gesetzt ist, gilt der Vorgang als kontiert (services/vorabAngaben.js).
        updateKontierungMetadaten(db, job.id, {
          absender,
          betrag: betrag ? betrag.replace(',', '.') : null,
          zahlungsziel,
          rechnungsnummer,
          lieferant: kreditor ? kreditor.name : null,
          kreditorId: kreditor ? kreditor.id : null,
          typ: jobTyp,
          waehrung,
          kursZuChf,
        });
        if (eskaliertAnAdmin) {
          createFreigabe(db, {
            jobId: job.id,
            personId: req.currentPerson.churchtools_person_id,
            rolle: 'freigabe1_eskalation',
            zeitpunkt: new Date().toISOString(),
            ip: req.ip,
            interessenskonflikt: true,
            kommentar: begruendung,
            eskaliertVon: job.freigabe1_eskaliert_von,
          });
          eskalierenFreigabe1AnAdmin(db, job.id, { eskaliertVon: req.currentPerson.churchtools_person_id, grund: grundMitAusschluss(begruendung, sv1Ausschluss) });
        } else if (hatKonflikt) {
          createFreigabe(db, {
            jobId: job.id,
            personId: req.currentPerson.churchtools_person_id,
            rolle: 'freigabe1_eskalation',
            zeitpunkt: new Date().toISOString(),
            ip: req.ip,
            interessenskonflikt: true,
            kommentar: begruendung,
            eskaliertVon: job.freigabe1_eskaliert_von,
          });
          eskalierenFreigabe1(db, job.id, { eskaliertVon: req.currentPerson.churchtools_person_id, grund: begruendung, stellvertreterId: konto.stellvertreter1_id });
        } else if (wirdWeitergeleitet) {
          if (weiterleitungsZiel.anAdmin) {
            eskalierenFreigabe1AnAdmin(db, job.id, {
              // Nur echte Konfliktmelder gehören hierher: der Kontierer hat keinen Konflikt erklärt
              // und darf durch die Weiterleitung nicht selbst gesperrt werden.
              eskaliertVon: job.freigabe1_eskaliert_von ?? null,
              grund: 'Strikte Freigeber-1-Prüfung: Freigeber 1 und Stellvertreter 1 sind für diesen Vorgang ausgeschlossen.',
            });
          } else {
            weiterleitenAnEchtenFreigeber1(db, job.id, weiterleitungsZiel.personId);
          }
          createFreigabe(db, { jobId: job.id, personId: req.currentPerson.churchtools_person_id, rolle: 'freigabe1_weiterleitung', zeitpunkt: new Date().toISOString(), ip: req.ip, interessenskonflikt: false, kommentar: begruendung || null, eskaliertVon: job.freigabe1_eskaliert_von });
        } else {
          createFreigabe(db, {
            jobId: job.id,
            personId: req.currentPerson.churchtools_person_id,
            rolle: 'freigeber1',
            zeitpunkt: new Date().toISOString(),
            ip: req.ip,
            interessenskonflikt: false,
            kommentar: begruendung || null,
            eskaliertVon: job.freigabe1_eskaliert_von,
            vertretungFuer: !job.freigabe1_eskaliert_an_admin && istAktiveVertretungFuer(db, req.currentPerson.churchtools_person_id, job.zugewiesen_an) ? job.zugewiesen_an : null,
          });
          abschliessenFreigabe1(db, job.id);
        }
        if (hash) {
          speichereBestaetigung(db, { jobId: job.id, personId: req.currentPerson.churchtools_person_id, befunde, bemerkung: pruefBemerkung });
          createFreigabe(db, {
            jobId: job.id,
            personId: req.currentPerson.churchtools_person_id,
            rolle: 'auffaelligkeiten_bestaetigt',
            zeitpunkt: new Date().toISOString(),
            ip: req.ip,
            interessenskonflikt: false,
            kommentar: bestaetigungsKommentar(befunde, pruefBemerkung),
            eskaliertVon: null,
          });
        }
        // Siehe Ablehnungs-Pfad oben: ein Splitkind erreicht auch die normale Kontierung -- etwa
        // eine per hinweis_konto_id angelegte Zeile, die aus dem Pool geclaimt wird, oder eine aus
        // der Interessenskonflikt-Eskalationsmail heraus geöffnete. Ein hier angehängter Beleg muss
        // deshalb genauso in beleg_seitenzahl einfliessen, sonst fehlt er später im Gruppendokument.
        if (anhang) addBelegSeiten(db, job.id, anhang.belegSeiten);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        verwirfBelegAnhang(anhang);
        throw err;
      }
      // Direkt nach dem COMMIT, ohne await dazwischen: das zusammengeführte PDF ersetzt das bisherige.
      if (anhang) uebernimmBelegAnhang(anhang);

      if (ibanManuellNoetig) {
        const passt = ibanEndungPasst(db, kreditor.id, ibanEndung);
        createFreigabe(db, {
          jobId: job.id,
          personId: req.currentPerson.churchtools_person_id,
          rolle: 'iban_manuell_geprueft',
          zeitpunkt: new Date().toISOString(),
          ip: req.ip,
          interessenskonflikt: false,
          kommentar: `IBAN manuell geprüft: ${passt ? 'Übereinstimmung' : 'keine Übereinstimmung'} (Eingabe ${ibanEndung})`,
          eskaliertVon: null,
        });
      }

      if (hash) {
        const jobNachKontierung = getJobById(db, job.id);
        await sendeAuffaelligkeitenWarnung(db, mailer, config, {
          job,
          kreditor,
          befunde,
          bemerkung: pruefBemerkung,
          person: req.currentPerson,
          freigeberIds: [konto.freigeber1_id, konto.freigeber2_id],
          link: jobNachKontierung.status === 'freigabe2'
            ? `${config.publicBaseUrl}/freigabe2/${job.id}`
            : `${config.publicBaseUrl}/kontierung/${job.id}`,
        });
      }

      if (kreditor) {
        const duplikate = findJobsByKreditorUndRechnungsnummer(db, kreditor.id, rechnungsnummer, job.id);
        // Szenario 2 (Doppelscan, Rechnungsnummer evtl. anders abgetippt) — nur wenn die strengere
        // Rechnungsnummer-Prüfung nicht schon angeschlagen hat, damit es nur eine Warnung gibt.
        const doppelrechnungen = duplikate.length > 0
          ? []
          : findMoeglicheDoppelrechnungen(db, { job, kreditorId: kreditor.id, betrag: values.betrag, zahlungsziel: values.zahlungsziel, waehrung });
        if (doppelrechnungen.length > 0) {
          const dupJobIds = doppelrechnungen.map((d) => `#${d.id}`).join(', ');
          const betragText = String(values.betrag).replace(',', '.');
          createFreigabe(db, {
            jobId: job.id,
            personId: req.currentPerson.churchtools_person_id,
            rolle: 'duplikat_verdacht',
            zeitpunkt: new Date().toISOString(),
            ip: req.ip,
            interessenskonflikt: false,
            kommentar: `Gleicher Lieferant (${kreditor.name}), Betrag ${betragText} und Zahlungsziel ${values.zahlungsziel} wie Job ${dupJobIds} (Eingang innerhalb von ${DOPPELRECHNUNG_FENSTER_TAGE} Tagen).`,
            eskaliertVon: null,
          });
          const empfaenger = new Set([req.currentPerson.email]);
          for (const personId of [konto.freigeber1_id, konto.freigeber2_id]) {
            const person = getPersonById(db, personId);
            if (person) empfaenger.add(person.email);
          }
          // Nur einreihen; der SMTP-Versand läuft im Hintergrund, die Anfrage wartet nicht auf den Mailserver.
          sendeNotificationsImHintergrund(db, mailer, [...empfaenger].map((email) => ({
            to: email,
            typ: 'duplikat-warnung',
            jobId: job.id,
            variablen: {
              jobDateiname: job.dateiname,
              ...kreditorNameVariablen(kreditor.name),
              betrag: betragText,
              zahlungsziel: values.zahlungsziel,
              tage: DOPPELRECHNUNG_FENSTER_TAGE,
              dupJobIds,
              link: `${config.publicBaseUrl}/kontierung/${job.id}`,
            },
          })));
        }
        if (duplikate.length > 0) {
          createFreigabe(db, {
            jobId: job.id,
            personId: req.currentPerson.churchtools_person_id,
            rolle: 'rechnungsnummer_duplikat',
            zeitpunkt: new Date().toISOString(),
            ip: req.ip,
            interessenskonflikt: false,
            kommentar: `Rechnungsnummer "${rechnungsnummer}" ist bei ${kreditor.name} bereits erfasst: Job ${duplikate.map((d) => `#${d.id}`).join(', ')}.`,
            eskaliertVon: null,
          });
          const zusatzEmpfaenger = new Set([req.currentPerson.email]);
          const freigeber1 = getPersonById(db, konto.freigeber1_id);
          const freigeber2 = getPersonById(db, konto.freigeber2_id);
          if (freigeber1) zusatzEmpfaenger.add(freigeber1.email);
          if (freigeber2) zusatzEmpfaenger.add(freigeber2.email);
          sendeNotificationsImHintergrund(db, mailer, [...zusatzEmpfaenger].map((email) => ({
            to: email,
            typ: 'rechnungsnummer-warnung',
            jobId: job.id,
            variablen: {
              jobDateiname: job.dateiname,
              ...kreditorNameVariablen(kreditor.name),
              rechnungsnummer,
              dupJobIds: duplikate.map((d) => `#${d.id}`).join(', '),
              link: `${config.publicBaseUrl}/kontierung/${job.id}`,
            },
          })));
        }
      }

      if (eskaliertAnAdmin) {
        const empfaenger = resolveEmpfaenger(db, config, 'gruppe:admin');
        for (const email of empfaenger) {
          await sendNotification(db, mailer, {
            to: email,
            typ: 'zuweisung',
            jobId: job.id,
            variablen: {
              empfaengerName: 'Portal-Admin-Team',
              jobDateiname: job.dateiname,
              grund: adminEskalationsText('Eine Rechnung', sv1Ausschluss),
              link: `${config.publicBaseUrl}/kontierung/${job.id}`,
            },
          });
        }
      } else if (hatKonflikt) {
        const stellvertreter1 = getPersonById(db, konto.stellvertreter1_id);
        if (stellvertreter1) {
          await sendNotification(db, mailer, {
            to: stellvertreter1.email,
            typ: 'zuweisung',
            jobId: job.id,
            variablen: {
              empfaengerName: `${stellvertreter1.vorname} ${stellvertreter1.nachname}`,
              jobDateiname: job.dateiname,
              grund: `Eine Rechnung wurde dir zur Kontierung übergeben, da ${req.currentPerson.vorname} ${req.currentPerson.nachname} einen Interessenskonflikt erklärt hat.`,
              link: `${config.publicBaseUrl}/kontierung/${job.id}`,
            },
          });
        }
      } else if (wirdWeitergeleitet && weiterleitungsZiel.anAdmin) {
        const empfaenger = resolveEmpfaenger(db, config, 'gruppe:admin');
        for (const email of empfaenger) {
          await sendNotification(db, mailer, {
            to: email,
            typ: 'zuweisung',
            jobId: job.id,
            variablen: {
              empfaengerName: 'Portal-Admin-Team',
              jobDateiname: job.dateiname,
              grund: 'Eine Rechnung wurde an die Portal-Admin-Gruppe eskaliert, da Freigeber 1 und Stellvertreter 1 für diesen Vorgang ausgeschlossen sind.',
              link: `${config.publicBaseUrl}/kontierung/${job.id}`,
            },
          });
        }
      } else if (wirdWeitergeleitet) {
        const echterFreigeber1 = getPersonById(db, weiterleitungsZiel.personId);
        if (echterFreigeber1) {
          await sendNotificationMitVertretung(db, mailer, {
            person: echterFreigeber1,
            typ: 'zuweisung',
            jobId: job.id,
            variablen: {
              jobDateiname: job.dateiname,
              grund: `Eine Rechnung wurde von ${req.currentPerson.vorname} ${req.currentPerson.nachname} kontiert und wartet auf deine Freigabe 1.`,
              link: `${config.publicBaseUrl}/kontierung/${job.id}`,
            },
          });
        }
      } else {
        // abschliessenFreigabe1 kann den Vorgang an die Admin-Gruppe gegeben haben (effektive
        // Freigabe-2-Person hat bereits einen Konflikt erklärt oder Freigabe 1 erteilt): neu lesen.
        const jobNachFreigabe1 = getJobById(db, job.id);
        if (jobNachFreigabe1.freigabe2_eskaliert_an_admin) {
          for (const email of resolveEmpfaenger(db, config, 'gruppe:admin')) {
            await sendNotification(db, mailer, {
              to: email,
              typ: 'zuweisung',
              jobId: job.id,
              variablen: {
                empfaengerName: 'Portal-Admin-Team',
                jobDateiname: job.dateiname,
                grund: freigabe2AnAdminGrund(jobNachFreigabe1),
                link: `${config.publicBaseUrl}/freigabe2/${job.id}`,
              },
            });
          }
        } else {
          const freigeber2 = getPersonById(db, getEffectiveFreigeber2Id(jobNachFreigabe1, konto));
          if (freigeber2) {
            await sendNotificationMitVertretung(db, mailer, {
              person: freigeber2,
              typ: 'zuweisung',
              jobId: job.id,
              variablen: {
                jobDateiname: job.dateiname,
                grund: 'Eine Rechnung wartet auf deine Freigabe 2.',
                link: `${config.publicBaseUrl}/freigabe2/${job.id}`,
              },
            });
          }
        }
      }

      res.redirect('/pool');
    } catch (err) {
      next(err);
    }
    }));
    }));
  });

  // POST /kontierung/:id/zurueck-in-pool – gibt den Vorgang in den Pool zurück (optional mit Hinweis-Konto), Neustart wie releaseJob.
  router.post('/:id/zurueck-in-pool', csrfProtection, asyncHandler(async (req, res, next) => {
    try {
      const job = loadAuthorizedJob(req, res, { zurueckgeben: true });
      if (!job) return;
      if (sperreKkAbrechnung(job, res)) return;

      // Der Hinweis ist ein Best-Effort und keine harte Vorgabe — eine nicht lesbare, nicht existierende oder deaktivierte Konto-id wird einfach ignoriert (gibt den Vorgang genau so frei, als wäre kein Hinweis angegeben worden), statt die Freigabe zu blockieren oder mit einem Fehler abzubrechen.
      const hinweisKonto = req.body.hinweisKontoId ? getKontoById(db, Number(req.body.hinweisKontoId)) : null;
      const gueltigerHinweis = hinweisKonto && hinweisKonto.aktiv ? hinweisKonto : null;

      // job.zugewiesen_an verwenden, nicht req.currentPerson.churchtools_person_id: Der Schutz von releaseJob verlangt, dass zugewiesen_an zur übergebenen Person passt, und für einen Portal-Admin, der über den Zweig freigabe1_eskaliert_an_admin berechtigt ist, ist die eigene ID des Admins nie gleich job.zugewiesen_an (weiterhin die ID der
      // ausgeschlossenen Stellvertretung 1) — mit der Admin-ID würde keine Zeile getroffen und trotzdem nach /pool umgeleitet, als wäre es gelungen. Für den normalen (Nicht-Admin-)Weg ist es per Definition identisch, da loadAuthorizedJob schon geprüft hat, dass job.zugewiesen_an === req.currentPerson.churchtools_person_id, um hierher zu kommen.
      releaseJob(db, job.id, job.zugewiesen_an, { hinweisKontoId: gueltigerHinweis ? gueltigerHinweis.id : null });

      if (gueltigerHinweis) {
        const freigeber1 = getPersonById(db, gueltigerHinweis.freigeber1_id);
        // Nur wer den Pool sehen kann (Buchhaltung), bekommt den Link dorthin; sonst führte die Mail ins Leere
        // (Prüfbericht 2026-12-05, M1). Der Hinweis bleibt am Beleg und ist im Pool für die Buchhaltung sichtbar.
        if (freigeber1 && siehtPool(config, freigeber1)) {
          await sendNotification(db, mailer, {
            to: freigeber1.email,
            typ: 'zuweisung',
            jobId: job.id,
            variablen: {
              empfaengerName: `${freigeber1.vorname} ${freigeber1.nachname}`,
              jobDateiname: job.dateiname,
              grund: `Eine Rechnung wurde mit dem Hinweis in den Pool zurückgelegt, dass sie vermutlich für dein Konto ${gueltigerHinweis.kontonummer} — ${gueltigerHinweis.bezeichnung} bestimmt ist.`,
              link: `${config.publicBaseUrl}/pool`,
            },
          });
        }
      }

      res.redirect('/pool');
    } catch (err) {
      next(err);
    }
  }));

  // POST /kontierung/:id/an-gruppe-zurueck – schickt den Vorgang mit Bemerkung als Rückläufer an die Buchhaltungs-Gruppe (Pool).
  router.post('/:id/an-gruppe-zurueck', csrfProtection, (req, res) => {
    const job = loadAuthorizedJob(req, res, { zurueckgeben: true });
    if (!job) return;
    if (sperreKkAbrechnung(job, res)) return;

    const { wert: bemerkung, fehler: bemerkungFehler } = leseText(req.body.bemerkung, { max: MAX_LAENGE.text, feld: 'Bemerkung' });
    if (bemerkungFehler) return res.status(400).render('error', { message: bemerkungFehler });
    if (!bemerkung) {
      return res.status(400).render('error', { message: 'Bitte eine Bemerkung angeben.' });
    }

    sendJobBackToGroup(db, job.id, job.zugewiesen_an, { bemerkung });
    createFreigabe(db, {
      jobId: job.id,
      personId: req.currentPerson.churchtools_person_id,
      rolle: 'pool_ruecksendung',
      zeitpunkt: new Date().toISOString(),
      ip: req.ip,
      interessenskonflikt: false,
      kommentar: bemerkung,
      eskaliertVon: null,
    });
    res.redirect('/pool');
  });

  // POST /kontierung/:id/als-kk-abrechnung – markiert den Vorgang als Abrechnung einer Kreditkarte (wer ihn kontieren darf; nur bei aktivem Modul). Ist die Person selbst verantwortlich, geht es direkt in den Abgleich.
  router.post('/:id/als-kk-abrechnung', csrfProtection, asyncHandler(async (req, res, next) => {
    try {
      const job = loadAuthorizedJob(req, res);
      if (!job) return;
      if (getConfigValue(db, 'modul_kreditkarten_aktiv') !== '1') {
        return res.status(403).render('error', { message: 'Die Kreditkarten-Belege sind derzeit deaktiviert.' });
      }
      const karte = getKreditkarteById(db, Number(req.body.kreditkarteId));
      if (!karte || !karte.aktiv) return res.status(400).render('error', { message: 'Bitte eine gültige Karte wählen.' });
      const ok = await markiereAlsKkAbrechnung(db, config, mailer, { job, karte, markiertVon: req.currentPerson, ip: req.ip, ausStatus: 'zugewiesen' });
      if (!ok) return res.status(409).render('error', { message: 'Diese Rechnung wurde inzwischen bereits von einem anderen Vorgang bearbeitet.' });
      res.redirect(karte.verantwortlich_id === req.currentPerson.churchtools_person_id ? `/kontierung/${job.id}/kk-abgleich` : '/pool');
    } catch (err) {
      next(err);
    }
  }));

  // POST /kontierung/:id/rapport-aufheben – hebt die Rapport-Markierung auf (nur solange niemand bestätigt hat); die markierende Person landet wieder in der Kontierung, andere im Pool.
  router.post('/:id/rapport-aufheben', csrfProtection, asyncHandler(async (req, res, next) => {
    try {
      const vorher = getJobById(db, Number(req.params.id));
      const ergebnis = await hebeRapportAuf(db, config, { jobId: Number(req.params.id), person: req.currentPerson, ip: req.ip });
      if (!ergebnis.ok) return res.status(ergebnis.status).render('error', { message: ergebnis.fehler });
      // Der Beleg geht an die markierende Person zurück; nur sie kann die Kontierung öffnen.
      const istMarkierer = vorher?.rapport_markiert_von === req.currentPerson.churchtools_person_id;
      res.redirect(istMarkierer ? `/kontierung/${req.params.id}` : '/pool');
    } catch (err) {
      next(err);
    }
  }));

  // POST /kontierung/:id/kk-markierung-aufheben – macht die Markierung als Kreditkartenabrechnung rückgängig und schickt den Vorgang mit Bemerkung (Pflicht) zurück in den Pool.
  router.post('/:id/kk-markierung-aufheben', csrfProtection, (req, res) => {
    const job = loadAuthorizedJob(req, res);
    if (!job) return;
    if (!job.kreditkarte_id) return res.status(409).render('error', { message: 'Diese Abrechnung ist keiner Kreditkarte zugeordnet.' });
    const { wert: bemerkung, fehler: bemerkungFehler } = leseText(req.body.bemerkung, { max: MAX_LAENGE.text, feld: 'Bemerkung' });
    if (bemerkungFehler) return res.status(400).render('error', { message: bemerkungFehler });
    if (!bemerkung) return res.status(400).render('error', { message: 'Bitte eine Bemerkung angeben.' });
    db.exec('BEGIN');
    let ok = false;
    try {
      ok = hebeKkMarkierungAuf(db, job.id) && sendJobBackToGroup(db, job.id, job.zugewiesen_an, { bemerkung });
      if (ok) {
        createFreigabe(db, {
          jobId: job.id, personId: req.currentPerson.churchtools_person_id, rolle: 'kk_markierung_aufgehoben',
          zeitpunkt: new Date().toISOString(), ip: req.ip, interessenskonflikt: false, kommentar: bemerkung, eskaliertVon: null,
        });
      }
      db.exec(ok ? 'COMMIT' : 'ROLLBACK');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (!ok) return res.status(409).render('error', { message: 'Diese Abrechnung wurde inzwischen bereits von einem anderen Vorgang bearbeitet.' });
    res.redirect('/pool');
  });

  // `extra`: ibanEndung, pruefBemerkung und — in der Popup-Runde — auffaelligkeiten.
  // Ein unbestätigter Popup-Durchgang hinterlässt eine Spur im Audit-Log, damit das Popup nicht
  // unbemerkt als Orakel für die letzten 4 IBAN-Zeichen dienen kann (man tippt so lange, bis kein
  // iban_manuell_fremd mehr kommt). Bewusst nur die Befund-Codes — nie die Eingabe oder eine IBAN.
  // (Siehe Kommentar oben.) Protokolliert einen unbestätigten Popup-Durchgang im Audit.
  function protokolliereAngezeigteAuffaelligkeiten(jobId, person, befunde) {
    db.prepare(`INSERT INTO audit_ereignisse (zeitpunkt, person_id, person_name, objekt, objekt_id, aktion, nachher)
      VALUES (?, ?, ?, 'kontierung', ?, 'auffaelligkeiten_angezeigt', ?)`).run(
      new Date().toISOString(),
      person.churchtools_person_id,
      `${person.vorname ?? ''} ${person.nachname ?? ''}`.trim() || person.churchtools_person_id,
      String(jobId),
      JSON.stringify({ codes: befunde.map((b) => b.code) }),
    );
  }

  // Rendert die Kontierungsseite mit offenem Aufsplitten-Assistenten (Zeilen, Gesamtbetrag, Typ, Lieferant, Fehler, optional
  // Prüf-Popup). `extra.schritt`: Schritt, in dem der Assistent startet.
  function renderAufsplittenForm(req, res, status, job, konten, alleKonten, gesamtbetrag, teile, begruendung, errors, typ, extra = {}) {
    // Frisch gelesen: Das Kontierungsformular daneben und die KI-Felder zeigen den gespeicherten Stand – das übergebene Objekt
    // trägt beim 503 schon den noch nicht gespeicherten Gesamtbetrag.
    const gespeichert = getJobById(db, job.id);
    const locals = kontierungLocals(req, gespeichert);
    // Offene KI-Bestätigungen als eigenes Banner, nicht in der roten Fehlerliste (views/_ki_banner.ejs).
    const { hinweise: kiHinweise, uebrige } = trenneKiHinweise(errors);
    res.status(status).render('kontierung', {
      ...locals,
      konten,
      alleKonten,
      split: splitAnsicht(gespeichert, locals.qrInfo, {
        ...extra, offen: true, gesamtbetrag, teile, begruendung, typ, errors: uebrige, kiHinweise, kreditorId: extra.kreditorId || '',
      }),
    });
  }

  // GET /kontierung/:id/aufsplitten – früher eine eigene Seite; leitet auf die Kontierung mit offenem Assistenten.
  router.get('/:id/aufsplitten', (req, res) => {
    const job = loadAuthorizedJob(req, res);
    if (!job) return;
    if (sperreKkAbrechnung(job, res)) return;
    if (sperreTeilbeleg(job, res)) return;
    res.redirect(`/kontierung/${job.id}?aufsplitten=1`);
  });

  // POST /kontierung/:id/aufsplitten – prüft die Zeilen (Konto, Betrag, Typ, Position, Beleg, Lieferant), verlangt Summe der Teile = Gesamtbetrag abzüglich Versandkosten (diese werden gleichmässig auf die Teile verteilt), zeigt ggf. das Prüf-Popup, führt Dateiarbeit, Aufsplitten (services/aufsplitten.js) und Mails aus.
  router.post('/:id/aufsplitten', zustaendigkeitVorUpload((req, res) => loadAuthorizedJob(req, res)), (req, res, next) => {
    mitAuditKontext(begrenzeUploadGroesse(uploadBeleg.any()))(req, res, asyncCallback(next, async (uploadErr) => {
    // csrfProtection läuft, nachdem multer den multipart-Body (inklusive des Felds _csrf) geparst hat — jede frühere Ausführung hätte req.body noch leer und lehnte jede legitime Einreichung ab.
    csrfProtection(req, res, asyncCallback(next, async (csrfErr) => {
    if (csrfErr) return next(csrfErr);
    try {
      const job = loadAuthorizedJob(req, res);
      if (!job) return;
      if (sperreKkAbrechnung(job, res)) return;
      if (sperreTeilbeleg(job, res)) return;
      const konten = ladeKontenFuerJob(req, job);
      const alleKonten = listKonten(db);

      // Prüfung 2026-11-15 (S8, B3): Textfelder als einzelner, getrimmter Text lesen. Die Teilzeilen sind bewusst Listen
      // (mehrfach benannte Felder); ihre einzelnen Einträge müssen aber wieder Text sein. Begründung nur aus Leerzeichen gilt als leer.
      // Startschritt des Assistenten bei Ablehnung: 1, sobald ein Fehler die Rechnungsangaben betrifft (Gesamtbetrag,
      // Versandkosten, Lieferant, IBAN-Endung, Zahlungsziel, KI-Bestätigung), sonst 2 (Teile).
      const eingabeFehler = [];
      let startSchritt = 2;
      const text = (wert, feld, max, schritt = 2) => {
        const gelesen = leseText(wert, { max, feld });
        if (gelesen.fehler) {
          eingabeFehler.push(gelesen.fehler);
          if (schritt === 1) startSchritt = 1;
        }
        return gelesen.wert;
      };
      const liste = (wert, feld, max) => [].concat(wert ?? []).map((eintrag) => text(eintrag, feld, max));
      const gesamtbetrag = text(req.body.gesamtbetrag, 'Gesamtbetrag', MAX_LAENGE.betrag, 1);
      const splitWaehrung = leseWaehrung(req.body.waehrung, job);
      const waehrung = splitWaehrung.waehrung ?? vorbelegteWaehrung(job);
      const versandkosten = text(req.body.versandkosten, 'Versandkosten', MAX_LAENGE.betrag, 1);
      const kontoIds = liste(req.body.teilKontoId, 'Konto', MAX_LAENGE.kennung);
      const betraege = liste(req.body.teilBetrag, 'Betrag', MAX_LAENGE.betrag);
      const konflikte = liste(req.body.teilInteressenskonflikt, 'Interessenskonflikt', MAX_LAENGE.kennung);
      const positionen = liste(req.body.teilPosition, 'Position', MAX_LAENGE.einzeilig);
      const begruendung = text(req.body.begruendung, 'Begründung', MAX_LAENGE.text);
      const typ = normalisiereTyp(typeof req.body.typ === 'string' ? req.body.typ : '');
      const kreditorIdEingabe = text(req.body.kreditorId, 'Lieferant', MAX_LAENGE.kennung, 1);
      const ibanEndung = normalizeIban(typeof req.body.ibanEndung === 'string' ? req.body.ibanEndung : '');
      const pruefBemerkung = (typeof req.body.pruefBemerkung === 'string' ? req.body.pruefBemerkung.trim() : '').slice(0, PRUEF_BEMERKUNG_MAX);
      // Rechnungsnummer und Zahlungsziel stehen immer im Assistenten und sind Pflicht wie in der Kontierung (Prüfbericht
      // 2026-12-05, H3: früher nur bei KI-Werten abgefragt, die Teile gingen dann ohne Rechnungsnummer in den Export und an der
      // Doppelprüfung vorbei). Fehlt ein Feld in der Anfrage ganz, gilt der schon am Beleg gespeicherte Wert.
      const ki = kiFelder(job);
      const angabe = (wert, gespeichert, feld, max) => (wert === undefined ? gespeichert || '' : text(wert, feld, max, 1));
      const rechnungsangaben = {
        rechnungsnummer: angabe(req.body.rechnungsnummer, job.rechnungsnummer, 'Rechnungsnummer', MAX_LAENGE.rechnungsnummer),
        zahlungsziel: angabe(req.body.zahlungsziel, job.zahlungsziel, 'Zahlungsziel', MAX_LAENGE.kennung),
        bestaetigt: hakenAusBody(req.body),
      };
      const teileEingabe = kontoIds.map((kontoId, i) => ({
        kontoId,
        betrag: betraege[i] || '',
        interessenskonflikt: konflikte[i] === 'true',
        position: (positionen[i] || '').trim() || null,
      }));

      const errors = [...new Set(eingabeFehler)];
      const fehlerInSchritt1 = (meldung) => { errors.push(meldung); startSchritt = 1; };
      if (splitWaehrung.fehler) fehlerInSchritt1(splitWaehrung.fehler);
      if (uploadErr) {
        errors.push(uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Ein Beleg darf höchstens 20 MB gross sein.' : 'Fehler beim Datei-Upload.');
      }
      if (!gesamtbetrag || !BETRAG_PATTERN.test(gesamtbetrag)) {
        fehlerInSchritt1('Bitte einen gültigen Gesamtbetrag erfassen (z.B. 200.00).');
      } else if (betragAusserhalb(gesamtbetrag)) {
        fehlerInSchritt1(betragAusserhalb(gesamtbetrag) === 'null' ? 'Der Gesamtbetrag muss grösser als 0 sein.' : 'Der Gesamtbetrag ist zu hoch (höchstens 9 999 999.99).');
      }
      // Beträge in ganzen Rappen (keine Gleitkomma-Abweichungen). Leere Versandkosten gelten als 0.
      const inRappen = (betrag) => Math.round(Number(betrag.replace(',', '.')) * 100);
      let versandRappen = 0;
      if (versandkosten) {
        if (!BETRAG_PATTERN.test(versandkosten)) {
          fehlerInSchritt1('Bitte gültige Versandkosten erfassen (z.B. 9.50).');
        } else {
          versandRappen = inRappen(versandkosten);
          if (BETRAG_PATTERN.test(gesamtbetrag) && versandRappen >= inRappen(gesamtbetrag)) {
            fehlerInSchritt1('Die Versandkosten müssen kleiner als der Gesamtbetrag sein.');
          }
        }
      }
      if (teileEingabe.filter((t) => t.kontoId || t.betrag).length < 2) {
        errors.push('Mindestens zwei Teilbeträge sind nötig, um aufzusplitten.');
      }
      if (teileEingabe.length > MAX_SPLIT_TEILE) {
        errors.push(`Eine Rechnung lässt sich in höchstens ${MAX_SPLIT_TEILE} Teile aufsplitten. Bitte fasse Positionen mit demselben Konto zusammen.`);
      }
      if (!rechnungsangaben.rechnungsnummer) {
        fehlerInSchritt1('Bitte eine Rechnungsnummer angeben.');
      }
      // Wie in der Kontierung: Eine Gutschrift hat kein Fälligkeitsdatum, nur bei einer Rechnung ist das Zahlungsziel Pflicht.
      if (!rechnungsangaben.zahlungsziel) {
        if (typ === 'rechnung') fehlerInSchritt1('Bitte ein Zahlungsziel angeben.');
      } else if (zahlungszielFehler(rechnungsangaben.zahlungsziel)) {
        fehlerInSchritt1(zahlungszielFehler(rechnungsangaben.zahlungsziel));
      }
      // KI-Werte nicht unbesehen an die Teile weitergeben: unverändert nur mit Haken (wie in der Kontierung).
      for (const feld of fehlendeBestaetigungen(ki, { ...rechnungsangaben, betrag: gesamtbetrag }, req.body)) {
        fehlerInSchritt1(bestaetigungsMeldung(feld));
      }

      // Der Browser benennt das Dateifeld jeder Zeile beim Absenden in teilBeleg_<i> um, passend zur aktuellen Position dieser Zeile — siehe public/js/aufsplitten-assistent.js. Unten gegen aufgeloesteTeile über originalIndex abgeglichen, nicht über die Array-Position, da dort leere Zeilen herausgefiltert werden.
      const teilBelegByIndex = new Map();
      for (const file of req.files || []) {
        const match = /^teilBeleg_(\d+)$/.exec(file.fieldname);
        if (!match) continue;
        const mimetype = detectBelegMimetype(file.buffer);
        if (!mimetype || mimetype !== file.mimetype) {
          errors.push('Beleg muss eine PDF-, PNG- oder JPEG-Datei sein.');
          continue;
        }
        const bildFehler = pruefeBelegBild(file.buffer, mimetype);
        if (bildFehler) {
          errors.push(bildFehler);
          continue;
        }
        teilBelegByIndex.set(Number(match[1]), { file, mimetype });
      }

      const aufgeloesteTeile = [];
      teileEingabe.forEach((teil, originalIndex) => {
        if (!teil.kontoId && !teil.betrag) return;
        const konto = alleKonten.find((k) => String(k.id) === teil.kontoId);
        if (!konto) {
          errors.push('Bitte für jede Zeile ein gültiges Konto auswählen.');
          return;
        }
        if (!kontoErlaubtFuerTyp(konto, typ)) {
          errors.push(`Konto ${konto.kontonummer}: Dieses Konto kann nicht für ${typ === 'gutschrift' ? 'Gutschriften' : 'Rechnungen'} verwendet werden.`);
          return;
        }
        if (!teil.betrag || !BETRAG_PATTERN.test(teil.betrag)) {
          errors.push('Jede Zeile braucht einen gültigen Betrag (z.B. 123.45).');
          return;
        }
        if (betragAusserhalb(teil.betrag) === 'null') {
          if (!errors.includes(TEILBETRAG_NULL_FEHLER)) errors.push(TEILBETRAG_NULL_FEHLER);
          return;
        }
        if (teil.position && !POSITION_PATTERN.test(teil.position)) {
          errors.push('Position auf der Rechnung darf keine Sonderzeichen enthalten (z.B. Emoji), die nicht gestempelt werden können.');
          return;
        }
        const belegEintrag = teilBelegByIndex.get(originalIndex);
        aufgeloesteTeile.push({
          konto, betrag: teil.betrag.replace(',', '.'), interessenskonflikt: teil.interessenskonflikt, position: teil.position, originalIndex, typ,
          beleg: belegEintrag ? { buffer: belegEintrag.file.buffer, mimetype: belegEintrag.mimetype } : null,
        });
      });

      // Ein Lieferant für die ganze Rechnung (nicht pro Zeile), Pflicht wie bei der Kontierung: ohne
      // ihn liefe die Prüfung ins Leere (keine Befunde, Kinder ohne kreditor_id, später kein
      // IBAN-Abgleich bei der Zahlung). Pool-Belege haben meist noch keinen am Beleg, deshalb kommt er
      // aus dem Formular (vorgewählt aus der Kontierung bzw. job.kreditor_id). Nur aktive und
      // vollständige Lieferanten, wie in listKreditorenWaehlbar.
      const gefundenerKreditor = /^\d+$/.test(kreditorIdEingabe) ? getKreditorById(db, Number(kreditorIdEingabe)) : null;
      let jobKreditor = null;
      let lieferantFehler = false;
      if (!gefundenerKreditor || !gefundenerKreditor.aktiv) {
        fehlerInSchritt1('Bitte einen gültigen Lieferanten aus der Liste auswählen.');
        lieferantFehler = true;
      } else if (!istKreditorVollstaendig(db, gefundenerKreditor)) {
        fehlerInSchritt1('Dieser Lieferant hat noch keine IBAN. Bitte melde dich bei der Administration.');
        lieferantFehler = true;
      } else {
        jobKreditor = gefundenerKreditor;
      }
      const ibanManuellNoetig = Boolean(jobKreditor) && brauchtManuelleIbanPruefung(job, jobKreditor, typ);
      if (ibanManuellNoetig && !IBAN_ENDUNG_PATTERN.test(ibanEndung)) {
        fehlerInSchritt1(IBAN_ENDUNG_FEHLER);
      }

      if (errors.length === 0) {
        const summe = aufgeloesteTeile.reduce((sum, t) => sum + inRappen(t.betrag), 0);
        const netto = inRappen(gesamtbetrag) - versandRappen;
        if (summe !== netto) {
          const ziel = versandRappen > 0 ? 'Gesamtbetrag abzüglich Versandkosten' : 'Gesamtbetrag';
          errors.push(`Die Summe der Teilbeträge (${(summe / 100).toFixed(2)}) muss dem ${ziel} (${(netto / 100).toFixed(2)}) entsprechen.`);
        }
      }

      // Nur Zeilen auf eigenen Konten (in `konten`, inkl. des Admin-Eskalations-Fallbacks aus
      // ladeKontenFuerJob) können überhaupt einen Interessenskonflikt haben — für ein fremdes
      // Konto ist die Checkbox bedeutungslos, siehe Design-Spec.
      const hatKonflikt = aufgeloesteTeile.some((t) => t.interessenskonflikt && konten.some((k) => k.id === t.konto.id));
      if (hatKonflikt && !begruendung) {
        errors.push('Bei einem Interessenskonflikt ist eine Begründung Pflicht.');
      }

      if (errors.length > 0) {
        return renderAufsplittenForm(req, res, 400, job, konten, alleKonten, gesamtbetrag, teileEingabe, begruendung, errors, typ, { waehrung, schritt: startSchritt, rechnungsangaben, versandkosten, kreditorId: kreditorIdEingabe, lieferantFehler, ibanEndung, pruefBemerkung });
      }

      // Prüf-Popup wie bei der Kontierung (Spec B6), aber einmal für die ganze Rechnung: gegen den
      // gewählten Lieferanten, verglichen wird der Gesamtbetrag (auch gegen den QR-Betrag). Ein
      // Hash; ohne passende Bestätigung wird nichts angelegt und keine Mail verschickt.
      const befunde = ermittleBefunde(db, { job, kreditor: jobKreditor, betrag: gesamtbetrag, typ, ibanEndung: ibanManuellNoetig ? ibanEndung : null, rechnungsnummer: rechnungsangaben.rechnungsnummer, waehrung, kurs: splitWaehrung.kurs ?? 1 });
      const hash = befunde.length > 0 ? befundeHash(befunde) : null;
      if (hash && req.body.auffaelligkeitenHash !== hash) {
        protokolliereAngezeigteAuffaelligkeiten(job.id, req.currentPerson, befunde);
        // Datei-Felder lassen sich nicht vorbefüllen: für jede Zeile mit Beleg ein eigenes Feld im
        // Modal, unter dem Namen, den die Zeile beim Absenden bekäme (Zeilen werden in derselben
        // Reihenfolge neu gerendert).
        const belegFelder = [...teilBelegByIndex.keys()].sort((a, b) => a - b).map((index) => ({
          id: `auffaelligkeiten-teil-beleg-${index}`,
          name: `teilBeleg_${index}`,
          label: `Einen Beleg für Zeile ${index + 1} hast du noch nicht gespeichert. Bitte wähle ihn hier nochmals aus, bevor du speicherst.`,
        }));
        return renderAufsplittenForm(req, res, 200, job, konten, alleKonten, gesamtbetrag, teileEingabe, begruendung, [], typ, {
          waehrung,
          schritt: 3,
          rechnungsangaben,
          versandkosten,
          kreditorId: kreditorIdEingabe,
          ibanEndung,
          pruefBemerkung,
          auffaelligkeiten: { befunde, hash, zeigeTelefonHinweis: befunde.some((b) => b.code.startsWith('iban')), belegFelder },
        });
      }

      // Auch am Elternvorgang gespeichert, obwohl er gleich ausser Dienst geht: Dort war vielleicht nie ein Betrag gespeichert (genau diese Lücke schliesst das Feld Gesamtbetrag), und sein eigener Datensatz soll den echten Gesamtbetrag zeigen, auf dem das Aufsplitten beruhte, statt leer zu bleiben.
      job.betrag = gesamtbetrag.replace(',', '.');

      // Erst hier, nach allen Prüfungen: jeder Teil bekommt seinen Versandanteil (Betrag = netto + Anteil, Hinweis in der
      // Position). teileEingabe für ein erneutes Anzeigen des Formulars behält die erfassten Nettowerte.
      const anteile = verteileVersandkosten(versandRappen, aufgeloesteTeile.length);
      const teileMitVersand = aufgeloesteTeile.map((teil, i) => ({
        ...teil,
        betrag: ((inRappen(teil.betrag) + anteile[i]) / 100).toFixed(2),
        position: positionMitVersand(teil.position, anteile[i]),
      }));
      // Datei-I/O (auch das asynchrone Zusammenführen des Belegs) passiert vor der Datenbanktransaktion unten — siehe bereiteTeilDateienVor in services/aufsplitten.js.
      // B2, Etappe 4: Belege werden dabei im PDF-Worker angehängt. Bei einer Störung hat bereiteTeilDateienVor seine Kopien schon
      // entfernt; das Formular kommt mit 503 zurück, nichts ist aufgesplittet.
      let vorbereiteteTeile;
      try {
        vorbereiteteTeile = await bereiteTeilDateienVor(config, job, teileMitVersand);
      } catch (err) {
        if (!(err instanceof PdfWorkerFehler)) throw err;
        antworteSpaeterErneut(res, err, 'Aufsplitten');
        return renderAufsplittenForm(req, res, 503, job, konten, alleKonten, gesamtbetrag, teileEingabe, begruendung, [PDF_VORUEBERGEHEND_MELDUNG], typ, { waehrung, schritt: 3, rechnungsangaben, versandkosten, kreditorId: kreditorIdEingabe, ibanEndung, pruefBemerkung });
      }

      let ergebnis;
      let kindIds = [];
      db.exec('BEGIN');
      try {
        setJobBetrag(db, job.id, job.betrag);
        setJobWaehrung(db, job.id, { waehrung, kursZuChf: splitWaehrung.kurs ?? 1 });
        job.waehrung = waehrung === 'CHF' ? null : waehrung;
        job.kurs_zu_chf = waehrung === 'CHF' ? null : (splitWaehrung.kurs ?? 1);
        setJobTyp(db, job.id, typ);
        // Vor erzeugeTeilJobs: createSplitJob übernimmt rechnungsnummer/zahlungsziel vom Elternjob-Objekt – hier die
        // geprüften Werte aus dem Assistenten.
        setJobRechnungsangaben(db, job.id, rechnungsangaben);
        job.rechnungsnummer = rechnungsangaben.rechnungsnummer || null;
        job.zahlungsziel = rechnungsangaben.zahlungsziel || null;
        // Vor erzeugeTeilJobs: createSplitJob übernimmt kreditor_id und lieferant vom Elternjob-Objekt.
        setJobKreditor(db, job.id, { kreditorId: jobKreditor.id, lieferant: jobKreditor.name });
        job.kreditor_id = jobKreditor.id;
        job.lieferant = jobKreditor.name;
        const markiert = markJobAufgesplittet(db, job.id);
        if (!markiert) {
          db.exec('ROLLBACK');
          return res.status(409).render('error', { message: 'Diese Rechnung wurde inzwischen bereits von einem anderen Vorgang bearbeitet.' });
        }
        ergebnis = erzeugeTeilJobs(db, {
          job,
          teile: vorbereiteteTeile,
          konten,
          person: req.currentPerson,
          ip: req.ip,
          begruendung,
          fremdKontoModus: 'pool',
          istVertretung: !job.freigabe1_eskaliert_an_admin && istAktiveVertretungFuer(db, req.currentPerson.churchtools_person_id, job.zugewiesen_an),
        });
        // Befunde und manuelle IBAN-Prüfung gelten für die ganze Rechnung: an jedem Kind protokolliert,
        // damit der Audit-Log jedes Teils sie zeigt.
        kindIds = alleKindIds(ergebnis);
        const zeitpunkt = new Date().toISOString();
        const personId = req.currentPerson.churchtools_person_id;
        const ibanPasst = ibanManuellNoetig ? ibanEndungPasst(db, jobKreditor.id, ibanEndung) : null;
        for (const kindId of kindIds) {
          if (hash) {
            speichereBestaetigung(db, { jobId: kindId, personId, befunde, bemerkung: pruefBemerkung });
            createFreigabe(db, {
              jobId: kindId, personId, rolle: 'auffaelligkeiten_bestaetigt', zeitpunkt, ip: req.ip,
              interessenskonflikt: false, kommentar: bestaetigungsKommentar(befunde, pruefBemerkung), eskaliertVon: null,
            });
          }
          if (ibanManuellNoetig) {
            createFreigabe(db, {
              jobId: kindId, personId, rolle: 'iban_manuell_geprueft', zeitpunkt, ip: req.ip, interessenskonflikt: false,
              kommentar: `IBAN manuell geprüft: ${ibanPasst ? 'Übereinstimmung' : 'keine Übereinstimmung'} (Eingabe ${ibanEndung})`,
              eskaliertVon: null,
            });
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      await benachrichtigeNachAufsplitten(db, mailer, config, { job, ergebnis, person: req.currentPerson });

      if (hash) {
        // Eine Mail-Runde für die ganze Rechnung, protokolliert am Elternjob (Originalrechnung).
        // Empfänger: Freigeber 1 + 2 aller Teil-Konten (auch fremder: ihr Teil liegt im Pool),
        // die splittende Person und iban_abweichung_empfaenger.
        // Link: aufs erste Kind, das die splittende Person selbst freigegeben hat (Freigabe 2 offen),
        // denn ein Pool- oder Eskalations-Kind auf einem fremden Konto könnten die meisten Empfänger
        // nicht öffnen. Gibt es keins, auf den Pool: dort liegen die übrigen Teile, und der Elternjob
        // selbst ist nach dem Aufsplitten nirgends mehr zu öffnen.
        const selbstFreigegebenId = ergebnis.selbstFreigegeben.map((e) => e.id).sort((a, b) => a - b)[0];
        const selbstFreigegeben = selbstFreigegebenId ? getJobById(db, selbstFreigegebenId) : null;
        let link = `${config.publicBaseUrl}/pool`;
        if (selbstFreigegeben) {
          link = selbstFreigegeben.status === 'freigabe2'
            ? `${config.publicBaseUrl}/freigabe2/${selbstFreigegeben.id}`
            : `${config.publicBaseUrl}/kontierung/${selbstFreigegeben.id}`;
        }
        await sendeAuffaelligkeitenWarnung(db, mailer, config, {
          job,
          kreditor: jobKreditor,
          befunde,
          bemerkung: pruefBemerkung,
          person: req.currentPerson,
          freigeberIds: aufgeloesteTeile.flatMap((t) => [t.konto.freigeber1_id, t.konto.freigeber2_id]),
          link,
        });
      }

      res.redirect('/pool');
    } catch (err) {
      next(err);
    }
    }));
    }));
  });

  return router;
}
