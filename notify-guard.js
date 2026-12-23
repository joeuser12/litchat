// Text and pacing of desktop notifications. No electron import, so a test can
// require it.

// notify-send hands the body to the notification daemon, which reads it as
// markup when it supports body markup (most do): a DM of "<b>" or "&" would
// be formatted, or make the whole body invalid. Escaped, it shows as typed.
function markupBody(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// The title (summary) is plain text in the notification spec, but some
// daemons format it together with the body. Escaping it would show "&amp;"
// literally where it is plain, so the three markup characters are swapped for
// look-alikes instead: safe either way.
function plainTitle(s) {
  return String(s ?? '').replace(/&/g, '\uFF06').replace(/</g, '\u2039').replace(/>/g, '\u203A');
}

// Private-message notifications: at most `max` per sliding window; the rest
// are counted and shown as one summary when the window ends. Many senders, or
// one sender under many nicks, can't flood the desktop. Bounded: `max`
// timestamps and MAX_NAMES names.
const WINDOW_MS = 60_000;
const MAX_SHOWN = 5;
const MAX_NAMES = 20;

function createNotifyLimiter({ windowMs = WINDOW_MS, max = MAX_SHOWN } = {}) {
  return { windowMs, max, shown: [], folded: 0, names: [], more: false };
}

// True if a notification about a message from `name` may be shown now;
// otherwise it is folded into the next summary.
function takeNotification(L, name, now) {
  L.shown = L.shown.filter(t => t > now - L.windowMs);
  if (L.shown.length < L.max) {
    L.shown.push(now);
    return true;
  }
  L.folded++;
  if (!L.names.includes(name)) {
    if (L.names.length < MAX_NAMES) L.names.push(name);
    else L.more = true;
  }
  return false;
}

// The folded messages since the last summary, or null if none; resets them.
// The summary itself takes a slot in the window.
function foldedSummary(L, now) {
  if (!L.folded) return null;
  const s = { count: L.folded, names: L.names, more: L.more };
  L.folded = 0;
  L.names = [];
  L.more = false;
  L.shown = L.shown.filter(t => t > now - L.windowMs);
  L.shown.push(now);
  return s;
}

function summaryNotification({ count, names, more }) {
  const listed = names.slice(0, 3).join(', ');
  const others = names.length - 3;
  const who = more ? `${listed} and others`
    : others > 0 ? `${listed} and ${others} other${others === 1 ? '' : 's'}`
    : listed;
  return { title: 'More private messages', body: `${count} more from ${who}` };
}

module.exports = {
  WINDOW_MS, MAX_SHOWN, MAX_NAMES,
  markupBody, plainTitle, createNotifyLimiter, takeNotification, foldedSummary, summaryNotification,
};
