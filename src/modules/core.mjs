// The core: the sheet's head (its contract, and the issues each part answers), every registration the mappers and
// .palette-step read, and the rules that wire .fit-screen, .screen-edge and .palette-step to their targets and methods
// (coreParts()); then the small parts, .alpha (CSS Color 5's alpha()), .light-dark and .color-equal (CSS Color 4 §12).
import {
  ALPHA_NOT_FIREFOX_SUPPORTS, ALPHA_SUPPORTS, GUARD, IF_SUPPORTS, IN0, IN0_ONE,
  NOT_ALPHA_SUPPORTS, NOT_FIREFOX_SUPPORTS, NOT_IF_SUPPORTS, SEED,
} from './common.mjs';
import { hwTargetDispatch } from './hw-alu.mjs';
import { PALETTE_REL_EXPR, PALETTE_STEP_T_IF, PALETTE_STEP_T_NO_IF, materialPart, paletteRangeRuleNode } from './palette.mjs';
import { compileFamilyClass, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';

const WEBKIT_NONE_HUE_OF = (src) =>
  `color-mix(in oklab, oklab(from oklch(from ${src} l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from ${src} l min(c, 400) calc(h + 0.001)) l a b / 0.000001))`;

const WEBKIT_IS_Q3 = 'max(0, sign(1e-5 - max(max(r, g, b) - min(r, g, b), -1 * min(r, g, b), max(r, g, b) - 1)))';

const safeWebkitHop = (hopExpr, src) =>
  `color(from color-mix(in srgb-linear, color(from ${src} srgb-linear r g b / calc(1 - var(--gamut--cq-q3))), color-mix(in srgb-linear, color(from ${hopExpr} srgb-linear r g b / none), color(from ${src} srgb-linear none none none / var(--gamut--cq-q3)))) srgb-linear r g b / 1)`;

const keepAlphaSrgbLin = (rgbExpr, alphaSrc) =>
  `color(from color-mix(in srgb-linear, color(from ${rgbExpr} srgb-linear r g b / none), color(from ${alphaSrc} srgb-linear none none none / calc(0.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;

function compactWebkitGuardCss(selectors, { prop = '--gamut--cq-in', src = 'var(--gamut-in, var(--gamut--cq-fb))', useSharedSd = false } = {}) {
  const srcRef = useSharedSd ? 'var(--gamut--sd)' : src;
  const hopRef = useSharedSd ? 'var(--gamut--fs-sd)' : WEBKIT_NONE_HUE_OF(src);
  return compileFamilyClass({
    rules: [{
      selector: selectors,
      decls: useSharedSd
        ? [{ name: '--gamut--sd', expr: src }, { name: prop, expr: 'var(--gamut--sd)' }]
        : [{ name: prop, expr: src }],
    }],
    blocks: [{
      at: NOT_ALPHA_SUPPORTS,
      rules: [{
        selector: selectors,
        decls: [
          { name: '--gamut--cq-q3', expr: WEBKIT_IS_Q3 },
          { name: prop, expr: keepAlphaSrgbLin(safeWebkitHop(hopRef, srcRef), srcRef) },
        ],
      }],
    }],
  });
}

// CSS Color 5 §4.10 alpha(): the origin's components, a new alpha. The browser's own where it parses (Chrome, Firefox);
// elsewhere (WebKit) a relative color in sRGB, the same color and alpha as color(srgb), its missing components 0.
export function alphaPart({ sharedGuardSelectors = null, useSharedSd = false } = {}) {
  const a = 'var(--gamut-alpha-value, alpha)';
  const inVar = sharedGuardSelectors ? 'var(--gamut--cq-in)' : 'var(--gamut--nha-out)';
  const guardCss = sharedGuardSelectors
    ? compactWebkitGuardCss(sharedGuardSelectors, { prop: '--gamut--cq-in', src: 'var(--gamut-in, var(--gamut--cq-fb))', useSharedSd })
    : compactWebkitGuardCss('.alpha', { prop: '--gamut--nha-out', src: 'var(--gamut-in)' });
  return `${guardCss}\n${compilePartClass({
    name: 'alpha',
    doc: `/* CSS Color 5's alpha(): a color with only its alpha changed; #13994 and
   #13992 (its serialization). .alpha: In: --gamut-in; --gamut-alpha-value, an <alpha-value>, none, or a calc() of the
   keyword alpha (the origin's alpha), default the origin's alpha. Out: --gamut-out. Where alpha() parses, the browser's
   own; elsewhere a relative color in sRGB: the same color and alpha, as color(srgb), its missing components 0 (with
   none-hue guard so both oklch() and lch() none hues resolve as 0 in WebKit, QUIRKS.md Q3). */`,
    steps: [
      { name: '--gamut-out', expr: `alpha(from var(--gamut-in) / ${a})` },
      { name: '--gamut-out', expr: `color(from ${inVar} srgb r g b / ${a})`, when: 'not-alpha' },
    ],
    skipOutDecl: true,
  })}`;
}

// #13836: light-dark() in a registered or inherited color resolves on the element that sets it.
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
// `none`; in two spaces a `none` makes them differ; else both in OkLab within 0.00001.
const EQ_PROBES = [['srgb', 'color(srgb 7 7 7)'], ['hsl', 'hsl(77 77 77)'], ['hwb', 'hwb(77 31 18)']];
const FF_EQ_PROBES = [
  ['srgb', 'color(srgb 7 7 7)'], ['display-p3', 'color(display-p3 7 7 7)'], ['srgb-linear', 'color(srgb-linear 7 7 7)'],
  ['rec2020', 'color(rec2020 7 7 7)'], ['a98-rgb', 'color(a98-rgb 7 7 7)'], ['prophoto-rgb', 'color(prophoto-rgb 7 7 7)'],
  ['xyz-d65', 'color(xyz-d65 7 7 7)'], ['xyz-d50', 'color(xyz-d50 7 7 7)'],
  ['hsl', 'hsl(77 77 77)'], ['hwb', 'hwb(77 31 18)'],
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
  const fill2 = (x, s, p) => `color-mix(in ${s}, color-mix(in ${s}, var(${x}), ${Q(s)}), ${p} 0%)`;
  const fill3 = (x, s, p) => `color-mix(in ${s}, var(${x}), ${Q(s)}, ${p} 0%)`;
  const P = 'oklab(0.314 7 7 / 0.314)';
  const eqQ = 'none none none / 0.314';
  const eqN = 'calc(1 - l) calc(-1 * a) calc(-1 * b) / 1';
  const diffLab = (ka, kb) => `color-mix(in oklab, oklab(from var(--gamut--eq-${ka}) l a b / 1), oklab(from var(--gamut--eq-${kb}) var(--gamut--eq-n)))`;
  const diffAl = (ka, kb, outCh) => `oklab(from color-mix(in oklab, oklab(from var(--gamut--eq-${ka}) 0 alpha 0 / 1), oklab(from var(--gamut--eq-${kb}) 0 calc(-1 * alpha) 0 / 1)) ${outCh} / 1)`;
  const chL = `oklab(from ${diffLab('oa', 'ob')} calc(4 * max(abs(l - 0.5), abs(a), abs(b))) 0 0 / 1)`;
  const chA = `oklab(from ${diffLab('pa', 'pb')} 0 calc(0.04 * max(abs(l - 0.5), abs(a), abs(b))) 0 / 1)`;
  const dAO = diffAl('oa', 'ob', '0 0 calc(4 * abs(a))');
  const dA = diffAl('a', 'b', '0 calc(4 * abs(a)) 0');
  const eqExpr = `oklab(from color-mix(in oklab, color-mix(in oklab, ${chL}, ${chA}), color-mix(in oklab, ${dAO}, ${dA})) calc(clamp(0, sign(0.000005 - max(l, a, b)) + 1, 1)) 0 0 / 1)`;
  const oaSteps = [
    { name: '--gamut--eq-oa', expr: fill2('--gamut--eq-a', 'oklab', P) },
    { name: '--gamut--eq-ob', expr: fill2('--gamut--eq-b', 'oklab', P) },
  ];
  const fills0 = [
    { name: '--gamut--eq-pa', expr: andFlags(EQ_PROBES.map(([s, p]) => fill2('--gamut--eq-a', s, p))) },
    { name: '--gamut--eq-pb', expr: andFlags(EQ_PROBES.map(([s, p]) => fill2('--gamut--eq-b', s, p))) },
  ];
  const fills3 = [
    { name: '--gamut--eq-oa', expr: fill3('--gamut--eq-a', 'oklab', P) },
    { name: '--gamut--eq-ob', expr: fill3('--gamut--eq-b', 'oklab', P) },
    { name: '--gamut--eq-pa', expr: `color-mix(in oklab, ${FF_EQ_PROBES.map(([s, p]) => fill3('--gamut--eq-a', s, p)).join(', ')})` },
    { name: '--gamut--eq-pb', expr: `color-mix(in oklab, ${FF_EQ_PROBES.map(([s, p]) => fill3('--gamut--eq-b', s, p)).join(', ')})` },
  ];
  return { oaSteps, fills0, fills3, eqExpr, eqQ, eqN, all: 'style(--gamut--eq0: oklab(1 0 0))' };
}

export function equalPart() {
  const { oaSteps, fills0, fills3, eqExpr, eqQ, eqN, all } = equalSpec();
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
      ...oaSteps.map((s) => ({ ...s, when: 'not-firefox' })),
      ...fills0.map((s) => ({ ...s, when: 'not-firefox' })),
      ...fills3.map((s) => ({ ...s, when: 'firefox' })),
    ],
    outExpr: `if(${all}: 1; else: 0)`,
    modifiers: [{ selector: '.color-equal > :not(.color-equal)', decls: [{ name: '--gamut-equal', expr: '0' }] }],
    containers: [{ selector: '.color-equal > :not(.color-equal)', cond: all, steps: [{ name: '--gamut-equal', expr: '1' }] }],
  });
}

// ---------------------------------------------------------------------------
// Collapsed Hardware-ALU Core Mappers (.fit-screen, .screen-edge, .current)
// ---------------------------------------------------------------------------
const SRC_OF = (sd) =>
  `oklab(from oklab(from ${sd} l a b / calc(max(0, sign(l * (1 - l) - 0.000001)) * min(1, 4 / max(4, hypot(a, b))))) clamp(0, l, 1) calc(a * alpha) calc(b * alpha) / none)`;

function buildFitScreenExprs({ n = 6, aim = 0.01995 } = {}) {
  const INV_U = 256, BAND = 0.0001;
  const w2 = +(1 / 2 ** n).toPrecision(9);
  const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--hat))`;
  const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--hcl)) var(--gamut--hsc)), var(--gamut--n2))`;

  let chain = 'oklab(from var(--gamut--src) l calc(a * 0.5) calc(b * 0.5) / 0.5)';
  for (let k = 0; k < n - 1; k++) {
    const stepW = +(0.5 / 2 ** (k + 1)).toPrecision(9);
    chain = `oklab(from ${testLab(k ? atLab(chain) : chain)} none none none / calc(2 * alpha - 1 + ${stepW} * var(--gamut--hst)))`;
  }
  const eExpr = `oklab(from ${testLab(atLab(chain))} calc(var(--gamut--hel) / 2) calc(2 * alpha - 1) none / 1)`;
  const other = atLab(`oklab(from var(--gamut--e) none none none / calc(clamp(0.002, a + ${w2} * sign(${aim / 2} - l), 1)))`);
  const mixB1 = `color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} none none calc(var(--gamut--hel) / 2) / none))`;
  const t1Expr = `round(clamp(0.002, a + ${w2} * clamp(-1, (${aim / 2} - l) / max(0.000001, abs(b - l)), 1), 1), 0.002)`;
  const invSlope = `${w2} / (2 * max(0.000001, abs(b - l)))`;
  const b1Expr = `oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none / 1)`;
  const p1 = atLab('oklab(from var(--gamut--b1) none none none / l)');
  const mixB2 = `color-mix(in oklab, var(--gamut--b1), oklab(from ${testLab(p1)} none none calc(var(--gamut--hel)) / none))`;
  const fitT2 = `oklab(from ${mixB2} none none calc(clamp(0.001, l + clamp(${-w2}, (${aim} - b) * a, ${w2}), 1)) / none)`;
  const inFlag = `oklab(from color-mix(in oklab, color(from var(--gamut--src) var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1), var(--gamut--n)) none none none / calc(0.5 + 0.5 * max(0, sign(${+(aim / 2).toPrecision(6)} - hypot(l - 0.5, a, b)))))`;
  const fitTFinal = `oklab(from color-mix(in oklab, ${fitT2}, ${inFlag}) none 0 0 / calc(0.001 / max(b, 2 * alpha - 1) - 0.001))`;
  const fitOpaque = `color(from oklab(from color-mix(in oklab, oklab(from var(--gamut--src) l a b / 0.001), ${fitTFinal}) l a b / 1) var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)`;
  const fitOut = `color(from color-mix(in var(--gamut--tgt), ${fitOpaque}, color(from var(--gamut--sd) var(--gamut--tgt) none none none / calc(0.5 + alpha / 2))) var(--gamut--tgt) r g b / calc(2 * alpha - 1))`;
  const tplDecls = [
    { name: '--gamut--hat', expr: 'l calc(a * alpha) calc(b * alpha) / alpha' },
    { name: '--gamut--hcl', expr: 'var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha' },
    { name: '--gamut--hsc', expr: `calc(l / alpha / ${INV_U}) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha` },
    { name: '--gamut--hel', expr: `hypot(${2 * INV_U} * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b)` },
    { name: '--gamut--hst', expr: `sign(round(to-zero, ${+(2 * aim / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)} * var(--gamut--hel)))` },
  ];
  return { INV_U, tplDecls, eExpr, b1Expr, fitOut };
}

function buildCoreScreenEdgeExprs({ edgeL = 0.15 } = {}) {
  const W0 = 1.5, NC = 7, NF1 = 7, NF2 = 7;
  const span1 = 0.0125, span2 = 0.05, padLo1 = 0.00636, padLo2 = 0.03086;
  const seTemplates = [
    { name: '--gamut--se-s1', expr: 'sign(0.499999 - max(abs(r - 0.5), abs(g - 0.5), abs(b - 0.5)))' },
    { name: '--gamut--se-s2', expr: 'sign(0.504 - max(r - 0.5, abs(g - 0.5), abs(b - 0.5)))' },
    { name: '--gamut--se-s2f', expr: 'sign(0.499999 - max(r - 0.5, abs(g - 0.5), abs(b - 0.5)))' },
  ];
  const bisect = (baseExpr, span, sVar, nSteps) => {
    let e = `oklch(from ${baseExpr} l calc(c + ${+(span * 0.5).toPrecision(6)}) h / 0.5)`;
    for (let k = 0; k < nSteps; k++) {
      const step = +(0.5 / 2 ** (k + 1)).toPrecision(6);
      const pt = k === 0 ? e : `oklch(from color-mix(in oklch, ${baseExpr}, oklch(from ${e} none none none / alpha)) l calc(c + ${span} * alpha) h / alpha)`;
      e = `color(from ${pt} var(--gamut--tgt) 0 0 0 / calc(alpha + var(${sVar}) * ${step}))`;
    }
    return e;
  };
  const srcBase = 'var(--gamut--src)', nBase = 'var(--gamut--n)', eBase = 'var(--gamut--e)';
  const nExpr = `oklch(from color-mix(in oklch, ${srcBase}, oklch(from ${bisect(srcBase, W0, '--gamut--se-s1', NC)} none none none / alpha)) l calc(max(0, ${W0} * alpha - ${padLo1})) h / none)`;
  const eExpr = `oklch(from color-mix(in oklch, ${srcBase}, oklch(from ${bisect(srcBase, W0, '--gamut--se-s2', NC)} none none none / alpha)) l calc(max(0, ${W0} * alpha - ${padLo2})) h / none)`;
  const c1 = `oklch(from color-mix(in oklch, ${nBase}, oklch(from ${bisect(nBase, span1, '--gamut--se-s1', NF1)} none none none / alpha)) none calc(c + ${span1} * alpha) none / none)`;
  const c2Fine = `oklch(from color-mix(in oklch, ${eBase}, oklch(from ${bisect(eBase, span2, '--gamut--se-s2f', NF2)} none none none / alpha)) l calc(c + ${span2} * alpha) h / 1)`;
  const c2Pt = `oklch(from ${c2Fine} l calc(max(0, c - 0.00025)) h / calc(max(0, c - 0.00025) / ${W0}))`;
  const c2Res = `oklch(from color(from ${c2Pt} var(--gamut--tgt) 0 0 0 / calc(alpha * max(0, var(--gamut--se-s1)))) alpha none none / 1)`;
  const b1Expr = `color-mix(in oklch, ${c2Res}, ${c1})`;

  const seSd = 'var(--gamut--fs-sd)';
  const inDiff = `color-mix(in oklab, color(from ${seSd} var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1), oklab(from ${seSd} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1))`;
  const inFlag = `oklch(from ${inDiff} none none none / calc(0.5 + 0.5 * max(0, sign(0.0005 - hypot(l - 0.5, c)))))`;
  const inTest = `oklch(from color-mix(in oklch, oklch(from ${seSd} l c none / none), ${inFlag}) none none calc(min(150, c * max(l, ${edgeL}) / max(l, 0.000001) * (2 * alpha - 1) * 100)) / none)`;
  const edgeC = `oklch(from color-mix(in oklch, var(--gamut--b1), ${inTest}) none calc(max(c, l * ${W0}, h / 100)) none / none)`;
  const edgeRaw = `oklch(from color-mix(in oklch, oklch(from ${seSd} l none calc(h) / 1), ${edgeC}) l calc(var(--gamut--se-rel, 1) * c * min(1, l / ${edgeL}) * max(0, sign(l * (1 - l) - 0.000001))) h / 1)`;
  const edgeOpaque = `oklch(from oklab(from color(from ${edgeRaw} var(--gamut--tgt) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none) l calc(1000 * a) calc(1000 * b) / none) l calc(c / 1000) h / none)`;
  const edgeOut = `oklch(from color-mix(in oklch, ${edgeOpaque}, oklch(from var(--gamut--sd) none none none / calc(0.5 + alpha / 2))) l c h / calc(2 * alpha - 1))`;
  const edgeSrc = `oklch(from ${seSd} max(l, ${edgeL}) 0 calc(h) / none)`;
  return { seTemplates, nExpr, eExpr, b1Expr, edgeOut, edgeSrc };
}

const CHROME_SE_SD = 'color-mix(in oklch, oklch(from var(--gamut--sd) l c h / 1) 100%, oklch(from oklab(from var(--gamut--sd) l calc(a * max(0, sign(hypot(a, b) - 0.0001))) calc(b * max(0, sign(hypot(a, b) - 0.0001))) / 1) l c h / 1) 0%)';

function coreMappersPart({ sharedCurrentRegisters = [], sharedCurrentKeyframes = null, n = 6, edgeL = 0.15, extraWebkitGuardSelectors = '' } = {}) {
  const td = hwTargetDispatch();
  const fs = buildFitScreenExprs({ n });
  const se = buildCoreScreenEdgeExprs({ edgeL });
  const wkSel = extraWebkitGuardSelectors ? `.fit-screen, .screen-edge, ${extraWebkitGuardSelectors}` : '.fit-screen, .screen-edge';

  const blocks = [
    ...(sharedCurrentKeyframes ? [sharedCurrentKeyframes] : []),
    {
      at: ALPHA_NOT_FIREFOX_SUPPORTS,
      rules: [
        { selector: '.screen-edge', decls: [{ name: '--gamut--fs-sd', expr: CHROME_SE_SD }] },
      ],
    },
    {
      at: NOT_ALPHA_SUPPORTS,
      rules: [
        { selector: wkSel, decls: [{ name: '--gamut--fs-sd', expr: WEBKIT_NONE_HUE_OF('var(--gamut--sd)') }] },
      ],
    },
    {
      at: NOT_FIREFOX_SUPPORTS,
      rules: [
        { selector: '.fit-screen:where(.current), .screen-edge:where(.current)', decls: [{ name: 'animation', expr: 'gamut-current-in 1s linear paused' }, { name: '--gamut--sd', expr: 'var(--gamut--res)' }] },
        { selector: ':where(.fit-screen.current, .screen-edge.current)', decls: [{ name: 'color', expr: 'inherit' }] },
      ],
    },
  ];

  const familyCss = compileFamilyClass({
    doc: '/* gamutant.css: hardware-ALU core gamut mapping (.fit-screen, .screen-edge). */',
    registers: [
      { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      { name: '--gamut--src', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--n', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--e', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--b1', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--se-rel', syntax: '<number>', initial: '1' },
      ...sharedCurrentRegisters,
    ],
    rules: [
      {
        selector: '.fit-screen, .screen-edge',
        decls: [
          { name: '--gamut--sd', expr: SEED },
          { name: '--gamut--tgt', expr: 'var(--gamut-target)' },
          { name: '--gamut--fs-sd', expr: 'var(--gamut--sd)' },
        ],
      },
      {
        selector: '.fit-screen',
        decls: [
          ...fs.tplDecls,
          { name: '--gamut--src', expr: SRC_OF('var(--gamut--fs-sd)') },
          { name: '--gamut--n', expr: 'oklab(from var(--gamut--src) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)' },
          { name: '--gamut--n2', expr: `oklab(from var(--gamut--n) calc(l / ${fs.INV_U}) a b / 1)` },
          { name: '--gamut--e', expr: fs.eExpr },
          { name: '--gamut--b1', expr: fs.b1Expr },
          { name: '--gamut-out', expr: fs.fitOut },
        ],
      },
      {
        selector: '.screen-edge',
        decls: [
          ...se.seTemplates,
          { name: '--gamut--se-rel', expr: 'var(--gamut-rel, 1)' },
          { name: '--gamut--src', expr: se.edgeSrc },
          { name: '--gamut--n', expr: se.nExpr },
          { name: '--gamut--e', expr: se.eExpr },
          { name: '--gamut--b1', expr: se.b1Expr },
          { name: '--gamut-out', expr: se.edgeOut },
        ],
      },
    ],
    blocks,
  });
  return `${td.cssHead}\n${familyCss}`;
}

function coreMapperFunctions(pool, { n = 6, edgeL = 0.15 } = {}) {
  const fs = buildFitScreenExprs({ n });
  const se = buildCoreScreenEdgeExprs({ edgeL });
  const tgtSelect = selectIf('--gamut', [
    ['srgb', 'srgb'],
    ['display-p3', 'display-p3'],
    ['rec2020', 'rec2020'],
    ['a98-rgb', 'a98-rgb'],
    ['prophoto-rgb', 'prophoto-rgb'],
    ['screen', 'var(--gamut--screen)'],
  ], 'screen');
  const screenMediaExpr = 'if(media(color-gamut: rec2020): rec2020; media(color-gamut: p3): display-p3; else: srgb)';
  const colorRegs = [
    { name: '--gamut--src', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--n', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--e', syntax: '<color>', initial: 'transparent' },
    { name: '--gamut--b1', syntax: '<color>', initial: 'transparent' },
  ];
  const fitScreenFn = compilePartFunction({
    name: 'fit-screen',
    fallback: 'in',
    args: ['--gamut-in', '--gamut: var(--gamut-target, screen)'],
    registers: colorRegs,
    steps: [
      { name: '--gamut--screen', expr: screenMediaExpr },
      { name: '--gamut--tgt', expr: tgtSelect },
      { name: '--gamut--sd', expr: 'var(--gamut-in)' },
      ...fs.tplDecls,
      { name: '--gamut--src', expr: SRC_OF('var(--gamut--sd)') },
      { name: '--gamut--n', expr: 'oklab(from var(--gamut--src) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)' },
      { name: '--gamut--n2', expr: `oklab(from var(--gamut--n) calc(l / ${fs.INV_U}) a b / 1)` },
      { name: '--gamut--e', expr: fs.eExpr },
      { name: '--gamut--b1', expr: fs.b1Expr },
    ],
    outExpr: fs.fitOut,
  }, pool);
  const screenEdgeFn = compilePartFunction({
    name: 'screen-edge',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-rel', '--gamut: var(--gamut-target, screen)'],
    registers: [...colorRegs, { name: '--gamut--se-rel', syntax: '<number>', initial: '1' }],
    steps: [
      { name: '--gamut--screen', expr: screenMediaExpr },
      { name: '--gamut--tgt', expr: tgtSelect },
      { name: '--gamut--sd', expr: 'var(--gamut-in)' },
      { name: '--gamut--fs-sd', expr: CHROME_SE_SD },
      { name: '--gamut--se-rel', expr: 'var(--gamut-rel, 1)' },
      ...se.seTemplates,
      { name: '--gamut--src', expr: se.edgeSrc },
      { name: '--gamut--n', expr: se.nExpr },
      { name: '--gamut--e', expr: se.eExpr },
      { name: '--gamut--b1', expr: se.b1Expr },
    ],
    outExpr: se.edgeOut,
  }, pool);
  return { fitScreenFn, screenEdgeFn };
}

export function coreSmallDirectFunctions(pool) {
  const { oaSteps, fills0, eqExpr, eqQ, eqN, all } = equalSpec();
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
      registers: [{ name: '--gamut--eq0', syntax: '<color>', initial: 'transparent', pin: true }],
      steps: [
        { name: '--gamut--eq-a', expr: 'var(--gamut-equal-a)' },
        { name: '--gamut--eq-b', expr: 'var(--gamut-equal-b)' },
        { name: '--gamut--eq-q', expr: eqQ },
        { name: '--gamut--eq-n', expr: eqN },
        ...oaSteps,
        ...fills0,
        { name: '--gamut--eq0', expr: eqExpr },
      ],
      outExpr: `if(${all}: 1; else: 0)`,
    }, pool)],
    ['screen-edge', coreMapperFunctions(pool).screenEdgeFn],
  ]);
}

function aliasSeed(css) {
  let out = '', i = 0; const stack = [];
  const plain = () => !stack.some((p) => /@function|@keyframes|:has\(|:where\(\.current\)/.test(p));
  for (let run = 0; i <= css.length; i++) {
    const ch = css[i];
    if (ch === '{' || ch === '}' || i === css.length) {
      const text = css.slice(run, i);
      const prelude = ch === '{' ? text.slice(Math.max(text.lastIndexOf(';'), text.lastIndexOf('}'), text.lastIndexOf('/')) + 1) : '';
      const decls = ch === '{' ? text.slice(0, text.length - prelude.length) : text;
      out += (plain() ? decls.replaceAll(SEED, 'var(--gamut--sd)').replace('--gamut--sd: var(--gamut--sd);', `--gamut--sd: ${SEED};`).replaceAll('--gamut--res: var(--gamut--sd);', `--gamut--res: ${SEED};`) : decls) + prelude + (ch ?? '');
      if (ch === '{') stack.push(prelude); else if (ch === '}') stack.pop();
      run = i + 1;
    }
  }
  return out;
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

export function coreParts({ pool = null } = {}) {
  const mt = materialPart();

  const coreCss = coreMappersPart({
    sharedCurrentRegisters: SHARED_CURRENT_REGISTERS,
    sharedCurrentKeyframes: SHARED_CURRENT_KEYFRAMES,
    extraWebkitGuardSelectors: '.alpha, .adapt',
  });

  const paletteCss = aliasSeed(compileFamilyClass({
    doc: '/* .palette-step and .hct (Material 3 tonal palette and HCT constructor). */',
    registers: [
      { name: '--gamut--rel', syntax: '<number>', initial: '0' },
      { name: '--gamut--in0', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--step-t', syntax: '<number>', initial: '0' },
      { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      ...mt.regs.map((name) => ({ name, syntax: '<color>', initial: 'transparent', pin: true })),
      ...mt.nums.map((name) => ({ name, syntax: '<number>', initial: '0', pin: true })),
      { name: '--gamut--mt-yf', syntax: '<color>', initial: 'transparent' },
      ...SHARED_CURRENT_REGISTERS,
    ],
    rules: [
      { selector: ':where(:has(> .palette-step)), .palette-step', decls: [mt.adStep] },
      { selector: '.palette-step', decls: [{ name: '--gamut--sd', expr: SEED }, { name: '--gamut-out', expr: SEED }] },
      { selector: '.palette-step', wrap: NOT_ALPHA_SUPPORTS, decls: [{ name: '--gamut--in0', expr: IN0 }] },
      { selector: '.palette-step', wrap: ALPHA_SUPPORTS, decls: [{ name: '--gamut--in0', expr: IN0_ONE }] },
    ],
    blocks: [
      SHARED_CURRENT_KEYFRAMES,
      {
        at: `@supports ${GUARD}`,
        blocks: [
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
        rules: [paletteRangeRuleNode()],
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

  const spacesSmallCss = [alphaPart({ sharedGuardSelectors: '.alpha, .adapt', useSharedSd: true }), lightDarkPart(), equalPart()];
  const fnCss = coreMapperFunctions(pool).fitScreenFn;
  return {
    coreCss,
    paletteCss,
    spacesSmallCss,
    parts: [coreCss, paletteCss, ...spacesSmallCss],
    fnCss,
    m: { cstar: null },
  };
}
