// Direct color-to-color CVD simulation using Machado, Oliveira & Fernandes (2009) severity-1.0 linear-sRGB matrices.
//   .cvd-sim                  default: deuteranomaly (deutan) at --gamut-severity (0..1, default 1)
//   .cvd-sim-deutan / -protan / -tritan   or @container style(--gamut-cvd: deutan | protan | tritan)
//   Inputs: --gamut-in (<color>, default black), --gamut-severity (0..1, default 1). Output: --gamut-out.
// 0 @property, 0 fonts, 0 animations, 1 element, zero external runtime dependencies.

import { MACHADO_MATRICES, noneHueGuardCss } from './common.mjs';
import { cvdExpr, cvdRows } from './rcs-macros.mjs';
import { compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';

export const CVD_TYPES = Object.freeze(['deutan', 'protan', 'tritan']);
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

const matFor = (type, shared = false) => (shared
  ? `var(--gamut--sv-obs${type === 'protan' ? 1 : type === 'deutan' ? 2 : 3})`
  : `var(--gamut--pm-c${type[0]})`);

export function cvdSimPart({ shared = false } = {}) {
  const sev = 'clamp(0, var(--gamut-severity, 1), 1)';
  const mDecl = (t) => [{ name: '--gamut--cvd-m', expr: matFor(t, shared) }];
  return `${noneHueGuardCss('.cvd-sim', { prop: '--gamut--cvd-in', prefix: '--gamut--cvq-' })}\n${compilePartClass({
    name: 'cvd-sim',
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    steps: [
      ...(shared ? [] : [
        { name: '--gamut--cvd-s', expr: sev },
        ...CVD_TYPES.map((t) => ({ name: `--gamut--pm-c${t[0]}`, expr: cvdRows(t).replaceAll(sev, 'var(--gamut--cvd-s)') })),
      ]),
      ...mDecl('deutan'),
    ],
    outExpr: shared
      ? 'color(from var(--gamut--cvd-in) srgb-linear var(--gamut--cvd-m))'
      : 'color(from var(--gamut--cvd-in) srgb-linear var(--gamut--cvd-m) / alpha)',
    blocks: [
      ...CVD_TYPES.map((t) => ({
        at: `@container style(--gamut-cvd: ${t})`,
        rules: [{ selector: '.cvd-sim', decls: mDecl(t) }],
      })),
      ...CVD_TYPES.filter((t) => t !== 'deutan').map((t) => ({
        selector: `.cvd-sim-${t}`,
        decls: mDecl(t),
      })),
      { selector: '.cvd-sim-deutan', decls: mDecl('deutan') },
    ],
  })}`;
}

export function cvdSimDirectFunction(pool) {
  const out = selectIf(
    '--gamut-cvd',
    CVD_TYPES.map((t) => [t, cvdExpr('var(--gamut-in, black)', t)]),
    'deutan',
  );
  return compilePartFunction({
    name: 'cvd-sim',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-cvd none', '--gamut-severity none'],
    outExpr: out,
  }, pool);
}
