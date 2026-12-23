// logstore.js — the single reader for the chat logs (logs/chat-YYYY-MM-DD.jsonl).
//
// Every consumer used to re-read and JSON.parse every log file on every call
// (main process: DM history, photo gallery, away-reply context; log viewer:
// every list, query and search). On the main process that is synchronous work,
// so once logs reached tens of MB, opening a DM tab visibly froze the app and
// stalled the CDP message logger behind it.
//
// Files are parsed once and cached keyed by (size, mtime); on later calls only
// files that changed — in practice just today's — are re-parsed. Cached
// message objects are shared between calls: treat them as read-only and copy
// before annotating (see logs:dmHistory in main.js).
//
// Private-message lookups (messagesWithPeer) don't use that cache: they go
// through an index of where each person's private messages sit in the files
// (see "Private-message index" below), so they read only those lines.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { unescapeXml } = require('./logger');
const { writeFileAtomic, writeFileAtomicAsync } = require('./safe-file');

const LOG_DIR = path.join(process.env.LIT_USERDATA || __dirname, 'logs');

// Upper bound on how many *source* bytes we keep parsed in memory. Below this
// (the common case) every file stays cached for the life of the process; above
// it the least-recently-used files are dropped and re-parsed on demand, so a
// very large history costs time rather than unbounded memory.
const CACHE_BYTES_CAP = 48 * 1024 * 1024;

const fileCache = new Map();   // filename → { size, mtimeMs, msgs, lastUsed }
let cachedBytes = 0;
let useCounter = 0;

// ── JID helpers ──────────────────────────────────────────────────────────────

// The nick is always the resource after '/' when present:
//   "nudist@conference.server/arizona527" → "arizona527"
//   "arizona527@server"                  → "arizona527"
function nickOf(jid) {
  if (!jid) return null;
  const slash = jid.indexOf('/');
  if (slash !== -1) return jid.slice(slash + 1).toLowerCase() || null;
  const at = jid.indexOf('@');
  return (at !== -1 ? jid.slice(0, at) : jid).toLowerCase() || null;
}

// Extracts the room name from a groupchat JID's local part.
// XMPP escapes spaces as \20: "literotica\20lobby@..." → "literotica lobby"
function roomOf(m) {
  if (m.type !== 'groupchat') return null;
  const jid = m.direction === 'received' ? m.from : m.to;
  if (!jid) return null;
  const at = jid.indexOf('@');
  const local = at !== -1 ? jid.slice(0, at) : jid;
  // XEP-0106: every escape the spec defines, backslash (\5c) last so its
  // result can't be read as the start of another escape. Room names with a "/"
  // or "<" used to show escaped ("m\2ff roleplay").
  return local.replace(/\\20/g, ' ').replace(/\\22/g, '"').replace(/\\26/g, '&')
              .replace(/\\27/g, "'").replace(/\\2f/g, '/').replace(/\\3a/g, ':')
              .replace(/\\3c/g, '<').replace(/\\3e/g, '>').replace(/\\40/g, '@')
              .replace(/\\5c/g, '\\');
}

// Returns the "other person" for a message.
// Sent groupchat is addressed to the room (no resource), so skip it.
function peerName(m) {
  if (m.type === 'groupchat' && m.direction === 'sent') return null;
  const jid = m.direction === 'sent' ? m.to : m.from;
  return nickOf(jid);
}

// ── File cache ───────────────────────────────────────────────────────────────

function logFiles() {
  let names;
  try { names = fs.readdirSync(LOG_DIR); } catch { return []; }
  return names.filter(f => f.endsWith('.jsonl')).sort();
}

// Lines logged before 2026-09-27 kept from/to XML-escaped ("…/o&apos;neil");
// normalise them so lookups by nick find old and new lines alike.
function parseLine(line) {
  const m = JSON.parse(line);
  if (m && typeof m.from === 'string' && m.from.includes('&')) m.from = unescapeXml(m.from);
  if (m && typeof m.to === 'string' && m.to.includes('&')) m.to = unescapeXml(m.to);
  return m;
}

function parseFile(filepath) {
  const msgs = [];
  for (const line of fs.readFileSync(filepath, 'utf8').split('\n')) {
    if (!line) continue;
    try { msgs.push(parseLine(line)); } catch { /* skip malformed line */ }
  }
  return msgs;
}

function evictIfNeeded() {
  while (cachedBytes > CACHE_BYTES_CAP && fileCache.size > 1) {
    let oldestName = null, oldest = null;
    for (const [name, e] of fileCache) {
      if (!oldest || e.lastUsed < oldest.lastUsed) { oldestName = name; oldest = e; }
    }
    fileCache.delete(oldestName);
    cachedBytes -= oldest.size;
  }
}

function fileMessages(name) {
  const filepath = path.join(LOG_DIR, name);
  let st;
  try { st = fs.statSync(filepath); }
  catch { invalidate(name); return []; }
  let e = fileCache.get(name);
  if (!e || e.size !== st.size || e.mtimeMs !== st.mtimeMs) {
    if (e) cachedBytes -= e.size;
    e = { size: st.size, mtimeMs: st.mtimeMs, msgs: parseFile(filepath), lastUsed: 0 };
    fileCache.set(name, e);
    cachedBytes += st.size;
  }
  e.lastUsed = ++useCounter;
  return e.msgs;
}

function invalidate(name) {
  const e = fileCache.get(name);
  if (!e) return;
  fileCache.delete(name);
  cachedBytes -= e.size;
}

// ISO-8601 UTC strings from toISOString() compare correctly as plain strings;
// localeCompare is ~10x slower and matters at hundreds of thousands of lines.
function byTs(a, b) {
  const x = a.ts || '', y = b.ts || '';
  return x < y ? -1 : x > y ? 1 : 0;
}

// ── Public API ───────────────────────────────────────────────────────────────

// All messages (optionally pre-filtered) sorted oldest-first by ts. Returns a
// fresh array each call. Log-file append order isn't chronological (received
// messages are logged asynchronously and delay-stamped replays carry old
// timestamps into today's file), so callers must never rely on file order.
function readAllMessages(filter) {
  const out = [];
  for (const name of logFiles()) {
    for (const m of fileMessages(name)) {
      if (!filter || filter(m)) out.push(m);
    }
  }
  evictIfNeeded();
  out.sort(byTs);
  return out;
}

// ── Private-message index ────────────────────────────────────────────────────
//
// Finding one person's private messages used to parse every log file, rooms and
// all, on the main process: with hundreds of MB of logs that blocked the app for
// seconds and peaked at several hundred MB of heap, every time a private tab
// opened, the gallery opened or an away reply was written.
//
// The index keeps, for each log file, where every private-message line sits
// (byte offset and length), grouped by the peer's nick. A lookup reads and
// parses only those lines. logger.js only ever appends, so a file that grew is
// indexed from where the last scan stopped; a file replaced by the delete
// feature (written anew and renamed over) or changed in any other way is
// indexed again from the start.
//
// Building it means scanning every file once. warmPeerIndex() does that in the
// background, a slice at a time; a lookup that comes first indexes whatever is
// left itself, synchronously. The index is saved as logs/dm-index.json so the
// next start needn't scan everything again. That file is only a cache: deleting
// it, or a stale or damaged copy, costs a rebuild, never a wrong answer. Each
// entry must match its file's inode, size and mtime, a file that grew must
// still have the same bytes just before the old end of the scan, and every
// line read back is parsed and checked again.

const INDEX_FILE    = path.join(LOG_DIR, 'dm-index.json');
const INDEX_VERSION = 1;
const SCAN_CHUNK    = 512 * 1024;          // bytes scanned per background slice
const FP_BYTES      = 256;                 // bytes before the scan end that an append must leave alone
const SAVE_DELAY_MS = 5 * 60 * 1000;       // how long index changes may wait to be saved
const READ_GAP      = 4096;                // lines closer than this are read in one go
const SLICE_MS      = 4;                   // longest stretch of index loading or saving between yields

// filename → { ino, size, mtimeMs, scanned, fp, peers, tail, id, gen }
//   scanned  offset just past the last complete line indexed
//   fp       hash of the FP_BYTES before `scanned`
//   peers    Map nick → flat [offset, length, offset, length, …]
//   tail     [nick, offset, length] for a private message on an unterminated
//            last line (parseFile reads that line too), or null
//   id       new for every entry built from scratch; lines once listed in an
//            entry stay where they are for as long as it lives
//   gen      bumped on every change, so a background scan can tell it is stale
// Both come from one counter, so they are never reused, not even for a file
// that was dropped and indexed again.
const peerIndex = new Map();
let counter = 0;
let indexDirty = false;
let warmPromise = null;
let saveTimer = null, saveDue = Infinity;

// The last few lookups' results, so the repeated lookups for one person (a tab
// reopened, the gallery, each away reply) skip reading the lines again. Bounded
// by the number of messages held.
const PEER_CACHE_MSGS = 20000;
const peerCache = new Map();   // nick → { stamp, msgs }
let peerCacheMsgs = 0;

const CHAT_TOKEN = Buffer.from('"chat"');
const ESC_TOKEN  = Buffer.from('\\u');
const NL = 0x0a;

// A line can only parse to type "chat" if it holds the bytes "chat" in quotes,
// or a \u escape (which could spell any of those letters). Rooms are the bulk
// of the logs and fail this test, so they are never JSON-parsed here.
function nextAt(buf, token, from, cache) {
  if (cache.pos >= from) return cache.pos;
  cache.pos = buf.indexOf(token, from);
  if (cache.pos === -1) cache.pos = Infinity;
  return cache.pos;
}

function linePeer(buf, s, e) {
  if (e <= s) return null;                 // the old parser skips empty lines
  let m;
  try { m = parseLine(buf.toString('utf8', s, e)); } catch { return null; }
  if (!m || m.type !== 'chat') return null;
  return peerName(m);
}

// Indexes the complete lines in buf (file bytes base … base+buf.length) and
// returns how many bytes that consumed. With atEnd, an unterminated remainder
// is the file's last line and is recorded as the tail.
function indexChunk(e, buf, base, atEnd) {
  const chat = { pos: -1 }, esc = { pos: -1 };
  let s = 0;
  for (;;) {
    const nl = buf.indexOf(NL, s);
    const end = nl === -1 ? buf.length : nl;
    if (nl === -1 && !atEnd) break;
    if (end > s && (nextAt(buf, CHAT_TOKEN, s, chat) < end || nextAt(buf, ESC_TOKEN, s, esc) < end)) {
      const peer = linePeer(buf, s, end);
      if (peer) {
        if (nl === -1) e.tail = [peer, base + s, end - s];
        else {
          let list = e.peers.get(peer);
          if (!list) e.peers.set(peer, list = []);
          list.push(base + s, end - s);
        }
      }
    }
    if (nl === -1) break;
    s = nl + 1;
  }
  const used = buf.lastIndexOf(NL) + 1;
  e.scanned = base + used;
  return used;
}

function fingerprintOf(buf) {
  return buf.length ? crypto.createHash('sha1').update(buf).digest('base64') : '';
}

function fingerprintSync(fd, end) {
  const start = Math.max(0, end - FP_BYTES);
  const buf = Buffer.alloc(end - start);
  readFullySync(fd, buf, start);
  return fingerprintOf(buf);
}

async function fingerprintAsync(fh, end) {
  const start = Math.max(0, end - FP_BYTES);
  const buf = Buffer.alloc(end - start);
  const { bytesRead } = await fh.read(buf, 0, buf.length, start);
  return fingerprintOf(buf.subarray(0, bytesRead));
}

function readFullySync(fd, buf, pos) {
  let got = 0;
  while (got < buf.length) {
    const n = fs.readSync(fd, buf, got, buf.length - got, pos + got);
    if (!n) break;
    got += n;
  }
  return got;
}

function newEntry(st) {
  return { ino: st.ino, size: 0, mtimeMs: 0, scanned: 0, fp: '', peers: new Map(), tail: null, id: ++counter, gen: counter };
}

function upToDate(e, st) {
  return e.ino === st.ino && e.size === st.size && e.mtimeMs === st.mtimeMs;
}

function markDirty() {
  indexDirty = true;
  if (warmPromise) scheduleSave(SAVE_DELAY_MS);
}

// Brings one file's entry up to date, synchronously.
function updateFileSync(name) {
  let fd;
  try { fd = fs.openSync(path.join(LOG_DIR, name), 'r'); }
  catch { if (peerIndex.delete(name)) markDirty(); return; }
  try {
    const st = fs.fstatSync(fd);
    let e = peerIndex.get(name);
    if (e && upToDate(e, st)) return;
    if (!e || e.ino !== st.ino || st.size < e.scanned || fingerprintSync(fd, e.scanned) !== e.fp) {
      e = newEntry(st);
      peerIndex.set(name, e);
    }
    e.tail = null;
    let pos = e.scanned, want = SCAN_CHUNK;
    while (pos < st.size) {
      const buf = Buffer.allocUnsafe(Math.min(want, st.size - pos));
      const got = readFullySync(fd, buf, pos);
      const atEnd = got < buf.length || pos + got >= st.size;
      const used = indexChunk(e, buf.subarray(0, got), pos, atEnd);
      if (atEnd) break;
      if (!used) { want *= 2; continue; }   // one line longer than the chunk
      pos += used;
    }
    e.size = st.size;
    e.mtimeMs = st.mtimeMs;
    e.fp = fingerprintSync(fd, e.scanned);
    e.gen = ++counter;
    markDirty();
  } finally {
    fs.closeSync(fd);
  }
}

// The same for the background warm-up: a file that needs a full scan is read in
// slices, yielding between them, into an entry of its own, which replaces the
// shared one only if no lookup changed that in the meantime.
async function updateFileAsync(name) {
  let fh;
  try { fh = await fs.promises.open(path.join(LOG_DIR, name), 'r'); }
  catch { return; }
  try {
    const st = await fh.stat();
    const old = peerIndex.get(name);
    const oldGen = old && old.gen;
    if (old && upToDate(old, st)) return;
    if (old && old.ino === st.ino && st.size >= old.scanned &&
        await fingerprintAsync(fh, old.scanned) === old.fp) {
      if (peerIndex.get(name) === old) updateFileSync(name);   // an append: cheap
      return;
    }
    const e = newEntry(st);
    let pos = 0, want = SCAN_CHUNK;
    while (pos < st.size) {
      const buf = Buffer.allocUnsafe(Math.min(want, st.size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      const atEnd = bytesRead < buf.length || pos + bytesRead >= st.size;
      const used = indexChunk(e, buf.subarray(0, bytesRead), pos, atEnd);
      if (atEnd) break;
      if (!used) { want *= 2; continue; }
      pos += used;
      await new Promise(r => setImmediate(r));
    }
    e.size = st.size;
    e.mtimeMs = st.mtimeMs;
    e.fp = await fingerprintAsync(fh, e.scanned);
    const now = peerIndex.get(name);
    if (now !== old || (now && now.gen !== oldGen)) return;      // a lookup got there first
    e.gen = ++counter;
    peerIndex.set(name, e);
    markDirty();
  } finally {
    await fh.close();
  }
  updateFileSync(name);   // whatever was appended while the slices ran
}

function dropPeerIndex(name) {
  if (peerIndex.delete(name)) markDirty();
}

// ── Saving and loading the index ──

// One line per log file after a version line, so saving and loading can work
// a piece at a time, yielding in between, instead of in one long block.
async function serializeIndex() {
  const lines = [JSON.stringify({ v: INDEX_VERSION })];
  let t = Date.now();
  for (const [name, e] of [...peerIndex]) {
    lines.push(JSON.stringify([name, e.ino, e.size, e.mtimeMs, e.scanned, e.fp, [...e.peers], e.tail]));
    if (Date.now() - t > SLICE_MS) { await new Promise(r => setImmediate(r)); t = Date.now(); }
  }
  return lines.join('\n') + '\n';
}

const isNum = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
function validOffsets(list) {
  if (!Array.isArray(list) || list.length % 2) return false;
  for (const x of list) if (!Number.isInteger(x) || x < 0) return false;
  return true;
}

// One saved line → [name, entry], or null if it is damaged in any way.
function parseSavedEntry(line) {
  let f;
  try { f = JSON.parse(line); } catch { return null; }
  if (!Array.isArray(f) || f.length !== 8) return null;
  const [name, ino, size, mtimeMs, scanned, fp, peers, tail] = f;
  if (typeof name !== 'string' || !name.endsWith('.jsonl') || name.includes('/') || name.includes('\\')) return null;
  if (!isNum(ino) || !isNum(size) || !isNum(mtimeMs) || !Number.isInteger(scanned) || scanned < 0 || scanned > size) return null;
  if (typeof fp !== 'string' || !Array.isArray(peers)) return null;
  const map = new Map();
  for (const p of peers) {
    if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'string' || !validOffsets(p[1])) return null;
    map.set(p[0], p[1]);
  }
  if (tail !== null && !(Array.isArray(tail) && tail.length === 3 && typeof tail[0] === 'string' && validOffsets(tail.slice(1)))) return null;
  return [name, { ino, size, mtimeMs, scanned, fp, peers: map, tail, id: ++counter, gen: counter }];
}

// Loads the saved index, if there is a usable one: a missing file, another
// version or any damaged line means it is ignored as a whole and rebuilt.
async function loadSavedIndex() {
  let text;
  try { text = await fs.promises.readFile(INDEX_FILE, 'utf8'); } catch { return; }
  const lines = text.split('\n');
  let head = null;
  try { head = JSON.parse(lines[0]); } catch {}
  const saved = [];
  let ok = !!head && head.v === INDEX_VERSION && lines[lines.length - 1] === '';
  let t = Date.now();
  for (let i = 1; ok && i < lines.length - 1; i++) {
    const entry = parseSavedEntry(lines[i]);
    if (!entry) ok = false;
    else saved.push(entry);
    if (Date.now() - t > SLICE_MS) { await new Promise(r => setImmediate(r)); t = Date.now(); }
  }
  if (!ok) {
    if (head && head.v === INDEX_VERSION) console.warn('[logstore] ignoring a damaged dm-index.json; it will be rebuilt');
    return;
  }
  for (const [name, e] of saved) if (!peerIndex.has(name)) peerIndex.set(name, e);
}

function scheduleSave(delay) {
  if (saveTimer && saveDue <= Date.now() + delay) return;
  clearTimeout(saveTimer);
  saveDue = Date.now() + delay;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    saveDue = Infinity;
    if (!indexDirty) return;
    indexDirty = false;
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      await writeFileAtomicAsync(INDEX_FILE, await serializeIndex());
    } catch (err) {
      indexDirty = true;
      console.warn('[logstore] could not save dm-index.json:', err.message);
    }
  }, delay);
  if (saveTimer.unref) saveTimer.unref();
}

// Builds the index in the background (once per process) and resolves when it is
// complete. Main-process callers await it before a lookup so that a lookup soon
// after startup waits instead of scanning on the main thread.
function warmPeerIndex() {
  if (!warmPromise) {
    warmPromise = (async () => {
      await loadSavedIndex();
      let names;
      try { names = (await fs.promises.readdir(LOG_DIR)).filter(f => f.endsWith('.jsonl')).sort(); }
      catch { names = []; }
      for (const name of [...peerIndex.keys()]) if (!names.includes(name)) dropPeerIndex(name);
      for (const name of names) await updateFileAsync(name);
      indexDirty = true;
      scheduleSave(0);
    })().catch(err => console.warn('[logstore] building the private-message index failed:', err.message));
  }
  return warmPromise;
}

// Reads back the lines the index lists for `target` in one file. Returns null if
// any of them isn't what the index says (the file changed under it).
function peerLines(name, e, target) {
  const ranges = [];
  const list = e.peers.get(target);
  if (list) for (let i = 0; i < list.length; i += 2) ranges.push(list[i], list[i + 1]);
  if (e.tail && e.tail[0] === target) ranges.push(e.tail[1], e.tail[2]);
  if (!ranges.length) return [];
  const out = [];
  let fd;
  try { fd = fs.openSync(path.join(LOG_DIR, name), 'r'); } catch { return null; }
  try {
    for (let i = 0; i < ranges.length;) {
      // Nearby lines (a conversation) are read with one call.
      const start = ranges[i];
      let j = i, end = ranges[i] + ranges[i + 1];
      while (j + 2 < ranges.length && ranges[j + 2] - end <= READ_GAP && ranges[j + 2] + ranges[j + 3] - start <= SCAN_CHUNK) {
        j += 2;
        end = ranges[j] + ranges[j + 1];
      }
      const buf = Buffer.allocUnsafe(end - start);
      if (readFullySync(fd, buf, start) !== buf.length) return null;
      for (let k = i; k <= j; k += 2) {
        const s = ranges[k] - start;
        let m;
        try { m = parseLine(buf.toString('utf8', s, s + ranges[k + 1])); } catch { return null; }
        if (!m || m.type !== 'chat' || peerName(m) !== target) return null;
        out.push(m);
      }
      i = j + 2;
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

// DMs exchanged with `username` (case-insensitive nick), oldest first.
function messagesWithPeer(username) {
  const target = String(username || '').toLowerCase();
  if (!target) return [];
  const names = logFiles();
  const live = new Set(names);
  for (const name of [...peerIndex.keys()]) if (!live.has(name)) dropPeerIndex(name);
  // Which lines the index lists for this person: equal stamps, equal results.
  let stamp = '';
  for (const name of names) {
    updateFileSync(name);
    const e = peerIndex.get(name);
    if (!e) continue;
    const list = e.peers.get(target);
    const tail = e.tail && e.tail[0] === target ? e.tail[1] + '+' + e.tail[2] : '';
    if (list || tail) stamp += name + ':' + e.id + ':' + (list ? list.length : 0) + ':' + tail + '\n';
  }
  const hit = peerCache.get(target);
  if (hit && hit.stamp === stamp) {
    peerCache.delete(target);
    peerCache.set(target, hit);
    return hit.msgs.slice();
  }
  const out = [];
  for (const name of names) {
    let e = peerIndex.get(name);
    if (!e) continue;
    let msgs = peerLines(name, e, target);
    if (!msgs) {
      // Changed under the index without its size or mtime changing: index again.
      dropPeerIndex(name);
      updateFileSync(name);
      e = peerIndex.get(name);
      msgs = e ? peerLines(name, e, target) : [];
      if (!msgs) msgs = fileMessages(name).filter(m => m && m.type === 'chat' && peerName(m) === target);
    }
    for (const m of msgs) out.push(m);
  }
  out.sort(byTs);
  cachePeer(target, stamp, out);
  return out.slice();
}

function cachePeer(target, stamp, msgs) {
  const old = peerCache.get(target);
  if (old) { peerCache.delete(target); peerCacheMsgs -= old.msgs.length; }
  if (msgs.length > PEER_CACHE_MSGS) return;
  peerCache.set(target, { stamp, msgs });
  peerCacheMsgs += msgs.length;
  for (const [nick, c] of peerCache) {
    if (peerCacheMsgs <= PEER_CACHE_MSGS) break;
    peerCache.delete(nick);
    peerCacheMsgs -= c.msgs.length;
  }
}

// Joining a room repeats things that are already logged: the history replay
// (delay-stamped with the server's send time, not our arrival time, so it never
// matches exactly) and the room's subject announcement (from the room itself,
// no nick, unstamped). Returns `messages` without those whose sender and text
// were already logged: replays within REPLAY_WINDOW_MS of their stamp, room
// announcements within ANNOUNCE_WINDOW_MS before them.
const REPLAY_WINDOW_MS   = 5 * 60 * 1000;
const ANNOUNCE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
function withoutLoggedReplays(messages) {
  const isReplay   = m => m.delayed;
  const candidates = messages.filter(m => m.type === 'groupchat' && m.from && (isReplay(m) || !m.from.includes('/')));
  if (!candidates.length) return messages;
  const rooms = new Set(candidates.map(m => m.from.split('/')[0]));
  const earliest = Math.min(...candidates.map(m =>
    Date.parse(m.ts) - (isReplay(m) ? REPLAY_WINDOW_MS : ANNOUNCE_WINDOW_MS)));
  // Log files are named by UTC date (see logger.js), so they sort by date.
  const firstFile = `chat-${new Date(isNaN(earliest) ? 0 : earliest).toISOString().slice(0, 10)}.jsonl`;
  const logged = new Map();   // "from\nbody" → [time ms, …]
  for (const name of logFiles()) {
    if (name < firstFile) continue;
    for (const m of fileMessages(name)) {
      if (m.type !== 'groupchat' || m.direction !== 'received' || !m.from) continue;
      if (!rooms.has(m.from.split('/')[0])) continue;
      const key = m.from + '\n' + m.body;
      if (!logged.has(key)) logged.set(key, []);
      logged.get(key).push(Date.parse(m.ts));
    }
  }
  evictIfNeeded();
  return messages.filter(m => {
    if (!candidates.includes(m)) return true;
    const t = Date.parse(m.ts);
    const times = logged.get(m.from + '\n' + m.body) || [];
    return !times.some(x => isReplay(m)
      ? Math.abs(x - t) <= REPLAY_WINDOW_MS
      : x <= t && t - x <= ANNOUNCE_WINDOW_MS);
  });
}

// Identifies one logged message for the log viewer's per-message delete:
// "<ts>|<hash of the whole message>|<occurrence>". Messages that arrive in one
// batch share a timestamp, so the timestamp plus the opening text (what this
// used to be) also matched every other message starting the same way. Exact
// duplicates are told apart by `occurrence`: 0 for the first copy in log order,
// 1 for the next, … (see msgSigs).
function msgKey(m) {
  return crypto.createHash('sha1').update(JSON.stringify(m)).digest('base64');
}
function msgSig(m, occurrence = 0) {
  return m.ts + '|' + msgKey(m) + '|' + occurrence;
}

// The signatures of list[start…]. `list` must hold every copy of a message
// that precedes it in log order, as anything from readAllMessages does (copies
// of one message share their timestamp, so the stable sort by ts keeps them in
// log order, and they pass any filter on the message alike). Slice after this,
// not before.
function msgSigs(list, start = 0) {
  const keys = new Map();   // index → key, computed once
  const key = i => { if (!keys.has(i)) keys.set(i, msgKey(list[i])); return keys.get(i); };
  const out = [];
  for (let i = Math.max(0, start); i < list.length; i++) {
    const m = list[i];
    let n = 0;
    for (let j = i - 1; j >= 0 && list[j].ts === m.ts; j--) if (key(j) === key(i)) n++;
    out.push(m.ts + '|' + key(i) + '|' + n);
  }
  return out;
}

// Deletes exactly the messages whose msgSig is in `sigs`, counting copies in log
// order: files by name, lines in file order. Only files that contain one of the
// wanted timestamps are parsed (the logger writes ts as a plain JSON string).
function deleteBySig(sigs) {
  const wanted = new Set((Array.isArray(sigs) ? sigs : []).filter(x => typeof x === 'string'));
  if (!wanted.size) return;
  const stamps = new Set();
  for (const sig of wanted) {
    const b = sig.lastIndexOf('|'), a = sig.lastIndexOf('|', b - 1);
    if (a >= 0) stamps.add(sig.slice(0, a));
  }
  const plain = [...stamps].every(ts => /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-][\d:]+)$/.test(ts));
  const needles = plain ? [...stamps].map(ts => Buffer.from(JSON.stringify(ts))) : null;
  const seen = new Map();   // key → copies met so far
  for (const name of logFiles()) {
    const filepath = path.join(LOG_DIR, name);
    let buf;
    try { buf = fs.readFileSync(filepath); } catch { continue; }
    if (needles && !needles.some(n => buf.includes(n))) continue;
    const lines = buf.toString('utf8').split('\n');
    const drop = new Set();
    lines.forEach((line, i) => {
      if (!line) return;
      let m;
      try { m = parseLine(line); } catch { return; }
      if (!m || typeof m !== 'object' || !stamps.has(String(m.ts))) return;
      const k = msgKey(m);
      const n = seen.get(k) || 0;
      seen.set(k, n + 1);
      if (wanted.has(m.ts + '|' + k + '|' + n)) drop.add(i);
    });
    if (!drop.size) continue;
    let text = lines.filter((_, i) => !drop.has(i)).join('\n');
    if (text && !text.endsWith('\n')) text += '\n';   // the logger appends whole lines
    writeFileAtomic(filepath, text);
    invalidate(name);
    dropPeerIndex(name);
  }
  evictIfNeeded();
}

// Rewrite the log files keeping only messages for which keep(m) is true. Used by
// the log viewer's delete actions, through IPC: it must run on the main process,
// where logger.js appends. Both are synchronous there, so no message can be
// appended between this read and write and then lost. Files with nothing to drop
// (checked against the parse cache) are not touched, and each rewrite goes
// through a temp file so a crash can't leave a truncated log.
function rewriteLogs(keep) {
  for (const name of logFiles()) {
    if (fileMessages(name).every(keep)) continue;
    const filepath = path.join(LOG_DIR, name);
    const lines = fs.readFileSync(filepath, 'utf8').split('\n').filter(l => l.trim());
    const kept = lines.filter(line => {
      try { return keep(parseLine(line)); } catch { return true; }
    });
    if (kept.length !== lines.length) {
      writeFileAtomic(filepath, kept.length ? kept.join('\n') + '\n' : '');
      invalidate(name);
      dropPeerIndex(name);
    }
  }
  evictIfNeeded();
}

module.exports = {
  LOG_DIR, nickOf, roomOf, peerName, msgSig, msgSigs, readAllMessages, messagesWithPeer, warmPeerIndex,
  rewriteLogs, deleteBySig, withoutLoggedReplays,
};
