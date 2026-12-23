// local-window.js — keeps the app's own windows (Chat Logs, Rooms, Stories, New
// Profile) on their own page.
//
// Each of those windows loads a local HTML file with a preload that exposes
// privileged calls (the Chat Logs preload reads and deletes the logs). If the
// window could be navigated elsewhere, by a link dropped onto it, a redirect or
// a script, the page it landed on would run with that preload. So the window
// refuses every navigation and redirect away from its page, opens no windows of
// its own and attaches no <webview> unless told to, and the IPC handlers behind
// the preload answer only that window's page.
//
// Does not require electron, so the tests can use plain objects.

// True when `url` is the local file `file` (e.g. 'log-viewer.html'), whatever
// the query string or fragment.
function isOwnPage(url, file) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'file:') return false;
  return decodeURIComponent(u.pathname).endsWith('/' + file);
}

// Wires the guards into `wc` (the window's webContents).
//   file      the page the window shows, e.g. 'rooms.html'
//   openLink  optional: called with an http(s)/mailto URL the page tried to open
//             in a new window or navigate to (a link the user clicked)
//   webviews  true when the page uses <webview>; the caller then vets each
//             one in its own will-attach-webview handler
function guardLocalWindow(wc, { file, openLink, webviews = false } = {}) {
  const isWebLink = (url) => /^(https?|mailto):/i.test(String(url));
  wc.on('will-frame-navigate', (e) => {
    if (isOwnPage(e.url, file)) return;
    e.preventDefault();
    // A link the user clicked in the page itself goes where they meant, through
    // the caller's safe path; a dropped link or a script's navigation goes nowhere.
    if (openLink && e.isMainFrame && e.initiator && isWebLink(e.url) && isOwnPage(e.initiator.url, file)) {
      openLink(e.url);
    }
  });
  wc.on('will-redirect', (e) => {
    if (!isOwnPage(e.url, file)) e.preventDefault();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (openLink && isWebLink(url)) openLink(url);
    return { action: 'deny' };
  });
  if (!webviews) wc.on('will-attach-webview', (e) => e.preventDefault());
}

// True when an IPC event came from the main frame of `wc` while it shows `file`.
// `e` is the IpcMainEvent (or IpcMainInvokeEvent).
function isFromLocalPage(e, wc, file) {
  try {
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return false;
    if (!e || e.sender !== wc || !e.senderFrame) return false;
    if (wc.mainFrame && e.senderFrame !== wc.mainFrame) return false;
    return isOwnPage(e.senderFrame.url, file);
  } catch { return false; }
}

module.exports = { isOwnPage, guardLocalWindow, isFromLocalPage };
