// Typed Color-Math DAG Definitions for the Entire `core` Bundle (`modules/dag/bundles/core.mjs`).
//
// Ports all 9 parts of `gamutant.css` (`BUNDLES.core`) onto the clean-sheet Typed Color-Math DAG:
//   1. `fit-screen`  — 6-step chord + secant hardware-ALU GMA, same-element `--gamut-target`, `.current`, `--gamut-fit-screen()`
//   2. `screen-edge` — 7-step midpoint bisection edge finder, FL5 `--gamut-rel`, Chrome none-hue guard, `.current`, `--gamut-screen-edge()`
//   3. `pipe`        — 64-combo (8x8) zero-@container zero-if() 2-stage runtime stage mux
//   4. `check`       — 0-calc() same-element 6-target perceptual in-gamut detector (`--gamut-in-gamut`)
//   5. `alpha`       — CSS Color 5 `alpha()` via `select(supports: 'not-alpha')` + HDR-safe Q3 guard, `--gamut-alpha()`
//   6. `color-equal` — CSS Color 4 §12 equality with Firefox 10-arg `mixN` + Chrome `if()` / `@container` `readback`, `--gamut-color-equal()`
//   7. `light-dark`  — Native `light-dark()` token resolver with registered `--gamut-light` / `--gamut-dark`
//   8. `adapt`       — Any-to-any CIE Bradford chromatic adaptation + `:root` illuminants, `--gamut-adapt()`
//   9. `kelvin`      — CIE 1931 Planckian locus (1,000–25,000 K) + Ohno (2014) Duv tint, `--gamut-kelvin()`
//
// SPDX-License-Identifier: MIT

import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { Dag, SPACE_CHANNELS } from '../ir.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { evalDag, parseColor, convertColor, mixColors } from '../eval-js.mjs';
import { ADAPT_ILLUMINANTS, BRADFORD_FWD, BRADFORD_INV, WHITE_POINTS_XYZ } from '../../adapt.mjs';
import { IF_SUPPORTS, MACHADO_MATRICES, NOT_FIREFOX_SUPPORTS, SEED, APPLE_SYSTEM_FONT, restoreMissingHue } from '../../common.mjs';
import { hwTargetDispatch } from '../../hw-alu.mjs';
import { RELIGHT_MATRICES } from '../../relight.mjs';
import { PIPE_V2_OPS, opToken } from '../../stage-mux.mjs';

export const CORE_PARTS = Object.freeze([
  'fit-screen',
  'screen-edge',
  'pipe',
  'check',
  'alpha',
  'color-equal',
  'light-dark',
  'adapt',
  'kelvin',
]);

// Shared `.current` keyframe & registers (resolved on element in Chrome/WebKit; Firefox handles currentColor natively).
const CURRENT_KEYFRAME = [
  '@keyframes gamut-current-in {',
  `  from { --gamut--res: ${SEED}; --gamut--rb-o: currentcolor; }`,
  '  to { --gamut--res: oklch(0 0 0); --gamut--rb-o: currentcolor; }',
  '}',
].join('\n');

const CURRENT_REGISTERS = [
  { name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' },
  // WebKit runs the keyframes again when the text color changes only if a registered color in them is currentcolor.
  // brand-repair's and paint-unmix's readback color does it: neither can be on an element with these parts.
  { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' },
];

const PUBLIC_OUT = { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' };

const TARGET_SPACES = ['srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb'];

// WCAG 2 contrast-color() luminance flip threshold: (Y + 0.05)^2 = 1.05 * 0.05 -> Y = sqrt(0.0525) - 0.05.
const CONTRAST_Y_FLIP = Math.sqrt(0.0525) - 0.05;

function evalContrastColorJs(col) {
  if (!col) return null;
  const lin = convertColor(col, 'srgb-linear');
  const r = lin.coords[0] ?? 0, g = lin.coords[1] ?? 0, b = lin.coords[2] ?? 0;
  const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const v = Y < CONTRAST_Y_FLIP ? 1 : 0;
  return { space: 'srgb-linear', coords: [v, v, v], alpha: 1 };
}

function resolveTargetSpaceJs(env) {
  const raw = String(env?.inputs?.['--gamut-target'] ?? '').trim().toLowerCase();
  if (TARGET_SPACES.includes(raw)) return raw;
  const media = env?.media ?? {};
  if (media['(color-gamut: rec2020)']) return 'rec2020';
  if (media['(color-gamut: p3)']) return 'display-p3';
  return 'srgb';
}

// Build a DAG node selecting `--gamut-target` across all 3 backends:
//   - class CSS & evalDag: `var(--gamut--tgt)` backed by typed `@property --gamut--tgt` + `@media (color-gamut)`
//     (works natively in Chrome, WebKit and Firefox with 0 @container and 0 if()!)
//   - Chrome @function (`forFn: true`): canonical `style(--_t: ...)` + `media(color-gamut: ...)` fallback
function buildTargetSelect(d, targetProp = '--gamut-target', forFn = false) {
  if (!forFn) {
    return d.raw('var(--gamut--tgt)', { kind: 'kw', ambient: ['--gamut-target'], jsEval: resolveTargetSpaceJs });
  }
  const screenSp = d.select([
    { cond: { kind: 'media', query: '(color-gamut: rec2020)' }, value: d.kw('rec2020') },
    { cond: { kind: 'media', query: '(color-gamut: p3)' }, value: d.kw('display-p3') },
  ], d.kw('srgb'));
  return d.select(
    TARGET_SPACES.map((sp) => ({ cond: { kind: 'style', prop: targetProp, value: sp }, value: d.kw(sp) })),
    screenSp,
  );
}

// Build the shared seed input `--gamut-in` with `oklch(--gamut-l, --gamut-c, --gamut-h)` fallback.
// Class mode reads through `--gamut--sd` so `.gamut-current` overrides the seed cleanly without cycles or SSA names.
function buildSeedInput(d, { forFn = false } = {}) {
  const inL = d.input('--gamut-l', { kind: 'num', defaultVal: 0.5 });
  const inC = d.input('--gamut-c', { kind: 'num', defaultVal: 0 });
  const inH = d.input('--gamut-h', { kind: 'num', defaultVal: 0 });
  const lchFb = d.color('oklch', [inL, inC, inH], 1);
  const raw = d.input('--gamut-in', { kind: 'color', fallback: lchFb, noneSafe: false, symbolic: true });
  return forFn ? raw : d.input('--gamut--sd', { kind: 'color', fallback: raw, noneSafe: false, symbolic: true });
}

// ---------------------------------------------------------------------------
// 1. fit-screen — Hybrid oklab hsc + equal-alpha deltaE_OK solver
// ---------------------------------------------------------------------------
// Uses 1x-fanout oklab hsc for the coarse bisections (keeping bare currentColor
// symbolic expansion under budget) and equal-alpha color-mix(in oklab, clip, neg)
// for the fine/secant/Newton evaluations where alpha = t_k cancels identically out
// of (L, a, b) -> ΔE_OK / 2 = hypot(l - .5, a, b) with zero hsc divisions, zero
// L/256 scaling, zero trig (sin/cos/atan2), and zero WebKit precision workaround.
export function shareScreen(sheet) {
  // With n=5, v0/none, pre-scaled v1, fused negLch, compact fRef and fused fitMapped,
  // every bound target fits under SIZE_LIMITS.bound['fit-screen'] (6,910 B) with zero
  // `--gamut--cs*` macro indirections across all 3 engines.
  return sheet;
}

export function buildFitScreenDag({ n = 5, aim = 0.01998, forFn = false } = {}) {
  const d = new Dag('fit-screen');
  const INV_U = 32;
  const halfAim = +(aim / 2).toPrecision(9);
  // Exact multiple of 0.002 (> 1/32 + 0.001 rounding of t_e) so both `t_e` and `otherT = t_e ± w2`
  // stay exact multiples of 0.002 -> exact in Firefox's 0.001 `color-mix()` alpha quantization!
  const w2 = n === 5 ? 0.032 : +(1 / 2 ** n).toPrecision(9);

  const inCol = buildSeedInput(d, { forFn });
  const inSafe = d.guardNoneHue(inCol, { preserveAlpha: false, preserveHdr: false });
  const tgt = buildTargetSelect(d, forFn ? '--_t' : '--gamut-target', forFn);
  const l = d.ch('l'), a = d.ch('a'), b = d.ch('b'), c = d.ch('c'), h = d.ch('h'), r = d.ch('r'), g = d.ch('g'), al = d.ch('alpha');

  // Pin target binding for WebKit/Firefox `--gamut--tgt`
  d.addModifier('.gamut-fit-screen', [{ name: '--gamut--tgt', node: d.input('--gamut-target', { kind: 'kw' }) }]);
  d.addKeyframe(CURRENT_KEYFRAME);

  // Source in OKLCH with x256 OKLab pre-scaling before OKLCH conversion so Chrome never
  // triggers its c < 0.015 powerless-hue bug on low-chroma sRGB/OKLab inputs.
  // Stored with `/none` alpha so every `atLch` mixes directly with `--gamut--v0` (0 wrapper ops),
  // and chroma capped at 1.65 (strictly above ProPhoto-RGB max C_jnd = 1.4404).
  const preLab = d.rel(inSafe, 'oklab', [d.clamp(0, l, 1), d.mul(a, 256), d.mul(b, 256)], d.sign(d.sub(d.mul(l, d.sub(1, l)), d.num(1e-6, 6))));
  const src = d.pin(
    d.rel(preLab, 'oklch', ['l', d.mul(d.min(d.num(1.65, 4), d.div(c, 256)), al), d.add(h, 0)], null),
    { name: '--gamut--c0', allowMissingAlpha: true, reason: 'fit-src' },
  );
  // Pre-scaled negated OKLab `(1-L)/32, -a, -b` (INV_U=32 keeps alpha >= 1/32 unclamped with 8x tighter WebKit precision)
  // so every `hsc` stage reads `--gamut--v1` directly with zero per-step `oklab(from v1 ...)` conversions.
  const nCol = d.pin(
    d.rel(src, 'oklab', [d.div(d.sub(1, l), INV_U), d.neg(a), d.neg(b)], 1),
    { name: '--gamut--c1', reason: 'fit-n' },
  );

  // OKLCH point scaling (1 calc per point, zero powerless-hue risk since src is already OKLCH).
  // `negLch` negates directly in the post-mix `oklch` (2 ops instead of 3).
  const atLch = (t) => d.rel(d.mix('oklch', src, t), 'oklch', ['l', d.mul(c, al), 'h'], 'alpha');
  const negLch = (t) => d.rel(d.mix('oklch', src, t), 'oklch', [d.sub(1, l), d.mul(c, al), d.add(h, 180)], 'alpha');
  const clipP = (p) => d.rel(p, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], 'alpha');

  // 1x-fanout oklab hsc for steps 1..n-2 + eNode (4 steps total for n=5; immune to Chrome's oklch powerless-hue bug on clipP)
  const unscale = (x) => d.div(d.div(x, al), al);
  const hsc = (col) => d.rel(col, 'oklab', [d.div(d.div(l, al), INV_U), unscale(a), unscale(b)], 'alpha');
  const testHsc = (p) => d.mix('oklab', hsc(clipP(p)), nCol);
  const helHsc = d.hypot(d.sub(d.mul(2 * INV_U, al, l), 1), d.mul(d.sub(d.mul(4, al), 2), al, c));
  const hstHsc = d.sign(d.sub(d.num(aim, 9), helHsc));

  // Equal-alpha ΔE_OK / 2 = hypot(l - .5, c) for step 0 + secant + same-side Newton
  const testLab = (t) => d.mix('oklab', clipP(atLch(t)), negLch(t));
  const halfDe = d.hypot(d.sub(l, 0.5), c);
  const hstA1 = d.sign(d.sub(d.num(halfAim, 9), halfDe));

  // Step 0 at literal t = 0.5 uses alpha = 1 deltaE_OK directly (`n0` reads `oklab` nCol -> 0 oklch->oklab conversion)
  const p0 = d.rel(src, 'oklch', ['l', d.mul(c, 0.5), 'h'], 1);
  const n0 = d.rel(nCol, 'oklab', [d.mul(l, INV_U), d.mul(a, 0.5), d.mul(b, 0.5)], 1);
  const step0 = d.rel(d.mix('oklab', clipP(p0), n0), 'oklch', [null, null, null], d.add(0.5, d.mul(0.25, hstA1)));

  // Steps 1..n-2 (3 x 1x-fanout hsc steps) + bracket endpoint eNode (pinned --gamut--c2: l = fe/2, c = t_4, h = none).
  // For n=5, step widths [0.124, 0.064, 0.032] (plus step0 0.25 and w2=0.032, sum = 0.502, gap-free)
  // keep every `t` an exact even thousandth so `(1 + t)/2` in every `testHsc` `color-mix()` is an exact
  // multiple of 0.001 -> zero cumulative Firefox alpha rounding across the entire bisection!
  const stepWs = n === 5 ? [0.124, 0.064, 0.032] : Array.from({ length: n - 2 }, (_, k) => +(0.5 / 2 ** (k + 2)).toPrecision(9));
  const coarse = d.loop(step0, (cur, k) => {
    const stepW = stepWs[k];
    return d.rel(testHsc(atLch(cur)), 'oklch', [null, null, null], d.add(d.sub(d.mul(2, al), 1), d.mul(d.num(stepW, 9), hstHsc)));
  }, n - 2);

  const halfHelHsc = d.hypot(d.sub(d.mul(INV_U, al, l), 0.5), d.mul(d.sub(d.mul(2, al), 1), al, c));
  const eNode = d.pin(
    d.rel(testHsc(atLch(coarse)), 'oklch', [halfHelHsc, d.sub(d.mul(2, al), 1), null], 1),
    { name: '--gamut--c2', reason: 'fit-e' },
  );

  // Adjacent bracket point + secant estimate b1 (l = t1, c = invChordHalf = w2/absHL, h = fRef/2, alpha = 1).
  // Kept opaque (/1) with full 24-bit float32 channels so Firefox's alpha quantization never touches f1 or fLo.
  const otherT = d.rel(
    eNode,
    'oklch',
    [null, null, null],
    d.clamp(d.num(0.002, 4), d.add(c, d.mul(d.num(w2, 9), d.sign(d.sub(d.num(halfAim, 9), l)))), 1),
  );
  const mixB1 = d.mix('oklch', eNode, d.rel(testLab(otherT), 'oklch', [null, null, halfDe], null));
  const absHL = d.max(d.num(1e-6, 6), d.abs(d.sub(h, l)));
  const t1Expr = d.round(
    d.max(d.num(0.002, 4), d.add(c, d.mul(d.num(w2, 9), d.clamp(-1, d.div(d.sub(d.num(halfAim, 9), l), absHL), 1)))),
    d.num(0.001, 4),
  );
  const invChordHalf = d.div(d.num(w2, 9), absHL);
  // Precompute `fRef/2` directly into `h` at `b1` (eliminates `refB2` in `out`!):
  // use `fLo/2` whenever `fLo/2 > 5e-5` (exact same-side secant when f1 < aim and bracketed secant when f1 > aim),
  // else `fHi/2` when `fLo = 0` (avoids the flat in-gamut segment). `c = invChordHalf >= 0.008 > 0`, so `h` is never powerless.
  const fLoHalf = d.min(l, h);
  const fRefHue = d.add(fLoHalf, d.mul(d.pos(d.sub(d.num(0.00005, 5), fLoHalf)), absHL));
  const b1Node = d.pin(
    d.rel(mixB1, 'oklch', [t1Expr, invChordHalf, fRefHue], 1),
    { name: '--gamut--c3', reason: 'fit-b1' },
  );

  // Final kink-aware secant refinement in full 24-bit float32 (zero alpha transport -> immune to Firefox alpha rounding):
  // `mixB2` puts `f1/2` into `l` alongside b1Node's `c = invChordHalf` and `h = fRef/2`, emits `1 + dt` in `c`,
  // and adds `b1Node.l = t1` to produce `t2`.
  const p1T = d.rel(b1Node, 'oklch', [null, null, null], 'l');
  const mixB2 = d.mix(
    'oklch',
    d.rel(b1Node, 'oklch', [null, 'c', 'h'], 1),
    d.rel(testLab(p1T), 'oklch', [halfDe, null, null], null),
  );
  const mult = d.clamp(d.num(0.2, 4), d.div(d.abs(d.sub(d.num(halfAim, 9), h)), d.max(d.num(1e-6, 6), d.abs(d.sub(l, h)))), 3);
  const dtExpr = d.clamp(d.num(-w2, 9), d.mul(d.sub(d.num(halfAim, 9), l), c, mult), d.num(w2, 9));
  const t2Mix = d.mix(
    'oklch',
    d.rel(b1Node, 'oklch', ['l', null, null], 1),
    d.rel(mixB2, 'oklch', [null, d.add(1, dtExpr), null], null),
  );
  const t2Raw = d.sub(d.add(l, c), 1);

  const clip = (v, alpha = 1) => d.rel(v, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], alpha);
  const clipped = d.pin(forFn ? clip(inSafe) : clip(inCol, d.zeroNone('alpha')),
    { name: 'clip', reason: 'fit-target-clip' });

  let fitMapped;
  if (forFn) {
    // Chrome/WebKit @function keeps full 24-bit float32 in alpha -> fused 1-mix atLch.
    const fitTFinal = d.rel(t2Mix, 'oklch', [null, null, null], d.clamp(d.num(0.0001, 4), t2Raw, 1));
    fitMapped = d.rel(d.mix('oklch', src, fitTFinal), 'oklch', ['l', d.mul(c, al), 'h'], 1);
  } else {
    const inFlag = d.rel(
      d.mix('oklab', clip(src), d.rel(nCol, 'oklab', [d.mul(l, INV_U), 'a', 'b'], 1)),
      'oklch',
      [null, null, null],
      d.add(0.5, d.mul(0.5, d.pos(d.sub(d.num(halfAim, 9), halfDe)))),
    );
    const ffFlag = d.select([{ cond: { kind: 'supports', feature: 'firefox' }, value: inFlag }], d.color('oklch', [null, null, null], 0.5));
    // Carry `t2` in `l` (full 24-bit float32 in Firefox too; `oklch` clamps `l` to [0,1] automatically).
    const fitTFinal = d.rel(
      d.mix('oklch', t2Mix, ffFlag),
      'oklch',
      [d.max(d.num(0.0001, 4), t2Raw, d.sub(d.mul(4, al), 3)), null, null],
      1,
    );
    const fitC = d.rel(
      d.mix('oklch', d.rel(src, 'oklch', [null, 'c', 'h'], 'alpha'), fitTFinal),
      'oklch',
      [null, d.mul(c, l), 'h'],
      1,
    );
    fitMapped = d.mix('oklch', d.rel(src, 'oklch', ['l', null, null], 'alpha'), fitC);
  }

  const fitOpaque = d.rel(fitMapped, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null);
  const fitAlphaCarry = d.rel(inCol, tgt, [null, null, null], d.add(0.5, d.mul(0.5, al)));
  const fitOut = d.rel(d.mix(tgt, fitOpaque, fitAlphaCarry), tgt, ['r', 'g', 'b'], d.sub(d.mul(2, al), 1));

  d.meta.projection = {
    first: clipped, input: d.rel(inSafe, tgt, ['r', 'g', 'b'], forFn ? 1 : d.zeroNone('alpha')),
    solution: forFn ? fitMapped : fitOut, shared: [src, nCol, eNode, b1Node],
  };
  d.output('--gamut-out', fitOut);
  return d;
}

// ---------------------------------------------------------------------------
// 2. screen-edge — 7-step midpoint bisection edge finder
// ---------------------------------------------------------------------------
export function buildScreenEdgeDag({ edgeL = 0.15, forFn = false } = {}) {
  const d = new Dag('screen-edge');
  const W0 = 1.5, NC = 7, NF1 = 7, NF2 = 7;
  const span1 = 0.0125, span2 = 0.05, padLo1 = 0.00636, padLo2 = 0.03086;

  const inCol = buildSeedInput(d, { forFn });
  const inGuard = d.guardNoneHue(inCol, { preserveAlpha: false, preserveHdr: false });
  const tgt = buildTargetSelect(d, forFn ? '--_t' : '--gamut-target', forFn);
  const l = d.ch('l'), a = d.ch('a'), b = d.ch('b'), c = d.ch('c'), h = d.ch('h'), al = d.ch('alpha');
  const r = d.ch('r'), g = d.ch('g');

  // Chrome 158 none-hue normalization on achromatic/low-chroma inputs (0 cost on WebKit/Firefox)
  const chromeCleanLab = d.rel(inCol, 'oklab', [
    'l',
    d.mul(a, d.pos(d.sub(d.hypot(a, b), d.num(0.0001, 4)))),
    d.mul(b, d.pos(d.sub(d.hypot(a, b), d.num(0.0001, 4)))),
  ], 1);
  const chromeSeSd = d.mix(
    'oklch',
    d.rel(inCol, 'oklch', ['l', 'c', 'h'], 1),
    d.rel(chromeCleanLab, 'oklch', ['l', 'c', 'h'], 1),
    { pA: 1, pB: 0 },
  );
  const seSd = d.select([
    { cond: { kind: 'supports', feature: 'alpha-not-firefox' }, value: chromeSeSd },
  ], inGuard);

  // FL5 <number> register for --gamut-rel (initial-value: 0 -> shifted by -1 so invalid falls back to 1 + 0 = 1)
  const relIn = d.input('--gamut-rel', { kind: 'num', defaultVal: 1 });
  const relM1 = d.pin(d.sub(relIn, 1), { name: '--gamut--n0', reason: 'fl5-rel-guard' });
  const relVal = d.add(1, relM1);

  d.addModifier('.gamut-screen-edge', [{ name: '--gamut--tgt', node: d.input('--gamut-target', { kind: 'kw' }) }]);
  d.addKeyframe(CURRENT_KEYFRAME);

  // Non-folded hue read `min(1e9, h)` resolves `none` hue to 0 per CSS Color 4 §4.4
  const resolvedH = d.min(d.num(1e9), h);

  const s1 = d.sign(d.sub(d.num(0.499999, 6), d.max(d.abs(d.sub(r, 0.5)), d.abs(d.sub(g, 0.5)), d.abs(d.sub(b, 0.5)))));
  const s2 = d.sign(d.sub(d.num(0.504, 4), d.max(d.sub(r, 0.5), d.abs(d.sub(g, 0.5)), d.abs(d.sub(b, 0.5)))));
  const s2f = d.sign(d.sub(d.num(0.499999, 6), d.max(d.sub(r, 0.5), d.abs(d.sub(g, 0.5)), d.abs(d.sub(b, 0.5)))));

  // Hybrid 0-mix OKLCh state-in-color coarse search + OKLCh color-mix fine bracket:
  // - Both c1 (8 steps, 0.768 -> 0.003) and c2 (7 steps, 0.768 -> 0.006) run 0-mix OKLCh SIC floored at 0.021
  //   (above Chrome's 0.02 powerless-hue cliff), deleting 14 color-mix()es + 14 wrappers with 0 hypot() and 0 div().
  // - Fine brackets (c1: span 0.025 / 8 steps -> 9.77e-5 from max(0, c - 0.021); c2: span 0.05 / 7 steps) stay in
  //   exact oklch color-mix() so low-chroma (<0.021), sRGB concave blue sliver, and ProPhoto sliver all stay exact.
  const inG = d.sub(d.min(r, g, b, d.sub(1, d.max(r, g, b))), d.num(1e-6, 1));
  const sicOklchStep = (cur, w, sExpr) => {
    const test = sExpr
      ? d.rel(cur, tgt, ['r', 'g', 'b'], d.add(0.5, d.mul(0.5, sExpr)))
      : d.rel(cur, tgt, ['r', 'g', 'b'], inG);
    const delta = sExpr
      ? d.mul(d.sub(d.mul(2, al), 1), d.num(w, 6))
      : d.sub(d.mul(d.sign(al), d.num(+(2 * w).toPrecision(6), 6)), d.num(w, 6));
    return d.rel(test, 'oklch', ['l', d.max(d.num(0.021, 3), d.add(c, delta)), 'h'], 1);
  };

  // Pin search origin (--gamut--c0)
  const src = d.pin(
    d.rel(seSd, 'oklch', [d.max(l, d.num(edgeL, 4)), 0, resolvedH], 1),
    { name: '--gamut--c0', reason: 'se-src' },
  );

  // Fine color-mix bracket helper (exact down to c = 0 with 0 hypot/div)
  const bisect = (baseRef, baseNoA, span, sExpr, nSteps) => {
    const init = d.rel(baseRef, 'oklch', ['l', d.add(c, d.num(+(span * 0.5).toPrecision(6), 6)), 'h'], 0.5);
    return d.loop(init, (cur, k) => {
      const step = +(0.5 / 2 ** (k + 1)).toPrecision(6);
      const pt = k === 0
        ? cur
        : d.rel(
            d.mix('oklch', baseNoA, d.rel(cur, 'oklch', [null, null, null], 'alpha')),
            'oklch',
            ['l', d.add(c, d.mul(d.num(span, 6), al)), 'h'],
            'alpha',
          );
      return d.rel(pt, tgt, [0, 0, 0], d.add(al, d.mul(sExpr, d.num(step, 6))));
    }, nSteps);
  };

  // Exit 1 (full cube s1): 8 coarse 0-mix OKLCh SIC steps + 8 fine color-mix steps (span 0.025 -> 9.77e-5)
  let c1Coarse = d.rel(src, 'oklch', ['l', d.num(0.768, 4), 'h'], 1);
  for (const w of [0.384, 0.192, 0.096, 0.048, 0.024, 0.012, 0.006, 0.003]) c1Coarse = sicOklchStep(c1Coarse, w, null);
  const c1Base = d.pin(
    d.rel(c1Coarse, 'oklch', ['l', d.max(0, d.sub(c, d.num(0.021, 3))), 'h'], 1),
    { name: '--gamut--c1', reason: 'se-c1' },
  );
  const c1NoA = d.rel(c1Base, 'oklch', ['l', 'c', 'h'], null);
  const c1 = d.rel(
    d.mix('oklch', c1NoA, d.rel(bisect(c1Base, c1NoA, 0.025, s1, 8), 'oklch', [null, null, null], 'alpha')),
    'oklch',
    [null, d.add(c, d.mul(d.num(0.025, 4), al)), null],
    null,
  );

  // Exit 2 (concave blue & ProPhoto sliver s2 -> s2f): keeps color-mix bracket so negative ProPhoto r never round-trips through oklch.
  const srcNoA = d.rel(src, 'oklch', ['l', 'c', 'h'], null);
  const eNode = d.pin(
    d.rel(
      d.mix('oklch', srcNoA, d.rel(bisect(src, srcNoA, W0, s2, NC), 'oklch', [null, null, null], 'alpha')),
      'oklch',
      ['l', d.max(0, d.sub(d.mul(d.num(W0, 4), al), d.num(padLo2, 6))), 'h'],
      1,
    ),
    { name: '--gamut--c2', reason: 'se-e' },
  );
  const eNoA = d.rel(eNode, 'oklch', ['l', 'c', 'h'], null);
  const c2Fine = d.rel(
    d.mix('oklch', eNoA, d.rel(bisect(eNode, eNoA, span2, s2f, NF2), 'oklch', [null, null, null], 'alpha')),
    'oklch',
    ['l', d.add(c, d.mul(d.num(span2, 6), al)), 'h'],
    1,
  );
  const c2Pt = d.rel(
    c2Fine,
    'oklch',
    ['l', d.max(0, d.sub(c, d.num(0.00025, 5))), 'h'],
    d.div(d.max(0, d.sub(c, d.num(0.00025, 5))), d.num(W0, 4)),
  );
  const c2Res = d.rel(
    d.rel(c2Pt, tgt, [0, 0, 0], d.mul(al, d.max(0, s1))),
    'oklch',
    ['alpha', null, null],
    1,
  );
  const b1Node = d.pin(d.mix('oklch', c2Res, c1), { name: '--gamut--c3', reason: 'se-b1' });

  // In-gamut lower bound + dark-cone scaling + high-chroma precision scale + alpha restore
  const inDiff = d.mix(
    'oklab',
    d.rel(seSd, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], 1),
    d.rel(seSd, 'oklab', [d.sub(1, l), d.neg(a), d.neg(b)], 1),
  );
  const inFlag = d.rel(
    inDiff,
    'oklch',
    [null, null, null],
    d.add(0.5, d.mul(0.5, d.pos(d.sub(d.num(0.0005, 4), d.hypot(d.sub(l, 0.5), c))))),
  );
  const inTest = d.rel(
    d.mix('oklch', d.rel(seSd, 'oklch', ['l', 'c', null], null), inFlag),
    'oklch',
    [null, null, d.min(150, d.mul(d.div(d.mul(c, d.max(l, d.num(edgeL, 4))), d.max(l, d.num(1e-6, 6))), d.sub(d.mul(2, al), 1), 100))],
    null,
  );
  const edgeC = d.rel(
    d.mix('oklch', b1Node, inTest),
    'oklch',
    [null, d.max(c, d.mul(l, d.num(W0, 4)), d.div(h, 100)), null],
    null,
  );
  const edgeRaw = d.rel(
    d.mix('oklch', d.rel(seSd, 'oklch', ['l', null, resolvedH], 1), edgeC),
    'oklch',
    ['l', d.mul(relVal, c, d.min(1, d.div(l, d.num(edgeL, 4))), d.pos(d.sub(d.mul(l, d.sub(1, l)), d.num(1e-6, 6)))), 'h'],
    1,
  );
  const edgeOpaque = d.rel(
    d.rel(
      d.rel(edgeRaw, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null),
      'oklab',
      ['l', d.mul(1000, a), d.mul(1000, b)],
      null,
    ),
    'oklch',
    ['l', d.div(c, 1000), 'h'],
    null,
  );
  const edgeOut = d.rel(
    d.mix('oklch', edgeOpaque, d.rel(inCol, 'oklch', [null, null, null], d.add(0.5, d.mul(0.5, al)))),
    'oklch',
    ['l', 'c', 'h'],
    d.sub(d.mul(2, al), 1),
  );
  d.output('--gamut-out', edgeOut);
  return d;
}

// ---------------------------------------------------------------------------
// 3. pipe — 64-combo (8x8) zero-@container zero-if() 2-stage runtime stage mux
// ---------------------------------------------------------------------------
function parsePipeOpIndex(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const s = String(raw).trim();
  const namedIdx = PIPE_V2_OPS.indexOf(s.replace(/^--gamut-op-/, ''));
  if (namedIdx >= 0) return namedIdx;
  const col = parseColor(s);
  if (!col) return 0;
  const lin = convertColor(col, 'srgb-linear');
  const b0 = (lin.coords[0] ?? 0) >= CONTRAST_Y_FLIP ? 1 : 0;
  const b1 = (lin.coords[1] ?? 0) >= CONTRAST_Y_FLIP ? 1 : 0;
  const b2 = (lin.coords[2] ?? 0) >= CONTRAST_Y_FLIP ? 1 : 0;
  return b0 | (b1 << 1) | (b2 << 2);
}

function parsePipeAmountPct(raw) {
  if (raw === undefined || raw === null || raw === '') return 0.25;
  const s = String(raw).trim();
  if (s.endsWith('%')) {
    const v = parseFloat(s);
    return Number.isFinite(v) ? v / 100 : 0.25;
  }
  const v = Number(s);
  return Number.isFinite(v) ? v : 0.25;
}

export function buildPipeDag() {
  const d = new Dag('pipe');
  const inCol = d.input('--gamut-in', { kind: 'color', defaultVal: 'transparent', noneSafe: true, symbolic: true });
  const sev = d.input('--gamut-severity', { kind: 'num', defaultVal: 1 });
  const r = d.ch('r'), g = d.ch('g'), b = d.ch('b');

  // Public op-token declarations on `.gamut-pipe` (matching stage-mux.mjs PIPE_V2_OPS)
  const modDecls = PIPE_V2_OPS.map((opName, i) => ({
    name: `--gamut-op-${opName}`,
    node: d.raw(opToken(i), { kind: 'color' }),
  }));

  const gateRgb = (cRef, mask) => {
    const cNode = d.nodes[cRef.id];
    const noA = (cNode.op === 'rel' && cNode.alpha === null)
      ? cRef
      : d.rel(cRef, 'srgb-linear', ['r', 'g', 'b'], null);
    return d.mix('srgb-linear', noA, mask);
  };
  const gateAlpha = (cRef, mask) => d.mix(
    'srgb-linear',
    d.rel(cRef, 'srgb-linear', ['alpha', 0, 0], null),
    mask,
  );

  const reduceTree = (leaves) => {
    let cur = leaves;
    while (cur.length > 1) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) {
        next.push(i + 1 < cur.length ? d.mix('srgb-linear', cur[i], cur[i + 1]) : cur[i]);
      }
      cur = next;
    }
    return cur[0];
  };

  // Build 8 stage operations in DAG IR for a given stage source node
  const buildStageOps = (srcRef, srcCssStr, evalSrcJs) => {
    const lum = d.add(d.mul(d.num(0.2126, 4), r), d.mul(d.num(0.7152, 4), g), d.mul(d.num(0.0722, 4), b));
    const rhDen = d.add(1, d.max(0, lum));
    const sevCl = d.clamp(0, sev, 1);
    const chRgb = [r, g, b];
    const deutanChs = MACHADO_MATRICES.deutan.map((row, i) => {
      const terms = [];
      for (let j = 0; j < 3; j++) {
        if (j === i) continue;
        terms.push(d.mul(d.num(+row[j].toPrecision(4), 4), d.sub(chRgb[j], chRgb[i])));
      }
      return d.clamp(0, d.add(chRgb[i], d.mul(sevCl, d.add(...terms))), 1);
    });

    return [
      srcRef, // 0: pass
      d.rel(srcRef, 'srgb', [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null), // 1: fit-srgb
      d.rel(srcRef, 'display-p3', [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null), // 2: fit-p3
      d.rel(srcRef, 'srgb-linear', [d.div(r, rhDen), d.div(g, rhDen), d.div(b, rhDen)], null), // 3: hdr-reinhard
      d.rel(srcRef, 'srgb-linear', deutanChs, null), // 4: cvd-deutan
      d.mat3(srcRef, RELIGHT_MATRICES.a.eye, { space: 'xyz-d65', alpha: null, minSf: 5 }), // 5: relight-a
      // 6: tint (reads percentage --gamut-pipe-amount, default 25%)
      d.raw(`color-mix(in oklab, white var(--gamut-pipe-amount, 25%), ${srcCssStr})`, {
        kind: 'color',
        symbolic: true,
        jsEval: (env) => {
          const sCol = evalSrcJs(env);
          if (!sCol) return null;
          const p = parsePipeAmountPct(env?.inputs?.['--gamut-pipe-amount']);
          return mixColors('oklab', { space: 'srgb', coords: [1, 1, 1], alpha: 1 }, sCol, p, null);
        },
      }),
      // 7: contrast-text
      d.raw(`contrast-color(${srcCssStr})`, {
        kind: 'color',
        symbolic: true,
        jsEval: (env) => evalContrastColorJs(evalSrcJs(env)),
      }),
    ];
  };

  const buildStage = (stage, opProp, srcRef, srcCssStr, evalSrcJs) => {
    // Decode the 3-bit operation code in a single relative-color evaluation matching contrast-color()'s
    // exact luminance flip threshold (CONTRAST_Y_FLIP), packing 7 - op into r.
    const token = d.input(opProp, { kind: 'color', defaultVal: 'black', noneSafe: true });
    const bitOf = (ch) => d.max(0, d.sign(d.sub(ch, d.num(CONTRAST_Y_FLIP, 8))));
    const code = d.pin(
      d.rel(token, 'srgb-linear', [d.sub(7, d.add(bitOf(r), d.mul(2, bitOf(g)), d.mul(4, bitOf(b)))), 0, 0], 1),
      { name: `--gamut--c${stage}`, reason: 'pipe-operation' },
    );
    // An invalid operation must still invalidate the stage even when
    // the registered code falls back to transparent. Validate it once.
    const guarded = d.mix('srgb-linear', code, token, { pB: 0 });
    // Relative alpha clamps to [0,1]. Only distance zero passes the gate.
    const distance = i => d.abs(d.sub(r, 7 - i));
    const ops = buildStageOps(srcRef, srcCssStr, evalSrcJs);
    const weights = ops.map((_, i) =>
      d.rel(i ? code : guarded, 'srgb-linear', [null, null, null], d.sub(1, distance(i))));
    const rgbRoot = reduceTree(ops.map((opRef, i) => gateRgb(opRef, weights[i])));
    const notW6 = d.rel(code, 'srgb-linear', [null, null, null], distance(6));
    // Fast alpha mux: only op 6 (tint) alters alpha relative to srcRef
    const aMux = d.mix('srgb-linear', gateAlpha(srcRef, notW6), gateAlpha(ops[6], weights[6]));
    return d.mix(
      'srgb-linear',
      d.rel(rgbRoot, 'srgb-linear', ['r', 'g', 'b'], null),
      d.rel(aMux, 'srgb-linear', [null, null, null], 'r'),
    );
  };

  const evalInJs = (env) => {
    const res = evalDag(d, inCol.id, env);
    return res.ok ? res.value : null;
  };
  const stage1Raw = buildStage('1', '--gamut-op-1', inCol, 'var(--gamut-in, transparent)', evalInJs);
  const pv1 = d.pin(stage1Raw, { name: '--gamut--c0', reason: 'pipe-stage1' });

  const evalPv1Js = (env) => {
    const res = evalDag(d, pv1.id, env);
    return res.ok ? res.value : null;
  };
  const stage2Out = buildStage('2', '--gamut-op-2', pv1, 'var(--gamut--c0)', evalPv1Js);

  d.addModifier('.gamut-pipe', modDecls);
  d.output('--gamut-out', stage2Out);
  return d;
}

// ---------------------------------------------------------------------------
// 4. check — 0-calc() same-element 6-target perceptual in-gamut detector
// ---------------------------------------------------------------------------
export function buildCheckDag() {
  const d = new Dag('check');
  d.addModifier('.gamut-check', [{ name: '--gamut--tgt', node: d.input('--gamut-target', { kind: 'kw' }) }]);

  const faceLoCss = (ch) =>
    `contrast-color(color-mix(in srgb-linear, color(from var(--gamut-in) var(--gamut--tgt) ${ch} ${ch} ${ch} / 1) 10%, color(srgb-linear .201 .201 .201) 90%))`;
  const faceHiCss = (ch) =>
    `contrast-color(color-mix(in srgb-linear, color(from var(--gamut-in) var(--gamut--tgt) ${ch} ${ch} ${ch} / 1) 10%, color(srgb-linear .085 .085 .085) 90%))`;

  const mloCss = `color-mix(in srgb-linear, color-mix(in srgb-linear, ${faceLoCss('r')} 50%, ${faceLoCss('g')} 50%) 66.67%, ${faceLoCss('b')} 33.33%)`;
  const mhiCss = `color-mix(in srgb-linear, color-mix(in srgb-linear, ${faceHiCss('r')} 50%, ${faceHiCss('g')} 50%) 66.67%, ${faceHiCss('b')} 33.33%)`;
  const lokCss = `contrast-color(${mloCss})`;
  const hfCss = `contrast-color(color-mix(in srgb-linear, ${mhiCss} 22%, black 78%))`;
  const excCss = `color-mix(in srgb-linear, ${lokCss} 25%, black 75%)`;
  const inhCss = `color(from ${hfCss} srgb-linear 0 0 0 / r)`;
  const outCss = `contrast-color(color-mix(in srgb-linear, ${excCss} 50%, ${inhCss} 50%))`;

  const evalCheckJs = (env) => {
    const rawIn = env?.inputs?.['--gamut-in'];
    const src = parseColor(rawIn);
    if (!src) return null;
    const sp = resolveTargetSpaceJs(env);
    const inTgt = convertColor(src, sp);
    const chProj = (v) => {
      const grayTgt = { space: sp, coords: [v ?? 0, v ?? 0, v ?? 0], alpha: 1 };
      return convertColor(grayTgt, 'srgb-linear');
    };
    const biasLo = { space: 'srgb-linear', coords: [0.201, 0.201, 0.201], alpha: 1 };
    const biasHi = { space: 'srgb-linear', coords: [0.085, 0.085, 0.085], alpha: 1 };
    const black = { space: 'srgb-linear', coords: [0, 0, 0], alpha: 1 };

    const lo = inTgt.coords.map((v) => evalContrastColorJs(mixColors('srgb-linear', chProj(v), biasLo, 0.1, 0.9)));
    const hi = inTgt.coords.map((v) => evalContrastColorJs(mixColors('srgb-linear', chProj(v), biasHi, 0.1, 0.9)));
    const mlo = mixColors('srgb-linear', mixColors('srgb-linear', lo[0], lo[1], 0.5, 0.5), lo[2], 0.6667, 0.3333);
    const mhi = mixColors('srgb-linear', mixColors('srgb-linear', hi[0], hi[1], 0.5, 0.5), hi[2], 0.6667, 0.3333);
    const lok = evalContrastColorJs(mlo);
    const hf = evalContrastColorJs(mixColors('srgb-linear', mhi, black, 0.22, 0.78));
    const exc = mixColors('srgb-linear', lok, black, 0.25, 0.75);
    const inh = { space: 'srgb-linear', coords: [0, 0, 0], alpha: hf.coords[0] ?? 0 };
    const res = evalContrastColorJs(mixColors('srgb-linear', exc, inh, 0.5, 0.5));
    return convertColor(res, 'srgb');
  };

  const out = d.raw(outCss, {
    kind: 'color',
    ambient: ['--gamut-target'],
    symbolic: true,
    jsEval: evalCheckJs,
  });
  d.output('--gamut-in-gamut', out);
  return d;
}

// ---------------------------------------------------------------------------
// 5. alpha — CSS Color 5 alpha() + HDR-safe WebKit Q3 guard
// ---------------------------------------------------------------------------
export function buildAlphaDag({ forFn = false } = {}) {
  const d = new Dag('alpha');
  const rawIn = d.input('--gamut-in', { kind: 'color', noneSafe: false, symbolic: true });
  if (!forFn) {
    d.addModifier('.gamut-alpha', [{ name: '--gamut--cq-in', node: rawIn }]);
  }
  const inForGuard = forFn ? rawIn : d.input('--gamut--cq-in', { kind: 'color', fallback: rawIn, noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(inForGuard, { preserveAlpha: true, preserveHdr: true });
  const alphaVal = d.input('--gamut-alpha-value', { kind: 'num', fallback: d.ch('alpha') });

  const nativeIn = forFn
    ? d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true })
    : d.input('--gamut--al-in', { kind: 'color', fallback: rawIn, noneSafe: false, symbolic: true });
  const nativeAlpha = d.alphaFn(nativeIn, alphaVal);
  const webkitFallback = d.rel(inSafe, 'srgb', ['r', 'g', 'b'], alphaVal);
  const out = d.select([{ cond: { kind: 'supports', feature: 'not-native-alpha' }, value: webkitFallback }], nativeAlpha);
  d.output('--gamut-out', out);
  return d;
}

// ---------------------------------------------------------------------------
// 6. color-equal — CSS Color 4 §12 equality with Firefox 10-arg mixN + readback
// ---------------------------------------------------------------------------
const EQ_PROBES = [
  ['srgb', [7, 7, 7]],
  ['hsl', [77, 77, 77]],
  ['hwb', [77, 31, 18]],
];

const FF_EQ_PROBES = [
  ['srgb', [7, 7, 7]],
  ['display-p3', [7, 7, 7]],
  ['srgb-linear', [7, 7, 7]],
  ['rec2020', [7, 7, 7]],
  ['a98-rgb', [7, 7, 7]],
  ['prophoto-rgb', [7, 7, 7]],
  ['xyz-d65', [7, 7, 7]],
  ['xyz-d50', [7, 7, 7]],
  ['hsl', [77, 77, 77]],
  ['hwb', [77, 31, 18]],
];

export function buildColorEqualDag() {
  const d = new Dag('color-equal');
  const eqA = d.input('--gamut-equal-a', { kind: 'color', noneSafe: true, symbolic: true });
  const eqB = d.input('--gamut-equal-b', { kind: 'color', noneSafe: true, symbolic: true });
  const l = d.ch('l'), a = d.ch('a'), b = d.ch('b'), al = d.ch('alpha');

  const probeQ = (sp) => d.color(sp, [null, null, null], d.num(0.314, 4));
  const probeP = (sp, coords) => d.color(sp, coords.map((v) => d.num(v, 4)), sp === 'oklab' ? d.num(0.314, 4) : 1);
  const fill2 = (x, sp, coords) => d.mix(sp, d.mix(sp, x, probeQ(sp)), probeP(sp, coords), { pB: 0 });
  const fill3 = (x, sp, coords) => d.mixN(sp, [x, probeQ(sp), { color: probeP(sp, coords), pct: 0 }]);

  const andFlags = (fs) => {
    let cur = fs;
    while (cur.length > 1) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) {
        next.push(i + 1 < cur.length ? d.mix('oklab', cur[i], cur[i + 1]) : cur[i]);
      }
      cur = next;
    }
    return cur[0];
  };

  const pOk = [0.314, 7, 7];
  const oa2 = fill2(eqA, 'oklab', pOk);
  const ob2 = fill2(eqB, 'oklab', pOk);
  const pa2 = andFlags(EQ_PROBES.map(([sp, cs]) => fill2(eqA, sp, cs)));
  const pb2 = andFlags(EQ_PROBES.map(([sp, cs]) => fill2(eqB, sp, cs)));
  const selectFf = (ffVal, stdVal) => d.select([
    { cond: { kind: 'supports', feature: 'firefox' }, value: ffVal },
  ], stdVal);
  const oa = selectFf(fill3(eqA, 'oklab', pOk), oa2);
  const ob = selectFf(fill3(eqB, 'oklab', pOk), ob2);
  const pa = selectFf(d.mixN('oklab', FF_EQ_PROBES.map(([sp, cs]) => fill3(eqA, sp, cs))), pa2);
  const pb = selectFf(d.mixN('oklab', FF_EQ_PROBES.map(([sp, cs]) => fill3(eqB, sp, cs))), pb2);

  const diffLab = (x, y) => d.mix(
    'oklab',
    d.rel(x, 'oklab', ['l', 'a', 'b'], 1),
    d.rel(y, 'oklab', [d.sub(1, l), d.neg(a), d.neg(b)], 1),
  );
  const diffAl = (x, y, chs) => d.rel(
    d.mix('oklab', d.rel(x, 'oklab', [0, 'alpha', 0], 1), d.rel(y, 'oklab', [0, d.neg(al), 0], 1)),
    'oklab',
    chs,
    1,
  );

  const maxDiff = d.max(d.abs(d.sub(l, 0.5)), d.abs(a), d.abs(b));
  const chL = d.rel(diffLab(oa, ob), 'oklab', [d.mul(4, maxDiff), 0, 0], 1);
  const chA = d.rel(diffLab(pa, pb), 'oklab', [0, d.mul(d.num(0.04, 4), maxDiff), 0], 1);
  const dAO = diffAl(oa, ob, [0, 0, d.mul(4, d.abs(a))]);
  const dA = diffAl(eqA, eqB, [0, d.mul(4, d.abs(a)), 0]);

  const eqRaw = d.rel(
    d.mix('oklab', d.mix('oklab', chL, chA), d.mix('oklab', dAO, dA)),
    'oklab',
    [d.clamp(0, d.add(d.sign(d.sub(d.num(0.000005, 6), d.max(l, a, b))), 1), 1), 0, 0],
    1,
  );
  const eq0 = d.pin(eqRaw, { name: '--gamut--ce0', reason: 'color-equal-readback' });
  d.output('--gamut-equal', d.readback(eq0, 'oklab(1 0 0)', d.num(1), d.num(0)));
  return d;
}

// ---------------------------------------------------------------------------
// 7. light-dark — native light-dark() with registered inherited tokens
// ---------------------------------------------------------------------------
export function buildLightDarkDag() {
  const d = new Dag('light-dark');
  const light = d.input('--gamut-light', { kind: 'color', noneSafe: true, symbolic: true });
  const dark = d.input('--gamut-dark', { kind: 'color', noneSafe: true, symbolic: true });
  d.output('--gamut-out', d.lightDark(light, dark));
  return d;
}

// ---------------------------------------------------------------------------
// 8. adapt — CIE Bradford chromatic adaptation (with optional shared WebKit guard)
// ---------------------------------------------------------------------------
export function buildAdaptDag({ sharedGuard = false, forFn = false } = {}) {
  const d = new Dag('adapt');

  const wpNodes = {};
  for (const id of ADAPT_ILLUMINANTS) {
    const [x, y, z] = WHITE_POINTS_XYZ[id];
    const tok = d.color('xyz-d65', [d.num(x, 5), d.num(y, 5), d.num(z, 5)], 1);
    d.addRootToken(`--gamut-${id}`, tok);
    wpNodes[id] = tok;
  }

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  if (!forFn) {
    d.addModifier('.gamut-adapt', [{ name: '--gamut--cq-in', node: rawIn }]);
  }
  const inForGuard = forFn ? rawIn : d.input('--gamut--cq-in', { kind: 'color', fallback: d.input('--gamut-in', { kind: 'color', noneSafe: false, symbolic: true }), noneSafe: false, symbolic: true });
  const inSafe = sharedGuard
    ? d.select([{ cond: { kind: 'supports', feature: 'not-alpha' }, value: d.raw('var(--gamut--cq-in)', { kind: 'color', symbolic: true }) }], rawIn)
    : d.guardNoneHue(inForGuard, { preserveAlpha: true, preserveHdr: true });
  const fromIn = d.input('--gamut-from', { kind: 'color', fallback: wpNodes.d65, noneSafe: true, symbolic: false });
  const toIn = d.input('--gamut-to', { kind: 'color', fallback: wpNodes.d50, noneSafe: true, symbolic: false });

  const cone = d.pin(
    d.mat3(inSafe, BRADFORD_FWD, { space: 'xyz-d65', alpha: 1, minSf: 6 }),
    { name: '--gamut--c1', reason: 'adapt-cone' },
  );

  const coneRow = (row) => {
    const kw = SPACE_CHANNELS['xyz-d65'];
    return d.add(...row.map((k, j) => d.mul(d.num(k, 6), d.ch(kw[j]))));
  };
  const toLog = d.rel(toIn, 'xyz-d65', BRADFORD_FWD.map((r) => d.log(d.max(d.num(1e-30), coneRow(r)))), 1);
  const fromLog = d.rel(fromIn, 'xyz-d65', BRADFORD_FWD.map((r) => d.neg(d.log(d.max(d.num(1e-30), coneRow(r))))), 1);
  const gain = d.pin(
    d.rel(d.mix('xyz-d65', toLog, fromLog), 'xyz-d65', [
      d.exp(d.mul(2, d.ch('x'))),
      d.exp(d.mul(2, d.ch('y'))),
      d.exp(d.mul(2, d.ch('z'))),
    ], 1),
    { name: '--gamut--c0', reason: 'adapt-gain' },
  );

  const negGain = d.rel(gain, 'xyz-d65', [d.neg(d.ch('x')), d.neg(d.ch('y')), d.neg(d.ch('z'))], 1);
  const sp = d.rel(d.mix('xyz-d65', cone, gain), 'xyz-d65', [
    d.mul(2, d.ch('x'), d.ch('x')),
    d.mul(2, d.ch('y'), d.ch('y')),
    d.mul(2, d.ch('z'), d.ch('z')),
  ], 1);
  const sm = d.rel(d.mix('xyz-d65', cone, negGain), 'xyz-d65', [
    d.mul(-2, d.ch('x'), d.ch('x')),
    d.mul(-2, d.ch('y'), d.ch('y')),
    d.mul(-2, d.ch('z'), d.ch('z')),
  ], 1);

  const xyzOut = d.mat3(d.mix('xyz-d65', sp, sm), BRADFORD_INV, { space: 'xyz-d65', alpha: null, minSf: 6 });
  const alphaCarry = d.rel(rawIn, 'xyz-d65', [null, null, null], d.add(0.5, d.mul(0.5, d.ch('alpha'))));
  d.output('--gamut-out', d.rel(d.mix('xyz-d65', xyzOut, alphaCarry), 'xyz-d65', ['x', 'y', 'z'], d.sub(d.mul(2, d.ch('alpha')), 1)));
  return d;
}

// ---------------------------------------------------------------------------
// 9. kelvin — CIE 1931 Planckian locus (1,000–25,000 K) + Ohno (2014) Duv tint
// ---------------------------------------------------------------------------
const KELVIN_U = Object.freeze([0.1813, 0.207, 1.17, 1.09, 1.39]);
const KELVIN_V = Object.freeze([0.2617, 0.1937, 2.109, -0.3595, 6.586]);
const KELVIN_DU = Object.freeze([
  +(KELVIN_U[1] - KELVIN_U[0] * KELVIN_U[3]).toFixed(6),
  +(2 * (KELVIN_U[2] - KELVIN_U[0] * KELVIN_U[4])).toFixed(6),
  +(KELVIN_U[2] * KELVIN_U[3] - KELVIN_U[1] * KELVIN_U[4]).toFixed(6),
]);
const KELVIN_DV = Object.freeze([
  +(KELVIN_V[1] - KELVIN_V[0] * KELVIN_V[3]).toFixed(6),
  +(2 * (KELVIN_V[2] - KELVIN_V[0] * KELVIN_V[4])).toFixed(6),
  +(KELVIN_V[2] * KELVIN_V[3] - KELVIN_V[1] * KELVIN_V[4]).toFixed(6),
]);

export function buildKelvinDag() {
  const d = new Dag('kelvin');
  const tempIn = d.input('--gamut-temp', { kind: 'num', defaultVal: 6500 });
  const duvIn = d.input('--gamut-duv', { kind: 'num', defaultVal: 0 });
  const x = d.ch('x'), y = d.ch('y');

  const mired = d.div(1000, d.clamp(1000, tempIn, 25000));
  const kvX = d.pin(d.color('xyz-d65', [mired, 0, 0], 1), { name: '--gamut--c0', reason: 'kelvin-mired' });
  const den = (c) => d.add(1, d.mul(x, d.add(d.num(c[3], 4), d.mul(x, d.num(c[4], 4)))));
  const rat = (c) => d.div(
    d.add(d.num(c[0], 4), d.mul(x, d.add(d.num(c[1], 4), d.mul(x, d.num(c[2], 4))))),
    den(c),
  );
  const drat = (dc, c) => d.div(
    d.add(d.num(dc[0], 6), d.mul(x, d.add(d.num(dc[1], 6), d.mul(x, d.num(dc[2], 6))))),
    d.mul(den(c), den(c)),
  );
  const uv0 = d.rel(kvX, 'xyz-d65', [rat(KELVIN_U), rat(KELVIN_V), 0], 1);
  const tan = d.rel(kvX, 'xyz-d65', [drat(KELVIN_DU, KELVIN_U), drat(KELVIN_DV, KELVIN_V), 0], 1);
  const dl = d.div(d.clamp(d.num(-0.05, 4), duvIn, d.num(0.05, 4)), d.max(d.num(1e-9), d.hypot(x, y)));
  const stepN = d.rel(tan, 'xyz-d65', [d.mul(d.neg(dl), y), d.mul(dl, x), 0], 1);
  const halfUv = d.mix('xyz-d65', uv0, stepN);
  const safeY = d.max(d.num(0.025, 4), y);
  const out = d.rel(halfUv, 'xyz-d65', [
    d.div(d.mul(1.5, x), safeY),
    1,
    d.sub(d.div(d.sub(2, x), d.mul(2, safeY)), 5),
  ], 1);
  d.output('--gamut-out', out);
  return d;
}

// Helper for compact CSS formatting of 3x3 XYZ matrix rows in fast-path rules.
const fmtMatRows = (m) => m.map((row) =>
  `calc(${row.map((v, j) => `${j ? (v < 0 ? ' - ' : ' + ') : (v < 0 ? '-' : '')}${Math.abs(v)} * ${'xyz'[j]}`).join('')})`,
).join(' ');

// Lazy if(style()) 2-stage dispatch for .gamut-pipe on Chrome 159 / WebKit 27.2:
// evaluates 1 op per stage instead of all 8 ops + 22 color-mix() mux trees.
function pipeLazyIfCss() {
  const relightRows = fmtMatRows(RELIGHT_MATRICES.a.eye.map((row) => row.map((v) => +v.toPrecision(5))));
  const deutanRows = MACHADO_MATRICES.deutan.map((row, i) => {
    const ch = 'rgb'[i];
    const terms = row.map((v, j) => (j === i ? null : `${v < 0 ? '- ' : '+ '}${Math.abs(+v.toPrecision(4))} * (${'rgb'[j]} - ${ch})`)).filter(Boolean).join(' ').replace(/^\+\s*/, '');
    return `clamp(0, ${ch} + clamp(0, var(--gamut-severity, 1), 1) * (${terms}), 1)`;
  }).join(' ');
  const aGate = (aSrc) =>
    `color-mix(in srgb-linear, color-mix(in srgb-linear, color(from ${aSrc} srgb-linear alpha 0 0 / none), color(srgb-linear none none none / 1)), color-mix(in srgb-linear, color(srgb-linear 1 0 0 / none), color(srgb-linear none none none / 0)))`;
  const wrapAlpha = (rgbExpr, aSrc) =>
    `color-mix(in srgb-linear, color(from ${rgbExpr} srgb-linear r g b / none), color(from ${aGate(aSrc)} srgb-linear none none none / r))`;
  const stageOps = (src) => {
    const tint = `color-mix(in oklab, white var(--gamut-pipe-amount, 25%), ${src})`;
    return [
      wrapAlpha(`color(from ${src} srgb-linear calc(r + 0) calc(g + 0) calc(b + 0) / none)`, src),
      wrapAlpha(`color(from ${src} srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)`, src),
      wrapAlpha(`color(from ${src} display-p3 clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)`, src),
      wrapAlpha(`color(from ${src} srgb-linear calc(r / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) calc(g / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) calc(b / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) / none)`, src),
      wrapAlpha(`color(from ${src} srgb-linear ${deutanRows} / none)`, src),
      wrapAlpha(`color(from ${src} xyz-d65 ${relightRows} / none)`, src),
      wrapAlpha(tint, tint),
      wrapAlpha(`contrast-color(${src})`, src),
    ];
  };
  const stageIf = (stage, codeVar, opProp, src) => {
    const ops = stageOps(src);
    const decls = [];
    const branches = ops.map((expr, i) => {
      const v = `--gamut--dp-${stage}-${i}`;
      decls.push(`${v}: ${expr};`);
      return `style(${codeVar}: color(srgb-linear ${7 - i} 0 0)): var(${v})`;
    }).join('; ');
    return { decls, expr: `if(${branches}; else: var(${opProp}))` };
  };
  const s1 = stageIf('s1', '--gamut--c1', '--gamut-op-1', 'var(--gamut-in, transparent)');
  const s2 = stageIf('s2', '--gamut--c2', '--gamut-op-2', 'var(--gamut--c0)');
  return `${IF_SUPPORTS} {\n  .gamut-pipe {\n    ${s1.decls.join('\n    ')}\n    ${s2.decls.join('\n    ')}\n    --gamut--c0: ${s1.expr};\n    --gamut-out: ${s2.expr};\n  }\n}`;
}

// Fast 1-hop D65<->D50 Bradford matrix path for .gamut-adapt on Chrome 159 / WebKit 27.2.
const ADAPT_D65_D50 = [[1.04793, 0.022947, -0.050192], [0.029628, 0.990434, -0.017074], [-0.009243, 0.015055, 0.751874]];
const ADAPT_D50_D65 = [[0.955473, -0.023098, 0.063259], [-0.02837, 1.009995, 0.021041], [0.012314, -0.020508, 1.330366]];

function adaptFastIfCss(baseCss) {
  const m6550 = fmtMatRows(ADAPT_D65_D50);
  const m5065 = fmtMatRows(ADAPT_D50_D65);
  const getDecl = (prop) => {
    const m = baseCss.match(new RegExp(`${prop}:\\s*([^;]+);`));
    return m ? m[1].trim() : null;
  };
  const c0 = getDecl('--gamut--c0');
  const c1 = getDecl('--gamut--c1');
  const out = getDecl('--gamut-out');
  if (!c0 || !c1 || !out) return '';
  const d65 = 'color(xyz-d65 0.95046 1 1.0891)';
  const d50 = 'color(xyz-d65 0.9643 1 0.8251)';
  const fTok = `if(style(--gamut-from: ${d65}): d65; style(--gamut-from: ${d50}): d50; style(--gamut-from): custom; else: d65)`;
  const tTok = `if(style(--gamut-to: ${d65}): d65; style(--gamut-to: ${d50}): d50; style(--gamut-to): custom; else: d50)`;
  const modeExpr = 'if(style(--gamut--ad-ft: d65 d50): d65-d50; style(--gamut--ad-ft: d50 d65): d50-d65; else: custom)';
  const fast6550 = `color(from var(--gamut--ad-qg0) xyz-d65 ${m6550} / alpha)`;
  const fast5065 = `color(from var(--gamut--ad-qg0) xyz-d65 ${m5065} / alpha)`;
  return `${IF_SUPPORTS} {\n  .gamut-adapt {\n    --gamut--ad-f: ${fTok};\n    --gamut--ad-t: ${tTok};\n    --gamut--ad-ft: var(--gamut--ad-f) var(--gamut--ad-t);\n    --gamut--ad-mode: ${modeExpr};\n    --gamut--ad-g: ${c0};\n    --gamut--ad-c: ${c1};\n    --gamut--ad-o: ${out};\n    --gamut--ad-f1: ${fast6550};\n    --gamut--ad-f2: ${fast5065};\n    --gamut--c0: if(style(--gamut--ad-mode: custom): var(--gamut--ad-g); else: initial);\n    --gamut--c1: if(style(--gamut--ad-mode: custom): var(--gamut--ad-c); else: initial);\n    --gamut-out: if(style(--gamut--ad-mode: d65-d50): var(--gamut--ad-f1); style(--gamut--ad-mode: d50-d65): var(--gamut--ad-f2); else: var(--gamut--ad-o));\n  }\n}`;
}

// Fast 2-hop Duv=0 Planckian path for .gamut-kelvin on Chrome 159 / WebKit 27.2.
function kelvinFastIfCss(baseCss) {
  const [u0, u1, u2, ud1, ud2] = KELVIN_U;
  const [v0, v1, v2, vd1, vd2] = KELVIN_V;
  const uExpr = `calc((${u0} + x * (${u1} + x * ${u2})) / (1 + x * (${ud1} + x * ${ud2})))`;
  const vExpr = `calc((${v0} + x * (${v1} + x * ${v2})) / (1 + x * (${vd1} + x * ${vd2})))`;
  const fastOut = `color(from color(from color(xyz-d65 calc(1000 / clamp(1000, var(--gamut-temp, 6500), 25000)) 0 0) xyz-d65 ${uExpr} ${vExpr} 0) xyz-d65 calc(1.5 * x / max(0.025, y)) 1 calc((4 - x) / (2 * max(0.025, y)) - 5))`;
  const getDecl = (prop) => {
    const m = baseCss.match(new RegExp(`${prop}:\\s*([^;]+);`));
    return m ? m[1].trim() : null;
  };
  const c0 = getDecl('--gamut--c0');
  const out = getDecl('--gamut-out');
  if (!c0 || !out) return '';
  return `${IF_SUPPORTS} {\n  .gamut-kelvin {\n    --gamut--kv-d: var(--gamut-duv, 0);\n    --gamut--kv-x: ${c0};\n    --gamut--kv-f: ${fastOut};\n    --gamut--kv-s: ${out};\n    --gamut--c0: if(style(--gamut--kv-d: 0): initial; else: var(--gamut--kv-x));\n    --gamut-out: if(style(--gamut--kv-d: 0): var(--gamut--kv-f); else: var(--gamut--kv-s));\n  }\n}`;
}

// ---------------------------------------------------------------------------
// Bundle Registry & Compiler Entry Points
// ---------------------------------------------------------------------------
export function buildCoreDags({ sharedGuard = false } = {}) {
  const td = hwTargetDispatch();
  const entries = [
    [
      'fit-screen',
      {
        dag: buildFitScreenDag(),
        scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 4 },
        clsOpts: {
          selector: '.gamut-fit-screen',
          hueRegister: { name: '--gamut--res', source: SEED },
          prefix: '--gamut--fs-',
          publicRegisters: [PUBLIC_OUT],
          extraRegisters: CURRENT_REGISTERS,
          targetDispatchCss: td.cssHead,
          extraRules: [
            `${NOT_FIREFOX_SUPPORTS} {\n  .gamut-fit-screen.gamut-current { animation: gamut-current-in 1s linear paused; --gamut--sd: var(--gamut--res); }\n  :where(.gamut-fit-screen.gamut-current) { color: inherit; }\n}`,
          ],
        },
        fnOpts: {
          fnName: '--gamut-fit-screen',
          normalizeHue: APPLE_SYSTEM_FONT,
          args: ['--gamut-in', '--_t: var(--gamut-target, screen)'],
          fallback: 'var(--gamut-in)',
          fnDag: buildFitScreenDag({ forFn: true }),
        },
      },
    ],
    [
      'screen-edge',
      {
        dag: buildScreenEdgeDag(),
        scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 5 },
        clsOpts: {
          selector: '.gamut-screen-edge',
          hueRegister: { name: '--gamut--res', source: SEED, normalizeLab: true },
          prefix: '--gamut--se-',
          publicRegisters: [PUBLIC_OUT],
          extraRegisters: CURRENT_REGISTERS,
          targetDispatchCss: td.cssHead,
          extraRules: [
            `${NOT_FIREFOX_SUPPORTS} {\n  .gamut-screen-edge.gamut-current { animation: gamut-current-in 1s linear paused; --gamut--sd: var(--gamut--res); }\n  :where(.gamut-screen-edge.gamut-current) { color: inherit; }\n}`,
          ],
        },
        fnOpts: {
          fnName: '--gamut-screen-edge',
          normalizeHue: APPLE_SYSTEM_FONT,
          normalizeLab: true,
          args: ['--gamut-in', '--gamut-rel: 1', '--_t: var(--gamut-target, screen)'],
          fallback: 'var(--gamut-in)',
          fnDag: buildScreenEdgeDag({ forFn: true }),
        },
      },
    ],
    [
      'pipe',
      {
        dag: buildPipeDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 3 },
        clsOpts: {
          selector: '.gamut-pipe',
          prefix: '--gamut--dp-',
          publicRegisters: [PUBLIC_OUT],
          extraRules: [pipeLazyIfCss()],
        },
        fnOpts: null,
      },
    ],
    [
      'check',
      {
        dag: buildCheckDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
        clsOpts: {
          selector: '.gamut-check',
          prefix: '--gamut--ck-',
          publicRegisters: [{ name: '--gamut-in-gamut', syntax: '<color>', inherits: true, initial: 'rgb(0 0 0)' }],
          targetDispatchCss: td.cssHead,
        },
        fnOpts: null,
      },
    ],
    [
      'alpha',
      {
        dag: buildAlphaDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
        clsOpts: {
          selector: '.gamut-alpha',
          prefix: '--gamut--al-',
          publicRegisters: [PUBLIC_OUT],
          extraRegisters: [{ name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' }],
          extraRules: [
            `${IF_SUPPORTS} and ${APPLE_SYSTEM_FONT} { .gamut-alpha { --gamut--rb-o: var(--gamut-in); --gamut--al-in: ${restoreMissingHue('--gamut--rb-o', 'var(--gamut-in)')}; } }`,
          ],
        },
        fnOpts: {
          fnName: '--gamut-alpha',
          normalizeHue: APPLE_SYSTEM_FONT,
          args: ['--gamut-in', '--gamut-alpha-value none'],
          fallback: 'var(--gamut-in)',
          fnDag: buildAlphaDag({ forFn: true }),
        },
      },
    ],
    [
      'color-equal',
      {
        dag: buildColorEqualDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
        clsOpts: {
          selector: '.gamut-color-equal',
          prefix: '--gamut--eq-',
          publicRegisters: [{ name: '--gamut-equal', syntax: '<number>', inherits: true, initial: '0' }],
        },
        fnOpts: {
          fnName: '--gamut-color-equal',
          outProp: '--gamut-equal',
          returnType: '<number>',
          args: ['--gamut-equal-a', '--gamut-equal-b'],
          fallback: '0',
        },
      },
    ],
    [
      'light-dark',
      {
        dag: buildLightDarkDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
        clsOpts: {
          selector: '.gamut-light-dark',
          prefix: '--gamut--ld-',
          publicRegisters: [
            { name: '--gamut-light', syntax: '<color>', inherits: true, initial: 'transparent' },
            { name: '--gamut-dark', syntax: '<color>', inherits: true, initial: 'transparent' },
            PUBLIC_OUT,
          ],
        },
        fnOpts: null,
      },
    ],
    [
      'adapt',
      {
        dag: buildAdaptDag({ sharedGuard }),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 2 },
        clsOpts: {
          selector: '.gamut-adapt',
          prefix: '--gamut--ad-',
          publicRegisters: [PUBLIC_OUT],
        },
        fnOpts: {
          fnName: '--gamut-adapt',
          args: ['--gamut-in', '--gamut-from none', '--gamut-to none'],
          fallback: 'var(--gamut-in)',
          fnDag: buildAdaptDag({ forFn: true }),
        },
      },
    ],
    [
      'kelvin',
      {
        dag: buildKelvinDag(),
        scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 1 },
        clsOpts: {
          selector: '.gamut-kelvin',
          prefix: '--gamut--kv-',
          publicRegisters: [PUBLIC_OUT],
        },
        fnOpts: {
          fnName: '--gamut-kelvin',
          args: ['--gamut-temp none', '--gamut-duv none'],
          fallback: 'transparent',
        },
      },
    ],
  ];
  return new Map(entries);
}

// Deduplicate shared @property, @media { @property }, and @keyframes blocks across parts in a bundle.
function assembleBundleCss(partCssList) {
  const topProps = [];
  const topMediaProps = [];
  const topKeyframes = [];
  const seenProp = new Set();
  const seenMediaProp = new Set();
  const seenKf = new Set();
  const bodies = [];

  for (const rawCss of partCssList) {
    let s = rawCss;
    s = s.replace(/^@media\s*\([^)]*\)\s*\{\s*@property\s+(--[\w-]+)\s*\{[^}]*\}\s*\}\n?/gm, (m) => {
      const k = m.replace(/\s+/g, ' ').trim();
      if (!seenMediaProp.has(k)) {
        seenMediaProp.add(k);
        topMediaProps.push(m.trim());
      }
      return '';
    });
    s = s.replace(/^@property\s+(--[\w-]+)\s*\{[^}]*\}\n?/gm, (m, name) => {
      if (!seenProp.has(name)) {
        seenProp.add(name);
        topProps.push(m.trim());
      }
      return '';
    });
    s = s.replace(/^@keyframes\s+([\w-]+)\s*\{[\s\S]*?\n\}\n?/gm, (m, name) => {
      if (!seenKf.has(name)) {
        seenKf.add(name);
        topKeyframes.push(m.trim());
      }
      return '';
    });
    const trimmed = s.trim();
    if (trimmed) bodies.push(trimmed);
  }

  // Share `.gamut-fit-screen` + `.gamut-screen-edge` `.gamut-current` rules
  // and `.gamut-alpha` + `.gamut-adapt` HDR-safe WebKit Q3 guard into single comma-separated rules.
  const q3Norm = (s) => s
    .replace(/--gamut--(?:al|ad)-qg0/g, '--gamut--cq-hg0');

  let merged = [...topProps, ...topMediaProps, ...topKeyframes, ...bodies.map(q3Norm)].join('\n')
    // Merge identical `.gamut-fit-screen.gamut-current` and `.gamut-screen-edge.gamut-current` blocks
    .replace(
      /(@supports not \(-moz-orient: inline\) \{\n  )\.gamut-fit-screen\.gamut-current( \{ animation: gamut-current-in 1s linear paused; --gamut--sd: var\(--gamut--res\); \}\n  :where\()\.gamut-fit-screen\.gamut-current(\) \{ color: inherit; \}\n\})/,
      '$1.gamut-fit-screen.gamut-current, .gamut-screen-edge.gamut-current$2.gamut-fit-screen.gamut-current, .gamut-screen-edge.gamut-current$3',
    )
    .replace(
      /@supports not \(-moz-orient: inline\) \{\n  \.gamut-screen-edge\.gamut-current \{ animation: gamut-current-in 1s linear paused; --gamut--sd: var\(--gamut--res\); \}\n  :where\(\.gamut-screen-edge\.gamut-current\) \{ color: inherit; \}\n\}\n?/,
      '',
    );
  // Merge identical WebKit Q3 guard for (alpha, adapt)
  merged = merged
    .replace(
      /(@supports not \(color: alpha\(from red \/ 0\.5\)\) \{\n  )\.gamut-alpha( \{ --gamut--cq-hg0: [^}]+\}\n\})/,
      '$1.gamut-alpha, .gamut-adapt$2',
    )
    .replace(
      /@supports not \(color: alpha\(from red \/ 0\.5\)\) \{\n  \.gamut-adapt \{ --gamut--cq-hg0: [^}]+\}\n\}\n?/,
      '',
    );
  return merged;
}

export function compileCoreBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildCoreDags();
  const partCssList = [];
  const fnByPart = new Map();
  const byPart = {};

  for (const [partName, { dag, scheduleOpts, clsOpts, fnOpts }] of dags) {
    const sched = scheduleDag(dag, scheduleOpts);
    const classOut = lowerClass(dag, sched, clsOpts);
    let partCss = classOut.css;
    if (partName === 'adapt') partCss = `${partCss}\n${adaptFastIfCss(partCss)}`;
    else if (partName === 'kelvin') partCss = `${partCss}\n${kelvinFastIfCss(partCss)}`;
    partCssList.push(partCss);

    let fnOut = null;
    if (fnOpts) {
      const fDag = fnOpts.fnDag ?? dag;
      const fSched = fnOpts.fnDag ? scheduleDag(fDag, scheduleOpts) : sched;
      fnOut = lowerFn(fDag, fSched, pool, fnOpts);
      fnByPart.set(partName, fnOut.css);
    }

    byPart[partName] = {
      rawBytes: Buffer.byteLength(classOut.css),
      ...sched.stats,
      hasFn: Boolean(fnOut),
      maxBarrierDepth: fnOut ? fnOut.maxBarrierDepth : -1,
    };
  }

  const classCss = assembleBundleCss(partCssList);
  const rawBytes = Buffer.byteLength(classCss);
  const br11Bytes = brotliCompressSync(Buffer.from(classCss), {
    params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 },
  }).length;
  const atProps = [...classCss.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]);
  const stats = {
    rawBytes,
    br11Bytes,
    atPropertyCount: atProps.length,
    distinctPropertyCount: new Set(atProps).size,
    fnCount: fnByPart.size,
    byPart,
  };

  const extraFns = [`@function --gamut--missing-hue(--raw, --probe <color>: var(--raw)) { result: ${restoreMissingHue('--probe', 'var(--raw)', 'var(--probe)')}; }`];
  return { classCss, fnByPart, pool, dags, stats, extraFns };
}
