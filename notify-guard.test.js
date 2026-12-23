import { test, expect } from "bun:test";
const N = require('./notify-guard');

test("notify-send body: markup characters are escaped", () => {
  expect(N.markupBody("a <b>bold</b> & <a href='x'>link</a> &amp;")).toBe(
    "a &lt;b&gt;bold&lt;/b&gt; &amp; &lt;a href='x'&gt;link&lt;/a&gt; &amp;amp;");
  expect(N.markupBody(undefined)).toBe('');
});

test("notify-send title: plain text with no markup characters left", () => {
  const t = N.plainTitle('DM from <i>x</i> & co');
  expect(t).not.toMatch(/[<>&]/);
  expect(t).toBe('DM from \u2039i\u203Ax\u2039/i\u203A \uFF06 co');
});

test("private-message notifications: a burst is cut and folded into a summary", () => {
  const L = N.createNotifyLimiter();
  let shown = 0;
  for (let i = 0; i < 50; i++) if (N.takeNotification(L, 'nick' + (i % 7), 1000 + i)) shown++;
  expect(shown).toBe(L.max);
  const s = N.foldedSummary(L, 2000);
  expect(s.count).toBe(50 - L.max);
  expect(s.names.length).toBe(7);
  expect(N.foldedSummary(L, 2000)).toBeNull();
  // The summary takes a slot of its own; a new window shows messages again.
  expect(N.takeNotification(L, 'a', 2000)).toBe(false);
  expect(N.takeNotification(L, 'a', 1000 + L.windowMs + 10)).toBe(true);
});

test("the summary remembers a bounded number of names", () => {
  const L = N.createNotifyLimiter();
  for (let i = 0; i < 10_000; i++) N.takeNotification(L, 'n' + i, 0);
  expect(L.names.length).toBe(N.MAX_NAMES);
  const s = N.foldedSummary(L, 0);
  expect(s.count).toBe(10_000 - L.max);
  expect(s.more).toBe(true);
  expect(N.summaryNotification(s)).toEqual({
    title: 'More private messages',
    body: `${10_000 - L.max} more from n${L.max}, n${L.max + 1}, n${L.max + 2} and others`,
  });
  expect(N.summaryNotification({ count: 1, names: ['ann'], more: false }).body).toBe('1 more from ann');
  expect(N.summaryNotification({ count: 5, names: ['a', 'b', 'c', 'd', 'e'], more: false }).body)
    .toBe('5 more from a, b, c and 2 others');
});
