// Datenspeicher-Zustand: exklusive Prozesssperre und der "aktive Datenstand" nach einer Offline-Wiederherstellung (docs/offline-restore.md).
// Die Sperre ist ein Verzeichnis neben der Datenbank (`<DB_PATH>.process-lock`); der Zeiger `<DB_PATH>.active.json` verweist nach einem
// Restore auf den aktiven Satz aus Datenbank, Belegen und Erscheinungsbild.

import { mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync, rmdirSync, realpathSync, openSync, closeSync, fsyncSync, renameSync, statSync, utimesSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

// Berechnet Sperr-, Zeiger- und Generationenpfade (realpath-aufgelöst; DB_PATH darf kein Symlink sein).
export function storagePaths(config) {
  if (!config.dbPath || config.dbPath === ':memory:') throw new Error('Wartungsbetrieb verlangt einen persistenten DB_PATH.');
  const configured = resolve(config.dbPath);
  mkdirSync(dirname(configured), { recursive: true });
  const baseDbPath = join(realpathSync(dirname(configured)), basename(configured));
  if (existsSync(baseDbPath) && realpathSync(baseDbPath) !== baseDbPath) throw new Error('DB_PATH darf kein symbolischer Link sein.');
  return { baseDbPath, lockPath: `${baseDbPath}.process-lock`, pointerPath: `${baseDbPath}.active.json`, generationsPath: `${baseDbPath}.generations` };
}

// Heartbeat: der Halter der Sperre berührt owner.json alle 10 s. Älter als 45 s gilt die Sperre als verwaist (Prozess hart beendet).
const HEARTBEAT_MS = 10000;
const VERWAIST_NACH_MS = 45000;

// Sperren, die dieser Prozess gerade hält (Pfad → Token); damit erkennt er die Sperre eines früheren Lebens mit gleicher PID.
const eigeneSperren = new Map();

function prozessLebt(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}

// Liest den Besitzer einer bestehenden Sperre und urteilt, ob sie verwaist ist. @returns {{verwaist: boolean, token?: string}}
function pruefeSperre(lockPath, jetzt = Date.now()) {
  const ownerPath = join(lockPath, 'owner.json');
  let owner, alter;
  try {
    owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
    alter = jetzt - statSync(ownerPath).mtimeMs;
  } catch {
    // Kein lesbarer Besitzer: nur verwaist, wenn das Verzeichnis selbst alt ist (sonst legt gerade jemand die Sperre an).
    try { return { verwaist: jetzt - statSync(lockPath).mtimeMs > VERWAIST_NACH_MS }; } catch { return { verwaist: false }; }
  }
  // Wartungssperren (Restore/Rollback) laufen nie automatisch ab: nach einem Abbruch muss ein Mensch den Datenstand prüfen.
  if (owner.purpose !== 'server') return { verwaist: false, token: owner.token };
  const gleicherHost = owner.host === hostname();
  // Gleicher Host und gleiche PID wie wir selbst: ein früheres Leben dieses Prozesses (Container-Neustart, PID-Wiederverwendung).
  if (gleicherHost && owner.pid === process.pid && eigeneSperren.get(lockPath) !== owner.token) return { verwaist: true, token: owner.token };
  // Gleicher Host und Prozess existiert nicht mehr.
  if (gleicherHost && !prozessLebt(owner.pid)) return { verwaist: true, token: owner.token };
  // Sonst (anderer Host/Container oder PID lebt): nur der abgelaufene Heartbeat entscheidet.
  return { verwaist: alter > VERWAIST_NACH_MS, token: owner.token };
}

// Entfernt eine verwaiste Sperre atomar (umbenennen, Besitzer erneut prüfen, löschen). @returns {boolean} true, wenn entfernt
function entferneVerwaisteSperre(lockPath, erwartetesToken) {
  const beiseite = `${lockPath}.verwaist-${randomUUID()}`;
  try { renameSync(lockPath, beiseite); } catch { return false; }
  try {
    const owner = JSON.parse(readFileSync(join(beiseite, 'owner.json'), 'utf8'));
    if (erwartetesToken && owner.token !== erwartetesToken) { renameSync(beiseite, lockPath); return false; }
  } catch { /* Besitzer fehlt oder ist unlesbar: war ohnehin verwaist */ }
  rmSync(beiseite, { recursive: true, force: true });
  console.warn(`Verwaiste Datenspeicher-Sperre entfernt: ${lockPath}`);
  return true;
}

// Sperrt den Datenspeicher exklusiv. Wirft, wenn schon ein lebender Prozess ihn hält; verwaiste Sperren (hart beendeter Prozess) werden automatisch übernommen.
// @returns {{release: Function, assertHeld: Function}}
export function acquireStorageLock(config, purpose = 'server') {
  const paths = storagePaths(config);
  let versuche = 0;
  for (;;) {
    try { mkdirSync(paths.lockPath, { mode: 0o700 }); break; }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const urteil = pruefeSperre(paths.lockPath);
      if (urteil.verwaist && versuche++ < 3 && entferneVerwaisteSperre(paths.lockPath, urteil.token)) continue;
      throw new Error(`Datenspeicher ist gesperrt: ${paths.lockPath}. Laufende Prozesse stoppen; verwaiste Sperren nur nach manueller Prüfung entfernen.`);
    }
  }
  const token = randomUUID();
  const ownerPath = join(paths.lockPath, 'owner.json');
  try {
    writeFileSync(ownerPath, JSON.stringify({ token, pid: process.pid, host: hostname(), purpose, startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
  } catch (err) { rmdirSync(paths.lockPath); throw err; }
  eigeneSperren.set(paths.lockPath, token);
  let released = false;
  const herzschlag = setInterval(() => {
    try { const jetzt = new Date(); utimesSync(ownerPath, jetzt, jetzt); } catch { /* Sperre weg: assertHeld meldet es */ }
  }, HEARTBEAT_MS);
  herzschlag.unref();
  return {
    ...paths,
    assertHeld() {
      if (released || JSON.parse(readFileSync(ownerPath, 'utf8')).token !== token) throw new Error('Wartungssperre ist nicht mehr gültig.');
    },
    release() {
      if (released) return;
      this.assertHeld();
      clearInterval(herzschlag);
      eigeneSperren.delete(paths.lockPath);
      unlinkSync(ownerPath);
      rmdirSync(paths.lockPath);
      released = true;
    },
  };
}

// fsync auf ein Verzeichnis (macht Umbenennungen dauerhaft).
export function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Schreibt eine JSON-Datei atomar (temporär, fsync, rename).
export function atomicJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

// Prüft die Pfade eines aktiven Datenstands (absolut, vollständig vorhanden).
function checkedPaths(paths, requireComplete = true) {
  if (!paths || !['dbPath', 'jobsDir', 'brandingDir'].every((key) => typeof paths[key] === 'string' && isAbsolute(paths[key]))) {
    throw new Error('Ungültiger aktiver Datenstand.');
  }
  if (requireComplete && (!statSync(paths.dbPath).isFile() || !statSync(paths.jobsDir).isDirectory() || !statSync(paths.brandingDir).isDirectory())) {
    throw new Error('Aktiver Datenstand ist unvollständig.');
  }
  return { dbPath: paths.dbPath, jobsDir: paths.jobsDir, brandingDir: paths.brandingDir };
}

// Liest den Zeiger auf den aktiven Datenstand oder null, wenn es keinen gibt.
export function readStoragePointer(config, { requireComplete = true } = {}) {
  const { pointerPath, baseDbPath } = storagePaths(config);
  if (!existsSync(pointerPath)) return null;
  const pointer = JSON.parse(readFileSync(pointerPath, 'utf8'));
  if (pointer.version !== 1 || pointer.baseDbPath !== baseDbPath) throw new Error('Unbekannter oder falsch zugeordneter aktiver Datenstand.');
  pointer.current = checkedPaths(pointer.current, requireComplete);
  return pointer;
}

// Liefert die Konfiguration mit den Pfaden des aktiven Datenstands (nach einem Restore weichen sie von den Umgebungsvariablen ab).
export function resolveStorageConfig(config) {
  const pointer = readStoragePointer(config);
  return pointer ? { ...config, ...pointer.current } : config;
}

// Die drei Speicherpfade als absolute Pfade.
export function absoluteStorageConfig(config) {
  return { dbPath: resolve(config.dbPath), jobsDir: resolve(config.jobsDir), brandingDir: resolve(config.brandingDir) };
}
