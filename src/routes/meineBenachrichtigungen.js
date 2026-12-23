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
import { stelleWartendeSofortZu, inTransaktion } from '../services/mailZustellung.js';
import { chatVerfuegbar, aktiviereChat, sendeTestnachricht, aktualisiereBeitritt } from '../services/chatKonto.js';
import { schreibeChatAudit } from '../services/chatAudit.js';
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

  function render(res, person, { status = 200, zugestellt = 0, flushFehler = false, fehler = null, meldung = null, eingabe = null } = {}) {
    const extra = { meldung, eingabe };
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
      standardSofort: standard === 'sofort',
      standardTaeglich: standard === 'taeglich',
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
    const ein = extra.eingabe;
    // Nach einem Validierungsfehler gilt die Eingabe der Person, sonst der gespeicherte Stand.
    const mailAktiv = (b) => (ein ? liste(ein.mail_bereich).includes(b) : wahl.find((w) => w.bereich === b && w.kanal === 'mail')?.aktiv !== 0);
    const chatAktiv = (b) => {
      if (ein && status === 'aktiv') return liste(ein.chat_bereich).includes(b);
      const z = wahl.find((w) => w.bereich === b && w.kanal === 'chat');
      return z ? z.aktiv === 1 : standardChat.has(b);
    };
    const takt = (kanal) => {
      const row = getKanalTakt(db, id, kanal);
      // `uhrzeit`/`wochentag` = wirksamer Standard (nur als Platzhalter); `eigene…` = die gespeicherte eigene Angabe (leer = Standard).
      // Mail: massgebend ist die Wahl der Person (beide Speicher sind gleich gehalten).
      const gespeichert = kanal === 'mail' ? (BENACHRICHTIGUNG_WERTE.includes(person.benachrichtigung) ? person.benachrichtigung : 'standard') : row?.taktung ?? 'standard';
      const t = {
        zeile: gespeichert, ...taktFuer(db, id, kanal),
        eigeneUhrzeit: row?.uhrzeit ?? '', eigenerWochentag: row?.wochentag ?? null,
      };
      if (!ein) return t;
      if (kanal === 'chat' && TAKTUNGEN.includes(ein.chat_taktung)) t.zeile = ein.chat_taktung;
      if (kanal === 'mail' && TAKTUNGEN.includes(ein.benachrichtigung)) t.zeile = ein.benachrichtigung;
      if (ein[`${kanal}_uhrzeit`] != null) t.eigeneUhrzeit = String(ein[`${kanal}_uhrzeit`]);
      if (ein[`${kanal}_wochentag`] != null) t.eigenerWochentag = /^[1-7]$/.test(String(ein[`${kanal}_wochentag`])) ? Number(ein[`${kanal}_wochentag`]) : null;
      return t;
    };
    return {
      status,
      statusText: STATUS_TEXT[status],
      letzterFehler: raum?.letzter_fehler ?? null,
      aktiv: status === 'aktiv',
      bereiche: BEREICHE.map((b) => ({ name: b, mail: mailAktiv(b), chat: CHAT_BEREICHE.includes(b) ? chatAktiv(b) : null })),
      keinMail: BEREICHE.every((b) => !mailAktiv(b)),
      mailTakt: takt('mail'),
      chatTakt: takt('chat'),
      ruheVon: ein ? String(ein.ruhe_von ?? '') : person.chat_ruhezeit_von ?? '',
      ruheBis: ein ? String(ein.ruhe_bis ?? '') : person.chat_ruhezeit_bis ?? '',
      meldung: extra.meldung ?? null,
    };
  }

  // Mail-Taktung speichern (Formular `POST /` und `POST /kanaele`): beide Speicher gleich halten.
  // `zeit` = { uhrzeit, wochentag } aus dem Formular; ohne Angabe bleiben die gespeicherten Werte. Gibt den Stand vor der Änderung zurück.
  function speichereMailTaktung(person, eingabe, zeit = null) {
    const vorher = benachrichtigungFuer(db, person.email);
    const neu = eingabe === 'standard' ? null : eingabe;
    inTransaktion(db, () => {
      setzeBenachrichtigung(db, person.churchtools_person_id, neu);
      const zeile = getKanalTakt(db, person.churchtools_person_id, 'mail');
      setzeKanalTakt(db, person.churchtools_person_id, 'mail', {
        taktung: neu,
        uhrzeit: zeit ? zeit.uhrzeit : zeile?.uhrzeit ?? null,
        wochentag: zeit ? zeit.wochentag : zeile?.wochentag ?? null,
      });
    });
    return vorher;
  }

  // Erst NACH dem vollständigen Speichern aufrufen: wer auf "sofort" wechselt, soll Wartendes nicht erst am nächsten Digest-Lauf bekommen.
  // Ein Fehler hier lässt die gespeicherten Werte unberührt und wird als flushFehler gemeldet.
  async function stelleNachWechselZu(person, vorher) {
    let zugestellt = 0;
    let flushFehler = false;
    try {
      if (hatAdresse(person) && benachrichtigungFuer(db, person.email) === 'sofort') {
        const ergebnis = await stelleWartendeSofortZu(db, config, mailer, person.email, { vorher });
        zugestellt = ergebnis.zugestellt;
        flushFehler = ergebnis.fehlgeschlagen > 0;
      }
    } catch {
      flushFehler = true;
    }
    return [zugestellt ? `zugestellt=${zugestellt}` : '', flushFehler ? 'flushFehler=1' : ''].filter(Boolean);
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
      meldung: zugestellt > 0 ? null : MELDUNGEN[req.query.ok] ?? null,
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
    let ergebnis;
    try {
      ergebnis = await aktiviereChat(db, config, transport, id);
    } finally {
      aktivierungenLaufend.delete(id);
    }
    res.redirect(`/meine-benachrichtigungen${ergebnis?.status === 'eingeladen' ? '?ok=aktiviert' : ''}`);
  }));

  router.post('/chat/test', csrfProtection, asyncHandler(async (req, res) => {
    const person = req.currentPerson;
    const transport = holeChatTransport();
    if (!chatVerfuegbar(db, config) || !transport) return render(res, person, { status: 409, fehler: 'Der Chat ist nicht verfügbar.' });
    const ergebnis = await sendeTestnachricht(db, config, transport, person.churchtools_person_id);
    schreibeChatAudit(db, person.churchtools_person_id, 'chat_test_person', { ok: ergebnis.ok });
    if (!ergebnis.ok) return render(res, person, { status: 409, fehler: ergebnis.fehler });
    res.redirect('/meine-benachrichtigungen?ok=test');
  }));

  router.post('/kanaele', csrfProtection, asyncHandler(async (req, res) => {
    const person = req.currentPerson;
    if (!chatVerfuegbar(db, config)) return render(res, person, { status: 409, fehler: 'Der Chat ist nicht verfügbar.' });
    const id = person.churchtools_person_id;
    const b = req.body;
    const fail = (text) => render(res, person, { status: 422, fehler: text, eingabe: b });

    const mailBereiche = liste(b.mail_bereich);
    const chatBereiche = liste(b.chat_bereich);
    if ([...mailBereiche, ...chatBereiche].some((x) => !BEREICHE.includes(x))) return fail('Unbekannter Bereich.');

    // Mail-Taktung (Auswahl «Wie oft»); fehlt der Wert (alte Clients), bleibt sie unverändert.
    const mailWert = b.benachrichtigung == null ? null : String(b.benachrichtigung);
    if (mailWert !== null && mailWert !== 'standard' && !BENACHRICHTIGUNG_WERTE.includes(mailWert)) return fail('Bitte eine der angebotenen Möglichkeiten wählen.');

    // Uhrzeit/Wochentag je Kanal.
    const takt = {};
    for (const kanal of ['mail', 'chat']) {
      const uhrzeit = String(b[`${kanal}_uhrzeit`] ?? '');
      const wochentag = String(b[`${kanal}_wochentag`] ?? '');
      if (uhrzeit !== '' && !UHRZEIT.test(uhrzeit)) return fail('Die Uhrzeit muss im Viertelstundenraster liegen (z. B. 08:15).');
      if (wochentag !== '' && !/^[1-7]$/.test(wochentag)) return fail('Der Wochentag muss zwischen Montag und Sonntag liegen.');
      const wert = String(b[`${kanal}_taktung`] ?? '');
      if (kanal === 'chat') {
        if (wert !== '' && !TAKTUNGEN.includes(wert)) return fail('Bitte eine der angebotenen Taktungen wählen.');
        takt.chat = wert === '' ? null : { taktung: wert === 'standard' ? null : wert };
      }
      takt[`${kanal}Zeit`] = { uhrzeit: uhrzeit || null, wochentag: wochentag ? Number(wochentag) : null };
    }
    const von = String(b.ruhe_von ?? '');
    const bis = String(b.ruhe_bis ?? '');
    if ((von === '') !== (bis === '')) return fail('Bitte die Ruhezeit mit Von und Bis angeben oder beide leer lassen.');
    if (von !== '' && (!UHRZEIT.test(von) || !UHRZEIT.test(bis))) return fail('Die Ruhezeit muss im Viertelstundenraster liegen (z. B. 22:00).');

    // Alles gültig: speichern. Chat-Haken zählen nur bei aktivem Chat (serverseitig erzwungen).
    for (const bereich of BEREICHE) setzeKanalWahl(db, id, bereich, 'mail', mailBereiche.includes(bereich));
    if (getChatRaum(db, id)?.status === 'aktiv') {
      for (const bereich of CHAT_BEREICHE) setzeKanalWahl(db, id, bereich, 'chat', chatBereiche.includes(bereich));
    }
    // Mail: Taktung samt Uhrzeit/Wochentag über speichereMailTaktung (nur wenn das Formular sie sendet), sonst bleibt die gespeicherte Taktung; Chat: Taktung aus dem Formular, Uhrzeit/Wochentag immer.
    let vorher = null;
    for (const kanal of ['mail', 'chat']) {
      if (kanal === 'mail' && mailWert !== null) {
        vorher = speichereMailTaktung(person, mailWert, takt.mailZeit);
        continue;
      }
      const z = takt[`${kanal}Zeit`];
      const bisher = getKanalTakt(db, id, kanal);
      const taktung = kanal === 'chat' && takt.chat ? takt.chat.taktung : bisher?.taktung ?? null;
      setzeKanalTakt(db, id, kanal, { taktung, uhrzeit: z.uhrzeit, wochentag: z.wochentag });
    }
    setzeRuhezeit(db, id, von || null, bis || null);
    const query = mailWert !== null ? await stelleNachWechselZu(person, vorher) : [];
    res.redirect(`/meine-benachrichtigungen?ok=gespeichert${query.length ? `&${query.join('&')}` : ''}`);
  }));

  router.post('/', csrfProtection, asyncHandler(async (req, res, next) => {
    try {
      const person = req.currentPerson;
      const eingabe = req.body.benachrichtigung;
      if (eingabe !== 'standard' && !BENACHRICHTIGUNG_WERTE.includes(eingabe)) {
        return render(res, person, { status: 422, fehler: 'Bitte eine der angebotenen Möglichkeiten wählen.' });
      }
      const vorher = speichereMailTaktung(person, eingabe);
      const query = (await stelleNachWechselZu(person, vorher)).join('&');
      res.redirect(`/meine-benachrichtigungen${query ? `?${query}` : ''}`);
    } catch (err) {
      next(err);
    }
  }));

  return router;
}
