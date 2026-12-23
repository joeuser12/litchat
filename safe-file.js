// safe-file.js — saving and loading the small files that hold user data
// (settings, profiles, the ignore/watch lists, notes, ...) so that a crash or a
// damaged file never quietly turns into an empty list on the next save.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let tmpCounter = 0;

// Writes through a temp file and a rename, so a crash or power cut mid-write
// leaves the previous file intact instead of a truncated one. The temp name is
// unique per process and call: several profile instances can save at the same
// time, and a shared "<file>.tmp" let one rename the other's half-written data.
// The data is flushed to disk before the rename, otherwise a power cut can
// leave the renamed file empty on filesystems that reorder the two.
function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}-${++tmpCounter}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  // Make the rename itself durable. Not every platform can open a directory.
  try {
    const dfd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch {}
}

// The same, without blocking: for larger files written from the main process.
async function writeFileAtomicAsync(file, data) {
  const tmp = `${file}.${process.pid}-${++tmpCounter}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fh = null;
  try {
    fh = await fs.promises.open(tmp, 'w');
    await fh.writeFile(data);
    await fh.sync();
    await fh.close();
    fh = null;
    await fs.promises.rename(tmp, file);
  } catch (e) {
    if (fh) { try { await fh.close(); } catch {} }
    try { await fs.promises.unlink(tmp); } catch {}
    throw e;
  }
}

// Files found damaged in this process: [{ file, backup }]. main.js shows them to
// the user once the window is up.
const damagedFiles = [];

// Reads a JSON file. Missing → null. Unreadable, corrupt, or (when `valid` is
// given) of the wrong shape → a copy is kept as <file>.corrupt-<time>, so the
// next save can't destroy what's left of it, the problem is recorded in
// damagedFiles, and null is returned. <time> is the damaged file's own
// modification time, so reading the same damaged file again (another process,
// or a loader that runs on every call) doesn't pile up copies.
function readJsonFile(file, valid) {
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; }
  if (text !== null) {
    try {
      const value = JSON.parse(text);
      if (!valid || valid(value)) return value;
    } catch {}
  }
  let stamp = Date.now();
  try { stamp = fs.statSync(file).mtimeMs; } catch {}
  const backup = `${file}.corrupt-${new Date(stamp).toISOString().replace(/[:.]/g, '-')}`;
  if (!fs.existsSync(backup)) { try { fs.copyFileSync(file, backup); } catch {} }
  if (!damagedFiles.some(d => d.file === file && d.backup === backup)) {
    damagedFiles.push({ file, backup });
    console.error('[files] could not read', file, '— kept a copy as', backup);
  }
  return null;
}

module.exports = { writeFileAtomic, writeFileAtomicAsync, readJsonFile, damagedFiles };
