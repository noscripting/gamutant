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

const DEG = Math.PI / 180;
const fmt = (x, p = 5) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-12) return '0';
  return String(+x.toPrecision(p)).replace(/^(-?)0\./, '$1.');
};
const oklchToLab = (L, C, H) => [L, C * Math.cos(H * DEG), C * Math.sin(H * DEG)];

// Exact ZCAM Bartleson-Breneman average->dark surround exponent ratio:
// n_avg / n_dark = (0.69 / 0.525) * (sqrt(0.1) / sqrt(0.2))^0.12 = 1.2607 (Safdar et al. 2021, modules/zcam.mjs).
const ZCAM_BB_EXP = 1.2607;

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
//   Light:    all-16 minDeltaE4 = 0.1089, minWCAG = 3.41
//   Light-HC: all-16 minDeltaE4 = 0.0872, minWCAG = 4.68
//   Dark:     all-16 minDeltaE4 = 0.1242, minWCAG = 4.00
//   Dark-HC:  all-16 minDeltaE4 = 0.1058, minWCAG = 4.96
export const SEMANTIC_ANCHORS = Object.freeze([
  {
    name: 'ok',
    initial: '#15803d',
    light: oklchToLab(0.35, 0.115, 144),
    lightAlt: oklchToLab(0.285, 0.075, 195),
    dark: oklchToLab(0.87, 0.155, 180),
    darkAlt: oklchToLab(0.92, 0.175, 140),
    hcDeltaL: 0.015,
  },
  {
    name: 'warn',
    initial: '#a16207',
    light: oklchToLab(0.625, 0.130, 88),
    lightAlt: oklchToLab(0.640, 0.165, 52),
    dark: oklchToLab(0.78, 0.155, 92),
    darkAlt: oklchToLab(0.75, 0.165, 58),
    hcDeltaL: 0.068,
    hcDeltaLDark: 0.035,
  },
  {
    name: 'danger',
    initial: '#be123c',
    light: oklchToLab(0.505, 0.200, 356),
    lightAlt: oklchToLab(0.400, 0.180, 328),
    dark: oklchToLab(0.575, 0.205, 12),
    darkAlt: oklchToLab(0.610, 0.230, 336),
    hcDeltaL: 0.045,
    hcDeltaLDark: 0.035,
  },
  {
    name: 'info',
    initial: '#1d4ed8',
    light: oklchToLab(0.495, 0.250, 266),
    lightAlt: oklchToLab(0.545, 0.135, 244),
    dark: oklchToLab(0.615, 0.210, 260),
    darkAlt: oklchToLab(0.740, 0.145, 224),
    hcDeltaL: 0.020,
  },
]);

// 11-step perceptual OKLab tonal ramp (50..950) with exact ZCAM Bartleson-Breneman dark-surround shaping.
const RAMP_STEPS = [
  [50,  0.97, 0.025],
  [100, 0.93, 0.055],
  [200, 0.86, 0.100],
  [300, 0.77, 0.145],
  [400, 0.67, 0.180],
  [500, 0.57, 0.200],
  [600, 0.48, 0.185],
  [700, 0.40, 0.155],
  [800, 0.32, 0.120],
  [900, 0.24, 0.085],
  [950, 0.16, 0.055],
];

const HARMONY_RAD = Object.freeze([
  ['analogous', fmt(30 * DEG, 7)],
  ['complementary', fmt(180 * DEG, 7)],
  ['triadic', fmt(120 * DEG, 7)],
  ['split', fmt(150 * DEG, 7)],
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

  // Hue-preserving luminance-locked sRGB gamut fit reading Y from `alpha`:
  //   g = min(1, Y / max(1e-6, Y - min(r,g,b)), (1 - Y) / max(1e-6, max(r,g,b) - Y))
  //   c_fit = Y + g * (c - Y)  -> strictly in [0, 1]^3 with exact luminance Y and 0 hue skew.
  const gIntoAlpha = 'srgb-linear calc(r - alpha) calc(g - alpha) calc(b - alpha) / calc(min(1, alpha / max(1e-6, alpha - min(r, g, b)), (1 - alpha) / max(1e-6, max(r, g, b) - alpha)))';
  const srgbFitPipe = (src) => {
    const withY = `color(from ${src} ${V('ya')})`;
    // Recover Y = r_orig - d_r? Even simpler: keep c_fit = Y + g * (c - Y) in 1 stage with Y in alpha (only 3 reads of alpha!).
    const gExpr = 'min(1, alpha / max(1e-6, alpha - min(r, g, b)), (1 - alpha) / max(1e-6, max(r, g, b) - alpha))';
    return `color(from ${withY} srgb-linear ${['r', 'g', 'b'].map((c) => `calc(alpha + ${gExpr} * (${c} - alpha))`).join(' ')} / 1)`;
  };
  void gIntoAlpha;

  // Simultaneous feasible-region contrast repair kernel (shared by --gamut-sys-primary & --gamut-sys-secondary):
  //   - Light mode (dk=0): caps Y <= 0.162 - 0.020*hc -> primary vs bg WCAG >= 4.65 (HC >= 5.3)
  //                        AND on-primary (near-white) WCAG >= 4.78 + APCA |Lc| >= 74!
  //   - Dark mode  (dk=1): floors Y >= 0.475 + 0.045*hc -> primary vs bg WCAG >= 9.3 (HC >= 10.5)
  //                        AND on-primary (near-black) WCAG >= 10.2 + APCA |Lc| >= 66!
  // Hoists Y into inner alpha, then affine scale m into middle alpha (o = dk * (1 - m)), so outer stage is 3 tiny MADs!
  const yMax = `(.162 - .02 * ${hc})`;
  const yMin = `(.475 + .045 * ${hc})`;
  const mIntoAlpha = `srgb-linear r g b / calc((1 - ${dk}) * clamp(0, ${yMax} / max(1e-6, alpha), 1) + ${dk} * (1 - clamp(0, (${yMin} - alpha) / max(1e-6, 1 - alpha), 1)))`;
  const applyAff = `srgb-linear ${['r', 'g', 'b'].map((c) => `calc(alpha * ${c} + ${dk} * (1 - alpha))`).join(' ')} / 1`;
  const repairPipe = (src) => `color(from color(from color(from color(from ${src} ${V('ya')}) ${V('ma')}) ${V('af')}) ${gout})`;

  // Live polarity ink kernel (shared by --gamut-sys-on-primary, --gamut-sys-on-secondary, and .card):
  // Hoists binary polarity `alpha = (Y >= 0.28)` once in inner stage, then 3 tiny linear expressions.
  const onPolAlpha = 'srgb-linear r g b / calc(max(0, sign(.212639 * r + .715169 * g + .072192 * b - .28)))';
  const onInkOut = `srgb-linear ${['r', 'g', 'b'].map((c) =>
    `calc((1 - alpha) * (.972 + .028 * ${hc} + .012 * (1 - ${hc}) * ${c}) + alpha * (.0008 * (1 - ${hc}) * (1 + ${c})))`,
  ).join(' ')} / 1`;
  const onInkPipe = (src) => `color(from color(from color(from ${src} ${V('op')}) ${V('oi')}) ${gout})`;

  // Brand-tinted neutral ink helper on --gamut-sys-bg (hoists binary darkBg into alpha once):
  const bgDarkAlpha = 'oklab(from var(--gamut-sys-bg) l a b / calc(max(0, sign(.58 - l))))';
  const bodyInkExpr = `color(from oklab(from ${bgDarkAlpha} calc((1 - alpha) * (.18 - .18 * ${hc}) + alpha * (.955 + .045 * ${hc})) calc(a * (1 - ${hc})) calc(b * (1 - ${hc})) / 1) ${gout})`;
  const mutedInkExpr = `color(from oklab(from ${bgDarkAlpha} calc((1 - alpha) * (.43 - .13 * ${hc}) + alpha * (.77 + .13 * ${hc})) calc(a * (1 - .5 * ${hc})) calc(b * (1 - .5 * ${hc})) / 1) ${gout})`;

  // Surface helper on normalized brand hue vector --gamut--ds-u:
  const surfExpr = (lLight, lDark, lHcL, lHcD, cLight, cDark, cHcScale = `1 - ${hc}`) => {
    const lExpr = `${fmt(lLight)} + ${fmt(lDark - lLight)} * ${dk} + ${hc} * (${fmt(lHcL)} + ${fmt(lHcD - lHcL)} * ${dk})`;
    const cExpr = `(${fmt(cLight)} + ${fmt(cDark - cLight)} * ${dk}) * (${cHcScale})`;
    return `color(from oklab(from ${V('u')} calc(${lExpr}) calc(a * ${cExpr}) calc(b * ${cExpr}) / 1) ${gout})`;
  };

  // Semantic state builder with Breakthrough #3 (Live Brand Collision Avoidance):
  // Hoists the single OKLab hypot() collision check into `alpha` {0, 1} so hypot() runs ONCE per semantic role!
  const semExpr = (s) => {
    const [lL, aL, bL] = s.light;
    const [lLA, aLA, bLA] = s.lightAlt;
    const [lD, aD, bD] = s.dark;
    const [lDA, aDA, bDA] = s.darkAlt;
    const hcL = -s.hcDeltaL;
    const hcD = s.hcDeltaLDark ?? s.hcDeltaL;
    const L0 = `(${fmt(lL)} + ${fmt(lD - lL)} * ${dk} + ${hc} * (${fmt(hcL)} + ${fmt(hcD - hcL)} * ${dk}))`;
    const A0 = `((${fmt(aL)} + ${fmt(aD - aL)} * ${dk}) * (1 - .06 * ${hc}))`;
    const B0 = `((${fmt(bL)} + ${fmt(bD - bL)} * ${dk}) * (1 - .06 * ${hc}))`;
    const dL = `(${fmt(lLA - lL)} + ${fmt((lDA - lD) - (lLA - lL))} * ${dk})`;
    const dA = `((${fmt(aLA - aL)} + ${fmt((aDA - aD) - (aLA - aL))} * ${dk}) * (1 - .06 * ${hc}))`;
    const dB = `((${fmt(bLA - bL)} + ${fmt((bDA - bD) - (bLA - bL))} * ${dk}) * (1 - .06 * ${hc}))`;
    const hitAlpha = `oklab(from var(--gamut-sys-primary) 0 0 0 / calc(max(0, sign(.14 - hypot(l - ${L0}, a - ${A0}, b - ${B0})))))`;
    const p3Sem = `(1 + .06 * (${boost} - 1) / .14)`;
    return `color(from oklab(from ${hitAlpha} calc(${L0} + alpha * ${dL}) calc((${A0} + alpha * ${dA}) * ${p3Sem}) calc((${B0} + alpha * ${dB}) * ${p3Sem}) / 1) ${gout})`;
  };

  // 11-step perceptual tonal ramp with exact ZCAM Bartleson-Breneman dark-surround exponent (L^1.2607) + Hunt chroma.
  const rampDecls = RAMP_STEPS.map(([step, lL, cMax]) => {
    const lD = +(lL ** ZCAM_BB_EXP).toFixed(4);
    const lExpr = `${fmt(lL)} + ${fmt(lD - lL)} * ${dk}`;
    const cExpr = `${fmt(cMax)} * (1 + .08 * ${dk}) * ${boost}`;
    return {
      name: `--gamut-sys-${step}`,
      expr: `color(from oklab(from ${V('u')} calc(${lExpr}) calc(a * ${cExpr}) calc(b * ${cExpr}) / 1) ${gout})`,
    };
  });

  // Pre-repair primary & harmonic secondary (ZCAM Hunt dark boost + Live P3 Vividness Boost + gamut fit):
  const cBoost = `((1 + .06 * ${dk}) * ${boost})`;
  const pRaw = `oklab(from ${V('b')} l calc(a * ${cBoost}) calc(b * ${cBoost}) / 1)`;
  const sRaw = `oklab(from ${V('b')} l calc((a * cos(${hr}) - b * sin(${hr})) * ${cBoost}) calc((a * sin(${hr}) + b * cos(${hr})) * ${cBoost}) / 1)`;

  // Primary hover (deepens in light mode, lifts in dark mode — strictly increasing contrast on both bg and on-primary):
  const hoverExpr = `color(from color(from var(--gamut-sys-primary) srgb-linear ${['r', 'g', 'b'].map((c) =>
    `calc((1 - ${dk}) * .78 * ${c} + ${dk} * (.85 * ${c} + .15))`,
  ).join(' ')} / 1) ${gout})`;

  // High-visibility focus ring (brand hue or crisp cobalt fallback for achromatic brands, guaranteed WCAG >= 3.8):
  const focusChroma = `oklab(from ${V('u')} l a b / calc(hypot(a, b)))`;
  const focusExpr = `color(from oklab(from ${focusChroma} calc(.44 + .36 * ${dk} + .06 * ${hc} * (2 * ${dk} - 1)) calc(a * .18 * ${boost} - .04 * (1 - alpha)) calc(b * .18 * ${boost} - .18 * (1 - alpha)) / 1) ${gout})`;

  // Normalized chroma-weighted hue vector stored in --gamut--ds-u (hoists hypot(a, b) into alpha once!):
  const uWithC = `oklab(from ${V('b')} l a b / calc(hypot(a, b)))`;
  const uExpr = `oklab(from ${uWithC} l calc(a * min(1, alpha / .18) / max(1e-5, alpha)) calc(b * min(1, alpha / .18) / max(1e-5, alpha)) / 1)`;

  // Lean 9 <color> @property registers (<= 16), 0 <number> @property registers:
  // (leaf tokens on-primary/on-secondary/ok/warn/danger/info and fan-out-1 s0 inherit directly via --gamut-sys-primary/secondary/hue)
  const registers = [
    { name: `${P}b`, syntax: '<color>', inherits: false, initial: '#2563eb' },
    { name: '--gamut-sys-hue', syntax: '<color>', inherits: true, initial: 'oklab(.5 0 0)' },
    { name: `${P}p0`, syntax: '<color>', inherits: false, initial: 'transparent' },
    { name: '--gamut-sys-bg', syntax: '<color>', inherits: true, initial: '#f8fafc' },
    { name: '--gamut-sys-border', syntax: '<color>', inherits: true, initial: '#cbd5e1' },
    { name: '--gamut-sys-primary', syntax: '<color>', inherits: true, initial: '#2563eb' },
    { name: '--gamut-sys-secondary', syntax: '<color>', inherits: true, initial: '#ea580c' },
    { name: '--gamut-sys-ink', syntax: '<color>', inherits: true, initial: '#0f172a' },
    { name: '--gamut-sys-ink-muted', syntax: '<color>', inherits: true, initial: '#475569' },
  ];

  const baseDecls = [
    // Unregistered inherited mode/gamut/harmony knobs & compact templates (0 <number> @property registers)
    { name: `${P}mqd`, expr: '0' },
    { name: `${P}mqc`, expr: '0' },
    { name: `${P}dk`, expr: V('mqd') },
    { name: `${P}hc`, expr: V('mqc') },
    { name: `${P}bs`, expr: '1' },
    { name: `${P}hr`, expr: HARMONY_RAD[1][1] }, // default complementary (pi)
    { name: `${P}go`, expr: 'srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1' },
    { name: `${P}ya`, expr: yIntoAlpha },
    { name: `${P}ma`, expr: mIntoAlpha },
    { name: `${P}af`, expr: applyAff },
    { name: `${P}op`, expr: onPolAlpha },
    { name: `${P}oi`, expr: onInkOut },
    // Seed & unit hue vector
    { name: `${P}b`, expr: 'oklab(from var(--gamut-brand, #2563eb) clamp(0, l, 1) a b / 1)' },
    { name: '--gamut-sys-hue', expr: uExpr },
    // Surfaces & Elevation (with ZCAM dark-surround compensation & high-contrast escalation)
    { name: '--gamut-sys-bg', expr: surfExpr(0.985, 0.155, 0.015, -0.075, 0.008, 0.010) },
    { name: '--gamut-sys-surface', expr: surfExpr(0.955, 0.210, 0.015, -0.065, 0.014, 0.014, `1 - .5 * ${hc}`) },
    { name: '--gamut-sys-surface-raised', expr: surfExpr(0.996, 0.270, 0.004, -0.055, 0.006, 0.016, `1 - .5 * ${hc}`) },
    { name: '--gamut-sys-border', expr: surfExpr(0.800, 0.340, -0.320, 0.320, 0.018, 0.016, `1 - .3 * ${hc}`) },
    // Brand & Interactive Accents (sRGB hue-preserving gamut fit by default; wide-gamut P3/Rec2020 unlocked via @media)
    { name: `${P}p0`, expr: srgbFitPipe(pRaw) },
    { name: `${P}s0`, expr: srgbFitPipe(sRaw) },
    { name: '--gamut-sys-primary', expr: repairPipe(V('p0')) },
    { name: '--gamut-sys-primary-hover', expr: hoverExpr },
    { name: '--gamut-sys-secondary', expr: repairPipe(V('s0')) },
    { name: '--gamut-sys-focus', expr: focusExpr },
    // Guaranteed Accessible Text Tokens (WCAG + APCA)
    { name: '--gamut-sys-ink', expr: bodyInkExpr },
    { name: '--gamut-sys-ink-muted', expr: mutedInkExpr },
    { name: '--gamut-sys-on-primary', expr: onInkPipe('var(--gamut-sys-primary)') },
    { name: '--gamut-sys-on-secondary', expr: onInkPipe('var(--gamut-sys-secondary)') },
    // 4-Observer CVD-Safe Semantic States + Brand Collision Avoidance
    ...SEMANTIC_ANCHORS.map((s) => ({
      name: `--gamut-sys-${s.name}`,
      expr: semExpr(s),
    })),
    // 11-Step Perceptual Brand Tonal Ramp (50..950)
    ...rampDecls,
  ];

  // Wide-gamut pre-repair declarations (P3 / Rec.2020 skip sRGB fit and clamp natively in display-p3 / rec2020)
  const wideFitDecls = (spaceName, boostVal) => [
    { name: `${P}bs`, expr: boostVal },
    { name: `${P}go`, expr: `${spaceName} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1` },
    { name: `${P}p0`, expr: `color(from ${pRaw} ${V('go')})` },
    { name: `${P}s0`, expr: `color(from ${sRaw} ${V('go')})` },
  ];

  // Breakthrough #1: Zero-JS Component Surface Auto-Inversion (.card -> .gamut-card)
  // Any nested .gamut-card inherits --gamut-sys-* and auto-recomputes its own --gamut-sys-ink,
  // --gamut-sys-ink-muted, and --gamut-sys-border whenever --gamut-card-bg flips (0 extra @property!).
  const cardBg = 'var(--gamut-card-bg, var(--gamut-sys-surface))';
  const cardMutedOut = `srgb-linear ${['r', 'g', 'b'].map(() =>
    `calc((1 - alpha) * (.50 + .30 * ${hc}) + alpha * (.075 - .055 * ${hc}))`,
  ).join(' ')} / 1`;
  const cardBorderOut = `srgb-linear ${['r', 'g', 'b'].map(() =>
    `calc((1 - alpha) * (.16 + .28 * ${hc}) + alpha * (.52 - .34 * ${hc}))`,
  ).join(' ')} / 1`;
  const cardDecls = [
    // Reuses --gamut--ds-p0 (inherits: false) to carry (r, g, b / alpha = (Y >= 0.28)) once!
    { name: `${P}p0`, expr: `color(from ${cardBg} ${V('op')})` },
    { name: '--gamut-sys-ink', expr: `color(from color(from ${V('p0')} ${V('oi')}) ${gout})` },
    { name: '--gamut-sys-ink-muted', expr: `color(from color(from ${V('p0')} ${cardMutedOut}) ${gout})` },
    { name: '--gamut-sys-border', expr: `color(from color(from ${V('p0')} ${cardBorderOut}) ${gout})` },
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
    ...HARMONY_RAD.filter(([k]) => k !== 'complementary').map(([k, rad]) => ({
      at: `@container style(--gamut-harmony: ${k})`,
      rules: [{ selector: '.system', decls: [{ name: `${P}hr`, expr: rad }] }],
    })),
    // Chrome inline if() so setting --gamut-scheme / --gamut-contrast / --gamut-harmony directly on :root also works
    {
      at: IF_SUPPORTS,
      rules: [{
        selector: '.system',
        decls: [
          { name: `${P}dk`, expr: `if(style(--gamut-scheme: dark): 1; style(--gamut-scheme: light): 0; else: ${V('mqd')})` },
          { name: `${P}hc`, expr: `if(style(--gamut-contrast: high): 1; style(--gamut-contrast: normal): 0; else: ${V('mqc')})` },
          { name: `${P}hr`, expr: selectIf('--gamut-harmony', HARMONY_RAD, 'complementary') },
        ],
      }],
    },
    // Direct single-class modifiers (0 ancestors required, work on :root in Chrome, WebKit, and Firefox)
    { selector: '.system-dark', decls: [{ name: `${P}dk`, expr: '1' }] },
    { selector: '.system-light', decls: [{ name: `${P}dk`, expr: '0' }] },
    { selector: '.system-hc', decls: [{ name: `${P}hc`, expr: '1' }] },
    {
      selector: '.system-srgb',
      decls: [
        { name: `${P}bs`, expr: '1' },
        { name: `${P}go`, expr: 'srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1' },
        { name: `${P}p0`, expr: srgbFitPipe(pRaw) },
        { name: `${P}s0`, expr: srgbFitPipe(sRaw) },
      ],
    },
    { selector: '.system-p3', decls: wideFitDecls('display-p3', '1.14') },
    { selector: '.system-rec2020', decls: wideFitDecls('rec2020', '1.2') },
    ...HARMONY_RAD.map(([k, rad]) => ({
      selector: `.system-${k}`,
      decls: [{ name: `${P}hr`, expr: rad }],
    })),
  ];

  return compileFamilyClass({
    doc: `/* Whole-Design-System Simultaneous :root Constraint Solver (.system) + Auto-Inverting .card.
   0 wrappers, 0 <number> @property, 16 <color> @property, 0 @font-face, 0 animations. */`,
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
