// Which session a link window opened from chat gets. Pages on literotica.com
// open in the chat's own session, so the Literotica login carries over as
// before. Every other site opens in a separate session that is never written to
// disk: a page someone links in chat gets no access to the chat login's
// cookies and storage, and keeps nothing of its own after the app quits.
//
// A window keeps the session it was opened with. A navigation or redirect that
// would take it to the other kind of site is stopped, and the address opens in
// a new window of the right kind instead (see openLinkWindow in main.js).

// No "persist:" prefix: Electron keeps such a partition in memory only.
const OUTSIDE_PARTITION = 'litchat-outside-links';

function isChatSite(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  return h === 'literotica.com' || h.endsWith('.literotica.com');
}

// 'chat' or 'outside'.
function linkSessionKind(url) {
  return isChatSite(url) ? 'chat' : 'outside';
}

// True when a window opened as `kind` must not go to `url` itself. Only web
// addresses are judged: anything else is refused elsewhere.
function leavesSession(kind, url) {
  let p;
  try { p = new URL(String(url)).protocol; } catch { return false; }
  if (p !== 'https:' && p !== 'http:') return false;
  return linkSessionKind(url) !== kind;
}

module.exports = { OUTSIDE_PARTITION, isChatSite, linkSessionKind, leavesSession };
