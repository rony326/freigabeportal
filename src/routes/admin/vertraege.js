// Admin → Verträge (`/admin/vertraege`, Recht `vertraege_verwalten`, docs/vertraege.md): Vertragskategorien anlegen und
// (de)aktivieren sowie die Vorlaufzeiten für Erinnerung und Eskalation (Job vertrag-erinnerungen) festlegen.
// Bewusst eine Seite für Kategorien und Einstellungen. Deaktivierte Kategorien verschwinden nur aus der Auswahl;
// bestehende Verträge behalten sie.

import { Router } from 'express';
import { getConfigValue, setConfigValue } from '../../db/adminConfigRepo.js';
import { listKategorien, createKategorie, setKategorieAktiv, getKategorie } from '../../db/vertraegeRepo.js';
import { listOffeneBereinigungen } from '../../db/vertragDokumenteRepo.js';
import { bereinigeDokumente } from '../../services/vertragDokumente.js';
import { asyncHandler } from '../../middleware/asyncHandler.js';

// Fehlerarten des Nextcloud-Clients als Text (nie mit Zugangsdaten).
const NEXTCLOUD_FEHLER = {
  ausfall: 'Nextcloud ist nicht erreichbar.',
  abgelehnt: 'Nextcloud hat den Zugriff abgelehnt (Benutzer/App-Passwort prüfen).',
  nicht_gefunden: 'Der Basisordner wurde in Nextcloud nicht gefunden.',
};

export function createVertraegeAdminRouter({ db, csrfProtection = (req, res, next) => next(), nextcloudClient = null }) {
  const router = Router();

  function zeige(res, { status = 200, errors = [], meldung = null, werte = {} } = {}) {
    res.status(status).render('admin/vertraege', {
      kategorien: listKategorien(db),
      erinnerungVorlaufTage: werte.erinnerung_vorlauf_tage ?? getConfigValue(db, 'vertrag_erinnerung_vorlauf_tage'),
      eskalationVorlaufTage: werte.eskalation_vorlauf_tage ?? getConfigValue(db, 'vertrag_eskalation_vorlauf_tage'),
      neueKategorie: werte.name ?? '',
      errors,
      meldung,
      dokumentablage: Boolean(nextcloudClient),
      offeneBereinigungen: listOffeneBereinigungen(db, { aelterAlsMinuten: 0 }),
    });
  }

  const MELDUNGEN = { kategorie: 'Kategorie angelegt.', status: 'Kategorie gespeichert.', einstellungen: 'Vorlaufzeiten gespeichert.' };

  // GET /admin/vertraege
  router.get('/', (req, res) => zeige(res, { meldung: MELDUNGEN[req.query.gespeichert] || null }));

  // POST /admin/vertraege/kategorien – neue Kategorie (Name eindeutig, ohne Gross-/Kleinschreibung).
  router.post('/kategorien', csrfProtection, (req, res) => {
    const name = String(req.body.name ?? '').trim();
    if (!name) return zeige(res, { status: 400, errors: ['Bitte einen Namen für die Kategorie angeben.'], werte: { name } });
    if (name.length > 100) return zeige(res, { status: 400, errors: ['Der Name darf höchstens 100 Zeichen lang sein.'], werte: { name } });
    try {
      createKategorie(db, name);
    } catch (err) {
      if (err.message !== 'Kategorie existiert bereits') throw err;
      return zeige(res, { status: 400, errors: [`Die Kategorie «${name}» existiert bereits.`], werte: { name } });
    }
    res.redirect('/admin/vertraege?gespeichert=kategorie');
  });

  // POST /admin/vertraege/kategorien/:id/aktiv – Body aktiv=0|1.
  router.post('/kategorien/:id/aktiv', csrfProtection, (req, res) => {
    const kategorie = /^\d+$/.test(req.params.id) ? getKategorie(db, Number(req.params.id)) : null;
    if (!kategorie) return res.status(404).render('error', { message: 'Kategorie nicht gefunden.' });
    setKategorieAktiv(db, kategorie.id, req.body.aktiv === '1');
    res.redirect('/admin/vertraege?gespeichert=status');
  });

  // POST /admin/vertraege/einstellungen – Vorlauf in Tagen vor der Kündigungsfrist; Eskalation <= Erinnerung.
  router.post('/einstellungen', csrfProtection, (req, res) => {
    const werte = { erinnerung_vorlauf_tage: String(req.body.erinnerung_vorlauf_tage ?? '').trim(), eskalation_vorlauf_tage: String(req.body.eskalation_vorlauf_tage ?? '').trim() };
    const errors = [];
    const zahl = (wert, label) => {
      if (!/^\d{1,3}$/.test(wert) || Number(wert) < 1 || Number(wert) > 365) { errors.push(`${label}: bitte eine ganze Zahl von 1 bis 365 Tagen angeben.`); return null; }
      return Number(wert);
    };
    const erinnerung = zahl(werte.erinnerung_vorlauf_tage, 'Erinnerung');
    const eskalation = zahl(werte.eskalation_vorlauf_tage, 'Eskalation');
    if (erinnerung !== null && eskalation !== null && eskalation > erinnerung) errors.push('Die Eskalation muss gleich viele oder weniger Tage vor der Frist kommen als die Erinnerung.');
    if (errors.length > 0) return zeige(res, { status: 400, errors, werte });
    setConfigValue(db, 'vertrag_erinnerung_vorlauf_tage', String(erinnerung));
    setConfigValue(db, 'vertrag_eskalation_vorlauf_tage', String(eskalation));
    res.redirect('/admin/vertraege?gespeichert=einstellungen');
  });

  // POST /admin/vertraege/nextcloud-test – Verbindung zur Dokumentablage prüfen.
  router.post('/nextcloud-test', csrfProtection, asyncHandler(async (req, res) => {
    if (!nextcloudClient) return zeige(res, { status: 409, errors: ['Die Dokumentablage ist nicht eingerichtet (NEXTCLOUD_URL fehlt).'] });
    try {
      await nextcloudClient.ping();
    } catch (err) {
      return zeige(res, { errors: [NEXTCLOUD_FEHLER[err.code] || 'Verbindung fehlgeschlagen.'] });
    }
    zeige(res, { meldung: 'Verbindung ok.' });
  }));

  // POST /admin/vertraege/bereinigung – abgebrochene Uploads und offene Löschungen jetzt aufräumen.
  router.post('/bereinigung', csrfProtection, asyncHandler(async (req, res) => {
    if (!nextcloudClient) return zeige(res, { status: 409, errors: ['Die Dokumentablage ist nicht eingerichtet (NEXTCLOUD_URL fehlt).'] });
    const r = await bereinigeDokumente(db, nextcloudClient);
    const text = `Bereinigung: bereinigt: ${r.bereinigt}, offen: ${r.offen}.`;
    if (r.fehler) return zeige(res, { errors: [`${text} ${NEXTCLOUD_FEHLER[r.fehler] || ''}`.trim()] });
    zeige(res, { meldung: text });
  }));

  return router;
}
