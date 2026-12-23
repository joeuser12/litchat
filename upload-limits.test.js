const { test, expect, describe } = require('bun:test');
const L = require('./upload-limits');
const { createUploadStore, chunkBuffer, thumbFromDataUrl } = L;

const MiB = 1024 * 1024;
const bytes = n => new Uint8Array(n);

describe('chunks', () => {
  test('binary chunks are wrapped without a copy', () => {
    const u = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
    const b = chunkBuffer(u);
    expect([...b]).toEqual([2, 3]);
    u[0] = 9;
    expect(b[0]).toBe(9);
    expect([...chunkBuffer(new Uint8Array([5]).buffer)]).toEqual([5]);
  });

  test('strings, arrays, objects, empty and oversized chunks are refused', () => {
    for (const c of ['abc', [1, 2, 3], { length: 3 }, null, undefined, 42, bytes(0), bytes(L.MAX_UPLOAD_CHUNK_BYTES + 1)])
      expect(chunkBuffer(c)).toBe(null);
    expect(chunkBuffer(bytes(L.MAX_UPLOAD_CHUNK_BYTES))).not.toBe(null);
  });
});

describe('upload store', () => {
  test('collects chunks and hands them over once, only to the page that sent them', () => {
    const s = createUploadStore();
    expect(s.addChunk(1, 'u1', bytes(10))).toBe(true);
    expect(s.addChunk(1, 'u1', bytes(5))).toBe(true);
    expect(s.totalBytes).toBe(15);
    expect(s.take(2, 'u1')).toBe(null);
    const u = s.take(1, 'u1');
    expect(u.bytes).toBe(15);
    expect(u.chunks.length).toBe(2);
    expect(s.take(1, 'u1')).toBe(null);
    expect(s.totalBytes).toBe(0);
  });

  test('upload ids must be short and plain', () => {
    const s = createUploadStore();
    for (const id of ['', 'a'.repeat(65), 'a/b', 'a\nb', 42, null, {}])
      expect(s.addChunk(1, id, bytes(1))).toBe(false);
    expect(s.addChunk(1, 'u' + 'a'.repeat(63), bytes(1))).toBe(true);
  });

  test('a refused chunk drops the upload it belongs to', () => {
    const s = createUploadStore();
    s.addChunk(1, 'u1', bytes(10));
    expect(s.addChunk(1, 'u1', 'not bytes')).toBe(false);
    expect(s.take(1, 'u1')).toBe(null);
    expect(s.totalBytes).toBe(0);
  });

  test('uploads open at once are limited per page and in all', () => {
    const s = createUploadStore();
    for (let i = 0; i < L.MAX_UPLOADS_PER_SENDER; i++) expect(s.addChunk(1, 'a' + i, bytes(1))).toBe(true);
    expect(s.addChunk(1, 'more', bytes(1))).toBe(false);
    expect(s.addChunk(1, 'a0', bytes(1))).toBe(true);   // an open upload can still grow
    let sender = 2;
    while (s.count < L.MAX_UPLOADS_TOTAL) expect(s.addChunk(sender++, 'b', bytes(1))).toBe(true);
    expect(s.addChunk(sender, 'b', bytes(1))).toBe(false);
    s.abort(1, 'a0');
    expect(s.addChunk(sender, 'b', bytes(1))).toBe(true);
  });

  test('one file cannot pass the size limit', () => {
    const s = createUploadStore();
    const chunk = bytes(L.MAX_UPLOAD_CHUNK_BYTES);
    let n = 0;
    while (s.addChunk(1, 'big', chunk)) n++;
    expect(n * L.MAX_UPLOAD_CHUNK_BYTES).toBeLessThanOrEqual(L.MAX_UPLOAD_BYTES);
    expect(s.take(1, 'big')).toBe(null);   // dropped, not left half-full
    expect(s.totalBytes).toBe(0);
  });

  test('all uploads together cannot pass the memory limit', () => {
    const s = createUploadStore();
    const chunk = bytes(L.MAX_UPLOAD_CHUNK_BYTES);
    let total = 0, id = 0, refused = false;
    for (let sender = 1; sender <= L.MAX_UPLOADS_TOTAL && !refused; sender++) {
      for (let i = 0; i < L.MAX_UPLOAD_BYTES / L.MAX_UPLOAD_CHUNK_BYTES; i++) {
        if (!s.addChunk(sender, 'x' + id, chunk)) { refused = true; break; }
        total += chunk.length;
      }
      id++;
    }
    expect(refused).toBe(true);
    expect(s.totalBytes).toBeLessThanOrEqual(L.MAX_PENDING_UPLOAD_BYTES);
    expect(L.MAX_PENDING_UPLOAD_BYTES).toBeGreaterThanOrEqual(L.MAX_UPLOAD_BYTES);
  });

  test('abandoned uploads are swept after the idle time; a closed page loses its leftovers', () => {
    let t = 1000;
    const s = createUploadStore({ now: () => t });
    s.addChunk(1, 'old', bytes(3));
    t += L.UPLOAD_IDLE_MS - 1;
    s.addChunk(1, 'new', bytes(4));
    s.sweep();
    expect(s.count).toBe(2);
    t += 2;
    s.sweep();
    expect(s.count).toBe(1);
    expect(s.totalBytes).toBe(4);
    s.addChunk(2, 'other', bytes(1));
    s.dropSender(1);
    expect(s.count).toBe(1);
    expect(s.take(2, 'other').bytes).toBe(1);
  });
});

describe('thumbnails', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

  test('JPEG and PNG data URLs from a canvas are accepted', () => {
    expect(thumbFromDataUrl('data:image/jpeg;base64,' + jpeg.toString('base64'))).toEqual(jpeg);
    expect(thumbFromDataUrl('data:image/png;base64,' + png.toString('base64'))).toEqual(png);
  });

  test('other types, wrong contents, bad base64 and oversized URLs are refused', () => {
    expect(thumbFromDataUrl('data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64'))).toBe(null);
    expect(thumbFromDataUrl('data:image/webp;base64,' + jpeg.toString('base64'))).toBe(null);
    expect(thumbFromDataUrl('data:image/jpeg;base64,' + png.toString('base64'))).toBe(null);
    expect(thumbFromDataUrl('data:image/jpeg;base64,/9j/4A==\n')).toBe(null);
    expect(thumbFromDataUrl('data:image/jpeg;base64,/9j/*A==')).toBe(null);
    expect(thumbFromDataUrl('/9j/4AEC')).toBe(null);
    expect(thumbFromDataUrl(42)).toBe(null);
    const big = 'data:image/jpeg;base64,/9j/' + 'A'.repeat(L.MAX_THUMB_DATA_URL_CHARS);
    expect(thumbFromDataUrl(big)).toBe(null);
  });

  test('a real 96 px thumbnail fits comfortably', () => {
    // An uncompressed 96x96 RGBA PNG would be about 37 KB, 49 K characters in base64.
    expect(Math.ceil((96 * 96 * 4 + 1000) / 3) * 4).toBeLessThan(L.MAX_THUMB_DATA_URL_CHARS);
  });
});
