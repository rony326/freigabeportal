// Admin → Personen (`/admin/personen`, Recht `personen_einsehen`, docs/auth-und-rechte.md):
//  - Liste: eine Zeile je Person mit Rolle (aus ChurchTools-Gruppen), farbigen Chips für die heutige Verantwortung (Freigeber 1/2,
//    Stellvertretung, Kreditkarte, Ferienvertretung), Anzahl Rechte und «Rechte bearbeiten»; Filter und Namenssuche per GET.
//  - Detailseite `/admin/personen/:id`: Verantwortung heute und die Rechte nach Bereichen (Gruppenrechte als graue, angehakte
//    Checkbox mit «über Gruppe X», feste Rechte als Textzeile). Einzelrechte vergibt nur, wer `gruppenrechte_verwalten` hat.

import { Router } from 'express';
import { listAllPersons, getPersonById } from '../../db/personenRepo.js';
import { personHasRole } from '../../middleware/roles.js';
import { listBerechtigungenForPerson, setBerechtigungenForPerson } from '../../db/personBerechtigungenRepo.js';
import { GRANTABLE_BERECHTIGUNGEN, BERECHTIGUNG_LABELS, personHasPermission, requirePermission, ermittleRechteMitHerkunft } from '../../middleware/permissions.js';
import { FESTE_RECHTE, BERECHTIGUNG_BEREICHE } from '../../services/berechtigungKatalog.js';
import { ermittleVerantwortung, leereVerantwortung } from '../../services/personenVerantwortung.js';
import { personName } from '../../services/auditLog.js';

const GRUPPEN_LABEL = { superadmin: 'Superadmin', manager: 'Manager', buchhaltung: 'Buchhaltung' };

// Effektive Rechte einer Person in Katalog-Reihenfolge, je mit den Quellen ("direkt", "über Gruppe X").
// (Siehe Kommentar oben.)
function rechteMitHerkunft(db, config, person) {
  const herkunft = ermittleRechteMitHerkunft(db, config, person);
  return [...GRANTABLE_BERECHTIGUNGEN, ...FESTE_RECHTE]
    .filter((recht) => herkunft.has(recht))
    .map((recht) => {
      const { gruppen, direkt } = herkunft.get(recht);
      return {
        recht,
        label: BERECHTIGUNG_LABELS[recht],
        // Feste Rechte haben keine Checkbox und erscheinen in der Liste als Textzeile.
        fest: FESTE_RECHTE.includes(recht),
        gruppen: gruppen.map((g) => GRUPPEN_LABEL[g]),
        quellen: [...gruppen.map((g) => `über Gruppe ${GRUPPEN_LABEL[g]}`), ...(direkt ? ['direkt'] : [])],
      };
    });
}

// Höchste Rolle der Person für die Anzeige (Superadmin > Manager > Buchhaltung).
function rolleVon(person, config) {
  if (personHasRole(person, config, 'superadmin')) return 'Superadmin';
  if (personHasRole(person, config, 'manager')) return 'Manager';
  return 'Benutzer';
}

// Filter der Liste. «Verantwortung» = heute Arbeit auf Konten, Karten oder aktive Vertretung (services/personenVerantwortung.js).
const FILTER = {
  alle: () => true,
  verantwortung: (p) => p.aktiv && p.verantwortung.hatVerantwortung,
  ohne: (p) => p.aktiv && !p.verantwortung.hatVerantwortung,
  sonderrechte: (p) => p.berechtigungen.length > 0,
  inaktiv: (p) => !p.aktiv,
};
const FILTER_LABELS = { alle: 'Alle', verantwortung: 'Mit Verantwortung', ohne: 'Ohne Verantwortung', sonderrechte: 'Mit Sonderrechten', inaktiv: 'Inaktiv' };

export function createPersonenRouter({ db, config, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // Anzeige-Daten einer Person: Rolle, Verantwortung, Rechte mit Herkunft, Ferienmodus. Gemeinsam für Liste und Detailseite.
  function personAnzeige(p, verantwortung) {
    return {
      ...p,
      rolle: rolleVon(p, config),
      verantwortung: verantwortung.get(p.churchtools_person_id) ?? leereVerantwortung(),
      berechtigungen: listBerechtigungenForPerson(db, p.churchtools_person_id),
      rechteHerkunft: rechteMitHerkunft(db, config, p),
      ferienmodusStellvertreterName: p.ferienmodus_stellvertreter_id ? personName(db, p.ferienmodus_stellvertreter_id) : null,
    };
  }

  // GET /admin/personen?filter=…&q=… – Liste mit Verantwortungs-Chips und Warnhinweisen (z. B. nicht mehr auflösbar, Konto-Person nach Gruppenaustritt).
  router.get('/', (req, res) => {
    const bearbeitbar = personHasPermission(db, config, req.currentPerson, 'gruppenrechte_verwalten');
    const verantwortung = ermittleVerantwortung(db);
    const alle = listAllPersons(db).map((p) => personAnzeige(p, verantwortung));
    const filter = Object.hasOwn(FILTER, req.query.filter) ? req.query.filter : 'alle';
    const suche = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const nadel = suche.toLocaleLowerCase('de-CH');
    const zaehler = Object.fromEntries(Object.entries(FILTER).map(([schluessel, test]) => [schluessel, alle.filter(test).length]));
    const personen = alle
      .filter(FILTER[filter])
      .filter((p) => !nadel || `${p.vorname} ${p.nachname} ${p.email}`.toLocaleLowerCase('de-CH').includes(nadel));
    res.render('admin/personen-liste', {
      personen,
      bearbeitbar,
      filter,
      suche,
      zaehler,
      filterLabels: FILTER_LABELS,
      gesamt: alle.length,
      mitVerantwortung: zaehler.verantwortung,
    });
  });

  // GET /admin/personen/:id – Detailseite: Verantwortung heute und Rechte nach Bereichen.
  router.get('/:id', (req, res) => {
    const person = getPersonById(db, req.params.id);
    if (!person) return res.status(404).render('error', { message: 'Person nicht gefunden.' });
    const bearbeitbar = personHasPermission(db, config, req.currentPerson, 'gruppenrechte_verwalten');
    const anzeige = personAnzeige(person, ermittleVerantwortung(db));
    const bereiche = BERECHTIGUNG_BEREICHE.map((bereich) => ({
      titel: bereich.titel,
      rechte: bereich.rechte
        .filter((recht) => GRANTABLE_BERECHTIGUNGEN.includes(recht))
        .map((recht) => {
          const herkunft = anzeige.rechteHerkunft.find((r) => r.recht === recht);
          return { recht, label: BERECHTIGUNG_LABELS[recht], gruppenText: herkunft && herkunft.gruppen.length ? `über Gruppe ${herkunft.gruppen.join(', ')}` : null, direkt: anzeige.berechtigungen.includes(recht) };
        }),
    }));
    res.render('admin/person-detail', {
      p: anzeige,
      bereiche,
      bearbeitbar,
      gespeichert: req.query.gespeichert === '1',
      anzahlDirekt: anzeige.berechtigungen.length,
      anzahlGruppe: bereiche.flatMap((b) => b.rechte).filter((r) => r.gruppenText).length,
    });
  });

  // POST /admin/personen/:id/berechtigungen – ersetzt die Einzelrechte einer Person (Recht `gruppenrechte_verwalten`).
  router.post('/:id/berechtigungen', csrfProtection, requirePermission(db, config, 'gruppenrechte_verwalten'), (req, res) => {
    if (!getPersonById(db, req.params.id)) {
      return res.status(404).render('error', { message: 'Person nicht gefunden.' });
    }
    // Ein vor der Umbenennung geladenes Formular sendet noch 'debitoren_verwalten'; ohne Abbildung
    // wuerde das Recht beim Speichern still entzogen (docs/kreditoren-statt-debitoren.md).
    const angefordert = [].concat(req.body.berechtigungen || []).map((b) => (b === 'debitoren_verwalten' ? 'kreditoren_verwalten' : b));
    const gueltig = [...new Set(angefordert.filter((b) => GRANTABLE_BERECHTIGUNGEN.includes(b)))];
    // Die Tabelle person_berechtigungen wird bereits per Trigger auditiert (db/securitySchema.js).
    setBerechtigungenForPerson(db, req.params.id, gueltig);
    res.redirect(`/admin/personen/${encodeURIComponent(req.params.id)}?gespeichert=1`);
  });

  return router;
}
