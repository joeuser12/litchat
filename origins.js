// origins.js — which pages count as the chat, or as Literotica.
//
// These decisions hand out privileges (the litChat bridge, DM history, the
// login flow, extra web permissions), so they compare the whole origin: scheme,
// host and port. A hostname test alone also accepted http://chat.literotica.com,
// which anyone on the network path can answer.
//
// preload.js runs sandboxed and cannot require this file; it repeats CHAT_ORIGIN
// inline (origins.test.js checks that the two agree).
const { isLiteroticaUrl } = require('./bosh-filter');

const CHAT_ORIGIN = 'https://chat.literotica.com';
const AUTH_ORIGIN = 'https://auth.literotica.com';
const WWW_ORIGIN  = 'https://www.literotica.com';

function originOf(url) {
  try { return new URL(String(url)).origin; } catch { return null; }
}

// True when `url` is on exactly `origin` (e.g. 'https://chat.literotica.com').
function hasOrigin(url, origin) {
  return originOf(url) === origin;
}

// The chat site itself: the landing page and the chat.
function isChatUrl(url) {
  return hasOrigin(url, CHAT_ORIGIN);
}

module.exports = { CHAT_ORIGIN, AUTH_ORIGIN, WWW_ORIGIN, hasOrigin, isChatUrl, isLiteroticaUrl };
