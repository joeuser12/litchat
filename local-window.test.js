import { test, expect } from 'bun:test';

const { isOwnPage, guardLocalWindow, isFromLocalPage } = require('./local-window');

const PAGE = 'file:///opt/app/resources/app.asar/log-viewer.html';

test('isOwnPage matches the local file only', () => {
  expect(isOwnPage(PAGE, 'log-viewer.html')).toBe(true);
  expect(isOwnPage(PAGE + '?dark=1#x', 'log-viewer.html')).toBe(true);
  expect(isOwnPage('file:///C:/Program%20Files/Lit%20Chat/resources/app.asar/stories.html?q=a', 'stories.html')).toBe(true);
  expect(isOwnPage('file:///opt/app/rooms.html', 'log-viewer.html')).toBe(false);
  expect(isOwnPage('file:///opt/app/not-log-viewer.html', 'log-viewer.html')).toBe(false);
  expect(isOwnPage('https://evil.test/log-viewer.html', 'log-viewer.html')).toBe(false);
  expect(isOwnPage('http://127.0.0.1/x/log-viewer.html', 'log-viewer.html')).toBe(false);
  expect(isOwnPage('garbage', 'log-viewer.html')).toBe(false);
});

function fakeContents() {
  const handlers = {};
  return {
    handlers,
    openHandler: null,
    on(name, fn) { (handlers[name] ||= []).push(fn); },
    setWindowOpenHandler(fn) { this.openHandler = fn; },
    emit(name, ev) { for (const fn of handlers[name] || []) fn(ev); return ev; },
  };
}
const navEvent = (url, extra = {}) => ({ url, isMainFrame: true, initiator: null, prevented: false, preventDefault() { this.prevented = true; }, ...extra });

test('navigating away is refused; a dropped link (no initiator) is not opened anywhere', () => {
  const wc = fakeContents(); const opened = [];
  guardLocalWindow(wc, { file: 'log-viewer.html', openLink: u => opened.push(u) });
  expect(wc.emit('will-frame-navigate', navEvent('https://evil.test/')).prevented).toBe(true);
  expect(wc.emit('will-frame-navigate', navEvent('file:///etc/passwd')).prevented).toBe(true);
  expect(opened).toEqual([]);
});

test('a link clicked in the page itself opens through openLink, the window stays', () => {
  const wc = fakeContents(); const opened = [];
  guardLocalWindow(wc, { file: 'stories.html', openLink: u => opened.push(u) });
  const ev = wc.emit('will-frame-navigate', navEvent('https://example.test/a', { initiator: { url: 'file:///app/stories.html?q=x' } }));
  expect(ev.prevented).toBe(true);
  expect(opened).toEqual(['https://example.test/a']);
  wc.emit('will-frame-navigate', navEvent('javascript:alert(1)', { initiator: { url: 'file:///app/stories.html' } }));
  wc.emit('will-frame-navigate', navEvent('https://example.test/frame', { isMainFrame: false, initiator: { url: 'file:///app/stories.html' } }));
  expect(opened).toEqual(['https://example.test/a']);
});

test('reloading its own page is allowed', () => {
  const wc = fakeContents();
  guardLocalWindow(wc, { file: 'rooms.html' });
  expect(wc.emit('will-frame-navigate', navEvent('file:///app/rooms.html')).prevented).toBe(false);
});

test('redirects away are refused', () => {
  const wc = fakeContents();
  guardLocalWindow(wc, { file: 'rooms.html' });
  expect(wc.emit('will-redirect', navEvent('https://evil.test/')).prevented).toBe(true);
});

test('new windows are always denied; web links go to openLink, other schemes nowhere', () => {
  const wc = fakeContents(); const opened = [];
  guardLocalWindow(wc, { file: 'log-viewer.html', openLink: u => opened.push(u) });
  expect(wc.openHandler({ url: 'https://example.test/' })).toEqual({ action: 'deny' });
  expect(wc.openHandler({ url: 'file:///etc/passwd' })).toEqual({ action: 'deny' });
  expect(wc.openHandler({ url: 'javascript:1' })).toEqual({ action: 'deny' });
  expect(opened).toEqual(['https://example.test/']);
  const plain = fakeContents();
  guardLocalWindow(plain, { file: 'rooms.html' });
  expect(plain.openHandler({ url: 'https://example.test/' })).toEqual({ action: 'deny' });
});

test('webviews are refused unless the window says it vets them itself', () => {
  const wc = fakeContents();
  guardLocalWindow(wc, { file: 'rooms.html' });
  expect(wc.emit('will-attach-webview', navEvent('')).prevented).toBe(true);
  const stories = fakeContents();
  guardLocalWindow(stories, { file: 'stories.html', webviews: true });
  expect(stories.handlers['will-attach-webview']).toBeUndefined();
});

test('isFromLocalPage: only the window\'s own main frame, on its own page', () => {
  const mainFrame = { url: PAGE };
  const wc = { mainFrame, isDestroyed: () => false };
  expect(isFromLocalPage({ sender: wc, senderFrame: mainFrame }, wc, 'log-viewer.html')).toBe(true);
  expect(isFromLocalPage({ sender: { mainFrame }, senderFrame: mainFrame }, wc, 'log-viewer.html')).toBe(false);
  expect(isFromLocalPage({ sender: wc, senderFrame: { url: PAGE } }, wc, 'log-viewer.html')).toBe(false);
  const away = { url: 'https://evil.test/' };
  const wc2 = { mainFrame: away, isDestroyed: () => false };
  expect(isFromLocalPage({ sender: wc2, senderFrame: away }, wc2, 'log-viewer.html')).toBe(false);
  expect(isFromLocalPage({ sender: wc, senderFrame: null }, wc, 'log-viewer.html')).toBe(false);
  expect(isFromLocalPage({ sender: wc, senderFrame: mainFrame }, null, 'log-viewer.html')).toBe(false);
  expect(isFromLocalPage({ sender: wc, senderFrame: mainFrame }, { ...wc, isDestroyed: () => true }, 'log-viewer.html')).toBe(false);
});
