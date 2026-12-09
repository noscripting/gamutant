// Pure JS FOGRA39 / Uncoated / Newsprint Yule-Nielsen CMYK & Soft-Proof Evaluator (zero CSS-linker / PostCSS deps).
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
  const om = 0.78;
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
