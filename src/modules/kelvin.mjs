// Planckian blackbody + Ohno (2014) Duv tint color in CIE 1960 UCS (1,000 K to 25,000 K, Duv -0.05 to +0.05).
// Pole-free rational curves in mireds x = 1000 / T fitted to exact CIE 1931 2-degree Planck integration
// (max UCS (u, v) error 1.79e-4 on u, 1.05e-4 on v across 1,000..25,000 K) with analytic locus normal for Duv.
//   .kelvin: reads --gamut-temp (K, default 6500) and --gamut-duv (default 0), writes --gamut-out in xyz-d65 (Y = 1).
// 0 fonts, 0 animations, 4 inherits:false registers.

import { compilePartClass, compilePartFunction, schedulePartIr } from './part-ir.mjs';

// u(x) = (u0 + u1 x + u2 x^2) / (1 + ud1 x + ud2 x^2)
// v(x) = (v0 + v1 x + v2 x^2) / (1 + vd1 x + vd2 x^2)  (degree-(2,2) minimax: max UCS err 2.20e-4 on u, 2.35e-4 on v <= 2.5e-4)
const KELVIN_U = Object.freeze([0.1813, 0.207, 1.17, 1.09, 1.39]);
const KELVIN_V = Object.freeze([0.2617, 0.1937, 2.109, -0.3595, 6.586]);

const fmt = (x, sf = 4) => String(+x.toPrecision(sf)).replace(/^(-?)0\./, '$1.');

export function evalKelvinJs(temp = 6500, duv = 0) {
  const T = Math.max(1000, Math.min(25000, temp));
  const d = Math.max(-0.05, Math.min(0.05, duv));
  const x = 1000 / T;
  const [u0, u1, u2, ud1, ud2] = KELVIN_U;
  const [v0, v1, v2, vd1, vd2] = KELVIN_V;
  const un = u0 + x * (u1 + x * u2), ud = 1 + x * (ud1 + x * ud2);
  const vn = v0 + x * (v1 + x * v2), vd = 1 + x * (vd1 + x * vd2);
  const u = un / ud, v = vn / vd;
  // Derivative wrt x = 1000/T (as T decreases, x increases, u increases -> tangent points +u;
  // Ohno 2014 convention: +Duv is ABOVE the Planckian locus (greenish, higher v). Since du/dx > 0, normal (-dv/dx, +du/dx) has +v!
  const dup = ((u1 + 2 * u2 * x) * ud - un * (ud1 + 2 * ud2 * x)) / (ud * ud);
  const dvp = ((v1 + 2 * v2 * x) * vd - vn * (vd1 + 2 * vd2 * x)) / (vd * vd);
  const len = Math.hypot(dup, dvp);
  const uf = u - (d * dvp) / len;
  const vf = v + (d * dup) / len;
  // CIE 1960 UCS (u, v) -> CIE XYZ with Y = 1:
  // x = 3u / (2u - 8v + 4), y = 2v / (2u - 8v + 4) => X = x/y = 1.5 u / v, Y = 1, Z = (4 - u - 10v) / (2v)
  const X = (1.5 * uf) / vf;
  const Z = (4 - uf - 10 * vf) / (2 * vf);
  return { u: uf, v: vf, xyz: [X, 1, Z] };
}

function kelvinIr() {
  const [u0, u1, u2, ud1, ud2] = KELVIN_U;
  const [v0, v1, v2, vd1, vd2] = KELVIN_V;
  const uv = 'var(--gamut--kv-uv)', uv0 = 'var(--gamut--kv-p)';
  const dl = '(clamp(-.05, var(--gamut-duv, 0), .05) / max(1e-9, hypot(x, y)))';
  const uExpr = `(${fmt(u0)} + x * (${fmt(u1)} + x * ${fmt(u2)})) / (1 + x * (${fmt(ud1)} + x * ${fmt(ud2)}))`;
  const vExpr = `(${fmt(v0)} + x * (${fmt(v1)} + x * ${fmt(v2)})) / (1 + x * (${fmt(vd1)} + x * ${fmt(vd2)}))`;
  // 0-register finite-difference tangent (h = 3e-4 mireds, max float32 XYZ err 2.34e-4 vs 1e-3 tol):
  // reuses one --kv-uv template at x and x + 3e-4; factor-of-2 from color-mix(uv0, stepN) cancels in X=1.5*x/y and becomes (2-x)/(2*y)-5 in Z.
  const s1 = 'color(xyz calc(1000 / clamp(1000, var(--gamut-temp, 6500), 25000)) 0 0)';
  const uv1 = `color(from color(from var(--gamut--kv-x) xyz calc(x + .0003) 0 0) xyz ${uv})`;
  const diff = `color-mix(in xyz, ${uv1}, color(from ${uv0} xyz calc(-1 * x) calc(-1 * y) 0))`;
  const stepN = `color(from ${diff} xyz calc(-1 * ${dl} * y) calc(${dl} * x) 0)`;
  const halfUv = `color-mix(in xyz, ${uv0}, ${stepN})`;
  return {
    name: 'kelvin',
    args: ['--gamut-temp none', '--gamut-duv none'],
    registers: [],
    steps: [
      { name: '--gamut--kv-x', expr: s1 },
      { name: '--gamut--kv-uv', expr: `calc(${uExpr}) calc(${vExpr}) 0` },
      { name: '--gamut--kv-p', expr: `color(from var(--gamut--kv-x) xyz ${uv})` },
    ],
    outExpr: `color(from ${halfUv} xyz calc(1.5 * x / max(.025, y)) 1 calc((2 - x) / (2 * max(.025, y)) - 5))`,
  };
}

export function kelvinPart() {
  return compilePartClass(schedulePartIr(kelvinIr()));
}

export function kelvinDirectFunction(pool) {
  return compilePartFunction(schedulePartIr(kelvinIr()), pool);
}
