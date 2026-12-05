// Abgleich einer Kreditkartenabrechnung mit den vorab erfassten Belegen (`/kontierung/:id/kk-abgleich`, docs/kreditkarten-belege.md): die für die Karte verantwortliche Person ordnet jede Position der Abrechnung
// einem Beleg zu (vorhandener Beleg, nachgereicht, ohne Beleg mit Begründung, Gebühr/Zins). Technisch ein erweitertes Aufsplitten (services/aufsplitten.js): aus der Abrechnung werden Teilvorgänge. Läuft unter /kontierung, Zugang wie die Kontierung.
// B2: Textanalyse der Abrechnung und Belegdateien nachgereichter Belege rechnen im PDF-Worker (Spur interaktiv).

import { Router } from 'express';
import multer from 'multer';
import { mitAuditKontext } from '../services/auditContext.js';
import { readFileSync, existsSync } from 'node:fs';
import { getKreditkarteById } from '../db/kreditkartenRepo.js';
import { listOffeneKkBelegeFuerKarte, getKkBelegById, ordneKkBelegZu, createKkBeleg, logKkBelegEreignis } from '../db/kkBelegeRepo.js';
import { listKonten, getKontoById, kontoErlaubtFuerTyp } from '../db/kontenRepo.js';
import { listKreditorenWaehlbar, getKreditorById, istKreditorVollstaendig } from '../db/kreditorenRepo.js';
import { kreditorIdAusEingabe, KreditorFeldKonflikt } from '../services/kreditorFelder.js';
import { getPersonById } from '../db/personenRepo.js';
import { buildSignedDownloadUrl, PDF_PREVIEW_TTL_SECONDS } from '../services/downloadUrl.js';
import { buildAuditLog } from '../services/auditLog.js';
import { ladeKontierbarenJob, ladeKontenFuerJob } from '../services/kontierungZugriff.js';
import { markJobAufgesplittet, setJobBetrag, setKkAbrechnungKopfdaten, setKkTextAnalyse } from '../db/jobsRepo.js';
import { createFreigabe } from '../db/freigabenRepo.js';
import { detectBelegMimetype, countBelegSeiten, pruefeBelegBild } from '../services/belegAnhaengen.js';
import { istAktiveVertretungFuer } from '../services/vertretung.js';
import { bereiteTeilDateienVor, erzeugeTeilJobs, benachrichtigeNachAufsplitten, pruefeIbanNachKkAbgleich, alleKindIds, POSITION_PATTERN } from '../services/aufsplitten.js';
import { speichereKkBelegDatei, loescheDateienStill, KK_BETRAG_PATTERN, normalisiereBetrag } from '../services/kkBelegDatei.js';
import { betragAusserhalb } from '../utils/eingabe.js';
import { zahlungszielFehler } from '../utils/datum.js';
import { pdfArbeit, PdfWorkerFehler, antworteSpaeterErneut, PDF_VORUEBERGEHEND_MELDUNG } from '../services/pdfArbeit.js';
import { analysiereText, LEERE_ANALYSE, berechneVorschlaege } from '../services/kkTextAnalyse.js';
import { kommentarBereich } from './kommentare.js';
import { asyncHandler, asyncCallback } from '../middleware/asyncHandler.js';
import { begrenzeUploadGroesse, zustaendigkeitVorUpload } from '../middleware/uploadLimit.js';

const MAX_BELEG_SIZE = 20 * 1024 * 1024;
const MAX_ZEILEN = 100;
const POSITION_AUS_BESCHREIBUNG_MAX = 80;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BELEG_SIZE, files: MAX_ZEILEN } });

// "Vorname Nachname" oder 'Unbekannt'.
function personLabel(db, id) {
  const p = id ? getPersonById(db, id) : null;
  return p ? `${p.vorname} ${p.nachname}` : 'Unbekannt';
}

export function createKkAbgleichRouter({ db, config, mailer, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // Lädt die Abrechnung wie die Kontierung (Berechtigung!) und verlangt, dass sie einer Karte zugeordnet ist (sonst 409).
  function ladeAbrechnung(req, res) {
    const job = ladeKontierbarenJob(db, config, req, res);
    if (!job) return null;
    if (!job.kreditkarte_id) {
      res.status(409).render('error', { message: 'Diese Rechnung ist keiner Kreditkarte zugeordnet.' });
      return null;
    }
    return job;
  }

  // Einmal pro Abrechnung berechnet und in jobs.kk_text_betraege gecacht. Scheitert die
  // Extraktion, wird eine leere Analyse gecacht -- keine Vorschläge, aber auch kein erneuter Versuch
  // bei jedem Seitenaufruf. Ausnahme (B2): ist nur der PDF-Worker vorübergehend gestört
  // (PdfWorkerFehler), erscheint die Seite ohne Vorschläge und der nächste Aufruf versucht es erneut.
  async function ladeAnalyse(job) {
    if (job.analyseVoruebergehendLeer) return LEERE_ANALYSE;
    if (job.kk_text_betraege) {
      try {
        return JSON.parse(job.kk_text_betraege);
      } catch {
        return LEERE_ANALYSE;
      }
    }
    let analyse = LEERE_ANALYSE;
    try {
      analyse = analysiereText(await pdfArbeit().ausfuehren('textExtrahieren', [readFileSync(job.pdf_pfad)], { spur: 'interaktiv' }));
    } catch (err) {
      if (err instanceof PdfWorkerFehler) {
        console.warn(`Textanalyse der Abrechnung ${job.id} vorübergehend nicht möglich (${err.name}); Seite ohne Vorschläge.`);
        // Nur für diesen Request merken (nicht speichern): kein zweiter Versuch beim zweiten Aufruf im selben Request.
        job.analyseVoruebergehendLeer = true;
        return LEERE_ANALYSE;
      }
      console.error(`Textanalyse der Abrechnung ${job.id} fehlgeschlagen:`, err.message);
    }
    setKkTextAnalyse(db, job.id, analyse);
    // Auf dem in-memory job-Objekt nachziehen: sonst würde ein zweiter Aufruf im selben
    // Request (Total-Vorbelegung im GET-Handler und erneut in renderSeite) die Extraktion
    // und das UPDATE ein zweites Mal auslösen.
    job.kk_text_betraege = JSON.stringify(analyse);
    return analyse;
  }

  // Offene Belege der Karte samt Namen und Zuordnungsvorschlag ('betrag' | 'betrag_datum') aus der Textanalyse.
  function offeneBelege(karteId, analyse) {
    const roheBelege = listOffeneKkBelegeFuerKarte(db, karteId);
    const vorschlaege = berechneVorschlaege(roheBelege, analyse);
    return roheBelege.map((b) => ({
      ...b,
      gekauftVonName: personLabel(db, b.gekauft_von),
      hochgeladenVonName: personLabel(db, b.hochgeladen_von),
      vorschlag: vorschlaege.get(b.id) ?? null,
    }));
  }

  // Rendert die Abgleichsseite.
  async function renderSeite(req, res, status, job, { werte, zeilen, errors }) {
    const karte = getKreditkarteById(db, job.kreditkarte_id);
    const analyse = await ladeAnalyse(job);
    res.status(status).render('kk-abgleich', {
      job,
      karte,
      belege: offeneBelege(karte.id, analyse),
      alleKonten: listKonten(db),
      eigeneKontoIds: ladeKontenFuerJob(db, req, job).map((k) => k.id),
      kreditoren: listKreditorenWaehlbar(db),
      previewUrl: buildSignedDownloadUrl(config, job.id, PDF_PREVIEW_TTL_SECONDS),
      werte,
      zeilen,
      errors,
      auditLog: buildAuditLog(db, job.id),
      kommentarBereich: kommentarBereich(db, config, req.currentPerson, job, `/kontierung/${job.id}/kk-abgleich`),
    });
  }

  // GET /kontierung/:id/kk-abgleich – die Abgleichsseite (Total vorbelegt aus Betrag, QR-Betrag oder Textanalyse).
  router.get('/:id/kk-abgleich', asyncHandler(async (req, res) => {
    const job = ladeAbrechnung(req, res);
    if (!job) return;
    await renderSeite(req, res, 200, job, {
      werte: {
        gesamtbetrag: job.betrag || job.qr_betrag || (await ladeAnalyse(job)).total || '',
        kreditorId: job.kreditor_id ? String(job.kreditor_id) : '',
        rechnungsnummer: job.rechnungsnummer || '',
        zahlungsziel: job.zahlungsziel || '',
        begruendung: '',
      },
      zeilen: [],
      errors: [],
    });
  }));

  const ARTEN = new Set(['beleg', 'nachreichen', 'eigenbeleg', 'gebuehr']);

  class AbgleichKonflikt extends Error {}

  // POST /kontierung/:id/kk-abgleich – prüft alle Positionen (Konto, signierter Betrag, Art, Beleg/Datei/Begründung), verlangt Summe = Total, führt in einer Transaktion Aufsplitten und Beleg-Zuordnung aus und benachrichtigt die Freigeber 1.
  router.post('/:id/kk-abgleich', zustaendigkeitVorUpload((req, res) => ladeAbrechnung(req, res)), (req, res, next) => {
    mitAuditKontext(begrenzeUploadGroesse(upload.any()))(req, res, (uploadErr) => {
      csrfProtection(req, res, asyncCallback(next, async (csrfErr) => {
        if (csrfErr) return next(csrfErr);
        const angelegteDateien = [];
        try {
          const job = ladeAbrechnung(req, res);
          if (!job) return;
          const konten = ladeKontenFuerJob(db, req, job);
          const b = req.body;
          const werte = {
            gesamtbetrag: (b.gesamtbetrag || '').trim(),
            // Uebergangsweise auch debitorId; widerspruechliche Angaben werden abgelehnt (400).
            kreditorId: kreditorIdAusEingabe(b) || '',
            rechnungsnummer: (b.rechnungsnummer || '').trim(),
            zahlungsziel: (b.zahlungsziel || '').trim(),
            begruendung: (b.begruendung || '').trim(),
          };
          const arr = (name) => [].concat(b[name] ?? []);
          const arten = arr('zeileArt');
          const zeilen = arten.map((art, i) => ({
            art,
            belegId: arr('zeileBelegId')[i] || '',
            kontoId: arr('zeileKontoId')[i] || '',
            betrag: (arr('zeileBetrag')[i] || '').trim(),
            position: (arr('zeilePosition')[i] || '').trim(),
            beschreibung: (arr('zeileBeschreibung')[i] || '').trim(),
            grund: (arr('zeileGrund')[i] || '').trim(),
            interessenskonflikt: arr('zeileKonflikt')[i] === 'true',
          }));

          const dateiByIndex = new Map();
          const errors = [];
          if (uploadErr) errors.push(uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Eine Datei darf höchstens 20 MB gross sein.' : 'Fehler beim Datei-Upload.');
          for (const file of req.files || []) {
            const m = /^zeileDatei_(\d+)$/.exec(file.fieldname);
            if (!m) continue;
            const mimetype = detectBelegMimetype(file.buffer);
            if (!mimetype || mimetype !== file.mimetype) {
              errors.push('Jede nachgereichte Datei muss eine PDF-, PNG- oder JPEG-Datei sein.');
              continue;
            }
            const bildFehler = pruefeBelegBild(file.buffer, mimetype);
            if (bildFehler) {
              errors.push(bildFehler);
              continue;
            }
            dateiByIndex.set(Number(m[1]), { buffer: file.buffer, mimetype });
          }

          if (!KK_BETRAG_PATTERN.test(werte.gesamtbetrag)) errors.push('Bitte ein gültiges Abrechnungstotal angeben.');
          else if (betragAusserhalb(werte.gesamtbetrag) === 'zu_hoch') errors.push('Das Abrechnungstotal ist zu hoch (höchstens 9 999 999.99).');
          if (werte.zahlungsziel && zahlungszielFehler(werte.zahlungsziel)) errors.push(zahlungszielFehler(werte.zahlungsziel));
          const kreditor = werte.kreditorId ? getKreditorById(db, werte.kreditorId) : null;
          if (werte.kreditorId && (!kreditor || !istKreditorVollstaendig(db, kreditor))) errors.push('Bitte einen gültigen Kartenherausgeber wählen.');
          if (zeilen.length === 0) errors.push('Mindestens eine Position ist nötig.');
          if (zeilen.length > MAX_ZEILEN) errors.push(`Eine Abrechnung kann höchstens ${MAX_ZEILEN} Positionen haben.`);

          // Nachgereichte Dateien müssen sich öffnen lassen, sonst scheitert erst die Dateiarbeit
          // (500 statt Hinweis im Formular).
          const unlesbareDateien = new Set();
          for (const [i, datei] of dateiByIndex) {
            try {
              await countBelegSeiten(datei.buffer, datei.mimetype);
            } catch {
              unlesbareDateien.add(i);
            }
          }

          const teile = [];
          const verwendeteBelege = new Set();
          let belegKonflikt = false;
          zeilen.forEach((z, i) => {
            const nr = `Position ${i + 1}`;
            if (!ARTEN.has(z.art)) return errors.push(`${nr}: unbekannte Art.`);
            const konto = getKontoById(db, Number(z.kontoId));
            if (!konto || !konto.aktiv) return errors.push(`${nr}: Bitte ein gültiges Konto wählen.`);
            if (!KK_BETRAG_PATTERN.test(z.betrag)) return errors.push(`${nr}: Bitte einen gültigen Betrag angeben.`);
            const betragSigniert = normalisiereBetrag(z.betrag);
            if (Number(betragSigniert) === 0) return errors.push(`${nr}: Betrag darf nicht 0 sein.`);
            const positionsTyp = Number(betragSigniert) < 0 ? 'gutschrift' : 'rechnung';
            if (!kontoErlaubtFuerTyp(konto, positionsTyp)) return errors.push(`${nr}: Dieses Konto kann nicht für ${positionsTyp === 'gutschrift' ? 'Gutschriften' : 'Rechnungen'} verwendet werden.`);
            if (z.position && !POSITION_PATTERN.test(z.position)) return errors.push(`${nr}: Position enthält Zeichen, die nicht gestempelt werden können.`);
            // Bei Beleg-Zeilen ist die Beschreibung schreibgeschützt (kommt vom Beleg) -- dort nicht
            // prüfen, sonst liesse sich ein Altbeleg nie mehr abgleichen.
            if (z.art !== 'beleg' && z.beschreibung && !POSITION_PATTERN.test(z.beschreibung)) return errors.push(`${nr}: Beschreibung enthält Zeichen, die nicht gestempelt werden können.`);
            const teil = {
              konto,
              // Eine Gutschrift hat im Portal immer einen positiven Betrag, die Bedeutung trägt `typ`.
              // Der signierte Wert bleibt für die Summenprüfung und den kk_belege-Eintrag erhalten.
              betrag: Math.abs(Number(betragSigniert)).toFixed(2),
              betragSigniert,
              interessenskonflikt: z.interessenskonflikt,
              position: z.position || null,
              beschreibung: z.beschreibung || null,
              typ: Number(betragSigniert) < 0 ? 'gutschrift' : 'rechnung',
              beleg: null,
              kkBelegId: null,
              nachreichen: null,
              kkEigenbelegGrund: null,
            };
            if (z.art === 'beleg') {
              const beleg = getKkBelegById(db, Number(z.belegId));
              if (!beleg || beleg.kreditkarte_id !== job.kreditkarte_id) return errors.push(`${nr}: Der Beleg gehört nicht zu dieser Karte.`);
              // Inzwischen verworfen/zugeordnet (anderer Tab, andere Person): kein Eingabefehler,
              // sondern ein Konflikt -- 409 wie der Transaktions-Check weiter unten.
              if (beleg.status !== 'offen' || !beleg.pdf_pfad || !existsSync(beleg.pdf_pfad)) {
                belegKonflikt = true;
                return;
              }
              if (verwendeteBelege.has(beleg.id)) return errors.push(`${nr}: Derselbe Beleg ist mehrfach ausgewählt.`);
              verwendeteBelege.add(beleg.id);
              teil.kkBelegId = beleg.id;
              teil.beschreibung = teil.beschreibung || beleg.beschreibung;
              teil.beleg = { buffer: readFileSync(beleg.pdf_pfad), mimetype: 'application/pdf' };
            } else if (z.art === 'nachreichen') {
              const datei = dateiByIndex.get(i);
              if (unlesbareDateien.has(i)) return errors.push(`${nr}: Die Datei kann nicht gelesen werden.`);
              if (!datei) return errors.push(`${nr}: Bitte eine Datei auswählen.`);
              if (!z.beschreibung) return errors.push(`${nr}: Bitte eine Beschreibung angeben.`);
              teil.beleg = datei;
              teil.nachreichen = datei;
            } else if (z.art === 'eigenbeleg') {
              if (!z.grund) return errors.push(`${nr}: Ohne Beleg ist eine Begründung Pflicht.`);
              if (!POSITION_PATTERN.test(z.grund)) return errors.push(`${nr}: Begründung enthält Zeichen, die nicht gestempelt werden können.`);
              teil.kkEigenbelegGrund = z.grund;
            } else {
              teil.kkEigenbelegGrund = 'Gebühr/Zins';
            }
            // Spec §5.2: ohne erfasste Position wird die Beschreibung (des Belegs bzw. der Zeile)
            // übernommen -- nur wenn stempelbar, sonst scheitert später der Stempel.
            if (!teil.position && teil.beschreibung && POSITION_PATTERN.test(teil.beschreibung)) {
              teil.position = teil.beschreibung.slice(0, POSITION_AUS_BESCHREIBUNG_MAX);
            }
            teile.push(teil);
          });

          if (belegKonflikt) {
            return res.status(409).render('error', { message: 'Ein Beleg wurde inzwischen anderweitig verwendet oder verworfen. Bitte die Seite neu laden.' });
          }

          if (errors.length === 0) {
            const summe = teile.reduce((s, t) => s + Number(t.betragSigniert), 0);
            const total = Number(normalisiereBetrag(werte.gesamtbetrag));
            if (Math.abs(summe - total) > 0.005) errors.push(`Die Summe der Positionen (${summe.toFixed(2)}) muss dem Abrechnungstotal (${total.toFixed(2)}) entsprechen.`);
          }
          const hatKonflikt = teile.some((t) => t.interessenskonflikt && konten.some((k) => k.id === t.konto.id));
          if (hatKonflikt && !werte.begruendung) errors.push('Bei einem Interessenskonflikt ist eine Begründung Pflicht.');

          if (errors.length > 0) {
            return await renderSeite(req, res, 400, job, { werte, zeilen, errors });
          }

          // Dateiarbeit vor der Transaktion (siehe aufsplitten.js). Nachgereichte Belege werden
          // zusätzlich als eigene kk_belege-Datei abgelegt, damit sie wie jeder andere Beleg
          // nachvollziehbar bleiben.
          let vorbereitet;
          try {
            for (const teil of teile) {
              if (teil.nachreichen) {
                teil.nachreichDatei = await speichereKkBelegDatei(config, teil.nachreichen.buffer, teil.nachreichen.mimetype);
                angelegteDateien.push(teil.nachreichDatei.pdfPfad, teil.nachreichDatei.thumbnailPfad);
              }
            }
            vorbereitet = await bereiteTeilDateienVor(config, job, teile);
            for (const t of vorbereitet) angelegteDateien.push(t.pdfPfad, t.thumbnailPfad);
          } catch (err) {
            loescheDateienStill(...angelegteDateien);
            // B2: Belegdatei im PDF-Worker vorübergehend nicht erstellbar → Formular mit 503 und Hinweis, nichts gespeichert.
            if (err instanceof PdfWorkerFehler) {
              antworteSpaeterErneut(res, err, 'KK-Abgleich');
              return await renderSeite(req, res, 503, job, { werte, zeilen, errors: [PDF_VORUEBERGEHEND_MELDUNG] });
            }
            throw err;
          }

          const personId = req.currentPerson.churchtools_person_id;
          const total = normalisiereBetrag(werte.gesamtbetrag);
          let ergebnis;
          let parent;
          db.exec('BEGIN');
          try {
            setJobBetrag(db, job.id, total);
            setKkAbrechnungKopfdaten(db, job.id, {
              kreditorId: kreditor?.id ?? job.kreditor_id,
              lieferant: kreditor?.name ?? job.lieferant,
              rechnungsnummer: werte.rechnungsnummer || job.rechnungsnummer,
              zahlungsziel: werte.zahlungsziel || job.zahlungsziel,
            });
            if (!markJobAufgesplittet(db, job.id)) throw new AbgleichKonflikt('Diese Abrechnung wurde inzwischen bereits bearbeitet.');
            parent = { ...job, betrag: total, ...db.prepare('SELECT kreditor_id, lieferant, rechnungsnummer, zahlungsziel FROM jobs WHERE id = ?').get(job.id) };
            ergebnis = erzeugeTeilJobs(db, {
              job: parent,
              teile: vorbereitet,
              konten,
              person: req.currentPerson,
              ip: req.ip,
              begruendung: werte.begruendung,
              fremdKontoModus: 'freigeber1',
              istVertretung: !job.freigabe1_eskaliert_an_admin && istAktiveVertretungFuer(db, personId, job.zugewiesen_an),
            });
            // Aufsteigend sortiert entsprechen die Kind-IDs 1:1 der Reihenfolge von `vorbereitet`.
            const kindIds = alleKindIds(ergebnis);
            if (kindIds.length !== vorbereitet.length) throw new Error('Teil-Job-Anzahl stimmt nicht');
            vorbereitet.forEach((teil, i) => {
              const kindId = kindIds[i];
              if (teil.kkBelegId) {
                if (!ordneKkBelegZu(db, teil.kkBelegId, { kreditkarteId: job.kreditkarte_id, jobId: kindId })) {
                  throw new AbgleichKonflikt('Ein Beleg wurde inzwischen anderweitig verwendet oder verworfen. Bitte die Seite neu laden.');
                }
                logKkBelegEreignis(db, { belegId: teil.kkBelegId, personId, aktion: 'kk_beleg_zugeordnet', kommentar: `Job #${kindId}` });
              } else if (teil.nachreichDatei) {
                const belegId = createKkBeleg(db, {
                  kreditkarteId: job.kreditkarte_id, hochgeladenVon: personId, gekauftVon: personId, quelle: 'abgleich',
                  pdfPfad: teil.nachreichDatei.pdfPfad, thumbnailPfad: teil.nachreichDatei.thumbnailPfad,
                  betrag: teil.betragSigniert, kaufdatum: null, beschreibung: teil.beschreibung, kontoId: teil.konto.id, status: 'zugeordnet',
                });
                db.prepare('UPDATE kk_belege SET zugeordnet_job_id = ?, zugeordnet_am = ? WHERE id = ?').run(kindId, new Date().toISOString(), belegId);
                logKkBelegEreignis(db, { belegId, personId, aktion: 'kk_beleg_zugeordnet', kommentar: `beim Abgleich nachgereicht, Job #${kindId}` });
              }
            });
            const anzahl = (art) => zeilen.filter((z) => z.art === art).length;
            createFreigabe(db, {
              jobId: job.id, personId, rolle: 'kk_abgleich', zeitpunkt: new Date().toISOString(), ip: req.ip, interessenskonflikt: false,
              kommentar: `${zeilen.length} Positionen: ${anzahl('beleg')} Beleg, ${anzahl('nachreichen')} nachgereicht, ${anzahl('eigenbeleg')} ohne Beleg, ${anzahl('gebuehr')} Gebühr/Zins`,
              eskaliertVon: null,
            });
            db.exec('COMMIT');
          } catch (err) {
            db.exec('ROLLBACK');
            loescheDateienStill(...angelegteDateien);
            if (err instanceof AbgleichKonflikt) return res.status(409).render('error', { message: err.message });
            throw err;
          }

          await benachrichtigeNachAufsplitten(db, mailer, config, { job, ergebnis, person: req.currentPerson });
          // Mit dem nachgeladenen Elternjob: der Kartenherausgeber wird oft erst in diesem Formular
          // gewählt (setKkAbrechnungKopfdaten), das vor dem Speichern geladene `job` kennt ihn nicht.
          await pruefeIbanNachKkAbgleich(db, mailer, config, { job: parent, teile: vorbereitet, konten, person: req.currentPerson, ip: req.ip });
          res.redirect('/pool');
        } catch (err) {
          if (err instanceof KreditorFeldKonflikt) return res.status(400).render('error', { message: err.message });
          next(err);
        }
      }));
    });
  });

  return router;
}
