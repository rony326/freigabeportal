// Zustellung der Chat-Benachrichtigungen über `chat_log` (Outbox mit Wiederholung und Mail-Rückfall).
// Vorbild und gemeinsame Bausteine: services/mailZustellung.js (Sperre, Backoff, Transaktion, Mail-Outbox).
//
// Status einer chat_log-Zeile:
//   'eingereiht'     wartet auf den (ersten oder nächsten) Versuch ab naechster_versuch_am (Ruhezeit-Ende berücksichtigt)
//   'geplant'        wartet auf den Chat-Digest
//   'versendet'      der Chat-Server hat die Nachricht angenommen
//   'fehlgeschlagen' endgültig; dieselbe Benachrichtigung ist als Mail eingereiht (rueckfall_mail_id)
//
// - Versand unter befristeter Sperre (sperre_token/sperre_bis, SPERRE_MS): parallele Auslöser senden eine Zeile nicht doppelt.
// - Wartungsmodus: nichts beanspruchen, nichts senden, keinen Versuch zählen.
// - Vorübergehende Fehler: Wiederholung nach wartezeitNachVersuch (bzw. der vom Server verlangten Wartezeit, wenn länger),
//   frühestens am Ende der Ruhezeit, bis admin_config `chat_max_versuche` (Standard 6) erreicht ist.
// - Dauerhafte Fehler (ChatTransportFehler.dauerhaft, z. B. Raum verlassen): sofort 'fehlgeschlagen', Raum auf
//   'nicht_eingeladen' zurückgesetzt. Ist der Raum beim Versand nicht (mehr) aktiv, wird der Transport gar nicht aufgerufen.
// - Endzustand 'fehlgeschlagen' führt genau einmal zur Rückfall-Mail (gleiche Transaktion, Schutz über rueckfall_mail_id),
//   damit nie eine Benachrichtigung nur im Chat verloren geht. Geht dieselbe Benachrichtigung ohnehin als Mail hinaus
//   (rueckfall_noetig = 0), entfällt die Rückfall-Mail; nur der Audit-Eintrag entsteht.
// - Nach 'versendet' werden mail_betreff/mail_text/mail_empfaenger geleert (Datensparsamkeit); chat_log selbst wird nach der
//   Aufbewahrungsfrist von mail_log bereinigt (pruneChatLogOlderThan).
// - Chat beim Versand ausgeschaltet (admin_config `chat_aktiv` ≠ '1') oder kein Transport registriert: sofort 'fehlgeschlagen'
//   mit Rückfall-Mail, ohne Versuch zu zählen -- statt stundenlang zu wiederholen.
// - Mehrere gleichzeitig fällige Zeilen einer Person (z. B. nach dem Ende der Ruhezeit) gehen als eine Sammelnachricht
//   («N Ereignisse warten auf dich», chatSammeltext) hinaus; alle Zeilen dieser Nachricht teilen das Ergebnis.
// - Chat-Digest (stelleChatDigestsZu): die 'geplant'-Zeilen einer Person gehen zu ihrer Digest-Zeit (kanalwahl.digestFaellig)
//   als eine Sammelnachricht hinaus. Ein vorübergehender Fehler macht die Zeilen zu 'eingereiht' (Wiederholung wie oben).
// - Fehlertexte enthalten nie den Zugriffstoken: gespeichert werden nur Code und Meldung eines ChatTransportFehler.
import { createHash, randomUUID } from 'node:crypto';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { fuegeChatLogEin, getChatLog, getChatRaum, getKanalTakt, listFaelligeChats, markiereDigestGesendet, speichereChatRaum } from '../db/chatRepo.js';
import { ChatTransportFehler } from './chatTransport.js';
import { digestFaellig, fruehesterChatZeitpunkt, taktFuer } from './kanalwahl.js';
import { chatSammeltext, renderChatText } from './chatTexte.js';
import { SPERRE_MS, inTransaktion, reiheMailEin, wartezeitNachVersuch } from './mailZustellung.js';
import { istWartungsmodusAktiv } from './wartungsmodus.js';
import { currentAuditActor } from './auditContext.js';
import { schreibeChatAudit } from './chatAudit.js';

const STANDARD_MAX_VERSUCHE = 6;
const MAX_ZEILEN_PRO_LAUF = 200;
const NICHT_AKTIV = 'Chat nicht (mehr) aktiv';
const AUSGESCHALTET = 'Chat ausgeschaltet oder nicht konfiguriert';

// Einziger Modulzustand: der beim Start registrierte Transport (null = Chat nicht konfiguriert).
let registrierterTransport = null;

/** Registriert den Chat-Transport (einmal beim Start; null hebt ihn auf). */
export function registriereChatTransport(transport) {
  registrierterTransport = transport ?? null;
}

/** @returns {object|null} registrierter Chat-Transport */
export function holeChatTransport() {
  return registrierterTransport;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

// Maximale Zahl Zustellversuche (admin_config `chat_max_versuche`, Standard 6).
function chatMaxVersuche(db) {
  const wert = Number(getConfigValue(db, 'chat_max_versuche'));
  return Number.isInteger(wert) && wert >= 1 ? wert : STANDARD_MAX_VERSUCHE;
}

// Token- und URL-freier Fehlertext (nur Code und Meldung eines Transportfehlers, sonst ein fester Text).
function fehlerText(err) {
  if (err instanceof ChatTransportFehler) return `${err.code}: ${err.message}`;
  return 'Unerwarteter Fehler beim Chat-Aufruf';
}

function personZu(db, personId) {
  return db.prepare('SELECT * FROM personen WHERE churchtools_person_id = ?').get(String(personId)) ?? null;
}

/**
 * Legt eine Chat-Benachrichtigung in die Outbox. `mail` sind Betreff/Text/Empfänger der gleichwertigen Mail für den Rückfall.
 * @returns {{id: number, status: string}}
 */
export function reiheChatEin(db, { person, typ, jobId = null, variablen = {}, mail, geplant = false, rueckfallNoetig = true, jetzt = Date.now() }) {
  const status = geplant ? 'geplant' : 'eingereiht';
  const id = fuegeChatLogEin(db, {
    personId: person.churchtools_person_id,
    typ,
    jobId,
    text: renderChatText(db, typ, { jobId, variablen }),
    status,
    eingereihtAm: iso(jetzt),
    naechsterVersuchAm: fruehesterChatZeitpunkt(person, typ, jetzt).toISOString(),
    mail,
    rueckfallNoetig,
  });
  return { id, status };
}

/**
 * Reiht die gespeicherte Mail einer Chat-Zeile ein (genau einmal je Zeile) und hält das im Audit fest.
 * @returns {number|null} id der Mail, null wenn der Rückfall schon erfolgt ist
 */
export function rueckfallAufMail(db, zeile, { grund = null } = {}) {
  return inTransaktion(db, () => {
    const aktuell = getChatLog(db, zeile.id);
    if (!aktuell || aktuell.rueckfall_mail_id != null) return null;
    // Die Person bekommt dieselbe Benachrichtigung bereits per Mail: keine zweite Mail, nur der Audit-Eintrag.
    const mailId = aktuell.rueckfall_noetig === 0 ? null : reiheMailEin(db, {
      typ: aktuell.typ, jobId: aktuell.job_id, empfaenger: aktuell.mail_empfaenger, betreff: aktuell.mail_betreff, text: aktuell.mail_text,
    });
    if (mailId != null) db.prepare('UPDATE chat_log SET rueckfall_mail_id = ? WHERE id = ? AND rueckfall_mail_id IS NULL').run(mailId, aktuell.id);
    const actor = currentAuditActor();
    db.prepare(`INSERT INTO audit_ereignisse (zeitpunkt, person_id, person_name, objekt, objekt_id, aktion, nachher)
      VALUES (?, ?, ?, 'chat', ?, 'chat_zustellung_fehlgeschlagen', ?)`).run(
      new Date().toISOString(), String(actor.id), String(actor.name), String(aktuell.id),
      JSON.stringify({ typ: aktuell.typ, job_id: aktuell.job_id, person_id: aktuell.person_id, rueckfall_mail_id: mailId, grund: grund ?? aktuell.fehler_details }),
    );
    return mailId;
  });
}

// Beansprucht Zeilen des Status `status` unter einer befristeten Sperre; liefert nur die tatsächlich beanspruchten.
// 'eingereiht': nur fällige -- noch nicht fällige Zeilen (Ruhezeit, Wartezeit nach Fehlversuch) bleiben liegen, an dieser
// einen Stelle, damit Sofortzustellung, stelleChatZu und der Job sich gleichermassen daran halten.
// 'geplant': der Chat-Digest; die Fälligkeit entscheidet die Digest-Zeit der Person (stelleChatDigestsZu).
function beanspruche(db, ids, jetzt, status = 'eingereiht') {
  const token = randomUUID();
  const platzhalter = ids.map(() => '?').join(', ');
  const nurFaellige = status === 'eingereiht' ? 'AND (naechster_versuch_am IS NULL OR naechster_versuch_am <= ?)' : '';
  db.prepare(
    `UPDATE chat_log SET sperre_token = ?, sperre_bis = ?
     WHERE id IN (${platzhalter}) AND status = ? AND (sperre_bis IS NULL OR sperre_bis <= ?) ${nurFaellige}`
  ).run(token, iso(jetzt + SPERRE_MS), ...ids, status, iso(jetzt), ...(nurFaellige ? [iso(jetzt)] : []));
  return { token, zeilen: db.prepare('SELECT * FROM chat_log WHERE sperre_token = ? ORDER BY id').all(token) };
}

// Setzt eine beanspruchte Zeile endgültig auf 'fehlgeschlagen' und reiht (in derselben Transaktion) die Rückfall-Mail ein.
function schliesseFehlgeschlagen(db, zeile, token, { versuche, details }) {
  const r = db.prepare(
    `UPDATE chat_log SET status = 'fehlgeschlagen', versuche = ?, fehler_details = ?, naechster_versuch_am = NULL,
       sperre_token = NULL, sperre_bis = NULL WHERE id = ? AND sperre_token = ?`
  ).run(versuche, details, zeile.id, token);
  if (r.changes === 1) rueckfallAufMail(db, zeile, { grund: details });
}

// Alle beanspruchten Zeilen ohne Transportaufruf und ohne gezählten Versuch auf 'fehlgeschlagen' (mit Rückfall-Mail).
function alleZurueckAufMail(db, zeilen, token, details) {
  return inTransaktion(db, () => zeilen.map((z) => {
    schliesseFehlgeschlagen(db, z, token, { versuche: z.versuche, details });
    return { id: z.id, status: 'fehlgeschlagen' };
  }));
}

// Ein Versuch für die übergebenen Zeilen derselben Person als eine Nachricht. `status`: 'eingereiht' (Sofort/Wiederholung)
// oder 'geplant' (Digest, immer als Sammelnachricht). `publicBaseUrl`: für den Verweis auf die Aufgaben in Sammelnachrichten.
// @returns {null|{id: number, status: string}[]} null im Wartungsmodus, sonst Ergebnis je beanspruchter Zeile
async function stelleGruppeZu(db, transport, ids, jetzt, { status = 'eingereiht', publicBaseUrl = null } = {}) {
  if (istWartungsmodusAktiv(db)) return null;
  const { token, zeilen } = beanspruche(db, ids, jetzt, status);
  if (!zeilen.length) return [];

  // Chat inzwischen ausgeschaltet oder nicht konfiguriert: nicht stundenlang wiederholen, sofort Mail.
  if (getConfigValue(db, 'chat_aktiv') !== '1' || !transport) return alleZurueckAufMail(db, zeilen, token, AUSGESCHALTET);

  const personId = zeilen[0].person_id;
  const raum = getChatRaum(db, personId);
  // Raum nicht (mehr) aktiv: kein Transportaufruf, kein Versuch gezählt, sofort Mail.
  if (raum?.status !== 'aktiv' || !raum.raum_id) return alleZurueckAufMail(db, zeilen, token, NICHT_AKTIV);

  const text = zeilen.length === 1 && status === 'eingereiht'
    ? zeilen[0].text
    : chatSammeltext(db, zeilen, { link: publicBaseUrl ? `${publicBaseUrl}/pool` : null });
  // Gleiche Transaktions-ID bei Wiederholung derselben Zeilen: der Server verwirft dann eine bereits angenommene Nachricht.
  const txnId = `chat-${createHash('sha256').update(zeilen.map((z) => z.id).join(',')).digest('hex').slice(0, 24)}`;
  let fehler = null;
  try {
    await transport.sendeText(raum.raum_id, text, txnId);
  } catch (err) {
    fehler = err;
  }

  const grenze = chatMaxVersuche(db);
  const person = personZu(db, personId);
  return inTransaktion(db, () => {
    if (fehler?.dauerhaft) {
      speichereChatRaum(db, personId, {
        status: 'nicht_eingeladen', raum_id: null, aktiv_seit: null,
        letzter_fehler: `Chat-Zustellung abgelehnt (${fehler.code}); der Chat muss neu aktiviert werden.`, letzter_fehler_am: iso(jetzt),
      });
      schreibeChatAudit(db, personId, 'chat_raum_zurueckgesetzt', { grund: fehler.code });
    }
    return zeilen.map((z) => {
      const versuche = z.versuche + 1;
      if (!fehler) {
        db.prepare(
          `UPDATE chat_log SET status = 'versendet', versuche = ?, versendet_am = ?, fehler_details = NULL, naechster_versuch_am = NULL,
             mail_betreff = '', mail_text = '', mail_empfaenger = '', sperre_token = NULL, sperre_bis = NULL WHERE id = ? AND sperre_token = ?`
        ).run(versuche, iso(jetzt), z.id, token);
        return { id: z.id, status: 'versendet' };
      }
      const meldung = fehlerText(fehler);
      if (fehler.dauerhaft || versuche >= grenze) {
        const details = fehler.dauerhaft ? `${meldung} (dauerhafter Fehler)` : `${meldung} (nach ${versuche} Versuchen aufgegeben)`;
        schliesseFehlgeschlagen(db, z, token, { versuche, details });
        return { id: z.id, status: 'fehlgeschlagen' };
      }
      const warten = Math.max(wartezeitNachVersuch(versuche), Number.isFinite(fehler.retryNachMs) ? fehler.retryNachMs : 0);
      const naechster = fruehesterChatZeitpunkt(person, z.typ, jetzt + warten);
      // Ein Digest geht damit in die Wiederholung der Outbox über ('eingereiht').
      db.prepare(
        `UPDATE chat_log SET status = 'eingereiht', versuche = ?, fehler_details = ?, naechster_versuch_am = ?, sperre_token = NULL, sperre_bis = NULL
         WHERE id = ? AND sperre_token = ?`
      ).run(versuche, `${meldung} (Versuch ${versuche} von ${grenze})`, naechster.toISOString(), z.id, token);
      return { id: z.id, status: 'eingereiht' };
    });
  });
}

/**
 * Ein Versuch für genau eine 'eingereiht'-Zeile. Ist sie gesperrt oder erledigt, wird nichts gesendet.
 * @returns {Promise<{id: number, status: string, beansprucht: boolean}>}
 */
export async function stelleChatZu(db, transport, id, { jetzt = Date.now() } = {}) {
  const ergebnis = await stelleGruppeZu(db, transport, [id], jetzt);
  if (ergebnis?.length) return { id, status: ergebnis[0].status, beansprucht: true };
  const aktuell = getChatLog(db, id);
  return { id, status: aktuell ? aktuell.status : 'fehlgeschlagen', beansprucht: false, ...(ergebnis === null ? { zurueckgehalten: true } : {}) };
}

// Zählt die Ergebnisse je Zeile in die Bilanz.
function zaehle(bilanz, ergebnis) {
  for (const { status } of ergebnis ?? []) {
    if (status === 'versendet') bilanz.versendet += 1;
    else if (status === 'fehlgeschlagen') bilanz.fehlgeschlagen += 1;
    else bilanz.wiederholung += 1;
  }
}

/**
 * Stellt alle fälligen Chat-Zeilen zu (höchstens 200 je Lauf), je Person gebündelt in einer Nachricht. Ein Fehler bei einer
 * Person bricht den Lauf für die übrigen nicht ab (die Sperre ihrer Zeilen läuft ab, der nächste Lauf versucht es wieder).
 * @param {{jetzt?: number, publicBaseUrl?: string|null}} [optionen] `publicBaseUrl` für den Aufgaben-Verweis in Sammelnachrichten
 * @returns {Promise<{versendet: number, wiederholung: number, fehlgeschlagen: number}>} Zählung je Zeile
 */
export async function stelleFaelligeChatsZu(db, transport, { jetzt = Date.now(), publicBaseUrl = null } = {}) {
  const bilanz = { versendet: 0, wiederholung: 0, fehlgeschlagen: 0 };
  if (istWartungsmodusAktiv(db)) return bilanz;
  const gruppen = new Map();
  for (const { id, person_id } of listFaelligeChats(db, iso(jetzt), MAX_ZEILEN_PRO_LAUF)) {
    if (!gruppen.has(person_id)) gruppen.set(person_id, []);
    gruppen.get(person_id).push(id);
  }
  for (const [personId, ids] of gruppen) {
    try {
      zaehle(bilanz, await stelleGruppeZu(db, transport, ids, jetzt, { publicBaseUrl }));
    } catch (err) {
      console.error(`Chat-Zustellung für Person ${personId} fehlgeschlagen, der nächste Lauf versucht es wieder`, err);
    }
  }
  return bilanz;
}

/**
 * Personen, deren Chat-Digest jetzt fällig ist, mit ihren wartenden ('geplant', nicht gesperrten) Zeilen. Fällig nach der
 * aktuellen Chat-Taktung (kanalwahl.taktFuer/digestFaellig); wer inzwischen «sofort» gewählt hat, bekommt das Geplante gleich.
 * @returns {{personId: string, ids: number[]}[]}
 */
export function faelligeChatDigests(db, jetzt = Date.now()) {
  const gruppen = new Map();
  const zeilen = db.prepare(
    "SELECT id, person_id, eingereiht_am FROM chat_log WHERE status = 'geplant' AND (sperre_bis IS NULL OR sperre_bis <= ?) ORDER BY id"
  ).all(iso(jetzt));
  for (const z of zeilen) {
    if (!gruppen.has(z.person_id)) gruppen.set(z.person_id, []);
    gruppen.get(z.person_id).push(z);
  }
  const faellig = [];
  for (const [personId, eigene] of gruppen) {
    const takt = taktFuer(db, personId, 'chat');
    const aeltesteZeile = eigene.reduce((m, z) => (m == null || z.eingereiht_am < m ? z.eingereiht_am : m), null);
    const zuletztAm = getKanalTakt(db, personId, 'chat')?.digest_zuletzt_am ?? null;
    if (takt.taktung === 'sofort' || digestFaellig(takt, { jetzt, zuletztAm, aeltesteZeile })) {
      faellig.push({ personId, ids: eigene.map((z) => z.id) });
    }
  }
  return faellig;
}

/**
 * Chat-Digest: je Person mit fälligem Digest eine Sammelnachricht über alle wartenden Zeilen; danach `digest_zuletzt_am`.
 * Endgültiger Fehlschlag: Rückfall als Mail je Zeile; vorübergehender: Wiederholung über stelleFaelligeChatsZu.
 * @param {{jetzt?: number, publicBaseUrl?: string|null}} [optionen]
 * @returns {Promise<{versendet: number, wiederholung: number, fehlgeschlagen: number}>} Zählung je Zeile
 */
export async function stelleChatDigestsZu(db, transport, { jetzt = Date.now(), publicBaseUrl = null } = {}) {
  const bilanz = { versendet: 0, wiederholung: 0, fehlgeschlagen: 0 };
  if (istWartungsmodusAktiv(db)) return bilanz;
  for (const { personId, ids } of faelligeChatDigests(db, jetzt)) {
    try {
      const ergebnis = await stelleGruppeZu(db, transport, ids, jetzt, { status: 'geplant', publicBaseUrl });
      if (!ergebnis?.length) continue;
      markiereDigestGesendet(db, personId, 'chat', iso(jetzt));
      zaehle(bilanz, ergebnis);
    } catch (err) {
      console.error(`Chat-Digest für Person ${personId} fehlgeschlagen, der nächste Lauf versucht es wieder`, err);
    }
  }
  return bilanz;
}
