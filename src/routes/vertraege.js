// Vertragsverwaltung (`/vertraege`, docs/vertraege.md): Übersicht, Detail, Anlegen, Bearbeiten, Kündigen, Löschen.
// Zugriff (services/vertraegeZugriff.js): `vertraege_verwalten` sieht und pflegt alles; die verantwortliche Person
// (Eigentümer) sieht nur ihre Verträge und pflegt dort Beschreibung, Kosten, Abo-Angaben, Zahlungsweg und Nutzungsende;
// alle anderen bekommen 403. Ungültige oder unbekannte ID → 404; fremder Vertrag → 403.
// Änderungen landen über die Audit-Trigger (db/securitySchema.js) im Audit-Log.

import { Router } from 'express';
import { listActivePersons, getPersonById } from '../db/personenRepo.js';
import { listKreditkarten, getKreditkarteById } from '../db/kreditkartenRepo.js';
import {
  listKategorien, getKategorie, createVertrag, updateVertrag, getVertrag, deleteVertrag, listVertraege, kuendige, hatEigeneVertraege,
} from '../db/vertraegeRepo.js';
import { kannVerwalten, kannSehen, kannNeuAnlegen, kannLoeschen } from '../services/vertraegeZugriff.js';
import { normalisiereBetrag, zuerichHeute } from '../services/vertraege.js';
import { verweigereOhneBerechtigung } from '../middleware/roles.js';
import multer from 'multer';
import { mitAuditKontext } from '../services/auditContext.js';
import { begrenzeUploadGroesse } from '../middleware/uploadLimit.js';
import { asyncHandler, asyncCallback } from '../middleware/asyncHandler.js';
import { listDokumente, getDokument } from '../db/vertragDokumenteRepo.js';
import { NextcloudFehler } from '../services/nextcloudClient.js';
import {
  MAX_DOKUMENT_BYTES, ladeDokumentHoch, liefereDokument, loescheDokument, loescheAlleDokumente, uebernehmeGeaenderteFassung,
  ordneDateiNeuZu, DokumentFehler,
} from '../services/vertragDokumente.js';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { getSnipeitStatus } from '../db/vertragSnipeitRepo.js';
import { snipeitClientAusConfig, verknuepfeBestehende, legeNeuAn, uebertrage, markiereVeraltet } from '../services/snipeitSync.js';
import { SnipeitFehler } from '../services/snipeitClient.js';

const uploadDokument = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOKUMENT_BYTES, files: 1 } });
const AUSFALL_MELDUNG = 'Nextcloud ist gerade nicht erreichbar, bitte später erneut versuchen.';
const DATEI_GEAENDERT_MELDUNG = 'Die Datei wurde in Nextcloud geändert/verschoben oder gelöscht. Bitte Verwaltung kontaktieren.';

export const INTERVALL_AUSWAHL = [1, 3, 6, 12, 24];
export const KOSTEN_INTERVALLE = { monatlich: 'monatlich', vierteljaehrlich: 'vierteljährlich', halbjaehrlich: 'halbjährlich', jaehrlich: 'jährlich', einmalig: 'einmalig' };
export const VERTRAGSARTEN = { abo: 'Abo', versicherung: 'Versicherung', miete: 'Miete', wartung: 'Wartung', sonstiges: 'Sonstiges' };
export const ZAHLUNGSWEGE = { rechnung: 'Rechnung', lastschrift: 'Lastschrift', firmenkarte: 'Firmenkarte' };
export const SNIPEIT_STATUS_TEXT = {
  anlage_laeuft: 'Anlage läuft', anlage_unklar: 'Anlage unklar (erneut «Neue Lizenz anlegen» gleicht ab)', verknuepft: 'verknüpft',
  veraltet: 'veraltet (im Portal geändert, noch nicht übertragen)', fehler: 'Fehler',
};
const SNIPEIT_FEHLER_TEXT = {
  ausfall: 'Snipe-IT ist nicht erreichbar, bitte später erneut versuchen.',
  abgelehnt: 'Zugriff von Snipe-IT abgelehnt (Token prüfen).',
  ungueltig: 'Snipe-IT hat die Daten abgelehnt.',
  nicht_gefunden: 'Diese Lizenz wurde in Snipe-IT nicht gefunden.',
};
export const STATUS_TEXT = { aktiv: 'aktiv', gekuendigt: 'gekündigt', ausgelaufen: 'ausgelaufen' };

// Felder, die die verantwortliche Person ohne Verwaltungsrecht ändern darf.
const EIGENTUEMER_FELDER = [
  'beschreibung', 'kosten_betrag', 'kosten_intervall', 'produkt', 'lizenzplaetze', 'konto_email', 'verwaltungslink',
  'passwortmanager_ref', 'zahlungsweg', 'kreditkarte_id', 'kostenstelle', 'nutzungsende',
];

const ISO_DATUM = /^\d{4}-\d{2}-\d{2}$/;

function gueltigesDatum(wert) {
  if (!ISO_DATUM.test(wert)) return false;
  const d = new Date(`${wert}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === wert;
}

function text(wert) {
  return String(wert ?? '').trim();
}

// Wandelt den Formularinhalt in Tabellenfelder um. `verwalten`: alle Felder; sonst nur EIGENTUEMER_FELDER (der Rest
// wird ignoriert, auch wenn er mitgeschickt wurde). `bisher`: der gespeicherte Vertrag beim Bearbeiten (eine inzwischen
// deaktivierte Kategorie bzw. Karte darf er behalten). Liefert { felder, errors, werte } (werte = Formularwerte zum
// erneuten Anzeigen).
function leseFormular(db, body, { verwalten, bisher = null }) {
  const errors = [];
  const felder = {};
  const werte = { ...body };

  // --- Felder, die auch der Eigentümer pflegt ---
  felder.beschreibung = text(body.beschreibung);
  try {
    felder.kosten_betrag = normalisiereBetrag(body.kosten_betrag);
  } catch {
    errors.push("Ungültiger Betrag: bitte z. B. 1'200.50 eingeben.");
  }
  const kostenIntervall = text(body.kosten_intervall);
  if (kostenIntervall && !KOSTEN_INTERVALLE[kostenIntervall]) errors.push('Ungültiges Kostenintervall.');
  felder.kosten_intervall = kostenIntervall || null;
  felder.produkt = text(body.produkt);
  const plaetze = text(body.lizenzplaetze);
  if (plaetze && !/^\d{1,6}$/.test(plaetze)) errors.push('Lizenzplätze: bitte eine ganze Zahl eingeben.');
  felder.lizenzplaetze = plaetze ? Number(plaetze) : null;
  const email = text(body.konto_email);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('Konto-E-Mail: bitte eine gültige E-Mail-Adresse eingeben.');
  felder.konto_email = email;
  const link = text(body.verwaltungslink);
  if (link) {
    let ok = false;
    try { ok = ['https:', 'http:'].includes(new URL(link).protocol); } catch { ok = false; }
    if (!ok) errors.push('Verwaltungslink: bitte eine Adresse mit https:// eingeben.');
  }
  felder.verwaltungslink = link;
  felder.passwortmanager_ref = text(body.passwortmanager_ref);
  const zahlungsweg = text(body.zahlungsweg);
  if (zahlungsweg && !ZAHLUNGSWEGE[zahlungsweg]) errors.push('Ungültiger Zahlungsweg.');
  felder.zahlungsweg = zahlungsweg || null;
  felder.kreditkarte_id = null;
  if (zahlungsweg === 'firmenkarte' && text(body.kreditkarte_id)) {
    const karte = /^\d+$/.test(text(body.kreditkarte_id)) ? getKreditkarteById(db, Number(body.kreditkarte_id)) : null;
    if (!karte || (!karte.aktiv && karte.id !== bisher?.kreditkarte_id)) errors.push('Bitte eine gültige Firmenkarte wählen.');
    else felder.kreditkarte_id = karte.id;
  }
  felder.kostenstelle = text(body.kostenstelle);
  const nutzungsende = text(body.nutzungsende);
  if (nutzungsende && !gueltigesDatum(nutzungsende)) errors.push('Nutzungsende: bitte ein gültiges Datum eingeben.');
  felder.nutzungsende = nutzungsende || null;

  if (!verwalten) {
    const nurEigene = Object.fromEntries(EIGENTUEMER_FELDER.map((f) => [f, felder[f]]));
    return { felder: nurEigene, errors, werte };
  }

  // --- Felder nur für die Verwaltung ---
  felder.anbieter = text(body.anbieter);
  if (!felder.anbieter) errors.push('Bitte einen Anbieter angeben.');
  const kategorie = /^\d+$/.test(text(body.kategorie_id)) ? getKategorie(db, Number(body.kategorie_id)) : null;
  if (!kategorie || (!kategorie.aktiv && kategorie.id !== bisher?.kategorie_id)) errors.push('Bitte eine aktive Kategorie wählen.');
  else felder.kategorie_id = kategorie.id;
  const eigentuemer = text(body.eigentuemer_person_id) ? getPersonById(db, text(body.eigentuemer_person_id)) : null;
  if (!eigentuemer || !eigentuemer.aktiv) errors.push('Bitte eine aktive verantwortliche Person wählen.');
  else felder.eigentuemer_person_id = eigentuemer.churchtools_person_id;
  felder.vertragsbeginn = text(body.vertragsbeginn);
  if (!gueltigesDatum(felder.vertragsbeginn)) errors.push('Vertragsbeginn: bitte ein gültiges Datum eingeben.');
  felder.naechster_verlaengerungstermin = text(body.naechster_verlaengerungstermin);
  if (!gueltigesDatum(felder.naechster_verlaengerungstermin)) errors.push('Nächster Verlängerungstermin: bitte ein gültiges Datum eingeben.');
  const intervallRoh = text(body.verlaengerungsintervall_monate) === 'andere' ? text(body.verlaengerungsintervall_andere) : text(body.verlaengerungsintervall_monate);
  const intervall = Number(intervallRoh);
  if (!/^\d{1,3}$/.test(intervallRoh) || intervall < 1 || intervall > 120) errors.push('Verlängerungsintervall: bitte eine ganze Zahl von 1 bis 120 Monaten angeben.');
  else felder.verlaengerungsintervall_monate = intervall;
  const fristRoh = text(body.kuendigungsfrist_tage);
  if (!/^\d{1,4}$/.test(fristRoh) || Number(fristRoh) > 3650) errors.push('Kündigungsfrist: bitte eine ganze Zahl von 0 bis 3650 Tagen angeben.');
  else felder.kuendigungsfrist_tage = Number(fristRoh);
  const art = text(body.vertragsart) || 'sonstiges';
  if (!VERTRAGSARTEN[art]) errors.push('Ungültige Vertragsart.');
  felder.vertragsart = art;
  felder.automatische_verlaengerung = body.automatische_verlaengerung === '1' ? 1 : 0;
  const lizenzAblauf = text(body.lizenz_ablauf);
  if (lizenzAblauf && !gueltigesDatum(lizenzAblauf)) errors.push('Lizenzablauf: bitte ein gültiges Datum eingeben.');
  felder.lizenz_ablauf = lizenzAblauf || null;
  return { felder, errors, werte };
}

// Formularwerte aus einem gespeicherten Vertrag (Bearbeiten).
function werteAusVertrag(v) {
  const werte = {};
  for (const [k, wert] of Object.entries(v)) werte[k] = wert === null || wert === undefined ? '' : String(wert);
  if (!INTERVALL_AUSWAHL.includes(v.verlaengerungsintervall_monate)) {
    werte.verlaengerungsintervall_andere = String(v.verlaengerungsintervall_monate);
    werte.verlaengerungsintervall_monate = 'andere';
  }
  werte.automatische_verlaengerung = v.automatische_verlaengerung ? '1' : '';
  return werte;
}

const NEU_STANDARD = { vertragsart: 'sonstiges', verlaengerungsintervall_monate: '12', kuendigungsfrist_tage: '90', automatische_verlaengerung: '1' };

export function createVertraegeRouter({
  db, config, csrfProtection = (req, res, next) => next(), nextcloudClient = null, snipeitClientFactory = () => snipeitClientAusConfig(db),
}) {
  const router = Router();
  // Snipe-IT-Client nur bei eingeschalteter Anbindung (Admin → Verträge), sonst null.
  const snipeit = () => (getConfigValue(db, 'snipeit_aktiv') === '1' ? snipeitClientFactory() : null);
  const snipeitCtx = { portalBaseUrl: config.publicBaseUrl || '' };
  const ich = (req) => req.currentPerson;
  const verwalten = (req) => kannVerwalten(db, config, ich(req));

  function nichtGefunden(res) {
    return res.status(404).render('error', { message: 'Vertrag nicht gefunden.' });
  }

  // Lädt den Vertrag aus `:id` und prüft die Sicht; schickt sonst 404/403 und liefert null.
  function ladeVertrag(req, res) {
    if (!/^\d+$/.test(req.params.id)) { nichtGefunden(res); return null; }
    const vertrag = getVertrag(db, Number(req.params.id));
    if (!vertrag) { nichtGefunden(res); return null; }
    if (!kannSehen(db, config, ich(req), vertrag)) { verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten'); return null; }
    return vertrag;
  }

  function auswahl(bisher = null) {
    const kategorien = listKategorien(db).filter((k) => k.aktiv || k.id === bisher?.kategorie_id);
    const personen = listActivePersons(db);
    const karten = listKreditkarten(db, { includeInactive: true }).filter((k) => k.aktiv || k.id === bisher?.kreditkarte_id);
    return { kategorien, personen, karten, INTERVALL_AUSWAHL, KOSTEN_INTERVALLE, VERTRAGSARTEN, ZAHLUNGSWEGE };
  }

  function zeigeFormular(res, { status = 200, vertrag = null, werte, errors = [], darfVerwalten }) {
    return res.status(status).render('vertrag-formular', { vertrag, werte, errors, darfVerwalten, ...auswahl(vertrag) });
  }

  // GET /vertraege – Übersicht (Verwaltung: alle, Eigentümer: eigene). Filter: kategorie, status, frist=90.
  router.get('/', (req, res) => {
    const darfVerwalten = verwalten(req);
    const personId = ich(req).churchtools_person_id;
    if (!darfVerwalten && !hatEigeneVertraege(db, personId)) return verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten');
    const filter = {
      kategorie: /^\d+$/.test(req.query.kategorie || '') ? req.query.kategorie : '',
      status: STATUS_TEXT[req.query.status] ? req.query.status : '',
      frist: req.query.frist === '90' ? '90' : '',
    };
    const vertraege = listVertraege(db, {
      eigentuemerId: darfVerwalten ? undefined : personId,
      kategorieId: filter.kategorie ? Number(filter.kategorie) : undefined,
      status: filter.status || undefined,
      fristInTagen: filter.frist ? 90 : undefined,
      heute: zuerichHeute(),
    });
    res.render('vertraege', {
      vertraege, filter, darfVerwalten, kategorien: listKategorien(db), STATUS_TEXT, heute: zuerichHeute(),
      geloescht: req.query.geloescht === '1',
    });
  });

  // GET /vertraege/neu – Formular (nur Verwaltung).
  router.get('/neu', (req, res) => {
    if (!kannNeuAnlegen(db, config, ich(req))) return verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten');
    zeigeFormular(res, { werte: { ...NEU_STANDARD }, darfVerwalten: true });
  });

  // POST /vertraege – anlegen (nur Verwaltung).
  router.post('/', csrfProtection, (req, res) => {
    if (!kannNeuAnlegen(db, config, ich(req))) return verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten');
    const { felder, errors, werte } = leseFormular(db, req.body, { verwalten: true });
    if (errors.length > 0) return zeigeFormular(res, { status: 400, werte, errors, darfVerwalten: true });
    const id = createVertrag(db, felder);
    res.redirect(`/vertraege/${id}`);
  });

  // Detailseite; `errors`/`status` für Rückmeldungen der Dokument-Aktionen (Seite lädt auch bei Nextcloud-Ausfall,
  // die Dokumentliste kommt aus der Datenbank).
  function zeigeDetail(req, res, vertrag, { status = 200, errors = [], meldung = null } = {}) {
    const karte = vertrag.kreditkarte_id ? getKreditkarteById(db, vertrag.kreditkarte_id) : null;
    const gekuendigtVon = vertrag.gekuendigt_von_person_id ? getPersonById(db, vertrag.gekuendigt_von_person_id) : null;
    const darfVerwalten = verwalten(req);
    const snipeitVerknuepfung = getSnipeitStatus(db, vertrag.id);
    // Snipe-IT-Rubrik nur für die Verwaltung, bei eingeschalteter Anbindung und für Abos (oder bestehende Verknüpfung).
    const snipeitSichtbar = darfVerwalten && getConfigValue(db, 'snipeit_aktiv') === '1' && (vertrag.vertragsart === 'abo' || Boolean(snipeitVerknuepfung));
    res.status(status).render('vertrag', {
      vertrag, karte, gekuendigtVon, darfVerwalten,
      snipeit: snipeitSichtbar ? { verknuepfung: snipeitVerknuepfung ?? null, STATUS: SNIPEIT_STATUS_TEXT } : null, STATUS_TEXT, KOSTEN_INTERVALLE, VERTRAGSARTEN, ZAHLUNGSWEGE,
      gespeichert: req.query.gespeichert === '1', gekuendigt: req.query.gekuendigt === '1',
      dokumente: listDokumente(db, vertrag.id), dokumentablage: Boolean(nextcloudClient), errors,
      meldung: meldung ?? ({ hochgeladen: 'Dokument hochgeladen.', geloescht: 'Dokument gelöscht.', uebernommen: 'Geänderte Fassung übernommen.', zugeordnet: 'Datei neu zugeordnet.' }[req.query.dokument]
        || { verknuepft: 'Snipe-IT-Lizenz verknüpft.', neu: 'Snipe-IT: Anlage ausgeführt (Status siehe unten).', uebertragen: 'Snipe-IT: Übertragung ausgeführt (Status siehe unten).' }[req.query.snipeit]
        || null),
    });
  }

  // GET /vertraege/:id – Detail.
  router.get('/:id', (req, res) => {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return;
    zeigeDetail(req, res, vertrag);
  });

  // GET /vertraege/:id/bearbeiten – Formular (Eigentümer: eigene Felder, Verwaltung: alle).
  router.get('/:id/bearbeiten', (req, res) => {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return;
    zeigeFormular(res, { vertrag, werte: werteAusVertrag(vertrag), darfVerwalten: verwalten(req) });
  });

  // POST /vertraege/:id – speichern. Felder ausserhalb der eigenen Befugnis werden ignoriert.
  // Verknüpfte Snipe-IT-Lizenz: Verwaltung überträgt gleich (Fehler blockieren das Speichern nie, sie stehen in der
  // Statuszeile); speichert der Eigentümer oder ist die Anbindung aus, wird die Verknüpfung nur als veraltet markiert.
  router.post('/:id', csrfProtection, asyncHandler(async (req, res) => {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return;
    const darfVerwalten = verwalten(req);
    const { felder, errors, werte } = leseFormular(db, req.body, { verwalten: darfVerwalten, bisher: vertrag });
    if (errors.length > 0) return zeigeFormular(res, { status: 400, vertrag, werte, errors, darfVerwalten });
    updateVertrag(db, vertrag.id, felder);
    if (getSnipeitStatus(db, vertrag.id)?.lizenz_id) {
      const client = darfVerwalten ? snipeit() : null;
      if (client) {
        try { await uebertrage(db, client, vertrag.id, snipeitCtx); } catch { markiereVeraltet(db, vertrag.id); }
      } else {
        markiereVeraltet(db, vertrag.id);
      }
    }
    res.redirect(`/vertraege/${vertrag.id}?gespeichert=1`);
  }));

  // POST /vertraege/:id/kuendigen – Kündigung erfassen (Eigentümer oder Verwaltung); nur aus «aktiv».
  router.post('/:id/kuendigen', csrfProtection, (req, res) => {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return;
    try {
      kuendige(db, vertrag.id, ich(req).churchtools_person_id, new Date().toISOString());
    } catch (err) {
      if (err.message !== 'Vertrag ist nicht aktiv') throw err;
      return res.status(409).render('error', { message: 'Der Vertrag ist nicht aktiv: die Kündigung ist bereits erfasst oder der Vertrag ist ausgelaufen.', hinweisArt: 'warning' });
    }
    res.redirect(`/vertraege/${vertrag.id}?gekuendigt=1`);
  });

  // POST /vertraege/:id/loeschen – Vertrag endgültig löschen (nur Verwaltung, für Fehlerfassungen; der Audit-Trigger
  // sichert den letzten Stand im Audit-Log). Zuerst alle Dokumente in Nextcloud; bleibt eines offen, bleibt der Vertrag.
  router.post('/:id/loeschen', csrfProtection, asyncHandler(async (req, res) => {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return;
    if (!kannLoeschen(db, config, ich(req))) return verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten');
    const hatDokumente = db.prepare('SELECT 1 FROM vertrag_dokumente WHERE vertrag_id = ? LIMIT 1').get(vertrag.id);
    if (hatDokumente) {
      const { offen } = nextcloudClient ? await loescheAlleDokumente(db, nextcloudClient, vertrag.id) : { offen: 1 };
      if (offen > 0) return zeigeDetail(req, res, vertrag, { status: 409, errors: ['Dokumente konnten nicht gelöscht werden, bitte erneut versuchen.'] });
    }
    deleteVertrag(db, vertrag.id);
    res.redirect('/vertraege?geloescht=1');
  }));

  // ---- Snipe-IT (nur `vertraege_verwalten`, geprüft vor jedem Client-Aufruf). Kündigen/Löschen rufen Snipe-IT nie auf. ----

  // Lädt den Vertrag, prüft das Verwaltungsrecht und die eingeschaltete Anbindung; liefert { vertrag, client } oder null.
  function snipeitVorbereitung(req, res) {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return null;
    if (!verwalten(req)) { verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten'); return null; }
    const client = snipeit();
    if (!client) { zeigeDetail(req, res, vertrag, { status: 409, errors: ['Die Snipe-IT-Anbindung ist nicht eingeschaltet (Admin → Verträge).'] }); return null; }
    return { vertrag, client };
  }

  function snipeitFehlerAnzeigen(req, res, vertrag, err) {
    if (!(err instanceof SnipeitFehler)) throw err;
    const status = err.code === 'ausfall' ? 503 : 400;
    return zeigeDetail(req, res, vertrag, { status, errors: [SNIPEIT_FEHLER_TEXT[err.code] || 'Snipe-IT-Fehler.'] });
  }

  // POST /vertraege/:id/snipeit/verknuepfen – vorhandene Lizenz (Feld lizenz_id) verknüpfen, ohne sie zu ändern.
  router.post('/:id/snipeit/verknuepfen', csrfProtection, asyncHandler(async (req, res) => {
    const vorbereitet = snipeitVorbereitung(req, res);
    if (!vorbereitet) return;
    const { vertrag, client } = vorbereitet;
    const lizenzId = String(req.body.lizenz_id ?? '').trim();
    if (!/^\d{1,10}$/.test(lizenzId) || Number(lizenzId) < 1) return zeigeDetail(req, res, vertrag, { status: 400, errors: ['Bitte die Lizenz-Nummer aus Snipe-IT als ganze Zahl angeben.'] });
    try {
      await verknuepfeBestehende(db, client, vertrag.id, Number(lizenzId), ich(req).churchtools_person_id);
    } catch (err) {
      if (err.message === 'Lizenz ist bereits mit einem anderen Vertrag verknüpft') {
        return zeigeDetail(req, res, vertrag, { status: 409, errors: ['Diese Lizenz ist bereits mit einem anderen Vertrag verknüpft.'] });
      }
      return snipeitFehlerAnzeigen(req, res, vertrag, err);
    }
    res.redirect(`/vertraege/${vertrag.id}?snipeit=verknuepft`);
  }));

  // POST /vertraege/:id/snipeit/neu – Lizenz anlegen (gleicht zuerst ab, legt nie doppelt an). Ergebnis in der Statuszeile.
  router.post('/:id/snipeit/neu', csrfProtection, asyncHandler(async (req, res) => {
    const vorbereitet = snipeitVorbereitung(req, res);
    if (!vorbereitet) return;
    const { vertrag, client } = vorbereitet;
    if (getSnipeitStatus(db, vertrag.id)?.lizenz_id) return zeigeDetail(req, res, vertrag, { status: 409, errors: ['Der Vertrag ist bereits mit einer Lizenz verknüpft.'] });
    await legeNeuAn(db, client, vertrag.id, ich(req).churchtools_person_id, snipeitCtx);
    res.redirect(`/vertraege/${vertrag.id}?snipeit=neu`);
  }));

  // POST /vertraege/:id/snipeit/uebertragen – Stammdaten erneut auf die verknüpfte Lizenz schreiben.
  router.post('/:id/snipeit/uebertragen', csrfProtection, asyncHandler(async (req, res) => {
    const vorbereitet = snipeitVorbereitung(req, res);
    if (!vorbereitet) return;
    const { vertrag, client } = vorbereitet;
    if (!getSnipeitStatus(db, vertrag.id)?.lizenz_id) return zeigeDetail(req, res, vertrag, { status: 409, errors: ['Der Vertrag ist mit keiner Snipe-IT-Lizenz verknüpft.'] });
    await uebertrage(db, client, vertrag.id, snipeitCtx);
    res.redirect(`/vertraege/${vertrag.id}?snipeit=uebertragen`);
  }));

  // ---- Dokumente (Nextcloud). Zugriff wie beim Vertrag, geprüft vor jedem Nextcloud-Aufruf. ----

  // Lädt Vertrag und Dokument (muss zum Vertrag gehören); schickt sonst 404/403.
  function ladeDokument(req, res) {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return null;
    const dok = /^\d+$/.test(req.params.docId) ? getDokument(db, Number(req.params.docId)) : null;
    if (!dok || dok.vertrag_id !== vertrag.id || dok.status === 'ausstehend') {
      res.status(404).render('error', { message: 'Dokument nicht gefunden.' });
      return null;
    }
    return { vertrag, dok };
  }

  function ausfallOderFehler(err) {
    return err instanceof NextcloudFehler || (err instanceof DokumentFehler && err.code === 'ausfall');
  }

  // POST /vertraege/:id/dokumente – PDF/JPG/PNG hochladen (Feld `datei`, höchstens 20 MB).
  router.post('/:id/dokumente', (req, res, next) => {
    const vertrag = ladeVertrag(req, res);
    if (!vertrag) return;
    mitAuditKontext(begrenzeUploadGroesse(uploadDokument.single('datei')))(req, res, (uploadErr) => {
      csrfProtection(req, res, asyncCallback(next, async (csrfErr) => {
        if (csrfErr) return next(csrfErr);
        try {
          if (!nextcloudClient) return zeigeDetail(req, res, vertrag, { status: 409, errors: ['Die Dokumentablage ist nicht eingerichtet.'] });
          if (uploadErr) {
            const text = uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Die Datei darf höchstens 20 MB gross sein.' : 'Fehler beim Datei-Upload.';
            return zeigeDetail(req, res, vertrag, { status: 400, errors: [text] });
          }
          if (!req.file) return zeigeDetail(req, res, vertrag, { status: 400, errors: ['Bitte eine Datei auswählen.'] });
          try {
            await ladeDokumentHoch(db, nextcloudClient, { vertrag, datei: req.file, personId: ich(req).churchtools_person_id });
          } catch (err) {
            if (ausfallOderFehler(err)) return zeigeDetail(req, res, vertrag, { status: 503, errors: [AUSFALL_MELDUNG] });
            if (/höchstens 20 MB|PDF, JPG oder PNG/.test(err.message)) return zeigeDetail(req, res, vertrag, { status: 400, errors: [err.message] });
            throw err;
          }
          res.redirect(`/vertraege/${vertrag.id}?dokument=hochgeladen`);
        } catch (err) {
          next(err);
        }
      }));
    });
  });

  // GET /vertraege/:id/dokumente/:docId – Datei ausliefern (nur bei stimmender Prüfsumme).
  router.get('/:id/dokumente/:docId', asyncHandler(async (req, res) => {
    const geladen = ladeDokument(req, res);
    if (!geladen) return;
    if (!nextcloudClient) return res.status(409).render('error', { message: 'Die Dokumentablage ist nicht eingerichtet.', hinweisArt: 'warning' });
    let datei;
    try {
      datei = await liefereDokument(db, nextcloudClient, geladen.dok.id);
    } catch (err) {
      if (err instanceof DokumentFehler && err.code !== 'ausfall') return res.status(409).render('error', { message: DATEI_GEAENDERT_MELDUNG, hinweisArt: 'warning' });
      if (ausfallOderFehler(err)) return res.status(503).render('error', { message: AUSFALL_MELDUNG, hinweisArt: 'warning' });
      throw err;
    }
    res.setHeader('Content-Type', datei.mime);
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(datei.dateiname)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(datei.buffer);
  }));

  // POST /vertraege/:id/dokumente/:docId/loeschen – Datei in Nextcloud löschen, erst danach die Zeile.
  router.post('/:id/dokumente/:docId/loeschen', csrfProtection, asyncHandler(async (req, res) => {
    const geladen = ladeDokument(req, res);
    if (!geladen) return;
    if (!nextcloudClient) return zeigeDetail(req, res, geladen.vertrag, { status: 409, errors: ['Die Dokumentablage ist nicht eingerichtet.'] });
    const { geloescht } = await loescheDokument(db, nextcloudClient, geladen.dok.id);
    if (!geloescht) return zeigeDetail(req, res, geladen.vertrag, { status: 503, errors: [`${AUSFALL_MELDUNG} Die Löschung bleibt vorgemerkt.`] });
    res.redirect(`/vertraege/${geladen.vertrag.id}?dokument=geloescht`);
  }));

  // POST /vertraege/:id/dokumente/:docId/uebernehmen – extern geänderte Fassung als Original übernehmen (nur Verwaltung).
  router.post('/:id/dokumente/:docId/uebernehmen', csrfProtection, asyncHandler(async (req, res) => {
    const geladen = ladeDokument(req, res);
    if (!geladen) return;
    if (!verwalten(req)) return verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten');
    if (!nextcloudClient) return zeigeDetail(req, res, geladen.vertrag, { status: 409, errors: ['Die Dokumentablage ist nicht eingerichtet.'] });
    try {
      await uebernehmeGeaenderteFassung(db, nextcloudClient, geladen.dok.id);
    } catch (err) {
      if (ausfallOderFehler(err) && err.code !== 'nicht_gefunden') return zeigeDetail(req, res, geladen.vertrag, { status: 503, errors: [AUSFALL_MELDUNG] });
      return zeigeDetail(req, res, geladen.vertrag, { status: 400, errors: [err.code === 'nicht_gefunden' ? 'Die Datei fehlt in Nextcloud. Bitte neu zuordnen.' : err.message] });
    }
    res.redirect(`/vertraege/${geladen.vertrag.id}?dokument=uebernommen`);
  }));

  // POST /vertraege/:id/dokumente/:docId/neu-zuordnen – verschobene Datei im Vertragsordner zuordnen (nur Verwaltung, Feld `pfad`).
  router.post('/:id/dokumente/:docId/neu-zuordnen', csrfProtection, asyncHandler(async (req, res) => {
    const geladen = ladeDokument(req, res);
    if (!geladen) return;
    if (!verwalten(req)) return verweigereOhneBerechtigung(req, res, 'fehlendes_recht', 'vertraege_verwalten');
    if (!nextcloudClient) return zeigeDetail(req, res, geladen.vertrag, { status: 409, errors: ['Die Dokumentablage ist nicht eingerichtet.'] });
    try {
      await ordneDateiNeuZu(db, nextcloudClient, geladen.dok.id, String(req.body.pfad ?? '').trim());
    } catch (err) {
      if (err instanceof NextcloudFehler && err.code !== 'nicht_gefunden') return zeigeDetail(req, res, geladen.vertrag, { status: 503, errors: [AUSFALL_MELDUNG] });
      return zeigeDetail(req, res, geladen.vertrag, { status: 400, errors: [err.code === 'nicht_gefunden' ? 'Datei in Nextcloud nicht gefunden.' : err.message] });
    }
    res.redirect(`/vertraege/${geladen.vertrag.id}?dokument=zugeordnet`);
  }));

  return router;
}
