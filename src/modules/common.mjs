// What every part's CSS is written with: the seed color a part reads, the in-gamut test held in a color's alpha, the
// guards, a `none` hue made explicit, and a part's steps as registered numbers (registered()).
import { steps as stepGraph, REGISTERED } from '../lib/steps.mjs';
import { okLit } from './oklab.mjs';
import { NOT_ALPHA_SUPPORTS } from './capabilities.mjs';
export {
  GUARD, IF_SUPPORTS, NOT_IF_SUPPORTS, APPLE_SYSTEM_FONT, ALPHA_SUPPORTS, NOT_ALPHA_SUPPORTS, NOT_NATIVE_ALPHA_SUPPORTS,
  FIREFOX_SUPPORTS, NOT_FIREFOX_SUPPORTS, ALPHA_NOT_FIREFOX_SUPPORTS,
  P3_LINEAR_SUPPORTS, COLOR_MIX_3_SUPPORTS, NOT_COLOR_MIX_3_SUPPORTS,
  NOT_PCT_DIV_SUPPORTS, FN_SUPPORTS, CHROME_FN_SUPPORTS,
} from './capabilities.mjs';
// rec2020, a98-rgb and prophoto-rgb have no linear form CSS parses, so for them (--gamut--lin: srgb-linear) a test reads
// the target's linear channels from srgb-linear's by its matrix, set as text (mapping.mjs secRows(): --gamut--dist, the same
// distance as 0.5 - max(|R - 0.5|, |G - 0.5|, |B - 0.5|), which names each row once, and --gamut--sec-r, -g, -b, the rows,
// for the secant); unset, the text as before. Not the encoded channels: WebKit 26.4 converts to rec2020 and prophoto-rgb
// with negative channels as 0 (oklch(0.22198 0.1 92.79) to prophoto-rgb 0.096078 0.07467 0), and the next step reads the
// point back from that clipped color (relative chroma to rec2020 came out up to 16/255 off)
export const X = Object.fromEntries(['r', 'g', 'b'].map((x) => [x, `var(--gamut--sec-${x}, ${x})`]));
export const DIST = 'var(--gamut--dist, min(r, g, b, 1 - max(r, g, b)))';
export const test = (from, flag = DIST) => `color(from ${from} var(--gamut--lin) r g b / ${flag})`;
// Unified CSS Color 4 + Values 4 capability guard is re-exported from ./capabilities.mjs.
export const SEED = 'var(--gamut-in, oklch(var(--gamut-l, 0.5) var(--gamut-c, 0) var(--gamut-h, 0)))';
// The input as the mappers read it, registered once (--gamut--in0): a `none` hue as 0 in the input's own space. WebKit
// 26.4 converts a `none` hue in lch() or oklch() as grey (QUIRKS.md Q3), lightness included (lch(50 200 none) as
// oklch(0.569 0 0)), unless a relative color in that same space reads it first, and an lch() hop greys an oklch() none
// hue as an oklch() hop greys an lch() one; hsl() and hwb() convert right. So two readings mixed in OKLab: through oklch
// at alpha 1, or 0 where it came out grey (chroma 1e-6 or less), and through lch at alpha 1e-6, its chroma capped at 400
// (oklch(0.7 1e9 30) comes back from the lch hop with lightness 0): it weighs 1e-6 of the first where both are right,
// and all where the first is grey; lightness rounded to 1e-6, so that 0 and 1 (CSS Color 4 §14.2.2's black and white)
// stay exact. Kept as oklch, as the mappers read it. (Three readings with flags weighing 0 or 1, exact, made a currentColor page load in
// 580 ms in WebKit, over the load bound its checks hold, 2 x 110 + 300 ms; this, 470 ms.)
const GREY = 'clamp(0, sign(c - 0.000001), 1)';
export const IN0 = `oklch(from color-mix(in oklab, oklab(from oklch(from ${SEED} l c calc(h) / ${GREY}) l a b / alpha), oklab(from lch(from ${SEED} l min(c, 400) calc(h)) l a b / 0.000001)) round(l, 0.000001) c calc(h) / 1)`;
// Chrome 158 carries a missing hue (`none`) from hsl()/lch() into oklch(from ...), and marks oklch() hue powerless
// below chroma 0.02: hopping through oklab() resolves `none` in the input's own space first, and scaling low-chroma
// (a, b) by 1000 (flagged in alpha = 0.5) keeps the hue past Chrome 158's 0.02 threshold while reading the input once.
const LO_C = 'clamp(0, sign(0.05 - hypot(a, b)), 1)';
export const IN0_ONE = `oklch(from oklab(from ${SEED} l calc(a * (1 + 999 * ${LO_C})) calc(b * (1 + 999 * ${LO_C})) / calc(1 - 0.5 * ${LO_C})) round(l, 0.000001) calc(c / (1 + 1998 * (1 - alpha))) calc(h) / 1)`;
// the input's alpha on a mapped color whose alpha is none: it rides as 0.5 + alpha / 2 and is unpacked after (Chrome mixes
// to alpha 0 as transparent black, dropping the color)
export const alphaLin = (x, S = 'var(--gamut--lin)') => `color(from color-mix(in ${S}, ${x}, color(from ${SEED} ${S} none none none / calc(0.5 + alpha / 2))) ${S} r g b / calc(2 * alpha - 1))`;

// The cusp of a hue (its color of most chroma) on the target's cube: on the hexagon of the cube's edges ((1, u, 0) and so
// on in linear light, position s in [0, 6)), the s whose OKLCH hue is the color's. s starts from knots by hue
// (seekStart(), seeker/start.mjs's knots: on the cyan-blue edge on a square-root scale, below the hue's peak there), then
// Newton steps, the slope from a second point at s + 0.001. The hues meet in one color-mix() (the point's as hue, the
// second's / 360 as l, the color's as 0.25 + h / 720 as c, from t, which keeps the hue from being powerless). s rides in
// a linear channel (Firefox rounds alpha through registers and color-mix(), so alpha only crosses from one space to


export const n9 = (x) => +x.toPrecision(9);

// An input color whose hue is `none` (oklch(0.65 0.2 none), lch(55 70 none)) converts as grey in WebKit (QUIRKS.md Q3),
// but a relative color in its own space reads the none as 0, as CSS Color 4 §4.4 has it. Which space is the input's
// own, CSS can't tell, and an lch() hop greys an oklch() none hue in WebKit as an oklch() hop greys an lch() one
// (2026-10-27), so three readings: the input as given, oklch(from … l c h) and lch(from … l c h). Registers (prefix):
// g, the three chromas in one color as oklch's l (clamped to 1), c and h; h, the hop of more chroma; x and o, flags
// whose alpha is 1 for the input and for the hop. The hop wins only where the input, as converted, is grey (chroma
// under 0.001) and the hop's chroma exceeds that by 0.001, which a greyed none hue alone does (an HDR input, whose hops
// clamp its lightness, never does; a none hue of chroma under 0.001 stays grey). Elsewhere, every color in Chrome and
// Firefox included, pick() is the input itself, exactly: as text (a registered color reaches var() at 6 digits in
// WebKit), premultiplied by alpha 1 and unpremultiplied by powers of two; its alpha 1/2, which no reader takes.
export const noneHue = (src, prefix) => {
  const A = `oklch(from ${src} l c calc(h) / 1)`, B = `lch(from ${src} l c calc(h))`; // (B's alpha: w() and g read it as none)
  const r = (n) => `var(${prefix}${n})`, flag = (a) => `oklch(from ${r('g')} none none none / calc(${a}))`;
  const aWins = 'min(1, sign(c - h) + 1)', hop = 'max(0, sign(min(0.001, max(c, h) - 0.001) - l))';
  const w = (space, kw, c, f) => `color-mix(in ${space}, color(from ${c} ${space} ${kw} / none) 100%, ${f} 0%)`;
  return {
    props: ['g', 'h'].map((n) => `@property ${prefix}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`).join('\n'),
    decls: [`${prefix}g: color-mix(in oklch, color-mix(in oklch, oklch(from color(from ${src} xyz-d65 x y z) c none none / none), oklch(from ${A} none c none / none)), oklch(from ${B} none none c / none));`,
      `${prefix}h: color-mix(in xyz-d65, ${w('xyz-d65', 'x y z', A, flag(aWins))}, ${w('xyz-d65', 'x y z', B, flag(`1 - ${aWins}`))});`,
      `${prefix}x: ${flag(`1 - ${hop}`)};`, `${prefix}o: ${flag(hop)};`],
    pick: (space, kw) => `color-mix(in ${space}, ${w(space, kw, src, r('x'))}, ${w(space, kw, r('h'), r('o'))})`,
  };
};

// The color keeps its authored space and missing channels. Use the typed function
// parameter on both sides of its comparison, and retain the raw input on the ordinary path.
export function restoreMissingHue(property, source, comparison = source) {
  const select = (space) => `style(${property}: ${space}(from ${comparison} l c none / alpha)): ${space}(from ${source} l c calc(h) / alpha)`;
  return `if(${select('oklch')}; ${select('lch')}; else: ${source})`;
}

// WebKit Q3 none-hue input guard gated by NOT_ALPHA_SUPPORTS (0 us overhead in Chrome/Firefox;
// preserves HDR > 1, negative linear channels, alpha, and oklch/lch `none` hue in WebKit 26.4).
export function noneHueGuardCss(selectors, { prop = '--gamut--in', src = 'var(--gamut-in, black)', prefix = '--gamut--q3-', register = false } = {}) {
  const nh = noneHue(src, prefix);
  const sel = Array.isArray(selectors) ? selectors.join(', ') : selectors;
  const pickLin = `color(from color-mix(in srgb-linear, color(from ${nh.pick('srgb-linear', 'r g b')} srgb-linear r g b / none), color(from ${src} srgb-linear none none none / calc(0.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;
  const regProp = register ? `\n@property ${prop} { syntax: '<color>'; inherits: false; initial-value: transparent; }` : '';
  return `${nh.props}${regProp}\n${sel} { ${prop}: ${src}; }\n${NOT_ALPHA_SUPPORTS} {\n  ${sel} { ${nh.decls.join(' ')} ${prop}: ${pickLin}; }\n}`;
}
// A hue input as oklch()'s: a number of degrees or an angle (deg, rad, grad, turn); none, or anything else, 0. Two
// registers, a number and an angle, each its type's initial where the input is the other.
export const hueRegs = (prefix, input) => ({
  props: `@property ${prefix}hn { syntax: '<number>'; inherits: false; initial-value: 0; }\n@property ${prefix}ha { syntax: '<angle>'; inherits: false; initial-value: 0deg; }`,
  decls: `${prefix}hn: var(${input}, 0); ${prefix}ha: var(${input}, 0deg);`,
  angle: `(var(${prefix}hn) * 1deg + var(${prefix}ha))`,
});
// Number inputs as registered <number>s, so one that isn't a number (none, 90%, a unit) reads as its initial (0), the

export const numRegs = (prefix, inputs) => ({
  props: inputs.map(([n]) => `@property ${prefix}${n} { syntax: '<number>'; inherits: false; initial-value: 0; }`).join('\n'),
  decls: inputs.map(([n, input, def]) => `${prefix}${n}: var(${input}, ${def});`).join(' '),
});


// writes a step read once, and cheap enough, where it is read, one register fewer
export function registered(prefix, cls, list, outs) {

  // the gamut constants' names change no choice and the sRGB results stay as they were
  const run = (lit, storage) => {
    const props = [], g = stepGraph({ prefix, as: REGISTERED, sel: () => cls, weigh: (e) => e.length + 100, storage,
      keep: (x, e) => { props.push(`@property ${prefix}${x} { syntax: '<number>'; inherits: false; initial-value: 0; }`); return `${prefix}${x}: calc(${e});`; } });
    for (const [x, e] of list) g.step(x, lit(e));
    g.out(cls, Object.keys(outs), Object.values(outs).map(lit), true);
    return { ...g.emit(), props };
  };
  const kept = new Set(run(okLit).report.match(/kept: ([^;]*);/)[1].split(' '));
  const { rules, props } = run((e) => e, Object.fromEntries(list.map(([x]) => [x, kept.has(x) ? 'keep' : 'inline'])));
  return `${props.join('\n')}\n${rules.join('\n')}`;
}

// The style query that tells a currentColor input apart, as written (an unregistered input matches its own spelling):
// where a part's steps would copy currentColor's unresolved text through every path (1.2 s an element in Chrome 155),
// the input is gated to transparent instead (Chrome's if(), on the element itself; a style query on the parent would
// also gate a nested part's own input, so none is used)
export const CURRENT = (p) => `style(${p}: currentcolor) or style(${p}: currentColor)`;
// @supports capability guards (IF_SUPPORTS, ALPHA_SUPPORTS, FN_SUPPORTS, etc.) are defined in ./capabilities.mjs.

// Shared perceptual constants: Machado, Oliveira & Fernandes (2009) severity-1.0 linear-sRGB CVD simulation matrices,
// WCAG 2 relative luminance weights, and APCA W3 0.0.98G-4g luminance weights and soft black clamp.
export const MACHADO_MATRICES = Object.freeze({
  protan: Object.freeze([
    Object.freeze([0.152286, 1.052583, -0.204868]),
    Object.freeze([0.114503, 0.786281, 0.099216]),
    Object.freeze([-0.003882, -0.048116, 1.051998]),
  ]),
  deutan: Object.freeze([
    Object.freeze([0.367322, 0.860646, -0.227968]),
    Object.freeze([0.280085, 0.672501, 0.047413]),
    Object.freeze([-0.01182, 0.04294, 0.968881]),
  ]),
  tritan: Object.freeze([
    Object.freeze([1.255528, -0.076749, -0.178779]),
    Object.freeze([-0.078411, 0.930809, 0.147602]),
    Object.freeze([0.004733, 0.691367, 0.3039]),
  ]),
});
export const WCAG_WEIGHTS = Object.freeze([0.2126, 0.7152, 0.0722]);
export const APCA_WEIGHTS = Object.freeze([0.2126729, 0.7151522, 0.072175]);
export const APCA_SOFT_CLAMP = Object.freeze({ threshold: 0.022, exponent: 1.414, blackY: 0.022 ** 1.414 });

export function evalApcaLc(fgSrgb, bgSrgb) {
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const soft = (y) => (y >= APCA_SOFT_CLAMP.threshold ? y : y + (APCA_SOFT_CLAMP.threshold - y) ** APCA_SOFT_CLAMP.exponent);
  const apY = (c) => soft(APCA_WEIGHTS[0] * clamp01(c[0]) ** 2.4 + APCA_WEIGHTS[1] * clamp01(c[1]) ** 2.4 + APCA_WEIGHTS[2] * clamp01(c[2]) ** 2.4);
  const Yt = apY(fgSrgb), Yb = apY(bgSrgb);
  if (Math.abs(Yb - Yt) < 0.0005) return 0;
  if (Yb > Yt) {
    const s = (Yb ** 0.56 - Yt ** 0.57) * 1.14;
    return s < 0.1 ? 0 : (s - 0.027) * 100;
  }
  const s = (Yb ** 0.65 - Yt ** 0.62) * 1.14;
  return s > -0.1 ? 0 : (s + 0.027) * 100;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

const fmtFixed = (x, prec = 6) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(prec)).replace(/^(-?)0\./, '$1.'));

// Format a 3x3 matrix as three `calc(a * x + b * y + c * z)` channel expressions for xyz-d65 RCS.
export function xyzMatrixRows(mat, { prec = 6 } = {}) {
  return mat.map((row) => {
    const body = row.map((v, j) => {
      const s = fmtFixed(Math.abs(v), prec);
      const ch = 'xyz'[j];
      return j === 0 ? `${v < 0 ? '-' : ''}${s} * ${ch}` : `${v < 0 ? ' - ' : ' + '}${s} * ${ch}`;
    }).join('');
    return `calc(${body})`;
  }).join(' ');
}

export function srgbToLinear(c) {
  const v = clamp01(c);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(c) {
  const v = clamp01(c);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * (v ** (1 / 2.4)) - 0.055;
}

export function mul3x3(a, b) {
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) =>
    a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c]));
}

export function inv3x3(m) {
  const [a, b, c] = m[0];
  const [d, e, f] = m[1];
  const [g, h, i] = m[2];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}

export function matVec3(m, v) {
  return m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
}

const M_SRGB_TO_XYZ = [
  [0.4124564, 0.3575761, 0.1804375],
  [0.2126729, 0.7151522, 0.0721750],
  [0.0193339, 0.1191920, 0.9503041],
];

const M_BRADFORD = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
];

const S2L = mul3x3(M_BRADFORD, M_SRGB_TO_XYZ);
const L2S = inv3x3(S2L);
export const D65_XYZ = [0.95047, 1.0, 1.08883];
export const D50_XYZ = [0.96422, 1.0, 0.82521];

// Build an exact CIE Bradford 3x3 chromatic adaptation matrix in RGB between two XYZ white points.
export function makeBradfordWhitePointMatrix(srcXyz = D65_XYZ, dstXyz = D50_XYZ) {
  const lms = (xyz) => [0, 1, 2].map((r) =>
    M_BRADFORD[r][0] * xyz[0] + M_BRADFORD[r][1] * xyz[1] + M_BRADFORD[r][2] * xyz[2]);
  const srcLms = lms(srcXyz);
  const dstLms = lms(dstXyz);
  const gain = [0, 1, 2].map((i) => dstLms[i] / srcLms[i]);
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) =>
    L2S[r][0] * gain[0] * S2L[0][c]
    + L2S[r][1] * gain[1] * S2L[1][c]
    + L2S[r][2] * gain[2] * S2L[2][c]));
}

// Build a dynamic CIE Bradford white-balance 3x3 matrix from an estimated scene mean RGB (0..255).
export function makeBradfordAwbMatrix(meanRgb255) {
  const src = meanRgb255.map((c) => Math.max(1, c) / 255);
  const gray = (src[0] + src[1] + src[2]) / 3;
  const d65Lms = [0, 1, 2].map((i) => S2L[i][0] + S2L[i][1] + S2L[i][2]);
  const srcLms = [0, 1, 2].map((i) => Math.max(0.02, S2L[i][0] * src[0] + S2L[i][1] * src[1] + S2L[i][2] * src[2]));
  const gain = [0, 1, 2].map((i) => Math.max(0.3, Math.min(2.8, (d65Lms[i] * gray) / srcLms[i])));
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) =>
    L2S[r][0] * gain[0] * S2L[0][c]
    + L2S[r][1] * gain[1] * S2L[1][c]
    + L2S[r][2] * gain[2] * S2L[2][c]));
}
