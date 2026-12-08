// Zero-animation, zero-font, 0-frame numeric color metrics in CSS alone:
//   .delta-e          Sharma, Wu & Dalal (2005) CIEDE2000 (--gamut-de2000), OkLab ΔE (--gamut-deok), CIE76 (--gamut-de76)
//   .contrast-score   WCAG 2.2 contrast ratio (--gamut-wcag, 1..21) and signed APCA W3 0.0.98G-4g (--gamut-apca, -108..106)
// Both read standard CSS <color> inputs (--gamut-a / --gamut-b, or --gamut-fg / --gamut-bg), compute in pooled
// inherits:false <color> registers, and publish numbers synchronously:
//   - directly on the element itself (and inside @function) where CSS if() parses
//   - on ::before (with WebKit 0-frame anchor resume) and child elements via @container style() across all 3 engines.
import { NOT_IF_SUPPORTS, WCAG_WEIGHTS, APCA_WEIGHTS, APCA_SOFT_CLAMP, evalApcaLc } from './common.mjs';
import { LINEAR_TO_XYZ } from './active-set-gma.mjs';
import { dot3 } from './color-ir.mjs';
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

// Helper: emit 0-frame synchronous self-masked binary bit decode for one or more channels of a registered <color> register
// (alpha = 1 on both live values and initial-value). Putting resProp on both LHS and RHS of style() eliminates any separate
// sentinel @property, cuts 2-hop space conversions, and guarantees live invalidation in WebKit 26.4 (StyleScopeRuleSets.cpp:402).
// Uses sign(mod(ch, 2W) - (W - 0.5)) (and MSB sign(ch - (W - 0.5)) when unshared) to avoid round(down, ch / W, 1), and
// radix-4 @functions (--gamut--rb-d2/r4/r8/r12) where if()/@function parse (Chrome).
export function emitBitReadback({ cls, resProp, resVar, specs, space = 'srgb-linear', targets = null, emitIf = true, useFn = false, bitPrefix = null, extraChildDecls = [] }) {
  const prop = resProp ?? resVar.replace(/^var\((--[^,)]+)\)$/, '$1');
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
      const chs = space.startsWith('xyz') ? 'x y z' : 'r g b';
      const probe = `color(from ${resVar} ${space} ${chs} / ${bit})`;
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
  return { ifDecls, childRule, containerBlocks, fallbackBlocks };
}

function deltaEIr({ useFn = false } = {}) {
  const pre = '--gamut--de-';
  const v = (k) => `var(${pre}${k})`;
  const A = 'var(--gamut-de-a, black)', B = 'var(--gamut-de-b, white)';
  const p1 = `lab(from ${A} l a b / 1)`;
  const p2 = `lab(from ${B} l a b / 1)`;
  const cm = `color-mix(in lab, lab(from ${v('p1')} l hypot(a, b) 0 / 1), lab(from ${v('p2')} l hypot(a, b) 0 / 1))`;
  const gExpr = `lab(from ${cm} calc(1.5 - .5 / sqrt(1 + exp(7 * log(25 / max(.002, a))))) 0 calc(1 + .015 * (l - 50) * (l - 50) / sqrt(20 + (l - 50) * (l - 50))) / 1)`;
  const glExpr = `lab(from ${v('g')} l none none / 1)`;
  const primeOf = (pv) => {
    const m = `color-mix(in lab, lab(from ${pv} none a b / 1), ${v('gl')})`;
    return `lch(from lab(from ${m} 50 calc(1000 * l * a) calc(1000 * b) / 1) 50 calc(c / 1000) h / 1)`;
  };
  const diffLab = `color-mix(in lab, lab(from ${v('p2')} calc(l / 2) a b / 1), lab(from ${v('p1')} calc(50 - l / 2) calc(-1 * a) calc(-1 * b) / 1))`;
  const dlExpr = `lab(from ${diffLab} 0 calc(4 * (l - 25)) hypot(2 * (l - 25), a, b) / 1)`;
  const tlExpr = `lab(from color-mix(in lab, lab(from ${v('dl')} none a none / 1), lab(from ${v('g')} b none none / 1)) 0 calc(a / l) none / 1)`;
  const ccMix = `color-mix(in lch, lch(from ${v('q1')} calc(c / 4) none 0 / 1), lch(from ${v('q2')} none c 0 / 1))`;
  const c1 = '(4 * l)';
  const sc = '(1 + .09 * l + .0225 * a)';
  const hm = `color-mix(in lch shorter hue, ${v('q1')}, ${v('q2')})`;
  const hhMix = `color-mix(in lch, lch(from ${hm} 0 calc(h + 10) none / 1), lch(from ${v('q2')} 0 none h / 1))`;
  const T = `(1 - .17 * cos((c - 40) * ${RAD}) + .24 * cos((2 * c - 20) * ${RAD}) + .32 * cos((3 * c - 24) * ${RAD}) - .2 * cos((4 * c - 103) * ${RAD}))`;
  const trExpr = `lch(from ${hhMix} calc(50 + 50 * sin(pi / 3 * exp(-1 * (c - 285) * (c - 285) / 625))) calc(${T}) calc(h - c + 10) / 1)`;
  const csExpr = `lab(from ${ccMix} calc(l + a / 4) calc((a - ${c1}) / ${sc}) calc(2 * sqrt(max(0, ${c1} * a))) / 1)`;
  const th0 = `lab(from color-mix(in lab, lab(from ${v('cs')} 0 none b / 1), lab(from ${v('tr')} 0 calc(b / hypot(a, b)) none / 1)) none calc(a * b) none / 1)`;
  const sh1 = `lab(from color-mix(in lab, lab(from ${v('cs')} l none none / 1), lab(from ${v('tr')} none l hypot(a, b) / 1)) calc(50 - .8 * (a - 50) / sqrt(1 + exp(7 * log(12.5 / max(.001, l))))) none calc(1 + .03 * l * b) / 1)`;
  const thMix = `color-mix(in lab, ${th0}, ${sh1})`;
  const rth = `lab(from ${thMix} calc(a * a / (200 * b * b)) calc((l - 50) / 20 * a / b) none / 1)`;
  const ch2 = `lab(from color-mix(in lab, ${rth}, lab(from ${v('cs')} none none a / 1)) 0 none calc(max(0, b * b + 200 * l + a * b)) / 1)`;
  const de00Alpha = `lab(from color-mix(in lab, ${tlExpr}, ${ch2}) 0 0 0 / calc(sqrt(max(0, a * a + b)) / 128))`;
  const okDiff = `color-mix(in oklab, oklab(from ${A} l a b / 1), oklab(from ${B} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1))`;
  const deOkAlpha = `oklab(from ${okDiff} 0 0 0 / calc(hypot(l - .5, a, b) / .7))`;
  const resSpace = 'srgb-linear';
  const resName = `${pre}res`;
  const [l0, l1, l2] = ['r', 'g', 'b'];
  const rLane = `color(from ${de00Alpha} ${resSpace} round(alpha * 2047, 1) none 0 / 1)`;
  const gLane = `color(from ${deOkAlpha} ${resSpace} none round(alpha * 255, 1) 0 / 1)`;
  const bLane = `color(from lab(from ${v('dl')} 0 0 0 / calc(b / 80)) ${resSpace} none none calc(2 * round(alpha * 255, 1)) / 1)`;
  const resExpr = `color-mix(in ${resSpace}, color-mix(in ${resSpace}, ${rLane}, ${gLane}), ${bLane})`;
  const rb = emitBitReadback({
    cls: '.delta-e',
    resVar: `var(${resName})`,
    space: resSpace,
    useFn,
    specs: [
      { outProp: '--gamut-de2000', bits: 11, min: 0, max: 128, chExpr: l0, rawInt: true },
      { outProp: '--gamut-deok', bits: 8, min: 0, max: 1.4, chExpr: l1, rawInt: true },
      { outProp: '--gamut-de76', bits: 8, min: 0, max: 160, chExpr: l2, rawInt: true },
    ],
  });
  const baseSteps = [
    { name: `${pre}p1`, expr: p1 },
    { name: `${pre}p2`, expr: p2 },
    { name: `${pre}g`, expr: gExpr },
    { name: `${pre}gl`, expr: glExpr },
    { name: `${pre}q1`, expr: primeOf(v('p1')) },
    { name: `${pre}q2`, expr: primeOf(v('p2')) },
    { name: `${pre}dl`, expr: dlExpr },
    { name: `${pre}cs`, expr: csExpr },
    { name: `${pre}tr`, expr: trExpr },
    { name: resName, expr: resExpr },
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

const mul3M = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const inv3M = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};
const CS_X2S = inv3M(LINEAR_TO_XYZ.srgb);
const r6M = (x) => (Math.abs(x) < 1e-12 ? 0 : +x.toFixed(6));
function contrastTargetDecls(dest, pre) {
  const isSrgb = dest === 'srgb';
  const D2X = LINEAR_TO_XYZ[dest];
  const IN = isSrgb ? null : inv3M(mul3M(CS_X2S, D2X));
  const Y = isSrgb ? WCAG_WEIGHTS : D2X[1].map(r6M);
  const YAP = isSrgb ? APCA_WEIGHTS : D2X[1];
  const apSc = YAP.map((w) => +(w / (1000 ** 2.4)).toPrecision(6));
  return {
    [`${pre}in`]: isSrgb ? 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1' : `${IN.map((row) => `clamp(0, ${dot3(row.map(r6M), ['r', 'g', 'b'])}, 1)`).join(' ')} / 1`,
    [`${pre}yw0`]: `calc(${dot3(Y, ['r', 'g', 'b'])})`,
    [`${pre}ya0`]: `calc(${dot3(apSc, ['r', 'g', 'b'])})`,
  };
}

function contrastScoreIr({ useFn = false } = {}) {
  const pre = '--gamut--cs-';
  const v = (k) => `var(${pre}${k})`;
  const FG = 'var(--gamut-fg, black)', BG = 'var(--gamut-bg, white)';
  const tSrgb = contrastTargetDecls('srgb', pre);
  const tP3 = contrastTargetDecls('display-p3', pre);
  const tRec = contrastTargetDecls('rec2020', pre);
  const targetSteps = useFn
    ? Object.keys(tSrgb).map((name) => ({ name, expr: selectIf('--gamut-target', [['srgb', tSrgb[name]], ['display-p3', tP3[name]], ['rec2020', tRec[name]]], 'srgb') }))
    : Object.entries(tSrgb).map(([name, expr]) => ({ name, expr }));
  const targetBlocks = useFn ? [] : [
    { at: '@container style(--gamut-target: display-p3)', rules: [{ selector: '.contrast-score', decls: Object.entries(tP3).map(([name, expr]) => ({ name, expr })) }] },
    { at: '@container style(--gamut-target: rec2020)', rules: [{ selector: '.contrast-score', decls: Object.entries(tRec).map(([name, expr]) => ({ name, expr })) }] },
  ];
  const fgLin = `color(from ${FG} srgb-linear ${v('in')})`;
  const bgLin = `color(from ${BG} srgb-linear ${v('in')})`;
  const ywExpr = `color-mix(in srgb-linear, color(from ${v('fg')} srgb-linear ${v('yw0')} none 0 / 1), color(from ${v('bg')} srgb-linear none ${v('yw0')} 0 / 1))`;
  const softCh = (ch) => `(${ch} + max(0, ${APCA_SOFT_CLAMP.threshold} - ${ch}) * (1.198 * sqrt(max(0, ${APCA_SOFT_CLAMP.threshold} - ${ch})) + 0.0285))`;
  const scaledSrgb = (src) => `color(from ${src} srgb clamp(0, 1055 * r - 0.055, 1054.945) clamp(0, 1055 * g - 0.055, 1054.945) clamp(0, 1055 * b - 0.055, 1054.945) / 1)`;
  const yaFg = `color(from ${scaledSrgb(v('fg'))} srgb-linear ${v('ya0')} none 0 / 1)`;
  const yaBg = `color(from ${scaledSrgb(v('bg'))} srgb-linear none ${v('ya0')} 0 / 1)`;
  const yaExpr = `color(from color-mix(in srgb-linear, ${yaFg}, ${yaBg}) srgb-linear calc(${softCh('r')}) calc(${softCh('g')}) 0 / 1)`;
  const wcagNorm = `progress((max(r, g) + 0.05) / (min(r, g) + 0.05), 1, 21)`;
  const isBow = 'clamp(0, sign(g - r), 1)';
  const sapc = `((exp((0.65 - 0.09 * ${isBow}) * log(g)) - exp((0.62 - 0.05 * ${isBow}) * log(r))) * 1.14)`;
  const yaS = `color(from ${v('ya')} srgb-linear calc(${sapc}) calc(abs(g - r)) 0 / 1)`;
  const active = `clamp(0, sign(g - 0.0005), 1) * clamp(0, sign(abs(r) - 0.1), 1)`;
  const apcaVal = `(${active} * (r - 0.027 * sign(r)) * 100)`;
  const apcaNorm = `progress(${apcaVal}, -108, 108)`;
  const resExpr = `color-mix(in srgb-linear, color(from ${v('yw')} srgb-linear round(clamp(0, ${wcagNorm} * 1023, 1023), 1) none 0 / 1), color(from ${yaS} srgb-linear none round(clamp(0, ${apcaNorm} * 1023, 1023), 1) 0 / 1))`;
  const rb = emitBitReadback({
    cls: '.contrast-score',
    resVar: v('res'),
    useFn,
    specs: [
      { outProp: '--gamut-wcag', bits: 10, min: 1, max: 21, chExpr: 'r', rawInt: true },
      { outProp: '--gamut-apca', bits: 10, min: -108, max: 108, chExpr: 'g', rawInt: true },
    ],
  });
  const baseSteps = [
    ...targetSteps,
    { name: `${pre}fg`, expr: fgLin },
    { name: `${pre}bg`, expr: bgLin },
    { name: `${pre}yw`, expr: ywExpr },
    { name: `${pre}ya`, expr: yaExpr },
    { name: `${pre}res`, expr: resExpr },
  ];
  return { pre, baseSteps, rb, targetBlocks };
}

export function contrastScorePart({ useFn = false } = {}) {
  const { pre, baseSteps, rb, targetBlocks } = contrastScoreIr({ useFn });
  return compilePartClass(schedulePartIr({
    name: 'contrast-score',
    publicRegisters: [
      { name: '--gamut-wcag', syntax: '<number>', inherits: true, initial: '1' },
      { name: '--gamut-apca', syntax: '<number>', inherits: true, initial: '0' },
    ],
    registers: [
      { name: `${pre}res`, syntax: '<color>', initial: 'color(srgb-linear 0 0 0 / 1)', pin: true },
    ],
    steps: [
      ...baseSteps,
      ...rb.ifDecls.map((s) => ({ ...s, when: 'if' })),
    ],
    skipOutDecl: true,
    blocks: [...rb.fallbackBlocks, ...targetBlocks],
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
      registers: [{ name: `${de.pre}res`, syntax: '<color>', initial: 'color(srgb-linear 0 0 0 / 1)', pin: true }],
      steps: [...de.baseSteps, ...de.rb.ifDecls],
      outExpr: 'if(style(--gamut-metric: ok): var(--gamut-deok); style(--gamut-metric: 76): var(--gamut-de76); else: var(--gamut-de2000))',
    }), pool)],
    ['contrast-score', compilePartFunction(schedulePartIr({
      name: 'contrast-score',
      returnType: '<number>',
      fallback: '0',
      args: ['--gamut-fg', '--gamut-bg', '--gamut-metric: wcag'],
      registers: [
        { name: `${cs.pre}res`, syntax: '<color>', initial: 'color(srgb-linear 0 0 0 / 1)', pin: true },
      ],
      steps: [...cs.baseSteps, ...cs.rb.ifDecls],
      outExpr: 'if(style(--gamut-metric: apca): var(--gamut-apca); else: var(--gamut-wcag))',
    }), pool)],
  ]);
}
