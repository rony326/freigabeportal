// Ereignis-Definitionen für die Admin-Seite "Benachrichtigungen": pro Ereignis Bereich, feste
// Texte, zugehörige Konfig-Schlüssel (Zeiten, Zusatzempfänger) und Variablen der Mail-Vorlage.
// Die Vorlagen-Texte selbst liegen weiter in admin_config (mail_vorlage_*, siehe mailTemplates.js).

// Gruppen der Seite (Reihenfolge der Abschnitte).
export const BEREICHE = ['Allgemein', 'Rechnungen', 'Freigabe 2', 'Warnungen', 'Spesen', 'Rapporte', 'Kreditkarten', 'System & Sicherheit'];

// Variable einer Mail-Vorlage: Name im Platzhalter (%name%), Anzeigename und Beispielwert für die Vorschau.
const v = (name, label, beispiel) => ({ name, label, beispiel });
const NAME = v('empfaengerName', 'Name', 'Anna Muster');
const DATEI = v('jobDateiname', 'Dateiname', 'Rechnung-4711.pdf');
const LINK = v('link', 'Link oder Verweis', 'https://portal.example/pool');
const PORTAL = v('portalName', 'Portalname', 'Freigabeportal');
const STUNDEN = v('stunden', 'Stunden', '24');
const KREDITOR = v('kreditorName', 'Lieferant', 'Muster AG');
const BELEGART = v('belegArt', 'Belegart (Rechnung oder Spesen-Position)', 'Rechnung');

// Ergänzt eine Ereignis-Definition um die Standardwerte.
function ereignis(def) {
  return {
    vorlagenTyp: null,
    automatisch: null,
    empfaengerKey: null,
    empfaengerLeerErlaubt: false,
    empfaengerArt: 'alle',
    zeitKeys: [],
    sofort: false,
    schalter: null,
    variablen: [],
    ...def,
  };
}

// Alle Ereignisse. Felder: `id`, `bereich`, `titel`, `beschreibung`, `vorlagenTyp` (Mailtyp = Schlüssel der Vorlage, null = fester Text),
// `automatisch` (Beschreibung der festen Empfänger), `empfaengerKey` (admin_config-Schlüssel der Zusatzempfänger), `empfaengerLeerErlaubt`,
// `empfaengerArt` ('alle' | 'nurEmail'), `zeitKeys` (einstellbare Fristen/Schwellen), `sofort` (nie gebündelt),
// `schalter` ({ key, label }: Ereignis auf der Seite ein-/ausschaltbar, Wert '1'/'0' in admin_config; null = immer an) und `variablen` (Platzhalter).
// Neues Ereignis: hier eintragen, `vorlagenTyp` in services/mailTemplates.js (TYP_ZU_KEY_INFIX) und die Vorlage in db/adminConfigRepo.js ergänzen.
export const EREIGNISSE = [
  ereignis({
    id: 'zusammenfassung',
    bereich: 'Allgemein',
    titel: 'Zusammenfassung & Versandzeit',
    beschreibung: 'Standard für gebündelte Benachrichtigungen (sofort, täglich oder wöchentlich), Versandzeit und Text der Zusammenfassungs-Mail.',
    vorlagenTyp: 'digest',
    automatisch: 'Personen, die täglich oder wöchentlich gebündelte Mails gewählt haben (oder den Standard übernehmen).',
    // Sonderbehandlung in der Route: kein klassischer zeitKey, sondern Standard, Wochentag und Uhrzeit.
    zeitKeys: [
      { key: 'mail_standard_benachrichtigung', label: 'Standard für Personen ohne eigene Wahl', einheit: 'Anzahl' },
      { key: 'mail_digest_wochentag', label: 'Wochentag der wöchentlichen Zusammenfassung', einheit: 'Anzahl' },
      { key: 'mail_batching_stunde', label: 'Versandzeit (Stunde)', einheit: 'Stunden' },
      { key: 'mail_batching_minute', label: 'Versandzeit (Minute)', einheit: 'Anzahl' },
    ],
    variablen: [
      NAME,
      v('zusammenfassung', 'Art der Zusammenfassung', 'tägliche'),
      v('anzahl', 'Anzahl Ereignisse', '3'),
      v('eintraege', 'Liste der Ereignisse', '- Neue Rechnung zugewiesen: Rechnung-4711.pdf'),
      v('einstellungenLink', 'Einstellungen-Link', 'https://portal.example/einstellungen'),
      LINK,
      PORTAL,
    ],
  }),

  ereignis({
    id: 'links',
    bereich: 'Allgemein',
    titel: 'Links in Mails',
    beschreibung: 'Ob Mails anklickbare Links ins Portal enthalten. Aus: Statt der Adresse steht ein Verweis, zum Beispiel «Menü «Belege» → «Beleg öffnen», Nummer 123». Gilt für alle Mails des Portals und schützt davor, dass Phishing-Mails mit gefälschten Portal-Links nicht von echten zu unterscheiden sind.',
    automatisch: 'Betrifft alle Mails des Portals; es gibt keine eigenen Empfänger oder Texte.',
    schalter: { key: 'mail_links_aktiv', label: 'Links in Mails senden (aus: nur Verweise ohne anklickbaren Link)' },
  }),

  ereignis({
    id: 'chat',
    bereich: 'Allgemein',
    titel: 'CT-Chat',
    beschreibung: 'Benachrichtigungen zusätzlich im ChurchTools-Chat: Ein- und Ausschalten, Links im Chat, Standard für Personen ohne eigene Wahl und Testnachricht. Die Chat-Texte stehen bei den einzelnen Ereignissen.',
    automatisch: 'Betrifft alle Benachrichtigungen, die per Chat zugestellt werden können; es gibt keine eigenen Empfänger.',
  }),

  ereignis({
    id: 'zuweisung',
    bereich: 'Rechnungen',
    titel: 'Neue Rechnung zugewiesen',
    beschreibung: 'Eine Rechnung oder Spesen-Position wird einer Person zur Kontierung, Freigabe 1 oder Freigabe 2 zugewiesen.',
    vorlagenTyp: 'zuweisung',
    automatisch: 'Die zuständige Person.',
    variablen: [NAME, BELEGART, v('grund', 'Grund', 'Die Rechnung wartet auf deine Freigabe.'), DATEI, LINK, PORTAL],
  }),
  ereignis({
    id: 'reminder',
    bereich: 'Rechnungen',
    titel: 'Erinnerung (Pool)',
    beschreibung: 'Eine Rechnung liegt zu lange unbeansprucht im Pool.',
    vorlagenTyp: 'reminder',
    automatisch: null,
    empfaengerKey: 'reminder_empfaenger',
    zeitKeys: [{ key: 'reminder_stunden', label: 'Erinnerung nach', einheit: 'Stunden' }],
    sofort: true,
    variablen: [DATEI, STUNDEN, LINK, PORTAL],
  }),
  ereignis({
    id: 'eskalation',
    bereich: 'Rechnungen',
    titel: 'Eskalation (Pool)',
    beschreibung: 'Eine Rechnung liegt sehr lange unbeansprucht im Pool und wird eskaliert.',
    vorlagenTyp: 'eskalation',
    automatisch: null,
    empfaengerKey: 'eskalation_empfaenger',
    zeitKeys: [{ key: 'eskalation_stunden', label: 'Eskalation nach', einheit: 'Stunden' }],
    sofort: true,
    variablen: [DATEI, STUNDEN, LINK, PORTAL],
  }),
  ereignis({
    id: 'ablehnung',
    bereich: 'Rechnungen',
    titel: 'Abgelehnt',
    beschreibung: 'Eine Rechnung oder Spesen-Position wird abgelehnt und geht zur Überarbeitung zurück.',
    vorlagenTyp: 'ablehnung',
    automatisch: 'Die zuständige Person der Rechnung (bzw. ihre Vertretung); die Portal-Admin-Gruppe, wenn Freigabe 1 an die Administration eskaliert war; bei Spesen die einreichende Person.',
    variablen: [NAME, BELEGART, v('grund', 'Grund', 'Deine Rechnung wurde abgelehnt:'), DATEI, v('begruendung', 'Begründung', 'Betrag stimmt nicht'), LINK, PORTAL],
  }),
  ereignis({
    id: 'admin-umzuweisung',
    bereich: 'Rechnungen',
    titel: 'Von Administration übergeben',
    beschreibung: 'Die Administration hängt einen laufenden Vorgang auf eine andere Person um oder legt eine abgelehnte Rechnung zurück in den Pool.',
    vorlagenTyp: 'admin-umzuweisung',
    automatisch: 'Die neue und die bisher zuständige Person; bei «Zurück in den Pool» nur die bisher zugewiesene.',
    sofort: true,
    variablen: [NAME, v('grund', 'Grund', 'Admin hat dir einen Vorgang übergeben.'), DATEI, v('adminName', 'Name der Administration', 'Beat Admin'), v('bemerkung', 'Bemerkung', 'Bitte bis Freitag erledigen'), LINK, PORTAL],
  }),
  ereignis({
    id: 'kommentar',
    bereich: 'Rechnungen',
    titel: 'Neuer Kommentar',
    beschreibung: 'Zu einem Vorgang wurde ein Kommentar geschrieben.',
    vorlagenTyp: 'kommentar',
    automatisch: 'Die am Vorgang beteiligten Personen und alle im Kommentar erwähnten Personen (ausser der schreibenden Person).',
    variablen: [NAME, v('verfasserName', 'Verfasser', 'Beat Muster'), v('jobId', 'Vorgangsnummer', '123'), DATEI, v('kommentarText', 'Kommentartext', 'Bitte Beleg nachreichen.'), LINK, PORTAL],
  }),

  ereignis({
    id: 'freigabe2-reminder',
    bereich: 'Freigabe 2',
    titel: 'Erinnerung Freigabe 2',
    beschreibung: 'Eine Rechnung wartet zu lange auf Freigabe 2.',
    vorlagenTyp: 'freigabe2-reminder',
    automatisch: 'Die für Freigabe 2 zuständige Person.',
    zeitKeys: [{ key: 'freigabe2_reminder_stunden', label: 'Erinnerung nach', einheit: 'Stunden' }],
    sofort: true,
    variablen: [NAME, DATEI, STUNDEN, LINK, PORTAL],
  }),
  ereignis({
    id: 'freigabe2-eskalation',
    bereich: 'Freigabe 2',
    titel: 'Übergabe an Administration (Freigabe 2)',
    beschreibung: 'Eine Rechnung wartet sehr lange auf Freigabe 2 und wird an die Administration übergeben.',
    vorlagenTyp: 'freigabe2-eskalation',
    automatisch: null,
    empfaengerKey: 'freigabe2_eskalation_empfaenger',
    zeitKeys: [{ key: 'freigabe2_eskalation_stunden', label: 'Übergabe nach', einheit: 'Stunden' }],
    sofort: true,
    variablen: [DATEI, STUNDEN, LINK, PORTAL],
  }),

  ereignis({
    id: 'auffaelligkeiten',
    bereich: 'Warnungen',
    titel: 'Auffälligkeiten bei Kontierung',
    beschreibung: 'Eine Rechnung wurde trotz bestätigter Auffälligkeiten (z. B. IBAN, ungewöhnlicher Betrag) kontiert.',
    vorlagenTyp: 'auffaelligkeiten-warnung',
    automatisch: 'Die kontierende Person und Freigeber 1 und 2 des Kontos.',
    empfaengerKey: 'iban_abweichung_empfaenger',
    zeitKeys: [
      { key: 'pruefung_betrag_min_rechnungen', label: 'Mindestanzahl früherer Rechnungen', einheit: 'Anzahl' },
      { key: 'pruefung_betrag_faktor', label: 'Faktor über Durchschnitt', einheit: 'Faktor' },
      { key: 'pruefung_betrag_minimum', label: 'Mindestbetrag für Ausreisser', einheit: 'CHF' },
      { key: 'pruefung_neuer_kreditor_betrag', label: 'Betrag ab dem ein neuer Lieferant auffällt', einheit: 'CHF' },
      { key: 'pruefung_gleicher_betrag_tage', label: 'Zeitfenster gleicher Betrag', einheit: 'Tage' },
    ],
    sofort: true,
    variablen: [
      DATEI,
      v('bestaetigtVon', 'Bestätigt von', 'Anna Muster'),
      KREDITOR,
      v('auffaelligkeiten', 'Liste der Auffälligkeiten', '- Betrag ungewöhnlich hoch'),
      v('bemerkung', 'Bemerkung der prüfenden Person', 'Mit Lieferant telefoniert'),
      LINK,
      PORTAL,
    ],
  }),
  ereignis({
    id: 'iban-aenderung',
    bereich: 'Warnungen',
    titel: 'IBAN eines Lieferanten geändert',
    beschreibung: 'Bei einem Lieferanten wurde eine IBAN hinzugefügt oder gelöscht (auch beim Anlegen eines neuen Lieferanten mit IBAN). Die Person, die die Änderung macht, bekommt die Meldung ebenfalls, wenn sie Empfänger ist.',
    vorlagenTyp: 'iban-aenderung',
    automatisch: null,
    empfaengerKey: 'iban_aenderung_empfaenger',
    sofort: true,
    variablen: [
      KREDITOR,
      v('iban', 'IBAN (gekürzt)', 'CH93 … 2957'),
      v('aktion', 'Art der Änderung', 'hinzugefügt'),
      v('geaendertVon', 'Geändert von', 'Anna Muster'),
      v('zeitpunkt', 'Zeitpunkt', '15.11.2026 09:30'),
      LINK,
      PORTAL,
    ],
  }),
  ereignis({
    id: 'rechnungsnummer-warnung',
    bereich: 'Warnungen',
    titel: 'Rechnungsnummer doppelt',
    beschreibung: 'Dieselbe Rechnungsnummer ist bei diesem Lieferanten bereits erfasst.',
    vorlagenTyp: 'rechnungsnummer-warnung',
    automatisch: 'Die kontierende Person und Freigeber 1 und 2 des Kontos.',
    sofort: true,
    variablen: [DATEI, KREDITOR, v('rechnungsnummer', 'Rechnungsnummer', 'RE-2026-001'), v('dupJobIds', 'Andere Vorgänge', '#12, #15'), LINK, PORTAL],
  }),
  ereignis({
    id: 'duplikat-warnung',
    bereich: 'Warnungen',
    titel: 'Mögliche doppelte Rechnung',
    beschreibung: 'Ein anderer Vorgang mit gleichem Lieferanten, Betrag und Zahlungsziel wurde kurz zuvor erfasst.',
    vorlagenTyp: 'duplikat-warnung',
    automatisch: 'Die kontierende Person und Freigeber 1 und 2 des Kontos.',
    sofort: true,
    variablen: [DATEI, KREDITOR, v('betrag', 'Betrag', '1250.00'), v('zahlungsziel', 'Zahlungsziel', '2026-12-01'), v('tage', 'Zeitfenster in Tagen', '14'), v('dupJobIds', 'Andere Vorgänge', '#12, #15'), LINK, PORTAL],
  }),

  ereignis({
    id: 'spesen-bestaetigung',
    bereich: 'Spesen',
    titel: 'Spesen freigegeben',
    beschreibung: 'Bestätigung, sobald alle Positionen einer Spesenabrechnung erledigt sind und mindestens eine freigegeben wurde; mit den gestempelten Belegen als Anhang.',
    vorlagenTyp: 'spesen-bestaetigung',
    automatisch: 'Die Person, die die Spesen eingereicht hat.',
    schalter: { key: 'spesen_bestaetigung_aktiv', label: 'Spesen-Bestätigung an Einreichende' },
    sofort: true,
    variablen: [
      v('name', 'Name', 'Anna Muster'),
      v('titel', 'Titel der Abrechnung', 'Lagerwochenende'),
      v('eingereicht_am', 'Eingereicht am', '02.11.2026'),
      v('positionen', 'Freigegebene Positionen', '- Bahnbillett: CHF 42.00'),
      v('summe', 'Total in CHF', '42.00'),
      // Die beiden folgenden Bausteine sind leer oder bringen ihre Zeilenumbrüche selbst mit.
      v('nicht_freigegeben', 'Nicht freigegebene Positionen', '\nNicht freigegeben:\n- Parkgebühr: CHF 8.00 (Beleg fehlt)\n'),
      v('anhang_hinweis', 'Hinweis zum Anhang', '\nDie gestempelten Belege findest du im Anhang.\n'),
      v('portal_url', 'Adresse des Portals', 'https://portal.example'),
      PORTAL,
    ],
  }),

  ereignis({
    id: 'rapport-zuweisung',
    bereich: 'Rapporte',
    titel: 'Rapport zur Kenntnisnahme',
    beschreibung: 'Ein Dokument wird einer Person zur Kenntnisnahme zugewiesen.',
    vorlagenTyp: 'rapport-zuweisung',
    automatisch: 'Die Personen, die das Dokument zur Kenntnis nehmen sollen.',
    variablen: [NAME, DATEI, v('markiertVon', 'Markiert von', 'Beat Muster'), v('bemerkung', 'Bemerkung', 'Bitte bis Freitag lesen'), LINK, PORTAL],
  }),
  ereignis({
    id: 'rapport-reminder',
    bereich: 'Rapporte',
    titel: 'Erinnerung Rapport',
    beschreibung: 'Eine Kenntnisnahme steht zu lange aus.',
    vorlagenTyp: 'rapport-reminder',
    automatisch: 'Jede Person, die noch nicht bestätigt hat.',
    zeitKeys: [{ key: 'rapport_reminder_stunden', label: 'Erinnerung nach', einheit: 'Stunden' }],
    sofort: true,
    variablen: [NAME, DATEI, STUNDEN, LINK, PORTAL],
  }),
  ereignis({
    id: 'rapport-eskalation',
    bereich: 'Rapporte',
    titel: 'Eskalation Rapport',
    beschreibung: 'Eine Kenntnisnahme steht sehr lange aus; die Empfänger werden informiert.',
    vorlagenTyp: 'rapport-eskalation',
    automatisch: null,
    empfaengerKey: 'rapport_eskalation_empfaenger',
    empfaengerLeerErlaubt: true,
    zeitKeys: [{ key: 'rapport_eskalation_stunden', label: 'Eskalation nach', einheit: 'Stunden' }],
    sofort: true,
    variablen: [DATEI, STUNDEN, v('offenePersonen', 'Personen mit offener Kenntnisnahme', 'Anna Muster, Beat Muster'), LINK, PORTAL],
  }),

  ereignis({
    id: 'kk-abrechnung-zugewiesen',
    bereich: 'Kreditkarten',
    titel: 'Abrechnung zum Abgleich',
    beschreibung: 'Eine Kreditkartenabrechnung wartet auf den Abgleich.',
    vorlagenTyp: 'kk-abrechnung-zugewiesen',
    automatisch: 'Die verantwortliche Person der Karte (bzw. ihre Vertretung).',
    variablen: [NAME, v('karte', 'Karte', 'Visa Verein'), v('anzahlBelege', 'Anzahl offener Belege', '4'), DATEI, LINK, PORTAL],
  }),
  ereignis({
    id: 'kk-beleg-erinnerung',
    bereich: 'Kreditkarten',
    titel: 'Belege-Erinnerung',
    beschreibung: 'Kreditkartenbelege oder -abrechnungen sind seit längerem offen.',
    vorlagenTyp: 'kk-beleg-erinnerung',
    automatisch: 'Die Personen mit offenen Belegen und die verantwortliche Person der Karte (bzw. ihre Vertretung).',
    // Die Tage-Schwelle (kk_beleg_erinnerung_tage) wird unter /admin/geplante-jobs bearbeitet.
    sofort: true,
    variablen: [NAME, v('tage', 'Tage', '45'), v('anzahl', 'Anzahl', '3'), v('eintraege', 'Liste der offenen Belege', '- Beleg vom 01.10.2026'), LINK, PORTAL],
  }),
  ereignis({
    id: 'kk-beleg-eingegangen',
    bereich: 'Kreditkarten',
    titel: 'Beleg eingegangen',
    beschreibung: 'Ein per Mail eingereichter Kreditkartenbeleg ist im Portal eingegangen.',
    vorlagenTyp: 'kk-beleg-eingegangen',
    automatisch: 'Die Person, die den Beleg per Mail eingereicht hat.',
    sofort: true,
    variablen: [NAME, LINK, PORTAL],
  }),

  ereignis({
    id: 'sync-fehler',
    bereich: 'System & Sicherheit',
    titel: 'Sync-Fehler',
    beschreibung: 'Der ChurchTools-Personen-Sync ist fehlgeschlagen.',
    vorlagenTyp: 'sync-fehler',
    automatisch: null,
    empfaengerKey: 'sync_fehler_empfaenger',
    sofort: true,
    variablen: [v('zeitpunkt', 'Zeitpunkt', '2026-11-10T02:00:00.000Z'), v('fehlerDetails', 'Fehlerdetails', 'ChurchTools nicht erreichbar'), LINK, PORTAL],
  }),
  ereignis({
    id: 'neues-geraet',
    bereich: 'System & Sicherheit',
    titel: 'Neues Gerät',
    beschreibung: 'Anmeldung von einem bisher unbekannten Gerät.',
    vorlagenTyp: 'neues-geraet',
    automatisch: 'Die Person, die sich angemeldet hat.',
    sofort: true,
    variablen: [NAME, v('zeitpunkt', 'Zeitpunkt', '10.11.2026 08:15'), v('geraet', 'Gerät', 'Firefox auf Linux'), v('ip', 'IP-Adresse', '192.0.2.10'), v('kontakt', 'Kontakt bei Fragen', 'it@example.org'), PORTAL],
  }),
  ereignis({
    id: 'fehlermeldung',
    bereich: 'System & Sicherheit',
    titel: 'Fehlermeldung',
    beschreibung: 'Jemand hat über "Problem melden" einen Fehler gemeldet.',
    vorlagenTyp: 'fehlermeldung',
    automatisch: 'Alle aktiven Personen mit dem Recht "Betrieb & Nutzung".',
    sofort: true,
    variablen: [NAME, v('meldendePerson', 'Meldende Person', 'Anna Muster'), v('seite', 'Seite', '/pool'), v('fehlerId', 'Fehler-ID', 'a1b2c3d4'), v('beschreibung', 'Beschreibung', 'Der Knopf reagiert nicht.'), LINK, PORTAL],
  }),
  ereignis({
    id: 'audit-pruefnummer',
    bereich: 'System & Sicherheit',
    titel: 'Audit-Prüfnummer',
    beschreibung: 'Regelmässige Prüfnummer des Audit-Protokolls für die externe Revision.',
    vorlagenTyp: 'audit-pruefnummer',
    automatisch: null,
    empfaengerKey: 'audit_revision_empfaenger',
    empfaengerLeerErlaubt: true,
    // Externe Revisoren haben kein Konto: nur E-Mail-Adressen.
    empfaengerArt: 'nurEmail',
    sofort: true,
    variablen: [
      v('paketNr', 'Paketnummer', '42'),
      v('pruefnummer', 'Prüfnummer', 'AB12-CD34-EF56'),
      v('vonZeit', 'Zeitraum von', '01.10.2026 00:00'),
      v('bisZeit', 'Zeitraum bis', '31.10.2026 23:59'),
      v('anzahlEreignisse', 'Anzahl Ereignisse', '1523'),
      v('zeitstempelZeit', 'Zeitpunkt des Zeitstempels', '01.11.2026 03:15'),
      v('ohneZeitstempel', 'Pakete ohne Zeitstempel', '0'),
      v('pruefseite', 'Prüfseite (Link oder Verweis)', 'https://portal.example/audit-pruefen'),
      PORTAL,
    ],
  }),
  ereignis({
    id: 'sicherheitsalarm',
    bereich: 'System & Sicherheit',
    titel: 'Sicherheitsalarm',
    beschreibung: 'Sammelwarnung bei Sicherheitsproblemen: ungeklärte Backup-Löschungen, Probleme mit dem Zeitstempel (Sperrliste/CRL) und dem Audit-Protokoll. Der Text ist fest und nicht anpassbar.',
    vorlagenTyp: null,
    automatisch: null,
    empfaengerKey: 'sicherheitsalarm_empfaenger',
    zeitKeys: [{ key: 'sicherheitsalarm_wiederholung_stunden', label: 'Wiederholung frühestens nach', einheit: 'Stunden' }],
    sofort: true,
  }),
];

// @returns {object|undefined} das Ereignis zur id
export function findeEreignis(id) {
  return EREIGNISSE.find((e) => e.id === id);
}
