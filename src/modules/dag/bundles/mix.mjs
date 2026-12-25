// Typed Color-Math DAG Port of the `mix` Bundle (`modules/dag/bundles/mix.mjs`).
//
// Ports all 6 parts of `BUNDLES.mix` onto `Dag` + `scheduleDag` + `lowerClass` + `lowerFn`:
//   1. `fit-gradient`      — 9-stop OKLCH mapped gradient, three boundary steps,
//                            two trials per stop for the secant (`symTok <= 56,000`),
//                            all 5 gamuts, all 4 hue modes, `.gradient-ease`, `--gamut-fit-gradient()`.
//   2. `color-mix`         — 6-color CSS Color 5 `color-mix()` with exact 0%+0% -> 50% `share(k)`,
//                            `<percentage>` IACVT gate, `.mix-paint` Kubelka-Munk 18-wavelength pigment
//                            mixing (4-sf constants, `<= 1e-4` vs spectral.js 3.0.0), `--gamut-color-mix()`.
//   3. `color-interpolate` — 8-stop CSS Values 5 color fold, missing-position `<percentage>` gate,
//                            `--gamut-color-interpolate()`.
//   4. `color-layers`      — 6-layer Porter-Duff + all 15 blend modes (11 separable + 4 non-separable),
//                            pinned `a2..a4` + `r1..r5` for Firefox Q77 + FL5 isolation, `--gamut-color-layers()`.
//   5. `palette-step`      — Material 3 NJ=1 CAM16 tonal palette with Firefox `sign(0)` guard,
//                            `sibling-index()` gated behind `if()`, 5-gamut `--gamut-target` support,
//                            `--gamut-palette-step()`.
//   6. `hct`               — HCT color constructor sharing the exact same CAM16/HCT DAG kernel as
//                            `palette-step`, `--gamut-hct()`.
// SPDX-License-Identifier: MIT AND Apache-2.0

import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import paintData from '../../../paint.json' with { type: 'json' };
import {
  CHROME_FN_SUPPORTS, FN_SUPPORTS, IF_SUPPORTS, NOT_FIREFOX_SUPPORTS, NOT_IF_SUPPORTS, SEED,
} from '../../common.mjs';
import { gamutSpace, gamutTransformDecls } from '../../active-set-gma.mjs';
import { WEBKIT_WITHOUT_IF } from '../../capabilities.mjs';
import { chromaStep, INSIDE_RGB } from './chroma-step.mjs';
import { ALL_GMA_TARGETS } from '../../direct-3d-gma.mjs';
import { Dag } from '../ir.mjs';
import { sharedBankSlots } from '../../bundle-abi.mjs';
import { scheduleDag } from '../schedule.mjs';
import { emitColorOrAny, lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { parseColor, toXyz65, fromXyz65 } from '../eval-js.mjs';

export const MIX_PARTS = ['fit-gradient', 'color-mix', 'color-interpolate', 'color-layers', 'palette-step', 'hct'];

const PUBLIC_OUT = Object.freeze({ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' });
const MIX_COUNT = 6;
const LAYERS = 6;
const SCALE_STOPS = 8;
const GRAD_STOPS = 9;
// fit-gradient's three bisection widths toward the gamut edge after the analytic lightness/chroma start.
const FIT_GRADIENT_V_STEPS = Object.freeze([0.07, 0.035, 0.018]);
const FIT_GRADIENT_PROBE = 0.056;
// A source's registered alpha is 1 - ROOM_SCALE * chroma: chroma up to 1 / ROOM_SCALE keeps its room exact.
const ROOM_SCALE = 1.6;
const NONE_SRGB = 'color(srgb none none none / none)';

// ---------------------------------------------------------------------------
// Shared Helpers
// ---------------------------------------------------------------------------

function fnNoneNum(d, prop, defaultVal, { range = [-Infinity, Infinity] } = {}) {
  const inp = d.input(prop, { kind: 'num', defaultVal, range });
  return d.select([{ cond: { kind: 'style', prop, value: 'none' }, value: d.num(defaultVal) }], inp);
}

function fnCountDag(d, prefix, count) {
  return d.add(...Array.from({ length: count }, (_, i) => d.select(
    [{ cond: { kind: 'style', prop: `${prefix}${i + 1}` }, value: d.num(1) }],
    d.num(0),
  )));
}

// Shared mutually-exclusive register names across the 6 mix parts (each internal register is `inherits: false`,
// preserving the layer registers and the unique `--gamut--mt-yf` for `@container style(--gamut--mt-yf: ...)`).
const MIX_COLOR_BANK = [
  '--gamut--ly-r1', '--gamut--ly-r2', '--gamut--ly-r3', '--gamut--ly-r4', '--gamut--ly-r5',
  '--gamut--ly-a2', '--gamut--ly-a3', '--gamut--ly-a4', '--gamut--fg-n8',
];
const MIX_NUM_BANK = Array.from({ length: 9 }, (_, i) => `--gamut--n${i}`);

// ---------------------------------------------------------------------------
// 1. `color-mix` + `.mix-paint` (Kubelka-Munk 18-wavelength pigment mixing)
// ---------------------------------------------------------------------------

function computeMixPctsJs(env) {
  const inputs = env?.inputs ?? {};
  const count = inputs['--gamut-count'] !== undefined ? Number(inputs['--gamut-count']) : 2;
  const used = [];
  const v = [];
  for (let k = 1; k <= MIX_COUNT; k++) {
    used.push(Math.max(0, Math.min(1, count - (k - 1))));
    const raw = inputs[`--gamut-pct-${k}`];
    if (raw === undefined || raw === null || raw === '' || raw === 'initial' || raw === 'none') {
      v.push(-1e25);
    } else {
      const n = Number(raw);
      v.push(Number.isFinite(n) ? n : (k <= 2 ? NaN : -1));
    }
  }
  let S = 0, O = 0;
  for (let i = 0; i < MIX_COUNT; i++) {
    S += used[i] * Math.max(0, v[i]);
    O += used[i] * (v[i] < -0.5 ? 1 : 0);
  }
  S = Math.min(100, S);
  O = Math.max(1, O);
  const rem = (100 - S) / O;
  const p = [];
  let T = 0;
  for (let i = 0; i < MIX_COUNT; i++) {
    const pi = used[i] * (Math.max(0, v[i]) + (v[i] < -0.5 ? rem : 0));
    p.push(pi);
    T += pi;
  }
  return { p, T };
}

function addMixPercentages(d, { forFn = false } = {}) {
  const countIn = forFn
    ? fnCountDag(d, '--gamut-', MIX_COUNT)
    : d.input('--gamut-count', { kind: 'num', defaultVal: 2, range: [0, 100] });

  const used = [];
  const v = [];
  for (let k = 1; k <= MIX_COUNT; k++) {
    const u = k === 1 ? d.clamp(0, countIn, 1) : d.clamp(0, d.sub(countIn, k - 1), 1);
    used.push(u);
    const prop = `--gamut-pct-${k}`;
    if (forFn) {
      const val = fnNoneNum(d, prop, -1e25);
      v.push(val);
    } else if (k <= 2) {
      // Slots 1..2 are active whenever count >= 2; invalid syntax makes --gamut-out IACVT directly.
      const inp = d.input(prop, { kind: 'num', defaultVal: -1e25 });
      v.push(d.add(inp, 0));
    } else {
      // Slots 3..6 register <number> guards n0..n3 so invalid tokens past --gamut-count fall back to 0 -> v = -1.
      const inp = d.input(prop, { kind: 'num', defaultVal: -1e25 });
      const q = d.pin(d.add(inp, 1), { name: MIX_NUM_BANK[k - 3], reason: 'pct-slot-guard' });
      v.push(d.sub(q, 1));
    }
  }

  const specTerms = [];
  const omitTerms = [];
  const badTerms = [];
  for (let i = 0; i < MIX_COUNT; i++) {
    specTerms.push(d.mul(used[i], d.max(0, v[i])));
    omitTerms.push(d.mul(used[i], d.pos(d.sub(-0.5, v[i]))));
    // Valid pct is either omitted (< -1e24) or in [0, 100]: bad = (v > -1e24) && (|v - 50| > 50).
    const isSpec = d.pos(d.add(v[i], 1e24));
    const outOfRange = d.pos(d.sub(d.abs(d.sub(v[i], 50)), 50));
    badTerms.push(d.mul(used[i], isSpec, outOfRange));
  }

  const S = d.min(100, d.add(...specTerms));
  const O = d.max(1, d.add(...omitTerms));
  const rem = d.pin(d.div(d.sub(100, S), O), { name: MIX_NUM_BANK[4], reason: 'omitted-share' });

  const p = [];
  for (let i = 0; i < MIX_COUNT; i++) {
    p.push(d.mul(used[i], d.add(d.max(0, v[i]), d.mul(d.pos(d.sub(-0.5, v[i])), rem))));
  }
  const T = d.add(...p);
  const badSum = d.add(...badTerms);
  return { countIn, used, v, rem, p, T, badSum };
}

function checkMixValidEnv(env) {
  const inputs = env.inputs ?? {};
  const count = inputs['--gamut-count'] !== undefined ? Number(inputs['--gamut-count']) : 2;
  const active = Math.min(MIX_COUNT, Math.max(0, count));
  for (let k = 1; k <= active; k++) {
    const raw = inputs[`--gamut-pct-${k}`];
    if (raw === undefined || raw === null || raw === '' || raw === 'initial') continue;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 100) return false;
  }
  return true;
}

function mixGateExprCss() {
  const usedStr = (k) => (k === 1 ? 'clamp(0, var(--gamut-count, 2), 1)' : `clamp(0, var(--gamut-count, 2) - ${k - 1}, 1)`);
  const vStr = (k) => (k <= 2 ? `var(--gamut-pct-${k}, -1e+25)` : `(var(${MIX_NUM_BANK[k - 3]}) - 1)`);
  const badStr = (k) => `(max(0, sign(${vStr(k)} + 1e+24)) * max(0, sign(abs(${vStr(k)} - 50) - 50)))`;
  return `calc((${Array.from({ length: MIX_COUNT }, (_, i) => `${usedStr(i + 1)} * ${badStr(i + 1)}`).join(' + ')}) * 200%)`;
}

export function buildColorMixDag({ forFn = false } = {}) {
  const d = new Dag('color-mix');
  const sp = d.input('--gamut-space', { kind: 'kw', defaultVal: 'oklab' });
  const { p, T, badSum } = addMixPercentages(d, { forFn });

  // Cumulative sums P1..P6 (P6 === T) and exact 0%+0% -> 50% share(k):
  //   share(k) = (P_{k-1} + (1 - sign(P_k))) / (P_k + 2 * (1 - sign(P_k)))
  // When P_{k-1} = 0 and P_k = 0: (0 + 1) / (0 + 2) = 0.5 (50/50!).
  const P = [p[0]];
  for (let i = 1; i < MIX_COUNT - 1; i++) P.push(d.add(P[i - 1], p[i]));
  P.push(T);

  const shareB = (idx) => {
    const zero = d.sub(1, d.sign(P[idx]));
    return d.div(d.add(p[idx], zero), d.add(P[idx], d.mul(2, zero)));
  };

  let cur = d.input('--gamut-1', { kind: 'color', defaultVal: 'transparent', symbolic: true });
  for (let k = 2; k <= MIX_COUNT; k++) {
    // Unset color k falls back to `cur` in DAG/evalDag; class mode rewrites to IACVT short-circuit
    // `var(--gamut-k)` BEFORE `calc(shareB * 100%)` so unset slots abort with 0 calc expansion!
    const ck = d.input(`--gamut-${k}`, { kind: 'color', fallback: cur, symbolic: true });
    let next = d.mix(sp, cur, ck, { pB: shareB(k - 1) });
    if (k === 2 || k === 4 || k === 6) {
      next = d.pin(next, { name: MIX_COLOR_BANK[(k / 2) - 1], reason: 'mix-stage-barrier' });
    }
    cur = next;
  }
  const res = cur;

  const tFrac = d.min(1, d.div(d.round(T, 0.001), 100));

  let out;
  if (forFn) {
    const gateCss = 'color-mix(in var(--gamut-space, oklab), var(--gamut-1, transparent) --gamut--mx-pg(calc(var(--_b_bad) * 200%)), var(--gamut-1, transparent) 100%)';
    const gateNode = d.raw(gateCss, {
      kind: 'color',
      jsEval: (env) => {
        const rawSp = String(env.inputs?.['--gamut-space'] ?? 'oklab').trim().split(/\s+/)[0] || 'oklab';
        return { space: rawSp === 'xyz' ? 'xyz-d65' : rawSp, coords: [null, null, null], alpha: null };
      },
    });
    const resGated = d.mix(sp, res, gateNode, { pA: 1, pB: 0 });
    out = d.mix(sp, res, resGated, { pA: tFrac, pB: 0 });
  } else {
    // Exact 0.1.5 single-mix IACVT `<percentage>` gate: `--gamut--mx-g` is `0%` valid / `200%` IACVT,
    // `resGated = color-mix(in sp, res 100%, var(--gamut-1, transparent) 0%)` preserves `none` components
    // and `0% + 0% -> 50/50` while propagating invalid `--gamut-1` directly to `--gamut-out` (FL5).
    const c1 = d.input('--gamut-1', { kind: 'color', defaultVal: 'transparent', symbolic: true });
    const resGated = d.mix(sp, res, c1, { pA: 1, pB: 0 });
    const validGate = d.raw('1', { kind: 'kw', range: [0, 1], jsEval: (env) => (checkMixValidEnv(env) ? 1 : 0) });
    // In CSS, `0%` is rewritten to `var(--gamut--mx-g)`; in pure-JS `evalDag`, `0% + 0%` gets `1e-12` so
    // `mixColors` preserves exact 50/50 RGB channels at alpha ~0 (matching CSS Color 5 `calc(0%)` in browsers).
    const gatePB = d.raw('0', {
      kind: 'kw',
      range: [0, 0],
      jsEval: (env) => (checkMixValidEnv(env) && computeMixPctsJs(env).T === 0 ? 1e-12 : 0),
    });
    out = d.mix(sp, res, resGated, { pA: d.mul(tFrac, validGate), pB: gatePB });
  }

  d.output('--gamut-out', out);
  if (!forFn) {
    // Expose p1..p6 via distinct wrapper nodes so `p[0..5]` are NOT in `rootSet` (lower-class hoists all 6 once!)
    // and `.color-mix.mix-paint` reuses `--gamut--mx-p1..p6` directly with 0 duplicate `@property`.
    for (let i = 0; i < MIX_COUNT; i++) d.output(`--gamut--mx-p${i + 1}`, d.max(0, p[i]));
  }
  if (forFn) {
    const badPin = d.pin(badSum, { name: '--_bad', reason: 'pct-gate' });
    d.output('--_bad', badPin);
  }
  return d;
}

// Kubelka-Munk 18-wavelength pigment mixing (`src/paint.json`, 4-sf constants, <= 1e-4 vs spectral.js 3.0.0)
export function buildPaintDag({ forFn = false } = {}) {
  const d = new Dag('mix-paint');
  const { A, W } = paintData;
  const S = A[0].length;
  const G = Math.ceil(S / 3);
  let p, T, badSum = null;
  if (forFn) {
    ({ p, T, badSum } = addMixPercentages(d, { forFn: true }));
  } else {
    // The paint class reuses the ordinary mix percentages
    // and validity gate on the same element.
    p = Array.from({ length: MIX_COUNT }, (_, i) => d.raw(`var(--gamut--mx-p${i + 1})`, {
      kind: 'num',
      range: [0, 100],
      jsEval: (env) => computeMixPctsJs(env).p[i],
    }));
    T = d.add(...p);
  }

  // Exact median-basis rewrite from modules/mix.mjs paintIr()
  const B = [
    A[0].map((v, q) => v + A[4][q] + A[5][q] + A[6][q]),
    A[1].map((v, q) => v - A[5][q] - A[6][q]),
    A[2].map((v, q) => v - A[4][q] - A[6][q]),
    A[3].map((v, q) => v - A[4][q] - A[5][q]),
    A[4], A[5], A[6],
  ];
  const pairChs = [
    () => d.min('g', 'b'),
    () => d.min('r', 'b'),
    () => d.min('r', 'g'),
  ];
  const mExpr = d.add(d.min('r', 'g', 'b'), d.max('r', 'g', 'b'));
  const reflCh = (q) => {
    if (q >= S) return d.num(0);
    const s = Number((B[0][q] / 2).toPrecision(3));
    const ds = [B[1][q] + s, B[2][q] + s, B[3][q] + s].map((v) => {
      const k = Math.round(v / 5e-5);
      return Math.abs(k) <= 1 ? 0 : k;
    });
    const resTerms = [];
    for (let i = 0; i < 3; i++) {
      if (ds[i] === 0) continue;
      resTerms.push(
        ds[i] === 1 ? pairChs[i]()
        : ds[i] === -1 ? d.neg(pairChs[i]())
        : ds[i] < 0 ? d.neg(d.mul(pairChs[i](), -ds[i]))
        : d.mul(pairChs[i](), ds[i]),
      );
    }
    const linTerm = (ch, coef) => (coef < 0 ? d.neg(d.mul(ch, d.num(-coef, 4))) : d.mul(ch, d.num(coef, 4)));
    const terms = [
      ...(s ? [d.mul(mExpr, d.num(s, 3))] : []),
      ...(resTerms.length ? [d.mul(d.num(5e-5, 2), d.add(...resTerms))] : []),
      linTerm('r', B[4][q] - s),
      linTerm('g', B[5][q] - s),
      linTerm('b', B[6][q] - s),
    ];
    return d.max(1e-16, d.add(...terms));
  };

  const balSum = (arr) => {
    if (arr.length === 1) return arr[0];
    const h = arr.length >> 1;
    return d.mix('srgb-linear', balSum(arr.slice(0, h)), balSum(arr.slice(h)));
  };
  // In a class, make pigments 3–6 one subtree so a missing tail can drop it whole.
  const mix6 = (arr) => forFn
    ? d.mix('srgb-linear', balSum(arr.slice(0, 4)), d.mix('srgb-linear', arr[4], arr[5]), { pB: d.num(1 / 3, 6) })
    : d.mix('srgb-linear', balSum(arr.slice(0, 2)), balSum(arr.slice(2)), { pA: d.num(1 / 3, 6) });

  const yExpr = d.max(1e-16, d.add(d.mul(d.num(0.212639, 5), 'r'), d.mul(d.num(0.715169, 5), 'g'), d.mul(d.num(0.0721923, 5), 'b')));
  // `reflCh` guarantees each channel >= 1e-16 and `b >= 0`, so `c > 0` and `c * (c + 2 * b) >= 0` (exact 0.1.5).
  const ks = (c) => d.div(d.mul(500, 'alpha', d.sub(1, c), d.sub(1, c)), c);
  const km2 = (c) => d.div('b', d.max(1e-30, d.add('b', c, d.sqrt(d.mul(c, d.add(c, d.mul(2, 'b')))))));

  const cols = Array.from({ length: MIX_COUNT }, (_, i) => d.input(`--gamut-${i + 1}`, { kind: 'color', defaultVal: 'transparent', symbolic: true }));
  const aExprs = p.map((pk) => d.mul(yExpr, pk, pk, d.num(1e-4, 2)));
  // Divide by 0.001 (instead of `* 1000`) so `ir.mjs` preserves the shared `aExprs[i]` ref instead of flattening `1000 * 1e-4`.
  const cNodes = cols.map((col, i) => d.rel(col, 'srgb-linear', [d.div(aExprs[i], 0.001), 0, 0], 1));
  // Store the common sum before introducing missing channels. All nine
  // pairs read this value. A registered color can lose the missing lanes.
  const concentration = forFn ? mix6(cNodes) : d.pin(mix6(cNodes), {
    name: MIX_COLOR_BANK[6], reason: 'km-concentration',
  });
  const cdRaw = d.rel(concentration, 'srgb-linear', [null, null, 'r'], 1);
  const cd = forFn ? d.pin(cdRaw, { name: MIX_COLOR_BANK[6], reason: 'km-denom-share' }) : cdRaw;

  const nNodes = [];
  for (let j = 0; j < G; j++) {
    const chs = [reflCh(3 * j), reflCh(3 * j + 1), reflCh(3 * j + 2)];
    const wksList = cols.map((col, i) => {
      const refIj = d.rel(col, 'srgb-linear', chs, aExprs[i]);
      return d.rel(refIj, 'srgb-linear', [ks('r'), ks('g'), ks('b')], 1);
    });
    nNodes.push(d.pin(mix6(wksList), { name: MIX_COLOR_BANK[j], reason: 'km-band-sum' }));
  }

  // Unpack 6 wavelength-group sums (18 samples) into 9 (num_a, num_b, D) pairs at alpha = 1
  const pairs = [];
  for (let m = 0; m < 3; m++) {
    const a = nNodes[2 * m], b = nNodes[2 * m + 1];
    pairs.push(d.mix('srgb-linear', d.rel(a, 'srgb-linear', ['r', 'g', null], 1), cd));
    pairs.push(d.mix('srgb-linear', d.mix('srgb-linear', d.rel(a, 'srgb-linear', ['b', null, null], 1), d.rel(b, 'srgb-linear', [null, 'r', null], 1)), cd));
    pairs.push(d.mix('srgb-linear', d.rel(b, 'srgb-linear', ['g', 'b', null], 1), cd));
  }

  const fix4 = (x) => Number(x.toFixed(4));
  const row2 = (ch, idx) => {
    const c0 = fix4(W[ch][2 * idx] * 9), c1 = fix4(W[ch][2 * idx + 1] * 9);
    return d.add(
      d.mul('r', d.num(c0, 5)),
      c1 < 0 ? d.neg(d.mul('g', d.num(-c1, 5))) : d.mul('g', d.num(c1, 5)),
    );
  };
  const qs = pairs.map((pr, idx) => {
    const inv = d.rel(pr, 'srgb-linear', [km2('r'), km2('g'), 0], 1);
    return d.rel(inv, 'srgb-linear', [row2(0, idx), row2(1, idx), row2(2, idx)], 1);
  });

  const rgbOut = d.mix('srgb-linear', balSum(qs.slice(0, 8)), qs[8], { pB: d.num(1 / 9, 6) });
  const scaled = d.rel(rgbOut, 'srgb-linear', ['r', 'g', 'b'], d.div(d.min(100, T), 100));

  const gateCss = forFn
    ? `color-mix(in srgb, ${NONE_SRGB} --gamut--mx-pg(calc(var(--_b_bad) * 200%)), ${NONE_SRGB})`
    : `color-mix(in srgb, ${NONE_SRGB} var(--gamut--mx-g), ${NONE_SRGB})`;
  const gateNode = d.raw(gateCss, {
    kind: 'color',
    jsEval: () => ({ space: 'srgb-linear', coords: [null, null, null], alpha: null }),
  });

  const validGate = d.raw('1', { kind: 'kw', range: [0, 1], jsEval: (env) => (checkMixValidEnv(env) ? 1 : 0) });
  const out = d.mix('srgb-linear', scaled, gateNode, { pA: d.min(validGate, validGate), pB: 0 });
  d.output('--gamut-out', out);
  if (forFn) {
    const badPin = d.pin(badSum, { name: '--_bad', reason: 'pct-gate' });
    d.output('--_bad', badPin);
  }
  return d;
}

// ---------------------------------------------------------------------------
// 2. `color-interpolate` (8-stop CSS Values 5 color fold)
// ---------------------------------------------------------------------------

function checkScaleValidEnv(env) {
  const inputs = env.inputs ?? {};
  const stops = inputs['--gamut-stops'] !== undefined ? Math.max(1, Math.min(SCALE_STOPS, Number(inputs['--gamut-stops']))) : 2;
  for (let k = 1; k <= stops; k++) {
    const raw = inputs[`--gamut-at-${k}`];
    if (raw === undefined || raw === null || raw === '' || raw === 'initial') return false;
  }
  return true;
}

function scaleGateExprCss() {
  const terms = Array.from({ length: SCALE_STOPS }, (_, i) => {
    const k = i + 1;
    const u = `max(0, sign(-1e+30 - var(--gamut-at-${k}, -1e+31)))`;
    return k === 1 ? u : `${u} * clamp(0, var(${MIX_NUM_BANK[0]}) - ${k - 1}, 1)`;
  });
  return `calc((${terms.join(' + ')}) * 200%)`;
}

export function buildColorInterpolateDag({ forFn = false } = {}) {
  const d = new Dag('color-interpolate');
  const sp = d.input('--gamut-space', { kind: 'kw', defaultVal: 'oklab' });
  const stopsIn = forFn
    ? fnCountDag(d, '--gamut-', SCALE_STOPS)
    : d.input('--gamut-stops', { kind: 'num', defaultVal: 2, range: [0, 100] });
  const n = d.pin(d.clamp(1, stopsIn, SCALE_STOPS), { name: MIX_NUM_BANK[0], reason: 'stop-count' });
  const t = d.input('--gamut-t', { kind: 'num', defaultVal: 0 });

  const c = [];
  const p = [];
  const e = [];
  const uTerms = [];

  for (let k = 1; k <= SCALE_STOPS; k++) {
    const ck = k === 1
      ? d.input('--gamut-1', { kind: 'color', defaultVal: '#808080', symbolic: true })
      : d.input(`--gamut-${k}`, { kind: 'color', fallback: c[k - 2], symbolic: true });
    c.push(ck);

    const atK = forFn
      ? fnNoneNum(d, `--gamut-at-${k}`, k === 1 ? 0 : -1e30)
      : d.input(`--gamut-at-${k}`, { kind: 'num', defaultVal: k === 1 ? 0 : -1e30 });
    const pk = k === 1 ? atK : d.max(e[k - 2], atK);
    p.push(pk);

    let ek;
    if (forFn) {
      ek = pk;
    } else {
      const toK = d.input(`--gamut-to-${k}`, { kind: 'num', defaultVal: -1e30 });
      ek = d.max(pk, toK);
    }
    if (k === 2 || k === 4 || k === 6) ek = d.pin(ek, { name: MIX_NUM_BANK[k / 2], reason: 'stop-end-barrier' });
    e.push(ek);

    const atCheck = forFn
      ? fnNoneNum(d, `--gamut-at-${k}`, -1e31)
      : d.input(`--gamut-at-${k}`, { kind: 'num', defaultVal: -1e31 });
    const uk = d.pos(d.sub(-1e30, atCheck));
    uTerms.push(k === 1 ? uk : d.mul(uk, d.clamp(0, d.sub(n, k - 1), 1)));
  }

  const selfMix = (idx) => {
    const w = d.clamp(0, d.div(d.sub(t, p[idx]), d.max(d.sub(e[idx], p[idx]), 1e-30)), 1);
    return d.mix(sp, c[idx], c[idx], { pB: w });
  };

  let sPrev = null;
  for (let k = 2; k <= SCALE_STOPS; k++) {
    const prev = k - 2;
    const cur = k - 1;
    const enter = k === 2
      ? d.mix(sp, selfMix(0), c[1], { pB: 0 })
      : d.mix(
        sp,
        sPrev,
        d.mix(sp, selfMix(prev), c[cur], { pB: 0 }),
        { pB: d.mul(d.ge0(d.sub(t, p[prev])), d.clamp(0, d.sub(n, k - 2), 1)) },
      );
    const dk = d.sub(p[cur], e[prev]);
    const segW = d.mul(
      d.clamp(0, d.add(d.div(d.sub(t, e[prev]), d.max(dk, 1e-30)), d.sub(1, d.sign(dk))), 1),
      d.clamp(0, d.sub(n, k - 1), 1),
    );
    let stage = d.mix(sp, enter, c[cur], { pB: segW });
    if (k === SCALE_STOPS) {
      stage = d.mix(sp, stage, selfMix(SCALE_STOPS - 1), { pB: d.mul(d.ge0(d.sub(t, p[SCALE_STOPS - 1])), d.clamp(0, d.sub(n, SCALE_STOPS - 1), 1)) });
    }
    if (k === 2 || k === 4 || k === 6 || k === 8) {
      stage = d.pin(stage, { name: MIX_COLOR_BANK[k / 2 - 1], reason: 'scale-stage-barrier' });
    }
    sPrev = stage;
  }

  const missingSum = d.add(...uTerms);
  const gateCss = forFn
    ? `color-mix(in srgb, ${NONE_SRGB} --gamut--mx-pg(calc(var(--_b_bad) * 200%)), ${NONE_SRGB})`
    : `color-mix(in srgb, ${NONE_SRGB} var(--gamut--mx-g), ${NONE_SRGB})`;
  const gateNode = d.raw(gateCss, {
    kind: 'color',
    jsEval: (env) => {
      const rawSp = String(env.inputs?.['--gamut-space'] ?? 'oklab').trim().split(/\s+/)[0] || 'oklab';
      return { space: rawSp === 'xyz' ? 'xyz-d65' : rawSp, coords: [null, null, null], alpha: null };
    },
  });

  const validGate = d.raw('1', { kind: 'kw', range: [0, 1], jsEval: (env) => (checkScaleValidEnv(env) ? 1 : 0) });
  const out = d.mix(sp, sPrev, gateNode, { pA: d.min(validGate, validGate), pB: 0 });
  d.output('--gamut-out', out);
  if (forFn) {
    const badPin = d.pin(missingSum, { name: '--_bad', reason: 'pct-gate' });
    d.output('--_bad', badPin);
  }
  return d;
}

// ---------------------------------------------------------------------------
// 3. `color-layers` (6-layer Porter-Duff + all 15 blend modes)
// ---------------------------------------------------------------------------

const SEPARABLE_BLEND_CSS = Object.freeze({
  multiply: 'r * g',
  screen: 'r + g - r * g',
  overlay: '2 * r * g + clamp(0, sign(r - 0.5), 1) * (2 * r - 1) * (1 - 2 * g)',
  darken: 'min(r, g)',
  lighten: 'max(r, g)',
  'color-dodge': 'clamp(0, sign(r), 1) * min(1, r / max(1e-30, 1 - g) + clamp(0, sign(g - 1) + 1, 1))',
  'color-burn': '1 - min(1, (1 - r) / max(1e-30, g))',
  'hard-light': '2 * r * g + clamp(0, sign(g - 0.5), 1) * (2 * g - 1) * (1 - 2 * r)',
  'soft-light': 'r + (2 * g - 1) * (r * (1 - r) + max(0, sign(g - 0.5)) * (r * r - 2 * r + max(0, sign(r - 0.25)) * sqrt(max(0, r)) + (1 - max(0, sign(r - 0.25))) * ((16 * r - 12) * r + 4) * r))',
  difference: 'abs(r - g)',
  exclusion: 'r + g - 2 * r * g',
});

const NONSEP_MODES = Object.freeze(['hue', 'saturation', 'color', 'luminosity']);

function blendFormulaDag(d, mode) {
  switch (mode) {
    case 'multiply': return d.mul('r', 'g');
    case 'screen': return d.sub(d.add('r', 'g'), d.mul('r', 'g'));
    case 'overlay': return d.add(d.mul(2, 'r', 'g'), d.mul(d.pos(d.sub('r', 0.5)), d.sub(d.mul(2, 'r'), 1), d.sub(1, d.mul(2, 'g'))));
    case 'darken': return d.min('r', 'g');
    case 'lighten': return d.max('r', 'g');
    case 'color-dodge': return d.mul(d.pos('r'), d.min(1, d.add(d.div('r', d.max(1e-30, d.sub(1, 'g'))), d.ge0(d.sub('g', 1)))));
    case 'color-burn': return d.sub(1, d.min(1, d.div(d.sub(1, 'r'), d.max(1e-30, 'g'))));
    case 'hard-light': return d.add(d.mul(2, 'r', 'g'), d.mul(d.pos(d.sub('g', 0.5)), d.sub(d.mul(2, 'g'), 1), d.sub(1, d.mul(2, 'r'))));
    case 'soft-light': {
      const dCb = d.add(
        d.mul(d.pos(d.sub('r', 0.25)), d.sqrt(d.max(0, 'r'))),
        d.mul(d.sub(1, d.pos(d.sub('r', 0.25))), d.mul(d.add(d.mul(d.sub(d.mul(16, 'r'), 12), 'r'), 4), 'r')),
      );
      return d.add('r', d.mul(d.sub(d.mul(2, 'g'), 1), d.add(d.mul('r', d.sub(1, 'r')), d.mul(d.pos(d.sub('g', 0.5)), d.add(d.sub(d.mul('r', 'r'), d.mul(2, 'r')), dCb)))));
    }
    case 'difference': return d.abs(d.sub('r', 'g'));
    case 'exclusion': return d.sub(d.add('r', 'g'), d.mul(2, 'r', 'g'));
    default: return d.ch('g');
  }
}

export function buildColorLayersDag(mode = 'normal', { forFn = false } = {}) {
  const d = new Dag('color-layers');
  const L = Array.from({ length: LAYERS }, (_, i) => d.input(`--gamut-${i + 1}`, { kind: 'color', defaultVal: 'transparent', symbolic: true }));

  // CSS Color 4 §4.4: `zeroNone` emits `calc(ch + 0)` so `none` components resolve to 0 while preserving HDR values.
  const nzCh = (c) => d.zeroNone(c);
  const nzAl = d.zeroNone('alpha');
  const zero = (x) => d.rel(x, 'srgb', [nzCh('r'), nzCh('g'), nzCh('b')], nzAl);
  const c01 = (x) => d.rel(x, 'srgb', [d.clamp(0, 'r', 1), d.clamp(0, 'g', 1), d.clamp(0, 'b', 1)], 1);

  const lum = d.add(d.mul(0.3, 'r'), d.mul(0.59, 'g'), d.mul(0.11, 'b'));
  const setLum = (X, Y) => {
    const px = d.rel(c01(X), 'srgb', [d.sub('r', lum), d.sub('g', lum), d.sub('b', lum)], 1);
    const py = d.rel(c01(Y), 'srgb', [lum, lum, lum], 1);
    const m = d.mix('srgb', px, py);
    const ka = d.mul(
      d.min(1, d.div(lum, d.max(1e-30, d.sub(lum, d.min('r', 'g', 'b'))))),
      d.min(1, d.div(d.sub(0.5, lum), d.max(1e-30, d.sub(d.max('r', 'g', 'b'), lum)))),
    );
    return d.rel(m, 'srgb', ['r', 'g', 'b'].map((c) => d.mul(2, d.add(lum, d.mul(d.sub(c, lum), ka)))), null);
  };
  const setSat = (X, Y) => {
    // Shifting all channels by blue and scaling differences by 1e34
    // leaves hue unchanged, even where a tiny spread loses its hue in HWB.
    // An exact gray has w + b = 100 and must stay gray in the new mix.
    const lifted = d.rel(c01(X), 'srgb', [
      d.mul(d.sub('r', 'b'), 1e34), d.mul(d.sub('g', 'b'), 1e34), 0,
    ], 1);
    const white = d.mul(100, d.sub(1, d.sign(d.sub(d.sub(100, 'w'), 'b'))));
    const h1 = d.rel(lifted, 'hwb', ['h', white, null], 1);
    const h2 = d.rel(c01(Y), 'hwb', [null, null, d.max(0, d.add('w', 'b'))], 1);
    return d.mix('hwb', h1, h2);
  };

  // Accumulated backdrop alpha a_k (alpha = 1 opaque so WebKit never drops channels and d.pin accepts by type!)
  const aNode = new Array(LAYERS);
  for (let k = LAYERS - 1; k >= 1; k--) {
    const al = d.rel(L[k - 1], 'srgb', [nzAl, null, null], 1);
    const ab = k === LAYERS - 1
      ? d.rel(L[LAYERS - 1], 'srgb', [null, nzAl, null], 1)
      : d.rel(aNode[k + 1], 'srgb', [null, d.add('r', d.mul('g', d.sub(1, 'r'))), null], 1);
    let ak = d.mix('srgb', al, ab);
    if (k >= 2 && k <= 4) ak = d.pin(ak, { name: `--gamut--ly-a${k}`, reason: 'firefox-q77-alpha-pack' });
    aNode[k] = ak;
  }

  const rNode = new Array(LAYERS + 1);
  rNode[LAYERS] = zero(L[LAYERS - 1]);

  const onto = (S1, B, A1) => {
    const rn = d.rel(B, 'srgb', ['r', 'g', 'b'], null);
    const ga = d.rel(A1, 'srgb', [null, null, null], d.mul('g', d.sub(1, 'r')));
    const bgScaled = d.mix('srgb', rn, ga);
    return d.rel(d.mix('srgb', S1, bgScaled), 'srgb', ['r', 'g', 'b'], d.mul(2, 'alpha'));
  };

  const sepBlend = (B, S) => {
    const fExpr = blendFormulaDag(d, mode);
    const ch = (c, idx) => {
      const m = d.mix('srgb', d.rel(B, 'srgb', [d.clamp(0, c, 1), null, null], null), d.rel(S, 'srgb', [null, d.clamp(0, c, 1), null], null));
      return d.rel(m, 'srgb', [idx === 0 ? fExpr : null, idx === 1 ? fExpr : null, idx === 2 ? fExpr : null], null);
    };
    return d.mix('srgb', d.mix('srgb', ch('r', 0), ch('g', 1)), ch('b', 2));
  };

  for (let k = LAYERS - 1; k >= 1; k--) {
    const S = L[k - 1];
    const B = rNode[k + 1];
    let sk;
    if (mode === 'normal') {
      const baseS = zero(S);
      // In class mode, allow `.color-layers.blend-*` modifiers to override `--gamut--ly-s<k>`.
      sk = forFn ? baseS : d.input(`--gamut--ly-s${k}`, { kind: 'color', fallback: baseS, symbolic: true });
    } else {
      let BL;
      if (mode === 'hue') BL = setLum(setSat(S, B), B);
      else if (mode === 'saturation') BL = setLum(setSat(B, S), B);
      else if (mode === 'color') BL = setLum(S, B);
      else if (mode === 'luminosity') BL = setLum(B, S);
      else BL = sepBlend(B, S);
      const z1 = d.rel(S, 'srgb', [nzCh('r'), nzCh('g'), nzCh('b')], null);
      const ag1 = d.rel(aNode[k], 'srgb', [null, null, null], d.mul('r', d.sub(1, 'g')));
      const agg = d.rel(aNode[k], 'srgb', [null, null, null], d.mul('r', 'g'));
      sk = d.rel(d.mix('srgb', d.mix('srgb', z1, ag1), d.mix('srgb', BL, agg)), 'srgb', ['r', 'g', 'b'], d.mul(2, 'alpha'));
    }
    const rk = d.pin(onto(sk, B, aNode[k]), { name: `--gamut--ly-r${k}`, reason: 'fl5-layer-barrier' });
    rNode[k] = rk;
  }

  d.output('--gamut-out', rNode[1]);
  return d;
}

function buildLayersModifierRules() {
  const below = [5, 4, 3, 2, 1];
  const h = (x) => `var(--gamut--ly-${x})`;
  // Only the modifier needs both colors. If either side is absent,
  // let the base rule use its normal, zero-filled source instead.
  const L = (k) => `var(--gamut-${k})`;
  const r6Expr = `color(from ${L(6)} srgb calc(r + 0) calc(g + 0) calc(b + 0) / calc(alpha + 0))`;
  const a5Expr = `color-mix(in srgb, color(from ${L(5)} srgb calc(alpha + 0) none none / 1), color(from ${L(6)} srgb none calc(alpha + 0) none / 1))`;
  const a1Expr = `color-mix(in srgb, color(from ${L(1)} srgb calc(alpha + 0) none none / 1), color(from var(--gamut--ly-a2) srgb none calc(r + g * (1 - r)) none / 1))`;
  const aRef = (k) => `var(--gamut--ly-a${k})`;
  const bRef = (k) => `var(--gamut--ly-r${k + 1})`;

  const c01 = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)';
  const lum = '(.3 * r + .59 * g + .11 * b)';
  // The source spans at most 1. After the half-weight mix, max - min
  // is at most .5. Only one end can cross [0, .5], so ClipColor needs
  // the smaller scale once, with 1 as its upper bound.
  const HELP = {
    lum,
    ka: `min(1, ${h('lum')} / max(1e-30, ${h('lum')} - min(r, g, b)), (.5 - ${h('lum')}) / max(1e-30, max(r, g, b) - ${h('lum')}))`,
    c0: `srgb ${c01} / 1`,
    ll: `srgb calc(${h('lum')}) calc(${h('lum')}) calc(${h('lum')}) / 1`,
    sl1: `srgb calc(r - ${h('lum')}) calc(g - ${h('lum')}) calc(b - ${h('lum')}) / 1`,
    sl3: `srgb ${['r', 'g', 'b'].map((c) => `calc(2 * (${h('lum')} + (${c} - ${h('lum')}) * ${h('ka')}))`).join(' ')} / none`,
  };
  const SAT_HELP = {
    ss0: 'srgb calc((r - b) * 1e34) calc((g - b) * 1e34) 0 / 1',
    ss1: 'h calc(100 * (1 - sign(100 - w - b))) none / 1',
    ss2: 'none none calc(w + b) / 1',
  };
  const setLum = (X, Y) => {
    const px = `color(from color(from ${X} ${h('c0')}) ${h('sl1')})`;
    const py = `color(from color(from ${Y} ${h('c0')}) ${h('ll')})`;
    return `color(from color-mix(in srgb, ${px}, ${py}) ${h('sl3')})`;
  };
  const setSat = (X, Y) => `color-mix(in hwb, hwb(from color(from color(from ${X} ${h('c0')}) ${h('ss0')}) ${h('ss1')}), hwb(from color(from ${Y} ${h('c0')}) ${h('ss2')}))`;

  const allModes = [...Object.keys(SEPARABLE_BLEND_CSS), ...NONSEP_MODES];
  const sepExpr = (k) => {
    const S = L(k), B = bRef(k);
    const ch = (c, i) => `color(from color-mix(in srgb, color(from ${B} ${h(`b${c}`)}), color(from ${S} ${h(`s${c}`)})) ${h(`f${i}`)})`;
    return `color-mix(in srgb, color-mix(in srgb, ${ch('r', 0)}, ${ch('g', 1)}), ${ch('b', 2)})`;
  };
  // A present lower layer supplies the zero-weight operand. With no
  // backdrop this expression is invalid before the blend is parsed.
  const activeAlpha = (k) => {
    if (k === 1 || k === 5) return aRef(k);
    let tail = L(6);
    for (let i = 5; i > k; i--) tail = `var(--gamut-${i}, ${tail})`;
    return `color-mix(in srgb, ${aRef(k)}, ${tail} 0%)`;
  };
  const blendedS = (k) =>
    `color(from color-mix(in srgb, color-mix(in srgb, color(from ${L(k)} ${h('z1')}), color(from ${activeAlpha(k)} ${h('ag1')})), color-mix(in srgb, ${h(`x${k}`)}, color(from ${aRef(k)} ${h('agg')}))) srgb r g b / calc(2 * alpha))`;

  const fmtDecls = (decls) => [...decls].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((x) => `${x.name}: ${x.expr};`).join(' ');
  const rules = [
    // Stop an outer blend from leaking into a normal stack.
    `.color-layers { ${below.map((k) => `--gamut--ly-s${k}: initial;`).sort().join(' ')} }`,
    `.color-layers:is(${allModes.map((m) => `.blend-${m}`).join(', ')}) { ${fmtDecls([
      { name: '--gamut--ly-r6', expr: r6Expr },
      { name: '--gamut--ly-a5', expr: a5Expr },
      { name: '--gamut--ly-a1', expr: a1Expr },
      { name: '--gamut--ly-z1', expr: 'srgb calc(r + 0) calc(g + 0) calc(b + 0) / none' },
      { name: '--gamut--ly-ag1', expr: 'srgb none none none / calc(r * (1 - g))' },
      { name: '--gamut--ly-agg', expr: 'srgb none none none / calc(r * g)' },
      ...['r', 'g', 'b'].flatMap((c, i) => [
        { name: `--gamut--ly-b${c}`, expr: `srgb clamp(0, ${c}, 1) none none / none` },
        { name: `--gamut--ly-s${c}`, expr: `srgb none clamp(0, ${c}, 1) none / none` },
        { name: `--gamut--ly-f${i}`, expr: `srgb ${[0, 1, 2].map((j) => (j === i ? 'calc(var(--gamut--ly-f))' : 'none')).join(' ')} / none` },
      ]),
      ...below.flatMap((k) => [
        { name: `--gamut--ly-x${k}`, expr: sepExpr(k) },
        { name: `--gamut--ly-s${k}`, expr: blendedS(k) },
      ]),
    ])} }`,
    ...Object.entries(SEPARABLE_BLEND_CSS).map(([m, f]) => `.color-layers.blend-${m} { --gamut--ly-f: ${f}; }`),
    // Hue and saturation swap inputs before SetLum. Luminosity swaps the
    // two channel expressions instead. Give each stack its own input.
    `.color-layers:is(${NONSEP_MODES.map((m) => `.blend-${m}`).join(', ')}) { ${fmtDecls([...Object.entries({ ...HELP, ...SAT_HELP }).map(([k, f]) => ({ name: `--gamut--ly-${k}`, expr: f })), ...below.flatMap((k) => [
      { name: `--gamut--ly-sat${k}`, expr: L(k) },
      { name: `--gamut--ly-x${k}`, expr: setLum(h(`sat${k}`), bRef(k)) },
    ])])} }`,
    `.color-layers.blend-hue { ${fmtDecls(below.map((k) => ({ name: `--gamut--ly-sat${k}`, expr: setSat(L(k), bRef(k)) })))} }`,
    `.color-layers.blend-saturation { ${fmtDecls(below.map((k) => ({ name: `--gamut--ly-sat${k}`, expr: setSat(bRef(k), L(k)) })))} }`,
    `.color-layers.blend-luminosity { --gamut--ly-sl1: ${HELP.ll}; --gamut--ly-ll: ${HELP.sl1}; }`,
  ];
  return rules;
}

// ---------------------------------------------------------------------------
// 4. `fit-gradient` (9-stop OKLCH mapped gradient, boundary search + secant)
// ---------------------------------------------------------------------------

export function buildFitGradientDag({ forFn = false, forClass = false, vSteps = FIT_GRADIENT_V_STEPS } = {}) {
  const d = new Dag('fit-gradient');
  const fromIn = d.input('--gamut-gradient-from', { kind: 'color', defaultVal: 'black', symbolic: true });
  const toIn = d.input('--gamut-gradient-to', { kind: 'color', defaultVal: 'white', symbolic: true });
  const tgt = forFn
    ? d.input('--_t', { kind: 'kw', defaultVal: 'srgb', ambient: true })
    : d.raw('var(--gamut--fg-tgt)', {
        kind: 'kw',
        ambient: ['--gamut-target'],
        jsEval: (env) => {
          const raw = String(env?.inputs?.['--gamut-target'] ?? '').trim().toLowerCase();
          if (['srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb'].includes(raw)) return raw;
          if (env?.media?.['(color-gamut: rec2020)']) return 'rec2020';
          if (env?.media?.['(color-gamut: p3)']) return 'display-p3';
          return 'srgb';
        },
      });

  // At one quarter, switching arcs adds exactly -90, 0 or 90 degrees. Ask the
  // engine, including for opposite, equal and missing hues. Of the two spellings
  // only one parses. Mixing its opaque phase with the transparent invalid one
  // preserves it. When both are invalid, sign(alpha) selects the shorter arc.
  let gdPin = null;
  if (forClass) {
    const quarter = space => d.mix(space, fromIn, toIn, { pB: 0.25 });
    const phase = (suffix, name) => {
      const kw = d.raw('oklch var(--gamut-gradient-hue)' + suffix, { kind: 'kw', jsEval: () => 'oklch' });
      return d.pin(d.rel(quarter(kw), 'oklch', [d.div('h', 360), 0, 0], 1), { name, reason: 'fg-quarter-hue' });
    };
    const chosen = d.mix('oklch', phase(' hue', '--gamut--fg-gw'), phase('', '--gamut--fg-gp'));
    const phases = d.mix('oklch', d.rel(chosen, 'oklch', ['l', null, null], 'alpha'),
      d.rel(quarter('oklch'), 'oklch', [null, d.div('h', 360), null], null));
    const turns = d.round(d.sub(d.mod(d.add(2, d.mul(4, d.sub('l', 'c'))), 4), 2), 1);
    const direction = d.rel(phases, 'oklch', [0, 0, 0], d.add(0.5, d.mul(0.125, d.sign('alpha'), turns)));
    // Oklab zero (alpha 0.5 on shorter hue) doubles as the comparison point for all nine ΔE_OK <= 0.02 pass checks.
    gdPin = d.pin(d.rel(direction, 'oklab', [0, 0, 0], 'alpha'), { name: '--gamut--fg-gd', reason: 'fg-hue-dir' });
  }

  const buildVSrc = (k, a, b, q) => {
    const capL = d.round('l', 0.000001);
    const capC = d.clamp(0, 'c', d.mul(4, d.sign(d.mul('l', d.sub(1, 'l')))));
    // The first trial in the class stores the reduced chroma. Let the
    // room start at zero when the endpoint was forced to black or white.
    // `min(c, 4)` is redundant in `srcAlpha` because `1 - ROOM_SCALE * c` clamps to 0 at `c >= 0.625`.
    const srcAlpha = d.sub(1, d.mul(ROOM_SCALE, forClass ? d.clamp(0, 'c', d.sign(d.mul('l', d.sub(1, 'l')))) : 'c'));
    if (k === 0 || k === GRAD_STOPS - 1) {
      const rawS = d.mix('oklch', a, b, { pB: q });
      const vPinned = d.pin(d.rel(rawS, 'oklch', [capL, capC, 'h'], srcAlpha), { name: `--gamut--fg-v${k}`, reason: 'fg-stop-src' });
      return vPinned;
    }
    if (!forClass) {
      const rawS = d.select([
        { cond: { kind: 'style', prop: '--gamut-gradient-hue', value: 'longer' }, value: d.mix('oklch', a, b, { pB: q, hue: 'longer' }) },
        { cond: { kind: 'style', prop: '--gamut-gradient-hue', value: 'longer hue' }, value: d.mix('oklch', a, b, { pB: q, hue: 'longer' }) },
        { cond: { kind: 'style', prop: '--gamut-gradient-hue', value: 'increasing' }, value: d.mix('oklch', a, b, { pB: q, hue: 'increasing' }) },
        { cond: { kind: 'style', prop: '--gamut-gradient-hue', value: 'increasing hue' }, value: d.mix('oklch', a, b, { pB: q, hue: 'increasing' }) },
        { cond: { kind: 'style', prop: '--gamut-gradient-hue', value: 'decreasing' }, value: d.mix('oklch', a, b, { pB: q, hue: 'decreasing' }) },
        { cond: { kind: 'style', prop: '--gamut-gradient-hue', value: 'decreasing hue' }, value: d.mix('oklch', a, b, { pB: q, hue: 'decreasing' }) },
      ], d.mix('oklch', a, b, { pB: q, hue: 'shorter' }));
      const vPinned = d.pin(d.rel(rawS, 'oklch', [capL, capC, 'h'], srcAlpha), { name: `--gamut--fg-v${k}`, reason: 'fg-stop-src' });
      return vPinned;
    }
    const baseMix = d.mix('oklch', a, b, { pB: q });
    const hShifted = d.add('h', d.mul(d.sub(d.mul(2880, 'alpha'), 1440), q));
    const gdAlpha = d.rel(gdPin, 'oklch', [null, null, null], 'alpha');
    const okFused = d.rel(
      d.mix('oklch', d.rel(baseMix, 'oklch', ['l', 'c', 'h'], null), gdAlpha),
      'oklch',
      [capL, capC, hShifted],
      srcAlpha,
    );
    const vPinned = d.pin(okFused, { name: `--gamut--fg-v${k}`, reason: 'fg-stop-src' });
    return vPinned;
  };

  // The trial color is the state: every stage reads one color and writes one, and nothing rebuilds a trial from the
  // source and a position. Per stop, with S the registered source (oklch, alpha 1 - ROOM_SCALE * chroma):
  //   1. boundary: a ray-cube seed, then three sign steps on the trial's own chroma. The engine converts the trial to
  //      the target, and the alpha it is given there (clamped to 0..1 by the engine) says in or out;
  //   2. M = color-mix(in oklch, S, a color that is only an alpha): the source with the boundary in its alpha. The first
  //      trial is M with the chroma lowered by the room R that alpha tells, so it never passes the source;
  //   3. its half color difference e1 to the clipped trial, and the move to the second trial (registered pair);
  //   4. the second trial, its e2, the secant through both, capped by the room that is left.
  // A color difference is color-mix(in oklab, clipped, mirrored): half the difference vector sits around (.5, 0, 0),
  // and read as oklch its length is hypot(l - .5, c).
  // Three engine facts shape the lanes. Chromium 159 gives a color of chroma .02 or less no hue when it converts it
  // to oklch (platform/graphics/color.cc:67,803), so the steps keep the chroma above FLOOR and every color whose hue
  // is read later is built in oklch from S. Firefox 162 rounds the alpha of a color-mix() result to three decimals and
  // of a registered color to two, so an exact number rides in a channel: a number added to a chroma is the chroma of
  // a color with no lightness and no hue, mixed in oklch (the mix gives half the sum). The linked
  // class subtracts the room before registering the first trial. Its later cap reads the rounded alpha.
  const inGamut = d.min('r', 'g', 'b', d.sub(1, d.max('r', 'g', 'b'))); // as an alpha: 0 when a channel is out
  const clipped = [d.clamp(0, 'r', 1), d.clamp(0, 'g', 1), d.clamp(0, 'b', 1)];
  const [OFF, T1, JND_HALF, FLOOR, PAD] = [FIT_GRADIENT_PROBE, 0.00968, 0.009975, 0.021, 0.1];
  // The room between the first trial and the source, from M's alpha a, or from the alpha (1 + a) / 2 of a mix with an
  // opaque color.
  const room = d.max(0, d.sub(1 / ROOM_SCALE, d.mul(2 / ROOM_SCALE, 'alpha')));
  const roomHalved = d.max(0, d.sub(3 / ROOM_SCALE, d.mul(4 / ROOM_SCALE, 'alpha')));
  const halfDe = d.hypot(d.sub('l', 0.5), 'c');

  const qs = [];
  const stops = [];
  const opaqueStops = [];
  for (let k = 0; k < GRAD_STOPS; k++) {
    // The position is k/8 by default. The easing modifier supplies its sampled number.
    const qVal = k / (GRAD_STOPS - 1);
    const q = forFn
      ? d.num(qVal, 6)
      : d.raw(`var(--gamut--${forClass ? 'fg-pos' : 'q'}${k})`, {
          kind: 'num',
          range: [0, 1],
          jsEval: (env) => Number(env?.inputs?.[`--gamut--q${k}`] ?? qVal),
        });
    qs.push(q);
    const src = buildVSrc(k, fromIn, toIn, q);

    // Analytic lightness/chroma start (skipping redundant initial inGamut check: verified 0/4,140 misses,
    // worst 1.55/255 overall and 0.018/255 in-gamut across all 5 gamuts, cutting 18 color ops in Firefox/Real Safari).
    let x = d.rel(
      src,
      'oklch',
      ['l', d.max(d.min(d.mul('c', 0.5), 0.23, 'l', d.sub(2.5, d.mul(2.5, 'l'))), FLOOR), 'h'],
    );
    const last = vSteps.length - 1;
    vSteps.slice(0, last).forEach((w) => {
      x = d.rel(d.rel(x, tgt, ['r', 'g', 'b'], inGamut), 'oklch', ['l', d.max(d.add('c', d.mul(d.sign('alpha'), 2 * w), -w), FLOOR), 'h']);
    });
    const boundary = d.rel(
      d.rel(x, tgt, ['r', 'g', 'b'], inGamut),
      'oklch',
      [null, null, null],
      d.add(d.mul('c', ROOM_SCALE), d.mul(d.sign('alpha'), 2 * vSteps[last] * ROOM_SCALE), (OFF - vSteps[last]) * ROOM_SCALE),
    );
    const m = d.mix('oklch', src, boundary);
    const trial = forClass ? d.rel(m, 'oklch', ['l', d.sub('c', room), 'h']) : m;
    const held = d.pin(trial, { name: `--gamut--fg-p${k}`, reason: 'fg-source-and-boundary' });
    const trial1Chroma = forClass ? 'c' : d.sub('c', room);
    const de1 = d.mix(
      'oklab',
      d.rel(forClass ? held : d.rel(held, 'oklch', ['l', trial1Chroma, 'h'], null), tgt, clipped, null),
      d.rel(held, 'oklch', [d.sub(1, 'l'), trial1Chroma, d.add('h', 180)]),
    );
    // l: e1. c: the move to the second trial plus OFF. The second trial sits where a line from the boundary through
    // the first reaches the difference T1, at most six probes out and no further than the source.
    const pair = d.pin(
      d.rel(de1, 'oklch', [halfDe, d.min(d.max(OFF, d.sub(1 / ROOM_SCALE + OFF, d.mul(2 / ROOM_SCALE, 'alpha'))), 6 * OFF, d.div(OFF * T1, d.hypot(d.sub('l', 0.5), 'c', 1e-6))), null], 1),
      { name: `--gamut--fg-n${k}`, reason: 'fg-de-1' },
    );
    const trial2Expr = d.rel(
      d.mix('oklch', held, d.rel(pair, 'oklch', [null, 'c', null], null)),
      'oklch',
      ['l', forClass ? d.sub(d.mul('c', 2), OFF) : d.add(d.mul('c', 2), d.neg(room), -OFF), 'h'],
    );
    let trial2;
    if (forClass) {
      // The second trial rides in the stop's easing register; with an easing it is read inline.
      d.output(`--gamut--fg-probe${k}`, trial2Expr);
      trial2 = d.input(`--gamut--fg-val${k}`, { kind: 'color', noneSafe: true });
    } else {
      trial2 = d.pin(trial2Expr, { name: `--gamut--fg-t${k}`, reason: 'fg-trial-2' });
    }
    const de2 = d.mix('oklab', d.rel(trial2, tgt, clipped, null), d.rel(trial2, 'oklch', [d.sub(1, 'l'), 'c', d.add('h', 180)]));
    // l: e1, c: the move plus OFF, h: e2 (a number in the hue lane), alpha: (1 + M's alpha) / 2. The secant through
    // both trials to the just noticeable difference moves nothing where e2 has not risen with the chroma. The step
    // plus PAD is a chroma, so the engine holds it at 0: no step is below -PAD.
    const both = d.mix('oklch', pair, d.rel(de2, 'oklch', [null, null, halfDe]));
    const rise = d.sub('h', 'l');
    const move = d.sub('c', OFF);
    const secant = d.div(d.mul(d.sub(JND_HALF, 'h'), d.max(d.mul(move, rise), 0)), d.add(d.mul(rise, rise), 1e-10));
    const step = d.rel(both, 'oklch', [null, d.min(d.add(secant, PAD), d.sub(d.max(PAD + OFF, d.sub(3 / ROOM_SCALE + PAD + OFF, d.mul(4 / ROOM_SCALE, 'alpha'))), 'c')), null], null);
    const fit = d.rel(d.mix('oklch', trial2, step), 'oklch', ['l', d.sub(d.mul('c', 2), PAD), 'h'], 1);
    if (forClass) {
      // Mixing a nonpositive margin with zero leaves the direction color
      // unchanged exactly when the stop is in gamut. Missing alpha carries
      // the direction through the mix, independent of the chosen arc.
      const margin = d.rel(src, tgt, [0, 0, d.min(0, 'r', 'g', 'b', d.sub(1, d.max('r', 'g', 'b')))], null);
      (d.meta.stops ??= []).push({ reference: gdPin, test: d.mix(tgt, gdPin, margin),
        src, held, pair, trial: `--gamut--fg-probe${k}`, fit });
    }
    const fc = d.rel(fit, tgt, clipped, null);
    // Alpha interpolates independently of color space; mixing directly in `tgt` skips 9 oklch->tgt conversions
    // and 9 polar-hue mixes in Firefox/Real Safari while keeping zero extra reads of `g0`.
    const alphaMix = d.mix(forClass ? tgt : 'srgb', fromIn, toIn, { pB: qs[k] });
    const fa = d.rel(alphaMix, tgt, [null, null, null], d.add(0.5, d.div('alpha', 2)));
    stops.push(d.rel(d.mix(tgt, fc, fa), tgt, ['r', 'g', 'b'], d.sub(d.mul(2, 'alpha'), 1)));
  }

  for (let k = 0; k < GRAD_STOPS; k++) {
    d.addKeyframe(`@keyframes gamut-q${k} { from { --gamut--q${k}: 0; } to { --gamut--q${k}: 1; } }`);
  }
  d.output('--gamut-gradient-stops', d.list(...stops));
  return d;
}

function buildFitGradientExtraRules() {
  const ks = Array.from({ length: GRAD_STOPS }, (_, k) => k);
  const animList = ks.map((k) => `gamut-q${k} var(--gamut--fg-ae)${k ? ` ${-k / (GRAD_STOPS - 1)}s` : ''}`).join(', ');
  const spaceInput = '--gamut-gradient-interpolation';
  const spaceIs = (sp) => `style(${spaceInput}: ${sp})`;
  const nativeCond = `style(${spaceInput}) and (` + ['oklab', 'oklch', 'srgb-linear', 'lab', 'lch', 'xyz-d50']
    .map(spaceIs)
    .concat(['srgb', 'display-p3'].map((s) => `(${spaceIs(s)} and style(--gamut--gradient-native-${s}: 1))`))
    .join(' or ') + ')';
  const nativeEase = ks.map((k) => `color-mix(var(--gamut--fg-na, 0) calc(100% * var(--gamut--q${k})))`).join(', ');
  return [
    // Use the easing registers for the second trial only on the plain class.
    // With easing their initial values already give the nine linear positions.
    `.fit-gradient:not(.gradient-ease) { ${ks.map(k => `--gamut--q${k}: var(--gamut--fg-probe${k});`).join(' ')} }`,
    `.fit-gradient { ${ks.map(k => `--gamut--fg-pct${k}: ${(k / (GRAD_STOPS - 1)) * 100}%; --gamut--fg-pos${k}: ${k / (GRAD_STOPS - 1)}; --gamut--fg-val${k}: var(--gamut--q${k});`).join(' ')} }`,
    `.fit-gradient.gradient-ease { ${ks.map(k => `--gamut--fg-pct${k}: calc(var(--gamut--q${k}) * 100%); --gamut--fg-pos${k}: clamp(0, var(--gamut--q${k}), 1); --gamut--fg-val${k}: var(--gamut--fg-probe${k});`).join(' ')} }`,
    `${CHROME_FN_SUPPORTS} { :root { --gamut--gradient-native-srgb: 1; --gamut--gradient-native-display-p3: 1; } }`,
    `@supports (-moz-orient: inline) { :root { --gamut--gradient-native-display-p3: 1; } }`,
    `.fit-gradient { --gamut--fg-tgt: var(${spaceInput}, var(--gamut-target, var(--gamut--fg-scr, srgb))); --gamut-gradient-space: var(--gamut--fg-tgt); }`,
    `@media (color-gamut: p3) { .fit-gradient { --gamut--fg-scr: display-p3; } }`,
    `@media (color-gamut: rec2020) { .fit-gradient { --gamut--fg-scr: rec2020; } }`,
    `@layer gamutant { .fit-gradient.gradient-ease { --gamut--fg-ae: both paused 1s var(--gamut-gradient-ease); animation: ${animList} !important; } }`,
    `@container ${nativeCond} {\n  .fit-gradient { --gamut-gradient-space: var(${spaceInput}); --gamut-gradient-stops: var(--gamut-gradient-from), var(--gamut-gradient-to); }\n  .fit-gradient.gradient-ease { --gamut--fg-na: in var(${spaceInput}), var(--gamut-gradient-from), var(--gamut-gradient-to); --gamut-gradient-stops: ${nativeEase}; }\n}`,
  ];
}

// ---------------------------------------------------------------------------
// 5 & 6. Shared Material 3 NJ=1 CAM16/HCT Kernel (`palette-step` & `hct`)
// ---------------------------------------------------------------------------

const inv3M = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [C / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
};
const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
const S2X = [[0.41233895, 0.35762064, 0.18051042], [0.2126, 0.7152, 0.0722], [0.01932141, 0.11916382, 0.95034478]];
const WP16 = [95.047, 100, 108.883];
const yFromL16 = (l) => { const f = (l + 16) / 116; return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27)); };
const LA16 = (200 / Math.PI) * yFromL16(50) / 100;
const W16 = M16.map((r) => r[0] * WP16[0] + r[1] * WP16[1] + r[2] * WP16[2]);
const D16 = Math.min(1, Math.max(0, 1 - Math.exp((-LA16 - 42) / 92) / 3.6));
const RGB_D16 = W16.map((w) => D16 * (100 / w) + 1 - D16);
const K4_16 = (1 / (5 * LA16 + 1)) ** 4;
const FL16 = K4_16 * LA16 + 0.1 * (1 - K4_16) ** 2 * Math.cbrt(5 * LA16);
const N16 = yFromL16(50) / 100;
const CZ16 = 0.69 * (1.48 + Math.sqrt(N16));
const NBB16 = 0.725 / (N16 ** 0.2);
const RGB_A16 = W16.map((w, i) => { const f = (FL16 * RGB_D16[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
const AWN16 = 2 * RGB_A16[0] + RGB_A16[1] + 0.05 * RGB_A16[2];
const P1K16 = (50000 / 13) * NBB16;
const K73_16 = (1.64 - (0.29 ** N16)) ** 0.73;
const mulMV = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const SD_S = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * RGB_D16[i] * FL16 / 100 * S2X[k][j], 0)));
const LIN_S = inv3M(SD_S);
const K_S = S2X[1];
const NK16 = Math.hypot(...K_S), KH16 = K_S.map((x) => x / NK16), unitV = (v) => v.map((x) => x / Math.hypot(...v));
const E1_16 = unitV([1 - KH16[0] * KH16[0], -KH16[0] * KH16[1], -KH16[0] * KH16[2]]);
const E2_16 = [KH16[1] * E1_16[2] - KH16[2] * E1_16[1], KH16[2] * E1_16[0] - KH16[0] * E1_16[2], KH16[0] * E1_16[1] - KH16[1] * E1_16[0]];
const OPP16 = [[1, -12 / 11, 1 / 11], [1 / 9, 1 / 9, -2 / 9]];
const L16 = OPP16.map((r) => [E1_16, E2_16].map((e) => r.reduce((s, x, i) => s + x * mulMV(SD_S, e)[i], 0)));
const DL16 = L16[0][0] * L16[1][1] - L16[0][1] * L16[1][0];
const U_S = [0, 1, 2].map((i) => (E1_16[i] * L16[1][1] - E2_16[i] * L16[1][0]) / DL16 / 100000);
const V_S = [0, 1, 2].map((i) => (E2_16[i] * L16[0][0] - E1_16[i] * L16[0][1]) / DL16 / 100000);
const SG16 = SD_S.map((r) => (r[0] + r[1] + r[2]) * 100);
const SU16 = mulMV(SD_S, U_S).map((v) => v * 100);
const SV16 = mulMV(SD_S, V_S).map((v) => v * 100);
const KL16 = [0, 1, 2].map((i) => K_S.reduce((s, k, j) => s + k * LIN_S[j][i], 0) / 100);
const WT16 = [[451, 288], [-891, -261], [-220, -6300]].map(([p, q]) => [p / 1403, q / 1403]);
const SG_AVG = (2 * SG16[0] + SG16[1] + 0.05 * SG16[2]) / 3.05;

function cam16HueDegJs(env) {
  const raw = env.inputs?.['--gamut-in'];
  const col = raw ? parseColor(raw) : { space: 'oklch', coords: [Number(env.inputs?.['--gamut-l'] ?? 0.5), Number(env.inputs?.['--gamut-c'] ?? 0), Number(env.inputs?.['--gamut-h'] ?? 0)], alpha: 1 };
  if (!col) return 0;
  const lin = fromXyz65('srgb-linear', toXyz65(col.space, col.coords));
  const adapt = (x) => { const af = Math.abs(x) ** 0.42; return Math.sign(x) * 400 * af / (af + 27.13); };
  const [rA, gA, bA] = mulMV(SD_S, lin.map((v) => v * 100)).map(adapt);
  const deg = Math.atan2((rA + gA - 2 * bA) / 9, (11 * rA - 12 * gA + bA) / 11) * 180 / Math.PI;
  return deg < 0 ? deg + 360 : deg;
}

// Shared Material 3 NJ=1 CAM16/HCT solver DAG kernel — used identically by `palette-step` and `hct`!
function addHctKernel(d, { s2, tone, yellow, ONE_RAD, palette = false, sharedTargets = true, matrixChannels = false, unary = false }) {
  const lin = (cs, vars, sf = 5) => d.add(...cs.map((c, i) => d.mul(d.num(c, sf), typeof vars[i] === 'string' ? d.ch(vars[i]) : vars[i])));

  // The numeric DAG accepts a forward matrix and derives its inverse. Class CSS
  // tests the interior natively and uses a projected two-axis ray for the edge.
  const gtMat = (tag) => [0, 1, 2].map((r) => [0, 1, 2].map((c) => d.input(`--gamut--gt-${tag}${r}${c}`, { kind: 'num', defaultVal: r === c ? 1 : 0 })));
  const gtIn = sharedTargets && !matrixChannels ? gtMat('i') : null;
  let gtOt = null;
  let gtDet = null;
  if (gtIn) {
    const [[a, b, c], [e, f, g], [h, i, j]] = gtIn;
    const cA = d.sub(d.mul(f, j), d.mul(g, i));
    const cB = d.sub(d.mul(g, h), d.mul(e, j));
    const cC = d.sub(d.mul(e, i), d.mul(f, h));
    gtDet = d.add(d.mul(a, cA), d.mul(b, cB), d.mul(c, cC));
    gtOt = [
      [cA, d.sub(d.mul(c, i), d.mul(b, j)), d.sub(d.mul(b, g), d.mul(c, f))],
      [cB, d.sub(d.mul(a, j), d.mul(c, h)), d.sub(d.mul(c, e), d.mul(a, g))],
      [cC, d.sub(d.mul(b, h), d.mul(a, i)), d.sub(d.mul(a, f), d.mul(b, e))],
    ];
  }
  const applyGt = (src, M, alpha, divBy = null) => (M
    ? d.rel(src, 'srgb-linear', M.map((row) => {
        const s = d.add(d.mul(row[0], 'r'), d.mul(row[1], 'g'), d.mul(row[2], 'b'));
        return divBy ? d.div(s, divBy) : s;
      }), alpha)
    : src);

  const matrix = (src, dir, alpha) => {
    if (matrixChannels) {
      const lanes = ['r', 'g', 'b'].map((c) => d.input(`--gamut--gt-${dir}${c}`, { kind: 'num' }));
      return d.rel(src, 'srgb-linear', lanes, alpha);
    }
    return dir === 'i' ? applyGt(src, gtIn, alpha) : applyGt(src, gtOt, alpha, gtDet);
  };
  const yt = d.mul(d.clamp(0, d.sub(1, d.mul(d.abs(d.sub(tone, 99)), 1e6)), 1), yellow);
  const adjustedTone = d.sub(tone, yt);
  const te = matrixChannels ? d.pin(adjustedTone, { name: MIX_NUM_BANK[5], reason: 'hct-adjusted-tone' }) : adjustedTone;
  const above = d.clamp(0, d.sign(d.sub(te, 8)), 1);
  const te16 = d.add(te, 16);
  const Y = d.pin(d.add(d.div(d.mul(above, te16, te16, te16), 1560896), d.mul(d.sub(1, above), te, d.num(27 / 24389, 5))), { name: MIX_NUM_BANK[4], reason: 'hct-luma-y' });
  const q0 = d.clamp(1e-9, d.div(d.num(3.05 * 400 / AWN16, 5), d.add(1, d.mul(d.num(27.13, 4), d.pow(d.max(1e-30, d.mul(d.num(SG_AVG, 5), Y)), d.num(-0.42, 3))))), 1);
  const y1mY = d.mul(Y, d.sub(1, Y));
  const iy0 = d.div(1, d.max(1e-9, Y));
  const iy1 = d.div(1, d.max(1e-9, d.sub(1, Y)));

  const c5cz9 = d.num((5 * CZ16) / 9, 5);
  const cInv42 = d.num(1 / 0.42, 5);
  const magS2 = d.add(d.abs('r'), d.abs('g'));
  const nonGrey = d.mul(d.sign(magS2), d.pos(d.sub(2e9, magS2)), d.pos(d.sub(49.999, d.abs(d.sub(te, 50)))));

  const gFrom = d.div(
    d.mul(d.num(23 * AWN16, 5), d.add('alpha', d.num(0.305 / AWN16, 4))),
    d.max(1e-9, d.add(d.mul(d.add(d.mul('r', 'r'), d.mul('g', 'g')), d.pow(d.max(1e-30, 'alpha'), c5cz9)), d.mul(11, 'r'), d.mul(108, 'g'))),
  );
  // Single-read CAM16 unadapt `pow(max(1e-9, 400 / clamp(1e-30, Xi, 399.999) - 1), -1/0.42)` (evaluates `Xi` 1x, 0 unproven div!).
  const uInv = (i) => {
    const Xi = d.add(d.mul(d.num(460 * AWN16 / 1403, 5), 'alpha'), d.mul('b', lin(WT16[i], ['r', 'g'], 5)));
    return d.mul(d.num(27.13 ** (1 / 0.42), 6), d.pow(d.max(1e-9, d.sub(d.div(400, d.clamp(1e-30, Xi, 399.999)), 1)), d.num(-1 / 0.42, 5)));
  };
  const invPipe = (sq) => d.rel(d.rel(sq, 'srgb-linear', ['r', 'g', gFrom], 'alpha'), 'srgb-linear', [uInv(0), uInv(1), uInv(2)], 'alpha');

  // NJ = 1 tuned Pade(1,1) interior J step from exact q_grey(Y)
  const j1In = d.rel(s2, 'srgb-linear', ['r', 'g', 0], d.mul(nonGrey, q0));
  const fnCol = d.rel(invPipe(j1In), 'srgb-linear', [null, null, d.clamp(0, d.div(d.mul('alpha', 2.41, Y), d.max(1e-11, d.add(d.mul(1.41, Y), d.max(0, lin(KL16, ['r', 'g', 'b'], 3))))), 1)], null);
  const j1 = d.mix('srgb-linear', d.rel(s2, 'srgb-linear', ['r', 'g', null], 1), fnCol);
  const pi = invPipe(d.rel(j1, 'srgb-linear', ['r', 'g', 0], 'b'));
  const pLin = d.mat3(pi, LIN_S.map((r) => r.map((v) => v / 100)), { space: 'srgb-linear', alpha: 1, minSf: 5 });
  const wYExpr = d.clamp(0, d.sign(d.sub(d.div(Y, 100), d.abs(d.sub(lin(K_S, ['r', 'g', 'b'], 5), Y)))), 1);
  const pSrgb = d.rel(pLin, 'srgb-linear', ['r', 'g', 'b'], wYExpr);
  const pDest = matrixChannels ? pSrgb : matrix(pSrgb, 'i', 'alpha');
  const wExpr = d.mul('alpha', d.clamp(0, d.sign(d.add(d.min('r', 'g', 'b'), 0.00001)), 1), d.clamp(0, d.sign(d.sub(1.0001, d.max('r', 'g', 'b'))), 1));
  const interiorSpace = matrixChannels ? d.input('--gamut--gt-space', { kind: 'kw' }) : 'srgb-linear';
  const channels = ['r', 'g', 'b'];
  const interior = d.rel(pDest, interiorSpace, matrixChannels ? channels.map(c => d.clamp(0, c, 1)) : channels, wExpr);
  const ec1 = d.pin(interior, { name: MIX_COLOR_BANK[1], reason: 'hct-interior' });

  // Secant tonal boundary solver. From the seed below, palette-step takes three hue evaluations and hct four.
  const dcsOf = (cs) => matrixChannels ? matrix(cs, 'i', 'alpha') : matrix(
    d.rel(cs, 'srgb-linear', [0, 1, 2].map((i) => d.add(d.mul(d.num(U_S[i], 5), 'r'), d.mul(d.num(V_S[i], 5), 'g'))), 'alpha'),
    'i',
    'alpha',
  );
  const muOf = (ds) => d.rel(ds, 'srgb-linear', [null, null, d.div(y1mY, d.max(1e-30, d.mul(d.max('r', 'g', 'b'), Y), d.mul(-1, d.min('r', 'g', 'b'), d.sub(1, Y))))], null);
  const ht = d.rel(s2, 'srgb-linear', [null, 'b', null], 1);
  const edgeErr = (psiCol, { lane = 'r', alpha = 1 } = {}) => {
    let ab;
    if (matrixChannels) {
      // Zero-mix 2-term constant-tone ray with fused `R * cos(b - phi)` (eliminates `cs` hop across all 3 engines!),
      // and K_dest . d === 0 eliminates the 3rd channel, fusing edgeRgb + coneM + adapt into ONE hop (`--gamut--gt-ab`).
      const dcs = matrix(psiCol, 'i', 1);
      const dcsMu = d.lockF64(
        d.rel(dcs, 'srgb-linear', ['r', 'g', 'b'], d.max(1e-30, d.mul(d.max('r', 'g', 'b'), Y), d.mul(-1, d.min('r', 'g', 'b'), d.sub(1, Y)))),
        'keep-ab-origin',
      );
      ab = matrix(dcsMu, 'a', 1);
    } else if (!sharedTargets) {
      // sRGB @function path: fused `R * cos(b - phi)` constant-tone ray matching `hctRay()` (deletes `cs` hop + 0/255 parity!).
      const axes = [U_S, V_S].map((axis) => axis.map((x) => Number(x.toPrecision(5))));
      const dcs = d.rel(psiCol, 'srgb-linear', [0, 1, 2].map((i) => {
        const a = axes[0][i], b = axes[1][i];
        return d.mul(d.num(Math.hypot(a, b), 7), d.cos(d.sub('b', d.num(Math.atan2(b, a), 7))));
      }), 1);
      const dcsMu = d.lockF64(
        d.rel(dcs, 'srgb-linear', ['r', 'g', 'b'], d.max(1e-30, d.mul(d.max('r', 'g', 'b'), Y), d.mul(-1, d.min('r', 'g', 'b'), d.sub(1, Y)))),
        'keep-ab-origin',
      );
      const abRows = SD_S.map((row) => [
        (row[0] - row[2] * K_S[0] / K_S[2]) * 100,
        (row[1] - row[2] * K_S[1] / K_S[2]) * 100,
      ]);
      ab = d.rel(dcsMu, 'srgb-linear', [0, 1, 2].map((i) =>
        d.div(400, d.add(1, d.mul(d.num(27.13, 4), d.pow(d.max(1e-30, d.mul(Y, d.add(d.num(SG16[i], 5), d.div(d.mul(d.sub(1, Y), d.add(d.mul(d.num(abRows[i][0], 5), 'r'), d.mul(d.num(abRows[i][1], 5), 'g'))), 'alpha')))), d.num(-0.42, 3))))),
      ), 1);
    } else {
      const cs = d.rel(psiCol, 'srgb-linear', [d.cos('b'), d.sin('b'), null], 1);
      const m = d.mix('srgb-linear', cs, muOf(dcsOf(cs)));
      ab = d.rel(m, 'srgb-linear', [0, 1, 2].map((i) =>
        d.div(400, d.add(1, d.mul(d.num(27.13, 4), d.pow(d.max(1e-30, d.add(d.mul(d.num(SG16[i], 5), Y), d.mul(d.add(d.mul(d.num(SU16[i], 4), 'r'), d.mul(d.num(SV16[i], 4), 'g')), 'b'))), d.num(-0.42, 3))))),
      ), 1);
    }
    const hh = d.div(d.op('atan2', d.div(d.mul(d.sub(d.add('r', 'g'), d.mul(2, 'b')), 11), 9), d.add(d.sub(d.mul(11, 'r'), d.mul(12, 'g')), 'b')), d.min(ONE_RAD, ONE_RAD));
    const eh = d.rel(ab, 'srgb-linear', [hh, null, null], 1);
    const dm = d.mix('srgb-linear', eh, ht);
    const errExpr = d.sub(d.mod(d.add(d.sub('r', 'g'), d.num(3 * Math.PI, 6)), d.num(2 * Math.PI, 6)), d.num(Math.PI, 6));
    return d.rel(dm, 'srgb-linear', lane === 'g' ? [null, errExpr, null] : [errExpr, null, null], alpha);
  };

  const srgbOnly = matrixChannels
    ? d.input('--gamut--gt-srgb', { kind: 'num' })
    : (sharedTargets ? d.sub(1, d.sign(d.abs(d.sub(gtIn[0][0], 1)))) : d.num(1));
  const sm = d.mul(srgbOnly, d.clamp(0, d.sign(d.sub(te, 98.5)), 1), d.pos(d.sub(1.91, d.abs(d.sub('b', 0.077)))));
  // Shared zero-hinge 3-harmonic compact Y-basis seed + first-step slope carried in `p0Col.r` (0 extra registers).
  // Leaves <= 0.42/255 across all Material edge cases and <= 0.51/255 across dense sRGB in 2 hue evaluations
  // (`palette-step`), and <= 0.23/255 across sRGB, Display P3, Rec. 2020 and A98-RGB in 3 hue evaluations (`hct`).
  const SEED_P = [
    [-0.03, -0.15, 0.3],
    [-0.11, -0.14, 0.4],
    [-0.17, 0.16, -0.15],
    [-0.03, 0.07, 0.07],
    [-0.05, 0.11, -0.12],
    [0.16, -0.12, 0.09],
    [0.07, -0.04, 0.09],
  ];
  const SEED_F = [
    [0.82, 0.1],
    [-0.3, 0.2],
    [0, -0.3],
    [0.1, 0],
    [0, 0],
    [0, 0],
    [-0.25, 0.1],
  ];
  const WAVES = [
    null, d.cos('b'), d.sin('b'),
    d.cos(d.mul(2, 'b')), d.sin(d.mul(2, 'b')),
    d.cos(d.mul(3, 'b')), d.sin(d.mul(3, 'b')),
  ];
  const seedAngle = d.add('b', ...SEED_P.map(([c0, c1, c2], i) => {
    const k = d.add(d.num(c0, 5), d.mul(Y, d.add(d.num(c1, 5), d.mul(Y, d.num(c2, 5)))));
    return WAVES[i] ? d.mul(k, WAVES[i]) : k;
  }));
  const fTerms = [];
  for (let i = 0; i < SEED_F.length; i++) {
    const [c0, c1] = SEED_F[i];
    if (!c0 && !c1) continue;
    const k = c0 && c1 ? d.add(d.num(c0, 5), d.mul(Y, d.num(c1, 5)))
      : c0 ? d.num(c0, 5) : d.mul(Y, d.num(c1, 5));
    fTerms.push(WAVES[i] ? d.mul(k, WAVES[i]) : k);
  }
  // Strictly bounded in [0.30, 1.47] over all (b, Y), so no clamp wrapper is needed.
  const firstSlope = d.add(...fTerms);
  const angle = d.add(d.mul(d.sub(1, sm), seedAngle), d.mul(sm, d.add(-0.5166, d.mul(-0.434, d.clamp(0, d.div(d.sub(-1.297, 'b'), 0.536), 1)), d.num(32 * Math.PI, 6))));
  if (unary) return unaryPalette(d, { Y, nonGrey, gFrom, j1In, uInv, firstSlope, angle, yt, ONE_RAD });
  const p0Col = d.pin(
    d.rel(s2, 'srgb-linear', [firstSlope, 0, angle], 1),
    { name: MIX_COLOR_BANK[7], reason: 'secant-p0' },
  );
  const e0Col = edgeErr(p0Col, { lane: 'g', alpha: null });
  // Align the final secant update in both class register layouts (2 evals in palette-step, 3 in hct).
  const firstUpdate = palette ? 4 : 3;
  let st = d.pin(
    d.rel(
      d.mix('srgb-linear', d.rel(p0Col, 'srgb-linear', ['b', null, 'r'], 1), e0Col),
      'srgb-linear',
      ['r', 'g', d.sub('r', d.mul('b', d.pos(d.sub(50, 'r')), 'g'))],
      1,
    ),
    { name: MIX_COLOR_BANK[1 + firstUpdate], reason: 'secant-0' },
  );

  // Firefox sign(0) guard: (2 * max(0, sign(r - g)) - 1) is strictly +-1 (never 0 at r == g)!
  const dcDenom = d.mul(d.sub(d.mul(2, d.pos(d.sub('r', 'g'))), 1), d.max(1e-7, d.abs(d.sub('r', 'g'))));
  for (let k = firstUpdate; k <= 4; k++) {
    const dMix = d.mix('srgb-linear', edgeErr(st), d.rel(st, 'srgb-linear', [null, 'g', d.sub('b', 'r')], null));
    const dc = d.rel(dMix, 'srgb-linear', [null, 'r', d.clamp(-0.8, d.div(d.mul('r', 'b'), dcDenom), 0.8)], null);
    const updMix = d.mix('srgb-linear', d.rel(st, 'srgb-linear', ['b', null, null], 1), dc);
    const up = d.rel(updMix, 'srgb-linear', ['r', 'g', d.sub('r', d.mul(d.pos(d.sub(50, 'r')), 'b'))], 1);
    st = k < 4 ? d.pin(up, { name: MIX_COLOR_BANK[2 + k], reason: `secant-${k}` }) : d.lockF64(up, 'keep-p2');
  }

  if (matrixChannels) {
    // Single-read constant-tone edge reconstruction with fused `R * cos(b - phi)` (deletes `edgeCs` hop!).
    // Mixing opaque `edgeDcs` with `(none, none, none) / nonGrey` carries forward `edgeDcs` channels while encoding
    // `nonGrey = 2 * alpha - 1`, keeping `denom > 0` even at pure grey (`nonGrey = 0`).
    const edgeDcs = matrix(st, 'i', 1);
    const edgeMask = d.mix('srgb-linear', edgeDcs, d.rel(s2, 'srgb-linear', [null, null, null], nonGrey));
    const ng = d.sub(d.mul(2, 'alpha'), 1);
    const edgeDcsMu = d.lockF64(
      d.rel(edgeMask, 'srgb-linear', [d.mul('r', ng), d.mul('g', ng), d.mul('b', ng)], d.max(1e-30, d.mul(d.max('r', 'g', 'b'), Y), d.mul(-1, d.min('r', 'g', 'b'), d.sub(1, Y)))),
      'keep-edge-mu',
    );
    const edgeRgb = matrix(edgeDcsMu, 'e', null);
    const edge = d.mix('srgb-linear', edgeRgb, d.rel(ec1, 'srgb-linear', [null, null, null], d.sub(1, 'alpha')));
    const rgb = d.rel(d.mix('srgb-linear', ec1, edge), 'srgb-linear', channels, 1);
    return d.mix('srgb', rgb, d.color('srgb', [1, 1, 1], 1), { pB: d.mul(yt, 0.5) });
  }
  const first = d.mix(
    'srgb-linear',
    d.rel(ec1, 'srgb-linear', [d.mul(2, 'alpha'), null, null], 'alpha'),
    d.rel(s2, 'srgb-linear', [d.mul(4, d.sub(1, nonGrey)), null, null], 1),
  );
  const mf = d.mix('srgb-linear', first, d.rel(st, 'srgb-linear', [null, 'b', null], null));
  const edgeCs = d.rel(
    mf,
    'srgb-linear',
    [d.mul(d.cos('g'), d.max(0, d.sub(1, 'r'))), d.mul(d.sin('g'), d.max(0, d.sub(1, 'r'))), 0],
    d.min(1, d.abs(d.sub('r', 1))),
  );
  const edge = d.rel(
    dcsOf(edgeCs),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.add(Y, d.div(c, d.max(1e-30, d.mul(d.max('r', 'g', 'b'), iy1), d.mul(-1, d.min('r', 'g', 'b'), iy0))))),
    'alpha',
  );
  const destClamped = d.rel(d.mix('srgb-linear', ec1, edge), 'srgb-linear', [d.clamp(0, 'r', 1), d.clamp(0, 'g', 1), d.clamp(0, 'b', 1)], 1);
  const clamped = matrix(destClamped, 'o', 1);
  return d.mix('srgb', clamped, d.color('srgb', [1, 1, 1], 1), { pB: d.mul(yt, 0.5) });
}

export function buildPaletteStepDag({ forFn = false, matrixChannels = false } = {}) {
  const d = new Dag('palette-step');
  const ONE_RAD = d.raw('1rad', { kind: 'kw', range: [1, 1], jsEval: () => 1 });

  const seedFallback = d.color('oklch', [
    d.input('--gamut-l', { kind: 'num', defaultVal: 0.5 }),
    d.input('--gamut-c', { kind: 'num', defaultVal: 0 }),
    d.input('--gamut-h', { kind: 'num', defaultVal: 0 }),
  ], 1);
  const rawIn = d.input('--gamut-in', { kind: 'color', fallback: seedFallback, noneSafe: false, symbolic: true });
  const sdIn = forFn ? rawIn : d.input('--gamut--ps-sd', { kind: 'color', fallback: rawIn, noneSafe: false, symbolic: true });
  // Unpinned in class mode (fan-out = 1 into `cone` -> pinned `s2` with initial `transparent` = `(0,0,0)` -> FL5 exact).
  // In `@function` mode, pin in `srgb-linear` so WebKit keeps float32 channels (not 8-bit `rgba()`) while preserving `initial: black`.
  const inSafe = forFn
    ? d.pin(d.rel(sdIn, 'srgb-linear', ['r', 'g', 'b'], 1), { name: MIX_COLOR_BANK[6], initial: 'black', reason: 'fl5-seed-black' })
    : d.guardNoneHue(sdIn, { preserveAlpha: false, preserveHdr: false });

  // `sibling-index()` gated behind `if()` (`supports: 'if'` select; `sibNode` has fanOut=2 across both branches!).
  // WebKit 27.2 can reuse one function result across identical siblings.
  // random(1,1) keeps the denominator floor exactly one and binds it to the
  // calling element. Only the implicit function position needs this guard.
  const span = forFn
    ? 'max(if(supports(opacity:random(1,1)):random(1,1);else:1),sibling-count() - 1)'
    : 'max(1, sibling-count() - 1)';
  const sibNode = d.raw(`calc((sibling-index() - 1) / ${span})`, {
    kind: 'kw',
    range: [0, 1],
    jsEval: (env) => {
      const idx = Number(env.inputs?.['--sibling-index'] ?? 1);
      const cnt = Number(env.inputs?.['--sibling-count'] ?? 1);
      return cnt <= 1 ? 0 : (idx - 1) / (cnt - 1);
    },
  });
  const stepBare = d.input('--gamut-step', { kind: 'num' });
  const stepIn = forFn
    ? d.select([{ cond: { kind: 'style', prop: '--gamut-step', value: 'none' }, value: sibNode }], d.input('--gamut-step', { kind: 'num', fallback: sibNode }))
    : d.input('--gamut-step', { kind: 'num', fallback: sibNode });
  const stepIf = d.select(
    forFn
      ? [
          {
            cond: { kind: 'style', prop: '--gamut-step', value: 'none' },
            value: d.select([
              { cond: { kind: 'style', prop: '--gamut-tone', value: 'none' }, value: d.clamp(0, sibNode, 1) },
              { cond: { kind: 'style', prop: '--gamut-tone' }, value: d.num(0) },
            ], d.clamp(0, sibNode, 1)),
          },
          { cond: { kind: 'style', prop: '--gamut-step' }, value: d.clamp(0, stepIn, 1) },
        ]
      : [
          { cond: { kind: 'style', prop: '--gamut-tone' }, value: d.num(0) },
          { cond: { kind: 'style', prop: '--gamut-step' }, value: d.clamp(0, stepBare, 1) },
        ],
    d.clamp(0, sibNode, 1),
  );
  const stepNoIf = d.clamp(0, stepIn, 1);
  // Keep `stepT` unpinned (fanout 1 inside `--gamut-tone` fallback): drops 1 @property and skips `stepT` when `--gamut-tone` is set.
  const stepT = d.select([{ cond: { kind: 'supports', feature: 'if' }, value: stepIf }], stepNoIf);

  const toneFallback = d.sub(95, d.mul(85, stepT));
  const toneRaw = forFn
    ? d.select([{ cond: { kind: 'style', prop: '--gamut-tone', value: 'none' }, value: toneFallback }], d.input('--gamut-tone', { kind: 'num', fallback: toneFallback }))
    : d.input('--gamut-tone', { kind: 'num', fallback: toneFallback });
  const tone = d.pin(d.clamp(0, toneRaw, 100), { name: MIX_NUM_BANK[2], reason: 'hct-tone' });

  const chromaScale = forFn ? fnNoneNum(d, '--gamut-chroma-scale', 1) : d.input('--gamut-chroma-scale', { kind: 'num', defaultVal: 1 });
  const rel = forFn
    ? d.pin(d.sub(chromaScale, 1), { name: MIX_NUM_BANK[0], reason: 'chroma-scale' })
    : d.pin(d.sub(d.pow(d.max(1e-30, chromaScale), d.num(10 / 9, 5)), 1), { name: MIX_NUM_BANK[0], reason: 'chroma-scale' });

  // Forward CAM16 cone response + compressed adaptation -> s2 = (q*a, q*b, hue_rad)
  const cone = d.mat3(inSafe, SD_S.map((r) => r.map((v) => v * 100)), { space: 'srgb-linear', alpha: 1, minSf: 5 });
  const s1 = d.rel(cone, 'srgb-linear', ['r', 'g', 'b'].map((c) =>
    d.div(d.mul(d.sign(c), 400), d.add(1, d.mul(d.num(27.13, 4), d.pow(d.max(1e-30, d.abs(c)), d.num(-0.42, 3))))),
  ), 1);
  const aOpp = d.add(d.sub(d.mul(11, 'r'), d.mul(12, 'g')), 'b');
  const bOpp = d.div(d.mul(d.sub(d.add('r', 'g'), d.mul(2, 'b')), 11), 9);
  const s2u = d.rel(s1, 'srgb-linear', [
    aOpp,
    bOpp,
    d.max(0, d.div(d.add(d.mul(2, 'r'), 'g', d.mul(0.05, 'b')), d.num(AWN16, 5))),
  ], d.add(0.5, d.div(d.add('r', 'g', d.mul(1.05, 'b'), 0.305), 3000)));
  const c5cz9 = d.num((5 * CZ16) / 9, 5);
  const scalePow = forFn ? d.pow(d.max(1e-30, d.add(rel, 1)), d.num(10 / 9, 5)) : d.add(rel, 1);
  const kq = d.div(
    d.mul(d.num(23 * 11 * 3000, 5), d.sub('alpha', 0.5)),
    d.max(1e-30, d.mul(d.add(d.mul('r', 'r'), d.mul('g', 'g')), scalePow, d.pow(d.max(1e-30, 'b'), c5cz9))),
  );
  const s2a = d.rel(s2u, 'srgb-linear', ['r', 'g', kq], 1);
  const s2 = d.pin(
    d.rel(s2a, 'srgb-linear', [d.mul('b', 'r'), d.mul('b', 'g'), d.div(d.op('atan2', 'g', 'r'), ONE_RAD)], 1),
    { name: MIX_COLOR_BANK[0], reason: 'cam16-s2' },
  );

  // Tone-99 yellow hue flag [105°, 125°)
  const yellowJs = d.raw('var(--gamut--ps-yl, 0)', {
    kind: 'kw',
    range: [0, 1],
    jsEval: (env) => {
      const h = cam16HueDegJs(env);
      return h >= 105 && h < 125 ? 1 : 0;
    },
  });
  const yellowIf = d.select([
    { cond: { kind: 'style', prop: '--gamut--mt-yf', value: 'color(srgb-linear 1 0 0)' }, value: d.num(1) },
  ], d.num(0));
  // In `@function` mode keep `yellow` unpinned (plain local `--_uN`) so it reads `--_yf` without calling `--gamut--dn0`
  // (avoiding a Blink hash-order reentrancy cycle with `--_b0: --gamut--dn0(...)` upstream of `--_yf`).
  const yellow = forFn
    ? yellowIf
    : d.pin(
      d.select([{ cond: { kind: 'supports', feature: 'if' }, value: yellowIf }], yellowJs),
      { name: MIX_NUM_BANK[3], reason: 'tone99-yellow' },
    );

  // Share the exact same `sharedTargets: !forFn` CAM16/HCT kernel with `.hct` (like 0.1.5):
  // `.palette-step` never receives `--gamut--gt-*` overrides, so P7 sRGB invariant holds while
  // `.gamut-palette-step, .gamut-hct` share the entire ~9 KB solver!
  // Only the emitted palette class and function guarantee an sRGB boundary.
  // The numeric DAG also accepts caller-supplied forward matrix coefficients.
  const srgbPalette = forFn || matrixChannels;
  const out = addHctKernel(d, { s2, tone, yellow, ONE_RAD, palette: srgbPalette, sharedTargets: !forFn, matrixChannels });
  d.output('--gamut-out', out);
  return d;
}

export function buildHctDag({ forFn = false, matrixChannels = false } = {}) {
  const d = new Dag('hct');
  const ONE_RAD = d.raw('1rad', { kind: 'kw', range: [1, 1], jsEval: () => 1 });

  const hIn = forFn ? fnNoneNum(d, '--gamut-hct-h', 0) : d.input('--gamut-hct-h', { kind: 'num', defaultVal: 0 });
  const cIn = forFn ? fnNoneNum(d, '--gamut-hct-c', 48) : d.input('--gamut-hct-c', { kind: 'num', defaultVal: 48 });
  const tIn = forFn ? fnNoneNum(d, '--gamut-hct-t', 50) : d.input('--gamut-hct-t', { kind: 'num', defaultVal: 50 });

  const tone = d.pin(d.clamp(0, tIn, 100), { name: MIX_NUM_BANK[2], initial: '0', reason: 'hct-tone' });
  const hr = d.mul(d.sub(d.mod(d.add(hIn, 180), 360), 180), d.num(Math.PI / 180, 6));
  const yellow = d.pin(
    d.mul(d.clamp(0, d.add(d.sign(d.sub(hr, d.num(105 * Math.PI / 180, 5))), 1), 1), d.clamp(0, d.sign(d.sub(d.num(125 * Math.PI / 180, 5), hr)), 1)),
    { name: MIX_NUM_BANK[3], initial: '0', reason: 'tone99-yellow' },
  );
  const cEff = d.max(0, cIn);
  const qd = d.div(
    d.mul(d.sign(cEff), d.num(23 * P1K16 * 0.25 * (K73_16 ** (10 / 9)), 5), d.add(d.cos(d.add(hr, 2)), 3.8)),
    d.pow(d.max(1e-9, cEff), d.num(10 / 9, 5)),
  );
  const s2 = d.pin(d.color('srgb-linear', [d.mul(qd, d.cos(hr)), d.mul(qd, d.sin(hr)), hr], 1), { name: MIX_COLOR_BANK[0], initial: 'transparent', reason: 'cam16-s2' });

  const out = addHctKernel(d, { s2, tone, yellow, ONE_RAD, sharedTargets: !forFn, matrixChannels });
  d.output('--gamut-out', out);
  return d;
}

// Fuse `cos(b), sin(b)` + projected axes directly into `R * cos(b - phi)`, deleting the `cs` color hop
// from every `edgeErr` and final `edge` evaluation across all 3 engines (Chrome, WebKit, Firefox).
function hctRay(matrix) {
  const axes = [U_S, V_S].map(axis => axis.map(x => Number(x.toPrecision(5))));
  const fmt7 = (x) => String(+x.toPrecision(7)).replace(/^(-?)0\./, '$1.');
  const rows = [0, 1, 2].map(i => {
    const [a, b] = axes.map(axis => matrix
      ? Number(axis.reduce((sum, x, j) => sum + x * matrix[i][j], 0).toPrecision(6))
      : axis[i]);
    const R = Math.hypot(a, b);
    const phi = Math.atan2(b, a);
    return `calc(${fmt7(R)} * cos(b - ${fmt7(phi)}))`.replace('- -', '+ ');
  });
  return 'srgb-linear ' + rows.join(' ');
}

function hctEdgeAb(inMatrix) {
  const outM = inMatrix ? inv3M(inMatrix) : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const M = SD_S.map((r) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * outM[k][j], 0) * 100));
  const Kd = [0, 1, 2].map((j) => K_S[0] * outM[0][j] + K_S[1] * outM[1][j] + K_S[2] * outM[2][j]);
  const fmt5 = (x) => String(+x.toPrecision(5)).replace(/^(-?)0\./, '$1.');
  const Y = `var(${MIX_NUM_BANK[4]})`;
  const rows = M.map((row, i) => {
    const a = row[0] - row[2] * Kd[0] / Kd[2];
    const b = row[1] - row[2] * Kd[1] / Kd[2];
    const lin2 = `${fmt5(a)} * r + ${fmt5(b)} * g`.replace('+ -', '- ');
    return `calc(400 / (1 + 27.13 * pow(max(1e-30, ${Y} * (${fmt5(SG16[i])} + (1 - ${Y}) * (${lin2}) / alpha)), -.42)))`;
  });
  return 'srgb-linear ' + rows.join(' ');
}

function hctEdgeRgb(inMatrix) {
  const Y = `var(${MIX_NUM_BANK[4]})`;
  if (!inMatrix) {
    return 'srgb-linear ' + ['r', 'g', 'b'].map((c) => `calc(${Y} + ${c} * ${Y} * (1 - ${Y}) / alpha)`).join(' ');
  }
  const outM = inv3M(inMatrix);
  const Kd = [0, 1, 2].map((j) => K_S[0] * outM[0][j] + K_S[1] * outM[1][j] + K_S[2] * outM[2][j]);
  const fmt5 = (x) => String(+x.toPrecision(5)).replace(/^(-?)0\./, '$1.');
  const rows = outM.map((row) => {
    const a = row[0] - row[2] * Kd[0] / Kd[2];
    const b = row[1] - row[2] * Kd[1] / Kd[2];
    const lin2 = `${fmt5(a)} * r + ${fmt5(b)} * g`.replace('+ -', '- ');
    return `calc(${Y} + (${lin2}) * ${Y} * (1 - ${Y}) / alpha)`;
  });
  return 'srgb-linear ' + rows.join(' ');
}

function hctMatrixChannelRules(selector) {
  return ALL_GMA_TARGETS.map((dest) => {
    const inM = gamutSpace(dest).IN;
    const declarations = [
      `--gamut--gt-ab: ${hctEdgeAb(inM)};`,
      `--gamut--gt-edg: ${hctEdgeRgb(inM)};`,
      `--gamut--gt-ray: ${hctRay(inM)};`,
      `--gamut--gt-space: ${dest};`,
      '--gamut--gt-srgb: 0;',
    ];
    return `@container style(--gamut-target: ${dest}) { ${selector} { ${declarations.join(' ')} } }`;
  });
}

function buildHctTargetContainerRules(selector) {
  return ALL_GMA_TARGETS.map((dest) => {
    // Emit only sparse forward entries that differ from identity I (inverse is derived algebraically in `addHctKernel`).
    const inDecls = gamutTransformDecls(dest, '--gamut--gt-').filter((dec) => {
      const m = /i(\d)(\d)$/.exec(dec.name);
      if (!m) return true;
      const def = m[1] === m[2] ? 1 : 0;
      return Math.abs(Number(dec.expr) - def) > 1e-12;
    });
    inDecls.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return `@container style(--gamut-target: ${dest}) { ${selector} { ${inDecls.map((x) => `${x.name}: ${x.expr};`).join(' ')} } }`;
  });
}

// The Firefox .current path has one live input, a single chain after the
// shared CAM16 cone. Reuse the kernel's seed and correction expressions.
// Only the final tone-99 blend has a second color, the constant white.
function unaryPaletteRule() {
  const d = new Dag('palette-current');
  const s2 = d.input(MIX_COLOR_BANK[0], { kind: 'color', symbolic: true });
  const tone = d.input(MIX_NUM_BANK[2], { kind: 'num' });
  const yellow = d.input(MIX_NUM_BANK[3], { kind: 'num' });
  const ONE_RAD = d.raw('1rad', { kind: 'kw', range: [1, 1], jsEval: () => 1 });
  const result = addHctKernel(d, { s2, tone, yellow, ONE_RAD, palette: true, matrixChannels: true, unary: true });
  const out = emitColorOrAny(d, result.id, id => d.nodes[id].op === 'pin' ? `var(${d.nodes[id].name})` : null);
  if (out.split(`var(${MIX_COLOR_BANK[0]})`).length !== 2 || out.split('color-mix(').length !== 2)
    throw Error('Palette currentColor must enter exactly once');
  // Keep the range override that follows this rule at the same specificity.
  const off = [1, 5, 7].map(i => `${MIX_COLOR_BANK[i]}: initial;`).join(' ');
  return `@supports (-moz-orient: inline) { .palette-step:where(.current) { ${off} --gamut-out: ${out}; } }`;
}

function unaryPalette(d, { Y, nonGrey, gFrom, j1In, uInv, firstSlope, angle, yt, ONE_RAD }) {
  const step = (src, channels, a = 'alpha') => d.rel(src, 'srgb-linear', channels, a);
  const rgb = ['r', 'g', 'b'];
  // Fuse the inverse cones into the luminance correction so the two
  // opponent channels survive it. After the second inverse, carry the
  // angle in alpha. Zero marks a grey, one freezes a valid interior RGB.
  const inv = [0, 1, 2].map(uInv);
  const y1 = d.add(...inv.map((v,i) => d.mul(d.num(KL16[i], 3), v)));
  const corrected = d.clamp(0, d.div(d.mul('alpha', 2.41, Y), d.max(1e-11, d.add(d.mul(1.41, Y), d.max(0, y1)))), 1);
  const encode = x => d.div(d.add(x, 4), 10);
  const decode = d.sub(d.mul(10, 'alpha'), 4);
  const hue = d.div(d.op('atan2', 'g', 'r'), ONE_RAD);
  let c = step(j1In, ['r', 'g', gFrom]);
  c = step(c, ['r', 'g', 0], corrected);
  c = step(c, ['r', 'g', gFrom]);
  c = step(c, inv, d.mul(nonGrey, encode(hue)));
  c = d.mat3(c, LIN_S.map(row => row.map(x => x / 100)), { space: 'srgb-linear', alpha: 'alpha', minSf: 5 });
  const yy = d.add(...rgb.map((x,i) => d.mul(d.num(K_S[i], 5), x)));
  const valid = d.mul(d.pos(d.sub(d.div(Y, 100), d.abs(d.sub(yy, Y)))),
    d.pos(d.add(d.min(...rgb), 1e-5)), d.pos(d.sub(1.0001, d.max(...rgb))));
  c = step(c, rgb.map(x => d.clamp(0, x, 1)), d.max('alpha', valid));
  const edge = d.sign(d.sub(1, 'alpha'));
  const choose = (x, v) => x === v ? x : d.add(d.mul(d.sub(1, edge), x), d.mul(edge, v));
  const move = (r,g,b,a = 'alpha') => {
    c = step(c, [r,g,b].map((v,i) => choose(rgb[i], v)), choose('alpha', a));
  };
  move('r','g',decode);
  move(firstSlope,0,angle);
  // Evaluate the edge at b in place. Keep the previous step and its
  // error in r and g. After the last evaluation the error replaces hue.
  const axes = [U_S, V_S].map(axis => axis.map(x => Number(x.toPrecision(5))));
  const ray = axes[0].map((x,i) => d.mul(d.num(Math.hypot(x, axes[1][i]), 7),
    d.cos(d.sub('b', d.num(Math.atan2(axes[1][i], x), 7)))));
  const mu = ch => d.max(1e-30, d.mul(d.max(...ch), Y), d.mul(-1, d.min(...ch), d.sub(1, Y)));
  const [a,b,z] = SD_S.map((row,i) => {
    const term = j => d.mul(d.num((row[j] - row[2]*K_S[j]/K_S[2])*100, 5), ray[j]);
    const v = d.add(d.num(SG16[i], 5), d.div(d.mul(d.sub(1, Y), d.add(term(0), term(1))), mu(ray)));
    return d.div(400, d.add(1, d.mul(27.13, d.pow(d.max(1e-30, d.mul(Y, v)), -.42))));
  });
  const measured = d.div(d.op('atan2', d.div(d.mul(d.sub(d.add(a,b), d.mul(2,z)), 11), 9),
    d.add(d.sub(d.mul(11,a), d.mul(12,b)), z)), ONE_RAD);
  // Use one half turn here. Adding three to the offset in decode would
  // fold 13.4248 to 13.425 at five digits and move the green corner.
  const error = d.sub(d.mod(d.add(d.sub(measured, decode), d.num(Math.PI, 6)), d.num(2*Math.PI, 6)), d.num(Math.PI, 6));
  const active = d.pos(d.sub(50, 'b'));
  move('r',error,'b');
  move('b','g',d.sub('b', d.mul('r', active, 'g')));
  move(d.sub('b','r'),'g','b', d.mul(d.sign('alpha'), encode(error)));
  const diff = d.sub(decode,'g');
  const denom = d.mul(d.sub(d.mul(2,d.pos(diff)),1), d.max(1e-7,d.abs(diff)));
  move('r','g',d.sub('b',d.mul(active,d.clamp(-.8,d.div(d.mul(decode,'r'),denom),.8))));
  move(...ray);
  c = step(c, rgb.map(x => choose(x, d.add(Y, d.div(d.mul(d.sign('alpha'), x, Y, d.sub(1,Y)), mu(rgb))))), 1);
  return d.mix('srgb', c, d.color('srgb', [1, 1, 1], 1), { pB: d.mul(yt, .5) });
}

function buildPaletteStepExtraRules() {
  const rangeA = 'oklab(from var(--gamut-palette-from) l a b / calc(1 - var(--gamut--range-t)))';
  const rangeB = 'oklab(from var(--gamut-palette-to) l a b / var(--gamut--range-t))';
  const resVar = '--gamut--res';
  const fmt5 = (x) => String(+x.toPrecision(5)).replace(/^(-?)0\./, '$1.');
  const sdLin = (row) => ['r', 'g', 'b'].map((c, i) => `${fmt5(row[i] * 100)} * ${c}`).join(' + ').replace(/\+ -/g, '- ');
  const cnBody = `srgb-linear ${SD_S.map((r) => `calc(${sdLin(r)})`).join(' ')} / 1`;
  const adBody = `srgb-linear ${['r', 'g', 'b'].map((c) => `calc(sign(${c}) * 400 / (1 + 27.13 * pow(max(1e-30, abs(${c})), -.42)))`).join(' ')} / 1`;
  const parentSeed = 'var(--gamut-in, oklch(var(--gamut-l, .5) var(--gamut-c, 0) var(--gamut-h, 0)))';
  const parentCone = `color(from ${parentSeed} var(--gamut--ps-cn))`;
  const parentAd = `color(from ${parentCone} var(--gamut--ps-ad))`;
  const parentHueR = 'atan2((r + g - 2 * b) * 11 / 9, 11 * r - 12 * g + b) / 1rad';
  // Reuse the tone-99 flag. At other tones the alpha clamp doubles as
  // the threshold. Opaque cyan (`0 1 1`) marks the warm `r = 1` face sub-sector (`h in (0°, 42°), T in (62.5, 95)`),
  // enabling the trig-free direct `r = 1` face 2-eval secant (<= 4.9e-5/ch, 0.0125/255!).
  // Opaque green (`0 1 0`) marks the remaining outside-interior sector. Both skip the interior solve and `v3`.
  const outside = `color(from var(${MIX_COLOR_BANK[0]}) srgb-linear 0 1 max(0, sign(min(g, .9 * r - g, 426 - r - .42 * g, var(${MIX_NUM_BANK[2]}) - 62.5, 95 - var(${MIX_NUM_BANK[2]})))) / min(max(min(g, r - g, 426 - r - .42 * g), min(-1 * r, r - .15 * g, g + 830)), var(${MIX_NUM_BANK[2]}) - 62))`;
  const parentYf = `color(from color(from ${parentAd} srgb-linear calc(${parentHueR}) 0 0 / 1) srgb-linear calc(clamp(0, sign(r - 1.8326) + 1, 1) * clamp(0, sign(2.1817 - r), 1)) 0 0 / 1)`;
  return [
    `:where(:has(> .palette-step)), .palette-step { --gamut--ps-ad: ${adBody}; --gamut--ps-cn: ${cnBody}; }`,
    `${IF_SUPPORTS} {\n  .palette-step { --gamut--mt-yf: if(style(${MIX_NUM_BANK[2]}: 99): color(from var(${MIX_COLOR_BANK[0]}) srgb-linear calc(clamp(0, sign(b - 1.8326) + 1, 1) * clamp(0, sign(2.1817 - b), 1)) 0 0 / 1); else: ${outside}); }\n  .palette-step, .hct { ${MIX_NUM_BANK[5]}: if(style(${MIX_NUM_BANK[2]}: 99): calc(var(${MIX_NUM_BANK[2]}) - var(${MIX_NUM_BANK[3]})); else: var(${MIX_NUM_BANK[2]})); }\n}`,
    `${NOT_IF_SUPPORTS} {\n  :where(:has(> .palette-step)) { --gamut--mt-yf: ${parentYf}; }\n  .palette-step { --gamut--ps-yl: 0; }\n  @container style(--gamut--mt-yf: color(srgb-linear 1 0 0)) { .palette-step { --gamut--ps-yl: 1; } }\n}`,
    unaryPaletteRule(),
    `@container style(--gamut-palette-from) and style(--gamut-palette-to) {\n  .palette-step { --gamut--range-t: clamp(0, var(--gamut-step, calc((sibling-index() - 1) / max(1, sibling-count() - 1))), 1); --gamut-out: oklab(from color-mix(in oklab, ${rangeA}, ${rangeB}) l a b / 1); }\n}`,
    `${NOT_FIREFOX_SUPPORTS} {\n  .palette-step.current { animation: gamut-current-in 1s linear paused; --gamut--ps-sd: var(--gamut--res); }\n  :where(.palette-step.current) { color: inherit; }\n}`,
    `@keyframes gamut-current-in { from { ${resVar}: var(--gamut-in, oklch(var(--gamut-l, .5) var(--gamut-c, 0) var(--gamut-h, 0))); --gamut--rb-o: currentcolor; } to { ${resVar}: oklch(0 0 0); --gamut--rb-o: currentcolor; } }`,
  ];
}

// ---------------------------------------------------------------------------
// Exact Bundle Export Contract
// ---------------------------------------------------------------------------

export function buildMixDags({ matrixChannels = false } = {}) {
  const map = new Map();

  // 1. fit-gradient
  map.set('fit-gradient', {
    dag: buildFitGradientDag(),
    classDag: buildFitGradientDag({ forClass: true }),
    scheduleOpts: { strictSymbolic: false, strictIntervals: false, maxBarriers: 15 },
    clsOpts: {
      selector: '.fit-gradient',
      prefix: '--gamut--fg-',
      extraRegisters: [
        { name: '--gamut--fg-tgt', syntax: 'srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb', inherits: false, initial: 'srgb' },
        ...Array.from({ length: GRAD_STOPS }, (_, k) => ({ name: `--gamut--q${k}`, syntax: '<color> | <number>', inherits: false, initial: String(k / (GRAD_STOPS - 1)) })),
      ],
      extraRules: buildFitGradientExtraRules(),
    },
    fnOpts: {
      fnName: '--gamut-fit-gradient',
      args: ['--gamut-gradient-from', '--gamut-gradient-to', '--gamut-gradient-hue: shorter', '--_t: var(--gamut-target, srgb)'],
      returnType: 'type(*)',
      fallback: 'var(--gamut-gradient-from), var(--gamut-gradient-to)',
    },
  });

  // 2. color-mix (+ .mix-paint)
  const mixDag = buildColorMixDag();
  const paintDag = buildPaintDag();
  map.set('color-mix', {
    dag: mixDag,
    paintDag,
    scheduleOpts: { strictSymbolic: false, strictIntervals: false, maxBarriers: 8 },
    clsOpts: {
      selector: '.color-mix',
      prefix: '--gamut--mx-',
      publicRegisters: [PUBLIC_OUT],
      extraRegisters: [
        { name: '--gamut--mx-g', syntax: '<percentage>', inherits: false, initial: '0%' },
      ],
      extraRules: [
        `.color-mix { --gamut--mx-g: ${mixGateExprCss()}; }`,
      ],
    },
    fnOpts: {
      fnName: '--gamut-color-mix',
      args: ['--gamut-space', ...Array.from({ length: MIX_COUNT }, (_, i) => [`--gamut-${i + 1}`, `--gamut-pct-${i + 1} none`]).flat()],
      returnType: '<color>',
      fallback: 'transparent',
    },
  });

  // 3. color-interpolate
  map.set('color-interpolate', {
    dag: buildColorInterpolateDag(),
    scheduleOpts: { strictSymbolic: true, strictIntervals: true, maxBarriers: 8 },
    clsOpts: {
      selector: '.color-interpolate',
      prefix: '--gamut--sc-',
      publicRegisters: [PUBLIC_OUT],
      extraRegisters: [
        { name: '--gamut--mx-g', syntax: '<percentage>', inherits: false, initial: '0%' },
      ],
      extraRules: [
        `.color-interpolate { --gamut--mx-g: ${scaleGateExprCss()}; }`,
        `@supports not (color: color-mix(in oklab, red, blue calc(clamp(0, 0.3 + sign(0.5), 1) * 100%))) { .color-interpolate { --gamut-out: var(--gamut-1, #808080); } }`,
      ],
    },
    fnOpts: {
      fnName: '--gamut-color-interpolate',
      args: ['--gamut-space', '--gamut-t', ...Array.from({ length: SCALE_STOPS }, (_, i) => [`--gamut-${i + 1}`, `--gamut-at-${i + 1} none`]).flat()],
      returnType: '<color>',
      fallback: 'transparent',
    },
  });

  // 4. color-layers
  map.set('color-layers', {
    dag: buildColorLayersDag('normal'),
    scheduleOpts: { strictSymbolic: true, strictIntervals: true, maxBarriers: 8 },
    clsOpts: {
      selector: '.color-layers',
      prefix: '--gamut--ly-',
      publicRegisters: [PUBLIC_OUT],
      extraRules: buildLayersModifierRules(),
    },
    fnOpts: {
      fnName: '--gamut-color-layers',
      args: Array.from({ length: LAYERS }, (_, i) => `--gamut-${i + 1}`),
      returnType: '<color>',
      fallback: 'transparent',
    },
  });

  // 5. palette-step
  map.set('palette-step', {
    dag: buildPaletteStepDag({ matrixChannels }),
    scheduleOpts: { strictSymbolic: false, strictIntervals: false, maxBarriers: 13 },
    clsOpts: {
      selector: '.palette-step',
      hueRegister: { name: '--gamut--res', source: SEED, opaqueFallback: true },
      prefix: '--gamut--ph-',
      contentAddress: '--gamut--ph-',
      publicRegisters: [PUBLIC_OUT],
      extraRegisters: [
        { name: '--gamut--mt-yf', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' },
        { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' },
      ],
      extraRules: buildPaletteStepExtraRules(),
    },
    fnOpts: {
      fnName: '--gamut-palette-step',
      args: ['--gamut-in', '--gamut-chroma-scale', '--gamut-step none', '--gamut-tone none'],
      returnType: '<color>',
      fallback: 'var(--gamut-in)',
    },
  });

  // 6. hct
  map.set('hct', {
    dag: buildHctDag({ matrixChannels }),
    scheduleOpts: { strictSymbolic: true, strictIntervals: false, maxBarriers: 12 },
    clsOpts: {
      selector: '.hct',
      prefix: '--gamut--ph-',
      contentAddress: '--gamut--ph-',
      publicRegisters: [PUBLIC_OUT],
      extraRegisters: [
        { name: MIX_COLOR_BANK[6], syntax: '<color>', inherits: false, initial: 'transparent' },
      ],
      extraRules: matrixChannels ? hctMatrixChannelRules('.hct') : buildHctTargetContainerRules('.hct'),
    },
    fnOpts: {
      fnName: '--gamut-hct',
      args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none'],
      returnType: '<color>',
      fallback: 'transparent',
    },
  });

  return map;
}

function dedupProperties(css) {
  const seen = new Set();
  return css.replace(/^@property\s+(--[\w-]+)\s*\{[^}]*\}\n?/gm, (m, name) => (seen.has(name) ? '' : (seen.add(name), m)));
}

function parseRuleDecls(body) {
  const decls = new Map();
  for (const part of body.split(/;\s+/)) {
    const t = part.replace(/;\s*$/, '').trim();
    if (!t) continue;
    const colon = t.indexOf(':');
    decls.set(t.slice(0, colon).trim(), t.slice(colon + 1).trim());
  }
  return decls;
}

function formatRuleDecls(decls) {
  return [...decls.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}: ${v};`)
    .join(' ');
}

function patchRuleDecls(css, selector, fn) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(${esc} \\{ )([\\s\\S]+?)( \\})$`, 'm');
  const m = re.exec(css);
  if (!m) return css;
  const decls = parseRuleDecls(m[2]);
  fn(decls);
  return css.replace(re, `${m[1]}${formatRuleDecls(decls)}${m[3]}`);
}

// Collapse `--gamut--mx-p<k>: max(0, var(--gamut--mx-uN))` aliases in `.color-mix` by renaming
// `--gamut--mx-uN` -> `--gamut--mx-p<k>` directly, rewrite each pinned stage `--gamut--ly-r<1..5>`
// (`k = 2..6`) into the uniform IACVT short-circuit form, and add a zero-duplication Chrome/WebKit
// `if()` fast-path for 2-color default mixes (skipping all 15 registered percentage/guard/stage ops).
function optimizeColorMixClassCss(css) {
  const re = /--gamut--mx-p([1-6]): max\(0, var\((--gamut--mx-u\d+)\)\);\s*/g;
  const rename = new Map();
  let out = css.replace(re, (_, k, uVar) => {
    rename.set(uVar, `--gamut--mx-p${k}`);
    return '';
  });
  for (const [oldV, newV] of rename) {
    out = out.replace(new RegExp(`${oldV}(?![\\w-])`, 'g'), newV);
  }
  const oddFb = new Map();
  out = out.replace(
    /(--gamut--mx-u\d+):\s*(color-mix\(in var\(--gamut-space, oklab\),\s*(var\(--gamut--ly-r[12]\)),\s*var\((--gamut-[35]),\s*\3\)\s*[^;]+\));/g,
    (_, uVar, expr, prev, gVar) => {
      oddFb.set(uVar, prev);
      return `${uVar}: ${expr.replace(`var(${gVar}, ${prev})`, `var(${gVar})`)};`;
    },
  );
  for (const [uVar, prev] of oddFb) {
    out = out.replace(new RegExp(`var\\(${uVar}\\)`, 'g'), `var(${uVar}, ${prev})`);
  }
  const stageRe = /(--gamut--ly-r([23])):\s*(color-mix\(in var\(--gamut-space, oklab\),\s*(var\(--gamut--mx-u\d+, var\(--gamut--ly-r[12]\)\)),\s*var\((--gamut-([46])),\s*\4\)\s*[^;]+\));/g;
  out = out.replace(stageRe, (_, reg, _j, expr, prev, gVar, k) => {
    const scExpr = expr.replace(`var(${gVar}, ${prev})`, `var(${gVar})`);
    return `--gamut--mx-m${k}: ${scExpr}; ${reg}: var(--gamut--mx-m${k}, ${prev});`;
  });
  out = out.replace(
    /calc\(min\(1, round\((.+?), 0?\.001\) \/ 100\)(?: \* 1)? \* 100%\)/,
    'calc(min(100, round($1, .001)) * 1%)',
  );
  out = out.replace(
    /(--gamut-out: color-mix\(in var\(--gamut-space, oklab\), [^\n;]+?, color-mix\(in var\(--gamut-space, oklab\), [^\n;]+? 100%, var\(--gamut-1, transparent\) 0%\)) (?:0%|calc\(0 \* 100%\))\)/,
    '$1 var(--gamut--mx-g))',
  );
  // Zero-duplication Chrome/WebKit 2-color default fast-path: wraps base decls in `var(--gamut--mx-z*, <orig>)`.
  out = patchRuleDecls(out, '.color-mix', (decls) => {
    for (const k of [MIX_NUM_BANK[0], MIX_NUM_BANK[1], MIX_NUM_BANK[2], MIX_NUM_BANK[3], '--gamut--mx-p3', '--gamut--mx-p4', '--gamut--mx-p5', '--gamut--mx-p6']) {
      if (decls.has(k)) decls.set(k, `var(--gamut--mx-z0, ${decls.get(k)})`);
    }
    for (const k of [MIX_NUM_BANK[4], '--gamut--mx-p1', '--gamut--mx-p2']) {
      if (decls.has(k)) decls.set(k, `var(--gamut--mx-z5, ${decls.get(k)})`);
    }
    if (decls.has(MIX_COLOR_BANK[0])) decls.set(MIX_COLOR_BANK[0], `var(--gamut--mx-zt, ${decls.get(MIX_COLOR_BANK[0])})`);
    if (decls.has('--gamut-out')) decls.set('--gamut-out', `var(--gamut--mx-fo, ${decls.get('--gamut-out')})`);
  });
  out = out.replace(
    /\.color-mix \{ --gamut--mx-g: ([^;]+); \}/,
    '.color-mix { --gamut--mx-g: var(--gamut--mx-zg, $1); }',
  );
  const f2Cond = '((not style(--gamut-count)) or style(--gamut-count: 2)) and (not style(--gamut-pct-1)) and (not style(--gamut-pct-2)) and (not style(--gamut-3)) and (not style(--gamut-4)) and (not style(--gamut-5)) and (not style(--gamut-6))';
  const fastRules = [
    `${IF_SUPPORTS} {`,
    `  .color-mix { --gamut--mx-z0: if(${f2Cond}: 0; else: initial); --gamut--mx-z5: if(style(--gamut--mx-z0): 50; else: initial); --gamut--mx-zg: if(style(--gamut--mx-z0): 0%; else: initial); }`,
    `  .color-mix:not(.mix-paint) { --gamut--mx-fo: if(style(--gamut--mx-z0): color-mix(in var(--gamut-space, oklab), var(--gamut-1, transparent), var(--gamut-2, var(--gamut-1, transparent))); else: initial); --gamut--mx-zt: if(style(--gamut--mx-z0): transparent; else: initial); }`,
    `}`,
  ].join('\n');
  return `${out}\n${fastRules}`;
}

function splitTopLevelColorMixArgs(expr) {
  const prefix = 'color-mix(in srgb-linear, ';
  if (!expr.startsWith(prefix) || !expr.endsWith(')')) return null;
  const inner = expr.slice(prefix.length, -1);
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(inner.slice(start).trim());
  return parts;
}

function flattenBinaryPaintSum(expr) {
  const parts = splitTopLevelColorMixArgs(expr);
  if (!parts || parts.length !== 2) return [expr.replace(/\s+11\.1111%$/, '')];
  return [
    ...flattenBinaryPaintSum(parts[0]),
    ...flattenBinaryPaintSum(parts[1].replace(/\s+11\.1111%$/, '')),
  ];
}

// Share six concentration expressions and six groups of reflectance channels.
// Keep the optional four pigments in unregistered declarations so an
// absent input can invalidate each group before its color is evaluated.
// Adds cross-engine concentration tail-skip, WebKit/Firefox 9-arg `color-mix()` rgbOut collapse,
// and Chrome/WebKit 2-pigment default fast-path (skipping 7 outer 33.333% mixes + blank + gate).
function protectPaintConcMacros(css) {
  const unreg = new Set();
  for (const dm of css.matchAll(/(--gamut--pt-u\d+):\s*([^;]+);/g)) {
    if (dm[2].includes('--gamut--mx-p')) unreg.add(dm[1]);
  }
  let out = css.replaceAll('calc(min(1, 1) * 100%)', '100%');
  for (const nm of unreg) {
    out = out.replace(new RegExp(`var\\(${nm}\\)`, 'g'), `var(${nm}, 0)`);
  }
  // If any tail pigment is present, fill a missing third slot with
  // transparent black. If all four are absent the substitution fails.
  const terms = [
    '--gamut--pt-third: var(--gamut-3, color(from var(--gamut-4, var(--gamut-5, var(--gamut-6))) srgb-linear 0 0 0 / 0));',
  ];
  // An absent slot used to run black through every band. Its luminance
  // and reflectance are both 1e-16, so K = .05 * p² in every lane.
  // Average the four contributions once. The percentage gate rejects p > 100.
  const blank = [3, 4, 5, 6].map(i => `var(--gamut--mx-p${i})`);
  terms.push('--gamut--pt-blank: color(from color(srgb-linear calc(.0125 * pow(hypot(' + blank.join(', ') + '), 2)) 0 0) srgb-linear r r r);');
  terms.push('--gamut--pt-cblank: color(srgb-linear calc(2.5e-18 * pow(hypot(' + blank.join(', ') + '), 2)) 0 0 / 1);');
  out = out.replace(/(%, )(color-mix\(in srgb-linear, color-mix\(in srgb-linear, color\(from color\(from var\(--gamut-3, transparent\)[^;]+)\);/g, (_m, weight, four) => {
    const key = '--gamut--pt-w' + terms.length;
    terms.push(key + ': ' + four.replace('var(--gamut-3, transparent)', 'var(--gamut--pt-third)') + ';');
    return weight + 'var(' + key + ', var(--gamut--pt-blank)));';
  });
  if (terms.length !== 3 + paintData.A[0].length / 3) throw Error('Missing optional pigment vectors');
  // Cross-engine IACVT tail-skip for concentration (`MIX_COLOR_BANK[6]` = `--gamut--ly-a3`)
  out = out.replace(
    /(%, )(color-mix\(in srgb-linear, color-mix\(in srgb-linear, color\(from var\(--gamut-3, transparent\)[^;]+)\);/,
    (_m, weight, four) => {
      terms.push('--gamut--pt-c4: ' + four.replace('var(--gamut-3, transparent)', 'var(--gamut--pt-third)') + ';');
      return weight + 'var(--gamut--pt-c4, var(--gamut--pt-cblank)));';
    },
  );
  out = out.replace('.color-mix.mix-paint {', rule => rule + ' ' + terms.join(' '));

  // Factor the 9 wavelength-pair leaves into `--gamut--pt-q0..8` so Chrome's binary tree and WebKit/Firefox's
  // single 9-arg `color-mix()` share them with zero raw-CSS duplication.
  let nargRule = '';
  const mPaint = /^\.color-mix\.mix-paint \{ ([\s\S]+?) \}$/m.exec(out);
  if (mPaint) {
    const decls = parseRuleDecls(mPaint[1]);
    const outExpr = decls.get('--gamut-out');
    const marker = 'color-mix(in srgb-linear, color(from ';
    if (outExpr && outExpr.startsWith(marker)) {
      const rgbStart = marker.length;
      let d = 0, rgbEnd = -1;
      for (let i = rgbStart; i < outExpr.length; i++) {
        if (outExpr[i] === '(') d++;
        else if (outExpr[i] === ')' && --d === 0) { rgbEnd = i; break; }
      }
      if (rgbEnd > rgbStart) {
        const rgbOutExpr = outExpr.slice(rgbStart, rgbEnd + 1);
        const qs9 = flattenBinaryPaintSum(rgbOutExpr);
        if (qs9.length === 9) {
          let binTree = rgbOutExpr;
          const qRefs = [];
          for (let i = 0; i < 9; i++) {
            const qName = `--gamut--pt-q${i}`;
            // Strip outer `color(...)` and use `, 0` fallback so `shipSheet` neither inlines nor promotes to `@property`.
            const qInner = qs9[i].startsWith('color(') && qs9[i].endsWith(')') ? qs9[i].slice('color('.length, -1) : null;
            if (!qInner) { qRefs.length = 0; break; }
            decls.set(qName, qInner);
            const ref = `color(var(${qName}, 0))`;
            qRefs.push(ref);
            binTree = binTree.replace(qs9[i], ref);
          }
          if (qRefs.length === 9) {
            decls.set('--gamut-out', outExpr.slice(0, rgbStart) + binTree + outExpr.slice(rgbEnd + 1));
            out = out.replace(mPaint[0], `.color-mix.mix-paint { ${formatRuleDecls(decls)} }`);
            const nargOut = outExpr.slice(0, rgbStart) + `color-mix(in srgb-linear, ${qRefs.join(', ')})` + outExpr.slice(rgbEnd + 1);
            nargRule = `@supports (color: color-mix(in srgb, red, red, red)) {\n  .color-mix.mix-paint { --gamut-out: ${nargOut}; }\n}`;
          }
        }
      }
    }
  }
  return nargRule ? `${out}\n${nargRule}` : out;
}

// Keep numeric `max(...)` stop-position chain vars in `.color-interpolate` from being inlined 6x each
// by `shipSheet`, and add a zero-duplication Chrome/WebKit 2-stop `if()` fast-path (skipping 31 of 32
// color-mix() ops and all 12 chained max() macros on standard 2-stop scales).
function protectScaleChainMacros(css) {
  const unreg = new Set();
  for (const dm of css.matchAll(/(--gamut--sc-u\d+):\s*([^;]+);/g)) {
    if (dm[2].trim().startsWith('max(')) unreg.add(dm[1]);
  }
  let out = css.replaceAll('calc(min(1, 1) * 100%)', '100%');
  for (const nm of unreg) {
    out = out.replace(new RegExp(`var\\(${nm}\\)`, 'g'), `var(${nm}, 0)`);
  }
  out = patchRuleDecls(out, '.color-interpolate', (decls) => {
    if (decls.has(MIX_NUM_BANK[0])) decls.set(MIX_NUM_BANK[0], `var(--gamut--sc-z2, ${decls.get(MIX_NUM_BANK[0])})`);
    for (const k of [MIX_NUM_BANK[1], MIX_NUM_BANK[2], MIX_NUM_BANK[3]]) {
      if (decls.has(k)) decls.set(k, `var(--gamut--sc-z0, ${decls.get(k)})`);
    }
    if (decls.has(MIX_COLOR_BANK[0])) decls.set(MIX_COLOR_BANK[0], `var(--gamut--sc-f1, ${decls.get(MIX_COLOR_BANK[0])})`);
    for (const k of [MIX_COLOR_BANK[1], MIX_COLOR_BANK[2], MIX_COLOR_BANK[3]]) {
      if (decls.has(k)) decls.set(k, `var(--gamut--sc-zt, ${decls.get(k)})`);
    }
    if (decls.has('--gamut-out')) decls.set('--gamut-out', `var(--gamut--sc-fo, ${decls.get('--gamut-out')})`);
  });
  out = out.replace(
    /\.color-interpolate \{ --gamut--mx-g: ([^;]+); \}/,
    '.color-interpolate { --gamut--mx-g: var(--gamut--sc-zg, $1); }',
  );
  const f2Cond = '((not style(--gamut-stops)) or style(--gamut-stops: 2)) and style(--gamut-at-1) and style(--gamut-at-2) and (not style(--gamut-to-1)) and (not style(--gamut-to-2))';
  const fastMix2 = 'color-mix(in var(--gamut-space, oklab), color-mix(in var(--gamut-space, oklab), var(--gamut-1, #808080), var(--gamut-1, #808080) 0%), var(--gamut-2, var(--gamut-1, #808080)) calc(clamp(0, (var(--gamut-t, 0) - var(--gamut-at-1)) / max(1e-30, max(var(--gamut-at-1), var(--gamut-at-2)) - var(--gamut-at-1)) + 1 - sign(max(var(--gamut-at-1), var(--gamut-at-2)) - var(--gamut-at-1)), 1) * 100%))';
  const fastOut2 = `color-mix(in var(--gamut-space, oklab), var(${MIX_COLOR_BANK[0]}) 100%, ${NONE_SRGB} 0%)`;
  const fastRule = [
    `${IF_SUPPORTS} {`,
    `  .color-interpolate { --gamut--sc-f1: if(style(--gamut--sc-zt): ${fastMix2}; else: initial); --gamut--sc-fo: if(style(--gamut--sc-zt): ${fastOut2}; else: initial); --gamut--sc-z0: if(style(--gamut--sc-zt): 0; else: initial); --gamut--sc-z2: if(style(--gamut--sc-zt): 2; else: initial); --gamut--sc-zg: if(style(--gamut--sc-zt): 0%; else: initial); --gamut--sc-zt: if(${f2Cond}: transparent; else: initial); }`,
    `}`,
  ].join('\n');
  // Splice before `@supports not (color: color-mix(...))` fallback so old browsers still get the fallback.
  const fbAnchor = '@supports not (color: color-mix(';
  const idx = out.indexOf(fbAnchor);
  return idx >= 0 ? `${out.slice(0, idx)}${fastRule}\n${out.slice(idx)}` : `${out}\n${fastRule}`;
}

// Cross-engine IACVT tail-skip for layers 5..6 (`r5`, `a4`) + zero-duplication Chrome/WebKit `if()`
// 2-layer normal fast-path (skipping 6 of 8 registered `<color>` barriers while keeping `r2` pinned for FL5).
function optimizeColorLayersClassCss(css) {
  const allModes = [...Object.keys(SEPARABLE_BLEND_CSS), ...NONSEP_MODES];
  let out = patchRuleDecls(css, '.color-layers', (decls) => {
    // Cross-engine IACVT skip on `r5` (when `--gamut-6` unset -> `zero(L5)`, when both unset -> `transparent`)
    // and `a4` (when `--gamut-5` and `--gamut-6` unset -> `alpha(L4)`, when `--gamut-4..6` unset -> `transparent`).
    const r5 = decls.get('--gamut--ly-r5');
    if (r5 && r5.includes('var(--gamut-6, transparent)')) {
      decls.set('--gamut--ly-r5f', r5.replaceAll('var(--gamut-6, transparent)', 'var(--gamut-6)'));
      decls.set('--gamut--ly-r5s', 'color(from var(--gamut-5) srgb calc(r + 0) calc(g + 0) calc(b + 0) / calc(alpha + 0))');
      decls.set('--gamut--ly-r5', 'var(--gamut--ly-zt, var(--gamut--ly-r5f, var(--gamut--ly-r5s, transparent)))');
    }
    for (const k of ['--gamut--ly-r3', '--gamut--ly-r4', '--gamut--ly-a2', '--gamut--ly-a3', '--gamut--ly-a4']) {
      if (decls.has(k)) decls.set(k, `var(--gamut--ly-zt, ${decls.get(k)})`);
    }
    if (decls.has('--gamut--ly-r2')) decls.set('--gamut--ly-r2', `var(--gamut--ly-q2, ${decls.get('--gamut--ly-r2')})`);
    if (decls.has('--gamut--ly-r1')) decls.set('--gamut--ly-r1', `var(--gamut--ly-q1, ${decls.get('--gamut--ly-r1')})`);
  });
  const z1 = 'color(from var(--gamut-1, transparent) srgb calc(r + 0) calc(g + 0) calc(b + 0) / calc(alpha + 0))';
  const z2 = 'color(from var(--gamut-2, transparent) srgb calc(r + 0) calc(g + 0) calc(b + 0) / calc(alpha + 0))';
  const a12 = 'color-mix(in srgb, color(from var(--gamut-1, transparent) srgb calc(alpha + 0) none none / 1), color(from var(--gamut--ly-r2) srgb none calc(alpha + 0) none / 1))';
  const r1Fast = `color(from color-mix(in srgb, ${z1}, color-mix(in srgb, color(from var(--gamut--ly-r2) srgb r g b / none), color(from ${a12} srgb none none none / calc(g * (1 - r))))) srgb r g b / calc(alpha * 2))`;
  const fastRule = [
    `${IF_SUPPORTS} {`,
    `  .color-layers { --gamut--ly-q1: if(style(--gamut--ly-zt): ${r1Fast}; else: initial); --gamut--ly-q2: if(style(--gamut--ly-zt): ${z2}; else: initial); --gamut--ly-zt: if((not style(--gamut-3)) and (not style(--gamut-4)) and (not style(--gamut-5)) and (not style(--gamut-6)): transparent; else: initial); }`,
    `  .color-layers:is(${allModes.map((m) => `.blend-${m}`).join(', ')}) { --gamut--ly-zt: initial; }`,
    `}`,
  ].join('\n');
  return `${out}\n${fastRule}`;
}

// Hoist ONLY repeated dynamic-space `var(--gamut--fg-tgt) <chs><al>` bodies in `.fit-gradient`
// (which `lower-class.mjs` skips because `typeof n.space === 'number'`), letting `shipSheet` fold tiny
// single-use sub-macros cleanly without bloating the Brotli symbol table.
function hoistFitGradientTgtMacros(css) {
  const ruleRe = /^(\.fit-gradient \{ )([\s\S]+?)( \})$/m;
  const m = ruleRe.exec(css);
  if (!m) return css;
  let body = m[2];
  const macros = [];

  // 1b. Hoist repeated `in oklch, var(--gamut-gradient-from, black), var(--gamut-gradient-to, white)` (9 uses)
  //     and `in srgb, ...` (9 uses), matching 0.1.5's `--gamut--fg-sm` / `--gamut--fg-sa`.
  const smLit = 'in oklch, var(--gamut-gradient-from, black), var(--gamut-gradient-to, white)';
  if (body.split(smLit).length - 1 >= 4) {
    body = body.replaceAll(smLit, 'var(--gamut--fg-sm, 0)');
    macros.push({ name: '--gamut--fg-sm', expr: smLit });
  }
  const saLit = 'in srgb, var(--gamut-gradient-from, black), var(--gamut-gradient-to, white)';
  if (body.split(saLit).length - 1 >= 4) {
    body = body.replaceAll(saLit, 'var(--gamut--fg-sa, 0)');
    macros.push({ name: '--gamut--fg-sa', expr: saLit });
  }

  // 1c. Hoist ONLY the 3 big high-fan-out `oklab` channel tuples (`atLab0` 63x, `sc` 18x, `n` 18x)
  //     and `capL capC` (9x) without creating nested micro-wrappers.
  const rmDefs = new Map();
  for (const dm of body.matchAll(/(--gamut--fg-(?:rm|u)\d+):\s*([^;]+);/g)) {
    rmDefs.set(dm[1], dm[2].trim());
  }
  const inlineSub = (s) => s.replace(/var\((--gamut--fg-u\d+)\)/g, (m0, k) => rmDefs.get(k) ?? m0);
  // Protect `atLab0` (`calc(2 * alpha * l)` — also absorb `/ calc(2 * alpha - 1)` into the macro!),
  // `sc` (`calc(l / (256 * alpha))`), and `n` (`calc((1 - l) / 256)` — absorb `/ 1` too!).
  for (const [rmName, rmExpr] of rmDefs) {
    if (!rmName.startsWith('--gamut--fg-rm')) continue;
    const flat = inlineSub(rmExpr);
    if (flat.startsWith('calc(2 * alpha * l)')) {
      body = body.replace(`${rmName}: ${rmExpr};`, `${rmName}: ${rmExpr} / calc(2 * alpha - 1);`);
      body = body.replace(new RegExp(`var\\(${rmName}\\) / calc\\(2 \\* alpha - 1\\)`, 'g'), `var(${rmName}, 0)`);
    } else if (flat.startsWith('calc(l / (256 * alpha))')) {
      body = body.replace(new RegExp(`var\\(${rmName}\\)`, 'g'), `var(${rmName}, 0)`);
    } else if (flat.startsWith('calc((1 - l) / 256)')) {
      body = body.replace(`${rmName}: ${rmExpr};`, `${rmName}: ${rmExpr} / 1;`);
      body = body.replace(new RegExp(`var\\(${rmName}\\) / 1`, 'g'), `var(${rmName}, 0)`);
    }
  }
  // 2. Scan all `var(--gamut--fg-tgt) ...)` channel+alpha tails up to the closing `)` of `color(from ...)`.
  const counts = new Map();
  const needle = 'var(--gamut--fg-tgt) ';
  let pos = 0;
  while ((pos = body.indexOf(needle, pos)) !== -1) {
    let depth = 0;
    let i = pos + needle.length;
    for (; i < body.length; i++) {
      const ch = body[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (depth === 0) break;
        depth--;
      }
    }
    const tail = body.slice(pos, i);
    if (tail.length >= 28 && !tail.includes('color(from') && !tail.includes('oklab(from') && !tail.includes('color-mix(')) {
      counts.set(tail, (counts.get(tail) ?? 0) + 1);
    }
    pos = i;
  }

  let idx = 0;
  for (const [tail, cnt] of [...counts.entries()].sort((a, b) => b[0].length - a[0].length)) {
    if (cnt < 4) continue;
    const nm = `--gamut--fg-tm${idx++}`;
    body = body.replaceAll(tail, `var(${nm}, 0)`);
    macros.push({ name: nm, expr: tail });
  }

  if (!macros.length) return css;

  // Merge new macro declarations in canonical lexicographic order.
  const decls = [];
  for (const part of body.split(/;\s+/)) {
    const t = part.replace(/;\s*$/, '').trim();
    if (!t) continue;
    const colon = t.indexOf(':');
    decls.push({ name: t.slice(0, colon).trim(), expr: t.slice(colon + 1).trim() });
  }
  decls.push(...macros);
  decls.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const rebuilt = `${m[1]}${decls.map((d) => `${d.name}: ${d.expr};`).join(' ')}${m[3]}`;
  return patchFitGradientIfFastCss(css.replace(ruleRe, rebuilt));
}

// Rebuild only the first trial on Safari. Keep the source axis through
// the same three steps, then put the boundary back in the usual alpha
// encoding so both distance probes and the secant stay shared.
function safariGradientCss() {
  const target = 'var(--gamut--fg-tgt)', inside = 'var(--gamut--fg-in)';
  const last = +(ROOM_SCALE * FIT_GRADIENT_V_STEPS.at(-1)).toPrecision(8);
  const offset = +(ROOM_SCALE * FIT_GRADIENT_PROBE).toPrecision(8);
  const trials = Array.from({ length: GRAD_STOPS }, (_, k) => {
    const src = `var(--gamut--fg-v${k})`;
    const seed = `oklch(from ${src} l max(.021, min(.23, c * .5, l, 2.5 - 2.5 * l)) h)`;
    let trial = `oklch(from ${seed} l c h / calc(c / 2))`;
    for (const width of FIT_GRADIENT_V_STEPS.slice(0, -1)) {
      trial = chromaStep(trial, `oklch(from ${src} l none h / none)`, target, inside, width);
    }
    const bound = `oklch(from color(from ${trial} ${target} 0 0 0 / calc(alpha * ${2 * ROOM_SCALE} + ${inside} * ${last} + ${offset})) none none none)`;
    return `--gamut--fg-p${k}: oklch(from color-mix(in oklch, ${src}, ${bound}) l calc(c - max(0, ${1 / ROOM_SCALE} - ${2 / ROOM_SCALE} * alpha)) h);`;
  });
  return `@supports ${WEBKIT_WITHOUT_IF} {
  .fit-gradient { --gamut--fg-in: ${INSIDE_RGB}; ${trials.join(' ')} }
}`;
}

// Chrome 159 / WebKit 27.2 zero-register `if()` fast paths for `.fit-gradient`:
// 1. Direct `if(style(--gamut-gradient-hue: ...))` space token (`--gamut--fg-hi`) replaces the 2-quarter-mix
//    hue-direction detector (`g0/g1/g2`, -5 color-mix) and 7 interior hue-shift mixes (`v1..v7`, -7 color-mix, -14 oklch).
// 2. Per-stop `--gamut--fg-sk0..8` (`if(style(--gamut--fg-pass<k>): transparent; else: initial)`) wraps base
//    `p0..8`, `n0..8`, and `:not(.gradient-ease)` `q0..8` with zero solver duplication, aborting boundary search,
//    `de1`, `probe`, `de2`, and secant on every in-gamut / ΔE_OK <= 0.02 stop (4/9 census, 9/9 interior).
// 3. Reuses freed `--gamut--fg-gp` register for opaque `from`/`to` detection, skipping all 9 `alphaMix` + 9 `fa` +
//    9 `mix(fc, fa)` + 9 `2*alpha - 1` ops (-18 color-mix, -18 color(from)) on opaque gradients.
// Placed BEFORE `@container style(--gamut-gradient-interpolation)` so native-interpolation overrides still win.
function patchFitGradientIfFastCss(css) {
  const mBase = /^\.fit-gradient \{ ([\s\S]+?) \}$/m.exec(css);
  if (!mBase) return css;
  const baseDecls = new Map();
  for (const part of mBase[1].split(/;\s+/)) {
    const t = part.replace(/;\s*$/, '').trim();
    if (!t) continue;
    const colon = t.indexOf(':');
    baseDecls.set(t.slice(0, colon).trim(), t.slice(colon + 1).trim());
  }
  const origStops = baseDecls.get('--gamut-gradient-stops');
  const v0Expr = baseDecls.get('--gamut--fg-v0');
  if (!origStops || !v0Expr) return css;

  // Find hoisted `--gamut--fg-tm*` macro for clipped target (`/ none`).
  let clipTm = null;
  for (const [k, v] of baseDecls) {
    if (k.startsWith('--gamut--fg-tm') && v.includes('clamp(0, r, 1)') && v.endsWith('/ none')) {
      clipTm = k;
      break;
    }
  }
  if (!clipTm) throw new Error('patchFitGradientIfFastCss: missing clipped target macro');
  const clipBody = baseDecls.get(clipTm).replace(/\/ none$/, '/ 1');

  // Extract the 9 `<fit_k>` stop expressions and factor each into `--gamut--fg-f<k>`.
  const fitExprs = [];
  const opaqueStops = [];
  const fitMarker = 'color-mix(in var(--gamut--fg-tgt), color(from ';
  const endNeedle = ` var(${clipTm}, 0))`;
  let pos = 0;
  let factoredOrigStops = origStops;
  while ((pos = origStops.indexOf(fitMarker, pos)) !== -1) {
    const fcStart = pos + 'color-mix(in var(--gamut--fg-tgt), '.length;
    let d = 0, fcEnd = -1;
    for (let i = fcStart; i < origStops.length; i++) {
      if (origStops[i] === '(') d++;
      else if (origStops[i] === ')' && --d === 0) { fcEnd = i; break; }
    }
    if (fcEnd < 0) throw new Error('patchFitGradientIfFastCss: unclosed fc color()');
    const fcExpr = origStops.slice(fcStart, fcEnd + 1);
    if (!fcExpr.endsWith(endNeedle)) throw new Error(`patchFitGradientIfFastCss: unexpected fc tail: ${fcExpr.slice(-40)}`);
    const fitExpr = fcExpr.slice('color(from '.length, -endNeedle.length);
    const fName = `--gamut--fg-f${fitExprs.length}`;
    fitExprs.push({ name: fName, expr: fitExpr });
    opaqueStops.push(`color(from var(${fName}) var(--gamut--fg-c1, 0))`);
    pos = fcEnd + 1;
  }
  if (opaqueStops.length !== GRAD_STOPS) {
    throw new Error(`patchFitGradientIfFastCss: expected ${GRAD_STOPS} stops, got ${opaqueStops.length}`);
  }
  for (const { name, expr } of fitExprs) {
    factoredOrigStops = factoredOrigStops.replace(expr, `var(${name})`);
  }

  // Split `factoredOrigStops` at top-level commas into 9 individual stop strings so we can wrap them in 2 chunks.
  const origStopList = [];
  {
    let d = 0, st = 0;
    for (let i = 0; i < factoredOrigStops.length; i++) {
      const ch = factoredOrigStops[i];
      if (ch === '(') d++;
      else if (ch === ')') d--;
      else if (ch === ',' && d === 0) {
        origStopList.push(factoredOrigStops.slice(st, i).trim());
        st = i + 1;
      }
    }
    origStopList.push(factoredOrigStops.slice(st).trim());
  }
  if (origStopList.length !== GRAD_STOPS) {
    throw new Error(`patchFitGradientIfFastCss: expected ${GRAD_STOPS} orig stops, got ${origStopList.length}`);
  }

  // Extract ` round(l, 1e-6) ... / <srcAlpha>)` tail from `--gamut--fg-v0` so v1..v7 match bit-for-bit without extra `var()` hops.
  const srcRefEnd = v0Expr.indexOf(' round(');
  if (srcRefEnd < 0) throw new Error(`patchFitGradientIfFastCss: unexpected --gamut--fg-v0: ${v0Expr}`);
  const vTail = v0Expr.slice(srcRefEnd);

  // Case-insensitive 1-word & 2-word CSS Color 4 hue keyword validator (0 extra @property, 0 nested var() on v1..v7).
  // Skip the 14 redundant oklch(from ... l c h) wraps when --gamut-gradient-hue is unset (shorter arc is sign-invariant);

  const hiExpr = 'if(not style(--gamut--fg-gw: transparent): oklch var(--gamut-gradient-hue) hue; style(--gamut--fg-gd: oklab(from color-mix(in oklch var(--gamut-gradient-hue), #000, #000) 0 0 0 / .5)): oklch var(--gamut-gradient-hue); else: oklch)';
  const mxExpr = 'if(not style(--gamut-gradient-hue): in oklch, var(--gamut-gradient-from, black), var(--gamut-gradient-to, white); else: in var(--gamut--fg-hi), oklch(from var(--gamut-gradient-from, black) l c h), oklch(from var(--gamut-gradient-to, white) l c h))';
  const vFastDecls = [];
  for (let k = 1; k < GRAD_STOPS - 1; k++) {
    vFastDecls.push(`--gamut--fg-v${k}: oklch(from color-mix(var(--gamut--fg-mx) var(--gamut--fg-pct${k}))${vTail};`);
  }

  const ifDecls = [
    '--gamut--fg-gd: oklab(0 0 0 / .5);',
    '--gamut--fg-gp: color(from color-mix(in srgb, var(--gamut-gradient-from, black), var(--gamut-gradient-to, white)) srgb 0 0 0);',
    '--gamut--fg-gw: if(not style(--gamut-gradient-hue): initial; else: color-mix(in oklch var(--gamut-gradient-hue) hue, #000, #000));',
    `--gamut--fg-hi: ${hiExpr};`,
    `--gamut--fg-mx: ${mxExpr};`,
    `--gamut--fg-oa: if(style(--gamut--fg-gp: color(srgb 0 0 0)): ${opaqueStops.slice(0, 5).join(', ')}; else: initial);`,
    `--gamut--fg-ob: if(style(--gamut--fg-oa): ${opaqueStops.slice(5, 9).join(', ')}; else: initial);`,
    ...vFastDecls,
  ].sort();

  const ifRule = `${IF_SUPPORTS} {\n  .fit-gradient { ${ifDecls.join(' ')} }\n}`;

  const wrappedStops = [
    `var(--gamut--fg-oa, ${origStopList.slice(0, 5).join(', ')})`,
    `var(--gamut--fg-ob, ${origStopList.slice(5, 9).join(', ')})`,
  ].join(', ');

  // Add shared ΔE_OK <= 0.02 pass macros (`c1`, `dp`, `mp`) and `--gamut--fg-f0..8` to base `.fit-gradient` rule.
  // (`lower-class.mjs` already guards p0..8, n0..8, probe0..8, and f0..8 directly with `--gamut--fg-pass<k>`!)
  const passMacros = `--gamut--fg-c1: ${clipBody}; --gamut--fg-dp: 0 0 0 / calc(.5 * sign(.00998 - hypot(l - .5, a, b))); --gamut--fg-mp: calc(1 - l) calc(-1 * a) calc(-1 * b) / 1;`;
  const fitDeclsStr = fitExprs.map(({ name, expr }) => `${name}: ${expr};`).join(' ');
  let out = css
    .replace(`--gamut-gradient-stops: ${origStops};`, `${passMacros} ${fitDeclsStr} --gamut-gradient-stops: ${wrappedStops};`)
    .replace(/calc\(var\(--gamut--fg-pos(\d+)\) \* 100%\)/g, 'var(--gamut--fg-pct$1)')
    .replace(
      /color-mix\(in var\(--gamut--fg-tgt\), var\(--gamut--fg-gd\), color\(from (var\(--gamut--fg-v\d+\)) var\(--gamut--fg-tgt\) 0 0 min\(0, r, g, b, 1 - max\(r, g, b\)\) \/ none\)\)/g,
      'oklab(from color-mix(in oklab, color(from $1 var(--gamut--fg-c1, 0)), oklab(from $1 var(--gamut--fg-mp, 0))) var(--gamut--fg-dp, 0))',
    );

  // Splice `ifRule` right BEFORE `@container style(--gamut-gradient-interpolation)` so native interpolation still wins!
  const containerAnchor = '@container style(--gamut-gradient-interpolation)';
  const cIdx = out.indexOf(containerAnchor);
  if (cIdx < 0) throw new Error('patchFitGradientIfFastCss: missing @container interpolation anchor');
  out = `${out.slice(0, cIdx)}${ifRule}\n${safariGradientCss()}\n${out.slice(cIdx)}`;
  return out;
}

// Standalone call-by-need `@function --gamut-fit-gradient()` sharing the exact same ΔE_OK <= 0.02 pass +
// 3-step analytic-start edge + 2-secant math as `.gamut-fit-gradient` (0/255 class-vs-function parity, lazy pass skip).
function buildFitGradientFnCss() {
  const clipNone = 'var(--t) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none';
  const clipOne = 'var(--t) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1';
  const inG = 'var(--t) r g b / min(r, g, b, 1 - max(r, g, b))';
  // --gamut--fg-m is only entered when ΔE_OK > 0.02 (strictly out of gamut), so x0 skips the initial inGamut check.
  const x0 = `oklch(from var(--v) l max(.021, min(c * .5, .23, l, 2.5 - 2.5 * l)) h)`;
  const x1 = `oklch(from color(from ${x0} ${inG}) l max(c + sign(alpha) * .14 - .07, .021) h)`;
  const x2 = `oklch(from color(from ${x1} ${inG}) l max(c + sign(alpha) * .07 - .035, .021) h)`;
  const bnd = `oklch(from color(from ${x2} ${inG}) none none none / calc(c * 1.6 + sign(alpha) * .0576 + .0608))`;
  const pExpr = `oklch(from color-mix(in oklch, var(--v), ${bnd}) l calc(c - max(0, .625 - 1.25 * alpha)) h)`;
  const de1 = `color-mix(in oklab, color(from var(--_p) ${clipNone}), oklch(from var(--_p) calc(1 - l) c calc(h + 180)))`;
  const nExpr = `oklch(from ${de1} hypot(l - .5, c) min(max(.056, .681 - 1.25 * alpha), .336, .00054208 / hypot(l - .5, c, 1e-6)) none / 1)`;
  const qExpr = 'oklch(from color-mix(in oklch, var(--_p), oklch(from var(--_n) none c none / none)) l calc(2 * c - .056) h)';
  const de2 = `color-mix(in oklab, color(from var(--_q) ${clipNone}), oklch(from var(--_q) calc(1 - l) c calc(h + 180)))`;
  const both = `color-mix(in oklch, var(--_n), oklch(from ${de2} none none hypot(l - .5, c)))`;
  const step = `oklch(from ${both} none min((.009975 - h) * max((c - .056) * (h - l), 0) / ((h - l) * (h - l) + 1e-10) + .1, max(.156, 2.031 - 2.5 * alpha) - c) none / none)`;
  const fitOut = `oklch(from color-mix(in oklch, var(--_q), ${step}) l calc(2 * c - .1) h / 1)`;
  const passExpr = `oklab(from color-mix(in oklab, color(from var(--_v) ${clipOne}), oklab(from var(--_v) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)) 0 0 0 / sign(max(0, hypot(l - .5, a, b) - .00998)))`;

  const stops = Array.from({ length: GRAD_STOPS }, (_, k) => {
    const pct = `${(k / (GRAD_STOPS - 1)) * 100}%`;
    const sp = (k === 0 || k === GRAD_STOPS - 1) ? 'oklch' : 'var(--_h)';
    return `--gamut--fg-s(var(--_a), var(--_b), ${sp}, var(--_t), ${pct})`;
  }).join(', ');

  return [
    `@function --gamut--fg-m(--v, --t, --_p <color>: ${pExpr}, --_n <color>: ${nExpr}, --_q <color>: ${qExpr}) returns <color> {\n  result: ${fitOut};\n}`,
    `@function --gamut--fg-s(--a, --b, --sp, --t, --q, --_r <color>: color-mix(in var(--sp), var(--a), var(--b) var(--q)), --_v <color>: oklch(from var(--_r) round(l, 1e-6) calc(min(4, c) * max(0, sign(l * (1 - l)))) h / calc(1 - 1.6 * c * max(0, sign(l * (1 - l))))), --_g <color>: ${passExpr}) returns <color> {\n  --_m: if(style(--_g: oklab(0 0 0 / 0)): var(--_v); else: --gamut--fg-m(var(--_v), var(--t)));\n  result: color(from color-mix(in var(--t), color(from var(--_m) ${clipNone}), color(from var(--_r) var(--t) none none none / calc(alpha * .5 + .5))) var(--t) r g b / calc(alpha * 2 - 1));\n}`,
    `@function --gamut--fg-run(--_a <color>, --_b <color>, --_h, --_t) returns type(*) {\n  result: ${stops};\n}`,
    `@function --gamut-fit-gradient(--gamut-gradient-from: initial, --gamut-gradient-to: initial, --gamut-gradient-hue: shorter, --_t: var(--gamut-target, srgb)) returns type(*) {\n  result: var(--gamut-gradient-from), var(--gamut-gradient-to);\n  ${FN_SUPPORTS} {\n    --_h: if(style(--gamut-gradient-hue: longer) or style(--gamut-gradient-hue: longer hue): oklch longer hue; style(--gamut-gradient-hue: increasing) or style(--gamut-gradient-hue: increasing hue): oklch increasing hue; style(--gamut-gradient-hue: decreasing) or style(--gamut-gradient-hue: decreasing hue): oklch decreasing hue; else: oklch);\n    result: --gamut--fg-run(oklch(from var(--gamut-gradient-from, black) l c h), oklch(from var(--gamut-gradient-to, white) l c h), var(--_h), var(--_t));\n  }\n}`,
  ].join('\n');
}

function wirePctGateInFn(fnCss, dag, sched) {
  const badId = dag.outputs.get('--_bad');
  if (badId === undefined) return fnCss;
  const idx = sched.orderedBarriers.indexOf(badId);
  if (idx < 0) return fnCss.replaceAll('var(--_b_bad)', '0');
  return fnCss.replaceAll('var(--_b_bad)', `var(--_b${idx})`);
}

function buildPaletteR1Exprs(s2Ref, Yref, p0Ref) {
  // On `r1Cond` (Y >= 0.3095, b in [0.0005, 0.9995], hue in (0, 0.75) rad), all 3 cone arguments are >= 0.0174 > 0
  // (no max(1e-30, ...) needed) and hue difference never wraps ±pi (direct r - g, no mod()).
  const r1AbBody = `srgb-linear calc(400 / (1 + 27.13 * pow(.049047 + .33413 * ${Yref} + .0038333 * b, -.42))) calc(400 / (1 + 27.13 * pow(-.029629 + .41646 * ${Yref} + .002638 * b, -.42))) calc(400 / (1 + 27.13 * pow(-.0057989 + .075003 * ${Yref} + .32438 * b, -.42))) / 1`;
  const r1Atan = 'srgb-linear calc(atan2((r + g - 2 * b) * 11 / 9, 11 * r - 12 * g + b) / 1rad) none none / 1';
  const r1HueErr0 = `color(from color-mix(in srgb-linear, color(from color(from ${p0Ref} ${r1AbBody}) ${r1Atan}), color(from ${s2Ref} srgb-linear none b none / 1)) srgb-linear none calc(r - g) none / none)`;
  const r1K0 = `.95856 + ${Yref} * (.19399 + ${Yref} * (-.68945 + .68823 * ${Yref})) + b * (.66183 + ${Yref} * (1.7595 - 1.709 * ${Yref}) + b * (-.98446 + .73511 * ${Yref} + .3079 * b))`;
  const r1F0 = `(1 - ${Yref}) * (-1.093 + ${Yref} * (.023737 + ${Yref} * (-.55994 + .83504 * ${Yref})) + b * (2.9845 + ${Yref} * (-4.1961 + 2.2124 * ${Yref}) + b * (-1.756 + .1405 * ${Yref} + .66666 * b)))`;
  const r1P0 = `color(from ${s2Ref} srgb-linear calc(${r1F0}) 0 clamp(.0005, 1 - (1 - ${Yref}) * (${r1K0}), .9995) / 1)`;
  const r1Out = `color(from color(from color-mix(in srgb-linear, color(from ${p0Ref} srgb-linear b none r / 1), ${r1HueErr0}) srgb-linear 1 calc(1.39821 * ${Yref} - .29726 - .100951 * clamp(0, r - b * g, 1)) clamp(0, r - b * g, 1) / 1) srgb r g b / 1)`;
  return { r1P0, r1Out };
}

function wirePaletteYfInFn(fnCss, dag, sched, pool) {
  // Find the barriers assigned to CAM16 `s2`, `tone`, `Y`, `interior`, `p0`, and `st` so `@function`
  // shares both the tone-99 yellow guard and the exact 1-eval direct `r = 1` face fast-path (0/255 parity).
  const findBarrier = (reason) => sched.orderedBarriers.findIndex((id) => dag.nodes[id].op === 'pin' && dag.nodes[id].reason === reason);
  const s2Idx = findBarrier('cam16-s2');
  if (s2Idx < 0) return fnCss;
  const s2DeclRe = new RegExp(`(    --_b${s2Idx}: [^\\n]+\\n)`);
  let maxDc = -1;
  for (const m of fnCss.matchAll(new RegExp(`${pool.prefix}c(\\d+)\\(`, 'g'))) {
    const k = Number(m[1]);
    if (k > maxDc) maxDc = k;
  }
  const yfDepth = maxDc + 1;
  const yfExpr = pool.colorEval(
    yfDepth,
    `color(from var(--_b${s2Idx}) srgb-linear calc(clamp(0, sign(b - 1.8326) + 1, 1) * clamp(0, sign(2.1817 - b), 1)) 0 0 / 1)`,
  );
  let out = fnCss
    .replace(s2DeclRe, `$1    --_yf: ${yfExpr};\n`)
    .replaceAll('style(--gamut--mt-yf:', 'style(--_yf:');

  const toneIdx = findBarrier('hct-tone');
  const yIdx = findBarrier('hct-luma-y');
  const ecIdx = findBarrier('hct-interior');
  const p0Idx = findBarrier('secant-p0');
  const stIdx = findBarrier('secant-0');
  if (toneIdx >= 0 && yIdx >= 0 && ecIdx >= 0 && p0Idx >= 0 && stIdx >= 0) {
    const r1FlagExpr = pool.colorEval(
      yfDepth,
      `color(from var(--_b${s2Idx}) srgb-linear 0 1 max(0, sign(min(g, .9 * r - g, 426 - r - .42 * g, var(--_b${toneIdx}) - 62.5, 95 - var(--_b${toneIdx})))) / min(max(min(g, r - g, 426 - r - .42 * g), min(-1 * r, r - .15 * g, g + 830)), var(--_b${toneIdx}) - 62))`,
    );
    const { r1P0, r1Out } = buildPaletteR1Exprs(`var(--_b${s2Idx})`, `var(--_b${yIdx})`, `var(--_b${p0Idx})`);
    const r1Cond = 'style(--_r1f: color(srgb-linear 0 1 1))';
    out = out
      .replace(new RegExp(`(    --_b${yIdx}: [^\\n]+\\n)`), `$1    --_r1f: ${r1FlagExpr};\n`)
      .replace(new RegExp(`(    --_b${ecIdx}: )([^;]+)(;)`), `$1if(${r1Cond}: transparent; else: $2)$3`)
      .replace(new RegExp(`(    --_b${p0Idx}: )([^;]+)(;)`), `$1if(${r1Cond}: ${pool.colorEval(yfDepth, r1P0)}; else: $2)$3`)
      .replace(new RegExp(`(    --_b${stIdx}: )([^;]+)(;)`), `$1if(${r1Cond}: transparent; else: $2)$3`)
      .replace(/(\n    result: )([^;]+)(;)/, `$1if(${r1Cond}: ${r1Out}; else: $2)$3`);
  }
  return out;
}

// Factor identical top-level declarations between `.palette-step` and `.hct` into one shared `.palette-step, .hct` rule.
function mergeSharedPaletteHct(psCss, hcCss, sharedMacros = []) {
  const parseRule = (css, sel) => {
    const re = new RegExp(`^(${sel.replace('.', '\\.')} \\{ )([\\s\\S]+?)( \\})$`, 'm');
    const m = re.exec(css);
    if (!m) return null;
    const decls = new Map();
    for (const part of m[2].split(/;\s+/)) {
      const t = part.replace(/;\s*$/, '').trim();
      if (!t) continue;
      const i = t.indexOf(':');
      decls.set(t.slice(0, i).trim(), t.slice(i + 1).trim());
    }
    return { re, decls };
  };
  const ps = parseRule(psCss, '.palette-step');
  const hc = parseRule(hcCss, '.hct');
  if (!ps || !hc) return { sharedRule: '', psCss, hcCss };

  // Canonicalize `.hct`-only `--gamut--ph-*` helper macros against `sharedMacros` and `.palette-step`
  // so `atan2`, `var(--gamut--gt-ab)`, `ht`, `p0Col`, and `--gamut-out` share cleanly in `.palette-step, .hct`.
  const sharedByVal = new Map(sharedMacros.map(({ name, expr }) => [expr, name]));
  const rewriteDecls = (decls, reps, drop) => {
    const next = new Map();
    for (const [k, v] of decls) {
      if (drop.has(k)) continue;
      let nv = v;
      for (const [from, to] of reps) nv = nv.replaceAll(`var(${from})`, to);
      next.set(k, nv);
    }
    return next;
  };
  for (let pass = 0; pass < 4; pass++) {
    const reps = new Map(), drop = new Set();
    for (const [k, v] of hc.decls) {
      if (!k.startsWith('--gamut--ph-h') && !k.startsWith('--gamut--ph-rm')) continue;
      if (v === 'var(--gamut--gt-ab)' || v.startsWith('color(from var(--gamut--ly-r1) srgb-linear none b none / 1)')) {
        reps.set(k, v);
        drop.add(k);
      } else if (sharedByVal.has(v)) {
        reps.set(k, `var(${sharedByVal.get(v)})`);
        drop.add(k);
      } else if (k.startsWith('--gamut--ph-h') && v.startsWith('calc(atan2(')) {
        reps.set(k, v);
        drop.add(k);
      }
    }
    if (!reps.size) break;
    hc.decls = rewriteDecls(hc.decls, reps, drop);
  }

  const shared = [];
  for (const [k, v] of ps.decls) {
    if (hc.decls.get(k) === v) {
      shared.push({ name: k, expr: v });
      ps.decls.delete(k);
      hc.decls.delete(k);
    }
  }
  if (!shared.length) return { sharedRule: '', psCss, hcCss };
  // Reuse `--gamut--ps-ad` and `--gamut--ps-cn` inside `.palette-step` ONLY (never inside `:where(:has(> .palette-step))`!)
  const fmt5 = (x) => String(+x.toPrecision(5)).replace(/^(-?)0\./, '$1.');
  const sdLin = (row) => ['r', 'g', 'b'].map((c, i) => `${fmt5(row[i] * 100)} * ${c}`).join(' + ').replace(/\+ -/g, '- ');
  const cnInline = `srgb-linear ${SD_S.map((r) => `calc(${sdLin(r)})`).join(' ')} / 1`;
  const adInline = `srgb-linear ${['r', 'g', 'b'].map((c) => `calc(sign(${c}) * 400 / (1 + 27.13 * pow(max(1e-30, abs(${c})), -.42)))`).join(' ')}`;
  // A palette nested under a wide-gamut HCT element still uses sRGB.
  shared.push({ name: '--gamut--gt-ab', expr: `var(--gamut--ph-sk, var(--gamut--ps-st, ${hctEdgeAb()}))` });
  shared.push({ name: '--gamut--gt-edg', expr: `var(--gamut--ph-sk, var(--gamut--ps-st, ${hctEdgeRgb()}))` });
  shared.push({ name: '--gamut--gt-ray', expr: `var(--gamut--ph-sk, var(--gamut--ps-st, ${hctRay()}))` });
  shared.push({ name: '--gamut--gt-space', expr: 'srgb-linear' });
  shared.push({ name: '--gamut--gt-srgb', expr: '1' });
  const fmt = (entries) => [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((d) => `${d.name}: ${d.expr};`).join(' ');
  const toArr = (map) => [...map.entries()].map(([name, expr]) => ({ name, expr }));
  // Each class sets `--gamut--ph-sk` / `--gamut--ph-fo` from the already-computed interior.
  // The shared `p0Col` (`MIX_COLOR_BANK[7]`) and `--gamut-out` then avoid the secant solver for in-gamut inputs.
  // On `.palette-step` in the warm `r = 1` face outside sector (`--gamut--mt-yf: color(srgb-linear 0 1 1)`),
  // `--gamut--ps-p0`, `--gamut--ps-st`, and `--gamut--ph-fo` run the trig-free direct `r = 1` 2-eval secant
  // (<= 4.9e-5/ch vs full solver, 0 cos/sin, 0 hctRay, 0 dcsMu, 0 edgeRgb, 0 v1, 0 v3!).
  const secantRegs = new Set([MIX_COLOR_BANK[7], MIX_COLOR_BANK[4], MIX_COLOR_BANK[5]]);
  const wrapSecant = (arr, isPs = false) => arr.map(({ name, expr }) => (
    name === MIX_COLOR_BANK[7] ? { name, expr: `var(--gamut--ph-sk, var(--gamut--ps-p0, ${expr}))` }
      : name === MIX_COLOR_BANK[5] && isPs ? { name, expr: `var(--gamut--ph-sk, var(--gamut--ps-st, ${expr}))` }
      : secantRegs.has(name) ? { name, expr: `var(--gamut--ph-sk, ${expr})` }
      : name === MIX_COLOR_BANK[1] ? { name, expr: `var(--gamut--ph-edge, ${expr})` }
      : name === '--gamut-out' ? { name, expr: `var(--gamut--ph-fo, ${expr})` }
      : { name, expr }
  ));
  const sharedRule = `.palette-step, .hct { ${fmt(wrapSecant(shared))} }`;
  const Yref = `var(${MIX_NUM_BANK[4]})`;
  const s2Ref = `var(${MIX_COLOR_BANK[0]})`;
  const p0Ref = `var(${MIX_COLOR_BANK[7]})`;
  const r1Cond = 'style(--gamut--mt-yf: color(srgb-linear 0 1 1))';
  const { r1P0, r1Out } = buildPaletteR1Exprs(s2Ref, Yref, p0Ref);
  const psInteriorFast = `if(style(${MIX_NUM_BANK[2]}: 99): color-mix(in srgb, color(from var(${MIX_COLOR_BANK[1]}) srgb-linear r g b / 1), color(srgb 1 1 1) calc(var(${MIX_NUM_BANK[3]}) * 50%)); else: color(from var(${MIX_COLOR_BANK[1]}) srgb r g b / 1))`;
  const hctInteriorGuard = `.hct { ${MIX_COLOR_BANK[6]}: color(from var(${MIX_COLOR_BANK[1]}) srgb-linear 0 0 0 / alpha); --gamut--ph-fo: if(style(--gamut--ph-sk): ${psInteriorFast}; else: initial); --gamut--ph-sk: if(style(${MIX_COLOR_BANK[6]}: color(srgb-linear 0 0 0)): transparent; else: initial); }`;
  const psIfRule = `.palette-step { ${MIX_COLOR_BANK[6]}: var(--gamut--ph-edge, color(from var(${MIX_COLOR_BANK[1]}) srgb-linear 0 0 0 / alpha)); --gamut--ph-edge: if(${r1Cond} or style(--gamut--mt-yf: color(srgb-linear 0 1 0)): color(srgb-linear 0 0 0 / 0); else: initial); --gamut--ph-fo: if(style(--gamut--ph-sk): ${psInteriorFast}; ${r1Cond}: ${r1Out}; else: initial); --gamut--ph-sk: if(style(${MIX_COLOR_BANK[6]}: color(srgb-linear 0 0 0)): transparent; else: initial); --gamut--ps-p0: if(${r1Cond}: ${r1P0}; else: initial); --gamut--ps-st: if(${r1Cond}: transparent; else: initial); }`;
  const hctInGamutRule = `${IF_SUPPORTS} {
    ${psIfRule}
    .hct { --gamut--ph-edge: initial; --gamut--ps-p0: initial; }
    ${hctInteriorGuard}
  }`;
  // Unset `--gamut-chroma-scale` IACVT-aborts `pow()` in all 3 engines, falling back to `--gamut--n0`'s initial `0` (`scale = 1`).
  const psBody = fmt(wrapSecant(toArr(ps.decls), true))
    .replaceAll(adInline, 'var(--gamut--ps-ad)')
    .replaceAll(cnInline, 'var(--gamut--ps-cn)')
    .replace('var(--gamut-chroma-scale, 1)', 'var(--gamut-chroma-scale)');
  const newPs = psCss.replace(ps.re, `.palette-step { ${psBody} }`);
  const newHc = hcCss.replace(hc.re, `.hct { ${fmt(wrapSecant(toArr(hc.decls)))} }`);
  return { sharedRule: `${sharedRule}\n${hctInGamutRule}`, psCss: newPs, hcCss: newHc };
}

// Select the entire projected direction, fused 2-term cone adapt, & edge reconstruction with local custom properties.
function compactRay(css) {
  const rayCh = 'srgb-linear var(--gamut--gt-ir) var(--gamut--gt-ig) var(--gamut--gt-ib)';
  const abCh = 'srgb-linear var(--gamut--gt-ar) var(--gamut--gt-ag) var(--gamut--gt-ab)';
  const edgCh = 'srgb-linear var(--gamut--gt-er) var(--gamut--gt-eg) var(--gamut--gt-eb)';
  if (!css.includes(rayCh)) throw Error('Missing HCT direction');
  if (!css.includes(abCh)) throw Error('Missing HCT edge adapt');
  if (!css.includes(edgCh)) throw Error('Missing HCT edge rgb');
  return css
    .replaceAll(rayCh, 'var(--gamut--gt-ray)')
    .replaceAll(abCh, 'var(--gamut--gt-ab)')
    .replaceAll(edgCh, 'var(--gamut--gt-edg)');
}

export function compileMixBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildMixDags({ matrixChannels: true });
  const classChunks = [];
  const fnByPart = new Map();
  const partStats = {};

  const pctGateHelper = '@function --gamut--mx-pg(--p <percentage>) returns <percentage> { result: var(--p); }';

  // Pre-collect shared `rel` macros across `palette-step` and `hct` so both parts emit identical
  // `--gamut--mt-rmN` names and share the entire CAM16/HCT solver in one `.palette-step, .hct` rule.
  const psSpec = dags.get('palette-step');
  const hcSpec = dags.get('hct');
  // The linker assigns both selectors to the same allocation unit. A fixed
  // register exclusive to the sibling still occupies its descriptor in that unit.
  function paletteSchedule(spec, sibling) {
    const named = dag => dag.nodes.filter(n => n.op === 'pin' && n.pin && n.name);
    const owned = new Set(named(spec.dag).map(n => n.name));
    const reserved = named(sibling.dag).filter(n => !owned.has(n.name)).map(n => ({
      syntax: n.type.kind === 'color' ? '<color>' : n.type.kind === 'num' ? '<number>' : '*',
      initial: n.initial ?? (n.type.kind === 'color' ? 'transparent' : '0'),
    }));
    const bankSlots = sharedBankSlots('o', [...(psSpec.clsOpts.extraRegisters ?? []), ...reserved]);
    return scheduleDag(spec.dag, { ...spec.scheduleOpts, bankSlots });
  }
  const psSchedPre = paletteSchedule(psSpec, hcSpec);
  const hcSchedPre = paletteSchedule(hcSpec, psSpec);
  const mtRelCounts = new Map();
  const mtRelOwners = new Map();
  lowerClass(psSpec.dag, psSchedPre, { ...psSpec.clsOpts, collectRelCounts: mtRelCounts, collectRelOwners: mtRelOwners });
  lowerClass(hcSpec.dag, hcSchedPre, { ...hcSpec.clsOpts, collectRelCounts: mtRelCounts, collectRelOwners: mtRelOwners });
  const sharedMtRelMacros = new Map();
  const sharedMtMacroDecls = [];
  let mtRIdx = 0;
  for (const [body, cnt] of mtRelCounts) {
    const owners = mtRelOwners.get(body)?.size ?? 0;
    const hasHeavy = /\b(?:pow|exp|log)\(/.test(body);
    if (owners >= 2 || (cnt >= 2 && (hasHeavy || (cnt - 1) * body.length > 20 * (cnt + 1) + 12))) {
      const mName = `--gamut--ph-sm${mtRIdx++}`;
      sharedMtRelMacros.set(body, mName);
      sharedMtMacroDecls.push({ name: mName, expr: body });
    }
  }
  let psClassCss = null;
  const chunksByPart = new Map();

  for (const name of MIX_PARTS) {
    const spec = dags.get(name);
    const classDag = spec.classDag ?? spec.dag;
    const sched = name === 'palette-step' ? psSchedPre
      : name === 'hct' ? hcSchedPre
      : scheduleDag(classDag, spec.scheduleOpts);
    const clsOpts = (name === 'palette-step' || name === 'hct')
      ? { ...spec.clsOpts, sharedRelMacros: sharedMtRelMacros }
      : spec.clsOpts;
    const cls = lowerClass(classDag, sched, clsOpts);
    if (name === 'fit-gradient') {
      chunksByPart.set('fit-gradient', [hoistFitGradientTgtMacros(cls.css)]);
    } else if (name === 'color-mix') {
      chunksByPart.set('color-mix', [optimizeColorMixClassCss(cls.css)]);
    } else if (name === 'color-interpolate') {
      chunksByPart.set('color-interpolate', [protectScaleChainMacros(cls.css)]);
    } else if (name === 'color-layers') {
      chunksByPart.set('color-layers', [optimizeColorLayersClassCss(cls.css)]);
    } else if (name === 'palette-step') {
      psClassCss = compactRay(cls.css);
    } else if (name === 'hct') {
      const { sharedRule, psCss, hcCss } = mergeSharedPaletteHct(psClassCss, compactRay(cls.css), sharedMtMacroDecls);
      const macroRule = sharedMtMacroDecls.length
        ? `.palette-step, .hct { ${sharedMtMacroDecls.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((d) => `${d.name}: ${d.expr};`).join(' ')} }`
        : '';
      chunksByPart.set('palette', [macroRule, sharedRule, psCss, hcCss]);
    } else {
      chunksByPart.set(name, [cls.css]);
    }

    if (name === 'color-mix') {
      // Also lower `.color-mix.mix-paint` from the Kubelka-Munk DAG
      const pSched = scheduleDag(spec.paintDag, { strictSymbolic: true, strictIntervals: false, maxBarriers: 7 });
      const pCls = lowerClass(spec.paintDag, pSched, {
        selector: '.color-mix.mix-paint',
        prefix: '--gamut--pt-',
        publicRegisters: [PUBLIC_OUT],
      });
      chunksByPart.get('color-mix').push(protectPaintConcMacros(pCls.css));
      partStats['mix-paint'] = pSched.stats;

      // Build standalone @function versions with `none`-arg & auto-count & `paint` dispatch
      const mixFnDag = buildColorMixDag({ forFn: true });
      const mixFnSched = scheduleDag(mixFnDag, { strictSymbolic: false, strictIntervals: false, maxBarriers: 4 });
      const mixFnRaw = lowerFn(mixFnDag, mixFnSched, pool, spec.fnOpts);
      const mixFnWired = wirePctGateInFn(mixFnRaw.css, mixFnDag, mixFnSched);

      const paintFnDag = buildPaintDag({ forFn: true });
      const paintFnSched = scheduleDag(paintFnDag, { strictSymbolic: true, strictIntervals: false, maxBarriers: 20 });
      const paintFnRaw = lowerFn(paintFnDag, paintFnSched, pool, {
        fnName: '--gamut--color-mix-paint',
        args: Array.from({ length: MIX_COUNT }, (_, i) => [`--gamut-${i + 1}`, `--gamut-pct-${i + 1} none`]).flat(),
        returnType: '<color>',
        fallback: 'transparent',
      });
      const paintFnWired = wirePctGateInFn(paintFnRaw.css, paintFnDag, paintFnSched);

      const paintCall = `--gamut--color-mix-paint(${Array.from({ length: MIX_COUNT }, (_, i) => `var(--gamut-${i + 1}), var(--gamut-pct-${i + 1})`).join(', ')})`;
      const mixFnDispatched = mixFnWired.replace(
        /(\n    result:\s*)([^;]+)(;)/,
        `$1if(style(--gamut-space: paint): ${paintCall}; else: $2)$3`,
      );
      fnByPart.set(name, [pctGateHelper, paintFnWired, mixFnDispatched].join('\n'));
    } else if (name === 'color-interpolate') {
      const scFnDag = buildColorInterpolateDag({ forFn: true });
      const scFnSched = scheduleDag(scFnDag, { strictSymbolic: true, strictIntervals: true, maxBarriers: 9 });
      const scFnRaw = lowerFn(scFnDag, scFnSched, pool, spec.fnOpts);
      const scFnWired = wirePctGateInFn(scFnRaw.css, scFnDag, scFnSched);
      fnByPart.set(name, [pctGateHelper, scFnWired].join('\n'));
    } else if (name === 'color-layers') {
      const lyFnDag = buildColorLayersDag('normal', { forFn: true });
      const lyFnSched = scheduleDag(lyFnDag, { strictSymbolic: true, strictIntervals: true, maxBarriers: 8 });
      const lyFn = lowerFn(lyFnDag, lyFnSched, pool, spec.fnOpts);
      fnByPart.set(name, lyFn.css);
    } else if (name === 'palette-step') {
      const psFnDag = buildPaletteStepDag({ forFn: true });
      const psFnSched = scheduleDag(psFnDag, { strictSymbolic: false, strictIntervals: false, maxBarriers: 13 });
      const psFn = lowerFn(psFnDag, psFnSched, pool, spec.fnOpts);
      fnByPart.set(name, wirePaletteYfInFn(psFn.css, psFnDag, psFnSched, pool));
    } else if (name === 'hct') {
      const hcFnDag = buildHctDag({ forFn: true });
      const hcFnSched = scheduleDag(hcFnDag, { strictSymbolic: true, strictIntervals: false, maxBarriers: 12 });
      const hcFn = lowerFn(hcFnDag, hcFnSched, pool, spec.fnOpts);
      fnByPart.set(name, hcFn.css);
    } else if (name === 'fit-gradient') {
      fnByPart.set(name, buildFitGradientFnCss());
    } else {
      const fnOut = lowerFn(spec.dag, sched, pool, spec.fnOpts);
      fnByPart.set(name, fnOut.css);
    }

    partStats[name] = sched.stats;
  }

  // Emit in 0.1.5's Brotli-optimal neighborhood order: sRGB/color-mix family first, then OKLab/CAM16 mappers.
  for (const key of ['color-mix', 'color-interpolate', 'color-layers', 'fit-gradient', 'palette']) {
    const arr = chunksByPart.get(key);
    if (arr) classChunks.push(...arr);
  }

  const classCss = dedupProperties(classChunks.filter(Boolean).join('\n')).replace(/\n{2,}/g, '\n').trim() + '\n';
  const br11 = brotliCompressSync(Buffer.from(classCss), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  }).length;
  const propertyCount = (classCss.match(/@property\s+--/g) ?? []).length;

  return {
    classCss,
    fnByPart,
    pool,
    dags,
    stats: {
      rawBytes: classCss.length,
      br11Bytes: br11,
      propertyCount,
      parts: partStats,
    },
  };
}
