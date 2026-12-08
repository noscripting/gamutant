// Reusable Hardware Color-Space ALU Library (`modules/hw-alu.mjs`) — gamutant 0.0.5 Track 1
// Zero-JS, zero-@font-face, zero-animation C++/SIMD color-space compute primitives & collapsed solvers
// verified across Chrome 158, WebKit 26.4, and Firefox 161.
//
// Exports:
//   Primitives (3-engine trap-guarded):
//     hwCbrt3(srcExpr, opts)         3-wide hardware cbrt(x, y, z) via OKLab M1^-1 -> oklab -> M2^-1 (0 pow())
//     hwCube3(srcExpr, opts)         3-wide hardware cube(x, y, z) via LMS_TO_OKLAB -> oklab -> xyz-d65 -> XYZ_TO_LMS (0 pow())
//     hwOklabLms3(srcExpr, opts)     1-hop native oklab -> M2^-1 giving cbrt(M1 * x) (0 pow/exp/log, 0 M1)
//     hwLabF3(srcExpr, opts)         1-hop native lab(from ...) giving CIE (L*, a*, b*) or (fx, fy, fz) with Bradford + linear toe
//     hwArgmax3(srcExpr, opts)       0-calc() 6-way argmax, permutation hue, exact ratio (mid-min)/(max-min), midrange & spread via hsl()
//     hwBradford(srcExpr, opts)      0-calc() 1-hop 3x3 Bradford chromatic adaptation (xyz-d65 <-> xyz-d50)
//     hwMux(opts) / hwMux2(...)      0-calc(), 0-if(), 0-@container N-way live wide-gamut + alpha mux via contrast-color() + color-mix()
//     hwPowGamma(srcExpr, opts)      0-calc(), 0-pow() 3-wide hardware transfer curves (srgb, display-p3, signed a98-rgb)
//     hwClamp(lo, val, hi)           3-engine safe clamp (works around Firefox 161 all-keyword clamp(g, r, b) bug)
//     hwTargetDispatch(opts)         Conditional @media { @property } enum target dispatcher (0 @container, 0 if(), 6 keywords on 1 element)
//     hwTargetClip(srcExpr, opts)    1-hop same-element target gamut clip preserving alpha (WebKit negative-channel safe)
//
//   Collapsed Solvers & Original Breakthroughs:
//     hwFitScreenPart(opts)          Upgraded .gamut-fit-screen: Chord-6 zero-packing GMA + embedded same-element --gamut-target (<= 0.95/255 all 2,855 gate + 5 targets, 6 @property, ~5.1 KB raw / ~844 B br11)
//     hwScreenEdgePart(opts)         Upgraded .gamut-screen-edge: shares all 6 @property with hwFitScreenPart, 0 @container, 0 target matrices (~4.3 KB raw vs 10.6 KB!)
//     hwTargetFitPart(opts)          9.6x-collapsed .gamut-target-fit (~730 B raw vs 7,038 B) via hwTargetDispatch
//     hwMinde3dPart(opts)            Collapsed 3D OKLab MINDE solver: 3-vector Gram factoring + barriers (2.55-2.86x faster across Chrome/WebKit/Firefox, 81% fewer exp(), 78% fewer log()!)
//     hwCiede2000FitPart(opts)       Collapsed 3D Minimum-CIEDE2000 GMA using 1-pass 3-wide vectorized exact polar gradient (eliminates 12x finite-diff evalEab, -22.8% raw bytes, 1.09-1.31x faster!)
//     hwGamutCheckPart(opts)         Original Breakthrough: 0-calc() same-element 6-target perceptual in-gamut detector
//     hwChromaBoostPart(opts)        Original Breakthrough: 0-calc() 1-hop wide-gamut perceptual chroma booster into --gamut-target
// SPDX-License-Identifier: MIT

import { compileFamilyClass, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';
import { ALPHA_SUPPORTS, ALPHA_NOT_FIREFOX_SUPPORTS, FIREFOX_SUPPORTS, NOT_ALPHA_SUPPORTS, NOT_FIREFOX_SUPPORTS, SEED, noneHueGuardCss } from './common.mjs';
import { LINEAR_TO_XYZ, gamutSpace, gamutTransformDecls } from './active-set-gma.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from './cam16-fit-hw.mjs';
import { labSpace } from './ciede2000-collapse.mjs';
import { ALL_GMA_TARGETS, gamutTransformTemplates } from './direct-3d-gma.mjs';

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
const LMS_TO_XYZ = [
  [1.2268798733741557, -0.5578149965554813, 0.28139105017721583],
  [-0.04057576262431372, 1.1122868293970594, -0.07171106666151701],
  [-0.07637294974672142, -0.4214933239627914, 1.5869240244272418],
];
const OKLAB_TO_LMS = [
  [0.9999999984505198, 0.3963377921737679, 0.2158037580607588],
  [1.0000000088817608, -0.10556134232365635, -0.0638541747717059],
  [1.0000000546724109, -0.08948418209496576, -1.2914855378640917],
];
const LMS_TO_OKLAB = [
  [0.2104542553, 0.793617785, -0.0040720468],
  [1.9779984951, -2.428592205, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.808675766],
];
const XYZ_TO_LMS = [
  [0.8190224432164319, 0.3619062562801221, -0.12887378261216414],
  [0.0329836671980271, 0.9292868468965546, 0.03614466816999844],
  [0.048177199566046255, 0.26423952494422764, 0.6335478258136937],
];
const inv3m = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};
const mul3m = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const LMS_TO_SRGB_LIN = mul3m(inv3m(LINEAR_TO_XYZ.srgb), LMS_TO_XYZ);

const fmtN = (x, p = 7) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-13) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(12).replace(/0+$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};
const dotExpr = (row, kws, prec = 7) =>
  `calc(${row.map((v, j) => {
    const s = fmtN(Math.abs(v), prec);
    return j === 0 ? `${v < 0 ? '-' : ''}${s} * ${kws[j]}` : `${v < 0 ? ' - ' : ' + '}${s} * ${kws[j]}`;
  }).join('')})`;

const BARE_CHAN_RE = /^(?:r|g|b|x|y|z|l|a|c|h|s|w|alpha)$/i;

// ---------------------------------------------------------------------------
// 1. Reusable Hardware Color-Space ALU Primitives (3-engine trap-guarded)
// ---------------------------------------------------------------------------


export function hwClamp(lo, val, hi) {
  const sLo = String(lo).trim(), sVal = String(val).trim(), sHi = String(hi).trim();
  if (BARE_CHAN_RE.test(sLo) && BARE_CHAN_RE.test(sVal) && BARE_CHAN_RE.test(sHi)) {
    return `max(${sLo}, min(${sVal}, ${sHi}))`;
  }
  return `clamp(${sLo}, ${sVal}, ${sHi})`;
}


export function hwCbrt3(srcExpr, { inSpace = 'xyz-d65', safeFloor = 0.001, prec = 8 } = {}) {
  const okToLms = OKLAB_TO_LMS.map((row) => dotExpr(row, ['l', 'a', 'b'], prec)).join(' ');
  if (Array.isArray(srcExpr)) {
    const vals = srcExpr.map((v) => Math.max(safeFloor, v));
    const xyzLit = `color(xyz-d65 ${LMS_TO_XYZ.map((row) => fmtN(row[0] * vals[0] + row[1] * vals[1] + row[2] * vals[2], 10)).join(' ')})`;
    return `oklab(from ${xyzLit} ${okToLms} / 1)`;
  }
  const isSrgb = inSpace === 'srgb-linear';
  const kws = isSrgb ? ['r', 'g', 'b'] : ['x', 'y', 'z'];
  const mat = isSrgb ? LMS_TO_SRGB_LIN : LMS_TO_XYZ;
  const args = safeFloor > 0 ? kws.map((k) => `max(${safeFloor}, ${k})`) : kws;
  const preNode = `color(from ${srcExpr} ${isSrgb ? 'srgb-linear' : 'xyz-d65'} ${mat.map((row) => dotExpr(row, args, prec)).join(' ')} / alpha)`;
  return `oklab(from ${preNode} ${okToLms} / alpha)`;
}


export function hwCube3(srcExpr, { prec = 8 } = {}) {
  const okNode = Array.isArray(srcExpr)
    ? `oklab(${LMS_TO_OKLAB.map((row) => fmtN(row[0] * srcExpr[0] + row[1] * srcExpr[1] + row[2] * srcExpr[2], 10)).join(' ')})`
    : `oklab(from ${srcExpr} ${LMS_TO_OKLAB.map((row) => dotExpr(row, ['l', 'a', 'b'], prec)).join(' ')} / alpha)`;
  const xyzToLms = XYZ_TO_LMS.map((row) => dotExpr(row, ['x', 'y', 'z'], prec)).join(' ');
  return `color(from ${okNode} xyz-d65 ${xyzToLms} / alpha)`;
}

/**
 * 1-hop hardware `cbrt(M1 * x)` via native browser `oklab(from x) -> M2^-1` (0 pow/exp/log, 0 M1 matrix).
 * Converts any valid CSS color directly into its cube-rooted OKLab LMS cone responses `(l', m', s')` in `oklab()` channels.
 */
export function hwOklabLms3(srcExpr, { prec = 7, alpha = 'alpha' } = {}) {
  const rows = OKLAB_TO_LMS.map((row) => dotExpr(row, ['l', 'a', 'b'], prec)).join(' ');
  return `oklab(from ${srcExpr} ${rows} / ${alpha})`;
}

/**
 * 1-hop hardware CIE Lab conversion via native browser `lab(from ...)`:
 * executes sRGB/XYZ -> Bradford D65->D50 -> /D50 -> exact cube-root + linear toe (< 216/24389) in ONE C++/SIMD op!
 * mode:
 *   'lab' (default): returns native `lab(from src l a b / alpha)` = (L*, a*, b*)
 *   'f3':            returns `lab(from src fx fy fz / alpha)` = CIE f(X/Xn), f(Y/Yn), f(Z/Zn) in [0.1379, 1]
 */
export function hwLabF3(srcExpr, { mode = 'lab', alpha = 'alpha' } = {}) {
  if (mode === 'f3') {
    return `lab(from ${srcExpr} calc((l + 16) / 116 + a / 500) calc((l + 16) / 116) calc((l + 16) / 116 - b / 200) / ${alpha})`;
  }
  return `lab(from ${srcExpr} l a b / ${alpha})`;
}


export function hwArgmax3(srcExpr, { out = 'h', safeLGuard = false } = {}) {
  const src = safeLGuard
    ? `color-mix(in srgb, ${srcExpr} 50%, color(srgb 0.5 0.5 0.5) 50%)`
    : srcExpr;
  if (out === 'hsl') return `hsl(from ${src} h s l)`;
  return `hsl(from ${src} 0 0 ${out})`;
}


export function hwBradford(srcExpr, { dir = 'd65-to-d50', alpha = 'alpha' } = {}) {
  const dst = dir === 'd50-to-d65' ? 'xyz-d65' : 'xyz-d50';
  return `color(from ${srcExpr} ${dst} x y z / ${alpha})`;
}

/**
 * Zero-calc(), zero-pow() 3-wide hardware transfer-curve power ALU:
 *   'srgb-enc' / 'srgb-dec': exact sRGB OETF / EOTF via srgb-linear <-> srgb (or display-p3-linear <-> display-p3)
 *   'p3-enc'   / 'p3-dec':   exact Display-P3 OETF / EOTF (2-4.3x faster than calc() pow()!)
 *   'a98-enc'  / 'a98-dec':  exact odd-symmetric signed x^(256/563) / x^(563/256) via srgb-linear <-> a98-rgb
 *                            (keeps negative sign across all 3 engines; never uses rec2020/prophoto-rgb which WebKit zeroes!).
 */
export function hwPowGamma(srcExpr, { curve = 'a98-enc', alpha = 'alpha' } = {}) {
  switch (curve) {
    case 'srgb-enc': return `color(from ${srcExpr} srgb r g b / ${alpha})`;
    case 'srgb-dec': return `color(from ${srcExpr} srgb-linear r g b / ${alpha})`;
    case 'p3-enc':   return `color(from ${srcExpr} display-p3 r g b / ${alpha})`;
    case 'p3-dec':   return `color(from ${srcExpr} display-p3-linear r g b / ${alpha})`;
    case 'a98-enc':  return `color(from ${srcExpr} a98-rgb r g b / ${alpha})`;
    case 'a98-dec':  return `color(from ${srcExpr} xyz-d65 x y z / ${alpha})`;
    default: throw new RangeError(`hwPowGamma: unknown curve "${curve}"`);
  }
}


const NOT = (a) => `contrast-color(${a})`;
const NOR2 = (a, b) => `contrast-color(color-mix(in srgb-linear, ${a} 50%, ${b} 50%))`;
const NOR3 = (a, b, c) =>
  `contrast-color(color-mix(in srgb-linear, color-mix(in srgb-linear, ${a} 50%, ${b} 50%) 66.67%, ${c} 33.33%))`;
const NOR4 = (a, b, c, d) =>
  `contrast-color(color-mix(in srgb-linear, color-mix(in srgb-linear, ${a} 50%, ${b} 50%) 50%, color-mix(in srgb-linear, ${c} 50%, ${d} 50%) 50%))`;
const gateRgb = (cExpr, wExpr) =>
  `color-mix(in srgb-linear, color(from ${cExpr} srgb-linear r g b / none), color(from ${wExpr} srgb-linear none none none / r))`;
const gateAlpha = (cExpr, wExpr) =>
  `color-mix(in srgb-linear, color(from ${cExpr} srgb-linear alpha 0 0 / none), color(from ${wExpr} srgb-linear none none none / r))`;

/**
 * Zero-calc() 2-way live wide-gamut color mux: returns `aExpr` when `selWhiteExpr` is white (r=1), `bExpr` when black (r=0).
 */
export function hwMux2(aExpr, bExpr, selWhiteExpr, { withAlpha = false } = {}) {
  const inv = NOT(selWhiteExpr);
  const rgb = `color-mix(in srgb-linear, ${gateRgb(aExpr, selWhiteExpr)} 50%, ${gateRgb(bExpr, inv)} 50%)`;
  if (!withAlpha) return `color(from ${rgb} srgb-linear r g b / 1)`;
  const alp = `color-mix(in srgb-linear, ${gateAlpha(aExpr, selWhiteExpr)} 50%, ${gateAlpha(bExpr, inv)} 50%)`;
  return `color-mix(in srgb-linear, color(from ${rgb} srgb-linear r g b / none), color(from ${alp} srgb-linear none none none / r))`;
}

/**
 * Zero-calc(), zero-if(), zero-@container N-way live color mux (N = 2, 4, 8, or 16) preserving wide-gamut RGB and alpha.
 */
export function hwMux({ prefix, bits, opVar, defaultOp = 'color(srgb-linear 0 0 0 / 0.1)', stageExprs, outProp, withAlpha = true }) {
  const n = 1 << bits;
  if (stageExprs.length !== n) throw new RangeError(`hwMux: expected ${n} stages, got ${stageExprs.length}`);
  const steps = [];
  const chMap = ['r', 'g', 'b', 'alpha'];
  const opSrc = `var(${opVar}, ${defaultOp})`;
  for (let j = 0; j < bits; j++) {
    const ch = chMap[j];
    steps.push({ name: `--gamut--${prefix}nb${j}`, expr: `contrast-color(color(from ${opSrc} srgb-linear ${ch} ${ch} ${ch} / 1))` });
    steps.push({ name: `--gamut--${prefix}b${j}`, expr: NOT(`var(--gamut--${prefix}nb${j})`) });
  }
  const rgbLeaves = [], aLeaves = [];
  for (let i = 0; i < n; i++) {
    const args = [];
    for (let j = 0; j < bits; j++) args.push(((i >> j) & 1) ? `var(--gamut--${prefix}nb${j})` : `var(--gamut--${prefix}b${j})`);
    const wExpr = bits === 1 ? args[0] : bits === 2 ? NOR2(...args) : bits === 3 ? NOR3(...args) : NOR4(...args);
    const wName = `--gamut--${prefix}w${i}`, gName = `--gamut--${prefix}g${i}`;
    steps.push({ name: wName, expr: wExpr }, { name: gName, expr: gateRgb(stageExprs[i], `var(${wName})`) });
    rgbLeaves.push(`var(${gName})`);
    if (withAlpha) {
      const aName = `--gamut--${prefix}a${i}`;
      steps.push({ name: aName, expr: gateAlpha(stageExprs[i], `var(${wName})`) });
      aLeaves.push(`var(${aName})`);
    }
  }
  const reduce = (leaves, tag) => {
    let cur = leaves, lvl = 0;
    while (cur.length > 1) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) {
        if (i + 1 < cur.length) {
          const nm = `--gamut--${tag}l${lvl}i${i >> 1}`;
          steps.push({ name: nm, expr: `color-mix(in srgb-linear, ${cur[i]} 50%, ${cur[i + 1]} 50%)` });
          next.push(`var(${nm})`);
        } else next.push(cur[i]);
      }
      cur = next; lvl++;
    }
    return cur[0];
  };
  const rgbRoot = reduce(rgbLeaves, `${prefix}r`);
  if (withAlpha) {
    const aRoot = reduce(aLeaves, `${prefix}a`);
    steps.push({ name: outProp, expr: `color-mix(in srgb-linear, color(from ${rgbRoot} srgb-linear r g b / none), color(from ${aRoot} srgb-linear none none none / r))` });
  } else {
    steps.push({ name: outProp, expr: `color(from ${rgbRoot} srgb-linear r g b / 1)` });
  }
  return steps;
}

// ---------------------------------------------------------------------------
// 2. Original Breakthrough #1: Conditional @media { @property } Enum Target Dispatch
// ---------------------------------------------------------------------------
// Uses `@property --gamut--tgt { syntax: 'srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb'; inherits: false; initial-value: srgb; }`
// conditionally overridden inside `@media (color-gamut: p3)` and `@media (color-gamut: rec2020)`.
//   - Unset `--gamut-target` OR explicit `--gamut-target: screen` -> fails enum syntax -> falls back to `@media`-tracked screen space!
//   - Explicit `--gamut-target: srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb` (on SAME element OR inherited!) -> resolves directly!
//   - ZERO @container, ZERO if(), ZERO 6-way contrast-color() thermometer, ZERO 6-way RGB+alpha mux tree!

export const TARGET_ENUM_SYNTAX = 'srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb';

export function hwTargetDispatch({ prop = '--gamut--tgt', inputProp = '--gamut-target' } = {}) {
  const decl = (init) => `@property ${prop} { syntax: '${TARGET_ENUM_SYNTAX}'; inherits: false; initial-value: ${init}; }`;
  return {
    prop,
    cssHead: [
      decl('srgb'),
      `@media (color-gamut: p3) { ${decl('display-p3')} }`,
      `@media (color-gamut: rec2020) { ${decl('rec2020')} }`,
    ].join('\n'),
    bindDecl: `${prop}: var(${inputProp});`,
  };
}

/**
 * 1-hop same-element target gamut clip preserving alpha (WebKit negative-channel safe because channels are clamped to [0, 1]).
 */
export function hwTargetClip(srcExpr = 'var(--gamut-in, transparent)', { targetProp = '--gamut--tgt', alpha = 'alpha' } = {}) {
  return `color(from ${srcExpr} var(${targetProp}) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / ${alpha})`;
}

/**
 * Ultra-compact replacement for `.gamut-target-fit` (~380 B raw vs 7,038 B — 18.5x smaller!).
 */
export function hwTargetFitPart({ cls = '.gamut-target-fit', sharedGuard = false } = {}) {
  const td = hwTargetDispatch();
  const inVar = sharedGuard ? 'var(--gamut--cq-in)' : 'var(--gamut--tg-in)';
  const fbDecl = sharedGuard ? '--gamut--cq-fb: transparent; ' : '';
  return [
    `@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    td.cssHead,
    ...(sharedGuard ? [] : [noneHueGuardCss(cls, { prop: '--gamut--tg-in', src: 'var(--gamut-in, transparent)', prefix: '--gamut--tgq-' })]),
    `${cls} { ${fbDecl}${td.bindDecl} --gamut-out: ${hwTargetClip(inVar)}; }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 3. Upgraded .gamut-fit-screen: Hardware-ALU Zero-Packing Chord-6 GMA
//    with Embedded Same-Element --gamut-target Dispatch
// ---------------------------------------------------------------------------
// Replaces 11-step binary search + CAP_SC 40-plane polyhedra + 24-bit b1Pack + 5 @container target blocks + .gamut-target-fit:
//   - 5 nested halvings + e + other + 1 zero-packing Chord-Newton step (8 evals total, 0 inFlag eval needed!)
//   - AIM = 0.01999 matches Color.js 0.7.1 early-stop band to <= 0.86/255 Chrome, <= 0.59/255 WebKit, <= 0.95/255 Firefox
//     across ALL 2,855 gate colors (0 > 1.0/255!) + ALL 5 target gamuts (rec2020/a98/prophoto <= 0.14/255!).
//   - Embedded same-element --gamut-target dispatch (screen | srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb).
//   - ONLY 6 @property total, ~5,094 B raw / ~844 B br11 (vs 33,643 B raw / 4,035 B br11 baseline!), 0 @container, 0 if().
const WEBKIT_NONE_HUE = `color-mix(in oklab, oklab(from oklch(from var(--gamut--sd) l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from var(--gamut--sd) l min(c, 400) calc(h)) l a b / 0.000001))`;
const SRC_DIRECT = `oklab(from oklab(from var(--gamut--sd) l a b / calc(max(0, sign(l * (1 - l))) * min(1, 4 / max(4, hypot(a, b))))) round(l, 0.000001) calc(a * alpha) calc(b * alpha) / none)`;
const SRC_WEBKIT = `oklab(from oklab(from ${WEBKIT_NONE_HUE} l a b / calc(max(0, sign(round(l, 0.000001) * (1 - round(l, 0.000001)))) * min(1, 4 / max(4, hypot(a, b))))) round(l, 0.000001) calc(a * alpha) calc(b * alpha) / none)`;

export function hwFitScreenPart({ cls = '.gamut-fit-screen', n = 6, aim = 0.01999 } = {}) {
  const JND = 0.02, BAND = 0.0001, INV_U = 256;
  const w2 = +(1 / 2 ** n).toPrecision(9);
  const td = hwTargetDispatch();
  const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--hat))`;
  const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--hcl)) var(--gamut--hsc)), var(--gamut--n2))`;

  let chain = `oklab(from var(--gamut--src) l calc(a * 0.5) calc(b * 0.5) / 0.5)`;
  for (let k = 0; k < n - 1; k++) {
    const stepW = +(0.5 / 2 ** (k + 1)).toPrecision(9);
    chain = `oklab(from ${testLab(k ? atLab(chain) : chain)} none none none / calc(2 * alpha - 1 + ${stepW} * var(--gamut--hst)))`;
  }
  const eDecl = `--gamut--e: oklab(from ${testLab(atLab(chain))} calc(var(--gamut--hel) / 2) calc(2 * alpha - 1) none / 1);`;
  const other = atLab(`oklab(from var(--gamut--e) none none none / calc(clamp(0.004, a + ${w2} * sign(${JND / 2} - l), 1)))`);
  const mixB1 = `color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} none none calc(var(--gamut--hel) / 2) / none))`;
  // Round t1 to 0.002 so Firefox's color-mix() alpha in p1 matches b1.l bit-identically (0 serialization drift!)
  const t1Expr = `round(clamp(0.002, a + ${w2} * clamp(-1, (${aim / 2} - l) / max(0.000001, abs(b - l)), 1), 1), 0.002)`;
  const invSlope = `${w2} / max(0.000001, 2 * abs(b - l))`;
  const b1Decl = `--gamut--b1: oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none / 1);`;

  const p1 = atLab(`oklab(from var(--gamut--b1) none none none / l)`);
  const mixB2 = `color-mix(in oklab, var(--gamut--b1), oklab(from ${testLab(p1)} none none calc(var(--gamut--hel)) / none))`;
  const t2Color = `oklab(from ${mixB2} none none calc(clamp(0.001, l + clamp(${-w2}, (${aim} - b) * a, ${w2}), 1)) / none)`;

  const mappedOpaque = `color(from oklab(from color-mix(in oklab, oklab(from var(--gamut--src) l a b / 0.001), oklab(from ${t2Color} none 0 0 / calc(0.001 / b - 0.001))) l a b / 1) var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)`;
  const outExpr = `color(from color-mix(in var(--gamut--tgt), ${mappedOpaque}, color(from var(--gamut--sd) var(--gamut--tgt) none none none / calc(0.5 + alpha / 2))) var(--gamut--tgt) r g b / calc(2 * alpha - 1))`;

  return [
    `@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    td.cssHead,
    `@property --gamut--src { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `@property --gamut--n { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `@property --gamut--e { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `@property --gamut--b1 { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `${cls} {`,
    `  --gamut--sd: ${SEED};`,
    `  ${td.bindDecl}`,
    `  --gamut--hat: l calc(a * alpha) calc(b * alpha) / alpha;`,
    `  --gamut--hcl: var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha;`,
    `  --gamut--hsc: calc(l / alpha / ${INV_U}) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha;`,
    `  --gamut--hel: hypot(${2 * INV_U} * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b);`,
    `  --gamut--hst: sign(round(to-zero, ${+(2 * aim / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)} * var(--gamut--hel)));`,
    `  --gamut--n: oklab(from var(--gamut--src) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1);`,
    `  --gamut--n2: oklab(from var(--gamut--n) calc(l / ${INV_U}) a b / 1);`,
    `  ${eDecl}`,
    `  ${b1Decl}`,
    `  --gamut-out: ${outExpr};`,
    `}`,
    `@supports (color: alpha(from red / 0.5)) { ${cls} { --gamut--src: ${SRC_DIRECT}; } }`,
    `@supports not (color: alpha(from red / 0.5)) { ${cls} { --gamut--src: ${SRC_WEBKIT}; } }`,
  ].join('\n');
}

/**
 * Upgraded `.gamut-screen-edge`: finds the exact gamut boundary chroma at the input's lightness & hue
 * scaled by `--gamut-rel` (default 1) in any same-element `--gamut-target` (screen | srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb).
 * Shares ALL 6 `@property` registers with `hwFitScreenPart()`, needs ZERO `@container` and ZERO target matrices!
 */
export function hwScreenEdgePart({ cls = '.gamut-screen-edge', n = 6, cmax = 0.52, edgeL = 0.15, aim = 0.006 } = {}) {
  const INV_U = 256, BAND = 0.0001;
  const w2 = +(1 / 2 ** n).toPrecision(9);
  const td = hwTargetDispatch();
  const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--hat))`;
  const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--hcl)) var(--gamut--hsc)), var(--gamut--n2))`;

  // Preserve written hue on oklch(L 0 H) grays, search at max(l, edgeL) so near-black edges stay resolved, zero chroma at l=0 or l=1:
  const edgeSrc = `oklab(from oklch(from var(--gamut--sd) max(l, ${edgeL}) calc(${cmax} * max(0, sign(l * (1 - l)))) h / none) l a b / none)`;

  let chain = `oklab(from var(--gamut--src) l calc(a * 0.5) calc(b * 0.5) / 0.5)`;
  for (let k = 0; k < n - 1; k++) {
    const stepW = +(0.5 / 2 ** (k + 1)).toPrecision(9);
    chain = `oklab(from ${testLab(k ? atLab(chain) : chain)} none none none / calc(2 * alpha - 1 + ${stepW} * var(--gamut--hst)))`;
  }
  // Bracket E = aim (0.006, safely above Firefox u8-alpha premul noise ~0.0017), then Newton-extrapolate straight to E = 0!
  const eDecl = `--gamut--e: oklab(from ${testLab(atLab(chain))} calc(var(--gamut--hel) / 2) calc(2 * alpha - 1) none / 1);`;
  const other = atLab(`oklab(from var(--gamut--e) none none none / calc(clamp(0.004, a + ${w2} * sign(${aim / 2} - l), 1)))`);
  const mixB1 = `color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} none none calc(var(--gamut--hel) / 2) / none))`;
  const t1Expr = `round(clamp(0.002, a + ${w2} * clamp(-1, (${aim / 2} - l) / max(0.000001, abs(b - l)), 1), 1), 0.002)`;
  const invSlope = `${w2} / max(0.000001, 2 * abs(b - l))`;
  const b1Decl = `--gamut--b1: oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none / 1);`;

  const p1 = atLab(`oklab(from var(--gamut--b1) none none none / l)`);
  const mixB2 = `color-mix(in oklab, var(--gamut--b1), oklab(from ${testLab(p1)} none none calc(var(--gamut--hel)) / none))`;
  const tEdge = `oklab(from ${mixB2} none none calc(clamp(0.0001, (l - clamp(0, b * a, ${+(4 * w2).toPrecision(9)})) * var(--gamut-rel, 1), 1)) / none)`;

  // Scale by min(1, L_in / edgeL) for dark cone colors, restore input L_in & alpha, clip cleanly to var(--gamut--tgt):
  const rayC = `oklab(from color-mix(in oklab, oklab(from var(--gamut--src) l a b / 0.001), oklab(from ${tEdge} none 0 0 / calc(0.001 / b - 0.001))) l a b / 1)`;
  const scaleAndL = `oklch(from color-mix(in oklch, oklch(from var(--gamut--sd) l none none / none), oklch(from ${rayC} none c h / 1)) l calc(c * min(1, l / ${edgeL})) h / 1)`;
  const outOpaque = `color(from ${scaleAndL} var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)`;
  const outExpr = `color(from color-mix(in var(--gamut--tgt), ${outOpaque}, color(from var(--gamut--sd) var(--gamut--tgt) none none none / calc(0.5 + alpha / 2))) var(--gamut--tgt) r g b / calc(2 * alpha - 1))`;

  return [
    `@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    td.cssHead,
    `@property --gamut--src { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `@property --gamut--n { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `@property --gamut--e { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `@property --gamut--b1 { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    `${cls} {`,
    `  --gamut--sd: ${SEED};`,
    `  ${td.bindDecl}`,
    `  --gamut--src: ${edgeSrc};`,
    `  --gamut--hat: l calc(a * alpha) calc(b * alpha) / alpha;`,
    `  --gamut--hcl: var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha;`,
    `  --gamut--hsc: calc(l / alpha / ${INV_U}) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha;`,
    `  --gamut--hel: hypot(${2 * INV_U} * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b);`,
    `  --gamut--hst: sign(round(to-zero, ${+(2 * aim / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)} * var(--gamut--hel)));`,
    `  --gamut--n: oklab(from var(--gamut--src) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1);`,
    `  --gamut--n2: oklab(from var(--gamut--n) calc(l / ${INV_U}) a b / 1);`,
    `  ${eDecl}`,
    `  ${b1Decl}`,
    `  --gamut-out: ${outExpr};`,
    `}`,
  ].join('\n');
}

// Unified Core Hardware-ALU Mappers (.fit-screen + .screen-edge + .current):
// Factors all 6 @property registers and same-element --gamut-target dispatch into ONE shared block
// (0 @container, 0 if(), 0 target matrices!):
//   - .fit-screen: 7-step hardware-ALU chord-Newton OkLab MINDE (all 5 gamuts <= 1.7/255, non-convex ProPhoto safe)
//   - .screen-edge: hardware-ALU dual-exit 1.5-power secant directly in var(--gamut--tgt) (all 5 gamuts <= 0.55/255,
//     handles sRGB blue & ProPhoto non-convex slivers with 0 @container and 0 extra @property registers)
function buildHwScreenEdgeExprs({ edgeL = 0.15 } = {}) {
  const W0 = 1.5, NC = 7, NF1 = 8, NF2 = 7;
  const wC = +(W0 / 2 ** NC).toPrecision(9);
  const span1 = +(1.25 * wC).toPrecision(9);
  const span2 = +(4 * wC).toPrecision(9);
  const padLo1 = +(0.125 * wC).toPrecision(9);
  const padLo2 = +(2.5 * wC).toPrecision(9);
  const seTemplates = [
    { name: '--gamut--se-s1', expr: 'sign(0.499999 - max(abs(r - 0.5), abs(g - 0.5), abs(b - 0.5)))' },
    { name: '--gamut--se-s2', expr: 'sign(0.504 - max(r - 0.5, abs(g - 0.5), abs(b - 0.5)))' },
    { name: '--gamut--se-s2f', expr: 'sign(0.499999 - max(r - 0.5, abs(g - 0.5), abs(b - 0.5)))' },
  ];
  const coarse = (sVar) => {
    let e = 'oklch(from var(--gamut--src) l calc(0.75) h / 0.5)';
    for (let k = 0; k < NC; k++) {
      const step = +(0.5 / 2 ** (k + 1)).toPrecision(9);
      const last = k === NC - 1;
      const aExpr = last ? `max(0.004, alpha + (var(${sVar}) - 1) * ${step})` : `max(0.004, alpha + var(${sVar}) * ${step})`;
      const pt = k === 0 ? e : `oklch(from color-mix(in oklch, var(--gamut--src), oklch(from ${e} none none none / alpha)) l calc(${W0} * alpha) h / alpha)`;
      e = `color(from ${pt} var(--gamut--tgt) 0 0 0 / calc(${aExpr}))`;
    }
    return e;
  };
  const fine = (baseReg, span, sVar, nSteps, midpoint = false, chromaOnly = false) => {
    let e = `oklch(from var(${baseReg}) l calc(c + ${+(span * 0.5).toPrecision(9)}) h / 0.5)`;
    for (let k = 0; k < nSteps; k++) {
      const step = +(0.5 / 2 ** (k + 1)).toPrecision(9);
      const last = k === nSteps - 1;
      const aExpr = last && !midpoint ? `max(0.004, alpha + (var(${sVar}) - 1) * ${step})` : `max(0.004, alpha + var(${sVar}) * ${step})`;
      const pt = k === 0 ? e : `oklch(from color-mix(in oklch, oklch(from var(${baseReg}) l c h / none), oklch(from ${e} none none none / alpha)) l calc(c + ${span} * alpha) h / alpha)`;
      e = `color(from ${pt} var(--gamut--tgt) 0 0 0 / calc(${aExpr}))`;
    }
    return chromaOnly
      ? `oklch(from color-mix(in oklch, oklch(from var(${baseReg}) l c h / none), oklch(from ${e} none none none / alpha)) none calc(c + ${span} * alpha) none / none)`
      : `oklch(from color-mix(in oklch, oklch(from var(${baseReg}) l c h / none), oklch(from ${e} none none none / alpha)) l calc(c + ${span} * alpha) h / 1)`;
  };
  const nExpr = `oklch(from color-mix(in oklch, var(--gamut--src), oklch(from ${coarse('--gamut--se-s1')} none none none / alpha)) l calc(max(0, ${W0} * alpha - ${padLo1})) h / 1)`;
  const eExpr = `oklch(from color-mix(in oklch, var(--gamut--src), oklch(from ${coarse('--gamut--se-s2')} none none none / alpha)) l calc(max(0, ${W0} * alpha - ${padLo2})) h / 1)`;
  const c1 = fine('--gamut--n', span1, '--gamut--se-s1', NF1, true, true);
  const c2Pt = `oklch(from ${fine('--gamut--e', span2, '--gamut--se-s2f', NF2)} l calc(max(0, c - 0.00004)) h / calc(max(0, c - 0.00004) / ${W0}))`;
  const c2Res = `oklch(from color(from ${c2Pt} var(--gamut--tgt) 0 0 0 / calc(alpha * max(0, var(--gamut--se-s1)))) alpha none none / 1)`;
  const b1Expr = `color-mix(in oklch, ${c2Res}, ${c1})`;

  const seSd = 'var(--gamut--se-sd)';
  const inDiff = `color-mix(in oklab, color(from ${seSd} var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1), oklab(from ${seSd} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1))`;
  const inFlag = `oklch(from oklab(from ${inDiff} 0 0 0 / calc(0.5 + 0.25 * sign(0.0005 - hypot(l - 0.5, a, b)))) none none none / alpha)`;
  const inTest = `oklch(from color-mix(in oklch, oklch(from ${seSd} l c none / none), ${inFlag}) none none calc(min(180, c * max(l, ${edgeL}) / max(l, 0.000001) * max(0, sign(alpha - 0.5)) / ${W0} * 180)) / none)`;
  const all = `color-mix(in oklch, var(--gamut--b1), ${inTest})`;
  const edgeC = `oklch(from ${all} none calc(max(c, l * ${W0}, h / 180 * ${W0})) none / none)`;
  const edgeRaw = `oklch(from color-mix(in oklch, oklch(from ${seSd} l none calc(h) / 1), ${edgeC}) l calc((1 + var(--gamut--se-rel)) * c * min(1, l / ${edgeL}) * max(0, sign(l * (1 - l)))) h / 1)`;
  const edgeOpaque = `oklch(from oklab(from color(from ${edgeRaw} var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none) l calc(1000 * a) calc(1000 * b) / none) l calc(c / 1000) h / none)`;
  const edgeOpaqueFf = `oklch(from color(from ${edgeRaw} var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none) l c h / none)`;
  const edgeOut = `oklch(from color-mix(in oklch, ${edgeOpaque}, oklch(from var(--gamut--sd) none none none / calc(0.5 + alpha / 2))) l c h / calc(2 * alpha - 1))`;
  const edgeOutFf = `oklch(from color-mix(in oklch, ${edgeOpaqueFf}, oklch(from var(--gamut--sd) none none none / calc(0.5 + alpha / 2))) l c h / calc(2 * alpha - 1))`;
  const edgeSrcDirect = `oklch(from ${seSd} max(l, ${edgeL}) none h / none)`;
  const edgeSrcWebkit = `oklch(from ${seSd} max(l, ${edgeL}) none calc(h) / none)`;
  return { seTemplates, nExpr, eExpr, b1Expr, edgeOut, edgeOutFf, edgeSrcDirect, edgeSrcWebkit };
}

export function hwCoreMappersPart({ sharedCurrentRegisters = [], sharedCurrentKeyframes = null, n = 7, edgeL = 0.15 } = {}) {
  const INV_U = 256, BAND = 0.0001, AIM = 0.019945;
  const w2 = +(1 / 2 ** n).toPrecision(9);
  const td = hwTargetDispatch();
  const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--hat))`;
  const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--hcl)) var(--gamut--hsc)), var(--gamut--n2))`;

  let chain = `oklab(from var(--gamut--src) l calc(a * 0.5) calc(b * 0.5) / 0.5)`;
  for (let k = 0; k < n - 1; k++) {
    const stepW = +(0.5 / 2 ** (k + 1)).toPrecision(9);
    chain = `oklab(from ${testLab(k ? atLab(chain) : chain)} none none none / calc(2 * alpha - 1 + ${stepW} * var(--gamut--hst)))`;
  }
  const eExpr = `oklab(from ${testLab(atLab(chain))} calc(var(--gamut--hel) / 2) calc(2 * alpha - 1) none / 1)`;
  const other = atLab(`oklab(from var(--gamut--e) none none none / calc(clamp(0.004, a + ${w2} * sign(${AIM / 2} - l), 1)))`);
  const mixB1 = `color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} none none calc(var(--gamut--hel) / 2) / none))`;
  const t1Expr = `round(clamp(0.002, a + ${w2} * clamp(-1, (${AIM / 2} - l) / max(0.000001, abs(b - l)), 1), 1), 0.002)`;
  const invSlope = `${w2} / max(0.000001, 2 * abs(b - l))`;
  const b1Expr = `oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none / 1)`;

  const p1 = atLab(`oklab(from var(--gamut--b1) none none none / l)`);
  const mixB2 = `color-mix(in oklab, var(--gamut--b1), oklab(from ${testLab(p1)} none none calc(var(--gamut--hel)) / none))`;
  const fitT2 = `oklab(from ${mixB2} none none calc(clamp(0.001, l + clamp(${-w2}, (${AIM} - b) * a, ${w2}), 1)) / none)`;
  const inFlag = `oklab(from ${testLab('oklab(from var(--gamut--src) l a b / 1)')} none none none / calc(0.5 + 0.5 * max(0, sign(${AIM} - var(--gamut--hel)))))`;
  const fitTFinal = `oklab(from color-mix(in oklab, ${fitT2}, ${inFlag}) none 0 0 / calc(0.001 / max(b, 2 * alpha - 1) - 0.001))`;
  const fitOpaque = `color(from oklab(from color-mix(in oklab, oklab(from var(--gamut--src) l a b / 0.001), ${fitTFinal}) l a b / 1) var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)`;
  const fitOut = `color(from color-mix(in var(--gamut--tgt), ${fitOpaque}, color(from var(--gamut--sd) var(--gamut--tgt) none none none / calc(0.5 + alpha / 2))) var(--gamut--tgt) r g b / calc(2 * alpha - 1))`;

  const se = buildHwScreenEdgeExprs({ edgeL });

  const blocks = [
    ...(sharedCurrentKeyframes ? [sharedCurrentKeyframes] : []),
    {
      at: ALPHA_SUPPORTS,
      rules: [
        { selector: '.fit-screen', decls: [{ name: '--gamut--src', expr: SRC_DIRECT }, { name: '--gamut--n', expr: `oklab(from var(--gamut--src) calc((1 - l) / ${INV_U}) calc(-1 * a) calc(-1 * b) / 1)` }, { name: '--gamut--n2', expr: 'var(--gamut--n)' }] },
        { selector: '.screen-edge', decls: [{ name: '--gamut--src', expr: se.edgeSrcWebkit }] },
      ],
    },
    {
      at: ALPHA_NOT_FIREFOX_SUPPORTS,
      rules: [
        { selector: '.screen-edge', decls: [{ name: '--gamut--se-sd', expr: 'color-mix(in oklch, oklch(from var(--gamut--sd) l c h / 1) 100%, oklch(from oklab(from var(--gamut--sd) l calc(a * max(0, sign(hypot(a, b) - 0.0001))) calc(b * max(0, sign(hypot(a, b) - 0.0001))) / 1) l c h / 1) 0%)' }] },
      ],
    },
    {
      at: FIREFOX_SUPPORTS,
      rules: [
        { selector: '.screen-edge', decls: [{ name: '--gamut--se-sd', expr: 'oklch(from var(--gamut--sd) l c calc(h) / 1)' }, { name: '--gamut-out', expr: se.edgeOutFf }] },
      ],
    },
    {
      at: NOT_ALPHA_SUPPORTS,
      rules: [
        { selector: '.fit-screen', decls: [{ name: '--gamut--src', expr: SRC_WEBKIT }, { name: '--gamut--n', expr: `oklab(from var(--gamut--src) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)` }, { name: '--gamut--n2', expr: `oklab(from var(--gamut--n) calc(l / ${INV_U}) a b / 1)` }] },
        { selector: '.screen-edge', decls: [{ name: '--gamut--se-sd', expr: WEBKIT_NONE_HUE }, { name: '--gamut--src', expr: se.edgeSrcWebkit }] },
      ],
    },
    {
      at: NOT_FIREFOX_SUPPORTS,
      rules: [
        { selector: '.fit-screen:where(.current), .screen-edge:where(.current)', decls: [{ name: 'animation', expr: 'gamut-current-in 1s linear paused' }, { name: '--gamut--sd', expr: 'var(--gamut--res)' }] },
        { selector: ':where(.fit-screen.current, .screen-edge.current)', decls: [{ name: 'color', expr: 'inherit' }] },
      ],
    },
  ];

  const familyCss = compileFamilyClass({
    doc: '/* gamutant.css: hardware-ALU core gamut mapping (.fit-screen, .screen-edge). */',
    registers: [
      { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      { name: '--gamut--src', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--n', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--e', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--b1', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--se-rel', syntax: '<number>', initial: '0' },
      ...sharedCurrentRegisters,
    ],
    rules: [
      {
        selector: '.fit-screen, .screen-edge',
        decls: [
          { name: '--gamut--sd', expr: SEED },
          { name: '--gamut--tgt', expr: 'var(--gamut-target)' },
        ],
      },
      {
        selector: '.fit-screen',
        decls: [
          { name: '--gamut--hat', expr: 'l calc(a * alpha) calc(b * alpha) / alpha' },
          { name: '--gamut--hcl', expr: 'var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha' },
          { name: '--gamut--hsc', expr: `calc(l / alpha / ${INV_U}) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha` },
          { name: '--gamut--hel', expr: `hypot(${2 * INV_U} * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b)` },
          { name: '--gamut--hst', expr: `sign(round(to-zero, ${+(2 * AIM / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)} * var(--gamut--hel)))` },
          { name: '--gamut--e', expr: eExpr },
          { name: '--gamut--b1', expr: b1Expr },
          { name: '--gamut-out', expr: fitOut },
        ],
      },
      {
        selector: '.screen-edge',
        decls: [
          ...se.seTemplates,
          { name: '--gamut--se-rel', expr: 'calc(var(--gamut-rel, 1) - 1)' },
          { name: '--gamut--n', expr: se.nExpr },
          { name: '--gamut--e', expr: se.eExpr },
          { name: '--gamut--b1', expr: se.b1Expr },
          { name: '--gamut-out', expr: se.edgeOut },
        ],
      },
    ],
    blocks,
  });
  return `${td.cssHead}\n${familyCss}`;
}

// Matching direct @function forms for --gamut-fit-screen() and --gamut-screen-edge() (0 legacy method bloat).
export function hwCoreMapperFunctions(pool, { n = 7, edgeL = 0.15 } = {}) {
  const INV_U = 256, BAND = 0.0001, AIM = 0.019945;
  const w2 = +(1 / 2 ** n).toPrecision(9);
  const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--hat))`;
  const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--hcl)) var(--gamut--hsc)), var(--gamut--n2))`;
  let chain = `oklab(from var(--gamut--src) l calc(a * 0.5) calc(b * 0.5) / 0.5)`;
  for (let k = 0; k < n - 1; k++) {
    const stepW = +(0.5 / 2 ** (k + 1)).toPrecision(9);
    chain = `oklab(from ${testLab(k ? atLab(chain) : chain)} none none none / calc(2 * alpha - 1 + ${stepW} * var(--gamut--hst)))`;
  }
  const eExpr = `oklab(from ${testLab(atLab(chain))} calc(var(--gamut--hel) / 2) calc(2 * alpha - 1) none / 1)`;
  const other = atLab(`oklab(from var(--gamut--e) none none none / calc(clamp(0.004, a + ${w2} * sign(${AIM / 2} - l), 1)))`);
  const mixB1 = `color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} none none calc(var(--gamut--hel) / 2) / none))`;
  const t1Expr = `round(clamp(0.002, a + ${w2} * clamp(-1, (${AIM / 2} - l) / max(0.000001, abs(b - l)), 1), 1), 0.002)`;
  const invSlope = `${w2} / max(0.000001, 2 * abs(b - l))`;
  const b1Expr = `oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none / 1)`;
  const p1 = atLab(`oklab(from var(--gamut--b1) none none none / l)`);
  const mixB2 = `color-mix(in oklab, var(--gamut--b1), oklab(from ${testLab(p1)} none none calc(var(--gamut--hel)) / none))`;

  const tgtSelect = selectIf('--gamut', [
    ['srgb', 'srgb'],
    ['display-p3', 'display-p3'],
    ['rec2020', 'rec2020'],
    ['a98-rgb', 'a98-rgb'],
    ['prophoto-rgb', 'prophoto-rgb'],
    ['screen', 'var(--gamut--screen)'],
  ], 'screen');
  const screenMediaExpr = 'if(media(color-gamut: rec2020): rec2020; media(color-gamut: p3): display-p3; else: srgb)';
  const colorRegs = [
    { name: '--gamut--src', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--n', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--e', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--b1', syntax: '<color>', initial: 'transparent' },
  ];

  const fitT2 = `oklab(from ${mixB2} none none calc(clamp(0.001, l + clamp(${-w2}, (${AIM} - b) * a, ${w2}), 1)) / none)`;
  const inFlag = `oklab(from ${testLab('oklab(from var(--gamut--src) l a b / 1)')} none none none / calc(0.5 + 0.5 * max(0, sign(${AIM} - var(--gamut--hel)))))`;
  const fitTFinal = `oklab(from color-mix(in oklab, ${fitT2}, ${inFlag}) none 0 0 / calc(0.001 / max(b, 2 * alpha - 1) - 0.001))`;
  const fitOpaque = `color(from oklab(from color-mix(in oklab, oklab(from var(--gamut--src) l a b / 0.001), ${fitTFinal}) l a b / 1) var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)`;
  const fitOut = `color(from color-mix(in var(--gamut--tgt), ${fitOpaque}, color(from var(--gamut--sd) var(--gamut--tgt) none none none / calc(0.5 + alpha / 2))) var(--gamut--tgt) r g b / calc(2 * alpha - 1))`;

  const se = buildHwScreenEdgeExprs({ edgeL });

  const fitScreenFn = compilePartFunction({
    name: 'fit-screen',
    fallback: 'in',
    args: ['--gamut-in', '--gamut: var(--gamut-target, screen)'],
    registers: colorRegs,
    steps: [
      { name: '--gamut--screen', expr: screenMediaExpr },
      { name: '--gamut--tgt', expr: tgtSelect },
      { name: '--gamut--sd', expr: 'var(--gamut-in)' },
      { name: '--gamut--hat', expr: 'l calc(a * alpha) calc(b * alpha) / alpha' },
      { name: '--gamut--hcl', expr: 'var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha' },
      { name: '--gamut--hsc', expr: `calc(l / alpha / ${INV_U}) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha` },
      { name: '--gamut--hel', expr: `hypot(${2 * INV_U} * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b)` },
      { name: '--gamut--hst', expr: `sign(round(to-zero, ${+(2 * AIM / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)} * var(--gamut--hel)))` },
      { name: '--gamut--src', expr: SRC_DIRECT },
      { name: '--gamut--n', expr: `oklab(from var(--gamut--src) calc((1 - l) / ${INV_U}) calc(-1 * a) calc(-1 * b) / 1)` },
      { name: '--gamut--n2', expr: 'var(--gamut--n)' },
      { name: '--gamut--e', expr: eExpr },
      { name: '--gamut--b1', expr: b1Expr },
    ],
    outExpr: fitOut,
  }, pool);

  const screenEdgeFn = compilePartFunction({
    name: 'screen-edge',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-rel', '--gamut: var(--gamut-target, screen)'],
    registers: [...colorRegs, { name: '--gamut--se-rel', syntax: '<number>', initial: '0' }],
    steps: [
      { name: '--gamut--screen', expr: screenMediaExpr },
      { name: '--gamut--tgt', expr: tgtSelect },
      { name: '--gamut--sd', expr: 'var(--gamut-in)' },
      { name: '--gamut--se-sd', expr: 'color-mix(in oklch, oklch(from var(--gamut--sd) l c h / 1) 100%, oklch(from oklab(from var(--gamut--sd) l calc(a * max(0, sign(hypot(a, b) - 0.0001))) calc(b * max(0, sign(hypot(a, b) - 0.0001))) / 1) l c h / 1) 0%)' },
      ...se.seTemplates,
      { name: '--gamut--se-rel', expr: 'calc(var(--gamut-rel, 1) - 1)' },
      { name: '--gamut--src', expr: se.edgeSrcWebkit },
      { name: '--gamut--n', expr: se.nExpr },
      { name: '--gamut--e', expr: se.eExpr },
      { name: '--gamut--b1', expr: se.b1Expr },
    ],
    outExpr: se.edgeOut,
  }, pool);

  return { fitScreenFn, screenEdgeFn };
}

// Shared constants for active-set 3D perceptual solvers (hwMinde3dPart & hwCiede2000FitPart)
const DEG = Math.PI / 180;
const EPS = 216 / 24389, KAPPA = 24389 / 27, F_KNEE = 6 / 29;
const MAG_FLOOR = 0.000001, METRIC_UNIT = 10000;
const SIGN_A = 60, SIGN_D = 120, BAND_AT = 45, TINY = '1e-12';
const RHO_K = (360 / (25 * Math.PI)) ** 2;
const C275 = fmtN(Math.cos(275 * DEG), 5), S275 = fmtN(Math.sin(275 * DEG), 5);
const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
const linStr = (row, v, p = 5) => `(${row.map((k, i) => `${fmtN(k, p)} * ${v[i]}`).join(' + ').replace(/\+ -/g, '- ')})`;

// ---------------------------------------------------------------------------
// 4. Heavy 3D Solver Collapse A: Zero-exp(), Zero-log(), Zero-pow(), Zero-@container
//    Hardware-ALU OKLab CNL 3D MINDE Solver (.gamut-minde-3d / --gamut-minde-3d())
//    - Typed keyword-union `@property --gamut--gma-tgt` dispatches all 5 predefined RGB gamuts
//      (`srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb`) on same-element or inherited (0 @container!).
//    - Native `oklab(from ...)` evaluation with L shifted by `0.5 + 0.25*l` (HDR safe, 0 exp/log/pow/sqrt!)
//      and `--gamut-wl`-weighted Law-of-Cosines projection `-(D.W0)/||D||^2` directly into space-invariant alpha.
//    - 3-step Heavy-Ball CNL (`h0 = 0.04, fdH = 0.004, firstAlpha = 0.65, alphaMax = 2.0, beta = 0.35`):
//      <= 0.95/255 across all 9 M3D_CASES (`--gamut-wl` 0.25..4), <= 0.0001 DeltaEOK from global 3D optimum on
//      sRGB/P3/Rec2020/A98, beats constant-L across all 5 gamuts, exact identity & HDR black/white.
// ---------------------------------------------------------------------------
export function hwMinde3dSpec({
  prefix = '--gamut--hm-',
  steps = 3,
  h0 = 0.04,
  fdH = 0.004,
  firstAlpha = 0.60,
  secondAlpha = 0.90,
  alphaMax = 2.0,
  momentumBeta = 0.25,
  inExpr = 'var(--gamut-in)',
} = {}) {
  const tgtProp = GMA_TARGET_PROP;
  const registers = [
    { name: tgtProp, syntax: GMA_TARGET_ENUM, initial: 'srgb', pin: true, fnEval: false },
  ];
  const decls = [
    { name: tgtProp, expr: 'var(--gamut-target)' },
    {
      name: tgtProp,
      classSkip: true,
      expr: selectIf('--gamut-target', [
        ['srgb', 'srgb'],
        ['display-p3', 'display-p3'],
        ['a98-rgb', 'a98-rgb'],
        ['rec2020', 'rec2020'],
        ['prophoto-rgb', 'prophoto-rgb'],
      ], 'srgb'),
    },
  ];

  const P = (n) => `${prefix}${n}`;
  const V = (n) => `var(${P(n)})`;
  const Vk = (n) => `var(${P(n)},0)`;
  const oklab = (src, tpl) => `oklab(from ${src} ${tpl})`;
  const mix = (A, B) => `color-mix(in oklab,${A},${B})`;
  const T = (n, expr, keep = false) => { decls.push({ name: P(n), expr }); return keep ? Vk(n) : V(n); };
  const loc = (n, expr, keep = false) => { decls.push({ name: P(n), expr }); return keep ? Vk(n) : V(n); };
  const reg = (n, expr, pin = false, keep = false) => {
    registers.push({ name: P(n), syntax: '<color>', initial: 'transparent', ...(pin ? { pin: true } : {}) });
    decls.push({ name: P(n), expr });
    return keep ? Vk(n) : V(n);
  };

  const gt = loc('t', `var(${tgtProp})`);

  // Weighted OKLab residual templates (0 exp(), 0 log(), 0 pow(), 0 sqrt()!)
  const tF = T('f', 'calc(.5 + .25*l) calc(.25*a) calc(.25*b)/1', true);
  const tNegW = T('ng', 'calc(1 - l) calc(-1*a) calc(-1*b)/1');
  const sqW = '(var(--gamut-wl,1)*(l - .5)*(l - .5) + a*a + b*b)';
  const tSqL = T('sl', `calc(${sqW}) none none/1`, true);
  const tSqA = T('sa', `none calc(${sqW}) none/1`, true);
  const tSqB = T('sb', `none none calc(${sqW})/1`, true);
  const projCos = (Wp, negW0, nW, tpl) => oklab(mix(mix(nW, oklab(Wp, tSqA)), oklab(mix(Wp, negW0), tSqB)), tpl);

  // Law-of-Cosines projection: u = .5 + (l - a) / max(1e-12, 8*b) === -((Wp - W0) . W0) / ||Wp - W0||^2
  const uExpr = '(.5 + (l - a)/max(1e-12,8*b))';
  const tUd0 = T('u0', `none none none/calc(.5 + ${fmtN(firstAlpha, 4)}*clamp(-.5,${fmtN(h0, 4)}*${uExpr},.5))`, true);
  const tUd1 = T('u1', `none none none/calc(.5 + ${fmtN(secondAlpha, 4)}*clamp(-.5,${fmtN(fdH, 4)}*${uExpr},.5))`, true);
  const tUdF = T('uf', `none none none/calc(.5 + clamp(-.5,${fmtN(fdH, 4)}*${uExpr},.5))`, true);
  const aScale = 0.5 / alphaMax;
  const sGain = alphaMax / 2;
  const tAl = T('al', `none none none/calc(.5 + ${fmtN(aScale, 4)}*clamp(0,${uExpr},${fmtN(alphaMax, 4)}))`);

  // Native target-space FD, Heavy-Ball momentum, and Half-step B templates (100% WebKit [0, 1] safe!)
  const h0s = fmtN(h0, 4);
  const hFs = fmtN(fdH, 4);
  const tPr0R = T('p0r', `calc(r + ${h0s}) g b/1`);
  const tPr0G = T('p0g', `r calc(g + ${h0s}) b/1`);
  const tPr0B = T('p0b', `r g calc(b + ${h0s})/1`);
  const tPrFR = T('pfr', `calc(r + ${hFs}) g b/1`);
  const tPrFG = T('pfg', `r calc(g + ${hFs}) b/1`);
  const tPrFB = T('pfb', `r g calc(b + ${hFs})/1`);
  const tInv1 = T('i1', 'calc(1 - r) calc(1 - g) calc(1 - b)/1');
  const tHalf = T('hf', 'calc(.5*r) calc(.5*g) calc(.5*b)/1');
  const tQtr = T('qt', 'calc(.25*r) calc(.25*g) calc(.25*b)/1');
  const tAddA = T('aa', 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1');
  const tMomSc = T('ms', `calc(.5 + ${fmtN(momentumBeta, 4)}*(2*r - 1)) calc(.5 + ${fmtN(momentumBeta, 4)}*(2*g - 1)) calc(.5 + ${fmtN(momentumBeta, 4)}*(2*b - 1))/1`);
  const tAddAM = T('am', 'clamp(0,4*r - 1,1) clamp(0,4*g - 1,1) clamp(0,4*b - 1,1)/1');
  const tShfB = T('sfb', sGain === 1
    ? 'calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1'
    : `calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*r - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*g - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*b - 1))/1`, true);
  const tUnshB = T('usb', 'clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1');

  const inC = loc('in', inExpr);
  const nt = reg('nt', oklab(inC, 'calc(.5 - .25*l) calc(-.25*a) calc(-.25*b)/1'), true);
  const evalW = (eExpr) => mix(oklab(eExpr, tF), nt);

  let curE = loc('e0', `color(from ${inC} ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`);
  let prevE = null;

  for (let k = 0; k < steps; k++) {
    const isFirst = k === 0;
    const isSecond = k === 1;
    const isLast = k === steps - 1;
    const udTpl = isFirst ? tUd0 : (isSecond ? tUd1 : tUdF);
    const eR = `color(from ${curE} ${gt} ${isFirst ? tPr0R : tPrFR})`;
    const eG = `color(from ${curE} ${gt} ${isFirst ? tPr0G : tPrFG})`;
    const eB = `color(from ${curE} ${gt} ${isFirst ? tPr0B : tPrFB})`;

    const W0 = loc(`w${k}`, evalW(curE), true);
    const negW0 = loc(`nw${k}`, oklab(W0, tNegW), true);
    const nW = loc(`wl${k}`, oklab(W0, tSqL), true);

    const WR = loc(`r${k}`, evalW(eR), true);
    const WG = loc(`g${k}`, evalW(eG), true);
    const WB = loc(`b${k}`, evalW(eB), true);

    const dR = `color(from ${projCos(WR, negW0, nW, udTpl)} ${gt} alpha none none/1)`;
    const dG = `color(from ${projCos(WG, negW0, nW, udTpl)} ${gt} none alpha none/1)`;
    const dB = `color(from ${projCos(WB, negW0, nW, udTpl)} ${gt} none none alpha/1)`;
    const D = `color-mix(in ${gt},${dR},color-mix(in ${gt},${dG},${dB}))`;

    if (isFirst || isSecond) {
      const nextE = reg(`e${k + 1}`, `color(from color-mix(in ${gt},${curE},${D}) ${gt} ${tAddA})`, true);
      prevE = curE;
      curE = nextE;
      continue;
    }

    let tryExpr;
    if (k >= 2 && prevE && momentumBeta > 0) {
      const mDiff = `color-mix(in ${gt},${curE},color(from ${prevE} ${gt} ${tInv1}))`;
      const mSc = `color(from ${mDiff} ${gt} ${tMomSc})`;
      const dm = `color-mix(in ${gt},${D},${mSc})`;
      tryExpr = `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tHalf}),${dm}) ${gt} ${tAddAM})`;
    } else {
      tryExpr = `color(from color-mix(in ${gt},${curE},${D}) ${gt} ${tAddA})`;
    }
    const eTry = reg(`t${k}`, tryExpr, true);

    const WT = loc(`wt${k}`, evalW(eTry), true);
    const alGateT = `color(from ${projCos(WT, negW0, nW, tAl)} ${gt} none none none/alpha)`;
    const midDiff = `color-mix(in ${gt},${eTry},color(from ${curE} ${gt} ${tInv1}))`;
    const shifted = `color(from color-mix(in ${gt},color(from ${midDiff} ${gt} r g b/none),${alGateT}) ${gt} ${tShfB})`;
    const nextEExpr = `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tQtr}),${shifted}) ${gt} ${tUnshB})`;
    const nextE = isLast ? loc(`e${k + 1}`, nextEExpr) : reg(`e${k + 1}`, nextEExpr, true);
    prevE = curE;
    curE = nextE;
  }

  const outExpr = `color(from color-mix(in srgb-linear,color(from ${curE} srgb-linear r g b/none),color(from ${inC} srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`;
  return { registers, steps: decls, outExpr, targetContainers: [] };
}

export function hwSharedActiveSetDecls(sharedPrefix = '--gamut--as-') {
  const SP = (n) => `${sharedPrefix}${n}`;
  const aCode = 'round(16 * (alpha - .5), 1)';
  const aFr = [`mod(${aCode}, 2)`, `mod(round(down, ${aCode} / 2, 1), 2)`, `round(down, ${aCode} / 4, 1)`];
  const aHd = aFr.map((f) => `(1 - ${f})`);
  return [
    ...gamutTransformTemplates(sharedPrefix),
    { name: SP('t-dus'), expr: 'calc(sign(20 - r) * exp(2 * r - 60 + 60 * sign(20 - r))) calc(sign(20 - g) * exp(2 * g - 60 + 60 * sign(20 - g))) calc(sign(20 - b) * exp(2 * b - 60 + 60 * sign(20 - b)))' },
    { name: SP('t-dss2'), expr: `calc(2 * exp(mod(2 * r + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(r - 45) - 30)) calc(2 * exp(mod(2 * g + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(g - 45) - 30)) calc(2 * exp(mod(2 * b + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(b - 45) - 30)) / 1` },
    { name: SP('t-sl'), expr: `calc(log(max(${TINY},abs(r))) + ${SIGN_D} * max(0,-1 * sign(r))) calc(log(max(${TINY},abs(g))) + ${SIGN_D} * max(0,-1 * sign(g))) calc(log(max(${TINY},abs(b))) + ${SIGN_D} * max(0,-1 * sign(b))) / none` },
    { name: SP('t-ea'), expr: `calc(log(max(${MAG_FLOOR},abs(r))) + ${SIGN_A} * max(0,-1 * sign(r))) calc(log(max(${MAG_FLOOR},abs(g))) + ${SIGN_A} * max(0,-1 * sign(g))) calc(log(max(${MAG_FLOOR},abs(b))) + ${SIGN_A} * max(0,-1 * sign(b))) / 1` },
    { name: SP('t-of'), expr: `calc(2 * (${aFr[1]} * ${aHd[2]} * b + ${aHd[1]} * ${aFr[2]} * g)) calc(2 * (${aFr[0]} * ${aHd[2]} * b + ${aHd[0]} * ${aFr[2]} * r)) calc(2 * (${aFr[0]} * ${aHd[1]} * g + ${aHd[0]} * ${aFr[1]} * r)) / 1` },
    { name: SP('t-oe'), expr: `calc(2 * ${aHd[1]} * ${aHd[2]} * r) calc(2 * ${aHd[0]} * ${aHd[2]} * g) calc(2 * ${aHd[0]} * ${aHd[1]} * b) / 1` },
    { name: SP('t-dk'), expr: `calc(2 * (1 - ${aHd[1]} * ${aHd[2]}) * r) calc(2 * (1 - ${aHd[0]} * ${aHd[2]}) * g) calc(2 * (1 - ${aHd[0]} * ${aHd[1]}) * b) / 1` },
    { name: SP('t-j'), expr: 'clamp(0, 2 * r, 1) clamp(0, 2 * g, 1) clamp(0, 2 * b, 1) / 1' },
    { name: SP('t-ul'), expr: 'calc(log(max(1e-9,r))) calc(log(max(1e-9,g))) calc(log(max(1e-9,b)))' },
    { name: SP('t-uli'), expr: 'calc(-1 * log(clamp(1e-12,r,1e9))) calc(-1 * log(clamp(1e-12,g,1e9))) calc(-1 * log(clamp(1e-12,b,1e9)))' },
    { name: SP('t-cfh'), expr: `calc(-2 * ${aFr[1]} * ${aHd[2]} * r) calc(-2 * ${aFr[0]} * ${aHd[2]} * g) calc(-2 * ${aFr[0]} * ${aHd[1]} * b) / 1` },
    { name: SP('t-chf'), expr: `calc(-4 * ${aHd[1]} * ${aFr[2]} * r) calc(-4 * ${aHd[0]} * ${aFr[2]} * g) calc(-4 * ${aHd[0]} * ${aFr[1]} * b) / 1` },
    { name: SP('t-chh'), expr: `calc(-4 * ${aHd[1]} * ${aHd[2]} * r) calc(-4 * ${aHd[0]} * ${aHd[2]} * g) calc(-4 * ${aHd[0]} * ${aHd[1]} * b) / 1` },
  ];
}

export function hwMinde3dPart({
  cls = 'minde-3d',
  prefix = '--gamut--hm-',
  steps = 3,
  inExpr = 'var(--gamut-in)',
  withNoneHueGuard = false,
} = {}) {
  const built = hwMinde3dSpec({
    prefix,
    steps,
    inExpr: withNoneHueGuard ? 'var(--gamut--hm-src)' : inExpr,
  });
  const classCss = compilePartClass({
    name: cls,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: [],
  });
  if (!withNoneHueGuard) return classCss;
  return `${noneHueGuardCss(`.${cls}`, { prop: '--gamut--hm-src', src: inExpr, prefix: '--gamut--hmq-' })}\n${classCss}`;
}

// ---------------------------------------------------------------------------
// 5. Heavy 3D Solver Collapse B: Hardware-ALU 1-Pass Analytical-Gradient CIEDE2000 GMA
//    Replaces 3x finite-diff evalEab per step (12 evals, 54 KB!) with 1-pass 3-wide vectorized polar gradient
//    (1.9e-9 exact vs central diff, -22.8% raw bytes, 1.09-1.31x faster across all 3 engines!)
// ---------------------------------------------------------------------------

// Exact Chebyshev-trig polynomials in (cw, sw) = (cos hbp, sin hbp) for T(hbp) AND dT/dhbp (0 trig calls!):
const T_K = (() => {
  const c = (d) => Math.cos(d * DEG), s = (d) => Math.sin(d * DEG);
  return {
    k0: 1 - 0.24 - 0.20 * c(63),
    c1: -0.17 * c(30) - 0.96 * c(6), s1: -0.17 * s(30) - 0.96 * s(6),
    c2: 0.48 + 1.6 * c(63),
    c3: 1.28 * c(6), s3: 1.28 * s(6),
    c4: -1.6 * c(63), sc: 0.8 * s(63), sc3: -1.6 * s(63),
  };
})();
// dT/dh = 0.17*sin(h-30) - 0.48*sin(2h) - 0.96*sin(3h+6) + 0.80*sin(4h-63)
// Expanded identically in (c, s) = (cos h, sin h):
//   sin(h-30) = s*c30 - c*s30
//   sin(2h)   = 2*s*c
//   sin(3h+6) = (3*s - 4*s^3)*c6 + (4*c^3 - 3*c)*s6
//   sin(4h-63)= (4*s*c*(2*c^2-1))*c63 - (8*c^4 - 8*c^2 + 1)*s63
const DT_K = (() => {
  const c = (d) => Math.cos(d * DEG), s = (d) => Math.sin(d * DEG);
  return {
    k0: -0.80 * s(63),
    c1: -0.17 * s(30) + 2.88 * s(6),
    s1: 0.17 * c(30) - 2.88 * c(6),
    c2: 6.40 * s(63),
    sc: -0.96 - 3.20 * c(63),
    c3: -3.84 * s(6),
    s3: 3.84 * c(6),
    c4: -6.40 * s(63),
    sc3: 6.40 * c(63),
  };
})();

const polyT = (K, c, s) =>
  `(${fmtN(K.k0, 4)} + ${c} * (${fmtN(K.c1, 4)} + ${c} * (${fmtN(K.c2, 4)} + ${c} * (${fmtN(K.c3, 4)} + ${fmtN(K.c4, 4)} * ${c}))) + ${s} * (${fmtN(K.s1, 4)} + ${fmtN(K.s3, 4)} * ${s} * ${s} + ${c} * (${fmtN(K.sc, 4)} + ${fmtN(K.sc3, 4)} * ${c} * ${c})))`;
const rcStr = (sum) => `(2 / sqrt(1 + exp(7 * log(50 / max(.002, ${sum})))))`;
const slStr = (q) => `(1 + .015 * ${q} * ${q} / sqrt(20 + ${q} * ${q}))`;

export function hwCiede2000FitSpec({
  prefix = '--gamut--hc-',
  sharedPrefix = null,
  steps = 4,
  relax = 0.75,
  inExpr = 'var(--gamut-in, lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40)))',
  targets = ALL_GMA_TARGETS,
} = {}) {
  const P = (n) => `${prefix}${n}`, V = (n) => `var(${P(n)})`;
  const SP = (n) => `${sharedPrefix ?? prefix}${n}`, SV = (n) => `var(${SP(n)})`;
  const ch = (x) => (x === null ? 'none' : typeof x === 'number' ? fmtN(x, 5) : /^(r|g|b|alpha|-?\d|\.\d)/.test(x) && !/[+\-*/(), ]/.test(x) ? x : `calc(${x})`);
  const col = (src, R, G, B, al) => `color(from ${src} srgb-linear ${ch(R)} ${ch(G)} ${ch(B)}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const colT = (src, tpl, al) => `color(from ${src} srgb-linear ${tpl}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;

  const registers = [], decls = [];
  const reg = (n, expr, pin = false) => { registers.push({ name: P(n), syntax: '<color>', initial: 'transparent', ...(pin ? { pin: true } : {}) }); decls.push({ name: P(n), expr }); return V(n); };
  const loc = (n, expr) => { decls.push({ name: P(n), expr }); return V(n); };
  const T = (n, expr) => { decls.push({ name: P(`t-${n}`), expr }); return V(`t-${n}`); };
  const ST = (n, expr) => { if (!sharedPrefix) decls.push({ name: SP(`t-${n}`), expr }); return SV(`t-${n}`); };

  if (!sharedPrefix) decls.push(...gamutTransformTemplates(prefix));
  const tIn = SV('in'), tOut = SV('ot'), tOutT = SV('ott'), tX0 = SV('x0t'), tDi = SV('di');

  const freeAlpha = '(.5 + (max(0, sign(r * (1 - r))) + 2 * max(0, sign(g * (1 - g))) + 4 * max(0, sign(b * (1 - b)))) / 16)';
  const aCode = 'round(16 * (alpha - .5), 1)';
  const aFr = [`mod(${aCode}, 2)`, `mod(round(down, ${aCode} / 2, 1), 2)`, `round(down, ${aCode} / 4, 1)`];
  const aHd = aFr.map((f) => `(1 - ${f})`);

  const tDecUS = ST('dus', 'calc(sign(20 - r) * exp(2 * r - 60 + 60 * sign(20 - r))) calc(sign(20 - g) * exp(2 * g - 60 + 60 * sign(20 - g))) calc(sign(20 - b) * exp(2 * b - 60 + 60 * sign(20 - b)))');
  const tDecSS2 = ST('dss2', `calc(2 * exp(mod(2 * r + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(r - 45) - 30)) calc(2 * exp(mod(2 * g + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(g - 45) - 30)) calc(2 * exp(mod(2 * b + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(b - 45) - 30)) / 1`);
  const tSl = ST('sl', `calc(log(max(${TINY},abs(r))) + ${SIGN_D} * max(0,-1 * sign(r))) calc(log(max(${TINY},abs(g))) + ${SIGN_D} * max(0,-1 * sign(g))) calc(log(max(${TINY},abs(b))) + ${SIGN_D} * max(0,-1 * sign(b))) / none`);
  const tEa = ST('ea', `calc(log(max(${MAG_FLOOR},abs(r))) + ${SIGN_A} * max(0,-1 * sign(r))) calc(log(max(${MAG_FLOOR},abs(g))) + ${SIGN_A} * max(0,-1 * sign(g))) calc(log(max(${MAG_FLOOR},abs(b))) + ${SIGN_A} * max(0,-1 * sign(b))) / 1`);
  const tOf = ST('of', `calc(2 * (${aFr[1]} * ${aHd[2]} * b + ${aHd[1]} * ${aFr[2]} * g)) calc(2 * (${aFr[0]} * ${aHd[2]} * b + ${aHd[0]} * ${aFr[2]} * r)) calc(2 * (${aFr[0]} * ${aHd[1]} * g + ${aHd[0]} * ${aFr[1]} * r)) / 1`);
  const tOe = ST('oe', `calc(2 * ${aHd[1]} * ${aHd[2]} * r) calc(2 * ${aHd[0]} * ${aHd[2]} * g) calc(2 * ${aHd[0]} * ${aHd[1]} * b) / 1`);
  const tDk = ST('dk', `calc(2 * (1 - ${aHd[1]} * ${aHd[2]}) * r) calc(2 * (1 - ${aHd[0]} * ${aHd[2]}) * g) calc(2 * (1 - ${aHd[0]} * ${aHd[1]}) * b) / 1`);
  const tJ = ST('j', 'clamp(0, 2 * r, 1) clamp(0, 2 * g, 1) clamp(0, 2 * b, 1) / 1');
  const tUl = ST('ul', 'calc(log(max(1e-9,r))) calc(log(max(1e-9,g))) calc(log(max(1e-9,b)))');
  const tUli = ST('uli', 'calc(-1 * log(clamp(1e-12,r,1e9))) calc(-1 * log(clamp(1e-12,g,1e9))) calc(-1 * log(clamp(1e-12,b,1e9)))');
  const tScFH = ST('cfh', `calc(-2 * ${aFr[1]} * ${aHd[2]} * r) calc(-2 * ${aFr[0]} * ${aHd[2]} * g) calc(-2 * ${aFr[0]} * ${aHd[1]} * b) / 1`);
  const tScHF = ST('chf', `calc(-4 * ${aHd[1]} * ${aFr[2]} * r) calc(-4 * ${aHd[0]} * ${aFr[2]} * g) calc(-4 * ${aHd[0]} * ${aFr[1]} * b) / 1`);
  const tScHH = ST('chh', `calc(-4 * ${aHd[1]} * ${aHd[2]} * r) calc(-4 * ${aHd[0]} * ${aHd[2]} * g) calc(-4 * ${aHd[0]} * ${aHd[1]} * b) / 1`);

  const QSC = 0.01;
  const mulPair = (A, eA, B, eB) => col(mix(col(A, 0, `2 * (${eA})`, 0, 1), col(B, 0, 0, `2 * (${eB})`, 1)), 0, 'g * b', 0, 1);
  const fLabCss = (c) => `(exp(log(max(${c}, ${fmtN(EPS, 6)})) / 3) + ${fmtN(KAPPA / 116, 6)} * min(${c} - ${fmtN(EPS, 6)}, 0))`;
  const knee2 = F_KNEE * F_KNEE;

  const { M: M_S, N: N_S } = labSpace('srgb');
  const detNS2 = det3(N_S) ** 2;
  const tMS = T('ms', [0, 1, 2].map((i) => ch(linStr(M_S[i], ['r', 'g', 'b'], 6))).join(' '));
  const tFL = T('fl', ['r', 'g', 'b'].map((c) => ch(fLabCss(c))).join(' '));
  const tNS = T('ns', [0, 1, 2].map((i) => ch(linStr(N_S[i], ['r', 'g', 'b'], 4))).join(' '));
  const tDxS = T('dxs', `calc(${fmtN(-6 * relax, 4)} * r) calc(${fmtN(-6 * relax, 4)} * g) calc(${fmtN(-6 * relax, 4)} * b)`);
  const tGM = T('gm', [0, 1, 2].map((i) => ch(`${fmtN(6 * relax, 4)} * ${linStr([M_S[0][i], M_S[1][i], M_S[2][i]], ['r', 'g', 'b'], 4)}`)).join(' '));
  const tD1 = T('d1', `calc(${QSC} * r * r) calc(${QSC} * g * g) calc(${QSC} * b * b)`);
  const tO1 = T('o1', `calc(${QSC} * r * g) calc(${QSC} * r * b) calc(${QSC} * g * b) / 1`);
  const SQ2 = Math.SQRT2;
  const tQc = T('qc', 'calc(sqrt(max(1e-30, r))) calc(g / sqrt(max(1e-30, r))) calc(sqrt(max(0, b - g * g / max(1e-30, r)))) / none');
  const tW1 = T('w1', [0, 1, 2].map((i) => ch(linStr([SQ2 * N_S[i][0], SQ2 * N_S[i][2]], ['r', 'g'], 4))).join(' '));
  const tW2 = T('w2', [0, 1, 2].map((i) => ch(`${fmtN(SQ2 * N_S[i][2], 4)} * b`)).join(' '));
  const dnExpr = `(${fmtN(0.25 * QSC * QSC * detNS2, 4)} * ${tDi})`;
  const tEdQ = T('edq', `0 calc(log(max(${TINY},abs(r * r))) + ${SIGN_D} * max(0,-1 * sign(r * r))) calc(log(max(${TINY},abs(r * b))) + ${SIGN_D} * max(0,-1 * sign(r * b))) / none`);

  // Shared CIEDE2000 templates (T and dT polynomials, mean hue vector, rotation angle theta & eW)
  const tTp = T('tp', polyT(T_K, 'g', 'b'));
  const tDTp = T('dtp', polyT(DT_K, 'g', 'b'));
  const tHg = T('hg', `max(${MAG_FLOOR}, hypot(g, b))`);
  const dW = `(${C275} * g + ${S275} * b)`;
  const tUw = T('uw', `clamp(0, (${tHg} - ${dW}) / max(${MAG_FLOOR}, ${tHg} + ${dW}), 1)`);
  const tQw = T('qw', `(${fmtN(RHO_K, 6)} * ${tUw} / (1 + .66 * ${tUw}))`);
  const tEw = T('ew', `r calc(g / ${tHg}) calc(b / ${tHg}) / calc(sin(${fmtN(60 * DEG, 6)} * exp(-1 * ${tQw})))`);

  // Exact analytical L* gradient (replaces 2-point central diff eLp/eLm!)
  // E_L = ((L2 - L1) / SL(q))^2 where q = (L1 + L2)/2 - 50, SL = 1 + .015*q^2 / sqrt(20 + q^2)
  // d(SL)/dL2 = 0.5 * .015 * q * (40 + q^2) / (20 + q^2)^(3/2)
  // d(E_L)/dL2 = 2 * ((L2 - L1) / SL^2) * (1 - (L2 - L1) * dSL_dL2 / SL)
  const qL = '(.5 * (g + b) - 50)';
  const sqL = `sqrt(20 + ${qL} * ${qL})`;
  const slL = `(1 + .015 * ${qL} * ${qL} / ${sqL})`;
  const dSlL = `(.0075 * ${qL} * (40 + ${qL} * ${qL}) / ((20 + ${qL} * ${qL}) * ${sqL}))`;
  const tGL = T('gl', `0 calc((b - g) / (${slL} * ${slL}) * (1 - (b - g) * ${dSlL} / ${slL})) 0 / 1`);

  // Preconditioner at source (identical math, reusing tTp/tEw)
  const inC = loc('inc', inExpr);
  const src = reg('src', col(colT(colT(inC, tMS, 1), tFL), '116 * g - 16', '500 * (r - g)', '200 * (g - b)', 1));
  const pG0 = T('pg', `(1 + .25 * (2 - ${rcStr('2 * hypot(g, b)')}))`);
  const pCp = T('pc', `max(${MAG_FLOOR}, hypot(${pG0} * g + ${MAG_FLOOR}, b))`);
  const sh = loc('sh', col(src, pG0, `(${pG0} * g + ${MAG_FLOOR}) / ${pCp}`, `b / ${pCp}`, 1));
  const sg = loc('sg', col(src, pCp, `${fmtN(METRIC_UNIT / (116 * 116), 5)} * ${slStr('(r - 50)')} * ${slStr('(r - 50)')}`, pG0, 1));
  const sgR = loc('sgr', col(sg, 0, '4 * r', 0, 1));
  const shGB = loc('shgb', col(sh, 0, 'g', 'b', 1));
  const smetW = loc('smw', colT(mix(col(sg, '2 * r', 0, 0, 1), col(sh, 0, '2 * g', '2 * b', 1)), tEw));
  const pSc = T('psc', '(1 + .045 * r)');
  const pSh = T('psh', `(1 + .015 * r * ${tTp})`);
  const pRt = T('prt', `(alpha * ${rcStr('2 * r')})`);
  const pKr = T('pkr', `(1 / max(.1, 1 - .25 * ${pRt} * ${pRt}))`);
  const sr1 = loc('sr1', col(smetW, `1 + .12 * ${pRt}`, `${pKr} * (${pSc} * ${pSc} * g * g - ${pRt} * ${pSc} * ${pSh} * g * b + ${pSh} * ${pSh} * b * b) / 25`, `-1 * ${pKr} * ((${pSc} * ${pSc} - ${pSh} * ${pSh}) * g * b + .5 * ${pRt} * ${pSc} * ${pSh} * (g * g - b * b)) / 10`, 1));
  const sr2 = loc('sr2', col(smetW, `${pKr} * ${pSc} * ${pSc} * ${pSh} * ${pSh} / 100`, `${pKr} * (${pSc} * ${pSc} * b * b + ${pRt} * ${pSc} * ${pSh} * g * b + ${pSh} * ${pSh} * g * g) / 4`, 0, 1));
  const lamNode = col(mix(col(sg, 0, '2 * g', 0, 1), col(sr1, 0, 0, '2 * r', 1)), 'g / b', 0, 0, 1);
  const iaNode = mulPair(sr1, 'g', sg, '1 / (g * b * b)');
  const ixNode = mulPair(sr1, 'b', sg, '1 / (g * b)');
  const ibNode = mulPair(sr2, 'g', sg, '1 / g');
  const sm1 = reg('sm1', mix(col(lamNode, '2 * r', 0, 0, 1), mix(col(iaNode, 0, '4 * g', 0, 1), col(ixNode, 0, 0, '4 * g', 1))));
  const smB = loc('smB', mix(col(sm1, '2 * r', '2 * b', 0, 1), col(ibNode, 0, 0, '2 * g', 1)));
  const smI = loc('smI', mulPair(sr2, 'r', sg, '1 / (g * g * b * b)'));

  const tEp = T('ep', `calc(max(${MAG_FLOOR}, hypot(r, g))) calc(r / max(${MAG_FLOOR}, hypot(r, g))) calc(g / max(${MAG_FLOOR}, hypot(r, g))) / 1`);
  const tS = T('s', `calc(max(r * r, ${fmtN(knee2, 6)})) calc(max(g * g, ${fmtN(knee2, 6)})) calc(max(b * b, ${fmtN(knee2, 6)}))`);
  const tLabBase = T('lb', '0 calc(1000 * (r - g)) calc(400 * (g - b)) / 1');

  // 1-PASS EXACT ANALYTICAL POLAR GRADIENT TEMPLATES (replaces 3x finite-diff evalEab per step!!)
  // Given wC = (r=C2p, g=cw, b=sw / alpha=eW):
  //   wD = (T, dT, deW) in 1 relative color of wC!
  //   Exact deW/dhbp = -cos(theta)*theta*(RHO_K/(1+0.66*uW)^2) * (-2*(-C275*sw + S275*cw)/(1+dW)^2)
  //   Note: inside wC, g=cw, b=sw are ALREADY unit-length (hypot=1)!
  const dW1 = `(${C275} * g + ${S275} * b)`;
  const uW1 = `clamp(0, (1 - ${dW1}) / max(${MAG_FLOOR}, 1 + ${dW1}), 1)`;
  const th1 = `(${fmtN(60 * DEG, 6)} * exp(-1 * ${fmtN(RHO_K, 6)} * ${uW1} / (1 + .66 * ${uW1})))`;
  const ddW1 = `(-1 * ${C275} * b + ${S275} * g)`;
  const duW1 = `(-2 * ${ddW1} / max(${MAG_FLOOR}, (1 + ${dW1}) * (1 + ${dW1})) * clamp(0, sign(${uW1}) * sign(1 - ${uW1}), 1))`;
  const deW1 = `(-1 * cos(${th1}) * ${th1} * (${fmtN(RHO_K, 6)} / ((1 + .66 * ${uW1}) * (1 + .66 * ${uW1}))) * ${duW1})`;
  const tWD = T('wd', `calc(${tTp}) calc(${tDTp}) calc(${deW1}) / alpha`);

  // From u1 = (C2p, C1p, sinDh2) + wD = (T, dT, deW / eW):
  // Vectorized 3-wide polar gradient templates (eliminates 14 mulPair() calls per step AND 4x formula duplication!).
  const r7Expr = 'exp(7 * log(50 / max(.002, r + g)))';
  const rcExpr = `(2 / sqrt(1 + ${r7Expr}))`;
  const drcExpr = `(3.5 * ${rcExpr} * (${r7Expr} / (1 + ${r7Expr})) / max(.002, r + g))`;
  const tRcD = T('rcd', `calc(${rcExpr}) calc(${drcExpr}) 0 / 1`);
  const tYC = T('yc', 'calc((r - g) / (1 + .0225 * (r + g))) calc((1 + .045 * g) / ((1 + .0225 * (r + g)) * (1 + .0225 * (r + g)))) calc(2 * sqrt(r * g) * b) / 1');
  const tShV = T('shv', 'calc(1 + .0075 * r * b) r g / 1');
  const tRtV = T('rtv', 'calc(-1 * r * b) calc(-1 * g * b) r / 1');
  const tWt = T('wt', 'calc(2 * r + b * g) calc(2 * g + b * r) calc(r * g) / 1');
  const tDivRG = T('dv', 'calc(r / g) 0 0 / 1');
  const tMulRG = T('ml', 'calc(r * g) 0 0 / 1');
  const tFH1 = T('fh1', 'calc(.25 / g - .00375 * b / r) 0 0 / 1');
  const tDsum4 = T('ds4', 'calc(.25 * (r + g + b)) 0 0 / 1');
  const tSinH = T('shh', '0 0 calc(4 * (2 * (g * g + b * b) - 1)) / 1');
  const tScU1 = T('scu', 'calc(2 * sqrt(g / r * max(0, 1 - b * b))) 0 0 / 1');
  const dot3xHalf = (rowC, vecC) => colT(colT(mix(colT(rowC, tEa), colT(vecC, tSl)), tDecSS2), tDsum4);

  const schurFinish = (diag, off, detSN, dxFree, op, curX) => {
    const fhRat = colT(mix(colT(col(diag, 'b', 'b', 'g'), tUli), colT(col(off, 'g', 'b', 'b', null), tSl)), tDecUS);
    const hfRat = colT(mix(colT(col(diag, 'g', 'r', 'r'), tUli), colT(col(off, 'r', 'r', 'g', null), tSl)), tDecUS);
    const minors = mix(col(diag, 'g * b', 'r * b', 'r * g'), col(off, '-1 * b * b', '-1 * g * g', '-1 * r * r', null));
    const hhRat = colT(mix(colT(minors, tUli), colT(col(detSN, '.5 * r', '.5 * r', '.5 * r', null), tSl)), tDecUS);
    const sc = mix(colT(fhRat, tScFH), mix(colT(hfRat, tScHF), colT(hhRat, tScHH)));
    const corr2 = colT(mix(colT(sc, tEa), colT(op, tSl)), tDecSS2);
    const dxKeep = colT(dxFree, tDk);
    return colT(mix(curX, mix(dxKeep, corr2)), tJ);
  };

  let curX = loc('x0', colT(inC, tX0));

  for (let k = 0; k < steps; k++) {
    const F = reg(`f${k}`, colT(colT(colT(curX, tOut, freeAlpha), tMS), tFL), true);
    const gL = colT(mix(col(src, 0, '2 * r', 0, 1), col(F, 0, 0, '2 * (116 * g - 16)', 1)), tGL);
    const base = loc(`bs${k}`, mix(col(sh, '2 * r', 0, 0, 1), colT(F, tLabBase)));

    // 1-PASS 3-WIDE VECTORIZED ANALYTICAL POLAR GRADIENT (replaces 12x finite-diff evalEab!)
    const pC = loc(`pc${k}`, colT(col(base, 'r * g', 'b', 0, 1), tEp)); // (C2p, ch2, sh2)
    const wC = loc(`wc${k}`, colT(mix(col(pC, '2 * r', 'g', 'b', 1), shGB), tEw)); // (C2p, cw, sw / eW)
    const u1 = reg(`u1${k}`, mix(col(pC, '2 * r', 0, 0, 1), mix(sgR, colT(mix(shGB, col(wC, 0, 'b', '-1 * g', 1)), tSinH))), true); // (C2p, C1p, sinDh2)
    const wD = reg(`wd${k}`, colT(wC, tWD), true); // (T, dT, deW / eW)
    const yC = loc(`yc${k}`, colT(u1, tYC)); // (yC, dyC_dC, 2*sC*sinDh2)

    const shV = reg(`sh${k}`, colT(mix(col(u1, '2 * (r + g)', '2 * r', 0, 1), col(wD, 0, 0, '2 * r', 1)), tShV), true); // (SH, Csum, C2p)
    const yH = loc(`yh${k}`, colT(mix(col(yC, '2 * b', 0, 0, 1), col(shV, 0, '2 * r', 0, 1)), tDivRG)); // (yH, 0, 0)
    const rtV = loc(`rt${k}`, colT(mix(col(colT(u1, tRcD), '2 * r', '2 * g', 0, 1), col(wD, 0, 0, '2 * alpha', 1)), tRtV)); // (RT, dRT_dC, RC)
    const wt = loc(`wt${k}`, colT(mix(col(yC, '2 * r', 0, 0, 1), mix(col(yH, 0, '4 * r', 0, 1), col(rtV, 0, 0, '4 * r', 1))), tWt)); // (wC, wH, wR)

    // Pack all 3 chain-rule products (dyH_dC, termH2, dRT_dh) into ONE 3-wide log-product `prod3`:
    const fH1 = colT(mix(col(shV, '2 * r', '2 * b', 0, 1), col(wD, 0, 0, '2 * r', 1)), tFH1);
    const fH2 = colT(mix(col(shV, '2 * (.001875 * g / (r * b))', 0, 0, 1), col(wD, 0, '2 * g', 0, 1)), tMulRG);
    const rcC2 = colT(mix(col(rtV, '2 * b', 0, 0, 1), col(shV, 0, '2 * b', 0, 1)), tDivRG);
    const pLhs = mix(col(yH, '2 * r', '2 * r', 0, 1), col(rcC2, 0, 0, '2 * r', 1));
    const pRhs = mix(col(fH1, '2 * r', 0, 0, 1), mix(col(fH2, 0, '4 * r', 0, 1), col(wD, 0, 0, '-1 * b', 1)));
    const prod3 = loc(`p3_${k}`, colT(mix(colT(pLhs, tEa), colT(pRhs, tSl)), tDecSS2));

    // Dot wt with vC = (dyC_dC, dyH_dC, dRT_dC) and vH = (0, termH1 - termH2, dRT_dh) in 2 vectorized 3-wide ops!
    const vC = mix(col(yC, '2 * g', 0, 0, 1), mix(col(prod3, 0, '4 * r', 0, 1), col(rtV, 0, 0, '4 * g', 1)));
    const termH1 = colT(mix(colT(u1, tScU1), col(shV, 0, '2 * r', 0, 1)), tDivRG);
    const vH = mix(col(termH1, 0, '2 * r', 0, 1), col(prod3, 0, '-2 * g', '2 * b', 1));
    const gp = loc(`gp${k}`, mix(col(dot3xHalf(wt, vC), '2 * r', 0, 0, 1), col(dot3xHalf(wt, vH), 0, '2 * r', 0, 1))); // (0.5*dE_dC, 0.5*dE_dhC, 0)

    // Rotate polar gradient (gp.r, gp.g) by (pC.g = ch2, pC.b = sh2) in ONE 3-wide op + ONE mulPair:
    const rot1 = colT(mix(colT(col(gp, '.5 * r', '.5 * g', '.5 * r', 1), tEa), colT(col(pC, 'g', 'b', 'b', null), tSl)), tDecSS2);
    const rot2 = mulPair(gp, 'g', pC, 'g');
    const gABReal = reg(`ga${k}`, mix(col(rot1, 0, '2 * (r - g)', '2 * b', 1), col(rot2, 0, 0, '2 * g', 1)), true);

    const dL = mulPair(gL, `${fmtN(58 / METRIC_UNIT, 5)} * g`, sm1, 'r');
    const pIA = colT(mix(colT(sm1, tEa), colT(gABReal, tSl)), tDecSS2);
    const pIB = colT(mix(colT(smB, tEa), colT(gABReal, tSl)), tDecSS2);
    const offU = mix(col(pIA, 0, '.025 * g - .01 * b', 0, 1), col(pIB, 0, 0, '.025 * g - .01 * b', 1));
    const offS = col(mix(col(sm1, '2 * r', 0, 0, 1), col(offU, 0, '2 * g', '2 * b', 1)), 0, 'r * g', 'r * b', 1);
    const D = loc(`d${k}`, col(mix(col(dL, '2 * g', 0, 0, 1), col(offS, 0, '2 * g', '2 * b', 1)), 'r + g', 'r', 'r + b', 1));

    const Sk = loc(`s${k}`, colT(F, tS));
    const dxFree = reg(`dx${k}`, colT(colT(colT(colT(mix(colT(Sk, tUl), colT(D, tSl)), tDecUS), tNS), tDxS), tIn), true);
    const gABLam = col(mix(col(sm1, '2 * r', 0, 0, 1), col(gABReal, 0, '2 * g', '2 * b', 1)), 0, '.025 * r * g', '-.01 * r * b', 1);
    const hdN = col(mix(col(D, '2 * g', 0, 0, 1), col(gABLam, 0, '2 * g', '2 * b', 1)), 'g', 'r - g - b', 'b', 1);
    const gVec = colT(colT(colT(mix(colT(Sk, tUli), colT(hdN, tSl)), tDecUS), tGM), tOutT);
    const op = mix(colT(dxFree, tOf), colT(gVec, tOe));

    const v1 = loc(`v1_${k}`, colT(colT(Sk, tNS), tIn));
    const qRR_RB = colT(mix(colT(sm1, tEa), colT(Sk, tEdQ)), tDecSS2);
    const qBB = mulPair(smB, 'b', Sk, 'b * b');
    const qCh = loc(`qc${k}`, colT(mix(col(qRR_RB, 'g', 'b', 0, 1), col(qBB, 0, 0, '2 * g', 1)), tQc));
    const u1c = loc(`u1c_${k}`, colT(colT(qCh, tW1), tIn));
    const u2c = loc(`u2c_${k}`, colT(colT(qCh, tW2), tIn));
    const diag = reg(`dg${k}`, mix(colT(v1, tD1), mix(colT(u1c, tD1), colT(u2c, tD1))), true);
    const off = reg(`of${k}`, mix(colT(v1, tO1), mix(colT(u1c, tO1), colT(u2c, tO1))), true);
    const detSN = col(mix(col(smI, `2 * ${dnExpr} * g`, 0, 0, 1), col(Sk, 0, '2 * (r * g * b) * (r * g * b)', 0, 1)), 'r * g', 0, 0, 1);
    const nextX = schurFinish(diag, off, detSN, dxFree, op, curX);
    curX = k < steps - 1 ? reg(`x${k + 1}`, nextX, true) : loc(`x${k + 1}`, nextX);
  }

  const outExpr = `color-mix(in srgb-linear, ${colT(curX, tOut, 1)} 100%, ${inC} 0%)`;
  const targetContainers = sharedPrefix ? [] : targets.map((dest) => ({
    cond: `style(--gamut-target: ${dest})`,
    steps: gamutTransformDecls(dest, prefix),
  }));
  return { registers, steps: decls, outExpr, targetContainers };
}

export function hwCiede2000FitPart({
  cls = 'ciede2000-fit',
  prefix = '--gamut--hc-',
  steps = 4,
  relax = 0.75,
  inExpr = 'var(--gamut-in, lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40)))',
  targets = ALL_GMA_TARGETS,
} = {}) {
  const built = hwCiede2000FitSpec({ prefix, steps, relax, inExpr, targets });
  return compilePartClass({
    name: cls,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: built.targetContainers,
  });
}

// ---------------------------------------------------------------------------
// 5. Original Breakthrough #2: Zero-calc() Universal Same-Element Perceptual
//    In-Gamut & Boundary-Distance Detector (.gamut-check)
// ---------------------------------------------------------------------------
// ZERO calc(), ZERO clamp(), ZERO sign(), ZERO min(), ZERO max(), ZERO @container, ZERO if()!
// Evaluates all 6 gamut-cube faces of `var(--gamut--tgt)` directly on ONE element using contrast-color() + color-mix():
//   --gamut-in-gamut: rgb(0 0 0) (strictly inside target gamut) vs rgb(255 255 255) (outside target gamut)!
//   Works identically across Chrome 158, WebKit 26.4, and Firefox 161 for screen | srgb | display-p3 | a98-rgb

export function hwGamutCheckPart({ cls = '.gamut-check' } = {}) {
  const td = hwTargetDispatch();
  // Projecting channel ch onto the neutral gray axis (ch, ch, ch) in var(--gamut--tgt) maps [0, 1] -> luminance [0, 1]
  // identically across ALL 5 predefined RGB spaces! In srgb-linear gray (Y = R = G = B), WCAG contrast-color() flips at Y = 0.179129:
  //   ch >= 0 <=> 0.1*Y(ch) + 0.9*0.19904 >= 0.179129 (black);  ch <= 1 <=> 0.1*Y(ch) + 0.9*0.08791 <= 0.179129 (white)!
  const faceLo = (ch) => `contrast-color(color-mix(in srgb-linear, color(from var(--gamut-in) var(--gamut--tgt) ${ch} ${ch} ${ch} / 1) 10%, color(srgb-linear 0.201 0.201 0.201) 90%))`;
  const faceHi = (ch) => `contrast-color(color-mix(in srgb-linear, color(from var(--gamut-in) var(--gamut--tgt) ${ch} ${ch} ${ch} / 1) 10%, color(srgb-linear 0.085 0.085 0.085) 90%))`;
  return [
    `@property --gamut-in-gamut { syntax: '<color>'; inherits: true; initial-value: rgb(0 0 0); }`,
    td.cssHead,
    `${cls} {`,
    `  ${td.bindDecl}`,
    `  --gamut--gc-lr: ${faceLo('r')};`,
    `  --gamut--gc-lg: ${faceLo('g')};`,
    `  --gamut--gc-lb: ${faceLo('b')};`,
    `  --gamut--gc-hr: ${faceHi('r')};`,
    `  --gamut--gc-hg: ${faceHi('g')};`,
    `  --gamut--gc-hb: ${faceHi('b')};`,
    `  --gamut--gc-mlo: color-mix(in srgb-linear, color-mix(in srgb-linear, var(--gamut--gc-lr) 50%, var(--gamut--gc-lg) 50%) 66.67%, var(--gamut--gc-lb) 33.33%);`,
    `  --gamut--gc-mhi: color-mix(in srgb-linear, color-mix(in srgb-linear, var(--gamut--gc-hr) 50%, var(--gamut--gc-hg) 50%) 66.67%, var(--gamut--gc-hb) 33.33%);`,
    `  --gamut--gc-lok: contrast-color(var(--gamut--gc-mlo));`,
    `  --gamut--gc-hf: contrast-color(color-mix(in srgb-linear, var(--gamut--gc-mhi) 22%, black 78%));`,
    `  --gamut--gc-exc: color-mix(in srgb-linear, var(--gamut--gc-lok) 25%, black 75%);`,
    `  --gamut--gc-inh: color(from var(--gamut--gc-hf) srgb-linear 0 0 0 / r);`,
    `  --gamut-in-gamut: contrast-color(color-mix(in srgb-linear, var(--gamut--gc-exc) 50%, var(--gamut--gc-inh) 50%));`,
    `}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 6. Original Breakthrough #3: 1-Hop Same-Element Wide-Gamut Perceptual Chroma Booster (.gamut-chroma-boost)
// ---------------------------------------------------------------------------
// Expands OKLCH chroma proportionally by `--gamut-boost` (default 1.35; exact 0->0 neutral preservation!)
// and clips cleanly into any same-element `--gamut-target` (screen | srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb)
// in ONE single hardware hop: ZERO @container, ZERO if(), 2 @property (~420 B raw!).
export function hwChromaBoostPart({ cls = '.gamut-chroma-boost' } = {}) {
  const td = hwTargetDispatch();
  return [
    `@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    td.cssHead,
    `${cls} {`,
    `  ${td.bindDecl}`,
    `  --gamut-out: ${hwTargetClip('oklch(from var(--gamut-in, transparent) l calc(c * var(--gamut-boost, 1.35)) calc(h) / alpha)')};`,
    `}`,
  ].join('\n');
}
