
// background, every pair of classes apart for four observers at once (normal vision and Machado, Oliveira and
// Fernandes 2009's protanopia, deuteranopia and tritanopia), every class in contrast with the background.
//
// The method is Glasbey, van der Heijden, Toh and Gray's (Colour displays for categorical images, Color Res. Appl.
// 32(4), 2007): a sequence of colors, each the one farthest from all before it. Here the distance between two
// colors is the least of their four OKLab differences, one an observer (Gramazio, Laidlaw and Schloss's
// Colorgorical, IEEE VIS 2017, scores a palette by its least perceptual distance the same way), and the sequence
// is cut in two:
//   - fitCvdCandidates(), no browser: 23 candidates from sRGB's cube, farthest first, then each of the closest
//     pair moved while the least distance of the set grows. Any subset of them is at least that far apart.
//   - compileCvdPalette(), the CSS: the page's seed is class 0, moved to the contrast bar when it misses it
//     (darker by a scale of its linear light, which keeps its OKLCh hue, on a light background; toward white on a
//     dark one). A candidate is vetoed when its contrast with the page's background is under the bar, or when
//     any of the four observers sees it within `tau` of the seed. Classes 1 to N - 1 are the first candidates left,
//     in the sequence's order.
// So every pair of classes is at least min(tau, the set's least distance) apart for all four observers, and every
// class clears the contrast bar, whenever N - 1 candidates are left; where fewer are (a mid-grey background has
// little on either side of it), the classes past them are black or white, whichever contrasts.
//
// How the CSS does it. One element holds the moved seed as its `color`; the page's two inputs reach it by var().
// Under it the root of a modules/currentcolor-pipe.mjs chain reads that color four times, once an observer: the
// observer's matrix, the cube roots, OKLab, then 23 tests, each adding 1 to a candidate's own three bits of a
// channel. A fifth color does the same for the contrast tests, from the background alone. Their mean, three
// color-mix() deep, holds each candidate's count of vetoes; the root turns it into one integer, a bit a candidate.
// Each stage under it, with no var(), counts the vetoed candidates at the low end of that integer, shifts them and
// the next one out, and keeps that one's index; the stage's leaf turns the index into the candidate's color.
// The seed's move is one color-mix() with black or white whose alpha is the amount, a fourth number riding a mix

// weights of 1% and 99% so that one mix reaches a scale of 0.01.
//
// The numbers stay in `srgb-linear` from end to end (a relative color reads and writes one space), and the
// integers are under 2^24, which a 32-bit channel keeps exactly.
//
// What it does not do. The contrast is WCAG 2's ratio (3 by default, 1.4.11's for graphical objects); APCA's Lc
// is what test/cvd-palette-check.mjs reports beside it, not what is solved for: at 3:1 a class on a dark
// background can read |Lc| 18. The candidates are sRGB's, and so are the classes. And 23 candidates are not always
// enough: on the greys between #c0c0c0 and #333333 up to 7% of seeds leave a palette of 8 short (none a palette
// of 6, of 6,000 seeds a background), because few colors there are both in contrast and 0.085 apart for a
// dichromat.
// SPDX-License-Identifier: MIT
import { compileCurrentColorPipeline } from './currentcolor-pipe.mjs';
import { MACHADO_MATRICES as MACHADO_2009, WCAG_WEIGHTS as LUMA, evalApcaLc } from './common.mjs';

export { MACHADO_2009 };
export const OBSERVERS = Object.freeze(['normal', 'protan', 'deutan', 'tritan']);
const OBSERVER_MATRICES = [null, MACHADO_2009.protan, MACHADO_2009.deutan, MACHADO_2009.tritan];

// Ottosson's OKLab: linear sRGB to LMS, and cube-rooted LMS to L, a, b
const RGB_LMS = Object.freeze([
  Object.freeze([0.4122214708, 0.5363325363, 0.0514459929]),
  Object.freeze([0.2119034982, 0.6806995451, 0.1073969566]),
  Object.freeze([0.0883024619, 0.2817188376, 0.6299787005]),
]);
const LMS_LAB = Object.freeze([
  Object.freeze([0.2104542553, 0.793617785, -0.0040720468]),
  Object.freeze([1.9779984951, -2.428592205, 0.4505937099]),
  Object.freeze([0.0259040371, 0.7827717662, -0.808675766]),
]);

const mul3 = (M, v) => M.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const clamp01 = (x) => Math.max(0, Math.min(1, x));

// sRGB's transfer curve
export const decode = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export const encode = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export const luminance = (lin) => LUMA[0] * lin[0] + LUMA[1] * lin[1] + LUMA[2] * lin[2];
export const wcagContrast = (a, b) => {
  const ya = luminance(a);
  const yb = luminance(b);
  return (Math.max(ya, yb) + 0.05) / (Math.min(ya, yb) + 0.05);
};

// APCA 0.0.98G-4g's lightness contrast Lc of a color on a background, both linear sRGB (reported, not solved for)
export const apcaLc = (textLin, bgLin) => evalApcaLc(textLin.map((c) => encode(clamp01(c))), bgLin.map((c) => encode(clamp01(c))));

// What an observer sees of a linear sRGB color, as a screen shows it: the matrix, then each channel kept to 0..1
export function simulate(lin, observer) {
  const M = OBSERVER_MATRICES[observer];
  return M ? mul3(M, lin).map(clamp01) : lin.map(clamp01);
}
export const oklab = (lin) => mul3(LMS_LAB, mul3(RGB_LMS, lin).map(Math.cbrt));
// a color's four OKLab triples, one an observer
export const signature = (lin) => OBSERVER_MATRICES.map((_, o) => oklab(simulate(lin, o)));
// the least of the four observers' OKLab differences between two signatures
function deltaE4(sa, sb) {
  let least = Infinity;
  for (let o = 0; o < 4; o++) {
    least = Math.min(least, Math.hypot(sa[o][0] - sb[o][0], sa[o][1] - sb[o][1], sa[o][2] - sb[o][2]));
  }
  return least;
}
// a palette's worst pair: the least distance over every pair and observer, and which pair and observer
export function worstPair(colors) {
  const sigs = colors.map(signature);
  let worst = { d: Infinity, i: -1, j: -1, observer: '' };
  for (let i = 0; i < sigs.length; i++) {
    for (let j = 0; j < i; j++) {
      for (let o = 0; o < 4; o++) {
        const d = Math.hypot(sigs[i][o][0] - sigs[j][o][0], sigs[i][o][1] - sigs[j][o][1], sigs[i][o][2] - sigs[j][o][2]);
        if (d < worst.d) worst = { d, i: j, j: i, observer: OBSERVERS[o] };
      }
    }
  }
  return worst;
}

// The background's side: where black and white contrast with it alike, a relative luminance of 0.1791
export const FLIP = Math.sqrt(1.05 * 0.05) - 0.05;
// The luminance a color must stay under (on a light background) and the one it must reach (on a dark one) for
// a contrast of `ratio`
export const contrastBounds = (yb, ratio) => ({ under: (yb + 0.05) / ratio - 0.05, over: ratio * (yb + 0.05) - 0.05 });

// =============================================================================
// 1. The candidates
// =============================================================================
// `ratio` is the contrast asked of every class, WCAG 2's (3 for graphical objects, 1.4.11), and `headroom` what
// is asked beyond it, so that a class rounded to 8 bits still clears it. `lightTier` and `darkTier` are the
// luminances of the darkest light background and the lightest dark one the sequence is built for: the first
// `core` candidates contrast with one of the two (all of them by default), the rest are free. `grid` is the step
// of the pool, sRGB's cube in bytes. The tiers decide how often a seed leaves too few candidates: of 6,000 seeds
// on each of 11 backgrounds from white to black, tiers of 0.6 and 0.05 left no palette of 6 short and up to 7%
// of the palettes of 8 on the greys between #c0c0c0 and #333333; 0.65 and 0.05 left 1% of the palettes of 6
// short on #4a4a4a (the reference alone, 2026-11-29).
export function fitCvdCandidates({
  count = 23,
  core = 23,
  ratio = 3,
  headroom = 1.02,
  lightTier = 0.6,
  darkTier = 0.05,
  grid = 15,
  sweeps = 400,
} = {}) {
  if (!Number.isInteger(count) || count < 8 || count > 23) throw new RangeError(`gamutant/cvd-palette: count must be 8..23 (got ${count})`);
  const R = ratio * headroom;
  const under = contrastBounds(lightTier, R).under;
  const over = contrastBounds(darkTier, R).over;
  const tier = (y) => (y <= under ? 'dark' : y >= over ? 'light' : 'mid');
  const pool = [];
  for (let r = 0; r <= 255; r += grid) {
    for (let g = 0; g <= 255; g += grid) {
      for (let b = 0; b <= 255; b += grid) {
        const lin = [r, g, b].map((c) => decode(c / 255));
        const y = luminance(lin);
        pool.push({ bytes: [r, g, b], lin, y, tier: tier(y), sig: signature(lin) });
      }
    }
  }
  // farthest first: black, then `core - 1` from the two tiers, then the rest from the whole pool
  const picks = [pool[0]];
  const far = new Float64Array(pool.length).fill(Infinity);
  const note = (p) => {
    for (let i = 0; i < pool.length; i++) far[i] = Math.min(far[i], deltaE4(pool[i].sig, p.sig));
  };
  note(pool[0]);
  while (picks.length < count) {
    let best = -1;
    for (let i = 0; i < pool.length; i++) {
      if (picks.length < core && pool[i].tier === 'mid') continue;
      if (best < 0 || far[i] > far[best]) best = i;
    }
    picks.push(pool[best]);
    note(pool[best]);
  }
  // then the closest pair's two colors, each moved within its tier to where it is farthest from the rest, while
  // the set's least distance grows
  const least = (set) => {
    let d = Infinity;
    let at = [0, 1];
    for (let i = 0; i < set.length; i++) {
      for (let j = 0; j < i; j++) {
        const e = deltaE4(set[i].sig, set[j].sig);
        if (e < d) {
          d = e;
          at = [j, i];
        }
      }
    }
    return { d, at };
  };
  const greedy = least(picks).d;
  let moves = 0;
  for (let sweep = 0; sweep < sweeps; sweep++) {
    const { d, at } = least(picks);
    let moved = false;
    for (const k of at) {
      const rest = picks.filter((_, i) => i !== k);
      let best = null;
      let bestD = d;
      for (const p of pool) {
        if (p.tier !== picks[k].tier || rest.includes(p)) continue;
        let e = Infinity;
        for (const q of rest) {
          e = Math.min(e, deltaE4(p.sig, q.sig));
          if (e <= bestD) break;
        }
        if (e > bestD + 1e-9) {
          bestD = e;
          best = p;
        }
      }
      if (best) {
        picks[k] = best;
        moved = true;
        moves++;
        break;
      }
    }
    if (!moved) break;
  }
  // the order the classes are taken in: farthest first again, within the set, from black (or the darkest)
  const start = picks.reduce((a, p) => (p.y < a.y ? p : a));
  const order = [start];
  const left = picks.filter((p) => p !== start);
  while (left.length) {
    let best = 0;
    let bestD = -1;
    left.forEach((p, i) => {
      let e = Infinity;
      for (const q of order) e = Math.min(e, deltaE4(p.sig, q.sig));
      if (e > bestD) {
        bestD = e;
        best = i;
      }
    });
    order.push(left.splice(best, 1)[0]);
  }
  const fin = least(order);
  return {
    count,
    ratio,
    headroom,
    lightTier,
    darkTier,
    under,
    over,
    grid,
    greedyLeast: greedy,
    least: fin.d,
    moves,
    candidates: order.map((p) => ({ bytes: p.bytes, lin: p.lin, y: p.y, tier: p.tier, sig: p.sig })),
  };
}

let DEFAULT_FIT = null;
const defaultCandidates = () => (DEFAULT_FIT ??= fitCvdCandidates());

// the most the seed's mix can move it: a scale of 1 / (1 + 99), or 99 parts of white to one of the seed
const MAX_AMOUNT = 99;

// =============================================================================
// 2. The reference, in doubles
// =============================================================================
// `seed` and `bg` are linear sRGB triples. Returns the classes (linear sRGB), which candidate each is (-1 the
// seed, `count` black or white where the candidates ran out), and `margin`: how far the nearest test was from
// turning, as a distance for the seed's tests and a luminance for the contrast tests.
export function exactCvdPalette(seed, bg, { classes = 8, tau = 0.085, fit = defaultCandidates() } = {}) {
  const R = fit.ratio * fit.headroom;
  const yb = luminance(bg.map(clamp01));
  const dark = yb < FLIP;
  const { under, over } = contrastBounds(yb, R);
  // class 0: the seed, kept to sRGB, moved to the bar when it misses it
  const s0 = seed.map(clamp01);
  const ys = luminance(s0);
  let moved;
  let amount;
  if (dark) {
    amount = Math.min(MAX_AMOUNT, Math.max(0, (over - ys) / (1 - over)));
    const w = amount / (1 + amount);
    moved = s0.map((c) => c + w * (1 - c));
  } else {
    amount = Math.min(MAX_AMOUNT, Math.max(0, ys / under - 1));
    moved = s0.map((c) => c / (1 + amount));
  }
  const sig = signature(moved);
  const margin = { distance: Infinity, luminance: Math.abs(yb - FLIP) };
  const vetoes = fit.candidates.map((c) => {
    // the candidate's contrast with the background is under the bar: the background's luminance is in its band
    const band = contrastBounds(c.y, R);
    const contrast = yb > band.under && yb < band.over;
    margin.luminance = Math.min(margin.luminance, Math.abs(yb - band.under), Math.abs(yb - band.over));
    let near = false;
    for (let o = 0; o < 4; o++) {
      const d = Math.hypot(sig[o][0] - c.sig[o][0], sig[o][1] - c.sig[o][1], sig[o][2] - c.sig[o][2]);
      margin.distance = Math.min(margin.distance, Math.abs(d - tau));
      if (d < tau) near = true;
    }
    return { contrast, near };
  });
  const picks = [-1];
  for (let c = 0; c < fit.count && picks.length < classes; c++) if (!vetoes[c].contrast && !vetoes[c].near) picks.push(c);
  const left = picks.length - 1;
  while (picks.length < classes) picks.push(fit.count);
  const ink = dark ? [1, 1, 1] : [0, 0, 0];
  const colors = picks.map((p) => (p < 0 ? moved : p >= fit.count ? ink : fit.candidates[p].lin));
  return { colors, picks, left, short: left < classes - 1, dark, moved, amount, margin, vetoes };
}

// =============================================================================
// 3. The CSS
// =============================================================================
const IDENT_RE = /^[a-zA-Z][\w-]*$/;
const PROP_RE = /^--[a-zA-Z0-9_-]+$/;
const SPACE = 'srgb-linear';
const RGB = ['r', 'g', 'b'];
// three bits a candidate, eight candidates a channel: a count of vetoes up to 5 (four observers and the contrast)
const FIELDS = 8;
const FIELD = 8;

const num = (x, digits = 8) => {
  if (Math.abs(x) < 1e-12) return '0';
  return String(+x.toPrecision(digits)).replace(/^(-?)0\./, '$1.');
};
// k0 * r + k1 * g - k2 * b, signs folded, zeros dropped
const dot = (row, chs = RGB, digits = 8) => {
  const out = [];
  row.forEach((k, i) => {
    if (Math.abs(k) < 1e-12) return;
    const term = `${num(Math.abs(k), digits)} * ${chs[i]}`;
    if (!out.length) out.push(k < 0 ? `-1 * ${term}` : term);
    else out.push(k < 0 ? `- ${term}` : `+ ${term}`);
  });
  return out.join(' ') || '0';
};
// ch - k, the sign folded
const less = (ch, k, digits = 7) => (k < 0 ? `${ch} + ${num(-k, digits)}` : `${ch} - ${num(k, digits)}`);
const color = (src, chans, alpha = '1') => `color(from ${src} ${SPACE} ${chans.join(' ')} / ${alpha})`;
const mix = (a, b) => `color-mix(in ${SPACE}, ${a}, ${b})`;
const step = (x) => `max(0, sign(${x}))`;

// The numbers the CSS carries, rounded as it writes them: each candidate's color, its four signatures, and the
// band of background luminances its contrast is under the bar for. simCvdPalette() reads the same ones.
function plan(fit, tau) {
  const R = fit.ratio * fit.headroom;
  const r7 = (x) => +x.toPrecision(7);
  return {
    R,
    tau: r7(tau),
    flip: r7(FLIP),
    candidates: fit.candidates.map((c) => {
      const band = contrastBounds(c.y, R);
      return {
        lin: c.lin.map((x) => +x.toPrecision(8)),
        sig: c.sig.map((t) => t.map(r7)),
        lo: r7(band.under),
        hi: r7(band.over),
      };
    }),
  };
}

// Compiles the palette. Returns its CSS and markup:
//   css       @property rules for the two inputs (when `emitInputProps`), the seed's rule, the chain
//   item()    one palette: a host carrying the inputs, a leaf a class inside it
//   html()    many of them
// Class k's color is the `color` (and `background-color` when `paint`) of `[data-cvd-class="k"]` under the host,
// in `srgb-linear`. Inputs, on the host or above: `seedProp` and `bgProp`, two colors (kept to sRGB, opaque).
export function compileCvdPalette(stem, {
  classes = 8,
  tau = 0.085,
  fit = null,
  seedProp = '--gamut-seed',
  bgProp = '--gamut-bg',
  emitInputProps = true,
  layer = null,
  paint = true,
  flat = false,
} = {}) {
  if (typeof stem !== 'string' || !IDENT_RE.test(stem)) throw new RangeError(`gamutant/cvd-palette: invalid stem "${stem}"`);
  if (!Number.isInteger(classes) || classes < 2 || classes > 12) throw new RangeError(`gamutant/cvd-palette: classes must be 2..12 (got ${classes})`);
  if (!(tau > 0 && tau < 0.5)) throw new RangeError(`gamutant/cvd-palette: tau must be in 0..0.5 (got ${tau})`);
  for (const p of [seedProp, bgProp]) if (!PROP_RE.test(p)) throw new RangeError(`gamutant/cvd-palette: invalid property "${p}"`);
  const F = fit ?? defaultCandidates();
  const P = plan(F, tau);
  const M = P.candidates.length;
  const place = (c) => ({ ch: RGB[Math.floor(c / FIELDS)], i: c % FIELDS });

  // ---- the seed, moved to the bar -------------------------------------------
  // The background gives two numbers, k1 and k2, with the amount of the move k1 * Ys + k2 (Ys the seed's
  // luminance) and its direction k1's sign: on a light background a scale of 1 / (1 + amount), on a dark one
  // `amount` parts of white to one of the seed. The two colors' numbers meet as the mean of (Ys, 0, 0) and
  // (0, k1, k2).
  const kept = (v) => color(v, RGB.map((c) => `clamp(0, ${c}, 1)`));
  const lumaOf = dot(LUMA, RGB.map((c) => `clamp(0, ${c}, 1)`));
  const bgY = color(`var(${bgProp})`, [`calc(${lumaOf})`, '0', '0']);
  const light = step(`r - ${num(P.flip)}`);
  const under = `max(.01, (r + .05) / ${num(P.R)} - .05)`;
  const over = `(${num(P.R)} * (r + .05) - .05)`;
  const room = `max(.1, 1 - ${over})`;
  const k1 = `${light} / ${under} - (1 - ${light}) / ${room}`;
  const k2 = `(1 - ${light}) * ${over} / ${room} - ${light}`;
  const bgK = color(bgY, ['0', `calc(${k1})`, `calc(${k2})`]);
  const seed = kept(`var(${seedProp})`);
  const both = mix(color(seed, [`calc(${dot(LUMA)})`, '0', '0']), bgK);
  const white = step('-1 * g');
  const partner = color(both, [white, white, white], `calc(clamp(0, 4 * g * r + 2 * b, ${MAX_AMOUNT}) / ${MAX_AMOUNT})`);
  const moved = color(`color-mix(in ${SPACE}, ${seed} 1%, ${partner} 99%)`, RGB);

  // ---- the vetoes, a count a candidate ---------------------------------------
  const ok = (src, chs, alpha = null) => `oklab(from ${src} ${chs.join(' ')}${alpha ? ` / ${alpha}` : ''})`;
  const okMix = (a, b) => `color-mix(in oklab, ${a}, ${b})`;
  const fields = (term) => [0, 1, 2].map((j) => {
    const out = [];
    for (let i = 0; i < FIELDS; i++) {
      const c = j * FIELDS + i;
      const t = term(c, FIELD ** i);
      if (t) out.push(t);
    }
    return `calc(${out.join(' + ') || '0'})`;
  });
  const times = (w, x) => (w === 1 ? x : `${num(w)} * ${x}`);
  const observer = (o) => {
    const seen = OBSERVER_MATRICES[o] ? color('currentColor', OBSERVER_MATRICES[o].map((row) => `clamp(0, ${dot(row)}, 1)`)) : 'currentColor';
    const chs = fields((c, w) => {
      if (c >= M) return '';
      const [L, a, b] = P.candidates[c].sig[o];
      return times(w, step(`${num(P.tau)} - hypot(${less('l', L)}, ${less('a', a)}, ${less('b', b)})`));
    });
    return ok(seen, [`calc((${chs[0].slice(5, -1)}) / 16777216)`, chs[1], chs[2]], '1');
  };
  // the contrast tests, and in the last field whether the background is dark; a quarter each, for the mean
  const bgAlpha = color(`var(${bgProp})`, ['0', '0', '0'], `calc(${lumaOf})`);
  const contrastChs = fields((c, w) => {
    if (c === FIELDS * 3 - 1) return times(w / 4, step(`${num(P.flip)} - alpha`));
    if (c >= M) return '';
    const { lo, hi } = P.candidates[c];
    const tests = [lo > 0 ? step(`alpha - ${num(lo)}`) : '', hi < 1 ? step(`${num(hi)} - alpha`) : ''].filter(Boolean);
    return tests.length ? times(w / 4, tests.join(' * ')) : `${num(w / 4)}`;
  });
  const contrast = ok(bgAlpha, [`calc((${contrastChs[0].slice(5, -1)}) / 16777216)`, contrastChs[1], contrastChs[2]], '1');
  const mean = okMix(okMix(okMix(observer(0), observer(1)), okMix(observer(2), observer(3))), contrast);
  const counts = ok(mean, ['calc(round(nearest, l * 134217728, 1) / 16777216)', 'calc(round(nearest, a * 8, 1))', 'calc(round(nearest, b * 8, 1))'], '1');
  // one bit a candidate, 1 when it has a veto; the bits past the last candidate are 1
  const okChs = ['(l * 16777216)', 'a', 'b'];
  const bits = [];
  let top = 0;
  for (let c = 0; c < FIELDS * 3; c++) {
    if (c >= M) {
      top += 2 ** c;
      continue;
    }
    const ch = okChs[Math.floor(c / FIELDS)];
    const i = c % FIELDS;
    const field = i ? `mod(round(down, ${ch} / ${FIELD ** i}, 1), 8)` : `mod(${ch}, 8)`;
    bits.push(times(2 ** c, `min(1, ${field})`));
  }
  const dark = `min(1, round(down, b / ${FIELD ** (FIELDS - 1)}, 1))`;
  const rootExpr = ok(counts, [`calc(${dark})`, `calc(${top} + ${bits.join(' + ')})`, '0'], '1');

  // ---- a stage: the next candidate left ---------------------------------------
  // a holds the bits from the next candidate up, b that candidate's index, l the background's side (0/1).
  const ones = [];
  for (let j = 1; j <= FIELDS * 3; j++) ones.push(`clamp(0, mod(a, ${2 ** j}) - ${2 ** j - 2}, 1)`);
  const counted = ok('currentColor', ['l', 'a', 'b'], `calc((1 + ${ones.join(' + ')}) / 32)`);
  const stage = ok(counted, ['l', 'calc(round(down, a / round(nearest, pow(2, alpha * 32), 1), 1))', 'calc(b + alpha * 32)'], '1');

  // ---- a leaf: the index as a color -------------------------------------------
  const finChs = (idxCh, darkCh) => [0, 1, 2].map((k) => {
    const out = [];
    P.candidates.forEach((c, i) => {
      const v = c.sig[0][k];
      if (Math.abs(v) > 1e-9) out.push(`${num(v)} * max(0, 1 - abs(${idxCh} - ${i + 1}))`);
    });
    if (k === 0) out.push(`${darkCh} * clamp(0, ${idxCh} - ${M}, 1)`);
    return `calc(${out.join(' + ').replace(/\+ -/g, '- ') || '0'})`;
  });
  const finalizeExpr = color(ok('currentColor', finChs('b', 'l'), '1'), RGB);

  const pipe = compileCurrentColorPipeline(`${stem}-p`, {
    space: 'oklab',
    stages: [{ cls: 'n', expr: stage, repeat: classes - 1 }],
    seedExpr: () => (flat ? ok('var(--gamut--cp0)', ['calc(mod(round(l * 64, 1), 2))', 'calc(a + 4096 * b)', '0'], '1') : rootExpr),
    finalizeExpr,
    inputProp: bgProp,
    emitInputProp: false,
    contain: 'style',
    layer,
    paint,
  });

  const flatProps = [];
  const flatRules = [];
  if (flat) {
    // Split the 23-bit mask across a (low 12 bits, <= 4095) and b (high 11 bits, <= 2047), with
    // l = (2 * index + dark) / 64 (exact 6-decimal fraction <= 47/64), so every channel survives
    // Chrome/WebKit/Firefox registered <color> serialization losslessly in native oklab.
    const regC = (n, inh) => `@property ${n}{syntax:'<color>';inherits:${inh};initial-value:transparent}`;
    const splitRoot = ok(rootExpr.replaceAll('currentColor', 'var(--gamut--cp-m)'), [
      'calc(l / 64)',
      'calc(mod(a, 4096))',
      'calc(round(down, a / 4096, 1))',
    ], '1');
    const unpack = (src) => ok(src, ['calc(mod(round(l * 64, 1), 2))', 'calc(a + 4096 * b)', 'calc(round(down, round(l * 64, 1) / 2, 1))'], '1');
    const flatStep = (src) => {
      const c = ok(unpack(src), ['l', 'a', 'b'], `calc((1 + ${ones.join(' + ')}) / 32)`);
      const next = 'round(down, a / round(nearest, pow(2, alpha * 32), 1), 1)';
      return ok(c, [
        'calc((2 * (b + alpha * 32) + l) / 64)',
        `calc(mod(${next}, 4096))`,
        `calc(round(down, ${next} / 4096, 1))`,
      ], '1');
    };
    const packTriple = (a, b, c, ch) => {
      const idx = 'round(down, round(l * 64, 1) / 2, 1)';
      const slot = (expr) => (ch === 0 ? ['0', expr, 'none'] : ['0', 'none', expr]);
      const t0 = ok(a, slot(`calc(2 * ${idx})`), '1');
      const t1 = b ? ok(b, slot(`calc(64 * ${idx})`), '1') : null;
      const m12 = t1 ? okMix(t0, t1) : ok(a, slot(`calc(${idx})`), '1');
      if (!c) return m12;
      const cCh = ch === 0 ? 'a' : 'b';
      return okMix(ok(m12, slot(`calc(2 * ${cCh})`), '1'), ok(c, slot(`calc(2048 * ${idx})`), '1'));
    };
    const cpRef = (k) => (k < classes ? `var(--gamut--cp${k})` : null);
    const packA = packTriple(cpRef(1), cpRef(2), cpRef(3), 0);
    const packB = classes > 4 ? packTriple(cpRef(4), cpRef(5), cpRef(6), 1) : ok(cpRef(1), ['0', 'none', '0'], '1');
    const packL = classes > 7
      ? ok(cpRef(7), ['calc((round(down, round(l * 64, 1) / 2, 1) + 32 * mod(round(l * 64, 1), 2)) / 64)', 'none', 'none'], '1')
      : ok(cpRef(1), ['calc(32 * mod(round(l * 64, 1), 2) / 64)', 'none', 'none'], '1');
    const packed = okMix(okMix(packA, packB), packL);
    const flatFin = color(ok(ok('var(--gamut--cp-pack)', ['calc(round(down, round(l * 128, 1) / 32, 1))', '0', 'calc(var(--gamut--cp-i))'], '1'), finChs('b', 'l'), '1'), RGB);
    flatProps.push(regC('--gamut--cp-m', false), regC('--gamut--cp0', false), regC('--gamut--cp-pack', true));
    const stageDecls = [
      `--gamut--cp-m:${moved}`,
      `--gamut--cp0:${splitRoot}`,
    ];
    for (let k = 1; k < classes; k++) {
      flatProps.push(regC(`--gamut--cp${k}`, false));
      stageDecls.push(`--gamut--cp${k}:${flatStep(`var(--gamut--cp${k - 1})`)}`);
    }
    stageDecls.push(`--gamut--cp-pack:${packed}`);
    flatRules.push(`.${stem}{${stageDecls.join(';')}}`);
    flatRules.push(`.${stem}>[data-cvd-class]:not([data-cvd-class="0"]){color:${flatFin}${paint ? ';background-color:currentColor' : ''}}`);
    const idxExprs = [
      'mod(a, 32)',
      'mod(round(down, a / 32, 1), 32)',
      'round(down, a / 1024, 1)',
      'mod(b, 32)',
      'mod(round(down, b / 32, 1), 32)',
      'round(down, b / 1024, 1)',
      'mod(round(l * 128, 1), 32)',
    ];
    for (let k = 1; k < classes; k++) {
      flatRules.push(`.${stem}>[data-cvd-class="${k}"]{--gamut--cp-i:${idxExprs[k - 1]}}`);
    }
  }
  const own = [
    `.${stem}{color:${moved}}`,
    ...(paint ? [`.${stem}-c0{background-color:currentColor}`] : []),
    ...flatRules,
  ].join('\n');
  const props = [
    ...(emitInputProps ? [
      `@property ${seedProp}{syntax:'<color>';inherits:${!flat};initial-value:${flat ? 'transparent' : 'rgb(37 99 235)'}}`,
      `@property ${bgProp}{syntax:'<color>';inherits:${!flat};initial-value:${flat ? 'transparent' : 'rgb(255 255 255)'}}`,
    ] : []),
    ...flatProps,
  ].join('\n') + (emitInputProps || flatProps.length ? '\n' : '');
  const css = flat
    ? `${props}${layer ? `@layer ${layer}{${own}}` : own}`
    : `${props}${layer ? `@layer ${layer}{${own}}` : own}\n${pipe.css}`;

  const stageClass = pipe.stageClasses[0];
  const leaf = (k, inner) => `<i class="${k ? pipe.outClass : `${stem}-c0`}" data-cvd-class="${k}">${inner}</i>`;
  // `inner(k)` is what class k's leaf holds: the content that takes its color
  const item = ({ seed: seedValue = null, bg: bgValue = null, id = null, attrs = '', inner = () => '' } = {}) => {
    const style = [seedValue != null ? `${seedProp}:${seedValue}` : '', bgValue != null ? `${bgProp}:${bgValue}` : ''].filter(Boolean).join(';');
    if (flat) {
      const flatLeaves = Array.from({ length: classes }, (_, k) =>
        `<i${k === 0 ? ` class="${stem}-c0"` : ''} data-cvd-class="${k}">${inner(k)}</i>`).join('');
      return `<div class="${stem}"${id ? ` id="${id}"` : ''}${style ? ` style="${style}"` : ''}${attrs ? ` ${attrs}` : ''}>${flatLeaves}</div>`;
    }
    let chain = '';
    for (let k = classes - 1; k >= 1; k--) chain = `<i class="${stageClass}">${leaf(k, inner(k))}${chain}</i>`;
    return `<div class="${stem}"${id ? ` id="${id}"` : ''}${style ? ` style="${style}"` : ''}${attrs ? ` ${attrs}` : ''}>${leaf(0, inner(0))}<div class="${pipe.rootClass}">${chain}</div></div>`;
  };
  const html = (items = [], { id = null } = {}) => `<div${id ? ` id="${id}"` : ''}>${items.map((it, i) => item({ ...it, attrs: `data-idx="${i}"` })).join('')}</div>`;

  return {
    stem,
    classes,
    tau,
    fit: F,
    plan: P,
    seedProp,
    bgProp,
    space: SPACE,
    hostClass: stem,
    rootClass: pipe.rootClass,
    stageClass,
    leafSelector: (k) => `[data-cvd-class="${k}"]`,
    innerVarCount: pipe.innerVarCount,
    // what a palette costs: color-mix() calls (two for the seed's move, four for the five counts)
    gathers: css.match(/color-mix\(/g).length,
    registered: emitInputProps ? 2 : 0,
    seedBytes: moved.length,
    rootBytes: rootExpr.length,
    stageBytes: stage.length,
    leafBytes: finalizeExpr.length,
    css,
    cssBytes: css.length,
    item,
    html,
  };
}

// =============================================================================
// 4. The CSS's arithmetic, in JS
// =============================================================================
// The same steps on 32-bit channels: the seed's mix, the four observers' tests against the plan's rounded
// numbers, the counts three bits a candidate, their mean, the bits, the stages, the leaves.
export function simCvdPalette(seedLin, bgLin, { classes = 8, tau = 0.085, fit = defaultCandidates() } = {}) {
  const f = Math.fround;
  const P = plan(fit, tau);
  const M = P.candidates.length;
  // the seed's rule
  const yb = f(luminance(bgLin.map((c) => clamp01(f(c)))));
  const light = yb > P.flip ? 1 : 0;
  const under = Math.max(0.01, (yb + 0.05) / P.R - 0.05);
  const over = P.R * (yb + 0.05) - 0.05;
  const room = Math.max(0.1, 1 - over);
  const k1 = f(light / under - (1 - light) / room);
  const k2 = f(((1 - light) * over) / room - light);
  const s0 = seedLin.map((c) => clamp01(f(c)));
  const both = [f(luminance(s0)) / 2, k1 / 2, k2 / 2].map(f);
  const white = both[1] < 0 ? 1 : 0;
  const beta = f(Math.max(0, Math.min(MAX_AMOUNT, 4 * both[1] * both[0] + 2 * both[2])) / MAX_AMOUNT);
  const moved = s0.map((c) => f((0.01 * c + 0.99 * beta * white) / (0.01 + 0.99 * beta)));
  // the root: the counts
  const sum = [0, 0, 0];
  for (let o = 0; o < 4; o++) {
    const seen = OBSERVER_MATRICES[o] ? mul3(OBSERVER_MATRICES[o], moved).map((x) => f(clamp01(x))) : moved;
    const roots = mul3(RGB_LMS, seen).map((x) => f(Math.cbrt(x)));
    const lab = mul3(LMS_LAB, roots).map(f);
    for (let c = 0; c < M; c++) {
      const t = P.candidates[c].sig[o];
      if (P.tau - Math.hypot(lab[0] - t[0], lab[1] - t[1], lab[2] - t[2]) > 0) sum[Math.floor(c / FIELDS)] += FIELD ** (c % FIELDS);
    }
  }
  for (let c = 0; c < M; c++) {
    const { lo, hi } = P.candidates[c];
    if ((lo > 0 ? yb - lo > 0 : true) && (hi < 1 ? hi - yb > 0 : true)) sum[Math.floor(c / FIELDS)] += FIELD ** (c % FIELDS);
  }
  if (P.flip - yb > 0) sum[2] += FIELD ** (FIELDS - 1);
  const counts = sum.map((x) => Math.round(f(x / 8) * 8));
  let bits = 0;
  for (let c = 0; c < FIELDS * 3; c++) {
    if (c >= M) bits += 2 ** c;
    else if (Math.floor(counts[Math.floor(c / FIELDS)] / FIELD ** (c % FIELDS)) % 8 >= 1) bits += 2 ** c;
  }
  const dark = Math.min(1, Math.floor(counts[2] / FIELD ** (FIELDS - 1)));
  // the stages and their leaves
  let st = [f(bits), 0, dark];
  const colors = [moved];
  const picks = [-1];
  for (let k = 1; k < classes; k++) {
    let run = 1;
    for (let j = 1; j <= FIELDS * 3; j++) run += Math.max(0, Math.min(1, (st[0] % 2 ** j) - (2 ** j - 2)));
    st = [Math.floor(st[0] / 2 ** run), st[1] + run, st[2]];
    const g = st[1];
    picks.push(Math.min(M, g - 1));
    colors.push([0, 1, 2].map((ch) => {
      let v = st[2] * Math.max(0, Math.min(1, g - M));
      P.candidates.forEach((c, i) => {
        v += c.lin[ch] * Math.max(0, 1 - Math.abs(g - (i + 1)));
      });
      return f(v);
    }));
  }
  return { colors, picks, moved, dark: dark === 1, bits };
}
