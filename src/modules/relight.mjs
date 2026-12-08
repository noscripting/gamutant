// Physical spectral surface relighting in CSS alone via Mallett & Yuksel (EGSR 2019) sRGB reflectance basis + CIE 1931
// 2-degree observer + CIE standard illuminants (A, D50, D65, FL2, FL11, LED-B1) + Bradford chromatic adaptation.
//   .relight (default: tungsten A, eye-adapted to D65)
//   .relight-{a,d50,d65,fl2,fl11,ledb1}   illuminant presets (or --gamut-illuminant container / function arg)
//   .relight-camera                       unadapted daylight-balanced camera view (no Bradford adaptation)
// 0 @property, 0 fonts, 0 animations, 1 element, zero runtime external dependencies.

import { noneHueGuardCss } from './common.mjs';

export const RELIGHT_ILLUMINANTS = Object.freeze(['a', 'd50', 'd65', 'fl2', 'fl11', 'ledb1']);

// Pre-integrated XYZ-D65 -> XYZ-D65 (eye, Bradford-adapted) and XYZ-D65 -> unadapted XYZ (camera) 3x3 matrices:

export const RELIGHT_MATRICES = Object.freeze({
  a: Object.freeze({
    eye: Object.freeze([
      [1.416623, -0.325322, -0.064881],
      [0.247297, 0.798773, -0.031053],
      [0.016426, 0.001199, 0.984564],
    ]),
    camera: Object.freeze([
      [1.74824, -0.307271, -0.234941],
      [0.442667, 0.681103, -0.09351],
      [-0.019881, 0.036848, 0.310244],
    ]),
  }),
  d50: Object.freeze({
    eye: Object.freeze([
      [1.103988, -0.078625, -0.018558],
      [0.059951, 0.949368, -0.005829],
      [-0.003304, 0.005959, 0.997411],
    ]),
    camera: Object.freeze([
      [1.158355, -0.060943, -0.069625],
      [0.092073, 0.937911, -0.023343],
      [-0.011786, 0.019504, 0.750025],
    ]),
  }),
  d65: Object.freeze({
    eye: Object.freeze([
      [1.000033, -0.000013, -0.000017],
      [0.000015, 0.999998, -0.000011],
      [-0.000004, 0.000038, 0.999968],
    ]),
    camera: Object.freeze([
      [1.00005, -0.000007, -0.000061],
      [0.000018, 1.00001, -0.000025],
      [-0.000013, 0.000055, 0.999725],
    ]),
  }),
  fl2: Object.freeze({
    eye: Object.freeze([
      [0.837452, 0.129431, 0.023014],
      [-0.007731, 1.018584, -0.010318],
      [0.034626, -0.065881, 1.030275],
    ]),
    camera: Object.freeze([
      [0.909914, 0.19189, -0.059561],
      [0.041167, 1.002189, -0.037938],
      [0.009049, -0.019023, 0.628397],
    ]),
  }),
  fl11: Object.freeze({
    eye: Object.freeze([
      [1.332578, -0.271233, -0.041199],
      [0.189592, 0.852806, -0.030306],
      [0.043175, -0.08245, 1.038027],
    ]),
    camera: Object.freeze([
      [1.483067, -0.24696, -0.140506],
      [0.279132, 0.805574, -0.065081],
      [0.009559, -0.02392, 0.604505],
    ]),
  }),
  ledb1: Object.freeze({
    eye: Object.freeze([
      [1.371564, -0.295754, -0.052707],
      [0.281779, 0.777335, -0.04146],
      [0.043907, -0.076035, 1.031498],
    ]),
    camera: Object.freeze([
      [1.720131, -0.258865, -0.23687],
      [0.482419, 0.658071, -0.107055],
      [-0.01036, 0.012896, 0.303989],
    ]),
  }),
});

const SRGB_LIN_TO_XYZ_D65 = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151036, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559185, 0.11919477979462599, 0.9505321522496607],
];

import { compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';

const fmtB = (x, dp = 4) => String(+x.toFixed(dp)).replace(/^(-?)0\./, '$1.');
const dotB = (row, dps) => row.map((v, j) => {
  const ch = 'xyz'[j], a = fmtB(Math.abs(v), dps ? dps[j] : 4);
  return j === 0 ? `${v < 0 ? '-' : ''}${a} * ${ch}` : `${v < 0 ? ' - ' : ' + '}${a} * ${ch}`;
}).join('');
const matRows = (m, dps) => m.map((r, i) => `calc(${dotB(r, dps ? dps[i] : null)})`).join(' ');

// Per-entry decimal precision trimmed greedily (max XYZ error 4.0e-4 <= 5e-4 across all illuminants, exact to last digit).
// Direct 1-hop eye/camera matrices eliminate Bradford fwd/inv + 3-lane cone polarization (-48 B br11, 10x faster runtime).
const EYE_DP = {
  a: [[3, 4, 3], [3, 3, 3], [3, 4, 3]],
  d50: [[3, 4, 4], [3, 3, 4], [3, 3, 3]],
  fl2: [[4, 4, 3], [3, 3, 4], [3, 3, 3]],
  fl11: [[4, 3, 4], [3, 4, 4], [3, 3, 3]],
  ledb1: [[3, 3, 3], [3, 3, 4], [3, 3, 4]],
};
const CAM_DP = {
  a: [[3, 3, 3], [3, 3, 4], [3, 3, 3]],
  d50: [[3, 3, 4], [3, 3, 3], [3, 3, 3]],
  fl2: [[3, 3, 3], [3, 3, 4], [3, 3, 4]],
  fl11: [[3, 3, 4], [3, 3, 3], [3, 3, 4]],
  ledb1: [[3, 3, 4], [4, 3, 3], [3, 4, 3]],
};

export function evalRelightJs(srgbLin, ill = 'a', camera = false) {
  const xyz = SRGB_LIN_TO_XYZ_D65.map((r) => r[0] * srgbLin[0] + r[1] * srgbLin[1] + r[2] * srgbLin[2]);
  const mat = RELIGHT_MATRICES[ill]?.[camera ? 'camera' : 'eye'] ?? RELIGHT_MATRICES.a.eye;
  return mat.map((r) => r[0] * xyz[0] + r[1] * xyz[1] + r[2] * xyz[2]);
}

export function relightPart({ sharedGuard = false } = {}) {
  const nonD65 = RELIGHT_ILLUMINANTS.filter((id) => id !== 'd65');
  const matDecls = (mode, dps) => nonD65.map((id) => ({
    name: `--gamut--rl-${id}`,
    expr: matRows(RELIGHT_MATRICES[id][mode], dps[id]),
  }));
  const illDecl = (id) => [{ name: '--gamut--rl-m', expr: id === 'd65' ? 'x y z' : `var(--gamut--rl-${id})` }];
  const inVar = sharedGuard ? 'var(--gamut--zc-in)' : 'var(--gamut--rl-in)';
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.relight', { prop: '--gamut--rl-in', prefix: '--gamut--rlq-' })}\n`;
  return `${guardCss}${compilePartClass({
    name: 'relight',
    steps: [
      ...matDecls('eye', EYE_DP),
      ...illDecl('a'),
    ],
    outExpr: `color(from ${inVar} xyz var(--gamut--rl-m) / alpha)`,
    // Emit @container blocks before .relight-* modifiers so single-class modifiers (.relight-d50, .relight-camera)
    // beat @container {.relight} by source order; .relight-camera swaps the 5 indirect illuminant matrix vars in place.
    blocks: [
      ...RELIGHT_ILLUMINANTS.filter((id) => id !== 'a').map((id) => ({
        at: `@container style(--gamut-illuminant: ${id})`,
        rules: [{ selector: '.relight', decls: illDecl(id) }],
      })),
      { selector: '.relight-camera', decls: matDecls('camera', CAM_DP) },
      ...RELIGHT_ILLUMINANTS.map((id) => ({ selector: `.relight-${id}`, decls: illDecl(id) })),
    ],
  })}`;
}

export function relightDirectFunction(pool) {
  const matIf = selectIf(
    '--gamut-illuminant',
    RELIGHT_ILLUMINANTS.map((id) => [id, id === 'd65' ? 'x y z' : matRows(RELIGHT_MATRICES[id].eye, EYE_DP[id])]),
    'a',
  );
  return compilePartFunction({
    name: 'relight',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-illuminant none'],
    steps: [{ name: '--gamut--rl-m', expr: matIf }],
    outExpr: 'color(from var(--gamut-in, black) xyz var(--gamut--rl-m) / alpha)',
  }, pool);
}
