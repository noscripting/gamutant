// Safari 27.2 converts negative Rec. 2020 and ProPhoto channels to zero.
// A trial can still tell us whether it lies inside the cube, but converting
// its RGB back to OkLCh would move both the lightness and the hue.
export const INSIDE_RGB = 'sign(min(r, g, b, 1 - max(r, g, b)) - 1e-6)';

// The trial carries C / 2 in alpha (the edge search reaches C = 1.536).
// Move by the signed half-width, keeping the search's .021 chroma floor.
// The mix fills the two missing coordinates from the original axis. Its
// missing alpha preserves the updated C / 2 for the next step.
export function chromaStep(trial, axis, target, direction, width) {
  const delta = +(width / 2).toPrecision(8);
  const moved = `color(from ${trial} ${target} 0 0 0 / max(.0105, alpha + ${delta} * ${direction}))`;
  return `color-mix(in oklch, ${axis}, oklch(from ${moved} none calc(alpha * 2) none))`;
}
