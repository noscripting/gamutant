
// the header, and the transform from the device's channels to the profile connection space (PCS) for one rendering
// intent. Three shapes:
//   - lut8Type ('mft1') and lut16Type ('mft2'): input curves, multilinear grid, output curves
//   - lutAToBType ('mAB ') and lutBToAType ('mBA '): ICC v4 modular 5-stage pipeline (A-curves, per-axis CLUT u8/u16,
//     M-curves, 3x3 + 3 matrix, B-curves; curves as 'curv' or 'para')
//   - matrix/TRC: rXYZ gXYZ bXYZ columns + rTRC gTRC bTRC curves ('curv' or 'para')
// Also parses Adobe/Iridas .cube 3D film grading LUTs (parseCube / evalCube).
//   read(bytes)                         { version, cls, space, pcs, tags: { sig: { type, off, size } }, bytes }
//   transform(profile, intent = 1, dir = 'A2B')   { kind: 'lut' | 'mab' | 'matrix' | 'gray', ... }
const s15 = (b, o) => b.readInt32BE(o) / 65536, u8f8 = (b, o) => b.readUInt16BE(o) / 256;
const sig = (b, o) => b.toString('latin1', o, o + 4);

export function read(bytes) {
  const b = Buffer.from(bytes);
  if (sig(b, 36) !== 'acsp') throw new Error('not an ICC profile: no acsp at byte 36');
  const tags = {}, n = b.readUInt32BE(128);
  for (let i = 0; i < n; i++) { const o = 132 + i * 12; tags[sig(b, o)] = { type: sig(b, b.readUInt32BE(o + 4)), off: b.readUInt32BE(o + 4), size: b.readUInt32BE(o + 8) }; }
  const wtpt = tags.wtpt && tags.wtpt.type === 'XYZ ' ? [0, 1, 2].map((i) => s15(b, tags.wtpt.off + 8 + 4 * i)) : null;
  const chad = tags.chad && tags.chad.type === 'sf32' ? [0, 1, 2].map((r) => [0, 1, 2].map((c) => s15(b, tags.chad.off + 8 + 4 * (3 * r + c)))) : null;
  return { version: `${b[8]}.${b[9] >> 4}`, cls: sig(b, 12), space: sig(b, 16).trim(), pcs: sig(b, 20).trim(), tags, wtpt, chad, bytes: b };
}

// ICC.1 Absolute Colorimetric (intent 3, unadapted observer d=0) 3x3 matrix for a matrix/TRC profile:
// v4 profiles carry `chad` (Bradford media-white -> D50), so M_abs = inv(chad) * M_rel;
// v2 profiles carry `wtpt` (media white) without `chad`, so LittleCMS uses inv(Bradford(wtpt -> D50)) * M_rel.
const D50_ICC = [0.96420288, 1.0, 0.82490540];
const BRADFORD_ICC = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
export const mMul = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, v, k) => s + v * B[k][j], 0)));
export const mMulV = (A, v) => A.map((r) => r.reduce((s, x, k) => s + x * v[k], 0));
export const mInv3 = (m) => {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const D = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / D, (c * h - b * i) / D, (b * f - c * e) / D],
    [(f * g - d * i) / D, (a * i - c * g) / D, (c * d - a * f) / D],
    [(d * h - e * g) / D, (b * g - a * h) / D, (a * e - b * d) / D],
  ];
};
export function absMatrix(profile, columns) {
  const relM = [0, 1, 2].map((r) => [0, 1, 2].map((c) => columns[c][r]));
  if (profile.chad) return mMul(mInv3(profile.chad), relM);
  if (profile.wtpt) {
    const s = mMulV(BRADFORD_ICC, D50_ICC), d = mMulV(BRADFORD_ICC, profile.wtpt);
    const adapt = mMul(mInv3(BRADFORD_ICC), mMul([[d[0] / s[0], 0, 0], [0, d[1] / s[1], 0], [0, 0, d[2] / s[2]]], BRADFORD_ICC));
    return mMul(adapt, relM);
  }
  return relM;
}

// curveType: 0 entries is the identity, 1 a gamma (u8Fixed8), more a table sampled evenly over 0..1
// parametricCurveType: function types 0 to 4, its parameters g a b c d e f
function curveAtOff(b, o) {
  const type = sig(b, o);
  if (type === 'curv') {
    const n = b.readUInt32BE(o + 8), bytes = 12 + 2 * n;
    if (n === 0) return { curve: { kind: 'identity' }, bytes };
    if (n === 1) return { curve: { kind: 'para', fn: 0, p: [u8f8(b, o + 12)] }, bytes };
    return { curve: { kind: 'table', v: Array.from({ length: n }, (_, i) => b.readUInt16BE(o + 12 + 2 * i) / 65535) }, bytes };
  }
  if (type === 'para') {
    const fn = b.readUInt16BE(o + 8), count = [1, 3, 4, 5, 7][fn];
    if (count === undefined) throw new Error(`parametricCurveType function ${fn}: not one of the five`);
    return { curve: { kind: 'para', fn, p: Array.from({ length: count }, (_, i) => s15(b, o + 12 + 4 * i)) }, bytes: 12 + 4 * count };
  }
  throw new Error(`a curve of type ${type}: not read`);
}
const curve = (b, t) => curveAtOff(b, t.off).curve;
function curveSeq(b, start, count) {
  let p = start; const out = [];
  for (let i = 0; i < count; i++) { const { curve: c, bytes } = curveAtOff(b, p); out.push(c); p += (bytes + 3) & ~3; }
  return out;
}

function lut(b, t) {
  const o = t.off, I = b[o + 8], O = b[o + 9], G = b[o + 10];
  const matrix = Array.from({ length: 9 }, (_, i) => s15(b, o + 12 + 4 * i));
  if (t.type === 'mft1') {
    let p = o + 48; const tab = () => { const v = Array.from({ length: 256 }, (_, i) => b[p + i] / 255); p += 256; return v; };
    const inT = Array.from({ length: I }, () => tab()), grid = Array.from({ length: G ** I * O }, (_, i) => b[p + i] / 255); p += G ** I * O;
    const outT = Array.from({ length: O }, () => tab());
    return { kind: 'lut', bits: 8, I, O, G, dims: Array(I).fill(G), matrix, inT, grid, outT };
  }
  const N = b.readUInt16BE(o + 48), M = b.readUInt16BE(o + 50);
  let p = o + 52; const tab = (len) => { const v = Array.from({ length: len }, (_, i) => b.readUInt16BE(p + 2 * i) / 65535); p += 2 * len; return v; };
  const inT = Array.from({ length: I }, () => tab(N)), grid = tab(G ** I * O), outT = Array.from({ length: O }, () => tab(M));
  return { kind: 'lut', bits: 16, I, O, G, dims: Array(I).fill(G), matrix, inT, grid, outT };
}

// ICC.1:2022 §10.10 lutAToBType ('mAB ') & §10.11 lutBToAType ('mBA ')
function mabLut(b, t) {
  const o = t.off, dir = t.type === 'mAB ' ? 'A2B' : 'B2A';
  const I = b[o + 8], O = b[o + 9];
  const bOff = b.readUInt32BE(o + 12), matOff = b.readUInt32BE(o + 16), mOff = b.readUInt32BE(o + 20);
  const clutOff = b.readUInt32BE(o + 24), aOff = b.readUInt32BE(o + 28);
  const bCount = dir === 'A2B' ? O : I, mCount = dir === 'A2B' ? O : I, aCount = dir === 'A2B' ? I : O;
  const bCurves = bOff ? curveSeq(b, o + bOff, bCount) : Array.from({ length: bCount }, () => ({ kind: 'identity' }));
  const mCurves = mOff ? curveSeq(b, o + mOff, mCount) : Array.from({ length: mCount }, () => ({ kind: 'identity' }));
  const aCurves = aOff ? curveSeq(b, o + aOff, aCount) : Array.from({ length: aCount }, () => ({ kind: 'identity' }));
  const matrix = matOff ? Array.from({ length: 12 }, (_, i) => s15(b, o + matOff + 4 * i)) : null;
  let clut = null;
  if (clutOff) {
    const p = o + clutOff, dims = Array.from({ length: I }, (_, d) => b[p + d]), prec = b[p + 16];
    if (prec !== 1 && prec !== 2) throw new Error(`${t.type} CLUT precision ${prec}: expected 1 or 2`);
    const NE = dims.reduce((a, c) => a * c, 1);
    const grid = prec === 1
      ? Array.from({ length: NE * O }, (_, i) => b[p + 20 + i] / 255)
      : Array.from({ length: NE * O }, (_, i) => b.readUInt16BE(p + 20 + 2 * i) / 65535);
    clut = { dims, prec, grid };
  }
  return { kind: 'mab', dir, I, O, bits: clut ? clut.prec * 8 : 16, dims: clut ? clut.dims : Array(I).fill(2), aCurves, clut, mCurves, matrix, bCurves };
}

export function evalCurve(c, x) {
  const v = Math.min(1, Math.max(0, x));
  if (c.kind === 'identity') return v;
  if (c.kind === 'table') {
    const n = c.v.length - 1, i = Math.min(n - 1, Math.floor(v * n)), f = v * n - i;
    return c.v[i] * (1 - f) + c.v[i + 1] * f;
  }
  const [g, a = 1, b = 0, cc = 0, d = 0, e = 0, f = 0] = c.p;
  if (c.fn === 0) return v ** g;
  if (c.fn === 1) return v >= -b / a ? (a * v + b) ** g : 0;
  if (c.fn === 2) return v >= -b / a ? (a * v + b) ** g + cc : cc;
  if (c.fn === 3) return v >= d ? (a * v + b) ** g : cc * v;
  return v >= d ? (a * v + b) ** g + e : cc * v + f;
}

export function evalCurveInv(c, y) {
  const v = Math.min(1, Math.max(0, y));
  if (c.kind === 'identity') return v;
  if (c.kind === 'table') {
    const a = c.v, n = a.length - 1;
    if (v <= a[0]) return 0;
    if (v >= a[n]) return 1;
    let lo = 0, hi = n;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (a[mid] <= v) lo = mid; else hi = mid; }
    const d = a[hi] - a[lo];
    return d > 0 ? (lo + (v - a[lo]) / d) / n : lo / n;
  }
  const [g, a = 1, b = 0, cc = 0, d = 0, e = 0, f = 0] = c.p;
  const cl = (x) => Math.min(1, Math.max(0, x));
  if (c.fn === 0) return cl(v ** (1 / g));
  if (c.fn === 1) return v <= 0 ? cl(-b / a) : cl((v ** (1 / g) - b) / a);
  if (c.fn === 2) return v <= cc ? cl(-b / a) : cl(((v - cc) ** (1 / g) - b) / a);
  if (c.fn === 3) return v < cc * d ? (cc === 0 ? 0 : cl(v / cc)) : cl((v ** (1 / g) - b) / a);
  return v < cc * d + f ? (cc === 0 ? 0 : cl((v - f) / cc)) : cl(((v - e) ** (1 / g) - b) / a);
}

export function evalClut(dims, O, grid, x) {
  const I = dims.length;
  const idx = x.map((v, d) => Math.min(dims[d] - 2, Math.max(0, Math.floor(Math.min(1, Math.max(0, v)) * (dims[d] - 1)))));
  const f = x.map((v, d) => Math.min(1, Math.max(0, v)) * (dims[d] - 1) - idx[d]);
  const out = Array(O).fill(0);
  for (let c = 0; c < (1 << I); c++) {
    let w = 1, flat = 0;
    for (let d = 0; d < I; d++) { const bit = (c >> (I - 1 - d)) & 1; w *= bit ? f[d] : 1 - f[d]; flat = flat * dims[d] + idx[d] + bit; }
    for (let o = 0; o < O; o++) out[o] += w * grid[flat * O + o];
  }
  return out;
}

export function evalMab(tag, input) {
  const cl = (v) => Math.min(1, Math.max(0, v));
  const mulMat = (m, v) => [0, 1, 2].map((r) => cl(m[3 * r] * v[0] + m[3 * r + 1] * v[1] + m[3 * r + 2] * v[2] + m[9 + r]));
  let v = input.map(cl);
  if (tag.dir === 'A2B') {
    v = v.map((x, i) => evalCurve(tag.aCurves[i], x));
    if (tag.clut) v = evalClut(tag.clut.dims, tag.O, tag.clut.grid, v);
    v = v.map((x, i) => evalCurve(tag.mCurves[i], x));
    if (tag.matrix) v = mulMat(tag.matrix, v);
    v = v.map((x, i) => evalCurve(tag.bCurves[i], x));
  } else {
    v = v.map((x, i) => evalCurve(tag.bCurves[i], x));
    if (tag.matrix) v = mulMat(tag.matrix, v);
    v = v.map((x, i) => evalCurve(tag.mCurves[i], x));
    if (tag.clut) v = evalClut(tag.clut.dims, tag.O, tag.clut.grid, v);
    v = v.map((x, i) => evalCurve(tag.aCurves[i], x));
  }
  return v;
}

// Adobe / Iridas .cube 3D LUT parser: R varies fastest in the file, transposed to [R, G, B] outermost order for gvar.
export function parseCube(text) {
  let size = 0, title = '', domMin = [0, 0, 0], domMax = [1, 1, 1];
  const raw = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.replace(/#.*$/, '').trim();
    if (!s) continue;
    const tok = s.split(/\s+/);
    if (tok[0] === 'TITLE') { title = s.slice(5).trim().replace(/^"|"$/g, ''); continue; }
    if (tok[0] === 'LUT_3D_SIZE') { size = +tok[1]; continue; }
    if (tok[0] === 'DOMAIN_MIN') { domMin = tok.slice(1, 4).map(Number); continue; }
    if (tok[0] === 'DOMAIN_MAX') { domMax = tok.slice(1, 4).map(Number); continue; }
    if (tok[0] === 'LUT_1D_SIZE') throw new Error('1D .cube LUTs are not supported; pass a 3D .cube LUT');
    if (tok.length >= 3 && !Number.isNaN(+tok[0])) raw.push([+tok[0], +tok[1], +tok[2]]);
  }
  if (!size || raw.length !== size ** 3) throw new Error(`.cube expected ${size ** 3} RGB triplets for LUT_3D_SIZE ${size}, got ${raw.length}`);
  const grid = new Array(size ** 3 * 3);
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const src = raw[(b * size + g) * size + r], dst = ((r * size + g) * size + b) * 3;
    grid[dst] = src[0]; grid[dst + 1] = src[1]; grid[dst + 2] = src[2];
  }
  return { title, size, dims: [size, size, size], domMin, domMax, grid };
}

export function evalCube(cube, rgb) {
  const u = rgb.map((v, d) => (v - cube.domMin[d]) / (cube.domMax[d] - cube.domMin[d]));
  return evalClut(cube.dims, 3, cube.grid, u);
}

// any LUT tag by its signature (the gamut tag 'gamt': PCS in, 0 where the color prints, more past the gamut)
export function lutTag(profile, s) {
  const t = profile.tags[s];
  if (!t) throw new Error(`no ${s} tag`);
  if (t.type === 'mft1' || t.type === 'mft2') return { tag: s, ...lut(profile.bytes, t) };
  if (t.type === 'mAB ' || t.type === 'mBA ') return { tag: s, ...mabLut(profile.bytes, t) };
  throw new Error(`${s} is ${t.type}: only lut8Type, lut16Type, lutAToBType and lutBToAType are read`);
}

export function transform(profile, intent = 1, dir = 'A2B') {
  const { tags, bytes: b } = profile;
  const a2b = [`${dir}${intent}`, `${dir}0`].find((s) => tags[s]);
  if (a2b) {
    const t = tags[a2b];
    if (t.type === 'mft1' || t.type === 'mft2') return { tag: a2b, ...lut(b, t) };
    if (t.type === 'mAB ' || t.type === 'mBA ') return { tag: a2b, ...mabLut(b, t) };
    throw new Error(`${a2b} is ${t.type}: only lut8Type, lut16Type, lutAToBType and lutBToAType are read`);
  }
  if (dir !== 'A2B') throw new Error(`no ${dir} tag: tags ${Object.keys(tags).join(' ')}`);
  if (['rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC'].every((s) => tags[s])) {
    const col = (s) => [0, 1, 2].map((i) => s15(b, tags[s].off + 8 + 4 * i));
    return { tag: 'matrix/TRC', kind: 'matrix', columns: ['rXYZ', 'gXYZ', 'bXYZ'].map(col), curves: ['rTRC', 'gTRC', 'bTRC'].map((s) => curve(b, tags[s])) };
  }
  if (tags.kTRC) return { tag: 'kTRC', kind: 'gray', curve: curve(b, tags.kTRC) };
  throw new Error(`no A2B tag, matrix/TRC or gray TRC: tags ${Object.keys(tags).join(' ')}`);
}
