// Fontless 1-element 3D `.cube` LUT parts:
//   .lut-filmic   Narkowicz 2016 ACES Filmic tone mapping + sRGB OETF, 17 knots a channel (separable)
//   .lut-cine     Cinematic Teal-Orange film grade, 17³ cube (4-corner Kasson/Sakamoto tetrahedral)
//   .lut-cine-65  the same grade, 65³ cube (4-corner Kasson/Sakamoto tetrahedral)
//   .lut-kodak    Cinema Print Film Emulation with cross-channel dye coupling, 17³ cube (4-corner tetrahedral)
// Accepts a live CSS `<color>` via `--gamut-in` (0-frame relative-color tetrahedral evaluation, 0 @property),
// with zero fonts, zero animations, and 1 element.
// test/lut-crush-check.mjs holds every 3D cube to exact tetrahedral interpolation of its .cube text.
// Also exports `compileLiveCubeLut`, `makeCubeText`, and `LUT_FORMULAS` (zero font dependencies).
import { filmCurves } from './film-curves.mjs';
import { filmic } from './filmic.mjs';
import { noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction } from './part-ir.mjs';

const clamp01 = (v) => Math.max(0, Math.min(1, v));


export const LUT_FORMULAS = {
  filmic: ([r, g, b]) => [r, g, b].map(filmic),
  ...filmCurves,
};

export function makeCubeText(kind, size = 17) {
  const fn = typeof kind === 'function' ? kind : LUT_FORMULAS[kind];
  if (!fn) throw new Error(`lut: unknown LUT kind "${kind}"`);
  const title = typeof kind === 'string' ? `lut ${kind}` : 'lut custom';
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    lines.push(fn([r / (size - 1), g / (size - 1), b / (size - 1)]).map((x) => x.toFixed(6)).join(' '));
  }
  return `${lines.join('\n')}\n`;
}

// Shared 0-@property Kasson/Sakamoto 4-vertex tetrahedral lookup on integer-scaled [0, n - 1e-4]:
// clamping to n - 1e-4 keeps floor(x) <= n - 1 and mod(x, 1) === x - floor(x) everywhere (max err < 0.002/255),
// eliminating min(n - 1, ...) and r - r0 across all 4 built-in LUTs (including separable .lut-filmic!).
const LIVE_TETRA_SHARED = [
  { name: '--gamut--lt-hi', expr: 'max(mod(r, 1), mod(g, 1), mod(b, 1))' },
  { name: '--gamut--lt-lo', expr: 'min(mod(r, 1), mod(g, 1), mod(b, 1))' },
  { name: '--gamut--lt-md', expr: '(mod(r, 1) + mod(g, 1) + mod(b, 1) - var(--gamut--lt-hi) - var(--gamut--lt-lo))' },
  { name: '--gamut--lt-v0', expr: 'color(from var(--gamut--lt-c0) srgb calc(round(down, r) / var(--gamut--lt-n)) calc(round(down, g) / var(--gamut--lt-n)) calc(round(down, b) / var(--gamut--lt-n)) / calc(1 - var(--gamut--lt-hi)))' },
  { name: '--gamut--lt-v1', expr: 'color(from var(--gamut--lt-c0) srgb calc((round(down, r) + 1 - sign(var(--gamut--lt-hi) - mod(r, 1))) / var(--gamut--lt-n)) calc((round(down, g) + 1 - sign(var(--gamut--lt-hi) - mod(g, 1))) / var(--gamut--lt-n)) calc((round(down, b) + 1 - sign(var(--gamut--lt-hi) - mod(b, 1))) / var(--gamut--lt-n)) / calc(var(--gamut--lt-hi) - var(--gamut--lt-md)))' },
  { name: '--gamut--lt-v2', expr: 'color(from var(--gamut--lt-c0) srgb calc((round(down, r) + sign(mod(r, 1) - var(--gamut--lt-lo))) / var(--gamut--lt-n)) calc((round(down, g) + sign(mod(g, 1) - var(--gamut--lt-lo))) / var(--gamut--lt-n)) calc((round(down, b) + sign(mod(b, 1) - var(--gamut--lt-lo))) / var(--gamut--lt-n)) / calc(var(--gamut--lt-md) - var(--gamut--lt-lo)))' },
  { name: '--gamut--lt-v3', expr: 'color(from var(--gamut--lt-c0) srgb calc((round(down, r) + 1) / var(--gamut--lt-n)) calc((round(down, g) + 1) / var(--gamut--lt-n)) calc((round(down, b) + 1) / var(--gamut--lt-n)) / calc(var(--gamut--lt-lo)))' },
  { name: '--gamut--lt-sum', expr: 'color-mix(in srgb, color-mix(in srgb, color(from var(--gamut--lt-v0) var(--gamut--lt-ev)), color(from var(--gamut--lt-v1) var(--gamut--lt-ev))), color-mix(in srgb, color(from var(--gamut--lt-v2) var(--gamut--lt-ev)), color(from var(--gamut--lt-v3) var(--gamut--lt-ev))))' },
  { name: '--gamut-out', expr: 'color(from var(--gamut--lt-sum) srgb calc(4 * r) calc(4 * g) calc(4 * b) / 1)' },
];

const FILMIC_EV = `srgb ${['r', 'g', 'b'].map((c) => `calc(alpha * (.871 + .04287 * ${c} + .731 / (max(0, ${c}) + .5207) - .6183 / (max(0, ${c}) + .2718)))`).join(' ')} / 1`;
const CINE_EV = [
  { name: '--gamut--lt-cl', expr: '(.2126 * r + .7152 * g + .0722 * b)' },
  { name: '--gamut--lt-cq', expr: '((1 - var(--gamut--lt-cl)) * (1 - var(--gamut--lt-cl)))' },
  { name: '--gamut--lt-ev', expr: 'srgb calc(alpha * min(1, r * (.92 + var(--gamut--lt-cl) * (.32 - .02 * var(--gamut--lt-cl))) + .05 * var(--gamut--lt-cl) * var(--gamut--lt-cl))) calc(alpha * min(1, 1.02 * g + (.04 * g + .03) * var(--gamut--lt-cq))) calc(alpha * min(1, b * (1.16 + var(--gamut--lt-cl) * (.1 * var(--gamut--lt-cl) - .44)) + .08 * var(--gamut--lt-cq))) / 1' },
];
const KODAK_EV = [
  { name: '--gamut--lt-sr', expr: '(r * (.15 + .85 * r * (3 - 2 * r)))' },
  { name: '--gamut--lt-sg', expr: '(g * (.15 + .85 * g * (3 - 2 * g)))' },
  { name: '--gamut--lt-sb', expr: '(b * (.15 + .85 * b * (3 - 2 * b)))' },
  { name: '--gamut--lt-kl', expr: '(.299 * r + .587 * g + .114 * b)' },
  { name: '--gamut--lt-ev', expr: 'srgb calc(alpha * clamp(0, .94 * var(--gamut--lt-sr) + .08 * var(--gamut--lt-sg) - .02 * var(--gamut--lt-sb) + .04 * var(--gamut--lt-kl) * (1 - var(--gamut--lt-kl)), 1)) calc(alpha * clamp(0, .03 * var(--gamut--lt-sr) + .96 * var(--gamut--lt-sg) + .01 * var(--gamut--lt-sb), 1)) calc(alpha * clamp(0, -.04 * var(--gamut--lt-sr) + .08 * var(--gamut--lt-sg) + .92 * var(--gamut--lt-sb) + .05 * (1 - var(--gamut--lt-kl)) * (1 - var(--gamut--lt-kl)), 1)) / 1' },
];

export function lutFilmicPart({ sharedGuard = false } = {}) {
  const inVar = sharedGuard ? 'var(--gamut--zc-in)' : 'var(--gamut--lt-in)';
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.lut-filmic,.lut-cine,.lut-cine-65,.lut-kodak', { prop: '--gamut--lt-in', src: 'var(--gamut-in, black)', prefix: '--gamut--ltq-' })}\n`;
  return `${guardCss}${compileFamilyClass({
    registers: [],
    rules: [
      {
        selector: '.lut-filmic,.lut-cine,.lut-cine-65,.lut-kodak',
        decls: [
          { name: '--gamut--lt-n', expr: '16' },
          { name: '--gamut--lt-c0', expr: `color(from ${inVar} srgb calc(clamp(0, r * var(--gamut--lt-n), var(--gamut--lt-n) - 1e-4)) calc(clamp(0, g * var(--gamut--lt-n), var(--gamut--lt-n) - 1e-4)) calc(clamp(0, b * var(--gamut--lt-n), var(--gamut--lt-n) - 1e-4)) / 1)` },
          ...LIVE_TETRA_SHARED,
        ],
      },
      {
        selector: '.lut-filmic',
        decls: [{ name: '--gamut--lt-ev', expr: FILMIC_EV }],
      },
    ],
  })}`;
}

export function lutCinePart() {
  return compileFamilyClass({
    registers: [],
    rules: [
      { selector: '.lut-cine,.lut-cine-65', decls: CINE_EV },
      { selector: '.lut-cine-65', decls: [{ name: '--gamut--lt-n', expr: '64' }] },
    ],
  });
}

export function lutKodakPart() {
  return compileFamilyClass({
    registers: [],
    rules: [{ selector: '.lut-kodak', decls: KODAK_EV }],
  });
}

// Single-element markup for any built-in fontless LUT.
export function lutMarkup(name, { id = '', r = 0.5, g = 0.5, b = 0.5, inner = '' } = {}) {
  const idAttr = id ? ` id="${id}"` : '';
  return `<div${idAttr} class="gamut-lut-${name}" style="--gamut-in:color(srgb ${r} ${g} ${b})">${inner}</div>`;
}

// Direct live-<color> @function compilation for all 3 built-in 17³ LUT parts (0 @property, full parity with .gamut-lut-*).
export function lutDirectFunctions(pool) {
  const liveBase = [
    { name: '--gamut--lt-n', expr: '16' },
    { name: '--gamut--lt-c0', expr: 'color(from var(--gamut-in) srgb calc(clamp(0, r * var(--gamut--lt-n), var(--gamut--lt-n) - 1e-4)) calc(clamp(0, g * var(--gamut--lt-n), var(--gamut--lt-n) - 1e-4)) calc(clamp(0, b * var(--gamut--lt-n), var(--gamut--lt-n) - 1e-4)) / 1)' },
  ];
  const liveTetra = LIVE_TETRA_SHARED.slice(0, -1);
  const tetraOut = 'color(from var(--gamut--lt-sum) srgb calc(4 * r) calc(4 * g) calc(4 * b) / 1)';
  return new Map([
    ['lut-filmic', compilePartFunction({
      name: 'lut-filmic',
      args: ['--gamut-in'],
      registers: [],
      steps: [...liveBase, { name: '--gamut--lt-ev', expr: FILMIC_EV }, ...liveTetra],
      outExpr: tetraOut,
    }, pool)],
    ['lut-cine', compilePartFunction({
      name: 'lut-cine',
      args: ['--gamut-in'],
      registers: [],
      steps: [...liveBase, ...CINE_EV, ...liveTetra],
      outExpr: tetraOut,
    }, pool)],
    ['lut-kodak', compilePartFunction({
      name: 'lut-kodak',
      args: ['--gamut-in'],
      registers: [],
      steps: [...liveBase, ...KODAK_EV, ...liveTetra],
      outExpr: tetraOut,
    }, pool)],
  ]);
}

// General 0-@property arbitrary .cube live-<color> compiler (1D 2-pole rational shaper + censored-LS L^4 3D basis
// evaluated at the 4 Kasson/Sakamoto tetrahedral vertices). Accepts a parsed cube object ({ size, grid }) or .cube text.
export function compileLiveCubeLut(cubeOrText, { name, cls = name ? `.gamut-lut-${name}` : '.gamut-lut-custom', input = '--gamut-in', output = '--gamut-out', prefix = '--gamut--lc-' } = {}) {
  const cube = typeof cubeOrText === 'string' ? parseCubeInline(cubeOrText) : cubeOrText;
  const N = cube.size, N1 = N - 1;
  const fmt = (x, p = 7) => String(+x.toPrecision(p)).replace(/^(-?)0\./, '$1.');
  const at = (r, g, b) => {
    const i = ((r * N + g) * N + b) * 3;
    return [cube.grid[i], cube.grid[i + 1], cube.grid[i + 2]];
  };
  const emit = evaluation => {
    // Use one integer coordinate system for all four vertices, including
    // non-power-of-two grids. Every mix sees opaque evaluated colors.
    const scale = ['r', 'g', 'b'].map(c => 'clamp(0,' + c + '*' + N1 + ',' + (N1 - .0001) + ')');
    const rename = s => s.replaceAll('var(--gamut--lt-n)', String(N1))
      .replaceAll('--gamut--lt-', () => prefix);
    const declarations = [...evaluation, ...LIVE_TETRA_SHARED].map(({ name, expr }) =>
      (name === '--gamut-out' ? output : rename(name)) + ':' + rename(expr).replaceAll(', ', ','));
    const base = prefix + 'c0:color(from var(' + input + ') srgb ' + scale.join(' ') + '/1)';
    return { css: cls + '{' + [base, ...declarations].join(';') + '}', size: N, registers: 0 };
  };
  // makeCubeText writes six decimals. Match the entire grid, never a
  // title, before using the original function instead of a fitted one.
  for (const [kind, evaluation] of [
    ['filmic', [{ name: '--gamut--lt-ev', expr: FILMIC_EV }]], ['cine', CINE_EV], ['kodak', KODAK_EV],
  ]) {
    const matches = () => {
      for (let i = 0; i < N ** 3; i++) {
        const rgb = [Math.floor(i / (N * N)), Math.floor(i / N) % N, i % N].map(c => c / N1);
        if (!LUT_FORMULAS[kind](rgb).every((v, j) => +v.toFixed(6) === cube.grid[i * 3 + j])) return false;
      }
      return true;
    };
    if (matches()) return emit(evaluation);
  }
  const solveLin = (M, b) => {
    const n = M.length, a = M.map((r, i) => [...r, b[i]]);
    for (let i = 0; i < n; i++) {
      let p = i;
      for (let k = i + 1; k < n; k++) if (Math.abs(a[k][i]) > Math.abs(a[p][i])) p = k;
      [a[i], a[p]] = [a[p], a[i]];
      for (let k = 0; k < n; k++) {
        if (k === i) continue;
        const f = a[k][i] / a[i][i];
        for (let j = i; j <= n; j++) a[k][j] -= f * a[i][j];
      }
    }
    return a.map((r, i) => r[n] / r[i]);
  };
  const grayX = Array.from({ length: N }, (_, i) => i / N1);
  const grayY = grayX.map((_, i) => {
    const y = at(i, i, i);
    return 0.2126 * y[0] + 0.7152 * y[1] + 0.0722 * y[2];
  });
  let best = { err: Infinity };
  for (let p1 = 0.1; p1 <= 0.4; p1 += 0.02) {
    for (let p2 = 0.5; p2 <= 1.2; p2 += 0.05) {
      const phi1 = (x) => [1, x, 1 / (x + p1), 1 / (x + p2)];
      const G1 = Array.from({ length: 4 }, () => new Float64Array(4)), rhs1 = new Float64Array(4);
      for (let k = 0; k < N; k++) {
        const p = phi1(grayX[k]);
        for (let i = 0; i < 4; i++) { rhs1[i] += p[i] * grayY[k]; for (let j = 0; j < 4; j++) G1[i][j] += p[i] * p[j]; }
      }
      const c1 = solveLin(G1.map((r) => [...r]), [...rhs1]);
      let e = 0;
      for (let k = 0; k < N; k++) {
        const p = phi1(grayX[k]);
        e = Math.max(e, Math.abs(c1[0] * p[0] + c1[1] * p[1] + c1[2] * p[2] + c1[3] * p[3] - grayY[k]));
      }
      if (e < best.err) best = { err: e, p1, p2, c1 };
    }
  }
  const sh = (x) => best.c1[0] + best.c1[1] * x + best.c1[2] / (x + best.p1) + best.c1[3] / (x + best.p2);
  const basis = (r, g, b) => {
    const u = sh(r), v0 = sh(g), w = sh(b);
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const l2 = l * l, l3 = l2 * l, l4 = l2 * l2;
    return [1, u, v0, w, l, l2, l3, l4, u * l, v0 * l, w * l, u * l2, v0 * l2, w * l2, u * l3, v0 * l3, w * l3, u * l4, v0 * l4, w * l4];
  };
  const pts = [];
  for (let r = 0; r < N; r++) for (let g = 0; g < N; g++) for (let b = 0; b < N; b++) {
    pts.push({ y: at(r, g, b), phi: basis(r / N1, g / N1, b / N1) });
  }
  const M = pts[0].phi.length;
  const coeffs = [0, 1, 2].map((ch) => {
    const wts = new Float64Array(pts.length).fill(1);
    for (let k = 0; k < pts.length; k++) if (pts[k].y[ch] <= 1e-6 || pts[k].y[ch] >= 1 - 1e-6) wts[k] = 0;
    let w = null;
    for (let it = 0; it < 6; it++) {
      const Gm = Array.from({ length: M }, () => new Float64Array(M)), rhs = new Float64Array(M);
      for (let k = 0; k < pts.length; k++) {
        const wt = wts[k]; if (!wt) continue;
        const p = pts[k].phi;
        for (let i = 0; i < M; i++) { rhs[i] += wt * p[i] * pts[k].y[ch]; for (let j = i; j < M; j++) Gm[i][j] += wt * p[i] * p[j]; }
      }
      for (let i = 0; i < M; i++) { Gm[i][i] += 1e-12; for (let j = 0; j < i; j++) Gm[i][j] = Gm[j][i]; }
      w = solveLin(Gm.map((r) => [...r]), [...rhs]);
      for (let k = 0; k < pts.length; k++) {
        let pred = 0; for (let i = 0; i < M; i++) pred += w[i] * pts[k].phi[i];
        if (pts[k].y[ch] <= 1e-6) wts[k] = pred > 0 ? 1 : 0;
        else if (pts[k].y[ch] >= 1 - 1e-6) wts[k] = pred < 1 ? 1 : 0;
        else wts[k] = 1;
      }
    }
    return w;
  });
  const local = key => '--gamut--lt-' + key;
  const shCss = c => ['1', c, ...[best.p1, best.p2].map(p => '1/(' + c + ' + ' + fmt(p) + ')')]
    .flatMap((term, i) => Math.abs(best.c1[i]) < 1e-6 ? [] : [fmt(best.c1[i]) + '*' + term]).join(' + ') || '0';
  const variables = ['u', 'v', 'w'];
  const channel = w => {
    const terms = [0, 1, 2, 3].flatMap(i => {
      const a = [w[i], ...[4, 5, 6, 7].map((k, j) => w[i ? 8 + 3 * j + i - 1 : k])];
      let sum = '';
      for (const x of a.reverse()) {
        const tail = sum && 'var(' + local('l') + ')*' + sum;
        sum = Math.abs(x) < 1e-6 ? tail : tail ? '(' + fmt(x) + ' + ' + tail + ')' : fmt(x);
      }
      return sum ? [(i ? 'var(' + local(variables[i - 1]) + ')*' : '') + sum] : [];
    });
    return 'calc(alpha*clamp(0,' + (terms.join(' + ') || '0') + ',1))';
  };
  const expr = 'srgb ' + coeffs.map(channel).join(' ') + '/1';
  return emit([
    { name: local('l'), expr: '(.2126*r + .7152*g + .0722*b)' },
    ...variables.map((v, j) => ({ name: local(v), expr: '(' + shCss('rgb'[j]) + ')' })),
  ].filter(d => expr.includes('var(' + d.name + ')')).concat({ name: local('ev'), expr }));
}

function parseCubeInline(text) {
  let size = 0;
  const rows = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = /^LUT_3D_SIZE\s+(\d+)/.exec(line);
    if (m) { size = +m[1]; continue; }
    if (/^[A-Z_]/.test(line)) continue;
    const parts = line.split(/\s+/).map(Number);
    if (parts.length >= 3 && parts.every(Number.isFinite)) rows.push(parts[0], parts[1], parts[2]);
  }
  if (!size) throw new Error('compileLiveCubeLut: missing LUT_3D_SIZE');
  // Convert standard .cube R-fastest order to R-outermost [((r*N+g)*N+b)*3]
  const grid = new Float64Array(size * size * size * 3);
  let idx = 0;
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const dst = ((r * size + g) * size + b) * 3;
    grid[dst] = rows[idx++]; grid[dst + 1] = rows[idx++]; grid[dst + 2] = rows[idx++];
  }
  return { size, grid };
}
