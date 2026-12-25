// Typed Color-Math DAG Bundle for `analysis` (`modules/dag/bundles/analysis.mjs`):
// All 6 analysis parts authored once as typed SSA DAGs and lowered mechanically to:
//   1. Pure-CSS class rules (`lowerClass`, 0 `@function`, 0 `var(--typed-color, 0)`, 34 `@property`)
//   2. Native Chrome `@function` bundle (`lowerFn`, depth-indexed pool -> 0 Blink hash-order cycles)
//   3. Pure-JS static-fold evaluator (`evalDag`)
//
// Parts:
//   1. `minde-3d`       — three evaluations in weighted OKLab (all 5 `--gamut-target` gamuts)
//   2. `ciede2000-fit`  — six CIEDE2000 evaluations on one RGB cube face with an in-gamut shortcut
//   3. `cam16-fit`      — four CAM16-UCS evaluations with an in-gamut shortcut
//   4. `paint-unmix`    — Closed-form Cramer's rule 4-pigment Kubelka-Munk inverse paint unmixer
//   5. `color-extract`  — Shared-exponent RGBE + exact 8-bit sRGB channel extractor (two color registers)
//   6. `delta-e`        — Sharma (2005) CIEDE2000, OKLab ΔE, CIE76 (`--gamut--rb-d` readout register)
// SPDX-License-Identifier: MIT

import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { Dag } from '../ir.mjs';
import { rgbFace, axes, normalEquations, faceRows, faceMoves } from '../face-solver.mjs';
import { buildMinde3dDag } from '../minde-3d.mjs';
import { sharedBankSlots } from '../../bundle-abi.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass, hueFlag, repairGray } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { evalDag } from '../eval-js.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from '../../cam16-fit-hw.mjs';
import { IF_SUPPORTS, NOT_IF_SUPPORTS, SEED, APPLE_SYSTEM_FONT } from '../../common.mjs';
import { formatBitReadbackCss, emitBitReadback, readbackSource, readbackFunctions } from '../../metrics.mjs';
import FACE_COEFFICIENTS from '../../../cam16-face.json' with { type: 'json' };

export const ANALYSIS_PARTS = [
  'minde-3d',
  'ciede2000-fit',
  'cam16-fit',
  'paint-unmix',
  'color-extract',
  'delta-e',
];

const GMA_TARGETS = ['srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb'];
const GMA_PARTS = new Set(['minde-3d', 'ciede2000-fit', 'cam16-fit']);
const BANK_O_PARTS = new Set(['minde-3d', 'ciede2000-fit', 'cam16-fit', 'paint-unmix']);

// ---- Shared GMA Target & CNL (Coordinate-Newton / Line-Search) DAG Helpers ----

function addGmaTarget(d) {
  return d.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true, syntax: GMA_TARGET_ENUM });
}

// ---- Part 1: minde-3d (three weighted OKLab evaluations on one RGB face) ----
export { buildMinde3dDag };

// ---- Shared 0-hop sparse excess seed helper ----

// Sparse factored bare-RGB excess polynomial seed (0 extra hops, strictly 0 inside [0, 1]^3):
// Uses min(0, x) (negated weights) instead of max(0, -1*x) and factors shared clamps to cut calc() AST size.
function sparseExcessSeedLane(d, row, chIdx) {
  const RGB = ['r', 'g', 'b'];
  const bound = (x) => d.clamp(0, x, 1);
  const lo = (x) => d.min(0, x);
  const hi = (x) => d.max(0, d.sub(x, 1));
  const mr = lo('r'), mg = lo('g'), mb = lo('b');
  const hr = hi('r'), hg = hi('g'), hb = hi('b');
  const cr = bound('r'), cg = bound('g'), cb = bound('b');
  const lin = (pairs, negate = false) => {
    const ts = [];
    for (const [idx, expr] of pairs) {
      const w = row[idx];
      if (!w) continue;
      const v = negate ? -w : w;
      ts.push(expr === null ? d.num(v, 4) : d.mul(d.num(v, 4), expr));
    }
    return ts.length === 0 ? null : ts.length === 1 ? ts[0] : d.add(...ts);
  };
  const pairClamp = (iLin, cLin, iSec, cSec, neg) => {
    const w1 = row[iLin], w2 = row[iSec];
    if (!w1 && !w2) return null;
    const s = neg ? -1 : 1;
    if (!w2) return d.mul(d.num(s * w1, 4), cLin);
    if (!w1) return d.mul(d.num(s * w2, 4), cLin, cSec);
    return d.mul(cLin, d.add(d.num(s * w1, 4), d.mul(d.num(s * w2, 4), cSec)));
  };
  const lowGroup = (fac, i0, iA, cA, iB, cB, iSec, quadPairs, hiPairs) => {
    const ts = [];
    if (row[i0]) ts.push(d.num(-row[i0], 4));
    const pA = pairClamp(iA, cA, iSec, cB, true);
    if (pA) ts.push(pA);
    if (row[iB]) ts.push(d.mul(d.num(-row[iB], 4), cB));
    for (const [idx, expr] of quadPairs) if (row[idx]) ts.push(d.mul(d.num(row[idx], 4), expr));
    for (const [idx, expr] of hiPairs) if (row[idx]) ts.push(d.mul(d.num(-row[idx], 4), expr));
    return ts.length === 0 ? null : d.mul(fac, ts.length === 1 ? ts[0] : d.add(...ts));
  };
  const terms = [bound(RGB[chIdx])];
  const gR = lowGroup(mr, 0, 6, cg, 7, cb, 30, [[18, mr], [21, mg], [22, mb]], [[24, hg], [25, hb]]);
  const gG = lowGroup(mg, 1, 8, cr, 9, cb, 31, [[19, mg], [23, mb]], [[26, hr], [27, hb]]);
  const gB = lowGroup(mb, 2, 10, cr, 11, cg, 32, [[20, mb]], [[28, hr], [29, hg]]);
  if (gR) terms.push(gR);
  if (gG) terms.push(gG);
  if (gB) terms.push(gB);
  for (const [fac, body] of [
    [hr, lin([[3, null], [12, cg], [13, cb]])],
    [hg, lin([[4, null], [14, cr], [15, cb]])],
    [hb, lin([[5, null], [16, cr], [17, cg]])],
  ]) {
    if (body !== null) terms.push(d.mul(fac, body));
  }
  return bound(terms.length === 1 ? terms[0] : d.add(...terms));
}

// ---- Part 2: ciede2000-fit (three exact CIEDE2000 evaluations on one RGB face from a 24-term 0-hop sparse seed) ----

const C2K_FACE_COEFF = [
  [-0.3633, -0.2897, 0, 0, 1.797, 0.1737, 0, 0, 0, 0, 0, 0.964, 0, 0, 0, 0, 0, 0, 0, 0, 0.4778, 0, -1.48, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1.322],
  [0.1271, 0.49, 0, 1.102, 0, -0.3602, -0.1711, 0, 0, 0, 0.9073, 0, -2.73, 0, 0, 0, 0, 0, 0, -2.601, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1.055],
  [-0.3429, 0, 0.3055, -0.1416, 0, 0, 0.6884, -0.4459, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -0.05327, 0, 0, 0, -0.8765, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
];

export function buildCiede2000FitDag({
  h = 0.006, half = 0.03, lift = 0.025, base = 0.01, bias = 50,
  weights = [1.5, 1, 4, 1, 1.5, 1],
  scale = 1,
  coeff = C2K_FACE_COEFF,
  asFunction = false,
  project,
} = {}) {
  const d = new Dag('ciede2000-fit');
  d.sharePow = true;
  const lIn = d.input('--gamut-c2k-l', { kind: 'num', defaultVal: 55 });
  const cIn = d.input('--gamut-c2k-c', { kind: 'num', defaultVal: 110 });
  const hIn = d.input('--gamut-c2k-h', { kind: 'num', defaultVal: 40 });
  const lchFallback = d.color('lch', [lIn, cIn, hIn], 1);
  const rawIn = d.input('--gamut-in', { kind: 'color', fallback: lchFallback, noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true, space: 'xyz' });
  const tgt = addGmaTarget(d);
  const { clipTgt, encoded, guard } = rgbFace(d, tgt);

  // Angles are plain radians: an angle unit in a relative color of an unresolved color crashes Chrome 159's tab

  const RGB = ['r', 'g', 'b'], empty = [null, null, null];
  const rgb = (c, chs, al = 1) => d.rel(c, tgt, chs, al);
  const lab = (c, chs, al = 1) => d.rel(c, 'lab', chs, al);
  const mix = (a, b) => d.mix('lab', a, b), both = (a, b) => d.mix(tgt, a, b);
  const bound = (x) => d.clamp(0, x, 1);
  const on = (lane, v) => empty.with(lane, v);
  const sq = d.add(d.mul(d.sub('l', 50), d.sub('l', 50)), d.mul('a', 'a'), d.mul('b', 'b'));

  // The weights of DeltaE00 at a mean point in lch: c is ten times the mean chroma
  const PI180 = d.num(Math.PI / 180, 6), PI90 = d.num(Math.PI / 90, 6), PI60 = d.num(Math.PI / 60, 6), PI45 = d.num(Math.PI / 45, 6);
  const PI30 = d.num(Math.PI / 30, 6), PI6 = d.num(Math.PI / 6, 6), PI3 = d.num(Math.PI / 3, 6), PI35 = d.num(0.35 * Math.PI, 6);
  const T = d.add(
    1,
    d.mul(-0.17, d.cos(d.sub(d.mul(PI180, 'h'), PI6))),
    d.mul(0.24, d.cos(d.mul(PI90, 'h'))),
    d.mul(0.32, d.cos(d.add(d.mul(PI60, 'h'), PI30))),
    d.mul(-0.2, d.cos(d.sub(d.mul(PI45, 'h'), PI35))),
  );
  const SH = d.add(1, d.mul(0.0015, d.max(0, 'c'), T));
  const hm275 = d.sub('h', 275);
  const rtAl = d.sub(1, d.div(
    d.sin(d.mul(PI3, d.exp(d.mul(d.num(-0.0016, 4), hm275, hm275)))),
    d.sqrt(d.add(1, d.pow(d.div(250, d.max(0.01, 'c')), 7))),
  ));
  const lm50 = d.sub('l', 50);
  const SL = d.add(1, d.div(d.mul(0.015, d.pow(lm50, 2)), d.hypot(d.num(4.472136, 7), lm50)));

  // Test the encoded input against its clip. Both sides agree inside the cube and the outside path reuses e0.
  const first = encoded(inSafe);

  // The source, once: L, ten times the primed a and b (a' = (1 + G) a), and (1 + G) / 2 in alpha.
  // Round alpha to 0.01 so Firefox's 2-decimal registered-color alpha serialization matches p1.a on in-gamut inputs.
  const gAl = d.round(d.sub(0.75, d.div(0.25, d.sqrt(d.add(1, d.pow(d.div(25, d.max(0.001, d.hypot('a', 'b'))), 7))))), 0.01);
  const sg0Lab = lab(first, ['l', 'a', 'b'], gAl);
  const primed = (L) => [L, d.add(d.mul(20, 'alpha', 'a'), 0.005), d.mul(10, 'b')];
  const p1 = d.pin(lab(sg0Lab, primed('l'), 'alpha'), { name: 'p1', reason: 'c2k-src' });
  const sg0 = lab(p1, empty, 'alpha');

  // The primed point, and its mean with the source by the shorter hue: l carries a quarter of the source's hue.
  const p2Of = (e, opaque = false) => (opaque
    ? lab(d.mix('lab', e, sg0), [null, d.add(d.mul(d.sub(d.mul(40, 'alpha'), 20), 'a'), 0.005), d.mul(10, 'b')])
    : lab(d.mix('lab', lab(e, ['l', 'a', 'b'], null), sg0), primed(null)));
  const srcLch = d.rel(p1, 'lch', [d.mul(0.25, 'h'), 'c', 'h'], 1);
  const c1p = lab(p1, on(2, d.mul(0.1, d.hypot('a', 'b'))), null);
  const meanOf = (e, opaque = false) => d.mix('lch', p2Of(e, opaque), srcLch, { hue: 'shorter' });

  // A Euclidean residual for DeltaE00. Write the chroma and hue terms as (C - R H, sqrt(1 - R²) H)
  // so their squared norm already includes the rotation term.
  const residual = (e, { negate = false, opaque = false } = {}) => {
    const light = lab(d.mix('lab', lab(e, on(0, 'l')), lab(p1, ['l', 'l', null])), on(0, d.add(50, d.div(d.sub('l', 'a'), SL))), null);
    const m = meanOf(e, opaque);
    const sine = d.sin(d.mul(PI180, d.sub('h', d.mul(4, 'l'))));
    const polar = d.rel(m, 'lch', [
      d.add(50, d.div(d.mul(50, sine), SH)), d.mul(0.1, 'c'), 0,
    ], rtAl);
    const partial = d.mix('lab', polar, c1p);
    const C = d.div(d.sub('a', d.mul(2, 'b')), d.add(1, d.mul(0.045, d.max(0, 'a'))));
    const H = d.mul(0.04, d.sub('l', 50), d.sqrt(d.max(0, d.mul('b', d.sub('a', 'b')))));
    const terms = lab(partial, [null, C, H], 'alpha');
    const rotA = d.sub('a', d.mul(d.sub(1, 'alpha'), 'b'));
    const rotB = d.mul('b', d.sqrt(d.mul('alpha', d.sub(2, 'alpha'))));
    return lab(
      d.mix('lab', terms, light),
      negate ? [d.sub(100, 'l'), d.sub(d.mul(d.sub(1, 'alpha'), 'b'), 'a'), d.neg(rotB)] : ['l', rotA, rotB],
      1,
    );
  };

  if (project) {
    const inLab = lab(p1, ['l', d.div(d.sub('a', 0.005), d.mul(20, d.max(0.5, 'alpha'))), d.mul(0.1, 'b')], 'alpha');
    return project({ d, tgt, rawIn, input: inLab, clip: clipTgt, residual, sq, shared: [rtAl] });
  }

  // Keep every saved intermediate that does not read rtAl or sq behind the in-gamut shortcut.
  const saved = [p1];
  const pin = (expr, name, needsGuard = true, extra = {}) => {
    const result = d.pin(expr, { name, reason: 'face-' + name, ...extra });
    if (needsGuard) saved.push(result);
    return result;
  };

  // Pick one face of the target RGB cube by weighted overflow and warm-start the two free channels
  // with a 0-hop sparse bare-RGB polynomial seed (0 decode/sqrt in FD; 2-sqrt quadratic update via faceMoves).
  const high = (x) => d.max(0, d.sub(x, 1));
  const overflow = rgb(first, RGB.map((x, i) => {
    const neg = d.pow(d.min(0, x), 2);
    const lo = weights[i] === 1 ? neg : d.mul(weights[i], neg);
    const pos = high(x);
    const hi = weights[i + 3] === 1 ? pos : d.mul(weights[i + 3], pos);
    return d.sub(hi, lo);
  }));
  const win = RGB.map(x => d.pos(d.sub(d.abs(x), d.max(...RGB.filter(y => y !== x).map(y => d.abs(y))))));
  const mask = rgb(overflow, RGB.map((x, i) => d.mul(d.sign(x), win[i])));
  const code = rgb(mask, RGB.map((x, i) => {
    const others = RGB.filter((_, j) => j !== i).map((y) => d.abs(y));
    return lift ? d.add(x, d.mul(lift, d.add(...others))) : x;
  }), d.add(0.5, d.mul(0.25, d.sub(d.abs('b'), d.abs('r')))));
  const twice = RGB.map((x) => bound(d.mul(2, x)));
  const seed = pin(rgb(both(rgb(first, RGB.map((_, i) => sparseExcessSeedLane(d, coeff[i], i)), null), code), twice, 'alpha'), 'seed', true);
  const { red, blue, fr, fb, columns } = axes(d);

  // Single exact coupled CIEDE2000 Gauss-Newton pass directly in encoded RGB; faceMoves recovers (x + half)².
  const hn = Array.isArray(h) ? h.at(-1) : h;
  const sc = Array.isArray(scale) ? scale.at(-1) : scale;
  const w = pin(residual(seed, { negate: true }), 'w0', false);
  const [A, B] = columns(hn, (channels, i) => {
    const p = rgb(seed, channels);
    const r = residual(asFunction ? pin(p, 'p0' + i, true) : p, { opaque: true });
    return pin(mix(w, r), 'j0' + i, false);
  });
  const { gram, rhs } = normalEquations(d, { lab, mix, on, pin, A, B, w, sq, scale: sc, residualScale: base, n: 0, coupled: true });
  const rows = faceRows(d, { lab, rgb, mix, on, pin, gram, rhs, point: seed, red, blue, half, step: hn / 4, n: 0, inline: false, coupled: true });
  const moves = faceMoves(d, { lab, mix, rgb, on, rows, h: hn, half, coupled: true, bias, centered: true });
  const move = rgb(both(both(...moves), rgb(seed, empty, 'alpha')), [d.mul('r', fr), d.add(d.mul(red, 'r'), d.mul(blue, 'b')), d.mul('b', fb)], 'alpha');
  const point = rgb(both(rgb(seed, RGB, null), move), twice, 1);

  // Build both sides of the in-gamut equality from inSafe so WebKit matches inside the cube.
  guard(first, inSafe, point, [...saved, rtAl, sq]);
  d.output('--gamut-out', d.keepAlpha(point, rawIn, { space: tgt }));
  return d;
}

// ---- Part 3: cam16-fit (four CAM16-UCS evaluations outside the target) ----

const M16 = [
  [0.401288, 0.650173, -0.051461],
  [-0.250268, 1.204414, 0.045854],
  [-0.002079, 0.048952, 0.953127],
];
const WP16 = [95.047, 100, 108.883];
const yFromL16 = (l) => { const f = (l + 16) / 116; return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27)); };
const LA16 = (200 / Math.PI) * yFromL16(50) / 100;
const W16 = M16.map((r) => r[0] * WP16[0] + r[1] * WP16[1] + r[2] * WP16[2]);
const D_AD = Math.min(1, Math.max(0, 1 - Math.exp((-LA16 - 42) / 92) / 3.6));
const RGB_D = W16.map((w) => D_AD * (100 / w) + 1 - D_AD);
const K4_16 = (1 / (5 * LA16 + 1)) ** 4;
const FL16 = K4_16 * LA16 + 0.1 * (1 - K4_16) ** 2 * Math.cbrt(5 * LA16);
const NC16 = yFromL16(50) / 100;
const CZ16 = 0.69 * (1.48 + Math.sqrt(NC16));
const NBB16 = 0.725 / NC16 ** 0.2;
const RGB_AW = W16.map((w, i) => { const f = (FL16 * RGB_D[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
const AWN16 = 2 * RGB_AW[0] + RGB_AW[1] + 0.05 * RGB_AW[2];
const P1K16 = (50000 / 13) * NBB16;
const K73_16 = (1.64 - 0.29 ** NC16) ** 0.73;
const FL25_16 = Math.pow(FL16, 0.25);
const M16_AD = M16.map((r, i) => r.map((v) => v * RGB_D[i] * FL16 * 100));

// Sparse 28-term 0-hop bare-RGB excess warm-start for CAM16-UCS (zero decode in FD, 2-sqrt quadratic step).
// Trained on independent 3,000-color split (seed 1987074713) + multi-gamut anchors; half=0.02 stays exact in Firefox 0.001 color-mix alpha.
const CAM16_FACE_COEFF = [
  [0, -0.3861, 0.143, -0.5197, 0, 1.697, 0, 0, 0.4208, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [-0.09331, 0, 0.1802, 0, 0, 1.106, 0, 0.2518, 0, 1.331, 0, 0, -0.6324, 0, 0, 0, 0, 0, 0.2537, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -0.2443, -2.656, 0],
  [-0.3288, -0.385, 0.1201, -0.3828, -3.012, 1.559, 0.7526, -0.5121, 0.6015, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.2739, 0.6345, -1.441, 0, -0.7129, 0, 0, 0, 0, 0, 0, 0, 0, -0.8786, 0],
];

export function buildCam16FitDag({ coeff = CAM16_FACE_COEFF, half = 0.02, h = 0.006, damp = 0, asFunction = false } = {}) {
  const d = new Dag('cam16-fit');
  d.sharePow = true; // a pow() of the channels, read three times, is written once
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'transparent', noneSafe: false, symbolic: true });
  const guarded = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true, space: 'xyz' });
  // Keep the cone response on XYZ directly. Sharing a function local
  // for both conversions shifts two Chrome finite differences.
  const inSafe = asFunction ? d.mix('xyz-d65', d.rel(guarded, 'xyz-d65', ['x', 'y', 'z'], 1),
    d.rel(rawIn, 'oklab', ['l', 'a', 'b'], 1), { pB: 0 }) : guarded;
  const tgt = addGmaTarget(d);
  const { encoded, guard } = rgbFace(d, tgt);
  const XYZ = 'xyz-d65', RGB = ['r', 'g', 'b'], V = ['x', 'y', 'z'];
  const xyz = (c, chs, al = 1) => d.rel(c, XYZ, chs, al);
  const on = (lane, v) => [0, 1, 2].map((i) => (i === lane ? v : null));
  const sq = d.add(d.mul('x', 'x'), d.mul('y', 'y'), d.mul('z', 'z'));

  // CAM16-UCS as [J', a', b']. Each cone row is divided by its largest coefficient and the scale goes into
  // the response's constant; the response leaves out its 400. Then lightness travels in alpha (a third of it, so a white
  // three times over still fits), where it needs no floor, beside [the adapted sum, a, b].
  const piv = M16_AD.map((r) => Math.max(...r));
  const X3 = (400 * 3.05 / AWN16) ** CZ16; // J / 100 for an alpha of one
  const cc = (0.0228 * FL25_16 * K73_16 * Math.sqrt(X3)) ** (1 / 0.9) * P1K16 * 0.25 / 9; // a and b are nine times their size, which the radius divides back out
  const lightness = d.pow(d.div(d.max(1e-9, d.sub(d.add(d.mul(2, 'x'), 'y', d.mul(0.05, 'z')), d.num(0.305 / 400, 5))), 3.05), d.num(CZ16, 5));
  const j = 250 / 170;
  const ucs = (src, { negate = false } = {}) => {
    const cones = d.mat3(src, M16_AD.map((r, i) => r.map((v) => (v === piv[i] ? 1 : v / piv[i]))), { space: XYZ, alpha: 'alpha', minSf: 5 });
    const resp = xyz(cones, V.map((c, i) => d.div(c, d.add(d.abs(c),
      d.mul(d.num(27.13 * piv[i] ** -0.42, 5), d.pow(d.abs(c), d.num(0.58, 2))), 1e-30))), 'alpha');
    const opp = xyz(resp, [
      d.add('x', 'y', d.mul(1.05, 'z'), d.num(0.305 / 400, 5)),
      d.add(d.sub(d.mul(9, 'x'), d.mul(d.num(108 / 11, 7), 'y')), d.mul(d.num(9 / 11, 7), 'z')),
      d.sub(d.add('x', 'y'), d.mul(2, 'z')),
    ], lightness);
    // Only the divisor needs the neutral-axis floor. Use the true
    // radius in the eccentricity term so a neutral has zero radius.
    const rad = d.hypot(1e-8, 'y', 'z');
    const ecc = d.add(d.sub(d.mul(d.num(cc * Math.cos(2), 5), 'y'), d.mul(d.num(cc * Math.sin(2), 5), 'z')), d.mul(d.num(cc * 3.8, 5), d.hypot('y', 'z')));
    // Scale all three axes by 64 * 0.0228 to preserve small differences in stored colors.
    const M = d.log(d.add(1, d.mul(d.pow(d.max(1e-12, d.div(ecc, d.max(1e-9, 'x'))), d.num(0.9, 2)), d.sqrt('alpha'))));
    // 1.7 J / (1 + 0.007 J) scaled by 364.8 / (250/170) stays in [0, 1] through J = 100.
    // Pass `alpha` (already clamped to [0, 1] at Hop 3) through Hop 4 untouched and fold the rational into Hop 5 (-4 calc()s, -4 muls).
    const polar = xyz(opp, [d.div(d.mul(M, 64), rad), 'y', 'z'], 'alpha');
    const jScale = d.num(364.8 / (0.7 * j), 5);
    const jOff = d.num(1 / (0.7 * X3), 5);
    const jOut = d.div(d.mul(negate ? d.num(-364.8 / (0.7 * j), 5) : jScale, 'alpha'), d.add(jOff, 'alpha'));
    return xyz(polar, negate
      ? [jOut, d.mul(-1, 'x', 'y'), d.mul(-1, 'x', 'z')]
      : [jOut, d.mul('x', 'y'), d.mul('x', 'z')]);
  };

  const clip = c => d.clamp(0, c, 1);
  const rgb = (c, channels, al = 1) => d.rel(c, tgt, channels, al);
  const empty = [null, null, null];
  // Test the encoded input against its clip. Both sides agree inside
  // the cube and the outside path reuses the unclipped coordinates.
  const e0 = encoded(inSafe);
  const target = d.pin(ucs(e0), { name: 'ut', reason: 'target-ucs' });

  // Encode the fixed channel as 1/4, 1/2 or 3/4 in alpha using weights [0.45, 0.45, 1, 0.5, 0.8, 0.2]
  // directly in `code` (no extra `mask` hop). Adding signed mask before clipping holds it at 0 or 1.
  const low = x => d.pow(d.min(0, x), 2), high = x => d.max(0, d.sub(x, 1));
  const wLo = [0.45, 0.45, 1], wHi = [0.5, 0.8, 0.2];
  const overflow = rgb(e0, RGB.map((x, i) => d.sub(d.mul(wHi[i], high(x)), wLo[i] === 1 ? low(x) : d.mul(wLo[i], low(x)))));
  const win = RGB.map(x => d.pos(d.sub(d.abs(x), d.max(...RGB.filter(y => y !== x).map(y => d.abs(y))))));
  const mask = rgb(overflow, RGB.map((x, i) => d.mul(d.sign(x), win[i])));
  const code = rgb(mask, RGB, d.add(0.5, d.mul(0.25, d.sub(d.abs('b'), d.abs('r')))));

  // Warm-start directly in encoded target RGB (0 decode/sqrt in FD); recover final step in (x + half)².
  const twice = RGB.map(x => clip(d.mul(2, x)));
  const seed = d.pin(rgb(d.mix(tgt, rgb(e0, RGB.map((_, i) => sparseExcessSeedLane(d, coeff[i], i)), null), code), twice, 'alpha'),
    { name: 'seed', reason: 'face-start' });

  // Two finite differences along the active face axes directly in encoded target RGB.
  const { red, blue, fr: freeR, fb: freeB, columns } = axes(d);
  const at = d.pin(ucs(seed, { negate: true }), { name: 'us', reason: 'negative-start-ucs' });
  const diff = (c, name) => d.pin(d.mix(XYZ, c, at), { name, reason: 'face-difference' });
  const D = diff(target, 'res');
  const [A, B] = columns(h, (channels, i) => diff(ucs(rgb(seed, channels)), i ? 'db' : 'da'));

  // The squared norms of A, B and their midpoint give A.B, and
  // similarly for A.D and B.D. Dampen both diagonals by |D|².
  const mix = (a, b) => d.mix(XYZ, a, b);
  const norms = (...args) => args.map((c, i) => xyz(c, on(i, sq))).reduceRight((a, b) => mix(b, a));
  const gram = d.pin(xyz(norms(A, B, mix(A, B)), ['x', 'y', d.sub(d.mul(2, 'z'), d.mul(0.5, d.add('x', 'y')))]),
    { name: 'gram', reason: 'face-normal' });
  const hasDamp = damp !== 0;
  const rhs = d.pin(xyz(norms(mix(A, D), mix(B, D), D), [
    d.sub(d.mul(4, 'x'), 'z'), d.sub(d.mul(4, 'y'), 'z'), hasDamp ? d.add(d.mul(d.num(damp * h * h, 5), 'z'), 1e-12) : null,
  ]), { name: 'rhs', reason: 'face-rhs' });
  const rows = ['x', 'y'].map((c, i) => {
    const pair = mix(xyz(gram, [null, c, 'z'], null), xyz(rhs, [c, null, null], hasDamp ? clip('z') : null));
    const denom = d.max(1e-12, hasDamp ? d.add('y', 'alpha') : 'y');
    const ab = xyz(pair, [d.div(d.mul(h / 2, d.sub('x', 'y')), denom), d.div(d.neg('z'), denom), null], null);
    const ch = i ? 'b' : 'r';
    const xPos = d.add(ch, d.mul(i ? blue : red, d.sub('g', ch)));
    // Store (xPos + half) in row.z (full float32 in all 3 engines; avoids Firefox's 2-decimal alpha quantization).
    const pos = xyz(rgb(seed, empty, d.add(0.5 * half, d.mul(0.5, xPos))), [null, null, d.mul(2, 'alpha')], null);
    return d.pin(mix(ab, pos), { name: 'row' + i, allowMissingAlpha: true, reason: 'face-row' });
  });

  // Each row carries [a, b, pos = x + half] in xyz with none alpha. Solve for the partner move,
  // constrain it to the cube, and recover this coordinate in (pos)² without re-reading seed.
  const shift = (p, i) => {
    const q = rows[1 - i];
    const third = (c, v) => xyz(c, [null, null, v], null);
    const qInline = xyz(q, ['x', 'y', null], d.mul(0.5, 'z'));
    const full = xyz(mix(qInline, third(p, 'x')), [d.add('x', d.mul('y', 'z')), 'y', null], 'alpha');
    const qx = d.sub(d.mul(2, 'alpha'), half);
    const partnerU = d.div('x', d.max(1e-8, d.sub(1, d.mul('y', 'z'))));
    const partner = xyz(mix(full, third(p, 'y')), empty, d.add(0.5, d.mul(0.25, d.sub(clip(d.add(partnerU, qx)), qx))));
    const input = mix(p, partner);
    const step = d.add('x', d.mul('y', d.sub(d.mul(4, 'alpha'), 2)));
    const next = d.sqrt(d.max(0, d.add(d.mul('z', 'z'), d.mul(d.add(d.mul(2, 'z'), h), step))));
    const delta = d.add(0.5, d.mul(0.25, next), d.mul(-0.25, 'z'));
    return rgb(xyz(input, empty, delta), on(2 * i, d.sub(d.mul(4, 'alpha'), 2)), null);
  };
  const carried = d.mix(tgt, d.mix(tgt, ...rows.map(shift)), rgb(seed, empty, 'alpha'));
  // Strip seed's alpha to `none` so Chrome's registered-color alpha quantization never disagrees with `moved`'s alpha.
  const moved = rgb(carried, [d.mul('r', freeR), d.add(d.mul(red, 'r'), d.mul(blue, 'b')), d.mul('b', freeB)]);
  const solution = rgb(d.mix(tgt, rgb(seed, RGB, null), moved), twice);
  // Build both sides from the input. WebKit misses the equality if
  // the right hand side clips a var() of the register under test.
  guard(e0, inSafe, solution, [lightness, sq, seed]);
  d.output('--gamut-out', d.keepAlpha(solution, rawIn, { space: tgt, floor: asFunction ? 0.5 : 0.001 }));
  return d;
}

// ---- Part 4: paint-unmix (Closed-form Cramer's rule 4-pigment Kubelka-Munk inverse solver) ----

export function buildPaintUnmixDag() {
  const d = new Dag('paint-unmix');
  const sp = 'srgb-linear';
  const RGB = ['r', 'g', 'b'];

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: '#7e3e80', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const p1 = d.input('--gamut-1', { kind: 'color', defaultVal: '#1c3cbe', noneSafe: true, symbolic: false });
  const p2 = d.input('--gamut-2', { kind: 'color', defaultVal: '#f5dc20', noneSafe: true, symbolic: false });
  const p3 = d.input('--gamut-3', { kind: 'color', defaultVal: '#d62d84', noneSafe: true, symbolic: false });
  const p4 = d.input('--gamut-4', { kind: 'color', defaultVal: '#f9f9f7', noneSafe: true, symbolic: false });

  // Exact K/S scaled by 1/16: 0.03125 * (c + 1/c - 2) on clamped srgb-linear [0.004, 0.999]
  const toKS = (src, alpha, sign = 1) => {
    const cl = d.rel(src, sp, RGB.map((c) => d.clamp(0.004, c, 0.999)), 1);
    return d.rel(cl, sp, RGB.map((c) => d.mul(0.03125, sign < 0 ? d.sub(2, d.add(c, d.div(1, d.max(0.004, c)))) : d.sub(d.add(c, d.div(1, d.max(0.004, c))), 2))), alpha);
  };
  const neg = (c) => d.rel(c, sp, [d.neg('r'), d.neg('g'), d.neg('b')], 1);
  const rot1 = (c) => d.rel(c, sp, ['g', 'b', 'r'], 1);
  const rot2 = (c) => d.rel(c, sp, ['b', 'r', 'g'], 1);
  const sq = (c) => d.rel(c, sp, [d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b')], 1);
  const negSq = (c) => d.rel(c, sp, [d.mul(-1, 'r', 'r'), d.mul(-1, 'g', 'g'), d.mul(-1, 'b', 'b')], 1);
  const qVec = (c, sign = 1) => d.rel(c, sp, sign > 0 ? [
    d.mul(0.25, d.sub(d.mul('b', 'b'), d.mul('g', 'g'))),
    d.mul(0.25, d.sub(d.mul('r', 'r'), d.mul('b', 'b'))),
    d.mul(0.25, d.sub(d.mul('g', 'g'), d.mul('r', 'r'))),
  ] : [
    d.mul(0.25, d.sub(d.mul('g', 'g'), d.mul('b', 'b'))),
    d.mul(0.25, d.sub(d.mul('b', 'b'), d.mul('r', 'r'))),
    d.mul(0.25, d.sub(d.mul('r', 'r'), d.mul('g', 'g'))),
  ], 1);
  const normSq = (c) => d.rel(c, sp, [d.add(d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b')), 0, 0], 1);
  const normNegQ = (c) => d.rel(c, sp, [d.mul(-0.25, d.add(d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b'))), 0, 0], 1);

  const cross8 = (u, v, qU, qVNeg) => d.mix(
    sp,
    d.mix(sp, sq(d.mix(sp, rot1(u), rot2(v))), negSq(d.mix(sp, rot2(u), rot1(v)))),
    d.mix(sp, qU, qVNeg),
  );

  const k1 = toKS(p1, null);
  const k2 = toKS(p2, null);
  const k3 = toKS(p3, null);
  const kt = toKS(inSafe, 1);
  const nk4 = toKS(p4, 1, -1);

  const d1 = d.pin(d.mix(sp, k1, nk4), { name: 'd1', reason: 'km-d1' });
  const d2 = d.pin(d.mix(sp, k2, nk4), { name: 'd2', reason: 'km-d2' });
  const d3 = d.pin(d.mix(sp, k3, nk4), { name: 'd3', reason: 'km-d3' });
  const db = d.pin(d.mix(sp, kt, nk4), { name: 'db', reason: 'km-db' });

  const c23 = d.pin(cross8(d2, d3, qVec(d2), qVec(d3, -1)), { name: 'c23', reason: 'km-c23' });
  const c31 = d.pin(cross8(d3, d1, qVec(d3), qVec(d1, -1)), { name: 'c31', reason: 'km-c31' });
  const c12 = d.pin(cross8(d1, d2, qVec(d1), qVec(d2, -1)), { name: 'c12', reason: 'km-c12' });
  const nc23 = normNegQ(c23);

  const det = d.mix(
    sp,
    d.mix(sp, normSq(d.mix(sp, d1, c23)), nc23),
    d.rel(d1, sp, [d.mul(-0.125, d.add(d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b'))), 0, 0], 1),
  );
  // Interval-safe signed reciprocal: (1 - 2*pos(-r)) * (16 / max(1e-12, |r|))
  const invDet = d.mul(d.sub(1, d.mul(2, d.pos(d.neg('r')))), d.div(16, d.max(1e-12, d.abs('r'))));
  const invDetDb = d.pin(
    d.mix(sp, d.rel(det, sp, [0, invDet, 0], 1), normNegQ(db)),
    { name: 'det', reason: 'km-inv-det' },
  );

  const lane = (c, nc, chs) => d.rel(d.mix(sp, d.mix(sp, normSq(d.mix(sp, db, c)), nc), invDetDb), sp, chs, 1);
  const wRaw = d.mix(
    sp,
    d.mix(sp, lane(c23, nc23, [d.mul('r', 'g'), 0, 0]), lane(c31, normNegQ(c31), [0, d.mul('r', 'g'), 0])),
    lane(c12, normNegQ(c12), [0, 0, d.mul(0.5, 'r', 'g')]),
  );

  // Simplex projection onto [0, 15] quantized to 1/16 steps in --gamut--rb-o
  const u1 = d.max(0, 'r'), u2 = d.max(0, 'g'), u3 = d.max(0, 'b'), u4 = d.max(0, d.sub(1, d.add('r', 'g', 'b')));
  const wSum = d.max(1, d.add(u1, u2, u3, u4));
  const wCont = d.pin(
    d.rel(wRaw, sp, [
      d.roundDown(d.div(d.mul(15, u1), wSum), 0.0625),
      d.roundDown(d.div(d.mul(15, u2), wSum), 0.0625),
      d.roundDown(d.div(d.mul(15, u3), wSum), 0.0625),
    ], 1),
    { name: '--gamut--rb-o', reason: 'km-weights-readback' },
  );

  const attachW = (v, alpha) => d.mix(sp, d.rel(v, sp, RGB, null), d.rel(wCont, sp, [null, null, null], alpha));
  const w4Zero = d.rel(wCont, sp, [0, 0, 0], d.sub(1, d.div(d.add('r', 'g', 'b'), 15)));
  // Reuse already-registered d1..d3 = 0.5*(k_i - k4) and nk4 = -k4 so k1..k4 are never recomputed:
  // dAvg = sum_{i=1}^3 w_i d_i = 0.5*(kAvg - k4) -> 0.5*kAvg = 0.5*(2*dAvg - nk4).
  const dAvg = d.mix(
    sp,
    d.mix(sp, attachW(d1, d.div('r', 15)), attachW(d2, d.div('g', 15))),
    d.mix(sp, attachW(d3, d.div('b', 15)), w4Zero),
  );
  const halfKAvg = d.mix(sp, d.rel(dAvg, sp, [d.mul(64, 'r'), d.mul(64, 'g'), d.mul(64, 'b')], 1), d.rel(nk4, sp, [d.mul(-32, 'r'), d.mul(-32, 'g'), d.mul(-32, 'b')], 1));
  const refl = d.rel(halfKAvg, sp, RGB.map((c) => {
    const kc = d.max(0, c);
    return d.div(1, d.add(1, kc, d.sqrt(d.mul(kc, d.add(kc, 2)))));
  }), 1);

  d.output('--gamut-out', refl);
  return d;
}

// ---- Part 5: delta-e (CIEDE2000, OKLab ΔE, CIE76 with Chrome none-component normalization) ----

function buildDeltaECore(d, { resSpace = 'xyz', pinG = false, only = 'all' } = {}) {
  const rawA = d.input('--gamut-de-a', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const rawB = d.input('--gamut-de-b', { kind: 'color', defaultVal: 'white', noneSafe: false, symbolic: true });

  if (only === 'ok') {
    const okDiff = d.mix(
      'oklab',
      d.rel(rawA, 'oklab', [d.zeroNone('l'), d.zeroNone('a'), d.zeroNone('b')], 1),
      d.rel(rawB, 'oklab', [d.sub(1, 'l'), d.neg('a'), d.neg('b')], 1),
    );
    const deOkAlpha = d.rel(okDiff, 'oklab', [0, 0, 0], d.div(d.hypot(d.sub('l', 0.5), 'a', 'b'), 0.7));
    return d.rel(deOkAlpha, resSpace, [d.round(d.mul('alpha', 255)), 0, 0], 1);
  }
  if (only === '76') {
    const diffLab = d.mix(
      'lab',
      d.rel(rawB, 'lab', [d.mul(0.5, 'l'), d.zeroNone('a'), d.zeroNone('b')], 1),
      d.rel(rawA, 'lab', [d.sub(50, d.mul(0.5, 'l')), d.neg('a'), d.neg('b')], 1),
    );
    const de76Alpha = d.rel(diffLab, 'lab', [0, 0, 0], d.div(d.hypot(d.mul(2, d.sub('l', 25)), 'a', 'b'), 80));
    return d.rel(de76Alpha, resSpace, [d.round(d.mul('alpha', 255)), 0, 0], 1);
  }

  const PI180 = d.num(Math.PI / 180, 6);
  const PI90 = d.num(Math.PI / 90, 6);
  const PI60 = d.num(Math.PI / 60, 6);
  const PI45 = d.num(Math.PI / 45, 6);
  const PI30 = d.num(Math.PI / 30, 6);
  const PI6 = d.num(Math.PI / 6, 6);
  const PI3 = d.num(Math.PI / 3, 6);
  const PI35 = d.num(0.35 * Math.PI, 6);

  // Direct `lab(from A/B ...)` with CSS Color 4 §4.4 `zeroNone` only on bare channels (0 extra `lab()` hops, 0 `max(-1e9, ...)`).
  const cm = d.mix('lab', d.rel(rawA, 'lab', [d.zeroNone('l'), d.hypot('a', 'b'), 0], 1), d.rel(rawB, 'lab', [d.zeroNone('l'), d.hypot('a', 'b'), 0], 1));
  const l50sq = d.pow(d.sub('l', 50), 2);
  const gNodeRaw = d.rel(cm, 'lab', [
    d.sub(1.5, d.div(0.5, d.sqrt(d.add(1, d.pow(d.div(25, d.max(0.002, 'a')), 7))))),
    0,
    d.add(1, d.div(d.mul(0.015, l50sq), d.sqrt(d.add(20, l50sq)))),
  ], 1);
  // Pin gNode once in class mode so its 6 readers (tl, q1 x2, q2 x3) evaluate G and SL once instead of 6 times.
  const gNode = pinG ? d.pin(gNodeRaw, { name: '--gamut--de-g', reason: 'de-g' }) : gNodeRaw;

  const primeOf = (src, L = 50) => d.rel(
    d.mix('lab', d.rel(src, 'lab', [null, 'a', 'b'], 1), d.rel(gNode, 'lab', ['l', null, null], 1)),
    'lab',
    [L, d.mul(10, 'l', 'a'), d.mul(10, 'b')],
    1,
  );
  const q1 = primeOf(rawA, null);
  const q2 = primeOf(rawB);

  const diffLab = d.mix(
    'lab',
    d.rel(rawB, 'lab', [d.mul(0.5, 'l'), d.zeroNone('a'), d.zeroNone('b')], 1),
    d.rel(rawA, 'lab', [d.sub(50, d.mul(0.5, 'l')), d.neg('a'), d.neg('b')], 1),
  );
  const dl = d.rel(diffLab, 'lab', [0, d.mul(4, d.sub('l', 25)), d.hypot(d.mul(2, d.sub('l', 25)), 'a', 'b')], 1);
  const tl = d.rel(
    d.mix('lab', d.rel(dl, 'lab', [null, 'a', null], 1), d.rel(gNode, 'lab', ['b', null, null], 1)),
    'lab',
    [0, d.div('a', d.max(1, 'l')), null],
    1,
  );

  const cPair = d.mix(
    'lab',
    d.rel(q1, 'lab', [50, d.div(d.hypot('a', 'b'), 10), null], 1),
    d.rel(q2, 'lab', [50, null, d.div(d.hypot('a', 'b'), 10)], 1),
  );
  // Pack tC = dCp/SC into l = 50 + 0.5*tC (always in [27.8, 72.2]) and 2*sqrt(C1'*C2') into b,
  // so ci is read ONCE (not twice!) alongside tSH's (a = 10 + sH, alpha = 1 + 0.25*RT in [0.567, 1]).
  const tC = d.div(d.sub('b', 'a'), d.add(1, d.mul(0.0225, d.max(0, d.add('a', 'b')))));
  const ci = d.rel(cPair, 'lab', [
    d.add(50, d.mul(0.5, tC)),
    0,
    d.mul(2, d.sqrt(d.max(0, d.mul('a', 'b')))),
  ], 1);

  // Carry 0.25*h2' in q2Lch.l while q1.l is `none`, so shorter-hue mix carries 0.25*h2' directly
  // without a second q2 evaluation or extra lchMix hop (deletes 6 color ops in delta-e).
  const q2Lch = d.rel(q2, 'lch', [d.mul(0.25, 'h'), 'c', 'h'], 1);
  const lchMix = d.mix('lch', q1, q2Lch, { hue: 'shorter' });
  const T = d.add(
    1,
    d.mul(-0.17, d.cos(d.sub(d.mul(PI180, 'h'), PI6))),
    d.mul(0.24, d.cos(d.mul(PI90, 'h'))),
    d.mul(0.32, d.cos(d.add(d.mul(PI60, 'h'), PI30))),
    d.mul(-0.2, d.cos(d.sub(d.mul(PI45, 'h'), PI35))),
  );
  const shDen = d.add(1, d.mul(0.0015, d.max(0, 'c'), T));
  const hm275 = d.sub('h', 275);
  const rtAl = d.sub(
    1,
    d.mul(
      0.5,
      d.sin(d.mul(PI3, d.exp(d.mul(d.num(-0.0016, 4), hm275, hm275)))),
      d.div(1, d.sqrt(d.add(1, d.pow(d.div(250, d.max(0.01, 'c')), 7)))),
    ),
  );
  const tSH = d.rel(lchMix, 'lch', [
    50,
    d.add(10, d.div(d.sin(d.mul(PI180, d.sub(d.mul(4, 'l'), 'h'))), shDen)),
    0,
  ], rtAl);
  const lm50 = d.sub('l', 50);
  const am10 = d.sub('a', 10);
  const ch2 = d.rel(
    d.mix('lab', d.rel(tSH, 'lab', [null, 'a', null], 'alpha'), d.rel(ci, 'lab', ['l', null, 'b'], null)),
    'lab',
    [0, null, d.max(0, d.add(d.mul(4, lm50, lm50), d.mul(am10, am10, 'b', 'b'), d.mul(8, d.sub('alpha', 1), lm50, am10, 'b')))],
    1,
  );
  const de00Alpha = d.rel(d.mix('lab', tl, ch2), 'lab', [0, 0, 0], d.div(d.sqrt(d.max(0, d.add(d.mul('a', 'a'), 'b'))), 128));

  const okDiff = d.mix(
    'oklab',
    d.rel(rawA, 'oklab', [d.zeroNone('l'), d.zeroNone('a'), d.zeroNone('b')], 1),
    d.rel(rawB, 'oklab', [d.sub(1, 'l'), d.neg('a'), d.neg('b')], 1),
  );
  const deOkAlpha = d.rel(okDiff, 'oklab', [0, 0, 0], d.div(d.hypot(d.sub('l', 0.5), 'a', 'b'), 0.7));
  const de76Alpha = d.rel(dl, 'lab', [0, 0, 0], d.div('b', 80));

  // Pack all 3 quantized metrics into resSpace (11b dE2000 in ch0, 8b dEOK in ch1, 8b dE76 in ch2)
  const sp = resSpace;
  const rLane = d.rel(de00Alpha, sp, [d.round(d.mul('alpha', 2047)), null, null], 1);
  if (only === '2000') {
    return d.rel(de00Alpha, sp, [d.round(d.mul('alpha', 2047)), 0, 0], 1);
  }
  const gLane = d.rel(deOkAlpha, sp, [null, d.round(d.mul('alpha', 255)), null], 1);
  const bLane = d.rel(de76Alpha, sp, [null, null, d.round(d.mul('alpha', 255))], 1);
  return d.mix(sp, d.mix(sp, rLane, gLane), bLane);
}

const DE_SPECS = [
  { outProp: '--gamut-de2000', bits: 11, min: 0, max: 128, chExpr: 'x', rawInt: true },
  { outProp: '--gamut-deok', bits: 8, min: 0, max: 1.4, chExpr: 'y', rawInt: true },
  { outProp: '--gamut-de76', bits: 8, min: 0, max: 160, chExpr: 'z', rawInt: true },
];

export function buildDeltaEDag() {
  const d = new Dag('delta-e');
  const rbExpr = buildDeltaECore(d, { resSpace: 'xyz-d65', pinG: true });

  const rb = emitBitReadback({
    cls: '.gamut-delta-e',
    resVar: 'var(--gamut--rb-d)',
    space: 'xyz',
    useFn: false,
    probePrefix: '--gamut--de-p',
    specs: DE_SPECS,
  });

  d.output('--gamut--rb-d', rbExpr);
  const scales = [128 / 2047, 1.4 / 255, 160 / 255];
  const zeroLiterals = ['0', '0.0', '0.00'];
  for (let i = 0; i < DE_SPECS.length; i++) {
    const spec = DE_SPECS[i];
    const ifExpr = rb.ifDecls[i].expr;
    const jsRead = (env) => {
      const r = evalDag(d, rbExpr.id, env);
      return r.ok ? r.value.coords[i] * scales[i] : NaN;
    };
    const ifNode = d.raw(ifExpr, { kind: 'kw', jsEval: jsRead });
    const fbNode = d.raw(zeroLiterals[i], { kind: 'kw', jsEval: jsRead });
    d.output(spec.outProp, d.select([{ cond: { kind: 'supports', feature: 'if' }, value: ifNode }], fbNode));
  }
  d.meta.rb = rb;
  return d;
}

function buildDeltaEFnThunks() {
  const mk = (only) => {
    const d = new Dag(`delta-e-${only}`);
    const rbExpr = buildDeltaECore(d, { resSpace: 'srgb-linear', only });
    d.output('--gamut--de-q', rbExpr);
    return d;
  };
  return { de2000: mk('2000'), ok: mk('ok'), de76: mk('76') };
}

// ---- Part 6: color-extract (RGBE shared-exponent + exact 8-bit sRGB, opaque byte shortcut) ----

const ALPHA_P = 2 ** 19 - 1; // 524,287 (19 bits over [0, 1], worst rounding < 1e-6)

export function buildColorExtractDag() {
  const d = new Dag('color-extract');
  d.sharePow = true; // a pow() of the channels, read three times, is written once
  // its readers want the engine's own floats: no value of it passes through a register (WebKit keeps a registered
  // <color> as 32-bit floats: the WebKit guard registered put x y z 15,575 units of an 18-bit step off)
  d.exactFloats = true;
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'red', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });

  // 8-bit sRGB detector (pre-scaled by 1e-4 into sRGB linear toe <= 0.0255 < 0.04045; s8 flag in alpha)
  const errOf = (c) => d.abs(d.sub(d.mul(c, 255), d.round(d.mul(c, 255))));
  const oobOf = (c) => d.sub(d.abs(d.sub(c, 0.5)), 0.5);
  const s8Flag = d.pos(d.sub(0.0001, d.max(errOf('r'), oobOf('r'), errOf('g'), oobOf('g'), errOf('b'), oobOf('b'))));
  const sNode = d.rel(inSafe, 'srgb', ['r', 'g', 'b'].map((c) => d.mul(d.clamp(0, d.round(d.mul(c, 255)), 255), 0.0001)), s8Flag);
  const s8xRaw = d.rel(sNode, 'xyz-d65', [
    d.round(d.div(d.mul(129200, d.add(d.mul(25662, 'x'), d.mul(-12173, 'y'), d.mul(-3948, 'z'))), 7918)),
    d.round(d.div(d.mul(129200, d.add(d.mul(-851781, 'x'), d.mul(1648619, 'y'), d.mul(36519, 'z'))), 878810)),
    d.round(d.div(d.mul(129200, d.add(d.mul(705, 'x'), d.mul(-2585, 'y'), d.mul(13395, 'z'))), 12673)),
  ], 'alpha');
  // Pin s8x into the already-registered --gamut--cx-s8 (exact small integers 0..255 + {0,1} alpha):
  // Firefox evaluates sNode + s8x ONCE instead of 3 times across p1, p2, and notS8; 0 new @property.
  const s8x = d.pin(s8xRaw, { name: '--gamut--cx-s8', reason: 'cx-s8-cache' });

  // Shared-exponent RGBE host packing: 2-hop floor-log2 packer (1 log(), 0 pow()!).
  // Adding +1e-6 before round(down, ..., 1) prevents exact powers of 2 from undershooting by 1,
  // while keeping >=17-bit mantissa accuracy across the full HDR range (deletes eHop2, eHop3, and pow(2, -y)).
  // Pin eNode into --gamut--cx-e so Firefox computes it ONCE (not twice across p1 & p2); Chrome/WebKit skip it on 8-bit sRGB via if().
  const M = d.max(d.abs('x'), d.abs('y'), d.abs('z'));
  const eHop1 = d.rel(inSafe, 'xyz-d65', [
    d.clamp(1, d.add(d.roundDown(d.add(d.mul(d.log(d.max(M, 1e-30)), d.num(Math.LOG2E, 8)), 1e-6), 1), 64), 127),
    d.add(d.mul(d.pos(d.neg('x')), 128), d.mul(d.pos(d.neg('y')), 256), d.mul(d.pos(d.neg('z')), 512)),
    0,
  ], 1);
  const eNode = d.pin(
    d.rel(eHop1, 'xyz-d65', [d.add('x', 'y'), 0, 0], d.div(d.add(128, 'x'), 255)),
    { name: '--gamut--cx-e', reason: 'cx-e-cache' },
  );

  const fltMix = d.mix('xyz-d65', d.rel(inSafe, 'xyz-d65', ['x', 'y', 'z'], null), d.rel(eNode, 'xyz-d65', [null, null, null], 'alpha'), { pB: 0 });
  const fltScale = d.pow(2, d.sub(209, d.round(d.mul('alpha', 255))));
  const fltNode = d.rel(fltMix, 'xyz-d65', ['x', 'y', 'z'].map((c) => d.min(262143, d.round(d.mul(d.abs(c), fltScale)))), null);

  const notS8 = d.rel(s8x, 'xyz-d65', [null, null, null], d.sub(1, 'alpha'));
  const p1Expr = d.rel(d.mix('xyz-d65', d.mix('xyz-d65', fltNode, notS8, { pB: 0 }), s8x), 'xyz-d65', ['x', 'y', 'z'], 1);

  const aQuant = d.round(d.mul(d.sub(1, 'alpha'), ALPHA_P));
  const s8Alpha = d.rel(rawIn, 'xyz-d65', [0, d.mod(aQuant, 1024), d.roundDown(d.div(aQuant, 1024), 1)], 1);
  // Pack [isFloat*(E + signs), al0, al1] in --gamut--cx-p2 (zero extra @property):
  // - opaque 8-bit sRGB has p2 === color(xyz 0 0 0) (literal match, 0 relative-color parse)
  // - any opaque color (8-bit OR float) has p2 === color(from p2 xyz x 0 0 / 1) (skips all 19 alpha queries!)
  // - any 8-bit color (opaque OR translucent) has p2 === color(from p2 xyz 0 y z / 1)
  const p2Expr = d.rel(
    d.mix('xyz-d65', d.rel(eNode, 'xyz-d65', ['x', null, null], null), d.mix('xyz-d65', d.rel(s8Alpha, 'xyz-d65', [null, 'y', 'z'], null), notS8, { pB: 0 }), { pB: 0 }),
    'xyz-d65',
    [d.mul('x', 'alpha'), 'y', 'z'],
    1,
  );
  // Expose pure float p1/p2 subtrees for @supports if so Chrome/WebKit skip notS8/s8x mixing on float inputs,
  // and store exact 0..255 integers directly in color(srgb) on @supports if (+256 on r when translucent)
  // so 8-bit inputs skip srgb->xyz, float32 1/255 rounding, and --gamut--cx-p2 on opaque colors.
  const p1Float = d.rel(fltMix, 'xyz-d65', ['x', 'y', 'z'].map((c) => d.min(262143, d.round(d.mul(d.abs(c), fltScale)))), 1);
  const p2Float = d.mix('xyz-d65', d.rel(eNode, 'xyz-d65', ['x', null, null], 1), d.rel(s8Alpha, 'xyz-d65', [null, 'y', 'z'], 1), { pB: 0 });
  const p2Byte = s8Alpha;
  const s8Direct = d.rel(inSafe, 'srgb', [
    d.add(d.round(d.mul('r', 255)), d.mul(256, d.sub(1, d.pos(d.sub('alpha', d.num(0.999999, 6)))))),
    d.round(d.mul('g', 255)),
    d.round(d.mul('b', 255)),
  ], s8Flag);

  d.output('--gamut--cx-p1', p1Expr);
  d.output('--gamut--cx-p2', p2Expr);
  d.output('--gamut--cx-p1f', p1Float);
  d.output('--gamut--cx-p2f', p2Float);
  d.output('--gamut--cx-p2b', p2Byte);
  d.output('--gamut--cx-s8d', s8Direct);
  return d;
}

// Emit the conditional class readback + 13 derived spaces for .gamut-color-extract
function buildColorExtractReadbackRules() {
  const S8 = ['r', 'g', 'b'];
  const XYZ = ['x', 'y', 'z'];
  const mul = (M, v) => M.map((r) => r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- '));

  // RGBE reserves exponent zero (p2.x == 0) for byte inputs and y == z == 0 for opaque inputs:
  // - opaque 8-bit hits literal color(xyz 0 0 0) in @supports if (0 relative-color parses)
  // - opaque float hits color(from p2 xyz x 0 0 / 1) (skips all 19 alpha queries in all 3 engines!)
  // - translucent 8-bit hits color(from p2 xyz 0 y z / 1) in Firefox (skips all 40 float queries!)
  const opaque = 'style(--gamut--cx-p2: color(xyz 0 0 0))';
  const isByte = 'style(--gamut--cx-p2: color(from var(--gamut--cx-p2) xyz 0 y z / 1))';
  const alphaOpaque = 'style(--gamut--cx-p2: color(from var(--gamut--cx-p2) xyz x 0 0 / 1))';
  const isFloat = 'style(--gamut--cx-is8: 0)';
  const isOpaqueByte = 'style(--gamut--cx-is8: 1)';
  const containerRules = [];
  const readNoIfLow = [], readNoIfHi = [], readIf = [];
  // Subtract u - 1 so the first integer with this bit set yields opaque alpha.
  // For the top bit (j === count - 1), the packed integer is < 2*u so `mod(kw, 2*u)` is redundant
  // (except r on --gamut--cx-s8, which carries +256 when translucent so bit 7 keeps mod(r, 256)).
  const bitCond = (src, kw, j, isTop) => {
    const u = 2 ** j;
    const needMod = !(isTop && !(src === '--gamut--cx-s8' && kw === 'r'));
    const bit = !j ? `mod(${kw}, 2)` : (needMod ? `calc(mod(${kw}, ${u * 2}) - ${u - 1})` : `calc(${kw} - ${u - 1})`);
    const qSrc = src === '--gamut--cx-p1' ? '--gamut--cx-q1' : (src === '--gamut--cx-s8' ? '--gamut--cx-q8' : '--gamut--cx-q2');
    return `style(${src}:color(from var(${qSrc}) / ${bit}))`;
  };
  const bitsRange = (prefix, src, kw, count, { gate = null, emitContainers = true } = {}) => {
    const varTerms = [], ifTerms = [];
    for (let j = 0; j < count; j++) {
      const name = `--gamut--cx-b${prefix}${j}`;
      const val = String(2 ** j);
      const cond = bitCond(src, kw, j, j === count - 1);
      if (emitContainers) {
        if (prefix[0] === '1' && j < 8) {
          containerRules.push(`@container ${cond} { ${name}: ${val}; }`);
        } else if (gate) {
          containerRules.push(`@container (not ${opaque}) and ${gate} and ${cond} { ${name}: ${val}; }`);
        } else {
          containerRules.push(`@container (not ${opaque}) and (not ${isByte}) and ${cond} { ${name}: ${val}; }`);
        }
      }
      varTerms.push(`var(${name},0)`);
      ifTerms.push(`if(${cond}: ${val}; else: 0)`);
    }
    return {
      varSum: varTerms.join(' + '),
      varLow: varTerms.slice(0, 8).join(' + '),
      ifSum: ifTerms.join(' + '),
      low: ifTerms.slice(0, 8).join(' + '),
      high: ifTerms.slice(8).join(' + '),
    };
  };

  for (let ci = 0; ci < 3; ci++) {
    const c = XYZ[ci], s = S8[ci];
    const bits = bitsRange(`1${c}`, '--gamut--cx-p1', c, 18);
    const s8Bits = bitsRange(`8${s}`, '--gamut--cx-s8', s, 8, { emitContainers: false });
    readNoIfLow.push(`--gamut--cx-p1${c}: calc(${bits.varLow});`, `--gamut--cx-r${c}: var(--gamut--cx-p1${c});`);
    readNoIfHi.push(`--gamut--cx-p1${c}: calc(${bits.varSum});`);
    readIf.push(`--gamut--cx-p1${c}: if(${isFloat}: calc(${bits.ifSum}); else: calc(${s8Bits.ifSum}));`, `--gamut--cx-r${c}: var(--gamut--cx-p1${c});`);
  }
  const eBits = bitsRange('2e', '--gamut--cx-p2', 'x', 10);
  const al0Bits = bitsRange('a0', '--gamut--cx-p2', 'y', 10, { gate: `(not ${alphaOpaque})` });
  const al1Bits = bitsRange('a1', '--gamut--cx-p2', 'z', 9, { gate: `(not ${alphaOpaque})` });
  readNoIfLow.push(
    '--gamut--cx-re: var(--gamut--cx-p2e);',
    '--gamut--cx-p2e: 0;',
    '--gamut-alpha: 1;',
  );
  readNoIfHi.push(`--gamut--cx-p2e: calc(${eBits.varSum});`);
  const alphaNoIfDecl = `--gamut-alpha: calc(1 - (${al0Bits.varSum} + 1024 * (${al1Bits.varSum})) / ${ALPHA_P});`;
  readIf.push(
    '--gamut--cx-re: var(--gamut--cx-p2e);',
    `--gamut--cx-p2e: if(${isFloat}: calc(${eBits.ifSum}); else: 0);`,
    `--gamut-alpha: if(${isOpaqueByte}: 1; ${alphaOpaque}: 1; else: calc(1 - (${al0Bits.ifSum} + 1024 * (${al1Bits.ifSum})) / ${ALPHA_P}));`,
  );

  // Exact sRGB 8-bit decode (continuous join at c = 10.3143002506624; outer max(0, ...) guards Firefox float32 underflow at r = 0)
  const C8 = '10.3143002506624';
  const l8Decls = S8.map((c, i) => {
    const r = `var(--gamut--cx-p1${XYZ[i]})`;
    return `--gamut--cx-e8${c}: max(0, (min(${r}, ${C8}) - ${C8}) / 3294.6 + pow((max(${C8}, ${r}) + 14.025) / 269.025, 2.4));`;
  });
  const SRGB_XYZ = [
    [506752 / 1228815, '87881 / 245763', '12673 / 70218'],
    [87098 / 409605, '175762 / 245763', '12673 / 175545'],
    [7918 / 409605, '87881 / 737289', '1001167 / 1053270'],
  ];
  const xyz8Raw = mul(SRGB_XYZ, S8.map((c) => `var(--gamut--cx-e8${c},0)`));

  const reLocal = 'var(--gamut--cx-p2e)';
  const reInh = 'var(--gamut--cx-re,0)';
  const Esh = 'var(--gamut--cx-Ex,0)';
  const isF = `sign(${Esh})`;
  const is8 = 'var(--gamut--cx-i8,0)';
  const sgLocal = [
    `mod(round(down, ${reLocal} / 128, 1), 2)`,
    `mod(round(down, ${reLocal} / 256, 1), 2)`,
    `round(down, ${reLocal} / 512, 1)`,
  ];
  const sgInh = [
    `mod(round(down, ${reInh} / 128, 1), 2)`,
    `mod(round(down, ${reInh} / 256, 1), 2)`,
    `round(down, ${reInh} / 512, 1)`,
  ];
  // Split byte-path vs float-path declarations so 8-bit sRGB inputs skip Ex, pow(2, Ex - 81), sg*, u*, and xf*
  // in all 3 engines, delete redundant alias vars (x0x/y/z, x8*, xf*), and keep Ex/scl/u/i8 scoped only
  // to srgb/hsl/hwb space blocks (Chrome/WebKit evaluate base XYZ on host and inherit; Firefox only on child).
  const byteOutDecls = XYZ.map((c, i) => `--gamut-${c}: calc(${xyz8Raw[i]});`);
  const floatNoIfDecls = [
    `--gamut--cx-Ex: mod(${reLocal}, 128);`,
    `--gamut--cx-scl: pow(2, ${Esh} - 81);`,
    ...XYZ.map((c, i) => `--gamut-${c}: calc((1 - 2 * ${sgLocal[i]}) * var(--gamut--cx-p1${c}) * var(--gamut--cx-scl,0));`),
  ];
  const ifPartsDecls = XYZ.map((c, i) =>
    `--gamut-${c}: if(${isFloat}: calc((1 - 2 * ${sgLocal[i]}) * var(--gamut--cx-p1${c}) * pow(2, mod(${reLocal}, 128) - 81)); else: calc(${xyz8Raw[i]}));`);
  const srgbFloatDecls = [
    `--gamut--cx-Ex: mod(${reInh}, 128);`,
    `--gamut--cx-i8: calc(1 - ${isF});`,
    `--gamut--cx-scl: calc(${isF} * pow(2, ${Esh} - 81));`,
    ...XYZ.map((c, i) => `--gamut--cx-u${c}: calc((1 - 2 * ${sgInh[i]}) * var(--gamut--cx-r${c},0));`),
  ];

  const K_SRGB = '0.003130668442500563';
  const gamExp = (v) => `(sign(${v}) * (12.92 * min(abs(${v}), ${K_SRGB}) + 1.055 * pow(max(${K_SRGB}, abs(${v})), 5 / 12) - 0.09544823627710728))`;
  const hue = (b, a) => `mod(atan2(${b}, ${a}) / 1deg + 360, 360)`;
  const mulDiv = (rows, v) => rows.map(([r, d]) => `((${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')}) / ${d})`);
  const LIN_SRGB = [[[25662, -12173, -3948], 7918], [[-851781, 1648619, 36519], 878810], [[705, -2585, 13395], 12673]];
  const LIN_P3 = [[[892248, -333277, -144102], 357830], [[-29704, 63121, 846], 35810], [[23688, -50337, 632338], 660830]];
  const LIN_2020 = [[[307574.11, -63725.89, -45395.89], 179171], [[-197659.91, 479257.59, 4675.09], 296482], [[7925.61, -19216.89, 423288.11], 449301.25]];
  const LIN_A98 = [[1829569 / 896150, -506331 / 896150, -308931 / 896150], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], [16779 / 1248040, -147721 / 1248040, 1266979 / 1248040]];
  const TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
  const TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const D65_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
  const LIN_PROPHOTO = [[1.3457868816472, -0.25557208737979, -0.051101864975545], [-0.5446307051249, 1.5082477428451, 0.020527447436421], [0, 0, '1195 / 986']];
  const expPow = (v, p) => `(sign(${v}) * pow(max(1e-30, abs(${v})), ${p}))`;
  const gamPro = (v) => `(sign(${v}) * (pow(max(1 / 512, abs(${v})), 5 / 9) + 16 * min(1 / 512, abs(${v})) - 1 / 32))`;

  const subSel = (cs) => (cs.length === 1 ? `&.gamut-extract-${cs[0]}` : `&:is(${cs.map((c) => `.gamut-extract-${c}`).join(', ')})`);
  const X = XYZ.map((c) => `var(--gamut-${c},0)`);
  const U = XYZ.map((c) => `var(--gamut--cx-u${c},0)`);
  const uLinRaw = mulDiv(LIN_SRGB, U);
  const UL = S8.map((c) => `var(--gamut--cx-ul${c},0)`);
  const SL = S8.map((c) => `var(--gamut--cx-sl${c},0)`);
  const lin = S8.map((c) => `var(--gamut-srgb-linear-${c})`);
  const rgb = S8.map((c) => `var(--gamut-srgb-${c})`);
  const mx = 'var(--gamut--cx-mx,0)', mn = 'var(--gamut--cx-mn,0)';
  const dR = 'var(--gamut--cx-dr,0)', dB = 'var(--gamut--cx-db,0)';
  const hasD = `sign(${mx} - ${mn})`;
  const turn = `max(0, sign(abs(${mx} + ${mn} - 1) - 1))`;
  const hNum = `((2 * ${dB} - ${dR}) * ${rgb[0]} + (1 - ${dR} - ${dB}) * ${rgb[1]} + (2 * ${dR} - 1 - ${dB}) * ${rgb[2]})`;
  const h6 = `(${hNum} / max(${mx} - ${mn}, 1e-30) + 2 * (${dR} + ${dB}))`;
  const lmsRaw = mul(TO_LMS, X);
  const lmsLin = ['var(--gamut--cx-ll,0)', 'var(--gamut--cx-ml,0)', 'var(--gamut--cx-sl,0)'];
  const lms = ['var(--gamut--cx-lc,0)', 'var(--gamut--cx-mc,0)', 'var(--gamut--cx-sc,0)'];
  const okRaw = mul(TO_OKLAB, lms);
  const ok = ['var(--gamut-oklab-l)', 'var(--gamut-oklab-a)', 'var(--gamut-oklab-b)'];
  const p3Raw = mulDiv(LIN_P3, X), p3Lin = ['var(--gamut--cx-p3r,0)', 'var(--gamut--cx-p3g,0)', 'var(--gamut--cx-p3b,0)'];
  const a98Raw = mul(LIN_A98, X), a98Lin = ['var(--gamut--cx-a9r,0)', 'var(--gamut--cx-a9g,0)', 'var(--gamut--cx-a9b,0)'];
  const r20Raw = mulDiv(LIN_2020, X), r20Lin = ['var(--gamut--cx-r2r,0)', 'var(--gamut--cx-r2g,0)', 'var(--gamut--cx-r2b,0)'];
  const d50Raw = mul(D65_D50, X), d50 = ['var(--gamut-xyz-d50-x)', 'var(--gamut-xyz-d50-y)', 'var(--gamut-xyz-d50-z)'];
  const proRaw = [...mul(LIN_PROPHOTO.slice(0, 2), d50), `(${d50[2]} * 1195 / 986)`];
  const proLin = ['var(--gamut--cx-prr,0)', 'var(--gamut--cx-prg,0)', 'var(--gamut--cx-prb,0)'];
  const t = [`(${d50[0]} * 3585 / 3457)`, d50[1], `(${d50[2]} * 1195 / 986)`];
  const fRaw = t.map((x) => `(pow(max(216 / 24389, ${x}), 1 / 3) + 841 / 108 * min(216 / 24389, ${x}) - 2 / 29)`);
  const f = ['var(--gamut--cx-fx,0)', 'var(--gamut--cx-fy,0)', 'var(--gamut--cx-fz,0)'];
  const satAbs = `((${mx} - ${mn}) / (abs(1 - abs(${mx} + ${mn} - 1)) + 1e-30))`;
  const hueOnly = `mod(60 * var(--gamut--cx-h6,0) * ${hasD}, 360)`;
  const hslH = `mod(${hasD} * (60 * var(--gamut--cx-h6,0) + 180 * ${turn}), 360)`;

  const spaceBlocks = [
    `${subSel(['oklab', 'oklch'])} { ${['l', 'm', 's'].map((c, i) => `--gamut--cx-${c}l: calc(${lmsRaw[i]});`).join(' ')} ${['l', 'm', 's'].map((c, i) => `--gamut--cx-${c}c: calc(${expPow(lmsLin[i], '1 / 3')});`).join(' ')} ${['l', 'a', 'b'].map((c, i) => `--gamut-oklab-${c}: calc(${okRaw[i]});`).join(' ')} }`,
    `${subSel(['a98-rgb'])} { ${S8.map((c, i) => `--gamut--cx-a9${c}: calc(${a98Raw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-a98-rgb-${c}: calc(${expPow(a98Lin[i], '256 / 563')});`).join(' ')} }`,
    `${subSel(['rec2020'])} { ${S8.map((c, i) => `--gamut--cx-r2${c}: calc(${r20Raw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-rec2020-${c}: calc(${expPow(r20Lin[i], '5 / 12')});`).join(' ')} }`,
    `${subSel(['srgb', 'srgb-linear', 'hsl', 'hwb'])} { ${srgbFloatDecls.join(' ')} ${S8.map((c, i) => `--gamut--cx-ul${c}: calc(${uLinRaw[i]});`).join(' ')} ${S8.map((c) => `--gamut--cx-sl${c}: calc(var(--gamut--cx-ul${c},0) * var(--gamut--cx-scl,0));`).join(' ')} ${S8.map((c) => `--gamut-srgb-linear-${c}: var(--gamut--cx-sl${c},0);`).join(' ')} }`,
    `${subSel(['srgb', 'hsl', 'hwb'])} { ${S8.map((c, i) => `--gamut-srgb-${c}: calc(${gamExp(SL[i])} + ${is8} * var(--gamut--cx-r${XYZ[i]},0) / 255);`).join(' ')} }`,
    `${subSel(['display-p3'])} { ${S8.map((c, i) => `--gamut--cx-p3${c}: calc(${p3Raw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-display-p3-${c}: calc(${gamExp(p3Lin[i])});`).join(' ')} }`,
    `${subSel(['hsl', 'hwb'])} { --gamut--cx-lmx: calc(max(${UL[0]}, ${UL[1]}, ${UL[2]}) * var(--gamut--cx-scl,0)); --gamut--cx-lmn: calc(min(${UL[0]}, ${UL[1]}, ${UL[2]}) * var(--gamut--cx-scl,0)); --gamut--cx-mx: calc(${gamExp('var(--gamut--cx-lmx,0)')} + ${is8} * max(var(--gamut--cx-rx,0), var(--gamut--cx-ry,0), var(--gamut--cx-rz,0)) / 255); --gamut--cx-mn: calc(${gamExp('var(--gamut--cx-lmn,0)')} + ${is8} * min(var(--gamut--cx-rx,0), var(--gamut--cx-ry,0), var(--gamut--cx-rz,0)) / 255); --gamut--cx-dr: max(0, sign(max(${lin[1]}, ${lin[2]}) - ${lin[0]})); --gamut--cx-db: max(0, sign(${lin[2]} - max(${lin[0]}, ${lin[1]}))); --gamut--cx-h6: calc(${h6}); }`,
    `${subSel(['xyz-d50', 'prophoto-rgb', 'lab', 'lch'])} { ${XYZ.map((c, i) => `--gamut-xyz-d50-${c}: calc(${d50Raw[i]});`).join(' ')} }`,
    `${subSel(['prophoto-rgb'])} { ${S8.map((c, i) => `--gamut--cx-pr${c}: calc(${proRaw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-prophoto-rgb-${c}: calc(${gamPro(proLin[i])});`).join(' ')} }`,
    `${subSel(['lab', 'lch'])} { ${XYZ.map((c, i) => `--gamut--cx-f${c}: calc(${fRaw[i]});`).join(' ')} --gamut-lab-l: calc(116 * ${f[1]} - 16); --gamut-lab-a: calc(500 * (${f[0]} - ${f[1]})); --gamut-lab-b: calc(200 * (${f[1]} - ${f[2]})); }`,
    `${subSel(['oklch'])} { --gamut-oklch-l: ${ok[0]}; --gamut-oklch-c: hypot(${ok[1]}, ${ok[2]}); --gamut-oklch-h: ${hue(ok[2], ok[1])}; }`,
    `${subSel(['lch'])} { --gamut-lch-l: var(--gamut-lab-l); --gamut-lch-c: hypot(var(--gamut-lab-a), var(--gamut-lab-b)); --gamut-lch-h: ${hue('var(--gamut-lab-b)', 'var(--gamut-lab-a)')}; }`,
    `${subSel(['hsl'])} { --gamut-hsl-h: ${hslH}; --gamut-hsl-s: calc(100 * ${satAbs}); --gamut-hsl-l: calc(50 * (${mx} + ${mn})); }`,
    `${subSel(['hwb'])} { --gamut-hwb-h: ${hueOnly}; --gamut-hwb-w: calc(100 * ${mn}); --gamut-hwb-b: calc(100 * (1 - ${mx})); }`,
  ];

  const hostProbe = `.gamut-color-extract { --gamut--cx-q1: ${readbackSource('var(--gamut--cx-p1)', 'xyz')}; --gamut--cx-q2: ${readbackSource('var(--gamut--cx-p2)', 'xyz')}; --gamut--cx-q8: ${readbackSource('var(--gamut--cx-s8)', 'srgb')}; }`;
  const sharedRule = `:is(.gamut-color-extract, .gamut-color-extract-read) {\n  ${spaceBlocks.join('\n  ')}\n}`;
  const ifBlock = `${IF_SUPPORTS} {\n  .gamut-color-extract { ${[...readIf, ...l8Decls, ...ifPartsDecls].join(' ')} }\n  :is(.gamut-color-extract, .gamut-color-extract-read):is(.gamut-extract-srgb-linear, .gamut-extract-hsl, .gamut-extract-hwb) { ${S8.map((c) => `--gamut-srgb-linear-${c}: if(${isFloat}: var(--gamut--cx-sl${c},0); else: var(--gamut--cx-e8${c},0));`).join(' ')} }\n}`;
  const noIfBlock = `${NOT_IF_SUPPORTS} {\n  .gamut-color-extract-read {\n    ${readNoIfLow.join(' ')} ${l8Decls.join(' ')} ${byteOutDecls.join(' ')}\n    @container (not ${opaque}) and (not ${alphaOpaque}) { ${alphaNoIfDecl} }\n    @container (not ${opaque}) and (not ${isByte}) { ${readNoIfHi.join(' ')} ${floatNoIfDecls.join(' ')} }\n    ${containerRules.join('\n    ')}\n  }\n  .gamut-color-extract-read:is(.gamut-extract-srgb-linear, .gamut-extract-hsl, .gamut-extract-hwb) { ${S8.map((c) => `--gamut-srgb-linear-${c}: var(--gamut--cx-e8${c},0);`).join(' ')} }\n  @container (not ${opaque}) and (not ${isByte}) {\n    .gamut-color-extract-read:is(.gamut-extract-srgb-linear, .gamut-extract-hsl, .gamut-extract-hwb) { ${S8.map((c) => `--gamut-srgb-linear-${c}: var(--gamut--cx-sl${c},0);`).join(' ')} }\n  }\n}`;

  return [hostProbe, sharedRule, ifBlock, noIfBlock];
}

// ---- Exact Export Contract ----

// Builder options per part, for costing a variant through the real build in memory (lab/solver-sweeps/newton/cost.mjs).
// Empty in the shipped build: every builder then runs on its defaults.
export const ANALYSIS_VARIANTS = {};

export function buildAnalysisDags() {
  const map = new Map();

  // 1. minde-3d
  map.set('minde-3d', {
    dag: buildMinde3dDag(ANALYSIS_VARIANTS['minde-3d']),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: ANALYSIS_VARIANTS['minde-3d']?.maxBarriers ?? 10 },
    clsOpts: {
      selector: '.gamut-minde-3d',
      prefix: '--gamut--hm-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
      extraRegisters: [{ name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, inherits: false, initial: 'srgb' }],
      extraRules: [`.gamut-minde-3d { ${GMA_TARGET_PROP}: var(--gamut-target); }`],
    },
    fnOpts: {
      fnName: '--gamut-minde-3d',
      args: ['--gamut-in', '--gamut-wl none'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 2. ciede2000-fit
  map.set('ciede2000-fit', {
    dag: buildCiede2000FitDag(ANALYSIS_VARIANTS['ciede2000-fit']),
    fnDag: buildCiede2000FitDag({ ...ANALYSIS_VARIANTS['ciede2000-fit'], asFunction: true }),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: ANALYSIS_VARIANTS['ciede2000-fit']?.maxBarriers ?? 20 },
    fnScheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: ANALYSIS_VARIANTS['ciede2000-fit']?.fnMaxBarriers ?? 24 },
    clsOpts: {
      selector: '.gamut-ciede2000-fit',
      prefix: '--gamut--c2-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
      extraRegisters: [{ name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, inherits: false, initial: 'srgb' }],
      extraRules: [`.gamut-ciede2000-fit { ${GMA_TARGET_PROP}: var(--gamut-target); }`],
    },
    fnOpts: {
      fnName: '--gamut-ciede2000-fit',
      args: ['--gamut-in'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 3. cam16-fit
  map.set('cam16-fit', {
    dag: buildCam16FitDag(ANALYSIS_VARIANTS['cam16-fit']),
    // The function engines keep alpha precision through the mix. Share
    // the standard half-range expression with the other functions there.
    fnDag: buildCam16FitDag({ ...ANALYSIS_VARIANTS['cam16-fit'], asFunction: true }),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 19 },
    clsOpts: {
      selector: '.gamut-cam16-fit',
      prefix: '--gamut--uc-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
      extraRegisters: [{ name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, inherits: false, initial: 'srgb' }],
      extraRules: [`.gamut-cam16-fit { ${GMA_TARGET_PROP}: var(--gamut-target); }`],
    },
    fnOpts: {
      fnName: '--gamut-cam16-fit',
      args: ['--gamut-in'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 4. paint-unmix
  const puPubW = [{ name: '--gamut-w4', expr: 'max(0, 100 - var(--gamut-w1) - var(--gamut-w2) - var(--gamut-w3))' }];
  const puRb = emitBitReadback({
    cls: '.gamut-paint-unmix',
    resVar: 'var(--gamut--rb-o)',
    probePrefix: '--gamut--pu-p',
    extraChildDecls: puPubW,
    specs: [
      { outProp: '--gamut-w1', bits: 4, min: 0, max: 100, chExpr: 'r', rawInt: true },
      { outProp: '--gamut-w2', bits: 4, min: 0, max: 100, chExpr: 'g', rawInt: true },
      { outProp: '--gamut-w3', bits: 4, min: 0, max: 100, chExpr: 'b', rawInt: true },
    ],
  });
  map.set('paint-unmix', {
    dag: buildPaintUnmixDag(),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 13 },
    clsOpts: {
      selector: '.gamut-paint-unmix',
      prefix: '--gamut--pu-',
      publicRegisters: [
        { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
        { name: '--gamut-w1', syntax: '<number>', inherits: true, initial: '25' },
        { name: '--gamut-w2', syntax: '<number>', inherits: true, initial: '25' },
        { name: '--gamut-w3', syntax: '<number>', inherits: true, initial: '25' },
        { name: '--gamut-w4', syntax: '<number>', inherits: true, initial: '25' },
      ],
      extraRegisters: [
        { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' },
      ],
      extraRules: formatBitReadbackCss(puRb, { cls: '.gamut-paint-unmix', emitIf: true, extraIfDecls: puPubW }),
    },
    fnOpts: {
      fnName: '--gamut-paint-unmix',
      args: ['--gamut-in', '--gamut-1 none', '--gamut-2 none', '--gamut-3 none', '--gamut-4 none'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 5. color-extract (no @function in registry.mjs)
  map.set('color-extract', {
    dag: buildColorExtractDag(),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 0 },
    clsOpts: {
      selector: '.gamut-color-extract',
      prefix: '--gamut--cx-',
      publicRegisters: [],
      extraRegisters: [
        { name: '--gamut--cx-res', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--cx-e', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--cx-s8', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--cx-p1', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--cx-p2', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--cx-p1x', syntax: '<number>', inherits: false, initial: '0' },
        { name: '--gamut--cx-p1y', syntax: '<number>', inherits: false, initial: '0' },
        { name: '--gamut--cx-p1z', syntax: '<number>', inherits: false, initial: '0' },
        { name: '--gamut--cx-p2e', syntax: '<number>', inherits: false, initial: '0' },
      ],
      extraRules: buildColorExtractReadbackRules(),
    },
    fnOpts: null,
  });

  // 6. delta-e
  const deDag = buildDeltaEDag();
  const deFnThunks = buildDeltaEFnThunks();
  map.set('delta-e', {
    dag: deDag,
    fnThunks: deFnThunks,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 0 },
    clsOpts: {
      selector: '.gamut-delta-e',
      prefix: '--gamut--de-',
      publicRegisters: [
        { name: '--gamut-de2000', syntax: '<number>', inherits: true, initial: '0' },
        { name: '--gamut-deok', syntax: '<number>', inherits: true, initial: '0' },
        { name: '--gamut-de76', syntax: '<number>', inherits: true, initial: '0' },
      ],
      extraRegisters: [
        { name: '--gamut--de-g', syntax: '<color>', inherits: false, initial: 'lab(0 0 0)' },
        { name: '--gamut--rb-d', syntax: '<color>', inherits: false, initial: 'transparent' },
      ],
      extraRules: formatBitReadbackCss(deDag.meta.rb, { cls: '.gamut-delta-e', emitIf: false }),
    },
    fnOpts: {
      fnName: '--gamut-delta-e',
      outProp: '--gamut-de2000',
      returnType: '<number>',
      fallback: '0',
      args: ['--gamut-de-a', '--gamut-de-b', '--gamut-metric: de2000'],
    },
  });

  return map;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const brotli11 = (s) => brotliCompressSync(Buffer.from(s), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;

// Pool private transparent <color> barriers across FL4 bank-o parts into fixed-ABI --gamut--v0..vN
function poolBankORegisters(css, registers) {
  const poolTargets = registers.filter(
    (r) => !r.inherits && r.syntax === '<color>' && r.initial === 'transparent' && r.name !== '--gamut--res' && !r.name.startsWith('--gamut--rb-'),
  );
  let out = css;
  const rename = new Map();
  poolTargets.forEach((r, idx) => {
    const slot = `--gamut--v${idx}`;
    if (r.name !== slot) rename.set(r.name, slot);
  });
  // Replace longest names first to avoid prefix overlap
  for (const [oldName, newName] of [...rename.entries()].sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(new RegExp(`${escapeRe(oldName)}(?![\\w-])`, 'g'), newName);
  }
  return out;
}

// Strip @property rules from part CSS chunks, deduplicate them once at top of bundle
function hoistAndDedupeProperties(chunks) {
  const props = new Map();
  const bodies = [];
  const propRe = /^@property\s+(--[\w-]+)\s*\{[^}]+\}\s*$/gm;
  for (const chunk of chunks) {
    const stripped = chunk.replace(propRe, (line, name) => {
      if (!props.has(name)) props.set(name, line.trim());
      return '';
    }).replace(/\n{3,}/g, '\n\n').trim();
    if (stripped) bodies.push(stripped);
  }
  const propLines = [...props.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, line]) => line);
  return {
    css: [...propLines, ...bodies].join('\n'),
    propertyCount: propLines.length,
  };
}

// Collapse delta-e's supports('if') indirection locals (--gamut--de-m0/1/2) directly onto public outputs
// inside @supports (color: if(...)) while keeping evalDag() outputs intact on deDag.
function flattenDeltaEIfSelect(css) {
  const map = new Map();
  let out = css.replace(/(--gamut-de(?:2000|ok|76)):\s*var\((--gamut--de-m\d+)\);?\s*/g, (_, pub, priv) => {
    map.set(priv, pub);
    return '';
  });
  for (const [priv, pub] of map) {
    out = out.replace(new RegExp(`${escapeRe(priv)}:\\s*0(?:\\.0*)?;?\\s*`, 'g'), '');
    out = out.replace(new RegExp(`${escapeRe(priv)}(?![\\w-])`, 'g'), pub);
  }
  return out;
}

// One repair for the five readers of --gamut-in. Missing input invalidates
// the shared result, leaving each class's own default. Only the comparison
// sees the rounded register. The solver still reads the original floats.
const linearParts = ['paint-unmix', 'color-extract'];
const hueInput = part => GMA_PARTS.has(part) ? '--gamut--fixed-xyz'
  : part === 'paint-unmix' ? '--gamut--fixed-linear'
  : part === 'color-extract' ? '--gamut--fixed-extract' : null;

function analysisHueRule() {
  const selectors = names => [...names].map(p => '.gamut-' + p).join(', ');
  const src = 'var(--gamut-in)';
  // In Chrome and WebKit CAM16 reads XYZ directly, where missing red in sRGB survives as missing X.
  // A 0%-weight `srgb-linear calc(c + 0)` mix fills ONLY missing XYZ channels (0% weight keeps exact
  // `oklch -> xyz` on normal inputs in Blink while skipping OKLab cbrt conversions).
  const fillXYZ = color => `color-mix(in xyz, color(from ${color} xyz x y z / 1), color(from ${src} srgb-linear calc(r + 0) calc(g + 0) calc(b + 0) / 1) 0%)`;
  const greyHop = `color-mix(in oklab, oklch(from ${src} l c calc(h) / sign(c - .000001)), lch(from ${src} l c calc(h) / calc(1 / max(1073741824, l))))`;
  const linGrey = `color(from color-mix(in srgb-linear, color(from ${greyHop} srgb-linear r g b / none), color(from ${src} srgb-linear none none none / calc(.5 + .5 * alpha))) srgb-linear calc(r + 0) calc(g + 0) calc(b + 0) / calc(2 * alpha - 1))`;
  const isGrey = 'style(--gamut--res: color(srgb-linear 0 0 0))';
  const isGreyCx = 'style(--gamut--cx-res: color(srgb-linear 0 0 0))';
  const gmaNoCam = [...GMA_PARTS].filter((p) => p !== 'cam16-fit');
  return `${IF_SUPPORTS} { .gamut-cam16-fit { --gamut--fixed-xyz: ${fillXYZ(src)}; } }
  ${IF_SUPPORTS} and ${APPLE_SYSTEM_FONT} {
    ${selectors([...GMA_PARTS, 'paint-unmix'])} {
      --gamut--res: ${hueFlag(SEED)};
    }
    .gamut-color-extract {
      --gamut--cx-res: ${hueFlag(SEED)};
      --gamut--fixed-extract: if(${isGreyCx}: ${linGrey}; else: ${src});
    }
    ${selectors(gmaNoCam)} {
      --gamut--fixed-xyz: if(${isGrey}: ${fillXYZ(greyHop)}; else: ${src});
    }
    .gamut-cam16-fit {
      --gamut--fixed-xyz: if(${isGrey}: ${fillXYZ(greyHop)}; else: ${fillXYZ(src)});
    }
    .gamut-paint-unmix {
      --gamut--fixed-linear: if(${isGrey}: ${linGrey}; else: ${src});
    }
  }`;
}

// Safe CSS compaction: removes redundant spaces around punctuation and * / while strictly
// preserving spaces around + and - (required inside CSS calc()) and inside strings.
function compactCss(css) {
  return css
    .replace(/\n\s*/g, '\n')
    .replace(/\s*([{};,])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/\s*\*\s*/g, '*')
    .replace(/\s*\/\s*/g, '/')
    .replace(/;}/g, '}')
    .replace(/(?<!:)\b(and|not|or)\(/g, '$1 (')
    .trim();
}

// Bypass RGBE float packer on exact 8-bit sRGB inputs in Chrome/WebKit.
// Keep --gamut--cx-s8 directly in srgb (0..255) on the fast path so byte inputs skip
// srgb->xyz, --gamut--cx-e, --gamut--cx-p1, --gamut--cx-p2, and --gamut--cx-p2e completely.
function patchColorExtractFastIf(css) {
  const grab = (name) => css.match(new RegExp(`(${escapeRe(name)}:\\s*)([^;]+)(;)`));
  const me = grab('--gamut--cx-e');
  const ms8 = grab('--gamut--cx-s8');
  const ms8d = grab('--gamut--cx-s8d');
  const m1 = grab('--gamut--cx-p1');
  const m2 = grab('--gamut--cx-p2');
  const m1f = grab('--gamut--cx-p1f');
  const m2f = grab('--gamut--cx-p2f');
  const m2b = grab('--gamut--cx-p2b');
  if (!m1 || !m2 || !ms8 || !ms8d || !m1f || !m2f || !m2b) return css;
  let out = css
    .replace(m1[0], '')
    .replace(m2[0], '')
    .replace(ms8[0], '')
    .replace(ms8d[0], '')
    .replace(m1f[0], '')
    .replace(m2f[0], '')
    .replace(m2b[0], '');
  if (me) out = out.replace(me[0], '');
  const eVal = me ? me[2].trim() : null;
  const s8Val = ms8[2].trim();
  const s8dVal = ms8d[2].trim();
  const p1Val = m1[2].trim();
  const p2Val = m2[2].trim();
  const p1fVal = m1f[2].trim();
  const p2fVal = m2f[2].trim();
  const p2bVal = m2b[2].trim();
  const noIfDecls = [
    `--gamut--cx-s8: ${s8Val};`,
    ...(eVal ? [`--gamut--cx-e: ${eVal};`] : []),
    `--gamut--cx-p1: ${p1Val};`,
    `--gamut--cx-p2: ${p2Val};`,
  ].join(' ');
  const ifDecls = [
    `--gamut--cx-s8: ${s8dVal};`,
    '--gamut--cx-is8: if(style(--gamut--cx-s8: color(from var(--gamut--cx-q8) / calc(1 - alpha * max(0, r - 255)))): 1; style(--gamut--cx-s8: color(from var(--gamut--cx-q8) / 1)): 2; else: 0);',
    ...(eVal ? [`--gamut--cx-e: if(style(--gamut--cx-is8: 0): ${eVal}; else: initial);`] : []),
    `--gamut--cx-p1: if(style(--gamut--cx-is8: 0): ${p1fVal}; else: initial);`,
    `--gamut--cx-p2: if(style(--gamut--cx-is8: 1): initial; style(--gamut--cx-is8: 2): ${p2bVal}; else: ${p2fVal});`,
  ].join('\n    ');
  return `${out}\n${NOT_IF_SUPPORTS} {\n  .gamut-color-extract { ${noIfDecls} }\n}\n${IF_SUPPORTS} {\n  .gamut-color-extract {\n    ${ifDecls}\n  }\n}`;
}

// Collapse disjoint 2-arg nested `color-mix(in S, A, color-mix(in S, B, C))` and
// `color-mix(in S, color-mix(in S, A, B), C)` into 1 single 3-arg `color-mix(in S, A, B, C)`
// for WebKit 27.2 & Firefox 162 behind `@supports (color: color-mix(in xyz, red, red, red))`.
function collapseDisjointMix3(val) {
  const splitArgs = (str) => {
    const out = [];
    let cur = '', d = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === '(') d++;
      else if (ch === ')') d--;
      if (ch === ',' && d === 0) { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const parseMix = (expr) => {
    if (!expr.startsWith('color-mix(') || !expr.endsWith(')')) return null;
    let d = 0;
    for (let i = 9; i < expr.length; i++) {
      if (expr[i] === '(') d++;
      else if (expr[i] === ')' && --d === 0) {
        if (i !== expr.length - 1) return null;
        break;
      }
    }
    const args = splitArgs(expr.slice(10, -1));
    if (args.length !== 3 || !args[0].startsWith('in ')) return null;
    if (args.slice(1).some((x) => /%\s*$/.test(x))) return null;
    return { space: args[0], a: args[1], b: args[2] };
  };
  const rewrite = (s) => {
    let out = '', i = 0;
    while (i < s.length) {
      const idx = s.indexOf('color-mix(', i);
      if (idx < 0) { out += s.slice(i); break; }
      out += s.slice(i, idx);
      let d = 0, end = -1;
      for (let j = idx + 9; j < s.length; j++) {
        if (s[j] === '(') d++;
        else if (s[j] === ')' && --d === 0) { end = j; break; }
      }
      if (end < 0) { out += s.slice(idx); break; }
      const raw = s.slice(idx, end + 1);
      const m = parseMix(raw);
      if (!m) {
        out += raw.slice(0, 10) + rewrite(raw.slice(10, -1)) + ')';
      } else {
        const a = rewrite(m.a), b = rewrite(m.b);
        const ma = parseMix(a), mb = parseMix(b);
        if (ma && ma.space === m.space && !ma.a.startsWith('color-mix(') && !ma.b.startsWith('color-mix(') && !b.startsWith('color-mix(')) {
          out += `color-mix(${m.space}, ${ma.a}, ${ma.b}, ${b})`;
        } else if (mb && mb.space === m.space && !mb.a.startsWith('color-mix(') && !mb.b.startsWith('color-mix(') && !a.startsWith('color-mix(')) {
          out += `color-mix(${m.space}, ${a}, ${mb.a}, ${mb.b})`;
        } else {
          out += `color-mix(${m.space}, ${a}, ${b})`;
        }
      }
      i = end + 1;
    }
    return out;
  };
  return rewrite(val);
}

function appendGmaMix3Css(partCss, selector) {
  const re = new RegExp(`^(${escapeRe(selector)}\\s*\\{\\s*)([^}]+)(\\s*\\})`, 'm');
  const m = re.exec(partCss);
  if (!m) return partCss;
  const decls = [];
  let cur = '', d = 0;
  for (let i = 0; i < m[2].length; i++) {
    const ch = m[2][i];
    if (ch === '(') d++;
    else if (ch === ')') d--;
    if (ch === ';' && d === 0) { if (cur.trim()) decls.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) decls.push(cur.trim());
  const mix3 = [];
  for (const dec of decls) {
    const idx = dec.indexOf(':');
    if (idx < 0) continue;
    const k = dec.slice(0, idx).trim(), v = dec.slice(idx + 1).trim();
    // Only collapse gram/rhs norms (`none` disjoint channels) on `--gamut--v*` (skipping `--gamut-out` avoids duplicating 2.5 KB!).
    if (!/^--gamut--v\d+$/.test(k)) continue;
    const isNorms = v.includes('none none ') && (v.includes(' none none') || v.includes(' none '));
    if (!isNorms) continue;
    const c3 = collapseDisjointMix3(v);
    if (c3 !== v) mix3.push(`${k}: ${c3};`);
  }
  if (!mix3.length) return partCss;
  return `${partCss}\n@supports (color: color-mix(in xyz, red, red, red)) {\n  ${selector} { ${mix3.join(' ')} }\n}`;
}

export function compileAnalysisBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildAnalysisDags();
  const fnByPart = new Map();
  const classChunksByPart = new Map();
  const partStats = {};

  for (const part of ANALYSIS_PARTS) {
    const entry = dags.get(part);
    const { dag, scheduleOpts, clsOpts, fnOpts } = entry;

    // a metric (delta-e, contrast-score) may sit on one element with a text part and another metric, so it borrows none
    const sched = scheduleDag(dag, BANK_O_PARTS.has(part) ? { ...scheduleOpts, bankSlots: { ...sharedBankSlots('o', clsOpts.extraRegisters), num: 0 } } : scheduleOpts);
    const clsOut = lowerClass(dag, sched, { ...clsOpts, sharedHue: hueInput(part) });
    let partCss = BANK_O_PARTS.has(part) ? poolBankORegisters(clsOut.css, clsOut.registers) : clsOut.css;
    if (GMA_PARTS.has(part)) {
      partCss = partCss.replaceAll('var(--gamut-target, srgb)', `var(${GMA_TARGET_PROP})`);
      if (part === 'ciede2000-fit') partCss = appendGmaMix3Css(partCss, clsOpts.selector);
    }
    if (part === 'delta-e') {
      partCss = flattenDeltaEIfSelect(partCss);
    } else if (part === 'color-extract') {
      partCss = patchColorExtractFastIf(partCss);
    }
    classChunksByPart.set(part, partCss);

    let maxBarrierDepth = -1;
    if (fnOpts) {
      if (part === 'delta-e') {
        // Call-by-need 3-thunk split: ok and 76 calls skip the entire 18-stage CIEDE2000 Lab/LCh/trig tree;
        // de2000 calls skip OKLab, CIE76, and 2 outer color-mix() hops.
        const lowerDeQ = (mDag, fnTag) => {
          const mSched = scheduleDag(mDag, { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 });
          return lowerFn(mDag, mSched, pool, {
            fnName: fnTag,
            outProp: '--gamut--de-q',
            returnType: '<color>',
            args: ['--gamut-de-a', '--gamut-de-b'],
            fallback: 'color(srgb-linear 0 0 0)',
          }).css;
        };
        const fn2000 = lowerDeQ(entry.fnThunks.de2000, '--gamut--de-2000-q');
        const fnOk = lowerDeQ(entry.fnThunks.ok, '--gamut--de-ok-q');
        const fn76 = lowerDeQ(entry.fnThunks.de76, '--gamut--de-76-q');
        const dispatchCss = `@function --gamut-delta-e(--gamut-de-a: initial, --gamut-de-b: initial, --gamut-metric: de2000) returns <number> {\n  result: 0;\n  @supports (color: if(style(--a: b): red)) and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) {\n    result: if(style(--gamut-metric: ok): calc(.005490196 * --gamut--rb-r8(--gamut--de-ok-q(var(--gamut-de-a), var(--gamut-de-b)))); style(--gamut-metric: 76): calc(.627451 * --gamut--rb-r8(--gamut--de-76-q(var(--gamut-de-a), var(--gamut-de-b)))); else: calc(.06253053 * --gamut--rb-r12(--gamut--de-2000-q(var(--gamut-de-a), var(--gamut-de-b)))));\n  }\n}`;
        fnByPart.set(part, `${readbackFunctions()}\n${fn2000}\n${fnOk}\n${fn76}\n${dispatchCss}`);
        maxBarrierDepth = 0;
      } else {
        const fnDag = entry.fnDag ?? dag;
        const fnSched = entry.fnDag ? scheduleDag(fnDag, entry.fnScheduleOpts ?? scheduleOpts) : sched;
        const fnOut = lowerFn(fnDag, fnSched, pool, fnOpts);
        fnByPart.set(part, fnOut.css);
        maxBarrierDepth = fnOut.maxBarrierDepth;
      }
    }

    partStats[part] = {
      ...sched.stats,
      safetyOk: sched.safety.ok,
      unsafeCount: sched.safety.unsafe.length,
      maxBarrierDepth,
    };
  }

  // Brotli-11 locality order: keep the face solvers together.
  const emitOrder = ['cam16-fit', 'minde-3d', 'ciede2000-fit', 'color-extract', 'paint-unmix', 'delta-e'];
  const classChunks = emitOrder.map((p) => classChunksByPart.get(p));
  const { css: rawClassCss, propertyCount } = hoistAndDedupeProperties([...classChunks, analysisHueRule()]);
  const classCss = compactCss(rawClassCss);
  const fnJoined = [pool.emit(), ...fnByPart.values()].join('\n');
  const stats = {
    rawBytes: Buffer.byteLength(classCss),
    brotli11Bytes: brotli11(classCss),
    propertyCount,
    containerCount: (classCss.match(/@container\b/g) ?? []).length,
    fnRawBytes: Buffer.byteLength(fnJoined),
    fnBrotli11Bytes: brotli11(fnJoined),
    parts: partStats,
  };

  return { classCss, fnByPart, pool, dags, stats };
}
