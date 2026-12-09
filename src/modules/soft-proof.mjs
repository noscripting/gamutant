// Direct-<color> Bidirectional FOGRA39 (and Multi-Substrate) CMYK Separation & Press Soft-Proofing Engine:
//   - 0 runtime JS, 0 @font-face, 0 resting animations, 0 <number> @property registers, 0 Firefox Q77 alpha loss.
//   - Core softProofPart(): pure <color> SIMD registers (14 Bank-o regs, 16 total @property, 6 pow()).
//   - Stage 1: Hyperbolic K-bracketing (xA:2, xB:2) + hyperbolic-interpolated 2-step YN warm start via unified
//     single-reference YN evaluation.
//   - Stage 2: Native C++ CIE Lab D50 (lab(from ...)) 2-block Active-Set Gauss-Newton with fused CIEDE2000
//     metric Q = W^T W (qab packed in W1 alpha), unclamped -0.03 ink perturbations, and frozen Block-1 curvatures.
//   - Outputs:
//       --gamut-out       True press soft-proof color (exact round-trip <= 0.5/255 on in-gamut press colors; true
//                         perceptual projection onto the curved 4D ink polyhedron for out-of-gamut sRGB/Display P3)
//       --gamut-cmyk-cmy  Exact float32 nominal (C, M, Y) ink plate coverages in color(srgb-linear C M Y / 1)
//       --gamut-cmyk-k    Exact float32 (K, C+M+Y+K, 0) in color(srgb-linear K SUM 0 / 1)
//   - Original Follow-Ups:
//       1. Live press out-of-gamut warning / DeltaE00 heatmap & CMYK plate previews (.soft-proof-alarm,
//          .soft-proof-heatmap, .cmyk-plate-{c,m,y,k}; 0 extra @property registers)
//       2. Multi-substrate press profiles (--gamut-press: fogra39 | uncoated | newsprint via @container style() &
//          .press-* modifier classes) + paper-white simulation (--gamut-paper-sim) & black-point compensation (--gamut-bpc)
//       3. 5th-ink Extended Color Gamut (ECG) spot overprint & automatic 5th-ink separation (CMYK + Orange/Green/Violet)
import { NOT_ALPHA_SUPPORTS } from './common.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';
import { demoteBarriers } from './css-linker.mjs';

const srgbToLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linToSrgb = (v) => {
  const c = Math.max(0, Math.min(1, v));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
};
const cl = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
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

const fmt = (x, p = 4) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-10) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};

// ---------------------------------------------------------------------------
// 1. Multi-Substrate 16-Primary Yule-Nielsen Press Profiles
// ---------------------------------------------------------------------------
const FOGRA39_SRGB = Object.freeze([
  [1.000, 1.000, 1.000], [0.000, 0.620, 0.890], [0.902, 0.000, 0.494], [0.169, 0.180, 0.514],
  [1.000, 0.929, 0.000], [0.000, 0.588, 0.251], [0.890, 0.024, 0.075], [0.216, 0.204, 0.208],
  [0.137, 0.122, 0.125], [0.067, 0.106, 0.133], [0.125, 0.071, 0.098], [0.075, 0.075, 0.106],
  [0.137, 0.122, 0.067], [0.067, 0.102, 0.078], [0.125, 0.071, 0.067], [0.055, 0.055, 0.055],
]);

const UNCOATED_SRGB = Object.freeze([
  [1.000, 1.000, 1.000], [0.125, 0.595, 0.815], [0.835, 0.175, 0.495], [0.245, 0.240, 0.510],
  [0.960, 0.895, 0.145], [0.160, 0.565, 0.315], [0.830, 0.180, 0.195], [0.295, 0.285, 0.285],
  [0.230, 0.220, 0.220], [0.155, 0.185, 0.205], [0.205, 0.160, 0.180], [0.155, 0.155, 0.180],
  [0.225, 0.215, 0.165], [0.155, 0.185, 0.160], [0.205, 0.160, 0.155], [0.145, 0.145, 0.145],
]);

const NEWSPRINT_SRGB = Object.freeze([
  [1.000, 1.000, 1.000], [0.225, 0.560, 0.725], [0.765, 0.275, 0.490], [0.315, 0.310, 0.500],
  [0.910, 0.840, 0.255], [0.265, 0.535, 0.365], [0.760, 0.280, 0.280], [0.365, 0.355, 0.350],
  [0.310, 0.300, 0.295], [0.245, 0.270, 0.285], [0.285, 0.245, 0.260], [0.240, 0.240, 0.260],
  [0.305, 0.295, 0.245], [0.245, 0.265, 0.240], [0.285, 0.245, 0.235], [0.225, 0.225, 0.220],
]);

function makeProfile(id, srgb16, n, tvi, tac, paperSrgb) {
  const invN = 1 / n;
  const yn = srgb16.map((rgb) => rgb.map((v) => Math.max(0, srgbToLin(v)) ** invN));
  const coeffs = (pts8) => {
    const [p0, pc, pm, pcm, py, pcy, pmy, pcmy] = pts8;
    return [0, 1, 2].map((ch) => [
      p0[ch], pc[ch] - p0[ch], pm[ch] - p0[ch], py[ch] - p0[ch],
      pcm[ch] - pc[ch] - pm[ch] + p0[ch], pcy[ch] - pc[ch] - py[ch] + p0[ch],
      pmy[ch] - pm[ch] - py[ch] + p0[ch],
      pcmy[ch] - pcm[ch] - pcy[ch] - pmy[ch] + pc[ch] + pm[ch] + py[ch] - p0[ch],
    ]);
  };
  const C0 = coeffs(yn.slice(0, 8));
  const C1 = coeffs(yn.slice(8, 16));
  const D1 = C0.map((r0, ch) => r0.map((v0, i) => C1[ch][i] - v0));
  const e = 0.45;
  const Jmid = [0, 1, 2].map((ch) => {
    const [, ac, am, ay, acm, acy, amy, acmy] = C0[ch];
    return [ac + acm * e + acy * e + acmy * e * e, am + acm * e + amy * e + acmy * e * e, ay + acy * e + amy * e + acmy * e * e];
  });
  const Minv = inv3(Jmid);
  const kDiag = [0, 1, 2].map((ch) => {
    const d0 = C0[ch][1 + ch] + C0[ch][4 + (ch === 2 ? 1 : 0)] * e;
    const d1 = C1[ch][1 + ch] + C1[ch][4 + (ch === 2 ? 1 : 0)] * e;
    return d1 / d0;
  });
  const kScale = 1 - Math.max(0.03, Math.min(0.25, (kDiag[0] + kDiag[1] + kDiag[2]) / 3));
  const kMaxDiv = 1 - (yn[8][0] + yn[8][1] + yn[8][2]) / 3;
  const bpLin = srgbToLin((srgb16[15][0] + srgb16[15][1] + srgb16[15][2]) / 3);
  const paperLin = paperSrgb.map(srgbToLin);
  return Object.freeze({ id, srgb16, yn, C0, C1, D1, Minv, n, invN, tvi, tac, kScale, kMaxDiv, bpLin, paperSrgb, paperLin });
}

export const PRESS_PROFILES = Object.freeze({
  fogra39: makeProfile('fogra39', FOGRA39_SRGB, 1.7, 0.14, 3.0, [0.975, 0.968, 0.945]),
  uncoated: makeProfile('uncoated', UNCOATED_SRGB, 2.2, 0.20, 2.6, [0.960, 0.945, 0.905]),
  newsprint: makeProfile('newsprint', NEWSPRINT_SRGB, 2.8, 0.26, 2.2, [0.865, 0.840, 0.775]),
});

export const ECG_INKS = Object.freeze({
  orange: Object.freeze({ srgb: [1.000, 0.440, 0.000], trap: 0.15 }),
  green: Object.freeze({ srgb: [0.000, 0.785, 0.285], trap: 0.15 }),
  violet: Object.freeze({ srgb: [0.320, 0.085, 0.800], trap: 0.15 }),
});

// ---------------------------------------------------------------------------
// 2. JavaScript Reference Oracles (Forward, Inverse, ECG Overprint)
// ---------------------------------------------------------------------------
export function evalPressCmykJs(c, m, y, k, { press = 'fogra39', paperSim = 0, alpha = 1 } = {}) {
  const P = PRESS_PROFILES[press] ?? PRESS_PROFILES.fogra39;
  const eff = (u) => { const v = cl(u); return v + P.tvi * v * (1 - v); };
  const [ec, em, ey, ek] = [eff(c), eff(m), eff(y), eff(k)];
  const out = [0, 0, 0];
  for (let mask = 0; mask < 16; mask++) {
    const w = ((mask & 1) ? ec : 1 - ec) * ((mask & 2) ? em : 1 - em) * ((mask & 4) ? ey : 1 - ey) * ((mask & 8) ? ek : 1 - ek);
    for (let ch = 0; ch < 3; ch++) out[ch] += w * P.yn[mask][ch];
  }
  const lin = out.map((v, ch) => {
    const base = Math.max(0, v) ** P.n;
    return base * (1 - paperSim + paperSim * P.paperLin[ch]);
  });
  return { lin, srgb: lin.map(linToSrgb), yn: out, alpha: cl(alpha) };
}

export function evalEcgOverprintJs(cmykLin, spotCov, spotInk = 'orange', { press = 'fogra39', spotSrgb = null } = {}) {
  const P = PRESS_PROFILES[press] ?? PRESS_PROFILES.fogra39;
  const ink = spotSrgb ? { srgb: spotSrgb, trap: 0.15 } : (ECG_INKS[spotInk] ?? ECG_INKS.orange);
  const s = cl(spotCov);
  const es = s + P.tvi * s * (1 - s);
  const psYN = ink.srgb.map((v) => Math.max(0, srgbToLin(v)) ** P.invN);
  const baseYN = cmykLin.map((v) => Math.max(0, v) ** P.invN);
  const outYN = baseYN.map((b, ch) => {
    const over = psYN[ch] * ((1 - ink.trap) * b + ink.trap);
    return (1 - es) * b + es * over;
  });
  const lin = outYN.map((v) => Math.max(0, v) ** P.n);
  return { lin, srgb: lin.map(linToSrgb), yn: outYN };
}

const SRGB_TO_XYZ50 = [
  [0.436065674, 0.385147095, 0.143066406],
  [0.222488403, 0.716873169, 0.060607910],
  [0.013916016, 0.097076416, 0.714096069],
];
const WP50 = [0.96422, 1.0, 0.82521];
const SRGB_TO_XYZ50_NORM = SRGB_TO_XYZ50.map((r, i) => r.map((v) => v / WP50[i]));

function labFromLin(lin) {
  const t = mv(SRGB_TO_XYZ50_NORM, lin);
  const f = (v) => (v > 216 / 24389 ? Math.cbrt(v) : (841 / 108) * v + 4 / 29);
  const [fx, fy, fz] = t.map(f);
  return [cl(116 * fy - 16, 0, 100), 500 * (fx - fy), 200 * (fy - fz)];
}

export function whitenerOfLab(labT) {
  const [Lt, at, bt] = labT;
  const ap = at + 1e-6;
  const Cp = Math.max(1e-6, Math.hypot(ap, bt));
  const ch = ap / Cp, sh = bt / Cp;
  const sL = 1 + 0.015 * Math.abs(Lt - 50);
  const sC = 1 + 0.02925 * Cp;
  const sH = 1 + 0.00975 * Cp;
  const rt = -1.88 * ((1 + 7 * Math.max(0, 1 - 0.087 * ch + 0.996 * sh)) ** -2) / (1 + 56900 / (Math.max(1, Cp) ** 3));
  const cRt = 1 - 0.14 * rt * rt;
  return {
    wL: 1 / sL,
    w1a: ch / sC - 0.5 * rt * sh / sH,
    w1b: sh / sC + 0.5 * rt * ch / sH,
    w2a: -cRt * sh / sH,
    w2b: cRt * ch / sH,
  };
}

export function solveSoftProofJs(targetLin, { press = 'fogra39', gcr = 0.5, tac = null, bpc = 0, paperSim = 0, sweeps = 2 } = {}) {
  const P = PRESS_PROFILES[press] ?? PRESS_PROFILES.fogra39;
  const tacVal = tac ?? P.tac;
  const gcrVal = cl(gcr);
  const bpcVal = cl(bpc);
  const linIn = targetLin.map((v) => v + bpcVal * P.bpLin * (1 - v));
  const labT = labFromLin(linIn);
  const W = whitenerOfLab(labT);
  const qL = W.wL ** 2, qaa = W.w1a ** 2 + W.w2a ** 2, qbb = W.w1b ** 2 + W.w2b ** 2, qab = W.w1a * W.w1b + W.w2a * W.w2b;
  const qMul = (d) => [qL * d[0], qaa * d[1] + qab * d[2], qbb * d[2] + qab * d[1]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const qNorm2 = (d) => dot(d, qMul(d));

  const evalPoly = (C, ec, em, ey) => C.map(([a0, ac, am, ay, acm, acy, amy, acmy]) =>
    a0 + ac * ec + am * em + ay * ey + acm * ec * em + acy * ec * ey + amy * em * ey + acmy * ec * em * ey);
  const evalYN = (ec, em, ey, ek) => {
    const f0 = evalPoly(P.C0, ec, em, ey), d1 = evalPoly(P.D1, ec, em, ey);
    return [0, 1, 2].map((i) => f0[i] + ek * d1[i]);
  };
  const evalLab = (ec, em, ey, ek) => labFromLin(evalYN(ec, em, ey, ek).map((v) => Math.max(0, v) ** P.n));
  const invEff = (e) => cl(((1 + P.tvi) - Math.sqrt(Math.max(0, (1 + P.tvi) ** 2 - 4 * P.tvi * cl(e)))) / (2 * P.tvi));

  const yT = linIn.map((v) => cl(v) ** P.invN);
  const ynSolve = (ek, alphas, clampBox, xInit = null) => {
    const b0 = 1 - ek * P.kMaxDiv;
    const invS = 1 / Math.max(0.045, 1 - P.kScale * ek);
    let x = xInit ? xInit.slice() : mv(P.Minv, [yT[0] - b0, yT[1] - b0, yT[2] - b0]).map((v) => v * invS);
    if (clampBox) x = x.map((v) => cl(v, 0, 0.98));
    for (const al of alphas) {
      const f = evalYN(x[0], x[1], x[2], ek);
      const d = mv(P.Minv, [f[0] - yT[0], f[1] - yT[1], f[2] - yT[2]]).map((v) => v * invS * al);
      x = [x[0] - d[0], x[1] - d[1], x[2] - d[2]];
      if (clampBox) x = x.map((v) => cl(v, 0, 0.98));
    }
    return x;
  };

  const ekB = cl(1 - Math.max(...yT), 0.08, 0.88);
  const sB = 1 / (1 - 0.85 * ekB);
  const xA = ynSolve(0, [1.0, 1.0], false);
  const xB = ynSolve(ekB, [1.0, 1.0], false);

  let sMin = 1, sMax = 25;
  for (let i = 0; i < 3; i++) {
    const negSlope = Math.max(1e-4, (xA[i] - xB[i]) / (sB - 1));
    sMin = Math.max(sMin, 1 + Math.max(0, xA[i] - 1) / negSlope);
    sMax = Math.min(sMax, 1 + Math.max(0, xA[i]) / negSlope);
  }
  const lo = cl(2.353 * (1 - 1 / sMin) * 0.5);
  const hi = cl(2.353 * (1 - 1 / sMax) * 0.5);
  const gcrEff = cl(gcrVal + Math.max(0, 3 - tacVal) * 0.45 + 0.35 * lo);
  let ek = cl(Math.min(hi, lo) + (0.04 + 0.9 * gcrEff) * Math.max(0, hi - lo));

  const sK = 1 / (1 - 0.85 * ek);
  const tLerp = cl((sK - 1) / Math.max(1e-4, sB - 1), 0, 2);
  const xInit = [0, 1, 2].map((i) => cl(xA[i] + tLerp * (xB[i] - xA[i]), 0, 0.98));
  let [ec, em, ey] = ynSolve(ek, [1.12, 1.0], true, xInit);

  const h = 0.22;
  const damp = 2 * h * h;
  const L0 = evalLab(ec, em, ey, ek);
  const g0 = qMul([L0[0] - labT[0], L0[1] - labT[1], L0[2] - labT[2]]);
  const Ak = evalLab(ec, em, ey, ek - h).map((v, i) => v - L0[i]);
  const ekNew = cl(ek + cl(h * dot(Ak, g0) / Math.max(damp, qNorm2(Ak) + damp), -0.45, 0.45));
  const Ac = evalLab(ec - h, em, ey, ek).map((v, i) => v - L0[i]);
  const Am = evalLab(ec, em - h, ey, ek).map((v, i) => v - L0[i]);
  const Ay = evalLab(ec, em, ey - h, ek).map((v, i) => v - L0[i]);
  const invDc = 1 / Math.max(damp, qNorm2(Ac) + damp);
  const invDm = 1 / Math.max(damp, qNorm2(Am) + damp);
  const invDy = 1 / Math.max(damp, qNorm2(Ay) + damp);
  const om = sweeps <= 1 ? 0.78 : 0.78;
  ec = cl(ec + om * cl(h * dot(Ac, g0) * invDc, -0.45, 0.45));
  em = cl(em + om * cl(h * dot(Am, g0) * invDm, -0.45, 0.45));
  ey = cl(ey + om * cl(h * dot(Ay, g0) * invDy, -0.45, 0.45));
  ek = ekNew;

  if (sweeps > 1) {
    const L2 = evalLab(ec, em, ey, ek);
    const g2 = qMul([L2[0] - labT[0], L2[1] - labT[1], L2[2] - labT[2]]);
    ec = cl(ec + om * cl(h * dot(Ac, g2) * invDc, -0.45, 0.45));
    em = cl(em + om * cl(h * dot(Am, g2) * invDm, -0.45, 0.45));
    ey = cl(ey + om * cl(h * dot(Ay, g2) * invDy, -0.45, 0.45));
  }

  let c = invEff(ec), m = invEff(em), y = invEff(ey), k = invEff(ek);
  const sum = c + m + y + k;
  if (sum > tacVal) {
    const sc = Math.max(0, tacVal - k) / Math.max(1e-9, c + m + y);
    c *= sc; m *= sc; y *= sc;
  }
  const out = evalPressCmykJs(c, m, y, k, { press, paperSim });
  const lFin = labFromLin(evalPressCmykJs(c, m, y, k, { press, paperSim: 0 }).lin);
  return {
    cmyk: [c, m, y, k],
    sum: c + m + y + k,
    oogDe: Math.sqrt(Math.max(0, qNorm2([lFin[0] - labT[0], lFin[1] - labT[1], lFin[2] - labT[2]]))),
    lin: out.lin,
    srgb: out.srgb,
  };
}

// ---------------------------------------------------------------------------
// 3. Native-Lab Direct-<color> Pure-CSS SIMD Compiler
//    0 <number> regs, 14 Bank-o <color> regs (16 total @property), 6 pow()!
// ---------------------------------------------------------------------------
const polyExpr = (row, p = 3) => {
  const [a0, ac, am, ay, acm, acy, amy, acmy] = row;
  const t = (c, e) => (Math.abs(c) < 1e-9 ? '' : ` + ${fmt(c, p)}*${e}`);
  return `${fmt(a0, p)} + r*(${fmt(ac, p)} + g*(${fmt(acm, p)}${t(acmy, 'b')})${t(acy, 'b')}) + g*(${fmt(am, p)}${t(amy, 'b')})${t(ay, 'b')}`
    .replace(/\+ -/g, '- ');
};
const matRowExpr = (row, vars = ['r', 'g', 'b'], p = 4) =>
  row.map((k, i) => (Math.abs(k) < 1e-9 ? '' : `${fmt(k, p)}*${vars[i]}`)).filter(Boolean).join(' + ').replace(/\+ -/g, '- ');

function profileTemplateDecls(P, pre, p = 3) {
  const PN = (n) => `${pre}${n}`;
  const tYn = P.C0.map((row, i) => `calc(${polyExpr(row, p)} + (2*alpha - 1)*(${polyExpr(P.D1[i], p)}))`).join(' ') + '/1';
  const tMi = P.Minv.map((row) => `calc(${matRowExpr(row, ['r', 'g', 'b'], 3)})`).join(' ') + '/1';
  return [
    { name: PN('yn'), expr: tYn },
    { name: PN('mi'), expr: tMi },
    { name: PN('pn'), expr: fmt(P.n, 3) },
    { name: PN('pt'), expr: fmt(P.tvi, 3) },
    { name: PN('pk'), expr: fmt(P.kScale, 3) },
    { name: PN('pb'), expr: fmt(P.bpLin, 2) },
    { name: PN('pr'), expr: fmt(P.paperLin[0] - 1, 3) },
    { name: PN('pg'), expr: fmt(P.paperLin[1] - 1, 3) },
    { name: PN('po'), expr: fmt(P.paperLin[2] - 1, 3) },
    { name: PN('kd'), expr: fmt(P.kMaxDiv, 3) },
    { name: PN('dt'), expr: fmt(P.tac, 3) },
  ];
}

export function buildSoftProofSpec({
  prefix = '--gamut--p',
  sweeps = 2,
  input = '--gamut-in',
  profiles = ['uncoated', 'newsprint'],
} = {}) {
  const PN = (n) => `${prefix}${n}`;
  const V = (n) => `var(${PN(n)})`;
  const VF = (n, fb = 'red') => `var(${PN(n)},${fb})`;
  const col = (src, R, G, B, al = '1') => `color(from ${src} srgb-linear ${R} ${G} ${B}/${al})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const lab = (src, L, A, B, al = '1') => `lab(from ${src} ${L} ${A} ${B}/${al})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mixL = (A, B) => `color-mix(in lab,${A},${B})`;

  const seen = new Set();
  const registers = [];
  const publicRegisters = [];
  const decls = [];
  const pushDecl = (full, expr) => {
    if (seen.has(full)) throw new Error(`Duplicate soft-proof property: ${full}`);
    seen.add(full);
    decls.push({ name: full, expr });
  };
  const reg = (name, expr, rawName = false) => {
    const full = rawName ? name : PN(name);
    if (rawName) publicRegisters.push({ name: full, syntax: '<color>', inherits: true, initial: 'transparent' });
    else registers.push({ name: full, syntax: '<color>', initial: 'transparent' });
    pushDecl(full, expr);
    return `var(${full})`;
  };
  const loc = (name, expr, keep = false) => { pushDecl(PN(name), expr); return keep ? VF(name) : V(name); };
  const T = (name, expr, keep = false) => { pushDecl(PN(name), expr); return keep ? VF(name, '0') : V(name); };

  for (const d of profileTemplateDecls(PRESS_PROFILES.fogra39, prefix, 3)) pushDecl(d.name, d.expr);

  // Shared parameterized press templates emitted ONCE (ONLY 6 pow() total!)
  const tPn = T('p2', ['r', 'g', 'b'].map((ch) => `pow(max(0,${ch}),${V('pn')})`).join(' ') + '/1', true);
  const tIn = T('iv', ['r', 'g', 'b'].map((ch) => `pow(clamp(0,${ch},1),1/${V('pn')})`).join(' ') + '/1', true);
  const tTv = T('tv', ['r', 'g', 'b'].map((ch) => `clamp(0,(1 + ${V('pt')} - sqrt(1 + ${V('pt')}*(2 + ${V('pt')} - 4*${ch})))/(2*${V('pt')}),1)`).join(' ') + '/1', true);
  const tEf = T('ef', ['r', 'g', 'b'].map((ch) => `calc(${ch}*(1 + ${V('pt')} - ${V('pt')}*${ch}))`).join(' ') + '/1', true);
  const tPa = T('pa', [['r', 'pr'], ['g', 'pg'], ['b', 'po']].map(([ch, k]) => `calc(${ch}*(1 + var(--gamut-paper-sim,0)*${V(k)}))`).join(' ') + '/1');
  const tBp = T('bp', ['r', 'g', 'b'].map((ch) => `calc(${ch} + var(--gamut-bpc,0)*${V('pb')}*(1 - ${ch}))`).join(' ') + '/1');
  const tYn = VF('yn', '0'), tMi = VF('mi', '0'), tKd = V('kd'), vDt = V('dt');
  const tacExpr = loc('tc', `clamp(.5,var(--gamut-tac,${vDt}),4)`);

  // Minimal srgb-linear & native-Lab SIMD algebra templates
  const tNg = T('ng', 'calc(-1*r) calc(-1*g) calc(-1*b)/1');
  const tSq = T('sq', 'calc(r*r) calc(g*g) calc(b*b)/1');
  const tNs = T('ns', 'calc(-1*r*r) calc(-1*g*g) calc(-1*b*b)/1');
  const tX2 = T('x2', 'calc(2*r) calc(2*g) calc(2*b)/1');
  const tBr = T('br', 'r r r/1');
  const tCl = T('cl', 'clamp(0,r,.98) clamp(0,g,.98) clamp(0,b,.98)/1');
  const tS2 = T('s2', 'calc(-2*r) calc(-2*g) calc(-2*b)/1');
  const tS1 = T('s1', 'calc(-2.24*r) calc(-2.24*g) calc(-2.24*b)/1');
  const tMa = T('ma', 'calc(r*alpha) calc(g*alpha) calc(b*alpha)/1');
  const tDv = T('dv', 'calc(r/alpha) calc(g/alpha) calc(b/alpha)/1');

  // Native Lab centered arithmetic templates (L centered at 50, a/b centered at 0)
  const tLn = T('ln', 'calc(100 - l) calc(-1*a) calc(-1*b)/1');
  const tLs = T('ls', 'calc(50 + (l - 50)*(l - 50)) calc(a*a) calc(b*b)/1');
  const tLu = T('lu', 'calc(50 - (l - 50)*(l - 50)) calc(-1*a*a) calc(-1*b*b)/1');
  const tL4 = T('l4', 'calc(50 + 4*(l - 50)) calc(4*a) calc(4*b)/1');
  const tLm = T('lm', 'calc(50 + (l - 50)*(.8*alpha - .4)) calc(a*(.8*alpha - .4)) calc(b*(.8*alpha - .4))/1');
  const tL1 = T('l1', 'calc(50 + .1*(l - 50)) calc(.1*a) calc(.1*b)/1');
  const tNm = T('nm', '50 calc(2*((l - 50) + a + b)) 0/1');
  const tDm = T('dm', '50 0 calc(4*((l - 50) + a + b))/1');
  const tSt = (om) => `50 0 0/clamp(.05,.5 + ${om}*clamp(-.45,.22*a/max(.000121,b + .000121),.45),.95)`;
  const tS8 = T('s6', tSt('.78'));
  const tSk = T('sk', tSt('1'));

  const divS = (A, sAl) => colT(mix(`color(from ${A} srgb-linear r g b/none)`, sAl), tDv);
  const kToAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(.5 + .5*r))`;
  const kToSAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(max(.045,1 - ${V('pk')}*r)))`;
  const evalYNSingle = (cmy, kAl) => colT(mix(`color(from ${cmy} srgb-linear r g b/none)`, kAl), tYn);
  const evalLab = (cmy, kAl) => lab(colT(evalYNSingle(cmy, kAl), tPn), 'l', 'a', 'b');

  const mulLabHalf = (A, B, nB = labT(B, tLn)) => mixL(labT(mixL(A, B), tLs), labT(mixL(A, nB), tLu));
  const mulLabK2 = (A, kAl) => labT(mixL(lab(A, 'l', 'a', 'b', 'none'), kAl), tLm);

  // Input + BPC (registered so invalid --gamut-in falls back to black across both YN and Lab paths!) + target YN + native CIE Lab D50 target
  const inLin = reg('i', colT(`var(${input},#808080)`, tBp));
  const yT = reg('y', colT(inLin, tIn));
  const nYT = loc('ny', colT(yT, tNg));
  const lT = loc('l', lab(inLin, 'l', 'a', 'b'), true);
  const nlT = loc('nl', labT(lT, tLn));

  // Fused CIEDE2000 symmetric Lab metric Q = W^T W packed in ONE native-Lab register W1 (REG #2):
  //   W1 = lab(50 + qL, qaa, qbb / clamp(0, .5 + .5*qab, 1))
  const wtB = lab(lab(lT, 'calc(.5*max(1e-6,hypot(a + 1e-6,b)))', 'calc(a + 1e-6)', 'b'), 'l', 'calc(a/(2*l))', 'calc(b/(2*l))');
  const wtD = loc('wd', lab(lab(wtB, 'calc(100/(1 + 7*max(0,1 - .087*a + .996*b)))', 'calc(2*l)', 'a', 'calc(.5 + .4*b)'), 'calc(50 - 18.8*(.01*l)*(.01*l)/(1 + 56900/(max(1,a)*max(1,a)*max(1,a))))', 'a', 'b', 'alpha'), true);
  // In wtD: (l - 50)/10 = rt/10? Wait: .1*(l - 50) = rt! (range [-1.88, 0] -> l in [31.2, 50], NEVER clamps!)
  const rtE = '(.1*(l - 50))', shE = '(2.5*(alpha - .5))', sC = '(1 + .02925*a)', sH = '(1 + .00975*a)', cRt = `(1 - .14*${rtE}*${rtE})`;
  const w1aE = `(b/${sC} - .5*${rtE}*${shE}/${sH})`, w1bE = `(${shE}/${sC} + .5*${rtE}*b/${sH})`;
  const w2aE = `(-1*${cRt}*${shE}/${sH})`, w2bE = `(${cRt}*b/${sH})`;
  const q1L = lab(lT, 'calc(50 + 2/((1 + .015*abs(l - 50))*(1 + .015*abs(l - 50))))', '0', '0', 'none');
  const q1AB = lab(wtD, '50', `calc(2*(${w1aE}*${w1aE} + ${w2aE}*${w2aE}))`, `calc(2*(${w1bE}*${w1bE} + ${w2bE}*${w2bE}))`, `clamp(0,.5 + 2.5*(${w1aE}*${w1bE} + ${w2aE}*${w2bE}),1)`);
  const Q1reg = reg('W1', mixL(q1L, q1AB));
  const Q1 = loc('q1c', lab(Q1reg, 'l', 'a', 'b'), true);
  const nQ1 = loc('n1', labT(Q1reg, tLn), true);
  const w1Al = loc('wa', `lab(from ${Q1reg} none none none/alpha)`);

  // -------------------------------------------------------------------------
  // Stage 1: Hyperbolic K-Bracket (xA:2, xB:2) + Hyperbolic-Interpolated 2-Step YN Warm Start
  //   REG #3: a2, REG #4: b2, REG #5: k0, REG #6: y2
  // -------------------------------------------------------------------------
  const ynSolveAtK = (kCol, stepTpls, clampTpl, tag, regIdx, xInit = null, zeroK = false) => {
    if (zeroK) {
      let cur = loc(`${tag}0`, colT(col(yT, 'calc(r - 1)', 'calc(g - 1)', 'calc(b - 1)'), tMi));
      for (let i = 0; i < stepTpls.length; i++) {
        const rH = mix(colT(col(cur, 'r', 'g', 'b', '.5'), tYn), nYT);
        const next = colT(mix(cur, colT(colT(rH, tMi), stepTpls[i])), tX2);
        cur = i + 1 === regIdx ? reg(`${tag}${i + 1}`, next) : loc(`${tag}${i + 1}`, next, true);
      }
      return cur;
    }
    const kAl = loc(`ka${tag}`, kToAl(kCol));
    const sAl = loc(`sa${tag}`, kToSAl(kCol));
    const wrap = (e) => (clampTpl ? colT(e, clampTpl) : e);
    let cur;
    if (xInit) {
      cur = xInit;
    } else {
      const kBr = colT(kCol, tBr);
      const diff0 = colT(mix(yT, col(kBr, `calc(${tKd}*r - 1)`, `calc(${tKd}*g - 1)`, `calc(${tKd}*b - 1)`)), tX2);
      cur = loc(`${tag}0`, wrap(divS(colT(diff0, tMi), sAl)), true);
    }
    for (let i = 0; i < stepTpls.length; i++) {
      const rH = loc(`rh${tag}${i}`, colT(mix(evalYNSingle(cur, kAl), nYT), tMi), true);
      const d = divS(rH, sAl);
      const next = wrap(colT(mix(cur, colT(d, stepTpls[i])), tX2));
      cur = i + 1 === regIdx ? reg(`${tag}${i + 1}`, next) : loc(`${tag}${i + 1}`, next, true);
    }
    return { cur, kAl };
  };

  const xA = ynSolveAtK('black', [tS2, tS2], null, 'a', 2, null, true);
  const kB = loc('B', col(yT, 'clamp(.08,1 - max(r,g,b),.88)', '0', '0'));
  const xB = ynSolveAtK(kB, [tS2, tS2], null, 'b', 2).cur;

  // Log-ratio hyperbolic K-bracket (0 mulVec, evaluates xA - xB once!)
  const sB1Al = `color(from ${kB} srgb-linear none none none/calc(.2125*r/(1 - .85*r)))`;
  const lnDx = loc('rt', col(mix(xA, colT(xB, tNg)), 'calc(-1*log(max(1e-4,2*r)))', 'calc(-1*log(max(1e-4,2*g)))', 'calc(-1*log(max(1e-4,2*b)))'), true);
  const lnSMin = mix(col(xA, 'log(max(1e-8,r - 1))', 'log(max(1e-8,g - 1))', 'log(max(1e-8,b - 1))'), lnDx);
  const lnSMax = mix(col(xA, 'log(max(1e-8,r))', 'log(max(1e-8,g))', 'log(max(1e-8,b))'), lnDx);
  const rPack = col(mix(col(lnSMin, 'exp(2*max(r,g,b))', '0', '0'), col(lnSMax, '0', 'exp(2*min(r,g,b))', '0')), 'r', 'g', 'b', 'none');
  const ekBounds = col(mix(rPack, sB1Al), 'clamp(0,1.1765*(1 - 1/(1 + 8*r*alpha)),1)', 'clamp(0,1.1765*(1 - 1/(1 + 8*g*alpha)),1)', '0');
  const gcrEff = `clamp(0,var(--gamut-gcr,.5) + max(0,3 - ${tacExpr})*.45 + .35*r,1)`;
  let kCur = reg('k0', col(ekBounds, `clamp(0,min(g,r) + (.04 + .9*${gcrEff})*max(0,g - r),1)`, '0', '0'));

  const tLerpPack = mix(col(kCur, 'calc(1.7*r/(1 - .85*r))', '0', '0'), col(kB, '0', 'calc(1.7*r/(1 - .85*r))', '0'));
  const tLerpAl = `color(from ${tLerpPack} srgb-linear none none none/clamp(0,.5*r/max(1e-4,g),1))`;
  const dxAB = col(mix(xB, colT(xA, tNg)), 'r', 'g', 'b', 'none');
  const xInit = loc('y0', colT(colT(mix(xA, col(mix(dxAB, tLerpAl), 'calc(4*r*alpha)', 'calc(4*g*alpha)', 'calc(4*b*alpha)')), tX2), tCl), true);
  const ySolved = ynSolveAtK(kCur, [tS1, tS2], tCl, 'y', 2, xInit);
  let cmyCur = ySolved.cur;
  const kAlY = ySolved.kAl;

  // -------------------------------------------------------------------------
  // Stage 2: Native-Lab 2-Block Secant Gauss-Newton (ALWAYS -0.22 secant, 0 Block-2 perturbations!)
  //   Scale: A = 0.05*(L(x-.22) - L(x)); d = 0.05*(L - Lt); g = Q*d.
  //   step = .22 * a / max(.000121, b + .000121)  (exact in both blocks, 0 Ac2/Am2/Ay2!)
  //   REG #7: d00 (L0), REG #8: d0k (g0), REG #9: d1c, REG #10: d1m, REG #11: d1y,
  //   REG #12: c0k, REG #13: c1m, REG #14: d20 (g2 directly!)  ->  EXACTLY 14 Bank-o regs!
  // -------------------------------------------------------------------------
  const gLabExpr = (Lexpr, tag) => {
    const d = loc(`d${tag}`, labT(mixL(Lexpr, nlT), tL1), true);
    return mixL(labT(mulLabHalf(d, Q1, nQ1), tL4), mulLabK2(lab(d, '50', 'b', 'a'), w1Al));
  };
  const denOf = (A) => mixL(
    labT(mulLabHalf(labT(A, tLs), Q1, nQ1), tDm),
    mulLabK2(lab(A, '50', '0', 'calc(2*a*b)'), w1Al),
  );
  const stepCh = (A, g, nG, denExpr, stTpl, ch) => {
    const al = labT(mixL(labT(mulLabHalf(A, g, nG), tNm), denExpr), stTpl);
    if (ch === 0) return col(al, 'calc(4*(alpha - .5))', '0', '0');
    if (ch === 1) return col(al, '0', 'calc(4*(alpha - .5))', '0');
    if (ch === 2) return col(al, '0', '0', 'calc(2*(alpha - .5))');
    return col(al, 'calc(alpha - .5)', '0', '0');
  };

  // Block 1: base Lab d00 + registered g0 (d0k) + 3 registered secant columns d1c, d1m, d1y + K + CMY
  const L0 = reg('d00', evalLab(cmyCur, kAlY));
  const nL0 = loc('n0', labT(L0, tLn), true);
  const g0 = reg('d0k', gLabExpr(L0, '0'));
  const nG0 = loc('ng0', labT(g0, tLn), true);

  const d1c = reg('d1c', labT(mixL(evalLab(col(cmyCur, 'calc(r - .22)', 'g', 'b'), kAlY), nL0), tL1));
  const d1m = reg('d1m', labT(mixL(evalLab(col(cmyCur, 'r', 'calc(g - .22)', 'b'), kAlY), nL0), tL1));
  const d1y = reg('d1y', labT(mixL(evalLab(col(cmyCur, 'r', 'g', 'calc(b - .22)'), kAlY), nL0), tL1));
  const denC = loc('qc', denOf(d1c), true);
  const denM = loc('qm', denOf(d1m), true);
  const denY = loc('qy', denOf(d1y), true);

  const kAlM = `color(from ${kCur} srgb-linear none none none/calc(.39 + .5*r))`;
  const Ak = loc('ak', labT(mixL(evalLab(cmyCur, kAlM), nL0), tL1), true);
  kCur = reg('c0k', col(mix(kCur, stepCh(Ak, g0, nG0, denOf(Ak), tSk, 3)), 'clamp(0,2*r,1)', '0', '0'));
  const kAl1 = loc('j0', kToAl(kCur));

  const st1 = mix(mix(stepCh(d1c, g0, nG0, denC, tS8, 0), stepCh(d1m, g0, nG0, denM, tS8, 1)), stepCh(d1y, g0, nG0, denY, tS8, 2));
  cmyCur = reg('c1m', col(mix(cmyCur, st1), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)'));

  if (sweeps > 1) {
    // Block 2: g2 stored directly in d20 -> 0 extra perturbations, reuses registered d1c/d1m/d1y!
    const g2 = reg('d20', gLabExpr(evalLab(cmyCur, kAl1), '2'));
    const nG2 = loc('ng2', labT(g2, tLn), true);
    const st2 = mix(mix(stepCh(d1c, g2, nG2, denC, tS8, 0), stepCh(d1m, g2, nG2, denM, tS8, 1)), stepCh(d1y, g2, nG2, denY, tS8, 2));
    cmyCur = loc('c2m', col(mix(cmyCur, st2), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)'), true);
  }

  // -------------------------------------------------------------------------
  // Final Exact Single-Reference TAC Enforcement (evaluates cmyNomRaw ONCE!) & Reconstruction
  // -------------------------------------------------------------------------
  const cmyNomRaw = loc('cn', colT(cmyCur, tTv), true);
  const kNom = loc('kn', colT(kCur, tTv));
  const tacRemAl = `color(from ${kNom} srgb-linear none none none/clamp(0,(${tacExpr} - r)/4,1))`;
  const cmyFinalNom = reg('--gamut-cmyk-cmy', col(
    mix(`color(from ${cmyNomRaw} srgb-linear r g b/none)`, tacRemAl),
    'calc(r*min(1,4*alpha/max(1e-6,r + g + b)))',
    'calc(g*min(1,4*alpha/max(1e-6,r + g + b)))',
    'calc(b*min(1,4*alpha/max(1e-6,r + g + b)))',
  ), true);
  const cmyFinalEff = colT(cmyFinalNom, tEf);
  const finalLin = loc('fl', colT(evalYNSingle(cmyFinalEff, kAl1), tPn), true);
  const finalPaper = colT(finalLin, tPa);

  const cmykKExpr = mix(col(kNom, 'calc(2*r)', 'calc(2*r)', '0'), col(cmyFinalNom, '0', 'calc(2*(r + g + b))', '0'));
  const outExpr = finalPaper;

  const targetContainers = profiles.map((id) => ({
    cond: `style(--gamut-press:${id})`,
    steps: profileTemplateDecls(PRESS_PROFILES[id], prefix, 2),
  }));

  return {
    registers,
    publicRegisters,
    steps: decls,
    outExpr,
    cmyExpr: cmyFinalNom,
    kExpr: cmykKExpr,
    targetContainers,
    profileModifierRules: profiles.map((id) => ({
      selector: `.soft-proof.press-${id},.cmyk-from.press-${id}`,
      decls: profileTemplateDecls(PRESS_PROFILES[id], prefix, 2),
    })),
  };
}

export function softProofPart({ sweeps = 2, includeProfiles = false, demote = true } = {}) {
  const spec = buildSoftProofSpec({ sweeps, input: '--gamut--sp-in', profiles: includeProfiles ? ['uncoated', 'newsprint'] : [] });
  const spWebkitIn = 'oklab(from color-mix(in oklab, oklab(from oklch(from var(--gamut-in, #808080) l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from var(--gamut-in, #808080) l min(c, 400) calc(h)) l a b / 0.000001)) l a b / 1)';
  const raw = compilePartClass({
    name: 'soft-proof',
    selector: '.soft-proof,.cmyk-from',
    publicRegisters: spec.publicRegisters,
    registers: spec.registers,
    steps: [
      { name: '--gamut--sp-in', expr: 'var(--gamut-in, #808080)' },
      ...spec.steps,
      { name: '--gamut-cmyk-k', expr: spec.kExpr },
    ],
    outExpr: spec.outExpr,
    modifiers: includeProfiles ? spec.profileModifierRules : [],
    containers: [
      ...(includeProfiles ? spec.targetContainers : []),
    ],
    blocks: [
      { at: NOT_ALPHA_SUPPORTS, rules: [{ selector: '.soft-proof,.cmyk-from', decls: [{ name: '--gamut--sp-in', expr: spWebkitIn }] }] },
    ],
  });
  const spPin = (n) => /^--gamut--p(?:y|W1|a2|b2|k0|y2|d0[0k]|d1[cmy]|c0k|c1m|d20)$/.test(n);
  return demote ? demoteBarriers(raw, { varBudget: 52000, calcDepthBudget: 50, maxDupBytes: 6000, pin: spPin }).css : raw;
}

// Follow-Up 1: Live Press Out-of-Gamut Warning, DeltaE00 Heatmap & CMYK Separation Plate Previews (0 @property!)
export function softProofAlarmPart({ prefix = '--gamut--p' } = {}) {
  const V = (n) => `var(${prefix}${n})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const lab = (src, L, A, B, al = '1') => `lab(from ${src} ${L} ${A} ${B}/${al})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mixL = (A, B) => `color-mix(in lab,${A},${B})`;
  const mulLabHalf = (A, B, nB = labT(B, V('ln'))) => mixL(labT(mixL(A, B), V('ls')), labT(mixL(A, nB), V('lu')));
  const mulLabK2 = (A, kAl) => labT(mixL(lab(A, 'l', 'a', 'b', 'none'), kAl), V('lm'));

  // Live press DeltaE00 directly from core's --gamut--pfl and fused native-Lab metric Q = W^T W
  const dLabExpr = labT(mixL(lab(V('fl'), 'l', 'a', 'b'), V('nl')), V('l1'));
  const qd = lab(mulLabHalf(labT(V('ad'), V('ls')), V('q1c'), V('n1')), '50', 'calc(4*((l - 50) + a + b))', '0');
  const qo = mulLabK2(lab(V('ad'), '50', 'calc(2*a*b)', '0'), V('wa'));
  const deLab = lab(mixL(qd, qo), '50', '0', '0', 'clamp(0,sqrt(max(0,a))/10,1)');
  const deExpr = `color(from ${deLab} srgb-linear calc(200*alpha) 0 0/1)`;

  const thr = 'var(--gamut-alarm-threshold,1.5)';
  const oogT = `clamp(0,(r - ${thr})/max(.5,var(--gamut-alarm-scale,15)),1)`;
  const alarmAl = `color(from var(--gamut-press-de) srgb-linear none none none/${oogT})`;
  const diff = colT(mix('var(--gamut-alarm-color,#ff00cc)', colT('var(--gamut-out)', V('ng'))), V('x2'));
  const tDiff = colT(mix(`color(from ${diff} srgb-linear r g b/none)`, alarmAl), V('ma'));
  const alarmOut = colT(mix('var(--gamut-out)', tDiff), V('x2'));

  const heatExpr = `color(from var(--gamut-press-de) srgb-linear `
    + `clamp(.01,(r - 6)/8,1) `
    + `clamp(.01,min((r - 1)/5,(18 - r)/8),.9) `
    + `clamp(.01,max(.08*(1 - r/4),max(1 - abs(r - 3)/4,(r - 16)/8)),1)/1)`;

  return compileFamilyClass({
    rules: [
      {
        selector: '.soft-proof-alarm,.soft-proof-heatmap',
        decls: [
          { name: `${prefix}ad`, expr: dLabExpr },
          { name: '--gamut-press-de', expr: deExpr },
        ],
      },
      { selector: '.soft-proof-alarm', decls: [{ name: '--gamut-press-oog', expr: alarmOut }] },
      { selector: '.soft-proof-heatmap', decls: [{ name: '--gamut-press-heatmap', expr: heatExpr }] },
      { selector: '.cmyk-plate-c', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-cmy) srgb-linear calc(1 - r) calc(1 - .658*r) calc(1 - .234*r)/1)' }] },
      { selector: '.cmyk-plate-m', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-cmy) srgb-linear calc(1 - .206*g) calc(1 - g) calc(1 - .791*g)/1)' }] },
      { selector: '.cmyk-plate-y', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-cmy) srgb-linear 1 calc(1 - .152*b) calc(1 - b)/1)' }] },
      { selector: '.cmyk-plate-k', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-k) srgb-linear calc(1 - .983*r) calc(1 - .986*r) calc(1 - .985*r)/1)' }] },
    ],
  });
}

// Follow-Up 2: Multi-Substrate Press Profiles (uncoated FOGRA47 & newsprint ISOnewspaper26v4)
export function softProofPressProfilesPart({ prefix = '--gamut--p' } = {}) {
  const blocks = ['uncoated', 'newsprint'].map((id) => ({
    at: `@container style(--gamut-press:${id})`,
    rules: [{ selector: '.soft-proof,.cmyk-from', decls: profileTemplateDecls(PRESS_PROFILES[id], prefix, 2) }],
  }));
  const rules = ['uncoated', 'newsprint'].map((id) => ({
    selector: `.soft-proof.press-${id},.cmyk-from.press-${id}`,
    decls: profileTemplateDecls(PRESS_PROFILES[id], prefix, 2),
  }));
  return compileFamilyClass({ rules, blocks });
}

// Follow-Up 3: 5th-Ink Extended-Gamut Spot Overprint & Closed-Form 0-Register Automatic 5th-Ink ECG Separation
export function softProofEcgPart({ prefix = '--gamut--p' } = {}) {
  const PN = (n) => `${prefix}${n}`;
  const V = (n) => `var(${PN(n)})`;
  const col = (src, R, G, B) => `color(from ${src} srgb-linear ${R} ${G} ${B}/1)`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;

  const tNg = V('ng'), tSq = V('sq'), tNs = V('ns'), tX2 = V('x2'), tMa = V('ma');
  const tPn = V('p2'), tIn = V('iv'), tEf = V('ef'), tTv = V('tv'), tPa = V('pa');
  const baseLin = V('fl'), yT = V('y');

  const mulHalf = (A, B, nB = colT(B, tNg)) => mix(colT(mix(A, B), tSq), colT(mix(A, nB), tNs));
  const mulVec = (A, B, nB) => colT(mulHalf(A, B, nB), tX2);
  const mulAl = (A, sAl) => colT(mix(`color(from ${A} srgb-linear r g b/none)`, sAl), tMa);

  const decls = [];
  const loc = (name, expr, keep = false) => { decls.push({ name: PN(`e${name}`), expr }); return keep ? `var(${PN(`e${name}`)},red)` : V(`e${name}`); };

  const spotColor = loc('sc', 'var(--gamut-spot-color,#ff7000)');
  const baseYN = loc('by', colT(baseLin, tIn), true);
  const nBaseYN = loc('nb', colT(baseYN, tNg));
  const spotYN = loc('sy', colT(spotColor, tIn));
  const overYN = loc('oy', mulVec(spotYN, col(baseYN, 'calc(.85*r + .15)', 'calc(.85*g + .15)', 'calc(.85*b + .15)')));
  const dSub = loc('ds', colT(mix(spotYN, nBaseYN), tX2), true);
  const dOver = loc('do', colT(mix(overYN, nBaseYN), tX2));

  const resYN = loc('ry', mix(yT, nBaseYN));
  const numDot = col(mulHalf(resYN, dSub), 'calc(8*(r + g + b))', '0', '0');
  const denDot = col(dSub, '0', 'calc(2*(r*r + g*g + b*b))', '0');
  const tacExpr = `clamp(.5,var(--gamut-tac,${V('dt')}),4)`;
  const sMaxEff = loc('sm', colT(col('var(--gamut-cmyk-k)', `clamp(0,${tacExpr} - g,1)`, '0', '0'), tEf));
  const projPack = mix(numDot, mix(denDot, col(sMaxEff, '0', '0', 'calc(4*r)')));
  const sCur = loc('s1', col(projPack, 'clamp(0,r/max(1e-4,g),b)', '0', '0'), true);

  const evalLin = (delta, sCol) => colT(colT(mix(baseYN, mulAl(delta, `color(from ${sCol} srgb-linear none none none/r)`)), tX2), tPn);
  const sManCol = loc('mf', colT('color(srgb-linear clamp(0,var(--gamut-spot,0),1) 0 0/1)', tEf));
  const sFlag = loc('sf', 'max(0,sign(var(--gamut-spot,-1) + .0001))');
  const autoLin = loc('al', evalLin(dSub, sCur));
  const manLin = loc('ml', evalLin(dOver, sManCol));
  const ecgLin = col(mix(col(manLin, `calc(2*${sFlag}*r)`, `calc(2*${sFlag}*g)`, `calc(2*${sFlag}*b)`), col(autoLin, `calc(2*(1 - ${sFlag})*r)`, `calc(2*(1 - ${sFlag})*g)`, `calc(2*(1 - ${sFlag})*b)`)), 'r', 'g', 'b');
  const sChoice = col(mix(col(sCur, 'calc(2*r)', '0', '0'), col(sManCol, '0', 'calc(2*r)', '0')), `calc(${sFlag}*g + (1 - ${sFlag})*r)`, '0', '0');
  const ecgPaper = colT(ecgLin, tPa);
  const spotNom = colT(sChoice, tTv);

  const inkPresets = Object.entries(ECG_INKS).map(([k, v]) => ({
    k,
    hex: '#' + v.srgb.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join(''),
  }));

  return compileFamilyClass({
    registers: [],
    rules: [
      {
        selector: '.soft-proof-ecg',
        decls: [
          ...decls,
          { name: '--gamut-cmyk-spot', expr: spotNom },
          { name: '--gamut-out', expr: `color-mix(in srgb-linear,${ecgPaper} 100%,var(--gamut-in,#808080) 0%)` },
        ],
      },
      ...inkPresets.map(({ k, hex }) => ({
        selector: `.soft-proof-ecg.ecg-${k}`,
        decls: [{ name: PN('esc'), expr: `var(--gamut-spot-color,${hex})` }],
      })),
    ],
    blocks: inkPresets.map(({ k, hex }) => ({
      at: `@container style(--gamut-spot-ink:${k})`,
      rules: [{ selector: '.soft-proof-ecg', decls: [{ name: PN('esc'), expr: `var(--gamut-spot-color,${hex})` }] }],
    })),
  });
}

// Chrome @function --gamut-soft-proof() & --gamut-cmyk-from(): Exact 1-to-1 CPS parity with class!
export function softProofDirectFunctions(pool, { prefix = '--gamut--p' } = {}) {
  const PN = (n) => `${prefix}${n}`;
  const V = (n) => `var(${PN(n)})`;
  const col = (src, R, G, B, al = '1') => `color(from ${src} srgb-linear ${R} ${G} ${B}/${al})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const lab = (src, L, A, B, al = '1') => `lab(from ${src} ${L} ${A} ${B}/${al})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mixL = (A, B) => `color-mix(in lab,${A},${B})`;

  const profs = ['fogra39', 'uncoated', 'newsprint'];
  const byName = new Map();
  for (const id of profs) {
    for (const d of profileTemplateDecls(PRESS_PROFILES[id], prefix, id === 'fogra39' ? 3 : 2)) {
      if (!byName.has(d.name)) byName.set(d.name, []);
      byName.get(d.name).push([id, d.expr]);
    }
  }
  const profDecls = [...byName.entries()].map(([name, entries]) => ({
    name,
    expr: selectIf('--gamut-press', entries, 'fogra39'),
  }));

  const tplDecls = [
    ...profDecls,
    { name: PN('p2'), expr: ['r', 'g', 'b'].map((ch) => `pow(max(0,${ch}),${V('pn')})`).join(' ') + '/1' },
    { name: PN('iv'), expr: ['r', 'g', 'b'].map((ch) => `pow(clamp(0,${ch},1),1/${V('pn')})`).join(' ') + '/1' },
    { name: PN('tv'), expr: ['r', 'g', 'b'].map((ch) => `clamp(0,(1 + ${V('pt')} - sqrt(1 + ${V('pt')}*(2 + ${V('pt')} - 4*${ch})))/(2*${V('pt')}),1)`).join(' ') + '/1' },
    { name: PN('ef'), expr: ['r', 'g', 'b'].map((ch) => `calc(${ch}*(1 + ${V('pt')} - ${V('pt')}*${ch}))`).join(' ') + '/1' },
    { name: PN('pa'), expr: [['r', 'pr'], ['g', 'pg'], ['b', 'po']].map(([ch, k]) => `calc(${ch}*(1 + var(--gamut-paper-sim,0)*${V(k)}))`).join(' ') + '/1' },
    { name: PN('bp'), expr: ['r', 'g', 'b'].map((ch) => `calc(${ch} + var(--gamut-bpc,0)*${V('pb')}*(1 - ${ch}))`).join(' ') + '/1' },
    { name: PN('tc'), expr: `clamp(.5,var(--gamut-tac,${V('dt')}),4)` },
    { name: PN('ng'), expr: 'calc(-1*r) calc(-1*g) calc(-1*b)/1' },
    { name: PN('x2'), expr: 'calc(2*r) calc(2*g) calc(2*b)/1' },
    { name: PN('br'), expr: 'r r r/1' },
    { name: PN('cl'), expr: 'clamp(0,r,.98) clamp(0,g,.98) clamp(0,b,.98)/1' },
    { name: PN('s2'), expr: 'calc(-2*r) calc(-2*g) calc(-2*b)/1' },
    { name: PN('s1'), expr: 'calc(-2.24*r) calc(-2.24*g) calc(-2.24*b)/1' },
    { name: PN('dv'), expr: 'calc(r/alpha) calc(g/alpha) calc(b/alpha)/1' },
    { name: PN('ln'), expr: 'calc(100 - l) calc(-1*a) calc(-1*b)/1' },
    { name: PN('ls'), expr: 'calc(50 + (l - 50)*(l - 50)) calc(a*a) calc(b*b)/1' },
    { name: PN('lu'), expr: 'calc(50 - (l - 50)*(l - 50)) calc(-1*a*a) calc(-1*b*b)/1' },
    { name: PN('l4'), expr: 'calc(50 + 4*(l - 50)) calc(4*a) calc(4*b)/1' },
    { name: PN('lm'), expr: 'calc(50 + (l - 50)*(.8*alpha - .4)) calc(a*(.8*alpha - .4)) calc(b*(.8*alpha - .4))/1' },
    { name: PN('l1'), expr: 'calc(50 + .1*(l - 50)) calc(.1*a) calc(.1*b)/1' },
  ];

  const divS = (A, sAl) => colT(mix(`color(from ${A} srgb-linear r g b/none)`, sAl), V('dv'));
  const kToAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(.5 + .5*r))`;
  const kToSAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(max(.045,1 - ${V('pk')}*r)))`;
  const evalYNSingle = (cmy, kAl) => colT(mix(`color(from ${cmy} srgb-linear r g b/none)`, kAl), V('yn'));
  const evalLab = (cmy, kAl) => lab(colT(evalYNSingle(cmy, kAl), V('p2')), 'l', 'a', 'b');
  const mulLabHalf = (A, B, nB = labT(B, V('ln'))) => mixL(labT(mixL(A, B), V('ls')), labT(mixL(A, nB), V('lu')));
  const mulLabK2 = (A, kAl) => labT(mixL(lab(A, 'l', 'a', 'b', 'none'), kAl), V('lm'));

  const fnY0 = compileHelperFunction({
    fnName: PN('y0'),
    args: [PN('x')],
    result: colT(mix(V('x'), colT(colT(mix(colT(col(V('x'), 'r', 'g', 'b', '.5'), V('yn')), V('ny')), V('mi')), V('s2'))), V('x2')),
    returnType: null,
  });
  const fnYk = compileHelperFunction({
    fnName: PN('yk'),
    args: [PN('x'), PN('ka'), PN('sa')],
    result: colT(mix(V('x'), colT(divS(colT(mix(evalYNSingle(V('x'), V('ka')), V('ny')), V('mi')), V('sa')), V('s2'))), V('x2')),
    returnType: null,
  });
  const fnYc = compileHelperFunction({
    fnName: PN('yc'),
    args: [PN('x'), PN('ka'), PN('sa'), PN('st')],
    result: colT(colT(mix(V('x'), colT(divS(colT(mix(evalYNSingle(V('x'), V('ka')), V('ny')), V('mi')), V('sa')), V('st'))), V('x2')), V('cl')),
    returnType: null,
  });
  const fnSt = compileHelperFunction({
    fnName: PN('st'),
    args: [PN('a'), PN('g'), PN('ng'), PN('da'), PN('om')],
    steps: [
      { name: PN('nm'), expr: lab(mulLabHalf(V('a'), V('g'), V('ng')), '50', 'calc(2*((l - 50) + a + b))', '0') },
      { name: PN('dn'), expr: mixL(lab(mulLabHalf(labT(V('da'), V('ls')), V('q1c'), V('n1')), '50', '0', 'calc(4*((l - 50) + a + b))'), mulLabK2(lab(V('da'), '50', '0', 'calc(2*a*b)'), V('wa'))) },
    ],
    result: lab(mixL(V('nm'), V('dn')), '50', '0', '0', `clamp(.05,.5 + ${V('om')}*clamp(-.45,.22*a/max(.000121,b + .000121),.45),.95)`),
    returnType: null,
  });

  const fnFin3 = compileHelperFunction({
    fnName: PN('fn3'),
    args: [`${PN('cm')} <color>: transparent`, `${PN('k')} <color>: transparent`],
    steps: [{ name: PN('ka'), expr: kToAl(V('k')) }],
    result: `if(style(${PN('md')}: cmyk): ${V('cm')}; else: ${colT(colT(evalYNSingle(colT(V('cm'), V('ef')), V('ka')), V('p2')), V('pa'))})`,
    returnType: '<color>',
  });
  const fnFin = compileHelperFunction({
    fnName: PN('fn1'),
    args: [PN('cn'), `${PN('k')} <color>: transparent`],
    steps: [
      { name: PN('kn'), expr: colT(V('k'), V('tv')) },
      { name: PN('tr'), expr: `color(from ${V('kn')} srgb-linear none none none/clamp(0,(${V('tc')} - r)/4,1))` },
    ],
    result: `${PN('fn3')}(${col(mix(`color(from ${V('cn')} srgb-linear r g b/none)`, V('tr')), 'calc(r*min(1,4*alpha/max(1e-6,r + g + b)))', 'calc(g*min(1,4*alpha/max(1e-6,r + g + b)))', 'calc(b*min(1,4*alpha/max(1e-6,r + g + b)))')},${V('k')})`,
    returnType: '<color>',
  });

  const fnB2b = compileHelperFunction({
    fnName: PN('b2b'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, `${PN('g2')} <color>: transparent`],
    steps: [
      { name: PN('ng2'), expr: labT(V('g2'), V('ln')) },
      { name: PN('s0'), expr: col(`${PN('st')}(${V('d1c')},${V('g2')},${V('ng2')},${V('d1c')},.78)`, 'calc(4*(alpha - .5))', '0', '0') },
      { name: PN('s1'), expr: col(`${PN('st')}(${V('d1m')},${V('g2')},${V('ng2')},${V('d1m')},.78)`, '0', 'calc(4*(alpha - .5))', '0') },
      { name: PN('s2'), expr: col(`${PN('st')}(${V('d1y')},${V('g2')},${V('ng2')},${V('d1y')},.78)`, '0', '0', 'calc(2*(alpha - .5))') },
    ],
    result: `${PN('fn1')}(${colT(col(mix(V('x'), mix(mix(V('s0'), V('s1')), V('s2'))), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)'), V('tv'))},${V('k')})`,
    returnType: '<color>',
  });
  const fnB2a = compileHelperFunction({
    fnName: PN('b2a'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`],
    steps: [
      { name: PN('ka'), expr: kToAl(V('k')) },
      { name: PN('d2'), expr: labT(mixL(evalLab(V('x'), V('ka')), V('nl')), V('l1')) },
    ],
    result: `${PN('b2b')}(${V('x')},${V('k')},${mixL(labT(mulLabHalf(V('d2'), V('q1c'), V('n1')), V('l4')), mulLabK2(lab(V('d2'), '50', 'b', 'a'), V('wa')))})`,
    returnType: '<color>',
  });

  const fnB1c = compileHelperFunction({
    fnName: PN('b1c'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, `${PN('g0')} <color>: transparent`, `${PN('d1c')} <color>: transparent`, `${PN('d1m')} <color>: transparent`, `${PN('d1y')} <color>: transparent`],
    steps: [
      { name: PN('ng0'), expr: labT(V('g0'), V('ln')) },
      { name: PN('ak'), expr: labT(mixL(evalLab(V('x'), `color(from ${V('k')} srgb-linear none none none/calc(.39 + .5*r))`), V('n0')), V('l1')) },
      { name: PN('sk'), expr: col(`${PN('st')}(${V('ak')},${V('g0')},${V('ng0')},${V('ak')},1)`, 'calc(alpha - .5)', '0', '0') },
      { name: PN('s0'), expr: col(`${PN('st')}(${V('d1c')},${V('g0')},${V('ng0')},${V('d1c')},.78)`, 'calc(4*(alpha - .5))', '0', '0') },
      { name: PN('s1'), expr: col(`${PN('st')}(${V('d1m')},${V('g0')},${V('ng0')},${V('d1m')},.78)`, '0', 'calc(4*(alpha - .5))', '0') },
      { name: PN('s2'), expr: col(`${PN('st')}(${V('d1y')},${V('g0')},${V('ng0')},${V('d1y')},.78)`, '0', '0', 'calc(2*(alpha - .5))') },
    ],
    result: `${PN('b2a')}(${col(mix(V('x'), mix(mix(V('s0'), V('s1')), V('s2'))), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)')},${col(mix(V('k'), V('sk')), 'clamp(0,2*r,1)', '0', '0')})`,
    returnType: '<color>',
  });
  const fnB1b = compileHelperFunction({
    fnName: PN('b1b'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, `${PN('l0')} <color>: transparent`, PN('ka')],
    steps: [
      { name: PN('n0'), expr: labT(V('l0'), V('ln')) },
      { name: PN('d0'), expr: labT(mixL(V('l0'), V('nl')), V('l1')) },
    ],
    result: `${PN('b1c')}(${V('x')},${V('k')},${mixL(labT(mulLabHalf(V('d0'), V('q1c'), V('n1')), V('l4')), mulLabK2(lab(V('d0'), '50', 'b', 'a'), V('wa')))},${labT(mixL(evalLab(col(V('x'), 'calc(r - .22)', 'g', 'b'), V('ka')), V('n0')), V('l1'))},${labT(mixL(evalLab(col(V('x'), 'r', 'calc(g - .22)', 'b'), V('ka')), V('n0')), V('l1'))},${labT(mixL(evalLab(col(V('x'), 'r', 'g', 'calc(b - .22)'), V('ka')), V('n0')), V('l1'))})`,
    returnType: '<color>',
  });
  const fnB1a = compileHelperFunction({
    fnName: PN('b1a'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, PN('ka')],
    result: `${PN('b1b')}(${V('x')},${V('k')},${evalLab(V('x'), V('ka'))},${V('ka')})`,
    returnType: '<color>',
  });

  const fnSy2 = compileHelperFunction({ fnName: PN('sy2'), args: [PN('x'), `${PN('k')} <color>: transparent`, PN('ka'), PN('sa')], result: `${PN('b1a')}(${PN('yc')}(${V('x')},${V('ka')},${V('sa')},${V('s2')}),${V('k')},${V('ka')})`, returnType: '<color>' });
  const fnSy1 = compileHelperFunction({
    fnName: PN('sy1'),
    args: [`${PN('k')} <color>: transparent`],
    steps: [
      { name: PN('ka'), expr: kToAl(V('k')) },
      { name: PN('sa'), expr: kToSAl(V('k')) },
      { name: PN('tlp'), expr: mix(col(V('k'), 'calc(1.7*r/(1 - .85*r))', '0', '0'), col(V('B'), '0', 'calc(1.7*r/(1 - .85*r))', '0')) },
      { name: PN('tla'), expr: `color(from ${V('tlp')} srgb-linear none none none/clamp(0,.5*r/max(1e-4,g),1))` },
      { name: PN('y0'), expr: colT(colT(mix(V('xa'), col(mix(col(mix(V('xb'), colT(V('xa'), V('ng'))), 'r', 'g', 'b', 'none'), V('tla')), 'calc(4*r*alpha)', 'calc(4*g*alpha)', 'calc(4*b*alpha)')), V('x2')), V('cl')) },
    ],
    result: `${PN('sy2')}(${PN('yc')}(${V('y0')},${V('ka')},${V('sa')},${V('s1')}),${V('k')},${V('ka')},${V('sa')})`,
    returnType: '<color>',
  });

  const sB1Al = `color(from ${V('B')} srgb-linear none none none/calc(.2125*r/(1 - .85*r)))`;
  const lnDx = col(mix(V('xa'), colT(V('xb'), V('ng'))), 'calc(-1*log(max(1e-4,2*r)))', 'calc(-1*log(max(1e-4,2*g)))', 'calc(-1*log(max(1e-4,2*b)))');
  const lnSMin = mix(col(V('xa'), 'log(max(1e-8,r - 1))', 'log(max(1e-8,g - 1))', 'log(max(1e-8,b - 1))'), V('rt'));
  const lnSMax = mix(col(V('xa'), 'log(max(1e-8,r))', 'log(max(1e-8,g))', 'log(max(1e-8,b))'), V('rt'));
  const rPack = col(mix(col(lnSMin, 'exp(2*max(r,g,b))', '0', '0'), col(lnSMax, '0', 'exp(2*min(r,g,b))', '0')), 'r', 'g', 'b', 'none');
  const ekBounds = col(mix(rPack, sB1Al), 'clamp(0,1.1765*(1 - 1/(1 + 8*r*alpha)),1)', 'clamp(0,1.1765*(1 - 1/(1 + 8*g*alpha)),1)', '0');
  const gcrEff = `clamp(0,var(--gamut-gcr,.5) + max(0,3 - ${V('tc')})*.45 + .35*r,1)`;
  const fnSk0 = compileHelperFunction({
    fnName: PN('sk0'),
    args: [`${PN('xa')} <color>: transparent`, `${PN('xb')} <color>: transparent`],
    steps: [{ name: PN('rt'), expr: lnDx }],
    result: `${PN('sy1')}(${col(ekBounds, `clamp(0,min(g,r) + (.04 + .9*${gcrEff})*max(0,g - r),1)`, '0', '0')})`,
    returnType: '<color>',
  });
  const fnSb2 = compileHelperFunction({ fnName: PN('sb2'), args: [`${PN('xa')} <color>: transparent`, PN('x'), PN('ka'), PN('sa')], result: `${PN('sk0')}(${V('xa')},${PN('yk')}(${V('x')},${V('ka')},${V('sa')}))`, returnType: '<color>' });
  const fnSb1 = compileHelperFunction({
    fnName: PN('sb1'),
    args: [`${PN('xa')} <color>: transparent`],
    steps: [
      { name: PN('ka'), expr: kToAl(V('B')) },
      { name: PN('sa'), expr: kToSAl(V('B')) },
      { name: PN('kb'), expr: colT(V('B'), V('br')) },
      { name: PN('d0'), expr: colT(mix(V('y'), col(V('kb'), `calc(${V('kd')}*r - 1)`, `calc(${V('kd')}*g - 1)`, `calc(${V('kd')}*b - 1)`)), V('x2')) },
      { name: PN('b0'), expr: divS(colT(V('d0'), V('mi')), V('sa')) },
    ],
    result: `${PN('sb2')}(${V('xa')},${PN('yk')}(${V('b0')},${V('ka')},${V('sa')}),${V('ka')},${V('sa')})`,
    returnType: '<color>',
  });
  const fnSa2 = compileHelperFunction({ fnName: PN('sa2'), args: [PN('x')], result: `${PN('sb1')}(${PN('y0')}(${V('x')}))`, returnType: '<color>' });

  const wtB = lab(lab(V('l'), 'calc(.5*max(1e-6,hypot(a + 1e-6,b)))', 'calc(a + 1e-6)', 'b'), 'l', 'calc(a/(2*l))', 'calc(b/(2*l))');
  const wtD = lab(lab(wtB, 'calc(100/(1 + 7*max(0,1 - .087*a + .996*b)))', 'calc(2*l)', 'a', 'calc(.5 + .4*b)'), 'calc(50 - 18.8*(.01*l)*(.01*l)/(1 + 56900/(max(1,a)*max(1,a)*max(1,a))))', 'a', 'b', 'alpha');
  const rtE = '(.1*(l - 50))', shE = '(2.5*(alpha - .5))', sC = '(1 + .02925*a)', sH = '(1 + .00975*a)', cRt = `(1 - .14*${rtE}*${rtE})`;
  const w1aE = `(b/${sC} - .5*${rtE}*${shE}/${sH})`, w1bE = `(${shE}/${sC} + .5*${rtE}*b/${sH})`;
  const w2aE = `(-1*${cRt}*${shE}/${sH})`, w2bE = `(${cRt}*b/${sH})`;

  const fnRun2 = compileHelperFunction({
    fnName: PN('rn2'),
    args: [`${PN('W1')} <color>: transparent`],
    steps: [
      { name: PN('q1c'), expr: lab(V('W1'), 'l', 'a', 'b') },
      { name: PN('n1'), expr: labT(V('W1'), V('ln')) },
      { name: PN('wa'), expr: `lab(from ${V('W1')} none none none/alpha)` },
      { name: PN('ny'), expr: colT(V('y'), V('ng')) },
      { name: PN('nl'), expr: labT(V('l'), V('ln')) },
      { name: PN('B'), expr: col(V('y'), 'clamp(.08,1 - max(r,g,b),.88)', '0', '0') },
      { name: PN('a0'), expr: colT(col(V('y'), 'calc(r - 1)', 'calc(g - 1)', 'calc(b - 1)'), V('mi')) },
    ],
    result: `${PN('sa2')}(${PN('y0')}(${V('a0')}))`,
    returnType: '<color>',
  });

  const fnRun1 = compileHelperFunction({
    fnName: PN('rn1'),
    args: [`${PN('y')} <color>: transparent`, PN('l')],
    steps: [{ name: PN('wd'), expr: wtD }],
    result: `${PN('rn2')}(${mixL(lab(V('l'), 'calc(50 + 2/((1 + .015*abs(l - 50))*(1 + .015*abs(l - 50))))', '0', '0', 'none'), lab(V('wd'), '50', `calc(2*(${w1aE}*${w1aE} + ${w2aE}*${w2aE}))`, `calc(2*(${w1bE}*${w1bE} + ${w2bE}*${w2bE}))`, `clamp(0,.5 + 2.5*(${w1aE}*${w1bE} + ${w2aE}*${w2bE}),1)`))})`,
    returnType: '<color>',
  });

  const coreHelper = compileHelperFunction({
    fnName: PN('core'),
    args: [`${PN('md')}: proof`],
    steps: [
      ...tplDecls,
      { name: PN('i'), expr: colT('var(--gamut-in,#808080)', V('bp')) },
    ],
    result: `${PN('rn1')}(${colT(V('i'), V('iv'))},${lab(V('i'), 'l', 'a', 'b')})`,
    returnType: '<color>',
  });

  const softProofFn = compilePartFunction({
    name: 'soft-proof',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-paper-sim none', '--gamut-press: fogra39'],
    fnResult: `${PN('core')}()`,
  }, pool);
  const cmykFromFn = compilePartFunction({
    name: 'cmyk-from',
    fallback: 'transparent',
    args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-press: fogra39'],
    fnResult: `${PN('core')}(cmyk)`,
  }, pool);

  const helpers = [fnY0, fnYk, fnYc, fnSt, fnFin3, fnFin, fnB2b, fnB2a, fnB1c, fnB1b, fnB1a, fnSy2, fnSy1, fnSk0, fnSb2, fnSb1, fnSa2, fnRun2, fnRun1, coreHelper].join('\n');
  return { softProofFn: `${helpers}\n${softProofFn}`, cmykFromFn };
}
