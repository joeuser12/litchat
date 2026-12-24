import { test, expect } from "bun:test";
const fs = require('fs');

// Runs the page scripts built by injectIgnore(), pushIgnoreListToPage() and
// injectCaps() against small stand-ins for the chat page (Candy, jQuery,
// Strophe, the DOM), to check the decisions they make. The real Candy client
// is not involved; see the manual checks for what only the live site shows.
const src = fs.readFileSync(__dirname + '/main.js', 'utf8');

function functionSource(name) {
  const start = src.indexOf(`function ${name}(`);
  let depth = 0, i = src.indexOf('{', start);
  for (;; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
}

// The page script main.js would send for `name`, with `ignoreList` as main's list.
function scriptOf(name, ignoreNames = []) {
  const scripts = [];
  const win = { isDestroyed: () => false, webContents: { executeJavaScript: s => { scripts.push(s); return Promise.resolve(); } } };
  const ignoreList = new Map(ignoreNames.map(n => [n.toLowerCase(), n]));
  const { capsHandshakeStep } = require('./caps-handshake');
  const console = { log() {}, warn() {}, error() {} };
  eval(functionSource(name) + `; ${name}();`);
  return scripts[0];
}

// Evaluates a page script with `scope` standing in for the page's globals.
function runIn(scope, script) {
  return new Function('scope', 'with (scope) { var __r = ' + script.trim().replace(/;\s*$/, '') + '; return __r; }')(scope);
}

function fakeLi(nick) {
  const classes = new Set();
  return {
    attrs: { 'data-lit-nick': nick },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
    hasAttribute(n) { return n in this.attrs; },
    classList: { toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); }, contains: c => classes.has(c) },
    hidden: () => classes.has('lit-ignored'),
  };
}

function makePage({ bridge = true } = {}) {
  const timers = [];
  const handlers = {};
  const events = [];
  const offs = [];
  const historyItems = [];
  const liveItems = [];
  const scope = {
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    CustomEvent: function(type) { this.type = type; },
    Promise,
    document: {
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({}),
      querySelectorAll: sel => {
        if (sel === '.lit-dm-history li[data-lit-nick]') return historyItems;
        if (sel === 'ul.message-pane > li') return liveItems;
        return [];
      },
      dispatchEvent: e => events.push(e.type),
    },
  };
  scope.window = scope;
  if (bridge) {
    scope.litChat = {
      getIgnoreList: () => { throw new Error('the list must come with the script'); },
      importNativeIgnores: () => {},
      ignoreUser: () => Promise.resolve(true),
      unignoreUser: () => Promise.resolve(true),
    };
  }
  const page = {
    scope, timers, handlers, events, offs, historyItems, liveItems,
    loadCandy() {
      const jq = obj => ({
        on: (name, fn) => { handlers[name] = fn; },
        off: ns => { offs.push(ns); for (const k of Object.keys(handlers)) if (k.endsWith(ns)) delete handlers[k]; },
      });
      jq.extend = Object.assign;
      jq.i18n = { _: s => s };
      scope.jQuery = jq;
      scope.Candy = {
        Core: { getConnection: () => null, getUser: () => null },
        View: { getOptions: () => ({ crop: { message: { nickname: 15 } } }), getCurrent: () => ({}) },
        Util: { crop: s => s },
      };
    },
    runTimers() { for (const t of timers.splice(0)) t.fn(); },   // one round
    beforeShow(name) { return handlers['candy:view.message.before-show.litignore']({}, { name }); },
  };
  return page;
}

test('without the page bridge (login pages) the ignore script does nothing', () => {
  const page = makePage({ bridge: false });
  page.loadCandy();
  expect(runIn(page.scope, scriptOf('injectIgnore', ['Bob']))).toBe('no-bridge');
  expect(Object.keys(page.handlers)).toEqual([]);
});

test('the ignore list is in force as soon as the hooks are, with no IPC round trip', () => {
  const page = makePage();
  page.loadCandy();
  expect(runIn(page.scope, scriptOf('injectIgnore', ['Bob']))).toBe('active');
  expect(page.beforeShow('bob')).toBe(false);
  expect(page.beforeShow('BOB ')).toBe(false);
  expect(page.beforeShow('alice')).toBeUndefined();
  expect(page.scope._litIgnore.has('Bob')).toBe(true);
});

test('injected before Candy has loaded, it waits for Candy instead of giving up', () => {
  const page = makePage();
  expect(runIn(page.scope, scriptOf('injectIgnore', ['Bob']))).toBe('waiting');
  expect(page.scope._litIgnoreActive).toBeFalsy();
  // A second injection while waiting does not start a second wait.
  expect(runIn(page.scope, scriptOf('injectIgnore', ['Bob']))).toBe('waiting');
  expect(page.timers.length).toBe(1);
  page.runTimers();          // still no Candy: keeps waiting
  expect(page.timers.length).toBe(1);
  page.loadCandy();
  page.runTimers();
  expect(page.scope._litIgnoreActive).toBe(true);
  expect(page.beforeShow('bob')).toBe(false);
  // Further injections (ensureIgnoreInPage) see it and change nothing.
  const bound = Object.keys(page.handlers).length;
  expect(runIn(page.scope, scriptOf('injectIgnore', ['Bob']))).toBe('active');
  expect(Object.keys(page.handlers).length).toBe(bound);
});

test('a change made before the filter is installed is the list it starts with', () => {
  const page = makePage();
  runIn(page.scope, scriptOf('injectIgnore', ['Bob']));
  runIn(page.scope, scriptOf('pushIgnoreListToPage', ['Carol']));
  page.loadCandy();
  page.runTimers();
  expect(page.beforeShow('carol')).toBe(false);
  expect(page.beforeShow('bob')).toBeUndefined();
});

test('pushing a new list to an installed filter applies it', () => {
  const page = makePage();
  page.loadCandy();
  runIn(page.scope, scriptOf('injectIgnore', ['Bob']));
  runIn(page.scope, scriptOf('pushIgnoreListToPage', ['Carol']));
  expect(page.beforeShow('carol')).toBe(false);
  expect(page.beforeShow('bob')).toBeUndefined();
});

test('an install that throws is reported, undone and retried', () => {
  const page = makePage();
  page.loadCandy();
  const head = page.scope.document.head;
  page.scope.document.head = null;   // appendChild on null throws inside install()
  const r = runIn(page.scope, scriptOf('injectIgnore', ['Bob']));
  expect(r.startsWith('error: ')).toBe(true);
  expect(page.offs).toEqual(['.litignore']);
  expect(page.scope._litIgnore).toBeUndefined();
  // Retried in the page, not only by the next injection.
  expect(page.timers.length).toBe(1);
  expect(runIn(page.scope, scriptOf('injectIgnore', ['Bob'])).startsWith('error: ')).toBe(true);
  expect(page.timers.length).toBe(1);
  page.scope.document.head = head;
  page.runTimers();
  expect(page.scope._litIgnoreActive).toBe(true);
  expect(runIn(page.scope, scriptOf('injectIgnore', ['Bob']))).toBe('active');
  expect(page.beforeShow('bob')).toBe(false);
});

test('DM history entries follow the ignore list, and the history block is told to recount', () => {
  const page = makePage();
  page.loadCandy();
  const fromBob = fakeLi('bob'), fromDana = fakeLi('dana');
  page.historyItems.push(fromBob, fromDana);
  runIn(page.scope, scriptOf('injectIgnore', ['Bob']));
  expect(fromBob.hidden()).toBe(true);
  expect(fromDana.hidden()).toBe(false);
  expect(page.events).toContain('lit-ignore-changed');
  runIn(page.scope, scriptOf('pushIgnoreListToPage', ['Dana']));
  expect(fromBob.hidden()).toBe(false);
  expect(fromDana.hidden()).toBe(true);
});

// ── Handshake ────────────────────────────────────────────────────────────────

function capsPage({ ignoreActive = true, ignored = [] } = {}) {
  const sent = [];
  let onMessage = null;
  const conn = {
    handlers: [], addHandlers: [],
    addHandler(fn, ns, name) { const h = { fn }; if (name === 'message') onMessage = fn; this.handlers.push(h); return h; },
    send: m => sent.push(m),
  };
  const scope = {
    setTimeout: () => 0, setInterval: () => 0,
    Candy: { Core: { getConnection: () => conn, getUser: () => null } },
    Strophe: { Status: { CONNECTED: 5, ATTACHED: 8 } },
    $msg: attrs => ({ c: (n, x) => ({ to: attrs.to, type: attrs.type, t: x.t }) }),
    document: { querySelector: () => null, querySelectorAll: () => [] },
    JSON, Date, Map,
  };
  scope.window = scope;
  scope.jQuery = () => ({ on() {} });
  if (ignoreActive) scope._litIgnore = { has: n => ignored.includes(String(n).toLowerCase()) };
  runIn(scope, scriptOf('injectCaps'));
  const NS = 'litchat:caps:0';
  function stanza({ type, from, kind, body }) {
    const kids = [];
    let x = null;
    if (kind) { x = { nodeType: 1, nodeName: 'x', getAttribute: a => (a === 't' ? kind : a === 'v' ? '1' : a === 'xmlns' ? NS : null) }; kids.push(x); }
    if (body) kids.push({ nodeType: 1, nodeName: 'body' });
    return {
      childNodes: kids,
      getAttribute: a => (a === 'type' ? (type == null ? null : type) : a === 'from' ? from : null),
      getElementsByTagNameNS: (ns, n) => (x && ns === NS && n === 'x' ? [x] : []),
    };
  }
  return { sent, deliver: s => onMessage(stanza(s)) };
}

const BOB = 'lounge@conference.example.com/Bob';

test('a private hello is answered once, however often it is repeated', () => {
  const p = capsPage();
  for (let i = 0; i < 5; i++) expect(p.deliver({ type: 'chat', from: BOB, kind: 'hello' })).toBe(true);
  expect(p.sent).toEqual([{ to: BOB, type: 'chat', t: 'ack' }]);
});

test('a hello that is not a private message gets no answer', () => {
  const p = capsPage();
  for (const type of ['groupchat', 'normal', 'headline', null]) p.deliver({ type, from: BOB, kind: 'hello' });
  expect(p.sent).toEqual([]);
});

test('an ignored user gets no answer, and neither does anyone while the ignore filter is missing', () => {
  const p = capsPage({ ignored: ['bob'] });
  p.deliver({ type: 'chat', from: BOB, kind: 'hello' });
  expect(p.sent).toEqual([]);
  const q = capsPage({ ignoreActive: false });
  q.deliver({ type: 'chat', from: BOB, kind: 'hello' });
  q.deliver({ type: 'chat', from: BOB, body: true });
  expect(q.sent).toEqual([]);
});

test('two clients that have never met still recognise each other', () => {
  // We are A. Bob sends us a DM: we greet him, he acks, and he is known from
  // then on.
  const p = capsPage();
  p.deliver({ type: 'chat', from: BOB, body: true });
  expect(p.sent).toEqual([{ to: BOB, type: 'chat', t: 'hello' }]);
  p.deliver({ type: 'chat', from: BOB, kind: 'ack' });
  p.deliver({ type: 'chat', from: BOB, body: true });
  expect(p.sent.length).toBe(1);   // known now: not greeted again
  // The other direction: a stranger's hello is answered.
  const carol = 'lounge@conference.example.com/Carol';
  p.deliver({ type: 'chat', from: carol, kind: 'hello' });
  expect(p.sent[1]).toEqual({ to: carol, type: 'chat', t: 'ack' });
});
