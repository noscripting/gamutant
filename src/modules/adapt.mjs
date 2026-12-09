// Any-to-any Bradford chromatic adaptation across arbitrary CIE white points (CSS Color 4 §19).
//   :root white-point tokens: --gamut-d65, --gamut-d50, --gamut-a, --gamut-fl2, --gamut-e, --gamut-d75
//   .adapt  Inputs: --gamut-in (<color>, default black), --gamut-from (<color>, default var(--gamut-d65)),
//           --gamut-to (<color>, default var(--gamut-d50)). Output: --gamut-out (xyz-d65).
// Uses exact polarization identity A*B = 2*mix(sq(mix(A,B)), -sq(mix(A,-B))):
//   0 @property, 0 @container, 0 modifier classes, 0 fonts, 0 animations, 1 element across all 3 engines.

import { noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction } from './part-ir.mjs';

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
export const WHITE_POINTS_XYZ = Object.freeze({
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
  const s = Array.isArray(from) ? mul3(BRADFORD_FWD, from) : (WHITE_LMS[from] ?? WHITE_LMS.d65);
  const d = Array.isArray(to) ? mul3(BRADFORD_FWD, to) : (WHITE_LMS[to] ?? WHITE_LMS.d50);
  const cone = mul3(BRADFORD_FWD, xyzD65);
  return mul3(BRADFORD_INV, cone.map((v, i) => (v * d[i]) / s[i]));
}

const fmt = (x, p = 6) => String(+x.toFixed(p)).replace(/^(-?)0\./, '$1.');
const dotXyz = (row) => row.map((v, j) => {
  const ch = 'xyz'[j];
  const a = fmt(Math.abs(v));
  return j === 0 ? `${v < 0 ? '-' : ''}${a} * ${ch}` : `${v < 0 ? ' - ' : ' + '}${a} * ${ch}`;
}).join('');

export const WHITE_POINT_TOKENS = Object.freeze(
  Object.fromEntries(ADAPT_ILLUMINANTS.map((id) => {
    const [x, y, z] = WHITE_POINTS_XYZ[id];
    return [`--gamut-${id}`, `color(xyz-d65 ${fmt(x, 5)} ${fmt(y, 5)} ${fmt(z, 5)})`];
  })),
);

const FWD_ROWS = BRADFORD_FWD.map((row) => dotXyz(row));
const INV_ROWS = BRADFORD_INV.map((row) => dotXyz(row));

function bradfordSteps(inVar, { noInline = true } = {}) {
  const v = (k) => (noInline ? `var(--gamut--ad-${k}, 0)` : `var(--gamut--ad-${k})`);
  const cone = `color(from ${inVar} xyz-d65 ${FWD_ROWS.map((e) => `calc(${e})`).join(' ')} / 1)`;
  const toLog = `color(from var(--gamut-to, ${WHITE_POINT_TOKENS['--gamut-d50']}) xyz-d65 ${FWD_ROWS.map((e) => `calc(log(max(1e-30, ${e})))`).join(' ')} / 1)`;
  const fromLog = `color(from var(--gamut-from, ${WHITE_POINT_TOKENS['--gamut-d65']}) xyz-d65 ${FWD_ROWS.map((e) => `calc(-1 * log(max(1e-30, ${e})))`).join(' ')} / 1)`;
  const gain = `color(from color-mix(in xyz-d65, ${toLog}, ${fromLog}) xyz-d65 calc(exp(2 * x)) calc(exp(2 * y)) calc(exp(2 * z)) / 1)`;
  const sp = `color(from color-mix(in xyz-d65, ${v('c')}, ${v('g')}) xyz-d65 calc(2 * x * x) calc(2 * y * y) calc(2 * z * z) / 1)`;
  const sm = `color(from color-mix(in xyz-d65, ${v('c')}, color(from ${v('g')} xyz-d65 calc(-1 * x) calc(-1 * y) calc(-1 * z) / 1)) xyz-d65 calc(-2 * x * x) calc(-2 * y * y) calc(-2 * z * z) / 1)`;
  const xyzOut = `color(from color-mix(in xyz-d65, ${sp}, ${sm}) xyz-d65 ${INV_ROWS.map((e) => `calc(${e})`).join(' ')} / none)`;
  const out = `color(from color-mix(in xyz-d65, ${xyzOut}, color(from ${inVar} xyz-d65 none none none / calc(.5 + .5 * alpha))) xyz-d65 x y z / calc(2 * alpha - 1))`;
  return {
    steps: [
      { name: '--gamut--ad-c', expr: cone },
      { name: '--gamut--ad-g', expr: gain },
    ],
    out,
  };
}

export function adaptPart({ sharedGuard = false } = {}) {
  const inVar = sharedGuard ? 'var(--gamut--cq-in)' : 'var(--gamut--ad-in)';
  const { steps, out } = bradfordSteps(inVar, { noInline: true });
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.adapt', { prop: '--gamut--ad-in', prefix: '--gamut--adq-' })}\n`;
  return `${guardCss}${compileFamilyClass({
    rules: [
      {
        selector: ':root',
        decls: Object.entries(WHITE_POINT_TOKENS).map(([name, expr]) => ({ name, expr })),
      },
      {
        selector: '.adapt',
        decls: [
          ...(sharedGuard ? [{ name: '--gamut--cq-fb', expr: 'black' }] : []),
          ...steps,
          { name: '--gamut-out', expr: out },
        ],
      },
    ],
  })}`;
}

export function adaptDirectFunction(pool) {
  const { steps, out } = bradfordSteps('var(--gamut-in, black)', { noInline: false });
  return compilePartFunction({
    name: 'adapt',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-from none', '--gamut-to none'],
    steps,
    outExpr: out,
  }, pool);
}
