
// steps, with no animation, no pseudo-element and no layout: the nearest colour of the destination's cube to
// a CIELAB colour, nearest by Sharma, Wu & Dalal's DeltaE00 (Color Research & Application 30(1), 2005).
//
//   compileCiede2000Collapse({ steps })  the sheet: 12 registered numbers, 1 + 3 * steps registered colours
//   exactMinDe2000(dest, lab)            the reference: the global minimum of DeltaE00 over the cube, in doubles
//   collapseSolveJs(dest, lab, steps)    the algorithm in doubles, written apart from the sheet
//   de2000(lab1, lab2)                   the formula as the paper writes it
//
// The problem. CIELAB is M2 * f(M x) for x the destination's linear RGB, f the cube root with its linear toe,
// so in f a step of the colour is linear and every face of the cube is a cubic surface, as OKLab is in
// modules/active-set-gma.mjs. What changes is the distance. DeltaE00^2 = yL^2 + yC^2 + yH^2 + RT yC yH is no
// fixed quadratic form: its weights SL, SC, SH and RT are read at the mean of the two colours. Two things
// follow, both measured on 500 Display-P3 colours outside sRGB (test/ciede2000-collapse-check.mjs):
//   - the nearest colour is not the OKLab one (up to 102/255 apart) nor one of the same CIELAB hue (72/255):
//     DeltaE00 gives chroma away cheaply (SC = 1 + 0.045 C) to keep hue and lightness;
//   - a step that holds the weights still while it differentiates ends up to 9.2/255 from the minimum, so the
//     gradient has to be the exact one.
//
// The step. Each step takes the exact gradient of DeltaE00^2 in CIELAB and a metric held at the source colour:
//   gamma = 1/2 d(DeltaE00^2)/d(L, a, b)      by central differences, h = 1/8 of a CIELAB unit each way
//   d     = M2^-1 A0^-1 gamma                 A0 the local metric of DeltaE00 at the source (CIELAB)
//   x_i  <- x_i - relax * a_i . d             a_i the covector of channel i in the free set it would join,
//                                             under H0 = M2^T A0 M2 (active-set-gma's three cases)
// A fixed point has a_i . d = 0 on its free channels, which is the cube's first-order condition for the exact
// gradient whatever A0 is; A0 only sets how fast it is reached. Held at the source it underestimates the
// curvature where RT is large (blue), so the join is under-relaxed: 0.75 leaves 0.16/255 after four steps on
// 4,500 colours in doubles, 0.045 after five.
//
// In CSS. The source is three numbers, so everything that depends on it alone is a registered <number> any
// expression can read: its a and b, its hue's cosine and sine, A0 (four numbers) and the four distinct entries
// of H0's inverse. The state is a colour.
// DeltaE00^2 at a point is a chain of nested relative colours whose last stage is one number; a difference

// rcs-cos-atan2-rad.mjs: atan2() inside a relative colour reads its unit differently in Chrome and WebKit):
// the mean hue is the direction of the two hue vectors' sum, T is a polynomial of its cosine and sine, and the
// one inverse function left, atan^2 in RT's exponent, is a [2/2] minimax rational (modules/minimax-rational.mjs).
// RT's sine is taken of a bare number in radians: an angle built from a channel times 1deg is read in degrees as
// radians by WebKit (QUIRKS.md Q1).
// Each stage's channels are written once, in an unregistered custom property the stages name through var():
// the text of one step, not of `steps` of them.
// SPDX-License-Identifier: MIT
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { LINEAR_TO_XYZ, srgbEncode, srgbDecode } from './active-set-gma.mjs';

// ---------------------------------------------------------------------------------------------------------
// CIELAB (CSS Color 4's sample code)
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
const cl = (v) => Math.max(0, Math.min(1, v));
const DEG = Math.PI / 180;

const D65_TO_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
const WHITE_D50 = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];
const EPS = 216 / 24389, KAPPA = 24389 / 27, F_KNEE = 6 / 29;
// CIELAB from f: L = 116 fy - 16, a = 500 (fx - fy), b = 200 (fy - fz)
const M2 = [[0, 116, 0], [500, -500, 0], [0, 200, -200]];
const M2I = inv3(M2);

const spaces = new Map();
// M: destination linear RGB to XYZ D50 over its white; N: back; OUT: destination linear to linear sRGB
export function labSpace(dest) {
  if (!LINEAR_TO_XYZ[dest]) throw new RangeError(`ciede2000-collapse: unknown destination "${dest}" (srgb, display-p3, rec2020)`);
  if (!spaces.has(dest)) {
    const M = mul(D65_TO_D50, LINEAR_TO_XYZ[dest]).map((r, i) => r.map((v) => v / WHITE_D50[i]));
    const OUT = mul(inv3(LINEAR_TO_XYZ.srgb), LINEAR_TO_XYZ[dest]);
    spaces.set(dest, { dest, M, N: inv3(M), OUT, IN: inv3(OUT) });
  }
  return spaces.get(dest);
}
const spaceOf = (dest) => (typeof dest === 'string' ? labSpace(dest) : dest);
const fLab = (t) => (t > EPS ? Math.cbrt(t) : (KAPPA * t + 16) / 116);
const fInv = (f) => (f > F_KNEE ? f ** 3 : (116 * f - 16) / KAPPA);
export const labOfLinear = (dest, x) => { const f = mv(spaceOf(dest).M, x).map(fLab); return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])]; };
export const linearOfLab = (dest, [L, a, b]) => { const fy = (L + 16) / 116; return mv(spaceOf(dest).N, [fy + a / 500, fy, fy - b / 200].map(fInv)); };
export const labOfLch = ([L, C, h]) => [L, C * Math.cos(h * DEG), C * Math.sin(h * DEG)];
export const lchOfLab = ([L, a, b]) => [L, Math.hypot(a, b), (Math.atan2(b, a) / DEG + 360) % 360];

// ---------------------------------------------------------------------------------------------------------
// DeltaE00, as Sharma, Wu & Dalal 2005 write it (their steps 1 to 3, kL = kC = kH = 1)
// ---------------------------------------------------------------------------------------------------------
export function de2000Squared(lab1, lab2) {
  const [L1, a1, b1] = lab1, [L2, a2, b2] = lab2;
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  const hue = (b, a) => (a === 0 && b === 0 ? 0 : (Math.atan2(b, a) / DEG + 360) % 360);
  const h1p = hue(b1, a1p), h2p = hue(b2, a2p);
  const dLp = L2 - L1, dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) { dhp = h2p - h1p; if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360; }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(dhp * DEG / 2);
  const Lbp = (L1 + L2) / 2, Cbp = (C1p + C2p) / 2;
  let hbp = h1p + h2p;
  if (C1p * C2p !== 0) { if (Math.abs(h1p - h2p) <= 180) hbp /= 2; else if (hbp < 360) hbp = (hbp + 360) / 2; else hbp = (hbp - 360) / 2; }
  const T = 1 - 0.17 * Math.cos((hbp - 30) * DEG) + 0.24 * Math.cos(2 * hbp * DEG) + 0.32 * Math.cos((3 * hbp + 6) * DEG) - 0.20 * Math.cos((4 * hbp - 63) * DEG);
  const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const RC = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const SL = 1 + 0.015 * (Lbp - 50) ** 2 / Math.sqrt(20 + (Lbp - 50) ** 2), SC = 1 + 0.045 * Cbp, SH = 1 + 0.015 * Cbp * T;
  const RT = -Math.sin(2 * dTheta * DEG) * RC;
  const yL = dLp / SL, yC = dCp / SC, yH = dHp / SH;
  return yL * yL + yC * yC + yH * yH + RT * yC * yH;
}
export const de2000 = (lab1, lab2) => Math.sqrt(Math.max(0, de2000Squared(lab1, lab2)));

// ---------------------------------------------------------------------------------------------------------
// the reference: the global minimum of DeltaE00 over the cube, in doubles
// ---------------------------------------------------------------------------------------------------------
// Searched in the destination's encoded coordinates, so a step is the same number of bytes everywhere. What
// "exact" means here: each of the cube's six faces is searched on an n x n grid, the best point of each face,
// the best `starts` points of all and any `extra` point are each run to a KKT point by a damped, monotone
// projected Newton on central differences, and the lowest is kept. The result carries its proof: `kkt` (the
// projected gradient left), `gridBest` (no grid point is nearer) and `second` (the next KKT point found: where
// two points are equally near the nearest-point map jumps).
function polish(S, lab, e0) {
  const E = (e) => de2000Squared(lab, labOfLinear(S, e.map(srgbDecode)));
  let e = e0.map(cl); let fx = E(e); let lam = 1e-3; const h = 1e-5;
  const grad = () => {
    const g = [0, 0, 0]; const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    // DeltaE00 and the transfer curve are smooth through the cube's faces, so a channel at a bound is
    // differenced across it
    const at = (d) => E(e.map((v, i) => v + d[i]));
    const f0 = at([0, 0, 0]);
    for (let i = 0; i < 3; i++) { const p = [0, 0, 0], m = [0, 0, 0]; p[i] = h; m[i] = -h; const fp = at(p), fm = at(m); g[i] = (fp - fm) / (2 * h); H[i][i] = (fp - 2 * f0 + fm) / (h * h); }
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) { const d = (si, sj) => { const q = [0, 0, 0]; q[i] = si * h; q[j] = sj * h; return at(q); }; H[i][j] = H[j][i] = (d(1, 1) - d(1, -1) - d(-1, 1) + d(-1, -1)) / (4 * h * h); }
    return { g, H };
  };
  const freeOf = (g) => [0, 1, 2].filter((i) => !((e[i] <= 0 && g[i] > 0) || (e[i] >= 1 && g[i] < 0)));
  for (let it = 0; it < 300; it++) {
    const { g, H } = grad(); const idx = freeOf(g);
    if (!idx.length || Math.hypot(...idx.map((k) => g[k])) < 1e-9) break;
    let ok = false;
    for (let tries = 0; tries < 60; tries++) {
      const A = idx.map((i) => idx.map((j) => H[i][j] + (i === j ? lam * (1 + Math.abs(H[i][i])) : 0)));
      let d;
      if (idx.length === 1) d = [-g[idx[0]] / A[0][0]];
      else if (idx.length === 2) { const det = A[0][0] * A[1][1] - A[0][1] * A[1][0]; d = [-(A[1][1] * g[idx[0]] - A[0][1] * g[idx[1]]) / det, -(A[0][0] * g[idx[1]] - A[1][0] * g[idx[0]]) / det]; }
      else d = mv(inv3(A), idx.map((k) => g[k])).map((q) => -q);
      if (d.some((q) => !Number.isFinite(q))) { lam *= 8; continue; }
      const q = [...e]; idx.forEach((k, j) => { q[k] = cl(q[k] + d[j]); });
      const fn = E(q);
      if (fn < fx - 1e-15) { e = q; fx = fn; lam = Math.max(1e-9, lam / 4); ok = true; break; }
      lam *= 8;
    }
    if (!ok) break;
  }
  const { g } = grad(); const idx = freeOf(g);
  return { e, f: fx, kkt: Math.max(0, ...idx.map((k) => Math.abs(g[k]))) };
}
export function exactMinDe2000(dest, lab, { n = 20, starts = 4, extra = [] } = {}) {
  const S = spaceOf(dest);
  const E = (e) => de2000Squared(lab, labOfLinear(S, e.map(srgbDecode)));
  const cand = []; const faceBest = [];
  for (let ax = 0; ax < 3; ax++) for (const b of [0, 1]) {
    let best = null;
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
      const e = [0, 0, 0]; e[ax] = b; e[(ax + 1) % 3] = i / n; e[(ax + 2) % 3] = j / n;
      const row = [E(e), e]; cand.push(row); if (!best || row[0] < best[0]) best = row;
    }
    faceBest.push(best);
  }
  cand.sort((p, q) => p[0] - q[0]);
  const from = [...cand.slice(0, starts).map((q) => q[1]), ...faceBest.map((q) => q[1]), ...extra.map((x) => x.map(cl).map(srgbEncode))];
  const sols = [];
  for (const e0 of from) {
    const p = polish(S, lab, e0);
    if (!sols.some((s) => Math.max(...s.e.map((v, i) => Math.abs(v - p.e[i]))) < 1e-4)) sols.push(p);
  }
  sols.sort((p, q) => p.f - q.f);
  const best = sols[0];
  return {
    e: best.e, x: best.e.map(srgbDecode), dE: Math.sqrt(Math.max(0, best.f)), kkt: best.kkt, gridBest: Math.sqrt(cand[0][0]),
    second: sols[1] ? { e: sols[1].e, x: sols[1].e.map(srgbDecode), dE: Math.sqrt(Math.max(0, sols[1].f)) } : null,
  };
}

// ---------------------------------------------------------------------------------------------------------
// the algorithm in doubles (generic vector algebra and the paper's angles; the sheet below writes the same
// step with no angle and the covectors out by hand)
// ---------------------------------------------------------------------------------------------------------
// the local metric of DeltaE00 at a CIELAB point, both colours there: dE^2 = du^T A du
function metricAtLab([L, a, b]) {
  const C = Math.hypot(a, b);
  const g1 = 1.5 - 0.5 * Math.sqrt(C ** 7 / (C ** 7 + 25 ** 7));
  const ap = g1 * a; const Cp = Math.hypot(ap, b); const ch = Cp > 0 ? ap / Cp : 1, sh = Cp > 0 ? b / Cp : 0;
  let hb = Math.atan2(sh, ch) / DEG; if (hb < 0) hb += 360;
  const T = 1 - 0.17 * Math.cos((hb - 30) * DEG) + 0.24 * Math.cos(2 * hb * DEG) + 0.32 * Math.cos((3 * hb + 6) * DEG) - 0.20 * Math.cos((4 * hb - 63) * DEG);
  const SL = 1 + 0.015 * (L - 50) ** 2 / Math.sqrt(20 + (L - 50) ** 2), SC = 1 + 0.045 * Cp, SH = 1 + 0.015 * Cp * T;
  const RT = -Math.sin(2 * 30 * Math.exp(-(((hb - 275) / 25) ** 2)) * DEG) * 2 * Math.sqrt(Cp ** 7 / (Cp ** 7 + 25 ** 7));
  const damp = 1 + 0.12 * Math.abs(RT);
  // the form in (dL, dC', dH'), then turned to (da', db) by the hue and to da by a' = g1 a
  const qCC = damp / SC ** 2, qHH = damp / SH ** 2, qCH = (damp * RT) / (2 * SC * SH);
  const Aaa = qCC * ch * ch - 2 * qCH * ch * sh + qHH * sh * sh;
  const Aab = qCC * ch * sh + qCH * (ch * ch - sh * sh) - qHH * sh * ch;
  const Abb = qCC * sh * sh + 2 * qCH * ch * sh + qHH * ch * ch;
  return [[damp / SL ** 2, 0, 0], [0, Aaa * g1 * g1, Aab * g1], [0, Aab * g1, Abb]];
}
export const DEFAULTS = Object.freeze({ steps: 4, relax: 0.75, h: 0.125 });
function collapseStepJs(S, lab, A, xTent, { relax = DEFAULTS.relax, h = DEFAULTS.h } = {}) {
  const x = xTent.map(cl); const held = xTent.map((v) => !(v > 0 && v < 1));
  const t = mv(S.M, x); const u = labOfLinear(S, x);
  const E = (d) => de2000Squared(lab, [u[0] + d[0], u[1] + d[1], u[2] + d[2]]);
  const g = [0, 1, 2].map((i) => { const p = [0, 0, 0], m = [0, 0, 0]; p[i] = h; m[i] = -h; return (E(p) - E(m)) / (4 * h); });
  const Hf = mul(tr(M2), mul(A, M2)); const HfI = inv3(Hf);
  const d = mv(M2I, mv(inv3(A), g));
  const m2 = t.map((v) => Math.cbrt(Math.max(v, EPS)) ** 2);
  const k = [0, 1, 2].map((i) => [0, 1, 2].map((q) => S.M[q][i] / (3 * m2[q])));
  const nu = [0, 1, 2].map((i) => [0, 1, 2].map((q) => S.N[i][q] * 3 * m2[q]));
  return [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    let c;
    if (!held[j] && !held[l]) c = nu[i];
    else if (held[j] && held[l]) { const gk = mv(Hf, k[i]); const hh = dot(k[i], gk); c = gk.map((v) => v / hh); }
    else { const fr = held[j] ? l : j; const w = held[j] ? j : l; const cr = cross(k[fr], mv(HfI, nu[w])); const den = dot(k[i], cr); c = cr.map((v) => v / den); }
    return x[i] - relax * dot(c, d);
  });
}
// lab: the colour in CIELAB. Returns the mapped colour in the destination's linear RGB.
export function collapseSolveJs(dest, lab, steps = DEFAULTS.steps, opts = {}) {
  const S = spaceOf(dest); const A = metricAtLab(lab);
  let x = linearOfLab(S, lab);
  for (let s = 0; s < steps; s++) x = collapseStepJs(S, lab, A, x, opts);
  return x.map(cl);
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
const mulE = (...a) => ['*', ...a];
const div = (a, b) => ['/', a, b];
const fn = (name, ...a) => ['fn', name, ...a];
const sub = (a, b) => add(a, mulE(-1, b));
const sq = (a) => fn('pow', a, 2);
// constants are rounded where the tree is built, so the tree evaluated in JS is the text the sheet holds
const k8 = (x) => Number(x.toPrecision(6));
const k6 = (x) => Number(x.toPrecision(4));
const k3 = (x) => Number(x.toPrecision(3));
const lin = (row, vars) => add(...row.map((k, i) => mulE(k8(k), vars[i])));
const isNeg = (e) => (typeof e === 'number' ? e < 0 : Array.isArray(e) && ((e[0] === '*' && typeof e[1] === 'number' && e[1] < 0) || (e[0] === '/' && isNeg(e[1]))));
const negate = (e) => (typeof e === 'number' ? -e : e[0] === '/' ? ['/', negate(e[1]), e[2]] : ['*', -e[1], ...e.slice(2)]);
const FN = {
  abs: Math.abs, sign: Math.sign, max: Math.max, min: Math.min, pow: Math.pow, exp: Math.exp, log: Math.log,
  sqrt: Math.sqrt, hypot: Math.hypot, clamp: (lo, v, hi) => Math.max(lo, Math.min(hi, v)), rounddown: Math.floor, round: Math.round,
  mod: (a, b) => ((a % b) + b) % b,
  sind: (v) => Math.sin(v * DEG), cosd: (v) => Math.cos(v * DEG), sin: Math.sin, cos: Math.cos,
};
// a program's numbers: ['in', key] an input, ['num', name] a registered number, ['mac', name] an unregistered
// one (its text is substituted, so it is evaluated where it is read)
function makeTree(ctx) {
  function emit(e, at = 'top') {
    if (typeof e === 'number') return num(e);
    if (typeof e === 'string') return e;
    const [op, ...a] = e;
    if (op === 'in') return `var(${ctx.inputs[a[0]].prop}, ${num(ctx.inputs[a[0]].initial)})`;
    if (op === 'num' || op === 'mac') return `var(${ctx.ref(a[0])})`;
    if (op === 'fn') {
      const [name, ...args] = a;
      if (name === 'rounddown') return `round(down,${emit(args[0])},1)`;
      if (name === 'round') return `round(${emit(args[0])},1)`;
      // an input's angle is a number times 1deg; of a channel only sin() of a bare number, radians, is taken:
      // WebKit reads an angle built from a channel in degrees as radians (QUIRKS.md Q1)
      if (name === 'sind' || name === 'cosd') return `${name.slice(0, 3)}(${emit(args[0], 'prod')}*1deg)`;
      return `${name}(${args.map((x) => emit(x)).join(',')})`;
    }
    if (op === '+') {
      const terms = a.filter((t) => !(typeof t === 'number' && t === 0));
      if (!terms.length) return '0';
      let s = emit(terms[0], 'sum');
      for (const t of terms.slice(1)) s += isNeg(t) ? ` - ${emit(negate(t), 'sum')}` : ` + ${emit(t, 'sum')}`;
      return at === 'top' || terms.length === 1 ? s : `(${s})`;
    }
    if (op === '*') {
      const f = a.filter((t) => !(typeof t === 'number' && t === 1));
      if (!f.length) return '1';
      return f.map((t) => emit(t, 'prod')).join('*');
    }
    if (op === '/') return `${emit(a[0], 'prod')}/${Array.isArray(a[1]) && (a[1][0] === '*' || a[1][0] === '/') ? `(${emit(a[1], 'prod')})` : emit(a[1], 'prod')}`;
    throw new Error(`ciede2000-collapse: unknown node ${op}`);
  }
  function evalE(e, env, r) {
    if (typeof e === 'number') return e;
    if (typeof e === 'string') return e === TINY ? 1e-12 : env[e];
    const [op, ...a] = e;
    if (op === 'in') return env.$.inputs[a[0]];
    if (op === 'num') return env.$.nums[a[0]];
    if (op === 'mac') return evalE(ctx.macros.get(a[0]), env, r);
    if (op === 'fn') return r(FN[a[0]](...a.slice(1).map((x) => evalE(x, env, r))));
    if (op === '+') return a.reduce((s, t) => r(s + evalE(t, env, r)), 0);
    if (op === '*') return a.reduce((s, t) => r(s * evalE(t, env, r)), 1);
    if (op === '/') return r(evalE(a[0], env, r) / evalE(a[1], env, r));
    throw new Error(`ciede2000-collapse: unknown node ${op}`);
  }
  // colours: { v: name } a register, { lit: [e, e, e] } a colour written from numbers, { rel: src, tpl: name }
  // a relative colour whose channels are the named stage (a null channel is none; a stage without alpha
  // keeps its origin's), { mix: [a, b] } an even color-mix()
  const chan = (e) => {
    if (e === null) return 'none';
    if (typeof e === 'string') return e;
    if (typeof e === 'number') return num(e);
    if (e[0] === 'fn' && e[1] !== 'rounddown') return emit(e);
    if (e[0] === 'num' || e[0] === 'mac' || e[0] === 'in') return emit(e);
    return `calc(${emit(e)})`;
  };
  const body = (st) => `${st.ch.map(chan).join(' ')}${st.alpha === undefined ? '' : ` / ${chan(st.alpha)}`}`;
  const ws = ctx.workSpace ?? 'srgb-linear';
  const kw = ws === 'xyz' ? ['x', 'y', 'z'] : ['r', 'g', 'b'];
  function emitColor(c) {
    if (c.v) return `var(${ctx.ref(c.v)})`;
    if (c.lchClip) return `color(from lch(${emit(['in', 'l'])} ${emit(['in', 'c'])} ${emit(['in', 'h'])}) ${c.lchClip} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1) / 1)`;
    if (c.lchClipXyz) return `color(from lch(${emit(['in', 'l'])} ${emit(['in', 'c'])} ${emit(['in', 'h'])}) xyz ${c.lchClipXyz.map(chan).join(' ')} / 1)`;
    if (c.lit) return `color(${ws} ${c.lit.map(chan).join(' ')})`;
    if (c.mix) return `color-mix(in ${ws}, ${emitColor(c.mix[0])}, ${emitColor(c.mix[1])})`;
    const st = ctx.stages.get(c.tpl);
    return `color(from ${emitColor(c.rel)} ${ws} ${ctx.inline || st.once ? body(st) : `var(${ctx.stageRef(c.tpl)})`})`;
  }
  function evalColor(c, $, r) {
    if (c.v) return $.regs[c.v];
    if (c.lchClip) return [...linearOfLab(c.lchClip === 'display-p3-linear' ? 'display-p3' : 'srgb', labOfLch([$.inputs.l, $.inputs.c, $.inputs.h])).map((v) => r(cl(v))), 1];
    if (c.lchClipXyz) return [...linearOfLab('srgb', labOfLch([$.inputs.l, $.inputs.c, $.inputs.h])).map((v) => r(cl(v))), 1];
    if (c.lit) return [...c.lit.map((e) => evalE(e, { $ }, r)), 1];
    if (c.mix) {
      const A = evalColor(c.mix[0], $, r), B = evalColor(c.mix[1], $, r);
      const aA = A[3], aB = B[3];
      const alpha = aA === null ? (aB ?? 1) : aB === null ? aA : r((aA + aB) / 2);
      if (aA !== null && aB !== null && (aA !== 1 || aB !== 1)) throw new Error('ciede2000-collapse: a mix of colours whose alpha is not 1');
      return [...[0, 1, 2].map((i) => (A[i] === null ? B[i] : B[i] === null ? A[i] : r((A[i] + B[i]) / 2))), alpha];
    }
    const src = evalColor(c.rel, $, r); const st = ctx.stages.get(c.tpl);
    const env = { [kw[0]]: src[0] ?? 0, [kw[1]]: src[1] ?? 0, [kw[2]]: src[2] ?? 0, alpha: src[3] ?? 1, $ };
    const out = st.ch.map((e) => (e === null ? null : evalE(e, env, r)));
    // an alpha is a number in [0, 1] (or null for `none`); a stage written without one keeps its origin's
    out[3] = st.alpha === undefined ? env.alpha : st.alpha === null ? null : Math.max(0, Math.min(1, evalE(st.alpha, env, r)));
    if ($.watch) $.watch(c.tpl, out, env);
    return out;
  }
  return { emit, evalE, chan, body, emitColor, evalColor };
}

// ---------------------------------------------------------------------------------------------------------
// the sheet
// ---------------------------------------------------------------------------------------------------------
const SIGN_A = 60; // a negative scale entry's logarithm is moved up by this
const SIGN_D = 120; // a negative operand's by this: the four sign pairs land in four bands 60 apart
const BAND_AT = 45; // band = floor((sum + 45) / 60): sums of two logarithms lie in [-45, 15)
const MAG_FLOOR = 0.000001; // no constant under 0.000001 survives WebKit's six decimals
const TINY = '1e-12'; // floor for unsigned-log products (log(1e-12) = -27.6, keeping 20+ units of band separation)
const KW = ['r', 'g', 'b'];
const METRIC_UNIT = 10000; // H0 is read over 10^4 and its inverse times 10^4: both sides of every ratio

// T and dT/dh (radians^-1) as polynomials of the mean hue's cosine and sine
const T_K = (() => {
  const c = (d) => Math.cos(d * DEG), s = (d) => Math.sin(d * DEG);
  return {
    k0: 1 - 0.24 - 0.20 * c(63), c1: -0.17 * c(30) - 0.96 * c(6), s1: -0.17 * s(30) - 0.96 * s(6), c2: 0.48 + 1.6 * c(63),
    c3: 1.28 * c(6), s3: 1.28 * s(6), c4: -1.6 * c(63), sc: 0.8 * s(63), sc3: -1.6 * s(63),
  };
})();
const TP_K = (() => {
  const c = (d) => Math.cos(d * DEG), s = (d) => Math.sin(d * DEG);
  return {
    k0: -0.8 * s(63), c1: -0.17 * s(30) + 2.88 * s(6), c2: 6.4 * s(63), c3: -3.84 * s(6), c4: -6.4 * s(63),
    s1: 0.17 * c(30) - 2.88 * c(6), s3: 3.84 * c(6), sc: -0.96 - 3.2 * c(63), sc3: 6.4 * c(63),
  };
})();
const tPoly = (c, s) => add(k6(T_K.k0),
  mulE(c, add(k6(T_K.c1), mulE(c, add(k6(T_K.c2), mulE(c, add(k6(T_K.c3), mulE(k6(T_K.c4), c))))))),
  mulE(s, add(k6(T_K.s1), mulE(k6(T_K.s3), s, s), mulE(c, add(k6(T_K.sc), mulE(k6(T_K.sc3), c, c))))));
const tpPoly = (c, s) => add(k6(TP_K.k0),
  mulE(c, add(k6(TP_K.c1), mulE(c, add(k6(TP_K.c2), mulE(c, add(k6(TP_K.c3), mulE(k6(TP_K.c4), c))))))),
  mulE(s, add(k6(TP_K.s1), mulE(k6(TP_K.s3), s, s), mulE(c, add(k6(TP_K.sc), mulE(k6(TP_K.sc3), c, c))))));
// sin(2 dTheta) from the mean hue's cosine and sine: u = tan^2((h - 275) / 2), dTheta = 30 exp(-((h - 275) / 25)^2)
// [0/1] Padé/minimax rational atan(sqrt(u))^2 / u ≈ 1 / (1 + 0.66 u) keeps sin(60deg * exp(-z^2)) within 9.4e-5 on [0, 1].
const RHO_K = k8((360 / (25 * Math.PI)) ** 2);
const rhoOf = (c, s) => {
  const cd = add(mulE(k8(Math.cos(275 * DEG)), c), mulE(k8(Math.sin(275 * DEG)), s));
  const sd = add(mulE(k8(Math.cos(275 * DEG)), s), mulE(k8(-Math.sin(275 * DEG)), c));
  const u = fn('clamp', 0, div(sub(1, cd), fn('max', MAG_FLOOR, add(1, cd))), 1);
  const z2 = mulE(RHO_K, div('u', add(1, mulE(0.66, 'u'))));
  const phi = mulE(k8(60 * DEG), fn('exp', mulE(-1, z2)));
  return { u, sd, phi, rho: fn('sin', phi) };
};
// 2 sqrt(q / (1 + q)), q = (sum / 50)^7, for the sum of two chromas; half of it is 1 - 2 G
const rcOf = (sum) => div(2, fn('sqrt', add(1, fn('exp', mulE(7, fn('log', div(50, fn('max', 0.002, sum))))))));
const rcFromU = (u) => div(2, fn('sqrt', add(1, mulE(u, u, u, u, u, u, u))));
const slOf = (q) => add(1, div(mulE(0.015, q, q), fn('sqrt', add(20, mulE(q, q)))));

const XYZ_TO_LIN_SRGB = [[12831 / 3959, -329 / 214, -1974 / 3959], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], [705 / 12673, -2585 / 12673, 705 / 667]];
const LIN_SRGB_TO_XYZ = [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]];
export function buildProgram({ dest = 'srgb', steps = DEFAULTS.steps, quadSteps = 0, relax = DEFAULTS.relax, dampK = 0.12, warmScale = 0.25, warmSnScale = 1, h = DEFAULTS.h, broken = false, barrierD = true, barrierS = false, barrierDx = false, barrierRm = false, barrierF = true, barrierF0 = barrierF, barrierG0 = true, barrierNums = null, warmStart = false, unregLocals = false, workSpace = 'srgb-linear' } = {}) {
  if (!Number.isInteger(steps) || steps < 1 || steps > 8) throw new RangeError(`ciede2000-collapse: steps must be 1..8 (got ${steps})`);
  if (!Number.isInteger(quadSteps) || quadSteps < 0 || quadSteps > 4) throw new RangeError(`ciede2000-collapse: quadSteps must be 0..4 (got ${quadSteps})`);
  if (!(relax > 0 && relax <= 1)) throw new RangeError(`ciede2000-collapse: relax must be in (0, 1] (got ${relax})`);
  const S = labSpace(dest); const { M, N } = S;
  const isXyz = workSpace === 'xyz';
  const KW = isXyz ? ['x', 'y', 'z'] : ['r', 'g', 'b'];
  const [R, G, B] = KW;
  const nums = []; const macros = new Map(); const stages = new Map(); const regs = []; const unregColors = [];
  const keepNum = barrierNums ? new Set(barrierNums) : null;
  const numR = (name, e) => { if (keepNum && !keepNum.has(name)) return mac(name, e); nums.push([name, e]); return ['num', name]; };
  const mac = (name, e) => { macros.set(name, e); return ['mac', name]; };
  const stage = (name, ch, alpha, once = false) => { stages.set(name, { ch, alpha, once }); return name; };
  const rel = (src, tpl) => ({ rel: src, tpl });
  const L1 = ['in', 'l'], C1 = ['in', 'c'], H1 = ['in', 'h'];
  const negFlag = (ch) => fn('max', 0, mulE(-1, fn('sign', ch)));

  // ---- the source: its a and b, its primed hue, and the metric A0 held there ----
  const a1Raw = mulE(C1, fn('cosd', H1));
  const b1Raw = mulE(C1, fn('sind', H1));
  const a1 = dest === 'srgb' || dest === 'display-p3' ? mac('a', a1Raw) : numR('a', a1Raw);
  const b1 = dest === 'srgb' || dest === 'display-p3' ? mac('b', b1Raw) : numR('b', b1Raw);
  const rc0 = mac('r0', rcOf(mulE(2, C1)));
  const g0 = (barrierG0 ? numR : mac)('g0', add(1, mulE(0.25, sub(2, rc0)))); // 1 + G at the source's own chroma
  // 0.000001 on the a axis gives a colour with no chroma a hue to stand on
  const ap0 = add(mulE(g0, a1), MAG_FLOOR);
  const cp0 = numR('cp', fn('max', MAG_FLOOR, fn('hypot', ap0, b1)));
  const c0 = (barrierG0 ? numR : mac)('c', div(ap0, cp0));
  const s0 = (barrierG0 ? numR : mac)('s', div(b1, cp0));
  const sc0 = mac('sc', add(1, mulE(0.045, cp0)));
  // Preconditioner A0 uses dominant 2 harmonics of T(H1) directly (reuses rc0):
  // max 0.17/255 on C2000_CASES and 0.25/255 on P3 OOG (limit 0.5/255), cutting 2 cos() + 4 constants!
  const t0H1 = add(1,
    mulE(0.24, fn('cosd', mulE(2, H1))),
    mulE(0.32, fn('cosd', add(mulE(3, H1), 6))),
  );
  const sh0 = mac('sh', add(1, mulE(0.015, cp0, t0H1)));
  const dh275 = mac('dh', sub(fn('mod', sub(H1, 95), 360), 180));
  const rtMag = (barrierRm ? numR : mac)('rm', mulE(
    fn('sin', mulE(k8(60 * DEG), fn('exp', mulE(k8(-1 / 625), dh275, dh275)))),
    rc0,
  ));
  const damp0 = mac('dp', add(1, mulE(dampK, rtMag)));
  const l50 = mac('l5', sub(L1, 50));
  const sl0 = mac('sl0', slOf(l50));
  // Direct closed-form lam-folded inverse metric (ia, ix, ib) = (bb/(25*lam*dt), ab/(10*lam*dt), aa/(4*lam*dt)):
  // cancels damp from ia/ix/ib, cancels lam from hd & detS, drops det/lamDt from all 24 minvQuads, and eliminates @property il!
  const ls2 = mac('ls2', mulE(k8(METRIC_UNIT / (116 * 116)), sl0, sl0));
  const lam = mac('il', div(ls2, damp0));
  const kInv = mac('ki', div(1, mulE(ls2, fn('max', 0.1, sub(1, mulE(0.25, rtMag, rtMag))))));
  const pcc = mac('qc', mulE(sc0, sc0));
  const phh = mac('qh', mulE(sh0, sh0));
  const pch = mac('qx', mulE(0.5, rtMag, sc0, sh0));
  const ia = numR('ia', div(mulE(kInv, add(mulE(pcc, c0, c0), mulE(-2, pch, c0, s0), mulE(phh, s0, s0))), mulE(25, g0, g0)));
  const ix = numR('ix', div(mulE(-1, kInv, add(mulE(sub(pcc, phh), c0, s0), mulE(pch, sub(mulE(c0, c0), mulE(s0, s0))))), mulE(10, g0)));
  const ib = numR('ib', div(mulE(kInv, add(mulE(pcc, s0, s0), mulE(2, pch, c0, s0), mulE(phh, c0, c0))), 4));
  const idt = mac('dt', sub(mulE(ia, ib), mulE(ix, ix)));

  // ---- x0: the source clipped into the cube (native lch() -> linear RGB on srgb/display-p3; 0 pow, 0 N matrix) ----
  let xClip;
  if (dest === 'srgb' && isXyz) {
    xClip = { lchClipXyz: [0, 1, 2].map((i) => fn('clamp', 0, lin(XYZ_TO_LIN_SRGB[i], KW), 1)) };
  } else if (dest === 'srgb' || dest === 'display-p3') {
    xClip = { lchClip: dest === 'srgb' ? 'srgb-linear' : 'display-p3-linear' };
  } else {
    const fy = div(add(L1, 16), 116);
    stage('x0a', KW.map((ch) => add(fn('pow', fn('max', ch, k8(F_KNEE)), 3), mulE(k8(116 / KAPPA), fn('min', sub(ch, k8(F_KNEE)), 0)))), undefined, true);
    stage('x0b', [0, 1, 2].map((i) => fn('clamp', 0, lin(N[i], KW), 1)), 1, true);
    xClip = rel(rel({ lit: [add(fy, div(a1, 500)), fy, sub(fy, div(b1, 200))] }, 'x0a'), 'x0b');
  }
  if (!warmStart) regs.push(['x0', xClip]);

  // ---- f: the state's f(XYZ / white), each lane signed by whether the RGB channel of its index is strictly
  // inside (0, 1); 1 is added before the sign so that black keeps one ----
  stage('f0', [0, 1, 2].map((m) => mulE(add(mulE(2, fn('max', 0, fn('sign', mulE(KW[m], sub(1, KW[m]))))), -1), add(1, lin(M[m], KW)))));
  stage('f1', KW.map((ch) => { const t = sub(fn('abs', ch), 1); return mulE(fn('sign', ch), add(fn('exp', div(fn('log', fn('max', t, k8(EPS))), 3)), mulE(k8(KAPPA / 116), fn('min', sub(fn('abs', ch), k8(1 + EPS)), 0)))); }));

  // ---- 1-eval exact analytic gradient of 0.5 * DeltaE00^2(L1, a1, b1; L2, a2, b2) ----
  const [fX, fY, fZ] = KW.map((ch) => fn('abs', ch));
  // Lightness derivative (1-hop directly on F via ql/q2/dll/sll macros — drops l0 hop completely!):
  const qL = mac('ql', add(mulE(58, fY), -58, mulE(0.5, L1)));
  const q20 = mac('q2', add(20, mulE(qL, qL)));
  const dLL = mac('dll', sub(add(mulE(116, fY), -16), L1));
  const slL = mac('sll', add(1, div(mulE(0.015, qL, qL), fn('sqrt', q20))));
  stage('l1', [mulE(div(dLL, mulE(slL, slL)), sub(1, div(mulE(dLL, 0.0075, qL, add(20, q20)), mulE(slL, q20, fn('sqrt', q20))))), 0, 0], 1);

  // Chroma + Hue analytic gradient (G held at source g0: 5-hop w0 -> w2 -> w3 -> w4 -> w5)
  // w3 fuses unit-mean-hue normalization and alpha = exp(-z^2) in one hop via u = (H - D)/(H + D) (H cancels!).
  stage('w0', [mulE(500, g0, sub(fX, fY)), mulE(200, sub(fY, fZ)), 0], 1);
  const hRG = mac('rh', fn('max', MAG_FLOOR, fn('hypot', R, G)));
  stage('w2', [add(c0, div(R, hRG)), add(s0, div(G, hRG)), hRG], 1);
  const dW3 = add(mulE(k8(Math.cos(275 * DEG)), R), mulE(k8(Math.sin(275 * DEG)), G));
  const uRho = mac('ur', fn('clamp', 0, div(sub(hRG, dW3), fn('max', MAG_FLOOR, add(hRG, dW3))), 1));
  const z2W = mulE(RHO_K, div(uRho, add(1, mulE(0.66, uRho))));
  stage('w3', [div(R, hRG), div(G, hRG), B], fn('exp', mulE(-1, z2W)));
  const rho = rhoOf(R, G);
  // From w3 = [cm, sm, C2'] / exp(-z^2): compute polar gradient [gC2, gth2 / C2', c2] and sign(s2) in alpha
  const sum = mac('sm', add(cp0, B));
  const scK = broken ? 0.025 : 0.0225;
  const scP = mac('sp', add(1, mulE(scK, sum)));
  const tVal = mac('tv', tPoly(R, G));
  const shP = mac('shp', add(1, mulE(0.0075, sum, tVal)));
  const pVal = mac('pv', div(sub(B, cp0), scP));
  const sinH = mac('sn', sub(mulE(c0, G), mulE(s0, R)));
  const cosH = mac('cs', add(mulE(c0, R), mulE(s0, G)));
  const rtC12 = fn('sqrt', mulE(cp0, B));
  const qVal = mac('qv', div(mulE(2, rtC12, sinH), shP));
  const rcP = mac('rp', rcOf(sum));
  const phiW = mulE(k8(60 * DEG), 'alpha');
  const halfRt = mac('hrt', mulE(0.5, rcP, fn('sin', phiW)));
  const dp_dC2 = mac('dp2', div(add(1, mulE(2 * scK, cp0)), mulE(scP, scP)));
  const kC = mac('kc', sub(div(0.5, B), div(sub(1, div(1, shP)), sum)));
  const dq_dth2 = div(sub(mulE(rtC12, cosH), mulE(0.00375, sum, tpPoly(R, G), qVal)), shP);
  // Factored gC2: 1 sin(phi), 0 exp(), 0 pow(..., 7) (1 - 0.25*rcP^2 = 1 / (1 + (sum/50)^7))
  const gC2 = add(
    mulE(pVal, dp_dC2),
    mulE(qVal, add(
      mulE(qVal, kC),
      mulE(-1, halfRt, add(dp_dC2, mulE(pVal, add(kC, div(mulE(3.5, sub(1, mulE(0.25, rcP, rcP))), sum))))),
    )),
  );
  // Exact 0.25 * (60*pi/180) * (360/(25*pi)) = 1.2 (pi cancels identically!)
  const dz2Sign = mulE(fn('sign', rho.sd), fn('sqrt', fn('max', 0, mulE(-1, fn('log', fn('max', MAG_FLOOR, 'alpha'))))));
  const gthOverC = div(add(
    mulE(sub(qVal, mulE(halfRt, pVal)), dq_dth2),
    mulE(1.2, rcP, pVal, qVal, fn('cos', phiW), 'alpha', dz2Sign),
  ), B);
  const c2W = sub(mulE(2, cosH, R), c0);
  const s2W = sub(mulE(2, cosH, G), s0);
  stage('w4', [gC2, gthOverC, c2W], fn('max', 0, fn('sign', s2W)));
  const s2Rec = mac('s2r', mulE(sub(mulE(2, 'alpha'), 1), fn('sqrt', fn('max', 0, sub(1, mulE(B, B))))));
  stage('w5', [0, mulE(g0, sub(mulE(R, B), mulE(G, s2Rec))), add(mulE(R, s2Rec), mulE(G, B))], 1);
  const wChain = (F) => rel(rel(rel(rel(rel(F, 'w0'), 'w2'), 'w3'), 'w4'), 'w5');

  // mix(l1, w5) leaves (gL/2, gA/2, gB/2); d_k stores d_half = M2^-1 A0^-1 g / 2 directly (lam appears ONLY here!)
  const dL = mac('dl0', mulE(R, k8(116 / METRIC_UNIT)));
  stage('d0', [
    mulE(lam, add(dL, mulE(0.05, ia, G), mulE(-0.02, ix, B))),
    mulE(lam, dL),
    mulE(lam, sub(dL, sub(mulE(0.02, ib, B), mulE(0.05, ix, G)))),
  ], 1);

  // ---- Schur-Complement Rank-1 Active-Set Step (replaces all three a0/a1/a2 pairCore covectors!) ----
  stage('s', KW.map((ch) => mulE(fn('sign', ch), fn('max', mulE(ch, ch), k8(F_KNEE * F_KNEE)))), 1);
  const C2 = KW.map((ch) => fn('abs', ch));
  const free = KW.map((ch, k) => mac(`fr${k}`, fn('max', 0, fn('sign', ch))));
  const held = free.map((f) => sub(1, f));
  const freeAlpha = add(0.5, div(add(free[0], mulE(2, free[1]), mulE(4, free[2])), 16));

  const aCode = mac('ac', fn('round', mulE(16, add('alpha', -0.5))));
  const aFr = [
    mac('af0', fn('mod', aCode, 2)),
    mac('af1', fn('mod', fn('rounddown', div(aCode, 2)), 2)),
    mac('af2', fn('rounddown', div(aCode, 4))),
  ];
  const aHd = aFr.map((f) => sub(1, f));

  // Shared unsigned-log product stages (identical to active-set-gma!)
  stage('ls', C2.map((c) => fn('log', c)), freeAlpha);
  stage('li2', C2.map((c) => mulE(-1, fn('log', c))), freeAlpha);
  stage('ld', KW.map((ch) => add(fn('log', fn('max', TINY, fn('abs', ch))), mulE(SIGN_D, negFlag(ch)))), null);
  stage('eh', KW.map((ch) => {
    const sg = fn('sign', add(20, mulE(-1, ch)));
    return mulE(sg, fn('exp', add(mulE(2, ch), -60, mulE(60, sg))));
  }));
  // dx_free = -6 * relax * N * (f^2 * d_half), preserving alpha = freeAlpha (factor -6*relax out so N rows stay exact)
  stage('dxm', [0, 1, 2].map((i) => mulE(-6 * relax, lin(N[i], KW))));
  // lam * H0 * d_half (lam cancels identically with detS' = detS / lam!): zero 5, zero 2, zero lam!
  const hd0 = mac('h0', div(add(mulE(ib, sub(R, G)), mulE(ix, sub(G, B))), fn('max', TINY, idt)));
  const hd2 = mac('h2', div(mulE(-1, add(mulE(ix, sub(R, G)), mulE(ia, sub(G, B)))), fn('max', TINY, idt)));
  const hd1 = sub(G, add(hd0, hd2));
  stage('hd', [hd0, hd1, hd2], 1);
  // g = 6 * relax * M^T * ((lam * H0 * d_half) / f^2), preserving alpha = freeAlpha (factor 6*relax out so M^T rows stay exact)
  stage('gm', [0, 1, 2].map((i) => mulE(6 * relax, lin([0, 1, 2].map((m) => M[m][i]), KW))));
  stage('of', [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    return mulE(2, add(mulE(aFr[j], aHd[l], KW[l]), mulE(aHd[j], aFr[l], KW[j])));
  }), 1);
  stage('oe', [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    return mulE(2, aHd[j], aHd[l], KW[i]);
  }), 1);

  // Factored Rank-1 + 2x2 Schur-complement quadratic forms + Cramer-adjoint 1/singleDen(i),
  // normalized by 100*lam*dt so det and lam disappear completely from all 24 minvQuads!
  const sigN = [0, 1, 2].map((a) => mac(`ns${a}`, add(...N[a].map((k, i) => mulE(k3(k), C2[i])))));
  const qRR = mac('qr', mulE(ia, R, R));
  const qRB = mac('qx2', mulE(ix, fn('abs', mulE(R, B))));
  const qBB = mac('qb', mulE(ib, B, B));
  const minvQuad = (a, b) => add(
    mulE(k3(N[a][0] * N[b][0]), qRR),
    mulE(sigN[a], sigN[b]),
    mulE(k3(N[a][0] * N[b][2] + N[a][2] * N[b][0]), qRB),
    mulE(k3(N[a][2] * N[b][2]), qBB),
  );
  const sigmaT = [0, 1, 2].map((wi) => mac(`sh${wi}`, minvQuad(wi, wi)));
  const m01 = mac('m01', minvQuad(0, 1));
  const m02 = mac('m02', minvQuad(0, 2));
  const m12 = mac('m12', minvQuad(1, 2));
  const mPair = (a, b) => (a === 0 && b === 1) || (a === 1 && b === 0) ? m01
    : (a === 0 && b === 2) || (a === 2 && b === 0) ? m02 : m12;
  const detS = mac('ds', mulE(k8(det3(N) ** 2), idt, KW[0], KW[0], KW[1], KW[1], KW[2], KW[2]));
  stage('sc', [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    const HH = mac(`hh${i}`, mulE(held[j], held[l]));
    const FH = mac(`fh${i}`, mulE(free[j], held[l]));
    const HF = mac(`hf${i}`, mulE(held[j], free[l]));
    const mjl = mPair(j, l);
    return mulE(-1, add(
      div(mulE(FH, mPair(i, l)), sigmaT[l]),
      div(mulE(HF, mPair(i, j)), sigmaT[j]),
      div(mulE(HH, detS), sub(mulE(sigmaT[j], sigmaT[l]), mulE(mjl, mjl))),
    ));
  }), 1);
  stage('la', KW.map((ch) => add(fn('log', fn('max', MAG_FLOOR, fn('abs', ch))), mulE(SIGN_A, negFlag(ch)))), 1);
  stage('cr', KW.map((ch) => mulE(
    2,
    fn('exp', add(fn('mod', add(mulE(2, ch), BAND_AT), SIGN_A), -BAND_AT)),
    fn('sign', add(fn('abs', add(ch, -45)), -30)),
  )), 1);
  stage('dk', [0, 1, 2].map((i) => {
    const [j, l] = [0, 1, 2].filter((q) => q !== i);
    return mulE(2, sub(1, mulE(aHd[j], aHd[l])), KW[i]);
  }), 1);
  stage('j', KW.map((ch) => fn('clamp', 0, mulE(2, ch), 1)), 1);

  const colorSteps = [];
  const pushReg = (name, c) => { regs.push([name, c]); colorSteps.push([name, c, true]); return { v: name }; };
  const pushUnreg = (name, c) => { unregColors.push([name, c]); colorSteps.push([name, c, false]); return { v: name }; };
  if (warmStart || quadSteps > 0) {
    const fyT = mac('fy', div(add(L1, 16), 116));
    stage('df', [
      mulE(warmScale, sub(fX, add(fyT, div(a1, 500)))),
      mulE(warmScale, sub(fY, fyT)),
      mulE(warmScale, sub(fZ, sub(fyT, div(b1, 200)))),
    ], 1, !(unregLocals || quadSteps > 0));
  }
  if (!warmStart) {
    if (quadSteps > 0 && unregLocals) {
      // Unregistered x0 = xClip for 1quad+1c2k (drops x0 @property; f0 is the barrier)
      regs.pop();
      pushUnreg('x0', xClip);
    } else {
      // x0 was already pushed to regs above; mirror into colorSteps
      colorSteps.push(['x0', xClip, true]);
    }
  } else {
    // 1-step linear-metric diagonal projected Gauss-Newton warm-start (0 extra @property, 0 wChain/lChain/d0!):
    // scaling sn by -warmSnScale scales diagonal step by warmSnScale while letting quadSteps reuse df verbatim!
    stage('sn', KW.map((ch) => mulE(-warmSnScale, fn('max', mulE(ch, ch), k8(F_KNEE * F_KNEE)))), 1, !unregLocals);
    const xc = unregLocals ? pushUnreg('xc', xClip) : xClip;
    const fc = unregLocals ? pushUnreg('fc', rel(rel(xc, 'f0'), 'f1')) : rel(rel(xc, 'f0'), 'f1');
    const snc = unregLocals ? pushUnreg('snw', rel(fc, 'sn')) : rel(fc, 'sn');
    const dwc = unregLocals ? pushUnreg('dw', rel(fc, 'df')) : rel(fc, 'df');
    const gClip = rel(rel({ mix: [rel(snc, 'li2'), rel(rel(dwc, 'hd'), 'ld')] }, 'eh'), 'gm');
    const logOp0 = rel(gClip, 'ld');
    const logScale0 = rel(rel(snc, 'sc'), 'la');
    const corr0 = rel({ mix: [logScale0, logOp0] }, 'cr');
    pushReg('x0', rel({ mix: [xc, corr0] }, 'j'));
  }

  const totalSteps = quadSteps + steps;
  for (let k = 0; k < totalSteps; k++) {
    const isQuad = k < quadSteps;
    const X = { v: `x${k}` };
    const useBarrierF = isQuad ? barrierF0 : barrierF;
    const F = useBarrierF ? pushReg(`f${k}`, rel(rel(X, 'f0'), 'f1')) : pushUnreg(`f${k}`, rel(rel(X, 'f0'), 'f1'));
    const dExpr = isQuad ? rel(F, 'df') : rel({ mix: [wChain(F), rel(F, 'l1')] }, 'd0');
    const Dk = !isQuad && barrierD ? pushReg(`d${k}`, dExpr) : pushUnreg(`d${k}`, dExpr);
    let Sk = rel(F, 's');
    if (barrierS) Sk = pushReg(`s${k}`, Sk);
    else if (unregLocals) Sk = pushUnreg(`s${k}`, Sk);
    let dxFree = rel(rel({ mix: [rel(Sk, 'ls'), rel(Dk, 'ld')] }, 'eh'), 'dxm');
    if (barrierDx) dxFree = pushReg(`dx${k}`, dxFree);
    else if (unregLocals) dxFree = pushUnreg(`dx${k}`, dxFree);
    const gVec = rel(rel({ mix: [rel(Sk, 'li2'), rel(rel(Dk, 'hd'), 'ld')] }, 'eh'), 'gm');
    const logOp = rel({ mix: [rel(dxFree, 'of'), rel(gVec, 'oe')] }, 'ld');
    const logScale = rel(rel(Sk, 'sc'), 'la');
    const corr2 = rel({ mix: [logScale, logOp] }, 'cr');
    const dxKeep = rel(dxFree, 'dk');
    pushReg(`x${k + 1}`, rel({ mix: [X, { mix: [dxKeep, corr2] }] }, 'j'));
  }
  // the state is the destination's linear RGB; when workSpace === 'xyz', convert linear sRGB -> XYZ via shared `ox`
  let out = { v: `x${totalSteps}` };
  if (isXyz && dest === 'srgb') { stage('ox', [0, 1, 2].map((i) => lin(LIN_SRGB_TO_XYZ[i], KW)), 1); out = rel(out, 'ox'); }
  else if (dest !== 'srgb') { stage('o', [0, 1, 2].map((i) => lin(S.OUT[i], KW)), 1, true); out = rel(out, 'o'); }
  return { S, nums, macros, stages, regs, unregColors, colorSteps, out, steps: totalSteps, workSpace };
}

const brotli11 = (s) => brotliCompressSync(Buffer.from(s), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;
// registers: every @property but the output's; gathers: color-mix(); the sheet's bytes raw and Brotli 11
export const sheetStats = (css, output = '--gamut-out') => {
  const props = [...css.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]*)\}/g)].filter((m) => m[1] !== output);
  const kind = (k) => props.filter((m) => m[2].includes(`<${k}>`)).length;
  return {
    bytes: Buffer.byteLength(css), brotli: brotli11(css), registers: props.length,
    colors: kind('color'), numbers: kind('number') + kind('integer'),
    gathers: (css.match(/color-mix\(/g) ?? []).length, vars: (css.match(/var\(/g) ?? []).length,
  };
};

// six significant digits (Chrome and Firefox) or six decimals (WebKit): what a registered number or colour

export const ROUND = Object.freeze({
  sig6: (v) => (v === 0 || !Number.isFinite(v) ? v : Number(v.toPrecision(6))),
  dec6: (v) => Math.round(v * 1e6) / 1e6,
});

// compileCiede2000Collapse({ cls, prefix, dest, steps, relax, h, standalone, inline, inputs, output, broken })
//   dest        'srgb' | 'display-p3' | 'rec2020': the cube mapped onto
//   steps       steps of the solver (4: Display-P3 into sRGB within 0.16/255 of the reference in doubles)
//   relax       the join's under-relaxation
//   h           half the width of the central differences, in CIELAB units
//   standalone  also register the output (a sheet that already has it passes false)
//   inline      write each stage's channels where it is used, in place of once behind a var()
//   inputs      the three numbers read: CIELAB L, C and h (degrees), each with the value it has when unset
//   broken      one constant wrong (SC's 0.0225 written 0.025), for a check to show it would notice
// The class reads the three inputs and sets `output`, a colour in srgb-linear inside the destination's gamut.
// It sets no number: the mapped colour's own L and C (the `--gamut-opt-l` and `--gamut-opt-c` `.ciede2000-fit`
// set until 2026-11-29, when this sheet became the part) ride in a colour here, and no number leaves a colour.
// evaluate([L, C, h], { f32, registerRound, numberRound }) runs the same expression tree in JS and returns
// the colour in the destination's linear RGB.
const SHARED_MACROS = new Set(['fr0', 'fr1', 'fr2', 'hh0', 'hh1', 'hh2', 'fh0', 'fh1', 'fh2', 'hf0', 'hf1', 'hf2', 'ac', 'af0', 'af1', 'af2']);
const SHARED_SLOT_MACROS = new Set(['sh0', 'sh1', 'sh2', 'm01', 'm02', 'm12', 'ds']);
const SHARED_STAGES = new Set(['ls', 'li2', 'ld', 'eh', 'of', 'oe', 'sc', 'la', 'cr', 'dk', 'j', 'ox']);
const SHARED_KERNEL_STAGES = new Set(['dxm', 'hd', 'gm']);
const SHARED_KERNEL_SLOTS = new Set(['s0', 'd0', 's1', 'd1', 'x0', 'x1', 'dx0', 'dx1', 'x2']);
const SHARED_KERNEL_SKIP = new Set(['dx0', 'x1', 'dx1', 'x2']);

// Pure-<number> @property 4-step active-set CIEDE2000 compiler (mode: 'number'):
// 0 color-mix(), 0 log/exp band-encoded multiplications, 4 exp() total (1 per step for exp(-z^2)),
// 1.71x Chrome / 1.78x WebKit / 2.35x Firefox faster than the 28-register <color> SIMD sheet for standalone callers
// (120 @property <number>, 3.5 KB br11, within 0.01-0.08/255 of the <color> SIMD tree across all 3 engines).
function compileCiede2000Number({
  cls, prefix, dest, steps, relax, standalone, output, broken, inputs,
}) {
  const S = labSpace(dest), { M, N } = S;
  const props = [], decls = [];
  const reg = (name, expr) => {
    const p = `${prefix}${name}`;
    props.push(`@property ${p} { syntax: '<number>'; inherits: false; initial-value: 0; }`);
    decls.push(`${p}: calc(${expr});`);
    return `var(${p})`;
  };
  const mac = (name, expr) => {
    const p = `${prefix}${name}`;
    decls.push(`${p}: calc(${expr});`);
    return `var(${p})`;
  };
  const L1 = `var(${inputs.l.prop}, ${num(inputs.l.initial)})`;
  const C1 = `var(${inputs.c.prop}, ${num(inputs.c.initial)})`;
  const H1 = `var(${inputs.h.prop}, ${num(inputs.h.initial)})`;
  const scK = broken ? 0.025 : 0.0225;
  const poly = (K, c, s) => `(${num(k8(K.k0))} + ${c}*(${num(k8(K.c1))} + ${c}*(${num(k8(K.c2))} + ${c}*(${num(k8(K.c3))} + ${num(k8(K.c4))}*${c}))) + ${s}*(${num(k8(K.s1))} + ${num(k8(K.s3))}*${s}*${s} + ${c}*(${num(k8(K.sc))} + ${num(k8(K.sc3))}*${c}*${c})))`;
  const rcE = (sum) => `(2/sqrt(1 + pow(50/max(.002,${sum}),7)))`;
  const slE = (q) => `(1 + .015*${q}*${q}/sqrt(20 + ${q}*${q}))`;
  const C275 = num(k8(Math.cos(275 * DEG))), S275 = num(k8(Math.sin(275 * DEG)));
  const linN = (row, v) => `(${row.map((k, i) => `${num(k8(k))}*${v[i]}`).join(' + ').replace(/\+ -/g, '- ')})`;

  const a1 = mac('a1', `${C1}*cos(${H1}*1deg)`);
  const b1 = mac('b1', `${C1}*sin(${H1}*1deg)`);
  const g0 = reg('g0', `1 + .25*(2 - ${rcE(`2*${C1}`)})`);
  const ap0 = mac('ap0', `${g0}*${a1} + ${MAG_FLOOR}`);
  const cp0 = reg('cp', `max(${MAG_FLOOR},hypot(${ap0},${b1}))`);
  const c0 = reg('c', `${ap0}/${cp0}`);
  const s0 = reg('s', `${b1}/${cp0}`);
  const sc0 = mac('sc0', `1 + .045*${cp0}`);
  const sh0 = mac('sh0', `1 + .015*${cp0}*${poly(T_K, c0, s0)}`);
  const cd0 = `(${C275}*${c0} + ${S275}*${s0})`;
  const u0 = mac('u0', `clamp(0,(1 - ${cd0})/max(${MAG_FLOOR},1 + ${cd0}),1)`);
  const rm0 = reg('rm', `sin(${num(k8(60 * DEG))}*exp(-1*${num(RHO_K)}*${u0}/(1 + .66*${u0})))*${rcE(`2*${cp0}`)}`);
  const dp0 = mac('dp', `1 + .12*${rm0}`);
  const qcc = mac('qc', `${dp0}/(${sc0}*${sc0})`);
  const qhh = mac('qh', `${dp0}/(${sh0}*${sh0})`);
  const qch = mac('qx', `-.5*${dp0}*${rm0}/(${sc0}*${sh0})`);
  const wl = mac('wl', `${dp0}/(${slE(`(${L1} - 50)`)}*${slE(`(${L1} - 50)`)})`);
  const aa = reg('aa', `${g0}*${g0}*(${qcc}*${c0}*${c0} - 2*${qch}*${c0}*${s0} + ${qhh}*${s0}*${s0})`);
  const ab = reg('ab', `${g0}*(${qcc}*${c0}*${s0} + ${qch}*(${c0}*${c0} - ${s0}*${s0}) - ${qhh}*${s0}*${c0})`);
  const bb = reg('bb', `${qcc}*${s0}*${s0} + 2*${qch}*${c0}*${s0} + ${qhh}*${c0}*${c0}`);
  const det = mac('dt', `${aa}*${bb} - ${ab}*${ab}`);
  const lam = reg('il', `${num(k8(METRIC_UNIT / (116 * 116)))}/${wl}`);
  const ia = reg('ia', `${bb}/(25*${det})`);
  const ix = reg('ix', `${ab}/(10*${det})`);
  const ib = reg('ib', `${aa}/(4*${det})`);
  const kGG = mac('kgg', `1/${lam} + 25*${aa} - 20*${ab} + 4*${bb}`);
  const kRG = mac('krg', `-50*${aa} + 20*${ab}`);
  const kGB = mac('kgb', `20*${ab} - 8*${bb}`);

  const fy0 = mac('fy0', `(${L1} + 16)/116`);
  const f0xyz = [mac('fx0', `${fy0} + ${a1}/500`), fy0, mac('fz0', `${fy0} - ${b1}/200`)];
  const invF = (fv) => `(pow(max(${fv},${num(k8(F_KNEE))}),3) + ${num(k8(116 / KAPPA))}*min(${fv} - ${num(k8(F_KNEE))},0))`;
  const xyz0 = f0xyz.map((fv, i) => mac(`xy0_${i}`, invF(fv)));
  let X = [0, 1, 2].map((i) => reg(`x0_${i}`, `clamp(0,${linN(N[i], xyz0)},1)`));

  for (let k = 0; k < steps; k++) {
    const F = [0, 1, 2].map((m) => {
      const t = linN(M[m], X);
      return reg(`f${k}_${m}`, `pow(max(${t},${num(k8(EPS))}),1/3) + ${num(k8(KAPPA / 116))}*min(${t} - ${num(k8(EPS))},0)`);
    });
    const fr = [0, 1, 2].map((i) => mac(`fr${k}_${i}`, `max(0,sign(${X[i]}*(1 - ${X[i]})))`));
    const hd = [0, 1, 2].map((i) => `(1 - ${fr[i]})`);
    const s2 = [0, 1, 2].map((m) => mac(`s${k}_${m}`, `max(${F[m]}*${F[m]},${num(k8(F_KNEE * F_KNEE))})`));

    const qL = mac(`ql${k}`, `58*${F[1]} - 58 + .5*${L1}`);
    const dL = mac(`dl${k}`, `116*${F[1]} - 16 - ${L1}`);
    const sl = mac(`sl${k}`, slE(qL));
    const gL = mac(`gl${k}`, `(${dL}/(${sl}*${sl}))*(1 - ${dL}*.0075*${qL}*(40 + ${qL}*${qL})/(${sl}*(20 + ${qL}*${qL})*sqrt(20 + ${qL}*${qL})))`);

    const a2p = mac(`a2${k}`, `500*${g0}*(${F[0]} - ${F[1]})`);
    const b2p = mac(`b2${k}`, `200*(${F[1]} - ${F[2]})`);
    const C2p = reg(`c2${k}`, `max(${MAG_FLOOR},hypot(${a2p},${b2p}))`);
    const c2 = mac(`cc2_${k}`, `${a2p}/${C2p}`);
    const s2h = mac(`ss2_${k}`, `${b2p}/${C2p}`);
    const mhx = mac(`mhx${k}`, `${c0} + ${c2}`);
    const mhy = mac(`mhy${k}`, `${s0} + ${s2h}`);
    const mhr = mac(`mhr${k}`, `max(${MAG_FLOOR},hypot(${mhx},${mhy}))`);
    const cm = reg(`cm${k}`, `${mhx}/${mhr}`);
    const sm = reg(`sm${k}`, `${mhy}/${mhr}`);
    const cd = `(${C275}*${cm} + ${S275}*${sm})`;
    const sd = `(${C275}*${sm} - ${S275}*${cm})`;
    const uR = mac(`ur${k}`, `clamp(0,(1 - ${cd})/max(${MAG_FLOOR},1 + ${cd}),1)`);
    const ez = reg(`ez${k}`, `exp(-1*${num(RHO_K)}*${uR}/(1 + .66*${uR}))`);
    const sum = mac(`sum${k}`, `${cp0} + ${C2p}`);
    const scP = mac(`scp${k}`, `1 + ${scK}*${sum}`);
    const tv = reg(`tv${k}`, poly(T_K, cm, sm));
    const shP = mac(`shp${k}`, `1 + .0075*${sum}*${tv}`);
    const pv = mac(`pv${k}`, `(${C2p} - ${cp0})/${scP}`);
    const sinH = mac(`snh${k}`, `${c0}*${sm} - ${s0}*${cm}`);
    const cosH = mac(`csh${k}`, `${c0}*${cm} + ${s0}*${sm}`);
    const rtC12 = mac(`rtc${k}`, `sqrt(${cp0}*${C2p})`);
    const qv = reg(`qv${k}`, `2*${rtC12}*${sinH}/${shP}`);
    const rcP = reg(`rcp${k}`, rcE(sum));
    const phiW = `(${num(k8(60 * DEG))}*${ez})`;
    const sinPhi = mac(`sph${k}`, `sin(${phiW})`);
    const dp_dC2 = mac(`dp2_${k}`, `(1 - ${scK}*${pv})/${scP}`);
    const kC = mac(`kc${k}`, `.5/${C2p} - .0075*${tv}/${shP}`);
    const dq_dth2 = mac(`dq${k}`, `(${rtC12}*${cosH} - .00375*${sum}*${poly(TP_K, cm, sm)}*${qv})/${shP}`);
    const gC2 = reg(`gc2_${k}`, `${pv}*${dp_dC2} + ${qv}*(${qv}*${kC} - .5*${rcP}*${sinPhi}*(${dp_dC2} + ${pv}*(${kC} + 3.5/(${sum}*(1 + pow(${sum}/50,7))))))`);
    const dz2 = `(${num(k8(360 / (25 * Math.PI)))}*sign(${sd})*sqrt(max(0,-1*log(max(${MAG_FLOOR},${ez})))))`;
    const gthOverC = reg(`gth${k}`, `((${qv} - .5*${rcP}*${pv}*${sinPhi})*${dq_dth2} + .25*${rcP}*${pv}*${qv}*cos(${phiW})*${phiW}*${dz2})/${C2p}`);
    const gA = mac(`ga${k}`, `${g0}*(${gC2}*${c2} - ${gthOverC}*${s2h})`);
    const gB = mac(`gb${k}`, `${gC2}*${s2h} + ${gthOverC}*${c2}`);

    const dL0 = `(${gL}*${num(k8(58 / METRIC_UNIT))}*${lam})`;
    const D = [
      reg(`d${k}_0`, `${dL0} + .025*(${ia}*${gA} - .4*${ix}*${gB})`),
      reg(`d${k}_1`, dL0),
      reg(`d${k}_2`, `${dL0} - .01*(-2.5*${ix}*${gA} + ${ib}*${gB})`),
    ];
    const s2D = [0, 1, 2].map((m) => mac(`sd${k}_${m}`, `${s2[m]}*${D[m]}`));
    const dxFree = [0, 1, 2].map((i) => reg(`dx${k}_${i}`, `${num(k8(-6 * relax))}*${linN(N[i], s2D)}`));
    const hd0 = mac(`hd0_${k}`, `5*(${aa}*5*(${D[0]} - ${D[1]}) + ${ab}*2*(${D[1]} - ${D[2]}))`);
    const hd2 = mac(`hd2_${k}`, `-2*(${ab}*5*(${D[0]} - ${D[1]}) + ${bb}*2*(${D[1]} - ${D[2]}))`);
    const hd1 = mac(`hd1_${k}`, `${D[1]}/${lam} - (${hd0} + ${hd2})`);
    const hds = [hd0, hd1, hd2].map((h, m) => mac(`hs${k}_${m}`, `${h}/${s2[m]}`));
    const gVec = [0, 1, 2].map((i) => mac(`gv${k}_${i}`, `${num(k8(6 * relax))}*${linN([0, 1, 2].map((m) => M[m][i]), hds)}`));

    const minvQuad = (a, b) => {
      const terms = [];
      for (let n = 0; n < 3; n++) for (let m = n; m < 3; m++) {
        const kLam = n === m ? N[a][n] * N[b][n] : N[a][n] * N[b][m] + N[a][m] * N[b][n];
        const extra = n === 0 && m === 0 ? ia : n === 0 && m === 2 ? ix : n === 2 && m === 2 ? ib : null;
        const cff = extra ? `${num(k8(kLam))}*(${lam} + ${extra})` : `${num(k8(kLam))}*${lam}`;
        terms.push(`${cff}*${s2[n]}*${s2[m]}`);
      }
      return `(${terms.join(' + ').replace(/\+ -/g, '- ')})`;
    };
    const sig = [0, 1, 2].map((wi) => reg(`sg${k}_${wi}`, minvQuad(wi, wi)));
    const m01 = reg(`m01_${k}`, minvQuad(0, 1));
    const m02 = reg(`m02_${k}`, minvQuad(0, 2));
    const m12 = reg(`m12_${k}`, minvQuad(1, 2));
    const mPair = (a, b) => (a === 0 && b === 1) || (a === 1 && b === 0) ? m01 : (a === 0 && b === 2) || (a === 2 && b === 0) ? m02 : m12;
    const singleDen = (i) => `(${num(k8(25 * M[0][i] * M[0][i]))}*${aa}/(${s2[0]}*${s2[0]}) + ${num(k8(M[1][i] * M[1][i]))}*${kGG}/(${s2[1]}*${s2[1]}) + ${num(k8(4 * M[2][i] * M[2][i]))}*${bb}/(${s2[2]}*${s2[2]}) + ${num(k8(M[0][i] * M[1][i]))}*${kRG}/(${s2[0]}*${s2[1]}) + ${num(k8(-20 * M[0][i] * M[2][i]))}*${ab}/(${s2[0]}*${s2[2]}) + ${num(k8(M[1][i] * M[2][i]))}*${kGB}/(${s2[1]}*${s2[2]}))`;

    X = [0, 1, 2].map((i) => {
      const [j, l] = [0, 1, 2].filter((q) => q !== i);
      const HH = `(${hd[j]}*${hd[l]})`, FH = `(${fr[j]}*${hd[l]})`, HF = `(${hd[j]}*${fr[l]})`;
      const op = `(${FH}*${dxFree[l]} + ${HF}*${dxFree[j]} + ${HH}*${gVec[i]})`;
      const sc = `(-1*(${FH}*${mPair(i, l)}/${sig[l]} + ${HF}*${mPair(i, j)}/${sig[j]} + ${HH}/${singleDen(i)}))`;
      const expr = `clamp(0,${X[i]} + (1 - ${HH})*${dxFree[i]} + ${sc}*${op},1)`;
      return k < steps - 1 ? reg(`x${k + 1}_${i}`, expr) : mac(`x${k + 1}_${i}`, expr);
    });
  }
  const outVec = dest === 'srgb' ? X : [0, 1, 2].map((i) => `calc(${linN(S.OUT[i], X)})`);
  const outExpr = `color(srgb-linear ${outVec.join(' ')})`;
  const head = standalone ? [`@property ${output} { syntax: '<color>'; inherits: true; initial-value: transparent; }`] : [];
  const css = `${[...head, ...props].join('\n')}\n${cls} {\n  ${decls.join('\n  ')}\n  ${output}: ${outExpr};\n}`;
  return { css, cls, prefix, dest, steps, relax, inputs, output, space: S, mode: 'number', stats: sheetStats(css, output) };
}

export function compileCiede2000Collapse({
  cls = '.ciede2000-collapse', prefix = '--gamut--cc-', sharedPrefix = null, emitShared = true, shareStepKernel = false, dest = 'srgb', steps = DEFAULTS.steps, quadSteps = 0, relax = DEFAULTS.relax, dampK = 0.12, warmScale = 0.25, warmSnScale = 1, h = DEFAULTS.h,
  standalone = true, inline = false, output = '--gamut-out', broken = false, barrierD = true, barrierS = false, barrierDx = false, barrierRm = false, barrierF = true, barrierF0 = barrierF, barrierG0 = true, barrierNums = null, warmStart = false, unregLocals = false, workSpace = 'srgb-linear', mode = 'color',
  inputs = { l: { prop: '--gamut-c2k-l', initial: 55 }, c: { prop: '--gamut-c2k-c', initial: 110 }, h: { prop: '--gamut-c2k-h', initial: 40 } },
} = {}) {
  if (mode === 'number') return compileCiede2000Number({ cls, prefix, dest, steps, relax, standalone, output, broken, inputs });
  const prog = buildProgram({ dest, steps, quadSteps, relax, dampK, warmScale, warmSnScale, h, broken, barrierD, barrierS, barrierDx, barrierRm, barrierF, barrierF0, barrierG0, barrierNums, warmStart, unregLocals, workSpace });
  const useKernel = Boolean(shareStepKernel && sharedPrefix && !emitShared);
  const ref = (n) => `${sharedPrefix && (SHARED_MACROS.has(n) || SHARED_SLOT_MACROS.has(n) || (useKernel && SHARED_KERNEL_SLOTS.has(n))) ? sharedPrefix : prefix}${n}`;
  // a stage's channels live under their own stem: a stage and a register may share a name
  const stageRef = (n) => (sharedPrefix && (SHARED_STAGES.has(n) || (useKernel && SHARED_KERNEL_STAGES.has(n))) ? `${sharedPrefix}${n}` : `${prefix}t-${n}`);
  const tree = makeTree({ ref, stageRef, inputs, inline, macros: prog.macros, stages: prog.stages, workSpace: prog.workSpace });
  const activeRegs = prog.regs.filter(([n]) => !(useKernel && n === `x${prog.steps}`));
  const props = [
    ...prog.nums.map(([n]) => `@property ${ref(n)} { syntax: '<number>'; inherits: false; initial-value: 0; }`),
    ...activeRegs.map(([n]) => `@property ${ref(n)} { syntax: '<color>'; inherits: false; initial-value: transparent; }`),
  ];
  const skipShared = Boolean(sharedPrefix) && !emitShared;
  const ownColorSteps = useKernel ? prog.colorSteps.filter(([n]) => !SHARED_KERNEL_SKIP.has(n)) : prog.colorSteps;
  const decls = [
    ...prog.nums.map(([n, e]) => `${ref(n)}: calc(${tree.emit(e)});`),
    ...[...prog.macros].filter(([n]) => !(skipShared && SHARED_MACROS.has(n))).map(([n, e]) => `${ref(n)}: ${tree.chan(e)};`),
    ...(inline ? [] : [...prog.stages].filter(([n, st]) => !st.once && !(skipShared && SHARED_STAGES.has(n))).map(([n, st]) => `${stageRef(n)}: ${tree.body(st)};`)),
    ...ownColorSteps.map(([n, c]) => `${ref(n)}: ${tree.emitColor(c)};`),
    `${output}: ${tree.emitColor(prog.out)};`,
  ];
  const set = decls.map((d) => d.slice(0, d.indexOf(':')));
  const twice = set.filter((n, i) => set.indexOf(n) !== i);
  if (twice.length) throw new Error(`ciede2000-collapse: ${twice.join(', ')} set twice`);
  const head = standalone ? [`@property ${output} { syntax: '<color>'; inherits: true; initial-value: transparent; }`] : [];
  const css = `${[...head, ...props].join('\n')}\n${cls} {\n  ${decls.join('\n  ')}\n}`;
  const evaluate = (lch, { f32 = false, registerRound = null, numberRound = null, watch = null } = {}) => {
    const r = f32 ? Math.fround : (v) => v;
    const $ = { inputs: { l: lch[0], c: lch[1], h: lch[2] }, nums: {}, regs: {}, watch };
    for (const [n, e] of prog.nums) { const v = tree.evalE(e, { $ }, r); $.nums[n] = numberRound ? numberRound(v) : v; }
    for (const [n, c, isReg] of prog.colorSteps) {
      let v = tree.evalColor(c, $, r);
      if (isReg && registerRound) v = v.map(registerRound);
      $.regs[n] = v;
    }
    return $.regs[`x${prog.steps}`].slice(0, 3).map(cl);
  };
  const numSteps = prog.nums.map(([n, e]) => ({ name: ref(n), expr: `calc(${tree.emit(e)})` }));
  const macroSteps = [...prog.macros].filter(([n]) => !(skipShared && SHARED_MACROS.has(n))).map(([n, e]) => ({ name: ref(n), expr: tree.chan(e) }));
  const stageSteps = inline ? [] : [...prog.stages].filter(([n, st]) => !st.once && !(skipShared && SHARED_STAGES.has(n))).map(([n, st]) => ({ name: stageRef(n), expr: tree.body(st) }));
  const unregColorSteps = prog.unregColors.map(([n, c]) => ({ name: ref(n), expr: tree.emitColor(c) }));
  const regSteps = activeRegs.map(([n, c]) => ({ name: ref(n), expr: tree.emitColor(c) }));
  const allColorSteps = ownColorSteps.map(([n, c]) => ({ name: ref(n), expr: tree.emitColor(c) }));
  const outExpr = tree.emitColor(prog.out);
  return {
    css, cls, prefix, dest, steps: prog.steps, relax, h, inputs, output, space: prog.S,
    registers: [...prog.nums.map(([n]) => ref(n)), ...activeRegs.map(([n]) => ref(n))],
    ir: { numSteps, macroSteps, stageSteps, unregColorSteps, regSteps, allColorSteps, outExpr },
    stats: sheetStats(css, output),
    evaluate,
  };
}
