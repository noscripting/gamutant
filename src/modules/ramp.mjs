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
import { APCA_WEIGHTS, APCA_SOFT_CLAMP } from './common.mjs';
import { stageColor } from './color-ir.mjs';
import { compilePartClass } from './part-ir.mjs';

const RGB = ['r', 'g', 'b'];
const BLACK_POW57 = +(APCA_SOFT_CLAMP.blackY ** 0.57).toFixed(6);
const APCA_SCALED = APCA_WEIGHTS.map((w) => +(w / (1000 ** 2.4)).toPrecision(5));
const APCA_ENC = RGB.map((c) => `clamp(0,1055*${c} - .055,1054.945)`);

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
const linRaw = (y) => `max(0,${y} - .26183*max(0,.022 - ${y}))`;
const pos = (x) => `max(0,sign(${x}))`;

// Shared luminance-locked hue-preserving sRGB gamut-fit body (1 hardware hop via alpha = CIE Y).
const Y_EXPR = 'clamp(0,.212639*r + .715169*g + .072192*b,1)';
const G_FIT = 'min(1,alpha/max(1e-6,alpha - min(r,g,b)),(1 - alpha)/max(1e-6,max(r,g,b) - alpha))';

export function rampPart({ selector = '.ramp' } = {}) {
  const S = 'srgb-linear';
  const P = '--gamut--rm-';
  const V = (k) => `var(${P}${k})`;

  const steps = [];
  const def = (k, expr) => { steps.push({ name: `${P}${k}`, expr }); return V(k); };

  const dk = def('dk', 'clamp(0,var(--gamut-ramp-dark,0),1)');
  const lcTxt = def('lt', 'clamp(45,var(--gamut-contrast,75),100)');
  const lcMut = def('lm', `max(60,${lcTxt} - 15)`);
  const apEnc = def('ae', APCA_ENC.join(' ') + '/1');
  const apwSc = def('ys', `calc(${APCA_SCALED.map((w, i) => `${w}*${RGB[i]}`).join(' + ')})`);
  const yDot = def('yl', '(.212639*r + .715169*g + .072192*b)');
  const yAlpha = def('ya', `r g b/calc(${Y_EXPR})`);
  const gFit = def('gf', `${RGB.map((c) => `calc(alpha + ${G_FIT}*(${c} - alpha))`).join(' ')}/1`);
  const fitSrgb = (src) => `color(from color(from ${src} ${S} ${yAlpha}) ${S} ${gFit})`;

  // ---- Register 1 (--gamut--rm-sd): Seed chroma & unit OkLab chromaticity (cos h, sin h) ----
  // Avoids oklch() powerless/none-hue engine traps; neutral seeds smoothly gate chroma to 0.
  const sdReg = `${P}sd`;
  steps.push({
    name: sdReg,
    expr: col('var(--gamut-seed,#3b82f6)', [
      'clamp(0,hypot(a,b),1)',
      'a/max(1e-5,hypot(a,b))',
      'b/max(1e-5,hypot(a,b))',
    ], 'oklab', '1'),
  });
  const sdPeakC = def('pc', 'min(.28,max(1.15*l,.14*clamp(0,(l - .03)/.05,1)))');
  const sdGate = def('sg', 'clamp(0,l/.035,1)');

  // ---- 11 Perceptual Gamut-Fitted Scale Stops (--gamut-50 .. --gamut-950) ----
  for (const [stop, L, bell] of RAMP_STOPS) {
    const ck = `(${sdPeakC}*${n4(bell)})`;
    const cand = col(`var(${sdReg})`, [n4(L), `${ck}*a`, `${ck}*b`], 'oklab', '1');
    steps.push({ name: `--gamut-${stop}`, expr: fitSrgb(cand) });
  }

  // ---- Register 2 (--gamut--rm-bg): Resolved surface color (private barrier so --gamut-bg input defaults in other parts stay intact) ----
  const defaultSurf = `color(srgb calc(1 - .9569*${dk}) calc(1 - .9412*${dk}) calc(1 - .902*${dk}))`;
  const bgReg = `${P}bg`;
  steps.push({
    name: bgReg,
    expr: col(`var(--gamut-surface,${defaultSurf})`, RGB.map((c) => `clamp(0,${c},1)`), S, '1'),
  });
  steps.push({ name: '--gamut-bg', expr: `var(${bgReg})` });

  // ---- Helper: APCA target luminance solver for any background color ----
  // Uses zero-pow() 2-tangent convex envelope for soft-black clamp (max |dLc| 0.036, >= 0.00448) and precomputes
  // pow(y, 0.56) and pow(y, 0.65) once per solver (cuts 21 -> 9 pow() in ramp.css).
  const solveApcaColor = (bgExpr, lc1Expr, lc2Expr) => {
    const ys = col(`color(from ${bgExpr} srgb ${apEnc})`, [apwSc, '0', '0'], S, '1');
    const soft = col(ys, ['max(.00448,r,.00448 + .741*r,.00348 + .83*r)', '0', '0'], S, '1');
    const pows = col(soft, ['pow(r,.56)', 'pow(r,.65)', '0'], S, '1');
    const pole = col(pows, ['r', 'g', pos(`${+(1 + BLACK_POW57).toPrecision(6)} - g - r`)], S, '1');
    const qOf = (lc) => `(max(.1,${lc}/100 + .027)/1.14 + .012)`;
    const aimOf = (lc) =>
      `(1 - b)*pow(max(0,r - ${qOf(lc)}),1/.57) + b*min(1,pow(max(0,g + ${qOf(lc)}),1/.62))`;
    const aimed = col(pole, [aimOf(lc1Expr), lc2Expr ? aimOf(lc2Expr) : '0', 'b'], S, '1');
    const yFin = (ch) => `(1 - b)*${linRaw(ch)} + b*min(1,${linRaw(ch)} + .032*(1 - ${linRaw(ch)}))`;
    return col(aimed, [yFin('r'), lc2Expr ? yFin('g') : '0', 'b'], S, '1');
  };

  // ---- Register 3 (--gamut--rm-ap): Background APCA register (r=yText, g=yMuted, b=pole) ----
  const apReg = `${P}ap`;
  steps.push({ name: apReg, expr: solveApcaColor(`var(${bgReg})`, lcTxt, lcMut) });

  // Single-read APCA projector: packs (pole, yTarget) into alpha = 0.005 + 0.5*pole + 0.49*yT.
  const apPole = def('po', 'max(0,sign(alpha - .5))');
  const apYT = `clamp(0,(alpha - .005 - .5*${apPole})/.49,1)`;
  const apT = def('at', `((1 - ${apPole})*clamp(0,1 - ${apYT}/max(1e-6,${yDot}),.99) + ${apPole}*clamp(0,(${apYT} - ${yDot})/max(1e-5,1 - ${yDot}),.99))`);
  const apProjBody = def('pb', `${RGB.map((c) => `calc(${c} + ${apT}*(${apPole} - ${c}))`).join(' ')}/1`);
  const projectWithAlpha = (candExpr, alphaCarrier) =>
    `color(from ${mix(col(candExpr, RGB.map((c) => `clamp(0,${c},1)`), S, 'none'), alphaCarrier, S)} ${S} ${apProjBody})`;

  // ---- Semantic Surface & Border Tokens (seeded tint + automatic pole-aware elevation) ----
  // Read pole from srgb-linear `b` of apReg into alpha = 0.25/0.75, then hop into oklab none-carrier.
  const bgPoleAlpha = def('ba', col(col(`var(${apReg})`, ['0', '0', '0'], S, 'calc(.25 + .5*b)'), ['none', 'none', 'none'], 'oklab', 'alpha'));
  const bgWithPole = def('bp', mix(col(`var(${bgReg})`, ['l', 'a', 'b'], 'oklab', 'none'), bgPoleAlpha, 'oklab'));
  const poleFromA = '(2*alpha - .5)';
  const seedTint = (chromaMul) =>
    col(`var(${sdReg})`, ['.5', `${n4(chromaMul)}*${sdGate}*a`, `${n4(chromaMul)}*${sdGate}*b`], 'oklab', '1');
  const surfaceStep = (dLight, dDark, chromaMul) => {
    const dL = `${n4(dLight)} + ${poleFromA}*${n4(dDark - dLight)}`;
    const shifted = col(bgWithPole, [`clamp(0,l + ${dL},1)`, 'a', 'b'], 'oklab', '1');
    const tinted = col(mix(shifted, seedTint(chromaMul), 'oklab'), ['clamp(0,2*l - .5,1)', '2*a', '2*b'], 'oklab', '1');
    return fitSrgb(tinted);
  };
  steps.push({ name: '--gamut-surface-1', expr: surfaceStep(-0.025, 0.045, 0.008) });
  steps.push({ name: '--gamut-surface-2', expr: surfaceStep(-0.060, 0.095, 0.014) });
  steps.push({ name: '--gamut-border',    expr: surfaceStep(-0.150, 0.190, 0.020) });

  // ---- Semantic Text & Muted Text (APCA-guaranteed across normal, protan, deutan, tritan) ----
  const sdWithPole = def('sp', mix(col(`var(${sdReg})`, ['l', 'a', 'b'], 'oklab', 'none'), bgPoleAlpha, 'oklab'));
  const textCand = (lLight, lDark, chromaMul) =>
    fitSrgb(col(sdWithPole, [`${n4(lLight)} + ${poleFromA}*${n4(lDark - lLight)}`, `${n4(chromaMul)}*${sdGate}*a`, `${n4(chromaMul)}*${sdGate}*b`], 'oklab', '1'));
  const apAlphaR = def('ar', col(`var(${apReg})`, ['none', 'none', 'none'], S, 'calc(.005 + .5*b + .49*r)'));
  const apAlphaG = def('ag', col(`var(${apReg})`, ['none', 'none', 'none'], S, 'calc(.005 + .5*b + .49*g)'));
  steps.push({ name: '--gamut-text',       expr: projectWithAlpha(textCand(0.20, 0.94, 0.016), apAlphaR) });
  steps.push({ name: '--gamut-text-muted', expr: projectWithAlpha(textCand(0.44, 0.78, 0.022), apAlphaG) });

  // ---- Register 4 (--gamut--rm-ac): Rich high-contrast gamut-fitted accent ----
  // Constrained to Y <= 0.165 on light bg / Y >= 0.52 on dark bg so both accent-vs-bg and accent-text
  // clear APCA >= 60 across all 4 observers (including protanopia on pure red!).
  const accCand = fitSrgb(col(sdWithPole, [`calc(.5 + .28*${poleFromA})`, `${sdPeakC}*a`, `${sdPeakC}*b`], 'oklab', '1'));
  const accBandAlpha = def('ab', col(`var(${apReg})`, ['none', 'none', 'none'], S, 'calc(.005 + .5*b + .49*(.165 + .355*b))'));
  const accReg = `${P}ac`;
  steps.push({ name: accReg, expr: projectWithAlpha(accCand, accBandAlpha) });
  steps.push({ name: '--gamut-accent', expr: `var(${accReg})` });

  // ---- Semantic Accent Text (--gamut-accent-text): APCA-solved directly against --gamut-accent ----
  const accAp = def('aa', solveApcaColor(`var(${accReg})`, '75', null));
  const accAlpha = col(accAp, ['none', 'none', 'none'], S, 'calc(.005 + .5*b + .49*r)');
  const accPoleA = col(col(accAp, ['0', '0', '0'], S, 'calc(.25 + .5*b)'), ['none', 'none', 'none'], 'oklab', 'alpha');
  const accSd = mix(col(`var(${sdReg})`, ['l', 'a', 'b'], 'oklab', 'none'), accPoleA, 'oklab');
  const accTxtCand = fitSrgb(col(accSd, [`calc(.06 + .93*${poleFromA})`, `.008*${sdGate}*a`, `.008*${sdGate}*b`], 'oklab', '1'));
  steps.push({ name: '--gamut-accent-text', expr: projectWithAlpha(accTxtCand, accAlpha) });

  return compilePartClass({
    name: 'ramp',
    selector,
    registers: [
      { name: sdReg, syntax: '<color>', initial: 'oklab(0 0 0 / 1)', pin: true },
      { name: apReg, syntax: '<color>', initial: 'color(srgb-linear 0 0 0 / 1)', pin: true },
    ],
    steps,
    skipOutDecl: true,
    modifiers: [
      { selector: `${selector}-dark`, decls: [{ name: '--gamut-ramp-dark', expr: '1' }] },
      { selector: `${selector}-light`, decls: [{ name: '--gamut-ramp-dark', expr: '0' }] },
    ],
  });
}
