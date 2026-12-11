// Typed Color-Math DAG Bundle for `contrast` (all 13 parts of `dist/contrast.css`).
//
// Single-source typed DAG compiler for the entire `contrast` bundle:
//   Bank `o` (--gamut-out):  brand-repair, cvd-sim, daltonize, crisp
//   Bank `t` (disjoint):     readable-text, contrast-color, contrast-score, apca-text,
//                            wcag-cvd, theme-solve, palette-solve, system, ramp
//
// Shared DAG combinators:
//   - WCAG 2 relative luminance + 4-observer Machado 2009 CVD matrices
//   - APCA W3 0.0.98G-4g luminance (hardware srgb transfer + 5-gamut monotone Horner cubic EOTF)
//   - Shared 4-observer srgb-linear ray solver (apca-text + wcag-cvd)
//   - Bank-o (`--gamut--v*`, `--gamut--rb-o`) vs Bank-t (`--gamut--t*`, `--gamut--rb-t`) isolation
// SPDX-License-Identifier: MIT

import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { Dag } from '../ir.mjs';
import { sharedBankSlots } from '../../bundle-abi.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { evalDag, parseColor } from '../eval-js.mjs';
import { buildReadableTextDag } from '../pilots.mjs';
import {
  APPLE_SYSTEM_FONT,
  IF_SUPPORTS,
  NOT_IF_SUPPORTS,
  MACHADO_MATRICES as MACHADO,
  WCAG_WEIGHTS,
  APCA_SOFT_CLAMP,
} from '../../common.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from '../../cam16-fit-hw.mjs';
import { LINEAR_TO_XYZ } from '../../active-set-gma.mjs';
import { DALTONIZE_DELTA } from '../../daltonize.mjs';
import { PALETTE_ANCHORS } from '../../palette-solve.mjs';
import { SEMANTIC_ANCHORS } from '../../design-system.mjs';
import { RAMP_STOPS } from '../../ramp.mjs';

export const CONTRAST_PARTS = Object.freeze([
  'readable-text',
  'contrast-color',
  'contrast-score',
  'apca-text',
  'wcag-cvd',
  'brand-repair',
  'theme-solve',
  'cvd-sim',
  'daltonize',
  'crisp',
  'palette-solve',
  'system',
  'ramp',
]);

export const BANK_O_PARTS = new Set(['brand-repair', 'cvd-sim', 'daltonize', 'crisp']);
export const BANK_T_PARTS = new Set([
  'readable-text',
  'contrast-color',
  'contrast-score',
  'apca-text',
  'wcag-cvd',
  'theme-solve',
  'palette-solve',
  'system',
  'ramp',
]);

const RGB = ['r', 'g', 'b'];
const OBSERVERS = [null, MACHADO.protan, MACHADO.deutan, MACHADO.tritan];
const APCA_DIV = +(1 / (10 ** 2.4)).toPrecision(6);
const APCA_SCALE = 6.30957e-8; // 1000^-2.4
const BLACK_POW57 = +(APCA_SOFT_CLAMP.blackY ** 0.57).toFixed(10);
const ZCAM_BB_EXP = 1.2607;

// ---- Shared Typed DAG Combinators ----

// Force CSS Color 4 §4.4 missing (`none`) -> 0 coercion via `zeroNone` (`calc(ch + 0)`).
const coerceNone = (d, chName) => d.zeroNone(chName);

const clamp01 = (d, x) => d.clamp(0, x, 1);

const wcagDot = (d, weights = WCAG_WEIGHTS) =>
  d.add(
    d.mul(typeof weights[0] === 'number' ? d.num(weights[0], 5) : weights[0], d.ch('r')),
    d.mul(typeof weights[1] === 'number' ? d.num(weights[1], 5) : weights[1], d.ch('g')),
    d.mul(typeof weights[2] === 'number' ? d.num(weights[2], 5) : weights[2], d.ch('b')),
  );

// Wide-gamut (--gamut-target: display-p3 | rec2020) linear RGB matrices & luminance weights.
const mul3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const inv3 = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [C / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
};
const X2S_CONTRAST = inv3(LINEAR_TO_XYZ.srgb);
const WIDE_SPECS = Object.fromEntries(['display-p3', 'rec2020'].map((dest) => {
  const OUT = mul3(X2S_CONTRAST, LINEAR_TO_XYZ[dest]);
  const IN = inv3(OUT);
  const Y = LINEAR_TO_XYZ[dest][1];
  return [dest, { IN, OUT, Y }];
}));

function makeWideTargetCtx(d) {
  const selNum = (srgbV, p3V, r20V, sf = 4) => d.select([
    { cond: { kind: 'style', prop: '--gamut-target', value: 'display-p3' }, value: d.num(+p3V.toFixed(sf), sf + 1) },
    { cond: { kind: 'style', prop: '--gamut-target', value: 'rec2020' }, value: d.num(+r20V.toFixed(sf), sf + 1) },
  ], d.num(srgbV, sf + 1));
  const y = [0, 1, 2].map((i) => selNum(WCAG_WEIGHTS[i], WIDE_SPECS['display-p3'].Y[i], WIDE_SPECS.rec2020.Y[i], 4));
  const inM = [0, 1, 2].map((r) => [0, 1, 2].map((c) => selNum(r === c ? 1 : 0, WIDE_SPECS['display-p3'].IN[r][c], WIDE_SPECS.rec2020.IN[r][c], 4)));
  const outM = [0, 1, 2].map((r) => [0, 1, 2].map((c) => selNum(r === c ? 1 : 0, WIDE_SPECS['display-p3'].OUT[r][c], WIDE_SPECS.rec2020.OUT[r][c], 4)));
  const matRow = (row) => d.add(d.mul(row[0], 'r'), d.mul(row[1], 'g'), d.mul(row[2], 'b'));
  const inChannels = inM.map(row => clamp01(d, matRow(row)));
  const outChannels = outM.map(matRow);
  // Select the target matrix once as a three-channel CSS substitution. This
  // keeps sRGB's identity path free of the eighteen wide-gamut coefficients.
  d.meta.fnChannelTuples = [
    { channels: inChannels, choices: [WIDE_IN_BASE, WIDE_IN_P3, WIDE_IN_R20] },
    { channels: outChannels, choices: [WIDE_OUT_BASE, WIDE_OUT_P3, WIDE_OUT_R20] },
  ].map(({ channels, choices: [fallback, p3, rec] }) => ({
    space: 'srgb-linear', channels,
    value: `if(style(--gamut-target: display-p3): ${p3}; style(--gamut-target: rec2020): ${rec}; else: ${fallback})`,
  }));
  const linClamp = (src, alpha = 1) => d.rel(src, 'srgb-linear', inChannels, alpha);
  const toSrgbLin = (src, alpha = 'alpha') => d.rel(src, 'srgb-linear', outChannels, alpha);
  const toOut = (src) => {
    const wide = toSrgbLin(src, 1);
    const srgb = d.rel(wide, 'srgb', RGB.map((c) => clamp01(d, d.ch(c))), 1);
    return d.select([
      { cond: { kind: 'style', prop: '--gamut-target', value: 'display-p3' }, value: wide },
      { cond: { kind: 'style', prop: '--gamut-target', value: 'rec2020' }, value: wide },
    ], srgb);
  };
  return { y, selNum, linClamp, toSrgbLin, toOut };
}

// 2-tangent convex envelope of APCA soft black clamp y + max(0, 0.022 - y)^1.414
// (strictly >= 0.00448 everywhere so downstream pow() is interval-safe).
const apcaSoften = (d, y) =>
  d.max(
    d.num(0.00448, 5),
    y,
    d.add(d.num(0.00448, 5), d.mul(d.num(0.741, 4), y)),
    d.add(d.num(0.00348, 5), d.mul(d.num(0.83, 3), y)),
  );

const apcaLinRaw = (d, y) =>
  d.max(0, d.sub(y, d.mul(d.num(0.2618, 4), d.max(0, d.sub(d.num(0.022, 4), y)))));

// Machado 2009 linear-RGB perturbation: c_i + sev * sum_j (M_ij - delta_ij) * c_j.
// For wide targets (--gamut-target: display-p3 | rec2020), converts src -> srgb-linear via `toSrgbLin`
// (shared across all 3 observers when `srgbSrc` is passed), applies the fixed sRGB Machado matrix
// (zero conjugated per-gamut matrices!), and maps back + clamps into target linear RGB via `linClamp`.
function machadoObserver(d, srcRef, mat, sevRef, { clamp = true, alpha = 'alpha', wideCtx = null, srgbSrc = null } = {}) {
  if (!mat) return srcRef;
  const baseSrc = wideCtx ? (srgbSrc ?? wideCtx.toSrgbLin(srcRef, alpha)) : srcRef;
  const chs = mat.map((row, i) => {
    const terms = [];
    for (let j = 0; j < 3; j++) {
      const diag = i === j ? 1 : 0;
      const dS = +(row[j] - diag).toFixed(5);
      if (Math.abs(dS) < 1e-12) continue;
      terms.push(d.mul(d.num(dS, 6), d.ch(RGB[j])));
    }
    const expr = terms.length ? d.add(d.ch(RGB[i]), d.mul(sevRef, d.add(...terms))) : d.ch(RGB[i]);
    return !wideCtx && clamp ? clamp01(d, expr) : expr;
  });
  const sim = d.rel(baseSrc, 'srgb-linear', chs, alpha);
  return wideCtx ? wideCtx.linClamp(sim, alpha) : sim;
}

// 4-observer luminance vectors [y012 (normal, protan, deutan), y3 (tritan)] in srgb-linear.
// Uses native srgb -> srgb-linear transfer on `clamp(0, 1055*c - 0.055, 1054.945)` for exact c^2.4 * 1000^2.4 (0 pow()).
function obs4Luminances(d, srcRef, sevRef, { apca = true, soft = false, pin = false, tag = 'y', wideCtx = null } = {}) {
  const sp = 'srgb-linear';
  const weights = wideCtx ? wideCtx.y : WCAG_WEIGHTS;
  const yExpr = apca ? d.mul(wcagDot(d, weights), d.num(APCA_SCALE, 6)) : wcagDot(d, weights);
  const masks = [
    [yExpr, null, 0],
    [null, yExpr, 0],
    [null, null, d.mul(2, yExpr)],
    [yExpr, 0, 0],
  ];
  const srgbSrc = wideCtx ? wideCtx.toSrgbLin(srcRef, 1) : null;
  const obsNodes = OBSERVERS.map((m, i) => {
    const o = m ? machadoObserver(d, srcRef, m, sevRef, { clamp: true, alpha: 1, wideCtx, srgbSrc }) : srcRef;
    const enc = apca
      ? d.rel(o, 'srgb', RGB.map((c) => d.clamp(0, d.sub(d.mul(1055, d.ch(c)), d.num(0.055, 4)), d.num(1054.945, 7))), 1)
      : o;
    return d.rel(enc, sp, masks[i], 1);
  });
  const pair = [d.mix(sp, d.mix(sp, obsNodes[0], obsNodes[1]), obsNodes[2]), obsNodes[3]];
  return pair.map((node, i) => {
    // The single tritan luminance has zero green and blue before softening.
    const out = soft ? d.rel(node, sp, RGB.map((c, lane) =>
      i === 1 && lane > 0 ? apcaSoften(d, d.num(0)) : apcaSoften(d, d.ch(c))), 1) : node;
    return pin ? d.pin(out, { name: `${tag}${i}`, reason: `obs4-lum-${tag}${i}` }) : out;
  });
}

// Pack 3 scalar expressions from 3 sources into one opaque srgb-linear triple.
function packTriple(d, items, sp = 'srgb-linear') {
  const a = d.rel(items[0].src, sp, [items[0].val, null, 0], 1);
  const b = d.rel(items[1].src, sp, [null, items[1].val, 0], 1);
  const c = d.rel(items[2].src, sp, [null, null, d.mul(2, items[2].val)], 1);
  return d.mix(sp, d.mix(sp, a, b), c);
}

function joinLanes(d, a, aLanes, b, bLanes, sp = 'srgb-linear') {
  return d.mix(sp, d.rel(a, sp, aLanes, 1), d.rel(b, sp, bLanes, 1));
}

function rangeOf4(d, [three, one], sp = 'srgb-linear') {
  return d.mix(
    sp,
    d.rel(three, sp, [d.min('r', 'g', 'b'), d.max('r', 'g', 'b'), null], 1),
    d.rel(one, sp, [null, null, 'r'], 1),
  );
}

function worstOf4(d, [three, one], sp = 'srgb-linear') {
  return joinLanes(d, three, [d.min('r', 'g', 'b'), null, 0], one, [null, 'r', 0], sp);
}

const apcaBar = (d, target) =>
  d.div(d.max(10, d.add(target, d.num(2.7, 3))), 114);

// Shared 4-observer APCA half-polarity vectors:
//   d = 0.5 * (yB^0.56 - yF^0.57), l = 0.5 * (yF^0.62 - yB^0.65)
function apcaPolarityVecs(d, yF, yB) {
  const sp = 'srgb-linear';
  const powers = (src, exponent, lanes, negate) => d.rel(src, sp, RGB.map((channel, i) => {
    if (negate && i >= lanes) return 0;
    const p = d.pow(d.max(0, d.ch(channel)), d.num(exponent, 3));
    return negate ? d.neg(p) : p;
  }), negate ? 1 : d.num(exponent / 2, 4));
  const delta = (a, b, expA, expB, lanes) =>
    d.mix(sp, powers(a, expA, lanes, false), powers(b, expB, lanes, true));
  return {
    d3: delta(yB[0], yF[0], 0.56, 0.57, 3),
    l3: delta(yF[0], yB[0], 0.62, 0.65, 3),
    d1: delta(yB[1], yF[1], 0.56, 0.57, 1),
    l1: delta(yF[1], yB[1], 0.62, 0.65, 1),
  };
}

function apcaPreserveFromVecs(d, { d3, d1, l3, l1 }, q, want) {
  const sp = 'srgb-linear';
  const pass = (ch) => d.add(d.sign(d.sub(d.mul(2, d.ch(ch)), q)), 1);
  const both3 = d.mix(sp, d.rel(d3, sp, RGB.map(pass), 1), d.rel(l3, sp, RGB.map(pass), 1));
  const both1 = d.mix(sp, d.rel(d1, sp, [pass('r'), 0, 0], 1), d.rel(l1, sp, [pass('r'), 0, 0], 1));
  return d.rel(
    joinLanes(d, both3, [d.sign(d.min('r', 'g', 'b')), null, 0], both1, [null, d.sign('r'), 0], sp),
    sp,
    [d.sub(1, d.mul(d.sub(1, d.min('r', 'g')), d.pos(want))), 0, 0],
    1,
  );
}

// APCA inverse-power + linear-toe target luminance from pole alpha in {0.5, 1.0}.
function apcaAimFromPole(d, srcWithPoleAlpha, q, lanes = 3) {
  const sp = 'srgb-linear';
  // A threshold may reference relative-color channels. Evaluate it on the
  // powered background, whose alpha encodes half the background exponent.
  const halfPower = d.add(d.num(0.235, 4), d.mul(d.num(0.09, 3), 'alpha'));
  const bgPower = d.mul(2, halfPower);
  const powered = d.rel(srcWithPoleAlpha, sp, RGB.map(c =>
    d.pow(d.max(0, d.ch(c)), bgPower)), halfPower);
  const direction = d.sign(d.sub('alpha', 0.3));
  const exponent = d.sub(d.num(1.6836, 5), d.mul(d.num(0.0708, 4), direction));
  const active = fn => RGB.map((c, i) => i < lanes ? fn(c) : 0);
  const aimed = d.rel(powered, sp, active(c => d.pow(d.max(0, d.add(d.ch(c), d.mul(direction, q))), exponent)),
    d.add(0.75, d.mul(0.25, direction)));
  return d.rel(aimed, sp, active(c => apcaLinRaw(d, d.ch(c))), 'alpha');
}

function apcaPole(d, ys, q, { pinPole = true, wantHard = false, pinExt = false } = {}) {
  const sp = 'srgb-linear';
  const extRaw = d.rel(rangeOf4(d, ys, sp), sp, [d.min('r', 'b'), d.max('g', 'b'), 0], 1);
  const ext = wantHard && pinExt ? d.pin(extRaw, { name: 'ext', reason: 'apca-ext' }) : extRaw;
  const backgroundSum = d.add(d.pow(d.max(0, 'r'), 0.56), d.pow(d.max(0, 'g'), 0.65));
  const pCol = d.rel(ext, sp, [d.pos(d.sub(d.num(1 + BLACK_POW57, 6), backgroundSum)), 0, 0], 1);
  if (!wantHard) return pinPole ? d.pin(pCol, { name: 'pole', reason: 'apca-pole' }) : pCol;
  const extP = d.mix(sp, d.rel(ext, sp, ['r', 'g', null], 1), d.rel(pCol, sp, [null, null, 'r'], 1));
  const hardIn = d.rel(extP, sp, [d.add('r', d.mul('b', d.sub('g', 'r'))), 0, 0], d.add(0.5, d.mul(0.5, 'b')));
  const raw = apcaAimFromPole(d, hardIn, q);
  const okPole = d.rel(d.rel(raw, sp, ['r', 'r', 'r'], 'alpha'), 'oklab', ['l', d.sub(d.mul(2, 'alpha'), 1), 0], 1);
  return pinPole ? d.pin(okPole, { name: 'pole', reason: 'apca-hard-pole' }) : okPole;
}

// Shared 4-observer linear-ray contrast solver kernel (used by BOTH apca-text and wcag-cvd).
function solveLinearRay(d, seed, pole, limits, keepOrFn, sevRef, uRegName = 'off', wideCtx = null) {
  const sp = 'srgb-linear';
  const weights = wideCtx ? wideCtx.y : WCAG_WEIGHTS;
  const w0 = typeof weights[0] === 'number' ? d.num(weights[0], 5) : weights[0];
  const w1 = typeof weights[1] === 'number' ? d.num(weights[1], 5) : weights[1];
  const w2 = typeof weights[2] === 'number' ? d.num(weights[2], 5) : weights[2];
  const readDir = d.sub(d.mul(2, 'alpha'), 1);
  const flipCh = (c) => d.add(d.ch(c), d.mul(readDir, d.sub(1, d.mul(2, d.ch(c)))));
  const pd = d.rel(pole, sp, [null, null, null], d.add(0.5, d.mul(0.5, 'r')));
  const seedFlipped = d.rel(d.mix(sp, d.rel(seed, sp, RGB, null), pd), sp, RGB.map(flipCh), 1);
  const halfOff = d.pin(d.rel(seedFlipped, sp, [d.mul(0.5, 'r'), d.mul(0.5, 'g'), d.mul(0.5, 'b')], 1), {
    name: 'offx',
    reason: 'ray-half-offset',
  });

  const aSlope = wcagDot(d, weights);
  const bSlope = d.add(d.mul(w1, 'g'), d.mul(w2, 'b'));
  const halfOffSrgb = wideCtx ? wideCtx.toSrgbLin(halfOff, 1) : null;
  const yqs = OBSERVERS.map((m, i) => {
    const o = m ? machadoObserver(d, halfOff, m, sevRef, { clamp: true, alpha: 1, wideCtx, srgbSrc: halfOffSrgb }) : halfOff;
    const qNode = d.rel(o, sp, [aSlope, bSlope, null], 1);
    return i > 0 ? d.pin(qNode, { name: `q${i}`, reason: `ray-q${i}` }) : qNode;
  });

  const keepNode = typeof keepOrFn === 'function' ? keepOrFn(yqs) : keepOrFn;

  const candidates = yqs.map((yq, i) => {
    const bSrc = i < 3 ? limits[0] : limits[1];
    const bLane = i < 3 ? RGB[i] : 'r';
    const both = d.mix(sp, yq, d.rel(bSrc, sp, [null, null, bLane], 1));
    const uCand = d.clamp(
      0,
      d.max(
        d.div('b', d.max(d.num(1e-6, 6), d.mul(2, 'r'))),
        d.div(d.sub('b', w0), d.max(d.num(1e-6, 6), d.mul(2, 'g'))),
      ),
      1,
    );
    return { src: both, val: uCand };
  });

  const u012 = packTriple(d, candidates.slice(0, 3), sp);
  const uTriple = packTriple(d, [
    { src: u012, val: d.min('r', 'g', 'b') },
    candidates[3],
    { src: keepNode, val: 'r' },
  ], sp);
  const uPin = d.pin(d.rel(uTriple, sp, [d.max(d.min('r', 'g'), 'b'), 0, 0], 1), {
    name: uRegName,
    reason: 'ray-retain-u',
  });

  const uB = d.rel(uPin, sp, [null, null, 'r'], 1);
  const rg = d.rel(d.mix(sp, d.rel(halfOff, sp, ['r', 'g', null], 1), uB), sp, [d.mul(2, 'r', 'b'), d.mul(2, 'g', 'b'), null], 1);
  const bl = d.rel(d.mix(sp, d.rel(halfOff, sp, ['b', null, null], 1), uB), sp, [null, null, d.mul(2, 'r', 'b')], 1);
  const scaled = d.mix(sp, rg, bl);
  const unflipped = d.rel(d.mix(sp, d.rel(scaled, sp, RGB, null), pd), sp, RGB.map(flipCh), 1);
  return wideCtx ? wideCtx.toOut(unflipped) : d.rel(unflipped, 'srgb', RGB.map((c) => clamp01(d, d.ch(c))), 1);
}

// Self-masked binary bit readback CSS generator (Chrome `if()` + WebKit/Firefox `@container style()`).
function buildBitReadbackCss({ selector, prop, space, probePrefix, bitPrefix, specs }) {
  const chs = space.startsWith('xyz') ? 'x y z' : 'r g b';
  const probeHead = probePrefix ? `var(${probePrefix})` : `var(${prop}) ${space} ${chs}`;
  const ifDecls = [];
  const childCalcDecls = [];
  const containerRules = [];
  const fmtScale = (s) => (s === 1 ? '' : `${String(+s.toPrecision(7)).replace(/^(-?)0\./, '$1.')} * `);

  for (const { outProp, bits, min = 0, max, chExpr, formatExpr } of specs) {
    const levels = (1 << bits) - 1;
    const span = max !== undefined ? max - min : null;
    const scaleStr = span === null ? '' : `${span} / ${levels} * `;
    const base = min === 0 ? '' : `${min} + `;
    const wrap = (sum) => (formatExpr ? `calc(${formatExpr(`(${sum})`)})` : `calc(${base}${scaleStr}(${sum}))`);
    const ifTerms = [];
    const childTerms = [];
    for (let k = 0; k < bits; k++) {
      const w = 1 << k;
      const bit = k === 0
        ? `mod(${chExpr}, 2)`
        : (k === bits - 1 && !bitPrefix)
          ? `calc(${chExpr} - ${w - 1})`
          : `calc(mod(${chExpr}, ${w * 2}) - ${w - 1})`;
      const cond = `style(${prop}: color(from ${probeHead} / ${bit}))`;
      const bitVar = `${bitPrefix}-${chExpr}${k}`;
      ifTerms.push(`if(${cond}: ${w}; else: 0)`);
      childTerms.push(`var(${bitVar}, 0)`);
      containerRules.push(`    @container ${cond} { ${bitVar}: ${w}; }`);
    }
    ifDecls.push({ outProp, expr: wrap(ifTerms.join(' + ')) });
    childCalcDecls.push(`${outProp}: ${wrap(childTerms.join(' + '))};`);
  }

  const hostProbeRule = probePrefix ? `${selector} { ${probePrefix}: var(${prop}) ${space} ${chs}; }` : '';
  const containerBlock = `${NOT_IF_SUPPORTS} {\n  ${selector} > :not(${selector}) {\n    ${childCalcDecls.join(' ')}\n${containerRules.join('\n')}\n  }\n}`;
  const ifBlock = `${IF_SUPPORTS} {\n  ${selector} { ${ifDecls.map((d) => `${d.outProp}: ${d.expr};`).join(' ')} }\n}`;
  return { ifDecls, hostProbeRule, ifBlock, containerBlock };
}

// Add standard CVD one-hot tokens to `:root`
function addCvdRootTokens(d) {
  const protan = d.color('srgb-linear', [1, 0, 0], 1);
  const deutan = d.color('srgb-linear', [0, 1, 0], 1);
  const tritan = d.color('srgb-linear', [0, 0, 1], 1);
  d.addRootToken('--gamut-protan', protan);
  d.addRootToken('--gamut-deutan', deutan);
  d.addRootToken('--gamut-tritan', tritan);
  return { protan, deutan, tritan };
}

// ============================================================================
// PART 1: readable-text (Bank t)
// ============================================================================
function makeReadableTextEntry() {
  const dag = buildReadableTextDag();
  dag.meta.bank = 't';
  return {
    dag,
    scheduleOpts: { strictIntervals: false, strictSymbolic: true },
    clsOpts: {
      selector: '.gamut-readable-text',
      prefix: '--gamut--tr-',
      publicRegisters: [{ name: '--gamut-text', syntax: '<color>', inherits: true, initial: 'black' }],
    },
    fnOpts: {
      fnName: '--gamut-readable-text',
      normalizeHue: APPLE_SYSTEM_FONT,
      outProp: '--gamut-text',
      args: ['--gamut-bg', '--gamut-ratio', '--gamut-readable-from none', '--gamut-readable-to none'],
      fallback: 'black',
    },
  };
}

// ============================================================================
// PART 2: contrast-color (Bank t)
// ============================================================================
function makeContrastColorEntry() {
  const d = new Dag('contrast-color');
  d.meta.bank = 't';
  const CC = 6;
  const canvasRaw = d.raw('Canvas', {
    kind: 'color',
    symbolic: false,
    jsEval: (env) => parseColor(env.canvas ?? 'white'),
  });
  const bgIn = d.input('--gamut-bg', { kind: 'color', fallback: canvasRaw, noneSafe: true, symbolic: true });
  const ratioIn = d.input('--gamut-ratio', { kind: 'num', defaultVal: -1, range: [-Infinity, Infinity] });

  // Cascading candidate fallbacks: c1 falls back through try1..6 -> white; c2..6 fall back through try1..6 -> black.
  let fbW = d.input('--gamut-try-6', { kind: 'color', defaultVal: 'white', noneSafe: true, symbolic: false });
  let fbB = d.input('--gamut-try-6', { kind: 'color', defaultVal: 'black', noneSafe: true, symbolic: false });
  for (let j = CC - 1; j >= 1; j--) {
    fbW = d.input(`--gamut-try-${j}`, { kind: 'color', fallback: fbW, noneSafe: true, symbolic: false });
    fbB = d.input(`--gamut-try-${j}`, { kind: 'color', fallback: fbB, noneSafe: true, symbolic: false });
  }
  const zero = (x) => d.rel(x, 'srgb', [coerceNone(d, 'r'), coerceNone(d, 'g'), coerceNone(d, 'b')], coerceNone(d, 'alpha'));
  const cands = [zero(fbW)];
  for (let k = 2; k <= CC; k++) {
    cands.push(zero(d.input(`--gamut-try-${k}`, { kind: 'color', fallback: fbB, noneSafe: true, symbolic: false })));
  }

  // Validate --gamut-ratio in pinned <color> register: x = 0 if unset/negative/invalid, else max(0, ratio) + 1 >= 1.
  const rt = d.pin(
    d.color('xyz-d65', [d.mul(d.ge0(ratioIn), d.add(d.max(0, ratioIn), 1)), 0, 0], 1),
    { name: 'rt', initial: 'transparent', reason: 'fl5-ratio-guard' },
  );

  // Composite bg over Canvas in sRGB (opaque pinned barrier `b`).
  const bgComp = d.mix(
    'srgb',
    zero(bgIn),
    d.mix('srgb', d.rel(canvasRaw, 'srgb', RGB, null), d.rel(bgIn, 'srgb', [null, null, null], d.sub(1, 'alpha'))),
  );
  const bPin = d.pin(d.rel(bgComp, 'srgb', RGB, 1), { name: 'b', reason: 'bg-over-canvas' });
  const lyExpr = d.add(d.max(0, 'y'), d.num(0.05, 4));
  const lb = d.rel(bPin, 'xyz-d65', [null, lyExpr, null], null);

  // White/black fallback candidate
  const lbRt = d.mix('xyz-d65', lb, d.rel(rt, 'xyz-d65', ['x', null, null], null));
  const ge = (a, b) => d.clamp(0, d.add(d.sign(d.sub(a, b)), 1), 1);
  const wCond = ge(
    d.div(d.max(d.num(1.05, 4), 'y'), d.max(d.num(0.05, 4), d.min(d.num(1.05, 4), 'y'))),
    d.min(d.mul(20, 'y'), d.add(d.max(1, d.sub('x', 1)), d.mul(9999, d.sub(1, d.sign('x'))))),
  );
  const wb = d.rel(d.rel(lbRt, 'xyz-d65', [null, null, null], wCond), 'srgb', ['alpha', 'alpha', 'alpha'], 1);
  const allT = [...cands, wb];

  const overB = (top) =>
    d.mix('srgb', top, d.mix('srgb', d.rel(bPin, 'srgb', RGB, null), d.rel(top, 'srgb', [null, null, null], d.sub(1, 'alpha'))));
  const crMix = (k) => d.mix('xyz-d65', d.rel(overB(allT[k]), 'xyz-d65', [lyExpr, null, null], null), lb);
  const crExpr = d.div(d.max('x', 'y'), d.max(d.num(0.05, 4), d.min('x', 'y')));
  const pack2 = (k0, tag) => d.pin(
    d.mix(
      'xyz-d65',
      d.rel(crMix(k0), 'xyz-d65', [crExpr, null, 0], 1),
      d.rel(crMix(k0 + 1), 'xyz-d65', [null, crExpr, 0], 1),
    ),
    { name: tag, reason: `cc-ratios-${tag}` },
  );
  const d1 = pack2(0, 'd1');
  const d2 = pack2(2, 'd2');
  const d3 = pack2(4, 'd3');

  // Max of 6 ratios -> threshold z (target when rt.x > 0, else max*(1 - 1e-5))
  const m12 = d.mix('xyz-d65', d.rel(d1, 'xyz-d65', [d.max('x', 'y'), null, 0], 1), d.rel(d2, 'xyz-d65', [null, d.max('x', 'y'), 0], 1));
  const m123 = d.rel(d.mix('xyz-d65', m12, d.rel(d3, 'xyz-d65', [null, null, d.mul(2, d.max('x', 'y'))], 1)), 'xyz-d65', [d.max('x', 'y', 'z'), null, 0], 1);
  const th = d.rel(
    d.mix('xyz-d65', m123, d.rel(rt, 'xyz-d65', [null, 'x', 0], 1)),
    'xyz-d65',
    [
      null,
      null,
      d.sub(
        d.add('x', d.mul(d.sign('y'), d.sub(d.max(1, d.sub('y', 1)), 'x'))),
        d.mul(d.sub(1, d.sign('y')), d.num(1e-5, 5), 'x'),
      ),
    ],
    null,
  );

  // Pack 6 pass bits into 3 exact 2-bit xyz-d65 channels: x = p1 + 2*p2, y = p3 + 2*p4, z = p5 + 2*p6
  const pb = d.add(ge('x', 'z'), d.mul(2, ge('y', 'z')));
  const gPair = (dn, chs) => d.rel(d.mix('xyz-d65', d.rel(dn, 'xyz-d65', ['x', 'y', null], null), th), 'xyz-d65', chs, 1);
  const pPin = d.pin(
    d.mix(
      'xyz-d65',
      d.mix('xyz-d65', gPair(d1, [pb, null, 0]), gPair(d2, [null, pb, 0])),
      gPair(d3, [null, null, d.mul(2, pb)]),
    ),
    { name: 'p', reason: 'cc-pass-bits' },
  );

  const winAlpha = [
    d.mod('x', 2),
    d.sub(d.sign('x'), d.mod('x', 2)),
    d.mul(d.sub(1, d.sign('x')), d.mod('y', 2)),
    d.mul(d.sub(1, d.sign('x')), d.sub(d.sign('y'), d.mod('y', 2))),
    d.mul(d.sub(1, d.sign(d.add('x', 'y'))), d.mod('z', 2)),
    d.mul(d.sub(1, d.sign(d.add('x', 'y'))), d.sub(d.sign('z'), d.mod('z', 2))),
    d.sub(1, d.sign(d.add('x', 'y', 'z'))),
  ];
  const leaf = (k) => d.rel(
    d.mix(
      'srgb',
      allT[k],
      d.rel(d.rel(pPin, 'xyz-d65', [0, 0, 0], winAlpha[k]), 'srgb', [null, null, null], 'alpha'),
    ),
    'srgb',
    RGB,
    d.sub(d.mul(2, 'alpha'), 1),
  );
  const node = (a, b) => d.rel(d.mix('srgb', a, b), 'srgb', RGB, d.mul(2, 'alpha'));
  const tree = (ks) => (ks.length === 1 ? leaf(ks[0]) : node(tree(ks.slice(0, ks.length >> 1)), tree(ks.slice(ks.length >> 1))));
  const out = tree([0, 1, 2, 3, 4, 5, 6]);
  d.output('--gamut-text', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 6 },
    clsOpts: {
      selector: '.gamut-contrast-color',
      prefix: '--gamut--tc-',
      publicRegisters: [{ name: '--gamut-text', syntax: '<color>', inherits: true, initial: 'black' }],
    },
    fnOpts: {
      fnName: '--gamut-contrast-color',
      outProp: '--gamut-text',
      args: [
        '--gamut-bg',
        '--gamut-ratio none',
        '--gamut-try-1',
        '--gamut-try-2',
        '--gamut-try-3',
        '--gamut-try-4',
        '--gamut-try-5',
        '--gamut-try-6',
      ],
      fallback: 'black',
    },
  };
}

// ============================================================================
// PART 3: contrast-score (Bank t, 5-gamut Horner cubic APCA + WCAG 2)
// ============================================================================
function makeContrastScoreEntry() {
  const d = new Dag('contrast-score');
  d.meta.bank = 't';

  const fgIn = d.input('--gamut-fg', { kind: 'color', defaultVal: 'black', noneSafe: true, symbolic: true });
  const bgIn = d.input('--gamut-bg', { kind: 'color', defaultVal: 'white', noneSafe: true, symbolic: true });
  const tgtRaw = d.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true, syntax: GMA_TARGET_ENUM });
  const tgt = d.input(GMA_TARGET_PROP, { kind: 'kw', fallback: tgtRaw, ambient: true, syntax: GMA_TARGET_ENUM });

  const clampRgb = RGB.map((c) => clamp01(d, d.ch(c)));
  const fgCl = d.rel(fgIn, tgt, clampRgb, 1);
  const bgCl = d.rel(bgIn, tgt, clampRgb, 1);

  // WCAG 2 relative luminance Y directly from target-clamped xyz-d65.y across all 5 gamuts
  const yw = d.mix('xyz-d65', d.rel(fgCl, 'xyz-d65', ['y', null, 0], 1), d.rel(bgCl, 'xyz-d65', [null, 'y', 0], 1));
  const wcagVal = d.div(d.add(d.max(0, 'x', 'y'), d.num(0.05, 4)), d.add(d.max(0, d.min('x', 'y')), d.num(0.05, 4)));
  const wcagQ = d.round(d.clamp(0, d.mul(d.div(d.sub(wcagVal, 1), 20), 1023), 1023), 1);

  // 5-curve monotone Horner quartic EOTF probe on color(tgt 0.1 0.1 0.1) xyz-d65.y:
  //   rec2020 gamma-2.4 (.0040 -> .2), a98 (.0063 -> .4), srgb/p3 (.0100 -> .6),
  //   prophoto (.0158 -> .8), rec2020 BT.2020 (.0225 -> 1.0)
  const dummy0 = d.color('srgb', [0, 0, 0], 1);
  const probeCol = d.rel(dummy0, tgt, [d.num(0.1, 3), d.num(0.1, 3), d.num(0.1, 3)], 1);
  const probeAlpha = d.add(
    d.num(0.2, 2),
    d.mul(
      d.num(0.2, 2),
      d.add(
        d.pos(d.sub('y', d.num(0.005, 4))),
        d.pos(d.sub('y', d.num(0.008, 4))),
        d.pos(d.sub('y', d.num(0.013, 4))),
        d.pos(d.sub('y', d.num(0.019, 4))),
      ),
    ),
  );
  const tp = d.rel(d.rel(probeCol, 'xyz-d65', [0, 0, 0], probeAlpha), tgt, [null, null, null], 'alpha');

  // Degree-4 Horner fit over alpha in {0.2, 0.4, 0.6, 0.8, 1.0}; max(1, scP) keeps interval exponent >= 1.
  const horner = (c0, c1, c2, c3, c4) =>
    d.add(
      d.num(c0, 7),
      d.mul(
        'alpha',
        d.add(
          d.num(c1, 7),
          d.mul(
            'alpha',
            d.add(
              d.num(c2, 7),
              d.mul('alpha', d.add(d.num(c3, 7), d.mul(d.num(c4, 7), 'alpha'))),
            ),
          ),
        ),
      ),
    );
  const scA = horner(-62.40001, 708.3109, -2261.576, 2905.413, -1276.532);
  const scP = d.max(1, horner(-1.499633, 24.25173, -76.47153, 96.94839, -42.14895));
  const scB = horner(0.6492968, -6.396842, 20.46395, -25.79671, 11.1796);

  const apLum = (src) => d.rel(
    d.mix(tgt, d.rel(src, tgt, RGB, null), tp),
    tgt,
    RGB.map((c) => d.max(0, d.sub(d.mul(scA, d.pow(d.max(0, d.ch(c)), scP)), scB))),
    1,
  );
  const yaFg = d.rel(apLum(fgCl), 'xyz-d65', [d.mul(d.num(APCA_DIV, 6), 'y'), null, 0], 1);
  const yaBg = d.rel(apLum(bgCl), 'xyz-d65', [null, d.mul(d.num(APCA_DIV, 6), 'y'), 0], 1);
  const ya = d.rel(d.mix('xyz-d65', yaFg, yaBg), 'xyz-d65', [apcaSoften(d, 'x'), apcaSoften(d, 'y'), 0], 1);

  const isBow = d.pos(d.sub('y', 'x'));
  const sapc = d.mul(
    d.sub(
      d.pow(d.max(0, 'y'), d.sub(d.num(0.65, 3), d.mul(d.num(0.09, 3), isBow))),
      d.pow(d.max(0, 'x'), d.sub(d.num(0.62, 3), d.mul(d.num(0.05, 3), isBow))),
    ),
    d.num(1.14, 4),
  );
  const yaS = d.rel(ya, 'xyz-d65', [sapc, d.abs(d.sub('y', 'x')), 0], 1);
  const active = d.mul(d.pos(d.sub('y', d.num(0.0005, 4))), d.pos(d.sub(d.abs('x'), d.num(0.1, 3))));
  const apcaVal = d.mul(active, d.sub('x', d.mul(d.num(0.027, 4), d.sign('x'))), 100);
  const apcaQ = d.round(d.clamp(0, d.mul(d.div(d.add(apcaVal, 108), 216), 1023), 1023), 1);

  const finalExpr = d.mix(
    'xyz-d65',
    d.rel(yw, 'xyz-d65', [wcagQ, null, 0], 1),
    d.rel(yaS, 'xyz-d65', [null, apcaQ, 0], 1),
  );
  const rbT = d.pin(finalExpr, { name: '--gamut--rb-t', reason: 'contrast-score-readback' });

  const rb = buildBitReadbackCss({
    selector: '.gamut-contrast-score',
    prop: '--gamut--rb-t',
    space: 'xyz',
    probePrefix: '--gamut--ts-p',
    bitPrefix: '--gamut--ts-b',
    specs: [
      { outProp: '--gamut-wcag', bits: 10, min: 1, max: 21, chExpr: 'x' },
      { outProp: '--gamut-apca', bits: 10, min: -108, max: 108, chExpr: 'y' },
    ],
  });

  // Expose numeric --gamut-wcag and --gamut-apca via supports('if') select (Chrome host `if()` + JS `evalDag` exact decode!)
  const wcagFallback = d.raw('1', {
    kind: 'kw',
    jsEval: (env) => {
      const r = evalDag(d, rbT.id, env);
      if (!r.ok) return NaN;
      return 1 + (20 / 1023) * r.value.coords[0];
    },
  });
  const apcaFallback = d.raw('0', {
    kind: 'kw',
    jsEval: (env) => {
      const r = evalDag(d, rbT.id, env);
      if (!r.ok) return NaN;
      return -108 + (216 / 1023) * r.value.coords[1];
    },
  });
  const wcagIf = d.raw(rb.ifDecls[0].expr, { kind: 'kw' });
  const apcaIf = d.raw(rb.ifDecls[1].expr, { kind: 'kw' });
  const wcagOut = d.select([{ cond: { kind: 'supports', feature: 'if' }, value: wcagIf }], wcagFallback);
  const apcaOut = d.select([{ cond: { kind: 'supports', feature: 'if' }, value: apcaIf }], apcaFallback);

  d.output('--gamut-wcag', wcagOut);
  d.output('--gamut-apca', apcaOut);
  d.output('--gamut--ts-r', rbT);
  d.meta.rbNodeId = rbT.id;
  d.meta.rbIfDecls = rb.ifDecls;

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
    clsOpts: {
      selector: '.gamut-contrast-score',
      prefix: '--gamut--ts-',
      publicRegisters: [
        { name: '--gamut-wcag', syntax: '<number>', inherits: true, initial: '1' },
        { name: '--gamut-apca', syntax: '<number>', inherits: true, initial: '0' },
      ],
      extraRegisters: [
        { name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, inherits: false, initial: 'srgb' },
        { name: '--gamut--rb-t', syntax: '<color>', inherits: false, initial: 'color(xyz 0 0 0 / 1)' },
      ],
      extraRules: [
        `.gamut-contrast-score { ${GMA_TARGET_PROP}: var(--gamut-target); }`,
        rb.hostProbeRule,
        rb.containerBlock,
      ],
    },
    fnOpts: {
      fnName: '--gamut-contrast-score',
      outProp: '--gamut-wcag',
      returnType: '<number>',
      args: ['--gamut-fg', '--gamut-bg', '--gamut-metric: wcag'],
      fallback: '0',
      extraReachIds: [rbT.id],
    },
  };
}

// ============================================================================
// PART 4: apca-text (Bank t)
// ============================================================================
function makeApcaTextEntry() {
  const d = new Dag('apca-text');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#12161e', noneSafe: true, symbolic: true });
  const fgRaw = d.input('--gamut-fg', { kind: 'color', defaultVal: '#eb2d2d', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const sev = clamp01(d, sevIn);
  const q = apcaBar(d, lcIn);

  const wideCtx = makeWideTargetCtx(d);
  const seed = wideCtx.linClamp(fgRaw);
  const bg = wideCtx.linClamp(bgRaw);

  // 4 opaque-pinned APCA luminance vectors (bg + fg)
  const ys = obs4Luminances(d, bg, sev, { apca: true, soft: true, pin: true, tag: 'yb', wideCtx });
  const sSoft = obs4Luminances(d, seed, sev, { apca: true, soft: true, pin: true, tag: 'yf', wideCtx });

  const pole = apcaPole(d, ys, q, { pinPole: true, wantHard: false });
  const pd = d.rel(pole, sp, [null, null, null], d.add(0.5, d.mul(0.5, 'r')));
  const limCh = (c) => d.add(
    d.ch(c),
    d.mul(
      d.sub(d.mul(2, 'alpha'), 1),
      d.sub(1, d.add(d.mul(d.num(1.88, 4), d.ch(c)), d.mul(d.num(0.12, 3), d.sqrt(d.max(0, d.ch(c)))))),
    ),
  );
  const limits = ys.map((v, i) => {
    const raw = apcaAimFromPole(d, d.mix(sp, d.rel(v, sp, RGB, null), pd), q, i === 1 ? 1 : 3);
    const lim = i === 1 ? d.rel(raw, sp, [limCh('r'), 0, 0], 1) : d.rel(raw, sp, RGB.map(limCh), 1);
    return i === 0 ? d.pin(lim, { name: 'lim0', reason: 'apca-lim0' }) : lim;
  });

  const keep = apcaPreserveFromVecs(d, apcaPolarityVecs(d, sSoft, ys), q, lcIn);
  const solved = solveLinearRay(d, seed, pole, limits, keep, sev, 'off', wideCtx);
  // FL5 IACVT propagation for invalid --gamut-bg / --gamut-fg
  const out = d.mix(sp, solved, d.mix(sp, bgRaw, fgRaw), { pA: 1, pB: 0 });
  d.output('--gamut-text', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 11 },
    clsOpts: {
      selector: '.gamut-apca-text',
      prefix: '--gamut--ta-',
      styleSelectMode: 'container-only',
      publicRegisters: [{ name: '--gamut-text', syntax: '<color>', inherits: true, initial: 'black' }],
    },
    fnOpts: {
      fnName: '--gamut-apca-text',
      outProp: '--gamut-text',
      args: ['--gamut-bg', '--gamut-fg none', '--gamut-lc none', '--gamut-severity none'],
      fallback: 'transparent',
    },
  };
}

// ============================================================================
// PART 5: wcag-cvd (Bank t)
// ============================================================================
function makeWcagCvdEntry() {
  const d = new Dag('wcag-cvd');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#12161e', noneSafe: true, symbolic: true });
  const fgRaw = d.input('--gamut-fg', { kind: 'color', defaultVal: '#eb2d2d', noneSafe: true, symbolic: true });
  const ratioIn = d.input('--gamut-ratio', { kind: 'num', defaultVal: 4.5, range: [-Infinity, Infinity] });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const ratio = d.max(1, ratioIn);
  const sev = clamp01(d, sevIn);

  const wideCtx = makeWideTargetCtx(d);
  const seed = wideCtx.linClamp(fgRaw);
  const bg = wideCtx.linClamp(bgRaw);

  const b = obs4Luminances(d, bg, sev, { apca: false, soft: false, pin: true, tag: 'wb', wideCtx });
  const pole = d.pin(
    d.rel(
      rangeOf4(d, b, sp),
      sp,
      [d.pos(d.sub(d.sub(d.div(d.num(1.05, 4), d.add(d.max(0, 'g', 'b'), d.num(0.05, 4))), d.mul(20, d.min('r', 'b'))), 1)), 0, 0],
      1,
    ),
    { name: 'pole', reason: 'wcag-pole' },
  );
  const pd = d.rel(pole, sp, [null, null, null], d.add(0.5, d.mul(0.5, 'r')));
  const readDir = d.sub(d.mul(2, 'alpha'), 1);
  const limCh = (c) => d.add(
    d.mul(readDir, d.sub(d.num(1.05, 4), d.mul(d.add(d.ch(c), d.num(0.05, 4)), ratio))),
    d.mul(d.sub(2, d.mul(2, 'alpha')), d.sub(d.div(d.add(d.ch(c), d.num(0.05, 4)), ratio), d.num(0.05, 4))),
  );
  const mkLim = (src, dir, tag, pinIt = false) => {
    const node = d.rel(d.mix(sp, d.rel(src, sp, RGB, null), dir), sp, RGB.map(limCh), 1);
    return pinIt ? d.pin(node, { name: tag, reason: `wcag-${tag}` }) : node;
  };
  const limits = b.map((src, i) => mkLim(src, pd, `lim${i}`, i === 0));

  const keepFn = (yqs) => {
    const revDir = d.rel(pole, sp, [null, null, null], d.sub(1, d.mul(0.5, 'r')));
    const revLimits = b.map((src, i) => mkLim(src, revDir, `rlim${i}`, false));
    const qY0 = packTriple(d, [0, 1, 2].map((i) => ({ src: yqs[i], val: d.mul(2, 'r') })), sp);
    const m012 = d.mix(sp, qY0, revLimits[0]);
    const m3 = d.mix(sp, d.rel(yqs[3], sp, [d.mul(2, 'r'), 0, 0], 1), revLimits[1]);
    return d.rel(
      joinLanes(d, m012, [d.min('r', 'g', 'b'), null, 0], m3, [null, 'r', 0], sp),
      sp,
      [d.min(1, d.add(d.sign(d.sub(d.min('r', 'g'), 0.5)), 1)), 0, 0],
      1,
    );
  };

  const solved = solveLinearRay(d, seed, pole, limits, keepFn, sev, 'off', wideCtx);
  // FL5 IACVT propagation for invalid --gamut-fg
  const out = d.mix(sp, solved, fgRaw, { pA: 1, pB: 0 });
  d.output('--gamut-text', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 9 },
    clsOpts: {
      selector: '.gamut-wcag-cvd',
      prefix: '--gamut--tw-',
      styleSelectMode: 'container-only',
      publicRegisters: [{ name: '--gamut-text', syntax: '<color>', inherits: true, initial: 'black' }],
    },
    fnOpts: {
      fnName: '--gamut-wcag-cvd',
      outProp: '--gamut-text',
      args: ['--gamut-bg', '--gamut-fg none', '--gamut-ratio none', '--gamut-severity none'],
      fallback: 'transparent',
    },
  };
}

// ============================================================================
// PART 6: brand-repair (Bank o — isolated from Bank t!)
// ============================================================================
function makeBrandRepairEntry() {
  const d = new Dag('brand-repair');
  d.meta.bank = 'o';
  const sp = 'srgb-linear';

  const inCol = d.input('--gamut-in', { kind: 'color', defaultVal: '#22c55e', noneSafe: true, symbolic: true });
  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#ffffff', noneSafe: true, symbolic: true });
  const peerRaw = d.input('--gamut-peer', { kind: 'color', defaultVal: '#eab308', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const sepIn = d.input('--gamut-sep', { kind: 'num', defaultVal: 0.16, range: [-Infinity, Infinity] });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });

  const sev = clamp01(d, sevIn);
  const q = apcaBar(d, lcIn);
  const sepVal = d.add(d.max(0, sepIn), d.num(0.003, 4));
  const wideCtx = makeWideTargetCtx(d);
  const bg = wideCtx.linClamp(bgRaw);
  const peer = wideCtx.linClamp(peerRaw);

  const bgY = obs4Luminances(d, bg, sev, { apca: true, soft: true, pin: false, tag: 'by', wideCtx });
  const pole = apcaPole(d, bgY, q, { pinPole: true, wantHard: true });

  const peerSrgb = wideCtx.toSrgbLin(peer, 1);
  const invPeer = OBSERVERS.map((m) => {
    const o = m ? machadoObserver(d, peer, m, sev, { clamp: true, alpha: 1, wideCtx, srgbSrc: peerSrgb }) : peer;
    return d.rel(wideCtx.toSrgbLin(o, 1), 'oklab', [d.sub(1, 'l'), d.neg('a'), d.neg('b')], null);
  });

  const seedChr = d.rel(inCol, 'oklch', [null, 'c', coerceNone(d, 'h')], null);
  const hS = d.rel(inCol, 'oklch', [d.div(coerceNone(d, 'h'), 360), null, 0], 1);
  const hP = d.rel(peerRaw, 'oklch', [null, d.div(coerceNone(d, 'h'), 360), 0], 1);
  const hBit = d.rel(
    d.rel(d.mix('oklch', hS, hP), 'oklch', [0, 0, 0], d.pos(d.sub(0.5, d.mod(d.add(d.sub('l', 'c'), 1), 1)))),
    sp,
    [null, 'alpha', 0],
    1,
  );

  // pole is oklab(l=cbrt(raw(aim)), a=poleDir, b=0)
  const grayE = d.add(d.num(0.016, 4), d.mul(d.num(0.08, 3), 'a'), d.mul(d.num(0.944, 4), 'b'));
  const dir2a = d.sub(d.mul(2, 'a'), 1);
  const lStartOk = d.rel(
    d.mix('oklab', d.rel(inCol, 'oklab', ['l', null, null], 1), d.rel(pole, 'oklab', [null, 'a', 'l'], 1)),
    'oklab',
    [0, 0, 0],
    d.clamp(d.num(0.05, 4), d.add('l', d.mul(d.pos(lcIn), dir2a, d.max(0, d.mul(dir2a, d.sub(grayE, 'l'))))), d.num(0.98, 3)),
  );
  const lStartOnly = d.rel(lStartOk, sp, ['alpha', null, 0], 1);
  const pose0 = d.mix(sp, lStartOnly, hBit);
  const poleDir = d.rel(d.rel(pole, 'oklab', [0, 0, 0], d.add(0.5, d.mul(0.5, 'a'))), sp, [null, null, null], 'alpha');
  const withPoleDir = (src) => d.mix(sp, d.rel(src, sp, RGB, null), poleDir);

  const brandAt = (pose, outSpace = sp) => {
    const r3 = d.mul('r', 'r', 'r');
    const gray = d.rel(pose, sp, [r3, r3, r3], d.add(0.5, d.mul(0.5, 'g')));
    const focus = d.rel(gray, 'oklch', ['l', null, null], 'alpha');
    const taper = d.min(1, d.mul(d.num(2.2, 3), d.min('l', d.sub(1, 'l'))));
    const poseCol = d.rel(
      d.mix('oklch', focus, seedChr),
      'oklch',
      ['l', d.mul('c', taper), d.add('h', d.mul(d.num(16.875, 6), d.sub(d.mul(2, 'alpha'), 1)))],
      1,
    );
    const cl = wideCtx.linClamp(poseCol);
    return outSpace === 'srgb' ? wideCtx.toOut(cl) : cl;
  };

  // 4-observer peer separation exit distance at pose0
  const cand = withPoleDir(brandAt(pose0, sp));
  const l2 = d.sub(d.mul(2, 'l'), 1);
  const rem = d.sub(d.mul(sepVal, sepVal), d.mul(4, d.add(d.mul('a', 'a'), d.mul('b', 'b'))));
  const needed = d.sqrt(d.max(0, rem));
  const violates = d.pos(d.sub(sepVal, d.hypot(l2, d.mul(2, 'a'), d.mul(2, 'b'))));
  const exVal = d.mul(violates, d.sub(needed, d.mul(d.sub(d.mul(4, 'alpha'), 3), l2)));

  const candSrgb = wideCtx.toSrgbLin(cand, 'alpha');
  const exits = OBSERVERS.map((m, i) => {
    const o = m ? machadoObserver(d, cand, m, sev, { clamp: true, alpha: 'alpha', wideCtx, srgbSrc: candSrgb }) : cand;
    const diff = d.mix('oklab', wideCtx.toSrgbLin(o, 'alpha'), invPeer[i]);
    return d.rel(diff, 'oklab', i % 2 ? [null, exVal, 0] : [exVal, null, 0], 1);
  });
  const ex01 = d.rel(d.mix('oklab', exits[0], exits[1]), 'oklab', [d.max('l', 'a'), null, 0], 1);
  const ex23 = d.rel(d.mix('oklab', exits[2], exits[3]), 'oklab', [null, d.max('l', 'a'), 0], 1);
  const off = d.rel(d.mix('oklab', ex01, ex23), 'oklab', [0, 0, 0], d.max('l', 'a'));

  const pick = withPoleDir(joinLanes(d, pose0, ['r', 'g', null], off, [null, null, 'alpha'], sp));
  const settledExpr = d.rel(
    pick,
    sp,
    [
      d.clamp(
        0,
        d.add(
          d.roundDown(d.div(d.sub(d.add('r', d.mul(d.sub(d.mul(4, 'alpha'), 3), d.num(1.06, 4), 'b')), d.num(0.05, 4)), d.num(0.062, 4)), 1),
          d.sub(d.mul(2, 'alpha'), 1),
        ),
        15,
      ),
      'g',
      0,
    ],
    1,
  );
  const settled = d.pin(settledExpr, { name: '--gamut--rb-o', reason: 'brand-repair-readback' });
  const out = brandAt(d.rel(settled, sp, [d.add(d.num(0.05, 4), d.mul('r', d.num(0.062, 4))), 'g', 'b'], 1), 'srgb');
  d.output('--gamut-out', out);

  const rb = buildBitReadbackCss({
    selector: '.gamut-brand-repair',
    prop: '--gamut--rb-o',
    space: 'srgb-linear',
    probePrefix: '--gamut--ob-p',
    bitPrefix: '--gamut--ob-b',
    specs: [
      { outProp: '--gamut-dl', bits: 4, chExpr: 'r', formatExpr: (s) => `0.05 + ${s} * 0.062` },
      { outProp: '--gamut-dh', bits: 1, chExpr: 'g', formatExpr: (s) => `16.875 * ${s}` },
    ],
  });

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 2 },
    clsOpts: {
      selector: '.gamut-brand-repair',
      prefix: '--gamut--ob-',
      styleSelectMode: 'container-only',
      publicRegisters: [
        { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
        { name: '--gamut-dl', syntax: '<number>', inherits: true, initial: '0.5' },
        { name: '--gamut-dh', syntax: '<number>', inherits: true, initial: '0' },
      ],
      extraRegisters: [
        { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'color(srgb-linear 0 0 0 / 1)' },
      ],
      extraRules: [rb.hostProbeRule, rb.ifBlock, rb.containerBlock],
    },
    fnOpts: {
      fnName: '--gamut-brand-repair',
      outProp: '--gamut-out',
      args: ['--gamut-in', '--gamut-bg none', '--gamut-peer none', '--gamut-lc none', '--gamut-sep none', '--gamut-severity none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

// ============================================================================
// PART 7: theme-solve (Bank t)
// ============================================================================
function makeThemeSolveEntry() {
  const d = new Dag('theme-solve');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const fgRaw = d.input('--gamut-fg', { kind: 'color', defaultVal: '#eb5844', noneSafe: true, symbolic: true });
  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#8e363a', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const sev = clamp01(d, sevIn);
  const target = apcaBar(d, lcIn);

  const wideCtx = makeWideTargetCtx(d);
  const fgLin = wideCtx.linClamp(fgRaw);
  const bgLin = wideCtx.linClamp(bgRaw);

  const yB = obs4Luminances(d, bgLin, sev, { apca: true, soft: true, pin: true, tag: 'yb', wideCtx });
  const yF = obs4Luminances(d, fgLin, sev, { apca: true, soft: true, pin: true, tag: 'yf', wideCtx });
  const vecs = apcaPolarityVecs(d, yF, yB);
  const minD = worstOf4(d, [vecs.d3, vecs.d1], sp);
  const minL = worstOf4(d, [vecs.l3, vecs.l1], sp);

  const dirStep = d.rel(
    joinLanes(d, minD, [d.min('r', 'g'), null, 0], minL, [null, d.min('r', 'g'), 0], sp),
    sp,
    [d.pos(d.sub('g', 'r')), d.sub(d.mul(2, d.max('r', 'g')), target), 0],
    1,
  );
  const direction = d.pin(
    d.rel(
      dirStep,
      sp,
      [
        d.mul(
          0.5,
          d.sub(d.mul(2, 'r'), 1),
          d.clamp(
            0,
            d.div(
              d.mul(d.num(-1.8, 3), 'g'),
              d.max(d.num(0.035, 4), d.sub(d.sub(d.num(0.954, 4), target), d.mul(d.num(1.8, 3), 'g'))),
            ),
            1,
          ),
          d.pos(lcIn),
        ),
        0,
        0,
      ],
      1,
    ),
    { name: 'thpole', reason: 'theme-coupled-pole' },
  );

  const coupledRay = (seedRaw, reverse = false) => {
    const seedOk = d.rel(seedRaw, 'oklab', ['l', 'a', 'b'], null);
    const bridge = d.rel(direction, sp, [0, 0, 0], reverse ? d.sub(0.5, 'r') : d.add(0.5, 'r'));
    const joined = d.mix('oklab', seedOk, d.rel(bridge, 'oklab', [null, null, null], 'alpha'));
    const moved = d.rel(
      joined,
      'oklab',
      [
        d.add(d.max(0, d.sub(d.mul(2, 'alpha'), 1)), d.mul(2, 'l', d.min('alpha', d.sub(1, 'alpha')))),
        d.mul(4, 'a', 'alpha', d.sub(1, 'alpha')),
        d.mul(4, 'b', 'alpha', d.sub(1, 'alpha')),
      ],
      1,
    );
    return wideCtx.toOut(wideCtx.linClamp(moved));
  };

  // Pinning pole catches invalid fg/bg, so mix the opposite input at 0% for FL5 IACVT.
  d.output('--gamut-fg-out', d.mix(sp, coupledRay(fgRaw, false), bgRaw, { pA: 1, pB: 0 }));
  d.output('--gamut-bg-out', d.mix(sp, coupledRay(bgRaw, true), fgRaw, { pA: 1, pB: 0 }));

  return {
    dag: d,
    scheduleOpts: { strictIntervals: false, strictSymbolic: false, maxBarriers: 5 },
    clsOpts: {
      selector: '.gamut-theme-solve',
      prefix: '--gamut--th-',
      styleSelectMode: 'container-only',
      publicRegisters: [
        { name: '--gamut-fg-out', syntax: '<color>', inherits: true, initial: 'transparent' },
        { name: '--gamut-bg-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      ],
    },
    fnOpts: null,
  };
}

// ============================================================================
// PART 8: cvd-sim (Bank o)
// ============================================================================
function makeCvdSimEntry() {
  const d = new Dag('cvd-sim');
  d.meta.bank = 'o';
  const sp = 'srgb-linear';
  const { deutan } = addCvdRootTokens(d);

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const cvdIn = d.input('--gamut-cvd', { kind: 'color', fallback: deutan, noneSafe: true, symbolic: false });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const sev = clamp01(d, sevIn);
  const w = d.rel(cvdIn, sp, RGB, 1);

  const gate = (type, ch) => d.mix(
    sp,
    d.rel(machadoObserver(d, inSafe, MACHADO[type], sev, { clamp: true, alpha: 1 }), sp, RGB, null),
    d.rel(w, sp, [null, null, null], ch),
  );
  const mux = d.mix(sp, d.mix(sp, gate('protan', 'r'), gate('deutan', 'g')), gate('tritan', 'b'));
  const out = d.keepAlpha(mux, inSafe, { space: sp });
  d.output('--gamut-out', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
    clsOpts: {
      selector: '.gamut-cvd-sim',
      prefix: '--gamut--oc-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    },
    fnOpts: {
      fnName: '--gamut-cvd-sim',
      outProp: '--gamut-out',
      args: ['--gamut-in', '--gamut-cvd none', '--gamut-severity none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

// ============================================================================
// PART 9: daltonize (Bank o)
// ============================================================================
function makeDaltonizeEntry() {
  const d = new Dag('daltonize');
  d.meta.bank = 'o';
  const sp = 'srgb-linear';
  const { protan } = addCvdRootTokens(d);

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: '#dc2626', noneSafe: true, symbolic: true });
  const cvdIn = d.input('--gamut-cvd', { kind: 'color', fallback: protan, noneSafe: true, symbolic: false });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const strIn = d.input('--gamut-strength', { kind: 'num', defaultVal: 0.7, range: [-Infinity, Infinity] });

  const k = d.mul(clamp01(d, sevIn), clamp01(d, strIn));
  const w = d.rel(cvdIn, sp, RGB, 1);
  const inCl = d.rel(rawIn, sp, RGB.map((c) => clamp01(d, d.ch(c))), 'alpha');

  const daltType = (type) => {
    const M = DALTONIZE_DELTA[type];
    const chs = M.map((row, i) => {
      const terms = [];
      for (let j = 0; j < 3; j++) {
        const v = +row[j].toFixed(4);
        if (Math.abs(v) < 1e-9) continue;
        terms.push(d.mul(d.num(v, 5), d.ch(RGB[j])));
      }
      return terms.length ? clamp01(d, d.add(d.ch(RGB[i]), d.mul(k, d.add(...terms)))) : clamp01(d, d.ch(RGB[i]));
    });
    return d.rel(inCl, sp, chs, 1);
  };
  const gate = (type, ch) => d.mix(sp, d.rel(daltType(type), sp, RGB, null), d.rel(w, sp, [null, null, null], ch));
  const mux = d.mix(sp, d.mix(sp, gate('protan', 'r'), gate('deutan', 'g')), gate('tritan', 'b'));
  const out = d.keepAlpha(mux, inCl, { space: sp });
  d.output('--gamut-out', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
    clsOpts: {
      selector: '.gamut-daltonize',
      prefix: '--gamut--od-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    },
    fnOpts: {
      fnName: '--gamut-daltonize',
      outProp: '--gamut-out',
      args: ['--gamut-in', '--gamut-cvd none', '--gamut-severity none', '--gamut-strength none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

// ============================================================================
// PART 10: crisp (Bank o — Helmholtz-Kohlrausch + Firefox ProPhoto fix)
// ============================================================================
function makeCrispEntry() {
  const d = new Dag('crisp');
  d.meta.bank = 'o';

  const inRaw = d.input('--gamut-in', { kind: 'color', defaultVal: '#ef4444', noneSafe: true, symbolic: true });
  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: 'transparent', noneSafe: true, symbolic: false });
  const amtIn = d.input('--gamut-amount', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const amt = d.clamp(0, amtIn, 2);

  // Firefox ProPhoto fix: compute dL, dir, and near-bg magnitude in float32 oklab channels,
  // then pack signed nearBg into carrier alpha centered at 0.6 (= 153/255 exact in Firefox).
  const bgPair = d.mix(
    'oklab',
    d.rel(inRaw, 'oklab', ['l', null, null], 1),
    d.rel(bgRaw, 'oklab', [null, coerceNone(d, 'l'), coerceNone(d, 'alpha')], 1),
  );
  const dL = d.sub('l', 'a');
  const dir = d.sub(d.mul(2, d.pos(d.add(dL, d.num(1e-6, 6)))), 1);
  const scCar = d.rel(
    bgPair,
    'oklab',
    [null, null, null],
    d.add(d.num(0.6, 3), d.mul(dir, d.pos('b'), d.max(0, d.sub(d.num(0.35, 3), d.abs(dL))))),
  );
  const joined = d.mix('oklab', d.rel(inRaw, 'oklab', ['l', 'a', 'b'], null), scCar);

  const C = d.hypot('a', 'b');
  const cSafe = d.max(d.num(1e-5, 5), C);
  const fHk = d.clamp(
    d.num(0.12, 3),
    d.sub(
      d.add(d.num(0.48, 3), d.mul(d.num(0.34, 3), d.abs(d.div('a', cSafe)))),
      d.mul(d.num(0.36, 3), d.div('b', cSafe)),
    ),
    1,
  );
  const dLhk = d.mul(d.num(0.22, 3), amt, d.pow(C, d.num(1.25, 4)), fHk);
  const sNear = d.sub('alpha', d.num(0.6, 3));
  const dLsc = d.mul(d.num(0.45, 3), amt, C, sNear);
  const cMul = d.add(1, d.mul(d.num(0.08, 3), amt, d.abs(sNear)));

  const crispOk = d.rel(
    joined,
    'oklab',
    [clamp01(d, d.add(d.sub('l', dLhk), dLsc)), d.mul('a', cMul), d.mul('b', cMul)],
    1,
  );
  const out = d.mix('oklab', d.rel(crispOk, 'oklab', ['l', 'a', 'b'], null), d.rel(inRaw, 'oklab', [null, null, null], 'alpha'));
  d.output('--gamut-out', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 2 },
    clsOpts: {
      selector: '.gamut-crisp',
      prefix: '--gamut--oh-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    },
    fnOpts: {
      fnName: '--gamut-crisp',
      outProp: '--gamut-out',
      args: ['--gamut-in', '--gamut-bg none', '--gamut-amount none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

// ============================================================================
// PART 11: palette-solve (Bank t + SWAR oklab audit + .palette-lock)
// ============================================================================
const BG_POLE_Y = (() => {
  const tgt = 1 + APCA_SOFT_CLAMP.blackY ** 0.57;
  let lo = 0, hi = 1;
  for (let i = 0; i < 60; i++) {
    const m = (lo + hi) / 2;
    if (m ** 0.56 + m ** 0.65 < tgt) lo = m; else hi = m;
  }
  return +lo.toFixed(4);
})();

function makePaletteSolveEntry() {
  const d = new Dag('palette-solve');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const bgIn = d.input('--gamut-bg', { kind: 'color', defaultVal: '#ffffff', noneSafe: true, symbolic: true });
  const c1Raw = d.input('--gamut-c1', { kind: 'color', defaultVal: '#2563eb', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const sepIn = d.input('--gamut-sep', { kind: 'num', defaultVal: 0.14, range: [-Infinity, Infinity] });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const lockIn = d.input('--gamut-lock', { kind: 'num', defaultVal: 0, range: [0, 1] });

  const sev = clamp01(d, sevIn);
  const lock = clamp01(d, lockIn);
  const lcPos = d.pos(lcIn);
  const apwLin = wcagDot(d, WCAG_WEIGHTS);
  const clampRgb = RGB.map((c) => clamp01(d, d.ch(c)));

  // Shared background APCA register (r = target alpha, alpha = 0.25/0.75 pole tag)
  const bgCl = d.rel(bgIn, sp, clampRgb, 1);
  const bgYs = d.rel(bgCl, sp, [apwLin, 0, 0], 1);
  const qSafe = d.max(d.num(0.1, 3), d.add(d.div(lcIn, 114), d.num(0.032, 4)));
  const bgPole = d.pos(d.sub(d.num(BG_POLE_Y, 4), 'r'));
  const bgPow = d.rel(
    bgYs,
    sp,
    [d.pow(d.max(d.num(0.005, 4), 'r'), d.add(d.num(0.56, 3), d.mul(d.num(0.09, 3), bgPole))), bgPole, 0],
    1,
  );
  const bgAim = d.min(
    1,
    d.pow(
      d.max(0, d.add('r', d.mul(d.sub(d.mul(2, 'g'), 1), qSafe), d.mul(d.num(0.01, 3), 'g'))),
      d.sub(d.num(1.754, 4), d.mul(d.num(0.141, 4), 'g')),
    ),
  );
  const bgReg = d.pin(
    d.rel(
      bgPow,
      sp,
      [
        // Keep the published pole and target encoding through the alpha readback.
        d.add(
          d.num(0.005, 4),
          d.mul(0.5, 'g'),
          d.mul(d.num(0.495, 4), d.add(d.mul(lcPos, d.add('g', d.mul(d.sub(1, d.mul(2, 'g')), bgAim))), d.sub(1, lcPos))),
        ),
        0,
        0,
      ],
      d.add(0.25, d.mul(0.5, 'g')),
    ),
    { name: 'bg', reason: 'ps-bg-apca' },
  );

  // Single-eval APCA projector into OkLab
  const bgApcaAlpha = d.rel(bgReg, sp, [null, null, null], 'r');
  const apPole = d.round('alpha');
  const apDAim = d.div(d.sub(d.sub('alpha', d.num(0.005, 4)), d.mul(0.5, apPole)), d.num(0.495, 4));
  const apT = d.clamp(
    0,
    d.sub(1, d.div(apDAim, d.max(d.num(1e-5, 5), d.abs(d.sub(apPole, apwLin))))),
    d.num(0.99, 3),
  );
  const oriented = (inverse) => inverse ? [d.sub(1, 'l'), d.neg('a'), d.neg('b')] : ['l', 'a', 'b'];
  const projectApca = (src, locked = false, negative = false) => {
    const cl = d.rel(src, sp, clampRgb, null);
    const tExpr = locked ? d.mul(d.sub(1, lock), apT) : apT;
    const withT = d.rel(
      d.mix(sp, cl, bgApcaAlpha),
      sp,
      RGB,
      d.add(0.5, d.mul(d.sub(d.mul(2, apPole), 1), d.mul(0.5, d.add(0.01, tExpr)))),
    );
    // Recover the retained fraction and the white-pole contribution once for all channels.
    const twiceAlpha = d.mul(2, 'alpha');
    const keep = d.sub(1.01, d.abs(d.sub(twiceAlpha, 1)));
    const lift = d.max(0, d.sub(twiceAlpha, 1.01));
    const applied = d.rel(
      withT,
      sp,
      RGB.map((c) => d.add(d.mul(keep, c), lift)),
      d.sub(0.7, d.mul(0.09, apPole)),
    );
    return d.rel(applied, 'oklab', oriented(negative), 'alpha');
  };

  // Constellation anchors + Stage 0 APCA-projected registers a1..a6
  // Pair distances are in four times the original units. The default thresholds
  // are 5 * .14 and 5 * .122. Their two-decimal alpha tags survive Firefox
  // serialization. An authored separation stays numeric through the comparison.
  const darkPole = d.pos(d.sub(0.65, 'alpha'));
  const gapFor = (value) => d.min(d.max(0, d.mul(5, value)), d.sub(1.05, d.mul(0.44, darkPole)));
  const sepEff = d.input('--gamut--tp-gap', { kind: 'num', fallback: gapFor(sepIn) });
  d.addModifier('.gamut-palette-solve', [
    { name: '--gamut--tp-gap', node: gapFor(d.input('--gamut-sep', { kind: 'num' })) },
  ]);
  const lerpPole = (v0, v1) => {
    const dv = +(v1 - v0).toFixed(3);
    if (Math.abs(dv) < 1e-6) return d.num(v0, 4);
    return d.add(d.num(+(v0 - 0.5 * dv).toFixed(5), 6), d.mul('alpha', d.num(2 * dv, 5)));
  };
  const ancRegs = PALETTE_ANCHORS.light.map((aL, i) => {
    const aD = PALETTE_ANCHORS.dark[i];
    return d.rel(bgReg, 'oklab', [0, 1, 2].map((k) => lerpPole(aL[k], aD[k])), null);
  });
  const escAlt = d.rel(
    bgReg,
    'oklab',
    [0, 1, 2].map((k) => lerpPole(PALETTE_ANCHORS.escapeLight[3][k], PALETTE_ANCHORS.escapeDark[3][k])),
    null,
  );

  const aRegs = [];
  // Cross-group pairs read swatches four through six in their stored, inverted orientation.
  const inverses = new Map();
  const invView = (src) => inverses.get(src.id) ?? d.rel(src, 'oklab', oriented(true), 'alpha');
  for (let i = 0; i < 6; i++) {
    const inExpr = i === 0
      ? c1Raw
      : d.input(`--gamut-c${i + 1}`, {
        kind: 'color',
        fallback: d.mix('oklab', ancRegs[i], c1Raw, { pA: 0.88, pB: 0.12 }),
        noneSafe: true,
        symbolic: false,
      });
    const stored = d.pin(projectApca(inExpr, i === 0, i >= 3), { name: `a${i + 1}`, reason: `ps-a${i + 1}` });
    const normal = i < 3 ? stored : invView(stored);
    if (i >= 3) inverses.set(normal.id, stored);
    aRegs.push(normal);
  }

  // Stage 1: Direct OkLab Rank-2 L1 4-observer conflict-gated solver
  const dl = d.sub(d.mul(8, 'l'), 4);
  const residualScale = d.mul(8, d.sub(1, sev));
  const protan = d.add(d.abs(d.sub(d.sub(dl, d.mul(3.2, 'a')), d.mul(1.6, 'b'))),
    d.abs(d.sub(d.mul(7.6, 'b'), d.mul(1.2, 'a'))));
  const tritan = d.add(d.abs(dl), d.abs(d.add(d.mul(8.4, 'a'), d.mul(3.6, 'b'))));
  const violation = (p, t) => d.max(0, d.sub(sepEff, d.min(p, t)));
  const withSeverity = (strength) => violation(d.add(protan, d.mul(strength, d.abs('a'))),
    d.add(tritan, d.mul(strength, d.abs('b'))));
  // Missing severity selects the full-strength metric through the CSS fallback.
  const authored = d.input('--gamut-severity', { kind: 'num' });
  d.addModifier('.gamut-palette-solve', [
    { name: '--gamut--tp-fullstrength', node: violation(protan, tritan) },
    { name: '--gamut--tp-severity-metric', node: withSeverity(d.mul(8, d.sub(1, clamp01(d, authored)))) },
  ]);
  const violScalar = d.input('--gamut--tp-severity-metric', { kind: 'num', fallback: withSeverity(residualScale) });
  const violPair = (vi, vj) => d.rel(d.mix('oklab', vi, invView(vj)), 'oklab', [violScalar, 0, 0], 'alpha');

  // Triangle + Star K_6 decomposition of all 15 unordered pairs into 5 Bank `t` caches vp0..vp4 (t7..t11):
  //   vp0 = {(0,1),(0,2),(1,2)}, vp1 = {(3,4),(3,5),(4,5)}, vp2..4 = stars from {0,1,2} to {3,4,5}.
  // Cuts violPair evaluations in half (30 -> 15) on `.gamut-palette-solve:not(.gamut-palette-audit)`
  // while `.gamut-palette-solve.gamut-palette-audit` reuses t7..t12 for ov0..ov5 (0 new @property!).
  const violSlot = (vi, vj, slot) => d.rel(
    d.mix('oklab', vi, invView(vj)),
    'oklab',
    [slot === 0 ? violScalar : null, slot === 1 ? violScalar : null, slot === 2 ? violScalar : null],
    'alpha',
  );
  const pack3Pairs = (name, p0, p1, p2) => d.pin(
    d.mix(
      'oklab',
      d.mix('oklab', violSlot(aRegs[p0[0]], aRegs[p0[1]], 0), violSlot(aRegs[p1[0]], aRegs[p1[1]], 1)),
      violSlot(aRegs[p2[0]], aRegs[p2[1]], 2),
    ),
    { name, reason: `ps-${name}` },
  );
  const vp0 = pack3Pairs('vp0', [0, 1], [0, 2], [1, 2]);
  const vp1 = pack3Pairs('vp1', [3, 4], [3, 5], [4, 5]);
  const vp2 = pack3Pairs('vp2', [0, 3], [0, 4], [0, 5]);
  const vp3 = pack3Pairs('vp3', [1, 3], [1, 4], [1, 5]);
  const vp4 = pack3Pairs('vp4', [2, 3], [2, 4], [2, 5]);

  // Recover three peer sums from the same four equally weighted terms.
  // All six projected swatches carry the same alpha, so color-mix averages their lanes equally.
  const tri = d.rel(vp1, 'oklab', [d.add('l', 'a'), d.add('l', 'b'), d.add('a', 'b')], 'alpha');
  const lowerSums = d.pin(d.mix('oklab', d.mix('oklab', tri, vp2), d.mix('oklab', vp3, vp4)),
    { name: 'vp5', reason: 'ps-lower-peer-sums' });

  const gateFor = (sum, lockFirst = false) => {
    const gain = d.sub(d.mul(45, sum), d.mul(0.032, sepEff));
    const span = d.max(0.06, d.mul(0.12, sepEff));
    const fraction = d.clamp(0, d.div(gain, d.max(1e-6, d.mul(99, d.sub(span, gain)))), 1);
    return lockFirst ? d.mul(d.sub(1, lock), fraction) : fraction;
  };
  const gateColor = (color, sum, lockFirst = false) =>
    d.rel(color, 'oklab', [null, null, null], gateFor(sum, lockFirst));

  const sumPeersFast = (i) => {
    if (i < 3) {
      const missing = [2, 1, 0][i];
      const triangle = d.rel(vp0, 'oklab', ['l', 'a', 'b'].map((v, j) => j === missing ? 0 : v), 'alpha');
      const combined = d.mix('oklab', triangle, [vp2, vp3, vp4][i]);
      return gateColor(combined, d.mul(0.4, d.add('l', 'a', 'b')), i === 0);
    }
    return gateColor(lowerSums, d.mul(0.8, ['l', 'a', 'b'][i - 3]));
  };

  const sumPeersDirect = (i) => {
    const vs = [];
    for (let j = 0; j < 6; j++) if (j !== i) vs.push(violPair(aRegs[i], aRegs[j]));
    return d.mix('oklab', d.mix('oklab', d.mix('oklab', vs[0], vs[1]), d.mix('oklab', vs[2], vs[3])), vs[4], { pA: 0.8, pB: 0.2 });
  };

  const lockModDecls = [{ name: '--gamut-lock', node: d.num(1) }];
  const fastSumDecls = [];
  const auditSumDecls = [];
  const outRefs = [];
  for (let i = 0; i < 6; i++) {
    const fastS = sumPeersFast(i);
    fastSumDecls.push({ name: `--gamut--tp-s${i}`, node: fastS });
    auditSumDecls.push({ name: `--gamut--tp-s${i}`, node: gateColor(sumPeersDirect(i), d.ch('l'), i === 0) });
    // evalDag evaluates fallback `fastS` directly; CSS strips the fallback so `--gamut-out-i` has 0 refs to t7..t11!
    const sumV = d.input(`--gamut--tp-s${i}`, { kind: 'color', fallback: fastS, noneSafe: true, symbolic: false });
    let targ = ancRegs[i];
    if (i > 0) {
      // Zero-cost on default `.gamut-palette-solve`; `.gamut-palette-lock` overrides `--gamut--tp-tg1..5` with escape anchors!
      targ = d.input(`--gamut--tp-tg${i}`, { kind: 'color', fallback: ancRegs[i], noneSafe: true, symbolic: false });
      const lockV = d.rel(violPair(ancRegs[i], aRegs[0]), 'oklab', [d.mul(d.num(0.15, 3), 'l'), 0, 0], 'alpha');
      const esc = i === 3 || i === 4 ? escAlt : ancRegs[0];
      const escWithA = d.mix('oklab', esc, gateColor(lockV, d.ch('l')));
      const targRgb = d.mix('oklab', d.rel(ancRegs[i], 'oklab', ['l', 'a', 'b'], 1), escWithA, { pA: 0.01, pB: 0.99 });
      lockModDecls.push({ name: `--gamut--tp-tg${i}`, node: d.rel(targRgb, 'oklab', ['l', 'a', 'b'], null) });
    }
    const targetPart = d.mix('oklab', targ, sumV);
    const blended = d.mix('oklab', d.rel(aRegs[i], 'oklab', ['l', 'a', 'b'], 1), targetPart, { pA: 0.01, pB: 0.99 });
    const outCol = d.rel(blended, sp, clampRgb, 1);
    d.output(`--gamut-out-${i + 1}`, outCol);
    outRefs.push(outCol);
  }

  // .gamut-palette-lock modifier + mutually-exclusive fast/audit sumPeers modifiers
  d.addModifier('.gamut-palette-solve.gamut-palette-lock', lockModDecls);
  d.addModifier('.gamut-palette-solve:not(.gamut-palette-audit)', fastSumDecls);
  d.addModifier('.gamut-palette-solve.gamut-palette-audit', auditSumDecls);

  // Stage 2 (opt-in .gamut-palette-solve.gamut-palette-audit): SWAR OkLab 4-observer Machado CVD audit DAG
  const ad = new Dag('palette-audit');
  const adSev = clamp01(ad, ad.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] }));
  const adSepIn = ad.input('--gamut-sep', { kind: 'num', defaultVal: 0.14, range: [-Infinity, Infinity] });
  const adBgRef = ad.input('--gamut--tp-bg', { kind: 'color', defaultVal: 'color(srgb-linear 0.5 0 0 / 0.25)', noneSafe: true, symbolic: false });
  const adPole = ad.sub(ad.mul(2, 'alpha'), 0.5);
  const adSepEff = ad.min(ad.max(0, adSepIn), ad.sub(ad.num(0.21, 3), ad.mul(ad.num(0.088, 4), adPole)));
  const adOuts = Array.from({ length: 6 }, (_, i) =>
    ad.input(`--gamut-out-${i + 1}`, { kind: 'color', defaultVal: '#808080', noneSafe: true, symbolic: false }),
  );
  const adInv = (src) => ad.rel(src, 'oklab', [ad.sub(1, 'l'), ad.neg('a'), ad.neg('b')], 'alpha');

  // SWAR pack (protan_i, deutan_i) into 6 pinned oklab registers ov0..ov5
  const pk = (scale) => [
    ad.mul(ad.num(scale, 6), ad.round(ad.mul('l', 499))),
    ad.mul(ad.num(scale, 6), ad.round(ad.mul(ad.add('a', ad.num(0.32, 3)), 800))),
    ad.mul(ad.num(scale, 6), ad.round(ad.mul(ad.add('b', ad.num(0.32, 3)), 800))),
  ];
  const ovRegs = adOuts.map((o, i) => {
    const pView = ad.rel(machadoObserver(ad, o, MACHADO.protan, adSev, { clamp: true, alpha: 1 }), 'oklab', pk(0.002), 1);
    const dView = ad.rel(machadoObserver(ad, o, MACHADO.deutan, adSev, { clamp: true, alpha: 1 }), 'oklab', pk(1e-6), 1);
    return ad.pin(
      ad.rel(ad.mix('oklab', pView, dView), 'oklab', [ad.mul(2, 'l'), ad.mul(2, 'a'), ad.mul(2, 'b')], 1),
      { name: `ov${i}`, reason: `ps-swar-ov${i}` },
    );
  });
  // The packed value uses 2,000 units per high digit. Its complement adds
  // 499 high digits and a low bias of 500, giving 998,500 millionths.
  const highBias = 499, lowBias = 500;
  const complement = ad.num((2000 * highBias + lowBias) / 1e6, 4);
  const swInv = (src) => ad.rel(src, 'oklab', [ad.sub(complement, 'l'), ad.sub(complement, 'a'), ad.sub(complement, 'b')], 1);
  const dHi = ad.hypot(
    ad.div(ad.sub(ad.roundDown(ad.mul('l', 1000), 1), highBias), 499),
    ad.div(ad.sub(ad.roundDown(ad.mul('a', 1000), 1), highBias), 800),
    ad.div(ad.sub(ad.roundDown(ad.mul('b', 1000), 1), highBias), 800),
  );
  const dLo = ad.hypot(
    ad.div(ad.sub(ad.mul(2, ad.mod(ad.mul('l', 1e6), 1000)), lowBias), 499),
    ad.div(ad.sub(ad.mul(2, ad.mod(ad.mul('a', 1e6), 1000)), lowBias), 800),
    ad.div(ad.sub(ad.mul(2, ad.mod(ad.mul('b', 1e6), 1000)), lowBias), 800),
  );
  const dPd = ad.min(dHi, dLo);
  // The mixed coordinates hold half the difference in each OkLab axis.
  const dTr = ad.mul(2, ad.hypot(ad.sub('l', 0.5), 'a', 'b'));

  const slotPack = (expr, slot) => (slot === 0 ? [expr, null, null] : slot === 1 ? [null, expr, null] : [null, null, expr]);
  const pairs = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) pairs.push([i, j]);
  const pdLeaf = (i, j, s) => ad.rel(ad.mix('oklab', ovRegs[i], swInv(ovRegs[j])), 'oklab', slotPack(dPd, s), 1);
  const trLeaf = (i, j, s) => {
    const ti = machadoObserver(ad, adOuts[i], MACHADO.tritan, adSev, { clamp: true, alpha: 1 });
    const tj = machadoObserver(ad, adOuts[j], MACHADO.tritan, adSev, { clamp: true, alpha: 1 });
    return ad.rel(ad.mix('oklab', ti, adInv(tj)), 'oklab', slotPack(dTr, s), 1);
  };
  const minTriple = (a, b, c, dst) => ad.rel(ad.mix('oklab', ad.mix('oklab', a, b), c), 'oklab', slotPack(ad.min('l', 'a', 'b'), dst), 1);
  const min5 = (leafFn, outSlot) => {
    const g = Array.from({ length: 5 }, (_, k) => {
      const [p0, p1, p2] = [pairs[3 * k], pairs[3 * k + 1], pairs[3 * k + 2]];
      return minTriple(leafFn(p0[0], p0[1], 0), leafFn(p1[0], p1[1], 1), leafFn(p2[0], p2[1], 2), k < 3 ? k : k - 2);
    });
    const g012 = minTriple(g[0], g[1], g[2], 1);
    const g34 = ad.rel(ad.mix('oklab', g[3], g[4]), 'oklab', [null, null, ad.min('a', 'b')], 1);
    return ad.rel(ad.mix('oklab', g012, g34), 'oklab', slotPack(ad.min('a', 'b'), outSlot), 1);
  };
  const minAll = ad.rel(ad.mix('oklab', min5(pdLeaf, 1), min5(trLeaf, 2)), 'oklab', [null, ad.min('a', 'b'), null], null);
  const auditJoined = ad.mix('oklab', minAll, ad.rel(adBgRef, 'oklab', [null, null, null], 'alpha'));
  const auditOut = ad.rel(
    auditJoined,
    'oklab',
    [ad.min(1, ad.add(ad.sign(ad.add(ad.sub('a', adSepEff), ad.num(0.002, 4))), 1)), 'a', ad.sub('a', adSepEff)],
    1,
  );
  const safeOut = ad.rel(
    ad.input('--gamut-palette-audit', { kind: 'color', defaultVal: 'oklab(0 0 0 / 1)', noneSafe: true, symbolic: false }),
    'oklab',
    [ad.add(ad.num(0.58, 3), ad.mul(ad.num(0.05, 3), 'l')), ad.sub(ad.num(0.2, 3), ad.mul(ad.num(0.36, 3), 'l')), ad.add(ad.num(0.1, 3), ad.mul(ad.num(0.02, 3), 'l'))],
    1,
  );
  ad.output('--gamut-palette-audit', auditOut);
  ad.output('--gamut-palette-safe', safeOut);

  const adSched = scheduleDag(ad, { strictIntervals: false, strictSymbolic: false, maxBarriers: 6 });
  const adCls = lowerClass(ad, adSched, {
    selector: '.gamut-palette-solve.gamut-palette-audit',
    prefix: '--gamut--tq-',
    publicRegisters: [{ name: '--gamut-palette-audit', syntax: '<color>', inherits: true, initial: 'oklab(0 0 0 / 1)' }],
  });
  d.meta.auditDag = ad;

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 12 },
    clsOpts: {
      selector: '.gamut-palette-solve',
      prefix: '--gamut--tp-',
      publicRegisters: [
        ...Array.from({ length: 6 }, (_, i) => ({ name: `--gamut-out-${i + 1}`, syntax: '<color>', inherits: true, initial: 'transparent' })),
        { name: '--gamut-palette-audit', syntax: '<color>', inherits: true, initial: 'oklab(0 0 0 / 1)' },
      ],
      extraRules: [adCls.css],
    },
    fnOpts: null,
  };
}

// ============================================================================
// PART 12: system (Bank t — whole-system :root accessible design system solver)
// ============================================================================
const SYS_RAMP_STEPS = [
  [50,  0.97, 0.02],
  [100, 0.93, 0.05],
  [200, 0.86, 0.10],
  [300, 0.77, 0.14],
  [400, 0.67, 0.18],
  [500, 0.57, 0.20],
  [600, 0.48, 0.18],
  [700, 0.40, 0.16],
  [800, 0.32, 0.12],
  [900, 0.24, 0.08],
  [950, 0.16, 0.05],
];

const HARMONY_DEG = [
  ['analogous', 30],
  ['complementary', 180],
  ['triadic', 120],
  ['split', 150],
];

function makeSystemEntry() {
  const d = new Dag('system');
  d.meta.bank = 't';
  const P = '--gamut--ty-';

  const brand = d.input('--gamut-brand', { kind: 'color', defaultVal: '#2563eb', noneSafe: true, symbolic: true });

  // Media-driven defaults overridable by class modifiers / @container style() / if()
  const mqd = d.select([{ cond: { kind: 'media', query: '(prefers-color-scheme: dark)' }, value: d.num(1) }], d.num(0));
  const mqc = d.select([{ cond: { kind: 'media', query: '(prefers-contrast: more)' }, value: d.num(1) }], d.num(0));
  const mqBs = d.select([
    { cond: { kind: 'media', query: '(color-gamut: rec2020)' }, value: d.num(1.2, 3) },
    { cond: { kind: 'media', query: '(color-gamut: p3)' }, value: d.num(1.14, 4) },
  ], d.num(1));
  const mqGo = d.select([
    { cond: { kind: 'media', query: '(color-gamut: rec2020)' }, value: d.kw('rec2020') },
    { cond: { kind: 'media', query: '(color-gamut: p3)' }, value: d.kw('display-p3') },
  ], d.kw('srgb'));

  const dk = d.input(`${P}dk`, { kind: 'num', fallback: mqd, range: [0, 1] });
  const hc = d.input(`${P}hc`, { kind: 'num', fallback: mqc, range: [0, 1] });
  const bs = d.input(`${P}bs`, { kind: 'num', fallback: mqBs, range: [1, 1.5] });
  const hr = d.input(`${P}hr`, { kind: 'num', defaultVal: 180, range: [0, 360] });
  const goSp = d.input(`${P}go`, { kind: 'kw', fallback: mqGo });

  const fitPipe = (src) => d.rel(src, goSp, RGB.map((c) => clamp01(d, d.ch(c))), 1);

  // Normalized chroma-weighted hue vector
  const uWithC = d.rel(brand, 'oklab', [clamp01(d, 'l'), 'a', 'b'], d.hypot('a', 'b'));
  const uScale = d.div(d.min(1, d.div('alpha', d.num(0.18, 3))), d.max(d.num(1e-5, 5), 'alpha'));
  const uPin = d.pin(
    d.rel(uWithC, 'oklab', ['l', d.mul('a', uScale), d.mul('b', uScale)], 1),
    { name: 'u', reason: 'sys-hue' },
  );
  d.output('--gamut-sys-hue', uPin);

  // Simultaneous feasible-region contrast repair kernel
  const yLum = clamp01(d, wcagDot(d, [0.212639, 0.715169, 0.072192]));
  const repairPipe = (src) => {
    const withY = d.rel(src, 'srgb-linear', RGB, yLum);
    const mExpr = d.min(
      1,
      d.div(
        d.sub(d.add(d.num(0.162, 4), d.mul(d.num(0.363, 4), dk)), d.mul(d.add(d.num(0.02, 3), d.mul(d.num(0.025, 4), dk)), hc)),
        d.max(d.num(1e-6, 6), d.add('alpha', d.mul(dk, d.sub(1, d.mul(2, 'alpha'))))),
      ),
    );
    const withM = d.rel(withY, 'srgb-linear', RGB, mExpr);
    const aff = d.rel(withM, 'srgb-linear', RGB.map((c) => d.add(d.mul('alpha', d.ch(c)), d.mul(dk, d.sub(1, 'alpha')))), 1);
    return fitPipe(aff);
  };

  // Polarity ink kernel
  const onInkPipe = (src) => {
    const pol = d.rel(src, 'srgb-linear', RGB, d.pos(d.sub(wcagDot(d, [0.212639, 0.715169, 0.072192]), d.num(0.28, 3))));
    const invA = d.sub(1, 'alpha');
    return d.rel(pol, 'srgb', [invA, invA, invA], 1);
  };

  const surfExpr = (lL, lD, hcShift = d.mul(d.num(0.02, 3), hc, d.sub(1, d.mul(4, dk)))) => {
    const lE = d.add(d.num(lL, 3), d.mul(d.num(+(lD - lL).toFixed(3), 3), dk), hcShift);
    const cE = d.mul(d.num(0.01, 3), d.sub(1, hc));
    return fitPipe(d.rel(uPin, 'oklab', [lE, d.mul('a', cE), d.mul('b', cE)], 1));
  };

  // Surfaces & borders
  d.output('--gamut-sys-bg', surfExpr(0.98, 0.16));
  d.output('--gamut-sys-surface', surfExpr(0.95, 0.21));
  d.output('--gamut-sys-surface-raised', surfExpr(0.99, 0.27));
  d.output('--gamut-sys-border', surfExpr(0.80, 0.34, d.mul(d.num(0.32, 3), hc, d.sub(d.mul(2, dk), 1))));

  // Brand primary, hover, secondary, focus
  const cBoost = d.mul(d.add(1, d.mul(d.num(0.06, 3), dk)), bs);
  const p0 = d.pin(fitPipe(d.rel(brand, 'oklch', [clamp01(d, 'l'), d.mul('c', cBoost), 'h'], 1)), { name: 'p0', reason: 'sys-p0' });
  const s0 = fitPipe(d.rel(brand, 'oklch', [clamp01(d, 'l'), d.mul('c', cBoost), d.add('h', hr)], 1));
  const primary = d.pin(repairPipe(p0), { name: 'p1', reason: 'sys-primary' });
  const secondary = repairPipe(s0);
  d.output('--gamut-sys-primary', primary);
  d.output('--gamut-sys-primary-hover', fitPipe(d.rel(primary, 'oklab', [d.add('l', d.mul(d.num(0.06, 3), d.sub(d.mul(2, dk), 1))), 'a', 'b'], 1)));
  d.output('--gamut-sys-secondary', secondary);

  const focusCh = d.rel(uPin, 'oklab', ['l', 'a', 'b'], d.hypot('a', 'b'));
  d.output(
    '--gamut-sys-focus',
    fitPipe(d.rel(
      focusCh,
      'oklab',
      [
        d.add(d.num(0.44, 3), d.mul(d.num(0.36, 3), dk), d.mul(d.num(0.06, 3), hc, d.sub(d.mul(2, dk), 1))),
        d.mul('a', d.num(0.18, 3), bs),
        d.sub(d.mul('b', d.num(0.18, 3), bs), d.mul(d.num(0.18, 3), d.sub(1, 'alpha'))),
      ],
      1,
    )),
  );

  // Text tokens
  d.output('--gamut-sys-ink', surfExpr(0.18, 0.96, d.mul(d.num(0.18, 3), hc, d.sub(d.mul(2, dk), 1))));
  d.output('--gamut-sys-ink-muted', surfExpr(0.43, 0.77, d.mul(d.num(0.13, 3), hc, d.sub(d.mul(2, dk), 1))));
  d.output('--gamut-sys-on-primary', onInkPipe(primary));
  d.output('--gamut-sys-on-secondary', onInkPipe(secondary));

  // 4-observer CVD-safe semantic states with brand collision avoidance
  const linDk = (vL, vD) => {
    const a = +vL.toFixed(2), b = +vD.toFixed(2), diff = +(b - a).toFixed(2);
    if (diff === 0) return d.num(a, 3);
    if (a === 0) return d.mul(d.num(diff, 3), dk);
    return d.add(d.num(a, 3), d.mul(d.num(diff, 3), dk));
  };
  for (const s of SEMANTIC_ANCHORS) {
    const L0 = linDk(s.light[0], s.dark[0]);
    const A0 = linDk(s.light[1], s.dark[1]);
    const B0 = linDk(s.light[2], s.dark[2]);
    const dL = linDk(s.lightAlt[0] - s.light[0], s.darkAlt[0] - s.dark[0]);
    const dA = linDk(s.lightAlt[1] - s.light[1], s.darkAlt[1] - s.dark[1]);
    const dB = linDk(s.lightAlt[2] - s.light[2], s.darkAlt[2] - s.dark[2]);
    const hcTerm = d.mul(d.num(s.hcDeltaL, 3), hc, d.sub(d.mul(2, dk), 1));
    const hitA = d.rel(
      primary,
      'oklab',
      [0, 0, 0],
      d.pos(d.sub(d.num(0.14, 3), d.hypot(d.sub('l', L0), d.sub('a', A0), d.sub('b', B0)))),
    );
    d.output(
      `--gamut-sys-${s.name}`,
      fitPipe(d.rel(hitA, 'oklab', [d.add(L0, hcTerm, d.mul('alpha', dL)), d.add(A0, d.mul('alpha', dA)), d.add(B0, d.mul('alpha', dB))], 1)),
    );
  }

  // 11-step perceptual tonal ramp with ZCAM Bartleson-Breneman dark-surround shaping
  const ru = d.rel(uPin, 'oklab', ['l', d.mul('a', d.add(1, d.mul(d.num(0.08, 3), dk)), bs), d.mul('b', d.add(1, d.mul(d.num(0.08, 3), dk)), bs)], 1);
  for (const [step, lL, cMax] of SYS_RAMP_STEPS) {
    const lD = +(lL ** ZCAM_BB_EXP).toFixed(2);
    const lE = d.add(d.num(lL, 3), d.mul(d.num(+(lD - lL).toFixed(2), 3), dk));
    d.output(`--gamut-sys-${step}`, fitPipe(d.rel(ru, 'oklab', [lE, d.mul(d.num(cMax, 3), 'a'), d.mul(d.num(cMax, 3), 'b')], 1)));
  }

  // Single-class modifiers (0 ancestors required)
  d.addModifier('.gamut-system-dark', [{ name: `${P}dk`, node: d.num(1) }]);
  d.addModifier('.gamut-system-light', [{ name: `${P}dk`, node: d.num(0) }]);
  d.addModifier('.gamut-system-hc', [{ name: `${P}hc`, node: d.num(1) }]);
  d.addModifier('.gamut-system-srgb', [{ name: `${P}bs`, node: d.num(1) }, { name: `${P}go`, node: d.kw('srgb') }]);
  d.addModifier('.gamut-system-p3', [{ name: `${P}bs`, node: d.num(1.14, 4) }, { name: `${P}go`, node: d.kw('display-p3') }]);
  d.addModifier('.gamut-system-rec2020', [{ name: `${P}bs`, node: d.num(1.2, 3) }, { name: `${P}go`, node: d.kw('rec2020') }]);
  for (const [k, deg] of HARMONY_DEG) {
    d.addModifier(`.gamut-system-${k}`, [{ name: `${P}hr`, node: d.num(deg) }]);
  }

  // Companion .gamut-card auto-inversion DAG
  const cd = new Dag('card');
  const cardBg = cd.input('--gamut-card-bg', {
    kind: 'color',
    fallback: cd.input('--gamut-sys-surface', { kind: 'color', defaultVal: '#f1f5f9', noneSafe: true, symbolic: false }),
    noneSafe: true,
    symbolic: true,
  });
  const cardHc = cd.input(`${P}hc`, { kind: 'num', defaultVal: 0, range: [0, 1] });
  const cardPol = cd.pin(
    cd.rel(cardBg, 'srgb-linear', RGB, cd.pos(cd.sub(wcagDot(cd, [0.212639, 0.715169, 0.072192]), cd.num(0.28, 3)))),
    { name: 'cp0', reason: 'card-polarity' },
  );
  const invCa = cd.sub(1, 'alpha');
  cd.output('--gamut-sys-ink', cd.rel(cardPol, 'srgb', [invCa, invCa, invCa], 1));
  cd.output('--gamut-sys-ink-muted', cd.rel(cardPol, 'oklab', [cd.add(cd.sub(cd.num(0.8, 3), cd.mul(cd.num(0.38, 3), 'alpha')), cd.mul(cd.num(0.14, 3), cardHc, cd.sub(1, cd.mul(2, 'alpha')))), 0, 0], 1));
  cd.output('--gamut-sys-border', cd.rel(cardPol, 'oklab', [cd.add(cd.num(0.54, 3), cd.mul(cd.num(0.26, 3), 'alpha'), cd.mul(cd.num(0.22, 3), cardHc, cd.sub(1, cd.mul(2, 'alpha')))), 0, 0], 1));
  const cdSched = scheduleDag(cd, { strictIntervals: true, strictSymbolic: true, maxBarriers: 2 });
  const cdCls = lowerClass(cd, cdSched, { selector: '.gamut-card', prefix: '--gamut--ty-' });

  const containerAndIfRules = [
    cdCls.css,
    `@container style(--gamut-scheme: dark) { .gamut-system { ${P}dk: 1; } }`,
    `@container style(--gamut-scheme: light) { .gamut-system { ${P}dk: 0; } }`,
    `@container style(--gamut-contrast: high) { .gamut-system { ${P}hc: 1; } }`,
    `@container style(--gamut-contrast: normal) { .gamut-system { ${P}hc: 0; } }`,
    ...HARMONY_DEG.filter(([k]) => k !== 'complementary').map(([k, deg]) =>
      `@container style(--gamut-harmony: ${k}) { .gamut-system { ${P}hr: ${deg}; } }`,
    ),
    `${IF_SUPPORTS} { .gamut-system { ${P}dk: if(style(--gamut-scheme: dark): 1; style(--gamut-scheme: light): 0; else: initial); ${P}hc: if(style(--gamut-contrast: high): 1; style(--gamut-contrast: normal): 0; else: initial); ${P}hr: if(style(--gamut-harmony: analogous): 30; style(--gamut-harmony: triadic): 120; style(--gamut-harmony: split): 150; else: 180); } }`,
  ];

  return {
    dag: d,
    scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 3 },
    clsOpts: {
      selector: '.gamut-system',
      prefix: P,
      publicRegisters: [
        { name: '--gamut-sys-hue', syntax: '<color>', inherits: true, initial: 'oklab(.5 0 0)' },
        { name: '--gamut-sys-primary', syntax: '<color>', inherits: true, initial: '#2563eb' },
      ],
      extraRules: containerAndIfRules,
    },
    fnOpts: null,
  };
}

// ============================================================================
// PART 13: ramp (Bank t — 11-step perceptual gamut-fitted accessible ramp)
// ============================================================================
function makeRampEntry() {
  const d = new Dag('ramp');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const seedIn = d.input('--gamut-seed', { kind: 'color', defaultVal: '#3b82f6', noneSafe: true, symbolic: true });
  const dkIn = d.input('--gamut-ramp-dark', { kind: 'num', defaultVal: 0, range: [0, 1] });
  const lcIn = d.input('--gamut-contrast', { kind: 'num', defaultVal: 75, range: [-Infinity, Infinity] });
  const dk = clamp01(d, dkIn);
  const lcTxt = d.clamp(45, lcIn, 100);

  const defaultSurf = d.mix('srgb', d.color('srgb', [11 / 255, 15 / 255, 25 / 255], 1), d.color('srgb', [1, 1, 1], 1), { pA: dk });
  const surfIn = d.input('--gamut-surface', { kind: 'color', fallback: defaultSurf, noneSafe: true, symbolic: true });

  // Shared luminance-locked hue-preserving sRGB gamut-fit pipe
  const yLum = clamp01(d, wcagDot(d, WCAG_WEIGHTS));
  const gScale = d.min(
    1,
    d.div('alpha', d.max(d.num(1e-6, 6), d.sub('alpha', d.min('r', 'g', 'b')))),
    d.div(d.sub(1, 'alpha'), d.max(d.num(1e-6, 6), d.sub(d.max('r', 'g', 'b'), 'alpha'))),
  );
  const fitSrgb = (src) => d.rel(
    d.rel(src, sp, RGB, yLum),
    sp,
    RGB.map((c) => d.add('alpha', d.mul(gScale, d.sub(d.ch(c), 'alpha')))),
    1,
  );
  const clampSrgb = (src) => d.rel(src, 'srgb', RGB.map((c) => clamp01(d, d.ch(c))), 1);

  // Seed chromaticity carrier
  const sdC = d.rel(seedIn, 'oklab', [0, 'a', 'b'], d.hypot('a', 'b'));
  const sdP = d.rel(
    sdC,
    'oklab',
    [
      d.min(d.num(0.28, 3), d.max(d.mul(d.num(1.15, 4), 'alpha'), d.clamp(0, d.sub(d.mul(d.num(2.8, 3), 'alpha'), d.num(0.084, 4)), d.num(0.14, 3)))),
      d.div('a', d.max(d.num(1e-5, 5), 'alpha')),
      d.div('b', d.max(d.num(1e-5, 5), 'alpha')),
    ],
    d.min(1, d.div('alpha', d.num(0.035, 4))),
  );
  const sd = d.pin(
    d.rel(sdP, 'oklab', [d.div(d.mul(d.num(0.04, 3), 'alpha'), d.max(d.num(1e-5, 5), 'l')), d.mul('l', 'a'), d.mul('l', 'b')], 1),
    { name: 'sd', reason: 'ramp-seed-carrier' },
  );

  // 11 perceptual gamut-fitted stops (--gamut-50 .. --gamut-950)
  for (const [stop, L, bell] of RAMP_STOPS) {
    const chA = bell === 1 ? 'a' : d.mul(d.num(bell, 4), 'a');
    const chB = bell === 1 ? 'b' : d.mul(d.num(bell, 4), 'b');
    d.output(`--gamut-${stop}`, fitSrgb(d.rel(sd, 'oklab', [d.num(L, 4), chA, chB], 1)));
  }

  // Resolved background surface
  const bg = d.pin(d.rel(surfIn, sp, RGB.map((c) => clamp01(d, d.ch(c))), 1), { name: 'bg', reason: 'ramp-bg' });
  d.output('--gamut-bg', bg);

  // 2-stage APCA solver register (r = yText, g = yMuted, b = pole)
  const bgP = d.pos(d.sub(d.num(0.342, 4), 'alpha'));
  const bgPow = d.rel(
    d.rel(bg, sp, RGB, yLum),
    sp,
    [
      d.pow(d.max(d.num(0.005, 4), 'alpha'), d.add(d.num(0.56, 3), d.mul(d.num(0.09, 3), bgP))),
      d.add(d.div(lcTxt, 114), d.num(0.062, 4)),
      0,
    ],
    d.add(0.5, d.mul(0.5, bgP)),
  );
  const ap = d.pin(
    d.rel(
      bgPow,
      sp,
      [
        clamp01(d, d.pow(d.max(0, d.add('r', d.mul(d.sub(d.mul(4, 'alpha'), 3), 'g'))), d.sub(d.num(1.896, 4), d.mul(d.num(0.283, 4), 'alpha')))),
        clamp01(d, d.pow(d.max(0, d.add('r', d.mul(d.sub(d.mul(4, 'alpha'), 3), d.max(d.num(0.5883, 5), d.sub('g', d.num(0.1316, 5)))))), d.sub(d.num(1.896, 4), d.mul(d.num(0.283, 4), 'alpha')))),
        d.sub(d.mul(2, 'alpha'), 1),
      ],
      1,
    ),
    { name: 'ap', reason: 'ramp-apca' },
  );

  // Surface elevation & border tokens
  const bgPole = d.pos(d.sub(d.num(0.7, 3), 'l'));
  const surfaceStep = (dLight, dDark, chromaMul) => {
    const shifted = d.rel(bg, 'oklab', [d.add('l', d.num(dLight, 4), d.mul(d.num(+(dDark - dLight).toFixed(4), 4), bgPole)), 'a', 'b'], 1);
    const tint = d.rel(sd, 'oklab', [0.5, d.mul(d.num(+(25 * chromaMul).toFixed(4), 4), 'l', 'a'), d.mul(d.num(+(25 * chromaMul).toFixed(4), 4), 'l', 'b')], 1);
    return clampSrgb(d.rel(d.mix('oklab', shifted, tint), 'oklab', [d.sub(d.mul(2, 'l'), 0.5), d.mul(2, 'a'), d.mul(2, 'b')], 1));
  };
  d.output('--gamut-surface-1', surfaceStep(-0.025, 0.045, 0.008));
  d.output('--gamut-surface-2', surfaceStep(-0.060, 0.095, 0.014));
  d.output('--gamut-border', surfaceStep(-0.150, 0.190, 0.020));

  // Text & muted text via hardware oklab cbrt(yTarget)
  const textTok = (ch, mul) => clampSrgb(d.mix(
    'oklab',
    d.rel(d.rel(ap, sp, [ch, ch, ch], 1), 'oklab', ['l', null, null], 1),
    d.rel(sd, 'oklab', [null, d.mul(d.num(mul, 3), 'l', 'a'), d.mul(d.num(mul, 3), 'l', 'b')], 1),
  ));
  d.output('--gamut-text', textTok('r', 0.4));
  d.output('--gamut-text-muted', textTok('g', 0.55));

  // Accent & accent-text
  d.output(
    '--gamut-accent',
    fitSrgb(d.mix(
      'oklab',
      d.rel(sd, 'oklab', [null, 'a', 'b'], 1),
      d.rel(d.rel(ap, sp, ['b', 'b', 'b'], 1), 'oklab', [d.add(d.num(0.45, 3), d.mul(d.num(0.43, 3), 'l')), null, null], 1),
    )),
  );
  const accTxtCh = d.sub(d.num(0.99, 3), d.mul(d.num(0.96, 3), 'b'));
  d.output('--gamut-accent-text', d.rel(ap, 'srgb', [accTxtCh, accTxtCh, accTxtCh], 1));

  d.addModifier('.gamut-ramp-dark', [{ name: '--gamut-ramp-dark', node: d.num(1) }]);
  d.addModifier('.gamut-ramp-light', [{ name: '--gamut-ramp-dark', node: d.num(0) }]);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 4 },
    clsOpts: {
      selector: '.gamut-ramp',
      prefix: '--gamut--tm-',
    },
    fnOpts: null,
  };
}

// ============================================================================
// EXPORTED CONTRACT: buildContrastDags() & compileContrastBundle()
// ============================================================================

export function buildContrastDags() {
  const entries = [
    ['readable-text', makeReadableTextEntry()],
    ['contrast-color', makeContrastColorEntry()],
    ['contrast-score', makeContrastScoreEntry()],
    ['apca-text', makeApcaTextEntry()],
    ['wcag-cvd', makeWcagCvdEntry()],
    ['brand-repair', makeBrandRepairEntry()],
    ['theme-solve', makeThemeSolveEntry()],
    ['cvd-sim', makeCvdSimEntry()],
    ['daltonize', makeDaltonizeEntry()],
    ['crisp', makeCrispEntry()],
    ['palette-solve', makePaletteSolveEntry()],
    ['system', makeSystemEntry()],
    ['ramp', makeRampEntry()],
  ];
  return new Map(entries);
}

const FIXED_PINNED_PROPS = new Set([
  '--gamut--rb-o',
  '--gamut--rb-t',
  '--gamut--gma-tgt',
]);

// Canonical Bank `t` register slot alignment across solve parts (`apca-text`, `wcag-cvd`, `theme-solve`)
// so identical `solveLinearRay` (`t0..t6`) and `obs4Luminances` (`t7..t10`) rules lift across selectors.
const CANONICAL_T_SLOTS = Object.freeze({
  offx: 0, q1: 1, q2: 2, q3: 3, pole: 4, lim0: 5, off: 6,
  yb0: 7, yb1: 8, yf0: 9, yf1: 10,
});
// Mutually-exclusive Bank `t` slots for palette-solve:
//   t0..t6 = bg, a1..a6 (shared base)
//   t7..t12 = vp0..vp4 and three lower peer sums on `.gamut-palette-solve:not(.gamut-palette-audit)`
//   t7..t12 = ov0..ov5 on `.gamut-palette-solve.gamut-palette-audit`
const PALETTE_T_SLOTS = Object.freeze({
  bg: 0, a1: 1, a2: 2, a3: 3, a4: 4, a5: 5, a6: 6,
  vp0: 7, vp1: 8, vp2: 9, vp3: 10, vp4: 11, vp5: 12,
  ov0: 7, ov1: 8, ov2: 9, ov3: 10, ov4: 11, ov5: 12,
});

function hashStr52(str) {
  let h1 = 0xdeadbeef ^ str.length, h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const escapeReC = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function splitTopDeclsC(body) {
  const out = [];
  let cur = '', d = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '(') d++;
    else if (ch === ')') d--;
    if (ch === ';' && d === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Format a 3x3 wide-gamut matrix into a compact relative-color channel tuple (exact match to WIDE_SPECS).
function fmtWideMatTuple(M, { clamp = false, sf = 4 } = {}) {
  return M.map((row) => {
    const parts = [];
    for (let j = 0; j < 3; j++) {
      const v = +row[j].toFixed(sf);
      if (Math.abs(v) < 1e-9) continue;
      const absV = String(Math.abs(v)).replace(/^0\./, '.');
      const term = Math.abs(v - 1) < 1e-9 ? RGB[j] : Math.abs(v + 1) < 1e-9 ? RGB[j] : `${absV} * ${RGB[j]}`;
      if (!parts.length) parts.push(v < 0 ? `-${term}` : term);
      else parts.push(v < 0 ? ` - ${term}` : ` + ${term}`);
    }
    const expr = parts.join('');
    return clamp ? `clamp(0, ${expr}, 1)` : `calc(${expr})`;
  }).join(' ');
}

const WIDE_IN_BASE = 'srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)';
const WIDE_IN_P3 = `srgb-linear ${fmtWideMatTuple(WIDE_SPECS['display-p3'].IN, { clamp: true })}`;
const WIDE_IN_R20 = `srgb-linear ${fmtWideMatTuple(WIDE_SPECS.rec2020.IN, { clamp: true })}`;
const WIDE_OUT_BASE = 'srgb-linear r g b';
const WIDE_OUT_P3 = `srgb-linear ${fmtWideMatTuple(WIDE_SPECS['display-p3'].OUT, { clamp: false })}`;
const WIDE_OUT_R20 = `srgb-linear ${fmtWideMatTuple(WIDE_SPECS.rec2020.OUT, { clamp: false })}`;
const WIDE_SP_BASE = 'srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1';
const WIDE_SP_WIDE = 'srgb-linear r g b / 1';

// Content-address part-local `rm*` macros + collapse 18 scalar inM/outM vars & toOut selects into
// 3 shared wide-gamut macros (`--gamut--cs-win`, `--gamut--cs-wout`, `--gamut--cs-wsp`).
function normalizeSharedPartCss(css, { partName, selector, prefix, isWide, isCa }) {
  let out = css;

  // 1. Flatten contrast-score's supports('if') indirection vars (--gamut--ts-m0/m1) directly onto public outputs
  //    and strip the dummy `--gamut--ts-r: var(--gamut--rb-t)` reachability alias.
  if (partName === 'contrast-score') {
    const map = new Map();
    out = out.replace(/--gamut--ts-r:\s*var\(--gamut--rb-t\);?\s*/g, '');
    out = out.replace(/(--gamut-(?:wcag|apca)):\s*var\((--gamut--ts-m\d+)\);?\s*/g, (_, pub, priv) => {
      map.set(priv, pub);
      return '';
    });
    for (const [priv, pub] of map) {
      out = out.replace(new RegExp(`${escapeReC(priv)}:\\s*[01];?\\s*`, 'g'), '');
      out = out.replace(new RegExp(`${escapeReC(priv)}(?![\\w-])`, 'g'), pub);
    }
    return out;
  }

  // 1b. Hoist `contrast-color` cascading fallback `fbB` (repeated 15x across cands[1..5] in overB/leaf)
  if (partName === 'contrast-color') {
    const fbRe = /var\(--gamut-try-1, var\(--gamut-try-2, var\(--gamut-try-3, var\(--gamut-try-4, var\(--gamut-try-5, var\(--gamut-try-6, black\)\)\)\)\)\)/;
    const hit = fbRe.exec(out);
    if (hit && out.split(hit[0]).length - 1 >= 3) {
      out = out.replaceAll(hit[0], 'var(--gamut--tc-fb, 0)');
      out = out.replace(/^(\.gamut-contrast-color\s*\{)/m, `$1 --gamut--tc-fb: ${hit[0]};`);
    }
    return out;
  }

  // 1c. Isolate `palette-solve` vp0..vp5 pair caches inside `:not(.gamut-palette-audit)` and strip evalDag fallbacks
  //     from `var(--gamut--tp-s0..5, ...)` so `--gamut-out-1..6` never references `t7..t11` when `.gamut-palette-audit` runs!
  if (partName === 'palette-solve') {
    // CSS gets the selected peer sums and the full-strength observer metric.
    // Only the numeric evaluator needs the expanded DAG fallbacks.
    const cssFallback = new Map([
      ['--gamut--tp-gap', ', alpha'],
      ['--gamut--tp-severity-metric', ', var(--gamut--tp-fullstrength)'],
    ]);
    const stripVarFallback = (str) => {
      let res = '';
      let i = 0;
      const re = /var\((--gamut--tp-(?:s\d+|gap|severity-metric)),\s*/g;
      while (i < str.length) {
        re.lastIndex = i;
        const m = re.exec(str);
        if (!m) { res += str.slice(i); break; }
        res += str.slice(i, m.index) + `var(${m[1]}${cssFallback.get(m[1]) ?? ''})`;
        let j = m.index + m[0].length;
        let depth = 1;
        while (j < str.length && depth > 0) {
          if (str[j] === '(') depth++;
          else if (str[j] === ')') depth--;
          j++;
        }
        i = j;
      }
      return res;
    };
    out = stripVarFallback(out);
    // Move `--gamut--tp-vp0..5` declarations from `.gamut-palette-solve` into `.gamut-palette-solve:not(.gamut-palette-audit)`
    const mainRe = /^(\.gamut-palette-solve)\s*\{\s*([^}]+)\s*\}$/m;
    const notRe = /^(\.gamut-palette-solve:not\(\.gamut-palette-audit\))\s*\{\s*([^}]+)\s*\}$/m;
    const mm = mainRe.exec(out);
    const nm = notRe.exec(out);
    if (mm && nm) {
      const vpDecls = [];
      const keptMain = [];
      for (const dec of splitTopDeclsC(mm[2])) {
        if (/^--gamut--tp-vp\d+\s*:/.test(dec)) vpDecls.push(dec);
        else keptMain.push(dec);
      }
      if (vpDecls.length) {
        out = out.replace(mm[0], `${mm[1]} { ${keptMain.map((d) => `${d};`).join(' ')} }`);
        const curNot = notRe.exec(out);
        if (curNot) {
          out = out.replace(curNot[0], `${curNot[1]} { ${vpDecls.map((d) => `${d};`).join(' ')} ${curNot[2].trim()} }`);
        }
      }
    }
    return out;
  }

  // 2. Hoist repeated dk/hc/bs/fitPipe/surfExpr/onInkPipe patterns in `system` (slashes ~3.5 KB raw)
  if (partName === 'system') {
    const m = /^(\.gamut-system\s*\{)([^}]+)(\})/m.exec(out);
    if (m) {
      const hoists = [];
      let body = m[2];
      const hoistRe = (re, nm, minHits = 3, guard = false) => {
        const hit = re.exec(body);
        if (!hit) return;
        const pat = hit[0];
        if (body.split(pat).length - 1 >= minHits) {
          body = body.replaceAll(pat, guard ? `var(${nm}, 0)` : `var(${nm})`);
          hoists.push(`${nm}: ${pat};`);
        }
      };
      hoistRe(/var\(--gamut--ty-go, var\(--gamut--ty-m\d+\)\) clamp\(0, r, 1\) clamp\(0, g, 1\) clamp\(0, b, 1\)/, '--gamut--ty-fit', 3, false);
      hoistRe(/var\(--gamut--ty-dk, var\(--gamut--ty-m\d+\)\)/, '--gamut--ty-d', 3, true);
      hoistRe(/var\(--gamut--ty-hc, var\(--gamut--ty-m\d+\)\)/, '--gamut--ty-h', 3, true);
      hoistRe(/var\(--gamut--ty-bs, var\(--gamut--ty-m\d+\)\)/, '--gamut--ty-b', 3, true);
      hoistRe(/calc\(a \* \.01 \* \(1 - var\(--gamut--ty-h, 0\)\)\) calc\(b \* \.01 \* \(1 - var\(--gamut--ty-h, 0\)\)\)/, '--gamut--ty-sc', 4, true);
      hoistRe(/calc\(var\(--gamut--ty-h, 0\) \* \(2 \* var\(--gamut--ty-d, 0\) - 1\)\)/, '--gamut--ty-hd', 3, true);
      if (hoists.length) {
        out = out.slice(0, m.index) + m[1] + ' ' + hoists.join(' ') + ' ' + body.trim() + ' ' + m[3] + out.slice(m.index + m[0].length);
      }
    }
    return out;
  }

  if (!isCa) return out;

  // 3. Parse main rule & @container rules for CA parts
  const lines = out.split('\n');
  let mainIdx = -1;
  let mainDecls = [];
  const ctrIdxByCond = new Map();
  const ctrDeclsByCond = new Map();

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const bm = new RegExp(`^${escapeReC(selector)}\\s*\\{\\s*(.+?)\\s*\\}$`).exec(t);
    if (bm && mainIdx < 0) {
      mainIdx = i;
      mainDecls = splitTopDeclsC(bm[1]);
      continue;
    }
    const cm = new RegExp(`^@container\\s+([^{]+?)\\s*\\{\\s*${escapeReC(selector)}\\s*\\{\\s*(.+?)\\s*\\}\\s*\\}$`).exec(t);
    if (cm) {
      const cond = cm[1].trim();
      ctrIdxByCond.set(cond, i);
      ctrDeclsByCond.set(cond, splitTopDeclsC(cm[2]));
    }
  }
  if (mainIdx < 0) return out;

  // 4. For wide-gamut parts: collapse 18 scalar inM/outM vars & toOut selects into 3 shared macros
  if (isWide) {
    const baseMap = new Map();
    for (const d of mainDecls) {
      const idx = d.indexOf(':');
      if (idx > 0) baseMap.set(d.slice(0, idx).trim(), d.slice(idx + 1).trim());
    }
    const p3Cond = 'style(--gamut-target: display-p3)';
    const r20Cond = 'style(--gamut-target: rec2020)';
    const p3Map = new Map();
    const r20Map = new Map();
    for (const d of ctrDeclsByCond.get(p3Cond) ?? []) {
      const idx = d.indexOf(':');
      if (idx > 0) p3Map.set(d.slice(0, idx).trim(), d.slice(idx + 1).trim());
    }
    for (const d of ctrDeclsByCond.get(r20Cond) ?? []) {
      const idx = d.indexOf(':');
      if (idx > 0) r20Map.set(d.slice(0, idx).trim(), d.slice(idx + 1).trim());
    }

    // Identify candidate inM rows (`clamp(0, var(s)*r + ..., 1)`) and outM rows (`calc(var(s)*r + ...)`)
    // IMPORTANT: only drop rows/scalars that actually belong to the 3-row `srgb-linear var(r0) var(r1) var(r2)`
    // `inM`/`outM` relMacros — NEVER drop `wcagDot(y)` (`calc(var(y0)*r + var(y1)*g + var(y2)*b)`)!
    const candInRows = new Map();
    const candOutRows = new Map();
    const rowInRe = /^clamp\(0, var\((--gamut--cs-s\w+)\) \* r \+ var\((--gamut--cs-s\w+)\) \* g \+ var\((--gamut--cs-s\w+)\) \* b, 1\)$/;
    const rowOutRe = /^calc\(var\((--gamut--cs-s\w+)\) \* r \+ var\((--gamut--cs-s\w+)\) \* g \+ var\((--gamut--cs-s\w+)\) \* b\)$/;
    for (const [k, v] of baseMap) {
      let m = rowInRe.exec(v);
      if (m) candInRows.set(k, [m[1], m[2], m[3]]);
      else if ((m = rowOutRe.exec(v))) candOutRows.set(k, [m[1], m[2], m[3]]);
    }

    const usedMatRows = new Set();
    const matScalars = new Set();
    const replaceMap = new Map(); // oldMacro -> --gamut--cs-win / --gamut--cs-wout
    const inlineToOut = new Map(); // toOut select var -> `color(from var(wide) var(--gamut--cs-wsp))`
    let hasWin = false, hasWout = false, hasWsp = false;

    for (const [k, v] of baseMap) {
      const rmM = /^srgb-linear var\((--gamut--cs-h\w+)\) var\((--gamut--cs-h\w+)\) var\((--gamut--cs-h\w+)\)$/.exec(v);
      if (rmM) {
        if (candInRows.has(rmM[1]) && candInRows.has(rmM[2]) && candInRows.has(rmM[3])) {
          replaceMap.set(k, '--gamut--cs-win');
          for (const rk of [rmM[1], rmM[2], rmM[3]]) {
            usedMatRows.add(rk);
            for (const s of candInRows.get(rk)) matScalars.add(s);
          }
          hasWin = true;
        } else if (candOutRows.has(rmM[1]) && candOutRows.has(rmM[2]) && candOutRows.has(rmM[3])) {
          replaceMap.set(k, '--gamut--cs-wout');
          for (const rk of [rmM[1], rmM[2], rmM[3]]) {
            usedMatRows.add(rk);
            for (const s of candOutRows.get(rk)) matScalars.add(s);
          }
          hasWout = true;
        }
      }
      // Match toOut select: base=`color(from <wide> srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)[ / 1])`, P3 & R20=`<wide>`
      const toM = /^color\(from (.+) srgb clamp\(0, r, 1\) clamp\(0, g, 1\) clamp\(0, b, 1\)(?: \/ 1)?\)$/.exec(v);
      if (toM && p3Map.get(k) === toM[1] && r20Map.get(k) === toM[1]) {
        inlineToOut.set(k, `color(from ${toM[1]} var(--gamut--cs-wsp))`);
        hasWsp = true;
      }
    }

    // Rewrite main decls: remove replaced macros & toOut selects & unused inM/outM rows/scalars
    const dropKeys = new Set([...replaceMap.keys(), ...inlineToOut.keys(), ...usedMatRows]);
    const rewriteVal = (val) => {
      let r = val;
      for (const [oldK, expr] of inlineToOut) r = r.replaceAll(`var(${oldK})`, expr);
      for (const [oldK, newK] of replaceMap) r = r.replaceAll(`var(${oldK})`, `var(${newK})`);
      return r;
    };
    const nextMain = [];
    for (const d of mainDecls) {
      const idx = d.indexOf(':');
      const k = d.slice(0, idx).trim();
      if (dropKeys.has(k)) continue;
      nextMain.push(`${k}: ${rewriteVal(d.slice(idx + 1).trim())}`);
    }
    if (hasWin) nextMain.push(`--gamut--cs-win: ${WIDE_IN_BASE}`);
    if (hasWout) nextMain.push(`--gamut--cs-wout: ${WIDE_OUT_BASE}`);
    if (hasWsp) nextMain.push(`--gamut--cs-wsp: ${WIDE_SP_BASE}`);

    // Prune any matScalars no longer referenced in mainDecls
    const mainJoined = nextMain.join(';');
    const finalMain = nextMain.filter((d) => {
      const k = d.slice(0, d.indexOf(':')).trim();
      return !matScalars.has(k) || mainJoined.includes(`var(${k})`);
    });
    const keptScalars = new Set(finalMain.map((d) => d.slice(0, d.indexOf(':')).trim()));
    mainDecls = finalMain;

    const rebuildCtr = (cond, winV, woutV, wspV) => {
      const prev = ctrDeclsByCond.get(cond) ?? [];
      const next = [];
      for (const d of prev) {
        const idx = d.indexOf(':');
        const k = d.slice(0, idx).trim();
        if (dropKeys.has(k)) continue;
        if (matScalars.has(k) && !keptScalars.has(k)) continue;
        next.push(`${k}: ${rewriteVal(d.slice(idx + 1).trim())}`);
      }
      if (hasWin) next.push(`--gamut--cs-win: ${winV}`);
      if (hasWout) next.push(`--gamut--cs-wout: ${woutV}`);
      if (hasWsp) next.push(`--gamut--cs-wsp: ${wspV}`);
      ctrDeclsByCond.set(cond, next);
    };
    rebuildCtr(p3Cond, WIDE_IN_P3, WIDE_OUT_P3, WIDE_SP_WIDE);
    rebuildCtr(r20Cond, WIDE_IN_R20, WIDE_OUT_R20, WIDE_SP_WIDE);
  }

  // 5. Content-address remaining part-local `rm*` macros into `--gamut--cs-rm<hash>` so identical macros lift across parts!
  const rmRe = new RegExp(`^${escapeReC(prefix)}rm\\d+$`);
  const rmRename = new Map();
  for (const d of mainDecls) {
    const idx = d.indexOf(':');
    const k = d.slice(0, idx).trim();
    const v = d.slice(idx + 1).trim();
    if (rmRe.test(k)) {
      rmRename.set(k, `--gamut--cs-rm${hashStr52(v)}`);
    }
  }
  const applyRename = (s) => (rmRename.size ? s.replace(/--[\w-]+/g, (tok) => rmRename.get(tok) ?? tok) : s);
  mainDecls = mainDecls.map(applyRename);
  lines[mainIdx] = `${selector} { ${mainDecls.map((d) => `${d};`).join(' ')} }`;
  for (const [cond, idx] of ctrIdxByCond) {
    const decls = (ctrDeclsByCond.get(cond) ?? []).map(applyRename);
    lines[idx] = decls.length ? `@container ${cond} { ${selector} { ${decls.map((d) => `${d};`).join(' ')} } }` : '';
  }
  return lines.filter(Boolean).join('\n');
}

// Bank-isolated private `inherits: false` <color> @property pooling:
//   - Bank `o` parts (`brand-repair`, `cvd-sim`, `daltonize`, `crisp`) pool strictly into `--gamut--v0..vN`
//   - Bank `t` parts (`readable-text`, ..., `ramp`) pool strictly into `--gamut--t0..tN`
//   - Zero overlap between Bank `o` and Bank `t` by construction!
function poolBankRegisters(partChunks) {
  const bankSlotMaps = { o: new Map(), t: new Map() };
  const pooledProps = new Map();
  const bankRegsUsed = { o: new Set(), t: new Set() };
  const renamedChunks = [];

  for (const { partName, bank, css } of partChunks) {
    const localProps = [];
    for (const m of css.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]+)\}/g)) {
      const [, name, body] = m;
      const syn = /syntax:\s*['"]([^'"]+)['"]/.exec(body)?.[1] ?? '';
      const inh = /inherits:\s*(true|false)/.exec(body)?.[1] ?? '';
      const ini = /initial-value:\s*([^;]+)/.exec(body)?.[1]?.trim() ?? '';
      localProps.push({ name, syn, inh, ini, full: m[0] });
    }

    const styleReferenced = new Set([...css.matchAll(/style\(\s*(--[\w-]+)/g)].map((m) => m[1]));
    const rename = new Map();
    const slotPrefix = bank === 'o' ? '--gamut--v' : '--gamut--t';
    const usedIdx = new Set();

    // Pre-assign canonical Bank `t` slots for solve parts & mutually-exclusive palette-solve/audit slots
    const isSolveT = partName === 'apca-text' || partName === 'wcag-cvd' || partName === 'theme-solve';
    const isPaletteT = partName === 'palette-solve';
    const privateColors = [];
    for (const p of localProps) {
      const isPrivateColor = p.name.startsWith('--gamut--')
        && p.inh === 'false'
        && p.syn === '<color>'
        && p.ini === 'transparent'
        && !FIXED_PINNED_PROPS.has(p.name)
        && !styleReferenced.has(p.name);
      if (isPrivateColor) {
        const suffix = p.name.slice(p.name.lastIndexOf('-') + 1);
        const slotMap = isSolveT ? CANONICAL_T_SLOTS : isPaletteT ? PALETTE_T_SLOTS : null;
        if (slotMap && Object.hasOwn(slotMap, suffix)) {
          const idx = slotMap[suffix];
          usedIdx.add(idx);
          const slot = `${slotPrefix}${idx}`;
          rename.set(p.name, slot);
          bankRegsUsed[bank].add(slot);
          if (!pooledProps.has(slot)) {
            pooledProps.set(slot, `@property ${slot} { syntax: '<color>'; inherits: false; initial-value: transparent; }`);
          }
        } else {
          privateColors.push(p);
        }
      } else if (p.name.startsWith('--gamut--')) {
        bankRegsUsed[bank].add(p.name);
      }
    }

    let nextIdx = 0;
    for (const p of privateColors) {
      while (usedIdx.has(nextIdx)) nextIdx++;
      const slot = `${slotPrefix}${nextIdx}`;
      usedIdx.add(nextIdx++);
      rename.set(p.name, slot);
      bankRegsUsed[bank].add(slot);
      if (!pooledProps.has(slot)) {
        pooledProps.set(slot, `@property ${slot} { syntax: '<color>'; inherits: false; initial-value: transparent; }`);
      }
    }

    bankSlotMaps[bank].set(partName, usedIdx.size);
    let outCss = css;
    if (rename.size > 0) {
      outCss = outCss.replace(/@property\s+(--[\w-]+)\s*\{[^}]+\}\n?/g, (m0, n) => (rename.has(n) ? '' : m0));
      outCss = outCss.replace(/--[\w-]+/g, (tok) => rename.get(tok) ?? tok);
    }

    // For Bank `t` solve parts, align clamped `bg` and `fg` locals onto shared Bank `t` names so
    // `obs4Luminances` and `solveLinearRay` downstream declarations match verbatim across parts!
    if (isSolveT) {
      const bgPat = /(--gamut--cs-h\w+):\s*(color\(from var\(--gamut-bg,[^)]+\) var\(--gamut--cs-win\) \/ 1\));/;
      const fgPat = /(--gamut--cs-h\w+):\s*(color\(from var\(--gamut-fg,[^)]+\) var\(--gamut--cs-win\) \/ 1\));/;
      const bm = bgPat.exec(outCss);
      if (bm) outCss = outCss.replaceAll(bm[1], '--gamut--ct-bg');
      const fm = fgPat.exec(outCss);
      if (fm) {
        outCss = outCss.replaceAll(fm[1], '--gamut--ct-fg');
      } else {
        // wcag-cvd uses seed only once (inside t0), so lower-class inlines it; hoist to --gamut--ct-fg so t0 lifts!
        const inlineFg = /color\(from var\(--gamut-fg,[^)]+\) var\(--gamut--cs-win\) \/ 1\)/.exec(outCss);
        if (inlineFg) {
          outCss = outCss.replaceAll(inlineFg[0], 'var(--gamut--ct-fg)');
          outCss = outCss.replace(/^(\.gamut-[a-z0-9-]+\s*\{)/m, `$1 --gamut--ct-fg: ${inlineFg[0]};`);
        }
      }
    }

    // Canonicalize CA parts AFTER bank register renaming & ct-bg/ct-fg alignment:
    //   1. Inline single-use per-channel `--gamut--cs-h*` used only inside a `--gamut--cs-rm*` macro
    //      so Machado / apcaEnc / apcaSoften macros match identically across all 5 CVD/APCA parts.
    //   2. Topologically re-hash `--gamut--cs-h*` and `--gamut--cs-rm*` so identical post-banking
    //      expressions (`toSrgbLin(t0)`, `toSrgbLin(ct-bg)`, `unflipped`, `t1..t3`, `t7..t10`) share names!
    if (outCss.includes('--gamut--cs-')) {
      const lines = outCss.split('\n');
      for (let li = 0; li < lines.length; li++) {
        const lm = /^(\.gamut-[a-z0-9-]+)\s*\{\s*(.+?)\s*\}$/.exec(lines[li].trim());
        if (!lm) continue;
        const decls = splitTopDeclsC(lm[2]).map((d) => {
          const idx = d.indexOf(':');
          return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
        });
        // Count total occurrences of each `--gamut--cs-h*` across all declarations in this part
        const fullText = outCss;
        const singleUseH = new Map();
        for (const { k, v } of decls) {
          if (!/^--gamut--cs-h\w+$/.test(k)) continue;
          const uses = fullText.split(`var(${k})`).length - 1;
          if (uses === 1 && !v.includes('color(') && !v.includes('color-mix(')) {
            singleUseH.set(k, v);
          }
        }
        // Inline those single-use channel rows directly into `--gamut--cs-rm*` macros
        const inlinedKeys = new Set();
        for (const d of decls) {
          if (!d.k.startsWith('--gamut--cs-rm')) continue;
          d.v = d.v.replace(/var\((--gamut--cs-h\w+)\)/g, (m, hk) => {
            if (singleUseH.has(hk)) { inlinedKeys.add(hk); return singleUseH.get(hk); }
            return m;
          });
        }
        const kept = decls.filter((d) => !inlinedKeys.has(d.k));

        // Topological re-hash of `--gamut--cs-h*` and `--gamut--cs-rm*`
        const declMap = new Map(kept.map((d) => [d.k, d]));
        const rehash = new Map();
        const visiting = new Set();
        const resolveKey = (k) => {
          if (rehash.has(k)) return rehash.get(k);
          const d = declMap.get(k);
          if (!d) return k;
          if (visiting.has(k)) return k;
          visiting.add(k);
          d.v = d.v.replace(/--gamut--cs-(?:h|rm)\w+/g, (dep) => resolveKey(dep));
          visiting.delete(k);
          const kind = k.startsWith('--gamut--cs-rm') ? 'rm' : 'h';
          // Distinguish Bank `t` local expressions referencing `--gamut--t*` or `--gamut--ct-*` from read-only shared macros
          const isTLocal = bank === 't' && (/--gamut--t\d+(?![\w-])/.test(d.v) || d.v.includes('--gamut--ct-'));
          const pfx = isTLocal ? `--gamut--ct-${kind}` : `--gamut--cs-${kind}`;
          const newK = `${pfx}${hashStr52(d.v)}`;
          rehash.set(k, newK);
          d.k = newK;
          return newK;
        };
        for (const d of kept) {
          if (/^--gamut--cs-(?:h|rm)\w+$/.test(d.k)) resolveKey(d.k);
        }
        for (const d of kept) {
          d.v = d.v.replace(/--gamut--cs-(?:h|rm)\w+/g, (dep) => rehash.get(dep) ?? dep);
        }
        lines[li] = `${lm[1]} { ${kept.map((d) => `${d.k}: ${d.v};`).join(' ')} }`;
        // Also apply rehash to any @container lines in this part
        if (rehash.size) {
          for (let lj = 0; lj < lines.length; lj++) {
            if (lj === li) continue;
            lines[lj] = lines[lj].replace(/--gamut--cs-(?:h|rm)\w+/g, (dep) => rehash.get(dep) ?? dep);
          }
        }
        break;
      }
      outCss = lines.join('\n');
    }

      // Align `yqs[0]` (`color(from var(--gamut--t0) var(--gamut--cs-rm...)/1)`) across apca-text & wcag-cvd
      // so the entire 700-byte `u012` inside `--gamut--t6` matches verbatim and lifts across both parts!
      if (partName === 'apca-text' || partName === 'wcag-cvd') {
        const q0Re = /color\(from var\(--gamut--t0\) var\(--gamut--cs-rm\w+\) \/ 1\)/;
        const q0DeclRe = /(--gamut--ct-h\w+):\s*(color\(from var\(--gamut--t0\) var\(--gamut--cs-rm\w+\) \/ 1\));/;
        const dm = q0DeclRe.exec(outCss);
        if (dm) {
          outCss = outCss.replaceAll(dm[1], '--gamut--ct-q0');
        } else {
          const im = q0Re.exec(outCss);
          if (im) {
            outCss = outCss.replaceAll(im[0], 'var(--gamut--ct-q0)');
            outCss = outCss.replace(/^(\.gamut-[a-z0-9-]+\s*\{)/m, `$1 --gamut--ct-q0: ${im[0]};`);
          }
        }
      }

      // Hoist identical 4-observer APCA polarity vectors (d3/l3/d1/l1) in apca-text & theme-solve
      // into shared Bank `t` locals `--gamut--ct-p0..p3` so all 4 (~1 KB) lift into one shared rule!
      if (partName === 'apca-text' || partName === 'theme-solve') {
        const polPats = [
          ['--gamut--ct-p0', /color-mix\(in srgb-linear, color\(from color\(from var\(--gamut--t7\) srgb-linear r g b \/ \.28\) var\(--gamut--cs-rm\w+\)\), color\(from color\(from color\(from var\(--gamut--t9\) srgb-linear r g b \/ \.285\) var\(--gamut--cs-rm\w+\)\) srgb-linear calc\(-1 \* r\) calc\(-1 \* g\) calc\(-1 \* b\) \/ 1\)\)/],
          ['--gamut--ct-p1', /color-mix\(in srgb-linear, color\(from color\(from var\(--gamut--t9\) srgb-linear r g b \/ \.31\) var\(--gamut--cs-rm\w+\)\), color\(from color\(from color\(from var\(--gamut--t7\) srgb-linear r g b \/ \.325\) var\(--gamut--cs-rm\w+\)\) srgb-linear calc\(-1 \* r\) calc\(-1 \* g\) calc\(-1 \* b\) \/ 1\)\)/],
          ['--gamut--ct-p2', /color-mix\(in srgb-linear, color\(from color\(from var\(--gamut--t8\) srgb-linear r g b \/ \.28\) var\(--gamut--cs-rm\w+\)\), color\(from color\(from color\(from var\(--gamut--t10\) srgb-linear r g b \/ \.285\) var\(--gamut--cs-rm\w+\)\) srgb-linear calc\(-1 \* r\) 0 0 \/ 1\)\)/],
          ['--gamut--ct-p3', /color-mix\(in srgb-linear, color\(from color\(from var\(--gamut--t10\) srgb-linear r g b \/ \.31\) var\(--gamut--cs-rm\w+\)\), color\(from color\(from color\(from var\(--gamut--t8\) srgb-linear r g b \/ \.325\) var\(--gamut--cs-rm\w+\)\) srgb-linear calc\(-1 \* r\) 0 0 \/ 1\)\)/],
        ];
        const added = [];
        for (const [nm, re] of polPats) {
          const hm = re.exec(outCss);
          if (hm) {
            outCss = outCss.replaceAll(hm[0], `var(${nm}, 0)`);
            added.push(`${nm}: ${hm[0]};`);
          }
        }
        if (added.length) {
          outCss = outCss.replace(/^(\.gamut-[a-z0-9-]+\s*\{)/m, `$1 ${added.join(' ')}`);
        }
      }

      renamedChunks.push({ partName, bank, css: outCss });
  }

  // Deduplicate remaining @property and identical :root rules across the 13 parts
  const seenProp = new Map();
  const rootDecls = new Map();
  const bodyChunks = [];

  for (const { partName, bank, css } of renamedChunks) {
    let cleaned = css.replace(/@property\s+(--[\w-]+)\s*\{[^}]+\}\n?/g, (m0, n) => {
      const norm = m0.trim();
      const prev = seenProp.get(n);
      if (prev && prev !== norm) {
        throw new Error(`contrast bundle @property conflict on ${n}: ${norm} !== ${prev}`);
      }
      if (!prev) seenProp.set(n, norm);
      return '';
    });
    cleaned = cleaned.replace(/^:root\s*\{([^}]+)\}\n?/gm, (_m0, body) => {
      for (const decl of body.split(';')) {
        const t = decl.trim();
        if (!t) continue;
        const idx = t.indexOf(':');
        if (idx > 0) rootDecls.set(t.slice(0, idx).trim(), t.slice(idx + 1).trim());
      }
      return '';
    });
    bodyChunks.push({ partName, bank, text: cleaned.trim() });
  }

  for (const [k, v] of pooledProps) {
    if (!seenProp.has(k)) seenProp.set(k, v);
  }

  const propLines = [...seenProp.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, v]) => v);
  const rootLine = rootDecls.size
    ? `:root { ${[...rootDecls.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}: ${v};`).join(' ')} }`
    : '';

  // Lift ALL identical base & `@container` declarations across matching selectors:
  //   - `--gamut--cs-*` read-only macros/constants lift across ANY parts (including Bank o + Bank t!)
  //   - `--gamut--t*` & `--gamut--ct-*` lift strictly among Bank `t` parts (0 Bank o x t overlap!)
  const baseDeclOwners = new Map(); // `${bankGroup}\0${dec}` -> Set<sel>
  const ctrDeclOwners = new Map();  // `${cond}\0${dec}` -> Set<sel>
  const canLiftDecl = (dec, bank) => {
    if (dec.startsWith('--gamut--cs-')) return 'all';
    if (bank === 't' && (dec.startsWith('--gamut--t') || dec.startsWith('--gamut--ct-'))) {
      // Never lift a Bank `t` register declaration if its name starts with a part-specific prefix like `--gamut--ta-`
      const prop = dec.slice(0, dec.indexOf(':')).trim();
      if (/^--gamut--t\d+$/.test(prop) || prop.startsWith('--gamut--ct-')) return 't';
    }
    return null;
  };

  const parsedBodies = bodyChunks.map(({ bank, text }) => text.split('\n').map((line) => {
    const t = line.trim();
    const bm = /^(\.gamut-[a-z0-9-]+)\s*\{\s*(.+?)\s*\}$/.exec(t);
    if (bm) {
      const decls = splitTopDeclsC(bm[2]);
      for (const dec of decls) {
        const grp = canLiftDecl(dec, bank);
        if (grp) {
          const key = `${grp}\0${dec}`;
          if (!baseDeclOwners.has(key)) baseDeclOwners.set(key, new Set());
          baseDeclOwners.get(key).add(bm[1]);
        }
      }
      return { kind: 'main', bank, sel: bm[1], decls };
    }
    const cm = /^@container\s+([^{]+?)\s*\{\s*(\.gamut-[a-z0-9-]+)\s*\{\s*(.+?)\s*\}\s*\}$/.exec(t);
    if (cm) {
      const cond = cm[1].trim(), sel = cm[2], decls = splitTopDeclsC(cm[3]);
      for (const dec of decls) {
        if (dec.startsWith('--gamut--cs-')) {
          const key = `${cond}\0${dec}`;
          if (!ctrDeclOwners.has(key)) ctrDeclOwners.set(key, new Set());
          ctrDeclOwners.get(key).add(sel);
        }
      }
      return { kind: 'ctr', cond, sel, decls };
    }
    return { kind: 'raw', text: line };
  }));

  const liftedBase = new Set();
  const sharedBaseBySel = new Map();
  for (const [key, owners] of baseDeclOwners) {
    if (owners.size < 2) continue;
    liftedBase.add(key);
    const dec = key.slice(key.indexOf('\0') + 1);
    const selKey = [...owners].sort().join(', ');
    if (!sharedBaseBySel.has(selKey)) sharedBaseBySel.set(selKey, []);
    sharedBaseBySel.get(selKey).push(`${dec};`);
  }
  const liftedCtr = new Set();
  const sharedCtr = new Map();
  for (const [key, owners] of ctrDeclOwners) {
    if (owners.size < 2) continue;
    liftedCtr.add(key);
    const [cond, dec] = key.split('\0');
    const selKey = [...owners].sort().join(', ');
    const gk = `${cond}\0${selKey}`;
    if (!sharedCtr.has(gk)) sharedCtr.set(gk, []);
    sharedCtr.get(gk).push(`${dec};`);
  }

  const finalBodies = [];
  const ctrInnerByCond = new Map();
  const pushCtrInner = (cond, ruleStr) => {
    if (!ctrInnerByCond.has(cond)) ctrInnerByCond.set(cond, []);
    ctrInnerByCond.get(cond).push(ruleStr);
  };
  for (const [selKey, decls] of sharedBaseBySel) {
    finalBodies.push(`${selKey} { ${decls.sort().join(' ')} }`);
  }
  for (const [gk, decls] of sharedCtr) {
    const [cond, selKey] = gk.split('\0');
    pushCtrInner(cond, `${selKey} { ${decls.sort().join(' ')} }`);
  }
  for (const lines of parsedBodies) {
    const outLines = [];
    for (const item of lines) {
      if (item.kind === 'raw') outLines.push(item.text);
      else if (item.kind === 'main') {
        const rem = item.decls.filter((d) => {
          const grp = canLiftDecl(d, item.bank);
          return !grp || !liftedBase.has(`${grp}\0${d}`);
        });
        if (rem.length) outLines.push(`${item.sel} { ${rem.map((d) => `${d};`).join(' ')} }`);
      } else if (item.kind === 'ctr') {
        const rem = item.decls.filter((d) => !liftedCtr.has(`${item.cond}\0${d}`));
        if (rem.length) pushCtrInner(item.cond, `${item.sel} { ${rem.map((d) => `${d};`).join(' ')} }`);
      }
    }
    if (outLines.length) finalBodies.push(outLines.join('\n'));
  }
  for (const [cond, innerRules] of ctrInnerByCond) {
    finalBodies.push(`@container ${cond} { ${innerRules.join(' ')} }`);
  }

  // Safe CSS whitespace + leading-zero compaction (preserves spaces around `+` / `-` inside calc() and at-rule queries)
  const compactCss = (s) => s
    .replace(/\s*\{\s*/g, '{')
    .replace(/\s*\}\s*/g, '}')
    .replace(/;\s+/g, ';')
    .replace(/;\}/g, '}')
    .replace(/,\s+/g, ',')
    .replace(/:\s+/g, ':')
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s*\*\s*/g, '*')
    .replace(/(?<![0-9.])0(\.\d+)/g, '$1');

  const classCssRaw = [
    '/*! gamutant.css 0.2.0 (DAG), dist/contrast.css — all 13 contrast parts (SPDX-License-Identifier: MIT) */',
    ...propLines.map(compactCss),
    rootLine ? compactCss(rootLine) : '',
    ...finalBodies.map(compactCss),
  ].filter(Boolean).join('\n');

  // Protect high-reuse unregistered macros/locals (strictly excluding ALL @property registers and style() targets)
  // from post-pass re-inlining blowup in shipSheet(), keeping both raw bytes and Brotli-11 compact.
  const styleRefs = new Set([...classCssRaw.matchAll(/style\(\s*(--[\w-]+)/g)].map((m) => m[1]));
  const unregDefs = new Map();
  for (const m of classCssRaw.matchAll(/(--gamut--[a-z0-9-]+):([^;{}]+)(?:;|(?=\}))/g)) {
    const [, k, v] = m;
    if (seenProp.has(k) || styleRefs.has(k) || k.endsWith('-p')) continue;
    if (!unregDefs.has(k)) unregDefs.set(k, []);
    unregDefs.get(k).push(v);
  }
  const keepUnreg = new Set();
  for (const [k, vs] of unregDefs) {
    if (vs.length !== 1) continue;
    const v = vs[0];
    const u = classCssRaw.split(`var(${k})`).length - 1;
    const net = (u - 1) * v.length - (u + 1) * 18;
    if (u >= 3 && net >= 240) keepUnreg.add(k);
  }
  const classCss = keepUnreg.size
    ? classCssRaw.replace(/var\((--gamut--[a-z0-9-]+)\)/g, (m, k) => (keepUnreg.has(k) ? `var(${k},0)` : m))
    : classCssRaw;

  return { classCss, bankRegsUsed, propCount: seenProp.size };
}

export function compileContrastBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildContrastDags();
  const fnByPart = new Map();
  const partChunks = [];
  const perPart = {};
  const WIDE_PARTS = new Set(['apca-text', 'wcag-cvd', 'brand-repair', 'theme-solve']);
  const SHARED_CA_PARTS = new Set(['apca-text', 'wcag-cvd', 'brand-repair', 'theme-solve', 'cvd-sim']);

  for (const partName of CONTRAST_PARTS) {
    const { dag, scheduleOpts, clsOpts, fnOpts } = dags.get(partName);
    const bank = BANK_O_PARTS.has(partName) ? 'o' : 't';
    const sched = scheduleDag(dag, ['apca-text', 'palette-solve'].includes(partName)
      ? { ...scheduleOpts, bankSlots: sharedBankSlots('t', clsOpts.extraRegisters) } : scheduleOpts);
    const isCa = SHARED_CA_PARTS.has(partName);
    const isWide = WIDE_PARTS.has(partName);
    const cls = lowerClass(dag, sched, isCa ? { ...clsOpts, contentAddress: '--gamut--cs-' } : clsOpts);
    const normCss = normalizeSharedPartCss(cls.css, {
      partName,
      selector: clsOpts.selector,
      prefix: clsOpts.prefix,
      isWide,
      isCa,
    });

    partChunks.push({ partName, bank, css: normCss });

    let fnCss = null;
    if (fnOpts) {
      const fnOut = lowerFn(dag, sched, pool, fnOpts);
      fnCss = fnOut.css;

      // For contrast-score, decode the 10-bit xyz channels through a typed `<color>` helper parameter
      // (`--c <color>` guarantees Chrome evaluates `style(--c: ...)` by computed `<color>`, 100% standalone).
      if (partName === 'contrast-score') {
        const rbIdx = sched.orderedBarriers.indexOf(dag.meta.rbNodeId);
        const rbLocal = `--_b${rbIdx}`;
        const bindTyped = (expr) => expr
          .replaceAll('style(--gamut--rb-t:', 'style(--c:')
          .replaceAll('var(--gamut--ts-p)', 'var(--c) xyz x y z');
        const wcagExpr = bindTyped(dag.meta.rbIfDecls[0].expr);
        const apcaExpr = bindTyped(dag.meta.rbIfDecls[1].expr);
        const helperFn = `@function --gamut--d-cs10(--c <color>, --m: wcag) returns <number> {\n  result: if(style(--m: apca): ${apcaExpr}; else: ${wcagExpr});\n}`;
        fnCss = `${helperFn}\n${fnCss.replace(/(\s+result:\s*)[^\n]+;(\s*\}\s*\}\s*)$/, `$1--gamut--d-cs10(var(${rbLocal}), var(--gamut-metric));$2`)}`;
      }
      fnByPart.set(partName, fnCss);
    }

    perPart[partName] = {
      bank,
      rawBytes: Buffer.byteLength(cls.css),
      barriers: sched.stats.barrierCount,
      concreteTokens: sched.stats.concreteTokens,
      symbolicTokens: sched.stats.symbolicTokens,
      hasFn: Boolean(fnCss),
      fnBytes: fnCss ? Buffer.byteLength(fnCss) : 0,
    };
  }

  const { classCss, bankRegsUsed, propCount } = poolBankRegisters(partChunks);
  const rawBytes = Buffer.byteLength(classCss);
  const br11Bytes = brotliCompressSync(Buffer.from(classCss), {
    params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 },
  }).length;
  const colorProps = (classCss.match(/syntax:\s*'<color>'/g) || []).length;
  const numProps = (classCss.match(/syntax:\s*'<number>'/g) || []).length;
  const bankOverlap = [...bankRegsUsed.o].filter((x) => bankRegsUsed.t.has(x));

  const fnAllCss = [pool.emit(), ...fnByPart.values()].filter(Boolean).join('\n');
  const fnRawBytes = Buffer.byteLength(fnAllCss);
  const fnBr11Bytes = brotliCompressSync(Buffer.from(fnAllCss), {
    params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 },
  }).length;

  return {
    classCss,
    fnByPart,
    pool,
    dags,
    stats: {
      partCount: CONTRAST_PARTS.length,
      fnCount: fnByPart.size,
      rawBytes,
      br11Bytes,
      propertyCount: propCount,
      colorPropertyCount: colorProps,
      numPropertyCount: numProps,
      fnRawBytes,
      fnBr11Bytes,
      bankOProps: [...bankRegsUsed.o].sort(),
      bankTProps: [...bankRegsUsed.t].sort(),
      bankOverlap,
      perPart,
    },
  };
}
