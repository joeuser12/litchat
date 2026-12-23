// permissions.js — which web permissions a page gets.
//
// Used for the chat's session (the chat page, the site's login pages, link
// windows and the story <webview>, which show any site someone links in chat)
// and for the default session (the app's own windows: Chat Logs, Rooms, Stories,
// New Profile). The same answer is given to permission requests, to permission
// checks (what navigator.permissions and Notification.permission report) and to
// device access, so a page never sees "granted" for something it cannot use.
//
// Everything not listed below is refused. The chat needs very little from the
// browser: it is a page of text with photos and videos.
const { isLiteroticaUrl } = require('./bosh-filter');

// Refused for every page, whatever is added to the lists below:
//  - notifications: the site would pop one up for every room message; the
//    app's own notifications do not go through the page.
//  - media (camera, microphone): unused; on macOS a grant makes the system ask
//    the user for microphone access.
//  - display-capture: screen sharing (a requestable permission from Electron 45).
//  - openExternal: launching another application from a link.
const NEVER = new Set(['notifications', 'media', 'display-capture', 'openExternal']);

// Harmless for any page: fullscreen video, writing (not reading) the clipboard
// from a Copy button, and pointer lock.
const ANY_SITE = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);

// Additionally for Literotica's own https pages: reading the clipboard, which a
// paste button in the site's pages would need.
const LITEROTICA = new Set(['clipboard-read']);

// `url` is the requesting frame's URL (or origin).
function isPermissionAllowed(permission, url) {
  if (NEVER.has(permission)) return false;
  if (ANY_SITE.has(permission)) return true;
  return LITEROTICA.has(permission) && isLiteroticaUrl(url);
}

module.exports = { isPermissionAllowed, NEVER, ANY_SITE, LITEROTICA };
