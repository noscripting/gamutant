// Synthesizes the standalone @function bundle (fn/gamutant-fn.css) directly from PartIR descriptors
// across all 39 FUNCTIONS (+ fit-screen and fit-gradient = 41 public @functions): zero PostCSS
// asFunction() decompilation, zero monolithic `all` scraping, zero applyBank() register coupling.
import { coreSmallDirectFunctions } from './core.mjs';
import { contrastColorDirectFunction, readableTextDirectFunctions } from './contrast.mjs';
import { hdrDirectFunctions } from './hdr.mjs';
import { hdrToneDirectFunction } from './hdr-tone.mjs';
import { zcamDirectFunctions } from './zcam.mjs';
import { softProofDirectFunctions } from './soft-proof.mjs';
import { cmykDirectFunction, okhslDirectFunctions } from './spaces.mjs';
import { kelvinDirectFunction } from './kelvin.mjs';
import { relightDirectFunction } from './relight.mjs';
import { cvdSimDirectFunction } from './cvd-sim.mjs';
import { adaptDirectFunction } from './adapt.mjs';
import { iccCmykDirectFunction } from './icc-cmyk.mjs';
import { lutDirectFunctions } from './lut.mjs';
import { layersDirectFunction, mixDirectFunctions, stopsFunctions } from './mix.mjs';
import { paletteDirectFunctions } from './palette.mjs';
import { readbackFunctions, metricsDirectFunctions } from './metrics.mjs';
import { solveDirectFunctions } from './solve.mjs';
import { gmaDirectFunctions } from './gma.mjs';
import { spectralMixDirectFunctions } from './spectral-mix.mjs';
import { spectral31DirectFunctions } from './spectral-31.mjs';

export function compileFunctionsBundle({ coreFnCss, gradientMapper, pool, FUNCTIONS }) {
  const readableTextDirect = readableTextDirectFunctions(pool);
  const mixDirect = mixDirectFunctions(pool);
  const paletteDirect = paletteDirectFunctions(pool);
  const okhslDirect = okhslDirectFunctions(pool);
  const hdrDirect = hdrDirectFunctions(pool);
  const gmaDirect = gmaDirectFunctions(pool);
  const solveDirect = solveDirectFunctions(pool);
  const spectralDirect = spectralMixDirectFunctions(pool);
  const spectral31Direct = spectral31DirectFunctions(pool);
  const zcamDirect = zcamDirectFunctions(pool);
  const softProofDirect = softProofDirectFunctions(pool);

  const directByPart = new Map([
    ...coreSmallDirectFunctions(pool),
    ...readableTextDirect.byPart,
    ['contrast-color', contrastColorDirectFunction(pool)],
    ...mixDirect.byPart,
    ['color-layers', layersDirectFunction(pool)],
    ...paletteDirect.byPart,
    ...okhslDirect.byPart,
    ...hdrDirect.byPart,
    ['hdr-tone', hdrToneDirectFunction(pool)],
    ...zcamDirect,
    ['device-cmyk', cmykDirectFunction(pool)],
    ['kelvin', kelvinDirectFunction(pool)],
    ['relight', relightDirectFunction(pool)],
    ['cvd-sim', cvdSimDirectFunction(pool)],
    ['adapt', adaptDirectFunction(pool)],
    ['icc-cmyk', iccCmykDirectFunction(pool)],
    ...lutDirectFunctions(pool),
    ...metricsDirectFunctions(pool),
    ...gmaDirect.byPart,
    ...solveDirect.byPart,
    ...spectralDirect.byPart,
    ['spectral-31', spectral31Direct.spectral31Fn],
    ['soft-proof', softProofDirect.softProofFn],
  ]);

  const helpersBefore = {
    ...readableTextDirect.helpersBefore,
    ...mixDirect.helpersBefore,
    ...paletteDirect.helpersBefore,
    ...okhslDirect.helpersBefore,
    ...hdrDirect.helpersBefore,
    ...gmaDirect.helpersBefore,
    ...solveDirect.helpersBefore,
    ...spectralDirect.helpersBefore,
    'delta-e': [readbackFunctions()],
  };

  const fnChunks = [coreFnCss, stopsFunctions(gradientMapper)];
  for (const f of FUNCTIONS) {
    if (helpersBefore[f.cls]) fnChunks.push(...helpersBefore[f.cls]);
    const fnCss = directByPart.get(f.cls);
    if (!fnCss) throw new Error(`fn-wiring: missing PartIR @function emitter for part "${f.cls}"`);
    fnChunks.push(fnCss);
  }
  const evCss = pool.emit();
  if (evCss) fnChunks.push(evCss);
  return fnChunks.filter(Boolean).join('\n');
}
