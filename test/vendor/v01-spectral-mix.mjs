// Pure-CSS neural spectral-mix part adapter (unified PartIR class + @function, zero fonts).
import { noneHueGuardCss } from '../../src/modules/common.mjs';
import { neuralSpectralIr, neuralSpectralPart } from './v02-neural-color.mjs';
import { compileHelperFunction, compilePartClass, compilePartFunction } from '../../src/modules/part-ir.mjs';

const prefix = '--gamut--jh-';
const prop = (key) => prefix + key;
const ref = (key) => `var(${prop(key)})`;
const XYZ = ['x', 'y', 'z'];
const calc = (expr) => `calc(${expr})`;

// 6-band least-squares fitted Kubelka-Munk quadrature weights (exact white-point Lagrange constraint, 1-digit t)
export const NEURAL_BANDS = [430, 460, 535, 565, 610, 655];
export const NEURAL_LIGHTS = {
  d65: [[0.07, -0.026667, 0.34], [0.10667, 0.11667, 0.66], [0.043333, 0.39667, 0.16667], [0.29, 0.28, -0.093333], [0.34667, 0.20333, 0.02], [0.093333, 0.03, -0.0033333]],
  a: [[0.043333, -0.01, 0.24], [0.12, 0.093333, 0.74333], [0.02, 0.28667, 0.23], [0.20667, 0.33667, -0.16333], [0.41, 0.24333, 0.036667], [0.15, 0.05, 0.0033333]],
  f11: [[0.083333, 0.0066667, 0.43333], [0.093333, 0.04, 0.61333], [0.093333, 0.38667, 0.083333], [0.15333, 0.30333, -0.053333], [0.49, 0.25, 0.013333], [0.036667, 0.013333, 0]],
};

function ksPolyChannels(wavelengths, sf = 9) {
  const polynomial = wavelengths
    ? wavelengths.map((nm) => {
      const t = (nm - 550) / 150;
      if (t === 0) return 'z';
      const ts = String(+t.toPrecision(sf));
      return calc(`(x * ${ts} + y) * ${ts} + z`);
    })
    : Array(3).fill(calc('(x * ((var(--gamut-wavelength,550) - 550) / 150) + y) * ((var(--gamut-wavelength,550) - 550) / 150) + z'));
  while (polynomial.length < 3) polynomial.push('0');
  return polynomial;
}

export function spectralMixPartIr({ e1Prop = prop('e1') } = {}) {
  const partGroups = Array.from({ length: Math.ceil(NEURAL_BANDS.length / 3) }, (_, i) => NEURAL_BANDS.slice(3 * i, 3 * i + 3));
  const leaves = 3;
  const weight = (value) => +value.toFixed(2);
  const terms = Object.fromEntries(Object.entries(NEURAL_LIGHTS).map(([name, rows]) => [name, partGroups.map((ws, j) =>
    XYZ.map((_, ch) => {
      const ts = ws.flatMap((__, k) => {
        const w = weight(leaves * rows[3 * j + k][ch]);
        return w === 0 ? [] : [`${w} * ${XYZ[k]}`];
      });
      return calc(ts.length ? ts.join(' + ').replaceAll('+ -', '- ') : '0');
    }).join(' '))]));
  const p1 = e1Prop === '--gamut--rb-o' ? 'var(--gamut--sm-in1)' : 'var(--gamut-pigment-1,var(--gamut-pigment,var(--gamut-in,currentColor)))';
  const p2 = e1Prop === '--gamut--rb-o' ? 'var(--gamut--sm-in2)' : 'var(--gamut-pigment-2,var(--gamut-pigment-1,var(--gamut-in,currentColor)))';
  const p1Ref = ref('p1'), p2Ref = ref('p2');
  const w1 = 'max(0,var(--gamut-weight-1,1))';
  const w2 = 'max(0,var(--gamut-weight-2,1))';
  const ksTpl = prop('ks'), rfTpl = prop('rf'), wxProp = prop('wx'), wyProp = prop('wy');
  const tpProp = prop('tp'), gtProp = prop('gt'), wmProp = prop('wm');
  const polyTpls = partGroups.map((ws, i) => ({ name: prop('t' + i), expr: `${ksPolyChannels(ws, 3).join(' ')} / 1` }));
  const m1 = `color(from ${p1Ref} xyz calc(${w1} * alpha) none calc((1 - sign(max(0,x,y,z))) * sign(${w1} * alpha)) / 1)`;
  const m2 = `color(from ${p2Ref} xyz none calc(${w2} * alpha) calc((1 - sign(max(0,x,y,z))) * sign(${w2} * alpha)) / 1)`;
  const shExpr = `color(from color-mix(in xyz,${m1},${m2}) xyz calc(x / max(1e-9,x + y)) calc(y / max(1e-9,x + y)) calc(sign(z)) / calc(sign(x + y)))`;
  const ksBody = `${XYZ.map((c) => calc(`(hypot(1,${c}) - ${c}) * (hypot(1,${c}) - ${c}) * (hypot(1,${c}) - ${c}) / (4 * hypot(1,${c}))`)).join(' ')} / none`;
  const rfBody = XYZ.map((c) => calc(`1 / (1 + ${c} + sqrt(${c} * (${c} + 2)))`)).join(' ');
  const ksEval = (src, polyTpl) => `color(from color(from ${src} xyz var(${polyTpl})) xyz var(${ksTpl}))`;
  const mixKsInline = (polyTpl) => `color-mix(in xyz,color-mix(in xyz,${ksEval(`var(${e1Prop})`, polyTpl)},${ref('wx')}),color-mix(in xyz,${ksEval(ref('e2'), polyTpl)},${ref('wy')}))`;
  const mixParts = partGroups.map((_, i) =>
    `color(from color(from ${mixKsInline(polyTpls[i].name)} xyz var(${rfTpl}) / 1) xyz var(${prop('l' + i)},${terms.d65[i]}) / 1)`);
  const mixSum = `color-mix(in xyz,${mixParts[0]},${mixParts[1]})`;
  const gate = `color(from ${ref('sh')} xyz none none none / calc(.25 + .25 * alpha + .5 * (1 - z) * alpha))`;
  const wmTail = `${XYZ.map((c) => calc(`${c} * clamp(0,sign(alpha - .75),1)`)).join(' ')} / calc(clamp(0,sign(alpha - .375),1))`;
  const withMass = (color) => `color(from color-mix(in xyz,color(from ${color} xyz calc(2 * x / 3) calc(2 * y / 3) calc(2 * z / 3) / none),var(${gtProp})) xyz var(${wmProp}))`;
  const withMassNone = (colorNone) => `color(from color-mix(in xyz,${colorNone},var(${gtProp})) xyz var(${wmProp}))`;
  const commonSteps = [
    { name: prop('p2'), expr: p2 },
    { name: ksTpl, expr: ksBody },
    { name: rfTpl, expr: rfBody },
    { name: gtProp, expr: gate },
    { name: wmProp, expr: wmTail },
    ...polyTpls,
    { name: prop('tl'), expr: 'calc((var(--gamut-wavelength,550) - 550) / 150)' },
    { name: tpProp, expr: `calc((x * ${ref('tl')} + y) * ${ref('tl')} + z)` },
    { name: prop('tr'), expr: `var(${tpProp}) var(${tpProp}) var(${tpProp}) / 1` },
    { name: wxProp, expr: `color(from ${ref('sh')} xyz none none none / x)` },
    { name: wyProp, expr: `color(from ${ref('sh')} xyz none none none / y)` },
    { name: prop('sh'), expr: shExpr },
  ];
  const lightModifiers = Object.entries(terms).map(([light, values]) => ({
    selector: light === 'f11' ? '.illuminant-f11, .illuminant-fl11' : `.illuminant-${light}`,
    decls: values.map((v, i) => ({ name: prop('l' + i), expr: light === 'd65' ? 'initial' : v })),
  }));
  const p1Css = neuralSpectralPart('.spectral-mix-lookup, .spectral-mix', p1Ref, { keyPrefix: '--gamut--jh-net-', output: e1Prop, weightPrefix: '--gamut--jh-w-', emitWeights: true, outAlpha: '1', extraDecls: [`${prop('p1')}:${p1}`] });
  const p2Css = neuralSpectralPart('.spectral-mix', p2Ref, { keyPrefix: '--gamut--jh-net2-', output: prop('e2'), weightPrefix: '--gamut--jh-w-', emitWeights: false, outAlpha: '1' });
  return {
    p1, p2, commonSteps, lightModifiers, p1Css, p2Css,
    outExpr: withMass(mixSum),
    reflExpr: withMassNone(`color(from ${mixKsInline(prop('tr'))} xyz var(${rfTpl}) / none)`),
  };
}

export function spectralMixDirectFunctions(pool) {
  const k = spectralMixPartIr();
  const netIr = neuralSpectralIr('var(--gamut-pigment-1)', { keyPrefix: '--gamut--jh-net-', weightPrefix: '--gamut--jh-w-' });
  const smCoeffFn = compileHelperFunction({
    fnName: '--gamut--sm-coeff',
    args: ['--gamut-pigment-1 <color>: currentColor'],
    registers: [],
    steps: netIr.steps,
    result: netIr.result,
    returnType: '<color>',
    paramSteps: true,
  });
  const spectralMixFn = compilePartFunction({
    name: 'spectral-mix',
    args: ['--gamut-pigment-1', '--gamut-pigment-2 none', '--gamut-weight-1 none', '--gamut-weight-2 none'],
    registers: ['e1', 'sh'].map((x) => ({ name: prop(x), syntax: '<color>', initial: 'transparent' })),
    steps: [
      { name: '--gamut-pigment', expr: 'initial' },
      { name: '--gamut-in', expr: 'initial' },
      { name: prop('l0'), expr: 'initial' },
      { name: prop('l1'), expr: 'initial' },
      { name: prop('p1'), expr: k.p1 },
      { name: prop('e1'), expr: `--gamut--sm-coeff(${k.p1})` },
      { name: prop('e2'), expr: `--gamut--sm-coeff(${k.p2})` },
      ...k.commonSteps,
    ],
    outExpr: k.outExpr,
  }, pool);
  return {
    helpersBefore: { 'spectral-mix': [smCoeffFn] },
    byPart: new Map([['spectral-mix', spectralMixFn]]),
  };
}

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
    const nh1 = noneHueGuardCss(['.spectral-mix-lookup', '.spectral-mix'], { prop: '--gamut--sm-in1', src: 'var(--gamut-pigment-1,var(--gamut-pigment,var(--gamut-in,currentColor)))', prefix: '--gamut--smq1-' });
    const nh2 = noneHueGuardCss('.spectral-mix', { prop: '--gamut--sm-in2', src: 'var(--gamut-pigment-2,var(--gamut-pigment-1,var(--gamut-in,currentColor)))', prefix: '--gamut--smq2-' });
    spectralCache = [nh1, nh2, k.p1Css, k.p2Css, classCss].join('\n');
  }
  return spectralCache;
}
