// Typed Color-Math DAG Bundle for `analysis` (`modules/dag/bundles/analysis.mjs`):
// All 6 analysis parts authored once as typed SSA DAGs and lowered mechanically to:
//   1. Pure-CSS class rules (`lowerClass`, 0 `@function`, 0 `var(--typed-color, 0)`, 37 `@property`)
//   2. Native Chrome `@function` bundle (`lowerFn`, depth-indexed pool -> 0 Blink hash-order cycles)
//   3. Pure-JS static-fold evaluator (`evalDag`)
//
// Parts:
//   1. `minde-3d`       — 3-step Momentum-Free CNL 3D OKLab MINDE (all 5 `--gamut-target` gamuts)
//   2. `ciede2000-fit`  — 4-step 2-Jacobian Frozen Coordinate-Newton CIEDE2000 GMA (shared CNL helpers)
//   3. `cam16-fit`      — 11-eval Frozen-Jacobian CAM16-UCS GMA (shared CNL helpers)
//   4. `paint-unmix`    — Closed-form Cramer's rule 4-pigment Kubelka-Munk inverse paint unmixer
//   5. `color-extract`  — Shared-exponent RGBE + exact 8-bit sRGB channel extractor (84 `@container`s)
//   6. `delta-e`        — Sharma (2005) CIEDE2000, OKLab ΔE, CIE76 (`--gamut--rb-d` readout register)
// SPDX-License-Identifier: MIT

import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { Dag } from '../ir.mjs';
import { sharedBankSlots } from '../../bundle-abi.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { evalDag } from '../eval-js.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from '../../cam16-fit-hw.mjs';
import { IF_SUPPORTS, NOT_IF_SUPPORTS, NOT_ALPHA_SUPPORTS } from '../../common.mjs';
import { emitBitReadback, readbackFunctions } from '../../metrics.mjs';

export const ANALYSIS_PARTS = [
  'minde-3d',
  'ciede2000-fit',
  'cam16-fit',
  'paint-unmix',
  'color-extract',
  'delta-e',
];

const GMA_TARGETS = ['srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb'];
const GMA_PARTS = new Set(['minde-3d', 'ciede2000-fit', 'cam16-fit']);
const BANK_O_PARTS = new Set(['minde-3d', 'ciede2000-fit', 'cam16-fit', 'paint-unmix']);

// ---- Shared GMA Target & CNL (Coordinate-Newton / Line-Search) DAG Helpers ----

function addGmaTarget(d) {
  return d.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true, syntax: GMA_TARGET_ENUM });
}

function createCnlHelpers(d, tgt) {
  const clipTgt = (c) => d.rel(c, tgt, [d.clamp(0, 'r', 1), d.clamp(0, 'g', 1), d.clamp(0, 'b', 1)], 1);

  const perturbTgt = (curE, lane, h) =>
    d.rel(curE, tgt, ['r', 'g', 'b'].map((c, i) => (i === lane ? d.add(c, d.num(h, 5)) : c)), 1);

  const applyCoordStep = (curE, uR, uG, uB) => {
    const dR = d.rel(uR, tgt, ['alpha', null, null], 1);
    const dG = d.rel(uG, tgt, [null, 'alpha', null], 1);
    const dB = d.rel(uB, tgt, [null, null, 'alpha'], 1);
    const D = d.mix(tgt, dR, d.mix(tgt, dG, dB));
    return d.rel(d.mix(tgt, curE, D), tgt, ['r', 'g', 'b'].map((c) => d.clamp(0, d.sub(d.mul(2, c), 0.5), 1)), 1);
  };

  const applyLineSearch = (curE, eTry, alGateColor, alphaMax = 2.0) => {
    const sGain = alphaMax / 2;
    const alGate = d.rel(alGateColor, tgt, [null, null, null], 'alpha');
    const invCur = d.rel(curE, tgt, ['r', 'g', 'b'].map((c) => d.sub(1, c)), 1);
    const midDiff = d.mix(tgt, eTry, invCur);
    const shfCh = (c) => {
      const term = d.mul(d.sub('alpha', 0.5), d.sub(d.mul(2, c), 1));
      return d.add(0.5, sGain === 1 ? term : d.mul(d.num(sGain, 5), term));
    };
    const shifted = d.rel(d.mix(tgt, d.rel(midDiff, tgt, ['r', 'g', 'b'], null), alGate), tgt, ['r', 'g', 'b'].map(shfCh), 1);
    const curQ = d.rel(curE, tgt, ['r', 'g', 'b'].map((c) => d.mul(0.25, c)), 1);
    return d.rel(d.mix(tgt, curQ, shifted), tgt, ['r', 'g', 'b'].map((c) => d.clamp(0, d.sub(d.mul(8, c), 2), 1)), 1);
  };

  const negSpace = (c, space, center0 = 0) => {
    const [c0, c1, c2] = space.startsWith('xyz') ? ['x', 'y', 'z'] : ['l', 'a', 'b'];
    const ch0 = center0 === 0 ? d.neg(c0) : d.sub(center0, c0);
    return d.rel(c, space, [ch0, d.neg(c1), d.neg(c2)], 1);
  };

  const sqLane = (c, space, lane, { center0 = 0, scale = 1, w0 = null } = {}) => {
    const [c0, c1, c2] = space.startsWith('xyz') ? ['x', 'y', 'z'] : ['l', 'a', 'b'];
    const d0 = center0 === 0 ? d.ch(c0) : d.sub(c0, center0);
    const t0 = w0 ? d.mul(w0, d0, d0) : d.mul(d0, d0);
    const raw = d.add(t0, d.mul(c1, c1), d.mul(c2, c2));
    const sq = scale === 1 ? raw : d.mul(d.num(scale, 5), raw);
    return d.rel(c, space, [lane === 0 ? sq : null, lane === 1 ? sq : null, lane === 2 ? sq : null], 1);
  };

  return { clipTgt, perturbTgt, applyCoordStep, applyLineSearch, negSpace, sqLane };
}

// ---- Part 1: minde-3d (3-step Momentum-Free CNL 3D OKLab MINDE) ----

export function buildMinde3dDag() {
  const d = new Dag('minde-3d');
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'transparent', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const wl = d.input('--gamut-wl', { kind: 'num', defaultVal: 1 });
  const tgt = addGmaTarget(d);
  const cnl = createCnlHelpers(d, tgt);

  const h0 = 0.04, fdH = 0.004, firstAlpha = 0.60, secondAlpha = 0.90, alphaMax = 2.0, momentumBeta = 0.25;
  const aScale = 0.5 / alphaMax;

  const nt = d.pin(
    d.rel(inSafe, 'oklab', [d.sub(0.5, d.mul(0.25, 'l')), d.mul(-0.25, 'a'), d.mul(-0.25, 'b')], 1),
    { name: 'nt', reason: 'minde-neg-target' },
  );
  const evalW = (eExpr) => d.mix(
    'oklab',
    d.rel(eExpr, 'oklab', [d.add(0.5, d.mul(0.25, 'l')), d.mul(0.25, 'a'), d.mul(0.25, 'b')], 1),
    nt,
  );
  const sqW = (c, lane) => cnl.sqLane(c, 'oklab', lane, { center0: 0.5, w0: wl });
  const uExpr = d.add(0.5, d.div(d.sub('l', 'a'), d.max(1e-12, d.mul(8, 'b'))));
  const projCos = (Wp, negW0, nW, alphaExpr) => {
    const inner = d.mix('oklab', d.mix('oklab', nW, sqW(Wp, 1)), sqW(d.mix('oklab', Wp, negW0), 2));
    return d.rel(inner, 'oklab', [null, null, null], alphaExpr);
  };
  const alUd0 = d.add(0.5, d.mul(d.num(firstAlpha, 4), d.clamp(-0.5, d.mul(d.num(h0, 4), uExpr), 0.5)));
  const alUd1 = d.add(0.5, d.mul(d.num(secondAlpha, 4), d.clamp(-0.5, d.mul(d.num(fdH, 4), uExpr), 0.5)));
  const alUdF = d.add(0.5, d.clamp(-0.5, d.mul(d.num(fdH, 4), uExpr), 0.5));
  const alLs = d.add(0.5, d.mul(d.num(aScale, 4), d.clamp(0, uExpr, alphaMax)));

  let curE = cnl.clipTgt(inSafe);
  let prevE = null;

  for (let k = 0; k < 3; k++) {
    const isFirst = k === 0;
    const isSecond = k === 1;
    const h = isFirst ? h0 : fdH;
    const alUd = isFirst ? alUd0 : isSecond ? alUd1 : alUdF;

    const W0 = evalW(curE);
    const negW0 = cnl.negSpace(W0, 'oklab', 1);
    const nW = sqW(W0, 0);

    const WR = evalW(cnl.perturbTgt(curE, 0, h));
    const WG = evalW(cnl.perturbTgt(curE, 1, h));
    const WB = evalW(cnl.perturbTgt(curE, 2, h));

    const dR = d.rel(projCos(WR, negW0, nW, alUd), tgt, ['alpha', null, null], 1);
    const dG = d.rel(projCos(WG, negW0, nW, alUd), tgt, [null, 'alpha', null], 1);
    const dB = d.rel(projCos(WB, negW0, nW, alUd), tgt, [null, null, 'alpha'], 1);
    const D = d.mix(tgt, dR, d.mix(tgt, dG, dB));

    if (isFirst || isSecond) {
      const nextE = d.pin(
        d.rel(d.mix(tgt, curE, D), tgt, ['r', 'g', 'b'].map((c) => d.clamp(0, d.sub(d.mul(2, c), 0.5), 1)), 1),
        { name: `e${k + 1}`, reason: 'minde-step' },
      );
      prevE = curE;
      curE = nextE;
      continue;
    }

    // Heavy-Ball momentum on step 3: try = clamp(0, 4*mix(0.5*curE, mix(D, 0.5 + beta*(2*mix(curE, 1-prevE) - 1))) - 1, 1)
    const invPrev = d.rel(prevE, tgt, ['r', 'g', 'b'].map((c) => d.sub(1, c)), 1);
    const mDiff = d.mix(tgt, curE, invPrev);
    const mSc = d.rel(mDiff, tgt, ['r', 'g', 'b'].map((c) => d.add(0.5, d.mul(d.num(momentumBeta, 4), d.sub(d.mul(2, c), 1)))), 1);
    const dm = d.mix(tgt, D, mSc);
    const halfCur = d.rel(curE, tgt, ['r', 'g', 'b'].map((c) => d.mul(0.5, c)), 1);
    const eTry = d.pin(
      d.rel(d.mix(tgt, halfCur, dm), tgt, ['r', 'g', 'b'].map((c) => d.clamp(0, d.sub(d.mul(4, c), 1), 1)), 1),
      { name: 't2', reason: 'minde-ls-try' },
    );
    const WT = evalW(eTry);
    curE = cnl.applyLineSearch(curE, eTry, projCos(WT, negW0, nW, alLs), alphaMax);
  }

  const out = d.keepAlpha(curE, rawIn, { space: 'srgb-linear' });
  d.output('--gamut-out', out);
  return d;
}

// ---- Part 2: ciede2000-fit (4-step 2-Jacobian Frozen Coordinate-Newton CIEDE2000 GMA) ----

export function buildCiede2000FitDag() {
  const d = new Dag('ciede2000-fit');
  const lIn = d.input('--gamut-c2k-l', { kind: 'num', defaultVal: 55 });
  const cIn = d.input('--gamut-c2k-c', { kind: 'num', defaultVal: 110 });
  const hIn = d.input('--gamut-c2k-h', { kind: 'num', defaultVal: 40 });
  const lchFallback = d.color('lch', [lIn, cIn, hIn], 1);
  const rawIn = d.input('--gamut-in', { kind: 'color', fallback: lchFallback, noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const tgt = addGmaTarget(d);
  const cnl = createCnlHelpers(d, tgt);

  const h0 = 0.08, fdH = 0.015, alphas = [0.55, 0.85, 0.5, 1.0], alphaMax = 2.0;
  const aScale = 0.5 / alphaMax;
  const pi = d.raw('pi', { kind: 'num', range: [Math.PI, Math.PI], jsEval: () => Math.PI });
  const PI180 = d.div(pi, 180);
  const PI90 = d.div(pi, 90);
  const PI60 = d.div(pi, 60);
  const PI45 = d.div(pi, 45);
  const PI30 = d.div(pi, 30);
  const PI6 = d.div(pi, 6);
  const PI3 = d.div(pi, 3);
  const PI35 = d.mul(0.35, pi);

  const labSq = (c, lane, scale = 1) => cnl.sqLane(c, 'lab', lane, { center0: 50, scale });
  const negLab = (c) => cnl.negSpace(c, 'lab', 100);

  // Analytical Lab Gradient & Residual expressions (100% interval-proven)
  const qL = d.sub(d.mul(0.5, d.add('l', 'a')), 50);
  const qL2 = d.pow(qL, 2);
  const q20 = d.add(20, qL2);
  const sqL = d.hypot(d.num(4.472136, 6), qL);
  const slL = d.add(1, d.div(d.mul(0.015, qL2), sqL));
  const dLA = d.sub('l', 'a');
  const gLCh = d.clamp(
    0,
    d.add(50, d.mul(0.25, d.div(dLA, d.pow(slL, 2)), d.sub(1, d.div(d.mul(dLA, 0.0075, qL, d.add(40, qL2)), d.mul(q20, d.add(sqL, d.mul(0.015, qL2))))))),
    100,
  );
  const wLCh = d.clamp(0, d.add(50, d.div(d.mul(0.25, dLA), slL)), 100);

  const dh2 = d.mul(PI180, d.sub('h', d.mul(4, 'l')));
  const tExpr = d.add(
    1,
    d.mul(-0.17, d.cos(d.sub(d.mul(PI180, 'h'), PI6))),
    d.mul(0.24, d.cos(d.mul(PI90, 'h'))),
    d.mul(0.32, d.cos(d.add(d.mul(PI60, 'h'), PI30))),
    d.mul(-0.2, d.cos(d.sub(d.mul(PI45, 'h'), PI35))),
  );
  const cPos = d.max(0, 'c');
  // Scale primed (a', b') by 10 (keeps chroma 100x above Chrome's lch powerless-hue floor while
  // keeping lab<->lch XYZ-D50 round-trip exact to 6.5e-4 deg in evalDag!).
  const shC = d.add(1, d.mul(0.0015, cPos, tExpr));
  const hm275 = d.sub('h', 275);
  const exH = d.exp(d.mul(d.num(-0.0016, 4), hm275, hm275));
  const rcH = d.div(1, d.sqrt(d.add(1, d.pow(d.div(250, d.max(0.01, 'c')), 7))));
  const rtAl = d.sub(1, d.mul(d.sin(d.mul(PI3, exH)), rcH));

  const amb = d.max(1e-4, d.sub('a', 'b'));
  const aPos = d.max(0, 'a');
  const scE = d.add(1, d.mul(0.045, aPos));
  const yC = d.div(d.mul(2, d.sub('a', d.mul(2, 'b'))), scE);
  const lm50 = d.sub('l', 50);
  const yH = d.mul(0.08, d.sqrt(d.max(0, d.mul('b', amb))), lm50);
  const hRt = d.sub(1, 'alpha');
  const dyC = d.div(d.add(1, d.mul(0.09, 'b')), d.mul(scE, scE));
  // Factor the hue derivative out of the chroma derivative. Lab a and b
  // carry the two signed terms. L = 50 + 50 * coefficient lies in [0, 100]:
  // b >= 0 and amb = max(1e-4, a - b), so the multiplier on lm50 is in [-1, 1].
  const gradBase = d.mul(d.sub(yC, d.mul(hRt, yH)), dyC);
  const gradHue = d.sub(d.mul(0.08, 'b', lm50), d.mul(hRt, yC, d.sqrt(d.max(0, d.div('b', amb)))));
  const gradMix = d.add(50, d.mul(lm50, d.sub(1, d.div(d.mul(0.03, amb), d.add(1, d.mul(0.015, aPos))))));

  // Single Source Barrier Register p1 (evaluates inSafe ONCE across the entire ciede2000-fit DAG!)
  const sg0Lab = d.rel(
    inSafe,
    'lab',
    ['l', 'a', 'b'],
    d.add(0.5, d.mul(0.25, d.sub(1, d.div(1, d.sqrt(d.add(1, d.pow(d.div(25, d.max(0.001, d.hypot('a', 'b'))), 7))))))),
  );
  const p1 = d.pin(
    d.rel(sg0Lab, 'lab', ['l', d.add(d.mul(20, 'alpha', 'a'), 0.005), d.mul(10, 'b')], 'alpha'),
    { name: 'p1', reason: 'c2k-src' },
  );

  const sg0 = d.rel(p1, 'lab', [null, null, null], 'alpha');
  const p1N = d.rel(p1, 'lab', ['l', 'a', 'b'], 1);
  // Recover exact Lab of inSafe directly from pinned p1 (carries alpha = sg0 -> eliminates 3 extra inSafe reads & pm mix!)
  const inLabP1 = d.rel(p1, 'lab', ['l', d.div(d.sub('a', 0.005), d.mul(20, d.max(0.5, 'alpha'))), d.mul(0.1, 'b')], 'alpha');
  const sL1 = d.rel(p1, 'lab', [null, 'l', null], 1);
  const sH1a = d.rel(p1, 'lch', [d.mul(0.25, 'h'), null, null], 1);
  const sC1a = d.rel(p1, 'lab', [null, null, d.mul(0.1, d.hypot('a', 'b'))], null);
  const sL1q = d.sub('l', 50);
  const sL1q2 = d.pow(sL1q, 2);
  const sSL1 = d.add(1, d.div(d.mul(0.015, sL1q2), d.hypot(d.num(4.472136, 6), sL1q)));
  const sALL = d.rel(p1, 'lab', [null, d.div(1, d.pow(sSL1, 2)), null], 1);

  // Initial Clip e0 & Single-LCH Double-Angle Metric A_0 at mid0
  const e0 = d.pin(cnl.clipTgt(inLabP1), { name: 'e0', reason: 'init-clip' });
  const mid0 = d.mix('lab', inLabP1, d.rel(e0, 'lab', ['l', 'a', 'b'], null));
  const pm = d.rel(
    mid0,
    'lab',
    ['l', d.add(d.mul(20, 'alpha', 'a'), 0.005), d.mul(10, 'b')],
    'alpha',
  );
  const mq = d.rel(pm, 'lch', [d.div(100, d.add(1, d.mul(0.0045, cPos))), d.div(100, shC), d.mul(2, 'h')], rtAl);
  const mR = d.max(1e-4, d.hypot('a', 'b'));
  const mQP = d.mul(0.5e-4, d.add(d.mul('l', 'l'), d.mul('a', 'a'), d.mul('b', 'b')));
  const mQD = d.mul(0.5e-4, d.sub(d.mul('l', 'l'), d.add(d.mul('a', 'a'), d.mul('b', 'b'))));
  const mU = d.add(d.div(d.mul(mQD, 'a'), mR), d.mul(1e-4, 'l', d.sub(1, 'alpha'), 'b'));
  const mV = d.sub(d.div(d.mul(mQD, 'b'), mR), d.mul(1e-4, 'l', d.sub(1, 'alpha'), 'a'));
  const a01 = d.rel(mq, 'lab', [d.add(50, mQP, mU), mV, d.sub(mQP, mU)], null);
  const a0 = d.pin(
    d.rel(d.mix('lab', a01, sg0), 'lab', [d.add(50, d.mul(4, 'alpha', 'alpha', d.sub('l', 50))), d.mul(2, 'alpha', 'a'), 'b'], 1),
    { name: 'a0', reason: 'c2k-metric' },
  );
  const negA0 = negLab(a0);

  // Pinned J0 (pr00/pr10/pr20) shared across m1, Step 0, and Step 1
  const negU0 = negLab(e0);
  const du0 = [
    d.pin(d.mix('lab', d.rel(cnl.perturbTgt(e0, 0, h0), 'lab', ['l', 'a', 'b'], 1), negU0), { name: 'pr00', reason: 'c2k-j0-r' }),
    d.pin(d.mix('lab', d.rel(cnl.perturbTgt(e0, 1, h0), 'lab', ['l', 'a', 'b'], 1), negU0), { name: 'pr10', reason: 'c2k-j0-g' }),
    d.pin(d.mix('lab', d.rel(cnl.perturbTgt(e0, 2, h0), 'lab', ['l', 'a', 'b'], 1), negU0), { name: 'pr20', reason: 'c2k-j0-b' }),
  ];

  // Rayleigh Quotient m1
  const rhoChan = (du, lane) => {
    const sqA = labSq(du, 1);
    const dL2 = d.rel(du, 'lab', [null, null, d.mul(d.sub('l', 50), d.sub('l', 50))], 1);
    const lPart = d.rel(d.mix('lab', dL2, sALL), 'lab', [null, null, d.mul('a', 'b')], 1);
    const Q = d.rel(du, 'lab', [d.add(50, d.mul(0.01, 'a', 'a')), d.mul(0.02, 'a', 'b'), d.mul(0.01, 'b', 'b')], 1);
    const chPart = d.rel(
      d.mix('lab', labSq(d.mix('lab', Q, a0), 1), labSq(d.mix('lab', Q, negA0), 2)),
      'lab',
      [null, null, d.mul(100, d.sub('a', 'b'))],
      1,
    );
    const val = d.clamp(0, d.div(d.mul(20, 'b'), d.max(1e-12, 'a')), 100);
    return d.rel(d.mix('lab', sqA, d.mix('lab', lPart, chPart)), 'lab', [lane === 0 ? val : null, lane === 1 ? val : null, lane === 2 ? val : null], 1);
  };
  const m1 = d.pin(d.mix('lab', rhoChan(du0[0], 0), d.mix('lab', rhoChan(du0[1], 1), rhoChan(du0[2], 2))), { name: 'm1', reason: 'c2k-rayleigh' });
  const rhoL = [
    d.rel(m1, 'lab', ['l', null, null], 1),
    d.rel(m1, 'lab', ['a', null, null], 1),
    d.rel(m1, 'lab', ['b', null, null], 1),
  ];

  // Analytical Gradient & Residual Evaluators
  const p2Of = (eExpr) => d.rel(
    d.mix('lab', d.rel(eExpr, 'lab', ['l', 'a', 'b'], null), sg0),
    'lab',
    ['l', d.add(d.mul(20, 'alpha', 'a'), 0.005), d.mul(10, 'b')],
    1,
  );
  const mhOf = (p2) => d.mix(
    'lch',
    d.rel(d.mix('lch', p2, p1N, { hue: 'shorter' }), 'lch', [null, 'c', 'h'], 1),
    sH1a,
  );
  const shOf = (mh) => d.rel(mh, 'lch', [d.add(50, d.div(d.mul(50, d.sin(dh2)), shC)), d.mul(0.1, 'c'), 0], rtAl);

  // The final gradient and line search share this chroma residual. Storing
  // it as a CSS color shifts Firefox's P3 magenta fit by more than 0.5/255.
  const chromaResidual = mh => d.lockF64(d.mix('lab', shOf(mh), sC1a), 'c2k-chroma-residual');
  const evalGrad = (eExpr) => {
    const aL = d.rel(d.mix('lab', d.rel(eExpr, 'lab', ['l', null, null], 1), sL1), 'lab', [gLCh, null, null], 1);
    const p2 = p2Of(eExpr);
    const mhRaw = d.mix('lch', p2, p1N, { hue: 'shorter' });
    const mh = d.mix('lch', d.rel(mhRaw, 'lch', [null, 'c', 'h'], 1), sH1a);
    const partials = d.rel(chromaResidual(mh), 'lab', [gradMix, gradBase, gradHue], 1);
    const chromaStep = d.add(50, d.mul(0.25, 'a'), d.mul(0.005, d.sub('l', 50), 'b'));
    const wRaw = d.rel(partials, 'lab', [d.clamp(0, chromaStep, 100), 'b', null], 1);
    const h2b = d.rel(d.rel(mhRaw, 'lch', [50, d.div(100, shC), 90], 1), 'lab', [null, null, 'b'], 1);
    const tA = d.rel(d.mix('lab', wRaw, h2b), 'lab', [null, d.mul(4, d.sub('l', 50)), d.mul(0.01, 'a', 'b')], null);
    const h2 = d.rel(d.rel(p2, 'lch', [d.mul(0.25, 'h'), 0, 0], 1), 'lab', ['l', null, null], null);

    // Adding that hue in LCh rotates the two opponent axes together.
    const direction = d.mix('lab', d.mix('lab', tA, h2), sg0);
    const turned = d.rel(direction, 'lch', ['l', 'c', d.add('h', d.mul(4, 'l'))], 'alpha');
    const gCH = d.rel(turned, 'lab', [null, d.mul(0.5, 'alpha', 'a'), d.mul(0.25, 'b')], 1);
    return { expr: d.mix('lab', aL, gCH), mh };
  };

  const evalW = (eExpr, mhReuse = null) => {
    const aL = d.rel(d.mix('lab', d.rel(eExpr, 'lab', ['l', null, null], 1), sL1), 'lab', [wLCh, null, null], 1);
    const mh = mhReuse ?? mhOf(p2Of(eExpr));
    const wCH = d.rel(
      chromaResidual(mh),
      'lab',
      [null, d.mul(0.25, d.sub(yC, d.mul(hRt, yH))), d.mul(0.25, d.sqrt(d.max(1e-6, d.sub(1, d.mul(hRt, hRt)))), yH)],
      1,
    );
    return d.mix('lab', aL, wCH);
  };

  // Coordinate step & line search
  const coordFromDu = (du, gReg, nG, alphaGain, hStep, rhoExpr) => {
    const numA = d.rel(d.mix('lab', nG, labSq(d.mix('lab', du, gReg), 2, 4)), 'lab', [null, d.sub('a', 'b'), null], 1);
    const denB = labSq(du, 2);
    const stepAlpha = d.add(
      0.5,
      d.mul(d.num(alphaGain, 4), d.clamp(-0.5, d.div(d.mul(d.num(10 * hStep, 4), d.add('a', 'b')), d.max(1e-12, d.mul('l', 'b'))), 0.5)),
    );
    return d.rel(d.mix('lab', d.mix('lab', numA, denB), rhoExpr), 'lab', [null, null, null], stepAlpha);
  };

  let curE = e0;
  let savedDu2 = null;
  for (let k = 0; k < 4; k++) {
    const isLast = k === 3;
    const hStep = k < 2 ? h0 : fdH;
    const gr = evalGrad(curE);
    const G = d.pin(gr.expr, { name: `gr${k}`, reason: 'c2k-grad' });
    const nG = labSq(G, 1);

    let dus;
    if (k < 2) {
      dus = du0;
    } else if (k === 2) {
      const negU = negLab(curE);
      const eR = d.mix('lab', d.rel(cnl.perturbTgt(curE, 0, fdH), 'lab', ['l', 'a', 'b'], 1), negU);
      const eG = d.mix('lab', d.rel(cnl.perturbTgt(curE, 1, fdH), 'lab', ['l', 'a', 'b'], 1), negU);
      const eB = d.mix('lab', d.rel(cnl.perturbTgt(curE, 2, fdH), 'lab', ['l', 'a', 'b'], 1), negU);
      savedDu2 = [
        d.pin(eR, { name: 'pr02', reason: 'c2k-j2-r' }),
        d.pin(eG, { name: 'pr12', reason: 'c2k-j2-g' }),
        eB,
      ];
      dus = savedDu2;
    } else {
      dus = savedDu2;
    }

    const cand = cnl.applyCoordStep(
      curE,
      coordFromDu(dus[0], G, nG, alphas[k], hStep, rhoL[0]),
      coordFromDu(dus[1], G, nG, alphas[k], hStep, rhoL[1]),
      coordFromDu(dus[2], G, nG, alphas[k], hStep, rhoL[2]),
    );

    if (!isLast) {
      curE = d.pin(cand, { name: `e${k + 1}`, reason: 'c2k-step' });
      continue;
    }

    const eTry = d.pin(cand, { name: 't3', reason: 'c2k-ls-try' });
    const W0 = d.pin(evalW(curE, gr.mh), { name: 'w0', reason: 'c2k-w0' });
    const Wt = d.pin(evalW(eTry), { name: 'wt', reason: 'c2k-wt' });
    const lsInner = d.mix('lab', d.mix('lab', labSq(W0, 0, 0.01), labSq(Wt, 1, 0.01)), labSq(d.mix('lab', Wt, negLab(W0)), 2, 0.01));
    const lsAlpha = d.add(0.5, d.mul(d.num(aScale, 4), d.clamp(0, d.add(0.5, d.div(d.sub('l', 'a'), d.max(1e-12, d.mul(8, 'b')))), alphaMax)));
    curE = cnl.applyLineSearch(curE, eTry, d.rel(lsInner, 'lab', [null, null, null], lsAlpha), alphaMax);
  }

  const out = d.keepAlpha(curE, rawIn, { space: 'srgb-linear' });
  d.output('--gamut-out', out);
  return d;
}

// ---- Part 3: cam16-fit (11-eval Frozen-Jacobian CAM16-UCS GMA, sharing CNL helpers) ----

const M16 = [
  [0.401288, 0.650173, -0.051461],
  [-0.250268, 1.204414, 0.045854],
  [-0.002079, 0.048952, 0.953127],
];
const WP16 = [95.047, 100, 108.883];
const yFromL16 = (l) => { const f = (l + 16) / 116; return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27)); };
const LA16 = (200 / Math.PI) * yFromL16(50) / 100;
const W16 = M16.map((r) => r[0] * WP16[0] + r[1] * WP16[1] + r[2] * WP16[2]);
const D_AD = Math.min(1, Math.max(0, 1 - Math.exp((-LA16 - 42) / 92) / 3.6));
const RGB_D = W16.map((w) => D_AD * (100 / w) + 1 - D_AD);
const K4_16 = (1 / (5 * LA16 + 1)) ** 4;
const FL16 = K4_16 * LA16 + 0.1 * (1 - K4_16) ** 2 * Math.cbrt(5 * LA16);
const NC16 = yFromL16(50) / 100;
const CZ16 = 0.69 * (1.48 + Math.sqrt(NC16));
const NBB16 = 0.725 / NC16 ** 0.2;
const RGB_AW = W16.map((w, i) => { const f = (FL16 * RGB_D[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
const AWN16 = 2 * RGB_AW[0] + RGB_AW[1] + 0.05 * RGB_AW[2];
const P1K16 = (50000 / 13) * NBB16;
const K73_16 = (1.64 - 0.29 ** NC16) ** 0.73;
const FL25_16 = Math.pow(FL16, 0.25);
const M16_AD = M16.map((r, i) => r.map((v) => v * RGB_D[i] * FL16 * 100));

export function buildCam16FitDag() {
  const d = new Dag('cam16-fit');
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'transparent', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const tgt = addGmaTarget(d);
  const cnl = createCnlHelpers(d, tgt);

  const kM = 0.0228 * FL25_16 * K73_16;
  const kT = (P1K16 * 0.25) / 2000;
  const ucsOf = (src) => {
    const s1 = d.mat3(src, M16_AD, { space: 'xyz-d65', alpha: 1, minSf: 5 });
    const s2 = d.rel(s1, 'xyz-d65', ['x', 'y', 'z'].map((c) =>
      d.div(d.mul(d.sign(d.ch(c)), 400), d.add(1, d.mul(d.num(27.13, 4), d.pow(d.max(1e-30, d.abs(d.ch(c))), d.num(-0.42, 3))))),
    ), 1);
    const u1 = d.rel(s2, 'xyz-d65', [
      d.pow(d.div(d.max(1e-9, d.sub(d.add(d.mul(2, 'x'), 'y', d.mul(0.05, 'z')), 0.305)), d.num(AWN16, 5)), d.num(CZ16, 5)),
      d.div(d.add(d.sub(d.mul(11, 'x'), d.mul(12, 'y')), 'z'), 11),
      d.div(d.sub(d.add('x', 'y'), d.mul(2, 'z')), 9),
    ], d.clamp(1e-9, d.div(d.add('x', 'y', d.mul(1.05, 'z'), 0.305), 2000), 1));
    const mRd = d.max(1e-6, d.hypot('y', 'z'));
    const mEhRd = d.add(d.sub(d.mul(d.num(Math.cos(2), 5), 'y'), d.mul(d.num(Math.sin(2), 5), 'z')), d.mul(3.8, mRd));
    const mMp = d.div(
      d.log(d.add(1, d.mul(d.num(kM, 5), d.pow(d.max(1e-12, d.div(d.mul(d.num(kT, 5), mEhRd), d.max(1e-9, 'alpha'))), d.num(0.9, 2)), d.sqrt(d.max(0, 'x'))))),
      d.num(0.0228, 4),
    );
    // J' stays below 170 / 0.7. Carry J' / 255 in alpha so both
    // opponent axes can share one radial scale in XYZ.
    const lightness = d.div('x', d.add(1.5, d.mul(1.05, d.max(0, 'x'))));
    const radial = d.rel(u1, 'xyz-d65', [d.div(mMp, mRd), 'y', 'z'], lightness);
    return d.rel(radial, 'xyz-d65', [d.mul('alpha', 255), d.mul('x', 'y'), d.mul('x', 'z')], 1);
  };

  const h0 = 0.135, fdH = 0.002, g1 = 0.95, g2 = 1.0, alphaMax = 2.0;
  const fdScale = h0 / (fdH * g1);
  const dScale0 = h0;
  const dScale2 = dScale0 * (g2 / g1);
  const aScale = 0.5 / alphaMax;

  const sqCh = (c, lane) => cnl.sqLane(c, 'xyz-d65', lane);
  const projExpr = d.add(d.div(d.sub(d.mul(0.5, 'y'), d.mul(2, 'x')), d.max(1e-12, 'z')), 0.5);
  const uFromProj = (A, B, nB, nA, scale) => {
    const inner = d.mix('xyz-d65', sqCh(d.mix('xyz-d65', A, B), 0), d.mix('xyz-d65', nB, nA));
    return d.rel(inner, 'xyz-d65', [null, null, null], d.add(0.5, d.clamp(-0.5, d.mul(d.num(scale, 5), projExpr), 0.5)));
  };
  const alphaFromProj = (A, B, nB, nA) => {
    const inner = d.mix('xyz-d65', sqCh(d.mix('xyz-d65', A, B), 0), d.mix('xyz-d65', nB, nA));
    return d.rel(inner, 'xyz-d65', [null, null, null], d.add(0.5, d.mul(d.num(aScale, 5), d.clamp(0, projExpr, alphaMax))));
  };

  const uT = d.pin(cnl.negSpace(ucsOf(inSafe), 'xyz-d65'), { name: 'ut', reason: 'target-ucs' });
  const e0 = d.pin(cnl.clipTgt(inSafe), { name: 'e0', reason: 'init-clip' });

  const cnlStep = (curE, { k, hasLS, reuseJ, scaleUd }) => {
    const isFirst = k === 0;
    const h = isFirst ? h0 : fdH;
    const f0Raw = ucsOf(curE);
    const f0 = reuseJ ? f0Raw : d.pin(f0Raw, { name: `f${k}`, reason: 'step-f0' });
    const r0 = d.pin(d.mix('xyz-d65', f0, uT), { name: `r${k}`, reason: 'step-r0' });
    const nR0 = sqCh(r0, 1);

    let d0, d1, d2, nF0 = null;
    if (reuseJ) {
      ({ d0, d1, d2 } = reuseJ);
    } else {
      nF0 = isFirst ? d.pin(cnl.negSpace(f0, 'xyz-d65'), { name: `nf${k}`, reason: 'step-neg-f0' }) : cnl.negSpace(f0, 'xyz-d65');
      const pert = (lane) => {
        const raw = d.mix('xyz-d65', ucsOf(cnl.perturbTgt(curE, lane, h)), nF0);
        return isFirst ? raw : d.rel(raw, 'xyz-d65', ['x', 'y', 'z'].map((c) => d.mul(d.num(fdScale, 5), c)), 1);
      };
      d0 = d.pin(pert(0), { name: `d${k}0`, reason: 'jac-r' });
      d1 = d.pin(pert(1), { name: `d${k}1`, reason: 'jac-g' });
      d2 = d.pin(pert(2), { name: `d${k}2`, reason: 'jac-b' });
    }

    const tryE = cnl.applyCoordStep(
      curE,
      uFromProj(r0, d0, sqCh(d0, 2), nR0, scaleUd),
      uFromProj(r0, d1, sqCh(d1, 2), nR0, scaleUd),
      uFromProj(r0, d2, sqCh(d2, 2), nR0, scaleUd),
    );

    let nextE;
    if (!hasLS) {
      nextE = k < 2 ? d.pin(tryE, { name: `e${k + 1}`, reason: 'step-next' }) : tryE;
    } else {
      const trReg = d.pin(tryE, { name: `t${k}`, reason: 'ls-try' });
      const ft = ucsOf(trReg);
      const sec = d.pin(d.mix('xyz-d65', ft, nF0 ?? cnl.negSpace(f0, 'xyz-d65')), { name: `sec${k}`, reason: 'ls-sec' });
      nextE = d.pin(cnl.applyLineSearch(curE, trReg, alphaFromProj(r0, sec, sqCh(sec, 2), nR0), alphaMax), { name: `e${k + 1}`, reason: 'step-next' });
    }
    return { nextE, jac: { d0, d1, d2 } };
  };

  const s0 = cnlStep(e0, { k: 0, hasLS: true, reuseJ: null, scaleUd: dScale0 });
  const s1 = cnlStep(s0.nextE, { k: 1, hasLS: false, reuseJ: null, scaleUd: dScale0 });
  const s2 = cnlStep(s1.nextE, { k: 2, hasLS: false, reuseJ: s1.jac, scaleUd: dScale2 });

  const out = d.keepAlpha(s2.nextE, rawIn, { space: tgt });
  d.output('--gamut-out', out);
  return d;
}

// ---- Part 4: paint-unmix (Closed-form Cramer's rule 4-pigment Kubelka-Munk inverse solver) ----

export function buildPaintUnmixDag() {
  const d = new Dag('paint-unmix');
  const sp = 'srgb-linear';
  const RGB = ['r', 'g', 'b'];

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: '#7e3e80', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const p1 = d.input('--gamut-1', { kind: 'color', defaultVal: '#1c3cbe', noneSafe: true, symbolic: false });
  const p2 = d.input('--gamut-2', { kind: 'color', defaultVal: '#f5dc20', noneSafe: true, symbolic: false });
  const p3 = d.input('--gamut-3', { kind: 'color', defaultVal: '#d62d84', noneSafe: true, symbolic: false });
  const p4 = d.input('--gamut-4', { kind: 'color', defaultVal: '#f9f9f7', noneSafe: true, symbolic: false });

  // Exact K/S scaled by 1/16: 0.03125 * (c + 1/c - 2) on clamped srgb-linear [0.004, 0.999]
  const toKS = (src, alpha) => {
    const cl = d.rel(src, sp, RGB.map((c) => d.clamp(0.004, c, 0.999)), 1);
    return d.rel(cl, sp, RGB.map((c) => d.mul(0.03125, d.sub(d.add(c, d.div(1, d.max(0.004, c))), 2))), alpha);
  };
  const neg = (c) => d.rel(c, sp, [d.neg('r'), d.neg('g'), d.neg('b')], 1);
  const rot1 = (c) => d.rel(c, sp, ['g', 'b', 'r'], 1);
  const rot2 = (c) => d.rel(c, sp, ['b', 'r', 'g'], 1);
  const sq = (c) => d.rel(c, sp, [d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b')], 1);
  const negSq = (c) => d.rel(c, sp, [d.mul(-1, 'r', 'r'), d.mul(-1, 'g', 'g'), d.mul(-1, 'b', 'b')], 1);
  const qVec = (c) => d.rel(c, sp, [
    d.mul(0.25, d.sub(d.mul('b', 'b'), d.mul('g', 'g'))),
    d.mul(0.25, d.sub(d.mul('r', 'r'), d.mul('b', 'b'))),
    d.mul(0.25, d.sub(d.mul('g', 'g'), d.mul('r', 'r'))),
  ], 1);
  const normSq = (c) => d.rel(c, sp, [d.add(d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b')), 0, 0], 1);
  const normNegQ = (c) => d.rel(c, sp, [d.mul(-0.25, d.add(d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b'))), 0, 0], 1);

  const cross8 = (u, v, qU, qV) => d.mix(
    sp,
    d.mix(sp, sq(d.mix(sp, rot1(u), rot2(v))), negSq(d.mix(sp, rot2(u), rot1(v)))),
    d.mix(sp, qU, neg(qV)),
  );

  const k1 = toKS(p1, null);
  const k2 = toKS(p2, null);
  const k3 = toKS(p3, null);
  const k4 = toKS(p4, null);
  const kt = toKS(inSafe, 1);
  const nk4 = neg(k4);

  const d1 = d.pin(d.mix(sp, k1, nk4), { name: 'd1', reason: 'km-d1' });
  const d2 = d.pin(d.mix(sp, k2, nk4), { name: 'd2', reason: 'km-d2' });
  const d3 = d.pin(d.mix(sp, k3, nk4), { name: 'd3', reason: 'km-d3' });
  const db = d.pin(d.mix(sp, kt, nk4), { name: 'db', reason: 'km-db' });

  const q1 = qVec(d1), q2 = qVec(d2), q3 = qVec(d3);
  const c23 = d.pin(cross8(d2, d3, q2, q3), { name: 'c23', reason: 'km-c23' });
  const c31 = d.pin(cross8(d3, d1, q3, q1), { name: 'c31', reason: 'km-c31' });
  const c12 = d.pin(cross8(d1, d2, q1, q2), { name: 'c12', reason: 'km-c12' });
  const nc23 = normNegQ(c23);

  const det = d.mix(
    sp,
    d.mix(sp, normSq(d.mix(sp, d1, c23)), nc23),
    d.rel(d1, sp, [d.mul(-0.125, d.add(d.mul('r', 'r'), d.mul('g', 'g'), d.mul('b', 'b'))), 0, 0], 1),
  );
  // Interval-safe signed reciprocal: (1 - 2*pos(-r)) * (16 / max(1e-12, |r|))
  const invDet = d.mul(d.sub(1, d.mul(2, d.pos(d.neg('r')))), d.div(16, d.max(1e-12, d.abs('r'))));
  const invDetDb = d.pin(
    d.mix(sp, d.rel(det, sp, [0, invDet, 0], 1), normNegQ(db)),
    { name: 'det', reason: 'km-inv-det' },
  );

  const lane = (c, nc, chs) => d.rel(d.mix(sp, d.mix(sp, normSq(d.mix(sp, db, c)), nc), invDetDb), sp, chs, 1);
  const wRaw = d.mix(
    sp,
    d.mix(sp, lane(c23, nc23, [d.mul('r', 'g'), 0, 0]), lane(c31, normNegQ(c31), [0, d.mul('r', 'g'), 0])),
    lane(c12, normNegQ(c12), [0, 0, d.mul(0.5, 'r', 'g')]),
  );

  // Simplex projection onto [0, 15] quantized to 1/16 steps in --gamut--rb-o
  const u1 = d.max(0, 'r'), u2 = d.max(0, 'g'), u3 = d.max(0, 'b'), u4 = d.max(0, d.sub(1, d.add('r', 'g', 'b')));
  const wSum = d.max(1, d.add(u1, u2, u3, u4));
  const wCont = d.pin(
    d.rel(wRaw, sp, [
      d.roundDown(d.div(d.mul(15, u1), wSum), 0.0625),
      d.roundDown(d.div(d.mul(15, u2), wSum), 0.0625),
      d.roundDown(d.div(d.mul(15, u3), wSum), 0.0625),
    ], 1),
    { name: '--gamut--rb-o', reason: 'km-weights-readback' },
  );

  const attachW = (v, alpha) => d.mix(sp, v, d.rel(wCont, sp, [null, null, null], alpha));
  const kAvg = d.mix(
    sp,
    d.mix(sp, attachW(k1, d.div('r', 15)), attachW(k2, d.div('g', 15))),
    d.mix(sp, attachW(k3, d.div('b', 15)), attachW(k4, d.sub(1, d.div(d.add('r', 'g', 'b'), 15)))),
  );
  const refl = d.rel(kAvg, sp, RGB.map((c) => {
    const kc = d.mul(16, d.max(0, c));
    return d.div(1, d.add(1, kc, d.sqrt(d.mul(kc, d.add(kc, 2)))));
  }), 1);

  d.output('--gamut-out', refl);
  return d;
}

// ---- Part 5: delta-e (CIEDE2000, OKLab ΔE, CIE76 with Chrome none-component normalization) ----

function buildDeltaECore(d, { resSpace = 'xyz' } = {}) {
  const rawA = d.input('--gamut-de-a', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const rawB = d.input('--gamut-de-b', { kind: 'color', defaultVal: 'white', noneSafe: false, symbolic: true });

  const pi = d.raw('pi', { kind: 'num', range: [Math.PI, Math.PI], jsEval: () => Math.PI });
  const PI180 = d.div(pi, 180);
  const PI90 = d.div(pi, 90);
  const PI60 = d.div(pi, 60);
  const PI45 = d.div(pi, 45);
  const PI30 = d.div(pi, 30);
  const PI6 = d.div(pi, 6);
  const PI3 = d.div(pi, 3);
  const PI35 = d.mul(0.35, pi);

  // Direct `lab(from A/B ...)` with CSS Color 4 §4.4 `zeroNone` only on bare channels (0 extra `lab()` hops, 0 `max(-1e9, ...)`).
  const cm = d.mix('lab', d.rel(rawA, 'lab', [d.zeroNone('l'), d.hypot('a', 'b'), 0], 1), d.rel(rawB, 'lab', [d.zeroNone('l'), d.hypot('a', 'b'), 0], 1));
  const l50sq = d.pow(d.sub('l', 50), 2);
  const gNode = d.rel(cm, 'lab', [
    d.sub(1.5, d.div(0.5, d.sqrt(d.add(1, d.pow(d.div(25, d.max(0.002, 'a')), 7))))),
    0,
    d.add(1, d.div(d.mul(0.015, l50sq), d.sqrt(d.add(20, l50sq)))),
  ], 1);

  const primeOf = (src) => d.rel(
    d.mix('lab', d.rel(src, 'lab', [null, 'a', 'b'], 1), d.rel(gNode, 'lab', ['l', null, null], 1)),
    'lab',
    [50, d.mul(10, 'l', 'a'), d.mul(10, 'b')],
    1,
  );
  const q1 = primeOf(rawA);
  const q2 = primeOf(rawB);

  const diffLab = d.mix(
    'lab',
    d.rel(rawB, 'lab', [d.mul(0.5, 'l'), d.zeroNone('a'), d.zeroNone('b')], 1),
    d.rel(rawA, 'lab', [d.sub(50, d.mul(0.5, 'l')), d.neg('a'), d.neg('b')], 1),
  );
  const dl = d.rel(diffLab, 'lab', [0, d.mul(4, d.sub('l', 25)), d.hypot(d.mul(2, d.sub('l', 25)), 'a', 'b')], 1);
  const tl = d.rel(
    d.mix('lab', d.rel(dl, 'lab', [null, 'a', null], 1), d.rel(gNode, 'lab', ['b', null, null], 1)),
    'lab',
    [0, d.div('a', d.max(1, 'l')), null],
    1,
  );

  const cPair = d.mix(
    'lab',
    d.rel(q1, 'lab', [50, d.div(d.hypot('a', 'b'), 10), null], 1),
    d.rel(q2, 'lab', [50, null, d.div(d.hypot('a', 'b'), 10)], 1),
  );
  // Pack tC = dCp/SC into l = 50 + 0.5*tC (always in [27.8, 72.2]) and 2*sqrt(C1'*C2') into b,
  // so ci is read ONCE (not twice!) alongside tSH's (a = 10 + sH, alpha = 1 + 0.25*RT in [0.567, 1]).
  const tC = d.div(d.sub('b', 'a'), d.add(1, d.mul(0.0225, d.max(0, d.add('a', 'b')))));
  const ci = d.rel(cPair, 'lab', [
    d.add(50, d.mul(0.5, tC)),
    0,
    d.mul(2, d.sqrt(d.max(0, d.mul('a', 'b')))),
  ], 1);

  const hm = d.mix('lch', q1, q2, { hue: 'shorter' });
  const lchMix = d.mix('lch', d.rel(q2, 'lch', [d.mul(0.25, 'h'), null, null], 1), d.rel(hm, 'lch', [null, 'c', 'h'], 1));
  const T = d.add(
    1,
    d.mul(-0.17, d.cos(d.sub(d.mul(PI180, 'h'), PI6))),
    d.mul(0.24, d.cos(d.mul(PI90, 'h'))),
    d.mul(0.32, d.cos(d.add(d.mul(PI60, 'h'), PI30))),
    d.mul(-0.2, d.cos(d.sub(d.mul(PI45, 'h'), PI35))),
  );
  const shDen = d.add(1, d.mul(0.0015, d.max(0, 'c'), T));
  const hm275 = d.sub('h', 275);
  const rtAl = d.sub(
    1,
    d.mul(
      0.5,
      d.sin(d.mul(PI3, d.exp(d.mul(d.num(-0.0016, 4), hm275, hm275)))),
      d.div(1, d.sqrt(d.add(1, d.pow(d.div(250, d.max(0.01, 'c')), 7)))),
    ),
  );
  const tSH = d.rel(lchMix, 'lch', [
    50,
    d.add(10, d.div(d.sin(d.mul(PI180, d.sub(d.mul(4, 'l'), 'h'))), shDen)),
    0,
  ], rtAl);
  const lm50 = d.sub('l', 50);
  const am10 = d.sub('a', 10);
  const ch2 = d.rel(
    d.mix('lab', d.rel(tSH, 'lab', [null, 'a', null], 'alpha'), d.rel(ci, 'lab', ['l', null, 'b'], null)),
    'lab',
    [0, null, d.max(0, d.add(d.mul(4, lm50, lm50), d.mul(am10, am10, 'b', 'b'), d.mul(8, d.sub('alpha', 1), lm50, am10, 'b')))],
    1,
  );
  const de00Alpha = d.rel(d.mix('lab', tl, ch2), 'lab', [0, 0, 0], d.div(d.sqrt(d.max(0, d.add(d.mul('a', 'a'), 'b'))), 128));

  const okDiff = d.mix(
    'oklab',
    d.rel(rawA, 'oklab', [d.zeroNone('l'), d.zeroNone('a'), d.zeroNone('b')], 1),
    d.rel(rawB, 'oklab', [d.sub(1, 'l'), d.neg('a'), d.neg('b')], 1),
  );
  const deOkAlpha = d.rel(okDiff, 'oklab', [0, 0, 0], d.div(d.hypot(d.sub('l', 0.5), 'a', 'b'), 0.7));
  const de76Alpha = d.rel(dl, 'lab', [0, 0, 0], d.div('b', 80));

  // Pack all 3 quantized metrics into resSpace (11b dE2000 in ch0, 8b dEOK in ch1, 8b dE76 in ch2)
  const sp = resSpace;
  const rLane = d.rel(de00Alpha, sp, [d.round(d.mul('alpha', 2047)), null, 0], 1);
  const gLane = d.rel(deOkAlpha, sp, [null, d.round(d.mul('alpha', 255)), 0], 1);
  const bLane = d.rel(de76Alpha, sp, [null, null, d.mul(2, d.round(d.mul('alpha', 255)))], 1);
  return d.mix(sp, d.mix(sp, rLane, gLane), bLane);
}

const DE_SPECS = [
  { outProp: '--gamut-de2000', bits: 11, min: 0, max: 128, chExpr: 'x', rawInt: true },
  { outProp: '--gamut-deok', bits: 8, min: 0, max: 1.4, chExpr: 'y', rawInt: true },
  { outProp: '--gamut-de76', bits: 8, min: 0, max: 160, chExpr: 'z', rawInt: true },
];

export function buildDeltaEDag() {
  const d = new Dag('delta-e');
  const rbExpr = buildDeltaECore(d, { resSpace: 'xyz-d65' });

  const rb = emitBitReadback({
    cls: '.gamut-delta-e',
    resVar: 'var(--gamut--rb-d)',
    space: 'xyz',
    useFn: false,
    probePrefix: '--gamut--de-p',
    specs: DE_SPECS,
  });

  d.output('--gamut--rb-d', rbExpr);
  const scales = [128 / 2047, 1.4 / 255, 160 / 255];
  const zeroLiterals = ['0', '0.0', '0.00'];
  for (let i = 0; i < DE_SPECS.length; i++) {
    const spec = DE_SPECS[i];
    const ifExpr = rb.ifDecls[i].expr;
    const jsRead = (env) => {
      const r = evalDag(d, rbExpr.id, env);
      return r.ok ? r.value.coords[i] * scales[i] : NaN;
    };
    const ifNode = d.raw(ifExpr, { kind: 'kw', jsEval: jsRead });
    const fbNode = d.raw(zeroLiterals[i], { kind: 'kw', jsEval: jsRead });
    d.output(spec.outProp, d.select([{ cond: { kind: 'supports', feature: 'if' }, value: ifNode }], fbNode));
  }
  d.meta.rb = rb;
  return d;
}

function buildDeltaEFnDag() {
  const d = new Dag('delta-e');
  const rbExpr = buildDeltaECore(d, { resSpace: 'srgb-linear' });
  const rbD = d.pin(rbExpr, { name: '--gamut--rb-d', reason: 'delta-e-readback' });

  const makeLane = (i, cssExpr) => d.raw(cssExpr, {
    kind: 'kw',
    jsEval: (env) => {
      const r = evalDag(d, rbD.id, env);
      const sc = i === 0 ? 128 / 2047 : i === 1 ? 1.4 / 255 : 160 / 255;
      return r.ok ? r.value.coords[i] * sc : NaN;
    },
  });
  // Inside lowerFn with maxBarriers: 1, rbD is deterministically local `--_b0` (evaluated via --gamut--dc0).
  const de00 = makeLane(0, 'calc(.06253053 * --gamut--rb-r12(var(--_b0)))');
  const deOk = makeLane(1, 'calc(.005490196 * --gamut--rb-r8(color(from var(--_b0) srgb-linear g 0 0 / 1)))');
  const de76 = makeLane(2, 'calc(.627451 * --gamut--rb-r8(color(from var(--_b0) srgb-linear b 0 0 / 1)))');

  const out = d.select([
    { cond: { kind: 'style', prop: '--gamut-metric', value: 'ok' }, value: deOk },
    { cond: { kind: 'style', prop: '--gamut-metric', value: '76' }, value: de76 },
  ], de00);

  d.output('--gamut-de2000', out);
  d.output('--gamut--rb-d', rbD);
  return d;
}

// ---- Part 6: color-extract (RGBE shared-exponent + exact 8-bit sRGB, 84-@container collapse) ----

const ALPHA_P = 2 ** 19 - 1; // 524,287 (19 bits over [0, 1], worst rounding < 1e-6)

export function buildColorExtractDag() {
  const d = new Dag('color-extract');
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'red', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });

  // 8-bit sRGB detector (pre-scaled by 1e-4 into sRGB linear toe <= 0.0255 < 0.04045; s8 flag in alpha)
  const errOf = (c) => d.abs(d.sub(d.mul(c, 255), d.round(d.mul(c, 255))));
  const oobOf = (c) => d.sub(d.abs(d.sub(c, 0.5)), 0.5);
  const s8Flag = d.pos(d.sub(0.0001, d.max(errOf('r'), oobOf('r'), errOf('g'), oobOf('g'), errOf('b'), oobOf('b'))));
  const sNode = d.rel(inSafe, 'srgb', ['r', 'g', 'b'].map((c) => d.mul(d.clamp(0, d.round(d.mul(c, 255)), 255), 0.0001)), s8Flag);
  const s8x = d.rel(sNode, 'xyz-d65', [
    d.round(d.div(d.mul(129200, d.add(d.mul(25662, 'x'), d.mul(-12173, 'y'), d.mul(-3948, 'z'))), 7918)),
    d.round(d.div(d.mul(129200, d.add(d.mul(-851781, 'x'), d.mul(1648619, 'y'), d.mul(36519, 'z'))), 878810)),
    d.round(d.div(d.mul(129200, d.add(d.mul(705, 'x'), d.mul(-2585, 'y'), d.mul(13395, 'z'))), 12673)),
  ], 'alpha');

  // Shared-exponent RGBE host packing: 1 log() + 1 pow() for E in 1..127 (0 for 8-bit sRGB / black)
  const M = d.max(d.abs('x'), d.abs('y'), d.abs('z'));
  const eHop1 = d.rel(inSafe, 'xyz-d65', [
    M,
    d.round(d.mul(d.log(d.max(M, 1e-30)), d.num(Math.LOG2E, 8))),
    d.add(d.mul(d.pos(d.neg('x')), 128), d.mul(d.pos(d.neg('y')), 256), d.mul(d.pos(d.neg('z')), 512)),
  ], 1);
  const eHop2 = d.rel(eHop1, 'xyz-d65', [
    'x',
    'y',
    d.mul('x', d.pow(2, d.neg('y'))),
  ], d.add(0.5, d.div('z', 2048)));
  const hi = d.ge0(d.sub('z', 2));
  const lo = d.pos(d.sub(1, 'z'));
  const eHop3 = d.rel(eHop2, 'xyz-d65', [
    d.add(d.clamp(-63, d.sub(d.add('y', hi), lo), 63), 64),
    d.round(d.mul(d.sub('alpha', 0.5), 2048)),
    0,
  ], 1);
  const eNode = d.rel(eHop3, 'xyz-d65', [d.add('x', 'y'), 0, 0], d.div(d.add(128, 'x'), 255));

  const fltMix = d.mix('xyz-d65', d.rel(inSafe, 'xyz-d65', ['x', 'y', 'z'], null), d.rel(eNode, 'xyz-d65', [null, null, null], 'alpha'), { pB: 0 });
  const fltScale = d.pow(2, d.sub(209, d.round(d.mul('alpha', 255))));
  const fltNode = d.rel(fltMix, 'xyz-d65', ['x', 'y', 'z'].map((c) => d.min(262143, d.round(d.mul(d.abs(c), fltScale)))), null);

  const notS8 = d.rel(sNode, 'xyz-d65', [null, null, null], d.sub(1, 'alpha'));
  const p1Expr = d.rel(d.mix('xyz-d65', d.mix('xyz-d65', fltNode, notS8, { pB: 0 }), s8x), 'xyz-d65', ['x', 'y', 'z'], 1);

  const eWeighted = d.rel(
    d.mix('xyz-d65', d.rel(eNode, 'xyz-d65', ['x', 0, 0], null), notS8, { pB: 0 }),
    'xyz-d65',
    [d.mul('x', 'alpha'), null, null],
    1,
  );
  const aQuant = d.round(d.mul('alpha', ALPHA_P));
  const aPack = d.rel(rawIn, 'xyz-d65', [null, d.mod(aQuant, 1024), d.roundDown(d.div(aQuant, 1024), 1)], 1);
  const p2Expr = d.mix('xyz-d65', eWeighted, aPack);

  d.output('--gamut--cx-p1', p1Expr);
  d.output('--gamut--cx-p2', p2Expr);
  return d;
}

// Emit the 84-@container + IF_SUPPORTS readback + 13 derived spaces for .gamut-color-extract
function buildColorExtractReadbackRules() {
  const S8 = ['r', 'g', 'b'];
  const XYZ = ['x', 'y', 'z'];
  const mul = (M, v) => M.map((r) => `(${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')})`);
  const mulDiv = (rows, v) => rows.map(([r, d]) => `((${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')}) / ${d})`);

  const containerRules = [], bitResets = [], readNoIf = [], readIf = [];
  // Subtract u - 1 so the first integer with this bit set yields opaque alpha.
  const bitCond = (src, kw, j, isMsb) => {
    const u = 2 ** j;
    const bit = j === 0 ? `mod(${kw}, 2)`
      : isMsb ? `calc(${kw} - ${u - 1})`
        : `calc(mod(${kw}, ${u * 2}) - ${u - 1})`;
    const qSrc = src === '--gamut--cx-p1' ? '--gamut--cx-q1' : '--gamut--cx-q2';
    return `style(${src}:color(from var(${qSrc}) / ${bit}))`;
  };
  const bitsRange = (prefix, src, kw, count) => {
    const varTerms = [], ifTerms = [];
    for (let j = 0; j < count; j++) {
      const name = `--gamut--cx-b${prefix}${j}`;
      const val = String(2 ** j);
      const cond = bitCond(src, kw, j, j === count - 1);
      bitResets.push(`${name}: 0;`);
      containerRules.push(`@container ${cond} { ${name}: ${val}; }`);
      varTerms.push(`var(${name})`);
      ifTerms.push(`if(${cond}: ${val}; else: 0)`);
    }
    return { varSum: varTerms.join(' + '), ifSum: ifTerms.join(' + ') };
  };

  for (const c of XYZ) {
    const bits = bitsRange(`1${c}`, '--gamut--cx-p1', c, 18);
    readNoIf.push(`--gamut--cx-p1${c}: calc(${bits.varSum});`, `--gamut--cx-r${c}: var(--gamut--cx-p1${c});`);
    readIf.push(`--gamut--cx-p1${c}: calc(${bits.ifSum});`, `--gamut--cx-r${c}: var(--gamut--cx-p1${c});`);
  }
  const eBits = bitsRange('2e', '--gamut--cx-p2', 'x', 10);
  const al0Bits = bitsRange('a0', '--gamut--cx-p2', 'y', 10);
  const al1Bits = bitsRange('a1', '--gamut--cx-p2', 'z', 9);
  readNoIf.push(
    `--gamut--cx-p2e: calc(${eBits.varSum});`,
    '--gamut--cx-re: var(--gamut--cx-p2e);',
    '--gamut--cx-hf: 0;',
    `--gamut-alpha: calc((${al0Bits.varSum} + 1024 * (${al1Bits.varSum})) / ${ALPHA_P});`,
  );
  readIf.push(
    `--gamut--cx-p2e: calc(${eBits.ifSum});`,
    '--gamut--cx-re: var(--gamut--cx-p2e);',
    '--gamut--cx-hf: 0;',
    `--gamut-alpha: calc((${al0Bits.ifSum} + 1024 * (${al1Bits.ifSum})) / ${ALPHA_P});`,
  );

  // Exact sRGB 8-bit decode (continuous join at c = 10.3143002506624)
  const C8 = '10.3143002506624';
  const l8Decls = S8.map((c, i) => {
    const r = `var(--gamut--cx-r${XYZ[i]},0)`;
    return `--gamut--cx-e8${c}: max(0, (min(${r}, ${C8}) - ${C8}) / 3294.6 + pow((clamp(${C8}, ${r}, 255) + 14.025) / 269.025, 2.4));`;
  });
  const SRGB_XYZ = [
    [506752 / 1228815, 87881 / 245763, 12673 / 70218],
    [87098 / 409605, 175762 / 245763, 12673 / 175545],
    [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
  ];
  const xyz8Raw = mul(SRGB_XYZ, S8.map((c) => `var(--gamut--cx-e8${c},0)`));

  const re = 'var(--gamut--cx-re,0)';
  const Esh = 'var(--gamut--cx-Ex,0)';
  const isF = `sign(${Esh})`;
  const is8 = 'var(--gamut--cx-i8,0)';
  const sgExprs = [
    `mod(round(down, ${re} / 128, 1), 2)`,
    `mod(round(down, ${re} / 256, 1), 2)`,
    `round(down, ${re} / 512, 1)`,
  ];
  const partsDecls = [
    `--gamut--cx-i8: calc(1 - ${isF});`,
    `--gamut--cx-scl: calc(${isF} * pow(2, ${Esh} - 81));`,
    ...XYZ.flatMap((c, i) => [
      `--gamut--cx-E${c}: ${c === 'x' ? `mod(${re}, 128)` : 'var(--gamut--cx-Ex,0)'};`,
      `--gamut--cx-sg${c}: ${sgExprs[i]};`,
      `--gamut--cx-qh${c}: 0;`,
      `--gamut--cx-ql${c}: calc(64 * var(--gamut--cx-r${c},0) - 8388608);`,
      `--gamut--cx-u${c}: calc((1 - 2 * var(--gamut--cx-sg${c},0)) * var(--gamut--cx-r${c},0));`,
      `--gamut--cx-xf${c}: calc(var(--gamut--cx-u${c},0) * var(--gamut--cx-scl,0));`,
      `--gamut--cx-x8${c}: calc(${xyz8Raw[i]});`,
      `--gamut-${c}: calc(var(--gamut--cx-x0${c},0) + var(--gamut--cx-qh${c},0) * (var(--gamut--cx-ql${c},0) + var(--gamut--cx-E${c},0)));`,
    ]),
  ];

  const K_SRGB = '0.003130668442500563';
  const gamExp = (v) => `(sign(${v}) * (12.92 * (min(abs(${v}), ${K_SRGB}) - ${K_SRGB}) + 1.055 * pow(max(${K_SRGB}, abs(${v})), 5 / 12) - 0.055))`;
  const hue = (b, a) => `mod(atan2(${b}, ${a}) / 1deg + 360, 360)`;
  const LIN_SRGB = [[[25662, -12173, -3948], 7918], [[-851781, 1648619, 36519], 878810], [[705, -2585, 13395], 12673]];
  const LIN_P3 = [[[892248, -333277, -144102], 357830], [[-29704, 63121, 846], 35810], [[23688, -50337, 632338], 660830]];
  const LIN_2020 = [[[307574.11, -63725.89, -45395.89], 179171], [[-197659.91, 479257.59, 4675.09], 296482], [[7925.61, -19216.89, 423288.11], 449301.25]];
  const LIN_A98 = [[1829569 / 896150, -506331 / 896150, -308931 / 896150], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], [16779 / 1248040, -147721 / 1248040, 1266979 / 1248040]];
  const TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
  const TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const D65_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
  const LIN_PROPHOTO = [[1.3457868816472, -0.25557208737979, -0.051101864975545], [-0.5446307051249, 1.5082477428451, 0.020527447436421], [0, 0, '1195 / 986']];
  const expPow = (v, p) => `(sign(${v}) * pow(max(1e-30, abs(${v})), ${p}))`;
  const gamPro = (v) => `(sign(${v}) * (pow(max(1 / 512, abs(${v})), 5 / 9) + 16 * min(1 / 512, abs(${v})) - 1 / 32))`;

  const subSel = (cs) => (cs.length === 1 ? `&.gamut-extract-${cs[0]}` : `&:is(${cs.map((c) => `.gamut-extract-${c}`).join(', ')})`);
  const X = XYZ.map((c) => `var(--gamut--cx-x0${c},0)`);
  const U = XYZ.map((c) => `var(--gamut--cx-u${c},0)`);
  const uLinRaw = mulDiv(LIN_SRGB, U);
  const UL = S8.map((c) => `var(--gamut--cx-ul${c},0)`);
  const SL = S8.map((c) => `var(--gamut--cx-sl${c},0)`);
  const lin = S8.map((c) => `var(--gamut-srgb-linear-${c})`);
  const rgb = S8.map((c) => `var(--gamut-srgb-${c})`);
  const mx = 'var(--gamut--cx-mx,0)', mn = 'var(--gamut--cx-mn,0)';
  const dR = 'var(--gamut--cx-dr,0)', dB = 'var(--gamut--cx-db,0)';
  const hasD = 'mod(round(down, var(--gamut--cx-hf) / 4, 1), 2)';
  const turn = 'round(down, var(--gamut--cx-hf) / 8, 1)';
  const hNum = `((2 * ${dB} - ${dR}) * ${rgb[0]} + (1 - ${dR} - ${dB}) * ${rgb[1]} + (2 * ${dR} - 1 - ${dB}) * ${rgb[2]})`;
  const h6 = `(${hNum} / max(${mx} - ${mn}, 1e-30) + 2 * (${dR} + ${dB}))`;
  const lmsRaw = mul(TO_LMS, X);
  const lmsLin = ['var(--gamut--cx-ll,0)', 'var(--gamut--cx-ml,0)', 'var(--gamut--cx-sl,0)'];
  const lms = ['var(--gamut--cx-lc,0)', 'var(--gamut--cx-mc,0)', 'var(--gamut--cx-sc,0)'];
  const okRaw = mul(TO_OKLAB, lms);
  const ok = ['var(--gamut-oklab-l)', 'var(--gamut-oklab-a)', 'var(--gamut-oklab-b)'];
  const p3Raw = mulDiv(LIN_P3, X), p3Lin = ['var(--gamut--cx-p3r,0)', 'var(--gamut--cx-p3g,0)', 'var(--gamut--cx-p3b,0)'];
  const a98Raw = mul(LIN_A98, X), a98Lin = ['var(--gamut--cx-a9r,0)', 'var(--gamut--cx-a9g,0)', 'var(--gamut--cx-a9b,0)'];
  const r20Raw = mulDiv(LIN_2020, X), r20Lin = ['var(--gamut--cx-r2r,0)', 'var(--gamut--cx-r2g,0)', 'var(--gamut--cx-r2b,0)'];
  const d50Raw = mul(D65_D50, X), d50 = ['var(--gamut-xyz-d50-x)', 'var(--gamut-xyz-d50-y)', 'var(--gamut-xyz-d50-z)'];
  const proRaw = [...mul(LIN_PROPHOTO.slice(0, 2), d50), `(${d50[2]} * 1195 / 986)`];
  const proLin = ['var(--gamut--cx-prr,0)', 'var(--gamut--cx-prg,0)', 'var(--gamut--cx-prb,0)'];
  const t = [`(${d50[0]} * 3585 / 3457)`, d50[1], `(${d50[2]} * 1195 / 986)`];
  const fRaw = t.map((x) => `(pow(max(216 / 24389, ${x}), 1 / 3) + 841 / 108 * min(216 / 24389, ${x}) - 2 / 29)`);
  const f = ['var(--gamut--cx-fx,0)', 'var(--gamut--cx-fy,0)', 'var(--gamut--cx-fz,0)'];
  const satAbs = `((${mx} - ${mn}) / (abs(1 - abs(${mx} + ${mn} - 1)) + 1e-30))`;
  const hueOnly = `mod(60 * var(--gamut--cx-h6,0) * ${hasD}, 360)`;
  const hslH = `mod(${hasD} * (60 * var(--gamut--cx-h6,0) + 180 * ${turn}), 360)`;

  const spaceBlocks = [
    `${subSel(['oklab', 'oklch'])} { ${['l', 'm', 's'].map((c, i) => `--gamut--cx-${c}l: calc(${lmsRaw[i]});`).join(' ')} ${['l', 'm', 's'].map((c, i) => `--gamut--cx-${c}c: calc(${expPow(lmsLin[i], '1 / 3')});`).join(' ')} ${['l', 'a', 'b'].map((c, i) => `--gamut-oklab-${c}: calc(${okRaw[i]});`).join(' ')} }`,
    `${subSel(['a98-rgb'])} { ${S8.map((c, i) => `--gamut--cx-a9${c}: calc(${a98Raw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-a98-rgb-${c}: calc(${expPow(a98Lin[i], '256 / 563')});`).join(' ')} }`,
    `${subSel(['rec2020'])} { ${S8.map((c, i) => `--gamut--cx-r2${c}: calc(${r20Raw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-rec2020-${c}: calc(${expPow(r20Lin[i], '5 / 12')});`).join(' ')} }`,
    `${subSel(['srgb', 'srgb-linear', 'hsl', 'hwb'])} { ${S8.map((c, i) => `--gamut--cx-ul${c}: calc(${uLinRaw[i]});`).join(' ')} ${S8.map((c) => `--gamut--cx-sl${c}: calc(var(--gamut--cx-ul${c},0) * var(--gamut--cx-scl,0));`).join(' ')} ${S8.map((c) => `--gamut-srgb-linear-${c}: var(--gamut--cx-sl${c},0);`).join(' ')} }`,
    `${subSel(['srgb', 'hsl', 'hwb'])} { ${S8.map((c, i) => `--gamut-srgb-${c}: calc(${gamExp(SL[i])} + ${is8} * var(--gamut--cx-r${XYZ[i]},0) / 255);`).join(' ')} }`,
    `${subSel(['display-p3'])} { ${S8.map((c, i) => `--gamut--cx-p3${c}: calc(${p3Raw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-display-p3-${c}: calc(${gamExp(p3Lin[i])});`).join(' ')} }`,
    `${subSel(['hsl', 'hwb'])} { --gamut--cx-lmx: calc(max(${UL[0]}, ${UL[1]}, ${UL[2]}) * var(--gamut--cx-scl,0)); --gamut--cx-lmn: calc(min(${UL[0]}, ${UL[1]}, ${UL[2]}) * var(--gamut--cx-scl,0)); --gamut--cx-mx: calc(${gamExp('var(--gamut--cx-lmx,0)')} + ${is8} * max(var(--gamut--cx-rx,0), var(--gamut--cx-ry,0), var(--gamut--cx-rz,0)) / 255); --gamut--cx-mn: calc(${gamExp('var(--gamut--cx-lmn,0)')} + ${is8} * min(var(--gamut--cx-rx,0), var(--gamut--cx-ry,0), var(--gamut--cx-rz,0)) / 255); --gamut--cx-hf: calc(max(0, sign(max(${lin[1]}, ${lin[2]}) - ${lin[0]})) + 2 * max(0, sign(${lin[2]} - max(${lin[0]}, ${lin[1]}))) + 4 * sign(max(${lin[0]}, ${lin[1]}, ${lin[2]}) - min(${lin[0]}, ${lin[1]}, ${lin[2]})) + 8 * max(0, sign(abs(${mx} + ${mn} - 1) - 1))); --gamut--cx-dr: mod(var(--gamut--cx-hf), 2); --gamut--cx-db: mod(round(down, var(--gamut--cx-hf) / 2, 1), 2); --gamut--cx-h6: calc(${h6}); }`,
    `${subSel(['xyz-d50', 'prophoto-rgb', 'lab', 'lch'])} { ${XYZ.map((c, i) => `--gamut-xyz-d50-${c}: calc(${d50Raw[i]});`).join(' ')} }`,
    `${subSel(['prophoto-rgb'])} { ${S8.map((c, i) => `--gamut--cx-pr${c}: calc(${proRaw[i]});`).join(' ')} ${S8.map((c, i) => `--gamut-prophoto-rgb-${c}: calc(${gamPro(proLin[i])});`).join(' ')} }`,
    `${subSel(['lab', 'lch'])} { ${XYZ.map((c, i) => `--gamut--cx-f${c}: calc(${fRaw[i]});`).join(' ')} --gamut-lab-l: calc(116 * ${f[1]} - 16); --gamut-lab-a: calc(500 * (${f[0]} - ${f[1]})); --gamut-lab-b: calc(200 * (${f[1]} - ${f[2]})); }`,
    `${subSel(['oklch'])} { --gamut-oklch-l: ${ok[0]}; --gamut-oklch-c: hypot(${ok[1]}, ${ok[2]}); --gamut-oklch-h: ${hue(ok[2], ok[1])}; }`,
    `${subSel(['lch'])} { --gamut-lch-l: var(--gamut-lab-l); --gamut-lch-c: hypot(var(--gamut-lab-a), var(--gamut-lab-b)); --gamut-lch-h: ${hue('var(--gamut-lab-b)', 'var(--gamut-lab-a)')}; }`,
    `${subSel(['hsl'])} { --gamut-hsl-h: ${hslH}; --gamut-hsl-s: calc(100 * ${satAbs}); --gamut-hsl-l: calc(50 * (${mx} + ${mn})); }`,
    `${subSel(['hwb'])} { --gamut-hwb-h: ${hueOnly}; --gamut-hwb-w: calc(100 * ${mn}); --gamut-hwb-b: calc(100 * (1 - ${mx})); }`,
  ];

  const hostProbe = '.gamut-color-extract { --gamut--cx-q1: var(--gamut--cx-p1) xyz x y z; --gamut--cx-q2: var(--gamut--cx-p2) xyz x y z; }';
  const sharedRule = `:is(.gamut-color-extract, .gamut-color-extract-read) {\n  ${[...l8Decls, ...partsDecls].join(' ')}\n  ${spaceBlocks.join('\n  ')}\n}`;
  const ifBlock = `${IF_SUPPORTS} {\n  .gamut-color-extract { ${readIf.join(' ')} ${XYZ.map((c) => `--gamut--cx-x0${c}: if(style(--gamut--cx-re: 0): var(--gamut--cx-x8${c},0); else: var(--gamut--cx-xf${c},0));`).join(' ')} }\n  :is(.gamut-color-extract, .gamut-color-extract-read):is(.gamut-extract-srgb-linear, .gamut-extract-hsl, .gamut-extract-hwb) { ${S8.map((c) => `--gamut-srgb-linear-${c}: if(style(--gamut--cx-re: 0): var(--gamut--cx-e8${c},0); else: var(--gamut--cx-sl${c},0));`).join(' ')} }\n}`;
  const s8Cond = 'style(--gamut--cx-p2:color(from var(--gamut--cx-q2) / calc(1 - x)))';
  const noIfBlock = `${NOT_IF_SUPPORTS} {\n  .gamut-color-extract-read {\n    ${bitResets.join(' ')} ${readNoIf.join(' ')} ${XYZ.map((c) => `--gamut--cx-x0${c}: var(--gamut--cx-xf${c},0);`).join(' ')}\n    ${containerRules.join('\n    ')}\n  }\n  @container ${s8Cond} {\n    .gamut-color-extract-read { ${XYZ.map((c) => `--gamut--cx-x0${c}: var(--gamut--cx-x8${c},0);`).join(' ')} }\n    .gamut-color-extract-read:is(.gamut-extract-srgb-linear, .gamut-extract-hsl, .gamut-extract-hwb) { ${S8.map((c) => `--gamut-srgb-linear-${c}: var(--gamut--cx-e8${c},0);`).join(' ')} }\n  }\n}`;

  return [hostProbe, sharedRule, ifBlock, noIfBlock];
}

// Helper: serialize emitBitReadback() rules to CSS strings
function formatBitReadbackCss(rb, { cls, emitIf = true, extraIfDecls = [] } = {}) {
  const out = [];
  if (rb.hostDecls.length) {
    out.push(`${cls} { ${rb.hostDecls.map((d) => `${d.name}: ${d.expr};`).join(' ')} }`);
  }
  if (emitIf && (rb.ifDecls.length || extraIfDecls.length)) {
    const all = [...rb.ifDecls, ...extraIfDecls];
    out.push(`${IF_SUPPORTS} {\n  ${cls} { ${all.map((d) => `${d.name}: ${d.expr};`).join(' ')} }\n}`);
  }
  for (const fb of rb.fallbackBlocks) {
    const rules = fb.rules ?? [fb];
    const body = rules.map((r) => {
      const decls = (r.decls ?? []).map((d) => `${d.name}: ${d.expr};`).join(' ');
      const cbs = (r.blocks ?? []).map((b) => `${b.at} { ${b.decls.map((d) => `${d.name}: ${d.expr};`).join(' ')} }`).join('\n    ');
      return `${r.selector} {\n    ${decls}\n    ${cbs}\n  }`;
    }).join('\n  ');
    out.push(fb.at ? `${fb.at} {\n  ${body}\n}` : body);
  }
  return out;
}

// ---- Exact Export Contract ----

export function buildAnalysisDags() {
  const map = new Map();

  // 1. minde-3d
  map.set('minde-3d', {
    dag: buildMinde3dDag(),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 6 },
    clsOpts: {
      selector: '.gamut-minde-3d',
      prefix: '--gamut--hm-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
      extraRegisters: [{ name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, inherits: false, initial: 'srgb' }],
      extraRules: [`.gamut-minde-3d { ${GMA_TARGET_PROP}: var(--gamut-target); }`],
    },
    fnOpts: {
      fnName: '--gamut-minde-3d',
      args: ['--gamut-in', '--gamut-wl none'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 2. ciede2000-fit
  map.set('ciede2000-fit', {
    dag: buildCiede2000FitDag(),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 19 },
    clsOpts: {
      selector: '.gamut-ciede2000-fit',
      prefix: '--gamut--c2-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
      extraRegisters: [{ name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, inherits: false, initial: 'srgb' }],
      extraRules: [`.gamut-ciede2000-fit { ${GMA_TARGET_PROP}: var(--gamut-target); }`],
    },
    fnOpts: {
      fnName: '--gamut-ciede2000-fit',
      args: ['--gamut-in'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 3. cam16-fit
  map.set('cam16-fit', {
    dag: buildCam16FitDag(),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 19 },
    clsOpts: {
      selector: '.gamut-cam16-fit',
      prefix: '--gamut--uc-',
      publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
      extraRegisters: [{ name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, inherits: false, initial: 'srgb' }],
      extraRules: [`.gamut-cam16-fit { ${GMA_TARGET_PROP}: var(--gamut-target); }`],
    },
    fnOpts: {
      fnName: '--gamut-cam16-fit',
      args: ['--gamut-in'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 4. paint-unmix
  const puPubW = [{ name: '--gamut-w4', expr: 'max(0, 100 - var(--gamut-w1) - var(--gamut-w2) - var(--gamut-w3))' }];
  const puRb = emitBitReadback({
    cls: '.gamut-paint-unmix',
    resVar: 'var(--gamut--rb-o)',
    probePrefix: '--gamut--pu-p',
    extraChildDecls: puPubW,
    specs: [
      { outProp: '--gamut-w1', bits: 4, min: 0, max: 100, chExpr: 'r', rawInt: true },
      { outProp: '--gamut-w2', bits: 4, min: 0, max: 100, chExpr: 'g', rawInt: true },
      { outProp: '--gamut-w3', bits: 4, min: 0, max: 100, chExpr: 'b', rawInt: true },
    ],
  });
  map.set('paint-unmix', {
    dag: buildPaintUnmixDag(),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 14 },
    clsOpts: {
      selector: '.gamut-paint-unmix',
      prefix: '--gamut--pu-',
      publicRegisters: [
        { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
        { name: '--gamut-w1', syntax: '<number>', inherits: true, initial: '25' },
        { name: '--gamut-w2', syntax: '<number>', inherits: true, initial: '25' },
        { name: '--gamut-w3', syntax: '<number>', inherits: true, initial: '25' },
        { name: '--gamut-w4', syntax: '<number>', inherits: true, initial: '25' },
      ],
      extraRegisters: [
        { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'color(srgb-linear 0 0 0 / 1)' },
      ],
      extraRules: formatBitReadbackCss(puRb, { cls: '.gamut-paint-unmix', emitIf: true, extraIfDecls: puPubW }),
    },
    fnOpts: {
      fnName: '--gamut-paint-unmix',
      args: ['--gamut-in', '--gamut-1 none', '--gamut-2 none', '--gamut-3 none', '--gamut-4 none'],
      fallback: 'var(--gamut-in)',
    },
  });

  // 5. color-extract (no @function in registry.mjs)
  map.set('color-extract', {
    dag: buildColorExtractDag(),
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 0 },
    clsOpts: {
      selector: '.gamut-color-extract',
      prefix: '--gamut--cx-',
      publicRegisters: [],
      extraRegisters: [
        { name: '--gamut--cx-p1', syntax: '<color>', inherits: false, initial: 'color(xyz 0 0 0 / 1)' },
        { name: '--gamut--cx-p2', syntax: '<color>', inherits: false, initial: 'color(xyz 0 0 0 / 1)' },
        { name: '--gamut--cx-p1x', syntax: '<number>', inherits: false, initial: '0' },
        { name: '--gamut--cx-p1y', syntax: '<number>', inherits: false, initial: '0' },
        { name: '--gamut--cx-p1z', syntax: '<number>', inherits: false, initial: '0' },
        { name: '--gamut--cx-p2e', syntax: '<number>', inherits: false, initial: '0' },
        { name: '--gamut--cx-hf', syntax: '<number>', inherits: false, initial: '0' },
      ],
      extraRules: buildColorExtractReadbackRules(),
    },
    fnOpts: null,
  });

  // 6. delta-e
  const deDag = buildDeltaEDag();
  const deFnDag = buildDeltaEFnDag();
  map.set('delta-e', {
    dag: deDag,
    fnDag: deFnDag,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
    fnScheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
    clsOpts: {
      selector: '.gamut-delta-e',
      prefix: '--gamut--de-',
      publicRegisters: [
        { name: '--gamut-de2000', syntax: '<number>', inherits: true, initial: '0' },
        { name: '--gamut-deok', syntax: '<number>', inherits: true, initial: '0' },
        { name: '--gamut-de76', syntax: '<number>', inherits: true, initial: '0' },
      ],
      extraRegisters: [
        { name: '--gamut--rb-d', syntax: '<color>', inherits: false, initial: 'color(xyz 0 0 0 / 1)' },
      ],
      extraRules: formatBitReadbackCss(deDag.meta.rb, { cls: '.gamut-delta-e', emitIf: false }),
    },
    fnOpts: {
      fnName: '--gamut-delta-e',
      outProp: '--gamut-de2000',
      returnType: '<number>',
      fallback: '0',
      args: ['--gamut-de-a', '--gamut-de-b', '--gamut-metric: de2000'],
      extraReachIds: [deFnDag.outputs.get('--gamut--rb-d')],
    },
  });

  return map;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const brotli11 = (s) => brotliCompressSync(Buffer.from(s), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;

// Pool private transparent <color> barriers across FL4 bank-o parts into fixed-ABI --gamut--v0..vN
function poolBankORegisters(css, registers) {
  const poolTargets = registers.filter(
    (r) => !r.inherits && r.syntax === '<color>' && r.initial === 'transparent' && !r.name.startsWith('--gamut--rb-'),
  );
  let out = css;
  const rename = new Map();
  poolTargets.forEach((r, idx) => {
    const slot = `--gamut--v${idx}`;
    if (r.name !== slot) rename.set(r.name, slot);
  });
  // Replace longest names first to avoid prefix overlap
  for (const [oldName, newName] of [...rename.entries()].sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(new RegExp(`${escapeRe(oldName)}(?![\\w-])`, 'g'), newName);
  }
  return out;
}

// Strip @property rules from part CSS chunks, deduplicate them once at top of bundle
function hoistAndDedupeProperties(chunks) {
  const props = new Map();
  const bodies = [];
  const propRe = /^@property\s+(--[\w-]+)\s*\{[^}]+\}\s*$/gm;
  for (const chunk of chunks) {
    const stripped = chunk.replace(propRe, (line, name) => {
      if (!props.has(name)) props.set(name, line.trim());
      return '';
    }).replace(/\n{3,}/g, '\n\n').trim();
    if (stripped) bodies.push(stripped);
  }
  const propLines = [...props.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, line]) => line);
  return {
    css: [...propLines, ...bodies].join('\n'),
    propertyCount: propLines.length,
  };
}

// Collapse delta-e's supports('if') indirection locals (--gamut--de-m0/1/2) directly onto public outputs
// inside @supports (color: if(...)) while keeping evalDag() outputs intact on deDag.
function flattenDeltaEIfSelect(css) {
  const map = new Map();
  let out = css.replace(/(--gamut-de(?:2000|ok|76)):\s*var\((--gamut--de-m\d+)\);?\s*/g, (_, pub, priv) => {
    map.set(priv, pub);
    return '';
  });
  for (const [priv, pub] of map) {
    out = out.replace(new RegExp(`${escapeRe(priv)}:\\s*0(?:\\.0*)?;?\\s*`, 'g'), '');
    out = out.replace(new RegExp(`${escapeRe(priv)}(?![\\w-])`, 'g'), pub);
  }
  return out;
}

// Lift identical WebKit Q3 guard declarations (`--gamut--wq3` and shared GMA `guardNoneHue`)
// and shared `--gamut--gma-tgt` across analysis parts.
function liftSharedAnalysisRules(chunks) {
  const rewriteWebkitIn = (chunk, oldQ, sel, rawInExpr) => {
    const naIdx = chunk.indexOf(NOT_ALPHA_SUPPORTS);
    const head = (naIdx >= 0 ? chunk.slice(0, naIdx) : chunk)
      .replaceAll(oldQ, '--gamut--gma-q0')
      .replace(`--gamut--gma-q0: ${rawInExpr};`, `--gamut--gma-in: ${rawInExpr}; --gamut--gma-q0: var(--gamut--gma-in);`);
    const tail = naIdx >= 0
      ? chunk.slice(naIdx).replaceAll(oldQ, '--gamut--gma-q0').replaceAll(rawInExpr, 'var(--gamut--gma-in)')
      : '';
    return head + tail;
  };

  const out = chunks.map((c) => {
    if (c.includes('.gamut-minde-3d {')) return rewriteWebkitIn(c, '--gamut--hm-qg0', '.gamut-minde-3d', 'var(--gamut-in, transparent)');
    if (c.includes('.gamut-cam16-fit {')) return rewriteWebkitIn(c, '--gamut--uc-qg0', '.gamut-cam16-fit', 'var(--gamut-in, transparent)');
    if (c.includes('.gamut-ciede2000-fit {')) {
      const m = /--gamut--c2-qg0:\s*([^;]+);/.exec(c);
      if (m) return rewriteWebkitIn(c, '--gamut--c2-qg0', '.gamut-ciede2000-fit', m[1].trim());
    }
    return c;
  });

  const wq3Sels = [];
  let wq3Expr = null;
  let sharedQ0Expr = null;
  const sharedQ0Sels = [];

  const cleaned = out.map((chunk) => {
    const selM = /^(\.gamut-[a-z0-9-]+)\s*\{/m.exec(chunk);
    const sel = selM?.[1];
    let c = chunk;
    if (sel) {
      c = c.replace(new RegExp(`(${escapeRe(NOT_ALPHA_SUPPORTS)}\\s*\\{\\n\\s*${escapeRe(sel)}\\s*\\{)([^}]+)(\\}\\n\\})`), (_, head, body, tail) => {
        let b = body;
        const wqM = /--gamut--wq3:\s*([^;]+);?\s*/.exec(b);
        if (wqM) {
          wq3Expr = wqM[1].trim();
          wq3Sels.push(sel);
          b = b.replace(wqM[0], '');
        }
        const q0M = /--gamut--gma-q0:\s*([^;]+);?\s*/.exec(b);
        if (q0M) {
          sharedQ0Expr = q0M[1].trim();
          sharedQ0Sels.push(sel);
          b = b.replace(q0M[0], '');
        }
        b = b.trim();
        return b ? `${head} ${b} ${tail}` : '';
      });
    }
    return c;
  });

  const extra = [];
  if (wq3Expr && wq3Sels.length >= 2) {
    const rules = [`${wq3Sels.join(', ')} { --gamut--wq3: ${wq3Expr}; }`];
    if (sharedQ0Expr && sharedQ0Sels.length >= 2) {
      rules.push(`${sharedQ0Sels.join(', ')} { --gamut--gma-q0: ${sharedQ0Expr}; }`);
    }
    extra.push(`${NOT_ALPHA_SUPPORTS} {\n  ${rules.join('\n  ')}\n}`);
  }
  return [...cleaned, ...extra].map((c) => c.replaceAll('var(--gamut--wq3)', 'var(--gamut--wq3, 0)'));
}

// Safe CSS compaction: removes redundant spaces around punctuation and * / while strictly
// preserving spaces around + and - (required inside CSS calc()) and inside strings.
function compactCss(css) {
  return css
    .replace(/\n\s*/g, '\n')
    .replace(/\s*([{};,])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/\s*\*\s*/g, '*')
    .replace(/\s*\/\s*/g, '/')
    .replace(/;}/g, '}')
    .replace(/(?<!:)\b(and|not|or)\(/g, '$1 (')
    .trim();
}

export function compileAnalysisBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildAnalysisDags();
  const fnByPart = new Map();
  const classChunksByPart = new Map();
  const partStats = {};

  for (const part of ANALYSIS_PARTS) {
    const entry = dags.get(part);
    const { dag, scheduleOpts, clsOpts, fnOpts } = entry;

    const sched = scheduleDag(dag, ['ciede2000-fit', 'cam16-fit'].includes(part)
      ? { ...scheduleOpts, bankSlots: sharedBankSlots('o', clsOpts.extraRegisters) } : scheduleOpts);
    const clsOut = lowerClass(dag, sched, clsOpts);
    let partCss = BANK_O_PARTS.has(part) ? poolBankORegisters(clsOut.css, clsOut.registers) : clsOut.css;
    if (GMA_PARTS.has(part)) {
      partCss = partCss.replaceAll('var(--gamut-target, srgb)', `var(${GMA_TARGET_PROP})`);
    }
    if (part === 'delta-e') {
      partCss = flattenDeltaEIfSelect(partCss);
    }
    classChunksByPart.set(part, partCss);

    let maxBarrierDepth = -1;
    if (fnOpts) {
      const fnDag = entry.fnDag ?? dag;
      const fnSched = entry.fnDag ? scheduleDag(fnDag, entry.fnScheduleOpts ?? scheduleOpts) : sched;
      const fnOut = lowerFn(fnDag, fnSched, pool, fnOpts);
      fnByPart.set(part, part === 'delta-e' ? `${readbackFunctions()}\n${fnOut.css}` : fnOut.css);
      maxBarrierDepth = fnOut.maxBarrierDepth;
    }

    partStats[part] = {
      ...sched.stats,
      safetyOk: sched.safety.ok,
      unsafeCount: sched.safety.unsafe.length,
      maxBarrierDepth,
    };
  }

  // Brotli-11 locality order: pair CNL GMA parts together, ciede2000-fit next to delta-e, delta-e next to color-extract (xyz bit readback).
  const emitOrder = ['minde-3d', 'cam16-fit', 'ciede2000-fit', 'delta-e', 'color-extract', 'paint-unmix'];
  const classChunks = emitOrder.map((p) => classChunksByPart.get(p));
  const { css: rawClassCss, propertyCount } = hoistAndDedupeProperties(liftSharedAnalysisRules(classChunks));
  const classCss = compactCss(rawClassCss);
  const fnJoined = [pool.emit(), ...fnByPart.values()].join('\n');
  const stats = {
    rawBytes: Buffer.byteLength(classCss),
    brotli11Bytes: brotli11(classCss),
    propertyCount,
    containerCount: (classCss.match(/@container\b/g) ?? []).length,
    fnRawBytes: Buffer.byteLength(fnJoined),
    fnBrotli11Bytes: brotli11(fnJoined),
    parts: partStats,
  };

  return { classCss, fnByPart, pool, dags, stats };
}
