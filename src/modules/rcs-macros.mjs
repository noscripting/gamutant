// Stateless lexical Relative Color Syntax (RCS) channel macros & single-expression color transforms.
// Shared by standalone colorimetry classes (.cvd-sim, .relight) and .gamut-pipe 4-slot @layer stages
// with zero internal @property registers, zero animations, and zero wrapper elements.
import { MACHADO_MATRICES as MACHADO, xyzMatrixRows } from './common.mjs';
import { BRADFORD_FWD, BRADFORD_INV, WHITE_LMS } from './adapt.mjs';

const CH_RGB = ['r', 'g', 'b'];

export { xyzMatrixRows };

export const PIPE_CONTRAST_MACROS = Object.freeze([
  '--gamut--pm-va: calc(round(clamp(0, r, 1) * 255) / 255) calc(round(clamp(0, g, 1) * 255) / 255) calc(round(clamp(0, b, 1) * 255) / 255);',
  '--gamut--pm-vm: (0.2126 * r + 0.7152 * g + 0.0722 * b);',
  '--gamut--pm-vl: calc(r + (max(0, sign(alpha - 0.5)) - r) * abs(2 * alpha - 1)) calc(g + (max(0, sign(alpha - 0.5)) - g) * abs(2 * alpha - 1)) calc(b + (max(0, sign(alpha - 0.5)) - b) * abs(2 * alpha - 1)) / calc(0.375 + 0.125 * sign(alpha - 0.5));',
  '--gamut--pm-vu: calc(clamp(0, round(down, r * 255 + (alpha - 0.25) * 3.999996, 1), 255) / 255) calc(clamp(0, round(down, g * 255 + (alpha - 0.25) * 3.999996, 1), 255) / 255) calc(clamp(0, round(down, b * 255 + (alpha - 0.25) * 3.999996, 1), 255) / 255) / 1;',
]);

export const PIPE_MACROS = Object.freeze([
  '--gamut--pm-l3: pow(max(0, l + 0.3963377774 * alpha * a + 0.2158037573 * alpha * b), 3);',
  '--gamut--pm-m3: pow(max(0, l - 0.1055613458 * alpha * a - 0.0638541728 * alpha * b), 3);',
  '--gamut--pm-s3: pow(max(0, l - 0.0894841775 * alpha * a - 1.2914855480 * alpha * b), 3);',
  '--gamut--pm-in: (2 * min(1, sign(0.50002 - max(abs(4.0767416621 * var(--gamut--pm-l3) - 3.3077115913 * var(--gamut--pm-m3) + 0.2309699292 * var(--gamut--pm-s3) - 0.5), abs(-1.2684380046 * var(--gamut--pm-l3) + 2.6097574011 * var(--gamut--pm-m3) - 0.3413193965 * var(--gamut--pm-s3) - 0.5), abs(-0.0041960863 * var(--gamut--pm-l3) - 0.7034186147 * var(--gamut--pm-m3) + 1.7076147010 * var(--gamut--pm-s3) - 0.5))) + 1) - 1);',
  '--gamut--pm-fi: clamp(0, l, 1) calc(a * max(0, sign(l * (1 - l)))) calc(b * max(0, sign(l * (1 - l)))) / 0.5;',
  '--gamut--pm-ff: l calc(a * min(1, alpha + 0.0009765625 * max(0, var(--gamut--pm-in)))) calc(b * min(1, alpha + 0.0009765625 * max(0, var(--gamut--pm-in)))) / 1;',
  '--gamut--pm-fc: clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none;',
  '--gamut--pm-wc: r g b / calc(0.5 + 0.5 * (max(0, sign(0.179129 - alpha)) * clamp(0, (max(1, var(--gamut-ratio, 4.5)) * (alpha + 0.05) - 0.05 - alpha) / max(0.000001, 1 - alpha), 1) - (1 - max(0, sign(0.179129 - alpha))) * (1 - clamp(0, ((alpha + 0.05) / max(1, var(--gamut-ratio, 4.5)) - 0.05) / max(0.000001, alpha), 1))));',
]);

// Pre-multiplied 3x3 Bradford chromatic adaptation matrix in XYZ-D65 for fixed illuminant pairs.
export function bradfordMatrix(from = 'd65', to = 'd50') {
  const s = WHITE_LMS[from] ?? WHITE_LMS.d65;
  const d = WHITE_LMS[to] ?? WHITE_LMS.d50;
  const gain = [0, 1, 2].map((i) => d[i] / s[i]);
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) =>
    BRADFORD_INV[r][0] * gain[0] * BRADFORD_FWD[0][c]
    + BRADFORD_INV[r][1] * gain[1] * BRADFORD_FWD[1][c]
    + BRADFORD_INV[r][2] * gain[2] * BRADFORD_FWD[2][c]));
}

// 9-step unserialized nested oklab(from ...) sRGB chroma bisection (0 internal @property registers), preserving input alpha.
export function fitSrgbExpr(src) {
  let e = `oklab(from ${src} var(--gamut--pm-fi))`;
  const deltas = [0.25, 0.125, 0.0625, 0.03125, 0.015625, 0.0078125, 0.00390625, 0.001953125, 0.0009765625];
  for (const d of deltas) {
    e = `oklab(from ${e} l a b / calc(alpha + ${d} * var(--gamut--pm-in)))`;
  }
  const fitted = `color(from oklab(from ${e} var(--gamut--pm-ff)) srgb var(--gamut--pm-fc))`;
  return `color(from color-mix(in srgb, ${fitted}, color(from ${src} srgb none none none / calc(0.5 + alpha / 2))) srgb r g b / calc(2 * alpha - 1))`;
}

// Stateless WCAG 2.2 readable-text solver honoring --gamut-ratio (default 4.5), 0 internal @property registers.
// Hop through xyz-d65 before srgb so Chrome bypasses skcms powf_ (0/255 error across all 3 engines).
export function readableTextExpr(src) {
  return `color(from color(from color(from color(from color(from color(from ${src} srgb var(--gamut--pm-va)) srgb-linear r g b / calc(var(--gamut--pm-vm))) srgb-linear var(--gamut--pm-wc)) srgb-linear var(--gamut--pm-vl)) xyz-d65 x y z / alpha) srgb var(--gamut--pm-vu))`;
}

// Stateless Machado 2009 linear-sRGB CVD channel rows honoring --gamut-severity (default 1).
export function cvdRows(kind) {
  const mat = MACHADO[kind];
  const sev = 'clamp(0, var(--gamut-severity, 1), 1)';
  return mat.map((row, i) => {
    const terms = row.map((v, j) => {
      const d = +(v - (i === j ? 1 : 0)).toFixed(6);
      const abs = String(Math.abs(d));
      return j === 0 ? `${d < 0 ? '-' : ''}${abs} * ${CH_RGB[j]}` : `${d < 0 ? ' - ' : ' + '}${abs} * ${CH_RGB[j]}`;
    }).join('');
    return `clamp(0, ${CH_RGB[i]} + ${sev} * (${terms}), 1)`;
  }).join(' ');
}

export function cvdExpr(src, kind) {
  return `color(from ${src} srgb-linear ${cvdRows(kind)} / alpha)`;
}
