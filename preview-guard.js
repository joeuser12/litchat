// Which link previews the main process may fetch. A chat partner controls these
// URLs, so a preview must never reach loopback, the LAN or other non-public
// addresses. Checking the hostname text alone is not enough: "localhost." and
// names like 127.0.0.1.nip.io resolve to loopback, and a public page can redirect
// to a private one. So every hop is resolved and each address checked here, and
// the request then connects to exactly the addresses that were checked (see
// preview-fetch.js): resolving the name a second time would let a host answer
// with a public address for the check and a private one for the connection.
const dns = require('dns');
const { isIP } = require('net');

// ── Addresses ────────────────────────────────────────────────────────────────
// Ranges follow the IANA IPv4 and IPv6 Special-Purpose Address Registries.
// IPv4: everything listed there as not globally reachable, plus the ranges that
// are reachable only in a technical sense (documentation, the deprecated 6to4
// relay anycast). The AS112 and AMT ranges are globally reachable and allowed.
const V4_BLOCKED = [
  ['0.0.0.0', 8],        // "this network"
  ['10.0.0.0', 8],       // private
  ['100.64.0.0', 10],    // carrier-grade NAT (shared address space)
  ['127.0.0.0', 8],      // loopback
  ['169.254.0.0', 16],   // link-local
  ['172.16.0.0', 12],    // private
  ['192.0.0.0', 24],     // IETF protocol assignments
  ['192.0.2.0', 24],     // documentation (TEST-NET-1)
  ['192.88.99.0', 24],   // 6to4 relay anycast (deprecated)
  ['192.168.0.0', 16],   // private
  ['198.18.0.0', 15],    // benchmarking
  ['198.51.100.0', 24],  // documentation (TEST-NET-2)
  ['203.0.113.0', 24],   // documentation (TEST-NET-3)
  ['224.0.0.0', 4],      // multicast
  ['240.0.0.0', 4],      // reserved, and 255.255.255.255 broadcast
].map(([a, bits]) => [v4Int(a), bits]);

function v4Int(a) {
  const p = a.split('.').map(Number);
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function isPublicV4(n) {
  return !V4_BLOCKED.some(([net, bits]) => ((n ^ net) >>> (32 - bits)) === 0);
}

// An IPv6 address as eight 16-bit numbers, or null. Accepts "::" compression,
// a trailing dotted IPv4 part and a zone suffix (%eth0), which is dropped.
function v6Words(ip) {
  ip = ip.replace(/%.*$/, '');
  // A dotted IPv4 tail ("::ffff:1.2.3.4") is the last two words.
  const dot = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (dot) {
    if (isIP(dot[1]) !== 4) return null;
    const n = v4Int(dot[1]);
    ip = ip.slice(0, -dot[1].length) + (n >>> 16).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const part = s => (s === '' ? [] : s.split(':').map(h => (/^[0-9a-f]{1,4}$/i.test(h) ? parseInt(h, 16) : NaN)));
  const head = part(halves[0]);
  let words = head;
  if (halves.length === 2) {
    const rest = part(halves[1]);
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    words = head.concat(new Array(fill).fill(0), rest);
  }
  if (words.length !== 8 || words.some(w => Number.isNaN(w))) return null;
  return words;
}

// IPv6 prefixes (as [words, prefix bits]) that are never fetched. Anything outside
// 2000::/3 (global unicast) is refused anyway, except for the two forms that carry
// an IPv4 address and are judged by it; this list covers what lies inside 2000::/3.
const V6_BLOCKED_IN_GLOBAL = [
  ['2001::', 23],        // IETF protocol assignments, including Teredo (2001::/32)
  ['2001:db8::', 32],    // documentation
  ['3fff::', 20],        // documentation
].map(([a, bits]) => [v6Words(a), bits]);

function inPrefix(words, net, bits) {
  for (let i = 0; bits > 0; i++, bits -= 16) {
    const mask = bits >= 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    if ((words[i] & mask) !== (net[i] & mask)) return false;
  }
  return true;
}

function isPublicV6(w) {
  const embedded = (hi, lo) => isPublicV4(((hi << 16) | lo) >>> 0);
  const zeros = n => w.slice(0, n).every(x => x === 0);
  // ::ffff:a.b.c.d (IPv4-mapped) and ::ffff:0:a.b.c.d (IPv4-translated) reach
  // the IPv4 address itself.
  if (zeros(5) && w[5] === 0xffff) return embedded(w[6], w[7]);
  if (zeros(4) && w[4] === 0xffff && w[5] === 0) return embedded(w[6], w[7]);
  // 64:ff9b::/96, the well-known NAT64 prefix, reaches the embedded address.
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every(x => x === 0)) return embedded(w[6], w[7]);
  // Everything else outside global unicast: ::/96 (unspecified, loopback and the
  // deprecated IPv4-compatible form), 64:ff9b:1::/48 (local-use NAT64), 100::/64
  // (discard), fc00::/7 (unique local), fe80::/10 (link-local), fec0::/10 (old
  // site-local), ff00::/8 (multicast) and the unassigned rest.
  if ((w[0] & 0xe000) !== 0x2000) return false;
  // 2002::/16 (6to4) tunnels to the IPv4 address in bits 16 to 47.
  if (w[0] === 0x2002) return embedded(w[1], w[2]);
  return !V6_BLOCKED_IN_GLOBAL.some(([net, bits]) => inPrefix(w, net, bits));
}

function isPublicAddress(ip) {
  if (typeof ip !== 'string') return false;
  const bare = ip.replace(/^\[|\]$/g, '');
  const v = isIP(bare.replace(/%.*$/, ''));
  if (v === 4) return isPublicV4(v4Int(bare));
  if (v === 6) {
    const w = v6Words(bare);
    return !!w && isPublicV6(w);
  }
  return false;
}

// ── URLs ─────────────────────────────────────────────────────────────────────

// Cheap checks on the URL text, before any lookup. No credentials (a URL with
// user:pass@ has no business in a chat preview, and some servers act on them),
// and only the scheme's own port: any other port is how a preview probes
// services such as SSH or Redis that answer on a public address.
function isPreviewableUrl(u) {
  let x;
  try { x = new URL(u); } catch { return false; }
  if (x.protocol !== 'http:' && x.protocol !== 'https:') return false;
  if (x.username || x.password) return false;
  if (x.port !== '') return false;   // the URL parser leaves this empty for the scheme's default port
  const h = x.hostname.toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  return true;
}

function isLiteroticaHost(u) {
  let h;
  try { h = new URL(u).hostname.toLowerCase().replace(/\.$/, ''); } catch { return false; }
  return h === 'literotica.com' || h.endsWith('.literotica.com');
}

// The preview image named by a page (og:image), as an absolute URL the main
// process may fetch, or null. The value is the page's to choose, so it is held
// to the same rules as the page and more: relative values are resolved against
// the page's own (final) URL, only https is accepted, and never a literotica.com
// address, which would otherwise be fetched with the chat login (a logout link,
// say). The address checks happen when it is fetched, per hop.
function previewImageUrl(raw, pageUrl) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let x;
  try { x = new URL(raw.trim(), pageUrl); } catch { return null; }
  return isPreviewImageUrl(x.href) ? x.href : null;
}

function isPreviewImageUrl(u) {
  return isPreviewableUrl(u) && new URL(u).protocol === 'https:' && !isLiteroticaHost(u);
}

// ── Lookups ──────────────────────────────────────────────────────────────────

// The addresses to connect to for the URL's host, each { address, family }, or
// null when the host may not be fetched: it does not resolve, or any address it
// resolves to is not public. The caller must connect to these and nothing else.
async function publicAddresses(u, lookup = dns.promises.lookup) {
  const host = new URL(u).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const literal = isIP(host);
  if (literal) return isPublicAddress(host) ? [{ address: host, family: literal }] : null;
  let addrs;
  try { addrs = await lookup(host, { all: true, verbatim: true }); } catch { return null; }
  if (!addrs.length || !addrs.every(a => isPublicAddress(a.address))) return null;
  return addrs.map(a => ({ address: a.address, family: a.family || isIP(a.address) }));
}

// True if every address the URL's host resolves to is public.
async function resolvesToPublic(u, lookup = dns.promises.lookup) {
  return (await publicAddresses(u, lookup)) !== null;
}

module.exports = {
  isPublicAddress, isPreviewableUrl, isPreviewImageUrl, isLiteroticaHost, previewImageUrl,
  publicAddresses, resolvesToPublic,
};
