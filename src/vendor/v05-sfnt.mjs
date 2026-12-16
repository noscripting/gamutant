import { readStoredBrotli } from './v10-brotli-store.mjs';
import { alloc, cat, checksum, fromBytes, pack, pad4, readTag } from './v01-binary.mjs';

const _isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
const _zlib = _isNode ? (await import('node:zlib')).default : null;

const WOFF2_TAGS = [
  'cmap','head','hhea','hmtx','maxp','name','OS/2','post','cvt ','fpgm','glyf','loca','prep','CFF ','VORG','EBDT',
  'EBLC','gasp','hdmx','kern','LTSH','PCLT','VDMX','vhea','vmtx','BASE','GDEF','GPOS','GSUB','EBSC','JSTF','MATH',
  'CBDT','CBLC','COLR','CPAL','SVG ','sbix','acnt','avar','bdat','bloc','bsln','cvar','fdsc','feat','fmtx','fvar',
  'gvar','hsty','just','lcar','mort','morx','opbd','prop','trak','Zapf','Silf','Glat','Gloc','Feat','Sill',
];

export function buildCmap4(segments) {
  const segs = [...segments, [0xffff, 0xffff, 1]].sort((a, b) => a[0] - b[0]);
  const n = segs.length;
  const log = Math.floor(Math.log2(n));
  const search = 2 * (1 << log);
  const f4 = cat([
    pack('HHHHHHH', 4, 16 + 8 * n, 0, 2 * n, search, log, 2 * n - search),
    ...segs.map((s) => pack('H', s[1])),
    pack('H', 0),
    ...segs.map((s) => pack('H', s[0])),
    ...segs.map((s) => pack('H', (s[2] + 65536) & 0xffff)),
    alloc(2 * n),
  ]);
  return cat([pack('HHHHI', 0, 1, 3, 1, 12), f4]);
}

export function buildCmap12Subtable(segments) {
  const segs = [...segments].sort((a, b) => a[0] - b[0]);
  const groups = segs.map(([s, e, d]) => pack('III', s, e, (s + d) & 0xffff));
  return cat([pack('HHIII', 12, 0, 16 + groups.length * 12, 0, groups.length), ...groups]);
}

export function buildCmap13Subtable(ranges) {
  const sorted = ranges
    .map((r) => (Array.isArray(r) ? [r[0], r[1], r[2]] : [r.start, r.end, r.gid]))
    .sort((a, b) => a[0] - b[0]);
  let prevEnd = -1;
  const groups = [];
  for (const [s, e, gid] of sorted) {
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < s || e > 0x10ffff) {
      throw new RangeError(`punchcut: cmap13 invalid codepoint range [${s}, ${e}]`);
    }
    if (s <= prevEnd) {
      throw new RangeError(`punchcut: cmap13 overlapping range [${s}, ${e}] after ${prevEnd}`);
    }
    if (!Number.isInteger(gid) || gid < 0 || gid > 0xffff) {
      throw new RangeError(`punchcut: cmap13 invalid glyphID ${gid}`);
    }
    prevEnd = e;
    groups.push(pack('III', s, e, gid));
  }
  return cat([pack('HHIII', 13, 0, 16 + groups.length * 12, 0, groups.length), ...groups]);
}

export function buildCmap13(ranges, { encoding = 'windows', uvsRecords = null } = {}) {
  if (!['windows', 'unicode', 'both'].includes(encoding)) {
    throw new RangeError(`punchcut: buildCmap13 encoding must be 'windows', 'unicode', or 'both' (got ${encoding})`);
  }
  const f13 = buildCmap13Subtable(ranges);
  const f14 = uvsRecords && uvsRecords.length ? buildCmap14Subtable(uvsRecords) : null;
  const records = [];
  if (f14) records.push([0, 5, 'f14']);
  if (encoding === 'unicode' || encoding === 'both') records.push([0, 6, 'f13']);
  if (encoding === 'windows' || encoding === 'both') records.push([3, 10, 'f13']);
  records.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const hdr = 4 + records.length * 8;
  const f13Off = hdr;
  const f14Off = f13Off + f13.length;
  return cat([
    pack('HH', 0, records.length),
    ...records.map(([plat, enc, kind]) => pack('HHI', plat, enc, kind === 'f13' ? f13Off : f14Off)),
    f13,
    ...(f14 ? [f14] : []),
  ]);
}

export function buildCmap14Subtable(uvsRecords) {
  const packU24 = (v) => fromBytes([(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
  const sortedRecs = [...uvsRecords].sort((a, b) => a[0] - b[0]);
  let off = 10 + sortedRecs.length * 11;
  const recBufs = [];
  const ndBufs = [];
  for (const [sel, pairs] of sortedRecs) {
    const sp = [...pairs].sort((a, b) => a[0] - b[0]);
    const nd = cat([pack('I', sp.length), ...sp.map(([cp, gid]) => cat([packU24(cp), pack('H', gid)]))]);
    recBufs.push(cat([packU24(sel), pack('II', 0, off)]));
    ndBufs.push(nd);
    off += nd.length;
  }
  return cat([pack('HII', 14, off, sortedRecs.length), ...recBufs, ...ndBufs]);
}

export function buildCmapWithUvs(segments, uvsRecords) {
  const bmpSegs = segments.filter(([s, e]) => s <= 0xffff && e <= 0xffff);
  const f4 = buildCmap4(bmpSegs).subarray(12);
  const f12 = buildCmap12Subtable(segments);
  const f14 = buildCmap14Subtable(uvsRecords);
  const hdr = 4 + 5 * 8;
  const o4 = hdr;
  const o12 = o4 + f4.length;
  const o14 = o12 + f12.length;
  return cat([
    pack('HH', 0, 5),
    pack('HHI', 0, 3, o4),
    pack('HHI', 0, 4, o12),
    pack('HHI', 0, 5, o14),
    pack('HHI', 3, 1, o4),
    pack('HHI', 3, 10, o12),
    f4,
    f12,
    f14,
  ]);
}

export function buildNameTable(family, { style = 'Regular', variable = false, axisNames = ['Index'], extra = [] } = {}) {
  const names = [
    [1, family],
    [2, style],
    [4, family],
    [6, family.replace(/\s+/g, '')],
    ...(variable ? axisNames.map((value, i) => [256 + i, value]) : []),
    ...extra,
  ];
  let at = 0;
  const strings = [];
  const records = [];
  for (const [id, value] of names) {
    const s = String(value);
    const b = alloc(s.length * 2);
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      b[i * 2] = (code >> 8) & 0xff;
      b[i * 2 + 1] = code & 0xff;
    }
    records.push(pack('HHHHHH', 3, 1, 0x0409, id, b.length, at));
    strings.push(b);
    at += b.length;
  }
  return cat([pack('HHH', 0, names.length, 6 + 12 * names.length), ...records, ...strings]);
}

export function glyphBox(w, h) {
  if (w <= 0 || h <= 0) return alloc(0);
  return cat([
    pack('hhhhhHH', 1, 0, 0, w, h, 3, 0),
    fromBytes([1, 1, 1, 1]),
    pack('hhhhhhhh', 0, 0, w, 0, 0, h, 0, -h),
  ]);
}

export function glyphRect(x0, y0, x1, y1) {
  if (x1 <= x0 || y1 <= y0) return alloc(0);
  const w = x1 - x0, h = y1 - y0;
  return cat([
    pack('hhhhhHH', 1, x0, y0, x1, y1, 3, 0),
    fromBytes([1, 1, 1, 1]),
    pack('hhhhhhhh', x0, 0, w, 0, y0, h, 0, -h),
  ]);
}

export function buildBaseTables({
  family = 'Punchcut',
  advances,
  shapes = null,
  segments,
  upm = 1000,
  variable = false,
  axisNames = ['Index'],
  extra = {},
}) {
  const n = advances.length;
  let glyf;
  let loca;
  let indexToLocFormat = 0; // 0 = short (u16 / 2), 1 = long (u32)
  let maxPoints = 4;
  let maxContours = 1;

  if (shapes) {
    const parts = [];
    const offs = [];
    let len = 0;
    for (let i = 0; i < n; i++) {
      offs.push(len);
      const s = shapes[i];
      const g = s && s.length === 4 ? glyphRect(s[0], s[1], s[2], s[3]) : glyphBox(s?.[0] ?? 0, s?.[1] ?? 0);
      parts.push(g);
      len += g.length;
      if (g.length % 2) {
        parts.push(alloc(1));
        len += 1;
      }
    }
    offs.push(len);
    glyf = len ? cat(parts) : glyphBox(upm, upm);
    if (len > 0x1fffe) {
      indexToLocFormat = 1;
      loca = cat(offs.map((o) => pack('I', o)));
    } else {
      loca = cat(offs.map((o) => pack('H', o >>> 1)));
    }
  } else {
    const box = glyphBox(upm, upm);
    glyf = box;
    loca = cat([pack('H', 0), ...Array.from({ length: n }, () => pack('H', box.length >>> 1))]);
  }

  let maxX = upm;
  let maxY = upm;
  for (let i = 0; i < advances.length; i++) if (advances[i] > maxX) maxX = advances[i];
  if (shapes) {
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i];
      if (!s) continue;
      const sx = s.length === 4 ? s[2] : s[0];
      const sy = s.length === 4 ? s[3] : s[1];
      if (sx > maxX) maxX = sx;
      if (sy > maxY) maxY = sy;
    }
  }
  maxX = Math.min(32767, maxX);
  maxY = Math.min(32767, maxY);

  const head = alloc(54);
  const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  hdv.setUint32(0, 0x10000, false);
  hdv.setUint32(4, 0x10000, false);
  hdv.setUint32(12, 0x5f0f3cf5, false);
  hdv.setUint16(16, 3, false);
  hdv.setUint16(18, upm, false);
  hdv.setInt16(40, maxX, false);
  hdv.setInt16(42, maxY, false);
  hdv.setUint16(46, 8, false);
  hdv.setInt16(48, 2, false);
  hdv.setInt16(50, indexToLocFormat, false);

  const post = alloc(32);
  new DataView(post.buffer, post.byteOffset, post.byteLength).setUint32(0, 0x30000, false);

  return {
    'OS/2': cat([
      pack('HhHHHhhhhhhhhhhh', 4, upm, 400, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      alloc(26),
      pack('t', 'NONE'),
      pack('HHHhhhHH', 0x40, 0x30, 0xf900, upm, 0, 0, upm, 0),
      alloc(8),
      pack('hhHHH', upm, upm, 0, 0x20, 0),
    ]),
    cmap: buildCmap4(segments),
    glyf,
    head,
    hhea: pack('HHhhhHhhhhhhhhhhhH', 1, 0, upm, 0, 0, Math.max(0, ...advances), 0, 0, maxX, 1, 0, 0, 0, 0, 0, 0, 0, n),
    hmtx: cat(advances.map((a) => pack('Hh', a, 0))),
    loca,
    maxp: pack('IHHHHHHHHHHHHHH', 0x10000, n, maxPoints, maxContours, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0),
    name: buildNameTable(family, { variable, axisNames }),
    post,
    ...extra,
  };
}

function finalizeHeadChecksum(tables, flavor) {
  const tags = Object.keys(tables).sort();
  const count = tags.length;
  const log = Math.floor(Math.log2(count));
  const search = 16 * (1 << log);
  const cloned = {};
  for (const tag of tags) cloned[tag] = fromBytes(tables[tag]);
  if (cloned.head) {
    const hc = alloc(cloned.head.length);
    hc.set(cloned.head);
    new DataView(hc.buffer, hc.byteOffset, hc.byteLength).setUint32(8, 0, false);
    cloned.head = hc;
  }
  const header = pack('IHHHH', flavor, count, search, log, 16 * count - search);
  let offset = 12 + 16 * count;
  const dirs = [];
  const parts = [];
  const sums = {};
  for (const tag of tags) {
    const b = cloned[tag];
    const sum = checksum(b);
    sums[tag] = sum;
    dirs.push(pack('tIII', tag, sum, offset, b.length));
    const p = pad4(b);
    parts.push(p);
    offset += p.length;
  }
  const full = cat([header, ...dirs, ...parts]);
  if (cloned.head) {
    const adj = (0xb1b0afba - checksum(full)) >>> 0;
    new DataView(cloned.head.buffer, cloned.head.byteOffset, cloned.head.byteLength).setUint32(8, adj, false);
    const headIdx = tags.indexOf('head');
    const headStart = 12 + 16 * count + parts.slice(0, headIdx).reduce((a, p) => a + p.length, 0);
    new DataView(full.buffer, full.byteOffset, full.byteLength).setUint32(headStart + 8, adj, false);
  }
  return { tags, cloned, sums, sfnt: full, totalSfntSize: offset };
}

export function packSfnt(tables, { flavor = 0x00010000 } = {}) {
  return finalizeHeadChecksum(tables, flavor).sfnt;
}

export function packWoff(tables, { flavor = 0x00010000, compress = true } = {}) {
  const { tags, cloned, sums, totalSfntSize } = finalizeHeadChecksum(tables, flavor);
  const count = tags.length;
  let at = 44 + 20 * count;
  const wdirs = [];
  const body = [];
  for (const tag of tags) {
    const b = cloned[tag];
    const zipped = compress && _zlib ? fromBytes(_zlib.deflateSync(b, { level: 9 })) : b;
    const z = zipped.length < b.length ? zipped : b;
    wdirs.push(pack('tIIII', tag, at, z.length, b.length, sums[tag]));
    const p = pad4(z);
    body.push(p);
    at += p.length;
  }
  return cat([pack('tIIHHIHHIIIII', 'wOFF', flavor, at, count, 0, totalSfntSize, 1, 0, 0, 0, 0, 0, 0), ...wdirs, ...body]);
}

export function unpackFont(bytes) {
  const b = fromBytes(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const sig = readTag(b, 0);
  if (sig === 'wOFF') {
    const flavor = dv.getUint32(4, false);
    const n = dv.getUint16(12, false);
    const tables = {};
    for (let i = 0; i < n; i++) {
      const o = 44 + 20 * i;
      const tag = readTag(b, o);
      const off = dv.getUint32(o + 4, false);
      const comp = dv.getUint32(o + 8, false);
      const len = dv.getUint32(o + 12, false);
      const raw = b.subarray(off, off + comp);
      if (comp === len) {
        tables[tag] = fromBytes(raw);
      } else {
        if (!_zlib) throw new Error('punchcut: unpacking compressed WOFF1 requires Node zlib');
        tables[tag] = fromBytes(_zlib.inflateSync(raw));
      }
    }
    return { format: 'woff', flavor, tables };
  }
  if (sig === 'wOF2') {
    const flavor = dv.getUint32(4, false);
    const n = dv.getUint16(12, false);
    const compLen = dv.getUint32(20, false);
    let o = 48;
    const readU128 = () => {
      let v = 0;
      for (let k = 0; k < 5; k++) {
        const byte = b[o++];
        v = (v << 7) | (byte & 0x7f);
        if (!(byte & 0x80)) return v;
      }
      throw new Error('punchcut: malformed UIntBase128 in WOFF2');
    };
    const meta = [];
    for (let i = 0; i < n; i++) {
      const f = b[o++];
      const idx = f & 0x3f;
      const tag = idx === 63 ? readTag(b, (o += 4) - 4) : WOFF2_TAGS[idx];
      meta.push({ tag, len: readU128() });
    }
    const stream = b.subarray(o, o + compLen);
    const raw = _zlib ? fromBytes(_zlib.brotliDecompressSync(stream)) : readStoredBrotli(stream);
    let at = 0;
    const tables = {};
    for (const m of meta) {
      tables[m.tag] = fromBytes(raw.subarray(at, at + m.len));
      at += m.len;
    }
    return { format: 'woff2', flavor, tables };
  }
  const flavor = dv.getUint32(0, false);
  const n = dv.getUint16(4, false);
  const tables = {};
  for (let i = 0; i < n; i++) {
    const o = 12 + 16 * i;
    const tag = readTag(b, o);
    const off = dv.getUint32(o + 8, false);
    const len = dv.getUint32(o + 12, false);
    tables[tag] = fromBytes(b.subarray(off, off + len));
  }
  return { format: 'sfnt', flavor, tables };
}
