// In-Memory-Ersatz für services/nextcloudClient.js (gleiche Schnittstelle) für Dokument-Tests.
// `ausfall = true`: jede Methode wirft NextcloudFehler('ausfall'). `ausfallNach = n`: die (n+1)-te putFile-Anfrage
// scheitert (vorher klappen n). `aufrufe` zählt alle Methodenaufrufe (Berechtigungsprüfung vor Nextcloud-Zugriff).
import { createHash } from 'node:crypto';
import { NextcloudFehler, sichererRelPfad } from '../../src/services/nextcloudClient.js';

export function fakeNextcloud() {
  let zaehlerEtag = 0;
  let puts = 0;
  const neuerEtag = () => `etag-${++zaehlerEtag}`;
  const fake = {
    dateien: new Map(),
    ordner: new Set(),
    ausfall: false,
    ausfallNach: null,
    aufrufe: 0,
    pruefe() {
      fake.aufrufe += 1;
      if (fake.ausfall) throw new NextcloudFehler('ausfall', 'Nextcloud ist nicht erreichbar (Test).');
    },
    async ensureFolder(relPfad) {
      fake.pruefe();
      sichererRelPfad(relPfad);
      fake.ordner.add(relPfad);
    },
    async putFile(relPfad, buffer) {
      fake.pruefe();
      sichererRelPfad(relPfad);
      puts += 1;
      if (fake.ausfallNach !== null && puts > fake.ausfallNach) throw new NextcloudFehler('ausfall', 'Nextcloud ist nicht erreichbar (Test).');
      if (fake.dateien.has(relPfad)) throw new NextcloudFehler('konflikt', 'Datei existiert bereits (Test).');
      const etag = neuerEtag();
      const fileId = String(1000 + zaehlerEtag);
      fake.dateien.set(relPfad, { buffer: Buffer.from(buffer), etag, fileId });
      return { etag, fileId };
    },
    async getFile(relPfad) {
      fake.pruefe();
      sichererRelPfad(relPfad);
      const d = fake.dateien.get(relPfad);
      if (!d) throw new NextcloudFehler('nicht_gefunden', 'Datei nicht gefunden (Test).');
      return { buffer: Buffer.from(d.buffer), etag: d.etag };
    },
    async statFile(relPfad) {
      fake.pruefe();
      sichererRelPfad(relPfad);
      const d = fake.dateien.get(relPfad);
      return d ? { etag: d.etag, fileId: d.fileId, groesse: d.buffer.length } : null;
    },
    async deleteFile(relPfad) {
      fake.pruefe();
      sichererRelPfad(relPfad);
      fake.dateien.delete(relPfad);
    },
    async ping() {
      fake.pruefe();
    },
    // Test-Hilfen: Inhalt ausserhalb des Portals ändern (neuer ETag) bzw. Datei anlegen.
    aendereExtern(relPfad, buffer) {
      const d = fake.dateien.get(relPfad);
      fake.dateien.set(relPfad, { buffer: Buffer.from(buffer), etag: neuerEtag(), fileId: d?.fileId ?? String(1000 + zaehlerEtag) });
    },
    sha(relPfad) {
      return createHash('sha256').update(fake.dateien.get(relPfad).buffer).digest('hex');
    },
  };
  return fake;
}
