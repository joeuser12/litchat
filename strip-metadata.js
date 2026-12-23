// Removes the hidden information a photo or video carries before it is uploaded:
// location (GPS), camera make and model, capture time, editing software, embedded
// thumbnails, comments. Phone photos carry all of these, and the person who opens
// the link would otherwise get them with the picture.
//
// The file is never re-encoded. Only metadata blocks are taken out; the encoded
// picture data is copied byte for byte. What a picture needs to display correctly
// is kept: the colour profile and the orientation (re-written as a minimal EXIF
// block that holds nothing else, because without it a phone photo shows rotated).
//
// The output depends only on the input bytes, so the same file always gives the
// same result (the image host recognises identical files and reuses the link).
//
// Fails closed: a file of a handled type that cannot be parsed throws, so it is
// never uploaded as it is. Types that cannot be cleaned reliably throw too. The
// error message is written for the user ("Upload failed: <message>").
//
// Every loop is bounded by the buffer length and every length field is checked,
// because the file comes from the chat page.
//
// No electron import: tested on its own by strip-metadata.test.js.

class MetadataError extends Error {
  constructor(message) { super(message); this.name = 'MetadataError'; }
}

function unreadable(kind) {
  return new MetadataError(`the file could not be read as a ${kind} (it may be damaged or incomplete), so it was not sent`);
}

const UNSUPPORTED_MSG = 'this kind of file cannot be cleaned of hidden details such as its location, so it was not sent. ' +
  'Photos can be JPEG, PNG, GIF or WebP, videos MP4 or MOV';
const HEIF_MSG = 'HEIC, HEIF and AVIF photos cannot be cleaned of hidden details such as their location, so it was not sent. ' +
  'Save or export the photo as JPEG and send that';

// ── EXIF orientation ─────────────────────────────────────────────────────────

// The Orientation tag (0x0112) from IFD0 of a TIFF-structured EXIF block, or 0
// if there is none or it cannot be read. A damaged EXIF block is not an error:
// it is being removed anyway.
function exifOrientation(tiff) {
  if (!tiff || tiff.length < 8) return 0;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!le && !be) return 0;
  const u16 = o => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = o => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (u16(2) !== 42) return 0;
  const ifd = u32(4);
  if (ifd < 8 || ifd + 2 > tiff.length) return 0;
  const n = u16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > tiff.length) return 0;
    if (u16(e) !== 0x0112) continue;
    if (u16(e + 2) !== 3 || u32(e + 4) !== 1) return 0;   // SHORT, one value
    const v = u16(e + 8);
    return v >= 1 && v <= 8 ? v : 0;
  }
  return 0;
}

// A TIFF block that holds only the orientation, always big-endian so the bytes
// depend on nothing but the value.
function orientationTiff(orientation) {
  const b = Buffer.alloc(26);
  b.write('MM', 0, 'latin1');
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);            // IFD0 offset
  b.writeUInt16BE(1, 8);            // one entry
  b.writeUInt16BE(0x0112, 10);      // Orientation
  b.writeUInt16BE(3, 12);           // SHORT
  b.writeUInt32BE(1, 14);           // count
  b.writeUInt16BE(orientation, 18); // value, left-justified; 20..21 stay 0
  b.writeUInt32BE(0, 22);           // no next IFD
  return b;
}

// Orientation 1 is the default, so it needs no block at all.
const needsOrientation = o => o >= 2 && o <= 8;

// ── JPEG ─────────────────────────────────────────────────────────────────────

const startsWith = (buf, str, at = 0) =>
  buf.length >= at + str.length && buf.toString('latin1', at, at + str.length) === str;

function isSof(m) {
  return m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
}

// Kept: the JFIF header, ICC colour profile (APP2 "ICC_PROFILE"), the Adobe
// segment (APP14, needed to decode CMYK/YCCK colour) and every non-APP segment
// (tables, frame, scans). Dropped: EXIF (with GPS, maker notes and its embedded
// thumbnail), XMP and extended XMP, IPTC/Photoshop (APP13), MPF and its extra
// images (APP2), JFXX thumbnails, every other APPn, comments, and anything after
// the end-of-image marker (phones append depth maps and gain maps there, each
// with its own EXIF).
function stripJpeg(buf) {
  const len = buf.length;
  const kept = [buf.subarray(0, 2)];
  let p = 2;
  let orientation = 0;
  let sawExif = false, sawFrame = false, sawScan = false, done = false;

  while (p < len) {
    if (buf[p] !== 0xff) throw unreadable('JPEG');
    // Fill bytes (0xFF) may precede a marker.
    while (p + 1 < len && buf[p + 1] === 0xff) p++;
    if (p + 1 >= len) throw unreadable('JPEG');
    const m = buf[p + 1];
    if (m === 0xd9) { kept.push(buf.subarray(p, p + 2)); done = true; break; }
    if (m === 0xd8 || m === 0x00) throw unreadable('JPEG');
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {   // markers without a length
      kept.push(buf.subarray(p, p + 2));
      p += 2;
      continue;
    }
    if (p + 4 > len) throw unreadable('JPEG');
    const segLen = buf.readUInt16BE(p + 2);
    if (segLen < 2 || p + 2 + segLen > len) throw unreadable('JPEG');
    const segEnd = p + 2 + segLen;
    const payload = buf.subarray(p + 4, segEnd);
    let keep;
    if (m === 0xe0) keep = startsWith(payload, 'JFIF\0');
    else if (m === 0xe1) {
      if (!sawExif && startsWith(payload, 'Exif\0')) {
        sawExif = true;
        orientation = exifOrientation(payload.subarray(6));
      }
      keep = false;
    }
    else if (m === 0xe2) keep = startsWith(payload, 'ICC_PROFILE\0');
    else if (m === 0xee) keep = startsWith(payload, 'Adobe');
    else if ((m >= 0xe3 && m <= 0xef) || m === 0xfe) keep = false;
    else keep = true;
    if (isSof(m)) sawFrame = true;
    if (keep) kept.push(buf.subarray(p, segEnd));
    p = segEnd;

    if (m === 0xda) {
      // Entropy-coded scan data runs to the next marker that is not a stuffed
      // 0xFF00, a restart marker or a fill byte. It is copied unchanged.
      if (!sawFrame) throw unreadable('JPEG');
      sawScan = true;
      let q = p;
      for (;;) {
        if (q + 1 >= len) throw unreadable('JPEG');
        if (buf[q] === 0xff) {
          const n = buf[q + 1];
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { q += 2; continue; }
          if (n === 0xff) { q += 1; continue; }
          break;
        }
        q++;
      }
      kept.push(buf.subarray(p, q));
      p = q;
    }
  }
  if (!done || !sawFrame || !sawScan) throw unreadable('JPEG');

  if (needsOrientation(orientation)) {
    const tiff = orientationTiff(orientation);
    const seg = Buffer.alloc(4 + 6 + tiff.length);
    seg[0] = 0xff; seg[1] = 0xe1;
    seg.writeUInt16BE(2 + 6 + tiff.length, 2);
    seg.write('Exif\0\0', 4, 'latin1');
    tiff.copy(seg, 10);
    // After the JFIF header if there is one, as the formats expect.
    const at = kept.length > 1 && kept[1][1] === 0xe0 ? 2 : 1;
    kept.splice(at, 0, seg);
  }
  return Buffer.concat(kept);
}

// ── PNG ──────────────────────────────────────────────────────────────────────

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Ancillary chunks that affect how the picture looks or animates. Every other
// ancillary chunk is dropped: eXIf, tEXt, iTXt, zTXt, tIME, and private ones
// (editors and phones invent their own). Critical chunks are always kept.
const PNG_KEEP = new Set([
  'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'mDCV', 'cLLI', 'mDCv', 'cLLi',
  'sBIT', 'bKGD', 'pHYs', 'hIST', 'sPLT', 'acTL', 'fcTL', 'fdAT',
]);

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function stripPng(buf) {
  const len = buf.length;
  const kept = [PNG_SIG];
  let p = 8;
  let orientation = 0, sawExif = false, sawIdat = false, done = false;
  let firstIdat = -1;
  while (p < len) {
    if (p + 12 > len) throw unreadable('PNG');
    const L = buf.readUInt32BE(p);
    if (L > 0x7fffffff || p + 12 + L > len) throw unreadable('PNG');
    const type = buf.toString('latin1', p + 4, p + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) throw unreadable('PNG');
    if (p === 8 && type !== 'IHDR') throw unreadable('PNG');
    const end = p + 12 + L;
    const critical = (buf[p + 4] & 0x20) === 0;
    if (type === 'eXIf' && !sawExif) {
      sawExif = true;
      orientation = exifOrientation(buf.subarray(p + 8, p + 8 + L));
    }
    if (type === 'IDAT') {
      sawIdat = true;
      if (firstIdat < 0) firstIdat = kept.length;
    }
    if (critical || PNG_KEEP.has(type)) kept.push(buf.subarray(p, end));
    p = end;
    if (type === 'IEND') { done = true; break; }   // anything after it is dropped
  }
  if (!done || !sawIdat) throw unreadable('PNG');
  if (needsOrientation(orientation)) kept.splice(firstIdat, 0, pngChunk('eXIf', orientationTiff(orientation)));
  return Buffer.concat(kept);
}

// ── WebP ─────────────────────────────────────────────────────────────────────

// Kept: the extended header (with its flags corrected), colour profile,
// animation, alpha and image data. EXIF is replaced by the orientation-only
// block (or removed), XMP and unknown chunks are removed.
const WEBP_KEEP = new Set(['VP8X', 'ICCP', 'ANIM', 'ANMF', 'ALPH', 'VP8 ', 'VP8L']);
const WEBP_IMAGE = new Set(['ANMF', 'VP8 ', 'VP8L']);

function riffChunk(fourcc, data) {
  const pad = data.length & 1;
  const out = Buffer.alloc(8 + data.length + pad);
  out.write(fourcc, 0, 'latin1');
  out.writeUInt32LE(data.length, 4);
  data.copy(out, 8);
  return out;
}

function stripWebp(buf) {
  const len = buf.length;
  if (len < 20) throw unreadable('WebP');
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 4 || 8 + riffSize > len) throw unreadable('WebP');
  const end = 8 + riffSize;   // bytes after the RIFF container are dropped
  const chunks = [];
  let orientation = 0, sawExif = false, sawImage = false, vp8x = null;
  let p = 12;
  while (p < end) {
    if (p + 8 > end) throw unreadable('WebP');
    const fourcc = buf.toString('latin1', p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    if (p + 8 + size > end) throw unreadable('WebP');
    const data = buf.subarray(p + 8, p + 8 + size);
    if (p === 12 && fourcc !== 'VP8X' && fourcc !== 'VP8 ' && fourcc !== 'VP8L') throw unreadable('WebP');
    if (fourcc === 'EXIF' && !sawExif) {
      sawExif = true;
      // Some writers put the JPEG-style "Exif\0\0" prefix in front of the TIFF data.
      orientation = exifOrientation(startsWith(data, 'Exif\0\0') ? data.subarray(6) : data);
    }
    if (WEBP_IMAGE.has(fourcc)) sawImage = true;
    if (fourcc === 'VP8X') {
      if (p !== 12 || size < 10) throw unreadable('WebP');
      vp8x = Buffer.from(data);   // a copy: its flags are changed below
      chunks.push(null);          // written below, once the flags are known
    } else if (WEBP_KEEP.has(fourcc)) {
      chunks.push(riffChunk(fourcc, data));
    }
    // Chunks are padded to an even size; the last pad byte may be missing.
    p += 8 + size + (size & 1);
  }
  if (!sawImage) throw unreadable('WebP');

  const keepOrientation = vp8x && needsOrientation(orientation);
  if (vp8x) {
    vp8x[0] = (vp8x[0] & ~(0x08 | 0x04)) | (keepOrientation ? 0x08 : 0);   // EXIF, XMP flags
    chunks[0] = riffChunk('VP8X', vp8x);
  }
  if (keepOrientation) chunks.push(riffChunk('EXIF', orientationTiff(orientation)));
  const bodyLen = chunks.reduce((n, c) => n + c.length, 0);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(4 + bodyLen, 4);
  head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, ...chunks]);
}

// ── GIF ──────────────────────────────────────────────────────────────────────

// Kept: header, colour tables, images, graphic control and plain-text
// extensions, and the looping extension (NETSCAPE2.0 / ANIMEXTS1.0). Dropped:
// comments, every other application extension (XMP among them), unknown
// extensions, and anything after the trailer.
const GIF_LOOP_APPS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);

function stripGif(buf) {
  const len = buf.length;
  if (len < 13) throw unreadable('GIF');
  const skipSubBlocks = q => {
    for (;;) {
      if (q >= len) throw unreadable('GIF');
      const n = buf[q];
      q += 1;
      if (n === 0) return q;
      q += n;
    }
  };
  let p = 13;
  if (buf[10] & 0x80) p += 3 * (1 << ((buf[10] & 7) + 1));
  if (p > len) throw unreadable('GIF');
  const kept = [buf.subarray(0, p)];
  let sawImage = false, done = false;
  while (p < len) {
    const b = buf[p];
    if (b === 0x3b) { kept.push(buf.subarray(p, p + 1)); done = true; break; }
    const start = p;
    if (b === 0x2c) {
      if (p + 10 > len) throw unreadable('GIF');
      const packed = buf[p + 9];
      p += 10;
      if (packed & 0x80) p += 3 * (1 << ((packed & 7) + 1));
      p += 1;   // LZW minimum code size
      if (p > len) throw unreadable('GIF');
      p = skipSubBlocks(p);
      kept.push(buf.subarray(start, p));
      sawImage = true;
    } else if (b === 0x21) {
      if (p + 2 > len) throw unreadable('GIF');
      const label = buf[p + 1];
      let keep = label === 0xf9 || label === 0x01;
      if (label === 0xff) {
        const n = buf[p + 2];
        keep = n === 11 && p + 14 <= len && GIF_LOOP_APPS.has(buf.toString('latin1', p + 3, p + 14));
      }
      p = skipSubBlocks(p + 2);
      if (keep) kept.push(buf.subarray(start, p));
    } else {
      throw unreadable('GIF');
    }
  }
  if (!done || !sawImage) throw unreadable('GIF');
  return Buffer.concat(kept);
}

// ── MP4 / MOV (ISO base media) ───────────────────────────────────────────────

// Video is cleaned in place without changing any length, because the sample
// tables point at absolute byte offsets in the file: a metadata box becomes a
// 'free' box of the same size with its contents zeroed. That covers the places
// phones write location, make, model and software (udta, meta, XMP uuid boxes,
// at file, movie and track level). The creation and modification times in the
// movie, track and media headers are zeroed. The samples of timed metadata
// tracks (handler 'meta': per-frame GPS from action cameras and some phones)
// are zeroed too. The audio and video samples are not touched.

const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'mif2', 'avif', 'avis', 'avio']);
const QT_FIRST_BOXES = new Set(['moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);
const META_BOXES = new Set(['udta', 'meta', 'uuid']);

function* boxes(buf, start, end) {
  let p = start;
  while (p < end) {
    if (p + 8 > end) throw unreadable('video');
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) throw unreadable('video');
      const big = buf.readBigUInt64BE(p + 8);
      if (big > BigInt(end - p)) throw unreadable('video');
      size = Number(big);
      hdr = 16;
    } else if (size === 0) {
      size = end - p;   // runs to the end of its container
    }
    if (size < hdr || p + size > end) throw unreadable('video');
    yield { type, start: p, hdr, end: p + size };
    p += size;
  }
}

function blankBox(buf, box) {
  buf.write('free', box.start + 4, 'latin1');
  buf.fill(0, box.start + box.hdr, box.end);
}

function zeroTimes(buf, box) {
  const ps = box.start + box.hdr;
  if (ps + 4 > box.end) throw unreadable('video');
  const n = buf[ps] === 1 ? 16 : 8;   // version 1: 64-bit times
  if (ps + 4 + n > box.end) throw unreadable('video');
  buf.fill(0, ps + 4, ps + 4 + n);
}

// Sample tables are read straight from the file, not copied into arrays: a
// hostile file could declare tens of millions of entries.
function tableReader(buf, box, kind) {
  const ps = box.start + box.hdr;
  const plen = box.end - ps;
  if (kind === 'stco' || kind === 'co64') {
    const w = kind === 'stco' ? 4 : 8;
    if (plen < 8) throw unreadable('video');
    const count = buf.readUInt32BE(ps + 4);
    if (count > (plen - 8) / w) throw unreadable('video');
    return { count, at: i => (w === 4 ? buf.readUInt32BE(ps + 8 + i * 4) : Number(buf.readBigUInt64BE(ps + 8 + i * 8))) };
  }
  if (kind === 'stsc') {
    if (plen < 8) throw unreadable('video');
    const count = buf.readUInt32BE(ps + 4);
    if (count > (plen - 8) / 12) throw unreadable('video');
    return { count, first: i => buf.readUInt32BE(ps + 8 + i * 12), spc: i => buf.readUInt32BE(ps + 12 + i * 12) };
  }
  if (kind === 'stsz') {
    if (plen < 12) throw unreadable('video');
    const fixed = buf.readUInt32BE(ps + 4);
    const count = buf.readUInt32BE(ps + 8);
    if (!fixed && count > (plen - 12) / 4) throw unreadable('video');
    return { count, fixed, at: i => buf.readUInt32BE(ps + 12 + i * 4) };
  }
  // stz2: compact sample sizes
  if (plen < 12) throw unreadable('video');
  const field = buf[ps + 7];
  const count = buf.readUInt32BE(ps + 8);
  if ((field !== 4 && field !== 8 && field !== 16) || count > ((plen - 12) * 8) / field) throw unreadable('video');
  const o = ps + 12;
  return {
    count, fixed: 0,
    at: field === 16 ? i => buf.readUInt16BE(o + i * 2)
      : field === 8 ? i => buf[o + i]
      : i => (buf[o + (i >> 1)] >> (i & 1 ? 0 : 4)) & 0x0f,
  };
}

// Zeroes every sample of a timed metadata track in place.
function zeroTrackSamples(buf, t) {
  if (!t.stco || !t.stsc || !t.stsz) throw unreadable('video');
  const offsets = tableReader(buf, t.stco, t.stco.type);
  const stsc = tableReader(buf, t.stsc, 'stsc');
  const sizes = tableReader(buf, t.stsz, t.stsz.type);
  let sampleIdx = 0, entry = -1, spc = 0;
  // Real samples never overlap, so together they cannot be larger than the
  // file. Counting stops a hostile table from zeroing the same bytes forever.
  let budget = buf.length;
  for (let c = 0; c < offsets.count && sampleIdx < sizes.count; c++) {
    // Samples per chunk come from the last stsc entry whose first chunk
    // (1-based) is at or before this one; entries are in increasing order.
    while (entry + 1 < stsc.count && stsc.first(entry + 1) <= c + 1) spc = stsc.spc(++entry);
    let off = offsets.at(c);
    const n = Math.min(spc, sizes.count - sampleIdx);
    if (sizes.fixed) {
      const bytes = n * sizes.fixed;
      budget -= bytes;
      if (budget < 0 || off + bytes > buf.length) throw unreadable('video');
      buf.fill(0, off, off + bytes);
      sampleIdx += n;
    } else {
      for (let s = 0; s < n; s++) {
        const sz = sizes.at(sampleIdx++);
        budget -= sz;
        if (budget < 0 || off + sz > buf.length) throw unreadable('video');
        buf.fill(0, off, off + sz);
        off += sz;
      }
    }
  }
}

function readSampleTables(buf, stbl, t) {
  for (const b of boxes(buf, stbl.start + stbl.hdr, stbl.end)) {
    if (b.type === 'stco' || b.type === 'co64') t.stco = b;
    else if (b.type === 'stsc') t.stsc = b;
    else if (b.type === 'stsz' || b.type === 'stz2') t.stsz = b;
  }
}

function cleanTrak(buf, trak, metaTracks) {
  const t = { handler: null };
  for (const b of boxes(buf, trak.start + trak.hdr, trak.end)) {
    if (b.type === 'tkhd') zeroTimes(buf, b);
    else if (META_BOXES.has(b.type)) blankBox(buf, b);
    else if (b.type === 'mdia') {
      for (const m of boxes(buf, b.start + b.hdr, b.end)) {
        if (m.type === 'mdhd') zeroTimes(buf, m);
        else if (m.type === 'hdlr') {
          if (m.end - (m.start + m.hdr) < 12) throw unreadable('video');
          t.handler = buf.toString('latin1', m.start + m.hdr + 8, m.start + m.hdr + 12);
        } else if (META_BOXES.has(m.type)) blankBox(buf, m);
        else if (m.type === 'minf') {
          for (const s of boxes(buf, m.start + m.hdr, m.end)) {
            if (s.type === 'stbl') readSampleTables(buf, s, t);
          }
        }
      }
    }
  }
  if (t.handler === 'meta') metaTracks.push(t);
}

function stripIsoBmff(buf) {
  const len = buf.length;
  let sawMoov = false, fragmented = false;
  const metaTracks = [];
  for (const box of boxes(buf, 0, len)) {
    if (box.type === 'ftyp') {
      const ps = box.start + box.hdr;
      for (let o = ps; o + 4 <= box.end; o += 4) {
        if (o === ps + 4) continue;   // minor version
        if (HEIF_BRANDS.has(buf.toString('latin1', o, o + 4))) throw new MetadataError(HEIF_MSG);
      }
    } else if (box.type === 'moov') {
      sawMoov = true;
      for (const b of boxes(buf, box.start + box.hdr, box.end)) {
        if (b.type === 'mvhd') zeroTimes(buf, b);
        else if (b.type === 'trak') cleanTrak(buf, b, metaTracks);
        else if (META_BOXES.has(b.type)) blankBox(buf, b);
      }
    } else if (box.type === 'moof') {
      fragmented = true;
    } else if (META_BOXES.has(box.type)) {
      blankBox(buf, box);
    }
  }
  if (!sawMoov) throw unreadable('video');
  // In a fragmented file the samples of a metadata track live in the fragments,
  // which are not walked here: refuse rather than send them.
  if (metaTracks.length && fragmented) throw new MetadataError(UNSUPPORTED_MSG);
  for (const t of metaTracks) zeroTrackSamples(buf, t);
  return buf;
}

// ── Entry point ──────────────────────────────────────────────────────────────

// The format, from the file's first bytes. The MIME type the page reports comes
// from the file name and is not trusted.
function detectType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return 'png';
  if (startsWith(buf, 'GIF87a') || startsWith(buf, 'GIF89a')) return 'gif';
  if (startsWith(buf, 'RIFF') && startsWith(buf, 'WEBP', 8)) return 'webp';
  if (buf.length >= 8 && (startsWith(buf, 'ftyp', 4) || QT_FIRST_BOXES.has(buf.toString('latin1', 4, 8)))) return 'isobmff';
  return null;
}

// Returns the cleaned file. For video the input buffer itself is cleaned and
// returned (a copy of a file of hundreds of MB would double the memory used);
// pass { inPlace: false } to leave it alone. Pictures always come back as a new
// buffer. Throws MetadataError with a message for the user.
function stripMetadata(input, { inPlace = false } = {}) {
  if (!Buffer.isBuffer(input) || !input.length) throw new MetadataError('the file is empty');
  switch (detectType(input)) {
    case 'jpeg': return stripJpeg(input);
    case 'png': return stripPng(input);
    case 'gif': return stripGif(input);
    case 'webp': return stripWebp(input);
    case 'isobmff': return stripIsoBmff(inPlace ? input : Buffer.from(input));
    default: throw new MetadataError(UNSUPPORTED_MSG);
  }
}

module.exports = { stripMetadata, detectType, exifOrientation, MetadataError, crc32 };
