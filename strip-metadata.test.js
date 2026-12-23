const { test, expect, describe } = require('bun:test');
const { stripMetadata, detectType, exifOrientation, MetadataError, crc32 } = require('./strip-metadata');

// Every fixture is assembled here, byte by byte. Each metadata block carries the
// word SECRET so a single search shows whether any of it survived.
const SECRET = 'SECRET';
const has = (buf, s) => buf.indexOf(Buffer.from(s, 'latin1')) !== -1;
const B = (...parts) => Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
const u16be = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32be = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u32le = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

// A little-endian TIFF/EXIF block: IFD0 with Make, Orientation and a GPS IFD
// pointer; the GPS IFD holds a latitude reference and a latitude; IFD1 points at
// an embedded thumbnail.
function exifTiff(orientation = 6) {
  const b = Buffer.alloc(200);
  b.write('II', 0, 'latin1'); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4);
  let p = 8;
  b.writeUInt16LE(3, p); p += 2;
  const entry = (tag, type, count, value) => { b.writeUInt16LE(tag, p); b.writeUInt16LE(type, p + 2); b.writeUInt32LE(count, p + 4); b.writeUInt32LE(value, p + 8); p += 12; };
  entry(0x010f, 2, 10, 100);            // Make → offset 100
  entry(0x0112, 3, 1, orientation);     // Orientation (SHORT, in place)
  entry(0x8825, 4, 1, 120);             // GPS IFD → 120
  b.writeUInt32LE(160, p);              // IFD1 at 160
  b.write('SECRETCAM\0', 100, 'latin1');
  b.writeUInt16LE(1, 120);              // GPS IFD: one entry
  b.writeUInt16LE(0x0001, 122); b.writeUInt16LE(2, 124); b.writeUInt32LE(2, 126); b.write('N\0', 130, 'latin1');
  b.write('SECRETGPS', 140, 'latin1');
  b.writeUInt16LE(0, 160);              // IFD1 with no entries, then thumbnail bytes
  b.write('SECRETTHUMB', 170, 'latin1');
  return b;
}

const seg = (marker, payload) => B([0xff, marker], u16be(payload.length + 2), payload);

// The scan: entropy data with a stuffed 0xFF00 and a restart marker inside it.
const SCAN = B([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a, 0xff, 0x00]);
const ICC = B('ICC_PROFILE\0', [1, 1], 'colour-profile-bytes');

function jpeg({ orientation = 6 } = {}) {
  return B(
    [0xff, 0xd8],
    seg(0xe0, B('JFIF\0', [1, 2, 0, 0, 1, 0, 1, 0, 0])),
    seg(0xe1, B('Exif\0\0', exifTiff(orientation))),
    seg(0xe1, B('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SECRETXMP</x:xmpmeta>')),
    seg(0xe2, ICC),
    seg(0xe2, B('MPF\0SECRETMPF')),
    seg(0xed, B('Photoshop 3.0\0SECRETIPTC')),
    seg(0xfe, B('SECRETCOMMENT')),
    seg(0xdb, B([0], Buffer.alloc(64, 1))),                         // DQT
    seg(0xc0, B([8, 0, 16, 0, 16, 1, 1, 0x11, 0])),                 // SOF0
    seg(0xc4, B([0], Buffer.alloc(16, 0), [0])),                    // DHT
    seg(0xda, B([1, 1, 0, 0, 63, 0])),                              // SOS
    SCAN,
    [0xff, 0xd9],
    'SECRETTRAILER',                                                // appended second image
  );
}

// The TIFF block inside a cleaned JPEG's APP1, or null.
function jpegExif(buf) {
  const i = buf.indexOf(Buffer.from('Exif\0\0', 'latin1'));
  if (i < 0) return null;
  const len = buf.readUInt16BE(i - 2);
  return buf.subarray(i + 6, i - 2 + len);
}

const expectRefused = (buf, pattern) => {
  let err;
  try { stripMetadata(buf); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(MetadataError);
  if (pattern) expect(err.message).toMatch(pattern);
};

describe('JPEG', () => {
  test('EXIF, GPS, maker data, thumbnail, XMP, IPTC, MPF, comments and trailing data are removed', () => {
    const src = jpeg();
    expect(has(src, SECRET)).toBe(true);
    const out = stripMetadata(src);
    expect(has(out, SECRET)).toBe(false);
    expect(has(out, 'http://ns.adobe.com')).toBe(false);
    expect(out.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
  });

  test('orientation survives as an EXIF block holding nothing else', () => {
    const tiff = jpegExif(stripMetadata(jpeg({ orientation: 6 })));
    expect(exifOrientation(tiff)).toBe(6);
    expect(tiff.length).toBe(26);
    // Right after the JFIF header.
    const out = stripMetadata(jpeg());
    const jfifEnd = 2 + 2 + out.readUInt16BE(4);
    expect(out[jfifEnd]).toBe(0xff);
    expect(out[jfifEnd + 1]).toBe(0xe1);
  });

  test('orientation 1 (the default) needs no EXIF block at all', () => {
    expect(jpegExif(stripMetadata(jpeg({ orientation: 1 })))).toBe(null);
  });

  test('the colour profile, tables, frame and scan data are kept byte for byte', () => {
    const src = jpeg(), out = stripMetadata(src);
    expect(has(out, 'ICC_PROFILE\0\x01\x01colour-profile-bytes')).toBe(true);
    const from = b => b.indexOf(Buffer.from([0xff, 0xdb]));
    const to = b => b.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2;
    expect(out.subarray(from(out), to(out))).toEqual(src.subarray(from(src), to(src)));
    expect(has(out, SCAN.toString('latin1'))).toBe(true);
  });

  test('deterministic, and cleaning a cleaned file changes nothing', () => {
    const a = stripMetadata(jpeg()), b = stripMetadata(jpeg());
    expect(a.equals(b)).toBe(true);
    expect(stripMetadata(a).equals(a)).toBe(true);
  });

  test('a big-endian EXIF block is read as well', () => {
    const t = Buffer.from('MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x03\0\0\0\0\0\0', 'latin1');
    expect(exifOrientation(t)).toBe(3);
  });

  test('truncated and inconsistent files are refused', () => {
    const src = jpeg();
    const eoi = src.lastIndexOf(Buffer.from([0xff, 0xd9]));
    expectRefused(src.subarray(0, eoi), /could not be read as a JPEG/);       // no end marker
    expectRefused(src.subarray(0, 30), /JPEG/);                               // cut inside a segment
    const bad = Buffer.from(src); bad.writeUInt16BE(0xfff0, 4);               // JFIF length past the end
    expectRefused(bad, /JPEG/);
    const noFrame = B([0xff, 0xd8], seg(0xda, B([1, 1, 0, 0, 63, 0])), SCAN, [0xff, 0xd9]);
    expectRefused(noFrame, /JPEG/);
    expectRefused(B([0xff, 0xd8, 0xff]), /JPEG/);
  });
});

// ── PNG ──────────────────────────────────────────────────────────────────────

function chunk(type, data) {
  const d = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
  const body = B(type, d);
  return B(u32be(d.length), body, u32be(crc32(body)));
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IDAT = 'compressed-pixels\xff\x00\x01';

function png({ orientation = 8 } = {}) {
  return B(
    PNG_SIG,
    chunk('IHDR', B(u32be(16), u32be(16), [8, 6, 0, 0, 0])),
    chunk('iCCP', 'profile\0\0zlib-profile-bytes'),
    chunk('sRGB', [0]),
    chunk('eXIf', exifTiff(orientation)),
    chunk('tEXt', 'Comment\0SECRETTEXT'),
    chunk('iTXt', 'XML:com.adobe.xmp\0\0\0\0\0SECRETITXT'),
    chunk('zTXt', 'Author\0\0SECRETZTXT'),
    chunk('tIME', B([0x07, 0xea, 12, 23, 10, 0, 0])),
    chunk('prVt', 'SECRETPRIVATE'),
    chunk('IDAT', IDAT),
    chunk('IEND', ''),
    'SECRETTRAILER',
  );
}

function pngChunks(buf) {
  const out = [];
  for (let p = 8; p < buf.length;) {
    const len = buf.readUInt32BE(p);
    out.push({ type: buf.toString('latin1', p + 4, p + 8), data: buf.subarray(p + 8, p + 8 + len), crc: buf.readUInt32BE(p + 8 + len), raw: buf.subarray(p, p + 12 + len) });
    p += 12 + len;
    if (out.at(-1).type === 'IEND') break;   // the fixture has bytes after it
  }
  return out;
}

describe('PNG', () => {
  test('crc32 matches the standard check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  test('eXIf, text, time and private chunks are removed; orientation is kept before the image data', () => {
    const out = stripMetadata(png());
    expect(has(out, SECRET)).toBe(false);
    const types = pngChunks(out).map(c => c.type);
    expect(types).toEqual(['IHDR', 'iCCP', 'sRGB', 'eXIf', 'IDAT', 'IEND']);
    const exif = pngChunks(out).find(c => c.type === 'eXIf');
    expect(exifOrientation(exif.data)).toBe(8);
    expect(exif.crc).toBe(crc32(B('eXIf', exif.data)));
  });

  test('colour profile and image data are byte-identical; output is deterministic', () => {
    const src = png(), out = stripMetadata(src);
    const pick = (b, t) => pngChunks(b).find(c => c.type === t).raw;
    expect(pick(out, 'IDAT')).toEqual(pick(src, 'IDAT'));
    expect(pick(out, 'iCCP')).toEqual(pick(src, 'iCCP'));
    expect(stripMetadata(png()).equals(out)).toBe(true);
    expect(stripMetadata(out).equals(out)).toBe(true);
  });

  test('no orientation means no eXIf chunk', () => {
    expect(pngChunks(stripMetadata(png({ orientation: 1 }))).map(c => c.type)).not.toContain('eXIf');
  });

  test('truncated and inconsistent files are refused', () => {
    const src = png();
    expectRefused(src.subarray(0, src.indexOf(Buffer.from('IEND')) - 4), /PNG/);
    const bad = Buffer.from(src); bad.writeUInt32BE(0x7ffffff0, 8);   // IHDR length far past the end
    expectRefused(bad, /PNG/);
    expectRefused(B(PNG_SIG, chunk('tEXt', 'x'), chunk('IHDR', Buffer.alloc(13)), chunk('IDAT', 'x'), chunk('IEND', '')), /PNG/);
    expectRefused(B(PNG_SIG, chunk('IHDR', Buffer.alloc(13)), chunk('IEND', '')), /PNG/);   // no image data
  });
});

// ── WebP ─────────────────────────────────────────────────────────────────────

const riff = (fourcc, data) => {
  const d = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
  return B(fourcc, u32le(d.length), d, d.length & 1 ? [0] : []);
};
const VP8L = 'lossless-bitstream';   // odd length: exercises the pad byte

function webp({ orientation = 6, exifPrefix = false } = {}) {
  const vp8x = B([0x20 | 0x10 | 0x08 | 0x04, 0, 0, 0], [15, 0, 0], [15, 0, 0]);
  const body = B(
    'WEBP',
    riff('VP8X', vp8x),
    riff('ICCP', 'icc-profile-bytes'),
    riff('ALPH', 'alpha!'),
    riff('VP8L', VP8L + 'x'),
    riff('EXIF', B(exifPrefix ? 'Exif\0\0' : '', exifTiff(orientation))),
    riff('XMP ', '<x:xmpmeta>SECRETXMP</x:xmpmeta>'),
    riff('JUNK', 'SECRETJUNK'),
  );
  return B('RIFF', u32le(body.length), body, 'SECRETTRAILER');
}

function webpChunks(buf) {
  const out = [];
  for (let p = 12; p + 8 <= buf.length;) {
    const size = buf.readUInt32LE(p + 4);
    out.push({ fourcc: buf.toString('latin1', p, p + 4), data: buf.subarray(p + 8, p + 8 + size) });
    p += 8 + size + (size & 1);
  }
  return out;
}

describe('WebP', () => {
  test('EXIF and XMP are removed, flags corrected, orientation kept, sizes consistent', () => {
    const out = stripMetadata(webp());
    expect(has(out, SECRET)).toBe(false);
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    const chunks = webpChunks(out);
    expect(chunks.map(c => c.fourcc)).toEqual(['VP8X', 'ICCP', 'ALPH', 'VP8L', 'EXIF']);
    const flags = chunks[0].data[0];
    expect(flags & 0x04).toBe(0);      // XMP
    expect(flags & 0x08).toBe(0x08);   // EXIF (orientation only)
    expect(flags & 0x30).toBe(0x30);   // ICC and alpha untouched
    expect(exifOrientation(chunks[4].data)).toBe(6);
  });

  test('without an orientation the EXIF flag is cleared too', () => {
    const out = stripMetadata(webp({ orientation: 1 }));
    expect(webpChunks(out).map(c => c.fourcc)).not.toContain('EXIF');
    expect(webpChunks(out)[0].data[0] & 0x0c).toBe(0);
  });

  test('an EXIF chunk with the "Exif" prefix is read', () => {
    expect(exifOrientation(webpChunks(stripMetadata(webp({ exifPrefix: true }))).at(-1).data)).toBe(6);
  });

  test('image data and profile are byte-identical; deterministic', () => {
    const src = webp(), out = stripMetadata(src);
    const pick = (b, f) => webpChunks(b).find(c => c.fourcc === f).data;
    for (const f of ['VP8L', 'ICCP', 'ALPH']) expect(pick(out, f)).toEqual(pick(src, f));
    expect(stripMetadata(webp()).equals(out)).toBe(true);
    expect(stripMetadata(out).equals(out)).toBe(true);
  });

  test('a simple (VP8L-only) file passes through unchanged', () => {
    const body = B('WEBP', riff('VP8L', VP8L));
    const src = B('RIFF', u32le(body.length), body);
    expect(stripMetadata(src).equals(src)).toBe(true);
  });

  test('truncated and inconsistent files are refused', () => {
    const src = webp();
    expectRefused(src.subarray(0, 40), /WebP/);                           // RIFF size past the end
    const bad = Buffer.from(src); bad.writeUInt32LE(0xffff, 16);         // VP8X size past the end
    expectRefused(bad, /WebP/);
    const noImage = B('WEBP', riff('VP8X', Buffer.alloc(10)), riff('EXIF', exifTiff()));
    expectRefused(B('RIFF', u32le(noImage.length), noImage), /WebP/);
  });
});

// ── GIF ──────────────────────────────────────────────────────────────────────

const subBlocks = s => { const d = Buffer.from(s, 'latin1'); return B([d.length], d, [0]); };
const IMAGE = B([0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0], [2], subBlocks('\x84\x1d\x81\x7a'));

function gif() {
  return B(
    'GIF89a', [2, 0, 2, 0, 0x80, 0, 0], [0, 0, 0, 255, 255, 255],     // LSD + 2-colour table
    [0x21, 0xff], subBlocks('NETSCAPE2.0').subarray(0, 12), [3, 1, 0, 0, 0],
    [0x21, 0xfe], subBlocks('SECRETCOMMENT'),
    [0x21, 0xff, 11], 'XMP DataXMP', subBlocks('SECRETXMP'),
    [0x21, 0xf9, 4, 0, 10, 0, 0, 0],                                    // graphic control
    IMAGE,
    [0x3b],
    'SECRETTRAILER',
  );
}

describe('GIF', () => {
  test('comments and application extensions other than looping are removed', () => {
    const src = gif(), out = stripMetadata(src);
    expect(has(out, SECRET)).toBe(false);
    expect(has(out, 'NETSCAPE2.0')).toBe(true);
    expect(has(out, IMAGE.toString('latin1'))).toBe(true);
    expect(has(out, '\x21\xf9\x04\x00\x0a\x00\x00\x00')).toBe(true);
    expect(out.subarray(0, 19)).toEqual(src.subarray(0, 19));
    expect(out.at(-1)).toBe(0x3b);
    expect(stripMetadata(gif()).equals(out)).toBe(true);
    expect(stripMetadata(out).equals(out)).toBe(true);
  });

  test('truncated and inconsistent files are refused', () => {
    const src = gif();
    expectRefused(src.subarray(0, src.lastIndexOf(0x3b)), /GIF/);              // no trailer
    expectRefused(src.subarray(0, 30), /GIF/);
    expectRefused(B('GIF89a', [1, 0, 1, 0, 0, 0, 0], [0x3b]), /GIF/);          // no image
    expectRefused(B('GIF89a', [1, 0, 1, 0, 0, 0, 0], [0x99]), /GIF/);          // unknown block
  });
});

// ── MP4 / MOV ────────────────────────────────────────────────────────────────

const box = (type, ...payload) => { const d = B(...payload); return B(u32be(8 + d.length), type, d); };
const full = (type, version, ...payload) => box(type, [version, 0, 0, 0], ...payload);
const TIME = u32be(0xdeadbeef);
const VIDEO_SAMPLE = 'video-frame-bytes-1234';
const META_SAMPLE = 'SECRETGPS+52.37+004.89';

// ftyp, then mdat (so sample offsets are known), then moov.
function mp4({ fragmented = false, brands = ['isom', 'mp42'], metaOffsets } = {}) {
  const ftyp = box('ftyp', brands[0], u32be(0), ...brands);
  const mdatOff = ftyp.length;
  const vOff = mdatOff + 8, mOff = vOff + VIDEO_SAMPLE.length;
  const mdat = box('mdat', VIDEO_SAMPLE, META_SAMPLE);
  const stbl = (offs, size) => box('stbl',
    full('stsd', 0, u32be(0)),
    full('stco', 0, u32be(offs.length), ...offs.map(u32be)),
    full('stsc', 0, u32be(1), u32be(1), u32be(1), u32be(1)),
    full('stsz', 0, u32be(size), u32be(offs.length)));
  const trak = (handler, offs, size) => box('trak',
    full('tkhd', 0, TIME, TIME, u32be(1), Buffer.alloc(68)),
    box('udta', box('\xa9xyz', 'SECRETTRACKUDTA')),
    box('mdia',
      full('mdhd', 0, TIME, TIME, u32be(1000), u32be(0)),
      full('hdlr', 0, u32be(0), handler, Buffer.alloc(12), 'name\0'),
      box('minf', stbl(offs, size))));
  const moov = box('moov',
    full('mvhd', 0, TIME, TIME, u32be(1000), Buffer.alloc(84)),
    trak('vide', [vOff], VIDEO_SAMPLE.length),
    trak('meta', metaOffsets || [mOff], META_SAMPLE.length),
    box('udta', box('\xa9xyz', '+52.3700+004.8900/SECRETUDTA'), box('\xa9mak', 'SECRETMAKE')),
    box('meta', 'keys-and-ilst-SECRETAPPLELOCATION'),
    box('uuid', Buffer.alloc(16, 0xbe), '<x:xmpmeta>SECRETXMP</x:xmpmeta>'));
  return B(ftyp, mdat, moov, fragmented ? box('moof', 'fragment') : []);
}

function walk(buf, start = 0, end = buf.length, out = []) {
  for (let p = start; p < end;) {
    const size = buf.readUInt32BE(p);
    out.push({ type: buf.toString('latin1', p + 4, p + 8), start: p, size });
    if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(buf.toString('latin1', p + 4, p + 8))) walk(buf, p + 8, p + size, out);
    p += size;
  }
  return out;
}

describe('MP4 / MOV', () => {
  test('udta, meta and XMP boxes become free space of the same size; timed metadata is zeroed', () => {
    const src = mp4(), out = stripMetadata(src);
    expect(has(out, SECRET)).toBe(false);
    expect(out.length).toBe(src.length);
    const types = walk(out).map(b => b.type);
    expect(types).not.toContain('udta');
    expect(types).not.toContain('meta');
    expect(types).not.toContain('uuid');
    expect(walk(out).map(b => b.size)).toEqual(walk(src).map(b => b.size));
  });

  test('the video sample and the sample tables are untouched; header times are zeroed', () => {
    const src = mp4(), out = stripMetadata(src);
    expect(has(out, VIDEO_SAMPLE)).toBe(true);
    expect(out.indexOf(VIDEO_SAMPLE)).toBe(src.indexOf(VIDEO_SAMPLE));
    for (const t of ['stco', 'stsc', 'stsz', 'stsd', 'hdlr']) {
      const a = walk(src).filter(b => b.type === t), b = walk(out).filter(b => b.type === t);
      a.forEach((x, i) => expect(out.subarray(b[i].start, b[i].start + b[i].size)).toEqual(src.subarray(x.start, x.start + x.size)));
    }
    expect(has(out, TIME.toString('latin1'))).toBe(false);
  });

  test('deterministic; the input is left alone unless cleaning in place is asked for', () => {
    const src = mp4(), copy = Buffer.from(src);
    const out = stripMetadata(src);
    expect(src.equals(copy)).toBe(true);
    expect(stripMetadata(mp4()).equals(out)).toBe(true);
    const inPlace = stripMetadata(src, { inPlace: true });
    expect(inPlace).toBe(src);
    expect(inPlace.equals(out)).toBe(true);
  });

  test('HEIC, HEIF and AVIF are refused with a clear message', () => {
    expectRefused(mp4({ brands: ['heic', 'mif1'] }), /HEIC, HEIF and AVIF/);
    expectRefused(mp4({ brands: ['avif', 'mif1'] }), /HEIC, HEIF and AVIF/);
    expectRefused(mp4({ brands: ['isom', 'mif1'] }), /HEIC, HEIF and AVIF/);
  });

  test('a fragmented file with a metadata track is refused', () => {
    expectRefused(mp4({ fragmented: true }), /cannot be cleaned/);
  });

  test('truncated, inconsistent and hostile files are refused', () => {
    const src = mp4();
    expectRefused(src.subarray(0, src.length - 5), /video/);                    // moov cut short
    const bad = Buffer.from(src); bad.writeUInt32BE(4, src.indexOf('mdat') - 4); // box smaller than its header
    expectRefused(bad, /video/);
    expectRefused(mp4({ metaOffsets: [1 << 30] }), /video/);                    // sample past the end
    // A thousand chunks all pointing at the same bytes: refused, not looped over.
    expectRefused(mp4({ metaOffsets: new Array(1000).fill(40) }), /video/);
    expectRefused(B(box('ftyp', 'isom', u32be(0), 'isom'), box('mdat', 'x')), /video/);  // no moov
  });
});

// ── Unsupported and hostile input ────────────────────────────────────────────

describe('other input', () => {
  test('types that cannot be cleaned are refused, not passed through', () => {
    expectRefused(B([0x1a, 0x45, 0xdf, 0xa3], 'webm-or-mkv'), /cannot be cleaned/);
    expectRefused(B('RIFF', u32le(4), 'AVI '), /cannot be cleaned/);
    expectRefused(B('II*\0', Buffer.alloc(20)), /cannot be cleaned/);              // TIFF
    expectRefused(B('BM', Buffer.alloc(40)), /cannot be cleaned/);                 // BMP
    expectRefused(B('<svg xmlns="http://www.w3.org/2000/svg"/>'), /cannot be cleaned/);
    expectRefused(Buffer.alloc(0), /empty/);
  });

  test('the type comes from the bytes, not the name', () => {
    expect(detectType(jpeg())).toBe('jpeg');
    expect(detectType(png())).toBe('png');
    expect(detectType(gif())).toBe('gif');
    expect(detectType(webp())).toBe('webp');
    expect(detectType(mp4())).toBe('isobmff');
  });

  test('random corruption never crashes or hangs: every result is a clean file or a MetadataError', () => {
    let seed = 12345;
    const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const started = Date.now();
    for (const make of [jpeg, png, webp, gif, mp4]) {
      const base = make();
      for (let i = 0; i < 400; i++) {
        const b = Buffer.from(base);
        const cut = rand(4) === 0 ? rand(b.length) + 1 : b.length;
        for (let k = 0, n = 1 + rand(4); k < n; k++) b[rand(cut)] = rand(256);
        try {
          expect(Buffer.isBuffer(stripMetadata(b.subarray(0, cut)))).toBe(true);
        } catch (e) {
          if (!(e instanceof MetadataError)) throw e;
        }
      }
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
