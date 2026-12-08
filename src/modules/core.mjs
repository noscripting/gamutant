// The core: the sheet's head (its contract, and the issues each part answers), every registration the mappers and
// .palette-step read, and the rules that wire .fit-screen, .screen-edge and .palette-step to their targets and methods
// (coreParts()); then the small parts, .alpha (CSS Color 5's alpha()), .light-dark and .color-equal (CSS Color 4 §12).
import {
  ALPHA_SUPPORTS, GUARD, IF_SUPPORTS, IN0, IN0_ONE, NOT_ALPHA_SUPPORTS,
  NOT_FIREFOX_SUPPORTS, NOT_IF_SUPPORTS, SEED, noneHueGuardCss,
} from './common.mjs';
import { hwCoreMappersPart, hwCoreMapperFunctions } from './hw-alu.mjs';
import { PALETTE_REL_EXPR, PALETTE_STEP_T_IF, PALETTE_STEP_T_NO_IF, materialPart, paletteRangeRuleNode } from './palette.mjs';
import { compileFamilyClass, compilePartClass, compilePartFunction } from './part-ir.mjs';

// CSS Color 5 §4.10 alpha(): the origin's components, a new alpha. The browser's own where it parses (Chrome, Firefox);
// elsewhere (WebKit) a relative color in sRGB, the same color and alpha as color(srgb), its missing components 0. It reads
// the color as oklch(from … l c h) first: WebKit converts an OkLCh color with a `none` hue as grey (QUIRKS.md Q3), and
// the hop turns that hue into 0 within OkLCh (an lch() one stays grey: the hop is itself a conversion)
export function alphaPart({ sharedGuardSelectors = null } = {}) {
  const a = 'var(--gamut-alpha-value, alpha)';
  const inVar = sharedGuardSelectors ? 'var(--gamut--cq-in)' : 'var(--gamut--nha-out)';
  const keepAlpha = `color(from color-mix(in srgb, color(from ${inVar} srgb r g b / none), color(from var(--gamut-in) srgb none none none / calc(0.5 + alpha / 2))) srgb r g b / calc(2 * alpha - 1))`;
  const guardCss = sharedGuardSelectors
    ? noneHueGuardCss(sharedGuardSelectors, { prop: '--gamut--cq-in', src: 'var(--gamut-in, var(--gamut--cq-fb))', prefix: '--gamut--cq-' })
    : noneHueGuardCss('.alpha', { prop: '--gamut--nha-out', src: 'var(--gamut-in)', prefix: '--gamut--nha-' });
  return `${guardCss}\n${compilePartClass({
    name: 'alpha',
    doc: `/* CSS Color 5's alpha(): a color with only its alpha changed; #13994 and
   #13992 (its serialization). .alpha: In: --gamut-in; --gamut-alpha-value, an <alpha-value>, none, or a calc() of the
   keyword alpha (the origin's alpha), default the origin's alpha. Out: --gamut-out. Where alpha() parses, the browser's
   own; elsewhere a relative color in sRGB: the same color and alpha, as color(srgb), its missing components 0 (with
   noneHue() so both oklch() and lch() none hues resolve as 0 in WebKit, QUIRKS.md Q3). */`,
    steps: [
      { name: '--gamut-out', expr: `color(from ${keepAlpha} srgb r g b / ${a})`, when: 'not-alpha' },
      { name: '--gamut-out', expr: `alpha(from var(--gamut-in) / ${a})`, when: 'alpha' },
    ],
    skipOutDecl: true,
  })}`;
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
    ['screen-edge', hwCoreMapperFunctions(pool).screenEdgeFn],
  ]);
}

// The core: the sheet's head (its contract, and the issues each part answers), every registration the mappers and
// .palette-step read, and the rules that wire .fit-screen, .screen-edge and .palette-step to their targets
// (coreParts()); then the small parts, .alpha (CSS Color 5's alpha()), .light-dark and .color-equal (CSS Color 4 §12).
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

  const coreCss = hwCoreMappersPart({
    sharedCurrentRegisters: SHARED_CURRENT_REGISTERS,
    sharedCurrentKeyframes: SHARED_CURRENT_KEYFRAMES,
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
      { selector: ':where(:has(> .palette-step)), .palette-step, .cam16-fit', decls: [mt.adStep] },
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

  const spacesSmallCss = [alphaPart({ sharedGuardSelectors: '.alpha, .adapt, .target-fit' }), lightDarkPart(), equalPart()];
  const fnCss = hwCoreMapperFunctions(pool).fitScreenFn;
  return {
    coreCss,
    paletteCss,
    spacesSmallCss,
    parts: [coreCss, paletteCss, ...spacesSmallCss],
    fnCss,
    m: { cstar: null },
  };
}
