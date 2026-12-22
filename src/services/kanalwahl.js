// Kanalwahl (Mail und/oder Chat), Taktung und Ruhezeit der Chat-Benachrichtigungen.
// Reine Entscheidungslogik ohne Versand; Verwender: services/notify.js und die Chat-Zustellung.
// Zeitrechnung nur über Intl (Zeitzone Europe/Zurich), keine zusätzliche Bibliothek.
import { getConfigValue } from '../db/adminConfigRepo.js';
import { getChatRaum, getKanalTakt, listKanalWahl } from '../db/chatRepo.js';
import { EREIGNISSE } from './benachrichtigungsEreignisse.js';
import { standardBenachrichtigung, digestWochentag, zuercherWochentag, BENACHRICHTIGUNG_WERTE } from './benachrichtigung.js';

// Immer per Mail (z. B. Anhänge oder Betreiber-Meldungen).
export const CHAT_AUSGESCHLOSSENE_TYPEN = new Set(['sync-fehler', 'iban-warnung', 'spesen-bestaetigung', 'audit-pruefnummer', 'testmail']);
// Einzige Typen, die die Ruhezeit des Chats durchbrechen.
export const DURCHBRICH_RUHEZEIT_TYPEN = new Set(['sicherheitsalarm', 'iban-aenderung']);

const ZEITZONE = 'Europe/Zurich';
const TEILE_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZEITZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

// Zürcher Ortszeit eines Zeitpunkts als Zahlen.
function ortszeit(datum) {
  const t = {};
  for (const { type, value } of TEILE_FORMAT.formatToParts(datum)) t[type] = Number(value);
  return { jahr: t.year, monat: t.month, tag: t.day, stunde: t.hour, minute: t.minute };
}

// Ortszeit als fortlaufende Minutenzahl (nur zum Vergleichen/Differenzbilden).
function ortsMinuten(o) {
  return Date.UTC(o.jahr, o.monat - 1, o.tag, o.stunde, o.minute) / 60000;
}

// Zürcher Wanduhrzeit -> UTC-Zeitpunkt. Bei doppelter Ortszeit (Herbst) gilt die frühere, bei
// nicht existierender (Frühjahrslücke) der nächste gültige Zeitpunkt danach.
function zuercherZuUtc(jahr, monat, tag, stunde, minute) {
  const ziel = Date.UTC(jahr, monat - 1, tag, stunde, minute);
  const versatz = (utc) => ortsMinuten(ortszeit(new Date(utc))) * 60000 - utc;
  const kandidaten = [...new Set([versatz(ziel - 86400000), versatz(ziel + 86400000)])].map((v) => ziel - v);
  const treffer = kandidaten.filter((k) => ortsMinuten(ortszeit(new Date(k))) * 60000 === ziel);
  return new Date(treffer.length ? Math.min(...treffer) : Math.max(...kandidaten));
}

// 'HH:MM' -> Minuten seit Mitternacht; nur 00-23 bzw. 00-59 gültig, sonst null (der Aufrufer fällt auf den Standard zurück).
function inMinuten(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ''));
  if (!m) return null;
  const stunde = Number(m[1]);
  const minute = Number(m[2]);
  return stunde <= 23 && minute <= 59 ? stunde * 60 + minute : null;
}

/** true, wenn `hhmm` eine gültige Uhrzeit 'HH:MM' (00:00–23:59) ist. */
export function istGueltigeUhrzeit(hhmm) {
  return inMinuten(hhmm) != null;
}

// Bereich eines Mailtyps; Ereignisse mit festem Text (vorlagenTyp null, z. B. sicherheitsalarm) werden über ihre id gefunden.
export function bereichFuerTyp(typ) {
  return (EREIGNISSE.find((e) => e.vorlagenTyp === typ) ?? EREIGNISSE.find((e) => e.id === typ))?.bereich ?? null;
}

/** Die Person zu einer Mailadresse, nur wenn genau eine aktive Person sie trägt (sonst null). */
export function personFuerChat(db, email) {
  const adresse = String(email ?? '').trim();
  if (!adresse) return null;
  const zeilen = db.prepare('SELECT * FROM personen WHERE LOWER(email) = LOWER(?) AND aktiv = 1').all(adresse);
  return zeilen.length === 1 ? zeilen[0] : null;
}

export function chatStandardBereiche(db) {
  return new Set(String(getConfigValue(db, 'chat_standard_bereiche') ?? '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean));
}

/**
 * Entscheidet je Ereignis, über welche Kanäle es geht. Chat nur bei aktivem Schalter, erlaubtem Typ,
 * bekanntem Bereich, aktivem Raum, vorhandener GUID und Wahl; Mail bei Wahl (Standard an) oder wenn
 * der Chat nicht infrage kommt -- nichts geht nur im Chat verloren.
 */
export function kanalEntscheidung(db, { person, typ }) {
  const bereich = bereichFuerTyp(typ);
  const personId = person?.churchtools_person_id;
  let chatMoeglich = getConfigValue(db, 'chat_aktiv') === '1' && !CHAT_AUSGESCHLOSSENE_TYPEN.has(typ) && bereich != null && personId != null
    && Boolean(person.ct_guid) && getChatRaum(db, personId)?.status === 'aktiv';
  let mailGewaehlt = true;
  let chatGewaehlt = false;
  if (bereich != null && personId != null) {
    const wahl = listKanalWahl(db, personId).filter((w) => w.bereich === bereich);
    const mailZeile = wahl.find((w) => w.kanal === 'mail');
    const chatZeile = wahl.find((w) => w.kanal === 'chat');
    mailGewaehlt = mailZeile ? mailZeile.aktiv === 1 : true;
    chatGewaehlt = chatZeile ? chatZeile.aktiv === 1 : chatStandardBereiche(db).has(bereich);
  }
  const chat = Boolean(chatMoeglich && chatGewaehlt);
  return { mail: mailGewaehlt || !chat, chat };
}

/** Wirksame Taktung eines Kanals mit Rückfall auf Person, Admin-Standard und Digest-Vorgaben. */
export function taktFuer(db, personId, kanal) {
  const zeile = getKanalTakt(db, personId, kanal);
  let taktung = BENACHRICHTIGUNG_WERTE.includes(zeile?.taktung) ? zeile.taktung : null;
  if (!taktung && kanal === 'mail') {
    const p = db.prepare('SELECT benachrichtigung FROM personen WHERE churchtools_person_id = ?').get(String(personId));
    if (BENACHRICHTIGUNG_WERTE.includes(p?.benachrichtigung)) taktung = p.benachrichtigung;
  }
  taktung ??= standardBenachrichtigung(db);
  let uhrzeit = inMinuten(zeile?.uhrzeit) != null ? zeile.uhrzeit : null;
  if (!uhrzeit) {
    const zahl = (schluessel, vorgabe) => {
      const roh = getConfigValue(db, schluessel);
      const n = roh == null || String(roh).trim() === '' ? NaN : Number(roh);
      return Number.isInteger(n) ? n : vorgabe;
    };
    uhrzeit = `${String(zahl('mail_batching_stunde', 7)).padStart(2, '0')}:${String(zahl('mail_batching_minute', 0)).padStart(2, '0')}`;
  }
  const wochentag = Number.isInteger(zeile?.wochentag) && zeile.wochentag >= 1 && zeile.wochentag <= 7 ? zeile.wochentag : digestWochentag(db);
  return { taktung, uhrzeit, wochentag };
}

/** Frühester Sendezeitpunkt im Chat: Ende der Ruhezeit (Zürcher Zeit), sonst `jetzt`. */
export function fruehesterChatZeitpunkt(person, typ, jetzt) {
  const jetztDatum = new Date(jetzt);
  if (DURCHBRICH_RUHEZEIT_TYPEN.has(typ)) return jetztDatum;
  const von = inMinuten(person?.chat_ruhezeit_von);
  const bis = inMinuten(person?.chat_ruhezeit_bis);
  if (von == null || bis == null || von === bis) return jetztDatum;
  const o = ortszeit(jetztDatum);
  const jetztMin = o.stunde * 60 + o.minute;
  const ueberMitternacht = von > bis;
  const ruhig = ueberMitternacht ? jetztMin >= von || jetztMin < bis : jetztMin >= von && jetztMin < bis;
  if (!ruhig) return jetztDatum;
  // Ende liegt am nächsten Kalendertag, wenn die Ruhezeit vor Mitternacht begonnen hat.
  const tagVersatz = ueberMitternacht && jetztMin >= von ? 1 : 0;
  const tag = new Date(Date.UTC(o.jahr, o.monat - 1, o.tag + tagVersatz));
  return zuercherZuUtc(tag.getUTCFullYear(), tag.getUTCMonth() + 1, tag.getUTCDate(), Math.floor(bis / 60), bis % 60);
}

function ortsDatum(datum) {
  const o = ortszeit(datum);
  return `${o.jahr}-${o.monat}-${o.tag}`;
}

// Letzter wöchentlicher Termin (gewählter Wochentag zur gewählten Uhrzeit, Zürcher Zeit) bis einschliesslich `jetzt`.
function letzterWochenTermin(jetztDatum, wochentag, zielMinuten) {
  const o = ortszeit(jetztDatum);
  let tageZurueck = (zuercherWochentag(jetztDatum) - wochentag + 7) % 7;
  if (tageZurueck === 0 && o.stunde * 60 + o.minute < zielMinuten) tageZurueck = 7;
  const tag = new Date(Date.UTC(o.jahr, o.monat - 1, o.tag - tageZurueck));
  return zuercherZuUtc(tag.getUTCFullYear(), tag.getUTCMonth() + 1, tag.getUTCDate(), Math.floor(zielMinuten / 60), zielMinuten % 60);
}

// Letzter täglicher Termin (heute zur Uhrzeit, wenn erreicht, sonst gestern; Zürcher Zeit) bis einschliesslich `jetzt`.
function letzterTagesTermin(jetztDatum, zielMinuten) {
  const o = ortszeit(jetztDatum);
  const tageZurueck = o.stunde * 60 + o.minute < zielMinuten ? 1 : 0;
  const tag = new Date(Date.UTC(o.jahr, o.monat - 1, o.tag - tageZurueck));
  return zuercherZuUtc(tag.getUTCFullYear(), tag.getUTCMonth() + 1, tag.getUTCDate(), Math.floor(zielMinuten / 60), zielMinuten % 60);
}

/**
 * Ist der Digest dieses Takts jetzt fällig? Massgebend ist der letzte Termin (täglich: heute bzw. gestern zur Uhrzeit;
 * wöchentlich: letzte Wiederkehr des Wochentags zur Uhrzeit; Zürcher Zeit). Fällig, wenn der Bezugszeitpunkt vor diesem
 * Termin liegt, der Termin also noch nicht bedient wurde -- auch später (Nachholen nach Neustart/Ausfall, auch über
 * Mitternacht). Bezug ist der spätere von `zuletztAm` (letzter Digest) und `aeltesteZeile` (Einreihzeit der ältesten
 * wartenden Zeile): eine erst nach dem Termin eingereihte Zeile wartet bis zum nächsten Termin, und ein lange zurückliegender
 * letzter Digest löst bei neuen Zeilen keinen sofortigen Versand aus. Ohne beide Bezüge gilt nur der Termin selbst (heute
 * erreicht). Wöchentlich: wurde heute schon gesendet, wartet der Rest bis zum nächsten Termin.
 * @param {{taktung: string, uhrzeit: string, wochentag: number}} takt
 * @param {{jetzt: Date|number|string, zuletztAm?: string|null, aeltesteZeile?: string|null}} optionen
 */
export function digestFaellig(takt, { jetzt, zuletztAm = null, aeltesteZeile = null }) {
  if (takt.taktung !== 'taeglich' && takt.taktung !== 'woechentlich') return false;
  const jetztDatum = new Date(jetzt);
  const ziel = inMinuten(takt.uhrzeit);
  if (ziel == null) return false;
  let termin;
  if (takt.taktung === 'taeglich') {
    termin = letzterTagesTermin(jetztDatum, ziel);
  } else {
    if (zuletztAm && ortsDatum(new Date(zuletztAm)) === ortsDatum(jetztDatum)) return false;
    const wochentag = Number(takt.wochentag);
    if (!Number.isInteger(wochentag) || wochentag < 1 || wochentag > 7) return false;
    termin = letzterWochenTermin(jetztDatum, wochentag, ziel);
  }
  const bezuege = [zuletztAm, aeltesteZeile].filter(Boolean).map((t) => new Date(t).getTime()).filter(Number.isFinite);
  if (!bezuege.length) return ortsDatum(termin) === ortsDatum(jetztDatum);
  return Math.max(...bezuege) < termin.getTime();
}
