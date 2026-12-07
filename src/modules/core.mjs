// The core: the sheet's head (its contract, and the issues each part answers), every registration the mappers and
// .palette-step read, and the rules that wire .fit-screen, .screen-edge and .palette-step to their targets and methods
// (coreParts()); then the small parts, .alpha (CSS Color 5's alpha()), .light-dark and .color-equal (CSS Color 4 §12).
import {
  ALPHA_SUPPORTS, COLOR_MIX_3_SUPPORTS, FIREFOX_SUPPORTS, FN_SUPPORTS, GUARD,
  IF_SUPPORTS, IN0, IN0_ONE, NOT_ALPHA_SUPPORTS, NOT_COLOR_MIX_3_SUPPORTS,
  NOT_FIREFOX_SUPPORTS, NOT_IF_SUPPORTS, P3_LINEAR_SUPPORTS, SEED, alphaLin, n9, noneHue, registered, test,
} from './common.mjs';
import { NH1_REG } from './hdr.mjs';
import { A75, ADAPTIVE_TARGETS, CAP_SC, ES_ENC, FF_CAP, HEX_TPLS, RAY_FAR, SEC_DIST, SEC_DIST2_PP, adaptive, adaptiveConstants, cusp, edgeSeeker, hexBody, minde, rayTrace, screenEdge, secRows, secVals } from './mapping.mjs';
import { PALETTE_REL_EXPR, PALETTE_STEP_T_IF, PALETTE_STEP_T_NO_IF, materialPart, paletteRangeRuleNode } from './palette.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, selectIf, splitDecls } from './part-ir.mjs';

// CSS Color 5 §4.10 alpha(): the origin's components, a new alpha. The browser's own where it parses (Chrome, Firefox);
// elsewhere (WebKit) a relative color in sRGB, the same color and alpha as color(srgb), its missing components 0. It reads
// the color as oklch(from … l c h) first: WebKit converts an OkLCh color with a `none` hue as grey (QUIRKS.md Q3), and
// the hop turns that hue into 0 within OkLCh (an lch() one stays grey: the hop is itself a conversion)
export function alphaPart() {
  const a = 'var(--gamut-alpha-value, alpha)';
  const keepAlpha = 'color(from color-mix(in srgb, color(from var(--gamut--nh1-out) srgb r g b / none), color(from var(--gamut-in) srgb none none none / calc(0.5 + alpha / 2))) srgb r g b / calc(2 * alpha - 1))';
  return compilePartClass({
    name: 'alpha',
    doc: `/* CSS Color 5's alpha(): a color with only its alpha changed; #13994 and
   #13992 (its serialization). .alpha: In: --gamut-in; --gamut-alpha-value, an <alpha-value>, none, or a calc() of the
   keyword alpha (the origin's alpha), default the origin's alpha. Out: --gamut-out. Where alpha() parses, the browser's
   own; elsewhere a relative color in sRGB: the same color and alpha, as color(srgb), its missing components 0 (with
   noneHue() so both oklch() and lch() none hues resolve as 0 in WebKit, QUIRKS.md Q3). */`,
    registers: [NH1_REG],
    steps: [
      { name: '--gamut--nh1-in', expr: 'var(--gamut-in)', when: 'not-alpha' },
      { name: '--gamut-out', expr: `color(from ${keepAlpha} srgb r g b / ${a})`, when: 'not-alpha' },
      { name: '--gamut-out', expr: `alpha(from var(--gamut-in) / ${a})`, when: 'alpha' },
    ],
    skipOutDecl: true,
  });
}

// #13836: light-dark() in a registered or inherited color resolves on the element that sets it, so a token set on the
// root keeps the root's scheme under a subtree with its own color-scheme. .light-dark keeps the token as its two
// colors (each a registered, inherited <color>: typed, animatable) and picks one with the engine's own light-dark() on
// the element that has the class: the scheme there, as light-dark() written on that element gives it (all three
// engines, test/small-parts-check.mjs). No function: --gamut-light-dark(a, b) would be light-dark(a, b) itself.
function lightDarkPart() {
  return compilePartClass({
    name: 'light-dark',
    doc: `/* #13836: a token that follows the color-scheme where it is used. .light-dark: In: --gamut-light and --gamut-dark,
   registered inherited colors (initial transparent), set where the token is defined. Out: --gamut-out, light-dark() of
   the two on this element, in its own used color scheme; its children inherit that color as it is. */`,
    publicRegisters: [
      { name: '--gamut-light', syntax: '<color>', inherits: true, initial: 'transparent' },
      { name: '--gamut-dark', syntax: '<color>', inherits: true, initial: 'transparent' },
    ],
    outExpr: 'light-dark(var(--gamut-light), var(--gamut-dark))',
  });
}

// #13157, resolved (CSS Color 4 §12): two colors in one space compare component by component, `none` only equal to
// `none`; in two spaces a `none` makes them differ; else both in OkLab within 0.00001. CSS reads no color's space and no
// `none` directly, so each color is mixed at 0% with a probe color in oklab, srgb, hsl and hwb: a missing component the
// space has an analogous one for takes the probe's (7, far off any color), a present one stays. Each pair of probed
// colors is then compared in OkLab, their difference halved by a color-mix() with the second negated, into a flag
// color oklab(1 0 0) or oklab(0 0 0). The flags meet in a style()
// query on the children, and in Chrome in if() on the element. What it can't see: a `none` hue at zero chroma (it
// changes no channel), and the space of two colors with the same `none`s (README, SPEC).
const EQ_PROBES = [['srgb', 'color(srgb 7 9 8)'], ['hsl', 'hsl(77 77 77)'], ['hwb', 'hwb(143 31 18)']];
// Firefox does not carry missing RGB/XYZ components across different color() spaces (QUIRKS.md Q37) nor missing
// analogous Lab/LCH sets (Q38); probing all 8 color() spaces + hsl + hwb in one flat 10-arg color-mix() inside
// @supports (color: color-mix(in srgb, red 50%, blue 50%, green 0%)) catches every missing component in its own space
// while keeping Chrome and WebKit at zero extra work.
const FF_EQ_PROBES = [
  ['srgb', 'color(srgb 7 9 8)'], ['display-p3', 'color(display-p3 7 9 8)'], ['srgb-linear', 'color(srgb-linear 7 9 8)'],
  ['rec2020', 'color(rec2020 7 9 8)'], ['a98-rgb', 'color(a98-rgb 7 9 8)'], ['prophoto-rgb', 'color(prophoto-rgb 7 9 8)'],
  ['xyz-d65', 'color(xyz-d65 7 9 8)'], ['xyz-d50', 'color(xyz-d50 7 9 8)'],
  ['hsl', 'hsl(77 77 77)'], ['hwb', 'hwb(143 31 18)'],
];
const COLOR_FN_SPACES = new Set(['srgb', 'display-p3', 'srgb-linear', 'rec2020', 'a98-rgb', 'prophoto-rgb', 'xyz-d65', 'xyz-d50']);
const andFlags = (fs) => {
  let cur = fs;
  while (cur.length > 1) {
    const next = [];
    for (let i = 0; i < cur.length; i += 2) {
      next.push(i + 1 < cur.length ? `color-mix(in oklab, ${cur[i]}, ${cur[i + 1]})` : cur[i]);
    }
    cur = next;
  }
  return cur[0];
};
function equalSpec() {
  const Q = (s) => (COLOR_FN_SPACES.has(s) ? `color(${s} var(--gamut--eq-q))` : `${s}(var(--gamut--eq-q))`);
  const fills = [
    (x, s, p) => `color-mix(in ${s}, color-mix(in ${s}, var(${x}), ${Q(s)}), ${p} 0%)`,
    (x, s, p) => `color-mix(in ${s}, var(${x}), ${Q(s)}, ${p} 0%)`,
  ];
  const P = 'oklab(0.931 7 7 / 0.314)';
  const eqQ = 'none none none / 0.314';
  const eqN = 'calc(1 - l) calc(-1 * a) calc(-1 * b) / 1';
  const diffLab = (ka, kb) => `color-mix(in oklab, oklab(from var(--gamut--eq-${ka}) l a b / 1), oklab(from var(--gamut--eq-${kb}) var(--gamut--eq-n)))`;
  const chL = `oklab(from ${diffLab('oa', 'ob')} calc(4 * max(abs(l - 0.5), abs(a), abs(b))) 0 0 / 1)`;
  const chA = `oklab(from ${diffLab('pa', 'pb')} 0 calc(0.04 * max(abs(l - 0.5), abs(a), abs(b))) 0 / 1)`;
  const chB = `oklab(from color-mix(in oklab, oklab(from color-mix(in oklab, oklab(from var(--gamut--eq-oa) 0.5 calc(2 * alpha) 0 / 1), oklab(from var(--gamut--eq-ob) 0.5 calc(-2 * alpha) 0 / 1)) 0 calc(2 * abs(a)) 0 / 1), oklab(from color-mix(in oklab, oklab(from var(--gamut--eq-a) 0.5 alpha 0 / 1), oklab(from var(--gamut--eq-b) 0.5 calc(-1 * alpha) 0 / 1)) 0 0 calc(2 * abs(a)) / 1)) 0 0 calc(2 * max(a, b)) / 1)`;
  const eqExpr = `oklab(from color-mix(in oklab, color-mix(in oklab, ${chL}, ${chA}), ${chB}) calc(clamp(0, sign(0.000005 - max(l, a, b)) + 1, 1)) 0 0 / 1)`;
  const fillStepsOf = (fill, ff = false) => [
    { name: '--gamut--eq-oa', expr: fill('--gamut--eq-a', 'oklab', P) },
    { name: '--gamut--eq-ob', expr: fill('--gamut--eq-b', 'oklab', P) },
    { name: '--gamut--eq-pa', expr: ff ? `color-mix(in oklab, ${FF_EQ_PROBES.map(([s, p]) => fill('--gamut--eq-a', s, p)).join(', ')})` : andFlags(EQ_PROBES.map(([s, p]) => fill('--gamut--eq-a', s, p))) },
    { name: '--gamut--eq-pb', expr: ff ? `color-mix(in oklab, ${FF_EQ_PROBES.map(([s, p]) => fill('--gamut--eq-b', s, p)).join(', ')})` : andFlags(EQ_PROBES.map(([s, p]) => fill('--gamut--eq-b', s, p))) },
  ];
  const fills0 = fillStepsOf(fills[0], false), fills3 = fillStepsOf(fills[1], true);
  return { fills0, fills3, eqExpr, eqQ, eqN, all: 'style(--gamut--eq0: oklab(1 0 0))' };
}

export function equalPart() {
  const { fills0, fills3, eqExpr, eqQ, eqN, all } = equalSpec();
  return compilePartClass({
    name: 'color-equal',
    doc: `/* #13157: whether two colors are the same color (CSS Color 4 §12). .color-equal: In: --gamut-equal-a and
   --gamut-equal-b. Out: --gamut-equal, 1 or 0, on the element's children (and on the element itself where if() parses). */`,
    publicRegisters: [{ name: '--gamut-equal', syntax: '<number>', inherits: true, initial: '0' }],
    registers: [{ name: '--gamut--eq0', syntax: '<color>', initial: 'transparent', pin: true }],
    outProp: '--gamut-equal',
    steps: [
      { name: '--gamut--eq-a', expr: 'var(--gamut-equal-a)' },
      { name: '--gamut--eq-b', expr: 'var(--gamut-equal-b)' },
      { name: '--gamut--eq-q', expr: eqQ },
      { name: '--gamut--eq-n', expr: eqN },
      { name: '--gamut--eq0', expr: eqExpr },
      ...fills0.map((s) => ({ ...s, when: 'not-color-mix-3' })),
      ...fills3.map((s) => ({ ...s, when: 'color-mix-3' })),
    ],
    outExpr: `if(${all}: 1; else: 0)`,
    modifiers: [{ selector: '.color-equal > :not(.color-equal)', decls: [{ name: '--gamut-equal', expr: '0' }] }],
    containers: [{ selector: '.color-equal > :not(.color-equal)', cond: all, steps: [{ name: '--gamut-equal', expr: '1' }] }],
  });
}

export function coreSmallDirectFunctions(pool) {
  const { fills0, eqExpr, eqQ, eqN, all } = equalSpec();
  return new Map([
    ['alpha', compilePartFunction({
      name: 'alpha',
      fallback: 'var(--gamut-in)',
      args: ['--gamut-in', '--gamut-alpha-value none'],
      outExpr: 'alpha(from var(--gamut-in) / var(--gamut-alpha-value, alpha))',
    }, pool)],
    ['color-equal', compilePartFunction({
      name: 'color-equal',
      returnType: '<number>',
      fallback: '0',
      args: ['--gamut-equal-a', '--gamut-equal-b'],
      registers: [{ name: '--gamut--eq0', syntax: '<color>', initial: 'transparent' }],
      steps: [
        { name: '--gamut--eq-a', expr: 'var(--gamut-equal-a)' },
        { name: '--gamut--eq-b', expr: 'var(--gamut-equal-b)' },
        { name: '--gamut--eq-q', expr: eqQ },
        { name: '--gamut--eq-n', expr: eqN },
        ...fills0,
        { name: '--gamut--eq0', expr: eqExpr },
      ],
      outExpr: `if(${all}: 1; else: 0)`,
    }, pool)],
    ['screen-edge', screenEdgeDirectFunction(pool)],
  ]);
}

function screenEdgeDirectFunction(pool) {
  const se = screenEdge();
  const sv = Object.fromEntries(OTHER.map((g) => [g, secVals(g, { compact: true })]));
  const targetEff = selectIf('--gamut', [
    ['srgb', 'srgb'],
    ['display-p3', 'display-p3'],
    ['rec2020', 'rec2020'],
    ['a98-rgb', 'a98-rgb'],
    ['prophoto-rgb', 'prophoto-rgb'],
    ['screen', 'var(--gamut--screen)'],
  ], 'screen');
  return compilePartFunction({
    name: 'screen-edge',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-rel', '--gamut: var(--gamut-target, screen)'],
    registers: [
      { name: '--gamut--in0', syntax: '<color>', initial: 'black' },
      { name: '--gamut--se', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--k', syntax: '<number>', initial: '0' },
      { name: '--gamut--p', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--se-q', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      { name: '--gamut-l', expr: 'initial' },
      { name: '--gamut-c', expr: 'initial' },
      { name: '--gamut-h', expr: 'initial' },
      { name: '--gamut--screen', expr: 'srgb' },
      { name: '--gamut--eff', expr: targetEff },
      { name: '--gamut--lin', expr: 'if(style(--gamut--eff: display-p3): display-p3-linear; else: srgb-linear)' },
      { name: '--gamut--clip', expr: selectIf('--gamut--eff', [['rec2020', 'rec2020'], ['a98-rgb', 'a98-rgb'], ['prophoto-rgb', 'prophoto-rgb'], ['default', 'initial']], 'default') },
      ...['r', 'g', 'b'].map((x) => ({
        name: `--gamut--sec-${x}`,
        expr: selectIf('--gamut--eff', [['rec2020', sv.rec2020[x]], ['a98-rgb', sv['a98-rgb'][x]], ['prophoto-rgb', sv['prophoto-rgb'][x]], ['default', 'initial']], 'default'),
      })),
      { name: '--gamut--dist', expr: SEC_DIST },
      { name: '--gamut--dist2', expr: `if(style(--gamut--eff: prophoto-rgb): ${SEC_DIST2_PP}; else: initial)` },
      { name: '--gamut--tol', expr: 'if(style(--gamut--eff: prophoto-rgb): 0.005; else: initial)' },
      { name: '--gamut--sw', expr: 'if(style(--gamut--eff: prophoto-rgb): 3; else: initial)' },
      { name: '--gamut--in0', expr: IN0_ONE },
      ...splitDecls(se.src.slice(1).join(' ')),
      { name: '--gamut--p', expr: se.p },
      { name: '--gamut--se-q', expr: se.q },
      { name: '--gamut--se-c', expr: se.q2 },
    ],
    outExpr: se.out,
    media: [
      { cond: '(color-gamut: p3)', steps: [{ name: '--gamut--screen', expr: 'display-p3' }] },
      { cond: '(color-gamut: rec2020)', steps: [{ name: '--gamut--screen', expr: 'rec2020' }] },
    ],
  }, pool);
}

// The core: the sheet's head (its contract and the issues each part answers), every registration the mappers and
// .palette-step read, and the rules that wire .fit-screen, .screen-edge and .palette-step to their targets and methods;
// then .alpha, .light-dark and .color-equal. sheets() in build.mjs folds it as one chunk.
// The seed's text, 73 characters, is written once on .fit-screen, .screen-edge and .palette-step as --gamut--sd, and their
// rules read var(--gamut--sd): unregistered, so it is substituted as the text it stands for. Functions, keyframes and
// the palette's list (:has(> .palette-step), not a part) keep the text: a function's seed is its own argument.
function aliasSeed(css) {
  let out = '', i = 0; const stack = [];
  // (.current's own rules too: its probe of the input must read the input, not a seed another part's rule has swapped)
  const plain = () => !stack.some((p) => /@function|@keyframes|:has\(|:where\(\.current\)/.test(p));
  for (let run = 0; i <= css.length; i++) {
    const ch = css[i];
    if (ch === '{' || ch === '}' || i === css.length) {
      const text = css.slice(run, i);
      // the prelude of the block about to open is the text since the last ; { or }
      const prelude = ch === '{' ? text.slice(Math.max(text.lastIndexOf(';'), text.lastIndexOf('}'), text.lastIndexOf('/')) + 1) : '';
      const decls = ch === '{' ? text.slice(0, text.length - prelude.length) : text;
      out += (plain() ? decls.replaceAll(SEED, 'var(--gamut--sd)').replace('--gamut--sd: var(--gamut--sd);', `--gamut--sd: ${SEED};`).replaceAll('--gamut--res: var(--gamut--sd);', `--gamut--res: ${SEED};`) : decls) + prelude + (ch ?? '');
      if (ch === '{') stack.push(prelude); else if (ch === '}') stack.pop();
      run = i + 1;
    }
  }
  return out;
}
const declStep = (d, rem = (x) => x) => {
  const [{ name, expr }] = splitDecls(d);
  return { name: rem(name), expr: rem(expr) };
};
const resetDecls = (names) => names.map((name) => ({ name, expr: 'initial' }));
const cubeExpr = (src) => `oklab(from color(from ${src} var(--gamut--lin) r g b / calc(0.5 + min(r, g, b, 1 - max(r, g, b)) + 0.000001)) calc(clamp(0, sign(alpha - 0.5) + 1, 1)) 0 0 / 1)`;
const fastClip = `color(from ${SEED} var(--gamut--lin) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha)`;
const fsSrcDirect = (s = SEED) => `oklab(from oklab(from ${s} l a b / calc(var(--gamut--cap-sc) * max(0, sign(l * (1 - l))))) round(l, 0.000001) calc(a * alpha) calc(b * alpha) / none)`;
const fsSrcWebkit = (s = SEED) => `oklab(from oklab(from color-mix(in oklab, oklab(from oklch(from ${s} l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from ${s} l min(c, 400) calc(h)) l a b / 0.000001)) l a b / calc(var(--gamut--cap-sc) * max(0, sign(round(l, 0.000001) * (1 - round(l, 0.000001)))))) round(l, 0.000001) calc(a * alpha) calc(b * alpha) / none)`;
const jndExpr = (src) => `oklab(from color-mix(in oklab, color(from ${src} var(--gamut--lin) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1), oklab(from ${src} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)) calc(clamp(0, sign(0.01 - hypot(l - 0.5, a, b)), 1)) 0 0 / 1)`;
const jndClip = `color(from oklab(from ${SEED} l calc(a * max(0, sign(l * (1 - l)))) calc(b * max(0, sign(l * (1 - l)))) / alpha) var(--gamut--lin) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha)`;
const fnSrcStep = (x) => ({ ...declStep(x.src.replace('var(--gamut--in0)', IN0_ONE)), color: true });

const OTHER = ['rec2020', 'a98-rgb', 'prophoto-rgb'];
const KC_LIN = { 'display-p3': 'display-p3-linear', rec2020: 'rec2020', 'a98-rgb': 'a98-rgb', 'prophoto-rgb': 'prophoto-rgb' };
const KNOT_LIN = { rec2020: 'rec2020', 'a98-rgb': 'a98-rgb', 'prophoto-rgb': 'prophoto-rgb' };
const SEC_RESET = ['--gamut--sec-r', '--gamut--sec-g', '--gamut--sec-b'];
const WIDE_METHOD_RESET = ['--gamut--ad-w3', '--gamut--ad-pf', '--gamut--rk', '--gamut--es-b', '--gamut--es-sf'];
const OC_IDX = [1, 2, 4, 5, 7, 8];

function buildFitSlotMaps(k, es, rt) {
  const fsAlias = (map) => (s) => s.replace(/--gamut--[a-z0-9-]+/g, (n) => map.get(n) ?? n);
  const fsSlot = (i) => `--gamut--fs${i}`;
  const mMap = new Map([['--gamut--n', fsSlot(0)], ['--gamut--e', fsSlot(1)], ['--gamut--b1', fsSlot(2)], ['--gamut--f5', fsSlot(1)], ['--gamut--f7', fsSlot(1)], ['--gamut--f8', fsSlot(1)]]);
  const kMap = new Map(k.regs.map((n, i) => [n, fsSlot(i)]));
  const cuspCount = k.regs.filter((n) => es.regs.includes(n)).length;
  const esMap = new Map([...kMap, ...es.regs.filter((n) => !kMap.has(n)).map((n, i) => [n, fsSlot(cuspCount + i)])]);
  const rtMap = new Map(rt.regs.map((n, i) => [n, fsSlot(i)]));
  const fsCount = Math.max(3, k.regs.length, es.regs.length, rt.regs.length);
  return {
    fsRegs: Array.from({ length: fsCount }, (_, i) => fsSlot(i)),
    remM: fsAlias(mMap), remK: fsAlias(kMap), remES: fsAlias(esMap), remRT: fsAlias(rtMap),
  };
}

const SHARED_CURRENT_REGISTERS = [
  { name: '--gamut--res', syntax: '<color>', initial: 'transparent' },
  { name: '--gamut--cc', syntax: '<color>', initial: 'transparent' },
];
const SHARED_CURRENT_KEYFRAMES = {
  keyframes: 'gamut-current-in',
  stops: {
    from: [{ name: '--gamut--res', expr: SEED }, { name: '--gamut--cc', expr: 'currentcolor' }],
    to: [{ name: '--gamut--res', expr: 'oklch(0 0 0)' }, { name: '--gamut--cc', expr: 'currentcolor' }],
  },
};
export const SHARED_CURRENT_CSS = compileFamilyClass({
  registers: SHARED_CURRENT_REGISTERS,
  blocks: [SHARED_CURRENT_KEYFRAMES],
});

// #10038 (a property to limit to a specific color gamut, open) and #11946 / CSS Color 4 §14 RGB destinations.
// The target gamut: the screen's, or --gamut-target on an ancestor (without display-p3-linear it stays sRGB).
// Unified target dispatch: all method-specific target parameters (knots, adaptive wide tail, ray-trace far point,
// edge-seeker 75% grey / step-2, a98-rgb sqrt hexagon & exit) are set as unregistered properties directly inside each
// target block (zero method x target cross-product @container blocks).
function emitTargetOverrides({ m, k, ocDecls, knotDecls, adHxA98, esHxA98, remM, remK, remES }) {
  const adWideParams = [
    { name: '--gamut--ad-w3', expr: 'var(--gamut--ad-p3-t)' },
    { name: '--gamut--ad-pf', expr: remK('var(--gamut--ad-p3)') },
  ];
  const esRecParams = [
    { name: '--gamut--es-b', expr: `${1 - ES_ENC.rec2020.a}` },
    { name: '--gamut--es-sf', expr: 'var(--gamut--es-s2)' },
  ];
  const rec2020Rules = [
    {
      selector: '.screen-edge, .fit-screen',
      decls: [{ name: '--gamut--rlin', expr: 'srgb-linear' }, { name: '--gamut--lin', expr: 'rec2020' }, ...splitDecls(secRows('rec2020', { withDist: false, compact: true }))],
    },
    {
      selector: '.fit-screen',
      decls: [
        { name: '--gamut--cap', expr: `${FF_CAP.rec2020}` },
        ...ocDecls('rec2020'),
        ...knotDecls('rec2020'),
        ...adWideParams,
        { name: '--gamut--rk', expr: `${RAY_FAR}` },
        ...esRecParams,
      ],
    },
  ];
  return [
    {
      at: P3_LINEAR_SUPPORTS,
      blocks: [
        {
          at: '@media (color-gamut: p3)',
          rules: [
            { selector: '.fit-screen, .screen-edge', decls: [{ name: '--gamut--rlin', expr: 'display-p3-linear' }, { name: '--gamut--lin', expr: 'display-p3-linear' }] },
            { selector: '.fit-screen', decls: [{ name: '--gamut--cap', expr: `${FF_CAP['display-p3']}` }, ...ocDecls('display-p3')] },
          ],
        },
        {
          at: '@media (color-gamut: rec2020)',
          rules: rec2020Rules,
        },
        {
          at: '@container style(--gamut-target: srgb)',
          rules: [
            { selector: '.fit-screen, .screen-edge', decls: [{ name: '--gamut--rlin', expr: 'srgb-linear' }, { name: '--gamut--lin', expr: 'srgb-linear' }, ...resetDecls(SEC_RESET)] },
            { selector: '.fit-screen', decls: [{ name: '--gamut--cap', expr: 'initial' }, ...ocDecls('srgb'), ...resetDecls(WIDE_METHOD_RESET), ...knotDecls('srgb')] },
          ],
        },
        {
          at: '@container style(--gamut-target: display-p3)',
          rules: [
            { selector: '.fit-screen, .screen-edge', decls: [{ name: '--gamut--rlin', expr: 'display-p3-linear' }, { name: '--gamut--lin', expr: 'display-p3-linear' }, ...resetDecls(SEC_RESET)] },
            { selector: '.fit-screen', decls: [{ name: '--gamut--cap', expr: `${FF_CAP['display-p3']}` }, ...ocDecls('display-p3'), ...knotDecls('srgb'), ...resetDecls(WIDE_METHOD_RESET)] },
          ],
        },
      ],
    },
    ...OTHER.map((g) => ({
      at: `@container style(--gamut-target: ${g})`,
      rules: g === 'rec2020'
        ? rec2020Rules
        : [
            {
              selector: '.screen-edge, .fit-screen',
              decls: [{ name: '--gamut--rlin', expr: 'srgb-linear' }, { name: '--gamut--lin', expr: g }, ...splitDecls(secRows(g, { withDist: false, compact: true }))],
            },
            ...(g === 'prophoto-rgb'
              ? [{
                  selector: '.screen-edge',
                  decls: [
                    { name: '--gamut--dist2', expr: SEC_DIST2_PP },
                    { name: '--gamut--tol', expr: '0.005' },
                    { name: '--gamut--sw', expr: '3' },
                  ],
                }]
              : []),
            {
              selector: '.fit-screen',
              decls: [
                { name: '--gamut--cap', expr: `${FF_CAP[g]}` },
                ...ocDecls(g),
                ...knotDecls(g),
                ...adWideParams,
                { name: '--gamut--rk', expr: `${RAY_FAR}` },
                ...(g === 'a98-rgb'
                  ? [
                      { name: '--gamut--ad-hx', expr: adHxA98 },
                      { name: '--gamut--ad-lpf', expr: remK(k.a98Lp) },
                      { name: '--gamut--ad-ex', expr: remK(k.a98Exit) },
                      { name: '--gamut--es-hx', expr: esHxA98 },
                      ...resetDecls(['--gamut--es-sf']),
                    ]
                  : [
                      ...(m.prophotoParams ? splitDecls(m.prophotoParams) : []),
                      ...(m.prophotoCs && !m.prophotoOut ? [{ name: '--gamut--cs', expr: remM(m.prophotoCs) }] : []),
                      ...(m.prophotoT2 && !m.prophotoOut ? [{ name: '--gamut--t2', expr: remM(m.prophotoT2) }] : []),
                      ...(m.prophotoHelperDecls ? splitDecls(m.prophotoHelperDecls.join(' ')) : []),
                      ...(m.prophotoDecls ? splitDecls(m.prophotoDecls.map(remM).join(' ')) : []),
                      ...resetDecls(['--gamut--es-sf']),
                    ]),
              ],
            },
          ],
    })),
  ];
}

function emitFitScreenFunctions({ m, k, kc, rt, es, sv, adHx0, adHxA98, esHx0, esHxA98, remM, remK, remES, remRT, evC0 }) {
  const helperWithParams = (fnName, args, paramEntries, result) => compileHelperFunction({
    fnName,
    args,
    registers: paramEntries.filter((e) => e.color).map(({ name }) => ({ name, syntax: '<color>', initial: 'transparent' })),
    steps: paramEntries.map(({ name, expr }) => ({ name, expr })),
    result,
    returnType: '<color>',
    paramSteps: true,
  });
  const adNarrowCond = 'style(--gamut--lin: srgb-linear) or style(--gamut--lin: display-p3-linear)';
  const cuspKnotSteps = ['s', 'h0'].map((x) => ({
    name: remK(`--gamut--ad-${x}`),
    expr: remK(`if(${Object.entries(KNOT_LIN).map(([g, l]) => `style(--gamut--lin: ${l}): ${kc[g][x]};`).join(' ')} else: ${kc.srgb[x]})`),
  }));
  const kRegSet = new Set(k.regs), esRegSet = new Set(es.regs), rtRegSet = new Set(rt.regs);
  const adS2Fn = helperWithParams(
    '--gamut--ad-s2-fn',
    ['--gamut--src', remK('--gamut--ad-t'), '--gamut--lin', '--gamut--ad-hx'],
    [
      ...splitDecls(HEX_TPLS.join(' ')),
      ...cuspKnotSteps,
      { ...declStep(k.decls[1], remK), color: true },
      { ...declStep(k.decls[2], remK), color: true },
    ],
    declStep(k.decls[3], remK).expr,
  );
  const ktSteps = OC_IDX.map((i) => ({
    name: remK(`--gamut--oc${i}`),
    expr: remK(`if(${Object.entries(KC_LIN).map(([g, l]) => `style(--gamut--lin: ${l}): ${+kc[g][`m${i}`].toPrecision(['display-p3', 'rec2020', 'a98-rgb'].includes(g) ? 4 : 5)};`).join(' ')} else: ${+kc.srgb[`m${i}`].toPrecision(5)})`),
  }));
  const mpDecls = m.prophotoDecls ? (m.prophotoFnDecls ?? m.prophotoDecls) : null;
  const foldPP = Boolean(mpDecls && m.prophotoParams && !m.prophotoT2 && m.decls.length === mpDecls.length && (m.decls.length === 3 || m.decls.length === 4));
  const ppParamSteps = foldPP
    ? splitDecls(m.prophotoParams).map(({ name, expr }) => ({ name, expr: `if(style(--gamut--lin: prophoto-rgb): ${expr}; else: initial)` }))
    : [];
  const cssStepDecls = foldPP
    ? m.decls.map((d, idx) => {
        if (d === mpDecls[idx]) return d;
        const base = declStep(d);
        const pp = declStep(mpDecls[idx]);
        return `${base.name}: if(style(--gamut--lin: prophoto-rgb): ${pp.expr}; else: ${base.expr});`;
      })
    : m.decls;
  const stripP = (s) => (foldPP ? s : s.replace(/var\(--gamut--m(?:iu|w2|uo|de),\s*([^)]+)\)/g, '$1'));
  const fnHelpers = (m.helperDecls ?? []).map((d) => stripP(d));
  const upDecl = fnHelpers.find((d) => d.startsWith('--gamut--m-up:'));
  const upVal = upDecl ? declStep(upDecl).expr : null;
  const inlineUp = (s) => (upVal ? s.replaceAll('var(--gamut--m-up)', upVal) : s);
  const cssRunSteps = [
    { name: '--gamut--cap-sc', expr: `if(style(--gamut--cap: 0): min(1, if(style(--gamut--lin: prophoto-rgb): ${FF_CAP['prophoto-rgb']}; style(--gamut--lin: rec2020): ${FF_CAP.rec2020}; style(--gamut--lin: display-p3-linear): ${FF_CAP['display-p3']}; style(--gamut--lin: a98-rgb): ${FF_CAP['a98-rgb']}; else: ${FF_CAP.srgb}) / max(0.000001, hypot(a, b))); else: var(--gamut--cap))` },
    ...ppParamSteps,
    ...fnHelpers.filter((d) => !d.startsWith('--gamut--m-up:')).map((d) => declStep(d)),
    { name: '--gamut--src', expr: fsSrcDirect(), color: true },
    ...cssStepDecls.map((d) => {
      const s = declStep(d);
      return { name: remM(s.name), expr: inlineUp(stripP(remM(s.expr))), color: s.name !== '--gamut--m0' };
    }),
  ];
  const adRunSteps = [
    { name: '--gamut--cl', expr: 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' },
    { name: '--gamut--src', expr: `oklch(from ${IN0_ONE} l c h / none)`, color: true },
    { name: '--gamut--ad-hx', expr: `if(style(--gamut--lin: a98-rgb): ${adHxA98}; else: ${adHx0})` },
    ...splitDecls(HEX_TPLS.join(' ')),
    ...ktSteps,
    ...k.helperDecls.map((d) => declStep(d, remK)),
    { ...declStep(k.decls[0], remK), color: kRegSet.has(declStep(k.decls[0]).name) },
    { name: remK('--gamut--ad-s2'), expr: remK('--gamut--ad-s2-fn(var(--gamut--src), var(--gamut--ad-t), var(--gamut--lin), var(--gamut--ad-hx))'), color: true },
    ...k.decls.slice(4).map((d) => ({ ...declStep(d, remK), color: kRegSet.has(declStep(d).name) })),
    { name: remK('--gamut--ad-p2'), expr: remK(`if(${adNarrowCond}: var(--gamut--ad-p1); else: ${k.p2Expr})`) },
    { name: remK('--gamut--ad-pf'), expr: remK(`if(${adNarrowCond}: var(--gamut--ad-p1); else: ${k.p3Expr})`), color: true },
    { name: remK('--gamut--ad-lpf'), expr: remK(`if(style(--gamut--lin: a98-rgb): ${k.a98Lp}; else: initial)`) },
    { name: remK('--gamut--ad-ex'), expr: remK(`if(style(--gamut--lin: a98-rgb): ${k.a98Exit}; else: initial)`) },
  ];
  const rtRunSteps = [
    { name: '--gamut--cl', expr: 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' },
    { name: '--gamut--rlin', expr: `if(${OTHER.map((g) => `style(--gamut--lin: ${g})`).join(' or ')}: srgb-linear; else: var(--gamut--lin))` },
    ...['r', 'g', 'b'].map((x) => ({
      name: `--gamut--sec-${x}`,
      expr: `if(${OTHER.map((g) => `style(--gamut--lin: ${g}): ${sv[g][x]};`).join(' ')} else: ${x})`,
    })),
    { name: '--gamut--dist', expr: SEC_DIST },
    { name: '--gamut--rk', expr: `if(${OTHER.map((g) => `style(--gamut--lin: ${g})`).join(' or ')}: ${RAY_FAR}; else: 2)` },
    fnSrcStep(rt),
    ...(rt.helperDecls ?? []).map((d) => declStep(d, remRT)),
    ...(rt.fnDecls ?? rt.decls).map((d) => ({ ...declStep(d, remRT), color: rtRegSet.has(declStep(d).name) })),
  ];
  const esRunSteps = [
    { name: '--gamut--cl', expr: 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' },
    fnSrcStep(es),
    { name: '--gamut--rlin', expr: 'if(style(--gamut--lin: rec2020) or style(--gamut--lin: a98-rgb): srgb-linear; else: var(--gamut--lin))' },
    ...['r', 'g', 'b'].map((x) => ({
      name: `--gamut--sec-${x}`,
      expr: `if(${['rec2020', 'a98-rgb'].map((g) => `style(--gamut--lin: ${g}): ${sv[g][x]};`).join(' ')} else: ${x})`,
    })),
    { name: '--gamut--dist', expr: SEC_DIST },
    { name: '--gamut--es-b', expr: `if(style(--gamut--lin: rec2020): ${1 - ES_ENC.rec2020.a}; else: ${n9(1 - A75)})` },
    ...splitDecls(HEX_TPLS.join(' ')),
    { name: '--gamut--ad-hx', expr: `if(style(--gamut--lin: a98-rgb): ${adHxA98}; else: ${adHx0})` },
    { name: '--gamut--es-hx', expr: `if(style(--gamut--lin: a98-rgb): ${esHxA98}; else: ${esHx0})` },
    { ...declStep(es.decls[0], remES), color: esRegSet.has(declStep(es.decls[0]).name) },
    { name: remES('--gamut--ad-s2'), expr: remES('--gamut--ad-s2-fn(var(--gamut--src), var(--gamut--ad-t), var(--gamut--lin), var(--gamut--ad-hx))'), color: true },
    { ...declStep(es.decls[4], remES), color: esRegSet.has(declStep(es.decls[4]).name) },
    { ...declStep(es.decls[5], remES), color: true },
    { name: remES('--gamut--es-sf'), expr: remES(`if(style(--gamut--lin: rec2020): ${es.s2Expr}; else: var(--gamut--es-s1))`), color: true },
    ...es.decls.slice(6).map((d) => ({ ...declStep(d, remES), color: esRegSet.has(declStep(d).name) })),
  ];
  const ppLegacyRun = !(m.unified && m.ffE) && mpDecls && !foldPP
    ? helperWithParams(
        '--gamut--fit-css-pp-run',
        ['--gamut-in', '--gamut--lin'],
        [
          { name: '--gamut--cap-sc', expr: `${CAP_SC['prophoto-rgb']}` },
          ...(m.prophotoParams ? splitDecls(m.prophotoParams) : []),
          ...[...(m.helperDecls ?? []).slice(0, 4), ...(m.prophotoHelperDecls ?? [])].map((d) => declStep(d)),
          { name: '--gamut--src', expr: fsSrcDirect(), color: true },
          ...mpDecls.map((d) => ({ ...declStep(d, remM), color: true })),
        ],
        remM(m.prophotoFnOut ?? (m.prophotoT2 ? m.outNoIn.replace(m.t2Color, m.prophotoT2) : m.outNoIn)),
      )
    : '';
  return [
    compileHelperFunction({
      fnName: '--gamut--step-cube',
      args: ['--gamut-in', '--gamut--lin'],
      result: cubeExpr(SEED),
      returnType: '<color>',
    }),
    ...(m.unified && m.ffE
      ? [compileHelperFunction({
          fnName: '--gamut--fit-css',
          args: ['--gamut-in', '--gamut--lin'],
          steps: [
            { name: '--gamut--cap-sc', expr: `if(style(--gamut--lin: prophoto-rgb): ${CAP_SC['prophoto-rgb']}; style(--gamut--lin: rec2020): ${CAP_SC.rec2020}; style(--gamut--lin: display-p3-linear): ${CAP_SC['display-p3']}; style(--gamut--lin: a98-rgb): ${CAP_SC['a98-rgb']}; else: ${CAP_SC.srgb})` },
            { name: '--gamut--src', expr: evC0 ? `${evC0}(${fsSrcDirect()})` : fsSrcDirect() },
            { name: '--gamut--ff-s', expr: 'if(style(--gamut--lin: display-p3-linear): display-p3-linear; else: srgb-linear)' },
            ...['cr', 'cg', 'cb'].map((x) => ({ name: `--gamut--ff-${x}`, expr: `if(${['rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => `style(--gamut--lin: ${g}): ${ffDeltaEObj(g)[x]};`).join(' ')} else: 0)` })),
            ...['d0', 'd1', 'd2'].map((x) => ({ name: `--gamut--ff-${x}`, expr: `if(${[['display-p3', 'display-p3-linear'], ['rec2020', 'rec2020'], ['a98-rgb', 'a98-rgb'], ['prophoto-rgb', 'prophoto-rgb']].map(([g, l]) => `style(--gamut--lin: ${l}): ${ffDeltaEObj(g)[x]};`).join(' ')} else: ${ffDeltaEObj('srgb')[x]})` })),
            { name: '--gamut--ff-e', expr: FF_DELTA_E_EXPR },
            { name: '--gamut--ff-cap', expr: `if(style(--gamut--lin: display-p3-linear): ${FF_CAP['display-p3']}; style(--gamut--lin: rec2020): ${FF_CAP.rec2020}; style(--gamut--lin: a98-rgb): ${FF_CAP['a98-rgb']}; style(--gamut--lin: prophoto-rgb): ${FF_CAP['prophoto-rgb']}; else: ${FF_CAP.srgb})` },
            ...m.decls.slice(0, -1).map((d) => declStep(d, remM)),
            (() => {
              const last = declStep(m.decls.at(-1), remM);
              const wideVal = m.ffWide?.[0] ? declStep(m.ffWide[0], remM).expr : null;
              const midVal = m.ffMid?.[0] ? declStep(m.ffMid[0], remM).expr : null;
              const br = [];
              if (wideVal) br.push(`style(--gamut--lin: prophoto-rgb): ${wideVal}`);
              if (midVal) br.push(`style(--gamut--lin: display-p3-linear) or style(--gamut--lin: rec2020) or style(--gamut--lin: a98-rgb): ${midVal}`);
              return { name: last.name, expr: br.length ? `if(${br.join('; ')}; else: ${last.expr})` : last.expr };
            })(),
          ],
          result: m.outFirefoxWide ? `if(style(--gamut--lin: prophoto-rgb): ${remM(m.outFirefoxWide)}; else: ${remM(m.out)})` : remM(m.out),
          returnType: '<color>',
        })]
      : [
          compileHelperFunction({
            fnName: '--gamut--step-jnd',
            args: ['--gamut-in', '--gamut--lin'],
            result: jndExpr(SEED),
            returnType: '<color>',
          }),
          helperWithParams('--gamut--fit-css-run', ['--gamut-in', '--gamut--lin', '--gamut--cap: 0'], cssRunSteps, stripP(remM(m.outNoIn ?? m.out))),
        ]),
    compileHelperFunction({
      fnName: '--gamut--fit-css-fast',
      args: ['--gamut-in', '--gamut--lin', '--gamut--cap: 0', '--gamut--c <color>: var(--gamut-in)'],
      steps: [{ name: '--gamut--cube', expr: '--gamut--step-cube(var(--gamut--c), var(--gamut--lin))' }],
      result: `if(style(--gamut--cube: oklab(1 0 0)): ${fastClip.replace(SEED, 'var(--gamut--c)')}; ${mpDecls ? 'style(--gamut--lin: prophoto-rgb): --gamut--fit-css-pp(var(--gamut--c), var(--gamut--lin)); ' : ''}else: --gamut--fit-css-run(var(--gamut--c), var(--gamut--lin), var(--gamut--cap)))`,
      returnType: '<color>',
    }),
    compileHelperFunction({
      fnName: '--gamut-fit-screen',
      args: ['--gamut-in', '--gamut: var(--gamut-target, screen)', '--method: var(--gamut-method, css)'],
      supports: FN_SUPPORTS,
      fallback: 'var(--gamut-in)',
      steps: [
        { name: '--gamut--screen', expr: 'srgb-linear' },
        { at: '@media (color-gamut: p3)', decls: [{ name: '--gamut--screen', expr: 'display-p3-linear' }] },
        { at: '@media (color-gamut: rec2020)', decls: [{ name: '--gamut--screen', expr: 'rec2020' }] },
        { name: '--gamut--lin', expr: `if(style(--gamut: srgb): srgb-linear; style(--gamut: display-p3): display-p3-linear; ${['rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => `style(--gamut: ${g}): ${g};`).join(' ')} else: var(--gamut--screen))` },
        { name: '--gamut--cube', expr: '--gamut--step-cube(var(--gamut-in), var(--gamut--lin))' },
        { name: '--gamut--how', expr: 'if(style(--method: adaptive): adaptive; style(--method: ray-trace): ray-trace; style(--method: edge-seeker) and (not style(--gamut--lin: prophoto-rgb)): edge-seeker; else: css)' },
      ],
      result: `if(style(--gamut--cube: oklab(1 0 0)): ${fastClip}; ${[['adaptive', 'adaptive'], ['ray-trace', 'ray-trace'], ['edge-seeker', 'edge-seeker']].map(([x, f]) => `style(--gamut--how: ${x}): --gamut--fit-${f}(var(--gamut-in), var(--gamut--lin));`).join(' ')} ${mpDecls ? 'style(--gamut--lin: prophoto-rgb): --gamut--fit-css-pp(var(--gamut-in), var(--gamut--lin)); ' : ''}else: --gamut--fit-css-run(var(--gamut-in), var(--gamut--lin)))`,
      returnType: '<color>',
    }),
    helperWithParams('--gamut--fit-adaptive', ['--gamut-in', '--gamut--lin'], adRunSteps, remK(k.out)),
    helperWithParams('--gamut--fit-ray-trace', ['--gamut-in', '--gamut--lin'], rtRunSteps, remRT(rt.out)),
    rt.rayGenFn,
    helperWithParams('--gamut--fit-edge-seeker', ['--gamut-in', '--gamut--lin'], esRunSteps, remES(es.out)),
    ...(!(m.unified && m.ffE) && mpDecls
      ? [
          ppLegacyRun,
          compileHelperFunction({
            fnName: '--gamut--fit-css-pp',
            args: ['--gamut-in', '--gamut--lin'],
            steps: [{ name: '--gamut--jnd', expr: '--gamut--step-jnd(var(--gamut-in), var(--gamut--lin))' }],
            result: `if(style(--gamut--jnd: oklab(1 0 0)): ${jndClip}; else: --gamut--fit-css-${foldPP ? 'run' : 'pp-run'}(var(--gamut-in), var(--gamut--lin)))`,
            returnType: '<color>',
          }),
        ]
      : []),
    adS2Fn,
  ].filter(Boolean).join('\n');
}

export function coreParts({ mapping = minde, pool = null } = {}) {
  const clOpt = { cl: 'var(--gamut--cl)' };
  const se = screenEdge('var(--gamut--rlin)', 'var(--gamut--lin)', clOpt);
  const m = mapping();
  const k = adaptive('var(--gamut--lin)', 0.05, 3, { dsVar: '--gamut--hx-ds', ...clOpt });
  const rt = rayTrace('var(--gamut--rlin)', 'var(--gamut--lin)', clOpt);
  const es = edgeSeeker('var(--gamut--lin)', 'var(--gamut--rlin)', { dsVar: '--gamut--hx-ds', ...clOpt });
  const mt = materialPart();
  const kc = Object.fromEntries(Object.keys(ADAPTIVE_TARGETS).map((g) => [g, adaptiveConstants(g, g === 'a98-rgb' ? ES_ENC[g].p : 1)]));
  const adHx0 = 'var(--gamut--lin) r g b / 1', adHxA98 = 'var(--gamut--lin) sqrt(r) sqrt(g) sqrt(b) / 1';
  const esHx0 = `var(--gamut--lin) calc(1 - var(--gamut--es-b, ${n9(1 - A75)}) * (1 - r)) calc(1 - var(--gamut--es-b, ${n9(1 - A75)}) * (1 - g)) calc(1 - var(--gamut--es-b, ${n9(1 - A75)}) * (1 - b)) / 1`;
  const esHxA98 = 'var(--gamut--lin) sqrt(0.25 + 0.75 * r) sqrt(0.25 + 0.75 * g) sqrt(0.25 + 0.75 * b) / 1';
  const kcS = (g) => ({ srgb: 'var(--gamut--ad-s0)', rec2020: 'var(--gamut--ad-sr)' }[g] ?? kc[g].s);
  const knotDecls = (g) => [{ name: '--gamut--ad-s', expr: `${kcS(g)}` }, { name: '--gamut--ad-h0', expr: `${kc[g].h0}` }];
  const ocDecls = (g) => {
    const p = ['display-p3', 'rec2020', 'a98-rgb'].includes(g) ? 4 : 5;
    return OC_IDX.map((i) => ({ name: `--gamut--oc${i}`, expr: `${+kc[g][`m${i}`].toPrecision(p)}` }));
  };
  const evC0 = pool ? pool.use('<color>', 'transparent', 0) : null;
  const sv = Object.fromEntries(OTHER.map((g) => [g, secVals(g, { compact: true })]));
  const { fsRegs, remM, remK, remES, remRT } = buildFitSlotMaps(k, es, rt);

  const coreCss = aliasSeed(compileFamilyClass({
    doc: '/* gamutant.css: core gamut mapping (.fit-screen, .screen-edge). */',
    registers: [
      { name: '--gamut--p', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--se-q', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--k', syntax: '<number>', initial: '0' },
      { name: '--gamut--in0', syntax: '<color>', initial: 'black' },
      { name: '--gamut--src', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--se', syntax: '<color>', initial: 'transparent', pin: true },
      { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      ...fsRegs.map((name) => ({ name, syntax: '<color>', initial: 'transparent' })),
      ...SHARED_CURRENT_REGISTERS,
    ],
    rules: [
      { selector: '.fit-screen, .screen-edge', decls: [{ name: '--gamut--sd', expr: SEED }, { name: '--gamut-out', expr: SEED }] },
      { selector: '.fit-screen, .screen-edge', wrap: NOT_ALPHA_SUPPORTS, decls: [{ name: '--gamut--i0', expr: IN0 }] },
      { selector: '.fit-screen, .screen-edge', wrap: ALPHA_SUPPORTS, decls: [{ name: '--gamut--i0', expr: IN0_ONE }] },
      { selector: '.screen-edge', decls: [{ name: '--gamut--in0', expr: 'var(--gamut--i0)' }] },
    ],
    blocks: [
      SHARED_CURRENT_KEYFRAMES,
      {
        at: `@supports ${GUARD}`,
        blocks: [
          {
            selector: '.fit-screen, .screen-edge',
            decls: [{ name: '--gamut--lin', expr: 'srgb-linear' }, { name: '--gamut--rlin', expr: 'srgb-linear' }, { name: '--gamut--dist', expr: SEC_DIST }, { name: '--gamut--cl', expr: 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' }],
          },
          {
            selector: '.fit-screen',
            decls: [
              { name: '--gamut--cap-sc', expr: `min(1, var(--gamut--cap, ${FF_CAP.srgb}) / max(0.000001, hypot(a, b)))` },
            ],
          },
          {
            at: NOT_ALPHA_SUPPORTS,
            rules: [{ selector: '.fit-screen', decls: [{ name: '--gamut--src', expr: fsSrcWebkit() }] }],
          },
          {
            at: ALPHA_SUPPORTS,
            rules: [{ selector: '.fit-screen', decls: [{ name: '--gamut--src', expr: fsSrcDirect() }] }],
          },
          {
            selector: '.fit-screen',
            decls: [
              ...(m.helperDecls ? splitDecls(m.helperDecls.join(' ')) : []),
              ...(m.t2Color ? [{ name: '--gamut--t2', expr: remM(m.t2Color) }] : []),
              ...splitDecls((m.classDecls ?? m.decls).map(remM).join(' ')),
              { name: '--gamut--mo', expr: remM(m.rawOut ?? m.out) },
              { name: '--gamut-out', expr: alphaLin('color(from var(--gamut--mo) var(--gamut--lin) r g b / none)') },
            ],
          },
          {
            at: '@container style(--gamut-method: adaptive) or (style(--gamut-method: edge-seeker) and (not style(--gamut-target: prophoto-rgb)))',
            rules: [{
              selector: '.fit-screen',
              decls: [
                ...splitDecls(HEX_TPLS.join(' ')),
                { name: '--gamut--ad-s0', expr: `${kc.srgb.s}` },
                { name: '--gamut--ad-sr', expr: `${kc.rec2020.s}` },
                ...knotDecls('srgb'),
                { name: '--gamut--ad-hx', expr: adHx0 },
                ...splitDecls(k.decls.slice(0, 5).map(remK).join(' ')),
              ],
            }],
          },
          {
            at: '@container style(--gamut-method: adaptive)',
            rules: [{
              selector: '.fit-screen',
              decls: [
                { name: '--gamut--in0', expr: 'var(--gamut--i0)' },
                { name: '--gamut--src', expr: 'oklch(from var(--gamut--in0) l c h / none)' },
                ...ocDecls('srgb'),
                ...resetDecls(['--gamut--ad-w3', '--gamut--ad-pf', '--gamut--ad-ex']),
                ...splitDecls(k.helperDecls.map(remK).join(' ')),
                ...splitDecls(k.decls.slice(5).map(remK).join(' ')),
                { name: '--gamut--ad-p2', expr: remK(k.p2Expr) },
                { name: '--gamut--ad-p3-t', expr: remK(k.p3Expr) },
                { name: remK('--gamut--ad-p3'), expr: 'var(--gamut--ad-w3)' },
                { name: '--gamut--mo', expr: remK(k.rawOut) },
              ],
            }],
          },
          {
            at: '@container style(--gamut-method: ray-trace)',
            rules: [{
              selector: '.fit-screen',
              decls: [
                { name: '--gamut--in0', expr: 'var(--gamut--i0)' },
                { name: '--gamut--rk', expr: 'initial' },
                ...splitDecls(rt.src),
                ...resetDecls(SEC_RESET),
                ...splitDecls(rt.helperDecls.map(remRT).join(' ')),
                ...splitDecls(rt.decls.map(remRT).join(' ')),
                { name: '--gamut--mo', expr: remRT(rt.rawOut) },
              ],
            }],
            blocks: [{
              at: FIREFOX_SUPPORTS,
              rules: [{ selector: '.fit-screen', decls: splitDecls(rt.ff.map(remRT).join(' ')) }],
            }],
          },
          {
            at: '@container style(--gamut-method: edge-seeker) and (not style(--gamut-target: prophoto-rgb))',
            rules: [{
              selector: '.fit-screen',
              decls: [
                { name: '--gamut--in0', expr: 'var(--gamut--i0)' },
                { name: '--gamut--es-hx', expr: esHx0 },
                ...resetDecls([...SEC_RESET, '--gamut--es-b', '--gamut--es-sf']),
                ...splitDecls(es.src),
                ...splitDecls(es.decls.slice(5).map(remES).join(' ')),
                { name: '--gamut--es-s2', expr: remES(es.s2Expr) },
                { name: '--gamut--mo', expr: remES(es.rawOut) },
              ],
            }],
          },
        ],
      },
      {
        at: `@supports ${GUARD}`,
        rules: [
          { selector: '.screen-edge', decls: splitDecls(se.src.slice(1).join(' ')) },
          {
            selector: '.screen-edge',
            decls: [
              { name: '--gamut--p', expr: se.p },
              { name: '--gamut--se-q', expr: se.q },
              { name: '--gamut--se-c', expr: se.q2 },
            ],
          },
          { selector: '.screen-edge', decls: [{ name: '--gamut-out', expr: se.out }] },
        ],
      },
      {
        at: NOT_FIREFOX_SUPPORTS,
        rules: [
          { selector: '.fit-screen:where(.current), .screen-edge:where(.current)', decls: [{ name: 'animation', expr: 'gamut-current-in 1s linear paused' }, { name: '--gamut--sd', expr: 'var(--gamut--res)' }] },
          { selector: ':where(.fit-screen.current, .screen-edge.current)', decls: [{ name: 'color', expr: 'inherit' }] },
        ],
      },
      ...emitTargetOverrides({ m, k, ocDecls, knotDecls, adHxA98, esHxA98, remM, remK, remES }),
    ],
  }));

  const paletteCss = aliasSeed(compileFamilyClass({
    doc: '/* .palette-step and .hct (Material 3 tonal palette and HCT constructor). */',
    registers: [
      { name: '--gamut--rel', syntax: '<number>', initial: '0' },
      { name: '--gamut--in0', syntax: '<color>', initial: 'black' },
      { name: '--gamut--step-t', syntax: '<number>', initial: '0' },
      { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      ...mt.regs.map((name) => ({ name, syntax: '<color>', initial: 'transparent', pin: true })),
      ...mt.nums.map((name) => ({ name, syntax: '<number>', initial: '0', pin: true })),
      { name: '--gamut--mt-yf', syntax: '<color>', initial: 'transparent' },
      ...SHARED_CURRENT_REGISTERS,
    ],
    rules: [
      { selector: '.palette-step', decls: [{ name: '--gamut--sd', expr: SEED }, { name: '--gamut-out', expr: SEED }] },
      { selector: '.palette-step', wrap: NOT_ALPHA_SUPPORTS, decls: [{ name: '--gamut--in0', expr: IN0 }] },
      { selector: '.palette-step', wrap: ALPHA_SUPPORTS, decls: [{ name: '--gamut--in0', expr: IN0_ONE }] },
    ],
    blocks: [
      SHARED_CURRENT_KEYFRAMES,
      {
        at: `@supports ${GUARD}`,
        blocks: [
          { selector: ':where(:has(> .palette-step)), .palette-step', decls: [mt.adStep] },
          {
            at: NOT_IF_SUPPORTS,
            rules: [
              { selector: '.palette-step', decls: [{ name: '--gamut--step-t', expr: PALETTE_STEP_T_NO_IF }, { name: '--gamut--mt-yellow', expr: '0' }] },
              { selector: ':where(:has(> .palette-step))', decls: [mt.parentStep] },
            ],
            blocks: [{
              at: '@container style(--gamut--mt-yf: color(srgb-linear 1 0 0))',
              rules: [{ selector: '.palette-step', decls: [{ name: '--gamut--mt-yellow', expr: '1' }] }],
            }],
          },
          {
            at: IF_SUPPORTS,
            rules: [{
              selector: '.palette-step',
              decls: [{ name: '--gamut--step-t', expr: PALETTE_STEP_T_IF }, ...mt.onStepDecls],
            }],
          },
          { selector: '.palette-step', decls: [{ name: '--gamut--rel', expr: PALETTE_REL_EXPR }, ...mt.palSteps] },
          { selector: '.hct', decls: mt.hctSteps },
          { selector: '.palette-step, .hct', decls: [...mt.steps, { name: '--gamut-out', expr: mt.out }] },
          ...mt.targetBlocks,
        ],
      },
      {
        at: '@container style(--gamut-palette-from) and style(--gamut-palette-to)',
        rules: [(() => {
          const r = paletteRangeRuleNode();
          return {
            ...r,
            decls: [
              ...resetDecls([
                '--gamut--in0', '--gamut--step-t',
                '--gamut--mt-gf', '--gamut--mt-j1', '--gamut--mt-pw',
                '--gamut--mt-st0', '--gamut--mt-st1', '--gamut--mt-st2', '--gamut--mt-st3', '--gamut--mt-st4', '--gamut--mt-st5', '--gamut--mt-mf',
                '--gamut--mt-y', '--gamut--mt-yt',
              ]),
              ...r.decls,
            ],
          };
        })()],
      },
      {
        at: NOT_FIREFOX_SUPPORTS,
        rules: [
          { selector: '.palette-step:where(.current)', decls: [{ name: 'animation', expr: 'gamut-current-in 1s linear paused' }, { name: '--gamut--sd', expr: 'var(--gamut--res)' }] },
          { selector: ':where(.palette-step.current)', decls: [{ name: 'color', expr: 'inherit' }] },
        ],
      },
    ],
  }));

  const spacesSmallCss = [alphaPart(), lightDarkPart(), equalPart()];
  const fnCss = emitFitScreenFunctions({ m, k, kc, rt, es, sv, adHx0, adHxA98, esHx0, esHxA98, remM, remK, remES, remRT, evC0 });
  return {
    coreCss,
    paletteCss,
    spacesSmallCss,
    parts: [coreCss, paletteCss, ...spacesSmallCss],
    fnCss,
    m: { ...m, cstar: m.cstar ? remM(m.cstar) : null },
  };
}
