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

function inMinuten(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function bereichFuerTyp(typ) {
  return EREIGNISSE.find((e) => e.vorlagenTyp === typ)?.bereich ?? null;
}

/** Die Person zu einer Mailadresse, nur wenn genau eine aktive Person sie trägt (sonst null). */
export function personFuerChat(db, email) {
  const adresse = String(email ?? '').trim();
  if (!adresse) return null;
  const zeilen = db.prepare('SELECT * FROM personen WHERE LOWER(email) = LOWER(?) AND aktiv = 1').all(adresse);
  return zeilen.length === 1 ? zeilen[0] : null;
}

function chatStandardBereiche(db) {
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

/** Ist der Digest dieses Takts jetzt fällig? (Uhrzeit erreicht, heute noch nicht gesendet, bei wöchentlich am Wochentag.) */
export function digestFaellig(takt, { jetzt, zuletztAm = null }) {
  if (takt.taktung !== 'taeglich' && takt.taktung !== 'woechentlich') return false;
  const jetztDatum = new Date(jetzt);
  const o = ortszeit(jetztDatum);
  const ziel = inMinuten(takt.uhrzeit);
  if (ziel == null || o.stunde * 60 + o.minute < ziel) return false;
  if (takt.taktung === 'woechentlich' && zuercherWochentag(jetztDatum) !== Number(takt.wochentag)) return false;
  if (zuletztAm && ortsDatum(new Date(zuletztAm)) === ortsDatum(jetztDatum)) return false;
  return true;
}
