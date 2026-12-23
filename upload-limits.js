// Bounds on what the chat page can hand the main process for photo uploads and
// thumbnails. The chat page is remote content, so every IPC argument from it is
// checked here: chunk type and size, how many uploads may be open at once (per
// page and in all), and how many bytes may be held in memory while they are.
//
// No electron import: tested on its own by upload-limits.test.js.

const MiB = 1024 * 1024;

// The largest file the page may upload. Everything received is held in memory
// until the upload is sent: a multi-GB drop swapped machines with 4 GB of RAM.
// The page checks this too, before sending anything.
const MAX_UPLOAD_BYTES = 300 * MiB;
// The page sends 4 MiB slices (see handlePhotoUpload in main.js).
const MAX_UPLOAD_CHUNK_BYTES = 4 * MiB;
// One drop is one upload; a few at once covers several private chats.
const MAX_UPLOADS_PER_SENDER = 3;
const MAX_UPLOADS_TOTAL = 6;
// All uploads in progress together.
const MAX_PENDING_UPLOAD_BYTES = 400 * MiB;
// The page sends the chunks back to back and commits straight away, so an
// upload that has not moved for this long was abandoned (page reloaded, crashed).
const UPLOAD_IDLE_MS = 2 * 60 * 1000;
// The page makes ids like "u" + base36 time + base36 random.
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// The bytes of one chunk as a Buffer over the same memory (no copy), or null if
// it is not binary data of an acceptable size. Strings and arrays of numbers,
// which Buffer.from() would also accept, are refused.
function chunkBuffer(chunk) {
  let buf = null;
  if (chunk instanceof Uint8Array) buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  else if (chunk instanceof ArrayBuffer) buf = Buffer.from(chunk);
  if (!buf || !buf.length || buf.length > MAX_UPLOAD_CHUNK_BYTES) return null;
  return buf;
}

function createUploadStore({ now = Date.now } = {}) {
  const pending = new Map();   // sender + '\n' + id → { sender, chunks, bytes, lastAt }
  let totalBytes = 0;
  const key = (sender, id) => sender + '\n' + id;
  const remove = (k) => {
    const u = pending.get(k);
    if (!u) return null;
    pending.delete(k);
    totalBytes -= u.bytes;
    return u;
  };

  return {
    // Adds one chunk. Returns false (and drops the whole upload, if it grew past
    // a limit) when the chunk is refused.
    addChunk(sender, uploadId, chunk) {
      if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) return false;
      const buf = chunkBuffer(chunk);
      if (!buf) { remove(key(sender, uploadId)); return false; }
      const k = key(sender, uploadId);
      let u = pending.get(k);
      if (!u) {
        this.sweep();
        if (pending.size >= MAX_UPLOADS_TOTAL) return false;
        let mine = 0;
        for (const v of pending.values()) if (v.sender === sender) mine++;
        if (mine >= MAX_UPLOADS_PER_SENDER) return false;
        u = { sender, chunks: [], bytes: 0, lastAt: now() };
        pending.set(k, u);
      }
      if (u.bytes + buf.length > MAX_UPLOAD_BYTES || totalBytes + buf.length > MAX_PENDING_UPLOAD_BYTES) {
        remove(k);
        return false;
      }
      u.chunks.push(buf);
      u.bytes += buf.length;
      totalBytes += buf.length;
      u.lastAt = now();
      return true;
    },
    // Removes and returns the upload ({ chunks, bytes }), or null. Only the page
    // that sent the chunks can take or abort them.
    take(sender, uploadId) {
      if (typeof uploadId !== 'string') return null;
      return remove(key(sender, uploadId));
    },
    abort(sender, uploadId) {
      if (typeof uploadId === 'string') remove(key(sender, uploadId));
    },
    // Everything a page left behind, when it goes away.
    dropSender(sender) {
      for (const [k, u] of pending) if (u.sender === sender) remove(k);
    },
    sweep() {
      const cutoff = now() - UPLOAD_IDLE_MS;
      for (const [k, u] of pending) if (u.lastAt < cutoff) remove(k);
    },
    get count() { return pending.size; },
    get totalBytes() { return totalBytes; },
  };
}

// Thumbnails are 96 px canvases encoded with toDataURL('image/jpeg', 0.5): a
// few KB. PNG is accepted as well because that is what a canvas falls back to;
// an uncompressed 96x96 PNG is still under this cap.
const MAX_THUMB_DATA_URL_CHARS = 64 * 1024;
const THUMB_DATA_URL_RE = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/;

// The decoded thumbnail, or null if the data URL is not one the feature makes.
function thumbFromDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_THUMB_DATA_URL_CHARS) return null;
  const m = THUMB_DATA_URL_RE.exec(dataUrl);
  if (!m) return null;
  const bytes = Buffer.from(m[2], 'base64');
  const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng = bytes.length > 8 && bytes.toString('latin1', 1, 4) === 'PNG';
  if (m[1] === 'jpeg' ? !isJpeg : !isPng) return null;
  return bytes;
}

module.exports = {
  MAX_UPLOAD_BYTES, MAX_UPLOAD_CHUNK_BYTES, MAX_UPLOADS_PER_SENDER, MAX_UPLOADS_TOTAL,
  MAX_PENDING_UPLOAD_BYTES, UPLOAD_IDLE_MS, MAX_THUMB_DATA_URL_CHARS,
  chunkBuffer, createUploadStore, thumbFromDataUrl,
};
