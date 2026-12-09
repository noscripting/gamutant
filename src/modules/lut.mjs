// Fontless 1-element 3D `.cube` LUT parts:
//   .lut-filmic   Narkowicz 2016 ACES Filmic tone mapping + sRGB OETF, 17 knots a channel (separable)
//   .lut-cine     Cinematic Teal-Orange film grade, 17³ cube (4-corner Kasson/Sakamoto tetrahedral)
//   .lut-cine-65  the same grade, 65³ cube (4-corner Kasson/Sakamoto tetrahedral)
//   .lut-kodak    Cinema Print Film Emulation with cross-channel dye coupling, 17³ cube (4-corner tetrahedral)
// Accepts a live CSS `<color>` via `--gamut-in` (0-frame relative-color tetrahedral evaluation, 0 @property),
// with zero fonts, zero animations, and 1 element.
// test/lut-crush-check.mjs holds every 3D cube to exact tetrahedral interpolation of its .cube text.
// Also exports `compileLiveCubeLut`, `makeCubeText`, and `LUT_FORMULAS` (zero font dependencies).
import { noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction } from './part-ir.mjs';

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const oetfJs = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055);
const acesNarkowicz = (x) => (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);

export const LUT_FORMULAS = {
  filmic: ([r, g, b]) => [r, g, b].map((x) => oetfJs(clamp01(acesNarkowicz(x)))),
  cine: ([r, g, b]) => {
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const sh = (1 - l) * (1 - l);
    const hi = l * l;
    return [
      clamp01(r * (1.08 + 0.14 * hi - 0.16 * sh) + 0.05 * hi),
      clamp01(g * (1.02 + 0.04 * sh) + 0.03 * sh),
      clamp01(b * (0.94 + 0.22 * sh - 0.12 * hi) + 0.08 * sh),
    ];
  },
  kodak: ([r, g, b]) => {
    const s = (x) => 0.15 * x + 0.85 * x * x * (3 - 2 * x);
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    const lr = s(r), lg = s(g), lb = s(b);
    return [
      clamp01(0.94 * lr + 0.08 * lg - 0.02 * lb + 0.04 * l * (1 - l)),
      clamp01(0.03 * lr + 0.96 * lg + 0.01 * lb),
      clamp01(-0.04 * lr + 0.08 * lg + 0.92 * lb + 0.05 * (1 - l) * (1 - l)),
    ];
  },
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

const LIVE_TETRA_SHARED = [
  { name: '--gamut--lt-cfr', expr: '((r - var(--gamut--lt-cr0)) * var(--gamut--lt-ci))' },
  { name: '--gamut--lt-cfg', expr: '((g - var(--gamut--lt-cg0)) * var(--gamut--lt-ci))' },
  { name: '--gamut--lt-cfb', expr: '((b - var(--gamut--lt-cb0)) * var(--gamut--lt-ci))' },
  { name: '--gamut--lt-chi', expr: 'max(var(--gamut--lt-cfr), var(--gamut--lt-cfg), var(--gamut--lt-cfb))' },
  { name: '--gamut--lt-clo', expr: 'min(var(--gamut--lt-cfr), var(--gamut--lt-cfg), var(--gamut--lt-cfb))' },
  { name: '--gamut--lt-cmd', expr: '(var(--gamut--lt-cfr) + var(--gamut--lt-cfg) + var(--gamut--lt-cfb) - var(--gamut--lt-chi) - var(--gamut--lt-clo))' },
  { name: '--gamut--lt-v0', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0)) calc(var(--gamut--lt-cg0)) calc(var(--gamut--lt-cb0)) / calc(1 - var(--gamut--lt-chi)))' },
  { name: '--gamut--lt-v1', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + var(--gamut--lt-s) * (1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfr)))) calc(var(--gamut--lt-cg0) + var(--gamut--lt-s) * (1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfg)))) calc(var(--gamut--lt-cb0) + var(--gamut--lt-s) * (1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfb)))) / calc(var(--gamut--lt-chi) - var(--gamut--lt-cmd)))' },
  { name: '--gamut--lt-v2', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + var(--gamut--lt-s) * sign(var(--gamut--lt-cfr) - var(--gamut--lt-clo))) calc(var(--gamut--lt-cg0) + var(--gamut--lt-s) * sign(var(--gamut--lt-cfg) - var(--gamut--lt-clo))) calc(var(--gamut--lt-cb0) + var(--gamut--lt-s) * sign(var(--gamut--lt-cfb) - var(--gamut--lt-clo))) / calc(var(--gamut--lt-cmd) - var(--gamut--lt-clo)))' },
  { name: '--gamut--lt-v3', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + var(--gamut--lt-s)) calc(var(--gamut--lt-cg0) + var(--gamut--lt-s)) calc(var(--gamut--lt-cb0) + var(--gamut--lt-s)) / calc(var(--gamut--lt-clo)))' },
  { name: '--gamut--lt-sum', expr: 'color-mix(in srgb, color-mix(in srgb, color(from var(--gamut--lt-v0) var(--gamut--lt-ev)), color(from var(--gamut--lt-v1) var(--gamut--lt-ev))), color-mix(in srgb, color(from var(--gamut--lt-v2) var(--gamut--lt-ev)), color(from var(--gamut--lt-v3) var(--gamut--lt-ev))))' },
  { name: '--gamut-out', expr: 'color(from var(--gamut--lt-sum) srgb calc(4 * r) calc(4 * g) calc(4 * b) / 1)' },
];

export function lutFilmicPart({ sharedGuard = false } = {}) {
  // Live-<color> 0-@property ACES Filmic path: reads --gamut-in directly.
  const pole = (x) => `(.731 / (${x} + .5207) - .6183 / (${x} + .2718))`;
  const chF = (c) => {
    const x0 = `var(--gamut--lt-c${c}0)`, x1 = `(${x0} + .0625)`, f = `((${c} - ${x0}) * 16)`;
    return `calc(.871 + .04287 * ${c} + (1 - ${f}) * ${pole(x0)} + ${f} * ${pole(x1)})`;
  };
  const inVar = sharedGuard ? 'var(--gamut--zc-in)' : 'var(--gamut--lt-in)';
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.lut-filmic,.lut-cine,.lut-cine-65,.lut-kodak', { prop: '--gamut--lt-in', src: 'var(--gamut-in, black)', prefix: '--gamut--ltq-' })}\n`;
  return `${guardCss}${compileFamilyClass({
    registers: [],
    rules: [
      {
        selector: '.lut-filmic,.lut-cine,.lut-cine-65,.lut-kodak',
        decls: [
          { name: '--gamut--lt-s', expr: '.0625' },
          { name: '--gamut--lt-c0', expr: `color(from ${inVar} srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)` },
          { name: '--gamut--lt-cm', expr: 'calc(1 - var(--gamut--lt-s))' },
          { name: '--gamut--lt-ci', expr: 'calc(1 / var(--gamut--lt-s))' },
          { name: '--gamut--lt-cr0', expr: 'min(var(--gamut--lt-cm), round(down, r, var(--gamut--lt-s)))' },
          { name: '--gamut--lt-cg0', expr: 'min(var(--gamut--lt-cm), round(down, g, var(--gamut--lt-s)))' },
          { name: '--gamut--lt-cb0', expr: 'min(var(--gamut--lt-cm), round(down, b, var(--gamut--lt-s)))' },
        ],
      },
      {
        selector: '.lut-filmic',
        decls: [
          { name: '--gamut-out', expr: `color(from var(--gamut--lt-c0) srgb ${chF('r')} ${chF('g')} ${chF('b')} / 1)` },
        ],
      },
    ],
  })}`;
}

export function lutCinePart() {
  const cineEv = [
    { name: '--gamut--lt-cl', expr: '(.2126 * r + .7152 * g + .0722 * b)' },
    { name: '--gamut--lt-cq', expr: '((1 - var(--gamut--lt-cl)) * (1 - var(--gamut--lt-cl)))' },
    { name: '--gamut--lt-ev', expr: 'srgb calc(alpha * min(1, r * (.92 + var(--gamut--lt-cl) * (.32 - .02 * var(--gamut--lt-cl))) + .05 * var(--gamut--lt-cl) * var(--gamut--lt-cl))) calc(alpha * min(1, g * (1.02 + .04 * var(--gamut--lt-cq)) + .03 * var(--gamut--lt-cq))) calc(alpha * min(1, b * (1.16 + var(--gamut--lt-cl) * (.1 * var(--gamut--lt-cl) - .44)) + .08 * var(--gamut--lt-cq))) / 1' },
  ];
  return compileFamilyClass({
    registers: [],
    rules: [
      { selector: '.lut-cine,.lut-cine-65,.lut-kodak', decls: LIVE_TETRA_SHARED },
      { selector: '.lut-cine,.lut-cine-65', decls: cineEv },
      { selector: '.lut-cine-65', decls: [{ name: '--gamut--lt-s', expr: '.015625' }] },
    ],
  });
}

export function lutKodakPart() {
  const kodakEv = [
    { name: '--gamut--lt-sr', expr: '(r * (.15 + .85 * r * (3 - 2 * r)))' },
    { name: '--gamut--lt-sg', expr: '(g * (.15 + .85 * g * (3 - 2 * g)))' },
    { name: '--gamut--lt-sb', expr: '(b * (.15 + .85 * b * (3 - 2 * b)))' },
    { name: '--gamut--lt-kl', expr: '(.299 * r + .587 * g + .114 * b)' },
    { name: '--gamut--lt-ev', expr: 'srgb calc(alpha * clamp(0, .94 * var(--gamut--lt-sr) + .08 * var(--gamut--lt-sg) - .02 * var(--gamut--lt-sb) + .04 * var(--gamut--lt-kl) * (1 - var(--gamut--lt-kl)), 1)) calc(alpha * clamp(0, .03 * var(--gamut--lt-sr) + .96 * var(--gamut--lt-sg) + .01 * var(--gamut--lt-sb), 1)) calc(alpha * clamp(0, -.04 * var(--gamut--lt-sr) + .08 * var(--gamut--lt-sg) + .92 * var(--gamut--lt-sb) + .05 * (1 - var(--gamut--lt-kl)) * (1 - var(--gamut--lt-kl)), 1)) / 1' },
  ];
  return compileFamilyClass({
    registers: [],
    rules: [{ selector: '.lut-kodak', decls: kodakEv }],
  });
}

// Single-element markup for any built-in fontless LUT.
export function lutMarkup(name, { id = '', r = 0.5, g = 0.5, b = 0.5, inner = '' } = {}) {
  const idAttr = id ? ` id="${id}"` : '';
  return `<div${idAttr} class="gamut-lut-${name}" style="--gamut-in:color(srgb ${r} ${g} ${b})">${inner}</div>`;
}

// Direct live-<color> @function compilation for all 3 built-in 17³ LUT parts (0 @property, full parity with .gamut-lut-*).
export function lutDirectFunctions(pool) {
  const pole = (x) => `(.731 / (${x} + .5207) - .6183 / (${x} + .2718))`;
  const chF = (c) => {
    const x0 = `var(--gamut--lt-c${c}0)`, x1 = `(${x0} + .0625)`, f = `((${c} - ${x0}) * 16)`;
    return `calc(.871 + .04287 * ${c} + (1 - ${f}) * ${pole(x0)} + ${f} * ${pole(x1)})`;
  };
  const liveBase = [
    { name: '--gamut--lt-s', expr: '.0625' },
    { name: '--gamut--lt-cm', expr: '.9375' },
    { name: '--gamut--lt-ci', expr: '16' },
    { name: '--gamut--lt-c0', expr: 'color(from var(--gamut-in) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)' },
    { name: '--gamut--lt-cr0', expr: 'min(var(--gamut--lt-cm), round(down, r, var(--gamut--lt-s)))' },
    { name: '--gamut--lt-cg0', expr: 'min(var(--gamut--lt-cm), round(down, g, var(--gamut--lt-s)))' },
    { name: '--gamut--lt-cb0', expr: 'min(var(--gamut--lt-cm), round(down, b, var(--gamut--lt-s)))' },
  ];
  const liveTetra = [
    { name: '--gamut--lt-cfr', expr: '((r - var(--gamut--lt-cr0)) * var(--gamut--lt-ci))' },
    { name: '--gamut--lt-cfg', expr: '((g - var(--gamut--lt-cg0)) * var(--gamut--lt-ci))' },
    { name: '--gamut--lt-cfb', expr: '((b - var(--gamut--lt-cb0)) * var(--gamut--lt-ci))' },
    { name: '--gamut--lt-chi', expr: 'max(var(--gamut--lt-cfr), var(--gamut--lt-cfg), var(--gamut--lt-cfb))' },
    { name: '--gamut--lt-clo', expr: 'min(var(--gamut--lt-cfr), var(--gamut--lt-cfg), var(--gamut--lt-cfb))' },
    { name: '--gamut--lt-cmd', expr: '(var(--gamut--lt-cfr) + var(--gamut--lt-cfg) + var(--gamut--lt-cfb) - var(--gamut--lt-chi) - var(--gamut--lt-clo))' },
    { name: '--gamut--lt-v0', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0)) calc(var(--gamut--lt-cg0)) calc(var(--gamut--lt-cb0)) / calc(1 - var(--gamut--lt-chi)))' },
    { name: '--gamut--lt-v1', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + var(--gamut--lt-s) * (1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfr)))) calc(var(--gamut--lt-cg0) + var(--gamut--lt-s) * (1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfg)))) calc(var(--gamut--lt-cb0) + var(--gamut--lt-s) * (1 - sign(var(--gamut--lt-chi) - var(--gamut--lt-cfb)))) / calc(var(--gamut--lt-chi) - var(--gamut--lt-cmd)))' },
    { name: '--gamut--lt-v2', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + var(--gamut--lt-s) * sign(var(--gamut--lt-cfr) - var(--gamut--lt-clo))) calc(var(--gamut--lt-cg0) + var(--gamut--lt-s) * sign(var(--gamut--lt-cfg) - var(--gamut--lt-clo))) calc(var(--gamut--lt-cb0) + var(--gamut--lt-s) * sign(var(--gamut--lt-cfb) - var(--gamut--lt-clo))) / calc(var(--gamut--lt-cmd) - var(--gamut--lt-clo)))' },
    { name: '--gamut--lt-v3', expr: 'color(from var(--gamut--lt-c0) srgb calc(var(--gamut--lt-cr0) + var(--gamut--lt-s)) calc(var(--gamut--lt-cg0) + var(--gamut--lt-s)) calc(var(--gamut--lt-cb0) + var(--gamut--lt-s)) / calc(var(--gamut--lt-clo)))' },
    { name: '--gamut--lt-sum', expr: 'color-mix(in srgb, color-mix(in srgb, color(from var(--gamut--lt-v0) var(--gamut--lt-ev)), color(from var(--gamut--lt-v1) var(--gamut--lt-ev))), color-mix(in srgb, color(from var(--gamut--lt-v2) var(--gamut--lt-ev)), color(from var(--gamut--lt-v3) var(--gamut--lt-ev))))' },
  ];
  const cineEv = [
    { name: '--gamut--lt-cl', expr: '(.2126 * r + .7152 * g + .0722 * b)' },
    { name: '--gamut--lt-cq', expr: '((1 - var(--gamut--lt-cl)) * (1 - var(--gamut--lt-cl)))' },
    { name: '--gamut--lt-ev', expr: 'srgb calc(alpha * min(1, r * (.92 + var(--gamut--lt-cl) * (.32 - .02 * var(--gamut--lt-cl))) + .05 * var(--gamut--lt-cl) * var(--gamut--lt-cl))) calc(alpha * min(1, g * (1.02 + .04 * var(--gamut--lt-cq)) + .03 * var(--gamut--lt-cq))) calc(alpha * min(1, b * (1.16 + var(--gamut--lt-cl) * (.1 * var(--gamut--lt-cl) - .44)) + .08 * var(--gamut--lt-cq))) / 1' },
  ];
  const kodakEv = [
    { name: '--gamut--lt-sr', expr: '(r * (.15 + .85 * r * (3 - 2 * r)))' },
    { name: '--gamut--lt-sg', expr: '(g * (.15 + .85 * g * (3 - 2 * g)))' },
    { name: '--gamut--lt-sb', expr: '(b * (.15 + .85 * b * (3 - 2 * b)))' },
    { name: '--gamut--lt-kl', expr: '(.299 * r + .587 * g + .114 * b)' },
    { name: '--gamut--lt-ev', expr: 'srgb calc(alpha * clamp(0, .94 * var(--gamut--lt-sr) + .08 * var(--gamut--lt-sg) - .02 * var(--gamut--lt-sb) + .04 * var(--gamut--lt-kl) * (1 - var(--gamut--lt-kl)), 1)) calc(alpha * clamp(0, .03 * var(--gamut--lt-sr) + .96 * var(--gamut--lt-sg) + .01 * var(--gamut--lt-sb), 1)) calc(alpha * clamp(0, -.04 * var(--gamut--lt-sr) + .08 * var(--gamut--lt-sg) + .92 * var(--gamut--lt-sb) + .05 * (1 - var(--gamut--lt-kl)) * (1 - var(--gamut--lt-kl)), 1)) / 1' },
  ];
  const tetraOut = 'color(from var(--gamut--lt-sum) srgb calc(4 * r) calc(4 * g) calc(4 * b) / 1)';
  return new Map([
    ['lut-filmic', compilePartFunction({
      name: 'lut-filmic',
      args: ['--gamut-in'],
      registers: [],
      steps: liveBase,
      outExpr: `color(from var(--gamut--lt-c0) srgb ${chF('r')} ${chF('g')} ${chF('b')} / 1)`,
    }, pool)],
    ['lut-cine', compilePartFunction({
      name: 'lut-cine',
      args: ['--gamut-in'],
      registers: [],
      steps: [...liveBase, ...cineEv, ...liveTetra],
      outExpr: tetraOut,
    }, pool)],
    ['lut-kodak', compilePartFunction({
      name: 'lut-kodak',
      args: ['--gamut-in'],
      registers: [],
      steps: [...liveBase, ...kodakEv, ...liveTetra],
      outExpr: tetraOut,
    }, pool)],
  ]);
}

// General 0-@property arbitrary .cube live-<color> compiler (1D 2-pole rational shaper + censored-LS L^4 3D basis
// evaluated at the 4 Kasson/Sakamoto tetrahedral vertices). Accepts a parsed cube object ({ size, grid }) or .cube text.
export function compileLiveCubeLut(cubeOrText, { name, cls = name ? `.gamut-lut-${name}` : '.gamut-lut-custom', input = '--gamut-in', output = '--gamut-out', prefix = '--gamut--lc-' } = {}) {
  const cube = typeof cubeOrText === 'string' ? parseCubeInline(cubeOrText) : cubeOrText;
  const N = cube.size, N1 = N - 1, step = 1 / N1;
  const fmt = (x, p = 4) => String(+x.toPrecision(p)).replace(/^(-?)0\./, '$1.');
  const at = (r, g, b) => {
    const i = ((r * N + g) * N + b) * 3;
    return [cube.grid[i], cube.grid[i + 1], cube.grid[i + 2]];
  };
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
  const P = (n) => `${prefix}${n}`, V = (n) => `var(${P(n)})`;
  const horner = (a0, a1, a2, a3, a4) =>
    `(${fmt(a0)} + ${V('l')} * (${fmt(a1)} + ${V('l')} * (${fmt(a2)} + ${V('l')} * (${fmt(a3)} + ${V('l')} * ${fmt(a4)}))))`;
  const chExpr = (w) => {
    const p0 = horner(w[0], w[4], w[5], w[6], w[7]);
    const pu = horner(w[1], w[8], w[11], w[14], w[17]);
    const pv = horner(w[2], w[9], w[12], w[15], w[18]);
    const pw = horner(w[3], w[10], w[13], w[16], w[19]);
    return `calc(alpha * clamp(0, ${p0} + ${V('u')} * ${pu} + ${V('v')} * ${pv} + ${V('w')} * ${pw}, 1))`;
  };
  const shCss = (c) => `(${fmt(best.c1[0])} + ${fmt(best.c1[1])} * ${c} + ${fmt(best.c1[2])} / (${c} + ${fmt(best.p1, 3)}) + ${fmt(best.c1[3])} / (${c} + ${fmt(best.p2, 3)}))`;
  const sStr = fmt(step, 6), mStr = fmt(1 - step, 6);
  const css = `${cls} {
  ${P('c0')}: color(from var(${input}) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);
  ${P('r0')}: min(${mStr}, round(down, r, ${sStr}));
  ${P('g0')}: min(${mStr}, round(down, g, ${sStr}));
  ${P('b0')}: min(${mStr}, round(down, b, ${sStr}));
  ${P('fr')}: ((r - ${V('r0')}) * ${N1});
  ${P('fg')}: ((g - ${V('g0')}) * ${N1});
  ${P('fb')}: ((b - ${V('b0')}) * ${N1});
  ${P('hi')}: max(${V('fr')}, ${V('fg')}, ${V('fb')});
  ${P('lo')}: min(${V('fr')}, ${V('fg')}, ${V('fb')});
  ${P('md')}: (${V('fr')} + ${V('fg')} + ${V('fb')} - ${V('hi')} - ${V('lo')});
  ${P('v0')}: color(from ${V('c0')} srgb calc(${V('r0')}) calc(${V('g0')}) calc(${V('b0')}) / calc(1 - ${V('hi')}));
  ${P('v1')}: color(from ${V('c0')} srgb calc(${V('r0')} + ${sStr} * (1 - sign(${V('hi')} - ${V('fr')}))) calc(${V('g0')} + ${sStr} * (1 - sign(${V('hi')} - ${V('fg')}))) calc(${V('b0')} + ${sStr} * (1 - sign(${V('hi')} - ${V('fb')}))) / calc(${V('hi')} - ${V('md')}));
  ${P('v2')}: color(from ${V('c0')} srgb calc(${V('r0')} + ${sStr} * sign(${V('fr')} - ${V('lo')})) calc(${V('g0')} + ${sStr} * sign(${V('fg')} - ${V('lo')})) calc(${V('b0')} + ${sStr} * sign(${V('fb')} - ${V('lo')})) / calc(${V('md')} - ${V('lo')}));
  ${P('v3')}: color(from ${V('c0')} srgb calc(${V('r0')} + ${sStr}) calc(${V('g0')} + ${sStr}) calc(${V('b0')} + ${sStr}) / calc(${V('lo')}));
  ${P('l')}: (.2126 * r + .7152 * g + .0722 * b);
  ${P('u')}: ${shCss('r')};
  ${P('v')}: ${shCss('g')};
  ${P('w')}: ${shCss('b')};
  ${P('ev')}: srgb ${chExpr(coeffs[0])} ${chExpr(coeffs[1])} ${chExpr(coeffs[2])} / 1;
  ${P('sum')}: color-mix(in srgb, color-mix(in srgb, color(from ${V('v0')} ${V('ev')}), color(from ${V('v1')} ${V('ev')})), color-mix(in srgb, color(from ${V('v2')} ${V('ev')}), color(from ${V('v3')} ${V('ev')})));
  ${output}: color(from ${V('sum')} srgb calc(4 * r) calc(4 * g) calc(4 * b) / 1);
}`;
  return { css, size: N, registers: 0 };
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
