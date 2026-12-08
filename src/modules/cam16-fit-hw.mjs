// Hardware-ALU Collapsed 3D CAM16-UCS (J'a'b') Gamut Mapper (`modules/cam16-fit-hw.mjs`) — gamutant 0.0.7
// Zero-@container, zero-target-matrix, zero-exp(), single-log() 3-vector Nonlinear Least-Squares solver:
//   - Typed keyword-union `@property --gamut--gma-tgt` dispatches all 5 predefined RGB gamuts
//     (`srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb`) on the same element or inherited (0 @container!).
//   - State `E_k` and trial `T_k` live natively in `var(--gamut--gma-tgt)` on [0, 1]^3 (100% WebKit rec2020/prophoto safe,
//     ZERO target-space teleports inside `evalF()` AND ZERO reverse `tgtToRaw` teleports!).
//   - Diagonal-Preconditioned Nonlinear Exact Cauchy Line Search (`CNL`) with constant positive FD steps (+h0, +fdH):
//       * 1-hop fused polarization projection `-(A.B)/||A||^2` directly into space-invariant alpha in [0, 1]
//       * Both Half-step A (with optional Heavy-Ball momentum) and Half-step B run 100% natively in `var(--gamut--gma-tgt)`
//         with strictly non-negative [0, 1] channels!
// SPDX-License-Identifier: MIT

import { noneHueGuardCss } from './common.mjs';
import { compilePartClass, compilePartDual, selectIf } from './part-ir.mjs';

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

/**
 * Shared Hardware-ALU Diagonal-Preconditioned Nonlinear Exact Cauchy Line Search (`CNL`) builder
 * in an unbounded XYZ space (`xyz-d65` for CAM16-UCS, `xyz-d50` for CIEDE2000).
 *
 * Constant positive FD steps (`+h0` on k=0, `+fdH` on k>=1) are strictly > 0 (100% WebKit safe on
 * rec2020/prophoto-rgb) and eliminate ALL reverse `tgtToRaw` teleports and sign-flip logic:
 *   - Half-step A packs `0.5 + clamp(-0.5, d_i, 0.5)` directly into space-invariant `alpha` of `projNeg()`,
 *     assembles `D = (0.5 + d)` natively in `var(--gamut--gma-tgt)` on [0, 1]^3, and adds optional Heavy-Ball
 *     momentum `beta * (curE - prevE)` on [0, 1]^3 before clamping to [0, 1]^3!
 *   - Half-step B runs 100% natively in `var(--gamut--gma-tgt)` on [0, 1]^3 with 1-read `none`-alpha 3-wide scaling!
 */
export function createCnlBuilder({
  prefix,
  space,
  tgtProp = GMA_TARGET_PROP,
  decls,
  registers,
  h0 = 0.14,
  fdH = 0.002,
  alphaMax = 2.0,
  hasTargetNeg = true,
  momentumBeta = 0,
}) {
  const P = (n) => `${prefix}${n}`;
  const V = (n) => `var(${P(n)})`;
  const ch = (x) => (x === null ? 'none' : typeof x === 'number' ? fmtN(x, 5) : /^(x|y|z|r|g|b|alpha|-?\d|\.\d)/.test(x) && !/[+\-*/(), ]/.test(x) ? x : `calc(${x})`);
  const col = (src, X, Y, Z, al = 1) => `color(from ${src} ${space} ${ch(X)} ${ch(Y)} ${ch(Z)}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const colT = (src, tpl) => `color(from ${src} ${space} ${tpl})`;
  const mix = (A, B) => `color-mix(in ${space},${A},${B})`;
  const T = (n, expr) => { decls.push({ name: P(n), expr }); return V(n); };
  const loc = (n, expr) => { decls.push({ name: P(n), expr }); return V(n); };
  const reg = (n, expr, pin = false) => {
    registers.push({ name: P(n), syntax: '<color>', initial: 'transparent', ...(pin ? { pin: true } : {}) });
    decls.push({ name: P(n), expr });
    return V(n);
  };

  // Compact shared templates (zero log(), zero exp()!)
  const tSqX = T('sx', 'calc(x * x + y * y + z * z) 0 0 / 1');
  const tSqY = T('sy', '0 calc(x * x + y * y + z * z) 0 / 1');
  const tSqZ = T('sz', '0 0 calc(x * x + y * y + z * z) / 1');
  const tNeg = T('ng', 'calc(-1 * x) calc(-1 * y) calc(-1 * z) / 1');
  const tSc64 = T('s64', 'calc(64 * x) calc(64 * y) calc(64 * z) / 1');
  const tUnpT = T('utp', 'calc(2 * r) calc(4 * g) calc(4 * b) / 1');

  // Direct alpha-packed step: 0.5 + clamp(-0.5, dScale * u, 0.5) strictly in [0, 1]
  //   With mix(tSqX(mix(A, B)), mix(tSqY(B), tSqZ(A))):
  //     x = .5*||(A+B)/2||^2, y = .25*||B||^2, z = .25*||A||^2
  //     => (.5 * y - x) / max(1e-12, z) + .5 === -(A . B) / ||A||^2 !
  const wFac = hasTargetNeg ? 0.5 : 1.0;
  const dScale0 = (0.5 * h0) / wFac;
  const dScaleF = (32 * fdH) / wFac;
  const projExpr = '((.5 * y - x) / max(1e-12, z) + .5)';
  const tUd0 = T('u0', `none none none / calc(.5 + clamp(-.5, ${fmtN(dScale0, 5)} * ${projExpr}, .5))`);
  const tUdF = T('uf', `none none none / calc(.5 + clamp(-.5, ${fmtN(dScaleF, 5)} * ${projExpr}, .5))`);

  // Clamped line-search alpha packed into space-invariant alpha in [0.5, 1.0]
  //   When hasTargetNeg is false, Vsec = mix(Ftr, -F0) = 0.5*(Ftr - F0) while W0 has factor 1,
  //   so projExpr yields 2*alpha -> divide scale by 2 and double upper clamp (saves a tSc2 hop on Vsec!).
  const vMul = hasTargetNeg ? 1 : 2;
  const aScale = 0.5 / (alphaMax * vMul);
  const sGain = alphaMax / 2;
  const tAl = T('al', `none none none / calc(.5 + ${fmtN(aScale, 5)} * clamp(0, ${projExpr}, ${fmtN(alphaMax * vMul, 4)}))`);

  const tInv1 = T('i1', 'calc(1 - r) calc(1 - g) calc(1 - b) / 1');
  const tQtr = T('qt', 'calc(.25 * r) calc(.25 * g) calc(.25 * b) / 1');
  const tNoAlT = T('nat', 'r g b / none');
  const tAlOnlyT = T('aot', 'none none none / alpha');
  const tAddA = T('aa', 'clamp(0, 2 * r - .5, 1) clamp(0, 2 * g - .5, 1) clamp(0, 2 * b - .5, 1) / 1');
  const tHalf = momentumBeta > 0 ? T('hf', 'calc(.5 * r) calc(.5 * g) calc(.5 * b) / 1') : null;
  const tMomSc = momentumBeta > 0
    ? T('ms', `calc(.5 + ${fmtN(momentumBeta, 4)} * (2 * r - 1)) calc(.5 + ${fmtN(momentumBeta, 4)} * (2 * g - 1)) calc(.5 + ${fmtN(momentumBeta, 4)} * (2 * b - 1)) / 1`)
    : null;
  const tAddAM = momentumBeta > 0 ? T('am', 'clamp(0, 4 * r - 1, 1) clamp(0, 4 * g - 1, 1) clamp(0, 4 * b - 1, 1) / 1') : null;
  const tShfB = T('sfb', `calc(.5 + ${fmtN(sGain, 5)} * (alpha - .5) * (2 * r - 1)) calc(.5 + ${fmtN(sGain, 5)} * (alpha - .5) * (2 * g - 1)) calc(.5 + ${fmtN(sGain, 5)} * (alpha - .5) * (2 * b - 1)) / 1`);
  const tUnshB = T('usb', 'clamp(0, 8 * r - 2, 1) clamp(0, 8 * g - 2, 1) clamp(0, 8 * b - 2, 1) / 1');

  // Constant positive FD perturbation templates in var(--gamut--gma-tgt) (always > 0, WebKit safe!)
  const h0s = fmtN(h0, 5);
  const hFs = fmtN(fdH, 5);
  const tPr0R = T('p0r', `calc(r + ${h0s}) g b / 1`);
  const tPr0G = T('p0g', `r calc(g + ${h0s}) b / 1`);
  const tPr0B = T('p0b', `r g calc(b + ${h0s}) / 1`);
  const tPrFR = T('pfr', `calc(r + ${hFs}) g b / 1`);
  const tPrFG = T('pfg', `r calc(g + ${hFs}) b / 1`);
  const tPrFB = T('pfb', `r g calc(b + ${hFs}) / 1`);

  // 1-hop fused -(A . B) / ||A||^2 -> packs result directly into space-invariant alpha
  const projNeg = (A, B, nB, nA, tpl) =>
    colT(mix(colT(mix(A, B), tSqX), mix(nB, nA)), tpl);

  // Emit ONE CNL step: curE and prevE live natively in `var(--gamut--gma-tgt)` on [0, 1]^3!
  function emitCnlStep({ k, curE, prevE = null, evalF, targetNeg = null, isLast, demoteTry = false, regF0 = false, regProbes = false, useMom = false }) {
    const isFirst = k === 0;
    const udTpl = isFirst ? tUd0 : tUdF;
    const eR = `color(from ${curE} var(${tgtProp}) ${isFirst ? tPr0R : tPrFR})`;
    const eG = `color(from ${curE} var(${tgtProp}) ${isFirst ? tPr0G : tPrFG})`;
    const eB = `color(from ${curE} var(${tgtProp}) ${isFirst ? tPr0B : tPrFB})`;

    // Half-step A: parallel diagonal step -> eTry (natively in var(--gamut--gma-tgt), [0, 1] safe!)
    const F0 = regF0 ? reg(`f${k}`, evalF(curE), true) : loc(`f${k}`, evalF(curE));
    const W0 = targetNeg ? loc(`w${k}`, mix(F0, targetNeg)) : F0;
    const negF0 = loc(`nf${k}`, colT(F0, tNeg));
    const diff = (eP) => (isFirst ? mix(evalF(eP), negF0) : colT(mix(evalF(eP), negF0), tSc64));
    const Dw0 = regProbes ? reg(`d0${k}`, diff(eR), true) : loc(`d0${k}`, diff(eR));
    const Dw1 = regProbes ? reg(`d1${k}`, diff(eG), true) : loc(`d1${k}`, diff(eG));
    const Dw2 = regProbes ? reg(`d2${k}`, diff(eB), true) : loc(`d2${k}`, diff(eB));

    const nW = loc(`nw${k}`, colT(W0, tSqY));
    const n0 = loc(`n0${k}`, colT(Dw0, tSqZ));
    const n1 = loc(`n1${k}`, colT(Dw1, tSqZ));
    const n2 = loc(`n2${k}`, colT(Dw2, tSqZ));

    const dR = `color(from ${projNeg(Dw0, W0, nW, n0, udTpl)} var(${tgtProp}) alpha 0 0 / 1)`;
    const dG = `color(from ${projNeg(Dw1, W0, nW, n1, udTpl)} var(${tgtProp}) 0 alpha 0 / 1)`;
    const dB = `color(from ${projNeg(Dw2, W0, nW, n2, udTpl)} var(${tgtProp}) 0 0 alpha / 1)`;
    const D = `color(from color-mix(in var(${tgtProp}),${dR},color-mix(in var(${tgtProp}),${dG},${dB})) var(${tgtProp}) ${tUnpT})`;

    let tryExpr;
    if (useMom && prevE && tMomSc) {
      const mDiff = `color-mix(in var(${tgtProp}),${curE},color(from ${prevE} var(${tgtProp}) ${tInv1}))`;
      const mSc = `color(from ${mDiff} var(${tgtProp}) ${tMomSc})`;
      const dm = `color-mix(in var(${tgtProp}),${D},${mSc})`;
      tryExpr = `color(from color-mix(in var(${tgtProp}),color(from ${curE} var(${tgtProp}) ${tHalf}),${dm}) var(${tgtProp}) ${tAddAM})`;
    } else {
      tryExpr = `color(from color-mix(in var(${tgtProp}),${curE},${D}) var(${tgtProp}) ${tAddA})`;
    }
    const eTry = demoteTry ? loc(`t${k}`, tryExpr) : reg(`t${k}`, tryExpr, true);

    // Half-step B: 100% native [0, 1]-shifted exact 1D line search in var(--gamut--gma-tgt) (ZERO teleports!)
    const Ftr = loc(`ft${k}`, evalF(eTry));
    const Vsec = regProbes ? reg(`vs${k}`, mix(Ftr, negF0), true) : loc(`vs${k}`, mix(Ftr, negF0));
    const nV = loc(`nv${k}`, colT(Vsec, tSqZ));
    const alGateT = `color(from ${projNeg(Vsec, W0, nW, nV, tAl)} var(${tgtProp}) ${tAlOnlyT})`;
    const midDiff = `color-mix(in var(${tgtProp}),${eTry},color(from ${curE} var(${tgtProp}) ${tInv1}))`;
    const shifted = `color(from color-mix(in var(${tgtProp}),color(from ${midDiff} var(${tgtProp}) ${tNoAlT}),${alGateT}) var(${tgtProp}) ${tShfB})`;
    const nextEExpr = `color(from color-mix(in var(${tgtProp}),color(from ${curE} var(${tgtProp}) ${tQtr}),${shifted}) var(${tgtProp}) ${tUnshB})`;
    return isLast ? loc(`e${k + 1}`, nextEExpr) : reg(`e${k + 1}`, nextEExpr, true);
  }

  return { P, V, ch, col, colT, mix, T, loc, reg, tNeg, emitCnlStep };
}

export function hwCam16FitSpec({
  prefix = '--gamut--uc-',
  steps = 3,
  h0 = 0.14,
  fdH = 0.002,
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

  const B = createCnlBuilder({ prefix, space, tgtProp, decls, registers, h0, fdH, alphaMax, hasTargetNeg: true });
  const { col, colT, T, loc, reg, emitCnlStep } = B;

  // Shared CAM16-UCS forward templates in xyz-d65 (0 exp(), 1 log(), Jr folded into tU1 -> 5 pow() per eval instead of 7!)
  const tM16 = T('m16', [0, 1, 2].map((i) => `calc(${linStr(M16_AD[i], ['x', 'y', 'z'], 5)})`).join(' ') + ' / 1');
  const tAd = T('ad', ['x', 'y', 'z'].map((c) => `calc(sign(${c}) * 400 / (1 + 27.13 * pow(max(1e-30, abs(${c})), -.42)))`).join(' ') + ' / 1');
  const tU1 = T('u1', `pow(max(1e-9, 2 * x + y + .05 * z - .305) / ${fmtN(AWN16, 5)}, ${fmtN(CZ16, 5)}) calc((11 * x - 12 * y + z) / 11) calc((x + y - 2 * z) / 9) / calc(clamp(1e-9, (x + y + 1.05 * z + .305) / 2000, 1))`);
  const kM = 0.0228 * FL25_16 * K73_16;
  const kT = (P1K16 * 0.25) / 2000;
  const mRd = 'max(1e-6, hypot(y, z))';
  const mEhRd = `(${fmtN(COS2, 5)} * y - ${fmtN(SIN2, 5)} * z + 3.8 * ${mRd})`;
  const mMp = `(log(1 + ${fmtN(kM, 5)} * pow(max(1e-12, ${fmtN(kT, 5)} * ${mEhRd} / alpha), .9) * sqrt(x)) / .0228)`;
  const tU2a = T('u2a', `calc(170 * x / (1 + .7 * x)) calc(${mMp}) calc(y / ${mRd}) / calc(.5 + .5 * z / ${mRd})`);
  const tU2b = T('u2b', 'x calc(y * z) calc(y * (2 * alpha - 1)) / 1');

  const ucsOf = (cExpr) => colT(colT(colT(colT(colT(cExpr, tM16), tAd), tU1), tU2a), tU2b);

  const inC = loc('inc', srcExpr);
  const uT = reg('ut', colT(ucsOf(inC), B.tNeg), true);
  let curE = loc('e0', `color(from ${inC} var(${tgtProp}) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`);
  let prevE = null;

  for (let k = 0; k < steps; k++) {
    const nextE = emitCnlStep({
      k,
      curE,
      prevE,
      evalF: ucsOf,
      targetNeg: uT,
      isLast: k === steps - 1,
      regF0: k < steps - 1,
      regProbes: false,
      demoteTry: false,
    });
    prevE = curE;
    curE = nextE;
  }

  const outExpr = `color(from color-mix(in srgb-linear,color(from ${curE} srgb-linear r g b / none),color(from ${inC} srgb-linear none none none / calc(.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;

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
  h0 = 0.14,
  fdH = 0.002,
  alphaMax = 2.0,
  withNoneHueGuard = true,
} = {}) {
  const built = hwCam16FitSpec({
    prefix,
    steps,
    h0,
    fdH,
    alphaMax,
    inExpr: withNoneHueGuard ? 'var(--gamut--ucq-in)' : 'var(--gamut-in, transparent)',
  });
  const classCss = compilePartClass({
    name: cls,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: [],
  });
  if (!withNoneHueGuard) return classCss;
  const nh = noneHueGuardCss(`.${cls}`, { prop: '--gamut--ucq-in', src: 'var(--gamut-in, transparent)', prefix: '--gamut--ucq-' });
  return `${nh}\n${classCss}`;
}
