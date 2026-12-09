// Direct color-to-color CVD simulation using Machado, Oliveira & Fernandes (2009) severity-1.0 linear-sRGB matrices.
//   :root CVD tokens: --gamut-protan, --gamut-deutan, --gamut-tritan (one-hot srgb-linear weights; also blendable)
//   .cvd-sim  Inputs: --gamut-in (<color>, default black), --gamut-cvd (<color>, default var(--gamut-deutan)),
//             --gamut-severity (0..1, default 1). Output: --gamut-out.
// 0 @property (beyond --gamut-out), 0 @container, 0 modifier classes, 0 if(), 0 fonts, 0 animations, 1 element.

import { MACHADO_MATRICES, noneHueGuardCss } from './common.mjs';
import { cvdRows } from './rcs-macros.mjs';
import { compileFamilyClass, compilePartFunction } from './part-ir.mjs';

export const CVD_TYPES = Object.freeze(['deutan', 'protan', 'tritan']);
export const CVD_TOKENS = Object.freeze({
  '--gamut-protan': 'color(srgb-linear 1 0 0)',
  '--gamut-deutan': 'color(srgb-linear 0 1 0)',
  '--gamut-tritan': 'color(srgb-linear 0 0 1)',
});
export { MACHADO_MATRICES };

const clamp01 = (x) => Math.max(0, Math.min(1, x));

export function evalCvdSimJs(linRgb, type = 'deutan', severity = 1) {
  const m = MACHADO_MATRICES[type] ?? MACHADO_MATRICES.deutan;
  const s = clamp01(severity);
  return [0, 1, 2].map((i) => {
    const delta = m[i].reduce((acc, v, j) => acc + (v - (i === j ? 1 : 0)) * linRgb[j], 0);
    return clamp01(linRgb[i] + s * delta);
  });
}

function cvdMuxSteps(inVar, { noInline = true } = {}) {
  const sev = 'clamp(0, var(--gamut-severity, 1), 1)';
  const v = (k) => (noInline ? `var(--gamut--cvd-${k}, 0)` : `var(--gamut--cvd-${k})`);
  const wVar = v('w');
  const gate = (sim, ch) => `color-mix(in srgb-linear, color(from ${sim} srgb-linear r g b / none), color(from ${wVar} srgb-linear none none none / ${ch}))`;
  const sim = (t) => `color(from ${inVar} srgb-linear ${cvdRows(t).replaceAll(sev, v('s'))} / 1)`;
  const mux = `color-mix(in srgb-linear, color-mix(in srgb-linear, ${gate(sim('protan'), 'r')}, ${gate(sim('deutan'), 'g')}), ${gate(sim('tritan'), 'b')})`;
  const out = `color(from color-mix(in srgb-linear, color(from ${mux} srgb-linear r g b / none), color(from ${inVar} srgb-linear none none none / calc(.5 + .5 * alpha))) srgb-linear r g b / calc(2 * alpha - 1))`;
  return {
    steps: [
      { name: '--gamut--cvd-s', expr: sev },
      { name: '--gamut--cvd-w', expr: `color(from var(--gamut-cvd, ${CVD_TOKENS['--gamut-deutan']}) srgb-linear r g b / 1)` },
    ],
    out,
  };
}

export function cvdSimPart() {
  const { steps, out } = cvdMuxSteps('var(--gamut--cvd-in)', { noInline: true });
  return `${noneHueGuardCss('.cvd-sim', { prop: '--gamut--cvd-in', prefix: '--gamut--cvq-' })}\n${compileFamilyClass({
    registers: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    rules: [
      {
        selector: ':root',
        decls: Object.entries(CVD_TOKENS).map(([name, expr]) => ({ name, expr })),
      },
      {
        selector: '.cvd-sim',
        decls: [
          ...steps,
          { name: '--gamut-out', expr: out },
        ],
      },
    ],
  })}`;
}

export function cvdSimDirectFunction(pool) {
  const { steps, out } = cvdMuxSteps('var(--gamut-in, black)', { noInline: false });
  return compilePartFunction({
    name: 'cvd-sim',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-cvd none', '--gamut-severity none'],
    steps,
    outExpr: out,
  }, pool);
}
