// Navigation und Seitenkopf: berechnet für jede Anfrage, welche Menüpunkte/Banner die angemeldete Person
// sieht, und legt das Ergebnis in `res.locals` ab (`adminNav`, `navigation`, `banner`, `isBuchhaltung` …).
// Ausserdem `res.locals.hilfe`: der Hilfetext der aktuellen Seite (services/hilfetexte.js) für den Knopf "Hilfe" im Seitenkopf.
// Die Struktur des Menüs selbst steckt in services/navigation.js; Rechte-Details in docs/auth-und-rechte.md.

import { personHasRole } from './roles.js';
import { erstellePermissionPruefer } from './permissions.js';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { zeigeKreditkartenBereich } from '../services/kkRechte.js';
import { bereichFuerPfad, bauePortalGruppen, baueAdminGruppen } from '../services/navigation.js';
import { aktiveBanner } from '../services/banner.js';
import { zaehleOffeneAufgaben } from '../services/aufgabenZaehler.js';
import { hilfeFuer } from '../services/hilfetexte.js';
import { zugangFuer } from '../services/auswertung.js';
import { hatEigeneVertraege } from '../db/vertraegeRepo.js';

/**
 * Middleware-Fabrik. Setzt: Rollen-Flags (`isBuchhaltung`, `isSuperadmin`, `isManager`), `adminNav`
 * (ein Flag je Admin-Seite = zugehöriges Recht), `currentPath`, sowie träge berechnete
 * `kreditkartenModulAktiv`, `zeigeKreditkarteNav`, `banner` und `navigation`.
 * Neue Admin-Seite: Flag hier ergänzen UND in services/navigation.js (baueAdminGruppen) einhängen.
 */
export function loadNavFlags(db, config) {
  return (req, res, next) => {
    const person = req.currentPerson;
    res.locals.isBuchhaltung = personHasRole(person, config, 'buchhaltung');
    res.locals.isSuperadmin = personHasRole(person, config, 'superadmin');
    res.locals.isManager = personHasRole(person, config, 'manager');
    const hasPermission = erstellePermissionPruefer(db, config, person);
    res.locals.adminNav = {
      vorgaenge: hasPermission('vorgaenge_einsehen'),
      konten: hasPermission('konten_verwalten'),
      kreditoren: hasPermission('kreditoren_verwalten'),
      benachrichtigungen: hasPermission('benachrichtigungen_verwalten'),
      erscheinungsbild: hasPermission('erscheinungsbild_verwalten'),
      zeitstempel: hasPermission('zeitstempel_verwalten'),
      personen: hasPermission('personen_einsehen'),
      mails: hasPermission('mails_einsehen'),
      sync: hasPermission('sync_einsehen'),
      geplanteJobs: hasPermission('geplante_jobs_verwalten'),
      abgelehnt: hasPermission('abgelehnt_verwalten'),
      auditLog: hasPermission('audit_log_einsehen'),
      backup: hasPermission('backup_verwalten'),
      dateiquarantaene: hasPermission('dateiquarantaene_verwalten'),
      module: hasPermission('module_verwalten'),
      ersteinrichtung: hasPermission('ersteinrichtung_verwalten'),
      gruppenrechte: hasPermission('gruppenrechte_verwalten'),
      kreditkarten: hasPermission('kreditkarten_verwalten'),
      budgets: hasPermission('budgets_verwalten'),
      altfaelle: hasPermission('workflow_eingreifen'),
      betrieb: hasPermission('betrieb_einsehen'),
      testmodus: hasPermission('testmodus_nutzen'),
      wartungsmodus: hasPermission('wartungsmodus_schalten'),
      vertraege: hasPermission('vertraege_verwalten'),
    };
    // Schrägstrich am Ende entfernen (z. B. "/pool/"), damit Menü-Hervorhebung und Schaltflächen, die auf einen exakten
    // Pfad wie "/pool" prüfen, weiter greifen — Express routet beide Schreibweisen gleich.
    res.locals.currentPath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    // Banner und Navigation (inkl. Aufgabenzähler) braucht nur eine gerenderte Seite. Als Getter
    // berechnet, erst wenn res.render sie liest -- Downloads, JSON und Weiterleitungen sparen sich
    // die Abfragen. Ergebnis je Anfrage gemerkt.
    lazyLocal(res, 'kreditkartenModulAktiv', () => getConfigValue(db, 'modul_kreditkarten_aktiv') === '1', false);
    lazyLocal(res, 'zeigeKreditkarteNav', () => Boolean(person) && res.locals.kreditkartenModulAktiv && zeigeKreditkartenBereich(db, person.churchtools_person_id), false);
    // Menüpunkt «Verträge»: Verwaltungsrecht oder verantwortlich für mindestens einen Vertrag (routes/vertraege.js).
    lazyLocal(res, 'vertraegeSichtbar', () => Boolean(person) && (hasPermission('vertraege_verwalten') || hatEigeneVertraege(db, person.churchtools_person_id)), false);
    res.locals.hilfe = hilfeFuer(res.locals.currentPath);
    lazyLocal(res, 'banner', () => (person ? aktiveBanner(db, person.churchtools_person_id) : []), []);
    lazyLocal(res, 'navigation', () => {
      if (!person) return null;
      const bereich = bereichFuerPfad(res.locals.currentPath);
      const zeigeAdminReiter = Object.values(res.locals.adminNav).some(Boolean);
      const gruppen =
        bereich === 'admin'
          ? baueAdminGruppen({ pfad: res.locals.currentPath, adminNav: res.locals.adminNav })
          : bauePortalGruppen({
              pfad: res.locals.currentPath,
              spesenModulAktiv: res.locals.spesenModulAktiv !== false,
              zeigeKreditkarteNav: res.locals.zeigeKreditkarteNav,
              auswertungSichtbar: zugangFuer(db, config, person) !== null,
              vertraegeSichtbar: res.locals.vertraegeSichtbar,
              // /pool lädt dieselben Listen ohnehin und legt die Summe hier ab (routes/poolPage.js).
              offeneAufgaben: res.locals.offeneAufgabenVorab
                ?? zaehleOffeneAufgaben(db, person.churchtools_person_id, { istSuperadmin: res.locals.isSuperadmin }),
            });
      return { bereich, zeigeAdminReiter, gruppen };
    }, null);
    next();
  };
}

// `rueckfall` (optional): Wert, falls das Berechnen scheitert -- so rendert z.B. die Fehlerseite bei
// kaputter Datenbank noch, nur ohne Menü/Banner (vorher lief die Middleware gar nicht erst durch).
// Definiert `res.locals[name]` als Getter, der erst beim ersten Lesen (also beim Rendern) rechnet.
function lazyLocal(res, name, berechne, ...rueckfall) {
  let wert;
  let berechnet = false;
  Object.defineProperty(res.locals, name, {
    enumerable: true,
    configurable: true,
    get() {
      if (!berechnet) {
        try {
          wert = berechne();
        } catch (err) {
          if (rueckfall.length === 0) throw err;
          console.error(`${name} konnte nicht berechnet werden:`, err.message);
          wert = rueckfall[0];
        }
        berechnet = true;
      }
      return wert;
    },
    set(neu) { wert = neu; berechnet = true; },
  });
}
