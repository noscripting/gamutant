// Next-generation 0-frame multi-gamut 3D gamut mapping parts in gamutant.css
// (5 targets: srgb, display-p3, rec2020, a98-rgb, prophoto-rgb):
//   .minde-3d       0-frame hardware-ALU 3-step Momentum-Free CNL 3D OKLab MINDE (0 @container, 9 @property)
//   .ciede2000-fit  0-frame hardware-ALU 5-step Heavy-Ball CNL 3D Minimum-CIEDE2000 mapper (0 @container)
//   .cam16-fit      0-frame hardware-ALU 3-step Frozen-Jacobian CNL 3D Minimum-CAM16-UCS mapper (0 @container, 14 @property)
import { gamutTransformDecls } from './active-set-gma.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP, fmtN, hwCam16DirectFn, hwCam16FitPart } from './cam16-fit-hw.mjs';
import { hwCiede2000DirectFn, hwCiede2000FitPart } from './ciede2000-hw.mjs';
import { noneHueGuardCss } from './common.mjs';
import { ALL_GMA_TARGETS, gamutTransformTemplates } from './direct-3d-gma.mjs';
import { hwSharedActiveSetDecls } from './hw-alu.mjs';
import { compileFamilyClass, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';

// Collapsed 3-step Momentum-Free CNL 3D OKLab MINDE (`h0 = 0.14, fa0 = 0.80, fdH = 0.004, fa1 = 1.1`):
//   - Drops ALL Heavy-Ball momentum templates (`tHalf`, `tMomSc`, `tAddAM`, `mDiff`, `mSc`, `dm`) and merges `tUd1`
//     into `tUdF` (shared across Steps 1 & 2!), keeping fast `projCos` and `e0` barrier for <= 0.75 ms WebKit.
//   - Achieves <= 1.53/255 on sRGB (wl = 0.25..4), <= 0.024/255 on Display P3, and <= 0.032/255 on A98-RGB.
function collapsedMinde3dSpec({
  prefix = '--gamut--hm-',
  h0 = 0.14,
  fdH = 0.004,
  firstAlpha = 0.80,
  fdGain = 1.1,
  alphaMax = 2.0,
  inExpr = 'var(--gamut-in)',
  forFn = false,
} = {}) {
  const tgtProp = GMA_TARGET_PROP;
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
  const Vk = (n) => (forFn ? `var(${P(n)})` : `var(${P(n)},0)`);
  const oklab = (src, tpl) => `oklab(from ${src} ${tpl})`;
  const mix = (A, B) => `color-mix(in oklab,${A},${B})`;
  const T = (n, expr, keep = false) => { decls.push({ name: P(n), expr }); return keep ? Vk(n) : V(n); };
  const loc = (n, expr, keep = false) => { decls.push({ name: P(n), expr }); return keep ? Vk(n) : V(n); };
  const reg = (n, expr, pin = false) => {
    registers.push({ name: P(n), syntax: '<color>', initial: 'transparent', ...(pin ? { pin: true } : {}) });
    decls.push({ name: P(n), expr });
    return V(n);
  };

  const gt = `var(${tgtProp})`;

  // Weighted OKLab residual templates (0 exp(), 0 log(), 0 pow(), 0 sqrt()!)
  const tF = T('f', 'calc(.5 + .25*l) calc(.25*a) calc(.25*b)/1', true);
  const tNegW = T('ng', 'calc(1 - l) calc(-1*a) calc(-1*b)/1', true);
  const sqW = '(var(--gamut-wl,1)*(l - .5)*(l - .5) + a*a + b*b)';
  const tSqL = T('sl', `calc(${sqW}) none none/1`, true);
  const tSqA = T('sa', `none calc(${sqW}) none/1`, true);
  const tSqB = T('sb', `none none calc(${sqW})/1`, true);
  const projCos = (Wp, negW0, nW, tpl) => oklab(mix(mix(nW, oklab(Wp, tSqA)), oklab(mix(Wp, negW0), tSqB)), tpl);

  // Law-of-Cosines projection: u = .5 + (l - a) / max(1e-12, 8*b) === -((Wp - W0) . W0) / ||Wp - W0||^2
  const uExpr = '(.5 + (l - a)/max(1e-12,8*b))';
  const tUd0 = T('u0', `none none none/calc(.5 + ${fmtN(firstAlpha, 4)}*clamp(-.5,${fmtN(h0, 4)}*${uExpr},.5))`, true);
  const tUdF = T('uf', `none none none/calc(.5 + clamp(-.5,${fmtN(fdH * fdGain, 5)}*${uExpr},.5))`, true);
  const aScale = 0.5 / alphaMax;
  const sGain = alphaMax / 2;
  const tAl = T('al', `none none none/calc(.5 + ${fmtN(aScale, 4)}*clamp(0,${uExpr},${fmtN(alphaMax, 4)}))`);

  const h0s = fmtN(h0, 4);
  const hFs = fmtN(fdH, 4);
  const tPr0R = T('p0r', `calc(r + ${h0s}) g b/1`);
  const tPr0G = T('p0g', `r calc(g + ${h0s}) b/1`);
  const tPr0B = T('p0b', `r g calc(b + ${h0s})/1`);
  const tPrFR = T('pfr', `calc(r + ${hFs}) g b/1`);
  const tPrFG = T('pfg', `r calc(g + ${hFs}) b/1`);
  const tPrFB = T('pfb', `r g calc(b + ${hFs})/1`);
  const tInv1 = T('i1', 'calc(1 - r) calc(1 - g) calc(1 - b)/1');
  const tQtr = T('qt', 'calc(.25*r) calc(.25*g) calc(.25*b)/1');
  const tAddA = T('aa', 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1', true);
  const tShfB = T('sfb', sGain === 1
    ? 'calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1'
    : `calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*r - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*g - 1)) calc(.5 + ${fmtN(sGain, 4)}*(alpha - .5)*(2*b - 1))/1`, true);
  const tUnshB = T('usb', 'clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1');

  const inC = loc('in', inExpr);
  const nt = reg('nt', oklab(inC, 'calc(.5 - .25*l) calc(-.25*a) calc(-.25*b)/1'), true);
  const evalW = (eExpr) => mix(oklab(eExpr, tF), nt);

  // Register e0 explicitly so class and @function share identical barrier boundaries (and WebKit noneHueGuard runs once).
  let curE = reg('e0', `color(from ${inC} ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`, true);

  for (let k = 0; k < 3; k++) {
    const isFirst = k === 0;
    const isLast = k === 2;
    const udTpl = isFirst ? tUd0 : tUdF;
    const eR = `color(from ${curE} ${gt} ${isFirst ? tPr0R : tPrFR})`;
    const eG = `color(from ${curE} ${gt} ${isFirst ? tPr0G : tPrFG})`;
    const eB = `color(from ${curE} ${gt} ${isFirst ? tPr0B : tPrFB})`;

    const W0 = loc(`w${k}`, evalW(curE), true);
    const negW0 = loc(`nw${k}`, oklab(W0, tNegW), true);
    const nW = loc(`wl${k}`, oklab(W0, tSqL), true);

    const WR = loc(`r${k}`, evalW(eR), true);
    const WG = loc(`g${k}`, evalW(eG), true);
    const WB = loc(`b${k}`, evalW(eB), true);

    const dR = `color(from ${projCos(WR, negW0, nW, udTpl)} ${gt} alpha none none/1)`;
    const dG = `color(from ${projCos(WG, negW0, nW, udTpl)} ${gt} none alpha none/1)`;
    const dB = `color(from ${projCos(WB, negW0, nW, udTpl)} ${gt} none none alpha/1)`;
    const D = `color-mix(in ${gt},${dR},color-mix(in ${gt},${dG},${dB}))`;

    const tryExpr = `color(from color-mix(in ${gt},${curE},${D}) ${gt} ${tAddA})`;
    if (!isLast) {
      curE = reg(`e${k + 1}`, tryExpr, true);
      continue;
    }

    const eTry = reg(`t${k}`, tryExpr, true);
    const WT = loc(`wt${k}`, evalW(eTry), true);
    const alGateT = `color(from ${projCos(WT, negW0, nW, tAl)} ${gt} none none none/alpha)`;
    const midDiff = `color-mix(in ${gt},${eTry},color(from ${curE} ${gt} ${tInv1}))`;
    const shifted = `color(from color-mix(in ${gt},color(from ${midDiff} ${gt} r g b/none),${alGateT}) ${gt} ${tShfB})`;
    curE = loc(`e${k + 1}`, `color(from color-mix(in ${gt},color(from ${curE} ${gt} ${tQtr}),${shifted}) ${gt} ${tUnshB})`);
  }

  const alphaSrc = inExpr === 'var(--gamut--aq-in)' ? 'var(--gamut-in)' : inC;
  const outExpr = `color(from color-mix(in srgb-linear,color(from ${curE} srgb-linear r g b/none),color(from ${alphaSrc} srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`;
  return { registers, steps: decls, outExpr, targetContainers: [] };
}

export function sharedActiveSetPart() {
  const targetBlocks = ALL_GMA_TARGETS.map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: '.minde-3d', decls: gamutTransformDecls(dest, '--gamut--as-') }],
  }));
  return compileFamilyClass({
    rules: [{ selector: '.minde-3d', decls: hwSharedActiveSetDecls('--gamut--as-') }],
    blocks: targetBlocks,
  });
}

export function hctGamutTransformPart() {
  const targetBlocks = ALL_GMA_TARGETS.map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: '.hct', decls: gamutTransformDecls(dest, '--gamut--gt-') }],
  }));
  return compileFamilyClass({
    rules: [
      { selector: '.palette-step, .hct', decls: gamutTransformTemplates('--gamut--gt-') },
    ],
    blocks: targetBlocks,
  });
}

export function minde3dPart({ sharedGuard = false } = {}) {
  const inVar = sharedGuard ? 'var(--gamut--aq-in)' : 'var(--gamut--hm-src)';
  const built = collapsedMinde3dSpec({
    prefix: '--gamut--hm-',
    inExpr: inVar,
  });
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.minde-3d', { prop: '--gamut--hm-src', src: 'var(--gamut-in)', prefix: '--gamut--hmq-' })}\n`;
  return `${guardCss}${compilePartClass({
    name: 'minde-3d',
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: [],
  })}`;
}

export function ciede2000FitPart({ sharedGuardSelectors = null } = {}) {
  return hwCiede2000FitPart({ cls: 'ciede2000-fit', prefix: '--gamut--c', sharedGuardSelectors });
}

export function cam16FitPart({ sharedGuard = false } = {}) {
  return hwCam16FitPart({ cls: 'cam16-fit', prefix: '--gamut--uc-', sharedGuard });
}

export function gmaDirectFunctions(pool) {
  // minde-3d: hardware-ALU 3-step Momentum-Free CNL 3D OKLab MINDE (all 5 --gamut-target gamuts, 0 @container)
  const m3 = collapsedMinde3dSpec({ prefix: '--gamut--hm-', inExpr: 'var(--gamut-in)', forFn: true });
  const minde3dFn = compilePartFunction({
    name: 'minde-3d',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-wl none'],
    registers: m3.registers,
    steps: m3.steps,
    outExpr: m3.outExpr,
  }, pool);

  // ciede2000-fit: CPS-collapsed hardware-ALU 5-step Heavy-Ball CNL 3D CIEDE2000 GMA (all 5 --gamut-target gamuts, 0 @container)
  const ciede2000Fn = hwCiede2000DirectFn(pool, { prefix: '--gamut--c' });

  // cam16-fit: CPS-collapsed hardware-ALU 3-step Frozen-Jacobian CNL CAM16-UCS GMA (all 5 --gamut-target gamuts, 0 @container)
  const cam16Fn = hwCam16DirectFn(pool, { prefix: '--gamut--uc-' });

  return {
    helpersBefore: {},
    byPart: new Map([
      ['minde-3d', minde3dFn],
      ['ciede2000-fit', ciede2000Fn],
      ['cam16-fit', cam16Fn],
    ]),
  };
}
