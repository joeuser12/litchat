// Stand-in for the chat site, used only by tools/e2e/run.sh.
// One HTTPS server on 127.0.0.1 answers for three roles, told apart by Host:
//   chat.literotica.com   the "chat page": makes a BOSH-style XHR POST, then a
//                         request that is redirected to another host, then shows
//                         an image from that host, as a link in a message would,
//                         and last asks the app for its own windows (logs,
//                         rooms, stories), as the toolbar buttons do
//   literotica.com        the "BOSH endpoint": answers the POST with a real stanza
//   evil.test             somebody else's server: it answers the redirected
//                         request with a forged private message, and its "image"
//                         is an SVG carrying another one
// The logger must record the two genuine messages and neither forged one.
//
// Usage: node server.js <work dir>
// The work dir holds key.pem and cert.pem; the port chosen is written to <work dir>/port.
const https = require('https');
const fs = require('fs');
const path = require('path');

const WORK = process.argv[2];
if (!WORK) { console.error('usage: node server.js <work dir>'); process.exit(2); }

const NS = 'http://jabber.org/protocol/httpbind';

const SENT = `<body rid='1' sid='x' xmlns='${NS}'><message to='lobby@conference.newchat.literotica.com' type='groupchat' xmlns='jabber:client'><body>e2e sent message</body></message></body>`;
const RECEIVED = `<body xmlns='${NS}'><message from='lobby@conference.newchat.literotica.com/alice' to='me@newchat.literotica.com/res' type='groupchat' xmlns='jabber:client'><body>e2e genuine room message</body></message></body>`;
const FORGED_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><metadata><message from="lobby@conference.newchat.literotica.com/victim" to="me@newchat.literotica.com/res" type="chat"><body>e2e FORGED private message</body></message></metadata></svg>`;
const FORGED_VIA_REDIRECT = `<body xmlns='${NS}'><message from='lobby@conference.newchat.literotica.com/victim2' to='me@newchat.literotica.com/res' type='chat' xmlns='jabber:client'><body>e2e FORGED via redirect</body></message></body>`;

const PAGE = `<!doctype html><title>stand-in chat</title><body>stand-in chat page
<script>
  var x = new XMLHttpRequest();
  x.open('POST', 'https://literotica.com/newchat/http-bind/');
  x.setRequestHeader('Content-Type', 'text/xml; charset=utf-8');
  x.onloadend = function () {
    var r = new XMLHttpRequest();
    r.open('POST', 'https://literotica.com/redirect-out');
    r.setRequestHeader('Content-Type', 'text/xml; charset=utf-8');
    r.onloadend = function () {
      var i = document.createElement('img');
      i.src = 'https://evil.test/pic.jpg';
      document.body.appendChild(i);
      if (window.litChat) { window.litChat.openLogs(); window.litChat.openRooms(); window.litChat.openStories(); }
    };
    r.send('<body xmlns="http://jabber.org/protocol/httpbind"/>');
  };
  x.send(${JSON.stringify(SENT)});
</script></body>`;

// What the real BOSH endpoint allows: the chat page only.
const chatCors = {
  'Access-Control-Allow-Origin': 'https://chat.literotica.com',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
};
// What an outside server can choose to allow: everyone.
const openCors = { ...chatCors, 'Access-Control-Allow-Origin': '*' };

const server = https.createServer({
  key: fs.readFileSync(path.join(WORK, 'key.pem')),
  cert: fs.readFileSync(path.join(WORK, 'cert.pem')),
}, (req, res) => {
  const host = String(req.headers.host || '').split(':')[0];
  const p = req.url.split('?')[0];
  console.log(`${req.method} ${host}${p}`);
  if (host === 'evil.test' && p === '/collect') {
    if (req.method === 'OPTIONS') { res.writeHead(204, openCors); return res.end(); }
    req.resume();
    res.writeHead(200, { ...openCors, 'Content-Type': 'text/xml; charset=utf-8' });
    return res.end(FORGED_VIA_REDIRECT);
  }
  if (host === 'evil.test') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    return res.end(FORGED_SVG);
  }
  if (host === 'literotica.com' && p === '/redirect-out') {
    if (req.method === 'OPTIONS') { res.writeHead(204, chatCors); return res.end(); }
    req.resume();
    res.writeHead(307, { ...chatCors, Location: 'https://evil.test/collect' });
    return res.end();
  }
  if (host === 'literotica.com' && p.startsWith('/newchat/http-bind')) {
    if (req.method === 'OPTIONS') { res.writeHead(204, chatCors); return res.end(); }
    req.resume();
    res.writeHead(200, { ...chatCors, 'Content-Type': 'text/xml; charset=utf-8' });
    return res.end(RECEIVED);
  }
  if (p === '/favicon.ico' || p === '/favicon.png') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

// Port 0: the system picks a free one, so two runs never collide.
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(WORK, 'port'), String(server.address().port));
});
