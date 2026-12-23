const fs = require('fs');
const path = require('path');
const { writeFileAtomic, readJsonFile } = require('./safe-file');

const WATCH_FILE = path.join(process.env.LIT_USERDATA || __dirname, 'logs', 'watchlist.json');

// Missing → empty. Damaged → also empty, but a copy is kept aside first (see
// readJsonFile), so the next save doesn't destroy the old list.
function loadWatchList(file = WATCH_FILE) {
  return new Set(readJsonFile(file, Array.isArray) || []);
}

function saveWatchList(set, file = WATCH_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify([...set], null, 2));
}

module.exports = { loadWatchList, saveWatchList };
