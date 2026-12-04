// Admin → Export-Übersicht (`/admin/export`, docs/admin-bereich.md): zeigt, wo ein freigegebener Beleg auf dem Weg
// Portal → n8n → Archiv/Bexio steht, und findet jeden Beleg unabhängig vom Status wieder.
//
// Splitgruppen (Stufe `gruppe`): Der Elternbeleg wird erst abholbereit, wenn alle Teile abgeschlossen sind und das Portal das
// gemeinsame Gruppen-PDF erzeugt hat (services/splitGruppenExport.js). Bis dahin stand die Gruppe nirgends; jetzt erscheint sie
// mit dem Grund (Teile offen, Teil abgelehnt, Altfall, Zeitstempeldienst fehlt, Erzeugung fehlgeschlagen).
//
// Drei Stufen nach der letzten Freigabe (Vertrag mit n8n: docs/n8n-schnittstelle.md):
//   abholung – abgeschlossen (bzw. fertige Splitgruppe), von n8n noch nicht abgeholt; dieselbe Menge, die die
//              Statusprüfung "Archivübergabe" zählt (services/statusPruefungen.js). Grund je Beleg: Zeitstempel fehlt,
//              Export gesperrt (Altfall), von n8n abgerufen aber nicht bestätigt, nie abgerufen.
//   archiv   – abgeholt, aber ohne Archivquittung (wie GET /api/n8n/jobs/archivierung-ausstehend).
//   bexio    – Exportnachweis vorhanden, aber ohne Bexio-Versandquittung (wie GET /api/n8n/jobs/bexio-versand-ausstehend).
// Rein lesend: nichts hier setzt fetched_by_n8n_at oder einen Status.

import { getConfigValue } from '../db/adminConfigRepo.js';
import { getJobById, listSplitKinder, pruefeSplitGruppenVollstaendigkeit } from '../db/jobsRepo.js';
import { getKontoById } from '../db/kontenRepo.js';
import { getPersonById } from '../db/personenRepo.js';
import { exportNachweis, bereiteGruppenSnapshotVor } from './exportSnapshot.js';
import { bexioVersandFuerAnzeige } from './bexioVersand.js';
import { belegName } from './belegName.js';
import { zeitpunktAnzeige } from './auditLog.js';
import { grenze } from './statusPruefungen.js';

const H = 60 * 60 * 1000;
const TAG = 24 * H;

export const STUFE_LABEL = {
  gruppe: 'Splitgruppe nicht fertig',
  abholung: 'Wartet auf Abholung',
  archiv: 'Archivquittung fehlt',
  bexio: 'Bexio-Quittung fehlt',
};
export const STUFEN = Object.keys(STUFE_LABEL);

// Anzeigename je Job-Status (alle Status, nicht nur die laufenden).
export const STATUS_ANZEIGE = {
  unzugewiesen: 'Pool',
  zugewiesen: 'Kontierung / Freigabe 1',
  freigabe2: 'Freigabe 2',
  abgeschlossen: 'Abgeschlossen, wartet auf Abholung',
  abgeholt: 'Von n8n abgeholt',
  archiviert: 'Archiviert',
  abgelehnt: 'Abgelehnt',
  aufgesplittet: 'Aufgesplittet',
  geloescht: 'Gelöscht',
  kenntnisnahme: 'Wartet auf Kenntnisnahme',
};
// Status, deren Vorgang unter /admin/vorgaenge/:id bearbeitet werden kann (vgl. LAUFENDE_STATUS).
const LAUFEND = new Set(['unzugewiesen', 'zugewiesen', 'freigabe2', 'abgelehnt', 'kenntnisnahme']);

const MAX_TREFFER = 50;

function artVon(job) {
  if (job.typ === 'rapport') return 'Rapport';
  if (job.status === 'aufgesplittet' || job.gruppe_pdf_pfad) return 'Splitgruppe';
  if (job.quelle === 'spesen') return 'Spesen';
  return job.typ === 'gutschrift' ? 'Gutschrift' : 'Rechnung';
}

function personName(db, id) {
  const p = id ? getPersonById(db, id) : null;
  return p ? `${p.vorname} ${p.nachname}` : null;
}

// Gegenüber: Lieferant (bzw. QR-Empfänger/Absender), bei Spesen die einreichende Person.
function gegenueber(db, job) {
  if (job.quelle === 'spesen') return personName(db, job.eingereicht_von) || '—';
  return job.lieferant || job.qr_creditor_name || job.absender || '—';
}

function istGruppe(job) {
  return job.status === 'aufgesplittet' || Boolean(job.gruppe_pdf_pfad);
}

// Zeitpunkt, ab dem der Beleg abholbereit war (gleiche Regel wie die Statusprüfung "Archivübergabe").
function bereitSeit(db, job) {
  if (!istGruppe(job)) return job.abgeschlossen_am || job.eingang_am;
  if (job.gruppe_zeitstempel_gesetzt_am) return job.gruppe_zeitstempel_gesetzt_am;
  const row = db.prepare('SELECT MAX(abgeschlossen_am) AS z FROM jobs WHERE aufgesplittet_von = ?').get(job.id);
  return row?.z || job.eingang_am;
}

// Warum n8n einen abholbereiten Beleg (noch) nicht bekommt bzw. nicht bestätigt hat.
// @returns {{art: 'zeitstempel'|'gesperrt'|'abgerufen'|'nie_abgerufen', text: string}}
function abholGrund(db, job) {
  const tsaAktiv = Boolean(getConfigValue(db, 'zeitstempel_tsa_url'));
  const gesetzt = istGruppe(job) ? job.gruppe_zeitstempel_gesetzt_am : job.zeitstempel_gesetzt_am;
  if (!gesetzt && (tsaAktiv || job.zeitstempel_erforderlich)) {
    return { art: 'zeitstempel', text: 'Der Zeitstempel fehlt noch. n8n bekommt den Beleg erst, wenn er gesetzt ist (Admin → Betrieb → Status, Prüfung "Zeitstempel").' };
  }
  let nachweis;
  try { nachweis = exportNachweis(db, job); } catch { nachweis = null; }
  if (nachweis && !nachweis.exportierbar) {
    return { art: 'gesperrt', text: `Export gesperrt: ${nachweis.grund || 'kein belastbarer Freigabenachweis'} Eine Entscheidung ist unter Admin → Altfälle nötig.` };
  }
  if (job.fetched_by_n8n_at) {
    return { art: 'abgerufen', text: `n8n hat den Beleg zuletzt am ${zeitpunktAnzeige(job.fetched_by_n8n_at)} abgerufen, aber weder Archivierung noch Abholung bestätigt. Der n8n-Ablauf ist vermutlich danach abgebrochen; die Ausführungen in n8n prüfen.` };
  }
  return { art: 'nie_abgerufen', text: 'n8n hat den Beleg noch nie abgerufen. Läuft der Export-Workflow in n8n?' };
}

// Letzte Fehlermeldung des Nachhol-Jobs für diese Gruppe (cron_log.details, siehe runSplitGruppenNachholenJob) oder null.
function letzterGruppenFehler(db, parentId) {
  const row = db.prepare("SELECT details, beendet_am FROM cron_log WHERE job = 'split-gruppen-nachholen' AND beendet_am IS NOT NULL ORDER BY id DESC LIMIT 1").get();
  const treffer = row?.details?.match(new RegExp(`#${parentId}: ([^|]+)`));
  return treffer ? { text: treffer[1].trim(), am: row.beendet_am } : null;
}

/**
 * Warum eine Splitgruppe (Elternbeleg 'aufgesplittet' ohne Gruppen-PDF) noch nicht abholbereit ist.
 * Spiegelt die Prüfreihenfolge von pruefeUndFinalisiereSplitGruppe, aber rein lesend.
 * @returns {{art: string, text: string, vollstaendig: boolean, seit: string|null, teile: object[]}}
 */
export function splitGruppenGrund(db, parent) {
  const { vollstaendig, blockiert, kinder } = pruefeSplitGruppenVollstaendigkeit(db, parent.id);
  const teile = kinder.map((k) => ({ id: k.id, status: k.status, statusLabel: STATUS_ANZEIGE[k.status] || k.status, laufend: LAUFEND.has(k.status) }));
  const seit = vollstaendig ? kinder.map((k) => k.abgeschlossen_am).filter(Boolean).sort().at(-1) || null : null;
  const basis = { vollstaendig, seit, teile };
  if (kinder.length === 0) {
    return { ...basis, art: 'leer', text: 'Alle Teilbelege sind gelöscht. Diese Gruppe wird nie exportiert.' };
  }
  if (blockiert) {
    const abgelehnt = teile.filter((t) => t.status === 'abgelehnt').map((t) => `#${t.id}`).join(', ');
    return { ...basis, art: 'abgelehnt', text: `Teil ${abgelehnt} wurde abgelehnt. Die ganze Gruppe wartet, bis der Teil überarbeitet oder gelöscht ist (Admin → Abgelehnte Rechnungen).` };
  }
  if (!vollstaendig) {
    const fertig = teile.filter((t) => t.status === 'abgeschlossen').length;
    const offen = teile.filter((t) => t.status !== 'abgeschlossen').map((t) => `#${t.id} (${t.statusLabel})`).join(', ');
    return { ...basis, art: 'teile_offen', text: `${fertig} von ${teile.length} Teilen abgeschlossen. Noch offen: ${offen}. Exportiert wird erst, wenn alle Teile freigegeben sind.` };
  }
  const tsaAktiv = Boolean(getConfigValue(db, 'zeitstempel_tsa_url'));
  if (!tsaAktiv && (parent.zeitstempel_erforderlich || kinder.some((k) => k.zeitstempel_erforderlich))) {
    return { ...basis, art: 'zeitstempel', text: 'Der Zeitstempel ist für diese Gruppe Pflicht, aber es ist kein Zeitstempeldienst eingerichtet (Admin → Zeitstempel).' };
  }
  let nachpruefung = null;
  try { nachpruefung = bereiteGruppenSnapshotVor(db, parent, kinder).nachpruefung || null; } catch { nachpruefung = null; }
  if (nachpruefung) {
    return { ...basis, art: 'gesperrt', text: `Export gesperrt: ${nachpruefung} Eine Entscheidung ist unter Admin → Altfälle nötig.` };
  }
  const fehler = letzterGruppenFehler(db, parent.id);
  const fehlerText = fehler ? ` Letzter Fehler (${zeitpunktAnzeige(fehler.am)}): ${fehler.text}` : ' Der letzte Fehler steht im Server-Log bzw. unter Admin → Geplante Jobs.';
  return { ...basis, art: 'erzeugung', text: `Alle Teile sind abgeschlossen, aber das gemeinsame Gruppen-PDF ist noch nicht erzeugt. Der Job «split-gruppen-nachholen» versucht es alle 15 Minuten.${fehlerText}` };
}

function ampel(db, seitIso, jetzt) {
  const t = Date.parse(seitIso);
  if (!Number.isFinite(t)) return 'ok';
  if (jetzt - t > grenze(db, 'status_archiv_fehler_tage') * TAG) return 'fehler';
  if (jetzt - t > grenze(db, 'status_archiv_warnung_stunden') * H) return 'warnung';
  return 'ok';
}

// Gemeinsame Felder für Liste und Suche.
function grunddaten(db, job) {
  return {
    id: job.id,
    name: belegName(job),
    art: artVon(job),
    status: job.status,
    statusLabel: STATUS_ANZEIGE[job.status] || job.status,
    gegenueber: gegenueber(db, job),
    rechnungsnummer: job.rechnungsnummer || null,
    betrag: job.betrag || job.qr_betrag || null,
    eingangAm: job.eingang_am,
  };
}

/**
 * Alle Belege, die nach der letzten Freigabe auf n8n warten (Stufen siehe Kopfkommentar), ältester zuerst.
 * @param {{stufe?: string, jetzt?: number}} [optionen] `stufe` filtert auf eine Stufe
 * @returns {{eintraege: object[], zaehler: {gruppe: number, abholung: number, archiv: number, bexio: number}}}
 */
export function listOffeneUebergaben(db, { stufe = '', jetzt = Date.now() } = {}) {
  const proJob = new Map();
  const merke = (job, s, extra = {}) => {
    if (!proJob.has(job.id)) proJob.set(job.id, { job, stufen: [], hinweise: [], ...extra });
    const e = proJob.get(job.id);
    e.stufen.push(s);
    Object.assign(e, extra);
  };

  // Splitgruppen ohne Gruppen-PDF. Eine Gruppe, deren Teile noch normal in Arbeit sind, bleibt neutral; eine fertige oder
  // durch eine Ablehnung blockierte Gruppe wird nach denselben Grenzen gelb/rot wie ein nicht abgeholter Beleg.
  const gruppenOhnePdf = db.prepare(`SELECT * FROM jobs WHERE status = 'aufgesplittet' AND aufgesplittet_von IS NULL
      AND gruppe_pdf_pfad IS NULL AND COALESCE(typ, '') <> 'rapport'`).all();
  for (const parent of gruppenOhnePdf) {
    const grund = splitGruppenGrund(db, parent);
    const seit = grund.seit || parent.eingang_am;
    const bewerten = grund.vollstaendig || grund.art === 'abgelehnt' || grund.art === 'leer';
    merke(parent, 'gruppe', { seit, grund, ampel: bewerten ? ampel(db, seit, jetzt) : 'ok' });
  }

  const abholbereit = db.prepare(`SELECT * FROM jobs WHERE aufgesplittet_von IS NULL AND COALESCE(typ, '') <> 'rapport' AND (
      status = 'abgeschlossen'
      OR (status = 'aufgesplittet' AND gruppe_pdf_pfad IS NOT NULL AND gruppe_abgeholt_am IS NULL))`).all();
  for (const job of abholbereit) {
    const seit = bereitSeit(db, job);
    merke(job, 'abholung', { seit, grund: abholGrund(db, job), ampel: ampel(db, seit, jetzt) });
  }

  const ohneArchiv = db.prepare(`SELECT j.* FROM jobs j
    WHERE j.aufgesplittet_von IS NULL AND COALESCE(j.typ, '') <> 'rapport'
      AND (j.status IN ('abgeholt', 'archiviert') OR (j.status = 'aufgesplittet' AND j.gruppe_abgeholt_am IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM export_nachweise e JOIN archiv_quittungen q ON q.export_id = e.id WHERE e.job_id = j.id)`).all();
  for (const job of ohneArchiv) merke(job, 'archiv');

  const ohneBexio = db.prepare(`SELECT j.*, e.erstellt_am AS export_erstellt_am FROM jobs j
    JOIN export_nachweise e ON e.job_id = j.id
    WHERE j.aufgesplittet_von IS NULL AND COALESCE(j.typ, '') <> 'rapport'
      AND NOT EXISTS (SELECT 1 FROM bexio_versand b WHERE b.job_id = j.id)`).all();
  for (const job of ohneBexio) merke(job, 'bexio', { exportErstelltAm: job.export_erstellt_am });

  const zaehler = { gruppe: 0, abholung: 0, archiv: 0, bexio: 0 };
  const eintraege = [];
  for (const e of proJob.values()) {
    for (const s of e.stufen) zaehler[s] += 1;
    if (stufe && !e.stufen.includes(stufe)) continue;
    const seit = e.seit || e.exportErstelltAm || e.job.abgeschlossen_am || e.job.eingang_am;
    eintraege.push({
      ...grunddaten(db, e.job),
      stufen: e.stufen,
      stufenLabel: e.stufen.map((s) => STUFE_LABEL[s]),
      seit,
      grund: e.grund || null,
      ampel: e.ampel || 'ok',
      abgerufenAm: e.job.fetched_by_n8n_at || null,
    });
  }
  eintraege.sort((a, b) => String(a.seit).localeCompare(String(b.seit)) || a.id - b.id);
  return { eintraege, zaehler };
}

function escapeLike(text) {
  return text.replace(/[\\%_]/g, (m) => `\\${m}`);
}

// Betrag aus einer Sucheingabe ("1'234.50", "1234,5", "CHF 89.-") oder null.
function alsBetrag(text) {
  const roh = text.replace(/^chf\s*/i, '').replace(/[’'\s]/g, '').replace(/\.-$/, '').replace(',', '.');
  return /^\d+(\.\d{1,2})?$/.test(roh) ? Number(roh) : null;
}

/**
 * Sucht Belege in jedem Status: "#123"/"123" = Belegnummer; sonst Lieferant, Absender, QR-Empfänger, Rechnungsnummer,
 * Dateiname, Beschreibung und – bei einer Zahl – der Betrag. Neueste zuerst, höchstens 50 Treffer.
 * @returns {{treffer: object[], begrenzt: boolean}}
 */
export function sucheBelege(db, suchbegriff) {
  const q = String(suchbegriff ?? '').trim().slice(0, 200);
  if (!q) return { treffer: [], begrenzt: false };
  const bedingungen = [];
  const params = [];
  const nummer = q.match(/^#?(\d{1,9})$/);
  if (nummer) {
    bedingungen.push('id = ?');
    params.push(Number(nummer[1]));
  }
  const muster = `%${escapeLike(q)}%`;
  const felder = ['lieferant', 'absender', 'qr_creditor_name', 'rechnungsnummer', 'dateiname', 'pdf_dateiname', 'beschreibung'];
  bedingungen.push(...felder.map((f) => `${f} LIKE ? ESCAPE '\\'`));
  params.push(...felder.map(() => muster));
  const betrag = alsBetrag(q);
  if (betrag !== null) {
    // betrag/qr_betrag sind TEXT; als Zahl vergleichen, damit "89.5" auch "89.50" trifft.
    bedingungen.push("(betrag IS NOT NULL AND betrag <> '' AND ABS(CAST(betrag AS REAL) - ?) < 0.005)");
    bedingungen.push("(qr_betrag IS NOT NULL AND qr_betrag <> '' AND ABS(CAST(qr_betrag AS REAL) - ?) < 0.005)");
    params.push(betrag, betrag);
  }
  const rows = db.prepare(`SELECT * FROM jobs WHERE ${bedingungen.join(' OR ')} ORDER BY eingang_am DESC, id DESC LIMIT ?`)
    .all(...params, MAX_TREFFER + 1);
  return {
    treffer: rows.slice(0, MAX_TREFFER).map((job) => ({ ...grunddaten(db, job), teilVon: job.aufgesplittet_von || null })),
    begrenzt: rows.length > MAX_TREFFER,
  };
}

/**
 * Export-Verlauf eines Belegs (jeder Status). Bei einem Teilbeleg einer Splitgruppe läuft der Export über den
 * Elternbeleg; dessen Daten werden gezeigt und `teilVon` gesetzt.
 * @returns {object|null} null, wenn es den Beleg nicht gibt
 */
export function exportVerlauf(db, jobId) {
  const job = getJobById(db, jobId);
  if (!job) return null;
  const exportJob = job.aufgesplittet_von ? getJobById(db, job.aufgesplittet_von) || job : job;
  const konto = job.konto_id ? getKontoById(db, job.konto_id) : null;
  const nachweisZeile = db.prepare('SELECT id, erstellt_am FROM export_nachweise WHERE job_id = ?').get(exportJob.id) || null;
  const archiv = nachweisZeile
    ? db.prepare('SELECT dokument_id, bestaetigt_am FROM archiv_quittungen WHERE export_id = ?').get(nachweisZeile.id) || null
    : null;
  const bexio = bexioVersandFuerAnzeige(db, exportJob) || [];
  const offen = listOffeneUebergaben(db).eintraege.find((e) => e.id === exportJob.id) || null;
  const gruppe = istGruppe(exportJob);
  const kinder = gruppe ? listSplitKinder(db, exportJob.id).map((k) => ({ id: k.id, status: k.status, statusLabel: STATUS_ANZEIGE[k.status] || k.status, betrag: k.betrag, laufend: LAUFEND.has(k.status) })) : [];

  // Zeitleiste des Exportwegs; fehlende Schritte bleiben mit null stehen, damit sichtbar ist, wo es hängt.
  const schritte = [
    { label: 'Eingang im Portal', am: job.eingang_am },
    { label: 'Letzte Freigabe (abgeschlossen)', am: gruppe ? bereitSeit(db, exportJob) : exportJob.abgeschlossen_am },
    { label: 'Zeitstempel gesetzt', am: gruppe ? exportJob.gruppe_zeitstempel_gesetzt_am : exportJob.zeitstempel_gesetzt_am },
    { label: 'Von n8n abgerufen (zuletzt)', am: exportJob.fetched_by_n8n_at },
    { label: 'Exportnachweis erstellt', am: nachweisZeile?.erstellt_am ?? null },
    { label: 'Abholung bestätigt', am: gruppe ? exportJob.gruppe_abgeholt_am : (['abgeholt', 'archiviert'].includes(exportJob.status) ? 'ja (Zeitpunkt nicht erfasst)' : null) },
    { label: 'Archivquittung', am: archiv?.bestaetigt_am ?? null, detail: archiv ? `Dokument ${archiv.dokument_id}` : null },
    { label: 'Bexio-Versand', am: bexio.at(-1)?.gesendet_am ?? null, detail: bexio.length ? bexio.map((b) => b.empfaenger).join(', ') : null },
  ];

  return {
    ...grunddaten(db, job),
    kontoLabel: konto ? `${konto.kontonummer} ${konto.bezeichnung}` : '—',
    zahlungsziel: job.zahlungsziel || null,
    teilVon: job.aufgesplittet_von || null,
    exportId: exportJob.id,
    laufend: LAUFEND.has(job.status),
    eingereichtVon: personName(db, job.eingereicht_von),
    schritte,
    bexioVersand: bexio.map((b) => ({ empfaenger: b.empfaenger, gesendetAm: b.gesendet_am, gemeldetAm: b.gemeldet_am, smtpAntwort: b.smtp_antwort })),
    offen: offen ? { stufenLabel: offen.stufenLabel, grund: offen.grund, ampel: offen.ampel, stufen: offen.stufen } : null,
    kinder,
  };
}
