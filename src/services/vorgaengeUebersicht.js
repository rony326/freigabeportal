// Aufbereitung der laufenden Vorgänge für Admin → Laufende Vorgänge (docs/admin-bereich.md): Art, Status, Zuständigkeit, Prognose
// für Freigabe 2, Kennzeichen (Rückläufer, Eskalation, Konflikt …) sowie "hängt" und "überfällig".

import { getKontoById } from '../db/kontenRepo.js';
import { getKreditorById } from '../db/kreditorenRepo.js';
import { listStalledJobs, istVierAugenUmleitung, VIER_AUGEN_UMLEITUNG_PRAEFIX } from '../db/jobsRepo.js';
import { getPersonById, listActivePersonsInGroup } from '../db/personenRepo.js';
import { getConfigValue } from '../db/adminConfigRepo.js';
import { listFreigabenByJob, listKonfliktmelder } from '../db/freigabenRepo.js';
import { getAktivenVertreter } from './vertretung.js';
import { LAUFENDE_STATUS, ermittleZustaendigkeit } from './vorgangZustaendigkeit.js';
import { belegName } from './belegName.js';
import { vorabAngaben } from './vorabAngaben.js';
import { aktuelleKenntnisnahmen } from './rapporte.js';

// Anzeigename je laufendem Status.
export const STATUS_LABEL = {
  unzugewiesen: 'Pool',
  zugewiesen: 'Kontierung / Freigabe 1',
  freigabe2: 'Freigabe 2',
  abgelehnt: 'Abgelehnt',
  kenntnisnahme: 'Wartet auf Kenntnisnahme',
};

const ART_LABEL = { rechnung: 'Rechnung', gutschrift: 'Gutschrift', spesen: 'Spesen', rapport: 'Rapport' };
const STUNDE_MS = 60 * 60 * 1000;

// 'rapport' | 'spesen' | 'gutschrift' | 'rechnung'
function artVon(job) {
  if (job.typ === 'rapport') return 'rapport';
  if (job.quelle === 'spesen') return 'spesen';
  return job.typ === 'gutschrift' ? 'gutschrift' : 'rechnung';
}

// Ein Namens-Cache pro Request: die Liste löst dieselben Personen oft dutzendfach auf.
function namensAufloeser(db) {
  const cache = new Map();
  return (personId) => {
    if (!personId) return null;
    if (!cache.has(personId)) cache.set(personId, getPersonById(db, personId));
    return cache.get(personId);
  };
}

// "Vorname Nachname" oder 'Unbekannt'.
function anzeigeName(person) {
  return person ? `${person.vorname} ${person.nachname}` : 'Unbekannt';
}

// Freigeber 2 des ersten vorhandenen Kontos: konto_id, sonst Default-Konto des Kreditors, sonst
// Hinweis-Konto. Nur das eigene Konto ist sicher, alles andere ist eine Prognose.
function prognoseFreigabe2(db, job, person) {
  if (job.status === 'freigabe2') return null;
  const kandidaten = [
    { kontoId: job.konto_id, prognose: false },
    { kontoId: job.kreditor_id ? getKreditorById(db, job.kreditor_id)?.konto_id : null, prognose: true },
    { kontoId: job.hinweis_konto_id, prognose: true },
  ];
  for (const { kontoId, prognose } of kandidaten) {
    const konto = kontoId ? getKontoById(db, kontoId) : null;
    if (!konto) continue;
    const spesenSelbst = job.quelle === 'spesen' && konto.freigeber2_id === job.eingereicht_von;
    const personId = (job.freigabe2_eskaliert_von || spesenSelbst) ? konto.stellvertreter2_id : konto.freigeber2_id;
    return { personId, name: anzeigeName(person(personId)), prognose, offen: false };
  }
  return { personId: null, name: null, prognose: true, offen: true };
}

// Seit wann liegt der Vorgang in seiner aktuellen Stufe (für die Spalte "seit").
function seitWann(db, job) {
  if (job.status === 'freigabe2' && job.freigabe2_seit) return job.freigabe2_seit;
  if (job.status === 'unzugewiesen') return job.pool_rueckgesendet_am || job.eingang_am;
  const letzter = listFreigabenByJob(db, job.id).at(-1);
  return letzter ? letzter.zeitpunkt : job.eingang_am;
}

// Rapport: n von m der aktuellen Empfänger haben bestätigt (entfernte/ersetzte zählen nicht mit).
function rapportStand(db, job) {
  const zeilen = aktuelleKenntnisnahmen(db, job).filter((k) => !k.entfernt_am);
  return { bestaetigt: zeilen.filter((k) => k.bestaetigt_am).length, gesamt: zeilen.length, offen: zeilen.filter((k) => !k.bestaetigt_am) };
}

// Überfällig = länger als die Erinnerungsfrist der Stufe (Pool, Freigabe 2) bzw. die Eskalationsfrist (Rapport) wartend.
function istUeberfaellig(db, job, jetzt) {
  if (job.status === 'kenntnisnahme') {
    const stunden = Number(getConfigValue(db, 'rapport_eskalation_stunden'));
    const aeltester = rapportStand(db, job).offen.map((k) => Date.parse(k.zugeteilt_am)).sort((a, b) => a - b)[0];
    return Boolean(stunden) && aeltester !== undefined && aeltester < jetzt - stunden * STUNDE_MS;
  }
  if (job.status === 'unzugewiesen') {
    const stunden = Number(getConfigValue(db, 'reminder_stunden'));
    return Boolean(stunden) && Date.parse(job.eingang_am) < jetzt - stunden * STUNDE_MS;
  }
  if (job.status === 'freigabe2' && job.freigabe2_seit && !job.freigabe2_eskaliert_an_admin) {
    const stunden = Number(getConfigValue(db, 'freigabe2_reminder_stunden'));
    return Boolean(stunden) && Date.parse(job.freigabe2_seit) < jetzt - stunden * STUNDE_MS;
  }
  return false;
}

// Kennzeichen für die Anzeige (Rückläufer, Admin-Eskalation, Interessenskonflikt, Vier-Augen-Umleitung, umgeleitet).
function kennzeichenVon(job) {
  const liste = [];
  if (job.status === 'unzugewiesen' && job.pool_rueckgesendet_bemerkung) liste.push('Rückläufer');
  if ((job.status === 'freigabe2' && job.freigabe2_eskaliert_an_admin) || (job.status !== 'freigabe2' && job.freigabe1_eskaliert_an_admin)) liste.push('Admin-Eskalation');
  // Freigabe 2: Das Kennzeichen folgt der Begründung -- eine Vier-Augen-Umleitung ist kein Konflikt. Setzt sie auf
  // eine frühere Eskalation auf, werden beide genannt.
  const vierAugen = job.status === 'freigabe2' && istVierAugenUmleitung(job);
  const nurVierAugen = vierAugen && job.freigabe2_eskalationsgrund.startsWith(VIER_AUGEN_UMLEITUNG_PRAEFIX);
  if ((job.status === 'freigabe2' && job.freigabe2_eskaliert_von && !nurVierAugen) || (job.status === 'zugewiesen' && job.freigabe1_eskaliert_von)) liste.push('Interessenskonflikt');
  if (vierAugen) liste.push('Vier-Augen-Umleitung');
  if (job.status === 'freigabe2' && job.freigabe2_umgeleitet_an) liste.push('umgeleitet');
  return liste;
}

// Warum darf diese Person den Vorgang auf seiner aktuellen Stufe nicht bearbeiten? Spiegelt die Sperren in
// kontierungZugriff.js, spesenFreigabe1.js und freigabe2.js. @returns {string|null} Satzteil nach dem Namen oder null
function sperrGrund(db, job, personId) {
  if (job.status === 'freigabe2') {
    const freigabe1 = listFreigabenByJob(db, job.id).findLast((f) => f.rolle === 'freigeber1');
    if (freigabe1 && freigabe1.person_id === personId) return 'hat bereits Freigabe 1 erteilt (Vier-Augen-Prinzip)';
  }
  if (listKonfliktmelder(db, job.id).has(personId)) return 'hat für diesen Beleg einen Interessenskonflikt erklärt';
  if (job.quelle === 'spesen' && job.eingereicht_von === personId) return 'hat die Spesen selbst eingereicht';
  return null;
}

// Prüfbericht 2026-12-05, M1: Sackgassen, die der Hänger-Bericht (listStalledJobs: Person deaktiviert/nicht auflösbar)
// nicht kennt -- die zuständige Person ist zwar aktiv, darf den Vorgang aber nicht bearbeiten (z. B. nach einem
// Rollenwechsel am Konto), ist abwesend mit einer gesperrten Ferienvertretung, in der Admin-Gruppe darf niemand, oder ein
// Rapport wartet auf eine deaktivierte Person. Ohne `config` entfällt die Prüfung der Admin-Gruppe.
// @returns {string|null} Grund als ganzer Satz oder null
function blockiertGrund(db, job, zust, namen, config) {
  if (job.status === 'kenntnisnahme') {
    const inaktiv = rapportStand(db, job).offen.map((k) => namen(k.person_id)).find((p) => p && !p.aktiv);
    return inaktiv ? `${anzeigeName(inaktiv)} ist nicht mehr aktiv und kann den Rapport nicht zur Kenntnis nehmen.` : null;
  }
  if (job.status !== 'freigabe2' && job.status !== 'zugewiesen') return null;
  const taetigkeit = job.status === 'freigabe2' ? 'Freigabe 2 nicht erteilen' : 'den Beleg nicht bearbeiten';
  if (zust.art === 'person' && zust.personId) {
    const name = anzeigeName(namen(zust.personId));
    const grund = sperrGrund(db, job, zust.personId);
    if (grund) return `${name} ${grund} und kann ${taetigkeit}.`;
    const vertreterId = getAktivenVertreter(db, zust.personId);
    const vertreterGrund = vertreterId ? sperrGrund(db, job, vertreterId) : null;
    if (vertreterGrund) return `${name} ist abwesend, die Ferienvertretung ${anzeigeName(namen(vertreterId))} ${vertreterGrund} und kann ${taetigkeit}.`;
  }
  if (zust.art === 'admin' && config?.churchtools?.groupIdAdmin) {
    const superadmins = listActivePersonsInGroup(db, config.churchtools.groupIdAdmin);
    if (!superadmins.some((p) => !sperrGrund(db, job, p.churchtools_person_id))) {
      return 'Kein Superadmin darf diesen Vorgang bearbeiten: Alle sind durch das Vier-Augen-Prinzip oder einen erklärten Interessenskonflikt ausgeschlossen.';
    }
  }
  return null;
}

// Gleiche Definition wie der Admin-Hänger-Bericht, damit beide nie auseinanderlaufen.
function haengendeJobIds(db) {
  return new Set(listStalledJobs(db).map((s) => s.job.id));
}

// Beschreibt einen laufenden Vorgang für Liste und Detail (siehe zurückgegebene Felder). Der Kontext (`namen`, `haengendeIds`) erlaubt, ihn für viele Vorgänge wiederzuverwenden.
// `haengt`/`haengtGrund`: niemand kann den Vorgang bearbeiten (Hänger-Bericht oder blockiertGrund oben).
export function beschreibeVorgang(db, job, { jetzt = Date.now(), namen = namensAufloeser(db), haengendeIds = haengendeJobIds(db), config = null } = {}) {
  const zust = ermittleZustaendigkeit(db, job);
  const haengtGrund = haengendeIds.has(job.id)
    ? 'Die zuständige Person ist nicht mehr aktiv oder in ChurchTools nicht mehr auffindbar.'
    : blockiertGrund(db, job, zust, namen, config);
  const zustaendigPerson = namen(zust.personId);
  const vertreterId = zust.personId ? getAktivenVertreter(db, zust.personId) : null;
  const konto = job.konto_id ? getKontoById(db, job.konto_id) : null;
  const art = artVon(job);
  const rapport = job.status === 'kenntnisnahme' ? rapportStand(db, job) : null;
  const zustaendigName = rapport
    ? (rapport.offen.map((k) => anzeigeName(namen(k.person_id))).join(', ') || '—')
    : zust.art === 'pool' ? (job.pool_rueckgesendet_bemerkung ? 'Pool – Rückläufer' : 'Pool')
      : zust.art === 'admin' ? 'Admin-Gruppe'
        : anzeigeName(zustaendigPerson);
  // Lieferant/Betrag auch vor der Kontierung (QR-Code, Upload von n8n); ungeprüfte Werte markiert die Ansicht rot.
  const vorab = vorabAngaben(db, job);
  return {
    id: job.id,
    dateiname: belegName(job),
    eingangAm: job.eingang_am,
    seit: seitWann(db, job),
    art,
    artLabel: ART_LABEL[art],
    status: job.status,
    statusLabel: STATUS_LABEL[job.status] || job.status,
    betrag: job.betrag,
    betragAngabe: vorab.betrag,
    gegenueber: art === 'spesen' ? anzeigeName(namen(job.eingereicht_von)) : job.lieferant || job.absender || '—',
    gegenueberAngabe: art !== 'spesen' && vorab.lieferant.wert ? vorab.lieferant : { wert: art === 'spesen' ? anzeigeName(namen(job.eingereicht_von)) : job.absender || '—', ungeprueft: false },
    kontoLabel: konto ? `${konto.kontonummer} ${konto.bezeichnung}` : '—',
    zustaendig: { art: zust.art, personId: zust.personId, name: zustaendigName, vertretungName: vertreterId ? anzeigeName(namen(vertreterId)) : null },
    fortschritt: rapport ? `${rapport.bestaetigt} von ${rapport.gesamt}` : null,
    prognoseF2: rapport ? null : prognoseFreigabe2(db, job, namen),
    kennzeichen: kennzeichenVon(job),
    haengt: Boolean(haengtGrund),
    haengtGrund,
    ueberfaellig: istUeberfaellig(db, job, jetzt),
  };
}

// Alle laufenden Vorgänge, optional gefiltert nach `status`, `art`, `personId` (zuständig) und `nurProbleme` (hängt oder überfällig).
export function listLaufendeVorgaenge(db, filter = {}, config = null) {
  const platzhalter = LAUFENDE_STATUS.map(() => '?').join(', ');
  const jobs = db.prepare(`SELECT * FROM jobs WHERE status IN (${platzhalter}) ORDER BY eingang_am, id`).all(...LAUFENDE_STATUS);
  const kontext = { jetzt: Date.now(), namen: namensAufloeser(db), haengendeIds: haengendeJobIds(db), config };
  return jobs
    .map((job) => beschreibeVorgang(db, job, kontext))
    .filter((v) => !filter.status || v.status === filter.status)
    .filter((v) => !filter.art || v.art === filter.art)
    .filter((v) => !filter.personId || v.zustaendig.personId === filter.personId)
    .filter((v) => !filter.nurProbleme || v.haengt || v.ueberfaellig);
}
