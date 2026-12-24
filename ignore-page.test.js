const { test, expect } = require('bun:test');
const { logSenderNick } = require('./ignore-page');

test('a received message from a room occupant is keyed by its resource', () => {
  expect(logSenderNick({ direction: 'received', from: 'lounge@conference.example.com/DanaK ' })).toBe('danak');
});

test('a received message from a bare JID is keyed by its unescaped node', () => {
  expect(logSenderNick({ direction: 'received', from: 'dana\\20t@example.com' })).toBe('dana t');
  expect(logSenderNick({ direction: 'received', from: 'a\\5c20b@example.com' })).toBe('a\\20b');
  expect(logSenderNick({ direction: 'received', from: 'Dana' })).toBe('dana');
});

test('messages the user sent have no sender to ignore', () => {
  expect(logSenderNick({ direction: 'sent', from: 'lounge@conference.example.com/Dana' })).toBe('');
});

test('missing data gives an empty key', () => {
  expect(logSenderNick(null)).toBe('');
  expect(logSenderNick({ direction: 'received' })).toBe('');
});

test('self-contained, so it can be injected with toString()', () => {
  const page = new Function(logSenderNick.toString() + '; return logSenderNick;')();
  expect(page({ direction: 'received', from: 'x@y/Bob' })).toBe('bob');
});
