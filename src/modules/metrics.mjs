// Zero-animation, zero-font, 0-frame numeric color metrics in CSS alone:
//   .delta-e          Sharma, Wu & Dalal (2005) CIEDE2000 (--gamut-de2000), OkLab ΔE (--gamut-deok), CIE76 (--gamut-de76)
//   .contrast-score   WCAG 2.2 contrast ratio (--gamut-wcag, 1..21) and signed APCA W3 0.0.98G-4g (--gamut-apca, -108..106)
// Both read standard CSS <color> inputs (--gamut-a / --gamut-b, or --gamut-fg / --gamut-bg), compute in pooled
// inherits:false <color> registers, and publish numbers synchronously:
//   - directly on the element itself (and inside @function) where CSS if() parses
//   - on ::before (with WebKit 0-frame anchor resume) and child elements via @container style() across all 3 engines.
import { IF_SUPPORTS, NOT_IF_SUPPORTS, WCAG_WEIGHTS, evalApcaLc } from './common.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from './cam16-fit-hw.mjs';
import { compileHelperFunction, compilePartClass, compilePartFunction, schedulePartIr, selectIf } from './part-ir.mjs';

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const G7 = 6103515625; // 25^7
const RAD = 'pi / 180';

// Reference JS implementations (Sharma 2005 CIEDE2000, CSS Color 4 §20.3 OkLab ΔE, CIE76, WCAG 2.2, APCA W3 0.0.98G-4g)
export function ciede2000Js([L1, a1, b1], [L2, a2, b2]) {
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
  const Cb = (C1 + C2) / 2, Cb7 = Cb ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cb7 / (Cb7 + G7)));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  const h1p = C1p === 0 ? 0 : (Math.atan2(b1, a1p) * 180 / Math.PI + 360) % 360;
  const h2p = C2p === 0 ? 0 : (Math.atan2(b2, a2p) * 180 / Math.PI + 360) % 360;
  const dLp = L2 - L1, dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    const diff = h2p - h1p;
    dhp = Math.abs(diff) <= 180 ? diff : diff > 180 ? diff - 360 : diff + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * Math.PI) / 360);
  const Lbp = (L1 + L2) / 2, Cbp = (C1p + C2p) / 2;
  let Hbp;
  if (C1p * C2p === 0) Hbp = h1p + h2p;
  else if (Math.abs(h1p - h2p) <= 180) Hbp = (h1p + h2p) / 2;
  else Hbp = h1p + h2p < 360 ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;
  const T = 1 - 0.17 * Math.cos(((Hbp - 30) * Math.PI) / 180)
    + 0.24 * Math.cos((2 * Hbp * Math.PI) / 180)
    + 0.32 * Math.cos(((3 * Hbp + 6) * Math.PI) / 180)
    - 0.2 * Math.cos(((4 * Hbp - 63) * Math.PI) / 180);
  const dTheta = 30 * Math.exp(-(((Hbp - 275) / 25) ** 2));
  const Cbp7 = Cbp ** 7;
  const RC = 2 * Math.sqrt(Cbp7 / (Cbp7 + G7));
  const lm50 = (Lbp - 50) ** 2;
  const SL = 1 + (0.015 * lm50) / Math.sqrt(20 + lm50);
  const SC = 1 + 0.045 * Cbp;
  const SH = 1 + 0.015 * Cbp * T;
  const RT = -Math.sin((2 * dTheta * Math.PI) / 180) * RC;
  const tL = dLp / SL, tC = dCp / SC, tH = dHp / SH;
  return Math.sqrt(Math.max(0, tL * tL + tC * tC + tH * tH + RT * tC * tH));
}

export function evalContrastScoreJs(fgSrgb, bgSrgb) {
  const toLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const fgL = fgSrgb.map((v) => toLin(clamp01(v))), bgL = bgSrgb.map((v) => toLin(clamp01(v)));
  const yf = WCAG_WEIGHTS[0] * fgL[0] + WCAG_WEIGHTS[1] * fgL[1] + WCAG_WEIGHTS[2] * fgL[2];
  const yb = WCAG_WEIGHTS[0] * bgL[0] + WCAG_WEIGHTS[1] * bgL[1] + WCAG_WEIGHTS[2] * bgL[2];
  const wcag = (Math.max(yf, yb) + 0.05) / (Math.min(yf, yb) + 0.05);
  return { wcag, apca: evalApcaLc(fgSrgb, bgSrgb) };
}

export function readbackFunctions() {
  const split = (loFn, hiFn, base) =>
    `calc(${loFn}(color(from var(--p) srgb-linear mod(r, ${base}) 0 0 / 1)) + ${hiFn}(color(from var(--p) srgb-linear round(down, r / ${base}) 0 0 / 1)) * ${base})`;
  return [
    compileHelperFunction({
      fnName: '--gamut--rb-d2',
      args: ['--c <color>'],
      returnType: '<number>',
      result: 'if(style(--c: color(srgb-linear 1 0 0)): 1; style(--c: color(srgb-linear 2 0 0)): 2; style(--c: color(srgb-linear 3 0 0)): 3; else: 0)',
    }),
    compileHelperFunction({
      fnName: '--gamut--rb-r4',
      args: ['--p <color>'],
      returnType: '<number>',
      result: split('--gamut--rb-d2', '--gamut--rb-d2', 4),
    }),
    compileHelperFunction({
      fnName: '--gamut--rb-r8',
      args: ['--p <color>'],
      returnType: '<number>',
      result: split('--gamut--rb-r4', '--gamut--rb-r4', 16),
    }),
    compileHelperFunction({
      fnName: '--gamut--rb-r12',
      args: ['--p <color>'],
      returnType: '<number>',
      result: split('--gamut--rb-r8', '--gamut--rb-r4', 256),
    }),
  ].join('\n');
}

// Helper: serialize emitBitReadback() rules to CSS strings
export function formatBitReadbackCss(rb, { cls, emitIf = true, extraIfDecls = [] } = {}) {
  const out = [];
  if (rb.hostDecls.length) {
    out.push(`${cls} { ${rb.hostDecls.map((d) => `${d.name}: ${d.expr};`).join(' ')} }`);
  }
  if (emitIf && (rb.ifDecls.length || extraIfDecls.length)) {
    const all = [...rb.ifDecls, ...extraIfDecls];
    out.push(`${IF_SUPPORTS} {\n  ${cls} { ${all.map((d) => `${d.name}: ${d.expr};`).join(' ')} }\n}`);
  }
  for (const fb of rb.fallbackBlocks) {
    const rules = fb.rules ?? [fb];
    const body = rules.map((r) => {
      const decls = (r.decls ?? []).map((d) => `${d.name}: ${d.expr};`).join(' ');
      const cbs = (r.blocks ?? []).map((b) => `${b.at} { ${b.decls.map((d) => `${d.name}: ${d.expr};`).join(' ')} }`).join('\n    ');
      return `${r.selector} {\n    ${decls}\n    ${cbs}\n  }`;
    }).join('\n  ');
    out.push(fb.at ? `${fb.at} {\n  ${body}\n}` : body);
  }
  return out;
}

// Resolve the packed color once. Re-reading the registered value for
// each RHS forces Firefox to serialize it once per bit.
export function readbackSource(resVar, space) {
  return `${resVar} ${space} ${space.startsWith('xyz') ? 'x y z' : 'r g b'}`;
}

// Helper: emit 0-frame synchronous self-masked binary bit decode for one or more channels of a registered <color> register
// (alpha = 1 on both live values and initial-value). Putting resProp on both LHS and RHS of style() eliminates any separate
// sentinel @property, cuts 2-hop space conversions, and guarantees live invalidation in WebKit 26.4 (StyleScopeRuleSets.cpp:402).
// Uses mod(ch, 2W) - (W - 1) (and MSB ch - (W - 1) when unshared) to avoid round(down, ch / W, 1), and
// radix-4 @functions (--gamut--rb-d2/r4/r8/r12) where if()/@function parse (Chrome).
export function emitBitReadback({ cls, resProp, resVar, specs, space = 'srgb-linear', targets = null, emitIf = true, useFn = false, bitPrefix = null, probePrefix = null, extraChildDecls = [] }) {
  const prop = resProp ?? resVar.replace(/^var\((--[^,)]+)\)$/, '$1');
  const source = readbackSource(resVar, space);
  const hostDecls = probePrefix && !useFn ? [{ name: probePrefix, expr: source }] : [];
  const probeHead = hostDecls.length ? `var(${probePrefix})` : source;
  const ifDecls = [];
  const containerBlocks = [];
  const childTargets = targets ?? `${cls} > :not(${cls})`;
  const childCalcDecls = [];
  const bitTag = cls.replace(/^\./, '').replace(/[^a-z0-9-]+/gi, '');
  let slot = 0;
  for (const { outProp, bits, min = 0, max, chExpr, rawInt = false, formatExpr } of specs) {
    const levels = (1 << bits) - 1;
    const scale = max !== undefined ? (max - min) / levels : 1;
    const scaleStr = scale === 1 ? '' : `${String(+scale.toPrecision(7)).replace(/^(-?)0\./, '$1.')} * `;
    const qExpr = rawInt ? chExpr : `clamp(0, round(${chExpr}, 1), ${levels})`;
    const childTerms = [];
    const ifTerms = [];
    for (let k = 0; k < bits; k++) {
      const w = 1 << k;
      const bit = k === 0 ? `mod(${qExpr}, 2)`
        : (k === bits - 1 && !bitPrefix) ? `calc(${qExpr} - ${w - 1})`
          : `calc(mod(${qExpr}, ${w * 2}) - ${w - 1})`;
      const probe = `color(from ${probeHead} / ${bit})`;
      const cond = `style(${prop}: ${probe})`;
      const bitVar = bitPrefix ? `${bitPrefix}-${chExpr}${k}` : `--gamut--${bitTag}-b${slot++}`;
      containerBlocks.push({ at: `@container ${cond}`, decls: [{ name: bitVar, expr: String(w) }] });
      childTerms.push(`var(${bitVar}, 0)`);
      if (emitIf && !useFn) ifTerms.push(`if(${cond}: ${w}; else: 0)`);
    }
    const base = min === 0 ? '' : `${min} + `;
    const wrap = (sum) => (formatExpr ? `calc(${formatExpr(`(${sum})`)})` : `calc(${base}${scaleStr}(${sum}))`);
    if (emitIf) {
      if (useFn) {
        const srcLin = space === 'srgb-linear'
          ? (qExpr === 'r' ? resVar : `color(from ${resVar} srgb-linear calc(${qExpr}) 0 0 / 1)`)
          : `color(from color(from ${resVar} ${space} 0 0 0 / calc(${qExpr} / ${levels})) srgb-linear calc(round(alpha * ${levels}, 1)) 0 0 / 1)`;
        const nib = bits <= 2 ? `--gamut--rb-d2(${srcLin})`
          : bits <= 4 ? `--gamut--rb-r4(${srcLin})`
            : bits <= 8 ? `--gamut--rb-r8(${srcLin})`
              : bits <= 12 ? `--gamut--rb-r12(${srcLin})`
                : `--gamut--rb-r12(color(from ${srcLin} srgb-linear mod(r, 4096) 0 0 / 1)) + --gamut--rb-d2(color(from ${srcLin} srgb-linear round(down, r / 4096) 0 0 / 1)) * 4096`;
        const ifVal = !formatExpr && min === 0 && scale === 1 && bits <= 12 ? nib : wrap(nib);
        ifDecls.push({ name: outProp, expr: ifVal });
      } else {
        ifDecls.push({ name: outProp, expr: wrap(ifTerms.join(' + ')) });
      }
    }
    childCalcDecls.push({ name: outProp, expr: wrap(childTerms.join(' + ')) });
  }
  const childRule = {
    selector: childTargets,
    decls: [...childCalcDecls, ...extraChildDecls],
    blocks: containerBlocks,
  };
  const fallbackBlocks = emitIf ? [{ at: NOT_IF_SUPPORTS, rules: [childRule] }] : [childRule];
  return { hostDecls, ifDecls, childRule, containerBlocks, fallbackBlocks };
}

// Collapsed Sharma (2005) CIEDE2000 + OkLab ΔE + CIE76 (0 extra @property registers, 6.4e-14 max error):
//   - Direct `lab(from A/B ...)` without p1/p2/gl hops, scaling a', b' by 1000 inside `q1`/`q2` (kept past Chrome's
//     powerless-hue threshold) so `color-mix(in lch shorter hue, q1, q2)` computes exact `(1000*Cbp, Hbp)` in hardware.
//   - Single `tSH` lch hop fuses `SH`, `sin(dhp/2)/SH` (via `4*l - h = h2' - Hbp`), and `RT`, with `h = 0` so
//     reading `tSH` in `lab` yields `(50 + 25*RT, 10 + sH, 0)` directly with zero trig unpack.
function deltaEIr({ useFn = false } = {}) {
  const pre = '--gamut--de-';
  const vk = (k) => (useFn ? `var(${pre}${k})` : `var(${pre}${k},0)`);
  const A = 'var(--gamut-de-a, black)', B = 'var(--gamut-de-b, white)';
  const cm = `color-mix(in lab, lab(from ${A} l hypot(a, b) 0 / 1), lab(from ${B} l hypot(a, b) 0 / 1))`;
  const gExpr = `lab(from ${cm} calc(1.5 - .5 / sqrt(1 + pow(25 / max(.002, a), 7))) 0 calc(1 + .015 * (l - 50) * (l - 50) / sqrt(20 + (l - 50) * (l - 50))) / 1)`;
  const primeOf = (src) =>
    `lab(from color-mix(in lab, lab(from ${src} none a b / 1), lab(from ${vk('g')} l none none / 1)) 50 calc(1000 * l * a) calc(1000 * b) / 1)`;
  const diffLab = `color-mix(in lab, lab(from ${B} calc(l / 2) calc(a + 0) calc(b + 0) / 1), lab(from ${A} calc(50 - l / 2) calc(-1 * a) calc(-1 * b) / 1))`;
  const dlExpr = `lab(from ${diffLab} 0 calc(4 * (l - 25)) hypot(2 * (l - 25), a, b) / 1)`;
  const tlExpr = `lab(from color-mix(in lab, lab(from ${vk('dl')} none a none / 1), lab(from ${vk('g')} b none none / 1)) 0 calc(a / l) none / 1)`;
  const cPair = `color-mix(in lab, lab(from ${vk('q1')} 50 calc(hypot(a, b) / 1000) none / 1), lab(from ${vk('q2')} 50 none calc(hypot(a, b) / 1000) / 1))`;
  const ciExpr = `lab(from ${cPair} 50 calc((b - a) / (1 + .0225 * (a + b))) calc(2 * sqrt(max(0, a * b))) / 1)`;
  const hm = `color-mix(in lch shorter hue, ${vk('q1')}, ${vk('q2')})`;
  const lchMix = `color-mix(in lch, lch(from ${vk('q2')} calc(h / 4) none none / 1), lch(from ${hm} none c h / 1))`;
  const T = '(1 - .17*cos(pi/180*h - pi/6) + .24*cos(pi/90*h) + .32*cos(pi/60*h + pi/30) - .2*cos(pi/45*h - .35*pi))';
  const RT = '(-1 * sin(pi / 3 * exp(-1 * (h - 275) * (h - 275) / 625)) * 2 / sqrt(1 + pow(25000 / max(1, c), 7)))';
  const tSH = `lch(from ${lchMix} calc(50 + 25 * ${RT}) calc(10 + sin(pi/180*(4*l - h)) / (1 + 1.5e-5 * c * ${T})) 0 / 1)`;
  const thPack = `lab(from color-mix(in lab, lab(from ${tSH} l a none / 1), lab(from ${vk('ci')} none none b / 1)) 50 calc((l - 50) / 25 * (a - 10) * b) calc((a - 10) * (a - 10) * b * b) / 1)`;
  const ch2 = `lab(from color-mix(in lab, lab(from ${thPack} none a b / 1), lab(from ${vk('ci')} calc(50 + .5 * a) none none / 1)) 0 none calc(max(0, 4 * (l - 50) * (l - 50) + b + 2 * a * (l - 50))) / 1)`;
  const de00Alpha = `lab(from color-mix(in lab, ${tlExpr}, ${ch2}) 0 0 0 / calc(sqrt(max(0, a * a + b)) / 128))`;
  const okDiff = `color-mix(in oklab, oklab(from ${A} calc(l + 0) calc(a + 0) calc(b + 0) / 1), oklab(from ${B} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1))`;
  const deOkAlpha = `oklab(from ${okDiff} 0 0 0 / calc(hypot(l - .5, a, b) / .7))`;
  const resSpace = 'xyz';
  const resName = '--gamut--rb-d';
  const rLane = `color(from ${de00Alpha} ${resSpace} round(alpha * 2047, 1) none 0 / 1)`;
  const gLane = `color(from ${deOkAlpha} ${resSpace} none round(alpha * 255, 1) 0 / 1)`;
  const bLane = `color(from lab(from ${vk('dl')} 0 0 0 / calc(b / 80)) ${resSpace} none none calc(2 * round(alpha * 255, 1)) / 1)`;
  const resExpr = `color-mix(in ${resSpace}, color-mix(in ${resSpace}, ${rLane}, ${gLane}), ${bLane})`;
  const rb = emitBitReadback({
    cls: '.delta-e',
    resVar: `var(${resName})`,
    space: resSpace,
    useFn,
    probePrefix: `${pre}p`,
    specs: [
      { outProp: '--gamut-de2000', bits: 11, min: 0, max: 128, chExpr: 'x', rawInt: true },
      { outProp: '--gamut-deok', bits: 8, min: 0, max: 1.4, chExpr: 'y', rawInt: true },
      { outProp: '--gamut-de76', bits: 8, min: 0, max: 160, chExpr: 'z', rawInt: true },
    ],
  });
  const baseSteps = [
    { name: `${pre}g`, expr: gExpr },
    { name: `${pre}q1`, expr: primeOf(A) },
    { name: `${pre}q2`, expr: primeOf(B) },
    { name: `${pre}dl`, expr: dlExpr },
    { name: `${pre}ci`, expr: ciExpr },
    { name: resName, expr: resExpr },
    ...rb.hostDecls,
  ];
  return { pre, resName, resSpace, baseSteps, rb };
}

export function deltaEPart({ useFn = false } = {}) {
  const { resName, resSpace, baseSteps, rb } = deltaEIr({ useFn });
  return compilePartClass(schedulePartIr({
    name: 'delta-e',
    publicRegisters: [
      { name: '--gamut-de2000', syntax: '<number>', inherits: true, initial: '0' },
      { name: '--gamut-deok', syntax: '<number>', inherits: true, initial: '0' },
      { name: '--gamut-de76', syntax: '<number>', inherits: true, initial: '0' },
    ],
    registers: [
      { name: resName, syntax: '<color>', initial: `color(${resSpace} 0 0 0 / 1)`, pin: true },
    ],
    steps: [
      ...baseSteps,
      ...rb.ifDecls.map((s) => ({ ...s, when: 'if' })),
    ],
    skipOutDecl: true,
    blocks: rb.fallbackBlocks,
  }));
}

// Collapsed WCAG 2.2 + APCA W3 0.0.98G-4g across all 5 --gamut-target RGB gamuts:
//   - Zero 3x3 target matrices and zero @container style(--gamut-target: ...): typed `@property --gamut--gma-tgt`
//     clamps fg/bg in the target gamut directly, then hardware `xyz-d65.y` gives exact CIE luminance Y for WCAG
//     across all 5 gamuts (`<= 0.0006` error) and exact `r^2.4` APCA luminance via `1055*r - .055` (`<= 0.034` Lc).
const APCA_DIV = +(1 / (10 ** 2.4)).toPrecision(6);

function contrastScoreIr({ useFn = false } = {}) {
  const pre = '--gamut--cs-';
  const vk = (k) => (useFn ? `var(${pre}${k})` : `var(${pre}${k},0)`);
  const tgtProp = GMA_TARGET_PROP;
  const gt = `var(${tgtProp})`;
  const FG = 'var(--gamut-fg, black)', BG = 'var(--gamut-bg, white)';
  const targetSteps = useFn
    ? [{ name: tgtProp, expr: selectIf('--gamut-target', [['srgb', 'srgb'], ['display-p3', 'display-p3'], ['a98-rgb', 'a98-rgb'], ['rec2020', 'rec2020'], ['prophoto-rgb', 'prophoto-rgb']], 'srgb') }]
    : [{ name: tgtProp, expr: 'var(--gamut-target)' }];
  const clTpl = vk('c');
  const scTpl = vk('s');
  const fgCl = `color(from ${FG} ${gt} ${clTpl})`;
  const bgCl = `color(from ${BG} ${gt} ${clTpl})`;
  const ywExpr = `color-mix(in xyz, color(from ${vk('fg')} xyz y none 0 / 1), color(from ${vk('bg')} xyz none y 0 / 1))`;
  const softCh = (ch) => `max(.00448, ${ch}, .00448 + .741 * ${ch}, .00348 + .83 * ${ch})`;
  // Unified 5-gamut APCA c^2.4 transfer via xyz.y: probe color(tgt .1 .1 .1).y classifies the target EOTF
  // (a98 .0063 -> .6, srgb/p3 .0100 -> .2, prophoto .0158 -> .8, rec2020 .0227 -> .4 — exact 51/255 multiples
  // sorted monotonically in exponent P so the Horner cubic scP >= 0.5519 > 0 everywhere on [0, 1], with 0 max/sign);
  // then EOTF(max(0, A*c^p - B)) / 10^2.4 === c^2.4 across all 5 RGB gamuts with 0 extra @property.
  const tpExpr = `color(from color(from color(${gt} .1 .1 .1) xyz 0 0 0 / calc(.6 - .4 * max(0, sign(y - .008)) + .6 * max(0, sign(y - .013)) - .4 * max(0, sign(y - .019)))) ${gt} none none none / alpha)`;
  const scA = '(-9.2979 + alpha * (164.907083 + alpha * (-385.13625 + 283.991667 * alpha)))';
  const scP = '(.55187 + alpha * (3.660025 + alpha * (-8.3445 + 6.238125 * alpha)))';
  const scB = '(-.3758 + alpha * (3.525083 + alpha * (-7.8675 + 5.060417 * alpha)))';
  const apLum = (src) => `color(from color-mix(in ${gt}, color(from ${src} ${gt} r g b / none), ${vk('tp')}) ${gt} ${scTpl})`;
  const yaFg = `color(from ${apLum(vk('fg'))} xyz calc(${APCA_DIV} * y) none 0 / 1)`;
  const yaBg = `color(from ${apLum(vk('bg'))} xyz none calc(${APCA_DIV} * y) 0 / 1)`;
  const yaExpr = `color(from color-mix(in xyz, ${yaFg}, ${yaBg}) xyz calc(${softCh('x')}) calc(${softCh('y')}) 0 / 1)`;
  const wcagNorm = 'progress((max(x, y) + .05) / (min(x, y) + .05), 1, 21)';
  const isBow = 'max(0, sign(y - x))';
  const sapc = `((pow(y, .65 - .09 * ${isBow}) - pow(x, .62 - .05 * ${isBow})) * 1.14)`;
  const yaS = `color(from ${yaExpr} xyz calc(${sapc}) abs(y - x) 0 / 1)`;
  const active = 'max(0, sign(y - .0005)) * max(0, sign(abs(x) - .1))';
  const apcaNorm = `progress(${active} * (x - .027 * sign(x)) * 100, -108, 108)`;
  const resSp = 'xyz';
  const resName = '--gamut--rb-t';
  const finalExpr = `color-mix(in ${resSp}, color(from ${ywExpr} ${resSp} round(clamp(0, ${wcagNorm} * 1023, 1023), 1) none 0 / 1), color(from ${yaS} ${resSp} none round(clamp(0, ${apcaNorm} * 1023, 1023), 1) 0 / 1))`;
  const rb = emitBitReadback({
    cls: '.contrast-score',
    resVar: `var(${resName})`,
    space: resSp,
    useFn,
    probePrefix: `${pre}p`,
    specs: [
      { outProp: '--gamut-wcag', bits: 10, min: 1, max: 21, chExpr: 'x', rawInt: true },
      { outProp: '--gamut-apca', bits: 10, min: -108, max: 108, chExpr: 'y', rawInt: true },
    ],
  });
  const baseSteps = [
    ...targetSteps,
    { name: `${pre}c`, expr: 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1' },
    { name: `${pre}tp`, expr: tpExpr },
    { name: `${pre}a`, expr: scA },
    { name: `${pre}e`, expr: scP },
    { name: `${pre}b`, expr: scB },
    { name: `${pre}s`, expr: `max(0, ${vk('a')} * pow(max(0, r), ${vk('e')}) - ${vk('b')}) max(0, ${vk('a')} * pow(max(0, g), ${vk('e')}) - ${vk('b')}) max(0, ${vk('a')} * pow(max(0, b), ${vk('e')}) - ${vk('b')}) / 1` },
    { name: `${pre}fg`, expr: fgCl },
    { name: `${pre}bg`, expr: bgCl },
    { name: resName, expr: finalExpr },
    ...rb.hostDecls,
  ];
  return { pre, resName, resSpace: resSp, tgtProp, baseSteps, rb };
}

export function contrastScorePart({ useFn = false } = {}) {
  const { resName, resSpace, tgtProp, baseSteps, rb } = contrastScoreIr({ useFn });
  return compilePartClass(schedulePartIr({
    name: 'contrast-score',
    publicRegisters: [
      { name: '--gamut-wcag', syntax: '<number>', inherits: true, initial: '1' },
      { name: '--gamut-apca', syntax: '<number>', inherits: true, initial: '0' },
    ],
    registers: [
      { name: tgtProp, syntax: GMA_TARGET_ENUM, initial: 'srgb', pin: true, fnEval: false },
      { name: resName, syntax: '<color>', initial: `color(${resSpace} 0 0 0 / 1)`, pin: true },
    ],
    steps: [
      ...baseSteps,
      ...rb.ifDecls.map((s) => ({ ...s, when: 'if' })),
    ],
    skipOutDecl: true,
    blocks: rb.fallbackBlocks,
  }));
}

export function metricsDirectFunctions(pool) {
  const de = deltaEIr({ useFn: true });
  const cs = contrastScoreIr({ useFn: true });
  return new Map([
    ['delta-e', compilePartFunction(schedulePartIr({
      name: 'delta-e',
      returnType: '<number>',
      fallback: '0',
      args: ['--gamut-de-a', '--gamut-de-b', '--gamut-metric: de2000'],
      registers: [{ name: de.resName, syntax: '<color>', initial: `color(${de.resSpace} 0 0 0 / 1)`, pin: true }],
      steps: [...de.baseSteps, ...de.rb.ifDecls],
      outExpr: 'if(style(--gamut-metric: ok): var(--gamut-deok); style(--gamut-metric: 76): var(--gamut-de76); else: var(--gamut-de2000))',
    }), pool)],
    ['contrast-score', compilePartFunction(schedulePartIr({
      name: 'contrast-score',
      returnType: '<number>',
      fallback: '0',
      args: ['--gamut-fg', '--gamut-bg', '--gamut-metric: wcag'],
      registers: [
        { name: cs.resName, syntax: '<color>', initial: `color(${cs.resSpace} 0 0 0 / 1)`, pin: true },
      ],
      steps: [...cs.baseSteps, ...cs.rb.ifDecls],
      outExpr: 'if(style(--gamut-metric: apca): var(--gamut-apca); else: var(--gamut-wcag))',
    }), pool)],
  ]);
}
