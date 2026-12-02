// Optionale Übertragung von Software-Abos nach Snipe-IT (docs/vertraege.md). Das Portal schreibt nur Stammdaten der
// Lizenz (Name, Plätze, Konto-E-Mail, Hersteller, Kategorie, Ablauf, Notiz mit Rücklink); nie Kosten, Kündigungsfrist,
// Nutzungsende oder Zuweisungen. Eine bestehende Lizenz zu verknüpfen überträgt nichts.
// Neuanlage ohne Doppelungen: jede Lizenz trägt in `notes` den Marker «Portal-Vertrag #<id>»; vor jeder Anlage wird danach
// gesucht. Bleibt die Antwort auf die Anlage aus (Timeout), steht der Status auf 'anlage_unklar' und die Wiederholung
// verknüpft die schon angelegte Lizenz.

import { getConfigValues } from '../db/adminConfigRepo.js';
import { getVertrag } from '../db/vertraegeRepo.js';
import {
  getSnipeitStatus, vertragFuerLizenz, setzeSnipeitStatus, verknuepfe, markiereErfolg, markiereVeraltetZeile,
} from '../db/vertragSnipeitRepo.js';
import { createSnipeitClient, SnipeitFehler } from './snipeitClient.js';

export const PORTAL_MARKER = (id) => `Portal-Vertrag #${id}`;

// Marker genau dieses Vertrags (nicht #12, wenn #1 gesucht ist).
function hatMarker(notes, id) {
  return new RegExp(`${PORTAL_MARKER(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`).test(String(notes ?? ''));
}

function portalLink(ctx, id) {
  return `${String(ctx?.portalBaseUrl ?? '').replace(/\/+$/, '')}/vertraege/${id}`;
}

export function baueNutzlast(vertrag, { herstellerId, kategorieId, portalLink: link }) {
  const n = { name: vertrag.produkt || vertrag.anbieter };
  if (vertrag.lizenzplaetze !== null && vertrag.lizenzplaetze !== undefined && vertrag.lizenzplaetze !== '') n.seats = Number(vertrag.lizenzplaetze);
  if (vertrag.konto_email) n.license_email = vertrag.konto_email;
  if (herstellerId) n.manufacturer_id = Number(herstellerId);
  if (kategorieId) n.category_id = Number(kategorieId);
  if (vertrag.lizenz_ablauf) n.expiration_date = vertrag.lizenz_ablauf;
  n.notes = `${PORTAL_MARKER(vertrag.id)} · ${link}${herstellerId ? '' : `\nAnbieter: ${vertrag.anbieter}`}`;
  return n;
}

export function snipeitClientAusConfig(db, optionen = {}) {
  const c = getConfigValues(db, ['snipeit_aktiv', 'snipeit_url', 'snipeit_token']);
  if (c.snipeit_aktiv !== '1' || !c.snipeit_token || !/^https:\/\//i.test(c.snipeit_url ?? '')) return null;
  try {
    return createSnipeitClient({ url: c.snipeit_url, token: c.snipeit_token }, optionen);
  } catch {
    return null;
  }
}

async function herstellerId(client, anbieter) {
  const name = String(anbieter ?? '').trim().toLowerCase();
  if (!name) return null;
  const treffer = (await client.sucheHersteller(anbieter)).find((h) => String(h.name ?? '').trim().toLowerCase() === name);
  return treffer ? treffer.id : null;
}

async function nutzlastFuer(db, client, vertrag, ctx) {
  const kategorieId = getConfigValues(db, ['snipeit_kategorie_id']).snipeit_kategorie_id || null;
  return baueNutzlast(vertrag, { herstellerId: await herstellerId(client, vertrag.anbieter), kategorieId, portalLink: portalLink(ctx, vertrag.id) });
}

function fehlertext(err) {
  return err instanceof SnipeitFehler ? err.message : 'Unerwarteter Fehler bei der Übertragung.';
}

// Verknüpft eine vorhandene Lizenz, ohne sie zu ändern.
export async function verknuepfeBestehende(db, client, vertragId, lizenzId, personId) {
  const id = Number(lizenzId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Ungültige Lizenz-Nummer');
  const belegt = vertragFuerLizenz(db, id);
  if (belegt !== null && belegt !== Number(vertragId)) throw new Error('Lizenz ist bereits mit einem anderen Vertrag verknüpft');
  await client.getLizenz(id); // wirft SnipeitFehler('nicht_gefunden'), wenn es sie nicht gibt
  verknuepfe(db, vertragId, id, personId);
}

const laufendeAnlagen = new Set();

// Legt eine Lizenz an (oder verknüpft die schon angelegte). Wirft nicht bei Snipe-IT-Fehlern, sondern speichert den Status.
export async function legeNeuAn(db, client, vertragId, personId, ctx) {
  const vertrag = getVertrag(db, vertragId);
  if (!vertrag) throw new Error('Vertrag nicht gefunden');
  const vorher = getSnipeitStatus(db, vertragId);
  if (vorher?.lizenz_id) return; // schon verknüpft
  if (laufendeAnlagen.has(Number(vertragId))) return; // Doppelklick: eine Anlage läuft bereits
  laufendeAnlagen.add(Number(vertragId));
  let gesendet = false;
  try {
    setzeSnipeitStatus(db, vertragId, 'anlage_laeuft', { letzter_fehler: null });
    const vorhandene = (await client.sucheLizenzen(PORTAL_MARKER(vertragId))).find((l) => hatMarker(l.notes, vertragId));
    if (vorhandene) {
      verknuepfe(db, vertragId, vorhandene.id, personId);
      return;
    }
    const nutzlast = await nutzlastFuer(db, client, vertrag, ctx);
    gesendet = true;
    const { id } = await client.legeLizenzAn(nutzlast);
    verknuepfe(db, vertragId, id, personId);
    markiereErfolg(db, vertragId);
  } catch (err) {
    const unklar = gesendet && err instanceof SnipeitFehler && err.code === 'ausfall';
    setzeSnipeitStatus(db, vertragId, unklar ? 'anlage_unklar' : 'fehler', { letzter_fehler: fehlertext(err) });
    if (!(err instanceof SnipeitFehler)) throw err;
  } finally {
    laufendeAnlagen.delete(Number(vertragId));
  }
}

// Überträgt die Stammdaten auf die verknüpfte Lizenz. Wirft nicht bei Snipe-IT-Fehlern, sondern speichert 'fehler'.
export async function uebertrage(db, client, vertragId, ctx) {
  const status = getSnipeitStatus(db, vertragId);
  if (!status?.lizenz_id) throw new Error('Vertrag ist mit keiner Snipe-IT-Lizenz verknüpft');
  const vertrag = getVertrag(db, vertragId);
  try {
    await client.aktualisiereLizenz(status.lizenz_id, await nutzlastFuer(db, client, vertrag, ctx));
    markiereErfolg(db, vertragId);
  } catch (err) {
    setzeSnipeitStatus(db, vertragId, 'fehler', { letzter_fehler: fehlertext(err) });
    if (!(err instanceof SnipeitFehler)) throw err;
  }
}

// Nach einer Änderung im Portal: Snipe-IT ist nicht mehr aktuell (nur bei bestehender Verknüpfung).
export function markiereVeraltet(db, vertragId) {
  markiereVeraltetZeile(db, vertragId);
}
