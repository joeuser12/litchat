// Nick of the person who sent a logged private message, in the form the page's
// ignore list compares (lowercased, trimmed); '' for messages the user sent.
// Used by the DM history block that injectDMHistory() in main.js adds to a
// private tab, so that history from an ignored person is hidden like their live
// messages are. Injected into the page via logSenderNick.toString(), so it must
// stay self-contained: no closures, no requires, nothing outside its body.
//
// A logged from= is the occupant JID (room@conference.../Nick, the resource is
// the nick, unescaped) or a bare user JID whose node may be XEP-0106 escaped.
function logSenderNick(m) {
  if (!m || m.direction === 'sent') return '';
  var s = String(m.from == null ? '' : m.from);
  var slash = s.indexOf('/');
  if (slash !== -1) return s.slice(slash + 1).trim().toLowerCase();
  var at = s.indexOf('@');
  var node = at !== -1 ? s.slice(0, at) : s;
  var bs = String.fromCharCode(92);
  var pairs = [['20', ' '], ['22', '"'], ['26', '&'], ['27', "'"], ['2f', '/'],
               ['3a', ':'], ['3c', '<'], ['3e', '>'], ['40', '@']];
  for (var i = 0; i < pairs.length; i++) node = node.split(bs + pairs[i][0]).join(pairs[i][1]);
  return node.split(bs + '5c').join(bs).trim().toLowerCase();
}

module.exports = { logSenderNick };
