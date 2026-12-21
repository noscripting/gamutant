// Typed Color-Math DAG Bundle for `contrast` (all 13 parts of `dist/contrast.css`).
//
// Single-source typed DAG compiler for the entire `contrast` bundle:
//   Bank `o` (--gamut-out):  brand-repair, cvd-sim, daltonize, crisp
//   Bank `t` (disjoint):     readable-text, contrast-color, contrast-score, apca-text,
//                            wcag-cvd, theme-solve, palette-solve, system, ramp
//
// Shared DAG combinators:
//   - WCAG 2 relative luminance + 4-observer Machado 2009 CVD matrices
//   - APCA W3 0.0.98G-4g luminance (hardware srgb transfer, one alpha that holds the target's power and toe)
//   - Shared 4-observer srgb-linear ray solver (apca-text + wcag-cvd)
//   - Bank-o (`--gamut--v*`, `--gamut--rb-o`) vs Bank-t (`--gamut--t*`, `--gamut--rb-t`) isolation
// SPDX-License-Identifier: MIT

import { emitBitReadback, formatBitReadbackCss } from '../../metrics.mjs';
import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { Dag } from '../ir.mjs';
import { sharedBankSlots } from '../../bundle-abi.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { evalDag, parseColor, convertColor } from '../eval-js.mjs';
import { buildReadableTextDag } from '../pilots.mjs';
import {
  APPLE_SYSTEM_FONT,
  IF_SUPPORTS,
  MACHADO_MATRICES as MACHADO,
  WCAG_WEIGHTS,
  APCA_SOFT_CLAMP,
} from '../../common.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from '../../cam16-fit-hw.mjs';
import { LINEAR_TO_XYZ } from '../../active-set-gma.mjs';
import { DALTONIZE_DELTA } from '../../daltonize.mjs';
import { PALETTE_ANCHORS } from '../../palette-solve.mjs';
import { SEMANTIC_ANCHORS, RAMP_STEPS as SYS_RAMP_STEPS, ZCAM_BB_EXP } from '../../design-system.mjs';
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

function makeWideTargetCtx(d, { linearOut = false } = {}) {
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
    const srgb = d.rel(wide, linearOut ? 'srgb-linear' : 'srgb', RGB.map((c) => clamp01(d, d.ch(c))), 1);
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
    [yExpr, null, null],
    [null, yExpr, null],
    [null, null, yExpr],
    [yExpr, 0, 0],
  ];
  const srgbSrc = wideCtx ? wideCtx.toSrgbLin(srcRef, 1) : null;
  const obsNodes = OBSERVERS.map((m, i) => {
    const o = m ? machadoObserver(d, srcRef, m, sevRef, { clamp: true, alpha: 1, wideCtx, srgbSrc }) : srcRef;
    const enc = apca
      ? d.rel(o, 'srgb', RGB.map((c) => d.max(0, d.sub(d.mul(1055, d.ch(c)), d.num(0.055, 4)))), 1)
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
  const a = d.rel(items[0].src, sp, [items[0].val, null, null], 1);
  const b = d.rel(items[1].src, sp, [null, items[1].val, null], 1);
  const c = d.rel(items[2].src, sp, [null, null, items[2].val], 1);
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

// The pole (r: 1 toward white, 0 toward black) and, in g, how far along the flipped seed's own axis a color must
// already be to clear the target in the OTHER polarity against the four observers' lightest or darkest background:
// light text at (max^.65 + q)^(1/.62), dark text at (min^.56 - q)^(1/.57), in the same linear bounds as the limits.
// At a target of zero or less every color clears it.
function apcaPoleWithKeep(d, ys, q, want) {
  const sp = 'srgb-linear';
  const ext = d.rel(rangeOf4(d, ys, sp), sp, [
    d.pow(d.max(0, d.min('r', 'b')), 0.56),
    d.pow(d.max(0, d.max('g', 'b')), 0.65),
    0,
  ], 1);
  const side = d.rel(ext, sp, [d.pos(d.sub(d.num(1 + BLACK_POW57, 6), d.add('r', 'g'))), 'r', 'g'], 1);
  const dir = d.sub(1, d.mul(2, 'r'));
  const reach = d.min(4, d.pow(
    d.max(0, d.add('b', d.mul('r', d.sub('g', 'b')), d.mul(dir, q))),
    d.add(d.num(1 / 0.62, 4), d.mul(d.num(1 / 0.57 - 1 / 0.62, 4), 'r')),
  ));
  const bar = d.rel(side, sp, ['r', reach, 0], 1);
  const light = d.add(d.mul(d.num(0.88, 3), 'g'), d.mul(d.num(0.12, 3), d.sqrt(d.max(0, 'g'))));
  const dark = d.sub(1, apcaLinRaw(d, d.ch('g')));
  // When lc > 0 and reach is unreachable (r=0: g >= 1; r=1: g <= 0), keep in the other polarity is impossible.
  // Emit exact literal g = 2 in that case so `pole` is literally `color(srgb-linear 0 2 0)` or `color(srgb-linear 1 2 0)`
  // (0-cost exact `style()` match in Chrome & WebKit, while Firefox's unconditional `keep` gets pos(2*min - 2) = 0).
  const canKeep = d.max(d.sub(1, d.pos(want)), d.add(d.mul(d.sub(1, 'r'), d.pos(d.sub(1, 'g'))), d.mul('r', d.pos('g'))));
  const keepBar = d.sub(d.mul(d.pos(want), d.add(1, d.mul(d.sub(1, 'r'), light), d.mul('r', dark))), 1);
  return d.pin(d.rel(bar, sp, [
    'r',
    d.add(2, d.mul(canKeep, d.sub(keepBar, 2))),
    0,
  ], 1), { name: 'pole', reason: 'apca-pole' });
}

// APCA inverse-power + linear-toe target luminance. The source's alpha is half the background's exponent: 0.28 under a
// dark pole, 0.325 under a light one (exact in the three decimals Firefox keeps), and everything else the side decides is
// a line through those two.
const halfPowerOf = (d, pole) => d.add(d.num(0.28, 3), d.mul(d.num(0.045, 4), pole));
function apcaAimFromPole(d, srcWithHalfPower, q, lanes = 3, { fuseLimCh = false } = {}) {
  const sp = 'srgb-linear';
  // A threshold may reference relative-color channels. Evaluate it on the
  // powered background, whose alpha is half the background exponent.
  const bgPower = d.max(d.num(0.56, 3), d.mul(2, 'alpha'));
  const active = fn => RGB.map((c, i) => i < lanes ? fn(c) : 0);
  const powered = d.rel(srcWithHalfPower, sp, active(c =>
    d.pow(d.max(0, d.ch(c)), bgPower)), 'alpha');
  const direction = d.sign(d.sub('alpha', 0.3));
  const exponent = d.max(d.num(1.6, 2), d.sub(d.num(2.635466667, 8), d.mul(d.num(3.146666667, 8), 'alpha')));
  const aimed = d.rel(powered, sp, active(c => d.pow(d.max(0, d.add(d.ch(c), d.mul(direction, q))), exponent)),
    d.add(0.75, d.mul(0.25, direction)));
  if (fuseLimCh) {
    // At pole=0 (alpha=0.5), 2*alpha-1=0 so only apcaLinRaw runs; at pole=1 (alpha=1), aimed >= 0.036 > 0.022 so apcaLinRaw(c) === c.
    const fused = (c) => d.add(
      apcaLinRaw(d, d.ch(c)),
      d.mul(
        d.sub(d.mul(2, 'alpha'), 1),
        d.sub(1, d.add(d.mul(d.num(1.88, 4), d.ch(c)), d.mul(d.num(0.12, 3), d.sqrt(d.max(0, d.ch(c)))))),
      ),
    );
    return d.rel(aimed, sp, active(fused), 1);
  }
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
  const hardIn = d.rel(extP, sp, [d.add('r', d.mul('b', d.sub('g', 'r'))), 0, 0], halfPowerOf(d, 'b'));
  const raw = apcaAimFromPole(d, hardIn, q, 1);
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
  // the pole's alpha is a half or 1 (exact in all 3 engines): the channel itself, or one minus it
  const flipCh = (c) => d.abs(d.sub(d.sub(d.mul(2, 'alpha'), 1), d.ch(c)));
  const pd = d.rel(pole, sp, [null, null, null], d.add(0.5, d.mul(0.5, 'r')));
  const seedNoAlpha = d.nodes[seed.id]?.op === 'rel' && d.nodes[seed.id].alpha === null ? seed : d.rel(seed, sp, RGB, null);
  const halfOff = d.pin(d.rel(d.mix(sp, seedNoAlpha, pd), sp, RGB.map((c) => d.mul(0.5, flipCh(c))), 'alpha'), {
    name: 'offx',
    reason: 'ray-half-offset',
  });

  const aSlope = wcagDot(d, weights);
  const bSlope = d.add(d.mul(w1, 'g'), d.mul(w2, 'b'));
  const aSlope2 = d.mul(2, aSlope);
  const bSlope2 = d.mul(2, bSlope);
  const halfOffSrgb = wideCtx ? wideCtx.toSrgbLin(halfOff, 1) : null;
  const yqs = OBSERVERS.map((m, i) => {
    const o = m ? machadoObserver(d, halfOff, m, sevRef, { clamp: true, alpha: 1, wideCtx, srgbSrc: halfOffSrgb }) : halfOff;
    const qNode = d.rel(o, sp, [aSlope2, bSlope2, null], 1);
    return i > 0 ? d.pin(qNode, { name: `q${i}`, reason: `ray-q${i}` }) : qNode;
  });

  const keepNode = typeof keepOrFn === 'function' ? keepOrFn(yqs, halfOff, aSlope2) : keepOrFn;

  const candidates = yqs.map((yq, i) => {
    const bSrc = i < 3 ? limits[0] : limits[1];
    const bLane = i < 3 ? RGB[i] : 'r';
    const both = d.mix(sp, yq, d.rel(bSrc, sp, [null, null, bLane], 1));
    const uA = d.div('b', d.max(d.num(1e-6, 6), 'r'));
    const uCand = i === 0
      ? d.clamp(0, uA, 1)
      : d.clamp(0, d.max(uA, d.div(d.sub('b', w0), d.max(d.num(1e-6, 6), 'g'))), 1);
    return { src: both, val: uCand };
  });

  const u012 = packTriple(d, candidates.slice(0, 3), sp);
  const uTriple = packTriple(d, [
    { src: u012, val: d.min('r', 'g', 'b') },
    candidates[3],
    keepNode.src ? keepNode : { src: keepNode, val: 'r' },
  ], sp);
  const uPin = d.pin(d.rel(uTriple, sp, [d.max(d.min('r', 'g'), 'b'), 0, 0], 1), {
    name: uRegName,
    reason: 'ray-retain-u',
  });

  const uB = d.rel(uPin, sp, [null, null, 'r'], null);
  const unflip = (e) => d.abs(d.sub(d.sub(d.mul(2, 'alpha'), 1), e));
  const rg = d.rel(d.mix(sp, d.rel(halfOff, sp, ['r', 'g', null], 'alpha'), uB), sp, [unflip(d.mul(2, 'r', 'b')), unflip(d.mul(2, 'g', 'b')), null], 1);
  const bl = d.rel(d.mix(sp, d.rel(halfOff, sp, ['b', null, null], 'alpha'), uB), sp, [null, null, unflip(d.mul(2, 'r', 'b'))], 1);
  const unflipped = d.mix(sp, rg, bl);
  return wideCtx ? wideCtx.toOut(unflipped) : d.rel(unflipped, sp, RGB.map((c) => clamp01(d, d.ch(c))), 1);
}

// Both readers already pack integers. Keep their exact rational scale while
// sharing the single untyped token copy, bit tests and child fallback.
function buildBitReadbackCss({ selector, prop, space, probePrefix, bitPrefix, specs }) {
  const rb = emitBitReadback({
    cls: selector, resProp: prop, resVar: 'var(' + prop + ')', space, probePrefix, bitPrefix,
    specs: specs.map(({ min = 0, max, bits, formatExpr, ...rest }) => ({
      ...rest, bits, rawInt: true,
      formatExpr: formatExpr ?? (sum => (min ? min + ' + ' : '')
        + (max == null ? '' : (max - min) + ' / ' + ((1 << bits) - 1) + ' * ') + sum),
    })),
  });
  const [hostProbeRule, ifBlock, containerBlock] = formatBitReadbackCss(rb, { cls: selector });
  return { ifDecls: rb.ifDecls, hostProbeRule, ifBlock, containerBlock };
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
function makeContrastColorEntry(linked = false) {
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

  // Only an empty list needs the white/black defaults. The first
  // two slots can borrow any later candidate before falling back.
  let fbW = d.input('--gamut-try-6', { kind: 'color', defaultVal: 'white', noneSafe: true, symbolic: false });
  let fbB = d.input('--gamut-try-6', { kind: 'color', defaultVal: 'black', noneSafe: true, symbolic: false });
  for (let j = CC - 1; j >= 1; j--) {
    fbW = d.input(`--gamut-try-${j}`, { kind: 'color', fallback: fbW, noneSafe: true, symbolic: false });
    if (!linked || j !== 2) fbB = d.input(`--gamut-try-${j}`, { kind: 'color', fallback: fbB, noneSafe: true, symbolic: false });
  }
  const zero = (x) => d.rel(x, 'srgb', [coerceNone(d, 'r'), coerceNone(d, 'g'), coerceNone(d, 'b')], coerceNone(d, 'alpha'));
  // In the linked rule, each optional pair can supply its own fallback.
  // Repeating the sole member preserves the order of every distinct
  // candidate. With no member the ratio register defaults to transparent
  // (both ratios zero) and the unregistered pair drops out of the result.
  const candidate = (k, fallback) =>
    d.input('--gamut-try-' + k, { kind: 'color', fallback, noneSafe: true, symbolic: false });
  const raw = [fbW];
  for (let k = 2; k <= CC; k++) {
    raw.push(candidate(k, linked && k >= 3 ? candidate(k % 2 ? k + 1 : k - 1) : fbB));
  }
  const lead = i => linked && (i === 2 || i === 4);
  const cands = raw.map((v, i) => lead(i) ? d.lockF64(zero(v), 'pair-presence') : zero(v));

  // Validate --gamut-ratio in pinned <color> register: x = 0 if unset/negative/invalid, else max(0, ratio) + 1 >= 1.
  const rt = d.pin(
    d.color('xyz-d65', [d.mul(d.ge0(ratioIn), d.add(d.max(0, ratioIn), 1)), 0, 0], 1),
    { name: 'rt', initial: 'transparent', reason: 'fl5-ratio-guard' },
  );

  // Composite bg over Canvas in sRGB; keep exact srgb-linear channels for opaque inputs
  // so Chrome does not round 0.179127 across WCAG's 0.1791288 crossover.
  const bgComp = d.mix(
    'srgb',
    zero(bgIn),
    d.mix('srgb', d.rel(canvasRaw, 'srgb', RGB, null), d.rel(bgIn, 'srgb', [null, null, null], d.sub(1, 'alpha'))),
  );
  const bgOpMask = d.roundDown(coerceNone(d, 'alpha'), 1);
  const bgFast = d.mix(
    'srgb-linear',
    d.rel(bgIn, 'srgb-linear', [coerceNone(d, 'r'), coerceNone(d, 'g'), coerceNone(d, 'b')], null),
    d.rel(bgIn, 'srgb-linear', [null, null, null], bgOpMask),
  );
  const bgTrans = d.mix(
    'srgb-linear',
    d.rel(bgComp, 'srgb-linear', RGB, null),
    d.rel(bgIn, 'srgb-linear', [null, null, null], d.sub(1, bgOpMask)),
  );
  const bPin = d.pin(d.rel(d.mix('srgb-linear', bgFast, bgTrans), 'srgb-linear', RGB, 1), { name: 'b', reason: 'bg-over-canvas' });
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

  const overB = (top, alphaSource) =>
    d.mix('srgb', top, d.mix('srgb', d.rel(bPin, 'srgb', RGB, null), d.rel(alphaSource, 'srgb', [null, null, null], d.sub(1, 'alpha'))));
  const crMix = (k) => d.mix('xyz-d65', d.rel(overB(allT[k], lead(k) ? raw[k] : allT[k]), 'xyz-d65', [lyExpr, null, null], null), lb);
  const crExpr = d.div(d.max('x', 'y'), d.max(d.num(0.05, 4), d.min('x', 'y')));
  const pack2 = (k0, tag) => d.pin(
    d.mix(
      'xyz-d65',
      d.rel(crMix(k0), 'xyz-d65', [crExpr, null, 0], 1),
      d.rel(crMix(k0 + 1), 'xyz-d65', [null, crExpr, 0], 1),
    ),
    { name: tag, optional: linked && k0 > 0, reason: `cc-ratios-${tag}` },
  );
  const d1 = pack2(0, 'd1');
  const d2 = pack2(2, 'd2');
  const d3 = pack2(4, 'd3');

  // Max of 6 ratios -> threshold z (target when rt.x > 0, else max*(1 - 1e-5))
  const m12 = d.mix('xyz-d65', d.rel(d1, 'xyz-d65', [d.max('x', 'y'), null, 0], 1), d.rel(d2, 'xyz-d65', [null, d.max('x', 'y'), 0], 1));
  const m123 = d.rel(d.mix('xyz-d65', m12, d.rel(d3, 'xyz-d65', [null, null, d.mul(2, d.max('x', 'y'))], 1)), 'xyz-d65', [d.max('x', 'y', 'z'), null, 0], 1);
  const threshold = d.rel(
    d.mix('xyz-d65', m123, d.rel(rt, 'xyz-d65', [null, 'x', 0], 1)),
    'xyz-d65',
    [
      0,
      0,
      d.add(
        d.mul(d.num(0.99999, 5), 'x', d.sub(1, d.sign('y'))),
        d.max(d.sign('y'), d.sub('y', 1)),
      ),
    ],
    1,
  );
  // Every pair carries [a,b,0]. Mixing it with [0,0,threshold] halves
  // all three lanes together, preserving the signs of both differences.
  // An absent pair contributes zero and cannot meet a positive threshold.
  const th = d.pin(threshold, { name: 'threshold', reason: 'cc-threshold' });

  // Two bits per pair. In the linked sheet the first candidate has the
  // high bit. Alpha clamps the first mask to 1 for 2 or 3, the second
  // to 1 only for 1. Each earlier nonzero pair vetoes all later masks.
  const pb = d.add(ge('y', 'z'), d.mul(2, ge('x', 'z')));
  const gPair = (dn, chs) => d.rel(d.mix('xyz-d65', dn, th), 'xyz-d65', chs, 1);
  const pPin = d.pin(
    d.mix(
      'xyz-d65',
      d.mix('xyz-d65', gPair(d1, [pb, null, 0]), gPair(d2, [null, pb, 0])),
      gPair(d3, [null, null, d.mul(2, pb)]),
    ),
    { name: 'p', reason: 'cc-pass-bits' },
  );

  const remaining = (...axes) => axes.reduce((x, a) => d.sub(x, a), 1);
  const winAlpha = [
    d.sub('x', 1), d.min('x', d.sub(2, 'x')),
    d.min(d.sub('y', 1), remaining('x')), d.min('y', d.sub(2, 'y'), remaining('x')),
    d.min(d.sub('z', 1), remaining('x', 'y')), d.min('z', d.sub(2, 'z'), remaining('x', 'y')),
    remaining('x', 'y', 'z'),
  ];
  // Give the mask 52% and the candidate 48%. A losing alpha is at most
  // .48 and clamps to zero. A winner carries .075 + .9 * alpha. Even
  // at zero opacity the RGB channels survive premultiplied mixing.
  const leaf = (k) => {
    const mask = d.rel(d.rel(pPin, 'xyz-d65', [0, 0, 0], winAlpha[k]), 'srgb', [null, null, null], 'alpha');
    const weight = k === 6 ? 0.5 : 1; // black/white has one fewer mix
    return d.rel(d.mix('srgb', allT[k], mask, { pA: 0.48 }), 'srgb', RGB,
      d.sub(d.mul(d.num(weight * 1.875, 5), 'alpha'), weight * 0.9));
  };
  const mix = (a, b) => d.mix('srgb', a, b);
  const optional = i => {
    const pair = mix(leaf(i), leaf(i + 1));
    if (!linked) return pair;
    const name = '--gamut--tc-pair' + i;
    d.output(name, pair);
    return d.input(name, { defaultVal: 'transparent', noneSafe: true });
  };
  // Recover after four leaves. Waiting for eight costs Firefox a byte
  // of alpha precision on some P3 colors. The last mix halves the
  // winning alpha, so (80 * alpha - 3) / 36 decodes the original.
  const group = (a, b) => d.rel(mix(a, b), 'srgb', RGB, d.mul(4, 'alpha'));
  const out = d.rel(mix(group(mix(leaf(0), leaf(1)), leaf(6)), group(optional(2), optional(4))),
    'srgb', RGB, d.div(d.sub(d.mul(80, 'alpha'), 3), 36));
  d.output('--gamut-text', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 7 },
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
// PART 3: contrast-score (Bank t, APCA + WCAG 2 in five gamuts)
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

  // Which transfer the target has, from the Y its own gray of .1 gets: .0040 rec2020 as gamma 2.4, .0063 a98, .0100 srgb
  // and p3, .0158 prophoto, .0225 rec2020 as BT.2020.
  const dummy0 = d.color('srgb', [0, 0, 0], 1);
  const probeCol = d.rel(dummy0, tgt, [d.num(0.1, 3), d.num(0.1, 3), d.num(0.1, 3)], 1);
  const step = (y, to) => d.mul(d.num(to, 6), d.pos(d.sub('y', d.num(y, 4))));
  const probeAlpha = d.add(0.5, step(0.005, -0.091297), step(0.008, 0.146297), step(0.013, -0.388333), step(0.019, 0.43263));
  const tp = d.rel(d.rel(probeCol, 'xyz-d65', [0, 0, 0], probeAlpha), tgt, [null, null, null], 'alpha');

  // APCA wants (10 c) ^ 2.4 of linear light; in the target's own encoding that is (1 + toe) (10 c) ^ power - toe. One
  // alpha holds both: from .5 down, a pure power, 1.5 - alpha; from .5 up the toe, alpha - .5, whose two spaces have
  // powers 1 (toe .055) and 1.08 (toe .0993), on a line.
  const power = d.max(1, d.sub(1.5, 'alpha'), d.sub(d.mul(d.num(1.806, 4), 'alpha'), d.num(0.002333, 6)));
  const toe = d.max(0, d.sub('alpha', 0.5));

  const apLum = (src) => d.rel(
    d.mix(tgt, d.rel(src, tgt, RGB, null), tp),
    tgt,
    RGB.map((c) => d.max(0, d.sub(d.mul(d.max(1, d.add('alpha', 0.5)), d.pow(d.mul(10, d.max(0, d.ch(c))), power)), toe))),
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

  // Lazy 2-thunk split for --gamut-contrast-score(): WCAG calls skip APCA power/toe/probe;
  // APCA calls skip WCAG luminance ratio. Both pack their 10-bit integer into xyz.x.
  const makeContrastScoreFnDag = (metric) => {
    const fd = new Dag(`contrast-score-${metric}`);
    const fFg = fd.input('--gamut-fg', { kind: 'color', defaultVal: 'black', noneSafe: true, symbolic: true });
    const fBg = fd.input('--gamut-bg', { kind: 'color', defaultVal: 'white', noneSafe: true, symbolic: true });
    const fTgt = fd.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true, syntax: GMA_TARGET_ENUM });
    const fClamp = RGB.map((c) => clamp01(fd, fd.ch(c)));
    const fFgCl = fd.rel(fFg, fTgt, fClamp, 1);
    const fBgCl = fd.rel(fBg, fTgt, fClamp, 1);
    if (metric === 'wcag') {
      const fYw = fd.mix('xyz-d65', fd.rel(fFgCl, 'xyz-d65', ['y', null, 0], 1), fd.rel(fBgCl, 'xyz-d65', [null, 'y', 0], 1));
      const fVal = fd.div(fd.add(fd.max(0, 'x', 'y'), fd.num(0.05, 4)), fd.add(fd.max(0, fd.min('x', 'y')), fd.num(0.05, 4)));
      const fQ = fd.round(fd.clamp(0, fd.mul(fd.div(fd.sub(fVal, 1), 20), 1023), 1023), 1);
      fd.output('--gamut--cs-q', fd.rel(fYw, 'xyz-d65', [fQ, 0, 0], 1));
      return fd;
    }
    const fDummy = fd.color('srgb', [0, 0, 0], 1);
    const fProbe = fd.rel(fDummy, fTgt, [fd.num(0.1, 3), fd.num(0.1, 3), fd.num(0.1, 3)], 1);
    const fStep = (y, to) => fd.mul(fd.num(to, 6), fd.pos(fd.sub('y', fd.num(y, 4))));
    const fProbeAlpha = fd.add(0.5, fStep(0.005, -0.091297), fStep(0.008, 0.146297), fStep(0.013, -0.388333), fStep(0.019, 0.43263));
    const fTp = fd.rel(fd.rel(fProbe, 'xyz-d65', [0, 0, 0], fProbeAlpha), fTgt, [null, null, null], 'alpha');
    const fPower = fd.max(1, fd.sub(1.5, 'alpha'), fd.sub(fd.mul(fd.num(1.806, 4), 'alpha'), fd.num(0.002333, 6)));
    const fToe = fd.max(0, fd.sub('alpha', 0.5));
    const fApLum = (src) => fd.rel(
      fd.mix(fTgt, fd.rel(src, fTgt, RGB, null), fTp),
      fTgt,
      RGB.map((c) => fd.max(0, fd.sub(fd.mul(fd.max(1, fd.add('alpha', 0.5)), fd.pow(fd.mul(10, fd.max(0, fd.ch(c))), fPower)), fToe))),
      1,
    );
    const fYaFg = fd.rel(fApLum(fFgCl), 'xyz-d65', [fd.mul(fd.num(APCA_DIV, 6), 'y'), null, 0], 1);
    const fYaBg = fd.rel(fApLum(fBgCl), 'xyz-d65', [null, fd.mul(fd.num(APCA_DIV, 6), 'y'), 0], 1);
    const fYa = fd.rel(fd.mix('xyz-d65', fYaFg, fYaBg), 'xyz-d65', [apcaSoften(fd, 'x'), apcaSoften(fd, 'y'), 0], 1);
    const fIsBow = fd.pos(fd.sub('y', 'x'));
    const fSapc = fd.mul(
      fd.sub(
        fd.pow(fd.max(0, 'y'), fd.sub(fd.num(0.65, 3), fd.mul(fd.num(0.09, 3), fIsBow))),
        fd.pow(fd.max(0, 'x'), fd.sub(fd.num(0.62, 3), fd.mul(fd.num(0.05, 3), fIsBow))),
      ),
      fd.num(1.14, 4),
    );
    const fYaS = fd.rel(fYa, 'xyz-d65', [fSapc, fd.abs(fd.sub('y', 'x')), 0], 1);
    const fActive = fd.mul(fd.pos(fd.sub('y', fd.num(0.0005, 4))), fd.pos(fd.sub(fd.abs('x'), fd.num(0.1, 3))));
    const fApcaVal = fd.mul(fActive, fd.sub('x', fd.mul(fd.num(0.027, 4), fd.sign('x'))), 100);
    const fQ = fd.round(fd.clamp(0, fd.mul(fd.div(fd.add(fApcaVal, 108), 216), 1023), 1023), 1);
    fd.output('--gamut--cs-q', fd.rel(fYaS, 'xyz-d65', [fQ, 0, 0], 1));
    return fd;
  };
  d.meta.csFnDags = { wcag: makeContrastScoreFnDag('wcag'), apca: makeContrastScoreFnDag('apca') };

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
        { name: '--gamut--rb-t', syntax: '<color>', inherits: false, initial: 'transparent' },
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
// PART 4: apca-text (Bank t — closed-form normal-vision base + opt-in .apca-cvd)
// ============================================================================
function makeApcaTextCvdEntry({ wide = true } = {}) {
  const d = new Dag('apca-cvd');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#12161e', noneSafe: true, symbolic: true });
  const fgRaw = d.input('--gamut-fg', { kind: 'color', defaultVal: '#eb2d2d', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const sev = clamp01(d, sevIn);
  const q = apcaBar(d, lcIn);

  const wideCtx = wide ? makeWideTargetCtx(d, { linearOut: true }) : null;
  const seed = wideCtx ? wideCtx.linClamp(fgRaw, null) : d.rel(fgRaw, sp, RGB.map((c) => clamp01(d, d.ch(c))), null);
  const bg = d.pin(wideCtx ? wideCtx.linClamp(bgRaw) : d.rel(bgRaw, sp, RGB.map((c) => clamp01(d, d.ch(c))), 1), { name: 'bg', reason: 'apca-background' });

  // 4 opaque-pinned APCA background luminances
  const ys = obs4Luminances(d, bg, sev, { apca: true, soft: true, pin: true, tag: 'yb', wideCtx });

  const pole = apcaPoleWithKeep(d, ys, q, lcIn);
  const pd = d.rel(pole, sp, [null, null, null], halfPowerOf(d, 'r'));
  const limits = ys.map((v, i) => {
    const lim = apcaAimFromPole(d, d.mix(sp, d.rel(v, sp, RGB, null), pd), q, i === 1 ? 1 : 3, { fuseLimCh: true });
    return i === 0 ? d.pin(lim, { name: 'lim0', reason: 'apca-lim0' }) : lim;
  });

  // A color that already clears the target in the other polarity, for all four observers, is kept as it is. (In the
  // pole's own polarity the ray keeps it without a test.) Each observer's luminance is twice its slope on the ray.
  const keep = (yqs, halfOff, aSlope2) => {
    const three = packTriple(d, [
      { src: halfOff, val: aSlope2 },
      { src: yqs[1], val: d.ch('r') },
      { src: yqs[2], val: d.ch('r') },
    ], sp);
    const four = d.mix(sp, d.rel(three, sp, [d.min('r', 'g', 'b'), null, null], 1), d.rel(yqs[3], sp, [null, 'r', null], 1));
    return {
      src: d.mix(sp, four, d.rel(pole, sp, [null, null, 'g'], 1)),
      val: d.pos(d.sub(d.min('r', 'g'), 'b')),
    };
  };
  const solved = solveLinearRay(d, seed, pole, limits, keep, sev, 'off', wideCtx);
  // FL5 IACVT propagation for invalid --gamut-bg / --gamut-fg
  const out = d.mix(sp, solved, d.mix(sp, bgRaw, fgRaw), { pA: 1, pB: 0 });
  d.output('--gamut-text', out);

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 11 },
    clsOpts: {
      selector: '.gamut-apca-text.gamut-apca-cvd',
      prefix: '--gamut--tac-',
      styleSelectMode: 'container-only',
      publicRegisters: [{ name: '--gamut-text', syntax: '<color>', inherits: true, initial: 'black' }],
    },
    fnOpts: {
      fnName: '--gamut--apca-wide',
      outProp: '--gamut-text',
      args: ['--gamut-bg', '--gamut-fg none', '--gamut-lc none', '--gamut-severity none'],
      fallback: 'transparent',
    },
  };
}

function makeApcaTextEntry({ wide = true } = {}) {
  const d = new Dag('apca-text');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#12161e', noneSafe: true, symbolic: true });
  const fgRaw = d.input('--gamut-fg', { kind: 'color', defaultVal: '#eb2d2d', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const q = apcaBar(d, lcIn);

  const wideCtx = wide ? makeWideTargetCtx(d, { linearOut: true }) : null;
  const weights = wideCtx ? wideCtx.y : WCAG_WEIGHTS;
  const bgCl = wideCtx ? wideCtx.linClamp(bgRaw, 1) : d.rel(bgRaw, sp, RGB.map((c) => clamp01(d, d.ch(c))), 1);
  const seed = wideCtx ? wideCtx.linClamp(fgRaw, null) : d.rel(fgRaw, sp, RGB.map((c) => clamp01(d, d.ch(c))), null);

  // Barrier 1 (`ap0` -> `--gamut--t0`): closed-form normal-vision APCA target `(lim, keep, pole)` from bg + lc.
  const bgAp = d.rel(bgCl, 'srgb', RGB.map((c) => d.max(0, d.sub(d.mul(1055, d.ch(c)), d.num(0.055, 4)))), 1);
  const ybSoft = d.rel(bgAp, sp, [apcaSoften(d, d.mul(wcagDot(d, weights), d.num(APCA_SCALE, 6))), 0, 0], 1);
  const ybPows = d.rel(ybSoft, sp, [
    d.pow(d.max(0, 'r'), 0.56),
    d.pow(d.max(0, 'r'), 0.65),
    d.pos(d.sub(d.num(0.341955, 6), 'r')),
  ], 1);
  const ys = d.rel(ybPows, sp, [
    d.pow(d.max(0, d.sub('r', q)), d.num(1 / 0.57, 5)),
    d.min(4, d.pow(d.max(0, d.add('g', q)), d.num(1 / 0.62, 5))),
    'b',
  ], 1);
  const darkLin = apcaLinRaw(d, 'r');
  const lightLin = d.add(d.mul(d.num(0.88, 3), 'g'), d.mul(d.num(0.12, 3), d.sqrt(d.max(0, 'g'))));
  const lim = d.add(d.mul(d.sub(1, 'b'), darkLin), d.mul('b', d.sub(1, lightLin)));
  const lcPos = d.pos(lcIn);
  const canKeep = d.max(
    d.sub(1, lcPos),
    d.add(d.mul(d.sub(1, 'b'), d.pos(d.sub(1, 'g'))), d.mul('b', d.pos(d.sub('r', d.num(0.00447, 5))))),
  );
  const keepRaw = d.sub(d.mul(lcPos, d.add(1, d.mul(d.sub(1, 'b'), lightLin), d.mul('b', d.sub(1, darkLin)))), 1);
  const keep = d.add(2, d.mul(canKeep, d.sub(keepRaw, 2)));
  const ap0 = d.pin(d.rel(ys, sp, [lim, keep, 0], d.add(d.num(0.2, 2), d.mul(d.num(0.8, 2), 'b'))), { name: 'ap0', reason: 'apca-closed-form-bg' });

  // Barrier 2 (`ap1` -> `--gamut--t1`): retain factor `u` in float32 `r` + exact 8-bit Firefox pole in `alpha` (0.2 or 1.0).
  const fgY = d.rel(seed, sp, [wcagDot(d, weights), null, null], null);
  const m1 = d.mix(sp, fgY, d.rel(ap0, sp, [null, 'r', 'g'], 'alpha'));
  const p = d.round('alpha');
  const dFg = d.abs(d.sub(p, 'r'));
  const uRay = clamp01(d, d.div('g', d.max(d.num(1e-6, 6), dFg)));
  const kept = d.pos(d.sub(dFg, d.sub('b', d.num(1e-6, 6))));
  const ap1 = d.pin(d.rel(m1, sp, [d.max(uRay, kept), 0, 0], 'alpha'), { name: 'ap1', reason: 'apca-closed-form-u' });

  // Closed-form output along fg -> pole in target linear space (0 iterations, 0 Machado!)
  const pOut = d.round('alpha');
  const moveCh = (c) => d.add(pOut, d.mul('b', d.sub(c, pOut)));
  const rg = d.rel(
    d.mix(sp, d.rel(seed, sp, ['r', 'g', null], null), d.rel(ap1, sp, [null, null, 'r'], 'alpha')),
    sp,
    [moveCh('r'), moveCh('g'), null],
    1,
  );
  const bl = d.rel(
    d.mix(sp, d.rel(seed, sp, ['b', null, null], null), d.rel(ap1, sp, [null, null, 'r'], 'alpha')),
    sp,
    [null, null, moveCh('r')],
    1,
  );
  const merged = d.mix(sp, rg, bl);
  const solved = wideCtx ? wideCtx.toOut(merged) : d.rel(merged, sp, RGB.map((c) => clamp01(d, d.ch(c))), 1);
  // FL5 IACVT propagation for invalid --gamut-bg (fgRaw is already inside solved)
  const out = d.mix(sp, solved, bgRaw, { pA: 1, pB: 0 });
  d.output('--gamut-text', out);

  const cvdEntry = makeApcaTextCvdEntry({ wide });
  d.meta.cvdDag = cvdEntry.dag;

  return {
    dag: d,
    cvdEntry,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 3 },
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

  const wideCtx = makeWideTargetCtx(d, { linearOut: true });
  const seed = wideCtx.linClamp(fgRaw, null);
  const bg = d.pin(wideCtx.linClamp(bgRaw), { name: 'bg', reason: 'wcag-background' });

  const b = obs4Luminances(d, bg, sev, { apca: false, soft: false, pin: true, tag: 'wb', wideCtx });
  const wcagGe = (x, y) => d.min(1, d.add(d.sign(d.sub(x, y)), 1));
  const wExt = d.rel(
    rangeOf4(d, b, sp),
    sp,
    [
      d.pos(d.sub(d.sub(d.div(d.num(1.05, 4), d.add(d.max(0, 'g', 'b'), d.num(0.05, 4))), d.mul(20, d.min('r', 'b'))), 1)),
      d.min('r', 'b'),
      d.max(0, 'g', 'b'),
    ],
    1,
  );
  // Pack canKeep in b (0 or 1) so pole is literally color(srgb-linear 0 0 0) or color(srgb-linear 1 0 0)
  // whenever the opposite polarity cannot satisfy ratio for all 4 observers:
  // dark pole (r=0): light text feasible iff (maxY + .05) * ratio <= 1.05;
  // light pole (r=1): dark text feasible iff minY + .05 >= .05 * ratio.
  const wCanKeep = d.add(
    d.mul(d.sub(1, 'r'), wcagGe(d.num(1.05, 4), d.mul(d.add('b', d.num(0.05, 4)), ratio))),
    d.mul('r', wcagGe(d.add('g', d.num(0.05, 4)), d.mul(d.num(0.05, 4), ratio))),
  );
  const pole = d.pin(
    d.rel(wExt, sp, ['r', 0, wCanKeep], 1),
    { name: 'pole', reason: 'wcag-pole' },
  );
  const pd = d.rel(pole, sp, [null, null, null], d.add(0.5, d.mul(0.5, 'r')));
  // 1.05 - (y + .05) ratio where the pole's alpha is 1, (y + .05) / ratio - .05 where it is a half
  const inverse = d.div(1, ratio);
  const slope = d.sub(d.add(ratio, d.mul(2, inverse)), d.mul(2, 'alpha', d.add(ratio, inverse)));
  const limCh = (c) => d.add(
    d.sub(d.mul(d.num(2.2, 3), 'alpha'), d.num(1.15, 4)),
    d.mul(d.add(d.ch(c), d.num(0.05, 4)), slope),
  );
  // the fourth observer's luminance is alone in its color's first lane
  const mkLim = (src, dir, tag, pinIt = false) => {
    const node = d.rel(d.mix(sp, d.rel(src, sp, RGB, null), dir), sp, src === b[1] ? [limCh('r'), 0, 0] : RGB.map(limCh), 1);
    return pinIt ? d.pin(node, { name: tag, reason: `wcag-${tag}` }) : node;
  };
  const limits = b.map((src, i) => mkLim(src, pd, `lim${i}`, i === 0));

  const keepFn = (yqs, halfOff, aSlope2) => {
    const revDir = d.rel(pole, sp, [null, null, null], d.sub(1, d.mul(0.5, 'r')));
    const revLimits = b.map((src, i) => mkLim(src, revDir, `rlim${i}`, false));
    const qY0 = packTriple(d, [
      { src: halfOff, val: aSlope2 },
      { src: yqs[1], val: d.ch('r') },
      { src: yqs[2], val: d.ch('r') },
    ], sp);
    const m012 = d.mix(sp, qY0, revLimits[0]);
    const m3 = d.mix(sp, d.rel(yqs[3], sp, ['r', 0, 0], 1), revLimits[1]);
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
// PART 6: brand-repair (Bank o — normal-vision base + opt-in .brand-cvd)
// ============================================================================
function makeBrandRepairCvdEntry() {
  const d = new Dag('brand-cvd');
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
  const bg = d.pin(wideCtx.linClamp(bgRaw), { name: 'bg', reason: 'brand-background' });
  const peer = d.pin(wideCtx.linClamp(peerRaw), { name: 'pr', reason: 'brand-peer' });

  const bgY = obs4Luminances(d, bg, sev, { apca: true, soft: true, pin: false, tag: 'by', wideCtx });
  const pole = apcaPole(d, bgY, q, { pinPole: true, wantHard: true, pinExt: true });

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
  const pose0 = d.pin(d.mix(sp, lStartOnly, hBit), { name: 'po', reason: 'brand-first-pose' });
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
  const cand = d.pin(withPoleDir(brandAt(pose0, sp)), { name: 'ca', reason: 'brand-first-candidate' });
  // l: the lightness the pair needs at its chroma distance; a: the one it has, away from the pole
  const gapLanes = [
    d.sqrt(d.max(0, d.sub(d.mul(sepVal, sepVal), d.mul(4, d.add(d.mul('a', 'a'), d.mul('b', 'b')))))),
    d.mul(d.sub(d.mul(4, 'alpha'), 3), d.sub(d.mul(2, 'l'), 1)),
    0,
  ];
  const exVal = d.mul(d.pos(d.sub('l', d.abs('a'))), d.sub('l', 'a'));

  const candSrgb = wideCtx.toSrgbLin(cand, 'alpha');
  const exits = OBSERVERS.map((m, i) => {
    const o = m ? machadoObserver(d, cand, m, sev, { clamp: true, alpha: 'alpha', wideCtx, srgbSrc: candSrgb }) : cand;
    const diff = d.mix('oklab', wideCtx.toSrgbLin(o, 'alpha'), invPeer[i]);
    return d.rel(d.rel(diff, 'oklab', gapLanes, 1), 'oklab', i % 2 ? [null, exVal, 0] : [exVal, null, 0], 1);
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

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 2 },
    clsOpts: {
      selector: '.gamut-brand-repair.gamut-brand-cvd',
      prefix: '--gamut--obc-',
      styleSelectMode: 'container-only',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
      extraRegisters: [{ name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' }],
    },
    fnOpts: {
      fnName: '--gamut--brand-cvd',
      outProp: '--gamut-out',
      args: ['--gamut-in', '--gamut-bg none', '--gamut-peer none', '--gamut-lc none', '--gamut-sep none', '--gamut-severity none'],
      fallback: 'var(--gamut-in)',
    },
  };
}

function makeBrandRepairEntry() {
  const d = new Dag('brand-repair');
  d.meta.bank = 'o';
  const sp = 'srgb-linear';

  const inCol = d.input('--gamut-in', { kind: 'color', defaultVal: '#22c55e', noneSafe: true, symbolic: true });
  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#ffffff', noneSafe: true, symbolic: true });
  const peerRaw = d.input('--gamut-peer', { kind: 'color', defaultVal: '#eab308', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const sepIn = d.input('--gamut-sep', { kind: 'num', defaultVal: 0.16, range: [-Infinity, Infinity] });

  const q = apcaBar(d, lcIn);
  const sepVal = d.add(d.max(0, sepIn), d.num(0.003, 4));
  const wideCtx = makeWideTargetCtx(d);
  const bgCl = wideCtx.linClamp(bgRaw);
  const bgAp = d.rel(bgCl, 'srgb', RGB.map((c) => d.max(0, d.sub(d.mul(1055, d.ch(c)), d.num(0.055, 4)))), 1);
  const ybSoft = d.rel(bgAp, sp, [apcaSoften(d, d.mul(wcagDot(d, wideCtx.y), d.num(APCA_SCALE, 6))), 0, 0], 1);
  const hardIn = d.rel(ybSoft, sp, ['r', 0, 0], halfPowerOf(d, d.pos(d.sub(d.num(0.341955, 6), 'r'))));
  const raw = apcaAimFromPole(d, hardIn, q, 1);
  const pole = d.pin(
    d.rel(d.rel(raw, sp, ['r', 'r', 'r'], 'alpha'), 'oklab', ['l', d.sub(d.mul(2, 'alpha'), 1), 0], 1),
    { name: 'pole', reason: 'brand-hard-pole' },
  );

  const peer = wideCtx.linClamp(peerRaw);
  const invPeer = d.rel(wideCtx.toSrgbLin(peer, 1), 'oklab', [d.sub(1, 'l'), d.neg('a'), d.neg('b')], null);

  const seedChr = d.rel(inCol, 'oklch', [null, 'c', coerceNone(d, 'h')], null);
  const hS = d.rel(inCol, 'oklch', [d.div(coerceNone(d, 'h'), 360), null, 0], 1);
  const hP = d.rel(peerRaw, 'oklch', [null, d.div(coerceNone(d, 'h'), 360), 0], 1);
  const hBit = d.rel(
    d.rel(d.mix('oklch', hS, hP), 'oklch', [0, 0, 0], d.pos(d.sub(0.5, d.mod(d.add(d.sub('l', 'c'), 1), 1)))),
    sp,
    [null, 'alpha', 0],
    1,
  );

  const grayE = d.add(d.num(0.016, 4), d.mul(d.num(0.08, 3), 'a'), d.mul(d.num(0.944, 4), 'b'));
  const dir2a = d.sub(d.mul(2, 'a'), 1);
  const lStartOk = d.rel(
    d.mix('oklab', d.rel(inCol, 'oklab', ['l', null, null], 1), d.rel(pole, 'oklab', [null, 'a', 'l'], 1)),
    'oklab',
    [0, 0, 0],
    d.clamp(d.num(0.05, 4), d.add('l', d.mul(d.pos(lcIn), dir2a, d.max(0, d.mul(dir2a, d.sub(grayE, 'l'))))), d.num(0.98, 3)),
  );
  const lStartOnly = d.rel(lStartOk, sp, ['alpha', null, 0], 1);
  const pose0 = d.pin(d.mix(sp, lStartOnly, hBit), { name: 'po', reason: 'brand-first-pose' });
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

  // Normal-vision peer separation exit distance at pose0 (0 Machado, 1 OkLab!)
  const cand = withPoleDir(brandAt(pose0, sp));
  const gapLanes = [
    d.sqrt(d.max(0, d.sub(d.mul(sepVal, sepVal), d.mul(4, d.add(d.mul('a', 'a'), d.mul('b', 'b')))))),
    d.mul(d.sub(d.mul(4, 'alpha'), 3), d.sub(d.mul(2, 'l'), 1)),
    0,
  ];
  const exVal = d.mul(d.pos(d.sub('l', d.abs('a'))), d.sub('l', 'a'));
  const diff = d.mix('oklab', wideCtx.toSrgbLin(cand, 'alpha'), invPeer);
  const off = d.rel(d.rel(diff, 'oklab', gapLanes, 1), 'oklab', [0, 0, 0], exVal);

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

  const cvdEntry = makeBrandRepairCvdEntry();
  d.meta.cvdDag = cvdEntry.dag;

  return {
    dag: d,
    cvdEntry,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 4 },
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
        { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' },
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
// PART 7: theme-solve (Bank t — normal-vision 1-barrier base + opt-in .theme-cvd)
// ============================================================================
function makeThemeSolveCvdEntry() {
  const d = new Dag('theme-cvd');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const fgRaw = d.input('--gamut-fg', { kind: 'color', defaultVal: '#eb5844', noneSafe: true, symbolic: true });
  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#8e363a', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const sevIn = d.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] });
  const sev = clamp01(d, sevIn);
  const target = apcaBar(d, lcIn);

  const wideCtx = makeWideTargetCtx(d, { linearOut: true });
  const fgLin = d.pin(wideCtx.linClamp(fgRaw), { name: 'fg', reason: 'theme-fg' });
  const bgLin = d.pin(wideCtx.linClamp(bgRaw), { name: 'bg', reason: 'theme-bg' });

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
      selector: '.gamut-theme-solve.gamut-theme-cvd',
      prefix: '--gamut--thc-',
      styleSelectMode: 'container-only',
      publicRegisters: [
        { name: '--gamut-fg-out', syntax: '<color>', inherits: true, initial: 'transparent' },
        { name: '--gamut-bg-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      ],
    },
    fnOpts: null,
  };
}

function makeThemeSolveEntry() {
  const d = new Dag('theme-solve');
  d.meta.bank = 't';
  const sp = 'srgb-linear';

  const fgRaw = d.input('--gamut-fg', { kind: 'color', defaultVal: '#eb5844', noneSafe: true, symbolic: true });
  const bgRaw = d.input('--gamut-bg', { kind: 'color', defaultVal: '#8e363a', noneSafe: true, symbolic: true });
  const lcIn = d.input('--gamut-lc', { kind: 'num', defaultVal: 60, range: [-Infinity, Infinity] });
  const target = apcaBar(d, lcIn);

  const wideCtx = makeWideTargetCtx(d, { linearOut: true });
  const apLum = (srcRaw, slot) => {
    const cl = wideCtx.linClamp(srcRaw);
    const enc = d.rel(cl, 'srgb', RGB.map((c) => d.max(0, d.sub(d.mul(1055, d.ch(c)), d.num(0.055, 4)))), 1);
    const y = apcaSoften(d, d.mul(wcagDot(d, wideCtx.y), d.num(APCA_SCALE, 6)));
    return d.rel(enc, sp, slot === 0 ? [y, null, 0] : [null, y, 0], 1);
  };
  const yPair = d.mix(sp, apLum(bgRaw, 0), apLum(fgRaw, 1)); // r = yb, g = yf
  // Exact APCA dark/light polarity deltas (4 pow(), 0 Machado!)
  const polPair = d.rel(yPair, sp, [
    d.sub(d.pow(d.max(0, 'r'), 0.56), d.pow(d.max(0, 'g'), 0.57)),
    d.sub(d.pow(d.max(0, 'g'), 0.62), d.pow(d.max(0, 'r'), 0.65)),
    0,
  ], 1);
  const dirStep = d.rel(polPair, sp, [d.pos(d.sub('g', 'r')), d.sub(d.max('r', 'g'), target), 0], 1);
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

  d.output('--gamut-fg-out', d.mix(sp, coupledRay(fgRaw, false), bgRaw, { pA: 1, pB: 0 }));
  d.output('--gamut-bg-out', d.mix(sp, coupledRay(bgRaw, true), fgRaw, { pA: 1, pB: 0 }));

  const cvdEntry = makeThemeSolveCvdEntry();
  d.meta.cvdDag = cvdEntry.dag;

  return {
    dag: d,
    cvdEntry,
    scheduleOpts: { strictIntervals: false, strictSymbolic: false, maxBarriers: 2 },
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
    singleDag: (() => {
      const sd = new Dag('cvd-sim-single');
      const rIn = sd.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
      const iS = sd.guardNoneHue(rIn, { preserveAlpha: true, preserveHdr: true });
      const sV = clamp01(sd, sd.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] }));
      sd.output('--gamut--oc-0', sd.rel(iS, sp, RGB.map((c) => clamp01(sd, sd.ch(c))), 'alpha'));
      sd.output('--gamut--oc-p', sd.keepAlpha(machadoObserver(sd, iS, MACHADO.protan, sV, { clamp: true, alpha: 1 }), iS, { space: sp }));
      sd.output('--gamut--oc-d', sd.keepAlpha(machadoObserver(sd, iS, MACHADO.deutan, sV, { clamp: true, alpha: 1 }), iS, { space: sp }));
      sd.output('--gamut--oc-t', sd.keepAlpha(machadoObserver(sd, iS, MACHADO.tritan, sV, { clamp: true, alpha: 1 }), iS, { space: sp }));
      return sd;
    })(),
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

// Exact 3-decimal sRGB coordinates of PALETTE_ANCHORS (all strictly in-gamut [0, 1]^3):
// working natively in sRGB eliminates all 12 OkLab conversions (36 cbrt/cube + 12 3x3 matrices)
// and all 6 output sRGB gamut-clamp hops across Chrome, WebKit, Firefox, and real Safari.
const oklabToSrgb3 = (lab) =>
  convertColor({ space: 'oklab', coords: lab, alpha: 1 }, 'srgb').coords.map((v) => +Math.max(0, Math.min(1, v)).toFixed(3));
const PALETTE_ANCHORS_SRGB = Object.freeze({
  light: Object.freeze(PALETTE_ANCHORS.light.map(oklabToSrgb3)),
  dark: Object.freeze(PALETTE_ANCHORS.dark.map(oklabToSrgb3)),
  escapeLight: Object.freeze(PALETTE_ANCHORS.escapeLight.map(oklabToSrgb3)),
  escapeDark: Object.freeze(PALETTE_ANCHORS.escapeDark.map(oklabToSrgb3)),
});

function makePaletteSolveEntry({ forCvdEval = false } = {}) {
  const d = new Dag(forCvdEval ? 'palette-solve-cvd' : 'palette-solve');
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

  // Shared background APCA register:
  //   r = 0.495 - 0.49*dAim (light, in [0.005, 0.495]) or 0.505 + 0.49*dAim (dark, in [0.505, 0.995])
  //   alpha = 0.25 (light) / 0.75 (dark) — round(alpha) === pole (0/1) for palette-audit!
  const bgYs = d.rel(bgIn, sp, [
    d.add(
      d.mul(d.num(WCAG_WEIGHTS[0], 5), clamp01(d, d.ch('r'))),
      d.mul(d.num(WCAG_WEIGHTS[1], 5), clamp01(d, d.ch('g'))),
      d.mul(d.num(WCAG_WEIGHTS[2], 5), clamp01(d, d.ch('b'))),
    ),
    0,
    0,
  ], 1);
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
  const dAimExpr = d.add(1, d.mul(lcPos, d.sub(d.add('g', d.mul(d.sub(1, d.mul(2, 'g')), bgAim)), 1)));
  const bgReg = d.pin(
    d.rel(
      bgPow,
      sp,
      [
        d.add(
          d.num(0.495, 4),
          d.mul(d.num(0.01, 3), 'g'),
          d.mul(d.sub(d.mul(2, 'g'), 1), d.num(0.49, 3), dAimExpr),
        ),
        0,
        0,
      ],
      d.add(0.25, d.mul(0.5, 'g')),
    ),
    { name: 'bg', reason: 'ps-bg-apca' },
  );

  // Single-eval APCA projector into sRGB (0 OkLab conversions, 0 alpha(from src / none) hop!):
  const bgApcaAlpha = d.rel(bgReg, sp, [null, null, null], 'r');
  const apPole = d.pos(d.sub('alpha', 0.75));
  const apDAim = d.mul(d.sub(d.abs(d.sub(d.mul(4, 'alpha'), 3)), d.num(0.01, 3)), d.num(1 / 0.98, 6));
  const apKeep = d.clamp(0.01, d.div(apDAim, d.max(d.num(1e-5, 5), d.abs(d.sub(apPole, apwLin)))), 1);
  const oriented = (inverse) => (inverse ? [d.sub(1, 'r'), d.sub(1, 'g'), d.sub(1, 'b')] : ['r', 'g', 'b']);
  const projectApca = (src, locked = false, negative = false) => {
    const keep = locked ? d.sub(1, d.mul(d.sub(1, lock), d.sub(1, apKeep))) : apKeep;
    const withT = d.rel(
      d.mix(sp, src, bgApcaAlpha),
      sp,
      RGB,
      d.add(0.5, d.mul(d.sub(apPole, 0.5), keep)),
    );
    const rPole = d.round('alpha');
    const applied = d.rel(
      withT,
      sp,
      RGB.map((c) => clamp01(d, d.add(rPole, d.mul(d.sub(c, rPole), d.abs(d.sub(d.mul(2, 'alpha'), 1)))))),
      d.sub(0.7, d.mul(0.09, rPole)),
    );
    return d.rel(applied, 'srgb', oriented(negative), 'alpha');
  };

  // Constellation anchors + Stage 0 APCA-projected registers a1..a6 (stored natively in sRGB, alpha = 0.70 / 0.61)
  const darkPole = d.pos(d.sub(0.65, 'alpha'));
  const gapFor = (value) => d.min(d.max(0, d.mul(5, value)), d.sub(d.num(1.05, 4), d.mul(d.num(0.44, 3), darkPole)));
  const sepEff = d.input('--gamut--tp-gap', { kind: 'num', fallback: gapFor(sepIn) });
  d.addModifier('.gamut-palette-solve', [
    { name: '--gamut--tp-gap', node: gapFor(d.input('--gamut-sep', { kind: 'num' })) },
  ]);
  const a1 = d.pin(projectApca(c1Raw, true, false), { name: 'a1', reason: 'ps-a1' });
  const lerpPoleA1 = (v0, v1) => {
    const dv = +(v1 - v0).toFixed(3);
    if (Math.abs(dv) < 1e-6) return d.num(v0, 4);
    const slope = +(dv / 0.09).toFixed(4);
    return d.add(d.num(v0, 4), d.mul(d.sub(0.7, 'alpha'), d.num(slope, 5)));
  };
  const ancRegs = PALETTE_ANCHORS_SRGB.light.map((aL, i) => {
    const aD = PALETTE_ANCHORS_SRGB.dark[i];
    return d.rel(a1, 'srgb', [0, 1, 2].map((k) => lerpPoleA1(aL[k], aD[k])), 1);
  });
  const ancAlphaRegs = PALETTE_ANCHORS_SRGB.light.map((aL, i) => {
    const aD = PALETTE_ANCHORS_SRGB.dark[i];
    return d.rel(a1, 'srgb', [0, 1, 2].map((k) => lerpPoleA1(aL[k], aD[k])), 'alpha');
  });
  const escRegs = [3, 4, 5].map((idx) =>
    d.rel(
      a1,
      'srgb',
      [0, 1, 2].map((k) => lerpPoleA1(PALETTE_ANCHORS_SRGB.escapeLight[idx][k], PALETTE_ANCHORS_SRGB.escapeDark[idx][k])),
      null,
    ),
  );

  const aRegs = [a1];
  const storedRegs = [a1];
  const inverses = new Map();
  const invView = (src) => inverses.get(src.id) ?? d.rel(src, 'srgb', oriented(true), 'alpha');
  for (let i = 1; i < 6; i++) {
    const inExpr = d.input(`--gamut-c${i + 1}`, {
      kind: 'color',
      fallback: d.mix('srgb', ancRegs[i], c1Raw, { pA: 0.88, pB: 0.12 }),
      noneSafe: true,
      symbolic: false,
    });
    const stored = d.pin(projectApca(inExpr, false, i >= 3), { name: `a${i + 1}`, reason: `ps-a${i + 1}` });
    storedRegs.push(stored);
    const normal = i < 3 ? stored : invView(stored);
    if (i >= 3) inverses.set(normal.id, stored);
    aRegs.push(normal);
  }

  // Stage 1: Direct sRGB pairwise separation solver (0 OkLab conversions, 0 Machado in base!)
  // Base `.gamut-palette-solve` uses lean normal-vision 3-abs metric (0 min(), 0 --gamut-severity).
  // Opt-in `.gamut-palette-solve.gamut-palette-cvd` overrides `--gamut--tp-metric` with the 4-observer CVD metric!
  const dL0 = d.abs(d.sub(d.add('r', d.mul(d.num(2.8, 3), 'g')), d.num(1.9, 3)));
  const dB = d.abs(d.sub(d.mul(2, 'b'), 1));
  const dR = d.abs(d.sub(d.mul(d.num(2.4, 3), 'r'), d.num(1.2, 3)));
  const violNorm = d.max(
    0,
    d.sub(
      d.sub(
        d.sub(sepEff, d.abs(d.sub(d.add(d.mul(d.num(0.55, 3), 'r'), d.mul(d.num(1.54, 3), 'g')), d.num(1.045, 4)))),
        d.abs(d.sub(d.mul(d.num(1.1, 3), 'b'), d.num(0.55, 3))),
      ),
      d.abs(d.sub(d.mul(d.num(1.32, 3), 'r'), d.num(0.66, 3))),
    ),
  );
  const violation = (chTerm) => d.max(0, d.sub(d.sub(sepEff, dL0), chTerm));
  const withSeverity = (strength) => violation(
    d.min(d.add(dB, d.mul(strength, dR)), d.add(dR, d.mul(strength, dB))),
  );
  const authored = d.input('--gamut-severity', { kind: 'num' });
  const cvdFull = violation(d.min(dB, dR));
  const cvdSev = withSeverity(d.sub(1, clamp01(d, authored)));
  d.addModifier('.gamut-palette-solve', [
    { name: '--gamut--tp-metric', node: violNorm },
  ]);
  d.addModifier('.gamut-palette-solve.gamut-palette-cvd', [
    { name: '--gamut--tp-fullstrength', node: cvdFull },
    { name: '--gamut--tp-severity-metric', node: cvdSev },
    { name: '--gamut--tp-metric', node: d.input('--gamut--tp-severity-metric', { kind: 'num', fallback: d.input('--gamut--tp-fullstrength', { kind: 'num', fallback: cvdFull }) }) },
  ]);
  const violScalar = d.input('--gamut--tp-metric', {
    kind: 'num',
    fallback: forCvdEval ? withSeverity(d.sub(1, sev)) : violNorm,
  });
  const violPair = (vi, vj) => d.rel(d.mix('srgb', vi, invView(vj)), 'srgb', [violScalar, 0, 0], 'alpha');

  // Triangle + Star K_6 decomposition of all 15 unordered pairs into 5 Bank `t` caches vp0..vp5 (t7, t9..t12)
  const violSlot = (vi, vj, slot) => d.rel(
    d.mix('srgb', vi, invView(vj)),
    'srgb',
    [slot === 0 ? violScalar : null, slot === 1 ? violScalar : null, slot === 2 ? violScalar : null],
    'alpha',
  );
  const pack3Pairs = (name, p0, p1, p2) => d.pin(
    d.mix(
      'srgb',
      d.mix('srgb', violSlot(aRegs[p0[0]], aRegs[p0[1]], 0), violSlot(aRegs[p1[0]], aRegs[p1[1]], 1)),
      violSlot(aRegs[p2[0]], aRegs[p2[1]], 2),
    ),
    { name, reason: `ps-${name}` },
  );
  const vp0 = pack3Pairs('vp0', [0, 1], [0, 2], [1, 2]);
  const vp1 = pack3Pairs('vp1', [3, 4], [3, 5], [4, 5]);
  const vp2 = pack3Pairs('vp2', [0, 3], [0, 4], [0, 5]);
  const vp3 = pack3Pairs('vp3', [1, 3], [1, 4], [1, 5]);
  const vp4 = pack3Pairs('vp4', [2, 3], [2, 4], [2, 5]);

  const tri = d.rel(vp1, 'srgb', [d.add('r', 'g'), d.add('r', 'b'), d.add('g', 'b')], 'alpha');
  const lowerSums = d.pin(d.mix('srgb', d.mix('srgb', tri, vp2), d.mix('srgb', vp3, vp4)),
    { name: 'vp5', reason: 'ps-lower-peer-sums' });

  // Division-free gate: color-mix(a 0.5%, target 99.5%) ALREADY provides the exact nonlinear step
  // t(alpha) = 199*alpha / (1 + 199*alpha) with 0 drift at alpha=0 and 99.5% snap at alpha=1!
  const gateFor = (sum, lockFirst = false, scale = 8, offset = 0) => {
    const lin = offset ? d.clamp(0, d.sub(d.mul(d.num(scale, 4), sum), d.num(offset, 4)), 1) : d.min(1, d.mul(d.num(scale, 4), sum));
    return lockFirst ? d.mul(d.sub(1, lock), lin) : lin;
  };
  const ancChs = (i, inv = false) => [0, 1, 2].map((k) => {
    const v0 = inv ? +(1 - PALETTE_ANCHORS_SRGB.light[i][k]).toFixed(3) : PALETTE_ANCHORS_SRGB.light[i][k];
    const v1 = inv ? +(1 - PALETTE_ANCHORS_SRGB.dark[i][k]).toFixed(3) : PALETTE_ANCHORS_SRGB.dark[i][k];
    return lerpPoleA1(v0, v1);
  });
  const gateColor = (color, sum, lockFirst = false, scale = 8, chs = [null, null, null], offset = 0) =>
    d.rel(color, 'srgb', chs, gateFor(sum, lockFirst, scale, offset));

  const sumPeersFast = (i) => {
    if (i < 3) {
      const missing = [2, 1, 0][i];
      const triangle = d.rel(vp0, 'srgb', ['r', 'g', 'b'].map((v, j) => (j === missing ? 0 : v)), 'alpha');
      const combined = d.mix('srgb', triangle, [vp2, vp3, vp4][i]);
      return gateColor(combined, d.add('r', 'g', 'b'), i === 0, 16, ancChs(i, false));
    }
    return gateColor(lowerSums, d.ch(['r', 'g', 'b'][i - 3]), false, 32, ancChs(i, true));
  };

  const sumPeersDirect = (i) => {
    const vs = [];
    for (let j = 0; j < 6; j++) if (j !== i) vs.push(violPair(aRegs[i], aRegs[j]));
    return d.mix('srgb', d.mix('srgb', d.mix('srgb', vs[0], vs[1]), d.mix('srgb', vs[2], vs[3])), vs[4], { pA: 0.8, pB: 0.2 });
  };

  const lockModDecls = [{ name: '--gamut-lock', node: d.num(1) }];
  const fastSumDecls = [];
  const auditSumDecls = [];
  for (let i = 0; i < 6; i++) {
    const fastS = sumPeersFast(i);
    fastSumDecls.push({ name: `--gamut--tp-s${i}`, node: fastS });
    auditSumDecls.push({ name: `--gamut--tp-s${i}`, node: gateColor(sumPeersDirect(i), d.ch('r'), i === 0, 40, ancChs(i, i >= 3)) });
    const sumV = d.input(`--gamut--tp-s${i}`, { kind: 'color', fallback: fastS, noneSafe: true, symbolic: false });
    let targetPart = sumV;
    if (i > 0) {
      targetPart = d.input(`--gamut--tp-tg${i}`, { kind: 'color', fallback: sumV, noneSafe: true, symbolic: false });
      const lockV = violPair(ancAlphaRegs[i], aRegs[0]);
      const esc = i >= 3 ? escRegs[i - 3] : d.rel(ancRegs[0], 'srgb', RGB, null);
      const escWithA = d.mix('srgb', esc, gateColor(lockV, d.ch('r'), false, 8, [null, null, null], 1.28));
      const targRgb = d.mix('srgb', ancRegs[i], escWithA, { pA: 0.005, pB: 0.995 });
      const targNoA = d.rel(targRgb, 'srgb', oriented(i >= 3), null);
      const sumAlphaOnly = d.rel(sumV, 'srgb', [null, null, null], 'alpha');
      lockModDecls.push({ name: `--gamut--tp-tg${i}`, node: d.mix('srgb', targNoA, sumAlphaOnly) });
    }
    const aOpaque = d.rel(storedRegs[i], 'srgb', RGB, 1);
    const blended = d.mix('srgb', aOpaque, targetPart, { pA: 0.005, pB: 0.995 });
    const outCol = i < 3
      ? d.rel(blended, 'srgb', RGB, 1)
      : d.rel(blended, 'srgb', oriented(true), 1);
    d.output(`--gamut-out-${i + 1}`, outCol);
  }

  d.addModifier('.gamut-palette-solve.gamut-palette-lock', lockModDecls);
  // Base + normal-vision audit both use fastSumDecls (`t7, t9..t12` stay free because normal-vision audit has 0 barriers!);
  // only `.gamut-palette-solve.gamut-palette-cvd.gamut-palette-audit` swaps `t7..t12` to `ov0..ov5` and uses `auditSumDecls`!
  d.addModifier('.gamut-palette-solve', fastSumDecls);
  d.addModifier('.gamut-palette-solve.gamut-palette-cvd.gamut-palette-audit', auditSumDecls);

  if (forCvdEval) return { dag: d };

  // Stage 2A (base `.gamut-palette-solve.gamut-palette-audit`): Normal-vision 15-pair OkLab audit (0 extra barriers, 0 Machado!)
  const pairs = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) pairs.push([i, j]);

  const buildAuditDag = (isCvd) => {
    const ad = new Dag(isCvd ? 'palette-audit-cvd' : 'palette-audit');
    const adSepIn = ad.input('--gamut-sep', { kind: 'num', defaultVal: 0.14, range: [-Infinity, Infinity] });
    const adBgRef = ad.input('--gamut--tp-bg', { kind: 'color', defaultVal: 'color(srgb-linear 0.5 0 0 / 0.25)', noneSafe: true, symbolic: false });
    const adPole = ad.round('alpha');
    const adSepEff = ad.min(ad.max(0, adSepIn), ad.sub(ad.num(0.21, 3), ad.mul(ad.num(0.088, 4), adPole)));
    const adOuts = Array.from({ length: 6 }, (_, i) =>
      ad.input(`--gamut-out-${i + 1}`, { kind: 'color', defaultVal: '#808080', noneSafe: true, symbolic: false }),
    );
    const adInv = (src) => ad.rel(src, 'oklab', [ad.sub(1, 'l'), ad.neg('a'), ad.neg('b')], 'alpha');
    const dEuclid = ad.mul(2, ad.hypot(ad.sub('l', 0.5), 'a', 'b'));
    const slotPack = (expr, slot) => (slot === 0 ? [expr, null, null] : slot === 1 ? [null, expr, null] : [null, null, expr]);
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

    let minAll;
    if (!isCvd) {
      const normLeaf = (i, j, s) => ad.rel(ad.mix('oklab', adOuts[i], adInv(adOuts[j])), 'oklab', slotPack(dEuclid, s), 1);
      minAll = ad.rel(min5(normLeaf, 1), 'oklab', [null, 'a', null], null);
    } else {
      const adSev = clamp01(ad, ad.input('--gamut-severity', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] }));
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
      const pdLeaf = (i, j, s) => ad.rel(ad.mix('oklab', ovRegs[i], swInv(ovRegs[j])), 'oklab', slotPack(dPd, s), 1);
      const trLeaf = (i, j, s) => {
        const ti = machadoObserver(ad, adOuts[i], MACHADO.tritan, adSev, { clamp: true, alpha: 1 });
        const tj = machadoObserver(ad, adOuts[j], MACHADO.tritan, adSev, { clamp: true, alpha: 1 });
        return ad.rel(ad.mix('oklab', ti, adInv(tj)), 'oklab', slotPack(dEuclid, s), 1);
      };
      minAll = ad.rel(ad.mix('oklab', min5(pdLeaf, 1), min5(trLeaf, 2)), 'oklab', [null, ad.min('a', 'b'), null], null);
    }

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
    return ad;
  };

  const adNorm = buildAuditDag(false);
  const adNormSched = scheduleDag(adNorm, { strictIntervals: false, strictSymbolic: false, maxBarriers: 0 });
  const adNormCls = lowerClass(adNorm, adNormSched, {
    selector: '.gamut-palette-solve.gamut-palette-audit',
    prefix: '--gamut--tqn-',
    publicRegisters: [{ name: '--gamut-palette-audit', syntax: '<color>', inherits: true, initial: 'oklab(0 0 0 / 1)' }],
  });

  const adCvd = buildAuditDag(true);
  const adCvdSched = scheduleDag(adCvd, { strictIntervals: false, strictSymbolic: false, maxBarriers: 6 });
  const adCvdCls = lowerClass(adCvd, adCvdSched, {
    selector: '.gamut-palette-solve.gamut-palette-cvd.gamut-palette-audit',
    prefix: '--gamut--tq-',
    publicRegisters: [{ name: '--gamut-palette-audit', syntax: '<color>', inherits: true, initial: 'oklab(0 0 0 / 1)' }],
  });

  d.meta.auditDag = adNorm;
  d.meta.cvdAuditDag = adCvd;
  d.meta.cvdDag = makePaletteSolveEntry({ forCvdEval: true }).dag;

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
      extraRules: [adNormCls.css, adCvdCls.css],
    },
    fnOpts: null,
  };
}

// ============================================================================
// PART 12: system (Bank t — whole-system :root accessible design system solver)
// ============================================================================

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
  const yLum = clamp01(d, wcagDot(d));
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
    const pol = d.rel(src, 'srgb-linear', RGB, d.pos(d.sub(wcagDot(d), d.num(0.28, 3))));
    const invA = d.sub(1, 'alpha');
    return d.rel(pol, 'srgb', [invA, invA, invA], 1);
  };

  const surfExpr = (lL, lD, hcShift = d.mul(d.num(0.02, 3), hc, d.sub(1, d.mul(4, dk)))) => {
    const lE = d.add(d.num(lL, 3), d.mul(d.num(+(lD - lL).toFixed(3), 3), dk), hcShift);
    const cE = d.sub(d.num(0.01, 3), d.mul(d.num(0.01, 3), hc));
    return fitPipe(d.rel(uPin, 'oklab', [lE, d.mul('a', cE), d.mul('b', cE)], 1));
  };

  // Surfaces & borders
  d.output('--gamut-sys-bg', surfExpr(0.98, 0.16));
  d.output('--gamut-sys-surface', surfExpr(0.95, 0.21));
  d.output('--gamut-sys-surface-raised', surfExpr(0.99, 0.27));
  d.output('--gamut-sys-border', surfExpr(0.80, 0.34, d.mul(d.num(0.32, 3), hc, d.sub(d.mul(2, dk), 1))));

  // Brand primary, hover, secondary, focus
  const cBoost = d.mul(d.add(1, d.mul(d.num(0.06, 3), dk)), bs);
  // The fitted primary has one consumer, like the secondary below.
  const p0 = fitPipe(d.rel(brand, 'oklch', [clamp01(d, 'l'), d.mul('c', cBoost), 'h'], 1));
  const s0 = fitPipe(d.rel(brand, 'oklch', [clamp01(d, 'l'), d.mul('c', cBoost), d.add('h', hr)], 1));
  const primary = d.pin(repairPipe(p0), { name: 'p1', reason: 'sys-primary' });
  const secondary = d.pin(repairPipe(s0), { name: 's1', reason: 'sys-secondary' });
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
    cd.rel(cardBg, 'srgb-linear', RGB, cd.pos(cd.sub(wcagDot(cd), cd.num(0.28, 3)))),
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
  // Moving toward the gray of the same luminance, Y + t (c - Y): t is computed once and carried in the alpha, red and
  // blue as their distance from Y, and Y itself in green, since a color's distances weighted by luminance sum to 0.
  const fitSrgb = (src) => {
    const apart = d.rel(d.rel(src, sp, RGB, yLum), sp, [d.sub('r', 'alpha'), 'alpha', d.sub('b', 'alpha')], gScale);
    const [wr, wg, wb] = WCAG_WEIGHTS;
    return d.rel(apart, sp, [
      d.add('g', d.mul('alpha', 'r')),
      d.sub('g', d.mul('alpha', d.add(d.mul(d.num(wr / wg, 6), 'r'), d.mul(d.num(wb / wg, 6), 'b')))),
      d.add('g', d.mul('alpha', 'b')),
    ], 1);
  };
  const clampSrgb = (src) => d.rel(src, 'srgb', RGB.map((c) => clamp01(d, d.ch(c))), 1);

  // Seed chromaticity carrier
  const sdC = d.rel(seedIn, 'oklab', [0, 'a', 'b'], d.hypot('a', 'b'));
  const sdP = d.rel(
    sdC,
    'oklab',
    [
      d.min(d.num(0.28, 3), d.max(d.mul(d.num(1.15, 4), 'alpha'), d.min(d.num(0.14, 3), d.sub(d.mul(d.num(2.8, 3), 'alpha'), d.num(0.084, 4))))),
      d.div('a', d.max(d.num(1e-5, 5), 'alpha')),
      d.div('b', d.max(d.num(1e-5, 5), 'alpha')),
    ],
    1,
  );
  // l: the surface tints' scale, .04 over the chroma aimed at, flat once the seed's own chroma is under .035 (1.15 * .035)
  const sd = d.pin(
    d.rel(sdP, 'oklab', [d.div(d.num(0.04, 3), d.max(d.num(0.04025, 5), 'l')), d.mul('l', 'a'), d.mul('l', 'b')], 1),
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

// Canonical Bank `t` register slot alignment across solve parts (`apca-text`, `apca-cvd`, `wcag-cvd`, `theme-solve`, `theme-cvd`)
// so identical `solveLinearRay` (`t0..t6`) and `obs4Luminances` (`t7..t10`) rules lift across selectors.
const CANONICAL_T_SLOTS = Object.freeze({
  offx: 0, q1: 1, q2: 2, q3: 3, pole: 4, lim0: 5, off: 6,
  yb0: 7, yb1: 8, yf0: 9, yf1: 10,
  ap0: 0, ap1: 1, thpole: 4,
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
const WIDE_SP_LIN_BASE = 'srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1';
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

  // 1c. Strip evalDag fallbacks from `palette-solve` `var(--gamut--tp-s0..5|gap|metric|severity-metric, ...)`.
  if (partName === 'palette-solve') {
    // CSS gets the selected peer sums, active metric (normal-vision base / CVD modifier), and full-strength observer fallback.
    // Only the numeric evaluator needs the expanded DAG fallbacks.
    const cssFallback = new Map([
      ['--gamut--tp-gap', ', alpha'],
      ['--gamut--tp-severity-metric', ', var(--gamut--tp-fullstrength)'],
    ]);
    const stripVarFallback = (str) => {
      let res = '';
      let i = 0;
      const re = /var\((--gamut--tp-(?:s\d+|gap|metric|severity-metric)),\s*/g;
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
    // Merge `.gamut-palette-solve` modifier decls (`fastSumDecls`, `--gamut--tp-gap`, `--gamut--tp-metric`) into the single base rule
    const mainMatches = [...out.matchAll(/^(\.gamut-palette-solve)\s*\{\s*([^}]+)\s*\}$/gm)];
    if (mainMatches.length > 1) {
      const merged = new Map();
      for (const m of mainMatches) {
        for (const dec of splitTopDeclsC(m[2])) {
          const idx = dec.indexOf(':');
          if (idx > 0) merged.set(dec.slice(0, idx).trim(), dec.slice(idx + 1).trim());
        }
      }
      let first = true;
      out = out.replace(/^(\.gamut-palette-solve)\s*\{\s*([^}]+)\s*\}$/gm, () => {
        if (!first) return '';
        first = false;
        return `.gamut-palette-solve { ${[...merged.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}: ${v};`).join(' ')} }`;
      });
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
    const inlineToOut = new Map(); // toOut select var -> `color(from var(wide) var(--gamut--cs-wsp[l]))`
    let hasWin = false, hasWout = false, hasWsp = false, hasWspl = false;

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
      // Match toOut select: base=`color(from <wide> srgb[-linear] clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)[ / 1])`, P3 & R20=`<wide>`
      const toM = /^color\(from (.+) (srgb(?:-linear)?) clamp\(0, r, 1\) clamp\(0, g, 1\) clamp\(0, b, 1\)(?: \/ 1)?\)$/.exec(v);
      if (toM && p3Map.get(k) === toM[1] && r20Map.get(k) === toM[1]) {
        if (toM[2] === 'srgb-linear') {
          inlineToOut.set(k, `color(from ${toM[1]} var(--gamut--cs-wspl))`);
          hasWspl = true;
        } else {
          inlineToOut.set(k, `color(from ${toM[1]} var(--gamut--cs-wsp))`);
          hasWsp = true;
        }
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
    if (hasWspl) nextMain.push(`--gamut--cs-wspl: ${WIDE_SP_LIN_BASE}`);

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
      if (hasWspl) next.push(`--gamut--cs-wspl: ${wspV}`);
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

  // 6. On default sRGB for wide-target parts, strip identity `--gamut--cs-wout` hops and fuse
  //    `machado + --gamut--cs-win` into 1 clamped hop, keeping the full 3-hop path inside @container P3/Rec2020.
  if (isWide) {
    const p3Cond = 'style(--gamut-target: display-p3)';
    const r20Cond = 'style(--gamut-target: rec2020)';
    const findClose = (str, openIdx) => {
      let depth = 1;
      for (let i = openIdx + 1; i < str.length; i++) {
        if (str[i] === '(') depth++;
        else if (str[i] === ')' && --depth === 0) return i;
      }
      return -1;
    };
    const splitThreeCalcs = (val) => {
      if (!val.startsWith('srgb-linear ')) return null;
      const rest = val.slice('srgb-linear '.length).trim();
      const parts = [];
      let i = 0;
      while (i < rest.length) {
        if (rest.startsWith('calc(', i)) {
          const end = findClose(rest, i + 4);
          if (end < 0) return null;
          parts.push(rest.slice(i + 5, end).trim());
          i = end + 1;
          while (rest[i] === ' ') i++;
        } else return null;
      }
      return parts.length === 3 ? parts : null;
    };
    const hMap = new Map();
    for (const d of mainDecls) {
      const idx = d.indexOf(':');
      const k = d.slice(0, idx).trim();
      if (/^--gamut--cs-h\w+$/.test(k)) hMap.set(k, d.slice(idx + 1).trim());
    }
    const rmCalcs = new Map();
    for (const d of mainDecls) {
      const idx = d.indexOf(':');
      const k = d.slice(0, idx).trim();
      if (!/^--gamut--cs-rm\w+$/.test(k)) continue;
      const expanded = d.slice(idx + 1).trim().replace(/var\((--gamut--cs-h\w+)\)/g, (m, hk) => hMap.get(hk) ?? m);
      const c3 = splitThreeCalcs(expanded);
      if (c3) rmCalcs.set(k, c3);
    }
    const stripWout = (val) => {
      let cur = val, changed = true;
      while (changed) {
        changed = false;
        let pos = 0;
        while ((pos = cur.indexOf('color(from ', pos)) !== -1) {
          const end = findClose(cur, pos + 5);
          if (end < 0) break;
          const inside = cur.slice(pos + 11, end);
          let inner = null;
          if (inside.endsWith(' var(--gamut--cs-wout) / 1')) inner = inside.slice(0, -26);
          else if (inside.endsWith(' var(--gamut--cs-wout)')) inner = inside.slice(0, -22);
          if (inner !== null) {
            cur = cur.slice(0, pos) + inner + cur.slice(end + 1);
            changed = true;
            break;
          }
          pos += 11;
        }
      }
      return cur;
    };
    const clampedAdded = new Map();
    const fuseWin = (val) => {
      let cur = val, changed = true;
      while (changed) {
        changed = false;
        let pos = 0;
        while ((pos = cur.indexOf('color(from color(from ', pos)) !== -1) {
          const outerEnd = findClose(cur, pos + 5);
          const innerEnd = findClose(cur, pos + 16);
          if (outerEnd < 0 || innerEnd < 0) break;
          const outerTail = cur.slice(innerEnd + 1, outerEnd);
          const optAlpha = outerTail === ' var(--gamut--cs-win) / 1' ? ' / 1'
            : outerTail === ' var(--gamut--cs-win)' ? '' : null;
          if (optAlpha !== null) {
            const innerInside = cur.slice(pos + 22, innerEnd);
            const rmM = / var\((--gamut--cs-rm\w+)\)$/.exec(innerInside);
            if (rmM && rmCalcs.has(rmM[1])) {
              const cName = `${rmM[1]}c`;
              if (!clampedAdded.has(cName)) {
                const c3 = rmCalcs.get(rmM[1]);
                clampedAdded.set(cName, `srgb-linear ${c3.map((e) => `clamp(0, ${e}, 1)`).join(' ')}`);
              }
              const src = innerInside.slice(0, innerInside.length - rmM[0].length);
              cur = `${cur.slice(0, pos)}color(from ${src} var(${cName})${optAlpha})${cur.slice(outerEnd + 1)}`;
              changed = true;
              break;
            }
          }
          pos += 11;
        }
      }
      return cur;
    };
    const p3List = (ctrDeclsByCond.get(p3Cond) ?? []).map(applyRename);
    const r20List = (ctrDeclsByCond.get(r20Cond) ?? []).map(applyRename);
    const p3Keys = new Set(p3List.map((d) => d.slice(0, d.indexOf(':')).trim()));
    const r20Keys = new Set(r20List.map((d) => d.slice(0, d.indexOf(':')).trim()));
    // Identify wide-target luminance weight scalars (y0/y1/y2) so sRGB/P3/Rec.2020 get literal weights (0 var()!).
    const yKeys = [];
    const ySpecs = [
      { srgb: '.2126', p3: '.229', r20: '.2627', srgb2: '.4252', p32: '.458', r202: '.5254', srgbA: '1.34141e-8', p3A: '1.44489e-8', r20A: '1.65752e-8' },
      { srgb: '.7152', p3: '.6917', r20: '.678', srgb2: '1.4304', p32: '1.3834', r202: '1.356', srgbA: '4.5126e-8', p3A: '4.36433e-8', r20A: '4.27789e-8' },
      { srgb: '.0722', p3: '.0793', r20: '.0593', srgb2: '.1444', p32: '.1586', r202: '.1186', srgbA: '4.55551e-9', p3A: '5.00349e-9', r20A: '3.74158e-9' },
    ];
    const p3MapCur = new Map(p3List.map((d) => { const i = d.indexOf(':'); return [d.slice(0, i).trim(), d.slice(i + 1).trim()]; }));
    const r20MapCur = new Map(r20List.map((d) => { const i = d.indexOf(':'); return [d.slice(0, i).trim(), d.slice(i + 1).trim()]; }));
    for (const d of mainDecls) {
      const i = d.indexOf(':');
      const k = d.slice(0, i).trim();
      const v = d.slice(i + 1).trim().replace(/^0\./, '.');
      for (let yi = 0; yi < 3; yi++) {
        if (v === ySpecs[yi].srgb && (p3MapCur.get(k) ?? '').replace(/^0\./, '.') === ySpecs[yi].p3 && (r20MapCur.get(k) ?? '').replace(/^0\./, '.') === ySpecs[yi].r20) {
          yKeys[yi] = k;
        }
      }
    }
    const hasY = yKeys[0] && yKeys[1] && yKeys[2];
    const yDotPat = hasY ? `calc(var(${yKeys[0]}) * r + var(${yKeys[1]}) * g + var(${yKeys[2]}) * b)` : null;
    const yDotKey = hasY ? mainDecls.find((d) => d.slice(d.indexOf(':') + 1).trim() === yDotPat)?.slice(0, mainDecls.find((d) => d.slice(d.indexOf(':') + 1).trim() === yDotPat).indexOf(':')).trim() : null;
    const substY = (val, mode) => {
      if (!hasY) return val;
      const w0 = ySpecs[0][mode], w1 = ySpecs[1][mode], w2 = ySpecs[2][mode];
      const d0 = ySpecs[0][`${mode}2`], d1 = ySpecs[1][`${mode}2`], d2 = ySpecs[2][`${mode}2`];
      const a0 = ySpecs[0][`${mode}A`], a1 = ySpecs[1][`${mode}A`], a2 = ySpecs[2][`${mode}A`];
      let r = val;
      if (yDotKey) {
        r = r.replaceAll(`calc(2 * var(${yDotKey}))`, `calc(${d0} * r + ${d1} * g + ${d2} * b)`);
        r = r.replaceAll(`calc(var(${yDotKey}) * 6.30957e-8)`, `calc(${a0} * r + ${a1} * g + ${a2} * b)`);
      }
      r = r.replaceAll(`calc(2 * (var(${yKeys[1]}) * g + var(${yKeys[2]}) * b))`, `calc(${d1} * g + ${d2} * b)`);
      r = r.replaceAll(`var(${yKeys[0]})`, w0).replaceAll(`var(${yKeys[1]})`, w1).replaceAll(`var(${yKeys[2]})`, w2);
      return r;
    };

    const nextMain = [];
    const hoistedWide = [];
    const hoistedSeen = new Map();
    const isHoistPart = partName === 'brand-repair' || partName === 'theme-solve';
    const hoistFuseOps = (val) => {
      let cur = val, changed = true;
      while (changed) {
        changed = false;
        let pos = 0;
        while ((pos = cur.indexOf('color(from ', pos)) !== -1) {
          const end = findClose(cur, pos + 5);
          if (end < 0) break;
          const whole = cur.slice(pos, end + 1);
          const fused = fuseWin(stripWout(whole));
          // Hoist leaf fused-machado or wout-strip color() calls (not giant outer wrappers)
          const innerCount = whole.split('color(from ').length - 1;
          if (fused !== whole && innerCount <= 3 && whole.length <= 260) {
            let hk = hoistedSeen.get(whole);
            if (!hk) {
              hk = `${prefix}fw${hoistedSeen.size}`;
              hoistedSeen.set(whole, hk);
              nextMain.push(`${hk}: ${fused}`);
              hoistedWide.push(`${hk}: ${whole.replace(/var\((--gamut--cs-rm\w+)\)/g, 'var($1, 0)')}`);
            }
            cur = `${cur.slice(0, pos)}var(${hk}, 0)${cur.slice(end + 1)}`;
            changed = true;
            break;
          }
          pos += 11;
        }
      }
      return cur;
    };

    for (const d of mainDecls) {
      const idx = d.indexOf(':');
      const k = d.slice(0, idx).trim();
      const v = d.slice(idx + 1).trim();
      if (hasY && yKeys.includes(k)) continue;
      if (isHoistPart && v.length > 350 && !p3Keys.has(k) && !r20Keys.has(k) && substY(v, 'p3') === v && substY(v, 'r20') === v) {
        const hv = hoistFuseOps(v);
        if (hv !== v && fuseWin(stripWout(hv)) === hv) {
          nextMain.push(`${k}: ${hv}`);
          continue;
        }
      }
      const v2 = substY(fuseWin(stripWout(v)), 'srgb');
      const vP3 = substY(v, 'p3');
      const vR20 = substY(v, 'r20');
      if (v2 !== v || vP3 !== v || vR20 !== v) {
        if (!p3Keys.has(k)) { p3List.push(`${k}: ${vP3}`); p3Keys.add(k); }
        if (!r20Keys.has(k)) { r20List.push(`${k}: ${vR20}`); r20Keys.add(k); }
        nextMain.push(`${k}: ${v2}`);
      } else {
        nextMain.push(d);
      }
    }
    for (const [ck, cv] of clampedAdded) nextMain.push(`${ck}: ${cv}`);

    // Inline `aSlope2` helper (`calc(.4252*r + ...)`) directly into `slope` relMacro (`srgb-linear var(--x) calc(...) none`)
    // so `apca-text` & `wcag-cvd` skip 4 nested `var()` substitutions per element!
    const slopeHelperMap = new Map();
    for (const d of mainDecls) {
      const i = d.indexOf(':');
      const k = d.slice(0, i).trim(), v = d.slice(i + 1).trim();
      if (/^--gamut--cs-h\w+$/.test(k) && v.startsWith('calc(.4252 * r + ')) slopeHelperMap.set(k, v);
    }
    if (slopeHelperMap.size) {
      for (let i = 0; i < mainDecls.length; i++) {
        if (!mainDecls[i].includes(': srgb-linear var(')) continue;
        for (const [hk, hv] of slopeHelperMap) {
          if (mainDecls[i].includes(`srgb-linear var(${hk}) `)) {
            mainDecls[i] = mainDecls[i].replace(`srgb-linear var(${hk}) `, `srgb-linear ${hv} `);
          }
        }
      }
    }

    // Prune unused yDotKey (e.g. WCAG dot unused in APCA-only parts) and unclamped `--gamut--cs-rm*` macros unused in sRGB `nextMain`.
    const mainBodyStr = nextMain.map((d) => d.slice(d.indexOf(':') + 1)).join(';');
    const sharedWide = [...hoistedWide];
    const prunedMain = [];
    const dropYDot = yDotKey && !mainBodyStr.includes(`var(${yDotKey}`);
    for (const d of nextMain) {
      const idx = d.indexOf(':');
      const k = d.slice(0, idx).trim();
      if (dropYDot && k === yDotKey) continue;
      if (clampedAdded.has(`${k}c`) && !mainBodyStr.includes(`var(${k})`)) {
        sharedWide.push(d);
        continue;
      }
      prunedMain.push(d);
    }
    mainDecls = prunedMain;

    // Filter out dropped yKeys/yDotKey from p3List/r20List and lift identical P3 & Rec.2020 decls into shared wide `@container`!
    const cleanWide = (list) => list.filter((d) => {
      const k = d.slice(0, d.indexOf(':')).trim();
      return !(hasY && yKeys.includes(k)) && !(dropYDot && k === yDotKey);
    });
    const p3Clean = cleanWide(p3List);
    const r20Clean = cleanWide(r20List);
    const r20Set = new Set(r20Clean);
    const p3Only = [];
    const liftedWideSet = new Set(sharedWide);
    for (const d of p3Clean) {
      if (r20Set.has(d)) {
        if (!liftedWideSet.has(d)) { sharedWide.push(d); liftedWideSet.add(d); }
      } else {
        p3Only.push(d);
      }
    }
    const r20Only = r20Clean.filter((d) => !liftedWideSet.has(d));
    if (ctrIdxByCond.has(p3Cond)) ctrDeclsByCond.set(p3Cond, p3Only);
    if (ctrIdxByCond.has(r20Cond)) ctrDeclsByCond.set(r20Cond, r20Only);
    if (sharedWide.length) {
      const bothCond = `${p3Cond} or ${r20Cond}`;
      if (ctrIdxByCond.has(bothCond)) {
        ctrDeclsByCond.set(bothCond, [...(ctrDeclsByCond.get(bothCond) ?? []), ...sharedWide]);
      } else {
        ctrIdxByCond.set(bothCond, lines.length);
        lines.push('');
        ctrDeclsByCond.set(bothCond, sharedWide);
      }
    }
  }

  lines[mainIdx] = `${selector} { ${mainDecls.map((d) => `${d};`).join(' ')} }`;
  for (const [cond, idx] of ctrIdxByCond) {
    const decls = isWide ? (ctrDeclsByCond.get(cond) ?? []) : (ctrDeclsByCond.get(cond) ?? []).map(applyRename);
    lines[idx] = decls.length ? `@container ${cond} { ${selector} { ${decls.map((d) => `${d};`).join(' ')} } }` : '';
  }
  return lines.filter(Boolean).join('\n');
}

const MIX3_SRGB_SUPPORTS = '@supports (color: color-mix(in srgb-linear, red, red, red))';
const MIX3_OKLAB_SUPPORTS = '@supports (color: color-mix(in oklab, red, red, red))';

// Collapse nested 2-arg `color-mix()` trees with no explicit percentages into 3- or 4-arg N-item `color-mix()`
// for WebKit 27.2 and Firefox 162 behind `@supports (color: color-mix(...))`.
function collapseMixN(val, { allow4 = false } = {}) {
  const splitArgs = (str) => {
    const out = [];
    let cur = '', d = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === '(') d++;
      else if (ch === ')') d--;
      if (ch === ',' && d === 0) { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const parseMix = (expr) => {
    if (!expr.startsWith('color-mix(') || !expr.endsWith(')')) return null;
    // Verify matching closing paren is the very end
    let d = 0;
    for (let i = 9; i < expr.length; i++) {
      if (expr[i] === '(') d++;
      else if (expr[i] === ')' && --d === 0) {
        if (i !== expr.length - 1) return null;
        break;
      }
    }
    const args = splitArgs(expr.slice(10, -1));
    let space = '', items = args;
    if (args[0]?.startsWith('in ')) { space = args[0]; items = args.slice(1); }
    return { space, items };
  };
  const hasPct = (s) => /%\s*$/.test(s);
  const rewrite = (s) => {
    let out = '', i = 0;
    while (i < s.length) {
      const idx = s.indexOf('color-mix(', i);
      if (idx < 0) { out += s.slice(i); break; }
      out += s.slice(i, idx);
      let d = 0, end = -1;
      for (let j = idx + 9; j < s.length; j++) {
        if (s[j] === '(') d++;
        else if (s[j] === ')' && --d === 0) { end = j; break; }
      }
      if (end < 0) { out += s.slice(idx); break; }
      const raw = s.slice(idx, end + 1);
      const m = parseMix(raw);
      if (!m || m.items.length !== 2 || m.items.some(hasPct)) {
        out += raw.slice(0, 10) + rewrite(raw.slice(10, -1)) + ')';
      } else {
        const a = rewrite(m.items[0]), b = rewrite(m.items[1]);
        const ma = parseMix(a), mb = parseMix(b);
        const prefix = m.space ? `${m.space}, ` : '';
        if (allow4 && ma && mb && ma.space === m.space && mb.space === m.space
          && ma.items.length === 2 && mb.items.length === 2
          && !ma.items.some(hasPct) && !mb.items.some(hasPct)
          && !ma.items.some((x) => x.startsWith('color-mix(')) && !mb.items.some((x) => x.startsWith('color-mix('))) {
          out += `color-mix(${prefix}${ma.items[0]}, ${ma.items[1]}, ${mb.items[0]}, ${mb.items[1]})`;
        } else if (ma && ma.space === m.space && ma.items.length === 2
          && !ma.items.some(hasPct) && !ma.items.some((x) => x.startsWith('color-mix('))
          && !b.startsWith('color-mix(')) {
          out += `color-mix(${prefix}${ma.items[0]}, ${ma.items[1]}, ${b})`;
        } else {
          out += `color-mix(${prefix}${a}, ${b})`;
        }
      }
      i = end + 1;
    }
    return out;
  };
  return rewrite(val);
}

// Parse top-level declarations from the first `.gamut-<part> { ... }` rule of a bank-renamed chunk.
function parsePartMainDecls(outCss, selector) {
  const re = new RegExp(`^${escapeReC(selector)}\\s*\\{\\s*(.+?)\\s*\\}$`, 'm');
  const m = re.exec(outCss);
  if (!m) return null;
  const map = new Map();
  for (const dec of splitTopDeclsC(m[1])) {
    const idx = dec.indexOf(':');
    if (idx > 0) map.set(dec.slice(0, idx).trim(), dec.slice(idx + 1).trim());
  }
  return map;
}

// Exact 1-hop Machado 2009 slope pair [aSlope2, bSlope2] for default severity=1 on srgb-linear [0, 1/scale]^3.
// Since M_o * x never exceeds 1 on [0, 0.5]^3 (scale=2), only negative rows clamp to 0;
// convex rows never clamp and two rows cannot be simultaneously negative.
function machadoDotPair(mat, { scale = 1, flip = false, isTritan = false } = {}) {
  const fmt = (v) => String(+v.toFixed(5)).replace(/^(-?)0\./, '$1.');
  const wDot = (u0, u1, u2) => [0, 1, 2].map((j) =>
    scale * ((u0 ? WCAG_WEIGHTS[0] * mat[0][j] : 0) + (u1 ? WCAG_WEIGHTS[1] * mat[1][j] : 0) + (u2 ? WCAG_WEIGHTS[2] * mat[2][j] : 0)),
  );
  const lin = (ws) => {
    const c0 = flip ? ws[0] + ws[1] + ws[2] : 0;
    const parts = [];
    if (Math.abs(c0) > 1e-6) parts.push(fmt(c0));
    RGB.forEach((ch, j) => {
      const v = flip ? -ws[j] : ws[j];
      if (Math.abs(v) < 1e-6) return;
      parts.push(`${fmt(v)} * ${ch}`);
    });
    return parts.join(' + ').replace(/\+ -/g, '- ');
  };
  const a11 = wDot(1, 1, 1);
  const a01 = wDot(0, 1, 1);
  const a3rd = isTritan ? wDot(1, 0, 1) : wDot(1, 1, 0);
  const b2nd = isTritan ? wDot(0, 0, 1) : wDot(0, 1, 0);
  return {
    a: `max(${lin(a11)}, ${lin(a01)}, ${lin(a3rd)})`,
    b: `max(${lin(a01)}, ${lin(b2nd)})`,
  };
}

// Shared Machado 2009 linear-RGB relative-color formatters for sRGB fast paths.
function fmtMachadoCoeff(v) {
  return String(+v.toFixed(5)).replace(/^(-?)0\./, '$1.');
}
function machadoFullTuple(mat) {
  return `srgb-linear ${mat.map((row) => {
    const terms = row.map((v, j) => {
      const s = fmtMachadoCoeff(v);
      if (s === '0') return '';
      if (s === '1') return RGB[j];
      if (s === '-1') return `-${RGB[j]}`;
      return `${s} * ${RGB[j]}`;
    }).filter(Boolean).join(' + ').replace(/\+ -/g, '- ');
    return `clamp(0, ${terms}, 1)`;
  }).join(' ')}`;
}
function machadoDynTuple(mat, sevExpr) {
  return `srgb-linear ${mat.map((row, i) => {
    const terms = row.map((v, j) => {
      const d = +(v - (i === j ? 1 : 0)).toFixed(5);
      if (Math.abs(d) < 1e-12) return '';
      return `${fmtMachadoCoeff(d)} * ${RGB[j]}`;
    }).filter(Boolean).join(' + ').replace(/\+ -/g, '- ');
    return `clamp(0, ${RGB[i]} + ${sevExpr} * (${terms}), 1)`;
  }).join(' ')}`;
}

// Ultra-lean 1-barrier closed-form normal-vision fast-path for base `.gamut-apca-text:not(.gamut-apca-cvd)` (Chrome 159 + WebKit 27.2):
// uses float32 alpha to pack `(u, pole)` in `[0.10, 0.49] U [0.51, 0.90]` (strictly >= 0.10 -> 0 premult loss!),
// eliminating Barrier 2 (`--gamut--t1`) AND the `rg`/`bl` split (ONLY 1 barrier `--gamut--t0`, independent of `--gamut-fg`!).
function appendApcaFastCss(outCss) {
  const decls = parsePartMainDecls(outCss, '.gamut-apca-text');
  if (!decls) return outCss;
  const t0V = decls.get('--gamut--t0'), t1V = decls.get('--gamut--t1'), outV = decls.get('--gamut-text');
  if ((!t0V && !t1V) || !outV) return outCss;

  const qBar = 'max(10, var(--gamut-lc, 60) + 2.7) / 114';
  const rawCh = (c) => `max(0, ${c} - .2618 * max(0, .022 - ${c}))`;
  const softCh = (c) => `max(.00448, ${c}, .00448 + .741 * ${c}, .00348 + .83 * ${c})`;
  const encFast = 'srgb max(0, 1055 * r - .055) max(0, 1055 * g - .055) max(0, 1055 * b - .055)';
  const yDot = 'calc(1.34141e-8 * r + 4.5126e-8 * g + 4.55551e-9 * b)';
  const fgCl = 'color(from var(--gamut-fg, #eb2d2d) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)';
  const fgY = 'color(from var(--gamut-fg, #eb2d2d) srgb-linear calc(.2126 * clamp(0, r, 1) + .7152 * clamp(0, g, 1) + .0722 * clamp(0, b, 1)) none none / none)';
  const bgCl = 'color(from var(--gamut-bg, #12161e) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)';
  const ybSoft = `color(from color(from ${bgCl} ${encFast} / 1) srgb-linear ${softCh(yDot)} 0 0 / 1)`;
  const ys = `color(from ${ybSoft} srgb-linear pow(max(0, pow(max(0, r), .56) - ${qBar}), 1.7544) min(4, pow(max(0, pow(max(0, r), .65) + ${qBar}), 1.6129)) max(0, sign(.341955 - r)) / 1)`;
  const darkLin = rawCh('r');
  const lightLin = '(.88 * g + .12 * sqrt(max(0, g)))';
  const limE = `calc((1 - b) * ${darkLin} + b * (1 - ${lightLin}))`;
  const lcPos = 'max(0, sign(var(--gamut-lc, 60)))';
  const canKeep = `max(1 - ${lcPos}, (1 - b) * max(0, sign(1 - g)) + b * max(0, sign(r - .00447)))`;
  const keepRaw = `(${lcPos} * (1 + (1 - b) * ${lightLin} + b * (1 - ${darkLin})) - 1)`;
  const keepE = `calc(2 + ${canKeep} * (${keepRaw} - 2))`;
  const t0Fast = `color(from ${ys} srgb-linear ${limE} ${keepE} 0 / calc(.2 + .8 * b))`;

  // Single-barrier float32-alpha pack: alpha = 0.5 + (2*p - 1)*(0.01 + 0.39*u) in [0.10, 0.49] U [0.51, 0.90]
  const m1 = `color-mix(in srgb-linear, ${fgY}, color(from var(--gamut--t0) srgb-linear none r g / alpha))`;
  const pA = 'round(alpha)';
  const dFg = `abs(${pA} - r)`;
  const uExpr = `max(clamp(0, g / max(1e-6, ${dFg}), 1), max(0, sign(${dFg} - (b - 1e-6))))`;
  const uPack = `color(from ${m1} srgb-linear none none none / calc(.5 + (2 * ${pA} - 1) * (.01 + .39 * ${uExpr})))`;
  const uUnpack = '((abs(2 * alpha - 1) - .02) / .78)';
  const mvCh = (c) => `clamp(0, ${pA} + ${uUnpack} * (${c} - ${pA}), 1)`;
  const outFast = `color-mix(in srgb-linear, color(from color-mix(in srgb-linear, ${fgCl}, ${uPack}) srgb-linear ${mvCh('r')} ${mvCh('g')} ${mvCh('b')} / 1) 100%, var(--gamut-bg, #12161e) 0%)`;

  const baseUnregKeys = [...decls.keys()].filter((k) => !/^--gamut--t\d+$/.test(k) && k !== '--gamut-text').sort();
  const resetBaseUnreg = baseUnregKeys.map((k) => `${k}: initial;`).join(' ');

  const cqIdx = outCss.indexOf('@container');
  const baseCssOnly = cqIdx >= 0 ? outCss.slice(0, cqIdx).trimEnd() : outCss;
  const wideText = cqIdx >= 0 ? outCss.slice(cqIdx) : '';
  const wideUsed = new Set();
  const restoreKeys = [];
  const queue = [...(wideText + ' ' + (t0V ?? '') + ' ' + (t1V ?? '') + ' ' + outV).matchAll(/var\((--gamut--[\w-]+)/g)].map((m) => m[1]);
  while (queue.length) {
    const k = queue.pop();
    if (wideUsed.has(k) || /^--gamut--t\d+$/.test(k) || !decls.has(k)) continue;
    wideUsed.add(k);
    const v = decls.get(k);
    if (v !== 'initial') {
      restoreKeys.push(k);
      for (const m of v.matchAll(/var\((--gamut--[\w-]+)/g)) queue.push(m[1]);
    }
  }
  const wideOverridden = new Set();
  for (const m of wideText.matchAll(/(--gamut--[\w-]+)\s*:/g)) wideOverridden.add(m[1]);
  const safeRestoreDecls = [
    ...restoreKeys.sort().map((k) => `${k}: ${decls.get(k)};`),
    `--gamut--t0: ${t0V ?? 'initial'};`,
    ...(t1V ? [`--gamut--t1: ${t1V};`] : []),
    `--gamut-text: ${outV};`,
  ].filter((d) => !wideOverridden.has(d.slice(0, d.indexOf(':')).trim()));

  const wtCond = 'style(--gamut-target: display-p3) or style(--gamut-target: rec2020)';
  const sel = '.gamut-apca-text:where(:not(.gamut-apca-cvd))';
  const ifBlock = `${IF_SUPPORTS} {\n  ${sel} {\n`
    + (resetBaseUnreg ? `    ${resetBaseUnreg}\n` : '')
    + `    --gamut--t0: ${t0Fast};\n`
    + (t1V ? `    --gamut--t1: initial;\n` : '')
    + `    --gamut-text: ${outFast};\n`
    + `  }\n}`;
  const wideRestore = `@container ${wtCond} {\n  ${IF_SUPPORTS} {\n    ${sel} { ${safeRestoreDecls.join(' ')} }\n  }\n}`;
  return wideText ? `${baseCssOnly}\n${ifBlock}\n${wideRestore}\n${wideText}` : `${baseCssOnly}\n${ifBlock}`;
}

// Ultra-lean 6-barrier Log-SIMD + 4-lane `t7` + 2-hop `t4` `if(style())` dispatch for opt-in `.gamut-apca-text.gamut-apca-cvd` (Chrome 159 + WebKit 27.2):
// resets all dead base unregistered vars to `initial` inside `@supports (color: if())` (slashes Blink `cascade applied` by >50%!)
// while restoring wide-gamut hooks in `@container` and keeping self-contained cold `else:` branches for bSlope/canKeep/sev!=1.
function appendApcaCvdFastCss(outCss) {
  const sel = '.gamut-apca-text.gamut-apca-cvd';
  const decls = parsePartMainDecls(outCss, sel);
  if (!decls) return outCss;
  const t0V = decls.get('--gamut--t0'), t1V = decls.get('--gamut--t1');
  const t2V = decls.get('--gamut--t2'), t3V = decls.get('--gamut--t3');
  const t4V = decls.get('--gamut--t4'), t5V = decls.get('--gamut--t5');
  const t6V = decls.get('--gamut--t6'), t7V = decls.get('--gamut--t7');
  const t9V = decls.get('--gamut--t9'), outV = decls.get('--gamut-text');
  if (!t0V || !t1V || !t2V || !t3V || !t4V || !t5V || !t6V || !t7V || !t9V || !outV) return outCss;

  const qBar = 'max(10, var(--gamut-lc, 60) + 2.7) / 114';
  const rawCh = (c) => `max(0, ${c} - .2618 * max(0, .022 - ${c}))`;
  const softCh = (c) => `max(.00448, ${c}, .00448 + .741 * ${c}, .00348 + .83 * ${c})`;
  const limP1Ch = (c) => `calc(1 - .88 * ${c} - .12 * sqrt(max(0, ${c})))`;
  const encFast = 'srgb calc(1055 * r - .055) calc(1055 * g - .055) calc(1055 * b - .055)';
  const yDot = 'calc(1.34141e-8 * r + 4.5126e-8 * g + 4.55551e-9 * b)';
  const yDotHalf = 'calc(.5 + 6.70705e-9 * r + 2.2563e-8 * g + 2.27775e-9 * b)';
  const slope = 'srgb-linear calc(.4252 * r + 1.4304 * g + .1444 * b) calc(1.4304 * g + .1444 * b) none';
  const uCand = 'clamp(0, max(b / max(1e-6, r), (b - .2126) / max(1e-6, g)), 1)';
  const u0Macro = 'clamp(0, b / max(1e-6, r), 1)';
  const uObs = (qE, lE, lane) => `color(from color-mix(in srgb-linear, ${qE}, ${lE}) srgb-linear ${lane === 0 ? `${u0Macro} none none` : lane === 1 ? `none ${uCand} none` : `none none ${uCand}`})`;

  // Exact 1-hop sev=1 Machado dot folding on halfOff (scale=2)
  const mList = [
    [MACHADO.protan, false, '--gamut--cs-m0', '--gamut--cs-m0s'],
    [MACHADO.deutan, false, '--gamut--cs-m1', '--gamut--cs-m1s'],
    [MACHADO.tritan, true, '--gamut--cs-m2', '--gamut--cs-m2s'],
  ];
  const dp2 = mList.map(([mat, isT]) => machadoDotPair(mat, { scale: 2, flip: false, isTritan: isT }));
  const baseQ = mList.map(([, , mDef, mDyn], i) => {
    const orig = [t1V, t2V, t3V][i];
    const dyn = orig.replace(mDef, mDyn).replace(`, 0)`, ')');
    return { dyn, fast: `var(--gamut--ta-q${i + 1}s, color(from var(--gamut--t0) srgb-linear ${dp2[i].a} ${dp2[i].b} none / 1))` };
  });

  // Base rule (Firefox + specialize): exact 1-hop sev=1 Machado dot folding + 3-arg color-mix (zero dead b0/b5/b6/bo wrappers!)
  const t7M3 = collapseMixN(t7V);
  const t6M3 = collapseMixN(t6V);
  const mainRe = new RegExp(`^(${escapeReC(sel)}\\s*\\{\\s*)(.+?)(\\s*\\})$`, 'm');
  const patched = outCss.replace(mainRe, (_m, h, body, tail) => {
    const items = splitTopDeclsC(body).map((d) => {
      const idx = d.indexOf(':');
      return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
    });
    const extras = baseQ.map((q, i) => ({ k: `--gamut--ta-q${i + 1}s`, v: q.dyn }));
    for (const d of items) {
      if (d.k === '--gamut--t1') d.v = baseQ[0].fast;
      else if (d.k === '--gamut--t2') d.v = baseQ[1].fast;
      else if (d.k === '--gamut--t3') d.v = baseQ[2].fast;
    }
    const all = [...extras, ...items].sort((a, b) => a.k.localeCompare(b.k));
    return `${h}${all.map((d) => `${d.k}: ${d.v};`).join(' ')}${tail}`;
  });

  // Collect ALL base unregistered vars on `.gamut-apca-text.gamut-apca-cvd` so `@supports (color: if())` resets every single one to `initial`!
  const baseUnregKeys = [...decls.keys(), ...baseQ.map((_, i) => `--gamut--ta-q${i + 1}s`)]
    .filter((k) => !/^--gamut--t\d+$/.test(k) && k !== '--gamut-text')
    .sort();
  const resetBaseUnreg = baseUnregKeys.map((k) => `${k}: initial;`).join(' ');

  // Wide `@container` restoration: restore any base unregistered var referenced by wide rules + wide t0/t4/t5/t6/t9/--gamut-text
  const wideText = outCss.slice(outCss.indexOf('@container'));
  const wideUsed = new Set();
  const restoreKeys = [];
  const queue = [...(wideText + ' ' + t0V + ' ' + t4V + ' ' + t5V + ' ' + t6V + ' ' + t9V + ' ' + outV).matchAll(/var\((--gamut--[\w-]+)/g)].map((m) => m[1]);
  while (queue.length) {
    const k = queue.pop();
    if (wideUsed.has(k) || /^--gamut--t\d+$/.test(k) || !decls.has(k)) continue;
    wideUsed.add(k);
    const v = decls.get(k);
    if (v !== 'initial') {
      restoreKeys.push(k);
      for (const m of v.matchAll(/var\((--gamut--[\w-]+)/g)) queue.push(m[1]);
    }
  }
  const wideRestoreDecls = [
    ...restoreKeys.sort().map((k) => `${k}: ${decls.get(k)};`),
    `--gamut--t0: ${t0V};`,
    `--gamut--t4: ${t4V};`,
    `--gamut--t5: ${t5V};`,
    `--gamut--t6: ${t6V};`,
    `--gamut--t9: ${t9V};`,
    `--gamut-text: ${outV};`,
  ];
  const wideOverridden = new Set();
  for (const m of wideText.matchAll(/(--gamut--[\w-]+)\s*:/g)) wideOverridden.add(m[1]);
  const safeRestoreDecls = wideRestoreDecls.filter((d) => {
    const k = d.slice(0, d.indexOf(':')).trim();
    return !wideOverridden.has(k);
  });

  // Self-contained 4-lane `t7` (Y0, Y1, Y2 in rgb; softened Y3 in alpha) — inline severity if() ONLY on the 3 Machado matrices (-1.3 KB untaken tokens!)
  const fullMats = [MACHADO.protan, MACHADO.deutan, MACHADO.tritan].map(machadoFullTuple);
  const dynMats = [MACHADO.protan, MACHADO.deutan, MACHADO.tritan].map((m) => machadoDynTuple(m, 'clamp(0, var(--gamut-severity), 1)'));
  const coldMats = [MACHADO.protan, MACHADO.deutan, MACHADO.tritan].map((m) => machadoDynTuple(m, 'clamp(0, var(--gamut-severity, 1), 1)'));
  const buildT7 = (useMix4) => {
    const o0 = `color(from color(from var(--gamut--t9) ${encFast} / 1) srgb-linear ${yDot} none none / 1)`;
    const o1 = `color(from color(from color(from var(--gamut--t9) if(style(--gamut-severity): ${dynMats[0]}; else: ${fullMats[0]}) / 1) ${encFast} / 1) srgb-linear none ${yDot} none / 1)`;
    const o2 = `color(from color(from color(from var(--gamut--t9) if(style(--gamut-severity): ${dynMats[1]}; else: ${fullMats[1]}) / 1) ${encFast} / 1) srgb-linear none none ${yDot} / 1)`;
    const o3 = `color(from color(from color(from var(--gamut--t9) if(style(--gamut-severity): ${dynMats[2]}; else: ${fullMats[2]}) / 1) ${encFast} / 1) srgb-linear none none none / ${yDotHalf})`;
    const mixed = useMix4
      ? `color-mix(in srgb-linear, ${o0}, ${o1}, ${o2}, ${o3})`
      : `color-mix(in srgb-linear, color-mix(in srgb-linear, ${o0}, ${o1}), color-mix(in srgb-linear, ${o2}, ${o3}))`;
    return `color(from ${mixed} srgb-linear ${softCh('r')} ${softCh('g')} ${softCh('b')} / max(.00448, 8 * alpha - 7, 5.928 * alpha - 5.1825, 6.64 * alpha - 5.8065))`;
  };
  const t7Fast2 = buildT7(false);
  const t7Fast4 = buildT7(true);

  const pExpr = 'max(0, sign(1.0461 - r - g))';
  const t4Fast = `color(from color(from var(--gamut--t7) srgb-linear pow(max(0, min(r, g, b, alpha)), .56) pow(max(0, r, g, b, alpha), .65) 0 / 1) srgb-linear ${pExpr} max(1 - max(0, sign(var(--gamut-lc, 60))), max(0, sign(1 - g + ${pExpr} * (r + g - 1) - ${qBar}))) 0 / 1)`;
  const needBExpr = 'color(from var(--gamut--t0) srgb-linear max(0, sign(max(.15229 * r + 1.0526 * g - .20487 * b, .36732 * r + .86065 * g - .22797 * b, 1.25553 * r - .07675 * g - .17878 * b) - .5)) 0 0 / 1)';

  const a0S2 = '.4252 * r + 1.4304 * g + .1444 * b';
  const lnA = `color(from var(--gamut--t0) srgb-linear calc(0 - log(max(1e-6, ${a0S2}))) calc(0 - log(max(1e-6, ${dp2[0].a}))) calc(0 - log(max(1e-6, ${dp2[1].a}))) / 1)`;
  const a3 = `color(from var(--gamut--t0) srgb-linear ${dp2[2].a} none none / 1)`;
  const lnL012P0 = `color(from color(from var(--gamut--t7) srgb-linear pow(max(0, pow(max(0, r), .56) - ${qBar}), 1.7544) pow(max(0, pow(max(0, g), .56) - ${qBar}), 1.7544) pow(max(0, pow(max(0, b), .56) - ${qBar}), 1.7544) / 1) srgb-linear log(max(1e-15, ${rawCh('r')})) log(max(1e-15, ${rawCh('g')})) log(max(1e-15, ${rawCh('b')})) / 1)`;
  const lnL012P1 = `color(from color(from color(from var(--gamut--t7) srgb-linear pow(max(0, r), .65) pow(max(0, g), .65) pow(max(0, b), .65) / calc(.325 + 1e-9 * r)) srgb-linear pow(max(0, r + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) pow(max(0, g + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) pow(max(0, b + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) / 1) srgb-linear log(max(1e-15, ${limP1Ch('r')})) log(max(1e-15, ${limP1Ch('g')})) log(max(1e-15, ${limP1Ch('b')})) / 1)`;
  const l3P0 = `color(from color(from var(--gamut--t7) srgb-linear pow(max(0, pow(max(0, alpha), .56) - ${qBar}), 1.7544) 0 0 / 1) srgb-linear none ${rawCh('r')} none / 1)`;
  const l3P1 = `color(from color(from color(from var(--gamut--t7) srgb-linear pow(max(0, alpha), .65) 0 0 / calc(.325 + 1e-9 * r)) srgb-linear pow(max(0, r + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) 0 0 / 1) srgb-linear none ${limP1Ch('r')} none / 1)`;

  const t0Cold = 'color(from color-mix(in srgb-linear, color(from var(--gamut-fg, #eb2d2d) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none), color(from var(--gamut--t4) srgb-linear none none none / calc(.5 + .5 * r))) srgb-linear calc(abs(2 * alpha - 1 - r) * .5) calc(abs(2 * alpha - 1 - g) * .5) calc(abs(2 * alpha - 1 - b) * .5) / alpha)';
  const qCold = (i) => `color(from color(from var(--gamut--t0) ${coldMats[i]}) ${slope})`;
  const limFin = (c) => `calc(${rawCh(c)} + (2 * alpha - 1) * (1 - (1.88 * ${c} + .12 * sqrt(max(0, ${c})))))`;
  const limPow = (c) => `pow(max(0, pow(max(0, ${c}), max(.56, 2 * alpha)) + sign(alpha - .3) * ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha))`;
  const t5Cold = `color(from color(from color-mix(in srgb-linear, color(from var(--gamut--t7) srgb-linear r g b / none), color(from var(--gamut--t4) srgb-linear none none none / calc(r * .045 + .28))) srgb-linear ${limPow('r')} ${limPow('g')} ${limPow('b')} / calc(sign(alpha - .3) * .25 + .75)) srgb-linear ${limFin('r')} ${limFin('g')} ${limFin('b')} / 1)`;
  const lim1Cold = `color(from color(from color-mix(in srgb-linear, color(from var(--gamut--t7) srgb-linear alpha 0 0 / none), color(from var(--gamut--t4) srgb-linear none none none / calc(r * .045 + .28))) srgb-linear ${limPow('r')} 0 0 / calc(sign(alpha - .3) * .25 + .75)) srgb-linear none none ${limFin('r')} / 1)`;
  const keepBarFromT7 = `color(from color(from color(from color(from var(--gamut--t7) srgb-linear pow(max(0, min(r, g, b, alpha)), .56) pow(max(0, r, g, b, alpha), .65) 0 / 1) srgb-linear max(0, sign(1.0461 - (r + g))) r g / 1) srgb-linear r min(4, pow(max(0, b + r * (g - b) + (1 - 2 * r) * ${qBar}), 1.613 + .1415 * r)) 0 / 1) srgb-linear none none calc(2 + max(1 - max(0, sign(var(--gamut-lc, 60))), (1 - r) * max(0, sign(1 - g)) + r * max(0, sign(g))) * (max(0, sign(var(--gamut-lc, 60))) * (1 + (1 - r) * (.88 * g + .12 * sqrt(max(0, g))) + r * (1 - ${rawCh('g')})) - 3)) / 1)`;
  const q0Cold = `color(from var(--gamut--t0) ${slope} / 1)`;
  const u012Cold = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, ${uObs(q0Cold, 'color(from var(--gamut--t5) srgb-linear none none r / 1)', 0)}, ${uObs('var(--gamut--t1)', 'color(from var(--gamut--t5) srgb-linear none none g / 1)', 1)}), ${uObs('var(--gamut--t2)', 'color(from var(--gamut--t5) srgb-linear none none b / 1)', 2)}) srgb-linear min(r, g, b) none none)`;
  const keepCold = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, color(from color-mix(in srgb-linear, color-mix(in srgb-linear, color(from var(--gamut--t0) srgb-linear calc(${a0S2}) none none / 1), color(from var(--gamut--t1) srgb-linear none r none / 1)), color(from var(--gamut--t2) srgb-linear none none r / 1)) srgb-linear min(r, g, b) none none), color(from var(--gamut--t3) srgb-linear none r none / 1)), ${keepBarFromT7}) srgb-linear none none max(0, sign(min(r, g) - b)))`;
  const t6Cold = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, ${u012Cold}, ${uObs('var(--gamut--t3)', lim1Cold, 1)}), ${keepCold}) srgb-linear none none none / calc(.1 + .25 * max(b, min(r, g))))`;
  const outColdCh = (c) => `clamp(0, abs(round(alpha) - (16 * alpha - 4.8 - 4 * round(alpha)) * ${c}), 1)`;
  const outCold = `color-mix(in srgb-linear, color(from color-mix(in srgb-linear, var(--gamut--t0), var(--gamut--t6)) srgb-linear ${outColdCh('r')} ${outColdCh('g')} ${outColdCh('b')} / 1) 100%, color-mix(in srgb-linear, var(--gamut-bg, #12161e), var(--gamut-fg, #eb2d2d)) 0%)`;

  const wtCond = 'style(--gamut-target: display-p3) or style(--gamut-target: rec2020)';
  const p0 = 'style(--gamut--t4: color(srgb-linear 0 0 0))';
  const p1 = 'style(--gamut--t4: color(srgb-linear 1 0 0))';
  const f0 = 'style(--gamut--ta-p: 0)';
  const f1 = 'style(--gamut--ta-p: 1)';
  const nb0 = 'style(--gamut--t8: color(srgb-linear 0 0 0))';
  const lf0 = 'style(--gamut--ta-f: 0)';
  const lf1 = 'style(--gamut--ta-f: 1)';
  const lf01 = `${lf0} or ${lf1}`;

  const u012Fast = `color(from color-mix(in srgb-linear, if(${lf0}: ${lnL012P0}; else: ${lnL012P1}), ${lnA}) srgb-linear min(1, exp(2 * min(r, g, b))) none none / 1)`;
  const u3Fast = `color(from color-mix(in srgb-linear, ${a3}, if(${lf0}: ${l3P0}; else: ${l3P1})) srgb-linear none clamp(0, g / max(1e-6, r), 1) none / 1)`;
  const uAllFast = `color(from color-mix(in srgb-linear, ${u012Fast}, ${u3Fast}) srgb-linear none none none / min(r, g))`;
  const fastOut = `color-mix(in srgb-linear, color(from color-mix(in srgb-linear, var(--gamut--t0), ${uAllFast}) srgb-linear if(${lf0}: calc((4 * alpha - 1) * r) calc((4 * alpha - 1) * g) calc((4 * alpha - 1) * b); else: calc(1 + (2 - 4 * alpha) * r) calc(1 + (2 - 4 * alpha) * g) calc(1 + (2 - 4 * alpha) * b)) / 1) 100%, var(--gamut-bg, #12161e) 0%)`;

  const mix3Block = `@supports (not (color: if(style(--a: b): red))) and (color: color-mix(in srgb-linear, red, red, red)) {\n  ${sel} { --gamut--t6: ${t6M3}; --gamut--t7: ${t7M3}; }\n}`;
  const ifBlock = `${IF_SUPPORTS} {\n  ${sel} {\n`
    + `    ${resetBaseUnreg}\n`
    + `    --gamut--ta-f: if(${f0} and ${nb0}: 0; ${f1} and ${nb0}: 1);\n`
    + `    --gamut--ta-p: if(${wtCond} or style(--gamut-severity): initial; ${p0}: 0; ${p1}: 1);\n`
    + `    --gamut--t9: color(from var(--gamut-bg, #12161e) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);\n`
    + `    --gamut--t7: ${t7Fast2};\n`
    + `    --gamut--t4: ${t4Fast};\n`
    + `    --gamut--t0: if(${f0}: color(from var(--gamut-fg, #eb2d2d) srgb-linear calc(clamp(0, r, 1) * .5) calc(clamp(0, g, 1) * .5) calc(clamp(0, b, 1) * .5) / .5); ${f1}: color(from var(--gamut-fg, #eb2d2d) srgb-linear calc(.5 - clamp(0, r, 1) * .5) calc(.5 - clamp(0, g, 1) * .5) calc(.5 - clamp(0, b, 1) * .5) / 1); else: ${t0Cold});\n`
    + `    --gamut--t8: if(${f0} or ${f1}: ${needBExpr}; else: initial);\n`
    + `    --gamut--t1: if(${lf01}: initial; else: ${qCold(0)});\n`
    + `    --gamut--t2: if(${lf01}: initial; else: ${qCold(1)});\n`
    + `    --gamut--t3: if(${lf01}: initial; else: ${qCold(2)});\n`
    + `    --gamut--t5: if(${lf01}: initial; else: ${t5Cold});\n`
    + `    --gamut--t6: if(${lf01}: initial; else: ${t6Cold});\n`
    + `    --gamut-text: if(${lf01}: ${fastOut}; else: ${outCold});\n`
    + `  }\n}`;
  const ifMix4Block = `${IF_SUPPORTS} and (color: color-mix(in srgb-linear, red, red, red)) {\n  ${sel} { --gamut--t7: ${t7Fast4}; }\n}`;
  const wideRestore = `@container ${wtCond} {\n  ${IF_SUPPORTS} {\n    ${sel} { ${safeRestoreDecls.join(' ')} }\n  }\n}`;
  return `${patched}\n${mix3Block}\n${ifBlock}\n${ifMix4Block}\n${wideRestore}`;
}

// Lazy `if(style())` pole / canKeep dispatch for `.gamut-wcag-cvd` (Chrome 159 + WebKit 27.2)
// with pinned t1..t3/t6, hoisted cold `else:` branches, alpha-in-`t6` unflip, and 3-arg color-mix() on `t8` + `u012`.
function appendWcagFastCss(outCss) {
  const decls = parsePartMainDecls(outCss, '.gamut-wcag-cvd');
  if (!decls) return outCss;
  const t0V = decls.get('--gamut--t0'), t5V = decls.get('--gamut--t5');
  const t6V = decls.get('--gamut--t6'), t8V = decls.get('--gamut--t8');
  const outV = decls.get('--gamut-text');
  if (!t0V || !t5V || !t6V || !t8V || !outV) return outCss;

  const uCandM = /srgb-linear none (var\(--gamut--cs-h\w+\)) none/.exec(t6V);
  if (!uCandM) return outCss;
  const uCandMacro = uCandM[1];
  const u0Macro = 'clamp(0, b / max(1e-6, r), 1)';
  const rat = 'var(--gamut--tw-r, 4.5)';
  const repRat = (s) => s.replaceAll('max(1, var(--gamut-ratio, 4.5))', rat);

  const t8M3 = collapseMixN(t8V);
  const uObs = (qExpr, limExpr, lane) => {
    const uE = lane === 0 ? u0Macro : uCandMacro;
    const ch = lane === 0 ? `${uE} none none` : lane === 1 ? `none ${uE} none` : `none none ${uE}`;
    return `color(from color-mix(in srgb-linear, ${qExpr}, ${limExpr}) srgb-linear ${ch})`;
  };
  const u0 = uObs('var(--gamut--ct-q0)', 'color(from var(--gamut--t5) srgb-linear none none r / 1)', 0);
  const u1 = uObs('var(--gamut--t1)', 'color(from var(--gamut--t5) srgb-linear none none g / 1)', 1);
  const u2 = uObs('var(--gamut--t2)', 'color(from var(--gamut--t5) srgb-linear none none b / 1)', 2);
  const u012Base = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, ${u0}, ${u1}), ${u2}) srgb-linear min(r, g, b) none none)`;
  const u012M3 = `color(from color-mix(in srgb-linear, ${u0}, ${u1}, ${u2}) srgb-linear min(r, g, b) none none)`;

  const t6Rewritten = repRat(t6V.includes(u012Base) ? t6V.replace(u012Base, 'var(--gamut--ct-u012, 0)') : t6V);
  const mainRe = /^(\.gamut-wcag-cvd\s*\{\s*)(.+?)(\s*\})$/m;
  const patched = repRat(outCss).replace(mainRe, (_m, h, body, tail) => {
    const items = splitTopDeclsC(body).map((d) => {
      const idx = d.indexOf(':');
      return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
    });
    const extras = [
      { k: '--gamut--ct-u012', v: u012Base },
      { k: '--gamut--tw-r', v: 'max(1, var(--gamut-ratio, 4.5))' },
      { k: '--gamut--tw-b0', v: repRat(t0V) },
      { k: '--gamut--tw-b5', v: repRat(t5V) },
      { k: '--gamut--tw-b6', v: t6Rewritten },
      { k: '--gamut--tw-bo', v: repRat(outV) },
    ];
    for (const d of items) {
      if (d.k === '--gamut--t0') d.v = 'var(--gamut--tw-b0, 0)';
      else if (d.k === '--gamut--t5') d.v = 'var(--gamut--tw-b5, 0)';
      else if (d.k === '--gamut--t6') d.v = 'var(--gamut--tw-b6, 0)';
      else if (d.k === '--gamut-text') d.v = 'var(--gamut--tw-bo, 0)';
    }
    const all = [...extras, ...items].sort((a, b) => a.k.localeCompare(b.k));
    return `${h}${all.map((d) => `${d.k}: ${d.v};`).join(' ')}${tail}`;
  });

  const lim0P0 = `color(from var(--gamut--t8) srgb-linear calc((r + .05) / ${rat} - .05) calc((g + .05) / ${rat} - .05) calc((b + .05) / ${rat} - .05) / 1)`;
  const lim0P1 = `color(from var(--gamut--t8) srgb-linear calc(1.05 - (r + .05) * ${rat}) calc(1.05 - (g + .05) * ${rat}) calc(1.05 - (b + .05) * ${rat}) / 1)`;
  const lim1P0 = `color(from var(--gamut--t9) srgb-linear none none calc((r + .05) / ${rat} - .05) / 1)`;
  const lim1P1 = `color(from var(--gamut--t9) srgb-linear none none calc(1.05 - (r + .05) * ${rat}) / 1)`;
  const uP0 = `color(from color-mix(in srgb-linear, var(--gamut--ct-u012, 0), ${uObs('var(--gamut--t3)', lim1P0, 1)}) srgb-linear none none none / min(r, g))`;
  const uP1 = `color(from color-mix(in srgb-linear, var(--gamut--ct-u012, 0), ${uObs('var(--gamut--t3)', lim1P1, 1)}) srgb-linear none none none / min(r, g))`;

  const unflipMix = 'color-mix(in srgb-linear, var(--gamut--ct-fg), var(--gamut--t6))';
  const unflipP0 = `color(from ${unflipMix} srgb-linear calc(alpha * r) calc(alpha * g) calc(alpha * b) / 1)`;
  const unflipP1 = `color(from ${unflipMix} srgb-linear calc(1 - alpha + alpha * r) calc(1 - alpha + alpha * g) calc(1 - alpha + alpha * b) / 1)`;

  const p0 = 'style(--gamut--t4: color(srgb-linear 0 0 0))';
  const p1 = 'style(--gamut--t4: color(srgb-linear 1 0 0))';
  const wtCond = 'style(--gamut-target: display-p3) or style(--gamut-target: rec2020)';
  const f0 = 'style(--gamut--tw-p: 0)';
  const f1 = 'style(--gamut--tw-p: 1)';
  const mix3Block = `${MIX3_SRGB_SUPPORTS} {\n  .gamut-wcag-cvd { --gamut--ct-u012: ${u012M3}; --gamut--t8: ${t8M3}; }\n}`;
  const ifBlock = `${IF_SUPPORTS} {\n  .gamut-wcag-cvd {\n`
    + `    --gamut--t0: if(${f0}: color(from var(--gamut--ct-fg) srgb-linear calc(r * .5) calc(g * .5) calc(b * .5) / 1); ${f1}: color(from var(--gamut--ct-fg) srgb-linear calc(.5 - r * .5) calc(.5 - g * .5) calc(.5 - b * .5) / 1); else: var(--gamut--tw-b0, 0));\n`
    + `    --gamut--t5: if(${f0}: ${lim0P0}; ${f1}: ${lim0P1}; else: var(--gamut--tw-b5, 0));\n`
    + `    --gamut--t6: if(${f0}: ${uP0}; ${f1}: ${uP1}; else: var(--gamut--tw-b6, 0));\n`
    + `    --gamut--tw-p: if(${wtCond}: initial; ${p0}: 0; ${p1}: 1);\n`
    + `    --gamut-text: if(${f0}: ${unflipP0}; ${f1}: ${unflipP1}; else: var(--gamut--tw-bo, 0));\n`
    + `  }\n}`;
  return `${patched}\n${mix3Block}\n${ifBlock}`;
}

function appendDaltonizeFastCss(outCss) {
  return outCss;
}

function appendCrispFastCss(outCss) {
  return outCss;
}

// Single-`if()` sRGB / display-p3 linear-toe fast-path for `.gamut-contrast-score` (Chrome 159 + WebKit 27.2):
// skips probeCol, tp, 2 color-mix(), and 6 pow() calls via 2 lean `apLum` overrides (0 full rbT duplication -> -1.1 KB raw!).
function appendContrastScoreFastCss(outCss) {
  const decls = parsePartMainDecls(outCss, '.gamut-contrast-score');
  const rbV = decls?.get('--gamut--rb-t');
  if (!rbV) return outCss;
  // Find the two apLum(fgCl) and apLum(bgCl) expressions inside rbV (`color(from color-mix(in var(--gamut--gma-tgt, srgb), ...) var(--gamut--gma-tgt, srgb) max(0, ...) / 1)`)
  const findClose = (str, openIdx) => {
    let d = 1;
    for (let i = openIdx + 1; i < str.length; i++) {
      if (str[i] === '(') d++;
      else if (str[i] === ')' && --d === 0) return i;
    }
    return -1;
  };
  const tgt = 'var(--gamut--gma-tgt, srgb)';
  const matches = [];
  let pos = 0;
  while ((pos = rbV.indexOf(`color(from color-mix(in ${tgt}, `, pos)) !== -1) {
    const end = findClose(rbV, pos + 5);
    if (end < 0) break;
    matches.push(rbV.slice(pos, end + 1));
    pos = end + 1;
  }
  if (matches.length !== 2) return outCss;
  const fgClRef = /color\(from var\(--gamut-fg, black\)[^)]+\)|var\(--gamut--ts-h\d+\)/.exec(matches[0])?.[0];
  const bgClRef = /color\(from var\(--gamut-bg, white\)[^)]+\)|var\(--gamut--ts-h\d+\)/.exec(matches[1])?.[0];
  if (!fgClRef || !bgClRef) return outCss;
  const apFast = (cl) => `color(from ${cl} ${tgt} max(0, 10.55 * r - .055) max(0, 10.55 * g - .055) max(0, 10.55 * b - .055) / 1)`;
  const newRbV = rbV.replace(matches[0], 'var(--gamut--ts-af, 0)').replace(matches[1], 'var(--gamut--ts-ab, 0)');
  const patched = outCss.replace(/^(\.gamut-contrast-score\s*\{\s*)(.+?)(\s*\})$/m, (_m, h, body, tail) => {
    const items = splitTopDeclsC(body).map((d) => {
      const idx = d.indexOf(':');
      return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
    });
    for (const d of items) if (d.k === '--gamut--rb-t') d.v = newRbV;
    items.push(
      { k: '--gamut--ts-afs', v: matches[0] },
      { k: '--gamut--ts-abs', v: matches[1] },
      { k: '--gamut--ts-af', v: 'var(--gamut--ts-afs, 0)' },
      { k: '--gamut--ts-ab', v: 'var(--gamut--ts-abs, 0)' },
    );
    items.sort((a, b) => a.k.localeCompare(b.k));
    return `${h}${items.map((d) => `${d.k}: ${d.v};`).join(' ')}${tail}`;
  });
  const fastCond = '(not style(--gamut--gma-tgt)) or style(--gamut--gma-tgt: srgb) or style(--gamut--gma-tgt: display-p3)';
  const ifBlock = `\n${IF_SUPPORTS} {\n  .gamut-contrast-score {\n`
    + `    --gamut--ts-af: if(${fastCond}: ${apFast(fgClRef)}; else: var(--gamut--ts-afs, 0));\n`
    + `    --gamut--ts-ab: if(${fastCond}: ${apFast(bgClRef)}; else: var(--gamut--ts-abs, 0));\n`
    + `  }\n}`;
  return `${patched}${ifBlock}`;
}

// 3-arg `color-mix()` for Firefox 162 on `.gamut-cvd-sim` (Chrome/WebKit keep singleDag if() dispatch).
function appendCvdSimFastCss(outCss) {
  return outCss;
}

// Pure-sRGB + `if()` fast-path speedups for `.gamut-palette-solve` (v0.6.0):
//   1. Base CSS (Firefox 162 + real Safari 27.2 + .palette-audit / .palette-lock):
//      - Alpha-direct `--gamut--t0` (Firefox keeps float32 `r` in `@supports (-moz-orient: inline)`).
//      - `alpha(from ... / 1)` on `aOpaque` and `out-1..3` (0 sRGB conversions, 0 clamp hops).
//      - 3-arg & 4-arg `color-mix(in srgb, ...)` on `t7..t12` behind `@supports (not (color: if(...))) and (color: color-mix(...))`.
//      - Macro hoisting in `.gamut-palette-lock` and `.gamut-palette-audit`.
//   2. `if()` fast-path (Chrome 159 + WebKit 27.2) on `.gamut-palette-solve:not(.gamut-palette-audit):not(.gamut-palette-lock)`:
//      - Resets all dead base unregistered `--gamut--tp-*` / `--gamut--k*` macros to `initial`.
//      - Uses free Bank `t` slot `--gamut--t8` for 1-hop bg polarity (`0` light / `1` dark) -> `--gamut--tp-p`.
//      - 2-hop light-bg APCA projection (`pow(keep, .41667)` fused into sRGB), 0 `round()`, 0 `abs()`, `alpha = 1`.
//      - Literal sRGB anchors + single-eval `if()` `--gamut--tp-vs` (literal `.7`/`.61` when sep/severity unset, 0 IACVT!).
//      - Bare `var(--gamut--t1..6)` on outputs (0 `aOpaque`), plus WebKit 3-arg/4-arg `color-mix(in srgb, ...)`.
function appendPaletteFastCss(outCss) {
  let css = outCss;
  const fmtS = (v) => String(+v.toFixed(3)).replace(/^(-?)0\./, '$1.');
  const fmtTrip = (arr) => arr.map(fmtS).join(' ');
  const invTrip = (arr) => arr.map((v) => fmtS(1 - v)).join(' ');

  // 0. Base rule: alpha-direct `--gamut--t0`, `alpha(from ... / 1)`, move dead lock/audit violPair macro out of base
  const mainRe = /^(\.gamut-palette-solve\s*\{\s*)(.+?)(\s*\})$/m;
  const mm = mainRe.exec(css);
  const mozDecls = [];
  const baseUnregKeys = new Set();
  if (mm) {
    const decls = splitTopDeclsC(mm[2]).map((d) => {
      const idx = d.indexOf(':');
      return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
    });
    const bgAlphaExpr = 'color(from var(--gamut--t0) srgb-linear none none none / r)';
    const t0D = decls.find((d) => d.k === '--gamut--t0');
    if (t0D) {
      const mT0 = /^(.+ srgb-linear )(.+)( 0 0 \/ calc\([^)]+\)\))$/.exec(t0D.v);
      if (mT0) {
        mozDecls.push(`--gamut--t0: ${t0D.v};`);
        t0D.v = `${mT0[1]}none none none / ${mT0[2]})`;
        const aliasD = decls.find((d) => d.v === bgAlphaExpr);
        if (aliasD) {
          mozDecls.push(`${aliasD.k}: ${bgAlphaExpr};`);
          aliasD.v = 'var(--gamut--t0)';
        } else {
          mozDecls.push(`--gamut--tp-bga: ${bgAlphaExpr};`);
          for (const d of decls) {
            if (d.v.includes(bgAlphaExpr)) d.v = d.v.replaceAll(bgAlphaExpr, 'var(--gamut--tp-bga)');
          }
          decls.push({ k: '--gamut--tp-bga', v: 'var(--gamut--t0)' });
        }
      }
    }
    // Rewrite `color(from var(--gamut--tX) srgb r g b / 1)` -> `alpha(from var(--gamut--tX) / 1)`
    // and outer `color(from color-mix(...) srgb r g b / 1)` -> `alpha(from color-mix(...) / 1)` on out-1..3
    for (const d of decls) {
      if (!/^--gamut-out-[1-6]$/.test(d.k)) continue;
      d.v = d.v.replace(/color\(from (var\(--gamut--t[1-6]\)) srgb r g b \/ 1\)/g, 'alpha(from $1 / 1)');
      if (/^--gamut-out-[1-3]$/.test(d.k) && d.v.startsWith('color(from ') && d.v.endsWith(' srgb r g b / 1)')) {
        d.v = `alpha(from ${d.v.slice(11, -16)} / 1)`;
      }
    }
    // Move dead `violPair` macro (`... 0 0`) out of base `.gamut-palette-solve` into lock + cvd.audit
    const deadMacros = [];
    for (const d of [...decls]) {
      const isDeadViol = d.k.startsWith('--gamut--tp-rm') && d.v.endsWith(' 0 0') && (d.v.includes('--gamut--tp-metric') || d.v.includes('--gamut--tp-severity-metric'));
      if (!isDeadViol) continue;
      const rest = decls.filter((x) => x !== d);
      if (!rest.some((x) => x.v.includes(`var(${d.k}`))) {
        decls.splice(decls.indexOf(d), 1);
        deadMacros.push(`${d.k}: ${d.v};`);
      }
    }
    if (deadMacros.length) {
      css += `\n.gamut-palette-solve.gamut-palette-lock, .gamut-palette-solve.gamut-palette-cvd.gamut-palette-audit { ${deadMacros.join(' ')} }`;
    }
    // 3-arg / 4-arg `color-mix(in srgb, ...)` on `t7, t9..t12` for non-if() engines (Firefox + real Safari)
    const mix3Decls = [];
    for (const d of decls) {
      if (!/^--gamut--t\d+$/.test(d.k) && !/^--gamut-out-[1-6]$/.test(d.k)) baseUnregKeys.add(d.k);
      if (/^--gamut--t(?:7|9|10|11)$/.test(d.k)) {
        const c3 = collapseMixN(d.v, { allow4: false });
        if (c3 !== d.v) mix3Decls.push(`${d.k}: ${c3};`);
      } else if (d.k === '--gamut--t12') {
        const c4 = collapseMixN(d.v, { allow4: true });
        if (c4 !== d.v) mix3Decls.push(`${d.k}: ${c4};`);
      }
    }
    decls.sort((a, b) => a.k.localeCompare(b.k));
    css = css.replace(mainRe, `${mm[1]}${decls.map((d) => `${d.k}: ${d.v};`).join(' ')}${mm[3]}`);
    if (mix3Decls.length) {
      mix3Decls.sort();
      css += `\n@supports (not (color: if(style(--a: b): red))) and (color: color-mix(in srgb, red, red, red)) {\n  .gamut-palette-solve { ${mix3Decls.join(' ')} }\n}`;
    }
    if (mozDecls.length) {
      mozDecls.sort();
      css += `\n@supports (-moz-orient: inline) {\n  .gamut-palette-solve { ${mozDecls.join(' ')} }\n}`;
    }
  }

  // 2. Hoist repeated inv(t1) inside `.gamut-palette-solve.gamut-palette-lock`
  const lockRe = /^(\.gamut-palette-solve\.gamut-palette-lock\s*\{\s*)(.+?)(\s*\})$/m;
  const lm = lockRe.exec(css);
  if (lm) {
    const decls = splitTopDeclsC(lm[2]).map((d) => {
      const idx = d.indexOf(':');
      return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
    });
    const inv1Pat = /color\(from var\(--gamut--t1\) var\(--gamut--tp-rm\d+\)\)/;
    const im = decls.map((d) => inv1Pat.exec(d.v)).find(Boolean);
    if (im && lm[2].split(im[0]).length > 3) {
      for (const d of decls) d.v = d.v.replaceAll(im[0], 'var(--gamut--tp-i1, 0)');
      decls.push({ k: '--gamut--tp-i1', v: im[0] });
    }
    decls.sort((a, b) => a.k.localeCompare(b.k));
    css = css.replace(lockRe, `${lm[1]}${decls.map((d) => `${d.k}: ${d.v};`).join(' ')}${lm[3]}`);
  }

  // 3. Hoist repeated `2 * hypot(l - .5, a, b)` in normal-vision `.gamut-palette-solve.gamut-palette-audit`
  //    AND hoist repeated inv in cvd.audit `auditSumDecls` + IACVT sev=1 & macros in `adCvdCls` (~4.5 KB raw saved!)
  const auditNormRe = /^(\.gamut-palette-solve\.gamut-palette-audit\s*\{\s*)([\s\S]+?)(\s*\})$/gm;
  css = css.replace(auditNormRe, (whole, head, body, tail) => {
    const decls = splitTopDeclsC(body).map((d) => {
      const idx = d.indexOf(':');
      return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
    });
    const dLit = decls.some((d) => d.v.includes('calc(2 * hypot(l - .5, a, b))'))
      ? 'calc(2 * hypot(l - .5, a, b))'
      : decls.some((d) => d.v.includes('calc(2 * hypot(l - 0.5, a, b))'))
        ? 'calc(2 * hypot(l - 0.5, a, b))'
        : null;
    if (dLit && decls.some((d) => d.v.split(dLit).length > 3)) {
      for (const d of decls) d.v = d.v.replaceAll(dLit, 'var(--gamut--tqn-dt, 0)');
      decls.push({ k: '--gamut--tqn-dt', v: dLit });
    }
    decls.sort((a, b) => a.k.localeCompare(b.k));
    return `${head}${decls.map((d) => `${d.k}: ${d.v};`).join(' ')}${tail}`;
  });

  const auditCvdRe = /^(\.gamut-palette-solve\.gamut-palette-cvd\.gamut-palette-audit\s*\{\s*)([\s\S]+?)(\s*\})$/gm;
  css = css.replace(auditCvdRe, (whole, head, body, tail) => {
    const decls = splitTopDeclsC(body).map((d) => {
      const idx = d.indexOf(':');
      return { k: d.slice(0, idx).trim(), v: d.slice(idx + 1).trim() };
    });
    if (!body.includes('var(--gamut-out-1')) {
      for (const ti of [1, 2, 3, 5, 6]) {
        const invPat = new RegExp(`color\\(from var\\(--gamut--t${ti}\\) var\\(--gamut--tp-rm\\d+\\)\\)`);
        const im = decls.map((d) => invPat.exec(d.v)).find(Boolean);
        if (im && body.split(im[0]).length > 3) {
          for (const d of decls) d.v = d.v.replaceAll(im[0], `var(--gamut--tp-ai${ti}, 0)`);
          decls.push({ k: `--gamut--tp-ai${ti}`, v: im[0] });
        }
      }
      decls.sort((a, b) => a.k.localeCompare(b.k));
      return `${head}${decls.map((d) => `${d.k}: ${d.v};`).join(' ')}${tail}`;
    }

    // Second `.gamut-palette-cvd.gamut-palette-audit` rule: `adCvdCls` (SWAR + tritan audit)
    const fmtC = (v) => String(+v.toFixed(5)).replace(/^(-?)0\./, '$1.');
    const matFull = (mat) => `srgb-linear ${mat.map((row) => {
      const terms = row.map((v, j) => {
        const s = fmtC(v);
        if (s === '0') return '';
        if (s === '1') return RGB[j];
        if (s === '-1') return `-${RGB[j]}`;
        return `${s} * ${RGB[j]}`;
      }).filter(Boolean).join(' + ').replace(/\+ -/g, '- ');
      return `clamp(0, ${terms}, 1)`;
    }).join(' ')}`;
    const machadoByD00 = Object.values(MACHADO).map((m) => [fmtC(m[0][0] - 1), matFull(m)]);
    const sevDecl = decls.find((d) => d.v === 'clamp(0, var(--gamut-severity, 1), 1)');
    const sevExtras = [];
    for (const d of decls) {
      const isVarSev = sevDecl && d.v.startsWith('srgb-linear clamp(0, r + var(') && d.v.includes(`var(${sevDecl.k}`);
      const isLitSev = d.v.startsWith('srgb-linear clamp(0, r + clamp(0, var(--gamut-severity, 1), 1)');
      if (!isVarSev && !isLitSev) continue;
      const hitIdx = machadoByD00.findIndex(([d00]) => d.v.includes(`(${d00} * r`));
      if (hitIdx < 0) continue;
      const dynK = `${d.k}s`;
      let dynV = d.v.replaceAll('clamp(0, var(--gamut-severity, 1), 1)', 'var(--gamut--tq-seva)');
      if (sevDecl) dynV = dynV.replaceAll(`var(${sevDecl.k}, 0)`, 'var(--gamut--tq-seva)').replaceAll(`var(${sevDecl.k})`, 'var(--gamut--tq-seva)');
      sevExtras.push({ k: dynK, v: dynV });
      d.v = `var(${dynK}, ${machadoByD00[hitIdx][1]})`;
    }
    if (sevExtras.length) {
      decls.push({ k: '--gamut--tq-seva', v: 'clamp(0, var(--gamut-severity), 1)' }, ...sevExtras);
    }
    const keepMacro = new Set();
    const joined = decls.map((d) => d.v).join(';');
    for (const d of decls) {
      if (!/^--gamut--tq-(?:rm|u)\d+$/.test(d.k)) continue;
      const uses = joined.split(`var(${d.k})`).length - 1;
      if (uses >= 2 && d.v.length >= 25) keepMacro.add(d.k);
    }
    if (keepMacro.size) {
      for (const d of decls) {
        d.v = d.v.replace(/var\((--gamut--tq-(?:rm|u)\d+)\)/g, (m0, k) => (keepMacro.has(k) ? `var(${k}, 0)` : m0));
      }
    }
    const dTrLit = decls.some((d) => d.v.includes('calc(2 * hypot(l - .5, a, b))'))
      ? 'calc(2 * hypot(l - .5, a, b))'
      : decls.some((d) => d.v.includes('calc(2 * hypot(l - 0.5, a, b))'))
        ? 'calc(2 * hypot(l - 0.5, a, b))'
        : null;
    if (dTrLit && decls.some((d) => d.v.split(dTrLit).length > 3)) {
      for (const d of decls) d.v = d.v.replaceAll(dTrLit, 'var(--gamut--tq-dt, 0)');
      decls.push({ k: '--gamut--tq-dt', v: dTrLit });
    }
    const auditD = decls.find((d) => d.k === '--gamut-palette-audit');
    if (auditD) {
      const pdRefM = / (var\(--gamut--tq-u\d+, 0\)) none none(?:\s*\/\s*1)?\)/.exec(auditD.v);
      const dtRefM = / (var\(--gamut--tq-(?:dt|u\d+), 0\)) none none(?:\s*\/\s*1)?\)/.exec(auditD.v.slice(auditD.v.indexOf('var(--gamut--tq-u') + 50));
      if (pdRefM) {
        const pdRef = pdRefM[1];
        const hasSlash1 = auditD.v.includes(`${pdRef} none none / 1)`);
        const sfx = hasSlash1 ? ' / 1' : '';
        const slots = [
          ['--gamut--tq-p0', `${pdRef} none none${sfx}`],
          ['--gamut--tq-p1', `none ${pdRef} none${sfx}`],
          ['--gamut--tq-p2', `none none ${pdRef}${sfx}`],
        ];
        const trRef = decls.some((d) => d.k === '--gamut--tq-dt')
          ? 'var(--gamut--tq-dt, 0)'
          : (dtRefM && dtRefM[1] !== pdRef ? dtRefM[1] : null);
        if (trRef) {
          const trSfx = auditD.v.includes(`${trRef} none none / 1)`) ? ' / 1' : '';
          slots.push(
            ['--gamut--tq-t0', `${trRef} none none${trSfx}`],
            ['--gamut--tq-t1', `none ${trRef} none${trSfx}`],
            ['--gamut--tq-t2', `none none ${trRef}${trSfx}`],
          );
        }
        for (const [sk, sv] of slots) {
          if (auditD.v.split(sv).length >= 5) {
            auditD.v = auditD.v.replaceAll(sv, `var(${sk}, 0)`);
            decls.push({ k: sk, v: sv });
          }
        }
      }
    }
    const allV = decls.map((d) => d.v).join(';');
    const finalDecls = decls.filter((d) => !(sevDecl && d.k === sevDecl.k && !allV.includes(`var(${sevDecl.k}`)));
    finalDecls.sort((a, b) => a.k.localeCompare(b.k));
    return `${head}${finalDecls.map((d) => `${d.k}: ${d.v};`).join(' ')}${tail}`;
  });

  // 4. `if(style())` fast-path (Chrome 159 + WebKit 27.2) on `.gamut-palette-solve:not(.gamut-palette-audit):not(.gamut-palette-lock)`
  //    with exact sRGB-linear APCA projection (0 pow() per slot, 0.000/255 parity with base rule)
  //    and opt-in `.gamut-palette-cvd` metric override!
  const p1 = 'style(--gamut--tp-p: 1)';
  const p0 = 'style(--gamut--tp-p: 0)';
  const resetDead = [...baseUnregKeys].sort().map((k) => `${k}: initial;`).join(' ');
  const yBgCl = '(.2126 * clamp(0, r, 1) + .7152 * clamp(0, g, 1) + .0722 * clamp(0, b, 1))';
  const t8Fast = `color(from var(--gamut-bg, #ffffff) srgb-linear max(0, sign(.342 - ${yBgCl})) 0 0 / 1)`;
  const t0Custom = `if(${p1}: color(from var(--gamut-bg, #ffffff) srgb-linear none none none / calc(1 - max(0, sign(var(--gamut-lc))) * min(1, pow(max(0, pow(max(.005, ${yBgCl}), .65) + max(.1, var(--gamut-lc) / 114 + .032) + .01), 1.613)))); else: color(from var(--gamut-bg, #ffffff) srgb-linear none none none / calc(1 + max(0, sign(var(--gamut-lc))) * (min(1, pow(max(0, pow(max(.005, ${yBgCl}), .56) - max(.1, var(--gamut-lc) / 114 + .032)), 1.754)) - 1))))`;
  const t0Fast = `if(style(--gamut-lc: 0): color(srgb-linear none none none / 1); style(--gamut-lc): ${t0Custom}; ${p1}: color(from var(--gamut-bg, #ffffff) srgb-linear none none none / calc(1 - min(1, pow(max(0, pow(max(.005, ${yBgCl}), .65) + .568316), 1.613)))); else: color(from var(--gamut-bg, #ffffff) srgb-linear none none none / min(1, pow(max(0, pow(max(.005, ${yBgCl}), .56) - .558316), 1.754))))`;

  const yDotLin = '(.2126 * r + .7152 * g + .0722 * b)';
  const keepL = `clamp(.01, (2 * alpha - 1) / max(1e-5, ${yDotLin}), 1)`;
  const keepD = `clamp(.01, (2 * alpha - 1) / max(1e-5, 1 - ${yDotLin}), 1)`;
  const srgbFast = (inv) => (inv ? 'srgb calc(1 - r) calc(1 - g) calc(1 - b) / 1' : 'srgb r g b / 1');
  const appL = 'srgb-linear clamp(0, alpha * r, 1) clamp(0, alpha * g, 1) clamp(0, alpha * b, 1) / 1';
  const appD = 'srgb-linear clamp(0, 1 - alpha + alpha * r, 1) clamp(0, 1 - alpha + alpha * g, 1) clamp(0, 1 - alpha + alpha * b, 1) / 1';

  const slotSrc = (i, dark) => {
    if (i === 0) return 'var(--gamut-c1, #2563eb)';
    const anc = fmtTrip((dark ? PALETTE_ANCHORS_SRGB.dark : PALETTE_ANCHORS_SRGB.light)[i]);
    return `var(--gamut-c${i + 1}, color-mix(in srgb, color(srgb ${anc}) 88%, var(--gamut-c1, #2563eb) 12%))`;
  };
  const projFastSlot = (i) => {
    const inv = i >= 3;
    const lightE = `color(from color(from color(from color-mix(in srgb-linear, ${slotSrc(i, false)}, var(--gamut--t0)) srgb-linear r g b / ${keepL}) ${appL}) ${srgbFast(inv)})`;
    const darkE = `color(from color(from color(from color-mix(in srgb-linear, ${slotSrc(i, true)}, var(--gamut--t0)) srgb-linear r g b / ${keepD}) ${appD}) ${srgbFast(inv)})`;
    if (i === 0) {
      const lockedE = 'color(from var(--gamut-c1, #2563eb) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)';
      return `if(style(--gamut-lock: 1): ${lockedE}; ${p1}: ${darkE}; else: ${lightE})`;
    }
    return `if(${p1}: ${darkE}; else: ${lightE})`;
  };

  // Normal-vision `vsNorm` on base `.gamut-palette-solve` (0 min(), 0 --gamut-severity!);
  // 4-observer CVD `vsCvd` on opt-in `.gamut-palette-solve.gamut-palette-cvd`!
  const sGapIf = `if(style(--gamut-sep): min(max(0, 5 * var(--gamut-sep)), if(${p1}: .61; else: 1.05)); ${p1}: .61; else: .7)`;
  const dNorm = 'abs(.55 * r + 1.54 * g - 1.045) - abs(1.1 * b - .55) - abs(1.32 * r - .66)';
  const vsNorm = `if((not style(--gamut-sep)) and ${p0}: max(0, .7 - ${dNorm}); not style(--gamut-sep): max(0, .61 - ${dNorm}); else: max(0, ${sGapIf} - ${dNorm}))`;
  const dCore = 'abs(r + 2.8 * g - 1.9)';
  const dMinDef = 'min(abs(2 * b - 1), abs(2.4 * r - 1.2))';
  const dMinSev = 'min(abs(2 * b - 1) + (1 - clamp(0, var(--gamut-severity), 1)) * abs(2.4 * r - 1.2), abs(2.4 * r - 1.2) + (1 - clamp(0, var(--gamut-severity), 1)) * abs(2 * b - 1))';
  const vsCvd = `if((not style(--gamut-sep)) and (not style(--gamut-severity)) and ${p0}: max(0, .7 - ${dCore} - ${dMinDef}); (not style(--gamut-sep)) and (not style(--gamut-severity)): max(0, .61 - ${dCore} - ${dMinDef}); not style(--gamut-severity): max(0, ${sGapIf} - ${dCore} - ${dMinDef}); else: max(0, ${sGapIf} - ${dCore} - ${dMinSev}))`;

  const invT = (idx) => `color(from var(--gamut--t${idx}) srgb calc(1 - r) calc(1 - g) calc(1 - b))`;
  const vSlotF = (a, b, ch) => {
    const chs = ch === 0 ? 'var(--gamut--tp-vs) none none' : ch === 1 ? 'none var(--gamut--tp-vs) none' : 'none none var(--gamut--tp-vs)';
    return `color(from color-mix(in srgb, ${a}, ${b}) srgb ${chs} / 1)`;
  };
  const pack3F = (p0e, p1e, p2e, mix3) => (mix3
    ? `color-mix(in srgb, ${p0e}, ${p1e}, ${p2e})`
    : `color-mix(in srgb, color-mix(in srgb, ${p0e}, ${p1e}), ${p2e})`);
  const mkPairCache = (mix3) => {
    const t7 = pack3F(
      vSlotF('var(--gamut--t1)', invT(2), 0),
      vSlotF('var(--gamut--t1)', invT(3), 1),
      vSlotF('var(--gamut--t2)', invT(3), 2),
      mix3,
    );
    const t9 = pack3F(
      vSlotF('var(--gamut--t1)', 'var(--gamut--t4)', 0),
      vSlotF('var(--gamut--t1)', 'var(--gamut--t5)', 1),
      vSlotF('var(--gamut--t1)', 'var(--gamut--t6)', 2),
      mix3,
    );
    const t10 = pack3F(
      vSlotF('var(--gamut--t2)', 'var(--gamut--t4)', 0),
      vSlotF('var(--gamut--t2)', 'var(--gamut--t5)', 1),
      vSlotF('var(--gamut--t2)', 'var(--gamut--t6)', 2),
      mix3,
    );
    const t11 = pack3F(
      vSlotF('var(--gamut--t3)', 'var(--gamut--t4)', 0),
      vSlotF('var(--gamut--t3)', 'var(--gamut--t5)', 1),
      vSlotF('var(--gamut--t3)', 'var(--gamut--t6)', 2),
      mix3,
    );
    const vp1 = pack3F(
      vSlotF(invT(4), 'var(--gamut--t5)', 0),
      vSlotF(invT(4), 'var(--gamut--t6)', 1),
      vSlotF(invT(5), 'var(--gamut--t6)', 2),
      mix3,
    );
    const tri = `color(from ${vp1} srgb calc(r + g) calc(r + b) calc(g + b) / 1)`;
    const t12 = mix3
      ? `color-mix(in srgb, ${tri}, var(--gamut--t9), var(--gamut--t10), var(--gamut--t11))`
      : `color-mix(in srgb, color-mix(in srgb, ${tri}, var(--gamut--t9)), color-mix(in srgb, var(--gamut--t10), var(--gamut--t11)))`;
    return { t7, t9, t10, t11, t12 };
  };
  const pc2 = mkPairCache(false);
  const pc3 = mkPairCache(true);

  const ancIf = (i) => {
    const inv = i >= 3;
    const lS = inv ? invTrip(PALETTE_ANCHORS_SRGB.light[i]) : fmtTrip(PALETTE_ANCHORS_SRGB.light[i]);
    const dS = inv ? invTrip(PALETTE_ANCHORS_SRGB.dark[i]) : fmtTrip(PALETTE_ANCHORS_SRGB.dark[i]);
    return `if(${p1}: ${dS}; else: ${lS})`;
  };
  const outFast = [0, 1, 2, 3, 4, 5].map((i) => {
    if (i < 3) {
      const mask = ['r g 0', 'r 0 b', '0 g b'][i];
      const vp = ['--gamut--t9', '--gamut--t10', '--gamut--t11'][i];
      const gAlpha = i === 0
        ? 'if(style(--gamut-lock): calc((1 - clamp(0, var(--gamut-lock), 1)) * min(1, 16 * (r + g + b))); else: min(1, 16 * (r + g + b)))'
        : 'min(1, 16 * (r + g + b))';
      const body = `alpha(from color-mix(in srgb, var(--gamut--t${i + 1}) .5%, color(from color-mix(in srgb, color(from var(--gamut--t7) srgb ${mask}), var(${vp})) srgb ${ancIf(i)} / ${gAlpha}) 99.5%) / 1)`;
      return i === 0 ? `if(style(--gamut-lock: 1): var(--gamut--t1); else: ${body})` : body;
    }
    const ch = ['r', 'g', 'b'][i - 3];
    return `color(from color-mix(in srgb, var(--gamut--t${i + 1}) .5%, color(from var(--gamut--t12) srgb ${ancIf(i)} / min(1, 32 * ${ch})) 99.5%) srgb calc(1 - r) calc(1 - g) calc(1 - b) / 1)`;
  });

  const ifSel = '.gamut-palette-solve:where(:not(.gamut-palette-audit):not(.gamut-palette-lock))';
  const ifCvdSel = '.gamut-palette-solve.gamut-palette-cvd';
  const ifDecls = [
    resetDead,
    `--gamut--tp-p: if(style(--gamut--t8: color(srgb-linear 1 0 0)): 1; else: 0);`,
    `--gamut--tp-vs: ${vsNorm};`,
    `--gamut--t8: ${t8Fast};`,
    `--gamut--t0: ${t0Fast};`,
    ...[0, 1, 2, 3, 4, 5].map((i) => `--gamut--t${i + 1}: ${projFastSlot(i)};`),
    `--gamut--t7: ${pc2.t7};`,
    `--gamut--t9: ${pc2.t9};`,
    `--gamut--t10: ${pc2.t10};`,
    `--gamut--t11: ${pc2.t11};`,
    `--gamut--t12: ${pc2.t12};`,
    ...outFast.map((v, i) => `--gamut-out-${i + 1}: ${v};`),
  ].filter(Boolean);
  css += `\n${IF_SUPPORTS} {\n  ${ifSel} {\n    ${ifDecls.join('\n    ')}\n  }\n  ${ifCvdSel} {\n    --gamut--tp-vs: ${vsCvd};\n  }\n}`;
  css += `\n${IF_SUPPORTS} and (color: color-mix(in srgb, red, red, red)) {\n  ${ifSel} { --gamut--t7: ${pc3.t7}; --gamut--t9: ${pc3.t9}; --gamut--t10: ${pc3.t10}; --gamut--t11: ${pc3.t11}; --gamut--t12: ${pc3.t12}; }\n}`;
  return css;
}

// Ultra-lean 1-barrier closed-form normal-vision `@function --gamut--apca-fast-srgb()` matching base `.gamut-apca-text`
function buildApcaFastSrgbFn() {
  const qBar = 'max(10, var(--lc) + 2.7) / 114';
  const rawCh = (c) => `max(0, ${c} - .2618 * max(0, .022 - ${c}))`;
  const softCh = (c) => `max(.00448, ${c}, .00448 + .741 * ${c}, .00348 + .83 * ${c})`;
  const encFast = 'srgb max(0, 1055 * r - .055) max(0, 1055 * g - .055) max(0, 1055 * b - .055)';
  const yDot = 'calc(1.34141e-8 * r + 4.5126e-8 * g + 4.55551e-9 * b)';
  const bgCl = 'color(from var(--gamut-bg, #12161e) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)';
  const ybSoft = `color(from color(from ${bgCl} ${encFast} / 1) srgb-linear ${softCh(yDot)} 0 0 / 1)`;
  const ys = `color(from ${ybSoft} srgb-linear pow(max(0, pow(max(0, r), .56) - ${qBar}), 1.7544) min(4, pow(max(0, pow(max(0, r), .65) + ${qBar}), 1.6129)) max(0, sign(.341955 - r)) / 1)`;
  const darkLin = rawCh('r');
  const lightLin = '(.88 * g + .12 * sqrt(max(0, g)))';
  const limE = `calc((1 - b) * ${darkLin} + b * (1 - ${lightLin}))`;
  const lcPos = 'max(0, sign(var(--lc)))';
  const canKeep = `max(1 - ${lcPos}, (1 - b) * max(0, sign(1 - g)) + b * max(0, sign(r - .00447)))`;
  const keepRaw = `(${lcPos} * (1 + (1 - b) * ${lightLin} + b * (1 - ${darkLin})) - 1)`;
  const keepE = `calc(2 + ${canKeep} * (${keepRaw} - 2))`;
  const t0Expr = `color(from ${ys} srgb-linear ${limE} ${keepE} 0 / calc(.2 + .8 * b))`;

  const fgCl = 'color(from var(--fg) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none)';
  const fgY = 'color(from var(--fg) srgb-linear calc(.2126 * clamp(0, r, 1) + .7152 * clamp(0, g, 1) + .0722 * clamp(0, b, 1)) none none / none)';
  const m1 = `color-mix(in srgb-linear, ${fgY}, color(from var(--t0) srgb-linear none r g / alpha))`;
  const pA = 'round(alpha)';
  const dFg = `abs(${pA} - r)`;
  const uExpr = `max(clamp(0, g / max(1e-6, ${dFg}), 1), max(0, sign(${dFg} - (b - 1e-6))))`;
  const uPack = `color(from ${m1} srgb-linear none none none / calc(.5 + (2 * ${pA} - 1) * (.01 + .39 * ${uExpr})))`;
  const uUnpack = '((abs(2 * alpha - 1) - .02) / .78)';
  const mvCh = (c) => `clamp(0, ${pA} + ${uUnpack} * (${c} - ${pA}), 1)`;
  const outExpr = `color-mix(in srgb-linear, color(from color-mix(in srgb-linear, ${fgCl}, ${uPack}) srgb-linear ${mvCh('r')} ${mvCh('g')} ${mvCh('b')} / 1) 100%, var(--gamut-bg, #12161e) 0%)`;

  return `@function --gamut--apca-fast-srgb(--gamut-bg: initial, --gamut-fg: initial, --gamut-lc: initial, --t0 <color>: transparent) returns <color> {\n`
    + `  result: transparent;\n`
    + `  @supports (color: if(style(--a: b): red)) and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) {\n`
    + `    --fg: if(style(--gamut-fg: none) or (not style(--gamut-fg)): #eb2d2d; else: var(--gamut-fg));\n`
    + `    --lc: if(style(--gamut-lc: none) or (not style(--gamut-lc)): 60; else: var(--gamut-lc));\n`
    + `    --t0: ${t0Expr};\n`
    + `    result: ${outExpr};\n`
    + `  }\n`
    + `}`;
}

// Fast native Chrome `@function --gamut--apca-srgb()` matching `.gamut-apca-text`'s 6-barrier Log-SIMD dispatch
// (4-lane `--yb0`, 2-hop `--pole`, `--nb` bSlope guard on halfOff, log-domain 3-way `u012`, zero bSlope bloat).
function buildApcaSrgbFastFn() {
  const rawCh = (c) => `max(0, ${c} - .2618 * max(0, .022 - ${c}))`;
  const softCh = (c) => `max(.00448, ${c}, .00448 + .741 * ${c}, .00348 + .83 * ${c})`;
  const limP1Ch = (c) => `calc(1 - .88 * ${c} - .12 * sqrt(max(0, ${c})))`;
  const qBar = 'max(10, var(--lc) + 2.7) / 114';
  const encFast = 'srgb calc(1055 * r - .055) calc(1055 * g - .055) calc(1055 * b - .055)';
  const yDot = 'calc(1.34141e-8 * r + 4.5126e-8 * g + 4.55551e-9 * b)';
  const yDotHalf = 'calc(.5 + 6.70705e-9 * r + 2.2563e-8 * g + 2.27775e-9 * b)';
  const slope = 'srgb-linear calc(.4252 * r + 1.4304 * g + .1444 * b) calc(1.4304 * g + .1444 * b) none';
  const uCand = 'clamp(0, max(b / max(1e-6, r), (b - .2126) / max(1e-6, g)), 1)';
  const u0Macro = 'clamp(0, b / max(1e-6, r), 1)';
  const uObs = (qE, lE, lane) => `color(from color-mix(in srgb-linear, ${qE}, ${lE}) srgb-linear ${lane === 0 ? `${u0Macro} none none` : lane === 1 ? `none ${uCand} none` : `none none ${uCand}`})`;

  const fullMats = [MACHADO.protan, MACHADO.deutan, MACHADO.tritan].map(machadoFullTuple);
  const dynMats = [MACHADO.protan, MACHADO.deutan, MACHADO.tritan].map((m) => machadoDynTuple(m, 'var(--sv)'));
  const coldMats = [MACHADO.protan, MACHADO.deutan, MACHADO.tritan].map((m) => machadoDynTuple(m, 'var(--sv, 1)'));
  const dp2 = [
    machadoDotPair(MACHADO.protan, { scale: 2, flip: false, isTritan: false }),
    machadoDotPair(MACHADO.deutan, { scale: 2, flip: false, isTritan: false }),
    machadoDotPair(MACHADO.tritan, { scale: 2, flip: false, isTritan: true }),
  ];
  const a0S2 = '.4252 * r + 1.4304 * g + .1444 * b';

  const o0 = `color(from color(from var(--bg) ${encFast} / 1) srgb-linear ${yDot} none none / 1)`;
  const o1 = `color(from color(from color(from var(--bg) if(style(--sv): ${dynMats[0]}; else: ${fullMats[0]}) / 1) ${encFast} / 1) srgb-linear none ${yDot} none / 1)`;
  const o2 = `color(from color(from color(from var(--bg) if(style(--sv): ${dynMats[1]}; else: ${fullMats[1]}) / 1) ${encFast} / 1) srgb-linear none none ${yDot} / 1)`;
  const o3 = `color(from color(from color(from var(--bg) if(style(--sv): ${dynMats[2]}; else: ${fullMats[2]}) / 1) ${encFast} / 1) srgb-linear none none none / ${yDotHalf})`;
  const yb0Expr = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, ${o0}, ${o1}), color-mix(in srgb-linear, ${o2}, ${o3})) srgb-linear ${softCh('r')} ${softCh('g')} ${softCh('b')} / max(.00448, 8 * alpha - 7, 5.928 * alpha - 5.18252, 6.64 * alpha - 5.80652))`;
  const pExpr = 'max(0, sign(1.0461 - r - g))';
  const poleFast = `color(from color(from var(--yb0) srgb-linear pow(max(0, min(r, g, b, alpha)), .56) pow(max(0, r, g, b, alpha), .65) 0 / 1) srgb-linear ${pExpr} max(1 - max(0, sign(var(--lc))), max(0, sign(1 - g + ${pExpr} * (r + g - 1) - ${qBar}))) 0 / 1)`;
  const needBExpr = 'color(from var(--off) srgb-linear max(0, sign(max(.15229 * r + 1.0526 * g - .20487 * b, .36732 * r + .86065 * g - .22797 * b, 1.25553 * r - .07675 * g - .17878 * b) - .5)) 0 0 / 1)';

  // Unified Log-SIMD output on halfOff (`--off` = 0.5 * flip(fg))
  const lnA012 = `color(from var(--off) srgb-linear calc(0 - log(max(1e-6, ${a0S2}))) calc(0 - log(max(1e-6, ${dp2[0].a}))) calc(0 - log(max(1e-6, ${dp2[1].a}))) / 1)`;
  const a3S2 = `color(from var(--off) srgb-linear ${dp2[2].a} none none / 1)`;
  const lnL012P0 = `color(from color(from var(--yb0) srgb-linear pow(max(0, pow(max(0, r), .56) - ${qBar}), 1.7544) pow(max(0, pow(max(0, g), .56) - ${qBar}), 1.7544) pow(max(0, pow(max(0, b), .56) - ${qBar}), 1.7544) / 1) srgb-linear log(max(1e-15, ${rawCh('r')})) log(max(1e-15, ${rawCh('g')})) log(max(1e-15, ${rawCh('b')})) / 1)`;
  const lnL012P1 = `color(from color(from color(from var(--yb0) srgb-linear pow(max(0, r), .65) pow(max(0, g), .65) pow(max(0, b), .65) / calc(.325 + 1e-9 * r)) srgb-linear pow(max(0, r + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) pow(max(0, g + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) pow(max(0, b + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) / 1) srgb-linear log(max(1e-15, ${limP1Ch('r')})) log(max(1e-15, ${limP1Ch('g')})) log(max(1e-15, ${limP1Ch('b')})) / 1)`;
  const l3P0 = `color(from color(from var(--yb0) srgb-linear pow(max(0, pow(max(0, alpha), .56) - ${qBar}), 1.7544) 0 0 / 1) srgb-linear none ${rawCh('r')} none / 1)`;
  const l3P1 = `color(from color(from color(from var(--yb0) srgb-linear pow(max(0, alpha), .65) 0 0 / calc(.325 + 1e-9 * r)) srgb-linear pow(max(0, r + ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha)) 0 0 / 1) srgb-linear none ${limP1Ch('r')} none / 1)`;

  // Compact cold general branch (17% bSlope, canKeep=1, or fractional --gamut-severity)
  const offGen = 'color(from color-mix(in srgb-linear, color(from var(--fg) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none), color(from var(--pole) srgb-linear none none none / calc(.5 + .5 * r))) srgb-linear calc(abs(2 * alpha - 1 - r) * .5) calc(abs(2 * alpha - 1 - g) * .5) calc(abs(2 * alpha - 1 - b) * .5) / alpha)';
  const limFin = (c) => `calc(${rawCh(c)} + (2 * alpha - 1) * (1 - (1.88 * ${c} + .12 * sqrt(max(0, ${c})))))`;
  const limPow = (c) => `pow(max(0, pow(max(0, ${c}), max(.56, 2 * alpha)) + sign(alpha - .3) * ${qBar}), max(1.6, 2.6355 - 3.1467 * alpha))`;
  const lim0Gen = `color(from color(from color-mix(in srgb-linear, color(from var(--yb0) srgb-linear r g b / none), color(from var(--pole) srgb-linear none none none / calc(r * .045 + .28))) srgb-linear ${limPow('r')} ${limPow('g')} ${limPow('b')} / calc(sign(alpha - .3) * .25 + .75)) srgb-linear ${limFin('r')} ${limFin('g')} ${limFin('b')} / 1)`;
  const lim1Gen = `color(from color(from color-mix(in srgb-linear, color(from var(--yb0) srgb-linear alpha 0 0 / none), color(from var(--pole) srgb-linear none none none / calc(r * .045 + .28))) srgb-linear ${limPow('r')} 0 0 / calc(sign(alpha - .3) * .25 + .75)) srgb-linear none none ${limFin('r')} / 1)`;
  const keepBarFromYb0 = `color(from color(from color(from color(from var(--yb0) srgb-linear pow(max(0, min(r, g, b, alpha)), .56) pow(max(0, r, g, b, alpha), .65) 0 / 1) srgb-linear max(0, sign(1.0461 - (r + g))) r g / 1) srgb-linear r min(4, pow(max(0, b + r * (g - b) + (1 - 2 * r) * ${qBar}), 1.613 + .1415 * r)) 0 / 1) srgb-linear none none calc(2 + max(1 - max(0, sign(var(--lc))), (1 - r) * max(0, sign(1 - g)) + r * max(0, sign(g))) * (max(0, sign(var(--lc))) * (1 + (1 - r) * (.88 * g + .12 * sqrt(max(0, g))) + r * (1 - ${rawCh('g')})) - 3)) / 1)`;
  const q0Gen = `color(from var(--off) ${slope} / 1)`;
  const u012Gen = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, ${uObs(q0Gen, 'color(from var(--lim0) srgb-linear none none r / 1)', 0)}, ${uObs('var(--q1)', 'color(from var(--lim0) srgb-linear none none g / 1)', 1)}), ${uObs('var(--q2)', 'color(from var(--lim0) srgb-linear none none b / 1)', 2)}) srgb-linear min(r, g, b) none none)`;
  const keepK = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, color(from color-mix(in srgb-linear, color-mix(in srgb-linear, color(from var(--off) srgb-linear calc(.4252 * r + 1.4304 * g + .1444 * b) none none / 1), color(from var(--q1) srgb-linear none r none / 1)), color(from var(--q2) srgb-linear none none r / 1)) srgb-linear min(r, g, b) none none), color(from var(--q3) srgb-linear none r none / 1)), ${keepBarFromYb0}) srgb-linear none none max(0, sign(min(r, g) - b)))`;
  const uGen = `color(from color-mix(in srgb-linear, color-mix(in srgb-linear, ${u012Gen}, ${uObs('var(--q3)', lim1Gen, 1)}), ${keepK}) srgb-linear none none none / calc(.1 + .25 * max(b, min(r, g))))`;
  const unflipCh = (c) => `clamp(0, abs(round(alpha) - (16 * alpha - 4.8 - 4 * round(alpha)) * ${c}), 1)`;
  const unflipGen = `color-mix(in srgb-linear, color(from color-mix(in srgb-linear, var(--off), var(--u)) srgb-linear ${unflipCh('r')} ${unflipCh('g')} ${unflipCh('b')} / 1) 100%, color-mix(in srgb-linear, var(--gamut-bg, #12161e), var(--fg)) 0%)`;

  const p0 = 'style(--pole: color(srgb-linear 0 0 0))';
  const p1 = 'style(--pole: color(srgb-linear 1 0 0))';
  const f0 = 'style(--pm: 0)';
  const f1 = 'style(--pm: 1)';
  const nb0 = 'style(--nb: color(srgb-linear 0 0 0))';
  const lf0 = 'style(--lf: 0)';
  const lf1 = 'style(--lf: 1)';
  const lf01 = `${lf0} or ${lf1}`;

  const u012Fast = `color(from color-mix(in srgb-linear, if(${lf0}: ${lnL012P0}; else: ${lnL012P1}), ${lnA012}) srgb-linear min(1, exp(2 * min(r, g, b))) none none / 1)`;
  const u3Fast = `color(from color-mix(in srgb-linear, ${a3S2}, if(${lf0}: ${l3P0}; else: ${l3P1})) srgb-linear none clamp(0, g / max(1e-6, r), 1) none / 1)`;
  const uAllFast = `color(from color-mix(in srgb-linear, ${u012Fast}, ${u3Fast}) srgb-linear none none none / min(r, g))`;
  const fastOut = `color-mix(in srgb-linear, color(from color-mix(in srgb-linear, var(--off), ${uAllFast}) srgb-linear if(${lf0}: calc((4 * alpha - 1) * r) calc((4 * alpha - 1) * g) calc((4 * alpha - 1) * b); else: calc(1 + (2 - 4 * alpha) * r) calc(1 + (2 - 4 * alpha) * g) calc(1 + (2 - 4 * alpha) * b)) / 1) 100%, var(--gamut-bg, #12161e) 0%)`;

  return `@function --gamut--apca-srgb(--gamut-bg: initial, --gamut-fg: initial, --gamut-lc: initial, --gamut-severity: initial, --bg <color>: transparent, --yb0 <color>: transparent, --pole <color>: transparent, --off <color>: transparent, --nb <color>: transparent, --q1 <color>: transparent, --q2 <color>: transparent, --q3 <color>: transparent, --lim0 <color>: transparent, --u <color>: transparent) returns <color> {\n`
    + `  result: transparent;\n`
    + `  @supports (color: if(style(--a: b): red)) and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) {\n`
    + `    --fg: if(style(--gamut-fg: none) or (not style(--gamut-fg)): #eb2d2d; else: var(--gamut-fg));\n`
    + `    --lc: if(style(--gamut-lc: none) or (not style(--gamut-lc)): 60; else: var(--gamut-lc));\n`
    + `    --sv: if(style(--gamut-severity: none) or (not style(--gamut-severity)) or style(--gamut-severity: 1): initial; else: clamp(0, var(--gamut-severity), 1));\n`
    + `    --bg: color(from var(--gamut-bg, #12161e) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);\n`
    + `    --yb0: ${yb0Expr};\n`
    + `    --pole: ${poleFast};\n`
    + `    --pm: if(style(--sv): initial; ${p0}: 0; ${p1}: 1);\n`
    + `    --off: if(${f0}: color(from var(--fg) srgb-linear calc(clamp(0, r, 1) * .5) calc(clamp(0, g, 1) * .5) calc(clamp(0, b, 1) * .5) / .5); ${f1}: color(from var(--fg) srgb-linear calc(.5 - clamp(0, r, 1) * .5) calc(.5 - clamp(0, g, 1) * .5) calc(.5 - clamp(0, b, 1) * .5) / 1); else: ${offGen});\n`
    + `    --nb: if(${f0} or ${f1}: ${needBExpr}; else: transparent);\n`
    + `    --lf: if(${f0} and ${nb0}: 0; ${f1} and ${nb0}: 1);\n`
    + `    --q1: if(${lf01}: transparent; else: color(from color(from var(--off) ${coldMats[0]}) ${slope}));\n`
    + `    --q2: if(${lf01}: transparent; else: color(from color(from var(--off) ${coldMats[1]}) ${slope}));\n`
    + `    --q3: if(${lf01}: transparent; else: color(from color(from var(--off) ${coldMats[2]}) ${slope}));\n`
    + `    --lim0: if(${lf01}: transparent; else: ${lim0Gen});\n`
    + `    --u: if(${lf01}: transparent; else: ${uGen});\n`
    + `    result: if(${lf01}: ${fastOut}; else: ${unflipGen});\n`
    + `  }\n`
    + `}`;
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
    const isSolveT = partName === 'apca-text' || partName === 'apca-cvd' || partName === 'wcag-cvd' || partName === 'theme-solve' || partName === 'theme-cvd';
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
      const fgPat = /(--gamut--cs-h\w+):\s*(color\(from var\(--gamut-fg,[^)]+\) var\(--gamut--cs-win\) \/ (?:1|none)\));/;
      const bm = bgPat.exec(outCss);
      if (bm) outCss = outCss.replaceAll(bm[1], '--gamut--ct-bg');
      const fm = fgPat.exec(outCss);
      if (fm) {
        outCss = outCss.replaceAll(fm[1], '--gamut--ct-fg');
      } else {
        // wcag-cvd uses seed only once (inside t0), so lower-class inlines it; hoist to --gamut--ct-fg so t0 lifts!
        const inlineFg = /color\(from var\(--gamut-fg,[^)]+\) var\(--gamut--cs-win\) \/ (?:1|none)\)/.exec(outCss);
        if (inlineFg) {
          outCss = outCss.replaceAll(inlineFg[0], 'var(--gamut--ct-fg)');
          outCss = outCss.replace(/^(\.gamut-[a-z0-9-]+(?:\.gamut-[a-z0-9-]+)?\s*\{)/m, `$1 --gamut--ct-fg: ${inlineFg[0]};`);
        }
      }
    }

    // Canonicalize CA parts AFTER bank register renaming & ct-bg/ct-fg alignment:
    //   1. Inline single-use per-channel `--gamut--cs-h*` used only inside a `--gamut--cs-rm*` macro
    //      so Machado / apcaEnc / apcaSoften macros match identically across all CVD/APCA parts.
    //   2. Topologically re-hash `--gamut--cs-h*` and `--gamut--cs-rm*` so identical post-banking
    //      expressions (`toSrgbLin(t0)`, `toSrgbLin(ct-bg)`, `unflipped`, `t1..t3`, `t7..t10`) share names!
    if (outCss.includes('--gamut--cs-')) {
      const lines = outCss.split('\n');
      for (let li = 0; li < lines.length; li++) {
        const lm = /^(\.gamut-[a-z0-9-]+(?:\.gamut-[a-z0-9-]+)?)\s*\{\s*(.+?)\s*\}$/.exec(lines[li].trim());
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
        // IACVT sev=1 fast-path for clamped sRGB Machado matrices (0 if(), 0 @property, all 3 engines):
        // when --gamut-severity is unset, --gamut--cs-seva is IACVT so var(--gamut--cs-rm*s, <M*rgb>) resolves
        // directly to the pure 3x3 matrix without evaluating 18x clamp(0, var(--gamut-severity, 1), 1) + r + 1*(...).
        const sevDecl = kept.find((d) => d.v === 'clamp(0, var(--gamut-severity, 1), 1)');
        const hasInlineSev = kept.some((d) => d.k.startsWith('--gamut--cs-rm') && d.v.startsWith('srgb-linear clamp(0, r + clamp(0, var(--gamut-severity, 1), 1)'));
        if (sevDecl || hasInlineSev) {
          const fmtC = (v) => String(+v.toFixed(5)).replace(/^(-?)0\./, '$1.');
          const matFull = (mat) => `srgb-linear ${mat.map((row) => {
            const terms = row.map((v, j) => {
              const s = fmtC(v);
              if (s === '0') return '';
              if (s === '1') return RGB[j];
              if (s === '-1') return `-${RGB[j]}`;
              return `${s} * ${RGB[j]}`;
            }).filter(Boolean).join(' + ').replace(/\+ -/g, '- ');
            return `clamp(0, ${terms}, 1)`;
          }).join(' ')}`;
          const machadoByD00 = Object.values(MACHADO).map((m) => [fmtC(m[0][0] - 1), matFull(m)]);
          const sevExtras = [];
          const mRename = new Map();
          for (const d of kept) {
            if (!d.k.startsWith('--gamut--cs-rm')) continue;
            const isVarSev = sevDecl && d.v.startsWith('srgb-linear clamp(0, r + var(') && d.v.includes(`var(${sevDecl.k}`);
            const isLitSev = d.v.startsWith('srgb-linear clamp(0, r + clamp(0, var(--gamut-severity, 1), 1)');
            if (!isVarSev && !isLitSev) continue;
            const hitIdx = machadoByD00.findIndex(([d00]) => d.v.includes(`(${d00} * r`));
            if (hitIdx < 0) continue;
            const canonK = `--gamut--cs-m${hitIdx}`;
            const dynK = `--gamut--cs-m${hitIdx}s`;
            let dynV = d.v.replaceAll('clamp(0, var(--gamut-severity, 1), 1)', 'var(--gamut--cs-seva)');
            if (sevDecl) {
              dynV = dynV
                .replaceAll(`var(${sevDecl.k}, 0)`, 'var(--gamut--cs-seva)')
                .replaceAll(`var(${sevDecl.k})`, 'var(--gamut--cs-seva)');
            }
            mRename.set(d.k, canonK);
            d.k = canonK;
            sevExtras.push({ k: dynK, v: dynV });
            d.v = `var(${dynK}, ${machadoByD00[hitIdx][1]})`;
          }
          if (mRename.size) {
            for (const d of kept) {
              d.v = d.v.replace(/--gamut--cs-rm\w+/g, (tok) => mRename.get(tok) ?? tok);
            }
          }
          if (sevExtras.length) {
            kept.push({ k: '--gamut--cs-seva', v: 'clamp(0, var(--gamut-severity), 1)' }, ...sevExtras);
          }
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

      // Align `yqs[0]` across apca-cvd & wcag-cvd
      // so the entire 700-byte `u012` inside `--gamut--t6` matches verbatim and lifts across both parts!
      if (partName === 'apca-cvd' || partName === 'wcag-cvd') {
        const q0Re = /color\(from var\(--gamut--t0\) (?:var\(--gamut--cs-rm\w+\)|srgb-linear (?:var\(--gamut--cs-h\w+\)|calc\([^)]+\)) none none) \/ 1\)/;
        const q0DeclRe = /(--gamut--ct-h\w+):\s*(color\(from var\(--gamut--t0\) (?:var\(--gamut--cs-rm\w+\)|srgb-linear (?:var\(--gamut--cs-h\w+\)|calc\([^)]+\)) none none) \/ 1\));/;
        const dm = q0DeclRe.exec(outCss);
        if (dm) {
          outCss = outCss.replaceAll(dm[1], '--gamut--ct-q0');
        } else {
          const im = q0Re.exec(outCss);
          if (im) {
            outCss = outCss.replaceAll(im[0], 'var(--gamut--ct-q0)');
            outCss = outCss.replace(/^(\.gamut-[a-z0-9-]+(?:\.gamut-[a-z0-9-]+)?\s*\{)/m, `$1 --gamut--ct-q0: ${im[0]};`);
          }
        }
      }

      // Hoist identical 4-observer APCA polarity vectors (d3/l3/d1/l1) in apca-cvd & theme-cvd
      // into shared Bank `t` locals `--gamut--ct-p0..p3` so all 4 (~1 KB) lift into one shared rule!
      if (partName === 'apca-cvd' || partName === 'theme-cvd') {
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
          outCss = outCss.replace(/^(\.gamut-[a-z0-9-]+(?:\.gamut-[a-z0-9-]+)?\s*\{)/m, `$1 ${added.join(' ')}`);
        }
      }

      if (partName === 'apca-text') outCss = appendApcaFastCss(outCss);
      else if (partName === 'apca-cvd') outCss = appendApcaCvdFastCss(outCss);
      else if (partName === 'wcag-cvd') outCss = appendWcagFastCss(outCss);
      else if (partName === 'palette-solve') outCss = appendPaletteFastCss(outCss);
      else if (partName === 'cvd-sim') outCss = appendCvdSimFastCss(outCss);
      else if (partName === 'daltonize') outCss = appendDaltonizeFastCss(outCss);
      else if (partName === 'crisp') outCss = appendCrispFastCss(outCss);
      else if (partName === 'contrast-score') outCss = appendContrastScoreFastCss(outCss);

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

  const parsedBodies = bodyChunks.map(({ bank, text }) => {
    let braceDepth = 0;
    return text.split('\n').map((line) => {
      const t = line.trim();
      const depthBefore = braceDepth;
      for (const ch of t) { if (ch === '{') braceDepth++; else if (ch === '}') braceDepth--; }
      if (depthBefore === 0 && braceDepth === 0) {
        const bm = /^(\.gamut-[a-z0-9-]+(?:\.gamut-[a-z0-9-]+)?)\s*\{\s*(.+?)\s*\}$/.exec(t);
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
        const cm = /^@container\s+([^{]+?)\s*\{\s*(\.gamut-[a-z0-9-]+(?:\.gamut-[a-z0-9-]+)?)\s*\{\s*(.+?)\s*\}\s*\}$/.exec(t);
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
      }
      return { kind: 'raw', text: line };
    });
  });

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
    // Never add `,0` to IACVT sentinel macros, readable-text bgRound, or palette-solve/apca hot macros!
    if (/var\(--gamut-(?:sep|lock|severity|ratio|lc|strength|amount)\)/.test(v) || /--gamut--(?:tp-(?:gap|g\d|gl0|sp|k1|metric|severity|bga|fullstrength|f0|f12|p|vs)|cs-(?:seva|m\ds)|ta-q\ds|tq-seva|od-k|tr-)/.test(k)) continue;
    const u = classCssRaw.split(`var(${k})`).length - 1;
    const net = (u - 1) * v.length - (u + 1) * 18;
    if ((u >= 3 && net >= 160) || (u >= 2 && v.length >= 160 && net >= 120)) keepUnreg.add(k);
  }
  const classCss = keepUnreg.size
    ? classCssRaw.replace(/var\((--gamut--[a-z0-9-]+)\)/g, (m, k) => (keepUnreg.has(k) ? `var(${k},0)` : m))
    : classCssRaw;

  return { classCss, bankRegsUsed, propCount: seenProp.size };
}

// Only the empty candidate list can use the native black/white answer.
// Keep the author's list and ratio on the original solver. Presence
// travels through an unregistered variable, including on Firefox.
export function nativePolarity(sheet, postcss) {
  const root = postcss.parse(sheet);
  const support = '(color:contrast-color(red))';
  const variable = (name, next) => 'var(--gamut-try-' + name + ',' + next + ')';
  const signal = [5, 4, 3, 2, 1].reduce((v, i) => variable(i, v), 'var(--gamut-try-6)');
  const ruleFor = (selector, prop) => {
    let result;
    root.walkRules(selector, rule => {
      if (rule.nodes.some(n => n.prop === prop)) result = rule;
    });
    if (!result) throw Error('Missing polarity declaration in ' + selector);
    return result;
  };
  const contrast = ruleFor('.gamut-contrast-color', '--gamut-text');
  const plain = contrast.toString();
  // t1 holds the original background after compositing over Canvas.
  // Read opaque input in linear sRGB directly. Round trips through
  // sRGB shift Chrome's answer at the crossover. For alpha use t1.
  // Keep both lanes opaque or a zero alpha erases the luminance.
  const Y = 'calc(.212639006*r + .715168679*g + .072192315*b + .05)';
  const luma = 'color(from color-mix(in srgb-linear,color(from var(--gamut--t1) srgb-linear ' + Y +
    ' none none/1),color(from var(--gamut-bg,Canvas) srgb-linear none ' + Y + ' round(down,alpha)/1)) srgb-linear none calc(r + b*(g - r)) none/1)';
  const ratioLane = 'color(from color(from var(--gamut--t8) xyz 0 0 0/calc(x/32)) srgb-linear none none calc(alpha*32)/1)';
  const pair = 'color-mix(in srgb-linear,color-mix(in srgb-linear,color(from contrast-color(var(--gamut--t1)) srgb-linear round(r) none none/1),' + luma + '),' + ratioLane + ')';
  const whiteWins = 'sign(b)*min(1,sign(max(1.05,g)/clamp(.05,g,1.05) - max(1,b - 1)) + 1)';
  const dir = 'max(r + max(0,sign(.003 - abs(g - .229129)))*(min(1,1 + sign(.2291288 - g)) - r),' + whiteWins + ')';
  const fast = 'color(from color(from ' + pair + ' srgb-linear 0 0 0/' + dir + ') srgb alpha alpha alpha/1)';
  // This declaration carries the presence test to the output without
  // mixing the winner. A zero-percent mix loses a transparent winner's
  // hidden RGB channels on WebKit.
  const luminance = contrast.nodes.find(n => n.value?.startsWith('color(from var(--gamut--t1) xyz none calc(max(0,y)'));
  if (!luminance) throw Error('Missing candidate background');
  const key = 'var(' + luminance.prop;
  contrast.walkDecls(decl => { decl.value = decl.value.replaceAll('var(--gamut--t1)', 'var(--gamut--nk-slow)'); });
  const result = contrast.nodes.find(n => n.prop === '--gamut-text');
  if (!result.value.includes(key + ',0)')) throw Error('Missing candidate fallback');
  result.before('--gamut--nk-signal:' + signal +
    ';--gamut--nk-fast:' + fast + ';--gamut--nk-slow:color-mix(in srgb-linear,var(--gamut--nk-signal) 0%,var(--gamut--t1));' +
    '--gamut--nk-slow-text:' + result.value.replace(key + ',0)', key + ')'));
  result.value = 'var(--gamut--nk-slow-text,var(--gamut--nk-fast))';
  contrast.replaceWith('@supports not ' + support + '{' + plain + '}@supports ' + support + '{' + contrast + '}');

  // The default starting point is the painted background itself.
  // On a wide screen keep the screen-specific luminance calculation.
  const readable = ruleFor('.gamut-readable-text', '--gamut--t3');
  const target = readable.nodes.find(n => n.prop === '--gamut--t3');
  const seed = 'var(--gamut-readable-from,var(--gamut--t0))';
  if (!target.value.includes(seed)) throw Error('Missing readable seed');
  const from = 'var(--gamut-readable-from,color-mix(in srgb,var(--gamut-readable-to) 0%,var(--gamut--t0)))';
  const original = target.value;
  const fallback = '--gamut--nk-old:' + original.replace(seed, from);
  // The search and the final interpolation all need the same 8-bit
  // starting color. Keep those channels in a single color register.
  const bgRound = readable.nodes.find(n => n.type === 'decl' && n.value?.startsWith('color(from var(--gamut--t0) srgb ') && n.value.includes('round('));
  if (!bgRound) throw Error('Missing rounded background');
  const bgVar = 'var(' + bgRound.prop + ')';
  const native = 'color(from contrast-color(' + bgVar + ') srgb-linear r none none/none)';
  const bg = 'color(from ' + bgVar + ' srgb-linear none calc(r*.2126 + .7152*g + .0722*b + .05) none/1)';
  const values = 'color-mix(in srgb-linear,color-mix(in srgb-linear,' + native + ',' + bg +
    '),color(from var(--gamut--t2) srgb-linear none none calc(r + 4.5*(1 - sign(r)))/1))';
  const which = 'calc(.05 + r + max(0,sign(.003 - abs(g - .229129)))*(max(0,sign(.22913 - g)) - r))';
  const comparator = 'var(--gamut--nk-old,color(from ' + values + ' srgb-linear ' + which +
    ' calc(g*max(1,b) - g) calc(g/max(1,b) - g)))';
  const start = bgRound.value.replace('var(--gamut--t0)', seed);
  const sample = '--gamut--t6';
  const shared = readable.nodes.filter(d => d !== target && d.value?.includes(start));
  if (shared.reduce((n, d) => n + d.value.split(start).length - 1, 0) < 3) throw Error('Missing rounded start');
  for (const d of shared) d.value = d.value.replaceAll(start, 'var(' + sample + ')');
  const afterSlot = readable.nodes.find(n => n.prop === '--gamut--t5') ?? target;
  afterSlot.after(sample + ':' + start);
  readable.after('@supports ' + support + '{.gamut-readable-text{' + fallback + ';--gamut--t3:' + comparator +
    '}@media(color-gamut:p3){.gamut-readable-text{--gamut--t3:' + original + '}}}');

  // Post-shipSheet dead-var reset for `.gamut-apca-text:not(.gamut-apca-cvd)` and `.gamut-apca-text.gamut-apca-cvd` inside `@supports (color:if(...))`:
  // any `--gamut--k*` hoisted onto base rules by shipSheet is reset to `initial` on the sRGB if() path and restored in `@container` wide-gamut.
  const resetApcaIf = (baseSel, ifSel) => {
    const preVars = new Map();
    let ifRule = null, wideRule = null;
    root.walkRules((rule) => {
      const sels = rule.selector.split(',').map((s) => s.trim());
      const p = rule.parent;
      if (p?.type === 'atrule' && p.name === 'supports' && p.params.includes('if(style(--a:b):red)') && !p.params.includes('color-mix')) {
        if (!sels.includes(ifSel)) return;
        if (p.parent?.type === 'atrule' && p.parent.name === 'container' && p.parent.params.includes('display-p3') && p.parent.params.includes('rec2020')) {
          wideRule = rule;
        } else {
          ifRule = rule;
        }
        return;
      }
      if (!sels.includes(baseSel)) return;
      if (p?.type === 'atrule' && (p.name === 'container' || p.name === 'supports')) return;
      rule.walkDecls(/^--gamut--k/, (d) => {
        if (d.value !== 'initial') preVars.set(d.prop, d.value);
      });
    });
    if (ifRule && preVars.size) {
      const alreadyReset = new Set();
      ifRule.walkDecls((d) => { alreadyReset.add(d.prop); });
      const wideDeclared = new Set();
      if (wideRule) wideRule.walkDecls((d) => { wideDeclared.add(d.prop); });
      for (const [k, v] of preVars) {
        if (alreadyReset.has(k)) continue;
        ifRule.append({ prop: k, value: 'initial' });
        if (wideRule && !wideDeclared.has(k)) wideRule.append({ prop: k, value: v });
      }
    }
  };
  resetApcaIf('.gamut-apca-text', '.gamut-apca-text:where(:not(.gamut-apca-cvd))');
  resetApcaIf('.gamut-apca-text.gamut-apca-cvd', '.gamut-apca-text.gamut-apca-cvd');

  // Post-shipSheet dead-var reset for `.gamut-palette-solve` inside `@supports (color:if(...))`:
  // any `--gamut--k*` hoisted onto base `.gamut-palette-solve` or `:not(.gamut-palette-audit)` that isn't
  // referenced by the `if()` fast-path is reset to `initial` (slashes Blink `cascade applied` & WebKit custom prop resolution!).
  const psPreVars = new Set();
  const psRules = [];
  let psIfRule = null;
  root.walkRules((rule) => {
    psRules.push(rule);
    const sels = rule.selector.split(',').map((s) => s.trim());
    const p = rule.parent;
    if (p?.type === 'atrule' && p.name === 'supports' && p.params.includes('if(style(--a:b):red)') && !p.params.includes('color-mix')) {
      if (sels.some((s) => s.startsWith('.gamut-palette-solve:where(:not(.gamut-palette-audit)'))) psIfRule = rule;
      return;
    }
    if (p?.type === 'atrule' && (p.name === 'container' || p.name === 'supports')) return;
    if (!sels.some((s) => s === '.gamut-palette-solve' || s === '.gamut-palette-solve:not(.gamut-palette-audit)')) return;
    rule.walkDecls(/^--gamut--k/, (d) => {
      if (d.value !== 'initial') psPreVars.add(d.prop);
    });
  });
  if (psIfRule && psPreVars.size) {
    const ifText = psIfRule.toString();
    const alreadyDeclared = new Set();
    psIfRule.walkDecls((d) => { alreadyDeclared.add(d.prop); });
    for (const k of [...psPreVars].sort()) {
      if (alreadyDeclared.has(k) || ifText.includes(`var(${k}`)) continue;
      psIfRule.append({ prop: k, value: 'initial' });
    }
  }
  const cmpProp = (a, b) => {
    const pa = a.prop ?? '', pb = b.prop ?? '';
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  };
  for (const rule of psRules) {
    const sorted = [...rule.nodes].sort(cmpProp);
    rule.removeAll();
    for (const n of sorted) rule.append(n);
  }
  return root.toString();
}

export function compileContrastBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildContrastDags();
  const fnByPart = new Map();
  const partChunks = [];
  const perPart = {};
  const WIDE_PARTS = new Set(['apca-text', 'wcag-cvd', 'brand-repair', 'theme-solve']);
  const SHARED_CA_PARTS = new Set(['apca-text', 'wcag-cvd', 'brand-repair', 'theme-solve', 'cvd-sim']);

  for (const partName of CONTRAST_PARTS) {
    const { dag, cvdEntry, scheduleOpts, clsOpts, fnOpts } = dags.get(partName);
    const bank = BANK_O_PARTS.has(partName) ? 'o' : 't';
    // contrast-score may sit on one element with a text part or delta-e: it borrows none.
    // daltonize's only color is the input: registered, one it can't read would paint transparent and not the parent's color
    // system's tokens are text until something reads them, and a registered color is computed on every page that has it.
    // cvd-sim's one candidate is an input read three times: registering it costs 3% more than it saves.
    const sched = scheduleDag(dag, ['contrast-score', 'daltonize', 'system', 'cvd-sim'].includes(partName) ? scheduleOpts : { ...scheduleOpts, bankSlots: { ...sharedBankSlots(bank, clsOpts.extraRegisters), num: 0 } });
    const isCa = SHARED_CA_PARTS.has(partName);
    const isWide = WIDE_PARTS.has(partName);
    // Only classes have optional cascade inputs. Function arguments
    // retain their own defaults and always supply a complete tree.
    const entry = partName === 'contrast-color' ? makeContrastColorEntry(true) : null;
    const classSched = entry ? scheduleDag(entry.dag,
      { ...entry.scheduleOpts, bankSlots: { ...sharedBankSlots(bank), num: 0 } }) : sched;
    const cls = lowerClass(entry?.dag ?? dag, classSched, isCa ? { ...clsOpts, contentAddress: '--gamut--cs-' } : clsOpts);
    let normCss = normalizeSharedPartCss(cls.css, {
      partName,
      selector: clsOpts.selector,
      prefix: clsOpts.prefix,
      isWide,
      isCa,
    });
    if (partName === 'cvd-sim' && dags.get('cvd-sim').singleDag) {
      const sDag = dags.get('cvd-sim').singleDag;
      const sSched = scheduleDag(sDag, { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 });
      const sCls = lowerClass(sDag, sSched, { selector: '.gamut-cvd-sim', prefix: '--gamut--oc-' });
      const outM = /(--gamut-out:\s*)([^;]+)(;)/.exec(normCss);
      const sRuleM = /\.gamut-cvd-sim\s*\{\s*([^}]+)\}/.exec(sCls.css);
      if (outM && sRuleM) {
        const sDecls = sRuleM[1].trim().replace(/--gamut--oc-qg?\d+:\s*var\(--gamut-in,\s*black\);?\s*/g, '');
        normCss = normCss.replace(outM[0], `--gamut--oc-all: ${outM[2].trim()}; --gamut-out: var(--gamut--oc-all);`);
        normCss += `\n${IF_SUPPORTS} {\n  .gamut-cvd-sim {\n    ${sDecls}\n    --gamut--oc-m: if(style(--gamut-severity: 0): 0; style(--gamut-cvd: color(srgb-linear 1 0 0)): 1; style(--gamut-cvd: color(srgb-linear 0 0 1)): 3; style(--gamut-cvd: color(srgb-linear 0 1 0)): 2; style(--gamut-cvd): 4; else: 2);\n    --gamut-out: if(style(--gamut--oc-m: 0): var(--gamut--oc-0); style(--gamut--oc-m: 1): var(--gamut--oc-p); style(--gamut--oc-m: 2): var(--gamut--oc-d); style(--gamut--oc-m: 3): var(--gamut--oc-t); else: var(--gamut--oc-all));\n  }\n}`;
      }
    }

    partChunks.push({ partName, bank, css: normCss });

    // Compile opt-in CVD modifier chunk (`apca-cvd`, `brand-cvd`, `theme-cvd`) through the same bank pooler!
    let cvdSched = null;
    if (cvdEntry) {
      const cvdName = cvdEntry.dag.name;
      cvdSched = scheduleDag(cvdEntry.dag, { ...cvdEntry.scheduleOpts, bankSlots: { ...sharedBankSlots(bank, cvdEntry.clsOpts.extraRegisters), num: 0 } });
      const cvdCls = lowerClass(cvdEntry.dag, cvdSched, isCa ? { ...cvdEntry.clsOpts, contentAddress: '--gamut--cs-' } : cvdEntry.clsOpts);
      const cvdNormCss = normalizeSharedPartCss(cvdCls.css, {
        partName: cvdName,
        selector: cvdEntry.clsOpts.selector,
        prefix: cvdEntry.clsOpts.prefix,
        isWide,
        isCa,
      });
      partChunks.push({ partName: cvdName, bank, css: cvdNormCss });
    }

    let fnCss = null;
    if (fnOpts) {
      if (partName === 'apca-text') {
        const fastSrgbFn = buildApcaFastSrgbFn();
        const fastWideFn = lowerFn(dag, sched, pool, {
          fnName: '--gamut--apca-fast-wide',
          outProp: '--gamut-text',
          args: ['--gamut-bg', '--gamut-fg none', '--gamut-lc none'],
          fallback: 'transparent',
        });
        const cvdSrgbFn = buildApcaSrgbFastFn();
        const cvdWideFn = lowerFn(cvdEntry.dag, cvdSched, pool, { ...cvdEntry.fnOpts, fnName: '--gamut--apca-wide' });
        const fastArgs = 'var(--gamut-bg), var(--gamut-fg), var(--gamut-lc)';
        const cvdArgs = 'var(--gamut-bg), var(--gamut-fg), var(--gamut-lc), var(--gamut-severity)';
        const noSev = '(not style(--gamut-severity)) or style(--gamut-severity: none) or style(--gamut-severity: 0)';
        const isWideCond = 'style(--gamut-target: display-p3) or style(--gamut-target: rec2020)';
        const dispatchCss = `@function --gamut-apca-text(--gamut-bg, --gamut-fg: none, --gamut-lc: none, --gamut-severity: none) returns <color> {\n`
          + `  result: if((${noSev}) and (${isWideCond}): --gamut--apca-fast-wide(${fastArgs}); ${noSev}: --gamut--apca-fast-srgb(${fastArgs}); ${isWideCond}: --gamut--apca-wide(${cvdArgs}); else: --gamut--apca-srgb(${cvdArgs}));\n}`;
        fnCss = [fastSrgbFn, fastWideFn.css, cvdSrgbFn, cvdWideFn.css, dispatchCss].join('\n');
      } else if (partName === 'brand-repair') {
        const fastFn = lowerFn(dag, sched, pool, {
          fnName: '--gamut--brand-fast',
          outProp: '--gamut-out',
          args: ['--gamut-in', '--gamut-bg none', '--gamut-peer none', '--gamut-lc none', '--gamut-sep none'],
          fallback: 'var(--gamut-in)',
        });
        const cvdFn = lowerFn(cvdEntry.dag, cvdSched, pool, { ...cvdEntry.fnOpts, fnName: '--gamut--brand-cvd' });
        const fastArgs = 'var(--gamut-in), var(--gamut-bg), var(--gamut-peer), var(--gamut-lc), var(--gamut-sep)';
        const cvdArgs = `${fastArgs}, var(--gamut-severity)`;
        const noSev = '(not style(--gamut-severity)) or style(--gamut-severity: none) or style(--gamut-severity: 0)';
        const dispatchCss = `@function --gamut-brand-repair(--gamut-in, --gamut-bg: none, --gamut-peer: none, --gamut-lc: none, --gamut-sep: none, --gamut-severity: none) returns <color> {\n`
          + `  result: if(${noSev}: --gamut--brand-fast(${fastArgs}); else: --gamut--brand-cvd(${cvdArgs}));\n}`;
        fnCss = [fastFn.css, cvdFn.css, dispatchCss].join('\n');
      } else if (partName === 'contrast-score') {
        // Call-by-need 2-thunk split: WCAG calls skip APCA power/toe/probe; APCA calls skip WCAG.
        // Both thunks pack their 10-bit integer into xyz.x and share one exact 10-bit decoder `--gamut--d-cs10`.
        const cs10Rb = emitBitReadback({
          cls: '.cs10',
          resProp: '--c',
          resVar: 'var(--c)',
          space: 'xyz',
          specs: [{ outProp: '--q', bits: 10, chExpr: 'x', rawInt: true }],
        });
        const decodeHelper = `@function --gamut--d-cs10(--c <color>) returns <number> {\n  result: ${cs10Rb.ifDecls[0].expr};\n}`;
        const lowerMetricQ = (metric, fnTag) => {
          const mDag = dag.meta.csFnDags[metric];
          const mSched = scheduleDag(mDag, { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 });
          return lowerFn(mDag, mSched, pool, {
            fnName: fnTag,
            outProp: '--gamut--cs-q',
            returnType: '<color>',
            args: ['--gamut-fg', '--gamut-bg'],
            fallback: 'color(xyz 0 0 0)',
          }).css;
        };
        const wcagThunk = lowerMetricQ('wcag', '--gamut--contrast-score-wcag');
        const apcaThunk = lowerMetricQ('apca', '--gamut--contrast-score-apca');
        const wcagRes = 'calc(1 + 20 / 1023 * --gamut--d-cs10(--gamut--contrast-score-wcag(var(--gamut-fg), var(--gamut-bg))))';
        const apcaRes = 'calc(-108 + 216 / 1023 * --gamut--d-cs10(--gamut--contrast-score-apca(var(--gamut-fg), var(--gamut-bg))))';
        const dispatchCss = `@function --gamut-contrast-score(--gamut-fg: black, --gamut-bg: white, --gamut-metric: wcag) returns <number> {\n  result: 0;\n  @supports (color: if(style(--a: b): red)) and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) {\n    result: if(style(--gamut-metric: apca): ${apcaRes}; else: ${wcagRes});\n  }\n}`;
        fnCss = [decodeHelper, wcagThunk, apcaThunk, dispatchCss].join('\n');
      } else {
        const fnOut = lowerFn(dag, sched, pool, fnOpts);
        fnCss = fnOut.css;
      }
      fnByPart.set(partName, fnCss);
    }

    perPart[partName] = {
      bank,
      rawBytes: Buffer.byteLength(cls.css),
      barriers: classSched.stats.barrierCount,
      concreteTokens: classSched.stats.concreteTokens,
      symbolicTokens: classSched.stats.symbolicTokens,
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
