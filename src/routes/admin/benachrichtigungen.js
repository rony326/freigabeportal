// Admin-Seite "Benachrichtigungen": ein Ereignis pro URL mit den Blöcken Wann (Zeiten/Schwellen),
// Wer (Zusatzempfänger) und Was (Mail-Vorlage), bei abschaltbaren Ereignissen mit Ein-/Ausschalter. Ersetzt /admin/eskalation und
// /admin/mail-einstellungen; die Werte liegen weiter in admin_config.
import { Router } from 'express';
import { DEFAULTS, getConfigValue, setConfigValue } from '../../db/adminConfigRepo.js';
import { listActivePersons } from '../../db/personenRepo.js';
import { listRecentCronLog } from '../../db/cronLogRepo.js';
import { listGeplantMailsGruppiertNachEmpfaenger } from '../../db/mailLogRepo.js';
import { BEREICHE, EREIGNISSE, findeEreignis } from '../../services/benachrichtigungsEreignisse.js';
import { TYP_ZU_KEY_INFIX } from '../../services/mailTemplates.js';
import { renderBenachrichtigung, sendRenderedMail } from '../../services/notify.js';
import { validateEmpfaengerListe, empfaengerZeilen, empfaengerAnzeige, adminAdressen, EMPFAENGER_GRUPPEN } from '../../services/empfaenger.js';
import { parseEmpfaengerListe, meldeAuditEmpfaengerWechsel, meldeAuditNachweisAenderung } from '../../services/auditNachweisJobs.js';
import { BENACHRICHTIGUNG_WERTE, WOCHENTAG_NAMEN, benachrichtigungFuer } from '../../services/benachrichtigung.js';
import { stelleWartendeSofortZu } from '../../services/mailZustellung.js';
import { runMailDigestJob } from '../../services/cronJobs.js';
import { kreditorNameVariablen } from '../../services/kreditorFelder.js';
import { currentAuditActor } from '../../services/auditContext.js';
import { CHAT_VARIABLEN, chatVorlageKey, renderChatText, chatLinksAktiv } from '../../services/chatTexte.js';
import { CHAT_AUSGESCHLOSSENE_TYPEN, chatStandardBereiche } from '../../services/kanalwahl.js';
import { sendeTestnachricht } from '../../services/chatKonto.js';
import { holeChatTransport } from '../../services/chatZustellung.js';
import { verweisFuerLink } from '../../services/mailVerweis.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';

// Basis-URL; DIGEST_LOG_LIMIT = Anzahl angezeigter Läufe des Zusammenfassungs-Jobs; STANDARD_WAHL = Auswahl für den Standard der Bündelung; TESTMAIL_HINWEISE = Meldungen zum Testversand.
const BASIS = '/admin/benachrichtigungen';
const DIGEST_LOG_LIMIT = 10;
const STANDARD_WAHL = [['sofort', 'Sofort'], ['taeglich', 'Täglich'], ['woechentlich', 'Wöchentlich']];
const TESTMAIL_HINWEISE = {
  versendet: { art: 'success', text: (mail) => `Test-Mail an ${mail} verschickt.` },
  eingereiht: { art: 'warning', text: (mail) => `Die Test-Mail an ${mail} konnte noch nicht zugestellt werden, das Portal versucht es erneut.` },
  fehlgeschlagen: { art: 'danger', text: (mail) => `Die Test-Mail an ${mail} konnte nicht zugestellt werden. Prüfe das Mail-Protokoll.` },
  'keine-adresse': { art: 'danger', text: () => 'Für dein Konto ist keine E-Mail-Adresse hinterlegt.' },
};

// Chat: Anzeigenamen der erlaubten Variablen und Beispielwerte für die Vorschau (nur Ereignis, Belegart, Vorgangsnummer und Link).
const CHAT_VARIABLEN_LABELS = {
  empfaengerName: 'Name', belegArt: 'Belegart', vorgangsnummer: 'Vorgangsnummer', link: 'Link oder Verweis', portalName: 'Portalname', stunden: 'Stunden',
};
const CHAT_BEISPIELE = { empfaengerName: 'Anna Muster', belegArt: 'Rechnung', vorgangsnummer: '4711', link: 'https://portal.example/pool', portalName: 'Freigabeportal', stunden: '24' };
const CHAT_TEXT_MAX = 500;
// Bereiche, die mindestens ein chatfähiges Ereignis haben (wie in «Meine Benachrichtigungen»).
const CHAT_BEREICHE = BEREICHE.filter((b) => EREIGNISSE.some((e) => e.bereich === b && !CHAT_AUSGESCHLOSSENE_TYPEN.has(e.vorlagenTyp ?? e.id)));
// Mailtyp (bzw. id) des Ereignisses, wenn es einen Chat-Text hat; sonst null (ausgeschlossene Typen, Ereignisse ohne Chat-Vorlage).
const chatTypVon = (ereignis) => {
  const typ = ereignis.vorlagenTyp ?? ereignis.id;
  return !CHAT_AUSGESCHLOSSENE_TYPEN.has(typ) && Object.hasOwn(DEFAULTS, chatVorlageKey(typ)) ? typ : null;
};

// Prüfregeln pro Einheit der Ereignis-Definition. Sonderfälle der Zusammenfassung über den Schlüssel.
const ZAHL_REGELN = {
  mail_digest_wochentag: { muster: /^\d+$/, gueltig: (n) => n >= 1 && n <= 7, fehler: 'muss zwischen Montag und Sonntag liegen' },
  mail_batching_stunde: { muster: /^\d+$/, gueltig: (n) => n <= 23, fehler: 'muss eine Ganzzahl zwischen 0 und 23 sein' },
  mail_batching_minute: { muster: /^\d+$/, gueltig: (n) => n <= 59, fehler: 'muss eine Ganzzahl zwischen 0 und 59 sein' },
  Stunden: { muster: /^\d+$/, gueltig: (n) => n > 0, fehler: 'muss eine positive Ganzzahl sein' },
  Anzahl: { muster: /^\d+$/, gueltig: (n) => n > 0, fehler: 'muss eine positive Ganzzahl sein' },
  Tage: { muster: /^\d+$/, gueltig: (n) => n > 0, fehler: 'muss eine positive Ganzzahl sein' },
  Faktor: { muster: /^\d+(\.\d+)?$/, gueltig: (n) => n > 1, fehler: 'muss eine Zahl grösser als 1 sein (Dezimalpunkt, z. B. 2.5)' },
  CHF: { muster: /^\d+(\.\d{1,2})?$/, gueltig: (n) => n >= 0, fehler: 'muss ein Betrag ab 0 sein (Dezimalpunkt, z. B. 500 oder 99.50)' },
};

const vorlagenKeys = (ereignis) => {
  const infix = TYP_ZU_KEY_INFIX[ereignis.vorlagenTyp];
  return { betreff: `mail_vorlage_${infix}_betreff`, text: `mail_vorlage_${infix}_text` };
};
// Textareas kommen als CRLF: auf LF vereinheitlichen, damit Vergleiche und Mails konsistent sind.
const normalisiereText = (wert) => String(wert ?? '').replace(/\r\n?/g, '\n').trim();
// Beispielwerte aller Variablen eines Ereignisses (für Vorschau und Testmail).
function beispielVariablen(ereignis) {
  const werte = Object.fromEntries(ereignis.variablen.map((v) => [v.name, v.beispiel]));
  // Ältere angepasste Vorlagen nutzen noch %debitorName%: wie beim Versand mitbefüllen.
  return werte.kreditorName === undefined ? werte : { ...werte, ...kreditorNameVariablen(werte.kreditorName) };
}
const nurEmail = (ereignis) => ereignis.empfaengerArt === 'nurEmail';

// Daten für public/js/benachrichtigungen.js (Empfänger-Auswahl, Live-Vorschau). Personen nur so
// viel wie nötig: aktive mit Mailadresse, id und Name. Bei nurEmail weder Personen noch Gruppen.
function browserDaten(db, ereignis, werte, empfaengerListe, chatBeispiele = null) {
  const mitPicker = Boolean(ereignis.empfaengerKey) && !nurEmail(ereignis);
  const portalName = getConfigValue(db, 'seiten_titel') || 'Freigabeportal';
  const hinweis = (e) => (e.unbekannt ? 'unbekannt' : e.inaktiv ? 'inaktiv' : null);
  const zeilen = empfaengerZeilen(werte.empfaenger);
  const daten = {
    nurEmail: nurEmail(ereignis),
    personen: mitPicker
      ? listActivePersons(db).filter((p) => p.email).map((p) => ({ id: p.churchtools_person_id, name: `${p.vorname ?? ''} ${p.nachname ?? ''}`.trim() }))
      : [],
    gruppen: mitPicker ? Object.entries(EMPFAENGER_GRUPPEN).map(([wert, label]) => ({ wert, label })).sort((a, b) => a.label.localeCompare(b.label, 'de')) : [],
    // Gespeicherte Zeilen mit lesbarem Namen (auch inaktive/unbekannte Personen) für die Kärtchen.
    anzeige: empfaengerListe.map((e, i) => ({ wert: zeilen[i], label: e.label, hinweis: hinweis(e) })),
    beispiele: ereignis.vorlagenTyp ? { ...beispielVariablen(ereignis), portalName } : {},
    chatBeispiele,
  };
  // In <script type="application/json">: "<" maskieren, damit kein Wert das Element beendet.
  return JSON.stringify(daten).replace(/</g, '\\u003c');
}
// Audit-Empfänger sind kommagetrennt gespeichert; im Formular eine Adresse pro Zeile.
const auditAdressen = (wert) => parseEmpfaengerListe(String(wert ?? '').replace(/\r?\n|\r/g, ','));

// true, wenn die Vorlage des Ereignisses vom Standard abweicht.
function istAngepasst(db, ereignis) {
  if (!ereignis.vorlagenTyp) return false;
  const keys = vorlagenKeys(ereignis);
  return getConfigValue(db, keys.betreff) !== DEFAULTS[keys.betreff] || getConfigValue(db, keys.text) !== DEFAULTS[keys.text];
}

// Aktuelle Einstellungen eines Ereignisses (Schalter, Zeiten/Schwellen, Zusatzempfänger, Vorlage) aus admin_config.
function gespeicherteWerte(db, ereignis) {
  const zeit = Object.fromEntries(ereignis.zeitKeys.map(({ key }) => [key, getConfigValue(db, key) ?? DEFAULTS[key] ?? '']));
  let empfaenger = '';
  if (ereignis.empfaengerKey) {
    const roh = getConfigValue(db, ereignis.empfaengerKey) ?? '';
    empfaenger = nurEmail(ereignis) ? parseEmpfaengerListe(roh).adressen.join('\n') : empfaengerZeilen(roh).join('\n');
  }
  const vorlage = ereignis.vorlagenTyp
    ? { betreff: getConfigValue(db, vorlagenKeys(ereignis).betreff) ?? '', text: getConfigValue(db, vorlagenKeys(ereignis).text) ?? '' }
    : { betreff: '', text: '' };
  const aktiv = ereignis.schalter ? getConfigValue(db, ereignis.schalter.key) === '1' : null;
  return { aktiv, zeit, empfaenger, ...vorlage };
}

// Prüft das Formular eines Ereignisses. Liefert die zu speichernden Werte (normalisiert) und Fehler.
function pruefeFormular(db, ereignis, body) {
  const errors = [];
  const eingabe = { zeit: {}, empfaenger: String(body.empfaenger ?? ''), betreff: String(body.betreff ?? ''), text: String(body.text ?? '') };
  const speichern = {};

  if (ereignis.schalter) {
    // Eine nicht angehakte Checkbox sendet nichts: fehlt das Feld, ist das Ereignis aus.
    eingabe.aktiv = body.schalter === '1';
    speichern[ereignis.schalter.key] = eingabe.aktiv ? '1' : '0';
  }

  for (const { key, label, einheit } of ereignis.zeitKeys) {
    const wert = String(body[`zeit_${key}`] ?? '').trim();
    eingabe.zeit[key] = wert;
    if (key === 'mail_standard_benachrichtigung') {
      if (BENACHRICHTIGUNG_WERTE.includes(wert)) speichern[key] = wert;
      else errors.push(`${label}: muss sofort, täglich oder wöchentlich sein.`);
      continue;
    }
    const regel = ZAHL_REGELN[key] ?? ZAHL_REGELN[einheit];
    if (!regel) {
      errors.push(`${label}: unbekannte Einheit „${einheit}“, der Wert kann nicht geprüft werden.`);
      continue;
    }
    if (regel.muster.test(wert) && regel.gueltig(Number(wert))) speichern[key] = String(Number(wert));
    else errors.push(`${label}: ${regel.fehler}.`);
  }

  if (ereignis.empfaengerKey) {
    if (nurEmail(ereignis)) {
      const { adressen, ungueltig } = auditAdressen(eingabe.empfaenger);
      if (ungueltig.length > 0) errors.push(`Ungültige Mailadresse: ${ungueltig.join(', ')}. Hier sind nur E-Mail-Adressen möglich.`);
      else if (adressen.length === 0 && !ereignis.empfaengerLeerErlaubt) errors.push('Empfänger: braucht mindestens eine Adresse.');
      speichern[ereignis.empfaengerKey] = adressen.join(', ');
    } else {
      validateEmpfaengerListe(eingabe.empfaenger, 'Empfänger', errors, { db, leerErlaubt: ereignis.empfaengerLeerErlaubt });
      speichern[ereignis.empfaengerKey] = empfaengerZeilen(eingabe.empfaenger).join('\n');
    }
  }

  if (ereignis.vorlagenTyp) {
    const keys = vorlagenKeys(ereignis);
    const betreff = normalisiereText(eingabe.betreff);
    const text = normalisiereText(eingabe.text);
    if (!betreff) errors.push('Betreff darf nicht leer sein.');
    if (!text) errors.push('Text darf nicht leer sein.');
    speichern[keys.betreff] = betreff;
    speichern[keys.text] = text;
  }
  return { errors, eingabe, speichern };
}

// Schreibt die geprüften Werte in admin_config.
function speichereWerte(db, werte) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [key, value] of Object.entries(werte)) setConfigValue(db, key, value);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Änderungen an der Prüfnummer-Vorlage gehen an die Revision (ohne Vorlageninhalt).
// (Siehe Kommentar oben.)
function auditVorlagenAenderungen(db, ereignis, neu) {
  if (ereignis.id !== 'audit-pruefnummer') return [];
  const keys = vorlagenKeys(ereignis);
  const aenderungen = [];
  if (getConfigValue(db, keys.betreff) !== neu[keys.betreff]) aenderungen.push('Betreff der Prüfnummer-Mail wurde geändert');
  if (getConfigValue(db, keys.text) !== neu[keys.text]) aenderungen.push('Text der Prüfnummer-Mail wurde geändert');
  return aenderungen;
}

// Hält den Testversand einer Vorlage im Audit fest.
function schreibeTestmailAudit(db, ereignis, status) {
  const actor = currentAuditActor();
  db.prepare(`INSERT INTO audit_ereignisse (zeitpunkt, person_id, person_name, objekt, objekt_id, aktion, nachher)
    VALUES (?, ?, ?, 'benachrichtigung', ?, 'test_mail', ?)`).run(new Date().toISOString(), actor.id, actor.name, ereignis.id, JSON.stringify({ status }));
}

// Hält Chat-Einstellungen, -Texte und den Test im Audit fest (ohne Geheimnisse: nie Token, nur Schalter und Schlüssel).
function schreibeAudit(db, objektId, aktion, nachher) {
  const actor = currentAuditActor();
  db.prepare(`INSERT INTO audit_ereignisse (zeitpunkt, person_id, person_name, objekt, objekt_id, aktion, nachher)
    VALUES (?, ?, ?, 'benachrichtigung', ?, ?, ?)`).run(new Date().toISOString(), actor.id, actor.name, objektId, aktion, JSON.stringify(nachher));
}

// Admin → Benachrichtigungen (`/admin/benachrichtigungen`, Recht `benachrichtigungen_verwalten`, docs/admin-bereich.md): je Ereignis Fristen/Schwellen, Zusatzempfänger und Mail-Vorlage bearbeiten, auf den Standard zurücksetzen und eine Testmail senden.
// Die Ereignisse sind in services/benachrichtigungsEreignisse.js definiert.
export function createBenachrichtigungenRouter({ db, config, mailer, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // Rendert die Seite eines Ereignisses (Wann/Wer/Was, Vorschau, Listen für den Browser).
  function renderSeite(req, res, status, ereignis, { werte = gespeicherteWerte(db, ereignis), errors = [], chatErrors = [], chatEingabe = null, chatBlockEingabe = null } = {}) {
    const vorschau = ereignis.vorlagenTyp
      ? renderBenachrichtigung(db, ereignis.vorlagenTyp, beispielVariablen(ereignis), { betreff: werte.betreff, text: werte.text })
      : null;
    const gespeicherteAuditAdressen = nurEmail(ereignis) ? auditAdressen(getConfigValue(db, ereignis.empfaengerKey)).adressen : [];
    const testmail = TESTMAIL_HINWEISE[req.query.testmail];
    const istZusammenfassung = ereignis.id === 'zusammenfassung';
    const empfaengerListe = ereignis.empfaengerKey && !nurEmail(ereignis) ? empfaengerAnzeige(db, werte.empfaenger) : [];
    // Chat: Textfeld je Ereignis (nur mit eingerichtetem Chat) und Einstellungsblock der Seite «CT-Chat».
    const chatTyp = config.matrix ? chatTypVon(ereignis) : null;
    const chatBeispiele = chatTyp ? Object.fromEntries(CHAT_VARIABLEN.map((name) => {
      const wert = ereignis.variablen.find((x) => x.name === name)?.beispiel ?? CHAT_BEISPIELE[name];
      return [name, name === 'link' && !chatLinksAktiv(db) ? verweisFuerLink(wert) : wert];
    })) : null;
    const chatSchluessel = chatTyp ? chatVorlageKey(chatTyp) : null;
    const chatText = chatTyp ? (chatEingabe ?? getConfigValue(db, chatSchluessel) ?? DEFAULTS[chatSchluessel]) : '';
    const chatFeld = chatTyp ? {
      text: chatText,
      standard: DEFAULTS[chatSchluessel],
      angepasst: (getConfigValue(db, chatSchluessel) ?? DEFAULTS[chatSchluessel]) !== DEFAULTS[chatSchluessel],
      vorschau: renderChatText(db, chatTyp, { jobId: 4711, variablen: chatBeispiele, vorlage: chatText || DEFAULTS[chatSchluessel] }),
      variablen: CHAT_VARIABLEN.map((name) => ({ name, label: CHAT_VARIABLEN_LABELS[name] })),
    } : null;
    const gewaehlteBereiche = chatBlockEingabe ? chatBlockEingabe.bereiche : chatStandardBereiche(db);
    const chatBlock = ereignis.id === 'chat' ? {
      eingerichtet: Boolean(config.matrix),
      aktiv: chatBlockEingabe ? chatBlockEingabe.aktiv : getConfigValue(db, 'chat_aktiv') === '1',
      links: chatBlockEingabe ? chatBlockEingabe.links : chatLinksAktiv(db),
      bereiche: CHAT_BEREICHE.map((name) => ({ name, gewaehlt: gewaehlteBereiche.has(name) })),
      testnachricht: req.query.testnachricht === 'ok',
    } : null;
    res.status(status).render('admin/benachrichtigungen', {
      chatFeld,
      chatBlock,
      chatErrors,
      chatGespeichert: req.query.chat === 'gespeichert' ? 'gespeichert' : req.query.chat === 'standard' ? 'standard' : null,
      vorschauAusEingabe: errors.length > 0,
      bereiche: BEREICHE.map((name) => ({
        name,
        ereignisse: EREIGNISSE.filter((e) => e.bereich === name).map((e) => ({ id: e.id, titel: e.titel, angepasst: istAngepasst(db, e) })),
      })),
      ereignis,
      werte,
      errors,
      empfaengerListe,
      browserDaten: browserDaten(db, ereignis, werte, empfaengerListe, chatBeispiele),
      adminAdressen: adminAdressen(db, config, gespeicherteAuditAdressen),
      vorschau,
      angepasst: istAngepasst(db, ereignis),
      gespeichert: req.query.gespeichert === '1',
      zurueckgesetzt: req.query.zurueckgesetzt === '1',
      testmailHinweis: testmail ? { art: testmail.art, text: testmail.text(req.currentPerson?.email ?? '') } : null,
      standardWahl: STANDARD_WAHL,
      wochentagNamen: WOCHENTAG_NAMEN,
      digestLog: istZusammenfassung ? listRecentCronLog(db, 'mail-digest', DIGEST_LOG_LIMIT) : [],
      getriggert: istZusammenfassung && req.query.getriggert === '1',
      zurueckgestellt: istZusammenfassung ? Math.max(0, Number.parseInt(req.query.zurueckgestellt, 10) || 0) : 0,
    });
  }

  const nichtGefunden = (res) => res.status(404).render('error', { message: 'Dieses Ereignis gibt es nicht.' });

  // GET /admin/benachrichtigungen – leitet zum ersten Ereignis.
  router.get('/', (req, res) => res.redirect(`${BASIS}/${EREIGNISSE[0].id}`));

  // GET /admin/benachrichtigungen/:id – Seite eines Ereignisses (404 bei unbekannter id).
  router.get('/:id', (req, res) => {
    const ereignis = findeEreignis(req.params.id);
    if (!ereignis) return nichtGefunden(res);
    renderSeite(req, res, 200, ereignis);
  });

  // POST /admin/benachrichtigungen/zusammenfassung/jetzt-ausfuehren – löst den Zusammenfassungs-Versand (mail-digest) sofort aus.
  router.post('/zusammenfassung/jetzt-ausfuehren', csrfProtection, asyncHandler(async (req, res) => {
    const ergebnis = await runMailDigestJob(db, config, mailer);
    const zurueck = ergebnis?.zurueckgestellt > 0 ? `&zurueckgestellt=${ergebnis.zurueckgestellt}` : '';
    res.redirect(`${BASIS}/zusammenfassung?getriggert=1${zurueck}`);
  }));

  // POST /admin/benachrichtigungen/chat/einstellungen – Schalter «CT-Chat», «Links im Chat» und Standard-Bereiche (Seite «CT-Chat»).
  router.post('/chat/einstellungen', csrfProtection, asyncHandler(async (req, res) => {
    const ereignis = findeEreignis('chat');
    const aktiv = req.body.chat_aktiv === '1';
    const links = req.body.chat_links_aktiv === '1';
    const bereiche = [req.body.chat_standard_bereiche ?? []].flat().map((b) => String(b).trim()).filter(Boolean);
    const errors = [];
    if (aktiv && !config.matrix) errors.push('CT-Chat ist nicht eingerichtet (MATRIX_* in der Umgebung): Der Chat lässt sich nicht einschalten.');
    const unbekannt = bereiche.filter((b) => !CHAT_BEREICHE.includes(b));
    if (unbekannt.length > 0) errors.push(`Unbekannter Bereich: ${unbekannt.join(', ')}.`);
    if (errors.length > 0) return renderSeite(req, res, 422, ereignis, { chatErrors: errors, chatBlockEingabe: { aktiv, links, bereiche: new Set(bereiche) } });
    const speichern = { chat_aktiv: aktiv ? '1' : '0', chat_links_aktiv: links ? '1' : '0', chat_standard_bereiche: [...new Set(bereiche)].join(',') };
    speichereWerte(db, speichern);
    schreibeAudit(db, 'chat', 'chat_einstellungen', speichern);
    res.redirect(`${BASIS}/chat?gespeichert=1`);
  }));

  // POST /admin/benachrichtigungen/chat/testnachricht – schickt eine harmlose Testnachricht an den eigenen Chat (nur bei Zustand «aktiv»).
  router.post('/chat/testnachricht', csrfProtection, asyncHandler(async (req, res) => {
    const ereignis = findeEreignis('chat');
    const fehler = (text) => renderSeite(req, res, 409, ereignis, { chatErrors: [text] });
    const transport = holeChatTransport();
    if (!config.matrix || !transport) return fehler('CT-Chat ist nicht eingerichtet (MATRIX_* in der Umgebung).');
    const ergebnis = await sendeTestnachricht(db, config, transport, req.currentPerson.churchtools_person_id);
    schreibeAudit(db, 'chat', 'chat_test', { ok: ergebnis.ok });
    if (!ergebnis.ok) return fehler(ergebnis.fehler);
    res.redirect(`${BASIS}/chat?testnachricht=ok`);
  }));

  // POST /admin/benachrichtigungen/:id/chat-text – speichert den Chat-Text eines Ereignisses; leer = Standard, unbekannte Platzhalter (422).
  router.post('/:id/chat-text', csrfProtection, asyncHandler(async (req, res) => {
    const ereignis = findeEreignis(req.params.id);
    const typ = ereignis && config.matrix ? chatTypVon(ereignis) : null;
    if (!typ) return nichtGefunden(res);
    const schluessel = chatVorlageKey(typ);
    const text = normalisiereText(req.body.chat_text);
    if (!text) {
      setConfigValue(db, schluessel, DEFAULTS[schluessel]);
      schreibeAudit(db, ereignis.id, 'chat_text', { schluessel, standard: true });
      return res.redirect(`${BASIS}/${ereignis.id}?chat=standard`);
    }
    const fehler = [];
    const unbekannt = [...new Set([...text.matchAll(/%([a-zA-Z0-9_]+)%/g)].map((m) => m[1]).filter((n) => !CHAT_VARIABLEN.includes(n)))];
    if (unbekannt.length > 0) fehler.push(`Im Chat sind diese Platzhalter nicht erlaubt: ${unbekannt.map((n) => `%${n}%`).join(', ')}. Erlaubt sind ${CHAT_VARIABLEN.map((n) => `%${n}%`).join(', ')}.`);
    if (text.length > CHAT_TEXT_MAX) fehler.push(`Der Chat-Text darf höchstens ${CHAT_TEXT_MAX} Zeichen lang sein.`);
    if (fehler.length > 0) return renderSeite(req, res, 422, ereignis, { chatErrors: fehler, chatEingabe: text });
    setConfigValue(db, schluessel, text);
    schreibeAudit(db, ereignis.id, 'chat_text', { schluessel, standard: false });
    res.redirect(`${BASIS}/${ereignis.id}?chat=gespeichert`);
  }));

  // POST /admin/benachrichtigungen/:id – prüft und speichert die Einstellungen eines Ereignisses (bei Änderung der Standard-Bündelung werden wartende Mails nachgezogen; Änderungen am Audit-Nachweis gehen an die Revision).
  router.post('/:id', csrfProtection, asyncHandler(async (req, res) => {
    const ereignis = findeEreignis(req.params.id);
    if (!ereignis) return nichtGefunden(res);
    const { errors, eingabe, speichern } = pruefeFormular(db, ereignis, req.body);
    if (errors.length > 0) return renderSeite(req, res, 400, ereignis, { werte: eingabe, errors });

    const vorlagenAenderungen = auditVorlagenAenderungen(db, ereignis, speichern);
    const alteAuditListe = nurEmail(ereignis) ? auditAdressen(getConfigValue(db, ereignis.empfaengerKey)).adressen.join(', ') : null;
    const alterStandard = getConfigValue(db, 'mail_standard_benachrichtigung');
    speichereWerte(db, speichern);

    // Standard neu "sofort": Wartendes aller Adressen, die nun sofort gelten, gleich zustellen.
    if (ereignis.id === 'zusammenfassung' && speichern.mail_standard_benachrichtigung === 'sofort' && alterStandard !== 'sofort') {
      for (const empfaenger of [...listGeplantMailsGruppiertNachEmpfaenger(db).keys()]) {
        if (benachrichtigungFuer(db, empfaenger) !== 'sofort') continue;
        try {
          await stelleWartendeSofortZu(db, config, mailer, empfaenger, { vorher: alterStandard });
        } catch (err) {
          console.error('Standard auf sofort: Zustellung wartender Mails fehlgeschlagen', err);
        }
      }
    }
    // Mails an die Revision sind Nebenwirkung: ein Mailfehler macht das Speichern nicht rückgängig.
    try {
      if (alteAuditListe !== null && speichern[ereignis.empfaengerKey] !== alteAuditListe) {
        await meldeAuditEmpfaengerWechsel(db, config, mailer, { alt: alteAuditListe, neu: speichern[ereignis.empfaengerKey], person: req.currentPerson });
      }
      if (vorlagenAenderungen.length > 0) {
        // Auch die bisherigen Adressen erfahren die Änderung, falls sie im selben Speichern ersetzt wurden.
        const bisherige = alteAuditListe === null ? [] : parseEmpfaengerListe(alteAuditListe).adressen;
        await meldeAuditNachweisAenderung(db, config, mailer, { aenderungen: vorlagenAenderungen, person: req.currentPerson, zusaetzlicheEmpfaenger: bisherige });
      }
    } catch (err) {
      console.error('Audit-Nachweis: Änderungsmail fehlgeschlagen', err);
    }
    res.redirect(`${BASIS}/${ereignis.id}?gespeichert=1`);
  }));

  // POST /admin/benachrichtigungen/:id/zuruecksetzen – setzt Vorlage und Einstellungen des Ereignisses auf die Werkseinstellung zurück.
  router.post('/:id/zuruecksetzen', csrfProtection, asyncHandler(async (req, res) => {
    const ereignis = findeEreignis(req.params.id);
    if (!ereignis?.vorlagenTyp) return nichtGefunden(res);
    const keys = vorlagenKeys(ereignis);
    const standard = { [keys.betreff]: DEFAULTS[keys.betreff], [keys.text]: DEFAULTS[keys.text] };
    const vorlagenAenderungen = auditVorlagenAenderungen(db, ereignis, standard);
    speichereWerte(db, standard);
    if (vorlagenAenderungen.length > 0) {
      try {
        await meldeAuditNachweisAenderung(db, config, mailer, { aenderungen: vorlagenAenderungen, person: req.currentPerson });
      } catch (err) {
        console.error('Audit-Nachweis: Änderungsmail fehlgeschlagen', err);
      }
    }
    res.redirect(`${BASIS}/${ereignis.id}?zurueckgesetzt=1`);
  }));

  // Rendert die gespeicherte Vorlage mit Beispieldaten und schickt sie über den normalen
  // Versandweg (sofort, nie gebündelt) an die angemeldete Person.
  router.post('/:id/test-mail', csrfProtection, asyncHandler(async (req, res) => {
    const ereignis = findeEreignis(req.params.id);
    if (!ereignis?.vorlagenTyp) return nichtGefunden(res);
    const to = (req.currentPerson?.email ?? '').trim();
    let status = 'keine-adresse';
    if (to) {
      const { subject, text } = renderBenachrichtigung(db, ereignis.vorlagenTyp, beispielVariablen(ereignis));
      ({ status } = await sendRenderedMail(db, mailer, { to, subject: `[Test] ${subject}`, text, typ: 'testmail', jobId: null }));
    }
    schreibeTestmailAudit(db, ereignis, status);
    res.redirect(`${BASIS}/${ereignis.id}?testmail=${status}`);
  }));

  return router;
}
