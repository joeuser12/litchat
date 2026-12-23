import { test, expect } from 'bun:test';

const { isPermissionAllowed, NEVER, ANY_SITE, LITEROTICA } = require('./permissions');

const CHAT = 'https://chat.literotica.com/chat/';
const OTHER = 'https://example.test/page';
const LOCAL = 'file:///app/log-viewer.html';

test('display-capture (screen sharing, requestable from Electron 45) is refused everywhere', () => {
  for (const url of [CHAT, 'https://literotica.com/', OTHER, LOCAL, undefined])
    expect(isPermissionAllowed('display-capture', url)).toBe(false);
  expect(NEVER.has('display-capture')).toBe(true);
});

test('notifications, camera/microphone and launching apps are refused, the chat included', () => {
  for (const p of ['notifications', 'media', 'openExternal']) {
    expect(isPermissionAllowed(p, CHAT)).toBe(false);
    expect(isPermissionAllowed(p, OTHER)).toBe(false);
  }
});

test('permissions the chat used to get just for being on literotica.com are now refused', () => {
  for (const p of ['geolocation', 'midi', 'midiSysex', 'mediaKeySystem', 'idle-detection',
    'window-management', 'storage-access', 'top-level-storage-access', 'speaker-selection',
    'keyboardLock', 'fileSystem', 'hid', 'serial', 'usb', 'unknown', 'some-future-permission'])
    expect(isPermissionAllowed(p, CHAT)).toBe(false);
});

test('fullscreen, clipboard writes and pointer lock are allowed for any page, as before', () => {
  for (const p of ['fullscreen', 'clipboard-sanitized-write', 'pointerLock']) {
    expect(isPermissionAllowed(p, CHAT)).toBe(true);
    expect(isPermissionAllowed(p, OTHER)).toBe(true);
    expect(isPermissionAllowed(p, LOCAL)).toBe(true);
  }
});

test('clipboard reading only for Literotica over https', () => {
  expect(isPermissionAllowed('clipboard-read', CHAT)).toBe(true);
  expect(isPermissionAllowed('clipboard-read', 'https://chat.literotica.com')).toBe(true);   // an origin, as checks pass it
  expect(isPermissionAllowed('clipboard-read', 'http://chat.literotica.com/chat/')).toBe(false);
  expect(isPermissionAllowed('clipboard-read', 'https://literotica.com.evil.test/')).toBe(false);
  expect(isPermissionAllowed('clipboard-read', OTHER)).toBe(false);
  expect(isPermissionAllowed('clipboard-read', LOCAL)).toBe(false);
  expect(isPermissionAllowed('clipboard-read', undefined)).toBe(false);
});

test('nothing is both always refused and allowed', () => {
  for (const p of [...ANY_SITE, ...LITEROTICA]) expect(NEVER.has(p)).toBe(false);
});
