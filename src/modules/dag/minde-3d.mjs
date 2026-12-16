// Three-evaluation coupled face solver DAG for .gamut-minde-3d / --gamut-minde-3d().
// Shared by modules/dag/bundles/analysis.mjs and the standalone helper in modules/hw-alu.mjs.
// SPDX-License-Identifier: MIT
import { rgbFace, axes, normalEquations, faceRows, faceMoves } from './face-solver.mjs';
import { Dag } from './ir.mjs';
import { GMA_TARGET_ENUM } from '../cam16-fit-hw.mjs';

export function buildMinde3dDag({
  h = 0.015, half = 0.04, scale = 1000, divW0 = 1000, encScale = 0.02, project,
} = {}) {
  const d = new Dag('minde-3d');
  d.sharePow = true;
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'transparent', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true, space: 'xyz' });
  const wl = d.input('--gamut-wl', { kind: 'num', defaultVal: 1 });
  const tgt = d.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true, syntax: GMA_TARGET_ENUM });
  const { clipTgt, encoded, guard, assign } = rgbFace(d, tgt);

  // Weight lightness inside the squared OKLab norm. The same norm is read by every step.
  const sq = d.pow(d.hypot(d.mul(d.sub('l', 0.5), d.sqrt(d.max(0, wl))), 'a', 'b'), 2);
  if (project) {
    let nt;
    const evalW = e => d.mix('oklab', e, nt ??= d.pin(d.rel(inSafe, 'oklab', [d.sub(0.625, d.mul(0.25, 'l')), d.mul(-0.25, 'a'), d.mul(-0.25, 'b')], 1), { name: 'nt', reason: 'minde-neg-target' }), { pA: 0.2 });
    return project({ d, tgt, rawIn, input: inSafe, wl, clip: clipTgt, residual: evalW, sq });
  }

  const OK = 'oklab';
  const RGB = ['r', 'g', 'b'], empty = [null, null, null];
  const rgb = (c, ch, a = 1) => d.rel(c, tgt, ch, a);
  const lab = (c, ch, a = 1) => d.rel(c, OK, ch, a);
  const mix = (a, b) => d.mix(OK, a, b), both = (a, b) => d.mix(tgt, a, b);
  const bound = x => d.clamp(0, x, 1);
  const on = (i, v) => empty.with(i, v);
  const saved = [];
  const pin = (expr, name, needsGuard = true) => {
    const result = d.pin(expr, { name, reason: 'face-' + name });
    if (needsGuard) saved.push(result);
    return result;
  };

  // Test the encoded input against its clip. Both sides agree inside the cube and the outside path reuses e0.
  const first = encoded(inSafe);
  const low = x => d.pow(d.min(0, x), 2), high = x => d.max(0, d.sub(x, 1));
  // Carry clamp(0, 0.25 * wl, 1) in alpha so the quadratic-space face seed scales positive overflow with lightness weight.
  const srcS = rgb(first, RGB, d.mul(0.25, wl));
  const a = 'alpha';
  const seedRGB = [
    bound(d.sqrt(d.max(0, d.add(d.sub(d.mul('r', d.abs('r')), d.mul(0.5, d.add(low('g'), low('b')))), d.mul(a, d.mul(4, high('g'))))))),
    bound(d.sqrt(d.max(0, d.add(d.add(d.mul('g', d.abs('g')), d.mul(a, d.add(d.mul(0.8, high('r')), d.mul(0.5, high('b'))))), d.mul(low('b'), 0.6))))),
    bound(d.sqrt(d.max(0, d.sub(d.add(d.sub(d.mul('b', d.abs('b')), d.mul(low('r'), 0.2)), d.mul(low('g'), d.sub(0.4, d.mul(0.2, 'b'))), d.mul(high('r'), d.mul(0.3, a))), d.mul(high('g'), 0.4))))),
  ];

  // Pick one face of the target RGB cube by overflow (4x on positive green), storing its code (1/4, 1/2, 3/4) in alpha.
  const scoreCh = (x) => d.max(low(x), x === 'g' ? d.mul(4, d.sub(x, 1)) : d.sub(x, 1));
  const scores = rgb(first, RGB.map(scoreCh));
  const seed = assign(scores, rgb(srcS, seedRGB, null), pin);
  const { red, blue, fr, fb, columns } = axes(d);

  // Single coupled 2x2 Gauss-Newton pass on the chosen face, stepping in (x + half)^2.
  // Negate the seeded OKLab point once: A' = 0.5*(p - pt) and w0' = 0.5*(in - pt) keep identical Gram and RHS.
  const nPt = pin(lab(seed, [d.sub(1, 'l'), d.neg('a'), d.neg('b')], 1), 'npt', true);
  const w0 = pin(mix(nPt, lab(inSafe, ['l', 'a', 'b'], 1)), 'w0', true);
  const col = (channels, i) => pin(mix(nPt, rgb(seed, channels)), 'j0' + i, true);
  const [A, B] = columns(h, col);
  const sqS = d.mul(scale, sq);
  const { gram, rhs } = normalEquations(d, { lab, mix, on, pin, A, B, w: w0, sq, scale, divisor: divW0, n: 0 });
  const rows = faceRows(d, { lab, rgb, mix, on, pin, gram, rhs, point: seed, red, blue, half, step: h / 2, n: 0 });
  const moves = faceMoves(d, { lab, mix, rgb, on, rows, h, half, encScale });
  const pair = rgb(both(...moves), [d.sub(d.mul(2, 'r'), 1), null, d.sub(d.mul(2, 'b'), 1)], null);
  const move = rgb(both(pair, rgb(seed, empty, 'alpha')),
    [d.mul('r', fr), d.add(d.mul(red, 'r'), d.mul(blue, 'b')), d.mul('b', fb)], 1);
  // Propagate unreadable --gamut-wl past the registered color barriers (FL5).
  const point = rgb(both(rgb(seed, RGB, null), move), RGB.map(x => bound(d.mul(2, x))), d.clamp(1, wl, 1));

  guard(first, inSafe, point, [...saved, sqS]);
  d.output('--gamut-out', d.keepAlpha(point, rawIn, { space: tgt }));
  return d;
}
