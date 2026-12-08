// Hardware-ALU Collapsed 3D Minimum-CIEDE2000 Gamut Mapper (`modules/ciede2000-hw.mjs`) — gamutant 0.0.7
// Zero-@container, zero-target-matrix, zero-log(), single-exp(), zero-atan2(), zero-<number> 5-step CNL solver:
//   - Typed keyword-union `@property --gamut--gma-tgt` dispatches all 5 predefined RGB gamuts
//     (`srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb`) on the same element or inherited (0 @container!).
//   - Orthogonal L / (C,H) split:
//       * Branch L (`yL` only): pure `lab(eExpr)` -> `tL` (0 `sg0`, 0 `lch`, 0 `M`!).
//       * Branch CH (`yC, yH, RT` fused!): single-read `1000`-scaled `color-mix(in lch shorter hue)` computes
//         `Cbar'` and wrapped `hbar'` in ONE C++ call, `tSH` emits `(50+50*sin/SH, Cbar', 0 / 1 - RT_half)`
//         (strictly in `[0.134, 1.0]` for 2x Firefox 8-bit alpha resolution), and `tCH` fuses `yC`, `yH`, and
//         `RT` rotation in ONE `lab()` (0 `tRT`, 0 `M` duplication, 0 polar `hypot()`!).
//   - Single source `@property` barrier `p1 = lab(L1, 1000*a1'+.05, 1000*b1 / (0.5 + 0.25*G))` eliminates ALL source
//     `pow(..., 7)` and `inC` re-evaluations across every step!
//   - Law-of-Cosines projection `u = .5 + (||W0||^2 - ||Wp||^2) / (2*||Wp - W0||^2)` halves `W0` evaluations!
//   - 5-step Heavy-Ball CNL (`h0 = 0.05, fdH = 0.004, fa = [0.60, 0.60, LS, LS, LS], beta = [0, 0, 0.35, 0.35, 0.35]`):
//       * Step 0 uses fast `T=1, RT=0` residual; Steps 1..4 use exact CIEDE2000.
//       * 12 @property total (with none-hue guard): out + tgt + nh(2) + p1 + e1 + e2 + t2 + e3 + t3 + e4 + t4!
// SPDX-License-Identifier: MIT

import { noneHueGuardCss } from './common.mjs';
import { compilePartClass, selectIf } from './part-ir.mjs';
import { fmtN, GMA_TARGET_ENUM, GMA_TARGET_PROP } from './cam16-fit-hw.mjs';

const DEFAULT_C2K_IN = 'var(--gamut-in, lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40)))';

export function hwCiede2000FitSpec({
  prefix = '--gamut--c',
  steps = 5,
  h0 = 0.05,
  fdH = 0.004,
  firstAlpha = 0.60,
  secondAlpha = 0.60,
  alphaMax = 2.0,
  momentumBeta = 0.35,
  inExpr = null,
} = {}) {
  const tgtProp = GMA_TARGET_PROP;
  const srcExpr = inExpr ?? DEFAULT_C2K_IN;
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

  const P = (n) => `${prefix}${n}`;
  const V = (n) => `var(${P(n)})`;
  const lab = (src, tpl) => `lab(from ${src} ${tpl})`;
  const lch = (src, tpl) => `lch(from ${src} ${tpl})`;
  const mix = (A, B) => `color-mix(in lab,${A},${B})`;
  const T = (n, expr) => { decls.push({ name: P(n), expr }); return V(n); };
  const loc = (n, expr) => { decls.push({ name: P(n), expr }); return V(n); };
  const reg = (n, expr, pin = false) => {
    registers.push({ name: P(n), syntax: '<color>', initial: 'transparent', ...(pin ? { pin: true } : {}) });
    decls.push({ name: P(n), expr });
    return V(n);
  };

  // Short alias for target space ident (`var(--gamut--ct)` vs `var(--gamut--gma-tgt)`)
  const gt = loc('t', `var(${tgtProp})`);

  // ---- Orthogonal L / Fused-CH Native lch() CIEDE2000 Templates (0 polar hypot, 0 log, 1 exp, 0 atan2!) ----
  const tNegW = T('ng', 'calc(100 - l) calc(-1*a) calc(-1*b)/1');
  const tP2s = T('p2', 'l calc(2000*alpha*a + .05) calc(1000*b)/1');

  // Branch L (zero lch, zero sg0!): mix(lab(eExpr, 'l none none/1'), sL1) -> (l=L2, a=L1) -> (50+.5*yL, none, none / none)
  const sL = '(l + a - 100)';
  const tL = T('tl', `calc(50 + .5*(l - a)/(1 + .0075*${sL}*${sL}/hypot(8.9443,${sL}))) none none/none`);

  // Branch CH (single-read M!): mix(in lch, M, sH1a) -> lch(tSN|tSH) -> mix(in lab, ., sC1a) -> lab(tCN|tCH) -> (none, w1, w2 / 1)
  // Pack h1' in float32 l = 0.25*h in [0, 90] (M leaves l=none; avoids Firefox 8-bit alpha quantization!)
  const sinDh = 'sin(pi/180*(h - 4*l))';
  const tExpr = '(1 - .17*cos(pi/180*h - pi/6) + .24*cos(pi/90*h) + .32*cos(pi/60*h + pi/30) - .2*cos(pi/45*h - .35*pi))';
  const tSN = T('sn', `calc(50 + 50*${sinDh}/(1 + 1.5e-5*c)) calc(.001*c) 0/1`);
  const tSH = T('sh', `calc(50 + 50*${sinDh}/(1 + 1.5e-5*c*${tExpr})) calc(.001*c) 0/calc(1 - sin(pi/3*exp(-1*(h - 275)*(h - 275)/625))/sqrt(1 + pow(25000/max(1,c),7)))`);
  const yH = '(.04*sqrt(max(0,b*(a - b)))*(l - 50))';
  const tCN = T('cn', `none calc((a - 2*b)/(1 + .045*a)) calc(${yH})/1`);
  const tCH = T('ch', `none calc((a - 2*b)/(1 + .045*a) + (alpha - 1)*${yH}) calc(sqrt(max(1e-6,alpha*(2 - alpha)))*${yH})/1`);

  // ---- Law-of-Cosines Projection: u = .5 + (l - a) / max(1e-12, 8*b) === -((Wp - W0) . W0) / ||Wp - W0||^2 ----
  const sqE = '((l - 50)*(l - 50) + a*a + b*b)';
  const tSqL = T('sl', `calc(.01*${sqE}) none none/1`);
  const tSqA = T('sa', `none calc(.01*${sqE}) none/1`);
  const tSqB = T('sb', `none none calc(.01*${sqE})/1`);
  const projCos = (Wp, negW0, nW, tpl) => lab(mix(mix(nW, lab(Wp, tSqA)), lab(mix(Wp, negW0), tSqB)), tpl);

  const uFd = '(.5 + (l - a)/max(1e-6,8*b))';
  const uAl = '(.5 + (l - a)/max(1e-12,8*b))';
  const tUd0 = T('u0', `none none none/calc(.5 + ${fmtN(firstAlpha, 4)}*clamp(-.5,${fmtN(h0, 4)}*${uFd},.5))`);
  const tUd1 = T('u1', `none none none/calc(.5 + ${fmtN(secondAlpha, 4)}*clamp(-.5,${fmtN(fdH, 4)}*${uFd},.5))`);
  const tUdF = T('uf', `none none none/calc(.5 + clamp(-.5,${fmtN(fdH, 4)}*${uFd},.5))`);
  const aScale = 0.5 / alphaMax;
  const sGain = alphaMax / 2;
  const tAl = T('al', `none none none/calc(.5 + ${fmtN(aScale, 4)}*clamp(0,${uAl},${fmtN(alphaMax, 4)}))`);

  // Native target-space FD, Heavy-Ball momentum, and Half-step B templates (100% WebKit [0, 1] safe!)
  const h0s = fmtN(h0, 4);
  const hFs = fmtN(fdH, 4);
  const tPr0R = T('p0r', `calc(r + ${h0s}) g b/1`);
  const tPr0G = T('p0g', `r calc(g + ${h0s}) b/1`);
  const tPr0B = T('p0b', `r g calc(b + ${h0s})/1`);
  const tPrFR = T('pfr', `calc(r + ${hFs}) g b/1`);
  const tPrFG = T('pfg', `r calc(g + ${hFs}) b/1`);
  const tPrFB = T('pfb', `r g calc(b + ${hFs})/1`);
  const tInv1 = T('i1', 'calc(1 - r) calc(1 - g) calc(1 - b)/1');
  const tHalf = T('hf', 'calc(.5*r) calc(.5*g) calc(.5*b)/1');
  const tQtr = T('qt', 'calc(.25*r) calc(.25*g) calc(.25*b)/1');
  const tAddA = T('aa', 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1');
  const tMomSc = T('ms', `calc(.5 + ${fmtN(momentumBeta, 4)}*(2*r - 1)) calc(.5 + ${fmtN(momentumBeta, 4)}*(2*g - 1)) calc(.5 + ${fmtN(momentumBeta, 4)}*(2*b - 1))/1`);
  const tAddAM = T('am', 'clamp(0,4*r - 1,1) clamp(0,4*g - 1,1) clamp(0,4*b - 1,1)/1');
  const tShfB = T('sfb', sGain === 1
    ? 'calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1'
    : `calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*r - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*g - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*b - 1))/1`);
  const tUnshB = T('usb', 'clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1');

  // ---- Single Source Barrier Register: p1 = lab(L1, 1000*a1' + .05, 1000*b1 / (0.5 + 0.25*G)) ----
  const inC = loc('in', srcExpr);
  const lab1N = loc('l1', lab(inC, 'l a b/none'));
  const sg0Raw = loc('sgr', lab(lab1N, 'none none none/calc(.5 + .25*(1 - 1/sqrt(1 + pow(25/max(.001,hypot(a,b)),7))))'));
  const p1 = reg('p1', lab(mix(lab1N, sg0Raw), 'l calc(2000*alpha*a + .05) calc(1000*b)/alpha'), true);

  // Ultra-tiny source readers reading ONLY register p1 (ZERO pow/inC expansion!)
  const sg0 = loc('sg', lab(p1, 'none none none/alpha'));
  const p1N = loc('pn', lab(p1, 'l a b/1'));
  const sL1 = loc('sl1', lab(p1, 'none l none/1'));
  const sH1a = loc('ha', lch(p1, 'calc(.25*h) none none/1'));
  const sC1a = loc('ca', lab(p1, 'none none calc(.001*hypot(a,b))/none'));

  // Single-read evalW: 0 M duplication, 0 tRT, alpha = 1 - RT_half in [0.134, 1.0]
  const evalW = (eExpr, fast = false) => {
    const aL = lab(mix(lab(eExpr, 'l none none/1'), sL1), tL);
    const p2 = lab(mix(lab(eExpr, 'l a b/none'), sg0), tP2s);
    const M = lch(`color-mix(in lch shorter hue,${p2},${p1N})`, 'none c h/1');
    const ch = lab(mix(lch(`color-mix(in lch,${M},${sH1a})`, fast ? tSN : tSH), sC1a), fast ? tCN : tCH);
    return mix(aL, ch);
  };

  let curE = loc('e0', `color(from ${inC} ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`);
  let prevE = null;

  for (let k = 0; k < steps; k++) {
    const isFirst = k === 0;
    const isSecond = k === 1;
    const isLast = k === steps - 1;
    const udTpl = isFirst ? tUd0 : (isSecond ? tUd1 : tUdF);
    const eR = `color(from ${curE} ${gt} ${isFirst ? tPr0R : tPrFR})`;
    const eG = `color(from ${curE} ${gt} ${isFirst ? tPr0G : tPrFG})`;
    const eB = `color(from ${curE} ${gt} ${isFirst ? tPr0B : tPrFB})`;

    // Register W0 on k = 1..4 (exact CIEDE2000 steps) and line-search probe wt3 (step 0 uses fast T=1/RT=0 residual)
    const W0 = isFirst ? loc(`w${k}`, evalW(curE, true)) : reg(`w${k}`, evalW(curE, false), true);
    const negW0 = loc(`nw${k}`, lab(W0, tNegW));
    const nW = loc(`wl${k}`, lab(W0, tSqL));

    const WR = loc(`r${k}`, evalW(eR, isFirst));
    const WG = loc(`g${k}`, evalW(eG, isFirst));
    const WB = loc(`b${k}`, evalW(eB, isFirst));

    const dR = `color(from ${projCos(WR, negW0, nW, udTpl)} ${gt} alpha none none/1)`;
    const dG = `color(from ${projCos(WG, negW0, nW, udTpl)} ${gt} none alpha none/1)`;
    const dB = `color(from ${projCos(WB, negW0, nW, udTpl)} ${gt} none none alpha/1)`;
    const D = `color-mix(in ${gt},${dR},color-mix(in ${gt},${dG},${dB}))`;

    if (isFirst || isSecond) {
      const nextE = reg(`e${k + 1}`, `color(from color-mix(in ${gt},${curE},${D}) ${gt} ${tAddA})`, true);
      prevE = curE;
      curE = nextE;
      continue;
    }

    const mDiff = `color-mix(in ${gt},${curE},color(from ${prevE} ${gt} ${tInv1}))`;
    const mSc = `color(from ${mDiff} ${gt} ${tMomSc})`;
    const dm = `color-mix(in ${gt},${D},${mSc})`;
    const eTry = reg(`t${k}`, `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tHalf}),${dm}) ${gt} ${tAddAM})`, true);

    const WT = k === 3 ? reg(`wt${k}`, evalW(eTry, false), true) : loc(`wt${k}`, evalW(eTry, false));
    const alGateT = `color(from ${projCos(WT, negW0, nW, tAl)} ${gt} none none none/alpha)`;
    const midDiff = `color-mix(in ${gt},${eTry},color(from ${curE} ${gt} ${tInv1}))`;
    const shifted = `color(from color-mix(in ${gt},color(from ${midDiff} ${gt} r g b/none),${alGateT}) ${gt} ${tShfB})`;
    const nextEExpr = `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tQtr}),${shifted}) ${gt} ${tUnshB})`;
    const nextE = isLast ? loc(`e${k + 1}`, nextEExpr) : reg(`e${k + 1}`, nextEExpr, true);
    prevE = curE;
    curE = nextE;
  }

  const outExpr = `color(from color-mix(in srgb-linear,color(from ${curE} srgb-linear r g b/none),color(from ${inC} srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`;

  return {
    name: 'ciede2000-fit',
    args: ['--gamut-in'],
    fallback: 'in',
    registers,
    steps: decls,
    outExpr,
    targetContainers: [],
  };
}

export function hwCiede2000FitPart({
  cls = 'ciede2000-fit',
  prefix = '--gamut--c',
  steps = 5,
  h0 = 0.05,
  fdH = 0.004,
  firstAlpha = 0.60,
  secondAlpha = 0.60,
  alphaMax = 2.0,
  momentumBeta = 0.35,
  withNoneHueGuard = true,
  sharedGuardSelectors = null,
} = {}) {
  const useShared = withNoneHueGuard && Boolean(sharedGuardSelectors);
  const built = hwCiede2000FitSpec({
    prefix,
    steps,
    h0,
    fdH,
    firstAlpha,
    secondAlpha,
    alphaMax,
    momentumBeta,
    inExpr: useShared ? 'var(--gamut--aq-in)' : (withNoneHueGuard ? 'var(--gamut--c2q-in)' : DEFAULT_C2K_IN),
  });
  const extraSteps = useShared
    ? [{ name: '--gamut--aq-fb', expr: 'lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40))' }]
    : [];
  const classCss = compilePartClass({
    name: cls,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: [...extraSteps, ...built.steps],
    outExpr: built.outExpr,
    containers: [],
  });
  if (!withNoneHueGuard) return classCss;
  const nh = useShared
    ? noneHueGuardCss(sharedGuardSelectors, {
      prop: '--gamut--aq-in',
      src: 'var(--gamut-in, var(--gamut--aq-fb))',
      prefix: '--gamut--aq-',
    })
    : noneHueGuardCss(`.${cls}`, {
      prop: '--gamut--c2q-in',
      src: DEFAULT_C2K_IN,
      prefix: '--gamut--c2q-',
    });
  return `${nh}\n${classCss}`;
}
