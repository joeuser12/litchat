const { test, expect } = require('bun:test');
const { OUTSIDE_PARTITION, isChatSite, linkSessionKind, leavesSession } = require('./link-session');

test('literotica.com and its subdomains use the chat session', () => {
  for (const u of ['https://www.literotica.com/s/story', 'https://literotica.com/', 'http://chat.literotica.com/',
                   'https://WWW.LITEROTICA.COM./x'])
    expect([u, linkSessionKind(u)]).toEqual([u, 'chat']);
  for (const u of ['https://example.com/', 'https://literotica.com.evil.example/', 'https://notliterotica.com/',
                   'https://evil.example/?u=https://www.literotica.com/', 'https://literotica.com@evil.example/',
                   'not a url', 'file:///x'])
    expect([u, linkSessionKind(u)]).toEqual([u, 'outside']);
  expect(isChatSite('https://a.b.literotica.com/')).toBe(true);
});

test('a window may not move to the other kind of site', () => {
  expect(leavesSession('chat', 'https://example.com/')).toBe(true);
  expect(leavesSession('chat', 'https://www.literotica.com/x')).toBe(false);
  expect(leavesSession('outside', 'https://www.literotica.com/x')).toBe(true);
  expect(leavesSession('outside', 'https://other.example/')).toBe(false);
  // Non-web schemes are not this check's business.
  expect(leavesSession('chat', 'about:blank')).toBe(false);
  expect(leavesSession('outside', 'mailto:a@b.c')).toBe(false);
});

test('the outside session is not persisted', () => {
  expect(OUTSIDE_PARTITION.startsWith('persist:')).toBe(false);
});
