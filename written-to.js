// The people this profile has sent a private message to, kept as a small set of
// lowercased nicks in written-to.json. It answers one question cheaply: does a
// link or image in a private message come from someone the user has talked to?
// For anyone else the chat page shows a click-to-load placeholder instead of
// fetching the link's preview or the image, which would tell the sender's chosen
// server the user's IP address the moment the message arrives.
//
// The set grows as messages are sent (the logger sees each outgoing stanza) and
// from a private chat's history when that is loaded for display. It never scans
// the logs on its own: on the first run after this was added it is empty, and a
// partner counts as known once their chat's history has been shown (if it holds
// a message from the user) or once the user writes to them again.
const fs = require('fs');
const path = require('path');

const WRITTEN_TO_FILE = path.join(process.env.LIT_USERDATA || __dirname, 'written-to.json');

// When third-party links and images in private messages load by themselves.
const AUTOLOAD_MODES = ['always', 'known', 'never'];
const DEFAULT_AUTOLOAD = 'known';

function autoloadMode(pref) {
  return AUTOLOAD_MODES.includes(pref) ? pref : DEFAULT_AUTOLOAD;
}

// The nick a JID stands for, as the chat page names a private chat's partner:
// the resource of a room JID (room@conference.host/Nick), else the local part.
function peerKey(jid) {
  const s = String(jid == null ? '' : jid).trim();
  const slash = s.indexOf('/');
  const nick = slash !== -1 ? s.slice(slash + 1) : s.split('@')[0];
  return nick.trim().toLowerCase();
}

function loadWrittenTo(file = WRITTEN_TO_FILE) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Set(Array.isArray(list) ? list.map(peerKey).filter(Boolean) : []);
  } catch { return new Set(); }
}

function saveWrittenTo(set, file = WRITTEN_TO_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify([...set].sort()));
  fs.renameSync(tmp, file);
}

// The away reply goes out on its own to anyone who writes in, so it must not
// make a stranger "known". main.js notes each one just before sending it; the
// logger then reports it like any sent message, and take() picks it out.
function autoReplyTracker(ttlMs = 120_000) {
  const pending = [];   // { key, body, at }
  const prune = now => { while (pending.length && now - pending[0].at > ttlMs) pending.shift(); };
  return {
    note(toJid, body, now = Date.now()) {
      prune(now);
      pending.push({ key: peerKey(toJid), body: String(body), at: now });
    },
    take(toJid, body, now = Date.now()) {
      prune(now);
      const i = pending.findIndex(p => p.key === peerKey(toJid) && p.body === String(body));
      if (i === -1) return false;
      pending.splice(i, 1);
      return true;
    },
  };
}

// Adds the recipients of sent private messages; returns the nicks newly added.
// isAutomatic(m) says whether the app, not the user, sent the message.
function recordSent(set, messages, isAutomatic = () => false) {
  const added = [];
  for (const m of messages || []) {
    if (!m || m.direction !== 'sent' || m.type !== 'chat' || !m.to || !m.body) continue;
    if (isAutomatic(m)) continue;
    const key = peerKey(m.to);
    if (key && !set.has(key)) { set.add(key); added.push(key); }
  }
  return added;
}

// From a private chat's logged history with `peer`: true (and `peer` added) if
// the user wrote in it. Messages that are the static away message don't count;
// replies written by the language-model away mode can't be told apart in the
// logs and do (see README.md, Privacy).
function recordFromHistory(set, peer, messages, awayMessage) {
  const key = peerKey(peer);
  if (!key || set.has(key)) return false;
  const wrote = (messages || []).some(m => m && m.direction === 'sent' && m.type === 'chat' && m.body &&
    !(awayMessage && m.body === awayMessage));
  if (wrote) set.add(key);
  return wrote;
}

function autoloadAllowed(mode, set, peer) {
  mode = autoloadMode(mode);
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  const key = peerKey(peer);
  return !!key && set.has(key);
}

module.exports = {
  AUTOLOAD_MODES, DEFAULT_AUTOLOAD, autoloadMode, peerKey, loadWrittenTo, saveWrittenTo,
  autoReplyTracker, recordSent, recordFromHistory, autoloadAllowed,
};
