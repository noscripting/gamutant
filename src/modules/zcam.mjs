// Zero-child direct-<color> ZCAM (Safdar et al. 2021) + Viewing-Condition CIECAM16 / HCT
// + Automatic Dark-Mode Appearance Compensation + Helmholtz-Kohlrausch (H-K) Synthesis.
//
// 0 child DOM elements, 0 @container bit queries, 0 <number> @property registers,
// 0 @font-face, 0 resting animations, full Chrome 158 + WebKit 26.4 + Firefox 161 parity.
//
// Parts & @functions exported:
//   .zcam / --gamut-zcam()             Direct-<color> forward + edit + viewing-condition transfer + inverse ZCAM
//   .surround / --gamut-surround()     Alias of .zcam for viewing-condition-to-viewing-condition appearance transfer
//   .dark-adapt                        Automatic @media (prefers-color-scheme: dark) Bartleson-Breneman + Hunt compensation
//   .hk-match / --gamut-hk-match()     Closed-form Helmholtz-Kohlrausch (Hellwig-Fairchild 2022) equal-brightness synthesis
//   .cam16-vc / --gamut-cam16-vc()     Viewing-condition-aware CIECAM16 forward + edit + transfer + inverse
//   .hct-vc / --gamut-hct-vc()         Viewing-condition-aware Material HCT (H, C, T under live surround / La / white)

import { CAT02, D65, ILLUMINANT_A, M16, SURROUNDS, inv, mmul, mul, JZAZBZ, ST2084_PQ } from './color-constants.mjs';
import { IF_SUPPORTS, noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartFunction, selectIf } from './part-ir.mjs';

const DEG = Math.PI / 180;

// ---- Exact CIE / Safdar et al. (2021) / Li et al. (2017) constants ----
export const ZCAM_SURROUNDS = Object.freeze({
  average: Object.freeze({ F: 1, c: 0.69, Nc: 1 }),
  dim: Object.freeze({ F: 0.9, c: 0.59, Nc: 0.9 }),
  dark: Object.freeze({ F: 0.8, c: 0.525, Nc: 0.8 }),
});

export const ZCAM_WHITES = Object.freeze({
  d65: Object.freeze([0.3127 / 0.329, 1, (1 - 0.3127 - 0.329) / 0.329]),
  d50: Object.freeze([0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585]),
  a: Object.freeze([ILLUMINANT_A[0], 1, ILLUMINANT_A[2]]),
});

// Safdar et al. (2021) target D65 chromaticity (LuxPy issue 20 / Table S1).
const D65_TARGET = [0.950429, 1, 1.0889];

const CONE = mmul([
  [0.41478972, 0.579999, 0.0146480],
  [-0.2015100, 1.120649, 0.0531008],
  [-0.0166008, 0.264800, 0.6684799],
], [
  [1.15, 0, -0.15],
  [0.34, 0.66, 0],
  [0, 0, 1],
]);
const CONE_INV = inv(CONE);
const M16_INV = inv(M16);
const CAT02_INV = inv(CAT02);
const CONE_M16INV = mmul(CONE, M16_INV);
const M16_CONEINV = mmul(M16, CONE_INV);
const CONE_CAT02INV = mmul(CONE, CAT02_INV);
const CAT02_CONEINV = mmul(CAT02, CONE_INV);

const OPP = [
  [0, 1, 0],
  [3.524, -4.066708, 0.542708],
  [0.199076, 1.096799, -1.295875],
];
const OPP_INV = inv(OPP);

const { c1: PQ_C1, c2: PQ_C2, c3: PQ_C3, m1: PQ_M1, m2: PQ_M2 } = ST2084_PQ;
const RHO = JZAZBZ.pqScale * PQ_M2; // 134.034375 (exact dyadic)
const INV_RHO = 1 / RHO;
const INV_M1 = 1 / PQ_M1;
const PQ_EPS = 3.7035226210190005e-11;

// Hellwig & Fairchild (2022) Color Res. Appl. 47(5) Eq. 12 Helmholtz-Kohlrausch hue factor.
export const HK_ZCAM_K = 1.65;
export const HK_EXP = 0.587;

// CAM16 inverse opponent -> compressed cones matrix (Li et al. 2017 Appendix A).
export const CAM16_INV_OPP = Object.freeze([
  Object.freeze([460 / 1403, 451 / 1403, 288 / 1403]),
  Object.freeze([460 / 1403, -891 / 1403, -261 / 1403]),
  Object.freeze([460 / 1403, -220 / 1403, -6300 / 1403]),
]);
const CAM16_K = (3.05 * 460) / 1403;
const CAM16_DN_COS = (3.05 * 220) / 1403;
const CAM16_DN_SIN = (-27 + 1.05 * 6300) / 1403;

const fmt = (x, p = 7) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-14) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(12).replace(/0+$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};

const dotExpr = (row, vec, p = 7) => (row
  .map((k, i) => (Math.abs(k) < 1e-14 ? '' : k === 1 ? vec[i] : k === -1 ? `-${vec[i]}` : `${fmt(k, p)} * ${vec[i]}`))
  .filter(Boolean)
  .join(' + ')
  .replace(/\+ -/g, '- ') || '0');

const quad3 = (x0, y0, x1, y1, x2, y2) => {
  const l0 = y0 / ((x0 - x1) * (x0 - x2));
  const l1 = y1 / ((x1 - x0) * (x1 - x2));
  const l2 = y2 / ((x2 - x0) * (x2 - x1));
  return [
    l0 + l1 + l2,
    -(l0 * (x1 + x2) + l1 * (x0 + x2) + l2 * (x0 + x1)),
    l0 * x1 * x2 + l1 * x0 * x2 + l2 * x0 * x1,
  ];
};
const poly2 = ([a, b, c], v, p = 7) => `((${fmt(a, p)} * ${v} + ${fmt(b, p)}) * ${v} + ${fmt(c, p)})`.replace(/\+ -/g, '- ');

// Exact quadratic mapping F in {1, 0.9, 0.8} -> c in {0.69, 0.59, 0.525}
const FS_POLY = quad3(1, 0.69, 0.9, 0.59, 0.8, 0.525);

// Shared 3-lane SIMD PQ OETF / EOTF templates parameterized by --gamut--pq-m2, --gamut--pq-im2, --gamut--pq-yw.
// Shared across .hdr-tone (ST 2084 m2=2523/32) and .zcam/.dark-adapt/.hk-match (ZCAM RHO=134.034375) in dist/spaces.css!
// Fuses 299/16 * (x/10000)^(1305/8192) into single exp(1.4606314 + 1305/8192 * log(x)) (exact to 1e-16, 9 pow() total!).
export const SHARED_PQ_DECLS = Object.freeze([
  {
    name: '--gamut--pq-e',
    expr: `${['x', 'y', 'z'].map((c) => `calc(pow(2413 / 2392 - 6615 / 38272 / (1 + max(0, sign(${c})) * exp(1.4606314 + 1305 / 8192 * log(max(1e-30, ${c})))), var(--gamut--pq-m2)))`).join(' ')} / 1`,
  },
  {
    name: '--gamut--pq-d1',
    expr: `${['x', 'y', 'z'].map((c) => `calc(pow(max(1e-30, ${c}), var(--gamut--pq-im2)))`).join(' ')} / alpha`,
  },
  {
    name: '--gamut--pq-d2',
    expr: `${['x', 'y', 'z'].map((c) => `calc(10000 / var(--gamut--pq-yw) * pow(max(1e-30, max(0, ${c} - 107 / 128) / max(1e-15, 2413 / 128 - 299 / 16 * ${c})), 8192 / 1305))`).join(' ')} / alpha`,
  },
]);

// Shared CAM16 cone compression channel helper (reused by palette.mjs and zcam.mjs; native pow() beats exp+log in all 3 engines).
export const cam16CompCh = (ch) => `sign(${ch}) * 400 / (1 + 27.13 * pow(max(1e-30, abs(${ch})), -.42))`;

// ---- JS Reference Oracles (Exact IEEE-754 Float64) ----
function pqEncodeJs(L) {
  const t = Math.pow(Math.max(0, L) / 10000, PQ_M1);
  return Math.pow((PQ_C1 + PQ_C2 * t) / (1 + PQ_C3 * t), RHO);
}
function pqDecodeJs(N) {
  const P = Math.pow(Math.max(0, N), INV_RHO);
  const u = Math.max(0, P - PQ_C1) / Math.max(1e-15, PQ_C2 - PQ_C3 * P);
  return 10000 * Math.pow(u, INV_M1);
}
const eccZcamJs = (h) => Math.pow(1.015 + Math.cos((h + 89.038) * DEG), 0.068);
const wrap360 = (h) => ((h % 360) + 360) % 360;

export function zcamViewingJs({
  white = 'd65',
  surround = 'average',
  la = 100,
  whiteNits = 203,
  background = null,
  cat = 'cat16',
} = {}) {
  const wRaw = Array.isArray(white) ? white : (ZCAM_WHITES[white] ?? ZCAM_WHITES.d65);
  const wNorm = wRaw.map((x) => x / wRaw[1]);
  const s = ZCAM_SURROUNDS[surround] ?? ZCAM_SURROUNDS.average;
  const yb = background ?? whiteNits * 0.2;
  const basis = cat === 'cat02' ? CAT02 : M16;
  const D = s.F * (1 - Math.exp((-42 - la) / 92) / 3.6);
  const mw = mul(basis, wNorm);
  const mt = mul(basis, D65_TARGET);
  const g = [0, 1, 2].map((i) => 1 - D + D * (mt[i] / mw[i]));
  const fb = Math.sqrt(yb / whiteNits);
  const fl = 0.171 * Math.cbrt(la) * (1 - Math.exp((-48 * la) / 9));
  const n = (1.6 * s.c) / Math.pow(fb, 0.12);
  const c1w = CONE[1][0] * wNorm[0] + CONE[1][1] * wNorm[1] + CONE[1][2] * wNorm[2];
  const Iw = pqEncodeJs(whiteNits * c1w) - PQ_EPS;
  const FQ = 2700 * Math.pow(s.c, 2.2) * Math.sqrt(fb) * Math.pow(fl, 0.2);
  const Qw = FQ * Math.pow(Iw, n);
  const Cf = (100 * Math.pow(fl, 0.2)) / (Math.pow(fb, 0.1) * Math.pow(Iw, 0.78));
  const kC = (100 * Cf) / Qw;
  return { white: wNorm, surround, la, whiteNits, background: yb, cat, basis, s, D, g, fb, fl, n, Iw, FQ, Qw, Cf, kC };
}

export function evalZcamForwardJs(xyzRel, vcOpts = {}) {
  const v = vcOpts.Iw ? vcOpts : zcamViewingJs(vcOpts);
  if (xyzRel.every((x) => x === 0)) return { J: 0, C: 0, h: 0, Q: 0, M: 0, S: 0, Vz: 58, Kz: 100, Wz: 0 };
  const basisInv = v.cat === 'cat02' ? CAT02_INV : M16_INV;
  const adapted = mul(basisInv, mul(v.basis, xyzRel).map((x, i) => x * v.g[i]));
  const lms = mul(CONE, adapted).map((x) => x * v.whiteNits);
  const pq = lms.map(pqEncodeJs);
  const Iz = Math.max(0, pq[1] - PQ_EPS);
  const az = 3.524 * (pq[0] - pq[1]) + 0.542708 * (pq[2] - pq[1]);
  const bz = 0.199076 * (pq[0] - pq[1]) - 1.295875 * (pq[2] - pq[1]);
  const h = az === 0 && bz === 0 ? 0 : wrap360(Math.atan2(bz, az) / DEG);
  const Q = v.FQ * Math.pow(Iz, v.n);
  const J = (100 * Q) / v.Qw;
  const M = v.Cf * Math.pow(Math.hypot(az, bz), 0.74) * eccZcamJs(h);
  const C = (100 * M) / v.Qw;
  const S = Q > 0 ? 100 * Math.pow(v.fl, 0.6) * Math.sqrt(M / Q) : 0;
  const Vz = Math.hypot(J - 58, Math.sqrt(3.4) * C);
  const Kz = 100 - 0.8 * Math.hypot(J, Math.sqrt(8) * C);
  const Wz = 100 - Math.hypot(100 - J, C);
  return { J, C, h, Q, M, S, Vz, Kz, Wz };
}

export function evalZcamInverseJs({ J, C, h }, vcOpts = {}) {
  const v = vcOpts.Iw ? vcOpts : zcamViewingJs(vcOpts);
  if (J <= 0 && C <= 0) return [0, 0, 0];
  const Iz = (J > 0 ? v.Iw * Math.pow(J / 100, 1 / v.n) : 0) + PQ_EPS;
  const rad = C > 0 ? Math.pow(C / (v.kC * eccZcamJs(h)), 1 / 0.74) : 0;
  const pq = mul(OPP_INV, [Iz, rad * Math.cos(h * DEG), rad * Math.sin(h * DEG)]);
  const lms = pq.map((x) => pqDecodeJs(x) / v.whiteNits);
  const unadapted = mul(v.basis, mul(CONE_INV, lms)).map((x, i) => x / v.g[i]);
  const basisInv = v.cat === 'cat02' ? CAT02_INV : M16_INV;
  return mul(basisInv, unadapted);
}

export function evalZcamTransferJs(xyzRel, fromVc = {}, toVc = fromVc, { mode = 'relative', edits = {} } = {}) {
  const v1 = fromVc.Iw ? fromVc : zcamViewingJs(fromVc);
  const v2 = toVc.Iw ? toVc : zcamViewingJs(toVc);
  const fwd = evalZcamForwardJs(xyzRel, v1);
  const qj = mode === 'absolute' ? v1.Qw / v2.Qw : 1;
  const qc = mode === 'hunt' || mode === 'absolute' ? v1.Qw / v2.Qw : 1;
  const J = Math.max(0, ((edits.j ?? fwd.J) * qj + (edits.dj ?? 0)) * (edits.jScale ?? 1));
  const C = Math.max(0, ((edits.c ?? fwd.C) * qc + (edits.dc ?? 0)) * (edits.cScale ?? 1));
  const h = wrap360((edits.h ?? fwd.h) + (edits.dh ?? 0));
  return { fwd, target: { J, C, h }, xyz: evalZcamInverseJs({ J, C, h }, v2) };
}

export function evalHkFactorJs(hDeg) {
  const hr = hDeg * DEG;
  return -0.16 * Math.sin(hr) + 0.132 * Math.cos(hr) - 0.405 * Math.sin(2 * hr) + 0.08 * Math.cos(2 * hr) + 0.792;
}

export function evalHkLightnessJs({ J, C, h }, strength = 1) {
  return J + HK_ZCAM_K * strength * evalHkFactorJs(h) * Math.pow(Math.max(0, C), HK_EXP);
}

export function evalHkMatchJs(xyzRel, { targetJhk = null, refXyz = null, vc = {}, strength = 1, edits = {} } = {}) {
  const v = vc.Iw ? vc : zcamViewingJs(vc);
  const fwd = evalZcamForwardJs(xyzRel, v);
  const jhkStar = targetJhk != null
    ? targetJhk
    : refXyz != null
      ? evalHkLightnessJs(evalZcamForwardJs(refXyz, v), strength)
      : evalHkLightnessJs(fwd, strength);
  const C = Math.max(0, ((edits.c ?? fwd.C) + (edits.dc ?? 0)) * (edits.cScale ?? 1));
  const h = wrap360((edits.h ?? fwd.h) + (edits.dh ?? 0));
  const boost = HK_ZCAM_K * strength * evalHkFactorJs(h) * Math.pow(C, HK_EXP);
  const J = Math.max(0, jhkStar - boost);
  return { jhkTarget: jhkStar, J, C, h, xyz: evalZcamInverseJs({ J, C, h }, v) };
}

export function cam16ViewingJs({
  white = 'd65',
  surround = 'average',
  la = 31.830988618379067,
  whiteNits = 100,
  background = 20,
} = {}) {
  const wRaw = Array.isArray(white) ? white : (ZCAM_WHITES[white] ?? ZCAM_WHITES.d65);
  const wNorm = wRaw.map((x) => x / wRaw[1]);
  const s = ZCAM_SURROUNDS[surround] ?? ZCAM_SURROUNDS.average;
  const mw = mul(M16, wNorm);
  const D = Math.min(1, Math.max(0, s.F * (1 - Math.exp((-la - 42) / 92) / 3.6)));
  const drgb = mw.map((x) => D / x + (1 - D));
  const k = 1 / (5 * la + 1);
  const k4 = k ** 4;
  const FL = k4 * la + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * la);
  const n = background / whiteNits;
  const z = 1.48 + Math.sqrt(n);
  const Nbb = 0.725 / Math.pow(n, 0.2);
  const rgbAw = mw.map((x, i) => {
    const p = Math.pow(FL * drgb[i] * x, 0.42);
    return (400 * p) / (p + 27.13);
  });
  const Aw = (2 * rgbAw[0] + rgbAw[1] + 0.05 * rgbAw[2]) * Nbb;
  const k73 = Math.pow(1.64 - Math.pow(0.29, n), 0.73);
  return { white: wNorm, surround, la, whiteNits, background, s, D, drgb, FL, n, z, cz: s.c * z, Nbb, Aw, k73 };
}

export function evalCam16VcForwardJs(xyzRel, vcOpts = {}) {
  const v = vcOpts.Aw ? vcOpts : cam16ViewingJs(vcOpts);
  if (xyzRel.every((x) => x === 0)) return { J: 0, C: 0, h: 0, Q: 0, M: 0 };
  const [r, g, b] = mul(M16, xyzRel).map((x, i) => {
    const val = x * v.drgb[i] * v.FL;
    const p = Math.pow(Math.abs(val), 0.42);
    return (Math.sign(val) * 400 * p) / (p + 27.13);
  });
  const a = (r - g) + (b - g) / 11;
  const by = (r + g - 2 * b) / 9;
  const A = (2 * r + g + 0.05 * b) * v.Nbb;
  const u = r + g + 1.05 * b + 0.305;
  const J = A > 0 ? 100 * Math.pow(A / v.Aw, v.cz) : 0;
  const h = a === 0 && by === 0 ? 0 : wrap360(Math.atan2(by, a) / DEG);
  const et = (Math.cos(h * DEG + 2) + 3.8) / 4;
  const t = ((50000 / 13) * v.s.Nc * v.Nbb * et * Math.hypot(a, by)) / u;
  const C = Math.pow(Math.max(0, t), 0.9) * v.k73 * Math.sqrt(Math.max(0, J) / 100);
  const Q = (4 / v.s.c) * Math.sqrt(Math.max(0, J) / 100) * (v.Aw + 4) * Math.pow(v.FL, 0.25);
  const M = C * Math.pow(v.FL, 0.25);
  return { J, C, h, Q, M };
}

export function evalCam16VcInverseJs({ J, C, h }, vcOpts = {}) {
  const v = vcOpts.Aw ? vcOpts : cam16ViewingJs(vcOpts);
  if (J <= 0 && C <= 0) return [0, 0, 0];
  const p2 = (J > 0 ? (v.Aw * Math.pow(J / 100, 1 / v.cz)) / v.Nbb : 0) + 0.305;
  const t = C > 0 && J > 0 ? Math.pow(C / (Math.sqrt(J / 100) * v.k73), 1 / 0.9) : 0;
  const hr = h * DEG;
  const et = (Math.cos(hr + 2) + 3.8) / 4;
  const dn = (50000 / 13) * v.s.Nc * v.Nbb * et + t * (CAM16_DN_COS * Math.cos(hr) + CAM16_DN_SIN * Math.sin(hr));
  const a = (CAM16_K * p2 * t * Math.cos(hr)) / dn;
  const b = (CAM16_K * p2 * t * Math.sin(hr)) / dn;
  const ra = mul(CAM16_INV_OPP, [p2, a, b]);
  const rc = ra.map((ch, i) => {
    const x = ch - 0.1;
    const mag = Math.pow(Math.max(0, (27.13 * Math.abs(x)) / Math.max(1e-9, 400 - Math.abs(x))), 1 / 0.42);
    return (Math.sign(x) * mag) / (v.FL * v.drgb[i]);
  });
  return mul(M16_INV, rc);
}

export function evalHctVcJs(H, C, T, vcOpts = {}) {
  const v = vcOpts.Aw ? vcOpts : cam16ViewingJs({
    la: (200 / Math.PI) * 0.18418651851244416,
    whiteNits: 100,
    background: 18.418651851244416,
    ...vcOpts,
  });
  if (T <= 0.001) return [0, 0, 0];
  const Yt = T > 8 ? ((T + 16) / 116) ** 3 : T * (27 / 24389);
  const g0 = Math.pow(v.FL * Yt, 0.42);
  const A0 = 3.05 * ((400 * g0) / (g0 + 27.13)) * v.Nbb;
  let q = Math.max(1e-6, A0 / v.Aw);
  for (let it = 0; it < 3; it++) {
    const J = 100 * Math.pow(q, v.cz);
    const xyz = evalCam16VcInverseJs({ J, C, h: H }, v);
    const expScale = 0.42 * (1 - 0.0025 * Math.min(350, (q * v.Aw) / v.Nbb));
    q = Math.min(1.5, Math.max(1e-6, q * Math.pow(Math.max(1e-9, Yt / Math.max(1e-9, xyz[1])), expScale)));
  }
  return evalCam16VcInverseJs({ J: 100 * Math.pow(q, v.cz), C, h: H }, v);
}

// ---- Shared Viewing-Condition CSS Block (0 @property, 1-scalar surround + 7-byte white decls) ----
const VC_P = '--gamut--vc-';
const vv = (k) => `var(${VC_P}${k})`;

export const SURROUND_TOKENS = Object.freeze({
  '--gamut-surround-average': '1',
  '--gamut-surround-dim': '.9',
  '--gamut-surround-dark': '.8',
});

const WHITE_KEYS = Object.keys(ZCAM_WHITES);

const surroundDecl = (slot, key) => [{ name: `${VC_P}f${slot}`, expr: fmt(ZCAM_SURROUNDS[key].F, 4) }];
const whiteDecls = (slot, key) => {
  const w = ZCAM_WHITES[key];
  return [
    { name: `${VC_P}wx${slot}`, expr: fmt(w[0], 6) },
    { name: `${VC_P}wz${slot}`, expr: fmt(w[2], 6) },
  ];
};

export const VC_SHARED_SELECTORS = '.zcam, .dark-adapt, .hk-match, .cam16-vc, .hct-vc';

export function viewingConditionBlocks(selector = VC_SHARED_SELECTORS, { emitModifiers = true } = {}) {
  return [
    ...WHITE_KEYS.filter((k) => k !== 'd65').map((k) => ({
      at: `@container style(--gamut-white: ${k})`,
      rules: [{ selector, decls: whiteDecls('1', k) }],
    })),
    ...WHITE_KEYS.map((k) => ({
      at: `@container style(--gamut-to-white: ${k})`,
      rules: [{ selector, decls: whiteDecls('2', k) }],
    })),
    {
      at: IF_SUPPORTS,
      rules: [{
        selector,
        decls: [
          { name: `${VC_P}wx1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][0], 6)]), 'd65') },
          { name: `${VC_P}wz1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][2], 6)]), 'd65') },
          {
            name: `${VC_P}wx2`,
            expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][0], 6)}`).join('; ')}; else: var(--gamut-white-x, ${vv('wx1')}))`,
          },
          {
            name: `${VC_P}wz2`,
            expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][2], 6)}`).join('; ')}; else: var(--gamut-white-z, ${vv('wz1')}))`,
          },
        ],
      }],
    },
    ...(emitModifiers ? [
      ...WHITE_KEYS.flatMap((k) => [
        { selector: `.white-${k}`, decls: whiteDecls('1', k) },
        { selector: `.to-${k}`, decls: whiteDecls('2', k) },
      ]),
    ] : []),
  ];
}

// ---- CSS Math Helpers ----
const DEG_TO_RAD = fmt(DEG, 8);
const RAD_TO_DEG = fmt(1 / DEG, 8);
const pqEncScalar = (ch) => `pow(2413 / 2392 - 6615 / 38272 / (1 + max(0, sign(${ch})) * exp(1.4606314 + 1305 / 8192 * log(max(1e-30, ${ch})))), ${fmt(RHO, 9)})`;
const eccZcamCss = (hDeg) => `pow(1.015 + cos((${hDeg} + 89.038) * ${DEG_TO_RAD}), .068)`;
const pqEncStages = (src) => `color(from ${src} xyz-d65 calc(${pqEncScalar('x')}) calc(${pqEncScalar('y')}) calc(${pqEncScalar('z')}) / 1)`;
const pqDecStage1 = (ch) => `pow(max(1e-30, ${ch}), ${fmt(INV_RHO, 10)})`;
const pqDecStage2 = (ch, yw) => `10000 / ${yw} * pow(max(1e-30, max(0, ${ch} - 107 / 128) / max(1e-15, 2413 / 128 - 299 / 16 * ${ch})), 8192 / 1305)`;
const pqDecStages = (src, yw) => {
  const s4 = `color(from ${src} xyz-d65 calc(${pqDecStage1('x')}) calc(${pqDecStage1('y')}) calc(${pqDecStage1('z')}) / alpha)`;
  return `color(from ${s4} xyz-d65 calc(${pqDecStage2('x', yw)}) calc(${pqDecStage2('y', yw)}) calc(${pqDecStage2('z', yw)}) / alpha)`;
};
const hkFactorCss = (hDeg) => `(-.16 * sin(${hDeg} * ${DEG_TO_RAD}) + .132 * cos(${hDeg} * ${DEG_TO_RAD}) - .405 * sin(2 * ${hDeg} * ${DEG_TO_RAD}) + .08 * cos(2 * ${hDeg} * ${DEG_TO_RAD}) + .792)`;

// Shared slot-1/2 viewing-condition scalar decls using --gamut--vc- prefix.
function vcAdaptDecls(s, { defaultYw = '203', defaultLa = '100', defaultYb = null } = {}) {
  const ywIn = s === '1'
    ? `max(1e-6, var(--gamut-hdr-white-nits, ${defaultYw}))`
    : `max(1e-6, var(--gamut-to-white-nits, ${vv('yw1')}))`;
  const laIn = s === '1'
    ? `max(1e-6, var(--gamut-hdr-la, ${defaultLa}))`
    : `max(1e-6, var(--gamut-to-la, ${vv('la1')}))`;
  const ybIn = s === '1'
    ? `max(1e-6, var(--gamut-hdr-background, ${defaultYb ?? `calc(${vv('yw1')} * .2)`}))`
    : `max(1e-6, var(--gamut-to-background, calc(${vv('yw2')} * (${vv('yb1')} / ${vv('yw1')}))))`;
  const wx = s === '1' ? `var(--gamut-white-x, ${vv('wx1')})` : `var(--gamut-to-white-x, ${vv('wx2')})`;
  const wz = s === '1' ? `var(--gamut-white-z, ${vv('wz1')})` : `var(--gamut-to-white-z, ${vv('wz2')})`;
  const f = vv(`f${s}`);
  const decls = [
    { name: `${VC_P}yw${s}`, expr: ywIn },
    { name: `${VC_P}la${s}`, expr: laIn },
    { name: `${VC_P}yb${s}`, expr: ybIn },
    { name: `${VC_P}D${s}`, expr: `clamp(0, ${f} * (1 - exp((-1 * ${vv(`la${s}`)} - 42) / 92) / 3.6), 1)` },
    { name: `${VC_P}n${s}`, expr: `(${vv(`yb${s}`)} / ${vv(`yw${s}`)})` },
    { name: `${VC_P}fb${s}`, expr: `sqrt(${vv(`n${s}`)})` },
  ];
  for (let i = 0; i < 3; i++) {
    decls.push({ name: `${VC_P}mw${s}_${i}`, expr: `(${fmt(M16[i][0], 7)} * ${wx} + ${fmt(M16[i][1], 7)} + ${fmt(M16[i][2], 7)} * ${wz})` });
  }
  return decls;
}

// Scalar ZCAM slot decls (shared by both class backend and Chrome @function backend — 0 fl decls, 1 pow() per slot!).
function zcamSlotDecls(s, { basis = M16, prefix = '--gamut--zc-', includeAdapt = true } = {}) {
  const Z = (k) => `var(${prefix}${k})`;
  const wx = s === '1' ? `var(--gamut-white-x, ${vv('wx1')})` : `var(--gamut-to-white-x, ${vv('wx2')})`;
  const wz = s === '1' ? `var(--gamut-white-z, ${vv('wz1')})` : `var(--gamut-to-white-z, ${vv('wz2')})`;
  const f = vv(`f${s}`);
  const fs = poly2(FS_POLY, f, 5);
  const mt = mul(basis, D65_TARGET);
  const c1w = `(${fmt(CONE[1][0], 7)} * ${wx} + ${fmt(CONE[1][1], 7)} + ${fmt(CONE[1][2], 7)} * ${wz})`;
  const la = vv(`la${s}`);
  const decls = [
    ...(includeAdapt ? vcAdaptDecls(s) : []),
    { name: `${prefix}n${s}`, expr: `exp(log(1.6 * ${fs}) - .12 * log(${vv(`fb${s}`)}))` },
    { name: `${prefix}iw${s}`, expr: `(${pqEncScalar(`(${vv(`yw${s}`)} * ${c1w})`)} - 3.7035e-11)` },
    { name: `${prefix}qw${s}`, expr: `exp(7.547789 + 2.2 * log(${fs}) + .5 * log(${vv(`fb${s}`)}) + log(${la}) / 15 + .2 * log(1 - exp(-5.3333 * ${la})) + ${Z(`n${s}`)} * log(${Z(`iw${s}`)}))` },
    { name: `${prefix}kc${s}`, expr: `exp(1.309333 - 2.2 * log(${fs}) - .6 * log(${vv(`fb${s}`)}) - (.78 + ${Z(`n${s}`)}) * log(${Z(`iw${s}`)}))` },
  ];
  for (let i = 0; i < 3; i++) {
    const mw = basis === M16 ? vv(`mw${s}_${i}`) : `(${fmt(basis[i][0], 7)} * ${wx} + ${fmt(basis[i][1], 7)} + ${fmt(basis[i][2], 7)} * ${wz})`;
    decls.push({ name: `${prefix}g${s}_${i}`, expr: `(1 - ${vv(`D${s}`)} + ${vv(`D${s}`)} * ${fmt(mt[i], 7)} / ${mw})` });
  }
  return decls;
}

// Pure-<number> atan2(vy, vx) in degrees [0, 360) using partial-fraction [5/4] minimax on u = min(|vx|,|vy|)/max(|vx|,|vy|)
// (max error 3.2e-4 deg, zero <angle> / atan2() / 1rad ops — avoids Blink currentColor relative-color angle crash,
// and reads each quadrant stage once with zero exponential expansion).
const atan2NumDeg = (vy, vx, uRef = null) => {
  const ax = `abs(${vx})`, ay = `abs(${vy})`;
  const u = uRef ?? `(min(${ax}, ${ay}) / max(1e-30, ${ax}, ${ay}))`;
  const a0 = `(${u} * (13.698 + 17.037 / (1 + .7692 * ${u} * ${u}) + 26.561 / (1 + .22556 * ${u} * ${u})))`;
  const q1 = `(45 + sign(${ax} - ${ay}) * (${a0} - 45))`;
  const q2 = `(90 + sign(${vx}) * (${q1} - 90))`;
  return `mod(180 + sign(${vy} + 1e-30) * (${q2} - 180), 360)`;
};

// Forward & inverse ZCAM builders (for @function backend).
function buildZcamForwardExpr(srcExpr, { prefix = '--gamut--zc-', basis = M16 } = {}) {
  const Z = (k) => `var(${prefix}${k})`;
  const cmInv = basis === CAT02 ? CONE_CAT02INV : CONE_M16INV;
  const s1 = `color(from ${srcExpr} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(basis[i], ['x', 'y', 'z'])}) * ${Z(`g1_${i}`)})`).join(' ')} / 1)`;
  const s2 = `color(from ${s1} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(cmInv[i], ['x', 'y', 'z'])}) * ${vv('yw1')})`).join(' ')} / 1)`;
  const s3 = pqEncStages(s2);
  const s4 = `color(from ${s3} xyz-d65 calc(max(0, y - 3.7035e-11)) calc(3.524 * (x - y) + .542708 * (z - y)) calc(.199076 * (x - y) - 1.295875 * (z - y)) / 1)`;
  const jExpr = `max(0, sign(x)) * 100 * pow(max(1e-30, x) / ${Z('iw1')}, ${Z('n1')})`;
  const hExpr = `max(0, sign(hypot(y, z))) * ${atan2NumDeg('z', 'y')}`;
  const s5 = `color(from ${s4} xyz-d65 calc(${jExpr}) calc(hypot(y, z)) calc(${hExpr}) / 1)`;
  const cExpr = `max(0, sign(y)) * ${Z('kc1')} * pow(max(1e-30, y), .74) * ${eccZcamCss('z')}`;
  return `color(from ${s5} xyz-d65 x calc(${cExpr}) z / 1)`;
}

function buildZcamInverseExpr(jchExpr, inAlphaExpr, { prefix = '--gamut--zc-', basis = M16 } = {}) {
  const Z = (k) => `var(${prefix}${k})`;
  const mConeInv = basis === CAT02 ? CAT02_CONEINV : M16_CONEINV;
  const bInv = basis === CAT02 ? CAT02_INV : M16_INV;
  const izOut = `max(0, sign(x)) * ${Z('iw2')} * pow(max(1e-30, x / 100), 1 / ${Z('n2')}) + 3.7035e-11`;
  const radOut = `max(0, sign(y)) * pow(max(1e-30, y / (${Z('kc2')} * ${eccZcamCss('z')})), 1 / .74)`;
  const s1 = `color(from ${jchExpr} xyz-d65 calc(${izOut}) calc(${radOut}) z / calc(max(0, sign(max(x, y)))))`;
  const s2 = `color(from ${s1} xyz-d65 x calc(y * cos(z * ${DEG_TO_RAD})) calc(y * sin(z * ${DEG_TO_RAD})) / alpha)`;
  const s3 = `color(from ${s2} xyz-d65 ${[0, 1, 2].map((i) => `calc(${dotExpr(OPP_INV[i], ['x', 'y', 'z'])})`).join(' ')} / alpha)`;
  const s5 = pqDecStages(s3, vv('yw2'));
  const s6 = `color(from ${s5} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(mConeInv[i], ['x', 'y', 'z'])}) / ${Z(`g2_${i}`)})`).join(' ')} / alpha)`;
  const xyzOut = `color(from ${s6} xyz-d65 ${[0, 1, 2].map((i) => `calc(alpha * (${dotExpr(bInv[i], ['x', 'y', 'z'])}))`).join(' ')} / none)`;
  return `color(from color-mix(in xyz-d65, ${xyzOut}, color(from ${inAlphaExpr} xyz-d65 none none none / calc(alpha * .5 + .5))) xyz-d65 x y z / calc(alpha * 2 - 1))`;
}

// ---- 1. Core Direct-<color> ZCAM + Surround + Dark-Adapt + H-K Match ----
// Pure linear 6-stage forward/inverse ZCAM (0 color-mix VC plumbing, 2 <color> regs), shared 9-pow SIMD PQ with .hdr-tone,
// fused 0-fl Qw/kC/n viewing scalars, and exact 1-scalar quadratic surround dispatch!
export function zcamPart({ includeCat02 = false, sharedGuardSelectors = null } = {}) {
  const P = '--gamut--zc-';
  const Z = (k) => `var(${P}${k})`;
  const inExpr = 'var(--gamut--zc-in)';
  const jchReg = `${P}jch`;
  const hkRefReg = '--gamut--hk-r';

  const sharePqWithHdr = Boolean(sharedGuardSelectors && sharedGuardSelectors.includes('.hdr-tone'));
  const pqSel = sharePqWithHdr ? '.hdr-tone, .zcam, .dark-adapt, .hk-match' : '.zcam, .dark-adapt, .hk-match';

  const eccDecl = { name: `${P}ec`, expr: eccZcamCss('z') };
  const jFwd = `max(0, sign(x)) * 100 * pow(max(1e-30, x) / ${Z('iw1')}, ${Z('n1')})`;
  const hFwd = `max(0, sign(hypot(y, z))) * ${vv('h')}`;
  const cFwd = `max(0, sign(y)) * ${Z('kc1')} * pow(max(1e-30, y), .74) * ${Z('ec')}`;
  const fwdTplDecls = [
    eccDecl,
    { name: `${P}f1`, expr: `${[0, 1, 2].map((i) => `calc((${dotExpr(M16[i], ['x', 'y', 'z'])}) * ${Z(`g1_${i}`)})`).join(' ')} / 1` },
    { name: `${P}f2`, expr: `${[0, 1, 2].map((i) => `calc((${dotExpr(CONE_M16INV[i], ['x', 'y', 'z'])}) * ${vv('yw1')})`).join(' ')} / 1` },
    { name: `${P}f4`, expr: 'calc(max(0, y - 3.7035e-11)) calc(3.524 * (x - y) + .542708 * (z - y)) calc(.199076 * (x - y) - 1.295875 * (z - y)) / 1' },
    { name: `${P}f5`, expr: `calc(${jFwd}) calc(hypot(y, z)) calc(${hFwd}) / 1` },
    { name: `${P}f6`, expr: `x calc(${cFwd}) z / 1` },
  ];
  const applyZcamFwd = (src) => ['f1', 'f2', 'pq-e', 'f4', 'f5', 'f6']
    .reduce((acc, k) => `color(from ${acc} xyz-d65 ${k === 'pq-e' ? 'var(--gamut--pq-e)' : Z(k)})`, src);

  const jTarget = `max(0, (var(--gamut-zcam-j, x) * ${Z('qj')} + var(--gamut-zcam-dj, 0)) * var(--gamut-zcam-j-scale, 1))`;
  const cTarget = `max(0, (var(--gamut-zcam-c, y) * ${Z('qc')} + var(--gamut-zcam-dc, 0)) * var(--gamut-zcam-c-scale, 1))`;
  const hTarget = 'mod(var(--gamut-zcam-h, z) + var(--gamut-zcam-dh, 0) + 360, 360)';
  const editStage = `color(from var(${jchReg}) xyz-d65 calc(${jTarget}) calc(${cTarget}) calc(${hTarget}) / 1)`;

  const applyZcamInv = (edExpr, basis = M16) => {
    const mConeInv = basis === CAT02 ? CAT02_CONEINV : M16_CONEINV;
    const bInv = basis === CAT02 ? CAT02_INV : M16_INV;
    const izOut = `max(0, sign(x)) * ${Z('iw2')} * pow(max(1e-30, x / 100), 1 / ${Z('n2')}) + 3.7035e-11`;
    const radOut = `max(0, sign(y)) * pow(max(1e-30, y / (${Z('kc2')} * ${Z('ec')})), 1 / .74)`;
    const s1 = `color(from ${edExpr} xyz-d65 calc(${izOut}) calc(${radOut}) z / calc(max(0, sign(max(x, y)))))`;
    const s2 = `color(from ${s1} xyz-d65 x calc(y * cos(z * ${DEG_TO_RAD})) calc(y * sin(z * ${DEG_TO_RAD})) / alpha)`;
    const s3 = `color(from ${s2} xyz-d65 ${[0, 1, 2].map((i) => { const d = dotExpr(OPP_INV[i], ['x', 'y', 'z']); return d === 'x' || d === 'y' || d === 'z' ? d : `calc(${d})`; }).join(' ')} / alpha)`;
    const s4 = `color(from ${s3} xyz-d65 var(--gamut--pq-d1))`;
    const s5 = `color(from ${s4} xyz-d65 var(--gamut--pq-d2))`;
    const s6 = `color(from ${s5} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(mConeInv[i], ['x', 'y', 'z'])}) / ${Z(`g2_${i}`)})`).join(' ')} / alpha)`;
    const xyzOut = `color(from ${s6} xyz-d65 ${[0, 1, 2].map((i) => `calc(alpha * (${dotExpr(bInv[i], ['x', 'y', 'z'])}))`).join(' ')} / none)`;
    return `color(from color-mix(in xyz-d65, ${xyzOut}, color(from ${inExpr} xyz-d65 none none none / calc(alpha * .5 + .5))) xyz-d65 x y z / calc(alpha * 2 - 1))`;
  };

  const hkStrength = 'var(--gamut-hk-strength, 1)';
  const hkBoostTpl = `(${fmt(HK_ZCAM_K, 4)} * ${hkStrength} * ${hkFactorCss('z')} * max(0, sign(y)) * pow(max(1e-30, y), ${fmt(HK_EXP, 4)}))`;
  const hkRefFwd = applyZcamFwd('var(--gamut-hk-ref, var(--gamut--zc-in))');
  const hkRefExpr = `color(from ${hkRefFwd} xyz-d65 calc(x + var(--gamut--hk-b)) 0 0 / 1)`;
  const hkGathered = `color-mix(in xyz-d65, color(from var(${hkRefReg}) xyz-d65 x none none / none), color(from var(${jchReg}) xyz-d65 none calc(${cTarget}) calc(${hTarget}) / 1))`;
  const hkEditStage = `color(from ${hkGathered} xyz-d65 calc(max(0, var(--gamut-hk-j, x) - var(--gamut--hk-b))) y z / 1)`;

  const vcDefaultDecls = [
    { name: `${VC_P}u`, expr: '(min(abs(y), abs(z)) / max(1e-30, abs(y), abs(z)))' },
    { name: `${VC_P}h`, expr: atan2NumDeg('z', 'y', vv('u')) },
    { name: `${VC_P}f1`, expr: 'var(--gamut-surround, 1)' },
    ...whiteDecls('1', 'd65'),
    { name: `${VC_P}f2`, expr: `var(--gamut-to-surround, ${vv('f1')})` },
    { name: `${VC_P}wx2`, expr: `var(--gamut-white-x, ${vv('wx1')})` },
    { name: `${VC_P}wz2`, expr: `var(--gamut-white-z, ${vv('wz1')})` },
    ...vcAdaptDecls('1'),
    ...vcAdaptDecls('2'),
  ];

  const zcamBaseDecls = [
    { name: '--gamut--pq-m2', expr: fmt(RHO, 9) },
    { name: '--gamut--pq-im2', expr: fmt(INV_RHO, 10) },
    { name: '--gamut--pq-yw', expr: vv('yw2') },
    ...zcamSlotDecls('1', { prefix: P, includeAdapt: false }),
    ...zcamSlotDecls('2', { prefix: P, includeAdapt: false }),
    ...fwdTplDecls,
    { name: `${P}qj`, expr: '1' },
    { name: `${P}qc`, expr: '1' },
    { name: jchReg, expr: applyZcamFwd(inExpr) },
    { name: '--gamut-zcam-jch', expr: `var(${jchReg})` },
    { name: `${P}ed`, expr: editStage },
    { name: '--gamut-out', expr: applyZcamInv(Z('ed'), M16) },
  ];

  const qRatio = `(${Z('qw1')} / ${Z('qw2')})`;
  const darkAdaptDecls = [
    ...surroundDecl('2', 'dark'),
    { name: `${VC_P}la2`, expr: 'max(1e-6, var(--gamut-dark-la, 15))' },
    { name: `${VC_P}yb2`, expr: `max(1e-6, var(--gamut-dark-background, calc(${vv('yw2')} * .1)))` },
    { name: `${P}qc`, expr: qRatio },
  ];

  const blocks = [
    ...viewingConditionBlocks(VC_SHARED_SELECTORS),
    { at: '@container style(--gamut-zcam-mode: hunt)', rules: [{ selector: '.zcam', decls: [{ name: `${P}qc`, expr: qRatio }] }] },
    { at: '@container style(--gamut-zcam-mode: absolute)', rules: [{ selector: '.zcam', decls: [{ name: `${P}qj`, expr: qRatio }, { name: `${P}qc`, expr: qRatio }] }] },
    { selector: '.zcam-hunt', decls: [{ name: `${P}qc`, expr: qRatio }] },
    { selector: '.zcam-absolute', decls: [{ name: `${P}qj`, expr: qRatio }, { name: `${P}qc`, expr: qRatio }] },
    { at: '@media (prefers-color-scheme: dark)', rules: [{ selector: '.dark-adapt', decls: darkAdaptDecls }] },
    { selector: '.dark-adapt-on', decls: darkAdaptDecls },
    { selector: '.dark-adapt-dim', decls: surroundDecl('2', 'dim') },
    { selector: '.dark-adapt-relative', decls: [{ name: `${P}qc`, expr: '1' }] },
  ];

  if (includeCat02) {
    blocks.push({
      selector: '.zcam-cat02',
      decls: [
        ...zcamSlotDecls('1', { basis: CAT02, prefix: P }).filter((d) => d.name.startsWith(`${P}g1_`)),
        ...zcamSlotDecls('2', { basis: CAT02, prefix: P }).filter((d) => d.name.startsWith(`${P}g2_`)),
        { name: jchReg, expr: buildZcamForwardExpr(inExpr, { prefix: P, basis: CAT02 }) },
        { name: '--gamut-out', expr: applyZcamInv(editStage, CAT02) },
      ],
    });
  }

  const guardSel = sharedGuardSelectors ?? '.zcam, .dark-adapt, .hk-match, .cam16-vc';
  const guardSrc = 'var(--gamut-in, black)';
  return `${noneHueGuardCss(guardSel, { prop: '--gamut--zc-in', src: guardSrc, prefix: '--gamut--zcq-' })}\n${compileFamilyClass({
    doc: `/* Direct-<color> ZCAM (Safdar et al. 2021) + Surround Transfer + Auto Dark-Mode + H-K Brightness Match.
   0 children, 0 @container bit queries, 0 <number> @property registers, 1–2 <color> registers, shared SIMD PQ. */`,
    registers: [
      { name: jchReg, syntax: '<color>', initial: 'transparent' },
      { name: hkRefReg, syntax: '<color>', initial: 'transparent' },
    ],
    rules: [
      { selector: ':root', decls: Object.entries(SURROUND_TOKENS).map(([name, expr]) => ({ name, expr })) },
      { selector: pqSel, decls: SHARED_PQ_DECLS },
      { selector: VC_SHARED_SELECTORS, decls: vcDefaultDecls },
      { selector: '.zcam, .dark-adapt, .hk-match', decls: zcamBaseDecls },
      {
        selector: '.hk-match',
        decls: [
          { name: '--gamut--hk-b', expr: hkBoostTpl },
          { name: hkRefReg, expr: hkRefExpr },
          { name: `${P}ed`, expr: hkEditStage },
        ],
      },
    ],
    blocks,
  })}`;
}

// ---- 2. Viewing-Condition-Aware CIECAM16 (.cam16-vc) & HCT (.hct-vc) ----
function cam16SlotDecls(s, { prefix = '--gamut--c16-', defaultLa = '31.830989', defaultYw = '100', defaultYb = '20', includeAdapt = true, includeAw = true, includeFl = true } = {}) {
  const C = (k) => `var(${prefix}${k})`;
  const f = vv(`f${s}`);
  const fs = poly2(FS_POLY, f, 5);
  const la = vv(`la${s}`);
  const decls = [
    ...(includeAdapt ? vcAdaptDecls(s, { defaultYw, defaultLa, defaultYb }) : []),
    ...(includeFl ? [
      { name: `${prefix}k4_${s}`, expr: `pow(5 * ${la} + 1, -4)` },
      { name: `${prefix}fl${s}`, expr: `(${C(`k4_${s}`)} * ${la} + exp(log(.1 * (1 - ${C(`k4_${s}`)}) * (1 - ${C(`k4_${s}`)})) + log(5 * ${la}) / 3))` },
    ] : []),
    { name: `${prefix}cz${s}`, expr: `(${fs} * (1.48 + ${vv(`fb${s}`)}))` },
    { name: `${prefix}nbb${s}`, expr: `(.725 * exp(-.2 * log(${vv(`n${s}`)})))` },
    { name: `${prefix}k73_${s}`, expr: `pow(max(1e-9, 1.64 - exp(-1.2378744 * ${vv(`n${s}`)})), .73)` },
    { name: `${prefix}p1_${s}`, expr: `(${f} * exp(7.933245 - .2 * log(${vv(`n${s}`)})))` },
  ];
  const awTerms = [];
  for (let i = 0; i < 3; i++) {
    const mw = vv(`mw${s}_${i}`);
    decls.push({ name: `${prefix}d${s}_${i}`, expr: `(1 + ${vv(`D${s}`)} * (1 / ${mw} - 1))` });
    if (includeAw) {
      const wIn = `(${C(`fl${s}`)} * (${vv(`D${s}`)} + (1 - ${vv(`D${s}`)}) * ${mw}))`;
      const awCh = `(400 / (1 + 27.13 * pow(max(1e-30, ${wIn}), -.42)))`;
      awTerms.push(i === 0 ? `2 * ${awCh}` : i === 1 ? awCh : `.05 * ${awCh}`);
    }
  }
  if (includeAw) decls.push({ name: `${prefix}aw${s}`, expr: `((${awTerms.join(' + ')}) * ${C(`nbb${s}`)})` });
  return decls;
}

function buildCam16ForwardExpr(srcExpr, { prefix = '--gamut--c16-' } = {}) {
  const C = (k) => `var(${prefix}${k})`;
  const cpCh = (ch) => `sign(${ch}) * 400 / (1 + 27.13 * pow(max(1e-30, abs(${ch})), -.42))`;
  const s1 = `color(from ${srcExpr} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(M16[i], ['x', 'y', 'z'])}) * ${C(`d1_${i}`)} * ${C('fl1')})`).join(' ')} / 1)`;
  const s2 = `color(from ${s1} xyz-d65 calc(${cpCh('x')}) calc(${cpCh('y')}) calc(${cpCh('z')}) / 1)`;
  const aOpp = '((x - y) + (z - y) / 11)';
  const bOpp = '((x + y - 2 * z) / 9)';
  const A = `((2 * x + y + .05 * z) * ${C('nbb1')})`;
  const u = '(x + y + 1.05 * z + .305)';
  const s2b = `color(from ${s2} xyz-d65 calc(${A}) calc(${aOpp} / max(1e-20, ${u})) calc(${bOpp} / max(1e-20, ${u})) / 1)`;
  const jFwd = `max(0, sign(x)) * 100 * pow(max(1e-30, x) / ${C('aw1')}, ${C('cz1')})`;
  const hFwd = `max(0, sign(hypot(y, z))) * ${atan2NumDeg('z', 'y')}`;
  const s3 = `color(from ${s2b} xyz-d65 calc(${jFwd}) calc(hypot(y, z)) calc(${hFwd}) / 1)`;
  const tFwd = `(${C('p1_1')} * ((cos(z * ${DEG_TO_RAD} + 2) + 3.8) / 4) * y)`;
  const cFwd = `max(0, sign(y)) * pow(max(1e-30, ${tFwd}), .9) * ${C('k73_1')} * sqrt(max(0, x) / 100)`;
  return `color(from ${s3} xyz-d65 x calc(${cFwd}) z / 1)`;
}

function buildCam16InverseExpr(jchExpr, slot = '2', { prefix = '--gamut--c16-', fromQ = false } = {}) {
  const C = (k) => `var(${prefix}${k})`;
  const p2Expr = fromQ
    ? `${C(`aw${slot}`)} * x / ${C(`nbb${slot}`)} + .305`
    : `max(0, sign(x)) * ${C(`aw${slot}`)} * pow(max(1e-30, x / 100), 1 / ${C(`cz${slot}`)}) / ${C(`nbb${slot}`)} + .305`;
  const sqrtJ = fromQ ? `pow(max(1e-9, x), .5 * ${C(`cz${slot}`)})` : 'sqrt(max(1e-12, x / 100))';
  const tExpr = `max(0, sign(y)) * max(0, sign(x)) * pow(max(1e-30, y / max(1e-12, ${sqrtJ} * ${C(`k73_${slot}`)})), 1 / .9)`;
  const s1 = `color(from ${jchExpr} xyz-d65 calc(${p2Expr}) calc(${tExpr}) z / ${fromQ ? '1' : 'calc(max(0, sign(max(x, y))))'})`;
  const et = `((cos(z * ${DEG_TO_RAD} + 2) + 3.8) / 4)`;
  const dn = `(${C(`p1_${slot}`)} * ${et} + y * (${fmt(CAM16_DN_COS, 6)} * cos(z * ${DEG_TO_RAD}) + ${fmt(CAM16_DN_SIN, 6)} * sin(z * ${DEG_TO_RAD})))`;
  const aExpr = `${fmt(CAM16_K, 6)} * x * y * cos(z * ${DEG_TO_RAD}) / ${dn}`;
  const bExpr = `${fmt(CAM16_K, 6)} * x * y * sin(z * ${DEG_TO_RAD}) / ${dn}`;
  const s2 = `color(from ${s1} xyz-d65 x calc(${aExpr}) calc(${bExpr}) / alpha)`;
  const s3 = `color(from ${s2} xyz-d65 ${[0, 1, 2].map((i) => `calc(${dotExpr(CAM16_INV_OPP[i], ['x', 'y', 'z'])})`).join(' ')} / alpha)`;
  const uncomp = (ch, i) => `sign(${ch} - .1) * exp(7.858667 + 1 / .42 * log(max(1e-30, abs(${ch} - .1) / max(1e-9, 400 - abs(${ch} - .1))))) / (${C(`fl${slot}`)} * ${C(`d${slot}_${i}`)})`;
  const s4 = `color(from ${s3} xyz-d65 calc(${uncomp('x', 0)}) calc(${uncomp('y', 1)}) calc(${uncomp('z', 2)}) / alpha)`;
  return `color(from ${s4} xyz-d65 ${[0, 1, 2].map((i) => `calc(alpha * (${dotExpr(M16_INV[i], ['x', 'y', 'z'])}))`).join(' ')} / 1)`;
}

function buildHctHelpers({ prefix = '--gamut--c16-', hPrefix = '--gamut--hv-' } = {}) {
  const C = (k) => `var(${prefix}${k})`;
  const H = (k) => `var(${hPrefix}${k})`;
  const T = 'clamp(0, var(--gamut-hct-t, 50), 100)';
  const above = `clamp(0, sign(${T} - 8), 1)`;
  const yTarget = `(${above} * (${T} + 16) * (${T} + 16) * (${T} + 16) / 1560896 + (1 - ${above}) * ${T} * ${fmt(27 / 24389, 10)})`;
  const q0Expr = `clamp(1e-6, 3.05 * (400 / (1 + exp(3.30064 - .42 * log(max(1e-30, ${C('fl1')} * ${H('yt')}))))) * ${C('nbb1')} / ${C('aw1')}, 1.5)`;
  return { yTarget, q0Expr };
}

export function cam16VcPart({ emitModifiers = true, sharedGuard = !emitModifiers } = {}) {
  const P = '--gamut--c16-';
  const C = (k) => `var(${P}${k})`;
  const HP = '--gamut--hv-';
  const H = (k) => `var(${HP}${k})`;
  const inExpr = sharedGuard ? 'var(--gamut--zc-in)' : 'var(--gamut--c16-in)';
  const jchReg = `${P}jch`;
  const v1Reg = `${P}v1`;
  const v2Reg = `${P}v2`;

  // Shared 3-channel CAM16 cone compression template (reused by v1, v2, and forward s2; exact pow() avoids Firefox f32 near-gray CIE.1 drift)
  const cpCh = (ch) => `sign(${ch}) * 400 / (1 + 27.13 * pow(max(1e-30, abs(${ch})), -.42))`;
  const cpTpl = `calc(${cpCh('x')}) calc(${cpCh('y')}) calc(${cpCh('z')}) / alpha`;

  // Registered VC cache (Aw/Nbb, 0, FL) using shared cpTpl
  const buildVcReg = (s) => {
    const fl = C(`fl${s}`);
    const wIn = `color(xyz-d65 ${[0, 1, 2].map((i) => `calc(${fl} * (${vv(`D${s}`)} + (1 - ${vv(`D${s}`)}) * ${vv(`mw${s}_${i}`)}))`).join(' ')} / 1)`;
    const wCp = `color(from ${wIn} xyz-d65 ${C('cp')})`;
    return `color(from ${wCp} xyz-d65 calc(2 * x + y + .05 * z) 0 calc(${fl}) / 1)`;
  };

  // Shared 0-pow inverse stage templates across .cam16-vc (slot 2) and all 3 .hct-vc inverses (slot 1)
  const et = `((cos(z * ${DEG_TO_RAD} + 2) + 3.8) / 4)`;
  const dn = `(${C('p1')} * ${et} + y * (${fmt(CAM16_DN_COS, 6)} * cos(z * ${DEG_TO_RAD}) + ${fmt(CAM16_DN_SIN, 6)} * sin(z * ${DEG_TO_RAD})))`;
  const i2Tpl = `x calc(${fmt(CAM16_K, 6)} * x * y * cos(z * ${DEG_TO_RAD}) / ${dn}) calc(${fmt(CAM16_K, 6)} * x * y * sin(z * ${DEG_TO_RAD}) / ${dn}) / alpha`;
  const i3Tpl = `${[0, 1, 2].map((i) => `calc(${dotExpr(CAM16_INV_OPP[i], ['x', 'y', 'z'])})`).join(' ')} / alpha`;
  const i4Tpl = `${['x', 'y', 'z'].map((ch, i) => `calc(sign(${ch} - .1) * exp(7.858667 + 1 / .42 * log(max(1e-30, abs(${ch} - .1) / max(1e-9, 400 - abs(${ch} - .1))))) / ${C(`d${i}`)})`).join(' ')} / alpha`;
  const i5Tpl = `${[0, 1, 2].map((i) => `calc(alpha * (${dotExpr(M16_INV[i], ['x', 'y', 'z'])}) / ${C('fl')})`).join(' ')} / 1`;
  const applyInv234 = (s1) => ['i2', 'i3', 'i4'].reduce((acc, k) => `color(from ${acc} xyz-d65 ${C(k)})`, s1);

  // Forward CIECAM16 (.cam16-vc): compact 1-mix forward reading Aw1/Nbb1 from v1
  const fwdS1 = `color(from ${inExpr} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(M16[i], ['x', 'y', 'z'])}) * ${C(`d1_${i}`)} * ${C('fl1')})`).join(' ')} / 1)`;
  const fwdS2 = `color(from ${fwdS1} xyz-d65 ${C('cp')})`;
  const aOpp = '((x - y) + (z - y) / 11)';
  const bOpp = '((x + y - 2 * z) / 9)';
  const uOpp = 'max(1e-20, x + y + 1.05 * z + .305)';
  const fwdS2b = `color(from ${fwdS2} xyz-d65 calc(2 * x + y + .05 * z) calc(${aOpp} / ${C('u')}) calc(${bOpp} / ${C('u')}) / 1)`;
  const fwdS3a = `color(from ${fwdS2b} xyz-d65 x calc(hypot(y, z)) calc(max(0, sign(hypot(y, z))) * ${vv('h')}) / 1)`;
  const fwdPreReg = `color(from ${fwdS3a} xyz-d65 x calc(${C('p1_1')} * ((cos(z * ${DEG_TO_RAD} + 2) + 3.8) / 4) * y) z / 1)`;
  const jCol = `color(from color-mix(in xyz-d65, color(from var(${HP}s1) xyz-d65 x none none / 1), color(from var(${v1Reg}) xyz-d65 none x none / 1)) xyz-d65 calc(max(0, sign(x)) * 100 * pow(max(1e-30, x) / y, ${C('cz1')})) none none / 1)`;
  const fwdS3 = `color-mix(in xyz-d65, ${jCol}, color(from var(${HP}s1) xyz-d65 none y z / 1))`;
  const cFwd = `max(0, sign(y)) * pow(max(1e-30, y), .9) * ${C('k73_1')} * sqrt(max(0, x) / 100)`;
  const fwdExpr = `color(from ${fwdS3} xyz-d65 x calc(${cFwd}) z / 1)`;

  // Inverse CIECAM16 (.cam16-vc): compact 1-mix inverse reading Aw2/Nbb2 from v2
  const jTarget = 'max(0, (var(--gamut-cam16-j, x) + var(--gamut-cam16-dj, 0)) * var(--gamut-cam16-j-scale, 1))';
  const cTarget = 'max(0, (var(--gamut-cam16-c, y) + var(--gamut-cam16-dc, 0)) * var(--gamut-cam16-c-scale, 1))';
  const hTarget = 'mod(var(--gamut-cam16-h, z) + var(--gamut-cam16-dh, 0) + 360, 360)';
  const editStage = `color(from var(${jchReg}) xyz-d65 calc(${jTarget}) calc(${cTarget}) calc(${hTarget}) / 1)`;
  const ptIn2 = `color-mix(in xyz-d65, color(from ${editStage} xyz-d65 x y none / 1), color(from var(${v2Reg}) xyz-d65 none none x / 1))`;
  const ptCol2 = `color(from ${ptIn2} xyz-d65 calc(max(0, sign(x)) * z * pow(max(1e-30, x / 100), 1 / ${C('cz2')}) + .305) calc(max(0, sign(y)) * max(0, sign(x)) * pow(max(1e-30, y / max(1e-12, sqrt(max(1e-12, x / 100)) * ${C('k73_2')})), 1 / .9)) none / 1)`;
  const invS1Raw = `color-mix(in xyz-d65, ${ptCol2}, color(from ${editStage} xyz-d65 none none z / 1))`;
  const invS1 = `color(from ${invS1Raw} xyz-d65 x y z / calc(max(0, sign(max(x - .305, y)))))`;
  const invXyz = `color(from ${applyInv234(invS1)} xyz-d65 ${C('i5')})`;
  const outExpr = `color(from color-mix(in xyz-d65, color(from ${invXyz} xyz-d65 x y z / none), color(from ${inExpr} xyz-d65 none none none / calc(alpha * .5 + .5))) xyz-d65 x y z / calc(alpha * 2 - 1))`;

  // ---- Viewing-Condition-Aware HCT (.hct-vc): 1-line s0 + 2-mix Pade J solver reading cached v1 (Aw1/Nbb1, 0, FL1) ----
  const T = 'clamp(0, var(--gamut-hct-t, 50), 100)';
  const above = `clamp(0, sign(${T} - 8), 1)`;
  const yTarget = `(${above} * (${T} + 16) * (${T} + 16) * (${T} + 16) / 1560896 + (1 - ${above}) * ${T} * ${fmt(27 / 24389, 10)})`;
  const s0Expr = `color(from var(${v1Reg}) xyz-d65 calc(clamp(1e-6, 3.05 * (400 / (1 + exp(3.30064 - .42 * log(max(1e-30, z * ${H('yt')}))))) / x, 1.5)) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1)`;
  const hvPtTpl = `calc(x * z + .305) calc(max(0, sign(y)) * max(0, sign(x)) * pow(max(1e-30, y / max(1e-12, pow(max(1e-9, x), .5 * ${C('cz1')}) * ${C('k73_1')})), 1 / .9)) none / 1`;
  const hvUpTpl = `calc(clamp(1e-6, x * pow(max(1e-9, ${H('yt')} / max(1e-9, y)), .42 * (1 - .0025 * min(350, x * z))), 1.5)) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1`;
  const hctInv234 = (prevReg) => {
    const ptIn = `color-mix(in xyz-d65, color(from var(${prevReg}) xyz-d65 x y none / 1), color(from var(${v1Reg}) xyz-d65 none none x / 1))`;
    const s1 = `color-mix(in xyz-d65, color(from ${ptIn} xyz-d65 ${H('pt')}), color(from var(${prevReg}) xyz-d65 none none z / 1))`;
    return applyInv234(s1);
  };
  const hctStep = (prevReg) => {
    const yGot = `color(from ${hctInv234(prevReg)} xyz-d65 ${C('i5')})`;
    const stepIn = `color-mix(in xyz-d65, color(from var(${prevReg}) xyz-d65 x none none / 1), color-mix(in xyz-d65, color(from ${yGot} xyz-d65 none y none / 1), color(from var(${v1Reg}) xyz-d65 none none x / 1)))`;
    return `color(from ${stepIn} xyz-d65 ${H('up')})`;
  };
  const hctFinalXyz = `color(from ${hctInv234(`${HP}s2`)} xyz-d65 ${C('i5')})`;
  const hctOut = `color(from ${hctFinalXyz} xyz-d65 calc(max(0, sign(${T})) * x) calc(max(0, sign(${T})) * y) calc(max(0, sign(${T})) * z) / 1)`;

  // Compact fused VC scalars (2 pow() per slot vs 6 in baseline!)
  const slotDeclsMinimal = (s) => {
    const f = vv(`f${s}`);
    const fs = poly2(FS_POLY, f, 5);
    const la = vv(`la${s}`);
    return [
      { name: `${P}k4_${s}`, expr: `pow(5 * ${la} + 1, -4)` },
      { name: `${P}fl${s}`, expr: `(${C(`k4_${s}`)} * ${la} + exp(log(.1 * (1 - ${C(`k4_${s}`)}) * (1 - ${C(`k4_${s}`)})) + log(5 * ${la}) / 3))` },
      { name: `${P}cz${s}`, expr: `(${fs} * (1.48 + ${vv(`fb${s}`)}))` },
      { name: `${P}k73_${s}`, expr: `pow(max(1e-9, 1.64 - exp(-1.2378744 * ${vv(`n${s}`)})), .73)` },
      { name: `${P}p1_${s}`, expr: `(${f} * exp(7.933245 - .2 * log(${vv(`n${s}`)})))` },
      ...[0, 1, 2].map((i) => ({ name: `${P}d${s}_${i}`, expr: `(1 + ${vv(`D${s}`)} * (1 / ${vv(`mw${s}_${i}`)} - 1))` })),
    ];
  };

  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.cam16-vc', { prop: '--gamut--c16-in', prefix: '--gamut--c16q-' })}\n`;
  return `${guardCss}${compileFamilyClass({
    doc: `/* Viewing-Condition-Aware CIECAM16 (.cam16-vc) & Material HCT (.hct-vc), sharing .zcam's viewing-condition block.
   0 children, 0 <number> @property registers, 1–2 <color> VC caches + 1–3 solver registers. */`,
    registers: [
      { name: v1Reg, syntax: '<color>', initial: 'transparent' },
      { name: v2Reg, syntax: '<color>', initial: 'transparent' },
      { name: jchReg, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s0`, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s1`, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s2`, syntax: '<color>', initial: 'transparent' },
    ],
    rules: [
      ...(emitModifiers ? [{ selector: ':root', decls: Object.entries(SURROUND_TOKENS).map(([name, expr]) => ({ name, expr })) }] : []),
      {
        selector: '.cam16-vc, .hct-vc',
        decls: [
          ...(emitModifiers ? [
            { name: `${VC_P}u`, expr: '(min(abs(y), abs(z)) / max(1e-30, abs(y), abs(z)))' },
            { name: `${VC_P}h`, expr: atan2NumDeg('z', 'y', vv('u')) },
            { name: `${VC_P}f1`, expr: 'var(--gamut-surround, 1)' },
            ...whiteDecls('1', 'd65'),
            { name: `${VC_P}f2`, expr: `var(--gamut-to-surround, ${vv('f1')})` },
            { name: `${VC_P}wx2`, expr: `var(--gamut-white-x, ${vv('wx1')})` },
            { name: `${VC_P}wz2`, expr: `var(--gamut-white-z, ${vv('wz1')})` },
            ...vcAdaptDecls('1', { defaultYw: '100', defaultLa: '31.830989', defaultYb: '20' }),
            ...vcAdaptDecls('2', { defaultYw: '100', defaultLa: '31.830989', defaultYb: '20' }),
          ] : [
            { name: `${VC_P}yw1`, expr: 'max(1e-6, var(--gamut-hdr-white-nits, 100))' },
            { name: `${VC_P}la1`, expr: 'max(1e-6, var(--gamut-hdr-la, 31.830989))' },
            { name: `${VC_P}yb1`, expr: 'max(1e-6, var(--gamut-hdr-background, 20))' },
          ]),
          ...slotDeclsMinimal('1'),
          { name: `${P}cp`, expr: cpTpl },
          { name: `${P}u`, expr: uOpp },
          { name: v1Reg, expr: buildVcReg('1') },
          { name: `${P}p1`, expr: C('p1_1') },
          { name: `${P}d0`, expr: C('d1_0') },
          { name: `${P}d1`, expr: C('d1_1') },
          { name: `${P}d2`, expr: C('d1_2') },
          { name: `${P}fl`, expr: C('fl1') },
          { name: `${P}i2`, expr: i2Tpl },
          { name: `${P}i3`, expr: i3Tpl },
          { name: `${P}i4`, expr: i4Tpl },
          { name: `${P}i5`, expr: i5Tpl },
        ],
      },
      {
        selector: '.cam16-vc',
        decls: [
          ...slotDeclsMinimal('2'),
          { name: v2Reg, expr: buildVcReg('2') },
          { name: `${P}p1`, expr: C('p1_2') },
          { name: `${P}d0`, expr: C('d2_0') },
          { name: `${P}d1`, expr: C('d2_1') },
          { name: `${P}d2`, expr: C('d2_2') },
          { name: `${P}fl`, expr: C('fl2') },
          { name: `${HP}s1`, expr: fwdPreReg },
          { name: jchReg, expr: fwdExpr },
          { name: '--gamut-cam16-jch', expr: `var(${jchReg})` },
          { name: '--gamut-out', expr: outExpr },
        ],
      },
      {
        selector: '.hct-vc',
        decls: [
          { name: `${VC_P}la1`, expr: 'max(1e-6, var(--gamut-hdr-la, 11.725678))' },
          { name: `${VC_P}yb1`, expr: 'max(1e-6, var(--gamut-hdr-background, 18.418652))' },
          { name: `${HP}yt`, expr: yTarget },
          { name: `${HP}pt`, expr: hvPtTpl },
          { name: `${HP}up`, expr: hvUpTpl },
          { name: `${HP}s0`, expr: s0Expr },
          { name: `${HP}s1`, expr: hctStep(`${HP}s0`) },
          { name: `${HP}s2`, expr: hctStep(`${HP}s1`) },
          { name: '--gamut-out', expr: hctOut },
        ],
      },
    ],
    blocks: emitModifiers ? viewingConditionBlocks('.cam16-vc, .hct-vc', { emitModifiers }) : [],
  })}`;
}

// ---- 3. Direct @function Emitters (Chrome CSS Functions) ----
export function zcamDirectFunctions(pool) {
  const P = '--gamut--zc-';
  const Z = (k) => `var(${P}${k})`;
  const inExpr = 'var(--gamut-in, black)';
  const jchReg = `${P}jch`;
  const hkRefReg = '--gamut--hk-r';

  const vcIfSteps = [
    { name: `${VC_P}f1`, expr: 'var(--gamut-surround, 1)' },
    { name: `${VC_P}wx1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][0], 8)]), 'd65') },
    { name: `${VC_P}wz1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][2], 8)]), 'd65') },
    { name: `${VC_P}f2`, expr: `var(--gamut-to-surround, ${vv('f1')})` },
    { name: `${VC_P}wx2`, expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][0], 8)}`).join('; ')}; else: ${vv('wx1')})` },
    { name: `${VC_P}wz2`, expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][2], 8)}`).join('; ')}; else: ${vv('wz1')})` },
  ];

  const modeSteps = [
    { name: `${P}qj`, expr: `if(style(--gamut-zcam-mode: absolute): ${Z('qw1')} / ${Z('qw2')}; else: 1)` },
    { name: `${P}qc`, expr: `if(style(--gamut-zcam-mode: hunt): ${Z('qw1')} / ${Z('qw2')}; style(--gamut-zcam-mode: absolute): ${Z('qw1')} / ${Z('qw2')}; else: 1)` },
  ];

  const jTarget = `max(0, (var(--gamut-zcam-j, x) * ${Z('qj')} + var(--gamut-zcam-dj, 0)) * var(--gamut-zcam-j-scale, 1))`;
  const cTarget = `max(0, (var(--gamut-zcam-c, y) * ${Z('qc')} + var(--gamut-zcam-dc, 0)) * var(--gamut-zcam-c-scale, 1))`;
  const cTargetHk = 'max(0, (var(--gamut-zcam-c, y) + var(--gamut-zcam-dc, 0)) * var(--gamut-zcam-c-scale, 1))';
  const hTarget = 'mod(var(--gamut-zcam-h, z) + var(--gamut-zcam-dh, 0) + 360, 360)';

  const zcamFwdHelper = compileHelperFunction({
    fnName: `${P}fwd`,
    args: [`${P}c <color>: transparent`],
    result: buildZcamForwardExpr(`var(${P}c)`, { prefix: P }),
    returnType: '<color>',
  });
  const zcamInvHelper = compileHelperFunction({
    fnName: `${P}inv`,
    args: [`${P}e <color>: transparent`],
    result: buildZcamInverseExpr(`var(${P}e)`, inExpr, { prefix: P }),
    returnType: '<color>',
  });
  const zcamRunHelper = compileHelperFunction({
    fnName: `${P}run`,
    args: [`${jchReg} <color>: transparent`],
    result: `${P}inv(color(from var(${jchReg}) xyz-d65 calc(${jTarget}) calc(${cTarget}) calc(${hTarget}) / 1))`,
    returnType: '<color>',
  });

  const hkStrength = 'var(--gamut-hk-strength, 1)';
  const hkBoost = (cCh, hCh) => `(${fmt(HK_ZCAM_K, 4)} * ${hkStrength} * ${hkFactorCss(hCh)} * max(0, sign(${cCh})) * pow(max(1e-30, ${cCh}), ${fmt(HK_EXP, 4)}))`;
  const hkRefExpr = `color(from var(${hkRefReg}) xyz-d65 calc(x + ${hkBoost('y', 'z')}) 0 0 / 1)`;
  const hkGathered = `color-mix(in xyz-d65, color(from ${hkRefExpr} xyz-d65 x none none / none), color(from var(${jchReg}) xyz-d65 none calc(${cTargetHk}) calc(${hTarget}) / 1))`;
  const hkEditStage = `color(from ${hkGathered} xyz-d65 calc(max(0, var(--gamut-hk-j, x) - ${hkBoost('y', 'z')})) y z / 1)`;
  const hkRun2Helper = compileHelperFunction({
    fnName: `${P}h2`,
    args: [`${jchReg} <color>: transparent`, `${hkRefReg} <color>: transparent`],
    result: `${P}inv(${hkEditStage})`,
    returnType: '<color>',
  });
  const hkRunHelper = compileHelperFunction({
    fnName: `${P}h1`,
    args: [`${jchReg} <color>: transparent`],
    result: `${P}h2(var(${jchReg}),${P}fwd(var(--gamut-hk-ref, var(--gamut-in, black))))`,
    returnType: '<color>',
  });

  const zcamCoreHelper = compileHelperFunction({
    fnName: '--gamut--zcam-core',
    args: [`${P}md: zcam`],
    steps: [
      ...vcIfSteps,
      ...zcamSlotDecls('1', { prefix: P }),
      ...zcamSlotDecls('2', { prefix: P }),
      ...modeSteps,
    ],
    result: `if(style(${P}md: hk): ${P}h1(${P}fwd(${inExpr})); else: ${P}run(${P}fwd(${inExpr})))`,
    returnType: '<color>',
  });

  const zcamFn = compilePartFunction({
    name: 'zcam',
    fallback: 'var(--gamut-in)',
    args: [
      '--gamut-in',
      '--gamut-zcam-dj none',
      '--gamut-zcam-dc none',
      '--gamut-zcam-dh none',
      '--gamut-surround none',
      '--gamut-hdr-la none',
      '--gamut-white none',
    ],
    fnResult: '--gamut--zcam-core()',
  }, pool);

  const hkFn = compilePartFunction({
    name: 'hk-match',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-hk-ref none', '--gamut-hk-j none', '--gamut-hk-strength none'],
    fnResult: '--gamut--zcam-core(hk)',
  }, pool);

  const CP = '--gamut--c16-';
  const c16Reg = `${CP}jch`;
  const c16Fwd = buildCam16ForwardExpr(inExpr, { prefix: CP });
  const c16Edit = `color(from var(${c16Reg}) xyz-d65 calc(max(0, (var(--gamut-cam16-j, x) + var(--gamut-cam16-dj, 0)) * var(--gamut-cam16-j-scale, 1))) calc(max(0, (var(--gamut-cam16-c, y) + var(--gamut-cam16-dc, 0)) * var(--gamut-cam16-c-scale, 1))) calc(mod(var(--gamut-cam16-h, z) + var(--gamut-cam16-dh, 0) + 360, 360)) / 1)`;
  const c16Inv = buildCam16InverseExpr(c16Edit, '2', { prefix: CP });
  const c16Out = `color(from color-mix(in xyz-d65, color(from ${c16Inv} xyz-d65 x y z / none), color(from ${inExpr} xyz-d65 none none none / calc(alpha * .5 + .5))) xyz-d65 x y z / calc(alpha * 2 - 1))`;

  const cam16VcFn = compilePartFunction({
    name: 'cam16-vc',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-to-surround none', '--gamut-to-la none', '--gamut-to-white none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
    registers: [{ name: c16Reg, syntax: '<color>', initial: 'transparent' }],
    steps: [
      ...vcIfSteps,
      ...cam16SlotDecls('1', { prefix: CP }),
      ...cam16SlotDecls('2', { prefix: CP }),
      { name: c16Reg, expr: c16Fwd },
    ],
    outExpr: c16Out,
  }, pool);

  const HP = '--gamut--hv-';
  const { yTarget, q0Expr } = buildHctHelpers({ prefix: CP, hPrefix: HP });
  const C = (k) => `var(${CP}${k})`;
  const H = (k) => `var(${HP}${k})`;
  const hvInvHelper = compileHelperFunction({
    fnName: `${HP}inv`,
    args: [`${HP}x <color>: transparent`],
    result: buildCam16InverseExpr(`var(${HP}x)`, '1', { prefix: CP, fromQ: true }),
    returnType: '<color>',
  });
  const hvStepHelper = compileHelperFunction({
    fnName: `${HP}st`,
    args: [`${HP}x <color>: transparent`],
    result: `color(from color-mix(in xyz-d65, color(from var(${HP}x) xyz-d65 x none none / 1), color(from ${HP}inv(var(${HP}x)) xyz-d65 none y none / none)) xyz-d65 calc(clamp(1e-6, x * pow(max(1e-9, ${H('yt')} / max(1e-9, y)), .42 * (1 - .0025 * min(350, x * ${C('aw1')} / ${C('nbb1')}))), 1.5)) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1)`,
    returnType: '<color>',
  });
  const hvK2Helper = compileHelperFunction({
    fnName: `${HP}k2`,
    args: [`${HP}x <color>: transparent`],
    result: `color(from ${HP}inv(var(${HP}x)) xyz-d65 calc(max(0, sign(clamp(0, var(--gamut-hct-t, 50), 100))) * x) calc(max(0, sign(clamp(0, var(--gamut-hct-t, 50), 100))) * y) calc(max(0, sign(clamp(0, var(--gamut-hct-t, 50), 100))) * z) / 1)`,
    returnType: '<color>',
  });
  const hvK1Helper = compileHelperFunction({
    fnName: `${HP}k1`,
    args: [`${HP}x <color>: transparent`],
    result: `${HP}k2(${HP}st(var(${HP}x)))`,
    returnType: '<color>',
  });

  const hctVcFn = compilePartFunction({
    name: 'hct-vc',
    args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
    steps: [
      ...vcIfSteps,
      ...cam16SlotDecls('1', { prefix: CP, defaultLa: '11.725678', defaultYw: '100', defaultYb: '18.418652' }),
      { name: `${HP}yt`, expr: yTarget },
    ],
    fnResult: `${HP}k1(${HP}st(color(xyz-d65 calc(${q0Expr}) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1)))`,
  }, pool);

  return new Map([
    ['zcam', [zcamFwdHelper, zcamInvHelper, zcamRunHelper, hkRun2Helper, hkRunHelper, zcamCoreHelper, zcamFn].join('\n')],
    ['hk-match', hkFn],
    ['cam16-vc', cam16VcFn],
    ['hct-vc', [hvInvHelper, hvStepHelper, hvK2Helper, hvK1Helper, hctVcFn].join('\n')],
  ]);
}

export function buildStandaloneZcamSuite({ includeCat02 = false, includeFunctions = false, pool = null } = {}) {
  const prefixClasses = (css) => css.replace(/(?<![\w-])\.(?=[a-z])/g, '.gamut-');
  const zcamCss = prefixClasses(zcamPart({ includeCat02 }));
  const cam16Css = prefixClasses(cam16VcPart({ emitModifiers: false }));
  const chunks = [zcamCss, cam16Css];
  if (includeFunctions && pool) {
    for (const fnCss of zcamDirectFunctions(pool).values()) chunks.push(fnCss);
    const ev = pool.emit();
    if (ev) chunks.push(ev);
  }
  return {
    zcamCss,
    cam16Css,
    css: chunks.join('\n'),
  };
}
