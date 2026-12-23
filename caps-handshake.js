// What to do with one inbound LitChat handshake element (see injectCaps() in
// main.js). Injected into the chat page via capsHandshakeStep.toString(), so it
// must stay self-contained: no closures, no requires, nothing outside its body.
//
// msg:   { type, kind, nick, ignored }
//          type    the <message> type attribute
//          kind    the handshake's t= attribute ('hello' or 'ack')
//          nick    the sender's nick, lowercased
//          ignored true when the sender is on the user's ignore list
// acked: Map of nicks already answered in this page session, oldest first.
//        Updated in place and kept to at most `limit` entries.
//
// Returns { record, ack }: record the sender as a LitChat user, and/or send
// them an ack.
//
// Our own handshake is always a private (type='chat') message, so anything
// else is not one. A hello is answered at most once per nick per session:
// without that, anyone could make the user's client send a stanza on demand,
// as often as they liked. Two clients that have never met still recognise each
// other, because the first hello from a nick is always answered.
function capsHandshakeStep(acked, msg, limit) {
  var out = { record: false, ack: false };
  if (!msg || msg.type !== 'chat' || !msg.nick) return out;
  if (msg.kind !== 'hello' && msg.kind !== 'ack') return out;
  out.record = true;
  if (msg.kind !== 'hello' || msg.ignored || acked.has(msg.nick)) return out;
  acked.set(msg.nick, true);
  // Forget the oldest when full. Getting a second answer that way takes
  // `limit` other accounts saying hello first.
  var max = limit > 0 ? limit : 1;
  while (acked.size > max) acked.delete(acked.keys().next().value);
  out.ack = true;
  return out;
}

module.exports = { capsHandshakeStep };
