// .contrast-color (CSS Color 6 contrast-color()) and .readable-text (WCAG 2 continuous range solver, sRGB/P3/Rec2020).
import { ALPHA_SUPPORTS, NOT_ALPHA_SUPPORTS } from './common.mjs';
import {
  compileFamilyClass,
  compilePartClass,
  compilePartFunction,
  schedulePartIr,
  splitDecls,
} from './part-ir.mjs';
import { PIPE_CONTRAST_MACROS } from './rcs-macros.mjs';

// CSS Color 6 §2 contrast-color(<base> tbd-bg wcag2(<target>)?, <candidate>#), base as background. Numbers ride in
// xyz-d65 channels (a mix fills one color's none channels from the other's, exactly, in the mix's own space); a
// candidate is picked by alpha: its leaf has its own alpha when it wins, 0 otherwise, and a tree of color-mix()es keeps
// the one leaf. Chrome substitutes and re-parses each declaration holding a var() on every element, and a calc()
// operation costs about 0.4 us, so every test is written once and short.
function contrastColorSpec() {
  const CC = 6;
  const v = (n) => `var(--gamut--cc-${n})`;
  const fbExpr = Array.from({ length: CC }, (_, i) => i + 1).reduceRight((d, j) => (d ? `var(--gamut-try-${j}, ${d})` : `var(--gamut-try-${j})`), '');
  const t = (k) => (k === 1 ? 'var(--gamut--cc-fb, white)' : `var(--gamut-try-${k}, var(--gamut--cc-bk))`);
  const T = (k) => v(k > CC ? 'wb' : `c${k}`);
  const zeroBody = 'calc(r + 0) calc(g + 0) calc(b + 0) / calc(alpha + 0)';
  const zero = (x) => `color(from ${x} srgb var(--gamut--cc-z))`;
  const ly = 'calc(max(0, y) + 0.05)';
  const over = (top) => `color-mix(in srgb, ${top}, color-mix(in srgb, ${v('b')}, color(from ${top} srgb var(--gamut--cc-i))))`;
  // Share bank-'t' <number> validator (--gamut--rt-ratio, initial -1) with .readable-text:
  // frees the 4th <color> slot for pinned `p` (0 extra @property, 0 log(), 7x fewer winner evaluations).
  const tm = 'max(0, sign(var(--gamut--rt-ratio) + 0.5))';
  const crT = 'max(1, var(--gamut--rt-ratio))';
  const ge = (a, b) => `clamp(0, sign(${a} - (${b})) + 1, 1)`;
  const W = ge('max(1.05, y) / max(0.05, min(1.05, y))', `min(20 * y, ${crT} + 9999 * (1 - ${tm}))`);
  const regs = ['b', 'd1', 'd2', 'p'];
  const crMix = (k) => `color-mix(in xyz-d65, color(from ${over(T(k))} xyz-d65 var(--gamut--cc-ly)), ${v('lb')})`;
  const pack3 = (k0) => `color-mix(in xyz-d65, color-mix(in xyz-d65, color(from ${crMix(k0)} xyz-d65 var(--gamut--cc-r0)), color(from ${crMix(k0 + 1)} xyz-d65 var(--gamut--cc-r1))), color(from ${crMix(k0 + 2)} xyz-d65 var(--gamut--cc-r2)))`;
  const wbExpr = `color(from color(from ${v('lb')} xyz-d65 none none none / calc(${W})) srgb alpha alpha alpha / 1)`;
  // Max of all 6 ratios in 1 hop from pinned d1/d2; threshold th = target (if tm=1) or max*(1 - 1e-5) (if tm=0).
  const m12 = `color-mix(in xyz-d65, color(from ${v('d1')} xyz-d65 max(x, y, z) none 0 / 1), color(from ${v('d2')} xyz-d65 none max(x, y, z) 0 / 1))`;
  const thExpr = `color(from ${m12} xyz-d65 none none calc(max(x, y) + ${tm} * (${crT} - max(x, y)) - (1 - ${tm}) * 1e-5 * max(x, y)) / none)`;
  // Pack 6 pass bits into 3 exact 2-bit xyz-d65 channels: x = p1 + 2*p2, y = p3 + 2*p4, z = p5 + 2*p6 (0 sequential chain!).
  const thRef = 'var(--gamut--cc-th, black)';
  const g12 = `color(from color-mix(in xyz-d65, color(from ${v('d1')} xyz-d65 x y none / none), ${thRef}) xyz-d65 var(--gamut--cc-pb) none 0 / 1)`;
  const c34 = `color-mix(in xyz-d65, color-mix(in xyz-d65, color(from ${v('d1')} xyz-d65 z none 0 / 1), color(from ${v('d2')} xyz-d65 none x 0 / 1)), color(from ${thRef} xyz-d65 none none calc(2 * z) / 1))`;
  const g34 = `color(from ${c34} xyz-d65 none var(--gamut--cc-pb) 0 / 1)`;
  const g56 = `color(from color-mix(in xyz-d65, color(from ${v('d2')} xyz-d65 y z none / none), ${thRef}) xyz-d65 none none calc(2 * var(--gamut--cc-pb)) / 1)`;
  const pExpr = `color-mix(in xyz-d65, color-mix(in xyz-d65, ${g12}, ${g34}), ${g56})`;
  const winAlpha = [
    'mod(x, 2)',
    'max(0, 1 - abs(x - 2))',
    'calc((1 - sign(x)) * mod(y, 2))',
    'calc((1 - sign(x)) * max(0, 1 - abs(y - 2)))',
    'calc((1 - sign(x + y)) * mod(z, 2))',
    'calc((1 - sign(x + y)) * max(0, 1 - abs(z - 2)))',
    'calc(1 - sign(x + y + z))',
  ];
  const leaf = (k) => `color(from color-mix(in srgb, ${T(k)}, color(from color(from ${v('p')} xyz-d65 0 0 0 / ${winAlpha[k - 1]}) srgb none none none / alpha)) srgb var(--gamut--cc-l))`;
  const node = (a, b) => `color(from color-mix(in srgb, ${a}, ${b}) srgb var(--gamut--cc-n))`;
  const tree = (ks) => (ks.length === 1 ? leaf(ks[0]) : node(tree(ks.slice(0, ks.length >> 1)), tree(ks.slice(ks.length >> 1))));
  const out = tree(Array.from({ length: CC + 1 }, (_, i) => i + 1));
  const crExpr = 'max(x, y) / max(0.05, min(x, y))';
  const steps = [
    { name: '--gamut--cc-z', expr: zeroBody },
    { name: '--gamut--cc-ly', expr: `${ly} none none / none` },
    { name: '--gamut--cc-i', expr: 'none none none / calc(1 - alpha)' },
    { name: '--gamut--cc-r0', expr: `calc(${crExpr}) none 0 / 1` },
    { name: '--gamut--cc-r1', expr: `none calc(${crExpr}) 0 / 1` },
    { name: '--gamut--cc-r2', expr: `none none calc(2 * ${crExpr}) / 1` },
    { name: '--gamut--cc-pb', expr: 'calc(clamp(0, sign(x - z) + 1, 1) + 2 * clamp(0, sign(y - z) + 1, 1))' },
    { name: '--gamut--cc-l', expr: 'r g b / calc(2 * alpha - 1)' },
    { name: '--gamut--cc-n', expr: 'r g b / calc(2 * alpha)' },
    { name: '--gamut--cc-fb', expr: fbExpr },
    { name: '--gamut--cc-bk', expr: 'var(--gamut--cc-fb, black)' },
    { name: '--gamut--rt-ratio', expr: 'var(--gamut-ratio, -1)' },
    { name: '--gamut--cc-b', expr: `color(from color-mix(in srgb, ${zero('var(--gamut-bg, Canvas)')}, color-mix(in srgb, color(from Canvas srgb r g b / none), color(from var(--gamut-bg, Canvas) srgb var(--gamut--cc-i)))) srgb r g b / none)` },
    { name: '--gamut--cc-lb', expr: `color(from ${v('b')} xyz-d65 none ${ly} none / none)` },
    { name: '--gamut--cc-wb', expr: wbExpr },
    ...Array.from({ length: CC }, (_, i) => ({ name: `--gamut--cc-c${i + 1}`, expr: zero(t(i + 1)) })),
    { name: '--gamut--cc-d1', expr: pack3(1) },
    { name: '--gamut--cc-d2', expr: pack3(4) },
    { name: '--gamut--cc-th', expr: thExpr },
    { name: '--gamut--cc-p', expr: pExpr },
  ];
  return {
    name: 'contrast-color',
    doc: `/* CSS Color 6's contrast-color() with candidates and a WCAG 2.2 target; #11534 (your own light and dark colors, resolved 2025-01-30 to extend
   contrast-color() later), #11619 (pick from a set), #7358 (translucent colors composited first, resolved 2022-08-02).
   .contrast-color: In: --gamut-bg, the base, a background (default Canvas); --gamut-try-1 to --gamut-try-${CC}, the
   candidates, slots left unset skipped (without any: white, black); --gamut-ratio, the WCAG 2.1 ratio to reach (aa 4.5,
   aa large 3, aaa 7; none, 0 or below, or anything not a number: no target). A none component counts as 0.
   Out: --gamut-text, the winning candidate as given. With a target, the first candidate that reaches it, then white,
   then black, else whichever of the two contrasts more (white on a tie); without one, the candidate that contrasts
   most (the first on a tie). Translucent colors are composited first: the base over Canvas, each candidate over the
   base (in sRGB, as the page paints). Luminance as the browser converts to xyz-d65. */`,
    args: ['--gamut-bg', '--gamut-ratio none', ...Array.from({ length: CC }, (_, i) => `--gamut-try-${i + 1}`)],
    outProp: '--gamut-text',
    registers: [
      { name: '--gamut--rt-ratio', syntax: '<number>', initial: '-1', pin: true },
      ...regs.map((n) => ({ name: `--gamut--cc-${n}`, syntax: '<color>', initial: 'transparent', pin: true })),
    ],
    steps,
    outExpr: out,
  };
}

export function contrastColor() {
  return compilePartClass(schedulePartIr(contrastColorSpec()));
}

export function contrastColorDirectFunction(pool) {
  return compilePartFunction(schedulePartIr(contrastColorSpec()), pool);
}

// Programmatic PartIR generator for .readable-text (WCAG 2 continuous range contrast solver across sRGB, Display-P3,
// and Rec2020 screens). Luminance Y is linear along the srgb-linear seed-to-end range, so one unified pipeline
// solves both unseeded (seed = bg, end = auto white/black) and seeded (--gamut-readable-from/to) ranges in 0 frames.
function readableTextSpec() {
  const MID_Y = 0.229129; // 0.179129 + 0.05 (luminance shifted by +0.05 eliminates 8 +/-0.05 offsets downstream)
  const EPS = 0.000001;
  const P3_MARGIN = 1.0076;
  const REC2020_MARGIN = 1.0082;
  const pos = (x) => `max(0, sign(${x}))`;
  const ge0 = (x) => `min(1, sign(${x}) + 1)`;

  const unsetEnd = pos('-500 - r');
  const quantBg = (inSpace) => `color(from var(--gamut--rt-bg) ${inSpace} var(--gamut--pm-va) / 1)`;
  const endQ = `color(from var(--gamut-readable-to, color(srgb -1000 0 0)) srgb var(--gamut--pm-va) / calc(1 - ${unsetEnd}))`;
  const seedQ = 'color(from var(--gamut-readable-from, var(--gamut--rt-bg)) srgb var(--gamut--pm-va) / 1)';
  const ybColor = 'color(from var(--gamut--rt-bq) srgb-linear none none calc(var(--gamut--pm-vm) + 0.05) / 1)';
  const yeColor = 'color(from var(--gamut--rt-eq) srgb-linear none calc((var(--gamut--pm-vm) + 0.05) * alpha + alpha - 1) none / 1)';
  const ysColor = 'color(from var(--gamut--rt-sq) srgb-linear calc(var(--gamut--pm-vm) + 0.05) none none / 1)';
  const triY = `color-mix(in srgb-linear, color-mix(in srgb-linear, ${yeColor}, ${ysColor}), ${ybColor})`;
  const resolveEndY = `color(from ${triY} srgb-linear r calc(g + ${pos('0 - g')} * (0.05 + var(--gamut--rt-md) + var(--gamut--rt-br) * (${pos('r - b')} - var(--gamut--rt-md)) - g)) b / none)`;

  const up = 'var(--gamut--rt-up0)';
  const km = 'var(--gamut--rt-km)';
  const tRaw = `calc((b * (${up} * ${km} + (1 - ${up}) / ${km}) - r) / (g - r + 1 - abs(sign(g - r))))`;
  const seedPasses = `calc(${ge0('max(r, b) - var(--gamut--rt-k) * min(r, b)')})`;
  const endBetter = `calc(${pos('max(g, b) * min(r, b) - max(r, b) * min(g, b)')})`;
  const solveStage = `color(from ${resolveEndY} srgb-linear ${tRaw} ${seedPasses} ${endBetter} / calc(0.75 + 0.25 * sign(g - r)))`;
  const rtT = `color(from ${solveStage} srgb-linear calc(sign(alpha - 0.75) * (1 - g) * clamp(0, r, b)) none none / none)`;

  // Zero-bit-pack srgb-linear affine interpolation: end_lin = eq over auto_wb, out = seed_lin + u * (end_lin - seed_lin),
  // scaling (r, g) and (b) by float32 channel u (immune to Firefox Q77 color-mix alpha quantization).
  const autoWb = `color(from var(--gamut--rt-t) srgb-linear calc(${pos('r')}) calc(${pos('r')}) calc(${pos('r')}) / none)`;
  const endLin = `color-mix(in srgb-linear, var(--gamut--rt-eq), color-mix(in srgb-linear, ${autoWb}, color(from var(--gamut--rt-eq) srgb-linear none none none / calc(1 - alpha))))`;
  const diff = `color-mix(in srgb-linear, ${endLin}, color(from var(--gamut--rt-sq) srgb-linear calc(-1 * r) calc(-1 * g) calc(-1 * b) / 0.5))`;
  const uB = `color(from var(--gamut--rt-t) srgb-linear none none calc(2 * min(1, abs(r) + ${EPS} * var(--gamut--rt-im))) / 1)`;
  const rg = 'color(from color-mix(in srgb-linear, color(from var(--gamut--rt-df) srgb-linear r g none / 1), var(--gamut--rt-ub)) srgb-linear calc(2 * r * b) calc(2 * g * b) none / 1)';
  const bl = 'color(from color-mix(in srgb-linear, color(from var(--gamut--rt-df) srgb-linear b none none / 1), var(--gamut--rt-ub)) srgb-linear none none calc(2 * r * b) / 1)';
  const linOut = `color-mix(in srgb-linear, color(from var(--gamut--rt-sq) srgb-linear calc(2 * r) calc(2 * g) calc(2 * b) / 1), color-mix(in srgb-linear, ${rg}, ${bl}))`;
  const ah = 'color(from var(--gamut--rt-t) srgb-linear none none none / calc(0.375 + 0.125 * var(--gamut--rt-im) * sign(r)))';
  const baseOut = `color(from color(from color-mix(in srgb-linear, color(from ${linOut} srgb-linear r g b / none), ${ah}) xyz-d65 x y z / alpha) srgb var(--gamut--pm-vu))`;

  const baseSteps = [
    { name: '--gamut--rt-k', expr: '(max(1, var(--gamut--rt-ratio)) + 3.5 * max(0, sign(-0.5 - var(--gamut--rt-ratio))))' },
    { name: '--gamut--rt-km', expr: 'max(1, var(--gamut--rt-k) * var(--gamut--rt-m))' },
    { name: '--gamut--rt-md', expr: pos(`${MID_Y} - b`) },
    { name: '--gamut--rt-up0', expr: pos('g - r') },
    { name: '--gamut--rt-br', expr: `(${ge0('min(1.05 / b, 20 * b) - var(--gamut--rt-k)')} * abs(sign(r - b)))` },
    { name: '--gamut--rt-im', expr: 'sign(abs(r) - r * r)' },
    { name: '--gamut--rt-m', expr: '1' },
    { name: '--gamut--rt-eq', expr: endQ },
    { name: '--gamut--rt-sq', expr: seedQ },
    { name: '--gamut--rt-bq', expr: quantBg('srgb') },
    { name: '--gamut--rt-ratio', expr: 'var(--gamut-ratio, 4.5)' },
    { name: '--gamut--rt-t', expr: rtT },
    { name: '--gamut--rt-df', expr: diff },
    { name: '--gamut--rt-ub', expr: uB },
  ];
  const p3Steps = [
    { name: '--gamut--rt-m', expr: String(P3_MARGIN) },
    { name: '--gamut--rt-bq', expr: quantBg('display-p3') },
  ];
  const recSteps = [
    { name: '--gamut--rt-m', expr: String(REC2020_MARGIN) },
    { name: '--gamut--rt-bq', expr: quantBg('rec2020') },
  ];

  return {
    baseSteps,
    baseOut,
    p3Steps,
    recSteps,
  };
}

export function readableTextPart() {
  const { baseSteps, baseOut, p3Steps, recSteps } = readableTextSpec();
  return compileFamilyClass({
    registers: [
      { name: '--gamut-text', syntax: '<color>', inherits: true, initial: 'black' },
      { name: '--gamut--rt-ratio', syntax: '<number>', initial: '-1' },
      { name: '--gamut--rt-t', syntax: '<color>', initial: 'transparent' },
    ],
    rules: [
      { selector: '.readable-text', decls: [...baseSteps, { name: '--gamut-text', expr: baseOut }] },
    ],
    blocks: [
      {
        at: '@media (color-gamut: p3)',
        rules: [{ selector: '.readable-text', decls: p3Steps }],
      },
      {
        at: '@media (color-gamut: rec2020)',
        rules: [{ selector: '.readable-text', decls: recSteps }],
      },
    ],
  });
}

export function readableTextBgPart() {
  // Single-expression WebKit Q3 none-hue normalization (matches IN0's oklab oklch/lch mix, 0 extra @property).
  const webkitBg = 'oklab(from color-mix(in oklab, oklab(from oklch(from var(--gamut-bg) l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from var(--gamut-bg) l min(c, 400) calc(h)) l a b / 0.000001)) l a b / 1)';
  const rtMacros = PIPE_CONTRAST_MACROS.filter((m) => !m.startsWith('--gamut--pm-vl:'));
  return compileFamilyClass({
    registers: [
      { name: '--gamut--rt-bg', syntax: '<color>', initial: 'transparent' },
    ],
    blocks: [
      {
        at: NOT_ALPHA_SUPPORTS,
        rules: [{
          selector: '.readable-text',
          decls: [{ name: '--gamut--rt-bg', expr: webkitBg }],
        }],
      },
      {
        at: ALPHA_SUPPORTS,
        rules: [{
          selector: '.readable-text',
          decls: [{ name: '--gamut--rt-bg', expr: 'var(--gamut-bg)' }],
        }],
      },
      {
        selector: '.readable-text',
        decls: splitDecls(rtMacros.join(' ')),
      },
    ],
  });
}

export function readableTextDirectFunctions(pool) {
  const { baseSteps, baseOut, p3Steps, recSteps } = readableTextSpec();
  const pmSteps = splitDecls(PIPE_CONTRAST_MACROS.filter((m) => !m.startsWith('--gamut--pm-vl:')).join(' '));
  const rtFn = compilePartFunction({
    name: 'readable-text',
    fallback: 'black',
    args: ['--gamut-bg', '--gamut-ratio', '--gamut-readable-from none', '--gamut-readable-to none'],
    registers: [
      { name: '--gamut--rt-bg', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-ratio', syntax: '<number>', initial: '-1' },
    ],
    steps: [
      ...pmSteps,
      { name: '--gamut--rt-bg', expr: 'var(--gamut-bg)' },
      ...baseSteps,
    ],
    outExpr: baseOut,
    media: [
      { cond: '(color-gamut: p3)', steps: p3Steps },
      { cond: '(color-gamut: rec2020)', steps: recSteps },
    ],
  }, pool);

  return {
    helpersBefore: {},
    byPart: new Map([['readable-text', rtFn]]),
  };
}
