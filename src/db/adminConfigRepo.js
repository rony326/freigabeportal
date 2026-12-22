// Zugriff auf die Tabelle `admin_config` (Schlüssel/Wert) – alle in der Oberfläche einstellbaren Werte
// (Fristen, Empfänger, Mail-Vorlagen, Modul-Schalter, Zeitpläne, Grenzwerte).
//
// `DEFAULTS` ist die Werkseinstellung UND die Liste aller bekannten Schlüssel: `seedDefaults()` legt beim Start
// fehlende Schlüssel an und überschreibt nie einen bestehenden Wert. Ein neuer Schlüssel gehört hier hinein.
// Werte sind immer Strings ('0'/'1' für Schalter, Zahlen als Text, Empfänger als `gruppe:xyz` oder Personenlisten,
// siehe services/empfaenger.js). Die Bedeutung der Gruppen ist in docs/admin-bereich.md beschrieben.

export const DEFAULTS = {
  // --- Pool-Erinnerung/-Eskalation (Stunden bis zur Mail; Empfänger siehe services/empfaenger.js) ---
  reminder_stunden: '24',
  eskalation_stunden: '48',
  reminder_empfaenger: 'gruppe:buchhaltung',
  eskalation_empfaenger: 'gruppe:buchhaltung',
  // --- Freigabe 2: Erinnerung und Eskalation an die Administration ---
  freigabe2_reminder_stunden: '24',
  freigabe2_eskalation_stunden: '48',
  freigabe2_eskalation_empfaenger: 'gruppe:admin',
  // --- Erscheinungsbild (middleware/branding.js, Admin → Erscheinungsbild) ---
  branding_farbe_primaer: '#2f4858',
  branding_farbe_sekundaer: '#4d7ea8',
  branding_theme_default: 'system',
  branding_logo_ausrichtung: 'links',
  footer_text: 'Freigabeportal',
  seiten_titel: 'Freigabeportal',
  // --- Mail-Log, Personen-Sync-Schutzgrenzen und Audit-Anzeige ---
  mail_log_aufbewahrung_tage: '90',
  sync_max_deaktivierung_prozent: '50',
  sync_max_deaktivierung_anzahl: '10',
  sync_fehler_empfaenger: 'gruppe:admin',
  iban_abweichung_empfaenger: 'gruppe:admin',
  // Meldung "IBAN eines Lieferanten hinzugefügt/gelöscht" (services/ibanAenderung.js): Buchhaltung und Administration.
  iban_aenderung_empfaenger: 'gruppe:buchhaltung\ngruppe:admin',
  audit_log_lokale_zeit: '0',
  // --- Zeitpläne der Hintergrund-Jobs (services/scheduler.js; Stunde/Minute bzw. Intervall in Minuten) ---
  cron_sync_personen_stunde: '2',
  cron_sync_personen_minute: '0',
  cron_pdf_bereinigung_stunde: '2',
  cron_pdf_bereinigung_minute: '30',
  cron_pool_erinnerungen_intervall_minuten: '60',
  cron_freigabe2_erinnerungen_intervall_minuten: '60',
  // --- Zeitstempeldienst (RFC 3161): leere URL = Zeitstempel deaktiviert ---
  zeitstempel_tsa_url: '',
  zeitstempel_tsa_user: '',
  zeitstempel_tsa_passwort: '',
  cron_zeitstempel_nachholen_intervall_minuten: '5',
  cron_split_gruppen_nachholen_intervall_minuten: '15',
  zeitstempel_warnung_ab_stunden: '2',
  // --- Datenbank-Sicherung ---
  backup_cron_stunde: '3',
  backup_cron_minute: '0',
  backup_aufbewahrung_anzahl: '14',
  // --- Wartungsmodus und Modul-Schalter (Spesen, Kreditkarten) ---
  wartungsmodus_aktiv: '0',
  wartungsmodus_hinweis: '',
  wartungsmodus_seit: '',
  modul_spesen_aktiv: '1',
  modul_kreditkarten_aktiv: '0',
  // Rapporte (nur zur Kenntnis): Modul standardmässig aus; Erinnerung/Eskalation in Stunden.
  // rapport_eskalation_empfaenger: Format wie freigabe2_eskalation_empfaenger, leer = Admin-Gruppe.
  modul_rapporte_aktiv: '0',
  rapport_reminder_stunden: '72',
  rapport_eskalation_stunden: '168',
  rapport_eskalation_empfaenger: '',
  cron_rapport_erinnerungen_intervall_minuten: '60',
  kontierung_strikte_freigeber1_pruefung: '0',
  // Bestätigungsmail an die einreichende Person, sobald ihre Spesenabrechnung erledigt ist (Admin → Benachrichtigungen).
  spesen_bestaetigung_aktiv: '1',
  // --- Mail-Vorlagen: je Ereignis Betreff + Text mit %platzhaltern% (services/mailTemplates.js, Admin → Benachrichtigungen) ---
  // %belegArt%: «Rechnung» oder «Spesen-Position» (services/notify.js belegArtFuerJob).
  mail_vorlage_zuweisung_betreff: 'Freigabeportal: Neue %belegArt% zur Bearbeitung',
  // Links in Mails: '1' = anklickbare Adressen wie bisher, '0' = Verweis auf den Ort im Portal (services/mailVerweis.js).
  mail_links_aktiv: '0',
  // Chat-Benachrichtigungen (Matrix): globaler Schalter, Bereiche mit Chat als Standard (kommagetrennt), Versuche bis Mail-Rückfall,
  // Links im Chat (eigener Schalter, unabhängig von mail_links_aktiv).
  chat_aktiv: '0',
  chat_standard_bereiche: '',
  chat_max_versuche: '6',
  chat_links_aktiv: '0',
  // Chat-Texte je Mailtyp (services/chatTexte.js): nur die Variablen empfaengerName, belegArt, vorgangsnummer, link, portalName, stunden.
  chat_vorlage_zuweisung: 'Neue %belegArt% zugewiesen (Nr. %vorgangsnummer%). %link%',
  chat_vorlage_reminder: 'Erinnerung: %belegArt% Nr. %vorgangsnummer% wartet seit %stunden% Stunden auf dich. %link%',
  chat_vorlage_eskalation: 'Eskalation: %belegArt% Nr. %vorgangsnummer% ist seit %stunden% Stunden offen. %link%',
  chat_vorlage_ablehnung: '%belegArt% Nr. %vorgangsnummer% wurde abgelehnt. %link%',
  chat_vorlage_auffaelligkeiten_warnung: 'Auffälligkeiten bei %belegArt% Nr. %vorgangsnummer%. Bitte prüfen. %link%',
  chat_vorlage_rechnungsnummer_warnung: 'Warnung zur Rechnungsnummer bei %belegArt% Nr. %vorgangsnummer%. Bitte prüfen. %link%',
  chat_vorlage_digest: 'Neue Zusammenfassung im %portalName%. %link%',
  chat_vorlage_freigabe2_reminder: 'Erinnerung: %belegArt% Nr. %vorgangsnummer% wartet seit %stunden% Stunden auf die zweite Freigabe. %link%',
  chat_vorlage_freigabe2_eskalation: 'Eskalation: %belegArt% Nr. %vorgangsnummer% wartet seit %stunden% Stunden auf die zweite Freigabe. %link%',
  chat_vorlage_kk_abrechnung_zugewiesen: 'Neue Kreditkarten-Abrechnung zugewiesen (Nr. %vorgangsnummer%). %link%',
  chat_vorlage_kk_beleg_erinnerung: 'Erinnerung: Für die Kreditkarten-Abrechnung fehlen noch Belege (Nr. %vorgangsnummer%). %link%',
  chat_vorlage_kk_beleg_eingegangen: 'Ein Beleg zur Kreditkarten-Abrechnung ist eingegangen (Nr. %vorgangsnummer%). %link%',
  chat_vorlage_admin_umzuweisung: '%belegArt% Nr. %vorgangsnummer% muss neu zugewiesen werden. %link%',
  chat_vorlage_duplikat_warnung: 'Mögliches Duplikat bei %belegArt% Nr. %vorgangsnummer%. Bitte prüfen. %link%',
  chat_vorlage_neues_geraet: 'Neue Anmeldung von einem unbekannten Gerät im %portalName%. Warst du das nicht, melde dich bei der Administration. %link%',
  chat_vorlage_fehlermeldung: 'Neue Fehlermeldung im %portalName%. %link%',
  chat_vorlage_kommentar: 'Neuer Kommentar zu %belegArt% Nr. %vorgangsnummer%. %link%',
  chat_vorlage_rapport_zuweisung: 'Neuer Rapport zugewiesen (Nr. %vorgangsnummer%). %link%',
  chat_vorlage_rapport_reminder: 'Erinnerung: Rapport Nr. %vorgangsnummer% wartet seit %stunden% Stunden auf dich. %link%',
  chat_vorlage_rapport_eskalation: 'Eskalation: Rapport Nr. %vorgangsnummer% ist seit %stunden% Stunden offen. %link%',
  chat_vorlage_iban_aenderung: 'Die IBAN eines Kreditors hat sich geändert (Nr. %vorgangsnummer%). Bitte prüfen. %link%',
  chat_vorlage_sicherheitsalarm: 'Sicherheitsalarm im %portalName%. Bitte prüfen. %link%',
  mail_vorlage_zuweisung_text: 'Hallo %empfaengerName%,\n\n%grund%\n\nBeleg: %jobDateiname%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_reminder_betreff: 'Freigabeportal: Rechnung wartet im Pool',
  mail_vorlage_reminder_text: 'Diese Rechnung ist seit mehr als %stunden% Stunden unbeansprucht im Pool: %jobDateiname%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_eskalation_betreff: 'Freigabeportal: Eskalation – Rechnung seit langem unbeansprucht',
  mail_vorlage_eskalation_text: 'Diese Rechnung ist seit mehr als %stunden% Stunden unbeansprucht im Pool und wurde eskaliert: %jobDateiname%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_freigabe2_reminder_betreff: 'Freigabeportal: Offene Freigabe wartet auf dich',
  mail_vorlage_freigabe2_reminder_text: 'Hallo %empfaengerName%,\n\ndiese Rechnung wartet seit mehr als %stunden% Stunden auf deine Freigabe: %jobDateiname%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_freigabe2_eskalation_betreff: 'Freigabeportal: Eskalation – Freigabe seit langem ausstehend',
  mail_vorlage_freigabe2_eskalation_text: 'Diese Rechnung wartet seit mehr als %stunden% Stunden auf Freigabe 2 und wurde an die Administration übergeben: %jobDateiname%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_ablehnung_betreff: 'Freigabeportal: %belegArt% abgelehnt',
  mail_vorlage_ablehnung_text: 'Hallo %empfaengerName%,\n\n%grund% %jobDateiname%\n\nGrund: %begruendung%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_sync_fehler_betreff: 'Freigabeportal: ChurchTools-Sync fehlgeschlagen',
  mail_vorlage_sync_fehler_text: 'Der ChurchTools-Personen-Sync konnte nicht erfolgreich abgeschlossen werden (%zeitpunkt%): %fehlerDetails%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_auffaelligkeiten_warnung_betreff: 'Freigabeportal: Auffälligkeiten bei Rechnung %jobDateiname%',
  mail_vorlage_auffaelligkeiten_warnung_text: 'Hallo\n\n%bestaetigtVon% hat die Rechnung "%jobDateiname%" (Lieferant: %kreditorName%) trotz folgender Auffälligkeiten kontiert:\n\n%auffaelligkeiten%\n\nWie geprüft: %bemerkung%\n\nBitte schau sie dir vor der Freigabe genau an: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_iban_aenderung_betreff: 'Freigabeportal: IBAN von %kreditorName% %aktion%',
  mail_vorlage_iban_aenderung_text: 'Hallo\n\nBei den Lieferanten wurde eine IBAN geändert:\n\nLieferant: %kreditorName%\nIBAN: %iban%\nÄnderung: IBAN %aktion%\nDurch: %geaendertVon%\nZeitpunkt: %zeitpunkt%\n\nBitte prüfe, ob diese Änderung erwartet war. Wenn nicht, melde dich bitte sofort bei der Administration: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_rechnungsnummer_warnung_betreff: 'Freigabeportal: Doppelte Rechnungsnummer festgestellt',
  mail_vorlage_rechnungsnummer_warnung_text: 'Bei der Kontierung von "%jobDateiname%" (Lieferant: %kreditorName%) wurde die Rechnungsnummer "%rechnungsnummer%" bereits bei einem anderen Job erfasst (%dupJobIds%).\n\nBitte prüfen: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_digest_betreff: 'Freigabeportal: Deine %zusammenfassung% Zusammenfassung (%anzahl% Ereignisse)',
  mail_vorlage_digest_text: 'Hallo %empfaengerName%,\n\nDeine %zusammenfassung% Zusammenfassung (Einstellung ändern: %einstellungenLink%)\n\nFolgende Ereignisse warten auf dich:\n\n%eintraege%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  // Abgelöst durch mail_standard_benachrichtigung (wird nicht mehr gelesen, Schlüssel bleibt).
  mail_batching_aktiv: '0',
  // Persönliche Bündelung: Standard für Personen ohne eigene Wahl; Wochentag des wöchentlichen
  // Digests (1 = Montag … 7 = Sonntag). Uhrzeit: mail_batching_stunde/-minute.
  mail_standard_benachrichtigung: 'sofort',
  mail_digest_wochentag: '1',
  mail_batching_stunde: '7',
  mail_batching_minute: '0',
  mail_vorlage_kk_abrechnung_zugewiesen_betreff: 'Freigabeportal: Kreditkartenabrechnung zum Abgleich',
  mail_vorlage_kk_abrechnung_zugewiesen_text: 'Hallo %empfaengerName%,\n\neine Abrechnung der Karte "%karte%" wartet auf deinen Abgleich (%jobDateiname%). Zu dieser Karte sind aktuell %anzahlBelege% offene Belege erfasst.\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  kk_beleg_erinnerungen_aktiv: '1',
  kk_beleg_erinnerung_tage: '45',
  cron_kk_beleg_erinnerungen_stunde: '8',
  cron_kk_beleg_erinnerungen_minute: '0',
  mail_vorlage_kk_beleg_erinnerung_betreff: 'Freigabeportal: Offene Kreditkartenbelege',
  mail_vorlage_kk_beleg_erinnerung_text: 'Hallo %empfaengerName%,\n\nfolgende Kreditkartenbelege bzw. -abrechnungen sind seit mehr als %tage% Tagen offen (%anzahl%):\n\n%eintraege%\n\nBitte im Freigabeportal anmelden: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_kk_beleg_eingegangen_betreff: 'Freigabeportal: Kreditkartenbeleg eingegangen – bitte ergänzen',
  mail_vorlage_kk_beleg_eingegangen_text: 'Hallo %empfaengerName%,\n\ndein per Mail eingereichter Kreditkartenbeleg ist im Portal eingegangen. Bitte ergänze Karte, Betrag, Kaufdatum und Beschreibung: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_duplikat_warnung_betreff: 'Freigabeportal: Mögliche doppelte Rechnung festgestellt',
  mail_vorlage_duplikat_warnung_text: 'Bei der Kontierung von "%jobDateiname%" (Lieferant: %kreditorName%) wurde ein anderer Vorgang mit gleichem Betrag (%betrag%) und gleichem Zahlungsziel (%zahlungsziel%) gefunden, der innerhalb von %tage% Tagen eingegangen ist (%dupJobIds%). Möglicherweise wurde dieselbe Rechnung zweimal erfasst.\n\nBitte prüfen: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_audit_pruefnummer_betreff: 'Freigabeportal: Audit-Prüfnummer für die Revision',
  mail_vorlage_audit_pruefnummer_text: 'Guten Tag\n\ndies ist die regelmässige Prüfnummer des Audit-Protokolls des %portalName%. Bitte diese Mail aufbewahren.\n\nPaketnummer: %paketNr%\nPrüfnummer: %pruefnummer%\nZeitraum: %vonZeit% bis %bisZeit%\nProtokollierte Ereignisse insgesamt: %anzahlEreignisse%\nZeitstempel: %zeitstempelZeit%\nPakete noch ohne Zeitstempel: %ohneZeitstempel%\n\nBei der Prüfung: Paketnummer und Prüfnummer auf %pruefseite% eingeben. Stimmt alles, wurde das Protokoll seit dieser Mail nicht verändert.\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_neues_geraet_betreff: 'Freigabeportal: Neue Anmeldung von einem unbekannten Gerät',
  mail_vorlage_neues_geraet_text: 'Hallo %empfaengerName%,\n\nam %zeitpunkt% wurde eine Anmeldung in deinem Konto im %portalName% von einem neuen Gerät festgestellt.\n\nGerät: %geraet%\nIP-Adresse: %ip%\n\nWarst du das nicht? Melde dich bei %kontakt%.\n\nWenn du deine Browserdaten gelöscht oder ein privates Fenster benutzt hast, kann auch das der Grund sein.\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_fehlermeldung_betreff: 'Freigabeportal: Neue Fehlermeldung von %meldendePerson%',
  mail_vorlage_fehlermeldung_text: 'Hallo %empfaengerName%,\n\n%meldendePerson% hat im %portalName% ein Problem gemeldet.\n\nSeite: %seite%\nFehler-ID: %fehlerId%\nBeschreibung: %beschreibung%\n\nZur Meldung: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_kommentar_betreff: 'Freigabeportal: Neuer Kommentar zu %jobDateiname% (Vorgang %jobId%)',
  mail_vorlage_kommentar_text: 'Hallo %empfaengerName%,\n\n%verfasserName% hat einen Kommentar zum Vorgang %jobId% (%jobDateiname%) geschrieben:\n\n%kommentarText%\n\nZum Vorgang: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_spesen_bestaetigung_betreff: 'Freigabeportal: Deine Spesen «%titel%» sind freigegeben',
  mail_vorlage_spesen_bestaetigung_text: 'Hallo %name%\n\nDeine Spesenabrechnung «%titel%» vom %eingereicht_am% ist freigegeben. Die folgenden Positionen werden nun zur Auszahlung vorbereitet:\n\n%positionen%\n\nTotal: CHF %summe%\n%nicht_freigegeben%%anhang_hinweis%\nZum Freigabeportal: %portal_url%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_rapport_zuweisung_betreff: 'Freigabeportal: Dokument zur Kenntnisnahme',
  mail_vorlage_rapport_zuweisung_text: 'Hallo %empfaengerName%,\n\n%markiertVon% bittet dich, folgendes Dokument zur Kenntnis zu nehmen: %jobDateiname%\n\nBemerkung: %bemerkung%\n\nBitte im Freigabeportal ansehen und die Kenntnisnahme bestätigen: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_rapport_reminder_betreff: 'Freigabeportal: Dokument wartet auf deine Kenntnisnahme',
  mail_vorlage_rapport_reminder_text: 'Hallo %empfaengerName%,\n\ndieses Dokument wartet seit mehr als %stunden% Stunden auf deine Kenntnisnahme: %jobDateiname%\n\nBitte im Freigabeportal ansehen und bestätigen: %link%\n\nFreundliche Grüsse\n%portalName%',
  mail_vorlage_rapport_eskalation_betreff: 'Freigabeportal: Kenntnisnahme seit langem ausstehend',
  mail_vorlage_rapport_eskalation_text: 'Das Dokument %jobDateiname% wartet seit mehr als %stunden% Stunden auf die Kenntnisnahme folgender Personen:\n\n%offenePersonen%\n\nZum Vorgang: %link%\n\nFreundliche Grüsse\n%portalName%',
  // --- Betrieb & Nutzung: Datenschutztext, Revisionsnachweis, Aufbewahrung, Sicherheitsalarme ---
  betrieb_kontakt_email: '',
  datenschutz_text: 'Das Portal speichert Nutzungsdaten, damit es zuverlässig läuft, weiterentwickelt werden kann und sicher bleibt.\n\nWelche Daten: Seitenaufrufe (wer wann welche Seite aufgerufen hat, mit Gerät, Browser und Betriebssystem), Anmeldungen (mit IP-Adresse und Gerät), die Geräte, mit denen du dich angemeldet hast, aufgetretene Fehler sowie Fehlermeldungen, die du über "Problem melden" abschickst. Nicht gespeichert werden Formularinhalte und Suchbegriffe.\n\nCookie: Das Portal setzt das Cookie "fp_geraet" mit einer zufälligen Geräte-ID. Es dient der Erkennung neuer Geräte.\n\nZweck: Wartung, Weiterentwicklung und Sicherheit (zum Beispiel Warnung bei Anmeldung von einem neuen Gerät).\n\nAufbewahrung: Seitenaufrufe 90 Tage; Anmeldungen, Fehler und Fehlermeldungen 1 Jahr; Geräte 1 Jahr nach der letzten Nutzung. Danach werden die Daten automatisch gelöscht.\n\nZugriff: Nur Personen mit dem Recht "Betrieb & Nutzung" können diese Daten einsehen.\n\nKontakt bei Fragen: %kontakt%.',
  audit_revision_empfaenger: '',
  modul_audit_nachweis_aktiv: '1',
  audit_pruefnummer_rhythmus: 'monatlich',
  audit_pruefnummer_tag: '1',
  cron_audit_export_stunde: '3',
  cron_audit_export_minute: '15',
  cron_audit_pruefnummer_stunde: '7',
  cron_audit_pruefnummer_minute: '0',
  cron_nutzungsdaten_bereinigung_stunde: '3',
  cron_nutzungsdaten_bereinigung_minute: '45',
  audit_zeitstempel_alarm_tage: '3',
  mail_vorlage_admin_umzuweisung_betreff: 'Freigabeportal: Vorgang durch Administration übergeben',
  mail_vorlage_admin_umzuweisung_text: 'Hallo %empfaengerName%,\n\n%grund%\n\nVorgang: %jobDateiname%\nBemerkung von %adminName%: %bemerkung%\n\n%link%\n\nFreundliche Grüsse\n%portalName%',
  kk_beleg_verworfen_loeschen_tage: '90',
  verwaiste_dateien_mindestalter_stunden: '24',
  sicherheitsalarm_empfaenger: 'gruppe:admin',
  sicherheitsalarm_wiederholung_stunden: '24',
  cron_sicherheitsalarme_intervall_minuten: '30',
  cron_mail_zustellung_intervall_minuten: '5',
  mail_zustellung_max_versuche: '8',
  // --- Grenzwerte der Statusseite /admin/betrieb/status (services/statusPruefungen.js) ---
  status_sicherung_warnung_stunden: '26',
  status_sicherung_fehler_stunden: '50',
  status_mail_wartezeit_fehler_minuten: '60',
  status_churchtools_warnung_stunden: '26',
  status_churchtools_fehler_stunden: '50',
  status_zeitstempel_crl_warnung_tage: '7',
  status_archiv_warnung_stunden: '48',
  status_archiv_fehler_tage: '7',
  status_speicher_warnung_prozent: '15',
  status_speicher_fehler_prozent: '5',
  einrichtung_ohne_zeitstempel: '0',
  // Auswertung: ab wie vielen Tagen eine offene Rechnung als "länger offen" zählt (1–365).
  auswertung_offen_schwelle_tage: '14',
  // Auffälligkeiten bei der Kontierung (betrugspruefung.js): Schwellen der Betragsprüfungen.
  pruefung_betrag_min_rechnungen: '5',
  pruefung_betrag_faktor: '3',
  pruefung_betrag_minimum: '500',
  pruefung_neuer_kreditor_betrag: '2000',
  pruefung_gleicher_betrag_tage: '30',
};

/** Legt alle fehlenden Standardwerte an (`ON CONFLICT DO NOTHING`: bestehende Einstellungen bleiben). */
export function seedDefaults(db) {
  const insert = db.prepare('INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING');
  for (const [key, value] of Object.entries(DEFAULTS)) {
    insert.run(key, value);
  }
}

// Werkseinstellung eines Schlüssels (z. B. Rückfall für eine gelöschte Mail-Vorlage).
export function getDefaultConfigValue(key) {
  return Object.prototype.hasOwnProperty.call(DEFAULTS, key) ? DEFAULTS[key] : null;
}

// Das TSA-Passwort gehört nicht in die Datenbank (Klartext, landet in Sicherungen): die Umgebungsvariable
// TSA_PASSWORT hat Vorrang. Der Datenbankwert bleibt als Rückfall, solange sie nicht gesetzt ist (nichts wird gelöscht).
const TSA_PASSWORT_KEY = 'zeitstempel_tsa_passwort';

// @returns {boolean} true, wenn TSA_PASSWORT gesetzt (und nicht leer) ist und damit den Datenbankwert übersteuert
export function tsaPasswortAusUmgebung() {
  return Boolean(process.env.TSA_PASSWORT);
}

/** @returns {string|null} gespeicherter Wert oder null, wenn der Schlüssel nicht existiert (TSA-Passwort: siehe oben) */
export function getConfigValue(db, key) {
  if (key === TSA_PASSWORT_KEY && tsaPasswortAusUmgebung()) return process.env.TSA_PASSWORT;
  const row = db.prepare('SELECT value FROM admin_config WHERE key = ?').get(key);
  return row ? row.value : null;
}

// Mehrere Werte in einer Abfrage (z.B. pro Anfrage in der Middleware). Fehlende Schlüssel -> null,
// wie bei getConfigValue.
export function getConfigValues(db, keys) {
  const werte = Object.fromEntries(keys.map((key) => [key, null]));
  if (keys.length === 0) return werte;
  const rows = db.prepare(`SELECT key, value FROM admin_config WHERE key IN (${keys.map(() => '?').join(', ')})`).all(...keys);
  for (const row of rows) werte[row.key] = row.value;
  if (keys.includes(TSA_PASSWORT_KEY) && tsaPasswortAusUmgebung()) werte[TSA_PASSWORT_KEY] = process.env.TSA_PASSWORT;
  return werte;
}

// Schreibt (oder überschreibt) einen Wert; Aufrufer prüfen vorher selbst die Gültigkeit.
export function setConfigValue(db, key, value) {
  db.prepare(
    'INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value);
}

// Entfernt einen Schlüssel (z. B. eine zurückgesetzte Mail-Vorlage – dann greift wieder der Standard).
export function deleteConfigValue(db, key) {
  db.prepare('DELETE FROM admin_config WHERE key = ?').run(key);
}
