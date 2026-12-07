
// Gauss-Newton on the destination's linear-RGB unit cube, in a fixed number of steps.
//
//   compileActiveSetGma({ dest, steps })  the sheet: 2 + 3 * steps registered colours, 7 color-mix() a step
//   certifiedMinDeltaE(dest, ct)          the reference: the nearest point of the cube in OKLab, in doubles
//   activeSetSolveJs(dest, xt, ct, steps) the algorithm in doubles, written apart from the sheet
//   minde3dModelJs(dest, xt, ct)          the 6-step solver `.minde-3d` was until 2026-11-29, in doubles
//                                         (modules/gma.mjs `minde3dSixStepPart()`; the part is this sheet now)
//
// The problem. OKLab is M2 * cbrt(M1 * x) for x the destination's linear RGB. In c = cbrt(M1 * x) the colour
// difference is a fixed quadratic form, |c - ct|_G with G = M2^T M2, so all the curvature is in the gamut: the
// face x_k = b is the cubic surface N_k . c^3 = b (N = M1^-1). The nearest point of the cube to a colour outside
// it lies on a face, an edge or a vertex, and which one is the unknown: its set of channels held at a bound (the
// active set; Nocedal & Wright, Numerical Optimization, ch. 16) is not the set the colour itself violates.
// Measured on 2,000 Display-P3 colours outside sRGB (test/active-set-gma-check.mjs): the two sets differ for
// 121 of them, and holding the violated channels leaves up to 36.7/255.
//
// The step. With K = dc/dx (column i is M1[., i] / (3 c^2)) a Gauss-Newton step over a free set F minimises
// |K_F delta + d|_G, d = c - ct, so delta_i = -a_i . d with a_i the covector dual to K_i within F:
//   F = {i}        a_i = G K_i / (K_i . G K_i)
//   F = {i, f}     a_i = (K_f x w) / det[K_i, K_f, w],  w = G^-1 nu_w the G-normal of the held face w
//   F = {0, 1, 2}  a_i = nu_i = 3 N_i c^2
// Every channel gets a tentative value x_i - a_i . d, its covector taken in the free set it would join, and a
// channel is held in the next step when its tentative value left (0, 1): a held channel whose tentative value
// comes back inside is released, a free one that leaves is held (Bertsekas 1982, Projected Newton methods for
// optimization problems with simple constraints, with the release read from the step, one step late, in
// place of the gradient's sign). The state is the clamped triple, and a channel is held exactly when it sits
// at 0 or at 1, so the active set costs no register.
//
// In CSS a colour is three numbers and a relative colour sees one colour. The covectors are a function of the
// state alone; the residual d is one color-mix() of c and -ct. The products a_im * d_m cross two colours, and
// color-mix() only adds, so they are added as logarithms: each side is written as log|v| plus an offset for
// its sign (48 for a, 96 for d), one mix adds them, and the outer colour reads the sign from the band the sum
// fell in. Three dots a step, joined to the state by three mixes: 7 mixes and 3 registers (the residual's
// logarithms, c^2 with the held channels in its signs, the next state). A covector's denominator is the same
// in its three lanes, so it is written once and rides in a nested colour's alpha as a logarithm.
// SPDX-License-Identifier: MIT
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';

// ---------------------------------------------------------------------------------------------------------
// matrices (CSS Color 4's sample code)
// ---------------------------------------------------------------------------------------------------------
const mul = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, a, k) => s + a * B[k][j], 0)));
const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const tr = (m) => m[0].map((_, j) => m.map((r) => r[j]));
const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
const inv3 = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const LINEAR_TO_XYZ = {
  srgb: [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]],
  'display-p3': [[608311 / 1250200, 189793 / 714400, 198249 / 1000160], [35783 / 156275, 247089 / 357200, 198249 / 2500400], [0, 32229 / 714400, 5220557 / 5000800]],
  rec2020: [[63426534 / 99577255, 20160776 / 139408157, 47086771 / 278816314], [26158966 / 99577255, 472592308 / 697040785, 8267143 / 139408157], [0, 19567812 / 697040785, 295819943 / 278816314]],
  'a98-rgb': [[0.57666904291, 0.185558237907, 0.188228646235], [0.297344975251, 0.627363566255, 0.075291458494], [0.0270313613864, 0.0706888525358, 0.991337536838]],
  'prophoto-rgb': [[0.755590742297, 0.112719842659, 0.0821453420953], [0.268321843579, 0.715115256662, 0.0165628997596], [0.00391597276243, -0.0129334428368, 1.09807522083]],
};
const XYZ_TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
const LMS_TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
const G = mul(tr(LMS_TO_OKLAB), LMS_TO_OKLAB);
const GINV = inv3(G);
// A lightness weight w (the distance is w dL^2 + da^2 + db^2, as modules/gma.mjs `.minde-3d` has taken it since
// lab/gma `compileMinDe3D`) changes the metric and nothing else: G(w) = GAB + w GL, G(w)^-1 = PAB + PL / w,
// with GL and PL the outer squares of OKLab's L row and of its inverse's L column.
const M2_INV = inv3(LMS_TO_OKLAB);
const ROW_L = LMS_TO_OKLAB[0];
const COL_L = M2_INV.map((r) => r[0]);
const GL = ROW_L.map((a) => ROW_L.map((b) => a * b));
const PL = COL_L.map((a) => COL_L.map((b) => a * b));
const GAB = G.map((r, i) => r.map((v, j) => v - GL[i][j]));
const PAB = GINV.map((r, i) => r.map((v, j) => v - PL[i][j]));
const UNIT = { G, GINV };
const metricOf = (w = 1) => (w === 1 ? UNIT : {
  G: GAB.map((r, i) => r.map((v, j) => v + w * GL[i][j])),
  GINV: PAB.map((r, i) => r.map((v, j) => v + PL[i][j] / w)),
});

const spaces = new Map();
// M1: destination linear RGB to LMS; N: back; IN: linear sRGB to destination linear; OUT: back
export function gamutSpace(dest) {
  if (!LINEAR_TO_XYZ[dest]) throw new RangeError(`active-set-gma: unknown destination "${dest}" (srgb, display-p3, rec2020)`);
  if (!spaces.has(dest)) {
    const M1 = mul(XYZ_TO_LMS, LINEAR_TO_XYZ[dest]);
    const OUT = mul(inv3(LINEAR_TO_XYZ.srgb), LINEAR_TO_XYZ[dest]);
    spaces.set(dest, { dest, M1, N: inv3(M1), OUT, IN: inv3(OUT), M1S: mul(XYZ_TO_LMS, LINEAR_TO_XYZ.srgb) });
  }
  return spaces.get(dest);
}
export const srgbEncode = (c) => (Math.abs(c) <= 0.0031308 ? 12.92 * c : Math.sign(c) * (1.055 * Math.abs(c) ** (1 / 2.4) - 0.055));
export const srgbDecode = (c) => (Math.abs(c) <= 0.04045 ? c / 12.92 : Math.sign(c) * ((Math.abs(c) + 0.055) / 1.055) ** 2.4);
const cl = (v) => Math.max(0, Math.min(1, v));

// the floor under an LMS value before its cube root: no constant under 0.000001 survives WebKit's

const LMS_FLOOR = 0.000001;
const cOf = (S, x, floor = 1e-12) => mv(S.M1, x).map((l) => Math.cbrt(Math.max(floor, l)));
// the target as the solver holds it: cube roots of its LMS
export const targetOf = (S, xt, floor = 1e-12) => mv(S.M1, xt).map((l) => Math.cbrt(Math.max(floor, l)));
const dist2 = (c, ct, { G } = UNIT) => { const d = [c[0] - ct[0], c[1] - ct[1], c[2] - ct[2]]; return dot(d, mv(G, d)); };
export const deltaEOK = (S, x, ct, metric = UNIT) => Math.sqrt(dist2(cOf(S, x), ct, metric));
export const oklabOf = (c) => mv(LMS_TO_OKLAB, c);

// ---------------------------------------------------------------------------------------------------------
// the reference: the global minimum of DeltaE_OK over the cube, in doubles
// ---------------------------------------------------------------------------------------------------------
// gradient and exact Hessian of 1/2 |oklab(x) - t|^2 in x: g = K^T G d, H = K^T G K + M1^T diag(kappa) M1,
// kappa_m = -2 (G d)_m / (9 c_m^5)
function derivs(S, x, ct, { G } = UNIT) {
  const c = cOf(S, x); const e = c.map((v) => 1 / (3 * v * v));
  const z = mv(G, [c[0] - ct[0], c[1] - ct[1], c[2] - ct[2]]);
  const g = [0, 1, 2].map((k) => S.M1[0][k] * z[0] * e[0] + S.M1[1][k] * z[1] * e[1] + S.M1[2][k] * z[2] * e[2]);
  const H = [0, 1, 2].map((k) => [0, 1, 2].map((j) => {
    let s = 0;
    for (let m = 0; m < 3; m++) {
      for (let n = 0; n < 3; n++) s += S.M1[m][k] * e[m] * G[m][n] * e[n] * S.M1[n][j];
      s += S.M1[m][k] * (-2 * z[m] / (9 * c[m] ** 5)) * S.M1[m][j];
    }
    return s;
  }));
  return { g, H };
}
const solveFree = (H, g, free) => {
  const idx = [0, 1, 2].filter((i) => free[i]); const d = [0, 0, 0];
  if (idx.length === 1) { const i = idx[0]; d[i] = -g[i] / H[i][i]; }
  else if (idx.length === 2) {
    const [i, j] = idx; const det = H[i][i] * H[j][j] - H[i][j] ** 2;
    d[i] = -(H[j][j] * g[i] - H[i][j] * g[j]) / det; d[j] = -(H[i][i] * g[j] - H[i][j] * g[i]) / det;
  } else if (idx.length === 3) return mv(inv3(H), g).map((q) => -q);
  return d;
};
const isFree = (x, g) => [0, 1, 2].map((i) => !((x[i] <= 0 && g[i] > 0) || (x[i] >= 1 && g[i] < 0)));
// a damped, monotone projected Newton from one start, run to a KKT point
function polish(S, x0, ct, metric = UNIT) {
  let x = x0.map(cl); let fx = dist2(cOf(S, x), ct, metric); let lam = 1e-6;
  for (let it = 0; it < 400; it++) {
    const { g, H } = derivs(S, x, ct, metric); const free = isFree(x, g);
    if (Math.hypot(...g.map((v, i) => (free[i] ? v : 0))) < 1e-14) break;
    let ok = false;
    for (let tries = 0; tries < 40; tries++) {
      const Hd = H.map((r, i) => r.map((v, j) => v + (i === j ? lam * (1 + Math.abs(H[i][i])) : 0)));
      const d = solveFree(Hd, g, free);
      const xn = x.map((v, i) => cl(v + d[i])); const fn = dist2(cOf(S, xn), ct, metric);
      if (fn < fx) { x = xn; fx = fn; lam = Math.max(1e-12, lam / 4); ok = true; break; }
      lam *= 8;
    }
    if (!ok) break;
  }
  const { g, H } = derivs(S, x, ct, metric); const free = isFree(x, g);
  const kkt = Math.max(0, ...g.map((v, i) => (free[i] ? Math.abs(v) : 0)));
  // second-order: the exact Hessian on the free channels is positive definite
  const idx = [0, 1, 2].filter((i) => free[i]);
  let convex = true;
  if (idx.length === 1) convex = H[idx[0]][idx[0]] > 0;
  else if (idx.length === 2) convex = H[idx[0]][idx[0]] > 0 && H[idx[0]][idx[0]] * H[idx[1]][idx[1]] - H[idx[0]][idx[1]] ** 2 > 0;
  else if (idx.length === 3) convex = H[0][0] > 0 && H[0][0] * H[1][1] - H[0][1] ** 2 > 0 && det3(H) > 0;
  return { x, f: fx, kkt, convex };
}
// What "certified" means here: every one of the cube's six faces is searched on an n x n grid in cube-root
// coordinates, the best `starts` grid points and the clip are each run to a KKT point, and the lowest is kept.
// The result carries its proof: `kkt` (the projected gradient left), `convex` (a strict local minimum),
// `gridBest` (no grid point is closer) and `second` (the next KKT point found, for ties: the nearest-point map
// of a set that is not convex jumps where two points are equally near).
export function certifiedMinDeltaE(dest, ct, { n = 16, starts = 5, clip = null, weight = 1 } = {}) {
  const metric = metricOf(weight);
  const S = typeof dest === 'string' ? gamutSpace(dest) : dest;
  const cand = [];
  for (let ax = 0; ax < 3; ax++) for (const b of [0, 1]) for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
    const x = [0, 0, 0]; x[ax] = b; x[(ax + 1) % 3] = (i / n) ** 3; x[(ax + 2) % 3] = (j / n) ** 3;
    cand.push([dist2(cOf(S, x), ct, metric), x]);
  }
  cand.sort((a, b) => a[0] - b[0]);
  const from = cand.slice(0, starts).map((q) => q[1]);
  if (clip) from.push(clip.map(cl));
  const sols = [];
  for (const x of from) {
    const p = polish(S, x, ct, metric);
    if (!sols.some((s) => Math.max(...s.x.map((v, i) => Math.abs(srgbEncode(v) - srgbEncode(p.x[i])))) < 1e-6)) sols.push(p);
  }
  sols.sort((a, b) => a.f - b.f);
  const best = sols[0];
  return { x: best.x, dE: Math.sqrt(best.f), kkt: best.kkt, convex: best.convex, gridBest: Math.sqrt(cand[0][0]), second: sols[1] ? { x: sols[1].x, dE: Math.sqrt(sols[1].f) } : null };
}

// ---------------------------------------------------------------------------------------------------------
// the algorithm in doubles (generic vector algebra; the sheet below writes the same covectors out by hand)
// ---------------------------------------------------------------------------------------------------------
function activeSetStepJs(S, xTent, ct, floor = LMS_FLOOR, { G, GINV } = UNIT) {
  const x = xTent.map(cl); const held = xTent.map((v) => !(v > 0 && v < 1));
  const c = cOf(S, x, floor); const d = [c[0] - ct[0], c[1] - ct[1], c[2] - ct[2]];
  const k = [0, 1, 2].map((i) => [0, 1, 2].map((m) => S.M1[m][i] / (3 * c[m] * c[m])));
  const nu = [0, 1, 2].map((i) => [0, 1, 2].map((m) => S.N[i][m] * 3 * c[m] * c[m]));
  return [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    let a;
    if (!held[j] && !held[l]) a = nu[i];
    else if (held[j] && held[l]) { const gk = mv(G, k[i]); const h = dot(k[i], gk); a = gk.map((v) => v / h); }
    else {
      const f = held[j] ? l : j; const w = held[j] ? j : l;
      const cr = cross(k[f], mv(GINV, nu[w])); const den = dot(k[i], cr);
      a = cr.map((v) => v / den);
    }
    return x[i] - dot(a, d);
  });
}
// xt: the colour in the destination's linear RGB; ct: targetOf(S, xt, LMS_FLOOR). Returns the mapped colour.
export function activeSetSolveJs(dest, xt, ct, steps = 3, floor = LMS_FLOOR, weight = 1) {
  const S = typeof dest === 'string' ? gamutSpace(dest) : dest;
  const metric = metricOf(weight);
  let x = xt;
  for (let s = 0; s < steps; s++) x = activeSetStepJs(S, x, ct, floor, metric);
  return x.map(cl);
}

// modules/gma.mjs `minde3dSixStepPart()` (lab/gma/gma.mjs compileMinDe3D): six diagonally scaled projected Gauss-Newton
// steps at gain 0.85, from the clip, with its two 1e-4 regularisers
export function minde3dModelJs(dest, xt, ct, steps = 6, gain = 0.85) {
  const S = typeof dest === 'string' ? gamutSpace(dest) : dest;
  let x = xt.map(cl);
  for (let s = 0; s < steps; s++) {
    const c = mv(S.M1, x).map((l) => Math.cbrt(Math.max(1e-8, l)));
    const e = c.map((v) => 1 / (3 * v * v + 1e-4));
    const z = mv(G, [c[0] - ct[0], c[1] - ct[1], c[2] - ct[2]]);
    x = x.map((v, j) => {
      const g = S.M1[0][j] * z[0] * e[0] + S.M1[1][j] * z[1] * e[1] + S.M1[2][j] * z[2] * e[2];
      let h = 1e-4;
      for (let i = 0; i < 3; i++) { let q = 0; for (let m = 0; m < 3; m++) q += LMS_TO_OKLAB[i][m] * e[m] * S.M1[m][j]; h += q * q; }
      return cl(v - gain * g / h);
    });
  }
  return x;
}

// the hypothesis this module was asked to build on, kept to be measured: each face a channel violates is
// projected onto on its own (two Gauss-Newton steps in its two free channels, clamped) and the nearest wins
export function visibleFacesJs(dest, xt, ct, steps = 2) {
  const S = typeof dest === 'string' ? gamutSpace(dest) : dest;
  let best = null;
  for (let w = 0; w < 3; w++) {
    if (xt[w] > 0 && xt[w] < 1) continue;
    let x = xt.map(cl); const [u, v] = [0, 1, 2].filter((q) => q !== w);
    for (let s = 0; s < steps; s++) {
      const c = cOf(S, x, LMS_FLOOR); const d = [c[0] - ct[0], c[1] - ct[1], c[2] - ct[2]];
      const k = [0, 1, 2].map((i) => [0, 1, 2].map((m) => S.M1[m][i] / (3 * c[m] * c[m])));
      const ww = mv(GINV, [0, 1, 2].map((m) => S.N[w][m] * 3 * c[m] * c[m]));
      const next = [...x];
      for (const [i, f] of [[u, v], [v, u]]) { const cr = cross(k[f], ww); next[i] = cl(x[i] - dot(cr, d) / dot(k[i], cr)); }
      x = next;
    }
    const f = dist2(cOf(S, x), ct);
    if (!best || f < best.f) best = { x, f };
  }
  return best ? best.x : xt.map(cl);
}

// ---------------------------------------------------------------------------------------------------------
// expressions: one tree, written as CSS and evaluated in JS (doubles, or rounded to 32 bits at every step)
// ---------------------------------------------------------------------------------------------------------
const num = (x) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-13) return '0';
  let s = String(+x.toPrecision(8));
  if (s.includes('e')) s = x.toFixed(12).replace(/0+$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};
const add = (...a) => ['+', ...a];
const mulE = (...a) => (a.some((t) => t === 0) ? 0 : ['*', ...a]);
const div = (a, b) => (a === 0 ? 0 : ['/', a, b]);
const fn = (name, ...a) => ['fn', name, ...a];
const tpl = (name) => ['tpl', name];
// constants are rounded where the tree is built, so the tree evaluated in JS is the text the sheet holds:
// the matrices to 6 digits, a covector's coefficients to 4 (they steer the step, not where it comes to rest)
const k8 = (x) => Number(x.toPrecision(6));
const k6 = (x) => Number(x.toPrecision(4));
const k3 = (x) => Number(x.toPrecision(3));
const lin = (row, vars) => add(...row.map((k, i) => mulE(k8(k), vars[i])));
const isNeg = (e) => (typeof e === 'number' ? e < 0 : Array.isArray(e) && ((e[0] === '*' && typeof e[1] === 'number' && e[1] < 0) || (e[0] === '/' && isNeg(e[1]))));
const negate = (e) => (typeof e === 'number' ? -e : e[0] === '/' ? ['/', negate(e[1]), e[2]] : ['*', -e[1], ...e.slice(2)]);
function emit(e, ctx = 'top', ref = null) {
  if (typeof e === 'number') return num(e);
  if (typeof e === 'string') return e;
  const [op, ...a] = e;
  if (op === 'tpl') return `var(${ref(a[0])})`;
  if (op === 'fn') {
    const [name, ...args] = a;
    if (name === 'rounddown') return `round(down,${emit(args[0], 'top', ref)},1)`;
    if (name === 'round') return `round(${emit(args[0], 'top', ref)},1)`;
    return `${name}(${args.map((x) => emit(x, 'top', ref)).join(',')})`;
  }
  if (op === '+') {
    const terms = a.filter((t) => !(typeof t === 'number' && t === 0));
    if (!terms.length) return '0';
    let s = emit(terms[0], 'sum', ref);
    for (const t of terms.slice(1)) s += isNeg(t) ? ` - ${emit(negate(t), 'sum', ref)}` : ` + ${emit(t, 'sum', ref)}`;
    return ctx === 'top' || terms.length === 1 ? s : `(${s})`;
  }
  if (op === '*') {
    const f = a.filter((t) => !(typeof t === 'number' && t === 1));
    if (!f.length) return '1';
    return f.map((t) => emit(t, 'prod', ref)).join('*');
  }
  if (op === '/') return `${emit(a[0], 'prod', ref)}/${Array.isArray(a[1]) && (a[1][0] === '*' || a[1][0] === '/') ? `(${emit(a[1], 'prod', ref)})` : emit(a[1], 'prod', ref)}`;
  throw new Error(`active-set-gma: unknown node ${op}`);
}
const FN = {
  abs: Math.abs, sign: Math.sign, max: Math.max, min: Math.min, pow: Math.pow, exp: Math.exp, log: Math.log,
  clamp: (lo, v, hi) => Math.max(lo, Math.min(hi, v)), rounddown: Math.floor, round: Math.round,
  mod: (a, b) => ((a % b) + b) % b,
};
function evalE(e, env, r, tpls) {
  if (typeof e === 'number') return e;
  if (typeof e === 'string') return e === TINY ? 1e-12 : env[e];
  const [op, ...a] = e;
  if (op === 'tpl') return evalE(tpls.get(a[0]), env, r, tpls);
  if (op === 'fn') return r(FN[a[0]](...a.slice(1).map((x) => evalE(x, env, r, tpls))));
  if (op === '+') return a.reduce((s, t) => r(s + evalE(t, env, r, tpls)), 0);
  if (op === '*') return a.reduce((s, t) => r(s * evalE(t, env, r, tpls)), 1);
  if (op === '/') return r(evalE(a[0], env, r, tpls) / evalE(a[1], env, r, tpls));
  throw new Error(`active-set-gma: unknown node ${op}`);
}
// colours: { v: name } a register, { input: name } the input, { rel: src, ch: [e, e, e], alpha } a relative
// colour (a null channel is none; without alpha it keeps its origin's), { mix: [a, b] } an even color-mix()
const XYZ_TO_LIN_SRGB = [[12831 / 3959, -329 / 214, -1974 / 3959], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], [705 / 12673, -2585 / 12673, 705 / 667]];
const LIN_SRGB_TO_XYZ = [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]];
const chan = (e, ref = null) => {
  if (e === null) return 'none';
  if (typeof e === 'string') return e;
  if (typeof e === 'number') return num(e);
  if (e[0] === 'tpl') return `var(${ref(e[1])})`;
  if (e[0] === 'fn' && e[1] !== 'rounddown') return emit(e, 'top', ref);
  return `calc(${emit(e, 'top', ref)})`;
};
const emitBody = (ch, alpha, ref) => `${ch.map((e) => chan(e, ref)).join(' ')}${alpha === undefined ? '' : ` / ${chan(alpha, ref)}`}`;
function emitColor(c, ref, ws = 'srgb-linear') {
  if (c.v) return `var(${ref(c.v)})`;
  if (c.input) return `var(${c.input})`;
  if (c.lit) return `color(${ws} ${c.lit.map((e) => chan(e, ref)).join(' ')})`;
  if (c.mix) return `color-mix(in ${ws}, ${emitColor(c.mix[0], ref, ws)}, ${emitColor(c.mix[1], ref, ws)})`;
  const body = c.body
    ? `var(${ref(c.body)})${c.bodyAlpha !== undefined ? `/${chan(c.bodyAlpha, ref)}` : ''}`
    : emitBody(c.ch, c.alpha, ref);
  return `color(from ${emitColor(c.rel, ref, ws)} ${ws} ${body})`;
}
function evalColor(c, regs, r, tpls, kw = ['r', 'g', 'b']) {
  if (c.v) return regs[c.v];
  if (c.input) return regs.in;
  if (c.lit) return [...c.lit.map((e) => evalE(e, { ...regs.$ }, r, tpls)), 1];
  if (c.mix) {
    const A = evalColor(c.mix[0], regs, r, tpls, kw), B = evalColor(c.mix[1], regs, r, tpls, kw);
    const aA = A[3], aB = B[3];
    const alpha = aA === null ? (aB ?? 1) : aB === null ? aA : r((aA + aB) / 2);
    if (aA !== null && aB !== null && (aA !== 1 || aB !== 1)) throw new Error('active-set-gma: a mix of colours whose alpha is not 1');
    return [...[0, 1, 2].map((i) => (A[i] === null ? B[i] : B[i] === null ? A[i] : r((A[i] + B[i]) / 2))), alpha];
  }
  const src = evalColor(c.rel, regs, r, tpls, kw);
  const env = { ...regs.$, [kw[0]]: src[0] ?? 0, [kw[1]]: src[1] ?? 0, [kw[2]]: src[2] ?? 0, alpha: src[3] ?? 1 };
  const out = c.ch.map((e) => (e === null ? null : evalE(e, env, r, tpls)));
  // an alpha is a number in [0, 1] (or null for `none`); a colour written without one keeps its origin's
  out[3] = c.alpha === undefined ? env.alpha : c.alpha === null ? null : Math.max(0, Math.min(1, evalE(c.alpha, env, r, tpls)));
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// the sheet
// ---------------------------------------------------------------------------------------------------------
const SIGN_A = 60; // a negative scale entry's logarithm is moved up by this
const SIGN_D = 120; // a negative operand's by this: the four sign pairs land in four bands 60 apart
const BAND_AT = 45; // band = floor((sum + 45) / 60): sums of two logarithms lie in [-45, 15)
const MAG_FLOOR = 0.000001;
const TINY = '1e-12'; // floor for unsigned-log products (log(1e-12) = -27.6, keeping 20+ units of band separation)

function buildProgram({ dest = 'srgb', steps = 3, input = '--gamut-in', weight = null, broken = false, warmStart = false, barrierD = true, barrierS = true, barrierDx = true, unregLocals = false, workSpace = 'srgb-linear', paramTarget = false } = {}) {
  if (!Number.isInteger(steps) || steps < 1 || steps > 8) throw new RangeError(`active-set-gma: steps must be 1..8 (got ${steps})`);
  const S = gamutSpace(dest);
  const { M1, N } = S;
  const isSrgb = dest === 'srgb';
  const isXyz = workSpace === 'xyz';
  const KW = isXyz ? ['x', 'y', 'z'] : ['r', 'g', 'b'];
  const cbrtF = (ch) => fn('exp', div(fn('log', fn('max', LMS_FLOOR, ch)), 3));
  const clampCh = (ch) => fn('clamp', 0, ch, 1);
  const negFlag = (ch) => fn('max', 0, mulE(-1, fn('sign', ch)));
  const regs = [];
  const unregColors = [];
  const colorSteps = [];
  const pushReg = (name, c) => { regs.push([name, c]); colorSteps.push([name, c, true]); return { v: name }; };
  const pushUnreg = (name, c) => { unregColors.push([name, c]); colorSteps.push([name, c, false]); return { v: name }; };
  const IN = { input };
  const tpls = new Map(); // name -> AST expression (for sub-expressions inside calc())
  const helperDecls = []; // [name, cssValue] emitted as unregistered custom properties
  const addChanTpl = (name, ast) => {
    tpls.set(name, ast);
    helperDecls.push([name, (ref) => chan(ast, ref)]);
    return tpl(name);
  };
  const addBodyTpl = (name, ch, alpha) => {
    helperDecls.push([name, (ref) => emitBody(ch, alpha, ref)]);
    return name;
  };
  const linP = (row, vars) => add(...row.map((k, i) => mulE(k, vars[i])));
  const M1S = S.M1S;
  const NS = inv3(M1S);
  const IE = paramTarget ? [0, 1, 2].map((i) => [0, 1, 2].map((j) => tpl(`i${i}${j}`))) : null;
  const OE = paramTarget ? [0, 1, 2].map((i) => [0, 1, 2].map((j) => tpl(`o${i}${j}`))) : null;
  if (paramTarget) {
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      const iv = isSrgb ? (i === j ? 1 : 0) : k8(S.IN[i][j]);
      tpls.set(`i${i}${j}`, iv);
      helperDecls.push([`i${i}${j}`, () => num(iv)]);
    }
    const cof = [
      [[1, 1, 2, 2], [1, 2, 2, 1]], [[0, 2, 2, 1], [0, 1, 2, 2]], [[0, 1, 1, 2], [0, 2, 1, 1]],
      [[1, 2, 2, 0], [1, 0, 2, 2]], [[0, 0, 2, 2], [0, 2, 2, 0]], [[0, 2, 1, 0], [0, 0, 1, 2]],
      [[1, 0, 2, 1], [1, 1, 2, 0]], [[0, 1, 2, 0], [0, 0, 2, 1]], [[0, 0, 1, 1], [0, 1, 1, 0]],
    ];
    const m2 = ([[a, b, c, d], [e, f, g, h]], r) => `(var(${r(`i${a}${b}`)}) * var(${r(`i${c}${d}`)}) - var(${r(`i${e}${f}`)}) * var(${r(`i${g}${h}`)}))`;
    const dtVal = isSrgb ? 1 : k8(det3(S.IN));
    tpls.set('dt', dtVal);
    helperDecls.push(['dt', (r) => `(var(${r('i00')}) * ${m2(cof[0], r)} + var(${r('i01')}) * ${m2(cof[3], r)} + var(${r('i02')}) * ${m2(cof[6], r)})`]);
    const diVal = isSrgb ? 1 : k8(det3(S.IN) ** 2);
    tpls.set('di', diVal);
    helperDecls.push(['di', (r) => `(var(${r('dt')}) * var(${r('dt')}))`]);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      const ov = isSrgb ? (i === j ? 1 : 0) : k8(S.OUT[i][j]);
      tpls.set(`o${i}${j}`, ov);
      helperDecls.push([`o${i}${j}`, (r) => `(${m2(cof[i * 3 + j], r)} / var(${r('dt')}))`]);
    }
  }
  const inCh = paramTarget ? [0, 1, 2].map((i) => linP(IE[i], KW)) : null;
  const outCh = paramTarget ? [0, 1, 2].map((i) => linP(OE[i], KW)) : null;
  const outTCh = paramTarget ? [0, 1, 2].map((i) => linP([OE[0][i], OE[1][i], OE[2][i]], KW)) : null;
  const inBody = paramTarget ? addBodyTpl('in', inCh, undefined) : null;
  const outBody = paramTarget ? addBodyTpl('ot', outCh, undefined) : null;
  const outTBody = paramTarget ? addBodyTpl('ott', outTCh, undefined) : null;

  const M1Use = paramTarget ? M1S : M1;
  const NUse = paramTarget ? NS : N;
  const lms = [0, 1, 2].map((m) => lin(M1Use[m], KW));
  const lmcbCh = lms.map(cbrtF);
  // Single shared cbrt(M1 * x) template (3 pow() total across t, d_k, s_k, and sClipNeg)
  const lmcbBody = addBodyTpl('lm', lmcbCh, undefined);
  const jCh = KW.map((ch) => fn('clamp', 0, mulE(broken ? 1.9 : 2, ch), 1));
  const jBody = broken ? null : addBodyTpl('j', jCh, 1);
  const freeAlphaX = addChanTpl('fx', add(0.5, div(add(
    fn('max', 0, fn('sign', mulE(KW[0], add(1, mulE(-1, KW[0]))))),
    mulE(2, fn('max', 0, fn('sign', mulE(KW[1], add(1, mulE(-1, KW[1])))))),
    mulE(4, fn('max', 0, fn('sign', mulE(KW[2], add(1, mulE(-1, KW[2])))))),
  ), 16)));

  // When working in xyz, decode input XYZ -> linear sRGB once (xRaw), so all arithmetic runs in 3-char `xyz` space
  const xSrc = isXyz && isSrgb
    ? pushUnreg('xr', { rel: IN, ch: [0, 1, 2].map((i) => lin(XYZ_TO_LIN_SRGB[i], KW)), alpha: 1 })
    : IN;
  // t: minus the target's cube-rooted LMS, read once (reuses sRGB lmcbBody when paramTarget is true!)
  const tExpr = isSrgb || paramTarget
    ? { rel: { rel: xSrc, ch: lmcbCh, alpha: 1, body: lmcbBody, bodyAlpha: 1 }, ch: KW.map((c) => mulE(-1, c)), alpha: 1 }
    : { rel: IN, ch: [0, 1, 2].map((m) => mulE(-1, cbrtF(lin(S.M1S[m], KW)))), alpha: 1 };
  pushReg('t', tExpr);
  // x0: the colour clipped into the destination's linear RGB (or diagonal-GN warm-start when warmStart is set).
  const xClipCh = (paramTarget ? inCh : (isSrgb ? [...KW] : [0, 1, 2].map((i) => lin(S.IN[i], KW)))).map(clampCh);
  const xClipBody = paramTarget ? addBodyTpl('x0t', xClipCh, 1) : null;
  const xClip = paramTarget
    ? { rel: xSrc, ch: xClipCh, alpha: 1, body: xClipBody }
    : { rel: xSrc, ch: xClipCh, alpha: 1 };
  if (!warmStart) pushReg('x0', xClip);

  const W = weight ? `var(${weight.prop},${num(weight.initial)})` : null;
  const WT = W ? addChanTpl('wl', W) : null;
  const mulW = (e) => (WT ? mulE(WT, e) : e);
  const M2 = LMS_TO_OKLAB, V = M2_INV;

  // ---- Schur-Complement Rank-1 Active-Set Step ----
  // Replaces all three 5,500-char pairCore/wHat/singleNum covectors with:
  //   dx_free = -3 N (c^2 * d),   g = M1^T ((G d) / (3 c^2)),
  //   dx_i = (1 - HH_i) dx_free[i] + scale[i] * op[i],
  //   scale[i] = -FH_i (v_i . v_l)/(v_l . v_l) - HF_i (v_i . v_j)/(v_j . v_j) - HH_i / (u_i . u_i).
  const C2 = KW.map((ch) => fn('abs', ch));
  const free = KW.map((ch, k) => addChanTpl(`fr${k}`, fn('max', 0, fn('sign', ch))));
  const held = free.map((f) => add(1, mulE(-1, f)));
  const freeAlpha = add(0.5, div(add(free[0], mulE(2, free[1]), mulE(4, free[2])), 16));

  // Unpack the 3 free/held bits from alpha = 0.5 + (fr0 + 2*fr1 + 4*fr2) / 16 (survives Firefox 3-decimal alpha)
  const aCode = addChanTpl('ac', fn('round', mulE(16, add('alpha', -0.5))));
  const aFr = [
    addChanTpl('af0', fn('mod', aCode, 2)),
    addChanTpl('af1', fn('mod', fn('rounddown', div(aCode, 2)), 2)),
    addChanTpl('af2', fn('rounddown', div(aCode, 4))),
  ];
  const aHd = aFr.map((f) => add(1, mulE(-1, f)));
  const sbSqCh = [0, 1, 2].map((i) => mulE(add(mulE(2, aFr[i]), -1), KW[i], KW[i]));
  const sbSqBody = addBodyTpl('sb', sbSqCh, 1);

  // Unsigned-A * signed-B log product (0 mod()! Positive B lands in ch <= 9, negative B in ch >= 29.5)
  const logSCh = C2.map((c) => fn('log', c));
  const logSBody = addBodyTpl('ls', logSCh, freeAlpha);
  const logInv2Ch = C2.map((c) => mulE(-1, fn('log', c)));
  const logInv2Body = addBodyTpl('li2', logInv2Ch, freeAlpha);
  const logSignedCh = KW.map((ch) => add(fn('log', fn('max', TINY, fn('abs', ch))), mulE(SIGN_D, negFlag(ch))));
  const logSignedNoneBody = addBodyTpl('ld', logSignedCh, null);
  const expHalfCh = KW.map((ch) => {
    const sg = fn('sign', add(20, mulE(-1, ch)));
    return mulE(sg, fn('exp', add(mulE(2, ch), -60, mulE(60, sg))));
  });
  const expHalfBody = addBodyTpl('eh', expHalfCh, undefined);

  // dx_free = -6 * N * (c^2 * D_half), preserving alpha = freeAlpha (factor -6 out so N rows stay exact published constants)
  const dxMatCh = [0, 1, 2].map((i) => mulE(-6, lin(NUse[i], KW)));
  const dxMatBody = addBodyTpl('dxm', dxMatCh, undefined);

  // G * D_half = M2^T diag(W, 1, 1) M2 D_half factored through M2 (factor 2 outside so M2 isn't emitted twice)
  const okD = [0, 1, 2].map((k) => addChanTpl(`ok${k}`, lin(M2[k], KW)));
  const gdCh = [0, 1, 2].map((m) => mulE(2, add(
    mulW(mulE(k8(M2[0][m]), okD[0])),
    mulE(k8(M2[1][m]), okD[1]),
    mulE(k8(M2[2][m]), okD[2]),
  )));
  const gdBody = addBodyTpl('hd', gdCh, 1);
  // g = 3 * M1^T * ((2 * G * D_half) / c^2), cancelling 2*3 = 6 with mii (9x larger without /3 -> gVec/mii is exact!)
  const gMatCh = [0, 1, 2].map((i) => mulE(3, lin([0, 1, 2].map((m) => M1Use[m][i]), KW)));
  const gMatBody = addBodyTpl('gm', gMatCh, undefined);

  // op = 2 * opFace + 2 * opEdge (mixed 50/50 -> opFace + opEdge)
  const opFaceCh = [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    return mulE(2, add(mulE(aFr[j], aHd[l], KW[l]), mulE(aHd[j], aFr[l], KW[j])));
  });
  const opFaceBody = addBodyTpl('of', opFaceCh, 1);
  const opEdgeCh = [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    return mulE(2, aHd[j], aHd[l], KW[i]);
  });
  const opEdgeBody = addBodyTpl('oe', opEdgeCh, 1);

  // Gram-factored Schur-complement quadratic forms + Cramer-adjoint 1/M_ii = det(S) / (S_jj*S_ll - S_jl^2):
  // eliminates all nine u00..u22 Jacobian linear forms (27 constants) and shares `sc` verbatim with ciede2000-fit!
  const vLin = paramTarget
    ? (() => {
        const uSrgb = [0, 1, 2].map((b) => [0, 1, 2].map((k) =>
          addChanTpl(`u${b}${k}`, add(...[0, 1, 2].map((n) => mulE(k3(V[n][k] * NS[b][n]), C2[n]))))));
        return [0, 1, 2].map((a) => [0, 1, 2].map((k) =>
          addChanTpl(`v${a}${k}`, add(...[0, 1, 2].map((b) => mulE(IE[a][b], uSrgb[b][k]))))));
      })()
    : [0, 1, 2].map((a) => [0, 1, 2].map((k) =>
        addChanTpl(`v${a}${k}`, add(...[0, 1, 2].map((n) => mulE(k3(V[n][k] * N[a][n]), C2[n]))))));
  const quadV = (a, b) => add(
    mulE(vLin[a][0], vLin[b][0]),
    mulW(add(mulE(vLin[a][1], vLin[b][1]), mulE(vLin[a][2], vLin[b][2]))),
  );
  const sigmaT = [0, 1, 2].map((w) => addChanTpl(`sh${w}`, quadV(w, w)));
  const m01 = addChanTpl('m01', quadV(0, 1));
  const m02 = addChanTpl('m02', quadV(0, 2));
  const m12 = addChanTpl('m12', quadV(1, 2));
  const mPair = (a, b) => (a === 0 && b === 1) || (a === 1 && b === 0) ? m01
    : (a === 0 && b === 2) || (a === 2 && b === 0) ? m02 : m12;
  const detKVal = k8((det3(NUse) * det3(V)) ** 2);
  const detK = paramTarget ? mulE(tpl('di'), detKVal) : detKVal;
  const detS = addChanTpl('ds', mulW(mulE(detK, KW[0], KW[0], KW[1], KW[1], KW[2], KW[2])));
  const scaleCh = [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    const HH = addChanTpl(`hh${i}`, mulE(held[j], held[l]));
    const FH = addChanTpl(`fh${i}`, mulE(free[j], held[l]));
    const HF = addChanTpl(`hf${i}`, mulE(held[j], free[l]));
    const mjl = mPair(j, l);
    return mulE(-1, add(
      div(mulE(FH, mPair(i, l)), sigmaT[l]),
      div(mulE(HF, mPair(i, j)), sigmaT[j]),
      div(mulE(HH, detS), add(mulE(sigmaT[j], sigmaT[l]), mulE(-1, mjl, mjl))),
    ));
  });
  const scaleBody = addBodyTpl('sc', scaleCh, 1);
  const logScaleCh = KW.map((ch) => add(fn('log', fn('max', MAG_FLOOR, fn('abs', ch))), mulE(SIGN_A, negFlag(ch))));
  const logScaleBody = addBodyTpl('la', logScaleCh, 1);

  // 4-band log product (2 * scale_i * op_i for the final join mix!)
  const corr2Ch = KW.map((ch) => mulE(
    2,
    fn('exp', add(fn('mod', add(mulE(2, ch), BAND_AT), SIGN_A), -BAND_AT)),
    fn('sign', add(fn('abs', add(ch, -45)), -30)),
  ));
  const corr2Body = addBodyTpl('cr', corr2Ch, 1);

  // 2 * (1 - HH_i) * dx_free[i]
  const dxKeepCh = [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    return mulE(2, add(1, mulE(-1, aHd[j], aHd[l])), KW[i]);
  });
  const dxKeepBody = addBodyTpl('dk', dxKeepCh, 1);

  const lmOf = (src, alpha, bodyAlpha) => (paramTarget
    ? { rel: { rel: src, ch: outCh, alpha, body: outBody, bodyAlpha }, ch: lmcbCh, body: lmcbBody }
    : { rel: src, ch: lmcbCh, alpha, body: lmcbBody, bodyAlpha });
  const toDest = (src) => (paramTarget ? { rel: src, ch: inCh, body: inBody } : src);
  const toOutT = (src) => (paramTarget ? { rel: src, ch: outTCh, body: outTBody } : src);

  if (warmStart) {
    // 1-step diagonal projected Gauss-Newton warm-start reusing lmcbBody & existing templates (0 extra @property, 0 pow()):
    // scaling sClipNeg by -0.5 halves scale*gClip identically so x0 = j(mix(xc, corr0)) drops the extra mix(0, corr0)!
    const xc = unregLocals ? pushUnreg('xc', xClip) : xClip;
    const negSqCh = KW.map((c) => mulE(-0.5, c, c));
    const sClipNegExpr = { rel: lmOf(xc, 1, 1), ch: negSqCh, alpha: 1 };
    const sClipNeg = unregLocals ? pushUnreg('snw', sClipNegExpr) : sClipNegExpr;
    const dClipExpr = { mix: [lmOf(xc, 1, 1), { v: 't' }] };
    const dClip = unregLocals ? pushUnreg('dw', dClipExpr) : dClipExpr;
    const gClip = toOutT({
      rel: {
        rel: {
          mix: [
            { rel: sClipNeg, ch: logInv2Ch, alpha: freeAlpha, body: logInv2Body },
            { rel: { rel: dClip, ch: gdCh, alpha: 1, body: gdBody }, ch: logSignedCh, alpha: null, body: logSignedNoneBody },
          ],
        },
        ch: expHalfCh,
        body: expHalfBody,
      },
      ch: gMatCh,
      body: gMatBody,
    });
    const logOp0 = { rel: gClip, ch: logSignedCh, alpha: null, body: logSignedNoneBody };
    const logScale0 = { rel: { rel: sClipNeg, ch: scaleCh, alpha: 1, body: scaleBody }, ch: logScaleCh, alpha: 1, body: logScaleBody };
    const corr0 = { rel: { mix: [logScale0, logOp0] }, ch: corr2Ch, alpha: 1, body: corr2Body };
    pushReg('x0', { rel: { mix: [xc, corr0] }, ch: jCh, alpha: 1, ...(jBody ? { body: jBody } : {}) });
  }

  for (let k = 0; k < steps; k++) {
    const X = { v: `x${k}` };
    const C = lmOf(X, 1, 1);
    const dExpr = { mix: [C, { v: 't' }] };
    const Dk = barrierD ? pushReg(`d${k}`, dExpr) : pushUnreg(`d${k}`, dExpr);
    const sExpr = { rel: lmOf(X, freeAlphaX, freeAlphaX), ch: sbSqCh, alpha: 1, body: sbSqBody };
    const Sk = barrierS ? pushReg(`s${k}`, sExpr) : pushUnreg(`s${k}`, sExpr);
    const logS = { rel: Sk, ch: logSCh, alpha: freeAlpha, body: logSBody };
    const logD = { rel: Dk, ch: logSignedCh, alpha: null, body: logSignedNoneBody };
    const c2d = { rel: { mix: [logS, logD] }, ch: expHalfCh, body: expHalfBody };
    const dxExpr = toDest({ rel: c2d, ch: dxMatCh, body: dxMatBody });
    const DXk = barrierDx ? pushReg(`dx${k}`, dxExpr) : pushUnreg(`dx${k}`, dxExpr);
    const logInv2 = { rel: Sk, ch: logInv2Ch, alpha: freeAlpha, body: logInv2Body };
    const gd = { rel: Dk, ch: gdCh, alpha: 1, body: gdBody };
    const logGd = { rel: gd, ch: logSignedCh, alpha: null, body: logSignedNoneBody };
    const gScaled = { rel: { mix: [logInv2, logGd] }, ch: expHalfCh, body: expHalfBody };
    const gVec = toOutT({ rel: gScaled, ch: gMatCh, body: gMatBody });
    const opFace = { rel: DXk, ch: opFaceCh, alpha: 1, body: opFaceBody };
    const opEdge = { rel: gVec, ch: opEdgeCh, alpha: 1, body: opEdgeBody };
    const logOp = { rel: { mix: [opFace, opEdge] }, ch: logSignedCh, alpha: null, body: logSignedNoneBody };
    const logScale = { rel: { rel: Sk, ch: scaleCh, alpha: 1, body: scaleBody }, ch: logScaleCh, alpha: 1, body: logScaleBody };
    const corr2 = { rel: { mix: [logScale, logOp] }, ch: corr2Ch, alpha: 1, body: corr2Body };
    const dxKeep = { rel: DXk, ch: dxKeepCh, alpha: 1, body: dxKeepBody };
    const nextX = { rel: { mix: [X, { mix: [dxKeep, corr2] }] }, ch: jCh, alpha: 1, ...(jBody ? { body: jBody } : {}) };
    if (k < steps - 1) pushReg(`x${k + 1}`, nextX); else pushUnreg(`x${k + 1}`, nextX);
  }
  const toXyzBody = isXyz && isSrgb ? addBodyTpl('ox', [0, 1, 2].map((i) => lin(LIN_SRGB_TO_XYZ[i], KW)), 1) : null;
  const out = isXyz && isSrgb
    ? { rel: { v: `x${steps}` }, ch: [0, 1, 2].map((i) => lin(LIN_SRGB_TO_XYZ[i], KW)), alpha: 1, body: toXyzBody }
    : paramTarget
      ? { rel: { v: `x${steps}` }, ch: outCh, alpha: 1, body: outBody, bodyAlpha: 1 }
      : isSrgb ? { v: `x${steps}` } : { rel: { v: `x${steps}` }, ch: [0, 1, 2].map((i) => lin(S.OUT[i], KW)), alpha: 1 };
  return { S, regs, unregColors, colorSteps, out, steps, W, tpls, helperDecls, workSpace, KW };
}

export function gamutTransformDecls(dest, prefix = '--gamut--as-') {
  const { IN } = gamutSpace(dest);
  const isSrgb = dest === 'srgb';
  const decls = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const iv = isSrgb ? (i === j ? 1 : 0) : Math.abs(IN[i][j]) < 1e-9 ? 0 : k8(IN[i][j]);
    if (!isSrgb && iv === (i === j ? 1 : 0)) continue;
    decls.push({ name: `${prefix}i${i}${j}`, expr: num(iv) });
  }
  return decls;
}
export const minde3dTargetDecls = gamutTransformDecls;

const brotli11 = (s) => brotliCompressSync(Buffer.from(s), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;
export const sheetStats = (css) => ({
  bytes: Buffer.byteLength(css),
  brotli: brotli11(css),
  registers: (css.match(/@property\s+--(?!gamut-in\b|gamut-out\b|gamut-wl\b)/g) ?? []).length,
  gathers: (css.match(/color-mix\(/g) ?? []).length,
  vars: (css.match(/var\(/g) ?? []).length,
});

// compileActiveSetGma({ cls, prefix, dest, steps, standalone }) -> { css, stats, evaluate, registers, ... }
//   dest        'srgb' | 'display-p3' | 'rec2020': the cube mapped onto
//   steps       Gauss-Newton steps (3: Display-P3 into sRGB within 0.01/255 of the reference in doubles)
//   standalone  also register --gamut-in and --gamut-out (a sheet that already has them passes false)
//   weight      { prop, initial }: a custom property read as the lightness weight w of w dL^2 + da^2 + db^2
//               (unregistered, read as var(prop, initial)); without it the metric is OKLab's own and the
//               sheet's constants are single numbers
//   broken      one constant wrong (the join's 2 written 1.9), for a check to show it would notice
// The class reads --gamut-in and sets --gamut-out, a colour in srgb-linear inside the destination's gamut.
// evaluate([r, g, b] linear sRGB, { f32 }) runs the same expression tree in JS and returns the colour in the
// destination's linear RGB.
const SHARED_TPLS = new Set([
  'fr0', 'fr1', 'fr2', 'hh0', 'hh1', 'hh2', 'fh0', 'fh1', 'fh2', 'hf0', 'hf1', 'hf2',
  'ac', 'af0', 'af1', 'af2', 'ls', 'li2', 'ld', 'eh', 'of', 'oe', 'sc', 'la', 'cr', 'dk', 'j', 'ox',
  'i00', 'i01', 'i02', 'i10', 'i11', 'i12', 'i20', 'i21', 'i22',
  'o00', 'o01', 'o02', 'o10', 'o11', 'o12', 'o20', 'o21', 'o22',
  'di', 'dt', 'in', 'ot', 'ott', 'x0t', 'fx',
]);
const SHARED_SLOT_TPLS = new Set(['sh0', 'sh1', 'sh2', 'm01', 'm02', 'm12', 'ds']);
const SHARED_KERNEL_SLOTS = new Set(['dxm', 'hd', 'gm', 's0', 's1', 'd1', 'x1', 'dx0', 'dx1', 'x2']);
const SHARED_KERNEL_ALIASED = new Set(['x0', 'd0']);
const SHARED_KERNEL_EMIT = new Set(['dx0', 'x1', 'dx1', 'x2']);

// Zero-@property zero-color-mix() 1-stage closed-form 3D MINDE Projected Diagonal Gauss-Newton

// Starts at x_clip = clamp(0, x_dest, 1) and takes one exact analytic OKLab-metric diagonal Gauss-Newton step across
// all three channels simultaneously (automatically releasing clamped bounds whose gradient points inward).
// Stays within <= 0.0005 DeltaEOK of the certified global 3D optimum over [0, 1]^3 with 0 @property, 0 color-mix(),
// and paren depth <= 11 (exact <= 1e-5 in-gamut identity and exact HDR black/white).
function compileActiveSetClosedForm({ cls, prefix, dest, steps = 1, standalone, input, output, weight }) {
  const S = gamutSpace(dest);
  const wVal = weight ? `var(${weight.prop}, ${weight.initial ?? 1})` : null;
  const fmtN = (v) => String(+Math.abs(v).toFixed(10));
  const fmtTerm = (w, expr, first) => (first ? (w < 0 ? `-1 * ${fmtN(w)} * ${expr}` : `${fmtN(w)} * ${expr}`) : (w < 0 ? `- ${fmtN(w)} * ${expr}` : `+ ${fmtN(w)} * ${expr}`));
  const fmtLin = (row, vars) => {
    const terms = [];
    for (let i = 0; i < 3; i++) {
      if (Math.abs(row[i]) < 1e-12) continue;
      terms.push(fmtTerm(row[i], vars[i], terms.length === 0));
    }
    return `(${terms.join(' ')})`;
  };
  const inChs = dest === 'srgb' ? ['r', 'g', 'b'] : [0, 1, 2].map((i) => fmtLin(S.IN[i], ['r', 'g', 'b']));
  const xc = inChs.map((c) => `clamp(0, ${c}, 1)`);
  const lmsX = [0, 1, 2].map((j) => fmtLin(S.M1[j], xc));
  const lmsT = [0, 1, 2].map((j) => fmtLin(S.M1[j], inChs));
  const cx = [0, 1, 2].map((j) => `pow(max(1e-6, ${lmsX[j]}), 1 / 3)`);
  const ct = [0, 1, 2].map((j) => `(sign(${lmsT[j]}) * pow(abs(${lmsT[j]}), 1 / 3))`);
  const dc = [0, 1, 2].map((j) => `(${cx[j]} - ${ct[j]})`);
  const ex = [0, 1, 2].map((j) => `(1 / pow(max(1e-6, ${lmsX[j]}), 2 / 3))`);
  const gCell = (j, m) => (wVal
    ? `(${+GAB[j][m].toFixed(10)} + ${wVal} * ${+GL[j][m].toFixed(10)})`
    : +G[j][m].toFixed(10));

  const chs = [];
  for (let k = 0; k < 3; k++) {
    const gTerms = [];
    for (let m = 0; m < 3; m++) {
      const inner = wVal
        ? [0, 1, 2].map((j) => `(${+S.M1[j][k].toFixed(10)} * ${gCell(j, m)} * ${ex[j]})`).join(' + ')
        : [0, 1, 2].map((j) => fmtTerm(S.M1[j][k] * G[j][m], ex[j], j === 0)).join(' ');
      gTerms.push(`((${inner}) * ${dc[m]})`);
    }
    const gk = `(${gTerms.join(' + ')})`;
    const hTerms = [];
    for (let j = 0; j < 3; j++) {
      for (let m = j; m < 3; m++) {
        const mult = j === m ? 1 : 2;
        const ee = `${ex[j]} * ${ex[m]}`;
        if (wVal) {
          hTerms.push(`(${+(mult * S.M1[j][k] * S.M1[m][k]).toFixed(10)} * ${gCell(j, m)} * ${ee})`);
        } else {
          hTerms.push(fmtTerm(mult * S.M1[j][k] * G[j][m] * S.M1[m][k], ee, hTerms.length === 0));
        }
      }
    }
    const hkk = wVal ? `(${hTerms.join(' + ')})` : `(${hTerms.join(' ')})`;
    chs.push(`calc(clamp(0, ${xc[k]} - 3 * ${gk} / max(1e-9, ${hkk}), 1))`);
  }
  const destOut = `color(from var(${input}) srgb-linear ${chs.join(' ')} / 1)`;
  const outExpr = dest === 'srgb'
    ? destOut
    : `color(from ${destOut} srgb-linear ${[0, 1, 2].map((i) => `calc(${fmtLin(S.OUT[i], ['r', 'g', 'b'])})`).join(' ')} / 1)`;
  const head = standalone
    ? [`@property ${input} { syntax: '<color>'; inherits: true; initial-value: rgb(0 0 0); }`, `@property ${output} { syntax: '<color>'; inherits: true; initial-value: transparent; }`]
    : [];
  const css = `${head.join('\n')}${head.length ? '\n' : ''}${cls} {\n  ${output}: ${outExpr};\n}`;
  const evaluate = (rgbLinearSrgb, { f32 = false, weight: w = weight?.initial ?? 1 } = {}) => {
    const cast = f32 ? Math.fround : (v) => v;
    const { G: Gm } = metricOf(w);
    const xt = (dest === 'srgb' ? rgbLinearSrgb : mv(S.IN, rgbLinearSrgb)).map(cast);
    const x = xt.map((v) => cast(cl(v)));
    const lx = mv(S.M1, x).map(cast), lt = mv(S.M1, xt).map(cast);
    const c = lx.map((v) => cast(Math.pow(Math.max(1e-6, v), 1 / 3)));
    const ctV = lt.map((v) => cast(Math.sign(v) * Math.pow(Math.abs(v), 1 / 3)));
    const dV = [0, 1, 2].map((j) => cast(c[j] - ctV[j]));
    const eV = lx.map((v) => cast(1 / Math.pow(Math.max(1e-6, v), 2 / 3)));
    const out = [0, 1, 2].map((k) => {
      let gk = 0, hkk = 0;
      for (let m = 0; m < 3; m++) {
        let inner = 0;
        for (let j = 0; j < 3; j++) inner = cast(inner + cast(cast(S.M1[j][k] * Gm[j][m]) * eV[j]));
        gk = cast(gk + cast(inner * dV[m]));
      }
      for (let j = 0; j < 3; j++) {
        for (let m = j; m < 3; m++) {
          const coef = (j === m ? 1 : 2) * S.M1[j][k] * Gm[j][m] * S.M1[m][k];
          hkk = cast(hkk + cast(coef * cast(eV[j] * eV[m])));
        }
      }
      return cast(cl(x[k] - cast(3 * gk) / Math.max(1e-9, hkk)));
    });
    return out;
  };
  return {
    css, cls, prefix, dest, steps, input, output, space: S, mode: 'closed-form',
    registers: [],
    ir: { helperSteps: [], sharedHelperSteps: [], ownHelperSteps: [], regSteps: [], outExpr },
    stats: sheetStats(css),
    evaluate,
  };
}

export function compileActiveSetGma({ cls = '.active-set-gma', prefix = '--gamut--as-', sharedPrefix = null, sharedCls = null, shareStepKernel = false, dest = 'srgb', steps = 3, standalone = true, input = '--gamut-in', output = '--gamut-out', weight = null, broken = false, mode = 'active-set', warmStart = false, barrierD = true, barrierS = true, barrierDx = true, unregLocals = false, workSpace = 'srgb-linear', paramTarget = false } = {}) {
  if (mode === 'closed-form') return compileActiveSetClosedForm({ cls, prefix, dest, steps: 1, standalone, input, output, weight });
  const prog = buildProgram({ dest, steps, input, weight, broken, warmStart, barrierD, barrierS, barrierDx, unregLocals, workSpace, paramTarget });
  const ws = prog.workSpace;
  const useKernel = Boolean(shareStepKernel && sharedPrefix && sharedCls);
  const ref = (n) => `${sharedPrefix && (SHARED_TPLS.has(n) || SHARED_SLOT_TPLS.has(n) || (useKernel && SHARED_KERNEL_SLOTS.has(n))) ? sharedPrefix : prefix}${n}`;
  const kernelRef = (n) => (useKernel && SHARED_KERNEL_ALIASED.has(n) ? `${sharedPrefix}${n}` : ref(n));
  const props = prog.regs.filter(([n]) => !(useKernel && n === `x${steps}`)).map(([n]) => `@property ${ref(n)} { syntax: '<color>'; inherits: false; initial-value: transparent; }`);
  const sharedDecls = sharedPrefix && sharedCls
    ? [
        ...prog.helperDecls.filter(([n]) => SHARED_TPLS.has(n)).map(([n, emitVal]) => `${ref(n)}: ${emitVal(ref)};`),
        ...(useKernel ? prog.colorSteps.filter(([n]) => SHARED_KERNEL_EMIT.has(n)).map(([n, c]) => `${kernelRef(n)}: ${emitColor(c, kernelRef, ws)};`) : []),
      ]
    : [];
  const ownHelpers = sharedDecls.length
    ? prog.helperDecls.filter(([n]) => !SHARED_TPLS.has(n))
    : prog.helperDecls;
  const ownColors = useKernel ? prog.colorSteps.filter(([n]) => !SHARED_KERNEL_EMIT.has(n)) : prog.colorSteps;
  const aliasDecls = useKernel ? [...SHARED_KERNEL_ALIASED].map((n) => `${sharedPrefix}${n}: var(${ref(n)});`) : [];
  const decls = [
    ...ownHelpers.map(([n, emitVal]) => `${ref(n)}: ${emitVal(ref)};`),
    ...ownColors.map(([n, c]) => `${ref(n)}: ${emitColor(c, ref, ws)};`),
    ...aliasDecls,
    `${output}: ${emitColor(prog.out, ref, ws)};`,
  ];
  const head = standalone
    ? [`@property ${input} { syntax: '<color>'; inherits: true; initial-value: rgb(0 0 0); }`, `@property ${output} { syntax: '<color>'; inherits: true; initial-value: transparent; }`]
    : [];
  const sharedBlock = sharedDecls.length ? `${sharedCls} {\n  ${sharedDecls.join('\n  ')}\n}\n` : '';
  const css = `${[...head, ...props].join('\n')}\n${sharedBlock}${cls} {\n  ${decls.join('\n  ')}\n}`;
  const evaluate = (rgbLinearSrgb, { f32 = false, registerRound = null, weight: w = weight?.initial ?? 1 } = {}) => {
    const r = f32 ? Math.fround : (v) => v;
    const inVec = ws === 'xyz' && dest === 'srgb' ? mv(LIN_SRGB_TO_XYZ, rgbLinearSrgb).map(r) : rgbLinearSrgb.map(r);
    const regs = { in: inVec, $: prog.W ? { [prog.W]: w } : {} };
    for (const [n, c, isReg] of prog.colorSteps) {
      let v = evalColor(c, regs, r, prog.tpls, prog.KW);
      if (isReg && registerRound) v = v.map(registerRound);
      regs[n] = v;
    }
    return regs[`x${steps}`].slice(0, 3).map(cl);
  };
  const helperSteps = prog.helperDecls.map(([n, emitVal]) => ({ name: ref(n), expr: emitVal(ref) }));
  const sharedHelperSteps = sharedPrefix && sharedCls
    ? [
        ...prog.helperDecls.filter(([n]) => SHARED_TPLS.has(n)).map(([n, emitVal]) => ({ name: ref(n), expr: emitVal(ref) })),
        ...(useKernel ? prog.colorSteps.filter(([n]) => SHARED_KERNEL_EMIT.has(n)).map(([n, c]) => ({ name: kernelRef(n), expr: emitColor(c, kernelRef, ws) })) : []),
      ]
    : [];
  const ownHelperSteps = sharedHelperSteps.length
    ? prog.helperDecls.filter(([n]) => !SHARED_TPLS.has(n)).map(([n, emitVal]) => ({ name: ref(n), expr: emitVal(ref) }))
    : helperSteps;
  const regSteps = prog.regs.filter(([n]) => !(useKernel && n === `x${steps}`)).map(([n, c]) => ({ name: ref(n), expr: emitColor(c, ref, ws) }));
  const allColorSteps = [
    ...ownColors.map(([n, c]) => ({ name: ref(n), expr: emitColor(c, ref, ws) })),
    ...(useKernel ? [...SHARED_KERNEL_ALIASED].map((n) => ({ name: `${sharedPrefix}${n}`, expr: `var(${ref(n)})` })) : []),
  ];
  const outExpr = emitColor(prog.out, ref, ws);
  return {
    css, cls, prefix, dest, steps, input, output, space: prog.S,
    registers: prog.regs.filter(([n]) => !(useKernel && n === `x${steps}`)).map(([n]) => ref(n)),
    ir: { helperSteps, sharedHelperSteps, ownHelperSteps, regSteps, allColorSteps, outExpr },
    stats: sheetStats(css),
    evaluate,
  };
}
