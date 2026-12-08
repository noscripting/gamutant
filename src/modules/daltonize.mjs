// Perceptual CVD Daltonization (.daltonize -> .gamut-daltonize)
// and Wide-Gamut Helmholtz-Kohlrausch + Simultaneous-Contrast Crispness Compensation (.crisp -> .gamut-crisp).
// Both run on ONE CSS element with 0 JS, 0 @container, 0 @font-face, 0 animations, 0 if(),
// and 1 <color> @property (--gamut-out) across Chrome 158, WebKit 26.4, and Firefox 161.
import { MACHADO_MATRICES as MACHADO, mul3x3, matVec3 } from './common.mjs';
import { compilePartClass } from './part-ir.mjs';

const RGB = ['r', 'g', 'b'];
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const n4 = (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(4)).replace(/^(-?)0\./, '$1.'));

// Opponent-channel Daltonization error projection matrices E_proj:
//   sim = rgb + sev * (M_cvd - I) * rgb
//   err = rgb - sim = sev * (I - M_cvd) * rgb
//   out = clamp(rgb + strength * E_proj * err) = clamp(rgb + k * D_type * rgb)
// where D_type = E_proj * (I - M_cvd) has exact row-sum 0 -> 100% neutral-gray invariance!
export const DALTONIZE_PROJECTIONS = Object.freeze({
  protan: Object.freeze([[0, 0, 0], [-0.35, 0, 0], [1.05, 0, 0]]),
  deutan: Object.freeze([[0.45, 0, 0], [0, -0.35, 0], [1.15, -0.35, 0]]),
  tritan: Object.freeze([[0, 0, 0.95], [0, 0, -0.85], [0, 0, 0]]),
});

const subFromI = (M) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? 1 : 0) - M[i][j]));

export const DALTONIZE_DELTA = Object.freeze({
  protan: Object.freeze(mul3x3(DALTONIZE_PROJECTIONS.protan, subFromI(MACHADO.protan))),
  deutan: Object.freeze(mul3x3(DALTONIZE_PROJECTIONS.deutan, subFromI(MACHADO.deutan))),
  tritan: Object.freeze(mul3x3(DALTONIZE_PROJECTIONS.tritan, subFromI(MACHADO.tritan))),
});

export const DALTONIZE_TYPES = Object.freeze(['protan', 'deutan', 'tritan']);

export function evalDaltonizeJs(linRgb, type = 'protan', { severity = 1, strength = 0.7 } = {}) {
  const D = DALTONIZE_DELTA[type] ?? DALTONIZE_DELTA.protan;
  const k = clamp01(severity) * clamp01(strength);
  const delta = matVec3(D, linRgb.map(clamp01));
  return [0, 1, 2].map((i) => clamp01(linRgb[i] + k * delta[i]));
}

function deltaRowExpr(row, kVar, ch) {
  const terms = [];
  for (let j = 0; j < 3; j++) {
    const v = +row[j].toFixed(4);
    if (Math.abs(v) < 1e-9) continue;
    const t = `${n4(Math.abs(v))}*${RGB[j]}`;
    if (!terms.length) terms.push(v < 0 ? `-${t}` : t);
    else terms.push(v < 0 ? `- ${t}` : `+ ${t}`);
  }
  if (!terms.length) return `clamp(0,${ch},1)`;
  return `clamp(0,${ch} + ${kVar}*(${terms.join(' ')}),1)`;
}

function daltonizeMacro(type, kVar) {
  return DALTONIZE_DELTA[type].map((row, i) => deltaRowExpr(row, kVar, RGB[i])).join(' ') + '/alpha';
}

/**
 * Pure-CSS Machado/LMS opponent-channel Daltonization (.daltonize -> .gamut-daltonize).
 * Inputs:  --gamut-in (<color>, default #dc2626), --gamut-severity (0..1, default 1), --gamut-strength (0..1, default 0.7)
 * Modes:   default protan; modifiers .daltonize-protan / .daltonize-deutan / .daltonize-tritan (0 @container)
 * Output:  --gamut-out (<color>)
 */
export function daltonizePart({ selector = '.daltonize' } = {}) {
  const P = '--gamut--dz-';
  const kVar = `var(${P}k)`;
  const steps = [
    { name: `${P}k`, expr: 'clamp(0,var(--gamut-severity,1),1)*clamp(0,var(--gamut-strength,.7),1)' },
    { name: `${P}m`, expr: daltonizeMacro('protan', kVar) },
  ];
  const modifiers = [
    { selector: `${selector}-protan, ${selector}.daltonize-protan`, decls: [{ name: `${P}m`, expr: daltonizeMacro('protan', kVar) }] },
    { selector: `${selector}-deutan, ${selector}.daltonize-deutan`, decls: [{ name: `${P}m`, expr: daltonizeMacro('deutan', kVar) }] },
    { selector: `${selector}-tritan, ${selector}.daltonize-tritan`, decls: [{ name: `${P}m`, expr: daltonizeMacro('tritan', kVar) }] },
  ];
  return compilePartClass({
    name: 'daltonize',
    selector,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    steps,
    outExpr: `color(from color(from var(--gamut-in,#dc2626) srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/alpha) srgb-linear var(${P}m))`,
    modifiers,
  });
}

/**
 * JS oracle for .gamut-crisp: Helmholtz-Kohlrausch (Fairchild-Pirrotta / Nayatani) lightness
 * compensation + simultaneous-contrast separation boost against optional bgLab.
 */
export function evalCrispJs(inLab, { bgLab = null, amount = 1 } = {}) {
  const amt = Math.max(0, Math.min(2, amount));
  const [L, a, b] = inLab;
  const C = Math.hypot(a, b);
  const cSafe = Math.max(1e-5, C);
  const ua = a / cSafe;
  const ub = b / cSafe;
  // Two-lobe Nayatani/Fairchild-Pirrotta H-K hue factor: min at yellow (~102deg), peak at blue/purple/red
  const fHk = Math.max(0.12, Math.min(1.0, 0.48 + 0.34 * Math.abs(ua) - 0.36 * ub));
  const dLhk = 0.22 * amt * (C ** 1.25) * fHk;
  let dLsc = 0;
  let cMul = 1;
  if (bgLab) {
    const dL = L - bgLab[0];
    const dir = dL >= 0 ? 1 : -1;
    // Simultaneous-contrast crispness: when high-chroma color sits near bg lightness, push L away from bg
    dLsc = dir * 0.45 * amt * C * Math.max(0, 0.35 - Math.abs(dL));
    cMul = 1 + 0.08 * amt * Math.max(0, 0.35 - Math.abs(dL));
  }
  const lOut = clamp01(L - dLhk + dLsc);
  return [lOut, a * cMul, b * cMul];
}

/**
 * Wide-gamut Helmholtz-Kohlrausch & simultaneous-contrast crispness compensation (.crisp -> .gamut-crisp).
 * Inputs:  --gamut-in (<color>, default #ef4444), --gamut-bg (<color>, optional), --gamut-amount (0..2, default 1)
 * Output:  --gamut-out (<color>)
 */
export function crispPart({ selector = '.crisp' } = {}) {
  const P = '--gamut--cr-';
  const V = (k) => `var(${P}${k})`;
  const amt = V('am');
  const C = 'hypot(a,b)';
  const cSafe = `max(1e-5,${C})`;
  const fHk = `clamp(.12,.48 + .34*abs(a/${cSafe}) - .36*(b/${cSafe}),1)`;
  const dLhk = `(.22*${amt}*pow(${C},1.25)*${fHk})`;
  // Optional --gamut-bg packed into carrier alpha: 0.01 when transparent/omitted, 0.02 + 0.97*L_bg when opaque.
  const bgCar = `oklab(from var(--gamut-bg,transparent) none none none/calc(.01 + alpha*(.01 + .97*l)))`;
  const inLab = `oklab(from var(--gamut-in,#ef4444) l a b/none)`;
  const joined = `color-mix(in oklab,${inLab},${bgCar})`;
  const bgOn = 'max(0,sign(alpha - .015))';
  const lBg = 'clamp(0,(alpha - .02)/.97,1)';
  const dL = `(l - ${lBg})`;
  const dir = `(2*max(0,sign(${dL} + 1e-6)) - 1)`;
  const nearBg = `(${bgOn}*max(0,.35 - abs(${dL})))`;
  const dLsc = `(${dir}*.45*${amt}*${C}*${nearBg})`;
  const cMul = `(1 + .08*${amt}*${nearBg})`;
  const crispOk = `oklab(from ${joined} clamp(0,l - ${dLhk} + ${dLsc},1) calc(a*${cMul}) calc(b*${cMul})/1)`;
  // Preserve input alpha via 1 none-alpha carrier mix (keeping alpha > 0 safe when alpha = 0 -> transparent).
  const outExpr = `color-mix(in oklab,oklab(from ${crispOk} l a b/none),oklab(from var(--gamut-in,#ef4444) none none none/alpha))`;

  return compilePartClass({
    name: 'crisp',
    selector,
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    steps: [
      { name: `${P}am`, expr: 'clamp(0,var(--gamut-amount,1),2)' },
    ],
    outExpr,
  });
}
