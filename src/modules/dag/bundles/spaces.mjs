// Typed Color-Math DAG Compiler Bundle: `spaces` (all 22 parts) (`modules/dag/bundles/spaces.mjs`).
//
// Single source of truth for the entire `spaces` bundle of gamutant:
//   - Okhsl / Okhsv (3):       okhsl, okhsv, okhsl-from (4-gamut hardware classifier + --gamut-target ambient)
//   - CMYK (2):                device-cmyk, icc-cmyk (16-primary FOGRA39 Demichel / Yule-Nielsen)
//   - Live 3D LUTs (3):        lut-filmic, lut-cine (+ .gamut-lut-cine-65), lut-kodak (shared 4-vertex tetrahedral)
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
import { Dag } from '../ir.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { OKHSL_GAMUTS } from '../../../okhsl-fit.mjs';
import { M16, ST2084_PQ, JZAZBZ, inv, mmul, mul } from '../../color-constants.mjs';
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
const rat = (d, num, den) => d.raw(`(${num}/${den})`, { kind: 'num', range: [num / den, num / den], jsEval: () => num / den });

function pqEncodeScalar(d, lumExpr, m2 = PQ_M2) {
  const t = d.pow(d.div(d.max(0, lumExpr), 10000), rat(d, 1305, 8192));
  const inner = d.max(0, d.sub(rat(d, 2413, 2392), d.div(rat(d, 6615, 38272), d.add(1, d.mul(rat(d, 299, 16), t)))));
  const expNode = m2 === PQ_M2 ? rat(d, 2523, 32) : m2 === ZCAM_RHO ? rat(d, 42891, 320) : d.num(m2, 9);
  return d.pow(inner, expNode);
}

function pqEncodeXyz(d, srcColor, m2 = PQ_M2, alpha = 1) {
  return d.rel(srcColor, 'xyz-d65', ['x', 'y', 'z'].map((c) => pqEncodeScalar(d, d.ch(c), m2)), alpha);
}

// Unified SMPTE ST 2084 / Jzazbz / ZCAM PQ EOTF in xyz-d65 (returns media-white-relative luminance = nits / yw).
// Uses u = sign(N)*|N|^(invM2) - 1 to avoid float32 cancellation near 10,000 nits.
function pqDecodeXyz(d, srcColor, { invM2 = PQ_INV_M2, signed = false, yw = 203, alpha = 'alpha' } = {}) {
  const invM2Num = invM2 === PQ_INV_M2 ? rat(d, 32, 2523) : invM2 === ZCAM_INV_RHO ? rat(d, 320, 42891) : d.num(invM2, 10);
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
  const scale = typeof yw === 'number' ? d.num(10000 / yw, 8) : d.div(10000, yw);
  const invM1 = rat(d, 8192, 1305);
  const s3 = d.rel(s2, 'xyz-d65', ['x', 'y', 'z'].map((c) => {
    const ch = d.ch(c);
    return d.mul(d.sign(ch), d.pow(d.max(1e-30, d.abs(ch)), invM1));
  }), alpha);
  return d.rel(s3, 'xyz-d65', ['x', 'y', 'z'].map((c) => d.mul(d.ch(c), scale)), alpha);
}

// Alpha=1 log-space RGB scalar multiplier (0 Firefox uint8 alpha quantization).
function scaleByLogRgb(d, srcColor, logGainColor, gainCh = 'r') {
  const lg = d.rel(srcColor, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.log(d.max(1e-30, d.ch(c)))), 1);
  const gl = d.rel(logGainColor, 'srgb-linear', [gainCh, gainCh, gainCh], 1);
  return d.rel(d.mix('srgb-linear', lg, gl), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.exp(d.mul(2, d.ch(c)))), 1);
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
  const eOut = d.mul(d.add(d.min('x', 'y'), d.mul(d.div(d.sub(1, 'y'), 3), d.sub(1, d.mul(omT, omT, omT)))), 'z');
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
const OK_K2_UNI = [1.36, 0, -1.15, -0.5, 0];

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
function okGamutConst(d, getter, minSf = 6) {
  const vS = getter(OK_GAMUT_DATA.srgb);
  const branches = [];
  for (const id of ['display-p3', 'rec2020', 'a98-rgb']) {
    const v = getter(OK_GAMUT_DATA[id]);
    if (Math.abs(v - vS) > 1e-12) {
      branches.push({ cond: { kind: 'style', prop: '--gamut-target', value: id }, value: d.num(v, minSf) });
    }
  }
  return branches.length ? d.select(branches, d.num(vS, minSf)) : d.num(vS, minSf);
}

const okToeInv = (d, x) =>
  d.div(d.mul(x, d.add(x, d.num(0.206, 4))), d.max(1e-30, d.add(d.mul(d.num(1.170874, 6), x), d.num(0.0351262, 6))));

function okPolyExpr(d, k, a, b) {
  const c0 = typeof k[0] === 'number' ? d.num(k[0], 4) : k[0];
  const c1 = typeof k[1] === 'number' ? d.num(k[1], 4) : k[1];
  const c2 = typeof k[2] === 'number' ? d.num(k[2], 4) : k[2];
  const c3 = typeof k[3] === 'number' ? d.num(k[3], 4) : k[3];
  const c4 = typeof k[4] === 'number' ? d.num(k[4], 4) : k[4];
  return d.add(c0, d.mul(a, d.add(c1, d.mul(c3, a), d.mul(c4, b))), d.mul(c2, b));
}

// Single-gamut qmax(lmsCol) -> max_i(RGB_i · [64*l^3, a^3, b^3], 0) / 64 in oklab.l (or chosen lane).
function okQmaxCol(d, lmsCol, lane = 0) {
  const l3 = d.mul(64, 'l', 'l', 'l');
  const a3 = d.mul('a', 'a', 'a');
  const b3 = d.mul('b', 'b', 'b');
  const rowDot = (i) => {
    const c1 = okGamutConst(d, (g) => g.rgb[i][1], 6);
    const c2 = okGamutConst(d, (g) => g.rgb[i][2], 6);
    return d.add(d.mul(d.sub(1, d.add(c1, c2)), l3), d.mul(c1, a3), d.mul(c2, b3));
  };
  const qm = d.div(d.max(rowDot(0), rowDot(1), rowDot(2), 0), 64);
  return d.rel(lmsCol, 'oklab', [lane === 0 ? qm : null, lane === 1 ? qm : null, lane === 2 ? qm : null], lane === 0 ? 1 : null);
}

// Decode unit hue vector (0, cos h, sin h) from <number> or <angle> hue input via oklch(0.5 1 h).
function buildOkHueCb(d, hueInputName, slots) {
  const cbSlot = slots.color();
  const hIn = d.input(hueInputName, { kind: 'num', defaultVal: 0 });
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
function buildOkCusp(d, cb, slots) {
  const K = d.rel(cb, 'oklab', [
    d.add(0.5, d.mul(d.num(OK_AB[0][0], 6), 'a'), d.mul(d.num(OK_AB[0][1], 6), 'b')),
    d.add(d.mul(d.num(OK_AB[1][0], 6), 'a'), d.mul(d.num(OK_AB[1][1], 6), 'b')),
    d.add(d.mul(d.num(OK_AB[2][0], 6), 'a'), d.mul(d.num(OK_AB[2][1], 6), 'b')),
  ], 1);

  // Branch selection + initial polynomial S0 + active RGB row weights (S0/4, w1, w2)
  const rt0 = d.add(0.4, d.mul(0.1, okGamutConst(d, (g) => g.rt[0][0], 5), 'a'), d.mul(0.1, okGamutConst(d, (g) => g.rt[0][1], 5), 'b'));
  const rt1 = d.add(0.4, d.mul(0.1, okGamutConst(d, (g) => g.rt[1][0], 5), 'a'), d.mul(0.1, okGamutConst(d, (g) => g.rt[1][1], 5), 'b'));
  const R0 = d.pos(d.sub(rt0, d.num(0.50001, 6)));
  const G0 = d.clamp(0, d.sub(d.sign(d.sub(rt1, d.num(0.49999, 6))), d.sign(d.sub(rt0, d.num(0.50001, 6)))), 1);
  // Encode active branch in l: 0 = blue, 0.25 = red, 0.75 = green (all in [0, 1]) while carrying (a, b)
  const sr1 = d.rel(cb, 'oklab', [d.add(d.mul(0.25, R0), d.mul(0.75, G0)), 'a', 'b'], 1);
  const R = d.mul(d.pos(d.sub(0.5, 'l')), d.pos(d.sub('l', 0.1)));
  const G = d.pos(d.sub('l', 0.5));
  const B = d.pos(d.sub(0.1, 'l'));
  const k0C = [0, 1, 2, 3, 4].map((j) => okGamutConst(d, (g) => g.k0[j], 4));
  const p0 = okPolyExpr(d, k0C, d.ch('a'), d.ch('b'));
  const p1 = okPolyExpr(d, OK_K1_UNI, d.ch('a'), d.ch('b'));
  const p2 = okPolyExpr(d, OK_K2_UNI, d.ch('a'), d.ch('b'));
  const s0Scale = okGamutConst(d, (g) => g.s0, 4);
  const sScale = okGamutConst(d, (g) => g.s, 4);
  const S0 = d.add(d.mul(R, s0Scale, p0), d.mul(sScale, d.add(d.mul(G, p1), d.mul(B, p2))));
  const sr2 = d.rel(sr1, 'oklab', ['l', d.div(S0, 4), 0], 1);
  const wPick = (j) => d.add(
    d.mul(R, okGamutConst(d, (g) => g.rgb[0][j], 6)),
    d.mul(G, okGamutConst(d, (g) => g.rgb[1][j], 6)),
    d.mul(B, okGamutConst(d, (g) => g.rgb[2][j], 6)),
  );
  const sr = d.pin(d.rel(sr2, 'oklab', ['a', wPick(1), wPick(2)], 1), { name: slots.color(), reason: 'ok-sr' });

  // 1-step Halley refinement over the 3 LMS channels
  const mk = (i) => {
    const kE = i === 0 ? d.sub('l', 0.5) : d.ch(i === 1 ? 'a' : 'b');
    const wE = i === 0 ? d.sub(1, d.add('a', 'b')) : d.ch(i === 1 ? 'a' : 'b');
    const g = d.mix('oklab', d.rel(sr, 'oklab', ['l', null, wE], 1), d.rel(K, 'oklab', [null, kE, null], null));
    const ms1 = d.rel(g, 'oklab', [d.div(d.add(1, d.mul(4, 'l', 'a')), 4), 'a', 'b'], 1);
    return d.rel(ms1, 'oklab', [
      d.add(0.5, d.mul(2, 'b', 'l', 'l', 'l')),
      d.mul('b', 'a', 16, 'l', 'l'),
      d.mul('b', 'a', 'a', 4, 'l'),
    ], 1);
  };
  const mF = d.mix('oklab', d.mix('oklab', mk(0), mk(1)), mk(2), { pB: d.num(1 / 3, 6) });
  const f3 = d.sub(d.mul(32, 'l'), 16);
  const hDen = d.max(1e-30, d.sub(d.mul(3, 'a', 'a'), d.mul(f3, 'b')));
  const mD = d.rel(mF, 'oklab', [null, d.div(d.mul(f3, 'a'), hDen), null], null);
  const mxS = d.mix('oklab', d.rel(sr, 'oklab', [null, null, d.mul(4, 'l')], 1), mD);
  // Lock S to f64 (S = C/L can exceed 1, so it must NEVER be quantized into a <color> barrier!)
  const Scol = d.lockF64(d.rel(mxS, 'oklab', [d.sub('b', 'a'), null, null], null), 'ok-S-unclamped');

  // Recover cusp (Lc, Cc) from Lc = (64 * qmax)^(-1/3), Cc = Lc * S
  const gCusp = d.mix('oklab', d.rel(Scol, 'oklab', ['l', null, null], 1), d.rel(cb, 'oklab', [null, 'a', 'b'], null));
  const lmsCusp = d.rel(gCusp, 'oklab', [
    d.div(d.add(1, d.mul('l', d.add(d.mul(d.num(OK_AB[0][0], 6), 'a'), d.mul(d.num(OK_AB[0][1], 6), 'b')))), 4),
    d.add(1, d.mul('l', d.add(d.mul(d.num(OK_AB[1][0], 6), 'a'), d.mul(d.num(OK_AB[1][1], 6), 'b')))),
    d.add(1, d.mul('l', d.add(d.mul(d.num(OK_AB[2][0], 6), 'a'), d.mul(d.num(OK_AB[2][1], 6), 'b')))),
  ], 1);
  const qmCol = okQmaxCol(d, lmsCusp, 0);
  const lcOnly = d.rel(qmCol, 'oklab', [d.pow(d.max(1e-30, d.mul(64, 'l')), d.num(-1 / 3, 7)), null, null], 1);
  const cusp = d.pin(
    d.rel(d.mix('oklab', lcOnly, d.rel(Scol, 'oklab', [null, 'l', null], null)), 'oklab', ['l', d.mul('l', 'a'), 0], 1),
    { name: slots.color(), reason: 'ok-cusp' },
  );
  return { K, cusp };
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

function buildOkGetCs(d, lSrc, cb, cusp, midCol, slots, tag) {
  const cuspLa = d.rel(cusp, 'oklab', ['l', 'a', null], 1);
  const pa0 = d.rel(
    d.mix('oklab', cuspLa, d.rel(lSrc, 'oklab', [null, null, 'l'], null)),
    'oklab',
    [d.clamp(1e-6, 'b', 0.999999), 'l', 'a'],
    1,
  );
  const pa = d.pin(
    d.rel(pa0, 'oklab', ['l', d.div(d.mul('b', d.sub('l', 1)), d.min(-1e-30, d.sub('a', 1))), 0], 1),
    { name: slots.color(), reason: `ok-${tag}a` },
  );

  // pv = (0.5 + 0.25*t0*kl, t0*km, t0*ks)
  const tkMix = d.mix('oklab', d.rel(pa, 'oklab', ['a', null, null], 1), d.rel(cb, 'oklab', [null, 'a', 'b'], null));
  const pv = d.pin(d.rel(tkMix, 'oklab', [
    d.add(0.5, d.mul(0.25, 'l', d.add(d.mul(d.num(OK_AB[0][0], 6), 'a'), d.mul(d.num(OK_AB[0][1], 6), 'b')))),
    d.mul('l', d.add(d.mul(d.num(OK_AB[1][0], 6), 'a'), d.mul(d.num(OK_AB[1][1], 6), 'b'))),
    d.mul('l', d.add(d.mul(d.num(OK_AB[2][0], 6), 'a'), d.mul(d.num(OK_AB[2][1], 6), 'b'))),
  ], 1), { name: slots.color(), reason: `ok-${tag}v` });

  // pb = (Ctri, C0, lower-branch sentinel)
  const pbMix = d.mix('oklab', cuspLa, d.rel(pa, 'oklab', [null, null, 'l'], null));
  const lSafe = d.max(1e-30, d.ch('l'));
  const omlSafe = d.max(1e-30, d.sub(1, 'l'));
  const pb = d.pin(d.rel(pbMix, 'oklab', [
    d.min(d.div(d.mul('b', 'a'), lSafe), d.div(d.mul(d.sub(1, 'b'), 'a'), omlSafe)),
    d.div(d.mul(0.8, 'b', d.sub(1, 'b')), d.max(1e-30, d.hypot('b', d.mul(2, d.sub(1, 'b'))))),
    d.add(d.div(d.mul('a', 'b'), lSafe), d.mul(d.min(0, d.sign(d.sub('l', 'b'))), 10)),
  ], 1), { name: slots.color(), reason: `ok-${tag}b` });

  // 2-eval parallel quadratic upper-edge solver at C = t0 (50%) and C = 1.25*t0 (4/9 mix)
  const lg = d.rel(pa, 'oklab', [d.add(0.5, d.mul(0.25, 'l')), 'l', 'l'], 1);
  const ml = (src) => d.rel(src, 'oklab', [d.sub(d.mul(2, 'l'), 1), d.mul(2, 'a'), d.mul(2, 'b')], 1);
  const y1 = okQmaxCol(d, ml(d.mix('oklab', pv, lg)), 0);
  const y2 = okQmaxCol(d, ml(d.mix('oklab', pv, lg, { pB: d.num(4 / 9, 6) })), 1);
  const yMix = d.mix('oklab', d.mix('oklab', y1, y2), d.rel(pa, 'oklab', [null, null, 'l'], null));
  const b3 = d.mul('b', 'b', 'b');
  const mq1 = d.rel(yMix, 'oklab', [
    d.mul(d.sub(1, b3), d.num(5 / 64, 6)),
    d.sub(d.mul(25, 'l'), d.add(d.mul(d.num(729 / 32, 6), 'a'), d.mul(d.num(9 / 64, 6), b3))),
    d.add(d.sub(d.mul(d.num(729 / 32, 6), 'a'), d.mul(20, 'l')), d.mul(b3, d.num(1 / 16, 6))),
  ], 1);
  const mq2 = d.rel(mq1, 'oklab', [
    null,
    d.div(d.mul(2, 'l'), d.max(1e-30, d.add('a', d.sqrt(d.max(0, d.add(d.mul('a', 'a'), d.mul(4, 'b', 'l'))))))),
    null,
  ], 1);
  const pn = d.rel(d.mix('oklab', mq2, d.rel(pa, 'oklab', [null, null, 'a'], null)), 'oklab', [d.mul('b', 'a'), null, null], null);

  // Cancellation-free branch select: Cmax in l, Ctri in a
  const pc = d.rel(
    d.mix('oklab', pn, d.rel(pb, 'oklab', [null, 'l', 'b'], null)),
    'oklab',
    [d.add(d.mul(d.pos(d.neg('b')), 'l'), d.mul(d.pos('b'), 'b')), 'a', null],
    1,
  );
  // ps = (0, 0, Cmid_base)
  const ps0 = d.rel(d.mix('oklab', midCol, d.rel(pa, 'oklab', [null, null, 'l'], null)), 'oklab', [d.mul('b', 'l'), d.mul(d.sub(1, 'b'), 'a'), 0], 1);
  const ps = d.rel(ps0, 'oklab', [null, null, d.div(d.mul('l', 'a'), d.max(1e-30, d.sqrt(d.hypot(d.mul('l', 'l'), d.mul('a', 'a')))))], null);
  const pmPre = d.rel(d.mix('oklab', pc, ps), 'oklab', [d.mul(0.9, d.div('l', d.max(1e-30, 'a')), 'b'), 'l', null], 1);
  return d.pin(
    d.mix('oklab', pmPre, d.rel(pb, 'oklab', [null, null, 'a'], null)),
    { name: slots.color(), reason: `ok-${tag}m` },
  );
}

// Shared Okhsl chroma interpolation + alpha-preserving pole-safe output stage.
function buildOkhslOut(d, tgt, qm, cb, alphaSrc) {
  const c1In = d.mix('oklab', d.rel(qm, 'oklab', ['l', 'b', null], null), d.rel(tgt, 'oklab', [null, null, 'a'], null));
  const c1 = d.rel(c1In, 'oklab', [
    d.clamp(0, 'b', 1),
    d.div(d.mul('b', 'a'), d.max(1e-30, d.sub(1, d.mul(d.sub(1.25, d.div('a', d.max(1e-30, 'l'))), 'b')))),
    d.div(d.mul(3.2, d.sub(1, 'b'), 'a'), d.max(1e-30, d.mul(d.sub('b', 0.8), 'l', 'l'))),
  ], 1);
  const c2In = d.mix('oklab', d.rel(qm, 'oklab', ['l', 'a', null], 1), d.rel(c1, 'oklab', [null, null, 'b'], null));
  const c2 = d.rel(c2In, 'oklab', [null, null, d.add('l', d.div(1, d.max(1e-30, d.add('b', d.div(1, d.max(1e-30, d.sub('a', 'l')))))))], null);
  const C = d.rel(
    d.mix('oklab', d.rel(c1, 'oklab', ['l', 'a', null], 1), c2),
    'oklab',
    [d.add('b', d.mul(d.pos(d.sub(0.8, 'l')), d.sub('a', 'b'))), null, null],
    null,
  );
  const abColor = d.rel(d.mix('oklab', d.rel(cb, 'oklab', [null, 'a', 'b'], 1), C), 'oklab', [null, d.mul('l', 'a'), d.mul('l', 'b')], null);
  const labNoAlpha = d.mix('oklab', d.rel(tgt, 'oklab', ['l', null, null], null), abColor);
  const poleScale = d.min(1, d.mul(1e6, 'l'), d.mul(1e6, d.sub(1, 'l')));
  const labClamped = d.rel(labNoAlpha, 'oklab', ['l', d.mul('a', poleScale), d.mul('b', poleScale)], null);
  return alphaSrc ? d.keepAlpha(labClamped, alphaSrc, { space: 'oklab' }) : d.rel(labClamped, 'oklab', ['l', 'a', 'b'], 1);
}

function buildOkhslDag() {
  const d = new Dag('okhsl');
  const slots = slotAlloc();
  const cb = buildOkHueCb(d, '--gamut-okhsl-h', slots);
  const sIn = d.input('--gamut-okhsl-s', { kind: 'num', defaultVal: 0 });
  const lIn = d.input('--gamut-okhsl-l', { kind: 'num', defaultVal: 0.5 });
  const sn = d.pin(d.add(sIn, 0), { name: slots.num(), initial: '0', reason: 'fl5-okhsl-s' });
  const ln = d.pin(d.add(lIn, 0), { name: slots.num(), initial: '0', reason: 'fl5-okhsl-l' });
  const { cusp } = buildOkCusp(d, cb, slots);
  const mid = buildOkMid(d, cb);
  const lCl = d.clamp(0, ln, 1);
  const tgt = d.pin(
    d.color('oklab', [okToeInv(d, lCl), d.mul(sn, d.pos(d.mul(ln, d.sub(1, ln)))), 0], 1),
    { name: slots.color(), reason: 'ok-tgt' },
  );
  const qm = buildOkGetCs(d, tgt, cb, cusp, mid, slots, 'q');
  d.output('--gamut-out', buildOkhslOut(d, tgt, qm, cb, null));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 11 },
    clsOpts: { selector: '.gamut-okhsl', prefix: '--gamut--o-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-okhsl', args: ['--gamut-okhsl-h', '--gamut-okhsl-s', '--gamut-okhsl-l'], fallback: 'transparent' },
  };
}

function buildOkhsvDag() {
  const d = new Dag('okhsv');
  const slots = slotAlloc();
  const cb = buildOkHueCb(d, '--gamut-okhsv-h', slots);
  const s = d.pin(d.clamp(0, d.input('--gamut-okhsv-s', { kind: 'num', defaultVal: 0 }), 1), { name: slots.num(), initial: '0', reason: 'fl5-okhsv-s' });
  const v = d.pin(d.clamp(0, d.input('--gamut-okhsv-v', { kind: 'num', defaultVal: 1 }), 1), { name: slots.num(), initial: '0', reason: 'fl5-okhsv-v' });
  const { cusp } = buildOkCusp(d, cb, slots);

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
  const p = d.pin(d.rel(p2, 'oklab', ['l', 'a', okToeInv(d, d.ch('l'))], 1), { name: slots.color(), reason: 'okv-p' });

  // scaleL = (64 * qmax(Lvt, Cvt)) ^ (-1/3)
  const tkMix = d.mix('oklab', d.rel(p, 'oklab', [d.div(d.mul('a', 'b'), d.max(1e-30, 'l')), null, null], 1), d.rel(cb, 'oklab', [null, 'a', 'b'], null));
  const tk = d.rel(tkMix, 'oklab', [
    d.add(0.5, d.mul(0.25, 'l', d.add(d.mul(d.num(OK_AB[0][0], 6), 'a'), d.mul(d.num(OK_AB[0][1], 6), 'b')))),
    d.mul('l', d.add(d.mul(d.num(OK_AB[1][0], 6), 'a'), d.mul(d.num(OK_AB[1][1], 6), 'b'))),
    d.mul('l', d.add(d.mul(d.num(OK_AB[2][0], 6), 'a'), d.mul(d.num(OK_AB[2][1], 6), 'b'))),
  ], 1);
  const lv = d.rel(p, 'oklab', [d.add(0.5, d.mul(0.25, 'b')), 'b', 'b'], 1);
  const qLms = d.rel(d.mix('oklab', tk, lv), 'oklab', [d.sub(d.mul(2, 'l'), 1), d.mul(2, 'a'), d.mul(2, 'b')], 1);
  const scCol = d.rel(okQmaxCol(d, qLms, 0), 'oklab', [null, null, d.pow(d.max(1e-30, d.mul(64, 'l')), d.num(-1 / 3, 7))], null);

  const q1 = d.rel(d.mix('oklab', d.rel(p, 'oklab', ['l', 'a', null], 1), scCol), 'oklab', [d.mul(v, 'l'), d.div('a', d.max(1e-30, 'l')), 'b'], 1);
  const q2 = d.rel(q1, 'oklab', [okToeInv(d, d.ch('l')), 'a', 'b'], 1);
  const q = d.pin(d.rel(q2, 'oklab', [d.mul('l', 'b'), d.mul('a', 'l', 'b'), 0], 1), { name: slots.color(), reason: 'okv-q' });
  const abMix = d.mix('oklab', d.rel(cb, 'oklab', [null, 'a', 'b'], 1), d.rel(q, 'oklab', ['a', null, null], null));
  const out = d.mix('oklab', d.rel(q, 'oklab', ['l', null, null], 1), d.rel(abMix, 'oklab', [null, d.mul('l', 'a'), d.mul('l', 'b')], null));
  d.output('--gamut-out', out);
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 8 },
    clsOpts: { selector: '.gamut-okhsv', prefix: '--gamut--o-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-okhsv', args: ['--gamut-okhsv-h', '--gamut-okhsv-s', '--gamut-okhsv-v'], fallback: 'transparent' },
  };
}

function buildOkhslFromDag({ forFn = false } = {}) {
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
  const inSafe = forFn
    ? d.rel(srcIn, 'srgb-linear', ['r', 'g', 'b'], 'alpha')
    : d.pin(
        d.rel(d.guardNoneHue(srcIn, { preserveAlpha: true, preserveHdr: true }), 'srgb-linear', ['r', 'g', 'b'], 'alpha'),
        { name: '--gamut--sc13', reason: 'webkit-guard-cache' },
      );

  // Optional --gamut-okhsl-l and --gamut-okhsl-s via unbounded oklab(0.5 a b) sentinel mix:
  // Handles unset (-999 -> -549.5), CSS `none` (carried -> -100), and valid numbers (0.5*v - 50 > -60)
  // identically across Chrome/WebKit/Firefox classes, Chrome @function (0 IACVT!), and evalDag — with 0 <number> barriers!
  const lRaw = d.input('--gamut-okhsl-l', { kind: 'num', defaultVal: -999 });
  const sRaw = d.input('--gamut-okhsl-s', { kind: 'num', defaultVal: -999 });
  const lsMix = d.mix('oklab', d.color('oklab', [0.5, lRaw, sRaw], 1), d.color('oklab', [0.5, -100, -100], 1));

  // Extract (C, cos h, sin h) from inSafe
  const c0 = d.rel(inSafe, 'oklab', [d.hypot('a', 'b'), 'a', 'b'], 1);
  const nonGrey = d.ge0(d.sub('l', 1e-4));
  const cb = d.pin(d.rel(c0, 'oklab', [
    'l',
    d.add(d.mul(nonGrey, d.sub(d.div('a', d.max('l', 1e-30)), 1)), 1),
    d.mul(nonGrey, d.div('b', d.max('l', 1e-30))),
  ], 1), { name: slots.color(), reason: 'ok-cb' });

  const { cusp } = buildOkCusp(d, cb, slots);
  const mid = d.pin(buildOkMid(d, cb), { name: '--gamut--sc14', reason: 'ok-mid' });
  // Put pm on high slots (--gamut--sc8..sc11) so tgt & qm keep the exact same barrier slots (--gamut--sc3..sc7)
  // as .gamut-okhsl, allowing css-linker to merge the shared cusp + getCs + output declarations across both parts!
  let pIdx = 8;
  const pSlots = { color: () => `--gamut--sc${pIdx++}`, num: slots.num };
  const pm = buildOkGetCs(d, inSafe, cb, cusp, mid, pSlots, 'p');

  // Invert chroma -> own saturation s
  const saIn = d.mix('oklab', d.rel(cb, 'oklab', ['l', null, null], null), d.rel(pm, 'oklab', [null, 'l', 'b'], null));
  const sa = d.rel(saIn, 'oklab', [
    d.clamp(0, d.div(d.mul(nonGrey, 'l'), d.max(1e-30, d.add('b', d.mul(d.sub(1.25, d.div('b', d.max(1e-30, 'a'))), 'l')))), 1),
    d.sub(d.mul(nonGrey, d.add(d.sub('l', 'a'), 1)), 1),
    d.div(d.mul(0.3125, 'a', 'a'), d.max(1e-30, 'b')),
  ], 1);
  const sMix = d.mix('oklab', d.rel(sa, 'oklab', [null, 'a', 'b'], 1), d.rel(pm, 'oklab', [d.sub('a', 'l'), null, null], null));
  const sh = d.rel(sMix, 'oklab', [
    null,
    'a',
    d.add(0.8, d.div(0.2, d.max(1e-30, d.add(1, d.sub(d.div('b', d.max(1e-30, 'a')), d.div('b', d.max(1e-30, 'l'))))))),
  ], 1);
  const sOwn = d.rel(
    d.mix('oklab', sh, d.rel(sa, 'oklab', ['l', null, null], null)),
    'oklab',
    [null, d.add('l', d.mul(d.ge0('a'), d.sub('b', 'l'))), null],
    null,
  );

  // Target (L_new, s_new) skipping toe(L) round-trip when --gamut-okhsl-l is omitted or `none`
  const lComb = d.mix('oklab', d.rel(inSafe, 'oklab', ['l', null, null], null), d.rel(lsMix, 'oklab', [null, 'a', 'b'], 1));
  const lNew = okToeInv(d, d.clamp(0, d.add(d.mul(2, 'a'), 100), 1));
  const lNode = d.rel(lComb, 'oklab', [d.add('l', d.mul(d.pos(d.add('a', 60)), d.sub(lNew, 'l'))), null, 'b'], 1);
  const sNew = d.clamp(-2, d.add(d.mul(2, 'b'), 100), 4);
  const sVal = d.add('a', d.mul(d.pos(d.add('b', 60)), d.sub(sNew, 'a')));
  const tgt = d.pin(
    d.rel(d.mix('oklab', lNode, sOwn), 'oklab', ['l', d.mul(sVal, d.pos(d.sub(d.min('l', d.sub(1, 'l')), 1e-4))), 0], 1),
    { name: slots.color(), reason: 'ok-tgt' },
  );

  const qm = buildOkGetCs(d, tgt, cb, cusp, mid, slots, 'q');
  d.output('--gamut-out', buildOkhslOut(d, tgt, qm, cb, srcIn));

  return {
    dag: d,
    // Multi-stage cusp + 2x getCs solver: bounded concrete tokens (< 48K); currentColor uses .gamut-current gate as in 0.1.5.
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 16 },
    clsOpts: {
      selector: '.gamut-okhsl-from',
      prefix: '--gamut--o-',
      styleSelectMode: 'container-only',
      publicRegisters: [PUB_OUT_REG],
      extraRegisters: [
        { name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--cc', syntax: '<color>', inherits: false, initial: 'transparent' },
      ],
      extraRules: [
        '@supports (color: if(style(--a: b): red)) {\n  .gamut-okhsl-from { --gamut--ok-sd: if(style(--gamut-in: currentcolor) or style(--gamut-in: currentColor): transparent; else: var(--gamut-in, black)); }\n}',
        '@supports not (-moz-orient: inline) {\n  .gamut-okhsl-from.gamut-current { animation: gamut-current-in 1s linear paused; --gamut--ok-sd: var(--gamut--res); }\n  :where(.gamut-okhsl-from.gamut-current) { color: inherit; }\n}',
        '@keyframes gamut-current-in { from { --gamut--res: var(--gamut-in, oklch(var(--gamut-l, .5) var(--gamut-c, 0) var(--gamut-h, 0))); --gamut--cc: currentcolor; } to { --gamut--res: oklch(0 0 0); --gamut--cc: currentcolor; } }',
      ],
    },
    fnDag: forFn ? null : buildOkhslFromDag({ forFn: true }).dag,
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

function buildIccCmykDag() {
  const d = new Dag('icc-cmyk');
  const slots = slotAlloc();
  const chs = ['c', 'm', 'y', 'k'];
  const eff = chs.map((x) => {
    const u = d.pin(d.clamp(0, d.input(`--gamut-cmyk-${x}`, { kind: 'num', defaultVal: 0 }), 1), { name: slots.num(), initial: '0', reason: `fl5-cmyk-${x}` });
    return d.mul(u, d.sub(1 + PRESS_TVI, d.mul(PRESS_TVI, u)));
  });
  const a = d.clamp(0, d.input('--gamut-cmyk-alpha', { kind: 'num', defaultVal: 1 }), 1);

  // Depth-4 SIMD color-mix() multilinear interpolation over 16 opaque srgb-linear Neugebauer primaries
  let layer = FOGRA39_YN.map((rgb) => d.color('srgb-linear', rgb.map((v) => d.num(v, 5)), 1));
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
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 4 },
    clsOpts: { selector: '.gamut-icc-cmyk', prefix: '--gamut--icc-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-icc-cmyk', args: ['c', 'm', 'y', 'k', 'alpha'].map((x) => `--gamut-cmyk-${x}`), fallback: 'transparent' },
  };
}

// ============================================================================
// Group 3: Live 3D LUTs (`lut-filmic`, `lut-cine`, `lut-kodak`)
// ============================================================================

// Shared 0-@property Kasson/Sakamoto 4-vertex tetrahedral lookup combinator.
function buildLiveTetraLutDag(name, prefix, evalVertexFn, { has65 = false } = {}) {
  const d = new Dag(name);
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: false, preserveHdr: false });
  const n = has65
    ? d.input('--gamut--lt-n', { kind: 'num', defaultVal: 16, range: [1, 128] })
    : d.num(16);

  if (has65) {
    d.addModifier('.gamut-lut-cine-65', [{ name: '--gamut--lt-n', node: d.num(64) }]);
  }

  const c0 = d.rel(inSafe, 'srgb', ['r', 'g', 'b'].map((c) => d.clamp(0, d.mul(d.ch(c), n), d.sub(n, d.num(1e-4, 4)))), 1);
  const fr = d.mod('r', 1), fg = d.mod('g', 1), fb = d.mod('b', 1);
  const hi = d.max(fr, fg, fb);
  const lo = d.min(fr, fg, fb);
  const md = d.sub(d.add(fr, fg, fb), d.add(hi, lo));

  const v0 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.roundDown(d.ch(c), 1), n)), d.sub(1, hi));
  const v1 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.add(d.roundDown(d.ch(c), 1), d.sub(1, d.sign(d.sub(hi, d.mod(d.ch(c), 1))))), n)), d.sub(hi, md));
  const v2 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.add(d.roundDown(d.ch(c), 1), d.sign(d.sub(d.mod(d.ch(c), 1), lo))), n)), d.sub(md, lo));
  const v3 = d.rel(c0, 'srgb', ['r', 'g', 'b'].map((c) => d.div(d.add(d.roundDown(d.ch(c), 1), 1), n)), lo);

  const [e0, e1, e2, e3] = [v0, v1, v2, v3].map((vk) => evalVertexFn(d, vk));
  const sum = d.mix('srgb', d.mix('srgb', e0, e1), d.mix('srgb', e2, e3));
  const out = d.rel(sum, 'srgb', ['r', 'g', 'b'].map((c) => d.mul(4, d.ch(c))), 1);
  d.output('--gamut-out', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
    clsOpts: { selector: has65 ? `.gamut-${name}, .gamut-lut-cine-65` : `.gamut-${name}`, prefix, publicRegisters: [PUB_OUT_REG] },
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
  return buildLiveTetraLutDag('lut-cine', '--gamut--l-', (d, vk) => {
    const cl = d.add(d.mul(d.num(0.2126, 4), 'r'), d.mul(d.num(0.7152, 4), 'g'), d.mul(d.num(0.0722, 4), 'b'));
    const oml = d.sub(1, cl);
    const cq = d.mul(oml, oml);
    return d.rel(vk, 'srgb', [
      d.mul('alpha', d.min(1, d.add(d.mul('r', d.add(d.num(0.92, 3), d.mul(cl, d.sub(d.num(0.32, 3), d.mul(d.num(0.02, 2), cl))))), d.mul(d.num(0.05, 2), cl, cl)))),
      d.mul('alpha', d.min(1, d.add(d.mul(d.num(1.02, 3), 'g'), d.mul(d.add(d.mul(d.num(0.04, 2), 'g'), d.num(0.03, 2)), cq)))),
      d.mul('alpha', d.min(1, d.add(d.mul('b', d.add(d.num(1.16, 3), d.mul(cl, d.sub(d.mul(d.num(0.1, 2), cl), d.num(0.44, 3))))), d.mul(d.num(0.08, 2), cq)))),
    ], 1);
  }, { has65: true });
}

function buildLutKodakDag() {
  return buildLiveTetraLutDag('lut-kodak', '--gamut--l-', (d, vk) => {
    const sc = (c) => d.mul(c, d.add(d.num(0.15, 3), d.mul(d.num(0.85, 3), c, d.sub(3, d.mul(2, c)))));
    const sr = sc(d.ch('r')), sg = sc(d.ch('g')), sb = sc(d.ch('b'));
    const kl = d.add(d.mul(d.num(0.299, 3), 'r'), d.mul(d.num(0.587, 3), 'g'), d.mul(d.num(0.114, 3), 'b'));
    const omkl = d.sub(1, kl);
    return d.rel(vk, 'srgb', [
      d.mul('alpha', d.clamp(0, d.add(d.mul(0.94, sr), d.mul(0.08, sg), d.mul(-0.02, sb), d.mul(0.04, kl, omkl)), 1)),
      d.mul('alpha', d.clamp(0, d.add(d.mul(0.03, sr), d.mul(0.96, sg), d.mul(0.01, sb)), 1)),
      d.mul('alpha', d.clamp(0, d.add(d.mul(-0.04, sr), d.mul(0.08, sg), d.mul(0.92, sb), d.mul(0.05, omkl, omkl)), 1)),
    ], 1);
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

function buildRec2100Dag(kind) {
  const name = `rec2100-${kind}`;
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
      const hi = d.add(d.exp(d.sub(d.mul(d.num(5.591816, 6), v), d.num(4.287618, 6))), d.num(0.0895355, 6));
      return d.add(lo, d.mul(d.pos(d.sub(v, 0.5)), d.sub(hi, lo)));
    }), 'alpha');
  } else {
    lin = pqDecodeXyz(d, inCol, { invM2: PQ_INV_M2, signed: false, yw: 203, alpha: 'alpha' });
  }
  d.output('--gamut-out', d.mat3(lin, REC2100_M, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 }));
  return {
    dag: d,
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
const JZ_XYZ = [
  [1.9242264, -1.0047923, 0.0376514],
  [0.3503168, 0.7264812, -0.0653844],
  [-0.0909828, -0.3127283, 1.5227666],
];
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
const OK_XYZ_TO_LMS = [
  [0.8190224, 0.3619063, -0.1288738],
  [0.0329837, 0.9292869, 0.0361447],
  [0.0481772, 0.2642395, 0.6335478],
];

// Shared percentage-aware input unpacker for jzazbz / jzczhz / ictcp (0 <percentage> registers!).
// Channel 0 maps 100% -> 1 directly via color(xyz-d65 in0 0 0); channels 1..2 unpack via hn + S*(hc.x - hn).
function buildHdrSpaceInput(d, spaceName, chs, scale, slots) {
  const in0 = d.input(`--gamut-${spaceName}-${chs[0]}`, { kind: 'num', defaultVal: 0 });
  const in1 = d.input(`--gamut-${spaceName}-${chs[1]}`, { kind: 'num', defaultVal: 0 });
  const inA = d.input(`--gamut-${spaceName}-alpha`, { kind: 'num', defaultVal: 1 });
  const hc0 = d.pin(d.color('xyz-d65', [in0, 0, 0], 1), { name: slots.color(), initial: 'transparent', reason: 'hdr-c0' });
  const hc1 = d.pin(d.color('xyz-d65', [in1, 0, 0], 1), { name: slots.color(), initial: 'transparent', reason: 'hdr-c1' });
  const hn1 = d.pin(d.clamp(-1e9, in1, 1e9), { name: slots.num(), initial: '0', reason: 'hdr-n1' });

  const lane0 = d.rel(hc0, 'xyz-d65', [d.add('x', 0), null, null], 1);
  const lane1 = d.rel(hc1, 'xyz-d65', [null, d.add(hn1, d.mul(d.num(scale, 4), d.sub('x', hn1))), null], null);

  if (chs[2] !== null) {
    const in2 = d.input(`--gamut-${spaceName}-${chs[2]}`, { kind: 'num', defaultVal: 0 });
    const hc2 = d.pin(d.color('xyz-d65', [in2, 0, 0], 1), { name: slots.color(), initial: 'transparent', reason: 'hdr-c2' });
    const hn2 = d.pin(d.clamp(-1e9, in2, 1e9), { name: slots.num(), initial: '0', reason: 'hdr-n2' });
    const lane2 = d.rel(hc2, 'xyz-d65', [null, null, d.add(hn2, d.mul(d.num(scale, 4), d.sub('x', hn2)))], null);
    return d.rel(d.mix('xyz-d65', d.mix('xyz-d65', lane0, lane1), lane2), 'xyz-d65', ['x', 'y', 'z'], inA);
  }
  return { base: d.rel(d.mix('xyz-d65', lane0, lane1), 'xyz-d65', ['x', 'y', 0], 1), inA };
}

// Shared Jzazbz -> XYZ-D65 core (reused by jzazbz and jzczhz).
function jzazbzToXyz(d, jzIn) {
  const iz = d.rel(jzIn, 'xyz-d65', [
    d.div(d.add('x', d.num(JZAZBZ.d0, 6)), d.max(1e-9, d.add(0.44, d.mul(0.56, 'x')))),
    'y',
    'z',
  ], 'alpha');
  const pqIn = d.mat3(iz, JZ_PQ, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
  const lms = pqDecodeXyz(d, pqIn, { invM2: ZCAM_INV_RHO, signed: true, yw: 203, alpha: 'alpha' });
  const xyz1 = d.mat3(lms, JZ_XYZ, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
  const xOut = d.div(d.add('x', d.mul(0.15, 'z')), 1.15);
  const yOut = d.div(d.sub('y', d.mul(0.34, xOut)), 0.66);
  return d.rel(xyz1, 'xyz-d65', [xOut, yOut, 'z'], 'alpha');
}

function buildJzazbzDag() {
  const d = new Dag('jzazbz');
  const slots = slotAlloc();
  const inp = buildHdrSpaceInput(d, 'jzazbz', ['jz', 'az', 'bz'], 0.21, slots);
  d.output('--gamut-out', jzazbzToXyz(d, inp));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: { selector: '.gamut-jzazbz', prefix: '--gamut--jza-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-jzazbz', args: ['jz', 'az', 'bz', 'alpha'].map((x) => `--gamut-jzazbz-${x}`), fallback: 'transparent' },
  };
}

function buildJzczhzDag() {
  const d = new Dag('jzczhz');
  const slots = slotAlloc();
  const { base, inA } = buildHdrSpaceInput(d, 'jzczhz', ['jz', 'cz', null], 0.26, slots);
  // Zero-<angle>-@property hue decoder via antisymmetric oklab(0.99, +-0.002*cos, +-0.002*sin) -> xyz-d65
  const hzIn = d.input('--gamut-jzczhz-hz', { kind: 'num', defaultVal: 0 });
  const hcH = d.pin(
    d.rel(d.color('oklch', [0.5, 1, hzIn], 1), 'oklch', [0.5, 1, d.mod('h', 360)], 1),
    { name: slots.color(), reason: 'jz-hz' },
  );
  const cosH = d.add(d.mul('alpha', 'a'), d.sub(1, 'alpha'));
  const sinH = d.mul('alpha', 'b');
  const jzP = d.rel(hcH, 'oklab', [0.99, d.mul(0.002, cosH), d.mul(0.002, sinH)], 1);
  const jzN = d.rel(hcH, 'oklab', [0.99, d.mul(-0.002, cosH), d.mul(-0.002, sinH)], 1);
  const jzD = d.mix('xyz-d65', jzP, d.rel(jzN, 'xyz-d65', [d.neg('x'), d.neg('y'), d.neg('z')], 1));
  const jzLms = d.mat3(jzD, OK_XYZ_TO_LMS, { space: 'xyz-d65', alpha: 1, minSf: 6 });
  const jzCs = d.rel(jzLms, 'xyz-d65', [
    dot3(d, [1.9779985, -2.4285922, 0.4505937], ['x', 'y', 'z'], 6),
    null,
    dot3(d, [0.025904, 0.7827717, -0.8086758], ['x', 'y', 'z'], 6),
  ], null);
  const jzAb = d.rel(
    d.mix('xyz-d65', d.rel(base, 'xyz-d65', [null, 'y', null], 1), jzCs),
    'xyz-d65',
    [null, d.mul(d.num(170.0507, 6), 'y', 'x'), d.mul(d.num(170.0507, 6), 'y', 'z')],
    1,
  );
  const jzIn = d.rel(d.mix('xyz-d65', d.rel(base, 'xyz-d65', ['x', null, null], null), jzAb), 'xyz-d65', ['x', 'y', 'z'], inA);
  d.output('--gamut-out', jzazbzToXyz(d, jzIn));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 4 },
    clsOpts: { selector: '.gamut-jzczhz', prefix: '--gamut--jzc-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-jzczhz', args: ['jz', 'cz', 'hz', 'alpha'].map((x) => `--gamut-jzczhz-${x}`), fallback: 'transparent' },
  };
}

function buildIctcpDag() {
  const d = new Dag('ictcp');
  const slots = slotAlloc();
  const inp = buildHdrSpaceInput(d, 'ictcp', ['i', 'ct', 'cp'], 0.5, slots);
  const pqIn = d.mat3(inp, IC_PQ, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
  const lms = pqDecodeXyz(d, pqIn, { invM2: PQ_INV_M2, signed: false, yw: 203, alpha: 'alpha' });
  d.output('--gamut-out', d.mat3(lms, IC_XYZ, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 }));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: { selector: '.gamut-ictcp', prefix: '--gamut--ict-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-ictcp', args: ['i', 'ct', 'cp', 'alpha'].map((x) => `--gamut-ictcp-${x}`), fallback: 'transparent' },
  };
}

function buildHdrColorDag() {
  const d = new Dag('hdr-color');
  const slots = slotAlloc();
  const c2Base = d.input('--gamut-2', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const c1 = d.input('--gamut-1', { kind: 'color', fallback: c2Base, noneSafe: false, symbolic: true });
  const c2 = d.input('--gamut-2', { kind: 'color', fallback: c1, noneSafe: false, symbolic: true });
  const h1 = d.input('--gamut-h1', { kind: 'num', defaultVal: 0 });
  const h2 = d.input('--gamut-h2', { kind: 'num', defaultVal: 1 });
  const hIn = d.input('--gamut-headroom', { kind: 'num', defaultVal: 0, ambient: true });

  // FL5-safe headroom & weight registers (invalid --gamut-headroom / h1 / h2 fall back to 0 -> first color;
  // --gamut-1 / --gamut-2 stay unpinned so invalid colors propagate IACVT to parent!).
  const hh = d.pin(d.clamp(-1e9, hIn, 1e9), { name: slots.num(), initial: '0', reason: 'hdr-headroom' });
  const dh = d.sub(h2, h1);
  const w = d.pin(d.clamp(0, d.div(d.mul(d.sign(dh), d.sub(hh, h1)), d.max(1e-30, d.abs(dh))), 1), { name: slots.num(), initial: '0', reason: 'fl5-hdr-w' });

  const f1 = d.guardNoneHue(c1, { preserveAlpha: true, preserveHdr: true });
  const f2 = d.guardNoneHue(c2, { preserveAlpha: true, preserveHdr: true });

  // CSS Color HDR §5.1 absolute-XYZ geometric interpolation (e = 0.001 / 203 = 4.92611e-6)
  const eps = d.num(0.001 / 203, 6);
  const hdrChan = (ch, lane) => {
    const pair = d.mix('xyz-d65', d.rel(f1, 'xyz-d65', [ch, null, null], null), d.rel(f2, 'xyz-d65', [null, ch, null], null));
    const mn = d.min(0, 'x', 'y');
    const sc = d.rel(pair, 'xyz-d65', [d.add(d.sub('x', mn), eps), d.add(d.sub('y', mn), eps), d.sub(eps, mn)], null);
    const val = d.sub(d.mul('x', d.exp(d.mul(w, d.log(d.max(1e-30, d.div(d.max(1e-30, 'y'), d.max(1e-30, 'x'))))))), 'z');
    return d.rel(sc, 'xyz-d65', [lane === 0 ? val : null, lane === 1 ? val : null, lane === 2 ? val : null], null);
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
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 2 },
    clsOpts: { selector: '.gamut-hdr-color', prefix: '--gamut--hdc-', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-hdr-color', args: ['--gamut-1', '--gamut-h1', '--gamut-2', '--gamut-h2', '--gamut-headroom'], fallback: 'transparent' },
  };
}

function buildBt2390PqDag() {
  const d = new Dag('bt2390-pq');
  const sig = d.input('--gamut-pq-signal', { kind: 'num', defaultVal: 0.58069 });
  const master = d.input('--gamut-pq-master', { kind: 'num', defaultVal: 1000 });
  const display = d.input('--gamut-pq-display', { kind: 'num', defaultVal: 203 });
  const mBlack = d.input('--gamut-pq-master-black', { kind: 'num', defaultVal: 0 });
  const dBlack = d.input('--gamut-pq-display-black', { kind: 'num', defaultVal: 0 });

  const M = pqEncodeScalar(d, master);
  const D = d.min(M, pqEncodeScalar(d, display));
  const B = pqEncodeScalar(d, mBlack);
  const F = pqEncodeScalar(d, dBlack);
  const K = d.sub(d.mul(1.5, D), d.mul(0.5, M));
  const t = d.clamp(0, d.div(d.sub(sig, K), d.max(1e-8, d.sub(M, K))), 1);
  const omT = d.sub(1, t);
  const base = d.add(d.min(sig, K), d.mul(d.sub(D, K), d.sub(1, d.mul(omT, omT, omT))));
  const u = d.max(0, d.div(d.sub(M, base), d.max(1e-8, d.sub(M, B))));
  const u2 = d.mul(u, u);
  const out = d.add(base, d.mul(d.sub(F, B), u2, u2));
  d.output('--gamut-pq-out', out);
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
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

function applyHdrTargetMat(d, src, tgReg, key, clamp0) {
  const chs = ['r', 'g', 'b'];
  const wp3 = d.div(d.mul(d.sub('alpha', 0.2), d.sub(1, 'alpha')), 0.16);
  const w20 = d.div(d.mul(d.sub('alpha', 0.2), d.sub('alpha', 0.6)), 0.32);
  const deltaTerms = (M, i) => {
    const terms = [];
    for (let j = 0; j < 3; j++) {
      if (j === i || M[i][j] === 0) continue;
      terms.push(d.mul(d.num(M[i][j], 5), d.sub(d.ch(chs[j]), d.ch(chs[i]))));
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
  const mixed = d.mix('srgb-linear', d.rel(src, 'srgb-linear', chs, null), d.rel(tgReg, 'srgb-linear', [null, null, null], 'alpha'));
  return d.rel(mixed, 'srgb-linear', rows, clamp0 ? 1 : null);
}

function buildHdrToneDag() {
  const d = new Dag('hdr-tone');
  const slots = slotAlloc();

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });

  // Adaptive HDR headroom: 1 on standard dynamic range, 4 on (dynamic-range: high), overridable by --gamut-headroom
  const drDef = d.select([{ cond: { kind: 'media', query: '(dynamic-range: high)' }, value: d.num(4) }], d.num(1));
  const hIn = d.input('--gamut-headroom', { kind: 'num', fallback: drDef, ambient: true });
  const H = d.max(0.01, hIn);
  const masterIn = d.input('--gamut-pq-master', { kind: 'num', defaultVal: 10000 });
  const tgt = d.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true });

  // 5-gamut hardware classifier: srgb/a98-rgb/prophoto-rgb -> alpha=0.2, display-p3 -> 0.6, rec2020 -> 1.0
  const gDen = d.max(1e-9, d.ch('g'));
  const rg = d.div(d.ch('r'), gDen);
  const bg = d.div(d.ch('b'), gDen);
  const tgAlpha = d.add(0.2, d.mul(0.4, d.pos(d.sub(0.115, bg)), d.add(d.pos(d.sub(rg, 0.09)), d.pos(d.sub(rg, 0.27)))));
  const tgRaw = d.rel(d.color('srgb-linear', [0, 1e-3, 0], 1), tgt, [null, null, null], tgAlpha);
  const tg = d.pin(d.rel(tgRaw, 'srgb-linear', [0, 0, 0], 'alpha'), { name: slots.color(), reason: 'ht-tg' });

  // Chrome gets same-element sRGB fast-path via `if(style(--gamut-target: ...))`; WebKit/Firefox use the
  // same-element color-probe delta matrix `wideVal` directly so same-element `--gamut-target` works in all 3 engines!
  const isWideTarget = (wideVal, srgbVal) => d.select([
    {
      cond: { kind: 'supports', feature: 'if' },
      value: d.select([
        { cond: { kind: 'style', prop: '--gamut-target', value: 'display-p3' }, value: wideVal },
        { cond: { kind: 'style', prop: '--gamut-target', value: 'rec2020' }, value: wideVal },
      ], srgbVal),
    },
  ], wideVal);

  const idIn = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.max(0, d.ch(c))), 1);

  // Stage A: sRGB fast-path bypasses target matrix completely; display-p3/rec2020 run 5-gamut delta matrix
  const htA = d.pin(isWideTarget(applyHdrTargetMat(d, inSafe, tg, 'inM', true), idIn(inSafe)), { name: slots.color(), reason: 'ht-a' });
  const htAo = isWideTarget(
    d.rel(applyHdrTargetMat(d, htA, tg, 'outM', false), 'srgb-linear', ['r', 'g', 'b'], 1),
    htA,
  );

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
  // 1. AgX B
  const agxB = d.rel(
    d.mat3(htA, AGX_IN, { space: 'srgb-linear', alpha: 1, minSf: 6 }),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.clamp(0, d.div(d.add(d.div(d.log(d.max(1e-10, d.div(d.ch(c), H))), d.num(LN2, 8)), d.num(12.47393, 7)), 16.5), 1)),
    1,
  );
  // 2. ACES B
  const acesIn = d.rel(htA, 'srgb-linear', ACES_IN.map((row) => d.div(dot3(d, row, ['r', 'g', 'b'], 5), H)), 1);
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
  // 4. ITU-R BT.2390-11 B (computes log gain in xyz.y = srgb-linear.g)
  const btPqIn = d.rel(htAo, 'xyz-d65', [d.mul(203, 'y'), d.mul(203, H), d.max(d.mul(203, H), masterIn)], 1);
  const btEetf = bt2390EetfTriple(d, pqEncodeXyz(d, btPqIn));
  const btYout = pqDecodeXyz(d, btEetf, { invM2: PQ_INV_M2, signed: false, yw: 203, alpha: 1 });
  const btYmix = d.mix('xyz-d65', d.rel(btYout, 'xyz-d65', ['x', null, null], 1), d.rel(htAo, 'xyz-d65', [null, 'y', null], 1));
  const btLogG = d.rel(btYmix, 'xyz-d65', [d.log(d.max(1e-30, d.clamp(0, d.div('x', d.max(1e-10, 'y')), 1))), 0, 0], 1);
  const btB = d.rel(btLogG, 'xyz-d65', [d.mul(d.num(0.950456, 6), 'x'), 'x', d.mul(d.num(1.0889, 5), 'x')], 1);
  // 5. Dolby Vision ICtCp B
  const icLms = d.rel(htAo, 'xyz-d65', IC_XYZ_TO_LMS.map((row) => d.mul(203, d.max(0, dot3(d, row, ['x', 'y', 'z'], 5)))), 1);
  const icB = d.mat3(pqEncodeXyz(d, icLms), IC_LMS_TO_IPT, { space: 'xyz-d65', alpha: 1, minSf: 5 });
  // 6. Inverse Khronos PBR Neutral B
  const invY0 = d.rel(htA, 'srgb-linear', [d.max('r', 'g', 'b'), H, 0], 1);
  const invY1 = d.rel(invY0, 'srgb-linear', [
    'r',
    d.min('g', d.add(d.sub(d.min('r', 0.76), 0.24), d.div(0.0576, d.max(1e-6, d.sub(1, d.max('r', 0.76)))))),
    0,
  ], 1);
  const invY = d.rel(invY1, 'srgb-linear', [
    d.log(d.max(1e-30, d.div(d.mul('g', d.add(1, d.mul(0.15, d.max(0, d.sub('g', 'r'))))), d.max(1e-7, 'r')))),
    d.mul(-0.15, 'g', d.max(0, d.sub('g', 'r'))),
    0,
  ], 1);
  const invB = d.rel(
    d.mix('srgb-linear', scaleByLogRgb(d, htA, invY, 'r'), d.rel(invY, 'srgb-linear', ['g', 'g', 'g'], 1)),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.max(0, d.mul(2, d.ch(c)))),
    1,
  );

  const htB = d.pin(pickMethod({ agx: agxB, aces: acesB, pbr: pbrB, bt: btB, ic: icB, invPbr: invB }), { name: slots.color(), reason: 'ht-b' });

  // ---- Stage P (shared auxiliary barrier for pbr-neutral and ictcp) ----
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

  const icEm = pqEncodeXyz(d, d.color('xyz-d65', [0, d.mul(203, H), d.max(d.mul(203, H), masterIn)], 1));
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

  // ---- Stage C (shared across all 6 methods) ----
  const agxPoly = (c) => d.sub(
    d.mul(c, d.add(d.num(0.1191, 4), d.mul(c, d.add(d.num(0.4298, 4), d.mul(c, d.add(d.num(-6.868, 4), d.mul(c, d.add(d.num(31.96, 4), d.mul(c, d.add(d.num(-40.14, 4), d.mul(15.5, c))))))))))),
    d.num(0.00232, 4),
  );
  const agxSig = d.rel(htB, 'srgb-linear', ['r', 'g', 'b'].map((c) => agxPoly(d.ch(c))), 1);
  const agxC = d.rel(
    d.mat3(agxSig, AGX_OUT, { space: 'srgb-linear', alpha: 1, minSf: 6 }),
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
    d.mix('srgb-linear', scaleByLogRgb(d, htB, htP, 'r'), d.rel(htP, 'srgb-linear', ['g', 'g', 'g'], 1)),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))),
    1,
  );

  const btC = scaleByLogRgb(d, htA, htB, 'g');

  const icLm = d.mix(
    'xyz-d65',
    d.rel(htB, 'xyz-d65', [null, d.log(d.max(1, d.add('y', 5))), d.log(d.max(1, d.add('z', 5)))], 1),
    d.rel(htP, 'xyz-d65', [null, 'y', 'y'], 1),
  );
  const icScC = d.mix(
    'xyz-d65',
    d.rel(icLm, 'xyz-d65', [null, d.exp(d.mul(2, 'y')), d.exp(d.mul(2, 'z'))], 1),
    d.rel(htP, 'xyz-d65', [null, d.mul(-5, 'z'), d.mul(-5, 'z')], 1),
  );
  const icIptOut = d.rel(d.mix('xyz-d65', d.rel(htP, 'xyz-d65', ['x', null, null], 1), icScC), 'xyz-d65', ['x', d.mul(2, 'y'), d.mul(2, 'z')], 1);
  const icXyzOut = d.mat3(
    pqDecodeXyz(d, d.mat3(icIptOut, IC_IPT_TO_LMS, { space: 'xyz-d65', alpha: 1, minSf: 5 }), { invM2: PQ_INV_M2, signed: false, yw: 203, alpha: 1 }),
    IC_LMS_TO_XYZ,
    { space: 'xyz-d65', alpha: 1, minSf: 5 },
  );
  const icC = isWideTarget(applyHdrTargetMat(d, icXyzOut, tg, 'inM', true), idIn(icXyzOut));

  const invOff = d.rel(
    d.rel(htB, 'srgb-linear', [d.clamp(0, d.min('r', 'g', 'b'), 0.04), 0, 0], 1),
    'srgb-linear',
    [0, 1, 2].map(() => d.sub(d.mul(0.4, d.sqrt(d.max(0, 'r'))), 'r')),
    1,
  );
  const invC = d.rel(d.mix('srgb-linear', htB, invOff), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))), 1);

  const htC = d.pin(pickMethod({ agx: agxC, aces: acesC, pbr: pbrC, bt: btC, ic: icC, invPbr: invC }), { name: slots.color(), reason: 'ht-c' });

  // Egress: sRGB fast-path skips outM completely; display-p3/rec2020 convert back to srgb-linear + keepAlpha
  const outRgb = isWideTarget(applyHdrTargetMat(d, htC, tg, 'outM', false), htC);
  d.output('--gamut-out', d.keepAlpha(outRgb, inSafe, { space: 'srgb-linear' }));

  // Modifier classes for same-element method/target selection across all 3 engines and syntax.mjs variant lowering.
  const bSlot = d.nodes[htB.id].name, pSlot = d.nodes[htP.id].name, cSlot = d.nodes[htC.id].name;
  d.addModifier('.gamut-hdr-agx', [{ name: '--gamut-method', node: d.kw('agx') }]);
  d.addModifier('.gamut-hdr-aces', [{ name: '--gamut-method', node: d.kw('aces') }, { name: bSlot, node: acesB }, { name: cSlot, node: acesC }]);
  d.addModifier('.gamut-hdr-pbr-neutral', [{ name: '--gamut-method', node: d.kw('pbr-neutral') }, { name: bSlot, node: pbrB }, { name: pSlot, node: pbrP }, { name: cSlot, node: pbrC }]);
  d.addModifier('.gamut-hdr-bt2390', [{ name: '--gamut-method', node: d.kw('bt2390') }, { name: bSlot, node: btB }, { name: cSlot, node: btC }]);
  d.addModifier('.gamut-hdr-ictcp', [{ name: '--gamut-method', node: d.kw('ictcp') }, { name: bSlot, node: icB }, { name: pSlot, node: icP }, { name: cSlot, node: icC }]);
  d.addModifier('.gamut-hdr-inv-pbr', [{ name: '--gamut-method', node: d.kw('inv-pbr') }, { name: bSlot, node: invB }, { name: cSlot, node: invC }]);
  d.addModifier('.gamut-hdr-target-srgb', [{ name: '--gamut-target', node: d.kw('srgb') }]);
  d.addModifier('.gamut-hdr-target-p3', [{ name: '--gamut-target', node: d.kw('display-p3') }]);
  d.addModifier('.gamut-hdr-target-rec2020', [{ name: '--gamut-target', node: d.kw('rec2020') }]);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 5 },
    clsOpts: { selector: '.gamut-hdr-tone', prefix: '--gamut--ht-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: { fnName: '--gamut-hdr-tone', args: ['--gamut-in', '--gamut-method none', '--gamut-headroom none', '--gamut-target none'], fallback: 'var(--gamut-in)' },
  };
}

// ============================================================================
// Group 5: Viewing-Condition Appearance (`zcam`, `dark-adapt`, `hk-match`, `cam16-vc`, `hct-vc`)
// ============================================================================

const D65_TARGET = [0.950429, 1, 1.0889];
const CONE = mmul(
  [[0.41478972, 0.579999, 0.0146480], [-0.2015100, 1.120649, 0.0531008], [-0.0166008, 0.264800, 0.6684799]],
  [[1.15, 0, -0.15], [0.34, 0.66, 0], [0, 0, 1]],
);
const M16_INV = inv(M16);
const CONE_M16INV = mmul(CONE, M16_INV);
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
      { name: '--gamut-white', node: d.kw(k) },
      { name: '--gamut-white-x', node: d.num(wx, 6) },
      { name: '--gamut-white-z', node: d.num(wz, 6) },
    ]);
    if (includeTo) {
      d.addModifier(`.gamut-to-${k}`, [
        { name: '--gamut-to-white', node: d.kw(k) },
        { name: '--gamut-to-white-x', node: d.num(wx, 6) },
        { name: '--gamut-to-white-z', node: d.num(wz, 6) },
      ]);
    }
  }
}

// Shared viewing-condition slot (CAT16 / M16 adaptation, surround quadratic, white-point selection).
function buildVcSlot(d, slot, {
  targetCone = MT_D65,
  defaultYw = 203,
  defaultLa = 100,
  defaultYb = null,
  fromVc = null,
  overrideF = null,
  overrideLa = null,
  overrideYb = null,
} = {}) {
  const pickWhite = (prop, coordIdx, fallbackNode) => d.select([
    { cond: { kind: 'style', prop, value: 'd50' }, value: d.num(ZCAM_WHITES.d50[coordIdx], 6) },
    { cond: { kind: 'style', prop, value: 'a' }, value: d.num(ZCAM_WHITES.a[coordIdx], 6) },
    ...(fromVc ? [{ cond: { kind: 'style', prop, value: 'd65' }, value: d.num(ZCAM_WHITES.d65[coordIdx], 6) }] : []),
  ], fallbackNode);

  let wx, wz, f, yw, la, yb;
  if (slot === 1) {
    const xSel = pickWhite('--gamut-white', 0, d.num(ZCAM_WHITES.d65[0], 6));
    const zSel = pickWhite('--gamut-white', 2, d.num(ZCAM_WHITES.d65[2], 6));
    wx = d.input('--gamut-white-x', { kind: 'num', fallback: xSel });
    wz = d.input('--gamut-white-z', { kind: 'num', fallback: zSel });
    f = d.clamp(0.5, d.input('--gamut-surround', { kind: 'num', defaultVal: 1 }), 1.2);
    yw = d.max(1e-6, d.input('--gamut-hdr-white-nits', { kind: 'num', defaultVal: defaultYw }));
    la = d.max(1e-6, d.input('--gamut-hdr-la', { kind: 'num', defaultVal: defaultLa }));
    yb = d.max(1e-6, d.input('--gamut-hdr-background', {
      kind: 'num',
      fallback: defaultYb !== null ? d.num(defaultYb, 7) : d.mul(yw, 0.2),
    }));
  } else {
    const xSel = pickWhite('--gamut-to-white', 0, fromVc.wx);
    const zSel = pickWhite('--gamut-to-white', 2, fromVc.wz);
    wx = d.input('--gamut-to-white-x', { kind: 'num', fallback: xSel });
    wz = d.input('--gamut-to-white-z', { kind: 'num', fallback: zSel });
    f = d.clamp(0.5, overrideF ?? d.input('--gamut-to-surround', { kind: 'num', fallback: fromVc.f }), 1.2);
    yw = d.max(1e-6, d.input('--gamut-to-white-nits', { kind: 'num', fallback: fromVc.yw }));
    la = d.max(1e-6, overrideLa ?? d.input('--gamut-to-la', { kind: 'num', fallback: fromVc.la }));
    yb = d.max(1e-6, overrideYb ?? d.input('--gamut-to-background', { kind: 'num', fallback: d.mul(yw, d.div(fromVc.yb, fromVc.yw)) }));
  }

  const nb = d.max(1e-9, d.div(yb, yw));
  const fs = d.max(0.1, d.add(d.mul(d.add(d.mul(d.num(FS_POLY[0], 5), f), d.num(FS_POLY[1], 5)), f), d.num(FS_POLY[2], 5)));
  const D = d.clamp(0, d.mul(f, d.sub(1, d.div(d.exp(d.div(d.sub(d.neg(la), 42), 92)), 3.6))), 1);
  const mw = [0, 1, 2].map((i) => d.add(d.mul(d.num(M16[i][0], 7), wx), d.num(M16[i][1], 7), d.mul(d.num(M16[i][2], 7), wz)));
  const g = [0, 1, 2].map((i) => d.add(d.sub(1, D), d.div(d.mul(D, d.num(targetCone[i], 7)), d.max(1e-9, mw[i]))));
  return { wx, wz, f, yw, la, yb, nb, fs, D, mw, g };
}

function buildZcamScalars(d, vc) {
  const c1w = d.add(d.mul(d.num(CONE[1][0], 7), vc.wx), d.num(CONE[1][1], 7), d.mul(d.num(CONE[1][2], 7), vc.wz));
  const n = d.max(1e-6, d.mul(1.6, vc.fs, d.pow(vc.nb, -0.06)));
  const iw = d.max(1e-12, pqEncodeScalar(d, d.mul(vc.yw, c1w), ZCAM_RHO));
  const kc = d.max(1e-12, d.exp(d.sub(
    d.num(1.309333, 7),
    d.add(d.mul(2.2, d.log(vc.fs)), d.mul(0.3, d.log(vc.nb)), d.mul(d.add(0.78, n), d.log(iw))),
  )));
  return { ...vc, n, iw, kc };
}

function zcamQRatio(d, z1, z2) {
  const fLa = (la) => d.max(1e-9, d.sub(1, d.exp(d.mul(d.num(-48 / 9, 6), la))));
  return d.mul(
    d.div(z2.kc, z1.kc),
    d.exp(d.add(
      d.mul(0.05, d.sub(d.log(z2.nb), d.log(z1.nb))),
      d.mul(0.78, d.sub(d.log(z2.iw), d.log(z1.iw))),
      d.div(d.sub(d.log(z1.la), d.log(z2.la)), 15),
      d.mul(0.2, d.sub(d.log(fLa(z1.la)), d.log(fLa(z2.la)))),
    )),
  );
}

const zcamEcc = (d, hCh) => d.pow(d.max(1e-9, d.add(1.015, d.cos(d.mul(d.add(hCh, 89.038), d.num(DEG, 8))))), 0.068);

function zcamForward(d, src, z1) {
  const s0 = d.mat3(src, M16, { space: 'xyz-d65', alpha: 1, minSf: 6 });
  const s1 = d.rel(s0, 'xyz-d65', [d.mul('x', z1.g[0]), d.mul('y', z1.g[1]), d.mul('z', z1.g[2])], 1);
  const s2 = d.rel(s1, 'xyz-d65', CONE_M16INV.map((row) => d.mul(dot3(d, row, ['x', 'y', 'z'], 6), z1.yw)), 1);
  const s3 = pqEncodeXyz(d, s2, ZCAM_RHO, 1);
  const s4 = d.rel(s3, 'xyz-d65', [
    d.max(0, d.sub('y', d.num(PQ_EPS, 6))),
    d.add(d.mul(3.524, d.sub('x', 'y')), d.mul(d.num(0.542708, 6), d.sub('z', 'y'))),
    d.sub(d.mul(d.num(0.199076, 6), d.sub('x', 'y')), d.mul(d.num(1.295875, 6), d.sub('z', 'y'))),
  ], 1);
  const hu = d.rel(s4, 'xyz-d65', ['x', 'y', 'z'], d.div(d.min(d.abs('y'), d.abs('z')), d.max(1e-30, d.abs('y'), d.abs('z'))));
  const ph = d.rel(hu, 'xyz-d65', ['x', d.hypot('y', 'z'), d.mul(d.pos(d.hypot('y', 'z')), atan2NumDeg(d, d.ch('z'), d.ch('y'), d.ch('alpha')))], 1);
  const jFwd = d.mul(d.pos('x'), 100, d.pow(d.max(1e-30, d.div(d.max(1e-30, 'x'), z1.iw)), z1.n));
  const cFwd = d.mul(z1.kc, d.pow(d.max(0, 'y'), 0.74), zcamEcc(d, d.ch('z')));
  return d.rel(ph, 'xyz-d65', [jFwd, cFwd, 'z'], 1);
}

function zcamInverse(d, jch, z2, inAlphaSrc) {
  const izOut = d.add(d.mul(d.pos('x'), z2.iw, d.pow(d.max(1e-30, d.div(d.max(0, 'x'), 100)), d.div(1, z2.n))), d.num(PQ_EPS, 6));
  const radOut = d.pow(d.max(0, d.div(d.max(0, 'y'), d.max(1e-30, d.mul(z2.kc, zcamEcc(d, d.ch('z')))))), d.num(1 / 0.74, 7));
  const s1 = d.rel(jch, 'xyz-d65', [izOut, radOut, 'z'], d.pos(d.max('x', 'y')));
  const s2 = d.rel(s1, 'xyz-d65', ['x', d.mul('y', d.cos(d.mul('z', d.num(DEG, 8)))), d.mul('y', d.sin(d.mul('z', d.num(DEG, 8))))], 'alpha');
  const s3 = d.mat3(s2, OPP_INV, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
  const s5 = pqDecodeXyz(d, s3, { invM2: ZCAM_INV_RHO, signed: false, yw: z2.yw, alpha: 'alpha' });
  const c5a = d.mat3(s5, JZ_XYZ, { space: 'xyz-d65', alpha: 'alpha', minSf: 7 });
  const xC5 = d.div(d.add('x', d.mul(0.15, 'z')), 1.15);
  const c5b = d.rel(c5a, 'xyz-d65', [xC5, d.div(d.sub('y', d.mul(0.34, xC5)), 0.66), 'z'], 'alpha');
  const c5c = d.mat3(c5b, M16, { space: 'xyz-d65', alpha: 'alpha', minSf: 6 });
  const s6 = d.rel(c5c, 'xyz-d65', [
    d.div('x', d.max(1e-9, z2.g[0])),
    d.div('y', d.max(1e-9, z2.g[1])),
    d.div('z', d.max(1e-9, z2.g[2])),
  ], 'alpha');
  const xyzOut = d.rel(s6, 'xyz-d65', M16_INV.map((row) => d.mul('alpha', dot3(d, row, ['x', 'y', 'z'], 6))), null);
  return d.keepAlpha(xyzOut, inAlphaSrc, { space: 'xyz-d65' });
}

function buildZcamDag() {
  const d = new Dag('zcam');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: true });
  d.addModifier('.gamut-zcam-hunt', [{ name: '--gamut-zcam-mode', node: d.kw('hunt') }]);
  d.addModifier('.gamut-zcam-absolute', [{ name: '--gamut-zcam-mode', node: d.kw('absolute') }]);

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });

  const z1 = buildZcamScalars(d, buildVcSlot(d, 1));
  const z2 = buildZcamScalars(d, buildVcSlot(d, 2, { fromVc: z1 }));
  const qr = zcamQRatio(d, z1, z2);
  const qj = d.select([{ cond: { kind: 'style', prop: '--gamut-zcam-mode', value: 'absolute' }, value: qr }], d.num(1));
  const qc = d.select([
    { cond: { kind: 'style', prop: '--gamut-zcam-mode', value: 'hunt' }, value: qr },
    { cond: { kind: 'style', prop: '--gamut-zcam-mode', value: 'absolute' }, value: qr },
  ], d.num(1));

  const jch = d.pin(zcamForward(d, inSafe, z1), { name: slots.color(), reason: 'zc-jch' });
  const jEdit = d.max(0, d.mul(d.add(d.mul(d.input('--gamut-zcam-j', { kind: 'num', fallback: d.ch('x') }), qj), d.input('--gamut-zcam-dj', { kind: 'num', defaultVal: 0 })), d.input('--gamut-zcam-j-scale', { kind: 'num', defaultVal: 1 })));
  const cEdit = d.max(0, d.mul(d.add(d.mul(d.input('--gamut-zcam-c', { kind: 'num', fallback: d.ch('y') }), qc), d.input('--gamut-zcam-dc', { kind: 'num', defaultVal: 0 })), d.input('--gamut-zcam-c-scale', { kind: 'num', defaultVal: 1 })));
  const hEdit = d.mod(d.add(d.input('--gamut-zcam-h', { kind: 'num', fallback: d.ch('z') }), d.input('--gamut-zcam-dh', { kind: 'num', defaultVal: 0 }), 360), 360);
  const edited = d.rel(jch, 'xyz-d65', [jEdit, cEdit, hEdit], 1);
  const out = zcamInverse(d, edited, z2, inSafe);

  d.output('--gamut-out', out);
  d.output('--gamut-zcam-jch', jch);
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
    clsOpts: { selector: '.gamut-zcam', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: {
      fnName: '--gamut-zcam',
      args: ['--gamut-in', '--gamut-zcam-dj none', '--gamut-zcam-dc none', '--gamut-zcam-dh none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

function buildDarkAdaptDag() {
  const d = new Dag('dark-adapt');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: false });

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });

  const z1 = buildZcamScalars(d, buildVcSlot(d, 1));
  const yw2 = d.max(1e-6, d.input('--gamut-to-white-nits', { kind: 'num', fallback: z1.yw }));
  const darkLa = d.max(1e-6, d.input('--gamut-dark-la', { kind: 'num', defaultVal: 15 }));
  const darkYb = d.max(1e-6, d.input('--gamut-dark-background', { kind: 'num', fallback: d.mul(yw2, 0.1) }));

  // Pure @media (prefers-color-scheme: dark) selects -> emitted as cross-engine @media blocks!
  const mqF2 = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: d.num(0.8) }], z1.f);
  const mqLa2 = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: darkLa }], z1.la);
  const mqYb2 = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: darkYb }], z1.yb);

  const f2In = d.input('--gamut-to-surround', { kind: 'num', fallback: mqF2 });
  const la2In = d.input('--gamut-to-la', { kind: 'num', fallback: mqLa2 });
  const yb2In = d.input('--gamut-to-background', { kind: 'num', fallback: mqYb2 });
  const z2 = buildZcamScalars(d, buildVcSlot(d, 2, { fromVc: z1, overrideF: f2In, overrideLa: la2In, overrideYb: yb2In }));
  const qr = zcamQRatio(d, z1, z2);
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

  const jch = d.pin(zcamForward(d, inSafe, z1), { name: slots.color(), reason: 'da-jch' });
  const edited = d.rel(jch, 'xyz-d65', ['x', d.mul('y', qc), 'z'], 1);
  d.output('--gamut-out', zcamInverse(d, edited, z2, inSafe));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
    clsOpts: { selector: '.gamut-dark-adapt', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: null, // No @function in registry.mjs
  };
}

function buildHkMatchDag() {
  const d = new Dag('hk-match');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: false });

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const refRaw = d.input('--gamut-hk-ref', { kind: 'color', fallback: inSafe, noneSafe: true, symbolic: true });
  const strength = d.input('--gamut-hk-strength', { kind: 'num', defaultVal: 1 });

  const z1 = buildZcamScalars(d, buildVcSlot(d, 1));
  const jch = d.pin(zcamForward(d, inSafe, z1), { name: slots.color(), reason: 'hk-jch' });
  const refFwd = zcamForward(d, refRaw, z1);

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
  const hkEdit = d.rel(gathered, 'xyz-d65', [d.max(0, d.sub(jStar, hkBoost(d.ch('y'), d.ch('z')))), 'y', 'z'], 1);

  d.output('--gamut-out', zcamInverse(d, hkEdit, z1, inSafe));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 2 },
    clsOpts: { selector: '.gamut-hk-match', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: {
      fnName: '--gamut-hk-match',
      args: ['--gamut-in', '--gamut-hk-ref none', '--gamut-hk-j none', '--gamut-hk-strength none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

// ---- Shared CIECAM16 Viewing-Condition Forward & Inverse Combinators ----
function buildCam16Scalars(d, vc) {
  const k4t = d.add(d.mul(5, vc.la), 1);
  const k4t2 = d.mul(k4t, k4t);
  const k4 = d.div(1, d.mul(k4t2, k4t2));
  const omk4 = d.sub(1, k4);
  const fl = d.max(1e-9, d.add(d.mul(k4, vc.la), d.mul(0.1, omk4, omk4, d.pow(d.max(0, d.mul(5, vc.la)), d.num(1 / 3, 7)))));
  const cz = d.max(1e-6, d.mul(vc.fs, d.add(1.48, d.sqrt(vc.nb))));
  const k73 = d.max(1e-6, d.pow(d.max(1e-9, d.sub(1.64, d.exp(d.mul(d.num(-1.2378744, 7), vc.nb)))), 0.73));
  const p1 = d.mul(d.num(697.1154, 7), vc.f, d.pow(vc.nb, -0.2));
  const awCh = [0, 1, 2].map((i) => {
    const wIn = d.mul(fl, d.add(vc.D, d.mul(d.sub(1, vc.D), vc.mw[i])));
    return d.div(400, d.add(1, d.mul(27.13, d.pow(d.max(1e-30, wIn), -0.42))));
  });
  const awNbb = d.max(1e-6, d.add(d.mul(2, awCh[0]), awCh[1], d.mul(0.05, awCh[2])));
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
  const jFwd = d.mul(d.pos('x'), 100, d.pow(d.max(1e-30, d.div(d.max(1e-30, 'x'), cs1.awNbb)), cs1.cz));
  const tFwd = d.mul(cs1.p1, d.add(d.cos(d.add(d.mul('z', d.num(DEG, 8)), 2)), 3.8), 'y');
  const s3 = d.rel(ph, 'xyz-d65', [jFwd, tFwd, 'z'], 1);
  return d.rel(s3, 'xyz-d65', ['x', d.mul(d.pow(d.max(0, 'y'), 0.9), cs1.k73, d.sqrt(d.div(d.max(0, 'x'), 100))), 'z'], 1);
}

function cam16Inverse(d, jchOrQch, cs, { fromQ = false, alpha = 1 } = {}) {
  let s1;
  if (!fromQ) {
    const p2 = d.add(d.mul(d.pos('x'), cs.awNbb, d.pow(d.max(1e-30, d.div(d.max(0, 'x'), 100)), d.div(1, cs.cz))), 0.305);
    const t = d.mul(d.pos('x'), d.pow(d.div(d.max(0, 'y'), d.max(1e-12, d.mul(d.sqrt(d.max(1e-12, d.div(d.max(0, 'x'), 100))), cs.k73))), d.num(1 / 0.9, 7)));
    s1 = d.rel(jchOrQch, 'xyz-d65', [p2, t, 'z'], d.pos(d.max('x', 'y')));
  } else {
    const p2 = d.add(d.mul('x', cs.awNbb), 0.305);
    const t = d.pow(d.div(d.max(0, 'y'), d.max(1e-12, d.mul(d.pow(d.max(1e-9, 'x'), d.mul(0.5, cs.cz)), cs.k73))), d.num(1 / 0.9, 7));
    s1 = d.rel(jchOrQch, 'xyz-d65', [p2, t, 'z'], 'alpha');
  }
  const hr = d.mul('z', d.num(DEG, 8));
  const dn = d.max(1e-9, d.add(
    d.mul(cs.p1, d.add(d.cos(d.add(hr, 2)), 3.8)),
    d.mul('y', d.add(d.mul(d.num(CAM16_DN_COS, 6), d.cos(hr)), d.mul(d.num(CAM16_DN_SIN, 6), d.sin(hr)))),
  ));
  // Exact identity: CAM16_K = 3.05 * 460 / 1403 === 1
  const s2 = d.rel(s1, 'xyz-d65', ['x', d.div(d.mul('x', 'y'), dn), 'z'], 'alpha');
  const s2b = d.rel(s2, 'xyz-d65', ['x', d.mul('y', d.cos(hr)), d.mul('y', d.sin(hr))], 'alpha');
  const s3 = d.rel(s2b, 'xyz-d65', CAM16_INV_OPP.map((row) => d.sub(dot3(d, row, ['x', 'y', 'z'], 6), 0.1)), 'alpha');
  const uncompCh = (ch) => d.mul(d.sign(ch), d.pow(d.div(d.mul(27.13, d.abs(ch)), d.max(1e-9, d.sub(400, d.abs(ch)))), d.num(1 / 0.42, 7)));
  const s4 = d.rel(s3, 'xyz-d65', [uncompCh(d.ch('x')), uncompCh(d.ch('y')), uncompCh(d.ch('z'))], 'alpha');
  const s4b = d.rel(s4, 'xyz-d65', [0, 1, 2].map((i) => d.div(d.ch('xyz'[i]), d.max(1e-12, d.mul(cs.fl, cs.vc.g[i])))), 'alpha');
  return d.rel(s4b, 'xyz-d65', M16_INV.map((row) => d.mul('alpha', dot3(d, row, ['x', 'y', 'z'], 6))), alpha);
}

function buildCam16VcDag() {
  const d = new Dag('cam16-vc');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: true });

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });

  const vc1 = buildVcSlot(d, 1, { targetCone: [1, 1, 1], defaultYw: 100, defaultLa: 31.830989, defaultYb: 20 });
  const vc2 = buildVcSlot(d, 2, { targetCone: [1, 1, 1], fromVc: vc1 });
  const cs1 = buildCam16Scalars(d, vc1);
  const cs2 = buildCam16Scalars(d, vc2);

  const jch = d.pin(cam16Forward(d, inSafe, cs1), { name: slots.color(), reason: 'c16-jch' });
  const jEdit = d.max(0, d.mul(d.add(d.input('--gamut-cam16-j', { kind: 'num', fallback: d.ch('x') }), d.input('--gamut-cam16-dj', { kind: 'num', defaultVal: 0 })), d.input('--gamut-cam16-j-scale', { kind: 'num', defaultVal: 1 })));
  const cEdit = d.max(0, d.mul(d.add(d.input('--gamut-cam16-c', { kind: 'num', fallback: d.ch('y') }), d.input('--gamut-cam16-dc', { kind: 'num', defaultVal: 0 })), d.input('--gamut-cam16-c-scale', { kind: 'num', defaultVal: 1 })));
  const hEdit = d.mod(d.add(d.input('--gamut-cam16-h', { kind: 'num', fallback: d.ch('z') }), d.input('--gamut-cam16-dh', { kind: 'num', defaultVal: 0 }), 360), 360);
  const edited = d.rel(jch, 'xyz-d65', [jEdit, cEdit, hEdit], 1);
  const xyzOut = cam16Inverse(d, edited, cs2, { fromQ: false, alpha: null });
  const out = d.keepAlpha(xyzOut, inSafe, { space: 'xyz-d65' });

  d.output('--gamut-out', out);
  d.output('--gamut-cam16-jch', jch);
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
    clsOpts: { selector: '.gamut-cam16-vc', prefix: '--gamut--z-', styleSelectMode: 'container-only', publicRegisters: [PUB_OUT_REG] },
    fnOpts: {
      fnName: '--gamut-cam16-vc',
      args: ['--gamut-in', '--gamut-to-surround none', '--gamut-to-la none', '--gamut-to-white none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

function buildHctVcDag() {
  const d = new Dag('hct-vc');
  const slots = slotAlloc();
  addVcTokensAndModifiers(d, { includeTo: false });

  const vc1 = buildVcSlot(d, 1, { targetCone: [1, 1, 1], defaultYw: 100, defaultLa: 11.725678, defaultYb: 18.418652 });
  const cs1 = buildCam16Scalars(d, vc1);

  const hIn = d.input('--gamut-hct-h', { kind: 'num', defaultVal: 0 });
  const cIn = d.input('--gamut-hct-c', { kind: 'num', defaultVal: 48 });
  const tIn = d.input('--gamut-hct-t', { kind: 'num', defaultVal: 50 });

  const T = d.clamp(0, tIn, 100);
  const yt = d.max(0, d.sub(d.pow(d.div(d.add(d.max(8, T), 16), 116), 3), d.mul(d.max(0, d.sub(8, T)), d.num(27 / 24389, 10))));
  const hctC = d.max(0, cIn);
  const hctH = d.mod(d.add(hIn, 360), 360);
  const tPos = d.pos(T);

  const q0 = d.clamp(1e-6, d.div(d.div(1220, d.add(1, d.mul(27.13, d.pow(d.max(1e-30, d.mul(cs1.fl, yt)), -0.42)))), cs1.awNbb), 1.5);
  const s0 = d.pin(d.color('xyz-d65', [q0, hctC, hctH], tPos), { name: slots.color(), reason: 'hct-s0' });

  const sFinal = d.loop(s0, (cur, k) => {
    const xyzGot = cam16Inverse(d, cur, cs1, { fromQ: true, alpha: 1 });
    const pair = d.mix('xyz-d65', d.rel(cur, 'xyz-d65', ['x', null, null], 1), d.rel(xyzGot, 'xyz-d65', [null, 'y', null], null));
    const qNext = d.clamp(
      1e-6,
      d.mul('x', d.pow(d.max(1e-9, d.div(d.max(1e-9, yt), d.max(1e-9, 'y'))), d.mul(0.42, d.sub(1, d.mul(0.0025, d.min(350, d.mul('x', cs1.awNbb))))))),
      1.5,
    );
    return d.pin(d.rel(pair, 'xyz-d65', [qNext, hctC, hctH], tPos), { name: slots.color(), reason: `hct-s${k + 1}` });
  }, 3);

  d.output('--gamut-out', cam16Inverse(d, sFinal, cs1, { fromQ: true, alpha: 1 }));
  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 4 },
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

export function compileSpacesBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildSpacesDags();
  const fnByPart = new Map();
  const byPart = {};

  const propMap = new Map(); // propName -> full @property rule string
  const rootDecls = new Map(); // propName -> expr
  const seenModifierRules = new Set();
  const ruleChunks = [];

  // Pass 1: schedule all 22 parts with content-addressed SSA naming (`--gamut--sp-*`) and collect
  // cross-part pure-channel relative-color bodies so PQ OETF/EOTF, atan2NumDeg, M16/OPP/JZ, and OkLab
  // hops emit ONCE per bundle.
  const scheds = new Map();
  const bundleRelCounts = new Map();
  const bundleRelOwners = new Map();
  for (const [partName, entry] of dags) {
    const { dag, scheduleOpts, clsOpts } = entry;
    const sched = scheduleDag(dag, scheduleOpts);
    scheds.set(partName, sched);
    lowerClass(dag, sched, { ...clsOpts, contentAddress: '--gamut--sp-', collectRelCounts: bundleRelCounts, collectRelOwners: bundleRelOwners });
  }
  const sharedRelMacros = new Map();
  const sharedRulesBySel = new Map();
  let srmIdx = 0;
  for (const [body, cnt] of bundleRelCounts) {
    const owners = bundleRelOwners.get(body);
    const hasHeavy = /\b(?:pow|exp|log)\(/.test(body);
    if (owners && owners.size >= 2 && cnt >= 2 && (hasHeavy || (cnt - 1) * body.length > 18 * (cnt + 1) + 12)) {
      const mName = `--gamut--srm${srmIdx++}`;
      sharedRelMacros.set(body, mName);
      const selKey = [...owners].sort().join(', ');
      let list = sharedRulesBySel.get(selKey);
      if (!list) sharedRulesBySel.set(selKey, list = []);
      list.push(`${mName}: ${body};`);
    }
  }
  for (const [selKey, decls] of sharedRulesBySel) {
    ruleChunks.push(`${selKey} { ${decls.join(' ')} }`);
  }

  // Pass 2: lower every part and collect base-rule & @container private declarations for cross-part sharing
  const partEntries = [];
  const baseDeclOwners = new Map(); // declStr -> Set<selector>
  const containerDeclOwners = new Map(); // `${cond}\0${declStr}` -> Set<selector>

  for (const [partName, entry] of dags) {
    const { dag, clsOpts, fnOpts, fnDag } = entry;
    const sched = scheds.get(partName);
    const classOut = lowerClass(dag, sched, { ...clsOpts, contentAddress: '--gamut--sp-', sharedRelMacros });
    let fnOut = null;
    if (fnOpts) {
      const fDag = fnDag ?? dag;
      const fSched = fnDag ? scheduleDag(fDag, entry.scheduleOpts) : sched;
      fnOut = lowerFn(fDag, fSched, pool, fnOpts);
    }
    if (fnOut) fnByPart.set(partName, fnOut.css);

    const mainSel = clsOpts.selector.trim();
    const lines = [];
    for (const line of classOut.css.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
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
      if (trimmed.startsWith(`${mainSel} { `) && trimmed.endsWith(' }')) {
        const decls = splitTopDecls(trimmed.slice(mainSel.length + 3, -2));
        for (const dec of decls) {
          if (dec.startsWith('--gamut--')) {
            let set = baseDeclOwners.get(dec);
            if (!set) baseDeclOwners.set(dec, set = new Set());
            set.add(mainSel);
          }
        }
        lines.push({ kind: 'main', sel: mainSel, decls });
        continue;
      }
      const cm = /^@container\s+([^{]+?)\s*\{\s*([^{]+?)\s*\{\s*(.+?)\s*\}\s*\}$/.exec(trimmed);
      if (cm && cm[2].trim() === mainSel) {
        const cond = cm[1].trim();
        const decls = splitTopDecls(cm[3]);
        for (const dec of decls) {
          if (dec.startsWith('--gamut--')) {
            const key = `${cond}\0${dec}`;
            let set = containerDeclOwners.get(key);
            if (!set) containerDeclOwners.set(key, set = new Set());
            set.add(mainSel);
          }
        }
        lines.push({ kind: 'container', cond, sel: mainSel, decls });
        continue;
      }
      lines.push({ kind: 'raw', text: line });
    }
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

  // Emit shared base declarations grouped by sorted selector set
  const sharedBaseBySel = new Map();
  const liftedBase = new Set();
  for (const [dec, owners] of baseDeclOwners) {
    if (owners.size < 2) continue;
    liftedBase.add(dec);
    const selKey = [...owners].sort().join(', ');
    let list = sharedBaseBySel.get(selKey);
    if (!list) sharedBaseBySel.set(selKey, list = []);
    list.push(`${dec};`);
  }
  for (const [selKey, decls] of sharedBaseBySel) {
    ruleChunks.push(`${selKey} { ${decls.sort().join(' ')} }`);
  }

  // Emit shared @container declarations grouped by (cond, sorted selector set)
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
      } else if (item.kind === 'main') {
        const rem = item.decls.filter((d) => !liftedBase.has(d));
        if (rem.length) outLines.push(`${item.sel} { ${rem.map((d) => `${d};`).join(' ')} }`);
      } else if (item.kind === 'container') {
        const rem = item.decls.filter((d) => !liftedContainer.has(`${item.cond}\0${d}`));
        if (rem.length) outLines.push(`@container ${item.cond} { ${item.sel} { ${rem.map((d) => `${d};`).join(' ')} } }`);
      }
    }
    if (outLines.length) ruleChunks.push(outLines.join('\n'));
  }
  for (const [gKey, decls] of sharedContainer) {
    const [cond, selKey] = gKey.split('\0');
    ruleChunks.push(`@container ${cond} { ${selKey} { ${decls.sort().join(' ')} } }`);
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
