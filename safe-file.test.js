const { test, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeFileAtomic, writeFileAtomicAsync, readJsonFile, damagedFiles } = require('./safe-file');
const { loadIgnoreList, saveIgnoreList, addTo } = require('./ignore');
const { loadWatchList, saveWatchList } = require('./watch');
const { loadCaps, saveCaps, recordCap } = require('./caps');
const { loadNotes } = require('./notes');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lit-safe-file-'));
const leftovers = dir => fs.readdirSync(dir).filter(f => f.endsWith('.tmp'));
const backups = dir => fs.readdirSync(dir).filter(f => f.includes('.corrupt-'));

test('writeFileAtomic replaces the file and leaves no temp file behind', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.json');
  writeFileAtomic(file, 'one');
  writeFileAtomic(file, 'two');
  expect(fs.readFileSync(file, 'utf8')).toBe('two');
  await writeFileAtomicAsync(file, 'three');
  expect(fs.readFileSync(file, 'utf8')).toBe('three');
  expect(leftovers(dir)).toEqual([]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a failed write keeps the old file and cleans up its temp file', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.json');
  writeFileAtomic(file, 'old');
  // Renaming a file over a directory fails, after the temp file was written.
  const blocker = path.join(dir, 'dir.json');
  fs.mkdirSync(blocker);
  fs.writeFileSync(path.join(blocker, 'x'), '');
  expect(() => writeFileAtomic(blocker, 'new')).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('old');
  expect(leftovers(dir)).toEqual([]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('concurrent saves use different temp files', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.json');
  const seen = new Set();
  const realOpen = fs.openSync;
  fs.openSync = (p, ...rest) => { if (String(p).endsWith('.tmp')) seen.add(p); return realOpen(p, ...rest); };
  try { for (let i = 0; i < 5; i++) writeFileAtomic(file, String(i)); }
  finally { fs.openSync = realOpen; }
  expect(seen.size).toBe(5);
  for (const p of seen) expect(p).toContain(`.${process.pid}-`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readJsonFile: missing is null with no fuss; damaged is kept aside and recorded once', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'list.json');
  const before = damagedFiles.length;
  expect(readJsonFile(file)).toBe(null);
  expect(damagedFiles.length).toBe(before);
  expect(backups(dir)).toEqual([]);

  fs.writeFileSync(file, '["half a li');
  expect(readJsonFile(file)).toBe(null);
  expect(readJsonFile(file)).toBe(null);           // read again: no second copy, no second report
  expect(backups(dir).length).toBe(1);
  expect(fs.readFileSync(path.join(dir, backups(dir)[0]), 'utf8')).toBe('["half a li');
  expect(damagedFiles.length).toBe(before + 1);
  expect(damagedFiles[damagedFiles.length - 1].file).toBe(file);

  // Valid JSON of the wrong shape counts as damaged when a check is given.
  fs.writeFileSync(file, '{"a":1}');
  fs.utimesSync(file, new Date(2020, 0, 1), new Date(2020, 0, 1));
  expect(readJsonFile(file, Array.isArray)).toBe(null);
  expect(backups(dir).length).toBe(2);
  expect(readJsonFile(file)).toEqual({ a: 1 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a damaged ignore list is kept aside, so saving afterwards does not lose it', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'ignorelist.json');
  fs.writeFileSync(file, '["Alice", "Bo');               // a save cut off half-way
  const map = loadIgnoreList(file);
  expect(map.size).toBe(0);
  addTo(map, 'Carol');
  saveIgnoreList(map, file);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(['Carol']);
  expect(backups(dir).map(b => fs.readFileSync(path.join(dir, b), 'utf8'))).toEqual(['["Alice", "Bo']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('watch list, peer list and notes: missing → empty, damaged → empty plus a copy', () => {
  const dir = tmpDir();
  const w = path.join(dir, 'watchlist.json'), c = path.join(dir, 'peercaps.json'), n = path.join(dir, 'notes.json');
  expect(loadWatchList(w).size).toBe(0);
  expect(loadCaps(c).size).toBe(0);
  expect(loadNotes(n)).toEqual({});
  expect(backups(dir)).toEqual([]);

  saveWatchList(new Set(['alice', 'bob']), w);
  expect([...loadWatchList(w)]).toEqual(['alice', 'bob']);
  const caps = new Map();
  recordCap(caps, 'Alice', 1);
  saveCaps(caps, c);
  expect([...loadCaps(c).keys()]).toEqual(['alice']);

  fs.writeFileSync(w, '');                                 // emptied by a crash
  fs.writeFileSync(c, '[{"name":');
  fs.writeFileSync(n, '["not", "an", "object"]');
  expect(loadWatchList(w).size).toBe(0);
  expect(loadCaps(c).size).toBe(0);
  expect(loadNotes(n)).toEqual({});
  expect(backups(dir).length).toBe(3);
  expect(leftovers(dir)).toEqual([]);
  fs.rmSync(dir, { recursive: true, force: true });
});
