// Spesen einreichen (`/spesen/neu`, `POST /spesen`, docs/spesen-einreichung.md): eine Person reicht eine Abrechnung mit mehreren Positionen (Konto, Betrag, Datum, Zweck, Beleg) ein. Jede Position
// wird ein eigener Vorgang (quelle 'spesen') beim Freigeber 1 des Kontos. Reicht die Person selbst als Freigeber 1 ein, geht die Position als Interessenskonflikt an die Stellvertretung. Zugang: angemeldet;
// bei deaktiviertem Spesenmodul 403.
// B2: Eingangsprüfung, PDF-Erzeugung und Vorschaubild laufen im PDF-Worker (Spur interaktiv); ist er vorübergehend
// gestört, kommt das Formular mit Status 503 und Hinweis zurück, ohne dass etwas gespeichert bleibt.

import { Router } from 'express';
import multer from 'multer';
import { mitAuditKontext } from '../services/auditContext.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listKonten, filterKontenFuerTyp, kontoErlaubtFuerTyp } from '../db/kontenRepo.js';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { createSpesenabrechnung } from '../db/spesenabrechnungenRepo.js';
import { createSpesenPosition, getJobById } from '../db/jobsRepo.js';
import { createFreigabe } from '../db/freigabenRepo.js';
import { getPersonById } from '../db/personenRepo.js';
import { detectBelegMimetype, pruefeBelegBild, MAX_BILD_MEGAPIXEL } from '../services/belegAnhaengen.js';
import { PdfEingangFehler } from '../services/pdfFehler.js';
import { pdfArbeit, PdfWorkerFehler, antworteSpaeterErneut, PDF_VORUEBERGEHEND_MELDUNG } from '../services/pdfArbeit.js';
import { loescheDateienStill } from '../services/kkBelegDatei.js';
import { sendNotification } from '../services/notify.js';
import { asyncCallback, asyncHandler } from '../middleware/asyncHandler.js';
import { fetchPersonById, extractCustomFieldValue } from '../services/churchtools.js';
import { validateSpesenPayment } from '../services/paymentApproval.js';
import { leseText, MAX_LAENGE, eingabeGrenzen, betragAusserhalb } from '../utils/eingabe.js';
import { datumsFehler, verschiebeJahre } from '../utils/datum.js';
import { begrenzeUploadGroesse, MAX_UPLOAD_GESAMT_BYTES } from '../middleware/uploadLimit.js';

const BETRAG_PATTERN = /^\d+([.,]\d{1,2})?$/;
const MAX_BELEG_SIZE = 20 * 1024 * 1024;
const MAX_POSITIONEN = 25;
const ZU_VIELE_POSITIONEN_FEHLER = `Eine Abrechnung kann höchstens ${MAX_POSITIONEN} Positionen haben. Bitte teile sie auf mehrere Abrechnungen auf.`;

const uploadBelege = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BELEG_SIZE, files: MAX_POSITIONEN } });

// Ein Spesenbeleg-Upload wird von buildBelegPdf immer zu einem echten PDF, egal ob er als PDF/PNG/JPEG ankam — der gespeicherte Download-Dateiname muss also immer ebenfalls eine .pdf-Endung tragen,
// sonst behält ein Bild-Upload seinen ursprünglichen Namen .jpg/.png, obwohl die ausgelieferten Bytes jetzt ein PDF sind.
function mitPdfEndung(originalname) {
  return `${originalname.replace(/\.[^./]+$/, '')}.pdf`;
}

export function createSpesenRouter({ db, config, mailer, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  router.use(eingabeGrenzen);

  // Grössengrenzen für den Hinweis im Formular (aus denselben Konstanten wie die Prüfungen), auch bei Neudarstellung nach Fehlern.
  router.use((req, res, next) => {
    res.locals.belegGrenzen = { dateiMb: MAX_BELEG_SIZE / (1024 * 1024), megapixel: MAX_BILD_MEGAPIXEL, gesamtMb: MAX_UPLOAD_GESAMT_BYTES / (1024 * 1024) };
    res.locals.maxPositionen = MAX_POSITIONEN;
    next();
  });

  router.use((req, res, next) => {
    if (getConfigValue(db, 'modul_spesen_aktiv') === '0') {
      return res.status(403).render('error', { message: 'Die Spesen-Einreichung ist derzeit deaktiviert.' });
    }
    next();
  });

  // GET /spesen/neu – das Formular (zwei leere Positionen).
  // Fehlt in ChurchTools eine gültige IBAN mit Kontoinhaber, erfuhr die Person das bisher erst, wenn Freigeber 2
  // die Auszahlung nicht freigeben konnte. Der Hinweis steht jetzt schon auf dem Formular. Er sperrt nichts, und
  // wenn ChurchTools gerade nicht antwortet (oder das IBAN-Feld nicht eingerichtet ist), bleibt er einfach weg.
  async function fehlenZahlungsdaten(person) {
    const ct = config.churchtools || {};
    if (!ct.customFieldIban || ct.testmodus) return false;
    try {
      const daten = await fetchPersonById(ct, ct.syncServiceToken, person.churchtools_person_id);
      return !validateSpesenPayment(extractCustomFieldValue(daten, ct.customFieldIban), extractCustomFieldValue(daten, ct.customFieldKontoinhaber));
    } catch {
      return false;
    }
  }

  // «Neu einreichen» aus «Meine Spesen» (?vorlage=<id>): eine eigene, abgelehnte Position liefert Konto, Betrag, Datum und Zweck vor.
  // Der Beleg muss neu hochgeladen werden. Alles andere (fremd, nicht abgelehnt, unbekannt) wird still übergangen.
  function vorlagePosition(req) {
    const id = Number(req.query.vorlage);
    if (!Number.isInteger(id) || id <= 0) return null;
    const job = getJobById(db, id);
    if (!job || job.quelle !== 'spesen' || job.status !== 'abgelehnt' || job.eingereicht_von !== req.currentPerson.churchtools_person_id) return null;
    return job;
  }

  router.get('/neu', asyncHandler(async (req, res) => {
    const vorlage = vorlagePosition(req);
    res.render('spesen-neu', {
      alleKonten: filterKontenFuerTyp(listKonten(db), 'rechnung'),
      values: vorlage
        ? { titel: '', positionen: [{ kontoId: String(vorlage.konto_id ?? ''), betrag: vorlage.betrag || '', auslageDatum: vorlage.auslage_datum || '', beschreibung: vorlage.beschreibung || '' }] }
        : { titel: '', positionen: [{}, {}] },
      vorlageGrund: vorlage ? (vorlage.ablehnungsgrund || '') : null,
      errors: [],
      zahlungsdatenFehlen: await fehlenZahlungsdaten(req.currentPerson),
    });
  }));

  // POST /spesen – prüft alle Positionen (Konto, Betrag, Datum nicht in der Zukunft, Zweck, Beleg PDF/PNG/JPEG), legt Abrechnung und Positionen in einer Transaktion an und benachrichtigt die Zuständigen.
  router.post('/', (req, res, next) => {
    // multer muss vor csrfProtection laufen: Die CSRF-Prüfung liest req.body._csrf, das erst existiert, wenn multer den multipart-Body geparst hat — gleiche Reihenfolge wie bei den eigenen multipart-POST-Routen in kontierung.js.
    mitAuditKontext(begrenzeUploadGroesse(uploadBelege.any()))(req, res, (uploadErr) => {
      // Zu viele Belege: multer bricht mitten im Formular ab, das CSRF-Feld ist dann womöglich noch gar nicht gelesen und die Prüfung
      // meldete «Sicherheitsprüfung fehlgeschlagen». Dieser Zweig ändert nichts (er zeigt nur das Formular mit der Meldung zur
      // Obergrenze erneut), deshalb darf er ohne CSRF-Prüfung antworten.
      const csrfPruefung = uploadErr?.code === 'LIMIT_FILE_COUNT' ? (rq, rs, weiter) => weiter() : csrfProtection;
      csrfPruefung(req, res, asyncCallback(next, async (csrfErr) => {
        if (csrfErr) return next(csrfErr);
        try {
          const aktiveKonten = listKonten(db);
          const alleKonten = filterKontenFuerTyp(aktiveKonten, 'rechnung');
          // Prüfung 2026-11-15 (S8): Textfelder als einzelner, getrimmter Text lesen. Die Positionsfelder sind bewusst Listen
          // (mehrfach benannte Felder, eine Position je Eintrag); jeder einzelne Eintrag muss wieder Text sein. Längen: utils/eingabe.js.
          const eingabeFehler = [];
          const text = (wert, feld, max) => {
            const gelesen = leseText(wert, { max, feld });
            if (gelesen.fehler) eingabeFehler.push(gelesen.fehler);
            return gelesen.wert;
          };
          const liste = (wert, feld, max) => [].concat(wert ?? []).map((eintrag) => text(eintrag, feld, max));
          const titelText = text(req.body.titel, 'Titel', MAX_LAENGE.einzeilig);
          const titel = titelText || null;
          const kontoIds = liste(req.body.posKontoId, 'Konto', MAX_LAENGE.kennung);
          const betraege = liste(req.body.posBetrag, 'Betrag', MAX_LAENGE.betrag);
          const auslageDaten = liste(req.body.posAuslageDatum, 'Auslage-Datum', MAX_LAENGE.kennung);
          const beschreibungen = liste(req.body.posBeschreibung, 'Verwendungszweck', MAX_LAENGE.text);

          // Das Beleg-Eingabefeld jeder Zeile wird von der Seite selbst unmittelbar vor dem Absenden in einen positionsbezogenen Feldnamen (posBeleg_<i>) umbenannt — derselbe Kniff, den public/js/aufsplitten-assistent.js für seine eigene optionale Datei je Zeile nutzt;
          // hier nötig, weil ein einfacher gemeinsamer Feldname sich still verschöbe, sobald das <input type="file"> irgendeiner Zeile gar nichts absendet.
          const belegByIndex = new Map();
          for (const file of req.files || []) {
            const match = /^posBeleg_(\d+)$/.exec(file.fieldname);
            if (match) belegByIndex.set(Number(match[1]), file);
          }

          const positionen = kontoIds.map((kontoId, i) => ({
            kontoId,
            betrag: betraege[i] || '',
            auslageDatum: auslageDaten[i] || '',
            beschreibung: beschreibungen[i] || '',
            beleg: belegByIndex.get(i) || null,
          }));

          // Ein multer-Fehler (zu grosser Beleg, zu viele Dateien) darf nicht die ganze Einreichung mit einer allgemeinen 500 verwerfen — er wird in dieselbe 400-Neudarstellung gefaltet wie jeder andere Validierungsfehler unten, entsprechend der identischen uploadErr-Behandlung in kontierung.js.
          if (uploadErr) {
            return res.status(400).render('spesen-neu', {
              alleKonten,
              values: { titel: titelText, positionen },
              errors: [uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Ein Beleg darf höchstens 20 MB gross sein.'
                : uploadErr.code === 'LIMIT_FILE_COUNT' ? ZU_VIELE_POSITIONEN_FEHLER : 'Fehler beim Datei-Upload.'],
            });
          }
          if (positionen.length > MAX_POSITIONEN) {
            return res.status(400).render('spesen-neu', { alleKonten, values: { titel: titelText, positionen }, errors: [ZU_VIELE_POSITIONEN_FEHLER] });
          }

          const errors = [...new Set(eingabeFehler)];
          const heute = new Date().toISOString().slice(0, 10);
          const aufgeloestePositionen = [];

          if (positionen.length === 0) {
            errors.push('Mindestens eine Position ist erforderlich.');
          }

          positionen.forEach((pos, i) => {
            const konto = aktiveKonten.find((k) => String(k.id) === pos.kontoId);
            if (!konto) {
              errors.push(`Position ${i + 1}: Bitte ein gültiges Konto wählen.`);
              return;
            }
            if (!kontoErlaubtFuerTyp(konto, 'rechnung')) {
              errors.push(`Position ${i + 1}: Dieses Konto kann nicht für Rechnungen verwendet werden.`);
              return;
            }
            if (!BETRAG_PATTERN.test(pos.betrag)) {
              errors.push(`Position ${i + 1}: Bitte einen gültigen Betrag angeben.`);
              return;
            }
            const betragFehler = betragAusserhalb(pos.betrag);
            if (betragFehler) {
              errors.push(`Position ${i + 1}: ${betragFehler === 'null' ? 'Der Betrag muss grösser als 0 sein.' : 'Der Betrag ist zu hoch (höchstens 9 999 999.99).'}`);
              return;
            }
            // Ein echter Kalendertag (kein 31.02.), nicht in der Zukunft und höchstens zwei Jahre alt (fängt 1900 und Tippfehler im Jahr ab).
            const datumFehler = datumsFehler(pos.auslageDatum, { fruehestens: verschiebeJahre(heute, -2), spaetestens: heute });
            if (datumFehler === 'zu_frueh') {
              errors.push(`Position ${i + 1}: Das Auslage-Datum liegt mehr als zwei Jahre zurück. Bitte das Jahr prüfen.`);
              return;
            }
            if (datumFehler) {
              errors.push(`Position ${i + 1}: Bitte ein gültiges, nicht in der Zukunft liegendes Auslage-Datum angeben.`);
              return;
            }
            if (!pos.beschreibung) {
              errors.push(`Position ${i + 1}: Bitte einen Verwendungszweck angeben.`);
              return;
            }
            if (!pos.beleg) {
              errors.push(`Position ${i + 1}: Bitte einen Beleg hochladen.`);
              return;
            }
            const mimetype = detectBelegMimetype(pos.beleg.buffer);
            if (!mimetype || mimetype !== pos.beleg.mimetype) {
              errors.push(`Position ${i + 1}: Beleg muss eine PDF-, PNG- oder JPEG-Datei sein.`);
              return;
            }
            const bildFehler = pruefeBelegBild(pos.beleg.buffer, mimetype);
            if (bildFehler) {
              errors.push(`Position ${i + 1}: ${bildFehler}`);
              return;
            }
            aufgeloestePositionen.push({ ...pos, konto, betrag: pos.betrag.replace(',', '.'), mimetype, nummer: i + 1 });
          });

          // Formular erneut mit Status 503 und Hinweis, wenn die PDF-Verarbeitung vorübergehend nicht verfügbar ist.
          const spaeterErneut = (err) => antworteSpaeterErneut(res, err, 'Spesen-Einreichung')
            .render('spesen-neu', { alleKonten, values: { titel: titelText, positionen }, errors: [PDF_VORUEBERGEHEND_MELDUNG] });

          // Ein PDF-Beleg wird unverändert zum Jobdokument (buildBelegPdf) -- er muss also genauso
          // verarbeitbar sein wie ein eingehendes Rechnungs-PDF (services/pdfEingang.js, im PDF-Worker).
          for (const pos of aufgeloestePositionen) {
            if (pos.mimetype !== 'application/pdf') continue;
            try {
              await pdfArbeit().ausfuehren('eingangPruefen', [pos.beleg.buffer], { spur: 'interaktiv' });
            } catch (err) {
              if (err instanceof PdfWorkerFehler) return spaeterErneut(err);
              if (!(err instanceof PdfEingangFehler)) throw err;
              errors.push(`Position ${pos.nummer}: ${err.message}`);
            }
          }

          if (errors.length > 0) {
            return res.status(400).render('spesen-neu', { alleKonten, values: { titel: titelText, positionen }, errors });
          }

          // Datei-I/O passiert vor der Datenbanktransaktion (wie im Aufsplitten-Handler von kontierung.js): synchrone Transaktionen im Stil von better-sqlite3 können ein await nicht offen halten.
          // PDF und Vorschaubild je Position entstehen im PDF-Worker (belegDateiErstellen). Scheitert eine spätere Position,
          // werden die Dateien der früheren wieder entfernt – es bleibt keine verwaiste Datei zurück.
          mkdirSync(config.jobsDir, { recursive: true });
          const vorbereitetePositionen = [];
          const angelegteDateien = [];
          try {
            for (const pos of aufgeloestePositionen) {
              const { pdf, vorschaubild, vorschaubildFehler } = await pdfArbeit().ausfuehren('belegDateiErstellen', [pos.beleg.buffer, pos.mimetype], { spur: 'interaktiv' });
              const pdfPfad = join(config.jobsDir, `job-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
              writeFileSync(pdfPfad, pdf);
              angelegteDateien.push(pdfPfad);
              let thumbnailPfad = null;
              try {
                if (!vorschaubild) throw new Error(vorschaubildFehler ?? 'kein Vorschaubild');
                thumbnailPfad = pdfPfad.replace(/\.pdf$/, '.png');
                writeFileSync(thumbnailPfad, vorschaubild);
                angelegteDateien.push(thumbnailPfad);
              } catch (err) {
                console.error(`Thumbnail-Rendering fehlgeschlagen für Spesen-Position (${pos.beleg.originalname}):`, err.message);
                thumbnailPfad = null;
              }
              vorbereitetePositionen.push({ ...pos, pdfPfad, thumbnailPfad });
            }
          } catch (err) {
            loescheDateienStill(...angelegteDateien);
            if (err instanceof PdfWorkerFehler) return spaeterErneut(err);
            throw err;
          }

          const eingangAm = new Date().toISOString();
          const eingereichtVon = req.currentPerson.churchtools_person_id;
          const erstellteJobIds = [];
          const eskaliert = [];

          db.exec('BEGIN');
          try {
            const spesenabrechnungId = createSpesenabrechnung(db, { eingereichtVon, eingereichtAm: eingangAm, titel });
            for (const pos of vorbereitetePositionen) {
              const istSelbstFreigeber1 = pos.konto.freigeber1_id === eingereichtVon;
              const zugewiesenAn = istSelbstFreigeber1 ? pos.konto.stellvertreter1_id : pos.konto.freigeber1_id;
              const jobId = createSpesenPosition(db, {
                eingangAm,
                eingereichtVon,
                kontoId: pos.konto.id,
                betrag: pos.betrag,
                auslageDatum: pos.auslageDatum,
                beschreibung: pos.beschreibung,
                dateiname: mitPdfEndung(pos.beleg.originalname),
                pdfPfad: pos.pdfPfad,
                thumbnailPfad: pos.thumbnailPfad,
                spesenabrechnungId,
                zugewiesenAn,
                freigabe1EskaliertVon: istSelbstFreigeber1 ? eingereichtVon : null,
                freigabe1Eskalationsgrund: istSelbstFreigeber1 ? 'Selbsteinreichung durch Freigeber1' : null,
              });
              erstellteJobIds.push(jobId);
              if (istSelbstFreigeber1) {
                createFreigabe(db, {
                  jobId,
                  personId: eingereichtVon,
                  rolle: 'freigabe1_eskalation',
                  zeitpunkt: eingangAm,
                  ip: req.ip,
                  interessenskonflikt: true,
                  kommentar: 'Selbsteinreichung durch Freigeber1',
                  eskaliertVon: null,
                });
                eskaliert.push({ jobId, konto: pos.konto });
              }
            }
            db.exec('COMMIT');
          } catch (err) {
            db.exec('ROLLBACK');
            throw err;
          }

          for (const jobId of erstellteJobIds) {
            const job = getJobById(db, jobId);
            const zustaendig = getPersonById(db, job.zugewiesen_an);
            if (!zustaendig) continue;
            const istEskaliert = eskaliert.some((e) => e.jobId === jobId);
            await sendNotification(db, mailer, {
              to: zustaendig.email,
              typ: 'zuweisung',
              jobId: job.id,
              variablen: {
                empfaengerName: `${zustaendig.vorname} ${zustaendig.nachname}`,
                jobDateiname: job.dateiname,
                grund: istEskaliert
                  ? `Eine Spesen-Position wartet auf deine Prüfung (Freigabe 1). Grund für die Zuweisung an dich: ${job.freigabe1_eskalationsgrund}`
                  : 'Eine Spesen-Position wartet auf deine Prüfung (Freigabe 1).',
                link: `${config.publicBaseUrl}/spesen-freigabe1/${job.id}`,
              },
            });
          }

          res.redirect('/pool');
        } catch (err) {
          next(err);
        }
      }));
    });
  });

  return router;
}
