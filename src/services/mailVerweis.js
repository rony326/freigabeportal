// Verweise statt Links in Mails (docs/geplante-jobs-und-benachrichtigungen.md): Mails enthalten keine Adressen, die man anklicken
// kann. Phishing-Mails nutzen genau das; die echten Mails des Portals sollen sich davon klar unterscheiden. Statt der Adresse steht
// ein Satzteil, der beschreibt, wo man im Portal weiterkommt, z. B. «Menü «Belege» → «Beleg öffnen», Nummer 123».
// Die Bausteine der Vorlagen bleiben gleich (`%link%`, `%einstellungenLink%`, `%pruefseite%`); nur ihr Wert ist ein Verweis.
import { getConfigValue } from '../db/adminConfigRepo.js';
import { menueWegFuerPfad } from './navigation.js';

// Vorlagenvariablen, deren Wert eine Adresse sein kann und beim Rendern zum Verweis wird.
export const LINK_VARIABLEN = ['link', 'einstellungenLink', 'pruefseite', 'portal_url'];

// true, wenn Mails anklickbare Links enthalten dürfen (Admin → Benachrichtigungen → «Links in Mails»); sonst Verweise.
export function mailLinksAktiv(db) {
  return getConfigValue(db, 'mail_links_aktiv') === '1';
}

// Für Mailtexte, die nicht aus einer Vorlage stammen: die Adresse oder ihr Verweis, je nach Einstellung.
export function linkOderVerweis(db, adresse) {
  return mailLinksAktiv(db) ? String(adresse) : verweisFuerLink(adresse);
}

const URL_MUSTER = /^https?:\/\/\S+$/i;
const ABSCHNITT_KOMMENTARE = '«Rückfragen und Kommentare»';

// Belegnummer aus einer Adresse, die zu einem einzelnen Vorgang führt (Arbeitsseiten, Vorgangsansicht, Prüfung, Admin-Detail).
function belegNummer(pfad, suche) {
  const m = /^\/(?:kontierung|freigabe2|abgelehnt|spesen-freigabe1|rapporte|vorgang|admin\/vorgaenge|admin\/export)\/(\d+)(?:\/|$)/.exec(pfad);
  if (m) return m[1];
  if (pfad === '/zeitstempel-pruefen' || pfad === '/zeitstempel-pruefen/zertifikat') {
    const j = /(?:^|[?&])jobId=(\d+)(?:&|$)/.exec(suche);
    if (j) return j[1];
  }
  return null;
}

/**
 * Wandelt eine Portal-Adresse in einen Verweis um. Werte, die keine Adresse sind (z. B. «kein Direktlink …»), bleiben unverändert.
 * @param {string} wert Adresse (mit Domain) oder beliebiger Text
 * @returns {string} Verweis ohne Adresse, oder der unveränderte Text
 */
export function verweisFuerLink(wert) {
  const text = String(wert ?? '');
  if (!URL_MUSTER.test(text)) return text;
  let url;
  try {
    url = new URL(text);
  } catch {
    return 'im Portal anmelden';
  }
  const pfad = url.pathname.replace(/\/+$/, '') || '/';
  const nummer = belegNummer(pfad, url.search);
  if (nummer) {
    const admin = pfad.startsWith('/admin/') ? 'Admin → «Vorgänge» → «Laufende Vorgänge», Nummer ' : 'Menü «Belege» → «Beleg öffnen», Nummer ';
    return `${admin}${nummer}${url.hash === '#kommentare' ? `, Abschnitt ${ABSCHNITT_KOMMENTARE}` : ''}`;
  }
  if (pfad === '/' || pfad === '/pool') return 'Menü «Arbeit» → «Aufgaben»';
  if (pfad === '/audit-pruefen') return 'Prüfseite «/audit-pruefen» des Portals';
  const weg = menueWegFuerPfad(pfad);
  if (weg) return weg;
  if (pfad.startsWith('/admin')) return 'Admin-Bereich des Portals';
  return 'im Portal anmelden';
}

/**
 * Ersetzt jede Adresse in einem Text durch ihren Verweis (für Mailtexte, die nicht aus einer Vorlage stammen).
 * @param {string} text
 * @returns {string}
 */
export function ersetzeAdressen(text) {
  return String(text ?? '').replace(/https?:\/\/[^\s)]+/gi, (adresse) => verweisFuerLink(adresse));
}
