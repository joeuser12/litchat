import { test, expect } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

const {
  STALE_MS, updateMode, pidAlive, lockIsFree, acquireLock, releaseLock,
  compareVersions, shouldAnnounce, loadAnnounced, saveAnnounced,
  shouldRecordError, relaunchOptions,
} = require('./updater-policy');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'updater-policy-'));
}

test('updateMode: auto for installed Windows and Linux, notify for macOS and portable', () => {
  expect(updateMode({ isPackaged: false, platform: 'win32', isPortable: false })).toBe('none');
  expect(updateMode({ isPackaged: true,  platform: 'win32', isPortable: false })).toBe('auto');
  expect(updateMode({ isPackaged: true,  platform: 'linux', isPortable: false })).toBe('auto');
  expect(updateMode({ isPackaged: true,  platform: 'win32', isPortable: true  })).toBe('notify');
  expect(updateMode({ isPackaged: true,  platform: 'darwin', isPortable: false })).toBe('notify');
});

test('pidAlive is true for this process and false for a pid that cannot exist', () => {
  expect(pidAlive(process.pid)).toBe(true);
  expect(pidAlive(2 ** 22 + 12345)).toBe(false);
});

test('lockIsFree: a live, fresh holder keeps the lock', () => {
  const now = 1_000_000_000;
  const alive = () => true, dead = () => false;
  expect(lockIsFree(null, { pid: 1, now, isAlive: alive })).toBe(true);
  expect(lockIsFree({ pid: 2, at: now - 1000 }, { pid: 1, now, isAlive: alive })).toBe(false);
  expect(lockIsFree({ pid: 1, at: now - 1000 }, { pid: 1, now, isAlive: alive })).toBe(true);
  expect(lockIsFree({ pid: 2, at: now - 1000 }, { pid: 1, now, isAlive: dead })).toBe(true);
  expect(lockIsFree({ pid: 2, at: now - STALE_MS - 1 }, { pid: 1, now, isAlive: alive })).toBe(true);
  expect(lockIsFree({ pid: 2, at: now + STALE_MS + 1 }, { pid: 1, now, isAlive: alive })).toBe(true);
});

test('acquireLock: only one of two live processes holds the lock', () => {
  const file = path.join(tmpDir(), 'updater.lock');
  const alive = () => true;
  expect(acquireLock(file, { pid: 101, now: 1000, isAlive: alive })).toBe(true);
  expect(acquireLock(file, { pid: 202, now: 2000, isAlive: alive })).toBe(false);
  // the holder refreshes
  expect(acquireLock(file, { pid: 101, now: 3000, isAlive: alive })).toBe(true);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ pid: 101, at: 3000 });
});

test('acquireLock: a dead holder is taken over at once', () => {
  const file = path.join(tmpDir(), 'updater.lock');
  expect(acquireLock(file, { pid: 101, now: 1000, isAlive: () => true })).toBe(true);
  expect(acquireLock(file, { pid: 202, now: 2000, isAlive: pid => pid !== 101 })).toBe(true);
  // and the old holder, if it comes back, has lost it
  expect(acquireLock(file, { pid: 101, now: 2500, isAlive: () => true })).toBe(false);
});

test('acquireLock: a holder that stopped refreshing is taken over after STALE_MS', () => {
  const file = path.join(tmpDir(), 'updater.lock');
  const alive = () => true;
  expect(acquireLock(file, { pid: 101, now: 0, isAlive: alive })).toBe(true);
  expect(acquireLock(file, { pid: 202, now: STALE_MS, isAlive: alive })).toBe(false);
  expect(acquireLock(file, { pid: 202, now: STALE_MS + 1, isAlive: alive })).toBe(true);
});

test('acquireLock: garbage in the lock file does not block anyone', () => {
  const file = path.join(tmpDir(), 'updater.lock');
  fs.writeFileSync(file, 'not json');
  expect(acquireLock(file, { pid: 101, now: 1, isAlive: () => true })).toBe(true);
});

test('acquireLock: an unwritable folder falls back to updating', () => {
  const file = path.join(tmpDir(), 'missing-subdir', 'updater.lock');
  expect(acquireLock(file, { pid: 101, now: 1, isAlive: () => true })).toBe(true);
});

test('releaseLock removes only our own lock', () => {
  const file = path.join(tmpDir(), 'updater.lock');
  acquireLock(file, { pid: 101, now: 1, isAlive: () => true });
  releaseLock(file, { pid: 202 });
  expect(fs.existsSync(file)).toBe(true);
  releaseLock(file, { pid: 101 });
  expect(fs.existsSync(file)).toBe(false);
  releaseLock(file, { pid: 101 });   // no throw when already gone
});

test('compareVersions orders x.y.z numerically, pre-releases first', () => {
  expect(compareVersions('0.9.10', '0.9.9')).toBe(1);
  expect(compareVersions('v1.0.0', '1.0.0')).toBe(0);
  expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(-1);
  expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBe(1);
  expect(compareVersions('0.9.37', '0.10.0')).toBe(-1);
  expect(compareVersions('junk', '1.0.0')).toBe(-1);
});

test('shouldAnnounce: once per newer version', () => {
  expect(shouldAnnounce({ latest: '0.9.38', current: '0.9.37', announced: null })).toBe(true);
  expect(shouldAnnounce({ latest: '0.9.38', current: '0.9.37', announced: '0.9.38' })).toBe(false);
  expect(shouldAnnounce({ latest: '0.9.39', current: '0.9.37', announced: '0.9.38' })).toBe(true);
  expect(shouldAnnounce({ latest: '0.9.37', current: '0.9.37', announced: null })).toBe(false);
  expect(shouldAnnounce({ latest: '0.9.36', current: '0.9.37', announced: null })).toBe(false);
  expect(shouldAnnounce({ latest: null, current: '0.9.37', announced: null })).toBe(false);
});

test('announced version round-trips through its file, and a bad file reads as none', () => {
  const file = path.join(tmpDir(), 'update-notice.json');
  expect(loadAnnounced(file)).toBe(null);
  saveAnnounced(file, '0.9.38');
  expect(loadAnnounced(file)).toBe('0.9.38');
  fs.writeFileSync(file, '{');
  expect(loadAnnounced(file)).toBe(null);
});

test('shouldRecordError: each message once a day', () => {
  const seen = new Map();
  expect(shouldRecordError(seen, 'net::ERR_INTERNET_DISCONNECTED', 0)).toBe(true);
  expect(shouldRecordError(seen, 'net::ERR_INTERNET_DISCONNECTED', 1000)).toBe(false);
  expect(shouldRecordError(seen, 'HttpError: 404', 1000)).toBe(true);
  expect(shouldRecordError(seen, 'net::ERR_INTERNET_DISCONNECTED', 24 * 3600 * 1000)).toBe(true);
});

test('relaunchOptions leaves non-AppImage runs alone', () => {
  const env = {};
  expect(relaunchOptions(undefined, { platform: 'linux', env, argv: ['/opt/x'] })).toBe(undefined);
  const opts = { args: ['--profile', 'b'] };
  expect(relaunchOptions(opts, { platform: 'linux', env, argv: [] })).toBe(opts);
  expect(relaunchOptions(opts, { platform: 'win32', env: { APPIMAGE: '/x' }, argv: [] })).toBe(opts);
});

test('relaunchOptions starts the AppImage file and keeps the arguments', () => {
  const env = { APPIMAGE: '/opt/apps/LitChat-linux.AppImage' };
  const argv = ['/tmp/.mount_LitChaXYZ/lit-chat', '--profile', 'a'];
  expect(relaunchOptions(undefined, { platform: 'linux', env, argv }))
    .toEqual({ args: ['--profile', 'a'], execPath: env.APPIMAGE });
  expect(relaunchOptions({ args: ['--profile', 'b'] }, { platform: 'linux', env, argv }))
    .toEqual({ args: ['--profile', 'b'], execPath: env.APPIMAGE });
});
