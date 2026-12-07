// Weighted real rational Remez exchange. Trefethen, Approximation Theory and
// Approximation Practice (2013), https://people.maths.ox.ac.uk/trefethen/ATAP/.
// The barycentric AAA seed follows
// Nakatsukasa, Sète & Trefethen (2018), https://doi.org/10.1137/16M1106122.
import { svdTruncated } from '../vendor/v13-tensor.mjs';
import { ST2084_PQ, pqEotfExact, pqOetfExact } from './color-constants.mjs';
import { compileCurrentColorPipeline } from './currentcolor-pipe.mjs';
import { allocate4, stageColor } from './ir.mjs';

const identity = x => x;
const F = Math.fround;
const clamp01 = x => Math.max(0, Math.min(1, x));
const cheb = (i, n) => Math.sin(Math.PI * i / (2 * n)) ** 2;

// The map and its inverse both work on a unit interval. A log warp is
// log1p(k*x)/log1p(k), so black is in the domain. Roots precede the logarithm.
function coordinates(spec = 'identity') {
  if (typeof spec === 'string') {
    const depths = { identity: 0, sqrt: 1, 'fourth-root': 2, 'eighth-root': 3, log: 0 };
    if (!Object.hasOwn(depths, spec)) throw new RangeError('Unknown rational warp: ' + spec);
    spec = { roots: depths[spec], logScale: spec === 'log' ? 255 : 0 };
  }
  const { roots = 0, logScale = 0 } = spec;
  if (!Number.isSafeInteger(roots) || roots < 0 || roots > 8 || !Number.isFinite(logScale) || logScale < 0) {
    throw new RangeError('Invalid root depth or logarithmic scale');
  }
  const log = Math.log1p(logScale);
  return {
    roots, logScale,
    forward(x) {
      for (let j = 0; j < roots; j++) x = Math.sqrt(x);
      return logScale ? Math.log1p(logScale * x) / log : x;
    },
    inverse(t) {
      let x = logScale ? Math.expm1(t * log) / logScale : t;
      for (let j = 0; j < roots; j++) x *= x;
      return clamp01(x);
    },
  };
}

function bernstein(n, t) {
  const b = [1];
  for (let i = 1; i <= n; i++) {
    b[i] = t * b[i - 1];
    for (let k = i - 1; k > 0; k--) b[k] = (1 - t) * b[k] + t * b[k - 1];
    b[0] *= 1 - t;
  }
  return b;
}
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

// Column equilibration and pivoted elimination on the small exchange system.
function solve(rows, rhs) {
  const n = rhs.length;
  const scale = rhs.map((_, j) => Math.max(...rows.map(row => Math.abs(row[j]))));
  if (scale.some(x => !x || !Number.isFinite(x))) return null;
  const a = rows.map((row, i) => [...row.map((x, j) => x / scale[j]), rhs[i]]);
  for (let j = 0; j < n; j++) {
    let k = j;
    for (let i = j + 1; i < n; i++) if (Math.abs(a[i][j]) > Math.abs(a[k][j])) k = i;
    if (Math.abs(a[k][j]) < 4 * Number.EPSILON) return null;
    [a[k], a[j]] = [a[j], a[k]];
    for (let i = j + 1; i < n; i++) {
      const factor = a[i][j] / a[j][j];
      for (let c = j + 1; c <= n; c++) a[i][c] -= factor * a[j][c];
    }
  }
  const x = Array(n);
  for (let j = n - 1; j >= 0; j--) {
    let v = a[j][n];
    for (let c = j + 1; c < n; c++) v -= a[j][c] * x[c];
    x[j] = v / a[j][j];
  }
  return x.map((v, i) => v / scale[i]);
}

function powerBasis(b) {
  const d = [...b], coeff = [];
  let choose = 1;
  for (let k = 0; k < b.length; k++) {
    coeff.push(choose * d[0]);
    for (let j = 1; j < b.length - k; j++) d[j - 1] = d[j] - d[j - 1];
    choose *= (b.length - 1 - k) / (k + 1);
  }
  return coeff;
}
function horner(c, t, round = identity) {
  let y = round(c.at(-1));
  for (let i = c.length - 2; i >= 0; i--) y = round(round(y * t) + round(c[i]));
  return y;
}

// Bernstein coefficients bound a polynomial over the entire closed interval.
// Subdivide ambiguous hulls. A zero, a near-zero or an inconclusive bound
// rejects the denominator. No assumption about roots between samples.
function positiveBound(b, guard, depth = 0) {
  if (!b.every(Number.isFinite) || !Number.isFinite(guard)) return 0;
  const lo = Math.min(...b);
  if (lo > guard) return lo;
  if (b[0] <= guard || b.at(-1) <= guard || depth === 30) return 0;
  let row = [...b];
  const left = [row[0]], right = [row.at(-1)];
  while (row.length > 1) {
    row = row.slice(1).map((x, i) => (x + row[i]) / 2);
    left.push(row[0]); right.unshift(row.at(-1));
  }
  const leftBound = positiveBound(left, guard, depth + 1);
  return leftBound && Math.min(leftBound, positiveBound(right, guard, depth + 1));
}
function powerToBernstein(c) {
  const n = c.length - 1;
  return c.map((_, j) => {
    let b = c[0], factor = 1;
    for (let k = 1; k <= j; k++) {
      factor *= (j - k + 1) / (n - k + 1);
      b += factor * c[k];
    }
    return b;
  });
}

// Greedy support selection and the smallest right singular vector of the
// weighted Loewner matrix (AAA §2). Convert directly to Bernstein form so
// exchange can start from a pole-checked denominator even near an endpoint.
function aaaSeed(sample, degree) {
  const t = Array.from({ length: Math.max(97, 4 * degree + 3) }, (_, i) => i);
  const xs = t.map(i => cheb(i, t.length - 1)), data = xs.map(sample);
  const mean = data.reduce((s, p) => s + p.y, 0) / xs.length;
  let errors = data.map(p => p.w * (p.y - mean)), weights;
  const support = [];
  for (let k = 0; k <= degree; k++) {
    let select = -1;
    for (const i of t) if (!support.includes(i) && (select < 0 || Math.abs(errors[i]) > Math.abs(errors[select]))) select = i;
    support.push(select);
    const others = t.filter(i => !support.includes(i));
    const rows = others.map(i => support.map(j => data[i].w * (data[i].y - data[j].y) / (xs[i] - xs[j])));
    weights = svdTruncated(rows).V.map(row => row.at(-1));
    errors = Array(xs.length).fill(0);
    for (const i of others) {
      const c = support.map((j, s) => weights[s] / (xs[i] - xs[j]));
      const y = c.reduce((a, v, s) => a + v * data[support[s]].y, 0) / c.reduce((a, b) => a + b, 0);
      errors[i] = data[i].w * (data[i].y - y);
    }
  }
  const q = Array(degree + 1).fill(0), p = [...q];
  support.forEach((j, s) => {
    let b = [1];
    for (const k of support) if (k !== j) {
      const n = b.length, a = xs[k];
      b = Array.from({ length: n + 1 }, (_, i) =>
        (1 - a) * i / n * (b[i - 1] ?? 0) - a * (1 - i / n) * (b[i] ?? 0));
    }
    b.forEach((v, i) => { q[i] += weights[s] * v; p[i] += weights[s] * v * data[j].y; });
  });
  if (!q[0] || !p.every(Number.isFinite) || !q.every(Number.isFinite)) return null;
  return { p: p.map(x => x / q[0]), q: q.map(x => x / q[0]) };
}

function exchange(pdeg, qdeg, ref, sample, initialQ) {
  let q = initialQ, e = 0;
  const points = ref.map((t, i) => {
    const { y, w } = sample(t);
    return { a: bernstein(pdeg, t), b: bernstein(qdeg, t), y, sign: (i % 2 ? -1 : 1) / w };
  });
  for (let step = 0; step < 25; step++) {
    const rows = [], rhs = [];
    for (const { a, b, y, sign } of points) {
      const h = y + sign * e;
      rows.push([...a, ...b.slice(1).map(x => -h * x), -sign * dot(b, q)]);
      rhs.push(h * b[0]);
    }
    const x = solve(rows, rhs);
    if (!x) return null;
    const de = x.at(-1);
    q = [1, ...x.slice(pdeg + 1, -1)];
    e += de;
    if (Math.abs(de) <= 2e-14 * (1 + Math.abs(e))) return { p: x.slice(0, pdeg + 1), q };
  }
  return null;
}

function extrema(grid, errors, errorAt, count) {
  const peaks = [];
  function add(t, e) {
    const prev = peaks.at(-1);
    if (!prev || Math.sign(prev.e) !== Math.sign(e)) peaks.push({ t, e });
    else if (Math.abs(e) > Math.abs(prev.e)) peaks[peaks.length - 1] = { t, e };
  }
  add(grid[0], errors[0]);
  for (let i = 1; i + 1 < grid.length; i++) {
    const e = errors[i];
    if (!e || Math.abs(e) < Math.abs(errors[i - 1]) || Math.abs(e) <= Math.abs(errors[i + 1])) continue;
    let l = grid[i - 1], h = grid[i + 1];
    const sign = Math.sign(e);
    for (let j = 0; j < 27; j++) {
      const a = (2 * l + h) / 3, b = (l + 2 * h) / 3;
      if (sign * errorAt(a) < sign * errorAt(b)) l = a; else h = b;
    }
    const t = (l + h) / 2;
    add(t, errorAt(t));
  }
  add(grid.at(-1), errors.at(-1));
  while (peaks.length > count) {
    if ((peaks.length - count) % 2) {
      peaks.splice(Math.abs(peaks[0].e) < Math.abs(peaks.at(-1).e) ? 0 : peaks.length - 1, 1);
    } else {
      let k = 0;
      const cost = i => Math.max(Math.abs(peaks[i].e), Math.abs(peaks[i + 1].e));
      for (let i = 1; i + 1 < peaks.length; i++) if (cost(i) < cost(k)) k = i;
      peaks.splice(k, 2);
    }
  }
  return peaks;
}

// Prefer the Horner direction with the safer cancellation bound on both
// polynomials. The common power-of-two scale leaves P/Q invariant and keeps
// coefficient literals clear of the six-decimal serialization floor.
function representation(p, q) {
  let best;
  for (const reverse of [false, true]) {
    const coeff = a => powerBasis(reverse ? a.slice().reverse() : a);
    let numerator = coeff(p), denominator = coeff(q);
    const largest = Math.max(...[...numerator, ...denominator].map(Math.abs));
    const scale = 2 ** (23 - Math.floor(Math.log2(largest)));
    const wire = a => a.map(x => Number((x * scale).toPrecision(10)));
    numerator = wire(numerator); denominator = wire(denominator);
    const absQ = denominator.map(Math.abs), absP = numerator.map(Math.abs);
    // Include coefficient parsing and each multiply/add in the float32 bound.
    const roundedQ = denominator.map(F);
    const qsum = absQ.reduce((a, b) => a + b, 0);
    const guard = (2 * q.length + 4) * 2 ** -24 * qsum;
    const minQ = positiveBound(powerToBernstein(roundedQ), guard);
    if (!minQ) continue;
    let condition = 0;
    for (let j = 0; j <= 32; j++) {
      const t = j / 32, den = horner(denominator, t);
      condition = Math.max(condition, (horner(absP, t) + Math.abs(horner(numerator, t) / den) * horner(absQ, t)) / den);
    }
    if (!best || condition < best.condition) best = { numerator, denominator, reverse, minDenominator: minQ - guard, condition };
  }
  return best;
}

// Minimize max |weight(x) * (P(t)/Q(t) - fn(x))| on the closed interval.
// t is the warped unit coordinate (1-t for reverse Horner). Coefficients are
// constant-first. minDenominator bounds the emitted denominator after float32
// rounding. fitError and alternants describe the exchange before CSS rounding.
// converged distinguishes equioscillation / an exact fit from the best
// pole-free iterate when the target or the requested degree defeats exchange.
export function fitMinimaxRational(fn, domain, { numDeg = 4, denDeg = 4, weight = () => 1, warp = 'identity' } = {}) {
  if (typeof fn !== 'function' || typeof weight !== 'function' || !Array.isArray(domain) || domain.length !== 2 ||
      !domain.every(Number.isFinite) || !(domain[0] < domain[1]) || ![numDeg, denDeg].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new RangeError('Expected a finite increasing interval, nonnegative degrees and function-valued target and weight');
  }
  const [a, b] = domain, map = coordinates(warp);
  if (!Number.isFinite(b - a)) throw new RangeError('Interval width exceeds numeric range');
  const sample = t => {
    const x = t === 1 ? b : a + (b - a) * map.inverse(t);
    const y = fn(x), w = weight(x);
    if (!Number.isFinite(y) || !(w > 0 && Number.isFinite(w))) throw new RangeError('Nonfinite target or nonpositive weight at ' + x);
    return { y, w };
  };
  const size = Math.max(512, 32 * (numDeg + denDeg + 2));
  const grid = Array.from({ length: size + 1 }, (_, j) => cheb(j, size));
  const samples = grid.map(sample);
  const tol = 8e-14 * Math.max(1, ...samples.map(({ y, w }) => Math.abs(y * w)));
  let best;
  // Exact lower-degree functions make the full exchange system singular.
  // Start with the polynomial, then grow the allowed denominator degree.
  for (let d = 0; d <= denDeg; d++) {
    const count = numDeg + d + 2;
    const starts = [null];
    if (d && d === denDeg && numDeg === d) starts.unshift(aaaSeed(sample, d));
    for (const seed of starts) {
      if (best?.converged || best?.fitError <= tol) break;
      let ref = Array.from({ length: count }, (_, j) => cheb(j, count - 1));
      let q = Array(d + 1).fill(1);
      for (let iter = 0; iter < 18; iter++) {
        const fit = !iter && seed ? seed : exchange(numDeg, d, ref, sample, q);
        if (!fit || !positiveBound(fit.q, 0)) break;
        const rep = representation(fit.p, fit.q);
        if (!rep) break;
        // Use the unrounded Bernstein polynomials during exchange.
        const val = t => dot(bernstein(numDeg, t), fit.p) / dot(bernstein(d, t), fit.q);
        const residual = (t, { y, w }) => (val(t) - y) * w;
        const err = grid.map((t, i) => residual(t, samples[i]));
        const peaks = extrema(grid, err, t => residual(t, sample(t)), count);
        const maxError = Math.max(...err.map(Math.abs), ...peaks.map(p => Math.abs(p.e)));
        const equalRipple = peaks.length === count && Math.min(...peaks.map(p => Math.abs(p.e))) >= maxError * (1 - 1e-6);
        const converged = maxError <= tol || (d === denDeg && equalRipple);
        if (!best || maxError < best.fitError || converged) {
          best = { ...rep, fitError: maxError, alternants: peaks.map(p => p.t), converged };
        }
        if (maxError <= tol || peaks.length < count || equalRipple) break;
        ref = peaks.map(p => p.t); q = fit.q;
      }
    }
    if (best && best.fitError <= tol) break;
  }
  if (!best) throw new Error('No numerically pole-free rational representation');
  return { ...best, domain: [a, b], warp: { roots: map.roots, logScale: map.logScale } };
}

export function evaluateRational(fit, x, round = identity) {
  const [a, b] = fit.domain;
  let t = coordinates(fit.warp).forward(clamp01((x - a) / (b - a)));
  t = round(fit.reverse ? 1 - t : t);
  return round(horner(fit.numerator, t, round) / horner(fit.denominator, t, round));
}

const TAU = 2 * Math.PI;
const WIRE = 100_000;
// CSS Color 4 transfer curves. PQ channels span 0..10,000 cd/m² normalized
// to 0..1. CAM powers take normalized cone magnitudes; cbrt is sign-extended.

const power = exponent => x => x ** exponent;
const { peakNits } = ST2084_PQ;
const profiles = {
  'pq-eotf': { fn: x => pqEotfExact(x).Y / peakNits },
  'pq-oetf': { fn: x => pqOetfExact(x * peakNits), warp: 'fourth-root' },
  'cam16-power': { fn: power(0.42), signed: true, warp: 'sqrt' },
  'cam16-inverse': { fn: power(1 / 0.42), signed: true },
  cbrt: { fn: Math.cbrt, signed: true, warp: 'fourth-root' },
  'atan2-hue': { fn: x => Math.atan(x) / TAU, angle: true },
  'srgb-decode': { fn: x => ((x + 0.055) / 1.055) ** 2.4, toe: [0.04045, 1 / 12.92] },
  'srgb-encode': { fn: x => 1.055 * x ** (1 / 2.4) - 0.055, toe: [0.0031308, 12.92], warp: 'sqrt' },
  'rec2020-decode': { fn: power(2.4), signed: true },
  'rec2020-encode': { fn: power(1 / 2.4), signed: true, warp: 'sqrt' },
  'prophoto-decode': { fn: power(1.8), toe: [1 / 32, 1 / 16] },
  'prophoto-encode': { fn: power(1 / 1.8), toe: [1 / 512, 16] },
};
export const rationalCurveNames = Object.freeze(Object.keys(profiles));

export function fitGamutRational(name) {
  const profile = Object.hasOwn(profiles, name) && profiles[name];
  if (!profile) throw new RangeError('Unknown gamutant rational curve: ' + name);
  const lo = profile.toe?.[0] ?? 0;
  const fit = fitMinimaxRational(profile.fn, [lo, 1], { warp: profile.warp });
  return { ...fit, name, signed: Boolean(profile.signed || profile.toe), angle: Boolean(profile.angle),
    toe: profile.toe?.slice(), endpoints: [profile.fn(lo), profile.fn(1)] };
}

const fixed6 = x => Math.round(x * 1e6) / 1e6;
const wrapTurn = x => (x % 1 + 1) % 1;

// Simulate each Horner multiply/add in binary32. A WebKit store rounds a
// scaled color channel to six decimal places, then the next expression unpacks
// it. Unbounded hue vectors are reduced to an octant before this boundary.
export function simulateRational(fit, x, y = 0, mode = 'float32') {
  const round = mode === 'double' ? identity : F;
  const store = mode === 'webkit' ? z => F(fixed6(F(z))) : round;
  const coefficient = mode === 'webkit' ? z => F(fixed6(z)) : round;
  const [a, b] = fit.domain;
  const { roots, logScale } = fit.warp;
  let gain = 1, offset = 0, t;
  if (fit.angle) {
    x = round(x); y = round(y);
    const ax = Math.abs(x), ay = Math.abs(y), d = Math.max(ax, ay);
    const swap = +(ay > ax), sx = x < 0 ? -1 : 1, sy = y < 0 ? -1 : 1;
    t = round(Math.min(ax, ay) / (d || 1));
    gain = Math.sign(Math.min(ax, ay)) * sy * sx * (1 - 2 * swap);
    offset = sy * ((sx < 0 ? 0.5 : 0) + sx * swap / 4);
  } else {
    x = round(x);
    gain = fit.signed ? Math.sign(x) : 1;
    const value = fit.signed ? Math.abs(x) : x;
    t = clamp01(round(round(value - round(a)) / round(b - a)));
    for (let i = 0; i < roots; i++) t = round(Math.sqrt(t));
    if (logScale) t = round(Math.log(round(1 + round(logScale * t))) / round(Math.log1p(logScale)));
    if (fit.toe) {
      const [k, slope] = fit.toe;
      offset = round(gain * slope * Math.min(value, k));
      if (value <= k) gain = 0;
    } else if (fit.endpoints && !fit.signed) {
      gain = Math.sign(Math.max(0, x));
      offset = (1 - gain) * fit.endpoints[0];
    }
  }
  t = round(store(round(t * WIRE)) / WIRE);
  if (fit.reverse) t = round(1 - t);
  const poly = c => {
    let acc = coefficient(c.at(-1));
    for (let i = c.length - 2; i >= 0; i--) acc = round(round(acc * t) + coefficient(c[i]));
    return acc;
  };
  let r = round(poly(fit.numerator) / poly(fit.denominator));
  if (fit.endpoints) r = Math.max(fit.endpoints[0], Math.min(fit.endpoints[1], r));
  if (fit.toe) r = round(r - fit.endpoints[0]);
  const packed = round(store(round(offset * WIRE)) + round(round(gain * WIRE) * r));
  return round(store(fit.angle ? wrapTurn(packed / WIRE) * WIRE : packed) / WIRE);
}

// Keep small constants as ratios when a stylesheet is serialized to six places.
const literal = x => x !== 0 && Math.abs(x) < 1e-5
  ? `(${Number((x * 1e10).toPrecision(12))} / 1e10)` : String(x);

function warpCss(fit, value) {
  const [a, b] = fit.domain;
  const unit = a === 0 && b === 1 ? value : `(${value} - ${literal(a)}) / ${literal(b - a)}`;
  let t = `clamp(0, ${unit}, 1)`;
  for (let i = 0; i < fit.warp.roots; i++) t = `sqrt(${t})`;
  const k = fit.warp.logScale;
  return k ? `(log(1 + ${literal(k)} * ${t}) / ${literal(Math.log1p(k))})` : t;
}

function quotientCss(fit, t) {
  const arg = fit.reverse ? `(1 - ${t})` : t;
  const hornerCss = c => c.slice(0, -1).reduceRight((tail, v) => `(${literal(v)} + ${arg} * ${tail})`, literal(c.at(-1)));
  const quotient = `(${hornerCss(fit.numerator)} / ${hornerCss(fit.denominator)})`;
  if (!fit.endpoints) return quotient;
  const [lo, hi] = fit.endpoints.map(literal);
  const bounded = `clamp(${lo}, ${quotient}, ${hi})`;
  return fit.toe ? `(${bounded} - ${lo})` : bounded;
}

function octantCss(x, y) {
  const ax = `abs(${x})`, ay = `abs(${y})`, min = `min(${ax}, ${ay})`, max = `max(${ax}, ${ay})`;
  const swap = `max(0, sign(${ay} - ${ax}))`;
  const negX = `max(0, sign(-1 * ${x}))`, negY = `max(0, sign(-1 * ${y}))`;
  const sx = `(1 - 2 * ${negX})`, sy = `(1 - 2 * ${negY})`;
  // At the origin divide by 1. Otherwise select the larger absolute component
  // directly so a flattened float32 sum cannot round it away in (d + 1) - 1.
  const denominator = `max(${ax}, ${ay}, 1 - sign(${max}))`;
  return [
    `(${min} / ${denominator}) * ${WIRE}`,
    `sign(${min}) * ${sx} * ${sy} * (1 - 2 * ${swap})`,
    `${WIRE} * ${sy} * (0.5 * ${negX} + ${sx} * ${swap} / 4)`,
  ];
}

function scalarStages(fit) {
  return [
    ([x, y]) => {
      if (fit.angle) return octantCss(x, y);
      const value = fit.signed ? `abs(${x})` : x;
      const sign = fit.signed ? `sign(${x})` : '1';
      let gain = sign, offset = '0';
      if (fit.toe) {
        const [k, slope] = fit.toe.map(literal);
        gain = `${sign} * max(0, sign(${value} - ${k}))`;
        offset = `${WIRE} * ${sign} * ${slope} * min(${value}, ${k})`;
      } else if (fit.endpoints && !fit.signed) {
        gain = `sign(max(0, ${x}))`;
        if (fit.endpoints[0]) offset = `(1 - ${gain}) * ${literal(WIRE * fit.endpoints[0])}`;
      }
      return [`${WIRE} * ${warpCss(fit, value)}`, gain, offset];
    },
    ([x, y, z]) => {
      const q = quotientCss(fit, `(${x} / ${WIRE})`);
      const result = `${z} + ${y} * ${WIRE} * ${q}`;
      return [fit.angle ? `mod(${result}, ${WIRE})` : result, '0', '0'];
    },
  ];
}

// Three independent signed channels share one color. For a transfer with a
// linear toe, |wire|/scale spans [0,1] on the toe and 1+t on the high branch.
// Thus the breakpoint, sign and warped coordinate fit in the same float.
function rgbStages(fit) {
  if (fit.angle) throw new RangeError('Hue consumes two coordinates and returns one turn channel');
  return [
    channels => channels.map(x => {
      const value = fit.signed ? `abs(${x})` : x;
      const t = warpCss(fit, value);
      const magnitude = fit.toe ? `(${t} + min(1, ${value} / ${literal(fit.toe[0])}))` : t;
      const gain = fit.signed ? `sign(${x}) * ` : '';
      return `${gain}${WIRE} * ${magnitude}`;
    }),
    channels => channels.map(x => {
      const sign = fit.signed ? `sign(${x})` : '1';
      const mag = `(${fit.signed ? `abs(${x})` : x} / ${WIRE})`;
      if (fit.toe) {
        const [k, slope] = fit.toe;
        const high = `max(0, ${mag} - 1)`;
        return `${WIRE} * ${sign} * (${literal(k * slope)} * min(1, ${mag}) + sign(${high}) * ${quotientCss(fit, high)})`;
      }
      const q = quotientCss(fit, mag);
      if (fit.endpoints && !fit.signed) {
        const lo = literal(fit.endpoints[0]);
        return `${WIRE} * (${lo} + sign(${x}) * (${q} - ${lo}))`;
      }
      return `${WIRE} * ${sign} * ${q}`;
    }),
  ];
}

// Inherit color(xyz-d65 x y z / alpha) as a numeric carrier. The scalar
// result is in x; hue reads (x,y) and returns turns in [0,1), with 0 at the
// origin. 'rgb' applies a unary curve to all three slots. The element's color
// holds the scaled result. Its background-color and expression expose physical units. To chain stages
// through inheritance, compile the consumer with inputScale: producer.wireScale.
// For a source subject to six-decimal rounding, supply its coordinates times
// inputScale before storage. One input quantum is then 1e-6/inputScale.
export function compileMinimaxRational(stem, fit, { channels = 'scalar', inputScale = 1 } = {}) {
  if (typeof fit === 'string') fit = fitGamutRational(fit);
  if (!['scalar', 'rgb'].includes(channels) || !(inputScale > 0 && Number.isFinite(inputScale))) {
    throw new RangeError('Expected scalar or rgb channels and a finite positive input scale');
  }
  const emit = channels === 'rgb' ? rgbStages(fit) : scalarStages(fit);
  const inputs = from => [0, 1, 2, 3].map(i => [from, i]);
  const names = ['coordinate', 'value'];
  const slots = ['x', 'y', 'z', 'alpha'];
  const nodes = names.map((name, i) => [name, inputs(i ? names[i - 1] : 'in'), slots]);
  const colors = { in: 'currentColor' };
  const lanes = allocate4(nodes, key => colors[key], ['value']);
  for (const [i, name] of names.entries()) {
    const { css: origin, chan } = lanes.gather(name);
    const input = !i && inputScale !== 1 && !fit.angle ? chan.map(x => `(${x} / ${literal(inputScale)})`) : chan;
    const outputs = [...emit[i](input), 'alpha'];
    const physical = [];
    lanes.place(name).forEach((slot, j) => { physical[slot] = outputs[j]; });
    colors[name] = stageColor(origin, physical.slice(0, 3), { alpha: physical[3] });
  }
  const read = slots.slice(0, 3).map((x, i) => i && channels === 'scalar' ? x : `${x} / ${WIRE}`);
  const decode = origin => stageColor(origin, read);
  const readExpression = decode('currentColor');
  const pipe = compileCurrentColorPipeline(stem, { seedExpr: 'inherit', emitInputProp: false, contain: null, paint: false,
    stages: [{ expr: colors.value, extraDecls: `background-color:${readExpression}` }] });
  const css = pipe.stageRules.join('\n');
  return { css, className: pipe.stageClasses[0], expression: decode(colors.value), wireExpression: colors.value,
    readExpression, wireScale: WIRE, registers: pipe.computeStages, gathers: (css.match(/color-mix\(/g) ?? []).length };
}
