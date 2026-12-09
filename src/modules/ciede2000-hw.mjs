// Hardware-ALU Analytical-Gradient 3D Minimum-CIEDE2000 Gamut Mapper (`modules/ciede2000-hw.mjs`)
// Zero-@container, zero-target-matrix, zero-log(), zero-atan2(), zero-<number>, 19 own Bank-o register solver:
//   - Typed keyword-union `@property --gamut--gma-tgt` dispatches all 5 predefined RGB gamuts
//     (`srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb`) on the same element or inherited (0 @container!).
//   - 1-register WebKit `none`-hue guard (`--gamut--aq-in`) replaces the 3-register 1.4 KB guard across
//     `.minde-3d`, `.ciede2000-fit`, and `.cam16-fit`, freeing 2 Bank-o slots and cutting ~200 B br11.
//   - 4-step 2-Jacobian Frozen Coordinate-Newton (`h0 = 0.08`, `fdH = 0.015`, `alphas = [0.55, 0.85, 0.5, 1.0]`
//     + wCos LS): pinned `pr00/10/20` (`J0`) shared across `m1`, Step 0 & Step 1 (`24 -> 3` Lab FD evals!)
//     and pinned `pr02/12` + `d2b` (`J2`) shared across Step 2 & Step 3 (`12 -> 3` Lab FD evals!).
// SPDX-License-Identifier: MIT

import { NOT_ALPHA_SUPPORTS } from './common.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';
import { fmtN, GMA_TARGET_ENUM, GMA_TARGET_PROP } from './cam16-fit-hw.mjs';

const DEFAULT_C2K_IN = 'var(--gamut-in, lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40)))';

function compactAnalysisGuardCss(selectors, { prop = '--gamut--aq-in', src = 'var(--gamut-in, var(--gamut--aq-fb, transparent))' } = {}) {
  const wk = `color-mix(in oklab,oklab(from oklch(from ${src} l c calc(h)/clamp(0,sign(c - .000001),1)) l a b/alpha),oklab(from lch(from ${src} l min(c,400) calc(h)) l a b/.000001))`;
  return compileFamilyClass({
    rules: [{ selector: selectors, decls: [{ name: prop, expr: src }] }],
    blocks: [{ at: NOT_ALPHA_SUPPORTS, rules: [{ selector: selectors, decls: [{ name: prop, expr: wk }] }] }],
  });
}

export function hwCiede2000FitSpec({
  prefix = '--gamut--c',
  h0 = 0.08,
  fdH = 0.015,
  alphas = [0.55, 0.85, 0.5],
  alphaMax = 2.0,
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
  const Tm = (n, expr) => { decls.push({ name: P(n), expr }); return `var(${P(n)},0)`; };
  const loc = (n, expr) => { decls.push({ name: P(n), expr }); return V(n); };
  const locM = (n, expr) => { decls.push({ name: P(n), expr }); return `var(${P(n)},0)`; };
  const reg = (n, expr, pin = false) => {
    registers.push({ name: P(n), syntax: '<color>', initial: 'transparent', ...(pin ? { pin: true } : {}) });
    decls.push({ name: P(n), expr });
    return V(n);
  };

  const gt = loc('t', `var(${tgtProp})`);

  // ---- Shared Math & 1-Mix Law-of-Cosines Templates ----
  const tNeg = T('ng', 'calc(100 - l) calc(-1*a) calc(-1*b)/1');
  const tP2s = T('p2', 'l calc(2000*alpha*a + .05) calc(1000*b)/1');
  const sqE = '((l - 50)*(l - 50) + a*a + b*b)';
  const tSqL = T('sl', `calc(.01*${sqE}) none none/1`);
  const tSqA = T('sa', `none calc(${sqE}) none/1`);
  const tSqA01 = T('sa0', `none calc(.01*${sqE}) none/1`);
  const tSq4B = T('s4', `none none calc(4*${sqE})/1`);
  const tSqB = T('sb', `none none calc(${sqE})/1`);
  const tSqB01 = T('sb0', `none none calc(.01*${sqE})/1`);
  const tSubA = T('da', 'none calc(a - b) none/1');

  // ---- Analytical Lab Gradient & Residual Templates ----
  const qL = '(.5*(l + a) - 50)';
  const q20 = `(20 + ${qL}*${qL})`;
  const sqL = `hypot(4.4721,${qL})`;
  const slL = `(1 + .015*${qL}*${qL}/${sqL})`;
  const tGL = T('gl', `clamp(0,50 + .25*((l - a)/(${slL}*${slL}))*(1 - (l - a)*.0075*${qL}*(20 + ${q20})/(${slL}*${q20}*${sqL})),100) none none/1`);
  const tWL = T('wl', `clamp(0,50 + .25*(l - a)/${slL},100) none none/1`);

  const dh2 = '(pi/180*(h - 4*l))';
  const tExpr = Tm('tt', '(1 - .17*cos(pi/180*h - pi/6) + .24*cos(pi/90*h) + .32*cos(pi/60*h + pi/30) - .2*cos(pi/45*h - .35*pi))');
  const shC = `(1 + 1.5e-5*c*${tExpr})`;
  const exH = 'exp(-1*(h - 275)*(h - 275)/625)';
  const rcH = '(1/sqrt(1 + pow(25000/max(1,c),7)))';
  const rtAl = Tm('ra', `calc(1 - sin(pi/3*${exH})*${rcH})`);
  const tSH = T('sh', `calc(50 + 50*sin(${dh2})/${shC}) calc(.001*c) 0/${rtAl}`);
  const tH2 = T('h2', `50 calc(100/${shC}) 90/1`);

  const amb = 'max(1e-4,a - b)';
  const scE = '(1 + .045*a)';
  const yC = `(2*(a - 2*b)/${scE})`;
  const yH = `(.08*sqrt(max(0,b*${amb}))*(l - 50))`;
  const hRt = '(1 - alpha)';
  const dyC = `((1 + .09*b)/(${scE}*${scE}))`;
  const kC = `(.25/${amb} - .0075/(1 + .015*a))`;
  const gC2 = `(${yC}*${dyC} + ${yH}*(${yH}*${kC} - ${hRt}*(${dyC} + ${yC}*${kC})))`;
  const uA = `((${yH} - ${hRt}*${yC})*sqrt(max(0,b/${amb})))`;
  const tGU = T('gu', `clamp(0,50 + .25*${gC2},100) calc(${uA}) none/1`);
  const tGA = T('ga', 'none calc(4*(l - 50)) calc(.01*a*b)/none');
  const tRot = T('rt', 'none calc(.5*alpha*(a*cos(pi/45*l) - b*sin(pi/45*l))) calc(.25*(a*sin(pi/45*l) + b*cos(pi/45*l)))/1');
  const tWCH = T('wch', `none calc(.25*(${yC} - ${hRt}*${yH})) calc(.25*sqrt(max(1e-6,1 - ${hRt}*${hRt}))*${yH})/1`);

  // ---- Single-LCH Double-Angle Metric A_0 at mid0 ----
  const tMq = T('mq', `calc(100/(1 + 4.5e-5*c)) calc(100/${shC}) calc(2*h)/${rtAl}`);
  const mR = 'max(1e-4,hypot(a,b))';
  const mQP = '(.5e-4*(l*l + a*a + b*b))';
  const mQD = '(.5e-4*(l*l - a*a - b*b))';
  const mU = `(${mQD}*a/${mR} + 1e-4*l*(1 - alpha)*b)`;
  const mV = `(${mQD}*b/${mR} - 1e-4*l*(1 - alpha)*a)`;
  const tA01 = T('a1', `calc(50 + ${mQP} + ${mU}) calc(${mV}) calc(${mQP} - ${mU})/none`);
  const tA02 = T('a2', 'calc(50 + 4*alpha*alpha*(l - 50)) calc(2*alpha*a) b/1');

  // ---- Rayleigh Quotient & Single-Hop Coordinate Step Templates ----
  const h0s = fmtN(h0, 4), hFs = fmtN(fdH, 4);
  const tPr0R = T('p0r', `calc(r + ${h0s}) g b/1`);
  const tPr0G = T('p0g', `r calc(g + ${h0s}) b/1`);
  const tPr0B = T('p0b', `r g calc(b + ${h0s})/1`);
  const tPrFR = T('pfr', `calc(r + ${hFs}) g b/1`);
  const tPrFG = T('pfg', `r calc(g + ${hFs}) b/1`);
  const tPrFB = T('pfb', `r g calc(b + ${hFs})/1`);
  const tQ = T('qq', 'clamp(0,50 + .01*a*a,100) calc(.02*a*b) calc(.01*b*b)/1');
  const tDL2 = T('dl', 'none none calc((l - 50)*(l - 50))/1');
  const tLD = T('ld', 'none none calc(a*b)/1');
  const tDen = T('dn', 'none none calc(2*b)/1');
  const tSc100 = T('sc', 'none none calc(100*(a - b))/1');

  const stExpr = (alpha, h) => `none none none/calc(.5 + ${fmtN(alpha, 4)}*clamp(-.5,${fmtN(10 * h, 4)}*(a + b)/max(1e-12,l*b),.5))`;
  const tSt0 = T('u0', stExpr(alphas[0], h0));
  const tSt1 = T('u1', stExpr(alphas[1], h0));
  const tSt2 = T('u2', stExpr(alphas[2], fdH));
  const tStL = T('ul', stExpr(1.0, fdH));
  const aScale = 0.5 / alphaMax, sGain = alphaMax / 2;
  const tAl = T('al', `none none none/calc(.5 + ${fmtN(aScale, 4)}*clamp(0,.5 + (l - a)/max(1e-12,8*b),${fmtN(alphaMax, 4)}))`);

  const tAddA = T('aa', 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1');
  const tInv1 = T('i1', 'calc(1 - r) calc(1 - g) calc(1 - b)/1');
  const tQtr = T('qt', 'calc(.25*r) calc(.25*g) calc(.25*b)/1');
  const tShfB = T('sfb', sGain === 1
    ? 'calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1'
    : `calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*r - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*g - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*b - 1))/1`);
  const tUnshB = T('usb', 'clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1');

  // ---- Single Source Barrier Register p1 ----
  const inC = loc('in', srcExpr);
  const lab1N = loc('l1', lab(inC, 'l a b/none'));
  const sg0Raw = loc('sgr', lab(lab1N, 'none none none/calc(.5 + .25*(1 - 1/sqrt(1 + pow(25/max(.001,hypot(a,b)),7))))'));
  const p1 = reg('p1', lab(mix(lab1N, sg0Raw), 'l calc(2000*alpha*a + .05) calc(1000*b)/alpha'), true);

  const sg0 = loc('sg', lab(p1, 'none none none/alpha'));
  const p1N = loc('pn', lab(p1, 'l a b/1'));
  const sL1 = loc('sl1', lab(p1, 'none l none/1'));
  const sH1a = loc('ha', lch(p1, 'calc(.25*h) none none/1'));
  const sC1a = loc('ca', lab(p1, 'none none calc(.001*hypot(a,b))/none'));
  const sL1q = '(l - 50)';
  const sSL1 = `(1 + .015*${sL1q}*${sL1q}/hypot(4.4721,${sL1q}))`;
  const sALL = locM('all', lab(p1, `none calc(1/(${sSL1}*${sSL1})) none/1`));

  // ---- Initial Clip e0 & Metric A_0 + Pinned du0 (pr00/10/20) + Rayleigh Quotient m1 ----
  const e0 = reg('e0', `color(from ${inC} ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`, true);
  const mid0 = mix(lab(inC, 'l a b/1'), lab(e0, 'l a b/1'));
  const pm = loc('pm', lab(mix(lab(mid0, 'l a b/none'), sg0), 'l calc(2000*alpha*a + .05) calc(1000*b)/alpha'));
  const a0 = reg('a0', lab(mix(lab(lch(pm, tMq), tA01), sg0), tA02), true);
  const negA0 = loc('na0', lab(a0, tNeg));
  const negU0 = loc('nu0', lab(e0, tNeg));
  const du0 = [
    reg('pr00', mix(lab(`color(from ${e0} ${gt} ${tPr0R})`, 'l a b/1'), negU0), true),
    reg('pr10', mix(lab(`color(from ${e0} ${gt} ${tPr0G})`, 'l a b/1'), negU0), true),
    reg('pr20', mix(lab(`color(from ${e0} ${gt} ${tPr0B})`, 'l a b/1'), negU0), true),
  ];
  const rhoChan = (tag, du, outTpl) => {
    const sqA = lab(du, tSqA);
    const lPart = lab(mix(lab(du, tDL2), sALL), tLD);
    const Q = locM(`qr${tag}`, lab(du, tQ));
    const chPart = lab(mix(lab(mix(Q, a0), tSqA), lab(mix(Q, negA0), tSqB)), tSc100);
    const denB = lab(mix(lPart, chPart), tDen);
    return lab(mix(sqA, denB), outTpl);
  };
  const rR = rhoChan('r', du0[0], 'clamp(0,10*b/max(1e-12,a),100) none none/1');
  const rG = rhoChan('g', du0[1], 'none clamp(0,10*b/max(1e-12,a),100) none/1');
  const rB = rhoChan('b', du0[2], 'none none clamp(0,10*b/max(1e-12,a),100)/1');
  const m1 = reg('m1', mix(rR, mix(rG, rB)), true);

  const rhoL = [
    loc('rr', lab(m1, 'l none none/1')),
    loc('rg', lab(m1, 'a none none/1')),
    loc('rb', lab(m1, 'b none none/1')),
  ];

  // ---- Analytical Gradient & Residual Evaluators ----
  const evalGrad = (tag, eExpr) => {
    const aL = lab(mix(lab(eExpr, 'l none none/1'), sL1), tGL);
    const p2 = locM(`p2${tag}`, lab(mix(lab(eExpr, 'l a b/none'), sg0), tP2s));
    const mh = locM(`mh${tag}`, `color-mix(in lch,${lch(`color-mix(in lch shorter hue,${p2},${p1N})`, 'none c h/1')},${sH1a})`);
    const wRaw = lab(mix(lch(mh, tSH), sC1a), tGU);
    const tA = lab(mix(wRaw, lab(lch(mh, tH2), 'none none b/1')), tGA);
    const h2 = lab(lch(p2, 'calc(.25*h) 0 0/1'), 'l none none/none');
    const gCH = lab(mix(mix(tA, h2), sg0), tRot);
    return { expr: mix(aL, gCH), mh };
  };

  const evalW = (eExpr, mhReuse = null) => {
    const aL = lab(mix(lab(eExpr, 'l none none/1'), sL1), tWL);
    const mh = mhReuse ?? `color-mix(in lch,${lch(`color-mix(in lch shorter hue,${lab(mix(lab(eExpr, 'l a b/none'), sg0), tP2s)},${p1N})`, 'none c h/1')},${sH1a})`;
    const wCH = lab(mix(lch(mh, tSH), sC1a), tWCH);
    return mix(aL, wCH);
  };

  // ---- 4-Step 2-Jacobian Coordinate-Newton (J0 pinned for k=0,1; J2 pinned for k=2,3!) ----
  const coordFromDu = (du, gReg, nG, stTpl, rhoExpr, chMask) => {
    const numA = lab(mix(nG, lab(mix(du, gReg), tSq4B)), tSubA);
    const denB = lab(du, tSqB);
    return `color(from ${lab(mix(mix(numA, denB), rhoExpr), stTpl)} ${gt} ${chMask}/1)`;
  };

  const stTpls = [tSt0, tSt1, tSt2, tStL];
  let curE = e0;
  let savedDu2 = null;
  for (let k = 0; k < 4; k++) {
    const isLast = k === 3;
    const gr = evalGrad(k, curE);
    const G = reg(`g${k}`, gr.expr, true);
    const nG = loc(`ng${k}`, lab(G, tSqA));
    let dus;
    if (k < 2) {
      dus = du0;
    } else if (k === 2) {
      const negU = loc('nu2', lab(curE, tNeg));
      const eR = mix(lab(`color(from ${curE} ${gt} ${tPrFR})`, 'l a b/1'), negU);
      const eG = mix(lab(`color(from ${curE} ${gt} ${tPrFG})`, 'l a b/1'), negU);
      const eB = mix(lab(`color(from ${curE} ${gt} ${tPrFB})`, 'l a b/1'), negU);
      savedDu2 = [reg('pr02', eR, true), reg('pr12', eG, true), locM('d2b', eB)];
      dus = savedDu2;
    } else {
      dus = savedDu2;
    }
    const stTpl = stTpls[k];
    const dR = coordFromDu(dus[0], G, nG, stTpl, rhoL[0], 'alpha none none');
    const dG = coordFromDu(dus[1], G, nG, stTpl, rhoL[1], 'none alpha none');
    const dB = coordFromDu(dus[2], G, nG, stTpl, rhoL[2], 'none none alpha');
    const D = `color-mix(in ${gt},${dR},color-mix(in ${gt},${dG},${dB}))`;
    const candExpr = `color(from color-mix(in ${gt},${curE},${D}) ${gt} ${tAddA})`;

    if (!isLast) {
      curE = reg(`e${k + 1}`, candExpr, true);
      continue;
    }

    const eTry = reg('t3', candExpr, true);
    const W0 = reg('w0', evalW(curE, gr.mh), true);
    const Wt = reg('wt', evalW(eTry), true);
    const alGate = `color(from ${lab(mix(mix(lab(W0, tSqL), lab(Wt, tSqA01)), lab(mix(Wt, lab(W0, tNeg)), tSqB01)), tAl)} ${gt} none none none/alpha)`;
    const midDiff = `color-mix(in ${gt},${eTry},color(from ${curE} ${gt} ${tInv1}))`;
    const shifted = `color(from color-mix(in ${gt},color(from ${midDiff} ${gt} r g b/none),${alGate}) ${gt} ${tShfB})`;
    curE = loc('e4', `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tQtr}),${shifted}) ${gt} ${tUnshB})`);
  }

  const alphaSrc = inExpr === 'var(--gamut--aq-in)' ? 'var(--gamut-in, var(--gamut--aq-fb, transparent))' : inC;
  const outExpr = `color(from color-mix(in srgb-linear,color(from ${curE} srgb-linear r g b/none),color(from ${alphaSrc} srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`;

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
  h0 = 0.08,
  fdH = 0.015,
  alphas = [0.55, 0.85, 0.5],
  alphaMax = 2.0,
  withNoneHueGuard = true,
  sharedGuardSelectors = null,
} = {}) {
  const useShared = withNoneHueGuard && Boolean(sharedGuardSelectors);
  const built = hwCiede2000FitSpec({
    prefix,
    h0,
    fdH,
    alphas,
    alphaMax,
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
    ? compactAnalysisGuardCss(sharedGuardSelectors, {
      prop: '--gamut--aq-in',
      src: 'var(--gamut-in, var(--gamut--aq-fb, transparent))',
    })
    : compactAnalysisGuardCss(`.${cls}`, {
      prop: '--gamut--c2q-in',
      src: DEFAULT_C2K_IN,
    });
  return `${nh}\n${classCss}`;
}

export function hwCiede2000DirectFn(pool, {
  prefix = '--gamut--c',
  h0 = 0.08,
  fdH = 0.015,
  alphas = [0.55, 0.85, 0.5],
  alphaMax = 2.0,
} = {}) {
  const tgtProp = GMA_TARGET_PROP;
  const P = (n) => `${prefix}${n}`;
  const V = (n) => `var(${P(n)})`;
  const lab = (src, tpl) => `lab(from ${src} ${tpl})`;
  const lch = (src, tpl) => `lch(from ${src} ${tpl})`;
  const mix = (A, B) => `color-mix(in lab,${A},${B})`;

  const gt = V('t');
  const sqE = '((l - 50)*(l - 50) + a*a + b*b)';
  const qL = '(.5*(l + a) - 50)';
  const q20 = `(20 + ${qL}*${qL})`;
  const sqL = `hypot(4.4721,${qL})`;
  const slL = `(1 + .015*${qL}*${qL}/${sqL})`;
  const dh2 = '(pi/180*(h - 4*l))';
  const tExpr = '(1 - .17*cos(pi/180*h - pi/6) + .24*cos(pi/90*h) + .32*cos(pi/60*h + pi/30) - .2*cos(pi/45*h - .35*pi))';
  const shC = `(1 + 1.5e-5*c*${tExpr})`;
  const exH = 'exp(-1*(h - 275)*(h - 275)/625)';
  const rcH = '(1/sqrt(1 + pow(25000/max(1,c),7)))';
  const amb = 'max(1e-4,a - b)';
  const scE = '(1 + .045*a)';
  const yC = `(2*(a - 2*b)/${scE})`;
  const yH = `(.08*sqrt(max(0,b*${amb}))*(l - 50))`;
  const hRt = '(1 - alpha)';
  const dyC = `((1 + .09*b)/(${scE}*${scE}))`;
  const kC = `(.25/${amb} - .0075/(1 + .015*a))`;
  const gC2 = `(${yC}*${dyC} + ${yH}*(${yH}*${kC} - ${hRt}*(${dyC} + ${yC}*${kC})))`;
  const uA = `((${yH} - ${hRt}*${yC})*sqrt(max(0,b/${amb})))`;

  const mR = 'max(1e-4,hypot(a,b))';
  const mQP = '(.5e-4*(l*l + a*a + b*b))';
  const mQD = '(.5e-4*(l*l - a*a - b*b))';
  const mU = `(${mQD}*a/${mR} + 1e-4*l*(1 - alpha)*b)`;
  const mV = `(${mQD}*b/${mR} - 1e-4*l*(1 - alpha)*a)`;

  const h0s = fmtN(h0, 4), hFs = fmtN(fdH, 4);
  const aScale = 0.5 / alphaMax, sGain = alphaMax / 2;
  const stExpr = (alpha, h) => `none none none/calc(.5 + ${fmtN(alpha, 4)}*clamp(-.5,${fmtN(10 * h, 4)}*(a + b)/max(1e-12,l*b),.5))`;

  const tplDecls = [
    { name: tgtProp, expr: selectIf('--gamut-target', [['srgb', 'srgb'], ['display-p3', 'display-p3'], ['a98-rgb', 'a98-rgb'], ['rec2020', 'rec2020'], ['prophoto-rgb', 'prophoto-rgb']], 'srgb') },
    { name: P('t'), expr: `var(${tgtProp})` },
    { name: P('ng'), expr: 'calc(100 - l) calc(-1*a) calc(-1*b)/1' },
    { name: P('p2'), expr: 'l calc(2000*alpha*a + .05) calc(1000*b)/1' },
    { name: P('sl'), expr: `calc(.01*${sqE}) none none/1` },
    { name: P('sa'), expr: `none calc(${sqE}) none/1` },
    { name: P('sa0'), expr: `none calc(.01*${sqE}) none/1` },
    { name: P('s4'), expr: `none none calc(4*${sqE})/1` },
    { name: P('sb'), expr: `none none calc(${sqE})/1` },
    { name: P('sb0'), expr: `none none calc(.01*${sqE})/1` },
    { name: P('da'), expr: 'none calc(a - b) none/1' },
    { name: P('gl'), expr: `clamp(0,50 + .25*((l - a)/(${slL}*${slL}))*(1 - (l - a)*.0075*${qL}*(20 + ${q20})/(${slL}*${q20}*${sqL})),100) none none/1` },
    { name: P('wl'), expr: `clamp(0,50 + .25*(l - a)/${slL},100) none none/1` },
    { name: P('sh'), expr: `calc(50 + 50*sin(${dh2})/${shC}) calc(.001*c) 0/calc(1 - sin(pi/3*${exH})*${rcH})` },
    { name: P('h2'), expr: `50 calc(100/${shC}) 90/1` },
    { name: P('gu'), expr: `clamp(0,50 + .25*${gC2},100) calc(${uA}) none/1` },
    { name: P('ga'), expr: 'none calc(4*(l - 50)) calc(.01*a*b)/none' },
    { name: P('rt'), expr: 'none calc(.5*alpha*(a*cos(pi/45*l) - b*sin(pi/45*l))) calc(.25*(a*sin(pi/45*l) + b*cos(pi/45*l)))/1' },
    { name: P('wch'), expr: `none calc(.25*(${yC} - ${hRt}*${yH})) calc(.25*sqrt(max(1e-6,1 - ${hRt}*${hRt}))*${yH})/1` },
    { name: P('mq'), expr: `calc(100/(1 + 4.5e-5*c)) calc(100/${shC}) calc(2*h)/calc(1 - sin(pi/3*${exH})*${rcH})` },
    { name: P('a1'), expr: `calc(50 + ${mQP} + ${mU}) calc(${mV}) calc(${mQP} - ${mU})/none` },
    { name: P('a2'), expr: 'calc(50 + 4*alpha*alpha*(l - 50)) calc(2*alpha*a) b/1' },
    { name: P('qq'), expr: 'clamp(0,50 + .01*a*a,100) calc(.02*a*b) calc(.01*b*b)/1' },
    { name: P('dl'), expr: 'none none calc((l - 50)*(l - 50))/1' },
    { name: P('ld'), expr: 'none none calc(a*b)/1' },
    { name: P('dn'), expr: 'none none calc(2*b)/1' },
    { name: P('sc'), expr: 'none none calc(100*(a - b))/1' },
    { name: P('u0'), expr: stExpr(alphas[0], h0) },
    { name: P('u1'), expr: stExpr(alphas[1], h0) },
    { name: P('u2'), expr: stExpr(alphas[2], fdH) },
    { name: P('ul'), expr: stExpr(1.0, fdH) },
    { name: P('al'), expr: `none none none/calc(.5 + ${fmtN(aScale, 4)}*clamp(0,.5 + (l - a)/max(1e-12,8*b),${fmtN(alphaMax, 4)}))` },
    { name: P('aa'), expr: 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1' },
    { name: P('i1'), expr: 'calc(1 - r) calc(1 - g) calc(1 - b)/1' },
    { name: P('qt'), expr: 'calc(.25*r) calc(.25*g) calc(.25*b)/1' },
    { name: P('sfb'), expr: sGain === 1 ? 'calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1' : `calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*r - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*g - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*b - 1))/1` },
    { name: P('usb'), expr: 'clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1' },
  ];

  const fnGr = compileHelperFunction({
    fnName: P('gr'),
    args: [P('e')],
    steps: [
      { name: P('p2v'), expr: lab(mix(lab(V('e'), 'l a b/none'), V('sg')), V('p2')) },
      { name: P('mh'), expr: `color-mix(in lch,${lch(`color-mix(in lch shorter hue,${V('p2v')},${V('pn')})`, 'none c h/1')},${V('ha')})` },
    ],
    result: mix(
      lab(mix(lab(V('e'), 'l none none/1'), V('sl1')), V('gl')),
      lab(mix(mix(
        lab(mix(lab(mix(lch(V('mh'), V('sh')), V('ca')), V('gu')), lab(lch(V('mh'), V('h2')), 'none none b/1')), V('ga')),
        lab(lch(V('p2v'), 'calc(.25*h) 0 0/1'), 'l none none/none'),
      ), V('sg')), V('rt')),
    ),
    returnType: '<color>',
  });

  const ewExpr = (eV) => mix(
    lab(mix(lab(eV, 'l none none/1'), V('sl1')), V('wl')),
    lab(mix(lch(`color-mix(in lch,${lch(`color-mix(in lch shorter hue,${lab(mix(lab(eV, 'l a b/none'), V('sg')), V('p2'))},${V('pn')})`, 'none c h/1')},${V('ha')})`, V('sh')), V('ca')), V('wch')),
  );

  const coordExpr = (tag, stTpl, rhoV, chMask) => {
    const du = V(`d${tag}`);
    const numA = lab(mix(V('ngg'), lab(mix(du, V('gg')), V('s4'))), V('da'));
    const denB = lab(du, V('sb'));
    return `color(from ${lab(mix(mix(numA, denB), rhoV), stTpl)} ${gt} ${chMask}/1)`;
  };
  const stepRes = (stTpl) => {
    const dR = coordExpr('r', stTpl, V('rr'), 'alpha none none');
    const dG = coordExpr('g', stTpl, V('rg'), 'none alpha none');
    const dB = coordExpr('b', stTpl, V('rb'), 'none none alpha');
    return `color(from color-mix(in ${gt},${V('e')},color-mix(in ${gt},${dR},color-mix(in ${gt},${dG},${dB}))) ${gt} ${V('aa')})`;
  };

  const fnLs2 = compileHelperFunction({
    fnName: P('ls2'),
    args: [P('e'), `${P('tr')} <color>: transparent`, `${P('w0')} <color>: transparent`, `${P('wt')} <color>: transparent`],
    result: `color(from color-mix(in ${gt},color(from ${V('e')} ${gt} ${V('qt')}),color(from color-mix(in ${gt},color(from color-mix(in ${gt},${V('tr')},color(from ${V('e')} ${gt} ${V('i1')})) ${gt} r g b/none),color(from ${lab(mix(mix(lab(V('w0'), V('sl')), lab(V('wt'), V('sa0'))), lab(mix(V('wt'), lab(V('w0'), V('ng'))), V('sb0'))), V('al'))} ${gt} none none none/alpha)) ${gt} ${V('sfb')})) ${gt} ${V('usb')})`,
    returnType: '<color>',
  });
  const fnLs = compileHelperFunction({
    fnName: P('ls'),
    args: [P('e'), `${P('tr')} <color>: transparent`],
    result: `${P('ls2')}(${V('e')},${V('tr')},${ewExpr(V('e'))},${ewExpr(V('tr'))})`,
    returnType: '<color>',
  });
  const fnFin = compileHelperFunction({
    fnName: P('fin'),
    args: [P('e')],
    result: `color(from color-mix(in srgb-linear,color(from ${V('e')} srgb-linear r g b/none),color(from var(--gamut-in) srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`,
    returnType: '<color>',
  });
  const fnStL = compileHelperFunction({
    fnName: P('stl'),
    args: [P('e'), `${P('gg')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, P('db')],
    steps: [{ name: P('ngg'), expr: lab(V('gg'), V('sa')) }],
    result: `${P('ls')}(${V('e')},${stepRes(V('ul'))})`,
    returnType: '<color>',
  });
  const fnK3 = compileHelperFunction({
    fnName: P('k3'),
    args: [`${P('e')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, P('db')],
    result: `${P('fin')}(${P('stl')}(${V('e')},${P('gr')}(${V('e')}),${V('dr')},${V('dg')},${V('db')}))`,
    returnType: '<color>',
  });
  const fnSt2b = compileHelperFunction({
    fnName: P('st2b'),
    args: [P('e'), `${P('gg')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, P('db')],
    steps: [{ name: P('ngg'), expr: lab(V('gg'), V('sa')) }],
    result: `${P('k3')}(${stepRes(V('u2'))},${V('dr')},${V('dg')},${V('db')})`,
    returnType: '<color>',
  });
  const fnSt2 = compileHelperFunction({
    fnName: P('st2'),
    args: [P('e'), `${P('gg')} <color>: transparent`],
    steps: [{ name: P('nu'), expr: lab(V('e'), V('ng')) }],
    result: `${P('st2b')}(${V('e')},${V('gg')},${mix(lab(`color(from ${V('e')} ${gt} calc(r + ${hFs}) g b/1)`, 'l a b/1'), V('nu'))},${mix(lab(`color(from ${V('e')} ${gt} r calc(g + ${hFs}) b/1)`, 'l a b/1'), V('nu'))},${mix(lab(`color(from ${V('e')} ${gt} r g calc(b + ${hFs})/1)`, 'l a b/1'), V('nu'))})`,
    returnType: '<color>',
  });
  const fnK2 = compileHelperFunction({ fnName: P('k2'), args: [`${P('e')} <color>: transparent`], result: `${P('st2')}(${V('e')},${P('gr')}(${V('e')}))`, returnType: '<color>' });
  const fnSt1 = compileHelperFunction({
    fnName: P('st1'),
    args: [P('e'), `${P('gg')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, `${P('db')} <color>: transparent`],
    steps: [{ name: P('ngg'), expr: lab(V('gg'), V('sa')) }],
    result: stepRes(V('u1')),
    returnType: '<color>',
  });
  const fnK1 = compileHelperFunction({
    fnName: P('k1'),
    args: [`${P('e')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, `${P('db')} <color>: transparent`],
    result: `${P('k2')}(${P('st1')}(${V('e')},${P('gr')}(${V('e')}),${V('dr')},${V('dg')},${V('db')}))`,
    returnType: '<color>',
  });
  const fnSt0 = compileHelperFunction({
    fnName: P('st0'),
    args: [P('e'), `${P('gg')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, `${P('db')} <color>: transparent`],
    steps: [{ name: P('ngg'), expr: lab(V('gg'), V('sa')) }],
    result: stepRes(V('u0')),
    returnType: '<color>',
  });
  const fnK0 = compileHelperFunction({
    fnName: P('k0'),
    args: [`${P('e')} <color>: transparent`, `${P('m1')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, `${P('db')} <color>: transparent`],
    steps: [
      { name: P('rr'), expr: lab(V('m1'), 'l none none/1') },
      { name: P('rg'), expr: lab(V('m1'), 'a none none/1') },
      { name: P('rb'), expr: lab(V('m1'), 'b none none/1') },
    ],
    result: `${P('k1')}(${P('st0')}(${V('e')},${P('gr')}(${V('e')}),${V('dr')},${V('dg')},${V('db')}),${V('dr')},${V('dg')},${V('db')})`,
    returnType: '<color>',
  });

  const rhoFnExpr = (tag, outTpl) => {
    const du = V(`d${tag}`), Q = V(`qr${tag}`);
    const sqA = lab(du, V('sa'));
    const lPart = lab(mix(lab(du, V('dl')), V('all')), V('ld'));
    const chPart = lab(mix(lab(mix(Q, V('a0')), V('sa')), lab(mix(Q, V('na0')), V('sb'))), V('sc'));
    const denB = lab(mix(lPart, chPart), V('dn'));
    return lab(mix(sqA, denB), outTpl);
  };
  const fnRho2 = compileHelperFunction({
    fnName: P('rh2'),
    args: [`${P('e')} <color>: transparent`, `${P('a0')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, `${P('db')} <color>: transparent`],
    steps: [
      { name: P('na0'), expr: lab(V('a0'), V('ng')) },
      { name: P('qrr'), expr: lab(V('dr'), V('qq')) },
      { name: P('qrg'), expr: lab(V('dg'), V('qq')) },
      { name: P('qrb'), expr: lab(V('db'), V('qq')) },
    ],
    result: `${P('k0')}(${V('e')},${mix(
      rhoFnExpr('r', 'clamp(0,10*b/max(1e-12,a),100) none none/1'),
      mix(
        rhoFnExpr('g', 'none clamp(0,10*b/max(1e-12,a),100) none/1'),
        rhoFnExpr('b', 'none none clamp(0,10*b/max(1e-12,a),100)/1'),
      ),
    )},${V('dr')},${V('dg')},${V('db')})`,
    returnType: '<color>',
  });
  const fnRho = compileHelperFunction({
    fnName: P('rho'),
    args: [`${P('e')} <color>: transparent`, `${P('a0')} <color>: transparent`],
    steps: [{ name: P('nu'), expr: lab(V('e'), V('ng')) }],
    result: `${P('rh2')}(${V('e')},${V('a0')},${mix(lab(`color(from ${V('e')} ${gt} calc(r + ${h0s}) g b/1)`, 'l a b/1'), V('nu'))},${mix(lab(`color(from ${V('e')} ${gt} r calc(g + ${h0s}) b/1)`, 'l a b/1'), V('nu'))},${mix(lab(`color(from ${V('e')} ${gt} r g calc(b + ${h0s})/1)`, 'l a b/1'), V('nu'))})`,
    returnType: '<color>',
  });

  const sL1q = '(l - 50)';
  const sSL1 = `(1 + .015*${sL1q}*${sL1q}/hypot(4.4721,${sL1q}))`;
  const fnRun = compileHelperFunction({
    fnName: P('run'),
    args: [`${P('p1')} <color>: transparent`],
    steps: [
      { name: P('sg'), expr: lab(V('p1'), 'none none none/alpha') },
      { name: P('pn'), expr: lab(V('p1'), 'l a b/1') },
      { name: P('sl1'), expr: lab(V('p1'), 'none l none/1') },
      { name: P('ha'), expr: lch(V('p1'), 'calc(.25*h) none none/1') },
      { name: P('ca'), expr: lab(V('p1'), 'none none calc(.001*hypot(a,b))/none') },
      { name: P('all'), expr: lab(V('p1'), `none calc(1/(${sSL1}*${sSL1})) none/1`) },
      { name: P('e0'), expr: `color(from var(--gamut-in) ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)` },
      { name: P('pm'), expr: lab(mix(lab(mix(lab('var(--gamut-in)', 'l a b/1'), lab(V('e0'), 'l a b/1')), 'l a b/none'), V('sg')), 'l calc(2000*alpha*a + .05) calc(1000*b)/alpha') },
    ],
    result: `${P('rho')}(${V('e0')},${lab(mix(lab(lch(V('pm'), V('mq')), V('a1')), V('sg')), V('a2'))})`,
    returnType: '<color>',
  });

  const lab1N = lab('var(--gamut-in)', 'l a b/none');
  const sg0Raw = lab(lab1N, 'none none none/calc(.5 + .25*(1 - 1/sqrt(1 + pow(25/max(.001,hypot(a,b)),7))))');
  const p1Expr = lab(mix(lab1N, sg0Raw), 'l calc(2000*alpha*a + .05) calc(1000*b)/alpha');

  const entryFn = compilePartFunction({
    name: 'ciede2000-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    steps: tplDecls,
    fnResult: `${P('run')}(${p1Expr})`,
  }, pool);

  return [fnGr, fnLs2, fnLs, fnFin, fnStL, fnK3, fnSt2b, fnSt2, fnK2, fnSt1, fnK1, fnSt0, fnK0, fnRho2, fnRho, fnRun, entryFn].join('\n');
}
