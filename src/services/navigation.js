// Navigationsdaten für die Seitenleiste (reine Funktionen, keine Abhängigkeiten).

// 'admin' für /admin/…, sonst 'portal' (bestimmt, welches Seitenmenü erscheint).
export function bereichFuerPfad(pfad) {
  return pfad === '/admin' || pfad.startsWith('/admin/') ? 'admin' : 'portal';
}

// true, wenn der Pfad dem Menüpunkt entspricht oder darunter liegt.
export function istAktiv(pfad, href) {
  return pfad === href || pfad.startsWith(href + '/');
}

// Alle Symbolnamen (Bootstrap Icons 1.13.2); scripts/baueSymbole.js baut daraus das Sprite.
// Navigationspunkte tragen ihren Namen in `symbol`, die übrigen stehen hier unter "Sonstige".
export const SYMBOLE = [
  'inbox', 'plus-circle', 'wallet2', 'check2-circle', 'credit-card', 'bell', 'sun', 'patch-check', 'bug', 'shield-lock',
  'activity', 'x-circle', 'hourglass-split', 'journal-text', 'building', 'credit-card-2-front', 'people', 'alarm',
  'envelope-at', 'palette', 'grid-3x3-gap', 'clock-history', 'list-check', 'database', 'shield-exclamation',
  'envelope-paper', 'arrow-repeat', 'calendar-check', 'card-list', 'speedometer2', 'cone-striped', 'piggy-bank',
  'bar-chart-line', 'key', 'tools',
  // Sonstige: Menü, Farbmodus, Neu laden, Tabelle, Kacheln, Empfänger-Kärtchen (Person)
  'list', 'circle-half', 'arrow-clockwise', 'table', 'grid', 'person', 'x-lg', 'question-circle',
  // Bestätigungs-Haken für KI-Werte in Kontierung und Aufsplitten (views/_ki_bestaetigen.ejs)
  'check-lg',
  // Beleg öffnen (Belegnummer eingeben)
  'search',
  // Währungen (Admin)
  'currency-exchange',
];

// flag: Schlüssel in adminNav bzw. Portal-Option (null = immer sichtbar)
// ---- Menüstruktur Portal und Admin ----
// Neuer Menüpunkt: hier mit `flag` (Schlüssel in `adminNav` bzw. Portal-Option) eintragen; bei Admin-Seiten das Flag in middleware/nav.js
// ergänzen und das Symbol in SYMBOLE aufnehmen (danach `node scripts/baueSymbole.js`).
const PORTAL = [
  { titel: 'Arbeit', punkte: [
    { label: 'Aufgaben', href: '/pool', symbol: 'inbox', flag: null },
    { label: 'Auswertung', href: '/auswertung', symbol: 'bar-chart-line', flag: 'auswertungSichtbar' },
  ] },
  { titel: 'Spesen', punkte: [
    { label: 'Spesen einreichen', href: '/spesen/neu', symbol: 'plus-circle', flag: 'spesenModulAktiv' },
    { label: 'Meine Spesen', href: '/meine-spesen', symbol: 'wallet2', flag: 'spesenModulAktiv' },
  ] },
  { titel: 'Belege', punkte: [
    { label: 'Beleg öffnen', href: '/beleg-oeffnen', symbol: 'search', flag: null },
    { label: 'Abgeschlossene Rechnungen', href: '/meine-abgeschlossenen', symbol: 'check2-circle', flag: null },
    { label: 'Kreditkartenbelege', href: '/kreditkarte', symbol: 'credit-card', flag: 'zeigeKreditkarteNav' },
  ] },
  { titel: 'Persönlich', punkte: [
    // trennung: Label mit weichem Trennstrich (\u00AD) an der richtigen Stelle, falls es in der
    // 210-px-Leiste umbrechen muss (fett beim aktiven Punkt). Nur für die Anzeige.
    { label: 'Benachrichtigungen', trennung: 'Benachrich\u00ADtigungen', href: '/meine-benachrichtigungen', symbol: 'bell', flag: null },
    { label: 'Ferienmodus', href: '/ferienmodus', symbol: 'sun', flag: null },
    { label: 'Zeitstempel prüfen', href: '/zeitstempel-pruefen', symbol: 'patch-check', flag: null },
    { label: 'Problem melden', href: '/fehler-melden', symbol: 'bug', flag: null },
    { label: 'Datenschutz', href: '/datenschutz', symbol: 'shield-lock', flag: null },
  ] },
];

const ADMIN = [
  { titel: 'Vorgänge', punkte: [
    { label: 'Laufende Vorgänge', href: '/admin/vorgaenge', symbol: 'activity', flag: 'vorgaenge', beschreibung: 'Alle offenen Vorgänge, wer zuständig ist und wer Freigabe 2 macht.' },
    { label: 'Export-Übersicht', href: '/admin/export', symbol: 'table', flag: 'vorgaenge', beschreibung: 'Abgeschlossene Belege durchsuchen und den Stand des Exports nach Bexio prüfen.' },
    { label: 'Abgelehnte Rechnungen', href: '/admin/abgelehnt', symbol: 'x-circle', flag: 'abgelehnt', beschreibung: 'Abgelehnte Rechnungen endgültig löschen, mit Begründung und Bestätigung.' },
    { label: 'Altfälle', href: '/admin/altfaelle', symbol: 'hourglass-split', flag: 'altfaelle', beschreibung: 'Belege ohne Freigabe- oder Zahlungsnachweis prüfen und für die Übergabe entscheiden.' },
  ] },
  { titel: 'Stammdaten', punkte: [
    { label: 'Konten', href: '/admin/konten', symbol: 'journal-text', flag: 'konten', beschreibung: 'Konten und ihre Freigeber verwalten.' },
    { label: 'Kreditoren', href: '/admin/kreditoren', symbol: 'building', flag: 'kreditoren', beschreibung: 'Kreditoren verwalten und Absender-Muster zuordnen.' },
    { label: 'Kreditkarten', href: '/admin/kreditkarten', symbol: 'credit-card-2-front', flag: 'kreditkarten', beschreibung: 'Karten, verantwortliche Personen und wer Belege erfassen darf.' },
    { label: 'Budgets', href: '/admin/budgets', symbol: 'piggy-bank', flag: 'budgets', beschreibung: 'Ein Budget pro Konto und Kalenderjahr festlegen oder importieren.' },
    { label: 'Personen', href: '/admin/personen', symbol: 'people', flag: 'personen', beschreibung: 'Synchronisierte Personen, ihr Status und ihre Rechte.' },
  ] },
  { titel: 'Einstellungen', punkte: [
    { label: 'Benachrichtigungen', trennung: 'Benachrich\u00ADtigungen', href: '/admin/benachrichtigungen', symbol: 'envelope-at', flag: 'benachrichtigungen', beschreibung: 'Pro Ereignis: wann die Mail kommt, wer sie bekommt und was drinsteht.' },
    { label: 'Erscheinungsbild', href: '/admin/erscheinungsbild', symbol: 'palette', flag: 'erscheinungsbild', beschreibung: 'Farben, Logo und Standard-Farbmodus.' },
    { label: 'Module', href: '/admin/module', symbol: 'grid-3x3-gap', flag: 'module', beschreibung: 'Optionale Bereiche und Einstellungen ein- oder ausschalten.' },
    { label: 'Währungen', href: '/admin/waehrungen', symbol: 'currency-exchange', flag: 'module', beschreibung: 'Währungen und Umrechnungskurse für Fremdwährungsrechnungen pflegen.' },
    { label: 'Zeitstempel', href: '/admin/zeitstempel', symbol: 'clock-history', flag: 'zeitstempel', beschreibung: 'RFC3161-Zeitstempel-Server (TSA) einstellen.' },
    { label: 'Ersteinrichtung', href: '/admin/ersteinrichtung', symbol: 'list-check', flag: 'ersteinrichtung', beschreibung: 'Die Pflichtschritte der Inbetriebnahme Schritt für Schritt abarbeiten.' },
    { label: 'Gruppenrechte', href: '/admin/gruppenrechte', symbol: 'key', flag: 'gruppenrechte', beschreibung: 'Festlegen, was die Gruppen Superadmin, Manager und Buchhaltung im Admin-Bereich dürfen.' },
  ] },
  { titel: 'Betrieb', punkte: [
    { label: 'Datenbank-Backup', href: '/admin/backup', symbol: 'database', flag: 'backup', beschreibung: 'Sicherung erstellen, Backups verwalten, wiederherstellen.' },
    { label: 'Datei-Quarantäne', href: '/admin/dateiquarantaene', symbol: 'shield-exclamation', flag: 'dateiquarantaene', beschreibung: 'Verwaiste Dateien nach einem Abbruch prüfen, zurückholen oder endgültig löschen.' },
    { label: 'Mail-Protokoll', href: '/admin/mails', symbol: 'envelope-paper', flag: 'mails', beschreibung: 'Versendete und fehlgeschlagene E-Mails.' },
    { label: 'Sync-Übersicht', href: '/admin/sync', symbol: 'arrow-repeat', flag: 'sync', beschreibung: 'ChurchTools-Sync-Historie und feststeckende Jobs.' },
    { label: 'Geplante Jobs', href: '/admin/geplante-jobs', symbol: 'calendar-check', flag: 'geplanteJobs', beschreibung: 'Zeitplan der Cron-Jobs einstellen, manuell auslösen, Verlauf einsehen.' },
    { label: 'Audit-Log', href: '/admin/audit-log', symbol: 'card-list', flag: 'auditLog', beschreibung: 'Durchsuchbare Gesamtsicht über Freigaben und Löschungen.' },
    { label: 'Betrieb & Nutzung', href: '/admin/betrieb', symbol: 'speedometer2', flag: 'betrieb', beschreibung: 'Nutzung, Fehler, Fehlermeldungen, Banner und Datenschutzhinweis.' },
    { label: 'Testmodus', href: '/admin/testmodus', symbol: 'cone-striped', flag: 'testmodus', beschreibung: 'In einer Spielwiese mit Beispieldaten ausprobieren, ohne dass etwas nach aussen wirkt.' },
    { label: 'Wartungsmodus', href: '/admin/wartungsmodus', symbol: 'tools', flag: 'wartungsmodus', beschreibung: 'Das Portal für Updates und Backups vorübergehend für normale Personen sperren.' },
  ] },
];

// Filtert Gruppen und Punkte nach Sichtbarkeit und ergänzt aktiven Zustand sowie Zähler.
function baue(definition, pfad, sichtbar, zaehlerFuer = () => undefined) {
  return definition
    .map((g) => ({
      titel: g.titel,
      punkte: g.punkte
        .filter((p) => p.flag === null || sichtbar(p.flag))
        .map((p) => {
          const punkt = { label: p.label, href: p.href, aktiv: istAktiv(pfad, p.href), symbol: p.symbol };
          if (p.beschreibung) punkt.beschreibung = p.beschreibung;
          if (p.trennung) punkt.trennung = p.trennung;
          const z = zaehlerFuer(p);
          if (z !== undefined) punkt.zaehler = z;
          return punkt;
        }),
    }))
    .filter((g) => g.punkte.length > 0);
}

// Menü für die Portal-Seiten; `offeneAufgaben` erscheint als Zähler am Punkt "Aufgaben".
export function bauePortalGruppen({ pfad, spesenModulAktiv, zeigeKreditkarteNav, offeneAufgaben, auswertungSichtbar = false }) {
  const optionen = { spesenModulAktiv, zeigeKreditkarteNav, auswertungSichtbar };
  return baue(
    PORTAL,
    pfad,
    (flag) => Boolean(optionen[flag]),
    (p) => (p.href === '/pool' && offeneAufgaben > 0 ? offeneAufgaben : undefined),
  );
}

// Menü für den Adminbereich, sichtbar nach den Rechten in `adminNav`.
export function baueAdminGruppen({ pfad, adminNav }) {
  return baue(ADMIN, pfad, (flag) => Boolean(adminNav?.[flag]));
}

// Menüweg zu einer Seite als Text, für Verweise in Mails (services/mailVerweis.js): «Menü «Belege» → «Kreditkartenbelege»» bzw.
// «Admin → «Betrieb» → «Datenbank-Backup»». Der längste passende Menüpunkt gewinnt; null, wenn die Seite in keinem Menü steht.
export function menueWegFuerPfad(pfad) {
  let beste = null;
  for (const [bereich, definition] of [['portal', PORTAL], ['admin', ADMIN]]) {
    for (const gruppe of definition) {
      for (const punkt of gruppe.punkte) {
        if (!istAktiv(pfad, punkt.href)) continue;
        if (!beste || punkt.href.length > beste.href.length) beste = { href: punkt.href, bereich, gruppe: gruppe.titel, label: punkt.label };
      }
    }
  }
  if (!beste) return null;
  return beste.bereich === 'admin'
    ? `Admin → «${beste.gruppe}» → «${beste.label}»`
    : `Menü «${beste.gruppe}» → «${beste.label}»`;
}
