// Admin → Konten (`/admin/konten`, Recht `konten_verwalten`, docs/admin-bereich.md): Konten mit Kontonummer, Bezeichnung, den vier Freigabe-Rollen (Freigeber 1/2 und Stellvertretungen, vier verschiedene aktive Personen) und der Buchungsart anlegen, ändern, (de)aktivieren.

import { Router } from 'express';
import { BUCHUNGSARTEN, BUCHUNGSART_LABEL, createKonto, updateKonto, deactivateKonto, activateKonto, getKontoById, listKonten, validateKontoRoles } from '../../db/kontenRepo.js';
import { listActivePersons, getPersonById } from '../../db/personenRepo.js';
import { createKontenImportRouter } from './kontenImport.js';
import { leseText, MAX_LAENGE } from '../../utils/eingabe.js';

// Anzeigename einer Person oder 'Unbekannt'.
function personDisplayName(db, id) {
  const person = getPersonById(db, id);
  return person ? `${person.vorname} ${person.nachname}` : String(id);
}

// Liest die Formularfelder als Text. Ein mehrfach gesendetes Feld (Liste statt Einzelwert) ergibt einen
// Eingabefehler in `errors` statt eines Absturzes weiter unten.
function readRoleFields(body, errors = []) {
  const text = (wert, feld, max = MAX_LAENGE.kennung) => {
    const gelesen = leseText(wert, { max, feld });
    if (gelesen.fehler) errors.push(gelesen.fehler);
    return gelesen.wert;
  };
  return {
    kontonummer: text(body.kontonummer, 'Kontonummer'),
    bezeichnung: text(body.bezeichnung, 'Bezeichnung', MAX_LAENGE.einzeilig),
    freigeber1Id: text(body.freigeber1Id, 'Freigeber 1'),
    stellvertreter1Id: text(body.stellvertreter1Id, 'Stellvertreter 1'),
    freigeber2Id: text(body.freigeber2Id, 'Freigeber 2'),
    stellvertreter2Id: text(body.stellvertreter2Id, 'Stellvertreter 2'),
    buchungsart: body.buchungsart === undefined ? undefined : text(body.buchungsart, 'Buchungsart'),
  };
}

// Eine Kontonummer gibt es genau einmal, auch unter den deaktivierten Konten (die lassen sich reaktivieren).
// Zwei Konten mit derselben Nummer wären in jeder Auswahl und in der Buchhaltung nicht zu unterscheiden.
// `eigeneId`: beim Bearbeiten das Konto selbst.
function kontonummerVergeben(db, kontonummer, eigeneId = null) {
  if (!kontonummer) return null;
  const anderes = listKonten(db, { includeInactive: true }).find((k) => k.id !== eigeneId && String(k.kontonummer).trim() === kontonummer);
  if (!anderes) return null;
  return anderes.aktiv
    ? `Die Kontonummer ${kontonummer} ist bereits vergeben (${anderes.bezeichnung}).`
    : `Die Kontonummer ${kontonummer} ist bereits vergeben (${anderes.bezeichnung}, deaktiviert). Reaktiviere dieses Konto, statt ein zweites anzulegen.`;
}

// Fehlt die Buchungsart im Formular, bleibt sie beim Bearbeiten unverändert und ist beim Anlegen 'beides'.
function pruefeBuchungsart(values, errors) {
  if (values.buchungsart === undefined || values.buchungsart === '') {
    values.buchungsart = undefined;
    return;
  }
  if (!BUCHUNGSARTEN.includes(values.buchungsart)) errors.push('Buchungsart: bitte Rechnung, Gutschrift oder Rechnung / Gutschrift wählen.');
}

export function createKontenRouter({ db, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // Import vor allen /:id-Routen, sonst fängt POST /:id den Pfad /import ab.
  router.use('/import', createKontenImportRouter({ db, csrfProtection }));

  // Rückmeldung nach dem Deaktivieren: was mit den Belegen geschieht, die noch auf dem Konto laufen.
  // Belege in Freigabe 2 sind fertig kontiert und laufen zu Ende; Belege vor der Kontierung brauchen ein anderes Konto.
  function deaktiviertHinweis(kontoId) {
    const konto = kontoId === null ? null : getKontoById(db, kontoId);
    if (!konto || konto.aktiv) return null;
    const anzahl = (status) => db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE konto_id = ? AND status = ?').get(konto.id, status).n;
    return { kontonummer: konto.kontonummer, inFreigabe2: anzahl('freigabe2'), vorKontierung: anzahl('zugewiesen') + anzahl('abgelehnt') };
  }

  // GET /admin/konten – Liste (aktive und inaktive).
  router.get('/', (req, res) => {
    // Ansicht: aktive (Standard), nur inaktive (?inaktiv=1) oder alle (?alle=1).
    const zeigtAlle = req.query.alle === '1';
    const zeigtInaktive = !zeigtAlle && req.query.inaktiv === '1';
    const alleKonten = listKonten(db, { includeInactive: true });
    const zaehler = { aktiv: alleKonten.filter((k) => k.aktiv).length, inaktiv: alleKonten.filter((k) => !k.aktiv).length, alle: alleKonten.length };
    const sichtbar = zeigtAlle ? alleKonten : alleKonten.filter((k) => (zeigtInaktive ? !k.aktiv : k.aktiv));
    const konten = sichtbar.map((konto) => ({
      ...konto,
      freigeber1Name: personDisplayName(db, konto.freigeber1_id),
      freigeber2Name: personDisplayName(db, konto.freigeber2_id),
    }));
    const zahl = (roh) => (/^\d+$/.test(String(roh ?? '')) ? Number(roh) : null);
    res.render('admin/konten-liste', {
      deaktiviert: deaktiviertHinweis(zahl(req.query.deaktiviert)),
      BUCHUNGSART_LABEL, konten, zeigtAlle, zeigtInaktive, zaehler, gespeichert: req.query.gespeichert === '1', angelegt: zahl(req.query.angelegt), uebersprungen: zahl(req.query.uebersprungen) ?? 0,
    });
  });

  // GET /admin/konten/neu – Formular.
  router.get('/neu', (req, res) => {
    res.render('admin/konten-form', { BUCHUNGSARTEN, BUCHUNGSART_LABEL, konto: null, values: {}, errors: [], personen: listActivePersons(db) });
  });

  // POST /admin/konten – legt ein Konto an (Validierung der Rollenbesetzung: validateKontoRoles).
  router.post('/', csrfProtection, (req, res) => {
    const eingabeFehler = [];
    const values = readRoleFields(req.body, eingabeFehler);
    const errors = [...eingabeFehler, ...validateKontoRoles(db, values)];
    pruefeBuchungsart(values, errors);
    if (!values.kontonummer) errors.push('Kontonummer ist ein Pflichtfeld.');
    if (!values.bezeichnung) errors.push('Bezeichnung ist ein Pflichtfeld.');
    const doppelt = kontonummerVergeben(db, values.kontonummer);
    if (doppelt) errors.push(doppelt);

    if (errors.length > 0) {
      return res.status(400).render('admin/konten-form', { BUCHUNGSARTEN, BUCHUNGSART_LABEL, konto: null, values, errors, personen: listActivePersons(db) });
    }

    createKonto(db, values);
    res.redirect('/admin/konten?gespeichert=1');
  });

  // GET /admin/konten/:id/bearbeiten – Bearbeitungsformular.
  router.get('/:id/bearbeiten', (req, res) => {
    const konto = getKontoById(db, Number(req.params.id));
    if (!konto) {
      return res.status(404).render('error', { message: 'Konto nicht gefunden.' });
    }
    res.render('admin/konten-form', { BUCHUNGSARTEN, BUCHUNGSART_LABEL,
      konto,
      values: {
        kontonummer: konto.kontonummer,
        bezeichnung: konto.bezeichnung,
        freigeber1Id: konto.freigeber1_id,
        stellvertreter1Id: konto.stellvertreter1_id,
        freigeber2Id: konto.freigeber2_id,
        stellvertreter2Id: konto.stellvertreter2_id,
        buchungsart: konto.buchungsart,
      },
      errors: [],
      personen: listActivePersons(db),
    });
  });

  // POST /admin/konten/:id – speichert Änderungen.
  router.post('/:id', csrfProtection, (req, res) => {
    const id = Number(req.params.id);
    const konto = getKontoById(db, id);
    if (!konto) {
      return res.status(404).render('error', { message: 'Konto nicht gefunden.' });
    }

    const eingabeFehler = [];
    const values = readRoleFields(req.body, eingabeFehler);
    const existingRoles = {
      freigeber1Id: konto.freigeber1_id,
      stellvertreter1Id: konto.stellvertreter1_id,
      freigeber2Id: konto.freigeber2_id,
      stellvertreter2Id: konto.stellvertreter2_id,
    };
    const errors = [...eingabeFehler, ...validateKontoRoles(db, values, existingRoles)];
    pruefeBuchungsart(values, errors);
    if (!values.kontonummer) errors.push('Kontonummer ist ein Pflichtfeld.');
    if (!values.bezeichnung) errors.push('Bezeichnung ist ein Pflichtfeld.');
    // Nur beim Wechsel der Nummer prüfen: ein Konto, das aus früherer Zeit eine doppelte Nummer hat, bleibt bearbeitbar.
    const doppelt = values.kontonummer !== String(konto.kontonummer).trim() ? kontonummerVergeben(db, values.kontonummer, id) : null;
    if (doppelt) errors.push(doppelt);

    if (errors.length > 0) {
      return res.status(400).render('admin/konten-form', { BUCHUNGSARTEN, BUCHUNGSART_LABEL, konto, values, errors, personen: listActivePersons(db) });
    }

    updateKonto(db, id, values);
    res.redirect('/admin/konten?gespeichert=1');
  });

  // POST /admin/konten/:id/deaktivieren – Konto abschalten (wird nie gelöscht).
  router.post('/:id/deaktivieren', csrfProtection, (req, res) => {
    const id = Number(req.params.id);
    deactivateKonto(db, id);
    res.redirect(Number.isInteger(id) ? `/admin/konten?deaktiviert=${id}` : '/admin/konten');
  });

  // POST /admin/konten/:id/aktivieren – Konto wieder einschalten.
  router.post('/:id/aktivieren', csrfProtection, (req, res) => {
    activateKonto(db, Number(req.params.id));
    res.redirect('/admin/konten?alle=1');
  });

  return router;
}
