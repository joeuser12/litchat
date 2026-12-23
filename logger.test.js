import { test, expect } from "bun:test";
const { extractMessages } = require('./logger');

test("a childless <message/> does not swallow the next stanza", () => {
  const xml = "<body><message to='a@b' type='chat'/>" +
              "<message from='room@conf/Bob' type='groupchat'><body>hi</body></message></body>";
  const out = extractMessages(xml, 'received', 'T');
  expect(out.length).toBe(1);
  expect(out[0]).toMatchObject({ from: 'room@conf/Bob', type: 'groupchat', body: 'hi' });
});

test("from and to are XML-unescaped like the body", () => {
  const xml = "<message from='room@conf/o&apos;neil' to='me@x/Candy' type='chat'><body>a &amp; b</body></message>";
  expect(extractMessages(xml, 'received', 'T')[0]).toMatchObject({ from: "room@conf/o'neil", body: 'a & b' });
});

test("delay-stamped messages are marked as replays and keep their stamp", () => {
  const xml = "<message from='room@conf/Bob' type='groupchat'><body>old</body>" +
              "<delay xmlns='urn:xmpp:delay' stamp='2026-09-01T10:00:00Z'/></message>" +
              "<message from='room@conf/Bob' type='groupchat'><body>new</body></message>";
  const [old, now] = extractMessages(xml, 'received', '2026-09-27T00:00:00.000Z');
  expect(old).toMatchObject({ ts: '2026-09-01T10:00:00.000Z', delayed: true });
  expect(now.delayed).toBeUndefined();
  expect(now.ts).toBe('2026-09-27T00:00:00.000Z');
});

// ── Structure: only the BOSH wrapper's own stanzas count ────────────────────

const { extractPresence } = require('./logger');
const wrap = s => `<body xmlns='http://jabber.org/protocol/httpbind' sid='s1'>${s}</body>`;
const T = '2026-12-01T12:00:00.000Z';

test("a <message> nested inside another stanza is not a message", () => {
  const xml = wrap(
    "<iq from='x@y' type='result'><query><message from='admin@x' type='chat'><body>fake</body></message></query></iq>" +
    "<message from='room@conf/Bob' type='groupchat'><body>real<message from='evil@x' type='chat'><body>inner</body></message></body></message>" +
    "<message from='a@b/R' type='chat'><forwarded xmlns='urn:xmpp:forward:0'><message from='c@d' type='chat'><body>fwd</body></message></forwarded></message>");
  const out = extractMessages(xml, 'received', T);
  expect(out.length).toBe(1);
  expect(out[0]).toMatchObject({ from: 'room@conf/Bob', type: 'groupchat', body: 'real' });
});

test("attributes are matched by their whole name on the stanza's own tag", () => {
  const xml = wrap("<message x-type='chat' data-from='admin@x' from='room@conf/Bob' type='groupchat' data-to='z' to='me@x/C'><body>hi</body></message>");
  expect(extractMessages(xml, 'received', T)[0]).toMatchObject({ from: 'room@conf/Bob', to: 'me@x/C', type: 'groupchat' });
  // An attribute that only appears on a child is not the stanza's.
  const child = wrap("<message type='chat'><body from='admin@x'>hi</body></message>");
  expect(extractMessages(child, 'received', T)[0].from).toBeUndefined();
});

test("a delay stamp the sender wrote does not backdate the message", () => {
  const nested = wrap("<message from='room@conf/Bob' to='me@lit.example/C' type='groupchat'><body>x</body>" +
    "<foo><delay xmlns='urn:xmpp:delay' stamp='2020-01-01T00:00:00Z'/></foo></message>");
  const foreign = wrap("<message from='room@conf.lit.example/Bob' to='me@lit.example/C' type='groupchat'><body>x</body>" +
    "<delay xmlns='urn:xmpp:delay' from='evil.example' stamp='2020-01-01T00:00:00Z'/></message>");
  const fromPeer = wrap("<message from='bob@lit.example/R' to='me@lit.example/C' type='chat'><body>x</body>" +
    "<delay xmlns='urn:xmpp:delay' from='bob@lit.example' stamp='2020-01-01T00:00:00Z'/></message>");
  const noNs = wrap("<message from='room@conf/Bob' type='groupchat'><body>x</body><delay stamp='2020-01-01T00:00:00Z'/></message>");
  const sloppy = wrap("<message from='room@conf/Bob' type='groupchat'><body>x</body><delay xmlns='urn:xmpp:delay' stamp='1'/></message>");
  const future = wrap("<message from='room@conf/Bob' type='groupchat'><body>x</body><delay xmlns='urn:xmpp:delay' stamp='2027-06-01T00:00:00Z'/></message>");
  for (const xml of [nested, foreign, fromPeer, noNs, sloppy, future]) {
    const [m] = extractMessages(xml, 'received', T);
    expect(m.ts).toBe(T);
    expect(m.delayed).toBeUndefined();
  }
});

test("a delay stamp from the room or the server is honoured", () => {
  const room = wrap("<message from='lobby@conference.lit.example/Bob' to='me@lit.example/C' type='groupchat'><body>old</body>" +
    "<delay xmlns='urn:xmpp:delay' from='lobby@conference.lit.example' stamp='2026-11-30T10:00:00Z'/></message>");
  const offline = wrap("<message from='bob@lit.example/R' to='me@lit.example/C' type='chat'><body>old</body>" +
    "<delay xmlns='urn:xmpp:delay' from='lit.example' stamp='2026-11-30T10:00:00.5+01:00'>Offline Storage</delay></message>");
  const mucPm = wrap("<message from='lobby@conference.lit.example/Bob' to='me@lit.example/C' type='chat'><body>old</body>" +
    "<delay xmlns='urn:xmpp:delay' from='lit.example' stamp='2026-11-30T10:00:00Z'/></message>");
  const legacy = wrap("<message from='lobby@conference.lit.example/Bob' type='groupchat'><body>old</body>" +
    "<x xmlns='jabber:x:delay' from='lobby@conference.lit.example' stamp='20261130T10:00:00'/></message>");
  expect(extractMessages(room, 'received', T)[0]).toMatchObject({ ts: '2026-11-30T10:00:00.000Z', delayed: true });
  expect(extractMessages(offline, 'received', T)[0]).toMatchObject({ ts: '2026-11-30T09:00:00.500Z', delayed: true });
  expect(extractMessages(mucPm, 'received', T)[0]).toMatchObject({ ts: '2026-11-30T10:00:00.000Z', delayed: true });
  expect(extractMessages(legacy, 'received', T)[0]).toMatchObject({ ts: '2026-11-30T10:00:00.000Z', delayed: true });
});

test("our own outgoing stanzas are never treated as replays", () => {
  const xml = wrap("<message to='room@conf' type='groupchat'><body>x</body><delay xmlns='urn:xmpp:delay' stamp='2020-01-01T00:00:00Z'/></message>");
  const [m] = extractMessages(xml, 'sent', T);
  expect(m.ts).toBe(T);
  expect(m.delayed).toBeUndefined();
});

test("the text is the stanza's own <body>, not one inside a payload", () => {
  const xml = wrap("<message from='room@conf/Bob' type='groupchat'>" +
    "<html xmlns='http://jabber.org/protocol/xhtml-im'><body xmlns='http://www.w3.org/1999/xhtml'><p>fake</p></body></html>" +
    "<body>visible</body></message>");
  expect(extractMessages(xml, 'received', T)[0].body).toBe('visible');
  // Only a payload <body>, no own one: not a chat message at all.
  const only = wrap("<message from='room@conf/Bob' type='groupchat'><html xmlns='http://jabber.org/protocol/xhtml-im'>" +
    "<body xmlns='http://www.w3.org/1999/xhtml'>fake</body></html></message>");
  expect(extractMessages(only, 'received', T)).toEqual([]);
});

// ── Ordinary traffic ────────────────────────────────────────────────────────

test("entities, CDATA, both quote styles, namespaces and self-closing tags", () => {
  const xml = "<body rid=\"1\" xmlns=\"http://jabber.org/protocol/httpbind\">" +
    "<message xmlns=\"jabber:client\" from=\"lit\\20lobby@conf/o&apos;neil\" to='me@x/C' type=\"groupchat\" id='a>b'>" +
    "<body xml:lang='en'>a &lt;b&gt; &amp;amp; &quot;q&quot; &#233;&#x1F600; <![CDATA[<raw> & stuff]]></body>" +
    "<active xmlns='http://jabber.org/protocol/chatstates'/><!-- note <message> --></message>" +
    "<message from='a@b/R' type='chat'><composing xmlns='http://jabber.org/protocol/chatstates'/></message>" +
    "<presence from='lit\\20lobby@conf/Ann'/>" +
    "<message from='c@d/R' type='chat'><body>second</body></message></body>";
  const out = extractMessages(xml, 'received', T);
  expect(out.length).toBe(2);
  expect(out[0]).toMatchObject({ from: "lit\\20lobby@conf/o'neil", to: 'me@x/C', type: 'groupchat',
    body: 'a <b> &amp; "q" é😀 <raw> & stuff' });
  expect(out[1]).toMatchObject({ from: 'c@d/R', type: 'chat', body: 'second' });
});

test("a message with no type attribute is 'normal'", () => {
  expect(extractMessages(wrap("<message from='a@b'><body>x</body></message>"), 'received', T)[0].type).toBe('normal');
});

test("an outgoing BOSH request body is parsed like a response", () => {
  const post = "<body rid='42' xmlns='http://jabber.org/protocol/httpbind' sid='s'>" +
    "<message to='bob@x' type='chat' xmlns='jabber:client' from='me@x/C'><body>hello</body><active xmlns='http://jabber.org/protocol/chatstates'/></message></body>";
  expect(extractMessages(post, 'sent', T)).toEqual([{ ts: T, direction: 'sent', type: 'chat', from: 'me@x/C', to: 'bob@x', body: 'hello' }]);
});

test("hostile input: unbalanced, truncated and deeply nested markup stays bounded", () => {
  // A stanza whose end never came is not logged half-read.
  expect(extractMessages("<body><message from='a@b' type='chat'><body>cut", 'received', T)).toEqual([]);
  expect(extractMessages("<body><message from='a@b' type='chat'><body>a</body></message><message from='c@d'><body>cut", 'received', T))
    .toMatchObject([{ from: 'a@b', body: 'a' }]);
  expect(extractMessages("<body><message from='a", 'received', T)).toEqual([]);
  expect(extractMessages("</x></y><<<>>>&&&<!--", 'received', T)).toEqual([]);
  const deep = '<a>'.repeat(200000) + "<message from='x@y' type='chat'><body>deep</body></message>" + '</a>'.repeat(200000);
  const t0 = Date.now();
  expect(extractMessages(wrap(deep), 'received', T)).toEqual([]);
  const attrs = "<message " + "a='1' ".repeat(200000) + "from='x@y'><body>ok</body></message>";
  expect(extractMessages(wrap(attrs), 'received', T)[0].from).toBe('x@y');
  expect(Date.now() - t0).toBeLessThan(2000);
});

test("presence: only the wrapper's own stanzas, whole attribute names, a real self-join", () => {
  const xml = wrap(
    "<presence data-from='evil@x' from='lit\\20lobby@conf/Ann' x-type='unavailable'><x xmlns='http://jabber.org/protocol/muc#user'><item role='participant'/></x></presence>" +
    "<presence from='lit\\20lobby@conf/Me' type='available'><x xmlns='http://jabber.org/protocol/muc#user'><status code=\"110\"/></x></presence>" +
    "<presence from='lit\\20lobby@conf/Bob' type='unavailable'><status>code='110'</status><foo><status code='110'/></foo></presence>" +
    "<message from='a@b'><presence from='room@conf/Ghost'/></message>" +
    "<presence from='lit\\20lobby@conf/o&apos;neil'/>" +
    "<presence from='a@b' type='subscribe'/>");
  expect(extractPresence(xml)).toEqual([
    { from: 'lit\\20lobby@conf/Ann', type: 'available', isSelf: false },
    { from: 'lit\\20lobby@conf/Me', type: 'available', isSelf: true },
    { from: 'lit\\20lobby@conf/Bob', type: 'unavailable', isSelf: false },
    { from: "lit\\20lobby@conf/o'neil", type: 'available', isSelf: false },
  ]);
});
