import { test, expect } from 'bun:test';
const fs = require('fs');

const { CHAT_ORIGIN, hasOrigin, isChatUrl, isLiteroticaUrl } = require('./origins');

test('the chat page counts as the chat', () => {
  expect(isChatUrl('https://chat.literotica.com')).toBe(true);
  expect(isChatUrl('https://chat.literotica.com/chat/?room=lobby#x')).toBe(true);
  expect(isChatUrl('https://CHAT.literotica.com/')).toBe(true);
});

test('http, another port or another host is not the chat', () => {
  expect(isChatUrl('http://chat.literotica.com/chat/')).toBe(false);
  expect(isChatUrl('https://chat.literotica.com:8443/chat/')).toBe(false);
  expect(isChatUrl('https://chat.literotica.com.evil.test/')).toBe(false);
  expect(isChatUrl('https://evil.test/?chat.literotica.com')).toBe(false);
  expect(isChatUrl('wss://chat.literotica.com/')).toBe(false);
  expect(isChatUrl('not a url')).toBe(false);
  expect(isChatUrl(undefined)).toBe(false);
});

test('hasOrigin compares scheme, host and port', () => {
  expect(hasOrigin('https://auth.literotica.com/login', 'https://auth.literotica.com')).toBe(true);
  expect(hasOrigin('http://auth.literotica.com/login', 'https://auth.literotica.com')).toBe(false);
  expect(hasOrigin('https://auth.literotica.com:444/', 'https://auth.literotica.com')).toBe(false);
});

test('isLiteroticaUrl is the https-only one from bosh-filter', () => {
  expect(isLiteroticaUrl('https://www.literotica.com/')).toBe(true);
  expect(isLiteroticaUrl('http://www.literotica.com/')).toBe(false);
});

test('preload.js gates the bridge on the same origin, compared whole', () => {
  const src = fs.readFileSync(__dirname + '/preload.js', 'utf8');
  expect(src).toContain(`location.origin === '${CHAT_ORIGIN}'`);
  expect(src).not.toContain('location.hostname');
});

test('main.js decides "is this the chat" through origins.js, not by hostname', () => {
  const src = fs.readFileSync(__dirname + '/main.js', 'utf8');
  expect(src).not.toMatch(/hostname === '(chat|auth|www)\.literotica\.com'/);
});
