// Persönliche Benachrichtigungen (`/meine-benachrichtigungen`, docs/geplante-jobs-und-benachrichtigungen.md): jede Person wählt sofort / täglich / wöchentlich oder den Standard der Gemeinde. Beim Wechsel auf "sofort" werden wartende Mails gleich zugestellt.

import { Router } from 'express';
import { getConfigValue } from '../db/adminConfigRepo.js';
import {
  BENACHRICHTIGUNG_WERTE,
  WOCHENTAG_NAMEN,
  standardBenachrichtigung,
  benachrichtigungFuer,
  digestWochentag,
  setzeBenachrichtigung,
  kuerzesteFristStunden,
  buendelungStunden,
} from '../services/benachrichtigung.js';
import { stelleWartendeSofortZu } from '../services/mailZustellung.js';
import { chatVerfuegbar, aktiviereChat, sendeTestnachricht, aktualisiereBeitritt } from '../services/chatKonto.js';
import { holeChatTransport } from '../services/chatZustellung.js';
import { getChatRaum, listKanalWahl, getKanalTakt, setzeKanalWahl, setzeKanalTakt, setzeRuhezeit } from '../db/chatRepo.js';
import { taktFuer, chatStandardBereiche, CHAT_AUSGESCHLOSSENE_TYPEN } from '../services/kanalwahl.js';
import { BEREICHE, EREIGNISSE } from '../services/benachrichtigungsEreignisse.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const BEZEICHNUNG = { sofort: 'Sofort', taeglich: 'Täglich', woechentlich: 'Wöchentlich' };

const TAKTUNGEN = ['sofort', 'taeglich', 'woechentlich', 'standard'];
const UHRZEIT = /^([01]\d|2[0-3]):(00|15|30|45)$/;
const STATUS_TEXT = {
  nicht_eingeladen: 'nicht eingeladen',
  eingeladen: 'Einladung im CT-Chat annehmen',
  aktiv: 'aktiv',
  fehler: 'Chat nicht erreichbar, du bekommst Mail',
};

// Bereiche, in denen mindestens ein Ereignis per Chat gehen darf (alle Ereignisse ausgeschlossen -> kein Chat-Haken).
const CHAT_BEREICHE = BEREICHE.filter((b) => EREIGNISSE.some((e) => e.bereich === b && !CHAT_AUSGESCHLOSSENE_TYPEN.has(e.vorlagenTyp ?? e.id)));

// Checkbox-Werte (ein Wert oder mehrere) als Liste.
function liste(wert) {
  return (Array.isArray(wert) ? wert : wert == null ? [] : [wert]).map(String);
}

// Pro Person laufende Chat-Aktivierungen (Schutz vor Doppelklick: kein zweiter Raum).
const aktivierungenLaufend = new Set();

function hatAdresse(person) {
  return String(person.email ?? '').trim() !== '';
}

function zweistellig(wert) {
  return String(Number(wert) || 0).padStart(2, '0');
}

export function createMeineBenachrichtigungenRouter({ db, config, mailer, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  function render(res, person, { status = 200, zugestellt = 0, flushFehler = false, fehler = null, meldung = null } = {}) {
    const extra = { meldung };
    const zeit = `${zweistellig(getConfigValue(db, 'mail_batching_stunde'))}:${zweistellig(getConfigValue(db, 'mail_batching_minute'))}`;
    const standard = standardBenachrichtigung(db);
    const wochentag = WOCHENTAG_NAMEN[digestWochentag(db) - 1];
    const wahl = BENACHRICHTIGUNG_WERTE.includes(person.benachrichtigung) ? person.benachrichtigung : 'standard';
    const eigene = wahl === 'standard' ? standard : wahl;
    const adresse = hatAdresse(person);
    // Gemeinsame Adresse: die kürzeste Bündelung aller Personen gilt (benachrichtigungFuer).
    const effektiv = adresse ? benachrichtigungFuer(db, person.email) : eigene;
    const frist = kuerzesteFristStunden(db);
    res.status(status).render('meine-benachrichtigungen', {
      wahl,
      zeit,
      wochentag,
      standardBezeichnung: BEZEICHNUNG[standard],
      standardText: standard === 'sofort' ? 'Sofort' : standard === 'taeglich' ? `Täglich um ${zeit}` : `Wöchentlich am ${wochentag} um ${zeit}`,
      zeigeHinweis: frist != null && buendelungStunden(effektiv) > frist,
      zugestellt,
      flushFehler,
      fehler,
      keineAdresse: !adresse,
      geteilt: adresse && effektiv !== eigene ? BEZEICHNUNG[effektiv] : null,
      chat: chatDaten(person, extra),
    });
  }

  // Daten des Chat-Blocks; null, wenn der Chat nicht verfügbar ist (Seite bleibt dann wie zuvor).
  function chatDaten(person, extra) {
    if (!chatVerfuegbar(db, config)) return null;
    const id = person.churchtools_person_id;
    const raum = getChatRaum(db, id);
    const status = STATUS_TEXT[raum?.status] ? raum.status : 'nicht_eingeladen';
    const wahl = listKanalWahl(db, id);
    const standardChat = chatStandardBereiche(db);
    const mailAktiv = (b) => wahl.find((w) => w.bereich === b && w.kanal === 'mail')?.aktiv !== 0;
    const chatAktiv = (b) => {
      const z = wahl.find((w) => w.bereich === b && w.kanal === 'chat');
      return z ? z.aktiv === 1 : standardChat.has(b);
    };
    const takt = (kanal) => ({ zeile: getKanalTakt(db, id, kanal)?.taktung ?? 'standard', ...taktFuer(db, id, kanal) });
    return {
      status,
      statusText: STATUS_TEXT[status],
      letzterFehler: raum?.letzter_fehler ?? null,
      aktiv: status === 'aktiv',
      bereiche: BEREICHE.map((b) => ({ name: b, mail: mailAktiv(b), chat: CHAT_BEREICHE.includes(b) ? chatAktiv(b) : null })),
      keinMail: BEREICHE.every((b) => !mailAktiv(b)),
      mailTakt: takt('mail'),
      chatTakt: takt('chat'),
      ruheVon: person.chat_ruhezeit_von ?? '',
      ruheBis: person.chat_ruhezeit_bis ?? '',
      meldung: extra.meldung ?? null,
    };
  }

  const MELDUNGEN = {
    aktiviert: 'Einladung verschickt. Nimm sie im CT-Chat an, dann wird der Chat aktiv.',
    test: 'Testnachricht gesendet.',
    gespeichert: 'Gespeichert.',
  };

  router.get('/', asyncHandler(async (req, res) => {
    const person = req.currentPerson;
    const zugestellt = Number.parseInt(req.query.zugestellt, 10);
    // Eingeladene Personen: Beitrittsstatus einmal auffrischen; ein Fehler darf die Seite nie verhindern.
    if (chatVerfuegbar(db, config) && getChatRaum(db, person.churchtools_person_id)?.status === 'eingeladen') {
      const transport = holeChatTransport();
      if (transport) {
        try { await aktualisiereBeitritt(db, config, transport, person.churchtools_person_id); } catch { /* Seite trotzdem anzeigen */ }
      }
    }
    render(res, person, {
      zugestellt: Number.isInteger(zugestellt) && zugestellt > 0 ? zugestellt : 0,
      flushFehler: req.query.flushFehler === '1',
      meldung: MELDUNGEN[req.query.ok] ?? null,
    });
  }));

  router.post('/chat/aktivieren', csrfProtection, asyncHandler(async (req, res) => {
    const person = req.currentPerson;
    const transport = holeChatTransport();
    if (!chatVerfuegbar(db, config) || !transport) return render(res, person, { status: 409, fehler: 'Der Chat ist nicht verfügbar.' });
    const id = person.churchtools_person_id;
    if (getChatRaum(db, id)?.status === 'aktiv') return res.redirect('/meine-benachrichtigungen');
    if (aktivierungenLaufend.has(id)) return render(res, person);
    aktivierungenLaufend.add(id);
    try {
      await aktiviereChat(db, config, transport, id);
    } finally {
      aktivierungenLaufend.delete(id);
    }
    res.redirect('/meine-benachrichtigungen?ok=aktiviert');
  }));

  router.post('/chat/test', csrfProtection, asyncHandler(async (req, res) => {
    const person = req.currentPerson;
    const transport = holeChatTransport();
    if (!chatVerfuegbar(db, config) || !transport) return render(res, person, { status: 409, fehler: 'Der Chat ist nicht verfügbar.' });
    const ergebnis = await sendeTestnachricht(db, config, transport, person.churchtools_person_id);
    if (!ergebnis.ok) return render(res, person, { status: 409, fehler: ergebnis.fehler });
    res.redirect('/meine-benachrichtigungen?ok=test');
  }));

  router.post('/kanaele', csrfProtection, asyncHandler(async (req, res) => {
    const person = req.currentPerson;
    if (!chatVerfuegbar(db, config)) return render(res, person, { status: 409, fehler: 'Der Chat ist nicht verfügbar.' });
    const id = person.churchtools_person_id;
    const b = req.body;
    const fail = (text) => render(res, person, { status: 422, fehler: text });

    const mailBereiche = liste(b.mail_bereich);
    const chatBereiche = liste(b.chat_bereich);
    if ([...mailBereiche, ...chatBereiche].some((x) => !BEREICHE.includes(x))) return fail('Unbekannter Bereich.');

    // Taktung je Kanal: Mail nur, wenn mitgeschickt (die Mail-Bündelung hat zusätzlich das Formular oben).
    const takt = {};
    for (const kanal of ['mail', 'chat']) {
      const wert = String(b[`${kanal}_taktung`] ?? '');
      if (wert === '') { if (kanal === 'mail') continue; takt[kanal] = null; continue; }
      if (!TAKTUNGEN.includes(wert)) return fail('Bitte eine der angebotenen Taktungen wählen.');
      const uhrzeit = String(b[`${kanal}_uhrzeit`] ?? '');
      const wochentag = String(b[`${kanal}_wochentag`] ?? '');
      if (wert === 'taeglich' || wert === 'woechentlich') {
        if (uhrzeit !== '' && !UHRZEIT.test(uhrzeit)) return fail('Die Uhrzeit muss im Viertelstundenraster liegen (z. B. 08:15).');
        if (wert === 'woechentlich' && wochentag !== '' && !/^[1-7]$/.test(wochentag)) return fail('Der Wochentag muss zwischen Montag und Sonntag liegen.');
      }
      takt[kanal] = {
        taktung: wert === 'standard' ? null : wert,
        uhrzeit: (wert === 'taeglich' || wert === 'woechentlich') && uhrzeit !== '' ? uhrzeit : null,
        wochentag: wert === 'woechentlich' && wochentag !== '' ? Number(wochentag) : null,
      };
    }
    const von = String(b.ruhe_von ?? '');
    const bis = String(b.ruhe_bis ?? '');
    if ((von === '') !== (bis === '')) return fail('Bitte die Ruhezeit mit Von und Bis angeben oder beide leer lassen.');
    if (von !== '' && (!UHRZEIT.test(von) || !UHRZEIT.test(bis))) return fail('Die Ruhezeit muss im Viertelstundenraster liegen (z. B. 22:00).');

    // Alles gültig: speichern. Chat-Haken zählen nur bei aktivem Chat (serverseitig erzwungen).
    const vorher = hatAdresse(person) ? benachrichtigungFuer(db, person.email) : null;
    for (const bereich of BEREICHE) setzeKanalWahl(db, id, bereich, 'mail', mailBereiche.includes(bereich));
    if (getChatRaum(db, id)?.status === 'aktiv') {
      for (const bereich of CHAT_BEREICHE) setzeKanalWahl(db, id, bereich, 'chat', chatBereiche.includes(bereich));
    }
    if (takt.mail !== undefined) {
      setzeKanalTakt(db, id, 'mail', takt.mail ?? { taktung: null });
      setzeBenachrichtigung(db, id, takt.mail?.taktung ?? null);
    }
    if (takt.chat) setzeKanalTakt(db, id, 'chat', takt.chat);
    setzeRuhezeit(db, id, von || null, bis || null);

    if (takt.mail !== undefined && hatAdresse(person) && benachrichtigungFuer(db, person.email) === 'sofort') {
      try { await stelleWartendeSofortZu(db, config, mailer, person.email, { vorher }); } catch { /* wird beim nächsten Lauf zugestellt */ }
    }
    res.redirect('/meine-benachrichtigungen?ok=gespeichert');
  }));

  router.post('/', csrfProtection, asyncHandler(async (req, res, next) => {
    try {
      const person = req.currentPerson;
      const eingabe = req.body.benachrichtigung;
      if (eingabe !== 'standard' && !BENACHRICHTIGUNG_WERTE.includes(eingabe)) {
        return render(res, person, { status: 422, fehler: 'Bitte eine der angebotenen Möglichkeiten wählen.' });
      }
      const vorher = benachrichtigungFuer(db, person.email);
      setzeBenachrichtigung(db, person.churchtools_person_id, eingabe === 'standard' ? null : eingabe);

      // Wer auf "sofort" wechselt, soll Wartendes nicht erst am nächsten Digest-Lauf bekommen.
      let zugestellt = 0;
      let flushFehler = false;
      if (hatAdresse(person) && benachrichtigungFuer(db, person.email) === 'sofort') {
        const ergebnis = await stelleWartendeSofortZu(db, config, mailer, person.email, { vorher });
        zugestellt = ergebnis.zugestellt;
        flushFehler = ergebnis.fehlgeschlagen > 0;
      }
      const query = [zugestellt ? `zugestellt=${zugestellt}` : '', flushFehler ? 'flushFehler=1' : ''].filter(Boolean).join('&');
      res.redirect(`/meine-benachrichtigungen${query ? `?${query}` : ''}`);
    } catch (err) {
      next(err);
    }
  }));

  return router;
}
