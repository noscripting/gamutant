// Three Stress-Test Pilot Parts Authored Once as Typed Color-Math DAGs (`modules/dag/pilots.mjs`):
//   1. `buildAdaptDag()`        — Bradford chromatic adaptation (3x3, log/exp, WebKit Q3 HDR-safe guard, :root tokens)
//   2. `buildReadableTextDag()` — WCAG 2 continuous contrast solver (`lockF64` on sq/bq, `@media` screen gamut, exact 180/180 sRGB parity)
//   3. `buildCam16FitDag()`     — 11-eval frozen-Jacobian 3D CAM16-UCS gamut mapper (dynamic target enum, iterative CNL, currentColor safe)
// SPDX-License-Identifier: MIT

import { Dag } from './ir.mjs';
import { ADAPT_ILLUMINANTS, BRADFORD_FWD, BRADFORD_INV, WHITE_POINTS_XYZ } from '../adapt.mjs';
import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from '../cam16-fit-hw.mjs';

// ---- Pilot 1: .gamut-adapt / --gamut-adapt() / static-fold ----
export function buildAdaptDag() {
  const d = new Dag('adapt');

  // :root CIE illuminant tokens (--gamut-d65, --gamut-d50, ...)
  const wpNodes = {};
  for (const id of ADAPT_ILLUMINANTS) {
    const [x, y, z] = WHITE_POINTS_XYZ[id];
    const tok = d.color('xyz-d65', [d.num(x, 5), d.num(y, 5), d.num(z, 5)], 1);
    d.addRootToken(`--gamut-${id}`, tok);
    wpNodes[id] = tok;
  }

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true });
  const fromIn = d.input('--gamut-from', { kind: 'color', fallback: wpNodes.d65, noneSafe: true, symbolic: false });
  const toIn = d.input('--gamut-to', { kind: 'color', fallback: wpNodes.d50, noneSafe: true, symbolic: false });

  // Cone response M_B * xyz, guarded log gains log(max(1e-30, ...)), polarization multiply A*B = 2*mix(sq(mix(A,B)), -sq(mix(A,-B)))
  const cone = d.mat3(inSafe, BRADFORD_FWD, { space: 'xyz-d65', alpha: 1, minSf: 6 });

  const coneRow = (row) => {
    const kw = ['x', 'y', 'z'];
    return d.add(...row.map((k, j) => d.mul(d.num(k, 6), d.ch(kw[j]))));
  };
  const toLog = d.rel(toIn, 'xyz-d65', BRADFORD_FWD.map((r) => d.log(d.max(d.num(1e-30), coneRow(r)))), 1);
  const fromLog = d.rel(fromIn, 'xyz-d65', BRADFORD_FWD.map((r) => d.neg(d.log(d.max(d.num(1e-30), coneRow(r))))), 1);
  const gain = d.rel(d.mix('xyz-d65', toLog, fromLog), 'xyz-d65', [
    d.exp(d.mul(2, d.ch('x'))),
    d.exp(d.mul(2, d.ch('y'))),
    d.exp(d.mul(2, d.ch('z'))),
  ], 1);

  const negGain = d.rel(gain, 'xyz-d65', [d.neg(d.ch('x')), d.neg(d.ch('y')), d.neg(d.ch('z'))], 1);
  const sp = d.rel(d.mix('xyz-d65', cone, gain), 'xyz-d65', [
    d.mul(2, d.ch('x'), d.ch('x')),
    d.mul(2, d.ch('y'), d.ch('y')),
    d.mul(2, d.ch('z'), d.ch('z')),
  ], 1);
  const sm = d.rel(d.mix('xyz-d65', cone, negGain), 'xyz-d65', [
    d.mul(-2, d.ch('x'), d.ch('x')),
    d.mul(-2, d.ch('y'), d.ch('y')),
    d.mul(-2, d.ch('z'), d.ch('z')),
  ], 1);

  const xyzOut = d.mat3(d.mix('xyz-d65', sp, sm), BRADFORD_INV, { space: 'xyz-d65', alpha: null, minSf: 6 });
  const out = d.keepAlpha(xyzOut, inSafe, { space: 'xyz-d65' });
  d.output('--gamut-out', out);
  return d;
}

// ---- Pilot 2: .gamut-readable-text / --gamut-readable-text() / static-fold ----
export function buildReadableTextDag() {
  const d = new Dag('readable-text');
  const MID_Y = 0.229129;
  const EPS = 0.000001;

  const rawBg = d.input('--gamut-bg', { kind: 'color', defaultVal: 'white', noneSafe: false, symbolic: true });
  const bgGuard = d.pin(d.guardNoneHue(rawBg, { preserveAlpha: false, preserveHdr: true }), { name: 'bg', initial: 'black', reason: 'fl5-bg-black' });
  const bg = d.lockF64(bgGuard, 'bg-exact');
  const ratioIn = d.input('--gamut-ratio', { kind: 'num', defaultVal: 4.5, range: [-Infinity, Infinity] });
  const fromIn = d.input('--gamut-readable-from', { kind: 'color', fallback: bg, noneSafe: true, symbolic: true });
  const sentinelEnd = d.color('srgb', [d.num(-1000), d.num(0), d.num(0)], 1);
  const toIn = d.input('--gamut-readable-to', { kind: 'color', fallback: sentinelEnd, noneSafe: true, symbolic: true });

  // Screen gamut margin & quantized background (`@media` in class CSS, `if(media(...))` in `@function`, `env.media` in JS)
  const quantCh = (ch) => d.div(d.round(d.mul(d.clamp(0, d.ch(ch), 1), 255)), 255);
  const quantRGB = [quantCh('r'), quantCh('g'), quantCh('b')];
  const lumY = d.add(d.mul(d.num(0.2126, 4), d.ch('r')), d.mul(d.num(0.7152, 4), d.ch('g')), d.mul(d.num(0.0722, 4), d.ch('b')));

  const mSel = d.select([
    { cond: { kind: 'media', query: '(color-gamut: rec2020)' }, value: d.num(1.0082, 5) },
    { cond: { kind: 'media', query: '(color-gamut: p3)' }, value: d.num(1.0076, 5) },
  ], d.num(1));

  // Lock sq and bq to f64 precision so WebKit/Firefox NEVER quantize 228/255 to 6-decimal 0.894118!
  const bq = d.lockF64(d.select([
    { cond: { kind: 'media', query: '(color-gamut: rec2020)' }, value: d.rel(bg, 'rec2020', quantRGB, 1) },
    { cond: { kind: 'media', query: '(color-gamut: p3)' }, value: d.rel(bg, 'display-p3', quantRGB, 1) },
  ], d.rel(bg, 'srgb', quantRGB, 1)), 'srgb-8bit-exact');

  const sq = d.lockF64(d.rel(fromIn, 'srgb', quantRGB, 1), 'srgb-8bit-exact');
  const eq = d.pin(
    d.rel(toIn, 'srgb', quantRGB, d.sub(1, d.pos(d.sub(-500, d.ch('r'))))),
    { name: 'eq', reason: 'readable-end' },
  );

  // Ratio validation in a pinned <color> register (FL5 invalid --gamut-ratio falls back to transparent -> r=0 -> 4.5!)
  const rv = d.pin(
    d.color('srgb-linear', [d.max(1, d.add(ratioIn, 0)), 0, 0], 1),
    { name: 'rv', initial: 'transparent', reason: 'fl5-ratio-guard' },
  );

  // Luminance packing: ys in r, yb in g, ratio in b
  const ysC = d.lockF64(d.rel(sq, 'srgb-linear', [d.add(lumY, 0.05), null, 0], 1), 'wcag-ys-exact');
  const ybC = d.rel(bq, 'srgb-linear', [null, d.add(lumY, 0.05), 0], 1);
  const yb2C = d.rel(bq, 'srgb-linear', [null, null, d.mul(2, d.add(lumY, 0.05))], 1);
  const rvC = d.rel(rv, 'srgb-linear', [null, null, d.mul(2, d.add(d.ch('r'), d.mul(4.5, d.sub(1, d.sign(d.ch('r'))))))], 1);
  const ysYbRv = d.mix('srgb-linear', d.mix('srgb-linear', ysC, ybC), rvC);

  const km = d.max(1, d.mul(d.ch('b'), mSel));
  const md = d.pos(d.sub(d.num(MID_Y, 6), d.ch('g')));
  const br = d.mul(
    d.ge0(d.sub(d.min(d.div(1.05, d.max(0.05, d.ch('g'))), d.mul(20, d.ch('g'))), d.ch('b'))),
    d.pos(d.sub(d.abs(d.sub(d.ch('r'), d.ch('g'))), 1e-6)),
  );
  const autoEndY = d.add(0.05, md, d.mul(br, d.sub(d.pos(d.sub(d.ch('r'), d.ch('g'))), md)));
  const seedFails = d.pos(d.sub(d.mul(d.ch('b'), d.min(d.ch('r'), d.ch('g'))), d.max(d.ch('r'), d.ch('g'))));
  const p1 = d.pin(d.rel(ysYbRv, 'srgb-linear', [
    autoEndY,
    d.mul(d.sub(d.mul(d.ch('g'), km), d.ch('r')), seedFails),
    d.mul(d.sub(d.div(d.ch('g'), km), d.ch('r')), seedFails),
  ], 1), { name: 'p1', reason: 'wcag-targets' });

  const yeC = d.rel(eq, 'srgb-linear', [d.sub(d.add(d.mul(d.add(lumY, 0.05), d.ch('alpha')), d.ch('alpha')), 1), null, 0], 1);
  const p1rC = d.rel(p1, 'srgb-linear', [null, d.ch('r'), 0], 1);
  const yeRes = d.rel(d.mix('srgb-linear', yeC, p1rC), 'srgb-linear', [null, d.add(d.ch('r'), d.mul(d.pos(d.neg(d.ch('r'))), d.sub(d.ch('g'), d.ch('r')))), 0], 1);
  const diffGR = d.sub(d.ch('g'), d.ch('r'));
  const denomGR = d.add(diffGR, d.sub(1, d.abs(d.sign(diffGR))));
  const endBetter = d.pos(d.sub(d.mul(d.max(d.ch('g'), d.ch('b')), d.min(d.ch('r'), d.ch('b'))), d.mul(d.max(d.ch('r'), d.ch('b')), d.min(d.ch('g'), d.ch('b')))));
  const dStage = d.rel(d.mix('srgb-linear', d.mix('srgb-linear', ysC, yeRes), yb2C), 'srgb-linear', [d.div(endBetter, denomGR), null, null], 1);

  const rtT = d.pin(d.rel(
    d.mix('srgb-linear', dStage, d.rel(p1, 'srgb-linear', [null, d.ch('g'), d.ch('b')], 1)),
    'srgb-linear',
    [d.mul(d.sign(d.ch('r')), d.clamp(0, d.mul(d.ch('r'), d.add(d.mul(d.pos(d.ch('r')), d.ch('g')), d.mul(d.sub(1, d.pos(d.ch('r'))), d.ch('b')))), 1)), null, null],
    1,
  ), { name: 't', reason: 'solve-t' });

  const autoWb = d.rel(rtT, 'srgb-linear', [d.pos(d.ch('r')), d.pos(d.ch('r')), d.pos(d.ch('r'))], null);
  const endLin = d.mix('srgb-linear', eq, d.mix('srgb-linear', autoWb, d.rel(eq, 'srgb-linear', [null, null, null], d.sub(1, d.ch('alpha')))));
  const df = d.pin(
    d.mix('srgb-linear', endLin, d.rel(sq, 'srgb-linear', [d.neg(d.ch('r')), d.neg(d.ch('g')), d.neg(d.ch('b'))], 0.5)),
    { name: 'df', reason: 'lin-diff' },
  );

  const im = d.sign(d.sub(d.abs(d.ch('r')), d.mul(d.ch('r'), d.ch('r'))));
  const uB = d.rel(rtT, 'srgb-linear', [null, null, d.mul(2, d.min(1, d.add(d.abs(d.ch('r')), d.mul(d.num(EPS), im))))], 1);
  const rg = d.rel(d.mix('srgb-linear', d.rel(df, 'srgb-linear', ['r', 'g', null], 1), uB), 'srgb-linear', [d.mul(2, d.ch('r'), d.ch('b')), d.mul(2, d.ch('g'), d.ch('b')), null], 1);
  const bl = d.rel(d.mix('srgb-linear', d.rel(df, 'srgb-linear', ['b', null, null], 1), uB), 'srgb-linear', [null, null, d.mul(2, d.ch('r'), d.ch('b'))], 1);
  const linOut = d.mix('srgb-linear', d.rel(sq, 'srgb-linear', [d.mul(2, d.ch('r')), d.mul(2, d.ch('g')), d.mul(2, d.ch('b'))], 1), d.mix('srgb-linear', rg, bl));
  const ah = d.rel(rtT, 'srgb-linear', [null, null, null], d.add(0.375, d.mul(0.125, im, d.sign(d.ch('r')))));
  const linWithDir = d.rel(d.mix('srgb-linear', d.rel(linOut, 'srgb-linear', ['r', 'g', 'b'], null), ah), 'xyz-d65', ['x', 'y', 'z'], 'alpha');
  const quantDir = (ch) => d.div(d.clamp(0, d.roundDown(d.add(d.mul(d.ch(ch), 255), d.mul(d.sub(d.ch('alpha'), 0.25), d.num(3.999996, 7))), 1), 255), 255);
  const out = d.rel(linWithDir, 'srgb', [quantDir('r'), quantDir('g'), quantDir('b')], 1);

  d.output('--gamut-text', out);
  return d;
}

// ---- Pilot 3: .gamut-cam16-fit / --gamut-cam16-fit() / static-fold ----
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
  const tgt = d.input('--gamut-target', { kind: 'kw', defaultVal: 'srgb', ambient: true, syntax: GMA_TARGET_ENUM });

  // CAM16-UCS forward map in xyz-d65 channels: (x, y, z) -> (J', a', b')
  const kM = 0.0228 * FL25_16 * K73_16;
  const kT = (P1K16 * 0.25) / 2000;
  const ucsOf = (src) => {
    const s1 = d.mat3(src, M16_AD, { space: 'xyz-d65', alpha: 1, minSf: 5 });
    const s2 = d.rel(s1, 'xyz-d65', ['x', 'y', 'z'].map((c) =>
      d.div(d.mul(d.sign(d.ch(c)), 400), d.add(1, d.mul(d.num(27.13, 4), d.pow(d.max(1e-30, d.abs(d.ch(c))), d.num(-0.42, 3))))),
    ), 1);
    const u1 = d.rel(s2, 'xyz-d65', [
      d.pow(d.div(d.max(1e-9, d.sub(d.add(d.mul(2, d.ch('x')), d.ch('y'), d.mul(0.05, d.ch('z'))), 0.305)), d.num(AWN16, 5)), d.num(CZ16, 5)),
      d.div(d.add(d.sub(d.mul(11, d.ch('x')), d.mul(12, d.ch('y'))), d.ch('z')), 11),
      d.div(d.sub(d.add(d.ch('x'), d.ch('y')), d.mul(2, d.ch('z'))), 9),
    ], d.clamp(1e-9, d.div(d.add(d.ch('x'), d.ch('y'), d.mul(1.05, d.ch('z')), 0.305), 2000), 1));
    const mRd = d.max(1e-6, d.hypot(d.ch('y'), d.ch('z')));
    const mEhRd = d.add(d.sub(d.mul(d.num(Math.cos(2), 5), d.ch('y')), d.mul(d.num(Math.sin(2), 5), d.ch('z'))), d.mul(3.8, mRd));
    const mMp = d.div(
      d.log(d.add(1, d.mul(d.num(kM, 5), d.pow(d.max(1e-12, d.div(d.mul(d.num(kT, 5), mEhRd), d.max(1e-9, d.ch('alpha')))), d.num(0.9, 2)), d.sqrt(d.max(0, d.ch('x')))))),
      d.num(0.0228, 4),
    );
    const u2a = d.rel(u1, 'xyz-d65', [
      d.div(d.mul(170, d.ch('x')), d.add(1, d.mul(0.7, d.max(0, d.ch('x'))))),
      mMp,
      d.div(d.ch('y'), mRd),
    ], d.add(0.5, d.mul(0.5, d.div(d.ch('z'), mRd))));
    return d.rel(u2a, 'xyz-d65', [d.ch('x'), d.mul(d.ch('y'), d.ch('z')), d.mul(d.ch('y'), d.sub(d.mul(2, d.ch('alpha')), 1))], 1);
  };

  const negXyz = (c) => d.rel(c, 'xyz-d65', [d.neg(d.ch('x')), d.neg(d.ch('y')), d.neg(d.ch('z'))], 1);
  const sqCh = (c, lane) => {
    const s = d.add(d.mul(d.ch('x'), d.ch('x')), d.mul(d.ch('y'), d.ch('y')), d.mul(d.ch('z'), d.ch('z')));
    return d.rel(c, 'xyz-d65', [lane === 0 ? s : null, lane === 1 ? s : null, lane === 2 ? s : null], 1);
  };
  const clipTgt = (c) => d.rel(c, tgt, [d.clamp(0, d.ch('r'), 1), d.clamp(0, d.ch('g'), 1), d.clamp(0, d.ch('b'), 1)], 1);

  const h0 = 0.135, fdH = 0.002, g1 = 0.95, g2 = 1.0, alphaMax = 2.0;
  const fdScale = h0 / (fdH * g1);
  const dScale0 = 0.5 * h0 / 0.5;
  const dScale2 = dScale0 * (g2 / g1);
  const aScale = 0.5 / alphaMax;

  const projExpr = d.add(d.div(d.sub(d.mul(0.5, d.ch('y')), d.mul(2, d.ch('x'))), d.max(1e-12, d.ch('z'))), 0.5);
  const uFromProj = (A, B, nB, nA, scale) => {
    const inner = d.mix('xyz-d65', sqCh(d.mix('xyz-d65', A, B), 0), d.mix('xyz-d65', nB, nA));
    return d.rel(inner, 'xyz-d65', [null, null, null], d.add(0.5, d.clamp(-0.5, d.mul(d.num(scale, 5), projExpr), 0.5)));
  };
  const alphaFromProj = (A, B, nB, nA) => {
    const inner = d.mix('xyz-d65', sqCh(d.mix('xyz-d65', A, B), 0), d.mix('xyz-d65', nB, nA));
    return d.rel(inner, 'xyz-d65', [null, null, null], d.add(0.5, d.mul(d.num(aScale, 5), d.clamp(0, projExpr, alphaMax))));
  };

  // Pin target UCS + negated target + initial clipped guess e0
  const uIn = d.pin(ucsOf(inSafe), { name: 'uin', reason: 'target-ucs' });
  const nUIn = negXyz(uIn);
  const e0 = d.pin(clipTgt(inSafe), { name: 'e0', reason: 'init-clip' });

  // CNL step helper matching cam16-fit-hw.mjs 11-eval frozen-Jacobian schedule
  const cnlStep = (curE, { k, hasLS, reuseJ, scaleUd }) => {
    const isFirst = k === 0;
    const h = isFirst ? h0 : fdH;
    const f0 = d.pin(ucsOf(curE), { name: `f${k}`, reason: 'step-f0' });
    const r0 = d.mix('xyz-d65', f0, nUIn);
    const nR0 = sqCh(r0, 1);

    let d0, d1, d2;
    if (reuseJ) {
      ({ d0, d1, d2 } = reuseJ);
    } else {
      const nF0 = negXyz(f0);
      const pert = (lane) => {
        const chs = ['r', 'g', 'b'].map((c, i) => (i === lane ? d.add(d.ch(c), d.num(h, 5)) : d.ch(c)));
        const raw = d.mix('xyz-d65', ucsOf(d.rel(curE, tgt, chs, 1)), nF0);
        return isFirst ? raw : d.rel(raw, 'xyz-d65', ['x', 'y', 'z'].map((c) => d.mul(d.num(fdScale, 5), d.ch(c))), 1);
      };
      d0 = d.pin(pert(0), { name: `d${k}0`, reason: 'jac-r' });
      d1 = d.pin(pert(1), { name: `d${k}1`, reason: 'jac-g' });
      d2 = d.pin(pert(2), { name: `d${k}2`, reason: 'jac-b' });
    }

    const uR = uFromProj(r0, d0, sqCh(d0, 2), nR0, scaleUd);
    const uG = uFromProj(r0, d1, sqCh(d1, 2), nR0, scaleUd);
    const uB = uFromProj(r0, d2, sqCh(d2, 2), nR0, scaleUd);
    const uVec = d.mix(tgt, d.mix(tgt, d.rel(uR, tgt, ['alpha', null, null], 1), d.rel(uG, tgt, [null, 'alpha', null], 1)), d.rel(uB, tgt, [null, null, 'alpha'], 1));
    const tryE = d.rel(d.mix(tgt, curE, uVec), tgt, ['r', 'g', 'b'].map((c) => d.clamp(0, d.sub(d.mul(2, d.ch(c)), 0.5), 1)), 1);

    let nextE;
    if (!hasLS) {
      nextE = k < 2 ? d.pin(tryE, { name: `e${k + 1}`, reason: 'step-next' }) : tryE;
    } else {
      const trReg = d.pin(tryE, { name: `tr${k}`, reason: 'ls-try' });
      const ft = d.pin(ucsOf(trReg), { name: `ft${k}`, reason: 'ls-ft' });
      const nF0 = negXyz(f0);
      const sec = d.mix('xyz-d65', ft, nF0);
      const al = d.rel(alphaFromProj(r0, sec, sqCh(sec, 2), nR0), tgt, [null, null, null], 'alpha');
      const invCur = d.rel(curE, tgt, ['r', 'g', 'b'].map((c) => d.sub(1, d.ch(c))), 1);
      const diffB = d.mix(tgt, trReg, invCur);
      const shf = d.rel(d.mix(tgt, d.rel(diffB, tgt, ['r', 'g', 'b'], null), al), tgt, ['r', 'g', 'b'].map((c) => d.add(0.5, d.mul(d.sub(d.ch('alpha'), 0.5), d.sub(d.mul(2, d.ch(c)), 1)))), 1);
      const curQ = d.rel(curE, tgt, ['r', 'g', 'b'].map((c) => d.mul(0.25, d.ch(c))), 1);
      const unsh = d.rel(d.mix(tgt, curQ, shf), tgt, ['r', 'g', 'b'].map((c) => d.clamp(0, d.sub(d.mul(8, d.ch(c)), 2), 1)), 1);
      nextE = d.pin(unsh, { name: `e${k + 1}`, reason: 'step-next' });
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
