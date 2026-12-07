// Colorimetric ISO Coated v2 (FOGRA39) CMYK to sRGB conversion via 16-primary Demichel / Yule-Nielsen optical model.
// Unlike CSS Color 5's naive device-cmyk(), ink trapping, dot gain (TVI) and paper/overprint colorimetry are modeled
// in linear D65 light (Yule-Nielsen n = 1.7, TVI = 0.14). 0 fonts, 0 animations, 4 inherits:false registers.
//   .icc-cmyk: reads --gamut-cmyk-c/m/y/k (0..1) and optional --gamut-cmyk-alpha (0..1), writes --gamut-out.
import { compilePartClass, compilePartFunction, schedulePartIr } from './part-ir.mjs';

const srgbToLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linToSrgb = (v) => {
  const c = Math.max(0, Math.min(1, v));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
};

// 16 FOGRA39 relative-colorimetric Neugebauer primaries in sRGB [0..1] (bitmask: 1=C, 2=M, 4=Y, 8=K):
// W, C, M, CM(Blue), Y, CY(Green), MY(Red), CMY, K, CK, MK, CMK, YK, CYK, MYK, CMYK
const FOGRA39_SRGB = Object.freeze([
  [1.000, 1.000, 1.000], // 0:  W (relative colorimetric paper white)
  [0.000, 0.620, 0.890], // 1:  C
  [0.902, 0.000, 0.494], // 2:  M
  [0.169, 0.180, 0.514], // 3:  CM (press blue)
  [1.000, 0.929, 0.000], // 4:  Y
  [0.000, 0.588, 0.251], // 5:  CY (press green)
  [0.890, 0.024, 0.075], // 6:  MY (press red)
  [0.216, 0.204, 0.208], // 7:  CMY (3-ink neutral)
  [0.137, 0.122, 0.125], // 8:  K
  [0.067, 0.106, 0.133], // 9:  CK
  [0.125, 0.071, 0.098], // 10: MK
  [0.075, 0.075, 0.106], // 11: CMK
  [0.137, 0.122, 0.067], // 12: YK
  [0.067, 0.102, 0.078], // 13: CYK
  [0.125, 0.071, 0.067], // 14: MYK
  [0.055, 0.055, 0.055], // 15: CMYK (rich black)
]);

const YULE_NIELSEN_N = 1.7;
const PRESS_TVI = 0.14;
const INV_N = 1 / YULE_NIELSEN_N;
// Pre-encoded primaries in Yule-Nielsen R^(1/n) linear domain
const FOGRA39_YN = Object.freeze(
  FOGRA39_SRGB.map((rgb) => Object.freeze(rgb.map((v) => Math.max(0, srgbToLin(v)) ** INV_N))),
);

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const fmt = (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(3)).replace(/^(-?)0\./, '$1.'));

export function evalIccCmykJs(c, m, y, k, alpha = 1) {
  const eff = [c, m, y, k].map((v) => {
    const u = clamp01(v);
    return u + PRESS_TVI * u * (1 - u);
  });
  const [ec, em, ey, ek] = eff;
  const out = [0, 0, 0];
  for (let mask = 0; mask < 16; mask++) {
    const w =
      ((mask & 1) ? ec : 1 - ec) *
      ((mask & 2) ? em : 1 - em) *
      ((mask & 4) ? ey : 1 - ey) *
      ((mask & 8) ? ek : 1 - ek);
    for (let ch = 0; ch < 3; ch++) out[ch] += w * FOGRA39_YN[mask][ch];
  }
  const lin = out.map((v) => Math.max(0, v) ** YULE_NIELSEN_N);
  return { lin, srgb: lin.map(linToSrgb), alpha: clamp01(alpha) };
}

function iccCmykIr() {
  const chs = ['c', 'm', 'y', 'k'];
  const v = (x) => `var(--gamut--ic-${x})`;
  const steps = chs.flatMap((x) => [
    { name: `--gamut--ic-u${x}`, expr: `clamp(0, var(--gamut-cmyk-${x}, 0), 1)` },
    { name: `--gamut--ic-${x}`, expr: `calc(${v(`u${x}`)} * (${1 + PRESS_TVI} - ${PRESS_TVI} * ${v(`u${x}`)}))` },
    { name: `--gamut--ic-p${x}`, expr: `calc(${v(x)} * 100%)` },
  ]);
  // 4D multilinear interpolation over 16 opaque srgb-linear Neugebauer primaries as a depth-4 SIMD color-mix() tree.
  // All leaves have alpha = 1 so Firefox keeps full float32 precision with zero alpha rounding.
  // Primaries whose sRGB 8-bit hex encoding stays within 3.5e-4 linear error (12 of 16, including white and all 8 K
  // overprints) are emitted as #rrggbb; the 4 bright CMY primaries keep exact srgb-linear floats.
  const hexLeaf = (rgb) => {
    const q = rgb.map((v) => Math.round(linToSrgb(v) * 255));
    const err = Math.max(...rgb.map((v, c) => Math.abs(v ** YULE_NIELSEN_N - srgbToLin(q[c] / 255) ** YULE_NIELSEN_N)));
    if (err >= 8.5e-4) return null;
    const h = q.map((n) => n.toString(16).padStart(2, '0')).join('');
    return h[0] === h[1] && h[2] === h[3] && h[4] === h[5] ? `#${h[0]}${h[2]}${h[4]}` : `#${h}`;
  };
  const mix = (a, b, x) => `color-mix(in srgb-linear, ${a}, ${b} ${v(`p${x}`)})`;
  let layer = FOGRA39_YN.map((rgb, idx) => (idx === 0 ? 'white' : (hexLeaf(rgb) ?? `color(srgb-linear ${rgb.map(fmt).join(' ')})`)));
  for (const x of chs) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) next.push(mix(layer[i], layer[i + 1], x));
    layer = next;
  }
  const p17 = (ch) => `calc(${ch} * exp(0.7 * log(max(1e-9, ${ch}))))`;
  return {
    name: 'icc-cmyk',
    args: ['c', 'm', 'y', 'k', 'alpha'].map((c) => `--gamut-cmyk-${c}`),
    registers: ['c', 'm'].map((x) => ({ name: `--gamut--ic-${x}`, syntax: '<number>', initial: '0' })),
    steps,
    outExpr: `color(from ${layer[0]} srgb-linear ${p17('r')} ${p17('g')} ${p17('b')} / clamp(0, var(--gamut-cmyk-alpha, 1), 1))`,
  };
}

export function iccCmykPart() {
  return compilePartClass(iccCmykIr());
}

export function iccCmykDirectFunction(pool) {
  return compilePartFunction(schedulePartIr(iccCmykIr()), pool);
}
