
// given, as one SVG filter on the live colour texture of `gpu-batch.mjs` (or on a photo element of that size).
//
// A multiscale retinex (Jobson, Rahman & Woodell, "A Multiscale Retinex for Bridging the Gap Between Color Images
// and the Human Observation of Scenes", IEEE TIP 6(7), 1997) in the log domain, a channel at a time: the light
// multiplies a channel, so in the log it is a constant the surround shares and the difference drops. Its colour
// is then anchored by Shades of Grey (Finlayson & Trezzi, "Shades of Gray and Colour Constancy", CIC 12, 2004:
// the light as the Minkowski p-norm of each channel), taken of the retinex's own output.
//
//   L_i    = log10(linear I_i)                           feComponentTransfer: bytes to 0.01 decade steps
//   S_n,i  = F_n * L_i,  n = fine, medium, coarse        feConvolveMatrix x, y: three log-spaced surrounds
//   d_n,i  = L_i - S_n,i                                 feComposite arithmetic, whole bytes
//   light  = g mean_n mean_i d_n,i                       the multiscale retinex, as lightness: feColorMatrix a scale
//   X_i    = d_c,i + 2 mean_i d_c,i                      the coarse retinex, each channel times its pixel's
//                                                        lightness squared: on a grey, the third power
//   E_i    = (1/p) log F_c * 10^(p X_i),  p = 2          the Minkowski norm, in the coarse surround's window, each
//                                                        channel against its maximum over the image (feMorphology);
//                                                        on a grey that is the paper's p = 6
//   chroma = (d_c,i - E_i) - mean_i (d_c,i - E_i)        the colour restoration: the coarse scale's chromaticity,
//                                                        whose brightest neutral the norm makes grey
//   out_i  = sRGB(mid x 10^(knee(light) + chroma_i))     gain, offset and a shoulder back to display bytes
//
// What was measured on the way (test/retinex-awb-check.mjs, its test 1, prints each: doubles, two ColorChecker
// charts under four casts, the angular error of each pixel against the chart under D65, and how far the neutral
// patches end from grey):
//   - The retinex of each channel at three equal scales cuts the error 50 to 83% and leaves the greys 9.5/255
//     from neutral; with Jobson's restoration factor log(alpha I_i / sum I) on top, 44 to 70% and 36/255: the
//     factor is read from the cast image and brings the cast back. Here the two small scales carry lightness
//     only (they are the patch itself, and grey it) and the colour comes from the coarse one.
//   - That alone leaves the greys 12.7/255 off: a surround of the log is a grey world, and the chart's own
//     mean is warm, so its neutrals turn blue. It is cast-free all the same: the bytes under tungsten are the
//     bytes under D65 (test 3).
//   - Shades of Grey alone (p = 6, one gain a channel) is the best estimate under one light (2 degrees left of
//     20 to 31) and none under two (shade and sun in one image: 12.7 of 12.6 left). As the anchor of the
//     retinex it has no such limit, since the retinex has taken the light's changes out. Taken of d_c as it is,
//     it makes the greys worse (a bright yellow passes for the white in red); times the lightness, a saturated
//     colour's weight falls and the white wins every channel.
//   - A Gaussian surround smears a hard shadow edge: across one the cut is under half (test 1 prints it).
//
// The surround is the same byte in Chrome, WebKit and Firefox, which `feGaussianBlur` is not (three kernels:

// truncates where the other two round: half its bytes one low). Measured on 9,216 bytes a stage, 0 off in all
// three (Chrome 158, WebKit 26.4, Firefox 161; the check's test 6 keeps the page):
//   - the image goes in as 2 n - 0.25 through a 1 x 1 convolution (kernel 2, bias -0.25/255): an engine that
//     rounds a convolution keeps 2 n, one that truncates keeps 2 n - 1;
//   - the blur has taps -k over a divisor 2 S with bias 128/255: round(128 - mean(2 n) / 2) in the first,
//     floor(128 - mean(2 n - 1) / 2) = floor(128 - mean(n) + 1/2) in the second, the same byte. S is odd, so the
//     mean is never a half; `edgeMode="duplicate"` is the same edge in all three.
//   - Chrome is exact to 25 taps and not beyond (33 taps: 701 of 9,216 off), so a wide surround is boxes of at
//     most 25 taps in cascade: two of 17 are a deviation of 6.9 and exact.
//   - a table's result is truncated in Chrome as in WebKit, so the 1 x 1 convolution, not a table, makes the
//     2 n - 1: it is the primitive whose rounding the blur shares.
// That costs a bit: a blur takes 7 bits, so the surround is blurred in two bands (L below and above its
// middle), 253 levels. Everything after it is a 256-entry `discrete` table, a matrix in 1/128ths off the halves,
// a maximum or a whole-number sum, so `evalRetinexAwbJs` is one model for the three engines;
// `evalRetinexAwbIdealJs` is the same in doubles.
//
// The 8-bit floor, apart from the method:
//   - the log is kept in 0.01 decade steps over 2.52 decades: a source byte under 9 is black, and one step is
//     2.4/255 at white, which is how coarse the output's steps are there;
//   - the norm's mean holds 2.4 decades (252 levels) where it spans four: far from a bright neutral it is a
//     level or two and its log comes in steps of 0.15 decades. The estimate is therefore smoothed by the medium
//     surround's kernel, and under half a level it is the same in the three channels (no anchor there, the
//     coarse scale's colour as it is). Without the smoothing the greys were 7.8/255 off and single patches 25
//     from doubles; with it 6.9 and 12.
// SPDX-License-Identifier: MIT

import { srgbToLinear, linearToSrgb } from './common.mjs';
import { compileGpuColorTexture } from './gpu-texture.mjs';
import { compileScheduledFilter } from '../vendor/v05-ir-core.mjs';

const clampByte = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
const rb = (v) => clampByte(Math.round(v));
const GUARD = 0.25 / 255; // on a sum of whole bytes: a truncating engine and a rounding one agree
const FINE = 0.002 / 255; // on a sum one of whose terms is a matrix's result, kept 1/128 from a half (TIE)
const TIE = 39 / 128; // an odd number of 128ths in a matrix row's offset: no result on a half (spatial-gma.mjs)
const LEVELS = 252; // the log's top byte: two bands of 126
const BAND = 126;
const OFFSET = 120; // d_n is kept as d + 120: -1.2 to +1.35 decades at 0.01 a step
const ZERO = 150; // the lightness byte of a pixel that equals its three surrounds, within a half
const LUMA128 = [42, 44, 42]; // the neutral axis the chroma is taken about, in 1/128ths, even
const MAX_TAPS = 25; // Chrome's convolution is exact to here
const Q_LEVELS = 252;

// ---- kernels ----

// Whole taps of a Gaussian with an odd sum of at most 255, in at most 25 taps.
function gaussKernel(sigma) {
  const r = Math.min((MAX_TAPS - 1) / 2, Math.ceil(3 * sigma));
  const shape = []; for (let i = -r; i <= r; i++) shape.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
  for (let amp = 255 / shape.reduce((a, b) => a + b, 0) + 1; amp > 0.5; amp -= 0.01) {
    const k = shape.map((v) => Math.round(amp * v));
    const s = k.reduce((a, b) => a + b, 0);
    if (s > 255 || s % 2 === 0) continue;
    while (k[0] === 0) { k.shift(); k.pop(); }
    return k;
  }
  throw new RangeError(`gamutant/retinex-awb: no kernel for a deviation of ${sigma}`);
}

// The passes of one axis for a surround of deviation `sigma`: one Gaussian up to 4, boxes in cascade above.
export function surroundPasses(sigma) {
  if (!(sigma > 0)) throw new RangeError(`gamutant/retinex-awb: a scale must be positive, got ${sigma}`);
  if (sigma <= 4) return [gaussKernel(sigma)];
  const count = Math.max(2, Math.ceil(12 * sigma * sigma / (MAX_TAPS * MAX_TAPS - 1)));
  let w = 2 * Math.round((Math.sqrt(12 * sigma * sigma / count + 1) - 1) / 2) + 1;
  w = Math.min(MAX_TAPS, Math.max(3, w));
  return Array.from({ length: count }, () => Array(w).fill(1));
}

// The deviation a list of passes has.
export function passesSigma(passes) {
  let v = 0;
  for (const k of passes) { const s = k.reduce((a, b) => a + b, 0); const r = (k.length - 1) / 2; v += k.reduce((a, t, i) => a + t * (i - r) ** 2, 0) / s; }
  return Math.sqrt(v);
}

// ---- tables ----

function resolve({
  cols = 24, rows = 32, scales = [1, 2.5, 7], decades = 2.52, gain = 1.5, mid = 0.1, ceiling = 0.8, knee = 0.25, norm = 2,
} = {}) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) throw new RangeError(`gamutant/retinex-awb: cols and rows must be whole and positive, got ${cols} x ${rows}`);
  if (!Array.isArray(scales) || scales.length !== 3 || !(scales[0] < scales[1] && scales[1] < scales[2])) throw new RangeError(`gamutant/retinex-awb: scales must be three rising deviations (fine, medium, coarse), got ${JSON.stringify(scales)}`);
  if (!(decades >= 1 && decades <= 4)) throw new RangeError(`gamutant/retinex-awb: decades must be 1..4, got ${decades}`);
  if (!(gain >= 0.5 && gain <= 4)) throw new RangeError(`gamutant/retinex-awb: gain must be 0.5..4, got ${gain}`);
  if (!(mid > 0 && mid < 1) || !(ceiling > mid && ceiling <= 1) || !(knee > 0)) throw new RangeError(`gamutant/retinex-awb: need 0 < mid < ceiling <= 1 and knee > 0, got ${mid}, ${ceiling}, ${knee}`);
  if (!(norm >= 1.5 && norm <= 4)) throw new RangeError(`gamutant/retinex-awb: norm must be 1.5..4, got ${norm}`);
  const unit = decades / LEVELS; // decades a byte of the log
  const passes = scales.map(surroundPasses);
  // lightness: each scale's matrix gives (c / 128)(r + g + b); c is even, so the gain is 9 c / 128
  const c = 2 * Math.max(1, Math.round(128 * gain / 18));
  const gEff = 9 * c / 128;
  const zeroSum = 3 * (c / 128) * 3 * OFFSET; // the three matrices' sum where every d is 0
  const K = Math.round(zeroSum - ZERO);
  const K1 = Math.floor(K / 2); const K2 = K - K1;
  const zero = zeroSum - K;
  const log = Array.from({ length: 256 }, (_, t) => (t === 0 ? 0 : Math.max(0, Math.min(LEVELS, Math.round(LEVELS + Math.log10(srgbToLinear(t / 255)) / unit)))));
  // the two bands, negated: n = 127 - band, in 1..127
  const bands = [log.map((l) => 127 - Math.min(l, BAND)), log.map((l) => 127 - Math.max(l - BAND, 0))];
  const h = Math.log10(ceiling);
  const shoulderOf = (ell) => (ell <= h - knee ? ell : h - knee * Math.exp(-(ell - (h - knee)) / knee));
  const shoulder = Array.from({ length: 256 }, (_, i) => rb(255 + shoulderOf(Math.log10(mid) + (i - zero) * unit) / unit));
  const display = Array.from({ length: 256 }, (_, v) => (v === 0 ? 0 : rb(255 * linearToSrgb(10 ** ((v - 255) * unit)))));
  // the anchor: 10^(p (X - max)) in 252 levels from the byte X - max + 255, in two bands; and -log(mean) / p back
  const power = Array.from({ length: 256 }, (_, t) => rb(Q_LEVELS * 10 ** (norm * (t - 255) * 2 * unit)));
  const powerBands = [power.map((q) => 127 - Math.min(q, BAND)), power.map((q) => 127 - Math.max(q - BAND, 0))];
  const estimateOf = (mean) => -Math.log10(Math.max(mean, 0.5) / Q_LEVELS) / norm; // decades under the maximum, positive
  // read from 254 - mean, kept to 126 steps and negated (127 - e): the blur that smooths it takes it as it is
  const estimate = Array.from({ length: 256 }, (_, t) => 127 - Math.min(BAND, rb(estimateOf(Math.max(0, Math.min(Q_LEVELS, 254 - t))) / unit)));
  return { cols, rows, scales, decades, gain, mid, ceiling, knee, norm, unit, passes, c, gEff, K1, K2, zero, log, bands, shoulder, shoulderOf, display, power, powerBands, estimateOf, estimate };
}

// ---- references ----

// One pass of the filter's blur on values in 1..127: round(128 - sum(k v) / S), the edge repeated.
function blurPass(buf, W, H, k, vertical) {
  const r = (k.length - 1) / 2; const S = k.reduce((a, b) => a + b, 0);
  const out = new Int16Array(buf.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let ch = 0; ch < 3; ch++) {
    let sum = 0;
    for (let i = 0; i < k.length; i++) {
      const xx = vertical ? x : Math.min(W - 1, Math.max(0, x + i - r));
      const yy = vertical ? Math.min(H - 1, Math.max(0, y + i - r)) : y;
      sum += k[i] * buf[(yy * W + xx) * 3 + ch];
    }
    out[(y * W + x) * 3 + ch] = Math.floor((2 * (128 * S - sum) + S) / (2 * S)); // S is odd: never a tie
  }
  return out;
}
function surroundBytes(n, W, H, passes) { // n and the result are 127 - band: the passes are even in number
  let v = n;
  for (const k of passes) v = blurPass(v, W, H, k, false);
  for (const k of passes) v = blurPass(v, W, H, k, true);
  return v;
}

const TAPS = ['log', 'surround', 'retinex', 'lightness', 'anchor', 'estimate', 'chroma'];

// The filter, primitive by primitive, every result a byte: the same bytes in the three engines. Returns RGBA
// bytes, row-major. `tap` returns an inner buffer: 'log' (L), 'surround' (254 - S at the coarse scale),
// 'retinex' (d + 120 at the coarse scale), 'lightness' (its byte, grey), 'anchor' (X - its maximum + 255),
// 'estimate' (127 less the decades each channel's norm sits under that maximum, in the log's steps, smoothed),
// 'chroma' (+ 128).
export function evalRetinexAwbJs(colors, opts = {}) {
  const o = resolve(opts);
  const { cols: W, rows: H } = o;
  const N = W * H;
  if (!Array.isArray(colors) || colors.length < N) throw new RangeError(`gamutant/retinex-awb: expected ${N} colours, got ${colors?.length ?? 0}`);
  const L = new Int16Array(N * 3);
  const n = [new Int16Array(N * 3), new Int16Array(N * 3)];
  for (let i = 0; i < N; i++) for (let ch = 0; ch < 3; ch++) {
    const t = colors[i][ch];
    L[i * 3 + ch] = o.log[t]; n[0][i * 3 + ch] = o.bands[0][t]; n[1][i * 3 + ch] = o.bands[1][t];
  }
  const out = new Uint8Array(N * 4);
  const give = (f) => { for (let i = 0; i < N; i++) { for (let ch = 0; ch < 3; ch++) out[i * 4 + ch] = f(i, ch); out[i * 4 + 3] = 255; } return out; };
  if (opts.tap === 'log') return give((i, ch) => L[i * 3 + ch]);
  const d = o.passes.map((passes) => {
    const z = n.map((band) => surroundBytes(band, W, H, passes));
    const sneg = z[0].map((v, j) => clampByte(v + z[1][j])); // 254 - S
    return { sneg, r: sneg.map((v, j) => clampByte(L[j] + v - 254 + OFFSET)) };
  });
  if (opts.tap === 'surround') return give((i, ch) => d[2].sneg[i * 3 + ch]);
  if (opts.tap === 'retinex') return give((i, ch) => d[2].r[i * 3 + ch]);
  const m = d.map(({ r }) => Array.from({ length: N }, (_, i) => rb((o.c / 128) * (r[i * 3] + r[i * 3 + 1] + r[i * 3 + 2]) + TIE)));
  const lam = m[0].map((v, i) => clampByte(m[2][i] + clampByte(v + m[1][i] - o.K1) - o.K2));
  if (opts.tap === 'lightness') return give((i) => lam[i]);
  const r = d[2].r;
  const axisOf = (buf, i) => (LUMA128[0] * buf[i * 3] + LUMA128[1] * buf[i * 3 + 1] + LUMA128[2] * buf[i * 3 + 2]) / 128;
  // the anchor: X = d + 2 axis(d) in 0.02 decade steps, against the mean of its maxima
  const X = new Int16Array(N * 3); const top = [0, 0, 0];
  for (let i = 0; i < N; i++) for (let ch = 0; ch < 3; ch++) { const v = rb(r[i * 3 + ch] / 2 + axisOf(r, i) - 127.5 + TIE); X[i * 3 + ch] = v; if (v > top[ch]) top[ch] = v; }
  const delta = X.map((v, j) => clampByte(v + 255 - top[j % 3])); // each channel against its own maximum
  if (opts.tap === 'anchor') return give((i, ch) => delta[i * 3 + ch]);
  const zq = o.powerBands.map((band) => surroundBytes(delta.map((t) => band[t]), W, H, o.passes[2]));
  // 127 - the estimate, smoothed by the medium surround's kernel: far from a white the mean is a level or two
  // of 252 and its log comes in steps
  const en = surroundBytes(zq[0].map((v, j) => o.estimate[clampByte(v + zq[1][j])]), W, H, o.passes[1]);
  if (opts.tap === 'estimate') return give((i, ch) => en[i * 3 + ch]);
  // chroma of d - E, E = the maximum (0.02 decade steps) less the estimate: three matrices, summed
  const xt = [0, 1, 2].map((ch) => rb(-2 * (top[ch] - axisOf(top, 0)) + 128 + TIE));
  const chroma = (i, ch) => clampByte(clampByte(rb(r[i * 3 + ch] - axisOf(r, i) + 128 + TIE) + xt[ch] - 128) + rb(axisOf(en, i) - en[i * 3 + ch] + 128 + TIE) - 128);
  if (opts.tap === 'chroma') return give(chroma);
  return give((i, ch) => o.display[clampByte(o.shoulder[lam[i]] + chroma(i, ch) - 128)]);
}

// The same algorithm in doubles, no bytes between the steps: what the filter approximates. `restoration`:
// 'anchored' (the filter: colour from the coarse scale, anchored by the norm), 'coarse' (without the anchor),
// 'none' (the multiscale retinex of each channel) or 'jobson' (that, times Jobson's restoration factor read
// from the source image).
export function evalRetinexAwbIdealJs(colors, opts = {}) {
  const o = resolve(opts);
  const { cols: W, rows: H } = o;
  const N = W * H;
  const restoration = opts.restoration ?? 'anchored';
  const lin = colors.map((p) => p.map((v) => srgbToLinear(v / 255)));
  const L = lin.map((p) => p.map((v) => Math.max(-o.decades, Math.log10(Math.max(1e-12, v)))));
  const blur = (buf, k, vertical) => {
    const r = (k.length - 1) / 2; const S = k.reduce((a, b) => a + b, 0);
    return buf.map((_, j) => {
      const x = j % W; const y = (j / W) | 0; const acc = [0, 0, 0];
      for (let i = 0; i < k.length; i++) {
        const xx = vertical ? x : Math.min(W - 1, Math.max(0, x + i - r));
        const yy = vertical ? Math.min(H - 1, Math.max(0, y + i - r)) : y;
        const q = buf[yy * W + xx];
        acc[0] += k[i] * q[0] / S; acc[1] += k[i] * q[1] / S; acc[2] += k[i] * q[2] / S;
      }
      return acc;
    });
  };
  const surround = (buf, passes) => { let s = buf; for (const k of passes) s = blur(s, k, false); for (const k of passes) s = blur(s, k, true); return s; };
  const d = o.passes.map((passes) => { const s = surround(L, passes); return L.map((l, i) => l.map((v, ch) => v - s[i][ch])); });
  const out = new Uint8Array(N * 4);
  const mean3 = (p) => (p[0] + p[1] + p[2]) / 3;
  const axisOf = (p) => (LUMA128[0] * p[0] + LUMA128[1] * p[1] + LUMA128[2] * p[2]) / 128;
  let under = null; // minus each channel's norm, in decades
  if (restoration === 'anchored') {
    const X = d[2].map((p) => p.map((v) => v + 2 * axisOf(p)));
    const top = [0, 1, 2].map((ch) => X.reduce((a, x) => Math.max(a, x[ch]), -Infinity));
    const mean = surround(X.map((x) => x.map((v, ch) => Q_LEVELS * 10 ** (o.norm * (v - top[ch])))), o.passes[2]);
    const est = surround(mean.map((m) => m.map((v) => Math.min(BAND * o.unit, o.estimateOf(v)))), o.passes[1]);
    under = est.map((m) => m.map((v, ch) => v - top[ch]));
  }
  for (let i = 0; i < N; i++) {
    let px;
    if (restoration === 'coarse' || restoration === 'anchored') {
      const light = o.gEff * (mean3(d[0][i]) + mean3(d[1][i]) + mean3(d[2][i])) / 3;
      const dc = under ? d[2][i].map((v, ch) => v + under[i][ch]) : d[2][i];
      const axis = axisOf(dc);
      px = dc.map((v) => o.shoulderOf(Math.log10(o.mid) + light) + v - axis);
    } else {
      const sum = lin[i][0] + lin[i][1] + lin[i][2] + 1e-12;
      px = [0, 1, 2].map((ch) => {
        const msr = (d[0][i][ch] + d[1][i][ch] + d[2][i][ch]) / 3;
        // log(alpha I_i / sum I) with alpha = 125, scaled to 1 at a grey
        const factor = restoration === 'jobson' ? Math.max(0, Math.log10(125 * lin[i][ch] / sum + 1e-12)) / Math.log10(125 / 3) : 1;
        return Math.log10(o.mid) + o.gEff * msr * factor;
      });
    }
    for (let ch = 0; ch < 3; ch++) out[i * 4 + ch] = rb(255 * linearToSrgb(Math.min(1, 10 ** px[ch])));
    out[i * 4 + 3] = 255;
  }
  return out;
}

// Shades of Grey: the light is the Minkowski p-norm of each channel of the image, in linear light, and one
// gain a channel takes it to grey (Finlayson & Trezzi 2004; p = 1 is grey world, p to infinity max-RGB, p = 6
// the paper's best). A reference: one estimate for the image, the brightest channel left as it is.
export function evalShadesOfGrayJs(colors, { p = 6 } = {}) {
  const lin = colors.map((q) => q.map((v) => srgbToLinear(v / 255)));
  const e = [0, 1, 2].map((ch) => (lin.reduce((a, l) => a + l[ch] ** p, 0) / lin.length) ** (1 / p));
  const top = Math.max(...e);
  const out = new Uint8Array(colors.length * 4);
  lin.forEach((l, i) => { for (let ch = 0; ch < 3; ch++) out[i * 4 + ch] = rb(255 * linearToSrgb(Math.min(1, l[ch] * top / Math.max(1e-12, e[ch])))); out[i * 4 + 3] = 255; });
  return out;
}

// ---- the filter ----

// a byte as a table entry every engine reads back as that byte (a floor and a round both give b)
const tb = (b) => (b <= 0 ? 0 : b >= 255 ? 1 : Number(((b + 0.25) / 255).toFixed(4)));
const table = (bytes) => ({ type: 'discrete', tableValues: bytes.map(tb) });
const rgbTable = (bytes) => { const f = table(bytes); return { funcR: f, funcG: f, funcB: f }; };
const konst = (bytes) => Number(((bytes + TIE) / 255).toFixed(9));
const k4 = (bytes, guard) => Number((bytes / 255 + guard).toFixed(7));

function buildChain(o, tap) {
  const reg = { x: 0, y: 0, width: o.cols, height: o.rows };
  const SRC = 'SourceGraphic';
  const chain = [];
  const push = (p) => { chain.push({ ...p, ...reg }); return p.result; };
  const add = (a, b, result, bytes = 0, guard = GUARD) => push({ type: 'arithmetic', in: a, in2: b, k1: 0, k2: 1, k3: 1, k4: k4(bytes, guard), result });
  // 2 v - 0.25: an engine that rounds a convolution keeps 2 v, one that truncates it keeps 2 v - 1
  const doubled = (ref, result) => push({ type: 'convolve', in: ref, order: 1, kernelMatrix: [2], divisor: 1, bias: Number((-0.25 / 255).toFixed(7)), preserveAlpha: 'true', result });
  // round(128 - sum(k v) / S) in both, from what `doubled` left
  const blur = (ref, k, vertical, result) => push({
    type: 'convolve', in: ref, order: vertical ? [1, k.length] : [k.length, 1], kernelMatrix: k.map((v) => -v), divisor: 2 * k.reduce((a, b) => a + b, 0),
    bias: Number((128 / 255).toFixed(7)), edgeMode: 'duplicate', preserveAlpha: 'true', result,
  });
  // Chrome hands an arithmetic sum a matrix's result unrounded: an identity convolution makes it bytes
  const bytesOf = (ref) => push({ type: 'convolve', in: ref, order: 1, kernelMatrix: [1], divisor: 1, preserveAlpha: 'true', result: `${ref}b` });

  push({ type: 'transfer', in: SRC, ...rgbTable(o.log), result: 'L' });
  if (tap === 'log') return chain;
  const first = o.bands.map((bytes, b) => { push({ type: 'transfer', in: SRC, ...rgbTable(bytes), result: `n${b}` }); return doubled(`n${b}`, `e${b}`); });
  const retinex = [];
  for (let s = 0; s < 3; s++) {
    if (tap && tap !== 'lightness' && s < 2) continue; // the other taps read the coarse scale only
    const steps = [...o.passes[s].map((k) => [k, false]), ...o.passes[s].map((k) => [k, true])];
    const z = first.map((e, b) => {
      let ref = e;
      steps.forEach(([k, vertical], j) => {
        if (j > 0) ref = doubled(ref, `q${s}${b}${j}`);
        ref = blur(ref, k, vertical, `z${s}${b}${j}`);
      });
      return ref;
    });
    add(z[0], z[1], `sn${s}`);
    if (tap === 'surround') return chain;
    retinex.push(add('L', `sn${s}`, `r${s}`, OFFSET - 254));
  }
  if (tap === 'retinex') return chain;
  const rc = retinex[retinex.length - 1];
  const axis = LUMA128.map((v) => v / 128);
  const about = (ref, result, sign = 1) => push({ // a buffer's chroma about the neutral axis, + 128
    type: 'matrix', in: ref, result,
    values: [
      sign * (1 - axis[0]), sign * -axis[1], sign * -axis[2], 0, konst(128),
      sign * -axis[0], sign * (1 - axis[1]), sign * -axis[2], 0, konst(128),
      sign * -axis[0], sign * -axis[1], sign * (1 - axis[2]), 0, konst(128),
      0, 0, 0, 1, 0,
    ],
  });
  // The anchor (Shades of Grey on the retinex): X = d + 2 axis(d), halved to 0.02 decade steps; each channel's
  // maximum over the image (feMorphology with the image as its radius); the norm 10^(p (X - max)) through the
  // coarse surround's own passes; its log, as decades under the maximum, smoothed by the medium surround's.
  const anchor = () => {
    const half = axis.map((v) => v); // (d + 2 axis) / 2 = d / 2 + axis
    push({
      type: 'matrix', in: rc, result: 'xm',
      values: [
        0.5 + half[0], half[1], half[2], 0, konst(-127.5),
        half[0], 0.5 + half[1], half[2], 0, konst(-127.5),
        half[0], half[1], 0.5 + half[2], 0, konst(-127.5),
        0, 0, 0, 1, 0,
      ],
    });
    const xb = bytesOf('xm');
    push({ type: 'morphology', in: xb, operator: 'dilate', radius: [o.cols, o.rows], result: 'top' });
    push({ type: 'matrix', in: 'top', values: [-1, 0, 0, 0, konst(255), 0, -1, 0, 0, konst(255), 0, 0, -1, 0, konst(255), 0, 0, 0, 1, 0], result: 'ni' });
    add(xb, 'ni', 'dl', 0, FINE);
    if (tap === 'anchor') return;
    const zq = o.powerBands.map((bytes, b) => {
      push({ type: 'transfer', in: 'dl', ...rgbTable(bytes), result: `pn${b}` });
      let ref = doubled(`pn${b}`, `pe${b}`);
      const steps = [...o.passes[2].map((k) => [k, false]), ...o.passes[2].map((k) => [k, true])];
      steps.forEach(([k, vertical], j) => {
        if (j > 0) ref = doubled(ref, `pq${b}${j}`);
        ref = blur(ref, k, vertical, `pz${b}${j}`);
      });
      return ref;
    });
    add(zq[0], zq[1], 'qn');
    push({ type: 'transfer', in: 'qn', ...rgbTable(o.estimate), result: 'et' });
    let ref = 'et';
    [...o.passes[1].map((k) => [k, false]), ...o.passes[1].map((k) => [k, true])].forEach(([k, vertical], j, all) => {
      ref = blur(doubled(ref, `eq${j}`), k, vertical, j === all.length - 1 ? 'en' : `ez${j}`);
    });
  };
  if (tap === 'anchor' || tap === 'estimate') { anchor(); return chain; }
  const chroma = () => {
    anchor();
    // the maxima's own chroma, twice (their steps are 0.02 decades) and negated
    push({
      type: 'matrix', in: 'top', result: 'xt',
      values: [
        -2 * (1 - axis[0]), 2 * axis[1], 2 * axis[2], 0, konst(128),
        2 * axis[0], -2 * (1 - axis[1]), 2 * axis[2], 0, konst(128),
        2 * axis[0], 2 * axis[1], -2 * (1 - axis[2]), 0, konst(128),
        0, 0, 0, 1, 0,
      ],
    });
    const xtb = bytesOf('xt');
    about('en', 'xe', -1); // `en` is 127 less the estimate
    add(bytesOf(about(rc, 'xr')), xtb, 'xa', -128);
    add('xa', 'xe', 'x', -128, FINE);
  };
  if (tap === 'chroma') { chroma(); return chain; }
  const g = o.c / 128;
  const m = retinex.map((ref, s) => push({ type: 'matrix', in: ref, values: [g, g, g, 0, konst(0), g, g, g, 0, konst(0), g, g, g, 0, konst(0), 0, 0, 0, 1, 0], result: `m${s}` }));
  add(bytesOf(m[0]), m[1], 'a', -o.K1, FINE);
  add(bytesOf(m[2]), 'a', 'lam', -o.K2, FINE);
  if (tap === 'lightness') return chain;
  push({ type: 'transfer', in: 'lam', ...rgbTable(o.shoulder), result: 'y' });
  chroma();
  add('y', 'x', 'v', -128, FINE);
  push({ type: 'transfer', in: 'v', ...rgbTable(o.display), result: 'out' });
  return chain;
}

// Compile the filter and the live colour texture it reads.
//   stem        class and property prefix; the inputs are `--{stem}-in-c0` .. (see `inProps`)
//   cols, rows  the image, one registered colour a pixel (gpu-texture.mjs's flood texture, 128 floods a pass)
//   scales      the three surrounds' deviations in pixels, rising: fine, medium, coarse. The coarse one is the
//               colour's: it has to span enough of the scene to average to grey, and the light has to change
//               more slowly than it. Up to 4 a scale is one Gaussian an axis; above, boxes of at most 25 taps.
//   decades     the range of the log below white (bytes under it are black); a step is decades / 252
//   gain        the retinex's gain on lightness (kept as 9 c / 128, c even)
//   mid         the linear display level of a pixel that equals its three surrounds
//   ceiling, knee  the shoulder: lightness approaches `ceiling` (linear) over `knee` decades, and stays under it
//   norm        the anchor's Minkowski p (1.5 to 4)
// `html()` is the texture under the filter; `html('', { toggle: true })` puts a checkbox before it that turns
// the filter off when unchecked (no script: `:not(:checked) ~`). The class `{stem}` on an `<img>` of
// cols x rows pixels filters a photo the same way.
// Returns { css, svg, html(), inProps, evaluate(colors), evaluateIdeal(colors), ... }.
export function compileRetinexAwb(stem = 'gm-rtx', opts = {}) {
  const o = resolve(opts);
  const { cols: W, rows: H } = o;
  const count = W * H;
  if (opts.tap && !TAPS.includes(opts.tap)) throw new RangeError(`gamutant/retinex-awb: tap must be one of ${TAPS.join(', ')}, got "${opts.tap}"`);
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
    `.${stem} { display: block; width: ${W}px; height: ${H}px; filter: ${compiled.filterCss}; transform: translateZ(0); }`,
    `.${stem}-on:not(:checked) ~ .${stem} { filter: none; }`,
  ];
  const css = `${batch.css}\n${rules.join('\n')}`;
  const html = (innerHtml = '', { toggle = false } = {}) => `${svg}${toggle ? `<input type="checkbox" class="${stem}-on" checked aria-label="white balance">` : ''}<div class="${stem}">${batch.html(innerHtml)}</div>`;
  const settings = { cols: W, rows: H, scales: o.scales, decades: o.decades, gain: o.gain, mid: o.mid, ceiling: o.ceiling, knee: o.knee, norm: o.norm };
  return {
    stem, ...settings, count,
    gainKept: o.gEff, unit: o.unit,
    inputFormat: batch.inputFormat,
    inProps: batch.inProps,
    passes: o.passes,
    sigmas: o.passes.map(passesSigma),
    primitives: compiled.primitives,
    inputPrimitives: batch.totalPrimitives,
    filterIds: compiled.ids,
    irStats: compiled.stats,
    filterCss: compiled.filterCss,
    filterBytes: compiled.defs.join('').length,
    svg, css, html,
    evaluate: (colors, more = {}) => evalRetinexAwbJs(colors, { ...settings, tap: opts.tap, ...more }),
    evaluateIdeal: (colors, more = {}) => evalRetinexAwbIdealJs(colors, { ...settings, ...more }),
  };
}
