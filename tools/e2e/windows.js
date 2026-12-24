// Lists the pages the app has open, for tools/e2e/run.sh.
// One line per page: "<page>\t<title>", where <page> is the file name for the
// app's own pages and the host name for web pages. A page that failed to load
// has no title of its own, so its file name shows up as the title.
//
// Usage: node windows.js <port>
// The port is the one the app prints when started with --remote-debugging-port=0.
const http = require('http');
const path = require('path');

const port = process.argv[2];
if (!port) { console.error('usage: node windows.js <port>'); process.exit(2); }

http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => {
  let body = '';
  res.on('data', (d) => { body += d; });
  res.on('end', () => {
    for (const target of JSON.parse(body)) {
      if (target.type !== 'page') continue;
      let page = target.url;
      try {
        const u = new URL(target.url);
        page = u.protocol === 'file:' ? path.basename(u.pathname) : u.host;
      } catch { /* keep the raw address */ }
      console.log(`${page}\t${target.title}`);
    }
  });
}).on('error', (e) => { console.error(`windows: ${e.message}`); process.exit(1); });
