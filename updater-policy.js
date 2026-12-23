// Decisions for the in-app updater, kept free of Electron so tests can require it.
// main.js does the wiring: electron-updater events, menus, dialogs and timers.

const fs = require('fs');

// Every profile runs as its own process, and all of them share one electron-updater
// download cache. A lock file in the shared userData folder makes one process at a
// time the one that checks and downloads. The holder refreshes the file's timestamp
// every HEARTBEAT_MS, and the others try to take it over just as often, which
// succeeds once the holder has exited or its timestamp is older than STALE_MS (a
// crashed holder whose pid was reused by something else).
const HEARTBEAT_MS = 5 * 60 * 1000;
const STALE_MS     = 20 * 60 * 1000;

// 'auto':   check, download in the background and install on quit (NSIS, AppImage).
// 'notify': check only, and tell the user a new version exists. macOS (the app is
//           unsigned, so Squirrel.Mac refuses to install, and the dmg build has no
//           zip for it anyway) and the Windows portable exe (no install location;
//           electron-updater would install the NSIS app over it).
// 'none':   development runs.
function updateMode({ isPackaged, platform, isPortable }) {
  if (!isPackaged) return 'none';
  if (isPortable || platform === 'darwin') return 'notify';
  return 'auto';
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }   // exists, owned by someone else
}

function readHolder(file, fsImpl) {
  try {
    const h = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    return h && Number.isInteger(h.pid) && typeof h.at === 'number' ? h : null;
  } catch { return null; }
}

// May a process with this pid hold the lock, given what the file says?
function lockIsFree(holder, { pid, now, isAlive }) {
  if (!holder) return true;                       // missing or unreadable
  if (holder.pid === pid) return true;            // ours
  if (now - holder.at > STALE_MS) return true;    // holder stopped refreshing
  if (holder.at - now > STALE_MS) return true;    // clock jumped back; don't wait it out
  return !isAlive(holder.pid);
}

function writeHolder(file, pid, now, fsImpl) {
  const tmp = `${file}.${pid}.tmp`;
  fsImpl.writeFileSync(tmp, JSON.stringify({ pid, at: now }));
  fsImpl.renameSync(tmp, file);                   // atomic: readers see old or new, never half
}

// Takes or refreshes the lock. Returns true when this process holds it afterwards.
// Two processes taking over a stale lock at the same moment both rename their
// file into place; the read-back makes all but the last writer back off, and a
// holder that loses a narrower race finds out at its next refresh.
function acquireLock(file, { pid = process.pid, now = Date.now(), isAlive = pidAlive, fsImpl = fs } = {}) {
  try {
    if (!lockIsFree(readHolder(file, fsImpl), { pid, now, isAlive })) return false;
    writeHolder(file, pid, now, fsImpl);
    const after = readHolder(file, fsImpl);
    return !!after && after.pid === pid;
  } catch {
    // The folder can't be written (read-only, full disk). Do what the app did before
    // there was a lock, so updates keep working.
    return true;
  }
}

function releaseLock(file, { pid = process.pid, fsImpl = fs } = {}) {
  try {
    const h = readHolder(file, fsImpl);
    if (h && h.pid === pid) fsImpl.unlinkSync(file);
  } catch { /* already gone */ }
}

// Numeric x.y.z comparison; a pre-release sorts before its release.
function compareVersions(a, b) {
  const parse = v => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v || '').trim());
    return m ? { n: [+m[1], +m[2], +m[3]], pre: m[4] || '' } : null;
  };
  const x = parse(a), y = parse(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] < y.n[i] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

// In 'notify' mode: tell the user about `latest` once, and never about a version
// that is not newer than the running one or than the last one announced.
function shouldAnnounce({ latest, current, announced }) {
  if (!latest || compareVersions(latest, current) <= 0) return false;
  return !announced || compareVersions(latest, announced) > 0;
}

function loadAnnounced(file, fsImpl = fs) {
  try {
    const v = JSON.parse(fsImpl.readFileSync(file, 'utf8'))?.announced;
    return typeof v === 'string' ? v : null;
  } catch { return null; }
}

function saveAnnounced(file, version, fsImpl = fs) {
  try { fsImpl.writeFileSync(file, JSON.stringify({ announced: version })); }
  catch { /* worst case the user is told again */ }
}

// Update errors go to the error log, but an offline machine fails every check the
// same way: record each distinct message at most once a day.
const ERROR_REPEAT_MS = 24 * 60 * 60 * 1000;
function shouldRecordError(seen, message, now = Date.now()) {
  const last = seen.get(message);
  if (last !== undefined && now - last < ERROR_REPEAT_MS) return false;
  seen.set(message, now);
  if (seen.size > 50) seen.delete(seen.keys().next().value);
  return true;
}

// Options for app.relaunch(). Inside an AppImage process.execPath points into the
// AppImage's temporary mount, which is gone once this process exits, so the new
// instance must be started from the .AppImage file itself (the runtime puts its
// path in $APPIMAGE). The args are spelled out because some Electron versions
// dropped the current ones when only execPath was given.
function relaunchOptions(opts, { platform = process.platform, env = process.env, argv = process.argv } = {}) {
  if (platform !== 'linux' || !env.APPIMAGE) return opts;
  return { ...opts, args: opts?.args ?? argv.slice(1), execPath: env.APPIMAGE };
}

module.exports = {
  HEARTBEAT_MS, STALE_MS,
  updateMode, pidAlive, lockIsFree, acquireLock, releaseLock,
  compareVersions, shouldAnnounce, loadAnnounced, saveAnnounced,
  shouldRecordError, relaunchOptions,
};
