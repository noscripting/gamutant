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
  `  from { --gamut--res: ${SEED}; --gamut--cc: currentcolor; }`,
  '  to { --gamut--res: oklch(0 0 0); --gamut--cc: currentcolor; }',
  '}',
].join('\n');

const CURRENT_REGISTERS = [
  { name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' },
  { name: '--gamut--cc', syntax: '<color>', inherits: false, initial: 'transparent' },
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
// 1. fit-screen — 6-step chord + secant hardware-ALU GMA
// ---------------------------------------------------------------------------
export function buildFitScreenDag({ n = 6, aim = 0.01995, forFn = false } = {}) {
  const d = new Dag('fit-screen');
  const INV_U = 256, BAND = 0.0001;
  const w2 = +(1 / 2 ** n).toPrecision(9);

  const inCol = buildSeedInput(d, { forFn });
  const inSafe = d.guardNoneHue(inCol, { preserveAlpha: false, preserveHdr: false });
  const tgt = buildTargetSelect(d, forFn ? '--_t' : '--gamut-target', forFn);
  const l = d.ch('l'), a = d.ch('a'), b = d.ch('b'), r = d.ch('r'), g = d.ch('g'), al = d.ch('alpha');

  // Pin target binding for WebKit/Firefox `--gamut--tgt`
  d.addModifier('.gamut-fit-screen', [{ name: '--gamut--tgt', node: d.input('--gamut-target', { kind: 'kw' }) }]);
  d.addKeyframe(CURRENT_KEYFRAME);

  // Source clamping + gamut-ray preparation (pinned as opaque <color> barrier --gamut--c0)
  const chromaScale = d.mul(
    d.pos(d.sub(d.mul(l, d.sub(1, l)), d.num(1e-6, 6))),
    d.min(1, d.div(4, d.max(4, d.hypot(a, b)))),
  );
  const srcStep1 = d.rel(inSafe, 'oklab', ['l', 'a', 'b'], chromaScale);
  const src = d.pin(
    d.rel(srcStep1, 'oklab', [d.clamp(0, l, 1), d.mul(a, al), d.mul(b, al)], 1),
    { name: '--gamut--c0', reason: 'fit-src' },
  );
  const srcNoA = d.rel(src, 'oklab', ['l', 'a', 'b'], null);

  // Negated target for OkLab distance mixing (pinned as --gamut--c1)
  const nCol = d.pin(
    d.rel(src, 'oklab', [d.sub(1, l), d.neg(a), d.neg(b)], 1),
    { name: '--gamut--c1', reason: 'fit-n' },
  );
  const scaled = d.rel(nCol, 'oklab', [d.div(l, INV_U), 'a', 'b'], 1);
  const n2 = forFn ? d.pin(scaled, { name: 'scaled', reason: 'fit-distance-target' }) : scaled;
  // Eight reads share the scaled target. WebKit needs the original expression
  // at each read to preserve sub-millipercent lightness in typed function locals.
  if (forFn) d.meta.untypedColorWhen = new Map([[n2.id, APPLE_SYSTEM_FONT]]);

  const atLab = (t) => d.rel(d.mix('oklab', srcNoA, t), 'oklab', ['l', d.mul(a, al), d.mul(b, al)], 'alpha');
  const clipP = (p) => d.rel(p, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], 'alpha');
  const hsc = (c) => d.rel(c, 'oklab', [
    d.div(d.div(l, al), INV_U),
    d.div(a, d.mul(al, al)),
    d.div(b, d.mul(al, al)),
  ], 'alpha');
  const testLab = (p) => d.mix('oklab', hsc(clipP(p)), n2);

  const helExpr = d.hypot(
    d.sub(d.mul(2 * INV_U, al, l), 1),
    d.mul(d.sub(d.mul(4, al), 2), al, a),
    d.mul(d.sub(d.mul(4, al), 2), al, b),
  );
  const hstExpr = d.sign(d.roundToZero(d.sub(
    d.num(+(2 * aim / BAND).toPrecision(9), 9),
    d.mul(d.num(+(2 / BAND).toPrecision(9), 9), helExpr),
  )));

  // 5 nested chord halvings (6 total evaluations including e)
  const chainInit = d.rel(src, 'oklab', ['l', d.mul(a, 0.5), d.mul(b, 0.5)], 0.5);
  const chain = d.loop(chainInit, (cur, k) => {
    const stepW = +(0.5 / 2 ** (k + 1)).toPrecision(9);
    const p = k === 0 ? cur : atLab(cur);
    return d.rel(testLab(p), 'oklab', [null, null, null], d.add(d.sub(d.mul(2, al), 1), d.mul(d.num(stepW, 9), hstExpr)));
  }, n - 1);

  // Bracket endpoint e (pinned --gamut--c2)
  const eNode = d.pin(
    d.rel(testLab(atLab(chain)), 'oklab', [d.div(helExpr, 2), d.sub(d.mul(2, al), 1), null], 1),
    { name: '--gamut--c2', reason: 'fit-e' },
  );

  // Adjacent bracket point + secant estimate b1 (pinned --gamut--c3)
  const otherT = d.rel(
    eNode,
    'oklab',
    [null, null, null],
    d.clamp(d.num(0.002, 4), d.add(a, d.mul(d.num(w2, 9), d.sign(d.sub(d.num(aim / 2, 9), l)))), 1),
  );
  const other = atLab(otherT);
  const mixB1 = d.mix('oklab', eNode, d.rel(testLab(other), 'oklab', [null, null, d.div(helExpr, 2)], null));
  const absBL = d.max(d.num(1e-6, 6), d.abs(d.sub(b, l)));
  const t1Expr = d.round(
    d.clamp(d.num(0.002, 4), d.add(a, d.mul(d.num(w2, 9), d.clamp(-1, d.div(d.sub(d.num(aim / 2, 9), l), absBL), 1))), 1),
    d.num(0.002, 4),
  );
  const invSlope = d.div(d.num(w2, 9), d.mul(2, absBL));
  const b1Node = d.pin(
    d.rel(mixB1, 'oklab', [t1Expr, invSlope, null], 1),
    { name: '--gamut--c3', reason: 'fit-b1' },
  );

  // Final chord-Newton refinement + in-gamut passthrough flag + alpha restore
  const p1 = atLab(d.rel(b1Node, 'oklab', [null, null, null], 'l'));
  const mixB2 = d.mix('oklab', b1Node, d.rel(testLab(p1), 'oklab', [null, null, helExpr], null));
  const fitT2 = d.rel(
    mixB2,
    'oklab',
    [null, null, d.clamp(d.num(0.001, 4), d.add(l, d.clamp(d.num(-w2, 9), d.mul(d.sub(d.num(aim, 9), b), a), d.num(w2, 9))), 1)],
    null,
  );
  const inFlag = d.rel(
    d.mix('oklab', d.rel(src, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], 1), nCol),
    'oklab',
    [null, null, null],
    d.add(0.5, d.mul(0.5, d.pos(d.sub(d.num(+(aim / 2).toPrecision(6), 6), d.hypot(d.sub(l, 0.5), a, b))))),
  );
  const fitTFinal = d.rel(
    d.mix('oklab', fitT2, inFlag),
    'oklab',
    [null, 0, 0],
    d.sub(d.div(d.num(0.001, 4), d.max(b, d.sub(d.mul(2, al), 1))), d.num(0.001, 4)),
  );
  const fitMapped = d.rel(
    d.mix('oklab', d.rel(src, 'oklab', ['l', 'a', 'b'], d.num(0.001, 4)), fitTFinal),
    'oklab',
    ['l', 'a', 'b'],
    1,
  );
  const fitOpaque = d.rel(fitMapped, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null);
  const fitAlphaCarry = d.rel(inCol, tgt, [null, null, null], d.add(0.5, d.mul(0.5, al)));
  const fitOut = d.rel(d.mix(tgt, fitOpaque, fitAlphaCarry), tgt, ['r', 'g', 'b'], d.sub(d.mul(2, al), 1));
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

  // Pin search origin (--gamut--c0), coarse exit 1 (--gamut--c1), coarse exit 2 (--gamut--c2), fine bracket (--gamut--c3)
  const src = d.pin(
    d.rel(seSd, 'oklch', [d.max(l, d.num(edgeL, 4)), 0, resolvedH], 1),
    { name: '--gamut--c0', reason: 'se-src' },
  );
  const srcNoA = d.rel(src, 'oklch', ['l', 'c', 'h'], null);

  const nNode = d.pin(
    d.rel(
      d.mix('oklch', srcNoA, d.rel(bisect(src, srcNoA, W0, s1, NC), 'oklch', [null, null, null], 'alpha')),
      'oklch',
      ['l', d.max(0, d.sub(d.mul(d.num(W0, 4), al), d.num(padLo1, 6))), 'h'],
      1,
    ),
    { name: '--gamut--c1', reason: 'se-n' },
  );
  const nNoA = d.rel(nNode, 'oklch', ['l', 'c', 'h'], null);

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

  const c1 = d.rel(
    d.mix('oklch', nNoA, d.rel(bisect(nNode, nNoA, span1, s1, NF1), 'oklch', [null, null, null], 'alpha')),
    'oklch',
    [null, d.add(c, d.mul(d.num(span1, 6), al)), null],
    null,
  );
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

  const gateRgb = (cRef, wRef) => {
    const cNode = d.nodes[cRef.id];
    const noA = (cNode.op === 'rel' && cNode.space === 'srgb-linear' && cNode.alpha === null)
      ? cRef
      : d.rel(cRef, 'srgb-linear', ['r', 'g', 'b'], null);
    return d.mix(
      'srgb-linear',
      noA,
      d.rel(wRef, 'srgb-linear', [null, null, null], 'r'),
    );
  };
  const gateAlpha = (cRef, wRef) => d.mix(
    'srgb-linear',
    d.rel(cRef, 'srgb-linear', ['alpha', 0, 0], null),
    d.rel(wRef, 'srgb-linear', [null, null, null], 'r'),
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
      d.rel(srcRef, 'srgb', [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], 'alpha'), // 1: fit-srgb
      d.rel(srcRef, 'display-p3', [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], 'alpha'), // 2: fit-p3
      d.rel(srcRef, 'srgb-linear', [d.div(r, rhDen), d.div(g, rhDen), d.div(b, rhDen)], null), // 3: hdr-reinhard
      d.rel(srcRef, 'srgb-linear', deutanChs, null), // 4: cvd-deutan
      d.mat3(srcRef, RELIGHT_MATRICES.a.eye, { space: 'xyz-d65', alpha: 'alpha', minSf: 5 }), // 5: relight-a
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

  const buildStage = (stageTag, opProp, srcRef, srcCssStr, evalSrcJs) => {
    const opSrcCss = `var(${opProp}, ${opToken(0)})`;
    const chMap = ['r', 'g', 'b'];
    for (let j = 0; j < 3; j++) {
      const nbName = `--gamut--dp-${stageTag}nb${j}`;
      const bName = `--gamut--dp-${stageTag}b${j}`;
      modDecls.push(
        { name: nbName, node: d.raw(`contrast-color(color(from ${opSrcCss} srgb-linear ${chMap[j]} ${chMap[j]} ${chMap[j]} / 1))`, { kind: 'color' }) },
        { name: bName, node: d.raw(`contrast-color(var(${nbName}))`, { kind: 'color' }) },
      );
    }

    const nor3Css = (i) => {
      const a0 = ((i >> 0) & 1) ? `var(--gamut--dp-${stageTag}nb0)` : `var(--gamut--dp-${stageTag}b0)`;
      const a1 = ((i >> 1) & 1) ? `var(--gamut--dp-${stageTag}nb1)` : `var(--gamut--dp-${stageTag}b1)`;
      const a2 = ((i >> 2) & 1) ? `var(--gamut--dp-${stageTag}nb2)` : `var(--gamut--dp-${stageTag}b2)`;
      return `contrast-color(color-mix(in srgb-linear, color-mix(in srgb-linear, ${a0}, ${a1}) 66.67%, ${a2}))`;
    };

    const w6Name = `--gamut--dp-${stageTag}w6`;
    modDecls.push({ name: w6Name, node: d.raw(nor3Css(6), { kind: 'color' }) });

    const ops = buildStageOps(srcRef, srcCssStr, evalSrcJs);
    const weights = Array.from({ length: 8 }, (_, i) => d.raw(i === 6 ? `var(${w6Name})` : nor3Css(i), {
      kind: 'color',
      jsEval: (env) => {
        const hit = parsePipeOpIndex(env?.inputs?.[opProp]) === i ? 1 : 0;
        return { space: 'srgb-linear', coords: [hit, hit, hit], alpha: 1 };
      },
    }));

    const rgbRoot = reduceTree(ops.map((opRef, i) => gateRgb(opRef, weights[i])));
    const notW6 = d.raw(`contrast-color(var(${w6Name}))`, {
      kind: 'color',
      jsEval: (env) => {
        const hit = parsePipeOpIndex(env?.inputs?.[opProp]) === 6 ? 0 : 1;
        return { space: 'srgb-linear', coords: [hit, hit, hit], alpha: 1 };
      },
    });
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
  d.output('--gamut-out', d.keepAlpha(xyzOut, rawIn, { space: 'xyz-d65' }));
  return d;
}

// ---------------------------------------------------------------------------
// 9. kelvin — CIE 1931 Planckian locus (1,000–25,000 K) + Ohno (2014) Duv tint
// ---------------------------------------------------------------------------
const KELVIN_U = Object.freeze([0.1813, 0.207, 1.17, 1.09, 1.39]);
const KELVIN_V = Object.freeze([0.2617, 0.1937, 2.109, -0.3595, 6.586]);

export function buildKelvinDag() {
  const d = new Dag('kelvin');
  const tempIn = d.input('--gamut-temp', { kind: 'num', defaultVal: 6500 });
  const duvIn = d.input('--gamut-duv', { kind: 'num', defaultVal: 0 });
  const x = d.ch('x'), y = d.ch('y');

  const mired = d.div(1000, d.clamp(1000, tempIn, 25000));
  const kvX = d.color('xyz-d65', [mired, 0, 0], 1);
  const rat = (c) => d.div(
    d.add(d.num(c[0], 4), d.mul(x, d.add(d.num(c[1], 4), d.mul(x, d.num(c[2], 4))))),
    d.add(1, d.mul(x, d.add(d.num(c[3], 4), d.mul(x, d.num(c[4], 4))))),
  );
  const uvOf = (src) => d.rel(src, 'xyz-d65', [rat(KELVIN_U), rat(KELVIN_V), 0], 1);
  const uv0 = uvOf(kvX);
  const uv1 = uvOf(d.rel(kvX, 'xyz-d65', [d.add(x, d.num(0.0001, 4)), 0, 0], 1));
  const diff = d.mix('xyz-d65', uv1, d.rel(uv0, 'xyz-d65', [d.neg(x), d.neg(y), 0], 1));
  const dl = d.div(d.clamp(d.num(-0.05, 4), duvIn, d.num(0.05, 4)), d.max(d.num(1e-9), d.hypot(x, y)));
  const stepN = d.rel(diff, 'xyz-d65', [d.mul(d.neg(dl), y), d.mul(dl, x), 0], 1);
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
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
        clsOpts: {
          selector: '.gamut-pipe',
          prefix: '--gamut--dp-',
          publicRegisters: [PUBLIC_OUT],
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
          extraRegisters: [{ name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' }],
          extraRules: [
            `${IF_SUPPORTS} and ${APPLE_SYSTEM_FONT} { .gamut-alpha { --gamut--res: var(--gamut-in); --gamut--al-in: ${restoreMissingHue('--gamut--res', 'var(--gamut-in)')}; } }`,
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
        scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 0 },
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
    partCssList.push(classOut.css);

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
