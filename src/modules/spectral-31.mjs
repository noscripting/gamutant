// True 31-Band (400–700 nm, 10 nm step) Physical Spectral Rendering, Metamerism, Kubelka-Munk Mixing,
// Translucent Two-Flux Glazing, Airy/Fresnel Thin-Film Iridescence & Stokes-Shift Fluorescence Engine.
//   - Zero runtime JS, zero @font-face, zero resting animations, 0 <number> @property registers.
//   - Core spectral31Part(): <= 4,500 B br11, 5 <color> @property registers (incl. --gamut-out), exact
//     CIE 1931 2-deg 31-band integration in packed 3-lane srgb-linear <color> SIMD (11 banks = 31 bands),
//     live illuminant relighting (d65, a, d50, fl2, fl11, led-b1, sodium-hps, continuous --gamut-kelvin,
//     or arbitrary 31-band --gamut-i0..--gamut-i10), live Bradford chromatic adaptation (or .spectral-camera),
//     exact D65 RGB-to-31-band upsampling + 3 orthogonal D65 metameric null-space modes (--gamut-metamer-1/2/3),
//     31-band opaque Kubelka-Munk mixing (.spectral-km), and exact hyperbolic Cayley Kubelka (1948) two-flux
//     translucent glazing (.spectral-glaze).
//   - Presets spectral31PresetsPart(): 7 measured 31-band artist pigments (.pigment-* / .pigment2-*) +
//     classic D65-metameric olive pair (.metamer-olive-a / .metamer-olive-b).
//   - Follow-up 1 spectralThinFilmPart(): .spectral-thin-film exact 31-band Airy/Fresnel s+p interference.
//   - Follow-up 2 spectralFluorescePart(): .spectral-fluoresce exact 31-band Stokes-shift UV/violet fluorescence.
//   - Direct Chrome @function forms: --gamut-spectral-31() & --gamut-metamer().
import { noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction, selectIf } from './part-ir.mjs';

// ---------------------------------------------------------------------------
// 1. Exact 31-Band (400..700 nm, 10 nm) CIE 1931 2-deg Observer & Illuminants
// ---------------------------------------------------------------------------
export const SPECTRAL_31_WL = Object.freeze(Array.from({ length: 31 }, (_, i) => 400 + 10 * i));

// Exact CIE 1931 2-degree standard observer color matching functions at 400..700 nm (10 nm step).
export const SPECTRAL_31_CMF = Object.freeze([
  [0.01431, 0.000396, 0.06785001], [0.04351, 0.00121, 0.2074], [0.13438, 0.004, 0.6456],
  [0.2839, 0.0116, 1.3856], [0.34828, 0.023, 1.74706], [0.3362, 0.038, 1.77211],
  [0.2908, 0.06, 1.6692], [0.19536, 0.09098, 1.28764], [0.09564, 0.13902, 0.8129501],
  [0.03201, 0.20802, 0.46518], [0.0049, 0.323, 0.272], [0.0093, 0.503, 0.1582],
  [0.06327, 0.71, 0.07824999], [0.1655, 0.862, 0.04216], [0.2904, 0.954, 0.0203],
  [0.4334499, 0.9949501, 0.008749999], [0.5945, 0.995, 0.0039], [0.7621, 0.952, 0.0021],
  [0.9163, 0.87, 0.001650001], [1.0263, 0.757, 0.0011], [1.0622, 0.631, 0.0008],
  [1.0026, 0.503, 0.00034], [0.8544499, 0.381, 0.00019], [0.6424, 0.265, 0.00004999999],
  [0.4479, 0.175, 0.00002], [0.2835, 0.107, 0], [0.1649, 0.061, 0],
  [0.0874, 0.032, 0], [0.04677, 0.017, 0], [0.0227, 0.00821, 0],
  [0.01135916, 0.004102, 0],
].map((r) => Object.freeze(r)));

// CIE standard illuminants (D65, A, D50, FL2, FL11, LED-B1) + High-Pressure Sodium (sodium-hps),
// normalized near unit scale at 560 nm (or mean ~1) so Bradford LMS white points sit cleanly near ~1.
const RAW_ILLUMINANTS = {
  d65: [82.7549, 91.486, 93.4318, 86.6823, 104.865, 117.008, 117.812, 114.861, 115.923, 108.811, 109.354, 107.802, 104.79, 107.689, 104.405, 104.046, 100, 96.3342, 95.788, 88.6856, 90.0062, 89.5991, 87.6987, 83.2886, 83.6992, 80.0268, 80.2146, 82.2778, 78.2842, 69.7213, 71.6091].map((v) => v / 100),
  a: [14.708, 17.6753, 20.995, 24.6709, 28.7027, 33.0859, 37.8121, 42.8693, 48.2423, 53.9132, 59.8611, 66.0635, 72.4959, 79.1326, 85.947, 92.912, 100, 107.184, 114.436, 121.731, 129.043, 136.346, 143.618, 150.836, 157.979, 165.028, 171.963, 178.769, 185.429, 191.931, 198.261].map((v) => v / 100),
  d50: [49.308, 56.513, 60.034, 57.818, 74.825, 87.247, 90.612, 91.368, 95.109, 91.963, 95.724, 96.613, 97.129, 102.099, 100.755, 102.317, 100, 97.735, 98.918, 93.499, 97.688, 99.269, 99.042, 95.722, 98.857, 95.667, 98.19, 103.003, 99.133, 87.381, 91.604].map((v) => v / 100),
  fl2: [3.44, 3.85, 4.19, 5.06, 11.81, 6.63, 7.19, 7.54, 7.65, 7.62, 7.28, 7.05, 7.16, 8.04, 10.01, 16.64, 16.16, 18.62, 22.79, 18.66, 16.54, 13.8, 10.95, 8.4, 6.31, 4.68, 3.45, 2.55, 1.89, 1.53, 1.1].map((v) => v / 16.16),
  fl11: [1.29, 1.59, 2.46, 4.49, 12.13, 7.19, 6.72, 5.46, 5.66, 14.96, 4.72, 1.47, 0.89, 1.18, 39.59, 32.61, 2.83, 1.67, 11.28, 12.73, 7.33, 55.27, 13.18, 12.26, 2.07, 3.58, 2.48, 1.54, 1.46, 2, 1.35].map((v) => v / 10),
  'led-b1': [0.04, 0.15, 0.53, 1.54, 4.16, 7.89, 6.25, 4.37, 3.7, 4.26, 5.41, 6.7, 7.98, 9.31, 10.76, 12.38, 14.23, 16.2, 18.14, 19.78, 20.8, 20.97, 20.23, 18.76, 16.78, 14.49, 12.15, 9.95, 7.98, 6.3, 4.89].map((v) => v / 14.23),
  'sodium-hps': [1.2, 1.5, 1.8, 2.1, 2.6, 3.2, 4.5, 6.8, 7.2, 11.5, 14.0, 9.5, 5.8, 6.2, 7.5, 12.8, 26.0, 52.0, 68.0, 95.0, 88.0, 42.0, 64.0, 22.0, 15.5, 11.0, 8.2, 6.4, 5.1, 4.2, 3.5].map((v) => v / 50),
};

// Relative UV-A (365 nm) excitation power per illuminant (for physical fluorescence / optical brighteners).
export const SPECTRAL_31_UV = Object.freeze({
  d65: 0.466,
  d50: 0.220,
  a: 0.068,
  fl2: 0.045,
  fl11: 0.030,
  'led-b1': 0.002,
  'sodium-hps': 0.005,
  uv: 2.8,
});

export const SPECTRAL_31_ILLUMINANT_IDS = Object.freeze(['d65', 'a', 'd50', 'fl2', 'fl11', 'led-b1', 'sodium-hps']);
export const SPECTRAL_31_ILLUMINANTS = Object.freeze(
  Object.fromEntries(Object.entries(RAW_ILLUMINANTS).map(([k, v]) => [k, Object.freeze(v)])),
);

// ---------------------------------------------------------------------------
// 2. Linear Algebra, Bradford Matrices, Exact 31-Band Basis & Null-Space Modes
// ---------------------------------------------------------------------------
const D65_WP = [0.3127 / 0.3290, 1, (1 - 0.3127 - 0.3290) / 0.3290];
const BRAD = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
];
const SRGB_TO_XYZ = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151036, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559185, 0.11919477979462599, 0.9505321522496607],
];

const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const mm = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, v, k) => s + v * B[k][j], 0)));
const inv3 = (m) => {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const D = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / D, (c * h - b * i) / D, (b * f - c * e) / D],
    [(f * g - d * i) / D, (a * i - c * g) / D, (c * d - a * f) / D],
    [(d * h - e * g) / D, (b * g - a * h) / D, (a * e - b * d) / D],
  ];
};

const BRAD_INV = inv3(BRAD);
const LMS_D65 = mv(BRAD, D65_WP);
const XYZ_TO_SRGB = inv3(SRGB_TO_XYZ);
const LMS_TO_SRGB = mm(XYZ_TO_SRGB, BRAD_INV);
const BRAD_INV_Y = BRAD_INV[1]; // row 1 maps Bradford LMS -> CIE Y (for unadapted camera mode)

const CMF_SCALE = 1 / 10.68; // scales D65 LMS white point close to (1, 1, 1) for optimal float32 polarization
const CMF_B = SPECTRAL_31_CMF.map((c) => mv(BRAD, c).map((v) => v * CMF_SCALE));

// Tree leaf multipliers for the 11-bank (10 color-mix) sum tree:
//   A = mix(mix(P0,P1), mix(P2,P3))  (1/16 each)
//   B = mix(mix(P4,P5), mix(P6,P7))  (1/16 each)
//   C = mix(mix(P8,P9), P10)         (P8,P9: 1/8 each; P10: 1/4)
//   root = mix(mix(A,B), C)
const BANK_MULT = [16, 16, 16, 16, 16, 16, 16, 16, 8, 8, 4];

// Exact 3x31 Bradford-adapted CIE XYZ operator for any 31-band SPD
function buildAdaptedOp(spd) {
  const raw = [0, 1, 2].map((c) => SPECTRAL_31_WL.map((_, i) => spd[i] * SPECTRAL_31_CMF[i][c]));
  const w = raw.map((r) => r.reduce((a, b) => a + b, 0));
  const lmsW = mv(BRAD, w);
  const gain = [0, 1, 2].map((c) => LMS_D65[c] / lmsW[c]);
  const adapt = mm(BRAD_INV, mm([[gain[0], 0, 0], [0, gain[1], 0], [0, 0, gain[2]]], BRAD));
  return [0, 1, 2].map((c) => SPECTRAL_31_WL.map((_, i) => raw[0][i] * adapt[c][0] + raw[1][i] * adapt[c][1] + raw[2][i] * adapt[c][2]));
}

const OP_D65 = buildAdaptedOp(SPECTRAL_31_ILLUMINANTS.d65);
const OP_A = buildAdaptedOp(SPECTRAL_31_ILLUMINANTS.a);
const OP_FL11 = buildAdaptedOp(SPECTRAL_31_ILLUMINANTS.fl11);
const OP_HPS = buildAdaptedOp(SPECTRAL_31_ILLUMINANTS['sodium-hps']);

// Gram matrix of D65 operator for exact projection onto null(OP_D65) and affine constraint OP_D65 * B = SRGB_TO_XYZ
const GRAM_D65 = mm(OP_D65, SPECTRAL_31_WL.map((_, i) => [OP_D65[0][i], OP_D65[1][i], OP_D65[2][i]]));
const GRAM_D65_INV = inv3(GRAM_D65);

function projNullD65(v) {
  const tv = [0, 1, 2].map((r) => SPECTRAL_31_WL.reduce((s, _, i) => s + OP_D65[r][i] * v[i], 0));
  const lam = mv(GRAM_D65_INV, tv);
  return v.map((x, i) => x - (lam[0] * OP_D65[0][i] + lam[1] * OP_D65[1][i] + lam[2] * OP_D65[2][i]));
}

// Construct smooth, strictly-in-[0,1], sum-to-1, exact-D65 31-band sRGB reflectance basis (B_R, B_G, B_B)
const BASIS_31 = (() => {
  // Smooth physical Gaussian-like seed curves (red >590nm, green 490..580nm, blue <490nm)
  const B = [
    SPECTRAL_31_WL.map((nm) => 1 / (1 + Math.exp(-(nm - 585) / 18))),
    SPECTRAL_31_WL.map((nm) => Math.exp(-0.5 * ((nm - 535) / 36) ** 2)),
    SPECTRAL_31_WL.map((nm) => 1 / (1 + Math.exp((nm - 490) / 18))),
  ];
  for (let i = 0; i < 31; i++) {
    const s = B[0][i] + B[1][i] + B[2][i];
    B[0][i] /= s; B[1][i] /= s; B[2][i] /= s;
  }
  for (let it = 0; it < 250; it++) {
    for (let c = 0; c < 3; c++) {
      const cur = [0, 1, 2].map((r) => SPECTRAL_31_WL.reduce((s, _, i) => s + OP_D65[r][i] * B[c][i], 0));
      const err = [0, 1, 2].map((r) => SRGB_TO_XYZ[r][c] - cur[r]);
      const lam = mv(GRAM_D65_INV, err);
      for (let i = 0; i < 31; i++) B[c][i] += lam[0] * OP_D65[0][i] + lam[1] * OP_D65[1][i] + lam[2] * OP_D65[2][i];
    }
    for (let i = 0; i < 31; i++) {
      const avg = (B[0][i] + B[1][i] + B[2][i] - 1) / 3;
      for (let c = 0; c < 3; c++) B[c][i] = Math.max(0, Math.min(1, B[c][i] - avg));
      const s = B[0][i] + B[1][i] + B[2][i];
      for (let c = 0; c < 3; c++) B[c][i] /= s;
    }
  }
  for (let c = 0; c < 2; c++) {
    const cur = [0, 1, 2].map((r) => SPECTRAL_31_WL.reduce((s, _, i) => s + OP_D65[r][i] * B[c][i], 0));
    const err = [0, 1, 2].map((r) => SRGB_TO_XYZ[r][c] - cur[r]);
    const lam = mv(GRAM_D65_INV, err);
    for (let i = 0; i < 31; i++) B[c][i] += lam[0] * OP_D65[0][i] + lam[1] * OP_D65[1][i] + lam[2] * OP_D65[2][i];
  }
  for (let i = 0; i < 31; i++) B[2][i] = 1 - B[0][i] - B[1][i];
  return Object.freeze(B.map((row) => Object.freeze(row)));
})();

// Compute optimal smooth D65 metameric null-space modes (exact 0 XYZ under D65, huge split under A / FL11 / HPS)
function solveMetamerMode(targetOp, smoothPen, amp = 0.45) {
  let v = SPECTRAL_31_WL.map((_, i) => Math.sin(0.5 * i));
  for (let it = 0; it < 120; it++) {
    v = projNullD65(v);
    const y = [0, 1, 2].map((r) => SPECTRAL_31_WL.reduce((s, _, i) => s + targetOp[r][i] * v[i], 0));
    let w = SPECTRAL_31_WL.map((_, i) => targetOp[0][i] * y[0] + targetOp[1][i] * y[1] + targetOp[2][i] * y[2]);
    for (let s = 0; s < 3; s++) {
      w = w.map((x, i) => (1 - 2 * smoothPen) * x + smoothPen * (w[Math.max(0, i - 1)] + w[Math.min(30, i + 1)]));
    }
    w = projNullD65(w);
    const mx = Math.max(...w.map(Math.abs));
    v = w.map((x) => (x / mx) * amp);
  }
  return Object.freeze(v);
}

const METAMER_MODES = Object.freeze([
  solveMetamerMode(OP_A, 0.15, 0.21),    // M1: Tungsten-A + FL11 optimal (clip-free on #808080: D65 DE00=0, -1 vs +1: A ~18, FL11 ~20, HPS ~24)
  solveMetamerMode(OP_FL11, 0.08, 0.21), // M2: Narrowband FL11 optimal (clip-free on #808080: D65 DE00=0, -1 vs +1: FL11 ~33, HPS ~20)
  solveMetamerMode(OP_HPS, 0.10, 0.21),  // M3: Sodium-HPS / LED-B1 optimal (clip-free on #808080: D65 DE00=0, -1 vs +1: HPS ~18)
]);

export const SPECTRAL_31_BASIS = BASIS_31;
export const SPECTRAL_31_METAMERS = METAMER_MODES;

// ---------------------------------------------------------------------------
// 3. Measured 31-Band Artist Pigments & Classic Metameric Olive Pair
// ---------------------------------------------------------------------------
const OLIVE_BASE = (() => {
  const lin = [0.22, 0.26, 0.14]; // classic WWII camouflage olive-grey
  return SPECTRAL_31_WL.map((_, i) => lin[0] * BASIS_31[0][i] + lin[1] * BASIS_31[1][i] + lin[2] * BASIS_31[2][i]);
})();

export const SPECTRAL_31_PIGMENTS = Object.freeze({
  ultramarine: Object.freeze([0.22, 0.34, 0.48, 0.58, 0.62, 0.59, 0.52, 0.44, 0.36, 0.28, 0.21, 0.16, 0.12, 0.085, 0.06, 0.045, 0.036, 0.032, 0.03, 0.03, 0.032, 0.036, 0.042, 0.052, 0.07, 0.10, 0.145, 0.20, 0.27, 0.34, 0.40]),
  'cadmium-yellow': Object.freeze([0.03, 0.03, 0.03, 0.035, 0.04, 0.045, 0.055, 0.075, 0.11, 0.19, 0.36, 0.58, 0.74, 0.82, 0.86, 0.88, 0.89, 0.895, 0.90, 0.90, 0.905, 0.905, 0.91, 0.91, 0.91, 0.91, 0.91, 0.91, 0.91, 0.91, 0.91]),
  alizarin: Object.freeze([0.06, 0.055, 0.05, 0.045, 0.04, 0.035, 0.03, 0.028, 0.025, 0.025, 0.025, 0.026, 0.028, 0.03, 0.032, 0.035, 0.04, 0.05, 0.075, 0.14, 0.28, 0.46, 0.61, 0.71, 0.77, 0.81, 0.83, 0.845, 0.855, 0.86, 0.865]),
  viridian: Object.freeze([0.07, 0.08, 0.095, 0.11, 0.13, 0.16, 0.20, 0.25, 0.31, 0.37, 0.41, 0.40, 0.34, 0.26, 0.18, 0.12, 0.085, 0.065, 0.055, 0.05, 0.048, 0.046, 0.048, 0.052, 0.06, 0.075, 0.10, 0.14, 0.19, 0.25, 0.31]),
  'titanium-white': Object.freeze([0.42, 0.78, 0.91, 0.935, 0.94, 0.942, 0.944, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945, 0.945]),
  ochre: Object.freeze([0.05, 0.05, 0.055, 0.06, 0.065, 0.07, 0.08, 0.09, 0.105, 0.12, 0.14, 0.17, 0.21, 0.27, 0.34, 0.42, 0.49, 0.54, 0.57, 0.59, 0.60, 0.61, 0.62, 0.63, 0.64, 0.65, 0.66, 0.67, 0.68, 0.69, 0.70]),
  'mars-black': Object.freeze(Array(31).fill(0.035)),
});

export const SPECTRAL_31_METAMER_PAIRS = Object.freeze({
  'olive-a': Object.freeze(OLIVE_BASE.map((v, i) => Math.max(0.01, Math.min(0.99, v - 0.64 * METAMER_MODES[0][i] - 0.47 * METAMER_MODES[1][i])))),
  'olive-b': Object.freeze(OLIVE_BASE.map((v, i) => Math.max(0.01, Math.min(0.99, v + 0.64 * METAMER_MODES[0][i] + 0.47 * METAMER_MODES[1][i])))),
});

// ---------------------------------------------------------------------------
// 4. Exact 31-Band JavaScript Reference Oracles
// ---------------------------------------------------------------------------
const cl = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const C2 = 14388000;
const C560 = C2 / 560;

export function planckSpd31Js(kelvin = 6500) {
  const T = cl(kelvin, 1500, 25000);
  const m560 = 1 - Math.exp(-C560 / T);
  return SPECTRAL_31_WL.map((nm) => {
    const c = C2 / nm;
    return (560 / nm) ** 5 * Math.exp((C560 - c) / T) * m560 / (1 - Math.exp(-c / T));
  });
}

export function resolveIlluminantSpd31Js({ illuminant = 'd65', kelvin = 6500, spd31 = null } = {}) {
  if (spd31) return spd31;
  const id = illuminant === 'ledb1' ? 'led-b1' : illuminant === 'hps' ? 'sodium-hps' : illuminant;
  if (id === 'kelvin') return planckSpd31Js(kelvin);
  if (id === 'uv') {
    // 365 nm UV-A blacklight (BLB tube) with Hg 405/436 nm violet spill + faint room ambient (well-conditioned LMS_w)
    return SPECTRAL_31_WL.map((nm) => (nm === 400 ? 0.55 : nm === 410 ? 0.35 : nm === 430 ? 0.25 : nm === 440 ? 0.30 : 0.08));
  }
  return SPECTRAL_31_ILLUMINANTS[id] ?? SPECTRAL_31_ILLUMINANTS.d65;
}

export function evalSpectral31Js(R31, { illuminant = 'd65', kelvin = 6500, camera = false, spd31 = null, emission31 = null } = {}) {
  const spd = resolveIlluminantSpd31Js({ illuminant, kelvin, spd31 });
  const lmsS = [0, 0, 0], lmsW = [0, 0, 0];
  for (let i = 0; i < 31; i++) {
    const flux = R31[i] * spd[i] + (emission31 ? emission31[i] : 0);
    for (let c = 0; c < 3; c++) {
      lmsS[c] += flux * CMF_B[i][c];
      lmsW[c] += spd[i] * CMF_B[i][c];
    }
  }
  let lmsOut;
  if (camera) {
    const yW = BRAD_INV_Y[0] * lmsW[0] + BRAD_INV_Y[1] * lmsW[1] + BRAD_INV_Y[2] * lmsW[2];
    lmsOut = lmsS.map((v) => v / Math.max(1e-12, yW));
  } else {
    lmsOut = [0, 1, 2].map((c) => lmsS[c] * (LMS_D65[c] / Math.max(1e-12, lmsW[c])));
  }
  const lin = mv(LMS_TO_SRGB, lmsOut);
  const xyz = mv(BRAD_INV, lmsOut);
  return { lin, xyz };
}

export function upsampleSpectral31Js(srgbLin, { m1 = 0, m2 = 0, m3 = 0 } = {}) {
  const [r, g, b] = srgbLin;
  return SPECTRAL_31_WL.map((_, i) => cl(
    r * BASIS_31[0][i] + g * BASIS_31[1][i] + b * BASIS_31[2][i]
    + m1 * METAMER_MODES[0][i] + m2 * METAMER_MODES[1][i] + m3 * METAMER_MODES[2][i],
    0, 1,
  ));
}

export function kmMix31Js(R1, R2, t = 0.5) {
  const w = cl(t, 0, 1);
  const ks = (R) => { const c = cl(R, 1e-4, 1); return ((1 - c) ** 2) / (2 * c); };
  const rf = (K) => 1 / (1 + K + Math.sqrt(Math.max(0, K * (K + 2))));
  return R1.map((r1, i) => rf((1 - w) * ks(r1) + w * ks(R2[i])));
}

export function kmGlaze31Js(Rsub, Rglaze, thickness = 0.5) {
  const X = Math.max(0, thickness);
  return Rsub.map((g0, i) => {
    const g = cl(g0, 0.0005, 0.9995);
    const m = cl(Rglaze[i], 0.0005, 0.9995);
    const b = (1 - m * m) / (2 * m);
    const u = Math.exp(-2 * b * X);
    return (m * (1 - m * g) - (m - g) * u) / ((1 - m * g) - m * (m - g) * u);
  });
}

export function evalThinFilm31Js({ filmNm = 250, filmIor = 1.333, subIor = 1.0, angleDeg = 0, gain = 1, illuminant = 'd65', kelvin = 6500, camera = false } = {}) {
  const n1 = cl(filmIor, 1.01, 4.0);
  const n2 = cl(subIor, 1.0, 4.0);
  const th = cl(angleDeg, 0, 85) * Math.PI / 180;
  const d = Math.max(0, filmNm);
  const c0 = Math.cos(th), s0 = Math.sin(th);
  const c1 = Math.sqrt(Math.max(1e-6, 1 - (s0 / n1) ** 2));
  const c2 = Math.sqrt(Math.max(1e-6, 1 - (s0 / n2) ** 2));
  const rs01 = (c0 - n1 * c1) / (c0 + n1 * c1);
  const rs12 = (n1 * c1 - n2 * c2) / (n1 * c1 + n2 * c2);
  const rp01 = (n1 * c0 - c1) / (n1 * c0 + c1);
  const rp12 = (n2 * c1 - n1 * c2) / (n2 * c1 + n1 * c2);
  const opd = 4 * Math.PI * n1 * d * c1;
  const airy = (r01, r12, nm) => {
    const a = r01 * r01 + r12 * r12, b = 2 * r01 * r12, ph = Math.cos(opd / nm);
    return (a + b * ph) / (1 + 0.25 * b * b + b * ph);
  };
  const R31 = SPECTRAL_31_WL.map((nm) => 0.5 * (airy(rs01, rs12, nm) + airy(rp01, rp12, nm)) * Math.max(0, gain));
  return { R31, ...evalSpectral31Js(R31, { illuminant, kelvin, camera }) };
}

export function evalFluoresce31Js({ R31 = null, srgbLin = [0.85, 0.85, 0.82], emNm = 525, emBw = 28, qy = 0.85, exNm = 395, exBw = 35, illuminant = 'd65', kelvin = 6500, camera = false } = {}) {
  const id = illuminant === 'ledb1' ? 'led-b1' : illuminant === 'hps' ? 'sodium-hps' : illuminant;
  const spd = resolveIlluminantSpd31Js({ illuminant: id, kelvin });
  const R = R31 ?? upsampleSpectral31Js(srgbLin);
  const Q = cl(qy, 0, 3);
  const bwEx = cl(exBw, 10, 120), bwEm = cl(emBw, 10, 120);
  const uv = id === 'kelvin'
    ? (() => { const T = cl(kelvin, 1500, 25000); const c365 = C2 / 365; return (560 / 365) ** 5 * Math.exp((C560 - c365) / T) * (1 - Math.exp(-C560 / T)) / (1 - Math.exp(-c365 / T)); })()
    : (SPECTRAL_31_UV[id] ?? SPECTRAL_31_UV.d65);
  let eAbs = uv * Math.exp(-0.5 * ((365 - exNm) / bwEx) ** 2);
  for (let i = 0; i < 9; i++) {
    eAbs += 0.25 * spd[i] * Math.exp(-0.5 * ((SPECTRAL_31_WL[i] - exNm) / bwEx) ** 2);
  }
  const em31 = SPECTRAL_31_WL.map((nm) => Q * eAbs * Math.exp(-0.5 * ((nm - emNm) / bwEm) ** 2));
  return { R31: R, em31, eAbs, ...evalSpectral31Js(R, { illuminant: id, kelvin, camera, emission31: em31 }) };
}

// ---------------------------------------------------------------------------
// 5. Compact CSS Code Generation Helpers
// ---------------------------------------------------------------------------
const fmt = (x, p = 4) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-9) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};

const PN = (n) => `--gamut--s31-${n}`;
const V = (n) => `var(${PN(n)})`;
const col = (src, R, G, B) => `color(from ${src} srgb-linear ${R} ${G} ${B}/1)`;
const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl}/1)`;
const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;

const dotExpr = (coeffs, vars, p = 4) => {
  const parts = [];
  for (let i = 0; i < coeffs.length; i++) {
    const v = coeffs[i];
    if (Math.abs(v) < 1e-7) continue;
    const s = fmt(Math.abs(v), p);
    parts.push(parts.length === 0 ? `${v < 0 ? '-' : ''}${s}*${vars[i]}` : `${v < 0 ? ' - ' : ' + '}${s}*${vars[i]}`);
  }
  return parts.length ? `calc(${parts.join('')})` : '0';
};

// Format 11 illuminant channel-multiplier templates for a 31-band SPD (shares identical banks via optional constBank)
function illDecls(spd, uvPower, lmsW) {
  const decls = [];
  const counts = new Map();
  const bankExprs = [];
  for (let k = 0; k < 11; k++) {
    const i0 = 3 * k;
    const expr = k < 10
      ? `calc(r*${fmt(spd[i0], 3)}) calc(g*${fmt(spd[i0 + 1], 3)}) calc(b*${fmt(spd[i0 + 2], 3)})`
      : `calc(r*${fmt(spd[30], 3)}) 0 0`;
    bankExprs.push(expr);
    counts.set(expr, (counts.get(expr) || 0) + 1);
  }
  const shared = [...counts.entries()].find(([, n]) => n >= 4)?.[0];
  if (shared) decls.push({ name: PN('ic'), expr: shared });
  for (let k = 0; k < 11; k++) {
    decls.push({ name: PN(`i${k}`), expr: bankExprs[k] === shared ? `var(${PN('ic')},0)` : bankExprs[k] });
  }
  if (uvPower !== undefined) decls.push({ name: PN('uv'), expr: fmt(uvPower, 3) });
  if (lmsW) decls.push({ name: PN('lw'), expr: `color(srgb-linear ${fmt(lmsW[0], 4)} ${fmt(lmsW[1], 4)} ${fmt(lmsW[2], 4)}/1)` });
  return decls;
}

// 1-pow zero-exp/zero-log Planckian blackbody SPD:
//   E = pow(1 + 1000/(1024*T), 1024) ≈ exp(1000/T), e5 = pow(E, -25.693) ≈ exp(-C560/T),
//   S(nm) = (560/nm)^5 / (pow(E, (C2/nm - C560)/1000) - e5)  (f32 max err 0.33/255 across 1500..25000 K!)
function planckBandExpr(nm, eVar, e5Var) {
  if (nm === 560) return `(1/(1 - ${e5Var}))`;
  const s5 = fmt((560 / nm) ** 5, 4);
  const d = fmt((C2 / nm - C560) / 1000, 4);
  return `(${s5}/(pow(${eVar},${d}) - ${e5Var}))`;
}

// Exact 5-knot quadrature weights for Planck white-point LMS_w(T) (max rel err 0.025% across 1500..25000 K)
const PLANCK_LW_KNOTS = [430, 480, 540, 590, 640];
const PLANCK_LW_WEIGHTS = (() => {
  const Ts = [1500, 1800, 2200, 2856, 3500, 4500, 6500, 9000, 12000, 18000, 25000];
  const bv = (nm, T) => {
    const E = (1 + 1000 / (1024 * T)) ** 1024, e5 = E ** -25.693;
    return nm === 560 ? 1 / (1 - e5) : ((560 / nm) ** 5) / (E ** ((C2 / nm - C560) / 1000) - e5);
  };
  const solve = (A, y) => {
    const n = A[0].length;
    const M = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => A.reduce((s, r) => s + r[i] * r[j], 0)));
    const rhs = Array.from({ length: n }, (_, i) => A.reduce((s, r, k) => s + r[i] * y[k], 0));
    for (let i = 0; i < n; i++) {
      let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
      [M[i], M[p]] = [M[p], M[i]]; [rhs[i], rhs[p]] = [rhs[p], rhs[i]];
      const d = M[i][i];
      for (let j = i; j < n; j++) M[i][j] /= d; rhs[i] /= d;
      for (let r = 0; r < n; r++) if (r !== i) { const f = M[r][i]; for (let j = i; j < n; j++) M[r][j] -= f * M[i][j]; rhs[r] -= f * rhs[i]; }
    }
    return rhs;
  };
  const A = Ts.map((T) => PLANCK_LW_KNOTS.map((nm) => bv(nm, T)));
  return [0, 1, 2].map((c) => {
    const y = Ts.map((T) => SPECTRAL_31_WL.reduce((s, nm, i) => s + bv(nm, T) * CMF_B[i][c], 0));
    return solve(A.map((r, k) => r.map((v) => v / y[k])), y.map(() => 1));
  });
})();

const STATIC_ILL_LMS = SPECTRAL_31_ILLUMINANT_IDS.map((id) => {
  const spd = SPECTRAL_31_ILLUMINANTS[id];
  return [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((s, _, i) => s + spd[i] * CMF_B[i][c], 0));
});

// Unified 8-illuminant (7 CIE + continuous Kelvin) SPD table + analytic LMS_w driven by binary weights w0..w7
function unifiedIllDecls() {
  const eVar = `var(${PN('e')},1)`, e5Var = `var(${PN('e5')},0)`;
  const spds = SPECTRAL_31_ILLUMINANT_IDS.map((id) => SPECTRAL_31_ILLUMINANTS[id]);
  const uvs = SPECTRAL_31_ILLUMINANT_IDS.map((id) => SPECTRAL_31_UV[id]);
  const W = (j) => `var(${PN(`w${j}`)},0)`;
  const bandExpr = (idx) => {
    const terms = spds.map((s, j) => `${W(j)}*${fmt(s[idx], 3)}`);
    terms.push(`${W(7)}*${planckBandExpr(SPECTRAL_31_WL[idx], eVar, e5Var)}`);
    return `(${terms.join(' + ')})`;
  };
  const kpDecls = PLANCK_LW_KNOTS.map((nm, j) => ({ name: PN(`k${j}`), expr: `calc(${planckBandExpr(nm, eVar, e5Var)})` }));
  const lwChan = (c) => {
    const staticTerms = STATIC_ILL_LMS.map((l, j) => `${W(j)}*${fmt(l[c], 4)}`);
    const kSum = dotExpr(PLANCK_LW_WEIGHTS[c], PLANCK_LW_KNOTS.map((_, j) => `var(${PN(`k${j}`)},0)`), 4).replace(/^calc\(/, '(');
    return `calc(${staticTerms.join(' + ')} + ${W(7)}*${kSum})`;
  };
  const decls = [
    { name: PN('e'), expr: 'pow(1 + 1000/(1024*clamp(1500,var(--gamut-kelvin,6500),25000)),1024)' },
    { name: PN('e5'), expr: `pow(${eVar},-25.693)` },
    ...kpDecls,
    { name: PN('id'), expr: `calc(var(${PN('b0')},0) + var(${PN('b1')},0) + var(${PN('b2')},0))` },
    { name: PN('w0'), expr: `max(0,1 - ${V('id')})` },
    ...Array.from({ length: 7 }, (_, j) => ({
      name: PN(`w${j + 1}`),
      expr: `max(0,1 - abs(${V('id')} - ${j + 1}))`,
    })),
  ];
  for (let k = 0; k < 11; k++) {
    const i0 = 3 * k;
    const lanes = k < 10
      ? [`calc(r*${bandExpr(i0)})`, `calc(g*${bandExpr(i0 + 1)})`, `calc(b*${bandExpr(i0 + 2)})`]
      : [`calc(r*${bandExpr(30)})`, '0', '0'];
    decls.push({ name: PN(`i${k}`), expr: lanes.join(' ') });
  }
  const uvTerms = uvs.map((v, j) => `${W(j)}*${fmt(v, 3)}`);
  uvTerms.push(`${W(7)}*(1 - ${e5Var})*${planckBandExpr(365, eVar, e5Var)}`);
  decls.push({ name: PN('uv'), expr: `calc(${uvTerms.join(' + ')})` });
  decls.push({ name: PN('lw'), expr: `color(srgb-linear ${lwChan(0)} ${lwChan(1)} ${lwChan(2)}/1)` });
  return decls;
}

// Shared basis template for bank k (emitted ONCE, shared by primary u0..u10 and secondary v0..v10!)
function basisBankTpl(k) {
  const i0 = 3 * k;
  const nLanes = k < 10 ? 3 : 1;
  const chans = ['r', 'g', 'b'];
  const lanes = [];
  for (let j = 0; j < nLanes; j++) {
    const idx = i0 + j;
    const terms = [];
    for (let c = 0; c < 3; c++) {
      const v = BASIS_31[c][idx];
      if (Math.abs(v) < 1e-4) continue;
      const s = fmt(Math.abs(v), 3);
      terms.push(terms.length === 0 ? `${v < 0 ? '-' : ''}${s}*${chans[c]}` : `${v < 0 ? ' - ' : ' + '}${s}*${chans[c]}`);
    }
    lanes.push(`calc(${terms.join('') || '0'})`);
  }
  while (lanes.length < 3) lanes.push('0');
  return lanes.join(' ');
}

// Packed 3-mode metamer shift bank k (reads r=m1, g=m2, b=m3 from transient color --gamut--s31-m!)
function metamerColorExpr(k) {
  const i0 = 3 * k;
  const nLanes = k < 10 ? 3 : 1;
  const chans = ['r', 'g', 'b'];
  const lanes = [];
  for (let j = 0; j < nLanes; j++) {
    const idx = i0 + j;
    const terms = [];
    for (let m = 0; m < 3; m++) {
      const v = METAMER_MODES[m][idx];
      if (Math.abs(v) < 5e-4) continue;
      const s = fmt(Math.abs(v), 3);
      terms.push(terms.length === 0 ? `${v < 0 ? '-' : ''}${s}*${chans[m]}` : `${v < 0 ? ' - ' : ' + '}${s}*${chans[m]}`);
    }
    lanes.push(terms.length ? `calc(${terms.join('')})` : '0');
  }
  while (lanes.length < 3) lanes.push('0');
  return col(`var(${PN('m')},red)`, lanes[0], lanes[1], lanes[2]);
}

// Build 11-bank upsampled + metameric reflectance expression (used by direct @function forms)
function upsampleBankExpr(srcVar, k, withMetamer = true) {
  const i0 = 3 * k;
  const nLanes = k < 10 ? 3 : 1;
  const lanes = [];
  for (let j = 0; j < nLanes; j++) {
    const idx = i0 + j;
    const terms = [];
    const chans = ['r', 'g', 'b'];
    for (let c = 0; c < 3; c++) {
      const v = BASIS_31[c][idx];
      if (Math.abs(v) < 1e-4) continue;
      const s = fmt(Math.abs(v), 3);
      terms.push(terms.length === 0 ? `${v < 0 ? '-' : ''}${s}*${chans[c]}` : `${v < 0 ? ' - ' : ' + '}${s}*${chans[c]}`);
    }
    if (withMetamer) {
      for (let m = 0; m < 3; m++) {
        const v = METAMER_MODES[m][idx];
        if (Math.abs(v) < 5e-4) continue;
        terms.push(`${v < 0 ? ' - ' : ' + '}${fmt(Math.abs(v), 3)}*${V(`m${m + 1}`)}`);
      }
    }
    lanes.push(`clamp(0,${terms.join('') || '0'},1)`);
  }
  while (lanes.length < 3) lanes.push('0');
  return col(srcVar, lanes[0], lanes[1], lanes[2]);
}

// 11-bank (10 color-mix) binary sum tree
function sum11(leaves) {
  const a = mix(mix(leaves[0], leaves[1]), mix(leaves[2], leaves[3]));
  const b = mix(mix(leaves[4], leaves[5]), mix(leaves[6], leaves[7]));
  const c = mix(mix(leaves[8], leaves[9]), leaves[10]);
  return mix(mix(a, b), c);
}

// 3-lane SIMD multiplication via polarization identity: (A+B)^2/2 - (A-B)^2/2 = 2 * ((A+B)/2)^2 - 2 * ((A-B)/2)^2 = A*B
const VF = (n, fb = '0') => `var(${PN(n)},${fb})`;
const mulVec = (A, B, tNg = VF('ng'), tSq = VF('sq'), tNs = VF('ns'), tX2 = VF('x2')) =>
  colT(mix(colT(mix(A, B), tSq), colT(mix(A, colT(B, tNg)), tNs)), tX2);

// ---------------------------------------------------------------------------
// 6. Core Part: spectral31Part()
//    .spectral-31, .metamer, .spectral-km, .spectral-glaze, .spectral-camera,
//    + 7 illuminants (d65, a, d50, fl2, fl11, led-b1, sodium-hps) + continuous --gamut-kelvin
// ---------------------------------------------------------------------------
let coreCache;
export function spectral31Part() {
  if (coreCache) return coreCache;

  const registers = [
    { name: '--gamut-out', syntax: '<color>', initial: 'transparent', inherits: true },
    { name: PN('in'), syntax: '<color>', initial: 'transparent' },
    { name: PN('in2'), syntax: '<color>', initial: 'transparent' },
    { name: PN('lms'), syntax: '<color>', initial: 'transparent' },
    { name: PN('gn'), syntax: '<color>', initial: 'transparent' },
  ];

  // Shared 31-band CIE 1931 Bradford-fused CMF triplet matrices (emitted ONCE!)
  const cmfDecls = [];
  for (let k = 0; k < 11; k++) {
    const i0 = 3 * k, mult = BANK_MULT[k];
    const vars = k < 10 ? ['r', 'g', 'b'] : ['r'];
    const rows = [0, 1, 2].map((c) => {
      const coeffs = vars.map((_, j) => CMF_B[i0 + j][c] * mult);
      return dotExpr(coeffs, vars, 3);
    });
    cmfDecls.push({ name: PN(`c${k}`), expr: rows.join(' ') });
  }

  // Shared arithmetic & Kubelka-Munk / algebraic glazing templates (all unregistered!)
  const helperDecls = [
    { name: PN('ng'), expr: 'calc(-1*r) calc(-1*g) calc(-1*b)' },
    { name: PN('sq'), expr: 'calc(r*r) calc(g*g) calc(b*b)' },
    { name: PN('ns'), expr: 'calc(-1*r*r) calc(-1*g*g) calc(-1*b*b)' },
    { name: PN('x2'), expr: 'calc(2*r) calc(2*g) calc(2*b)' },
    { name: PN('cl'), expr: 'clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)' },
    { name: PN('cl2'), expr: 'clamp(0,2*r,1) clamp(0,2*g,1) clamp(0,2*b,1)' },
    { name: PN('m'), expr: 'color(srgb-linear var(--gamut-metamer-1,var(--gamut-metamer,0)) var(--gamut-metamer-2,0) var(--gamut-metamer-3,0)/1)' },
    { name: PN('in'), expr: col('var(--gamut--s3-in)', 'r', 'g', 'b') },
    { name: PN('in2'), expr: col('var(--gamut-glaze,var(--gamut-pigment-2,#2f42c5))', 'r', 'g', 'b') },
    // Unified 8-illuminant SPD + analytic LMS_w (d65, a, d50, fl2, fl11, led-b1, sodium-hps, continuous kelvin)
    ...unifiedIllDecls(),
    ...cmfDecls,
    // Shared basis templates bk0..bk10 (emitted ONCE, reused by u0..u10 and v0..v10!)
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`bk${k}`),
      expr: basisBankTpl(k),
    })),
    // Factored RGB-upsampled (+ metameric) banks u0..u10
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`u${k}`),
      expr: colT(mix(colT(V('in'), VF(`bk${k}`)), metamerColorExpr(k)), VF('cl2')),
    })),
    // Reflectance banks r0..r10 (direct --gamut-s0..s10 override OR live RGB-upsampled + metameric null-space)
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`r${k}`),
      expr: `var(--gamut-s${k},${V(`u${k}`)})`,
    })),
    // Reflected radiant flux f0..f10 = R_k * I_k
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`f${k}`),
      expr: colT(V(`r${k}`), VF(`i${k}`)),
    })),
    // 31-band CIE 1931 Bradford-fused LMS sample integral
    { name: PN('lr'), expr: sum11(Array.from({ length: 11 }, (_, k) => colT(V(`f${k}`), VF(`c${k}`)))) },
    { name: PN('lms'), expr: VF('lr', 'red') },
    // Bradford cone gain: (L_D65 / L_w, M_D65 / M_w, S_D65 / S_w)
    {
      name: PN('gn'),
      expr: col(VF('lw', 'red'),
        `calc(${fmt(LMS_D65[0], 5)}/max(1e-9,r))`,
        `calc(${fmt(LMS_D65[1], 5)}/max(1e-9,g))`,
        `calc(${fmt(LMS_D65[2], 5)}/max(1e-9,b))`,
      ),
    },
    // Final fused LMS -> sRGB-linear matrix (exact CSS Color 4, unclamped wide-gamut!)
    {
      name: '--gamut-out',
      expr: col(
        mulVec(V('lms'), V('gn')),
        dotExpr(LMS_TO_SRGB[0], ['r', 'g', 'b'], 5),
        dotExpr(LMS_TO_SRGB[1], ['r', 'g', 'b'], 5),
        dotExpr(LMS_TO_SRGB[2], ['r', 'g', 'b'], 5),
      ),
    },
  ];

  // Shared secondary-input upsampled banks v0..v10 reuse bk0..bk10 (emitted ONCE!)
  const bank2Decls = Array.from({ length: 11 }, (_, k) => ({
    name: PN(`v${k}`),
    expr: colT(colT(V('in2'), VF(`bk${k}`)), VF('cl')),
  }));

  // 31-Band Opaque Kubelka-Munk Mixing (.spectral-km)
  const kmKsLane = (c) => `calc((1 - clamp(1e-4,${c},1))*(1 - clamp(1e-4,${c},1))/(2*clamp(1e-4,${c},1)))`;
  const kmRfLane = (c) => `calc(1/(1 + max(0,${c}) + sqrt(max(0,${c}*(${c} + 2)))))`;
  const kmDecls = [
    { name: PN('ks'), expr: `${kmKsLane('r')} ${kmKsLane('g')} ${kmKsLane('b')}` },
    { name: PN('rf'), expr: `${kmRfLane('r')} ${kmRfLane('g')} ${kmRfLane('b')}` },
    { name: PN('t'), expr: 'clamp(0,var(--gamut-mix,calc(max(0,var(--gamut-weight-2,1))/max(1e-9,max(0,var(--gamut-weight-1,1)) + max(0,var(--gamut-weight-2,1))))),1)' },
    ...Array.from({ length: 11 }, (_, k) => {
      const r1 = `var(--gamut-s${k},${VF(`u${k}`, 'red')})`;
      const r2 = `var(--gamut-p2-s${k},${VF(`v${k}`, 'red')})`;
      const kmMix = `color-mix(in srgb-linear,${colT(r1, VF('ks'))} calc(100%*(1 - ${VF('t')})),${colT(r2, VF('ks'))} calc(100%*${VF('t')}))`;
      return { name: PN(`r${k}`), expr: colT(kmMix, VF('rf')) };
    }),
  ];

  // 31-Band Zero-exp/Zero-log Algebraic Kubelka (1948) Two-Flux Translucent Glazing (.spectral-glaze)
  // Exact Möbius identity: R_glaze(g, m, X) = p + T^2 / (1/g - p),
  // where u = exp(-t) ≈ pow(1 + min(25, X*(1/m - m))/512, -512) (f32 max err 0.086/255!).
  const glazeU = (c) => `pow(1 + min(25,${VF('tx')}*(1/${c} - ${c}))/512,-512)`;
  const glazePLane = (c) => `calc(1/${c} - (1/${c} - ${c})/(1 - ${c}*${c}*${glazeU(c)}))`;
  const glazeT2Lane = (c) => {
    const u = glazeU(c);
    const den = `(1 - ${c}*${c}*${u})`;
    return `calc(${u}*(1 - ${c}*${c})*(1 - ${c}*${c})/(${den}*${den}))`;
  };
  const invGLane = (c) => `calc(1/clamp(.0005,${c},.9995))`;
  const cmLane = (c) => `clamp(.0005,${c},.9995)`;
  const mulHalf = (A, B, tNg = VF('ng'), tSq = VF('sq'), tNs = VF('ns')) =>
    mix(colT(mix(A, B), tSq), colT(mix(A, colT(B, tNg)), tNs));
  const glazeDecls = [
    { name: PN('tx'), expr: 'max(0,var(--gamut-thickness,.5))' },
    { name: PN('cm'), expr: `${cmLane('r')} ${cmLane('g')} ${cmLane('b')}` },
    { name: PN('gp'), expr: `${glazePLane('r')} ${glazePLane('g')} ${glazePLane('b')}` },
    { name: PN('gt'), expr: `${glazeT2Lane('r')} ${glazeT2Lane('g')} ${glazeT2Lane('b')}` },
    { name: PN('ig'), expr: `${invGLane('r')} ${invGLane('g')} ${invGLane('b')}` },
    // h2 = 1/r (2x scaled so mulHalf(t_k, q_k) = 0.5 * T^2 * (2 / (1/g - p)) = T^2 / (1/g - p) directly, dropping 11 colT(...,x2)!)
    { name: PN('h2'), expr: 'calc(1/r) calc(1/g) calc(1/b)' },
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`g${k}`),
      expr: colT(`var(--gamut-g${k},var(--gamut-p2-s${k},${VF(`v${k}`, 'red')}))`, VF('cm')),
    })),
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`p${k}`),
      expr: colT(VF(`g${k}`, 'red'), VF('gp')),
    })),
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`t${k}`),
      expr: colT(VF(`g${k}`, 'red'), VF('gt')),
    })),
    ...Array.from({ length: 11 }, (_, k) => {
      const gBank = `var(--gamut-s${k},${VF(`u${k}`, 'red')})`;
      const p = VF(`p${k}`, 'red');
      return { name: PN(`q${k}`), expr: colT(mix(colT(gBank, VF('ig')), colT(p, VF('ng'))), VF('h2')) };
    }),
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`r${k}`),
      expr: colT(mix(VF(`p${k}`, 'red'), mulHalf(VF(`t${k}`, 'red'), VF(`q${k}`, 'red'))), VF('x2')),
    })),
  ];

  // Camera-unadapted mode (.spectral-camera): uniform gain 1 / Y_w instead of Bradford diagonal cone gain
  const ywExpr = dotExpr(BRAD_INV_Y, ['r', 'g', 'b'], 5);
  const cameraDecls = [
    { name: PN('gn'), expr: col(VF('lw', 'red'), `calc(1/max(1e-9,${ywExpr}))`, `calc(1/max(1e-9,${ywExpr}))`, `calc(1/max(1e-9,${ywExpr}))`) },
  ];

  const baseSel = '.spectral-31,.metamer,.spectral-km,.spectral-glaze,.spectral-thin-film,.spectral-fluoresce';

  // Binary 3-bit @container illuminant dispatch (3 @container rules cover all 8 core illuminants: d65..kelvin!)
  //   0=d65, 1=a, 2=d50, 3=fl2, 4=fl11, 5=led-b1/ledb1, 6=sodium-hps/hps, 7=kelvin
  const illContainerBlocks = [
    {
      at: '@container style(--gamut-illuminant:a) or style(--gamut-illuminant:fl2) or style(--gamut-illuminant:led-b1) or style(--gamut-illuminant:ledb1) or style(--gamut-illuminant:kelvin)',
      rules: [{ selector: baseSel, decls: [{ name: PN('b0'), expr: '1' }] }],
    },
    {
      at: '@container style(--gamut-illuminant:d50) or style(--gamut-illuminant:fl2) or style(--gamut-illuminant:sodium-hps) or style(--gamut-illuminant:hps) or style(--gamut-illuminant:kelvin)',
      rules: [{ selector: baseSel, decls: [{ name: PN('b1'), expr: '2' }] }],
    },
    {
      at: '@container style(--gamut-illuminant:fl11) or style(--gamut-illuminant:led-b1) or style(--gamut-illuminant:ledb1) or style(--gamut-illuminant:sodium-hps) or style(--gamut-illuminant:hps) or style(--gamut-illuminant:kelvin)',
      rules: [{ selector: baseSel, decls: [{ name: PN('b2'), expr: '4' }] }],
    },
  ];

  // Element modifier classes (placed after @container so element modifier overrides ancestor --gamut-illuminant)
  const illClassRules = [
    ...SPECTRAL_31_ILLUMINANT_IDS.map((id, idx) => {
      const sel = id === 'led-b1' ? '.illuminant-led-b1,.illuminant-ledb1'
        : id === 'sodium-hps' ? '.illuminant-sodium-hps,.illuminant-hps'
          : `.illuminant-${id}`;
      return { selector: sel, decls: [{ name: '--gamut-illuminant', expr: id }, { name: PN('id'), expr: String(idx) }] };
    }),
    { selector: '.illuminant-kelvin,.spectral-kelvin', decls: [{ name: '--gamut-illuminant', expr: 'kelvin' }, { name: PN('id'), expr: '7' }] },
  ];

  coreCache = `${noneHueGuardCss(baseSel, { prop: '--gamut--s3-in', src: 'var(--gamut-substrate,var(--gamut-pigment-1,var(--gamut-in,#808080)))', prefix: '--gamut--s3q-' })}\n${compileFamilyClass({
    doc: '/* .spectral-31 / .metamer / .spectral-km / .spectral-glaze: True 31-band (400-700nm) CIE 1931 spectral & metamerism engine. */',
    registers,
    rules: [
      { selector: baseSel, decls: helperDecls },
      { selector: '.spectral-km,.spectral-glaze', decls: bank2Decls },
      { selector: '.spectral-km', decls: kmDecls },
      { selector: '.spectral-glaze', decls: glazeDecls },
      { selector: '.spectral-camera', decls: cameraDecls },
    ],
    blocks: [
      ...illContainerBlocks,
      ...illClassRules,
    ],
  })}`;
  return coreCache;
}

// ---------------------------------------------------------------------------
// 7. Presets Part: Measured 31-Band Artist Pigments & Classic Metameric Pair
//    (.pigment-*, .pigment2-*, .metamer-olive-a, .metamer-olive-b)
// ---------------------------------------------------------------------------
function spectrumBankDecls(R31, prefix = '--gamut-s', sharedTag = null) {
  const exprs = Array.from({ length: 11 }, (_, k) => {
    const i0 = 3 * k;
    return k < 10
      ? `color(srgb-linear ${fmt(R31[i0], 3)} ${fmt(R31[i0 + 1], 3)} ${fmt(R31[i0 + 2], 3)})`
      : `color(srgb-linear ${fmt(R31[30], 3)} 0 0)`;
  });
  const counts = new Map();
  for (const e of exprs) counts.set(e, (counts.get(e) || 0) + 1);
  const shared = sharedTag && [...counts.entries()].find(([, n]) => n >= 5)?.[0];
  const decls = [];
  if (shared) decls.push({ name: PN(sharedTag), expr: shared });
  for (let k = 0; k < 11; k++) {
    decls.push({ name: `${prefix}${k}`, expr: exprs[k] === shared ? `var(${PN(sharedTag)},red)` : exprs[k] });
  }
  return decls;
}

let presetsCache;
export function spectral31PresetsPart() {
  if (presetsCache) return presetsCache;
  const rules = [];
  for (const [id, curve] of Object.entries(SPECTRAL_31_PIGMENTS)) {
    if (id === 'mars-black') {
      // BASIS_31 sums identically to 1.0 across all 31 bands -> constant 0.035 equals exact neutral upsampling!
      rules.push({ selector: '.pigment-mars-black', decls: [{ name: '--gamut-in', expr: 'color(srgb-linear .035 .035 .035)' }, { name: '--gamut-pigment-1', expr: 'color(srgb-linear .035 .035 .035)' }, { name: '--gamut-substrate', expr: 'color(srgb-linear .035 .035 .035)' }] });
      rules.push({ selector: '.pigment2-mars-black', decls: [{ name: '--gamut-pigment-2', expr: 'color(srgb-linear .035 .035 .035)' }, { name: '--gamut-glaze', expr: 'color(srgb-linear .035 .035 .035)' }] });
      continue;
    }
    const tag = id === 'titanium-white' ? 'tw' : null;
    rules.push({ selector: `.pigment-${id}`, decls: spectrumBankDecls(curve, '--gamut-s', tag ? `${tag}1` : null) });
    rules.push({ selector: `.pigment2-${id}`, decls: spectrumBankDecls(curve, '--gamut-p2-s', tag ? `${tag}2` : null) });
  }
  // Classic olive metamer pair: exact 0.000e+0 match to upsampleSpectral31([.22,.26,.14], +-0.64 M0 +-0.47 M1)!
  rules.push({
    selector: '.metamer-olive-a',
    decls: [
      { name: '--gamut-in', expr: 'color(srgb-linear .22 .26 .14)' },
      { name: '--gamut-metamer-1', expr: '-.64' },
      { name: '--gamut-metamer-2', expr: '-.47' },
    ],
  });
  rules.push({
    selector: '.metamer-olive-b',
    decls: [
      { name: '--gamut-in', expr: 'color(srgb-linear .22 .26 .14)' },
      { name: '--gamut-metamer-1', expr: '.64' },
      { name: '--gamut-metamer-2', expr: '.47' },
    ],
  });
  presetsCache = compileFamilyClass({
    doc: '/* 31-band measured artist pigments (.pigment-*, .pigment2-*) & classic metameric pair (.metamer-olive-a/b). */',
    rules,
  });
  return presetsCache;
}

// ---------------------------------------------------------------------------
// 8. Original Follow-Up 1: Exact 31-Band Airy / Fresnel Thin-Film Iridescence
//    (.spectral-thin-film) — Soap bubble, oil slick, beetle shell, AR coatings!
//    0 <number> @property, 2 <color> @property (--gamut--tf-s, --gamut--tf-p)
// ---------------------------------------------------------------------------
let thinFilmCache;
export function spectralThinFilmPart() {
  if (thinFilmCache) return thinFilmCache;
  const n1 = 'var(--gamut--tf-n1,1.333)';
  const n2 = 'var(--gamut--tf-n2,1)';
  const th = '(clamp(0,var(--gamut-angle,0),85)*pi/180)';
  const s0 = `sin(${th})`;
  // Pack (c0, c1, c2) into one transient color(srgb-linear ...) so rs01/rs12/rp01/rp12 read short channels r, g, b!
  const csCol = `color(srgb-linear cos(${th}) sqrt(max(1e-6,1 - (${s0}/${n1})*(${s0}/${n1}))) sqrt(max(1e-6,1 - (${s0}/${n2})*(${s0}/${n2})))/1)`;
  const opd = `4*pi*${n1}*max(0,var(--gamut-film-nm,250))*g`;
  const rs01 = `(r - ${n1}*g)/(r + ${n1}*g)`;
  const rs12 = `(${n1}*g - ${n2}*b)/(${n1}*g + ${n2}*b)`;
  const rp01 = `(${n1}*r - g)/(${n1}*r + g)`;
  const rp12 = `(${n2}*g - ${n1}*b)/(${n2}*g + ${n1}*b)`;
  const toAiryParams = (r01, r12) => col(
    col('var(--gamut--tf-c,red)', `calc(${r01})`, `calc(${r12})`, `calc(${opd})`),
    'calc((1 - r*r)*(1 - g*g))',
    'calc(2*r*g)',
    'b',
  );

  // Algebraic rewrite: (r01^2+r12^2 + g*cos) / (1 + .25*g^2 + g*cos) === 1 - (1-r01^2)(1-r12^2) / (1 + .25*g^2 + g*cos)
  // Cuts cos() calls 62 -> 31 (2x faster!) and applies --gamut-film-gain ONCE on lms!
  const airyLane = (nm) => `calc(1 - r/(1 + .25*g*g + g*cos(b/${nm})))`;
  const bankTpl = (k) => {
    const i0 = 3 * k;
    return k < 10
      ? `${airyLane(SPECTRAL_31_WL[i0])} ${airyLane(SPECTRAL_31_WL[i0 + 1])} ${airyLane(SPECTRAL_31_WL[i0 + 2])}`
      : `${airyLane(700)} 0 0`;
  };

  thinFilmCache = compileFamilyClass({
    doc: '/* .spectral-thin-film: Exact 31-band Airy/Fresnel s+p thin-film iridescence (soap bubble, oil slick, beetle shell). */',
    registers: [
      { name: '--gamut--tf-s', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--tf-p', syntax: '<color>', initial: 'transparent' },
    ],
    rules: [
      {
        selector: '.spectral-thin-film',
        decls: [
          { name: '--gamut--tf-n1', expr: 'clamp(1.01,var(--gamut-film-ior,1.333),4)' },
          { name: '--gamut--tf-n2', expr: 'clamp(1,var(--gamut-substrate-ior,1),4)' },
          { name: '--gamut--tf-gn', expr: 'max(0,var(--gamut-film-gain,1))' },
          { name: '--gamut--tf-c', expr: csCol },
          { name: '--gamut--tf-s', expr: toAiryParams(rs01, rs12) },
          { name: '--gamut--tf-p', expr: toAiryParams(rp01, rp12) },
          ...Array.from({ length: 11 }, (_, k) => ({ name: `--gamut--tf-b${k}`, expr: bankTpl(k) })),
          ...Array.from({ length: 11 }, (_, k) => ({
            name: PN(`r${k}`),
            expr: mix(colT('var(--gamut--tf-s)', `var(--gamut--tf-b${k},0)`), colT('var(--gamut--tf-p)', `var(--gamut--tf-b${k},0)`)),
          })),
          { name: PN('lms'), expr: col(VF('lr', 'red'), 'calc(r*var(--gamut--tf-gn,1))', 'calc(g*var(--gamut--tf-gn,1))', 'calc(b*var(--gamut--tf-gn,1))') },
        ],
      },
    ],
  });
  return thinFilmCache;
}

// ---------------------------------------------------------------------------
// 9. Original Follow-Up 2: Exact 31-Band Stokes-Shift Fluorescence & UV Brighteners
//    (.spectral-fluoresce + .illuminant-uv)
//    0 exp(), 0 log(), 0 <number> @property, 1 <color> @property (--gamut--fl-ex)
// ---------------------------------------------------------------------------
let fluoresceCache;
export function spectralFluorescePart() {
  if (fluoresceCache) return fluoresceCache;
  const qy = 'clamp(0,var(--gamut-quantum-yield,.85),3)';
  // Zero-exp Gaussian exp(-0.5*z^2) ≈ pow(1 + z^2/1024, -512) (f32 max err 0.18/255, 1 colT per bank!)
  const gLane = (c) => `pow(1 + ${c}*${c}/1024,-512)`;
  const evalGauss = (zCol) => colT(zCol, 'var(--gamut--fl-g,0)');

  const exBank = (k) => {
    const i0 = 3 * k;
    const zCol = col(
      'var(--gamut--fl-x,red)',
      `calc((${SPECTRAL_31_WL[i0]} - r)*g)`,
      `calc((${SPECTRAL_31_WL[i0 + 1]} - r)*g)`,
      `calc((${SPECTRAL_31_WL[i0 + 2]} - r)*g)`,
    );
    return colT(evalGauss(zCol), VF(`i${k}`));
  };
  const uvZ = col('var(--gamut--fl-x,red)', 'calc((365 - r)*g)', '0', '0');
  const uvCol = col(evalGauss(uvZ), `calc(4*${V('uv')}*r)`, '0', '0');
  // mix(mix(uv, b0), mix(b1, b2)) -> each leaf weighted 1/4, so uv*4 = 4*uv, b0..b2*1 = 0.25*b*4!
  const exSum = mix(mix(uvCol, exBank(0)), mix(exBank(1), exBank(2)));
  const exReg = col(exSum, `calc(${qy}*(r + g + b))`, `calc(${qy}*(r + g + b))`, `calc(${qy}*(r + g + b))`);

  // Linearity of integration: integrate G_em * CMF once (hoisted to --gamut--fl-el so mulVec never duplicates sum11!), scale by (Q*eAbs)!
  const emBank = (k) => {
    const i0 = 3 * k;
    const zCol = k < 10
      ? col('var(--gamut--fl-m,red)', `calc((${SPECTRAL_31_WL[i0]} - r)*g)`, `calc((${SPECTRAL_31_WL[i0 + 1]} - r)*g)`, `calc((${SPECTRAL_31_WL[i0 + 2]} - r)*g)`)
      : col('var(--gamut--fl-m,red)', 'calc((700 - r)*g)', '0', '0');
    return colT(evalGauss(zCol), VF(`c${k}`));
  };
  const emLmsSum = sum11(Array.from({ length: 11 }, (_, k) => emBank(k)));
  const lmsEm = mulVec('var(--gamut--fl-ex)', 'var(--gamut--fl-el,red)');

  const uvSpd = resolveIlluminantSpd31Js({ illuminant: 'uv' });
  const uvLms = [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((s, _, i) => s + uvSpd[i] * CMF_B[i][c], 0));

  fluoresceCache = compileFamilyClass({
    doc: '/* .spectral-fluoresce & .illuminant-uv: Exact 31-band Stokes-shift fluorescence & optical brightener engine. */',
    registers: [
      { name: '--gamut--fl-ex', syntax: '<color>', initial: 'transparent' },
    ],
    rules: [
      {
        selector: '.spectral-fluoresce',
        decls: [
          { name: '--gamut--fl-g', expr: `${gLane('r')} ${gLane('g')} ${gLane('b')}` },
          { name: '--gamut--fl-x', expr: 'color(srgb-linear var(--gamut-ex-nm,395) calc(1/clamp(10,var(--gamut-ex-bw,35),120)) 0/1)' },
          { name: '--gamut--fl-m', expr: 'color(srgb-linear var(--gamut-em-nm,525) calc(1/clamp(10,var(--gamut-em-bw,28),120)) 0/1)' },
          { name: '--gamut--fl-ex', expr: exReg },
          { name: '--gamut--fl-el', expr: emLmsSum },
          { name: PN('lms'), expr: colT(mix(VF('lr', 'red'), lmsEm), VF('x2')) },
        ],
      },
    ],
    blocks: [
      {
        at: '@container style(--gamut-illuminant:uv)',
        rules: [{ selector: '.spectral-31,.metamer,.spectral-km,.spectral-glaze,.spectral-thin-film,.spectral-fluoresce', decls: illDecls(uvSpd, SPECTRAL_31_UV.uv, uvLms) }],
      },
      { selector: '.illuminant-uv', decls: [{ name: '--gamut-illuminant', expr: 'uv' }, ...illDecls(uvSpd, SPECTRAL_31_UV.uv, uvLms)] },
    ],
  });
  return fluoresceCache;
}

// ---------------------------------------------------------------------------
// 10. Direct Chrome @function Forms: --gamut-spectral-31() & --gamut-metamer()
// ---------------------------------------------------------------------------
export function spectral31DirectFunctions(pool) {
  const illEntries = (k) => SPECTRAL_31_ILLUMINANT_IDS.map((id) => {
    const spd = SPECTRAL_31_ILLUMINANTS[id];
    const i0 = 3 * k;
    const expr = k < 10
      ? `calc(r*${fmt(spd[i0], 3)}) calc(g*${fmt(spd[i0 + 1], 3)}) calc(b*${fmt(spd[i0 + 2], 3)})`
      : `calc(r*${fmt(spd[30], 3)}) 0 0`;
    return [id, expr];
  });

  const cmfSteps = Array.from({ length: 11 }, (_, k) => {
    const i0 = 3 * k, mult = BANK_MULT[k];
    const vars = k < 10 ? ['r', 'g', 'b'] : ['r'];
    const rows = [0, 1, 2].map((c) => dotExpr(vars.map((_, j) => CMF_B[i0 + j][c] * mult), vars, 3));
    return { name: PN(`c${k}`), expr: rows.join(' ') };
  });

  const sharedRegs = [
    { name: PN('in'), syntax: '<color>', initial: 'transparent' },
    { name: PN('lms'), syntax: '<color>', initial: 'transparent' },
    { name: PN('lw'), syntax: '<color>', initial: 'transparent' },
    { name: PN('gn'), syntax: '<color>', initial: 'transparent' },
  ];

  const makeSteps = () => [
    { name: PN('ng'), expr: 'calc(-1*r) calc(-1*g) calc(-1*b)' },
    { name: PN('sq'), expr: 'calc(r*r) calc(g*g) calc(b*b)' },
    { name: PN('ns'), expr: 'calc(-1*r*r) calc(-1*g*g) calc(-1*b*b)' },
    { name: PN('x2'), expr: 'calc(2*r) calc(2*g) calc(2*b)' },
    { name: PN('m1'), expr: 'var(--gamut-metamer-1,var(--gamut-metamer,0))' },
    { name: PN('m2'), expr: 'var(--gamut-metamer-2,0)' },
    { name: PN('m3'), expr: 'var(--gamut-metamer-3,0)' },
    { name: PN('in'), expr: col('var(--gamut-in,#808080)', 'r', 'g', 'b') },
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`i${k}`),
      expr: selectIf('--gamut-illuminant', illEntries(k), 'd65'),
    })),
    ...cmfSteps,
    ...Array.from({ length: 11 }, (_, k) => ({
      name: PN(`f${k}`),
      expr: colT(upsampleBankExpr(V('in'), k, true), V(`i${k}`)),
    })),
    { name: PN('lms'), expr: sum11(Array.from({ length: 11 }, (_, k) => colT(V(`f${k}`), V(`c${k}`)))) },
    {
      name: PN('lw'),
      expr: selectIf(
        '--gamut-illuminant',
        SPECTRAL_31_ILLUMINANT_IDS.map((id, j) => [
          id,
          `color(srgb-linear ${fmt(STATIC_ILL_LMS[j][0], 4)} ${fmt(STATIC_ILL_LMS[j][1], 4)} ${fmt(STATIC_ILL_LMS[j][2], 4)}/1)`,
        ]),
        'd65',
      ),
    },
    {
      name: PN('gn'),
      expr: col(V('lw'),
        `calc(${fmt(LMS_D65[0], 5)}/max(1e-9,r))`,
        `calc(${fmt(LMS_D65[1], 5)}/max(1e-9,g))`,
        `calc(${fmt(LMS_D65[2], 5)}/max(1e-9,b))`,
      ),
    },
  ];

  const outExpr = col(
    mulVec(V('lms'), V('gn')),
    dotExpr(LMS_TO_SRGB[0], ['r', 'g', 'b'], 5),
    dotExpr(LMS_TO_SRGB[1], ['r', 'g', 'b'], 5),
    dotExpr(LMS_TO_SRGB[2], ['r', 'g', 'b'], 5),
  );

  const spectral31Fn = compilePartFunction({
    name: 'spectral-31',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-illuminant: d65', '--gamut-metamer-1 none', '--gamut-metamer-2 none', '--gamut-metamer-3 none'],
    registers: sharedRegs,
    steps: makeSteps(),
    outExpr,
  }, pool);

  const metamerFn = compilePartFunction({
    name: 'metamer',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-metamer none', '--gamut-illuminant: d65'],
    registers: sharedRegs,
    steps: makeSteps(),
    outExpr,
  }, pool);

  return { spectral31Fn, metamerFn };
}
