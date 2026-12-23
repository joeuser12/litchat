import { test, expect } from 'bun:test';

const { MAX_HIDDEN_ROOMS, isRoomJid, sanitizePageError, createRateLimiter } = require('./page-input');

test('room JIDs are accepted', () => {
  expect(isRoomJid('lobby@conference.newchat.literotica.com')).toBe(true);
  expect(isRoomJid('Some_Room-2@conference.newchat.literotica.com')).toBe(true);
  expect(MAX_HIDDEN_ROOMS).toBeGreaterThan(50);
});

test('anything else is not a room JID', () => {
  for (const j of [undefined, null, 1, {}, '', 'lobby', '@x', 'a@b/c', 'a b@c', '__proto__',
    'a@b c', '<x>@y', 'x@' + 'y'.repeat(300)])
    expect(isRoomJid(j)).toBe(false);
});

test('a real report from the stanza guard passes through unchanged', () => {
  const info = { what: 'stanza handler threw; kept it registered', error: 'boom', stack: 'Error: boom\n    at x (y:1:2)',
    stanza: { name: 'message', type: 'groupchat', from: 'lobby@conference.x/alice' }, handler: 'function () {}' };
  expect(sanitizePageError(info)).toEqual(info);
  expect(sanitizePageError({ what: 'nav buttons not added', error: 'https://chat.literotica.com/', header: false }))
    .toEqual({ what: 'nav buttons not added', error: 'https://chat.literotica.com/', header: false });
});

test('long fields are cut short', () => {
  const out = sanitizePageError({ what: 'w'.repeat(5000), stack: 's'.repeat(10000), stanza: { from: 'f'.repeat(1000) } });
  expect(out.what.length).toBeLessThanOrEqual(1001);
  expect(out.stack.length).toBeLessThanOrEqual(4001);
  expect(out.stanza.from.length).toBeLessThanOrEqual(301);
});

test('control characters are replaced; newlines and tabs stay', () => {
  const out = sanitizePageError({ what: 'a\u001b[31mred\r\u0000\u2028b', stack: 'l1\n\tl2' });
  expect(out.what).toBe('a\uFFFD[31mred\uFFFD\uFFFD\uFFFDb');
  expect(out.stack).toBe('l1\n\tl2');
});

test('the number of fields and the nesting are bounded', () => {
  const many = { what: 'x' };
  for (let i = 0; i < 100; i++) many['k' + i] = i;
  expect(Object.keys(sanitizePageError(many)).length).toBeLessThanOrEqual(12);
  const deep = sanitizePageError({ what: 'x', stanza: { a: { b: 1 }, c: [1] }, list: [1, 2] });
  expect(deep).toEqual({ what: 'x', stanza: {} });
});

test('fields the log line writes itself cannot be overwritten, odd keys are dropped', () => {
  const out = sanitizePageError({ what: 'x', at: '1999', version: '0.0.0', repeatsInLastMinute: 5, 'bad key': 1, ['k'.repeat(40)]: 1 });
  expect(out).toEqual({ what: 'x' });
});

test('not an object is no report; a missing what becomes a string', () => {
  for (const v of [null, undefined, 'x', 1, [1]]) expect(sanitizePageError(v)).toBe(null);
  expect(sanitizePageError({ error: 'e' })).toEqual({ error: 'e', what: '' });
  expect(sanitizePageError({ get what() { throw new Error('no'); } })).toBe(null);
});

test('the rate limiter allows a burst up to the limit per window', () => {
  let t = 0;
  const allow = createRateLimiter(3, 1000, () => t);
  expect([allow(), allow(), allow(), allow()]).toEqual([true, true, true, false]);
  t = 999; expect(allow()).toBe(false);
  t = 1000; expect(allow()).toBe(true);
});
