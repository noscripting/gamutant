// .color-mix (CSS Color 5's color-mix() of up to six colors, and the paint mix, spectral.js 3.0.0), .color-layers
// (Compositing 1's blend modes), .color-interpolate (CSS Values 5's 8-stop color fold), and .fit-gradient (gradient
// stops, each mapped).
import paintData from './v22-paint.json' with { type: 'json' };
import { FIREFOX_SUPPORTS, FN_SUPPORTS, GUARD, NOT_PCT_DIV_SUPPORTS, P3_LINEAR_SUPPORTS, SEED } from './v23-common.mjs';
import { minde } from './v24-mapping.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, splitDecls } from './v25-part-ir.mjs';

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
function layersBaseIr() {
  const v = (n) => `var(--gamut--ly-${n})`;
  const L = (k) => v(`l${k}`);
  const zero = (x) => `color(from ${x} var(--gamut--ly-z0))`;
  const A = (k) => `color-mix(in srgb, color(from ${L(k)} var(--gamut--ly-al)), ${k === LAYERS - 1
    ? `color(from ${L(LAYERS)} var(--gamut--ly-a0))` : `color(from ${v(`a${k + 1}`)} var(--gamut--ly-ab))`})`;
  const onto = (S1, B, A1) => `color(from color-mix(in srgb, ${S1}, color-mix(in srgb, color(from ${B} var(--gamut--ly-rn)), color(from ${A1} var(--gamut--ly-ga)))) var(--gamut--ly-2a))`;
  const below = Array.from({ length: LAYERS - 1 }, (_, i) => LAYERS - 1 - i);
  const baseSteps = [
    ...Array.from({ length: LAYERS }, (_, i) => ({ name: `--gamut--ly-l${i + 1}`, expr: `var(--gamut-layer-${i + 1}, transparent)` })),
    { name: '--gamut--ly-z0', expr: 'srgb calc(r + 0) calc(g + 0) calc(b + 0) / calc(alpha + 0)' },
    { name: '--gamut--ly-al', expr: 'srgb calc(alpha + 0) none none / none' },
    { name: '--gamut--ly-a0', expr: 'srgb none calc(alpha + 0) none / none' },
    { name: '--gamut--ly-ab', expr: 'srgb none calc(r + g * (1 - r)) none / none' },
    { name: '--gamut--ly-rn', expr: 'srgb r g b / none' },
    { name: '--gamut--ly-ga', expr: 'srgb none none none / calc(g * (1 - r))' },
    { name: '--gamut--ly-2a', expr: 'srgb r g b / calc(2 * alpha)' },
    { name: `--gamut--ly-r${LAYERS}`, expr: zero(L(LAYERS)) },
    ...below.flatMap((k) => [
      { name: `--gamut--ly-a${k}`, expr: A(k) },
      { name: `--gamut--ly-s${k}`, expr: zero(L(k)) },
      { name: `--gamut--ly-r${k}`, expr: onto(v(`s${k}`), v(`r${k + 1}`), v(`a${k}`)) },
    ]),
  ];
  return { v, L, zero, A, onto, below, baseSteps };
}

export function layersPart() {
  const { v, L, below, baseSteps } = layersBaseIr();
  const c01 = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)';
  const h = (x) => `var(--gamut--ly-${x})`, E = '1e-30';
  const HELP = {
    lum: '(0.3 * r + 0.59 * g + 0.11 * b)',
    ka: `(min(1, ${h('lum')} / max(${E}, ${h('lum')} - min(r, g, b))) * min(1, (0.5 - ${h('lum')}) / max(${E}, max(r, g, b) - ${h('lum')})))`,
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
    return `color(from color-mix(in srgb, color-mix(in srgb, color(from ${S} ${h('z1')}), color(from ${v(`a${k}`)} ${h('ag1')})), color-mix(in srgb, ${BL}, color(from ${v(`a${k}`)} ${h('agg')}))) ${h('2a')})`;
  };
  const UNREG_LY = new Set(['a5', 'a4', 'a3', 'a1', 'r6', 'x5', 'x4', 'x3', 'x2', 'x1']);
  const PIN_LY = new Set(['r1', 'r2', 'r3', 'r4', 'r5', 'a2']);
  const regs = [...Array.from({ length: LAYERS }, (_, i) => `r${i + 1}`), ...[...below].reverse().flatMap((k) => [`a${k}`, `x${k}`])].filter((n) => !UNREG_LY.has(n));
  return compilePartClass({
    name: 'color-layers',
    doc: `/* CSS Color 6's color-layers(); #13254 (does it need an interpolation method), #8431 and
   #11533 (blend modes and maths over two colors, #11533 resolved 2025-01-30 to spec it).
   .color-layers: In: --gamut-layer-1 to --gamut-layer-${LAYERS}, top first (an unset layer is transparent, a none component 0); a class
   blend-<mode> for a blend mode (${[...Object.keys(BLEND), ...Object.keys(NONSEP)].join(', ')}; normal without one, or with blend-normal or any other class). Out: --gamut-out, the layers
   composited source-over with the blend (Compositing 1), in sRGB as the page paints. A color past sRGB keeps its
   channels (the page clips each layer to the screen before stacking it, so a translucent layer over one paints a
   little apart: how is #13254's question); a blend mode reads channels clamped to 0..1. */`,
    registers: regs.map((n) => ({ name: `--gamut--ly-${n}`, syntax: '<color>', initial: 'transparent', ...(PIN_LY.has(n) ? { pin: true } : {}) })),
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
      {
        selector: `.color-layers:is(${Object.keys(NONSEP).map((m) => `.blend-${m}`).join(', ')})`,
        decls: [
          ...Object.entries(HELP).map(([x, f]) => ({ name: `--gamut--ly-${x}`, expr: f })),
          ...below.flatMap((k) => [
            { name: `--gamut--ly-p${k}`, expr: v(`r${k + 1}`) },
            { name: `--gamut--ly-y${k}`, expr: v(`r${k + 1}`) },
            { name: `--gamut--ly-x${k}`, expr: setLum(`var(--gamut--ly-u${k}, ${v(`p${k}`)})`, v(`y${k}`)) },
          ]),
        ],
      },
      ...Object.entries(BLEND).map(([m, f]) => ({
        selector: `.color-layers.blend-${m}`,
        decls: [{ name: '--gamut--ly-f', expr: f }],
      })),
      {
        selector: '.color-layers:is(.blend-hue, .blend-saturation)',
        decls: [
          ...Object.entries(SAT_HELP).map(([x, f]) => ({ name: `--gamut--ly-${x}`, expr: f })),
          ...below.flatMap((k) => [
            { name: `--gamut--ly-q${k}`, expr: v(`r${k + 1}`) },
            { name: `--gamut--ly-u${k}`, expr: setSat(v(`p${k}`), v(`q${k}`)) },
          ]),
        ],
      },
      {
        selector: '.color-layers:is(.blend-hue, .blend-color)',
        decls: below.map((k) => ({ name: `--gamut--ly-p${k}`, expr: L(k) })),
      },
      {
        selector: '.color-layers.blend-saturation',
        decls: below.map((k) => ({ name: `--gamut--ly-q${k}`, expr: L(k) })),
      },
      {
        selector: '.color-layers.blend-luminosity',
        decls: below.map((k) => ({ name: `--gamut--ly-y${k}`, expr: L(k) })),
      },
    ],
  });
}

export function layersDirectFunction(pool) {
  const { v, below, baseSteps } = layersBaseIr();
  const regNames = [...Array.from({ length: LAYERS }, (_, i) => `r${i + 1}`), ...below.filter((k) => k !== LAYERS - 1).map((k) => `a${k}`)];
  return compilePartFunction({
    name: 'color-layers',
    args: Array.from({ length: LAYERS }, (_, i) => `--gamut-layer-${i + 1}`),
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
  const q = Array.from({ length: MIX }, (_, i) => `--gamut--mx-q${i + 1}`);
  const p = (k) => `var(--gamut--mx-v${k})`;
  const used = (k) => `var(--gamut--mx-w${k})`;
  const spec = (k) => `${used(k)} * max(0, ${p(k)})`, omitted = (k) => `${used(k)} * max(0, sign(-0.5 - ${p(k)}))`;
  const S = `min(100, ${Array.from({ length: MIX }, (_, i) => spec(i + 1)).join(' + ')})`;
  const O = `max(1, ${Array.from({ length: MIX }, (_, i) => omitted(i + 1)).join(' + ')})`;
  const sp = 'var(--gamut--mx-sp)';
  const P = (k) => (k === 1 ? 'var(--gamut--mx-p1)' : k === MIX ? 'var(--gamut--mx-T)' : `var(--gamut--mx-P${k})`);
  const share = (k) => `(${P(k - 1)} + (1 - sign(${P(k)}))) / (${P(k)} + 2 * (1 - sign(${P(k)})))`;
  const pair = (prev, k) => `color-mix(${sp}, ${prev} calc(var(--gamut--mx-s${k}) * 100%), var(--gamut-mix-${k}))`;
  const bad = (k) => `(max(0, sign(var(--gamut--mx-q${k}) + 1e24)) * max(0, sign(abs(${p(k)} - 50) - 50)))`;
  const gate = `calc((${Array.from({ length: MIX }, (_, i) => `${used(i + 1)} * ${bad(i + 1)}`).join(' + ')}) * 200%)`;
  const outExpr = `color-mix(${sp}, var(--gamut--mx-c${MIX}) calc(min(100, round(var(--gamut--mx-T), 0.001)) * 1%), color-mix(${sp}, var(--gamut--mx-c${MIX}) 100%, var(--gamut-mix-1, transparent) 0%) var(--gamut--mx-g))`;
  const registers = [
    ...q.map((name) => ({ name, syntax: '<number>', initial: '0' })),
    { name: '--gamut--mx-rem', syntax: '<number>', initial: '0' },
    ...q.map((n) => ({ name: n.replace('-q', '-o'), syntax: '<percentage>', initial: '0%' })),
    { name: '--gamut--mx-g', syntax: '<percentage>', initial: '0%' },
    { name: '--gamut--mx-c3', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--mx-c5', syntax: '<color>', initial: 'transparent' },
  ];
  const baseSteps = [
    { name: '--gamut--mx-sp', expr: 'in var(--gamut-space, oklab)' },
    { name: '--gamut--mx-n', expr: 'var(--gamut-mix-count, 2)' },
    ...q.flatMap((n, i) => [
      { name: n, expr: `calc(var(--gamut-mix-pct-${i + 1}, -1e25) + 1)` },
      { name: n.replace('-q', '-o'), expr: `calc(var(--gamut-mix-pct-${i + 1}, -1%) + 1%)` },
      { name: n.replace('-q', '-t'), expr: `(var(${n.replace('-q', '-o')}) / 1%)` },
      { name: `--gamut--mx-w${i + 1}`, expr: i === 0 ? 'clamp(0, var(--gamut--mx-n), 1)' : `clamp(0, var(--gamut--mx-n) - ${i}, 1)` },
      { name: `--gamut--mx-v${i + 1}`, expr: `(max(var(${n}), var(${n.replace('-q', '-t')})) - 1)` },
    ]),
    { name: '--gamut--mx-rem', expr: `calc((100 - ${S}) / ${O})` },
    { name: '--gamut--mx-g', expr: gate },
    ...Array.from({ length: MIX }, (_, i) => ({ name: `--gamut--mx-p${i + 1}`, expr: `calc(${used(i + 1)} * (max(0, ${p(i + 1)}) + max(0, sign(-0.5 - ${p(i + 1)})) * var(--gamut--mx-rem)))` })),
    { name: '--gamut--mx-T', expr: `calc(${Array.from({ length: MIX }, (_, i) => `var(--gamut--mx-p${i + 1})`).join(' + ')})` },
    ...Array.from({ length: MIX - 2 }, (_, i) => ({ name: `--gamut--mx-P${i + 2}`, expr: `(${P(i + 1)} + var(--gamut--mx-p${i + 2}))` })),
    ...Array.from({ length: MIX - 1 }, (_, i) => ({ name: `--gamut--mx-s${i + 2}`, expr: `(${share(i + 2)})` })),
    { name: '--gamut--mx-c1', expr: 'var(--gamut-mix-1, transparent)' },
    ...Array.from({ length: MIX - 1 }, (_, i) => [
      { name: `--gamut--mx-u${i + 2}`, expr: pair(`var(--gamut--mx-c${i + 1})`, i + 2) },
      { name: `--gamut--mx-c${i + 2}`, expr: `var(--gamut--mx-u${i + 2}, var(--gamut--mx-c${i + 1}))` },
    ]).flat(),
  ];
  return { q, registers, baseSteps, outExpr };
}

export function mixPart() {
  const { q, registers, baseSteps, outExpr } = colorMixIr();
  const splitIdx = baseSteps.findIndex((s) => s.name === '--gamut--mx-P2');
  const weightSteps = baseSteps.slice(0, splitIdx);
  const chainSteps = baseSteps.slice(splitIdx);
  return compileFamilyClass({
    doc: `/* CSS Color 5's color-mix() of one color or more than two (#4711, #5277). .color-mix:
   In: --gamut-mix-1 to --gamut-mix-${MIX} (colors), --gamut-mix-count (how many, default 2), --gamut-mix-pct-1 to
   -${MIX} (40 or 40%, each optional; one below 0, above 100 or neither a number nor a percentage makes --gamut-out invalid, as
   css-color-5 §3.2 makes color-mix()), --gamut-space (default oklab; a hue method may follow, as in
   oklch longer hue). Out: --gamut-out. CSS Color 5 §3.3: percentages normalized (omitted ones share what is left, all
   scaled to 100), the colors mixed two at a time down the list, the leftover below 100% taken off the alpha. */`,
    registers,
    rules: [
      { selector: '.color-mix', decls: weightSteps },
      { selector: '.color-mix', wrap: NOT_PCT_DIV_SUPPORTS, decls: q.map((n) => ({ name: n.replace('-q', '-t'), expr: '0' })) },
      { selector: '.color-mix', decls: [...chainSteps, { name: '--gamut-out', expr: outExpr }] },
    ],
  });
}

// csswg-drafts #8715: colors mixed as paints mix, not as light (blue and yellow give green). spectral.js 3.0.0's
// Kubelka-Munk mix: a color's linear r, g, b split into seven weights (white, cyan, magenta, yellow, red, green, blue),
// its reflectance at each sample their sum over seven base curves; each sample's K/S, (1 - R)^2 / 2R, averaged over the
// colors weighted by concentration (factor squared times luminance); back to a reflectance, 1 + K/S - sqrt(K/S^2 + 2 K/S),
// written as 1 / (1 + K/S + sqrt(…)), which keeps its digits in 32 bits; to linear sRGB by the colour matching

// wavelengths from spectral.js's 38, within 4e-5 of it). Three samples ride in a color's channels and the color's concentration in its
// alpha, so one premultiplied color-mix() of the two colors is the K/S average: a mix's alpha isn't read again (Firefox
// keeps it to 3 decimals, QUIRKS.md Q77), which is why paint mixes two colors, not up to 6 (a third would mix the
// rounded alpha of the first two). The 7 groups' linear sRGB are summed by color-mix() at 1/k each, their weights
// times 7. One unregistered expression, every step in channels; the percentages are .color-mix's registered p1, p2, T.
// The class: .mix-paint beside .color-mix on the same element, a compound selector, so no branch on a value is needed
// (WebKit 26.4 and Firefox 158 have no if()). The function: --gamut-color-mix(paint, …) reads its argument, from the
// same text under @container style(--gamut-space: paint), which asFunction() turns into an if() (form 'function').
function paintIr() {
  const { A, W } = paintData, S = A[0].length, G = Math.ceil(S / 3);
  const num = (x, p = 5) => String(+x.toPrecision(p)).replace(/^(-?)0\./, '$1.');
  const sum = (ts) => ts.join(' + ').replace(/\+ -/g, '- ');
  // Exact median-basis rewrite: min(r,g,b)*B0 + min(g,b)*B1 + min(r,b)*B2 + min(r,g)*B3 + r*B4 + g*B5 + b*B6
  // = s*(min(r,g,b)+max(r,g,b)) + 5e-5*(d1*min(g,b) + d2*min(r,b) + d3*min(r,g)) + (B4-s)*r + (B5-s)*g + (B6-s)*b
  // where s = B0/2 zeroes the min(r,g,b) residual identically and d1..d3 are tiny 1-2 digit integers (worst 8.9e-5 < 1e-4).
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
    const ds = [B[1][q] + s, B[2][q] + s, B[3][q] + s].map((v) => Math.round(v / 5e-5));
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
  const ks = (c) => `calc((1 - ${c})*(1 - ${c})/(2*${c}))`, km = (c) => `calc(1/(1 + ${c} + sqrt(${c}*${c} + 2*${c})))`;

  const tplSteps = [
    { name: '--gamut--pt-1', expr: 'var(--gamut-mix-1, transparent)' },
    { name: '--gamut--pt-2', expr: 'var(--gamut-mix-2, transparent)' },
    { name: '--gamut--pt-ks', expr: `srgb-linear ${ks('r')} ${ks('g')} ${ks('b')} / alpha` },
    { name: '--gamut--pt-km', expr: `srgb-linear ${km('r')} ${km('g')} ${km('b')}` },
    { name: '--gamut--pt-a1', expr: 'calc(max(1e-16,.212639*r + .715169*g + .0721923*b)*var(--gamut--mx-p1)*var(--gamut--mx-p1)*1e-4)' },
    { name: '--gamut--pt-a2', expr: 'calc(max(1e-16,.212639*r + .715169*g + .0721923*b)*var(--gamut--mx-p2)*var(--gamut--mx-p2)*1e-4)' },
  ];
  const P = (k, j) => `color(from color(from var(--gamut--pt-${k}) var(--gamut--pt-r${j}) / var(--gamut--pt-a${k})) var(--gamut--pt-ks))`;
  const fix4 = (x) => String(+x.toFixed(4)).replace(/^(-?)0\./, '$1.');
  const scaleW = G === 6 ? 6 : 1 << Math.ceil(Math.log2(G));
  const row = (c, j) => `calc(${sum([0, 1, 2].filter((q) => 3 * j + q < S).map((q) => `${'rgb'[q]}*${fix4(W[c][3 * j + q] * scaleW)}`))})`;
  const Q = (j) => `color(from color(from color-mix(in srgb-linear,${P(1, j)},${P(2, j)}) var(--gamut--pt-km)) srgb-linear ${row(0, j)} ${row(1, j)} ${row(2, j)} / 1)`;
  const balSum = (arr) => {
    if (arr.length === 1) return arr[0];
    const a = balSum(arr.slice(0, arr.length >> 1)), b = balSum(arr.slice(arr.length >> 1));
    return a === b ? a : `color-mix(in srgb-linear,${a},${b})`;
  };
  const qs = Array.from({ length: G }, (_, j) => Q(j));
  const out = G === 6
    ? `color-mix(in srgb-linear,${balSum(qs.slice(0, 4))},${balSum(qs.slice(4))} 33.33333%)`
    : balSum([...qs, ...Array(scaleW - G).fill('color(srgb-linear 0 0 0 / 1)')]);
  const outExpr = `color-mix(in srgb-linear, color(from ${out} srgb-linear r g b / calc(min(100, var(--gamut--mx-T)) / 100 * clamp(0, 3 - var(--gamut-mix-count, 2), 1))) 100%, ${mixGate('--gamut--mx-g')} 0%)`;
  return { steps: [...rSteps, ...tplSteps], outExpr };
}

export function paintPart(form = 'class') {
  const { steps, outExpr } = paintIr();
  const decls = [...steps, { name: '--gamut-out', expr: outExpr }];
  if (form === 'function') {
    return compileFamilyClass({
      blocks: [{ at: '@container style(--gamut-space: paint)', rules: [{ selector: '.color-mix', decls }] }],
    });
  }
  return compileFamilyClass({
    doc: `/* Colors mixed as paints (Kubelka-Munk), csswg-drafts #8715: .color-mix.mix-paint mixes --gamut-mix-1
   and --gamut-mix-2 by --gamut-mix-pct-1 and -2 (normalized as color-mix() normalizes
   them, a total under 100 off the alpha) as spectral.js 3.0.0's mix() does: each color opaque, read in linear sRGB;
   --gamut-out in srgb-linear, unclamped. A --gamut-mix-count above 2 gives transparent; a percentage .color-mix
   rejects makes it invalid, as there. */`,
    rules: [{
      selector: '.color-mix.mix-paint',
      decls: [
        ...Array.from({ length: MIX - 2 }, (_, i) => ({ name: `--gamut--mx-p${i + 3}`, expr: '0' })),
        ...decls,
      ],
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
function colorInterpolateIr() {
  const sc = (n) => `--gamut--scale-${n}`;
  const v = (n) => `var(${sc(n)})`;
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
  const stretch = (k) => {
    const dt = `(${v('t')} - ${v(`p${k}`)})`, w = `(${v(`e${k}`)} - ${v(`p${k}`)})`;
    return `color-mix(${sp}, ${v(`c${k}`)}, ${v(`c${k}`)} calc(clamp(0, ${dt} / max(${w}, 1e-30) + 1 - sign(${w}), 1) * 100%))`;
  };
  const foldStage = (k) => {
    const prev = k - 1;
    const enter = k === 2
      ? `color-mix(${sp}, ${v('st1')}, ${v('c2')} 0%)`
      : `color-mix(${sp}, ${v(`s${prev}`)}, color-mix(${sp}, ${v(`st${prev}`)}, ${v(`c${k}`)} 0%) calc(min(1, sign(${v('t')} - ${v(`p${prev}`)}) + 1) * clamp(0, ${v('n')} - ${k - 2}, 1) * 100%))`;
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
      expr: k === 1 ? 'var(--gamut-stop-1, #808080)' : `var(--gamut-stop-${k}, ${v(`c${k - 1}`)})`,
    })),
    ...posEndSteps,
    ...ks.map((k) => ({
      name: sc(`u${k}`),
      expr: `max(0, sign(-1e30 - var(--gamut-at-${k}, -1e31)))`,
    })),
    { name: sc('g'), expr: `calc((${missingTerms.join(' + ')}) * 200%)` },
    ...ks.slice(1).map((k) => ({ name: sc(`d${k}`), expr: `(${v(`p${k}`)} - ${v(`e${k - 1}`)})` })),
    ...ks.map((k) => ({ name: sc(`st${k}`), expr: stretch(k) })),
    ...ks.slice(1).map((k) => ({ name: sc(`f${k}`), expr: foldStage(k) })),
    ...ks.slice(1, -1).map((k) => ({ name: sc(`s${k}`), expr: v(`f${k}`) })),
    { name: sc(`s${SCALE_STOPS}`), expr: `color-mix(${sp}, ${v(`f${SCALE_STOPS}`)}, ${v(`st${SCALE_STOPS}`)} calc(min(1, sign(${v('t')} - ${v(`p${SCALE_STOPS}`)}) + 1) * clamp(0, ${v('n')} - ${SCALE_STOPS - 1}, 1) * 100%))` },
  ];
  return {
    name: 'color-interpolate',
    doc: `/* css-values-5 §7.5 color-interpolate(); #6694 and #10034.
   .color-interpolate: eight-stop color fold with no paint, layout, clock or script. In: --gamut-t, --gamut-stops
   (1..8, default 2), --gamut-space (default oklab), --gamut-stop-1..-8, --gamut-at-1..-8, optional --gamut-to-1..-8.
   Out: --gamut-out (invalid at computed-value time when any active stop omits its position). */`,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    args: ['--gamut-space', '--gamut-t', ...ks.flatMap((k) => [`--gamut-stop-${k}`, `--gamut-at-${k} none`])],
    registers: [
      ...[2, 4, 6, 8].map((k) => ({ name: sc(`s${k}`), syntax: '<color>', initial: 'transparent', pin: k === 8 })),
      { name: sc('n'), syntax: '<number>', initial: '0' },
      ...[2, 4, 6].map((k) => ({ name: sc(`e${k}`), syntax: '<number>', initial: '0' })),
      { name: sc('g'), syntax: '<percentage>', initial: '0%' },
    ],
    steps,
    outExpr: `color-mix(${sp}, ${v(`s${SCALE_STOPS}`)} 100%, ${mixGate(sc('g'))} 0%)`,
    blocks: [
      {
        at: '@supports not (color: color-mix(in oklab, red, blue calc(clamp(0, 0.3 + sign(0.5), 1) * 100%)))',
        rules: [{ selector: '.color-interpolate', decls: [{ name: '--gamut-out', expr: 'var(--gamut-stop-1, #808080)' }] }],
      },
    ],
  };
}

export function colorInterpolatePart() {
  return compilePartClass(colorInterpolateIr());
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
    args: ['--gamut-space', ...Array.from({ length: MIX }, (_, i) => [`--gamut-mix-${i + 1}`, `--gamut-mix-pct-${i + 1} none`]).flat()],
    registers,
    steps: [
      { name: '--gamut-mix-count', expr: `calc(${Array.from({ length: MIX }, (_, i) => `if(style(--gamut-mix-${i + 1}): 1; else: 0)`).join(' + ')})` },
      ...baseSteps,
    ],
    outExpr: `if(style(--gamut-space: paint): --gamut--color-mix-paint(); else: ${stdOut})`,
  }, pool);

  // color-interpolate from shared colorInterpolateIr() (single source of truth)
  const scaleIr = colorInterpolateIr();
  const colorInterpolateFn = compilePartFunction({
    ...scaleIr,
    steps: [
      { name: '--gamut-stops', expr: `calc(${Array.from({ length: SCALE_STOPS }, (_, i) => `if(style(--gamut-stop-${i + 1}): 1; else: 0)`).join(' + ')})` },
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
// each mapped by .fit-screen's own chain (minde()), renamed per stop: 9 chains on one element, each with its own
// registers. --gamut-gradient-stops lists the 9 results, for linear-gradient(to right, var(--gamut-gradient-stops)).
// Dedicated unified 1-secant OKLab solver for .fit-gradient: 5 halvings on [-0.016, 1.008] (t0 = 0.496, w2 = 0.032)
// followed by 1 true-bracketing secant across all 5 gamuts, paired with a single-scalar circular cap
// min(1, var(--gamut--ck) / max(1e-30, hypot(a, b))). Eliminates all 4 10-facet CAP_SC polyhedra, all 9 ppM0Decl
// overrides, all 9 z{k}m0 declarations, all 4 b1 registers, and the entire 2nd secant while holding all 3,870
// fit-gradient-check stops within 1.25/255 (f64/f32/WebKit 6-dec) and all 954 ease stops within 0.005/255.
export const GRAD_CIRC_K = { srgb: '.34', 'display-p3': '.39', rec2020: '.5', 'a98-rgb': '.42', 'prophoto-rgb': '4' };
export function gradientMinde() {
  const LIN = 'var(--gamut--glin)';
  // Constant invU = 256 keeps L / (alpha * invU) <= 1 in CSS oklab() (which clamps L to [0, 1]) all the way down to
  // alpha = 0.004 across all 5 gamuts, removing --gamut--miu and keeping WebKit 6-dec accuracy within 1.3/255.
  const helperDecls = [
    '--gamut--m-at: l calc(a * alpha) calc(b * alpha) / alpha;',
    `--gamut--m-cl: ${LIN} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha;`,
    '--gamut--m-sc: calc(l / alpha / 256) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha;',
    '--gamut--m-el: hypot(512 * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b);',
    '--gamut--m-st: sign(round(to-zero, 399 - 20000 * var(--gamut--m-el)));',
    '--gamut--m-n: calc((1 - l) / 256) calc(-1 * a) calc(-1 * b) / 1;',
    '--gamut--m-m0: l calc(a * 0.496) calc(b * 0.496) / 0.496;',
    '--gamut--m-s0: none none none / calc(2 * alpha - 1 + 0.256 * var(--gamut--m-st));',
    '--gamut--m-s1: none none none / calc(2 * alpha - 1 + 0.128 * var(--gamut--m-st));',
    '--gamut--m-s2: none none none / calc(2 * alpha - 1 + 0.064 * var(--gamut--m-st));',
    '--gamut--m-s3: none none none / calc(2 * alpha - 1 + 0.032 * var(--gamut--m-st));',
    '--gamut--m-e: calc(var(--gamut--m-el) / 2) calc(2 * alpha - 1) none / 1;',
    '--gamut--m-o: none none none / calc(clamp(0.004, a + 0.032 * sign(0.01 - l), 1));',
    '--gamut--m-b: none none calc(var(--gamut--m-el) / 2) / none;',
    '--gamut--m-t1: none none none / calc(clamp(0.001, a + 0.032 * clamp(-1, (0.009975 - l) / max(0.000001, abs(b - l)), 1) * max(0, sign(abs(l - 0.009975) - 0.000025)), 1));',
    `--gamut--m-fc: ${LIN} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none;`,
    `--gamut--m-fa: ${LIN} none none none / calc(0.5 + alpha / 2);`,
    `--gamut--m-fb: ${LIN} r g b / calc(2 * alpha - 1);`,
  ];
  const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--m-at))`;
  const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--m-cl)) var(--gamut--m-sc)), var(--gamut--n))`;
  let cur = 'oklab(from var(--gamut--src) var(--gamut--m-m0))';
  for (let k = 0; k < 4; k++) {
    cur = `oklab(from ${testLab(k ? atLab(cur) : cur)} var(--gamut--m-s${k}))`;
  }
  const nDecl = '--gamut--n: oklab(from var(--gamut--src) var(--gamut--m-n));';
  const eTest = testLab(atLab(cur));
  const eDecl = `--gamut--e: oklab(from ${eTest} var(--gamut--m-e));`;
  const other = atLab('oklab(from var(--gamut--e) var(--gamut--m-o))');
  const b1 = `color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} var(--gamut--m-b)))`;
  const t2Color = `oklab(from ${b1} var(--gamut--m-t1))`;
  // Reuse z{k}n, m-sc, and m-el for the ProPhoto in-gamut shortcut (zero new floats; works across all 3 engines incl. WebKit)
  const prophotoHelperDecls = [
    `--gamut--m-p1: ${LIN} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1;`,
    '--gamut--m-pf: max(0, var(--gamut--m-st)) none none / none;',
    '--gamut--m-pw: none none none / calc(max(alpha, l));',
  ];
  const inFlag = 'oklab(from color-mix(in oklab, oklab(from color(from var(--gamut--src) var(--gamut--m-p1)) var(--gamut--m-sc)), var(--gamut--n)) var(--gamut--m-pf))';
  const prophotoCs = `oklab(from color-mix(in oklab, var(--gamut--t2), ${inFlag}) var(--gamut--m-pw))`;
  const finish = (cs) => `color(from color-mix(in ${LIN}, color(from ${atLab(cs)} var(--gamut--m-fc)), color(from ${SEED} var(--gamut--m-fa))) var(--gamut--m-fb))`;
  return {
    fused: ['--gamut--n', '--gamut--e'],
    helperDecls,
    decls: [nDecl, eDecl],
    eTest,
    t2Color,
    outVar: finish('var(--gamut--cs, var(--gamut--t2))'),
    outVarCs: finish('var(--gamut--cs)'),
    prophotoHelperDecls,
    prophotoCs,
  };
}

const STOPS = 9;
export function stopsPart(_m = minde(), mapTriples = null) {
  const m = gradientMinde();
  const z = (k) => `--gamut--z${k}`;
  // Firefox's rel/rel-sec lane (@supports (-moz-orient: inline)) is mutually exclusive with Chrome/WebKit's fused lane,
  // so registered f8 aliases onto z{k}e (-9 @property registrations and -9 resets); ff-6 stays unregistered so Firefox
  // keeps exact float32 alpha into the secant step. z{k}src is registered so z{k}s + shiftHue evaluates once per stop
  // instead of 12 times across minde()'s chain (paid for by eliminating m6: zero net @property).
  const own = (t, k) => t.replace(/--gamut--(m\d+|b\d+|e|o|f\d+|ff-\d+|g|src|n|t2|cs)(?![\w-])/g, (_, name) => `${z(k)}${name === 'f5' || name === 'f7' || name === 'f8' ? 'e' : name}`).replace(/--gamut--lin(?![\w-])/g, '--gamut--glin').replaceAll(SEED, `var(${z(k)}s)`);
  const ks = [...Array(STOPS).keys()], list = (f) => ks.map(f).join(', ');
  // #1332, an easing between the two: stop k mixes at E(k/8), a paused animation of a registered number from 0 to 1 at
  // time k/8 of 1s with --gamut-gradient-ease as its timing function, so the browser evaluates any <easing-function>
  // exactly (all three engines). The shorthand holds the input in every entry: with none
  // set it is invalid at computed-value time, no animation runs, and each stays at its initial k/8 (linear). Clamped to
  // 0..1: a color-mix() can't extrapolate an overshoot. Color hints between the stops, to bend each piece toward E,
  // were tried and dropped: Chrome 155 and Firefox 158 then interpolate in sRGB
  const pct = (k) => `${(100 * k) / (STOPS - 1)}%`, q = (k) => `--gamut--q${k}`;
  const mix = (k, from, to, hue) => `color-mix(in oklch${hue ? ` ${hue}` : ''}, ${from}, ${to} calc(var(${q(k)}) * 100%))`;
  // Parse --gamut-gradient-hue ONCE on .fit-gradient at t = 50% (2 probe registers --gamut--gw/--gamut--gp instead of
  // 18 per-stop registers) into a single direction register --gamut--gd carrying alpha = 0.5 + 0.25 * dir (dir in
  // {-1, 0, +1}, exact in 2 decimals for Firefox Q77). Every hue method chooses either the shorter arc (dir = 0) or the
  // opposite arc (h_opp(t) = h_short(t) + dir * 360 * t, exact for all hues incl. h1 == h2 and |h2 - h1| == 180deg).
  // the ends: a missing or powerless hue filled from the other end's (CSS Color 4 §12.4 does the same in the mix):
  // WebKit 26.4 goes round no hue with `longer` from a missing one (QUIRKS.md Q71) but does from two equal ones; registered,
  // so each is worked out once, not in each mix that reads it.
  const ends = ['color-mix(in oklch, var(--gamut-gradient-from) 100%, var(--gamut-gradient-to) 0%)', 'color-mix(in oklch, var(--gamut-gradient-to) 100%, var(--gamut-gradient-from) 0%)'];
  const g1 = 'var(--gamut--fg-g1)', g2 = 'var(--gamut--fg-g2)';
  const ms = 'var(--gamut--fg-ms)';
  const dirMix = `color-mix(in oklch, oklch(from ${g1} calc(h / 360) none none / none), oklch(from ${ms} none calc(h / 360) none / 1))`;
  const dirColor = `oklch(from ${dirMix} none calc(1 - clamp(0, sign(sin((c - l) * 2 * pi)), 1)) none / 1)`;
  // Push flip/direction evaluation inside --gamut--gw / --gamut--gp (initial alpha = 0.5 on IACVT; valid probe carries
  // alpha = 0.5 + 0.25 * dir in {0.25, 0.5, 0.75}), so --gamut--gd stays unregistered with alpha = 0.5 + 0.125 * dir
  // in {0.375, 0.5, 0.625} (0.5 when both fail -> shorter fallback without zeroing premultiplied L/C), exact in binary
  // float and 3 decimals for Firefox Q77 (-1 @property).
  const dirOf = (probe) => `oklch(from color-mix(in oklch, oklch(from color-mix(in oklab, ${probe}, ${ms}) calc(max(0, sign(0.05 - c))) none none / none), var(--gamut--fg-dc)) none none none / calc(0.5 + 0.25 * l * (2 * c - 1)))`;
  const gdDecls = [
    { name: '--gamut--fg-g1', expr: 'oklch(from var(--gamut--ga) 0.5 0.1 h / 1)' },
    { name: '--gamut--fg-g2', expr: 'oklch(from var(--gamut--gb) 0.5 0.1 h / 1)' },
    { name: '--gamut--fg-ms', expr: `color-mix(in oklch, ${g1}, ${g2})` },
    { name: '--gamut--fg-dc', expr: dirColor },
    { name: '--gamut--gw', expr: dirOf(`color-mix(in oklch var(--gamut-gradient-hue, shorter) hue, ${g1}, ${g2})`) },
    { name: '--gamut--gp', expr: dirOf(`color-mix(in oklch var(--gamut-gradient-hue), ${g1}, ${g2})`) },
    { name: '--gamut--gd', expr: 'color-mix(in oklch, var(--gamut--gw), var(--gamut--gp))' },
  ];
  // Multi-channel relative-color bodies and repeated calc() subexpressions across the 9 stops are hoisted once per rule
  // into unregistered --gamut--fg-b<N> templates. Where @function + if() parse (Chrome, FN_SUPPORTS), .fit-gradient
  // delegates all 9 stops directly to --gamut-fit-screen() (all 4 methods); where they don't, single-element
  // .fit-gradient maps by the default css method, while O(1)-CSS .fit-gradient-stop beside .fit-screen handles all 4
  // methods and 5 targets across all three engines without 9x3 method unrolls.
  let fgBodyId = 0;
  // Hoist repeated multi-channel relative-color bodies (`<c1> <c2> <c3> / <a>`) and repeated `calc(...)` subexpressions
  // within a single rule's declaration list into unregistered `--gamut--fg-b<N>` properties (3-engine native var() substitution).
  const hoistRuleBodies = (declsList, shared = null) => {
    let text = declsList.join('\n  ');
    const added = [];
    if (shared) {
      for (const [b, v] of shared) {
        if (text.includes(b)) text = text.split(b).join(`var(${v})`);
      }
    }
    const scanBodies = (s) => {
      const counts = new Map();
      const re = /\b(color|oklab|oklch)\(from\s+/g;
      for (const m of s.matchAll(re)) {
        const fn = m[1];
        let i = m.index + m[0].length;
        const skipAtom = (pos) => {
          while (pos < s.length && /\s/.test(s[pos])) pos++;
          let p = pos, d = 0;
          while (p < s.length) {
            const ch = s[p];
            if (ch === '(') d++;
            else if (ch === ')') { if (d === 0) break; d--; if (d === 0) { p++; break; } }
            else if (d === 0 && /\s/.test(ch)) break;
            p++;
          }
          return p;
        };
        i = skipAtom(i); // origin
        if (fn === 'color') i = skipAtom(i); // colorspace
        while (i < s.length && /\s/.test(s[i])) i++;
        const start = i;
        let d = 1, j = i;
        while (j < s.length && d > 0) {
          if (s[j] === '(') d++;
          else if (s[j] === ')') d--;
          if (d > 0) j++;
        }
        if (d !== 0) continue;
        const body = s.slice(start, j).trim();
        if (body.length < 22 || /[;{}]/.test(body) || /--gamut--z\d/.test(body) || /^var\(--gamut--fg-b[a-z0-9]+\)$/.test(body)) continue;
        counts.set(body, (counts.get(body) ?? 0) + 1);
      }
      const cre = /\bcalc\(/g;
      for (const m of s.matchAll(cre)) {
        let d = 1, j = m.index + 5;
        while (j < s.length && d > 0) {
          if (s[j] === '(') d++;
          else if (s[j] === ')') d--;
          if (d > 0) j++;
        }
        if (d !== 0) continue;
        const expr = s.slice(m.index, j + 1);
        if (expr.length < 24 || /[;{}]/.test(expr) || /--gamut--z\d/.test(expr)) continue;
        counts.set(expr, (counts.get(expr) ?? 0) + 1);
      }
      return counts;
    };
    for (;;) {
      const counts = scanBodies(text);
      let best = null, bestGain = 0;
      for (const [b, k] of counts) {
        if (k < 2) continue;
        const gain = (k - 1) * b.length - (k + 1) * 24;
        if (gain > bestGain) { bestGain = gain; best = b; }
      }
      if (!best) break;
      const v = `--gamut--fg-b${(fgBodyId++).toString(36)}`;
      text = text.split(best).join(`var(${v})`);
      added.push(`${v}: ${best};`);
      if (shared) shared.set(best, v);
    }
    return added.length ? `${added.join('\n  ')}\n  ${text}` : text;
  };
  const shiftHue = (k, cExpr, eased = false, lExpr = 'l') => `oklch(from color-mix(in oklch, oklch(from var(${z(k)}s) l c h / none), var(--gamut--gd)) ${lExpr} ${cExpr} calc(h + (2880 * alpha - 1440) * ${eased ? `clamp(0, var(${q(k)}), 1)` : `${k / (STOPS - 1)}`}) / none)`;
  // Pack 3 stops' (j_k in 0..30, el_k/2) into one registered oklab <color> (--gamut--ze0..ze2, -6 @property):
  // t5 = 0.016 + 0.032*j (exact 31-point grid), X = 0.03125*j + 0.0005 + min(0.03, el/20) in [0.0005, 0.968] < 1
  // so 6 sig figs / WebKit 6 decimals keep l = el/2 to 1e-5 with zero boundary crossings.
  const packedGroups = [0, 1, 2];
  const packHelpers = [
    '--gamut--m-pk: calc(0.03125 * round(62.5 * alpha - 31.75, 1) + 0.0005 + min(0.03, var(--gamut--m-el) / 20));',
    '--gamut--m-u0: calc(10 * mod(l, 0.03125) - 0.005) calc(0.016 + 0.032 * round(down, 32 * l)) none / 1;',
    '--gamut--m-u1: calc(10 * mod(a, 0.03125) - 0.005) calc(0.016 + 0.032 * round(down, 32 * a)) none / 1;',
    '--gamut--m-u2: calc(10 * mod(b, 0.03125) - 0.005) calc(0.016 + 0.032 * round(down, 32 * b)) none / 1;',
  ];
  const eSlot = ['var(--gamut--m-pk) none none / 1', 'none var(--gamut--m-pk) none / 1', 'none none var(--gamut--m-pk) / 1'];
  const packedEDecls = packedGroups.map((g) => {
    const e = (k) => `oklab(from ${own(m.eTest, k)} ${eSlot[k % 3]})`;
    return `--gamut--ze${g}: color-mix(in oklab, color-mix(in oklab, ${e(3 * g)}, ${e(3 * g + 1)}), ${e(3 * g + 2)});`;
  });
  const fgShared = () => [
    ...m.decls.filter((d) => d.startsWith('--gamut--n:')).flatMap((d) => ks.map((k) => own(d, k))),
    ...(m.t2Color ? ks.map((k) => `${z(k)}t2: ${own(m.t2Color, k).replaceAll(`var(${z(k)}e)`, `oklab(from var(--gamut--ze${Math.floor(k / 3)}) var(--gamut--m-u${k % 3}))`)};`) : []),
  ];
  const fgDecls = () => [
    ...packedEDecls,
    ...ks.map((k) => `${z(k)}cs: var(${z(k)}t2);`),
    ...ks.map((k) => `${z(k)}: ${own(m.outVarCs ?? m.outVar ?? m.out, k)};`),
  ];
  // Register only ze0..ze2 (3 <color>) + gw/gp (2 <color>, transparent): -7 <color> @property vs 12 previously.
  const regs = packedGroups.map((g) => `--gamut--ze${g}`);
  const stopSLitDecl = (k) => ({ name: `${z(k)}s`, expr: `color-mix(in oklch, var(--gamut--ga), var(--gamut--gb) ${pct(k)})` });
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
  const stopHBaseDecls = [
    { name: `${z(0)}h`, expr: 'var(--gamut--ga)' },
    ...ks.slice(1, -1).map((k) => stopHDecl(k, false)),
    { name: `${z(STOPS - 1)}h`, expr: 'var(--gamut--gb)' },
  ];
  const stopHEaseDecls = ks.map((k) => stopHDecl(k, true));
  const stopInBaseDecls = [
    { name: `${z(0)}in`, expr: 'var(--gamut--ga)' },
    ...ks.slice(1, -1).map(stopInDecl),
    { name: `${z(STOPS - 1)}in`, expr: 'var(--gamut--gb)' },
  ];
  const stopInEaseDecls = [stopInDecl(0), stopInDecl(STOPS - 1)];
  const wkShared = new Map();
  const wkBaseDecls = splitDecls(hoistRuleBodies([...fgShared(), ...fgDecls()], wkShared));
  const wkPpDecls = m.prophotoCs
    ? splitDecls(hoistRuleBodies([
      ...(m.prophotoHelperDecls ?? []),
      ...(m.prophotoDecls ? m.prophotoDecls.flatMap((d) => ks.map((k) => own(d, k))) : []),
      ...(m.prophotoT2 ? ks.map((k) => `${z(k)}t2: ${own(m.prophotoT2, k)};`) : []),
      ...ks.map((k) => `${z(k)}cs: ${own(m.prophotoCs, k)};`),
      ...(m.prophotoOut ? ks.map((k) => `${z(k)}: ${own(m.prophotoOut, k)};`) : []),
    ], new Map(wkShared)))
    : [];
  // and --gamut-gradient-space, the target's own RGB space: a gradient interpolated in it stays inside the target
  // between its stops, as its cube is convex there (in oklab the colors between two fitted stops left sRGB by up to
  // 0.0204 of a channel, a test's oklch(0.75 0.3 145) to oklch(0.55 0.3 285), Chrome 155 and WebKit 26.4)
  const CIRC_K = { srgb: '.34', 'display-p3': '.39', rec2020: '.5', 'a98-rgb': '.42', 'prophoto-rgb': '4' };
  const capLabDecls = [
    { name: '--gamut--fg-cc', expr: 'calc(min(c, var(--gamut--ck)) * max(0, sign(l * (1 - l))))' },
    { name: '--gamut--fg-lc', expr: 'round(l, 0.000001) var(--gamut--fg-cc)' },
  ];
  const targetBlocks = (sel) => [
    {
      selector: sel,
      decls: [
        { name: '--gamut--glin', expr: 'srgb-linear' },
        { name: '--gamut--ck', expr: CIRC_K.srgb },
      ],
    },
    {
      at: P3_LINEAR_SUPPORTS,
      blocks: [
        { at: '@media (color-gamut: p3)', rules: [{ selector: sel, decls: [{ name: '--gamut--glin', expr: 'display-p3-linear' }, { name: '--gamut-gradient-space', expr: 'display-p3' }, { name: '--gamut--ck', expr: CIRC_K['display-p3'] }] }] },
        { at: '@media (color-gamut: rec2020)', rules: [{ selector: sel, decls: [{ name: '--gamut--glin', expr: 'rec2020' }, { name: '--gamut-gradient-space', expr: 'rec2020' }, { name: '--gamut--ck', expr: CIRC_K.rec2020 }] }] },
        ...['srgb', 'display-p3'].map((g) => ({
          at: `@container style(--gamut-target: ${g})`,
          rules: [{ selector: sel, decls: [{ name: '--gamut--glin', expr: `${g}-linear` }, { name: '--gamut-gradient-space', expr: g }, { name: '--gamut--ck', expr: CIRC_K[g] }] }],
        })),
      ],
    },
    ...['rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => ({
      at: `@container style(--gamut-target: ${g})`,
      rules: [{
        selector: sel,
        decls: [
          { name: '--gamut--glin', expr: g },
          { name: '--gamut-gradient-space', expr: g },
          { name: '--gamut--ck', expr: CIRC_K[g] },
          ...(g === 'prophoto-rgb' && m.prophotoParams ? splitDecls(m.prophotoParams) : []),
          ...(g === 'prophoto-rgb' && !mapTriples && m.prophotoCs ? wkPpDecls : []),
        ],
      }],
    })),
  ];
  const tripleInputDecls = (eased) => ks.map((k) => {
    const at = eased ? `calc(var(${q(k)}) * 100%)` : pct(k);
    const expr = k === 0 || k === STOPS - 1 ? `var(${z(k)}s)`
      : `if(${fgShortHue}: var(${z(k)}s); else: --gamut--gradient-mix(var(--gamut--ga), var(--gamut--gb), ${at}, var(--gamut-gradient-hue, shorter)))`;
    return { name: `${z(k)}in`, expr };
  });
  const groupedBlocks = mapTriples ? [
    { selector: '.fit-gradient', decls: [...stopInTplDecls, ...stopInBaseDecls] },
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
        ...capLabDecls,
        ...(m.helperDecls ?? []).filter((d) => !d.startsWith('--gamut--m-e:')).map((d) => own(d, 0)),
        ...packHelpers.map((d) => own(d, 0)),
        ...ks.map((k) => ({ name: `${z(k)}src`, expr: `oklch(from color-mix(in oklch, oklch(from var(${z(k)}s) l c h / none), var(--gamut--gd)) var(--gamut--fg-lc) calc(h + (2880 * alpha - 1440) * clamp(0, var(${q(k)}), 1)) / none)` })),
        ...wkBaseDecls,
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
  return compileFamilyClass({
    doc: `/* Mapped gradient stops; #9449 (its authors' linear-gradient(in oklch, A, B), whose colors between A and B the
   browser clips). .fit-gradient: In: --gamut-gradient-from, --gamut-gradient-to (colors), --gamut-gradient-hue (shorter, longer, increasing or
   decreasing; default shorter); the target from --gamut-target on an ancestor, as .fit-screen. Out: --gamut-gradient-stops, 9
   colors for linear-gradient(in var(--gamut-gradient-space) to right, var(--gamut-gradient-stops)): the oklch
   interpolation of the two at t = 0, 1/8 ... 1, each mapped as .fit-screen maps; --gamut-gradient-space, the target's RGB
   space. Where a browser lacks the mapping, the 9 colors unmapped.
   --gamut-fit-gradient(<from>, <to>, <hue>?, <gamut>?): the same list from --gamut-fit-screen(), where @function parses,
   by the css method as the class's stops (left out, the method was the ancestor's --gamut-method: an audit,
   2026-10-28, adaptive there gave stops 5.66/255 off the class's).
 */`,
    registers: [
      ...(mapTriples ? ks.map((k) => `${z(k)}in`) : regs).map((name) => ({ name, syntax: '<color>', initial: 'transparent' })),
      ...ks.map((k) => ({ name: q(k), syntax: '<number>', initial: `${k / (STOPS - 1)}` })),
      ...['--gamut--gw', '--gamut--gp'].map((name) => ({ name, syntax: '<color>', initial: 'oklch(none none none / 0.5)' })),
    ],
    rules: [
      { selector: ':root', wrap: FN_SUPPORTS, decls: [{ name: '--gamut--gradient-native-srgb', expr: '1' }, { name: '--gamut--gradient-native-display-p3', expr: '1' }] },
      { selector: ':root', wrap: FIREFOX_SUPPORTS, decls: [{ name: '--gamut--gradient-native-display-p3', expr: '1' }] },
      { selector: '.fit-gradient.gradient-ease', wrap: '@layer gamutant', decls: [
        { name: '--gamut--fg-ae', expr: 'both paused 1s var(--gamut-gradient-ease)' },
        { name: 'animation', expr: `${list((k) => `gamut-q${k} var(--gamut--fg-ae)${k ? ` ${-k / (STOPS - 1)}s` : ''}`)} !important` },
      ] },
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
      {
        at: `@container not (${native})`,
        blocks: [
          {
            selector: '.fit-gradient',
            decls: [
              { name: '--gamut--ga', expr: ends[0] },
              { name: '--gamut--gb', expr: ends[1] },
              { name: '--gamut--fg-sm', expr: 'in oklch, var(--gamut--ga), var(--gamut--gb)' },
              ...ks.map(stopSDecl),
              { name: '--gamut-gradient-space', expr: 'srgb' },
              { name: '--gamut-gradient-stops', expr: list((k) => `var(${z(k)}s)`) },
              ...(mapTriples ? stopHEaseDecls : []),
              ...gdDecls,
            ],
          },
          {
            at: `@supports ${GUARD}`,
            blocks: [
              ...groupedBlocks,
              ...targetBlocks('.fit-gradient'),
            ],
          },
          ...['srgb', 'display-p3'].map((space) => ({
            at: `@container ${spaceIs(space)}`,
            rules: [{
              selector: '.fit-gradient',
              decls: [
                { name: '--gamut--glin', expr: `${space}-linear` },
                { name: '--gamut--ck', expr: '99' },
                { name: '--gamut-gradient-space', expr: space },
              ],
            }],
          })),
        ],
      },
    ],
  });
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
      args: ['--gamut-in <color>', '--gamut--glin', '--gamut--ck <number>'],
      steps: [
        ...splitDecls(m.helperDecls.filter((d) => !d.startsWith('--gamut--m-e:')).join('\n')),
        { name: '--gamut--m-pk', expr: 'round(0.03125 * clamp(0, round(62.5 * alpha - 31.75, 1), 30) + 0.0005 + min(0.03, var(--gamut--m-el) / 20), 0.000001)' },
        { name: '--gamut--m-e0', expr: 'var(--gamut--m-pk) none none / 1' },
        { name: '--gamut--m-u0', expr: 'calc(10 * mod(l, 0.03125) - 0.005) calc(0.016 + 0.032 * round(down, 32 * l)) none / 1' },
        { name: '--gamut--src', expr: 'oklch(from var(--gamut-in) round(l, 0.000001) calc(min(c, var(--gamut--ck)) * max(0, sign(l * (1 - l)))) h / none)' },
        ...splitDecls(m.decls.filter((d) => !d.startsWith('--gamut--e:')).join('\n')),
        { name: '--gamut--e', expr: `oklab(from oklab(from ${m.eTest} var(--gamut--m-e0)) var(--gamut--m-u0))` },
        { name: '--gamut--t2', expr: m.t2Color },
        ...splitDecls(m.prophotoHelperDecls.join('\n')),
        { name: '--gamut--cs', expr: `if(style(--gamut--glin: prophoto-rgb): ${m.prophotoCs}; else: var(--gamut--t2))` },
      ],
      result: m.outVarCs.replaceAll(SEED, 'var(--gamut-in)'),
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
        { name: '--gamut--screen', expr: 'srgb-linear' },
        { name: '--gamut--sck', expr: '.34' },
        { at: '@media (color-gamut: p3)', decls: [{ name: '--gamut--screen', expr: 'display-p3-linear' }, { name: '--gamut--sck', expr: '.39' }] },
        { at: '@media (color-gamut: rec2020)', decls: [{ name: '--gamut--screen', expr: 'rec2020' }, { name: '--gamut--sck', expr: '.5' }] },
        { name: '--gamut--lin', expr: 'if(style(--gamut: srgb): srgb-linear; style(--gamut: display-p3): display-p3-linear; style(--gamut: rec2020): rec2020; style(--gamut: a98-rgb): a98-rgb; style(--gamut: prophoto-rgb): prophoto-rgb; else: var(--gamut--screen))' },
        { name: '--gamut--ck', expr: 'if(style(--gamut: srgb): .34; style(--gamut: display-p3): .39; style(--gamut: rec2020): .5; style(--gamut: a98-rgb): .42; style(--gamut: prophoto-rgb): 4; else: var(--gamut--sck))' },
      ],
      result: mapTriples
        ? mapTriples({ mode: 'function', inputs: ks.map(functionInput), target: 'var(--gamut--lin)' })
        : list((k) => `--gamut--fit-grad-stop(${functionInput(k)}, var(--gamut--lin), var(--gamut--ck))`),
    }),
  ].join('\n');
}
