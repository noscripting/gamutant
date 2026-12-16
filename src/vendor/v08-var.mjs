import { alloc, cat, f2dot14, fixed16, fontDataUri, fromBytes, pack } from './v01-binary.mjs';
import {
  buildGdef13,
  buildGpos,
  buildGposChain3Sub,
  buildGposPairPos2VarSub,
  buildGposSingleVarSub,
  wrapLookup,
  wrapMarkFilter,
} from './v13-ot.mjs';
import { buildBaseTables, glyphRect, packSfnt, packWoff } from './v05-sfnt.mjs';
import { validateFont } from './v14-validate.mjs';
import { toWoff2 } from './v06-woff2.mjs';

export function buildIvs(axisCount, regions, items) {
  const nReg = regions.length;
  const wordCols = [];
  const byteCols = [];
  for (let c = 0; c < nReg; c++) {
    let need16 = false;
    for (let r = 0; r < items.length; r++) {
      const d = items[r][c];
      if (d < -128 || d > 127) { need16 = true; break; }
    }
    (need16 ? wordCols : byteCols).push(c);
  }
  const order = [...wordCols, ...byteCols];
  const regionList = cat([
    pack('HH', axisCount, nReg),
    ...regions.flatMap((r) => r.map(([s, p, e]) => pack('hhh', s, p, e))),
  ]);
  const ivData = cat([
    pack('HHH', items.length, wordCols.length, nReg),
    ...order.map((c) => pack('H', c)),
    ...items.flatMap((row) => [
      ...wordCols.map((c) => pack('h', row[c])),
      ...byteCols.map((c) => fromBytes([row[c] & 0xff])),
    ]),
  ]);
  return cat([pack('HIHI', 1, 12, 1, 12 + regionList.length), regionList, ivData]);
}

export function buildFvar(axes, maxInput = 1000) {
  const normalized = axes.map((a, i) =>
    typeof a === 'string'
      ? { tag: a, min: 0, def: 0, max: maxInput, nameId: 256 + i }
      : { tag: a.tag, min: a.min ?? 0, def: a.def ?? a.min ?? 0, max: a.max ?? maxInput, nameId: a.nameId ?? 256 + i },
  );
  return cat([
    pack('HHHHHHHH', 1, 0, 16, 2, normalized.length, 20, 0, 4 + 4 * normalized.length),
    ...normalized.map((a) => pack('tiiiHH', a.tag, fixed16(a.min), fixed16(a.def), fixed16(a.max), 0, a.nameId)),
  ]);
}

function encodeSegmentMaps(axisCount, axisMaps = null) {
  const idMap = cat([pack('H', 3), pack('hh', -16384, -16384), pack('hh', 0, 0), pack('hh', 16384, 16384)]);
  if (!axisMaps) return Array.from({ length: axisCount }, () => idMap);
  return Array.from({ length: axisCount }, (_, i) => {
    const stops = axisMaps[i];
    if (!stops || !stops.length) return idMap;
    const byX = new Map();
    for (const [x, y] of stops) byX.set(f2dot14(x), f2dot14(y));
    if (!byX.has(-16384)) byX.set(-16384, -16384);
    if (!byX.has(0)) byX.set(0, 0);
    if (!byX.has(16384)) byX.set(16384, 16384);
    const pts = [...byX.entries()].sort((a, b) => a[0] - b[0]);
    return cat([pack('H', pts.length), ...pts.map(([fx, fy]) => pack('hh', fx, fy))]);
  });
}

export function sampleAvarCurve(fn, { knots = 64, power = 1, negative = false } = {}) {
  const out = [];
  let prev = 0;
  for (let i = 1; i <= knots; i++) {
    const x = (i / knots) ** power;
    const fx = f2dot14(x);
    if (fx <= prev) continue;
    prev = fx;
    const y = Math.max(0, Math.min(1, fn(fx / 16384)));
    const fy = f2dot14(y);
    out.push(negative ? [-fx / 16384, -fy / 16384] : [fx / 16384, fy / 16384]);
  }
  if (prev < 16384) {
    const fy = f2dot14(Math.max(0, Math.min(1, fn(1))));
    out.push(negative ? [-1, -fy / 16384] : [1, fy / 16384]);
  }
  return negative ? out.reverse() : out;
}

export function buildDualSignAvarFont({
  family = 'DualAvar',
  axes,
  regions,
  items,
  advances,
  segments,
  upm = 1000,
  extra = {},
  format = 'woff2',
  compress = true,
}) {
  if (!Array.isArray(axes) || !axes.length) {
    throw new RangeError('punchcut: buildDualSignAvarFont requires a non-empty axes array');
  }
  const normAxes = axes.map((a, i) => (
    typeof a === 'string'
      ? { tag: a, min: -1000, def: 0, max: 1000, nameId: 256 + i }
      : { min: -1000, def: 0, max: 1000, nameId: 256 + i, ...a }
  ));
  const axisMaps = normAxes.map((a) => {
    if (Array.isArray(a.map)) return a.map;
    if (!a.pos && !a.neg) return null;
    const knots = a.knots ?? 64;
    const negPts = typeof a.neg === 'function'
      ? sampleAvarCurve(a.neg, { knots, power: a.negPower ?? 2.4, negative: true })
      : Array.isArray(a.neg) ? a.neg : [[-1, -1]];
    const posPts = typeof a.pos === 'function'
      ? sampleAvarCurve(a.pos, { knots, power: a.posPower ?? 1, negative: false })
      : Array.isArray(a.pos) ? a.pos : [[1, 1]];
    return [...negPts, [0, 0], ...posPts];
  });
  const fvar = buildFvar(normAxes);
  const avar = buildAvar1(axisMaps);
  const ivs = buildIvs(normAxes.length, regions, items);
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), ivs]);
  const sfnt = packSfnt(buildBaseTables({
    family,
    advances,
    segments,
    upm,
    variable: true,
    axisNames: normAxes.map((a) => a.tag),
    extra: { ...extra, fvar, avar, HVAR },
  }));
  const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(buildBaseTables({
    family,
    advances,
    segments,
    upm,
    variable: true,
    axisNames: normAxes.map((a) => a.tag),
    extra: { ...extra, fvar, avar, HVAR },
  }), { compress }) : sfnt;
  const fmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmt}'); }`;
  return { bytes, sfnt, fontFaceCss, totalBytes: bytes.length, nGlyphs: advances.length };
}

function makePruneProbePoints(nIn) {
  if (nIn === 1) return Array.from({ length: 65 }, (_, i) => [i / 64]);
  if (nIn === 2) {
    const pts = [];
    for (let i = 0; i <= 16; i++) for (let j = 0; j <= 16; j++) pts.push([i / 16, j / 16]);
    return pts;
  }
  if (nIn === 3) {
    const pts = [];
    for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) for (let k = 0; k <= 6; k++) pts.push([i / 6, j / 6, k / 6]);
    return pts;
  }
  const primes = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37];
  const pts = [];
  for (let i = 1; i <= 256; i++) {
    const p = new Array(nIn);
    for (let d = 0; d < nIn; d++) {
      const b = primes[d % primes.length];
      let f = 1, r = 0, n = i;
      while (n > 0) { f /= b; r += f * (n % b); n = Math.floor(n / b); }
      p[d] = r;
    }
    pts.push(p);
  }
  return pts;
}

export function evalAvar2Vec({
  W1,
  b1 = null,
  W2,
  W2Neg = null,
  base = 100,
  outOffset = 0,
  outScale = 1,
  domains = null,
  warps = null,
  quantizeF2Dot14 = false,
}, ...xs) {
  const args = xs.length === 1 && Array.isArray(xs[0]) ? xs[0] : xs;
  const nIn = W1[0].length;
  const is2D = Array.isArray(W2[0]);
  const W2Rows = is2D ? W2 : [W2];
  const nOut = W2Rows.length;
  const W2NegRows = !W2Neg
    ? Array.from({ length: nOut }, () => null)
    : (Array.isArray(W2Neg[0]) ? W2Neg : [W2Neg]);
  const bases = Array.isArray(base) ? base : Array(nOut).fill(base);
  const offsets = Array.isArray(outOffset) ? outOffset : Array(nOut).fill(outOffset);
  const scales = Array.isArray(outScale) ? outScale : Array(nOut).fill(outScale);
  const doms = domains ?? Array.from({ length: nIn }, () => [0, 1]);
  const warpList = warps ? Array.from({ length: nIn }, (_, a) => warps[a] ?? null) : Array(nIn).fill(null);

  const norm = new Array(nIn);
  for (let a = 0; a < nIn; a++) {
    const [lo, hi] = doms[a];
    const clamped = Math.max(Math.min(lo, hi), Math.min(Math.max(lo, hi), args[a] ?? 0));
    const w = warpList[a];
    const v = w ? w.fn(clamped) : clamped;
    const wLo = w ? w.fn(lo) : lo;
    const wHi = w ? w.fn(hi) : hi;
    norm[a] = Math.max(0, Math.min(1, (v - wLo) / (wHi - wLo)));
  }

  const qF2 = (v) => (quantizeF2Dot14 ? Math.max(-32768, Math.min(32767, Math.round(v * 16384))) / 16384 : v);
  const nHid = W1.length;
  const hPos = new Float64Array(nHid);
  const hNeg = new Float64Array(nHid);
  for (let k = 0; k < nHid; k++) {
    let h = b1 ? qF2(b1[k] ?? 0) : 0;
    for (let j = 0; j < nIn; j++) h += qF2(W1[k][j]) * norm[j];
    h = Math.max(-1, Math.min(1, h));
    if (h > 0) hPos[k] = h;
    else if (h < 0) hNeg[k] = -h;
  }

  const out = new Array(nOut);
  for (let o = 0; o < nOut; o++) {
    let adv = bases[o];
    const wp = W2Rows[o];
    const wn = W2NegRows[o];
    for (let k = 0; k < nHid; k++) {
      if (hPos[k] > 0) adv += Math.round(wp[k] ?? 0) * hPos[k];
      else if (wn && hNeg[k] > 0) adv += Math.round(wn[k] ?? 0) * hNeg[k];
    }
    out[o] = offsets[o] + (adv - bases[o]) * scales[o];
  }
  return out;
}

export function buildAvar2VecFont({
  family = 'Avar2Vec',
  W1,
  b1 = null,
  W2,
  W2Neg = null,
  base = 100,
  upm = 1000,
  codepoints = null,
  packInt8 = true,
  minWeight = 0,
  pruneRmse = 0,
  format = 'woff2',
  compress = true,
  _skipUnprunedMeasure = false,
}) {
  if (!Array.isArray(W1) || !W1.length || !Array.isArray(W1[0]) || !W1[0].length) {
    throw new RangeError('punchcut: buildAvar2VecFont requires a non-empty 2D W1 matrix [nHid][nIn]');
  }
  if (!Array.isArray(W2) || !W2.length) {
    throw new RangeError('punchcut: buildAvar2VecFont requires a non-empty W2 array ([nHid] or [nOut][nHid])');
  }
  const nHid = W1.length;
  const nIn = W1[0].length;
  const is2D = Array.isArray(W2[0]);
  const rawW2Rows = (is2D ? W2 : [W2]).map((row) => Array.from({ length: nHid }, (_, k) => Math.round(row[k] ?? 0)));
  const nOut = rawW2Rows.length;
  const rawW2NegRows = !W2Neg
    ? Array.from({ length: nOut }, () => Array(nHid).fill(0))
    : (Array.isArray(W2Neg[0]) ? W2Neg : [W2Neg]).map((row) => Array.from({ length: nHid }, (_, k) => Math.round(row?.[k] ?? 0)));
  const bases = Array.isArray(base) ? base.map((v) => Math.round(v)) : Array(nOut).fill(Math.round(base));
  if (bases.length !== nOut) {
    throw new RangeError(`punchcut: buildAvar2VecFont base array length (${bases.length}) must match nOut (${nOut})`);
  }
  const defaultCps = nOut === 1 ? [0x30] : nOut === 2 ? [0x30, 0x6c34] : Array.from({ length: nOut }, (_, o) => (o === 0 ? 0x30 : o === 1 ? 0x6c34 : 0x41 + o - 2));
  const effCodepoints = codepoints ?? defaultCps;
  if (!Array.isArray(effCodepoints) || effCodepoints.length !== nOut) {
    throw new RangeError(`punchcut: buildAvar2VecFont codepoints length (${effCodepoints?.length}) must match nOut (${nOut})`);
  }

  const wPos = rawW2Rows.map((r) => r.slice());
  const wNeg = rawW2NegRows.map((r) => r.slice());
  let origTuples = 0;
  for (let o = 0; o < nOut; o++) {
    for (let k = 0; k < nHid; k++) {
      if (wPos[o][k] !== 0) origTuples++;
      if (wNeg[o][k] !== 0) origTuples++;
    }
  }

  let pruneRmseActual = 0;
  if (minWeight > 0 || pruneRmse > 0) {
    const pts = makePruneProbePoints(nIn);
    const M = pts.length;
    const toF2Val = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 16384))) / 16384;
    const posAct = Array.from({ length: nHid }, () => new Float64Array(M));
    const negAct = Array.from({ length: nHid }, () => new Float64Array(M));
    const posRms = new Float64Array(nHid);
    const negRms = new Float64Array(nHid);
    for (let k = 0; k < nHid; k++) {
      const bk = b1 ? toF2Val(b1[k] ?? 0) : 0;
      const wk = W1[k].map(toF2Val);
      let sp = 0, sn = 0;
      for (let m = 0; m < M; m++) {
        let h = bk;
        const pt = pts[m];
        for (let j = 0; j < nIn; j++) h += wk[j] * pt[j];
        h = Math.max(-1, Math.min(1, h));
        if (h > 0) { posAct[k][m] = h; sp += h * h; }
        else if (h < 0) { const nh = -h; negAct[k][m] = nh; sn += nh * nh; }
      }
      posRms[k] = Math.sqrt(sp / M);
      negRms[k] = Math.sqrt(sn / M);
    }

    const err = Array.from({ length: nOut }, () => new Float64Array(M));
    if (minWeight > 0) {
      for (let o = 0; o < nOut; o++) {
        for (let k = 0; k < nHid; k++) {
          if (wPos[o][k] !== 0 && Math.abs(wPos[o][k]) < minWeight) {
            const w = wPos[o][k];
            for (let m = 0; m < M; m++) err[o][m] -= w * posAct[k][m];
            wPos[o][k] = 0;
          }
          if (wNeg[o][k] !== 0 && Math.abs(wNeg[o][k]) < minWeight) {
            const w = wNeg[o][k];
            for (let m = 0; m < M; m++) err[o][m] -= w * negAct[k][m];
            wNeg[o][k] = 0;
          }
        }
      }
    }

    if (pruneRmse > 0) {
      const cands = [];
      for (let o = 0; o < nOut; o++) {
        for (let k = 0; k < nHid; k++) {
          if (wPos[o][k] !== 0) cands.push({ o, k, sign: 1, w: wPos[o][k], rms: Math.abs(wPos[o][k]) * posRms[k] });
          if (wNeg[o][k] !== 0) cands.push({ o, k, sign: -1, w: wNeg[o][k], rms: Math.abs(wNeg[o][k]) * negRms[k] });
        }
      }
      cands.sort((a, b) => a.rms - b.rms);
      for (const c of cands) {
        const act = c.sign > 0 ? posAct[c.k] : negAct[c.k];
        const eo = err[c.o];
        let sq = 0;
        for (let m = 0; m < M; m++) {
          const d = eo[m] - c.w * act[m];
          sq += d * d;
        }
        if (Math.sqrt(sq / M) <= pruneRmse) {
          for (let m = 0; m < M; m++) eo[m] -= c.w * act[m];
          if (c.sign > 0) wPos[c.o][c.k] = 0;
          else wNeg[c.o][c.k] = 0;
        }
      }
    }

    let maxRmse = 0;
    for (let o = 0; o < nOut; o++) {
      let sq = 0;
      for (let m = 0; m < M; m++) sq += err[o][m] * err[o][m];
      maxRmse = Math.max(maxRmse, Math.sqrt(sq / M));
    }
    pruneRmseActual = maxRmse;
  }

  let keptTuples = 0;
  for (let o = 0; o < nOut; o++) {
    for (let k = 0; k < nHid; k++) {
      if (wPos[o][k] !== 0) keptTuples++;
      if (wNeg[o][k] !== 0) keptTuples++;
    }
  }
  const prunedTuples = origTuples - keptTuples;

  const keptHidIdx = [];
  for (let k = 0; k < nHid; k++) {
    let alive = false;
    for (let o = 0; o < nOut; o++) {
      if (wPos[o][k] !== 0 || wNeg[o][k] !== 0) { alive = true; break; }
    }
    if (alive) keptHidIdx.push(k);
  }
  if (!keptHidIdx.length) keptHidIdx.push(0);
  const effNHid = keptHidIdx.length;
  const prunedHidden = nHid - effNHid;

  const effW1 = keptHidIdx.map((k) => W1[k]);
  const effB1 = b1 ? keptHidIdx.map((k) => b1[k] ?? 0) : null;
  const effW2Rows = wPos.map((row) => keptHidIdx.map((k) => row[k]));
  const effW2NegRows = wNeg.map((row) => keptHidIdx.map((k) => row[k]));

  const hasBias = Array.isArray(effB1) && effB1.some((v) => v !== 0);
  const nSrc = nIn + (hasBias ? 1 : 0);
  const total = nSrc + effNHid;
  const tags = [
    ...Array.from({ length: nIn }, (_, i) => `X${String(i).padStart(3, '0')}`),
    ...(hasBias ? ['B000'] : []),
    ...Array.from({ length: effNHid }, (_, i) => `H${String(i).padStart(3, '0')}`),
  ];
  const fvar = buildFvar([
    ...Array.from({ length: nIn }, (_, i) => ({ tag: `X${String(i).padStart(3, '0')}`, min: 0, def: 0, max: 1000 })),
    ...(hasBias ? [{ tag: 'B000', min: 0, def: 0, max: 1000 }] : []),
    ...Array.from({ length: effNHid }, (_, i) => ({ tag: `H${String(i).padStart(3, '0')}`, min: -1000, def: 0, max: 1000 })),
  ]);
  const full = [-16384, 0, 16384];
  const pos = [0, 16384, 16384];
  const regions = Array.from({ length: nSrc }, (_, k) =>
    Array.from({ length: total }, (_, a) => (a === k ? pos : full)),
  );
  const toF2 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 16384)));
  const items = [
    ...Array.from({ length: nSrc }, () => Array(nSrc).fill(0)),
    ...effW1.map((row, k) => [
      ...row.map(toF2),
      ...(hasBias ? [toF2(effB1[k] ?? 0)] : []),
    ]),
  ];
  const avar = buildAvar2(total, buildIvs(total, regions, items));

  const sharedKeys = [];
  const sharedIndex = new Map();
  for (let k = 0; k < effNHid; k++) {
    let anyPos = false, anyNeg = false;
    for (let o = 0; o < nOut; o++) {
      if (effW2Rows[o][k] !== 0) anyPos = true;
      if (effW2NegRows[o][k] !== 0) anyNeg = true;
    }
    if (anyPos) {
      sharedIndex.set(`${k}:+`, sharedKeys.length);
      sharedKeys.push([k, 16384]);
    }
    if (anyNeg) {
      sharedIndex.set(`${k}:-`, sharedKeys.length);
      sharedKeys.push([k, -16384]);
    }
  }
  const sharedBuf = sharedKeys.length
    ? cat(sharedKeys.map(([k, peak]) => {
        const coords = Array(total).fill(0);
        coords[nSrc + k] = peak;
        return cat(coords.map((c) => pack('h', c)));
      }))
    : alloc(0);

  let int8Tuples = 0;
  let int16Tuples = 0;
  const nGlyphs = 1 + nOut;
  const blocks = [alloc(0)];
  const offs = [0, 0];
  let gPos = 0;
  for (let o = 0; o < nOut; o++) {
    const records = [];
    const data = [];
    for (let k = 0; k < effNHid; k++) {
      const wp = effW2Rows[o][k];
      if (wp !== 0) {
        if (wp < -32768 || wp > 32767) throw new RangeError(`punchcut: gvar delta ${wp} exceeds int16`);
        const is8 = packInt8 && wp >= -128 && wp <= 127;
        const deltas = is8
          ? fromBytes([0x03, 0, wp & 0xff, 0, 0, 0x83])
          : cat([fromBytes([0x43]), pack('hhhh', 0, wp, 0, 0), fromBytes([0x83])]);
        if (is8) int8Tuples++; else int16Tuples++;
        records.push(pack('HH', deltas.length, sharedIndex.get(`${k}:+`)));
        data.push(deltas);
      }
      const wn = effW2NegRows[o][k];
      if (wn !== 0) {
        if (wn < -32768 || wn > 32767) throw new RangeError(`punchcut: gvar delta ${wn} exceeds int16`);
        const is8 = packInt8 && wn >= -128 && wn <= 127;
        const deltas = is8
          ? fromBytes([0x03, 0, wn & 0xff, 0, 0, 0x83])
          : cat([fromBytes([0x43]), pack('hhhh', 0, wn, 0, 0), fromBytes([0x83])]);
        if (is8) int8Tuples++; else int16Tuples++;
        records.push(pack('HH', deltas.length, sharedIndex.get(`${k}:-`)));
        data.push(deltas);
      }
    }
    let blk = records.length
      ? cat([pack('HH', 0x8000 | records.length, 4 + 4 * records.length), ...records, fromBytes([0]), ...data])
      : alloc(0);
    if (blk.length % 2) blk = cat([blk, alloc(1)]);
    blocks.push(blk);
    gPos += blk.length;
    offs.push(gPos);
  }
  const useLong = gPos > 0x1fffe;
  const offTable = useLong ? cat(offs.map((o) => pack('I', o))) : cat(offs.map((o) => pack('H', o >>> 1)));
  const sharedOff = 20 + offTable.length;
  const gvar = cat([
    pack('HHHHIHHI', 1, 0, total, sharedKeys.length, sharedOff, nGlyphs, useLong ? 1 : 0, sharedOff + sharedBuf.length),
    offTable,
    sharedBuf,
    ...blocks,
  ]);

  const segments = effCodepoints
    .map((cp, o) => [cp, cp, (1 + o) - cp])
    .sort((a, b) => a[0] - b[0]);
  const tables = buildBaseTables({
    family,
    advances: [upm, ...bases],
    segments,
    upm,
    variable: true,
    axisNames: tags,
    extra: { fvar, avar, gvar },
  });
  const sfnt = packSfnt(tables);
  const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(tables, { compress }) : sfnt;
  const fmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmt}'); font-display: block; }`;

  let unprunedBytes = bytes.length;
  if (!_skipUnprunedMeasure && (pruneRmse > 0 || minWeight > 0) && prunedTuples > 0) {
    unprunedBytes = buildAvar2VecFont({
      family, W1, b1, W2, W2Neg, base, upm, codepoints: effCodepoints,
      packInt8, minWeight: 0, pruneRmse: 0, format, compress, _skipUnprunedMeasure: true,
    }).totalBytes;
  }

  return {
    bytes,
    sfnt,
    fontFaceCss,
    totalBytes: bytes.length,
    unprunedBytes,
    savedBytes: unprunedBytes - bytes.length,
    nGlyphs,
    nOut,
    codepoints: effCodepoints,
    axisTags: tags,
    hasBias,
    nIn,
    nHid: effNHid,
    origNHid: nHid,
    origTuples,
    keptTuples,
    prunedTuples,
    prunedHidden,
    int8Tuples,
    int16Tuples,
    pruneRmseActual,
    W1: effW1,
    b1: effB1,
    W2: effW2Rows,
    W2Neg: effW2NegRows,
  };
}

export function buildAvar2MlpFont({
  family = 'Avar2Mlp',
  W1,
  b1 = null,
  W2,
  W2Neg = null,
  base = 100,
  upm = 1000,
  codepoint = 0x30,
  codepoints = null,
  packInt8 = true,
  minWeight = 0,
  pruneRmse = 0,
  format = 'woff2',
  compress = true,
}) {
  const is2D = Array.isArray(W2?.[0]);
  const cps = codepoints ?? (is2D ? null : [codepoint]);
  return buildAvar2VecFont({
    family, W1, b1, W2, W2Neg, base, upm, codepoints: cps,
    packInt8, minWeight, pruneRmse, format, compress,
  });
}

export function buildAvar1(axisMaps) {
  const maps = encodeSegmentMaps(axisMaps.length, axisMaps);
  return cat([pack('HHHH', 1, 0, 0, axisMaps.length), ...maps]);
}

export function buildAvar2(axisCount, ivs, axisMaps = null) {
  const maps = encodeSegmentMaps(axisCount, axisMaps);
  const mapsLen = maps.reduce((a, m) => a + m.length, 0);
  return cat([pack('HHHH', 2, 0, 0, axisCount), ...maps, pack('II', 0, 8 + mapsLen + 8), ivs]);
}

export function buildHvarZero(axisCount, glyphCount) {
  const full = [-16384, 0, 16384];
  const pos = [0, 16384, 16384];
  const reg = Array.from({ length: axisCount }, (_, a) => (a === 0 ? pos : full));
  const ivs = buildIvs(axisCount, [reg], Array.from({ length: glyphCount }, () => [0]));
  return cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), ivs]);
}

export function buildGvarTents(values, glyphCount, { axisTag = 'LUTI' } = {}) {
  let span = 1;
  while (span < values.length - 1) span *= 2;
  const records = [];
  const data = [];
  for (let k = 1; k < values.length; k++) {
    if (values[k] === values[0]) continue;
    const deltas = cat([fromBytes([0x43]), pack('hhhh', 0, values[k] - values[0], 0, 0), fromBytes([0x83])]);
    records.push(pack('HHhhh', deltas.length, 0xc000, (k * 16384) / span, ((k - 1) * 16384) / span, (Math.min(span, k + 1) * 16384) / span));
    data.push(deltas);
  }
  const block = records.length ? cat([pack('HH', 0x8000 | records.length, 4 + 10 * records.length), ...records, fromBytes([0]), ...data]) : alloc(0);
  const offset = 20 + 4 * (glyphCount + 1);
  const offsets = Array.from({ length: glyphCount + 1 }, (_, i) => (i < 2 ? 0 : block.length));
  return {
    fvar: pack('HHHHHHHHtIIIHH', 1, 0, 16, 2, 1, 20, 0, 8, axisTag, 0, 0, span * 65536, 0, 256),
    gvar: cat([pack('HHHHIHHI', 1, 0, 1, 0, offset, glyphCount, 1, offset), ...offsets.map((o) => pack('I', o)), block]),
  };
}

const MOE_SELECTOR_POOL = 'ABCDEFGHIJKLMOPQRSUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const fmtNum = (n) => (Object.is(n, -0) ? '0' : Number(n.toFixed(9)).toString());
const clampF2 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 16384)));

function evalRegionScalar(coord, startF2, peakF2, endF2) {
  const s = startF2 / 16384;
  const p = peakF2 / 16384;
  const e = endF2 / 16384;
  if (p === 0) return 1;
  if (coord < s || coord > e) return 0;
  if (coord === p) return 1;
  if (coord < p) return p === s ? 0 : (coord - s) / (p - s);
  return e === p ? 0 : (e - coord) / (e - p);
}

function normalizeMoeSpec({
  inputs,
  hidden,
  experts,
  base = 100,
  targetChar = 'T',
  noiseChar = 'N',
  axisMax = 1000,
}) {
  const nIn = typeof inputs === 'number' ? inputs : (Array.isArray(inputs) ? inputs.length : 0);
  if (!Number.isInteger(nIn) || nIn < 1) {
    throw new RangeError('punchcut: buildAvar2GposMoe requires inputs >= 1 (integer or non-empty array)');
  }
  if (!Array.isArray(hidden) || !hidden.length) {
    throw new RangeError('punchcut: buildAvar2GposMoe requires a non-empty hidden array');
  }
  if (!Array.isArray(experts) || experts.length < 2) {
    throw new RangeError('punchcut: buildAvar2GposMoe requires experts array with K >= 2');
  }
  const targetCp = targetChar.codePointAt(0);
  const noiseCp = noiseChar.codePointAt(0);
  if (targetCp === noiseCp) {
    throw new RangeError('punchcut: buildAvar2GposMoe targetChar and noiseChar must be distinct');
  }

  const inputTags = Array.from({ length: nIn }, (_, i) => {
    const raw = Array.isArray(inputs) ? inputs[i] : null;
    if (raw && typeof raw === 'object' && typeof raw.tag === 'string' && raw.tag.length === 4) return raw.tag;
    if (typeof raw === 'string' && raw.length === 4 && !raw.startsWith('--')) return raw;
    return `X${String(i).padStart(3, '0')}`;
  });

  const nHid = hidden.length;
  let hasBias = false;
  let hasSignedHidden = false;
  const parsedHidden = hidden.map((h, k) => {
    if (Array.isArray(h)) {
      if (h.length !== nIn) throw new RangeError(`punchcut: hidden[${k}] weights length (${h.length}) must equal nIn (${nIn})`);
      if (h.some((w) => w < 0)) hasSignedHidden = true;
      return { kind: 'linear', weights: h.map(Number), bias: 0 };
    }
    if (!h || typeof h !== 'object') {
      throw new TypeError(`punchcut: hidden[${k}] must be an object or weight array`);
    }
    if (Array.isArray(h.weights)) {
      if (h.weights.length !== nIn) throw new RangeError(`punchcut: hidden[${k}].weights length (${h.weights.length}) must equal nIn (${nIn})`);
      const bias = Number(h.bias ?? 0);
      if (bias !== 0) hasBias = true;
      if (bias < 0 || h.weights.some((w) => w < 0)) hasSignedHidden = true;
      return { kind: 'linear', weights: h.weights.map(Number), bias };
    }
    if (Array.isArray(h.terms)) {
      const terms = h.terms.map((t, ti) => {
        const j = t.input;
        if (!Number.isInteger(j) || j < 0 || j >= nIn) {
          throw new RangeError(`punchcut: hidden[${k}].terms[${ti}].input (${j}) out of bounds 0..${nIn - 1}`);
        }
        const start = Number(t.start ?? t.thresh ?? 0);
        const peak = Number(t.peak ?? 1);
        const end = Number(t.end ?? 1);
        const gain = Number(t.gain ?? 1);
        if (gain < 0) hasSignedHidden = true;
        return { input: j, start, peak, end, gain };
      });
      const bias = Number(h.bias ?? 0);
      if (bias !== 0) hasBias = true;
      if (bias < 0) hasSignedHidden = true;
      return { kind: 'terms', terms, bias };
    }
    const j = h.input;
    if (!Number.isInteger(j) || j < 0 || j >= nIn) {
      throw new RangeError(`punchcut: hidden[${k}].input (${j}) out of bounds 0..${nIn - 1}`);
    }
    const start = Number(h.start ?? h.thresh ?? 0);
    const peak = Number(h.peak ?? 1);
    const end = Number(h.end ?? 1);
    const gain = Number(h.gain ?? 1);
    if (!(start <= peak && peak <= end) || start < -1 || end > 1) {
      throw new RangeError(`punchcut: hidden[${k}] tent [${start}, ${peak}, ${end}] must satisfy -1 <= start <= peak <= end <= 1`);
    }
    if (gain < 0) hasSignedHidden = true;
    return { kind: 'relu', input: j, start, peak, end, gain };
  });

  const usedCps = new Set([targetCp, noiseCp]);
  const pool = [...MOE_SELECTOR_POOL].filter((ch) => !usedCps.has(ch.codePointAt(0)));
  let poolIdx = 0;
  let hasNegWeights = false;
  const baseAdv = Math.round(base);
  const parsedExperts = experts.map((ex, i) => {
    const isArr = Array.isArray(ex);
    const rawW = isArr ? ex : ex?.weights;
    if (!Array.isArray(rawW) || rawW.length !== nHid) {
      throw new RangeError(`punchcut: experts[${i}] weights length (${rawW?.length}) must equal hidden.length (${nHid})`);
    }
    const weights = rawW.map((v) => {
      const r = Math.round(Number(v));
      if (r < -32768 || r > 32767) throw new RangeError(`punchcut: experts[${i}] weight ${r} exceeds int16`);
      return r;
    });
    const rawNeg = !isArr && Array.isArray(ex.negWeights) ? ex.negWeights : null;
    if (rawNeg && rawNeg.length !== nHid) {
      throw new RangeError(`punchcut: experts[${i}].negWeights length (${rawNeg.length}) must equal hidden.length (${nHid})`);
    }
    const negWeights = rawNeg ? rawNeg.map((v) => Math.round(Number(v))) : Array(nHid).fill(0);
    if (negWeights.some((v) => v !== 0)) { hasNegWeights = true; hasSignedHidden = true; }
    const expertBase = !isArr && ex.base != null ? Math.round(Number(ex.base)) : baseAdv;
    const xAdv = expertBase - baseAdv;
    if (xAdv < -32768 || xAdv > 32767) throw new RangeError(`punchcut: experts[${i}] base offset ${xAdv} exceeds int16`);
    let selector = !isArr && typeof ex.selector === 'string' && ex.selector.length ? ex.selector : null;
    if (selector) {
      const cp = selector.codePointAt(0);
      if (usedCps.has(cp)) throw new RangeError(`punchcut: experts[${i}] selector "${selector}" collides with target/noise/another expert`);
      usedCps.add(cp);
    } else {
      while (poolIdx < pool.length && usedCps.has(pool[poolIdx].codePointAt(0))) poolIdx++;
      if (poolIdx >= pool.length) throw new RangeError(`punchcut: experts[${i}] ran out of default selector glyphs; pass explicit selector`);
      selector = pool[poolIdx++];
      usedCps.add(selector.codePointAt(0));
    }
    return {
      index: i,
      name: !isArr && ex.name ? String(ex.name) : selector,
      selector,
      selectorCp: selector.codePointAt(0),
      weights,
      negWeights,
      base: expertBase,
      xAdv,
    };
  });

  const nSrc = nIn + (hasBias ? 1 : 0);
  const totalAxes = nSrc + nHid;
  const full = [-16384, 0, 16384];
  const avarRegionList = [];
  const avarRegionKey = new Map();
  const getRegionIdx = (axisIdx, sF2, pF2, eF2) => {
    const key = `${axisIdx}:${sF2}:${pF2}:${eF2}`;
    if (avarRegionKey.has(key)) return avarRegionKey.get(key);
    const idx = avarRegionList.length;
    avarRegionKey.set(key, idx);
    avarRegionList.push({ axisIdx, tent: [sF2, pF2, eF2] });
    return idx;
  };

  const hiddenContribs = parsedHidden.map((h) => {
    const entries = [];
    if (h.kind === 'relu') {
      const rIdx = getRegionIdx(h.input, f2dot14(h.start), f2dot14(h.peak), f2dot14(h.end));
      entries.push([rIdx, clampF2(h.gain)]);
    } else if (h.kind === 'linear') {
      for (let j = 0; j < nIn; j++) {
        if (h.weights[j] !== 0) {
          const rIdx = getRegionIdx(j, 0, 16384, 16384);
          entries.push([rIdx, clampF2(h.weights[j])]);
        }
      }
      if (h.bias !== 0) {
        const rIdx = getRegionIdx(nIn, 0, 16384, 16384);
        entries.push([rIdx, clampF2(h.bias)]);
      }
    } else {
      for (const t of h.terms) {
        if (t.gain !== 0) {
          const rIdx = getRegionIdx(t.input, f2dot14(t.start), f2dot14(t.peak), f2dot14(t.end));
          entries.push([rIdx, clampF2(t.gain)]);
        }
      }
      if (h.bias !== 0) {
        const rIdx = getRegionIdx(nIn, 0, 16384, 16384);
        entries.push([rIdx, clampF2(h.bias)]);
      }
    }
    return entries;
  });

  if (!avarRegionList.length) {
    getRegionIdx(0, 0, 16384, 16384);
  }
  const nAvarReg = avarRegionList.length;
  const avarRegions = avarRegionList.map(({ axisIdx, tent }) =>
    Array.from({ length: totalAxes }, (_, a) => (a === axisIdx ? tent : full)),
  );
  const avarItems = [
    ...Array.from({ length: nSrc }, () => Array(nAvarReg).fill(0)),
    ...hiddenContribs.map((entries) => {
      const row = Array(nAvarReg).fill(0);
      for (const [rIdx, d] of entries) row[rIdx] = Math.max(-32768, Math.min(32767, row[rIdx] + d));
      return row;
    }),
  ];

  const tags = [
    ...inputTags,
    ...(hasBias ? ['B000'] : []),
    ...Array.from({ length: nHid }, (_, i) => `H${String(i).padStart(3, '0')}`),
  ];

  return {
    nIn,
    nHid,
    nSrc,
    totalAxes,
    hasBias,
    hasSignedHidden,
    hasNegWeights,
    axisMax,
    baseAdv,
    targetChar,
    targetCp,
    noiseChar,
    noiseCp,
    tags,
    inputTags,
    parsedHidden,
    parsedExperts,
    avarRegionList,
    avarRegions,
    avarItems,
  };
}

export function evalAvar2GposMoe(
  {
    inputs,
    hidden,
    experts,
    base = 100,
    domains = null,
    outOffset = 0,
    outScale = 1,
    targetChar = 'T',
    noiseChar = 'N',
    axisMax = 1000,
    quantizeF2Dot14 = true,
  },
  xs,
  expert = null,
) {
  const spec = normalizeMoeSpec({ inputs, hidden, experts, base, targetChar, noiseChar, axisMax });
  const args = Array.isArray(xs) ? xs : [xs];
  const doms = domains ?? Array.from({ length: spec.nIn }, () => [0, 1]);
  const qF2 = (v) => (quantizeF2Dot14 ? Math.round(v * 16384) / 16384 : v);

  const srcCoords = new Float64Array(spec.nSrc);
  for (let j = 0; j < spec.nIn; j++) {
    const [lo, hi] = doms[j];
    const clamped = Math.max(Math.min(lo, hi), Math.min(Math.max(lo, hi), Number(args[j] ?? 0)));
    srcCoords[j] = qF2(Math.max(0, Math.min(1, (clamped - lo) / (hi - lo))));
  }
  if (spec.hasBias) srcCoords[spec.nIn] = 1;

  const regScalars = spec.avarRegionList.map(({ axisIdx, tent }) =>
    evalRegionScalar(srcCoords[axisIdx], tent[0], tent[1], tent[2]),
  );

  const hLo = spec.hasSignedHidden ? -1 : 0;
  const hAct = new Float64Array(spec.nHid);
  for (let k = 0; k < spec.nHid; k++) {
    const row = spec.avarItems[spec.nSrc + k];
    let acc = 0;
    for (let r = 0; r < regScalars.length; r++) {
      if (row[r] !== 0) acc += regScalars[r] * (row[r] / 16384);
    }
    hAct[k] = Math.max(hLo, Math.min(1, acc));
  }

  const rawMode = outOffset === 0 && outScale === 1;
  const results = spec.parsedExperts.map((ex) => {
    let adv = ex.base;
    for (let k = 0; k < spec.nHid; k++) {
      const h = hAct[k];
      if (h > 0 && ex.weights[k] !== 0) adv += ex.weights[k] * h;
      else if (h < 0 && ex.negWeights[k] !== 0) adv += ex.negWeights[k] * (-h);
    }
    return rawMode ? adv : outOffset + (adv - spec.baseAdv) * outScale;
  });

  if (expert === null || expert === undefined) return results;
  if (typeof expert === 'number') return results[expert];
  const idx = spec.parsedExperts.findIndex((e) => e.selector === expert || e.name === expert);
  if (idx < 0) throw new RangeError(`punchcut: evalAvar2GposMoe unknown expert "${expert}"`);
  return results[idx];
}

export function buildAvar2GposMoeFont({
  family = 'Avar2GposMoe',
  inputs,
  hidden,
  experts,
  base = 100,
  upm = 1000,
  axisMax = 1000,
  targetChar = 'T',
  noiseChar = 'N',
  featureTag = 'calt',
  format = 'woff2',
  compress = true,
}) {
  const spec = normalizeMoeSpec({ inputs, hidden, experts, base, targetChar, noiseChar, axisMax });
  const K = spec.parsedExperts.length;
  const nGlyphs = 3 + K; // 0: .notdef, 1: target, 2..1+K: K selectors, 2+K: noise mark

  const fvar = buildFvar([
    ...spec.inputTags.map((tag) => ({ tag, min: 0, def: 0, max: axisMax })),
    ...(spec.hasBias ? [{ tag: 'B000', min: 0, def: 0, max: axisMax }] : []),
    ...Array.from({ length: spec.nHid }, (_, k) => ({
      tag: `H${String(k).padStart(3, '0')}`,
      min: spec.hasSignedHidden ? -axisMax : 0,
      def: 0,
      max: axisMax,
    })),
  ]);
  const avarIvs = buildIvs(spec.totalAxes, spec.avarRegions, spec.avarItems);
  const avar = buildAvar2(spec.totalAxes, avarIvs);
  const HVAR = buildHvarZero(spec.totalAxes, nGlyphs);

  const full = [-16384, 0, 16384];
  const pos = [0, 16384, 16384];
  const neg = [-16384, -16384, 0];
  const gdefRegions = [
    ...Array.from({ length: spec.nHid }, (_, k) =>
      Array.from({ length: spec.totalAxes }, (_, a) => (a === spec.nSrc + k ? pos : full)),
    ),
    ...(spec.hasNegWeights
      ? Array.from({ length: spec.nHid }, (_, k) =>
          Array.from({ length: spec.totalAxes }, (_, a) => (a === spec.nSrc + k ? neg : full)),
        )
      : []),
  ];
  const gdefItems = spec.parsedExperts.map((ex) =>
    spec.hasNegWeights ? [...ex.weights, ...ex.negWeights] : ex.weights,
  );
  const gdefIvs = buildIvs(spec.totalAxes, gdefRegions, gdefItems);
  const selectorGids = Array.from({ length: K }, (_, e) => 2 + e);
  const gdefClasses = [1, ...Array(K).fill(3), 3];
  const GDEF = buildGdef13(1, gdefClasses, gdefIvs, [selectorGids]);

  const singleLookups = spec.parsedExperts.map((ex, e) =>
    wrapLookup(1, [buildGposSingleVarSub([1], e, 0, ex.xAdv)]),
  );
  const routerLookup = wrapMarkFilter(
    8,
    spec.parsedExperts.map((_, e) => buildGposChain3Sub({ back: [[2 + e]], inp: [[1]], pos: [[0, e]] })),
    0,
  );
  const GPOS = buildGpos({
    bodies: [...singleLookups, routerLookup],
    featIdx: [K],
    tag: featureTag,
  });

  const pairs = [
    [spec.targetCp, 1],
    ...spec.parsedExperts.map((ex, e) => [ex.selectorCp, 2 + e]),
    [spec.noiseCp, 2 + K],
  ].sort((a, b) => a[0] - b[0]);
  const segments = [];
  for (const [cp, gid] of pairs) {
    const delta = gid - cp;
    const prev = segments[segments.length - 1];
    if (prev && prev[1] + 1 === cp && prev[2] === delta) prev[1] = cp;
    else segments.push([cp, cp, delta]);
  }

  const advances = [upm, spec.baseAdv, ...Array(K).fill(0), 0];
  const tables = buildBaseTables({
    family,
    advances,
    segments,
    upm,
    variable: true,
    axisNames: spec.tags,
    extra: { fvar, avar, HVAR, GDEF, GPOS },
  });
  const sfnt = packSfnt(tables);
  const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(tables, { compress }) : sfnt;
  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;

  const selectors = spec.parsedExperts.map((ex) => ex.selector);
  const encodeExpert = (expertIdxOrSel, noiseCount = 0) => {
    const sel = typeof expertIdxOrSel === 'number' ? selectors[expertIdxOrSel] : String(expertIdxOrSel);
    if (!selectors.includes(sel)) throw new RangeError(`punchcut: buildAvar2GposMoeFont unknown expert "${expertIdxOrSel}"`);
    return `${sel}${spec.noiseChar.repeat(noiseCount)}${spec.targetChar}`;
  };

  return {
    family,
    bytes,
    sfnt,
    fontFaceCss,
    totalBytes: bytes.length,
    nGlyphs,
    nIn: spec.nIn,
    nHid: spec.nHid,
    nExperts: K,
    hasBias: spec.hasBias,
    axisTags: spec.tags,
    inputTags: spec.inputTags,
    selectors,
    targetChar: spec.targetChar,
    noiseChar: spec.noiseChar,
    base: spec.baseAdv,
    expertBases: spec.parsedExperts.map((e) => e.base),
    upm,
    axisMax,
    encodeExpert,
    evaluate: (xs, expert = null, domains = null) =>
      evalAvar2GposMoe({ inputs, hidden, experts, base, domains, targetChar, noiseChar, axisMax }, xs, expert),
  };
}

export function buildAvar2GposMoeCss({
  name = 'avar2moe',
  family,
  inputs,
  domains = null,
  hidden,
  experts,
  output = '--w',
  outOffset = 0,
  outScale = 1,
  base = 100,
  upm = 1000,
  axisMax = 1000,
  targetChar = 'T',
  noiseChar = 'N',
  noiseCount = 0,
  featureTag = 'calt',
  format = 'woff2',
  fontUrl = null,
  selector = `.${name}`,
} = {}) {
  if (typeof name !== 'string' || !/^[a-zA-Z][\w-]*$/.test(name)) {
    throw new RangeError(`punchcut: buildAvar2GposMoeCss name (${name}) must be a CSS identifier`);
  }
  if (typeof output !== 'string' || !/^--[a-zA-Z][\w-]*$/.test(output)) {
    throw new RangeError(`punchcut: buildAvar2GposMoeCss output (${output}) must be a CSS custom property`);
  }
  const nIn = typeof inputs === 'number' ? inputs : (Array.isArray(inputs) ? inputs.length : 0);
  if (!Number.isInteger(nIn) || nIn < 1) {
    throw new RangeError('punchcut: buildAvar2GposMoeCss requires inputs >= 1 (integer or custom-property array)');
  }
  const inProps = Array.isArray(inputs) && inputs.every((p) => typeof p === 'string' && p.startsWith('--'))
    ? inputs
    : Array.from({ length: nIn }, (_, a) => `--${name}-x${a}`);
  const doms = domains ?? Array.from({ length: nIn }, () => [0, 1]);
  if (!Array.isArray(doms) || doms.length !== nIn || doms.some((r) => !Array.isArray(r) || r.length !== 2 || !(r[1] > r[0]))) {
    throw new RangeError('punchcut: buildAvar2GposMoeCss domains must be [min, max] pairs with max > min for each input');
  }

  const fontFamily = family ?? `PunchcutMoe_${name}`;
  const font = buildAvar2GposMoeFont({
    family: fontFamily,
    inputs: nIn,
    hidden,
    experts,
    base,
    upm,
    axisMax,
    targetChar,
    noiseChar,
    featureTag,
    format,
  });

  const P = `--${name}`;
  const propSet = new Set();
  const propRules = [];
  const addProp = (p, inherits = true, init = 0) => {
    if (propSet.has(p)) return;
    propSet.add(p);
    propRules.push(`@property ${p} { syntax: '<number>'; inherits: ${inherits}; initial-value: ${init}; }`);
  };
  for (const p of inProps) addProp(p, true, doms[inProps.indexOf(p)]?.[0] ?? 0);
  for (let j = 0; j < nIn; j++) addProp(`${P}-ax${j}`, true, 0);
  addProp(output, false, -1);

  const coordDecls = [];
  for (let j = 0; j < nIn; j++) {
    const [lo, hi] = doms[j];
    const inv = axisMax / (hi - lo);
    const shift = lo === 0 ? `var(${inProps[j]})` : lo < 0 ? `(var(${inProps[j]}) + ${fmtNum(-lo)})` : `(var(${inProps[j]}) - ${fmtNum(lo)})`;
    const expr = Math.abs(inv - 1) < 1e-12 ? shift : `${shift} * ${fmtNum(inv)}`;
    coordDecls.push(`${P}-ax${j}: clamp(0, ${expr}, ${fmtNum(axisMax)});`);
  }

  const fvsParts = font.inputTags.map((tag, j) => `'${tag}' var(${P}-ax${j})`);
  if (font.hasBias) fvsParts.push(`'B000' ${axisMax}`);

  const rawMode = outOffset === 0 && outScale === 1;
  const outExpr = rawMode
    ? 'round(100cqw / 1px)'
    : `calc(${outOffset === 0 ? '' : `${fmtNum(outOffset)} + `}(round(100cqw / 1px) - ${font.base}) * ${fmtNum(outScale)})`;

  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const fontFaceCss = fontUrl
    ? `@font-face { font-family: '${fontFamily}'; src: url('${fontUrl}') format('${fmtCss}'); font-display: block; }`
    : font.fontFaceCss;

  const rules = [
    `${selector} { ${coordDecls.join(' ')} }`,
    `${selector} .${name}-e { display: inline-block; font: ${upm}px/1 '${fontFamily}'; font-weight: 400; font-synthesis: none; font-feature-settings: '${featureTag}' 1; font-variation-settings: ${fvsParts.join(', ')}; letter-spacing: 0; word-spacing: 0; white-space: nowrap; }`,
    `${selector} .${name}-cq { width: 100%; height: 1px; container-type: inline-size; }`,
    `${selector} .${name}-out { ${output}: ${outExpr}; }`,
  ];

  const html = `<div class="${name}">`
    + font.selectors.map((sel, i) =>
      `<div class="${name}-e" data-expert="${i}" data-selector="${sel}">${font.encodeExpert(i, noiseCount)}<div class="${name}-cq"><b class="${name}-out"></b></div></div>`,
    ).join('')
    + '</div>';

  const css = [fontFaceCss, ...propRules, ...rules].join('\n');
  const evaluate = (xs, expert = null) =>
    evalAvar2GposMoe({
      inputs: nIn,
      hidden,
      experts,
      base,
      domains: doms,
      outOffset,
      outScale,
      targetChar,
      noiseChar,
      axisMax,
    }, xs, expert);

  return {
    name,
    family: fontFamily,
    inputs: inProps,
    domains: doms,
    output,
    selectors: font.selectors,
    targetChar: font.targetChar,
    noiseChar: font.noiseChar,
    noiseCount,
    font,
    fontFaceCss,
    css,
    html,
    encodeExpert: font.encodeExpert,
    evaluate,
  };
}

export function evalGposReluMlp(spec, xs) {
  const { weights, biases, heads = null, domains = null, axisMax = 1000 } = spec;
  const K = weights.length;
  const D = weights[0]?.length ?? 0;
  const u = Array.from({ length: D }, (_, j) => {
    const [lo, hi] = domains ? domains[j] : [0, axisMax];
    const t = Math.max(0, Math.min(1, (xs[j] - lo) / (hi - lo)));
    return Math.round(t * 16384) / 16384; // F2Dot14 axis quantization
  });
  const hidden = Array.from({ length: K }, (_, k) => {
    let z = biases[k] ?? 0;
    for (let j = 0; j < D; j++) z += (weights[k][j] ?? 0) * u[j];
    return Math.max(0, Math.round(z));
  });
  if (!heads) {
    return { hidden, sum: hidden.reduce((a, b) => a + b, 0) };
  }
  const outputs = heads.map((h) => {
    let pos = 0;
    let neg = 0;
    for (let k = 0; k < K; k++) {
      const v = h[k] ?? 0;
      if (v > 0) pos += hidden[k] * v;
      else if (v < 0) neg += hidden[k] * (-v);
    }
    return Math.round(pos) - Math.round(neg);
  });
  return { hidden, outputs };
}

export function buildGposReluMlpFont({
  family = 'GposReluMlp',
  weights,
  biases,
  inputTags = null,
  axisMax = 1000,
  upm = 1000,
  baseCodepoint = 0xe000,
  featureTag = 'calt',
  format = 'woff2',
} = {}) {
  if (!Array.isArray(weights) || !weights.length || !Array.isArray(weights[0]) || !weights[0].length) {
    throw new RangeError('punchcut: buildGposReluMlpFont requires non-empty weights[K][D]');
  }
  const K = weights.length;
  const D = weights[0].length;
  if (!Array.isArray(biases) || biases.length !== K) {
    throw new RangeError(`punchcut: biases length (${biases?.length}) must match weights length (${K})`);
  }
  const tags = inputTags ?? Array.from({ length: D }, (_, j) => `X${String(j).padStart(3, '0')}`);
  if (tags.length !== D) throw new RangeError('punchcut: inputTags length must match input dimension D');
  const qWeights = weights.map((row) => row.map((v) => Math.round(v)));
  const qBiases = biases.map((v) => Math.round(v));

  const fvar = buildFvar(tags, axisMax);
  const HVAR = buildHvarZero(D, K + 1);
  const full = [-16384, 0, 16384];
  const pos = [0, 16384, 16384];
  const regions = Array.from({ length: D }, (_, j) =>
    Array.from({ length: D }, (_, a) => (a === j ? pos : full)),
  );
  const ivs = buildIvs(D, regions, qWeights);
  const GDEF = buildGdef13(1, Array(K).fill(1), ivs);
  const lookups = [];
  const featIdx = [];
  for (let k = 0; k < K; k++) {
    lookups.push(wrapLookup(1, [buildGposSingleVarSub([k + 1], k, 0, qBiases[k])]));
    featIdx.push(k);
  }
  const GPOS = buildGpos({ bodies: lookups, featIdx, tag: featureTag });
  const adv = [upm, ...Array(K).fill(0)];
  const segments = [[baseCodepoint, baseCodepoint + K - 1, 1 - baseCodepoint]];
  const tables = buildBaseTables({
    family,
    upm,
    advances: adv,
    segments,
    variable: true,
    axisNames: tags,
    extra: { fvar, HVAR, GDEF, GPOS },
  });
  const sfnt = packSfnt(tables);
  const bytes = format === 'ttf' ? sfnt : format === 'woff' ? packWoff(tables) : toWoff2(sfnt);
  const uri = fontDataUri(bytes, format);
  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${uri}) format('${fmtCss}'); font-display: block; }`;
  const neuronChar = (k) => String.fromCodePoint(baseCodepoint + k);
  return {
    family,
    format,
    bytes,
    totalBytes: bytes.length,
    uri,
    fontFaceCss,
    inputTags: tags,
    axisMax,
    upm,
    hiddenCount: K,
    inputCount: D,
    baseCodepoint,
    featureTag,
    weights: qWeights,
    biases: qBiases,
    neuronChar,
  };
}

export function buildGposReluMlpCss({
  name = 'gpos-mlp',
  selector = `.${name}`,
  family = null,
  weights,
  biases,
  heads = null,
  inputs = null,
  domains = null,
  output = `--${name}-y`,
  axisMax = 1000,
  upm = 1000,
  featureTag = 'calt',
  format = 'woff2',
} = {}) {
  const fontFamily = family ?? `GposRelu_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
  const font = buildGposReluMlpFont({ family: fontFamily, weights, biases, axisMax, upm, featureTag, format });
  const D = font.inputCount;
  const K = font.hiddenCount;
  const inProps = inputs ?? Array.from({ length: D }, (_, j) => `--${name}-x${j}`);
  const doms = domains ?? Array.from({ length: D }, () => [0, axisMax]);
  const P = `--${name}`;
  const propRules = [];
  for (let j = 0; j < D; j++) {
    propRules.push(`@property ${inProps[j]} { syntax: '<number>'; inherits: true; initial-value: ${doms[j][0]}; }`);
    propRules.push(`@property ${P}-ax${j} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  }
  propRules.push(`@property ${output} { syntax: '<number>'; inherits: false; initial-value: -1; }`);

  const coordDecls = [];
  for (let j = 0; j < D; j++) {
    const [lo, hi] = doms[j];
    const inv = axisMax / (hi - lo);
    const shift = lo === 0 ? `var(${inProps[j]})` : lo < 0 ? `(var(${inProps[j]}) + ${-lo})` : `(var(${inProps[j]}) - ${lo})`;
    const expr = Math.abs(inv - 1) < 1e-12 ? shift : `${shift} * ${inv}`;
    coordDecls.push(`${P}-ax${j}: clamp(0, ${expr}, ${axisMax});`);
  }
  const fvs = font.inputTags.map((t, j) => `'${t}' var(${P}-ax${j})`).join(', ');
  const rules = [
    `${selector} { ${coordDecls.join(' ')} }`,
    `${selector} .${name}-wrap { display: inline-grid; width: max-content; }`,
    `${selector} .${name}-row { grid-area: 1/1; font-size: 0; white-space: nowrap; }`,
    `${selector} .${name}-n { display: inline-block; font: ${upm}px/1 '${fontFamily}'; text-rendering: optimizeLegibility; font-feature-settings: '${featureTag}' 1; font-variation-settings: ${fvs}; }`,
    `${selector} .${name}-cq { grid-area: 1/1; container-type: inline-size; }`,
    `${selector} .${name}-cq > b { ${output}: round(100cqw / 1px); }`,
  ];

  const rowFor = (vList, sign) => {
    let s = '';
    for (let k = 0; k < K; k++) {
      const v = vList[k] ?? 0;
      if ((sign > 0 && v > 0) || (sign < 0 && v < 0)) {
        const mag = Math.abs(v);
        const fs = mag === 1 ? '' : ` style="font-size:${Math.round(upm * mag)}px"`;
        s += `<i class="${name}-n"${fs}>${font.neuronChar(k)}</i>`;
      }
    }
    return s;
  };

  let html;
  if (!heads) {
    const allGlyphs = Array.from({ length: K }, (_, k) => `<i class="${name}-n">${font.neuronChar(k)}</i>`).join('');
    html = `<div class="${name}"><div class="${name}-wrap"><div class="${name}-row">${allGlyphs}</div><div class="${name}-cq"><b></b></div></div></div>`;
  } else {
    html = `<div class="${name}">`
      + heads.map((h, idx) =>
        `<div class="${name}-head" data-head="${idx}">`
        + `<div class="${name}-wrap ${name}-pos"><div class="${name}-row">${rowFor(h, 1)}</div><div class="${name}-cq"><b class="${name}-p"></b></div></div>`
        + `<div class="${name}-wrap ${name}-neg"><div class="${name}-row">${rowFor(h, -1)}</div><div class="${name}-cq"><b class="${name}-m"></b></div></div>`
        + `</div>`,
      ).join('')
      + '</div>';
  }

  return {
    name,
    family: fontFamily,
    font,
    css: [font.fontFaceCss, ...propRules, ...rules].join('\n'),
    html,
    evaluate: (xs) => evalGposReluMlp({ weights: font.weights, biases: font.biases, heads, domains: doms, axisMax }, xs),
  };
}

export function buildHvarMatMulFont({
  family = 'HvarMatMul',
  weights,
  biases = null,
  baseAdvance = 8192,
  axisMin = -1000,
  axisMax = 1000,
  inputTags = null,
  baseCodepoint = 0x41,
  format = 'woff2',
  upm = 1000,
  compress = true,
}) {
  if (!Array.isArray(weights) || !weights.length || !Array.isArray(weights[0]) || !weights[0].length) {
    throw new RangeError('punchcut: buildHvarMatMulFont requires a non-empty 2D weights matrix [nOut][nIn]');
  }
  const nOut = weights.length;
  const nIn = weights[0].length;
  for (let j = 0; j < nOut; j++) {
    if (!Array.isArray(weights[j]) || weights[j].length !== nIn) {
      throw new RangeError(`punchcut: buildHvarMatMulFont weights[${j}] length (${weights[j]?.length}) must equal nIn (${nIn})`);
    }
  }
  if (biases != null && (!Array.isArray(biases) || biases.length !== nOut)) {
    throw new RangeError(`punchcut: buildHvarMatMulFont biases length (${biases?.length}) must match nOut (${nOut})`);
  }
  const tags = inputTags ?? Array.from({ length: nIn }, (_, i) => `X${String(i).padStart(3, '0')}`);
  if (tags.length !== nIn) {
    throw new RangeError(`punchcut: buildHvarMatMulFont inputTags length (${tags.length}) must match nIn (${nIn})`);
  }
  const qWeights = weights.map((row, j) => row.map((w, i) => {
    const r = Math.round(Number(w));
    if (r < -32767 || r > 32767) {
      throw new RangeError(`punchcut: buildHvarMatMulFont weight[${j}][${i}]=${r} exceeds signed int16 range [-32767, 32767]`);
    }
    return r;
  }));
  const qBiases = biases ? biases.map((b) => Math.round(Number(b ?? 0))) : Array(nOut).fill(0);
  const advances = [upm];
  for (let j = 0; j < nOut; j++) {
    const adv = Math.round(baseAdvance + qBiases[j]);
    if (adv < 0 || adv > 65535) {
      throw new RangeError(`punchcut: buildHvarMatMulFont advance[${j}]=${adv} out of uint16 range 0..65535`);
    }
    advances.push(adv);
  }

  const signed = axisMin < 0;
  const fvar = buildFvar(tags.map((tag) => ({ tag, min: axisMin, def: 0, max: axisMax })));
  const FULL = [-16384, 0, 16384];
  const POS = [0, 16384, 16384];
  const NEG = [-16384, -16384, 0];
  const regions = [];
  for (let i = 0; i < nIn; i++) {
    regions.push(Array.from({ length: nIn }, (_, a) => (a === i ? POS : FULL)));
    if (signed) regions.push(Array.from({ length: nIn }, (_, a) => (a === i ? NEG : FULL)));
  }
  const items = [
    Array(regions.length).fill(0),
    ...qWeights.map((row) => (signed ? row.flatMap((w) => [w, -w]) : row.slice())),
  ];
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(nIn, regions, items)]);
  const segments = [[baseCodepoint, baseCodepoint + nOut - 1, (1 - baseCodepoint) & 0xffff]];
  const tables = buildBaseTables({
    family,
    advances,
    segments,
    upm,
    variable: true,
    axisNames: tags,
    extra: { fvar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  const evaluate = (x) => {
    const u = Array.from({ length: nIn }, (_, i) => {
      const raw = (x[i] ?? 0) / axisMax;
      const cl = Math.max(signed ? -1 : 0, Math.min(1, raw));
      return Math.round(cl * 16384) / 16384;
    });
    const y = qWeights.map((row, j) => Math.round(qBiases[j] + row.reduce((acc, w, i) => acc + w * u[i], 0)));
    return { y, sum: y.reduce((a, b) => a + b, 0) };
  };

  return {
    family,
    format,
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    totalBytes: bytes.length,
    sfntBytes: sfnt.length,
    woff2Bytes: woff2.length,
    nIn,
    nOut,
    baseAdvance,
    upm,
    axisMin,
    axisMax,
    axisTags: tags,
    baseCodepoint,
    outputChar: (j) => String.fromCodePoint(baseCodepoint + j),
    eval: evaluate,
    valid: val.valid,
    errors: val.errors,
  };
}

export function evalHvarAvar2Mlp(x, {
  w1,
  b1 = null,
  w2,
  b2 = null,
  scaleIn = 1000,
  scaleHid = 512,
  hiddenClamp = 1,
  quantize = true,
}) {
  if (!Array.isArray(w1) || !w1.length || !Array.isArray(w1[0]) || !w1[0].length) {
    throw new RangeError('punchcut: evalHvarAvar2Mlp requires non-empty 2D w1[nHid][nIn]');
  }
  const nHid = w1.length;
  const nIn = w1[0].length;
  const w2Rows = Array.isArray(w2[0]) ? w2 : [w2];
  const qF2 = (v) => (quantize ? Math.max(-32768, Math.min(32767, Math.round(v * 16384))) / 16384 : v);
  const u = Array.from({ length: nIn }, (_, i) => {
    const cl = Math.max(-1, Math.min(1, (x[i] ?? 0) / scaleIn));
    return quantize ? Math.round(cl * 16384) / 16384 : cl;
  });
  const hidden = Array.from({ length: nHid }, (_, j) => {
    let z = b1 ? qF2((b1[j] ?? 0) / hiddenClamp) : 0;
    const row = w1[j];
    for (let i = 0; i < nIn; i++) z += qF2((row[i] ?? 0) / hiddenClamp) * u[i];
    const clamped = Math.max(-1, Math.min(1, z));
    return Math.max(0, clamped);
  });
  const relu = hidden.map((v) => Math.round(scaleHid * v));
  const logits = w2Rows.map((row, m) => {
    let acc = b2 ? Math.round(b2[m] ?? 0) : 0;
    for (let j = 0; j < nHid; j++) acc += Math.round((row[j] ?? 0) * hiddenClamp) * hidden[j];
    return Math.round(acc);
  });
  return {
    hidden,
    relu,
    logits,
    logitSum: logits.reduce((a, b) => a + b, 0),
  };
}

export function buildHvarAvar2MlpFont({
  family = 'HvarAvar2Mlp',
  w1,
  b1 = null,
  w2,
  b2 = null,
  hiddenClamp = 1,
  baseAdvance = 8192,
  hiddenBaseAdvance = 128,
  hiddenScale = 512,
  emitHiddenGlyphs = true,
  axisMin = -1000,
  axisMax = 1000,
  inputTags = null,
  baseCodepoint = 0x41,
  format = 'woff2',
  upm = 1000,
  compress = true,
}) {
  if (!Array.isArray(w1) || !w1.length || !Array.isArray(w1[0]) || !w1[0].length) {
    throw new RangeError('punchcut: buildHvarAvar2MlpFont requires non-empty 2D w1[nHid][nIn]');
  }
  if (!Array.isArray(w2) || !w2.length) {
    throw new RangeError('punchcut: buildHvarAvar2MlpFont requires non-empty w2 ([nOut][nHid] or [nHid])');
  }
  if (!(hiddenClamp > 0)) {
    throw new RangeError(`punchcut: buildHvarAvar2MlpFont hiddenClamp must be > 0 (got ${hiddenClamp})`);
  }
  const nHid = w1.length;
  const nIn = w1[0].length;
  for (let j = 0; j < nHid; j++) {
    if (!Array.isArray(w1[j]) || w1[j].length !== nIn) {
      throw new RangeError(`punchcut: buildHvarAvar2MlpFont w1[${j}] length (${w1[j]?.length}) must equal nIn (${nIn})`);
    }
  }
  const w2Rows = Array.isArray(w2[0]) ? w2 : [w2];
  const nOut = w2Rows.length;
  for (let m = 0; m < nOut; m++) {
    if (!Array.isArray(w2Rows[m]) || w2Rows[m].length !== nHid) {
      throw new RangeError(`punchcut: buildHvarAvar2MlpFont w2[${m}] length (${w2Rows[m]?.length}) must equal nHid (${nHid})`);
    }
  }
  if (b1 != null && (!Array.isArray(b1) || b1.length !== nHid)) {
    throw new RangeError(`punchcut: buildHvarAvar2MlpFont b1 length (${b1?.length}) must equal nHid (${nHid})`);
  }
  if (b2 != null && (!Array.isArray(b2) || b2.length !== nOut)) {
    throw new RangeError(`punchcut: buildHvarAvar2MlpFont b2 length (${b2?.length}) must equal nOut (${nOut})`);
  }

  const inTags = inputTags ?? Array.from({ length: nIn }, (_, i) => `X${String(i).padStart(3, '0')}`);
  if (inTags.length !== nIn) {
    throw new RangeError(`punchcut: buildHvarAvar2MlpFont inputTags length (${inTags.length}) must equal nIn (${nIn})`);
  }
  const hidTags = Array.from({ length: nHid }, (_, j) => `H${String(j).padStart(3, '0')}`);
  const hasBias = Array.isArray(b1) && b1.some((v) => v !== 0);
  const signed = axisMin < 0;
  const nSrc = nIn + (hasBias ? 1 : 0);
  const totalAxes = nSrc + nHid;
  const allTags = [...inTags, ...(hasBias ? ['B000'] : []), ...hidTags];

  const fvar = buildFvar([
    ...inTags.map((tag) => ({ tag, min: axisMin, def: 0, max: axisMax })),
    ...(hasBias ? [{ tag: 'B000', min: 0, def: 0, max: axisMax }] : []),
    ...hidTags.map((tag) => ({ tag, min: -1000, def: 0, max: 1000 })),
  ]);

  const FULL = [-16384, 0, 16384];
  const POS = [0, 16384, 16384];
  const NEG = [-16384, -16384, 0];

  const avarRegions = [];
  for (let i = 0; i < nIn; i++) {
    avarRegions.push(Array.from({ length: totalAxes }, (_, a) => (a === i ? POS : FULL)));
    if (signed) avarRegions.push(Array.from({ length: totalAxes }, (_, a) => (a === i ? NEG : FULL)));
  }
  if (hasBias) {
    avarRegions.push(Array.from({ length: totalAxes }, (_, a) => (a === nIn ? POS : FULL)));
  }
  const toF2 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 16384)));
  const avarItems = [
    ...Array.from({ length: nSrc }, () => Array(avarRegions.length).fill(0)),
    ...w1.map((row, j) => [
      ...(signed
        ? row.flatMap((w) => [toF2(w / hiddenClamp), toF2(-w / hiddenClamp)])
        : row.map((w) => toF2(w / hiddenClamp))),
      ...(hasBias ? [toF2((b1[j] ?? 0) / hiddenClamp)] : []),
    ]),
  ];
  const avar = buildAvar2(totalAxes, buildIvs(totalAxes, avarRegions, avarItems));

  const hvarRegions = Array.from({ length: nHid }, (_, j) =>
    Array.from({ length: totalAxes }, (_, a) => (a === nSrc + j ? POS : FULL)),
  );
  const qW2 = w2Rows.map((row, m) => row.map((w, j) => {
    const r = Math.round(Number(w) * hiddenClamp);
    if (r < -32768 || r > 32767) {
      throw new RangeError(`punchcut: buildHvarAvar2MlpFont w2[${m}][${j}]*hiddenClamp=${r} exceeds int16`);
    }
    return r;
  }));
  const qB2 = b2 ? b2.map((v) => Math.round(Number(v ?? 0))) : Array(nOut).fill(0);
  const qScaleH = Math.round(hiddenScale);

  const hvarItems = [
    Array(nHid).fill(0), // GID 0 (.notdef)
    ...(emitHiddenGlyphs
      ? Array.from({ length: nHid }, (_, j) => Array.from({ length: nHid }, (__, k) => (k === j ? qScaleH : 0)))
      : []),
    ...qW2,
  ];
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(totalAxes, hvarRegions, hvarItems)]);

  const advances = [
    upm,
    ...(emitHiddenGlyphs ? Array(nHid).fill(Math.round(hiddenBaseAdvance)) : []),
    ...qB2.map((b, m) => {
      const adv = Math.round(baseAdvance + b);
      if (adv < 0 || adv > 65535) {
        throw new RangeError(`punchcut: buildHvarAvar2MlpFont output advance[${m}]=${adv} out of uint16 range 0..65535`);
      }
      return adv;
    }),
  ];
  const nActiveGlyphs = (emitHiddenGlyphs ? nHid : 0) + nOut;
  const segments = [[baseCodepoint, baseCodepoint + nActiveGlyphs - 1, (1 - baseCodepoint) & 0xffff]];

  const tables = buildBaseTables({
    family,
    advances,
    segments,
    upm,
    variable: true,
    axisNames: allTags,
    extra: { fvar, avar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  const outOffset = emitHiddenGlyphs ? nHid : 0;
  return {
    family,
    format,
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    totalBytes: bytes.length,
    sfntBytes: sfnt.length,
    woff2Bytes: woff2.length,
    nIn,
    nHid,
    nOut,
    hasBias,
    hiddenClamp,
    baseAdvance,
    hiddenBaseAdvance,
    hiddenScale: qScaleH,
    emitHiddenGlyphs,
    upm,
    axisMin,
    axisMax,
    inputTags: inTags,
    hiddenTags: hidTags,
    axisTags: allTags,
    baseCodepoint,
    hiddenChar: (j) => (emitHiddenGlyphs ? String.fromCodePoint(baseCodepoint + j) : null),
    outputChar: (m) => String.fromCodePoint(baseCodepoint + outOffset + m),
    eval: (x) => evalHvarAvar2Mlp(x, { w1, b1, w2: w2Rows, b2: qB2, scaleIn: axisMax, scaleHid: qScaleH, hiddenClamp }),
    valid: val.valid,
    errors: val.errors,
  };
}

export function evalPairPos2TensorJs(seq, {
  tensor,
  xVec,
  baseAdvance = 200,
  axisMax = 1000,
  baseCodepoint = 0x41,
  pairBiases = null,
}) {
  let tot = seq.length * baseAdvance;
  const A = xVec.length;
  for (let i = 0; i < seq.length - 1; i++) {
    const c1 = seq.codePointAt(i) - baseCodepoint;
    const c2 = seq.codePointAt(i + 1) - baseCodepoint;
    if (c1 < 0 || c1 >= tensor.length || c2 < 0 || c2 >= tensor[0].length) continue;
    let d = pairBiases ? (pairBiases[c1]?.[c2] ?? 0) : 0;
    for (let a = 0; a < A; a++) d += tensor[c1][c2][a] * (xVec[a] / axisMax);
    tot += d;
  }
  return Math.max(0, Math.round(tot));
}

export function buildPairPos2TensorFont({
  family = 'PairPos2Tensor',
  tensor,
  pairBiases = null,
  baseAdvance = 200,
  axisMin = -1000,
  axisMax = 1000,
  inputTags = null,
  baseCodepoint = 0x41,
  featureTag = 'calt',
  upm = 1000,
  format = 'woff2',
  compress = true,
}) {
  if (!Array.isArray(tensor) || !tensor.length || !Array.isArray(tensor[0]) || !tensor[0].length || !Array.isArray(tensor[0][0]) || !tensor[0][0].length) {
    throw new RangeError('punchcut: buildPairPos2TensorFont requires a non-empty 3D tensor [C1][C2][A]');
  }
  const C1 = tensor.length;
  const C2 = tensor[0].length;
  const A = tensor[0][0].length;
  const C = Math.max(C1, C2);
  if (A > 256) throw new RangeError(`punchcut: buildPairPos2TensorFont A (${A}) exceeds 256-axis ceiling`);
  const tags = inputTags ?? Array.from({ length: A }, (_, i) => `t${String(i).padStart(3, '0')}`);
  const axes = tags.map((tag) => ({ tag, min: axisMin, def: 0, max: axisMax }));

  const regions = [];
  for (let a = 0; a < A; a++) {
    regions.push(
      Array.from({ length: A }, (_, j) => (j === a ? [0, 16384, 16384] : [0, 0, 0])),
      Array.from({ length: A }, (_, j) => (j === a ? [-16384, -16384, 0] : [0, 0, 0])),
    );
  }
  const items = [];
  for (let c1 = 0; c1 < C1; c1++) {
    for (let c2 = 0; c2 < C2; c2++) {
      const row = [];
      for (let a = 0; a < A; a++) {
        const w = Math.round(tensor[c1][c2][a]);
        row.push(w, -w);
      }
      items.push(row);
    }
  }
  const ivs = buildIvs(A, regions, items);
  const gdef = buildGdef13(1, Array(C).fill(1), ivs);
  const pp2Sub = buildGposPairPos2VarSub({
    startGid: 1,
    nGlyphs: C,
    class1Count: C1 + 1,
    class2Count: C2 + 1,
    getCell: (c1, c2) => {
      if (c1 === 0 || c2 === 0 || c1 > C1 || c2 > C2) return null;
      return {
        xAdv: pairBiases ? Math.round(pairBiases[c1 - 1]?.[c2 - 1] ?? 0) : 0,
        outer: 0,
        inner: (c1 - 1) * C2 + (c2 - 1),
      };
    },
  });
  const gpos = buildGpos({ bodies: [wrapLookup(2, [pp2Sub])], featIdx: [0], tag: featureTag });

  const glyphs = [glyphRect(0, 0, 0, 0), ...Array.from({ length: C }, () => glyphRect(0, 0, 100, 100))];
  const advances = [upm, ...Array(C).fill(baseAdvance)];
  const tables = buildBaseTables({
    family,
    upm,
    glyphs,
    advances,
    segments: [[baseCodepoint, baseCodepoint + C - 1, (1 - baseCodepoint) & 0xffff]],
    variable: true,
    axisNames: tags,
    extra: { fvar: buildFvar(axes), GDEF: gdef, GPOS: gpos },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  return {
    family,
    format,
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    totalBytes: bytes.length,
    C1,
    C2,
    A,
    axisTags: tags,
    baseAdvance,
    baseCodepoint,
    featureTag,
    eval: (seq, xVec) => evalPairPos2TensorJs(seq, { tensor, xVec, baseAdvance, axisMax, baseCodepoint, pairBiases }),
    valid: val.valid,
    errors: val.errors,
  };
}

export function evalAvar1HadamardJs(u, v, {
  scale = 1000,
  dotScale = 200,
  baseLane = 2000,
  baseDot = 8000,
  knots = 33,
} = {}) {
  const half = (knots - 1) / 2;
  const sqPwl = (x) => {
    const ax = Math.min(1, Math.abs(x));
    const s = ax * half;
    const k0 = Math.min(half - 1, Math.floor(s));
    const f = s - k0;
    return ((k0 / half) ** 2) * (1 - f) + (((k0 + 1) / half) ** 2) * f;
  };
  const lanes = u.map((ui, i) => Math.round(baseLane + scale * (sqPwl((ui + v[i]) / 2) - sqPwl((ui - v[i]) / 2))));
  const dot = Math.round(baseDot + u.reduce((s, ui, i) => s + dotScale * (sqPwl((ui + v[i]) / 2) - sqPwl((ui - v[i]) / 2)), 0));
  return { lanes, dot };
}

export function buildAvar1HadamardFont({
  family = 'Avar1Hadamard',
  nLanes = 32,
  scale = 1000,
  dotScale = 200,
  baseLane = 2000,
  baseDot = 8000,
  knots = 33,
  axisMin = -1000,
  axisMax = 1000,
  axisPrefix = 'q',
  baseCodepoint = 0x41,
  upm = 1000,
  format = 'woff2',
  compress = true,
} = {}) {
  if (!Number.isInteger(nLanes) || nLanes < 1 || nLanes > 128) {
    throw new RangeError(`punchcut: buildAvar1HadamardFont nLanes (${nLanes}) must be in [1, 128]`);
  }
  if (!Number.isInteger(knots) || knots < 5 || knots % 2 !== 1) {
    throw new RangeError(`punchcut: buildAvar1HadamardFont knots (${knots}) must be an odd integer >= 5`);
  }
  const A = nLanes * 2;
  const tags = Array.from({ length: A }, (_, i) => `${axisPrefix}${String(i).padStart(3, '0')}`);
  const axes = tags.map((tag) => ({ tag, min: axisMin, def: 0, max: axisMax }));
  const half = (knots - 1) / 2;
  const sqMap = [];
  for (let k = -half; k <= half; k++) {
    const t = k / half;
    sqMap.push([t, Math.sign(t) * t * t]);
  }
  const avar = buildAvar1(Array.from({ length: A }, () => sqMap));
  const regions = [];
  for (let a = 0; a < A; a++) {
    regions.push(
      Array.from({ length: A }, (_, j) => (j === a ? [0, 16384, 16384] : [0, 0, 0])),
      Array.from({ length: A }, (_, j) => (j === a ? [-16384, -16384, 0] : [0, 0, 0])),
    );
  }
  const z = () => Array(A * 2).fill(0);
  const items = [z()];
  for (let i = 0; i < nLanes; i++) {
    const r = z();
    r[2 * i] = scale;
    r[2 * i + 1] = scale;
    r[2 * (nLanes + i)] = -scale;
    r[2 * (nLanes + i) + 1] = -scale;
    items.push(r);
  }
  const dotRow = z();
  for (let i = 0; i < nLanes; i++) {
    dotRow[2 * i] = dotScale;
    dotRow[2 * i + 1] = dotScale;
    dotRow[2 * (nLanes + i)] = -dotScale;
    dotRow[2 * (nLanes + i) + 1] = -dotScale;
  }
  items.push(dotRow);

  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(A, regions, items)]);
  const glyphs = Array.from({ length: nLanes + 2 }, (_, i) => (i === 0 ? glyphRect(0, 0, 0, 0) : glyphRect(0, 0, 50, 50)));
  const advances = [upm, ...Array(nLanes).fill(baseLane), baseDot];
  const tables = buildBaseTables({
    family,
    upm,
    glyphs,
    advances,
    segments: [[baseCodepoint, baseCodepoint + nLanes, (1 - baseCodepoint) & 0xffff]],
    variable: true,
    axisNames: tags,
    extra: { fvar: buildFvar(axes), avar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  return {
    family,
    format,
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    totalBytes: bytes.length,
    nLanes,
    axisCount: A,
    axisTags: tags,
    scale,
    dotScale,
    baseLane,
    baseDot,
    baseCodepoint,
    laneChar: (i) => String.fromCodePoint(baseCodepoint + i),
    dotChar: () => String.fromCodePoint(baseCodepoint + nLanes),
    eval: (u, v) => evalAvar1HadamardJs(u, v, { scale, dotScale, baseLane, baseDot, knots }),
    valid: val.valid,
    errors: val.errors,
  };
}

export function buildAvar1CompareFont({
  family = 'Avar1Compare',
  nAxes = 256,
  stepPerLane = 10,
  ramp = 0.0005,
  baseAdvance = 1000,
  axisMin = -1000,
  axisMax = 1000,
  axisPrefix = 'c',
  codepoint = 0x50,
  upm = 1000,
  format = 'woff2',
  compress = true,
} = {}) {
  if (!Number.isInteger(nAxes) || nAxes < 1 || nAxes > 256) {
    throw new RangeError(`punchcut: buildAvar1CompareFont nAxes (${nAxes}) must be in [1, 256]`);
  }
  const tags = Array.from({ length: nAxes }, (_, i) => `${axisPrefix}${String(i).padStart(3, '0')}`);
  const axes = tags.map((tag) => ({ tag, min: axisMin, def: 0, max: axisMax }));
  const stepMap = [[-1, -1], [-ramp, -1], [0, 0], [ramp, 1], [1, 1]];
  const avar = buildAvar1(Array.from({ length: nAxes }, () => stepMap));
  const regions = Array.from({ length: nAxes }, (_, a) =>
    Array.from({ length: nAxes }, (_, j) => (j === a ? [0, 16384, 16384] : [0, 0, 0]))
  );
  const items = [Array(nAxes).fill(0), Array(nAxes).fill(stepPerLane)];
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(nAxes, regions, items)]);
  const tables = buildBaseTables({
    family,
    upm,
    glyphs: [glyphRect(0, 0, 0, 0), glyphRect(0, 0, 50, 50)],
    advances: [upm, baseAdvance],
    segments: [[codepoint, codepoint, (1 - codepoint) & 0xffff]],
    variable: true,
    axisNames: tags,
    extra: { fvar: buildFvar(axes), avar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  return {
    family,
    format,
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    totalBytes: bytes.length,
    nAxes,
    axisTags: tags,
    stepPerLane,
    baseAdvance,
    char: String.fromCodePoint(codepoint),
    eval: (diffs) => baseAdvance + diffs.filter((v) => v > 0).length * stepPerLane,
    valid: val.valid,
    errors: val.errors,
  };
}

const AVAR1_PRESETS = {
  relu: (t) => Math.max(0, t),
  sigmoid: (t) => 2 * (1 / (1 + Math.exp(-4 * t)) - 0.5),
  tanh: (t) => Math.tanh(2 * t),
  exp: (t) => (Math.exp(2 * t) - 1) / (Math.exp(2) - 1),
  identity: (t) => t,
};

function makeOtsAnchoredAvar1Map(fnOrName, knots = 33) {
  const fn = typeof fnOrName === 'string' ? AVAR1_PRESETS[fnOrName] : fnOrName;
  if (typeof fn !== 'function') {
    throw new TypeError(`punchcut: unknown avar1 activation "${fnOrName}"`);
  }
  const pairs = [];
  for (let i = 0; i < knots; i++) {
    const x = -1 + (2 * i) / (knots - 1);
    let y;
    if (i === 0) y = -1;
    else if (i === knots - 1) y = 1;
    else if (Math.abs(x) < 1e-12) y = 0;
    else y = Math.max(-1, Math.min(1, fn(x)));
    if (pairs.length > 0 && y < pairs[pairs.length - 1][1]) y = pairs[pairs.length - 1][1];
    pairs.push([x, y]);
  }
  return pairs;
}

function evalSegMap(pairs, x) {
  const xc = Math.max(-1, Math.min(1, x));
  for (let i = 0; i < pairs.length - 1; i++) {
    const [x0, y0] = pairs[i];
    const [x1, y1] = pairs[i + 1];
    if (xc >= x0 && xc <= x1) {
      return x1 === x0 ? y0 : y0 + ((xc - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  return xc < 0 ? pairs[0][1] : pairs[pairs.length - 1][1];
}

export function evalAvar1NonlinearBankJs({ segMaps, weights, x, baseAdvance = 3000, axisMax = 1000 }) {
  return weights.map((row) => {
    let sum = baseAdvance;
    for (let a = 0; a < segMaps.length; a++) {
      sum += row[a] * evalSegMap(segMaps[a], x[a] / axisMax);
    }
    return Math.round(sum);
  });
}

/**
 * Build an OTS-compliant (mandatory (-1,-1), (0,0), (+1,+1) anchors so Firefox OTS accepts it
 * at 0 error) multi-axis `avar` v1 monotonic nonlinear activation bank + `HVAR` linear projection
 * font (zero `avar2` required; works identically across Chrome 158, WebKit 26.4, and Firefox 161).
 */
export function buildAvar1NonlinearBankFont({
  family = 'PunchcutAvar1Bank',
  activations,
  weights,
  baseAdvance = 3000,
  axisMin = -1000,
  axisMax = 1000,
  axisPrefix = 'n',
  knots = 33,
  firstCodepoint = 0x41,
  upm = 1000,
  format = 'woff2',
  compress = true,
}) {
  if (!Array.isArray(activations) || activations.length < 1 || activations.length > 256) {
    throw new RangeError(`punchcut: buildAvar1NonlinearBankFont activations length (${activations?.length}) must be in [1, 256]`);
  }
  const nAxes = activations.length;
  const nOut = weights.length;
  const tags = Array.from({ length: nAxes }, (_, i) => `${axisPrefix}${String(i).padStart(3, '0')}`);
  const axes = tags.map((tag) => ({ tag, min: axisMin, def: 0, max: axisMax }));
  const segMaps = activations.map((act) => makeOtsAnchoredAvar1Map(act, knots));
  const avar = buildAvar1(segMaps);

  const regions = [];
  for (let a = 0; a < nAxes; a++) {
    regions.push(
      Array.from({ length: nAxes }, (_, j) => (j === a ? [0, 16384, 16384] : [0, 0, 0])),
      Array.from({ length: nAxes }, (_, j) => (j === a ? [-16384, -16384, 0] : [0, 0, 0])),
    );
  }
  const items = [Array(regions.length).fill(0)];
  for (let o = 0; o < nOut; o++) {
    const row = [];
    for (let a = 0; a < nAxes; a++) {
      const w = Math.round(weights[o][a]);
      row.push(w, -w);
    }
    items.push(row);
  }
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(nAxes, regions, items)]);
  const glyphs = [glyphRect(0, 0, 0, 0), ...Array.from({ length: nOut }, () => glyphRect(0, 0, 50, 50))];
  const advances = [upm, ...Array(nOut).fill(baseAdvance)];
  const segments = [[firstCodepoint, firstCodepoint + nOut - 1, (1 - firstCodepoint) & 0xffff]];
  const tables = buildBaseTables({
    family,
    upm,
    glyphs,
    advances,
    segments,
    variable: true,
    axisNames: tags,
    extra: { fvar: buildFvar(axes), avar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  return {
    family,
    format,
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    totalBytes: bytes.length,
    nAxes,
    nOut,
    axisTags: tags,
    baseAdvance,
    outputChar: (j) => String.fromCodePoint(firstCodepoint + j),
    eval: (x) => evalAvar1NonlinearBankJs({ segMaps, weights, x, baseAdvance, axisMax }),
    valid: val.valid,
    errors: val.errors,
  };
}

/**
 * Build an OTS-anchored `sign(u)*u^2` `avar` v1 + same-sign positive/negative `HVAR` font
 * that evaluates `baseAdvance + scalePerAxis * sum((x_i / axisMax)^2)` across up to 256 signed
 * axes in 1 glyph (0 `avar2`, 100% OTS-compliant across Chrome, WebKit, and Firefox).
 */
export function buildAvar1SumSqFont({
  family = 'PunchcutAvar1SumSq',
  nAxes = 16,
  scalePerAxis = 120,
  baseAdvance = 100,
  axisMin = -1000,
  axisMax = 1000,
  axisPrefix = 'q',
  knots = 33,
  codepoint = 0x41,
  upm = 1000,
  format = 'woff2',
  compress = true,
}) {
  if (!Number.isInteger(nAxes) || nAxes < 1 || nAxes > 256) {
    throw new RangeError(`punchcut: buildAvar1SumSqFont nAxes (${nAxes}) must be in [1, 256]`);
  }
  const tags = Array.from({ length: nAxes }, (_, i) => `${axisPrefix}${String(i).padStart(3, '0')}`);
  const axes = tags.map((tag) => ({ tag, min: axisMin, def: 0, max: axisMax }));
  const pairs = [];
  for (let i = 0; i < knots; i++) {
    const x = -1 + (2 * i) / (knots - 1);
    const y = i === 0 ? -1 : i === knots - 1 ? 1 : Math.sign(x) * x * x;
    pairs.push([x, y]);
  }
  const avar = buildAvar1(Array.from({ length: nAxes }, () => pairs));
  const regions = [];
  const deltas = [];
  for (let a = 0; a < nAxes; a++) {
    regions.push(
      Array.from({ length: nAxes }, (_, j) => (j === a ? [0, 16384, 16384] : [0, 0, 0])),
      Array.from({ length: nAxes }, (_, j) => (j === a ? [-16384, -16384, 0] : [0, 0, 0])),
    );
    deltas.push(Math.round(scalePerAxis), Math.round(scalePerAxis));
  }
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(nAxes, regions, [Array(regions.length).fill(0), deltas])]);
  const tables = buildBaseTables({
    family,
    upm,
    glyphs: [glyphRect(0, 0, 0, 0), glyphRect(0, 0, 50, 50)],
    advances: [upm, baseAdvance],
    segments: [[codepoint, codepoint, (1 - codepoint) & 0xffff]],
    variable: true,
    axisNames: tags,
    extra: { fvar: buildFvar(axes), avar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  return {
    family,
    format,
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    totalBytes: bytes.length,
    nAxes,
    axisTags: tags,
    scalePerAxis,
    baseAdvance,
    char: String.fromCodePoint(codepoint),
    eval: (xs) => Math.round(baseAdvance + xs.reduce((s, x) => s + scalePerAxis * (x / axisMax) ** 2, 0)),
    valid: val.valid,
    errors: val.errors,
  };
}

export function sampleAvarOddMap(fn, { halfSteps = 12 } = {}) {
  if (typeof fn !== 'function') throw new TypeError('punchcut: sampleAvarOddMap requires a function');
  if (!Number.isInteger(halfSteps) || halfSteps < 1 || halfSteps > 8192) {
    throw new RangeError(`punchcut: sampleAvarOddMap halfSteps (${halfSteps}) must be an integer in [1, 8192]`);
  }
  const pairs = [];
  for (let i = -halfSteps; i <= halfSteps; i++) {
    const t = i / halfSteps;
    const y = i === -halfSteps ? -1 : i === 0 ? 0 : i === halfSteps ? 1 : fn(t);
    if (!Number.isFinite(y) || y < -1 || y > 1) {
      throw new RangeError(`punchcut: sampleAvarOddMap fn(${t}) returned ${y} outside [-1, 1]`);
    }
    pairs.push([t, y]);
  }
  let hasNeg1 = false;
  let hasZero = false;
  let hasPos1 = false;
  let prevX = -Infinity;
  let prevY = -Infinity;
  for (const [x, y] of pairs) {
    const fx = f2dot14(x);
    const fy = f2dot14(y);
    if (fx <= prevX) throw new RangeError(`punchcut: sampleAvarOddMap fromCoord not strictly increasing (${prevX} -> ${fx})`);
    if (fy < prevY) throw new RangeError(`punchcut: sampleAvarOddMap toCoord decreases (${prevY} -> ${fy})`);
    if (fx === -16384 && fy === -16384) hasNeg1 = true;
    if (fx === 0 && fy === 0) hasZero = true;
    if (fx === 16384 && fy === 16384) hasPos1 = true;
    prevX = fx;
    prevY = fy;
  }
  if (!hasNeg1 || !hasZero || !hasPos1) {
    throw new RangeError('punchcut: sampleAvarOddMap missing required OTS anchors (-1,-1), (0,0), (+1,+1)');
  }
  return pairs;
}

export const GVAR_FLAGS = Object.freeze({
  SHARED_POINT_NUMBERS: 0x8000,
  EMBEDDED_PEAK_TUPLE: 0x8000,
  INTERMEDIATE_REGION: 0x4000,
  PRIVATE_POINT_NUMBERS: 0x2000,
  TUPLE_INDEX_MASK: 0x0fff,
  POINTS_ARE_WORDS: 0x80,
  DELTAS_ARE_ZERO: 0x80,
  DELTAS_ARE_WORDS: 0x40,
});

export function packGvarPointNumbers(points) {
  if (points === null) return fromBytes([0x00]);
  if (!Array.isArray(points) || !points.length) {
    throw new RangeError('punchcut: packGvarPointNumbers requires null or a non-empty strictly increasing point index array');
  }
  const count = points.length;
  if (count > 0x7fff) throw new RangeError(`punchcut: packGvarPointNumbers count (${count}) exceeds 32767`);
  const out = [count < 128 ? fromBytes([count]) : fromBytes([0x80 | (count >> 8), count & 0xff])];
  const deltas = [];
  let prev = 0;
  for (let i = 0; i < count; i++) {
    const p = points[i];
    if (!Number.isInteger(p) || p < 0 || p > 0xffff) throw new RangeError(`punchcut: invalid gvar point index ${p}`);
    if (i > 0 && p <= prev) throw new RangeError(`punchcut: gvar point indices must be strictly increasing (${prev} -> ${p})`);
    deltas.push(p - prev);
    prev = p;
  }
  let i = 0;
  while (i < deltas.length) {
    if (deltas[i] <= 255) {
      let run = 0;
      while (i + run < deltas.length && deltas[i + run] <= 255 && run < 128) run++;
      out.push(fromBytes([run - 1, ...deltas.slice(i, i + run)]));
      i += run;
    } else {
      let run = 0;
      while (i + run < deltas.length && deltas[i + run] > 255 && run < 128) run++;
      out.push(fromBytes([GVAR_FLAGS.POINTS_ARE_WORDS | (run - 1)]), ...deltas.slice(i, i + run).map((d) => pack('H', d)));
      i += run;
    }
  }
  return cat(out);
}

export function packGvarDeltas(vals) {
  if (!Array.isArray(vals)) throw new TypeError('punchcut: packGvarDeltas requires an array of integers');
  for (let k = 0; k < vals.length; k++) {
    const v = vals[k];
    if (!Number.isInteger(v) || v < -32768 || v > 32767) {
      throw new RangeError(`punchcut: packGvarDeltas value ${v} at index ${k} must be an int16`);
    }
  }
  const out = [];
  let i = 0;
  while (i < vals.length) {
    if (vals[i] === 0) {
      let run = 0;
      while (i + run < vals.length && vals[i + run] === 0 && run < 64) run++;
      out.push(fromBytes([GVAR_FLAGS.DELTAS_ARE_ZERO | (run - 1)]));
      i += run;
    } else if (vals[i] >= -128 && vals[i] <= 127) {
      let run = 0;
      while (i + run < vals.length && vals[i + run] !== 0 && vals[i + run] >= -128 && vals[i + run] <= 127 && run < 64) run++;
      out.push(fromBytes([run - 1]), ...vals.slice(i, i + run).map((v) => pack('b', v)));
      i += run;
    } else {
      let run = 0;
      while (i + run < vals.length && (vals[i + run] < -128 || vals[i + run] > 127) && run < 64) run++;
      out.push(fromBytes([GVAR_FLAGS.DELTAS_ARE_WORDS | (run - 1)]), ...vals.slice(i, i + run).map((v) => pack('h', v)));
      i += run;
    }
  }
  return cat(out);
}

export function decodeGvarPointNumbers(buf, offset = 0) {
  const b = fromBytes(buf);
  let at = offset;
  if (at >= b.length) throw new RangeError('punchcut: decodeGvarPointNumbers truncated buffer');
  const b0 = b[at++];
  if (b0 === 0) return { points: null, next: at };
  let count;
  if (b0 & 0x80) {
    if (at >= b.length) throw new RangeError('punchcut: decodeGvarPointNumbers truncated 2-byte count');
    count = ((b0 & 0x7f) << 8) | b[at++];
  } else {
    count = b0;
  }
  const pts = [];
  let acc = 0;
  while (pts.length < count) {
    if (at >= b.length) throw new RangeError('punchcut: decodeGvarPointNumbers truncated run header');
    const ctrl = b[at++];
    const isWords = (ctrl & 0x80) !== 0;
    const run = (ctrl & 0x7f) + 1;
    const need = run * (isWords ? 2 : 1);
    if (at + need > b.length) throw new RangeError('punchcut: decodeGvarPointNumbers truncated run payload');
    for (let k = 0; k < run; k++) {
      const d = isWords ? ((b[at++] << 8) | b[at++]) : b[at++];
      acc += d;
      pts.push(acc);
    }
  }
  return { points: pts, next: at };
}

export function decodeGvarDeltas(buf, count, offset = 0) {
  const b = fromBytes(buf);
  let at = offset;
  const out = [];
  while (out.length < count) {
    if (at >= b.length) throw new RangeError('punchcut: decodeGvarDeltas truncated run header');
    const ctrl = b[at++];
    const run = (ctrl & 0x3f) + 1;
    if (ctrl & 0x80) {
      for (let k = 0; k < run; k++) out.push(0);
    } else if (ctrl & 0x40) {
      if (at + run * 2 > b.length) throw new RangeError('punchcut: decodeGvarDeltas truncated int16 run');
      for (let k = 0; k < run; k++) {
        const u = (b[at++] << 8) | b[at++];
        out.push(u >= 0x8000 ? u - 0x10000 : u);
      }
    } else {
      if (at + run > b.length) throw new RangeError('punchcut: decodeGvarDeltas truncated int8 run');
      for (let k = 0; k < run; k++) {
        const u = b[at++];
        out.push(u >= 0x80 ? u - 0x100 : u);
      }
    }
  }
  return { vals: out, next: at };
}

export function buildSparseGvar({ axisCount, sharedTuples = [], glyphs, flags = null }) {
  if (!Number.isInteger(axisCount) || axisCount < 1 || axisCount > 0xffff) {
    throw new RangeError(`punchcut: buildSparseGvar requires axisCount >= 1 (got ${axisCount})`);
  }
  if (!Array.isArray(glyphs) || !glyphs.length) {
    throw new RangeError('punchcut: buildSparseGvar requires non-empty glyphs array');
  }
  if (!Array.isArray(sharedTuples)) {
    throw new TypeError('punchcut: buildSparseGvar sharedTuples must be an array');
  }
  const encodeCoordVec = (vec, label) => {
    if (!Array.isArray(vec) || vec.length !== axisCount) {
      throw new RangeError(`punchcut: buildSparseGvar ${label} length must equal axisCount (${axisCount})`);
    }
    return cat(vec.map((c) => {
      if (!Number.isFinite(c) || c < -1 || c > 1) {
        throw new RangeError(`punchcut: buildSparseGvar ${label} coord ${c} must be in [-1, 1]`);
      }
      return pack('h', f2dot14(c));
    }));
  };
  const sharedBuf = sharedTuples.length
    ? cat(sharedTuples.map((vec, i) => encodeCoordVec(vec, `sharedTuples[${i}]`)))
    : alloc(0);

  const numGlyphs = glyphs.length;
  const blocks = [];
  const offs = [];
  let pos = 0;

  for (let gid = 0; gid < numGlyphs; gid++) {
    offs.push(pos);
    const g = glyphs[gid];
    if (!g || (!Array.isArray(g.tuples) && g.dx === undefined && g.dy === undefined)) {
      blocks.push(alloc(0));
      continue;
    }

    let hasSharedPts;
    let sharedPoints;
    let tuples;
    if (Array.isArray(g.tuples)) {
      if (!g.tuples.length) {
        blocks.push(alloc(0));
        continue;
      }
      hasSharedPts = g.mode === 'shared' || g.sharedPoints !== undefined;
      sharedPoints = g.sharedPoints !== undefined ? g.sharedPoints : (g.points !== undefined ? g.points : null);
      tuples = g.tuples;
    } else {
      const mode = g.mode ?? 'private';
      if (mode !== 'private' && mode !== 'shared') {
        throw new RangeError(`punchcut: buildSparseGvar gid ${gid} unknown mode "${mode}"`);
      }
      hasSharedPts = mode === 'shared';
      sharedPoints = g.points !== undefined ? g.points : null;
      tuples = [{
        tupleIndex: g.tupleIndex ?? 0,
        peak: g.peak,
        start: g.start,
        end: g.end,
        points: hasSharedPts ? undefined : sharedPoints,
        dx: g.dx,
        dy: g.dy,
      }];
    }

    if (tuples.length > 0x0fff) {
      throw new RangeError(`punchcut: buildSparseGvar gid ${gid} tuple count (${tuples.length}) exceeds 4095`);
    }

    const sharedPtsBuf = hasSharedPts ? packGvarPointNumbers(sharedPoints) : null;
    const headers = [];
    const payloads = [];

    for (let ti = 0; ti < tuples.length; ti++) {
      const t = tuples[ti];
      const usePrivPts = !hasSharedPts || t.points !== undefined;
      const effPts = usePrivPts ? (t.points !== undefined ? t.points : null) : sharedPoints;
      if (!Array.isArray(t.dx) || !Array.isArray(t.dy) || t.dx.length !== t.dy.length) {
        throw new RangeError(`punchcut: buildSparseGvar gid ${gid} tuple ${ti} dx/dy length mismatch`);
      }
      if (effPts !== null && effPts.length !== t.dx.length) {
        throw new RangeError(`punchcut: buildSparseGvar gid ${gid} tuple ${ti} points (${effPts.length}) vs dx (${t.dx.length}) length mismatch`);
      }

      const deltasBuf = cat([packGvarDeltas(t.dx), packGvarDeltas(t.dy)]);
      const payload = usePrivPts ? cat([packGvarPointNumbers(effPts), deltasBuf]) : deltasBuf;
      if (payload.length > 65535) {
        throw new RangeError(`punchcut: buildSparseGvar gid ${gid} tuple ${ti} data size (${payload.length}) exceeds 65535`);
      }

      let idxField = usePrivPts ? GVAR_FLAGS.PRIVATE_POINT_NUMBERS : 0;
      const hdrParts = [];
      if (t.peak) {
        idxField |= GVAR_FLAGS.EMBEDDED_PEAK_TUPLE;
        hdrParts.push(encodeCoordVec(t.peak, `gid ${gid} tuple ${ti} peak`));
      } else {
        const sIdx = t.tupleIndex ?? 0;
        if (!Number.isInteger(sIdx) || sIdx < 0 || sIdx >= sharedTuples.length || sIdx > GVAR_FLAGS.TUPLE_INDEX_MASK) {
          throw new RangeError(`punchcut: buildSparseGvar gid ${gid} tuple ${ti} shared tupleIndex ${sIdx} out of bounds (0..${sharedTuples.length - 1})`);
        }
        idxField |= sIdx;
      }
      if (t.start || t.end) {
        if (!t.start || !t.end) {
          throw new RangeError(`punchcut: buildSparseGvar gid ${gid} tuple ${ti} intermediate region requires both start and end`);
        }
        idxField |= GVAR_FLAGS.INTERMEDIATE_REGION;
        hdrParts.push(
          encodeCoordVec(t.start, `gid ${gid} tuple ${ti} start`),
          encodeCoordVec(t.end, `gid ${gid} tuple ${ti} end`),
        );
      }
      headers.push(cat([pack('HH', payload.length, idxField), ...hdrParts]));
      payloads.push(payload);
    }

    const tvCount = (hasSharedPts ? GVAR_FLAGS.SHARED_POINT_NUMBERS : 0) | tuples.length;
    const dataOffset = 4 + headers.reduce((s, h) => s + h.length, 0);
    if (dataOffset > 65535) {
      throw new RangeError(`punchcut: buildSparseGvar gid ${gid} dataOffset (${dataOffset}) exceeds 65535`);
    }
    let blk = cat([
      pack('HH', tvCount, dataOffset),
      ...headers,
      ...(sharedPtsBuf ? [sharedPtsBuf] : []),
      ...payloads,
    ]);
    if (blk.length % 2) blk = cat([blk, alloc(1)]);
    blocks.push(blk);
    pos += blk.length;
  }
  offs.push(pos);

  const useLong = flags === null ? (pos > 0x1fffe) : Boolean(flags & 1);
  if (!useLong && pos > 0x1fffe) {
    throw new RangeError(`punchcut: buildSparseGvar data (${pos} B) exceeds 16-bit offset limit; set flags: 1`);
  }
  const offTable = useLong ? cat(offs.map((o) => pack('I', o))) : cat(offs.map((o) => pack('H', o >>> 1)));
  const sharedOff = 20 + offTable.length;
  const dataOff = sharedOff + sharedBuf.length;
  return cat([
    pack('HHHHIHHI', 1, 0, axisCount, sharedTuples.length, sharedOff, numGlyphs, useLong ? 1 : 0, dataOff),
    offTable,
    sharedBuf,
    ...blocks,
  ]);
}

function evalGvarTupleScalar(coordArr, peak, start = null, end = null) {
  let scalar = 1;
  for (let a = 0; a < peak.length; a++) {
    const p = peak[a];
    if (p === 0) continue;
    const v = coordArr[a] ?? 0;
    if (start && end) {
      const s = start[a];
      const e = end[a];
      if (v < s || v > e) return 0;
      if (v === p) continue;
      if (v < p) scalar *= p === s ? 0 : (v - s) / (p - s);
      else scalar *= e === p ? 0 : (e - v) / (e - p);
    } else {
      if (v === p) continue;
      if (p > 0) {
        if (v <= 0 || v > p) return 0;
        scalar *= v / p;
      } else {
        if (v >= 0 || v < p) return 0;
        scalar *= v / p;
      }
    }
  }
  return scalar;
}

export function evalGlyphIup(spec, coords = 0) {
  const adv = spec.adv ?? 0;
  if (spec.empty) {
    return { contours: [], points: [], advanceWidth: adv, p0x: 0, p1x: adv, bbox: [0, 0, 0, 0] };
  }
  const orig = [];
  const ranges = [];
  let xMin0 = Infinity;
  for (const c of spec.contours) {
    const start = orig.length;
    for (const p of c) {
      if (p[0] < xMin0) xMin0 = p[0];
      orig.push([p[0], p[1]]);
    }
    ranges.push([start, orig.length - 1]);
  }
  const n = orig.length;
  const lsb = spec.lsb ?? (Number.isFinite(xMin0) ? xMin0 : 0);
  orig.push([xMin0 - lsb, 0], [xMin0 - lsb + adv, 0], [0, 0], [0, 0]);

  const totalDx = new Float64Array(n + 4);
  const totalDy = new Float64Array(n + 4);
  const coordArr = Array.isArray(coords) ? coords : [coords];

  if (spec.gvar) {
    const sharedTuples = spec.sharedTuples ?? spec.gvar.sharedTuples ?? null;
    const sharedPoints = spec.gvar.sharedPoints !== undefined ? spec.gvar.sharedPoints : spec.gvar.points;
    const tuples = Array.isArray(spec.gvar.tuples)
      ? spec.gvar.tuples
      : [{
          peak: spec.gvar.peak ?? [1],
          start: spec.gvar.start ?? null,
          end: spec.gvar.end ?? null,
          points: spec.gvar.points,
          dx: spec.gvar.dx,
          dy: spec.gvar.dy,
        }];

    for (const tup of tuples) {
      const peak = tup.peak ?? (sharedTuples && tup.tupleIndex != null ? sharedTuples[tup.tupleIndex] : [1]);
      const scalar = evalGvarTupleScalar(coordArr, peak, tup.start ?? null, tup.end ?? null);
      if (scalar === 0) continue;

      const dx = new Float64Array(n + 4);
      const dy = new Float64Array(n + 4);
      const touched = new Uint8Array(n + 4);
      const pts = tup.points !== undefined ? tup.points : (sharedPoints !== undefined ? sharedPoints : null);
      const idxs = pts === null ? Array.from({ length: n + 4 }, (_, i) => i) : pts;
      for (let k = 0; k < idxs.length; k++) {
        const idx = idxs[k];
        dx[idx] = tup.dx[k] * scalar;
        dy[idx] = tup.dy[k] * scalar;
        touched[idx] = 1;
      }

      for (const [start, end] of ranges) {
        const m = end - start + 1;
        const tList = [];
        for (let i = start; i <= end; i++) if (touched[i]) tList.push(i);
        if (tList.length === 0) continue;
        if (tList.length === 1) {
          const ref = tList[0];
          for (let i = start; i <= end; i++) {
            if (!touched[i]) {
              dx[i] = dx[ref];
              dy[i] = dy[ref];
            }
          }
          continue;
        }
        for (let i = start; i <= end; i++) {
          if (touched[i]) continue;
          let prev = i;
          for (let step = 1; step < m; step++) {
            const cand = start + ((i - start - step + m) % m);
            if (touched[cand]) { prev = cand; break; }
          }
          let next = i;
          for (let step = 1; step < m; step++) {
            const cand = start + ((i - start + step) % m);
            if (touched[cand]) { next = cand; break; }
          }
          for (const [dim, arr] of [[0, dx], [1, dy]]) {
            const c1 = orig[prev][dim];
            const c2 = orig[next][dim];
            const d1 = arr[prev];
            const d2 = arr[next];
            const c = orig[i][dim];
            if (c1 === c2) {
              arr[i] = d1 === d2 ? d1 : 0;
            } else {
              const lo = c1 < c2 ? c1 : c2;
              const hi = c1 < c2 ? c2 : c1;
              const dLo = c1 < c2 ? d1 : d2;
              const dHi = c1 < c2 ? d2 : d1;
              if (c <= lo) arr[i] = dLo;
              else if (c >= hi) arr[i] = dHi;
              else arr[i] = dLo + ((c - lo) / (hi - lo)) * (dHi - dLo);
            }
          }
        }
      }

      for (let i = 0; i < n + 4; i++) {
        totalDx[i] += dx[i];
        totalDy[i] += dy[i];
      }
    }
  }

  const p0x = orig[n][0] + totalDx[n];
  const p1x = orig[n + 1][0] + totalDx[n + 1];
  const advanceWidth = p1x - p0x;
  const shifted = [];
  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  const contours = ranges.map(([start, end]) => {
    const outC = [];
    for (let i = start; i <= end; i++) {
      const x = orig[i][0] + totalDx[i] - p0x;
      const y = orig[i][1] + totalDy[i];
      if (x < xMin) xMin = x;
      if (y < yMin) yMin = y;
      if (x > xMax) xMax = x;
      if (y > yMax) yMax = y;
      const pt = [x, y];
      shifted.push(pt);
      outC.push(pt);
    }
    return outC;
  });
  return {
    contours,
    points: shifted,
    advanceWidth,
    p0x,
    p1x,
    bbox: [Math.floor(xMin), Math.floor(yMin), Math.ceil(xMax), Math.ceil(yMax)],
  };
}

export function buildReciprocalFont({
  family = 'RecipFont',
  axisTag = 'WDTH',
  minCh = 200,
  maxCh = 800,
  upm = 1000,
  format = 'woff2',
  compress = true,
} = {}) {
  if (typeof axisTag !== 'string' || axisTag.length !== 4) {
    throw new RangeError(`punchcut: buildReciprocalFont axisTag must be 4 chars (got ${JSON.stringify(axisTag)})`);
  }
  if (!Number.isFinite(minCh) || !Number.isFinite(maxCh) || minCh <= 0 || maxCh <= 0) {
    throw new RangeError(`punchcut: buildReciprocalFont minCh/maxCh must be > 0 (got ${minCh}, ${maxCh})`);
  }
  const baseCh = Math.round(minCh);
  const deltaCh = Math.round(maxCh - minCh);
  if (deltaCh < -32768 || deltaCh > 32767) {
    throw new RangeError(`punchcut: buildReciprocalFont maxCh - minCh (${deltaCh}) exceeds int16`);
  }
  const fvar = buildFvar([{ tag: axisTag, min: 0, def: 0, max: 1000, nameId: 256 }]);
  const gvar = buildSparseGvar({
    axisCount: 1,
    sharedTuples: [[1]],
    glyphs: [
      null,
      { mode: 'shared', points: null, dx: [0, deltaCh, 0, 0], dy: [0, 0, 0, 0] },
      null,
    ],
  });
  const tables = buildBaseTables({
    family,
    advances: [upm, baseCh, upm],
    segments: [
      [0x30, 0x30, (1 - 0x30) & 0xffff],
      [0x41, 0x41, (2 - 0x41) & 0xffff],
    ],
    upm,
    variable: true,
    axisNames: [axisTag],
    extra: { fvar, gvar },
  });
  const sfnt = packSfnt(tables);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables, { compress }) : toWoff2(sfnt);
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);
  return {
    family,
    axisTag,
    minCh: baseCh,
    maxCh: baseCh + deltaCh,
    upm,
    format,
    bytes,
    sfnt,
    fontFaceCss,
    totalBytes: bytes.length,
    valid: val.valid,
    errors: val.errors,
  };
}

export function buildSubpixelWashFont({
  family = 'SubpixelWash',
  axisTag = 'X000',
  axisMax = 1000,
  upm = 16384,
  chBase = 0.1,
  chDelta = 0.2,
  icBase = 0.4,
  icDelta = -0.1,
  format = 'woff2',
  compress = true,
} = {}) {
  if (!Number.isInteger(upm) || upm < 16 || upm > 16384) {
    throw new RangeError(`punchcut: buildSubpixelWashFont upm (${upm}) must be an integer in 16..16384`);
  }
  if (!Number.isFinite(axisMax) || axisMax <= 0) {
    throw new RangeError(`punchcut: buildSubpixelWashFont axisMax (${axisMax}) must be > 0`);
  }
  const baseCh = Math.round(chBase * upm);
  const deltaCh = Math.round(chDelta * upm);
  const baseIc = Math.round(icBase * upm);
  const deltaIc = Math.round(icDelta * upm);
  if (baseCh < 0 || baseCh + deltaCh < 0 || baseIc < 0 || baseIc + deltaIc < 0) {
    throw new RangeError('punchcut: buildSubpixelWashFont resulting glyph advances must remain non-negative');
  }
  const fvar = buildFvar([axisTag], axisMax);
  const HVAR = cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(1, [[[0, 16384, 16384]]], [[0], [deltaCh], [deltaIc]])]);
  const tables = buildBaseTables({
    family,
    advances: [upm, baseCh, baseIc],
    segments: [
      [0x30, 0x30, (1 - 0x30) & 0xffff],
      [0x6c34, 0x6c34, (2 - 0x6c34) & 0xffff],
    ],
    upm,
    variable: true,
    axisNames: [axisTag],
    extra: { fvar, HVAR },
  });
  const sfnt = packSfnt(tables);
  const fmtKind = format === 'ttf' || format === 'sfnt' ? 'ttf' : format;
  const bytes = fmtKind === 'ttf' ? sfnt : fmtKind === 'woff' ? packWoff(tables, { compress }) : toWoff2(sfnt);
  const fmtCss = fmtKind === 'ttf' ? 'truetype' : fmtKind;
  const uri = fontDataUri(bytes, fmtKind);
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url('${uri}') format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(sfnt);
  return {
    family,
    axisTag,
    axisMax,
    upm,
    baseCh,
    deltaCh,
    baseIc,
    deltaIc,
    format: fmtKind,
    bytes,
    sfnt,
    uri,
    fontFaceCss,
    totalBytes: bytes.length,
    sfntBytes: sfnt.length,
    valid: val.valid,
    errors: val.errors,
    evaluate: (t, { unit = 'ch', fontSizePx = 1000 } = {}) => {
      const clamped = Math.max(0, Math.min(axisMax, Number(t)));
      const b = unit === 'ic' ? baseIc : baseCh;
      const d = unit === 'ic' ? deltaIc : deltaCh;
      return (fontSizePx * (b + (d * clamped) / axisMax)) / upm;
    },
  };
}
