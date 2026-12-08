// Live 3-channel HDR <color> tone mapper via zero-<number>-register <color> SIMD registers + unrounded-alpha color-mix() FMA:
//   .hdr-tone                  default: Blender 4.0 AgX in sRGB at --gamut-headroom (1 SDR; auto 4 on (dynamic-range: high))
//   Methods (.hdr-<m> or @container style(--gamut-method: <m>)):
//     agx          Blender 4.0 AgX (Inset + 16.5-stop Log2 + 6th-order Sigmoid + Outset + 2.2 gamma, headroom-scaled)
//     bt2390       ITU-R BT.2390-11 §5.4.1 luminance-preserving 3-channel PQ Hermite EETF (unregistered alpha-carried gain: 0 WebKit/Firefox cliff)
//     pbr-neutral  Khronos 2024 glTF PBR Neutral (headroom-generalized C1 knee ks = 0.8*H - 0.04, 1-color-mix() FMA)
//     aces         ACES Filmic (Stephen Hill RRT+ODT fitted matrices + rational curve, headroom-scaled)
//     ictcp        Dolby Vision ICtCp constant-hue HDR tone mapper (BT.2100 LMS -> PQ -> ICtCp -> BT.2390 EETF + C1 knee chroma roll-off -> XYZ)
//     inv-pbr      Exact closed-form analytical Inverse Khronos PBR Neutral (0-iteration SDR-to-HDR tone expander into headroom H)
//   Targets (.hdr-target-<t> or @container style(--gamut-target: <t>)): srgb (default), display-p3, rec2020.
//   Inputs: --gamut-in (<color>, default black), --gamut-headroom (linear peak vs 203 cd/m² media white, default 1 / 4 HDR),
//           --gamut-pq-master (mastering peak cd/m² for bt2390/ictcp, default 10000), --gamut-method, --gamut-target.
//   Output: --gamut-out (unbounded color(srgb-linear r g b / alpha)).
// 3 <color> registers (banked into shared --gamut--v* ABI pool), 0 <number> registers, 0 fonts, 0 animations.

import { mat3Color, pipelineColor, stageColor } from './color-ir.mjs';
import { noneHueGuardCss } from './common.mjs';
import { compileFamilyClass, compilePartFunction, selectIf } from './part-ir.mjs';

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

// CSS Color 4 exact linear RGB <-> srgb-linear matrices & luminance (Y) rows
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

// ITU-R BT.2100 / Dolby Vision ICtCp exact matrices (Color.js ictcp.js / CSS Color HDR, 5-sig aligned with shipFunctions)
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

// ---- CSS PartIR Expression Builders (3 <color> regs, 0 <number> regs, 0 inner color-mix() alpha rounding) ----
const colorReg = (name) => ({ name, syntax: '<color>', initial: 'transparent' });
const fmt = (x) => String(+x.toPrecision(6));
const linRow = (row, clamp0 = false) => {
  const terms = [];
  for (let i = 0; i < 3; i++) {
    const v = row[i];
    if (v === 0) continue;
    const ch = 'rgb'[i];
    terms.push(v === 1 ? ch : `${fmt(v)} * ${ch}`);
  }
  const body = terms.join(' + ').replace(/\+ -/g, '- ');
  return clamp0 ? `max(0, ${body})` : (terms.length === 1 && row.includes(1) ? body : `calc(${body})`);
};
const matRowsStr = (M, clamp0 = false) => M.map((r) => linRow(r, clamp0)).join(' ');
// Wrap lum macro in calc(...) so peephole never strips outer parentheses around `203 * var(--gamut--ht-lum)`!
const lumRowStr = (w) => `calc(${fmt(w[0])} * r + ${fmt(w[1])} * g + ${fmt(w[2])} * b)`;

const TARGET_MACROS = Object.fromEntries(HDR_TONE_TARGETS.map((id) => [
  id,
  {
    mi: matRowsStr(TARGET_MATS[id].inM, true),
    mo: matRowsStr(TARGET_MATS[id].outM, false),
    lum: lumRowStr(TARGET_MATS[id].lum),
  },
]));

const H_EXPR = 'max(0.01, var(--gamut-headroom, var(--gamut--ht-dr)))';
const H_VAR = 'var(--gamut--ht-h)';

// Exact rational ST 2084 PQ OETF & EOTF via native 1-hop pow() (faster & smaller Brotli than multi-hop Pade)
const pqOetfCss = (lum) => `pow(2413 / 2392 - 6615 / 38272 / (1 + 299 / 16 * pow(max(1e-30, ${lum}) / 10000, 1305 / 8192)), 2523 / 32)`;
const pqOetfStage = (src, space = 'xyz-d65') => stageColor(src, ['x', 'y', 'z'].map(pqOetfCss), { space, alpha: '1' });
const pqEotfStage = (src, space = 'xyz-d65', scale = '* 10000 / 203') => pipelineColor(src, [
  (c) => `pow(max(1e-30, ${c}), 32 / 2523) - 1`,
  (c) => `max(0, 21 / 128 + ${c}) / max(1e-9, 21 / 128 - 299 / 16 * ${c})`,
  (c) => `pow(max(1e-30, ${c}), 8192 / 1305) ${scale}`,
], { space, alpha: '1' });
const pqOetfInAlpha = (src, nitsExpr, space = 'srgb-linear') => {
  const chs = space === 'xyz-d65' ? ['x', 'y', 'z'] : ['r', 'g', 'b'];
  return stageColor(src, chs, { space, alpha: `calc(${pqOetfCss(nitsExpr)})` });
};
const pqEotfNitsInAlpha = (src, space = 'srgb-linear') => {
  const chs = space === 'xyz-d65' ? ['x', 'y', 'z'] : ['r', 'g', 'b'];
  const emStage = stageColor(src, chs, { space, alpha: 'calc(pow(max(1e-30, alpha), 32 / 2523))' });
  return { emStage, nitsFromEm: 'pow(max(1e-30, max(0, alpha - 107 / 128) / max(1e-9, 2413 / 128 - 299 / 16 * alpha)), 8192 / 1305) * 10000' };
};

const HT_A = 'var(--gamut--ht-a)';
const HT_B = 'var(--gamut--ht-b)';
const HT_C = 'var(--gamut--ht-c)';

// 1. AgX (Blender 4.0)
const AGX_POLY = (c) => `((((((15.5 * ${c} - 40.14) * ${c} + 31.96) * ${c} - 6.868) * ${c} + 0.4298) * ${c} + 0.1191) * ${c} - 0.00232)`;
const AGX_B = stageColor(
  mat3Color(HT_A, AGX_IN, { space: 'srgb-linear', alpha: '1' }),
  ['r', 'g', 'b'].map((c) => `clamp(0, (log(max(1e-10, ${c} / ${H_VAR}), 2) + 12.47393) / 16.5, 1)`),
  { space: 'srgb-linear', alpha: '1' },
);
const AGX_C = stageColor(
  mat3Color(
    stageColor(HT_B, ['r', 'g', 'b'].map(AGX_POLY), { space: 'srgb-linear', alpha: '1' }),
    AGX_OUT,
    { space: 'srgb-linear', alpha: '1' },
  ),
  ['r', 'g', 'b'].map((c) => `pow(max(0, ${c}), 2.2) * ${H_VAR}`),
  { space: 'srgb-linear', alpha: '1' },
);

// 2. ACES Filmic (Stephen Hill RRT+ODT)
const ACES_RAT = (c) => `(${c} * (${c} + 0.0245786) - 0.000090537) / max(0.2, ${c} * (0.983729 * ${c} + 0.432951) + 0.238081)`;
const ACES_B = stageColor(
  stageColor(
    mat3Color(HT_A, ACES_IN, { space: 'srgb-linear', alpha: '1' }),
    ['r', 'g', 'b'].map((c) => `${c} / ${H_VAR}`),
    { space: 'srgb-linear', alpha: '1' },
  ),
  ['r', 'g', 'b'].map(ACES_RAT),
  { space: 'srgb-linear', alpha: '1' },
);
const ACES_C = stageColor(
  mat3Color(HT_B, ACES_OUT, { space: 'srgb-linear', alpha: '1' }),
  ['r', 'g', 'b'].map((c) => `clamp(0, ${c}, 1) * ${H_VAR}`),
  { space: 'srgb-linear', alpha: '1' },
);

// 3. Khronos PBR Neutral (headroom-generalized C1 knee, 0 inner color-mix() -> full f32 in Chrome, WebKit & Firefox!)
const PBR_OFF = stageColor(
  stageColor(HT_A, ['min(r, g, b, 0.08)', '0', '0'], { space: 'srgb-linear', alpha: '1' }),
  ['6.25 * r * r - r', '6.25 * r * r - r', '6.25 * r * r - r'],
  { space: 'srgb-linear', alpha: '1' },
);
const PBR_B = stageColor(
  `color-mix(in srgb-linear, ${HT_A}, ${PBR_OFF})`,
  ['2 * r', '2 * g', '2 * b'],
  { space: 'srgb-linear', alpha: '1' },
);
// Exact algebraic collapse: u = max(0, pk - ks), d = H - ks, pk - np = u^2 / (u + d)
// Pack A directly in HT_B's nested alpha (using alpha = 1 / (1 + pk) in (0, 1] -> 0 inner color-mix()!)
const PBR_KS = `max(0, 0.8 * ${H_VAR} - 0.04)`;
const PBR_D = `(${H_VAR} - ${PBR_KS})`;
const PBR_PK_FROM_A = '((1 - alpha) / max(1e-7, alpha))';
const PBR_U_FROM_A = `max(0, ${PBR_PK_FROM_A} - ${PBR_KS})`;
const PBR_DELTA_FROM_A = `(${PBR_U_FROM_A} * ${PBR_U_FROM_A} / max(1e-7, ${PBR_U_FROM_A} + ${PBR_D}))`;
// C_a carries (r1, g1, b1 / A) directly with 0 inner color-mix()
const PBR_CA = stageColor(
  stageColor(HT_B, ['r', 'g', 'b'], { space: 'srgb-linear', alpha: 'calc(1 / (1 + max(r, g, b)))' }),
  ['r', 'g', 'b'],
  {
    space: 'srgb-linear',
    alpha: `calc((1 - ${PBR_DELTA_FROM_A} / max(1e-7, ${PBR_PK_FROM_A})) / (1 + 0.15 * ${PBR_DELTA_FROM_A}))`,
  },
);
// P carries (A, B, 0) for C_b = (B / (1 - A) / (1 - A))
const PBR_P = stageColor(
  stageColor(
    stageColor(HT_B, ['max(r, g, b)', PBR_KS, H_VAR], { space: 'srgb-linear', alpha: '1' }),
    ['r', 'min(r, g) + (b - g) - (b - g) * (b - g) / max(1e-7, max(r, g) + b - 2 * g)', '0'],
    { space: 'srgb-linear', alpha: '1' },
  ),
  [
    '(g / max(1e-7, r)) / (0.15 * max(0, r - g) + 1)',
    'g * (1 - 1 / (0.15 * max(0, r - g) + 1))',
    '0',
  ],
  { space: 'srgb-linear', alpha: '1' },
);
const PBR_C = `color-mix(in srgb-linear, ${PBR_CA}, color(from var(--gamut--ht-p) srgb-linear calc(g / max(1e-7, 1 - r)) calc(g / max(1e-7, 1 - r)) calc(g / max(1e-7, 1 - r)) / calc(1 - r)))`;

// 4. ITU-R BT.2390-11 3-Channel Luminance-Preserving PQ Hermite EETF
// Hoisted scalar PQ endpoints (--gamut--ht-em, --gamut--ht-ex) + alpha-carried unregistered PQ pipeline
const BT_PQ_DECLS = [
  { name: '--gamut--ht-em', expr: pqOetfCss(`max(203 * ${H_VAR}, var(--gamut-pq-master, 10000))`) },
  { name: '--gamut--ht-ex', expr: `min(1, (${pqOetfCss(`203 * ${H_VAR}`)}) / max(1e-7, var(--gamut--ht-em)))` },
];
const BT_EM = 'var(--gamut--ht-em)';
const BT_EMAX = 'var(--gamut--ht-ex)';
const BT_S1 = stageColor(HT_A, ['r', 'g', 'b'], { space: 'srgb-linear', alpha: 'calc(1 / (1 + var(--gamut--ht-lum)))' });
const BT_S2A = pqOetfInAlpha(BT_S1, '203 * (1 - alpha) / max(1e-7, alpha)', 'srgb-linear');
const BT_S2 = stageColor(BT_S2A, ['r', 'g', 'b'], {
  space: 'srgb-linear',
  alpha: `calc(min(1, alpha / max(1e-7, ${BT_EM})))`,
});
const BT_T = `clamp(0, (alpha - (1.5 * ${BT_EMAX} - 0.5)) / max(1e-7, 1.5 * (1 - ${BT_EMAX})), 1)`;
const BT_S3 = stageColor(BT_S2, ['r', 'g', 'b'], {
  space: 'srgb-linear',
  alpha: `calc((min(alpha, 1.5 * ${BT_EMAX} - 0.5) + 0.5 * (1 - ${BT_EMAX}) * (1 - (1 - ${BT_T}) * (1 - ${BT_T}) * (1 - ${BT_T}))) * (${BT_EM}))`,
});
const { emStage: BT_S4, nitsFromEm: BT_NITS } = pqEotfNitsInAlpha(BT_S3, 'srgb-linear');
const BT_P = stageColor(BT_S4, ['r', 'g', 'b'], {
  space: 'srgb-linear',
  alpha: `calc(clamp(0, (${BT_NITS}) / max(1e-10, 203 * var(--gamut--ht-lum)), 1))`,
});
const BT_C = 'color-mix(in srgb-linear, var(--gamut--ht-p), color(from var(--gamut--ht-p) srgb-linear 0 0 0 / calc(1 - alpha)))';

// 5. Dolby Vision ICtCp Constant-Hue HDR Tone Mapper (0 pow(), 0 exp(), 0 log(), 0.00 deg hue drift!)
const IC_XYZ_IN = `color(from color(from ${HT_A} srgb-linear var(--gamut--ht-mo) / 1) xyz-d65 x y z / 1)`;
const IC_LMS_PQ = pqOetfStage(
  stageColor(
    mat3Color(IC_XYZ_IN, IC_XYZ_TO_LMS, { space: 'xyz-d65', alpha: '1' }),
    ['203 * max(0, x)', '203 * max(0, y)', '203 * max(0, z)'],
    { space: 'xyz-d65', alpha: '1' },
  ),
  'xyz-d65',
);
const IC_B = mat3Color(IC_LMS_PQ, IC_LMS_TO_IPT, { space: 'xyz-d65', alpha: '1', dropZero: true });
const IC_E1 = `min(1, x / max(1e-7, ${BT_EM}))`;
const IC_S1 = stageColor(HT_B, ['x', 'y', 'z'], {
  space: 'xyz-d65',
  alpha: `calc(clamp(0, (${IC_E1} - (1.5 * ${BT_EMAX} - 0.5)) / max(1e-7, 1.5 * (1 - ${BT_EMAX})), 1))`,
});
const IC_IOUT = `((min(${IC_E1}, 1.5 * ${BT_EMAX} - 0.5) + 0.5 * (1 - ${BT_EMAX}) * (1 - (1 - alpha) * (1 - alpha) * (1 - alpha))) * (${BT_EM}))`;
const IC_P = stageColor(IC_S1, [IC_IOUT, 'y', 'z'], {
  space: 'xyz-d65',
  alpha: `calc(min(1, (${IC_IOUT}) / max(1e-6, x)) * (1 - alpha * alpha))`,
});
// Single color-mix(): (I_out, Ct, Cp / sc) mixed with (I_out, 0, 0 / (1 - sc)) -> exact (I_out, sc*Ct, sc*Cp)!
const IC_IPT_OUT = 'color-mix(in xyz-d65, var(--gamut--ht-p), color(from var(--gamut--ht-p) xyz-d65 x 0 0 / calc(1 - alpha)))';
const IC_XYZ_OUT = mat3Color(
  pqEotfStage(mat3Color(IC_IPT_OUT, IC_IPT_TO_LMS, { space: 'xyz-d65', alpha: '1', dropOne: true }), 'xyz-d65', '* 10000 / 203'),
  IC_LMS_TO_XYZ,
  { space: 'xyz-d65', alpha: '1' },
);
const IC_C = `color(from ${IC_XYZ_OUT} srgb-linear var(--gamut--ht-mi) / 1)`;

// 6. Exact Closed-Form Inverse Khronos PBR Neutral (Follow-Up #1: 0 inner color-mix() -> full f32 in Chrome, WebKit & Firefox!)
const INV_M = `max(1, 2 * ${H_VAR} + 0.25 * ${H_VAR} * ${H_VAR})`;
const INV_PO = '((1 - alpha) / max(1e-7, alpha))';
const INV_PK = `min(${H_VAR}, min(${INV_PO}, 0.76) - 0.24 + 0.0576 / max(1e-6, 1 - max(${INV_PO}, 0.76)))`;
const INV_CA = stageColor(
  stageColor(HT_A, ['r', 'g', 'b'], { space: 'srgb-linear', alpha: 'calc(1 / (1 + max(r, g, b)))' }),
  ['r', 'g', 'b'],
  {
    space: 'srgb-linear',
    alpha: `calc(clamp(0, (${INV_PK} * (1 + 0.15 * max(0, ${INV_PK} - ${INV_PO})) / max(1e-7, ${INV_PO})) / (${INV_M}), 1))`,
  },
);
const INV_P = stageColor(
  stageColor(
    stageColor(HT_A, ['max(r, g, b)', H_VAR, INV_M], { space: 'srgb-linear', alpha: '1' }),
    ['r', 'min(g, min(r, 0.76) - 0.24 + 0.0576 / max(1e-6, 1 - max(r, 0.76)))', 'b'],
    { space: 'srgb-linear', alpha: '1' },
  ),
  [
    'clamp(0, (g * (1 + 0.15 * max(0, g - r)) / max(1e-7, r)) / b, 1)',
    '0.15 * g * max(0, g - r) / b',
    'b',
  ],
  { space: 'srgb-linear', alpha: '1' },
);
const INV_MIX = `color-mix(in srgb-linear, ${INV_CA}, color(from var(--gamut--ht-ip) srgb-linear calc(-1 * g / max(1e-7, 1 - r)) calc(-1 * g / max(1e-7, 1 - r)) calc(-1 * g / max(1e-7, 1 - r)) / calc(1 - r)))`;
const INV_B = stageColor(INV_MIX, ['r', 'g', 'b'].map((c) => `max(0, ${c} * ${INV_M})`), { space: 'srgb-linear', alpha: '1' });
const INV_OFF = stageColor(
  stageColor(HT_B, ['clamp(0, min(r, g, b), 0.04)', '0', '0'], { space: 'srgb-linear', alpha: '1' }),
  ['0.4 * sqrt(r) - r', '0.4 * sqrt(r) - r', '0.4 * sqrt(r) - r'],
  { space: 'srgb-linear', alpha: '1' },
);
const INV_C = stageColor(
  `color-mix(in srgb-linear, ${HT_B}, ${INV_OFF})`,
  ['2 * r', '2 * g', '2 * b'],
  { space: 'srgb-linear', alpha: '1' },
);

const METHOD_DECLS = {
  agx: [
    { name: '--gamut--ht-b', expr: AGX_B },
    { name: '--gamut--ht-c', expr: AGX_C },
  ],
  aces: [
    { name: '--gamut--ht-b', expr: ACES_B },
    { name: '--gamut--ht-c', expr: ACES_C },
  ],
  'pbr-neutral': [
    { name: '--gamut--ht-b', expr: PBR_B },
    { name: '--gamut--ht-p', expr: PBR_P },
    { name: '--gamut--ht-c', expr: PBR_C },
  ],
  bt2390: [
    { name: '--gamut--ht-p', expr: BT_P },
    { name: '--gamut--ht-c', expr: BT_C },
  ],
  ictcp: [
    { name: '--gamut--ht-b', expr: IC_B },
    { name: '--gamut--ht-p', expr: IC_P },
    { name: '--gamut--ht-c', expr: IC_C },
  ],
  'inv-pbr': [
    { name: '--gamut--ht-ip', expr: INV_P },
    { name: '--gamut--ht-b', expr: INV_B },
    { name: '--gamut--ht-c', expr: INV_C },
  ],
};

const targetDecls = (id) => [
  { name: '--gamut--ht-mi', expr: TARGET_MACROS[id].mi },
  { name: '--gamut--ht-mo', expr: TARGET_MACROS[id].mo },
  { name: '--gamut--ht-lum', expr: TARGET_MACROS[id].lum },
];

const HT_IN_DECL = { name: '--gamut--ht-a', expr: 'color(from var(--gamut-in, black) srgb-linear var(--gamut--ht-mi) / 1)' };
const HT_OUT_EXPR = `color(from color-mix(in srgb-linear, color(from ${HT_C} srgb-linear var(--gamut--ht-mo) / none), color(from var(--gamut-in, black) srgb-linear none none none / calc(0.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;
const HT_IN_DECL_CLS = { name: '--gamut--ht-a', expr: 'color(from var(--gamut--ht-in) srgb-linear var(--gamut--ht-mi) / 1)' };
const HT_OUT_EXPR_CLS = `color(from color-mix(in srgb-linear, color(from ${HT_C} srgb-linear var(--gamut--ht-mo) / none), color(from var(--gamut--ht-in) srgb-linear none none none / calc(0.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;

export function hdrTonePart({ sharedGuard = false } = {}) {
  const targetCls = { srgb: '.hdr-target-srgb', 'display-p3': '.hdr-target-p3', rec2020: '.hdr-target-rec2020' };
  const inVar = sharedGuard ? 'var(--gamut--zc-in)' : 'var(--gamut--ht-in)';
  const inDeclCls = { name: '--gamut--ht-a', expr: `color(from ${inVar} srgb-linear var(--gamut--ht-mi) / 1)` };
  const outExprCls = `color(from color-mix(in srgb-linear, color(from ${HT_C} srgb-linear var(--gamut--ht-mo) / none), color(from ${inVar} srgb-linear none none none / calc(0.5 + alpha / 2))) srgb-linear r g b / calc(2 * alpha - 1))`;
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.hdr-tone', { prop: '--gamut--ht-in', prefix: '--gamut--htq-' })}\n`;
  return `${guardCss}${compileFamilyClass({
    doc: `/* Live 3-channel HDR <color> tone mapper (AgX, BT.2390-11, Khronos PBR Neutral, ACES Filmic, Dolby ICtCp constant-hue, and closed-form Inverse PBR Neutral).
   .hdr-tone: In: --gamut-in (any unbounded CSS color, media white 1 = 203 cd/m²), --gamut-headroom (linear peak multiplier, default 1 SDR or auto 4 on (dynamic-range: high)),
   --gamut-pq-master (mastering peak cd/m² for bt2390/ictcp, default 10000), --gamut-method (agx|bt2390|pbr-neutral|aces|ictcp|inv-pbr or .gamut-hdr-<m>),
   --gamut-target (srgb|display-p3|rec2020 or .gamut-hdr-target-<t>). Out: --gamut-out (unbounded srgb-linear with preserved alpha). */`,
    registers: [
      colorReg('--gamut--ht-a'),
      colorReg('--gamut--ht-b'),
      colorReg('--gamut--ht-c'),
    ],
    rules: [
      {
        selector: '.hdr-tone',
        decls: [
          { name: '--gamut--ht-dr', expr: '1' },
          { name: '--gamut--ht-h', expr: H_EXPR },
          ...BT_PQ_DECLS,
          ...targetDecls('srgb'),
          inDeclCls,
          ...METHOD_DECLS.agx,
          { name: '--gamut-out', expr: outExprCls },
        ],
      },
    ],
    blocks: [
      // Automatic (dynamic-range: high) adaptive headroom when --gamut-headroom is unset (Follow-Up #3)
      {
        at: '@media (dynamic-range: high)',
        rules: [{ selector: '.hdr-tone', decls: [{ name: '--gamut--ht-dr', expr: '4' }] }],
      },
      // @container style() queries for ancestor --gamut-target and --gamut-method
      ...HDR_TONE_TARGETS.filter((id) => id !== 'srgb').map((id) => ({
        at: `@container style(--gamut-target: ${id})`,
        rules: [{ selector: '.hdr-tone', decls: targetDecls(id) }],
      })),
      ...HDR_TONE_METHODS.filter((m) => m !== 'agx').map((m) => ({
        at: `@container style(--gamut-method: ${m})`,
        rules: [{ selector: '.hdr-tone', decls: METHOD_DECLS[m] }],
      })),
      // Direct modifier classes override ancestor @container queries
      ...HDR_TONE_TARGETS.map((id) => ({
        selector: targetCls[id],
        decls: targetDecls(id),
      })),
      ...HDR_TONE_METHODS.map((m) => ({
        selector: `.hdr-${m}`,
        decls: METHOD_DECLS[m],
      })),
    ],
  })}`;
}

// Direct @function --gamut-hdr-tone(--gamut-in, --gamut-method, --gamut-headroom, --gamut-target)
export function hdrToneDirectFunction(pool) {
  const pickTarget = (field) => selectIf(
    '--gamut-target',
    HDR_TONE_TARGETS.map((id) => [id, TARGET_MACROS[id][field]]),
    'srgb',
  );
  const bExpr = selectIf('--gamut-method', [
    ['agx', AGX_B],
    ['aces', ACES_B],
    ['pbr-neutral', PBR_B],
    ['bt2390', HT_A],
    ['ictcp', IC_B],
    ['inv-pbr', INV_B],
  ], 'agx');
  const pExpr = selectIf('--gamut-method', [
    ['pbr-neutral', PBR_P],
    ['bt2390', BT_P],
    ['ictcp', IC_P],
    ['agx', 'black'],
    ['aces', 'black'],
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
      colorReg('--gamut--ht-a'),
      colorReg('--gamut--ht-b'),
      colorReg('--gamut--ht-c'),
    ],
    steps: [
      { name: '--gamut--ht-dr', expr: '1' },
      { name: '--gamut--ht-h', expr: H_EXPR },
      ...BT_PQ_DECLS,
      { name: '--gamut--ht-mi', expr: pickTarget('mi') },
      { name: '--gamut--ht-mo', expr: pickTarget('mo') },
      { name: '--gamut--ht-lum', expr: pickTarget('lum') },
      HT_IN_DECL,
      { name: '--gamut--ht-ip', expr: INV_P },
      { name: '--gamut--ht-b', expr: bExpr },
      { name: '--gamut--ht-p', expr: pExpr },
      { name: '--gamut--ht-c', expr: cExpr },
    ],
    media: [
      { cond: '(dynamic-range: high)', steps: [{ name: '--gamut--ht-dr', expr: '4' }] },
    ],
    outExpr: HT_OUT_EXPR,
  }, pool);
}
