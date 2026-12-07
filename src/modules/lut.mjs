// Fontless 1-element 3D `.cube` LUT parts:
//   .lut-filmic   Narkowicz 2016 ACES Filmic tone mapping + sRGB OETF, 17 knots a channel (separable)
//   .lut-cine     Cinematic Teal-Orange film grade, 17³ cube (4-corner Kasson/Sakamoto tetrahedral)
//   .lut-cine-65  the same grade, 65³ cube (4-corner Kasson/Sakamoto tetrahedral)
//   .lut-kodak    Cinema Print Film Emulation with cross-channel dye coupling, 17³ cube (4-corner tetrahedral)
// Each cube evaluates the 4 vertices of the active Kasson/Sakamoto 6-simplex tetrahedron (2 vertices for the
// separable filmic curve) with zero fonts, zero animations, and 1 bare element.
// test/lut-crush-check.mjs holds every 3D cube to exact tetrahedral interpolation of its .cube text.
// Also re-exports `compileTensorLut`, `compileResidualLut`, `makeCubeText`, and `LUT_FORMULAS`.
import {
  compileTensorLut,
  makeCubeText,
  LUT_FORMULAS,
} from '../vendor/v06-tensor-lut.mjs';
import { compileResidualLut, residualLutMarkup } from '../vendor/v07-residual.mjs';
import { compileFamilyClass, compilePartFunction, schedulePartIr } from './part-ir.mjs';

const channels = ['r', 'g', 'b'];
const v = (name, pre = '--gamut--lt-') => `var(${pre}${name})`;
const register = (name, inherits = false) =>
  `@property ${name}{syntax:'<number>';inherits:${inherits};initial-value:0}`;
const outputs = channels.map((c) => `--gamut-lut-out-${c}`);

// The cell of each input: 3 registered <number> input sanitizers (ir, ig, ib) enforce FL5 invalid-input coercion to 0,
// while step size (s = 1/16 or 1/64, exact powers of two), vertex coordinates (r0..b1), and fractional positions (fr..fb) stay unregistered.
function cell(stepVal, pre = '--gamut--lt-') {
  const sExpr = typeof stepVal === 'number' ? String(stepVal) : stepVal;
  const step = typeof stepVal === 'number' ? String(stepVal) : v('s', pre);
  return [
    ...(typeof stepVal === 'number' ? [] : [['s', sExpr]]),
    ...channels.flatMap((c) => {
      const inp = v('i' + c, pre);
      return [
        [`i${c}`, `clamp(0,var(--gamut-lut-${c},0),1)`],
        [`${c}0`, `min(1 - ${step},round(down,${inp},${step}))`],
        [`${c}1`, `${v(c + '0', pre)} + ${step}`],
        [`f${c}`, `(${inp} - ${v(c + '0', pre)}) / ${step}`],
      ];
    }),
  ];
}

const lerp = (t, a, b, pre = '--gamut--lt-') => `${a} + ${v(t, pre)} * (${b} - ${a})`;

// 4-corner Kasson/Sakamoto 6-simplex tetrahedral interpolation (tie-free: on any tie face w1=0 or w2=0 cancels v1/v2).
function tetraRegs(stepVal, weights, pre = '--gamut--lt-') {
  const step = typeof stepVal === 'number' ? String(stepVal) : v('s', pre);
  const fr = v('fr', pre), fg = v('fg', pre), fb = v('fb', pre);
  const hi = v('hi', pre), lo = v('lo', pre), mid = v('l7', pre);
  const b1r = v('b1r', pre), b1g = v('b1g', pre), b1b = v('b1b', pre);
  const b2r = v('b2r', pre), b2g = v('b2g', pre), b2b = v('b2b', pre);
  const [wr, wg, wb] = weights;
  const pt = (bx, by, bz) => [
    `(${v('r0', pre)} + ${step} * ${bx})`,
    `(${v('g0', pre)} + ${step} * ${by})`,
    `(${v('b0', pre)} + ${step} * ${bz})`,
  ];
  const lumaDelta = (bx, by, bz) => `${v('l0', pre)} + ${step} * (${wr} * ${bx} + ${wg} * ${by} + ${wb} * ${bz})`;
  return {
    geomRegs: [
      ['hi', `max(${fr},${fg},${fb})`],
      ['lo', `min(${fr},${fg},${fb})`],
      // Exact median(fr, fg, fb) = fr + fg + fb - hi - lo (avoids 6x fr/fg/fb fanout).
      ['l7', `${fr} + ${fg} + ${fb} - ${hi} - ${lo}`],
      // Tie-free vertex masks: whenever w1 = hi - mid > 0 the argmax is unique (1 - sign(hi - fc));
      // whenever w2 = mid - lo > 0 the argmin is unique (sign(fc - lo)). On any tie, w1=0 or w2=0 cancels that vertex.
      ['b1r', `1 - sign(${hi} - ${fr})`],
      ['b1g', `1 - sign(${hi} - ${fg})`],
      ['b1b', `1 - sign(${hi} - ${fb})`],
      ['b2r', `sign(${fr} - ${lo})`],
      ['b2g', `sign(${fg} - ${lo})`],
      ['b2b', `sign(${fb} - ${lo})`],
      ['w0', `1 - ${hi}`],
      ['w1', `${hi} - ${mid}`],
      ['w2', `${mid} - ${lo}`],
    ],
    lumaRegs: [
      ['l0', `${wr} * ${v('r0', pre)} + ${wg} * ${v('g0', pre)} + ${wb} * ${v('b0', pre)}`],
      ['l1', lumaDelta(b1r, b1g, b1b)],
      ['l2', lumaDelta(b2r, b2g, b2b)],
      ['l3', `${v('l0', pre)} + ${step}`],
      ...['0', '1', '2', '3'].map((k) => [`q${k}`, `(1 - ${v('l' + k, pre)}) * (1 - ${v('l' + k, pre)})`]),
    ],
    bits: { r1: b1r, g1: b1g, b1: b1b, r2: b2r, g2: b2g, b2: b2b },
    pts: [
      [v('r0', pre), v('g0', pre), v('b0', pre)],
      pt(b1r, b1g, b1b),
      pt(b2r, b2g, b2b),
      [v('r1', pre), v('g1', pre), v('b1', pre)],
    ],
    combine: (v0, v1, v2, v3) =>
      `${v('w0', pre)} * (${v0}) + ${v('w1', pre)} * (${v1}) + ${v('w2', pre)} * (${v2}) + ${v('lo', pre)} * (${v3})`,
  };
}

const REG_LUT = new Set(['ir', 'ig', 'ib']);
const numReg = (name, inherits = false) => ({ name, syntax: '<number>', initial: '0', inherits });

function lutFamilyRules(classes, registers, results, { pre = '--gamut--lt-', emitProps = true, emitOutputs = true, emitOut = false } = {}) {
  const sel = classes.map((c) => `.${c}`).join(',');
  const regs = [
    ...(emitProps ? registers.filter(([name]) => REG_LUT.has(name)).map(([name]) => numReg(`${pre}${name}`)) : []),
    ...(emitProps && emitOutputs ? outputs.map((name) => numReg(name, true)) : []),
  ];
  const decls = [
    ...registers.map(([name, value]) => ({ name: `${pre}${name}`, expr: `calc(${value})` })),
    ...outputs.map((name, i) => ({ name, expr: `calc(${results[i]})` })),
    ...(emitOut ? [{ name: '--gamut-out', expr: `color(srgb ${outputs.map((name) => `var(${name})`).join(' ')})` }] : []),
  ];
  return { regs, rule: { selector: sel, decls } };
}

const LUT_STEP_S = '.0625';
const LUT_W = ['var(--gamut--lt-wr)', 'var(--gamut--lt-wg)', 'var(--gamut--lt-wb)'];

function filmicResults() {
  // Exact partial-fraction decomposition of the discrete degree-(3,2) rational minimax fit to the 17 Narkowicz ACES
  // Filmic + sRGB OETF knots (k/16, k=0..16): affine part k0 + k1*x is exact across linear interpolation (k0 + k1*ic),
  // leaving only 2 pole evaluations per endpoint (<= 0.0454/255 max error, tol 0.05/255, 0 pow(), 0 sqrt()).
  const p = (x) => `.731 / (${x} + .5207) - .6183 / (${x} + .2718)`;
  return channels.map((c) => `.871 + .04287 * ${v('i' + c)} + (1 - ${v('f' + c)}) * (${p(v(c + '0'))}) + ${v('f' + c)} * (${p(v(c + '1'))})`);
}

function cineSpec(stepVal, weights = [0.2126, 0.7152, 0.0722]) {
  // q_k = (1 - l_k)² is shared across g, b, and lut-kodak b; blue combines x*(.94 - .12*l^2) + .22*x*q = x*(1.16 + l*(.1*l - .44)).
  const evalAt = (channel, x, k) => {
    const l = v('l' + k), q = v('q' + k);
    return `min(1,${[
      `${x} * (.92 + ${l} * (.32 - .02 * ${l})) + .05 * ${l} * ${l}`,
      `${x} * (1.02 + .04 * ${q}) + .03 * ${q}`,
      `${x} * (1.16 + ${l} * (.1 * ${l} - .44)) + .08 * ${q}`,
    ][channel]})`;
  };
  const t = tetraRegs(stepVal, weights);
  const results = channels.map((_, ch) => t.combine(
    evalAt(ch, t.pts[0][ch], 0),
    evalAt(ch, t.pts[1][ch], 1),
    evalAt(ch, t.pts[2][ch], 2),
    evalAt(ch, t.pts[3][ch], 3),
  ));
  return { t, results };
}

function kodakSpec(weights = [0.299, 0.587, 0.114]) {
  // s0r .. s1b: the print S-curve at the cell's two ends of each channel; shares --gamut--lt- cell, tetra geometry & luma/shadow
  const curve = channels.flatMap((c) => [0, 1].map((end) => {
    const x = v(c + end);
    return [`s${end}${c}`, `${x} * (.15 + .85 * ${x} * (3 - 2 * ${x}))`];
  }));
  const s = (c, end) => v(`s${end}${c}`);
  const d = (c) => v(`d${c}`);
  const diffs = channels.map((c) => [`d${c}`, `${s(c, 1)} - ${s(c, 0)}`]);
  const rBase = ['rk', `.94 * ${s('r', 0)} + .08 * ${s('g', 0)} - .02 * ${s('b', 0)}`];
  const bBase = ['bk', `-.04 * ${s('r', 0)} + .08 * ${s('g', 0)} + .92 * ${s('b', 0)}`];
  const redAt = (delta, k) => `clamp(0,${v('rk')}${delta} + .04 * ${v('l' + k)} * (1 - ${v('l' + k)}),1)`;
  const blueAt = (delta, k) => `clamp(0,${v('bk')}${delta} + .05 * ${v('q' + k)},1)`;
  const rDel = (br, bg, bb) => ` + .94 * ${br}${d('r')} + .08 * ${bg}${d('g')} - .02 * ${bb}${d('b')}`;
  const bDel = (br, bg, bb) => ` - .04 * ${br}${d('r')} + .08 * ${bg}${d('g')} + .92 * ${bb}${d('b')}`;
  // green is a weighted mean of the three curves: never clamped, so it interpolates a channel at a time
  const green = [['r', '.03'], ['g', '.96'], ['b', '.01']]
    .map(([c, weight]) => `${weight} * (${s(c, 0)} + ${v('f' + c)} * ${d(c)})`).join(' + ');
  const t = tetraRegs(0.0625, weights);
  const tRed = t.combine(
    redAt('', 0),
    redAt(rDel(`${t.bits.r1} * `, `${t.bits.g1} * `, `${t.bits.b1} * `), 1),
    redAt(rDel(`${t.bits.r2} * `, `${t.bits.g2} * `, `${t.bits.b2} * `), 2),
    redAt(rDel('', '', ''), 3),
  );
  const tBlue = t.combine(
    blueAt('', 0),
    blueAt(bDel(`${t.bits.r1} * `, `${t.bits.g1} * `, `${t.bits.b1} * `), 1),
    blueAt(bDel(`${t.bits.r2} * `, `${t.bits.g2} * `, `${t.bits.b2} * `), 2),
    blueAt(bDel('', '', ''), 3),
  );
  return { t, curve: [...curve, ...diffs, rBase, bBase], results: [tRed, green, tBlue] };
}

export function lutFilmicPart() {
  const cellRegs = cell(LUT_STEP_S);
  const cellRegDefs = cellRegs.filter(([name]) => REG_LUT.has(name)).map(([name]) => numReg(`--gamut--lt-${name}`));
  const body = lutFamilyRules(['lut-filmic'], [], filmicResults(), { emitProps: false });
  return compileFamilyClass({
    registers: [...cellRegDefs, ...outputs.map((name) => numReg(name, true))],
    rules: [
      {
        selector: '.lut-filmic,.lut-cine,.lut-cine-65,.lut-kodak',
        decls: [
          ...cellRegs.map(([name, value]) => ({ name: `--gamut--lt-${name}`, expr: name === 's' ? value : `calc(${value})` })),
          { name: '--gamut-out', expr: `color(srgb ${outputs.map((name) => `var(${name})`).join(' ')})` },
        ],
      },
      body.rule,
    ],
  });
}

export function lutCinePart() {
  const { t, results } = cineSpec(LUT_STEP_S, LUT_W);
  const body = lutFamilyRules(['lut-cine', 'lut-cine-65'], [], results, { emitProps: false, emitOutputs: false });
  return compileFamilyClass({
    registers: [],
    rules: [
      {
        selector: '.lut-cine,.lut-cine-65,.lut-kodak',
        decls: [
          { name: '--gamut--lt-wr', expr: '.2126' },
          { name: '--gamut--lt-wg', expr: '.7152' },
          { name: '--gamut--lt-wb', expr: '.0722' },
          ...t.geomRegs.map(([name, value]) => ({ name: `--gamut--lt-${name}`, expr: `calc(${value})` })),
          ...t.lumaRegs.map(([name, value]) => ({ name: `--gamut--lt-${name}`, expr: `calc(${value})` })),
        ],
      },
      body.rule,
      { selector: '.lut-cine-65', decls: [{ name: '--gamut--lt-s', expr: '.015625' }] },
    ],
  });
}

export function lutKodakPart() {
  const { curve, results } = kodakSpec();
  const body = lutFamilyRules(['lut-kodak'], curve, results, { emitProps: false, emitOutputs: false });
  return compileFamilyClass({
    registers: [],
    rules: [{
      selector: '.lut-kodak',
      decls: [
        { name: '--gamut--lt-wr', expr: '.299' },
        { name: '--gamut--lt-wg', expr: '.587' },
        { name: '--gamut--lt-wb', expr: '.114' },
        ...body.rule.decls,
      ],
    }],
  });
}

// Single-element markup for any built-in fontless LUT (set residual:true for compileResidualLut's font-page markup).
export function lutMarkup(name, { id = '', r = 0.5, g = 0.5, b = 0.5, inner = '', residual = false } = {}) {
  if (residual) return residualLutMarkup(name, { id, r, g, b, inner });
  const idAttr = id ? ` id="${id}"` : '';
  return `<div${idAttr} class="gamut-lut-${name}" style="--gamut-lut-r:${r};--gamut-lut-g:${g};--gamut-lut-b:${b}">${inner}</div>`;
}

// Direct @function compilation for all 3 built-in 17³ LUT parts sharing filmicResults(), cineSpec(0.0625), kodakSpec().
export function lutDirectFunctions(pool) {
  const pre = '--gamut--lt-';
  const args = ['--gamut-lut-r', '--gamut-lut-g', '--gamut-lut-b'];
  const buildFn = (name, regList, results) => {
    const regs = regList
      .filter(([k]) => REG_LUT.has(k))
      .map(([k]) => numReg(`${pre}${k}`));
    const steps = [
      ...regList.map(([k, val]) => ({ name: `${pre}${k}`, expr: `calc(${val})` })),
      ...channels.map((c, i) => ({ name: `${pre}o${c}`, expr: `calc(${results[i]})` })),
    ];
    return compilePartFunction(schedulePartIr({
      name,
      args,
      registers: regs,
      steps,
      outExpr: `color(srgb ${channels.map((c) => `var(${pre}o${c})`).join(' ')})`,
    }), pool);
  };

  const cell16 = cell(0.0625);
  const cine = cineSpec(0.0625);
  const kodak = kodakSpec();

  return new Map([
    ['lut-filmic', buildFn('lut-filmic', cell16, filmicResults())],
    ['lut-cine', buildFn('lut-cine', [...cell16, ...cine.t.geomRegs, ...cine.t.lumaRegs], cine.results)],
    ['lut-kodak', buildFn('lut-kodak', [...cell16, ...kodak.t.geomRegs, ...kodak.curve, ...kodak.t.lumaRegs], kodak.results)],
  ]);
}

export { compileTensorLut, compileResidualLut, makeCubeText, LUT_FORMULAS };
