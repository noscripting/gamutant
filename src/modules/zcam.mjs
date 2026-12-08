// Zero-child direct-<color> ZCAM (Safdar et al. 2021) + Viewing-Condition CIECAM16 / HCT
// + Automatic Dark-Mode Appearance Compensation + Helmholtz-Kohlrausch (H-K) Synthesis.
//
// 0 child DOM elements, 0 @container bit queries, 0 <number> @property registers,
// 0 @font-face, 0 resting animations, full Chrome 158 + WebKit 26.4 + Firefox 161 parity.
//
// Parts & @functions exported:
//   .zcam / --gamut-zcam()             Direct-<color> forward + edit + viewing-condition transfer + inverse ZCAM (1 <color> reg)
//   .surround / --gamut-surround()     Alias of .zcam for viewing-condition-to-viewing-condition appearance transfer
//   .dark-adapt                        Automatic @media (prefers-color-scheme: dark) Bartleson-Breneman + Hunt compensation (0 extra regs)
//   .hk-match / --gamut-hk-match()     Closed-form Helmholtz-Kohlrausch (Hellwig-Fairchild 2022) equal-brightness synthesis (+1 <color> reg)
//   .cam16-vc / --gamut-cam16-vc()     Viewing-condition-aware CIECAM16 forward + edit + transfer + inverse (+1 <color> reg)
//   .hct-vc / --gamut-hct-vc()         Viewing-condition-aware Material HCT (H, C, T under live surround / La / white) (+3 <color> regs)

import { CAT02, D65, ILLUMINANT_A, M16, SURROUNDS, inv, mmul, mul, JZAZBZ, ST2084_PQ } from './color-constants.mjs';
import { IF_SUPPORTS, noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction, selectIf } from './part-ir.mjs';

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
// Partial-fraction PQ identity: (c1 + c2*t)/(1 + c3*t) = PQ_A - PQ_B/(1 + c3*t) -> reads t ONCE per channel.
const PQ_A = PQ_C2 / PQ_C3;
const PQ_B = PQ_C2 / PQ_C3 - PQ_C1;

// Hellwig & Fairchild (2022) Color Res. Appl. 47(5) Eq. 12 Helmholtz-Kohlrausch hue factor.
// Calibrated for ZCAM chroma scale (k_HK = 1.65 so sRGB primaries match CAM16-HK magnitude).
export const HK_ZCAM_K = 1.65;
export const HK_EXP = 0.587;

// CAM16 inverse opponent -> compressed cones matrix (Li et al. 2017 Appendix A).
const CAM16_INV_OPP = [
  [460 / 1403, 451 / 1403, 288 / 1403],
  [460 / 1403, -891 / 1403, -261 / 1403],
  [460 / 1403, -220 / 1403, -6300 / 1403],
];
const CAM16_K = (3.05 * 460) / 1403;
const CAM16_DN_COS = (3.05 * 220) / 1403;
const CAM16_DN_SIN = (-27 + 1.05 * 6300) / 1403;
const CAM16_RAD2DEG = 2 / DEG; // 114.591559026 deg

const fmt = (x, p = 8) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-14) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(12).replace(/0+$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};

const dotExpr = (row, vec, p = 8) => row
  .map((k, i) => `${fmt(k, p)} * ${vec[i]}`)
  .join(' + ')
  .replace(/\+ -/g, '- ');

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

// ---- Shared Viewing-Condition CSS Block (0 @property, shared by all 6 parts) ----
const VC_P = '--gamut--vc-';
const vv = (k) => `var(${VC_P}${k})`;

const SURROUND_KEYS = Object.keys(ZCAM_SURROUNDS);
const WHITE_KEYS = Object.keys(ZCAM_WHITES);

function surroundDecls(slot, key) {
  const s = ZCAM_SURROUNDS[key];
  return [
    { name: `${VC_P}fs${slot}`, expr: fmt(s.c, 4) },
    { name: `${VC_P}f${slot}`, expr: fmt(s.F, 4) },
    { name: `${VC_P}nc${slot}`, expr: fmt(s.Nc, 4) },
  ];
}
function whiteDecls(slot, key) {
  const w = ZCAM_WHITES[key];
  return [
    { name: `${VC_P}wx${slot}`, expr: fmt(w[0], 8) },
    { name: `${VC_P}wz${slot}`, expr: fmt(w[2], 8) },
  ];
}

export const VC_SHARED_SELECTORS = '.zcam, .surround, .dark-adapt, .hk-match, .cam16-vc, .hct-vc';

export function viewingConditionBlocks(selector = VC_SHARED_SELECTORS, { emitModifiers = true } = {}) {
  return [
    // 1. Ancestor @container style() queries (all 3 engines)
    ...SURROUND_KEYS.filter((k) => k !== 'average').map((k) => ({
      at: `@container style(--gamut-surround: ${k})`,
      rules: [{ selector, decls: surroundDecls('1', k) }],
    })),
    ...SURROUND_KEYS.map((k) => ({
      at: `@container style(--gamut-to-surround: ${k})`,
      rules: [{ selector, decls: surroundDecls('2', k) }],
    })),
    ...WHITE_KEYS.filter((k) => k !== 'd65').map((k) => ({
      at: `@container style(--gamut-white: ${k})`,
      rules: [{ selector, decls: whiteDecls('1', k) }],
    })),
    ...WHITE_KEYS.map((k) => ({
      at: `@container style(--gamut-to-white: ${k})`,
      rules: [{ selector, decls: whiteDecls('2', k) }],
    })),
    // 2. Chrome inline if() so setting --gamut-surround / --gamut-white directly on the element also works
    {
      at: IF_SUPPORTS,
      rules: [{
        selector,
        decls: [
          { name: `${VC_P}fs1`, expr: selectIf('--gamut-surround', SURROUND_KEYS.map((k) => [k, fmt(ZCAM_SURROUNDS[k].c, 4)]), 'average') },
          { name: `${VC_P}f1`, expr: selectIf('--gamut-surround', SURROUND_KEYS.map((k) => [k, fmt(ZCAM_SURROUNDS[k].F, 4)]), 'average') },
          { name: `${VC_P}nc1`, expr: selectIf('--gamut-surround', SURROUND_KEYS.map((k) => [k, fmt(ZCAM_SURROUNDS[k].Nc, 4)]), 'average') },
          { name: `${VC_P}wx1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][0], 8)]), 'd65') },
          { name: `${VC_P}wz1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][2], 8)]), 'd65') },
          {
            name: `${VC_P}fs2`,
            expr: `if(${SURROUND_KEYS.map((k) => `style(--gamut-to-surround: ${k}): ${fmt(ZCAM_SURROUNDS[k].c, 4)}`).join('; ')}; else: ${vv('fs1')})`,
          },
          {
            name: `${VC_P}f2`,
            expr: `if(${SURROUND_KEYS.map((k) => `style(--gamut-to-surround: ${k}): ${fmt(ZCAM_SURROUNDS[k].F, 4)}`).join('; ')}; else: ${vv('f1')})`,
          },
          {
            name: `${VC_P}nc2`,
            expr: `if(${SURROUND_KEYS.map((k) => `style(--gamut-to-surround: ${k}): ${fmt(ZCAM_SURROUNDS[k].Nc, 4)}`).join('; ')}; else: ${vv('nc1')})`,
          },
          {
            name: `${VC_P}wx2`,
            expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][0], 8)}`).join('; ')}; else: var(--gamut-white-x, ${vv('wx1')}))`,
          },
          {
            name: `${VC_P}wz2`,
            expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][2], 8)}`).join('; ')}; else: var(--gamut-white-z, ${vv('wz1')}))`,
          },
        ],
      }],
    },
    // 3. Direct single-class modifiers (0 ancestors required, override both @container and if() in all 3 engines)
    ...(emitModifiers ? [
      ...SURROUND_KEYS.flatMap((k) => [
        { selector: `.surround-${k}`, decls: surroundDecls('1', k) },
        { selector: `.to-${k}`, decls: surroundDecls('2', k) },
      ]),
      ...WHITE_KEYS.flatMap((k) => [
        { selector: `.white-${k}`, decls: whiteDecls('1', k) },
        { selector: `.to-${k}`, decls: whiteDecls('2', k) },
      ]),
    ] : []),
  ];
}

// ---- CSS Math Helpers (radians as bare <number> for cos/sin to avoid WebKit Q1 deg-as-rad bug) ----
const DEG_TO_RAD = fmt(DEG, 10);
const RAD_TO_DEG = fmt(1 / DEG, 10);
const pqEncCss = (ch) => `exp(${fmt(RHO, 9)} * log(${fmt(PQ_A, 10)} - ${fmt(PQ_B, 10)} / (1 + ${fmt(PQ_C3, 8)} * exp(${fmt(PQ_M1, 10)} * log(max(1e-30, ${ch}) / 10000)))))`;
const pqDecStage1 = (ch) => `exp(${fmt(INV_RHO, 10)} * log(max(1e-30, ${ch})))`;
const pqDecStage2 = (ch, yw) => `10000 / ${yw} * exp(${fmt(INV_M1, 10)} * log(max(1e-30, max(0, ${ch} - ${fmt(PQ_C1, 8)}) / max(1e-15, ${fmt(PQ_C2, 8)} - ${fmt(PQ_C3, 8)} * ${ch}))))`;
const eccZcamCss = (hDeg) => `exp(.068 * log(1.015 + cos((${hDeg} + 89.038) * ${DEG_TO_RAD})))`;
const hkFactorCss = (hDeg) => `(-.16 * sin(${hDeg} * ${DEG_TO_RAD}) + .132 * cos(${hDeg} * ${DEG_TO_RAD}) - .405 * sin(${hDeg} * ${fmt(2 * DEG, 10)}) + .08 * cos(${hDeg} * ${fmt(2 * DEG, 10)}) + .792)`;

// Build unregistered ZCAM viewing-condition scalar declarations for slot `s` (1 = source, 2 = destination).
// Packs (Iw, n, Qw, kC, g0, g1, g2) in 0 @property registers!
function zcamSlotDecls(s, { basis = M16, prefix = '--gamut--zc-' } = {}) {
  const Z = (k) => `var(${prefix}${k})`;
  const ywIn = s === '1'
    ? 'max(1e-6, var(--gamut-hdr-white-nits, 203))'
    : `max(1e-6, var(--gamut-to-white-nits, ${Z('yw1')}))`;
  const laIn = s === '1'
    ? 'max(1e-6, var(--gamut-hdr-la, 100))'
    : `max(1e-6, var(--gamut-to-la, ${Z('la1')}))`;
  const ybIn = s === '1'
    ? `max(1e-6, var(--gamut-hdr-background, calc(${Z('yw1')} * .2)))`
    : `max(1e-6, var(--gamut-to-background, calc(${Z('yw2')} * (${Z('yb1')} / ${Z('yw1')}))))`;
  const wx = s === '1' ? `var(--gamut-white-x, ${vv('wx1')})` : `var(--gamut-to-white-x, ${vv('wx2')})`;
  const wz = s === '1' ? `var(--gamut-white-z, ${vv('wz1')})` : `var(--gamut-to-white-z, ${vv('wz2')})`;
  const fs = vv(`fs${s}`);
  const f = vv(`f${s}`);
  const mt = mul(basis, D65_TARGET);
  const c1w = `(${fmt(CONE[1][0], 8)} * ${wx} + ${fmt(CONE[1][1], 8)} + ${fmt(CONE[1][2], 8)} * ${wz})`;

  const decls = [
    { name: `${prefix}yw${s}`, expr: ywIn },
    { name: `${prefix}la${s}`, expr: laIn },
    { name: `${prefix}yb${s}`, expr: ybIn },
    { name: `${prefix}D${s}`, expr: `(${f} * (1 - exp((-42 - ${Z(`la${s}`)}) / 92) / 3.6))` },
    { name: `${prefix}fb${s}`, expr: `sqrt(${Z(`yb${s}`)} / ${Z(`yw${s}`)})` },
    { name: `${prefix}fl${s}`, expr: `(.171 * exp(log(${Z(`la${s}`)}) / 3) * (1 - exp(-48 * ${Z(`la${s}`)} / 9)))` },
    { name: `${prefix}n${s}`, expr: `(1.6 * ${fs} / exp(.12 * log(${Z(`fb${s}`)})))` },
    { name: `${prefix}iw${s}`, expr: `(${pqEncCss(`(${Z(`yw${s}`)} * ${c1w})`)} - ${fmt(PQ_EPS, 10)})` },
    { name: `${prefix}qw${s}`, expr: `(2700 * exp(2.2 * log(${fs})) * sqrt(${Z(`fb${s}`)}) * exp(.2 * log(${Z(`fl${s}`)})) * exp(${Z(`n${s}`)} * log(${Z(`iw${s}`)})))` },
    // Exact F_L-cancelled chroma coefficient: kC = 100 * Cf / Qw = 100 / (27 * fs^2.2 * fb^0.6 * Iw^(0.78 + n))
    { name: `${prefix}kc${s}`, expr: `(100 / (27 * exp(2.2 * log(${fs})) * exp(.6 * log(${Z(`fb${s}`)})) * exp((.78 + ${Z(`n${s}`)}) * log(${Z(`iw${s}`)}))))` },
  ];
  for (let i = 0; i < 3; i++) {
    const mw = `(${fmt(basis[i][0], 8)} * ${wx} + ${fmt(basis[i][1], 8)} + ${fmt(basis[i][2], 8)} * ${wz})`;
    decls.push({ name: `${prefix}g${s}_${i}`, expr: `(1 - ${Z(`D${s}`)} + ${Z(`D${s}`)} * ${fmt(mt[i], 8)} / ${mw})` });
  }
  return decls;
}

// Build forward ZCAM color(from src ...) expression -> color(xyz-d65 J C h / 1).
function buildZcamForwardExpr(srcExpr, { prefix = '--gamut--zc-', basis = M16 } = {}) {
  const Z = (k) => `var(${prefix}${k})`;
  const cmInv = basis === CAT02 ? CONE_CAT02INV : CONE_M16INV;
  const s1 = `color(from ${srcExpr} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(basis[i], ['x', 'y', 'z'])}) * ${Z(`g1_${i}`)})`).join(' ')} / 1)`;
  const s2 = `color(from ${s1} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(cmInv[i], ['x', 'y', 'z'])}) * ${Z('yw1')})`).join(' ')} / 1)`;
  const s3 = `color(from ${s2} xyz-d65 calc(${pqEncCss('x')}) calc(${pqEncCss('y')}) calc(${pqEncCss('z')}) / 1)`;
  // Subtract G' from R' and B' directly so neutral greys yield exact a_z = b_z = 0 even in float32.
  const s4 = `color(from ${s3} xyz-d65 calc(max(0, y - ${fmt(PQ_EPS, 10)})) calc(3.524 * (x - y) + .542708 * (z - y)) calc(.199076 * (x - y) - 1.295875 * (z - y)) / 1)`;
  const jExpr = `max(0, sign(x)) * 100 * exp(${Z('n1')} * log(max(1e-30, x) / ${Z('iw1')}))`;
  const hExpr = `max(0, sign(hypot(y, z))) * mod(atan2(z, y) / 1rad * ${RAD_TO_DEG} + 360, 360)`;
  const s5 = `color(from ${s4} xyz-d65 calc(${jExpr}) calc(hypot(y, z)) calc(${hExpr}) / 1)`;
  const cExpr = `max(0, sign(y)) * ${Z('kc1')} * exp(.74 * log(max(1e-30, y))) * ${eccZcamCss('z')}`;
  return `color(from ${s5} xyz-d65 x calc(${cExpr}) z / 1)`;
}

// Build inverse ZCAM color(from jchTarget ...) -> color(xyz-d65 X Y Z / <source-alpha>).
function buildZcamInverseExpr(jchExpr, inAlphaExpr, { prefix = '--gamut--zc-', basis = M16 } = {}) {
  const Z = (k) => `var(${prefix}${k})`;
  const mConeInv = basis === CAT02 ? CAT02_CONEINV : M16_CONEINV;
  const bInv = basis === CAT02 ? CAT02_INV : M16_INV;
  const izOut = `max(0, sign(x)) * ${Z('iw2')} * exp(log(max(1e-30, x / 100)) / ${Z('n2')}) + ${fmt(PQ_EPS, 10)}`;
  const radOut = `max(0, sign(y)) * exp(log(max(1e-30, y / (${Z('kc2')} * ${eccZcamCss('z')}))) / .74)`;
  const s1 = `color(from ${jchExpr} xyz-d65 calc(${izOut}) calc(${radOut}) z / calc(max(0, sign(max(x, y)))))`;
  const s2 = `color(from ${s1} xyz-d65 x calc(y * cos(z * ${DEG_TO_RAD})) calc(y * sin(z * ${DEG_TO_RAD})) / alpha)`;
  const s3 = `color(from ${s2} xyz-d65 ${[0, 1, 2].map((i) => `calc(${dotExpr(OPP_INV[i], ['x', 'y', 'z'])})`).join(' ')} / alpha)`;
  const s4 = `color(from ${s3} xyz-d65 calc(${pqDecStage1('x')}) calc(${pqDecStage1('y')}) calc(${pqDecStage1('z')}) / alpha)`;
  const s5 = `color(from ${s4} xyz-d65 calc(${pqDecStage2('x', Z('yw2'))}) calc(${pqDecStage2('y', Z('yw2'))}) calc(${pqDecStage2('z', Z('yw2'))}) / alpha)`;
  const s6 = `color(from ${s5} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(mConeInv[i], ['x', 'y', 'z'])}) / ${Z(`g2_${i}`)})`).join(' ')} / alpha)`;
  const xyzOut = `color(from ${s6} xyz-d65 ${[0, 1, 2].map((i) => `calc(alpha * (${dotExpr(bInv[i], ['x', 'y', 'z'])}))`).join(' ')} / none)`;
  // Preserve exact source alpha even when alpha = 0 (mapped through [0.5, 1] so color-mix never zeroes channels).
  return `color(from color-mix(in xyz-d65, ${xyzOut}, color(from ${inAlphaExpr} xyz-d65 none none none / calc(alpha * .5 + .5))) xyz-d65 x y z / calc(alpha * 2 - 1))`;
}

// ---- 1. Core Direct-<color> ZCAM + Surround + Dark-Adapt + H-K Match ----
export function zcamPart({ includeCat02 = false } = {}) {
  const P = '--gamut--zc-';
  const Z = (k) => `var(${P}${k})`;
  const inExpr = 'var(--gamut--zc-in)';
  const jchReg = `${P}jch`;
  const hkRefReg = '--gamut--hk-r';

  // Target (J, C, h) with optional live overrides, Hunt/Stevens Qw ratio, and additive/multiplicative edits.
  const jTarget = `max(0, (var(--gamut-zcam-j, x) * ${Z('qj')} + var(--gamut-zcam-dj, 0)) * var(--gamut-zcam-j-scale, 1))`;
  const cTarget = `max(0, (var(--gamut-zcam-c, y) * ${Z('qc')} + var(--gamut-zcam-dc, 0)) * var(--gamut-zcam-c-scale, 1))`;
  const hTarget = 'mod(var(--gamut-zcam-h, z) + var(--gamut-zcam-dh, 0) + 360, 360)';
  const editStage = `color(from var(${jchReg}) xyz-d65 calc(${jTarget}) calc(${cTarget}) calc(${hTarget}) / 1)`;

  // Follow-Up #2: Closed-form Helmholtz-Kohlrausch (H-K) brightness-matched target (J, C, h).
  // Reference color -> forward ZCAM -> J_HK(ref) = J + k_HK * strength * f1(h) * C^0.587 stored in --gamut--hk-r (x).
  const hkStrength = 'var(--gamut-hk-strength, 1)';
  const hkBoost = (cCh, hCh) => `(${fmt(HK_ZCAM_K, 4)} * ${hkStrength} * ${hkFactorCss(hCh)} * max(0, sign(${cCh})) * exp(${fmt(HK_EXP, 4)} * log(max(1e-30, ${cCh}))))`;
  const hkRefFwd = buildZcamForwardExpr('var(--gamut-hk-ref, var(--gamut--zc-in))', { prefix: P });
  const hkRefExpr = `color(from ${hkRefFwd} xyz-d65 calc(x + ${hkBoost('y', 'z')}) 0 0 / 1)`;
  const hkGathered = `color-mix(in xyz-d65, color(from var(${hkRefReg}) xyz-d65 x none none / none), color(from var(${jchReg}) xyz-d65 none calc(${cTarget}) calc(${hTarget}) / 1))`;
  const hkEditStage = `color(from ${hkGathered} xyz-d65 calc(max(0, var(--gamut-hk-j, x) - ${hkBoost('y', 'z')})) y z / 1)`;

  // Compact VC barrier: pack (100*Iw1, n1, Qw1) and (100*Iw2, n2, Qw2)? Not even needed for ZCAM —
  // unregistered scalar expansion is < 6 KB, keeping 100% Float64 VC precision with 0 <number> regs!
  const zcamBaseDecls = [
    ...surroundDecls('1', 'average'),
    ...whiteDecls('1', 'd65'),
    { name: `${VC_P}fs2`, expr: vv('fs1') },
    { name: `${VC_P}f2`, expr: vv('f1') },
    { name: `${VC_P}nc2`, expr: vv('nc1') },
    { name: `${VC_P}wx2`, expr: `var(--gamut-white-x, ${vv('wx1')})` },
    { name: `${VC_P}wz2`, expr: `var(--gamut-white-z, ${vv('wz1')})` },
    ...zcamSlotDecls('1', { prefix: P }),
    ...zcamSlotDecls('2', { prefix: P }),
    { name: `${P}qj`, expr: '1' },
    { name: `${P}qc`, expr: '1' },
    { name: jchReg, expr: buildZcamForwardExpr(inExpr, { prefix: P }) },
    { name: '--gamut-zcam-jch', expr: `var(${jchReg})` },
    { name: '--gamut-out', expr: buildZcamInverseExpr(editStage, inExpr, { prefix: P }) },
  ];

  // Follow-Up #1: Automatic Dark-Mode Perceptual Appearance Compensation (.dark-adapt)
  const darkAdaptDecls = [
    ...surroundDecls('2', 'dark'),
    { name: `${P}la2`, expr: 'max(1e-6, var(--gamut-dark-la, 15))' },
    { name: `${P}yb2`, expr: `max(1e-6, var(--gamut-dark-background, calc(${Z('yw2')} * .1)))` },
    // Match J_z + M_z (Hunt colorfulness + Bartleson-Breneman contrast while keeping media white at J=100)
    { name: `${P}qc`, expr: `(${Z('qw1')} / ${Z('qw2')})` },
  ];

  const blocks = [
    ...viewingConditionBlocks('.zcam, .surround, .dark-adapt, .hk-match'),
    // Transfer intent modifiers: Hunt (J, M, h) & Absolute Hunt+Stevens (Q, M, h)
    {
      at: '@container style(--gamut-zcam-mode: hunt)',
      rules: [{ selector: '.zcam, .surround', decls: [{ name: `${P}qc`, expr: `(${Z('qw1')} / ${Z('qw2')})` }] }],
    },
    {
      at: '@container style(--gamut-zcam-mode: absolute)',
      rules: [{
        selector: '.zcam, .surround',
        decls: [
          { name: `${P}qj`, expr: `(${Z('qw1')} / ${Z('qw2')})` },
          { name: `${P}qc`, expr: `(${Z('qw1')} / ${Z('qw2')})` },
        ],
      }],
    },
    { selector: '.zcam-hunt', decls: [{ name: `${P}qc`, expr: `(${Z('qw1')} / ${Z('qw2')})` }] },
    {
      selector: '.zcam-absolute',
      decls: [
        { name: `${P}qj`, expr: `(${Z('qw1')} / ${Z('qw2')})` },
        { name: `${P}qc`, expr: `(${Z('qw1')} / ${Z('qw2')})` },
      ],
    },
    // Automatic dark-mode compensation via prefers-color-scheme: dark (and explicit .dark-adapt-on toggle)
    {
      at: '@media (prefers-color-scheme: dark)',
      rules: [{ selector: '.dark-adapt', decls: darkAdaptDecls }],
    },
    { selector: '.dark-adapt-on', decls: darkAdaptDecls },
    { selector: '.dark-adapt-dim', decls: surroundDecls('2', 'dim') },
    { selector: '.dark-adapt-relative', decls: [{ name: `${P}qc`, expr: '1' }] },
  ];

  if (includeCat02) {
    blocks.push({
      selector: '.zcam-cat02',
      decls: [
        ...zcamSlotDecls('1', { basis: CAT02, prefix: P }).filter((d) => d.name.startsWith(`${P}g1_`)),
        ...zcamSlotDecls('2', { basis: CAT02, prefix: P }).filter((d) => d.name.startsWith(`${P}g2_`)),
        { name: jchReg, expr: buildZcamForwardExpr(inExpr, { prefix: P, basis: CAT02 }) },
        { name: '--gamut-out', expr: buildZcamInverseExpr(editStage, inExpr, { prefix: P, basis: CAT02 }) },
      ],
    });
  }

  return `${noneHueGuardCss('.zcam, .surround, .dark-adapt, .hk-match', { prop: '--gamut--zc-in', prefix: '--gamut--zcq-' })}\n${compileFamilyClass({
    doc: `/* Direct-<color> ZCAM (Safdar et al. 2021) + Surround Transfer + Auto Dark-Mode + H-K Brightness Match.
   0 children, 0 @container bit queries, 0 <number> @property registers, 1–2 <color> registers. */`,
    registers: [
      { name: jchReg, syntax: '<color>', initial: 'transparent' },
      { name: hkRefReg, syntax: '<color>', initial: 'transparent' },
    ],
    rules: [
      { selector: '.zcam, .surround, .dark-adapt, .hk-match', decls: zcamBaseDecls },
      {
        selector: '.hk-match',
        decls: [
          { name: hkRefReg, expr: hkRefExpr },
          { name: '--gamut-out', expr: buildZcamInverseExpr(hkEditStage, inExpr, { prefix: P }) },
        ],
      },
    ],
    blocks,
  })}`;
}

// ---- 2. Viewing-Condition-Aware CIECAM16 (.cam16-vc) & HCT (.hct-vc) ----
function cam16SlotDecls(s, { prefix = '--gamut--c16-', defaultLa = '31.830989', defaultYw = '100', defaultYb = '20' } = {}) {
  const C = (k) => `var(${prefix}${k})`;
  const ywIn = s === '1'
    ? `max(1e-6, var(--gamut-hdr-white-nits, ${defaultYw}))`
    : `max(1e-6, var(--gamut-to-white-nits, ${C('yw1')}))`;
  const laIn = s === '1'
    ? `max(1e-6, var(--gamut-hdr-la, ${defaultLa}))`
    : `max(1e-6, var(--gamut-to-la, ${C('la1')}))`;
  const ybIn = s === '1'
    ? `max(1e-6, var(--gamut-hdr-background, ${defaultYb}))`
    : `max(1e-6, var(--gamut-to-background, calc(${C('yw2')} * (${C('yb1')} / ${C('yw1')}))))`;
  const wx = s === '1' ? `var(--gamut-white-x, ${vv('wx1')})` : `var(--gamut-to-white-x, ${vv('wx2')})`;
  const wz = s === '1' ? `var(--gamut-white-z, ${vv('wz1')})` : `var(--gamut-to-white-z, ${vv('wz2')})`;
  const fs = vv(`fs${s}`);
  const f = vv(`f${s}`);
  const nc = vv(`nc${s}`);

  const decls = [
    { name: `${prefix}yw${s}`, expr: ywIn },
    { name: `${prefix}la${s}`, expr: laIn },
    { name: `${prefix}yb${s}`, expr: ybIn },
    { name: `${prefix}D${s}`, expr: `clamp(0, ${f} * (1 - exp((-42 - ${C(`la${s}`)}) / 92) / 3.6), 1)` },
    { name: `${prefix}k4_${s}`, expr: `(1 / ((5 * ${C(`la${s}`)} + 1) * (5 * ${C(`la${s}`)} + 1) * (5 * ${C(`la${s}`)} + 1) * (5 * ${C(`la${s}`)} + 1)))` },
    { name: `${prefix}fl${s}`, expr: `(${C(`k4_${s}`)} * ${C(`la${s}`)} + .1 * (1 - ${C(`k4_${s}`)}) * (1 - ${C(`k4_${s}`)}) * exp(log(5 * ${C(`la${s}`)}) / 3))` },
    { name: `${prefix}n${s}`, expr: `(${C(`yb${s}`)} / ${C(`yw${s}`)})` },
    { name: `${prefix}cz${s}`, expr: `(${fs} * (1.48 + sqrt(${C(`n${s}`)})))` },
    { name: `${prefix}nbb${s}`, expr: `(.725 / exp(.2 * log(${C(`n${s}`)})))` },
    { name: `${prefix}k73_${s}`, expr: `exp(.73 * log(max(1e-9, 1.64 - exp(${C(`n${s}`)} * log(.29)))))` },
    { name: `${prefix}p1_${s}`, expr: `(${fmt(50000 / 13, 8)} * ${nc} * ${C(`nbb${s}`)})` },
  ];
  const awTerms = [];
  for (let i = 0; i < 3; i++) {
    const mw = `(${fmt(M16[i][0], 8)} * ${wx} + ${fmt(M16[i][1], 8)} + ${fmt(M16[i][2], 8)} * ${wz})`;
    decls.push({ name: `${prefix}mw${s}_${i}`, expr: mw });
    decls.push({ name: `${prefix}d${s}_${i}`, expr: `(${C(`D${s}`)} / ${C(`mw${s}_${i}`)} + 1 - ${C(`D${s}`)})` });
    // Compressed white response: 400 / (1 + 27.13 * (FL * (D + (1-D)*mw))^-0.42)
    const wIn = `(${C(`fl${s}`)} * (${C(`D${s}`)} + (1 - ${C(`D${s}`)}) * ${C(`mw${s}_${i}`)}))`;
    const awCh = `(400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, ${wIn})))))`;
    awTerms.push(i === 0 ? `2 * ${awCh}` : i === 1 ? awCh : `.05 * ${awCh}`);
  }
  decls.push({ name: `${prefix}aw${s}`, expr: `((${awTerms.join(' + ')}) * ${C(`nbb${s}`)})` });
  return decls;
}

// Inverse CIECAM16 from a color(xyz-d65 J C h / 1) -> color(xyz-d65 X Y Z / 1).
function buildCam16InverseExpr(jchExpr, slot = '2', { prefix = '--gamut--c16-' } = {}) {
  const C = (k) => `var(${prefix}${k})`;
  const p2Expr = `max(0, sign(x)) * ${C(`aw${slot}`)} * exp(log(max(1e-30, x / 100)) / ${C(`cz${slot}`)}) / ${C(`nbb${slot}`)} + .305`;
  const tExpr = `max(0, sign(y)) * max(0, sign(x)) * exp(log(max(1e-30, y / max(1e-12, sqrt(max(1e-12, x / 100)) * ${C(`k73_${slot}`)}))) / .9)`;
  const s1 = `color(from ${jchExpr} xyz-d65 calc(${p2Expr}) calc(${tExpr}) z / calc(max(0, sign(max(x, y)))))`;
  const et = `((cos((z + ${fmt(CAM16_RAD2DEG, 8)}) * ${DEG_TO_RAD}) + 3.8) / 4)`;
  const dn = `(${C(`p1_${slot}`)} * ${et} + y * (${fmt(CAM16_DN_COS, 8)} * cos(z * ${DEG_TO_RAD}) + ${fmt(CAM16_DN_SIN, 8)} * sin(z * ${DEG_TO_RAD})))`;
  const aExpr = `${fmt(CAM16_K, 8)} * x * y * cos(z * ${DEG_TO_RAD}) / ${dn}`;
  const bExpr = `${fmt(CAM16_K, 8)} * x * y * sin(z * ${DEG_TO_RAD}) / ${dn}`;
  const s2 = `color(from ${s1} xyz-d65 x calc(${aExpr}) calc(${bExpr}) / alpha)`;
  const s3 = `color(from ${s2} xyz-d65 ${[0, 1, 2].map((i) => `calc(${dotExpr(CAM16_INV_OPP[i], ['x', 'y', 'z'])})`).join(' ')} / alpha)`;
  const uncomp = (ch, i) => `sign(${ch} - .1) * exp(log(max(1e-30, 27.13 * abs(${ch} - .1) / max(1e-9, 400 - abs(${ch} - .1)))) / .42) / (${C(`fl${slot}`)} * ${C(`d${slot}_${i}`)})`;
  const s4 = `color(from ${s3} xyz-d65 calc(${uncomp('x', 0)}) calc(${uncomp('y', 1)}) calc(${uncomp('z', 2)}) / alpha)`;
  return `color(from ${s4} xyz-d65 ${[0, 1, 2].map((i) => `calc(alpha * (${dotExpr(M16_INV[i], ['x', 'y', 'z'])}))`).join(' ')} / 1)`;
}

export function cam16VcPart({ emitModifiers = true } = {}) {
  const P = '--gamut--c16-';
  const C = (k) => `var(${P}${k})`;
  const inExpr = 'var(--gamut--c16-in)';
  const jchReg = `${P}jch`;

  // Pack key viewing-condition constants into ONE <color> reg per slot so Aw / FL / cz expand cleanly < 6 KB!
  // v1 = (Aw1, cz1, FL1), v2 = (Aw2, cz2, FL2) — Wait: let's measure whether unregistered CAM16-VC expands < 20 KB first.
  // Actually, Aw1 is referenced only ONCE in forward J, Aw2 ONCE in inverse p2, FL ONCE per channel -> tiny expansion!
  const s1 = `color(from ${inExpr} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(M16[i], ['x', 'y', 'z'])}) * ${C(`d1_${i}`)} * ${C('fl1')})`).join(' ')} / 1)`;
  const comp = (ch) => `sign(${ch}) * 400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, abs(${ch})))))`;
  const s2 = `color(from ${s1} xyz-d65 calc(${comp('x')}) calc(${comp('y')}) calc(${comp('z')}) / 1)`;
  const aOpp = '((x - y) + (z - y) / 11)';
  const bOpp = '((x + y - 2 * z) / 9)';
  const A = `((2 * x + y + .05 * z) * ${C('nbb1')})`;
  const u = '(x + y + 1.05 * z + .305)';
  const jFwd = `max(0, sign(${A})) * 100 * exp(${C('cz1')} * log(max(1e-30, ${A}) / ${C('aw1')}))`;
  const huFwd = `hypot(${aOpp}, ${bOpp}) / max(1e-20, ${u})`;
  const hFwd = `max(0, sign(hypot(${aOpp}, ${bOpp}))) * mod(atan2(${bOpp}, ${aOpp}) / 1rad * ${RAD_TO_DEG} + 360, 360)`;
  const s3 = `color(from ${s2} xyz-d65 calc(${jFwd}) calc(${huFwd}) calc(${hFwd}) / 1)`;
  const tFwd = `(${C('p1_1')} * ((cos((z + ${fmt(CAM16_RAD2DEG, 8)}) * ${DEG_TO_RAD}) + 3.8) / 4) * y)`;
  const cFwd = `max(0, sign(y)) * exp(.9 * log(max(1e-30, ${tFwd}))) * ${C('k73_1')} * sqrt(max(0, x) / 100)`;
  const fwdExpr = `color(from ${s3} xyz-d65 x calc(${cFwd}) z / 1)`;

  const jTarget = 'max(0, (var(--gamut-cam16-j, x) + var(--gamut-cam16-dj, 0)) * var(--gamut-cam16-j-scale, 1))';
  const cTarget = 'max(0, (var(--gamut-cam16-c, y) + var(--gamut-cam16-dc, 0)) * var(--gamut-cam16-c-scale, 1))';
  const hTarget = 'mod(var(--gamut-cam16-h, z) + var(--gamut-cam16-dh, 0) + 360, 360)';
  const editStage = `color(from var(${jchReg}) xyz-d65 calc(${jTarget}) calc(${cTarget}) calc(${hTarget}) / 1)`;
  const invXyz = buildCam16InverseExpr(editStage, '2', { prefix: P });
  const outExpr = `color(from color-mix(in xyz-d65, color(from ${invXyz} xyz-d65 x y z / none), color(from ${inExpr} xyz-d65 none none none / calc(alpha * .5 + .5))) xyz-d65 x y z / calc(alpha * 2 - 1))`;

  // ---- Viewing-Condition-Aware HCT (.hct-vc): 3-step multiplicative Padé J solver for Y(J, C, H; V) = Y(T) ----
  const HP = '--gamut--hv-';
  const H = (k) => `var(${HP}${k})`;
  const T = 'clamp(0, var(--gamut-hct-t, 50), 100)';
  const above = `clamp(0, sign(${T} - 8), 1)`;
  const yTarget = `(${above} * (${T} + 16) * (${T} + 16) * (${T} + 16) / 1560896 + (1 - ${above}) * ${T} * ${fmt(27 / 24389, 10)})`;
  // Initial q0 = (J0 / 100)^(1 / cz) from neutral grey of luminance Y(T):
  const q0Expr = `clamp(1e-6, 3.05 * (400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, ${C('fl1')} * ${H('yt')}))))) * ${C('nbb1')} / ${C('aw1')}, 1.5)`;
  // Store (q, C, H) in <color> register --gamut--hv-s{k} (3 <color> regs, 0 <number> regs!):
  const hctJchFromQ = (reg) => `color(from var(${reg}) xyz-d65 calc(100 * exp(${C('cz1')} * log(max(1e-9, x)))) y z / 1)`;
  const hctStep = (prevReg) => {
    const xyz = buildCam16InverseExpr(hctJchFromQ(prevReg), '1', { prefix: P });
    const gathered = `color-mix(in xyz-d65, color(from ${prevReg.startsWith('--') ? `var(${prevReg})` : prevReg} xyz-d65 x none none / 1), color(from ${xyz} xyz-d65 none y none / none))`;
    const expScale = `(.42 * (1 - .0025 * min(350, x * ${C('aw1')} / ${C('nbb1')})))`;
    const qNext = `clamp(1e-6, x * exp(${expScale} * log(max(1e-9, ${H('yt')} / max(1e-9, y)))), 1.5)`;
    return `color(from ${gathered} xyz-d65 calc(${qNext}) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1)`;
  };
  const hctFinalXyz = buildCam16InverseExpr(hctJchFromQ(`${HP}s2`), '1', { prefix: P });
  const hctOut = `color(from ${hctFinalXyz} xyz-d65 calc(max(0, sign(${T})) * x) calc(max(0, sign(${T})) * y) calc(max(0, sign(${T})) * z) / 1)`;

  return `${noneHueGuardCss('.cam16-vc', { prop: '--gamut--c16-in', prefix: '--gamut--c16q-' })}\n${compileFamilyClass({
    doc: `/* Viewing-Condition-Aware CIECAM16 (.cam16-vc) & Material HCT (.hct-vc), sharing .zcam's viewing-condition block.
   0 children, 0 <number> @property registers, 1 <color> reg for .cam16-vc, 3 <color> regs for .hct-vc. */`,
    registers: [
      { name: jchReg, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s0`, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s1`, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s2`, syntax: '<color>', initial: 'transparent' },
    ],
    rules: [
      {
        selector: '.cam16-vc, .hct-vc',
        decls: [
          ...surroundDecls('1', 'average'),
          ...whiteDecls('1', 'd65'),
          { name: `${VC_P}fs2`, expr: vv('fs1') },
          { name: `${VC_P}f2`, expr: vv('f1') },
          { name: `${VC_P}nc2`, expr: vv('nc1') },
          { name: `${VC_P}wx2`, expr: `var(--gamut-white-x, ${vv('wx1')})` },
          { name: `${VC_P}wz2`, expr: `var(--gamut-white-z, ${vv('wz1')})` },
          ...cam16SlotDecls('1', { prefix: P }),
        ],
      },
      {
        selector: '.cam16-vc',
        decls: [
          ...cam16SlotDecls('2', { prefix: P }),
          { name: jchReg, expr: fwdExpr },
          { name: '--gamut-cam16-jch', expr: `var(${jchReg})` },
          { name: '--gamut-out', expr: outExpr },
        ],
      },
      {
        selector: '.hct-vc',
        decls: [
          // Material 3 default viewing conditions (ViewingConditions.DEFAULT: La = 11.725678, Yb = 18.418652, Yw = 100)
          { name: `${P}la1`, expr: 'max(1e-6, var(--gamut-hdr-la, 11.725678))' },
          { name: `${P}yb1`, expr: 'max(1e-6, var(--gamut-hdr-background, 18.418652))' },
          { name: `${HP}yt`, expr: yTarget },
          { name: `${HP}s0`, expr: `color(xyz-d65 calc(${q0Expr}) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1)` },
          { name: `${HP}s1`, expr: hctStep(`${HP}s0`) },
          { name: `${HP}s2`, expr: hctStep(`${HP}s1`) },
          { name: '--gamut-out', expr: hctOut },
        ],
      },
    ],
    blocks: viewingConditionBlocks('.cam16-vc, .hct-vc', { emitModifiers }),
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
    { name: `${VC_P}fs1`, expr: selectIf('--gamut-surround', SURROUND_KEYS.map((k) => [k, fmt(ZCAM_SURROUNDS[k].c, 4)]), 'average') },
    { name: `${VC_P}f1`, expr: selectIf('--gamut-surround', SURROUND_KEYS.map((k) => [k, fmt(ZCAM_SURROUNDS[k].F, 4)]), 'average') },
    { name: `${VC_P}nc1`, expr: selectIf('--gamut-surround', SURROUND_KEYS.map((k) => [k, fmt(ZCAM_SURROUNDS[k].Nc, 4)]), 'average') },
    { name: `${VC_P}wx1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][0], 8)]), 'd65') },
    { name: `${VC_P}wz1`, expr: selectIf('--gamut-white', WHITE_KEYS.map((k) => [k, fmt(ZCAM_WHITES[k][2], 8)]), 'd65') },
    { name: `${VC_P}fs2`, expr: `if(${SURROUND_KEYS.map((k) => `style(--gamut-to-surround: ${k}): ${fmt(ZCAM_SURROUNDS[k].c, 4)}`).join('; ')}; else: ${vv('fs1')})` },
    { name: `${VC_P}f2`, expr: `if(${SURROUND_KEYS.map((k) => `style(--gamut-to-surround: ${k}): ${fmt(ZCAM_SURROUNDS[k].F, 4)}`).join('; ')}; else: ${vv('f1')})` },
    { name: `${VC_P}nc2`, expr: `if(${SURROUND_KEYS.map((k) => `style(--gamut-to-surround: ${k}): ${fmt(ZCAM_SURROUNDS[k].Nc, 4)}`).join('; ')}; else: ${vv('nc1')})` },
    { name: `${VC_P}wx2`, expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][0], 8)}`).join('; ')}; else: ${vv('wx1')})` },
    { name: `${VC_P}wz2`, expr: `if(${WHITE_KEYS.map((k) => `style(--gamut-to-white: ${k}): ${fmt(ZCAM_WHITES[k][2], 8)}`).join('; ')}; else: ${vv('wz1')})` },
  ];

  const modeSteps = [
    { name: `${P}qj`, expr: `if(style(--gamut-zcam-mode: absolute): ${Z('qw1')} / ${Z('qw2')}; else: 1)` },
    { name: `${P}qc`, expr: `if(style(--gamut-zcam-mode: hunt): ${Z('qw1')} / ${Z('qw2')}; style(--gamut-zcam-mode: absolute): ${Z('qw1')} / ${Z('qw2')}; else: 1)` },
  ];

  const jTarget = `max(0, (var(--gamut-zcam-j, x) * ${Z('qj')} + var(--gamut-zcam-dj, 0)) * var(--gamut-zcam-j-scale, 1))`;
  const cTarget = `max(0, (var(--gamut-zcam-c, y) * ${Z('qc')} + var(--gamut-zcam-dc, 0)) * var(--gamut-zcam-c-scale, 1))`;
  const hTarget = 'mod(var(--gamut-zcam-h, z) + var(--gamut-zcam-dh, 0) + 360, 360)';
  const editStage = `color(from var(${jchReg}) xyz-d65 calc(${jTarget}) calc(${cTarget}) calc(${hTarget}) / 1)`;
  const zcamSteps = [
    ...vcIfSteps,
    ...zcamSlotDecls('1', { prefix: P }),
    ...zcamSlotDecls('2', { prefix: P }),
    ...modeSteps,
    { name: jchReg, expr: buildZcamForwardExpr(inExpr, { prefix: P }) },
  ];
  const zcamOut = buildZcamInverseExpr(editStage, inExpr, { prefix: P });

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
    registers: [{ name: jchReg, syntax: '<color>', initial: 'transparent' }],
    steps: zcamSteps,
    outExpr: zcamOut,
  }, pool);

  const surroundFn = compilePartFunction({
    name: 'surround',
    fallback: 'var(--gamut-in)',
    args: [
      '--gamut-in',
      '--gamut-to-surround none',
      '--gamut-to-la none',
      '--gamut-to-white none',
      '--gamut-zcam-mode none',
      '--gamut-surround none',
      '--gamut-hdr-la none',
      '--gamut-white none',
    ],
    registers: [{ name: jchReg, syntax: '<color>', initial: 'transparent' }],
    steps: zcamSteps,
    outExpr: zcamOut,
  }, pool);

  const hkStrength = 'var(--gamut-hk-strength, 1)';
  const hkBoost = (cCh, hCh) => `(${fmt(HK_ZCAM_K, 4)} * ${hkStrength} * ${hkFactorCss(hCh)} * max(0, sign(${cCh})) * exp(${fmt(HK_EXP, 4)} * log(max(1e-30, ${cCh}))))`;
  const hkRefFwd = buildZcamForwardExpr('var(--gamut-hk-ref, var(--gamut-in, black))', { prefix: P });
  const hkRefExpr = `color(from ${hkRefFwd} xyz-d65 calc(x + ${hkBoost('y', 'z')}) 0 0 / 1)`;
  const hkGathered = `color-mix(in xyz-d65, color(from var(${hkRefReg}) xyz-d65 x none none / none), color(from var(${jchReg}) xyz-d65 none calc(${cTarget}) calc(${hTarget}) / 1))`;
  const hkEditStage = `color(from ${hkGathered} xyz-d65 calc(max(0, var(--gamut-hk-j, x) - ${hkBoost('y', 'z')})) y z / 1)`;

  const hkFn = compilePartFunction({
    name: 'hk-match',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-hk-ref none', '--gamut-hk-j none', '--gamut-hk-strength none'],
    registers: [
      { name: jchReg, syntax: '<color>', initial: 'transparent' },
      { name: hkRefReg, syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      ...vcIfSteps,
      ...zcamSlotDecls('1', { prefix: P }),
      ...zcamSlotDecls('2', { prefix: P }),
      { name: `${P}qj`, expr: '1' },
      { name: `${P}qc`, expr: '1' },
      { name: jchReg, expr: buildZcamForwardExpr(inExpr, { prefix: P }) },
      { name: hkRefReg, expr: hkRefExpr },
    ],
    outExpr: buildZcamInverseExpr(hkEditStage, inExpr, { prefix: P }),
  }, pool);

  // Direct @function for Viewing-Condition CIECAM16 (--gamut-cam16-vc)
  const CP = '--gamut--c16-';
  const C = (k) => `var(${CP}${k})`;
  const c16Reg = `${CP}jch`;
  const c16S1 = `color(from ${inExpr} xyz-d65 ${[0, 1, 2].map((i) => `calc((${dotExpr(M16[i], ['x', 'y', 'z'])}) * ${C(`d1_${i}`)} * ${C('fl1')})`).join(' ')} / 1)`;
  const c16Comp = (ch) => `sign(${ch}) * 400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, abs(${ch})))))`;
  const c16S2 = `color(from ${c16S1} xyz-d65 calc(${c16Comp('x')}) calc(${c16Comp('y')}) calc(${c16Comp('z')}) / 1)`;
  const c16A = '((x - y) + (z - y) / 11)', c16B = '((x + y - 2 * z) / 9)';
  const c16Ach = `((2 * x + y + .05 * z) * ${C('nbb1')})`, c16U = '(x + y + 1.05 * z + .305)';
  const c16S3 = `color(from ${c16S2} xyz-d65 calc(max(0, sign(${c16Ach})) * 100 * exp(${C('cz1')} * log(max(1e-30, ${c16Ach}) / ${C('aw1')}))) calc(hypot(${c16A}, ${c16B}) / max(1e-20, ${c16U})) calc(max(0, sign(hypot(${c16A}, ${c16B}))) * mod(atan2(${c16B}, ${c16A}) / 1rad * ${RAD_TO_DEG} + 360, 360)) / 1)`;
  const c16Fwd = `color(from ${c16S3} xyz-d65 x calc(max(0, sign(y)) * exp(.9 * log(max(1e-30, ${C('p1_1')} * ((cos((z + ${fmt(CAM16_RAD2DEG, 8)}) * ${DEG_TO_RAD}) + 3.8) / 4) * y))) * ${C('k73_1')} * sqrt(max(0, x) / 100)) z / 1)`;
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

  // Direct @function for Viewing-Condition HCT (--gamut-hct-vc)
  const HP = '--gamut--hv-';
  const H = (k) => `var(${HP}${k})`;
  const T = 'clamp(0, var(--gamut-hct-t, 50), 100)';
  const above = `clamp(0, sign(${T} - 8), 1)`;
  const yTarget = `(${above} * (${T} + 16) * (${T} + 16) * (${T} + 16) / 1560896 + (1 - ${above}) * ${T} * ${fmt(27 / 24389, 10)})`;
  const q0Expr = `clamp(1e-6, 3.05 * (400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, ${C('fl1')} * ${H('yt')}))))) * ${C('nbb1')} / ${C('aw1')}, 1.5)`;
  const hctJchFromQ = (reg) => `color(from var(${reg}) xyz-d65 calc(100 * exp(${C('cz1')} * log(max(1e-9, x)))) y z / 1)`;
  const hctStep = (prevReg) => {
    const xyz = buildCam16InverseExpr(hctJchFromQ(prevReg), '1', { prefix: CP });
    const gathered = `color-mix(in xyz-d65, color(from var(${prevReg}) xyz-d65 x none none / 1), color(from ${xyz} xyz-d65 none y none / none))`;
    const expScale = `(.42 * (1 - .0025 * min(350, x * ${C('aw1')} / ${C('nbb1')})))`;
    const qNext = `clamp(1e-6, x * exp(${expScale} * log(max(1e-9, ${H('yt')} / max(1e-9, y)))), 1.5)`;
    return `color(from ${gathered} xyz-d65 calc(${qNext}) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1)`;
  };
  const hctOut = `color(from ${buildCam16InverseExpr(hctJchFromQ(`${HP}s2`), '1', { prefix: CP })} xyz-d65 calc(max(0, sign(${T})) * x) calc(max(0, sign(${T})) * y) calc(max(0, sign(${T})) * z) / 1)`;

  const hctVcFn = compilePartFunction({
    name: 'hct-vc',
    args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'],
    registers: [
      { name: `${HP}s0`, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s1`, syntax: '<color>', initial: 'transparent' },
      { name: `${HP}s2`, syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      ...vcIfSteps,
      ...cam16SlotDecls('1', { prefix: CP, defaultLa: '11.725678', defaultYw: '100', defaultYb: '18.418652' }),
      { name: `${HP}yt`, expr: yTarget },
      { name: `${HP}s0`, expr: `color(xyz-d65 calc(${q0Expr}) calc(max(0, var(--gamut-hct-c, 48))) calc(mod(var(--gamut-hct-h, 0) + 360, 360)) / 1)` },
      { name: `${HP}s1`, expr: hctStep(`${HP}s0`) },
      { name: `${HP}s2`, expr: hctStep(`${HP}s1`) },
    ],
    outExpr: hctOut,
  }, pool);

  return new Map([
    ['zcam', zcamFn],
    ['surround', surroundFn],
    ['hk-match', hkFn],
    ['cam16-vc', cam16VcFn],
    ['hct-vc', hctVcFn],
  ]);
}

// Convenience helper: prefix class selectors with `.gamut-` for standalone testing or sheet inspection.
export function buildStandaloneZcamSuite({ includeCat02 = false, includeFunctions = false, pool = null } = {}) {
  const prefixClasses = (css) => css.replace(/(?<![\w-])\.(?=[a-z])/g, '.gamut-');
  const zcamCss = prefixClasses(zcamPart({ includeCat02 }));
  const cam16Css = prefixClasses(cam16VcPart({ emitModifiers: true }));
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
