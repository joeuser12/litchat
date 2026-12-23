import { test, expect, beforeAll, afterAll } from "bun:test";
const http = require('http');
const zlib = require('zlib');
const { genericUserAgent, USER_AGENT, fetchGuarded, HTML_TYPE, IMAGE_TYPE } = require('./preview-fetch');

// A local server stands in for the linked site. The hosts used below exist in
// no DNS: a request that resolved the name again, instead of connecting to the
// address it was handed, would fail.
let server, port, seen;
beforeAll(async () => {
  seen = [];
  server = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, ua: req.headers['user-agent'] });
    const routes = {
      '/page': () => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<title>Hi</title>'); },
      '/big': () => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>B</title>' + 'x'.repeat(5000)); },
      '/gz': () => {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync('<title>Z</title>' + ' '.repeat(1_000_000)));
      },
      '/to-private': () => { res.writeHead(302, { Location: 'http://private.test/page' }); res.end(); },
      '/to-page': () => { res.writeHead(301, { Location: '/page' }); res.end(); },
      '/loop': () => { res.writeHead(302, { Location: '/loop' }); res.end(); },
      '/json': () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); },
      '/404': () => { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('<title>no</title>'); },
      '/img': () => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(Buffer.alloc(100, 1)); },
      '/bigimg': () => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(Buffer.alloc(5000, 1)); },
      '/svg': () => { res.writeHead(200, { 'Content-Type': 'image/svg+xml' }); res.end('<svg/>'); },
      '/slow': () => {},
    };
    (routes[req.url] || routes['/404'])();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterAll(() => { server.closeAllConnections?.(); server.close(); });

// Test wiring: any URL text is allowed (the server has a random port), and only
// "public.test" resolves, to the local server.
const opts = extra => ({
  allowUrl: () => true,
  resolve: async u => new URL(u).hostname === 'public.test' ? [{ address: '127.0.0.1', family: 4 }] : null,
  maxBytes: 1000, accept: 'text/html', okType: HTML_TYPE, truncate: true, timeoutMs: 2000,
  ...extra,
});
const at = p => `http://public.test:${port}${p}`;

test("connects to the checked address, never resolving the name again", async () => {
  const r = await fetchGuarded(at('/page'), opts());
  expect(r.body.toString()).toBe('<title>Hi</title>');
  expect(r.url).toBe(at('/page'));
  const last = seen[seen.length - 1];
  expect(last.host).toBe(`public.test:${port}`);
  expect(last.ua).toBe(USER_AGENT);
});

test("redirects are re-checked per hop", async () => {
  expect(await fetchGuarded(at('/to-private'), opts())).toBeNull();   // private.test does not pass
  const r = await fetchGuarded(at('/to-page'), opts());
  expect(r.url).toBe(at('/page'));
  expect(await fetchGuarded(at('/loop'), opts({ maxHops: 3 }))).toBeNull();
  // allowUrl applies to every hop, too.
  expect(await fetchGuarded(at('/to-page'), opts({ allowUrl: u => !u.endsWith('/page') }))).toBeNull();
});

test("bodies are capped, after decompression", async () => {
  const r = await fetchGuarded(at('/big'), opts());
  expect(r.body.length).toBe(1000);
  const z = await fetchGuarded(at('/gz'), opts());
  expect(z.body.length).toBe(1000);
  expect(z.body.toString().startsWith('<title>Z</title>')).toBe(true);
});

test("wrong types and statuses give nothing", async () => {
  expect(await fetchGuarded(at('/json'), opts())).toBeNull();
  expect(await fetchGuarded(at('/404'), opts())).toBeNull();
});

test("images: raster types only, and never a truncated image", async () => {
  const img = o => opts({ okType: IMAGE_TYPE, accept: 'image/*', truncate: false, ...o });
  const r = await fetchGuarded(at('/img'), img());
  expect(r.type).toBe('image/png');
  expect(r.body.length).toBe(100);
  expect(await fetchGuarded(at('/bigimg'), img())).toBeNull();
  expect(await fetchGuarded(at('/svg'), img())).toBeNull();
});

test("a slow server times out", async () => {
  await expect(fetchGuarded(at('/slow'), opts({ timeoutMs: 200 }))).rejects.toThrow('timeout');
});

test("the user agent names no app", () => {
  expect(USER_AGENT).not.toMatch(/lit/i);
  expect(genericUserAgent('140.0.7339.80', 'linux')).toBe(
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36');
  expect(genericUserAgent('141.1', 'win32')).toContain('Windows NT 10.0; Win64; x64');
  expect(genericUserAgent('141.1', 'darwin')).toContain('Macintosh');
});
