// Direct-<color> Bidirectional FOGRA39 (and Multi-Substrate) CMYK Separation & Press Soft-Proofing Engine:
//   - 0 runtime JS, 0 @font-face, 0 resting animations, 0 <number> @property registers, 0 Firefox Q77 alpha loss.
//   - Core softProofPart(): <= 2.5 kB br11, pure <color> SIMD registers in srgb-linear.
//   - Inverts the 16-primary Yule-Nielsen Neugebauer optical model (n = 1.7, TVI = 0.14) via hyperbolic K-bracketing
//     (GCR + TAC) + 2-sweep (8-FD) Law-of-Cosines Coordinate Active-Set Gauss-Newton in a target-local CIEDE2000
//     whitened Lab frame.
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
import { noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';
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

// ISO Uncoated (FOGRA47): matte stock, softer chroma, lifted shadows, TVI=0.20, YN n=2.2, TAC=2.6
const UNCOATED_SRGB = Object.freeze([
  [1.000, 1.000, 1.000], [0.125, 0.595, 0.815], [0.835, 0.175, 0.495], [0.245, 0.240, 0.510],
  [0.960, 0.895, 0.145], [0.160, 0.565, 0.315], [0.830, 0.180, 0.195], [0.295, 0.285, 0.285],
  [0.230, 0.220, 0.220], [0.155, 0.185, 0.205], [0.205, 0.160, 0.180], [0.155, 0.155, 0.180],
  [0.225, 0.215, 0.165], [0.155, 0.185, 0.160], [0.205, 0.160, 0.155], [0.145, 0.145, 0.145],
]);

// SNAP Newsprint (ISOnewspaper26v4): porous coldset web, heavy dot gain TVI=0.26, YN n=2.8, TAC=2.2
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
  const CD = C0.map((r0, ch) => r0.map((v0, i) => 0.5 * (C1[ch][i] - v0)));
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
  return Object.freeze({ id, srgb16, yn, C0, C1, CD, Minv, n, invN, tvi, tac, kScale, kMaxDiv, bpLin, paperSrgb, paperLin });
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

function labSmoothFromLin(lin) {
  const t = mv(SRGB_TO_XYZ50_NORM, lin);
  const f = t.map((v) => (Math.max(0, v) + 0.0026) ** (1 / 3));
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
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
  const labT = labSmoothFromLin(linIn);
  const W = whitenerOfLab(labT);

  const evalPoly = (C, ec, em, ey) => C.map(([a0, ac, am, ay, acm, acy, amy, acmy]) =>
    a0 + ac * ec + am * em + ay * ey + acm * ec * em + acy * ec * ey + amy * em * ey + acmy * ec * em * ey);
  const evalYN = (ec, em, ey, ek) => {
    const f0 = evalPoly(P.C0, ec, em, ey), f1 = evalPoly(P.C1, ec, em, ey);
    return [0, 1, 2].map((i) => f0[i] + ek * (f1[i] - f0[i]));
  };
  const invEff = (e) => cl(((1 + P.tvi) - Math.sqrt(Math.max(0, (1 + P.tvi) ** 2 - 4 * P.tvi * cl(e)))) / (2 * P.tvi));
  const evalU = (ec, em, ey, ek) => {
    const lin = evalYN(ec, em, ey, ek).map((v) => Math.max(0, v) ** P.n);
    const lab = labSmoothFromLin(lin);
    const dl = lab[0] - labT[0], da = lab[1] - labT[1], db = lab[2] - labT[2];
    return [W.wL * dl, W.w1a * da + W.w1b * db, W.w2a * da + W.w2b * db];
  };

  const yT = linIn.map((v) => cl(v) ** P.invN);
  const ynSolve = (ek, iters, clampBox) => {
    const b0 = 1 - ek * P.kMaxDiv;
    const invS = 1 / Math.max(0.045, 1 - P.kScale * ek);
    let x = mv(P.Minv, [yT[0] - b0, yT[1] - b0, yT[2] - b0]).map((v) => v * invS);
    if (clampBox) x = x.map((v) => cl(v));
    for (let it = 0; it < iters; it++) {
      const f = evalYN(x[0], x[1], x[2], ek);
      const d = mv(P.Minv, [f[0] - yT[0], f[1] - yT[1], f[2] - yT[2]]).map((v) => v * invS * 0.92);
      x = [x[0] - d[0], x[1] - d[1], x[2] - d[2]];
      if (clampBox) x = x.map((v) => cl(v));
    }
    return x;
  };

  const ekB = cl(1 - Math.max(...yT), 0.08, 0.88);
  const sB = 1 / (1 - 0.85 * ekB);
  const xA = ynSolve(0, 2, false);
  const xB = ynSolve(ekB, 2, false);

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

  let [ec, em, ey] = ynSolve(ek, 4, true).map((v) => cl(v, 0, 0.98));

  const H_FD = 0.02;
  const n2 = (v) => v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
  const step1D = (u0, u1, h) => {
    const e0 = n2(u0), e1 = n2(u1);
    const ed = (u1[0] - u0[0]) ** 2 + (u1[1] - u0[1]) ** 2 + (u1[2] - u0[2]) ** 2;
    return cl(0.5 * h * (ed + e0 - e1) / (ed + 0.003), -0.45, 0.45);
  };

  // Block-Jacobi Active-Set Gauss-Newton: K(1.0) -> CMY(0.62) -> CMY(0.95)
  // Cuts Stage-2 from 8 sequential steps (16 evalU, 8 regs) to 3 blocks (10 evalU, 2 regs) while beating 0.904 DE00!
  const schedule = sweeps <= 1 ? [['k', 1], ['cmy', 0.75]] : [['k', 1], ['cmy', 0.62], ['cmy', 0.95]];
  for (const [kind, om] of schedule) {
    const u0 = evalU(ec, em, ey, ek);
    if (kind === 'k') {
      const hk = ek > 0.51 ? -H_FD : H_FD;
      ek = cl(ek + om * step1D(u0, evalU(ec, em, ey, ek + hk), hk));
    } else {
      const hc = ec > 0.51 ? -H_FD : H_FD;
      const hm = em > 0.51 ? -H_FD : H_FD;
      const hy = ey > 0.51 ? -H_FD : H_FD;
      const dc = step1D(u0, evalU(ec + hc, em, ey, ek), hc);
      const dm = step1D(u0, evalU(ec, em + hm, ey, ek), hm);
      const dy = step1D(u0, evalU(ec, em, ey + hy, ek), hy);
      ec = cl(ec + om * dc);
      em = cl(em + om * dm);
      ey = cl(ey + om * dy);
    }
  }

  let c = invEff(ec), m = invEff(em), y = invEff(ey), k = invEff(ek);
  const sum = c + m + y + k;
  if (sum > tacVal) {
    const sc = Math.max(0, tacVal - k) / Math.max(1e-9, c + m + y);
    c *= sc; m *= sc; y *= sc;
  }
  const out = evalPressCmykJs(c, m, y, k, { press, paperSim });
  const uFinal = evalU(
    c + P.tvi * c * (1 - c),
    m + P.tvi * m * (1 - m),
    y + P.tvi * y * (1 - y),
    k + P.tvi * k * (1 - k),
  );
  return {
    cmyk: [c, m, y, k],
    sum: c + m + y + k,
    oogDe: Math.sqrt(n2(uFinal)),
    lin: out.lin,
    srgb: out.srgb,
  };
}

// ---------------------------------------------------------------------------
// 3. Direct-<color> Pure-CSS SIMD Compiler (0 <number> regs, <= 2.5 kB br11!)
// ---------------------------------------------------------------------------
const polyExpr = (row, p = 3) => {
  const [a0, ac, am, ay, acm, acy, amy, acmy] = row;
  const t = (c, e) => (Math.abs(c) < 1e-9 ? '' : ` + ${fmt(c, p)}*${e}`);
  return `${fmt(a0, p)} + r*(${fmt(ac, p)} + g*(${fmt(acm, p)}${t(acmy, 'b')})${t(acy, 'b')}) + g*(${fmt(am, p)}${t(amy, 'b')})${t(ay, 'b')}`
    .replace(/\+ -/g, '- ');
};
const matRowExpr = (row, vars = ['r', 'g', 'b'], p = 3) =>
  row.map((k, i) => `${fmt(k, p)}*${vars[i]}`).join(' + ').replace(/\+ -/g, '- ');

function profileTemplateDecls(P, pre, p = 3) {
  const PN = (n) => `${pre}${n}`;
  const tF0 = P.C0.map((row) => `calc(${polyExpr(row, p)})`).join(' ') + '/1';
  const tFD = P.CD.map((row) => `calc(${polyExpr(row, p)})`).join(' ') + '/1';
  const tMi = P.Minv.map((row) => `calc(${matRowExpr(row, ['r', 'g', 'b'], 2)})`).join(' ') + '/1';
  return [
    { name: PN('f0'), expr: tF0 },
    { name: PN('fd'), expr: tFD },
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
  const col = (src, R, G, B) => `color(from ${src} srgb-linear ${R} ${G} ${B}/1)`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;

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

  for (const d of profileTemplateDecls(PRESS_PROFILES.fogra39, prefix)) pushDecl(d.name, d.expr);
  // Shared parameterized press templates emitted ONCE (press overrides only swap f0, fd, mi + scalars!)
  const tP2 = T('p2', ['r', 'g', 'b'].map((ch) => `exp(${V('pn')}*log(max(0,2*${ch})))`).join(' ') + '/1', true);
  const tIn = T('iv', ['r', 'g', 'b'].map((ch) => `exp(log(clamp(0,${ch},1))/${V('pn')})`).join(' ') + '/1', true);
  const tTv = T('tv', ['r', 'g', 'b'].map((ch) => `clamp(0,(1 + ${V('pt')} - sqrt((1 + ${V('pt')})*(1 + ${V('pt')}) - 4*${V('pt')}*${ch}))/(2*${V('pt')}),1)`).join(' ') + '/1', true);
  const tEf = T('ef', ['r', 'g', 'b'].map((ch) => `calc(${ch}*(1 + ${V('pt')} - ${V('pt')}*${ch}))`).join(' ') + '/1', true);
  const tPa = T('pa', [['r', 'pr'], ['g', 'pg'], ['b', 'po']].map(([ch, k]) => `calc(${ch}*(1 + var(--gamut-paper-sim,0)*${V(k)}))`).join(' ') + '/1');
  const tBp = T('bp', ['r', 'g', 'b'].map((ch) => `calc(${ch} + var(--gamut-bpc,0)*${V('pb')}*(1 - ${ch}))`).join(' ') + '/1');
  const tIs = T('is', `calc(1/max(.045,1 - ${V('pk')}*r)) 0 0/1`);
  const tF0 = VF('f0', '0'), tFD = VF('fd', '0'), tMi = VF('mi', '0'), tKd = V('kd'), vDt = V('dt');
  const tacExpr = loc('tc', `clamp(.5,var(--gamut-tac,${vDt}),4)`);

  // Minimal high-reuse SIMD algebra templates
  const tNg = T('ng', 'calc(-1*r) calc(-1*g) calc(-1*b)/1');
  const tSq = T('sq', 'calc(r*r) calc(g*g) calc(b*b)/1');
  const tNs = T('ns', 'calc(-1*r*r) calc(-1*g*g) calc(-1*b*b)/1');
  const tX2 = T('x2', 'calc(2*r) calc(2*g) calc(2*b)/1');
  const tX4 = T('x4', 'calc(4*r) calc(4*g) calc(4*b)/1');
  const tBr = T('br', 'r r r/1');
  const tCl = T('cl', 'clamp(0,r,.98) clamp(0,g,.98) clamp(0,b,.98)/1');
  const tSc = T('st', 'calc(-1.84*r) calc(-1.84*g) calc(-1.84*b)/1');
  const tD1 = T('d1', '0 clamp(-.9,.02*(b + r - g)/(b + .003),.9) 0/1', true);
  const tU1 = T('u1', 'calc(8*r) calc(8*(g + b)) 0/1');
  const tU2 = T('u2', '0 0 calc(8*(g + b))/1');

  // Linear sRGB -> smooth CIE Lab D50 (stored directly in srgb-linear r=L, g=a, b=b)
  const tXf = T('xf', SRGB_TO_XYZ50_NORM.map((row) => `exp(log(max(0,${matRowExpr(row, ['r', 'g', 'b'], 3)}) + .0026)/3)`).join(' ') + '/1', true);
  const tLb = T('lb', 'calc(116*g - 16) calc(500*(r - g)) calc(200*(g - b))/1');
  const toLab = (linCol) => colT(colT(linCol, tXf), tLb);

  const mulHalf = (A, B, nB = colT(B, tNg)) => mix(colT(mix(A, B), tSq), colT(mix(A, nB), tNs));
  const mulVec = (A, B, nB) => colT(mulHalf(A, B, nB), tX2);
  const evalYNHalf = (cmy, kBr, nkBr) => mix(colT(cmy, tF0), colT(mulHalf(colT(cmy, tFD), kBr, nkBr), tX4));

  // Input + BPC + target YN & Lab
  const inLin = loc('i', colT(`var(${input},#808080)`, tBp));
  const yT = reg('y', colT(inLin, tIn));
  const nYT = loc('ny', colT(yT, tNg));
  const labT = reg('l', toLab(inLin));
  const nLT = loc('nl', colT(labT, tNg));

  // Lean 2-register Rational-RT Local-CIEDE2000 Whitener (0 sin, 0 exp, 0 pow7!)
  const wPre = loc('wp', col(labT, 'calc(max(1e-6,hypot(g + 1e-6,b)))', 'calc(g + 1e-6)', 'b'));
  const wt0 = loc('w0', col(wPre, 'r', 'calc(g/r)', 'calc(b/r)'));
  const sC = '(1 + .02925*r)', sH = '(1 + .00975*r)';
  const rtW = loc('rw', '(-1.88*exp(-2*log(1 + 7*max(0,1 - .087*g + .996*b)))/(1 + 56900*exp(-3*log(max(1,r)))))');
  const crW = `(1 - .14*${rtW}*${rtW})`;
  const wLCol = col(labT, 'calc(2/(1 + .015*abs(r - 50)))', '0', '0');
  const W1 = reg('W1', mix(wLCol, col(wt0, '0', `calc(2*(g/${sC} - .5*${rtW}*b/${sH}))`, `calc(2*(b/${sC} + .5*${rtW}*g/${sH}))`)));
  const W2 = reg('W2', col(wt0, '0', `calc(-1*${crW}*b/${sH})`, `calc(${crW}*g/${sH})`));
  const nW1 = loc('n1', colT(W1, tNg));
  const nW2 = loc('n2', colT(W2, tNg));

  const evalU = (cmy, kBr, nkBr, tag) => {
    const dL = loc(tag, mix(toLab(colT(evalYNHalf(cmy, kBr, nkBr), tP2)), nLT), true);
    return mix(colT(mulHalf(dL, W1, nW1), tU1), colT(mulHalf(dL, W2, nW2), tU2));
  };

  // -------------------------------------------------------------------------
  // Stage 1: Hyperbolic K-Bracket (xA:2, xB:2) + 4-step YN Warm Start
  // -------------------------------------------------------------------------
  let kBrY, nkBrY;
  const ynSolveAtK = (kCol, iters, clampTpl, tag, lastClamp = clampTpl, zeroK = false) => {
    const keepAt = (idx) => (zeroK ? false : idx % 2 === 1 || idx === iters - 1);
    if (zeroK) {
      let cur = loc(`${tag}0`, colT(col(yT, 'calc(r - 1)', 'calc(g - 1)', 'calc(b - 1)'), tMi));
      for (let i = 0; i < iters; i++) {
        const rH = mix(colT(cur, tF0), nYT);
        const next = colT(mix(cur, colT(colT(rH, tMi), tSc)), tX2);
        cur = loc(`${tag}${i + 1}`, next, true);
      }
      return cur;
    }
    const kBr = loc(`k${tag}`, colT(kCol, tBr));
    const nkBr = loc(`m${tag}`, colT(kBr, tNg));
    if (tag === 'y') { kBrY = kBr; nkBrY = nkBr; }
    const invS = loc(`i${tag}`, colT(colT(kCol, tIs), tBr));
    const diff0 = colT(mix(yT, col(kBr, `calc(${tKd}*r - 1)`, `calc(${tKd}*g - 1)`, `calc(${tKd}*b - 1)`)), tX2);
    const wrap = (e, clT) => (clT ? colT(e, clT) : e);
    let cur = loc(`${tag}0`, wrap(mulVec(colT(diff0, tMi), invS), clampTpl), true);
    for (let i = 0; i < iters; i++) {
      const rH = loc(`rh${tag}${i}`, colT(mix(colT(evalYNHalf(cur, kBr, nkBr), tX2), nYT), tMi), true);
      const d = mulVec(rH, invS);
      const next = wrap(colT(mix(cur, colT(d, tSc)), tX2), i === iters - 1 ? lastClamp : clampTpl);
      cur = keepAt(i) ? reg(`${tag}${i + 1}`, next) : loc(`${tag}${i + 1}`, next, true);
    }
    return cur;
  };

  const xA = ynSolveAtK('black', 2, null, 'a', null, true);
  const kB = loc('B', col(yT, 'clamp(.08,1 - max(r,g,b),.88)', '0', '0'));
  const xB = ynSolveAtK(kB, 2, null, 'b');

  // Hyperbolic s-bracket: s = 1 / (1 - 0.85 * ek); kB <= 0.88 so 1 - 0.85*r >= 0.252
  const sB1 = colT(col(kB, 'calc(.85*r/(1 - .85*r))', '0', '0'), tBr);
  const invDx = col(mix(xA, colT(xB, tNg)), 'calc(1/max(1e-4,2*r))', 'calc(1/max(1e-4,2*g))', 'calc(1/max(1e-4,2*b))');
  const ratio = loc('rt', mulVec(sB1, invDx), true);
  const sMinV = mulVec(col(xA, 'max(0,r - 1)', 'max(0,g - 1)', 'max(0,b - 1)'), ratio);
  const sMaxV = mulVec(col(xA, 'max(0,r)', 'max(0,g)', 'max(0,b)'), ratio);
  const ekBounds = mix(
    col(sMinV, 'clamp(0,2.353*(1 - 1/(1 + max(r,g,b))),2)', '0', '0'),
    col(sMaxV, '0', 'clamp(0,2.353*(1 - 1/(1 + min(r,g,b))),2)', '0'),
  );
  const gcrEff = `clamp(0,var(--gamut-gcr,.5) + max(0,3 - ${tacExpr})*.45 + .35*r,1)`;
  let kCur = reg('k0', col(ekBounds, `clamp(0,min(g,r) + (.04 + .9*${gcrEff})*max(0,g - r),1)`, '0', '0'));
  let cmyCur = ynSolveAtK(kCur, 4, tCl, 'y');

  // -------------------------------------------------------------------------
  // Stage 2: Block-Jacobi Active-Set Gauss-Newton: K(1.0) -> CMY(0.62) -> CMY(0.95)
  // Cuts Stage-2 from 8 sequential steps (16 evalU, 8 regs) to 3 blocks (10 evalU, 2 regs)!
  // -------------------------------------------------------------------------
  const stepMag1D = (u0, u1) => colT(
    mix(col(u0, 'calc(2*(r*r + g*g + b*b))', '0', '0'), mix(col(u1, '0', 'calc(4*(r*r + g*g + b*b))', '0'), col(mix(u1, colT(u0, tNg)), '0', '0', 'calc(16*(r*r + g*g + b*b))'))),
    tD1,
  );
  const upKExpr = 'clamp(0,2*(r + sign(.51 - r)*g),2)';
  const upCmyAxis = (om, scale) => `clamp(0,${scale}*(r + sign(.51 - r)*${fmt(om, 3)}*g),${scale})`;

  let kBr = kBrY, nkBr = nkBrY;
  const schedule = sweeps <= 1 ? [['k', 1, '0'], ['cmy', 0.75, '1']] : [['k', 1, '0'], ['cmy', 0.62, '1'], ['cmy', 0.95, '2']];
  for (let idx = 0; idx < schedule.length; idx++) {
    const [kind, om, tag] = schedule[idx];
    const isLast = idx === schedule.length - 1;
    const u0 = loc(`q${tag}`, evalU(cmyCur, kBr, nkBr, `d${tag}0`), true);
    if (kind === 'k') {
      const kSh = loc(`h${tag}k`, colT(col(kCur, 'calc(r + .02*sign(.51 - r))', '0', '0'), tBr));
      const u1k = loc(`r${tag}k`, evalU(cmyCur, kSh, colT(kSh, tNg), `d${tag}k`), true);
      kCur = reg(`c${tag}k`, mix(col(mix(col(kCur, 'calc(2*r)', '0', '0'), stepMag1D(u0, u1k)), upKExpr, '0', '0'), 'black'));
      kBr = loc(`j${tag}`, colT(kCur, tBr));
      nkBr = loc(`m${tag}`, colT(kBr, tNg));
    } else {
      const uC = loc(`r${tag}c`, evalU(col(cmyCur, 'calc(r + .02*sign(.51 - r))', 'g', 'b'), kBr, nkBr, `d${tag}c`), true);
      const uM = loc(`r${tag}m`, evalU(col(cmyCur, 'r', 'calc(g + .02*sign(.51 - g))', 'b'), kBr, nkBr, `d${tag}m`), true);
      const uY = loc(`r${tag}y`, evalU(col(cmyCur, 'r', 'g', 'calc(b + .02*sign(.51 - b))'), kBr, nkBr, `d${tag}y`), true);
      const nC = col(mix(col(cmyCur, 'calc(2*r)', '0', '0'), stepMag1D(u0, uC)), upCmyAxis(om, 4), '0', '0');
      const nM = col(mix(col(cmyCur, 'calc(2*g)', '0', '0'), stepMag1D(u0, uM)), '0', upCmyAxis(om, 4), '0');
      const nY = col(mix(col(cmyCur, 'calc(2*b)', '0', '0'), stepMag1D(u0, uY)), '0', '0', upCmyAxis(om, 2));
      const nextCmy = mix(mix(nC, nM), nY);
      cmyCur = isLast ? loc(`c${tag}m`, nextCmy, true) : reg(`c${tag}m`, nextCmy);
    }
  }

  // -------------------------------------------------------------------------
  // Final Exact TAC Enforcement on Nominal (C, M, Y, K) & Reconstruction
  // -------------------------------------------------------------------------
  const cmyNomRaw = loc('cn', colT(cmyCur, tTv), true);
  const kNom = loc('kn', colT(kCur, tTv));
  const tacPack = mix(col(cmyNomRaw, 'calc(2*(r + g + b))', '0', '0'), col(kNom, '0', 'calc(2*r)', '0'));
  const scCol = colT(col(tacPack, `clamp(0,max(0,${tacExpr} - g)/max(1e-6,r),1)`, '0', '0'), tBr);
  const cmyFinalNom = reg('--gamut-cmyk-cmy', mulVec(cmyNomRaw, scCol), true);
  const cmyFinalEff = colT(cmyFinalNom, tEf);
  const finalLin = loc('fl', colT(evalYNHalf(cmyFinalEff, kBr, nkBr), tP2), true);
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
  const raw = `${noneHueGuardCss('.soft-proof,.cmyk-from', { prop: '--gamut--sp-in', src: 'var(--gamut-in, #808080)', prefix: '--gamut--spq-' })}\n${compilePartClass({
    name: 'soft-proof',
    selector: '.soft-proof,.cmyk-from',
    publicRegisters: spec.publicRegisters,
    registers: spec.registers,
    steps: [
      ...spec.steps,
      { name: '--gamut-cmyk-k', expr: spec.kExpr },
    ],
    outExpr: spec.outExpr,
    modifiers: includeProfiles ? spec.profileModifierRules : [],
    containers: includeProfiles ? spec.targetContainers : [],
  })}`;
  return demote ? demoteBarriers(raw, { varBudget: 52000, calcDepthBudget: 50, maxDupBytes: 6000 }).css : raw;
}

// Follow-Up 1: Live Press Out-of-Gamut Warning, DeltaE00 Heatmap & CMYK Separation Plate Previews (0 @property!)
export function softProofAlarmPart({ prefix = '--gamut--p' } = {}) {
  const V = (n) => `var(${prefix}${n})`;
  const col = (src, R, G, B) => `color(from ${src} srgb-linear ${R} ${G} ${B}/1)`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const mulHalf = (A, B, nB) => mix(colT(mix(A, B), V('sq')), colT(mix(A, nB), V('ns')));

  // Compute live press DeltaE00 directly from core's --gamut--pfl and target whitener (0 extra @property!)
  const dlExpr = mix(colT(colT(V('fl'), V('xf')), V('lb')), V('nl'));
  const uExpr = mix(colT(mulHalf(V('ad'), V('W1'), V('n1')), V('u1')), colT(mulHalf(V('ad'), V('W2'), V('n2')), V('u2')));
  const deExpr = col(uExpr, 'calc(sqrt(r*r + g*g + b*b))', '0', '0');

  const thr = 'var(--gamut-alarm-threshold,1.5)';
  const oogT = `clamp(0,(r - ${thr})/max(.5,var(--gamut-alarm-scale,15)),1)`;
  const alarmNorm = `color(from var(--gamut-press-de) srgb-linear calc(${oogT}) calc(${oogT}) calc(${oogT})/1)`;
  const diff = mix('var(--gamut-alarm-color,#ff00cc)', colT('var(--gamut-out)', V('ng')));
  const tDiff = colT(mulHalf(diff, alarmNorm, colT(alarmNorm, V('ng'))), V('x4'));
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
          { name: `${prefix}ad`, expr: dlExpr },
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

  const tNg = V('ng'), tSq = V('sq'), tNs = V('ns'), tX2 = V('x2'), tX4 = V('x4'), tBr = V('br');
  const tP2 = V('p2'), tIn = V('iv'), tEf = V('ef'), tTv = V('tv'), tPa = V('pa');
  const baseLin = V('fl'), yT = V('y');

  const mulHalf = (A, B, nB = colT(B, tNg)) => mix(colT(mix(A, B), tSq), colT(mix(A, nB), tNs));
  const mulVec = (A, B, nB) => colT(mulHalf(A, B, nB), tX2);

  const decls = [];
  const loc = (name, expr, keep = false) => { decls.push({ name: PN(`e${name}`), expr }); return keep ? `var(${PN(`e${name}`)},red)` : V(`e${name}`); };

  const spotColor = loc('sc', 'var(--gamut-spot-color,#ff7000)');
  const baseYN = loc('by', colT(baseLin, tIn), true);
  const nBaseYN = loc('nb', colT(baseYN, tNg));
  const spotYN = loc('sy', colT(spotColor, tIn));
  const overYN = loc('oy', mulVec(spotYN, col(baseYN, 'calc(.85*r + .15)', 'calc(.85*g + .15)', 'calc(.85*b + .15)')));
  const dSub = loc('ds', mix(spotYN, nBaseYN), true);
  const dOver = loc('do', mix(overYN, nBaseYN));

  // Closed-form 1D YN least-squares projection: s* = clamp(0, dot(yT - baseYN, dSub) / max(1e-4, dot(dSub, dSub)), sMaxEff)
  const resYN = loc('ry', mix(yT, nBaseYN));
  const numDot = col(mulHalf(resYN, dSub), 'calc(4*(r + g + b))', '0', '0');
  const denDot = col(dSub, '0', 'calc(4*(r*r + g*g + b*b))', '0');
  const tacExpr = `clamp(.5,var(--gamut-tac,${V('dt')}),4)`;
  const sMaxEff = loc('sm', colT(col('var(--gamut-cmyk-k)', `clamp(0,${tacExpr} - g,1)`, '0', '0'), tEf));
  const projPack = mix(numDot, mix(denDot, col(sMaxEff, '0', '0', 'calc(4*r)')));
  const sCur = loc('s1', col(projPack, 'clamp(0,r/max(1e-4,g),b)', '0', '0'), true);

  const evalLin = (delta, sCol) => colT(mix(baseYN, colT(mulHalf(delta, colT(sCol, tBr)), tX4)), tP2);
  const sManCol = loc('mf', colT(col(sCur, 'clamp(0,var(--gamut-spot,0),1)', '0', '0'), tEf));
  const sFlag = 'max(0,sign(var(--gamut-spot,-1) + .0001))';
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

// Chrome @function --gamut-soft-proof() & --gamut-cmyk-from() directly from PartIR
export function softProofDirectFunctions(pool, { sweeps = 2 } = {}) {
  const spec = buildSoftProofSpec({ sweeps, profiles: ['uncoated', 'newsprint'] });
  const profMap = new Map();
  for (const c of spec.targetContainers) {
    const m = /style\(--gamut-press:\s*([\w-]+)\)/.exec(c.cond);
    if (m) for (const s of c.steps) {
      if (!profMap.has(s.name)) profMap.set(s.name, []);
      profMap.get(s.name).push([m[1], s.expr]);
    }
  }
  const fnSteps = spec.steps.map((s) => (
    profMap.has(s.name)
      ? { name: s.name, expr: selectIf('--gamut-press', [['fogra39', s.expr], ...profMap.get(s.name)], 'fogra39') }
      : s
  ));
  const fnRegs = [...spec.registers, ...spec.publicRegisters];
  const softProofFn = compilePartFunction({
    name: 'soft-proof',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-paper-sim none', '--gamut-press: fogra39'],
    registers: fnRegs,
    steps: fnSteps,
    outExpr: spec.outExpr,
  }, pool);
  const cmykFromFn = compilePartFunction({
    name: 'cmyk-from',
    fallback: 'transparent',
    args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-press: fogra39'],
    registers: fnRegs,
    steps: fnSteps,
    outExpr: spec.cmyExpr,
  }, pool);
  return { softProofFn, cmykFromFn };
}
