// Clipping at the sample points creates a kink in every mixed axis.
// The font samples these polynomials and clips the reconstructed result.
export const rawFilm = {
  cine: ([r, g, b]) => {
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const sh = (1 - l) * (1 - l);
    const hi = l * l;
    return [
      r * (1.08 + 0.14 * hi - 0.16 * sh) + 0.05 * hi,
      g * (1.02 + 0.04 * sh) + 0.03 * sh,
      b * (0.94 + 0.22 * sh - 0.12 * hi) + 0.08 * sh,
    ];
  },
  kodak: ([r, g, b]) => {
    const s = (x) => 0.15 * x + 0.85 * x * x * (3 - 2 * x);
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    const lr = s(r), lg = s(g), lb = s(b);
    return [
      0.94 * lr + 0.08 * lg - 0.02 * lb + 0.04 * l * (1 - l),
      0.03 * lr + 0.96 * lg + 0.01 * lb,
      -0.04 * lr + 0.08 * lg + 0.92 * lb + 0.05 * (1 - l) * (1 - l),
    ];
  },
};

export const filmCurves = Object.fromEntries(Object.entries(rawFilm).map(([id,f])=>
  [id,rgb=>f(rgb).map(x=>Math.min(1,Math.max(0,x)))]));
