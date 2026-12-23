// Einheitliche Anzeige von Datum und Status für die Views (als app.locals bereitgestellt). Formularwerte bleiben ISO;
// diese Helfer liefern nur sichtbaren Text und nie «Invalid Date», «NaN» oder «undefined».
import { LOKALE_ZEITZONE } from './auditLog.js';
import { STATUS_ANZEIGE } from './exportUebersicht.js';

const REINES_DATUM = /^(\d{4})-(\d{2})-(\d{2})$/;

// 'TT.MM.JJJJ' aus ISO-Datum oder ISO-Zeitpunkt (Zeitpunkte in Ortszeit Europe/Zurich); leer oder nicht lesbar ergibt ''. Kalendarisch unmögliche Tage wie der 30.02. werden nicht erkannt (JS-Date rollt sie weiter), das Datum wird dann unverändert formatiert.
export function datum(wert) {
  if (typeof wert !== 'string' || !wert) return '';
  const rein = REINES_DATUM.exec(wert);
  if (rein) return Number.isNaN(new Date(wert).getTime()) ? '' : `${rein[3]}.${rein[2]}.${rein[1]}`;
  const zeit = new Date(wert);
  if (Number.isNaN(zeit.getTime())) return '';
  const teile = new Intl.DateTimeFormat('de-CH', { timeZone: LOKALE_ZEITZONE, day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(zeit);
  const teil = (typ) => teile.find((t) => t.type === typ).value;
  return `${teil('day')}.${teil('month')}.${teil('year')}`;
}

// Formulierung für Einreichende. Was hier fehlt, fällt auf die Namen aus STATUS_ANZEIGE (exportUebersicht.js) zurück.
// Farbe = Suffix der Klasse .einst-pille-<farbe> in portal.css ('' = neutral).
const FUER_EINREICHENDE = {
  unzugewiesen: { text: 'Wartet auf Zuweisung', farbe: '' },
  zugewiesen: { text: 'Bei Freigabe 1', farbe: 'eingeladen' },
  kontiert: { text: 'Bei Freigabe 1', farbe: 'eingeladen' },
  freigabe1: { text: 'Bei Freigabe 1', farbe: 'eingeladen' },
  freigabe2: { text: 'Bei Freigabe 2', farbe: 'eingeladen' },
  kenntnisnahme: { text: 'Wartet auf Kenntnisnahme', farbe: 'eingeladen' },
  abgeschlossen: { text: 'Freigegeben', farbe: 'aktiv' },
  abgeholt: { text: 'Freigegeben', farbe: 'aktiv' },
  archiviert: { text: 'Freigegeben, archiviert', farbe: 'aktiv' },
  abgelehnt: { text: 'Abgelehnt', farbe: 'fehler' },
};

// @returns {{text: string, farbe: string}}
export function statusAnzeige(job) {
  const status = job?.status;
  if (!status) return { text: '', farbe: '' };
  return FUER_EINREICHENDE[status] || { text: STATUS_ANZEIGE[status] || status, farbe: '' };
}
