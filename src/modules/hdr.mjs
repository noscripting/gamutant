// CSS Color HDR's spaces: .rec2100-pq, .rec2100-hlg, .rec2100-linear, .jzazbz, .jzczhz, .ictcp, .hdr-color, and .bt2390-pq.
// Canonical PartIR definitions emit BOTH pure-CSS class rules (0 @function, Blink MPC safe) and direct Chrome @function
// definitions (0 PostCSS asFunction() scraping, 0 applyBank() coupling) from one single source of truth.
import { ALPHA_SUPPORTS, NOT_ALPHA_SUPPORTS, hueRegs } from './common.mjs';
import { mat3Color, pipelineColor, stageColor } from './color-ir.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, schedulePartIr } from './part-ir.mjs';

const colorReg = (name) => ({ name, syntax: '<color>', initial: 'transparent' });
const numReg = (name, inherits = false) => ({ name, syntax: '<number>', initial: '0', inherits });
const pctReg = (name) => ({ name, syntax: '<percentage>', initial: '0%' });
const angReg = (name) => ({ name, syntax: '<angle>', initial: '0deg' });

// ---- 1. rec2100-pq, rec2100-hlg, rec2100-linear ----
const REC2100_M = [
  [0.63696, 0.14462, 0.16888],
  [0.2627, 0.678, 0.059302],
  [0, 0.028073, 1.061],
];
const REC2100_ARGS = ['r', 'g', 'b', 'alpha'].map((c) => `--gamut-rec2100-${c}`);
const REC2100_IN = 'color(xyz-d65 var(--gamut-rec2100-r, 0) var(--gamut-rec2100-g, 0) var(--gamut-rec2100-b, 0) / var(--gamut-rec2100-alpha, 1))';
const REC2100_XYZ = mat3Color('var(--gamut--r21-lin)', REC2100_M, { space: 'xyz-d65', alpha: 'alpha', dropZero: true });
const REC2100_HLG_STAGE = pipelineColor('var(--gamut--r21-in)', [
  (v) => `1.2581 * ${v} * ${v} + clamp(0, sign(${v} - 0.5), 1) * (exp(5.5918 * ${v} - 4.2876) + 0.089536 - 1.2581 * ${v} * ${v})`,
], { space: 'xyz-d65', alpha: 'alpha' });

// Unified PQ inverse EOTF shared by .rec2100-pq, .ictcp, .jzazbz and .jzczhz (in media-white units, 10000 / 203):
// --gamut--pq-k = 1/m2 (0.012683313515655966) for rec2100-pq/ictcp, 1/(1.7*m2) (0.007460772656268214) for jzazbz/jzczhz;
// --gamut--pq-s = 0 for unsigned rec2100-pq/ictcp (clamps c <= 0 since sign(c)*|c|^k - 1 <= -1 => 0.1640625 + u < 0),
// and -1e9 for signed jzazbz/jzczhz.
const PQ_EOTF_K_STD = '(32 / 2523)';
const PQ_EOTF_K_JZ = '(320 / 42891)';
const pqEotfExpr = (src, k, s) => pipelineColor(src, [
  (c) => `sign(${c}) * exp(${k} * log(max(1e-30, abs(${c})))) - 1`,
  (c) => `max(${s}, 21 / 128 + ${c}) / max(1e-9, 21 / 128 - 299 / 16 * ${c})`,
  (c) => `sign(${c}) * exp(8192 / 1305 * log(max(1e-30, abs(${c})))) * 10000 / 203`,
], { space: 'xyz-d65', alpha: 'alpha' });
const PQ_EOTF_SHARED = pqEotfExpr('var(--gamut--pq-in)', 'var(--gamut--pq-k)', 'var(--gamut--pq-s)');
const REC2100_PQ_STAGE = pqEotfExpr('var(--gamut--r21-in)', PQ_EOTF_K_STD, '0');

const REC2100_IR = {
  helper: {
    fnName: '--gamut--rec2100-xyz',
    args: ['--gamut--r21-lin'],
    result: REC2100_XYZ,
    returnType: '<color>',
  },
  parts: [
    {
      name: 'rec2100-pq',
      args: REC2100_ARGS,
      steps: [{ name: '--gamut--r21-in', expr: REC2100_IN, fnInline: true }],
      fnResult: `--gamut--rec2100-xyz(--gamut--pq-eotf(var(--gamut--r21-in), ${PQ_EOTF_K_STD}, 0))`,
    },
    {
      name: 'rec2100-hlg',
      args: REC2100_ARGS,
      steps: [{ name: '--gamut--r21-in', expr: REC2100_IN, fnInline: true }],
      fnResult: `--gamut--rec2100-xyz(${REC2100_HLG_STAGE})`,
    },
    {
      name: 'rec2100-linear',
      args: REC2100_ARGS,
      fnResult: `--gamut--rec2100-xyz(${REC2100_IN})`,
    },
  ],
};

// CSS Color HDR's rec2100-pq, rec2100-hlg and rec2100-linear: decoded to linear BT.2100 RGB (media white at 1), then
// BT.2020's matrix to XYZ D65. Out: color(xyz-d65 ...), Y 1 at media white and up to 49 (PQ's 10,000 cd/m²) above it.
export function rec2100Part({ sharedPq = false } = {}) {
  return compileFamilyClass({
    doc: `/* CSS Color HDR's rec2100-pq, rec2100-hlg and rec2100-linear color spaces; #10460 (PQ's
   absolute luminance, media white at 203 cd/m²) and #11346 (media white). .rec2100-pq,
   .rec2100-hlg, .rec2100-linear: In: --gamut-rec2100-r, -g, -b (the encoded channels, 0 to 1; linear's media white
   is 1 and HDR runs above it; none is 0, CSS Color 4 §4.4) and --gamut-rec2100-alpha (default 1). Out: --gamut-out, color(xyz-d65 …) decoded as
   the spec's sample code does: media white (PQ 0.5807, HLG 0.75, linear 1) is white, Y 1, and brighter colors keep
   Y above 1 for a screen that shows them. */`,
    registers: [colorReg('--gamut--r21-in')],
    rules: [
      {
        selector: '.rec2100-pq, .rec2100-hlg, .rec2100-linear',
        decls: [
          { name: '--gamut--r21-in', expr: REC2100_IN },
          { name: '--gamut-out', expr: REC2100_XYZ },
        ],
      },
      {
        selector: '.rec2100-pq',
        decls: sharedPq
          ? [
            { name: '--gamut--pq-in', expr: 'var(--gamut--r21-in)' },
            { name: '--gamut--r21-lin', expr: 'var(--gamut--pq-lin)' },
          ]
          : [{ name: '--gamut--r21-lin', expr: REC2100_PQ_STAGE }],
      },
      { selector: '.rec2100-hlg', decls: [{ name: '--gamut--r21-lin', expr: REC2100_HLG_STAGE }] },
      { selector: '.rec2100-linear', decls: [{ name: '--gamut--r21-lin', expr: 'var(--gamut--r21-in)' }] },
    ],
  });
}

// ---- 2. jzazbz, jzczhz, ictcp ----
const JZ_IZ = '((x + 1.63e-11) / (0.44 + 0.56 * x))';
const JZ_PQ = [
  [1, 0.13861, 0.058047],
  [1, -0.13861, -0.058047],
  [1, -0.096019, -0.81189],
];
const JZ_XYZ = [
  [1.9242, -1.0048, 0.037651],
  [0.35032, 0.72648, -0.065384],
  [-0.090983, -0.31273, 1.5228],
];
const IC_PQ = [
  [1, 0.008609, 0.11103],
  [1, -0.008609, -0.11103],
  [1, 0.56003, -0.32063],
];
const IC_XYZ = [
  [2.07015, -1.32635, 0.206651],
  [0.364739, 0.680566, -0.0453045],
  [-0.0497472, -0.049261, 1.18807],
];

const JZ_PQ_IN = mat3Color(stageColor('var(--gamut--jz-in)', [JZ_IZ, 'y', 'z'], { space: 'xyz-d65', alpha: 'alpha' }), JZ_PQ, { space: 'xyz-d65', alpha: 'alpha' });
const JZ_LMS_EXPR = `--gamut--pq-eotf(${JZ_PQ_IN}, ${PQ_EOTF_K_JZ}, -1e9)`;
const JZ_OUT_EXPR = stageColor(
  mat3Color('var(--gamut--pq-lin)', JZ_XYZ, { space: 'xyz-d65', alpha: 'alpha' }),
  ['(x + 0.15 * z) / 1.15', '(y - 0.34 * (x + 0.15 * z) / 1.15) / 0.66', 'z'],
  { space: 'xyz-d65', alpha: 'alpha' },
);

const HDR_SCALE = { jzazbz: 0.21, jzczhz: 0.26, ictcp: 0.5 };
const HDR_FN_IN_REGS = [0, 1, 2].flatMap((k) => [numReg(`--gamut--hn${k}`), pctReg(`--gamut--hp${k}`)]);
const HDR_FN_IN_STEPS = [0, 1, 2].flatMap((k) => [
  { name: `--gamut--hn${k}`, expr: `var(--gamut--hc${k}, 0)` },
  { name: `--gamut--hp${k}`, expr: `var(--gamut--hc${k}, 0%)` },
]);
const HDR_FN_IN_OUT = 'color(from color-mix(in xyz-d65, color(xyz-d65 var(--gamut--hn0) var(--gamut--hn1) var(--gamut--hn2)), color(xyz-d65 var(--gamut--hp0) calc(var(--gamut--hp1) * var(--gamut--hs1)) calc(var(--gamut--hp2) * var(--gamut--hs1)))) xyz-d65 calc(2 * x) calc(2 * y) calc(2 * z) / var(--gamut--ha, 1))';
const hdrFnInCall = (fn, chs) => `--gamut--hdr-in(${chs.map((c) => (c ? `var(--gamut-${fn}-${c}, 0)` : '0')).join(', ')}, ${HDR_SCALE[fn]}, var(--gamut-${fn}-alpha, 1))`;

// Unified class-side input pack for .jzazbz, .jzczhz, and .ictcp with ZERO <percentage> @property registers:
// channel 0 (jz / i, where 100% = 1) reads directly through <color> reg --gamut--hc0 (accepts <number>, <percentage>,
// none -> 0, and invalid -> transparent -> 0); channels 1..2 use <color> reg + <number> reg:
//   vn + S * (vcol - vn)  gives exact number when input is <number> (vcol == vn), exact S*pct when <percentage> (vn == 0),
//   and 0 on none or invalid (both 0). Reuses existing v0..v2 and vn0..vn1 bank slots, eliminating all 3 vp0..2 @property!
const HDR_CLASS_IN_REGS = [
  colorReg('--gamut--hc0'), colorReg('--gamut--hc1'), colorReg('--gamut--hc2'),
  numReg('--gamut--hn1'), numReg('--gamut--hn2'),
];
const hdrClassInSteps = (fn, chs) => [
  { name: '--gamut--hc0', expr: `color(xyz-d65 var(--gamut-${fn}-${chs[0]}, 0) 0 0)` },
  { name: '--gamut--hc1', expr: `color(xyz-d65 var(--gamut-${fn}-${chs[1]}, 0) 0 0)` },
  { name: '--gamut--hn1', expr: `var(--gamut-${fn}-${chs[1]}, 0)` },
  ...(chs[2]
    ? [
      { name: '--gamut--hc2', expr: `color(xyz-d65 var(--gamut-${fn}-${chs[2]}, 0) 0 0)` },
      { name: '--gamut--hn2', expr: `var(--gamut-${fn}-${chs[2]}, 0)` },
    ]
    : []),
];
const HDR_CLASS_IN = 'color(from color-mix(in xyz-d65, color-mix(in xyz-d65, color(from var(--gamut--hc0) xyz-d65 calc(x + 0) none none / 1), color(from var(--gamut--hc1) xyz-d65 none calc(var(--gamut--hn1) + var(--gamut--hs1) * (x - var(--gamut--hn1))) none / none)), color(from var(--gamut--hc2) xyz-d65 none none calc(var(--gamut--hn2) + var(--gamut--hs1) * (x - var(--gamut--hn2))) / none)) xyz-d65 x y z / var(--gamut--ha))';

const JZ_H = hueRegs('--gamut--jz-', '--gamut-jzczhz-hz');
const JZAZBZ_IN = hdrFnInCall('jzazbz', ['jz', 'az', 'bz']);
const JZCZHZ_IN = stageColor(hdrFnInCall('jzczhz', ['jz', 'cz', 0]), ['x', `y * cos(${JZ_H.angle})`, `y * sin(${JZ_H.angle})`], { space: 'xyz-d65', alpha: 'alpha' });
// Zero-<angle>-@property hue decoder for .jzczhz (err < 2.6e-6, float32 in all 3 engines, published OKLab matrices):
// oklch(0.5 1 hz) -> antisymmetric oklab(0.99, +-0.002*cos, +-0.002*sin) -> OK_XYZ_TO_LMS -> OK_LMS_TO_OKLAB.
const OK_XYZ_TO_LMS = [
  [0.819022, 0.361906, -0.128874],
  [0.032984, 0.929287, 0.036145],
  [0.048177, 0.26424, 0.633548],
];
const JZ_P = 'oklab(from var(--gamut--hc2) .99 calc(.002 * (alpha * a + 1 - alpha)) calc(.002 * alpha * b) / 1)';
const JZ_N = 'oklab(from var(--gamut--hc2) .99 calc(-.002 * (alpha * a + 1 - alpha)) calc(-.002 * alpha * b) / 1)';
const JZ_D = `color-mix(in xyz-d65, ${JZ_P}, color(from ${JZ_N} xyz-d65 calc(-1 * x) calc(-1 * y) calc(-1 * z) / 1))`;
const JZ_LMS = mat3Color(JZ_D, OK_XYZ_TO_LMS, { space: 'xyz-d65', alpha: '1' });
const JZ_CS_XYZ = `color(from ${JZ_LMS} xyz-d65 calc(1.978 * x - 2.42859 * y + 0.450594 * z) none calc(0.025904 * x + 0.782772 * y - 0.808676 * z) / none)`;
const JZ_AB_XYZ = `color(from color-mix(in xyz-d65, color(from var(--gamut--hdr-in) xyz-d65 none y none / 1), ${JZ_CS_XYZ}) xyz-d65 none calc(170.05 * y * x) calc(170.05 * y * z) / 1)`;
const JZCZHZ_CLASS_IN = `color(from color-mix(in xyz-d65, color(from var(--gamut--hdr-in) xyz-d65 x none none / none), ${JZ_AB_XYZ}) xyz-d65 x y z / var(--gamut--ha))`;
const ICTCP_PQ_IN = mat3Color(hdrFnInCall('ictcp', ['i', 'ct', 'cp']), IC_PQ, { space: 'xyz-d65', alpha: 'alpha' });
const ICTCP_CLASS_PQ_IN = mat3Color('var(--gamut--hdr-in)', IC_PQ, { space: 'xyz-d65', alpha: 'alpha' });
const ICTCP_LMS_EXPR = `--gamut--pq-eotf(${ICTCP_PQ_IN}, ${PQ_EOTF_K_STD}, 0)`;
const ICTCP_OUT_EXPR = mat3Color('var(--gamut--pq-lin)', IC_XYZ, { space: 'xyz-d65', alpha: 'alpha' });

const HDR_SPACES_IR = {
  helper: {
    fnName: '--gamut--jzazbz-core',
    args: ['--gamut--jz-in <color>: transparent'],
    steps: [{ name: '--gamut--pq-lin', expr: JZ_LMS_EXPR, fnInline: true }],
    result: JZ_OUT_EXPR,
    returnType: '<color>',
  },
  parts: [
    {
      name: 'jzazbz',
      args: ['jz', 'az', 'bz', 'alpha'].map((x) => `--gamut-jzazbz-${x}`),
      fnResult: `--gamut--jzazbz-core(${JZAZBZ_IN})`,
    },
    {
      name: 'jzczhz',
      args: ['jz', 'cz', 'hz', 'alpha'].map((x) => `--gamut-jzczhz-${x}`),
      registers: [numReg('--gamut--jz-hn'), angReg('--gamut--jz-ha')],
      steps: [
        { name: '--gamut--jz-hn', expr: 'var(--gamut-jzczhz-hz, 0)' },
        { name: '--gamut--jz-ha', expr: 'var(--gamut-jzczhz-hz, 0deg)' },
      ],
      fnResult: `--gamut--jzazbz-core(${JZCZHZ_IN})`,
    },
    {
      name: 'ictcp',
      args: ['i', 'ct', 'cp', 'alpha'].map((x) => `--gamut-ictcp-${x}`),
      steps: [{ name: '--gamut--pq-lin', expr: ICTCP_LMS_EXPR, fnInline: true }],
      outExpr: ICTCP_OUT_EXPR,
    },
  ],
};

// CSS Color HDR's jzazbz(), jzczhz() and ictcp(), decoded to XYZ D65 relative to media white (Y 1 at 203 cd/m²).
export function hdrSpacesPart() {
  return compileFamilyClass({
    doc: `/* CSS Color HDR's jzazbz(), jzczhz() and ictcp(). .jzazbz: In: --gamut-jzazbz-jz, -az, -bz,
   -alpha. .jzczhz: --gamut-jzczhz-jz, -cz, -hz (degrees or an angle, as oklch()'s; none 0), -alpha. .ictcp:
   --gamut-ictcp-i, -ct, -cp, -alpha. A channel none is 0 (CSS Color 4 §4.4); a percentage takes CSS Color HDR's
   reference range (100%: Jz and I 1, az and bz 0.21, Cz 0.26, Ct and Cp 0.5); any other input reads as 0.
   Out: --gamut-out, color(xyz-d65 …) with media white (203 cd/m²) at Y 1; brighter colors keep Y above 1. */`,
    registers: HDR_CLASS_IN_REGS,
    rules: [
      {
        selector: '.rec2100-pq, .ictcp, .jzazbz, .jzczhz',
        decls: [
          { name: '--gamut--pq-lin', expr: PQ_EOTF_SHARED },
        ],
      },
      {
        selector: '.rec2100-pq, .ictcp',
        decls: [
          { name: '--gamut--pq-k', expr: PQ_EOTF_K_STD },
          { name: '--gamut--pq-s', expr: '0' },
        ],
      },
      {
        selector: '.jzazbz, .jzczhz, .ictcp',
        decls: [
          { name: '--gamut--hdr-in', expr: HDR_CLASS_IN },
        ],
      },
      {
        selector: '.jzazbz',
        decls: [
          ...hdrClassInSteps('jzazbz', ['jz', 'az', 'bz']),
          { name: '--gamut--hs1', expr: '0.21' },
          { name: '--gamut--ha', expr: 'var(--gamut-jzazbz-alpha, 1)' },
          { name: '--gamut--jz-in', expr: 'var(--gamut--hdr-in)' },
        ],
      },
      {
        selector: '.jzczhz',
        decls: [
          ...hdrClassInSteps('jzczhz', ['jz', 'cz', 0]),
          { name: '--gamut--hc2', expr: 'oklch(from oklch(.5 1 var(--gamut-jzczhz-hz, 0)) .5 1 calc(h) / 1)' },
          { name: '--gamut--hs1', expr: '0.26' },
          { name: '--gamut--ha', expr: 'var(--gamut-jzczhz-alpha, 1)' },
          { name: '--gamut--jz-in', expr: JZCZHZ_CLASS_IN },
        ],
      },
      {
        selector: '.jzazbz, .jzczhz',
        decls: [
          { name: '--gamut--pq-k', expr: PQ_EOTF_K_JZ },
          { name: '--gamut--pq-s', expr: '-1e9' },
          { name: '--gamut--pq-in', expr: JZ_PQ_IN },
          { name: '--gamut-out', expr: JZ_OUT_EXPR },
        ],
      },
      {
        selector: '.ictcp',
        decls: [
          ...hdrClassInSteps('ictcp', ['i', 'ct', 'cp']),
          { name: '--gamut--hs1', expr: '0.5' },
          { name: '--gamut--ha', expr: 'var(--gamut-ictcp-alpha, 1)' },
          { name: '--gamut--pq-in', expr: ICTCP_CLASS_PQ_IN },
          { name: '--gamut-out', expr: ICTCP_OUT_EXPR },
        ],
      },
    ],
  });
}

// ---- 3. hdr-color ----
const HDR_C = (k) => `var(--gamut--hd-c${k})`;
const HDR_F = (k) => `var(--gamut--hd-f${k})`;
const HDR_W = 'var(--gamut--hw)';
const hdrPair = (ch, X = HDR_F) => `color-mix(in xyz-d65, color(from ${X(1)} xyz-d65 ${ch} none none / none), color(from ${X(2)} xyz-d65 none ${ch} none / none))`;
// Factor 203 cd/m² out of CSS Color HDR §5.1: e = 0.001 / 203 = 4.926108e-6, ordering (x - min(0, x, y)) + e
// to avoid float32 cancellation on negative channels.
const HDR_E = '4.926e-6';
const HDR_SCALE_MACRO = `calc((x - min(0, x, y)) + ${HDR_E}) calc((y - min(0, x, y)) + ${HDR_E}) calc(${HDR_E} - min(0, x, y)) / none`;
const HDR_POW_MACRO = `calc(x * exp(${HDR_W} * log(y / x)) - z)`;
const hdrChan = (ch, i) => `color(from color(from ${hdrPair(ch)} xyz-d65 var(--gamut--hd-s)) xyz-d65 ${[0, 1, 2].map((j) => (j === i ? 'var(--gamut--hd-p)' : 'none')).join(' ')} / none)`;
const HDR_ALPHA = `color-mix(in xyz-d65, color(from ${HDR_C(1)} xyz-d65 none none none / calc(alpha / 2 + 0.5)), color(from ${HDR_C(2)} xyz-d65 none none none / calc(alpha / 2 + 0.5)) calc(${HDR_W} * 100%))`;
const HDR_OUT_EXPR = `color(from color-mix(in xyz-d65, color-mix(in xyz-d65, ${hdrChan('x', 0)}, ${hdrChan('y', 1)}), color-mix(in xyz-d65, ${hdrChan('z', 2)}, ${HDR_ALPHA})) xyz-d65 x y z / calc(alpha * 2 - 1))`;

// Shared single-input noneHue pipeline (.okhsl-from, .hdr-color input 1, .alpha) inside @supports not alpha():
// 3-flag 1-stage mux (s=keep src, a=oklch hop, b=lch hop) writes --gamut--nh1-g (<color> reg) and --gamut--nh1-out
// directly without an intermediate h register, eliminating 2 redundant ~900 B noneHue copies across okhsl-from and alpha.
const NH_HOP = 'max(0, sign(min(0.001, max(c, h) - 0.001) - l))';
export const NH_SHARED_DECLS = [
  { name: '--gamut--nh-m', expr: NH_HOP },
  { name: '--gamut--nh-s', expr: 'none none none / calc(1 - var(--gamut--nh-m))' },
  { name: '--gamut--nh-a', expr: 'none none none / calc(var(--gamut--nh-m) * max(0, sign(c - h)))' },
  { name: '--gamut--nh-b', expr: 'none none none / calc(var(--gamut--nh-m) * max(0, sign(h - c)))' },
];
export function compactNoneHue(src, prefix) {
  const r = (n) => `var(${prefix}${n})`;
  const fl = (k) => `oklch(from ${r('g')} var(--gamut--nh-${k}))`;
  const w = (space, kw, c, f) => `color-mix(in ${space}, color(from ${c} ${space} ${kw} / none), ${f} 0%)`;
  return {
    reg: colorReg(`${prefix}g`),
    decls: [
      { name: `${prefix}a`, expr: `oklch(from ${src} l c calc(h) / 1)` },
      { name: `${prefix}b`, expr: `lch(from ${src} l c calc(h))` },
      { name: `${prefix}g`, expr: `color-mix(in oklch, color-mix(in oklch, oklch(from color(from ${src} xyz-d65 x y z) c none none / none), oklch(from ${r('a')} none c none / none)), oklch(from ${r('b')} none none c / none))` },
    ],
    pick: (space, kw) => `color-mix(in ${space}, color-mix(in ${space}, ${w(space, kw, src, fl('s'))}, ${w(space, kw, r('a'), fl('a'))}), ${w(space, kw, r('b'), fl('b'))})`,
  };
}
const NH1 = compactNoneHue('var(--gamut--nh1-in)', '--gamut--nh1-');
export const NH1_REG = NH1.reg;

const HDR_COLOR_IR = {
  name: 'hdr-color',
  args: ['--gamut-hdr-1', '--gamut-hdr-h1', '--gamut-hdr-2', '--gamut-hdr-h2', '--gamut-headroom'],
  registers: [numReg('--gamut--hh'), numReg('--gamut--hw'), colorReg('--gamut--hd-f1'), colorReg('--gamut--hd-f2')],
  steps: [
    { name: '--gamut--hd-c1', expr: 'var(--gamut-hdr-1, var(--gamut-hdr-2))' },
    { name: '--gamut--hd-c2', expr: 'var(--gamut-hdr-2, var(--gamut-hdr-1))' },
    { name: '--gamut--hd-s', expr: HDR_SCALE_MACRO },
    { name: '--gamut--hd-p', expr: HDR_POW_MACRO },
    { name: '--gamut--hh', expr: 'var(--gamut-headroom, 0)' },
    { name: '--gamut--hw', expr: 'progress(var(--gamut--hh), var(--gamut-hdr-h1, 0), var(--gamut-hdr-h2, 1))' },
    { name: '--gamut--hd-f1', expr: HDR_C(1), when: 'alpha' },
    { name: '--gamut--hd-f2', expr: HDR_C(2), when: 'alpha' },
  ],
  outExpr: HDR_OUT_EXPR,
};

// CSS Color HDR §5's hdr-color(): absolute-XYZ geometric interpolation at target headroom.
export function hdrColorPart() {
  const nh2 = compactNoneHue(HDR_C(2), '--gamut--hn2-');
  return compileFamilyClass({
    doc: `/* CSS Color HDR's hdr-color(). .hdr-color: In: --gamut-hdr-1 and --gamut-hdr-2, two colors (either alone is used
   at every headroom); --gamut-hdr-h1 (default 0) and --gamut-hdr-h2 (default 1), their headrooms, which differ (the
   draft gives no default); --gamut-headroom, the screen's (default 0, an SDR screen: CSS reads no headroom; a value
   not a number reads as 0). Out: --gamut-out in xyz-d65, the colors interpolated in absolute XYZ as CSS Color HDR §5.1
   writes it (where a channel is below 0, its eps grows by the most negative), alpha by the same weights. */`,
    registers: [
      numReg('--gamut--hw'),
      numReg('--gamut--hh'),
      NH1_REG,
      nh2.reg,
      colorReg('--gamut--hd-f1'), colorReg('--gamut--hd-f2'),
    ],
    rules: [
      {
        selector: '.hdr-color',
        decls: [
          { name: '--gamut--hd-c1', expr: 'var(--gamut-hdr-1, var(--gamut-hdr-2))' },
          { name: '--gamut--hd-c2', expr: 'var(--gamut-hdr-2, var(--gamut-hdr-1))' },
          { name: '--gamut--hd-s', expr: HDR_SCALE_MACRO },
          { name: '--gamut--hd-p', expr: HDR_POW_MACRO },
          { name: '--gamut--hh', expr: 'var(--gamut-headroom, 0)' },
          { name: '--gamut--hw', expr: 'progress(var(--gamut--hh), var(--gamut-hdr-h1, 0), var(--gamut-hdr-h2, 1))' },
          { name: '--gamut-out', expr: HDR_OUT_EXPR },
        ],
      },
      {
        wrap: NOT_ALPHA_SUPPORTS,
        selector: '.okhsl-from, .hdr-color',
        decls: [
          ...NH_SHARED_DECLS,
          ...NH1.decls,
          { name: '--gamut--nh1-out', expr: NH1.pick('xyz-d65', 'x y z') },
        ],
      },
      {
        wrap: NOT_ALPHA_SUPPORTS,
        selector: '.hdr-color',
        decls: [
          { name: '--gamut--nh1-in', expr: HDR_C(1) },
          { name: '--gamut--hd-f1', expr: 'var(--gamut--nh1-out)' },
          ...nh2.decls,
          { name: '--gamut--hd-f2', expr: nh2.pick('xyz-d65', 'x y z') },
        ],
      },
      {
        wrap: ALPHA_SUPPORTS,
        selector: '.hdr-color',
        decls: [
          { name: '--gamut--hd-f1', expr: HDR_C(1) },
          { name: '--gamut--hd-f2', expr: HDR_C(2) },
        ],
      },
    ],
  });
}

// ---- 4. bt2390-pq ----
// Exact partial-fraction identity: (c1 + c2*y)/(1 + c3*y) = (c2/c3) + (c1 - c2/c3)/(1 + c3*y),
// so each PQ encode reads y = exp(m1*log(max(1e-30, L)) - m1*log(10000)) only ONCE (0 pow(), 0 internal @property).
const PQ_M1 = 0.159302;
const PQ_M2 = 78.8438;
const PQ_C3 = 18.6875;
const PQ_A = 1.00878;
const PQ_B = 0.172842;
const PQ_OFF = 1.46723;
const PQ_P = '--gamut--pq-';
const pqV = (k) => `var(${PQ_P}${k})`;
const pqEncodeExpr = (lumExpr) => `exp(${PQ_M2} * log(${PQ_A} - ${PQ_B} / (1 + ${PQ_C3} * exp(${PQ_M1} * log(max(1e-30, ${lumExpr})) - ${PQ_OFF}))))`;
const PQ_SIG = pqV('sig');
const BT2390_STEPS = [
  { name: `${PQ_P}sig`, expr: 'var(--gamut-pq-signal, .58069)' },
  { name: `${PQ_P}M`, expr: pqEncodeExpr('var(--gamut-pq-master, 1000)') },
  { name: `${PQ_P}D`, expr: `min(${pqV('M')}, ${pqEncodeExpr('var(--gamut-pq-display, 203)')})` },
  { name: `${PQ_P}B`, expr: pqEncodeExpr('var(--gamut-pq-master-black, 0)') },
  { name: `${PQ_P}F`, expr: pqEncodeExpr('var(--gamut-pq-display-black, 0)') },
  { name: `${PQ_P}K`, expr: `calc(1.5 * ${pqV('D')} - .5 * ${pqV('M')})` },
  { name: `${PQ_P}base`, expr: `calc(min(${PQ_SIG}, ${pqV('K')}) + (${pqV('D')} - ${pqV('K')}) * (1 - exp(3 * log(max(1e-30, 1 - progress(${PQ_SIG}, ${pqV('K')}, ${pqV('M')}))))))` },
  { name: `${PQ_P}u`, expr: `max(0, (${pqV('M')} - ${pqV('base')}) / max(1e-8, ${pqV('M')} - ${pqV('B')}))` },
];
const BT2390_OUT = `calc(${pqV('base')} + (${pqV('F')} - ${pqV('B')}) * exp(4 * log(max(1e-30, ${pqV('u')}))))`;

const BT2390_IR = schedulePartIr({
  name: 'bt2390-pq',
  doc: `/* ITU-R BT.2390-8 §5.4.1 / BT.2408 Annex 5 PQ Hermite EETF (0 animations).
   .bt2390-pq: In: --gamut-pq-signal (PQ code 0 to 1, default .5807), --gamut-pq-master (default 1000 cd/m²),
   --gamut-pq-display (default 203 cd/m²), --gamut-pq-master-black (default 0), --gamut-pq-display-black (default 0).
   Out: --gamut-pq-out (tone-mapped PQ code 0 to 1). */`,
  outProp: '--gamut-pq-out',
  returnType: '<number>',
  fallback: '0',
  args: ['--gamut-pq-signal', '--gamut-pq-master none', '--gamut-pq-display none', '--gamut-pq-master-black none', '--gamut-pq-display-black none'],
  publicRegisters: [numReg('--gamut-pq-out', true)],
  steps: BT2390_STEPS,
  outExpr: BT2390_OUT,
});

// ITU-R BT.2390-8 §5.4.1 / BT.2408 Annex 5 PQ Hermite EETF (0 animations, pure CSS cubic Hermite).
export function bt2390PqPart() {
  return compilePartClass(BT2390_IR);
}

// Direct @function map for all 8 HDR parts + their 4 shared helpers (0 PostCSS asFunction() scraping).
export function hdrDirectFunctions(pool) {
  const pqHelper = compileHelperFunction({
    fnName: '--gamut--pq-eotf',
    args: ['--gamut--pq-in: transparent', '--gamut--pq-k: 0', '--gamut--pq-s: 0'],
    result: PQ_EOTF_SHARED,
    returnType: null,
  }, pool);
  const hdrInHelper = compileHelperFunction({
    fnName: '--gamut--hdr-in',
    args: ['--gamut--hc0: 0', '--gamut--hc1: 0', '--gamut--hc2: 0', '--gamut--hs1 <number>: 0', '--gamut--ha: 1'],
    registers: HDR_FN_IN_REGS,
    steps: HDR_FN_IN_STEPS,
    result: HDR_FN_IN_OUT,
    returnType: null,
  }, pool);
  const r21Helper = compileHelperFunction(REC2100_IR.helper, pool);
  const jzHelper = compileHelperFunction(HDR_SPACES_IR.helper, pool);
  const byPart = new Map();
  for (const ir of REC2100_IR.parts) byPart.set(ir.name, compilePartFunction(schedulePartIr(ir), pool));
  for (const ir of HDR_SPACES_IR.parts) byPart.set(ir.name, compilePartFunction(schedulePartIr(ir), pool));
  byPart.set(HDR_COLOR_IR.name, compilePartFunction(schedulePartIr(HDR_COLOR_IR), pool));
  byPart.set(BT2390_IR.name, compilePartFunction(BT2390_IR, pool));
  return {
    helpersBefore: {
      'rec2100-pq': [pqHelper, r21Helper],
      jzazbz: [hdrInHelper, jzHelper],
    },
    byPart,
  };
}
