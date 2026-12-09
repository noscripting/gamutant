// .color-mix (CSS Color 5's color-mix() of up to six colors, and the paint mix, spectral.js 3.0.0), .color-layers
// (Compositing 1's blend modes), .color-interpolate (CSS Values 5's 8-stop color fold), and .fit-gradient (gradient
// stops, each mapped).
import paintData from '../paint.json' with { type: 'json' };
import { FIREFOX_SUPPORTS, FN_SUPPORTS, GUARD, IF_SUPPORTS, NOT_PCT_DIV_SUPPORTS, SEED } from './common.mjs';
import { hwTargetDispatch } from './hw-alu.mjs';
import { minde } from './mapping.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, splitDecls } from './part-ir.mjs';

// CSS Color 6 §3 color-layers([<blend-mode>,]? <color>#): the first color on top (WPT's reference stacks them so),
// each layer composited source-over onto the ones below with Compositing 1's blend (§5.8, §10.2), in sRGB as the page
// paints. A step: S, the layer, onto B, the layers below. Its two alphas ride in one color's channels (a color of
// alpha 0 loses its channels in a mix, so no number rides with alpha 0); Cs' = (1 - ab) Cs + ab B(Cb, Cs) is a mix
// whose alphas are its weights; then S' (alpha as) mixes with B given alpha ab (1 - as), and the alpha is doubled back.
const LAYERS = 6;
// B(cb, cs) of each separable mode, with cb in r and cs in g, each clamped to 0..1 (the range the modes are defined on;
// colors past sRGB have channels outside it) (Compositing 1 §10.2); color-dodge and color-burn divide
// by at least 1e-30, which keeps their own first cases (cb = 0, cb = 1) exact and the rest past float32's 1e-12
// channels (at 1e-9, dodge of cb 1e-12 under cs 1 gave 0.001 for 1: an audit, 2026-10-28); dodge takes its
// second case, cs = 1, apart: 1 over any cb above 0 (cb 1e-31 under white gave 0.1, an audit, 2026-10-29).
// Burn's needs no such case: 1 - cb, cb a float32 below 1, is 6e-8 at least
const BLEND = {
  multiply: 'r * g',
  screen: 'r + g - r * g',
  overlay: '2 * r * g + clamp(0, sign(r - 0.5), 1) * (2 * r - 1) * (1 - 2 * g)',
  darken: 'min(r, g)',
  lighten: 'max(r, g)',
  'color-dodge': 'clamp(0, sign(r), 1) * min(1, r / max(1e-30, 1 - g) + clamp(0, sign(g - 1) + 1, 1))',
  'color-burn': '1 - min(1, (1 - r) / max(1e-30, g))',
  'hard-light': '2 * r * g + clamp(0, sign(g - 0.5), 1) * (2 * g - 1) * (1 - 2 * r)',
  'soft-light': 'r + (2 * g - 1) * (r * (1 - r) + max(0, sign(g - 0.5)) * (r * r - 2 * r + max(0, sign(r - 0.25)) * sqrt(max(0, r)) + (1 - max(0, sign(r - 0.25))) * ((16 * r - 12) * r + 4) * r))',
  difference: 'abs(r - g)',
  exclusion: 'r + g - 2 * r * g',
};
// The non-separable modes (Compositing 1 §10.2), each on whole colors: hue SetLum(SetSat(Cs, Sat(Cb)), Lum(Cb)),
// saturation SetLum(SetSat(Cb, Sat(Cs)), Lum(Cb)), color SetLum(Cs, Lum(Cb)), luminosity SetLum(Cb, Lum(Cs)). A step
// takes a color's three channels and one number, which rides in the alpha as 0.5 + n / 2 (never 0, so the channels
// survive the mix). SetLum's ClipColor is branch-free: C' = L + (C - Lum(C)) f1 f2, f1 = min(1, L / (Lum(C) - min C)),
// f2 = min(1, (1 - L) / (max C - Lum(C))), as §10.2's two ifs (with min and max read once) give.
const NONSEP = { hue: ['S', 'sat', 'B'], saturation: ['B', 'sat', 'S'], color: ['S'], luminosity: ['B', 'lum', 'S'] };
function layersBaseIr({ inlineA4 = false } = {}) {
  const v = (n) => `var(--gamut--ly-${n})`;
  const L = (k) => v(`l${k}`);
  const zero = (x) => `color(from ${x} var(--gamut--ly-z0))`;
  const aRef = (k) => (inlineA4 && (k === 5 || k === 1) ? A(k) : v(`a${k}`));
  const A = (k) => `color-mix(in srgb, color(from ${L(k)} var(--gamut--ly-al)), ${k === LAYERS - 1
    ? `color(from ${L(LAYERS)} var(--gamut--ly-a0))` : `color(from ${aRef(k + 1)} var(--gamut--ly-ab))`})`;
  const onto = (S1, B, A1) => `color(from color-mix(in srgb, ${S1}, color-mix(in srgb, color(from ${B} var(--gamut--ly-rn)), color(from ${A1} var(--gamut--ly-ga)))) var(--gamut--ly-2a))`;
  const below = Array.from({ length: LAYERS - 1 }, (_, i) => LAYERS - 1 - i);
  const baseSteps = [
    ...Array.from({ length: LAYERS }, (_, i) => ({ name: `--gamut--ly-l${i + 1}`, expr: `var(--gamut-${i + 1}, transparent)` })),
    { name: '--gamut--ly-z0', expr: 'srgb calc(r + 0) calc(g + 0) calc(b + 0) / calc(alpha + 0)' },
    { name: '--gamut--ly-al', expr: 'srgb calc(alpha + 0) none none / none' },
    { name: '--gamut--ly-a0', expr: 'srgb none calc(alpha + 0) none / none' },
    { name: '--gamut--ly-ab', expr: 'srgb none calc(r + g * (1 - r)) none / none' },
    { name: '--gamut--ly-rn', expr: 'srgb r g b / none' },
    { name: '--gamut--ly-ga', expr: 'srgb none none none / calc(g * (1 - r))' },
    { name: '--gamut--ly-2a', expr: 'srgb r g b / calc(2 * alpha)' },
    { name: `--gamut--ly-r${LAYERS}`, expr: zero(L(LAYERS)) },
    ...below.flatMap((k) => [
      ...(inlineA4 && (k === 5 || k === 1) ? [] : [{ name: `--gamut--ly-a${k}`, expr: A(k) }]),
      { name: `--gamut--ly-s${k}`, expr: zero(L(k)) },
      { name: `--gamut--ly-r${k}`, expr: onto(v(`s${k}`), v(`r${k + 1}`), aRef(k)) },
    ]),
  ];
  return { v, L, aRef, zero, A, onto, below, baseSteps };
}

export function layersPart() {
  const { v, L, aRef, below, baseSteps } = layersBaseIr({ inlineA4: true });
  const c01 = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)';
  const h = (x) => `var(--gamut--ly-${x})`, E = '1e-30';
  const HELP = {
    lum: '(.3 * r + .59 * g + .11 * b)',
    ka: `(min(1, ${h('lum')} / max(${E}, ${h('lum')} - min(r, g, b))) * min(1, (.5 - ${h('lum')}) / max(${E}, max(r, g, b) - ${h('lum')})))`,
    c0: `srgb ${c01} / 1`,
    ll: `srgb calc(${h('lum')}) calc(${h('lum')}) calc(${h('lum')}) / 1`,
    sl1: `srgb calc(r - ${h('lum')}) calc(g - ${h('lum')}) calc(b - ${h('lum')}) / 1`,
    sl3: `srgb ${['r', 'g', 'b'].map((c) => `calc(2 * (${h('lum')} + (${c} - ${h('lum')}) * ${h('ka')}))`).join(' ')} / none`,
  };
  const SAT_HELP = {
    mn: 'min(r, g, b)',
    sp: `max(1e-37, max(r, g, b) - ${h('mn')})`,
    ss0: `srgb calc((r - ${h('mn')}) / ${h('sp')}) calc((g - ${h('mn')}) / ${h('sp')}) calc((b - ${h('mn')}) / ${h('sp')}) / 1`,
    ss1: 'h b none / 1',
    ss2: 'none none calc(w + b) / 1',
  };
  const setLum = (X, Y) => {
    const px = `color(from color(from ${X} ${h('c0')}) ${h('sl1')})`;
    const py = `color(from color(from ${Y} ${h('c0')}) ${h('ll')})`;
    return `color(from color-mix(in srgb, ${px}, ${py}) ${h('sl3')})`;
  };
  const setSat = (X, Y) => `color-mix(in hwb, hwb(from color(from color(from ${X} ${h('c0')}) ${h('ss0')}) ${h('ss1')}), hwb(from color(from ${Y} ${h('c0')}) ${h('ss2')}))`;
  const blended = (k, mode) => {
    const S = L(k), B = v(`r${k + 1}`);
    const ch = (c, i) => `color(from color-mix(in srgb, color(from ${B} ${h(`b${c}`)}), color(from ${S} ${h(`s${c}`)})) ${h(`f${i}`)})`;
    if (mode !== undefined) return `color-mix(in srgb, color-mix(in srgb, ${ch('r', 0)}, ${ch('g', 1)}), ${ch('b', 2)})`;
    const BL = v(`x${k}`);
    return `color(from color-mix(in srgb, color-mix(in srgb, color(from ${S} ${h('z1')}), color(from ${aRef(k)} ${h('ag1')})), color-mix(in srgb, ${BL}, color(from ${aRef(k)} ${h('agg')}))) ${h('2a')})`;
  };
  const PIN_LY = new Set(['r1', 'r2', 'r3', 'r4', 'r5', 'a2', 'a3', 'a4']);
  const regs = [...PIN_LY];
  return compilePartClass({
    name: 'color-layers',
    doc: `/* CSS Color 6's color-layers(); #13254 (does it need an interpolation method), #8431 and
   #11533 (blend modes and maths over two colors, #11533 resolved 2025-01-30 to spec it).
   .color-layers: In: --gamut-1 to --gamut-${LAYERS}, top first (an unset layer is transparent, a none component 0); a class
   blend-<mode> for a blend mode (${[...Object.keys(BLEND), ...Object.keys(NONSEP)].join(', ')}; normal without one, or with blend-normal or any other class). Out: --gamut-out, the layers
   composited source-over with the blend (Compositing 1), in sRGB as the page paints. A color past sRGB keeps its
   channels (the page clips each layer to the screen before stacking it, so a translucent layer over one paints a
   little apart: how is #13254's question); a blend mode reads channels clamped to 0..1. */`,
    registers: regs.map((n) => ({ name: `--gamut--ly-${n}`, syntax: '<color>', initial: 'transparent', pin: true })),
    steps: baseSteps,
    outExpr: v('r1'),
    modifiers: [
      {
        selector: `.color-layers:is(${[...Object.keys(BLEND), ...Object.keys(NONSEP)].map((m) => `.blend-${m}`).join(', ')})`,
        decls: [
          { name: '--gamut--ly-z1', expr: 'srgb calc(r + 0) calc(g + 0) calc(b + 0) / none' },
          { name: '--gamut--ly-ag1', expr: 'srgb none none none / calc(r * (1 - g))' },
          { name: '--gamut--ly-agg', expr: 'srgb none none none / calc(r * g)' },
          ...['r', 'g', 'b'].flatMap((c, i) => [
            { name: `--gamut--ly-b${c}`, expr: `srgb clamp(0, ${c}, 1) none none / none` },
            { name: `--gamut--ly-s${c}`, expr: `srgb none clamp(0, ${c}, 1) none / none` },
            { name: `--gamut--ly-f${i}`, expr: `srgb ${[0, 1, 2].map((j) => (j === i ? 'calc(var(--gamut--ly-f))' : 'none')).join(' ')} / none` },
          ]),
          ...below.flatMap((k) => [
            { name: `--gamut--ly-x${k}`, expr: blended(k, '') },
            { name: `--gamut--ly-s${k}`, expr: blended(k) },
          ]),
        ],
      },
      ...Object.entries(BLEND).map(([m, f]) => ({
        selector: `.color-layers.blend-${m}`,
        decls: [{ name: '--gamut--ly-f', expr: f }],
      })),
      {
        selector: `.color-layers:is(${Object.keys(NONSEP).map((m) => `.blend-${m}`).join(', ')})`,
        decls: Object.entries(HELP).map(([x, f]) => ({ name: `--gamut--ly-${x}`, expr: f })),
      },
      {
        selector: '.color-layers:is(.blend-hue, .blend-saturation)',
        decls: Object.entries(SAT_HELP).map(([x, f]) => ({ name: `--gamut--ly-${x}`, expr: f })),
      },
      { selector: '.color-layers.blend-hue', decls: below.map((k) => ({ name: `--gamut--ly-x${k}`, expr: setLum(setSat(L(k), v(`r${k + 1}`)), v(`r${k + 1}`)) })) },
      { selector: '.color-layers.blend-saturation', decls: below.map((k) => ({ name: `--gamut--ly-x${k}`, expr: setLum(setSat(v(`r${k + 1}`), L(k)), v(`r${k + 1}`)) })) },
      { selector: '.color-layers.blend-color', decls: below.map((k) => ({ name: `--gamut--ly-x${k}`, expr: setLum(L(k), v(`r${k + 1}`)) })) },
      { selector: '.color-layers.blend-luminosity', decls: below.map((k) => ({ name: `--gamut--ly-x${k}`, expr: setLum(v(`r${k + 1}`), L(k)) })) },
    ],
  });
}

export function layersDirectFunction(pool) {
  const { v, below, baseSteps } = layersBaseIr();
  const regNames = [...Array.from({ length: LAYERS }, (_, i) => `r${i + 1}`), ...below.filter((k) => k !== LAYERS - 1).map((k) => `a${k}`)];
  return compilePartFunction({
    name: 'color-layers',
    args: Array.from({ length: LAYERS }, (_, i) => `--gamut-${i + 1}`),
    registers: regNames.map((n) => ({ name: `--gamut--ly-${n}`, syntax: '<color>', initial: 'transparent' })),
    steps: baseSteps,
    outExpr: v('r1'),
  }, pool);
}

// CSS Color 5 §3.3 color-mix() of one color or more (#4711): its own algorithm is a stack of two-color mixes, the
// first two by their share, the result carrying their summed percentage; so nested color-mix()es, each renormalised,
// run it exactly, and the last one, with the raw sum, applies the leftover as the alpha multiplier.
const MIX = 6;
// css-color-5 §3.2: "Percentages are required to be in the range 0% to 100%" (the grammar's <percentage [0,100]>), so a
// color-mix() with one past either end is invalid, and so is one that isn't a percentage. b_k is 1 where color k's
// percentage (40 for 40%) is set and below 0, above 100 or not a number (its declaration invalid: the initial 1), else
// 0; g is 200% where any color within the count has b_k 1, else 0%. The output's last mix takes, at 0%, a color of all
// `none` (which takes the other color's components: the same color) from a color-mix() with g as its percentage,
// written as a literal there by var(): 200% fails <percentage [0,100]>, so --gamut-out is invalid at computed-value
// time and inherits the parent's, as the browser's own invalid color-mix() would (calc() clamps a percentage in
// color-mix(), and no number makes a value invalid: a registered <percentage> is the way through)
const NONE = 'color(srgb none none none / none)';
const mixGate = (g) => `color-mix(in srgb, ${NONE} var(${g}), ${NONE})`;
function colorMixIr() {
  // Slots 1..2 are active whenever count >= 2 (default), so invalid syntax in pct-1..2 makes --gamut-out IACVT directly;
  // only slots 3..6 register <number> guards (4 total, matching color-interpolate's Bank o <number> floor) so invalid
  // tokens past --gamut-count (e.g. count: 3, pct-4: none) fall back to 0 without poisoning active slots.
  const regQ = [3, 4, 5, 6];
  const qName = (k) => `--gamut--mx-q${k}`;
  const p = (k) => `var(--gamut--mx-v${k})`;
  const used = (k) => `var(--gamut--mx-w${k})`;
  const spec = (k) => `${used(k)} * max(0, ${p(k)})`, omitted = (k) => `${used(k)} * max(0, sign(-.5 - ${p(k)}))`;
  const S = `min(100, ${Array.from({ length: MIX }, (_, i) => spec(i + 1)).join(' + ')})`;
  const O = `max(1, ${Array.from({ length: MIX }, (_, i) => omitted(i + 1)).join(' + ')})`;
  const sp = 'var(--gamut--mx-sp)';
  const P = (k) => (k === 1 ? 'var(--gamut--mx-p1)' : k === MIX ? 'var(--gamut--mx-T)' : `var(--gamut--mx-P${k})`);
  const share = (k) => `(${P(k - 1)} + (1 - sign(${P(k)}))) / (${P(k)} + 2 * (1 - sign(${P(k)})))`;
  const pair = (prev, k) => `color-mix(${sp}, ${prev} calc(var(--gamut--mx-s${k}) * 100%), var(--gamut-${k}))`;
  const bad = (k) => `(max(0, sign(${p(k)} + 1e24)) * max(0, sign(abs(${p(k)} - 50) - 50)))`;
  const gate = `calc((${Array.from({ length: MIX }, (_, i) => `${used(i + 1)} * ${bad(i + 1)}`).join(' + ')}) * 200%)`;
  const outExpr = `color-mix(${sp}, var(--gamut--mx-res) calc(min(100, round(var(--gamut--mx-T), .001)) * 1%), color-mix(${sp}, var(--gamut--mx-res) 100%, var(--gamut-1, transparent) 0%) var(--gamut--mx-g))`;
  const registers = [
    ...regQ.map((k) => ({ name: qName(k), syntax: '<number>', initial: '0' })),
    { name: '--gamut--mx-rem', syntax: '<number>', initial: '0' },
    { name: '--gamut--mx-g', syntax: '<percentage>', initial: '0%' },
    { name: '--gamut--mx-c3', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--mx-c5', syntax: '<color>', initial: 'transparent' },
  ];
  const baseSteps = [
    { name: '--gamut--mx-sp', expr: 'in var(--gamut-space, oklab)' },
    { name: '--gamut--mx-n', expr: 'var(--gamut-count, 2)' },
    ...Array.from({ length: MIX }, (_, i) => {
      const k = i + 1;
      const wStep = { name: `--gamut--mx-w${k}`, expr: i === 0 ? 'clamp(0, var(--gamut--mx-n), 1)' : `clamp(0, var(--gamut--mx-n) - ${i}, 1)` };
      if (k <= 2) {
        return [wStep, { name: `--gamut--mx-v${k}`, expr: `(var(--gamut-pct-${k}, -1e25) + 0)` }];
      }
      return [
        { name: qName(k), expr: `calc(var(--gamut-pct-${k}, -1e25) + 1)` },
        wStep,
        { name: `--gamut--mx-v${k}`, expr: `(var(${qName(k)}) - 1)` },
      ];
    }).flat(),
    { name: '--gamut--mx-rem', expr: `calc((100 - ${S}) / ${O})` },
    { name: '--gamut--mx-g', expr: gate },
    ...Array.from({ length: MIX }, (_, i) => ({ name: `--gamut--mx-p${i + 1}`, expr: `calc(${used(i + 1)} * (max(0, ${p(i + 1)}) + max(0, sign(-.5 - ${p(i + 1)})) * var(--gamut--mx-rem)))` })),
    { name: '--gamut--mx-T', expr: `calc(${Array.from({ length: MIX }, (_, i) => `var(--gamut--mx-p${i + 1})`).join(' + ')})` },
    ...Array.from({ length: MIX - 2 }, (_, i) => ({ name: `--gamut--mx-P${i + 2}`, expr: `(${P(i + 1)} + var(--gamut--mx-p${i + 2}))` })),
    ...Array.from({ length: MIX - 1 }, (_, i) => ({ name: `--gamut--mx-s${i + 2}`, expr: `(${share(i + 2)})` })),
    { name: '--gamut--mx-c1', expr: 'var(--gamut-1, transparent)' },
    ...Array.from({ length: MIX - 1 }, (_, i) => [
      { name: `--gamut--mx-u${i + 2}`, expr: pair(`var(--gamut--mx-c${i + 1})`, i + 2) },
      { name: `--gamut--mx-c${i + 2}`, expr: `var(--gamut--mx-u${i + 2}, var(--gamut--mx-c${i + 1}))` },
    ]).flat(),
    { name: '--gamut--mx-res', expr: `var(--gamut--mx-c${MIX})` },
  ];
  return { registers, baseSteps, outExpr };
}

export function mixPart() {
  const { registers, baseSteps, outExpr } = colorMixIr();
  return compileFamilyClass({
    doc: `/* CSS Color 5's color-mix() of one color or more than two (#4711, #5277). .color-mix:
   In: --gamut-1 to --gamut-${MIX} (colors), --gamut-count (how many, default 2), --gamut-pct-1 to
   -${MIX} (unitless number 0..100, each optional; one below 0, above 100 or not a number makes --gamut-out invalid, as
   css-color-5 §3.2 makes color-mix()), --gamut-space (default oklab; a hue method may follow, as in
   oklch longer hue). Out: --gamut-out. CSS Color 5 §3.3: percentages normalized (omitted ones share what is left, all
   scaled to 100), the colors mixed two at a time down the list, the leftover below 100% taken off the alpha. */`,
    registers,
    rules: [
      { selector: '.color-mix', decls: [...baseSteps, { name: '--gamut-out', expr: outExpr }] },
    ],
  });
}

// csswg-drafts #8715: colors mixed as paints mix, not as light (blue and yellow give green). spectral.js 3.0.0's
// Kubelka-Munk mix for up to 6 pigments: each color's linear r, g, b split into seven weights (white, cyan, magenta,
// yellow, red, green, blue), reflectance at 18 optimal wavelengths in src/paint.json (within 4e-5 of spectral.js's 38).
// Weighted K/S uses inline alpha inside a single color(from ...) hop (never through color-mix(), completely bypassing
// Firefox's 3-decimal alpha quantization Q77), carrying all 6 concentrations in srgb-linear channels at alpha = 1.
// Unpacks the 6 wavelength groups into 9 (num_a, num_b, D) pairs and evaluates the overflow-free KM inverse
// R = D / (D + num + sqrt(num * (num + 2 * D))) before summing back to linear sRGB. Zero extra @property registrations.
function paintIr({ shareMixRegs = false } = {}) {
  const { A, W } = paintData, S = A[0].length, G = Math.ceil(S / 3);
  const num = (x, p = 5) => String(+x.toPrecision(p)).replace(/^(-?)0\./, '$1.');
  const fix4 = (x) => String(+x.toFixed(4)).replace(/^(-?)0\./, '$1.');
  const sum = (ts) => ts.join(' + ').replace(/\+ -/g, '- ');
  // Exact median-basis rewrite: min(r,g,b)*B0 + min(g,b)*B1 + min(r,b)*B2 + min(r,g)*B3 + r*B4 + g*B5 + b*B6
  // = s*(min(r,g,b)+max(r,g,b)) + 5e-5*(d1*min(g,b) + d2*min(r,b) + d3*min(r,g)) + (B4-s)*r + (B5-s)*g + (B6-s)*b
  const B = [
    A[0].map((v, q) => v + A[4][q] + A[5][q] + A[6][q]),
    A[1].map((v, q) => v - A[5][q] - A[6][q]),
    A[2].map((v, q) => v - A[4][q] - A[6][q]),
    A[3].map((v, q) => v - A[4][q] - A[5][q]),
    A[4], A[5], A[6],
  ];
  const pairTerms = ['min(g,b)', 'min(r,b)', 'min(r,g)'];
  const R = (q) => {
    if (q >= S) return '0';
    const s = Number((B[0][q] / 2).toPrecision(3));
    const ds = [B[1][q] + s, B[2][q] + s, B[3][q] + s].map((v) => { const d = Math.round(v / 5e-5); return Math.abs(d) <= 1 ? 0 : d; });
    const res = ds.flatMap((d, i) => (d === 0 ? [] : [d === 1 ? pairTerms[i] : d === -1 ? `-${pairTerms[i]}` : `${pairTerms[i]}*${d}`]));
    const terms = [
      ...(s ? [`var(--gamut--pt-m)*${num(s, 3)}`] : []),
      ...(res.length ? [`5e-5*(${sum(res)})`] : []),
      `r*${num(B[4][q] - s, 4)}`,
      `g*${num(B[5][q] - s, 4)}`,
      `b*${num(B[6][q] - s, 4)}`,
    ];
    return `calc(max(1e-16,${sum(terms)}))`;
  };
  const rSteps = [
    { name: '--gamut--pt-m', expr: '(min(r,g,b) + max(r,g,b))' },
    ...Array.from({ length: G }, (_, j) => ({
      name: `--gamut--pt-r${j}`,
      expr: `srgb-linear ${R(3 * j)} ${R(3 * j + 1)} ${R(3 * j + 2)}`,
    })),
  ];
  // In class mode (.color-mix.mix-paint), override color-mix's unused c3/c5 registers for n0/n1 so
  // color-mix + mix-paint share 6 Bank o <color> slots total (within palette-step/color-layers' 7-slot floor).
  const nName = (j) => (shareMixRegs && j === 0 ? '--gamut--mx-c3' : shareMixRegs && j === 1 ? '--gamut--mx-c5' : `--gamut--pt-n${j}`);
  const balSum = (arr) => {
    if (arr.length === 1) return arr[0];
    const h = arr.length >> 1;
    return `color-mix(in srgb-linear,${balSum(arr.slice(0, h))},${balSum(arr.slice(h))})`;
  };
  const mix6 = (arr) => `color-mix(in srgb-linear,${balSum(arr.slice(0, 4))},color-mix(in srgb-linear,${arr[4]},${arr[5]}) calc(100% / 3))`;
  const ks = (c) => `calc(500*alpha*(1 - ${c})*(1 - ${c})/${c})`;
  const km2 = (c) => `calc(b/max(1e-30,b + ${c} + sqrt(${c}*(${c} + 2*b))))`;
  const ksSteps = [
    { name: '--gamut--pt-wks', expr: `srgb-linear ${ks('r')} ${ks('g')} ${ks('b')} / 1` },
    { name: '--gamut--pt-km2', expr: `srgb-linear ${km2('r')} ${km2('g')} 0 / 1` },
    { name: '--gamut--pt-y', expr: 'max(1e-16,.212639*r + .715169*g + .0721923*b)' },
    ...Array.from({ length: MIX }, (_, i) => [
      { name: `--gamut--pt-a${i + 1}`, expr: `calc(var(--gamut--pt-y)*var(--gamut--mx-p${i + 1},0)*var(--gamut--mx-p${i + 1},0)*1e-4)` },
      { name: `--gamut--pt-c${i + 1}`, expr: `color(from var(--gamut-${i + 1}, transparent) srgb-linear calc(1000*var(--gamut--pt-a${i + 1},0)) 0 0 / 1)` },
    ]).flat(),
    { name: '--gamut--pt-cd', expr: `color(from ${mix6(Array.from({ length: MIX }, (_, i) => `var(--gamut--pt-c${i + 1})`))} srgb-linear none none r / 1)` },
    ...Array.from({ length: G }, (_, j) => ({
      name: nName(j),
      expr: mix6(Array.from({ length: MIX }, (_, i) => `color(from color(from var(--gamut-${i + 1}, transparent) var(--gamut--pt-r${j}) / var(--gamut--pt-a${i + 1},0)) var(--gamut--pt-wks))`)),
    })),
  ];
  // Unpack 6 wavelength-group sums (18 samples) into 9 (num_a, num_b, D) pairs at alpha = 1
  const pairs = [];
  for (let m = 0; m < 3; m++) {
    const a = 2 * m, b = 2 * m + 1;
    pairs.push(`color-mix(in srgb-linear,color(from var(${nName(a)}) srgb-linear r g none / 1),var(--gamut--pt-cd))`);
    pairs.push(`color-mix(in srgb-linear,color-mix(in srgb-linear,color(from var(${nName(a)}) srgb-linear b none none / 1),color(from var(${nName(b)}) srgb-linear none r none / 1)),var(--gamut--pt-cd))`);
    pairs.push(`color-mix(in srgb-linear,color(from var(${nName(b)}) srgb-linear g b none / 1),var(--gamut--pt-cd))`);
  }
  const row2 = (ch, p) => `calc(${sum([`r*${fix4(W[ch][2 * p] * 9)}`, `g*${fix4(W[ch][2 * p + 1] * 9)}`])})`;
  const qs = pairs.map((expr, p) => `color(from color(from ${expr} var(--gamut--pt-km2)) srgb-linear ${row2(0, p)} ${row2(1, p)} ${row2(2, p)} / 1)`);
  const out = `color-mix(in srgb-linear,${balSum(qs.slice(0, 8))},${qs[8]} calc(100% / 9))`;
  const outExpr = `color-mix(in srgb-linear, color(from ${out} srgb-linear r g b / calc(min(100, var(--gamut--mx-T)) / 100)) 100%, ${mixGate('--gamut--mx-g')} 0%)`;
  const paintRegisters = Array.from({ length: G }, (_, j) => ({ name: nName(j), syntax: '<color>', initial: 'transparent' }));
  return { registers: paintRegisters, steps: [...rSteps, ...ksSteps], outExpr };
}

export function paintPart(form = 'class') {
  const { registers, steps, outExpr } = paintIr({ shareMixRegs: form === 'class' });
  const decls = [...steps, { name: '--gamut-out', expr: outExpr }];
  if (form === 'function') {
    return compileFamilyClass({
      registers,
      blocks: [{ at: '@container style(--gamut-space: paint)', rules: [{ selector: '.color-mix', decls }] }],
    });
  }
  return compileFamilyClass({
    doc: `/* Colors mixed as paints (Kubelka-Munk), csswg-drafts #8715: .color-mix.mix-paint mixes up to six colors
   (--gamut-1 to --gamut-6 by --gamut-pct-1 to -6, normalized as color-mix() normalizes them,
   a total under 100 off the alpha) as spectral.js 3.0.0's mix() does: each color opaque, read in linear sRGB;
   --gamut-out in srgb-linear, unclamped. A percentage .color-mix rejects makes it invalid, as there. */`,
    registers,
    rules: [{
      selector: '.color-mix.mix-paint',
      decls,
    }],
  });
}

// css-values-5 §7.5 color-interpolate(); #6694 (color-ramp functions, open) and #10034 (color-scale()).
// Eight-stop color fold with no paint, layout, clock or script. Inputs stay unregistered; only the count, each
// stop's fixed-up end (e1..e7), nine color stages (s1..s9), missing-position gate (g), and output are registered.
// Keep t, stop starts and differences raw so engines never round a 1e-8 difference to zero or cross a duplicate stop
// early. For d >= 0, z = 1 - sign(d) is exact 0 or 1; dividing by max(d, z) + z * (1 + sign(t - prevEnd)) handles
// zero-width segments with no epsilon and no zero denominator.
const SCALE_STOPS = 8;
function colorInterpolateIr({ noInline = false } = {}) {
  const sc = (n) => `--gamut--scale-${n}`;
  const KEEP_UNINLINED = new Set([
    'sp', 's3', 's5', 's7',
    'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8',
    'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8',
    'e1', 'e3', 'e5', 'e7', 'e8',
    'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8',
  ]);
  const v = (n) => (noInline && KEEP_UNINLINED.has(n) ? `var(${sc(n)},0)` : `var(${sc(n)})`);
  const sp = v('sp');
  const ks = Array.from({ length: SCALE_STOPS }, (_, i) => i + 1);
  const posEndSteps = [];
  for (const k of ks) {
    posEndSteps.push({
      name: sc(`p${k}`),
      expr: k === 1 ? 'var(--gamut-at-1, 0)' : `max(${v(`e${k - 1}`)}, var(--gamut-at-${k}, -infinity))`,
    });
    posEndSteps.push({
      name: sc(`e${k}`),
      expr: `max(${v(`p${k}`)}, var(--gamut-to-${k}, -infinity))`,
    });
  }
  const missingTerms = ks.map((k) => (k === 1 ? v('u1') : `${v(`u${k}`)} * clamp(0, ${v('n')} - ${k - 1}, 1)`));
  // CSS Values 5 §7.1.2 + CSS Color 4 §13.5.2: a stop with two positions [p_k, e_k] mixes with itself by
  // (t - p_k) / (e_k - p_k) across its own stretch (turning a full 360deg hue circle under `longer hue`).
  const selfMix = (k) => `color-mix(${sp}, ${v(`c${k}`)}, ${v(`c${k}`)} calc(clamp(0, (${v('t')} - ${v(`p${k}`)}) / max(${v(`e${k}`)} - ${v(`p${k}`)}, 1e-30), 1) * 100%))`;
  const foldStage = (k) => {
    const prev = k - 1;
    const enter = k === 2
      ? `color-mix(${sp}, ${selfMix(1)}, ${v('c2')} 0%)`
      : `color-mix(${sp}, ${v(`s${prev}`)}, color-mix(${sp}, ${selfMix(prev)}, ${v(`c${k}`)} 0%) calc(min(1, sign(${v('t')} - ${v(`p${prev}`)}) + 1) * clamp(0, ${v('n')} - ${k - 2}, 1) * 100%))`;
    const dt = `(${v('t')} - ${v(`e${prev}`)})`;
    const segW = `calc(clamp(0, ${dt} / max(${v(`d${k}`)}, 1e-30) + 1 - sign(${v(`d${k}`)}), 1) * clamp(0, ${v('n')} - ${prev}, 1) * 100%)`;
    return `color-mix(${sp}, ${enter}, ${v(`c${k}`)} ${segW})`;
  };
  const steps = [
    { name: sc('sp'), expr: 'in var(--gamut-space, oklab)' },
    { name: sc('n'), expr: `clamp(1, var(--gamut-stops, 2), ${SCALE_STOPS})` },
    { name: sc('t'), expr: 'var(--gamut-t, 0)' },
    ...ks.map((k) => ({
      name: sc(`c${k}`),
      expr: k === 1 ? 'var(--gamut-1, #808080)' : `var(--gamut-${k}, ${v(`c${k - 1}`)})`,
    })),
    ...posEndSteps,
    ...ks.map((k) => ({
      name: sc(`u${k}`),
      expr: `max(0, sign(-1e30 - var(--gamut-at-${k}, -1e31)))`,
    })),
    { name: sc('g'), expr: `calc((${missingTerms.join(' + ')}) * 200%)` },
    ...ks.slice(1).map((k) => ({ name: sc(`d${k}`), expr: `(${v(`p${k}`)} - ${v(`e${k - 1}`)})` })),
    ...ks.slice(1, -1).map((k) => ({ name: sc(`s${k}`), expr: foldStage(k) })),
    { name: sc(`s${SCALE_STOPS}`), expr: `color-mix(${sp}, ${foldStage(SCALE_STOPS)}, ${selfMix(SCALE_STOPS)} calc(min(1, sign(${v('t')} - ${v(`p${SCALE_STOPS}`)}) + 1) * clamp(0, ${v('n')} - ${SCALE_STOPS - 1}, 1) * 100%))` },
  ];
  return {
    name: 'color-interpolate',
    doc: `/* css-values-5 §7.5 color-interpolate(); #6694 and #10034.
   .color-interpolate: eight-stop color fold with no paint, layout, clock or script. In: --gamut-t, --gamut-stops
   (1..8, default 2), --gamut-space (default oklab), --gamut-1..-8, --gamut-at-1..-8, optional --gamut-to-1..-8.
   Out: --gamut-out (invalid at computed-value time when any active stop omits its position). */`,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    args: ['--gamut-space', '--gamut-t', ...ks.flatMap((k) => [`--gamut-${k}`, `--gamut-at-${k} none`])],
    registers: [
      ...[2, 4, 6, 8].map((k) => ({ name: sc(`s${k}`), syntax: '<color>', initial: 'transparent', pin: true })),
      { name: sc('n'), syntax: '<number>', initial: '0' },
      ...[2, 4, 6].map((k) => ({ name: sc(`e${k}`), syntax: '<number>', initial: '0' })),
      { name: sc('g'), syntax: '<percentage>', initial: '0%' },
    ],
    steps,
    outExpr: `color-mix(${sp}, ${v(`s${SCALE_STOPS}`)} 100%, ${mixGate(sc('g'))} 0%)`,
    blocks: [
      {
        at: '@supports not (color: color-mix(in oklab, red, blue calc(clamp(0, 0.3 + sign(0.5), 1) * 100%)))',
        rules: [{ selector: '.color-interpolate', decls: [{ name: '--gamut-out', expr: 'var(--gamut-1, #808080)' }] }],
      },
    ],
  };
}

export function colorInterpolatePart() {
  return compilePartClass(colorInterpolateIr({ noInline: true }));
}

export function mixDirectFunctions(pool) {
  const { registers, baseSteps, outExpr: stdOut } = colorMixIr();

  // Direct paint helper from shared paintIr() (single source of truth, zero PostCSS)
  const paint = paintIr();
  const paintFn = compileHelperFunction({
    fnName: '--gamut--color-mix-paint',
    args: [],
    steps: paint.steps,
    result: paint.outExpr,
    returnType: '<color>',
  });

  const colorMixFn = compilePartFunction({
    name: 'color-mix',
    args: ['--gamut-space', ...Array.from({ length: MIX }, (_, i) => [`--gamut-${i + 1}`, `--gamut-pct-${i + 1} none`]).flat()],
    registers,
    steps: [
      { name: '--gamut-count', expr: `calc(${Array.from({ length: MIX }, (_, i) => `if(style(--gamut-${i + 1}): 1; else: 0)`).join(' + ')})` },
      ...baseSteps,
    ],
    outExpr: `if(style(--gamut-space: paint): --gamut--color-mix-paint(); else: ${stdOut})`,
  }, pool);

  // color-interpolate from shared colorInterpolateIr() (single source of truth)
  const scaleIr = colorInterpolateIr();
  const colorInterpolateFn = compilePartFunction({
    ...scaleIr,
    steps: [
      { name: '--gamut-stops', expr: `calc(${Array.from({ length: SCALE_STOPS }, (_, i) => `if(style(--gamut-${i + 1}): 1; else: 0)`).join(' + ')})` },
      ...Array.from({ length: SCALE_STOPS }, (_, i) => ({ name: `--gamut-to-${i + 1}`, expr: 'initial' })),
      ...scaleIr.steps,
    ],
  }, pool);

  return {
    helpersBefore: { 'color-mix': [paintFn] },
    byPart: new Map([
      ['color-mix', colorMixFn],
      ['color-interpolate', colorInterpolateFn],
    ]),
  };
}

// Mapped gradient stops (#9449: authors write linear-gradient(in oklch, A, B) and the browser clips the colors between).
// .fit-gradient: the oklch interpolation of --gamut-gradient-from and --gamut-gradient-to at t = 0, 1/8 ... 1 (CSS Color 4 §12, by color-mix()),
// each mapped by zero-matrix target-space ray-cube seed (T_HYB) + 4 zero-pow 1-way target-cube V-bisect refinements
// + 2-probe p75 OKLab MINDE directly in var(--gamut--tgt) (`srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb`).
// vSrc is stored in oklab(... / 1) (zero oklch->oklab conversions in the inner loop, Firefox-exact alpha=(1+t)/2) and
// 3-per-register zb0..zb2 packing cuts @property to 24 (1 below baseline) with 0 pow().
// Holds all 3,870 fit-gradient-check stops across all 5 gamuts within 1.1/255 (Chrome/WebKit) and 1.6/255 (Firefox).
export const GRAD_CIRC_K = { srgb: '4', 'display-p3': '4', rec2020: '4', 'a98-rgb': '4', 'prophoto-rgb': '4' };
export function gradientMinde({ targetExpr = 'var(--gamut--tgt)', noInline = false, regSrc = false } = {}) {
  const TGT = targetExpr;
  const vk = (name) => (noInline ? `var(${name},0)` : `var(${name})`);
  const vr = (name) => `var(${name})`;
  const vSrc = regSrc ? vr('--gamut--src') : vk('--gamut--src');

  const tHyb = 'min(.5 + .5*max(0,sign(min(r,g,b) - 1e-6)),(1 - alpha)/max(1e-9,max(r,g,b) - alpha),alpha/max(1e-9,alpha - min(r,g,b)))';
  const vSteps = [0.2, 0.1, 0.05, 0.025];
  const vBisectDecls = vSteps.map((w, i) =>
    `--gamut--m-k${i}: ${TGT} 0 0 0/calc(clamp(.002,alpha + ${String(w).replace(/^0\./, '.')}*${vk('--gamut--m-ok')},1));`,
  );

  const helperDecls = [
    '--gamut--m-ok: sign(min(r,g,b,1 - r,1 - g,1 - b) - 1e-6);',
    `--gamut--m-t0: ${TGT} 0 0 0/calc(clamp(.002,${tHyb},1));`,
    ...vBisectDecls,
    '--gamut--m-a2: calc(2*l) calc(2*alpha*a) calc(2*alpha*b)/alpha;',
    '--gamut--m-t1: round(clamp(.004,alpha + .045/max(.045,2*hypot(a,b)),1),.002);',
    `--gamut--m-bn: alpha calc(${vk('--gamut--m-t1')}) none/1;`,
    '--gamut--m-n: calc((1 - l)/256) calc(-1*a) calc(-1*b)/1;',
    `--gamut--m-cl: ${TGT} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/alpha;`,
    '--gamut--m-sc: calc(l/alpha/256) calc(a/(alpha*alpha)) calc(b/(alpha*alpha))/alpha;',
    '--gamut--m-el: hypot(512*alpha*l - 1,(4*alpha - 2)*alpha*a,(4*alpha - 2)*alpha*b)/2;',
    `--gamut--m-e: calc(${vk('--gamut--m-el')}) none none/none;`,
    '--gamut--m-t2: round(clamp(.004,l + max(0,a - l)*min(6,.00968/max(1e-6,b)),1),.002);',
    `--gamut--m-p2: none b calc(${vk('--gamut--m-t2')} - a)/calc(${vk('--gamut--m-t2')});`,
    `--gamut--m-q2: 0 0 0/calc(${vk('--gamut--m-t2')});`,
    '--gamut--m-tf: 0 0 0/calc(clamp(.001,alpha + max(0,sign(abs(b) - 1e-4))*max(0,sign((l - a)*b - 1e-10))*clamp(-.2,(.009975 - l)*abs(b)/max(1e-9,abs(l - a)),.25),1));',
    `--gamut--m-fc: ${TGT} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/none;`,
    `--gamut--m-fa: ${TGT} none none none/calc(.5 + alpha/2);`,
    `--gamut--m-fb: ${TGT} r g b/calc(2*alpha - 1);`,
  ];

  const atLab0 = (tCol) => `oklab(from color-mix(in oklab,${vSrc},${tCol}) ${vk('--gamut--m-a2')})`;
  const nExpr = `oklab(from ${vSrc} ${vk('--gamut--m-n')})`;
  const testLab = (p) => `color-mix(in oklab,oklab(from color(from ${p} ${vk('--gamut--m-cl')}) ${vk('--gamut--m-sc')}),${nExpr})`;

  let cur = `color(from oklab(from ${vSrc} l a b/l) ${vk('--gamut--m-t0')})`;
  for (let i = 0; i < vSteps.length; i++) {
    cur = `color(from ${atLab0(cur)} ${vk(`--gamut--m-k${i}`)})`;
  }
  const tbMix = (tb0) => `color-mix(in oklab,${vSrc},${tb0})`;
  const e1Test = (tb0) => testLab(atLab0(`oklab(from ${tbMix(tb0)} 0 0 0/calc(${vk('--gamut--m-t1')}))`));
  const s1Of = (tb0) => `color-mix(in oklab,oklab(from ${tbMix(tb0)} ${vk('--gamut--m-bn')}),oklab(from ${e1Test(tb0)} none none calc(${vk('--gamut--m-el')})/1))`;
  const tfOf = (s1Expr) => `oklab(from color-mix(in oklab,oklab(from ${s1Expr} ${vk('--gamut--m-p2')}),oklab(from ${testLab(atLab0(`oklab(from ${s1Expr} ${vk('--gamut--m-q2')})`))} ${vk('--gamut--m-e')})) ${vk('--gamut--m-tf')})`;
  const finish = (tf, alphaSrc = SEED) => `color(from color-mix(in ${TGT},color(from ${atLab0(tf)} ${vk('--gamut--m-fc')}),color(from ${alphaSrc} ${vk('--gamut--m-fa')})) ${vk('--gamut--m-fb')})`;

  const bDecl = `--gamut--b: oklab(from color-mix(in oklab,${vSrc},${cur}) ${vk('--gamut--m-bn')});`;
  const s1Decl = `--gamut--s1: color-mix(in oklab,var(--gamut--b),oklab(from ${testLab(atLab0('oklab(from var(--gamut--b) 0 0 0/a)'))} none none calc(${vk('--gamut--m-el')})/1));`;
  const out = finish(tfOf('var(--gamut--s1)'));

  return {
    fused: ['--gamut--b', '--gamut--s1'],
    helperDecls,
    cur,
    decls: [bDecl, s1Decl],
    s1Of,
    tfOf,
    finish,
    out,
  };
}

const STOPS = 9;
export function stopsPart(_m = minde(), mapTriples = null) {
  const m = gradientMinde({ targetExpr: 'var(--gamut--fg-tgt)', noInline: true, regSrc: true });
  const z = (k) => `--gamut--z${k}`;
  const own = (t, k) => t
    .replace(/--gamut--(src|n|b|s1)(?![\w-])/g, (_, name) => `${z(k)}${name}`)
    .replaceAll(SEED, `var(${z(k)}s)`);
  const ks = [...Array(STOPS).keys()], list = (f) => ks.map(f).join(', ');
  // Pack 9 boundary t_bnd scalars 3-per-register into 3 <color> barriers (zb0..zb2) — single packing level
  // keeps symbolic currentColor expansion under 65K tokens in Chrome, WebKit, and Firefox while cutting 2 @property.
  const zb = (g) => `--gamut--zb${g}`;
  const zCh = ['l', 'a', 'b'];
  const zbPack = (k) => {
    const s = k % 3;
    const chs = s === 0 ? 'alpha none none/1' : s === 1 ? 'none alpha none/1' : 'none none alpha/1';
    return `oklab(from ${own(m.cur, k)} ${chs})`;
  };
  const zbDecls = [0, 1, 2].map((g) => ({
    name: zb(g),
    expr: `color-mix(in oklab,color-mix(in oklab,${zbPack(3 * g)},${zbPack(3 * g + 1)}),${zbPack(3 * g + 2)})`,
  }));
  const tb0Of = (k) => `oklab(from var(${zb((k / 3) | 0)}) 0 0 0/${zCh[k % 3]})`;
  const pct = (k) => `${(100 * k) / (STOPS - 1)}%`, q = (k) => `--gamut--q${k}`;
  const ends = [
    'color-mix(in oklch, var(--gamut-gradient-from) 100%, var(--gamut-gradient-to) 0%)',
    'color-mix(in oklch, var(--gamut-gradient-to) 100%, var(--gamut-gradient-from) 0%)',
  ];
  const g1 = 'var(--gamut--fg-g1,0)', g2 = 'var(--gamut--fg-g2,0)', ms = 'var(--gamut--fg-ms,0)';
  const dirMix = `color-mix(in oklch, oklch(from ${g1} calc(h / 360) none none / none), oklch(from ${ms} none calc(h / 360) none / 1))`;
  const dirColor = `oklch(from ${dirMix} none calc(1 - clamp(0, sign(sin((c - l) * 2 * pi)), 1)) none / 1)`;
  const dirOf = (probe) => `oklch(from color-mix(in oklch, oklch(from color-mix(in oklab, ${probe}, ${ms}) calc(max(0, sign(.05 - c))) none none / none), var(--gamut--fg-dc,0)) none none none / calc(.6 + .2 * l * (2 * c - 1)))`;
  const gdDecls = [
    { name: '--gamut--fg-g1', expr: 'oklch(from var(--gamut--ga) .5 .1 h / 1)' },
    { name: '--gamut--fg-g2', expr: 'oklch(from var(--gamut--gb) .5 .1 h / 1)' },
    { name: '--gamut--fg-ms', expr: `color-mix(in oklch, ${g1}, ${g2})` },
    { name: '--gamut--fg-dc', expr: dirColor },
    { name: '--gamut--gw', expr: dirOf(`color-mix(in oklch var(--gamut-gradient-hue, shorter) hue, ${g1}, ${g2})`) },
    { name: '--gamut--gp', expr: dirOf(`color-mix(in oklch var(--gamut-gradient-hue), ${g1}, ${g2})`) },
    { name: '--gamut--gd', expr: 'oklch(from color-mix(in oklch, var(--gamut--gw), var(--gamut--gp)) none none none / calc(.5 + .125 * (10 * alpha - 3) * max(0, sign(alpha - .05))))' },
  ];
  const shiftHue = (k, cExpr, eased = false, lExpr = 'l') =>
    `oklch(from color-mix(in oklch, oklch(from var(${z(k)}s) l c h / none), var(--gamut--gd)) ${lExpr} ${cExpr} calc(h + (2880 * alpha - 1440) * ${eased ? `clamp(0, var(${q(k)}), 1)` : `${k / (STOPS - 1)}`}) / none)`;
  const stopSDecl = (k) => ({ name: `${z(k)}s`, expr: `color-mix(var(--gamut--fg-sm) calc(var(${q(k)}) * 100%))` });
  const stopHDecl = (k, eased = false) => ({ name: `${z(k)}h`, expr: shiftHue(k, 'c', eased) });
  const stopInDecl = (k) => ({
    name: `${z(k)}in`,
    expr: `oklch(from color-mix(in oklch, var(${z(k)}h), oklch(from var(${z(k)}s) var(--gamut--fg-ha))) var(--gamut--fg-ua))`,
  });
  const stopInTplDecls = [
    { name: '--gamut--fg-ha', expr: 'none none none / calc(0.5 + alpha / 2)' },
    { name: '--gamut--fg-ua', expr: 'l c h / calc(2 * alpha - 1)' },
  ];
  const fgShortHue = '(not style(--gamut-gradient-hue)) or style(--gamut-gradient-hue: shorter) or style(--gamut-gradient-hue: shorter hue)';
  const stopHEaseDecls = ks.map((k) => stopHDecl(k, true));
  const stopInBaseDecls = [
    { name: `${z(0)}in`, expr: 'var(--gamut--ga)' },
    ...ks.slice(1, -1).map(stopInDecl),
    { name: `${z(STOPS - 1)}in`, expr: 'var(--gamut--gb)' },
  ];
  const stopInEaseDecls = [stopInDecl(0), stopInDecl(STOPS - 1)];
  const capLabDecls = [
    { name: '--gamut--fg-lc', expr: 'round(l, 0.000001) calc(min(c, 4) * max(0, sign(l * (1 - l))))' },
  ];
  const tripleInputDecls = (eased) => ks.map((k) => {
    const at = eased ? `calc(var(${q(k)}) * 100%)` : pct(k);
    const expr = k === 0 || k === STOPS - 1 ? `var(${z(k)}s)`
      : `if(${fgShortHue}: var(${z(k)}s); else: --gamut--gradient-mix(var(--gamut--ga), var(--gamut--gb), ${at}, var(--gamut-gradient-hue, shorter)))`;
    return { name: `${z(k)}in`, expr };
  });
  const alphaMix = (k) => `color-mix(var(--gamut--fg-sa) calc(var(${q(k)})*100%))`;
  const stopOut = (k) => own(m.finish(m.tfOf(`var(${z(k)}s1)`), alphaMix(k)), k);
  const hwStopDecls = [
    { name: '--gamut--fg-sa', expr: 'in srgb, var(--gamut-gradient-from), var(--gamut-gradient-to)' },
    ...zbDecls,
    ...splitDecls([
      ...ks.map((k) => `${z(k)}s1: ${own(m.s1Of(tb0Of(k)), k)};`),
      ...ks.map((k) => `${z(k)}: ${stopOut(k)};`),
    ].join('\n  ')),
  ];
  const groupedBlocks = mapTriples ? [
    { selector: '.fit-gradient', decls: [...gdDecls, ...stopInTplDecls, ...stopInBaseDecls] },
    { selector: '.fit-gradient.gradient-ease', decls: stopInEaseDecls },
    {
      at: FN_SUPPORTS,
      rules: [
        { selector: '.fit-gradient', decls: tripleInputDecls(false) },
        { selector: '.fit-gradient.gradient-ease', decls: tripleInputDecls(true) },
      ],
    },
    mapTriples({ inputs: ks.map((k) => `var(${z(k)}in)`) }),
  ] : [
    {
      selector: '.fit-gradient',
      decls: [
        ...gdDecls,
        ...capLabDecls,
        ...splitDecls(m.helperDecls.join('\n')),
        ...ks.map((k) => ({
          name: `${z(k)}src`,
          expr: k === 0 || k === STOPS - 1
            ? `oklab(from oklch(from var(${z(k)}s) var(--gamut--fg-lc,0) h / none) l a b / none)`
            : `oklab(from oklch(from color-mix(in oklch, oklch(from var(${z(k)}s) l c h / none), var(--gamut--gd,0)) var(--gamut--fg-lc,0) calc(h + (2880 * alpha - 1440) * clamp(0, var(${q(k)}), 1)) / none) l a b / none)`,
        })),
        ...hwStopDecls,
        { name: '--gamut-gradient-stops', expr: ks.map((k) => `var(${z(k)})`).join(', ') },
      ],
    },
  ];
  const spaceInput = '--gamut-gradient-interpolation';
  const spaceIs = (space) => `style(${spaceInput}: ${space})`;
  const native = ['oklab', 'oklch', 'srgb-linear', 'lab', 'lch', 'xyz-d50'].map(spaceIs).concat(
    ['srgb', 'display-p3'].map((s) => `(${spaceIs(s)} and style(--gamut--gradient-native-${s}: 1))`),
  ).join(' or ');
  const from = 'var(--gamut-gradient-from)', to = 'var(--gamut-gradient-to)';
  const nativeMix = (k) => `color-mix(var(--gamut--fg-na) calc(100% * var(${q(k)})))`;
  const familyCss = compileFamilyClass({
    doc: `/* Mapped gradient stops; #9449 (its authors' linear-gradient(in oklch, A, B), whose colors between A and B the
   browser clips). .fit-gradient: In: --gamut-gradient-from, --gamut-gradient-to (colors), --gamut-gradient-hue (shorter, longer, increasing or
   decreasing; default shorter); the target from --gamut-target (ancestor, or screen gamut when omitted).
   Out: --gamut-gradient-stops, 9 colors for linear-gradient(in var(--gamut-gradient-space) to right, var(--gamut-gradient-stops)):
   the oklch interpolation of the two at t = 0, 1/8 ... 1, each mapped by ray-cube + 4-step V-bisect + 2-probe OKLab MINDE (zero pow());
   --gamut-gradient-space, the target's RGB space. Where a browser lacks the mapping, the 9 colors unmapped.
 */`,
    registers: [
      { name: '--gamut--fg-tgt', syntax: 'srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb', initial: 'srgb', pin: true },
      ...(mapTriples
        ? ks.map((k) => ({ name: `${z(k)}in`, syntax: '<color>', initial: 'transparent' }))
        : [
          ...[0, 1, 2].map((g) => ({ name: zb(g), syntax: '<color>', initial: 'transparent', pin: true })),
          ...ks.map((k) => ({ name: `${z(k)}src`, syntax: '<color>', initial: 'transparent', pin: true })),
        ]),
      ...ks.map((k) => ({ name: q(k), syntax: '<number>', initial: `${k / (STOPS - 1)}` })),
      ...['--gamut--gw', '--gamut--gp'].map((name) => ({ name, syntax: '<color>', initial: 'transparent' })),
    ],
    rules: [
      { selector: ':root', wrap: FN_SUPPORTS, decls: [{ name: '--gamut--gradient-native-srgb', expr: '1' }, { name: '--gamut--gradient-native-display-p3', expr: '1' }] },
      { selector: ':root', wrap: FIREFOX_SUPPORTS, decls: [{ name: '--gamut--gradient-native-display-p3', expr: '1' }] },
      { selector: '.fit-gradient', wrap: '@media (color-gamut: p3)', decls: [{ name: '--gamut--fg-scr', expr: 'display-p3' }] },
      { selector: '.fit-gradient', wrap: '@media (color-gamut: rec2020)', decls: [{ name: '--gamut--fg-scr', expr: 'rec2020' }] },
      { selector: '.fit-gradient.gradient-ease', wrap: '@layer gamutant', decls: [
        { name: '--gamut--fg-ae', expr: 'both paused 1s var(--gamut-gradient-ease)' },
        { name: 'animation', expr: `${list((k) => `gamut-q${k} var(--gamut--fg-ae)${k ? ` ${-k / (STOPS - 1)}s` : ''}`)} !important` },
      ] },
      {
        selector: '.fit-gradient',
        decls: [
          { name: '--gamut--fg-tgt', expr: `var(${spaceInput}, var(--gamut-target, var(--gamut--fg-scr, srgb)))` },
          { name: '--gamut--ga', expr: ends[0] },
          { name: '--gamut--gb', expr: ends[1] },
          { name: '--gamut--fg-sm', expr: 'in oklch, var(--gamut--ga), var(--gamut--gb)' },
          ...ks.map(stopSDecl),
          { name: '--gamut-gradient-space', expr: 'var(--gamut--fg-tgt)' },
          { name: '--gamut-gradient-stops', expr: list((k) => `var(${z(k)}s)`) },
          ...(mapTriples ? stopHEaseDecls : []),
        ],
      },
    ],
    blocks: [
      ...ks.map((k) => ({
        keyframes: `gamut-q${k}`,
        stops: {
          from: [{ name: q(k), expr: '0' }],
          to: [{ name: q(k), expr: '1' }],
        },
      })),
      {
        at: `@supports ${GUARD}`,
        blocks: groupedBlocks,
      },
      {
        at: `@container ${native}`,
        rules: [
          { selector: '.fit-gradient', decls: [{ name: '--gamut-gradient-space', expr: `var(${spaceInput})` }, { name: '--gamut-gradient-stops', expr: `${from}, ${to}` }] },
          {
            selector: '.fit-gradient.gradient-ease',
            decls: [
              { name: '--gamut--fg-na', expr: `in var(${spaceInput}), ${from}, ${to}` },
              { name: '--gamut-gradient-stops', expr: list(nativeMix) },
            ],
          },
        ],
      },
    ],
  });
  return familyCss;
}

export function stopsFunctions(mapTriples = null) {
  const m = gradientMinde();
  const ks = [...Array(STOPS).keys()], list = (f) => ks.map(f).join(', ');
  const pct = (k) => `${(100 * k) / (STOPS - 1)}%`;
  const functionInput = (k) => k === 0 || k === STOPS - 1
    ? `color-mix(in oklch, var(--gamut-gradient-from), var(--gamut-gradient-to) ${pct(k)})`
    : `--gamut--gradient-mix(var(--gamut-gradient-from), var(--gamut-gradient-to), ${pct(k)}, var(--gamut-gradient-hue))`;
  const gradStopHelper = mapTriples ? [] : [
    compileHelperFunction({
      fnName: '--gamut--fit-grad-stop',
      args: ['--gamut-in <color>', '--gamut--tgt'],
      steps: [
        ...splitDecls(m.helperDecls.join('\n')),
        { name: '--gamut--src', expr: 'oklab(from oklch(from var(--gamut-in) round(l, 0.000001) calc(min(c, 4) * max(0, sign(l * (1 - l)))) h / none) l a b / none)' },
        ...splitDecls(m.decls.join('\n')),
      ],
      result: m.out.replaceAll(SEED, 'var(--gamut-in)'),
      returnType: '<color>',
    }),
  ];
  return [
    `/* the hue method's two readings and shorter, in a function: a typed result that doesn't parse is guaranteed-invalid, so
   var() takes its fallback */`,
    compileHelperFunction({
      fnName: '--gamut--gradient-try',
      args: ['--a', '--b', '--p', '--h'],
      result: 'color-mix(in oklch var(--h), var(--a), var(--b) var(--p))',
      returnType: '<color>',
    }),
    compileHelperFunction({
      fnName: '--gamut--gradient-mix',
      args: ['--a', '--b', '--p', '--h'],
      steps: [
        { name: '--gamut--x', expr: '--gamut--gradient-try(var(--a), var(--b), var(--p), var(--h) hue)' },
        { name: '--gamut--y', expr: '--gamut--gradient-try(var(--a), var(--b), var(--p), var(--h))' },
      ],
      result: 'var(--gamut--x, var(--gamut--y, color-mix(in oklch, var(--a), var(--b) var(--p))))',
      returnType: '<color>',
    }),
    ...gradStopHelper,
    compileHelperFunction({
      fnName: '--gamut-fit-gradient',
      args: [
        '--gamut-gradient-from',
        '--gamut-gradient-to',
        '--gamut-gradient-hue: shorter',
        '--gamut: var(--gamut-target, screen)',
        '--method: var(--gamut-method, css)',
      ],
      returnType: null,
      supports: FN_SUPPORTS,
      fallback: 'var(--gamut-gradient-from), var(--gamut-gradient-to)',
      steps: [
        { name: '--gamut--screen', expr: 'srgb' },
        { at: '@media (color-gamut: p3)', decls: [{ name: '--gamut--screen', expr: 'display-p3' }] },
        { at: '@media (color-gamut: rec2020)', decls: [{ name: '--gamut--screen', expr: 'rec2020' }] },
        { name: '--gamut--tgt', expr: 'if(style(--gamut: srgb): srgb; style(--gamut: display-p3): display-p3; style(--gamut: rec2020): rec2020; style(--gamut: a98-rgb): a98-rgb; style(--gamut: prophoto-rgb): prophoto-rgb; else: var(--gamut--screen))' },
      ],
      result: mapTriples
        ? mapTriples({ mode: 'function', inputs: ks.map(functionInput), target: 'var(--gamut--tgt)' })
        : list((k) => `--gamut--fit-grad-stop(${functionInput(k)}, var(--gamut--tgt))`),
    }),
  ].join('\n');
}
