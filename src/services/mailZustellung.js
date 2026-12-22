// Zustellung der Benachrichtigungen über `mail_log` (Outbox mit Wiederholung) – Funktionsweise im Kommentar direkt unterhalb; Auslöser: Job mail-zustellung.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { listMailAnhaenge, listGeplantMailsGruppiertNachEmpfaenger } from '../db/mailLogRepo.js';
import { getKanalTakt, markiereDigestGesendet } from '../db/chatRepo.js';
import { getVorlage, renderTemplate } from './mailTemplates.js';
import { mailLinksAktiv } from './mailVerweis.js';
import { benachrichtigungFuer } from './benachrichtigung.js';
import { istWartungsmodusAktiv } from './wartungsmodus.js';
import { digestFaellig, istGueltigeUhrzeit, personFuerChat, taktFuer } from './kanalwahl.js';
// Zyklischer Import (chatZustellung.js nutzt Bausteine von hier); unkritisch, beide Seiten verwenden die Bindungen erst zur Laufzeit.
import { holeChatTransport, stelleChatZu } from './chatZustellung.js';

// Persistente Zustellung aller Benachrichtigungen über mail_log (Outbox-Muster).
//
// Status einer mail_log-Zeile:
//   'eingereiht'     dauerhaft gespeichert, wartet auf den (ersten oder nächsten) SMTP-Versuch
//   'geplant'        dauerhaft gespeichert, wartet auf den Digest (Empfänger bündelt täglich/wöchentlich)
//   'versendet'      der SMTP-Server hat die Nachricht angenommen
//   'fehlgeschlagen' endgültig: Wiederholungen ausgeschöpft oder nicht zustellbar (z.B. Vorlage
//                    nicht renderbar) -- nur noch manuell über /admin/mails wiederholbar
//
// - Einreihen ist synchron und kann in derselben Transaktion wie der fachliche Marker erfolgen
//   (z.B. reminder_gesendet_at): entweder beides ist gespeichert oder nichts.
// - Versand: Zeilen werden unter einer befristeten Sperre (sperre_token/sperre_bis) beansprucht.
//   Parallele Auslöser (Scheduler, manueller Cron-Aufruf, Request) versenden dieselbe Zeile
//   deshalb nicht doppelt. Das Ergebnis wird nur unter demselben Token gespeichert.
// - Fehler pro Zeile (= pro Empfänger) führen zu einem Wiederholungsversuch mit wachsendem
//   Abstand (BASIS_BACKOFF_MS * 2^(Versuch-1), höchstens MAX_BACKOFF_MS), bis
//   mail_zustellung_max_versuche erreicht ist. Erfolgreiche Empfänger werden nie erneut bedient.
// - Prozessneustart: Zeilen bleiben 'eingereiht'/'geplant' und werden vom Job mail-zustellung
//   aufgegriffen; eine Sperre eines abgestürzten Prozesses läuft nach SPERRE_MS ab.
// - Restrisiko (mindestens einmal, nicht genau einmal): stürzt der Prozess ab, nachdem der
//   SMTP-Server die Nachricht angenommen hat, aber bevor 'versendet' gespeichert ist, wird die
//   Nachricht nach Ablauf der Sperre erneut versendet. SMTP bietet keine Idempotenz, die das
//   ausschliessen könnte.
// - Anhänge (mail_anhaenge, nur Einzelmails, nicht im Digest): gespeichert werden Pfad und SHA-256. Die Datei wird bei jedem
//   Versuch neu gelesen und geprüft; fehlt sie oder stimmt der Hash nicht, zählt das als gewöhnlicher Fehlversuch.

// Dauer der Sperre einer beanspruchten Zeile, Basis und Obergrenze des Wiederholungsabstands, Standard-Höchstzahl der Versuche
// und Höchstzahl Zeilen je Lauf.
export const SPERRE_MS = 10 * 60 * 1000;
export const BASIS_BACKOFF_MS = 5 * 60 * 1000;
export const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const STANDARD_MAX_VERSUCHE = 8;
const MAX_ZEILEN_PRO_LAUF = 200;

// Millisekunden → ISO-Zeitpunkt.
function iso(ms) {
  return new Date(ms).toISOString();
}

// Maximale Zahl Zustellversuche (admin_config `mail_zustellung_max_versuche`, Standard 8).
export function maxVersuche(db) {
  const wert = Number(getConfigValue(db, 'mail_zustellung_max_versuche'));
  return Number.isInteger(wert) && wert >= 1 ? wert : STANDARD_MAX_VERSUCHE;
}

// Wartezeit bis zum nächsten Versuch: 5 Min · 2^(Versuch-1), höchstens 6 Stunden.
export function wartezeitNachVersuch(versuche) {
  return Math.min(MAX_BACKOFF_MS, BASIS_BACKOFF_MS * 2 ** Math.max(0, versuche - 1));
}

// Führt `action` in einer Transaktion aus; läuft schon eine, gehört die Aktion dazu.
export function inTransaktion(db, action) {
  if (db.isTransaction) return action();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

// Legt die Mail dauerhaft in `mail_log` ab ('eingereiht' für den sofortigen Versand, 'geplant' für den Digest), samt Anhängen
// ({dateiname, pfad, sha256}) in derselben Transaktion. Anhänge gibt es nur bei sofortigem Versand: `geplant` mit Anhängen wirft,
// weil der Digest sie still weglassen würde. @returns {number} id
export function reiheMailEin(db, { typ, jobId, empfaenger, betreff, text, geplant = false, jetzt = Date.now(), anhaenge = [] }) {
  if (geplant && anhaenge.length) throw new Error('Mails mit Anhängen können nicht für den Digest eingereiht werden.');
  const zeit = iso(jetzt);
  return inTransaktion(db, () => {
    const result = db
      .prepare(
        `INSERT INTO mail_log (typ, job_id, empfaenger, betreff, text, status, versucht_am, eingereiht_am, versuche, naechster_versuch_am)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(typ, jobId ?? null, empfaenger, betreff, text, geplant ? 'geplant' : 'eingereiht', zeit, zeit, geplant ? null : zeit);
    const id = Number(result.lastInsertRowid);
    for (const anhang of anhaenge) {
      db.prepare('INSERT INTO mail_anhaenge (mail_log_id, dateiname, pfad, sha256) VALUES (?, ?, ?, ?)')
        .run(id, anhang.dateiname, anhang.pfad, anhang.sha256);
    }
    return id;
  });
}

// Liest die Anhänge einer Mail im nodemailer-Format. Wirft, wenn eine Datei nicht lesbar ist oder nicht mehr zum gespeicherten
// Hash passt. Die Meldung nennt nur den Dateinamen und ggf. den Fehlercode, nie den Pfad (sie landet im Mail-Protokoll).
async function ladeAnhaenge(db, mailLogId) {
  const anhaenge = [];
  for (const { dateiname, pfad, sha256 } of listMailAnhaenge(db, mailLogId)) {
    let content;
    try {
      content = await readFile(pfad);
    } catch (err) {
      // ENOENT heisst schlicht «fehlt»; jeder andere Code (Rechte, E/A) hilft bei der Fehlersuche.
      const code = err.code && err.code !== 'ENOENT' ? ` (${err.code})` : '';
      throw new Error(`Anhang ${dateiname} fehlt${code}`);
    }
    if (createHash('sha256').update(content).digest('hex') !== sha256) {
      throw new Error(`Anhang ${dateiname} stimmt nicht mit dem gespeicherten Hash überein`);
    }
    anhaenge.push({ filename: dateiname, content, contentType: 'application/pdf' });
  }
  return anhaenge;
}

// Beansprucht die Zeilen mit Status `status` unter einer befristeten Sperre. @returns {{token, zeilen}} nur die tatsächlich beanspruchten Zeilen
function beanspruche(db, ids, status, jetzt) {
  if (!ids.length) return { token: null, zeilen: [] };
  const token = randomUUID();
  const platzhalter = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE mail_log SET sperre_token = ?, sperre_bis = ?
     WHERE id IN (${platzhalter}) AND status = ? AND (sperre_bis IS NULL OR sperre_bis <= ?)`
  ).run(token, iso(jetzt + SPERRE_MS), ...ids, status, iso(jetzt));
  const zeilen = db.prepare('SELECT * FROM mail_log WHERE sperre_token = ? ORDER BY id').all(token);
  return { token, zeilen };
}

// Speichert das Ergebnis eines Versuchs für alle unter `token` beanspruchten Zeilen und liefert
// den neuen Status je Zeile ('versendet' | 'eingereiht' | 'geplant' | 'fehlgeschlagen').
function vermerkeErgebnis(db, zeilen, token, fehler, jetzt) {
  const grenze = maxVersuche(db);
  return inTransaktion(db, () => zeilen.map((zeile) => {
    const versuche = zeile.versuche + 1;
    if (!fehler) {
      db.prepare(
        `UPDATE mail_log SET status = 'versendet', versuche = ?, versucht_am = ?, versendet_am = ?, fehler_details = NULL,
           naechster_versuch_am = NULL, sperre_token = NULL, sperre_bis = NULL WHERE id = ? AND sperre_token = ?`
      ).run(versuche, iso(jetzt), iso(jetzt), zeile.id, token);
      return 'versendet';
    }
    const endgueltig = versuche >= grenze;
    const status = endgueltig ? 'fehlgeschlagen' : zeile.status;
    const details = endgueltig ? `${fehler} (nach ${versuche} Versuchen aufgegeben)` : `${fehler} (Versuch ${versuche} von ${grenze})`;
    db.prepare(
      `UPDATE mail_log SET status = ?, versuche = ?, versucht_am = ?, fehler_details = ?, naechster_versuch_am = ?,
         sperre_token = NULL, sperre_bis = NULL WHERE id = ? AND sperre_token = ?`
    ).run(status, versuche, iso(jetzt), details, endgueltig ? null : iso(jetzt + wartezeitNachVersuch(versuche)), zeile.id, token);
    return status;
  }));
}

function fehlerText(err) {
  return (err && err.message) || String(err) || 'Versand fehlgeschlagen';
}

// Ein Versuch für genau eine 'eingereiht'-Zeile. Ist die Zeile gerade von einem anderen Auslöser
// beansprucht oder schon erledigt, wird nichts versendet und der aktuelle Status gemeldet.
export async function stelleMailZu(db, mailer, id, { jetzt = Date.now() } = {}) {
  // Wartungsmodus: nichts versenden, die Zeile nicht beanspruchen und keinen Versuch zählen.
  if (istWartungsmodusAktiv(db)) return { id, status: 'eingereiht', beansprucht: false, zurueckgehalten: true };
  const { token, zeilen } = beanspruche(db, [id], 'eingereiht', jetzt);
  if (!zeilen.length) {
    const aktuell = db.prepare('SELECT status FROM mail_log WHERE id = ?').get(id);
    return { id, status: aktuell ? aktuell.status : 'fehlgeschlagen', beansprucht: false };
  }
  const zeile = zeilen[0];
  let fehler = null;
  try {
    const attachments = await ladeAnhaenge(db, zeile.id);
    await mailer.sendMail({ to: zeile.empfaenger, subject: zeile.betreff, text: zeile.text, ...(attachments.length ? { attachments } : {}) });
  } catch (err) {
    fehler = fehlerText(err);
  }
  const [status] = vermerkeErgebnis(db, zeilen, token, fehler, jetzt);
  return { id, status, beansprucht: true, ...(fehler ? { fehler } : {}) };
}

// Leere Zählung eines Laufs (versendet, Wiederholung, fehlgeschlagen, geplant).
export function neueBilanz() {
  return { versendet: 0, wiederholung: 0, fehlgeschlagen: 0, geplant: 0 };
}

// true, wenn Wiederholungen oder endgültige Fehler angefallen sind.
export function bilanzHatFehler(bilanz) {
  return bilanz.wiederholung + bilanz.fehlgeschlagen > 0;
}

// Zählung als Satz für das Cron-Protokoll.
export function bilanzText(bilanz) {
  return `Mails versendet: ${bilanz.versendet}, zur Wiederholung eingereiht: ${bilanz.wiederholung}, endgültig fehlgeschlagen: ${bilanz.fehlgeschlagen}, für Digest geplant: ${bilanz.geplant}`;
}

// Zählt einen Status in die Bilanz ein.
function zaehle(bilanz, status) {
  if (status === 'versendet') bilanz.versendet += 1;
  else if (status === 'fehlgeschlagen') bilanz.fehlgeschlagen += 1;
  else if (status === 'geplant') bilanz.geplant += 1;
  else bilanz.wiederholung += 1;
}

// Stellt bereits eingereihte Einträge ({ id, status, chat? }) zu -- 'geplant' bleibt dem Digest überlassen. 'chat' (nur Chat, keine
// mail_log-Zeile, id null) ist kein Mailversand und wird nicht gezählt. Fällige Chat-Zeilen ('eingereiht') gehen danach im
// Hintergrund über den registrierten Chat-Transport hinaus (ohne darauf zu warten, damit Anfragen nicht an Chat-Zeitlimits
// hängen); ohne Transport, vor Ende der Ruhezeit oder bei Fehlern holt sie die Chat-Zustellung später (nicht in der Bilanz).
export async function stelleEintraegeZu(db, mailer, eintraege, bilanz = neueBilanz()) {
  for (const eintrag of eintraege) {
    if (eintrag.status === 'chat' || eintrag.id == null) continue;
    if (eintrag.status === 'geplant') {
      zaehle(bilanz, 'geplant');
      continue;
    }
    const ergebnis = await stelleMailZu(db, mailer, eintrag.id);
    zaehle(bilanz, ergebnis.status);
  }
  const transport = holeChatTransport();
  const chatIds = eintraege.filter((e) => e.chat?.status === 'eingereiht').map((e) => e.chat.id);
  if (transport && chatIds.length) {
    void (async () => {
      for (const id of chatIds) {
        try { await stelleChatZu(db, transport, id); }
        catch (err) { console.error('Chat-Sofortzustellung fehlgeschlagen, die Chat-Zustellung wiederholt', err); }
      }
    })();
  }
  return bilanz;
}

// Digest-Vorlage; wirft, wenn Betreff oder Text fehlt.
export function ladeDigestVorlage(db) {
  const vorlage = getVorlage(db, 'digest');
  if (!vorlage.betreff || !vorlage.text) {
    throw new Error('Digest-Vorlage ist unvollständig (Betreff oder Text fehlt)');
  }
  return vorlage;
}

// Setzt wartende Digest-Zeilen sichtbar auf 'fehlgeschlagen', wenn die Digest-Vorlage selbst
// nicht renderbar ist -- das beträfe jeden Empfänger gleich und würde sonst endlos warten.
export function markiereDigestZeilenFehlgeschlagen(db, zeilen, meldung, jetzt = Date.now()) {
  inTransaktion(db, () => {
    for (const zeile of zeilen) {
      db.prepare(
        `UPDATE mail_log SET status = 'fehlgeschlagen', fehler_details = ?, versucht_am = ?, naechster_versuch_am = NULL
         WHERE id = ? AND status = 'geplant' AND (sperre_bis IS NULL OR sperre_bis <= ?)`
      ).run(meldung, iso(jetzt), zeile.id, iso(jetzt));
    }
  });
}

// Wort für %zusammenfassung%; bei "sofort" (einmalige Zustellung nach dem Wechsel) neutral.
// (Siehe Kommentar oben.)
export function zusammenfassungsWort(wert) {
  return wert === 'woechentlich' ? 'wöchentliche' : wert === 'taeglich' ? 'tägliche' : 'gesammelte';
}

// Stellt die wartenden ('geplant') Mails einer Adresse sofort als eine Digest-Mail zu (Wechsel auf
// "sofort" durch die Person oder die Administration). `vorher` ist die bisherige wirksame Wahl und
// bestimmt das Wort in %zusammenfassung%. Liefert { zugestellt, fehlgeschlagen }.
export async function stelleWartendeSofortZu(db, config, mailer, email, { vorher = null } = {}) {
  const adresse = String(email ?? '').trim().toLowerCase();
  if (!adresse) return { zugestellt: 0, fehlgeschlagen: 0 };
  const zeilen = db
    .prepare("SELECT id, empfaenger FROM mail_log WHERE status = 'geplant' AND LOWER(TRIM(empfaenger)) = ? ORDER BY versucht_am, id")
    .all(adresse);
  if (!zeilen.length) return { zugestellt: 0, fehlgeschlagen: 0 };
  let vorlage;
  try {
    vorlage = ladeDigestVorlage(db);
  } catch (err) {
    console.error('Sofort-Zustellung: Digest-Vorlage unbrauchbar', err);
    return { zugestellt: 0, fehlgeschlagen: zeilen.length };
  }
  const status = await stelleDigestZu(db, config, mailer, {
    empfaenger: zeilen[0].empfaenger,
    ids: zeilen.map((z) => z.id),
    vorlage,
    zusammenfassung: zusammenfassungsWort(vorher),
  });
  if (status === 'versendet') return { zugestellt: zeilen.length, fehlgeschlagen: 0 };
  return { zugestellt: 0, fehlgeschlagen: status === null ? 0 : zeilen.length };
}

// Ein Digest-Versuch für einen Empfänger über die übergebenen 'geplant'-Zeilen. Liefert
// 'versendet' | 'geplant' (Wiederholung vorgesehen) | 'fehlgeschlagen' | null (nichts beansprucht).
export async function stelleDigestZu(db, config, mailer, { empfaenger, ids, vorlage, jetzt = Date.now(), zusammenfassung = null }) {
  // Wartungsmodus: wie "nichts beansprucht" -- die Zeilen bleiben 'geplant' und gehen später raus.
  if (istWartungsmodusAktiv(db)) return null;
  const { token, zeilen } = beanspruche(db, ids, 'geplant', jetzt);
  if (!zeilen.length) return null;
  const variablen = {
    empfaengerName: empfaenger,
    anzahl: zeilen.length,
    eintraege: zeilen.map((z) => (z.job_id != null ? `- ${z.betreff} (Job #${z.job_id})` : `- ${z.betreff}`)).join('\n'),
    link: `${config.publicBaseUrl}/pool`,
    // Aktuelle Wahl des Empfängers (auch bei Wiederholungen): "Wöchentliche" nur bei wöchentlich.
    zusammenfassung: zusammenfassung ?? zusammenfassungsWort(benachrichtigungFuer(db, empfaenger)),
    einstellungenLink: `${config.publicBaseUrl}/meine-benachrichtigungen`,
    portalName: getConfigValue(db, 'seiten_titel') || 'Freigabeportal',
  };
  let fehler = null;
  try {
    await mailer.sendMail({ to: empfaenger, subject: renderTemplate(vorlage.betreff, variablen, { links: mailLinksAktiv(db) }), text: renderTemplate(vorlage.text, variablen, { links: mailLinksAktiv(db) }) });
  } catch (err) {
    fehler = fehlerText(err);
  }
  const status = vermerkeErgebnis(db, zeilen, token, fehler, jetzt);
  return status.includes('fehlgeschlagen') ? 'fehlgeschlagen' : status[0];
}

// Gruppiert mail_log-Zeilen nach Empfängeradresse.
export function gruppiereNachEmpfaenger(zeilen) {
  const gruppen = new Map();
  for (const zeile of zeilen) {
    if (!gruppen.has(zeile.empfaenger)) gruppen.set(zeile.empfaenger, []);
    gruppen.get(zeile.empfaenger).push(zeile);
  }
  return gruppen;
}

// true, wenn Mails zur Zustellung oder Wiederholung fällig sind (Statusseite).
export function hatFaelligeMails(db, jetzt = Date.now()) {
  return db
    .prepare(
      `SELECT 1 FROM mail_log WHERE naechster_versuch_am <= ? AND (sperre_bis IS NULL OR sperre_bis <= ?)
       AND (status = 'eingereiht' OR (status = 'geplant' AND versuche > 0)) LIMIT 1`
    )
    .get(iso(jetzt), iso(jetzt)) != null;
}

// Wiederholungslauf: fällige Einzelmails und fällige Digest-Wiederholungen (erste Digest-Zustellung
// bleibt dem täglichen mail-digest-Termin vorbehalten).
export async function stelleFaelligeMailsZu(db, config, mailer, { jetzt = Date.now() } = {}) {
  const bilanz = neueBilanz();
  const einzel = db
    .prepare(
      `SELECT id FROM mail_log WHERE status = 'eingereiht' AND naechster_versuch_am <= ? AND (sperre_bis IS NULL OR sperre_bis <= ?)
       ORDER BY naechster_versuch_am, id LIMIT ?`
    )
    .all(iso(jetzt), iso(jetzt), MAX_ZEILEN_PRO_LAUF);
  for (const { id } of einzel) {
    const ergebnis = await stelleMailZu(db, mailer, id, { jetzt });
    if (ergebnis.beansprucht) zaehle(bilanz, ergebnis.status);
  }

  const digestZeilen = db
    .prepare(
      `SELECT * FROM mail_log WHERE status = 'geplant' AND versuche > 0 AND naechster_versuch_am <= ? AND (sperre_bis IS NULL OR sperre_bis <= ?)
       ORDER BY id LIMIT ?`
    )
    .all(iso(jetzt), iso(jetzt), MAX_ZEILEN_PRO_LAUF);
  let digestEmpfaenger = 0;
  if (digestZeilen.length) {
    let vorlage;
    try {
      vorlage = ladeDigestVorlage(db);
    } catch (err) {
      markiereDigestZeilenFehlgeschlagen(db, digestZeilen, `Digest-Vorlage konnte nicht gerendert werden: ${err.message}`);
      bilanz.fehlgeschlagen += digestZeilen.length;
      return { ...bilanz, digestEmpfaenger };
    }
    for (const [empfaenger, zeilen] of gruppiereNachEmpfaenger(digestZeilen)) {
      const status = await stelleDigestZu(db, config, mailer, { empfaenger, ids: zeilen.map((z) => z.id), vorlage, jetzt });
      if (status === null) continue;
      digestEmpfaenger += 1;
      zaehle(bilanz, status === 'geplant' ? 'eingereiht' : status);
    }
  }
  return { ...bilanz, digestEmpfaenger };
}

// --- Persönliche Mail-Digest-Uhrzeit ---
// Wer genau eine aktive Person zu ihrer Adresse ist und für den Kanal Mail eine eigene Uhrzeit gewählt hat
// (person_kanal_takt.uhrzeit), bekommt den Mail-Digest nicht im täglichen Lauf mail-digest, sondern im 5-Minuten-Lauf
// mail-zustellung zur eigenen Zeit (kanalwahl.digestFaellig, Versand wie bisher über stelleDigestZu). Geteilte Adressen und
// Personen ohne eigene Uhrzeit bleiben beim Tageslauf.

/** Die Person mit eigener Mail-Digest-Uhrzeit zu einer Adresse, sonst null. */
export function personMitEigenerMailDigestZeit(db, email) {
  const person = personFuerChat(db, email);
  if (!person) return null;
  return istGueltigeUhrzeit(getKanalTakt(db, person.churchtools_person_id, 'mail')?.uhrzeit) ? person : null;
}

/**
 * Jetzt fällige persönliche Mail-Digests (wer inzwischen «sofort» gewählt hat, bekommt das Geplante gleich).
 * @returns {{empfaenger: string, personId: string, taktung: string, zeilen: object[]}[]}
 */
export function faelligePersoenlicheMailDigests(db, jetzt = Date.now()) {
  const faellig = [];
  for (const [empfaenger, zeilen] of listGeplantMailsGruppiertNachEmpfaenger(db)) {
    const person = personMitEigenerMailDigestZeit(db, empfaenger);
    if (!person) continue;
    const personId = person.churchtools_person_id;
    const takt = taktFuer(db, personId, 'mail');
    const aeltesteZeile = zeilen.reduce((m, z) => { const t = z.eingereiht_am ?? z.versucht_am; return m == null || t < m ? t : m; }, null);
    const zuletztAm = getKanalTakt(db, personId, 'mail')?.digest_zuletzt_am ?? null;
    if (takt.taktung === 'sofort' || digestFaellig(takt, { jetzt, zuletztAm, aeltesteZeile })) {
      faellig.push({ empfaenger, personId, taktung: takt.taktung, zeilen });
    }
  }
  return faellig;
}

/**
 * Stellt die fälligen persönlichen Mail-Digests zu und merkt `digest_zuletzt_am` (Kanal mail).
 * @returns {Promise<{versendet: number, wiederholung: number, fehlgeschlagen: number}>} Zählung je Empfänger
 */
export async function stellePersoenlicheMailDigestsZu(db, config, mailer, { jetzt = Date.now() } = {}) {
  const bilanz = { versendet: 0, wiederholung: 0, fehlgeschlagen: 0 };
  if (istWartungsmodusAktiv(db)) return bilanz;
  const faellig = faelligePersoenlicheMailDigests(db, jetzt);
  if (!faellig.length) return bilanz;
  let vorlage;
  try {
    vorlage = ladeDigestVorlage(db);
  } catch (err) {
    // Wie im Tageslauf: sichtbar fehlgeschlagen, einzeln über /admin/mails wiederholbar.
    markiereDigestZeilenFehlgeschlagen(db, faellig.flatMap((f) => f.zeilen), `Digest-Vorlage konnte nicht gerendert werden: ${err.message}`, jetzt);
    bilanz.fehlgeschlagen += faellig.length;
    return bilanz;
  }
  for (const f of faellig) {
    try {
      const status = await stelleDigestZu(db, config, mailer, {
        empfaenger: f.empfaenger, ids: f.zeilen.map((z) => z.id), vorlage, jetzt, zusammenfassung: zusammenfassungsWort(f.taktung),
      });
      if (status === null) continue;
      markiereDigestGesendet(db, f.personId, 'mail', iso(jetzt));
      if (status === 'versendet') bilanz.versendet += 1;
      else if (status === 'fehlgeschlagen') bilanz.fehlgeschlagen += 1;
      else bilanz.wiederholung += 1;
    } catch (err) {
      console.error(`Persönlicher Mail-Digest für ${f.empfaenger} fehlgeschlagen, der nächste Lauf versucht es wieder`, err);
    }
  }
  return bilanz;
}
