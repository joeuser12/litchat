import { test, expect } from "bun:test";
const { isPublicAddress, isPreviewableUrl, resolvesToPublic } = require('./preview-guard');

test("private, loopback and special addresses are not public", () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254',
                    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
                    '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1',
                    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.0.1', '64:ff9b::10.0.0.1']) {
    expect(isPublicAddress(ip)).toBe(false);
  }
});

test("ordinary public addresses are allowed", () => {
  for (const ip of ['8.8.8.8', '140.82.112.3', '172.32.0.1', '2606:4700::6810:84e5', '64:ff9b::8.8.8.8']) {
    expect(isPublicAddress(ip)).toBe(true);
  }
});

test("URL text checks reject non-web schemes and local names", () => {
  expect(isPreviewableUrl('https://example.com/a')).toBe(true);
  for (const u of ['file:///etc/passwd', 'ftp://x.com/', 'http://localhost/', 'http://localhost./',
                   'http://printer.local/', 'http://a.localhost:8080/', 'not a url']) {
    expect(isPreviewableUrl(u)).toBe(false);
  }
});

const fakeLookup = table => async host => {
  if (!(host in table)) throw new Error('ENOTFOUND');
  return table[host].map(address => ({ address }));
};

test("hosts are judged by what they resolve to", async () => {
  const lookup = fakeLookup({
    'example.com': ['93.184.215.14'],
    '127.0.0.1.nip.io': ['127.0.0.1'],
    'mixed.example': ['93.184.215.14', '10.0.0.5'],
  });
  expect(await resolvesToPublic('https://example.com/', lookup)).toBe(true);
  expect(await resolvesToPublic('https://example.com./', lookup)).toBe(true);
  expect(await resolvesToPublic('http://127.0.0.1.nip.io/', lookup)).toBe(false);
  expect(await resolvesToPublic('http://mixed.example/', lookup)).toBe(false);
  expect(await resolvesToPublic('http://nowhere.example/', lookup)).toBe(false);
});

test("IP literals are checked without a lookup", async () => {
  const lookup = () => { throw new Error('should not look up'); };
  expect(await resolvesToPublic('http://[::ffff:127.0.0.1]/', lookup)).toBe(false);
  expect(await resolvesToPublic('http://192.168.0.1:8080/', lookup)).toBe(false);
  expect(await resolvesToPublic('http://8.8.8.8/', lookup)).toBe(true);
  // The URL parser rewrites these to hex form (::ffff:7f00:1, 64:ff9b::a00:1).
  expect(await resolvesToPublic('http://[64:ff9b::10.0.0.1]/', lookup)).toBe(false);
  expect(await resolvesToPublic('http://[64:ff9b::8.8.8.8]/', lookup)).toBe(true);
});

test("transition and special-purpose IPv6 forms are judged by what they reach", () => {
  const { isPublicAddress } = require('./preview-guard');
  for (const ip of [
    '::7f00:1', '::127.0.0.1', '::8.8.8.8',          // IPv4-compatible (deprecated): never
    '::ffff:0:7f00:1', '::ffff:0:10.0.0.1',          // IPv4-translated carrying private
    '64:ff9b:1::7f00:1', '64:ff9b:1::808:808',       // local-use NAT64: never
    '2002:7f00:1::', '2002:a00:1::1', '2002:c0a8:101::1', // 6to4 carrying loopback / private
    '2001::1', '2001:0:4136:e378::1',                // Teredo
    '2001:db8::1', '3fff::1',                        // documentation
    '100::1',                                        // discard-only
    'fec0::1', 'fe80::1%eth0', 'fc00::1', 'fdff::1', 'ff0e::1', // site/link-local, ULA, multicast
    '::', '::1', '4000::1', 'e000::1',               // unspecified, loopback, unassigned
    '192.0.2.1', '198.51.100.7', '203.0.113.9',     // IPv4 documentation
    '100.127.255.255', '192.88.99.1', '198.19.0.1', '255.255.255.255',
    'not an ip', '', '1.2.3', '::ffff:999.0.0.1',
  ]) expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
  for (const ip of [
    '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1', '2a00:1450:4001:82a::200e',
    '2001:4860:4860::8888', '100.128.0.1', '192.31.196.1', '1.1.1.1',
  ]) expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
});

test("URLs with credentials or a non-default port are refused", () => {
  for (const u of ['https://user:pw@example.com/', 'https://user@example.com/', 'http://example.com:22/',
                   'http://example.com:6379/', 'https://example.com:8443/', 'http://example.com:443/']) {
    expect([u, isPreviewableUrl(u)]).toEqual([u, false]);
  }
  for (const u of ['https://example.com:443/a', 'http://example.com:80/', 'https://EXAMPLE.com/x?y=1#z'])
    expect([u, isPreviewableUrl(u)]).toEqual([u, true]);
});

test("the preview image is resolved against the page and held to stricter rules", () => {
  const { previewImageUrl } = require('./preview-guard');
  const page = 'https://news.example/story/1';
  expect(previewImageUrl('/img/a.jpg', page)).toBe('https://news.example/img/a.jpg');
  expect(previewImageUrl('//cdn.example/a.png', page)).toBe('https://cdn.example/a.png');
  expect(previewImageUrl(' https://cdn.example/a.png ', page)).toBe('https://cdn.example/a.png');
  for (const raw of [
    'http://cdn.example/a.png',                  // not https
    'https://chat.literotica.com/logout?x=1',    // the chat site, with the user's cookies
    'https://literotica.com./x', 'https://WWW.Literotica.com/x',
    'https://localhost/a.png', 'https://printer.local/a.png', 'https://u:p@cdn.example/a.png',
    'https://cdn.example:8080/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA',
    'file:///etc/passwd', '', null, 42,
  ]) expect([raw, previewImageUrl(raw, page)]).toEqual([raw, null]);
  // A relative value on a page served over http resolves to http, and is refused.
  expect(previewImageUrl('/a.png', 'http://news.example/')).toBeNull();
  // Relative to a literotica.com page it would land on the chat's own site.
  expect(previewImageUrl('/logout?x=1', 'https://www.literotica.com/s/a')).toBeNull();
});

test("publicAddresses hands back the checked addresses to connect to", async () => {
  const { publicAddresses } = require('./preview-guard');
  const lookup = fakeLookup({ 'example.com': ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
                              'mixed.example': ['93.184.215.14', '10.0.0.5'] });
  expect(await publicAddresses('https://example.com/', lookup)).toEqual([
    { address: '93.184.215.14', family: 4 }, { address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 }]);
  expect(await publicAddresses('https://mixed.example/', lookup)).toBeNull();
  expect(await publicAddresses('https://[2001:db8::1]/', lookup)).toBeNull();
  expect(await publicAddresses('https://8.8.8.8/', lookup)).toEqual([{ address: '8.8.8.8', family: 4 }]);
});
