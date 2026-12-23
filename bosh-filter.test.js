import { test, expect } from 'bun:test';

const { isBoshRequest, isLiteroticaUrl } = require('./bosh-filter');

const BOSH = 'https://literotica.com/newchat/http-bind/';

test('the chat\'s BOSH POST is accepted, by XHR or fetch', () => {
  expect(isBoshRequest({ url: BOSH, method: 'POST', type: 'XHR' })).toBe(true);
  expect(isBoshRequest({ url: BOSH, method: 'POST', type: 'Fetch' })).toBe(true);
});

test('the path is not pinned: the site has moved its BOSH endpoint before', () => {
  expect(isBoshRequest({ url: 'https://literotica.com/netchat/http-bind/', method: 'POST', type: 'XHR' })).toBe(true);
  expect(isBoshRequest({ url: 'https://chat.literotica.com/bosh', method: 'POST', type: 'XHR' })).toBe(true);
});

test('a file the page merely displays is never BOSH, whatever host serves it', () => {
  // An image linked in a private message, served by the sender.
  expect(isBoshRequest({ url: 'https://example.com/pic.jpg', method: 'GET', type: 'Image' })).toBe(false);
  // The same kinds of request to Literotica itself.
  for (const type of ['Image', 'Media', 'Document', 'Stylesheet', 'Script', 'Font', 'Ping', 'Preflight', 'Other']) {
    expect(isBoshRequest({ url: BOSH, method: 'GET', type })).toBe(false);
    expect(isBoshRequest({ url: BOSH, method: 'POST', type })).toBe(false);
  }
});

test('script requests to other servers are not BOSH', () => {
  expect(isBoshRequest({ url: 'https://example.com/newchat/http-bind/', method: 'POST', type: 'XHR' })).toBe(false);
  expect(isBoshRequest({ url: 'https://example.com/newchat/http-bind/', method: 'POST', type: 'Fetch' })).toBe(false);
});

test('only a POST counts', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'post', undefined]) {
    expect(isBoshRequest({ url: BOSH, method, type: 'XHR' })).toBe(false);
  }
});

test('a request with no resource type is not accepted', () => {
  expect(isBoshRequest({ url: BOSH, method: 'POST' })).toBe(false);
  expect(isBoshRequest({ url: BOSH, method: 'POST', type: '' })).toBe(false);
  expect(isBoshRequest({ url: BOSH, method: 'POST', type: 'xhr' })).toBe(false);
  expect(isBoshRequest()).toBe(false);
});

test('isLiteroticaUrl: literotica.com and its subdomains, https only', () => {
  expect(isLiteroticaUrl('https://literotica.com/')).toBe(true);
  expect(isLiteroticaUrl('https://chat.literotica.com/chat')).toBe(true);
  expect(isLiteroticaUrl('https://a.b.literotica.com:8443/x?y#z')).toBe(true);
  expect(isLiteroticaUrl('HTTPS://LITEROTICA.COM/')).toBe(true);
  expect(isLiteroticaUrl('http://literotica.com/')).toBe(false);
  expect(isLiteroticaUrl('wss://literotica.com/')).toBe(false);
});

test('isLiteroticaUrl: look-alike hosts are refused', () => {
  for (const url of [
    'https://literotica.com.example.com/',
    'https://notliterotica.com/',
    'https://example.com/literotica.com',
    'https://example.com/?h=literotica.com',
    'https://literotica.com@example.com/',
    'https://literotica.com:pw@example.com/',
    'https://example.com#.literotica.com',
    'https://literotica.co/',
  ]) expect(isLiteroticaUrl(url)).toBe(false);
});

test('isLiteroticaUrl: anything that is not a URL is refused', () => {
  for (const url of ['', 'literotica.com', '//literotica.com/', null, undefined, 42, {}]) {
    expect(isLiteroticaUrl(url)).toBe(false);
  }
});
