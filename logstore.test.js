import { test, expect, beforeAll, afterAll } from "bun:test";
const fs = require('fs');
const os = require('os');
const path = require('path');

// logstore reads LIT_USERDATA when it is first required.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logstore-test-'));
process.env.LIT_USERDATA = dir;
const { LOG_DIR, msgSig, rewriteLogs, readAllMessages } = require('./logstore');

const dm = (ts, from, body) => ({ ts, direction: 'received', type: 'chat', from, to: 'me@x', body });
const a1 = dm('2026-09-01T10:00:00.000Z', 'lobby@conf/alice', 'hi "there"');
const a2 = dm('2026-09-01T10:01:00.000Z', 'lobby@conf/alice', 'second');
const b1 = dm('2026-09-02T09:00:00.000Z', 'lobby@conf/bob', 'from bob');

const file = name => path.join(LOG_DIR, name);
beforeAll(() => {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.writeFileSync(file('chat-2026-09-01.jsonl'), [a1, a2].map(m => JSON.stringify(m)).join('\n') + '\nnot json\n');
  fs.writeFileSync(file('chat-2026-09-02.jsonl'), JSON.stringify(b1) + '\n');
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

test("deletes only the matching message and keeps malformed lines", () => {
  const untouched = fs.statSync(file('chat-2026-09-02.jsonl')).mtimeMs;
  const sig = msgSig(a1);
  rewriteLogs(m => msgSig(m) !== sig);

  expect(readAllMessages().map(m => m.body)).toEqual(['second', 'from bob']);
  expect(fs.readFileSync(file('chat-2026-09-01.jsonl'), 'utf8')).toContain('not json');
  // A file with nothing to delete is not rewritten.
  expect(fs.statSync(file('chat-2026-09-02.jsonl')).mtimeMs).toBe(untouched);
  expect(fs.readdirSync(LOG_DIR).filter(f => f.endsWith('.tmp'))).toEqual([]);
});

test("msgSig survives quotes in the body and covers the whole message", () => {
  expect(msgSig(a1).startsWith('2026-09-01T10:00:00.000Z|')).toBe(true);
  expect(msgSig(a1)).not.toBe(msgSig({ ...a1, to: 'other@x' }));
  expect(msgSig(a1, 1)).not.toBe(msgSig(a1));
});

test("replayed room history already in the log is dropped; new replays and live messages stay", () => {
  const { withoutLoggedReplays } = require('./logstore');
  const room = 'lobby@conf';
  const live = { ts: '2026-09-03T10:00:04.000Z', direction: 'received', type: 'groupchat', from: room + '/carol', body: 'morning all' };
  fs.writeFileSync(file('chat-2026-09-03.jsonl'), JSON.stringify(live) + '\n');

  // The server's stamp differs from our logged arrival time by a few seconds.
  const replay    = { ...live, ts: '2026-09-03T10:00:01.000Z', delayed: true };
  const unseen    = { ...live, body: 'from before we joined', delayed: true };
  const farLater  = { ...live, ts: '2026-09-03T11:00:00.000Z', delayed: true };   // same text, an hour on
  const liveAgain = { ...live, ts: '2026-09-03T10:01:00.000Z' };                  // not a replay
  expect(withoutLoggedReplays([replay, unseen, farLater, liveAgain])).toEqual([unseen, farLater, liveAgain]);
});

test("old lines with XML-escaped nicks are found by the real nick", () => {
  const { messagesWithPeer } = require('./logstore');
  const old = { ts: '2026-09-04T09:00:00.000Z', direction: 'received', type: 'chat', from: 'lobby@conf/o&apos;neil', to: 'me@x', body: 'hi' };
  fs.writeFileSync(file('chat-2026-09-04.jsonl'), JSON.stringify(old) + '\n');
  const found = messagesWithPeer("o'neil");
  expect(found.map(m => m.body)).toEqual(['hi']);
  expect(found[0].from).toBe("lobby@conf/o'neil");
});

test("a room's subject announcement is logged once, not on every join", () => {
  const { withoutLoggedReplays } = require('./logstore');
  const subject = { ts: '2026-09-05T08:00:00.000Z', direction: 'received', type: 'groupchat', from: 'nudist@conf', body: 'Bob has set the subject to: hi' };
  fs.writeFileSync(file('chat-2026-09-05.jsonl'), JSON.stringify(subject) + '\n');
  const nextJoin = { ...subject, ts: '2026-09-05T20:00:00.000Z' };
  const changed  = { ...nextJoin, body: 'Bob has set the subject to: new topic' };
  expect(withoutLoggedReplays([nextJoin, changed])).toEqual([changed]);
});

test("room names are fully XEP-0106 unescaped", () => {
  const { roomOf } = require('./logstore');
  const room = local => roomOf({ type: 'groupchat', direction: 'received', from: local + '@conf/x' });
  expect(room('m\\2ff\\20roleplay')).toBe('m/f roleplay');
  expect(room('a\\3cb\\3e')).toBe('a<b>');
  expect(room('back\\5c20slash')).toBe('back\\20slash');   // an escaped backslash is not read as \20
});

// ── Per-message delete with duplicates ──────────────────────────────────────

test("deleting one of two identical messages leaves the other; near-duplicates are untouched", () => {
  const { msgSigs, deleteBySig, peerName } = require('./logstore');
  const ts = '2026-10-01T12:00:00.000Z';    // one batch: everything shares the timestamp
  const long = 'x'.repeat(80);
  const same    = { ts, direction: 'received', type: 'chat', from: 'r@conf/dupe', to: 'me@x', body: 'same text' };
  const near    = { ...same, body: long + ' ending one' };
  const near2   = { ...same, body: long + ' ending two' };     // same first 80 characters
  const sentToo = { ...same, direction: 'sent', from: 'me@x', to: 'dupe@x' };
  fs.writeFileSync(file('chat-2026-10-01.jsonl'),
    [same, near, same, near2, sentToo].map(m => JSON.stringify(m)).join('\n') + '\n');
  // A third copy in the next day's file (a replay logged later).
  fs.writeFileSync(file('chat-2026-10-02.jsonl'), JSON.stringify(same) + '\n');

  // What the log viewer does: list, sign the whole list, then slice.
  const listed = readAllMessages(m => peerName(m) === 'dupe');
  const sigs = msgSigs(listed);
  expect(new Set(sigs).size).toBe(sigs.length);
  expect(msgSigs(listed, 3)).toEqual(sigs.slice(3));            // signing a tail gives the same answer

  const second = listed.findIndex((m, i) => i > 0 && m.body === 'same text' && m.direction === 'received');
  deleteBySig([sigs[second]]);
  const after = readAllMessages(m => peerName(m) === 'dupe');
  expect(after.length).toBe(listed.length - 1);
  expect(after.filter(m => m.body === 'same text' && m.direction === 'received').length).toBe(2);
  expect(after.map(m => m.body)).toContain(long + ' ending one');
  expect(after.map(m => m.body)).toContain(long + ' ending two');
  expect(fs.readFileSync(file('chat-2026-10-01.jsonl'), 'utf8').split('\n').filter(Boolean).length).toBe(4);
  expect(fs.readFileSync(file('chat-2026-10-02.jsonl'), 'utf8').split('\n').filter(Boolean).length).toBe(1);

  // Deleting the near-duplicate takes only it.
  const s2 = msgSigs(after);
  deleteBySig([s2[after.findIndex(m => m.body === long + ' ending two')]]);
  const left = readAllMessages(m => peerName(m) === 'dupe').map(m => m.body);
  expect(left).toContain(long + ' ending one');
  expect(left).not.toContain(long + ' ending two');
  expect(fs.readdirSync(LOG_DIR).filter(f => f.endsWith('.tmp'))).toEqual([]);
});

test("deleting the last copy in a file still deletes exactly one, and unknown sigs delete nothing", () => {
  const { msgSigs, deleteBySig, peerName } = require('./logstore');
  const before = readAllMessages(m => peerName(m) === 'dupe');
  deleteBySig(['2026-10-01T12:00:00.000Z|nope|0', 'garbage', 42]);
  expect(readAllMessages(m => peerName(m) === 'dupe')).toEqual(before);
  const sigs = msgSigs(before);
  deleteBySig([sigs[sigs.length - 1]]);
  expect(readAllMessages(m => peerName(m) === 'dupe').length).toBe(before.length - 1);
});

// ── Private-message index ───────────────────────────────────────────────────

// The old lookup, which parsed everything: the reference the index must match.
const reference = (peer, { peerName }) =>
  readAllMessages(m => m && m.type === 'chat' && peerName(m) === peer.toLowerCase());

test("the index gives the same messages, in the same order, as parsing everything", async () => {
  const ls = require('./logstore');
  await ls.warmPeerIndex();
  const r = (ts, peer, body) => ({ ts, direction: 'received', type: 'chat', from: 'lobby@conf/' + peer, to: 'me@x/Candy', body });
  const s = (ts, peer, body) => ({ ts, direction: 'sent', type: 'chat', from: 'me@x/Candy', to: peer + '@x', body });
  const room = (ts, body) => ({ ts, direction: 'received', type: 'groupchat', from: 'lobby@conf/zed', to: 'me@x', body });
  fs.writeFileSync(file('chat-2026-10-10.jsonl'), [
    r('2026-10-10T10:00:00.000Z', 'Multi', 'as a room occupant'),
    room('2026-10-10T10:00:01.000Z', 'room line mentioning "chat" and multi'),
    s('2026-10-10T10:00:02.000Z', 'multi', 'to the bare account'),
    { ...r('2026-10-09T23:00:00.000Z', 'multi', 'delayed, older stamp'), delayed: true },
    { ts: '2026-10-10T10:00:03.000Z', direction: 'received', type: '\u0063hat', from: 'x@y/multi', to: 'me', body: 'other resource' },
  ].map(m => JSON.stringify(m)).join('\n') + '\n{"broken\n\n' +
    // The type spelled with a \u escape: rare, but it parses to "chat".
    '{"ts":"2026-10-10T10:00:04.000Z","direction":"received","type":"\\u0063hat","from":"a@b/multi","to":"me","body":"escaped"}\n');
  const check = () => {
    for (const p of ['multi', 'MULTI', 'dupe', "o'neil", 'alice', 'nobody']) {
      expect(ls.messagesWithPeer(p)).toEqual(reference(p, ls));
    }
  };
  check();
  expect(ls.messagesWithPeer('multi').map(m => m.body)).toEqual(
    ['delayed, older stamp', 'as a room occupant', 'to the bare account', 'other resource', 'escaped']);

  // Messages appended while the app runs, a last line still being written, then completed.
  const f = file('chat-2026-10-10.jsonl');
  fs.appendFileSync(f, JSON.stringify(r('2026-10-10T11:00:00.000Z', 'multi', 'appended')) + '\n');
  check();
  fs.appendFileSync(f, JSON.stringify(r('2026-10-10T11:00:01.000Z', 'multi', 'no newline yet')));
  check();
  expect(ls.messagesWithPeer('multi').map(m => m.body)).toContain('no newline yet');
  fs.appendFileSync(f, '\n' + JSON.stringify(r('2026-10-10T11:00:02.000Z', 'multi', 'next')) + '\n');
  check();
  // A truncated last line (a crash mid-append) and the line glued onto it later.
  fs.appendFileSync(f, JSON.stringify(r('2026-10-10T11:00:03.000Z', 'multi', 'cut off')).slice(0, 30));
  check();
  fs.appendFileSync(f, JSON.stringify(r('2026-10-10T11:00:04.000Z', 'multi', 'glued')) + '\n');
  check();

  // Rewritten by the delete feature, deleted, and rewritten in place behind the
  // index's back (same size, mtime put back).
  ls.rewriteLogs(m => m.body !== 'appended');
  check();
  const g = file('chat-2026-10-11.jsonl');
  fs.writeFileSync(g, JSON.stringify(r('2026-10-11T09:00:00.000Z', 'multi', 'aaaa')) + '\n' +
                      JSON.stringify(r('2026-10-11T09:00:01.000Z', 'other', 'bbbbbbbbbbbbbbbbbbbb')) + '\n');
  check();
  const st = fs.statSync(g);
  const lines = fs.readFileSync(g, 'utf8').split('\n');
  fs.writeFileSync(g, [lines[1], lines[0], ''].join('\n'));
  fs.utimesSync(g, st.atime, st.mtime);
  check();
  fs.unlinkSync(g);
  check();
});

test("a saved index that is damaged or stale is rebuilt, never trusted", async () => {
  const ls = require('./logstore');
  await ls.warmPeerIndex();
  const idx = path.join(LOG_DIR, 'dm-index.json');
  // Let the background save write the index, then load it in a fresh process.
  for (let i = 0; i < 50 && !fs.existsSync(idx); i++) await new Promise(r => setTimeout(r, 20));
  expect(fs.existsSync(idx)).toBe(true);
  const run = () => {
    const script = `process.env.LIT_USERDATA = ${JSON.stringify(dir)};
      const ls = require(${JSON.stringify(path.join(__dirname, 'logstore.js'))});
      ls.warmPeerIndex().then(() => console.log(JSON.stringify(['multi', 'dupe', 'alice'].map(p => ls.messagesWithPeer(p)))));`;
    const out = Bun.spawnSync([process.execPath, '-e', script], { stderr: 'pipe' });
    return JSON.parse(out.stdout.toString());
  };
  const want = JSON.parse(JSON.stringify(['multi', 'dupe', 'alice'].map(p => reference(p, ls))));
  expect(run()).toEqual(want);                         // from the saved index
  const saved = fs.readFileSync(idx, 'utf8');
  expect(saved.split('\n')[0]).toBe('{"v":1}');
  fs.writeFileSync(idx, saved.slice(0, saved.length >> 1));
  expect(run()).toEqual(want);                         // cut short
  fs.writeFileSync(idx, saved.replace(/"multi",\[\d+/, '"multi",[-1'));
  expect(run()).toEqual(want);                         // a damaged line
  fs.writeFileSync(idx, '{"v":1}\n' + JSON.stringify(['chat-2026-10-10.jsonl', 1, 10, 1, 5, '', [['multi', [0, 5]]], null]) + '\n');
  expect(run()).toEqual(want);                         // stale (another file's numbers)
  fs.unlinkSync(idx);
  expect(run()).toEqual(want);                         // deleted
});
