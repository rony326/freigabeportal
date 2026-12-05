// Seite "Ferienmodus" (`/ferienmodus`, docs/superpowers/specs/2026-09-07-ferienmodus-design.md): eine Person trägt Abwesenheit (von/bis) und eine Stellvertretung ein; für die Dauer
// gelten Mails und Berechtigungen zusätzlich für die Stellvertretung (services/vertretung.js). Zugang: angemeldet.

import { Router } from 'express';
import { setFerienmodus, clearFerienmodus } from '../db/personenRepo.js';
import { listVertretungsKandidaten } from '../db/kontenRepo.js';
import { personName } from '../services/auditLog.js';
import { abwesenheitImZeitraum, vertreteneImZeitraum } from '../services/vertretung.js';
import { istKalenderdatum, heuteIso, verschiebeJahre } from '../utils/datum.js';


// Gleiches Vorgehen beim Vergleich von UTC-Datumstexten wie in src/services/vertretung.js für "aktiv" — lexikografischer Vergleich mit YYYY-MM-DD, nie ein eigenes gespeichertes Flag.
// Liefert null, wenn gar kein Ferienmodus gesetzt ist (der Fall "keiner" aus der Entwurfsbeschreibung), sonst 'geplant' (beginnt in der Zukunft), 'aktiv' (heute liegt im Zeitraum) oder 'abgelaufen' (der Zeitraum
// ist vorbei, der Eintrag aber noch nicht gelöscht).
function berechneStatus(person) {
  if (!person.ferienmodus_von) return null;
  const heute = new Date().toISOString().slice(0, 10);
  if (heute < person.ferienmodus_von) return 'geplant';
  if (heute > person.ferienmodus_bis) return 'abgelaufen';
  return 'aktiv';
}

// Löst den Anzeigenamen der Stellvertretung über personName auf (fällt bei einer nicht auflösbaren id auf "Unbekannt" zurück), statt ihn im Array `kandidaten` nachzuschlagen — eine Person, die inzwischen
// deaktiviert wurde oder die gemeinsame Konto-Rolle verlor, die sie zur Kandidatin machte, fällt aus `kandidaten` heraus, was sonst still einen leeren Namen rendern würde, während sie noch echte erweiterte Zugriffe hat.
function stellvertreterNameFuer(db, person) {
  return person.ferienmodus_stellvertreter_id ? personName(db, person.ferienmodus_stellvertreter_id) : null;
}

// `heute`: Uhr für die Datumsgrenzen (JJJJ-MM-TT); die Tests setzen eine feste.
export function createFerienmodusRouter({ db, csrfProtection = (req, res, next) => next(), heute = heuteIso }) {
  const router = Router();

  // GET /ferienmodus – Formular mit aktuellem Stand (geplant / aktiv / abgelaufen) und Kandidaten.
  router.get('/', (req, res) => {
    const person = req.currentPerson;
    res.render('ferienmodus', {
      person,
      status: berechneStatus(person),
      stellvertreterName: stellvertreterNameFuer(db, person),
      kandidaten: listVertretungsKandidaten(db, person.churchtools_person_id),
      values: {
        von: person.ferienmodus_von || '',
        bis: person.ferienmodus_bis || '',
        stellvertreterId: person.ferienmodus_stellvertreter_id || '',
      },
      errors: [],
    });
  });

  // POST /ferienmodus – speichert Zeitraum und Stellvertretung (Validierung inkl. Sperre bei Überschneidung) oder beendet den Ferienmodus (`aktion=beenden`).
  router.post('/', csrfProtection, (req, res) => {
    const person = req.currentPerson;
    const kandidaten = listVertretungsKandidaten(db, person.churchtools_person_id);
    const { von, bis, stellvertreterId, aktion } = req.body;

    if (aktion === 'beenden') {
      clearFerienmodus(db, person.churchtools_person_id);
      return res.redirect('/ferienmodus');
    }

    // Ohne gemeinsame Kontorolle gibt es niemanden, der vertreten könnte: den wahren Grund nennen statt
    // «gültigen Stellvertreter wählen» bei einer leeren Auswahl.
    if (kandidaten.length === 0) {
      return res.status(400).render('ferienmodus', {
        person,
        status: berechneStatus(person),
        stellvertreterName: stellvertreterNameFuer(db, person),
        kandidaten,
        values: { von: '', bis: '', stellvertreterId: '' },
        errors: [],
      });
    }

    const errors = [];
    // Echte Kalendertage (kein 31.02.); eine Abwesenheit, die schon vorbei ist oder im Jahr 9999 endet, ist ein Tippfehler.
    if (!istKalenderdatum(von)) {
      errors.push('Bitte ein gültiges Von-Datum angeben.');
    }
    if (!istKalenderdatum(bis)) {
      errors.push('Bitte ein gültiges Bis-Datum angeben.');
    }
    if (errors.length === 0 && bis < von) {
      errors.push('Das Bis-Datum darf nicht vor dem Von-Datum liegen.');
    }
    if (errors.length === 0 && bis < heute()) {
      errors.push('Das Bis-Datum liegt in der Vergangenheit. Bitte das Jahr prüfen.');
    }
    if (errors.length === 0 && bis > verschiebeJahre(heute(), 2)) {
      errors.push('Das Bis-Datum liegt mehr als zwei Jahre in der Zukunft. Bitte das Jahr prüfen.');
    }
    const stellvertreter = kandidaten.find((k) => k.churchtools_person_id === stellvertreterId);
    if (!stellvertreter) {
      errors.push('Bitte einen gültigen Stellvertreter aus der Liste auswählen.');
    }

    // Sperre gegen Vertretungen, die ins Leere laufen (siehe services/vertretung.js): Die gewählte Stellvertretung darf im
    // Zeitraum nicht selbst abwesend sein, und wer in diesem Zeitraum jemanden vertritt, kann sich nicht abwesend melden.
    // Erst prüfen, wenn Datum und Stellvertretung gültig sind, sonst stünden Folgefehler neben dem eigentlichen Fehler.
    if (errors.length === 0) {
      const abwesenheit = abwesenheitImZeitraum(db, stellvertreterId, von, bis);
      if (abwesenheit) {
        errors.push(
          `${stellvertreter.vorname} ${stellvertreter.nachname} ist vom ${abwesenheit.von} bis ${abwesenheit.bis} selbst abwesend ` +
            'und kann dich in dieser Zeit nicht vertreten. Bitte wähle eine andere Stellvertretung oder einen anderen Zeitraum.'
        );
      }
      for (const v of vertreteneImZeitraum(db, person.churchtools_person_id, von, bis)) {
        errors.push(
          `Du vertrittst vom ${v.von} bis ${v.bis} ${v.vorname} ${v.nachname}. Für diese Zeit kannst du dich nicht abwesend melden. ` +
            `Bitte sprich dich mit ${v.vorname} ab: Sobald dort eine andere Stellvertretung eingetragen ist, geht es.`
        );
      }
    }

    if (errors.length > 0) {
      return res.status(400).render('ferienmodus', {
        person,
        status: berechneStatus(person),
        stellvertreterName: stellvertreterNameFuer(db, person),
        kandidaten,
        values: { von: von || '', bis: bis || '', stellvertreterId: stellvertreterId || '' },
        errors,
      });
    }

    setFerienmodus(db, person.churchtools_person_id, { von, bis, stellvertreterId });
    res.redirect('/ferienmodus');
  });

  return router;
}
