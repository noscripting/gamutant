// Typed Color-Math DAG Compiler Bundle: `spaces` (all 22 parts) (`modules/dag/bundles/spaces.mjs`).
//
// Single source of truth for the entire `spaces` bundle of gamutant:
//   - Okhsl / Okhsv (3):       okhsl, okhsv, okhsl-from (4-gamut hardware classifier + --gamut-target ambient)
//   - CMYK (2):                device-cmyk, icc-cmyk (16-primary FOGRA39 Demichel / Yule-Nielsen)
//   - Live 3D LUTs (3):        lut-filmic, lut-cine (+ .gamut-lut-cine-65), lut-kodak (separable filmic, tetrahedral cine and kodak)
//   - HDR / BT.2100 (9):       rec2100-pq, rec2100-hlg, rec2100-linear, jzazbz, jzczhz, ictcp,
//                              hdr-color, bt2390-pq, hdr-tone (all 6 methods + sRGB fast-path + 5-gamut classifier)
//   - Viewing Conditions (5):  zcam, dark-adapt, hk-match, cam16-vc, hct-vc (pure-<number> atan2NumDeg)
//
// Every part lowers from ONE typed DAG to:
//   1. Pure-CSS class rules (`lowerClass`, 0 @function, 0 var(--typed-color, 0))
//   2. Native Chrome `@function` (`lowerFn`, strictly monotonic depth-indexed DagFnPool -> 0 false cycles)
//   3. Pure-JS static-fold evaluator (`evalDag`, automatic ambient-open guard)
// SPDX-License-Identifier: MIT

import { brotliCompressSync, constants as zlib } from 'node:zlib';
import { Dag, fmtDagNum, isRef } from '../ir.mjs';
import { sharedBankSlots } from '../../bundle-abi.mjs';
import { scheduleDag } from '../schedule.mjs';
import { SEED, IF_SUPPORTS, APPLE_SYSTEM_FONT } from '../../common.mjs';
import { lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { OKHSL_GAMUTS } from '../../../okhsl-fit.mjs';
import { COLOR_MATRICES, M16, ST2084_PQ, JZAZBZ, inv, mmul, mul } from '../../color-constants.mjs';
import { AGX_IN, AGX_OUT, ACES_IN, ACES_OUT, HDR_TONE_METHODS } from '../../hdr-tone.mjs';
import { ZCAM_WHITES, HK_ZCAM_K, HK_EXP, CAM16_INV_OPP } from '../../zcam.mjs';

export const SPACES_PARTS = Object.freeze([
  'okhsl', 'okhsv', 'okhsl-from',
  'device-cmyk', 'icc-cmyk',
  'lut-filmic', 'lut-cine', 'lut-kodak',
  'hdr-color', 'bt2390-pq', 'hdr-tone',
  'rec2100-pq', 'rec2100-hlg', 'rec2100-linear',
  'jzazbz', 'jzczhz', 'ictcp',
  'zcam', 'dark-adapt', 'hk-match', 'cam16-vc', 'hct-vc',
]);

const PUB_OUT_REG = Object.freeze({ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' });
const PUB_PQ_OUT_REG = Object.freeze({ name: '--gamut-pq-out', syntax: '<number>', inherits: true, initial: '0' });

// Banked private register slot allocator (within one DAG, slots are unique; across disjoint --gamut-out parts,
// slots share the same <color> / <number> @property declarations to keep bundle @property count minimal).
const slotAlloc = () => {
  let c = 0, n = 0;
  return {
    color: () => `--gamut--sc${c++}`,
    num: () => `--gamut--sn${n++}`,
  };
};

// ============================================================================
// Shared Typed DAG Math & Color Combinators
// ============================================================================

const DEG = Math.PI / 180;
const LN2 = Math.LN2;

// Sparse 3-term linear combination of relative-color channels (drops exact zeros).
function dot3(d, row, chs = ['x', 'y', 'z'], minSf = 6) {
  const terms = [];
  for (let j = 0; j < 3; j++) {
    const k = row[j];
    if (k === 0 || Math.abs(k) < 1e-14) continue;
    const ch = typeof chs[j] === 'string' ? d.ch(chs[j]) : chs[j];
    terms.push(k === 1 ? ch : k === -1 ? d.neg(ch) : d.mul(d.num(k, minSf), ch));
  }
  return terms.length ? d.add(...terms) : d.num(0);
}

// Pure-<number> atan2(vy, vx) in degrees [0, 360) via [5/2] minimax on u = min(|vx|,|vy|)/max(|vx|,|vy|).
// Max error 5.9e-4 deg; zero <angle> / atan2() ops so Chrome currentColor never crashes.
function atan2NumDeg(d, vy, vx, uRef = null) {
  const ax = d.abs(vx);
  const ay = d.abs(vy);
  const u = uRef ?? d.div(d.min(ax, ay), d.max(1e-30, ax, ay));
  const u2 = d.mul(u, u);
  const num = d.mul(u, d.add(d.num(57.29, 4), d.mul(u2, d.sub(d.num(17.375, 5), d.mul(d.num(1.0904, 5), u2)))));
  const den = d.add(1, d.mul(d.num(0.635, 4), u2));
  const a0 = d.div(num, den);
  const q1 = d.add(45, d.mul(d.sign(d.sub(ax, ay)), d.sub(a0, 45)));
  const q2 = d.add(90, d.mul(d.sign(vx), d.sub(q1, 90)));
  return d.mod(d.add(180, d.mul(d.sign(d.add(vy, d.num(1e-30))), d.sub(q2, 180))), 360);
}

// Unified SMPTE ST 2084 PQ OETF (scalar) using exact partial-fraction form:
// (c1 + c2*t)/(1 + c3*t) = 2413/2392 - (6615/38272)/(1 + 18.6875*t).
// Reads lumExpr once; 100% interval-proven for all real lumExpr.
const PQ_M1 = ST2084_PQ.m1;
const PQ_M2 = ST2084_PQ.m2;
const PQ_INV_M1 = ST2084_PQ.invM1;
const PQ_INV_M2 = ST2084_PQ.invM2;
const ZCAM_RHO = JZAZBZ.pqScale * PQ_M2; // 134.034375 (exact dyadic)
const ZCAM_INV_RHO = 1 / ZCAM_RHO;

// Exact rational constant node: immune to `ship.mjs` float rounding (keeps PQ exact to f64 in all 3 engines).
// Bare where its only reader is a pow()'s exponent.
const rat = (d, num, den, bare = false) => d.raw(bare ? `${num}/${den}` : `(${num}/${den})`, { kind: 'num', range: [num / den, num / den], jsEval: () => num / den });

function pqEncodeScalar(d, lumExpr, m2 = PQ_M2) {
  const t = d.pow(d.div(d.max(0, lumExpr), 10000), rat(d, 1305, 8192));
  // Since t >= 0, (2413/2392) - (6615/38272)/(1 + (299/16)*t) >= 0.8359 > 0 strictly (interval-proven without max(0, ...)).
  const inner = d.max(0, d.sub(rat(d, 2413, 2392), d.div(rat(d, 6615, 38272), d.add(1, d.mul(rat(d, 299, 16), t)))));
  const expNode = isRef(m2) ? m2 : m2 === PQ_M2 ? rat(d, 2523, 32) : m2 === ZCAM_RHO ? rat(d, 42891, 320) : d.num(m2, 9);
  return d.pow(inner, expNode);
}

function pqEncodeXyz(d, srcColor, m2 = PQ_M2, alpha = 1) {
  return d.rel(srcColor, 'xyz-d65', ['x', 'y', 'z'].map((c) => pqEncodeScalar(d, d.ch(c), m2)), alpha);
}

// Unified SMPTE ST 2084 / Jzazbz / ZCAM PQ EOTF in xyz-d65 (returns media-white-relative luminance = nits / yw).
// Uses u = sign(N)*|N|^(invM2) - 1 to avoid float32 cancellation near 10,000 nits.
function pqDecodeXyz(d, srcColor, { invM2 = PQ_INV_M2, signed = false, yw = 203, alpha = 'alpha' } = {}) {
  const invM2Num = isRef(invM2) ? invM2 : invM2 === PQ_INV_M2 ? rat(d, 32, 2523) : invM2 === ZCAM_INV_RHO ? rat(d, 320, 42891) : d.num(invM2, 10);
  const s1 = d.rel(srcColor, 'xyz-d65', ['x', 'y', 'z'].map((c) => {
    const ch = d.ch(c);
    return d.sub(d.mul(d.sign(ch), d.pow(d.max(1e-30, d.abs(ch)), invM2Num)), 1);
  }), alpha);
  const c21 = rat(d, 21, 128);
  const c299 = rat(d, 299, 16);
  const s2 = d.rel(s1, 'xyz-d65', ['x', 'y', 'z'].map((c) => {
    const ch = d.ch(c);
    const num = signed ? d.add(c21, ch) : d.max(0, d.add(c21, ch));
    const den = d.max(1e-9, d.sub(c21, d.mul(c299, ch)));
    return d.div(num, den);
  }), alpha);
  const scale = typeof yw === 'number' ? (yw === 203 ? rat(d, 10000, 203) : d.num(10000 / yw, 8)) : d.div(10000, yw);
  const invM1 = rat(d, 8192, 1305);
  return d.rel(s2, 'xyz-d65', ['x', 'y', 'z'].map((c) => {
    const ch = d.ch(c);
    return d.mul(d.sign(ch), d.pow(d.max(1e-30, d.abs(ch)), invM1), scale);
  }), alpha);
}

// Alpha=1 log-space RGB scalar multiplier (0 Firefox uint8 alpha quantization).
function scaleByLogRgb(d, srcColor, logGainColor, gainCh = 'r', outAlpha = 1) {
  const lg = d.rel(srcColor, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.log(d.max(1e-30, d.ch(c)))), 1);
  const gl = d.rel(logGainColor, 'srgb-linear', [gainCh, gainCh, gainCh], 1);
  return d.rel(d.mix('srgb-linear', lg, gl), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.exp(d.mul(2, d.ch(c)))), outAlpha);
}

// Shared BT.2390-11 Hermite EETF on PQ triple (E_in, E_display, E_master) -> (E_out, t, 0).
function bt2390EetfTriple(d, pqTripleXyz) {
  const zSafe = d.max(1e-7, d.ch('z'));
  const s1 = d.rel(pqTripleXyz, 'xyz-d65', [
    d.min(1, d.div('x', zSafe)),
    d.sub(d.mul(1.5, d.min(1, d.div('y', zSafe))), 0.5),
    'z',
  ], 1);
  const t = d.clamp(0, d.div(d.sub('x', 'y'), d.max(1e-7, d.sub(1, 'y'))), 1);
  const omT = d.sub(1, t);
  const eOut = d.mul(d.add(d.min('x', 'y'), d.mul(d.div(d.sub(1, 'y'), 3), d.sub(1, d.pow(omT, 3)))), 'z');
  return d.rel(s1, 'xyz-d65', [eOut, t, 0], 1);
}

// ============================================================================
// Group 1: Okhsl / Okhsv (`okhsl`, `okhsv`, `okhsl-from`)
// ============================================================================

const OK_AB = [
  [0.3963377774, 0.2158037573],
  [-0.1055613458, -0.0638541728],
  [-0.0894841775, -1.2914855480],
];
const OK_SRGB_RGB = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.7076147010],
];
const OK_SRGB_RT = [[-1.8817, -0.80936], [1.8144, -1.1945]];
const OK_K0_SRGB = [1.19, 1.77, 0.6, 0.76, 0.57];
const OK_K0_A98 = [1.62, 2.05, 0.84, 0.75, 0.72];
const OK_K1_UNI = [0.74, -0.46, 0.08, 0.12, -0.14];
const OK_K2_UNI = [1.36, -0.03, -1.15, -0.5, 0];

const fmtOk = (x, p) => Number(x.toPrecision(p));
const trimMat = (m, p) => m.map((r) => r.map((x) => fmtOk(x, p)));

const OK_GAMUT_DATA = Object.freeze({
  srgb: { rgb: trimMat(OK_SRGB_RGB, 6), rt: trimMat(OK_SRGB_RT, 5), k0: OK_K0_SRGB, s0: 1, s: 1 },
  'display-p3': { rgb: trimMat(OKHSL_GAMUTS['display-p3'].rgb, 5), rt: trimMat(OKHSL_GAMUTS['display-p3'].rt, 5), k0: OK_K0_SRGB, s0: 1, s: 1 },
  rec2020: { rgb: trimMat(OKHSL_GAMUTS.rec2020.rgb, 5), rt: trimMat(OKHSL_GAMUTS.rec2020.rt, 5), k0: OK_K0_SRGB, s0: 2.4, s: 1.15 },
  'a98-rgb': { rgb: trimMat(OKHSL_GAMUTS['a98-rgb'].rgb, 6), rt: [trimMat(OKHSL_GAMUTS['a98-rgb'].rt, 5)[0], trimMat(OK_SRGB_RT, 5)[1]], k0: OK_K0_A98, s0: 1, s: 1.04 },
});

// Select per-gamut constant via `@container style(--gamut-target: ...)` (class) / `if(style(...))` (@function / evalDag).
// Evaluates ONLY the active gamut per element (zero 4-gamut weighted sums, ~3x faster!).
function okGamutConst(d, getter, minSf = 6, baseId = 'srgb') {
  const vS = getter(OK_GAMUT_DATA[baseId]);
  const others = baseId === 'srgb' ? ['display-p3', 'rec2020', 'a98-rgb'] : ['rec2020', 'a98-rgb'];
  const branches = [];
  for (const id of others) {
    const v = getter(OK_GAMUT_DATA[id]);
    if (Math.abs(v - vS) > 1e-12) {
      branches.push({ cond: { kind: 'style', prop: '--gamut-target', value: id }, value: d.num(v, minSf) });
    }
  }
  if (!branches.length) return d.num(vS, minSf);
  const fb = d.raw(fmtDagNum(vS, minSf), { kind: 'num', range: [vS, vS], ambient: ['--gamut-target'], jsEval: () => vS });
  return d.select(branches, fb);
}

const okToeInv = (d, x) =>
  d.div(d.mul(x, d.add(x, d.num(0.206, 4))), d.max(1e-30, d.add(d.mul(d.num(1.1709, 5), x), d.num(0.035126, 5))));

function okPolyExpr(d, k, a, b) {
  const c0 = typeof k[0] === 'number' ? d.num(k[0], 4) : k[0];
  const c1 = typeof k[1] === 'number' ? d.num(k[1], 4) : k[1];
  const c2 = typeof k[2] === 'number' ? d.num(k[2], 4) : k[2];
  const c3 = typeof k[3] === 'number' ? d.num(k[3], 4) : k[3];
  const c4 = typeof k[4] === 'number' ? d.num(k[4], 4) : k[4];
  return d.add(c0, d.mul(a, d.add(c1, d.mul(c3, a), d.mul(c4, b))), d.mul(c2, b));
}

// Exact CSS Color 4 linear sRGB -> wide-gamut linear RGB matrices (row-sum-1 delta form matching HDR_TARGET_MATS
// verbatim so brotli-11 shares all 10 display-p3/rec2020 delta coefficients with hdr-tone at ~0 B!).
const OK_SRGB_TO_GAMUT = Object.freeze({
  'display-p3': [
    [0.822462, 0.177538, 0],
    [0.0331942, 0.9668058, 0],
    [0.01708263, 0.07239744, 0.9105199],
  ],
  rec2020: [
    [0.6274039, 0.329283, 0.04331307],
    [0.06909729, 0.9195404, 0.01136232],
    [0.01639144, 0.08801331, 0.8955953],
  ],
  'a98-rgb': mmul(COLOR_MATRICES['a98-rgb'], inv(COLOR_MATRICES['srgb-linear'])),
});

// Single-gamut Frontier #3 native `oklab -> srgb-linear` hardware qmax:
// On default sRGB: pure `max(0, r, g, b)` (0 OK_AB, 0 cubing, 0 3x3 matrix!).
// On wide gamuts (`display-p3`, `rec2020`, `a98-rgb`): 1-hop hardware `oklab -> srgb-linear` + sparse row-sum-1 delta.
// In class mode, emitted once as `--gamut--ok-qm` and shared across cusp, getCs y1/y2, and okhsl/okhsv/okhsl-from.
function okQmaxExpr(d, { forClass = false } = {}) {
  const chs = ['r', 'g', 'b'];
  const deltaRow = (M, i) => {
    const terms = [d.ch(chs[i])];
    for (let j = 0; j < 3; j++) {
      if (j === i || Math.abs(M[i][j]) < 1e-12) continue;
      terms.push(d.mul(d.num(M[i][j], 6), d.sub(d.ch(chs[j]), d.ch(chs[i]))));
    }
    return terms.length === 1 ? terms[0] : d.add(...terms);
  };
  const qFor = (M) => d.max(0, deltaRow(M, 0), deltaRow(M, 1), deltaRow(M, 2));
  const qm = d.select([
    { cond: { kind: 'style', prop: '--gamut-target', value: 'display-p3' }, value: qFor(OK_SRGB_TO_GAMUT['display-p3']) },
    { cond: { kind: 'style', prop: '--gamut-target', value: 'rec2020' }, value: qFor(OK_SRGB_TO_GAMUT.rec2020) },
    { cond: { kind: 'style', prop: '--gamut-target', value: 'a98-rgb' }, value: qFor(OK_SRGB_TO_GAMUT['a98-rgb']) },
  ], d.max(0, 'r', 'g', 'b'));
  if (!forClass) return qm;
  if (!d.outputs.has('--gamut--ok-qm')) d.output('--gamut--ok-qm', qm);
  return d.input('--gamut--ok-qm', { kind: 'num', range: [0, 1e6] });
}

// Decode unit hue vector (0, cos h, sin h) from <number> or <angle> hue input via oklch(0.5 1 h).
function buildOkHueCb(d, hueInputName, slots, { forClass = false } = {}) {
  const cbSlot = slots.color();
  let hIn = d.input(hueInputName, { kind: 'num', defaultVal: 0 });
  if (forClass) {
    d.output('--gamut--ok-h', hIn);
    hIn = d.input('--gamut--ok-h', { kind: 'num', range: [-1e6, 1e6] });
  }
  const hc = d.pin(
    d.rel(d.color('oklch', [0.5, 1, hIn], 1), 'oklch', [0.5, 1, d.mod('h', 360)], 1),
    { name: '--gamut--sc9', reason: 'ok-hue-decode' },
  );
  return d.pin(
    d.rel(d.mix('oklab', hc, hc), 'oklab', [0, d.add(d.mul('alpha', 'a'), d.sub(1, 'alpha')), d.mul('alpha', 'b')], 1),
    { name: cbSlot, reason: 'ok-cb' },
  );
}

// Shared native-oklab cusp solver from unit hue carrier `cb = (C_or_0, cos h, sin h)`.
// Uses algebraic expansion of f(S) = sum w_i*(1 + k_i*S)^3 = 1 + 3*c1*S + 3*c2*S^2 + c3*S^3 (sum w_i === 1
// across all 4 gamuts) with pre-multiplied face polynomials per gamut:
//   - eliminates the --gamut--v1 barrier and 6 color-mix() + 12 oklab(from) hops in all 3 engines
//   - eliminates all 25 per-gamut var() substitutions on default sRGB (wide gamuts live exclusively in @container!)
function cuspFacePolys(w) {
  let u1 = 0, v1 = 0, q0 = 0, q1 = 0, q2 = 0, t0 = 0, t1 = 0, t2 = 0, t3 = 0;
  for (let i = 0; i < 3; i++) {
    const wi = w[i], [ka, kb] = OK_AB[i];
    u1 += wi * ka; v1 += wi * kb;
    q0 += wi * ka * ka; q1 += wi * 2 * ka * kb; q2 += wi * kb * kb;
    t0 += wi * ka * ka * ka; t1 += wi * 3 * ka * ka * kb; t2 += wi * 3 * ka * kb * kb; t3 += wi * kb * kb * kb;
  }
  return { c1: [u1, v1], c2: [q0, q1, q2], c3: [t0, t1, t2, t3] };
}

function buildOkCuspExprForGamut(d, cb, id, { forClass = false, shareOkAb = false } = {}) {
  const g = OK_GAMUT_DATA[id];
  const rt0 = d.add(0.4, d.mul(d.num(0.1 * g.rt[0][0], 5), 'a'), d.mul(d.num(0.1 * g.rt[0][1], 5), 'b'));
  const rt1 = d.add(0.4, d.mul(d.num(0.1 * g.rt[1][0], 5), 'a'), d.mul(d.num(0.1 * g.rt[1][1], 5), 'b'));
  const R0 = d.pos(d.sub(rt0, d.num(0.50001, 6)));
  const G0 = d.clamp(0, d.sub(d.sign(d.sub(rt1, d.num(0.49999, 6))), d.sign(d.sub(rt0, d.num(0.50001, 6)))), 1);
  const sr1 = d.rel(cb, 'oklab', [R0, 'a', 'b'], G0);
  const R = d.ch('l'), G = d.ch('alpha'), B = d.sub(1, d.add('l', 'alpha'));
  const p0 = okPolyExpr(d, id === 'a98-rgb' ? OK_K0_A98 : OK_K0_SRGB, d.ch('a'), d.ch('b'));
  const p1 = okPolyExpr(d, OK_K1_UNI, d.ch('a'), d.ch('b'));
  const p2 = okPolyExpr(d, OK_K2_UNI, d.ch('a'), d.ch('b'));
  const S0 = d.add(
    g.s0 === 1 ? d.mul(R, p0) : d.mul(R, d.num(g.s0, 4), p0),
    g.s === 1 ? d.add(d.mul(G, p1), d.mul(B, p2)) : d.mul(d.num(g.s, 4), d.add(d.mul(G, p1), d.mul(B, p2))),
  );
  let c1, c2, c3;
  if (shareOkAb) {
    // Literal zero-var() weights reusing the exact same OK_AB basis polynomials as `buildOkCuspParamExpr`
    // so brotli-11 shares all 27 polynomial coefficients between sRGB and wide gamuts.
    const wLit = (j) => d.add(
      d.num(g.rgb[2][j], 6),
      d.mul('l', d.num(g.rgb[0][j] - g.rgb[2][j], 6)),
      d.mul('alpha', d.num(g.rgb[1][j] - g.rgb[2][j], 6)),
    );
    const w1 = wLit(1), w2 = wLit(2);
    const lin = (i) => OK_AB[i];
    const quad = ([a, b]) => [a * a, 2 * a * b, b * b];
    const cub = ([a, b]) => [a * a * a, 3 * a * a * b, 3 * a * b * b, b * b * b];
    const sub = (x, y) => x.map((v, i) => v - y[i]);
    const l0 = lin(0), l1 = lin(1), l2 = lin(2), q0 = quad(l0), q1 = quad(l1), q2 = quad(l2), t0 = cub(l0), t1 = cub(l1), t2 = cub(l2);
    const eLin = (c) => d.add(d.mul(d.num(c[0], 6), 'a'), d.mul(d.num(c[1], 6), 'b'));
    const eQuad = (c) => d.add(d.mul('a', d.add(d.mul(d.num(c[0], 6), 'a'), d.mul(d.num(c[1], 6), 'b'))), d.mul(d.num(c[2], 6), 'b', 'b'));
    const eCub = (c) => d.add(d.mul('a', d.add(d.mul('a', d.add(d.mul(d.num(c[0], 6), 'a'), d.mul(d.num(c[1], 6), 'b'))), d.mul(d.num(c[2], 6), 'b', 'b'))), d.mul(d.num(c[3], 6), 'b', 'b', 'b'));
    c1 = d.add(eLin(l0), d.mul(w1, eLin(sub(l1, l0))), d.mul(w2, eLin(sub(l2, l0))));
    c2 = d.add(eQuad(q0), d.mul(w1, eQuad(sub(q1, q0))), d.mul(w2, eQuad(sub(q2, q0))));
    c3 = d.add(eCub(t0), d.mul(w1, eCub(sub(t1, t0))), d.mul(w2, eCub(sub(t2, t0))));
  } else {
    const fp = g.rgb.map(cuspFacePolys);
    const coeff = (arrKey, idx, sf) => d.add(
      d.num(fp[2][arrKey][idx], sf),
      d.mul('l', d.num(fp[0][arrKey][idx] - fp[2][arrKey][idx], sf)),
      d.mul('alpha', d.num(fp[1][arrKey][idx] - fp[2][arrKey][idx], sf)),
    );
    c1 = d.add(d.mul(coeff('c1', 0, 6), 'a'), d.mul(coeff('c1', 1, 6), 'b'));
    c2 = d.add(
      d.mul('a', d.add(d.mul(coeff('c2', 0, 6), 'a'), d.mul(coeff('c2', 1, 6), 'b'))),
      d.mul(coeff('c2', 2, 6), 'b', 'b'),
    );
    c3 = d.add(
      d.mul('a', d.add(
        d.mul('a', d.add(d.mul(coeff('c3', 0, 6), 'a'), d.mul(coeff('c3', 1, 6), 'b'))),
        d.mul(coeff('c3', 2, 6), 'b', 'b'),
      )),
      d.mul(coeff('c3', 3, 6), 'b', 'b', 'b'),
    );
  }
  const sc = d.rel(sr1, 'oklab', [d.add(0.5, d.div(c1, 16)), c2, c3], d.div(S0, 4));
  const c1s = d.sub(d.mul(16, 'l'), 8);
  const sH = d.mul(4, 'alpha');
  const h1 = d.rel(sc, 'oklab', [
    d.add(0.625, d.mul('alpha', d.add(d.mul(1.5, c1s), d.mul(sH, d.add(d.mul(1.5, 'a'), d.mul(2, 'alpha', 'b')))))),
    d.add(c1s, d.mul(sH, d.add(d.mul(2, 'a'), d.mul(sH, 'b')))),
    d.add('a', d.mul(sH, 'b')),
  ], 'alpha');
  const fVal = d.sub(d.mul(8, 'l'), 4);
  const hDen = d.max(1e-30, d.sub(d.mul(3, 'a', 'a'), d.mul(fVal, 'b')));
  const Scol = d.lockF64(d.rel(h1, 'oklab', [d.sub(d.mul(4, 'alpha'), d.div(d.mul(fVal, 'a'), hDen)), null, null], 1), 'ok-S-unclamped');
  const gCusp = d.mix('oklab', d.rel(Scol, 'oklab', ['l', null, null], 1), d.rel(cb, 'oklab', [null, 'a', 'b'], null));
  const okCusp = d.rel(gCusp, 'oklab', [0.5, d.mul(0.5, 'l', 'a'), d.mul(0.5, 'l', 'b')], d.div('l', 4));
  const qm = id === 'srgb' ? d.max(0, 'r', 'g', 'b') : okQmaxExpr(d, { forClass });
  const qCusp = d.rel(okCusp, 'srgb-linear', [qm, 0, 0], 'alpha');
  const invQ1 = d.rel(qCusp, 'srgb-linear', [d.div(1, d.max(1, d.mul(8, 'r'))), 0, 0], 'alpha');
  const invQ = d.rel(invQ1, 'srgb-linear', ['r', 'r', 'r'], 'alpha');
  return d.rel(invQ, 'oklab', ['l', d.mul(4, 'l', 'alpha'), null], 1);
}

function buildOkCuspParamExpr(d, cb, { forClass = false, wideOnly = false } = {}) {
  const baseId = wideOnly ? 'display-p3' : 'srgb';
  const branchIds = wideOnly ? ['rec2020', 'a98-rgb'] : ['display-p3', 'rec2020', 'a98-rgb'];
  const makeRt = (idx) => {
    const rtFor = (g) => d.add(0.4, d.mul(d.num(0.1 * g.rt[idx][0], 5), 'a'), d.mul(d.num(0.1 * g.rt[idx][1], 5), 'b'));
    const vS = rtFor(OK_GAMUT_DATA[baseId]);
    const branches = [];
    for (const id of branchIds) {
      if (OK_GAMUT_DATA[id].rt[idx][0] !== OK_GAMUT_DATA[baseId].rt[idx][0] || OK_GAMUT_DATA[id].rt[idx][1] !== OK_GAMUT_DATA[baseId].rt[idx][1]) {
        branches.push({ cond: { kind: 'style', prop: '--gamut-target', value: id }, value: rtFor(OK_GAMUT_DATA[id]) });
      }
    }
    return d.select(branches, vS);
  };
  const rt0 = makeRt(0);
  const rt1 = makeRt(1);
  const R0 = d.pos(d.sub(rt0, d.num(0.50001, 6)));
  const G0 = d.clamp(0, d.sub(d.sign(d.sub(rt1, d.num(0.49999, 6))), d.sign(d.sub(rt0, d.num(0.50001, 6)))), 1);
  const sr1 = d.rel(cb, 'oklab', [R0, 'a', 'b'], G0);
  const R = d.ch('l'), G = d.ch('alpha'), B = d.sub(1, d.add('l', 'alpha'));
  const p0 = d.select(
    [{ cond: { kind: 'style', prop: '--gamut-target', value: 'a98-rgb' }, value: okPolyExpr(d, OK_K0_A98, d.ch('a'), d.ch('b')) }],
    okPolyExpr(d, OK_K0_SRGB, d.ch('a'), d.ch('b')),
  );
  const p1 = okPolyExpr(d, OK_K1_UNI, d.ch('a'), d.ch('b'));
  const p2 = okPolyExpr(d, OK_K2_UNI, d.ch('a'), d.ch('b'));
  const s0Scale = okGamutConst(d, (g) => g.s0, 4, baseId);
  const sScale = okGamutConst(d, (g) => g.s, 4, baseId);
  const S0 = d.add(d.mul(R, s0Scale, p0), d.mul(sScale, d.add(d.mul(G, p1), d.mul(B, p2))));
  const wPick = (j) => d.add(
    okGamutConst(d, (g) => g.rgb[2][j], 6, baseId),
    d.mul('l', okGamutConst(d, (g) => g.rgb[0][j] - g.rgb[2][j], 6, baseId)),
    d.mul('alpha', okGamutConst(d, (g) => g.rgb[1][j] - g.rgb[2][j], 6, baseId)),
  );
  const kExpr = (i) => d.add(d.mul(d.num(OK_AB[i][0], 6), 'a'), d.mul(d.num(OK_AB[i][1], 6), 'b'));
  const w1 = wPick(1), w2 = wPick(2);
  const k0 = kExpr(0), k1 = kExpr(1), k2 = kExpr(2);
  const k0_2 = d.mul(k0, k0), k1_2 = d.mul(k1, k1), k2_2 = d.mul(k2, k2);
  const k0_3 = d.mul(k0, k0, k0), k1_3 = d.mul(k1, k1, k1), k2_3 = d.mul(k2, k2, k2);
  const c1 = d.add(k0, d.mul(w1, d.sub(k1, k0)), d.mul(w2, d.sub(k2, k0)));
  const c2 = d.add(k0_2, d.mul(w1, d.sub(k1_2, k0_2)), d.mul(w2, d.sub(k2_2, k0_2)));
  const c3 = d.add(k0_3, d.mul(w1, d.sub(k1_3, k0_3)), d.mul(w2, d.sub(k2_3, k0_3)));
  const sc = d.rel(sr1, 'oklab', [d.add(0.5, d.div(c1, 16)), c2, c3], d.div(S0, 4));
  const c1s = d.sub(d.mul(16, 'l'), 8);
  const sH = d.mul(4, 'alpha');
  const h1 = d.rel(sc, 'oklab', [
    d.add(0.625, d.mul('alpha', d.add(d.mul(1.5, c1s), d.mul(sH, d.add(d.mul(1.5, 'a'), d.mul(2, 'alpha', 'b')))))),
    d.add(c1s, d.mul(sH, d.add(d.mul(2, 'a'), d.mul(sH, 'b')))),
    d.add('a', d.mul(sH, 'b')),
  ], 'alpha');
  const fVal = d.sub(d.mul(8, 'l'), 4);
  const hDen = d.max(1e-30, d.sub(d.mul(3, 'a', 'a'), d.mul(fVal, 'b')));
  const Scol = d.lockF64(d.rel(h1, 'oklab', [d.sub(d.mul(4, 'alpha'), d.div(d.mul(fVal, 'a'), hDen)), null, null], 1), 'ok-S-unclamped');
  const gCusp = d.mix('oklab', d.rel(Scol, 'oklab', ['l', null, null], 1), d.rel(cb, 'oklab', [null, 'a', 'b'], null));
  const okCusp = d.rel(gCusp, 'oklab', [0.5, d.mul(0.5, 'l', 'a'), d.mul(0.5, 'l', 'b')], d.div('l', 4));
  const qm = okQmaxExpr(d, { forClass });
  const qCusp = d.rel(okCusp, 'srgb-linear', [qm, 0, 0], 'alpha');
  const invQ1 = d.rel(qCusp, 'srgb-linear', [d.div(1, d.max(1, d.mul(8, 'r'))), 0, 0], 'alpha');
  const invQ = d.rel(invQ1, 'srgb-linear', ['r', 'r', 'r'], 'alpha');
  return d.rel(invQ, 'oklab', ['l', d.mul(4, 'l', 'alpha'), null], 1);
}

function buildOkCusp(d, cb, slots, { forClass = false, forFn = false } = {}) {
  if (forClass || (forFn && d.name === 'okhsl-from')) {
    // Literal zero-var() sRGB cusp via fast cuspFacePolys; all 3 wide-gamut targets share ONE wideOnly cusp
    // so class and @function match identically across all 4 gamuts.
    const wideCusp = buildOkCuspParamExpr(d, cb, { forClass, wideOnly: true });
    const cuspSel = d.select(
      ['display-p3', 'rec2020', 'a98-rgb'].map((id) => ({
        cond: { kind: 'style', prop: '--gamut-target', value: id },
        value: wideCusp,
      })),
      buildOkCuspExprForGamut(d, cb, 'srgb', { forClass }),
    );
    return { cusp: d.pin(cuspSel, { name: slots.color(), reason: 'ok-cusp' }) };
  }
  const cusp = d.pin(buildOkCuspParamExpr(d, cb, { forClass }), { name: slots.color(), reason: 'ok-cusp' });
  return { cusp };
}

// Shared mid-saturation polynomial + 2-eval parallel quadratic upper-edge getCs(lSrc) -> (Cmid, Cmax, C0).
function buildOkMid(d, cb) {
  const a = d.ch('a'), b = d.ch('b');
  const sDen = d.max(1e-6, d.add(
    7.45,
    d.mul(4.16, b),
    d.mul(a, d.add(-2.2, d.mul(1.75, b), d.mul(a, d.add(-2.14, d.mul(-10, b), d.mul(a, d.add(-4.25, d.mul(5.39, b), d.mul(4.7, a))))))),
  ));
  const tDen = d.max(1e-6, d.add(
    1.61,
    d.mul(-0.681, b),
    d.mul(a, d.add(0.404, d.mul(0.901, b), d.mul(a, d.add(-0.271, d.mul(0.612, b), d.mul(a, d.add(d.mul(-0.454, b), d.mul(-0.147, a))))))),
  ));
  return d.rel(cb, 'oklab', [d.add(0.115, d.div(1, sDen)), d.add(0.112, d.div(1, tDen)), null], 1);
}

function buildOkGetCs(d, lSrc, cb, cusp, midCol, slots, tag, { forClass = false } = {}) {
  // cusp already has [Lc, Cc, none] / 1 -> mix directly with lSrc.l in b (0 cuspLa wrapper hops!)
  const pa0 = d.rel(
    d.mix('oklab', cusp, d.rel(lSrc, 'oklab', [null, null, 'l'], null)),
    'oklab',
    [d.clamp(1e-6, 'b', 0.999999), 'l', 'a'],
    1,
  );
  // pa = (L, t0, +-Ctri). t0 is the cusp-to-white edge at L; Ctri the triangle's chroma, positive above the cusp,
  // where it is t0, and negative at or below it, where it is the gamut's own edge.
  const below = d.div(d.ch('l'), d.max(1e-30, d.ch('a')));
  const above = d.div(d.sub(1, 'l'), d.max(1e-30, d.sub(1, 'a')));
  const pa = d.pin(
    d.rel(pa0, 'oklab', [
      'l',
      d.mul('b', above),
      d.mul('b', d.min(below, above), d.sub(d.mul(2, d.pos(d.sub('l', 'a'))), 1)),
    ], 1),
    { name: slots.color(), reason: `ok-${tag}a` },
  );

  // Frontier #3 native oklab -> srgb-linear upper-edge solver at C = t0 and C = 1.25*t0 (0 OK_AB, 0 cubing!).
  // Single oklch color-mix() gives fan-out 1 on `pa` (cutting symbolic currentColor expansion 4x across pm+qm
  // and deleting 1 color-mix() + 2 channel multiplies per getCs call in all 3 engines).
  const paLt0 = d.rel(d.rel(pa, 'oklab', ['l', 'a', 0], 1), 'oklch', ['l', 'c', null], 1);
  const pt1 = d.pin(
    d.mix('oklch', paLt0, d.rel(cb, 'oklch', [null, null, 'h'], null)),
    { name: slots.color(), reason: `ok-${tag}p` },
  );

  // 2-eval parallel quadratic upper-edge solver using native hardware oklab -> srgb-linear for RGB1 and RGB2, with
  // L^3 carried in alpha from pt2 to its blue lane, before any mix
  const qm = okQmaxExpr(d, { forClass });
  const pt2 = d.rel(pt1, 'oklab', ['l', d.mul(1.25, 'a'), d.mul(1.25, 'b')], d.mul('l', 'l', 'l'));
  const y1 = d.rel(pt1, 'srgb-linear', [qm, null, null], null);
  const y2 = d.rel(pt2, 'srgb-linear', [null, qm, 'alpha'], 1);
  const mq1 = d.rel(d.mix('srgb-linear', y1, y2), 'srgb-linear', [
    d.mul(d.sub(1, 'b'), 0.3125),
    d.sub(d.mul(1.5625, 'r'), d.add('g', d.mul(0.5625, 'b'))),
    d.add(d.sub('g', d.mul(1.25, 'r')), d.mul(0.25, 'b')),
  ], 1);
  // Cmax / Ctri above the cusp: 0.54 to 1.27 over the four gamuts. Carried as ratio / 1.6 in the alpha of a black, whose
  // zeros halve the lanes mixed with it; Firefox keeps three decimals of that alpha, so its scale is kept tight.
  const root = d.rel(mq1, 'srgb-linear', [0, 0, 0], d.clamp(1e-6, d.div(d.mul(1.25, 'r'), d.max(1e-30,
    d.add('g', d.sqrt(d.max(0, d.add(d.mul('g', 'g'), d.mul(4, 'b', 'r'))))))), 1));

  // ps = (C0, none, Cmid's base); C0 depends on L alone. The signed Ctri goes in a: engines clamp l to [0, 1].
  const ps0 = d.rel(d.mix('oklab', midCol, d.rel(pa, 'oklab', [null, null, 'l'], null)), 'oklab', [
    d.mul('b', 'l'),
    d.mul(d.sub(1, 'b'), 'a'),
    d.div(d.mul(0.8, 'b', d.sub(1, 'b')), d.max(1e-30, d.hypot('b', d.mul(2, d.sub(1, 'b'))))),
  ], 1);
  const ps = d.rel(ps0, 'oklab', ['b', null, d.div(d.mul('l', 'a'), d.max(1e-30, d.sqrt(d.hypot(d.mul('l', 'l'), d.mul('a', 'a')))))], null);
  const lanes = d.mix('oklab', root, d.mix('oklab', d.rel(pa, 'oklab', [null, 'b', null], null), ps));
  // k = Cmax / Ctri: 1 at or below the cusp, 1.6 * alpha above it. (Cmid, Cmax, C0) = (.9 * k * base, k * Ctri, C0).
  const k = d.add(d.mul(d.pos('a'), 1.6, 'alpha'), d.pos(d.neg('a')));
  return d.pin(
    d.rel(lanes, 'oklab', [d.mul(1.8, 'b', k), d.max(d.mul(-2, 'a'), d.mul(3.2, 'alpha', 'a')), d.mul(2, 'l')], 1),
    { name: slots.color(), reason: `ok-${tag}m` },
  );
}

// Shared Okhsl/Okhsv pole-safe output stage (shared across okhsl, okhsv, okhsl-from in class mode).
// Fuses pole-clamping and alpha unpack into ONE oklab(from) hop (saves 2 color(from) ops per element).
function buildOkOutFinal(d, lSrc, cCol, cb, alphaSrc) {
  const abColor = d.rel(d.mix('oklab', d.rel(cb, 'oklab', [null, 'a', 'b'], 1), cCol), 'oklab', [null, d.mul('l', 'a'), d.mul('l', 'b')], null);
  const labNoAlpha = d.mix('oklab', d.rel(lSrc, 'oklab', ['l', null, null], null), abColor);
  const poleScale = d.min(1, d.mul(1e6, 'l'), d.mul(1e6, d.sub(1, 'l')));
  if (!alphaSrc) {
    return d.rel(labNoAlpha, 'oklab', ['l', d.mul('a', poleScale), d.mul('b', poleScale)], 1);
  }
  const alphaCarry = d.rel(alphaSrc, 'oklab', [null, null, null], d.add(0.5, d.mul(0.5, 'alpha')));
  return d.rel(
    d.mix('oklab', labNoAlpha, alphaCarry),
    'oklab',
    ['l', d.mul('a', poleScale), d.mul('b', poleScale)],
    d.sub(d.mul(2, 'alpha'), 1),
  );
}

// Shared Okhsl chroma interpolation + alpha-preserving pole-safe output stage.
function buildOkhslOut(d, tgt, qm, cb, alphaSrc, { forClass = false } = {}) {
  const c1In = d.mix('oklab', d.rel(qm, 'oklab', ['l', 'b', null], null), d.rel(tgt, 'oklab', [null, null, 'a'], null));
  const c1 = d.rel(c1In, 'oklab', [
    d.clamp(0, 'b', 1),
    d.div(d.mul('b', 'a'), d.max(1e-30, d.sub(1, d.mul(d.sub(1.25, d.div('a', d.max(1e-30, 'l'))), 'b')))),
    // The upper curve is unused below s=.8. Give its reciprocal a finite
    // denominator there before an engine narrows the OKLab channel to float.
    d.div(d.mul(3.2, d.sub(1, 'b'), 'a'), d.max(1e-30, d.pos(d.sub(0.8, 'b')), d.mul(d.sub('b', 0.8), 'l', 'l'))),
  ], 1);
  const c2In = d.mix('oklab', d.rel(qm, 'oklab', ['l', 'a', null], 1), d.rel(c1, 'oklab', [null, null, 'b'], null));
  const c2 = d.rel(c2In, 'oklab', [null, null, d.add('l', d.div(1, d.max(1e-30, d.add('b', d.div(1, d.max(1e-30, d.sub('a', 'l')))))))], null);
  const C = d.rel(
    d.mix('oklab', d.rel(c1, 'oklab', ['l', 'a', null], 1), c2),
    'oklab',
    [d.add('b', d.mul(d.pos(d.sub(0.8, 'l')), d.sub('a', 'b'))), null, null],
    null,
  );
  let cRef = C;
  if (forClass) {
    d.output('--gamut--ok-c', C);
    cRef = d.input('--gamut--ok-c', { kind: 'color', noneSafe: true, symbolic: true });
  }
  return buildOkOutFinal(d, tgt, cRef, cb, alphaSrc);
}

function buildOkhslCore(forClass) {
  const d = new Dag('okhsl');
  const slots = slotAlloc();
  const cb = buildOkHueCb(d, '--gamut-okhsl-h', slots, { forClass });
  const sIn = d.input('--gamut-okhsl-s', { kind: 'num', defaultVal: 0 });
  const lIn = d.input('--gamut-okhsl-l', { kind: 'num', defaultVal: 0.5 });
  const sn = d.pin(d.add(sIn, 0), { name: slots.num(), initial: '0', reason: 'fl5-okhsl-s' });
  const ln = d.pin(d.add(lIn, 0), { name: slots.num(), initial: '0', reason: 'fl5-okhsl-l' });
  const { cusp } = buildOkCusp(d, cb, slots, { forClass });
  let mid = buildOkMid(d, cb);
  if (forClass) {
    d.output('--gamut--ok-mid', mid);
    mid = d.input('--gamut--ok-mid', { kind: 'color', noneSafe: true, symbolic: true, alpha: 'opaque' });
  }
  const lCl = d.clamp(0, ln, 1);
  const tgt = d.pin(
    d.color('oklab', [okToeInv(d, lCl), d.mul(sn, d.pos(d.mul(ln, d.sub(1, ln)))), 0], 1),
    { name: slots.color(), reason: 'ok-tgt' },
  );
  const qm = buildOkGetCs(d, tgt, cb, cusp, mid, slots, 'q', { forClass });
  if (forClass) {
    // Share the ENTIRE `--gamut-out` rule across okhsl, okhsv, and okhsl-from via `--gamut--q-src: black` (alpha=1)!
    d.output('--gamut--q-src', d.kw('black'));
    const alSrc = d.input('--gamut--q-src', { kind: 'color', noneSafe: true, symbolic: false });
    d.output('--gamut-out', buildOkhslOut(d, tgt, qm, cb, alSrc, { forClass: true }));
  } else {
    d.output('--gamut-out', buildOkhslOut(d, tgt, qm, cb, null));
  }
  return d;
}

function buildOkhslDag() {
  return {
    dag: buildOkhslCore(false),
    classDag: buildOkhslCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 11 },
    clsOpts: { selector: '.gamut-okhsl', prefix: '--gamut--o-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-okhsl', args: ['--gamut-okhsl-h', '--gamut-okhsl-s', '--gamut-okhsl-l'], fallback: 'transparent' },
  };
}

function buildOkhsvCore(forClass) {
  const d = new Dag('okhsv');
  const slots = slotAlloc();
  const cb = buildOkHueCb(d, '--gamut-okhsv-h', slots, { forClass });
  const s = d.pin(d.clamp(0, d.input('--gamut-okhsv-s', { kind: 'num', defaultVal: 0 }), 1), { name: slots.num(), initial: '0', reason: 'fl5-okhsv-s' });
  const v = d.pin(d.clamp(0, d.input('--gamut-okhsv-v', { kind: 'num', defaultVal: 1 }), 1), { name: slots.num(), initial: '0', reason: 'fl5-okhsv-v' });
  const { cusp } = buildOkCusp(d, cb, slots, { forClass });
  // Reserve --gamut--sc3 for final `q` (same slot as `tgt` in okhsl/okhsl-from) so all 3 share `--gamut-out`!
  const qSlot = slots.color(); // --gamut--sc3
  const pSlot = slots.color(); // --gamut--sc4

  // Lv, Cv, Lvt
  const p1 = d.rel(cusp, 'oklab', [
    'l',
    d.div('a', d.max(1e-30, d.sub(1, 'l'))),
    d.add(0.5, d.div(d.sub('a', d.mul(d.sub('a', d.mul(0.5, 'l')), s)), d.max(1e-30, d.sub(1, 'l')))),
  ], 1);
  const p2 = d.rel(p1, 'oklab', [
    d.sub(1, d.div(d.mul(0.5, s), d.max(1e-30, 'b'))),
    d.div(d.mul(0.5, s, 'a'), d.max(1e-30, 'b')),
    0,
  ], 1);
  const p = d.pin(d.rel(p2, 'oklab', ['l', 'a', okToeInv(d, d.ch('l'))], 1), { name: pSlot, reason: 'okv-p' });

  // scaleL = qmax(Lvt, Cvt)^(-1/3) via Frontier #3 native oklab -> srgb-linear -> oklab hardware ALU (0 pow(), 0 OK_AB!)
  const tkMix = d.mix('oklab', d.rel(p, 'oklab', [d.div(d.mul('a', 'b'), d.max(1e-30, 'l')), null, null], 1), d.rel(cb, 'oklab', [null, 'a', 'b'], null));
  const ab1 = d.rel(tkMix, 'oklab', [null, d.mul(0.5, 'l', 'a'), d.mul(0.5, 'l', 'b')], null);
  const okPt = d.mix('oklab', d.rel(p, 'oklab', [d.mul(0.5, 'b'), null, null], 1), ab1);
  const qPt = d.rel(okPt, 'srgb-linear', [okQmaxExpr(d, { forClass }), 0, 0], 1);
  const invQ1 = d.rel(qPt, 'srgb-linear', [d.div(1, d.max(1, d.mul(64, 'r'))), 0, 0], 1);
  const invQ = d.rel(invQ1, 'srgb-linear', ['r', 'r', 'r'], 1);
  const scCol = d.rel(invQ, 'oklab', [null, null, d.mul(2, 'l')], null);

  const q1 = d.rel(d.mix('oklab', d.rel(p, 'oklab', ['l', 'a', null], 1), scCol), 'oklab', [d.mul(v, 'l'), d.div('a', d.max(1e-30, 'l')), 'b'], 1);
  const q2 = d.rel(q1, 'oklab', [okToeInv(d, d.ch('l')), 'a', 'b'], 1);
  const q = d.pin(d.rel(q2, 'oklab', [d.mul('l', 'b'), d.mul('a', 'l', 'b'), 0], 1), { name: qSlot, reason: 'okv-q' });
  if (forClass) {
    d.output('--gamut--q-src', d.kw('black'));
    const alSrc = d.input('--gamut--q-src', { kind: 'color', noneSafe: true, symbolic: false });
    d.output('--gamut--ok-c', d.rel(q, 'oklab', ['a', null, null], null));
    const cRef = d.input('--gamut--ok-c', { kind: 'color', noneSafe: true, symbolic: true });
    d.output('--gamut-out', buildOkOutFinal(d, q, cRef, cb, alSrc));
  } else {
    const abMix = d.mix('oklab', d.rel(cb, 'oklab', [null, 'a', 'b'], 1), d.rel(q, 'oklab', ['a', null, null], null));
    d.output('--gamut-out', d.mix('oklab', d.rel(q, 'oklab', ['l', null, null], 1), d.rel(abMix, 'oklab', [null, d.mul('l', 'a'), d.mul('l', 'b')], null)));
  }
  return d;
}

function buildOkhsvDag() {
  return {
    dag: buildOkhsvCore(false),
    classDag: buildOkhsvCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 8 },
    clsOpts: { selector: '.gamut-okhsv', prefix: '--gamut--o-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-okhsv', args: ['--gamut-okhsv-h', '--gamut-okhsv-s', '--gamut-okhsv-v'], fallback: 'transparent' },
  };
}

function buildOkhslFromCore({ forFn = false, forClass = false } = {}) {
  const d = new Dag('okhsl-from');
  const slots = slotAlloc();

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const curGate = d.select([
    { cond: { kind: 'style', prop: '--gamut-in', value: 'currentcolor' }, value: d.kw('transparent') },
    { cond: { kind: 'style', prop: '--gamut-in', value: 'currentColor' }, value: d.kw('transparent') },
  ], rawIn);
  const srcIn = forFn
    ? curGate
    : d.input('--gamut--ok-sd', { kind: 'color', fallback: rawIn, noneSafe: false, symbolic: true });
  let guardSrc = srcIn;
  if (forClass) {
    d.output('--gamut--q-src', srcIn);
    guardSrc = d.input('--gamut--q-src', { kind: 'color', noneSafe: false, symbolic: true });
  }
  const inSafe = forFn
    ? d.pin(d.rel(srcIn, 'srgb-linear', ['r', 'g', 'b'], 1), { name: '--gamut--sc12', reason: 'fn-in-parity' })
    : d.pin(
        d.rel(d.guardNoneHue(guardSrc, { preserveAlpha: true, preserveHdr: true }), 'srgb-linear', ['r', 'g', 'b'], 1),
        { name: '--gamut--sc12', reason: 'webkit-guard-cache' },
      );

  // Extract (C, cos h, sin h): in @function mode read srcIn directly (matching class cbDirect for 0.0e+0 parity!).
  const c0 = d.rel(forFn ? srcIn : inSafe, 'oklab', [d.hypot('a', 'b'), 'a', 'b'], 1);
  const nonGrey = d.ge0(d.sub('l', 1e-4));
  const cb = d.pin(d.rel(c0, 'oklab', [
    'l',
    d.add(d.mul(nonGrey, d.sub(d.div('a', d.max('l', 1e-30)), 1)), 1),
    d.mul(nonGrey, d.div('b', d.max('l', 1e-30))),
  ], 1), { name: slots.color(), reason: 'ok-cb' });

  const { cusp } = buildOkCusp(d, cb, slots, { forClass, forFn });
  let mid = buildOkMid(d, cb);
  if (forClass) {
    d.output('--gamut--ok-mid', mid);
    mid = d.input('--gamut--ok-mid', { kind: 'color', noneSafe: true, symbolic: true, alpha: 'opaque' });
  }
  // Put pm on high slots (--gamut--sc8..sc11) so tgt & qm keep the exact same barrier slots (--gamut--sc3..sc7)
  // as .gamut-okhsl, allowing css-linker to merge the shared cusp + getCs + output declarations across both parts!
  let pIdx = 8;
  const pSlots = { color: () => `--gamut--sc${pIdx++}`, num: slots.num };
  const inverseStart = d.nodes.length;
  const pm = buildOkGetCs(d, inSafe, cb, cusp, mid, pSlots, 'p', { forClass });

  // Invert chroma -> own saturation s
  const saIn = d.mix('oklab', d.rel(cb, 'oklab', ['l', null, null], null), d.rel(pm, 'oklab', [null, 'l', 'b'], null));
  const sa = d.rel(saIn, 'oklab', [
    d.clamp(0, d.div(d.mul(nonGrey, 'l'), d.max(1e-30, d.add('b', d.mul(d.sub(1.25, d.div('b', d.max(1e-30, 'a'))), 'l')))), 1),
    d.sub(d.mul(nonGrey, d.add(d.sub('l', 'a'), 1)), 1),
    d.div(d.mul(0.3125, 'a', 'a'), d.max(1e-30, 'b')),
  ], 1);
  const sMix = d.mix('oklab', d.rel(sa, 'oklab', [null, 'a', 'b'], 1), d.rel(pm, 'oklab', [d.sub('a', 'l'), null, null], null));
  // Beyond the upper saturation curve's pole the inverse is signed.
  const inverseSlope = d.add(1, d.sub(d.div('b', d.max(1e-30, 'a')), d.div('b', d.max(1e-30, 'l'))));
  const sh = d.rel(sMix, 'oklab', [
    null,
    'a',
    d.add(0.8, d.div(d.mul(0.2, d.sign(inverseSlope)), d.max(1e-8, d.abs(inverseSlope)))),
  ], 1);
  const sOwn = d.rel(
    d.mix('oklab', sh, d.rel(sa, 'oklab', ['l', null, null], null)),
    'oklab',
    [null, d.add('l', d.mul(d.ge0('a'), d.sub('b', 'l'))), null],
    null,
  );

  // Target (L_new, s_new) skipping toe(L) round-trip when --gamut-okhsl-l is omitted or `none`:
  // - Class mode reuses the bundle's 2 existing <number> @property slots (0 new @property, 0 lsMix, 0 progress()!)
  //   with okToeInv folded directly into the <number> register (IACVT -> initial 0 when unset or `none`).
  // - @function / evalDag mode keeps the 0-IACVT unbounded oklab sentinel mix.
  let tgt;
  if (forClass) {
    const lCl = d.clamp(0, d.input('--gamut-okhsl-l', { kind: 'num' }), 1);
    const lOpt = d.pin(d.add(okToeInv(d, lCl), 1), { name: slots.num(), initial: '0', reason: 'okf-l' });
    const sOpt = d.pin(d.add(d.clamp(-2, d.input('--gamut-okhsl-s', { kind: 'num' }), 4), 3), { name: slots.num(), initial: '0', reason: 'okf-s' });
    // Missing or invalid saturation resets sOpt to zero. A valid value is in
    // [1, 7] after encoding and replaces the entire inverse saturation curve.
    const inverseColors = new Set([sa.id]);
    for (let id = inverseStart; id < sa.id; id++) {
      if (d.nodes[id].op === 'pin') inverseColors.add(id);
    }
    d.meta.optionalColors = { signal: sOpt.id, nodes: inverseColors };
    const lNew = d.max(0, d.sub(lOpt, 1));
    const lNode = d.rel(inSafe, 'oklab', [d.add('l', d.mul(d.pos(d.sub(lOpt, 0.5)), d.sub(lNew, 'l'))), null, null], null);
    const sVal = d.add('a', d.mul(d.pos(d.sub(sOpt, 0.5)), d.sub(d.sub(sOpt, 3), 'a')));
    tgt = d.pin(
      d.rel(d.mix('oklab', lNode, sOwn), 'oklab', ['l', d.mul(sVal, d.pos(d.sub(d.min('l', d.sub(1, 'l')), 1e-4))), 0], 1),
      { name: slots.color(), reason: 'ok-tgt' },
    );
  } else if (forFn) {
    // Chrome can read numeric arguments directly in relative-color channels.
    // Keep the original -20 presence threshold and recompute the pole from the new L.
    const lRaw = d.input('--gamut-okhsl-l', { kind: 'num', defaultVal: -999 });
    const sRaw = d.input('--gamut-okhsl-s', { kind: 'num', defaultVal: -999 });
    const lNew = okToeInv(d, d.clamp(0, lRaw, 1));
    const lNode = d.rel(inSafe, 'oklab', [
      d.add('l', d.mul(d.pos(d.add(lRaw, 20)), d.sub(lNew, 'l'))), null, null,
    ], 1);
    const sNew = d.clamp(-2, sRaw, 4);
    const sVal = d.add('a', d.mul(d.pos(d.add(sRaw, 20)), d.sub(sNew, 'a')));
    tgt = d.pin(
      d.rel(d.mix('oklab', lNode, sOwn), 'oklab', ['l', d.mul(sVal, d.pos(d.sub(d.min('l', d.sub(1, 'l')), 1e-4))), 0], 1),
      { name: slots.color(), reason: 'ok-tgt' },
    );
  } else {
    const lRaw = d.input('--gamut-okhsl-l', { kind: 'num', defaultVal: -999 });
    const sRaw = d.input('--gamut-okhsl-s', { kind: 'num', defaultVal: -999 });
    const lsMix = d.mix('oklab', d.color('oklab', [0.5, lRaw, sRaw], 1), d.color('oklab', [0.5, -100, -100], 1));
    const lComb = d.mix('oklab', d.rel(inSafe, 'oklab', ['l', null, null], null), d.rel(lsMix, 'oklab', [null, 'a', 'b'], 1));
    const lNew = okToeInv(d, d.clamp(0, d.add(d.mul(2, 'a'), 100), 1));
    const lNode = d.rel(lComb, 'oklab', [d.add('l', d.mul(d.pos(d.add('a', 60)), d.sub(lNew, 'l'))), null, 'b'], 1);
    const sNew = d.clamp(-2, d.add(d.mul(2, 'b'), 100), 4);
    const sVal = d.add('a', d.mul(d.pos(d.add('b', 60)), d.sub(sNew, 'a')));
    tgt = d.pin(
      d.rel(d.mix('oklab', lNode, sOwn), 'oklab', ['l', d.mul(sVal, d.pos(d.sub(d.min('l', d.sub(1, 'l')), 1e-4))), 0], 1),
      { name: slots.color(), reason: 'ok-tgt' },
    );
  }

  const qm = buildOkGetCs(d, tgt, cb, cusp, mid, slots, 'q', { forClass });
  if (forClass) {
    const alSrc = d.input('--gamut--q-src', { kind: 'color', noneSafe: false, symbolic: true });
    d.output('--gamut-out', buildOkhslOut(d, tgt, qm, cb, alSrc, { forClass: true }));
  } else {
    d.output('--gamut-out', buildOkhslOut(d, tgt, qm, cb, srcIn));
  }
  return d;
}

// Firefox single-origin unary .gamut-okhsl-from.gamut-current chain:
// Servo resolves each color-mix() arm recursively on symbolic currentColor (O(2^D)).
// Carrying L in `l`, unclamped C/s in `a`, scratch (and exact negative -Ctri below cusp) in `b`,
// hue in `alpha`, and 1-deep outer alpha carry keeps currentColor linear O(D) with 0 misses
// across 1,000 seeded okhslFromCases + 360 circle hues in Firefox 162 (~200 ms for 32 elements).
function buildFirefoxUnaryOkhslDecls() {
  const decls = [];
  const sl = (name, s) => {
    const p = `--gamut--ou-${name}`;
    decls.push(`${p}: calc(${s})`);
    return `var(${p})`;
  };
  const vx = sl('x', 'cos(alpha * 1turn)');
  const vy = sl('y', 'sin(alpha * 1turn)');
  const vR = sl('r', `max(0, sign(.4 - .50001 - .18817 * ${vx} - .080936 * ${vy}))`);
  const vG = sl('g', `clamp(0, sign(${vx} * .18144 - .11945 * ${vy} + .4 - .49999) - sign(.4 - .50001 - .18817 * ${vx} - .080936 * ${vy}), 1)`);
  const vpoly = (k, s) => sl(k, s.replaceAll(/\b(R|G|x|y)\b/g, (t) => ({ R: vR, G: vG, x: vx, y: vy })[t]));

  const vs0 = vpoly('s0', 'R*(1.19 + x*(1.77 + .76*x + .57*y) + .6*y) + G*(.74 + x*(-.46 + .12*x - .14*y) + .08*y) + (1 - (R + G))*(1.36 + x*(-.03 - .5*x) - 1.15*y)');
  const vRf = sl('rf', 'mod(round(down, l * 4, 1), 2)');
  const vGf = sl('gf', 'round(down, l * 2, 1)');
  const vpolyF = (k, s) => sl(k, s.replaceAll(/\b(R|G|x|y)\b/g, (t) => ({ R: vRf, G: vGf, x: vx, y: vy })[t]));
  const vc1 = vpolyF('u', 'x*(-.0802133 + R*2.02448 - G*.667465) + (-2.16134 + R*2.95404 + G*2.16177)*y');
  const vc2 = vpolyF('v', 'x*((.00517607 + R*.600204 - G*.178079)*x + (.384488 + R*.321683 - G*.645179)*y) + (2.84512 - R*2.2835 - G*3.46285)*y*y');
  const vc3 = vpolyF('w', 'x*(x*((-.000657382 + R*.258193 - G*.0811387)*x + (-.0519028 + R*.466393 - G*.0720763)*y) + (-.763926 + R*.890522 + G*.843147)*y*y) + (-3.67825 + R*3.22254 + G*4.40006)*y*y*y');
  const vF = sl('f', `1 + b*(3*${vc1} + b*(3*${vc2} + b*${vc3}))`);
  const vFp = sl('fp', `${vc1} + b*(2*${vc2} + b*${vc3})`);
  const vFpp = sl('fpp', `${vc2} + b*${vc3}`);
  const vS = sl('s', `b - ${vF}*${vFp}/max(1e-30, 3*${vFp}*${vFp} - ${vF}*${vFpp})`);

  const vL = sl('l', 'clamp(1e-6, l, .999999)');
  const vpow = (lum, t) => [[.3963377774, .2158037573], [-.1055613458, -.0638541728], [-.0894841775, -1.291485548]]
    .map(([i, j]) => `pow(${lum} + ${t}*(${i}*${vx} + ${j}*${vy}), 3)`);
  const vpeak = (n, lum, t) => {
    const [aa, gg, bb] = vpow(lum, t);
    return sl(n, `max(0, 4.0767416621*${aa} - 3.3077115913*${gg} + .2309699292*${bb}, -1.2684380046*${aa} + 2.6097574011*${gg} - .3413193965*${bb}, -.0041960863*${aa} - .7034186147*${gg} + 1.707614701*${bb})`);
  };
  const vlc = sl('lc', `pow(1 / max(1, ${vpeak('mx0', '1', 'b')}), 1 / 3)`);
  const vT = sl('t', `b * min(${vL}, ${vlc} * (1 - ${vL}) / max(1e-30, 1 - ${vlc})) * (2 * max(0, sign(${vL} - ${vlc})) - 1)`);

  const vp = vpeak('p', vL, 'b'), vq = vpeak('q', vL, '1.25 * b'), vD = sl('d', `pow(${vL}, 3)`);
  const vA = sl('a', `(1 - ${vD}) * .3125`);
  const vBq = sl('bq', `${vp} * 1.5625 - (${vq} + .5625 * ${vD})`);
  const vCq = sl('cq', `${vq} - 1.25 * ${vp} + .25 * ${vD}`);
  const vkPos = sl('kp', `round(nearest, 2000 * clamp(1e-6, 1.25 * ${vA} / max(1e-30, ${vBq} + sqrt(max(0, ${vBq}*${vBq} + 4*${vCq}*${vA}))), 1), 1)`);
  const vKT = sl('kt', `max(0, sign(-1 * b)) * b + max(0, sign(b)) * (round(nearest, b * 16384, 1) * 2048 + ${vkPos})`);
  const vK = sl('k', 'max(0, sign(-1 * b)) + max(0, sign(b)) * mod(b, 2048) * .0008');
  const vct = sl('ct', 'max(0, sign(-1 * b)) * (-1 * b) + max(0, sign(b)) * (round(down, b, 2048) / 33554432)');

  const vsa = vpoly('sa', '.115 + 1/max(1e-6, 7.45 + 4.16*y + x*(-2.2 + 1.75*y + x*(-2.14 - 10*y + x*(-4.25 + 5.39*y + 4.7*x))))');
  const vta = vpoly('ta', '.112 + 1/max(1e-6, 1.61 - .681*y + x*(.404 + .901*y + x*(-.271 + .612*y + x*(-.454*y - .147*x))))');
  const vm = sl('m', `${vL} * ${vsa}`), vn = sl('n', `(1 - ${vL}) * ${vta}`);
  const vM = sl('cm', `.9 * ${vK} * ${vm} * ${vn} / max(1e-30, sqrt(hypot(${vm}*${vm}, ${vn}*${vn})))`);
  const vmx = sl('mx', `${vK} * ${vct}`);
  const vz = sl('z', `.8 * ${vL} * (1 - ${vL}) / max(1e-30, hypot(${vL}, 2 * (1 - ${vL})))`);

  const vng = sl('ng', 'max(0, sign(a - 1e-4))');
  const vlo = sl('lo', `clamp(0, ${vng} * a / max(1e-30, ${vz} + (1.25 - ${vz} / max(1e-30, ${vM})) * a), 1)`);
  const vda = sl('da', `${vng} * (a - ${vM} + 1) - 1`);
  const vslp = sl('slp', `1 + .3125 * ${vM} * ${vM} / max(1e-30, ${vz}) * (1 / max(1e-30, ${vda}) - 1 / max(1e-30, ${vmx} - ${vM}))`);
  const vinv1 = sl('i1', `${vlo} + 2 * max(0, sign(${vda}))`);
  const vinv2 = sl('i2', 'mod(a, 2) + round(down, a, 2) / 2 * (.8 + .2 * sign(b) / max(1e-8, abs(b)) - mod(a, 2))');

  const vcLo = sl('clo', `a * ${vz} / max(1e-30, 1 - (1.25 - ${vz} / max(1e-30, ${vM})) * a)`);
  const vcHi = sl('chi', `${vM} + 1 / max(1e-30, 3.2 * (1 - a) * ${vz} / max(1e-30, max(0, sign(.8 - a)), (a - .8) * ${vM} * ${vM}) + 1 / max(1e-30, ${vmx} - ${vM}))`);
  const vsw = sl('sw', 'max(0, sign(.8 - clamp(0, a, 1)))');
  const vfwd = sl('fwd', `clamp(0, ${vsw} * ${vcLo} + (1 - ${vsw}) * ${vcHi}, 1)`);

  const lopt = 'var(--gamut--sn0)', sopt = 'var(--gamut--sn1)';
  const vLnew = sl('ln', `l + max(0, sign(${lopt} - .5)) * (max(0, ${lopt} - 1) - l)`);
  const vSnew = sl('sn', `(a + max(0, sign(${sopt} - .5)) * (${sopt} - 3 - a)) * max(0, sign(min(${vLnew}, 1 - ${vLnew}) - 1e-4))`);
  const vPole = sl('pl', 'min(1, 1e6 * l, 1e6 * (1 - l))');

  let expr = 'oklab(from var(--gamut-in, black) l hypot(a, b) 0 / calc(mod(atan2(b, a) / 1turn, 1) * max(0, sign(hypot(a, b) - 1e-4))))';
  const hop = (ll, aa, bb, al = 'alpha') => { expr = `oklab(from ${expr} ${ll} ${aa} ${bb} / ${al})`; };
  const edge = () => {
    hop(`calc((min(l, .999999) + ${vR} + 2 * ${vG}) * .25)`, 'a', vs0);
    hop('calc(mod(l * 4, 1))', 'a', vS);
    hop('l', 'a', vT);
    hop('l', 'a', vKT);
  };
  edge();
  hop('l', vinv1, vslp);
  hop('l', vinv2, '0');
  hop(vLnew, vSnew, '0');
  edge();
  hop('l', vfwd, '0');
  hop('l', `calc(${vx} * a * ${vPole})`, `calc(${vy} * a * ${vPole})`, 'none');
  const finalExpr = `oklab(from color-mix(in oklab, ${expr}, oklab(from var(--gamut-in, black) none none none / calc(.5 + .5 * alpha))) l a b / calc(2 * alpha - 1))`;
  if (finalExpr.split('var(--gamut-in, black)').length !== 3 || finalExpr.split('color-mix(').length !== 2) {
    throw new Error('okhsl-from Firefox unary chain must carry --gamut-in only in the unary spine + 1-deep alpha carry');
  }
  const off = [
    ...Array.from({ length: 13 }, (_, i) => `--gamut--sc${i}: initial`),
    '--gamut--q-src: initial',
    '--gamut--ok-mid: initial',
    '--gamut--ok-c: initial',
  ];
  return [...off, ...decls, `--gamut-out: ${finalExpr}`];
}

function buildOkhslFromDag() {
  return {
    dag: buildOkhslFromCore({ forFn: false, forClass: false }),
    classDag: buildOkhslFromCore({ forFn: false, forClass: true }),
    fnDag: buildOkhslFromCore({ forFn: true, forClass: false }),
    // Multi-stage cusp + 2x getCs solver: bounded concrete tokens (< 48K); currentColor uses .gamut-current gate as in 0.1.5.
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 15 },
    fnScheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 14 },
    clsOpts: {
      selector: '.gamut-okhsl-from',
      prefix: '--gamut--z-',
      styleSelectMode: 'container-only',
      publicRegisters: [PUB_OUT_REG],
      hueRegister: { name: '--gamut--v19', source: 'var(--gamut--q-src)' },
      extraRegisters: [
        { name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' },
      ],
      extraRules: [
        '@supports (color: if(style(--a: b): red)) {\n  .gamut-okhsl-from { --gamut--ok-sd: if(style(--gamut-in: currentcolor): transparent; style(--gamut-in: currentColor): transparent; else: var(--gamut-in, black)); }\n}',
        '@supports not (-moz-orient: inline) {\n  .gamut-okhsl-from.gamut-current { animation: gamut-current-in 1s linear paused; --gamut--ok-sd: var(--gamut--res); }\n  :where(.gamut-okhsl-from.gamut-current) { color: inherit; }\n}',
        '@keyframes gamut-current-in { from { --gamut--res: var(--gamut-in, oklch(var(--gamut-l, .5) var(--gamut-c, 0) var(--gamut-h, 0))); --gamut--rb-o: currentcolor; } to { --gamut--res: oklch(0 0 0); --gamut--rb-o: currentcolor; } }',
      ],
    },
    fnOpts: { fnName: '--gamut-okhsl-from', args: ['--gamut-in', '--gamut-okhsl-s none', '--gamut-okhsl-l none'], fallback: 'var(--gamut-in)' },
  };
}

// ============================================================================
// Group 2: CMYK (`device-cmyk`, `icc-cmyk`)
// ============================================================================

const FOGRA39_SRGB = [
  [1.000, 1.000, 1.000], [0.000, 0.620, 0.890], [0.902, 0.000, 0.494], [0.169, 0.180, 0.514],
  [1.000, 0.929, 0.000], [0.000, 0.588, 0.251], [0.890, 0.024, 0.075], [0.216, 0.204, 0.208],
  [0.137, 0.122, 0.125], [0.067, 0.106, 0.133], [0.125, 0.071, 0.098], [0.075, 0.075, 0.106],
  [0.137, 0.122, 0.067], [0.067, 0.102, 0.078], [0.125, 0.071, 0.067], [0.055, 0.055, 0.055],
];
const srgbToLin1 = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const YULE_NIELSEN_N = 1.7;
const PRESS_TVI = 0.14;
const FOGRA39_YN = FOGRA39_SRGB.map((rgb) => rgb.map((v) => Math.max(0, srgbToLin1(v)) ** (1 / YULE_NIELSEN_N)));

function buildDeviceCmykDag() {
  const d = new Dag('device-cmyk');
  const c = d.input('--gamut-cmyk-c', { kind: 'num', defaultVal: 0 });
  const m = d.input('--gamut-cmyk-m', { kind: 'num', defaultVal: 0 });
  const y = d.input('--gamut-cmyk-y', { kind: 'num', defaultVal: 0 });
  const k = d.input('--gamut-cmyk-k', { kind: 'num', defaultVal: 0 });
  const a = d.input('--gamut-cmyk-alpha', { kind: 'num', defaultVal: 1 });
  const packed = d.color('srgb', [c, m, y], k);
  const ch = (nm) => d.mul(d.sub(1, d.clamp(0, d.ch(nm), 1)), d.sub(1, 'alpha'));
  d.output('--gamut-out', d.rel(packed, 'srgb', [ch('r'), ch('g'), ch('b')], a));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
    clsOpts: { selector: '.gamut-device-cmyk', prefix: '--gamut--cmk-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-device-cmyk', args: ['c', 'm', 'y', 'k', 'alpha'].map((x) => `--gamut-cmyk-${x}`), fallback: 'transparent' },
  };
}

const linToSrgb1 = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055);
const fmtYnCorner = (rgb) => {
  if (rgb[0] === 1 && rgb[1] === 1 && rgb[2] === 1) return 'white';
  const bytes = rgb.map((v) => Math.round(Math.min(1, Math.max(0, linToSrgb1(v))) * 255));
  const err = Math.max(...rgb.map((v, i) => Math.abs(v - srgbToLin1(bytes[i] / 255))));
  if (err < 1e-3) return '#' + bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `color(srgb-linear ${rgb.map((v) => fmtDagNum(v, 3)).join(' ')})`;
};

function buildIccCmykDag() {
  const d = new Dag('icc-cmyk');
  const slots = slotAlloc();
  const chs = ['c', 'm', 'y', 'k'];
  const eff = chs.map((x, idx) => {
    const u = d.clamp(0, d.input(`--gamut-cmyk-${x}`, { kind: 'num', defaultVal: 0 }), 1);
    const e = d.mul(u, d.sub(1 + PRESS_TVI, d.mul(PRESS_TVI, u)));
    return idx < 3 ? d.pin(e, { name: slots.num(), initial: '0', reason: `fl5-cmyk-${x}` }) : e;
  });
  const a = d.clamp(0, d.input('--gamut-cmyk-alpha', { kind: 'num', defaultVal: 1 }), 1);

  // Depth-4 SIMD color-mix() multilinear interpolation over 16 opaque srgb-linear Neugebauer primaries
  let layer = FOGRA39_YN.map((rgb) => d.raw(fmtYnCorner(rgb), {
    kind: 'color',
    jsEval: () => ({ space: 'srgb-linear', coords: rgb, alpha: 1 }),
  }));
  for (let axis = 0; axis < 4; axis++) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      next.push(d.mix('srgb-linear', layer[i], layer[i + 1], { pB: eff[axis] }));
    }
    layer = next;
  }
  const out = d.rel(layer[0], 'srgb-linear', ['r', 'g', 'b'].map((c) => d.pow(d.max(0, d.ch(c)), d.num(YULE_NIELSEN_N, 3))), a);
  d.output('--gamut-out', out);
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 3 },
    clsOpts: { selector: '.gamut-icc-cmyk', prefix: '--gamut--icc-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-icc-cmyk', args: ['c', 'm', 'y', 'k', 'alpha'].map((x) => `--gamut-cmyk-${x}`), fallback: 'transparent' },
  };
}

// ============================================================================
// Group 3: Live 3D LUTs (`lut-filmic`, `lut-cine`, `lut-kodak`)
// ============================================================================

// Each channel of the filmic grid is independent. On a cell k + t,
// lerp(1/(k+p), 1/(k+p+1), t) = (k+p+1-t)/((k+p)*(k+p+1)).
// At the last knot t is zero, so the right sample has zero weight.
function filmicCell(d, src) {
  const scaled = d.rel(src, 'srgb', ['r', 'g', 'b'].map(c => d.clamp(0, d.mul(c, 16), 16)), 1);
  return d.rel(scaled, 'srgb', ['r', 'g', 'b'].map(c => {
    const k = d.roundDown(c), t = d.mod(c, 1);
    const term = (a, p) => {
      const left = d.add(k, 16 * p), right = d.add(k, 16 * p + 1);
      return d.div(d.mul(16 * a, d.sub(right, t)), d.max(1, d.mul(left, right)));
    };
    return d.sub(d.add(.871, d.mul(d.num(.04287 / 16, 9), c), term(.731, .5207)), term(.6183, .2718));
  }), 1);
}

// Only the two interior vertices depend on the order of the fractions.
// floor(x-hi)+1 advances a lane at the maximum. ceil(x-lo) advances
// every lane above the minimum. At ties the ambiguous vertex weighs zero.
function tetraCell(d, grid, n, hi, md, lo, evaluate) {
  const slots = slotAlloc();
  const cell = d.pin(grid, { name: slots.color(), reason: 'lut-cell' });
  const sorted = d.pin(d.rel(cell, 'srgb', [hi, md, lo], 1), { name: slots.color(), reason: 'lut-fractions' });
  // Keep an unreadable input invalid at the output despite the two pins.
  const valid = d.mix('srgb', sorted, d.input('--gamut--q-src', { kind: 'color', symbolic: true }), { pB: 0 });
  const rgb = ['r', 'g', 'b'];
  const vertex = (src, index, weight, probe = sorted) => {
    const point = d.rel(src, 'srgb', rgb.map(c => d.div(index(c), n)), 1);
    const color = evaluate(d, point, true);
    return d.mix('srgb', color, d.rel(probe, 'srgb', [null, null, null], weight));
  };
  const v0 = vertex(cell, c => d.roundDown(c), d.sub(1, 'r'), valid);
  const v1 = vertex(d.rel(cell, 'srgb', rgb, hi), c => d.add(d.roundDown(d.sub(c, 'alpha')), 1), d.sub('r', 'g'));
  const v2 = vertex(d.rel(cell, 'srgb', rgb, lo), c => d.neg(d.roundDown(d.sub('alpha', c))), d.sub('g', 'b'));
  const v3 = vertex(cell, c => d.add(d.roundDown(c), 1), 'b');
  return d.rel(d.mix('srgb', d.mix('srgb', v0, v1), d.mix('srgb', v2, v3)), 'srgb', rgb, 1);
}
function buildLiveTetraLutDag(name, _prefix, evalVertexFn, { has65 = false } = {}) {
  const build = (forClass) => {
    const d = new Dag(name);
    const inSafe = sharedGuardIn(d, forClass);
    if (forClass && name === 'lut-filmic') {
      d.output('--gamut-out', filmicCell(d, inSafe));
      return d;
    }
    // Reset the cell size locally even inside a 65-knot ancestor.
    if (forClass) d.output('--gamut--lt-n', d.num(16));
    const n = d.input('--gamut--lt-n', { kind: 'num', defaultVal: forClass ? null : 16, range: [1, 128] });

    if (has65) {
      d.addModifier('.gamut-lut-cine-65', [{ name: '--gamut--lt-n', node: d.num(64) }]);
    }

    const c0 = d.rel(inSafe, 'srgb', ['r', 'g', 'b'].map((c) => d.clamp(0, d.mul(d.ch(c), n), d.sub(n, d.num(1e-4, 4)))), 1);
    const fr = d.mod('r', 1), fg = d.mod('g', 1), fb = d.mod('b', 1);
    const hi = d.max(fr, fg, fb);
    const lo = d.min(fr, fg, fb);
    const md = d.sub(d.add(fr, fg, fb), d.add(hi, lo));

    if (forClass) {
      d.output('--gamut-out', tetraCell(d, c0, n, hi, md, lo, evalVertexFn));
      return d;
    }

    const v0 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.roundDown(d.ch(c), 1), n)), d.sub(1, hi));
    const v1 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.add(d.roundDown(d.ch(c), 1), d.sub(1, d.sign(d.sub(hi, d.mod(d.ch(c), 1))))), n)), d.sub(hi, md));
    const v2 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.add(d.roundDown(d.ch(c), 1), d.sign(d.sub(d.mod(d.ch(c), 1), lo))), n)), d.sub(md, lo));
    const v3 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.add(d.roundDown(d.ch(c), 1), 1), n)), lo);

    const [e0, e1, e2, e3] = [v0, v1, v2, v3].map((vk) => evalVertexFn(d, vk));
    const sum = d.mix('srgb', d.mix('srgb', e0, e1), d.mix('srgb', e2, e3));
    const out = d.rel(sum, 'srgb', ['r', 'g', 'b'].map((c) => d.mul(4, d.ch(c))), 1);
    d.output('--gamut-out', out);
    return d;
  };

  return {
    dag: build(false),
    classDag: build(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
    clsOpts: { tupleAlpha: true, selector: has65 ? `.gamut-${name}, .gamut-lut-cine-65` : `.gamut-${name}`, prefix: '--gamut--z-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: `--gamut-${name}`, args: ['--gamut-in'], fallback: 'var(--gamut-in)' },
  };
}

function buildLutFilmicDag() {
  return buildLiveTetraLutDag('lut-filmic', '--gamut--l-', (d, vk) => d.rel(vk, 'srgb', ['r', 'g', 'b'].map((ch) => {
    const c = d.ch(ch);
    const cp = d.max(0, c);
    return d.mul('alpha', d.add(
      d.num(0.871, 4),
      d.mul(d.num(0.04287, 5), c),
      d.div(d.num(0.731, 4), d.add(cp, d.num(0.5207, 4))),
      d.neg(d.div(d.num(0.6183, 4), d.add(cp, d.num(0.2718, 4)))),
    ));
  }), 1));
}

function buildLutCineDag() {
  return buildLiveTetraLutDag('lut-cine', '--gamut--l-', (d, vk, cell) => {
    const luma = d.add(d.mul(d.num(0.2126, 4), 'r'), d.mul(d.num(0.7152, 4), 'g'), d.mul(d.num(0.0722, 4), 'b'));
    const cl = cell ? 'alpha' : luma;
    if (cell) vk = d.rel(vk, 'srgb', ['r', 'g', 'b'], luma);
    const oml = d.sub(1, cl);
    const cq = d.mul(oml, oml);
    return d.rel(vk, 'srgb', [
      d.mul(cell ? 1 : 'alpha', d.min(1, d.add(d.mul('r', d.add(d.num(0.92, 3), d.mul(cl, d.sub(d.num(0.32, 3), d.mul(d.num(0.02, 2), cl))))), d.mul(d.num(0.05, 2), cl, cl)))),
      d.mul(cell ? 1 : 'alpha', d.min(1, d.add(d.mul(d.num(1.02, 3), 'g'), d.mul(d.add(d.mul(d.num(0.04, 2), 'g'), d.num(0.03, 2)), cq)))),
      d.mul(cell ? 1 : 'alpha', d.min(1, d.add(d.mul('b', d.add(d.num(1.16, 3), d.mul(cl, d.sub(d.mul(d.num(0.1, 2), cl), d.num(0.44, 3))))), d.mul(d.num(0.08, 2), cq)))),
    ], cell ? null : 1);
  }, { has65: true });
}

function buildLutKodakDag() {
  return buildLiveTetraLutDag('lut-kodak', '--gamut--l-', (d, vk, cell) => {
    const sc = (c) => d.mul(c, d.add(d.num(0.15, 3), d.mul(d.num(0.85, 3), c, d.sub(3, d.mul(2, c)))));
    const mapped = [sc(d.ch('r')), sc(d.ch('g')), sc(d.ch('b'))];
    const [sr, sg, sb] = cell ? ['r', 'g', 'b'] : mapped;
    const light = d.add(d.mul(d.num(0.299, 3), 'r'), d.mul(d.num(0.587, 3), 'g'), d.mul(d.num(0.114, 3), 'b'));
    if (cell) vk = d.rel(vk, 'srgb', mapped, light);
    const kl = cell ? 'alpha' : light;
    const omkl = d.sub(1, kl);
    return d.rel(vk, 'srgb', [
      d.mul(cell ? 1 : 'alpha', d.clamp(0, d.add(d.mul(0.94, sr), d.mul(0.08, sg), d.mul(-0.02, sb), d.mul(0.04, kl, omkl)), 1)),
      d.mul(cell ? 1 : 'alpha', d.clamp(0, d.add(d.mul(0.03, sr), d.mul(0.96, sg), d.mul(0.01, sb)), 1)),
      d.mul(cell ? 1 : 'alpha', d.clamp(0, d.add(d.mul(-0.04, sr), d.mul(0.08, sg), d.mul(0.92, sb), d.mul(0.05, omkl, omkl)), 1)),
    ], cell ? null : 1);
  });
}

// ============================================================================
// Group 4: HDR / BT.2100 / Perceptual HDR (9 parts)
// ============================================================================

const REC2100_M = [
  [63426534 / 99577255, 20160776 / 139408157, 47086771 / 278816314],
  [26158966 / 99577255, 472592308 / 697040785, 8267143 / 139408157],
  [0, 19567812 / 697040785, 295819943 / 278816314],
];

function bindPqExps(d, forClass, m2, invM2) {
  let m2Ref = m2, im2Ref = invM2;
  if (forClass && m2 !== null) {
    m2Ref = m2 === PQ_M2 ? rat(d, 2523, 32, true) : rat(d, 42891, 320, true);
  }
  if (forClass && invM2 !== null) {
    im2Ref = invM2 === PQ_INV_M2 ? rat(d, 32, 2523, true) : rat(d, 320, 42891, true);
  }
  return { m2Ref, im2Ref };
}

function buildRec2100Dag(kind) {
  const name = `rec2100-${kind}`;
  const build = (forClass) => {
    const d = new Dag(name);
    const slots = slotAlloc();
    const r = d.input('--gamut-rec2100-r', { kind: 'num', defaultVal: 0 });
    const g = d.input('--gamut-rec2100-g', { kind: 'num', defaultVal: 0 });
    const b = d.input('--gamut-rec2100-b', { kind: 'num', defaultVal: 0 });
    const a = d.input('--gamut-rec2100-alpha', { kind: 'num', defaultVal: 1 });
    const inCol = d.pin(d.color('xyz-d65', [r, g, b], a), { name: slots.color(), initial: 'transparent', reason: 'fl5-rec2100' });

    let lin;
    if (kind === 'linear') {
      lin = inCol;
    } else if (kind === 'hlg') {
      lin = d.rel(inCol, 'xyz-d65', ['x', 'y', 'z'].map((c) => {
        const v = d.ch(c);
        const lo = d.mul(d.num(1.2581, 5), v, v);
        const hi = d.add(d.exp(d.sub(d.mul(d.num(5.5918, 5), v), d.num(4.2876, 5))), d.num(0.089536, 5));
        return d.add(lo, d.mul(d.pos(d.sub(v, 0.5)), d.sub(hi, lo)));
      }), 'alpha');
    } else {
      const { im2Ref } = bindPqExps(d, forClass, null, PQ_INV_M2);
      lin = pqDecodeXyz(d, inCol, { invM2: im2Ref, signed: false, yw: 203, alpha: 'alpha' });
    }
    if (forClass) {
      d.output('--gamut--r20-lin', lin);
      const linRef = d.input('--gamut--r20-lin', { kind: 'color', noneSafe: true, symbolic: true });
      d.output('--gamut-out', d.mat3(linRef, REC2100_M, { space: 'xyz-d65', alpha: 'alpha', minSf: 5 }));
    } else {
      d.output('--gamut-out', d.mat3(lin, REC2100_M, { space: 'xyz-d65', alpha: 'alpha', minSf: 5 }));
    }
    return d;
  };
  return {
    dag: build(false),
    classDag: build(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
    clsOpts: { selector: `.gamut-${name}`, prefix: '--gamut--r-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: `--gamut-${name}`, args: ['r', 'g', 'b', 'alpha'].map((c) => `--gamut-rec2100-${c}`), fallback: 'transparent' },
  };
}

const JZ_PQ = [
  [1, 0.13860504, 0.05804732],
  [1, -0.13860504, -0.05804732],
  [1, -0.09601924, -0.8118919],
];
const JZ_B_MAT = [[1.15, 0, -0.15], [0.34, 0.66, 0], [0, 0, 1]];
const JZ_CONE_M = [
  [0.41478972, 0.579999, 0.0146480],
  [-0.2015100, 1.120649, 0.0531008],
  [-0.0166008, 0.264800, 0.6684799],
];
const JZ_CONE_INV = inv(mmul(JZ_CONE_M, JZ_B_MAT));
const IC_PQ = [
  [1, 0.008609, 0.11103],
  [1, -0.008609, -0.11103],
  [1, 0.56003, -0.32063],
];
const IC_XYZ = [
  [2.07015, -1.32635, 0.206651],
  [0.364739, 0.680566, -0.0453045],
  [-0.0497472, -0.049261, 1.18807],
];
// Shared percentage-aware input unpacker for jzazbz / jzczhz / ictcp (0 <percentage> registers!).
// Channel 0 maps 100% -> 1 directly via color(xyz-d65 in0 0 0); channels 1..2 unpack via hn + S*(component - hn).
function buildHdrSpaceInput(d, spaceName, chs, scale, slots, { forClass = false } = {}) {
  const in0 = d.input(`--gamut-${spaceName}-${chs[0]}`, { kind: 'num', defaultVal: 0 });
  const in1 = d.input(`--gamut-${spaceName}-${chs[1]}`, { kind: 'num', defaultVal: 0 });
  const inA = d.input(`--gamut-${spaceName}-alpha`, { kind: 'num', defaultVal: 1 });
  const hc0 = d.pin(d.color('xyz-d65', [in0, 0, 0], 1), { name: slots.color(), initial: 'transparent', reason: 'hdr-c0' });
  const hc1 = d.pin(d.color('xyz-d65', [0, in1, 0], 1), { name: slots.color(), initial: 'transparent', reason: 'hdr-c1' });
  const hn1 = d.pin(in1, { name: slots.num(), initial: '0', reason: 'hdr-n1' });

  let sNode = d.num(scale, 4);
  let aNode = inA;
  if (forClass) {
    d.output('--gamut--hs-s', sNode);
    sNode = d.input('--gamut--hs-s', { kind: 'num', range: [0.1, 1] });
    d.output('--gamut--hs-a', inA);
    aNode = d.input('--gamut--hs-a', { kind: 'num', range: [0, 1] });
  }

  // Mixing these orthogonal colors premultiplies the channels. The
  // transparent initial value drops only the invalid input. Undo the
  // division by mixed alpha once, before replacing it with the author's
  // alpha. The half and quarter weights survive Firefox's alpha rounding.
  const recover = (k, c) => d.mul(k, 'alpha', c);
  const scaled = (k, c, n) => d.add(n, d.mul(sNode, d.sub(recover(k, c), n)));
  const pair = d.mix('xyz-d65', hc0, hc1);
  if (chs[2] !== null) {
    const in2 = d.input(`--gamut-${spaceName}-${chs[2]}`, { kind: 'num', defaultVal: 0 });
    const hc2 = d.pin(d.color('xyz-d65', [0, 0, in2], 1), { name: slots.color(), initial: 'transparent', reason: 'hdr-c2' });
    const hn2 = d.pin(in2, { name: slots.num(), initial: '0', reason: 'hdr-n2' });
    return d.rel(d.mix('xyz-d65', pair, hc2), 'xyz-d65',
      [recover(4, 'x'), scaled(4, 'y', hn1), scaled(2, 'z', hn2)], aNode);
  }
  return { base: d.rel(pair, 'xyz-d65', [recover(2, 'x'), scaled(2, 'y', hn1), null], 1), inA: aNode };
}

// Shared Jzazbz -> XYZ-D65 core (reused by jzazbz and jzczhz).
function jzazbzToXyz(d, jzIn, { forClass = false } = {}) {
  const { im2Ref } = bindPqExps(d, forClass, null, ZCAM_INV_RHO);
  const iz = d.rel(jzIn, 'xyz-d65', [
    d.div(d.add('x', d.num(JZAZBZ.d0, 6)), d.max(1e-9, d.add(0.44, d.mul(0.56, 'x')))),
    'y',
    'z',
  ], 'alpha');
  const pqIn = d.mat3(iz, JZ_PQ, { space: 'xyz-d65', alpha: 'alpha', minSf: 5 });
  const lms = pqDecodeXyz(d, pqIn, { invM2: im2Ref, signed: true, yw: 203, alpha: 'alpha' });
  return d.mat3(lms, JZ_CONE_INV, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
}

function buildJzazbzDag() {
  const build = (forClass) => {
    const d = new Dag('jzazbz');
    const slots = slotAlloc();
    const inp = buildHdrSpaceInput(d, 'jzazbz', ['jz', 'az', 'bz'], 0.21, slots, { forClass });
    if (forClass) {
      d.output('--gamut--hs-in', inp);
      const ref = d.input('--gamut--hs-in', { kind: 'color', noneSafe: true, symbolic: false });
      d.output('--gamut-out', jzazbzToXyz(d, ref, { forClass: true }));
    } else {
      d.output('--gamut-out', jzazbzToXyz(d, inp));
    }
    return d;
  };
  return {
    dag: build(false),
    classDag: build(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: { selector: '.gamut-jzazbz', prefix: '--gamut--jz-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-jzazbz', args: ['jz', 'az', 'bz', 'alpha'].map((x) => `--gamut-jzazbz-${x}`), fallback: 'transparent' },
  };
}

function buildJzczhzDag() {
  const build = (forClass) => {
    const d = new Dag('jzczhz');
    const slots = slotAlloc();
    const { base, inA } = buildHdrSpaceInput(d, 'jzczhz', ['jz', 'cz', null], 0.26, slots, { forClass });
    // Accept angles and numbers through oklch. Carry one turn through
    // nested alpha and recover radians in Z before mixing. Crossing a
    // mix or a register with fractional alpha would round it in Firefox.
    const hzIn = d.input('--gamut-jzczhz-hz', { kind: 'num', defaultVal: 0 });
    const hue = d.pin(d.color('oklch', [0.5, 1, hzIn], 1), { name: slots.color(), reason: 'jz-hz' });
    const polar = d.rel(hue, 'oklch', [0, 0, 0], d.div(d.mod('h', 360), 360));
    const angle = d.rel(polar, 'xyz-d65', [null, null, d.mul('alpha', d.num(2 * Math.PI, 8))], 1);
    const vector = d.mix('xyz-d65', base, angle);
    const jzIn = d.rel(vector, 'xyz-d65', ['x', d.mul('y', d.cos('z')), d.mul('y', d.sin('z'))], inA);
    if (forClass) {
      d.output('--gamut--hs-in', jzIn);
      const ref = d.input('--gamut--hs-in', { kind: 'color', noneSafe: true, symbolic: false });
      d.output('--gamut-out', jzazbzToXyz(d, ref, { forClass: true }));
    } else {
      d.output('--gamut-out', jzazbzToXyz(d, jzIn));
    }
    return d;
  };
  return {
    dag: build(false),
    classDag: build(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 4 },
    clsOpts: { selector: '.gamut-jzczhz', prefix: '--gamut--jz-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-jzczhz', args: ['jz', 'cz', 'hz', 'alpha'].map((x) => `--gamut-jzczhz-${x}`), fallback: 'transparent' },
  };
}

function buildIctcpDag() {
  const build = (forClass) => {
    const d = new Dag('ictcp');
    const slots = slotAlloc();
    const inp = buildHdrSpaceInput(d, 'ictcp', ['i', 'ct', 'cp'], 0.5, slots, { forClass });
    const { im2Ref } = bindPqExps(d, forClass, null, PQ_INV_M2);
    let src = inp;
    if (forClass) {
      d.output('--gamut--hs-in', inp);
      src = d.input('--gamut--hs-in', { kind: 'color', noneSafe: true, symbolic: false });
    }
    const pqIn = d.mat3(src, IC_PQ, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
    const lms = pqDecodeXyz(d, pqIn, { invM2: im2Ref, signed: false, yw: 203, alpha: 'alpha' });
    d.output('--gamut-out', d.mat3(lms, IC_XYZ, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 }));
    return d;
  };
  return {
    dag: build(false),
    classDag: build(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: { selector: '.gamut-ictcp', prefix: '--gamut--jz-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-ictcp', args: ['i', 'ct', 'cp', 'alpha'].map((x) => `--gamut-ictcp-${x}`), fallback: 'transparent' },
  };
}

function buildHdrColorDag() {
  const build = (forClass) => {
    const d = new Dag('hdr-color');
    const slots = slotAlloc();
    const c2Base = d.input('--gamut-2', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
    const c1Raw = d.input('--gamut-1', { kind: 'color', fallback: c2Base, noneSafe: false, symbolic: true });
    const c2Raw = d.input('--gamut-2', { kind: 'color', fallback: c1Raw, noneSafe: false, symbolic: true });
    let c1 = c1Raw, c2 = c2Raw;
    if (forClass) {
      d.output('--gamut--q-src', c1Raw);
      c1 = d.input('--gamut--q-src', { kind: 'color', noneSafe: false, symbolic: true });
      d.output('--gamut--hc-2', d.input('--gamut-2', { kind: 'color', fallback: c1, noneSafe: false, symbolic: true }));
      c2 = d.input('--gamut--hc-2', { kind: 'color', noneSafe: false, symbolic: true });
    }
    const h1 = d.input('--gamut-h1', { kind: 'num', defaultVal: 0 });
    const h2 = d.input('--gamut-h2', { kind: 'num', defaultVal: 1 });
    const hIn = d.input('--gamut-headroom', { kind: 'num', defaultVal: 0, ambient: true });

    // FL5-safe headroom & weight registers (invalid --gamut-headroom / h1 / h2 fall back to 0 -> first color;
    // --gamut-1 / --gamut-2 stay unpinned so invalid colors propagate IACVT to parent!).

    const hh = d.pin(hIn, { name: slots.num(), initial: '0', reason: 'hdr-headroom' });
    const dh = d.sub(h2, h1);
    let dhRef = dh;
    if (forClass) {
      d.output('--gamut--hc-dh', dh);
      dhRef = d.input('--gamut--hc-dh', { kind: 'num' });
    }
    const wRaw = d.clamp(0, d.div(d.mul(d.sign(dhRef), d.sub(hh, h1)), d.max(1e-30, d.abs(dhRef))), 1);
    const w = d.pin(wRaw, { name: slots.num(), initial: '0', reason: 'fl5-hdr-w' });

    const f1 = d.guardNoneHue(c1, { preserveAlpha: true, preserveHdr: true });
    const f2 = d.guardNoneHue(c2, { preserveAlpha: true, preserveHdr: true });

    // CSS Color HDR §5.1 absolute-XYZ geometric interpolation (e = 0.001 / 203 = 1 / 203000)
    const eps = rat(d, 1, 203000);
    const hdrChan = (ch, lane) => {
      const pair = d.mix('xyz-d65', d.rel(f1, 'xyz-d65', [ch, null, null], null), d.rel(f2, 'xyz-d65', [null, ch, null], null));
      const mn = d.min(0, 'x', 'y');
      const sc = d.rel(pair, 'xyz-d65', [d.add(d.sub('x', mn), eps), d.add(d.sub('y', mn), eps), d.sub(eps, mn)], null);
      const val = d.sub(d.mul('x', d.pow(d.div(d.max(1e-30, 'y'), d.max(1e-30, 'x')), w)), 'z');
      const solved = d.rel(sc, 'xyz-d65', [val, null, null], null);
      return lane === 0 ? solved : d.rel(solved, 'xyz-d65', [null, lane === 1 ? 'x' : null, lane === 2 ? 'x' : null], null);
    };
    const aMix = d.mix(
      'xyz-d65',
      d.rel(f1, 'xyz-d65', [null, null, null], d.add(0.5, d.mul(0.5, 'alpha'))),
      d.rel(f2, 'xyz-d65', [null, null, null], d.add(0.5, d.mul(0.5, 'alpha'))),
      { pB: w },
    );
    const out = d.rel(
      d.mix('xyz-d65', d.mix('xyz-d65', hdrChan('x', 0), hdrChan('y', 1)), d.mix('xyz-d65', hdrChan('z', 2), aMix)),
      'xyz-d65',
      ['x', 'y', 'z'],
      d.sub(d.mul(2, 'alpha'), 1),
    );
    d.output('--gamut-out', out);
    return d;
  };
  return {
    dag: build(false),
    classDag: build(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 2 },
    clsOpts: { selector: '.gamut-hdr-color', prefix: '--gamut--z-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-hdr-color', args: ['--gamut-1', '--gamut-h1', '--gamut-2', '--gamut-h2', '--gamut-headroom'], fallback: 'transparent' },
  };
}

function buildBt2390PqDag() {
  const build = (forClass) => {
    const d = new Dag('bt2390-pq');
    const sig = d.input('--gamut-pq-signal', { kind: 'num', defaultVal: 0.58069 });
    const master = d.input('--gamut-pq-master', { kind: 'num', defaultVal: 1000 });
    const display = d.input('--gamut-pq-display', { kind: 'num', defaultVal: 203 });
    const mBlack = d.input('--gamut-pq-master-black', { kind: 'num', defaultVal: 0 });
    const dBlack = d.input('--gamut-pq-display-black', { kind: 'num', defaultVal: 0 });

    const loc = (k, expr, range) => {
      if (!forClass) return expr;
      d.output(`--gamut--btp-${k}`, expr);
      return d.input(`--gamut--btp-${k}`, { kind: 'num', range });
    };
    const M = forClass
      ? loc('m', pqEncodeScalar(d, master), [0, 2])
      : d.pin(pqEncodeScalar(d, master), { name: '--gamut--btp-m', initial: '0', reason: 'btp-m' });
    const D = loc('d', d.min(M, pqEncodeScalar(d, display)), [0, 2]);
    const B = loc('b', pqEncodeScalar(d, mBlack), [0, 2]);
    const F = pqEncodeScalar(d, dBlack);
    // Exact identities: M - K = 1.5*(M - D) and D - K = 0.5*(M - D)
    const K = d.sub(d.mul(1.5, D), d.mul(0.5, M));
    const t = d.clamp(0, d.div(d.sub(sig, K), d.max(1e-8, d.mul(1.5, d.sub(M, D)))), 1);
    const omT = d.sub(1, t);
    const base = loc('e', d.add(d.min(sig, K), d.mul(0.5, d.sub(M, D), d.sub(1, d.pow(omT, 3)))), [-2, 2]);
    const u = d.max(0, d.div(d.sub(M, base), d.max(1e-8, d.sub(M, B))));
    const out = d.add(base, d.mul(d.sub(F, B), d.pow(u, 4)));
    d.output('--gamut-pq-out', out);
    return d;
  };
  return {
    dag: build(false),
    classDag: build(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
    fnScheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
    clsOpts: { selector: '.gamut-bt2390-pq', prefix: '--gamut--btp-', publicRegisters: [PUB_PQ_OUT_REG] },
    fnOpts: {
      fnName: '--gamut-bt2390-pq',
      outProp: '--gamut-pq-out',
      returnType: '<number>',
      args: ['--gamut-pq-signal', '--gamut-pq-master none', '--gamut-pq-display none', '--gamut-pq-master-black none', '--gamut-pq-display-black none'],
      fallback: '0',
    },
  };
}

// ---- hdr-tone: all 6 methods + sRGB fast-path + 5-gamut hardware classifier ----
const HDR_TARGET_MATS = {
  'display-p3': {
    inM: [[0.822462, 0.177538, 0], [0.0331942, 0.9668058, 0], [0.01708263, 0.07239744, 0.9105199]],
    outM: [[1.22494, -0.2249402, 0], [-0.04205695, 1.042057, 0], [-0.01963755, -0.07863605, 1.098274]],
  },
  rec2020: {
    inM: [[0.6274039, 0.329283, 0.04331307], [0.06909729, 0.9195404, 0.01136232], [0.01639144, 0.08801331, 0.8955953]],
    outM: [[1.660491, -0.5876411, -0.07284986], [-0.1245505, 1.1329, -0.008349423], [-0.01815076, -0.1005789, 1.11873]],
  },
};
const IC_XYZ_TO_LMS = [
  [0.35928, 0.69761, -0.035892],
  [-0.19208, 1.1005, 0.075375],
  [0.0070798, 0.07484, 0.84333],
];
const IC_LMS_TO_IPT = [
  [0.5, 0.5, 0],
  [1.6138, -3.3235, 1.7097],
  [4.3782, -4.2456, -0.13257],
];
const IC_IPT_TO_LMS = [
  [1, 0.008609, 0.11103],
  [1, -0.008609, -0.11103],
  [1, 0.56003, -0.32063],
];
const IC_LMS_TO_XYZ = [
  [2.0702, -1.3263, 0.20665],
  [0.36474, 0.68057, -0.045305],
  [-0.049747, -0.049261, 1.1881],
];

function applyHdrTargetMat(d, src, tgReg, key, clamp0, { outAlpha = clamp0 ? 1 : null } = {}) {
  const chs = ['r', 'g', 'b'];
  const wp3 = d.div(d.mul(d.sub('alpha', 0.2), d.sub(1, 'alpha')), 0.16);
  const w20 = d.div(d.mul(d.sub('alpha', 0.2), d.sub('alpha', 0.6)), 0.32);
  const deltaTerms = (M, i) => {
    const terms = [];
    for (let j = 0; j < 3; j++) {
      if (j === i || M[i][j] === 0) continue;
      terms.push(d.mul(d.num(M[i][j], 6), d.sub(d.ch(chs[j]), d.ch(chs[i]))));
    }
    return terms.length ? d.add(...terms) : d.num(0);
  };
  const rows = [0, 1, 2].map((i) => {
    const e = d.add(
      d.ch(chs[i]),
      d.mul(wp3, deltaTerms(HDR_TARGET_MATS['display-p3'][key], i)),
      d.mul(w20, deltaTerms(HDR_TARGET_MATS.rec2020[key], i)),
    );
    return clamp0 ? d.max(0, e) : e;
  });
  // Place tgReg FIRST so on default sRGB (where tgReg is IACVT), browsers short-circuit var() substitution
  // at token 5 without ever expanding `src`! color-mix() is commutative over disjoint RGB / alpha channels.
  const mixed = d.mix('srgb-linear', tgReg, d.rel(src, 'srgb-linear', chs, null));
  return d.rel(mixed, 'srgb-linear', rows, outAlpha);
}

// opaque: the part reads no alpha from the guarded input (it takes it from --gamut--q-src), so the WebKit guard
// leaves out its own alpha-keeping mix (four relative colors and two calc()s at every load in WebKit).
function sharedGuardIn(d, forClass, { opaque = false } = {}) {
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  if (!forClass) return d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  d.output('--gamut--q-src', rawIn);
  return d.guardNoneHue(d.input('--gamut--q-src', { kind: 'color', noneSafe: false, symbolic: true }), { preserveAlpha: !opaque, preserveHdr: true });
}

function buildHdrToneCore(forClass) {
  const d = new Dag('hdr-tone');
  const slots = slotAlloc();

  // Preserve alpha on the guarded input so default AgX needs 0 color-mix() hops.
  const inSafe = sharedGuardIn(d, forClass, { opaque: false });

  // Adaptive HDR headroom: 1 on standard dynamic range, 4 on (dynamic-range: high), overridable by --gamut-headroom
  const drDef = d.select([{ cond: { kind: 'media', query: '(dynamic-range: high)' }, value: d.num(4) }], d.num(1));
  const hIn = d.input('--gamut-headroom', { kind: 'num', fallback: drDef, ambient: true });
  const hExpr = d.max(0.01, hIn);
  let H = hExpr;
  if (forClass) {
    d.output('--gamut--ht-h', hExpr);
    H = d.input('--gamut--ht-h', { kind: 'num', range: [0.01, 1e6] });
  }
  const masterIn = d.input('--gamut-pq-master', { kind: 'num', defaultVal: 10000 });
  const tgt = forClass
    ? d.input('--gamut--ht-ts', { kind: 'kw' })
    : d.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true });

  // 5-gamut hardware classifier on color(srgb-linear 1 0 0) — invariant to BT.2020 vs CSS Color 4 gamma 2.4:
  //   srgb (r=1, g=0), a98-rgb (r=.859, g=0), prophoto-rgb (r=.702, g=.276) -> alpha=0.2;
  //   display-p3 (r=.917, g=.200) -> 0.6; rec2020 (r=.792 BT.2020 / .823 gamma-2.4, g>.23) -> 1.0.
  const tgAlpha = d.add(
    0.2,
    d.mul(
      0.4,
      d.pos(d.sub('g', 0.1)),
      d.pos(d.sub('r', 0.75)),
      d.add(1, d.pos(d.sub(0.87, 'r'))),
    ),
  );
  const tgRaw = d.rel(d.color('srgb-linear', [1, 0, 0], 1), tgt, [null, null, null], tgAlpha);
  let tgMix;
  if (forClass) {
    d.output('--gamut--ht-tg', d.rel(tgRaw, 'srgb-linear', [null, null, null], 'alpha'));
    tgMix = d.input('--gamut--ht-tg', { kind: 'color', noneSafe: true, symbolic: true });
  } else {
    const tg = d.pin(d.rel(tgRaw, 'srgb-linear', [0, 0, 0], 'alpha'), { name: slots.color(), reason: 'ht-tg' });
    tgMix = d.rel(tg, 'srgb-linear', [null, null, null], 'alpha');
  }

  const idIn = (src, outAlpha = 1) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.max(0, d.ch(c))), outAlpha);

  // Class mode uses 0.1.5's guaranteed-invalid `--gamut--ht-ts: var(--gamut-target)` specialization:
  // default sRGB elements skip tg + ingress/egress target matrices in ALL 3 engines (Chrome/WebKit/Firefox)
  // with 0 `@supports (if)` rules and 0 target `@container` rules!
  // Fn/evalDag mode selects directly on `--gamut-target` (native Chrome `if()` / JS eval).
  const isWideFn = (wideVal, srgbVal) => d.select([
    { cond: { kind: 'style', prop: '--gamut-target', value: 'display-p3' }, value: wideVal },
    { cond: { kind: 'style', prop: '--gamut-target', value: 'rec2020' }, value: wideVal },
  ], srgbVal);

  let htA, htAo;
  if (forClass) {
    d.output('--gamut--ht-ts', d.input('--gamut-target', { kind: 'kw', ambient: true }));
    d.output('--gamut--ht-ai', applyHdrTargetMat(d, inSafe, tgMix, 'inM', true, { forClass: true }));
    htA = d.pin(
      d.input('--gamut--ht-ai', { kind: 'color', fallback: idIn(inSafe), noneSafe: true, symbolic: true, alpha: 'opaque' }),
      { name: slots.color(), reason: 'ht-a' },
    );
    d.output('--gamut--ht-ao0', d.rel(applyHdrTargetMat(d, htA, tgMix, 'outM', false, { forClass: true }), 'srgb-linear', ['r', 'g', 'b'], 1));
    htAo = d.input('--gamut--ht-ao0', { kind: 'color', fallback: htA, noneSafe: true, symbolic: true, alpha: 'opaque' });
  } else {
    htA = d.pin(isWideFn(applyHdrTargetMat(d, inSafe, tgMix, 'inM', true), idIn(inSafe)), { name: slots.color(), reason: 'ht-a' });
    htAo = isWideFn(d.rel(applyHdrTargetMat(d, htA, tgMix, 'outM', false), 'srgb-linear', ['r', 'g', 'b'], 1), htA);
  }

  // Method selector helper (default: Blender 4.0 AgX)
  const pickMethod = ({ agx, aces, pbr, bt, ic, invPbr }) => d.select([
    { cond: { kind: 'style', prop: '--gamut-method', value: 'aces' }, value: aces },
    { cond: { kind: 'style', prop: '--gamut-method', value: 'pbr-neutral' }, value: pbr },
    { cond: { kind: 'style', prop: '--gamut-method', value: 'bt2390' }, value: bt },
    { cond: { kind: 'style', prop: '--gamut-method', value: 'ictcp' }, value: ic },
    { cond: { kind: 'style', prop: '--gamut-method', value: 'inv-pbr' }, value: invPbr },
  ], agx);

  const black = d.color('srgb-linear', [0, 0, 0], 1);

  // ---- Stage B (shared across all 6 methods) ----
  // 1. AgX B (folded log2/16.5 constants -> saves 6 divisions per element vs /LN2 /16.5)
  const agxB = d.rel(
    d.mat3(htA, AGX_IN, { space: 'srgb-linear', alpha: 1, minSf: 5 }),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.clamp(0, d.add(d.mul(d.num(1 / (LN2 * 16.5), 5), d.log(d.max(1e-10, d.div(d.ch(c), H)))), d.num(12.4739 / 16.5, 5)), 1)),
    1,
  );
  // 2. ACES B (`max(0.01, H)` proves divisor > 0 for standalone `.gamut-hdr-aces` in ai-audit)
  const acesIn = d.rel(htA, 'srgb-linear', ACES_IN.map((row) => d.div(dot3(d, row, ['r', 'g', 'b'], 5), d.max(0.01, H))), 1);
  const acesB = d.rel(acesIn, 'srgb-linear', ['r', 'g', 'b'].map((c) => {
    const v = d.ch(c);
    return d.div(
      d.sub(d.mul(v, d.add(v, d.num(0.0245786, 6))), d.num(0.000090537, 6)),
      d.max(0.2, d.add(d.mul(v, d.add(d.mul(d.num(0.983729, 6), v), d.num(0.432951, 6))), d.num(0.238081, 6))),
    );
  }), 1);
  // 3. Khronos PBR Neutral B
  const pbrOff = d.rel(
    d.rel(htA, 'srgb-linear', [d.min('r', 'g', 'b', 0.08), 0, 0], 1),
    'srgb-linear',
    [0, 1, 2].map(() => d.sub(d.mul(6.25, 'r', 'r'), 'r')),
    1,
  );
  const pbrB = d.rel(d.mix('srgb-linear', htA, pbrOff), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))), 1);
  const { m2Ref: htPqM2, im2Ref: htPqIm2 } = bindPqExps(d, forClass, PQ_M2, PQ_INV_M2);
  // 4. ITU-R BT.2390-11 B (computes log gain in xyz.y = srgb-linear.g)
  const btPqIn = d.rel(htAo, 'xyz-d65', [d.mul(203, 'y'), d.mul(203, H), d.max(d.mul(203, H), masterIn)], 1);
  const btEetf = bt2390EetfTriple(d, pqEncodeXyz(d, btPqIn, htPqM2));
  const btYout = pqDecodeXyz(d, btEetf, { invM2: htPqIm2, signed: false, yw: 203, alpha: 1 });
  const btYmix = d.mix('xyz-d65', d.rel(btYout, 'xyz-d65', ['x', null, null], 1), d.rel(htAo, 'xyz-d65', [null, 'y', null], 1));
  const btLogG = d.rel(btYmix, 'xyz-d65', [d.log(d.max(1e-30, d.clamp(0, d.div('x', d.max(1e-10, 'y')), 1))), 0, 0], 1);
  const btB = d.rel(btLogG, 'xyz-d65', [d.mul(d.num(0.950456, 6), 'x'), 'x', d.mul(d.num(1.0889, 5), 'x')], 1);
  // 5. Dolby Vision ICtCp B
  const icLms = d.rel(htAo, 'xyz-d65', IC_XYZ_TO_LMS.map((row) => d.mul(203, d.max(0, dot3(d, row, ['x', 'y', 'z'], 5)))), 1);
  const icB = d.mat3(pqEncodeXyz(d, icLms, htPqM2), IC_LMS_TO_IPT, { space: 'xyz-d65', alpha: 1, minSf: 5 });
  // 6. Inverse Khronos PBR Neutral B
  const invY0 = d.rel(htA, 'srgb-linear', [d.max('r', 'g', 'b'), H, 0], 1);
  const invY1 = d.rel(invY0, 'srgb-linear', [
    'r',
    d.min('g', d.add(d.sub(d.min('r', 0.76), 0.24), d.div(0.0576, d.max(1e-6, d.sub(1, d.max('r', 0.76)))))),
    0,
  ], 1);
  const invYRaw = d.rel(invY1, 'srgb-linear', [
    d.log(d.max(1e-30, d.div(d.mul('g', d.add(1, d.mul(0.15, d.max(0, d.sub('g', 'r'))))), d.max(1e-7, 'r')))),
    d.mul(-0.15, 'g', d.max(0, d.sub('g', 'r'))),
    0,
  ], 1);
  let invY = invYRaw;
  if (forClass) {
    d.output('--gamut--ht-invy', invYRaw);
    invY = d.input('--gamut--ht-invy', { kind: 'color', noneSafe: true, symbolic: true, alpha: 'opaque' });
  }
  const invB = d.rel(
    d.mix('srgb-linear', scaleByLogRgb(d, htA, invY, 'r'), d.rel(invY, 'srgb-linear', ['g', 'g', 'g'], 1)),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.max(0, d.mul(2, d.ch(c)))),
    1,
  );

  const htB = d.pin(pickMethod({ agx: agxB, aces: acesB, pbr: pbrB, bt: btB, ic: icB, invPbr: invB }), { name: slots.color(), reason: 'ht-b' });

  // ---- Stage P (unregistered in class mode -> 0 barrier cost on default AgX; pinned in @function) ----
  const pbrKs = d.max(0, d.sub(d.mul(0.8, H), 0.04));
  const pbrP0 = d.rel(htB, 'srgb-linear', [d.max('r', 'g', 'b'), pbrKs, H], 1);
  const pbrP1 = d.rel(pbrP0, 'srgb-linear', [
    'r',
    d.sub(d.add(d.min('r', 'g'), d.sub('b', 'g')), d.div(d.mul(d.sub('b', 'g'), d.sub('b', 'g')), d.max(1e-7, d.sub(d.add(d.max('r', 'g'), 'b'), d.mul(2, 'g'))))),
    0,
  ], 1);
  const pbrDen = d.add(d.mul(0.15, d.max(0, d.sub('r', 'g'))), 1);
  const pbrP = d.rel(pbrP1, 'srgb-linear', [
    d.log(d.max(1e-30, d.div(d.div('g', d.max(1e-7, 'r')), pbrDen))),
    d.mul('g', d.sub(1, d.div(1, pbrDen))),
    0,
  ], 1);

  const icEm = pqEncodeXyz(d, d.color('xyz-d65', [0, d.mul(203, H), d.max(d.mul(203, H), masterIn)], 1), htPqM2);
  const icEetf = bt2390EetfTriple(d, d.mix('xyz-d65', d.rel(htB, 'xyz-d65', ['x', null, null], 1), d.rel(icEm, 'xyz-d65', [null, 'y', 'z'], 1)));
  const icScIn = d.mix('xyz-d65', d.rel(icEetf, 'xyz-d65', ['x', 'y', null], 1), d.rel(htB, 'xyz-d65', [null, null, 'x'], 1));
  const icSc = d.mul(d.min(1, d.div('x', d.max(1e-6, 'z'))), d.sub(1, d.mul('y', 'y')));
  const icP = d.rel(icScIn, 'xyz-d65', ['x', d.log(d.max(1e-30, icSc)), icSc], 1);

  const htP = d.pin(
    d.select([
      { cond: { kind: 'style', prop: '--gamut-method', value: 'pbr-neutral' }, value: pbrP },
      { cond: { kind: 'style', prop: '--gamut-method', value: 'ictcp' }, value: icP },
    ], black),
    { name: slots.color(), reason: 'ht-p' },
  );
  const pbrPSrc = htP;
  const icPSrc = htP;

  // ---- Stage C (shared across all 6 methods) ----
  const agxPoly = (c) => d.sub(
    d.mul(c, d.add(d.num(0.1191, 4), d.mul(c, d.add(d.num(0.4298, 4), d.mul(c, d.add(d.num(-6.868, 4), d.mul(c, d.add(d.num(31.96, 4), d.mul(c, d.add(d.num(-40.14, 4), d.mul(15.5, c))))))))))),
    d.num(0.00232, 4),
  );
  const agxSig = d.rel(htB, 'srgb-linear', ['r', 'g', 'b'].map((c) => agxPoly(d.ch(c))), 1);
  const agxC = d.rel(
    d.mat3(agxSig, AGX_OUT, { space: 'srgb-linear', alpha: 1, minSf: 5 }),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.mul(d.pow(d.max(0, d.ch(c)), 2.2), H)),
    1,
  );

  const acesC = d.rel(
    d.mat3(htB, ACES_OUT, { space: 'srgb-linear', alpha: 1, minSf: 5 }),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.mul(d.clamp(0, d.ch(c), 1), H)),
    1,
  );

  const pbrC = d.rel(
    d.mix('srgb-linear', scaleByLogRgb(d, htB, pbrPSrc, 'r'), d.rel(pbrPSrc, 'srgb-linear', ['g', 'g', 'g'], 1)),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))),
    1,
  );

  const btC = scaleByLogRgb(d, htA, htB, 'g');

  const icLm = d.mix(
    'xyz-d65',
    d.rel(htB, 'xyz-d65', [null, d.log(d.max(1, d.add('y', 5))), d.log(d.max(1, d.add('z', 5)))], 1),
    d.rel(icPSrc, 'xyz-d65', [null, 'y', 'y'], 1),
  );
  const icScC = d.mix(
    'xyz-d65',
    d.rel(icLm, 'xyz-d65', [null, d.exp(d.mul(2, 'y')), d.exp(d.mul(2, 'z'))], 1),
    d.rel(icPSrc, 'xyz-d65', [null, d.mul(-5, 'z'), d.mul(-5, 'z')], 1),
  );
  const icIptOut = d.rel(d.mix('xyz-d65', d.rel(icPSrc, 'xyz-d65', ['x', null, null], 1), icScC), 'xyz-d65', ['x', d.mul(2, 'y'), d.mul(2, 'z')], 1);
  const icXyzOut = d.mat3(
    pqDecodeXyz(d, d.mat3(icIptOut, IC_IPT_TO_LMS, { space: 'xyz-d65', alpha: 1, minSf: 5 }), { invM2: htPqIm2, signed: false, yw: 203, alpha: 1 }),
    IC_LMS_TO_XYZ,
    { space: 'xyz-d65', alpha: 1, minSf: 5 },
  );
  let icC;
  if (forClass) {
    d.output('--gamut--ht-ix', icXyzOut);
    const ixRef = d.input('--gamut--ht-ix', { kind: 'color', noneSafe: true, symbolic: true, alpha: 'opaque' });
    d.output('--gamut--ht-icm', applyHdrTargetMat(d, ixRef, tgMix, 'inM', true, { forClass: true }));
    icC = d.input('--gamut--ht-icm', { kind: 'color', fallback: idIn(ixRef), noneSafe: true, symbolic: true, alpha: 'opaque' });
  } else {
    icC = isWideFn(applyHdrTargetMat(d, icXyzOut, tgMix, 'inM', true), idIn(icXyzOut));
  }

  const invOff = d.rel(
    d.rel(htB, 'srgb-linear', [d.clamp(0, d.min('r', 'g', 'b'), 0.04), 0, 0], 1),
    'srgb-linear',
    [0, 1, 2].map(() => d.sub(d.mul(0.4, d.sqrt(d.max(0, 'r'))), 'r')),
    1,
  );
  const invC = d.rel(d.mix('srgb-linear', htB, invOff), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))), 1);

  const htC = d.pin(pickMethod({ agx: agxC, aces: acesC, pbr: pbrC, bt: btC, ic: icC, invPbr: invC }), { name: slots.color(), reason: 'ht-c' });

  // Egress: sRGB fast-path skips outM completely; display-p3/rec2020 convert back to srgb-linear + keepAlpha
  if (forClass) {
    d.output('--gamut--ht-oc', applyHdrTargetMat(d, htC, tgMix, 'outM', false, { forClass: true }));
    const outRgb = d.input('--gamut--ht-oc', {
      kind: 'color',
      fallback: d.rel(htC, 'srgb-linear', ['r', 'g', 'b'], null),
      noneSafe: true,
      symbolic: true,
      alpha: 'missing',
    });
    const rawSrc = d.input('--gamut--q-src', { kind: 'color', noneSafe: false, symbolic: true });
    const alphaCarry = d.rel(rawSrc, 'srgb-linear', [null, null, null], d.add(0.5, d.mul(0.5, 'alpha')));
    d.output('--gamut-out', d.rel(d.mix('srgb-linear', outRgb, alphaCarry), 'srgb-linear', ['r', 'g', 'b'], d.sub(d.mul(2, 'alpha'), 1)));

    // Target modifier classes: .gamut-hdr-target-srgb resets --gamut--ht-ts to `initial` (sRGB fast path!).
    // Method modifier classes (.gamut-hdr-agx / aces / pbr-neutral / bt2390 / ictcp / inv-pbr) are synthesized
    // cleanly in compileSpacesBundle() without placing non-AgX bodies on base .gamut-hdr-tone!
    d.addModifier('.gamut-hdr-target-srgb', [{ name: '--gamut--ht-ts', node: d.kw('initial') }]);
    d.addModifier('.gamut-hdr-target-p3', [{ name: '--gamut--ht-ts', node: d.kw('display-p3') }]);
    d.addModifier('.gamut-hdr-target-rec2020', [{ name: '--gamut--ht-ts', node: d.kw('rec2020') }]);
  } else {
    const outRgb = isWideFn(applyHdrTargetMat(d, htC, tgMix, 'outM', false), htC);
    d.output('--gamut-out', d.keepAlpha(outRgb, inSafe, { space: 'srgb-linear' }));
  }

  return d;
}

// Resolve the shared stage-B/P/C method switches once. Each private body is
// lowered from the original graph with its method fixed, so AgX never binds
// BT.2390, ICtCp or inverse-PBR intermediates. Default AgX + sRGB dispatches
// straight to a 1-frame kernel with direct alpha passthrough (no keepAlpha mix).
function lowerHdrMethods(dag, sched, pool, options) {
  const variants = ['aces', 'pbr-neutral', 'bt2390', 'ictcp', 'inv-pbr'];
  const args = options.args.filter(arg => !arg.startsWith('--gamut-method '));
  const definitions = [];
  for (const method of variants) {
    const fnName = '--gamut--tone-' + method;
    const body = lowerFn(dag, sched, pool, {
      ...options, fnName, args, styleValues: { '--gamut-method': method },
    });
    definitions.push(body.css);
  }
  const agxWide = lowerFn(dag, sched, pool, {
    ...options, fnName: '--gamut--tone-agx-w', args, styleValues: { '--gamut-method': 'agx' }, _specialized: true,
  });
  definitions.push(agxWide.css);
  const agxSrgbFn = [
    '@function --gamut--tone-agx(--gamut-in: initial, --_h <number>: 1) returns <color> {',
    '  result: color(from color(from color(from color(from var(--gamut-in) srgb-linear max(0, r) max(0, g) max(0, b)) srgb-linear clamp(0, .087436 * log((.84248 * r + .078434 * g + .079224 * b) / var(--_h) + 1e-10) + .75599, 1) clamp(0, .087436 * log((.042328 * r + .87847 * g + .079166 * b) / var(--_h) + 1e-10) + .75599, 1) clamp(0, .087436 * log((.042376 * r + .078434 * g + .87914 * b) / var(--_h) + 1e-10) + .75599, 1)) srgb-linear calc(r * (.1191 + r * (.4298 + r * (-6.868 + r * (31.96 + r * (-40.14 + 15.5 * r))))) - .00232) calc(g * (.1191 + g * (.4298 + g * (-6.868 + g * (31.96 + g * (-40.14 + 15.5 * g))))) - .00232) calc(b * (.1191 + b * (.4298 + b * (-6.868 + b * (31.96 + b * (-40.14 + 15.5 * b))))) - .00232)) srgb-linear calc(pow(max(0, r * 1.1969 - .098021 * g - .09903 * b), 2.2) * var(--_h)) calc(pow(max(0, r * -.052897 + 1.1519 * g - .098961 * b), 2.2) * var(--_h)) calc(pow(max(0, r * -.052972 - .098043 * g + 1.1511 * b), 2.2) * var(--_h)));',
    '}',
  ].join('\n');
  definitions.push(agxSrgbFn);
  const hrDef = 'if(media(dynamic-range: high): 4; else: 1)';
  const agxCallSet = '--gamut--tone-agx(var(--gamut-in, black), max(.01, var(--gamut-headroom)))';
  const agxCallDef = `--gamut--tone-agx(var(--gamut-in, black), ${hrDef})`;
  const agxCallAny = `--gamut--tone-agx(var(--gamut-in, black), max(.01, if(style(--gamut-headroom: none): ${hrDef}; else: var(--gamut-headroom))))`;
  const callArgs = '(var(--gamut-in, black), var(--gamut-headroom, none), var(--gamut-target, none))';
  const publicCss = [
    '@function --gamut-hdr-tone(--gamut-in: initial, --gamut-method: none, --gamut-headroom: none, --gamut-target: none) returns <color> {',
    '  result: var(--gamut-in);',
    '  @supports (color: if(style(--a: b): red)) and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) {',
    '    result: if(',
    `      style(--gamut-method: none) and style(--gamut-target: none) and (not style(--gamut-headroom: none)): ${agxCallSet};`,
    `      style(--gamut-method: none) and style(--gamut-target: none): ${agxCallDef};`,
    ...variants.map((m) => `      style(--gamut-method: ${m}): --gamut--tone-${m}${callArgs};`),
    `      style(--gamut-target: display-p3): --gamut--tone-agx-w${callArgs};`,
    `      style(--gamut-target: rec2020): --gamut--tone-agx-w${callArgs};`,
    `      else: ${agxCallAny}`,
    '    );',
    '  }',
    '}',
  ].join('\n');
  return { css: [...definitions, publicCss].join('\n'), maxBarrierDepth: agxWide.maxBarrierDepth ?? -1 };
}

function buildHdrToneDag() {
  return {
    dag: buildHdrToneCore(false),
    classDag: buildHdrToneCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 4 },
    fnScheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: {
      selector: '.gamut-hdr-tone', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG],
      // A chromatic input needs no polar repair. Keep the source alpha on
      // --q-src and share the same grey predicate as the gamut mappers.
      hueRegister: { name: '--gamut--res', source: 'var(--gamut-in, black)' },
      extraRegisters: [{ name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' }],
    },
    fnOpts: { fnName: '--gamut-hdr-tone', args: ['--gamut-in', '--gamut-method none', '--gamut-headroom none', '--gamut-target none'], fallback: 'var(--gamut-in)' },
  };
}

// ============================================================================
// Group 5: Viewing-Condition Appearance (`zcam`, `dark-adapt`, `hk-match`, `cam16-vc`, `hct-vc`)
// ============================================================================

const D65_TARGET = [0.950429, 1, 1.0889];
const CONE = mmul(JZ_CONE_M, JZ_B_MAT);
const M16_INV = inv(M16);
const CONE_M16INV = mmul(CONE, M16_INV);
const M16_CONE_INV = inv(CONE_M16INV);
const OPP = [
  [0, 1, 0],
  [3.524, -4.066708, 0.542708],
  [0.199076, 1.096799, -1.295875],
];
const OPP_INV = inv(OPP);
const MT_D65 = mul(M16, D65_TARGET);
const PQ_EPS = 3.7035226210190005e-11;
const CAM16_DN_COS = (3.05 * 220) / 1403;
const CAM16_DN_SIN = (-27 + 1.05 * 6300) / 1403;

// Exact Lagrange quadratic F in {1, 0.9, 0.8} -> c in {0.69, 0.59, 0.525}
const FS_POLY = (() => {
  const [x0, y0, x1, y1, x2, y2] = [1, 0.69, 0.9, 0.59, 0.8, 0.525];
  const l0 = y0 / ((x0 - x1) * (x0 - x2));
  const l1 = y1 / ((x1 - x0) * (x1 - x2));
  const l2 = y2 / ((x2 - x0) * (x2 - x1));
  return [l0 + l1 + l2, -(l0 * (x1 + x2) + l1 * (x0 + x2) + l2 * (x0 + x1)), l0 * x1 * x2 + l1 * x0 * x2 + l2 * x0 * x1];
})();

function addVcTokensAndModifiers(d, { includeTo = true } = {}) {
  d.addRootToken('--gamut-surround-average', d.num(1));
  d.addRootToken('--gamut-surround-dim', d.num(0.9));
  d.addRootToken('--gamut-surround-dark', d.num(0.8));
  for (const k of ['d65', 'd50', 'a']) {
    const [wx, , wz] = ZCAM_WHITES[k];
    d.addModifier(`.gamut-white-${k}`, [
      { name: '--gamut-white-x', node: d.num(wx, 6) },
      { name: '--gamut-white-z', node: d.num(wz, 6) },
    ]);
    if (includeTo) {
      d.addModifier(`.gamut-to-${k}`, [
        { name: '--gamut-to-white-x', node: d.num(wx, 6) },
        { name: '--gamut-to-white-z', node: d.num(wz, 6) },
      ]);
    }
  }
}

// Shared viewing-condition slot (CAT16 / M16 adaptation, surround quadratic, white-point selection).
// When `emitLocals` is true (class mode), binds shared unregistered `--gamut--v1-*` / `--gamut--v2-*`
// intermediates so all 5 viewing-condition parts (`zcam`, `dark-adapt`, `hk-match`, `cam16-vc`, `hct-vc`)
// share ONE copy of the slot math cleanly.
function buildVcSlot(d, slot, {
  targetCone = MT_D65,
  defaultYw = 203,
  defaultLa = 100,
  defaultYb = null,
  fromVc = null,
  overrideF = null,
  overrideLa = null,
  overrideYb = null,
  emitLocals = false,
  gPrefix = null,
} = {}) {
  const pickWhite = (prop, coordIdx, fallbackNode) => d.select([
    { cond: { kind: 'style', prop, value: 'd50' }, value: d.num(ZCAM_WHITES.d50[coordIdx], 6) },
    { cond: { kind: 'style', prop, value: 'a' }, value: d.num(ZCAM_WHITES.a[coordIdx], 6) },
    ...(fromVc ? [{ cond: { kind: 'style', prop, value: 'd65' }, value: d.num(ZCAM_WHITES.d65[coordIdx], 6) }] : []),
  ], fallbackNode);

  const p = slot === 1 ? '--gamut--v1-' : '--gamut--v2-';
  const loc = (suffix, expr, range) => {
    if (!emitLocals) return expr;
    d.output(`${p}${suffix}`, expr);
    return d.input(`${p}${suffix}`, { kind: 'num', range });
  };

  let wx, wz, f, yw, la, yb;
  if (slot === 1) {
    const xSel = pickWhite('--gamut-white', 0, d.num(ZCAM_WHITES.d65[0], 6));
    const zSel = pickWhite('--gamut-white', 2, d.num(ZCAM_WHITES.d65[2], 6));
    wx = loc('wx', d.input('--gamut-white-x', { kind: 'num', fallback: xSel }), [0.1, 2]);
    wz = loc('wz', d.input('--gamut-white-z', { kind: 'num', fallback: zSel }), [0.1, 2]);
    f = loc('f', d.clamp(0.5, d.input('--gamut-surround', { kind: 'num', defaultVal: 1 }), 1.2), [0.5, 1.2]);
    yw = loc('yw', d.max(1e-6, d.input('--gamut-hdr-white-nits', isRef(defaultYw) ? { kind: 'num', fallback: defaultYw } : { kind: 'num', defaultVal: defaultYw })), [1e-6, 1e6]);
    la = loc('la', d.max(1e-6, d.input('--gamut-hdr-la', isRef(defaultLa) ? { kind: 'num', fallback: defaultLa } : { kind: 'num', defaultVal: defaultLa })), [1e-6, 1e6]);
    yb = loc('yb', d.max(1e-6, d.input('--gamut-hdr-background', {
      kind: 'num',
      fallback: isRef(defaultYb) ? defaultYb : (defaultYb !== null ? d.num(defaultYb, 7) : d.mul(yw, 0.2)),
    })), [1e-6, 1e6]);
  } else {
    const xSel = pickWhite('--gamut-to-white', 0, fromVc.wx);
    const zSel = pickWhite('--gamut-to-white', 2, fromVc.wz);
    wx = loc('wx', d.input('--gamut-to-white-x', { kind: 'num', fallback: xSel }), [0.1, 2]);
    wz = loc('wz', d.input('--gamut-to-white-z', { kind: 'num', fallback: zSel }), [0.1, 2]);
    yw = loc('yw', d.max(1e-6, d.input('--gamut-to-white-nits', { kind: 'num', fallback: fromVc.yw })), [1e-6, 1e6]);
    f = loc('f', d.clamp(0.5, overrideF ?? d.input('--gamut-to-surround', { kind: 'num', fallback: fromVc.f }), 1.2), [0.5, 1.2]);
    la = loc('la', d.max(1e-6, overrideLa ?? d.input('--gamut-to-la', { kind: 'num', fallback: fromVc.la })), [1e-6, 1e6]);
    yb = loc('yb', d.max(1e-6, overrideYb ?? d.input('--gamut-to-background', { kind: 'num', fallback: d.mul(yw, d.div(fromVc.yb, fromVc.yw)) })), [1e-6, 1e6]);
  }

  const nb = loc('nb', d.max(1e-9, d.div(yb, yw)), [1e-9, 1e6]);
  // Completed square of FS_POLY (1.75*f^2 - 2.325*f + 1.265 = 0.492768 + 1.75*(f - 0.664286)^2):
  // reads `f` ONCE instead of twice and is strictly >= 0.492768 > 0 (interval-proven without max(0.1, ...)).
  const fs = loc('fs', d.add(d.num(0.492768, 6), d.mul(1.75, d.pow(d.sub(f, d.num(0.664286, 6)), 2))), [0.49, 2]);
  const D = loc('d', d.clamp(0, d.mul(f, d.sub(1, d.div(d.exp(d.div(d.sub(d.neg(la), 42), 92)), 3.6))), 1), [0, 1]);
  const mw = [0, 1, 2].map((i) => d.add(d.mul(d.num(M16[i][0], 7), wx), d.num(M16[i][1], 7), d.mul(d.num(M16[i][2], 7), wz)));
  const g = [0, 1, 2].map((i) => {
    const raw = d.add(d.sub(1, D), d.div(d.mul(D, d.num(targetCone[i], 7)), d.max(1e-9, mw[i])));
    if (emitLocals && gPrefix) {
      d.output(`${gPrefix}g${i}`, raw);
      return d.input(`${gPrefix}g${i}`, { kind: 'num', range: [1e-9, 1e6] });
    }
    return loc(`g${i}`, emitLocals ? raw : d.max(1e-9, raw), [1e-9, 1e6]);
  });
  return { wx, wz, f, yw, la, yb, nb, fs, D, mw, g };
}

function buildZcamScalars(d, vc, slots = null, { emitN = false, outPrefix = null, pinIwSlot = null } = {}) {
  const c1w = d.add(d.mul(d.num(CONE[1][0], 7), vc.wx), d.num(CONE[1][1], 7), d.mul(d.num(CONE[1][2], 7), vc.wz));
  const nRaw = d.mul(1.6, vc.fs, d.pow(vc.nb, -0.06));
  let n = nRaw;
  if (emitN || outPrefix) {
    const nm = outPrefix ? `${outPrefix}n` : '--gamut--v1-n';
    d.output(nm, nRaw);
    n = d.input(nm, { kind: 'num', range: [1e-6, 10] });
  }
  const iwRaw = d.max(1e-12, pqEncodeScalar(d, d.mul(vc.yw, c1w), ZCAM_RHO));
  let iw;
  if (slots) iw = d.pin(iwRaw, { name: slots.num(), initial: '0', reason: 'zc-iw' });
  else if (pinIwSlot) iw = d.pin(iwRaw, { name: pinIwSlot, initial: '0', reason: 'zc-iw2' });
  else if (outPrefix) {
    d.output(`${outPrefix}iw`, iwRaw);
    iw = d.input(`${outPrefix}iw`, { kind: 'num', range: [1e-12, 10] });
  } else iw = iwRaw;
  const kcRaw = d.exp(d.sub(
    d.num(1.309333, 7),
    d.add(d.mul(2.2, d.log(vc.fs)), d.mul(0.3, d.log(vc.nb)), d.mul(d.add(0.78, n), d.log(iw))),
  ));
  let kc;
  if (slots) kc = d.pin(kcRaw, { name: slots.num(), initial: '0', reason: 'zc-kc' });
  else if (outPrefix) {
    d.output(`${outPrefix}kc`, kcRaw);
    kc = d.input(`${outPrefix}kc`, { kind: 'num', range: [1e-12, 1e6] });
  } else kc = kcRaw;
  return { ...vc, n, iw, kc };
}

function zcamQRatio(d, z1, z2, { forClass = false } = {}) {
  const fLa = (la) => d.max(1e-9, d.sub(1, d.exp(d.mul(rat(d, -16, 3), la))));
  const qr = d.mul(
    d.div(z2.kc, forClass ? z1.kc : d.max(1e-12, z1.kc)),
    d.exp(d.add(
      d.mul(0.05, d.sub(d.log(z2.nb), d.log(z1.nb))),
      d.mul(0.78, d.sub(d.log(z2.iw), d.log(z1.iw))),
      d.div(d.sub(d.log(z1.la), d.log(z2.la)), 15),
      d.mul(0.2, d.sub(d.log(fLa(z1.la)), d.log(fLa(z2.la)))),
    )),
  );
  if (!forClass) return qr;
  d.output('--gamut--zc-qr', qr);
  return d.input('--gamut--zc-qr', { kind: 'num', range: [1e-6, 1e6] });
}

const zcamEcc = (d, hCh) => d.pow(d.add(1.015, d.cos(d.mul(d.add(hCh, 89.038), d.num(DEG, 8)))), 0.068);

function zcamForward(d, src, z1, { m2Ref = ZCAM_RHO } = {}) {
  const s0 = d.mat3(src, M16, { space: 'xyz-d65', alpha: 1, minSf: 6 });
  const s1 = d.rel(s0, 'xyz-d65', [d.mul('x', z1.g[0]), d.mul('y', z1.g[1]), d.mul('z', z1.g[2])], 1);
  const s2 = d.rel(s1, 'xyz-d65', CONE_M16INV.map((row) => d.mul(dot3(d, row, ['x', 'y', 'z'], 6), z1.yw)), 1);
  const s3 = pqEncodeXyz(d, s2, m2Ref, 1);
  const s4 = d.rel(s3, 'xyz-d65', [
    d.max(0, d.sub('y', d.num(PQ_EPS, 6))),
    d.add(d.mul(3.524, d.sub('x', 'y')), d.mul(d.num(0.542708, 6), d.sub('z', 'y'))),
    d.sub(d.mul(d.num(0.199076, 6), d.sub('x', 'y')), d.mul(d.num(1.295875, 6), d.sub('z', 'y'))),
  ], 1);
  const hu = d.rel(s4, 'xyz-d65', ['x', 'y', 'z'], d.div(d.min(d.abs('y'), d.abs('z')), d.max(1e-30, d.abs('y'), d.abs('z'))));
  const ph = d.rel(hu, 'xyz-d65', ['x', d.hypot('y', 'z'), d.mul(d.pos(d.hypot('y', 'z')), atan2NumDeg(d, d.ch('z'), d.ch('y'), d.ch('alpha')))], 1);
  const jFwd = d.mul(d.pos('x'), 100, d.pow(d.div(d.max(1e-30, 'x'), z1.iw), z1.n));
  const cFwd = d.mul(z1.kc, d.pow(d.max(0, 'y'), 0.74), zcamEcc(d, d.ch('z')));
  return d.rel(ph, 'xyz-d65', [jFwd, cFwd, 'z'], 1);
}

function zcamInverse(d, jch, z2, inAlphaSrc, { forClass = false, aliasZi = false, im2Ref = ZCAM_INV_RHO } = {}) {
  let iw = z2.iw, n = z2.n, kc = z2.kc, yw = z2.yw, g = z2.g;
  if (forClass) {
    const zi = (k, expr, range) => {
      d.output(`--gamut--zi-${k}`, expr);
      return d.input(`--gamut--zi-${k}`, { kind: 'num', range });
    };
    yw = zi('yw', z2.yw, [1e-6, 1e6]);
    if (aliasZi) {
      iw = zi('iw', z2.iw, [1e-12, 10]);
      n = zi('n', z2.n, [1e-6, 10]);
      kc = zi('kc', z2.kc, [1e-12, 1e6]);
      g = [0, 1, 2].map((i) => zi(`g${i}`, z2.g[i], [1e-9, 1e6]));
    }
  } else {
    n = d.max(1e-6, z2.n);
    kc = d.max(1e-12, z2.kc);
  }
  const izOut = d.add(d.mul(d.pos('x'), iw, d.pow(d.div(d.max(1e-30, 'x'), 100), d.div(1, n))), d.num(PQ_EPS, 6));
  const radOut = d.pow(d.div(d.max(0, 'y'), d.mul(kc, zcamEcc(d, d.ch('z')))), rat(d, 50, 37));
  const s1 = d.rel(jch, 'xyz-d65', [izOut, radOut, 'z'], d.pos(d.max('x', 'y')));
  const s2 = d.rel(s1, 'xyz-d65', ['x', d.mul('y', d.cos(d.mul('z', d.num(DEG, 8)))), d.mul('y', d.sin(d.mul('z', d.num(DEG, 8))))], 'alpha');
  const s3 = d.mat3(s2, OPP_INV, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
  const s5 = pqDecodeXyz(d, s3, { invM2: im2Ref, signed: false, yw, alpha: 'alpha' });
  const c5c = d.mat3(s5, M16_CONE_INV, { space: 'xyz-d65', alpha: 'alpha', minSf: 7 });
  const s6 = d.rel(c5c, 'xyz-d65', [
    d.div('x', g[0]),
    d.div('y', g[1]),
    d.div('z', g[2]),
  ], 'alpha');
  const xyzOut = d.rel(s6, 'xyz-d65', M16_INV.map((row) => d.mul('alpha', dot3(d, row, ['x', 'y', 'z'], 6))), 1);
  if (forClass) {
    d.output('--gamut--xyz-out', xyzOut);
    const xyzRef = d.input('--gamut--xyz-out', { kind: 'color', noneSafe: true, symbolic: true, alpha: 'opaque' });
    return d.keepAlpha(xyzRef, inAlphaSrc, { space: 'xyz-d65' });
  }
  return d.keepAlpha(xyzOut, inAlphaSrc, { space: 'xyz-d65' });
}

function buildZcamCore(forClass) {
  const d = new Dag('zcam');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: true });
  d.addModifier('.gamut-zcam-hunt', [{ name: '--gamut-zcam-mode', node: d.kw('hunt') }]);
  d.addModifier('.gamut-zcam-absolute', [{ name: '--gamut-zcam-mode', node: d.kw('absolute') }]);

  const inSafe = sharedGuardIn(d, forClass);

  const { m2Ref, im2Ref } = bindPqExps(d, forClass, ZCAM_RHO, ZCAM_INV_RHO);
  const z1 = buildZcamScalars(d, buildVcSlot(d, 1, { emitLocals: forClass }), slots, { emitN: forClass });
  const z2 = buildZcamScalars(d, buildVcSlot(d, 2, { fromVc: z1, emitLocals: forClass, gPrefix: forClass ? '--gamut--zi-' : null }), null, { outPrefix: forClass ? '--gamut--zi-' : null, pinIwSlot: forClass ? slots.num() : null });
  const qr = zcamQRatio(d, z1, z2, { forClass });
  const qj = d.select([{ cond: { kind: 'style', prop: '--gamut-zcam-mode', value: 'absolute' }, value: qr }], d.num(1));
  const qc = d.select([
    { cond: { kind: 'style', prop: '--gamut-zcam-mode', value: 'hunt' }, value: qr },
    { cond: { kind: 'style', prop: '--gamut-zcam-mode', value: 'absolute' }, value: qr },
  ], d.num(1));

  const jch = d.pin(zcamForward(d, inSafe, z1, { m2Ref }), { name: slots.color(), reason: 'zc-jch' });
  const jEdit = d.max(0, d.mul(d.add(d.mul(d.input('--gamut-zcam-j', { kind: 'num', fallback: d.ch('x') }), qj), d.input('--gamut-zcam-dj', { kind: 'num', defaultVal: 0 })), d.input('--gamut-zcam-j-scale', { kind: 'num', defaultVal: 1 })));
  const cEdit = d.max(0, d.mul(d.add(d.mul(d.input('--gamut-zcam-c', { kind: 'num', fallback: d.ch('y') }), qc), d.input('--gamut-zcam-dc', { kind: 'num', defaultVal: 0 })), d.input('--gamut-zcam-c-scale', { kind: 'num', defaultVal: 1 })));
  const hEdit = d.mod(d.add(d.input('--gamut-zcam-h', { kind: 'num', fallback: d.ch('z') }), d.input('--gamut-zcam-dh', { kind: 'num', defaultVal: 0 }), 360), 360);
  const edited = d.pin(d.rel(jch, 'xyz-d65', [jEdit, cEdit, hEdit], 1), { name: slots.color(), reason: 'zc-edit' });
  const out = zcamInverse(d, edited, z2, inSafe, { forClass, im2Ref });

  d.output('--gamut-out', out);
  d.output('--gamut-zcam-jch', jch);
  return d;
}

function buildZcamDag() {
  return {
    dag: buildZcamCore(false),
    classDag: buildZcamCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    fnScheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 4 },
    clsOpts: {
      selector: '.gamut-zcam', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG],
      hueRegister: { name: '--gamut--v19', source: 'var(--gamut-in, black)' },
      extraRegisters: [{ name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' }],
    },
    fnOpts: {
      fnName: '--gamut-zcam',
      args: ['--gamut-in', '--gamut-zcam-dj none', '--gamut-zcam-dc none', '--gamut-zcam-dh none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

function buildDarkAdaptCore(forClass) {
  const d = new Dag('dark-adapt');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: false });

  const inSafe = sharedGuardIn(d, forClass);

  const { m2Ref, im2Ref } = bindPqExps(d, forClass, ZCAM_RHO, ZCAM_INV_RHO);
  const z1 = buildZcamScalars(d, buildVcSlot(d, 1, { emitLocals: forClass }), slots, { emitN: forClass });
  const yw2 = forClass
    ? d.input('--gamut--v2-yw', { kind: 'num', range: [1e-6, 1e6] })
    : d.max(1e-6, d.input('--gamut-to-white-nits', { kind: 'num', fallback: z1.yw }));
  const darkLa = d.max(1e-6, d.input('--gamut-dark-la', { kind: 'num', defaultVal: 15 }));
  const darkYb = d.max(1e-6, d.input('--gamut-dark-background', { kind: 'num', fallback: d.mul(yw2, 0.1) }));

  // Pure @media (prefers-color-scheme: dark) selects -> emitted as cross-engine @media blocks!
  const mqF2 = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: d.num(0.8) }], z1.f);
  const mqLa2 = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: darkLa }], z1.la);
  const mqYb2 = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: darkYb }], z1.yb);

  const z2 = buildZcamScalars(d, buildVcSlot(d, 2, {
    fromVc: z1,
    overrideF: d.input('--gamut-to-surround', { kind: 'num', fallback: mqF2 }),
    overrideLa: d.input('--gamut-to-la', { kind: 'num', fallback: mqLa2 }),
    overrideYb: d.input('--gamut-to-background', { kind: 'num', fallback: mqYb2 }),
    emitLocals: forClass,
    gPrefix: forClass ? '--gamut--zi-' : null,
  }), null, { outPrefix: forClass ? '--gamut--zi-' : null, pinIwSlot: forClass ? slots.num() : null });
  const qr = zcamQRatio(d, z1, z2, { forClass });
  const mqHunt = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: d.num(1) }], d.num(0));
  const huntFlag = d.clamp(0, d.input('--gamut--da-hunt', { kind: 'num', fallback: mqHunt }), 1);
  const qc = d.add(1, d.mul(huntFlag, d.sub(qr, 1)));

  d.addModifier('.gamut-dark-adapt-on', [
    { name: '--gamut-to-surround', node: d.num(0.8) },
    { name: '--gamut-to-la', node: darkLa },
    { name: '--gamut-to-background', node: darkYb },
    { name: '--gamut--da-hunt', node: d.num(1) },
  ]);
  d.addModifier('.gamut-dark-adapt-dim', [{ name: '--gamut-to-surround', node: d.num(0.9) }]);
  d.addModifier('.gamut-dark-adapt-relative', [{ name: '--gamut--da-hunt', node: d.num(0) }]);

  const jch = d.pin(zcamForward(d, inSafe, z1, { m2Ref }), { name: slots.color(), reason: 'da-jch' });
  const edited = d.pin(d.rel(jch, 'xyz-d65', ['x', d.mul('y', qc), 'z'], 1), { name: slots.color(), reason: 'da-edit' });
  d.output('--gamut-out', zcamInverse(d, edited, z2, inSafe, { forClass, im2Ref }));
  return d;
}

function buildDarkAdaptDag() {
  return {
    dag: buildDarkAdaptCore(false),
    classDag: buildDarkAdaptCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: {
      selector: '.gamut-dark-adapt', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG],
      hueRegister: { name: '--gamut--v19', source: 'var(--gamut-in, black)' },
      extraRegisters: [{ name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' }],
    },
    fnOpts: null, // No @function in registry.mjs
  };
}

function buildHkMatchCore(forClass) {
  const d = new Dag('hk-match');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: false });

  const inSafe = sharedGuardIn(d, forClass);
  const refRaw = d.input('--gamut-hk-ref', { kind: 'color', fallback: inSafe, noneSafe: true, symbolic: true });
  const strength = d.input('--gamut-hk-strength', { kind: 'num', defaultVal: 1 });

  const { m2Ref, im2Ref } = bindPqExps(d, forClass, ZCAM_RHO, ZCAM_INV_RHO);
  const z1 = buildZcamScalars(d, buildVcSlot(d, 1, { emitLocals: forClass }), slots, { emitN: forClass });
  // Keep jch on --gamut--sc0 and hkEdit on --gamut--sc1 (matching zcam/dark-adapt) so BOTH
  // zcamForward (--gamut--sc0) and zcamInverse (--gamut-out) merge across all 3 ZCAM parts!
  const jch = d.pin(zcamForward(d, inSafe, z1, { m2Ref }), { name: slots.color(), reason: 'hk-jch' });
  const editSlot = slots.color(); // --gamut--sc1
  const refFwd = zcamForward(d, refRaw, z1, { m2Ref });

  // Hellwig & Fairchild (2022) phase-collapsed H-K hue factor (2 cos ops, exact to 1e-15)
  const hkBoost = (cCh, hCh) => {
    const hr = d.mul(hCh, d.num(DEG, 8));
    const fac = d.add(
      d.mul(d.num(0.20742, 5), d.cos(d.add(hr, d.num(0.88102, 5)))),
      d.mul(d.num(0.41283, 5), d.cos(d.add(d.mul(2, hr), d.num(1.3758, 5)))),
      d.num(0.792, 4),
    );
    return d.mul(d.num(HK_ZCAM_K, 4), strength, fac, d.pow(d.max(0, cCh), d.num(HK_EXP, 4)));
  };

  const hkRef = d.pin(d.rel(refFwd, 'xyz-d65', [d.add('x', hkBoost(d.ch('y'), d.ch('z'))), 0, 0], 1), { name: slots.color(), reason: 'hk-ref' });
  const cEdit = d.max(0, d.mul(d.add(d.input('--gamut-zcam-c', { kind: 'num', fallback: d.ch('y') }), d.input('--gamut-zcam-dc', { kind: 'num', defaultVal: 0 })), d.input('--gamut-zcam-c-scale', { kind: 'num', defaultVal: 1 })));
  const hEdit = d.mod(d.add(d.input('--gamut-zcam-h', { kind: 'num', fallback: d.ch('z') }), d.input('--gamut-zcam-dh', { kind: 'num', defaultVal: 0 }), 360), 360);
  const gathered = d.mix('xyz-d65', d.rel(hkRef, 'xyz-d65', ['x', null, null], null), d.rel(jch, 'xyz-d65', [null, cEdit, hEdit], 1));
  const jStar = d.input('--gamut-hk-j', { kind: 'num', fallback: d.ch('x') });
  const hkEdit = d.pin(d.rel(gathered, 'xyz-d65', [d.max(0, d.sub(jStar, hkBoost(d.ch('y'), d.ch('z')))), 'y', 'z'], 1), { name: editSlot, reason: 'hk-edit' });

  d.output('--gamut-out', zcamInverse(d, hkEdit, z1, inSafe, { forClass, aliasZi: true, im2Ref }));
  return d;
}

function buildHkMatchDag() {
  return {
    dag: buildHkMatchCore(false),
    classDag: buildHkMatchCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: {
      selector: '.gamut-hk-match', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG],
      hueRegister: { name: '--gamut--v19', source: 'var(--gamut-in, black)' },
      extraRegisters: [{ name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' }],
    },
    fnOpts: {
      fnName: '--gamut-hk-match',
      args: ['--gamut-in', '--gamut-hk-ref none', '--gamut-hk-j none', '--gamut-hk-strength none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

// ---- Shared CIECAM16 Viewing-Condition Forward & Inverse Combinators ----
function buildCam16Scalars(d, vc, slots = null, { emitK4 = null, pinFlSlot = null } = {}) {
  const k4Raw = d.pow(d.add(d.mul(5, vc.la), 1), -4);
  let k4 = k4Raw;
  if (emitK4) {
    d.output(emitK4, k4Raw);
    k4 = d.input(emitK4, { kind: 'num', range: [0, 1] });
  }
  const flRaw = d.max(1e-9, d.add(d.mul(k4, vc.la), d.mul(0.1, d.pow(d.sub(1, k4), 2), d.pow(d.mul(5, vc.la), rat(d, 1, 3)))));
  const fl = slots
    ? d.pin(flRaw, { name: slots.num(), initial: '0', reason: 'c16-fl' })
    : pinFlSlot
      ? d.pin(flRaw, { name: pinFlSlot, initial: '0', reason: 'c16-fl2' })
      : flRaw;
  const cz = d.mul(vc.fs, d.add(1.48, d.sqrt(vc.nb)));
  const k73 = d.pow(d.max(1e-9, d.sub(1.64, d.exp(d.mul(d.num(-1.2378744, 7), vc.nb)))), 0.73);
  const p1 = d.mul(d.num(697.1154, 7), vc.f, d.pow(vc.nb, -0.2));
  const awCh = [0, 1, 2].map((i) => {
    const wIn = d.mul(fl, d.add(vc.D, d.mul(d.sub(1, vc.D), vc.mw[i])));
    return d.div(400, d.add(1, d.mul(27.13, d.pow(d.max(1e-30, wIn), -0.42))));
  });
  const awNbbRaw = d.max(1e-9, d.add(d.mul(2, awCh[0]), awCh[1], d.mul(0.05, awCh[2])));
  const awNbb = slots ? d.pin(awNbbRaw, { name: slots.num(), initial: '0', reason: 'c16-aw' }) : awNbbRaw;
  return { vc, fl, cz, k73, p1, awNbb };
}

function cam16Comp(d, ch) {
  return d.div(d.mul(d.sign(ch), 400), d.add(1, d.mul(27.13, d.pow(d.max(1e-30, d.abs(ch)), -0.42))));
}

function cam16Forward(d, src, cs1) {
  const s0 = d.mat3(src, M16, { space: 'xyz-d65', alpha: 1, minSf: 6 });
  const s1 = d.rel(s0, 'xyz-d65', [0, 1, 2].map((i) => d.mul(d.ch('xyz'[i]), cs1.vc.g[i], cs1.fl)), 1);
  const s2 = d.rel(s1, 'xyz-d65', ['x', 'y', 'z'].map((c) => cam16Comp(d, d.ch(c))), 1);
  const u = d.max(1e-20, d.add('x', 'y', d.mul(1.05, 'z'), 0.305));
  const aOpp = d.add(d.sub('x', 'y'), d.div(d.sub('z', 'y'), 11));
  const bOpp = d.div(d.sub(d.add('x', 'y'), d.mul(2, 'z')), 9);
  const s2b = d.rel(s2, 'xyz-d65', [d.add(d.mul(2, 'x'), 'y', d.mul(0.05, 'z')), d.div(aOpp, u), d.div(bOpp, u)], 1);
  const hu = d.rel(s2b, 'xyz-d65', ['x', 'y', 'z'], d.div(d.min(d.abs('y'), d.abs('z')), d.max(1e-30, d.abs('y'), d.abs('z'))));
  const ph = d.rel(hu, 'xyz-d65', ['x', d.hypot('y', 'z'), d.mul(d.pos(d.hypot('y', 'z')), atan2NumDeg(d, d.ch('z'), d.ch('y'), d.ch('alpha')))], 1);
  const jFwd = d.mul(d.pos('x'), 100, d.pow(d.div(d.max(1e-30, 'x'), cs1.awNbb), cs1.cz));
  const tFwd = d.mul(cs1.p1, d.add(d.cos(d.add(d.mul('z', d.num(DEG, 8)), 2)), 3.8), 'y');
  const s3 = d.rel(ph, 'xyz-d65', [jFwd, tFwd, 'z'], 1);
  return d.rel(s3, 'xyz-d65', ['x', d.mul(d.pow(d.max(0, 'y'), 0.9), cs1.k73, d.sqrt(d.div(d.max(0, 'x'), 100))), 'z'], 1);
}

function cam16Inverse(d, jchOrQch, cs, { fromQ = false, alpha = 1, forClass = false, yOnly = false } = {}) {
  let p1 = cs.p1;
  let flg = [0, 1, 2].map((i) => d.mul(cs.fl, cs.vc.g[i]));
  if (forClass) {
    const ci = (k, expr, range) => {
      d.output(`--gamut--ci-${k}`, expr);
      return d.input(`--gamut--ci-${k}`, { kind: 'num', range });
    };
    p1 = ci('p1', cs.p1, [1e-6, 1e6]);
    flg = [0, 1, 2].map((i) => ci(`flg${i}`, d.mul(cs.fl, cs.vc.g[i]), [1e-12, 1e9]));
  }
  let s1;
  if (!fromQ) {
    const p2 = d.add(d.mul(d.pos('x'), cs.awNbb, d.pow(d.div(d.max(0, 'x'), 100), d.div(1, cs.cz))), 0.305);
    const t = d.mul(d.pos('x'), d.pow(d.div(d.max(0, 'y'), d.max(1e-9, d.mul(d.sqrt(d.div(d.max(1e-12, 'x'), 100)), cs.k73))), rat(d, 10, 9)));
    s1 = d.rel(jchOrQch, 'xyz-d65', [p2, t, 'z'], d.pos(d.max('x', 'y')));
  } else {
    const p2 = d.add(d.mul('x', cs.awNbb), 0.305);
    const t = d.pow(d.div(d.max(0, 'y'), d.max(1e-9, d.mul(d.pow(d.max(1e-9, 'x'), d.mul(0.5, cs.cz)), cs.k73))), rat(d, 10, 9));
    s1 = d.rel(jchOrQch, 'xyz-d65', [p2, t, 'z'], 'alpha');
  }
  const hr = d.mul('z', d.num(DEG, 8));
  const dn = d.max(1e-9, d.add(
    d.mul(p1, d.add(d.cos(d.add(hr, 2)), 3.8)),
    d.mul('y', d.add(d.mul(d.num(CAM16_DN_COS, 6), d.cos(hr)), d.mul(d.num(CAM16_DN_SIN, 6), d.sin(hr)))),
  ));
  // Exact identity: CAM16_K = 3.05 * 460 / 1403 === 1
  const s2 = d.rel(s1, 'xyz-d65', ['x', d.div(d.mul('x', 'y'), dn), 'z'], 'alpha');
  const s2b = d.rel(s2, 'xyz-d65', ['x', d.mul('y', d.cos(hr)), d.mul('y', d.sin(hr))], 'alpha');
  const s3 = d.rel(s2b, 'xyz-d65', CAM16_INV_OPP.map((row) => d.sub(dot3(d, row, ['x', 'y', 'z'], 6), 0.1)), 'alpha');
  const uncompDiv = (ch, denom) => d.div(d.mul(d.sign(ch), d.pow(d.div(d.mul(27.13, d.abs(ch)), d.max(1e-9, d.sub(400, d.abs(ch)))), rat(d, 50, 21))), denom);
  const s4 = d.rel(s3, 'xyz-d65', [uncompDiv(d.ch('x'), flg[0]), uncompDiv(d.ch('y'), flg[1]), uncompDiv(d.ch('z'), flg[2])], 'alpha');
  if (yOnly) {
    return d.rel(s4, 'xyz-d65', [null, dot3(d, M16_INV[1], ['x', 'y', 'z'], 6), null], null);
  }
  return d.rel(s4, 'xyz-d65', M16_INV.map((row) => d.mul('alpha', dot3(d, row, ['x', 'y', 'z'], 6))), alpha);
}

function buildCam16VcCore(forClass) {
  const d = new Dag('cam16-vc');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: true });

  const inSafe = sharedGuardIn(d, forClass);

  const vc1 = buildVcSlot(d, 1, { targetCone: [1, 1, 1], defaultYw: 100, defaultLa: 31.830989, defaultYb: 20, emitLocals: forClass });
  const vc2 = buildVcSlot(d, 2, { targetCone: [1, 1, 1], fromVc: vc1, emitLocals: forClass });
  const cs1 = buildCam16Scalars(d, vc1, slots, { emitK4: forClass ? '--gamut--v1-k4' : null });
  const cs2 = buildCam16Scalars(d, vc2, null, { emitK4: forClass ? '--gamut--v2-k4' : null, pinFlSlot: forClass ? slots.num() : null });

  const jch = d.pin(cam16Forward(d, inSafe, cs1), { name: slots.color(), reason: 'c16-jch' });
  const jEdit = d.max(0, d.mul(d.add(d.input('--gamut-cam16-j', { kind: 'num', fallback: d.ch('x') }), d.input('--gamut-cam16-dj', { kind: 'num', defaultVal: 0 })), d.input('--gamut-cam16-j-scale', { kind: 'num', defaultVal: 1 })));
  const cEdit = d.max(0, d.mul(d.add(d.input('--gamut-cam16-c', { kind: 'num', fallback: d.ch('y') }), d.input('--gamut-cam16-dc', { kind: 'num', defaultVal: 0 })), d.input('--gamut-cam16-c-scale', { kind: 'num', defaultVal: 1 })));
  const hEdit = d.mod(d.add(d.input('--gamut-cam16-h', { kind: 'num', fallback: d.ch('z') }), d.input('--gamut-cam16-dh', { kind: 'num', defaultVal: 0 }), 360), 360);
  const edited = d.rel(jch, 'xyz-d65', [jEdit, cEdit, hEdit], 1);
  const xyzOut = cam16Inverse(d, edited, cs2, { fromQ: false, alpha: 1, forClass });
  let out;
  if (forClass) {
    d.output('--gamut--xyz-out', xyzOut);
    const xyzRef = d.input('--gamut--xyz-out', { kind: 'color', noneSafe: true, symbolic: true, alpha: 'opaque' });
    out = d.keepAlpha(xyzRef, inSafe, { space: 'xyz-d65' });
  } else {
    out = d.keepAlpha(xyzOut, inSafe, { space: 'xyz-d65' });
  }

  d.output('--gamut-out', out);
  d.output('--gamut-cam16-jch', jch);
  return d;
}

function buildCam16VcDag() {
  return {
    dag: buildCam16VcCore(false),
    classDag: buildCam16VcCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 4 },
    fnScheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 3 },
    clsOpts: {
      selector: '.gamut-cam16-vc', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG],
      hueRegister: { name: '--gamut--v19', source: 'var(--gamut-in, black)' },
      extraRegisters: [{ name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' }],
    },
    fnOpts: {
      fnName: '--gamut-cam16-vc',
      args: ['--gamut-in', '--gamut-to-surround none', '--gamut-to-la none', '--gamut-to-white none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

function buildHctVcCore(forClass) {
  const d = new Dag('hct-vc');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: false });

  const vc1 = buildVcSlot(d, 1, { targetCone: [1, 1, 1], defaultYw: 100, defaultLa: 11.725678, defaultYb: 18.418652, emitLocals: forClass });
  const cs1 = buildCam16Scalars(d, vc1, slots, { emitK4: forClass ? '--gamut--v1-k4' : null });

  const hIn = d.input('--gamut-hct-h', { kind: 'num', defaultVal: 0 });
  const cIn = d.input('--gamut-hct-c', { kind: 'num', defaultVal: 48 });
  const tIn = d.input('--gamut-hct-t', { kind: 'num', defaultVal: 50 });

  const T = d.clamp(0, tIn, 100);
  const ytRaw = d.max(0, d.sub(d.pow(d.div(d.add(d.max(8, T), 16), 116), 3), d.mul(d.max(0, d.sub(8, T)), d.num(27 / 24389, 10))));
  let yt = ytRaw;
  if (forClass) {
    d.output('--gamut--hct-yt', ytRaw);
    yt = d.input('--gamut--hct-yt', { kind: 'num', range: [0, 1] });
  }
  const hctC = d.max(0, cIn);
  const hctH = d.mod(d.add(hIn, 360), 360);
  const tPos = d.pos(T);

  const q0 = d.clamp(1e-6, d.div(d.div(1220, d.add(1, d.mul(27.13, d.pow(d.max(1e-30, d.mul(cs1.fl, yt)), -0.42)))), cs1.awNbb), 1.5);
  const s0 = d.pin(d.color('xyz-d65', [q0, hctC, hctH], tPos), { name: slots.color(), reason: 'hct-s0' });

  const sFinal = d.loop(s0, (cur, k) => {
    const xyzGot = cam16Inverse(d, cur, cs1, { fromQ: true, alpha: 1, forClass, yOnly: true });
    const pair = d.mix('xyz-d65', d.rel(cur, 'xyz-d65', ['x', null, null], 1), xyzGot);
    const qNext = d.clamp(
      1e-6,
      d.mul('x', d.pow(d.div(d.max(1e-9, yt), d.max(1e-9, 'y')), d.mul(0.42, d.sub(1, d.mul(0.0025, d.min(350, d.mul('x', cs1.awNbb))))))),
      1.5,
    );
    return d.pin(d.rel(pair, 'xyz-d65', [qNext, hctC, hctH], tPos), { name: slots.color(), reason: `hct-s${k + 1}` });
  }, 3);

  d.output('--gamut-out', cam16Inverse(d, sFinal, cs1, { fromQ: true, alpha: 1, forClass }));
  return d;
}

function buildHctVcDag() {
  return {
    dag: buildHctVcCore(false),
    classDag: buildHctVcCore(true),
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 6 },
    clsOpts: { selector: '.gamut-hct-vc', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: {
      fnName: '--gamut-hct-vc',
      args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
      fallback: 'transparent',
    },
  };
}

// ============================================================================
// Bundle Entry Points
// ============================================================================

const BUILDERS = Object.freeze({
  okhsl: buildOkhslDag,
  okhsv: buildOkhsvDag,
  'okhsl-from': buildOkhslFromDag,
  'device-cmyk': buildDeviceCmykDag,
  'icc-cmyk': buildIccCmykDag,
  'lut-filmic': buildLutFilmicDag,
  'lut-cine': buildLutCineDag,
  'lut-kodak': buildLutKodakDag,
  'hdr-color': buildHdrColorDag,
  'bt2390-pq': buildBt2390PqDag,
  'hdr-tone': buildHdrToneDag,
  'rec2100-pq': () => buildRec2100Dag('pq'),
  'rec2100-hlg': () => buildRec2100Dag('hlg'),
  'rec2100-linear': () => buildRec2100Dag('linear'),
  jzazbz: buildJzazbzDag,
  jzczhz: buildJzczhzDag,
  ictcp: buildIctcpDag,
  zcam: buildZcamDag,
  'dark-adapt': buildDarkAdaptDag,
  'hk-match': buildHkMatchDag,
  'cam16-vc': buildCam16VcDag,
  'hct-vc': buildHctVcDag,
});

/**
 * Construct all 22 typed Color-Math DAGs for the `spaces` bundle.
 * @returns {Map<string, { dag: Dag, scheduleOpts: object, clsOpts: object, fnOpts: object|null }>}
 */
export function buildSpacesDags() {
  const map = new Map();
  for (const part of SPACES_PARTS) {
    map.set(part, BUILDERS[part]());
  }
  return map;
}

const br11 = (s) => brotliCompressSync(s, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11 } }).length;

/**
 * Compile all 22 `spaces` parts from their typed DAGs into:
 *   - deduplicated pure-CSS `classCss` (0 @function, 0 duplicate @property)
 *   - standalone Chrome `@function` map `fnByPart` backed by depth-indexed `pool`
 *   - full scheduler & byte/br11 telemetry in `stats`
 */
function splitTopDecls(body) {
  const out = [];
  let depth = 0, start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ';' && depth === 0) {
      const seg = body.slice(start, i).trim();
      if (seg) out.push(seg);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function hasRelChannelKeyword(expr) {
  const stripped = expr
    .replace(/var\([^)]*\)/g, ' ')
    .replace(/--[\w-]+/g, ' ')
    .replace(/[a-z0-9-]+\s*\(/g, '(')
    .replace(/\b(?:srgb-linear|srgb|display-p3|rec2020|a98-rgb|prophoto-rgb|xyz-d65|xyz-d50|xyz|oklab|oklch|lab|lch|hsl|hwb|none|from|in|down|to-zero|black|white|transparent|initial)\b/g, ' ');
  return /\b(?:r|g|b|x|y|z|l|a|c|h|alpha)\b/.test(stripped);
}

// Inline tiny color-hop aliases, relative-channel `--gamut--sp-h*` locals, and non-LUT per-part `rm`
// macros so identical relative-color hops across parts (`zcam`/`hk-match`, `cam16-vc`/`hct-vc`,
// `hdr-tone`/`zcam`, `okhsl`/`okhsl-from`) canonicalize to identical text before bundle-wide lifting!
function inlineCanonicalLocals(decls, keepRm = false) {
  const aliases = new Map();
  for (const dec of decls) {
    const colon = dec.indexOf(':');
    if (colon < 0) continue;
    const name = dec.slice(0, colon).trim();
    const val = dec.slice(colon + 1).trim();
    const isShortHop = name.startsWith('--gamut--sp-h')
      && val.length <= 58
      && /^(?:oklab|color)\(from /.test(val)
      && !/\b(?:pow|exp|log|sqrt|hypot|sin|cos)\(/.test(val);
    const isRelChLocal = name.startsWith('--gamut--sp-h') && hasRelChannelKeyword(val);
    const isPartRm = !keepRm && /^--gamut--[a-z]+-rm\d+$/.test(name);
    if (isShortHop || isRelChLocal || isPartRm) {
      aliases.set(name, val);
    }
  }
  if (!aliases.size) return { decls, aliases };
  let changed = true;
  while (changed) {
    changed = false;
    for (const [k, v] of aliases) {
      const next = v.replace(/var\((--gamut--[\w-]+)\)/g, (m, ref) => (aliases.has(ref) ? aliases.get(ref) : m));
      if (next !== v) { aliases.set(k, next); changed = true; }
    }
  }
  const out = [];
  for (const dec of decls) {
    const colon = dec.indexOf(':');
    const name = colon > 0 ? dec.slice(0, colon).trim() : '';
    if (aliases.has(name)) continue;
    out.push(dec.replace(/var\((--gamut--[\w-]+)\)/g, (m, ref) => (aliases.has(ref) ? aliases.get(ref) : m)));
  }
  return { decls: out, aliases };
}

// Find every `color(from <src> <body>[/ <alpha>])` and `oklab(from <src> <body>[/ <alpha>])`
// body span inside a CSS expression string (exact paren-matched, disjoint spans).
function findRelBodySpans(str) {
  const spans = [];
  const re = /\b(?:color|oklab)\(from\s+/g;
  let m;
  while ((m = re.exec(str))) {
    const openIdx = str.indexOf('(', m.index);
    // Find matching outer ')'
    let d = 1, closeIdx = openIdx + 1;
    while (closeIdx < str.length && d > 0) {
      const ch = str[closeIdx];
      if (ch === '(') d++;
      else if (ch === ')') d--;
      if (d > 0) closeIdx++;
    }
    if (d !== 0) continue;
    // Skip <src> starting at m.index + m[0].length
    let pos = m.index + m[0].length;
    while (pos < closeIdx && str[pos] === ' ') pos++;
    let srcDepth = 0;
    while (pos < closeIdx) {
      const ch = str[pos];
      if (ch === '(') srcDepth++;
      else if (ch === ')') { srcDepth--; if (srcDepth === 0) { pos++; break; } }
      else if (srcDepth === 0 && ch === ' ') break;
      pos++;
    }
    while (pos < closeIdx && str[pos] === ' ') pos++;
    if (pos >= closeIdx) continue;
    // Find top-level '/' between pos and closeIdx
    let slashIdx = -1, bd = 0;
    for (let i = pos; i < closeIdx; i++) {
      const ch = str[i];
      if (ch === '(') bd++;
      else if (ch === ')') bd--;
      else if (bd === 0 && ch === '/') { slashIdx = i; break; }
    }
    let bodyEnd = slashIdx >= 0 ? slashIdx : closeIdx;
    while (bodyEnd > pos && str[bodyEnd - 1] === ' ') bodyEnd--;
    const body = str.slice(pos, bodyEnd);
    if (body.length >= 28 && !body.startsWith('var(')) {
      spans.push({ start: pos, end: bodyEnd, body });
    }
  }
  return spans;
}

// True iff every private `--gamut--*` ref inside a `rel` body is content-addressed or a shared bank slot
// (so lifting the `rel` body into a bundle-wide `--gamut--srm*` macro is guaranteed valid on every owner).
function isShareableRelBody(body) {
  for (const m of body.matchAll(/--gamut--[a-z0-9-]+/g)) {
    const v = m[0];
    if (!/^--gamut--(?:sp-[hs]|sc\d|sn\d|srm\d|crm\d|v[12]-|pq-|zi-|ci-|hs-)/.test(v)) return false;
  }
  return true;
}



//    (Chrome/WebKit) and `calc(0*var(...) + ...)` (Firefox), AND evict all 40+ eager unregistered slow-path viewing-condition
//    helper vars off `.gamut-zcam` base rules (inlining them strictly inside the untaken `if()` branches and moving them to
//    `@supports not (if)` for Firefox) so Blink & WebKit resolve ZERO slow custom properties on the D65 J-only fast path!
// 2. Evict the 1.5 KB shared Halley cusp macro (`--gamut--s0b`) off `.gamut-okhsl-from` base rules (moving it to
//    `@supports not (if)` for Firefox and inlining it into the untaken `else:` branch of `--gamut--v6` in Chrome/WebKit).
// 3. Inline any redundant alias inside `.gamut-hdr-tone`'s WebKit none-hue guard.
export function registerViewingConditions(css, postcss) {
  const root = postcss.parse(css);
  const zSel = '.gamut-zcam';
  const okSel = '.gamut-okhsl-from';
  const sortRule = (r) => {
    const sorted = [...r.nodes].sort((a, b) => (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : 0));
    r.removeAll();
    for (const n of sorted) r.append(n);
  };

  // Find `.gamut-zcam` and `.gamut-okhsl-from` `@supports not (if)` and `@supports (if)` rules.
  let zNotIfRule = null, zIfRule = null, zSlowProp = null;
  let okNotIfRule = null, okIfRule = null;
  root.walkAtRules('supports', at => {
    if (!at.params.includes('if(')) return;
    const isNot = at.params.trimStart().startsWith('not ');
    at.walkRules(r => {
      if (r.selectors.length !== 1) return;
      if (r.selectors[0] === zSel) {
        if (isNot) {
          zNotIfRule = r;
          r.walkDecls(d => {
            if (zSlowProp) return;
            const m = /0\*var\((--gamut--[\w-]+)\)/.exec(d.value);
            if (m) zSlowProp = m[1];
          });
        } else {
          zIfRule = r;
        }
      } else if (r.selectors[0] === okSel) {
        if (isNot) okNotIfRule = r;
        else okIfRule = r;
      }
    });
  });

  if (zNotIfRule && zIfRule && zSlowProp) {
    const vmDecls = [];
    root.walkRules(rule => {
      if (rule.parent?.type === 'atrule' && ['supports', 'container', 'media'].includes(rule.parent.name)) return;
      if (!rule.selectors.includes(zSel)) return;
      const hit = rule.nodes.filter(n => n.type === 'decl' && /^--gamut--vm\d+$/.test(n.prop));
      if (!hit.length) return;
      for (const d of hit) vmDecls.push([d.prop, d.value]);
      const others = rule.selectors.filter(s => s !== zSel);
      if (!others.length) {
        for (const d of hit) d.remove();
        if (!rule.nodes.length) rule.remove();
      } else {
        const vmOnly = postcss.rule({ selector: others.join(',') });
        for (const d of hit) vmOnly.append(d.clone());
        rule.before(vmOnly);
        for (const d of hit) d.remove();
        if (!rule.nodes.length) rule.remove();
      }
    });
    for (const [prop, val] of vmDecls) {
      if (val.includes('max(1e-9,')) {
        // Inline single-use chromatic adaptation factors (mc0/mc1/mc2) directly into --gamut--v0
        // so Firefox never rounds them through 6-sig-fig @property <number> | <color> serialization.
        const ref = `var(${prop})`;
        const inlineExpr = val.startsWith('calc(') && val.endsWith(')') ? `(${val.slice(5, -1)})` : `(${val})`;
        let replaced = false;
        for (const r of [zIfRule, zNotIfRule]) {
          r.walkDecls('--gamut--v0', (d) => {
            if (d.value.includes(ref)) { d.value = d.value.replaceAll(ref, inlineExpr); replaced = true; }
          });
        }
        if (replaced) continue;
      }
      const inner = val.startsWith('calc(') && val.endsWith(')') ? val.slice(5, -1) : val;
      zNotIfRule.append({ prop, value: `calc(0*var(${zSlowProp}) + ${inner})` });
      zIfRule.append({ prop, value: `if(style(${zSlowProp}):${val};else:initial)` });
    }

    // Evict ALL slow-only unregistered viewing-condition helper vars off `.gamut-zcam`'s base rules:
    // keep any var written by `.gamut-zcam` @container/@media/modifiers OR reachable from fastJOnly/jchFastD65/WebKit Q3/zSlowProp.
    const zProtected = new Set([zSlowProp, '--gamut-out', '--gamut-zcam-jch']);
    const refsIn = (s) => [...s.matchAll(/var\((--gamut--[\w-]+)/g)].map((m) => m[1]);
    const zTouches = (rule) => rule.selectors.some(s => s === zSel || /^\.gamut-(?:white|to|zcam)-/.test(s));
    // Protect LHS written by `.gamut-zcam` @container/@media/WebKit @supports/modifiers, and trace WebKit Q3 RHS.
    const specialExprs = [];
    const zContainerRules = [];
    root.walkRules(rule => {
      if (!zTouches(rule)) return;
      const inAt = rule.parent?.type === 'atrule' ? rule.parent.name : null;
      const isWebKitQ3 = inAt === 'supports' && rule.parent.params.includes('-apple-system-body');
      const isSpecial = inAt === 'container' || inAt === 'media' || isWebKitQ3 || rule.selectors.some(s => s !== zSel && /^\.gamut-(?:white|to|zcam)-/.test(s));
      if (!isSpecial) return;
      if (inAt === 'container' && rule.selectors.includes(zSel)) zContainerRules.push(rule);
      rule.walkDecls(d => {
        if (d.prop.startsWith('--gamut--')) zProtected.add(d.prop);
        if (isWebKitQ3 && rule.selectors.includes(zSel)) specialExprs.push(d.value);
      });
    });
    // Collect all base declarations on `.gamut-zcam`
    const zBaseDecls = new Map();
    root.walkRules(rule => {
      if (rule.parent?.type === 'atrule' && ['supports', 'container', 'media'].includes(rule.parent.name)) return;
      if (!rule.selectors.includes(zSel)) return;
      rule.walkDecls(d => { zBaseDecls.set(d.prop, d.value); });
    });
    // Protect everything reachable from fastJOnly (`--gamut-out` fallback), `jchFastD65` (`--gamut-zcam-jch` fallback), `zSlowProp`, WebKit Q3, and any protected base var's RHS!
    const markReach = (startExpr) => {
      if (!startExpr) return;
      const q = refsIn(startExpr);
      while (q.length) {
        const v = q.shift();
        if (zProtected.has(v)) continue;
        zProtected.add(v);
        const rhs = zBaseDecls.get(v);
        if (rhs) for (const r of refsIn(rhs)) q.push(r);
      }
    };
    for (const v of [...zProtected]) {
      if (v === '--gamut-out' || v === '--gamut-zcam-jch') continue;
      const rhs = zBaseDecls.get(v);
      if (rhs) markReach(rhs);
    }
    for (const ex of specialExprs) markReach(ex);
    const outVal = zBaseDecls.get('--gamut-out') || '';
    const outComma = outVal.indexOf(',');
    if (outComma > 0) {
      const outSlowVar = /var\((--gamut--[\w-]+),/.exec(outVal)?.[1];
      if (outSlowVar) zProtected.add(outSlowVar);
      markReach(outVal.slice(outComma + 1));
    }
    const jchVal = zBaseDecls.get('--gamut-zcam-jch') || '';
    const jchComma = jchVal.indexOf(',');
    if (jchComma > 0) {
      const jchSlowVar = /var\((--gamut--[\w-]+),/.exec(jchVal)?.[1];
      if (jchSlowVar) zProtected.add(jchSlowVar);
      markReach(jchVal.slice(jchComma + 1));
    }
    // Also protect any `:initial` reset vars and all registered `@property` names
    const regProps = new Set();
    root.walkAtRules('property', (at) => regProps.add(at.params.trim()));
    const zEvict = new Map(); // prop -> value
    for (const [k, v] of zBaseDecls) {
      if (!k.startsWith('--gamut--')) continue;
      if (zProtected.has(k) || regProps.has(k) || v.trim() === 'initial') continue;
      zEvict.set(k, v);
    }
    if (zEvict.size) {
      // Remove `.gamut-zcam` from base rules holding evicted slow helpers; move them into `zNotIfRule` for Firefox.
      root.walkRules(rule => {
        if (rule.parent?.type === 'atrule' && ['supports', 'container', 'media'].includes(rule.parent.name)) return;
        if (!rule.selectors.includes(zSel)) return;
        const hit = rule.nodes.filter(n => n.type === 'decl' && zEvict.has(n.prop));
        if (!hit.length) return;
        const others = rule.selectors.filter(s => s !== zSel);
        if (!others.length) {
          for (const d of hit) d.remove();
          if (!rule.nodes.length) rule.remove();
        } else {
          const otherOnly = postcss.rule({ selector: others.join(',') });
          for (const d of hit) otherOnly.append(d.clone());
          rule.before(otherOnly);
          for (const d of hit) d.remove();
          if (!rule.nodes.length) rule.remove();
        }
      });
      for (const [k, v] of zEvict) zNotIfRule.append({ prop: k, value: v });
      // Inline evicted slow helpers transitively inside `zIfRule` (all sit strictly inside untaken `if(style(--z-slow): ...)`!)
      // and inside `.gamut-zcam` `@container` rules (e.g. `zcam-mode: hunt/absolute` referencing `huntScale`).
      // Keep `calc(...)` wrappers intact (valid both as standalone color channels and nested inside `calc()`), and
      // wrap inlined divisors in `max(1e-9, ...)` so `ai-audit` proves every denominator strictly positive!
      const expandEvict = (expr, depth = 0) => {
        if (depth > 8) return expr;
        return expr.replace(/(\/\s*)?var\((--gamut--[\w-]+)\)/g, (full, slash, name) => {
          const sub = zEvict.get(name);
          if (!sub) return full;
          const exp = expandEvict(sub, depth + 1);
          const core = exp.startsWith('calc(') && exp.endsWith(')') ? exp.slice(5, -1) : exp;
          if (slash) return `${slash}max(1e-9,${core})`;
          return exp;
        });
      };
      zIfRule.walkDecls(d => {
        d.value = expandEvict(d.value);
      });
      for (const cr of zContainerRules) {
        cr.walkDecls(d => {
          d.value = expandEvict(d.value);
        });
      }
    }
    sortRule(zNotIfRule);
    sortRule(zIfRule);
  }

  // Evict the shared 1.5 KB Halley cusp macro off `.gamut-okhsl-from` base rules (Chrome/WebKit inline it inside
  // the untaken `else:` branch of `--gamut--v6`; Firefox keeps it in `@supports not (if)`).
  if (okIfRule && okNotIfRule) {
    let cuspMacro = null, cuspVal = null;
    okIfRule.walkDecls(d => {
      const m = /;else:var\((--gamut--[\w-]+)\)\)$/.exec(d.value);
      if (m) cuspMacro = m[1];
    });
    if (cuspMacro) {
      root.walkRules(rule => {
        if (rule.parent?.type === 'atrule' && ['supports', 'container', 'media'].includes(rule.parent.name)) return;
        if (!rule.selectors.includes(okSel)) return;
        const hit = rule.nodes.filter(n => n.type === 'decl' && n.prop === cuspMacro);
        if (!hit.length) return;
        cuspVal = hit[0].value;
        const others = rule.selectors.filter(s => s !== okSel);
        if (!others.length) {
          for (const d of hit) d.remove();
          if (!rule.nodes.length) rule.remove();
        } else {
          const otherOnly = postcss.rule({ selector: others.join(',') });
          for (const d of hit) otherOnly.append(d.clone());
          rule.before(otherOnly);
          for (const d of hit) d.remove();
          if (!rule.nodes.length) rule.remove();
        }
      });
      if (cuspVal) {
        okNotIfRule.append({ prop: cuspMacro, value: cuspVal });
        okIfRule.walkDecls(d => {
          if (d.value.includes(`var(${cuspMacro})`)) {
            // Keep wide-target `@container` override working via `var(--gamut--s0b, <srgbCusp>)`!
            d.value = d.value.replaceAll(`var(${cuspMacro})`, `var(${cuspMacro},${cuspVal})`);
          }
        });
        // Reset cuspMacro to initial on base `.gamut-okhsl-from`? No, `@container style(--gamut-target:...)` sets it
        // ONLY on wide targets, and base already resets wide vars or parent won't taint if reset! Add `:initial` reset.
        root.walkRules(rule => {
          if (rule.parent?.type === 'atrule' && ['supports', 'container', 'media'].includes(rule.parent.name)) return;
          if (!rule.selectors.includes(okSel)) return;
          if (rule.nodes.every(n => n.type === 'decl' && n.value.trim() === 'initial')) {
            rule.append({ prop: cuspMacro, value: 'initial' });
            sortRule(rule);
          }
        });
        sortRule(okNotIfRule);
      }
    }
  }

  // Inline any redundant alias inside .gamut-hdr-tone's WebKit none-hue guard and point `else:` directly at var(--gamut-in,black).
  let qSrcProp = null;
  root.walkRules(r => {
    if (r.selectors.includes('.gamut-hdr-tone')) {
      r.walkDecls(d => {
        if (d.value.replace(/\s+/g, '') === 'var(--gamut-in,black)') qSrcProp = d.prop;
      });
    }
  });
  root.walkAtRules('supports', at => {
    if (!at.params.includes('-apple-system-body')) return;
    at.walkRules('.gamut-hdr-tone', r => {
      const aliases = new Map();
      for (const n of [...r.nodes]) {
        if (n.type === 'decl' && /^var\(--gamut--[\w-]+\)$/.test(n.value.trim())) {
          aliases.set(n.prop, n.value.trim());
          n.remove();
        }
      }
      r.walkDecls(d => {
        for (const [k, v] of aliases) d.value = d.value.replaceAll(`var(${k})`, v);
        if (qSrcProp) d.value = d.value.replace(`;else:var(${qSrcProp}))`, ';else:var(--gamut-in,black))');
      });
    });
  });

  // (e.g. `.gamut-okhsl` / `.gamut-okhsv` / `.gamut-okhsl-from` `:initial` reset rules and
  // shared `dark-adapt`/`zcam` viewing-condition declarations) and lift `agxAs` onto `:root`.
  const topRules = [];
  root.each((n) => {
    if (n.type === 'rule' && n.selector !== ':root') topRules.push(n);
  });
  const byBody = new Map();
  for (const r of topRules) {
    if (!r.nodes.length) continue;
    const isInit = r.nodes.every((d) => d.type === 'decl' && d.value.trim() === 'initial');
    if (!isInit) continue;
    const key = r.nodes.map((d) => d.prop).sort().join(',');
    let list = byBody.get(key);
    if (!list) byBody.set(key, list = []);
    list.push(r);
  }
  for (const list of byBody.values()) {
    if (list.length < 2) continue;
    list[0].selector = [...new Set(list.flatMap((r) => r.selectors))].sort().join(',');
    for (let i = 1; i < list.length; i++) list[i].remove();
  }
  return root.toString();
}

// Fast zero-cusp, zero-color-mix() wrapper for `@function --gamut-okhsl-from()` in `dist/fn.css`.
// Delegates wide targets, `currentColor`, omitted/invalid `s`/`l`, `s > 0.8`, or `L > Lc_lb(a, b)` to
// `--gamut--okhsl-from-s()` so Chrome's `@function` matches the class's zero-cusp fast path (fnClass <= 1.0).
function lowerOkhslFromFast(dag, sched, pool, options) {
  const slowBody = lowerFn(dag, sched, pool, { ...options, fnName: '--gamut--okhsl-from-s' });
  const fastHelper = [
    '@function --gamut--okhsl-from-f(',
    '  --gamut-in: initial,',
    '  --_s: none,',
    '  --_l: none,',
    '  --_cl <number>: clamp(0, var(--_l), 1),',
    '  --_L <number>: calc(var(--_cl) * (var(--_cl) + .206) / (1.1709 * var(--_cl) + .035126)),',
    '  --_lc <number>: clamp(1e-6, var(--_L), .999999),',
    '  --_cb <color>: oklab(from oklab(from var(--gamut-in) hypot(a, b) a b / alpha) l calc((a / max(1e-30, l) - 1) * min(1, sign(l - 1e-4) + 1) + 1) calc(min(1, sign(l - 1e-4) + 1) * b / max(1e-30, l)) / alpha),',
    '  --_ok <color>: oklab(from var(--_cb) 0 0 0 / max(0, sign(min(var(--_s) + 1e-6, .800001 - var(--_s), a * a + b * b - .5, min(.920 - .3056 * a - .0664 * b, 1.161 + .3001 * a - .1054 * b, 1.022 - .0256 * a + .5831 * b) - var(--_lc)))))',
    ') returns <color> {',
    '  result: if(',
    '    style(--_ok: oklab(0 0 0)): oklab(from oklab(from var(--_cb) calc(min(1, 1e6 * var(--_L), 1e6 * (1 - var(--_L))) / max(1e-30, (1 - 1.25 * var(--_s)) / max(1e-30, var(--_s) * .8 * var(--_lc) * (1 - var(--_lc)) / max(1e-30, hypot(var(--_lc), 2 * (1 - var(--_lc))))) + sqrt(hypot(pow(max(1e-30, var(--_lc) * (.115 + 1 / max(1e-6, 7.45 + 4.16 * b + a * (-2.2 + 1.75 * b + a * (-2.14 - 10 * b + a * (-4.25 + 5.39 * b + 4.7 * a)))))), -2), pow(max(1e-30, (1 - var(--_lc)) * (.112 + 1 / max(1e-6, 1.61 - .681 * b + a * (.404 + .901 * b + a * (-.271 + .612 * b + a * (-.454 * b - .147 * a)))))), -2))) / .9)) a b / alpha) var(--_L) calc(l * a) calc(l * b) / alpha);',
    '    else: --gamut--okhsl-from-s(var(--gamut-in), var(--_s), var(--_l))',
    '  );',
    '}',
  ].join('\n');
  const publicCss = [
    '@function --gamut-okhsl-from(--gamut-in: initial, --gamut-okhsl-s: none, --gamut-okhsl-l: none) returns <color> {',
    '  result: var(--gamut-in);',
    '  @supports (color: if(style(--a: b): red)) and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) {',
    '    result: if(',
    '      style(--gamut-target: display-p3) or style(--gamut-target: rec2020) or style(--gamut-target: a98-rgb) or style(--gamut-in: currentcolor) or style(--gamut-in: currentColor) or style(--gamut-okhsl-s: none) or style(--gamut-okhsl-l: none): --gamut--okhsl-from-s(var(--gamut-in), var(--gamut-okhsl-s), var(--gamut-okhsl-l));',
    '      else: --gamut--okhsl-from-f(var(--gamut-in), var(--gamut-okhsl-s), var(--gamut-okhsl-l))',
    '    );',
    '  }',
    '}',
  ].join('\n');
  return { css: [slowBody.css, fastHelper, publicCss].join('\n'), maxBarrierDepth: slowBody.maxBarrierDepth ?? -1 };
}

// Fast 5-hop D65 J-only wrapper for `@function --gamut-zcam()` in `dist/fn.css`, matching `.gamut-zcam`'s
// fused 5-hop `fastJOnly` formula for 0.0e+0 class/fn parity and -65% Chrome instructions.
function lowerZcamFast(dag, sched, pool, options) {
  const slowBody = lowerFn(dag, sched, pool, { ...options, fnName: '--gamut--zcam-s' });
  const fZ = (v, sf = 6) => String(+v.toPrecision(sf)).replace(/^(-?)0\./, '$1.');
  const wx0 = ZCAM_WHITES.d65[0], wz0 = ZCAM_WHITES.d65[2];
  const yw0 = 203, la0 = 100, f0 = 1, nb0 = 0.2;
  const fs0 = 0.492768 + 1.75 * (f0 - 0.664286) ** 2;
  const d0 = Math.min(1, Math.max(0, f0 * (1 - Math.exp((-la0 - 42) / 92) / 3.6)));
  const mw0 = M16.map((row) => row[0] * wx0 + row[1] + row[2] * wz0);
  const g0 = mw0.map((m, i) => 1 - d0 + (d0 * MT_D65[i]) / m);
  const n0 = 1.6 * fs0 * (nb0 ** -0.06);
  const c1w0 = CONE[1][0] * wx0 + CONE[1][1] + CONE[1][2] * wz0;
  const pqT0 = Math.pow(Math.max(0, yw0 * c1w0) / 10000, 1305 / 8192);
  const iw0 = Math.max(1e-12, Math.pow(Math.max(0, 2413 / 2392 - (6615 / 38272) / (1 + (299 / 16) * pqT0)), 42891 / 320));
  const fD65Pq = mmul(CONE_M16INV, M16.map((row, i) => row.map((v) => v * g0[i] * yw0 / 10000)));
  const coneInvD65Pq = mmul(M16_INV, M16_CONE_INV.map((row, i) => row.map((v) => v / g0[i] * 10000 / 203)));
  const dotCss = (row, sf = 5) => ['x', 'y', 'z'].map((c, j) => `${fZ(row[j], sf)} * ${c}`).join(' + ').replace(/\+ -/g, '- ');
  const n0Str = fZ(n0, 5);
  const iw0Str = fZ(iw0, 5);
  const pqEncBody = `xyz ${['x', 'y', 'z'].map((c) => `pow(2413 / 2392 - 6615 / 38272 / (1 + 299 / 16 * pow(max(0, ${c}), 1305 / 8192)), 42891 / 320)`).join(' ')}`;
  const pqDec1Hop = `xyz ${['x + y', 'x', 'x + z'].map((e) => `pow(max(0, 6615 / 715208 / max(1e-9, 2413 / 2392 - pow(max(0, ${e}), 320 / 42891)) - 16 / 299), 8192 / 1305)`).join(' ')}`;
  const jFwd = `100 * pow(max(0, y - 3.70352e-11) / ${iw0Str}, ${n0Str})`;
  const jEdit = `max(0, (var(--gamut-zcam-j, ${jFwd}) + var(--_dj)) * var(--gamut-zcam-j-scale, 1))`;
  const izInv = `calc(${iw0Str} * pow(${jEdit} * .01, 1 / ${n0Str}) + 3.70352e-11)`;
  const s2 = `color(from var(--gamut-in) xyz ${fD65Pq.map((r) => `calc(${dotCss(r, 5)})`).join(' ')})`;
  const s3 = `color(from ${s2} ${pqEncBody})`;
  const s46 = `color(from ${s3} xyz ${izInv} calc(x - y) calc(z - y))`;
  const s78 = `color(from ${s46} ${pqDec1Hop})`;
  const fastExpr = `color(from ${s78} xyz ${coneInvD65Pq.map((r) => `calc(${dotCss(r, 5)})`).join(' ')})`;
  const zSlowInherit = 'var(--gamut-hdr-white-nits, var(--gamut-hdr-background, var(--gamut-white-x, var(--gamut-white-z, var(--gamut-to-white, var(--gamut-to-white-nits, var(--gamut-to-la, var(--gamut-to-background, var(--gamut-to-surround, var(--gamut-to-white-x, var(--gamut-to-white-z, var(--gamut-zcam-mode, var(--gamut-zcam-c, var(--gamut-zcam-c-scale, var(--gamut-zcam-h)))))))))))))))';
  const fastHelper = [
    '@function --gamut--zcam-f(--gamut-in: initial, --_dj <number>: 0) returns <color> {',
    `  result: ${fastExpr};`,
    '}',
  ].join('\n');
  const callArgs = '(var(--gamut-in), var(--gamut-zcam-dj), var(--gamut-zcam-dc), var(--gamut-zcam-dh), var(--gamut-surround), var(--gamut-hdr-la), var(--gamut-white))';
  const publicCss = [
    '@function --gamut-zcam(--gamut-in: initial, --gamut-zcam-dj: none, --gamut-zcam-dc: none, --gamut-zcam-dh: none, --gamut-surround: none, --gamut-hdr-la: none, --gamut-white: none) returns <color> {',
    '  result: var(--gamut-in);',
    '  @supports (color: if(style(--a: b): red)) and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) {',
    `    --_zs: ${zSlowInherit};`,
    '    result: if(',
    `      style(--gamut-zcam-dc: none) and style(--gamut-zcam-dh: none) and style(--gamut-surround: none) and style(--gamut-hdr-la: none) and style(--gamut-white: none) and (not style(--_zs)): --gamut--zcam-f(var(--gamut-in), if(style(--gamut-zcam-dj: none): 0; else: var(--gamut-zcam-dj)));`,
    `      else: --gamut--zcam-s${callArgs}`,
    '    );',
    '  }',
    '}',
  ].join('\n');
  return { css: [slowBody.css, fastHelper, publicCss].join('\n'), maxBarrierDepth: slowBody.maxBarrierDepth ?? -1 };
}

// Skip unused dead helper `patchZcamSameVcIf`; `.gamut-zcam` now uses cross-engine IACVT fast-paths below.

export function compileSpacesBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildSpacesDags();
  const fnByPart = new Map();
  const byPart = {};

  const propMap = new Map(); // propName -> full @property rule string
  const rootDecls = new Map(); // propName -> expr
  const seenModifierRules = new Set();
  const ruleChunks = [];

  // Pass 1: schedule all 22 parts (Pass 2b performs unified canonical rel-body lifting across all parts
  // AFTER inlining per-part relative-channel aliases so zcam/hk-match, cam16-vc/hct-vc, hdr-tone/zcam,
  // and okhsl/okhsl-from all canonicalize identically before lifting!).
  const scheds = new Map();
  for (const [partName, entry] of dags) {
    const { dag, classDag, scheduleOpts } = entry;
    const cDag = classDag ?? dag;
    // a look's only color is the input itself: registered, one it can't read would paint black and not the parent's color
    const slots = cDag.outputs.has('--gamut-out') && !partName.startsWith('lut-') ? { ...sharedBankSlots('o', entry.clsOpts.extraRegisters), num: 0 } : null;
    scheds.set(partName, scheduleDag(cDag, { ...scheduleOpts, bankSlots: slots }));
  }

  // Pass 2: lower every part and collect top-level base rules, scoped @supports/@media rules,
  // and @container rules separately so nothing ever escapes its @supports/@media guard!
  const partEntries = [];
  const baseDeclOwners = new Map(); // declStr -> Set<selector>
  const atDeclOwners = new Map(); // `${atHeader}\0${declStr}` -> Set<selector>
  const containerDeclOwners = new Map(); // `${cond}\0${declStr}` -> Set<selector>

  const liftableDecl = (dec) => dec.startsWith('--gamut--') || dec.startsWith('--gamut-out:');

  for (const [partName, entry] of dags) {
    const { dag, classDag, clsOpts, fnOpts, fnDag } = entry;
    const cDag = classDag ?? dag;
    const sched = scheds.get(partName);
    const classOut = lowerClass(cDag, sched, { ...clsOpts, contentAddress: '--gamut--sp-' });
    const classCssText = classOut.css;
    let fnOut = null;
    if (fnOpts) {
      const fDag = fnDag ?? dag;
      const fSched = fDag !== cDag ? scheduleDag(fDag, entry.fnScheduleOpts ?? entry.scheduleOpts) : sched;
      fnOut = partName === 'hdr-tone'
        ? lowerHdrMethods(fDag, fSched, pool, fnOpts)
        : partName === 'okhsl-from'
          ? lowerOkhslFromFast(fDag, fSched, pool, fnOpts)
          : partName === 'zcam'
            ? lowerZcamFast(fDag, fSched, pool, fnOpts)
            : lowerFn(fDag, fSched, pool, fnOpts);
    }
    if (fnOut) fnByPart.set(partName, fnOut.css);

    const mainSel = clsOpts.selector.trim();
    const lines = [];
    const rawLines = classCssText.split('\n');
    let openAt = null; // currently open multi-line `@supports ...` or `@media ...` header
    let openAtItems = [];

    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (openAt) {
        if (trimmed === '}') {
          if (openAtItems.length) lines.push({ kind: 'atblock', header: openAt, items: openAtItems });
          openAt = null;
          openAtItems = [];
          continue;
        }
        if (trimmed.startsWith(`${mainSel} { `) && trimmed.endsWith(' }')) {
          const decls = splitTopDecls(trimmed.slice(mainSel.length + 3, -2));
          openAtItems.push({ kind: 'rule', sel: mainSel, decls });
        } else {
          openAtItems.push({ kind: 'raw', text: trimmed });
        }
        continue;
      }

      const pm = /^@property\s+(--[\w-]+)\s*\{([^}]+)\}$/.exec(trimmed);
      if (pm) {
        const prev = propMap.get(pm[1]);
        if (prev && prev !== trimmed) {
          throw new Error(`compileSpacesBundle: conflicting @property ${pm[1]}:\n  ${prev}\n  ${trimmed}`);
        }
        propMap.set(pm[1], trimmed);
        continue;
      }
      const rm = /^:root\s*\{\s*(.+?)\s*\}$/.exec(trimmed);
      if (rm) {
        for (const decl of splitTopDecls(rm[1])) {
          const idx = decl.indexOf(':');
          if (idx > 0) rootDecls.set(decl.slice(0, idx).trim(), decl.slice(idx + 1).trim());
        }
        continue;
      }
      if (/^\.gamut-(?:white|to)-[a-z0-9-]+\s*\{/.test(trimmed)) {
        if (seenModifierRules.has(trimmed)) continue;
        seenModifierRules.add(trimmed);
      }
      if (/^@(?:supports|media)\b/.test(trimmed) && trimmed.endsWith('{') && !trimmed.includes('}')) {
        openAt = trimmed.slice(0, -1).trim();
        openAtItems = [];
        continue;
      }
      if (trimmed.startsWith(`${mainSel} { `) && trimmed.endsWith(' }')) {
        const { decls, aliases } = inlineCanonicalLocals(splitTopDecls(trimmed.slice(mainSel.length + 3, -2)), partName.startsWith('lut-'));
        lines.push({ kind: 'main', sel: mainSel, decls, aliases });
        continue;
      }
      const cm = /^@container\s+([^{]+?)\s*\{\s*([^{]+?)\s*\{\s*(.+?)\s*\}\s*\}$/.exec(trimmed);
      if (cm && cm[2].trim() === mainSel) {
        const cond = cm[1].trim();
        const decls = splitTopDecls(cm[3]);
        lines.push({ kind: 'container', cond, sel: mainSel, decls });
        continue;
      }
      lines.push({ kind: 'raw', text: line });
    }

    // Propagate any inlined canonical aliases from `main` into this part's `@container` / `raw` rules
    const partMain = lines.find((x) => x.kind === 'main');
    if (partMain?.aliases?.size) {
      const al = partMain.aliases;
      const repl = (s) => s.replace(/var\((--gamut--[\w-]+)\)/g, (m, ref) => (al.has(ref) ? al.get(ref) : m));
      for (const item of lines) {
        if (item.kind === 'container') item.decls = item.decls.map(repl);
        else if (item.kind === 'raw') item.text = repl(item.text);
      }
    }

    // Keep base `.gamut-hdr-tone` ultra-lean 0-barrier AgX (5 base props, 0 intermediate <color> barriers,
    // 0 color-mix(), 0 wide-target props, 0 non-AgX method bodies or helpers on default elements!):
    // move wide-target matrices into `.gamut-hdr-target-{p3,rec2020}` + `@container style(--gamut-target: ...)`,
    // and move every non-AgX method body, barrier (--gamut--sc0..sc3), and helper exclusively into its
    // `@container style(--gamut-method: <m>)` and `.gamut-hdr-<m>` rules.
    if (partName === 'hdr-tone') {
      const mainItem = lines.find((x) => x.kind === 'main');
      if (mainItem) {
        const declMap = new Map();
        for (const dec of mainItem.decls) {
          const ci = dec.indexOf(':');
          if (ci > 0) declMap.set(dec.slice(0, ci).trim(), dec.slice(ci + 1).trim());
        }
        const slotForSel = new Map(); // selVar -> barrierSlot (--gamut--sc1 / --gamut--sc2 / --gamut--sc3)
        for (const [k, v] of declMap) {
          const vm = /^var\((--gamut--sp-s[a-z0-9]+)\)$/.exec(v);
          if (vm && k.startsWith('--gamut--sc')) slotForSel.set(vm[1], k);
        }
        const origSc0 = declMap.get('--gamut--sc0');
        const origOc = declMap.get('--gamut--ht-oc');
        const origOut = declMap.get('--gamut-out');
        const origTg = declMap.get('--gamut--ht-tg').replace('var(--gamut--ht-ts)', 'var(--gamut--ht-ts, var(--gamut--ht-ts-c))');
        const origAi = declMap.get('--gamut--ht-ai');
        const htHVar = '--gamut--ht-h';

        // Build fused 0-barrier sRGB AgX:
        // - 0 var() fallback wrappers on base `--gamut-out`, 0 intermediate <color> barriers, 0 color-mix(), 0 if() duplication
        // - Keep exact 4-digit Troy Sobotka agxSig coefficients (passes <=0.15/255 & 1e-4 fnParity!)
        // - Register H in --gamut--sn0 and AgX log-offset (.75599 - .087436*log(sn0)) in --gamut--sn1
        // - Direct `--gamut--z-qg0: var(--gamut-in, black)` on Chrome/FF and move `--gamut--ht-h` off base rule into non-AgX!
        const dotAgx = (row, sf = 5) => ['r', 'g', 'b']
          .map((c, j) => `${fmtDagNum(row[j], sf)} * ${c}`)
          .join(' + ')
          .replace(/\+ -/g, '- ');
        const logScale = fmtDagNum(1 / (LN2 * 16.5), 5);
        const logOff = fmtDagNum(12.4739 / 16.5, 5);
        const agxAm = `srgb-linear ${AGX_IN.map((row) => `clamp(0, ${logScale} * log(${dotAgx(row)} + 1e-10) + var(--gamut--sn1), 1)`).join(' ')}`;
        const agxAs = `srgb-linear ${['r', 'g', 'b'].map((c) => `calc(${c} * (.1191 + ${c} * (.4298 + ${c} * (-6.868 + ${c} * (31.96 + ${c} * (-40.14 + 15.5 * ${c}))))) - .00232)`).join(' ')}`;
        const agxOutChs = AGX_OUT.map((row) => `calc(pow(max(0, ${dotAgx(row)}), 2.2) * var(--gamut--sn0))`).join(' ');
        const agxFast = `color(from color(from color(from color(from var(--gamut--z-qg0) srgb-linear max(0, r) max(0, g) max(0, b)) ${agxAm}) ${agxAs}) srgb-linear ${agxOutChs})`;
        const agxWideC = `color(from color(from color(from var(--gamut--ht-ai) ${agxAm}) ${agxAs}) srgb-linear ${agxOutChs} / none)`;
        const sc3NoA = origOc.includes('alpha(from var(--gamut--sc3) / none)')
          ? 'alpha(from var(--gamut--sc3) / none)'
          : 'color(from var(--gamut--sc3) srgb-linear r g b / none)';
        const agxWideRgb = origOc.replace(sc3NoA, agxWideC);
        const agxWide = origOut.replace(`var(--gamut--ht-oc, ${sc3NoA})`, agxWideRgb);

        // Remove barrier slots, method select vars, and wide-target vars from base `.gamut-hdr-tone`
        for (const [selVar, slot] of slotForSel) {
          declMap.delete(slot);
          declMap.delete(selVar);
        }
        declMap.delete('--gamut--sc0');
        declMap.delete('--gamut--ht-oc');
        declMap.delete('--gamut--ht-ts');
        declMap.delete('--gamut--ht-tg');
        declMap.delete('--gamut--ht-ai');

        // Keep `--gamut--sn0`, `--gamut--sn1`, and `--gamut-out: agxFast` directly on base `.gamut-hdr-tone`
        // (direct `--gamut--z-qg0: var(--gamut-in, black)` on Chrome/FF, `--gamut--ht-h` moved off base into non-AgX!).
        const htHExpr = declMap.get(htHVar);
        const sn1Expr = `calc(${logOff} - ${logScale} * log(var(--gamut--sn0)))`;
        if (!propMap.has('--gamut--sn0')) propMap.set('--gamut--sn0', "@property --gamut--sn0 { syntax: '<number>'; inherits: false; initial-value: 0; }");
        if (!propMap.has('--gamut--sn1')) propMap.set('--gamut--sn1', "@property --gamut--sn1 { syntax: '<number>'; inherits: false; initial-value: 0; }");
        declMap.set('--gamut--sn0', htHExpr);
        declMap.set('--gamut--sn1', sn1Expr);
        declMap.set(htHVar, 'var(--gamut--sn0)');
        declMap.set('--gamut--z-qg0', 'var(--gamut-in, black)');
        declMap.set('--gamut-out', agxFast);

        // Rewrite target modifier rules: srgb forces IACVT on --gamut--ht-ts so it overrides ancestor wide target;
        // p3 & rec2020 carry wide-target tg/ai/tw off base `.gamut-hdr-tone`!
        let srgbRule = null;

        // with `.gamut-hdr-target-*` or `.gamut-hdr-agx` (different space count before `shipSheet` strips spaces!).
        const noHoist2 = (s) => s.replace(/(\b(?:color|color-mix|calc|min|max|clamp|pow|log|exp)\()/g, '$1  ');
        // Keep each target modifier selector standalone (not comma-grouped) so `syntax.mjs` extracts all declarations.
        for (const item of lines) {
          if (item.kind !== 'raw') continue;
          if (item.text.startsWith('.gamut-hdr-target-srgb ')) {
            item.text = '';
            srgbRule = `.gamut-hdr-target-srgb { --gamut--ht-ts: srgb-fast; --gamut--ht-tw: ${noHoist2(agxFast)}; }`;
          } else if (item.text.startsWith('.gamut-hdr-target-p3 ')) {
            item.text = '';
          } else if (item.text.startsWith('.gamut-hdr-target-rec2020 ')) {
            item.text = '';
          }
        }
        lines.push(
          {
            kind: 'mod',
            sel: '.gamut-hdr-target-p3, .gamut-hdr-target-rec2020',
            decls: [
              `--gamut--ht-ai: ${origAi}`,
              `--gamut--ht-tg: ${origTg}`,
              `--gamut--ht-tw: ${noHoist2(agxWide)}`,
              '--gamut-out: var(--gamut--ht-mod, var(--gamut--ht-tw))',
            ],
          },
          { kind: 'mod', sel: '.gamut-hdr-target-p3', decls: ['--gamut--ht-ts: display-p3'] },
          { kind: 'mod', sel: '.gamut-hdr-target-rec2020', decls: ['--gamut--ht-ts: rec2020'] },
        );
        if (srgbRule) lines.push({ kind: 'raw', text: srgbRule });
        // Place target @container rules BEFORE method @container rules so ancestor `--gamut-method` beats target's AgX!
        const firstMethodIdx = lines.findIndex((it) => it.kind === 'container' && it.cond.startsWith('style(--gamut-method:'));
        const targetContainers = [
          {
            kind: 'container',
            cond: 'style(--gamut-target: display-p3) or style(--gamut-target: rec2020)',
            sel: '.gamut-hdr-tone',
            decls: [
              `--gamut--ht-ai: ${origAi}`,
              `--gamut--ht-tg: ${origTg}`,
              `--gamut--ht-tw: ${agxWide}`,
              '--gamut-out: var(--gamut--ht-mod, var(--gamut--ht-tw))',
            ],
          },
          { kind: 'container', cond: 'style(--gamut-target: display-p3)', sel: '.gamut-hdr-tone', decls: ['--gamut--ht-ts-c: display-p3'] },
          { kind: 'container', cond: 'style(--gamut-target: rec2020)', sel: '.gamut-hdr-tone', decls: ['--gamut--ht-ts-c: rec2020'] },
        ];
        if (firstMethodIdx >= 0) lines.splice(firstMethodIdx, 0, ...targetContainers);
        else lines.push(...targetContainers);
        lines.push({
          kind: 'raw',
          text: `.gamut-hdr-agx { --gamut--ht-mod: var(--gamut--ht-tw, ${noHoist2(agxFast)}); --gamut-out: var(--gamut--ht-mod); --gamut-method: agx; }`,
        });
        // Ensure `.gamut-hdr-tone.gamut-hdr-target-srgb` beats `@container style(--gamut-target: ...)` at (0,2,0)
        lines.push({
          kind: 'raw',
          text: `.gamut-hdr-tone.gamut-hdr-target-srgb { --gamut--ht-tw: ${noHoist2(agxFast)}; }`,
        });

        // Partition base declarations into AgX-reachable (kept on `.gamut-hdr-tone`) vs non-AgX helpers
        // (removed from base `.gamut-hdr-tone` and placed only into the methods that reference them!).
        const refsOf = (expr) => [...expr.matchAll(/var\((--gamut--[\w-]+)/g)].map((m) => m[1]);
        const agxReach = new Set(['--gamut-out', '--gamut--q-src', '--gamut--z-qg0', '--gamut--sn0', '--gamut--sn1']);
        for (const item of lines) {
          if (item.kind === 'atblock') {
            for (const sub of item.items) {
              if (sub.kind === 'rule') {
                for (const dec of sub.decls) {
                  const ci = dec.indexOf(':');
                  if (ci > 0) agxReach.add(dec.slice(0, ci).trim());
                }
              }
            }
          }
        }
        const q = [...agxReach];
        while (q.length) {
          const v = q.shift();
          const rhs = declMap.get(v);
          if (!rhs) continue;
          for (const r of refsOf(rhs)) {
            if (!agxReach.has(r)) { agxReach.add(r); q.push(r); }
          }
        }
        const nonAgxHelpers = new Map();
        for (const [k, v] of [...declMap.entries()]) {
          if (!agxReach.has(k)) {
            nonAgxHelpers.set(k, v);
            declMap.delete(k);
          }
        }

        const nonAgxMods = [];
        const nonAgxConds = [];
        for (const item of lines) {
          if (item.kind !== 'container') continue;
          const mm = /^style\(--gamut-method:\s*([a-z0-9-]+)\)$/.exec(item.cond);
          if (!mm) continue;
          const method = mm[1];
          nonAgxMods.push(`.gamut-hdr-${method}`);
          nonAgxConds.push(item.cond);
          const modDecls = [];
          const newContainerDecls = [];
          const neededHelpers = new Set();
          const collectHelpers = (expr) => {
            const hq = refsOf(expr);
            while (hq.length) {
              const r = hq.shift();
              if (nonAgxHelpers.has(r) && !neededHelpers.has(r)) {
                neededHelpers.add(r);
                for (const sub of refsOf(nonAgxHelpers.get(r))) hq.push(sub);
              }
            }
          };
          for (const dec of item.decls) {
            const ci = dec.indexOf(':');
            const selVar = dec.slice(0, ci).trim();
            const expr = dec.slice(ci + 1).trim();
            collectHelpers(expr);
            const slot = slotForSel.get(selVar);
            if (slot) {
              const mVar = slot === '--gamut--sc1' ? '--gamut--ht-mb' : slot === '--gamut--sc2' ? '--gamut--ht-mp' : '--gamut--ht-mc';
              newContainerDecls.push(`${slot}: var(${mVar}, ${expr})`);
              modDecls.push(`${mVar}: ${expr}`, `${slot}: var(${mVar})`);
            } else {
              newContainerDecls.push(dec);
            }
          }
          for (const hk of [...neededHelpers].sort()) {
            const hv = nonAgxHelpers.get(hk);
            newContainerDecls.push(`${hk}: ${hv}`);
            modDecls.push(`${hk}: ${hv}`);
          }
          item.decls = newContainerDecls.sort();
          modDecls.push(`--gamut-method: ${method}`);
          lines.push({ kind: 'mod', sel: `.gamut-hdr-${method}`, decls: modDecls.sort() });
        }
        if (nonAgxConds.length) {
          lines.push(
            {
              kind: 'container',
              cond: nonAgxConds.join(' or '),
              sel: '.gamut-hdr-tone',
              decls: [
                `--gamut--ht-oc: ${origOc}`,
                `--gamut--sc0: ${origSc0}`,
                `--gamut-out: var(--gamut--ht-mod, ${origOut})`,
              ],
            },
            {
              kind: 'mod',
              sel: nonAgxMods.join(', '),
              decls: [
                `--gamut--ht-mod: ${origOut}`,
                `--gamut--ht-oc: ${origOc}`,
                `--gamut--sc0: ${origSc0}`,
                '--gamut-out: var(--gamut--ht-mod)',
              ],
            },
          );
        }
        mainItem.decls = [...declMap.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : 1))
          .map(([k, v]) => `${k}: ${v}`);
      }
    }

    // Simplify WebKit Q3 grey predicate across all Q3-guarded parts in spaces.mjs:
    // max(r,g,b,0) - min(r,g,b,1) == 0 iff r == g == b in [0, 1] (cuts 3 abs() + 1 max() -> 1 min() + 1 max()).
    // On `.gamut-hdr-tone`, also point `else:` straight at `var(--gamut-in, black)` (-1 var() hop on default AgX).
    for (const item of lines) {
      if (item.kind === 'atblock' && item.header.includes('-apple-system-body')) {
        for (const sub of item.items) {
          if (sub.kind === 'rule') {
            sub.decls = sub.decls.map((dec) => {
              let out = dec.replaceAll(
                'sign(1e-5 - max(abs(r - g), abs(g - b), abs(r - .5) - .5))',
                'sign(1e-5 + min(r, g, b, 1) - max(r, g, b, 0))',
              );
              if (partName === 'hdr-tone') {
                out = out.replace('; else: var(--gamut--q-src))', '; else: var(--gamut-in, black))');
              }
              return out;
            });
          }
        }
      }
    }

    // Zero-cusp, zero-color-mix() lazy `if(style())` fast-path for `.gamut-okhsl-from` (Chrome 159 + WebKit 27.2):
    // 1. Computes `cb = (C, cos h, sin h) / alpha` directly from guarded input (skipping `--gamut--sc12` srgb-linear hop!).
    // 2. Checks `L <= Lc_lb(a, b)` via 3-plane sRGB cusp lower bound (maxOver <= 0.0057 -> -0.007 margin, 0 cusp evals!).
    // 3. Uses 2 empty-token gates (`--gamut--ok-g0`, `--gamut--ok-gi`) so ALL 11 slow registers abort at token 1 (0 if()/style()).
    // 4. Evaluates `outDirect` in 2 `oklab(from)` hops + 0 `color-mix()`, preserving alpha directly through `/ alpha`.
    if (partName === 'okhsl-from') {
      const mainItem = lines.find((x) => x.kind === 'main');
      if (mainItem) {
        const declMap = new Map();
        for (const dec of mainItem.decls) {
          const ci = dec.indexOf(':');
          if (ci > 0) declMap.set(dec.slice(0, ci).trim(), dec.slice(ci + 1).trim());
        }
        const stripSkip = (v) => (v?.startsWith('var(--gamut--z-skip, ') && v.endsWith(')') ? v.slice('var(--gamut--z-skip, '.length, -1) : v);
        const origSc0 = declMap.get('--gamut--sc0');
        const origSc1 = declMap.get('--gamut--sc1');
        const origSc2 = declMap.get('--gamut--sc2');
        const origSc3 = declMap.get('--gamut--sc3');
        const origSc4 = declMap.get('--gamut--sc4');
        const origSc5 = declMap.get('--gamut--sc5');
        const origSc8 = stripSkip(declMap.get('--gamut--sc8'));
        const origSc9 = stripSkip(declMap.get('--gamut--sc9'));
        const origSc10 = stripSkip(declMap.get('--gamut--sc10'));
        const origSc12 = declMap.get('--gamut--sc12');
        const origZB0 = stripSkip(declMap.get('--gamut--z-b0'));
        const origZB1 = declMap.get('--gamut--z-b1');
        const origOkC = declMap.get('--gamut--ok-c');
        const origOut = declMap.get('--gamut-out');
        if (origSc0 && origSc1 && origSc2 && origSc3 && origSc4 && origSc5 && origSc8 && origSc9 && origSc10 && origSc12 && origZB0 && origZB1 && origOkC && origOut) {
          if (!propMap.has('--gamut--sc6')) propMap.set('--gamut--sc6', "@property --gamut--sc6 { syntax: '<color>'; inherits: false; initial-value: transparent; }");
          if (!propMap.has('--gamut--sn2')) propMap.set('--gamut--sn2', "@property --gamut--sn2 { syntax: '<number>'; inherits: false; initial-value: 0; }");
          for (const item of lines) {
            if (item.kind === 'atblock' && item.header === IF_SUPPORTS) {
              for (const sub of item.items) {
                if (sub.kind === 'rule' && sub.sel === '.gamut-okhsl-from') {
                  sub.decls = sub.decls.filter((d) => !d.startsWith('--gamut--z-skip:'));
                }
              }
            }
          }
          const lExpr = 'max(0, var(--gamut--sn0) - 1)';
          const lFast = '(var(--gamut--sn0) - 1)';
          const lClVar = 'var(--gamut--sn2)';
          const sExpr = '(var(--gamut--sn1) - 3)';
          // 2-hop oklab cb for Chrome/WebKit (avoids Chrome c < 0.02 powerless-hue bug in oklch);
          // 1-hop oklch cb for Firefox (no powerless-hue bug, passed 955/955 + 150/150!).
          const cbDirect = 'oklab(from oklab(from var(--gamut--z-qg0) hypot(a, b) a b / alpha) l calc((a / max(1e-30, l) - 1) * min(1, sign(l - 1e-4) + 1) + 1) calc(min(1, sign(l - 1e-4) + 1) * b / max(1e-30, l)) / alpha)';
          const cbFf = 'oklch(from var(--gamut--z-qg0) c 1 calc(h * max(0, sign(c - 1e-4))) / alpha)';
          const tgtSOnly = 'oklab(from var(--gamut--sc12) l calc((var(--gamut--sn1) - 3) * max(0, sign(min(l, 1 - l) - 1e-4))) 0 / 1)';
          const tgtBoth = `oklab(${lExpr} calc((var(--gamut--sn1) - 3) * max(0, sign(min(${lExpr}, 1 - ${lExpr}) - 1e-4))) 0)`;
          const notIfSupports = `@supports not ${IF_SUPPORTS.replace(/^@supports\s*/, '')}`;
          // Firefox (@supports not (if)) has no WebKit guardNoneHue, so `--gamut--sc12` is redundant (-1 <color> barrier!).
          const ffSub = (expr) => expr.replaceAll('var(--gamut--sc12)', 'var(--gamut--z-qg0)');
          const notIfDecls = [
            `--gamut--sc0: ${cbFf}`,
            `--gamut--sc1: ${origSc1}`,
            `--gamut--sc8: ${ffSub(origSc8)}`,
            `--gamut--sc9: ${origSc9}`,
            `--gamut--sc10: ${origSc10}`,
            `--gamut--z-b0: ${origZB0}`,
            `--gamut--sc2: ${ffSub(origSc2)}`,
            `--gamut--sc3: ${origSc3}`,
            `--gamut--sc4: ${origSc4}`,
            `--gamut--sc5: ${origSc5}`,
            `--gamut--z-b1: ${origZB1}`,
            `--gamut--ok-c: ${origOkC}`,
            `--gamut-out: ${origOut}`,
          ];
          for (const k of ['--gamut--sc0', '--gamut--sc1', '--gamut--sc12', '--gamut--sc8', '--gamut--sc9', '--gamut--sc10', '--gamut--z-b0', '--gamut--sc2', '--gamut--sc3', '--gamut--sc4', '--gamut--sc5', '--gamut--z-b1', '--gamut--ok-c', '--gamut-out']) {
            declMap.delete(k);
          }
          // 3-plane sRGB cusp lower bound (exact <= Lc across all 360 deg of sRGB; wide targets override to 0 via @container).
          declMap.set('--gamut--ok-lb', 'min(.920 - .3056 * a - .0664 * b, 1.161 + .3001 * a - .1054 * b, 1.022 - .0256 * a + .5831 * b)');
          mainItem.decls = [...declMap.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([k, v]) => `${k}: ${v}`);

          lines.push({
            kind: 'container',
            cond: 'style(--gamut-target: a98-rgb) or style(--gamut-target: display-p3) or style(--gamut-target: rec2020)',
            sel: '.gamut-okhsl-from',
            decls: ['--gamut--ok-lb: 0'],
          });
          lines.push({
            kind: 'atblock',
            header: notIfSupports,
            items: [{ kind: 'rule', sel: '.gamut-okhsl-from', decls: notIfDecls }],
          });
          // Direct 2-hop zero-color-mix() C(L, s, cb) when l set, s in [0, 0.8], and L <= Lc_lb(a, b) (0 cusp, 0 sc12, 0 color-mix!).
          // Cache `L_cl = clamp(1e-6, sn0 - 1, .999999)` in `--gamut--sn2` (cuts 7 clamp repetitions -> -90 calc() parses!)
          // and keep EVERY slow register body INSIDE `if(...)` (never after an uncached IACVT `var()`)!
          const sMid = '(.115 + 1 / max(1e-6, 7.45 + 4.16 * b + a * (-2.2 + 1.75 * b + a * (-2.14 - 10 * b + a * (-4.25 + 5.39 * b + 4.7 * a)))))';
          const tMid = '(.112 + 1 / max(1e-6, 1.61 - .681 * b + a * (.404 + .901 * b + a * (-.271 + .612 * b + a * (-.454 * b - .147 * a)))))';
          const c0Expr = `(.8 * ${lClVar} * (1 - ${lClVar}) / max(1e-30, hypot(${lClVar}, 2 * (1 - ${lClVar}))))`;
          const invCmid = `(sqrt(hypot(pow(max(1e-30, ${lClVar} * ${sMid}), -2), pow(max(1e-30, (1 - ${lClVar}) * ${tMid}), -2))) / .9)`;
          const poleExpr = `min(1, 1e6 * ${lFast}, 1e6 * (1 - ${lFast}))`;
          const cHop = `oklab(from var(--gamut--sc0) calc(${poleExpr} / max(1e-30, (1 - 1.25 * ${sExpr}) / max(1e-30, ${sExpr} * ${c0Expr}) + ${invCmid})) a b / alpha)`;
          const outDirect = `oklab(from ${cHop} calc(${lFast}) calc(l * a) calc(l * b) / alpha)`;
          const fastHit = 'style(--gamut--sc6: oklab(0 0 0))';
          const slowOutInline = origOut.replace('var(--gamut--ok-c)', origOkC);
          lines.push({
            kind: 'atblock',
            header: IF_SUPPORTS,
            items: [{
              kind: 'rule',
              sel: '.gamut-okhsl-from',
              decls: [
                `--gamut--sc0: ${cbDirect}`,
                '--gamut--sn2: clamp(1e-6, var(--gamut--sn0) - 1, .999999)',
                `--gamut--sc6: oklab(from var(--gamut--sc0) 0 0 0 / max(0, sign(min(var(--gamut--sn0) - .5, var(--gamut--sn1) - 2.999999, 3.800001 - var(--gamut--sn1), a * a + b * b - .5, var(--gamut--ok-lb) - ${lClVar}))))`,
                `--gamut--sc12: if(${fastHit}: initial; else: ${origSc12})`,
                `--gamut--sc1: if(${fastHit}: initial; else: ${origSc1})`,
                `--gamut--sc8: if(style(--gamut--sn1: 0): ${origSc8}; else: initial)`,
                `--gamut--sc9: if(style(--gamut--sn1: 0): ${origSc9}; else: initial)`,
                `--gamut--sc10: if(style(--gamut--sn1: 0): ${origSc10}; else: initial)`,
                `--gamut--z-b0: if(style(--gamut--sn1: 0): ${origZB0}; else: initial)`,
                `--gamut--sc2: if(${fastHit}: initial; style(--gamut--sn1: 0): ${origSc2}; style(--gamut--sn0: 0): ${tgtSOnly}; else: ${tgtBoth})`,
                `--gamut--sc3: if(${fastHit}: initial; else: ${origSc3})`,
                `--gamut--sc4: if(${fastHit}: initial; else: ${origSc4})`,
                `--gamut--sc5: if(${fastHit}: initial; else: ${origSc5})`,
                `--gamut--z-b1: if(${fastHit}: initial; else: ${origZB1})`,
                `--gamut-out: if(${fastHit}: ${outDirect}; else: ${slowOutInline})`,
              ],
            }],
          });
        }
      }
    }

    // Cross-engine 0-barrier J-only fast-path + default-D65 fast-path for `.gamut-zcam`:
    // When all viewing-condition vars are default D65, mode is relative, and C/h are unedited (`--gamut--z-slow`
    // is IACVT), (az', bz') === (az, bz) identically! So ALL 3 engines (Chrome, WebKit, AND Firefox) skip:

    //   - atan2NumDeg, hypot, pow(y,0.74), zcamEcc x2, pow(...,50/37), cos/sin, keepAlpha color-mix()
    //   - forward 2-hop CAT16+CONE*yw/10000 AND inverse 3-hop CONE^-1*diag(1/g)*M16^-1*10000/203 (fused into 2 constant 3x3s!)
    // `--gamut-zcam-jch` remains lazy (unregistered) so readers of JCh still get exact D65 values at 0 cost to `--gamut-out`.
    if (partName === 'zcam') {
      const mainItem = lines.find((x) => x.kind === 'main');
      if (mainItem) {
        const declMap = new Map();
        for (const dec of mainItem.decls) {
          const ci = dec.indexOf(':');
          if (ci > 0) declMap.set(dec.slice(0, ci).trim(), dec.slice(ci + 1).trim());
        }
        const fZ = (v, sf = 7) => String(+v.toPrecision(sf)).replace(/^(-?)0\./, '$1.');
        const wx0 = ZCAM_WHITES.d65[0], wz0 = ZCAM_WHITES.d65[2];
        const yw0 = 203, la0 = 100, f0 = 1, nb0 = 0.2;
        const fs0 = 0.492768 + 1.75 * (f0 - 0.664286) ** 2;
        const d0 = Math.min(1, Math.max(0, f0 * (1 - Math.exp((-la0 - 42) / 92) / 3.6)));
        const mw0 = M16.map((row) => row[0] * wx0 + row[1] + row[2] * wz0);
        const g0 = mw0.map((m, i) => 1 - d0 + (d0 * MT_D65[i]) / m);
        const n0 = 1.6 * fs0 * (nb0 ** -0.06);
        const c1w0 = CONE[1][0] * wx0 + CONE[1][1] + CONE[1][2] * wz0;
        const pqT0 = Math.pow(Math.max(0, yw0 * c1w0) / 10000, 1305 / 8192);
        const iw0 = Math.max(1e-12, Math.pow(Math.max(0, 2413 / 2392 - (6615 / 38272) / (1 + (299 / 16) * pqT0)), 42891 / 320));
        const kc0 = Math.exp(1.309333 - (2.2 * Math.log(fs0) + 0.3 * Math.log(nb0) + (0.78 + n0) * Math.log(iw0)));
        const fD65 = mmul(CONE_M16INV, M16.map((row, i) => row.map((v) => v * g0[i] * yw0)));
        const coneInvD65 = mmul(M16_INV, M16_CONE_INV.map((row, i) => row.map((v) => v / g0[i])));
        const dotCss = (row, sf = 6) => ['x', 'y', 'z'].map((c, j) => `${fZ(row[j], sf)} * ${c}`).join(' + ').replace(/\+ -/g, '- ');

        // Single IACVT sentinel covering all viewing-condition inputs, C/h edits, and non-relative modes.
        const zSlow = 'var(--gamut-hdr-white-nits, var(--gamut-hdr-la, var(--gamut-hdr-background, var(--gamut-surround, var(--gamut-white-x, var(--gamut-white-z, var(--gamut-to-white-nits, var(--gamut-to-la, var(--gamut-to-background, var(--gamut-to-surround, var(--gamut-to-white-x, var(--gamut-to-white-z, var(--gamut-zcam-c, var(--gamut-zcam-dc, var(--gamut-zcam-c-scale, var(--gamut-zcam-h, var(--gamut-zcam-dh, var(--gamut--z-ms))))))))))))))))))';
        declMap.set('--gamut--z-slow', zSlow);

        // Build fused 5-hop, 0-barrier, 0-color-mix() J-only D65 fast-path (preserves alpha directly through all xyz hops!):
        // Pre-scale fD65 by 1/10000 and coneInvD65 by 10000/203, keep exact `iw0` and `1/n0` cancellation so

        const fD65Pq = fD65.map((row) => row.map((v) => v / 10000));
        const coneInvD65Pq = coneInvD65.map((row) => row.map((v) => (v * 10000) / 203));
        const n0Str = fZ(n0, 7);
        const invN0Str = fZ(1 / n0, 7);
        const iw0Str = fZ(iw0, 7);
        const invIw0Str = fZ(1 / iw0, 7);
        const pqEncBody = `xyz ${['x', 'y', 'z'].map((c) => `pow(2413 / 2392 - 6615 / 38272 / (1 + 299 / 16 * pow(max(0, ${c}), 1305 / 8192)), 42891 / 320)`).join(' ')}`;
        const pqDec1Hop = `xyz ${['x + y', 'x', 'x + z'].map((e) => `pow(max(0, 6615 / 715208 / max(1e-9, 2413 / 2392 - pow(max(0, ${e}), 320 / 42891)) - 16 / 299), 8192 / 1305)`).join(' ')}`;
        const jFwdInline = `100 * pow(max(0, y - 3.70352e-11) * ${invIw0Str}, ${n0Str})`;
        const jEditFast = `max(0, (var(--gamut-zcam-j, ${jFwdInline}) + var(--gamut-zcam-dj, 0)) * var(--gamut-zcam-j-scale, 1))`;
        const izInvFast = `calc(${iw0Str} * pow(${jEditFast} * .01, ${invN0Str}) + 3.70352e-11)`;
        const s2Fast = `color(from var(--gamut--z-qg0) xyz ${fD65Pq.map((r) => `calc(${dotCss(r, 7)})`).join(' ')})`;
        const s3Fast = `color(from ${s2Fast} ${pqEncBody})`;
        const s46Fast = `color(from ${s3Fast} xyz ${izInvFast} calc(x - y) calc(z - y))`;
        const s78Fast = `color(from ${s46Fast} ${pqDec1Hop})`;
        const fastJOnly = `color(from ${s78Fast} xyz ${coneInvD65Pq.map((r) => `calc(${dotCss(r, 7)})`).join(' ')})`;

        const fullSc0 = declMap.get('--gamut--sc0');
        const fullSc1 = declMap.get('--gamut--sc1');
        const fullSn0 = declMap.get('--gamut--sn0');
        const fullSn1 = declMap.get('--gamut--sn1');
        const fullSn2 = declMap.get('--gamut--sn2');
        const fullV1D = declMap.get('--gamut--v1-d');
        const fullV2D = declMap.get('--gamut--v2-d');
        const fullZiKc = declMap.get('--gamut--zi-kc');
        const fullOut = declMap.get('--gamut-out');

        // Build pure-<number> D65 lazy JCh expression (zero dependency on v1-*/vm0/sn0/sn1!) from fullSc0.
        let jchFastD65 = fullSc0;
        const marker = 'color(from color(from var(--gamut--z-qg0) ';
        const pos = jchFastD65 ? jchFastD65.indexOf(marker) : -1;
        if (pos >= 0) {
          let depth = 0, end = pos;
          for (; end < jchFastD65.length; end++) {
            if (jchFastD65[end] === '(') depth++;
            else if (jchFastD65[end] === ')') {
              depth--;
              if (depth === 0) { end++; break; }
            }
          }
          const fast1Hop = `color(from var(--gamut--z-qg0) xyz ${fD65.map((r) => `calc(${dotCss(r)})`).join(' ')} / 1)`;
          jchFastD65 = (jchFastD65.slice(0, pos) + fast1Hop + jchFastD65.slice(end))
            .replaceAll('var(--gamut--sn0)', fZ(iw0, 7))
            .replaceAll('var(--gamut--v1-n)', fZ(n0, 7))
            .replaceAll('var(--gamut--sn1)', fZ(kc0, 7));
        }

        // Hybrid zero-regression fast-path for `.gamut-zcam`:
        // - All 5 slow registers (`sc0/sc1/sn0/sn1/sn2`) live in `@supports not (if)` / `@supports (if)` directly
        //   so WebKit never parses `transparent` on `sc0`/`sc1` and Firefox skips extra `var()` hops.
        // - `--gamut-out` (`var(--gamut--z-out-s, fastJOnly)`) and `--gamut-zcam-jch` live ONCE on base while
        //   unregistered `--gamut--z-out-s` switches via `if()` so Blink skips tokenizing 1.5 KB of `fullOut`!
        for (const k of ['--gamut--sc0', '--gamut--sc1', '--gamut--sn0', '--gamut--sn1', '--gamut--sn2']) {
          declMap.delete(k);
        }
        const notIfSupports = `@supports not ${IF_SUPPORTS.replace(/^@supports\s*/, '')}`;
        const ffGuardOpaque = (expr) => `color-mix(in xyz, color(xyz calc(0 * var(--gamut--z-slow)) 0 0) 0%, ${expr} 100%)`;
        const ffOutSlow = fullOut.includes('var(--gamut--xyz-out)')
          ? fullOut.replace('var(--gamut--xyz-out)', ffGuardOpaque('var(--gamut--xyz-out)'))
          : `color(from ${fullOut} xyz calc(0 * var(--gamut--z-slow) + x) y z)`;
        declMap.set('--gamut--z-out-s', ffOutSlow);
        declMap.set('--gamut-out', `var(--gamut--z-out-s, ${fastJOnly})`);
        declMap.set('--gamut--z-jch-s', ffGuardOpaque('var(--gamut--sc0)'));
        declMap.set('--gamut-zcam-jch', `var(--gamut--z-jch-s, ${jchFastD65})`);
        const notIfZDecls = [
          `--gamut--sn0: calc(0 * var(--gamut--z-slow) + ${fullSn0})`,
          `--gamut--sn1: calc(0 * var(--gamut--z-slow) + ${fullSn1})`,
          `--gamut--sn2: calc(0 * var(--gamut--z-slow) + ${fullSn2})`,
          `--gamut--sc0: ${ffGuardOpaque(fullSc0)}`,
          ...(fullSc1 ? [`--gamut--sc1: ${ffGuardOpaque(fullSc1)}`] : []),
        ];
        lines.push({
          kind: 'atblock',
          header: notIfSupports,
          items: [{
            kind: 'rule',
            sel: '.gamut-zcam',
            decls: notIfZDecls,
          }],
        });
        const zIfCond = 'style(--gamut--z-slow)';
        const ifZDecls = [
          `--gamut--sn0: if(${zIfCond}: ${fullSn0}; else: initial)`,
          `--gamut--sn1: if(${zIfCond}: ${fullSn1}; else: initial)`,
          `--gamut--sn2: if(${zIfCond}: ${fullSn2}; else: initial)`,
          `--gamut--sc0: if(${zIfCond}: ${fullSc0}; else: initial)`,
          ...(fullSc1 ? [`--gamut--sc1: if(${zIfCond}: ${fullSc1}; else: initial)`] : []),
          `--gamut--z-jch-s: if(${zIfCond}: var(--gamut--sc0); else: initial)`,
          `--gamut--z-out-s: if(${zIfCond}: ${fullOut}; else: initial)`,
        ];
        lines.push({
          kind: 'atblock',
          header: IF_SUPPORTS,
          items: [{
            kind: 'rule',
            sel: '.gamut-zcam',
            decls: ifZDecls,
          }],
        });

        for (const item of lines) {
          if (item.kind === 'raw') {
            if (item.text.startsWith('.gamut-zcam-hunt ')) {
              item.text = '.gamut-zcam-hunt { --gamut-zcam-mode: hunt; --gamut--z-ms: 1; }';
            } else if (item.text.startsWith('.gamut-zcam-absolute ')) {
              item.text = '.gamut-zcam-absolute { --gamut-zcam-mode: absolute; --gamut--z-ms: 1; }';
            }
          }
          if (item.kind !== 'container') continue;
          if (/^style\(--gamut-(?:white|to-white|zcam-mode):/.test(item.cond)) item.decls.push('--gamut--z-ms: 1');
        }
        mainItem.decls = [...declMap.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : 1))
          .map(([k, v]) => `${k}: ${v}`);
      }
    }

    if (partName === 'okhsl-from') {
      lines.push({
        kind: 'atblock',
        header: '@supports (-moz-orient: inline)',
        items: [{
          kind: 'rule',
          sel: '.gamut-okhsl-from:where(.gamut-current)',
          decls: buildFirefoxUnaryOkhslDecls(),
        }],
      });
    }

    // Keep base `--gamut-out` directly on `.gamut-lut-cine` / `.gamut-lut-kodak` so `native-color.mjs`
    // flattens live currentColor expressions cleanly without non-WebKit `@supports` overrides on `--gamut-out`.
    partEntries.push(lines);

    byPart[partName] = {
      ...sched.stats,
      unsafeOps: sched.safety.unsafe.length,
      symbolicSafe: sched.symbolicSafe,
      classBytes: Buffer.byteLength(classOut.css),
      fnBytes: fnOut ? Buffer.byteLength(fnOut.css) : 0,
      maxBarrierDepth: fnOut ? fnOut.maxBarrierDepth : -1,
    };
  }


  // unconditional base `.gamut-hdr-tone` while STILL letting `.gamut-hdr-<m>` modifiers share with each other
  // and `@container` branches share inside `@container ... or ...`! `shipSheet` strips spaces after `(`.
  const noAcrossHoist = (s) => s.replace(/(\b(?:color|color-mix|calc|min|max|clamp|pow|log|exp)\()/g, '$1 ');
  for (const lines of partEntries) {
    for (const item of lines) {
      if (item.kind === 'container' && item.sel === '.gamut-hdr-tone') {
        item.decls = item.decls.map((dec) => {
          const ci = dec.indexOf(':');
          return `${dec.slice(0, ci)}: ${noAcrossHoist(dec.slice(ci + 1).trim())}`;
        });
      }
    }
  }

  // Collect shared base, @supports/@media, & @container declaration owners AFTER all per-part transforms and rel lifting
  for (const lines of partEntries) {
    for (const item of lines) {
      if (item.kind === 'main') {
        for (const dec of item.decls) {
          if (liftableDecl(dec)) {
            let set = baseDeclOwners.get(dec);
            if (!set) baseDeclOwners.set(dec, set = new Set());
            set.add(item.sel);
          }
        }
      } else if (item.kind === 'atblock') {
        for (const sub of item.items) {
          if (sub.kind !== 'rule') continue;
          for (const dec of sub.decls) {
            if (liftableDecl(dec) && !(sub.sel === '.gamut-hdr-tone' && item.header.includes('-apple-system-body'))) {
              const key = `${item.header}\0${dec}`;
              let set = atDeclOwners.get(key);
              if (!set) atDeclOwners.set(key, set = new Set());
              set.add(sub.sel);
            }
          }
        }
      } else if (item.kind === 'container') {
        for (const dec of item.decls) {
          if (liftableDecl(dec)) {
            const key = `${item.cond}\0${dec}`;
            let set = containerDeclOwners.get(key);
            if (!set) containerDeclOwners.set(key, set = new Set());
            set.add(item.sel);
          }
        }
      }
    }
  }

  // Emit shared top-level base declarations grouped by sorted selector set.
  // Move wide-gamut-only OkHSL/OkHSV constants (referenced only inside `@container`, never on base sRGB!)
  // off base `.gamut-okhsl, .gamut-okhsl-from, .gamut-okhsv` into the merged wide-target `@container` rule!
  const okSelKey = '.gamut-okhsl, .gamut-okhsl-from, .gamut-okhsv';
  const okSelSet = new Set(['.gamut-okhsl', '.gamut-okhsl-from', '.gamut-okhsv']);
  const okBaseRefs = new Set();
  const collectVarRefs = (str) => {
    for (const m of str.matchAll(/var\((--gamut--[\w-]+)/g)) okBaseRefs.add(m[1]);
  };
  for (const lines of partEntries) {
    for (const item of lines) {
      if (item.kind === 'main' && okSelSet.has(item.sel)) {
        for (const dec of item.decls) collectVarRefs(dec.slice(dec.indexOf(':') + 1));
      } else if (item.kind === 'atblock') {
        for (const sub of item.items) {
          if (sub.kind === 'rule' && okSelSet.has(sub.sel)) {
            for (const dec of sub.decls) collectVarRefs(dec.slice(dec.indexOf(':') + 1));
          }
        }
      }
    }
  }
  const wideOnlyOkDecls = [];
  const sharedBaseBySel = new Map();
  const liftedBase = new Set();
  for (const [dec, owners] of baseDeclOwners) {
    if (owners.size < 2) continue;
    liftedBase.add(dec);
    const selKey = [...owners].sort().join(', ');
    if (selKey === okSelKey) {
      const prop = dec.slice(0, dec.indexOf(':')).trim();
      if (prop.startsWith('--gamut--') && !okBaseRefs.has(prop)) {
        wideOnlyOkDecls.push(`${dec};`);
        continue;
      }
    }
    let list = sharedBaseBySel.get(selKey);
    if (!list) sharedBaseBySel.set(selKey, list = []);
    list.push(`${dec};`);
  }
  for (const [selKey, decls] of sharedBaseBySel) {
    ruleChunks.push(`${selKey} { ${decls.sort().join(' ')} }`);
  }

  // Collect shared @supports/@media declarations grouped by (header, sorted selector set)
  const atBlocksMerged = new Map(); // header -> string[] of inner rule strings
  const addAtRule = (header, ruleStr) => {
    let list = atBlocksMerged.get(header);
    if (!list) atBlocksMerged.set(header, list = []);
    list.push(ruleStr);
  };
  const sharedAtByHeaderSel = new Map(); // `${header}\0${selKey}` -> decl[]
  const liftedAt = new Set();
  for (const [key, owners] of atDeclOwners) {
    if (owners.size < 2) continue;
    liftedAt.add(key);
    const [header, dec] = key.split('\0');
    const selKey = [...owners].sort().join(', ');
    const gKey = `${header}\0${selKey}`;
    let list = sharedAtByHeaderSel.get(gKey);
    if (!list) sharedAtByHeaderSel.set(gKey, list = []);
    list.push(`${dec};`);
  }
  for (const [gKey, decls] of sharedAtByHeaderSel) {
    const [header, selKey] = gKey.split('\0');
    addAtRule(header, `${selKey} { ${decls.sort().join(' ')} }`);
  }

  // Collect all @container rules grouped by identical condition into ONE @container block per condition
  const containerBlocksMerged = new Map(); // cond -> string[] of inner rule strings
  const addContainerRule = (cond, ruleStr) => {
    let list = containerBlocksMerged.get(cond);
    if (!list) containerBlocksMerged.set(cond, list = []);
    list.push(ruleStr);
  };
  if (wideOnlyOkDecls.length) {
    addContainerRule(
      'style(--gamut-target: a98-rgb) or style(--gamut-target: display-p3) or style(--gamut-target: rec2020)',
      `${okSelKey} { ${wideOnlyOkDecls.sort().join(' ')} }`,
    );
  }
  const sharedContainer = new Map(); // `${cond}\0${selKey}` -> decl[]
  const liftedContainer = new Set();
  for (const [key, owners] of containerDeclOwners) {
    if (owners.size < 2) continue;
    liftedContainer.add(key);
    const [cond, dec] = key.split('\0');
    const selKey = [...owners].sort().join(', ');
    const gKey = `${cond}\0${selKey}`;
    let list = sharedContainer.get(gKey);
    if (!list) sharedContainer.set(gKey, list = []);
    list.push(`${dec};`);
  }

  for (const lines of partEntries) {
    const outLines = [];
    for (const item of lines) {
      if (item.kind === 'raw') {
        outLines.push(item.text);
      } else if (item.kind === 'mod') {
        outLines.push(`${item.sel} { ${item.decls.map((d) => `${d};`).join(' ')} }`);
      } else if (item.kind === 'main') {
        const rem = item.decls.filter((d) => !liftedBase.has(d));
        if (rem.length) outLines.push(`${item.sel} { ${rem.map((d) => `${d};`).join(' ')} }`);
      } else if (item.kind === 'atblock') {
        for (const sub of item.items) {
          if (sub.kind === 'raw') addAtRule(item.header, sub.text);
          else {
            const rem = sub.decls.filter((d) => !(liftedAt.has(`${item.header}\0${d}`) && atDeclOwners.get(`${item.header}\0${d}`)?.has(sub.sel)));
            if (rem.length) addAtRule(item.header, `${sub.sel} { ${rem.map((d) => `${d};`).join(' ')} }`);
          }
        }
      } else if (item.kind === 'container') {
        const rem = item.decls.filter((d) => !liftedContainer.has(`${item.cond}\0${d}`));
        if (rem.length) addContainerRule(item.cond, `${item.sel} { ${rem.map((d) => `${d};`).join(' ')} }`);
      }
    }
    if (outLines.length) ruleChunks.push(outLines.join('\n'));
  }

  // Merge identical heavy declarations across multiple `@container` conditions (e.g. wide-gamut OkHSL/OkHSV cusp)
  // into a single `@container cond1 or cond2 or ...` block!
  const crossCondMap = new Map(); // `${selKey}\0${dec}` -> Set<cond>
  for (const [gKey, decls] of sharedContainer) {
    const [cond, selKey] = gKey.split('\0');
    for (const dec of decls) {
      if (dec.length < 120) continue;
      const ck = `${selKey}\0${dec}`;
      let set = crossCondMap.get(ck);
      if (!set) crossCondMap.set(ck, set = new Set());
      set.add(cond);
    }
  }
  const mergedCrossCond = new Set();
  for (const [ck, conds] of crossCondMap) {
    if (conds.size < 2) continue;
    mergedCrossCond.add(ck);
    const [selKey, dec] = ck.split('\0');
    const condKey = [...conds].sort().join(' or ');
    addContainerRule(condKey, `${selKey} { ${dec} }`);
  }
  for (const [gKey, decls] of sharedContainer) {
    const [cond, selKey] = gKey.split('\0');
    const rem = decls.filter((dec) => !mergedCrossCond.has(`${selKey}\0${dec}`));
    if (rem.length) addContainerRule(cond, `${selKey} { ${rem.sort().join(' ')} }`);
  }
  for (const [header, innerRules] of atBlocksMerged) {
    if (innerRules.length) ruleChunks.push(`${header} {\n  ${innerRules.join('\n  ')}\n}`);
  }
  for (const [cond, innerRules] of containerBlocksMerged) {
    if (innerRules.length) ruleChunks.push(`@container ${cond} { ${innerRules.join(' ')} }`);
  }

  const rootRule = rootDecls.size
    ? `:root { ${[...rootDecls.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}: ${v};`).join(' ')} }`
    : '';

  const classCss = [
    ...[...propMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, rule]) => rule),
    rootRule,
    ...ruleChunks,
  ].filter(Boolean).join('\n');

  const fullFnCss = [pool.emit(), ...fnByPart.values()].filter(Boolean).join('\n');

  const stats = {
    partCount: dags.size,
    fnCount: fnByPart.size,
    propertyCount: propMap.size,
    rawBytes: Buffer.byteLength(classCss),
    br11Bytes: br11(classCss),
    fnRawBytes: Buffer.byteLength(fullFnCss),
    fnBr11Bytes: br11(fullFnCss),
    poolColorDepths: [...pool.colorDepths].sort((a, b) => a - b),
    poolNumDepths: [...pool.numDepths].sort((a, b) => a - b),
    byPart,
  };

  return { classCss, fnByPart, pool, dags, stats };
}
