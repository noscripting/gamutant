// Live 3-channel HDR <color> tone mapper via 0-@container hardware --gamut--gma-tgt probe + sparse D65 delta matrices
// + unified SIMD PQ shared with zcam.mjs + none-alpha color-mix() FMA:
//   .hdr-tone                  default: Blender 4.0 AgX in sRGB at --gamut-headroom (1 SDR; auto 4 on (dynamic-range: high))
//   Methods (.hdr-<m> or @container style(--gamut-method: <m>)):
//     agx          Blender 4.0 AgX (Inset + 16.5-stop Log2 + 6th-order Sigmoid + Outset + 2.2 gamma, headroom-scaled)
//     bt2390       ITU-R BT.2390-11 §5.4.1 luminance-preserving 3-channel PQ Hermite EETF (0 extra pow(), 0 Firefox alpha cliff)
//     pbr-neutral  Khronos 2024 glTF PBR Neutral (headroom-generalized C1 knee ks = 0.8*H - 0.04, 1-hop none-alpha FMA)
//     aces         ACES Filmic (Stephen Hill RRT+ODT fitted matrices + rational curve, headroom-scaled)
//     ictcp        Dolby Vision ICtCp constant-hue HDR tone mapper (BT.2100 LMS -> shared PQ -> ICtCp -> shared EETF -> XYZ)
//     inv-pbr      Exact closed-form analytical Inverse Khronos PBR Neutral (0-iteration SDR-to-HDR expander)
//   Targets (.hdr-target-<t> or --gamut-target on same element or ancestor): srgb (default), display-p3, rec2020 (0 target @container!).
//   Inputs: --gamut-in (<color>, default black), --gamut-headroom (linear peak vs 203 cd/m² media white, default 1 / 4 HDR),
//           --gamut-pq-master (mastering peak cd/m² for bt2390/ictcp, default 10000), --gamut-method, --gamut-target.
//   Output: --gamut-out (unbounded color(srgb-linear r g b / alpha)).
// 3 <color> registers (banked into shared --gamut--v* ABI pool), 0 <number> registers, 0 fonts, 0 animations.

import { GMA_TARGET_ENUM, GMA_TARGET_PROP } from './cam16-fit-hw.mjs';
import { IF_SUPPORTS, noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction, selectIf } from './part-ir.mjs';
import { SHARED_PQ_DECLS } from './zcam.mjs';

export const HDR_TONE_METHODS = Object.freeze(['agx', 'bt2390', 'pbr-neutral', 'aces', 'ictcp', 'inv-pbr']);
export const HDR_TONE_TARGETS = Object.freeze(['srgb', 'display-p3', 'rec2020']);

// ---- Published colorimetry & tone-mapping matrices ----
export const AGX_IN = Object.freeze([
  [0.842479062253094, 0.0784335999999992, 0.0792237451477643],
  [0.0423282422610123, 0.878468636469772, 0.0791661274605434],
  [0.0423756549057051, 0.0784336, 0.879142973793104],
]);
export const AGX_OUT = Object.freeze([
  [1.19687900512017, -0.0980208811401368, -0.0990297440797205],
  [-0.0528968517574562, 1.15190312990417, -0.0989611768448433],
  [-0.0529716355144438, -0.0980434501171241, 1.15107367264116],
]);
export const ACES_IN = Object.freeze([
  [0.59719, 0.35458, 0.04823],
  [0.07600, 0.90834, 0.01566],
  [0.02840, 0.13383, 0.83777],
]);
export const ACES_OUT = Object.freeze([
  [1.60475, -0.53108, -0.07367],
  [-0.10208, 1.10813, -0.00605],
  [-0.00327, -0.07276, 1.07602],
]);

// Exact CSS Color 4 D65 target matrices (also used to synthesize the sparse 0-@container delta templates).
const TARGET_MATS = Object.freeze({
  srgb: {
    inM: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    outM: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    lum: [0.212639, 0.7151687, 0.07219232],
  },
  'display-p3': {
    inM: [
      [0.822462, 0.177538, 0],
      [0.0331942, 0.9668058, 0],
      [0.01708263, 0.07239744, 0.9105199],
    ],
    outM: [
      [1.22494, -0.2249402, 0],
      [-0.04205695, 1.042057, 0],
      [-0.01963755, -0.07863605, 1.098274],
    ],
    lum: [0.2289746, 0.6917385, 0.07928691],
  },
  rec2020: {
    inM: [
      [0.6274039, 0.329283, 0.04331307],
      [0.06909729, 0.9195404, 0.01136232],
      [0.01639144, 0.08801331, 0.8955953],
    ],
    outM: [
      [1.660491, -0.5876411, -0.07284986],
      [-0.1245505, 1.1329, -0.008349423],
      [-0.01815076, -0.1005789, 1.11873],
    ],
    lum: [0.2627002, 0.6779981, 0.05930172],
  },
});

const IC_XYZ_TO_LMS = Object.freeze([
  [0.35928, 0.69761, -0.035892],
  [-0.19208, 1.1005, 0.075375],
  [0.0070798, 0.07484, 0.84333],
]);
const IC_LMS_TO_IPT = Object.freeze([
  [0.5, 0.5, 0],
  [1.6138, -3.3235, 1.7097],
  [4.3782, -4.2456, -0.13257],
]);
const IC_IPT_TO_LMS = Object.freeze([
  [1, 0.008609, 0.11103],
  [1, -0.008609, -0.11103],
  [1, 0.56003, -0.32063],
]);
const IC_LMS_TO_XYZ = Object.freeze([
  [2.0702, -1.3263, 0.20665],
  [0.36474, 0.68057, -0.045305],
  [-0.049747, -0.049261, 1.1881],
]);

// ---- Exact JS Reference Oracles (used by test/hdr-tone-check.mjs) ----
const mv = (M, v) => M.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const PQ_M1_N = 2610 / 16384, PQ_M2_N = 2523 / 32, PQ_C1_N = 3424 / 4096, PQ_C2_N = 2413 / 128, PQ_C3_N = 2392 / 128;

export function pqOetfJs(nits) {
  const y = (Math.max(0, nits) / 10000) ** PQ_M1_N;
  return ((PQ_C1_N + PQ_C2_N * y) / (1 + PQ_C3_N * y)) ** PQ_M2_N;
}
export function pqEotfJs(e) {
  const em = Math.max(0, Math.min(1, e)) ** (1 / PQ_M2_N);
  return 10000 * (Math.max(0, em - PQ_C1_N) / Math.max(1e-12, PQ_C2_N - PQ_C3_N * em)) ** (1 / PQ_M1_N);
}

const agxPolyJs = (x) => (((((15.5 * x - 40.14) * x + 31.96) * x - 6.868) * x + 0.4298) * x + 0.1191) * x - 0.00232;

export function agxJs(rgb, headroom = 1) {
  const H = Math.max(0.01, headroom);
  const ins = AGX_IN.map((r) => Math.max(1e-10, (r[0] * rgb[0] + r[1] * rgb[1] + r[2] * rgb[2]) / H));
  const ev = ins.map((v) => Math.max(0, Math.min(1, (Math.log2(v) + 12.47393) / 16.5)));
  const sig = ev.map(agxPolyJs);
  return AGX_OUT.map((r) => (Math.max(0, r[0] * sig[0] + r[1] * sig[1] + r[2] * sig[2]) ** 2.2) * H);
}

export function acesJs(rgb, headroom = 1) {
  const H = Math.max(0.01, headroom);
  const v = ACES_IN.map((r) => (r[0] * rgb[0] + r[1] * rgb[1] + r[2] * rgb[2]) / H);
  const f = v.map((x) => (x * (x + 0.0245786) - 0.000090537) / Math.max(0.2, x * (0.983729 * x + 0.432951) + 0.238081));
  return ACES_OUT.map((r) => Math.max(0, Math.min(1, r[0] * f[0] + r[1] * f[1] + r[2] * f[2])) * H);
}

export function pbrNeutralJs(rgb, headroom = 1) {
  const H = Math.max(0.01, headroom);
  const x = Math.min(rgb[0], rgb[1], rgb[2], 0.08);
  const o = x - 6.25 * x * x;
  const c1 = rgb.map((v) => v - o);
  const pk = Math.max(...c1);
  const ks = Math.max(0, 0.8 * H - 0.04);
  const d = H - ks;
  if (pk <= ks) return c1;
  const np = H - (d * d) / (pk + d - ks);
  const sc = np / pk;
  const gd = 1 - 1 / (0.15 * (pk - np) + 1);
  return c1.map((v) => (1 - gd) * sc * v + gd * np);
}

export function bt2390Js(rgb, headroom = 1, masterNits = 10000, lumW = TARGET_MATS.srgb.lum) {
  const H = Math.max(0.01, headroom);
  const Y = lumW[0] * rgb[0] + lumW[1] * rgb[1] + lumW[2] * rgb[2];
  const peakNits = 203 * H;
  const master = Math.max(peakNits, masterNits);
  const eM = pqOetfJs(master);
  const e1 = Math.min(1, pqOetfJs(203 * Y) / eM);
  const eMax = pqOetfJs(peakNits) / eM;
  const ks = 1.5 * eMax - 0.5;
  const t = Math.max(0, Math.min(1, (e1 - ks) / Math.max(1e-7, 1 - ks)));
  const e2 = Math.min(e1, ks) + (eMax - ks) * (1 - (1 - t) ** 3);
  const yOut = pqEotfJs(e2 * eM) / 203;
  const gain = Y > 1e-10 ? Math.min(1, yOut / Y) : 0;
  return rgb.map((v) => v * gain);
}

const SRGB_TO_XYZ = [
  [0.41239079926595934, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151027, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559182, 0.11919477979462598, 0.9505321522496607],
];
const XYZ_TO_SRGB = [
  [3.2409699419045226, -1.537383177570094, -0.4986107602930034],
  [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559],
  [0.05563007969699366, -0.20397695888897652, 1.0569715142428786],
];

export function ictcpJs(srgbLin, headroom = 1, masterNits = 10000, target = 'srgb') {
  const H = Math.max(0.01, headroom);
  const xyz = mv(SRGB_TO_XYZ, srgbLin);
  const lms = mv(IC_XYZ_TO_LMS, xyz).map((v) => Math.max(0, v));
  const lmsP = lms.map((v) => pqOetfJs(203 * v));
  const [I, Ct, Cp] = mv(IC_LMS_TO_IPT, lmsP);
  const peakNits = 203 * H;
  const master = Math.max(peakNits, masterNits);
  const eM = pqOetfJs(master);
  const e1 = Math.min(1, I / eM);
  const eMax = pqOetfJs(peakNits) / eM;
  const ks = 1.5 * eMax - 0.5;
  const t = Math.max(0, Math.min(1, (e1 - ks) / Math.max(1e-7, 1 - ks)));
  const iOut = (Math.min(e1, ks) + (eMax - ks) * (1 - (1 - t) ** 3)) * eM;
  const sc = Math.min(1, iOut / Math.max(1e-6, I)) * (1 - t * t);
  const lmsOutP = mv(IC_IPT_TO_LMS, [iOut, Ct * sc, Cp * sc]);
  const lmsOut = lmsOutP.map((v) => pqEotfJs(v) / 203);
  const xyzOut = mv(IC_LMS_TO_XYZ, lmsOut);
  const srgbOut = mv(XYZ_TO_SRGB, xyzOut);
  const tMat = TARGET_MATS[target] ?? TARGET_MATS.srgb;
  return mv(tMat.inM, srgbOut).map((v) => Math.max(0, v));
}

export function invPbrJs(rgb, headroom = 4) {
  const H = Math.max(0.01, headroom);
  const po = Math.max(...rgb);
  const pk = po <= 0.76 ? Math.min(H, po) : Math.min(H, 0.52 + 0.0576 / Math.max(1e-6, 1 - po));
  const u = 1 + 0.15 * Math.max(0, pk - po);
  const sc = pk / Math.max(1e-7, po);
  const c1 = rgb.map((v) => Math.max(0, sc * (po + u * (v - po))));
  const mc = Math.max(0, Math.min(c1[0], c1[1], c1[2], 0.04));
  const o = 0.4 * Math.sqrt(mc) - mc;
  return c1.map((v) => v + o);
}

export function evalHdrToneJs(srgbLin, { method = 'agx', headroom = 1, target = 'srgb', masterNits = 10000 } = {}) {
  const t = TARGET_MATS[target] ?? TARGET_MATS.srgb;
  const work = mv(t.inM, srgbLin).map((v) => Math.max(0, v));
  let mapped;
  if (method === 'agx') mapped = agxJs(work, headroom);
  else if (method === 'aces') mapped = acesJs(work, headroom);
  else if (method === 'pbr-neutral') mapped = pbrNeutralJs(work, headroom);
  else if (method === 'bt2390') mapped = bt2390Js(work, headroom, masterNits, t.lum);
  else if (method === 'ictcp') mapped = ictcpJs(mv(t.outM, work), headroom, masterNits, target);
  else if (method === 'inv-pbr') mapped = invPbrJs(work, headroom);
  else mapped = agxJs(work, headroom);
  return mv(t.outM, mapped);
}

// ---- CSS PartIR Expression Builders (0-@container sparse delta target dispatch + shared SIMD PQ) ----
const colorReg = (name) => ({ name, syntax: '<color>', initial: 'transparent' });
const fmt = (x) => String(+x.toPrecision(6)).replace(/^(-?)0\./, '$1.');
const linRow = (row, chs = 'rgb') => row
  .map((v, i) => (v === 0 ? null : v === 1 ? chs[i] : `${fmt(v)} * ${chs[i]}`))
  .filter(Boolean)
  .join(' + ')
  .replace(/\+ -/g, '- ');
const matTpl = (M, chs = 'rgb', alpha = '1') => `${M.map((r) => `calc(${linRow(r, chs)})`).join(' ')} / ${alpha}`;

// Uint8-exact non-zero target indicator alpha in {0.2 (51/255, srgb), 0.6 (153/255, display-p3), 1.0 (rec2020)}.
// Sparse D65 row-sum-1 delta matrices use 26 constants (12 fewer than explicit 3x3 target blocks) with 0 target @container!
const WP3 = 'var(--gamut--ht-wp)';
const W20 = 'var(--gamut--ht-w2)';
const deltaRow = (M, i) => {
  const chs = ['r', 'g', 'b'];
  const terms = [];
  for (let j = 0; j < 3; j++) {
    if (j === i || M[i][j] === 0) continue;
    terms.push(`${fmt(M[i][j])} * (${chs[j]} - ${chs[i]})`);
  }
  return terms.join(' + ').replace(/\+ -/g, '- ');
};
const targetMatRow = (key, i, clamp0) => {
  const ch = 'rgb'[i];
  const e = `${ch} + ${WP3} * (${deltaRow(TARGET_MATS['display-p3'][key], i)}) + ${W20} * (${deltaRow(TARGET_MATS.rec2020[key], i)})`;
  return clamp0 ? `max(0, ${e})` : `calc(${e})`;
};
const IN_M_TPL = `${[0, 1, 2].map((i) => targetMatRow('inM', i, true)).join(' ')} / 1`;
const OUT_M_TPL = `${[0, 1, 2].map((i) => targetMatRow('outM', i, false)).join(' ')} / none`;

const TG_EXPR = `color(from color(from color(srgb-linear 0 1e-3 0) var(${GMA_TARGET_PROP}) none none none / calc(.2 + .4 * max(0, sign(.115 - b / g)) * (max(0, sign(r / g - .09)) + max(0, sign(r / g - .27))))) srgb-linear none none none / alpha)`;
const TG = 'var(--gamut--ht-tg)';
const applyInM = (src) => `color(from color-mix(in srgb-linear, color(from ${src} srgb-linear r g b / none), ${TG}) srgb-linear var(--gamut--ht-im))`;
const applyOutM = (src) => `color(from color-mix(in srgb-linear, color(from ${src} srgb-linear r g b / none), ${TG}) srgb-linear var(--gamut--ht-om))`;
const idInFor = (src) => `color(from ${src} srgb-linear max(0, r) max(0, g) max(0, b) / 1)`;
const idOutFor = (src) => `color(from color-mix(in srgb-linear, color(from ${HT_C} srgb-linear r g b / none), color(from ${src} srgb-linear none none none / calc(.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;

const H_EXPR = 'max(0.01, var(--gamut-headroom, var(--gamut--ht-dr)))';
const H_VAR = 'var(--gamut--ht-h)';
const HT_A = 'var(--gamut--ht-a)';
const HT_B = 'var(--gamut--ht-b)';
const HT_C = 'var(--gamut--ht-c)';
const HT_P = 'var(--gamut--ht-p)';

// Shared BT.2390 Hermite EETF templates (reused by BOTH bt2390 and ictcp!)
const EETF_TPL1 = 'calc(min(1, x / max(1e-7, z))) calc(1.5 * min(1, y / max(1e-7, z)) - .5) z / 1';
const EETF_T = 'clamp(0, (x - y) / max(1e-7, 1 - y), 1)';
const EETF_TPL2 = `calc((min(x, y) + (1 - y) / 3 * (1 - (1 - ${EETF_T}) * (1 - ${EETF_T}) * (1 - ${EETF_T}))) * z) calc(${EETF_T}) 0 / 1`;
const applyEetf = (pqTriple) => `color(from color(from ${pqTriple} xyz-d65 var(--gamut--ht-e1)) xyz-d65 var(--gamut--ht-e2))`;

const SHARED_BASE_TPLS = [
  { name: '--gamut--ht-wp', expr: '((alpha - .2) * (1 - alpha) / .16)' },
  { name: '--gamut--ht-w2', expr: '((alpha - .2) * (alpha - .6) / .32)' },
  { name: '--gamut--ht-im', expr: IN_M_TPL },
  { name: '--gamut--ht-om', expr: OUT_M_TPL },
  { name: '--gamut--ht-e1', expr: EETF_TPL1 },
  { name: '--gamut--ht-e2', expr: EETF_TPL2 },
];

// 1. AgX (Blender 4.0)
const AGX_POLY = (c) => `((((((15.5 * ${c} - 40.14) * ${c} + 31.96) * ${c} - 6.868) * ${c} + .4298) * ${c} + .1191) * ${c} - .00232)`;
const AGX_B = `color(from color(from ${HT_A} srgb-linear ${matTpl(AGX_IN)}) srgb-linear ${['r', 'g', 'b'].map((c) => `clamp(0, (log(max(1e-10, ${c} / ${H_VAR}), 2) + 12.47393) / 16.5, 1)`).join(' ')} / 1)`;
const AGX_C = `color(from color(from color(from ${HT_B} srgb-linear ${['r', 'g', 'b'].map((c) => `calc(${AGX_POLY(c)})`).join(' ')} / 1) srgb-linear ${matTpl(AGX_OUT)}) srgb-linear ${['r', 'g', 'b'].map((c) => `calc(pow(max(0, ${c}), 2.2) * ${H_VAR})`).join(' ')} / 1)`;

// 2. ACES Filmic (Stephen Hill RRT+ODT)
const ACES_RAT = (c) => `(${c} * (${c} + .024579) - .000090537) / max(.2, ${c} * (.983729 * ${c} + .432951) + .238081)`;
const ACES_B = `color(from color(from color(from ${HT_A} srgb-linear ${matTpl(ACES_IN)}) srgb-linear calc(r / ${H_VAR}) calc(g / ${H_VAR}) calc(b / ${H_VAR}) / 1) srgb-linear ${['r', 'g', 'b'].map((c) => `calc(${ACES_RAT(c)})`).join(' ')} / 1)`;
const ACES_C = `color(from color(from ${HT_B} srgb-linear ${matTpl(ACES_OUT)}) srgb-linear calc(clamp(0, r, 1) * ${H_VAR}) calc(clamp(0, g, 1) * ${H_VAR}) calc(clamp(0, b, 1) * ${H_VAR}) / 1)`;

// Shared alpha=1 log-scale helper (0 Firefox uint8 alpha quantization! Reused identically by pbr-neutral, bt2390, inv-pbr!)
const logRgb = (src) => `color(from ${src} srgb-linear calc(log(max(1e-30, r))) calc(log(max(1e-30, g))) calc(log(max(1e-30, b))) / 1)`;
const scaleByLog = (src, logSrc, chs = 'r r r') => `color(from color-mix(in srgb-linear, ${logRgb(src)}, color(from ${logSrc} srgb-linear ${chs} / 1)) srgb-linear calc(exp(2 * r)) calc(exp(2 * g)) calc(exp(2 * b)) / 1)`;

// 3. Khronos PBR Neutral (shared alpha=1 log-scale FMA -> 0 Firefox alpha quantization, 0 PBR_CA!)
const PBR_KS = `max(0, .8 * ${H_VAR} - .04)`;
const PBR_OFF = `color(from color(from ${HT_A} srgb-linear min(r, g, b, .08) 0 0 / 1) srgb-linear calc(6.25 * r * r - r) calc(6.25 * r * r - r) calc(6.25 * r * r - r) / 1)`;
const PBR_B = `color(from color-mix(in srgb-linear, ${HT_A}, ${PBR_OFF}) srgb-linear calc(2 * r) calc(2 * g) calc(2 * b) / 1)`;
const PBR_P = `color(from color(from color(from ${HT_B} srgb-linear max(r, g, b) calc(${PBR_KS}) calc(${H_VAR}) / 1) srgb-linear r calc(min(r, g) + (b - g) - (b - g) * (b - g) / max(1e-7, max(r, g) + b - 2 * g)) 0 / 1) srgb-linear calc(log(max(1e-30, (g / max(1e-7, r)) / (.15 * max(0, r - g) + 1)))) calc(g * (1 - 1 / (.15 * max(0, r - g) + 1))) 0 / 1)`;
const PBR_C = `color(from color-mix(in srgb-linear, ${scaleByLog(HT_B, HT_P)}, color(from ${HT_P} srgb-linear g g g / 1)) srgb-linear calc(2 * r) calc(2 * g) calc(2 * b) / 1)`;

// 4. ITU-R BT.2390-11 3-Channel Luminance-Preserving PQ Hermite EETF (0 extra pow()! alpha=1 log-scale -> 0 Firefox alpha cliff!)
const HT_AO = 'var(--gamut--ht-ao)';
const BT_PQ_IN = `color(from ${HT_AO} xyz-d65 calc(203 * y) calc(203 * ${H_VAR}) calc(max(203 * ${H_VAR}, var(--gamut-pq-master, 10000))) / 1)`;
const BT_EETF = applyEetf(`color(from ${BT_PQ_IN} xyz-d65 var(--gamut--pq-e))`);
const BT_YOUT = `color(from color(from ${BT_EETF} xyz-d65 var(--gamut--pq-d1)) xyz-d65 var(--gamut--pq-d2))`;
const BT_YMIX = `color-mix(in xyz-d65, color(from ${BT_YOUT} xyz-d65 x none none / 1), color(from ${HT_AO} xyz-d65 none y none / 1))`;
const BT_B = `color(from color(from ${BT_YMIX} xyz-d65 calc(log(max(1e-30, clamp(0, x / max(1e-10, y), 1)))) 0 0 / 1) xyz-d65 calc(.950463 * x) x calc(1.08894 * x) / 1)`;
const BT_C = scaleByLog(HT_A, HT_B, 'g g g');

// 5. Dolby Vision ICtCp Constant-Hue HDR Tone Mapper (0 extra pow()! alpha=1 log-space chroma scale -> 0 Firefox alpha cliff!)
const IC_LMS = `color(from ${HT_AO} xyz-d65 ${IC_XYZ_TO_LMS.map((r) => `calc(203 * max(0, ${linRow(r, 'xyz')}))`).join(' ')} / 1)`;
const IC_B = `color(from color(from ${IC_LMS} xyz-d65 var(--gamut--pq-e)) xyz-d65 ${matTpl(IC_LMS_TO_IPT, 'xyz')})`;
const IC_EM = `color(from color(xyz-d65 0 calc(203 * ${H_VAR}) calc(max(203 * ${H_VAR}, var(--gamut-pq-master, 10000))) / 1) xyz-d65 var(--gamut--pq-e))`;
const IC_EETF = applyEetf(`color-mix(in xyz-d65, color(from ${HT_B} xyz-d65 x none none / 1), color(from ${IC_EM} xyz-d65 none y z / 1))`);
const IC_SC_IN = `color-mix(in xyz-d65, color(from ${IC_EETF} xyz-d65 x y none / 1), color(from ${HT_B} xyz-d65 none none x / 1))`;
const IC_SC_EXPR = 'min(1, x / max(1e-6, z)) * (1 - y * y)';
const IC_P = `color(from ${IC_SC_IN} xyz-d65 x calc(log(max(1e-30, ${IC_SC_EXPR}))) calc(${IC_SC_EXPR}) / 1)`;
const IC_LM = `color-mix(in xyz-d65, color(from ${HT_B} xyz-d65 none calc(log(y + 5)) calc(log(z + 5)) / 1), color(from ${HT_P} xyz-d65 none y y / 1))`;
const IC_SC_C = `color-mix(in xyz-d65, color(from ${IC_LM} xyz-d65 none calc(exp(2 * y)) calc(exp(2 * z)) / 1), color(from ${HT_P} xyz-d65 none calc(-5 * z) calc(-5 * z) / 1))`;
const IC_IPT_OUT = `color(from color-mix(in xyz-d65, color(from ${HT_P} xyz-d65 x none none / 1), ${IC_SC_C}) xyz-d65 x calc(2 * y) calc(2 * z) / 1)`;
const IC_XYZ_OUT = `color(from color(from color(from color(from ${IC_IPT_OUT} xyz-d65 ${matTpl(IC_IPT_TO_LMS, 'xyz')}) xyz-d65 var(--gamut--pq-d1)) xyz-d65 var(--gamut--pq-d2)) xyz-d65 ${matTpl(IC_LMS_TO_XYZ, 'xyz')})`;
const IC_C = applyInM(IC_XYZ_OUT);

// 6. Exact Closed-Form Inverse Khronos PBR Neutral (shared alpha=1 log-scale FMA -> 0 INV_M, 0 INV_CA, 0 Firefox alpha cliff!)
const HT_Y = 'var(--gamut--ht-y)';
const INV_Y = `color(from color(from color(from ${HT_A} srgb-linear max(r, g, b) calc(${H_VAR}) 0 / 1) srgb-linear r calc(min(g, min(r, .76) - .24 + .0576 / max(1e-6, 1 - max(r, .76)))) 0 / 1) srgb-linear calc(log(max(1e-30, g * (1 + .15 * max(0, g - r)) / max(1e-7, r)))) calc(-.15 * g * max(0, g - r)) 0 / 1)`;
const INV_B = `color(from color-mix(in srgb-linear, ${scaleByLog(HT_A, HT_Y)}, color(from ${HT_Y} srgb-linear g g g / 1)) srgb-linear max(0, 2 * r) max(0, 2 * g) max(0, 2 * b) / 1)`;
const INV_OFF = `color(from color(from ${HT_B} srgb-linear clamp(0, min(r, g, b), .04) 0 0 / 1) srgb-linear calc(.4 * sqrt(r) - r) calc(.4 * sqrt(r) - r) calc(.4 * sqrt(r) - r) / 1)`;
const INV_C = `color(from color-mix(in srgb-linear, ${HT_B}, ${INV_OFF}) srgb-linear calc(2 * r) calc(2 * g) calc(2 * b) / 1)`;

const METHOD_BODIES = {
  agx: { b: AGX_B, c: AGX_C },
  aces: { b: ACES_B, c: ACES_C },
  'pbr-neutral': { b: PBR_B, p: PBR_P, c: PBR_C },
  bt2390: { b: BT_B, c: BT_C },
  ictcp: { b: IC_B, p: IC_P, c: IC_C },
  'inv-pbr': { y: INV_Y, b: INV_B, c: INV_C },
};
const methodDecls = (m) => Object.entries(METHOD_BODIES[m]).map(([k, expr]) => ({ name: `--gamut--ht-${k}`, expr }));

const outExprFor = (inVar) => `color(from color-mix(in srgb-linear, ${applyOutM(HT_C)}, color(from ${inVar} srgb-linear none none none / calc(.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;

export function hdrTonePart({ sharedGuard = false } = {}) {
  const targetCls = { srgb: '.hdr-target-srgb', 'display-p3': '.hdr-target-p3', rec2020: '.hdr-target-rec2020' };
  const inVar = sharedGuard ? 'var(--gamut--zc-in)' : 'var(--gamut--ht-in)';
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.hdr-tone', { prop: '--gamut--ht-in', prefix: '--gamut--htq-' })}\n`;
  return `${guardCss}${compileFamilyClass({
    doc: `/* Live 3-channel HDR <color> tone mapper (AgX, BT.2390-11, Khronos PBR Neutral, ACES Filmic, Dolby ICtCp constant-hue, and closed-form Inverse PBR Neutral).
   .hdr-tone: In: --gamut-in (any unbounded CSS color, media white 1 = 203 cd/m²), --gamut-headroom (linear peak multiplier, default 1 SDR or auto 4 on (dynamic-range: high)),
   --gamut-pq-master (mastering peak cd/m² for bt2390/ictcp, default 10000), --gamut-method (agx|bt2390|pbr-neutral|aces|ictcp|inv-pbr or .gamut-hdr-<m>),
   --gamut-target (srgb|display-p3|rec2020, same-element or inherited, or .gamut-hdr-target-<t>). Out: --gamut-out (unbounded srgb-linear with preserved alpha). */`,
    registers: [
      { name: GMA_TARGET_PROP, syntax: GMA_TARGET_ENUM, initial: 'srgb', pin: true, fnEval: false },
      colorReg('--gamut--ht-tg'),
      colorReg('--gamut--ht-a'),
      colorReg('--gamut--ht-b'),
      colorReg('--gamut--ht-c'),
    ],
    rules: [
      {
        selector: '.hdr-tone',
        decls: [
          { name: GMA_TARGET_PROP, expr: 'var(--gamut-target)' },
          { name: '--gamut--pq-m2', expr: '2523 / 32' },
          { name: '--gamut--pq-im2', expr: '32 / 2523' },
          { name: '--gamut--pq-yw', expr: '203' },
          ...(sharedGuard ? [] : SHARED_PQ_DECLS),
          ...SHARED_BASE_TPLS,
          { name: '--gamut--ht-dr', expr: '1' },
          { name: '--gamut--ht-h', expr: H_EXPR },
          { name: '--gamut--ht-tge', expr: TG_EXPR },
          { name: '--gamut--ht-ai', expr: applyInM(inVar) },
          { name: '--gamut--ht-ao0', expr: applyOutM(HT_A) },
          { name: '--gamut--ht-o0', expr: outExprFor(inVar) },
          { name: '--gamut--ht-is', expr: idInFor(inVar) },
          { name: '--gamut--ht-os', expr: idOutFor(inVar) },
          { name: '--gamut--ht-tg', expr: 'var(--gamut--ht-tge)' },
          { name: '--gamut--ht-a', expr: 'var(--gamut--ht-ai)' },
          { name: '--gamut--ht-ao', expr: 'var(--gamut--ht-ao0)' },
          { name: '--gamut--ht-agb', expr: AGX_B },
          { name: '--gamut--ht-agc', expr: AGX_C },
          { name: '--gamut--ht-b', expr: 'var(--gamut--ht-agb)' },
          { name: '--gamut--ht-c', expr: 'var(--gamut--ht-agc)' },
          { name: '--gamut-out', expr: 'var(--gamut--ht-o0)' },
        ],
      },
    ],
    blocks: [
      {
        at: IF_SUPPORTS,
        rules: [{
          selector: '.hdr-tone',
          decls: [
            { name: '--gamut--ht-tg', expr: `if(style(${GMA_TARGET_PROP}: srgb): color(srgb-linear none none none / .2); else: var(--gamut--ht-tge))` },
            { name: '--gamut--ht-a', expr: `if(style(${GMA_TARGET_PROP}: srgb): var(--gamut--ht-is); else: var(--gamut--ht-ai))` },
            { name: '--gamut--ht-ao', expr: `if(style(${GMA_TARGET_PROP}: srgb): ${HT_A}; else: var(--gamut--ht-ao0))` },
            { name: '--gamut-out', expr: `if(style(${GMA_TARGET_PROP}: srgb): var(--gamut--ht-os); else: var(--gamut--ht-o0))` },
          ],
        }],
      },
      {
        at: '@media (dynamic-range: high)',
        rules: [{ selector: '.hdr-tone', decls: [{ name: '--gamut--ht-dr', expr: '4' }] }],
      },
      ...HDR_TONE_METHODS.filter((m) => m !== 'agx').map((m) => ({
        at: `@container style(--gamut-method: ${m})`,
        rules: [{ selector: '.hdr-tone', decls: methodDecls(m) }],
      })),
      {
        selector: targetCls.srgb,
        decls: [
          { name: GMA_TARGET_PROP, expr: 'srgb' },
          { name: '--gamut--ht-tg', expr: 'color(srgb-linear none none none / .2)' },
          { name: '--gamut--ht-a', expr: 'var(--gamut--ht-is)' },
          { name: '--gamut--ht-ao', expr: HT_A },
          { name: '--gamut-out', expr: 'var(--gamut--ht-os)' },
        ],
      },
      ...HDR_TONE_TARGETS.filter((id) => id !== 'srgb').map((id) => ({
        selector: targetCls[id],
        decls: [{ name: GMA_TARGET_PROP, expr: id }],
      })),
      {
        selector: '.hdr-agx',
        decls: [
          { name: '--gamut--ht-b', expr: 'var(--gamut--ht-agb)' },
          { name: '--gamut--ht-c', expr: 'var(--gamut--ht-agc)' },
        ],
      },
      ...HDR_TONE_METHODS.filter((m) => m !== 'agx').map((m) => ({
        selector: `.hdr-${m}`,
        decls: methodDecls(m),
      })),
    ],
  })}`;
}

// Direct @function --gamut-hdr-tone(--gamut-in, --gamut-method, --gamut-headroom, --gamut-target)
export function hdrToneDirectFunction(pool) {
  const inVar = 'var(--gamut-in, black)';
  const yExpr = selectIf('--gamut-method', [
    ['inv-pbr', INV_Y],
    ['agx', 'black'],
    ['aces', 'black'],
    ['pbr-neutral', 'black'],
    ['bt2390', 'black'],
    ['ictcp', 'black'],
  ], 'agx');
  const bExpr = selectIf('--gamut-method', [
    ['agx', AGX_B],
    ['aces', ACES_B],
    ['pbr-neutral', PBR_B],
    ['bt2390', BT_B],
    ['ictcp', IC_B],
    ['inv-pbr', INV_B],
  ], 'agx');
  const pExpr = selectIf('--gamut-method', [
    ['pbr-neutral', PBR_P],
    ['ictcp', IC_P],
    ['agx', 'black'],
    ['aces', 'black'],
    ['bt2390', 'black'],
    ['inv-pbr', 'black'],
  ], 'agx');
  const cExpr = selectIf('--gamut-method', [
    ['agx', AGX_C],
    ['aces', ACES_C],
    ['pbr-neutral', PBR_C],
    ['bt2390', BT_C],
    ['ictcp', IC_C],
    ['inv-pbr', INV_C],
  ], 'agx');

  return compilePartFunction({
    name: 'hdr-tone',
    fallback: 'var(--gamut-in)',
    args: ['--gamut-in', '--gamut-method none', '--gamut-headroom none', '--gamut-target none'],
    registers: [
      colorReg('--gamut--ht-tg'),
      colorReg('--gamut--ht-a'),
      colorReg('--gamut--ht-b'),
      colorReg('--gamut--ht-c'),
    ],
    steps: [
      {
        name: GMA_TARGET_PROP,
        expr: selectIf('--gamut-target', HDR_TONE_TARGETS.map((id) => [id, id]), 'srgb'),
      },
      { name: '--gamut--pq-m2', expr: '2523 / 32' },
      { name: '--gamut--pq-im2', expr: '32 / 2523' },
      { name: '--gamut--pq-yw', expr: '203' },
      ...SHARED_PQ_DECLS,
      { name: '--gamut--ht-tg', expr: `if(style(${GMA_TARGET_PROP}: srgb): color(srgb-linear none none none / .2); else: ${TG_EXPR})` },
      ...SHARED_BASE_TPLS,
      { name: '--gamut--ht-dr', expr: '1' },
      { name: '--gamut--ht-h', expr: H_EXPR },
      { name: '--gamut--ht-a', expr: `if(style(${GMA_TARGET_PROP}: srgb): ${idInFor(inVar)}; else: ${applyInM(inVar)})` },
      { name: '--gamut--ht-ao', expr: `if(style(${GMA_TARGET_PROP}: srgb): ${HT_A}; else: ${applyOutM(HT_A)})` },
      { name: '--gamut--ht-y', expr: yExpr },
      { name: '--gamut--ht-b', expr: bExpr },
      { name: '--gamut--ht-p', expr: pExpr },
      { name: '--gamut--ht-c', expr: cExpr },
    ],
    media: [
      { cond: '(dynamic-range: high)', steps: [{ name: '--gamut--ht-dr', expr: '4' }] },
    ],
    outExpr: `if(style(${GMA_TARGET_PROP}: srgb): ${idOutFor(inVar)}; else: ${outExprFor(inVar)})`,
  }, pool);
}
