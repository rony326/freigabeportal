import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.js';
import { seedDefaults, setConfigValue } from '../../src/db/adminConfigRepo.js';
import { verweisFuerLink, ersetzeAdressen, mailLinksAktiv, linkOderVerweis, LINK_VARIABLEN } from '../../src/services/mailVerweis.js';
import { renderTemplate } from '../../src/services/mailTemplates.js';
import { renderBenachrichtigung } from '../../src/services/notify.js';

const B = 'https://portal.example.org';

test('Verweis: Belege führen über «Beleg öffnen» mit Nummer, Kommentar-Anker nennt den Abschnitt', () => {
  assert.equal(verweisFuerLink(`${B}/kontierung/12`), 'Menü «Belege» → «Beleg öffnen», Nummer 12');
  assert.equal(verweisFuerLink(`${B}/kontierung/12/kk-abgleich`), 'Menü «Belege» → «Beleg öffnen», Nummer 12');
  assert.equal(verweisFuerLink(`${B}/freigabe2/5#kommentare`), 'Menü «Belege» → «Beleg öffnen», Nummer 5, Abschnitt «Rückfragen und Kommentare»');
  assert.equal(verweisFuerLink(`${B}/vorgang/7#kommentare`), 'Menü «Belege» → «Beleg öffnen», Nummer 7, Abschnitt «Rückfragen und Kommentare»');
  assert.equal(verweisFuerLink(`${B}/zeitstempel-pruefen?jobId=9#kommentare`), 'Menü «Belege» → «Beleg öffnen», Nummer 9, Abschnitt «Rückfragen und Kommentare»');
  assert.equal(verweisFuerLink(`${B}/rapporte/3`), 'Menü «Belege» → «Beleg öffnen», Nummer 3');
  assert.equal(verweisFuerLink(`${B}/admin/vorgaenge/4#kommentare`), 'Admin → «Vorgänge» → «Laufende Vorgänge», Nummer 4, Abschnitt «Rückfragen und Kommentare»');
});

test('Verweis: Seiten ohne Belegnummer nennen den Menüweg', () => {
  assert.equal(verweisFuerLink(`${B}/pool`), 'Menü «Arbeit» → «Aufgaben»');
  assert.equal(verweisFuerLink(B), 'Menü «Arbeit» → «Aufgaben»');
  assert.equal(verweisFuerLink(`${B}/`), 'Menü «Arbeit» → «Aufgaben»');
  assert.equal(verweisFuerLink(`${B}/meine-benachrichtigungen`), 'Menü «Persönlich» → «Benachrichtigungen»');
  assert.equal(verweisFuerLink(`${B}/kreditkarte/belege/3/bearbeiten`), 'Menü «Belege» → «Kreditkartenbelege»');
  assert.equal(verweisFuerLink(`${B}/admin/kreditoren/5/bearbeiten`), 'Admin → «Stammdaten» → «Kreditoren»');
  assert.equal(verweisFuerLink(`${B}/admin/backup`), 'Admin → «Betrieb» → «Datenbank-Backup»');
  assert.equal(verweisFuerLink(`${B}/admin/gibt-es-nicht`), 'Admin-Bereich des Portals');
  assert.equal(verweisFuerLink(`${B}/audit-pruefen?paket=3&pruefnummer=abc`), 'Prüfseite «/audit-pruefen» des Portals');
  assert.equal(verweisFuerLink(`${B}/irgendwas`), 'im Portal anmelden');
});

test('Verweis: kein Link bleibt Text, Ergebnis enthält nie eine Adresse', () => {
  assert.equal(verweisFuerLink('kein Direktlink (der Vorgang ist nicht mehr in Bearbeitung)'), 'kein Direktlink (der Vorgang ist nicht mehr in Bearbeitung)');
  for (const u of [`${B}/kontierung/1`, `${B}/pool`, `${B}/admin/x`, `${B}/audit-pruefen`, `${B}/kreditkarte`, `${B}/zeitstempel-pruefen?jobId=1`]) {
    assert.doesNotMatch(verweisFuerLink(u), /https?:|portal\.example|:\/\//, u);
  }
  assert.equal(ersetzeAdressen(`Bitte prüfen: ${B}/kontierung/8 danke`), 'Bitte prüfen: Menü «Belege» → «Beleg öffnen», Nummer 8 danke');
});

test('renderTemplate: Link-Variablen werden standardmässig zu Verweisen, mit links:true bleiben es Adressen, andere Variablen unberührt', () => {
  const v = { link: `${B}/kontierung/12#kommentare`, kommentarText: `Siehe ${B}/x`, einstellungenLink: `${B}/meine-benachrichtigungen`, pruefseite: `${B}/audit-pruefen`, portal_url: B };
  const vorlage = '%link% | %kommentarText% | %einstellungenLink% | %pruefseite% | %portal_url%';
  const aus = renderTemplate(vorlage, v);
  assert.equal(aus, `Menü «Belege» → «Beleg öffnen», Nummer 12, Abschnitt «Rückfragen und Kommentare» | Siehe ${B}/x | Menü «Persönlich» → «Benachrichtigungen» | Prüfseite «/audit-pruefen» des Portals | Menü «Arbeit» → «Aufgaben»`);
  const ein = renderTemplate(vorlage, v, { links: true });
  assert.equal(ein, `${B}/kontierung/12#kommentare | Siehe ${B}/x | ${B}/meine-benachrichtigungen | ${B}/audit-pruefen | ${B}`);
  assert.deepEqual(LINK_VARIABLEN.sort(), ['einstellungenLink', 'link', 'portal_url', 'pruefseite']);
});

test('Option «Links in Mails»: Standard aus, steuert renderBenachrichtigung und linkOderVerweis', () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  assert.equal(mailLinksAktiv(db), false, 'Standard: aus');
  const variablen = { empfaengerName: 'Anna', verfasserName: 'Bruno', jobId: 12, jobDateiname: 'r.pdf', kommentarText: 'Hallo', link: `${B}/vorgang/12#kommentare` };
  const aus = renderBenachrichtigung(db, 'kommentar', variablen);
  assert.match(aus.text, /Zum Vorgang: Menü «Belege» → «Beleg öffnen», Nummer 12/);
  assert.doesNotMatch(aus.text, /https?:\/\//);
  assert.equal(linkOderVerweis(db, `${B}/pool`), 'Menü «Arbeit» → «Aufgaben»');
  setConfigValue(db, 'mail_links_aktiv', '1');
  assert.equal(mailLinksAktiv(db), true);
  const ein = renderBenachrichtigung(db, 'kommentar', variablen);
  assert.match(ein.text, new RegExp(`Zum Vorgang: ${B}/vorgang/12#kommentare`));
  assert.equal(linkOderVerweis(db, `${B}/pool`), `${B}/pool`);
  db.close();
});

test('Standardvorlagen: keine Vorlage enthält eine feste Adresse, jede Link-Variable ist eine bekannte', () => {
  const db = openDatabase(':memory:');
  seedDefaults(db);
  for (const { key, value } of db.prepare("SELECT key, value FROM admin_config WHERE key LIKE 'mail_vorlage_%'").all()) {
    assert.doesNotMatch(value, /https?:\/\//, key);
  }
  db.close();
});
