// Fetches what a link preview needs (the page's HTML, then its og:image) on the
// main process, under the rules in preview-guard.js. Every hop is checked before
// it is requested, redirects are not followed blindly but re-checked, the body is
// capped, and the connection goes to the addresses that were checked: the
// request is given a lookup function that answers with exactly those, so the
// host's name is never resolved a second time (a host that answered "public"
// for the check could otherwise answer "127.0.0.1" for the connection).
//
// This uses Node's http/https rather than Chromium's net stack, because only
// here can the connection be tied to the checked address. Node knows nothing of
// the system proxy, so main.js uses this only when no proxy applies (see there).
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { isPreviewableUrl, publicAddresses } = require('./preview-guard');

// A user agent that does not single the app out: the one current desktop Chrome
// sends on this platform, with the frozen minor version Chrome itself reports.
// The old "Mozilla/5.0 (compatible; LitChat/1.0)" told every linked site that
// the person reading the link uses this app.
function genericUserAgent(chromeVersion = process.versions.chrome, platform = process.platform) {
  const major = String(chromeVersion || '140').split('.')[0];
  const os = platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

const USER_AGENT = genericUserAgent();
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

// One request to `url`, connecting only to `addresses` ({ address, family }),
// redirects not followed. Resolves { redirect: absoluteUrl }, { body: Buffer,
// type } for a 2xx response whose type passes opts.okType, or { body: null }.
// A body over opts.maxBytes is cut there when opts.truncate is set (HTML: the
// tags a preview needs are in <head>), otherwise the answer is { body: null }.
function pinnedRequest(url, addresses, opts) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const lookup = (_host, options, cb) => {
      if (typeof options === 'function') { cb = options; options = {}; }
      if (options && options.all) cb(null, addresses.map(a => ({ address: a.address, family: a.family })));
      else cb(null, addresses[0].address, addresses[0].family);
    };
    let settled = false;
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const req = lib.request(u, {
      method: 'GET',
      lookup,
      agent: false,   // no pooled connection from another host's lookup
      headers: {
        'User-Agent': opts.userAgent || USER_AGENT,
        'Accept': opts.accept,
        'Accept-Encoding': 'gzip, deflate, br',
      },
    });
    const timer = setTimeout(() => { req.destroy(); finish(reject, new Error('timeout')); },
      Math.max(0, opts.deadline - Date.now()));
    req.on('response', res => {
      const location = res.headers.location;
      if (REDIRECT_CODES.has(res.statusCode) && location) {
        res.destroy();
        let next;
        try { next = new URL(location, url).href; } catch { return finish(resolve, { body: null }); }
        return finish(resolve, { redirect: next });
      }
      const type = String(res.headers['content-type'] || '').toLowerCase();
      const length = Number(res.headers['content-length']);
      if (res.statusCode < 200 || res.statusCode >= 300 || !opts.okType.test(type) ||
          (!opts.truncate && length > opts.maxBytes)) {
        res.destroy();
        return finish(resolve, { body: null });
      }
      const enc = String(res.headers['content-encoding'] || 'identity').toLowerCase().trim();
      let stream = res;
      if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      else if (enc !== 'identity') { res.destroy(); return finish(resolve, { body: null }); }
      const chunks = [];
      let total = 0;
      const stop = () => { res.destroy(); if (stream !== res) stream.destroy(); };
      stream.on('data', c => {
        chunks.push(c);
        total += c.length;   // counted after decompression, so a small gzip cannot inflate past the cap
        if (total > opts.maxBytes) {
          stop();
          finish(resolve, opts.truncate ? { body: Buffer.concat(chunks).subarray(0, opts.maxBytes), type } : { body: null });
        }
      });
      stream.on('end', () => finish(resolve, { body: Buffer.concat(chunks), type }));
      stream.on('error', e => finish(reject, e));
      res.on('error', e => finish(reject, e));
    });
    req.on('error', e => finish(reject, e));
    req.end();
  });
}

// Follows up to maxHops redirects from `url`. Every hop must pass allowUrl and
// resolve (via `resolve`) to public addresses, which are handed to `request`.
// Resolves { body, type, url } (url: where the body came from), or null.
async function fetchGuarded(url, {
  allowUrl = isPreviewableUrl,
  resolve = u => publicAddresses(u),
  request = pinnedRequest,
  maxHops = 5,
  timeoutMs = 5000,
  maxBytes,
  accept,
  okType,
  truncate = false,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let target = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (!allowUrl(target)) return null;
    const addresses = await resolve(target);
    if (!addresses || !addresses.length) return null;
    const r = await request(target, addresses, { deadline, maxBytes, accept, okType, truncate });
    if (r.redirect) { target = r.redirect; continue; }
    return r.body ? { body: r.body, type: r.type, url: target } : null;
  }
  return null;
}

const HTML_TYPE = /^(text\/html|application\/xhtml\+xml)\b/;
// Raster formats only: an SVG is a document that can load more resources.
const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp|avif)\b/;

module.exports = { genericUserAgent, USER_AGENT, pinnedRequest, fetchGuarded, HTML_TYPE, IMAGE_TYPE };
