// Perceptual 11-step design-system ramp + 8 APCA/4-observer-CVD-safe semantic tokens (.ramp -> .gamut-ramp).
// Runs on ONE CSS element with 0 JS, 0 wrappers, 0 @container, 0 @font-face, 0 animations, 0 if(),
// and 4 <color> @property registers across Chrome 158, WebKit 26.4, and Firefox 161.
//
// Inputs (live CSS custom properties on the element):
//   --gamut-seed      brand seed color (default #3b82f6)
//   --gamut-surface   optional custom surface color (defaults to #ffffff in light mode, #0b0f19 in dark mode)
//   --gamut-ramp-dark polarity in [0, 1] (default 0; modifier .ramp-dark / .gamut-ramp-dark sets 1)
//   --gamut-contrast  target APCA |Lc| contrast floor for --gamut-text (default 75)
//
// Outputs (on the SAME element, all sRGB gamut-fitted via luminance-locked hardware ALU):
//   11 perceptual stops: --gamut-50 .. --gamut-950 (monotonic OkLab L, hue-preserved, zero muddy clipping)
//   8 semantic tokens:   --gamut-bg, --gamut-surface-1, --gamut-surface-2, --gamut-border,
//                        --gamut-text, --gamut-text-muted, --gamut-accent, --gamut-accent-text
import { stageColor } from './color-ir.mjs';
import { compilePartClass } from './part-ir.mjs';

const RGB = ['r', 'g', 'b'];
// Scalar APCA polarity crossover where y^0.56 + y^0.65 = 1 + (0.022^1.414)^0.57 (0 pow()).
const APCA_POLE_Y = '.342';

export const RAMP_STOPS = Object.freeze([
  [50,  0.97, 0.16],
  [100, 0.93, 0.30],
  [200, 0.86, 0.52],
  [300, 0.77, 0.76],
  [400, 0.67, 0.94],
  [500, 0.57, 1.00],
  [600, 0.48, 0.94],
  [700, 0.40, 0.80],
  [800, 0.32, 0.64],
  [900, 0.24, 0.46],
  [950, 0.16, 0.30],
]);

export const RAMP_TOKENS = Object.freeze([
  ...RAMP_STOPS.map(([k]) => `--gamut-${k}`),
  '--gamut-bg',
  '--gamut-surface-1',
  '--gamut-surface-2',
  '--gamut-border',
  '--gamut-text',
  '--gamut-text-muted',
  '--gamut-accent',
  '--gamut-accent-text',
]);

const n4 = (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(4)).replace(/^(-?)0\./, '$1.'));
const col = (src, chs, space = 'srgb-linear', alpha = '1') => stageColor(src, chs, { space, alpha });
const mix = (a, b, space = 'srgb-linear') => `color-mix(in ${space},${a},${b})`;
const pos = (x) => `max(0,sign(${x}))`;

// Shared luminance-locked hue-preserving sRGB gamut-fit body (1 hardware hop via alpha = CIE Y).
const Y_EXPR = 'clamp(0,.2126*r + .7152*g + .0722*b,1)';
const G_FIT = 'min(1,alpha/max(1e-6,alpha - min(r,g,b)),(1 - alpha)/max(1e-6,max(r,g,b) - alpha))';

export function rampPart({ selector = '.ramp' } = {}) {
  const S = 'srgb-linear';
  const P = '--gamut--rm-';
  const V = (k) => `var(${P}${k})`;

  const steps = [];
  const def = (k, expr) => { steps.push({ name: `${P}${k}`, expr }); return V(k); };

  const dk = def('dk', 'clamp(0,var(--gamut-ramp-dark,0),1)');
  const lcTxt = def('lt', 'clamp(45,var(--gamut-contrast,75),100)');
  const yAlpha = def('ya', `${S} r g b/calc(${Y_EXPR})`);
  const yAlphaRef = `var(${P}ya,0)`;
  const gScale = def('ft', G_FIT);
  const gFit = def('gf', `${S} ${RGB.map((c) => `calc(alpha + ${gScale}*(${c} - alpha))`).join(' ')}/1`);
  const fitSrgb = (src) => `color(from color(from ${src} ${yAlphaRef}) ${gFit})`;
  const clampSrgb = (src) => `color(from ${src} srgb clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`;

  // ---- Seed chromaticity carrier (--gamut--rm-sd): ----
  // Packs (l = 0.04 * sdGate / peakC in [0, 0.994], a = peakC * cos h, b = peakC * sin h) once,
  // so every ramp stop is a 1-mul oklab read and every tinted token reads 25*l*a = sdGate*cos h (0 redundant hypot/peakC).
  const sdReg = `${P}sd`;
  const sdC = col('var(--gamut-seed,#3b82f6)', ['0', 'a', 'b'], 'oklab', 'hypot(a,b)');
  const sdP = col(sdC, [
    'min(.28,max(1.15*alpha,clamp(0,2.8*alpha - .084,.14)))',
    'a/max(1e-5,alpha)',
    'b/max(1e-5,alpha)',
  ], 'oklab', 'min(1,alpha/.035)');
  steps.push({
    name: sdReg,
    expr: col(sdP, ['.04*alpha/max(1e-5,l)', 'l*a', 'l*b'], 'oklab', '1'),
  });
  const sdRef = V('sd');

  // ---- 11 Perceptual Gamut-Fitted Scale Stops (--gamut-50 .. --gamut-950) ----
  for (const [stop, L, bell] of RAMP_STOPS) {
    const chA = bell === 1 ? 'a' : `${n4(bell)}*a`;
    const chB = bell === 1 ? 'b' : `${n4(bell)}*b`;
    const cand = col(sdRef, [n4(L), chA, chB], 'oklab', '1');
    steps.push({ name: `--gamut-${stop}`, expr: fitSrgb(cand) });
  }

  // ---- Resolved surface color (public --gamut-bg prevents inlineSingleUse 4x expansion with 0 extra privates) ----
  const defaultSurf = `color-mix(in srgb,#0b0f19 calc(100%*${dk}),#fff)`;
  steps.push({
    name: '--gamut-bg',
    expr: col(`var(--gamut-surface,${defaultSurf})`, RGB.map((c) => `clamp(0,${c},1)`), S, '1'),
  });
  const bgRef = 'var(--gamut-bg)';

  // ---- Register (--gamut--rm-ap): 2-stage APCA solver (r=yText, g=yMuted, b=pole; 3 pow() total!) ----
  const bgP = pos(`${APCA_POLE_Y} - alpha`);
  const bgPow = col(`color(from ${bgRef} ${yAlphaRef})`, [
    `pow(max(.005,alpha),.56 + .09*${bgP})`,
    `${lcTxt}/114 + .062`,
    '0',
  ], S, `calc(.5 + .5*${bgP})`);
  const apReg = `${P}ap`;
  steps.push({
    name: apReg,
    expr: col(bgPow, [
      'clamp(0,pow(max(0,r + (4*alpha - 3)*g),1.896 - .283*alpha),1)',
      'clamp(0,pow(max(0,r + (4*alpha - 3)*max(.5883,g - .1316)),1.896 - .283*alpha),1)',
      '2*alpha - 1',
    ], S, '1'),
  });

  // ---- Semantic Surface & Border Tokens (seeded tint + automatic pole-aware elevation) ----
  const bgPole = pos('.7 - l');
  const surfaceStep = (dLight, dDark, chromaMul) => {
    const shifted = col(bgRef, [`l + ${n4(dLight)} + ${n4(dDark - dLight)}*${bgPole}`, 'a', 'b'], 'oklab', '1');
    const tint = col(sdRef, ['.5', `${n4(25 * chromaMul)}*l*a`, `${n4(25 * chromaMul)}*l*b`], 'oklab', '1');
    return clampSrgb(col(mix(shifted, tint, 'oklab'), ['2*l - .5', '2*a', '2*b'], 'oklab', '1'));
  };
  steps.push({ name: '--gamut-surface-1', expr: surfaceStep(-0.025, 0.045, 0.008) });
  steps.push({ name: '--gamut-surface-2', expr: surfaceStep(-0.060, 0.095, 0.014) });
  steps.push({ name: '--gamut-border',    expr: surfaceStep(-0.150, 0.190, 0.020) });

  // ---- Semantic Text & Muted Text via hardware oklab cbrt(yTarget) (0 projection stage!) ----
  const textTok = (ch, mul) => clampSrgb(mix(
    col(col(`var(${apReg})`, [ch, ch, ch], S, '1'), ['l', 'none', 'none'], 'oklab', '1'),
    col(sdRef, ['none', `${mul}*l*a`, `${mul}*l*b`], 'oklab', '1'),
    'oklab',
  ));
  steps.push({ name: '--gamut-text',       expr: textTok('r', '.4') });
  steps.push({ name: '--gamut-text-muted', expr: textTok('g', '.55') });

  // ---- Rich high-contrast gamut-fitted accent & accent-text (both clear 4-observer APCA >= 71, 0 extra pow()!) ----
  steps.push({
    name: '--gamut-accent',
    expr: fitSrgb(mix(
      col(sdRef, ['none', 'a', 'b'], 'oklab', '1'),
      col(col(`var(${apReg})`, ['b', 'b', 'b'], S, '1'), ['.45 + .43*l', 'none', 'none'], 'oklab', '1'),
      'oklab',
    )),
  });
  steps.push({
    name: '--gamut-accent-text',
    expr: col(`var(${apReg})`, ['.99 - .96*b', '.99 - .96*b', '.99 - .96*b'], 'srgb', '1'),
  });

  return compilePartClass({
    name: 'ramp',
    selector,
    registers: [
      { name: apReg, syntax: '<color>', initial: 'transparent', pin: true },
    ],
    steps,
    skipOutDecl: true,
    modifiers: [
      { selector: `${selector}-dark`, decls: [{ name: '--gamut-ramp-dark', expr: '1' }] },
      { selector: `${selector}-light`, decls: [{ name: '--gamut-ramp-dark', expr: '0' }] },
    ],
  });
}
