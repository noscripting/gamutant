// .okhsl, .okhsv and .okhsl-from (ok_color.h, through oklab.mjs's constants) and .device-cmyk (CSS Color 5 §6.1).
// All three Okhsl/Okhsv parts share one native-oklab cusp pipeline (0 pow(), dual-cbrt carrier for Lc/Cc, 0 <number>
// cusp registers) and .okhsl shares getCs + chroma interpolation + output with .okhsl-from.
import { CURRENT, NOT_FIREFOX_SUPPORTS, hueRegs, numRegs } from './common.mjs';
import { NH1_REG } from './hdr.mjs';
import { dot3, pipelineColor, stageColor } from './color-ir.mjs';
import { OKC, OK_AB, TOE, okGamutsBlocks, okGamutsIr } from './oklab.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, splitDecls } from './part-ir.mjs';

const parseProps = (css) => [...css.matchAll(/@property\s+(--[\w-]+)\s*\{\s*syntax:\s*'([^']+)';\s*inherits:\s*(true|false);\s*initial-value:\s*([^;]+);/g)]
  .map(([, name, syntax, inh, initial]) => ({ name, syntax, inherits: inh === 'true', initial: initial.trim() }));

// White-point row-sum identity: sum_j RGB[i][j] === 1 across all 4 gamuts, eliminating oc0, oc3, oc6.
const RGB = OKC.rgb.map((w) => [`(1 - ${w[1]} - ${w[2]})`, w[1], w[2]]);
const KA = OK_AB.map((r) => r.map(Number));
const dot = (w, v) => dot3(w, v);
const sel = (x) => `clamp(0, sign(${x}), 1)`, ge0 = (x) => `clamp(0, sign(${x}) + 1, 1)`;
const safe = (d) => `(${d} + 1e-30)`;
const toeInv = (x) => `(${x}) * ((${x}) + ${TOE.k1}) / (1.1709 * (${x}) + 0.03513)`;
const midSExpr = (a, b) => `0.115 + 1 / (7.45 + 4.16 * ${b} + ${a} * (-2.2 + 1.75 * ${b} + ${a} * (-2.14 - 10 * ${b} + ${a} * (-4.25 + 5.39 * ${b} + 4.7 * ${a}))))`;
const midTExpr = (a, b) => `0.112 + 1 / (1.61 - 0.681 * ${b} + ${a} * (0.404 + 0.901 * ${b} + ${a} * (-0.271 + 0.612 * ${b} + ${a} * (-0.454 * ${b} - 0.147 * ${a}))))`;

// Shared 2-eval parallel quadratic upper-edge macros (50/50 mix for C=t0 and 5/9:4/9 mix for C=1.25*t0; 0 m2, 0 pv.alpha)
// + mid-saturation token macro reused by .okhsl (1x) and .okhsl-from (2x: p and q).
function edgeQuadMacros(pre, oPre = OPRE) {
  return [
    { name: `${oPre}mq1`, expr: 'calc((1 - b * b * b) * 5 / 64) calc(25 * l - 729 / 32 * a - 9 / 64 * b * b * b) calc(729 / 32 * a - 20 * l + 1 / 16 * b * b * b) / none' },
    { name: `${oPre}mq2`, expr: `none calc(2 * l / (a + sqrt(max(0, a * a + 4 * b * l)) + 1e-30)) none / 1` },
    { name: `${pre}mid`, expr: `calc(${midSExpr('a', 'b')}) calc(${midTExpr('a', 'b')}) none / none` },
  ];
}

// Parallel 2-eval quadratic upper-edge chroma solver reusing --gamut--o-qmax at C=t0 (50%) and C=1.25*t0 (4/9 mix).
function edgeQuadOk(pvVar, paVar, pre = OPRE, qmaxFn = null) {
  const lg = `oklab(from ${paVar} calc(0.5 + 0.25 * l) l l / 1)`;
  const m1 = `oklab(from color-mix(in oklab, ${pvVar}, ${lg}) var(${pre}ml))`;
  const m2 = `oklab(from color-mix(in oklab, ${pvVar}, ${lg} calc(400% / 9)) var(${pre}ml))`;
  const y1 = qmaxFn ? `${qmaxFn}(${m1})` : `oklab(from ${m1} calc(var(${pre}qmax)) none none / 1)`;
  const y2 = qmaxFn
    ? `oklab(from ${qmaxFn}(${m2}) none l none / none)`
    : `oklab(from ${m2} none calc(var(${pre}qmax)) none / none)`;
  const yMix = `color-mix(in oklab, color-mix(in oklab, ${y1}, ${y2}), oklab(from ${paVar} none none l / none))`;
  const uCol = `oklab(from oklab(from ${yMix} var(${pre}mq1)) var(${pre}mq2))`;
  return `oklab(from color-mix(in oklab, ${uCol}, oklab(from ${paVar} none none a / none)) calc(b * a) none none / none)`;
}

// Unified native-oklab cusp search shared by .okhsl, .okhsv, and .okhsl-from from var(--gamut--o-cb) = (C, cos h, sin h).
// Uses exp(-1/3 * log(max(1e-30, qmax))) to recover Lc and Cc directly (0 pow(), 0 <number> registers, 1 <color> reg: cusp).
const OPRE = '--gamut--o-';
const OKPRE = '--gamut--ok-';
const colorReg = (name) => ({ name, syntax: '<color>', initial: 'transparent' });

function sharedCuspSteps(pre = OPRE) {
  const kDecls = `oklab(from var(${pre}cb) calc(0.5 + ${KA[0][0]} * a + ${KA[0][1]} * b) calc(${KA[1][0]} * a + ${KA[1][1]} * b) calc(${KA[2][0]} * a + ${KA[2][1]} * b) / none)`.replace(/\+ -/g, '- ');
  const sr1 = `oklab(from var(${pre}cb) var(--gamut--ok-rt0) a b / var(--gamut--ok-rt1))`;
  // 1e-5 corner bias picks green at the blue corner (Rt=Gt=1, e.g. #0000ff), eliminating the old co double-check.
  const sr2 = `oklab(from ${sr1} calc(${sel('l - 0.50001')}) a b / calc(clamp(0, sign(alpha - 0.49999) - sign(l - 0.50001), 1)))`;
  const srExpr = `oklab(from ${sr2} l calc(l * var(--gamut--ok-k0) + var(--gamut--ok-s) * (alpha * var(--gamut--ok-k1) + (1 - l - alpha) * var(--gamut--ok-k2))) alpha / none)`;

  const wOf = (i) => `(l * ${RGB[0][i]} + b * ${RGB[1][i]} + (1 - l - b) * ${RGB[2][i]})`;
  const wExpr = `oklab(from var(${pre}sr) calc(a / 4) calc(${wOf(1)}) calc(${wOf(2)}) / 1)`;
  const mk = (i) => {
    const kE = i === 0 ? 'calc(l - 0.5)' : i === 1 ? 'a' : 'b';
    const wE = i === 0 ? 'calc(1 - a - b)' : i === 1 ? 'a' : 'b';
    const g = `color-mix(in oklab, oklab(from var(${pre}W) l none ${wE} / 1), oklab(from var(${pre}K) none ${kE} none / none))`;
    return `oklab(from oklab(from ${g} var(${pre}ms1)) var(${pre}ms2))`;
  };
  const mF = `color-mix(in oklab, color-mix(in oklab, ${mk(0)}, ${mk(1)}), ${mk(2)} calc(100% / 3))`;
  const mD = stageColor(mF, ['none', `(32 * l - 16) * a / ${safe('3 * a * a - (32 * l - 16) * b')}`, 'none'], { space: 'oklab', alpha: 'none' });
  const mxS = `color-mix(in oklab, oklab(from var(${pre}sr) none none a / 1), ${mD})`;
  const sExpr = `oklab(from ${mxS} calc(b - a) none none / none)`;

  const gCusp = `color-mix(in oklab, oklab(from var(${pre}S) l none none / 1), oklab(from var(${pre}cb) none a b / none))`;
  const lk0 = `(1 + l * (${KA[0][0]} * a + ${KA[0][1]} * b)) / 4`.replace(/\+ -/g, '- ');
  const lk1 = `1 + l * (${KA[1][0]} * a + ${KA[1][1]} * b)`.replace(/\+ -/g, '- ');
  const lk2 = `1 + l * (${KA[2][0]} * a + ${KA[2][1]} * b)`.replace(/\+ -/g, '- ');
  const s1Cusp = stageColor(gCusp, [lk0, lk1, lk2], { space: 'oklab', alpha: 'l' });
  const qMaxExpr = `max(${RGB.map((w) => dot(w, ['64 * l * l * l', 'a * a * a', 'b * b * b'])).join(', ')}, 0) / 64`;
  const mCol = `oklab(from ${s1Cusp} calc(exp(0 - log(max(1e-30, 64 * var(${pre}qmax))) / 3)) alpha none / none)`;
  const cuspExpr = `oklab(from ${mCol} l calc(l * a) none / none)`;
  const mtkExpr = `calc(0.5 + 0.25 * l * (${KA[0][0]} * a + ${KA[0][1]} * b)) calc(l * (${KA[1][0]} * a + ${KA[1][1]} * b)) calc(l * (${KA[2][0]} * a + ${KA[2][1]} * b)) / 1`.replace(/\+ -/g, '- ');

  return [
    { name: `${pre}K`, expr: kDecls },
    { name: `${pre}sr`, expr: srExpr },
    { name: `${pre}W`, expr: wExpr },
    { name: `${pre}ms1`, expr: 'calc((1 + 4 * l * a) / 4) a b / 1' },
    { name: `${pre}ms2`, expr: 'calc(0.5 + 2 * b * l * l * l) calc(b * a * 16 * l * l) calc(b * a * a * 4 * l) / 1' },
    { name: `${pre}mtk`, expr: mtkExpr },
    { name: `${pre}ml`, expr: 'calc(2 * l - 1) calc(2 * a) calc(2 * b) / 1' },
    { name: `${pre}qmax`, expr: qMaxExpr },
    { name: `${pre}S`, expr: sExpr },
    { name: `${pre}cusp`, expr: cuspExpr },
  ];
}

// Shared getCs channel macros + compact 2-eval quadratic getCs builder reused for p (in .okhsl-from) and q (in .okhsl, .okhsl-from).
function getCsSharedMacros(pre = OPRE) {
  return [
    { name: `${pre}mid`, expr: `oklab(from var(${pre}cb) var(${OKPRE}mid))` },
    // Cancellation-free sentinel in pb.b: a*b/l when L <= Lc (min(0, sign(l - b)) = 0), negative when L > Lc.
    { name: `${pre}mpb`, expr: `min(b * a / l, (1 - b) * a / (1 - l)) calc(0.8 * b * (1 - b) / hypot(b, 2 * (1 - b))) calc(a * b / l + min(0, sign(l - b)) * 10) / none` },
    { name: `${pre}mpc`, expr: 'calc(max(0, sign(-1 * b)) * l + max(0, sign(b)) * b) a none / 1' },
    { name: `${pre}mps`, expr: 'none none calc(l * a / sqrt(hypot(l * l, a * a))) / none' },
  ];
}

// Emits unregistered pa/pv/pb and registered pm holding (Cmid, Cmax, C0) at lightness lSrc.l.
function getCsSteps(p, lSrc, pre = OPRE, qmaxFn = null) {
  const pa = `oklab(from oklab(from color-mix(in oklab, var(${pre}cusp), oklab(from ${lSrc} none none l / none)) clamp(0.000001, b, 0.999999) l a / none) l calc(b * (l - 1) / ${safe('a - 1')}) none / none)`;
  const tkMix = `color-mix(in oklab, oklab(from var(${pre}${p}a) a none none / 1), oklab(from var(${pre}cb) none a b / none))`;
  const pv = `oklab(from ${tkMix} var(${pre}mtk))`;
  const pb = `oklab(from color-mix(in oklab, var(${pre}cusp), oklab(from var(${pre}${p}a) none none l / none)) var(${pre}mpb))`;
  const pn = edgeQuadOk(`var(${pre}${p}v)`, `var(${pre}${p}a)`, pre, qmaxFn);
  // Cancellation-free select: avoids float32 l + (b - l) loss when b ~ 1e-7 and l ~ 0.5 (ultra-dark okhsl).
  const pc = `oklab(from color-mix(in oklab, ${pn}, oklab(from var(${pre}${p}b) none l b / none)) var(${pre}mpc))`;
  const ps = `oklab(from oklab(from color-mix(in oklab, var(${pre}mid), oklab(from var(${pre}${p}a) none none l / none)) calc(b * l) calc((1 - b) * a) 0 / none) var(${pre}mps))`;
  const pm = `color-mix(in oklab, oklab(from color-mix(in oklab, ${pc}, ${ps}) calc(0.9 * l / a * b) l none / 1), oklab(from var(${pre}${p}b) none none a / none))`;
  return [
    { name: `${pre}${p}a`, expr: pa },
    { name: `${pre}${p}v`, expr: pv },
    { name: `${pre}${p}b`, expr: pb },
    { name: `${pre}${p}m`, expr: pm },
  ];
}

// Shared chroma interpolation + output stage reused by BOTH .okhsl and .okhsl-from from (tgt, qm, cb, src).
// Uses safe() on Cmid/C0 so l=0/l=1 never divide 0/0, keeps C directly in oklab.l (full f32 exponent range down to
// 1e-38 for near-black DARK cases), and applies min(1, 1e6*l, 1e6*(1-l)) so lightness below 1e-6 or above 0.999999
// scales chroma linearly to 0 (exact black/white poles and exact near-black chroma).
function okhslOutSteps(pre = OPRE) {
  const c1 = `oklab(from color-mix(in oklab, oklab(from var(${pre}qm) l b none / none), oklab(from var(${pre}tgt) none none a / none)) clamp(0, b, 1) calc(b * a / (1 - (1.25 - a / ${safe('l')}) * b)) calc(3.2 * (1 - b) * a / ${safe('(b - 0.8) * l * l')}) / none)`;
  const c2 = `oklab(from color-mix(in oklab, oklab(from var(${pre}qm) l a none / 1), oklab(from var(${pre}c1) none none b / none)) none none calc(l + 1 / ${safe(`b + 1 / ${safe('a - l')}`)}) / none)`;
  const C = `oklab(from color-mix(in oklab, oklab(from var(${pre}c1) l a none / 1), ${c2}) calc(b + ${sel('0.8 - l')} * (a - b)) none none / none)`;
  const abMix = `color-mix(in oklab, oklab(from var(${pre}cb) none a b / 1), var(${pre}C))`;
  const abColor = `oklab(from ${abMix} none calc(l * a) calc(l * b) / none)`;
  const outLab = `color-mix(in oklab, color-mix(in oklab, oklab(from var(${pre}tgt) l none none / none), ${abColor}), oklab(from var(${pre}src) none none none / calc(alpha / 2 + 0.5)))`;
  const outExpr = `oklab(from ${outLab} l calc(a * min(1, 1e6 * l, 1e6 * (1 - l))) calc(b * min(1, 1e6 * l, 1e6 * (1 - l))) / calc(alpha * 2 - 1))`;
  return {
    steps: [
      { name: `${pre}c1`, expr: c1 },
      { name: `${pre}C`, expr: C },
    ],
    outExpr,
  };
}

// Shared IR tail builder for .okhsv class and --gamut-okhsv() @function from shared (cb, K, cusp).
function buildOkhsvTail(okPre = OKPRE, ovPre = '--gamut--ov-', oPre = OPRE, qmaxFn = null) {
  const ok = (x) => `var(${okPre}${x})`, n = (x) => `var(${ovPre}${x})`;
  const s = `clamp(0, ${ok('sn')}, 1)`, v = `clamp(0, ${ok('ln')}, 1)`;
  const pExpr = pipelineColor(
    `var(${oPre}cusp)`,
    [
      ['l', 'a / (1 - l)', `0.5 + (a - (a - 0.5 * l) * ${s}) / (1 - l)`],
      [`1 - 0.5 * ${s} / b`, `0.5 * ${s} * a / b`, '0'],
      ['l', 'a', toeInv('l')],
    ],
    { space: 'oklab', alpha: '1' },
  );
  // Carry Cvt = a*b/l directly in oklab.l (full float32 in Firefox, zero Q77 alpha quantization, no wide-gamut clamp).
  const tkMix = `color-mix(in oklab, oklab(from ${n('p')} calc(a * b / l) none none / 1), oklab(from var(${oPre}cb) none a b / none))`;
  const tk = `oklab(from ${tkMix} var(${oPre}mtk))`;
  const lv = `oklab(from ${n('p')} calc(0.5 + 0.25 * b) b b / 1)`;
  const qLms = `oklab(from color-mix(in oklab, ${tk}, ${lv}) var(${oPre}ml))`;
  const scCol = qmaxFn
    ? `oklab(from ${qmaxFn}(${qLms}) none none calc(exp(0 - log(max(1e-30, 64 * l)) / 3)) / none)`
    : `oklab(from ${qLms} none none calc(exp(0 - log(max(1e-30, 64 * var(${oPre}qmax))) / 3)) / none)`;
  const outMix = `color-mix(in oklab, oklab(from ${n('p')} l a none / 1), ${scCol})`;
  const qExpr = pipelineColor(
    outMix,
    [
      [`${v} * l`, 'a / l', 'b'],
      [toeInv('l'), 'a', 'b'],
      ['l * b', 'a * l * b', 'none'],
    ],
    { space: 'oklab', alpha: '1' },
  );
  const abMix = `color-mix(in oklab, oklab(from var(${oPre}cb) none a b / 1), oklab(from ${n('q')} a none none / none))`;
  const outExpr = `color-mix(in oklab, oklab(from ${n('q')} l none none / 1), oklab(from ${abMix} none calc(l * a) calc(l * b) / none))`;
  return {
    registers: [colorReg(`${ovPre}p`), colorReg(`${ovPre}q`)],
    steps: [
      { name: `${ovPre}p`, expr: pExpr },
      { name: `${ovPre}q`, expr: qExpr },
    ],
    outExpr,
  };
}

// Okhsl (#8659, #10110) from three numbers: shares the native-oklab cusp with .okhsv and .okhsl-from, and shares
// getCs + chroma interpolation + output with .okhsl-from (3 <number> input regs, 0 pow()).
export function okhslPart() {
  const I = numRegs(OKPRE, [['sn', '--gamut-okhsl-s', 0], ['ln', '--gamut-okhsl-l', 0.5]]);
  const sn = `var(${OKPRE}sn)`, ln = `var(${OKPRE}ln)`;
  const tgtExpr = `oklab(from oklab(clamp(0, ${ln}, 1) 0 0) calc(${toeInv('l')}) calc(${sn} * ${sel(`${ln} * (1 - ${ln})`)}) 0 / 1)`;
  const out = okhslOutSteps();
  return compileFamilyClass({
    doc: `/* Okhsl, hue, saturation and lightness over Oklab; #8659 (add Okhsl) and
   #10110 (a future-proof way to change lightness: in Okhsl, l = 1 is white and s = 1 the sRGB edge at any l).
   .okhsl: In: --gamut-okhsl-h (degrees or an angle, oklch()'s hue), --gamut-okhsl-s and --gamut-okhsl-l (0 to 1;
   none, a percentage or a unit reads as 0). Out: --gamut-out, as oklab(). ok_color.h's okhsl_to_srgb step by step. */`,
    registers: [
      ...parseProps(I.props),
      colorReg(`${OKPRE}hc`),
      colorReg(`${OPRE}cb`),
      colorReg(`${OPRE}K`),
      colorReg(`${OPRE}sr`),
      colorReg(`${OPRE}cusp`),
      colorReg(`${OPRE}qa`),
      colorReg(`${OPRE}qv`),
      colorReg(`${OPRE}qb`),
      colorReg(`${OPRE}qm`),
      colorReg(`${OPRE}tgt`),
    ],
    rules: [
      {
        selector: '.okhsl, .okhsv, .okhsl-from',
        decls: sharedCuspSteps(),
      },
      {
        selector: '.okhsl, .okhsv',
        decls: [
          { name: `${OKPRE}hc`, expr: 'oklch(from oklch(0.5 1 var(--gamut--ok-hi, 0)) 0.5 1 calc(h) / 1)' },
          { name: `${OPRE}cb`, expr: `oklab(from color-mix(in oklab, var(${OKPRE}hc), var(${OKPRE}hc)) 0 calc(alpha * a + 1 - alpha) calc(alpha * b) / none)` },
        ],
      },
      {
        selector: '.okhsl, .okhsl-from',
        decls: [
          ...edgeQuadMacros(OKPRE),
          ...getCsSharedMacros(),
          ...getCsSteps('q', `var(${OPRE}tgt)`),
          ...out.steps,
          { name: '--gamut-out', expr: out.outExpr },
        ],
      },
      {
        selector: '.okhsl',
        decls: [
          { name: '--gamut--ok-hi', expr: 'var(--gamut-okhsl-h)' },
          ...splitDecls(I.decls),
          { name: `${OPRE}src`, expr: 'black' },
          { name: `${OPRE}tgt`, expr: tgtExpr },
        ],
      },
    ],
  });
}

// Okhsv (#8659 names it with Okhsl) from three numbers: shares hue + native-oklab cusp with .okhsl and .okhsl-from.
export function okhsvPart() {
  const I = numRegs(OKPRE, [['sn', '--gamut-okhsv-s', 0], ['ln', '--gamut-okhsv-v', 1]]);
  const tail = buildOkhsvTail();
  return compilePartClass({
    name: 'okhsv',
    doc: `/* Okhsv, hue, saturation and value over Oklab; #8659 (add Okhsl) names it beside Okhsl.
   .okhsv: In: --gamut-okhsv-h (degrees or an angle, oklch()'s hue), --gamut-okhsv-s and --gamut-okhsv-v (0 to 1;
   none, a percentage or a unit reads as 0). Out: --gamut-out, as oklab(). ok_color.h's okhsv_to_srgb step by step. */`,
    registers: tail.registers,
    steps: [
      { name: '--gamut--ok-hi', expr: 'var(--gamut-okhsv-h)' },
      ...splitDecls(I.decls),
      ...tail.steps,
    ],
    outExpr: tail.outExpr,
    blocks: okGamutsBlocks(),
  });
}

// A color's own Okhsl (okhsl(from <color> h s l), #10110's case), its s and l replaceable, back to a color.
// Shares cusp (cb->K->sr->S->cusp) with .okhsl/.okhsv and shares getCs(q) + chroma + output with .okhsl.
function okhslFromOwnSteps(pre = OPRE) {
  const cb = `oklab(from oklab(from var(${pre}fix) hypot(a, b) a b / none) l calc(${ge0('l - 0.0001')} * (a / max(l, 1e-30) - 1) + 1) calc(${ge0('l - 0.0001')} * b / max(l, 1e-30)) / none)`;
  const sa = `oklab(from color-mix(in oklab, oklab(from var(${pre}cb) l none none / none), oklab(from var(${pre}pm) none l b / none)) clamp(0, ${ge0('l - 0.0001')} * l / (b + (1.25 - b / ${safe('a')}) * l), 1) calc(${ge0('l - 0.0001')} * (l - a + 1) - 1) calc(0.3125 * a * a / ${safe('b')}) / none)`;
  const sMix = `color-mix(in oklab, oklab(from var(${pre}sa) none a b / 1), oklab(from var(${pre}pm) calc(a - l) none none / none))`;
  const sh = `oklab(from ${sMix} none a calc(0.8 + 0.2 / (1 + b / ${safe('a')} - b / ${safe('l')})) / 1)`;
  const s = `oklab(from color-mix(in oklab, ${sh}, oklab(from var(${pre}sa) l none none / none)) none calc(l + ${ge0('a')} * (b - l)) none / none)`;
  const given = (x) => `clamp(0, sign(var(${pre}${x}) - 0.5), 1)`;
  const or = (x, off, own) => `(${own}) + ${given(x)} * (var(${pre}${x}) - ${off} - (${own}))`;
  // Skip toe(L) + toeInv(toe(L)) round-trip: when --gamut-okhsl-l is omitted (li=0), keep fix.l directly;
  // when given (li>=1), compute toeInv(li - 1) directly (0 sqrt, 3 fewer oklab hops).
  const lRep = `oklab(from oklab(max(0, var(${pre}li) - 1) 0 0) calc(${toeInv('l')}) none none / none)`;
  const lMix = `color-mix(in oklab, oklab(from var(${pre}fix) none l none / none), ${lRep})`;
  const lNode = `oklab(from ${lMix} calc(a + ${given('li')} * (l - a)) none none / none)`;
  const tgt = `oklab(from color-mix(in oklab, ${lNode}, var(${pre}s)) l calc((${or('si', 3, 'a')}) * clamp(0, sign(min(l, 1 - l) - 0.0001), 1)) 0 / 1)`;
  return [
    { name: `${pre}cb`, expr: cb },
    ...getCsSteps('p', `var(${pre}fix)`, pre),
    { name: `${pre}sa`, expr: sa },
    { name: `${pre}s`, expr: s },
    { name: `${pre}tgt`, expr: tgt },
  ];
}

export function okhslFromPart() {
  return compilePartClass({
    name: 'okhsl-from',
    doc: `/* A color's own Okhsl (okhsl(from <color> h s l)); #10110 (change lightness, future-proof),
   #8659. .okhsl-from: In: --gamut-in; --gamut-okhsl-l and --gamut-okhsl-s replace the color's own (each optional;
   none, or anything not a number, keeps the color's own). Out: --gamut-out, the color at its own Okhsl hue with that
   s and l (keeping its alpha; at alpha 0 its channels too: the alpha rides as 0.5 to 1 through the last mix, since a
   mix to alpha 0 loses the channels in Chrome). ok_color.h both ways in native oklab channels.
   A color past sRGB extrapolates (past Okhsl's pole even ok_color.h's own s turns negative). */`,
    registers: [
      NH1_REG,
      colorReg(`${OPRE}pa`),
      colorReg(`${OPRE}pv`),
      colorReg(`${OPRE}pb`),
      colorReg(`${OPRE}pm`),
      { name: `${OPRE}li`, syntax: '<number>', initial: '0' },
      { name: `${OPRE}si`, syntax: '<number>', initial: '0' },
    ],
    steps: [
      { name: `${OPRE}li`, expr: 'calc(clamp(0, var(--gamut-okhsl-l), 1) + 1)' },
      { name: `${OPRE}si`, expr: 'calc(clamp(-2, var(--gamut-okhsl-s), 4) + 3)' },
      { name: `${OPRE}src`, expr: 'var(--gamut-in, black)' },
      ...okhslFromOwnSteps(),
      { name: '--gamut--nh1-in', expr: `var(${OPRE}src)`, when: 'not-alpha' },
      { name: `${OPRE}fix`, expr: 'var(--gamut--nh1-out)', when: 'not-alpha' },
      { name: `${OPRE}fix`, expr: `var(${OPRE}src)`, when: 'alpha' },
      { name: `${OPRE}src`, expr: `if(${CURRENT('--gamut-in')}: transparent; else: var(--gamut-in, black))`, when: 'if' },
    ],
    skipOutDecl: true,
    blocks: [
      {
        at: NOT_FIREFOX_SUPPORTS,
        rules: [
          {
            selector: '.okhsl-from:where(.current)',
            decls: [
              { name: 'animation', expr: 'gamut-current-in 1s linear paused' },
              { name: `${OPRE}src`, expr: 'var(--gamut--res)' },
            ],
          },
          {
            selector: ':where(.okhsl-from.current)',
            decls: [{ name: 'color', expr: 'inherit' }],
          },
        ],
      },
    ],
  });
}

const CMYK_OUT = (() => {
  const v = (c) => `var(--gamut-cmyk-${c}, 0)`, ch = (x) => `calc((1 - clamp(0, ${x}, 1)) * (1 - alpha))`;
  return `color(from color(srgb ${v('c')} ${v('m')} ${v('y')} / ${v('k')}) srgb ${ch('r')} ${ch('g')} ${ch('b')} / var(--gamut-cmyk-alpha, 1))`;
})();

const DEVICE_CMYK_IR = {
  name: 'device-cmyk',
  doc: `/* CSS Color 5's device-cmyk(); #13934. .device-cmyk: In: --gamut-cmyk-c, -m, -y, -k (0 to 1 or 0% to
   100%, clamped) and --gamut-cmyk-alpha (default 1). Out: --gamut-out, CSS Color 5 §6.1's naive conversion to sRGB. */`,
  args: ['c', 'm', 'y', 'k', 'alpha'].map((c) => `--gamut-cmyk-${c}`),
  outExpr: CMYK_OUT,
};

// CSS Color 5 §6 device-cmyk(), which no engine ships: its naive conversion to sRGB (§6.1)
export function cmykPart() {
  return compilePartClass(DEVICE_CMYK_IR);
}

export function cmykDirectFunction(pool) {
  return compilePartFunction(DEVICE_CMYK_IR, pool);
}

// Direct @function backend for .okhsl, .okhsv, and .okhsl-from + their shared helpers (--gamut--ok-cusp,
// --gamut--ok-getcs, --gamut--ok-getcs-q), sharing the exact same native-oklab cusp + getCs IR as the class backend.
export function okhslDirectFunctions(pool) {
  const gamuts = okGamutsIr();
  const cuspSteps = sharedCuspSteps();
  const edgeDecls = edgeQuadMacros(OKPRE);
  const csMacros = getCsSharedMacros();
  const out = okhslOutSteps();

  const isOc = (s) => s.name.startsWith('--gamut--oc');
  const ocBase = gamuts.base.filter(isOc);
  const ocContainers = gamuts.containers.map((c) => ({ ...c, steps: c.steps.filter(isOc) })).filter((c) => c.steps.length);
  const mtkStep = cuspSteps.find((s) => s.name === `${OPRE}mtk`);
  const mlStep = cuspSteps.find((s) => s.name === `${OPRE}ml`);
  const qmaxStep = cuspSteps.find((s) => s.name === `${OPRE}qmax`);

  // Shared qmax helper: owns RGB matrix @containers ONCE for okhsl/okhsv/okhsl-from (eliminating 9 @container blocks!).
  const okQmaxFn = compileHelperFunction({
    fnName: '--gamut--ok-qmax',
    args: [`${OPRE}v <color>: transparent`],
    steps: [...ocBase, qmaxStep],
    containers: ocContainers,
    result: `oklab(from var(${OPRE}v) calc(var(${OPRE}qmax)) none none / 1)`,
    returnType: '<color>',
    paramSteps: false,
  }, pool);

  // Shared cusp helper: owns all 4 gamuts' cusp polynomials + RGB matrix ONCE in 3 @container blocks.
  const okCuspFn = compileHelperFunction({
    fnName: '--gamut--ok-cusp',
    args: [`${OPRE}cb <color>: transparent`],
    registers: [colorReg(`${OPRE}sr`)],
    steps: [...gamuts.base, ...cuspSteps.slice(0, -1).filter((s) => s !== mtkStep && s !== mlStep)],
    containers: gamuts.containers,
    result: cuspSteps.at(-1).expr,
    returnType: '<color>',
    paramSteps: false,
  }, pool);

  // Shared output helper: chroma interpolation + pole scaling reused by both --gamut-okhsl and --gamut-okhsl-from.
  const okOutFn = compileHelperFunction({
    fnName: '--gamut--ok-out',
    args: [
      `${OPRE}tgt <color>: transparent`,
      `${OPRE}qm <color>: transparent`,
      `${OPRE}cb <color>: transparent`,
      `${OPRE}src: black`,
    ],
    steps: out.steps,
    result: out.outExpr,
    returnType: '<color>',
    paramSteps: true,
  });

  // Shared getCs helper: takes L carrier color, reads cusp/K/mid from caller scope, calls --gamut--ok-qmax, returns (Cmid, Cmax, C0).
  const pSteps = getCsSteps('p', `var(${OPRE}lsrc)`, OPRE, '--gamut--ok-qmax');
  const okGetCsFn = compileHelperFunction({
    fnName: '--gamut--ok-getcs',
    args: [`${OPRE}lsrc <color>: transparent`],
    registers: [colorReg(`${OPRE}pa`), colorReg(`${OPRE}pv`), colorReg(`${OPRE}pb`)],
    steps: [
      mtkStep,
      mlStep,
      ...edgeDecls.filter((d) => d.name !== `${OKPRE}mid`),
      ...csMacros.filter((d) => d.name !== `${OPRE}mid`),
      ...pSteps.slice(0, -1),
    ],
    result: pSteps.at(-1).expr,
    returnType: '<color>',
    paramSteps: true,
  });
  const okGetCsQFn = compileHelperFunction({
    fnName: '--gamut--ok-getcs-q',
    args: [`${OPRE}ql <color>: transparent`],
    result: `--gamut--ok-getcs(var(${OPRE}ql))`,
    returnType: null,
  });

  const hueBaseRegs = [
    { name: `${OKPRE}hn`, syntax: '<number>', initial: '0' },
    { name: `${OKPRE}ha`, syntax: '<angle>', initial: '0deg' },
    { name: `${OKPRE}sn`, syntax: '<number>', initial: '0' },
    { name: `${OKPRE}ln`, syntax: '<number>', initial: '0' },
    colorReg(`${OPRE}cb`),
    colorReg(`${OPRE}cusp`),
  ];
  const hueCbSteps = (hProp, sProp, lProp, lDef) => [
    { name: `${OKPRE}hn`, expr: `var(${hProp}, 0)` },
    { name: `${OKPRE}ha`, expr: `var(${hProp}, 0deg)` },
    { name: `${OKPRE}sn`, expr: `var(${sProp}, 0)` },
    { name: `${OKPRE}ln`, expr: `var(${lProp}, ${lDef})` },
    { name: `${OPRE}cb`, expr: `oklab(0 cos((var(${OKPRE}hn) * 1deg + var(${OKPRE}ha))) sin((var(${OKPRE}hn) * 1deg + var(${OKPRE}ha))) / none)` },
    { name: `${OPRE}cusp`, expr: `--gamut--ok-cusp(var(${OPRE}cb))`, deps: [`${OPRE}cb`] },
  ];

  // --gamut-okhsl (0 @container blocks!)
  const sn = `var(${OKPRE}sn)`, ln = `var(${OKPRE}ln)`;
  const okhslFn = compilePartFunction({
    name: 'okhsl',
    args: ['--gamut-okhsl-h', '--gamut-okhsl-s', '--gamut-okhsl-l'],
    registers: [...hueBaseRegs, colorReg(`${OPRE}tgt`), colorReg(`${OPRE}qm`)],
    steps: [
      ...hueCbSteps('--gamut-okhsl-h', '--gamut-okhsl-s', '--gamut-okhsl-l', 0.5),
      edgeDecls.find((d) => d.name === `${OKPRE}mid`),
      csMacros.find((d) => d.name === `${OPRE}mid`),
      { name: `${OPRE}tgt`, expr: `oklab(from oklab(clamp(0, ${ln}, 1) 0 0) calc(${toeInv('l')}) calc(${sn} * ${sel(`${ln} * (1 - ${ln})`)}) none / none)` },
      { name: `${OPRE}qm`, expr: `--gamut--ok-getcs(var(${OPRE}tgt))`, deps: [`${OPRE}cusp`, `${OPRE}cb`, `${OPRE}mid`] },
    ],
    outExpr: `--gamut--ok-out(var(${OPRE}tgt), var(${OPRE}qm), var(${OPRE}cb), black)`,
  }, pool);

  // --gamut-okhsv (0 @container blocks!)
  const okhsvTail = buildOkhsvTail(OKPRE, '--gamut--ov-', OPRE, '--gamut--ok-qmax');
  const okhsvFn = compilePartFunction({
    name: 'okhsv',
    args: ['--gamut-okhsv-h', '--gamut-okhsv-s', '--gamut-okhsv-v'],
    registers: [...hueBaseRegs, ...okhsvTail.registers],
    steps: [
      mtkStep,
      mlStep,
      ...hueCbSteps('--gamut-okhsv-h', '--gamut-okhsv-s', '--gamut-okhsv-v', 1),
      ...okhsvTail.steps,
    ],
    outExpr: okhsvTail.outExpr,
  }, pool);

  // --gamut-okhsl-from (0 @container blocks!)
  const ownSteps = okhslFromOwnSteps();
  const getCsDeps = [`${OPRE}cusp`, `${OPRE}cb`, `${OPRE}mid`];
  const okhslFromFn = compilePartFunction({
    name: 'okhsl-from',
    fallback: 'in',
    args: ['--gamut-in gate', '--gamut-okhsl-s none', '--gamut-okhsl-l none'],
    registers: [
      { name: `${OPRE}li`, syntax: '<number>', initial: '0' },
      { name: `${OPRE}si`, syntax: '<number>', initial: '0' },
      colorReg(`${OPRE}cb`),
      colorReg(`${OPRE}cusp`),
      colorReg(`${OPRE}pm`),
      colorReg(`${OPRE}sa`),
      colorReg(`${OPRE}s`),
      colorReg(`${OPRE}tgt`),
      colorReg(`${OPRE}qm`),
    ],
    steps: [
      { name: `${OPRE}li`, expr: 'calc(clamp(0, var(--gamut-okhsl-l), 1) + 1)' },
      { name: `${OPRE}si`, expr: 'calc(clamp(-2, var(--gamut-okhsl-s), 4) + 3)' },
      { name: `${OPRE}src`, expr: 'var(--gamut-in, black)' },
      { name: `${OPRE}fix`, expr: `var(${OPRE}src)` },
      ownSteps[0], // cb
      { name: `${OPRE}cusp`, expr: `--gamut--ok-cusp(var(${OPRE}cb))`, deps: [`${OPRE}cb`] },
      edgeDecls.find((d) => d.name === `${OKPRE}mid`),
      csMacros.find((d) => d.name === `${OPRE}mid`),
      { name: `${OPRE}pm`, expr: `--gamut--ok-getcs(oklab(from var(${OPRE}fix) l a b / alpha))`, deps: getCsDeps },
      ...ownSteps.slice(5), // sa, s, tgt
      { name: `${OPRE}qm`, expr: `--gamut--ok-getcs-q(var(${OPRE}tgt))`, deps: getCsDeps },
    ],
    outExpr: `--gamut--ok-out(var(${OPRE}tgt), var(${OPRE}qm), var(${OPRE}cb), var(${OPRE}src))`,
  }, pool);

  return {
    helpersBefore: {
      okhsl: [okQmaxFn, okCuspFn, okGetCsFn, okOutFn],
      'okhsl-from': [okGetCsQFn],
    },
    byPart: new Map([
      ['okhsl', okhslFn],
      ['okhsv', okhsvFn],
      ['okhsl-from', okhslFromFn],
    ]),
  };
}
