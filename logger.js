const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(process.env.LIT_USERDATA || __dirname, 'logs');

function logFile() {
  const date = new Date().toISOString().slice(0, 10);
  return path.join(LOG_DIR, `chat-${date}.jsonl`);
}

function unescapeXml(s) {
  return s
    .replace(/&lt;/g,   '<')
    .replace(/&gt;/g,   '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g,  '&'); // must be last
}

// ── A small, tolerant XML scanner ────────────────────────────────────────────
//
// BOSH bodies are read structurally: a <message> nested inside another stanza
// (a forwarded copy, an <iq> payload, an XHTML body) is part of that stanza's
// content, not a message from whoever it names. This is not a validating XML
// parser; it builds a tree of the elements near the top of the document, which
// is all the chat traffic needs, and does it in one linear pass with no regular
// expression that can backtrack. Elements nested deeper than MAX_DEPTH are
// skipped (only counted, to keep the end tags balanced), so hostile nesting
// costs time proportional to its length and no memory beyond the counter.

const MAX_DEPTH = 6;   // document, wrapper, stanza, child, grandchild, ...

function decodeXml(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g, (all, e) => {
    switch (e) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'amp': return '&';
      case 'quot': return '"';
      case 'apos': return "'";
    }
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF) ? String.fromCodePoint(cp) : '\uFFFD';
  });
}

const isSpace = c => c === 32 || c === 9 || c === 10 || c === 13;

// Reads the attributes of a start tag from `i` (just after its name). Returns
// { attrs, end, selfClosing } where `end` is the index after the closing '>'.
// Values may hold '>' and either quote style; the first of duplicate names wins.
function readAttrs(xml, i) {
  const n = xml.length;
  const attrs = Object.create(null);
  while (i < n) {
    let c = xml.charCodeAt(i);
    if (isSpace(c)) { i++; continue; }
    if (c === 62) return { attrs, end: i + 1, selfClosing: false };                       // >
    if (c === 47 && xml.charCodeAt(i + 1) === 62) return { attrs, end: i + 2, selfClosing: true }; // />
    const nameStart = i;
    while (i < n && (c = xml.charCodeAt(i)) !== 61 && c !== 62 && c !== 47 && !isSpace(c)) i++;
    const name = xml.slice(nameStart, i);
    if (!name) { i++; continue; }   // a stray '/' or '='
    while (i < n && isSpace(xml.charCodeAt(i))) i++;
    if (xml.charCodeAt(i) !== 61) { if (!(name in attrs)) attrs[name] = ''; continue; }
    i++;
    while (i < n && isSpace(xml.charCodeAt(i))) i++;
    const q = xml.charCodeAt(i);
    let value;
    if (q === 34 || q === 39) {
      const close = xml.indexOf(q === 34 ? '"' : "'", i + 1);
      if (close === -1) return { attrs, end: n, selfClosing: false, truncated: true };
      value = xml.slice(i + 1, close);
      i = close + 1;
    } else {
      const vStart = i;
      while (i < n && (c = xml.charCodeAt(i)) !== 62 && !isSpace(c)) i++;
      value = xml.slice(vStart, i);
    }
    if (!(name in attrs)) attrs[name] = decodeXml(value);
  }
  return { attrs, end: n, selfClosing: false, truncated: true };
}

// Element nodes: { name, attrs, children, text, closed }. `text` is the node's
// own character data (entities decoded, CDATA as is), not its children's.
// `closed` is false for an element whose end tag never came (a truncated body).
function parseXml(xml) {
  xml = String(xml == null ? '' : xml);
  const n = xml.length;
  const doc = { name: '', attrs: Object.create(null), children: [], text: '', closed: true };
  const stack = [doc];
  let skipped = 0;   // open elements below MAX_DEPTH, not kept
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    const textEnd = lt === -1 ? n : lt;
    if (textEnd > i && !skipped) stack[stack.length - 1].text += decodeXml(xml.slice(i, textEnd));
    if (lt === -1) break;
    i = lt;
    const next = xml.charCodeAt(i + 1);
    if (next === 33) {                                    // <!
      if (xml.startsWith('<!--', i)) {
        const e = xml.indexOf('-->', i + 4);
        i = e === -1 ? n : e + 3;
      } else if (xml.startsWith('<![CDATA[', i)) {
        const e = xml.indexOf(']]>', i + 9);
        if (!skipped) stack[stack.length - 1].text += xml.slice(i + 9, e === -1 ? n : e);
        i = e === -1 ? n : e + 3;
      } else {
        const e = xml.indexOf('>', i + 2);
        i = e === -1 ? n : e + 1;
      }
      continue;
    }
    if (next === 63) {                                    // <? … ?>
      const e = xml.indexOf('?>', i + 2);
      i = e === -1 ? n : e + 2;
      continue;
    }
    if (next === 47) {                                    // </name>
      const e = xml.indexOf('>', i + 2);
      const name = xml.slice(i + 2, e === -1 ? n : e).trim();
      i = e === -1 ? n : e + 1;
      if (skipped) { skipped--; continue; }
      // Tolerant: an end tag closes the innermost open element of that name
      // (and any left open inside it); one that matches nothing is ignored.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack[k].closed = true;
          stack.length = k;
          break;
        }
      }
      continue;
    }
    // A start tag needs a name; anything else is a stray '<' in the text.
    let j = i + 1;
    let c;
    while (j < n && (c = xml.charCodeAt(j)) !== 62 && c !== 47 && !isSpace(c)) j++;
    if (j === i + 1) {
      if (!skipped) stack[stack.length - 1].text += '<';
      i++;
      continue;
    }
    const name = xml.slice(i + 1, j);
    const { attrs, end, selfClosing, truncated } = readAttrs(xml, j);
    i = end;
    if (truncated) break;
    if (skipped || stack.length > MAX_DEPTH) {
      if (!selfClosing) skipped++;
      continue;
    }
    const el = { name, attrs, children: [], text: '', closed: selfClosing };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
  }
  return doc;
}

// The stanzas of a BOSH body: the direct children of its <body> wrapper. A
// document without the wrapper (a bare stanza) counts its top-level elements.
// Only complete stanzas count: one cut off mid-way is not read half-done.
function topStanzas(xml) {
  const out = [];
  for (const el of parseXml(xml).children) {
    if (el.name === 'body') out.push(...el.children);
    else out.push(el);
  }
  return out.filter(el => el.closed);
}

const nonEmpty = v => (typeof v === 'string' && v !== '' ? v : undefined);

// ── Delayed delivery ─────────────────────────────────────────────────────────
//
// XEP-0203 <delay xmlns='urn:xmpp:delay' from='…' stamp='…'/> (or the legacy
// XEP-0091 <x xmlns='jabber:x:delay' stamp='CCYYMMDDThh:mm:ss'/>) marks a stanza
// as a replay of something sent earlier: room history on join (XEP-0045: the
// room adds it, naming itself), offline delivery (XEP-0160: the server adds it,
// naming its domain). Without it, a replayed stanza would be logged at "now".
//
// A sender can put a <delay> of its own into what it sends, and servers relay
// it, so a stamp is only honoured when it is plausibly the server's or room's:
//   - it is a direct child of the stanza, in the delay namespace;
//   - the stanza was received (we never delay what we send);
//   - the stamp is a proper XEP-0082 date-time and not in the future;
//   - its `from`, when given, is the room the message came through, or a
//     server: a bare domain on the same service as the stanza's sender or
//     recipient. Rooms that name the original sender's own JID (some servers
//     do in non-anonymous rooms) are accepted on the same condition. A stamp
//     credited to anyone else (another person, a foreign server) is ignored.
// A missing `from` is accepted: the stanza's sender is then not named as the
// delaying entity, and the tests carry real-looking traffic of that form.
const DELAY_NS        = 'urn:xmpp:delay';
const LEGACY_DELAY_NS = 'jabber:x:delay';
const FUTURE_SKEW_MS  = 5 * 60 * 1000;
const MUC_USER_NS     = 'http://jabber.org/protocol/muc#user';

const bareJid  = j => { const s = j.indexOf('/'); return (s === -1 ? j : j.slice(0, s)).toLowerCase(); };
const domainOf = j => { const b = bareJid(j); return b.slice(b.lastIndexOf('@') + 1); };
const sameService = (a, b) => !!a && !!b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a));

function plausibleDelayFrom(delayFrom, { from, to, type }) {
  if (!delayFrom) return true;
  const df = delayFrom.toLowerCase();
  if (type === 'groupchat' && from && bareJid(df) === bareJid(from)) return true;   // the room
  const homes = [from, to].filter(Boolean).map(domainOf);
  if (!df.includes('@') && !df.includes('/')) return homes.some(h => sameService(df, h)); // a server
  return type === 'groupchat' && homes.some(h => sameService(domainOf(df), h));
}

const ISO_STAMP    = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const LEGACY_STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;

function parseStamp(s, legacy) {
  if (!s) return NaN;
  if (!legacy) return ISO_STAMP.test(s) ? Date.parse(s) : NaN;
  const m = s.match(LEGACY_STAMP);   // UTC, no separators in the date part
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : NaN;
}

function extractDelayStamp(stanza, info, arrivalMs) {
  const pick = (name, ns, legacy) => {
    for (const c of stanza.children) {
      if (c.name !== name || c.attrs.xmlns !== ns) continue;
      if (!plausibleDelayFrom(nonEmpty(c.attrs.from), info)) continue;
      const d = parseStamp(c.attrs.stamp, legacy);
      if (!isNaN(d) && d <= arrivalMs + FUTURE_SKEW_MS) return new Date(d).toISOString();
    }
    return null;
  };
  return pick('delay', DELAY_NS, false) || pick('x', LEGACY_DELAY_NS, true);
}

// The stanza's own message text: its direct <body> child, in the stanza's
// namespace (no xmlns of its own, or jabber:client / jabber:server).
function ownBody(stanza) {
  return stanza.children.find(c => c.name === 'body' &&
    (c.attrs.xmlns === undefined || c.attrs.xmlns === 'jabber:client' || c.attrs.xmlns === 'jabber:server'));
}

// XMPP <message> extractor for chat and groupchat stanzas; ignores stanzas
// without a <body> (e.g. read receipts, typing).
//
// `fallbackTs`, if given, is used for stanzas with no delay stamp instead of
// `new Date().toISOString()` — callers that only get to log a batch after an
// async delay (e.g. waiting on a network response body) should pass the time
// the batch actually arrived, so an undelayed stanza doesn't get stamped with
// whenever the async work happened to finish instead of when it truly arrived.
function extractMessages(xml, direction, fallbackTs) {
  const out = [];
  const arrival = fallbackTs || new Date().toISOString();
  const arrivalMs = Date.parse(arrival) || Date.now();
  for (const st of topStanzas(xml)) {
    if (st.name !== 'message') continue;
    const bodyEl = ownBody(st);
    if (!bodyEl) continue;
    const from = nonEmpty(st.attrs.from);
    const to   = nonEmpty(st.attrs.to);
    const type = nonEmpty(st.attrs.type) || 'normal';
    const stamp = direction === 'received' ? extractDelayStamp(st, { from, to, type }, arrivalMs) : null;
    const msg = {
      ts: stamp || arrival,
      direction,
      type,   // 'chat' = DM, 'groupchat' = room
      from,
      to,
      body: bodyEl.text,
    };
    // A replay (room history on join, offline delivery): notifications skip these.
    if (stamp) msg.delayed = true;
    out.push(msg);
  }
  return out;
}

// Available/unavailable presence stanzas of a BOSH body, as { from, type, isSelf }.
// isSelf: a MUC server reflecting our own join back to us (XEP-0045 status code
// 110 in the stanza's own muc#user <x>).
function extractPresence(xml) {
  const out = [];
  for (const st of topStanzas(xml)) {
    if (st.name !== 'presence') continue;
    const from = nonEmpty(st.attrs.from);
    const type = nonEmpty(st.attrs.type) || 'available';
    if (!from || (type !== 'available' && type !== 'unavailable')) continue;
    const isSelf = st.children.some(x => x.name === 'x' && x.attrs.xmlns === MUC_USER_NS &&
      x.children.some(s => s.name === 'status' && s.attrs.code === '110'));
    out.push({ from, type, isSelf });
  }
  return out;
}

function writeMessages(messages) {
  if (!messages.length) return;
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const lines = messages.map(m => JSON.stringify(m)).join('\n') + '\n';
  fs.appendFileSync(logFile(), lines);
}

module.exports = { extractMessages, extractPresence, writeMessages, unescapeXml, parseXml };
