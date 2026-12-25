import { readStoredBrotli } from './v10-brotli-store.mjs';
import { alloc, cat, checksum, f2dot14, fromBytes, pack, pad4, readTag } from './v01-binary.mjs';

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

export function glyphComposite(components, bbox = null) {
  if (!Array.isArray(components) || !components.length) {
    throw new RangeError('punchcut: glyphComposite requires at least one component');
  }
  const clamp16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v)));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const recs = components.map((c, idx) => {
    const obj = Array.isArray(c) ? { gid: c[0], dx: c[1] ?? 0, dy: c[2] ?? 0 } : c;
    const gid = obj.gid;
    if (!Number.isInteger(gid) || gid < 0 || gid > 0xffff) {
      throw new RangeError(`punchcut: glyphComposite invalid component gid ${gid}`);
    }
    const dx = clamp16(obj.dx ?? 0);
    const dy = clamp16(obj.dy ?? 0);
    minX = Math.min(minX, dx);
    minY = Math.min(minY, dy);
    maxX = Math.max(maxX, dx + 500);
    maxY = Math.max(maxY, dy + 500);
    const words = dx < -128 || dx > 127 || dy < -128 || dy > 127;
    let flags = 0x0002 | (words ? 0x0001 : 0) | (obj.roundToGrid !== false ? 0x0004 : 0);
    if (idx < components.length - 1) flags |= 0x0020;
    let xform = null;
    if (Array.isArray(obj.matrix)) {
      if (obj.matrix.length !== 4) throw new RangeError('punchcut: glyphComposite matrix must have 4 numbers [a, b, c, d]');
      flags |= 0x0080;
      xform = pack('hhhh', f2dot14(obj.matrix[0]), f2dot14(obj.matrix[1]), f2dot14(obj.matrix[2]), f2dot14(obj.matrix[3]));
    } else if (obj.scaleX != null || obj.scaleY != null) {
      flags |= 0x0040;
      xform = pack('hh', f2dot14(obj.scaleX ?? 1), f2dot14(obj.scaleY ?? 1));
    } else if (obj.scale != null) {
      flags |= 0x0008;
      xform = pack('h', f2dot14(obj.scale));
    }
    const args = words ? pack('hh', dx, dy) : fromBytes([dx & 0xff, dy & 0xff]);
    return xform ? cat([pack('HH', flags, gid), args, xform]) : cat([pack('HH', flags, gid), args]);
  });
  const [x0, y0, x1, y1] = bbox
    ? bbox.map(clamp16)
    : [clamp16(Math.min(0, minX)), clamp16(Math.min(0, minY)), clamp16(maxX), clamp16(maxY)];
  return cat([pack('hhhhh', -1, x0, y0, x1, y1), ...recs]);
}

function parseCompositeChildren(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const children = [];
  let p = 10;
  let flags = 0x0020;
  while ((flags & 0x0020) && p + 4 <= buf.length) {
    flags = dv.getUint16(p, false);
    const cgid = dv.getUint16(p + 2, false);
    children.push(cgid);
    p += 4 + ((flags & 0x0001) ? 4 : 2);
    if (flags & 0x0008) p += 2;
    else if (flags & 0x0040) p += 4;
    else if (flags & 0x0080) p += 8;
  }
  return children;
}

export function buildBaseTables({
  family = 'Punchcut',
  advances,
  shapes = null,
  segments,
  upm = 1000,
  variable = false,
  axisNames = ['Index'],
  headBBox = null,
  extra = {},
}) {
  const n = advances.length;
  let glyf;
  let loca;
  let indexToLocFormat = 0; // 0 = short (u16 / 2), 1 = long (u32)
  let maxPoints = 4;
  let maxContours = 1;
  let maxCompositePoints = 0;
  let maxCompositeContours = 0;
  let maxComponentElements = 0;
  let maxComponentDepth = 0;
  let minX = 0;
  let minY = 0;
  let maxX = upm;
  let maxY = upm;
  let maxAdv = 0;
  for (let i = 0; i < n; i++) {
    if (advances[i] > maxAdv) maxAdv = advances[i];
    if (advances[i] > maxX) maxX = advances[i];
  }

  if (shapes) {
    const rawGlyphs = new Array(n);
    const parts = [];
    const offs = [];
    let len = 0;
    for (let i = 0; i < n; i++) {
      offs.push(len);
      const s = shapes[i];
      const g = s instanceof Uint8Array
        ? s
        : s && s.length === 4
          ? glyphRect(s[0], s[1], s[2], s[3])
          : glyphBox(s?.[0] ?? 0, s?.[1] ?? 0);
      rawGlyphs[i] = g;
      parts.push(g);
      len += g.length;
      if (g.length % 2) {
        parts.push(alloc(1));
        len += 1;
      }
    }
    offs.push(len);
    if (len === 0) {
      const box = glyphBox(upm, upm);
      glyf = box;
      for (let i = 1; i <= n; i++) offs[i] = box.length;
    } else {
      glyf = cat(parts);
    }
    if (offs[n] > 0x1fffe) {
      indexToLocFormat = 1;
      loca = cat(offs.map((o) => pack('I', o)));
    } else {
      loca = cat(offs.map((o) => pack('H', o >>> 1)));
    }

    const simpleStats = new Array(n);
    const compositeChildren = new Array(n);
    for (let i = 0; i < n; i++) {
      const g = rawGlyphs[i];
      if (!g || g.length < 10) {
        simpleStats[i] = [0, 0];
        continue;
      }
      const gdv = new DataView(g.buffer, g.byteOffset, g.byteLength);
      const nCont = gdv.getInt16(0, false);
      const x0 = gdv.getInt16(2, false);
      const y0 = gdv.getInt16(4, false);
      const x1 = gdv.getInt16(6, false);
      const y1 = gdv.getInt16(8, false);
      if (x0 < minX) minX = x0;
      if (y0 < minY) minY = y0;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
      if (nCont > 0 && g.length >= 10 + nCont * 2) {
        const pts = gdv.getUint16(10 + (nCont - 1) * 2, false) + 1;
        simpleStats[i] = [pts, nCont];
        if (pts > maxPoints) maxPoints = pts;
        if (nCont > maxContours) maxContours = nCont;
      } else if (nCont < 0) {
        const ch = parseCompositeChildren(g);
        compositeChildren[i] = ch;
        if (ch.length > maxComponentElements) maxComponentElements = ch.length;
      } else {
        simpleStats[i] = [0, 0];
      }
    }
    if (maxComponentElements > 0) {
      const memo = new Map();
      const measureComp = (gid, stack = new Set()) => {
        if (gid < 0 || gid >= n || stack.has(gid)) return [0, 0, 0];
        if (simpleStats[gid]) return [simpleStats[gid][0], simpleStats[gid][1], 0];
        if (memo.has(gid)) return memo.get(gid);
        stack.add(gid);
        let pts = 0;
        let conts = 0;
        let depth = 1;
        for (const c of compositeChildren[gid] || []) {
          const [cp, cc, cd] = measureComp(c, stack);
          pts += cp;
          conts += cc;
          if (cd + 1 > depth) depth = cd + 1;
        }
        stack.delete(gid);
        const res = [pts, conts, depth];
        memo.set(gid, res);
        return res;
      };
      for (let i = 0; i < n; i++) {
        if (!compositeChildren[i]) continue;
        const [pts, conts, depth] = measureComp(i);
        if (pts > maxCompositePoints) maxCompositePoints = pts;
        if (conts > maxCompositeContours) maxCompositeContours = conts;
        if (depth > maxComponentDepth) maxComponentDepth = depth;
      }
    }
  } else {
    const box = glyphBox(upm, upm);
    glyf = box;
    loca = cat([pack('H', 0), ...Array.from({ length: n }, () => pack('H', box.length >>> 1))]);
  }

  if (headBBox) {
    if (headBBox[0] < minX) minX = headBBox[0];
    if (headBBox[1] < minY) minY = headBBox[1];
    if (headBBox[2] > maxX) maxX = headBBox[2];
    if (headBBox[3] > maxY) maxY = headBBox[3];
  }
  minX = Math.max(-32768, Math.min(32767, Math.round(minX)));
  minY = Math.max(-32768, Math.min(32767, Math.round(minY)));
  maxX = Math.max(-32768, Math.min(32767, Math.round(maxX)));
  maxY = Math.max(-32768, Math.min(32767, Math.round(maxY)));

  const head = alloc(54);
  const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  hdv.setUint32(0, 0x10000, false);
  hdv.setUint32(4, 0x10000, false);
  hdv.setUint32(12, 0x5f0f3cf5, false);
  hdv.setUint16(16, 3, false);
  hdv.setUint16(18, upm, false);
  hdv.setInt16(36, minX, false);
  hdv.setInt16(38, minY, false);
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
    hhea: pack('HHhhhHhhhhhhhhhhhH', 1, 0, upm, 0, 0, Math.min(65535, maxAdv), 0, 0, maxX, 1, 0, 0, 0, 0, 0, 0, 0, n),
    hmtx: cat(advances.map((a) => pack('Hh', a, 0))),
    loca,
    maxp: pack('IHHHHHHHHHHHHHH', 0x10000, n, maxPoints, maxContours, maxCompositePoints, maxCompositeContours, 2, 0, 0, 0, 0, 0, 0, maxComponentElements, maxComponentDepth),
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
