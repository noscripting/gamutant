// Synthesizes the standalone @function bundle (dist/fn.css) directly from PartIR descriptors
// across all FUNCTIONS (+ fit-screen and fit-gradient): zero PostCSS asFunction() decompilation,
// zero monolithic `all` scraping, zero applyBank() register coupling.
import { coreSmallDirectFunctions } from './core.mjs';
import { hdrDirectFunctions } from './hdr.mjs';
import { M16, mul, mmul, inv, JZAZBZ, ST2084_PQ } from './color-constants.mjs';
import { ZCAM_WHITES, HK_ZCAM_K, HK_EXP, CAM16_INV_OPP, SHARED_PQ_DECLS, cam16CompCh } from './zcam.mjs';
import { PRESS_PROFILES } from './soft-proof-eval.mjs';
import { GMA_TARGET_PROP, fmtN, hwCam16FitSpec } from './cam16-fit-hw.mjs';
import { cmykDirectFunction, okhslDirectFunctions } from './spaces.mjs';
import { kelvinDirectFunction } from './kelvin.mjs';
import { BRADFORD_FWD, BRADFORD_INV, WHITE_POINT_TOKENS } from './adapt.mjs';
import { iccCmykDirectFunction } from './icc-cmyk.mjs';
import { layersDirectFunction, mixDirectFunctions, stopsFunctions } from './mix.mjs';
import { materialPart, PALETTE_STEP_T_IF, PALETTE_REL_EXPR } from './palette.mjs';
import { IN0_ONE, FN_SUPPORTS, MACHADO_MATRICES, WCAG_WEIGHTS, APCA_WEIGHTS, APCA_SOFT_CLAMP } from './common.mjs';
import { LINEAR_TO_XYZ } from './active-set-gma.mjs';
import { dot3 } from './color-ir.mjs';
import { readbackFunctions } from './metrics.mjs';
import { solveDirectFunctions } from './solve.mjs';
import { softProofDirectFunctions } from './soft-proof.mjs';
import { spectral31DirectFunctions } from './spectral-31.mjs';
import { compileCpsChain, compileHelperFunction, compilePartFunction, selectIf } from './part-ir.mjs';

// Native Chrome @function contrast-color (uses native if(style()) winner selection instead of 7-leaf premult color-mix tree).
function nativeContrastColorFn(pool) {
  const zero = (x) => `color(from ${x} srgb var(--gamut--cc-z))`;
  const fb = 'var(--gamut-try-1,var(--gamut-try-2,var(--gamut-try-3,var(--gamut-try-4,var(--gamut-try-5,var(--gamut-try-6))))))';
  const ccr = compileHelperFunction({
    fnName: '--gamut--fn-ccr',
    args: ['--c', '--b', '--lb'],
    returnType: '<color>',
    result: 'color(from color-mix(in xyz-d65,color(from color-mix(in srgb,var(--c),color-mix(in srgb,var(--b),color(from var(--c) srgb none none none/calc(1 - alpha)))) xyz-d65 calc(max(0,y) + .05) none none/none),var(--lb)) xyz-d65 calc(max(x,y)/max(.05,min(x,y))) 0 0/1)',
  });
  const cck = compileHelperFunction({
    fnName: '--gamut--fn-cck',
    args: [
      '--f1 <color>', '--f2 <color>', '--f3 <color>', '--f4 <color>', '--f5 <color>', '--f6 <color>',
      '--c1', '--c2', '--c3', '--c4', '--c5', '--c6', '--wb',
    ],
    returnType: '<color>',
    result: 'if(style(--f1:color(xyz 1 0 0)):var(--c1);style(--f2:color(xyz 1 0 0)):var(--c2);style(--f3:color(xyz 1 0 0)):var(--c3);style(--f4:color(xyz 1 0 0)):var(--c4);style(--f5:color(xyz 1 0 0)):var(--c5);style(--f6:color(xyz 1 0 0)):var(--c6);else:var(--wb))',
  });
  const pack3 = (k0) => `color-mix(in xyz-d65,color-mix(in xyz-d65,color(from --gamut--fn-ccr(var(--gamut--cc-c${k0}),var(--gamut--cc-b),var(--gamut--cc-lb)) xyz-d65 x none 0/1),color(from --gamut--fn-ccr(var(--gamut--cc-c${k0 + 1}),var(--gamut--cc-b),var(--gamut--cc-lb)) xyz-d65 none x 0/1)),color(from --gamut--fn-ccr(var(--gamut--cc-c${k0 + 2}),var(--gamut--cc-b),var(--gamut--cc-lb)) xyz-d65 none none calc(2*x)/1))`;
  const tm = 'max(0,sign(var(--gamut--rt-ratio)))';
  const crT = 'max(1,var(--gamut--rt-ratio) - 1)';
  const flg = (d, ch) => `color(from color-mix(in xyz-d65,color(from var(--gamut--cc-${d}) xyz-d65 ${ch} none none/none),var(--gamut--cc-th)) xyz-d65 min(1,sign(x - z) + 1) 0 0/1)`;
  const fn = compilePartFunction({
    name: 'contrast-color',
    args: ['--gamut-bg', '--gamut-ratio none', '--gamut-try-1', '--gamut-try-2', '--gamut-try-3', '--gamut-try-4', '--gamut-try-5', '--gamut-try-6'],
    registers: [
      { name: '--gamut--rt-ratio', syntax: '<number>', initial: '0' },
      { name: '--gamut--cc-b', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--cc-d1', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--cc-d2', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--cc-th', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: '--gamut--cc-z', expr: 'calc(r + 0) calc(g + 0) calc(b + 0)/calc(alpha + 0)' },
      { name: '--gamut--cc-fb', expr: fb },
      { name: '--gamut--cc-bk', expr: 'var(--gamut--cc-fb,black)' },
      { name: '--gamut--rt-ratio', expr: 'calc(max(0,var(--gamut-ratio)) + 1)' },
      { name: '--gamut--cc-b', expr: `color(from color-mix(in srgb,${zero('var(--gamut-bg,Canvas)')},color-mix(in srgb,color(from Canvas srgb r g b/none),color(from var(--gamut-bg,Canvas) srgb none none none/calc(1 - alpha)))) srgb r g b/none)` },
      { name: '--gamut--cc-lb', expr: 'color(from var(--gamut--cc-b) xyz-d65 none calc(max(0,y) + .05) none/none)' },
      { name: '--gamut--cc-wb', expr: `color(from color(from var(--gamut--cc-lb) xyz-d65 none none none/min(1,sign(max(1.05,y)/max(.05,min(1.05,y)) - min(20*y,${crT} + 9999*(1 - ${tm}))) + 1)) srgb alpha alpha alpha/1)` },
      { name: '--gamut--cc-c1', expr: zero('var(--gamut--cc-fb,white)') },
      ...[2, 3, 4, 5, 6].map((k) => ({ name: `--gamut--cc-c${k}`, expr: zero(`var(--gamut-try-${k},var(--gamut--cc-bk))`) })),
      { name: '--gamut--cc-d1', expr: pack3(1) },
      { name: '--gamut--cc-d2', expr: pack3(4) },
      { name: '--gamut--cc-th', expr: `color(from color-mix(in xyz-d65,color(from var(--gamut--cc-d1) xyz-d65 max(x,y,z) none 0/1),color(from var(--gamut--cc-d2) xyz-d65 none max(x,y,z) 0/1)) xyz-d65 none none calc(max(x,y) + ${tm}*(${crT} - max(x,y)) - (1 - ${tm})*1e-5*max(x,y))/none)` },
    ],
    outExpr: `--gamut--fn-cck(${flg('d1', 'x')},${flg('d1', 'y')},${flg('d1', 'z')},${flg('d2', 'x')},${flg('d2', 'y')},${flg('d2', 'z')},var(--gamut--cc-c1),var(--gamut--cc-c2),var(--gamut--cc-c3),var(--gamut--cc-c4),var(--gamut--cc-c5),var(--gamut--cc-c6),var(--gamut--cc-wb))`,
  }, pool);
  return { helpers: [ccr, cck], fn };
}

// Native Chrome @function readable-text: adds evaluate-once <color> barrier on --gamut--rt-t (4x speedup)
// and replaces -1000 sentinel + alpha-over fallback with native if(style(--gamut--_p1:none)).
function nativeReadableTextFn(pool) {
  const pos = (x) => `max(0,sign(${x}))`;
  const ge0 = (x) => `min(1,sign(${x}) + 1)`;
  const quantBg = (sp) => `color(from var(--gamut--rt-bg) ${sp} var(--gamut--pm-va)/1)`;
  const ysC = 'color(from var(--gamut--rt-sq) srgb-linear calc(var(--gamut--pm-vm) + .05) none 0/1)';
  const ybC = 'color(from var(--gamut--rt-bq) srgb-linear none calc(var(--gamut--pm-vm) + .05) 0/1)';
  const yb2C = 'color(from var(--gamut--rt-bq) srgb-linear none none calc(2*(var(--gamut--pm-vm) + .05))/1)';
  const rvC = 'color(from var(--gamut--rt-rv) srgb-linear none none calc(2*(r + 4.5*(1 - sign(r))))/1)';
  const ysYbRv = `color-mix(in srgb-linear,color-mix(in srgb-linear,${ysC},${ybC}),${rvC})`;
  const kmExpr = 'max(1,b*var(--gamut--rt-m))';
  const mdExpr = pos('.229129 - g');
  const brExpr = `(${ge0('min(1.05/g,20*g) - b')}*${pos('abs(r - g) - 1e-6')})`;
  const autoEndY = `(.05 + ${mdExpr} + ${brExpr}*(${pos('r - g')} - ${mdExpr}))`;
  const seedFails = pos('b*min(r,g) - max(r,g)');
  const p1Expr = `color(from ${ysYbRv} srgb-linear calc(${autoEndY}) calc((g*${kmExpr} - r)*${seedFails}) calc((g/${kmExpr} - r)*${seedFails})/1)`;
  const yeC = 'if(style(--gamut--_p1:none):color(srgb-linear -1 none 0/1);else:color(from var(--gamut--rt-eq) srgb-linear calc(var(--gamut--pm-vm) + .05) none 0/1))';
  const p1rC = 'color(from var(--gamut--rt-p1) srgb-linear none r 0/1)';
  const yeRes = `color(from color-mix(in srgb-linear,${yeC},${p1rC}) srgb-linear none calc(r + ${pos('0 - r')}*(g - r)) 0/1)`;
  const dStage = `color(from color-mix(in srgb-linear,color-mix(in srgb-linear,${ysC},${yeRes}),${yb2C}) srgb-linear calc(${pos('max(g,b)*min(r,b) - max(r,b)*min(g,b)')}/(g - r + 1 - abs(sign(g - r)))) none none/1)`;
  const rtT = `color(from color-mix(in srgb-linear,${dStage},color(from var(--gamut--rt-p1) srgb-linear none g b/1)) srgb-linear calc(sign(r)*clamp(0,r*(${pos('r')}*g + (1 - ${pos('r')})*b),1)) none none/none)`;
  const endLin = `if(style(--gamut--_p1:none):color(from var(--gamut--rt-t) srgb-linear calc(${pos('r')}) calc(${pos('r')}) calc(${pos('r')})/1);else:var(--gamut--rt-eq))`;
  const diff = `color-mix(in srgb-linear,${endLin},color(from var(--gamut--rt-sq) srgb-linear calc(-1*r) calc(-1*g) calc(-1*b)/1))`;
  const uB = 'color(from var(--gamut--rt-t) srgb-linear none none calc(2*min(1,abs(r) + 1e-6*var(--gamut--rt-im)))/1)';
  const rg = 'color(from color-mix(in srgb-linear,color(from var(--gamut--rt-df) srgb-linear r g none/1),var(--gamut--rt-ub)) srgb-linear calc(2*r*b) calc(2*g*b) none/1)';
  const bl = 'color(from color-mix(in srgb-linear,color(from var(--gamut--rt-df) srgb-linear b none none/1),var(--gamut--rt-ub)) srgb-linear none none calc(2*r*b)/1)';
  const linOut = `color-mix(in srgb-linear,color(from var(--gamut--rt-sq) srgb-linear calc(2*r) calc(2*g) calc(2*b)/1),color-mix(in srgb-linear,${rg},${bl}))`;
  const ah = 'color(from var(--gamut--rt-t) srgb-linear none none none/calc(.375 + .125*var(--gamut--rt-im)*sign(r)))';
  const baseOut = `color(from color(from color-mix(in srgb-linear,color(from ${linOut} srgb-linear r g b/none),${ah}) xyz-d65 x y z/alpha) srgb calc(clamp(0,round(down,r*255 + (alpha - .25)*3.999996,1),255)/255) calc(clamp(0,round(down,g*255 + (alpha - .25)*3.999996,1),255)/255) calc(clamp(0,round(down,b*255 + (alpha - .25)*3.999996,1),255)/255)/1)`;
  return compilePartFunction({
    name: 'readable-text',
    fallback: 'black',
    args: ['--gamut-bg', '--gamut-ratio', '--gamut-readable-from none', '--gamut-readable-to none'],
    registers: [
      { name: '--gamut--rt-bg', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-rv', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-eq', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-sq', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-bq', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-p1', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-t', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-df', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: '--gamut--pm-va', expr: 'calc(round(clamp(0,r,1)*255)/255) calc(round(clamp(0,g,1)*255)/255) calc(round(clamp(0,b,1)*255)/255)' },
      { name: '--gamut--pm-vm', expr: '(.2126*r + .7152*g + .0722*b)' },
      { name: '--gamut--rt-bg', expr: 'var(--gamut-bg)' },
      { name: '--gamut--rt-im', expr: 'sign(abs(r) - r*r)' },
      { name: '--gamut--rt-m', expr: '1' },
      { name: '--gamut--rt-eq', expr: 'color(from var(--gamut--_p1) srgb var(--gamut--pm-va)/1)' },
      { name: '--gamut--rt-sq', expr: 'color(from var(--gamut-readable-from,var(--gamut--rt-bg)) srgb var(--gamut--pm-va)/1)' },
      { name: '--gamut--rt-bq', expr: quantBg('srgb') },
      { name: '--gamut--rt-rv', expr: 'color(srgb-linear max(1,var(--gamut-ratio,4.5) + 0) 0 0/1)' },
      { name: '--gamut--rt-p1', expr: p1Expr },
      { name: '--gamut--rt-t', expr: rtT },
      { name: '--gamut--rt-df', expr: diff },
      { name: '--gamut--rt-ub', expr: uB },
    ],
    outExpr: baseOut,
    media: [
      { cond: '(color-gamut: p3)', steps: [{ name: '--gamut--rt-m', expr: '1.0076' }, { name: '--gamut--rt-bq', expr: quantBg('display-p3') }] },
      { cond: '(color-gamut: rec2020)', steps: [{ name: '--gamut--rt-m', expr: '1.0082' }, { name: '--gamut--rt-bq', expr: quantBg('rec2020') }] },
    ],
  }, pool);
}

// Native Chrome @function hdr-tone: drops 0-@container Lagrange target probe (--ht-tg/wp/w2/im/om)
// and Firefox log/exp gain workarounds in favor of direct if() target matrices + float32 alpha scaling.
function nativeHdrToneFn(pool) {
  const inVar = 'var(--gamut-in,black)';
  const H = 'var(--gamut--ht-h)';
  const A = 'var(--gamut--ht-a)';
  const B = 'var(--gamut--ht-b)';
  const C = 'var(--gamut--ht-c)';
  const P = 'var(--gamut--ht-p)';
  const Y = 'var(--gamut--ht-y)';
  const inMat = `if(style(--gamut--gma-tgt:display-p3):max(0,r + .1775*(g - r)) max(0,g + .03319*(r - g)) max(0,b + .01708*(r - b) + .0724*(g - b))/1;style(--gamut--gma-tgt:rec2020):max(0,r + .3293*(g - r) + .04331*(b - r)) max(0,g + .0691*(r - g) + .01136*(b - g)) max(0,b + .01639*(r - b) + .08801*(g - b))/1;else:max(0,r) max(0,g) max(0,b)/1)`;
  const outMat = `if(style(--gamut--gma-tgt:display-p3):calc(r - .2249*(g - r)) calc(g - .04206*(r - g)) calc(b - .01964*(r - b) - .07864*(g - b))/none;style(--gamut--gma-tgt:rec2020):calc(r - .5876*(g - r) - .07285*(b - r)) calc(g - .1246*(r - g) - .008349*(b - g)) calc(b - .01815*(r - b) - .1006*(g - b))/none;else:r g b/none)`;
  const applyIn = (s) => `color(from ${s} srgb-linear var(--gamut--ht-im))`;
  const applyOut = (s) => `color(from ${s} srgb-linear var(--gamut--ht-om))`;
  const scaleA = (src, gainAl) => `color(from color-mix(in srgb-linear,color(from ${src} srgb-linear r g b/none),${gainAl}) srgb-linear calc(r*alpha) calc(g*alpha) calc(b*alpha)/1)`;
  const logRgb = (src) => `color(from ${src} srgb-linear calc(log(max(1e-30,r))) calc(log(max(1e-30,g))) calc(log(max(1e-30,b)))/1)`;
  const scaleByLog = (src, logSrc) => `color(from color-mix(in srgb-linear,${logRgb(src)},color(from ${logSrc} srgb-linear r r r/1)) srgb-linear calc(exp(2*r)) calc(exp(2*g)) calc(exp(2*b))/1)`;

  const agxP = (c) => `((((((15.5*${c} - 40.14)*${c} + 31.96)*${c} - 6.868)*${c} + .4298)*${c} + .1191)*${c} - .00232)`;
  const agxB = `color(from color(from ${A} srgb-linear calc(.842479*r + .0784336*g + .0792237*b) calc(.0423282*r + .878469*g + .0791661*b) calc(.0423757*r + .0784336*g + .879143*b)/1) srgb-linear ${['r', 'g', 'b'].map((c) => `clamp(0,(log(max(1e-10,${c}/${H}),2) + 12.47393)/16.5,1)`).join(' ')}/1)`;
  const agxC = `color(from color(from color(from ${B} srgb-linear ${['r', 'g', 'b'].map((c) => `calc(${agxP(c)})`).join(' ')}/1) srgb-linear calc(1.19688*r - .0980209*g - .0990297*b) calc(-.0528969*r + 1.1519*g - .0989612*b) calc(-.0529716*r - .0980435*g + 1.15107*b)/1) srgb-linear ${['r', 'g', 'b'].map((c) => `calc(pow(max(0,${c}),2.2)*${H})`).join(' ')}/1)`;

  const acesR = (c) => `(${c}*(${c} + .024579) - .000090537)/max(.2,${c}*(.983729*${c} + .432951) + .238081)`;
  const acesB = `color(from color(from color(from ${A} srgb-linear calc(.59719*r + .35458*g + .04823*b) calc(.076*r + .90834*g + .01566*b) calc(.0284*r + .13383*g + .83777*b)/1) srgb-linear calc(r/${H}) calc(g/${H}) calc(b/${H})/1) srgb-linear ${['r', 'g', 'b'].map((c) => `calc(${acesR(c)})`).join(' ')}/1)`;
  const acesC = `color(from color(from ${B} srgb-linear calc(1.60475*r - .53108*g - .07367*b) calc(-.10208*r + 1.10813*g - .00605*b) calc(-.00327*r - .07276*g + 1.07602*b)/1) srgb-linear calc(clamp(0,r,1)*${H}) calc(clamp(0,g,1)*${H}) calc(clamp(0,b,1)*${H})/1)`;

  const pbrKs = `max(0,.8*${H} - .04)`;
  const pbrB = `color(from color-mix(in srgb-linear,${A},color(from color(from ${A} srgb-linear min(r,g,b,.08) 0 0/1) srgb-linear calc(6.25*r*r - r) calc(6.25*r*r - r) calc(6.25*r*r - r)/1)) srgb-linear calc(2*r) calc(2*g) calc(2*b)/1)`;
  const pbrP = `color(from color(from color(from ${B} srgb-linear max(r,g,b) calc(${pbrKs}) calc(${H})/1) srgb-linear r calc(min(r,g) + (b - g) - (b - g)*(b - g)/max(1e-7,max(r,g) + b - 2*g)) 0/1) srgb-linear calc((g/max(1e-7,r))/(.15*max(0,r - g) + 1)) calc(g*(1 - 1/(.15*max(0,r - g) + 1))) 0/1)`;
  const pbrC = `color(from color-mix(in srgb-linear,${scaleA(B, `color(from ${P} srgb-linear none none none/r)`)},color(from ${P} srgb-linear g g g/1)) srgb-linear calc(2*r) calc(2*g) calc(2*b)/1)`;

  const eetfT = 'clamp(0,(x - y)/max(1e-7,1 - y),1)';
  const eetf1 = 'calc(min(1,x/max(1e-7,z))) calc(1.5*min(1,y/max(1e-7,z)) - .5) z/1';
  const eetf2 = `calc((min(x,y) + (1 - y)/3*(1 - (1 - ${eetfT})*(1 - ${eetfT})*(1 - ${eetfT})))*z) calc(${eetfT}) 0/1`;
  const applyEetf = (pq) => `color(from color(from ${pq} xyz-d65 var(--gamut--ht-e1)) xyz-d65 var(--gamut--ht-e2))`;
  const AO = 'var(--gamut--ht-ao)';
  const btPq = `color(from ${AO} xyz-d65 calc(203*y) calc(203*${H}) calc(max(203*${H},var(--gamut-pq-master,10000)))/1)`;
  const btYout = `color(from color(from ${applyEetf(`color(from ${btPq} xyz-d65 var(--gamut--pq-e))`)} xyz-d65 var(--gamut--pq-d1)) xyz-d65 var(--gamut--pq-d2))`;
  const btB = `color(from color(from color-mix(in xyz-d65,color(from ${btYout} xyz-d65 x none none/1),color(from ${AO} xyz-d65 none y none/1)) xyz-d65 calc(log(max(1e-30,clamp(0,x/max(1e-10,y),1)))) 0 0/1) xyz-d65 calc(.950463*x) x calc(1.08894*x)/1)`;
  const btC = `color(from color-mix(in srgb-linear,${logRgb(A)},color(from ${B} srgb-linear g g g/1)) srgb-linear calc(exp(2*r)) calc(exp(2*g)) calc(exp(2*b))/1)`;

  const icLms = `color(from ${AO} xyz-d65 calc(203*max(0,.35928*x + .69761*y - .035892*z)) calc(203*max(0,-.19208*x + 1.1005*y + .075375*z)) calc(203*max(0,.0070798*x + .07484*y + .84333*z))/1)`;
  const icB = `color(from color(from ${icLms} xyz-d65 var(--gamut--pq-e)) xyz-d65 calc(.5*x + .5*y) calc(1.6138*x - 3.3235*y + 1.7097*z) calc(4.3782*x - 4.2456*y - .13257*z)/1)`;
  const icEm = `color(from color(xyz-d65 0 calc(203*${H}) calc(max(203*${H},var(--gamut-pq-master,10000)))/1) xyz-d65 var(--gamut--pq-e))`;
  const icEetf = applyEetf(`color-mix(in xyz-d65,color(from ${B} xyz-d65 x none none/1),color(from ${icEm} xyz-d65 none y z/1))`);
  const icSc = 'min(1,x/max(1e-6,z))*(1 - y*y)';
  const icP = `color(from color-mix(in xyz-d65,color(from ${icEetf} xyz-d65 x y none/1),color(from ${B} xyz-d65 none none x/1)) xyz-d65 x calc(log(max(1e-30,${icSc}))) calc(${icSc})/1)`;
  const icLm = `color-mix(in xyz-d65,color(from ${B} xyz-d65 none calc(log(max(1,y + 5))) calc(log(max(1,z + 5)))/1),color(from ${P} xyz-d65 none y y/1))`;
  const icScC = `color-mix(in xyz-d65,color(from ${icLm} xyz-d65 none calc(exp(2*y)) calc(exp(2*z))/1),color(from ${P} xyz-d65 none calc(-5*z) calc(-5*z)/1))`;
  const icIptOut = `color(from color-mix(in xyz-d65,color(from ${P} xyz-d65 x none none/1),${icScC}) xyz-d65 x calc(2*y) calc(2*z)/1)`;
  const icXyzOut = `color(from color(from color(from color(from ${icIptOut} xyz-d65 calc(x + .008609*y + .11103*z) calc(x - .008609*y - .11103*z) calc(x + .56003*y - .32063*z)/1) xyz-d65 var(--gamut--pq-d1)) xyz-d65 var(--gamut--pq-d2)) xyz-d65 calc(2.0702*x - 1.3263*y + .20665*z) calc(.36474*x + .68057*y - .045305*z) calc(-.049747*x - .049261*y + 1.1881*z)/1)`;
  const icC = applyIn(icXyzOut);

  const invY = `color(from color(from color(from ${A} srgb-linear max(r,g,b) calc(${H}) 0/1) srgb-linear r calc(min(g,min(r,.76) - .24 + .0576/max(1e-6,1 - max(r,.76)))) 0/1) srgb-linear calc(log(max(1e-30,g*(1 + .15*max(0,g - r))/max(1e-7,r)))) calc(-.15*g*max(0,g - r)) 0/1)`;
  const invB = `color(from color-mix(in srgb-linear,${scaleByLog(A, Y)},color(from ${Y} srgb-linear g g g/1)) srgb-linear max(0,2*r) max(0,2*g) max(0,2*b)/1)`;
  const invC = `color(from color-mix(in srgb-linear,${B},color(from color(from ${B} srgb-linear clamp(0,min(r,g,b),.04) 0 0/1) srgb-linear calc(.4*sqrt(r) - r) calc(.4*sqrt(r) - r) calc(.4*sqrt(r) - r)/1)) srgb-linear calc(2*r) calc(2*g) calc(2*b)/1)`;

  return compilePartFunction({
    name: 'hdr-tone',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-method none', '--gamut-headroom none', '--gamut-target none'],
    registers: [
      { name: '--gamut--ht-a', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--ht-b', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--ht-c', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: '--gamut--gma-tgt', expr: 'if(style(--gamut-target:display-p3):display-p3;style(--gamut-target:rec2020):rec2020;else:srgb)' },
      { name: '--gamut--pq-m2', expr: '2523/32' },
      { name: '--gamut--pq-im2', expr: '32/2523' },
      { name: '--gamut--pq-yw', expr: '203' },
      ...SHARED_PQ_DECLS,
      { name: '--gamut--ht-im', expr: inMat },
      { name: '--gamut--ht-om', expr: outMat },
      { name: '--gamut--ht-e1', expr: eetf1 },
      { name: '--gamut--ht-e2', expr: eetf2 },
      { name: '--gamut--ht-dr', expr: '1' },
      { name: '--gamut--ht-h', expr: 'max(.01,var(--gamut-headroom,var(--gamut--ht-dr)))' },
      { name: '--gamut--ht-a', expr: applyIn(inVar) },
      { name: '--gamut--ht-ao', expr: `if(style(--gamut--gma-tgt:srgb):${A};else:${applyOut(A)})` },
      { name: '--gamut--ht-y', expr: `if(style(--gamut-method:inv-pbr):${invY};else:black)` },
      { name: '--gamut--ht-b', expr: `if(style(--gamut-method:aces):${acesB};style(--gamut-method:pbr-neutral):${pbrB};style(--gamut-method:bt2390):${btB};style(--gamut-method:ictcp):${icB};style(--gamut-method:inv-pbr):${invB};else:${agxB})` },
      { name: '--gamut--ht-p', expr: `if(style(--gamut-method:pbr-neutral):${pbrP};style(--gamut-method:ictcp):${icP};else:black)` },
      { name: '--gamut--ht-c', expr: `if(style(--gamut-method:aces):${acesC};style(--gamut-method:pbr-neutral):${pbrC};style(--gamut-method:bt2390):${btC};style(--gamut-method:ictcp):${icC};style(--gamut-method:inv-pbr):${invC};else:${agxC})` },
    ],
    media: [{ cond: '(dynamic-range: high)', steps: [{ name: '--gamut--ht-dr', expr: '4' }] }],
    outExpr: `color(from color-mix(in srgb-linear,${applyOut(C)},color(from ${inVar} srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`,
  }, pool);
}

// Native Chrome @function live-<color> LUTs: shares ONE typed-<color> tetrahedral helper across lut-cine & lut-kodak.
function nativeLutFns(pool) {
  const pole = (x) => `(.731/(${x} + .5207) - .6183/(${x} + .2718))`;
  const chF = (c) => `calc(.871 + .04287*${c} + (1 - (${c} - var(--gamut--lt-c${c}0))*16)*${pole(`var(--gamut--lt-c${c}0)`)} + (${c} - var(--gamut--lt-c${c}0))*16*${pole(`var(--gamut--lt-c${c}0) + .0625`)})`;
  const filmic = compilePartFunction({
    name: 'lut-filmic',
    args: ['--gamut-in'],
    steps: [
      { name: '--gamut--lt-cr0', expr: 'min(.9375,round(down,r,.0625))' },
      { name: '--gamut--lt-cg0', expr: 'min(.9375,round(down,g,.0625))' },
      { name: '--gamut--lt-cb0', expr: 'min(.9375,round(down,b,.0625))' },
    ],
    outExpr: `color(from color(from var(--gamut-in) srgb clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1) srgb ${chF('r')} ${chF('g')} ${chF('b')}/1)`,
  }, pool);
  const lut3 = compileHelperFunction({
    fnName: '--gamut--fn-lut3',
    args: ['--gamut--lt-c0 <color>:transparent', '--gamut--lt-ev'],
    returnType: '<color>',
    steps: [
      { name: '--gamut--lt-cr0', expr: 'min(.9375,round(down,r,.0625))' },
      { name: '--gamut--lt-cg0', expr: 'min(.9375,round(down,g,.0625))' },
      { name: '--gamut--lt-cb0', expr: 'min(.9375,round(down,b,.0625))' },
      { name: '--gamut--lt-cfr', expr: '((r - var(--gamut--lt-cr0))*16)' },
      { name: '--gamut--lt-cfg', expr: '((g - var(--gamut--lt-cg0))*16)' },
      { name: '--gamut--lt-cfb', expr: '((b - var(--gamut--lt-cb0))*16)' },
      { name: '--gamut--lt-chi', expr: 'max(var(--gamut--lt-cfr),var(--gamut--lt-cfg),var(--gamut--lt-cfb))' },
      { name: '--gamut--lt-clo', expr: 'min(var(--gamut--lt-cfr),var(--gamut--lt-cfg),var(--gamut--lt-cfb))' },
      { name: '--gamut--lt-cmd', expr: '(var(--gamut--lt-cfr) + var(--gamut--lt-cfg) + var(--gamut--lt-cfb) - var(--gamut--lt-chi) - var(--gamut--lt-clo))' },
    ],
    result: 'color(from color-mix(in srgb,color-mix(in srgb,color(from color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0)) calc(var(--gamut--lt-cg0)) calc(var(--gamut--lt-cb0))/calc(1 - var(--gamut--lt-chi))) var(--gamut--lt-ev)),color(from color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + .0625*(1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfr)))) calc(var(--gamut--lt-cg0) + .0625*(1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfg)))) calc(var(--gamut--lt-cb0) + .0625*(1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfb))))/calc(var(--gamut--lt-chi) - var(--gamut--lt-cmd))) var(--gamut--lt-ev))),color-mix(in srgb,color(from color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + .0625*sign(var(--gamut--lt-cfr) - var(--gamut--lt-clo))) calc(var(--gamut--lt-cg0) + .0625*sign(var(--gamut--lt-cfg) - var(--gamut--lt-clo))) calc(var(--gamut--lt-cb0) + .0625*sign(var(--gamut--lt-cfb) - var(--gamut--lt-clo)))/calc(var(--gamut--lt-cmd) - var(--gamut--lt-clo))) var(--gamut--lt-ev)),color(from color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + .0625) calc(var(--gamut--lt-cg0) + .0625) calc(var(--gamut--lt-cb0) + .0625)/calc(var(--gamut--lt-clo))) var(--gamut--lt-ev)))) srgb calc(4*r) calc(4*g) calc(4*b)/1)',
  });
  const cine = compilePartFunction({
    name: 'lut-cine',
    args: ['--gamut-in'],
    steps: [
      { name: '--gamut--lt-cl', expr: '(.2126*r + .7152*g + .0722*b)' },
      { name: '--gamut--lt-cq', expr: '((1 - var(--gamut--lt-cl))*(1 - var(--gamut--lt-cl)))' },
      { name: '--gamut--lt-ev', expr: 'srgb calc(alpha*min(1,r*(.92 + var(--gamut--lt-cl)*(.32 - .02*var(--gamut--lt-cl))) + .05*var(--gamut--lt-cl)*var(--gamut--lt-cl))) calc(alpha*min(1,g*(1.02 + .04*var(--gamut--lt-cq)) + .03*var(--gamut--lt-cq))) calc(alpha*min(1,b*(1.16 + var(--gamut--lt-cl)*(.1*var(--gamut--lt-cl) - .44)) + .08*var(--gamut--lt-cq)))/1' },
    ],
    outExpr: '--gamut--fn-lut3(color(from var(--gamut-in) srgb clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1),var(--gamut--lt-ev))',
  }, pool);
  const kodak = compilePartFunction({
    name: 'lut-kodak',
    args: ['--gamut-in'],
    steps: [
      { name: '--gamut--lt-sr', expr: '(r*(.15 + .85*r*(3 - 2*r)))' },
      { name: '--gamut--lt-sg', expr: '(g*(.15 + .85*g*(3 - 2*g)))' },
      { name: '--gamut--lt-sb', expr: '(b*(.15 + .85*b*(3 - 2*b)))' },
      { name: '--gamut--lt-kl', expr: '(.299*r + .587*g + .114*b)' },
      { name: '--gamut--lt-ev', expr: 'srgb calc(alpha*clamp(0,.94*var(--gamut--lt-sr) + .08*var(--gamut--lt-sg) - .02*var(--gamut--lt-sb) + .04*var(--gamut--lt-kl)*(1 - var(--gamut--lt-kl)),1)) calc(alpha*clamp(0,.03*var(--gamut--lt-sr) + .96*var(--gamut--lt-sg) + .01*var(--gamut--lt-sb),1)) calc(alpha*clamp(0,-.04*var(--gamut--lt-sr) + .08*var(--gamut--lt-sg) + .92*var(--gamut--lt-sb) + .05*(1 - var(--gamut--lt-kl))*(1 - var(--gamut--lt-kl)),1))/1' },
    ],
    outExpr: '--gamut--fn-lut3(color(from var(--gamut-in) srgb clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1),var(--gamut--lt-ev))',
  }, pool);
  return { helpers: [lut3], byPart: [['lut-filmic', filmic], ['lut-cine', cine], ['lut-kodak', kodak]] };
}

// Native Chrome @function soft-proof: collapses 22 CPS helpers -> 8 functions, drops dead cmyk branch,
// unifies 2-step YN solver (py2), Lab gradient (pgl), and CMY update (pcm), and promotes every
// multi-read <color> (l, ka, sa, rt, n0, d0, ng0, ng2, kn, cn, cm) to evaluate-once typed params.
function nativeSoftProofFn(pool) {
  const PN = (n) => `--gamut--p${n}`;
  const V = (n) => `var(${PN(n)})`;
  const col = (src, R, G, B, al = '1') => `color(from ${src} srgb-linear ${R} ${G} ${B}/${al})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const lab = (src, L, A, B, al = '1') => `lab(from ${src} ${L} ${A} ${B}/${al})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mixL = (A, B) => `color-mix(in lab,${A},${B})`;
  const fmtP = (x, p = 3) => {
    if (Object.is(x, -0) || Math.abs(x) < 1e-10) return '0';
    let s = String(+x.toPrecision(p));
    if (s.includes('e')) s = x.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
    return s.replace(/^(-?)0\./, '$1.');
  };
  const polyExpr = (row, p = 3) => {
    const [a0, ac, am, ay, acm, acy, amy, acmy] = row;
    const t = (c, e) => (Math.abs(c) < 1e-9 ? '' : ` + ${fmtP(c, p)}*${e}`);
    return `${fmtP(a0, p)} + r*(${fmtP(ac, p)} + g*(${fmtP(acm, p)}${t(acmy, 'b')})${t(acy, 'b')}) + g*(${fmtP(am, p)}${t(amy, 'b')})${t(ay, 'b')}`.replace(/\+ -/g, '- ');
  };
  const matRow = (row) => row.map((k, i) => (Math.abs(k) < 1e-9 ? '' : `${fmtP(k, 3)}*${['r', 'g', 'b'][i]}`)).filter(Boolean).join(' + ').replace(/\+ -/g, '- ');
  const profDeclsFor = (P, p) => [
    [PN('yn'), P.C0.map((row, i) => `calc(${polyExpr(row, p)} + (2*alpha - 1)*(${polyExpr(P.D1[i], p)}))`).join(' ') + '/1'],
    [PN('mi'), P.Minv.map((row) => `calc(${matRow(row)})`).join(' ') + '/1'],
    [PN('pn'), fmtP(P.n, 3)],
    [PN('pt'), fmtP(P.tvi, 3)],
    [PN('pk'), fmtP(P.kScale, 3)],
    [PN('pb'), fmtP(P.bpLin, 2)],
    [PN('pr'), fmtP(P.paperLin[0] - 1, 3)],
    [PN('pg'), fmtP(P.paperLin[1] - 1, 3)],
    [PN('po'), fmtP(P.paperLin[2] - 1, 3)],
    [PN('kd'), fmtP(P.kMaxDiv, 3)],
    [PN('dt'), fmtP(P.tac, 3)],
  ];
  const profs = ['fogra39', 'uncoated', 'newsprint'];
  const byName = new Map();
  for (const id of profs) {
    for (const [name, expr] of profDeclsFor(PRESS_PROFILES[id], id === 'fogra39' ? 3 : 2)) {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push([id, expr]);
    }
  }
  const profDecls = [...byName.entries()].map(([name, entries]) => ({
    name,
    expr: selectIf('--gamut-press', entries, 'fogra39'),
  }));

  const tNg = 'calc(-1*r) calc(-1*g) calc(-1*b)/1';
  const tX2 = 'calc(2*r) calc(2*g) calc(2*b)/1';
  const tCl = 'clamp(0,r,.98) clamp(0,g,.98) clamp(0,b,.98)/1';
  const tS2 = 'calc(-2*r) calc(-2*g) calc(-2*b)/1';
  const tS1 = 'calc(-2.24*r) calc(-2.24*g) calc(-2.24*b)/1';
  const tDv = 'calc(r/alpha) calc(g/alpha) calc(b/alpha)/1';
  const tLn = 'calc(100 - l) calc(-1*a) calc(-1*b)/1';
  const tLs = 'calc(50 + (l - 50)*(l - 50)) calc(a*a) calc(b*b)/1';
  const tLu = 'calc(50 - (l - 50)*(l - 50)) calc(-1*a*a) calc(-1*b*b)/1';
  const tL4 = 'calc(50 + 4*(l - 50)) calc(4*a) calc(4*b)/1';
  const tLm = 'calc(50 + (l - 50)*(.8*alpha - .4)) calc(a*(.8*alpha - .4)) calc(b*(.8*alpha - .4))/1';
  const tL1 = 'calc(50 + .1*(l - 50)) calc(.1*a) calc(.1*b)/1';

  const divS = (A, sAl) => colT(mix(`color(from ${A} srgb-linear r g b/none)`, sAl), tDv);
  const kToAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(.5 + .5*r))`;
  const kToSAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(max(.045,1 - ${V('pk')}*r)))`;
  const evalYNSingle = (cmy, kAl) => colT(mix(`color(from ${cmy} srgb-linear r g b/none)`, kAl), V('yn'));
  const evalLab = (cmy, kAl) => lab(colT(evalYNSingle(cmy, kAl), V('p2')), 'l', 'a', 'b');
  const mulLabHalf = (A, B, nB = labT(B, tLn)) => mixL(labT(mixL(A, B), tLs), labT(mixL(A, nB), tLu));
  const mulLabK2 = (A, kAl) => labT(mixL(lab(A, 'l', 'a', 'b', 'none'), kAl), tLm);

  // 1. Unified 2-step YN solver (replaces y0, yk, yc, sa2, sb1, sb2, sy1, sy2!)
  const ynStep = (src, stTpl) => colT(colT(mix(src, colT(divS(colT(mix(evalYNSingle(src, V('ka')), V('ny')), V('mi')), V('sa')), stTpl)), tX2), V('cl'));
  const fnPy2 = compileHelperFunction({
    fnName: PN('y2'),
    args: [`${PN('x')} <color>: transparent`, `${PN('ka')} <color>: transparent`, `${PN('sa')} <color>: transparent`, `${PN('st')}: ${tS2}`, `${PN('cl')}: r g b/1`],
    steps: [{ name: PN('x1'), param: true, syntax: '<color>', expr: ynStep(V('x'), V('st')) }],
    result: ynStep(V('x1'), tS2),
    returnType: '<color>',
  });

  // 2. Shared Lab gradient g = Q*d (replaces duplicated g0 in b1b & g2 in b2m!)
  const fnPgl = compileHelperFunction({
    fnName: PN('gl'),
    args: [`${PN('d')} <color>: transparent`],
    result: mixL(labT(mulLabHalf(V('d'), V('q1c'), V('n1')), tL4), mulLabK2(lab(V('d'), '50', 'b', 'a'), V('wa'))),
    returnType: '<color>',
  });

  // 3. Step length solver
  const fnPst = compileHelperFunction({
    fnName: PN('st'),
    args: [`${PN('a')} <color>: transparent`, `${PN('g')} <color>: transparent`, `${PN('ng')} <color>: transparent`, PN('om')],
    steps: [
      { name: PN('nm'), param: true, syntax: '<color>', expr: lab(mulLabHalf(V('a'), V('g'), V('ng')), '50', 'calc(2*((l - 50) + a + b))', '0') },
      { name: PN('dn'), param: true, syntax: '<color>', expr: mixL(lab(mulLabHalf(labT(V('a'), tLs), V('q1c'), V('n1')), '50', '0', 'calc(4*((l - 50) + a + b))'), mulLabK2(lab(V('a'), '50', '0', 'calc(2*a*b)'), V('wa'))) },
    ],
    result: lab(mixL(V('nm'), V('dn')), '50', '0', '0', `clamp(.05,.5 + ${V('om')}*clamp(-.45,.22*a/max(.000121,b + .000121),.45),.95)`),
    returnType: '<color>',
  });

  // 4. Shared 3-channel CMY secant update (replaces b1c & b2b duplicates!)
  const fnPcm = compileHelperFunction({
    fnName: PN('cm'),
    args: [
      `${PN('x')} <color>: transparent`,
      `${PN('g')} <color>: transparent`,
      `${PN('ng')} <color>: transparent`,
      `${PN('d1c')} <color>: transparent`,
      `${PN('d1m')} <color>: transparent`,
      `${PN('d1y')} <color>: transparent`,
    ],
    steps: [
      { name: PN('s0'), expr: col(`${PN('st')}(${V('d1c')},${V('g')},${V('ng')},.78)`, 'calc(4*(alpha - .5))', '0', '0') },
      { name: PN('s1'), expr: col(`${PN('st')}(${V('d1m')},${V('g')},${V('ng')},.78)`, '0', 'calc(4*(alpha - .5))', '0') },
      { name: PN('s2'), expr: col(`${PN('st')}(${V('d1y')},${V('g')},${V('ng')},.78)`, '0', '0', 'calc(2*(alpha - .5))') },
    ],
    result: col(mix(V('x'), mix(mix(V('s0'), V('s1')), V('s2'))), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)'),
    returnType: '<color>',
  });

  // 5. Block 2 + TAC enforcement + paper reconstruction (replaces b2a, b2m, b2b, fn1, fn3!)
  const tvTpl = ['r', 'g', 'b'].map((ch) => `clamp(0,(1 + ${V('pt')} - sqrt(1 + ${V('pt')}*(2 + ${V('pt')} - 4*${ch})))/(2*${V('pt')}),1)`).join(' ') + '/1';
  const efTpl = ['r', 'g', 'b'].map((ch) => `calc(${ch}*(1 + ${V('pt')} - ${V('pt')}*${ch}))`).join(' ') + '/1';
  const paTpl = [['r', 'pr'], ['g', 'pg'], ['b', 'po']].map(([ch, k]) => `calc(${ch}*(1 + var(--gamut-paper-sim,0)*${V(k)}))`).join(' ') + '/1';
  const fnPb2 = compileHelperFunction({
    fnName: PN('b2'),
    args: [
      `${PN('x')} <color>: transparent`,
      `${PN('k')} <color>: transparent`,
      `${PN('d1c')} <color>: transparent`,
      `${PN('d1m')} <color>: transparent`,
      `${PN('d1y')} <color>: transparent`,
    ],
    steps: [
      { name: PN('ka'), param: true, syntax: '<color>', expr: kToAl(V('k')) },
      { name: PN('d2'), param: true, syntax: '<color>', expr: labT(mixL(evalLab(V('x'), V('ka')), V('nl')), tL1) },
      { name: PN('g2'), param: true, syntax: '<color>', expr: `${PN('gl')}(${V('d2')})` },
      { name: PN('ng2'), param: true, syntax: '<color>', expr: labT(V('g2'), tLn) },
      { name: PN('cn'), param: true, syntax: '<color>', expr: colT(`${PN('cm')}(${V('x')},${V('g2')},${V('ng2')},${V('d1c')},${V('d1m')},${V('d1y')})`, tvTpl) },
      { name: PN('kn'), param: true, syntax: '<color>', expr: colT(V('k'), tvTpl) },
      { name: PN('cmf'), param: true, syntax: '<color>', expr: col(mix(`color(from ${V('cn')} srgb-linear r g b/none)`, `color(from ${V('kn')} srgb-linear none none none/clamp(0,(${V('tc')} - r)/4,1))`), 'calc(r*min(1,4*alpha/max(1e-6,r + g + b)))', 'calc(g*min(1,4*alpha/max(1e-6,r + g + b)))', 'calc(b*min(1,4*alpha/max(1e-6,r + g + b)))') },
    ],
    result: colT(colT(evalYNSingle(colT(V('cmf'), efTpl), V('ka')), V('p2')), paTpl),
    returnType: '<color>',
  });

  // 6. K-bracket + YN warm start + Block 1 (replaces sk0, sy1, sy2, b1a, b1b, b1c!)
  const sB1Al = `color(from ${V('B')} srgb-linear none none none/calc(.2125*r/(1 - .85*r)))`;
  const lnDx = col(mix(V('xa'), colT(V('xb'), tNg)), 'calc(-1*log(max(1e-4,2*r)))', 'calc(-1*log(max(1e-4,2*g)))', 'calc(-1*log(max(1e-4,2*b)))');
  const lnSMin = mix(col(V('xa'), 'log(max(1e-8,r - 1))', 'log(max(1e-8,g - 1))', 'log(max(1e-8,b - 1))'), V('rt'));
  const lnSMax = mix(col(V('xa'), 'log(max(1e-8,r))', 'log(max(1e-8,g))', 'log(max(1e-8,b))'), V('rt'));
  const rPack = col(mix(col(lnSMin, 'exp(2*max(r,g,b))', '0', '0'), col(lnSMax, '0', 'exp(2*min(r,g,b))', '0')), 'r', 'g', 'b', 'none');
  const ekBounds = col(mix(rPack, sB1Al), 'clamp(0,1.1765*(1 - 1/(1 + 8*r*alpha)),1)', 'clamp(0,1.1765*(1 - 1/(1 + 8*g*alpha)),1)', '0');
  const gcrEff = `clamp(0,var(--gamut-gcr,.5) + max(0,3 - ${V('tc')})*.45 + .35*r,1)`;
  const fnPb1 = compileHelperFunction({
    fnName: PN('b1'),
    args: [`${PN('xa')} <color>: transparent`, `${PN('xb')} <color>: transparent`],
    steps: [
      { name: PN('rt'), param: true, syntax: '<color>', expr: lnDx },
      { name: PN('k0'), param: true, syntax: '<color>', expr: col(ekBounds, `clamp(0,min(g,r) + (.04 + .9*${gcrEff})*max(0,g - r),1)`, '0', '0') },
      { name: PN('ka'), param: true, syntax: '<color>', expr: kToAl(V('k0')) },
      { name: PN('sa'), param: true, syntax: '<color>', expr: kToSAl(V('k0')) },
      { name: PN('tla'), param: true, syntax: '<color>', expr: `color(from ${mix(col(V('k0'), 'calc(1.7*r/(1 - .85*r))', '0', '0'), col(V('B'), '0', 'calc(1.7*r/(1 - .85*r))', '0'))} srgb-linear none none none/clamp(0,.5*r/max(1e-4,g),1))` },
      { name: PN('y0'), param: true, syntax: '<color>', expr: colT(colT(mix(V('xa'), col(mix(col(mix(V('xb'), colT(V('xa'), tNg)), 'r', 'g', 'b', 'none'), V('tla')), 'calc(4*r*alpha)', 'calc(4*g*alpha)', 'calc(4*b*alpha)')), tX2), tCl) },
      { name: PN('x'), param: true, syntax: '<color>', expr: `${PN('y2')}(${V('y0')},${V('ka')},${V('sa')},${tS1},${tCl})` },
      { name: PN('l0'), param: true, syntax: '<color>', expr: evalLab(V('x'), V('ka')) },
      { name: PN('n0'), param: true, syntax: '<color>', expr: labT(V('l0'), tLn) },
      { name: PN('d0'), param: true, syntax: '<color>', expr: labT(mixL(V('l0'), V('nl')), tL1) },
      { name: PN('g0'), param: true, syntax: '<color>', expr: `${PN('gl')}(${V('d0')})` },
      { name: PN('ng0'), param: true, syntax: '<color>', expr: labT(V('g0'), tLn) },
      { name: PN('d1c'), param: true, syntax: '<color>', expr: labT(mixL(evalLab(col(V('x'), 'calc(r - .22)', 'g', 'b'), V('ka')), V('n0')), tL1) },
      { name: PN('d1m'), param: true, syntax: '<color>', expr: labT(mixL(evalLab(col(V('x'), 'r', 'calc(g - .22)', 'b'), V('ka')), V('n0')), tL1) },
      { name: PN('d1y'), param: true, syntax: '<color>', expr: labT(mixL(evalLab(col(V('x'), 'r', 'g', 'calc(b - .22)'), V('ka')), V('n0')), tL1) },
      { name: PN('ak'), param: true, syntax: '<color>', expr: labT(mixL(evalLab(V('x'), `color(from ${V('k0')} srgb-linear none none none/calc(.39 + .5*r))`), V('n0')), tL1) },
      { name: PN('sk'), param: true, syntax: '<color>', expr: col(`${PN('st')}(${V('ak')},${V('g0')},${V('ng0')},1)`, 'calc(alpha - .5)', '0', '0') },
    ],
    result: `${PN('b2')}(${PN('cm')}(${V('x')},${V('g0')},${V('ng0')},${V('d1c')},${V('d1m')},${V('d1y')}),${col(mix(V('k0'), V('sk')), 'clamp(0,2*r,1)', '0', '0')},${V('d1c')},${V('d1m')},${V('d1y')})`,
    returnType: '<color>',
  });

  // 7. Metric W1 + xA/xB bracket runner (replaces rn1, rn2, sa2, sb1, sb2!)
  const wtB = lab(lab(V('l'), 'calc(.5*max(1e-6,hypot(a + 1e-6,b)))', 'calc(a + 1e-6)', 'b'), 'l', 'calc(a/(2*l))', 'calc(b/(2*l))');
  const wtD = lab(lab(wtB, 'calc(100/(1 + 7*max(0,1 - .087*a + .996*b)))', 'calc(2*l)', 'a', 'calc(.5 + .4*b)'), 'calc(50 - 18.8*(.01*l)*(.01*l)/(1 + 56900/(max(1,a)*max(1,a)*max(1,a))))', 'a', 'b', 'alpha');
  const rtE = '(.1*(l - 50))', shE = '(2.5*(alpha - .5))', sC = '(1 + .02925*a)', sH = '(1 + .00975*a)', cRt = `(1 - .14*${rtE}*${rtE})`;
  const w1aE = `(b/${sC} - .5*${rtE}*${shE}/${sH})`, w1bE = `(${shE}/${sC} + .5*${rtE}*b/${sH})`;
  const w2aE = `(-1*${cRt}*${shE}/${sH})`, w2bE = `(${cRt}*b/${sH})`;
  const fnPrn = compileHelperFunction({
    fnName: PN('rn'),
    args: [`${PN('y')} <color>: transparent`, `${PN('l')} <color>: transparent`],
    steps: [
      { name: PN('wd'), param: true, syntax: '<color>', expr: wtD },
      { name: PN('W1'), param: true, syntax: '<color>', expr: mixL(lab(V('l'), 'calc(50 + 2/((1 + .015*abs(l - 50))*(1 + .015*abs(l - 50))))', '0', '0', 'none'), lab(V('wd'), '50', `calc(2*(${w1aE}*${w1aE} + ${w2aE}*${w2aE}))`, `calc(2*(${w1bE}*${w1bE} + ${w2bE}*${w2bE}))`, `clamp(0,.5 + 2.5*(${w1aE}*${w1bE} + ${w2aE}*${w2bE}),1)`)) },
      { name: PN('q1c'), param: true, syntax: '<color>', expr: lab(V('W1'), 'l', 'a', 'b') },
      { name: PN('n1'), param: true, syntax: '<color>', expr: labT(V('W1'), tLn) },
      { name: PN('wa'), param: true, syntax: '<color>', expr: `lab(from ${V('W1')} none none none/alpha)` },
      { name: PN('ny'), param: true, syntax: '<color>', expr: colT(V('y'), tNg) },
      { name: PN('nl'), param: true, syntax: '<color>', expr: labT(V('l'), tLn) },
      { name: PN('B'), param: true, syntax: '<color>', expr: col(V('y'), 'clamp(.08,1 - max(r,g,b),.88)', '0', '0') },
      { name: PN('kab'), param: true, syntax: '<color>', expr: kToAl(V('B')) },
      { name: PN('sab'), param: true, syntax: '<color>', expr: kToSAl(V('B')) },
      { name: PN('a0'), param: true, syntax: '<color>', expr: colT(col(V('y'), 'calc(r - 1)', 'calc(g - 1)', 'calc(b - 1)'), V('mi')) },
      { name: PN('b0'), param: true, syntax: '<color>', expr: divS(colT(colT(mix(V('y'), col(colT(V('B'), 'r r r/1'), `calc(${V('kd')}*r - 1)`, `calc(${V('kd')}*g - 1)`, `calc(${V('kd')}*b - 1)`)), tX2), V('mi')), V('sab')) },
    ],
    result: `${PN('b1')}(${PN('y2')}(${V('a0')},color(srgb-linear none none none/.5),color(srgb-linear none none none/1)),${PN('y2')}(${V('b0')},${V('kab')},${V('sab')}))`,
    returnType: '<color>',
  });

  // 8. Entry point (inlines pcore!)
  const bpTpl = ['r', 'g', 'b'].map((ch) => `calc(${ch} + var(--gamut-bpc,0)*${V('pb')}*(1 - ${ch}))`).join(' ') + '/1';
  const ivTpl = ['r', 'g', 'b'].map((ch) => `pow(clamp(0,${ch},1),1/${V('pn')})`).join(' ') + '/1';
  const softProofFn = compilePartFunction({
    name: 'soft-proof',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-paper-sim none', '--gamut-press: fogra39'],
    steps: [
      ...profDecls,
      { name: PN('p2'), expr: ['r', 'g', 'b'].map((ch) => `pow(max(0,${ch}),${V('pn')})`).join(' ') + '/1' },
      { name: PN('tc'), expr: `clamp(.5,var(--gamut-tac,${V('dt')}),4)` },
      { name: PN('i'), expr: colT('var(--gamut-in,#808080)', bpTpl) },
    ],
    fnResult: `${PN('rn')}(${colT(V('i'), ivTpl)},${lab(V('i'), 'l', 'a', 'b')})`,
  }, pool);
  return { helpers: [fnPy2, fnPgl, fnPst, fnPcm, fnPb2, fnPb1, fnPrn], fn: softProofFn };
}

// Native Chrome @function ciede2000-fit: collapses 15 -> 7 fns (merges st0/1/2/l -> 1 cst, merges
// ls/ls2/fin -> 1 cls, merges run/rho/k0 -> 1 ck0) + typed <color> evaluate-once params on all hot locals!
function nativeCiede2000FitFn(pool) {
  const P = (n) => `--gamut--c${n}`;
  const V = (n) => `var(${P(n)})`;
  const lab = (src, tpl) => `lab(from ${src} ${tpl})`;
  const lch = (src, tpl) => `lch(from ${src} ${tpl})`;
  const mix = (A, B) => `color-mix(in lab,${A},${B})`;
  const gt = `var(${GMA_TARGET_PROP})`;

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
  const stExpr = (alpha, h) => `none none none/calc(.5 + ${fmtN(alpha, 4)}*clamp(-.5,${fmtN(10 * h, 4)}*(a + b)/max(1e-12,l*b),.5))`;

  const tNg = 'calc(100 - l) calc(-1*a) calc(-1*b)/1';
  const tP2 = 'l calc(2000*alpha*a + .05) calc(1000*b)/1';
  const tSa = `none calc(${sqE}) none/1`;
  const tSb = `none none calc(${sqE})/1`;
  const tSh = `calc(50 + 50*sin(${dh2})/${shC}) calc(.001*c) 0/calc(1 - sin(pi/3*${exH})*${rcH})`;
  const tGl = `clamp(0,50 + .25*((l - a)/(${slL}*${slL}))*(1 - (l - a)*.0075*${qL}*(20 + ${q20})/(${slL}*${q20}*${sqL})),100) none none/1`;
  const tWl = `clamp(0,50 + .25*(l - a)/${slL},100) none none/1`;
  const tGu = `clamp(0,50 + .25*${gC2},100) calc(${uA}) none/1`;
  const tRt = 'none calc(.5*alpha*(a*cos(pi/45*l) - b*sin(pi/45*l))) calc(.25*(a*sin(pi/45*l) + b*cos(pi/45*l)))/1';
  const tWch = `none calc(.25*(${yC} - ${hRt}*${yH})) calc(.25*sqrt(max(1e-6,1 - ${hRt}*${hRt}))*${yH})/1`;
  const tAa = 'clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1';

  const fnGr = compileHelperFunction({
    fnName: P('gr'),
    args: [P('e')],
    steps: [
      { name: P('p2v'), expr: lab(mix(lab(V('e'), 'l a b/none'), V('sg')), tP2) },
      { name: P('mh'), expr: `color-mix(in lch,${lch(`color-mix(in lch shorter hue,${V('p2v')},${V('pn')})`, 'none c h/1')},${V('ha')})` },
    ],
    result: mix(
      lab(mix(lab(V('e'), 'l none none/1'), V('sl1')), tGl),
      lab(mix(mix(
        lab(mix(lab(mix(lch(V('mh'), V('sh')), V('ca')), tGu), lab(lch(V('mh'), `50 calc(100/${shC}) 90/1`), 'none none b/1')), 'none calc(4*(l - 50)) calc(.01*a*b)/none'),
        lab(lch(V('p2v'), 'calc(.25*h) 0 0/1'), 'l none none/none'),
      ), V('sg')), tRt),
    ),
    returnType: '<color>',
  });

  const coordExpr = (tag, rhoV, chMask) => {
    const du = V(`d${tag}`);
    const numA = lab(mix(V('ngg'), lab(mix(du, V('gg')), `none none calc(4*${sqE})/1`)), 'none calc(a - b) none/1');
    const denB = lab(du, tSb);
    return `color(from ${lab(mix(mix(numA, denB), rhoV), V('u'))} ${gt} ${chMask}/1)`;
  };
  const fnSt = compileHelperFunction({
    fnName: P('st'),
    args: [P('e'), `${P('gg')} <color>: transparent`, P('u'), `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, P('db')],
    steps: [
      { name: P('ngg'), expr: lab(V('gg'), tSa) },
    ],
    result: `color(from color-mix(in ${gt},${V('e')},color-mix(in ${gt},${coordExpr('r', V('rr'), 'alpha none none')},color-mix(in ${gt},${coordExpr('g', V('rg'), 'none alpha none')},${coordExpr('b', V('rb'), 'none none alpha')}))) ${gt} ${tAa})`,
    returnType: '<color>',
  });

  const ewExpr = (eV) => mix(
    lab(mix(lab(eV, 'l none none/1'), V('sl1')), tWl),
    lab(mix(lch(`color-mix(in lch,${lch(`color-mix(in lch shorter hue,${lab(mix(lab(eV, 'l a b/none'), V('sg')), tP2)},${V('pn')})`, 'none c h/1')},${V('ha')})`, V('sh')), V('ca')), tWch),
  );
  const lsRes = `color(from color-mix(in ${gt},color(from ${V('e')} ${gt} calc(.25*r) calc(.25*g) calc(.25*b)/1),color(from color-mix(in ${gt},color(from color-mix(in ${gt},${V('tr')},color(from ${V('e')} ${gt} calc(1 - r) calc(1 - g) calc(1 - b)/1)) ${gt} r g b/none),color(from ${lab(mix(mix(lab(V('w0'), `calc(.01*${sqE}) none none/1`), lab(V('wt'), `none calc(.01*${sqE}) none/1`)), lab(mix(V('wt'), lab(V('w0'), tNg)), `none none calc(.01*${sqE})/1`)), 'none none none/calc(.5 + .25*clamp(0,.5 + (l - a)/max(1e-12,8*b),2))')} ${gt} none none none/alpha)) ${gt} calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1)) ${gt} clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1)`;
  const fnLs = compileHelperFunction({
    fnName: P('ls'),
    args: [P('e'), `${P('tr')} <color>: transparent`],
    steps: [
      { name: P('w0'), param: true, syntax: '<color>', expr: ewExpr(V('e')) },
      { name: P('wt'), param: true, syntax: '<color>', expr: ewExpr(V('tr')) },
    ],
    result: `color(from color-mix(in srgb-linear,color(from ${lsRes} srgb-linear r g b/none),color(from var(--gamut-in) srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`,
    returnType: '<color>',
  });

  const fnK3 = compileHelperFunction({
    fnName: P('k3'),
    args: [`${P('e')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, P('db')],
    result: `${P('ls')}(${V('e')},${P('st')}(${V('e')},${P('gr')}(${V('e')}),${stExpr(1.0, 0.015)},${V('dr')},${V('dg')},${V('db')}))`,
    returnType: '<color>',
  });
  const fnK2 = compileHelperFunction({
    fnName: P('k2'),
    args: [`${P('e2')} <color>: transparent`],
    steps: [
      { name: P('nu2'), expr: lab(V('e2'), tNg) },
      { name: P('dr'), param: true, syntax: '<color>', expr: mix(lab(`color(from ${V('e2')} ${gt} calc(r + .015) g b/1)`, 'l a b/1'), lab(V('e2'), tNg)) },
      { name: P('dg'), param: true, syntax: '<color>', expr: mix(lab(`color(from ${V('e2')} ${gt} r calc(g + .015) b/1)`, 'l a b/1'), lab(V('e2'), tNg)) },
      { name: P('db'), param: true, expr: mix(lab(`color(from ${V('e2')} ${gt} r g calc(b + .015)/1)`, 'l a b/1'), V('nu2')) },
    ],
    result: `${P('k3')}(${P('st')}(${V('e2')},${P('gr')}(${V('e2')}),${stExpr(0.5, 0.015)},${V('dr')},${V('dg')},${V('db')}),${V('dr')},${V('dg')},${V('db')})`,
    returnType: '<color>',
  });
  const fnK1 = compileHelperFunction({
    fnName: P('k1'),
    args: [`${P('e')} <color>: transparent`, `${P('dr')} <color>: transparent`, `${P('dg')} <color>: transparent`, `${P('db')} <color>: transparent`],
    result: `${P('k2')}(${P('st')}(${V('e')},${P('gr')}(${V('e')}),${stExpr(0.85, 0.08)},${V('dr')},${V('dg')},${V('db')}))`,
    returnType: '<color>',
  });

  const sL1q = '(l - 50)';
  const sSL1 = `(1 + .015*${sL1q}*${sL1q}/hypot(4.4721,${sL1q}))`;
  const tQq = 'clamp(0,50 + .01*a*a,100) calc(.02*a*b) calc(.01*b*b)/1';
  const rhoFnExpr = (tag, outTpl) => {
    const du = V(`dr${tag}`), Q = V(`qr${tag}`);
    const sqA = lab(du, tSa);
    const lPart = lab(mix(lab(du, 'none none calc((l - 50)*(l - 50))/1'), V('all')), 'none none calc(a*b)/1');
    const chPart = lab(mix(lab(mix(Q, V('a0')), tSa), lab(mix(Q, V('na0')), tSb)), 'none none calc(100*(a - b))/1');
    const denB = lab(mix(lPart, chPart), 'none none calc(2*b)/1');
    return lab(mix(sqA, denB), outTpl);
  };
  const fnK0 = compileHelperFunction({
    fnName: P('k0'),
    args: [`${P('p1')} <color>: transparent`],
    steps: [
      { name: P('sg'), param: true, expr: lab(V('p1'), 'none none none/alpha') },
      { name: P('pn'), param: true, expr: lab(V('p1'), 'l a b/1') },
      { name: P('sl1'), param: true, expr: lab(V('p1'), 'none l none/1') },
      { name: P('ha'), param: true, expr: lch(V('p1'), 'calc(.25*h) none none/1') },
      { name: P('ca'), param: true, expr: lab(V('p1'), 'none none calc(.001*hypot(a,b))/none') },
      { name: P('all'), param: true, expr: lab(V('p1'), `none calc(1/(${sSL1}*${sSL1})) none/1`) },
      { name: P('e0'), param: true, syntax: '<color>', expr: `color(from var(--gamut-in) ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)` },
      { name: P('pm'), param: true, expr: lab(mix(lab(mix(lab('var(--gamut-in)', 'l a b/1'), lab(V('e0'), 'l a b/1')), 'l a b/none'), V('sg')), 'l calc(2000*alpha*a + .05) calc(1000*b)/alpha') },
      { name: P('a0'), param: true, syntax: '<color>', expr: lab(mix(lab(lch(V('pm'), `calc(100/(1 + 4.5e-5*c)) calc(100/${shC}) calc(2*h)/calc(1 - sin(pi/3*${exH})*${rcH})`), `calc(50 + ${mQP} + ${mU}) calc(${mV}) calc(${mQP} - ${mU})/none`), V('sg')), 'calc(50 + 4*alpha*alpha*(l - 50)) calc(2*alpha*a) b/1') },
      { name: P('na0'), param: true, expr: lab(V('a0'), tNg) },
      { name: P('drr'), param: true, syntax: '<color>', expr: mix(lab(`color(from ${V('e0')} ${gt} calc(r + .08) g b/1)`, 'l a b/1'), lab(V('e0'), tNg)) },
      { name: P('drg'), param: true, syntax: '<color>', expr: mix(lab(`color(from ${V('e0')} ${gt} r calc(g + .08) b/1)`, 'l a b/1'), lab(V('e0'), tNg)) },
      { name: P('drb'), param: true, syntax: '<color>', expr: mix(lab(`color(from ${V('e0')} ${gt} r g calc(b + .08)/1)`, 'l a b/1'), lab(V('e0'), tNg)) },
      { name: P('qrr'), param: true, expr: lab(V('drr'), tQq) },
      { name: P('qrg'), param: true, expr: lab(V('drg'), tQq) },
      { name: P('qrb'), param: true, expr: lab(V('drb'), tQq) },
      { name: P('m1'), param: true, syntax: '<color>', expr: mix(rhoFnExpr('r', 'clamp(0,10*b/max(1e-12,a),100) none none/1'), mix(rhoFnExpr('g', 'none clamp(0,10*b/max(1e-12,a),100) none/1'), rhoFnExpr('b', 'none none clamp(0,10*b/max(1e-12,a),100)/1'))) },
      { name: P('rr'), expr: lab(V('m1'), 'l none none/1') },
      { name: P('rg'), expr: lab(V('m1'), 'a none none/1') },
      { name: P('rb'), expr: lab(V('m1'), 'b none none/1') },
    ],
    result: `${P('k1')}(${P('st')}(${V('e0')},${P('gr')}(${V('e0')}),${stExpr(0.55, 0.08)},${V('drr')},${V('drg')},${V('drb')}),${V('drr')},${V('drg')},${V('drb')})`,
    returnType: '<color>',
  });

  const lab1N = lab('var(--gamut-in)', 'l a b/none');
  const sg0Raw = lab(lab1N, 'none none none/calc(.5 + .25*(1 - 1/sqrt(1 + pow(25/max(.001,hypot(a,b)),7))))');
  const p1Expr = lab(mix(lab1N, sg0Raw), 'l calc(2000*alpha*a + .05) calc(1000*b)/alpha');
  const entryFn = compilePartFunction({
    name: 'ciede2000-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    steps: [
      { name: GMA_TARGET_PROP, expr: selectIf('--gamut-target', [['srgb', 'srgb'], ['display-p3', 'display-p3'], ['a98-rgb', 'a98-rgb'], ['rec2020', 'rec2020'], ['prophoto-rgb', 'prophoto-rgb']], 'srgb') },
      { name: P('sh'), expr: tSh },
    ],
    fnResult: `${P('k0')}(${p1Expr})`,
  }, pool);
  return { helpers: [fnGr, fnSt, fnLs, fnK3, fnK2, fnK1, fnK0], fn: entryFn };
}

// Native Chrome @function cam16-fit: collapses 14 -> 8 fns (unifies s0c/s1c/s2b -> 1 uc-st,
// merges s0t+ls -> uc-ls, merges fin -> s2, merges s0 -> run) + typed <color> params on w0, nw, n0..2, vs, nv!
function nativeCam16FitFn(pool) {
  const P = (n) => `--gamut--uc-${n}`;
  const V = (n) => `var(${P(n)})`;
  const space = 'xyz-d65';
  const colT = (src, tpl) => `color(from ${src} ${space} ${tpl})`;
  const mix = (A, B) => `color-mix(in ${space},${A},${B})`;
  const gt = `var(${GMA_TARGET_PROP})`;

  const spec = hwCam16FitSpec();
  const pickTpl = (k) => spec.steps.find((s) => s.name === P(k)).expr;
  const tM16 = pickTpl('m16'), tAd = pickTpl('ad'), tU1 = pickTpl('u1'), tU2a = pickTpl('u2a'), tU2b = pickTpl('u2b');
  const tSx = 'calc(x*x + y*y + z*z) none none/1';
  const tSy = 'none calc(x*x + y*y + z*z) none/1';
  const tSz = 'none none calc(x*x + y*y + z*z)/1';
  const tNg = 'calc(-1*x) calc(-1*y) calc(-1*z)/1';
  const projExpr = '((.5*y - 2*x)/max(1e-12,z) + .5)';
  const tU0 = `none none none/calc(.5 + clamp(-.5,.135*${projExpr},.5))`;
  const tU2 = `none none none/calc(.5 + clamp(-.5,${fmtN(0.135 * (1.0 / 0.95), 5)}*${projExpr},.5))`;
  const tAl = `none none none/calc(.5 + .25*clamp(0,${projExpr},2))`;
  const tSf = `calc(${fmtN(0.135 / (0.002 * 0.95), 5)}*x) calc(${fmtN(0.135 / (0.002 * 0.95), 5)}*y) calc(${fmtN(0.135 / (0.002 * 0.95), 5)}*z)/1`;
  const projNeg = (A, B, nB, nA, t) => colT(mix(colT(mix(A, B), tSx), mix(nB, nA)), t);

  const fnF = compileHelperFunction({
    fnName: P('f'),
    args: [P('e')],
    result: colT(colT(colT(colT(colT(V('e'), tM16), tAd), tU1), tU2a), tU2b),
    returnType: null,
  });

  // Unified 3-axis projection step (replaces s0c, s1c, s2b; keeps squared norms untyped for float32 FD precision!)
  const fnSt = compileHelperFunction({
    fnName: P('st'),
    args: [P('e'), `${P('f0')} <color>: transparent`, `${P('d0')} <color>: transparent`, `${P('d1')} <color>: transparent`, `${P('d2')} <color>: transparent`, `${P('u')}: ${tU0}`],
    steps: [
      { name: P('w0'), expr: mix(V('f0'), V('ut')) },
      { name: P('nw'), expr: colT(V('w0'), tSy) },
      { name: P('n0'), expr: colT(V('d0'), tSz) },
      { name: P('n1'), expr: colT(V('d1'), tSz) },
      { name: P('n2'), expr: colT(V('d2'), tSz) },
    ],
    result: `color(from color-mix(in ${gt},${V('e')},color-mix(in ${gt},color(from ${projNeg(V('d0'), V('w0'), V('nw'), V('n0'), V('u'))} ${gt} alpha none none/1),color-mix(in ${gt},color(from ${projNeg(V('d1'), V('w0'), V('nw'), V('n1'), V('u'))} ${gt} none alpha none/1),color(from ${projNeg(V('d2'), V('w0'), V('nw'), V('n2'), V('u'))} ${gt} none none alpha/1)))) ${gt} clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1)`,
    returnType: '<color>',
  });

  // Merged s0t + ls (keeps ft/w0/vs/nw/nv untyped for exact float32 FD precision matching class!)
  const fnLs = compileHelperFunction({
    fnName: P('ls'),
    args: [P('e'), `${P('tr')} <color>: transparent`, `${P('f0')} <color>: transparent`],
    steps: [
      { name: P('ft'), param: true, syntax: '<color>', expr: `${P('f')}(${V('tr')})` },
      { name: P('w0'), expr: mix(V('f0'), V('ut')) },
      { name: P('nf'), expr: colT(V('f0'), tNg) },
      { name: P('vs'), expr: mix(V('ft'), V('nf')) },
      { name: P('nw'), expr: colT(V('w0'), tSy) },
      { name: P('nv'), expr: colT(V('vs'), tSz) },
    ],
    result: `color(from color-mix(in ${gt},color(from ${V('e')} ${gt} calc(.25*r) calc(.25*g) calc(.25*b)/1),color(from color-mix(in ${gt},color(from color-mix(in ${gt},${V('tr')},color(from ${V('e')} ${gt} calc(1 - r) calc(1 - g) calc(1 - b)/1)) ${gt} r g b/none),color(from ${projNeg(V('vs'), V('w0'), V('nw'), V('nv'), tAl)} ${gt} none none none/alpha)) ${gt} calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1)) ${gt} clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1)`,
    returnType: '<color>',
  });

  // Step 2 (frozen-J1 noLS + final alpha re-attach — matches Track 10's 11-eval schedule!)
  const fnS2 = compileHelperFunction({
    fnName: P('s2'),
    args: [`${P('e')} <color>: transparent`, `${P('d0')} <color>: transparent`, `${P('d1')} <color>: transparent`, `${P('d2')} <color>: transparent`],
    steps: [{ name: P('f0'), param: true, syntax: '<color>', expr: `${P('f')}(${V('e')})` }],
    result: `color(from color-mix(in srgb-linear,color(from ${P('st')}(${V('e')},${V('f0')},${V('d0')},${V('d1')},${V('d2')},${tU2}) srgb-linear r g b/none),color(from var(--gamut-in) srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))`,
    returnType: '<color>',
  });

  // Step 1b (merges s1b + s1c!)
  const fnS1b = compileHelperFunction({
    fnName: P('s1b'),
    args: [`${P('e')} <color>: transparent`, `${P('f0')} <color>: transparent`],
    steps: [
      { name: P('nf'), param: true, syntax: '<color>', expr: colT(V('f0'), tNg) },
      { name: P('d0'), param: true, syntax: '<color>', expr: `color(from ${mix(`${P('f')}(color(from ${V('e')} ${gt} calc(r + .002) g b/1))`, V('nf'))} ${space} ${tSf})` },
      { name: P('d1'), param: true, syntax: '<color>', expr: `color(from ${mix(`${P('f')}(color(from ${V('e')} ${gt} r calc(g + .002) b/1))`, V('nf'))} ${space} ${tSf})` },
      { name: P('d2'), param: true, syntax: '<color>', expr: `color(from ${mix(`${P('f')}(color(from ${V('e')} ${gt} r g calc(b + .002)/1))`, V('nf'))} ${space} ${tSf})` },
    ],
    result: `${P('s2')}(${P('st')}(${V('e')},${V('f0')},${V('d0')},${V('d1')},${V('d2')}),${V('d0')},${V('d1')},${V('d2')})`,
    returnType: '<color>',
  });

  // Step 1 entry (passes e1 + f(e1) to s1b)
  const fnS1 = compileHelperFunction({
    fnName: P('s1'),
    args: [`${P('e')} <color>: transparent`],
    result: `${P('s1b')}(${V('e')},${P('f')}(${V('e')}))`,
    returnType: '<color>',
  });

  // Step 0b (merges s0b + s0c + s0t -> calls ls -> s1!)
  const fnS0b = compileHelperFunction({
    fnName: P('s0b'),
    args: [`${P('e')} <color>: transparent`, `${P('f0')} <color>: transparent`],
    steps: [
      { name: P('nf'), param: true, syntax: '<color>', expr: colT(V('f0'), tNg) },
      { name: P('d0'), param: true, syntax: '<color>', expr: mix(`${P('f')}(color(from ${V('e')} ${gt} calc(r + .135) g b/1))`, V('nf')) },
      { name: P('d1'), param: true, syntax: '<color>', expr: mix(`${P('f')}(color(from ${V('e')} ${gt} r calc(g + .135) b/1))`, V('nf')) },
      { name: P('d2'), param: true, syntax: '<color>', expr: mix(`${P('f')}(color(from ${V('e')} ${gt} r g calc(b + .135)/1))`, V('nf')) },
    ],
    result: `${P('s1')}(${P('ls')}(${V('e')},${P('st')}(${V('e')},${V('f0')},${V('d0')},${V('d1')},${V('d2')}),${V('f0')}))`,
    returnType: '<color>',
  });

  // Run + entry
  const fnRun = compileHelperFunction({
    fnName: P('run'),
    args: [`${P('ut')} <color>: transparent`],
    steps: [{ name: P('e0'), param: true, syntax: '<color>', expr: `color(from var(--gamut-in) ${gt} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)` }],
    result: `${P('s0b')}(${V('e0')},${P('f')}(${V('e0')}))`,
    returnType: '<color>',
  });

  const entryFn = compilePartFunction({
    name: 'cam16-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    steps: [
      { name: GMA_TARGET_PROP, expr: selectIf('--gamut-target', [['srgb', 'srgb'], ['display-p3', 'display-p3'], ['a98-rgb', 'a98-rgb'], ['rec2020', 'rec2020'], ['prophoto-rgb', 'prophoto-rgb']], 'srgb') },
    ],
    fnResult: `${P('run')}(${colT(`${P('f')}(var(--gamut-in))`, tNg)})`,
  }, pool);
  return { helpers: [fnF, fnSt, fnLs, fnS2, fnS1b, fnS1, fnS0b, fnRun], fn: entryFn };
}

// Native Chrome @function ZCAM + HK-Match + CAM16-VC + HCT-VC suite:
// - Shares ONE whitepoint lookup (--gamut--fn-wp) across all 4 functions (6 copies -> 1).
// - Shares ONE typed-<number> CAM16 VC kernel (--gamut--fn-c16v) across cam16-vc slots 1 & 2 + hct-vc (3 copies -> 1).
// - Shares ONE CAM16 inverse (--gamut--fn-c16i) across cam16-vc & hct-vc (2 copies -> 1), cancelling Nbb completely.
// - Shares ONE typed-<number> ZCAM VC kernel (--gamut--fn-zcv) across zcam slots 1 & 2 (2 copies -> 1) + lazy Qw.
// - Replaces 290-byte atan2NumDeg minimax with native CSS atan2(z, y)/1deg.
function nativeZcamSuiteFns(pool) {
  const DEG = Math.PI / 180;
  const DEG_TO_RAD = fmtN(DEG, 8);
  const D65_TARGET = [0.950429, 1, 1.0889];
  const CONE = mmul([
    [0.41478972, 0.579999, 0.0146480],
    [-0.2015100, 1.120649, 0.0531008],
    [-0.0166008, 0.264800, 0.6684799],
  ], [
    [1.15, 0, -0.15],
    [0.34, 0.66, 0],
    [0, 0, 1],
  ]);
  const CONE_INV = inv(CONE);
  const M16_INV = inv(M16);
  const CONE_M16INV = mmul(CONE, M16_INV);
  const M16_CONEINV = mmul(M16, CONE_INV);
  const OPP_INV = inv([[0, 1, 0], [3.524, -4.066708, 0.542708], [0.199076, 1.096799, -1.295875]]);
  const MT_M16 = mul(M16, D65_TARGET);
  const RHO = JZAZBZ.pqScale * ST2084_PQ.m2;
  const INV_RHO = 1 / RHO;
  const CAM16_K = (3.05 * 460) / 1403;
  const CAM16_DN_COS = (3.05 * 220) / 1403;
  const CAM16_DN_SIN = (-27 + 1.05 * 6300) / 1403;
  const f7 = (x, p = 7) => {
    if (Object.is(x, -0) || Math.abs(x) < 1e-14) return '0';
    let s = String(+x.toPrecision(p));
    if (s.includes('e')) s = x.toFixed(12).replace(/0+$/, '');
    return s.replace(/^(-?)0\./, '$1.');
  };
  const dotE = (row, vec, p = 5) => (row
    .map((k, i) => (Math.abs(k) < 1e-14 ? '' : k === 1 ? vec[i] : k === -1 ? `-${vec[i]}` : `${f7(k, p)}*${vec[i]}`))
    .filter(Boolean).join(' + ').replace(/\+ -/g, '- ') || '0');
  const fsPoly = (f) => `((1.75*${f} - 2.325)*${f} + 1.265)`;
  const pqEnc = (ch) => `pow(2413/2392 - 6615/38272/(1 + 18.6875*pow(max(0,${ch})/10000,1305/8192)),${f7(RHO, 9)})`;
  const eccZ = (h) => `pow(1.015 + cos((${h} + 89.038)*${DEG_TO_RAD}),.068)`;
  const nativeH = 'max(0,sign(hypot(y,z)))*mod(atan2(z,y)/1deg + 360,360)';

  // 1. Shared whitepoint resolver (d65 / d50 / a -> <color> xyz-d65 WX 1 WZ)
  const wStr = (k) => `color(xyz-d65 ${f7(ZCAM_WHITES[k][0], 7)} 1 ${f7(ZCAM_WHITES[k][2], 7)}/1)`;
  const fnWp = compileHelperFunction({
    fnName: '--gamut--fn-wp',
    args: ['--w', `--fb <color>: ${wStr('d65')}`],
    result: `if(style(--w:d65):${wStr('d65')};style(--w:d50):${wStr('d50')};style(--w:a):${wStr('a')};else:var(--fb))`,
    returnType: '<color>',
  });

  // 2. Shared CAM16 inverse helper (reads pre-evaluated typed VC params from --gamut--fn-c16v's dynamic scope!)
  const et16 = `((cos(z*${DEG_TO_RAD} + 2) + 3.8)/4)`;
  const dn16 = `(var(--gamut--cv-p1)*${et16} + y*(${f7(CAM16_DN_COS, 6)}*cos(z*${DEG_TO_RAD}) + ${f7(CAM16_DN_SIN, 6)}*sin(z*${DEG_TO_RAD})))`;
  const p2C = 'if(style(--gamut--ci-q:1):calc(var(--gamut--cv-aw)*x + .305);else:calc(max(0,sign(x))*var(--gamut--cv-aw)*pow(max(1e-30,x/100),1/var(--gamut--cv-cz)) + .305))';
  const sqJ = 'if(style(--gamut--ci-q:1):pow(max(1e-9,x),.5*var(--gamut--cv-cz));else:sqrt(max(1e-12,x/100)))';
  const tC16 = `max(0,sign(y))*max(0,sign(x))*pow(max(1e-30,y/max(1e-12,${sqJ}*var(--gamut--cv-k7))),1/.9)`;
  const alC16 = 'if(style(--gamut--ci-q:1):1;else:max(0,sign(max(x,y))))';
  const iS1 = `color(from var(--gamut--ci-x) xyz-d65 ${p2C} calc(${tC16}) z/calc(${alC16}))`;
  const iS2 = `color(from ${iS1} xyz-d65 x calc(${f7(CAM16_K, 6)}*x*y*cos(z*${DEG_TO_RAD})/${dn16}) calc(${f7(CAM16_K, 6)}*x*y*sin(z*${DEG_TO_RAD})/${dn16})/alpha)`;
  const iS3 = `color(from ${iS2} xyz-d65 ${[0, 1, 2].map((i) => `calc(${dotE(CAM16_INV_OPP[i], ['x', 'y', 'z'])})`).join(' ')}/alpha)`;
  const unc = (ch, i) => `sign(${ch} - .1)*pow(27.13*abs(${ch} - .1)/max(1e-9,400 - abs(${ch} - .1)),1/.42)/(var(--gamut--cv-fl)*var(--gamut--cv-d${i}))`;
  const iS4 = `color(from ${iS3} xyz-d65 calc(${unc('x', 0)}) calc(${unc('y', 1)}) calc(${unc('z', 2)})/alpha)`;
  const fnC16i = compileHelperFunction({
    fnName: '--gamut--fn-c16i',
    args: ['--gamut--ci-x <color>: transparent', '--gamut--ci-q: 0'],
    result: `color(from ${iS4} xyz-d65 ${[0, 1, 2].map((i) => `calc(alpha*(${dotE(M16_INV[i], ['x', 'y', 'z'])}))`).join(' ')}/1)`,
    returnType: '<color>',
  });

  // 3. HCT-VC 2-step CPS chain (shares --gamut--fn-c16i and --gamut--fn-c16v's evaluated VC params!)
  const hT = 'clamp(0,var(--gamut-hct-t,50),100)';
  const hAbove = `clamp(0,sign(${hT} - 8),1)`;
  const hYt = `(${hAbove}*(${hT} + 16)*(${hT} + 16)*(${hT} + 16)/1560896 + (1 - ${hAbove})*${hT}*${f7(27 / 24389, 10)})`;
  const hQ0 = 'clamp(1e-6,1220/(1 + 27.13*pow(max(1e-30,var(--gamut--cv-fl)*var(--gamut--hv-yt)),-.42))/var(--gamut--cv-aw),1.5)';
  const fnHvSt = compileHelperFunction({
    fnName: '--gamut--hv-st',
    args: ['--gamut--hv-x <color>: transparent'],
    result: 'color(from color-mix(in xyz-d65,color(from var(--gamut--hv-x) xyz-d65 x none none/1),color(from --gamut--fn-c16i(var(--gamut--hv-x),1) xyz-d65 none y none/none)) xyz-d65 calc(clamp(1e-6,x*pow(max(1e-9,var(--gamut--hv-yt)/max(1e-9,y)),.42*(1 - .0025*min(350,x*var(--gamut--cv-aw)))),1.5)) calc(max(0,var(--gamut-hct-c,48))) calc(mod(var(--gamut-hct-h,0) + 360,360))/1)',
    returnType: '<color>',
  });
  const fnHvK2 = compileHelperFunction({
    fnName: '--gamut--hv-k2',
    args: ['--gamut--hv-x <color>: transparent'],
    result: `color(from --gamut--fn-c16i(var(--gamut--hv-x),1) xyz-d65 calc(max(0,sign(${hT}))*x) calc(max(0,sign(${hT}))*y) calc(max(0,sign(${hT}))*z)/1)`,
    returnType: '<color>',
  });
  const fnHvK1 = compileHelperFunction({
    fnName: '--gamut--hv-k1',
    args: ['--gamut--hv-x <color>: transparent'],
    result: '--gamut--hv-k2(--gamut--hv-st(var(--gamut--hv-x)))',
    returnType: '<color>',
  });

  // 4. Unified CAM16 Viewing-Condition Kernel (replaces 3x cam16SlotDecls across cam16-vc & hct-vc!)
  const c16FwdS1 = `color(from var(--gamut--cv-in) xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotE(M16[i], ['x', 'y', 'z'])})*var(--gamut--cv-d${i})*var(--gamut--cv-fl))`).join(' ')}/1)`;
  const c16FwdS2 = `color(from ${c16FwdS1} xyz-d65 calc(${cam16CompCh('x')}) calc(${cam16CompCh('y')}) calc(${cam16CompCh('z')})/1)`;
  const c16FwdS2b = `color(from ${c16FwdS2} xyz-d65 calc(2*x + y + .05*z) calc(((x - y) + (z - y)/11)/max(1e-20,x + y + 1.05*z + .305)) calc(((x + y - 2*z)/9)/max(1e-20,x + y + 1.05*z + .305))/1)`;
  const c16FwdS3 = `color(from ${c16FwdS2b} xyz-d65 calc(max(0,sign(x))*100*pow(max(1e-30,x)/var(--gamut--cv-aw),var(--gamut--cv-cz))) calc(hypot(y,z)) calc(${nativeH})/1)`;
  const c16FwdOut = `color(from ${c16FwdS3} xyz-d65 x calc(max(0,sign(y))*pow(max(1e-30,var(--gamut--cv-p1)*((cos(z*${DEG_TO_RAD} + 2) + 3.8)/4)*y),.9)*var(--gamut--cv-k7)*sqrt(max(0,x)/100)) z/1)`;
  const wAwTerm = (i) => {
    const wIn = `(var(--gamut--cv-fl)*(var(--gamut--cv-D) + (1 - var(--gamut--cv-D))*var(--gamut--cv-m${i})))`;
    const ch = `(400/(1 + 27.13*pow(max(1e-30,${wIn}),-.42)))`;
    return i === 0 ? `2*${ch}` : i === 1 ? ch : `.05*${ch}`;
  };
  const fnC16v = compileHelperFunction({
    fnName: '--gamut--fn-c16v',
    args: [
      '--gamut--cv-m',
      '--gamut--cv-in <color>: transparent',
      '--gamut--cv-f <number>: 1',
      '--gamut--cv-la <number>: 31.830989',
      '--gamut--cv-yw <number>: 100',
      '--gamut--cv-yb <number>: 20',
      '--gamut--cv-wx <number>: .950456',
      '--gamut--cv-wz <number>: 1.089058',
    ],
    steps: [
      { name: '--gamut--cv-D', param: true, syntax: '<number>', expr: 'clamp(0,var(--gamut--cv-f)*(1 - exp((-1*var(--gamut--cv-la) - 42)/92)/3.6),1)' },
      { name: '--gamut--cv-n', param: true, syntax: '<number>', expr: 'calc(var(--gamut--cv-yb)/var(--gamut--cv-yw))' },
      { name: '--gamut--cv-k4', param: true, syntax: '<number>', expr: 'pow(5*var(--gamut--cv-la) + 1,-4)' },
      { name: '--gamut--cv-fl', param: true, syntax: '<number>', expr: 'calc(var(--gamut--cv-k4)*var(--gamut--cv-la) + .1*(1 - var(--gamut--cv-k4))*(1 - var(--gamut--cv-k4))*pow(5*var(--gamut--cv-la),1/3))' },
      { name: '--gamut--cv-cz', param: true, syntax: '<number>', expr: `calc(${fsPoly('var(--gamut--cv-f)')}*(1.48 + sqrt(var(--gamut--cv-n))))` },
      { name: '--gamut--cv-k7', param: true, syntax: '<number>', expr: 'pow(max(1e-9,1.64 - exp(-1.2378744*var(--gamut--cv-n))),.73)' },
      { name: '--gamut--cv-p1', param: true, syntax: '<number>', expr: 'calc(2788.46*var(--gamut--cv-f)*pow(var(--gamut--cv-n),-.2))' },
      ...[0, 1, 2].map((i) => ({ name: `--gamut--cv-m${i}`, param: true, syntax: '<number>', expr: `calc(${f7(M16[i][0], 7)}*var(--gamut--cv-wx) + ${f7(M16[i][1], 7)} + ${f7(M16[i][2], 7)}*var(--gamut--cv-wz))` })),
      ...[0, 1, 2].map((i) => ({ name: `--gamut--cv-d${i}`, param: true, syntax: '<number>', expr: `calc(1 + var(--gamut--cv-D)*(1/var(--gamut--cv-m${i}) - 1))` })),
      { name: '--gamut--cv-aw', param: true, syntax: '<number>', expr: `calc(${wAwTerm(0)} + ${wAwTerm(1)} + ${wAwTerm(2)})` },
      { name: '--gamut--hv-yt', expr: `calc(${hYt})` },
    ],
    result: `if(style(--gamut--cv-m:fwd):${c16FwdOut};style(--gamut--cv-m:inv):--gamut--fn-c16i(var(--gamut--cv-in),0);else:--gamut--hv-k1(--gamut--hv-st(color(xyz-d65 calc(${hQ0}) calc(max(0,var(--gamut-hct-c,48))) calc(mod(var(--gamut-hct-h,0) + 360,360))/1))))`,
    returnType: '<color>',
  });

  // Helper to unpack <color> whitepoint into (wx, wz) without repeating whitepoint lookup
  const fnC16s = compileHelperFunction({
    fnName: '--gamut--fn-c16s',
    args: ['--m', '--in <color>: transparent', '--f <number>: 1', '--la <number>: 31.830989', '--yw <number>: 100', '--yb <number>: 20', '--w <color>: transparent'],
    steps: [
      { name: '--wx', expr: 'var(--gamut-white-x)' },
    ],
    result: '--gamut--fn-c16v(var(--m),var(--in),var(--f),var(--la),var(--yw),var(--yb),var(--gamut-white-x,.950456),var(--gamut-white-z,1.089058))',
    returnType: '<color>',
  });
  void fnC16s;
  // Direct whitepoint scalar lookup (--gamut--fn-wpx / --gamut--fn-wpz via ONE --gamut--fn-wpv)
  const fnWpv = compileHelperFunction({
    fnName: '--gamut--fn-wpv',
    args: ['--w', '--k', '--fb <number>: .950456'],
    result: `if(style(--k:1):if(style(--w:d65):${f7(ZCAM_WHITES.d65[2], 7)};style(--w:d50):${f7(ZCAM_WHITES.d50[2], 7)};style(--w:a):${f7(ZCAM_WHITES.a[2], 7)};else:var(--fb));else:if(style(--w:d65):${f7(ZCAM_WHITES.d65[0], 7)};style(--w:d50):${f7(ZCAM_WHITES.d50[0], 7)};style(--w:a):${f7(ZCAM_WHITES.a[0], 7)};else:var(--fb)))`,
    returnType: '<number>',
  });
  void fnWp;

  // 5. cam16-vc runner (stage 2: edits jch and calls --gamut--fn-c16v(inv, ...), 0 nested self-call!)
  const c16Edit = 'color(from var(--gamut--c16-j) xyz-d65 calc(max(0,(var(--gamut-cam16-j,x) + var(--gamut-cam16-dj,0))*var(--gamut-cam16-j-scale,1))) calc(max(0,(var(--gamut-cam16-c,y) + var(--gamut-cam16-dc,0))*var(--gamut-cam16-c-scale,1))) calc(mod(var(--gamut-cam16-h,z) + var(--gamut-cam16-dh,0) + 360,360))/1)';
  const fnC16r = compileHelperFunction({
    fnName: '--gamut--fn-c16r',
    args: ['--gamut--c16-j <color>: transparent', '--gamut--c16-f1 <number>: 1', '--gamut--c16-l1 <number>: 31.830989', '--gamut--c16-y1 <number>: 100', '--gamut--c16-b1 <number>: 20', '--gamut--c16-x1 <number>: .950456', '--gamut--c16-z1 <number>: 1.089058'],
    steps: [
      { name: '--f2', param: true, syntax: '<number>', expr: 'var(--gamut-to-surround,var(--gamut--c16-f1))' },
      { name: '--l2', param: true, syntax: '<number>', expr: 'max(1e-6,var(--gamut-to-la,var(--gamut--c16-l1)))' },
      { name: '--y2', param: true, syntax: '<number>', expr: 'max(1e-6,var(--gamut-to-white-nits,var(--gamut--c16-y1)))' },
      { name: '--b2', param: true, syntax: '<number>', expr: 'max(1e-6,var(--gamut-to-background,calc(var(--y2)*(var(--gamut--c16-b1)/var(--gamut--c16-y1)))))' },
      { name: '--x2', param: true, syntax: '<number>', expr: 'var(--gamut-to-white-x,--gamut--fn-wpv(var(--gamut-to-white,none),0,var(--gamut--c16-x1)))' },
      { name: '--z2', param: true, syntax: '<number>', expr: 'var(--gamut-to-white-z,--gamut--fn-wpv(var(--gamut-to-white,none),1,var(--gamut--c16-z1)))' },
    ],
    result: `color(from color-mix(in xyz-d65,color(from --gamut--fn-c16v(inv,${c16Edit},var(--f2),var(--l2),var(--y2),var(--b2),var(--x2),var(--z2)) xyz-d65 x y z/none),color(from var(--gamut-in,black) xyz-d65 none none none/calc(alpha*.5 + .5))) xyz-d65 x y z/calc(alpha*2 - 1))`,
    returnType: '<color>',
  });

  const cam16VcFn = compilePartFunction({
    name: 'cam16-vc',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-to-surround none', '--gamut-to-la none', '--gamut-to-white none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
    steps: [
      { name: '--gamut--c16-f1', expr: 'var(--gamut-surround,1)' },
      { name: '--gamut--c16-l1', expr: 'max(1e-6,var(--gamut-hdr-la,31.830989))' },
      { name: '--gamut--c16-y1', expr: 'max(1e-6,var(--gamut-hdr-white-nits,100))' },
      { name: '--gamut--c16-b1', expr: 'max(1e-6,var(--gamut-hdr-background,20))' },
      { name: '--gamut--c16-x1', expr: `var(--gamut-white-x,--gamut--fn-wpv(var(--gamut-white,d65),0,${f7(ZCAM_WHITES.d65[0], 7)}))` },
      { name: '--gamut--c16-z1', expr: `var(--gamut-white-z,--gamut--fn-wpv(var(--gamut-white,d65),1,${f7(ZCAM_WHITES.d65[2], 7)}))` },
    ],
    fnResult: '--gamut--fn-c16r(--gamut--fn-c16v(fwd,var(--gamut-in,black),var(--gamut--c16-f1),var(--gamut--c16-l1),var(--gamut--c16-y1),var(--gamut--c16-b1),var(--gamut--c16-x1),var(--gamut--c16-z1)),var(--gamut--c16-f1),var(--gamut--c16-l1),var(--gamut--c16-y1),var(--gamut--c16-b1),var(--gamut--c16-x1),var(--gamut--c16-z1))',
  }, pool);

  const hctVcFn = compilePartFunction({
    name: 'hct-vc',
    args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
    fnResult: `--gamut--fn-c16v(hct,black,var(--gamut-surround,1),max(1e-6,var(--gamut-hdr-la,11.725678)),max(1e-6,var(--gamut-hdr-white-nits,100)),max(1e-6,var(--gamut-hdr-background,18.418652)),var(--gamut-white-x,--gamut--fn-wpv(var(--gamut-white,d65),0,${f7(ZCAM_WHITES.d65[0], 7)})),var(--gamut-white-z,--gamut--fn-wpv(var(--gamut-white,d65),1,${f7(ZCAM_WHITES.d65[2], 7)})))`,
  }, pool);

  // 6. Unified ZCAM Viewing-Condition Kernel (--gamut--fn-zcv: replaces 2x zcamSlotDecls + 2x vcAdaptDecls!)
  const zFwdS1 = `color(from var(--gamut--zv-in) xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotE(M16[i], ['x', 'y', 'z'])})*var(--gamut--zv-g${i}))`).join(' ')}/1)`;
  const zFwdS2 = `color(from ${zFwdS1} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotE(CONE_M16INV[i], ['x', 'y', 'z'])})*var(--gamut--zv-yw))`).join(' ')}/1)`;
  const zFwdS3 = `color(from ${zFwdS2} xyz-d65 calc(${pqEnc('x')}) calc(${pqEnc('y')}) calc(${pqEnc('z')})/1)`;
  const zFwdS4 = `color(from ${zFwdS3} xyz-d65 calc(max(0,y - 3.7035e-11)) calc(3.524*(x - y) + .542708*(z - y)) calc(.199076*(x - y) - 1.295875*(z - y))/1)`;
  const zFwdS5 = `color(from ${zFwdS4} xyz-d65 calc(max(0,sign(x))*100*pow(max(1e-30,x)/var(--gamut--zv-iw),var(--gamut--zv-n))) calc(hypot(y,z)) calc(${nativeH})/1)`;
  const zFwdOut = `color(from ${zFwdS5} xyz-d65 x calc(max(0,sign(y))*var(--gamut--zv-kc)*pow(max(1e-30,y),.74)*${eccZ('z')}) z/1)`;

  const zInvS1 = `color(from var(--gamut--zv-in) xyz-d65 calc(max(0,sign(x))*var(--gamut--zv-iw)*pow(max(1e-30,x/100),1/var(--gamut--zv-n)) + 3.7035e-11) calc(max(0,sign(y))*pow(max(1e-30,y/(var(--gamut--zv-kc)*${eccZ('z')})),1/.74)) z/calc(max(0,sign(max(x,y)))))`;
  const zInvS2 = `color(from ${zInvS1} xyz-d65 x calc(y*cos(z*${DEG_TO_RAD})) calc(y*sin(z*${DEG_TO_RAD}))/alpha)`;
  const zInvS3 = `color(from ${zInvS2} xyz-d65 ${[0, 1, 2].map((i) => `calc(${dotE(OPP_INV[i], ['x', 'y', 'z'])})`).join(' ')}/alpha)`;
  const zInvS4 = `color(from ${zInvS3} xyz-d65 calc(pow(max(1e-30,x),${f7(INV_RHO, 10)})) calc(pow(max(1e-30,y),${f7(INV_RHO, 10)})) calc(pow(max(1e-30,z),${f7(INV_RHO, 10)}))/alpha)`;
  const pqD2 = (c) => `10000/var(--gamut--zv-yw)*pow(max(1e-30,max(0,${c} - 107/128)/max(1e-15,2413/128 - 299/16*${c})),8192/1305)`;
  const zInvS5 = `color(from ${zInvS4} xyz-d65 calc(${pqD2('x')}) calc(${pqD2('y')}) calc(${pqD2('z')})/alpha)`;
  const zInvC5a = `color(from ${zInvS5} xyz-d65 calc(1.9242*x - 1.0048*y + .037651*z) calc(.35032*x + .72648*y - .065384*z) calc(-.090983*x - .31273*y + 1.5228*z)/alpha)`;
  const zInvC5b = `color(from ${zInvC5a} xyz-d65 calc((x + .15*z)/1.15) calc((y - .34*(x + .15*z)/1.15)/.66) z/alpha)`;
  const zInvC5c = `color(from ${zInvC5b} xyz-d65 ${[0, 1, 2].map((i) => `calc(${dotE(M16[i], ['x', 'y', 'z'])})`).join(' ')}/alpha)`;
  const zInvS6 = `color(from ${zInvC5c} xyz-d65 calc(x/max(1e-9,var(--gamut--zv-g0))) calc(y/max(1e-9,var(--gamut--zv-g1))) calc(z/max(1e-9,var(--gamut--zv-g2)))/alpha)`;
  const zInvXyz = `color(from ${zInvS6} xyz-d65 ${[0, 1, 2].map((i) => `calc(alpha*(${dotE(M16_INV[i], ['x', 'y', 'z'])}))`).join(' ')}/none)`;
  const zInvOut = `color(from color-mix(in xyz-d65,${zInvXyz},color(from var(--gamut-in,black) xyz-d65 none none none/calc(alpha*.5 + .5))) xyz-d65 x y z/calc(alpha*2 - 1))`;

  const c1wExpr = `(${f7(CONE[1][0], 7)}*var(--gamut--zv-wx) + ${f7(CONE[1][1], 7)} + ${f7(CONE[1][2], 7)}*var(--gamut--zv-wz))`;
  const fnZcv = compileHelperFunction({
    fnName: '--gamut--fn-zcv',
    args: [
      '--gamut--zv-m',
      '--gamut--zv-in <color>: transparent',
      '--gamut--zv-f <number>: 1',
      '--gamut--zv-la <number>: 100',
      '--gamut--zv-yw <number>: 203',
      '--gamut--zv-yb <number>: 40.6',
      '--gamut--zv-wx <number>: .950456',
      '--gamut--zv-wz <number>: 1.089058',
    ],
    steps: [
      { name: '--gamut--zv-fs', param: true, syntax: '<number>', expr: `calc(${fsPoly('var(--gamut--zv-f)')})` },
      { name: '--gamut--zv-D', param: true, syntax: '<number>', expr: 'clamp(0,var(--gamut--zv-f)*(1 - exp((-1*var(--gamut--zv-la) - 42)/92)/3.6),1)' },
      { name: '--gamut--zv-fb', param: true, syntax: '<number>', expr: 'sqrt(var(--gamut--zv-yb)/var(--gamut--zv-yw))' },
      { name: '--gamut--zv-n', param: true, syntax: '<number>', expr: 'exp(log(1.6*var(--gamut--zv-fs)) - .12*log(var(--gamut--zv-fb)))' },
      { name: '--gamut--zv-iw', param: true, syntax: '<number>', expr: `calc(${pqEnc(`(var(--gamut--zv-yw)*${c1wExpr})`)} - 3.7035e-11)` },
      { name: '--gamut--zv-kc', param: true, syntax: '<number>', expr: 'exp(1.309333 - 2.2*log(var(--gamut--zv-fs)) - .6*log(var(--gamut--zv-fb)) - (.78 + var(--gamut--zv-n))*log(var(--gamut--zv-iw)))' },
      ...[0, 1, 2].map((i) => ({ name: `--gamut--zv-g${i}`, param: true, syntax: '<number>', expr: `calc(1 - var(--gamut--zv-D) + var(--gamut--zv-D)*${f7(MT_M16[i], 7)}/(${f7(M16[i][0], 7)}*var(--gamut--zv-wx) + ${f7(M16[i][1], 7)} + ${f7(M16[i][2], 7)}*var(--gamut--zv-wz)))` })),
    ],
    result: `if(style(--gamut--zv-m:inv):${zInvOut};else:${zFwdOut})`,
    returnType: '<color>',
  });

  // Lazy Qw helper (only called if --gamut-zcam-mode is hunt or absolute!)
  const fnZqw = compileHelperFunction({
    fnName: '--gamut--fn-zqw',
    args: ['--f <number>: 1', '--la <number>: 100', '--yw <number>: 203', '--yb <number>: 40.6', '--wx <number>: .950456', '--wz <number>: 1.089058'],
    steps: [
      { name: '--fs', param: true, syntax: '<number>', expr: `calc(${fsPoly('var(--f)')})` },
      { name: '--fb', param: true, syntax: '<number>', expr: 'sqrt(var(--yb)/var(--yw))' },
      { name: '--n', param: true, syntax: '<number>', expr: 'exp(log(1.6*var(--fs)) - .12*log(var(--fb)))' },
      { name: '--iw', param: true, syntax: '<number>', expr: `calc(${pqEnc(`(var(--yw)*(${f7(CONE[1][0], 7)}*var(--wx) + ${f7(CONE[1][1], 7)} + ${f7(CONE[1][2], 7)}*var(--wz)))`)} - 3.7035e-11)` },
    ],
    result: 'exp(7.547789 + 2.2*log(var(--fs)) + .5*log(var(--fb)) + log(var(--la))/15 + .2*log(1 - exp(-5.3333*var(--la))) + var(--n)*log(var(--iw)))',
    returnType: '<number>',
  });

  const fnZcr = compileHelperFunction({
    fnName: '--gamut--fn-zcr',
    args: ['--j <color>: transparent', '--f1 <number>: 1', '--l1 <number>: 100', '--y1 <number>: 203', '--b1 <number>: 40.6', '--x1 <number>: .950456', '--z1 <number>: 1.089058'],
    steps: [
      { name: '--f2', param: true, syntax: '<number>', expr: 'var(--gamut-to-surround,var(--f1))' },
      { name: '--l2', param: true, syntax: '<number>', expr: 'max(1e-6,var(--gamut-to-la,var(--l1)))' },
      { name: '--y2', param: true, syntax: '<number>', expr: 'max(1e-6,var(--gamut-to-white-nits,var(--y1)))' },
      { name: '--b2', param: true, syntax: '<number>', expr: 'max(1e-6,var(--gamut-to-background,calc(var(--y2)*(var(--b1)/var(--y1)))))' },
      { name: '--x2', param: true, syntax: '<number>', expr: 'var(--gamut-to-white-x,--gamut--fn-wpv(var(--gamut-to-white,none),0,var(--x1)))' },
      { name: '--z2', param: true, syntax: '<number>', expr: 'var(--gamut-to-white-z,--gamut--fn-wpv(var(--gamut-to-white,none),1,var(--z1)))' },
      { name: '--qr', expr: 'calc(--gamut--fn-zqw(var(--f1),var(--l1),var(--y1),var(--b1),var(--x1),var(--z1))/--gamut--fn-zqw(var(--f2),var(--l2),var(--y2),var(--b2),var(--x2),var(--z2)))' },
      { name: '--qj', expr: 'if(style(--gamut-zcam-mode:absolute):var(--qr);else:1)' },
      { name: '--qc', expr: 'if(style(--gamut-zcam-mode:hunt):var(--qr);style(--gamut-zcam-mode:absolute):var(--qr);else:1)' },
    ],
    result: '--gamut--fn-zcv(inv,color(from var(--j) xyz-d65 calc(max(0,(var(--gamut-zcam-j,x)*var(--qj) + var(--gamut-zcam-dj,0))*var(--gamut-zcam-j-scale,1))) calc(max(0,(var(--gamut-zcam-c,y)*var(--qc) + var(--gamut-zcam-dc,0))*var(--gamut-zcam-c-scale,1))) calc(mod(var(--gamut-zcam-h,z) + var(--gamut-zcam-dh,0) + 360,360))/1),var(--f2),var(--l2),var(--y2),var(--b2),var(--x2),var(--z2))',
    returnType: '<color>',
  });

  const hkFactor = (h) => `(.20742*cos(${h}*${DEG_TO_RAD} + .88102) + .41283*cos(2*${h}*${DEG_TO_RAD} + 1.3758) + .792)`;
  const hkBoost = (c, h) => `(${f7(HK_ZCAM_K, 4)}*var(--gamut-hk-strength,1)*${hkFactor(h)}*max(0,sign(${c}))*pow(max(1e-30,${c}),${f7(HK_EXP, 4)}))`;
  const hkRefExpr = `color(from var(--r) xyz-d65 calc(x + ${hkBoost('y', 'z')}) 0 0/1)`;
  const hkGath = `color-mix(in xyz-d65,color(from ${hkRefExpr} xyz-d65 x none none/none),color(from var(--j) xyz-d65 none calc(max(0,(var(--gamut-zcam-c,y) + var(--gamut-zcam-dc,0))*var(--gamut-zcam-c-scale,1))) calc(mod(var(--gamut-zcam-h,z) + var(--gamut-zcam-dh,0) + 360,360))/1))`;
  const hkEd = `color(from ${hkGath} xyz-d65 calc(max(0,var(--gamut-hk-j,x) - ${hkBoost('y', 'z')})) y z/1)`;
  const fnZch2 = compileHelperFunction({
    fnName: '--gamut--fn-zch2',
    args: ['--j <color>: transparent', '--r <color>: transparent', '--f1 <number>: 1', '--l1 <number>: 100', '--y1 <number>: 203', '--b1 <number>: 40.6', '--x1 <number>: .950456', '--z1 <number>: 1.089058'],
    result: `--gamut--fn-zcv(inv,${hkEd},var(--f1),var(--l1),var(--y1),var(--b1),var(--x1),var(--z1))`,
    returnType: '<color>',
  });
  const fnZch1 = compileHelperFunction({
    fnName: '--gamut--fn-zch1',
    args: ['--j <color>: transparent', '--f1 <number>: 1', '--l1 <number>: 100', '--y1 <number>: 203', '--b1 <number>: 40.6', '--x1 <number>: .950456', '--z1 <number>: 1.089058'],
    result: '--gamut--fn-zch2(var(--j),--gamut--fn-zcv(fwd,var(--gamut-hk-ref,var(--gamut-in,black)),var(--f1),var(--l1),var(--y1),var(--b1),var(--x1),var(--z1)),var(--f1),var(--l1),var(--y1),var(--b1),var(--x1),var(--z1))',
    returnType: '<color>',
  });

  const zcamVcSteps = [
    { name: '--gamut--zc-f1', expr: 'var(--gamut-surround,1)' },
    { name: '--gamut--zc-l1', expr: 'max(1e-6,var(--gamut-hdr-la,100))' },
    { name: '--gamut--zc-y1', expr: 'max(1e-6,var(--gamut-hdr-white-nits,203))' },
    { name: '--gamut--zc-b1', expr: 'max(1e-6,var(--gamut-hdr-background,calc(var(--gamut--zc-y1)*.2)))' },
    { name: '--gamut--zc-x1', expr: `var(--gamut-white-x,--gamut--fn-wpv(var(--gamut-white,d65),0,${f7(ZCAM_WHITES.d65[0], 7)}))` },
    { name: '--gamut--zc-z1', expr: `var(--gamut-white-z,--gamut--fn-wpv(var(--gamut-white,d65),1,${f7(ZCAM_WHITES.d65[2], 7)}))` },
  ];
  const zcamVcFwd = '--gamut--fn-zcv(fwd,var(--gamut-in,black),var(--gamut--zc-f1),var(--gamut--zc-l1),var(--gamut--zc-y1),var(--gamut--zc-b1),var(--gamut--zc-x1),var(--gamut--zc-z1))';
  const zcamVcTail = 'var(--gamut--zc-f1),var(--gamut--zc-l1),var(--gamut--zc-y1),var(--gamut--zc-b1),var(--gamut--zc-x1),var(--gamut--zc-z1)';
  const zcamFn = compilePartFunction({
    name: 'zcam',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-zcam-dj none', '--gamut-zcam-dc none', '--gamut-zcam-dh none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
    steps: zcamVcSteps,
    fnResult: `--gamut--fn-zcr(${zcamVcFwd},${zcamVcTail})`,
  }, pool);
  const hkFn = compilePartFunction({
    name: 'hk-match',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-hk-ref none', '--gamut-hk-j none', '--gamut-hk-strength none'],
    steps: zcamVcSteps,
    fnResult: `--gamut--fn-zch1(${zcamVcFwd},${zcamVcTail})`,
  }, pool);

  return {
    helpers: [fnWpv, fnC16i, fnHvSt, fnHvK2, fnHvK1, fnC16v, fnC16r, fnZcv, fnZqw, fnZcr, fnZch2, fnZch1],
    byPart: new Map([
      ['zcam', zcamFn],
      ['hk-match', hkFn],
      ['cam16-vc', cam16VcFn],
      ['hct-vc', hctVcFn],
    ]),
  };
}

// Native Chrome @function spectral-31: inlines s3-core (2 -> 1 fn), drops B2 via exact B2 = 1 - B0 - B1
// identity (31 fewer basis literals!), and replaces lw/gn/mulVec (4 color-mix + 2 ev-t) with direct 3-channel gain!
function nativeSpectral31Fn(pool) {
  const D65_WP = [0.3127 / 0.329, 1, (1 - 0.3127 - 0.329) / 0.329];
  const BRAD = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
  const SRGB_TO_XYZ = [
    [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
    [0.21263900587151036, 0.715168678767756, 0.07219231536073371],
    [0.01933081871559185, 0.11919477979462599, 0.9505321522496607],
  ];
  const LMS_D65 = mul(BRAD, D65_WP);
  const LMS_TO_SRGB = mmul(inv(SRGB_TO_XYZ), inv(BRAD));
  const CMF_B = SPECTRAL_31_CMF.map((c) => mul(BRAD, c).map((v) => v / 10.68));
  const BANK_MULT = [16, 16, 16, 16, 16, 16, 16, 16, 8, 8, 4];
  const fmt3 = (x, p = 3) => {
    if (Object.is(x, -0) || Math.abs(x) < 1e-10) return '0';
    let s = String(+x.toPrecision(p));
    if (s.includes('e')) s = x.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    return s.replace(/^(-?)0\./, '$1.');
  };
  const dot3E = (cs, vs, p = 3) => {
    const out = [];
    for (let i = 0; i < cs.length; i++) {
      const v = cs[i];
      if (Math.abs(v) < 1e-6) continue;
      const s = fmt3(Math.abs(v), p);
      out.push(out.length ? `${v < 0 ? ' - ' : ' + '}${s}*${vs[i]}` : `${v < 0 ? '-' : ''}${s}*${vs[i]}`);
    }
    return out.length ? `calc(${out.join('')})` : '0';
  };
  const upsampleBank = (k) => {
    const i0 = 3 * k, nL = k < 10 ? 3 : 1, lanes = [];
    for (let j = 0; j < nL; j++) {
      const idx = i0 + j;
      const terms = [];
      const chans = ['r', 'g', 'b'];
      for (let c = 0; c < 3; c++) {
        const v = SPECTRAL_31_BASIS[c][idx];
        if (Math.abs(v) < 1e-4) continue;
        terms.push(terms.length ? `${v < 0 ? ' - ' : ' + '}${fmt3(Math.abs(v), 3)}*${chans[c]}` : `${v < 0 ? '-' : ''}${fmt3(Math.abs(v), 3)}*${chans[c]}`);
      }
      for (let m = 0; m < 3; m++) {
        const v = SPECTRAL_31_METAMERS[m][idx];
        if (Math.abs(v) < 5e-4) continue;
        terms.push(`${v < 0 ? ' - ' : ' + '}${fmt3(Math.abs(v), 3)}*var(--gamut--s3-m${m + 1})`);
      }
      lanes.push(`clamp(0,${terms.join('') || '0'},1)`);
    }
    while (lanes.length < 3) lanes.push('0');
    return `color(from var(--gamut--s3-in) srgb-linear ${lanes.join(' ')}/1)`;
  };
  const illEntries = (k) => SPECTRAL_31_ILLUMINANT_IDS.map((id) => {
    const spd = SPECTRAL_31_ILLUMINANTS[id], i0 = 3 * k;
    return [id, k < 10 ? `calc(r*${fmt3(spd[i0], 3)}) calc(g*${fmt3(spd[i0 + 1], 3)}) calc(b*${fmt3(spd[i0 + 2], 3)})` : `calc(r*${fmt3(spd[30], 3)}) 0 0`];
  });
  const gainEntries = SPECTRAL_31_ILLUMINANT_IDS.map((id) => {
    const spd = SPECTRAL_31_ILLUMINANTS[id];
    const lw = [0, 1, 2].map((c) => Number(fmt3(spd.reduce((s, v, i) => s + v * CMF_B[i][c], 0), 4)));
    const g = [0, 1, 2].map((c) => LMS_D65[c] / lw[c]);
    return [id, `calc(${fmt3(g[0], 5)}*r) calc(${fmt3(g[1], 5)}*g) calc(${fmt3(g[2], 5)}*b)/1`];
  });
  const mix = (a, b) => `color-mix(in srgb-linear,${a},${b})`;
  const leaves = Array.from({ length: 11 }, (_, k) => {
    const i0 = 3 * k, mult = BANK_MULT[k], vs = k < 10 ? ['r', 'g', 'b'] : ['r'];
    const cmf = [0, 1, 2].map((c) => dot3E(vs.map((_, j) => CMF_B[i0 + j][c] * mult), vs, 3)).join(' ');
    return `color(from color(from ${upsampleBank(k)} srgb-linear var(--gamut--s3-i${k})) srgb-linear ${cmf}/1)`;
  });
  const sum11 = mix(mix(mix(mix(leaves[0], leaves[1]), mix(leaves[2], leaves[3])), mix(mix(leaves[4], leaves[5]), mix(leaves[6], leaves[7]))), mix(mix(leaves[8], leaves[9]), leaves[10]));
  return compilePartFunction({
    name: 'spectral-31',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-illuminant: d65', '--gamut-metamer-1 none', '--gamut-metamer-2 none', '--gamut-metamer-3 none'],
    registers: [{ name: '--gamut--s3-in', syntax: '<color>', initial: 'transparent' }],
    steps: [
      { name: '--gamut--s3-m1', expr: 'var(--gamut-metamer-1,var(--gamut-metamer,0))' },
      { name: '--gamut--s3-m2', expr: 'var(--gamut-metamer-2,0)' },
      { name: '--gamut--s3-m3', expr: 'var(--gamut-metamer-3,0)' },
      { name: '--gamut--s3-in', expr: 'color(from var(--gamut-in,#808080) srgb-linear r g b/1)' },
      ...Array.from({ length: 11 }, (_, k) => ({ name: `--gamut--s3-i${k}`, expr: selectIf('--gamut-illuminant', illEntries(k), 'd65') })),
      { name: '--gamut--s3-g', expr: selectIf('--gamut-illuminant', gainEntries, 'd65') },
    ],
    outExpr: `color(from color(from ${sum11} srgb-linear var(--gamut--s3-g)) srgb-linear ${dot3E(LMS_TO_SRGB[0], ['r', 'g', 'b'], 5)} ${dot3E(LMS_TO_SRGB[1], ['r', 'g', 'b'], 5)} ${dot3E(LMS_TO_SRGB[2], ['r', 'g', 'b'], 5)}/1)`,
  }, pool);
}

// Native Chrome @function delta-e & contrast-score: lazy per-metric evaluation (skips unused metrics!),
// eliminates --gamut--ev-color-color_xyz_0_0_0___1__0, and replaces contrast-score's 0-@container EOTF probe!
function nativeMetricsFns(pool) {
  const A = 'var(--gamut-de-a,black)', B = 'var(--gamut-de-b,white)';
  const cm = `color-mix(in lab,lab(from ${A} l hypot(a,b) 0/1),lab(from ${B} l hypot(a,b) 0/1))`;
  const gExpr = `lab(from ${cm} calc(1.5 - .5/sqrt(1 + pow(25/max(.002,a),7))) 0 calc(1 + .015*(l - 50)*(l - 50)/sqrt(20 + (l - 50)*(l - 50)))/1)`;
  const primeOf = (src) => `lab(from color-mix(in lab,lab(from ${src} none a b/1),lab(from var(--gamut--de-g) l none none/1)) 50 calc(1000*l*a) calc(1000*b)/1)`;
  const diffLab = `color-mix(in lab,lab(from ${B} calc(l/2) calc(a + 0) calc(b + 0)/1),lab(from ${A} calc(50 - l/2) calc(-1*a) calc(-1*b)/1))`;
  const dlExpr = `lab(from ${diffLab} 0 calc(4*(l - 25)) hypot(2*(l - 25),a,b)/1)`;
  const tlExpr = 'lab(from color-mix(in lab,lab(from var(--gamut--de-dl) none a none/1),lab(from var(--gamut--de-g) b none none/1)) 0 calc(a/l) none/1)';
  const cPair = 'color-mix(in lab,lab(from var(--gamut--de-q1) 50 calc(hypot(a,b)/1000) none/1),lab(from var(--gamut--de-q2) 50 none calc(hypot(a,b)/1000)/1))';
  const ciExpr = `lab(from ${cPair} 50 calc((b - a)/(1 + .0225*(a + b))) calc(2*sqrt(max(0,a*b)))/1)`;
  const hm = 'color-mix(in lch shorter hue,var(--gamut--de-q1),var(--gamut--de-q2))';
  const lchMix = `color-mix(in lch,lch(from var(--gamut--de-q2) calc(h/4) none none/1),lch(from ${hm} none c h/1))`;
  const T = '(1 - .17*cos(pi/180*h - pi/6) + .24*cos(pi/90*h) + .32*cos(pi/60*h + pi/30) - .2*cos(pi/45*h - .35*pi))';
  const RT = '(-1*sin(pi/3*exp(-1*(h - 275)*(h - 275)/625))*2/sqrt(1 + pow(25000/max(1,c),7)))';
  const tSH = `lch(from ${lchMix} calc(50 + 25*${RT}) calc(10 + sin(pi/180*(4*l - h))/(1 + 1.5e-5*c*${T})) 0/1)`;
  const thPack = `lab(from color-mix(in lab,lab(from ${tSH} l a none/1),lab(from var(--gamut--de-ci) none none b/1)) 50 calc((l - 50)/25*(a - 10)*b) calc((a - 10)*(a - 10)*b*b)/1)`;
  const ch2 = `lab(from color-mix(in lab,lab(from ${thPack} none a b/1),lab(from var(--gamut--de-ci) calc(50 + .5*a) none none/1)) 0 none calc(max(0,4*(l - 50)*(l - 50) + b + 2*a*(l - 50)))/1)`;
  const de00Col = `color(from lab(from color-mix(in lab,${tlExpr},${ch2}) 0 0 0/calc(sqrt(max(0,a*a + b))/128)) srgb-linear round(alpha*2047,1) 0 0/1)`;
  const okDiff = `color-mix(in oklab,oklab(from ${A} calc(l + 0) calc(a + 0) calc(b + 0)/1),oklab(from ${B} calc(1 - l) calc(-1*a) calc(-1*b)/1))`;
  const deOkCol = `color(from oklab(from ${okDiff} 0 0 0/calc(hypot(l - .5,a,b)/.7)) srgb-linear round(alpha*255,1) 0 0/1)`;
  const de76Col = 'color(from lab(from var(--gamut--de-dl) 0 0 0/calc(b/80)) srgb-linear round(alpha*255,1) 0 0/1)';
  const deFn = compilePartFunction({
    name: 'delta-e',
    returnType: '<number>',
    fallback: '0',
    args: ['--gamut-de-a', '--gamut-de-b', '--gamut-metric: de2000'],
    steps: [
      { name: '--gamut--de-g', expr: gExpr },
      { name: '--gamut--de-q1', expr: primeOf(A) },
      { name: '--gamut--de-q2', expr: primeOf(B) },
      { name: '--gamut--de-dl', expr: dlExpr },
      { name: '--gamut--de-ci', expr: ciExpr },
    ],
    outExpr: `if(style(--gamut-metric:ok):calc(.0054902*--gamut--rb-r8(${deOkCol}));style(--gamut-metric:76):calc(.627451*--gamut--rb-r8(${de76Col}));else:calc(.0625305*--gamut--rb-r12(${de00Col})))`,
  }, pool);

  const gt = `var(${GMA_TARGET_PROP})`;
  const FG = 'var(--gamut-fg,black)', BG = 'var(--gamut-bg,white)';
  const softCh = (ch) => `max(.00448,${ch},.00448 + .741*${ch},.00348 + .83*${ch})`;
  const apSc = (a, p, b) => `max(0,${a}*pow(max(0,r),${p}) - ${b}) max(0,${a}*pow(max(0,g),${p}) - ${b}) max(0,${a}*pow(max(0,b),${p}) - ${b})/1`;
  const scTpl = `if(style(${GMA_TARGET_PROP}:a98-rgb):${apSc(12.3395, 1.0913, 0)};style(${GMA_TARGET_PROP}:prophoto-rgb):${apSc(21.5443, 1.33333, 0)};style(${GMA_TARGET_PROP}:rec2020):${apSc(13.2186, 1.08, .0993)};else:${apSc(10.55, 1, .055)})`;
  const ywExpr = 'color-mix(in xyz,color(from var(--gamut--cs-fg) xyz y none 0/1),color(from var(--gamut--cs-bg) xyz none y 0/1))';
  const wcagCol = `color(from color(from ${ywExpr} xyz 0 0 0/calc(round(clamp(0,progress((max(x,y) + .05)/(min(x,y) + .05),1,21)*1023,1023),1)/1023)) srgb-linear round(alpha*1023,1) 0 0/1)`;
  const apLum = (src) => `color(from color(from ${src} ${gt} var(--gamut--cs-s)) xyz`;
  const yaExpr = `color(from color-mix(in xyz,${apLum('var(--gamut--cs-fg)')} calc(.00398107*y) none 0/1),${apLum('var(--gamut--cs-bg)')} none calc(.00398107*y) 0/1)) xyz calc(${softCh('x')}) calc(${softCh('y')}) 0/1)`;
  const isBow = 'max(0,sign(y - x))';
  const yaS = `color(from ${yaExpr} xyz calc((pow(y,.65 - .09*${isBow}) - pow(x,.62 - .05*${isBow}))*1.14) abs(y - x) 0/1)`;
  const apcaCol = `color(from color(from ${yaS} xyz 0 0 0/calc(round(clamp(0,progress(max(0,sign(y - .0005))*max(0,sign(abs(x) - .1))*(x - .027*sign(x))*100,-108,108)*1023,1023),1)/1023)) srgb-linear round(alpha*1023,1) 0 0/1)`;
  const csFn = compilePartFunction({
    name: 'contrast-score',
    returnType: '<number>',
    fallback: '0',
    args: ['--gamut-fg', '--gamut-bg', '--gamut-metric: wcag'],
    steps: [
      { name: GMA_TARGET_PROP, expr: selectIf('--gamut-target', [['srgb', 'srgb'], ['display-p3', 'display-p3'], ['a98-rgb', 'a98-rgb'], ['rec2020', 'rec2020'], ['prophoto-rgb', 'prophoto-rgb']], 'srgb') },
      { name: '--gamut--cs-c', expr: 'clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1' },
      { name: '--gamut--cs-fg', expr: `color(from ${FG} ${gt} var(--gamut--cs-c))` },
      { name: '--gamut--cs-bg', expr: `color(from ${BG} ${gt} var(--gamut--cs-c))` },
      { name: '--gamut--cs-s', expr: scTpl },
    ],
    outExpr: `if(style(--gamut-metric:apca):calc(-108 + .2111437*--gamut--rb-r12(${apcaCol}));else:calc(1 + .0195503*--gamut--rb-r12(${wcagCol})))`,
  }, pool);
  return new Map([['delta-e', deFn], ['contrast-score', csFn]]);
}

// Native Chrome @function fit-gradient: calls --gamut-fit-screen() directly, dropping the entire
// duplicate 3.2 KB --gamut--fit-grad-stop helper + duplicate @media/target dispatch!
function nativeFitGradientFn(gradientMapper) {
  const ks = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const pct = (k) => `${(100 * k) / 8}%`;
  const stopInput = (k) => (k === 0 || k === 8
    ? `color-mix(in oklch,var(--gamut-gradient-from),var(--gamut-gradient-to) ${pct(k)})`
    : `--gamut--gradient-mix(var(--gamut-gradient-from),var(--gamut-gradient-to),${pct(k)},var(--gamut-gradient-hue))`);
  const gTry = compileHelperFunction({
    fnName: '--gamut--gradient-try',
    args: ['--a', '--b', '--p', '--h'],
    result: 'color-mix(in oklch var(--h),var(--a),var(--b) var(--p))',
    returnType: '<color>',
  });
  const gMix = compileHelperFunction({
    fnName: '--gamut--gradient-mix',
    args: ['--a', '--b', '--p', '--h'],
    steps: [
      { name: '--gamut--x', expr: '--gamut--gradient-try(var(--a),var(--b),var(--p),var(--h) hue)' },
      { name: '--gamut--y', expr: '--gamut--gradient-try(var(--a),var(--b),var(--p),var(--h))' },
    ],
    result: 'var(--gamut--x,var(--gamut--y,color-mix(in oklch,var(--a),var(--b) var(--p))))',
    returnType: '<color>',
  });
  const fg = compileHelperFunction({
    fnName: '--gamut-fit-gradient',
    args: ['--gamut-gradient-from', '--gamut-gradient-to', '--gamut-gradient-hue: shorter', '--gamut: var(--gamut-target, screen)', '--method: var(--gamut-method, css)'],
    returnType: null,
    supports: FN_SUPPORTS,
    fallback: 'var(--gamut-gradient-from), var(--gamut-gradient-to)',
    result: gradientMapper
      ? gradientMapper({ mode: 'function', inputs: ks.map(stopInput), target: 'var(--gamut)' })
      : ks.map((k) => `--gamut-fit-screen(${stopInput(k)},var(--gamut))`).join(','),
  });
  return [gTry, gMix, fg].join('\n');
}

// Native Chrome @function hct-core / palette-step / hct: replaces 4 unrolled secant iterations
// (and ev-t4..ev-t7!) with compileCpsChain + typed <color> barrier on pw (cuts 6 duplicate pow()s!).
function nativePaletteFns(pool) {
  const mt = materialPart({ sharedTargets: false });
  const pre = '--gamut--mt-';
  const R = (k) => `var(${pre}${k})`;
  const skipSet = new Set(['st1', 'st2', 'st3', 'st4'].map((k) => pre + k));
  const keptSteps = mt.steps.filter((s) => !skipSet.has(s.name));
  const edgeErr = (psi) => `color(from color-mix(in srgb-linear,color(from color(from color-mix(in srgb-linear,color(from ${psi} ${R('cs')}),color(from color(from color(from ${psi} ${R('cs')}) ${R('dcs')}) ${R('mu')})) ${R('ab')}) srgb-linear ${R('hh')} none none/1),${R('ht')}) ${R('dh')})`;
  const secDmix = `color-mix(in srgb-linear,${edgeErr(R('st'))},color(from ${R('st')} srgb-linear 0 calc(2*g) calc(2*(b - r))/1))`;
  const secUpd = `color-mix(in srgb-linear,color(from ${R('st')} srgb-linear calc(2*b) 0 0/1),color(from ${secDmix} ${R('dc')}))`;
  const mfFin = (st4) => {
    const first = `color-mix(in srgb-linear,color(from ${R('ec1')} srgb-linear calc(2*alpha) none none),color(from ${R('s2')} srgb-linear calc(4*(1 - ${R('ng')})) none none/1))`;
    const mf = `color-mix(in srgb-linear,${first},color(from ${st4} srgb-linear none b none/none))`;
    const edgeCs = `color(from ${mf} srgb-linear calc(cos(g)*max(0,1 - r)) calc(sin(g)*max(0,1 - r)) 0/min(1,abs(r - 1)))`;
    const edge = `color(from color(from ${edgeCs} ${R('dcs')}) ${R('edg')})`;
    const clamped = `color(from color-mix(in srgb-linear,${R('ec1')},${edge}) srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`;
    return `color-mix(in srgb,${clamped},white calc(${R('yt')}*50%))`;
  };
  const cps = compileCpsChain({
    prefix: `${pre}c`,
    input: `${pre}st0`,
    stepResult: `color(from ${secUpd} ${R('up')})`,
    steps: 4,
    wrapLast: mfFin,
  });
  const fixedCpsFns = cps.fns.map((s) => s.replaceAll(`var(${pre}st)`, `var(${pre}cpx)`));
  const hctCoreFn = compileHelperFunction({
    fnName: '--gamut--hct-core',
    args: [`${pre}s2 <color>: transparent`, `${pre}tone <number>: 0`, `${pre}yellow <number>: 0`],
    registers: [
      { name: `${pre}y`, syntax: '<number>', initial: '0' },
      { name: `${pre}ec1`, syntax: '<color>', initial: 'transparent' },
      { name: `${pre}st0`, syntax: '<color>', initial: 'transparent' },
    ],
    steps: keptSteps,
    result: cps.call,
    returnType: '<color>',
  }, pool);
  const hctCoreCall = '--gamut--hct-core(var(--gamut--mt-s2),var(--gamut--mt-tone),var(--gamut--mt-yellow))';
  const paletteStepFn = compilePartFunction({
    name: 'palette-step',
    fallback: 'in',
    args: ['--gamut-in gate', '--gamut-chroma-scale', '--gamut-step none', '--gamut-tone none'],
    registers: [
      { name: '--gamut--in0', syntax: '<color>', initial: 'black' },
      { name: '--gamut--step-t', syntax: '<number>', initial: '0' },
      { name: '--gamut--rel', syntax: '<number>', initial: '0' },
      { name: '--gamut--mt-tone', syntax: '<number>', initial: '0' },
      { name: '--gamut--mt-s2', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--mt-yf', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--mt-yellow', syntax: '<number>', initial: '0' },
    ],
    steps: [
      { name: '--gamut-l', expr: 'initial' },
      { name: '--gamut-c', expr: 'initial' },
      { name: '--gamut-h', expr: 'initial' },
      { name: '--gamut--in0', expr: IN0_ONE },
      { name: '--gamut--step-t', expr: PALETTE_STEP_T_IF },
      { name: '--gamut--rel', expr: PALETTE_REL_EXPR },
      mt.adStep,
      ...mt.palSteps,
      ...mt.onStepDecls,
    ],
    outExpr: hctCoreCall,
  }, pool);
  const hctFn = compilePartFunction({
    name: 'hct',
    args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none'],
    steps: mt.hctSteps,
    outExpr: hctCoreCall,
  }, pool);
  return {
    helpers: [...fixedCpsFns, hctCoreFn],
    byPart: new Map([['palette-step', paletteStepFn], ['hct', hctFn]]),
  };
}

// Native Chrome @function Solve + CVD Suite: unified kernel pool shared across cvd-sim, apca-text,
// wcag-cvd, and brand-repair (1 copy of Machado matrices, 1 copy of wide-gamut c01/lin/dout,
// 1 unified 4-observer APCA+WCAG luminance helper, 1 shared linear-ray solver, 1 shared APCA aim,
// and evaluate-once typed <color> barriers throughout).
function nativeSolveSuiteFns(pool) {
  const RGB = ['r', 'g', 'b'];
  const sp = 'srgb-linear';
  const X2S = inv(LINEAR_TO_XYZ.srgb);
  const r4 = (x) => (Math.abs(x) < 1e-12 ? 0 : +x.toFixed(4));
  const specs = ['srgb', 'display-p3', 'rec2020'].map((dest) => {
    const isSrgb = dest === 'srgb';
    const D2X = LINEAR_TO_XYZ[dest];
    const OUT = isSrgb ? null : mmul(X2S, D2X);
    const IN = isSrgb ? null : inv(OUT);
    const Y = isSrgb ? WCAG_WEIGHTS : D2X[1].map(r4);
    return {
      dest,
      c01: isSrgb ? 'clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)' : IN.map((row) => `clamp(0,${dot3(row.map(r4), RGB, { dropZero: true })},1)`).join(' '),
      lin: isSrgb ? 'r g b' : OUT.map((row) => `calc(${dot3(row.map(r4), RGB, { dropZero: true })})`).join(' '),
      apw: `calc((${dot3(Y, RGB)})*6.3096e-8)`,
      wy: `calc(${dot3(Y, RGB)})`,
      wab0: `calc(${dot3(Y, RGB, { dropZero: true })}) calc(${dot3([0, Y[1], Y[2]], RGB, { dropZero: true })}) none/1`,
      wf0: `clamp(0,max(b/max(1e-6,2*r),(b - ${Y[0]})/max(1e-6,2*g)),1)`,
    };
  });
  const selT = (k, prop = '--gamut-target') => selectIf(prop, specs.map((s) => [s.dest, s[k]]), 'srgb');
  const obsRow = (m) => m.map((row, i) => {
    const delta = row.map((v, j) => +(v - Number(i === j)).toFixed(6));
    return `calc(${RGB[i]} + var(--s)*(${dot3(delta, RGB)}))`;
  }).join(' ');
  const rgb = (src, chs, s = sp, al = '1') => (s === 'oklab' || s === 'oklch'
    ? `${s}(from ${src} ${chs.join(' ')}/${al})`
    : `color(from ${src} ${s} ${chs.join(' ')}/${al})`);
  const mix = (a, b, s = sp) => `color-mix(in ${s},${a},${b})`;
  const pos = (x) => `max(0,sign(${x}))`;
  const pack3 = (vs) => {
    const ms = [[vs[0].v, 'none', '0'], ['none', vs[1].v, '0'], ['none', 'none', `calc(2*(${vs[2].v}))`]];
    const [a, b, c] = vs.map((x, i) => rgb(x.s, ms[i]));
    return mix(mix(a, b), c);
  };
  const join = (a, al, b, bl) => mix(rgb(a, al), rgb(b, bl));
  const softCh = (c) => `max(.00448,${c},.00448 + .741*${c},.00348 + .83*${c})`;
  const PW = 'pow(max(0,r),2*alpha) pow(max(0,g),2*alpha) pow(max(0,b),2*alpha)/alpha';
  const powA = (src) => `color(from ${src} ${sp} ${PW})`;
  const powE = (src, h) => powA(rgb(src, RGB, sp, h));
  const BLACK_THR = +((1 + (APCA_SOFT_CLAMP.blackY ** 0.57)) / 2).toPrecision(6);

  // 1. Unified Machado CVD + wide-gamut c01 kernel (k=0: c01/1; k=1,2,3: protan/deutan/tritan + c01/alpha)
  const fnCvd = compileHelperFunction({
    fnName: '--gamut--fn-cvd',
    args: ['--c <color>: transparent', '--s <number>: 1', '--k: 1', '--t: srgb'],
    steps: [
      { name: '--m', expr: `if(style(--k:1):${obsRow(MACHADO_MATRICES.protan)}/alpha;style(--k:2):${obsRow(MACHADO_MATRICES.deutan)}/alpha;style(--k:3):${obsRow(MACHADO_MATRICES.tritan)}/alpha;else:r g b/1)` },
      { name: '--c1', expr: `if(style(--t:display-p3):${specs[1].c01}/alpha;style(--t:rec2020):${specs[2].c01}/alpha;else:clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/alpha)` },
    ],
    result: `color(from color(from var(--c) ${sp} var(--m)) ${sp} var(--c1))`,
    returnType: '<color>',
  });

  // 2. Unified wide-gamut destLin (o=0) & destOut (o=1) kernel
  const fnLin = compileHelperFunction({
    fnName: '--gamut--fn-lin',
    args: ['--c', '--o: 0'],
    steps: [{ name: '--l', expr: selT('lin') }],
    result: `if(style(--o:1):if(style(--gamut-target:display-p3):color(from var(--c) ${sp} var(--l)/1);style(--gamut-target:rec2020):color(from var(--c) ${sp} var(--l)/1);else:color(from var(--c) srgb clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1));else:color(from var(--c) ${sp} var(--l)/alpha))`,
    returnType: '<color>',
  });

  // 3. Unified 4-observer APCA (m=0: 3-lane soft, m=1: 1-lane soft) + WCAG (m=2: 3-lane, m=3: 1-lane) luminance kernel
  const apEnc = (src) => `color(from ${src} srgb clamp(0,1055*r - .055,1054.945) clamp(0,1055*g - .055,1054.945) clamp(0,1055*b - .055,1054.945)/1)`;
  const obsC = (k) => `--gamut--fn-cvd(var(--cl),var(--s),${k},var(--gamut-target))`;
  const apObs = (src, msk) => `color(from ${apEnc(src)} ${sp} ${msk}/1)`;
  const wcObs = (src, msk) => `color(from ${src} ${sp} ${msk}/1)`;
  const softWrap = (src) => `color(from ${src} ${sp} ${RGB.map(softCh).join(' ')}/1)`;
  const fnLo = compileHelperFunction({
    fnName: '--gamut--fn-lo',
    args: ['--c <color>: transparent', '--s <number>: 1', '--m: 0'],
    steps: [
      { name: '--cl', param: true, syntax: '<color>', expr: '--gamut--fn-lin(var(--c),0)' },
      { name: '--aw', expr: selT('apw') },
      { name: '--wy', expr: selT('wy') },
    ],
    result: `if(style(--m:1):${softWrap(apObs(obsC(3), 'var(--aw) 0 0'))};style(--m:2):${mix(mix(wcObs('var(--c)', 'var(--wy) none 0'), wcObs(obsC(1), 'none var(--wy) 0')), wcObs(obsC(2), 'none none calc(2*var(--wy))'))};style(--m:3):${wcObs(obsC(3), 'var(--wy) 0 0')};else:${softWrap(mix(mix(apObs('var(--c)', 'var(--aw) none 0'), apObs(obsC(1), 'none var(--aw) 0')), apObs(obsC(2), 'none none calc(2*var(--aw))')))})`,
    returnType: '<color>',
  });

  // 4. Shared APCA inverse-power + linear-toe aim kernel (used by apca-text & brand-repair)
  const fnAim = compileHelperFunction({
    fnName: '--gamut--fn-aim',
    args: ['--src <color>: transparent', '--q <number>: 0'],
    steps: [
      { name: '--p1', param: true, syntax: '<color>', expr: powA(`color(from var(--src) ${sp} r g b/calc(.235 + .09*alpha))`) },
      { name: '--sh', param: true, syntax: '<color>', expr: `color(from var(--p1) ${sp} calc(r + sign(alpha - .3)*var(--q)) calc(g + sign(alpha - .3)*var(--q)) calc(b + sign(alpha - .3)*var(--q))/calc(.8418 - .0354*sign(alpha - .3)))` },
      { name: '--p2', param: true, syntax: '<color>', expr: powA('var(--sh)') },
    ],
    result: `color(from var(--p2) ${sp} max(0,r - .2618*max(0,.022 - r)) max(0,g - .2618*max(0,.022 - g)) max(0,b - .2618*max(0,.022 - b))/calc(.75 - .25*sign(alpha - .84)))`,
    returnType: '<color>',
  });

  // 5. Shared 4-observer linear-ray inverter + fromNeutral + destOut kernel (used by apca-text & wcag-cvd)
  const wflpBody = RGB.map((c) => `calc(${c} + (2*alpha - 1)*(1 - 2*${c}))`).join(' ') + '/1';
  const invRay = (qVar, bSrc, lane) => ({ s: mix(qVar, rgb(bSrc, ['none', 'none', lane])), v: 'var(--wf0)' });
  const cands = [0, 1, 2, 3].map((i) => invRay(`var(--q${i})`, i < 3 ? 'var(--l0)' : 'var(--l1)', i < 3 ? RGB[i] : 'r'));
  const u012 = pack3(cands.slice(0, 3));
  const wcKeep = rgb(join(
    mix(pack3([0, 1, 2].map((i) => ({ s: `var(--q${i})`, v: 'calc(2*r)' }))), 'var(--rl0)'),
    ['min(r,g,b)', 'none', '0'],
    mix(rgb('var(--q3)', ['calc(2*r)', '0', '0']), 'var(--rl1)'),
    ['none', 'r', '0'],
  ), ['min(1,sign(min(r,g) - .5) + 1)', '0', '0']);
  const uTri = pack3([{ s: u012, v: 'min(r,g,b)' }, cands[3], { s: 'var(--kp)', v: 'r' }]);
  const fnRay = compileHelperFunction({
    fnName: '--gamut--fn-ray',
    args: [
      '--seed <color>: transparent', '--pole <color>: transparent',
      '--l0 <color>: transparent', '--l1 <color>: transparent',
      '--keep <color>: transparent', '--s <number>: 1',
      '--rl0 <color>: transparent', '--rl1 <color>: transparent', '--wk: 0',
    ],
    steps: [
      { name: '--wf', param: true, expr: wflpBody },
      { name: '--wb', param: true, expr: selT('wab0') },
      { name: '--wf0', param: true, expr: selT('wf0') },
      { name: '--ln', param: true, expr: selT('lin') },
      { name: '--pd', param: true, syntax: '<color>', expr: rgb('var(--pole)', ['none', 'none', 'none'], sp, 'calc(.5 + .5*r)') },
      { name: '--ox', param: true, syntax: '<color>', expr: `color(from color(from ${mix(rgb('var(--seed)', RGB, sp, 'none'), 'var(--pd)')} ${sp} var(--wf)) ${sp} calc(.5*r) calc(.5*g) calc(.5*b)/1)` },
      { name: '--ol', param: true, syntax: '<color>', expr: `color(from var(--ox) ${sp} var(--ln)/alpha)` },
      { name: '--q0', param: true, syntax: '<color>', expr: `color(from var(--ox) ${sp} var(--wb))` },
      { name: '--q1', param: true, syntax: '<color>', expr: `color(from --gamut--fn-cvd(var(--ol),var(--s),1,var(--gamut-target)) ${sp} var(--wb))` },
      { name: '--q2', param: true, syntax: '<color>', expr: `color(from --gamut--fn-cvd(var(--ol),var(--s),2,var(--gamut-target)) ${sp} var(--wb))` },
      { name: '--q3', param: true, syntax: '<color>', expr: `color(from --gamut--fn-cvd(var(--ol),var(--s),3,var(--gamut-target)) ${sp} var(--wb))` },
      { name: '--kp', param: true, expr: `if(style(--wk:1):${wcKeep};else:var(--keep))` },
      { name: '--u', param: true, syntax: '<color>', expr: rgb(uTri, ['max(min(r,g),b)', '0', '0']) },
      { name: '--ub', expr: rgb('var(--u)', ['none', 'none', 'r']) },
    ],
    result: `--gamut--fn-lin(color(from ${mix(rgb(mix(
      rgb(mix(rgb('var(--ox)', ['r', 'g', 'none']), 'var(--ub)'), ['calc(2*r*b)', 'calc(2*g*b)', 'none']),
      rgb(mix(rgb('var(--ox)', ['b', 'none', 'none']), 'var(--ub)'), ['none', 'none', 'calc(2*r*b)']),
    ), RGB, sp, 'none'), 'var(--pd)')} ${sp} var(--wf)),1)`,
    returnType: '<color>',
  });

  // 6. --gamut-cvd-sim (reuses --gamut--fn-cvd! Converts input to srgb-linear first to avoid 8-bit rgb() quantization)
  const cvdGate = (k, ch) => mix(
    `color(from --gamut--fn-cvd(var(--in),var(--s),${k},srgb) ${sp} r g b/none)`,
    `color(from var(--w) ${sp} none none none/${ch})`,
  );
  const cvdSimFn = compilePartFunction({
    name: 'cvd-sim',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-cvd none', '--gamut-severity none'],
    steps: [
      { name: '--s', expr: 'clamp(0,var(--gamut-severity,1),1)' },
      { name: '--in', expr: `color(from var(--gamut-in,black) ${sp} r g b/1)` },
      { name: '--w', expr: `color(from var(--gamut-cvd,color(${sp} 0 1 0)) ${sp} r g b/1)` },
    ],
    outExpr: `color(from ${mix(rgb(mix(mix(cvdGate(1, 'r'), cvdGate(2, 'g')), cvdGate(3, 'b')), RGB, sp, 'none'), rgb('var(--gamut-in,black)', ['none', 'none', 'none'], sp, 'calc(.5 + .5*alpha)'))} ${sp} r g b/calc(2*alpha - 1))`,
  }, pool);

  // 7. --gamut-apca-text (direct, zero extra wrapper fn; reuses shared ev-t*, fn-cvd, fn-lo, fn-aim, fn-ray)
  const neg3 = (p) => rgb(p, ['calc(-1*r)', 'calc(-1*g)', 'calc(-1*b)']);
  const neg1 = (p) => rgb(p, ['calc(-1*r)', '0', '0']);
  const pass3 = (p) => rgb(p, RGB.map((c) => `calc(sign(2*${c} - var(--q)) + 1)`));
  const pass1 = (p) => rgb(p, [`calc(sign(2*r - var(--q)) + 1)`, '0', '0']);
  const apLimCh = (c) => `calc(${c} + (2*alpha - 1)*(1 - 1.88*${c} - .12*sqrt(${c})))`;
  const rangeExpr = (y0, y1) => rgb(mix(rgb(y0, ['min(r,g,b)', 'max(r,g,b)', 'none']), rgb(y1, ['none', 'none', 'r'])), ['min(r,b)', 'max(g,b)', '0']);
  const poleFromExt = (ext) => rgb(mix(rgb(powE(rgb(ext, ['r', '0', '0']), '.28'), ['r', '0', '0']), rgb(powE(rgb(ext, ['g', '0', '0']), '.325'), ['r', '0', '0'])), [pos(`${BLACK_THR} - r`), '0', '0']);
  const apcaFn = compilePartFunction({
    name: 'apca-text',
    args: ['--gamut-bg', '--gamut-fg none', '--gamut-lc none', '--gamut-severity none'],
    registers: [
      { name: '--bg', syntax: '<color>', initial: 'transparent' },
      { name: '--sd', syntax: '<color>', initial: 'transparent' },
      { name: '--y0', syntax: '<color>', initial: 'transparent' },
      { name: '--y1', syntax: '<color>', initial: 'transparent' },
      { name: '--f0', syntax: '<color>', initial: 'transparent' },
      { name: '--f1', syntax: '<color>', initial: 'transparent' },
      { name: '--pl', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: '--s', expr: 'clamp(0,var(--gamut-severity,1),1)' },
      { name: '--lc', expr: 'var(--gamut-lc,60)' },
      { name: '--q', expr: 'calc(max(.1,var(--lc)/100 + .027)/1.14)' },
      { name: '--bg', expr: '--gamut--fn-cvd(var(--gamut-bg,#12161e),0,0,var(--gamut-target))' },
      { name: '--sd', expr: '--gamut--fn-cvd(var(--gamut-fg,#eb2d2d),0,0,var(--gamut-target))' },
      { name: '--y0', expr: '--gamut--fn-lo(var(--bg),var(--s),0)' },
      { name: '--y1', expr: '--gamut--fn-lo(var(--bg),var(--s),1)' },
      { name: '--f0', expr: '--gamut--fn-lo(var(--sd),var(--s),0)' },
      { name: '--f1', expr: '--gamut--fn-lo(var(--sd),var(--s),1)' },
      { name: '--pl', expr: poleFromExt(rangeExpr('var(--y0)', 'var(--y1)')) },
      { name: '--pd', expr: rgb('var(--pl)', ['none', 'none', 'none'], sp, 'calc(.5 + .5*r)') },
      { name: '--l0', expr: rgb(`--gamut--fn-aim(${mix(rgb('var(--y0)', RGB, sp, 'none'), 'var(--pd)')},var(--q))`, RGB.map(apLimCh)) },
      { name: '--l1', expr: rgb(`--gamut--fn-aim(${mix(rgb('var(--y1)', RGB, sp, 'none'), 'var(--pd)')},var(--q))`, [apLimCh('r'), '0', '0']) },
      { name: '--d3', expr: mix(powE('var(--y0)', '.28'), neg3(powE('var(--f0)', '.285'))) },
      { name: '--l3', expr: mix(powE('var(--f0)', '.31'), neg3(powE('var(--y0)', '.325'))) },
      { name: '--d1', expr: mix(powE('var(--y1)', '.28'), neg1(powE('var(--f1)', '.285'))) },
      { name: '--k1', expr: mix(powE('var(--f1)', '.31'), neg1(powE('var(--y1)', '.325'))) },
      { name: '--kp', expr: rgb(join(mix(pass3('var(--d3)'), pass3('var(--l3)')), ['sign(min(r,g,b))', 'none', '0'], mix(pass1('var(--d1)'), pass1('var(--k1)')), ['none', 'sign(r)', '0']), [`calc(1 - (1 - min(r,g))*${pos('var(--lc)')})`, '0', '0']) },
    ],
    outExpr: `color-mix(in ${sp},--gamut--fn-ray(var(--sd),var(--pl),var(--l0),var(--l1),var(--kp),var(--s)) 100%,color-mix(in ${sp},var(--gamut-bg,#12161e),var(--gamut-fg,#eb2d2d)) 0%)`,
  }, pool);

  // 8. --gamut-wcag-cvd (direct, zero extra wrapper fn; reuses shared ev-t*, fn-cvd, fn-lo, fn-ray)
  const wlimCh = (c) => `calc((2*alpha - 1)*(1.05 - (${c} + .05)*var(--r)) + (2 - 2*alpha)*((${c} + .05)/var(--r) - .05))`;
  const wlimOf = (src, dir) => rgb(mix(rgb(src, RGB, sp, 'none'), dir), RGB.map(wlimCh));
  const wcagFn = compilePartFunction({
    name: 'wcag-cvd',
    args: ['--gamut-bg', '--gamut-fg none', '--gamut-ratio none', '--gamut-severity none'],
    registers: [
      { name: '--bg', syntax: '<color>', initial: 'transparent' },
      { name: '--b0', syntax: '<color>', initial: 'transparent' },
      { name: '--b1', syntax: '<color>', initial: 'transparent' },
      { name: '--pl', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: '--s', expr: 'clamp(0,var(--gamut-severity,1),1)' },
      { name: '--r', expr: 'max(1,var(--gamut-ratio,4.5))' },
      { name: '--bg', expr: '--gamut--fn-cvd(var(--gamut-bg,#12161e),0,0,var(--gamut-target))' },
      { name: '--sd', expr: '--gamut--fn-cvd(var(--gamut-fg,#eb2d2d),0,0,var(--gamut-target))' },
      { name: '--b0', expr: '--gamut--fn-lo(var(--bg),var(--s),2)' },
      { name: '--b1', expr: '--gamut--fn-lo(var(--bg),var(--s),3)' },
      { name: '--pl', expr: rgb(mix(rgb('var(--b0)', ['min(r,g,b)', 'max(r,g,b)', 'none']), rgb('var(--b1)', ['none', 'none', 'r'])), [pos('1.05/(max(g,b) + .05) - 20*min(r,b) - 1'), '0', '0']) },
      { name: '--pd', expr: rgb('var(--pl)', ['none', 'none', 'none'], sp, 'calc(.5 + .5*r)') },
      { name: '--rd', expr: rgb('var(--pl)', ['none', 'none', 'none'], sp, 'calc(1 - .5*r)') },
      { name: '--l0', expr: wlimOf('var(--b0)', 'var(--pd)') },
      { name: '--l1', expr: wlimOf('var(--b1)', 'var(--pd)') },
      { name: '--rl0', expr: wlimOf('var(--b0)', 'var(--rd)') },
      { name: '--rl1', expr: wlimOf('var(--b1)', 'var(--rd)') },
    ],
    outExpr: `color-mix(in ${sp},--gamut--fn-ray(var(--sd),var(--pl),var(--l0),var(--l1),transparent,var(--s),var(--rl0),var(--rl1),1) 100%,color-mix(in ${sp},var(--gamut-bg,#12161e),var(--gamut-fg,#eb2d2d)) 0%)`,
  }, pool);

  // 9. --gamut-brand-repair (direct + 1 tiny fn-brp helper so 0 Blink cycles & 12 fewer fn calls!)
  const taper = 'min(1,2.2*min(l,1 - l))';
  const brandPose = (chr, pose) => rgb(
    mix(rgb(rgb(pose, ['calc(r*r*r)', 'calc(r*r*r)', 'calc(r*r*r)'], sp, 'calc(.5 + .5*g)'), ['l', 'none', 'none'], 'oklch', 'alpha'), chr, 'oklch'),
    ['l', `calc(c*${taper})`, 'calc(h + 16.875*(2*alpha - 1))'],
    'oklch',
  );
  const invOklab = (src) => rgb(src, ['calc(1 - l)', 'calc(-1*a)', 'calc(-1*b)'], 'oklab', 'none');
  const exVal = `calc(${pos('var(--sp) - hypot(2*l - 1,2*a,2*b)')}*(sqrt(max(0,var(--sp)*var(--sp) - 4*(a*a + b*b))) - (4*alpha - 3)*(2*l - 1)))`;
  const brExit = (i) => {
    const pSrc = i === 0 ? 'var(--pl)' : `color(from --gamut--fn-cvd(var(--pl),var(--s),${i},var(--gamut-target)) ${sp} var(--ln)/alpha)`;
    const cSrc = i === 0 ? 'var(--cl)' : `color(from --gamut--fn-cvd(var(--cl),var(--s),${i},var(--gamut-target)) ${sp} var(--ln)/alpha)`;
    return rgb(mix(cSrc, invOklab(pSrc), 'oklab'), i % 2 ? ['none', exVal, '0'] : [exVal, 'none', '0'], 'oklab');
  };
  const fnBro = compileHelperFunction({
    fnName: '--gamut--fn-bro',
    args: ['--pr <color>: transparent', '--cd <color>: transparent', '--s <number>: 1', '--sp <number>: .163'],
    steps: [
      { name: '--ln', param: true, expr: selT('lin') },
      { name: '--pl', param: true, syntax: '<color>', expr: `color(from var(--pr) ${sp} var(--ln)/alpha)` },
      { name: '--cl', param: true, syntax: '<color>', expr: `color(from var(--cd) ${sp} var(--ln)/alpha)` },
    ],
    result: rgb(mix(
      rgb(mix(brExit(0), brExit(1), 'oklab'), ['max(l,a)', 'none', '0'], 'oklab'),
      rgb(mix(brExit(2), brExit(3), 'oklab'), ['none', 'max(l,a)', '0'], 'oklab'),
      'oklab',
    ), ['0', '0', '0'], 'oklab', 'max(l,a)'),
    returnType: '<color>',
  });
  const brandFn = compilePartFunction({
    name: 'brand-repair',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-bg none', '--gamut-peer none', '--gamut-lc none', '--gamut-sep none', '--gamut-severity none'],
    registers: [
      { name: '--bg', syntax: '<color>', initial: 'transparent' },
      { name: '--pr', syntax: '<color>', initial: 'transparent' },
      { name: '--pl', syntax: '<color>', initial: 'transparent' },
      { name: '--p0', syntax: '<color>', initial: 'transparent' },
      { name: '--st', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: '--s', expr: 'clamp(0,var(--gamut-severity,1),1)' },
      { name: '--lc', expr: 'var(--gamut-lc,60)' },
      { name: '--q', expr: 'calc(max(.1,var(--lc)/100 + .027)/1.14)' },
      { name: '--sp', expr: 'calc(max(0,var(--gamut-sep,.16)) + .003)' },
      { name: '--in', expr: 'var(--gamut-in,#22c55e)' },
      { name: '--c1', expr: `${selT('c01')}/1` },
      { name: '--bg', expr: `color(from var(--gamut-bg,#fff) ${sp} var(--c1))` },
      { name: '--pr', expr: `color(from var(--gamut-peer,#eab308) ${sp} var(--c1))` },
      { name: '--y0', expr: '--gamut--fn-lo(var(--bg),var(--s),0)' },
      { name: '--y1', expr: '--gamut--fn-lo(var(--bg),var(--s),1)' },
      { name: '--ext', expr: rangeExpr('var(--y0)', 'var(--y1)') },
      { name: '--pcol', expr: poleFromExt('var(--ext)') },
      { name: '--raw', expr: `--gamut--fn-aim(${rgb(mix(rgb('var(--ext)', ['r', 'g', 'none']), rgb('var(--pcol)', ['none', 'none', 'r'])), ['calc(r + b*(g - r))', '0', '0'], sp, 'calc(.5 + .5*b)')},var(--q))` },
      { name: '--pl', expr: rgb(rgb('var(--raw)', ['r', 'r', 'r'], sp, 'alpha'), ['l', 'calc(2*alpha - 1)', '0'], 'oklab') },
      { name: '--chr', expr: rgb('var(--in)', ['none', 'c', 'calc(h + 0)'], 'oklch', 'none') },
      { name: '--p0', expr: mix(
        rgb(rgb(mix(rgb('var(--in)', ['l', 'none', 'none'], 'oklab'), rgb('var(--pl)', ['none', 'a', 'l'], 'oklab'), 'oklab'), ['0', '0', '0'], 'oklab', `clamp(.05,l + ${pos('var(--lc)')}*(2*a - 1)*max(0,(2*a - 1)*(.016 + .08*a + .944*b - l)),.98)`), ['alpha', 'none', '0']),
        rgb(rgb(mix(rgb('var(--in)', ['calc((h + 0)/360)', 'none', '0'], 'oklch'), rgb('var(--pr)', ['none', 'calc((h + 0)/360)', '0'], 'oklch'), 'oklch'), ['0', '0', '0'], 'oklch', pos('.5 - mod(l - c + 1,1)')), ['none', 'alpha', '0']),
      ) },
      { name: '--pd', expr: rgb(rgb('var(--pl)', ['0', '0', '0'], 'oklab', 'calc(.5 + .5*a)'), ['none', 'none', 'none'], sp, 'alpha') },
      { name: '--cd', expr: mix(rgb(`color(from ${brandPose('var(--chr)', 'var(--p0)')} ${sp} var(--c1))`, RGB, sp, 'none'), 'var(--pd)') },
      { name: '--off', expr: '--gamut--fn-bro(var(--pr),var(--cd),var(--s),var(--sp))' },
      { name: '--st', expr: rgb(mix(rgb(join('var(--p0)', ['r', 'g', 'none'], 'var(--off)', ['none', 'none', 'alpha']), RGB, sp, 'none'), 'var(--pd)'), ['clamp(0,round(down,(r + (4*alpha - 3)*1.06*b - .05)/.062,1) + 2*alpha - 1,15)', 'g', '0']) },
    ],
    outExpr: `--gamut--fn-lin(color(from ${brandPose('var(--chr)', rgb('var(--st)', ['calc(.05 + r*.062)', 'g', 'b']))} ${sp} var(--c1)),1)`,
  }, pool);

  return {
    helpers: [fnCvd, fnLin, fnLo, fnAim, fnRay, fnBro],
    byPart: new Map([
      ['cvd-sim', cvdSimFn],
      ['apca-text', apcaFn],
      ['wcag-cvd', wcagFn],
      ['brand-repair', brandFn],
    ]),
  };
}

// Native Chrome @function minde-3d: collapses 3 unrolled CNL steps (9.9 KB raw) onto ONE
// typed-<color> step helper + 2 tiny continuations (0 Blink cycles, ~2x faster Chrome runtime).
function nativeMinde3dFn(pool) {
  const sqW = '(var(--wl)*(l - .5)*(l - .5) + a*a + b*b)';
  const tF = 'calc(.5 + .25*l) calc(.25*a) calc(.25*b)/1';
  const tNg = 'calc(1 - l) calc(-1*a) calc(-1*b)/1';
  const evalW = (e) => `color-mix(in oklab,oklab(from ${e} ${tF}),var(--nt))`;
  const projCos = (Wp, nw, sl, tpl) => `oklab(from color-mix(in oklab,color-mix(in oklab,${sl},oklab(from ${Wp} none calc(${sqW}) none/1)),oklab(from color-mix(in oklab,${Wp},${nw}) none none calc(${sqW})/1)) ${tpl})`;
  const uExpr = '(.5 + (l - a)/max(1e-12,8*b))';
  const udTpl = `none none none/calc(.5 + var(--sc)*clamp(-.5,var(--g)*${uExpr},.5))`;
  const dCh = (ch, tpl) => `color(from ${projCos(evalW(`color(from var(--cur) var(--t) ${tpl})`), 'var(--nw)', 'var(--sl)', udTpl)} var(--t) ${ch}/1)`;
  const hmSt = compileHelperFunction({
    fnName: '--gamut--hm-st',
    args: ['--cur <color>: transparent', '--nt <color>: transparent', '--t: srgb', '--wl <number>: 1', '--h <number>: .004', '--sc <number>: 1', '--g <number>: .0044'],
    steps: [
      { name: '--w0', expr: evalW('var(--cur)') },
      { name: '--nw', expr: `oklab(from var(--w0) ${tNg})` },
      { name: '--sl', expr: `oklab(from var(--w0) calc(${sqW}) none none/1)` },
    ],
    result: `color(from color-mix(in var(--t),var(--cur),color-mix(in var(--t),${dCh('alpha none none', 'calc(r + var(--h)) g b/1')},color-mix(in var(--t),${dCh('none alpha none', 'r calc(g + var(--h)) b/1')},${dCh('none none alpha', 'r g calc(b + var(--h))/1')}))) var(--t) clamp(0,2*r - .5,1) clamp(0,2*g - .5,1) clamp(0,2*b - .5,1)/1)`,
    returnType: '<color>',
  });
  const hmK1 = compileHelperFunction({
    fnName: '--gamut--hm-k1',
    args: ['--cur <color>: transparent', '--nt <color>: transparent', '--t: srgb', '--wl <number>: 1'],
    result: '--gamut--hm-st(var(--cur),var(--nt),var(--t),var(--wl))',
    returnType: '<color>',
  });
  const hmK2 = compileHelperFunction({
    fnName: '--gamut--hm-k2',
    args: ['--cur <color>: transparent', '--nt <color>: transparent', '--t: srgb', '--wl <number>: 1'],
    steps: [
      { name: '--et', param: true, syntax: '<color>', expr: '--gamut--hm-st(var(--cur),var(--nt),var(--t),var(--wl))' },
      { name: '--w0', expr: evalW('var(--cur)') },
      { name: '--al', expr: `color(from ${projCos(evalW('var(--et)'), `oklab(from var(--w0) ${tNg})`, `oklab(from var(--w0) calc(${sqW}) none none/1)`, `none none none/calc(.5 + .25*clamp(0,${uExpr},2))`)} var(--t) none none none/alpha)` },
      { name: '--sf', expr: `color(from color-mix(in var(--t),color(from color-mix(in var(--t),var(--et),color(from var(--cur) var(--t) calc(1 - r) calc(1 - g) calc(1 - b)/1)) var(--t) r g b/none),var(--al)) var(--t) calc(.5 + (alpha - .5)*(2*r - 1)) calc(.5 + (alpha - .5)*(2*g - 1)) calc(.5 + (alpha - .5)*(2*b - 1))/1)` },
    ],
    result: 'color(from color-mix(in var(--t),color(from var(--cur) var(--t) calc(.25*r) calc(.25*g) calc(.25*b)/1),var(--sf)) var(--t) clamp(0,8*r - 2,1) clamp(0,8*g - 2,1) clamp(0,8*b - 2,1)/1)',
    returnType: '<color>',
  });
  const mindeFn = compilePartFunction({
    name: 'minde-3d',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-wl none'],
    registers: [
      { name: '--nt', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: GMA_TARGET_PROP, expr: selectIf('--gamut-target', [['srgb', 'srgb'], ['display-p3', 'display-p3'], ['a98-rgb', 'a98-rgb'], ['rec2020', 'rec2020'], ['prophoto-rgb', 'prophoto-rgb']], 'srgb') },
      { name: '--wl', expr: 'var(--gamut-wl,1)' },
      { name: '--nt', expr: 'oklab(from var(--gamut-in) calc(.5 - .25*l) calc(-.25*a) calc(-.25*b)/1)' },
      { name: '--e0', expr: `color(from var(--gamut-in) var(${GMA_TARGET_PROP}) clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)` },
      { name: '--e1', expr: `--gamut--hm-st(var(--e0),var(--nt),var(${GMA_TARGET_PROP}),var(--wl),.14,.8,.14)` },
      { name: '--e2', expr: `--gamut--hm-k1(var(--e1),var(--nt),var(${GMA_TARGET_PROP}),var(--wl))` },
      { name: '--e3', expr: `--gamut--hm-k2(var(--e2),var(--nt),var(${GMA_TARGET_PROP}),var(--wl))` },
    ],
    outExpr: 'color(from color-mix(in srgb-linear,color(from var(--e3) srgb-linear r g b/none),color(from var(--gamut-in) srgb-linear none none none/calc(.5 + alpha/2))) srgb-linear r g b/calc(2*alpha - 1))',
  }, pool);
  return { helpers: [hmSt, hmK1, hmK2], fn: mindeFn };
}

// Native Chrome @function adapt: shares ONE Bradford forward matrix local across cone/toLog/fromLog
// (eliminates 2 duplicate 3x3 Bradford forward matrices, 0 extra @functions!).
function nativeAdaptFn(pool) {
  const fmt = (x, p = 6) => String(+x.toFixed(p)).replace(/^(-?)0\./, '$1.');
  const dotXyz = (row) => row.map((v, j) => {
    const ch = 'xyz'[j], a = fmt(Math.abs(v));
    return j === 0 ? `${v < 0 ? '-' : ''}${a}*${ch}` : `${v < 0 ? ' - ' : ' + '}${a}*${ch}`;
  }).join('');
  const fwd = BRADFORD_FWD.map((r) => `calc(${dotXyz(r)})`).join(' ') + '/1';
  const invR = BRADFORD_INV.map((r) => `calc(${dotXyz(r)})`).join(' ') + '/none';
  const toLog = `color(from color(from var(--gamut-to,${WHITE_POINT_TOKENS['--gamut-d50']}) xyz var(--bf)) xyz calc(log(max(1e-12,x))) calc(log(max(1e-12,y))) calc(log(max(1e-12,z)))/1)`;
  const frLog = `color(from color(from var(--gamut-from,${WHITE_POINT_TOKENS['--gamut-d65']}) xyz var(--bf)) xyz calc(-1*log(max(1e-12,x))) calc(-1*log(max(1e-12,y))) calc(-1*log(max(1e-12,z)))/1)`;
  const gain = `color(from color-mix(in xyz,${toLog},${frLog}) xyz calc(exp(2*x)) calc(exp(2*y)) calc(exp(2*z))/1)`;
  const sp = 'color(from color-mix(in xyz,var(--c),var(--g)) xyz calc(2*x*x) calc(2*y*y) calc(2*z*z)/1)';
  const sm = 'color(from color-mix(in xyz,var(--c),color(from var(--g) xyz calc(-1*x) calc(-1*y) calc(-1*z)/1)) xyz calc(-2*x*x) calc(-2*y*y) calc(-2*z*z)/1)';
  const xyzOut = `color(from color-mix(in xyz,${sp},${sm}) xyz ${invR})`;
  return compilePartFunction({
    name: 'adapt',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-from none', '--gamut-to none'],
    steps: [
      { name: '--bf', expr: fwd },
      { name: '--c', expr: 'color(from var(--gamut-in,black) xyz var(--bf))' },
      { name: '--g', expr: gain },
    ],
    outExpr: `color(from color-mix(in xyz,${xyzOut},color(from var(--gamut-in,black) xyz none none none/calc(.5 + .5*alpha))) xyz x y z/calc(2*alpha - 1))`,
  }, pool);
}

export function compileFunctionsBundle({ coreFnCss, gradientMapper, pool, FUNCTIONS }) {
  const mixDirect = mixDirectFunctions(pool);
  const paletteNative = nativePaletteFns(pool);
  const okhslDirect = okhslDirectFunctions(pool);
  const hdrDirect = hdrDirectFunctions(pool);
  const mindeNative = nativeMinde3dFn(pool);
  const solveDirect = solveDirectFunctions(pool);
  const solveNative = nativeSolveSuiteFns(pool);
  const ccNative = nativeContrastColorFn(pool);
  const lutNative = nativeLutFns(pool);
  const spDirect = softProofDirectFunctions(pool);
  const s3Direct = spectral31DirectFunctions(pool);
  const c2kNative = nativeCiede2000FitFn(pool);
  const cam16Native = nativeCam16FitFn(pool);
  const zcamNative = nativeZcamSuiteFns(pool);
  const metricsNative = nativeMetricsFns(pool);

  const directByPart = new Map([
    ...coreSmallDirectFunctions(pool),
    ['readable-text', nativeReadableTextFn(pool)],
    ['contrast-color', ccNative.fn],
    ...mixDirect.byPart,
    ['color-layers', layersDirectFunction(pool)],
    ...paletteNative.byPart,
    ...okhslDirect.byPart,
    ...hdrDirect.byPart,
    ['hdr-tone', nativeHdrToneFn(pool)],
    ...zcamNative.byPart,
    ['device-cmyk', cmykDirectFunction(pool)],
    ['kelvin', kelvinDirectFunction(pool)],
    ['adapt', nativeAdaptFn(pool)],
    ['icc-cmyk', iccCmykDirectFunction(pool)],
    ...lutNative.byPart,
    ...metricsNative,
    ['minde-3d', mindeNative.fn],
    ['ciede2000-fit', c2kNative.fn],
    ['cam16-fit', cam16Native.fn],
    ['paint-unmix', solveDirect.byPart.get('paint-unmix')],
    ...solveNative.byPart,
    ['spectral-31', s3Direct.spectral31Fn],
    ['soft-proof', spDirect.softProofFn],
  ]);

  const helpersBefore = {
    'contrast-color': ccNative.helpers,
    'lut-cine': lutNative.helpers,
    'palette-step': paletteNative.helpers,
    'zcam': zcamNative.helpers,
    'ciede2000-fit': c2kNative.helpers,
    'cam16-fit': cam16Native.helpers,
    'cvd-sim': solveNative.helpers,
    'minde-3d': mindeNative.helpers,
    ...mixDirect.helpersBefore,
    ...okhslDirect.helpersBefore,
    ...hdrDirect.helpersBefore,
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
