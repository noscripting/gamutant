
// as one SVG filter on the live colour texture of `gpu-batch.mjs`.
//
// The image is split into an edge-preserving base and a detail layer by a bilateral filter cut into
// intensity slices (Paris & Durand, "A Fast Approximation of the Bilateral Filter using a Signal Processing
// Approach", ECCV 2006). Only the base is tone-compressed: each pixel keeps its ratio to its base, so local
// texture and highlights a global curve or a clip would flatten stay, and no halo forms at an edge the range
// kernel does not cross. The result is clamped in sRGB.
//
// Source: `cols x rows` colours whose bytes are Display-P3 with headroom, `byte = 255 * oetf(linear / headroom)`
// (the sRGB transfer curve, which Display-P3 shares). Destination: sRGB bytes.
//
//   Y      = (28 R + 90 G + 10 B) / 128                  luma of the encoded source: the guide
//   per slice j, at luma j / (slices - 1):
//     P_j  = S x w_j(Y)       feComposite in             w_j: 1 near the slice, a ramp to 0 (the range kernel)
//     F_j  = K * P_j          feConvolveMatrix x, y      premultiplied: colour and weight blur together
//     V_j  = F_j over S       feMerge                    the weight the slice's neighbours lack, the pixel fills
//   B      = V_j interpolated at Y                       one feMerge of the V_j under ramp alphas: the base
//   rho    = G(Y_B) / Y_B                                the tone curve as a gain read from the base's luma
//   S'     = sRGB(S), clipped                            Display-P3 to sRGB on linear light, each pixel alone
//   out    = clamp(S' x rho)                             = G(base) x (pixel / base): base compressed, detail kept
//
// `V_j` is where a filter's missing division goes. Paris & Durand divide the blurred colour by the blurred
// weight; an un-premultiply does that in all three engines (round(255 c / a), measured), but on bytes it is 13
// levels coarse at a pixel with no neighbour in its slice. Compositing the blurred slice over the source gives
// the same mean where the slice is full and the pixel's own value where it is empty, with no division.
//
// The gamut step is a clip of each pixel, and it runs before the gain. Zolliker & Simon's re-injection
// ("Retaining Local Image Information in Gamut Mapping Algorithms", IEEE TIP 2007: the mapped image plus the
// high-pass of what the mapping removed) was measured in doubles on test/spatial-gma-check.mjs's image (its
// test 3) and not built: for Display-P3 to sRGB it keeps 1.26x a clip's edge gradient on a patch deep outside
// sRGB and 1.08x over the Display-P3 quadrant, where the image left unclipped (which no sRGB screen shows) has
// 1.50x and 1.23x; mapping the base and adding the detail back through the matrix keeps 0.79x and 0.84x, less
// than the clip. The 1.5x this module was to beat is the HDR half's: 2.3x on the highlight quadrant.
// Converting before the gain also keeps the matrix on the source's own bytes, the same in every engine: after
// the gain, one level of an engine's rounding in a bright channel is up to 6 in a dark one (the sRGB toe
// times a cross term).
//
// What the engines keep after each primitive (Chrome 158, WebKit 26.4, Firefox 161; test 6 of the check, and
// its header for how each was found). The filter is written so that each of these is the same byte everywhere:
//   a 256-entry `discrete` table       exact (`table` interpolates: WebKit read 254 for an entry of 1 at a knee)
//   a matrix in 1/128ths               exact off the halves; see TIE for how every row stays off them
//   a whole-number arithmetic sum      exact; but Chrome hands it a matrix's result unrounded: see bytesOf
//   feConvolveMatrix, whole taps       exact with an odd divisor (no result on a half) in Chrome and Firefox
// and two are not, which `evalSpatialGmaJs(colors, { engine })` models per engine:
//   feConvolveMatrix                   WebKit truncates where the other two round
//   colour x alpha (`in`, a merge)     Firefox truncates where the other two round
// `feGaussianBlur` is not used: at a deviation of 2 its kernel is a Gaussian in Chrome, boxes of 4, 4 and 5 in
// Firefox and three boxes of 5 in WebKit, which also meets the region's edge its own way


// SPDX-License-Identifier: MIT

import { srgbToLinear, linearToSrgb } from './common.mjs';
import { compileGpuColorTexture } from './gpu-texture.mjs';
import { compileScheduledFilter } from '../vendor/v05-ir-core.mjs';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const clampByte = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
const rb = (v) => clampByte(Math.round(v));
const LUMA128 = [28, 90, 10]; // even: see TIE
const GUARD = 0.25 / 255; // on a whole-number result, so a truncating engine and a rounding one agree

// ---- curves ----

// ITU-R BT.2390's EETF knee (a Hermite spline from the knee start to the target's peak), taken in the
// source's own transfer domain: e in [0, 1] is the encoded source, max the encoded SDR white.
function hermiteKnee(e, max) {
  const ks = 1.5 * max - 0.5;
  if (e < ks) return e;
  const t = (e - ks) / (1 - ks);
  return (2 * t ** 3 - 3 * t * t + 1) * ks + (t ** 3 - 2 * t * t + t) * (1 - ks) + (-2 * t ** 3 + 3 * t * t) * max;
}

// G: an encoded source value (headroom H) to the encoded display value, through the knee.
function toneCurve(b, headroom = 2) {
  return linearToSrgb(headroom * srgbToLinear(hermiteKnee(b, linearToSrgb(1 / headroom))));
}

// rho = G(b) / b, the gain a pixel takes from its base. It is `headroom` at 0 (both curves are linear there).
export function toneRatio(b, headroom = 2) {
  return b < 1 / 512 ? headroom : toneCurve(b, headroom) / b;
}

// Display-P3 to sRGB on linear light, in 1/128ths: the three engines' matrices hold the same numbers.
const DISPLAY_P3_TO_SRGB = [
  [1.224940, -0.224940, 0.0],
  [-0.042057, 1.042057, 0.0],
  [-0.019638, -0.078636, 1.098274],
];
export const P3_TO_SRGB_128 = DISPLAY_P3_TO_SRGB.map((row) => row.map((v) => Math.round(v * 128) / 128));

function spatialKernel(radius, sigma) {
  const k = [];
  for (let i = -radius; i <= radius; i++) k.push(Math.max(1, Math.round(256 * Math.exp(-(i * i) / (2 * sigma * sigma)))));
  // An odd divisor: a sum of whole taps over it is never a whole number and a half, and on a half the engines
  // part (Firefox took 255 * 608 / 960 = 161.5 down, at every pixel of a flat border).
  if (k.reduce((a, b) => a + b, 0) % 2 === 0) k[radius] -= 1;
  return k;
}

// Range kernel of slice j over the luma byte: 1 within `plateau` slice steps of the slice, falling to 0 over
// `ramp` more. The ramps that interpolate the slices are whole numbers: (slices - 1) * a - 255 * (j - 1).
function sliceTables(slices, plateau, ramp) {
  const step = 255 / (slices - 1);
  const splat = [];
  const lerp = [];
  for (let j = 0; j < slices; j++) {
    splat.push(Array.from({ length: 256 }, (_, a) => Math.round(255 * clamp01((plateau + ramp - Math.abs(a - j * step) / step) / ramp))));
    lerp.push(Array.from({ length: 256 }, (_, a) => clampByte((slices - 1) * a - 255 * (j - 1))));
  }
  return { splat, lerp };
}

// The Display-P3 to sRGB matrix on bytes. Linear light is kept in two digits (c1 even, c2 the rest in 32nds, even)
// and the result in two bands (x GAIN up to EDGE, x 1 above), every step a table, a matrix in 1/128ths or a
// whole-number add: the same bytes in every engine, and close to doubles where one 8-bit linear buffer is 14 off.
const GAIN = 8; const EDGE = 208;
// A matrix row's result is a multiple of 1/128 of a byte, and on a half the engines part: Firefox, in fixed
// point, rounds it up; Chrome, in floats, went either way (5 of 16 halves off). So no row may reach a half:
// every row here has even numerators over 128 or reads even bytes, and carries an odd number of 128ths (TIE) in
// its offset column, which makes its result an odd number of 128ths. The offset column, not alpha's: Firefox
// keeps coefficients in 1/128ths and the offset in 1/128ths of a byte (33/256 in the alpha column was one byte
// off on all 256 inputs, and an offset of 77/256 of a byte put 12 of 3,072 results on a half).
const TIE = 39 / 128;
const OFF_LO1 = 32; const OFF_LO2 = 8; const OFF_HI2 = 2; // bytes, in the offset column beside TIE
const q128 = (v) => Math.round(v * 128) / 128;
function gamutTables() {
  const c1 = []; const c2 = [];
  for (let t = 0; t < 256; t++) {
    const L = 255 * srgbToLinear(t / 255);
    const f = 2 * Math.floor(L / 2 + 1e-9);
    c1.push(f); c2.push(2 * Math.round((L - f) * 16));
  }
  const M = P3_TO_SRGB_128;
  return {
    c1, c2,
    lo1: M.map((r) => r.map((v) => q128(GAIN * v))), lo2: M.map((r) => r.map((v) => q128(GAIN * v / 32))),
    hi1: M, hi2: M.map((r) => r.map((v) => q128(v / 32))),
    encLo: Array.from({ length: 256 }, (_, u) => Math.round(255 * linearToSrgb(Math.min(u, EDGE) / (GAIN * 255)))),
    encHi: Array.from({ length: 256 }, (_, v) => Math.round(255 * Math.max(0, linearToSrgb(v / 255) - linearToSrgb(EDGE / (GAIN * 255))))),
  };
}
function gamutBytes(g, t) {
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const dot = (m, d) => m[c][0] * d[t[0]] + m[c][1] * d[t[1]] + m[c][2] * d[t[2]];
    // the second digit's row carries -TIE where the first carries +TIE: off the halves, and no bias left
    const u = clampByte(rb(dot(g.lo1, g.c1) + OFF_LO1 + TIE) + rb(dot(g.lo2, g.c2) + OFF_LO2 - TIE) - OFF_LO1 - OFF_LO2);
    const v = clampByte(rb(dot(g.hi1, g.c1) + TIE) + rb(dot(g.hi2, g.c2) + OFF_HI2 - TIE) - OFF_HI2);
    out[c] = clampByte(g.encLo[u] + g.encHi[v]);
  }
  return out;
}
let sharedGamut = null;
// Encoded Display-P3 bytes [r, g, b] to sRGB bytes, clipped: the filter's own gamut chain.
export function p3BytesToSrgbBytes(t) {
  sharedGamut ??= gamutTables();
  return gamutBytes(sharedGamut, t);
}

function resolve({
  cols = 32, rows = 32, slices = 7, plateau = 1, ramp = 1, radius = 4, sigma = 1.5, headroom = 2,
} = {}) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) throw new RangeError(`gamutant/spatial-gma: cols and rows must be whole and positive, got ${cols} x ${rows}`);
  if (!Number.isInteger(slices) || slices < 2 || slices > 16) throw new RangeError(`gamutant/spatial-gma: slices must be 2..16, got ${slices}`);
  if (!Number.isInteger(radius) || radius < 1 || radius > 12) throw new RangeError(`gamutant/spatial-gma: radius must be 1..12 (25 taps), got ${radius}`);
  if (!Number.isInteger(headroom) || headroom < 1 || headroom > 8) throw new RangeError(`gamutant/spatial-gma: headroom must be a whole number 1..8, got ${headroom}`);
  if (!(plateau >= 0) || !(ramp > 0)) throw new RangeError(`gamutant/spatial-gma: plateau must be >= 0 and ramp > 0, got ${plateau}, ${ramp}`);
  const kernel = spatialKernel(radius, sigma);
  const { splat, lerp } = sliceTables(slices, plateau, ramp);
  const rho = Array.from({ length: 256 }, (_, y) => Math.round(255 * clamp01((toneRatio(y / 255, headroom) - 1) / (headroom - 1 || 1))));
  return { cols, rows, slices, plateau, ramp, radius, sigma, headroom, kernel, splat, lerp, rho, gamut: gamutTables() };
}

// ---- references ----

const ROUNDING = {
  round: { product: 'round', conv: 'round' },
  Chrome: { product: 'round', conv: 'round' },
  WebKit: { product: 'round', conv: 'floor' },
  Firefox: { product: 'floor', conv: 'round' },
};
const quant = (mode) => (mode === 'floor' ? (v) => clampByte(Math.floor(v + 1e-6)) : (v) => clampByte(Math.round(v)));

function convolve(buf, W, H, kernel, q) { // 4 channels, transparent outside, x then y, each pass to bytes
  const rad = (kernel.length - 1) / 2;
  const div = kernel.reduce((a, b) => a + b, 0);
  const tmp = new Float64Array(buf.length);
  const out = new Float64Array(buf.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 4; c++) {
    let a = 0;
    for (let i = 0; i < kernel.length; i++) { const xx = x + i - rad; if (xx >= 0 && xx < W) a += kernel[i] * buf[(y * W + xx) * 4 + c]; }
    tmp[(y * W + x) * 4 + c] = q(a / div);
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 4; c++) {
    let a = 0;
    for (let i = 0; i < kernel.length; i++) { const yy = y + i - rad; if (yy >= 0 && yy < H) a += kernel[i] * tmp[(yy * W + x) * 4 + c]; }
    out[(y * W + x) * 4 + c] = q(a / div);
  }
  return out;
}

const lumaByte = (p) => rb((LUMA128[0] * p[0] + LUMA128[1] * p[1] + LUMA128[2] * p[2]) / 128 + TIE);
const TAPS = ['base', 'gamut'];

// The filter, primitive by primitive, each result a byte. `engine` ('Chrome', 'WebKit', 'Firefox') picks that
// engine's measured rounding; the default rounds everywhere, as Chrome does. Returns RGBA bytes, row-major.
// `tap` ('base': the base layer; 'gamut': the image converted to sRGB, before the gain) returns an inner buffer.
export function evalSpatialGmaJs(colors, opts = {}) {
  const o = resolve(opts);
  const { cols: W, rows: H, slices } = o;
  const N = W * H;
  if (!Array.isArray(colors) || colors.length < N) throw new RangeError(`gamutant/spatial-gma: expected ${N} colours, got ${colors?.length ?? 0}`);
  const r = ROUNDING[opts.engine ?? 'round'] ?? ROUNDING.round;
  const qP = quant(r.product); const qC = quant(r.conv);
  const S = colors;
  const ya = S.map(lumaByte);
  let B = null;
  for (let j = 0; j < slices; j++) {
    const P = new Float64Array(N * 4);
    for (let i = 0; i < N; i++) {
      const w = o.splat[j][ya[i]];
      P[i * 4 + 3] = w;
      for (let c = 0; c < 3; c++) P[i * 4 + c] = qP(S[i][c] * w / 255);
    }
    const F = convolve(P, W, H, o.kernel, qC);
    const V = new Float64Array(N * 3);
    for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) V[i * 3 + c] = clampByte(F[i * 4 + c] + qP(S[i][c] * (255 - F[i * 4 + 3]) / 255));
    if (j === 0) { B = V; continue; }
    for (let i = 0; i < N; i++) {
      const cw = o.lerp[j][ya[i]];
      for (let c = 0; c < 3; c++) B[i * 3 + c] = clampByte(qP(V[i * 3 + c] * cw / 255) + qP(B[i * 3 + c] * (255 - cw) / 255));
    }
  }
  const out = new Uint8Array(N * 4);
  for (let i = 0; i < N; i++) {
    const b = [B[i * 3], B[i * 3 + 1], B[i * 3 + 2]];
    const sg = gamutBytes(o.gamut, S[i]);
    let px;
    if (opts.tap === 'base') px = b;
    else if (opts.tap === 'gamut' || o.headroom === 1) px = sg;
    else {
      // rho - 1 rides alpha as (rho - 1) / (headroom - 1): colour x alpha, then a whole-number add
      const g = o.rho[lumaByte(b)];
      px = sg.map((v) => clampByte(v + (o.headroom - 1) * qP(v * g / 255)));
    }
    out.set([px[0], px[1], px[2], 255], i * 4);
  }
  return out;
}

// The same algorithm in doubles, no bytes between the steps: what the filter approximates.
export function evalSpatialGmaIdealJs(colors, opts = {}) {
  const o = resolve(opts);
  const { cols: W, rows: H, slices } = o;
  const N = W * H;
  const step = 1 / (slices - 1);
  const S = colors.map((p) => p.map((v) => v / 255));
  const lumaOf = (p) => (LUMA128[0] * p[0] + LUMA128[1] * p[1] + LUMA128[2] * p[2]) / 128;
  const ya = S.map(lumaOf);
  const id = (v) => v;
  let B = null;
  for (let j = 0; j < slices; j++) {
    const P = new Float64Array(N * 4);
    for (let i = 0; i < N; i++) {
      const w = clamp01((o.plateau + o.ramp - Math.abs(ya[i] - j * step) / step) / o.ramp);
      P[i * 4 + 3] = w;
      for (let c = 0; c < 3; c++) P[i * 4 + c] = S[i][c] * w;
    }
    const F = convolve(P, W, H, o.kernel, id);
    const V = new Float64Array(N * 3);
    for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) V[i * 3 + c] = F[i * 4 + c] + S[i][c] * (1 - F[i * 4 + 3]);
    if (j === 0) { B = V; continue; }
    for (let i = 0; i < N; i++) {
      const cw = clamp01((ya[i] - (j - 1) * step) / step);
      for (let c = 0; c < 3; c++) B[i * 3 + c] = V[i * 3 + c] * cw + B[i * 3 + c] * (1 - cw);
    }
  }
  const out = new Uint8Array(N * 4);
  const M = P3_TO_SRGB_128;
  for (let i = 0; i < N; i++) {
    const b = [B[i * 3], B[i * 3 + 1], B[i * 3 + 2]];
    if (opts.tap === 'base') { out.set([...b.map((v) => Math.round(255 * clamp01(v))), 255], i * 4); continue; }
    const rho = o.headroom > 1 ? toneRatio(clamp01(lumaOf(b)), o.headroom) : 1;
    const lin = S[i].map(srgbToLinear);
    for (let c = 0; c < 3; c++) {
      const m = clamp01(M[c][0] * lin[0] + M[c][1] * lin[1] + M[c][2] * lin[2]);
      out[i * 4 + c] = Math.round(255 * clamp01(linearToSrgb(m) * (opts.tap === 'gamut' ? 1 : rho)));
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

// What a global-only pipeline gives: no tone curve, linear light clipped at SDR white, then to sRGB and clipped.
export function evalGlobalClipJs(colors, { headroom = 2 } = {}) {
  const M = P3_TO_SRGB_128;
  const out = new Uint8Array(colors.length * 4);
  colors.forEach((p, i) => {
    const lin = p.map((v) => Math.min(1, headroom * srgbToLinear(v / 255)));
    for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(255 * linearToSrgb(clamp01(M[c][0] * lin[0] + M[c][1] * lin[1] + M[c][2] * lin[2])));
    out[i * 4 + 3] = 255;
  });
  return out;
}

// The same gamut clip and tone curve with each pixel as its own base (no neighbourhood): the global operator.
export function evalGlobalToneJs(colors, { headroom = 2 } = {}) {
  const M = P3_TO_SRGB_128;
  const out = new Uint8Array(colors.length * 4);
  colors.forEach((p, i) => {
    const s = p.map((v) => v / 255);
    const rho = headroom > 1 ? toneRatio(clamp01((LUMA128[0] * s[0] + LUMA128[1] * s[1] + LUMA128[2] * s[2]) / 128), headroom) : 1;
    const lin = s.map(srgbToLinear);
    for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(255 * clamp01(rho * linearToSrgb(clamp01(M[c][0] * lin[0] + M[c][1] * lin[1] + M[c][2] * lin[2]))));
    out[i * 4 + 3] = 255;
  });
  return out;
}

// ---- the filter ----

// a byte as a table entry every engine reads back as that byte (a floor and a round both give b)
const tb = (b) => (b <= 0 ? 0 : b >= 255 ? 1 : Number(((b + 0.25) / 255).toFixed(4)));
// `discrete`, not `table`: a table of 256 is interpolated, and where an entry of 1 is followed by a lower one a
// float's error put the result just under 255, which WebKit truncates to 254 (3 of 1,024 weights at a plateau's edge)
const table = (bytes) => ({ type: 'discrete', tableValues: bytes.map(tb) });
const rgbTable = (bytes) => { const f = table(bytes); return { funcR: f, funcG: f, funcB: f }; };
// a row's constant, in bytes: TIE is added, so a row that wants -TIE passes its bytes less 2 TIE
const konst = (bytes) => Number(((bytes + TIE) / 255).toFixed(9));
const alphaRow = (r, g, b) => [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, r, g, b, 0, konst(0)];
const colorRows = (m, bytes) => [
  m[0][0], m[0][1], m[0][2], 0, konst(bytes),
  m[1][0], m[1][1], m[1][2], 0, konst(bytes),
  m[2][0], m[2][1], m[2][2], 0, konst(bytes),
  0, 0, 0, 1, 0,
];
const k4 = (bytes, guard = GUARD) => Number((bytes / 255 + guard).toFixed(7));

function buildChain(o, tap) {
  const reg = { x: 0, y: 0, width: o.cols, height: o.rows };
  const SRC = 'SourceGraphic';
  const chain = [];
  const push = (p) => { chain.push({ ...p, ...reg }); return p.result; };
  const K = o.kernel.length;
  const div = o.kernel.reduce((a, b) => a + b, 0);
  const luma = LUMA128.map((v) => v / 128);
  const add = (a, b, result, bytes = 0, kb = 1, guard = GUARD) => push({ type: 'arithmetic', in: a, in2: b, k1: 0, k2: 1, k3: kb, k4: k4(bytes, guard), result });
  // Chrome carries a matrix's result into the next composite unrounded (a table's it rounds): of two matrices
  // summed, the first goes through an identity convolution, which makes it bytes, and the sum's guard is
  // 1/500 of a byte, inside the 1/128 the rows keep from a half, so the second may be bytes or not
  const bytesOf = (ref) => push({ type: 'convolve', in: ref, order: 1, kernelMatrix: [1], divisor: 1, preserveAlpha: 'true', result: `${ref}b` });
  const FINE = 0.002 / 255;

  push({ type: 'matrix', in: SRC, values: alphaRow(...luma), result: 'ya' });
  const layers = [];
  for (let j = 0; j < o.slices; j++) {
    push({ type: 'transfer', in: 'ya', funcA: table(o.splat[j]), result: `a${j}` });
    push({ type: 'composite', in: SRC, in2: `a${j}`, operator: 'in', result: `p${j}` });
    push({ type: 'convolve', in: `p${j}`, order: [K, 1], kernelMatrix: o.kernel, divisor: div, edgeMode: 'none', preserveAlpha: 'false', result: `x${j}` });
    push({ type: 'convolve', in: `x${j}`, order: [1, K], kernelMatrix: o.kernel, divisor: div, edgeMode: 'none', preserveAlpha: 'false', result: `f${j}` });
    push({ type: 'merge', nodes: [SRC, `f${j}`], result: `v${j}` });
    if (j === 0) { layers.push('v0'); continue; }
    push({ type: 'transfer', in: 'ya', funcA: { type: 'linear', slope: o.slices - 1, intercept: Number((-(j - 1) + GUARD).toFixed(7)) }, result: `c${j}` });
    push({ type: 'composite', in: `v${j}`, in2: `c${j}`, operator: 'in', result: `l${j}` });
    layers.push(`l${j}`);
  }
  push({ type: 'merge', nodes: layers, result: 'base' });
  if (tap === 'base') return chain;

  // Display-P3 to sRGB on the source's own bytes
  const g = o.gamut;
  push({ type: 'transfer', in: SRC, ...rgbTable(g.c1), result: 'g1' });
  push({ type: 'transfer', in: SRC, ...rgbTable(g.c2), result: 'g2' });
  push({ type: 'matrix', in: 'g1', values: colorRows(g.lo1, OFF_LO1), result: 'lo1' });
  push({ type: 'matrix', in: 'g2', values: colorRows(g.lo2, OFF_LO2 - 2 * TIE), result: 'lo2' });
  add(bytesOf('lo1'), 'lo2', 'lo', -OFF_LO1 - OFF_LO2, 1, FINE);
  push({ type: 'matrix', in: 'g1', values: colorRows(g.hi1, 0), result: 'hi1' });
  push({ type: 'matrix', in: 'g2', values: colorRows(g.hi2, OFF_HI2 - 2 * TIE), result: 'hi2' });
  add(bytesOf('hi1'), 'hi2', 'hi', -OFF_HI2, 1, FINE);
  push({ type: 'transfer', in: 'lo', ...rgbTable(g.encLo), result: 'elo' });
  push({ type: 'transfer', in: 'hi', ...rgbTable(g.encHi), result: 'ehi' });
  add('elo', 'ehi', 'sg');
  if (tap === 'gamut' || o.headroom === 1) return chain;

  // the gain: rho - 1 in alpha, colour x alpha, a whole-number add
  push({ type: 'matrix', in: 'base', values: alphaRow(...luma), result: 'yb' });
  push({ type: 'transfer', in: 'yb', funcA: table(o.rho), result: 'rm' });
  push({ type: 'composite', in: 'sg', in2: 'rm', operator: 'in', result: 'gs' });
  add('sg', 'gs', 'out', 0, o.headroom - 1);
  return chain;
}

// Compile the filter and the live colour texture it reads.
//   stem        class and property prefix; the inputs are `--{stem}-in-c0` .. (see `inProps`)
//   cols, rows  the image, one registered colour a pixel (gpu-texture.mjs's flood texture, 128 floods a pass)
//   slices      intensity slices of the bilateral filter (6 to 8 is the useful range)
//   plateau, ramp  the range kernel in slice steps: full weight within `plateau`, to 0 over `ramp` more
//   radius, sigma  the spatial kernel: 2 * radius + 1 whole-number taps, each pass one feConvolveMatrix
//   headroom    HDR headroom of the source encoding, a whole number; 1 for Display-P3 without highlights
// Returns { css, svg, html(), inProps, evaluate(colors, { engine }), ... }.
export function compileSpatialGma(stem = 'gm-sgma', opts = {}) {
  const o = resolve(opts);
  const { cols: W, rows: H } = o;
  const count = W * H;
  if (opts.tap && !TAPS.includes(opts.tap)) throw new RangeError(`gamutant/spatial-gma: tap must be one of ${TAPS.join(', ')}, got "${opts.tap}"`);
  const batch = compileGpuColorTexture(`${stem}-in`, {
    count, cols: W, rows: H,
    inputFormat: opts.inputFormat ?? 'color', initialColors: opts.initialColors ?? null, maxChunk: opts.maxChunk ?? 128,
  });
  const chain = buildChain(o, opts.tap);
  const compiled = compileScheduledFilter(`${stem}-k`, chain, {
    attrs: { x: 0, y: 0, width: W, height: H, filterUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' },
    width: W, height: H, colorBuffers: true, dce: true,
  });
  const svg = `<svg class="${stem}-svg" width="0" height="0" aria-hidden="true"><defs>${compiled.defs.join('')}</defs></svg>`;
  const rules = [
    `.${stem}-svg { position: absolute; width: 0; height: 0; pointer-events: none; }`,
    `.${stem} { width: ${W}px; height: ${H}px; filter: ${compiled.filterCss}; transform: translateZ(0); }`,
  ];
  const css = `${batch.css}\n${rules.join('\n')}`;
  const html = (innerHtml = '') => `${svg}<div class="${stem}">${batch.html(innerHtml)}</div>`;
  const settings = { cols: W, rows: H, slices: o.slices, plateau: o.plateau, ramp: o.ramp, radius: o.radius, sigma: o.sigma, headroom: o.headroom };
  return {
    stem, ...settings, count,
    inputFormat: batch.inputFormat,
    inProps: batch.inProps,
    kernel: o.kernel,
    primitives: compiled.primitives,
    inputPrimitives: batch.totalPrimitives,
    filterIds: compiled.ids,
    irStats: compiled.stats,
    filterCss: compiled.filterCss,
    filterBytes: compiled.defs.join('').length,
    svg, css, html,
    evaluate: (colors, more = {}) => evalSpatialGmaJs(colors, { ...settings, tap: opts.tap, ...more }),
    evaluateIdeal: (colors, more = {}) => evalSpatialGmaIdealJs(colors, { ...settings, ...more }),
    globalClip: (colors) => evalGlobalClipJs(colors, { headroom: o.headroom }),
    globalTone: (colors) => evalGlobalToneJs(colors, { headroom: o.headroom }),
  };
}
