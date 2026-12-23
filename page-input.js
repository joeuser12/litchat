// page-input.js — bounds on what the chat page can hand the main process.
//
// The chat page is remote content. Its calls through the litChat bridge land in
// settings.json (status:setHidden) and in page-errors.log (page:error), so what
// it sends is checked for shape and size before it is stored.

// ── status:setHidden ─────────────────────────────────────────────────────────

// Rooms whose join/leave lines are hidden. Far more than anyone joins; past it a
// new room is refused rather than growing settings.json without limit.
const MAX_HIDDEN_ROOMS = 500;

// A bare room JID such as "lobby@conference.newchat.literotica.com".
function isRoomJid(jid) {
  return typeof jid === 'string' && jid.length <= 256 && /^[^\s@/<>"'&]+@[A-Za-z0-9.-]+$/.test(jid);
}

// ── page:error ───────────────────────────────────────────────────────────────

const MAX_FIELDS = 12;
const MAX_NESTED_FIELDS = 8;
// Per-field caps; a stack trace gets more room than the rest.
const FIELD_CAPS = { stack: 4000 };
const DEFAULT_CAP = 1000;
const NESTED_CAP = 300;
// Fields appendErrorLog and the de-duplication write themselves.
const RESERVED = new Set(['at', 'version', 'repeatsInLastMinute']);
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

// Control characters other than tab and newline (a stack trace has newlines),
// plus the Unicode line/paragraph separators and bidi overrides.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

function cleanString(s, cap) {
  const t = s.replace(CONTROL_RE, '\uFFFD');
  return t.length > cap ? t.slice(0, cap) + '…' : t;
}

function cleanValue(v, cap) {
  if (typeof v === 'string') return cleanString(v, cap);
  if (typeof v === 'boolean' || v === null) return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  return undefined;
}

function cleanObject(obj, maxFields, capFor, nested) {
  const out = {};
  let n = 0;
  for (const key of Object.keys(obj)) {
    if (n >= maxFields) break;
    if (!KEY_RE.test(key) || RESERVED.has(key)) continue;
    const v = obj[key];
    let c;
    if (nested && v && typeof v === 'object' && !Array.isArray(v)) {
      c = cleanObject(v, MAX_NESTED_FIELDS, () => NESTED_CAP, false);
    } else {
      c = cleanValue(v, capFor(key));
    }
    if (c === undefined) continue;
    out[key] = c;
    n++;
  }
  return out;
}

// What a page:error report becomes before it is logged: a flat record of at most
// MAX_FIELDS fields (one level of nesting, as in `stanza: { name, type, from }`),
// strings shortened and stripped of control characters, nothing that would
// overwrite the fields the log line itself carries. Returns null for a report
// that is not an object.
function sanitizePageError(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
  let out;
  try { out = cleanObject(info, MAX_FIELDS, (k) => FIELD_CAPS[k] || DEFAULT_CAP, true); }
  catch { return null; }   // a getter that throws, a proxy
  if (typeof out.what !== 'string') out.what = String(out.what ?? '');
  return out;
}

// Allows at most `limit` events per `windowMs` (a sliding window). Returns a
// function that answers true for an event that may go ahead.
function createRateLimiter(limit, windowMs, now = Date.now) {
  const times = [];
  return function allow() {
    const t = now();
    while (times.length && t - times[0] >= windowMs) times.shift();
    if (times.length >= limit) return false;
    times.push(t);
    return true;
  };
}

module.exports = { MAX_HIDDEN_ROOMS, isRoomJid, sanitizePageError, createRateLimiter };
