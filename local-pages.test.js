import { test, expect } from 'bun:test';
const fs = require('fs');
const vm = require('vm');

const { PAGES, scriptHashes, cspOf } = require('./tools/csp-hashes');

// ── Content-Security-Policy of the app's own pages ─────────────────────────────

for (const page of PAGES) {
  const html = fs.readFileSync(`${__dirname}/${page}`, 'utf8');
  const csp = cspOf(html);
  const directive = (name) => (csp || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + ' '));

  test(`${page} has a CSP that loads nothing but its own inline script and styles`, () => {
    expect(csp).not.toBe(null);
    expect(directive('default-src')).toBe("default-src 'none'");
    expect(directive('base-uri')).toBe("base-uri 'none'");
    expect(directive('form-action')).toBe("form-action 'none'");
    expect(directive('script-src')).not.toContain('unsafe');
    expect(directive('script-src')).not.toContain("'self'");
  });

  test(`${page}: the CSP's script hashes match its inline scripts (if not: node tools/csp-hashes.js)`, () => {
    expect(directive('script-src')).toBe('script-src ' + scriptHashes(html).join(' '));
  });

  test(`${page} has no inline event handlers or external scripts (the CSP would block them)`, () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<script'));
  });
}

test('rooms.html escapes the user count it is handed', () => {
  const html = fs.readFileSync(`${__dirname}/rooms.html`, 'utf8');
  expect(html).toContain('${esc(r.count)}');
  expect(html).not.toMatch(/\$\{r\.count\}/);
});

// ── Each preload exposes its API only in its own page ─────────────────────────

const PRELOADS = [
  { file: 'preload.js', api: 'litChat', good: ['https://chat.literotica.com/chat/'],
    bad: ['http://chat.literotica.com/chat/', 'https://chat.literotica.com:8443/', 'https://auth.literotica.com/', 'file:///app/log-viewer.html'] },
  { file: 'log-viewer-preload.js', api: 'logAPI', good: ['file:///app/log-viewer.html', 'file:///C:/Lit%20Chat/app.asar/log-viewer.html'],
    bad: ['https://evil.test/log-viewer.html', 'file:///app/rooms.html', 'https://chat.literotica.com/'] },
  { file: 'rooms-preload.js', api: 'roomsAPI', good: ['file:///app/rooms.html'], bad: ['http://evil.test/', 'file:///app/stories.html'] },
  { file: 'profile-dialog-preload.js', api: 'profileDialog', good: ['file:///app/profile-dialog.html'], bad: ['http://evil.test/profile-dialog.html'] },
  { file: 'stories-preload.js', api: 'storiesAPI', good: ['file:///app/stories.html?q=x&dark=1'], bad: ['https://evil.test/', 'file:///app/rooms.html'] },
];

function exposedIn(file, href) {
  const exposed = [];
  const electron = { contextBridge: { exposeInMainWorld: (k) => exposed.push(k) }, ipcRenderer: {} };
  const stub = new Proxy({}, { get: () => () => {} });
  const req = (m) => (m === 'electron' ? electron : stub);
  vm.runInNewContext(fs.readFileSync(`${__dirname}/${file}`, 'utf8'), { require: req, location: new URL(href), window: {} });
  return exposed;
}

for (const p of PRELOADS) {
  test(`${p.file} exposes ${p.api} in its own page only`, () => {
    for (const href of p.good) expect(exposedIn(p.file, href)).toEqual([p.api]);
    for (const href of p.bad) expect(exposedIn(p.file, href)).toEqual([]);
  });
}

// ── main.js wiring ─────────────────────────────────────────────────────────────

const main = fs.readFileSync(`${__dirname}/main.js`, 'utf8');

test('every local window is guarded', () => {
  for (const page of PAGES) expect(main).toMatch(new RegExp(`guardLocalWindow\\([^)]*file: '${page.replace('.', '\\.')}'`));
});

test('only the Chat Logs window runs its preload unsandboxed (it reads the logs itself)', () => {
  expect((main.match(/sandbox: false/g) || []).length).toBe(1);
  const i = main.indexOf('sandbox: false');
  expect(main.slice(i, i + 200)).toContain('log-viewer-preload.js');
});

test('the IPC handlers behind each local window check who is calling', () => {
  const checks = {
    fromLogViewer: ['logs:deleteMessages', 'logs:deleteGroup', 'watch:set'],
    fromRoomManager: ['rooms:list', 'rooms:join', 'rooms:getFavourites', 'rooms:setFavourite', 'rooms:setAutoJoin', 'rooms:setNotifyJoin', 'rooms:setNotifyMessage'],
    fromStoriesWindow: ['stories:search', 'stories:categories'],
    fromChatPage: ['status:getHidden', 'status:setHidden', 'page:error', 'logs:dmHistory'],
  };
  for (const [check, channels] of Object.entries(checks)) {
    for (const ch of channels) {
      const i = main.indexOf(`ipcMain.${ch === 'rooms:join' || ch === 'page:error' ? 'on' : 'handle'}('${ch}'`);
      expect(i).toBeGreaterThan(-1);
      expect(main.slice(i, i + 300)).toContain(check + '(e)');
    }
  }
});

test('one permission decision for requests, checks and devices, in both sessions', () => {
  expect(main).toContain('setPermissionRequestHandler');
  expect(main).toContain('setPermissionCheckHandler');
  expect(main).toContain('setDevicePermissionHandler');
  expect(main).toMatch(/for \(const s of \[sess, session\.defaultSession\]\)/);
  expect(main).not.toContain('ANY_SITE_PERMISSIONS');
});

test('the modules main.js needs for this are packaged', () => {
  const files = require('./package.json').build.files;
  for (const f of ['origins.js', 'permissions.js', 'local-window.js', 'page-input.js', 'bosh-filter.js']) expect(files).toContain(f);
});
