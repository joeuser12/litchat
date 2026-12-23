const { test, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  autoloadMode, peerKey, loadWrittenTo, saveWrittenTo, autoReplyTracker,
  recordSent, recordFromHistory, autoloadAllowed,
} = require('./written-to');

const sent = (to, body = 'hi', type = 'chat') => ({ direction: 'sent', type, to, body });

test('peerKey names the partner the way the chat page does', () => {
  expect(peerKey('lobby@conference.example/Some_User')).toBe('some_user');
  expect(peerKey('Some_User@example')).toBe('some_user');
  expect(peerKey('Some_User')).toBe('some_user');
  expect(peerKey(null)).toBe('');
});

test('sent private messages add their recipient, once', () => {
  const set = new Set();
  expect(recordSent(set, [sent('Ann@x'), sent('room@conference.x/Bob'), sent('ann@x')])).toEqual(['ann', 'bob']);
  expect(recordSent(set, [sent('ann@x')])).toEqual([]);
  // Room messages, received messages and bodyless stanzas don't count.
  expect(recordSent(set, [
    sent('room@conference.x', 'hello all', 'groupchat'),
    { direction: 'received', type: 'chat', from: 'eve@x', to: 'me@x', body: 'hey' },
    sent('carl@x', ''),
  ])).toEqual([]);
  expect([...set].sort()).toEqual(['ann', 'bob']);
});

test('the away reply does not make a stranger known', () => {
  const set = new Set();
  const auto = autoReplyTracker();
  auto.note('Eve@x', "I'm away", 1000);
  const isAuto = m => auto.take(m.to, m.body, 2000);
  expect(recordSent(set, [sent('eve@x', "I'm away")], isAuto)).toEqual([]);
  // Each noted reply is used up once: the user typing the same words later counts.
  expect(recordSent(set, [sent('eve@x', "I'm away")], isAuto)).toEqual(['eve']);
  // Notes expire.
  auto.note('zed@x', 'brb', 0);
  expect(auto.take('zed@x', 'brb', 10 * 60_000)).toBe(false);
});

test('history counts only if the user wrote in it', () => {
  const set = new Set();
  const theirs = { direction: 'received', type: 'chat', body: 'hi' };
  expect(recordFromHistory(set, 'Eve', [theirs], "I'm away")).toBe(false);
  expect(recordFromHistory(set, 'Eve', [theirs, sent('eve@x', "I'm away")], "I'm away")).toBe(false);
  expect(recordFromHistory(set, 'Eve', [theirs, sent('eve@x', 'hello')], "I'm away")).toBe(true);
  expect(set.has('eve')).toBe(true);
  expect(recordFromHistory(set, 'eve', [sent('eve@x', 'again')], '')).toBe(false); // already known
});

test('the three modes', () => {
  const set = new Set(['ann']);
  expect(autoloadAllowed('always', set, 'stranger')).toBe(true);
  expect(autoloadAllowed('never', set, 'ann')).toBe(false);
  expect(autoloadAllowed('known', set, 'Ann')).toBe(true);
  expect(autoloadAllowed('known', set, 'stranger')).toBe(false);
  expect(autoloadAllowed(undefined, set, 'stranger')).toBe(false);   // default is 'known'
  expect(autoloadAllowed('bogus', set, 'ann')).toBe(true);
  expect(autoloadAllowed('known', set, '')).toBe(false);
  expect(autoloadMode('never')).toBe('never');
  expect(autoloadMode(42)).toBe('known');
});

test('save/load round trip; missing or corrupt file is an empty set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-written-'));
  const file = path.join(dir, 'sub', 'written-to.json');
  expect(loadWrittenTo(file).size).toBe(0);
  saveWrittenTo(new Set(['zed', 'ann']), file);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(['ann', 'zed']);
  expect([...loadWrittenTo(file)].sort()).toEqual(['ann', 'zed']);
  fs.writeFileSync(file, '{not json');
  expect(loadWrittenTo(file).size).toBe(0);
  fs.writeFileSync(file, '{"a":1}');
  expect(loadWrittenTo(file).size).toBe(0);
  fs.rmSync(dir, { recursive: true, force: true });
});
