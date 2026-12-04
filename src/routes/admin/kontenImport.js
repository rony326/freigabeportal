// Admin → Konten importieren (`/admin/konten/import`, Recht `konten_verwalten`): Datei (CSV/xlsx) hochladen, Spalten zuordnen,
// nicht eindeutige Personennamen im Assistenten zuordnen und die Vorschau prüfen (15 Minuten gültig, Zustand in der Sitzung).
// POST /bestaetigen legt die gültigen Zeilen in einer Transaktion als Konten an.

import { Router } from 'express';
import multer from 'multer';
import { BUCHUNGSART_LABEL, createKonto, listKonten, validateKontoRoles } from '../../db/kontenRepo.js';
import { listActivePersons, listAllPersons } from '../../db/personenRepo.js';
import { mitAuditKontext } from '../../services/auditContext.js';
import { asyncCallback } from '../../middleware/asyncHandler.js';
import { leseTabelle } from '../../services/budgetImport.js';
import { ROLLEN, erkenneSpalten, pruefeImport, spaltenBuchstabe } from '../../services/kontenImport.js';

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const VORSCHAU_GUELTIG_MS = 15 * 60 * 1000;
const ABGELAUFEN = 'Die Vorschau ist abgelaufen. Bitte die Datei erneut hochladen.';
const uploadImport = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMPORT_BYTES, files: 1 } });

const VORLAGE_CSV = '﻿Kontonummer;Bezeichnung;Freigeber 1;Stellvertreter 1;Freigeber 2;Stellvertreter 2;Buchungsart\r\n'
  + '9999;Beispiel (Zeile löschen);Person A;Person B;Person C;Person D;beides\r\n';

// Einzelner Formularwert oder Array als Array.
function alsListe(wert) {
  if (wert === undefined) return [];
  return Array.isArray(wert) ? wert : [wert];
}

export function createKontenImportRouter({ db, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // Aktive, in ChurchTools auflösbare Personen.
  const personenListe = () => listActivePersons(db).filter((p) => !p.ct_person_unresolved);

  // Rendert die Upload-Seite (optional mit Fehlermeldung).
  function uploadSeite(res, status, fehler = null) {
    return res.status(status).render('admin/konten-import', { fehler });
  }

  // Vorhandene, aber nicht wählbare Personen (inaktiv oder in ChurchTools nicht auflösbar), nur für den Grund in der Vorschau.
  const inaktivePersonenListe = () => listAllPersons(db).filter((p) => !p.aktiv || p.ct_person_unresolved);

  // Zwischengespeicherter Import der Sitzung (höchstens 15 Minuten seit der letzten Aktion) oder null.
  // `auffrischen`: setzt die Frist neu (gleitend); bei der Vorschau und beim Zuordnen.
  function gueltigerImport(req, auffrischen = false) {
    const daten = req.session?.kontenImport;
    if (!daten || Date.now() - daten.erstelltAm > VORSCHAU_GUELTIG_MS) {
      if (req.session) delete req.session.kontenImport;
      return null;
    }
    if (auffrischen) daten.erstelltAm = Date.now();
    return daten;
  }

  // Prüft den Import mit frisch geladenen Personen und Kontonummern.
  function pruefe(daten, personen) {
    return pruefeImport(daten.zeilen, { spalten: daten.spalten, hatKopfzeile: daten.hatKopfzeile }, {
      personen,
      bestehendeNummern: new Set(listKonten(db, { includeInactive: true }).map((k) => String(k.kontonummer).trim())),
      zuordnungen: daten.zuordnungen,
      inaktivePersonen: inaktivePersonenListe(),
    });
  }

  // Rendert die Vorschau.
  function vorschau(res, daten) {
    const personen = personenListe();
    const ergebnis = pruefe(daten, personen);
    const breite = Math.max(1, ...daten.zeilen.map((z) => z.length));
    const kopf = daten.hatKopfzeile && daten.zeilen.length ? daten.zeilen[0] : [];
    const spaltenwahl = Array.from({ length: breite }, (_, i) => ({ index: i, name: kopf[i] ? `${spaltenBuchstabe(i)}: ${kopf[i]}` : `Spalte ${spaltenBuchstabe(i)}` }));
    // Namensvettern (gleicher Vor- und Nachname) wird die E-Mail-Adresse (sonst die ChurchTools-ID) angehängt.
    const anzahlProName = new Map();
    for (const p of personen) {
      const name = `${p.vorname} ${p.nachname}`.trim();
      anzahlProName.set(name, (anzahlProName.get(name) ?? 0) + 1);
    }
    const personAnzeige = (p) => {
      const name = `${p.vorname} ${p.nachname}`.trim();
      if (anzahlProName.get(name) <= 1) return name;
      return `${name} (${String(p.email ?? '').trim() || `ID ${p.churchtools_person_id}`})`;
    };
    const personenName = new Map(personen.map((p) => [String(p.churchtools_person_id), personAnzeige(p)]));
    res.render('admin/konten-import-vorschau', { daten, ergebnis, ROLLEN, BUCHUNGSART_LABEL, spaltenwahl, personen, personenName, personAnzeige });
  }

  // GET /admin/konten/import – Upload-Seite.
  router.get('/', (req, res) => uploadSeite(res, 200));

  // GET /admin/konten/import/vorlage – CSV-Vorlage zum Herunterladen.
  router.get('/vorlage', (req, res) => {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="konten-vorlage.csv"');
    res.send(VORLAGE_CSV);
  });

  // POST /admin/konten/import – Datei hochladen (höchstens 2 MB, CSV oder .xlsx), Spalten erkennen, Vorschau vorbereiten.
  router.post('/', (req, res, next) => {
    // multer vor csrfProtection: das Token steht im multipart-Body.
    mitAuditKontext(uploadImport.single('datei'))(req, res, (uploadErr) => {
      csrfProtection(req, res, asyncCallback(next, async (csrfErr) => {
        if (csrfErr) return next(csrfErr);
        if (uploadErr) return uploadSeite(res, 400, uploadErr.code === 'LIMIT_FILE_SIZE' ? 'Die Datei darf höchstens 2 MB gross sein.' : 'Fehler beim Hochladen der Datei.');
        if (!req.file) return uploadSeite(res, 400, 'Bitte eine Datei wählen.');
        let tabelle;
        try {
          tabelle = await leseTabelle(req.file.buffer, req.file.originalname);
        } catch (err) {
          return uploadSeite(res, 400, err.message);
        }
        if (!tabelle.length) return uploadSeite(res, 400, 'Die Datei enthält keine Zeilen.');
        const spalten = erkenneSpalten(tabelle[0]);
        const hatKopfzeile = Object.values(spalten).filter((i) => i >= 0).length >= 3;
        req.session.kontenImport = {
          zeilen: tabelle, dateiname: String(req.file.originalname).slice(0, 200), erstelltAm: Date.now(), spalten, hatKopfzeile, zuordnungen: {},
        };
        res.redirect('/admin/konten/import/vorschau');
      }));
    });
  });

  // GET /admin/konten/import/vorschau – Vorschau; übernimmt geänderte Spaltenwahl aus der Query.
  router.get('/vorschau', (req, res) => {
    const daten = gueltigerImport(req, true);
    if (!daten) return uploadSeite(res, 400, ABGELAUFEN);
    const breite = Math.max(1, ...daten.zeilen.map((z) => z.length));
    for (const feld of Object.keys(daten.spalten)) {
      const roh = req.query[`spalte_${feld}`];
      if (roh === undefined || String(roh).trim() === '') continue;
      const n = Number(roh);
      if (Number.isInteger(n) && n < breite && n >= -1) daten.spalten[feld] = n;
    }
    if (req.query.kopfzeile !== undefined) daten.hatKopfzeile = req.query.kopfzeile === '1';
    vorschau(res, daten);
  });

  // POST /admin/konten/import/zuordnen – speichert die im Assistenten gewählten Personen (leer = Zuordnung entfernen).
  router.post('/zuordnen', csrfProtection, (req, res) => {
    const daten = gueltigerImport(req, true);
    if (!daten) return uploadSeite(res, 400, ABGELAUFEN);
    const personenAktiv = personenListe();
    const gueltigeIds = new Set(personenAktiv.map((p) => String(p.churchtools_person_id)));
    // Nur Schlüssel, die in diesem Import vorkommen; Zuordnungen ohne Prototyp (kein "constructor" o. Ä.).
    const bekannt = new Set(pruefe(daten, personenAktiv).namen.map((n) => n.schluessel));
    const zuordnungen = Object.assign(Object.create(null), daten.zuordnungen);
    const schluessel = alsListe(req.body.schluessel);
    const personen = alsListe(req.body.person);
    schluessel.forEach((s, i) => {
      if (typeof s !== 'string' || !bekannt.has(s)) return;
      const id = String(personen[i] ?? '');
      if (id && gueltigeIds.has(id)) zuordnungen[s] = id;
      else delete zuordnungen[s];
    });
    daten.zuordnungen = zuordnungen;
    res.redirect('/admin/konten/import/vorschau');
  });

  // POST /admin/konten/import/bestaetigen – legt die gültigen Zeilen als Konten an (alles in einer Transaktion).
  router.post('/bestaetigen', csrfProtection, (req, res) => {
    const daten = gueltigerImport(req);
    if (!daten) return uploadSeite(res, 400, ABGELAUFEN);
    const { gueltig, fehler } = pruefe(daten, personenListe());
    let angelegt = 0;
    let abgelehnt = 0;
    db.exec('BEGIN');
    try {
      for (const zeile of gueltig) {
        if (validateKontoRoles(db, zeile).length === 0) {
          createKonto(db, zeile);
          angelegt += 1;
        } else {
          abgelehnt += 1;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    delete req.session.kontenImport;
    res.redirect(`/admin/konten?angelegt=${angelegt}&uebersprungen=${fehler.length + abgelehnt}`);
  });

  return router;
}
