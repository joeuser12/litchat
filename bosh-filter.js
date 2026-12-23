// bosh-filter.js — which of the chat page's network requests are its XMPP (BOSH) traffic.
//
// The message logger in main.js (attachBOSHLogger) watches the chat page's network
// activity and reads chat stanzas out of request and response bodies: that is where
// the logs, the notifications and the away auto-reply get their messages. It must
// read the chat's own BOSH exchange and nothing else, because the page also loads
// things that other people choose: an image linked in a private message, a link
// preview's thumbnail. The logger used to go by the response's MIME type alone,
// which is whatever the answering server says, so a file on someone else's server
// could be read as chat traffic and its <message> and <presence> elements taken
// for real ones, from whichever sender they named.
//
// A BOSH request is a POST that the page's own script makes (XMLHttpRequest, or
// fetch) to Literotica over HTTPS. A chat message cannot cause a request like
// that: what a message makes the page load arrives as an image, a media file or a
// document, and from the sender's server. The path is deliberately not part of
// the test. The site has moved its BOSH endpoint before (/netchat/http-bind/ to
// /newchat/http-bind/, on literotica.com rather than the chat's own host), and a
// pinned path would silently stop all logging the next time it moves.

// The DevTools protocol's resource types for requests made by page script.
const SCRIPT_REQUEST_TYPES = new Set(['XHR', 'Fetch']);

// True for an https URL on literotica.com or one of its subdomains.
function isLiteroticaUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  return u.hostname === 'literotica.com' || u.hostname.endsWith('.literotica.com');
}

// `url` and `method` are the request's; `type` is the DevTools protocol's
// resource type for it ("XHR", "Fetch", "Image", "Document", …), as reported in
// Network.requestWillBeSent. A request with no type is not accepted.
function isBoshRequest({ url, method, type } = {}) {
  return method === 'POST' && SCRIPT_REQUEST_TYPES.has(type) && isLiteroticaUrl(url);
}

module.exports = { isBoshRequest, isLiteroticaUrl };
