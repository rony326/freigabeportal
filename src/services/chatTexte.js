// Chat-Texte: Vorlage je Mailtyp (`chat_vorlage_<typ>` in admin_config) mit streng begrenzten Variablen. Im Chat stehen nur Ereignis,
// Belegart, Vorgangsnummer und Link – nie Beträge, IBAN, Kreditoren, Dateinamen, Namen Dritter oder Kommentartexte.
import { getConfigValue, getDefaultConfigValue } from '../db/adminConfigRepo.js';
import { TYP_ZU_KEY_INFIX, renderTemplate } from './mailTemplates.js';
import { EREIGNISSE } from './benachrichtigungsEreignisse.js';

// Einzige Variablen, die in Chat-Texten eingesetzt werden; Platzhalter anderer Variablen bleiben leer.
export const CHAT_VARIABLEN = ['empfaengerName', 'belegArt', 'vorgangsnummer', 'link', 'portalName', 'stunden'];

const MAX_WERT = 200;
const RUECKFALL_TEXT = 'Neue Benachrichtigung im %portalName%. %link%';

// true, wenn der Chat anklickbare Adressen enthalten darf (eigener Schalter, unabhängig von mail_links_aktiv); sonst Verweise.
export function chatLinksAktiv(db) {
  return getConfigValue(db, 'chat_links_aktiv') === '1';
}

// Schlüssel der Chat-Vorlage in admin_config zu einem Mailtyp (bzw. einer Ereignis-id ohne Mailvorlage).
export function chatVorlageKey(typ) {
  return `chat_vorlage_${TYP_ZU_KEY_INFIX[typ] ?? String(typ).replace(/-/g, '_')}`;
}

// Werte ohne Zeilenumbrüche, getrimmt und gekürzt.
function bereinige(wert) {
  return String(wert ?? '').replace(/[\r\n]+/g, '').trim().slice(0, MAX_WERT);
}

/**
 * Rendert den Chat-Text zu einem Mailtyp.
 * @param {object} db
 * @param {string} typ Mailtyp (mail_log.typ)
 * @param {{jobId?: number|null, variablen?: object, vorlage?: string}} [optionen] `variablen` wird auf CHAT_VARIABLEN gefiltert; `vorgangsnummer` = jobId;
 *   `vorlage` ersetzt den gespeicherten Text (Vorschau in der Admin-Seite mit noch nicht gespeichertem Text)
 * @returns {string}
 */
export function renderChatText(db, typ, { jobId = null, variablen = {}, vorlage: eingabe = null } = {}) {
  const schluessel = chatVorlageKey(typ);
  const vorlage = eingabe ?? (getConfigValue(db, schluessel) || getDefaultConfigValue(schluessel) || RUECKFALL_TEXT);
  const quelle = {
    ...variablen,
    portalName: variablen.portalName ?? (getConfigValue(db, 'seiten_titel') || 'Freigabeportal'),
    vorgangsnummer: jobId ?? '',
  };
  // Die Adresse in `link` wird nicht gekürzt (sonst wäre sie kaputt), nur von Zeilenumbrüchen befreit.
  const werte = Object.fromEntries(CHAT_VARIABLEN.map((name) => [name, name === 'link' ? String(quelle.link ?? '').replace(/[\r\n]+/g, '').trim() : bereinige(quelle[name])]));
  // Platzhalter ausserhalb der Whitelist werden vor dem Einsetzen geleert.
  const bereinigteVorlage = vorlage.replace(/%([a-zA-Z0-9_]+)%/g, (m, key) => (CHAT_VARIABLEN.includes(key) ? m : ''));
  return renderTemplate(bereinigteVorlage, werte, { links: chatLinksAktiv(db) }).trim();
}

// Belegart einer Chat-Zeile für Sammelnachrichten (wie %belegArt% in den Vorlagen, ergänzt um Rapporte und Kreditkarten).
function belegArtFuerZeile(db, zeile) {
  if (String(zeile.typ).startsWith('rapport-')) return 'Rapport';
  if (String(zeile.typ).startsWith('kk-')) return 'Kreditkarten-Abrechnung';
  const job = db.prepare('SELECT quelle FROM jobs WHERE id = ?').get(zeile.job_id);
  return job?.quelle === 'spesen' ? 'Spesen-Position' : 'Rechnung';
}

// Titel des Ereignisses (Admin → Benachrichtigungen), über Mailtyp oder id.
function ereignisTitel(typ) {
  return (EREIGNISSE.find((e) => e.vorlagenTyp === typ) ?? EREIGNISSE.find((e) => e.id === typ))?.titel ?? 'Benachrichtigung';
}

/**
 * Sammelnachricht für mehrere Chat-Zeilen einer Person (Chat-Digest und nach der Ruhezeit gebündelte Sofort-Nachrichten).
 * Je Zeile nur Belegart, Vorgangsnummer und Ereignistitel -- keine Beträge, Namen oder Kommentare. Am Ende ein Verweis auf die
 * Aufgaben (Link nur bei `chat_links_aktiv`), wenn `link` übergeben ist.
 * @param {object} db
 * @param {{typ: string, job_id: number|null}[]} zeilen chat_log-Zeilen
 * @param {{link?: string|null}} [optionen] Adresse der Aufgabenübersicht (…/pool)
 * @returns {string}
 */
export function chatSammeltext(db, zeilen, { link = null } = {}) {
  const kopf = zeilen.length === 1 ? '1 Ereignis wartet auf dich:' : `${zeilen.length} Ereignisse warten auf dich:`;
  const liste = zeilen.map((z) => (z.job_id != null
    ? `- ${belegArtFuerZeile(db, z)} Nr. ${z.job_id} (${ereignisTitel(z.typ)})`
    : `- ${ereignisTitel(z.typ)}`));
  const fuss = link ? `\n\nÜbersicht: ${renderTemplate('%link%', { link }, { links: chatLinksAktiv(db) })}` : '';
  return `${kopf}\n${liste.join('\n')}${fuss}`;
}
