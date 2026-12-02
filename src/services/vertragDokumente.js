// Vertragsdokumente in Nextcloud (docs/vertraege.md): Hochladen, Ausliefern mit Prüfsummenkontrolle, Löschen und
// Bereinigen. Datenbank und WebDAV haben keine gemeinsame Transaktion; deshalb gilt immer die Reihenfolge
// «Zeile reservieren → Datei schreiben → Zeile aktivieren» bzw. «Löschung markieren → Datei löschen → Zeile entfernen».
// Ein Abbruch hinterlässt so eine sichtbare, bereinigbare Zeile ('ausstehend' / 'loeschung_offen'), nie eine unbekannte
// Datei. Inhalte mit abweichender Prüfsumme werden nie ausgeliefert.

import { createHash, randomUUID } from 'node:crypto';
import { detectBelegMimetype } from './belegAnhaengen.js';
import { NextcloudFehler, sichererRelPfad } from './nextcloudClient.js';
import {
  reserviereDokument, markiereAktiv, markiereLoeschungOffen, entferneZeile, getDokument, listAlleDokumenteDesVertrags,
  listOffeneBereinigungen, aktualisiereNachweis, aktualisiereEtag, setzePruefHinweis, ordnePfadNeuZu, vertragsOrdner,
} from '../db/vertragDokumenteRepo.js';

export const MAX_DOKUMENT_BYTES = 20 * 1024 * 1024;
const ENDUNG = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const BEREINIGEN_NACH_MINUTEN = 60;

// code: 'fehlt' (Datei in Nextcloud weg) | 'geaendert' (Inhalt weicht von der Prüfsumme ab) | 'ausfall' (Nextcloud nicht erreichbar)
export class DokumentFehler extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DokumentFehler';
    this.code = code;
  }
}

function brauchtClient(client) {
  if (!client) throw new Error('Nextcloud nicht eingerichtet');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// Ordnername aus dem Anbieter: Kleinbuchstaben, Ziffern, Bindestriche, höchstens 30 Zeichen.
export function slug(text) {
  const s = String(text ?? '')
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/g, '');
  return s || 'vertrag';
}

// Prüft Grösse und Dateikennung (nicht Endung oder angegebenen Typ allein). Liefert den Mime-Typ oder wirft.
export function pruefeDatei(buffer, angegebenerMime = null) {
  if (buffer.length > MAX_DOKUMENT_BYTES) throw new Error('Die Datei darf höchstens 20 MB gross sein.');
  const mime = detectBelegMimetype(buffer);
  if (!mime || (angegebenerMime && angegebenerMime !== mime)) throw new Error('Erlaubt sind nur PDF, JPG oder PNG.');
  return mime;
}

async function bestEffortLoeschen(client, relPfad) {
  try { await client.deleteFile(relPfad); } catch { /* die Bereinigung versucht es erneut */ }
}

export async function ladeDokumentHoch(db, client, { vertrag, datei, personId }) {
  brauchtClient(client);
  const mime = pruefeDatei(datei.buffer, datei.mimetype);
  const pruefsumme = sha256(datei.buffer);
  const ordner = vertragsOrdner(db, vertrag.id) ?? `${vertrag.id}-${slug(vertrag.anbieter)}`;
  const relPfad = `${ordner}/${randomUUID()}.${ENDUNG[mime]}`;
  sichererRelPfad(relPfad);
  const originalName = String(datei.originalname || `dokument.${ENDUNG[mime]}`).slice(0, 200);
  const id = reserviereDokument(db, { vertragId: vertrag.id, originalName, mime, groesse: datei.buffer.length, relPfad, personId });
  let ergebnis;
  try {
    await client.ensureFolder(ordner);
    ergebnis = await client.putFile(relPfad, datei.buffer, mime);
  } catch (err) {
    // Datei nicht (sicher) geschrieben: Reservierung zurücknehmen. Bei unklarem Ausgang (Timeout nach dem Senden) könnte
    // die Datei doch existieren -> zuerst best-effort löschen.
    if (err instanceof NextcloudFehler && err.code === 'ausfall') await bestEffortLoeschen(client, relPfad);
    try { entferneZeile(db, id); } catch { /* bleibt 'ausstehend' für die Bereinigung */ }
    throw err;
  }
  try {
    markiereAktiv(db, id, { sha256: pruefsumme, etag: ergebnis.etag, fileId: ergebnis.fileId });
  } catch (err) {
    // Zeile bleibt 'ausstehend' (Bereinigung nach 60 min); die Datei wird schon jetzt entfernt.
    await bestEffortLoeschen(client, relPfad);
    throw err;
  }
  return getDokument(db, id);
}

// Liefert den Inhalt nur, wenn die Prüfsumme stimmt. Gleicher Inhalt mit neuem ETag: ETag wird nachgeführt.
export async function liefereDokument(db, client, dokumentId) {
  brauchtClient(client);
  const dok = getDokument(db, dokumentId);
  if (!dok || dok.status !== 'aktiv') throw new DokumentFehler('fehlt', 'Dokument nicht verfügbar.');
  let datei;
  try {
    const stat = await client.statFile(dok.nextcloud_pfad);
    if (!stat) {
      setzePruefHinweis(db, dok.id, 'Datei in Nextcloud nicht gefunden (verschoben oder gelöscht).');
      throw new DokumentFehler('fehlt', 'Die Datei fehlt in Nextcloud.');
    }
    datei = await client.getFile(dok.nextcloud_pfad);
  } catch (err) {
    if (err instanceof DokumentFehler) throw err;
    if (err instanceof NextcloudFehler && err.code === 'nicht_gefunden') {
      setzePruefHinweis(db, dok.id, 'Datei in Nextcloud nicht gefunden (verschoben oder gelöscht).');
      throw new DokumentFehler('fehlt', 'Die Datei fehlt in Nextcloud.');
    }
    throw new DokumentFehler('ausfall', 'Nextcloud ist gerade nicht erreichbar.');
  }
  if (sha256(datei.buffer) !== dok.sha256) {
    setzePruefHinweis(db, dok.id, 'Inhalt in Nextcloud weicht von der Prüfsumme ab.');
    throw new DokumentFehler('geaendert', 'Die Datei wurde in Nextcloud geändert.');
  }
  if (datei.etag && datei.etag !== dok.etag) aktualisiereEtag(db, dok.id, datei.etag);
  return { buffer: datei.buffer, mime: dok.mime_typ, dateiname: dok.dateiname };
}

export async function loescheDokument(db, client, dokumentId) {
  brauchtClient(client);
  const dok = getDokument(db, dokumentId);
  if (!dok) return { geloescht: true };
  markiereLoeschungOffen(db, dok.id);
  try {
    await client.deleteFile(dok.nextcloud_pfad);
  } catch {
    return { geloescht: false };
  }
  entferneZeile(db, dok.id);
  return { geloescht: true };
}

export async function loescheAlleDokumente(db, client, vertragId) {
  const dokumente = listAlleDokumenteDesVertrags(db, vertragId);
  if (dokumente.length === 0) return { offen: 0 };
  brauchtClient(client);
  let offen = 0;
  for (const dok of dokumente) {
    const { geloescht } = await loescheDokument(db, client, dok.id);
    if (!geloescht) offen += 1;
  }
  return { offen };
}

// Verwaltung übernimmt eine extern geänderte Fassung ausdrücklich als neues Original (Audit-Trigger: alt/neu).
export async function uebernehmeGeaenderteFassung(db, client, dokumentId) {
  brauchtClient(client);
  const dok = getDokument(db, dokumentId);
  if (!dok || dok.status !== 'aktiv') throw new Error('Dokument nicht verfügbar');
  const datei = await client.getFile(dok.nextcloud_pfad);
  const mime = pruefeDatei(datei.buffer);
  if (mime !== dok.mime_typ) throw new Error('Erlaubt sind nur PDF, JPG oder PNG.');
  aktualisiereNachweis(db, dok.id, { sha256: sha256(datei.buffer), etag: datei.etag });
}

// Verwaltung ordnet eine in Nextcloud verschobene/umbenannte Datei wieder zu (nur innerhalb des Vertragsordners).
export async function ordneDateiNeuZu(db, client, dokumentId, relPfad) {
  brauchtClient(client);
  const dok = getDokument(db, dokumentId);
  if (!dok || dok.status !== 'aktiv') throw new Error('Dokument nicht verfügbar');
  sichererRelPfad(relPfad);
  const ordner = vertragsOrdner(db, dok.vertrag_id) ?? dok.nextcloud_pfad.split('/')[0];
  const teile = relPfad.split('/');
  if (teile.length !== 2 || teile[0] !== ordner) throw new Error(`Die Datei muss im Ordner des Vertrags (${ordner}) liegen.`);
  const stat = await client.statFile(relPfad);
  if (!stat) throw new Error('Datei in Nextcloud nicht gefunden.');
  const datei = await client.getFile(relPfad);
  const mime = pruefeDatei(datei.buffer);
  if (mime !== dok.mime_typ) throw new Error('Erlaubt sind nur PDF, JPG oder PNG desselben Typs.');
  ordnePfadNeuZu(db, dok.id, { relPfad, sha256: sha256(datei.buffer), etag: datei.etag || stat.etag, fileId: stat.fileId });
}

// Räumt auf: ausstehende Uploads älter als 60 min (Datei löschen, Zeile entfernen) und offene Löschungen (erneut versuchen).
// `fehler`: Fehlerart des letzten gescheiterten Versuchs (z. B. 'ausfall') oder null.
export async function bereinigeDokumente(db, client) {
  brauchtClient(client);
  let bereinigt = 0;
  let offen = 0;
  let fehler = null;
  for (const dok of listOffeneBereinigungen(db, { aelterAlsMinuten: BEREINIGEN_NACH_MINUTEN })) {
    try {
      if (dok.status === 'ausstehend') markiereLoeschungOffen(db, dok.id);
      await client.deleteFile(dok.nextcloud_pfad);
      entferneZeile(db, dok.id);
      bereinigt += 1;
    } catch (err) {
      offen += 1;
      fehler = err.code || 'unbekannt';
    }
  }
  return { bereinigt, offen, fehler };
}
