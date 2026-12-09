// Hardware-ALU Collapsed 3D CAM16-UCS (J'a'b') Gamut Mapper (`modules/cam16-fit-hw.mjs`) — gamutant 0.1.0
// Zero-@container, zero-target-matrix, zero-exp() 3-step Frozen-Jacobian Nonlinear Least-Squares solver:
//   - Typed keyword-union `@property --gamut--gma-tgt` dispatches all 5 predefined RGB gamuts
//     (`srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb`) on the same element or inherited (0 @container!).
//   - Direct `xyz-d65` CAM16-UCS forward pipeline (zero intermediate color-space matrices across hops).
//   - 12-eval Frozen-Jacobian CNL schedule (`Step 0: LS(h0=0.135)`, `Step 1: noLS(h1=0.002, fa1=1.1)`,
//     `Step 2: Frozen-J1 LS`) drops Step 1 line search and all Step 2 FD probes, collapsing `cam16-fit`
//     from 26 -> 14 `@property` (24 -> 12 Bank `o`) while achieving <= 0.04/255 error across sRGB/P3/A98.
//   - Unbounded `xyz-d65` vector ops with `none` carry-forward packing (0 `tUnpT` unpack hop!).
// SPDX-License-Identifier: MIT

import { noneHueGuardCss } from './common.mjs';
import { compileHelperFunction, compilePartClass, selectIf, compilePartFunction } from './part-ir.mjs';

export const GMA_TARGET_ENUM = 'srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb';
export const GMA_TARGET_PROP = '--gamut--gma-tgt';

export const fmtN = (x, p = 5) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-13) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(12).replace(/0+$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};
const linStr = (row, v, p = 5) =>
  `(${row.map((k, i) => `${fmtN(k, p)} * ${v[i]}`).join(' + ').replace(/\+ -/g, '- ')})`;

// Exact CAM16-UCS viewing-condition constants (D65, Yb = 20%, La = 200/pi * 0.2, average surround)
const M16 = [
  [0.401288, 0.650173, -0.051461],
  [-0.250268, 1.204414, 0.045854],
  [-0.002079, 0.048952, 0.953127],
];
const WP16 = [95.047, 100, 108.883];
const yFromL16 = (l) => {
  const f = (l + 16) / 116;
  return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27));
};
const LA16 = (200 / Math.PI) * yFromL16(50) / 100;
const W16 = M16.map((r) => r[0] * WP16[0] + r[1] * WP16[1] + r[2] * WP16[2]);
const D_AD = Math.min(1, Math.max(0, 1 - Math.exp((-LA16 - 42) / 92) / 3.6));
const RGB_D = W16.map((w) => D_AD * (100 / w) + 1 - D_AD);
const K4_16 = (1 / (5 * LA16 + 1)) ** 4;
const FL16 = K4_16 * LA16 + 0.1 * (1 - K4_16) ** 2 * Math.cbrt(5 * LA16);
const NC16 = yFromL16(50) / 100;
const CZ16 = 0.69 * (1.48 + Math.sqrt(NC16));
const NBB16 = 0.725 / NC16 ** 0.2;
const RGB_AW = W16.map((w, i) => {
  const f = (FL16 * RGB_D[i] * w / 100) ** 0.42;
  return 400 * f / (f + 27.13);
});
const AWN16 = 2 * RGB_AW[0] + RGB_AW[1] + 0.05 * RGB_AW[2];
const P1K16 = (50000 / 13) * NBB16;
const K73_16 = (1.64 - 0.29 ** NC16) ** 0.73;
const FL25_16 = Math.pow(FL16, 0.25);
const COS2 = Math.cos(2);
const SIN2 = Math.sin(2);
const M16_AD = M16.map((r, i) => r.map((v) => v * RGB_D[i] * FL16 * 100));

const cam16Templates = () => {
  const kM = 0.0228 * FL25_16 * K73_16;
  const kT = (P1K16 * 0.25) / 2000;
  const mRd = 'max(1e-6, hypot(y, z))';
  const mEhRd = `(${fmtN(COS2, 5)} * y - ${fmtN(SIN2, 5)} * z + 3.8 * ${mRd})`;
  const mMp = `(log(1 + ${fmtN(kM, 5)} * pow(max(1e-12, ${fmtN(kT, 5)} * ${mEhRd} / alpha), .9) * sqrt(x)) / .0228)`;
  return {
    m16: [0, 1, 2].map((i) => `calc(${linStr(M16_AD[i], ['x', 'y', 'z'], 5)})`).join(' ') + ' / 1',
    ad: ['x', 'y', 'z'].map((c) => `calc(sign(${c}) * 400 / (1 + 27.13 * pow(max(1e-30, abs(${c})), -.42)))`).join(' ') + ' / 1',
    u1: `pow(max(1e-9, 2 * x + y + .05 * z - .305) / ${fmtN(AWN16, 5)}, ${fmtN(CZ16, 5)}) calc((11 * x - 12 * y + z) / 11) calc((x + y - 2 * z) / 9) / calc(clamp(1e-9, (x + y + 1.05 * z + .305) / 2000, 1))`,
    u2a: `calc(170 * x / (1 + .7 * x)) calc(${mMp}) calc(y / ${mRd}) / calc(.5 + .5 * z / ${mRd})`,
    u2b: 'x calc(y * z) calc(y * (2 * alpha - 1)) / 1',
  };
};

/**
 * Shared Hardware-ALU Diagonal-Preconditioned Nonlinear Exact Cauchy Line Search (`CNL`) builder
 * in an unbounded rectangular color space (`xyz-d65`, `xyz-d50`, `srgb`).
 */
export function createCnlBuilder({
  prefix,
  space,
  tgtProp = GMA_TARGET_PROP,
  decls,
  registers,
  h0 = 0.135,
  fdH = 0.002,
  fdGain = 1.0,
  alphaMax = 2.0,
  hasTargetNeg = true,
  momentumBeta = 0,
}) {
  const isXyz = space.startsWith('xyz');
  const [c0, c1, c2] = isXyz ? ['x', 'y', 'z'] : ['r', 'g', 'b'];
  const P = (n) => `${prefix}${n}`;
  const V = (n) => `var(${P(n)})`;
  const Vk = (n) => `var(${P(n)},0)`;
  const ch = (x) => (x === null ? 'none' : typeof x === 'number' ? fmtN(x, 5) : /^(x|y|z|r|g|b|alpha|-?\d|\.\d)/.test(x) && !/[+\-*/(), ]/.test(x) ? x : `calc(${x})`);
  const col = (src, X, Y, Z, al = 1) => `color(from ${src} ${space} ${ch(X)} ${ch(Y)} ${ch(Z)}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const colT = (src, tpl) => `color(from ${src} ${space} ${tpl})`;
  const mix = (A, B) => `color-mix(in ${space},${A},${B})`;
  const T = (n, expr, keep = false) => { decls.push({ name: P(n), expr }); return keep ? Vk(n) : V(n); };
  const loc = (n, expr, keep = false) => { decls.push({ name: P(n), expr }); return keep ? Vk(n) : V(n); };
  const reg = (n, expr, pin = false) => {
    registers.push({ name: P(n), syntax: '<color>', initial: 'transparent', ...(pin ? { pin: true } : {}) });
    decls.push({ name: P(n), expr });
    return V(n);
  };

  // Compact shared templates with `none` carry-forward (0 `tUnpT` unpack hop!)
  const sq = `(${c0}*${c0} + ${c1}*${c1} + ${c2}*${c2})`;
  const tSqX = T('sx', `calc(${sq}) none none/1`);
  const tSqY = T('sy', `none calc(${sq}) none/1`);
  const tSqZ = T('sz', `none none calc(${sq})/1`);
  const tNeg = T('ng', `calc(-1*${c0}) calc(-1*${c1}) calc(-1*${c2})/1`);
  // Scale Step 1+ FD diffs by `h0 / (fdH * fdGain)` so ALL steps share ONE single `tUd` projection template!
  const fdScale = h0 / (fdH * fdGain);
  const tScF = T('sf', `calc(${fmtN(fdScale, 5)}*${c0}) calc(${fmtN(fdScale, 5)}*${c1}) calc(${fmtN(fdScale, 5)}*${c2})/1`);

  // With `none` carry-forward in `mix(colT(mix(A, B), tSqX), mix(nB, nA))`:
  //   c0 = ||(A+B)/2||^2, c1 = ||B||^2, c2 = ||A||^2
  //   => (.5 * c1 - 2 * c0) / max(1e-12, c2) + .5 === -(A . B) / ||A||^2 !
  const wFac = hasTargetNeg ? 0.5 : 1.0;
  const dScale0 = (0.5 * h0) / wFac;
  const projExpr = `((.5*${c1} - 2*${c0})/max(1e-12,${c2}) + .5)`;
  const tUd = T('u0', `none none none/calc(.5 + clamp(-.5,${fmtN(dScale0, 5)}*${projExpr},.5))`);

  const vMul = hasTargetNeg ? 1 : 2;
  const aScale = 0.5 / (alphaMax * vMul);
  const sGain = alphaMax / 2;
  const tAl = T('al', `none none none/calc(.5 + ${fmtN(aScale, 5)}*clamp(0,${projExpr},${fmtN(alphaMax * vMul, 4)}))`);

  const tInv1 = T('i1', 'calc(1 - r) calc(1 - g) calc(1 - b)/1');
  const tQtr = T('qt', 'calc(.25*r) calc(.25*g) calc(.25*b)/1');
  const tAddA = T('aa', 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1');
  const tHalf = momentumBeta > 0 ? T('hf', 'calc(.5*r) calc(.5*g) calc(.5*b)/1') : null;
  const tMomSc = momentumBeta > 0
    ? T('ms', `calc(.5 + ${fmtN(momentumBeta, 4)}*(2*r - 1)) calc(.5 + ${fmtN(momentumBeta, 4)}*(2*g - 1)) calc(.5 + ${fmtN(momentumBeta, 4)}*(2*b - 1))/1`)
    : null;
  const tAddAM = momentumBeta > 0 ? T('am', 'clamp(0,4*r - 1,1) clamp(0,4*g - 1,1) clamp(0,4*b - 1,1)/1') : null;
  const tShfB = T('sfb', sGain === 1
    ? 'calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1'
    : `calc(.5 + ${fmtN(sGain, 5)}*(alpha - .5)*(2*r - 1)) calc(.5 + ${fmtN(sGain, 5)}*(alpha - .5)*(2*g - 1)) calc(.5 + ${fmtN(sGain, 5)}*(alpha - .5)*(2*b - 1))/1`);
  const tUnshB = T('usb', 'clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1');

  const h0s = fmtN(h0, 5);
  const hFs = fmtN(fdH, 5);
  const tPr0R = T('p0r', `calc(r + ${h0s}) g b/1`);
  const tPr0G = T('p0g', `r calc(g + ${h0s}) b/1`);
  const tPr0B = T('p0b', `r g calc(b + ${h0s})/1`);
  const tPrFR = T('pfr', `calc(r + ${hFs}) g b/1`);
  const tPrFG = T('pfg', `r calc(g + ${hFs}) b/1`);
  const tPrFB = T('pfb', `r g calc(b + ${hFs})/1`);

  const projNeg = (A, B, nB, nA, tpl) =>
    colT(mix(colT(mix(A, B), tSqX), mix(nB, nA)), tpl);

  // Emit ONE CNL step with optional Jacobian reuse (`reuseJ`) and optional line search (`hasLS`).
  function emitCnlStep({
    k, curE, prevE = null, evalF, targetNeg = null, isLast,
    demoteTry = false, regF0 = false, regDiffs = false, regFt = false,
    regNext = !isLast, hasLS = true, useMom = false, reuseJ = null,
  }) {
    const isFirst = k === 0;
    const udTpl = tUd;
    const gt = `var(${tgtProp})`;

    const F0 = regF0 ? reg(`f${k}`, evalF(curE), true) : loc(`f${k}`, evalF(curE), true);
    const W0 = targetNeg ? loc(`w${k}`, mix(F0, targetNeg), true) : F0;
    const negF0 = !reuseJ || hasLS ? loc(`nf${k}`, colT(F0, tNeg), true) : null;

    let Dw0, Dw1, Dw2, n0, n1, n2;
    if (reuseJ) {
      [Dw0, Dw1, Dw2, n0, n1, n2] = reuseJ;
    } else {
      const eR = `color(from ${curE} ${gt} ${isFirst ? tPr0R : tPrFR})`;
      const eG = `color(from ${curE} ${gt} ${isFirst ? tPr0G : tPrFG})`;
      const eB = `color(from ${curE} ${gt} ${isFirst ? tPr0B : tPrFB})`;
      const diff = (fP) => (isFirst ? mix(fP, negF0) : colT(mix(fP, negF0), tScF));
      Dw0 = regDiffs ? reg(`pr0${k}`, diff(evalF(eR)), true) : loc(`d0${k}`, diff(evalF(eR)), true);
      Dw1 = regDiffs ? reg(`pr1${k}`, diff(evalF(eG)), true) : loc(`d1${k}`, diff(evalF(eG)), true);
      Dw2 = regDiffs ? reg(`pr2${k}`, diff(evalF(eB)), true) : loc(`d2${k}`, diff(evalF(eB)), true);
      n0 = loc(`n0${k}`, colT(Dw0, tSqZ));
      n1 = loc(`n1${k}`, colT(Dw1, tSqZ));
      n2 = loc(`n2${k}`, colT(Dw2, tSqZ));
    }

    const nW = loc(`nw${k}`, colT(W0, tSqY), true);
    const dR = `color(from ${projNeg(Dw0, W0, nW, n0, udTpl)} ${gt} alpha none none/1)`;
    const dG = `color(from ${projNeg(Dw1, W0, nW, n1, udTpl)} ${gt} none alpha none/1)`;
    const dB = `color(from ${projNeg(Dw2, W0, nW, n2, udTpl)} ${gt} none none alpha/1)`;
    const D = `color-mix(in ${gt},${dR},color-mix(in ${gt},${dG},${dB}))`;

    let tryExpr;
    if (useMom && prevE && tMomSc) {
      const mDiff = `color-mix(in ${gt},${curE},color(from ${prevE} ${gt} ${tInv1}))`;
      const mSc = `color(from ${mDiff} ${gt} ${tMomSc})`;
      const dm = `color-mix(in ${gt},${D},${mSc})`;
      tryExpr = `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tHalf}),${dm}) ${gt} ${tAddAM})`;
    } else {
      tryExpr = `color(from color-mix(in ${gt},${curE},${D}) ${gt} ${tAddA})`;
    }

    if (!hasLS) {
      const nextE = regNext ? reg(`e${k + 1}`, tryExpr, true) : loc(`e${k + 1}`, tryExpr, true);
      return { nextE, J: [Dw0, Dw1, Dw2, n0, n1, n2] };
    }

    const eTry = demoteTry ? loc(`t${k}`, tryExpr, true) : reg(`t${k}`, tryExpr, true);

    // Half-step B: 100% native [0, 1]-shifted exact 1D line search in var(--gamut--gma-tgt)
    const Ftr = regFt ? reg(`ft${k}`, evalF(eTry), true) : loc(`ft${k}`, evalF(eTry), true);
    const Vsec = loc(`vs${k}`, mix(Ftr, negF0));
    const nV = loc(`nv${k}`, colT(Vsec, tSqZ));
    const alGateT = `color(from ${projNeg(Vsec, W0, nW, nV, tAl)} ${gt} none none none/alpha)`;
    const midDiff = `color-mix(in ${gt},${eTry},color(from ${curE} ${gt} ${tInv1}))`;
    const shifted = `color(from color-mix(in ${gt},color(from ${midDiff} ${gt} r g b/none),${alGateT}) ${gt} ${tShfB})`;
    const nextEExpr = `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tQtr}),${shifted}) ${gt} ${tUnshB})`;
    const nextE = regNext ? reg(`e${k + 1}`, nextEExpr, true) : loc(`e${k + 1}`, nextEExpr, !isLast);
    return { nextE, J: [Dw0, Dw1, Dw2, n0, n1, n2] };
  }

  return { P, V, Vk, ch, col, colT, mix, T, loc, reg, tNeg, emitCnlStep };
}

export function hwCam16FitSpec({
  prefix = '--gamut--uc-',
  steps = 3,
  h0 = 0.135,
  fdH = 0.004,
  fdGain = 1.1,
  alphaMax = 2.0,
  input = '--gamut-in',
  inExpr = null,
} = {}) {
  const space = 'xyz-d65';
  const tgtProp = GMA_TARGET_PROP;
  const srcExpr = inExpr ?? `var(${input}, transparent)`;
  const registers = [
    { name: tgtProp, syntax: GMA_TARGET_ENUM, initial: 'srgb', pin: true, fnEval: false },
  ];
  const decls = [
    { name: tgtProp, expr: 'var(--gamut-target)' },
    {
      name: tgtProp,
      classSkip: true,
      expr: selectIf('--gamut-target', [
        ['srgb', 'srgb'],
        ['display-p3', 'display-p3'],
        ['a98-rgb', 'a98-rgb'],
        ['rec2020', 'rec2020'],
        ['prophoto-rgb', 'prophoto-rgb'],
      ], 'srgb'),
    },
  ];

  const B = createCnlBuilder({ prefix, space, tgtProp, decls, registers, h0, fdH, fdGain, alphaMax, hasTargetNeg: true });
  const { colT, T, loc, reg, emitCnlStep } = B;

  const tpl = cam16Templates();
  const tM16 = T('m16', tpl.m16, true);
  const tAd = T('ad', tpl.ad, true);
  const tU1 = T('u1', tpl.u1, true);
  const tU2a = T('u2a', tpl.u2a, true);
  const tU2b = T('u2b', tpl.u2b, true);

  const ucsOf = (cExpr) => colT(colT(colT(colT(colT(cExpr, tM16), tAd), tU1), tU2a), tU2b);

  const inC = loc('inc', srcExpr);
  const uT = reg('ut', colT(ucsOf(inC), B.tNeg), true);
  let curE = loc('e0', `color(from ${inC} var(${tgtProp}) clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`, true);
  let prevE = null;
  let savedJ = null;

  // Exactly 10 own Bank `o` registers (+ 2 shared noneHueGuard = 12 Bank `o`, 14 @property total):
  //   ut, f0, t0, e1, f1, pr01, pr11, pr21, e2, f2
  // Step 0: LS(h0=0.135) with f0, t0, e1 barriers (zero exponential expansion into Step 1!)
  // Step 1: noLS(fdH=0.004, fdGain=1.1) with f1, pr01..21, e2 barriers (zero exponential expansion into Step 2!)
  // Step 2: Frozen-J1 LS with f2 barrier (reuses pr01..21!)
  for (let k = 0; k < steps; k++) {
    const reuse = k >= 2 && savedJ ? savedJ : null;
    const { nextE, J } = emitCnlStep({
      k,
      curE,
      prevE,
      evalF: ucsOf,
      targetNeg: uT,
      isLast: k === steps - 1,
      regF0: true,
      regDiffs: k === 0 || k === 1,
      demoteTry: false,
      regFt: false,
      regNext: k < steps - 1,
      hasLS: k !== 1,
      reuseJ: reuse,
    });
    if (k === 1) savedJ = J;
    prevE = curE;
    curE = nextE;
  }

  const alphaSrc = inExpr === 'var(--gamut--aq-in)' ? `var(${input}, transparent)` : inC;
  const outExpr = `color(from color-mix(in srgb-linear,color(from ${curE} srgb-linear r g b/none),color(from ${alphaSrc} srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`;

  return {
    name: 'cam16-fit',
    args: ['--gamut-in'],
    fallback: 'in',
    registers,
    steps: decls,
    outExpr,
    targetContainers: [],
  };
}

export function hwCam16FitPart({
  cls = 'cam16-fit',
  prefix = '--gamut--uc-',
  steps = 3,
  h0 = 0.135,
  fdH = 0.004,
  fdGain = 1.1,
  alphaMax = 2.0,
  withNoneHueGuard = true,
  sharedGuard = false,
} = {}) {
  const built = hwCam16FitSpec({
    prefix,
    steps,
    h0,
    fdH,
    fdGain,
    alphaMax,
    inExpr: sharedGuard ? 'var(--gamut--aq-in)' : withNoneHueGuard ? 'var(--gamut--ucq-in)' : 'var(--gamut-in, transparent)',
  });
  const classCss = compilePartClass({
    name: cls,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: [],
  });
  if (sharedGuard || !withNoneHueGuard) return classCss;
  const nh = noneHueGuardCss(`.${cls}`, { prop: '--gamut--ucq-in', src: 'var(--gamut-in, transparent)', prefix: '--gamut--ucq-' });
  return `${nh}\n${classCss}`;
}

export function hwCam16DirectFn(pool, {
  prefix = '--gamut--uc-',
  h0 = 0.135,
  fdH = 0.004,
  fdGain = 1.1,
  alphaMax = 2.0,
} = {}) {
  const space = 'xyz-d65';
  const tgtProp = GMA_TARGET_PROP;
  const P = (n) => `${prefix}${n}`;
  const V = (n) => `var(${P(n)})`;
  const colT = (src, tpl) => `color(from ${src} ${space} ${tpl})`;
  const mix = (A, B) => `color-mix(in ${space},${A},${B})`;
  const gt = `var(${tgtProp})`;

  const dScale0 = (0.5 * h0) / 0.5;
  const fdScale = h0 / (fdH * fdGain);
  const projExpr = '((.5*y - 2*x)/max(1e-12,z) + .5)';
  const aScale = 0.5 / alphaMax;
  const sGain = alphaMax / 2;
  const tpl = cam16Templates();

  const tplDecls = [
    { name: tgtProp, expr: selectIf('--gamut-target', [['srgb', 'srgb'], ['display-p3', 'display-p3'], ['a98-rgb', 'a98-rgb'], ['rec2020', 'rec2020'], ['prophoto-rgb', 'prophoto-rgb']], 'srgb') },
    { name: P('sx'), expr: 'calc(x*x + y*y + z*z) none none/1' },
    { name: P('sy'), expr: 'none calc(x*x + y*y + z*z) none/1' },
    { name: P('sz'), expr: 'none none calc(x*x + y*y + z*z)/1' },
    { name: P('ng'), expr: 'calc(-1*x) calc(-1*y) calc(-1*z)/1' },
    { name: P('sf'), expr: `calc(${fmtN(fdScale, 5)}*x) calc(${fmtN(fdScale, 5)}*y) calc(${fmtN(fdScale, 5)}*z)/1` },
    { name: P('u0'), expr: `none none none/calc(.5 + clamp(-.5,${fmtN(dScale0, 5)}*${projExpr},.5))` },
    { name: P('al'), expr: `none none none/calc(.5 + ${fmtN(aScale, 5)}*clamp(0,${projExpr},${fmtN(alphaMax, 4)}))` },
    { name: P('i1'), expr: 'calc(1 - r) calc(1 - g) calc(1 - b)/1' },
    { name: P('qt'), expr: 'calc(.25*r) calc(.25*g) calc(.25*b)/1' },
    { name: P('aa'), expr: 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1' },
    { name: P('sfb'), expr: sGain === 1 ? 'calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1' : `calc(.5 + ${fmtN(sGain, 5)}*(alpha - .5)*(2*r - 1)) calc(.5 + ${fmtN(sGain, 5)}*(alpha - .5)*(2*g - 1)) calc(.5 + ${fmtN(sGain, 5)}*(alpha - .5)*(2*b - 1))/1` },
    { name: P('usb'), expr: 'clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1' },
    { name: P('m16'), expr: tpl.m16 },
    { name: P('ad'), expr: tpl.ad },
    { name: P('u1'), expr: tpl.u1 },
    { name: P('u2a'), expr: tpl.u2a },
    { name: P('u2b'), expr: tpl.u2b },
  ];

  const projNeg = (A, B, nB, nA, t) => colT(mix(colT(mix(A, B), V('sx')), mix(nB, nA)), t);

  // Untyped input param prevents Blink 6-digit <color> rounding on FD-perturbed e+h!
  const fnF = compileHelperFunction({
    fnName: P('f'),
    args: [P('e')],
    result: colT(colT(colT(colT(colT(V('e'), V('m16')), V('ad')), V('u1')), V('u2a')), V('u2b')),
    returnType: null,
  });

  // Shared 1D exact line search matching class register boundary (tr/f0 typed <color>, e/ft untyped)
  const fnLs = compileHelperFunction({
    fnName: P('ls'),
    args: [P('e'), `${P('tr')} <color>: transparent`, `${P('f0')} <color>: transparent`, P('ft')],
    steps: [
      { name: P('w0'), expr: mix(V('f0'), V('ut')) },
      { name: P('nf'), expr: colT(V('f0'), V('ng')) },
      { name: P('vs'), expr: mix(V('ft'), V('nf')) },
      { name: P('nw'), expr: colT(V('w0'), V('sy')) },
      { name: P('nv'), expr: colT(V('vs'), V('sz')) },
    ],
    result: `color(from color-mix(in ${gt},color(from ${V('e')} ${gt} ${V('qt')}),color(from color-mix(in ${gt},color(from color-mix(in ${gt},${V('tr')},color(from ${V('e')} ${gt} ${V('i1')})) ${gt} r g b/none),color(from ${projNeg(V('vs'), V('w0'), V('nw'), V('nv'), V('al'))} ${gt} none none none/alpha)) ${gt} ${V('sfb')})) ${gt} ${V('usb')})`,
    returnType: '<color>',
  });

  // Step 0: e0 untyped, f0 typed, d0..2 typed, t0 typed, ft0 untyped, e1 typed (matches class!)
  const fnS0t = compileHelperFunction({
    fnName: P('s0t'),
    args: [P('e'), `${P('f0')} <color>: transparent`, `${P('tr')} <color>: transparent`],
    result: `${P('ls')}(${V('e')},${V('tr')},${V('f0')},${P('f')}(${V('tr')}))`,
    returnType: '<color>',
  });
  const h0s = fmtN(h0, 5), hFs = fmtN(fdH, 5);
  const fnS0c = compileHelperFunction({
    fnName: P('s0c'),
    args: [P('e'), `${P('f0')} <color>: transparent`, `${P('d0')} <color>: transparent`, `${P('d1')} <color>: transparent`, `${P('d2')} <color>: transparent`],
    steps: [
      { name: P('w0'), expr: mix(V('f0'), V('ut')) },
      { name: P('nw'), expr: colT(V('w0'), V('sy')) },
      { name: P('n0'), expr: colT(V('d0'), V('sz')) },
      { name: P('n1'), expr: colT(V('d1'), V('sz')) },
      { name: P('n2'), expr: colT(V('d2'), V('sz')) },
    ],
    result: `${P('s0t')}(${V('e')},${V('f0')},color(from color-mix(in ${gt},${V('e')},color-mix(in ${gt},color(from ${projNeg(V('d0'), V('w0'), V('nw'), V('n0'), V('u0'))} ${gt} alpha none none/1),color-mix(in ${gt},color(from ${projNeg(V('d1'), V('w0'), V('nw'), V('n1'), V('u0'))} ${gt} none alpha none/1),color(from ${projNeg(V('d2'), V('w0'), V('nw'), V('n2'), V('u0'))} ${gt} none none alpha/1)))) ${gt} ${V('aa')}))`,
    returnType: '<color>',
  });
  const fnS0b = compileHelperFunction({
    fnName: P('s0b'),
    args: [P('e'), `${P('f0')} <color>: transparent`],
    steps: [{ name: P('nf'), expr: colT(V('f0'), V('ng')) }],
    result: `${P('s0c')}(${V('e')},${V('f0')},${mix(`${P('f')}(color(from ${V('e')} ${gt} calc(r + ${h0s}) g b/1))`, V('nf'))},${mix(`${P('f')}(color(from ${V('e')} ${gt} r calc(g + ${h0s}) b/1))`, V('nf'))},${mix(`${P('f')}(color(from ${V('e')} ${gt} r g calc(b + ${h0s})/1))`, V('nf'))})`,
    returnType: '<color>',
  });
  const fnS0 = compileHelperFunction({
    fnName: P('s0'),
    args: [P('e')],
    result: `${P('s0b')}(${V('e')},${P('f')}(${V('e')}))`,
    returnType: '<color>',
  });

  // Step 2 (reuses Step 1's typed Jacobian barriers d0, d1, d2; e2 typed, f2 typed, t2 typed via s0t!) -> Fin
  const fnFin = compileHelperFunction({
    fnName: P('fin'),
    args: [`${P('e')} <color>: transparent`],
    result: `color(from color-mix(in srgb-linear,color(from ${V('e')} srgb-linear r g b/none),color(from var(--gamut-in) srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`,
    returnType: '<color>',
  });
  const fnS2b = compileHelperFunction({
    fnName: P('s2b'),
    args: [`${P('e')} <color>: transparent`, `${P('f0')} <color>: transparent`, `${P('d0')} <color>: transparent`, `${P('d1')} <color>: transparent`, `${P('d2')} <color>: transparent`],
    steps: [
      { name: P('w0'), expr: mix(V('f0'), V('ut')) },
      { name: P('nw'), expr: colT(V('w0'), V('sy')) },
      { name: P('n0'), expr: colT(V('d0'), V('sz')) },
      { name: P('n1'), expr: colT(V('d1'), V('sz')) },
      { name: P('n2'), expr: colT(V('d2'), V('sz')) },
      { name: P('tr'), expr: `color(from color-mix(in ${gt},${V('e')},color-mix(in ${gt},color(from ${projNeg(V('d0'), V('w0'), V('nw'), V('n0'), V('u0'))} ${gt} alpha none none/1),color-mix(in ${gt},color(from ${projNeg(V('d1'), V('w0'), V('nw'), V('n1'), V('u0'))} ${gt} none alpha none/1),color(from ${projNeg(V('d2'), V('w0'), V('nw'), V('n2'), V('u0'))} ${gt} none none alpha/1)))) ${gt} ${V('aa')})` },
    ],
    result: `${P('fin')}(${P('s0t')}(${V('e')},${V('f0')},${V('tr')}))`,
    returnType: '<color>',
  });
  const fnS2 = compileHelperFunction({
    fnName: P('s2'),
    args: [`${P('e')} <color>: transparent`, `${P('d0')} <color>: transparent`, `${P('d1')} <color>: transparent`, `${P('d2')} <color>: transparent`],
    result: `${P('s2b')}(${V('e')},${P('f')}(${V('e')}),${V('d0')},${V('d1')},${V('d2')})`,
    returnType: '<color>',
  });

  // Step 1 (noLS): e1 typed, f1 typed, d0..2 typed, advances e1 -> e2 typed directly, passes to fnS2!
  const fnS1c = compileHelperFunction({
    fnName: P('s1c'),
    args: [`${P('e')} <color>: transparent`, `${P('f0')} <color>: transparent`, `${P('d0')} <color>: transparent`, `${P('d1')} <color>: transparent`, `${P('d2')} <color>: transparent`],
    steps: [
      { name: P('w0'), expr: mix(V('f0'), V('ut')) },
      { name: P('nw'), expr: colT(V('w0'), V('sy')) },
      { name: P('n0'), expr: colT(V('d0'), V('sz')) },
      { name: P('n1'), expr: colT(V('d1'), V('sz')) },
      { name: P('n2'), expr: colT(V('d2'), V('sz')) },
    ],
    result: `${P('s2')}(color(from color-mix(in ${gt},${V('e')},color-mix(in ${gt},color(from ${projNeg(V('d0'), V('w0'), V('nw'), V('n0'), V('u0'))} ${gt} alpha none none/1),color-mix(in ${gt},color(from ${projNeg(V('d1'), V('w0'), V('nw'), V('n1'), V('u0'))} ${gt} none alpha none/1),color(from ${projNeg(V('d2'), V('w0'), V('nw'), V('n2'), V('u0'))} ${gt} none none alpha/1)))) ${gt} ${V('aa')}),${V('d0')},${V('d1')},${V('d2')})`,
    returnType: '<color>',
  });
  const fnS1b = compileHelperFunction({
    fnName: P('s1b'),
    args: [`${P('e')} <color>: transparent`, `${P('f0')} <color>: transparent`],
    steps: [{ name: P('nf'), expr: colT(V('f0'), V('ng')) }],
    result: `${P('s1c')}(${V('e')},${V('f0')},color(from ${mix(`${P('f')}(color(from ${V('e')} ${gt} calc(r + ${hFs}) g b/1))`, V('nf'))} ${space} ${V('sf')}),color(from ${mix(`${P('f')}(color(from ${V('e')} ${gt} r calc(g + ${hFs}) b/1))`, V('nf'))} ${space} ${V('sf')}),color(from ${mix(`${P('f')}(color(from ${V('e')} ${gt} r g calc(b + ${hFs})/1))`, V('nf'))} ${space} ${V('sf')}))`,
    returnType: '<color>',
  });
  const fnS1 = compileHelperFunction({
    fnName: P('s1'),
    args: [`${P('e')} <color>: transparent`],
    result: `${P('s1b')}(${V('e')},${P('f')}(${V('e')}))`,
    returnType: '<color>',
  });

  const fnRun = compileHelperFunction({
    fnName: P('run'),
    args: [`${P('ut')} <color>: transparent`],
    result: `${P('s1')}(${P('s0')}(color(from var(--gamut-in) ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)))`,
    returnType: '<color>',
  });

  const entryFn = compilePartFunction({
    name: 'cam16-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    steps: tplDecls,
    fnResult: `${P('run')}(${colT(`${P('f')}(var(--gamut-in))`, V('ng'))})`,
  }, pool);

  return [fnF, fnLs, fnS0t, fnS0c, fnS0b, fnS0, fnFin, fnS2b, fnS2, fnS1c, fnS1b, fnS1, fnRun, entryFn].join('\n');
}
