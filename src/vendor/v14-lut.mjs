// N-dimensional int8-packed gvar + GSUB AlternateSubst LUT font builders for punchcut.
// Zero external dependencies; imports only sibling modules in packages/punchcut/src/.
import { alloc, cat, fontDataUri, fromBytes, pack, toBase64 } from './v10-binary.mjs';
import { buildBaseTables, packSfnt, packWoff } from './v11-sfnt.mjs';
import { toWoff2 } from './v12-woff2.mjs';
import { altSubst, buildGsub, buildGsubMulti, buildScriptList, cov1, covRange, multSubst, singleSubst, wrapExt7, wrapLookup } from './v13-ot.mjs';
import { buildFvar, buildIvs } from './v18-var.mjs';

// Fast Möbius transform on 2^dim hypercube corners into multilinear gvar tuple deltas.
// corners[mask] is the value at binary corner `mask` (bit b = axis b in {0, 1}).
// Returns an array m of length 2^dim: m[0] is the base corner, m[1..2^dim-1] are tuple deltas.
export function mobiusCube(corners, dim) {
  if (!Number.isInteger(dim) || dim < 1 || dim > 12) {
    throw new RangeError(`punchcut: mobiusCube dim (${dim}) must be an integer in 1..12`);
  }
  const n = 1 << dim;
  if (!corners || corners.length !== n) {
    throw new RangeError(`punchcut: mobiusCube expected ${n} corners for dim=${dim}, got ${corners?.length}`);
  }
  const m = Array.from(corners);
  for (let b = 0; b < dim; b++) {
    const bit = 1 << b;
    for (let mask = 0; mask < n; mask++) {
      if (mask & bit) m[mask] -= m[mask ^ bit];
    }
  }
  return m;
}

// Corner-exact greedy Möbius sparsifier for multilinear gvar hypercubes.
// By the Multilinear Maximum Principle, the maximum error of a multilinear function over [0, 1]^dim occurs at a
// binary corner. Every corner s <= m contributes (-1)^|m\s| to mob[m], so nudging sub-corners within
// [ceil(F[s] - budget), floor(F[s] + budget)] annihilates high-order Möbius terms whenever it strictly reduces
// the total non-zero delta count while guaranteeing |rec[c] - cornersFloat[c]| <= budget at every corner.
export function mobiusQuant(cornersFloat, dim, budget = 0.75) {
  if (!Number.isInteger(dim) || dim < 1 || dim > 12) {
    throw new RangeError(`punchcut: mobiusQuant dim (${dim}) must be an integer in 1..12`);
  }
  const n = 1 << dim;
  if (!cornersFloat || cornersFloat.length !== n) {
    throw new RangeError(`punchcut: mobiusQuant expected ${n} corners for dim=${dim}, got ${cornersFloat?.length}`);
  }
  const pop = (x) => { let c = 0; while (x) { c += x & 1; x >>>= 1; } return c; };
  const lo = new Array(n);
  const hi = new Array(n);
  let C = new Array(n);
  for (let i = 0; i < n; i++) {
    lo[i] = Math.ceil(cornersFloat[i] - budget);
    hi[i] = Math.floor(cornersFloat[i] + budget);
    C[i] = Math.max(lo[i], Math.min(hi[i], Math.round(cornersFloat[i])));
  }
  let mob = mobiusCube(C, dim);
  if (!(budget > 0.5)) return mob;
  let nz = 0;
  for (let t = 1; t < n; t++) if (mob[t]) nz++;
  const masks = Array.from({ length: n - 1 }, (_, i) => i + 1)
    .sort((a, b) => (pop(b) - pop(a)) || (Math.abs(mob[a]) - Math.abs(mob[b])));
  for (const m of masks) {
    const need = mob[m];
    if (need === 0) continue;
    const dir = need > 0 ? -1 : 1;
    const cands = [];
    let totalSlack = 0;
    for (let s = 0; s < n; s++) {
      if ((s & m) !== s) continue;
      const d = (pop(m ^ s) & 1) ? -dir : dir;
      const slack = d > 0 ? hi[s] - C[s] : C[s] - lo[s];
      if (slack > 0) {
        totalSlack += slack;
        cands.push({ s, d, errAfter: Math.abs((C[s] + d) - cornersFloat[s]) });
      }
    }
    if (totalSlack < Math.abs(need)) continue;
    const C2 = C.slice();
    let rem = Math.abs(need);
    cands.sort((a, b) => a.errAfter - b.errAfter);
    for (const cd of cands) {
      while (rem > 0 && (cd.d > 0 ? C2[cd.s] < hi[cd.s] : C2[cd.s] > lo[cd.s])) {
        C2[cd.s] += cd.d;
        rem--;
      }
      if (rem === 0) break;
    }
    if (rem === 0) {
      const mob2 = mobiusCube(C2, dim);
      let nz2 = 0;
      for (let t = 1; t < n; t++) if (mob2[t]) nz2++;
      if (nz2 < nz) { C = C2; mob = mob2; nz = nz2; }
    }
  }
  return mob;
}

// Builds a GSUB LookupType 3 AlternateSubst lookup, automatically chunking into
// LookupType 7 ExtensionSubst subtables when estimated subtable bytes exceed 58 KB.
export function makeAltLookup(entries, { maxSubtableBytes = 58000, flag = 0 } = {}) {
  const sorted = [...entries].sort((a, b) => a[0] - b[0]);
  const est = sorted.reduce((s, [, alts]) => s + 6 + alts.length * 2, 16);
  const singleCap = maxSubtableBytes === 58000 ? 60000 : maxSubtableBytes;
  if (est <= singleCap) return wrapLookup(3, [altSubst(sorted)], flag);
  const chunks = [];
  let cur = [];
  let curBytes = 16;
  for (const e of sorted) {
    const eb = 6 + e[1].length * 2;
    if (cur.length && curBytes + eb > maxSubtableBytes) {
      chunks.push(altSubst(cur));
      cur = [];
      curBytes = 16;
    }
    cur.push(e);
    curBytes += eb;
  }
  if (cur.length) chunks.push(altSubst(cur));
  return wrapExt7(3, chunks, flag);
}

// Packs 2^nAxes - 1 binary corner shared tuples + compact int8/int16 gvar glyph variation data
// (0x8000 | nTuples shared-point header; 0x03 int8 6 B deltas for [-128..127], 0x43 int16 10 B fallback).
export function buildGvarSharedTuples(nAxes, nGlyphs, cellDeltas) {
  if (!Number.isInteger(nAxes) || nAxes < 1 || nAxes > 12) {
    throw new RangeError(`punchcut: buildGvarSharedTuples nAxes (${nAxes}) must be an integer in 1..12`);
  }
  const nTuples = (1 << nAxes) - 1;
  const fmt = 'h'.repeat(nAxes);
  const sharedBuf = cat(Array.from({ length: nTuples }, (_, k) => {
    const m = k + 1;
    const coords = Array.from({ length: nAxes }, (__, b) => ((m & (1 << b)) ? 16384 : 0));
    return pack(fmt, ...coords);
  }));
  const blocks = [];
  const offs = [];
  let pos = 0;
  for (let gid = 0; gid < nGlyphs; gid++) {
    offs.push(pos);
    const dArr = cellDeltas[gid];
    if (!dArr) {
      blocks.push(alloc(0));
      continue;
    }
    const recs = [];
    const data = [];
    for (let t = 0; t < nTuples; t++) {
      const val = dArr[t];
      if (!val) continue;
      if (val < -32768 || val > 32767) {
        throw new RangeError(`punchcut: gvar delta ${val} on gid ${gid} tuple ${t} exceeds int16 range`);
      }
      // Use compact 1-byte int8 packed deltas (6 B) whenever -128 <= val <= 127, falling back to int16 (10 B).
      const deltas = (val >= -128 && val <= 127)
        ? fromBytes([0x03, 0, val & 0xff, 0, 0, 0x83])
        : cat([fromBytes([0x43]), pack('hhhh', 0, val, 0, 0), fromBytes([0x83])]);
      recs.push(pack('HH', deltas.length, t));
      data.push(deltas);
    }
    if (!recs.length) {
      blocks.push(alloc(0));
      continue;
    }
    let blk = cat([pack('HH', 0x8000 | recs.length, 4 + recs.length * 4), ...recs, fromBytes([0]), ...data]);
    if (blk.length % 2) blk = cat([blk, alloc(1)]);
    blocks.push(blk);
    pos += blk.length;
  }
  offs.push(pos);
  const useLong = pos > 0x1fffe;
  const offTable = useLong ? cat(offs.map((o) => pack('I', o))) : cat(offs.map((o) => pack('H', o >>> 1)));
  const sharedOff = 20 + offTable.length;
  return cat([
    pack('HHHHIHHI', 1, 0, nAxes, nTuples, sharedOff, nGlyphs, useLong ? 1 : 0, sharedOff + sharedBuf.length),
    offTable,
    sharedBuf,
    ...blocks,
  ]);
}

// Single-face int8-packed ND gvar WOFF2 / WOFF / TTF LUT font builder.
// Accepts an arbitrary buildFace(chars) callback returning { advances, cellDeltas, GSUB }.
export function buildNDLutGvarFont({
  family = 'PunchcutLut',
  nAxes,
  axisTags,
  upm = 1024,
  stride = 256,
  chars = [{ cp: 82, ch: 0 }, { cp: 71, ch: 1 }, { cp: 66, ch: 2 }],
  axisMax = 1000,
  buildFace,
  format = 'woff2',
}) {
  const axesCount = nAxes ?? axisTags?.length;
  if (!Number.isInteger(axesCount) || axesCount < 1 || axesCount > 12) {
    throw new RangeError(`punchcut: buildNDLutGvarFont nAxes (${axesCount}) must be an integer in 1..12`);
  }
  const tags = axisTags ?? Array.from({ length: axesCount }, (_, i) => `A${String(i).padStart(3, '0')}`);
  if (tags.length !== axesCount) {
    throw new RangeError(`punchcut: axisTags length (${tags.length}) must equal nAxes (${axesCount})`);
  }
  if (typeof buildFace !== 'function') {
    throw new TypeError('punchcut: buildNDLutGvarFont requires a buildFace(chars) callback');
  }

  const { advances, cellDeltas, GSUB } = buildFace(chars);
  const segments = chars
    .map((s, idx) => [s.cp, s.cp, (1 + idx) - s.cp])
    .sort((a, b) => a[0] - b[0]);
  const fvar = buildFvar(tags, axisMax);
  const gvar = buildGvarSharedTuples(axesCount, advances.length, cellDeltas);
  const tables = buildBaseTables({
    family,
    advances,
    segments,
    upm,
    variable: true,
    axisNames: tags,
    extra: { GSUB, fvar, gvar },
  });

  let bytes;
  let mime;
  let cssFmt;
  if (format === 'ttf' || format === 'sfnt') {
    bytes = packSfnt(tables);
    mime = 'font/ttf';
    cssFmt = 'truetype';
  } else if (format === 'woff') {
    bytes = packWoff(tables);
    mime = 'font/woff';
    cssFmt = 'woff';
  } else if (format === 'woff2') {
    bytes = toWoff2(packSfnt(tables));
    mime = 'font/woff2';
    cssFmt = 'woff2';
  } else {
    throw new RangeError(`punchcut: unsupported format "${format}" (expected "woff2", "woff", "ttf", or "sfnt")`);
  }

  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(data:${mime};base64,${toBase64(bytes)}) format('${cssFmt}'); }`;
  const afterStr = chars.length >= 3
    ? String.fromCharCode(chars[1].cp).repeat(stride) + String.fromCharCode(chars[2].cp)
    : chars.length === 2
      ? String.fromCharCode(chars[1].cp)
      : '';

  return {
    woff2: format === 'woff2' ? bytes : null,
    bytes,
    fontFaceCss,
    afterStr,
    totalBytes: bytes.length,
    nGlyphs: advances.length,
  };
}

function makeGridSampler(grid, dims, nOut, srcScale, scale, round = true) {
  const nAxes = dims.length;
  const finish = round ? Math.round : (x) => x;
  if (typeof grid === 'function') {
    return (coords, ch) => {
      const raw = grid(coords, ch);
      return finish((srcScale === 1 ? raw : raw / srcScale) * scale);
    };
  }
  const isFlat = ArrayBuffer.isView(grid) || (Array.isArray(grid) && typeof grid[0] === 'number');
  if (isFlat) {
    return (coords, ch) => {
      let idx = 0;
      for (let d = 0; d < nAxes; d++) idx = idx * dims[d] + coords[d];
      const raw = grid[idx * nOut + ch];
      return finish((srcScale === 1 ? raw : raw / srcScale) * scale);
    };
  }
  return (coords, ch) => {
    let node = grid;
    for (let d = 0; d < nAxes; d++) node = node[coords[d]];
    const raw = typeof node === 'number' ? node : node[ch];
    return finish((srcScale === 1 ? raw : raw / srcScale) * scale);
  };
}

function decodeRadix(index, radices, out, offset) {
  let rem = index;
  for (let i = radices.length - 1; i >= 0; i--) {
    const r = radices[i];
    out[offset + i] = rem % r;
    rem = (rem - out[offset + i]) / r;
  }
}

// Declarative 1D/2D/3D/4D/ND multilinear grid LUT builder over buildNDLutGvarFont.
// Accepts nested arrays grid[i0]...[id-1][ch], flat row-major arrays (with optional srcScale),
// or a sampler callback grid(coords, ch).
// 2D+ tables compile to 2-stage GSUB AlternateSubst (cv01 on first ceil(d/2) axes, cv02 on remaining axes)
// plus shared-tuple int8-packed gvar multilinear hypercubes.
// Optional quantBudget (> 0, e.g. 0.75 FUnits) enables corner-exact Möbius sparsification via mobiusQuant().
export function buildGridLutGvarFont({
  family = 'PunchcutGridLut',
  dims,
  axisTags,
  grid,
  nOutputs,
  scale = 250,
  srcScale = 1,
  base = 2,
  upm = 1024,
  stride = 256,
  chars,
  axisMax = 1000,
  features = ['cv01', 'cv02'],
  quantBudget = 0,
  format = 'woff2',
}) {
  if (!Array.isArray(dims) || dims.length < 1 || dims.some((n) => !Number.isInteger(n) || n < 2)) {
    throw new RangeError(`punchcut: buildGridLutGvarFont dims must be an array of integers >= 2 (got ${JSON.stringify(dims)})`);
  }
  const nAxes = dims.length;
  const nOut = nOutputs ?? chars?.length ?? 3;
  const charList = chars ?? (nOut === 3
    ? [{ cp: 82, ch: 0 }, { cp: 71, ch: 1 }, { cp: 66, ch: 2 }]
    : Array.from({ length: nOut }, (_, i) => ({ cp: 65 + i, ch: i })));
  const cells = dims.map((n) => n - 1);
  const useQuant = quantBudget > 0;
  const sample = makeGridSampler(grid, dims, nOut, srcScale, scale, !useQuant);
  const nCorners = 1 << nAxes;
  const toMobius = (c, d) => (useQuant ? mobiusQuant(c, d, quantBudget) : mobiusCube(c, d));

  return buildNDLutGvarFont({
    family,
    nAxes,
    axisTags,
    upm,
    stride,
    chars: charList,
    axisMax,
    format,
    buildFace: (subset) => {
      const nCh = subset.length;
      const baseCoords = new Array(nAxes);
      const cornerCoords = new Array(nAxes);
      const corners = new Array(nCorners);

      if (nAxes === 1) {
        const nCells = cells[0];
        const leafStart = 1 + nCh;
        const nGlyphs = leafStart + nCh * nCells;
        const advances = new Array(nGlyphs).fill(0);
        const cellDeltas = new Array(nGlyphs).fill(null);
        const stage1 = [];
        for (let ci = 0; ci < nCh; ci++) {
          const ch = subset[ci].ch;
          const leafAlts = [];
          for (let i0 = 0; i0 < nCells; i0++) {
            const leafGid = leafStart + ci * nCells + i0;
            leafAlts.push(leafGid);
            cornerCoords[0] = i0;
            corners[0] = sample(cornerCoords, ch);
            cornerCoords[0] = i0 + 1;
            corners[1] = sample(cornerCoords, ch);
            const mob = toMobius(corners, 1);
            advances[leafGid] = base + mob[0];
            cellDeltas[leafGid] = mob.slice(1);
          }
          stage1.push([1 + ci, leafAlts]);
        }
        const GSUB = buildGsubMulti({ bodies: [makeAltLookup(stage1)], features: [[features[0], [0]]] });
        return { advances, cellDeltas, GSUB };
      }

      const split = Math.ceil(nAxes / 2);
      const midRadices = cells.slice(0, split);
      const leafRadices = cells.slice(split);
      const nMid = midRadices.reduce((a, b) => a * b, 1);
      const nLeafPerMid = leafRadices.reduce((a, b) => a * b, 1);
      const nCells = nMid * nLeafPerMid;
      const midStart = 1 + nCh;
      const leafStart = midStart + nCh * nMid;
      const nGlyphs = leafStart + nCh * nCells;
      const advances = new Array(nGlyphs).fill(0);
      const cellDeltas = new Array(nGlyphs).fill(null);
      const stage1 = [];
      const stage2 = [];

      for (let ci = 0; ci < nCh; ci++) {
        const ch = subset[ci].ch;
        const midAlts = [];
        for (let mIdx = 0; mIdx < nMid; mIdx++) {
          decodeRadix(mIdx, midRadices, baseCoords, 0);
          const midGid = midStart + ci * nMid + mIdx;
          midAlts.push(midGid);
          const leafAlts = [];
          for (let lIdx = 0; lIdx < nLeafPerMid; lIdx++) {
            decodeRadix(lIdx, leafRadices, baseCoords, split);
            const leafGid = leafStart + ci * nCells + mIdx * nLeafPerMid + lIdx;
            leafAlts.push(leafGid);
            for (let m = 0; m < nCorners; m++) {
              for (let b = 0; b < nAxes; b++) cornerCoords[b] = baseCoords[b] + ((m >> b) & 1);
              corners[m] = sample(cornerCoords, ch);
            }
            const mob = toMobius(corners, nAxes);
            advances[leafGid] = base + mob[0];
            cellDeltas[leafGid] = mob.slice(1);
          }
          stage2.push([midGid, leafAlts]);
        }
        stage1.push([1 + ci, midAlts]);
      }
      const GSUB = buildGsubMulti({
        bodies: [makeAltLookup(stage1), makeAltLookup(stage2)],
        features: [[features[0], [0]], [features[1], [1]]],
      });
      return { advances, cellDeltas, GSUB };
    },
  });
}

// Build a single-glyph multi-stage GSUB AlternateSubst (cv01/cv02/...) + HVAR Mixture-of-Experts variable font.
// Routes a base codepoint (default 'A') through 1+ AlternateSubst stages onto expert leaf glyphs whose advance
// widths are interpolated by compact int8/int16 HVAR ItemVariationStore regions (0 counters, 0 @container, taint-free).
export function buildAltHvarMoeFont({
  family = 'AltMoe',
  codepoint = 65,
  features = ['cv01', 'cv02'],
  stages,
  axes,
  axisMax = 1000,
  regions,
  items,
  advances,
  base = 20,
  upm = 1024,
  extra = {},
  format = 'woff2',
  compress = true,
}) {
  if (!Array.isArray(stages) || !stages.length) {
    throw new RangeError('punchcut: buildAltHvarMoeFont requires a non-empty stages array');
  }
  if (!Array.isArray(axes) || !axes.length) {
    throw new RangeError('punchcut: buildAltHvarMoeFont requires a non-empty axes array');
  }
  const nGlyphs = items.length;
  const adv = advances ?? Array.from({ length: nGlyphs }, (_, i) => (i === 0 ? 0 : base));
  const bodies = stages.map((st) => makeAltLookup(st));
  const featList = stages.map((_, i) => [features[i] ?? `cv${String(i + 1).padStart(2, '0')}`, [i]]);
  const GSUB = buildGsubMulti({ bodies, features: featList });
  const axisTags = axes.map((a) => (typeof a === 'string' ? a : a.tag));
  const fvar = buildFvar(axes, axisMax);
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(axes.length, regions, items)]);
  const tables = buildBaseTables({
    family,
    advances: adv,
    segments: [[codepoint, codepoint, 1 - codepoint]],
    upm,
    variable: true,
    axisNames: axisTags,
    extra: { ...extra, GSUB, fvar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(tables, { compress }) : sfnt;
  const fmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmt}'); }`;
  return { bytes, sfnt, fontFaceCss, totalBytes: bytes.length, nGlyphs };
}

// Emit a base-256 numeric `@counter-style` mapping bytes 0..255 onto Private Use codepoints U+E000..U+E0FF.
export function bivariate256CounterStyleCss(name = 'b256', { pad = 2, startCp = 0xE000 } = {}) {
  const syms = Array.from({ length: 256 }, (_, i) => `"\\${(startCp + i).toString(16)}"`).join(' ');
  const zero = `"\\${startCp.toString(16)}"`;
  return `@counter-style ${name} { system: numeric; symbols: ${syms}; pad: ${pad} ${zero}; }`;
}

// Build a 1-lookup 65,536-entry arbitrary 2D bivariate byte LUT font `f(x, y) -> i16` (x, y in 0..255)
// using 4 `64 x 257` GPOS PairPosFormat2 subtables inside one LookupType 9 ExtensionPosFormat1.
// Pair with `bivariate256CounterStyleCss()` (`counter(xy, b256)` where `xy = (x << 8) | y`, or
// `counters(p, "\efff", b256)` to sum multiple independent pairs in one span with 0 GSUB and 0 calc()).
function buildPairPos2Chunk256(fn, startB) {
  const n1 = 64;
  const n2 = 257; // class2 = 0 reserved for separator (0 advance)
  const recBytes = new Uint8Array(n1 * n2 * 2);
  const dv = new DataView(recBytes.buffer);
  let p = 0;
  for (let i = 0; i < n1; i++) {
    dv.setInt16(p, 0, false);
    p += 2;
    const x = startB + i;
    for (let y = 0; y < 256; y++) {
      const raw = Math.round(fn(x, y));
      if (raw < -32768 || raw > 32767) {
        throw new RangeError(`punchcut: 256x256 GPOS fn(${x}, ${y})=${raw} outside int16 [-32768..32767]`);
      }
      dv.setInt16(p, raw, false);
      p += 2;
    }
  }
  const gids1 = Array.from({ length: n1 }, (_, i) => startB + 1 + i);
  const cov = cov1(gids1);
  const cd1 = cat([pack('HHH', 1, startB + 1, n1), ...Array.from({ length: n1 }, (_, i) => pack('H', i))]);
  const cd2 = cat([pack('HHH', 1, 1, 256), ...Array.from({ length: 256 }, (_, i) => pack('H', i + 1))]);
  const hdrLen = 16;
  const covOff = hdrLen + recBytes.length;
  const cd1Off = covOff + cov.length;
  const cd2Off = cd1Off + cd1.length;
  return cat([
    pack('HHHHHHHH', 2, covOff, 0x0004, 0x0000, cd1Off, cd2Off, n1, n2),
    recBytes,
    cov,
    cd1,
    cd2,
  ]);
}

export function buildBivariate256GposFont({
  family = 'Lut256',
  tag = 'l256',
  fn,
  upm = 1000,
  baseAdvance = 0,
  startCp = 0xE000,
  sepCp = 0xEFFF,
  counterName = 'b256',
  format = 'woff2',
  compress = true,
} = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('punchcut: buildBivariate256GposFont requires a function `fn(x, y)`');
  }
  if (typeof tag !== 'string' || tag.length !== 4) {
    throw new RangeError(`punchcut: buildBivariate256GposFont tag (${JSON.stringify(tag)}) must be a 4-char OpenType tag`);
  }
  const chunks = [0, 64, 128, 192].map((startB) => buildPairPos2Chunk256(fn, startB));
  const lHdrLen = 6 + 4 * 2;
  const extSubOffs = [0, 1, 2, 3].map((i) => lHdrLen + i * 8);
  let chunkPos = lHdrLen + 4 * 8;
  const extRecs = chunks.map((ch, i) => {
    const relOff = chunkPos - extSubOffs[i];
    chunkPos += ch.length;
    return pack('HHI', 1, 2, relOff);
  });
  const lookupBody = cat([pack('HHH', 9, 0, 4), ...extSubOffs.map((o) => pack('H', o)), ...extRecs, ...chunks]);
  const lookupList = cat([pack('HH', 1, 4), lookupBody]);
  const featureList = cat([pack('H', 1), pack('tH', tag, 8), pack('HHH', 0, 1, 0)]);
  const scriptList = buildScriptList(['DFLT', 'latn'], [0]);
  const sOff = 10;
  const fOff = sOff + scriptList.length;
  const lOff = fOff + featureList.length;
  const GPOS = cat([pack('HHHHH', 1, 0, sOff, fOff, lOff), scriptList, featureList, lookupList]);
  const advances = new Array(258).fill(baseAdvance);
  advances[0] = 0;
  advances[257] = 0;
  const segments = [
    [startCp, startCp + 255, 1 - startCp],
    [sepCp, sepCp, 257 - sepCp],
  ];
  const tables = buildBaseTables({ family, advances, segments, upm, extra: { GPOS } });
  const sfnt = packSfnt(tables);
  const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(tables, { compress }) : sfnt;
  const fmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmt}'); }`;
  const counterStyleCss = bivariate256CounterStyleCss(counterName, { pad: 2, startCp });
  return {
    bytes,
    sfnt,
    fontFaceCss,
    counterStyleCss,
    totalBytes: bytes.length,
    nGlyphs: 258,
    family,
    tag,
    upm,
    separator: `\\${sepCp.toString(16)}`,
  };
}

// Pure-BMP Base 32,768 (= 2^15) cmap segments covering glyphs 1..32768 (0 GSUB, 0 GPOS, 0 calc()).
const BASE32768_SEGMENTS = [
  [0x4E00, 0x9FFF, 1 - 0x4E00],
  [0xAC00, 0xD7A3, 20993 - 0xAC00],
  [0xE000, 0xE25B, 32165 - 0xE000],
];
let cachedBase32768Symbols = null;

function getBase32768Symbols() {
  if (!cachedBase32768Symbols) {
    const out = [];
    for (let cp = 0x4E00; cp <= 0x9FFF; cp++) out.push(`"\\${cp.toString(16)}"`);
    for (let cp = 0xAC00; cp <= 0xD7A3; cp++) out.push(`"\\${cp.toString(16)}"`);
    for (let cp = 0xE000; cp <= 0xE25B; cp++) out.push(`"\\${cp.toString(16)}"`);
    cachedBase32768Symbols = out.join(' ');
  }
  return cachedBase32768Symbols;
}

// Generates a power-of-two Base 32,768 (2^15) numeric @counter-style over pure BMP codepoints.
// Use pad=0 for 1-glyph 15-bit ROMs (0..32,767), or pad=2 for 2-glyph bit-aligned 30-bit limb splits.
export function base32768CounterStyleCss(name = 'b32k', { pad = 0 } = {}) {
  if (!Number.isInteger(pad) || pad < 0) {
    throw new RangeError(`punchcut: base32768CounterStyleCss pad (${pad}) must be an integer >= 0`);
  }
  const padClause = pad > 0 ? ` pad: ${pad} "\\4e00";` : '';
  return `@counter-style ${name} { system: numeric; symbols: ${getBase32768Symbols()};${padClause} }`;
}

// Builds a zero-GSUB, zero-GPOS, zero-calc() 32,768-entry 15-bit hmtx function ROM font.
// Defaults to WOFF1 ('woff') so sparse 32k-glyph tables stay well below WOFF2's 100x OTS decompression cap.
export function buildBase32768HmtxRom({
  family = 'Base32kRom',
  fn,
  upm = 1000,
  counterName = 'b32k',
  pad = 0,
  format = 'woff',
  compress = true,
} = {}) {
  const isFn = typeof fn === 'function';
  const isArr = !isFn && fn && typeof fn.length === 'number';
  if (!isFn && (!isArr || fn.length !== 32768)) {
    throw new TypeError('punchcut: buildBase32768HmtxRom requires a function `fn(k)` or length-32768 array');
  }
  const advances = new Array(32769);
  advances[0] = 0;
  for (let k = 0; k < 32768; k++) {
    const raw = Math.round(isFn ? fn(k) : fn[k]);
    if (!Number.isFinite(raw) || raw < 0 || raw > 32767) {
      throw new RangeError(`punchcut: buildBase32768HmtxRom advance[${k}]=${raw} outside hmtx [0..32767]`);
    }
    advances[k + 1] = raw;
  }
  const tables = buildBaseTables({ family, advances, segments: BASE32768_SEGMENTS, upm });
  const sfnt = packSfnt(tables);
  let bytes;
  let fmt;
  let uriFmt;
  if (format === 'woff') {
    bytes = packWoff(tables, { compress });
    fmt = 'woff';
    uriFmt = 'woff';
  } else if (format === 'ttf' || format === 'sfnt') {
    bytes = sfnt;
    fmt = 'truetype';
    uriFmt = 'ttf';
  } else if (format === 'woff2') {
    bytes = toWoff2(sfnt);
    fmt = 'woff2';
    uriFmt = 'woff2';
  } else {
    throw new RangeError(`punchcut: buildBase32768HmtxRom unsupported format "${format}"`);
  }
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmt}'); }`;
  const counterStyleCss = base32768CounterStyleCss(counterName, { pad });
  return {
    bytes,
    sfnt,
    fontFaceCss,
    counterStyleCss,
    totalBytes: bytes.length,
    nGlyphs: 32769,
    family,
    upm,
  };
}

// Tail-packed multi-opcode 65,536-entry GPOS ALU font:
// Lookup 0 is a ChainContextPos(8) Format 3 dispatcher matching backtrack opcode glyph [op] before input [x, y]
// and invoking nested ExtensionPos(9) -> PairPosFormat2 lookup (1 + i). All 46-byte ExtensionPos headers sit
// ahead of the shared 33 KB chunk tail so every LookupList uint16 offset remains small even with many 65k tables.
// Optional `gsubPre` fuses a single-pass GSUB stage (SingleSubst or MultipleSubst) ahead of GPOS in one font.
export function buildChainPos65kAluFont({
  family = 'Alu65k',
  tag = 'lalu',
  ops,
  gsubPre = null,
  upm = 1000,
  baseAdvance = 0,
  startCp = 0xE000,
  sepCp = 0xEFFF,
  counterName = 'b256_3',
  format = 'woff2',
  compress = true,
} = {}) {
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > 256) {
    throw new RangeError('punchcut: buildChainPos65kAluFont requires 1..256 ops entries');
  }
  if (typeof tag !== 'string' || tag.length !== 4) {
    throw new RangeError(`punchcut: buildChainPos65kAluFont tag (${JSON.stringify(tag)}) must be a 4-char OpenType tag`);
  }
  const seenOps = new Set();
  const opTables = ops.map((op, idx) => {
    if (!op || !Number.isInteger(op.opcode) || op.opcode < 0 || op.opcode > 255) {
      throw new RangeError(`punchcut: buildChainPos65kAluFont ops[${idx}].opcode must be an integer in 0..255`);
    }
    if (seenOps.has(op.opcode)) {
      throw new RangeError(`punchcut: buildChainPos65kAluFont duplicate opcode ${op.opcode}`);
    }
    seenOps.add(op.opcode);
    if (typeof op.fn !== 'function') {
      throw new TypeError(`punchcut: buildChainPos65kAluFont ops[${idx}].fn must be a function(x, y)`);
    }
    if (op.tag != null && (typeof op.tag !== 'string' || op.tag.length !== 4)) {
      throw new RangeError(`punchcut: buildChainPos65kAluFont ops[${idx}].tag must be a 4-char OpenType tag`);
    }
    return {
      opcode: op.opcode,
      tag: op.tag || null,
      chunks: [0, 64, 128, 192].map((startB) => buildPairPos2Chunk256(op.fn, startB)),
    };
  });

  // Compact ChainContextPosFormat3 subtables using covRange(1, 256) (10 B instead of 516 B).
  const covAllBytes = covRange(1, 256);
  const chainSubs = opTables.map((op, i) => {
    const bCov = cov1([op.opcode + 1]);
    const hdr = 20;
    const bOff = hdr;
    const iOff0 = bOff + bCov.length;
    const iOff1 = iOff0 + covAllBytes.length;
    return cat([
      pack('HHHHHHHHHH', 3, 1, bOff, 2, iOff0, iOff1, 0, 1, 0, 1 + i),
      bCov,
      covAllBytes,
      covAllBytes,
    ]);
  });
  const dispatchLookup = wrapLookup(8, chainSubs);

  const nLookups = 1 + opTables.length;
  const extHdrLen = 6 + 4 * 2 + 4 * 8; // 46 bytes per ExtensionPos(9) lookup
  const llHdrLen = 2 + nLookups * 2;
  const llOffs = [llHdrLen];
  let cur = llHdrLen + dispatchLookup.length;
  for (let i = 0; i < opTables.length; i++) {
    llOffs.push(cur);
    cur += extHdrLen;
  }
  if (llOffs[llOffs.length - 1] > 65535) {
    throw new RangeError(`punchcut: buildChainPos65kAluFont LookupList offset ${llOffs[llOffs.length - 1]} exceeds 65535`);
  }

  let tailPos = cur;
  const extHeaders = [];
  const tailBlobs = [];
  for (let i = 0; i < opTables.length; i++) {
    const myStart = llOffs[1 + i];
    const subOffs = [0, 1, 2, 3].map((k) => 14 + k * 8);
    const extRecs = opTables[i].chunks.map((ch, k) => {
      const recPos = myStart + subOffs[k];
      const rel = tailPos - recPos;
      tailPos += ch.length;
      tailBlobs.push(ch);
      return pack('HHI', 1, 2, rel);
    });
    extHeaders.push(cat([pack('HHH', 9, 0, 4), ...subOffs.map((o) => pack('H', o)), ...extRecs]));
  }
  const lookupList = cat([
    pack('H', nLookups),
    ...llOffs.map((o) => pack('H', o)),
    dispatchLookup,
    ...extHeaders,
    ...tailBlobs,
  ]);

  const featureEntries = [[tag, [0]]];
  for (let i = 0; i < opTables.length; i++) {
    if (opTables[i].tag) featureEntries.push([opTables[i].tag, [1 + i]]);
  }
  featureEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const fTabs = featureEntries.map(([, ls]) => cat([pack('HH', 0, ls.length), ...ls.map((l) => pack('H', l))]));
  let fAt = 2 + featureEntries.length * 6;
  const fRecs = featureEntries.map(([fTag], i) => {
    const o = fAt;
    fAt += fTabs[i].length;
    return pack('tH', fTag, o);
  });
  const featureList = cat([pack('H', featureEntries.length), ...fRecs, ...fTabs]);
  const scriptList = buildScriptList(['DFLT', 'latn'], featureEntries.map((_, i) => i));
  const sOff = 10;
  const fOff = sOff + scriptList.length;
  const lOff = fOff + featureList.length;
  const GPOS = cat([pack('HHHHH', 1, 0, sOff, fOff, lOff), scriptList, featureList, lookupList]);

  const extra = { GPOS };
  if (gsubPre) {
    const gTag = gsubPre.tag || 'lpre';
    if (typeof gTag !== 'string' || gTag.length !== 4) {
      throw new RangeError(`punchcut: buildChainPos65kAluFont gsubPre.tag (${JSON.stringify(gTag)}) must be 4 chars`);
    }
    if (gsubPre.mode === 'single') {
      const isFn = typeof gsubPre.map === 'function';
      const pairs = [];
      for (let x = 0; x < 256; x++) {
        const y = isFn ? gsubPre.map(x) : gsubPre.map[x];
        if (!Number.isInteger(y) || y < 0 || y > 255) {
          throw new RangeError(`punchcut: gsubPre single map(${x})=${y} outside 0..255`);
        }
        pairs.push([x + 1, y + 1]);
      }
      extra.GSUB = buildGsub({ bodies: [wrapLookup(1, [singleSubst(pairs)])], featIdx: [0], tag: gTag });
    } else if (gsubPre.mode === 'multiple') {
      if (typeof gsubPre.expand !== 'function') {
        throw new TypeError('punchcut: gsubPre mode="multiple" requires an expand(x) function');
      }
      const pairs = [];
      for (let x = 0; x < 256; x++) {
        const seq = gsubPre.expand(x);
        if (!Array.isArray(seq) || seq.length < 1 || seq.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) {
          throw new RangeError(`punchcut: gsubPre multiple expand(${x}) must return non-empty array of bytes 0..255`);
        }
        pairs.push([x + 1, seq.map((v) => v + 1)]);
      }
      extra.GSUB = buildGsub({ bodies: [wrapLookup(2, [multSubst(pairs)])], featIdx: [0], tag: gTag });
    } else {
      throw new RangeError(`punchcut: buildChainPos65kAluFont unsupported gsubPre.mode "${gsubPre.mode}"`);
    }
  }

  const advances = new Array(258).fill(baseAdvance);
  advances[0] = 0;
  advances[257] = 0;
  const segments = [
    [startCp, startCp + 255, 1 - startCp],
    [sepCp, sepCp, 257 - sepCp],
  ];
  const tables = buildBaseTables({ family, advances, segments, upm, extra });
  const sfnt = packSfnt(tables);
  const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(tables, { compress }) : sfnt;
  const fmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmt}'); }`;
  const counterStyleCss = bivariate256CounterStyleCss(counterName, { pad: 3, startCp });
  return {
    bytes,
    sfnt,
    fontFaceCss,
    counterStyleCss,
    totalBytes: bytes.length,
    nGlyphs: 258,
    opCount: opTables.length,
    family,
    tag,
    upm,
    separator: `\\${sepCp.toString(16)}`,
  };
}
