const fs = require('fs');
const path = require('path');
const { writeFileAtomic, readJsonFile } = require('./safe-file');

const NOTES_FILE = path.join(process.env.LIT_USERDATA || __dirname, 'logs', 'notes.json');

const isNotes = v => !!v && typeof v === 'object' && !Array.isArray(v);

// Map of lowercased nick → note text. Missing → no notes. Damaged → also none,
// but a copy is kept aside first (see readJsonFile), so the next save doesn't
// destroy the old notes.
function loadNotes(file = NOTES_FILE) {
  return readJsonFile(file, isNotes) || {};
}

// These two are handed to the log viewer page as they are (log-viewer-preload.js),
// so they take no file argument.
function readNote(username) {
  return loadNotes()[username.toLowerCase()] || '';
}

function saveNote(username, text) {
  const file = NOTES_FILE;
  const notes = loadNotes(file);
  const key = username.toLowerCase();
  if (text.trim()) notes[key] = text.trim();
  else delete notes[key];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(notes, null, 2));
}

module.exports = { readNote, saveNote, loadNotes, NOTES_FILE };
