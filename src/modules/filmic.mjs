// ACES filmic by Narkowicz, encoded with the sRGB transfer curve.
// The LUT and the font sample this same function on each input axis.
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const oetfJs = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055);
const acesNarkowicz = (x) => (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);

export const filmic = x => oetfJs(clamp01(acesNarkowicz(x)));
