// Maschinenroute `/api/n8n/jobs` (Header `X-API-Key`, Vertrag und Beispiele: docs/n8n-schnittstelle.md und docs/n8n-paperless-archivierung.md): Rechnungseingang aus dem Mail-Workflow und Abholung zum Export nach Bexio/Paperless.
// Eingang: `POST /` (PDF + quelle/absender/dateiname, optional rechnungsnummer/zahlungsziel als Vorbefüllung, siehe services/eingangVorbefuellung.js) → Prüfung, Duplikaterkennung per Datei-Hash, Thumbnail/QR-Erkennung/Text (Prüfung und Analyse im PDF-Worker, B2), Job, Kreditkartenerkennung, Zuweisung per Regel + Mail.
// Export: `GET /abholbereit` → `GET /:id/exportnachweis` → `GET /:id/exportdatei/:exportId` → `POST /:id/archivierung-bestaetigen` (Archivquittung); `POST /:id/abholung-bestaetigen` ist die ältere reine Transport-Bestätigung.
// Bexio: nach dem Mailversand an das Bexio-Eingangspostfach `POST /:id/bexio-versand-bestaetigen` (Versandquittung, services/bexioVersand.js); Nachzügler über `GET /bexio-versand-ausstehend`.
// Rapporte laufen nie über diese Route (siehe router.param), sondern über /api/n8n/rapporte.

import { Router, json } from 'express';
import multer from 'multer';
import { writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import crypto from 'node:crypto';
import { createJob, getJobById, findJobByDateiHash, listAbholbereitJobs, listAbholbereitGruppen, confirmAbholung, confirmGruppenAbholung, istGruppenElternjob, listSplitKinder, setThumbnailPfad, setQrDaten, setKkTextAnalyse } from '../../db/jobsRepo.js';
import { buildSignedDownloadUrl } from '../../services/downloadUrl.js';
import { getPersonById } from '../../db/personenRepo.js';
import { sendNotificationMitVertretung } from '../../services/notify.js';
import { getConfigValue } from '../../db/adminConfigRepo.js';
import { analysiereText } from '../../services/kkTextAnalyse.js';
import { erkenneKarte, hatErkennbareKarten } from '../../services/kkErkennung.js';
import { markiereAlsKkAbrechnung } from '../../services/kkMarkierung.js';
import { createExportEvidence, readExportDocument, confirmArchiveReceipt, ArchiveError } from '../../services/archiveReceipt.js';
import { bestaetigeBexioVersand, listBexioVersandAusstehend, BexioVersandFehler } from '../../services/bexioVersand.js';
import { machineAuditContext, mitAuditKontext } from '../../services/auditContext.js';
import { exportNachweis } from '../../services/exportSnapshot.js';
import { PdfEingangFehler } from '../../services/pdfFehler.js';
import { pdfArbeit as standardPdfArbeit, PdfWorkerFehler } from '../../services/pdfArbeit.js';
import { asyncCallback } from '../../middleware/asyncHandler.js';
import { leseEingangVorbefuellung } from '../../services/eingangVorbefuellung.js';
import { sichereBelegKopie, loeseSpesenBestaetigungAus } from '../../services/spesenBestaetigung.js';

const MAX_PDF_SIZE = 20 * 1024 * 1024;
const VALID_QUELLEN = new Set(['scanner', 'lieferant']);
const ABHOLEN_TTL_SECONDS = 15 * 60;
// Sekunden bis zum erneuten Versuch, wenn die PDF-Verarbeitung vorübergehend nicht verfügbar ist (503).
const RETRY_AFTER_SEKUNDEN = 60;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PDF_SIZE } });

// Dateiname des hochgeladenen PDF-Teils (nur für die Anzeige, services/belegName.js). Multer/busboy
// lesen den Namen aus dem Content-Disposition-Header als latin1; n8n schickt UTF-8 — zurückwandeln,
// sofern das ein gültiges UTF-8 ergibt. Pfadanteile und Steuerzeichen weg, auf 255 Zeichen begrenzt.
// (Siehe Kommentar oben.) @returns {string|null} bereinigter Dateiname des PDF-Teils
function pdfTeilName(file) {
  let name = String(file?.originalname ?? '');
  const utf8 = Buffer.from(name, 'latin1').toString('utf8');
  if (!utf8.includes('\uFFFD')) name = utf8;
  name = name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name ? name.slice(0, 255) : null;
}

// Prüft die Dateikennung "%PDF".
function isPdf(buffer) {
  return buffer.length >= 4 && buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46;
}

// B2: Eingangsprüfung im PDF-Worker vorübergehend nicht möglich (Überlastung, Zeitlimit, Absturz, Worker
// nicht startbar) → 503 mit Retry-After; n8n wiederholt die Einreichung (docs/n8n-schnittstelle.md).
// Höchstlängen beim Eingang (Zeichen). Absender: «Name <adresse>», eine Mailadresse allein hat höchstens 254.
const MAX_DATEINAME = 200;
const MAX_ABSENDER = 320;
const EIN_TAG_MS = 86_400_000;

// Kürzt einen überlangen Dateinamen vor der Endung und behält diese (aus «xxxx….pdf» bleibt erkennbar ein PDF).
function kuerzeDateiname(name) {
  if (name.length <= MAX_DATEINAME) return name;
  const endung = /\.[A-Za-z0-9]{1,5}$/.exec(name)?.[0] ?? '';
  return `${name.slice(0, MAX_DATEINAME - endung.length - 1)}…${endung}`;
}

function antworteVoruebergehendNichtVerfuegbar(res, err, dateiname) {
  console.warn(`PDF-Eingang vorübergehend nicht prüfbar (${err.name}): ${JSON.stringify(String(dateiname || '(ohne Dateiname)').slice(0, 200))}`);
  res.set('Retry-After', String(RETRY_AFTER_SEKUNDEN));
  return res.status(503).json({ error: 'Die PDF-Verarbeitung ist vorübergehend ausgelastet. Bitte später erneut einreichen.', code: 'pdf_verarbeitung_ausgelastet' });
}

// `pdfArbeit` nur für Tests: eigene Fassade (services/pdfArbeit.js) statt der gemeinsamen des Prozesses.
export function createN8nJobsRouter({ db, config, mailer, pdfArbeit = null }) {
  const router = Router();
  const arbeit = () => pdfArbeit ?? standardPdfArbeit();
  router.use(machineAuditContext('service:n8n', 'n8n'));
  router.param('id', (req, res, next, value) => {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
      return res.status(400).json({ error: 'Ungueltige Job-ID.' });
    }
    // Rapporte existieren für den Rechnungsweg nicht: der n8n-Ablauf würde sie sonst als Rechnung
    // in Bexio buchen. Ihr Export läuft ausschliesslich über /api/n8n/rapporte.
    if (getJobById(db, Number(value))?.typ === 'rapport') return res.status(404).json({ error: 'Job nicht gefunden.' });
    next();
  });

  // POST /api/n8n/jobs – nimmt eine Rechnung entgegen. Antworten: 201 `{id, status}`; 200 mit `duplikat: true` bei identischen Bytes (idempotent); 400 Eingabefehler; 422 PDF unbrauchbar (beschädigt/verschlüsselt/keine Seiten, `code`); 503 mit Retry-After, wenn die PDF-Verarbeitung vorübergehend ausgelastet ist (B2).
  router.post('/', (req, res, next) => {
    mitAuditKontext(upload.single('pdf'))(req, res, asyncCallback(next, async (uploadErr) => {
      try {
        if (uploadErr) {
          const message = uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Die PDF-Datei darf höchstens 20 MB gross sein.' : 'Fehler beim Datei-Upload.';
          return res.status(400).json({ error: message });
        }
        if (!req.file) {
          return res.status(400).json({ error: 'PDF-Datei (Feld "pdf") fehlt.' });
        }
        if (!isPdf(req.file.buffer)) {
          return res.status(400).json({ error: 'Datei ist keine gültige PDF-Datei.' });
        }

        // Vor Duplikatprüfung und Jobanlage: nur ein tatsächlich verarbeitbares Dokument mit
        // mindestens einer lesbaren Seite wird ein regulärer Rechnungsjob (services/pdfEingang.js).
        // 422 = dauerhaft abgelehnt, ein erneuter Versuch mit denselben Bytes ist sinnlos; der
        // n8n-Ablauf leitet solche Eingänge zur manuellen Bearbeitung weiter. Es entsteht weder
        // ein Job noch eine Datei.
        // B2: die Prüfung läuft im PDF-Worker (services/pdfArbeit.js). Ist er überlastet, zu langsam
        // (Zeitlimit) oder abgestürzt, ist das kein Prüfergebnis: 503 mit Retry-After, n8n wiederholt.
        try {
          await arbeit().ausfuehren('eingangPruefen', [req.file.buffer], { spur: 'hintergrund' });
        } catch (err) {
          if (err instanceof PdfWorkerFehler) return antworteVoruebergehendNichtVerfuegbar(res, err, req.body?.dateiname);
          if (!(err instanceof PdfEingangFehler)) throw err;
          // Dateiname stammt aus dem Request: als JSON-String loggen, damit Zeilenumbrüche keine Logzeilen fälschen.
          console.warn(`PDF-Eingang abgelehnt (${err.code}): ${JSON.stringify(String(req.body?.dateiname || '(ohne Dateiname)').slice(0, 200))}`);
          return res.status(422).json({ error: err.message, code: err.code });
        }

        // Fängt dieselben PDF-Bytes ab, die zweimal eingereicht werden (ein Wiederholungsversuch von n8n oder ein mehrfach feuernder IMAP-Trigger für dieselbe Nachricht) — die byte-identische Datei hat immer denselben Hash, zwei wirklich verschiedene Rechnungen nie. Gibt den bestehenden Job zurück, statt ein Duplikat anzulegen, sodass eine
        // wiederholte Einreichung idempotent ist und kein Fehler, den n8n besonders behandeln müsste.
        // Diese frühe Prüfung spart nur die Analyse; massgeblich ist die zweite unmittelbar vor createJob.
        const dateiHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
        const duplikatAntwort = () => {
          const vorhandenerJob = findJobByDateiHash(db, dateiHash);
          if (!vorhandenerJob) return false;
          res.status(200).json({ id: vorhandenerJob.id, status: vorhandenerJob.status, duplikat: true });
          return true;
        };
        if (duplikatAntwort()) return;

        const { quelle } = req.body;
        if (!VALID_QUELLEN.has(quelle)) {
          return res.status(400).json({ error: 'quelle muss "scanner" oder "lieferant" sein.' });
        }
        if (!req.body.dateiname) {
          return res.status(400).json({ error: 'dateiname ist ein Pflichtfeld.' });
        }
        // Mehrfach gesendete Felder kämen als Liste an und würden weiter unten abstürzen.
        for (const feld of ['dateiname', 'absender']) {
          if (req.body[feld] !== undefined && typeof req.body[feld] !== 'string') {
            return res.status(400).json({ error: `${feld} muss ein einzelner Text sein.` });
          }
        }
        // Überlange Werte kürzen statt ablehnen: Der Beleg soll nie an einem langen Mailbetreff scheitern,
        // aber ein 5000 Zeichen langer Name macht jede Liste unbrauchbar.
        const dateiname = kuerzeDateiname(req.body.dateiname.trim());
        const absender = (req.body.absender || '').trim().slice(0, MAX_ABSENDER);

        // Optionale Vorbefüllung (z. B. KI-gelesen): ungültige Werte werden still verworfen, nie 400.
        const vorbefuellung = leseEingangVorbefuellung(req.body);

        let eingangAm;
        if (req.body.eingang_am) {
          const parsed = new Date(req.body.eingang_am);
          if (Number.isNaN(parsed.getTime())) {
            return res.status(400).json({ error: 'eingang_am ist kein gültiges Datum.' });
          }
          // Die normalisierte ISO-Form speichern, nicht die Rohangabe — die Erinnerungs-/Eskalationsläufe vergleichen eingang_am als einfachen Text mit einer ISO-Schwelle, ein fehlerhaft formatierter, aber parsbarer Wert (z. B. nicht ISO), roh gespeichert, könnte einen Vorgang dauerhaft für diese Vergleiche unsichtbar machen.
          // Ein Datum in der Zukunft erreicht nie eine Erinnerungsfrist, eines aus grauer Vorzeit löst sofort alle aus.
          if (parsed.getTime() > Date.now() + EIN_TAG_MS) {
            return res.status(400).json({ error: 'eingang_am liegt in der Zukunft.' });
          }
          if (parsed.getTime() < Date.now() - 5 * 366 * EIN_TAG_MS) {
            return res.status(400).json({ error: 'eingang_am liegt mehr als fünf Jahre zurück.' });
          }
          eingangAm = parsed.toISOString();
        } else {
          eingangAm = new Date().toISOString();
        }

        // Vorschaubild, QR-Erkennung und (nur wenn die Kreditkartenerkennung greifen kann) Text in einem
        // Worker-Auftrag. Scheitert ein Teil oder der ganze Auftrag (Zeitlimit, Absturz, Überlastung), wird
        // der Job trotzdem angelegt – wie bisher ohne Vorschaubild bzw. QR-Daten, mit Eintrag im Log.
        const kkPruefen = getConfigValue(db, 'modul_kreditkarten_aktiv') === '1' && hatErkennbareKarten(db);
        let analyse;
        try {
          analyse = await arbeit().ausfuehren('eingangAnalysieren', [req.file.buffer, { text: kkPruefen }], { spur: 'hintergrund' });
        } catch (err) {
          const meldung = `PDF-Analyse fehlgeschlagen (${err.name}): ${err.message}`;
          analyse = { vorschaubild: null, vorschaubildFehler: meldung, qr: null, qrFehler: meldung, text: null, textFehler: kkPruefen ? meldung : null };
        }

        // B2: Ab hier bis createJob kein await. Während der Analyse oben kann dieselbe Datei ein zweites
        // Mal angekommen und schon angelegt worden sein (idx_jobs_datei_hash ist nicht eindeutig) – daher
        // die Dublettenprüfung hier erneut, im selben synchronen Abschnitt wie Datei und Jobanlage.
        if (duplikatAntwort()) return;

        mkdirSync(config.jobsDir, { recursive: true });
        const pdfPfad = join(config.jobsDir, `job-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
        writeFileSync(pdfPfad, req.file.buffer);

        let id;
        try {
          id = createJob(db, { eingangAm, quelle, absender: absender || null, dateiname, pdfPfad, dateiHash, pdfDateiname: pdfTeilName(req.file), ...vorbefuellung });
        } catch (err) {
          // Ohne Jobzeile keine verwaiste Datei zurücklassen.
          try { unlinkSync(pdfPfad); } catch { /* bereits entfernt */ }
          throw err;
        }
        try {
          if (!analyse.vorschaubild) throw new Error(analyse.vorschaubildFehler ?? 'kein Vorschaubild');
          const thumbnailPfad = pdfPfad.replace(/\.pdf$/, '.png');
          writeFileSync(thumbnailPfad, analyse.vorschaubild);
          setThumbnailPfad(db, id, thumbnailPfad);
        } catch (err) {
          console.error(`Thumbnail-Rendering fehlgeschlagen für Job ${id}:`, err.message);
        }
        if (analyse.qrFehler) console.error(`QR-Code-Erkennung fehlgeschlagen für Job ${id}:`, analyse.qrFehler);
        try {
          const qrDaten = analyse.qr;
          if (qrDaten) {
            setQrDaten(db, id, {
              qrIban: qrDaten.iban,
              qrReferenz: qrDaten.referenz,
              qrBetrag: qrDaten.betrag,
              qrWaehrung: qrDaten.waehrung,
              qrCreditorName: qrDaten.creditorName,
            });
          }
        } catch (err) {
          console.error(`QR-Code-Erkennung fehlgeschlagen für Job ${id}:`, err.message);
        }

        let kkMarkiert = false;
        if (kkPruefen) {
          try {
            if (analyse.textFehler) throw new Error(analyse.textFehler);
            const text = analyse.text ?? '';
            const erkennung = erkenneKarte(db, { absender, text });
            if (erkennung) {
              setKkTextAnalyse(db, id, analysiereText(text));
              const aktuell = getJobById(db, id);
              kkMarkiert = await markiereAlsKkAbrechnung(db, config, mailer, {
                job: aktuell, karte: erkennung.karte, markiertVon: null, ip: 'system', ausStatus: aktuell.status, kommentarZusatz: ` — ${erkennung.grund}`,
              });
            }
          } catch (err) {
            console.error(`Kreditkarten-Erkennung fehlgeschlagen für Job ${id}:`, err.message);
          }
        }

        const job = getJobById(db, id);

        if (job.status === 'zugewiesen' && !kkMarkiert) {
          const freigeber1 = getPersonById(db, job.zugewiesen_an);
          if (freigeber1) {
            await sendNotificationMitVertretung(db, mailer, {
              person: freigeber1,
              typ: 'zuweisung',
              jobId: job.id,
              variablen: {
                jobDateiname: job.dateiname,
                grund: 'Eine neue Rechnung wurde dir automatisch zugewiesen.',
                link: `${config.publicBaseUrl}/kontierung/${job.id}`,
              },
            });
          }
        }

        res.status(201).json({ id: job.id, status: job.status });
      } catch (err) {
        next(err);
      }
    }));
  });

  // GET /api/n8n/jobs/abholbereit – abgeschlossene Einzelbelege und fertige Splitgruppen mit Metadaten, Zahlungsangaben und `export_nachweis_url`.
  // Jedes fachliche und Zahlungsfeld stammt aus dem eingefrorenen Exportnachweis (services/exportSnapshot.js), nie aus der aktuellen Vorgangszeile. Altfälle ohne ausreichenden Nachweis bleiben hier gesperrt, bis eine Altfall-Entscheidung vorliegt; n8n darf eine Zahlung nur auslösen, wenn zahlung.freigegeben wahr ist.
  router.get('/abholbereit', (req, res, next) => {
    try {
      const nurMitZeitstempel = Boolean(getConfigValue(db, 'zeitstempel_tsa_url'));
      const exportierbar = (job) => exportNachweis(db, job).exportierbar;
      const einzelPayload = listAbholbereitJobs(db, undefined, nurMitZeitstempel, exportierbar).map((job) => {
        const nachweis = exportNachweis(db, job);
        const m = nachweis.metadaten;
        const spesenZahlung = nachweis.zahlung.art === 'spesen' && nachweis.zahlung.freigegeben;
        return {
          nachweis_status: nachweis.status,
          export_nachweis_url: `/api/n8n/jobs/${job.id}/exportnachweis`,
          id: job.id,
          eingang_am: m.eingang_am,
          quelle: m.quelle,
          absender: m.absender,
          lieferant: m.lieferant,
          rechnungsnummer: m.rechnungsnummer,
          betrag: m.betrag,
          waehrung: m.waehrung,
          kurs_zu_chf: m.kurs_zu_chf,
          typ: m.typ,
          betrag_signiert: m.betrag_signiert,
          zahlungsziel: m.zahlungsziel,
          dateiname: m.dateiname,
          konto_id: m.konto_id,
          konto_kontonummer: m.konto_kontonummer,
          konto_bezeichnung: m.konto_bezeichnung,
          eingereicht_von: m.eingereicht_von,
          auslage_datum: m.auslage_datum,
          beschreibung: m.beschreibung,
          rechnungsdatum: m.rechnungsdatum,
          iban: spesenZahlung ? nachweis.zahlung.iban : null,
          kontoinhaber: spesenZahlung ? nachweis.zahlung.kontoinhaber : null,
          qr_iban: m.qr_iban,
          qr_referenz: m.qr_referenz,
          qr_betrag: m.qr_betrag,
          qr_waehrung: m.qr_waehrung,
          qr_creditor_name: m.qr_creditor_name,
          qr_erkannt_am: m.qr_erkannt_am,
          zahlung: nachweis.zahlung,
          ...(nachweis.altfall ? { altfall: nachweis.altfall } : {}),
          download_url: buildSignedDownloadUrl(config, job.id, ABHOLEN_TTL_SECONDS),
        };
      });

      const gruppenPayload = listAbholbereitGruppen(db, undefined, nurMitZeitstempel, exportierbar).map((parent) => {
        const nachweis = exportNachweis(db, parent);
        const m = nachweis.metadaten;
        return {
          id: parent.id,
          nachweis_status: nachweis.status,
          export_nachweis_url: `/api/n8n/jobs/${parent.id}/exportnachweis`,
          eingang_am: m.eingang_am,
          quelle: m.quelle,
          absender: m.absender,
          lieferant: m.lieferant,
          rechnungsnummer: m.rechnungsnummer,
          betrag: m.betrag,
          waehrung: m.waehrung,
          kurs_zu_chf: m.kurs_zu_chf,
          zahlungsziel: m.zahlungsziel,
          rechnungsdatum: m.rechnungsdatum,
          dateiname: m.dateiname,
          qr_iban: m.qr_iban,
          qr_referenz: m.qr_referenz,
          qr_betrag: m.qr_betrag,
          qr_waehrung: m.qr_waehrung,
          qr_creditor_name: m.qr_creditor_name,
          qr_erkannt_am: m.qr_erkannt_am,
          zahlung: nachweis.zahlung,
          ...(nachweis.altfall ? { altfall: nachweis.altfall } : {}),
          positionen: nachweis.positionen.map((position) => ({
            job_id: position.job_id,
            konto_id: position.konto_id,
            konto_kontonummer: position.konto_kontonummer,
            konto_bezeichnung: position.konto_bezeichnung,
            betrag: position.betrag,
            waehrung: position.waehrung ?? 'CHF',
            kurs_zu_chf: position.kurs_zu_chf ?? 1,
            typ: position.typ,
            betrag_signiert: position.betrag_signiert,
            position: position.position,
          })),
          download_url: buildSignedDownloadUrl(config, parent.id, ABHOLEN_TTL_SECONDS),
        };
      });

      res.json([...einzelPayload, ...gruppenPayload]);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/n8n/jobs/archivierung-ausstehend?nach_id= – abgeholte/archivierte Belege ohne Archivquittung (Cursor, höchstens 100).
  router.get('/archivierung-ausstehend', (req, res) => {
    const after = req.query.nach_id ?? '0';
    if (typeof after !== 'string' || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) {
      return res.status(400).json({ error: 'Ungueltiger Cursor nach_id.' });
    }
    const rows = db.prepare(`SELECT j.id, j.status FROM jobs j
      WHERE j.id > ? AND j.aufgesplittet_von IS NULL AND COALESCE(j.typ, '') <> 'rapport'
        AND (j.status IN ('abgeholt', 'archiviert') OR (j.status = 'aufgesplittet' AND j.gruppe_abgeholt_am IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM export_nachweise e JOIN archiv_quittungen q ON q.export_id = e.id WHERE e.job_id = j.id)
      ORDER BY j.id LIMIT 100`).all(Number(after));
    res.set('Cache-Control', 'no-store').json(rows.map((row) => ({ ...row, export_nachweis_url: `/api/n8n/jobs/${row.id}/exportnachweis` })));
  });

  // GET /api/n8n/jobs/bexio-versand-ausstehend?nach_id= – exportierte Belege (mit Exportnachweis) ohne Versandquittung (Cursor, höchstens 100).
  router.get('/bexio-versand-ausstehend', (req, res) => {
    const after = req.query.nach_id ?? '0';
    if (typeof after !== 'string' || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) {
      return res.status(400).json({ error: 'Ungueltiger Cursor nach_id.' });
    }
    const rows = listBexioVersandAusstehend(db, Number(after));
    res.set('Cache-Control', 'no-store').json(rows.map((row) => ({ ...row, export_nachweis_url: `/api/n8n/jobs/${row.id}/exportnachweis` })));
  });

  // GET /api/n8n/jobs/:id/exportnachweis – unveränderliches Exportmanifest (idempotent; 409 bei Mangel, z. B. Zeitstempel fehlt oder Nachprüfung nötig).
  router.get('/:id/exportnachweis', (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store').json(createExportEvidence(db, Number(req.params.id)));
    } catch (err) {
      if (err instanceof ArchiveError) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // POST /api/n8n/jobs/:id/archivierung-bestaetigen – Archivquittung (setzt den Vorgang auf 'abgeholt', falls noch nicht geschehen).
  router.post('/:id/archivierung-bestaetigen', json({ limit: '8kb' }), (req, res, next) => {
    try {
      const quittung = confirmArchiveReceipt(db, Number(req.params.id), req.body);
      res.json({ id: Number(req.params.id), status: 'archiv_bestaetigt', quittung });
    } catch (err) {
      if (err instanceof ArchiveError) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // POST /api/n8n/jobs/:id/bexio-versand-bestaetigen – Versandquittung nach dem Mailversand an Bexio. 201 neu, 200 mit
  // `duplikat: true` bei gleicher message_id; 400 Eingabe, 404 unbekannt/Rapport, 409 nicht exportiert/fremde export_id, 422 Versand nicht erfolgreich.
  // Bei einer neuen Quittung einer Spesenposition folgt die Beleg-Kopie und ggf. die Bestätigung (services/spesenBestaetigung.js).
  router.post('/:id/bexio-versand-bestaetigen', json({ limit: '8kb' }), (req, res, next) => {
    try {
      const { neu, versand } = bestaetigeBexioVersand(db, Number(req.params.id), req.body);
      // Spesen: Die Quittung ist gespeichert; nichts hiervon darf sie noch scheitern lassen. Der Beleg wird auch bei offener
      // oder schon entschiedener Abrechnung gesichert, weil das Original nach der Aufbewahrungsfrist gelöscht wird.
      if (neu) {
        try {
          sichereBelegKopie(db, config, Number(req.params.id));
        } catch (err) {
          console.error(`Spesen-Bestätigung: Beleg-Kopie für Position ${req.params.id} fehlgeschlagen`, err);
        }
        loeseSpesenBestaetigungAus(db, config, mailer, Number(req.params.id));
      }
      res.status(neu ? 201 : 200).json({ id: Number(req.params.id), status: 'bexio_versand_bestaetigt', ...(neu ? {} : { duplikat: true }), versand });
    } catch (err) {
      if (err instanceof BexioVersandFehler) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // GET /api/n8n/jobs/:id/exportdatei/:exportId – Exportdatei (PDF), nur wenn der Hash zum Manifest passt.
  router.get('/:id/exportdatei/:exportId', (req, res, next) => {
    try {
      const bytes = readExportDocument(db, Number(req.params.id), req.params.exportId);
      res.set('Cache-Control', 'no-store').type('application/pdf').send(bytes);
    } catch (err) {
      if (err instanceof ArchiveError) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // POST /api/n8n/jobs/:id/abholung-bestaetigen – ältere Transport-Bestätigung: setzt 'abgeholt' (bei Splitgruppen die ganze Gruppe), beweist aber nie die Archivierung und löscht keine Dateien; 409, wenn gesperrt oder noch ohne Zeitstempel.
  router.post('/:id/abholung-bestaetigen', (req, res, next) => {
    const nurMitZeitstempel = Boolean(getConfigValue(db, 'zeitstempel_tsa_url'));
    const id = Number(req.params.id);
    db.exec('BEGIN IMMEDIATE');
    try {
      const vorher = getJobById(db, id);
      if (vorher && !vorher.aufgesplittet_von && (vorher.status === 'abgeschlossen' || vorher.gruppe_pdf_pfad) && !exportNachweis(db, vorher).exportierbar) {
        db.exec('ROLLBACK');
        return res.status(409).json({ error: 'Beleg ist wegen fehlendem Freigabe-/Zahlungsnachweis zur Nachpruefung gesperrt.' });
      }
      if (istGruppenElternjob(db, id)) {
        const ergebnis = confirmGruppenAbholung(db, id, nurMitZeitstempel);
        if (!ergebnis) {
          db.exec('ROLLBACK');
          return res
            .status(409)
            .json({ error: 'Splitgruppe ist nicht bereit zur Abholung, oder der Zeitstempel steht noch aus.' });
        }
        db.exec('COMMIT');
        return res.json({ id: ergebnis.parent.id, status: 'abgeholt', archiv_bestaetigt: false });
      }

      const candidate = getJobById(db, id);
      const job = candidate?.aufgesplittet_von ? null : confirmAbholung(db, id, nurMitZeitstempel);
      if (!job) {
        db.exec('ROLLBACK');
        return res
          .status(409)
          .json({ error: 'Job ist nicht im Status "abgeschlossen" oder bereits abgeholt, oder der Zeitstempel steht noch aus.' });
      }
      db.exec('COMMIT');
      res.json({ id: job.id, status: job.status, archiv_bestaetigt: false });
    } catch (err) {
      db.exec('ROLLBACK');
      next(err);
    }
  });

  return router;
}
