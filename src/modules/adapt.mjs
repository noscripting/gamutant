// Any-to-any Bradford chromatic adaptation across six CIE standard illuminants (D65, D50, A, FL2, E, D75) — 36 pairs.
//   .adapt                     default: D65 -> D50 (CSS Color 4 §19 Bradford transform)
//   .adapt-from-<id>           override source illuminant (d65, d50, a, fl2, e, d75)
//   .adapt-to-<id>             override destination illuminant (d65, d50, a, fl2, e, d75)
//   @container style(--gamut-from: <id>) and @container style(--gamut-to: <id>)
//   Inputs: --gamut-in (<color>, default black), --gamut-from, --gamut-to. Output: --gamut-out (xyz-d65).
// 0 @property, 0 fonts, 0 animations, 1 element, zero external runtime dependencies.

import { noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction, selectIf } from './part-ir.mjs';

export const ADAPT_ILLUMINANTS = Object.freeze(['d65', 'd50', 'a', 'fl2', 'e', 'd75']);

// Standard Bradford cone response matrix M_B and its exact inverse M_B^-1 (CSS Color 4 §19 / Lindbloom).
export const BRADFORD_FWD = Object.freeze([
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
]);
export const BRADFORD_INV = Object.freeze([
  [0.9869929055, -0.1470542564, 0.1599626517],
  [0.4323052697, 0.5183602715, 0.0492912282],
  [-0.0085286646, 0.0400428217, 0.9684866958],
]);

// CIE 1931 2-degree white points (Y = 1). D65 and D50 use CSS Color 4 exact chromaticities (0.3127/0.3290 and 0.3457/0.3585).
const WHITE_POINTS_XYZ = Object.freeze({
  d65: Object.freeze([0.3127 / 0.329, 1, (1 - 0.3127 - 0.329) / 0.329]),
  d50: Object.freeze([0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585]),
  a: Object.freeze([1.0985, 1, 0.35585]),
  fl2: Object.freeze([0.99186, 1, 0.67393]),
  e: Object.freeze([1, 1, 1]),
  d75: Object.freeze([0.94972, 1, 1.22638]),
});

const mul3 = (m, v) => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
export const WHITE_LMS = Object.freeze(
  Object.fromEntries(ADAPT_ILLUMINANTS.map((id) => [id, Object.freeze(mul3(BRADFORD_FWD, WHITE_POINTS_XYZ[id]))])),
);

export function evalAdaptJs(xyzD65, from = 'd65', to = 'd50') {
  const s = WHITE_LMS[from] ?? WHITE_LMS.d65;
  const d = WHITE_LMS[to] ?? WHITE_LMS.d50;
  const cone = mul3(BRADFORD_FWD, xyzD65);
  return mul3(BRADFORD_INV, cone.map((v, i) => (v * d[i]) / s[i]));
}

const fmt = (x) => String(+x.toFixed(6)).replace(/^(-?)0\./, '$1.');
const fmtW = (x) => (Math.abs(x - 1) < 2e-4 ? '1' : String(+x.toFixed(5)).replace(/^(-?)0\./, '$1.'));
const dotXyz = (row) => row.map((v, j) => {
  const ch = 'xyz'[j];
  const a = fmt(Math.abs(v));
  return j === 0 ? `${v < 0 ? '-' : ''}${a} * ${ch}` : `${v < 0 ? ' - ' : ' + '}${a} * ${ch}`;
}).join('');

const lmsDecls = (prefix, id) => [0, 2].map((i) => ({ name: `--gamut--ad-${prefix}${i}`, expr: fmtW(WHITE_LMS[id][i]) }));
// Exact Y = 1 white-point identity from Bradford inverse row 1: 0.432305*L + 0.518360*M + 0.049291*S = 1
// -> M = 1.92916 - 0.83399*L - 0.09509*S, eliminating M across all 12 modifiers, 10 @container rules, and 2 fn if()s!
const recM = (L, S) => `(1.9292 - .83399 * ${L} - .09509 * ${S})`;

export function adaptPart({ sharedGuard = false } = {}) {
  const s0 = 'var(--gamut--ad-s0)', s2 = 'var(--gamut--ad-s2)';
  const d0 = 'var(--gamut--ad-d0)', d2 = 'var(--gamut--ad-d2)';
  const gains = [`${d0} / ${s0}`, `${recM(d0, d2)} / ${recM(s0, s2)}`, `${d2} / ${s2}`];
  const scaled = BRADFORD_FWD.map((row, i) => `calc((${dotXyz(row)}) * ${gains[i]})`).join(' ');
  const inVar = sharedGuard ? 'var(--gamut--cq-in)' : 'var(--gamut--ad-in)';
  const inner = `color(from ${inVar} xyz-d65 ${scaled} / alpha)`;
  const out = `color(from ${inner} xyz-d65 ${BRADFORD_INV.map((row) => `calc(${dotXyz(row)})`).join(' ')} / alpha)`;
  // Place @container queries before single-class modifiers so .adapt-from-<id> / .adapt-to-<id>
  // override ancestor style queries without repeating the .adapt compound selector 12 times.
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.adapt', { prop: '--gamut--ad-in', prefix: '--gamut--adq-' })}\n`;
  return `${guardCss}${compileFamilyClass({
    rules: [{ selector: '.adapt', decls: [...(sharedGuard ? [{ name: '--gamut--cq-fb', expr: 'black' }] : []), ...lmsDecls('s', 'd65'), ...lmsDecls('d', 'd50'), { name: '--gamut-out', expr: out }] }],
    blocks: [
      ...ADAPT_ILLUMINANTS.flatMap((id) => [
        ...(id === 'd65' ? [] : [{ at: `@container style(--gamut-from: ${id})`, rules: [{ selector: '.adapt', decls: lmsDecls('s', id) }] }]),
        ...(id === 'd50' ? [] : [{ at: `@container style(--gamut-to: ${id})`, rules: [{ selector: '.adapt', decls: lmsDecls('d', id) }] }]),
      ]),
      ...ADAPT_ILLUMINANTS.flatMap((id) => [
        { selector: `.adapt-from-${id}`, decls: lmsDecls('s', id) },
        { selector: `.adapt-to-${id}`, decls: lmsDecls('d', id) },
      ]),
    ],
  })}`;
}

export function adaptDirectFunction(pool) {
  const fromIf = (i) => selectIf('--gamut-from', ADAPT_ILLUMINANTS.map((id) => [id, fmtW(WHITE_LMS[id][i])]), 'd65');
  const toIf = (i) => selectIf('--gamut-to', ADAPT_ILLUMINANTS.map((id) => [id, fmtW(WHITE_LMS[id][i])]), 'd50');
  const s0 = 'var(--gamut--ad-s0)', s2 = 'var(--gamut--ad-s2)';
  const d0 = 'var(--gamut--ad-d0)', d2 = 'var(--gamut--ad-d2)';
  const gains = [`${d0} / ${s0}`, `${recM(d0, d2)} / ${recM(s0, s2)}`, `${d2} / ${s2}`];
  const scaled = BRADFORD_FWD.map((row, i) => `calc((${dotXyz(row)}) * ${gains[i]})`).join(' ');
  const inner = `color(from var(--gamut-in, black) xyz-d65 ${scaled} / alpha)`;
  const out = `color(from ${inner} xyz-d65 ${BRADFORD_INV.map((row) => `calc(${dotXyz(row)})`).join(' ')} / alpha)`;
  return compilePartFunction({
    name: 'adapt',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-from none', '--gamut-to none'],
    steps: [
      { name: '--gamut--ad-s0', expr: fromIf(0) },
      { name: '--gamut--ad-s2', expr: fromIf(2) },
      { name: '--gamut--ad-d0', expr: toIf(0) },
      { name: '--gamut--ad-d2', expr: toIf(2) },
    ],
    outExpr: out,
  }, pool);
}
