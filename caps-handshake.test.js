const { test, expect } = require('bun:test');
const { capsHandshakeStep } = require('./caps-handshake');

const hello = (nick, extra) => ({ type: 'chat', kind: 'hello', nick, ignored: false, ...extra });

test('the first private hello from a nick is recorded and answered', () => {
  const acked = new Map();
  expect(capsHandshakeStep(acked, hello('dana'), 10)).toEqual({ record: true, ack: true });
  expect(acked.has('dana')).toBe(true);
});

test('a second hello from the same nick is recorded but not answered', () => {
  const acked = new Map();
  capsHandshakeStep(acked, hello('dana'), 10);
  expect(capsHandshakeStep(acked, hello('dana'), 10)).toEqual({ record: true, ack: false });
  expect(capsHandshakeStep(acked, hello('dana'), 10)).toEqual({ record: true, ack: false });
});

test('a handshake that is not a private message is dropped entirely', () => {
  const acked = new Map();
  for (const type of ['groupchat', 'normal', 'headline', 'error', null, undefined, '']) {
    expect(capsHandshakeStep(acked, hello('dana', { type }), 10)).toEqual({ record: false, ack: false });
  }
  expect(acked.size).toBe(0);
  // ...and does not use up the one answer a real private hello gets.
  expect(capsHandshakeStep(acked, hello('dana'), 10).ack).toBe(true);
});

test('an ack is recorded and never answered', () => {
  const acked = new Map();
  expect(capsHandshakeStep(acked, { type: 'chat', kind: 'ack', nick: 'dana' }, 10)).toEqual({ record: true, ack: false });
  expect(acked.size).toBe(0);
});

test('unknown kinds and missing nicks do nothing', () => {
  const acked = new Map();
  expect(capsHandshakeStep(acked, { type: 'chat', kind: 'ping', nick: 'dana' }, 10)).toEqual({ record: false, ack: false });
  expect(capsHandshakeStep(acked, hello(''), 10)).toEqual({ record: false, ack: false });
  expect(capsHandshakeStep(acked, null, 10)).toEqual({ record: false, ack: false });
});

test('an ignored sender is recorded but not answered, and can be answered once unignored', () => {
  const acked = new Map();
  expect(capsHandshakeStep(acked, hello('dana', { ignored: true }), 10)).toEqual({ record: true, ack: false });
  expect(acked.size).toBe(0);
  expect(capsHandshakeStep(acked, hello('dana'), 10).ack).toBe(true);
});

test('the bookkeeping never holds more than the limit, oldest dropped first', () => {
  const acked = new Map();
  for (let i = 0; i < 1000; i++) capsHandshakeStep(acked, hello('n' + i), 50);
  expect(acked.size).toBe(50);
  expect(acked.has('n0')).toBe(false);
  expect(acked.has('n999')).toBe(true);
  expect(acked.keys().next().value).toBe('n950');
});

test('a nonsense limit still keeps the map bounded', () => {
  const acked = new Map();
  for (let i = 0; i < 5; i++) capsHandshakeStep(acked, hello('n' + i), 0);
  expect(acked.size).toBe(1);
});

test('two clients that have never met recognise each other', () => {
  // A greets B (the first DM path in injectCaps); B answers once; A records B.
  const ackedA = new Map(), ackedB = new Map();
  const atB = capsHandshakeStep(ackedB, { type: 'chat', kind: 'hello', nick: 'a', ignored: false }, 500);
  expect(atB).toEqual({ record: true, ack: true });
  const atA = capsHandshakeStep(ackedA, { type: 'chat', kind: 'ack', nick: 'b', ignored: false }, 500);
  expect(atA.record).toBe(true);
});

test('self-contained, so it can be injected with toString()', () => {
  const page = new Function(capsHandshakeStep.toString() + '; return capsHandshakeStep;')();
  expect(page(new Map(), hello('dana'), 10)).toEqual({ record: true, ack: true });
});
