// Admin → Module (`/admin/module`, Recht `module_verwalten`, docs/admin-bereich.md): schaltet die optionalen Module Spesen, Kreditkartenbelege und Rapporte ein/aus und enthält weitere Schalter:
// strikte Freigeber-1-Prüfung bei der Kontierung, lokale Zeit im Audit-Log und die Schwelle "länger offen" der Auswertung (1–365 Tage). Spesen aus blockiert nur neue Einreichungen.

import { Router } from 'express';
import { getConfigValue, setConfigValue } from '../../db/adminConfigRepo.js';

// Schalter, deren Ausschalten etwas wegnimmt (Feldname im Formular = Schlüssel in werte()) und was dann geschieht.
const SCHALTER = [
  { feld: 'spesenAktiv', folge: 'Spesen: Es können keine neuen Spesen mehr eingereicht werden. Laufende Spesen laufen normal zu Ende.' },
  { feld: 'kreditkartenAktiv', folge: 'Kreditkarten-Belege: Das Modul wird ausgeschaltet.' },
  { feld: 'rapporteAktiv', folge: 'Rapporte: «Nur zur Kenntnis» steht bei der Kontierung nicht mehr zur Auswahl.' },
  { feld: 'strikteFreigeber1Pruefung', folge: 'Strikte Freigeber-1-Prüfung: Wer kontiert, kann die Freigabe 1 wieder selbst geben.' },
];

export function createModuleRouter({ db, csrfProtection = (req, res, next) => next() }) {
  const router = Router();

  // Aktuelle Schalterstellungen.
  function werte() {
    return {
      spesenAktiv: getConfigValue(db, 'modul_spesen_aktiv') !== '0',
      kreditkartenAktiv: getConfigValue(db, 'modul_kreditkarten_aktiv') === '1',
      rapporteAktiv: getConfigValue(db, 'modul_rapporte_aktiv') === '1',
      strikteFreigeber1Pruefung: getConfigValue(db, 'kontierung_strikte_freigeber1_pruefung') === '1',
      auditLogLokaleZeit: getConfigValue(db, 'audit_log_lokale_zeit') === '1',
      auswertungOffenSchwelleTage: getConfigValue(db, 'auswertung_offen_schwelle_tage') ?? '14',
      fehler: null,
    };
  }

  // GET /admin/module – die Schalter.
  router.get('/', (req, res) => {
    res.render('admin/module-form', { ...werte(), gespeichert: req.query.gespeichert === '1' });
  });

  // POST /admin/module – speichert die Schalter; ein nicht gesendetes Feld bedeutet "aus" (Checkbox), nur die Schwelle bleibt dann unverändert.
  router.post('/', csrfProtection, (req, res) => {
    // Fehlt das Feld (ältere Formulare), bleibt der gespeicherte Wert unverändert.
    const schwelle = req.body.auswertungOffenSchwelleTage;
    const schwelleGueltig = schwelle === undefined || (/^\d{1,3}$/.test(String(schwelle).trim()) && Number(schwelle) >= 1 && Number(schwelle) <= 365);
    if (!schwelleGueltig) {
      return res.status(400).render('admin/module-form', {
        ...werte(),
        auswertungOffenSchwelleTage: String(schwelle ?? ''),
        fehler: 'Die Schwelle «länger offen» muss eine ganze Zahl zwischen 1 und 365 Tagen sein.',
        gespeichert: false,
      });
    }
    // Rückfrage, wenn mehrere Schalter auf einmal ausgehen: Das passiert kaum je absichtlich, wohl aber bei einem
    // versehentlich ohne Haken gesendeten Formular. Ein einzelner Schalter geht ohne Rückfrage aus.
    const aktuell = werte();
    const gehenAus = SCHALTER.filter((schalter) => aktuell[schalter.feld] && !req.body[schalter.feld]);
    if (gehenAus.length >= 2 && req.body.bestaetigt !== 'ja') {
      const felder = [...SCHALTER.map((schalter) => schalter.feld), 'auditLogLokaleZeit'].filter((feld) => req.body[feld]).map((feld) => [feld, '1']);
      if (schwelle !== undefined) felder.push(['auswertungOffenSchwelleTage', String(Number(schwelle))]);
      return res.render('admin/rueckfrage', {
        titel: 'Module',
        frage: 'Wirklich mehrere Schalter auf einmal ausschalten?',
        punkte: gehenAus.map((schalter) => schalter.folge),
        hinweis: 'Noch ist nichts gespeichert. Die Schalter lassen sich jederzeit wieder einschalten.',
        aktion: '/admin/module',
        felder,
        knopf: 'Ja, ausschalten',
      });
    }
    // Eine nicht angehakte HTML-Checkbox sendet gar kein Feld, ihr Fehlen bedeutet hier also "aus" — dieselbe Konvention wie bei den anderen Ein/Aus-Flags in admin_config (z. B. audit_log_lokale_zeit).
    setConfigValue(db, 'modul_spesen_aktiv', req.body.spesenAktiv ? '1' : '0');
    setConfigValue(db, 'modul_kreditkarten_aktiv', req.body.kreditkartenAktiv ? '1' : '0');
    setConfigValue(db, 'modul_rapporte_aktiv', req.body.rapporteAktiv ? '1' : '0');
    setConfigValue(db, 'kontierung_strikte_freigeber1_pruefung', req.body.strikteFreigeber1Pruefung ? '1' : '0');
    setConfigValue(db, 'audit_log_lokale_zeit', req.body.auditLogLokaleZeit ? '1' : '0');
    if (schwelle !== undefined) setConfigValue(db, 'auswertung_offen_schwelle_tage', String(Number(schwelle)));
    res.redirect('/admin/module?gespeichert=1');
  });

  return router;
}
