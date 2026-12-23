#!/usr/bin/env node
// csp-hashes.js — keeps the script hashes in the local pages' Content-Security-Policy
// in step with their inline <script> blocks.
//
// The app's own pages (Chat Logs, Rooms, Stories, New Profile) allow only the
// inline script they were shipped with: their CSP lists its SHA-256 hash, so
// markup that ends up in the page some other way cannot run script. After an
// edit to one of those scripts the old hash no longer matches and the page's
// script silently stops running; local-pages.test.js catches that. Fix it with:
//
//   node tools/csp-hashes.js
//
// which rewrites the hashes in each page's CSP <meta> tag in place.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PAGES = ['log-viewer.html', 'rooms.html', 'profile-dialog.html', 'stories.html'];

function scriptHashes(html) {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
}

function cspOf(html) {
  const m = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html);
  return m ? m[1] : null;
}

// The page with its script-src set to the hashes of its inline scripts.
function updateCsp(html) {
  const hashes = scriptHashes(html).join(' ');
  return html.replace(/(<meta http-equiv="Content-Security-Policy" content="[^"]*script-src )[^;"]*/,
    (_m, head) => head + hashes);
}

if (require.main === module) {
  for (const page of PAGES) {
    const file = path.join(__dirname, '..', page);
    const before = fs.readFileSync(file, 'utf8');
    if (!cspOf(before)) { console.error(`${page}: no CSP <meta> tag`); process.exitCode = 1; continue; }
    const after = updateCsp(before);
    if (after !== before) { fs.writeFileSync(file, after); console.log(`${page}: updated`); }
    else console.log(`${page}: up to date`);
  }
}

module.exports = { PAGES, scriptHashes, cspOf, updateCsp };
