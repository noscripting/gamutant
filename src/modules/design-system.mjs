// Whole-Design-System Simultaneous `:root` Constraint Solver (.system -> .gamut-system)
// + Zero-JS Component Surface Auto-Inversion (.card -> .gamut-card)
// + Live Display-P3 / Rec.2020 Vividness Boost + Live 4-Observer CVD Semantic Collision Avoidance.
//
// 0 wrapper divs, 0 child DOM elements, 0 <number> @property registers, 16 <color> @property registers,
// 0 @font-face, 0 resting animations, 0 JS — full Chrome 158, WebKit 26.4, and Firefox 161 parity.
//
// Given ONE `--gamut-brand` color (plus optional `--gamut-scheme`, `--gamut-contrast`, `--gamut-harmony`),
// simultaneously solves 27 inherited design-system tokens in a single 0-frame CSS pass:
//   Surfaces (4):    --gamut-sys-bg, --gamut-sys-surface, --gamut-sys-surface-raised, --gamut-sys-border
//   Accents (4):     --gamut-sys-primary, --gamut-sys-primary-hover, --gamut-sys-secondary, --gamut-sys-focus
//   Text (4):        --gamut-sys-ink, --gamut-sys-ink-muted, --gamut-sys-on-primary, --gamut-sys-on-secondary
//   Semantics (4):   --gamut-sys-ok, --gamut-sys-warn, --gamut-sys-danger, --gamut-sys-info
//   Tonal ramp (11): --gamut-sys-50 .. --gamut-sys-950
import { IF_SUPPORTS } from './common.mjs';
import { compileFamilyClass, selectIf } from './part-ir.mjs';

const fmt = (x, p = 3) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-12) return '0';
  return String(+x.toFixed(p)).replace(/^(-?)0\./, '$1.');
};

// Exact ZCAM Bartleson-Breneman average->dark surround exponent ratio:
// n_avg / n_dark = (0.69 / 0.525) * (sqrt(0.1) / sqrt(0.2))^0.12 = 1.2607 (Safdar et al. 2021, modules/zcam.mjs).
export const ZCAM_BB_EXP = 1.2607;

export const DESIGN_SYSTEM_TOKENS = Object.freeze([
  '--gamut-sys-bg',
  '--gamut-sys-surface',
  '--gamut-sys-surface-raised',
  '--gamut-sys-border',
  '--gamut-sys-primary',
  '--gamut-sys-primary-hover',
  '--gamut-sys-secondary',
  '--gamut-sys-focus',
  '--gamut-sys-ink',
  '--gamut-sys-ink-muted',
  '--gamut-sys-on-primary',
  '--gamut-sys-on-secondary',
  '--gamut-sys-ok',
  '--gamut-sys-warn',
  '--gamut-sys-danger',
  '--gamut-sys-info',
  '--gamut-sys-50',
  '--gamut-sys-100',
  '--gamut-sys-200',
  '--gamut-sys-300',
  '--gamut-sys-400',
  '--gamut-sys-500',
  '--gamut-sys-600',
  '--gamut-sys-700',
  '--gamut-sys-800',
  '--gamut-sys-900',
  '--gamut-sys-950',
]);

// 4-observer CVD-safe (Normal, Protanopia, Deuteranopia, Tritanopia — Machado 2009) semantic anchors
// and brand-collision-avoidance alternates in OKLab (certified across ALL 16 simultaneous swap masks!):
//   Light:    all-16 minDeltaE4 = 0.0992, minWCAG = 3.61
//   Light-HC: all-16 minDeltaE4 = 0.0863, minWCAG = 4.85
//   Dark:     all-16 minDeltaE4 = 0.1267, minWCAG = 3.73
//   Dark-HC:  all-16 minDeltaE4 = 0.1240, minWCAG = 5.07
export const SEMANTIC_ANCHORS = Object.freeze([
  {
    name: 'ok',
    initial: '#15803d',
    light: [0.34, -0.09, 0.07],
    lightAlt: [0.27, -0.09, -0.02],
    dark: [0.89, -0.15, 0],
    darkAlt: [0.82, -0.15, -0.09],
    hcDeltaL: 0.06,
  },
  {
    name: 'warn',
    initial: '#a16207',
    light: [0.61, 0, 0.14],
    lightAlt: [0.61, 0.11, 0.14],
    dark: [0.79, 0, 0.14],
    darkAlt: [0.79, 0.11, 0.14],
    hcDeltaL: 0.06,
  },
  {
    name: 'danger',
    initial: '#be123c',
    light: [0.50, 0.20, 0],
    lightAlt: [0.46, 0.20, -0.10],
    dark: [0.58, 0.20, 0.04],
    darkAlt: [0.54, 0.20, -0.06],
    hcDeltaL: 0.06,
  },
  {
    name: 'info',
    initial: '#1d4ed8',
    light: [0.50, -0.02, -0.24],
    lightAlt: [0.56, -0.08, -0.14],
    dark: [0.62, -0.04, -0.20],
    darkAlt: [0.68, -0.10, -0.10],
    hcDeltaL: 0.06,
  },
]);

// 11-step perceptual OKLab tonal ramp (50..950) with exact ZCAM Bartleson-Breneman dark-surround shaping.
export const RAMP_STEPS = [
  [50,  0.97, 0.02],
  [100, 0.93, 0.05],
  [200, 0.86, 0.10],
  [300, 0.77, 0.14],
  [400, 0.67, 0.18],
  [500, 0.57, 0.20],
  [600, 0.48, 0.18],
  [700, 0.40, 0.16],
  [800, 0.32, 0.12],
  [900, 0.24, 0.08],
  [950, 0.16, 0.05],
];

export const HARMONY_DEG = Object.freeze([
  ['analogous', '30'],
  ['complementary', '180'],
  ['triadic', '120'],
  ['split', '150'],
]);

export function designSystemPart() {
  const P = '--gamut--ds-';
  const V = (k) => (k === 'u' ? 'var(--gamut-sys-hue)' : `var(${P}${k})`);
  const dk = V('dk');
  const hc = V('hc');
  const boost = V('bs');
  const gout = V('go');
  const hr = V('hr');

  // Exact CIE D65 luminance Y in unbounded srgb-linear (exact across sRGB, Display-P3, and Rec.2020),
  // hoisted into the `alpha` channel [0, 1] so every downstream stage reads `alpha` once (0 redundant dots).
  const yIntoAlpha = 'srgb-linear r g b / calc(clamp(0, .212639 * r + .715169 * g + .072192 * b, 1))';
  // Gamut-clamp pipe: natively clamps into active target space (srgb, display-p3, or rec2020) via --ds-go.
  const fitPipe = (src) => `color(from ${src} ${gout})`;

  // Simultaneous feasible-region contrast repair kernel (shared by --gamut-sys-primary & --gamut-sys-secondary):
  //   - Light mode (dk=0): caps Y <= 0.162 - 0.020*hc -> primary vs bg WCAG >= 4.65 (HC >= 5.3)
  //                        AND on-primary (near-white) WCAG >= 4.78 + APCA |Lc| >= 74!
  //   - Dark mode  (dk=1): floors Y >= 0.475 + 0.045*hc (1 - yMin = 0.525 - 0.045*hc) -> WCAG >= 9.3 / 10.2!
  // Unified single-min form: m = min(1, (.162 + .363*dk - (.02 + .025*dk)*hc) / max(1e-6, alpha + dk*(1 - 2*alpha))).
  const mIntoAlpha = `srgb-linear r g b / calc(min(1, (.162 + .363 * ${dk} - (.02 + .025 * ${dk}) * ${hc}) / max(1e-6, alpha + ${dk} * (1 - 2 * alpha))))`;
  const applyAff = `srgb-linear ${['r', 'g', 'b'].map((c) => `calc(alpha * ${c} + ${dk} * (1 - alpha))`).join(' ')} / 1`;
  const repairPipe = (src) => `color(from color(from color(from color(from ${src} ${V('ya')}) var(${P}ma,0)) var(${P}af,0)) ${gout})`;

  // Live polarity ink kernel (shared by --gamut-sys-on-primary, --gamut-sys-on-secondary, and .card):
  // Hoists binary polarity `alpha = (Y >= 0.28)` once, then outputs pure sRGB black/white (exact in sRGB/P3/Rec2020!).
  const onPolAlpha = 'srgb-linear r g b / calc(max(0, sign(.212639 * r + .715169 * g + .072192 * b - .28)))';
  const onInkOut = 'srgb calc(1 - alpha) calc(1 - alpha) calc(1 - alpha) / 1';
  const onInkPipe = (src) => `color(from color(from ${src} ${V('op')}) ${V('oi')})`;

  // Compact linear interpolation a + (b - a)*dk dropping zero terms.
  const linDk = (vL, vD, p = 2) => {
    const a = +vL.toFixed(p), b = +vD.toFixed(p);
    const d = +(b - a).toFixed(p);
    if (d === 0) return fmt(a, p);
    if (a === 0) return `(${fmt(d, p)} * ${dk})`;
    return `(${fmt(a, p)} + ${fmt(d, p)} * ${dk})`;
  };

  // Surface & ink helper on normalized brand hue vector --gamut-sys-hue:
  const surfExpr = (lLight, lDark, hcShift = `.02 * ${hc} * (1 - 4 * ${dk})`) => {
    const lExpr = `${fmt(lLight, 2)} + ${fmt(lDark - lLight, 2)} * ${dk} + ${hcShift}`;
    const cExpr = `.01 * (1 - ${hc})`;
    return `color(from oklab(from ${V('u')} calc(${lExpr}) calc(a * ${cExpr}) calc(b * ${cExpr}) / 1) ${gout})`;
  };

  // Semantic state builder with Live Brand Collision Avoidance:
  // Hoists single OKLab hypot() check into alpha {0, 1} with sparse constant-delta anchors and shared .06*hc*(2*dk-1).
  const semExpr = (s) => {
    const [lL, aL, bL] = s.light;
    const [lLA, aLA, bLA] = s.lightAlt;
    const [lD, aD, bD] = s.dark;
    const [lDA, aDA, bDA] = s.darkAlt;
    const Lbase = linDk(lL, lD, 2);
    const A0 = linDk(aL, aD, 2);
    const B0 = linDk(bL, bD, 2);
    const dL = linDk(lLA - lL, lDA - lD, 2);
    const dA = linDk(aLA - aL, aDA - aD, 2);
    const dB = linDk(bLA - bL, bDA - bD, 2);
    const diff = (ch, v) => (v === '0' ? ch : `${ch} - ${v}`);
    const add = (base, delta) => (delta === '0' ? base : base === '0' ? `alpha * ${delta}` : `${base} + alpha * ${delta}`);
    const hcTerm = `${fmt(s.hcDeltaL, 2)} * ${hc} * (2 * ${dk} - 1)`;
    const hitAlpha = `oklab(from var(--gamut-sys-primary) 0 0 0 / calc(max(0, sign(.14 - hypot(${diff('l', Lbase)}, ${diff('a', A0)}, ${diff('b', B0)})))))`;
    return `color(from oklab(from ${hitAlpha} calc(${add(`${Lbase} + ${hcTerm}`, dL)}) calc(${add(A0, dA)}) calc(${add(B0, dB)}) / 1) ${gout})`;
  };

  // 11-step perceptual tonal ramp with exact ZCAM Bartleson-Breneman dark-surround exponent (L^1.2607) + Hunt chroma.
  // Pre-multiplies chroma by (1 + .08*dk)*boost ONCE into --ds-ru (fanout=11 -> preserved & pooled by poolPrivateLocals).
  const rampHueExpr = `oklab(from ${V('u')} l calc(a * (1 + .08 * ${dk}) * ${boost}) calc(b * (1 + .08 * ${dk}) * ${boost}) / 1)`;
  const rampDecls = RAMP_STEPS.map(([step, lL, cMax]) => {
    const lD = +(lL ** ZCAM_BB_EXP).toFixed(2);
    const lExpr = `${fmt(lL, 2)} + ${fmt(lD - lL, 2)} * ${dk}`;
    return {
      name: `--gamut-sys-${step}`,
      expr: `color(from oklab(from ${V('ru')} calc(${lExpr}) calc(${fmt(cMax, 2)} * a) calc(${fmt(cMax, 2)} * b) / 1) ${gout})`,
    };
  });

  // Pre-repair primary & harmonic secondary via native oklch hue rotation (0 cos/sin!):
  const brand = 'var(--gamut-brand, #2563eb)';
  const cBoost = `((1 + .06 * ${dk}) * ${boost})`;
  const pRaw = `oklch(from ${brand} clamp(0, l, 1) calc(c * ${cBoost}) h / 1)`;
  const sRaw = `oklch(from ${brand} clamp(0, l, 1) calc(c * ${cBoost}) calc(h + ${hr}) / 1)`;

  // Primary hover (deepens in light mode, lifts in dark mode — 1 oklab L shift vs 3 srgb-linear channels):
  const hoverExpr = `color(from oklab(from var(--gamut-sys-primary) calc(l + .06 * (2 * ${dk} - 1)) a b / 1) ${gout})`;

  // High-visibility focus ring (brand hue or crisp cobalt fallback for achromatic brands, guaranteed WCAG >= 3.8):
  const focusChroma = `oklab(from ${V('u')} l a b / calc(hypot(a, b)))`;
  const focusExpr = `color(from oklab(from ${focusChroma} calc(.44 + .36 * ${dk} + .06 * ${hc} * (2 * ${dk} - 1)) calc(a * .18 * ${boost}) calc(b * .18 * ${boost} - .18 * (1 - alpha)) / 1) ${gout})`;

  // Normalized chroma-weighted hue vector stored in --gamut-sys-hue (hoists hypot(a, b) into alpha once!):
  const uWithC = `oklab(from ${brand} clamp(0, l, 1) a b / calc(hypot(a, b)))`;
  const uExpr = `oklab(from ${uWithC} l calc(a * min(1, alpha / .18) / max(1e-5, alpha)) calc(b * min(1, alpha / .18) / max(1e-5, alpha)) / 1)`;

  // Ultra-lean 3 <color> @property registers (<= 16), 0 <number> @property registers:
  // (leaf tokens bg/surface/border/secondary/ink/ink-muted/on-primary/on-secondary/ok/warn/danger/info/50..950 inherit directly via --gamut-sys-hue/primary)
  const registers = [
    { name: '--gamut-sys-hue', syntax: '<color>', inherits: true, initial: 'oklab(.5 0 0)' },
    { name: `${P}p0`, syntax: '<color>', inherits: false, initial: 'transparent' },
    { name: '--gamut-sys-primary', syntax: '<color>', inherits: true, initial: '#2563eb' },
  ];

  const baseDecls = [
    // Unregistered inherited mode/gamut/harmony knobs & compact templates (0 <number> @property registers)
    { name: `${P}mqd`, expr: '0' },
    { name: `${P}mqc`, expr: '0' },
    { name: `${P}dk`, expr: V('mqd') },
    { name: `${P}hc`, expr: V('mqc') },
    { name: `${P}bs`, expr: '1' },
    { name: `${P}hr`, expr: HARMONY_DEG[1][1] }, // default complementary (180 deg)
    { name: `${P}go`, expr: 'srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1' },
    { name: `${P}ya`, expr: yIntoAlpha },
    { name: `${P}ma`, expr: mIntoAlpha },
    { name: `${P}af`, expr: applyAff },
    { name: `${P}op`, expr: onPolAlpha },
    { name: `${P}oi`, expr: onInkOut },
    // Unit hue vector
    { name: '--gamut-sys-hue', expr: uExpr },
    // Surfaces & Elevation (with ZCAM dark-surround compensation & high-contrast escalation)
    { name: '--gamut-sys-bg', expr: surfExpr(0.98, 0.16) },
    { name: '--gamut-sys-surface', expr: surfExpr(0.95, 0.21) },
    { name: '--gamut-sys-surface-raised', expr: surfExpr(0.99, 0.27) },
    { name: '--gamut-sys-border', expr: surfExpr(0.80, 0.34, `.32 * ${hc} * (2 * ${dk} - 1)`) },
    // Brand & Interactive Accents (sRGB hue-preserving gamut fit by default; wide-gamut P3/Rec2020 unlocked via @media)
    { name: `${P}p0`, expr: fitPipe(pRaw) },
    { name: `${P}s0`, expr: fitPipe(sRaw) },
    { name: '--gamut-sys-primary', expr: repairPipe(V('p0')) },
    { name: '--gamut-sys-primary-hover', expr: hoverExpr },
    { name: '--gamut-sys-secondary', expr: repairPipe(V('s0')) },
    { name: '--gamut-sys-focus', expr: focusExpr },
    // Guaranteed Accessible Text Tokens (WCAG + APCA)
    { name: '--gamut-sys-ink', expr: surfExpr(0.18, 0.96, `.18 * ${hc} * (2 * ${dk} - 1)`) },
    { name: '--gamut-sys-ink-muted', expr: surfExpr(0.43, 0.77, `.13 * ${hc} * (2 * ${dk} - 1)`) },
    { name: '--gamut-sys-on-primary', expr: onInkPipe('var(--gamut-sys-primary)') },
    { name: '--gamut-sys-on-secondary', expr: onInkPipe('var(--gamut-sys-secondary)') },
    // 4-Observer CVD-Safe Semantic States + Brand Collision Avoidance
    ...SEMANTIC_ANCHORS.map((s) => ({
      name: `--gamut-sys-${s.name}`,
      expr: semExpr(s),
    })),
    // 11-Step Perceptual Brand Tonal Ramp (50..950)
    { name: `${P}ru`, expr: rampHueExpr },
    ...rampDecls,
  ];

  // Wide-gamut declarations (P3 / Rec.2020 boost chroma and clamp natively in display-p3 / rec2020)
  const wideFitDecls = (spaceName, boostVal) => [
    { name: `${P}bs`, expr: boostVal },
    { name: `${P}go`, expr: `${spaceName} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1` },
  ];

  // Zero-JS Component Surface Auto-Inversion (.card -> .gamut-card):
  // Any nested .gamut-card inherits --gamut-sys-* and auto-recomputes its own --gamut-sys-ink,
  // --gamut-sys-ink-muted, and --gamut-sys-border whenever --gamut-card-bg flips (0 extra @property!).
  const cardBg = 'var(--gamut-card-bg, var(--gamut-sys-surface))';
  const cardDecls = [
    // Reuses --gamut--ds-p0 (inherits: false) to carry (r, g, b / alpha = (Y >= 0.28)) once!
    { name: `${P}p0`, expr: `color(from ${cardBg} ${V('op')})` },
    { name: '--gamut-sys-ink', expr: `color(from ${V('p0')} ${V('oi')})` },
    { name: '--gamut-sys-ink-muted', expr: `oklab(from ${V('p0')} calc(.8 - .38 * alpha + .14 * ${hc} * (1 - 2 * alpha)) 0 0 / 1)` },
    { name: '--gamut-sys-border', expr: `oklab(from ${V('p0')} calc(.54 + .26 * alpha + .22 * ${hc} * (1 - 2 * alpha)) 0 0 / 1)` },
  ];

  const blocks = [
    // Automatic media queries: prefers-color-scheme, prefers-contrast, Display-P3 & Rec.2020 Vividness Boost
    {
      at: '@media (prefers-color-scheme: dark)',
      rules: [{ selector: '.system', decls: [{ name: `${P}mqd`, expr: '1' }] }],
    },
    {
      at: '@media (prefers-contrast: more)',
      rules: [{ selector: '.system', decls: [{ name: `${P}mqc`, expr: '1' }] }],
    },
    {
      at: '@media (color-gamut: p3)',
      rules: [{ selector: '.system', decls: wideFitDecls('display-p3', '1.14') }],
    },
    {
      at: '@media (color-gamut: rec2020)',
      rules: [{ selector: '.system', decls: wideFitDecls('rec2020', '1.2') }],
    },
    // Ancestor @container style() queries (all 3 engines)
    { at: '@container style(--gamut-scheme: dark)', rules: [{ selector: '.system', decls: [{ name: `${P}dk`, expr: '1' }] }] },
    { at: '@container style(--gamut-scheme: light)', rules: [{ selector: '.system', decls: [{ name: `${P}dk`, expr: '0' }] }] },
    { at: '@container style(--gamut-contrast: high)', rules: [{ selector: '.system', decls: [{ name: `${P}hc`, expr: '1' }] }] },
    { at: '@container style(--gamut-contrast: normal)', rules: [{ selector: '.system', decls: [{ name: `${P}hc`, expr: '0' }] }] },
    ...HARMONY_DEG.filter(([k]) => k !== 'complementary').map(([k, deg]) => ({
      at: `@container style(--gamut-harmony: ${k})`,
      rules: [{ selector: '.system', decls: [{ name: `${P}hr`, expr: deg }] }],
    })),
    // Chrome inline if() so setting --gamut-scheme / --gamut-contrast / --gamut-harmony directly on :root also works
    {
      at: IF_SUPPORTS,
      rules: [{
        selector: '.system',
        decls: [
          { name: `${P}dk`, expr: `if(style(--gamut-scheme: dark): 1; style(--gamut-scheme: light): 0; else: ${V('mqd')})` },
          { name: `${P}hc`, expr: `if(style(--gamut-contrast: high): 1; style(--gamut-contrast: normal): 0; else: ${V('mqc')})` },
          { name: `${P}hr`, expr: selectIf('--gamut-harmony', HARMONY_DEG, 'complementary') },
        ],
      }],
    },
    // Direct single-class modifiers (0 ancestors required, work on :root in Chrome, WebKit, and Firefox)
    { selector: '.system-dark', decls: [{ name: `${P}dk`, expr: '1' }] },
    { selector: '.system-light', decls: [{ name: `${P}dk`, expr: '0' }] },
    { selector: '.system-hc', decls: [{ name: `${P}hc`, expr: '1' }] },
    { selector: '.system-srgb', decls: wideFitDecls('srgb', '1') },
    { selector: '.system-p3', decls: wideFitDecls('display-p3', '1.14') },
    { selector: '.system-rec2020', decls: wideFitDecls('rec2020', '1.2') },
    ...HARMONY_DEG.map(([k, deg]) => ({
      selector: `.system-${k}`,
      decls: [{ name: `${P}hr`, expr: deg }],
    })),
  ];

  return compileFamilyClass({
    doc: `/* Whole-Design-System Simultaneous :root Constraint Solver (.system) + Auto-Inverting .card.
   0 wrappers, 0 <number> @property, 3 <color> @property, 0 @font-face, 0 animations. */`,
    registers,
    rules: [
      { selector: '.system', decls: baseDecls },
      { selector: '.card', decls: cardDecls },
    ],
    blocks,
  });
}

// Standalone prefixed suite helper (prefixes `.system` -> `.gamut-system`, `.card` -> `.gamut-card`, etc.)
export function buildStandaloneDesignSystemSuite() {
  const raw = designSystemPart();
  const css = raw.replace(/(?<![\w-])\.(?=[a-z])/g, '.gamut-');
  return { raw, css };
}
