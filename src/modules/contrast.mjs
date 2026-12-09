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
  // Validate --gamut-ratio in a pooled <color> register (0 extra @property; eliminates --gamut--tn0 <number> slot).
  const ge = (a, b) => `clamp(0, sign(${a} - (${b})) + 1, 1)`;
  const lbRt = `color-mix(in xyz-d65, ${v('lb')}, color(from ${v('rt')} xyz-d65 x none none / none))`;
  const W = ge('max(1.05, y) / max(0.05, min(1.05, y))', 'min(20 * y, max(1, x - 1) + 9999 * (1 - sign(x)))');
  const regs = ['b', 'd1', 'd2', 'd3', 'p', 'rt'];
  const crMix = (k) => `color-mix(in xyz-d65, color(from ${over(T(k))} xyz-d65 var(--gamut--cc-ly)), ${v('lb')})`;
  const pack2 = (k0) => `color-mix(in xyz-d65, color(from ${crMix(k0)} xyz-d65 var(--gamut--cc-r0)), color(from ${crMix(k0 + 1)} xyz-d65 var(--gamut--cc-r1)))`;
  const wbExpr = `color(from color(from ${lbRt} xyz-d65 none none none / calc(${W})) srgb alpha alpha alpha / 1)`;
  // Max of all 6 ratios across uniform 2-ary d1/d2/d3; threshold th = target (if y>0) or max*(1 - 1e-5) (if y=0).
  const m12 = `color-mix(in xyz-d65, color(from ${v('d1')} xyz-d65 max(x, y) none 0 / 1), color(from ${v('d2')} xyz-d65 none max(x, y) 0 / 1))`;
  const m123 = `color(from color-mix(in xyz-d65, ${m12}, color(from ${v('d3')} xyz-d65 none none calc(2 * max(x, y)) / 1)) xyz-d65 max(x, y, z) none 0 / 1)`;
  const thExpr = `color(from color-mix(in xyz-d65, ${m123}, color(from ${v('rt')} xyz-d65 none x 0 / 1)) xyz-d65 none none calc(x + sign(y) * (max(1, y - 1) - x) - (1 - sign(y)) * 1e-5 * x) / none)`;
  // Pack 6 pass bits into 3 exact 2-bit xyz-d65 channels: x = p1 + 2*p2, y = p3 + 2*p4, z = p5 + 2*p6 (3 uniform hops!).
  const thRef = 'var(--gamut--cc-th, black)';
  const gPair = (d, dst) => `color(from color-mix(in xyz-d65, color(from ${v(d)} xyz-d65 x y none / none), ${thRef}) xyz-d65 ${dst})`;
  const pExpr = `color-mix(in xyz-d65, color-mix(in xyz-d65, ${gPair('d1', 'var(--gamut--cc-pb) none 0 / 1')}, ${gPair('d2', 'none var(--gamut--cc-pb) 0 / 1')}), ${gPair('d3', 'none none calc(2 * var(--gamut--cc-pb)) / 1')})`;
  const winAlpha = [
    'mod(x, 2)',
    'calc(sign(x) - mod(x, 2))',
    'calc((1 - sign(x)) * mod(y, 2))',
    'calc((1 - sign(x)) * (sign(y) - mod(y, 2)))',
    'calc((1 - sign(x + y)) * mod(z, 2))',
    'calc((1 - sign(x + y)) * (sign(z) - mod(z, 2)))',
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
    { name: '--gamut--cc-pb', expr: 'calc(clamp(0, sign(x - z) + 1, 1) + 2 * clamp(0, sign(y - z) + 1, 1))' },
    { name: '--gamut--cc-l', expr: 'r g b / calc(2 * alpha - 1)' },
    { name: '--gamut--cc-n', expr: 'r g b / calc(2 * alpha)' },
    { name: '--gamut--cc-fb', expr: fbExpr },
    { name: '--gamut--cc-bk', expr: 'var(--gamut--cc-fb, black)' },
    { name: '--gamut--cc-rt', expr: 'color(xyz-d65 calc(max(0, var(--gamut-ratio) + 0) + 1) 0 0 / 1)' },
    { name: '--gamut--cc-b', expr: `color(from color-mix(in srgb, ${zero('var(--gamut-bg, Canvas)')}, color-mix(in srgb, color(from Canvas srgb r g b / none), color(from var(--gamut-bg, Canvas) srgb var(--gamut--cc-i)))) srgb r g b / none)` },
    { name: '--gamut--cc-lb', expr: `color(from ${v('b')} xyz-d65 none ${ly} none / none)` },
    { name: '--gamut--cc-wb', expr: wbExpr },
    ...Array.from({ length: CC }, (_, i) => ({ name: `--gamut--cc-c${i + 1}`, expr: zero(t(i + 1)) })),
    { name: '--gamut--cc-d1', expr: pack2(1) },
    { name: '--gamut--cc-d2', expr: pack2(3) },
    { name: '--gamut--cc-d3', expr: pack2(5) },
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
    registers: regs.map((n) => ({ name: `--gamut--cc-${n}`, syntax: '<color>', initial: 'transparent', pin: true })),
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
  const ysC = 'color(from var(--gamut--rt-sq) srgb-linear calc(var(--gamut--pm-vm) + 0.05) none 0 / 1)';
  const ybC = 'color(from var(--gamut--rt-bq) srgb-linear none calc(var(--gamut--pm-vm) + 0.05) 0 / 1)';
  const yb2C = 'color(from var(--gamut--rt-bq) srgb-linear none none calc(2 * (var(--gamut--pm-vm) + 0.05)) / 1)';
  const rvC = 'color(from var(--gamut--rt-rv) srgb-linear none none calc(2 * (r + 4.5 * (1 - sign(r)))) / 1)';
  const ysYbRv = `color-mix(in srgb-linear, color-mix(in srgb-linear, ${ysC}, ${ybC}), ${rvC})`;
  const kmExpr = 'max(1, b * var(--gamut--rt-m))';
  const mdExpr = pos(`${MID_Y} - g`);
  const brExpr = `(${ge0('min(1.05 / g, 20 * g) - b')} * ${pos('abs(r - g) - 1e-6')})`;
  const autoEndY = `(0.05 + ${mdExpr} + ${brExpr} * (${pos('r - g')} - ${mdExpr}))`;
  const seedFails = pos('b * min(r, g) - max(r, g)');
  const p1Expr = `color(from ${ysYbRv} srgb-linear calc(${autoEndY}) calc((g * ${kmExpr} - r) * ${seedFails}) calc((g / ${kmExpr} - r) * ${seedFails}) / 1)`;
  const yeC = 'color(from var(--gamut--rt-eq) srgb-linear calc((var(--gamut--pm-vm) + 0.05) * alpha + alpha - 1) none 0 / 1)';
  const p1rC = 'color(from var(--gamut--rt-p1) srgb-linear none r 0 / 1)';
  const yeRes = `color(from color-mix(in srgb-linear, ${yeC}, ${p1rC}) srgb-linear none calc(r + ${pos('0 - r')} * (g - r)) 0 / 1)`;
  const dStage = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, ${ysC}, ${yeRes}), ${yb2C}) srgb-linear calc(${pos('max(g, b) * min(r, b) - max(r, b) * min(g, b)')} / (g - r + 1 - abs(sign(g - r)))) none none / 1)`;
  const rtT = `color(from color-mix(in srgb-linear, ${dStage}, color(from var(--gamut--rt-p1) srgb-linear none g b / 1)) srgb-linear calc(sign(r) * clamp(0, r * (${pos('r')} * g + (1 - ${pos('r')}) * b), 1)) none none / none)`;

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
    { name: '--gamut--rt-im', expr: 'sign(abs(r) - r * r)' },
    { name: '--gamut--rt-m', expr: '1' },
    { name: '--gamut--rt-eq', expr: endQ },
    { name: '--gamut--rt-sq', expr: seedQ },
    { name: '--gamut--rt-bq', expr: quantBg('srgb') },
    { name: '--gamut--rt-p1', expr: p1Expr },
    { name: '--gamut--rt-t', expr: rtT },
    { name: '--gamut--rt-df', expr: diff },
    { name: '--gamut--rt-ub', expr: uB },
    { name: '--gamut--rt-rv', expr: 'color(srgb-linear max(1, var(--gamut-ratio) + 0) 0 0 / 1)' },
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
      { name: '--gamut--rt-rv', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-p1', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-t', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-eq', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--rt-df', syntax: '<color>', initial: 'transparent' },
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
  // Single-expression WebKit Q3 none-hue normalization, gated to in-gamut greys so extended/negative channels bypass oklab.
  const webkitBg = 'oklab(from color-mix(in oklab, oklab(from oklch(from var(--gamut-bg) l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from var(--gamut-bg) l min(c, 400) calc(h)) l a b / 0.000001)) l a b / 1)';
  const isQ3 = 'max(0, sign(1e-5 - max(max(r, g, b) - min(r, g, b), -1 * min(r, g, b), max(r, g, b) - 1)))';
  const safeWebkitBg = `color(from color-mix(in srgb, color(from var(--gamut-bg) srgb r g b / calc(1 - var(--gamut--rt-q3))), color-mix(in srgb, color(from ${webkitBg} srgb r g b / none), color(from var(--gamut-bg) srgb none none none / var(--gamut--rt-q3)))) srgb r g b / 1)`;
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
          decls: [
            { name: '--gamut--rt-q3', expr: isQ3 },
            { name: '--gamut--rt-bg', expr: safeWebkitBg },
          ],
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
      { name: '--gamut--rt-rv', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      ...pmSteps,
      { name: '--gamut--rt-bg', expr: 'var(--gamut-bg)' },
      ...baseSteps.filter((s) => s.name === '--gamut--rt-rv'),
      ...baseSteps.filter((s) => s.name !== '--gamut--rt-rv'),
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
