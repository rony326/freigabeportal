// In-Memory-Ersatz für services/snipeitClient.js. `ausfall`: jeder Aufruf wirft SnipeitFehler('ausfall').
// `ausfallNachAnlage`: legeLizenzAn legt die Lizenz an, wirft dann aber 'ausfall' (unklarer Ausgang, z. B. Timeout).
// `aufrufe` zählt alle Aufrufe; `updates` die Aktualisierungen. Lizenzen tragen eine Liste `zugewiesen`, die das Portal nie anfassen darf.
import { SnipeitFehler } from '../../src/services/snipeitClient.js';

export function fakeSnipeit({ hersteller = [] } = {}) {
  let naechsteId = 100;
  const fake = {
    lizenzen: new Map(),
    hersteller,
    ausfall: false,
    ausfallNachAnlage: false,
    aufrufe: 0,
    updates: 0,
    pruefe() {
      fake.aufrufe += 1;
      if (fake.ausfall) throw new SnipeitFehler('ausfall', 'Snipe-IT ist nicht erreichbar (Test).');
    },
    async ping() { fake.pruefe(); },
    async getLizenz(id) {
      fake.pruefe();
      const l = fake.lizenzen.get(Number(id));
      if (!l) throw new SnipeitFehler('nicht_gefunden', 'Lizenz nicht gefunden (Test).');
      return structuredClone(l);
    },
    async sucheLizenzen(suchtext) {
      fake.pruefe();
      return [...fake.lizenzen.values()].filter((l) => `${l.name} ${l.notes ?? ''}`.includes(suchtext)).map((l) => structuredClone(l));
    },
    async legeLizenzAn(nutzlast) {
      fake.pruefe();
      const id = naechsteId++;
      fake.lizenzen.set(id, { id, zugewiesen: [], ...structuredClone(nutzlast) });
      if (fake.ausfallNachAnlage) throw new SnipeitFehler('ausfall', 'Zeitüberschreitung (Test).');
      return { id };
    },
    async aktualisiereLizenz(id, nutzlast) {
      fake.pruefe();
      const l = fake.lizenzen.get(Number(id));
      if (!l) throw new SnipeitFehler('nicht_gefunden', 'Lizenz nicht gefunden (Test).');
      fake.updates += 1;
      fake.lizenzen.set(Number(id), { ...l, ...structuredClone(nutzlast), zugewiesen: l.zugewiesen });
      return { id: Number(id) };
    },
    async sucheHersteller(name) {
      fake.pruefe();
      return fake.hersteller.filter((h) => h.name.toLowerCase().includes(String(name).toLowerCase()));
    },
  };
  return fake;
}
