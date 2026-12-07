// Pure-CSS neural spectral-mix part adapter (unified PartIR class + @function over spectralMixPartIr()).
import { spectralMixPartIr, spectralMixDirectFunctions } from './spectral-upsample.mjs';
import { compilePartClass } from './part-ir.mjs';

let spectralCache;

export function spectralMixPart() {
  if (!spectralCache) {
    const k = spectralMixPartIr({ e1Prop: '--gamut--rb-o' });
    const classCss = compilePartClass({
      name: 'spectral-mix',
      // Share bank-'o' --gamut--rb-o (e1) + pooled --gamut--v0 (sh) so spectral-mix + paint-unmix use only 2 <color> registers total.
      registers: [
        { name: '--gamut--rb-o', syntax: '<color>', initial: 'color(srgb-linear 0 0 0 / 1)' },
        { name: '--gamut--jh-sh', syntax: '<color>', initial: 'transparent' },
        { name: '--gamut--jh-e2', syntax: '<color>', initial: 'transparent' },
      ],
      steps: [
        ...k.commonSteps,
        { name: '--gamut-spectral-reflectance', expr: k.reflExpr },
      ],
      outExpr: k.outExpr,
      modifiers: [
        ...k.lightModifiers,
        { selector: '.spectral-mix-lookup', decls: [{ name: '--gamut-out', expr: 'var(--gamut--rb-o)' }] },
      ],
    });
    spectralCache = [k.p1Css, k.p2Css, classCss].join('\n');
  }
  return spectralCache;
}

export { spectralMixDirectFunctions };
