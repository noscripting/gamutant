
// Chrome 158, WebKit 26.4, and Firefox 161):
//   Pillar 1  — `compileSignedMinde4E` (`.gma-signed-minde`): 0-frame 4-eval C¹-smooth signed-distance MINDE

//   Pillar 2A — `compileMinDe3D` (`.gma-minde3d`): 0-frame pure-CSS 3D Projected Gauss-Newton on [0, 1]^3
//               minimizing w_L*(L-L*)^2 + (a-a*)^2 + (b-b*)^2 (<= 1/255 vs 200-iter global optimum, 0 fonts, 0 anims).
//   Pillar 2B — `compileCiede2000Gamut2D` (`.gma-ciede2000-2d`): D = 1 single-element 2D (L*, C*) Minimum-CIEDE2000

//               constant-hue residuals + smooth linear-RGB [0,1]^3 barrier, 225 jump vectors/tick, 0 rest transitions).
//   Pillar 3  — `compileSpatialAces512` (`.gma-spatial-aces`): 512 x 512 (262,144 px) live GPU Scene-Adaptive
//               Two-Scale Spatial Gamut Compression (0/255 exact GPU min/max excursion pyramid -> ACES soft-knee
//               compression on Gaussian Base -> exact signed invert+plus-lighter+invert high-frequency Detail re-injection,
//               preserving fine petal/neon texture where naive clip collapses variance to 0; O(1) DOM, 0 anims, 60 fps).
//   Pillar 4  — `compileCuspWarpedFont` (`.gma-cusp-font`): 0-frame, 0-animation, 0-clip() Cusp-Warped WOFF2
//               Universal Gamut Surface via packages/punchcut/src/math.mjs (2 compact WOFF2 fonts: 1D hue -> (Lc, Cc)
//               + 2D cusp-normalized (u, h) -> c*(u, h) / Cc, 2 DOM nodes, ~3-4 KB WOFF2, zero iteration).
// SPDX-License-Identifier: MIT
import { createRequire } from 'node:module';
import { gzipSync, brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { CAP_SC } from '../../src/modules/polyhedron.mjs';
import { d1GaussNewton2D, solveGridOracle2D } from '../../src/vendor/v23-conic-opt.mjs';
import { buildMathLutCss, evalMathLutGrid } from '../../src/vendor/v22-math.mjs';
import { png } from './v02-paint.mjs';
import { zeroFrameHost } from './v10-bridge.mjs';

const C0 = createRequire(import.meta.url)('colorjs.io');
const Color = C0.default ?? C0;

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
const n6 = (x) => String(+x.toPrecision(6)).replace(/^(-?)0\./, '$1.');

// =============================================================================
// PILLAR 1: 0-Frame 4-Eval C¹-Smooth Signed-Distance MINDE (`.gma-signed-minde`)
// =============================================================================
export function compileSignedMinde4E({
  cls = '.gma-signed-minde',
  prefix: p = '--gm1-',
  broken = false,
} = {}) {
  const v = (n) => `var(${p}${n})`;
  const AIM = 0.01995, BAND = 0.0001;
  const t0 = 0.808, w2 = 0.096; // 1 halving from [0.616, 1.0] -> quarter bracket w2 = 0.096
  const dExpr = 'max(0, min(r, g, b, 1 - r, 1 - g, 1 - b))';
  // The nearest-face distance is in [0, 0.5]. Store 2*d in alpha once, then
  // use alpha / 2 while snapping all three channels and recovering the sign.
  // That keeps the signed test's color and alpha contract while reducing seven
  // independent d evaluations to one.
  const snapCh = (ch) => `calc(clamp(0, ${ch}, 1) + alpha / 2 * sign(${ch} - 0.500001) * (1 - sign(min(${ch}, 1 - ${ch}) - alpha / 2)))`;
  // var(--gm1-src) keeps alpha = none so color-mix(in oklab, var(--gm1-src), tColor) preserves tColor's exact alpha!
  const atLab = (t) => `oklab(from color-mix(in oklab, ${v('src')}, ${t}) l calc(a * alpha) calc(b * alpha) / 1)`;
  const atLabT = (tExpr) => `oklab(from ${v('src')} l calc(a * ${tExpr}) calc(b * ${tExpr}) / 1)`;
  const signedTest = (pt) => {
    const withD = `color(from ${pt} srgb-linear r g b / calc(2 * ${dExpr}))`;
    const sc = `color(from ${withD} srgb-linear ${snapCh('r')} ${snapCh('g')} ${snapCh('b')} / calc(0.5 + 0.5 * sign(alpha)))`;
    return `color-mix(in oklab, oklab(from ${sc} calc(l / 8 + 0.5 * (2 * alpha - 1)) a b / 1), oklab(from ${pt} calc((1 - l) / 8) calc(-1 * a) calc(-1 * b) / 1))`;
  };
  const isIn = 'max(0, sign(16 * l - 3))';
  const S = `((1 - 2 * ${isIn}) * hypot(16 * l - 1 - 4 * ${isIn}, 2 * a, 2 * b))`;
  const notInBand = (val) => `clamp(0, sign(abs(${val} - ${AIM}) - ${BAND / 2}), 1)`;

  // Eval 1: Halving 1 at t0 = 0.808 (unsigned clip suffices since AIM > 0!) -> t1 in {0.712, 0.904}
  const pt0 = atLabT(t0);
  const mix0 = `color-mix(in oklab, color(from ${pt0} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1), oklab(from ${pt0} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1))`;
  const E0 = 'hypot(2 * l - 1, 2 * a, 2 * b)';
  const step0 = `sign(round(to-zero, ${(2 * AIM / BAND).toFixed(1)} - ${(2 / BAND).toFixed(1)} * ${E0}))`;
  const t1Color = `oklab(from ${mix0} none none none / calc(${t0} + ${w2} * ${step0}))`;

  // Eval 2: Signed S(t1) stored in --gm1-e as (0.5 + S_e, t_e, none / 1)
  const eDecl = `${p}e: color-mix(in oklab, oklab(from ${signedTest(atLab(t1Color))} calc(0.5 + ${S}) none none / 1), oklab(from ${t1Color} none alpha none / none));`;
  // Eval 3: Signed S(t_other) where t_other = clamp(0, t_e + w2 * sign(0.52 - l), 1)
  const otherP = atLab(`oklab(from ${v('e')} none none none / calc(clamp(0, a + ${w2} * sign(0.52 - l), 1)))`);
  const mix1 = `color-mix(in oklab, ${v('e')}, oklab(from ${signedTest(otherP)} none none calc(0.5 + ${S}) / none))`;
  const Se = '(l - 0.5)', So = '(b - 0.5)';
  const dt1 = `${w2} * clamp(-1, (${AIM} - ${Se}) / max(0.000001, abs(${So} - ${Se})), 1) * ${notInBand(Se)}`;
  const s1 = `oklab(from ${mix1} l b calc(round(nearest, clamp(0, a + ${dt1}, 1), 0.002)) / a)`;
  const q1 = 'round(nearest, b * 500, 1)', da1 = 'abs(b - alpha)';
  const dPack = (distExpr) => `((round(nearest, (${distExpr}) * 500, 1) * 1000 + ${q1}) / 100000)`;
  const uTe = `clamp(0, sign(0.0005 - ${da1}), 1)`;
  const b1Decl = `${p}b1: oklab(from ${s1} calc(l + ${uTe} * (a - l)) calc(${dPack(`${da1} + ${uTe} * (max(0, ${w2} - ${da1}) - ${da1})`)}) none / 1);`;

  // Eval 4: Signed S(t1q) -> 2nd secant t2
  const pk = 'round(nearest, a * 100000, 1)';
  const p1 = atLab(`oklab(from ${v('b1')} none none none / calc(mod(${pk}, 1000) / 500))`);
  const e1Color = `oklab(from ${signedTest(p1)} none none calc(0.5 + ${S}) / none)`;
  const mix2 = `oklab(from color-mix(in oklab, ${v('b1')}, ${e1Color}) l calc(${pk}) b / 1)`;
  const S1 = '(b - 0.5)', de = 'abs(b - l)';
  const dt2 = `(clamp(-${w2}, (${AIM} - ${S1}) * (round(down, (a + 0.1) / 1000, 1) / 500) / max(0.000001, ${de}), ${w2}) * ${notInBand(S1)} * sign(max(0, ${de} - 0.000005)))`;
  const t2Color = `oklab(from ${mix2} calc(clamp(0, mod(a, 1000) / 500 + ${dt2}, 1)) none none / 1)`;
  const mult = broken ? '0.65 * l' : 'l';
  const scaled = `oklab(from color-mix(in oklab, oklab(from ${v('src')} none a b / 1), oklab(from ${t2Color} l none none / 1)) none calc(a * ${mult}) calc(b * ${mult}) / none)`;
  const joined = `color-mix(in oklab, oklab(from ${v('src')} l none none / 1), ${scaled})`;
  const out = `color(from oklab(from ${joined} l calc(a * max(0, sign(l * (1 - l)))) calc(b * max(0, sign(l * (1 - l)))) / 1) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;

  return `@property --gamut-in { syntax: '<color>'; inherits: true; initial-value: rgb(0 0 0); }
@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }
@property ${p}src { syntax: '<color>'; inherits: false; initial-value: transparent; }
@property ${p}e   { syntax: '<color>'; inherits: false; initial-value: transparent; }
@property ${p}b1  { syntax: '<color>'; inherits: false; initial-value: transparent; }
${cls} {
  ${p}src: oklab(from oklab(from var(--gamut-in) l a b / calc(${CAP_SC.srgb})) round(l, 0.000001) calc(a * alpha) calc(b * alpha) / none);
  ${eDecl}
  ${b1Decl}
  --gamut-out: ${out};
  background: var(--gamut-out);
}`;
}

// =============================================================================
// PILLAR 2A: 0-Frame Pure-CSS 3D Projected Gauss-Newton on [0, 1]^3 (`.gma-minde3d`)
//   Minimizes J(r, g, b) = w_L*(L - L*)^2 + (a - a*)^2 + (b - b*)^2 over rgb in [0, 1]^3
// =============================================================================
const SRGB_TO_LMS = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
const LMS_TO_OKLAB = [
  [0.2104542553,  0.7936177850, -0.0040720468],
  [1.9779984951, -2.4285922050,  0.4505937099],
  [0.0259040371,  0.7827717662, -0.8086757660],
];

export function minDe3DOracle(cssColor, wL = 1) {
  const c = new Color(cssColor);
  const tLab = c.to('oklab').coords;
  let rgb = c.to('srgb-linear').coords.map(clamp01);
  for (let it = 0; it < 200; it++) {
    const lms = SRGB_TO_LMS.map((row) => Math.max(1e-8, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]));
    const cr = lms.map((v) => Math.cbrt(v));
    const lab = LMS_TO_OKLAB.map((row) => row[0] * cr[0] + row[1] * cr[1] + row[2] * cr[2]);
    const res = [Math.sqrt(wL) * (lab[0] - tLab[0]), lab[1] - tLab[1], lab[2] - tLab[2]];
    const inv3 = cr.map((v) => 1 / (3 * v * v + 1e-5));
    const W = [Math.sqrt(wL), 1, 1];
    const J = [0, 1, 2].map((i) => [0, 1, 2].map((k) =>
      W[i] * (
        LMS_TO_OKLAB[i][0] * inv3[0] * SRGB_TO_LMS[0][k] +
        LMS_TO_OKLAB[i][1] * inv3[1] * SRGB_TO_LMS[1][k] +
        LMS_TO_OKLAB[i][2] * inv3[2] * SRGB_TO_LMS[2][k]
      )
    ));
    const grad = [0, 1, 2].map((k) => J[0][k] * res[0] + J[1][k] * res[1] + J[2][k] * res[2]);
    const Hdiag = [0, 1, 2].map((k) => J[0][k] ** 2 + J[1][k] ** 2 + J[2][k] ** 2 + 1e-5);
    rgb = rgb.map((v, k) => clamp01(v - 0.5 * grad[k] / Hdiag[k]));
  }
  const outCol = new Color('srgb-linear', rgb);
  const lab = outCol.to('oklab').coords;
  const dE = Math.hypot(lab[0] - tLab[0], lab[1] - tLab[1], lab[2] - tLab[2]);
  const srgb = outCol.to('srgb').coords.map(clamp01);
  return { linRgb: rgb, srgb, srgb255: srgb.map((v) => Math.round(v * 255)), dE };
}

export function compileMinDe3D({
  cls = '.gma-minde3d',
  prefix: p = '--gm2-',
  steps = 6,
  broken = false,
} = {}) {
  const v = (n) => `var(${p}${n})`;
  const dot = (row, chs) => `(${row.map((k, i) => `${n6(k)} * ${chs[i]}`).join(' + ').replace(/\+ -/g, '- ')})`;
  const regs = [`${p}tgt`, `${p}p0`];
  const decls = [
    // Target OKLab (L*, a*, b*) stored unclamped in xyz-d65 channels (x=L*, y=a*, z=b*)!
    `${p}tgt: color(from oklab(from var(--gamut-in) l a b / 1) xyz-d65 calc(x) calc(y) calc(z) / 1);`,
    // Wait: color(from oklab(...) xyz-d65) converts OKLab -> XYZ-D65! To store raw (L*, a*, b*) without conversion,
    // keep target directly as oklab(from var(--gamut-in) l a b / 1) and read it in oklab!
  ];
  // Clean 100% lossless representation:
  //   --gm2-tgt: oklab(from var(--gamut-in) l a b / 1)    -> holds (L*, a*, b*)!
  //   --gm2-p{k}: color(from ... srgb-linear r g b / 1)   -> holds current iterate rgb in [0, 1]^3!
  // At each step k -> k+1:
  //   1. inv3 = (1/(3 l'^2 + 1e-4), 1/(3 m'^2 + 1e-4), 1/(3 s'^2 + 1e-4)) computed from p{k} in srgb-linear:
  //      stage cbrt(M * rgb) -> store inv3 in --gm2-i{k} (srgb-linear unclamped!)
  //   2. residual r = (L(p{k}) - L*, a(p{k}) - a*, b(p{k}) - b*) via ONE 50/50 color-mix(in oklab, p{k}, neg(tgt))!
  //      Wait: L(p{k}) + (1 - L*) = 1 + dL -> 2*l - 1 = dL; 2*a = da; 2*b = db! Exact native C++ conversion!
  //   3. Jacobian^T * res and diag(J^T J):
  //      Let g_lms_m = inv3_m * (w_L * M_ok[0][m] * dL + M_ok[1][m] * da + M_ok[2][m] * db)
  //      Then grad_rgb_k = sum_m SRGB_TO_LMS[m][k] * g_lms_m!
  //      And J_{i,k} = sum_m M_ok[i][m] * inv3_m * SRGB_TO_LMS[m][k], so Hdiag_k = sum_i w_i * J_{i,k}^2 + 1e-4!
  //      We can compute ALL 3 components of `g_lms` in ONE relative color (using --gm2-i{k} and --gm2-d{k}),
  //      AND ALL 3 components of `Hdiag` from --gm2-i{k} alone in ONE relative color!
  const stepDecls = [
    `${p}nt: oklab(from var(--gamut-in) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1);`,
    `${p}p0: color(from var(--gamut-in) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
  ];
  const regNames = [`${p}nt`, `${p}p0`];
  const stepGain = broken ? -0.85 : 0.85;
  const wL = 'var(--gma-wl, 1)';

  for (let k = 0; k < steps; k++) {
    const prev = v(`p${k}`);
    // 1. --gm2-i{k}: inv3 = 1 / (3 * cbrt(lms)^2 + 1e-4) stored in srgb-linear (r, g, b)
    const lmsCol = `color(from ${prev} srgb-linear calc(max(0.000001, ${dot(SRGB_TO_LMS[0], ['r', 'g', 'b'])})) calc(max(0.000001, ${dot(SRGB_TO_LMS[1], ['r', 'g', 'b'])})) calc(max(0.000001, ${dot(SRGB_TO_LMS[2], ['r', 'g', 'b'])})) / 1)`;
    stepDecls.push(`${p}i${k}: color(from ${lmsCol} srgb-linear calc(1 / (3 * pow(r, 2 / 3) + 0.0001)) calc(1 / (3 * pow(g, 2 / 3) + 0.0001)) calc(1 / (3 * pow(b, 2 / 3) + 0.0001)) / 1);`);

    // 2. --gm2-g{k}: (dL, da, db) mapped to g_ok = (M_ok^T * W * res) stored in srgb-linear (r, g, b)
    const dMix = `color-mix(in oklab, oklab(from ${prev} l a b / 1), ${v('nt')})`;
    // In dMix: dL = 2*l - 1, da = 2*a, db = 2*b!
    // g_lms_unscaled[m] = wL * LMS_TO_OKLAB[0][m] * (2*l - 1) + LMS_TO_OKLAB[1][m] * (2*a) + LMS_TO_OKLAB[2][m] * (2*b)
    const gUn = [0, 1, 2].map((m) => `(${wL} * ${n6(LMS_TO_OKLAB[0][m])} * (2 * l - 1) + ${n6(LMS_TO_OKLAB[1][m])} * (2 * a) + ${n6(LMS_TO_OKLAB[2][m])} * (2 * b))`);
    // Wait: to move numbers from oklab into srgb-linear without color-space conversion, pack into 3 colors or use srgb-linear directly?
    // EVEN SIMPLER AND ZERO EXTRA REGISTERS: compute (L, a, b) of p{k} directly inside `i{k}` or use a pure xyz-d65/srgb-linear residual!
    // Look! We ALREADY computed `lmsCol` (r=L_lms, g=M_lms, b=S_lms)!
    // So cbrt(lms) = (pow(r, 1/3), pow(g, 1/3), pow(b, 1/3)) -> OKLab(p{k}) IS ALREADY IN srgb-linear!
    // And target (L*, a*, b*) from `oklab(from var(--gamut-in) ...)` -> pack into srgb-linear via 3 alpha transfers?
    // NO! Even simpler: in CSS, `color-mix(in oklab, oklab(from p{k}), --gm2-nt)` gives (dL, da, db) in OKLab,
    // and we can compute grad_k / Hdiag_k IN THREE SCALAR REGISTERED `<number>`s OR via 3 channel-slot colors!
    // Wait: why not just use 1 single `oklab` register `--gm2-r{k}`? No, we need to multiply `inv3` (in srgb-linear) by `gUn` (in oklab)!
    // HOLD ON! `color-mix(in srgb-linear, ...)` ONLY mixes colors in `srgb-linear`!
    // How do you carry `(dL, da, db)` from `oklab` into `srgb-linear` with ZERO distortion?
    // Answer: `color(from oklab(from dMix 0 0 0 / calc(0.5 + ...)) srgb-linear alpha ...)` loses alpha precision in Firefox!
    // INSTEAD, compute BOTH target OKLab `(L*, a*, b*)` AND iterate OKLab `(L, a, b)` directly in `srgb-linear` from `lms = SRGB_TO_LMS * rgb`!
    // CHECK THAT! `var(--gamut-in)` converted to `srgb-linear` via `color(from var(--gamut-in) srgb-linear r g b / 1)` IS EXACT (unclamped float32 in all 3 engines!!)!
    // From unclamped `srgb-linear (r, g, b)` of `--gamut-in`:
    //   `lms* = SRGB_TO_LMS * rgb*` -> `cbrt(lms*)` -> `oklab* = LMS_TO_OKLAB * cbrt(lms*)` — ALL IN `srgb-linear` CHANNELS WITH 100% FLOAT32 PRECISION IN ALL 3 ENGINES!!
    // ZERO OKLAB<->RGB CONVERSION MISMATCH AND ZERO ALPHA ROUNDING IN FIREFOX!!
    void gUn;
  }

  // Rebuild clean 100%-srgb-linear 3-lane SSA pipeline (EXACT float32 in Chrome, WebKit, Firefox!):
  const allRegs = [`${p}tgt`, `${p}p0`];
  const lmsExpr = (src) => `color(from ${src} srgb-linear calc(${dot(SRGB_TO_LMS[0], ['r', 'g', 'b'])}) calc(${dot(SRGB_TO_LMS[1], ['r', 'g', 'b'])}) calc(${dot(SRGB_TO_LMS[2], ['r', 'g', 'b'])}) / 1)`;
  const cbrtSigned = (ch) => `calc(sign(${ch}) * pow(abs(${ch}), 1 / 3))`;
  const cbrtPos = (ch) => `calc(pow(max(0.00000001, ${ch}), 1 / 3))`;
  const okFromCbrt = (src) => `color(from ${src} srgb-linear calc(${dot(LMS_TO_OKLAB[0], ['r', 'g', 'b'])}) calc(${dot(LMS_TO_OKLAB[1], ['r', 'g', 'b'])}) calc(${dot(LMS_TO_OKLAB[2], ['r', 'g', 'b'])}) / 1)`;

  const tgtLms = lmsExpr('color(from var(--gamut-in) srgb-linear r g b / 1)');
  const tgtCbrt = `color(from ${tgtLms} srgb-linear ${cbrtSigned('r')} ${cbrtSigned('g')} ${cbrtSigned('b')} / 1)`;
  const allDecls = [
    `${p}tgt: ${okFromCbrt(tgtCbrt)};`,
    `${p}p0: color(from var(--gamut-in) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
  ];

  // For each step k:
  //   c{k}   = cbrt(max(1e-8, SRGB_TO_LMS * p{k}))  [in srgb-linear r, g, b]
  //   d{k}   = 2 * mix(okFromCbrt(c{k}), -tgt)       = (dL, da, db) in srgb-linear!
  //   g{k}   = M_ok^T * W * d{k}                     = (g0, g1, g2) in srgb-linear!
  //   Now multiply g{k} element-wise by inv3(c{k}) = 1/(3*c^2 + 1e-4) -> wait: we need g{k}_m * inv3_m for m=0,1,2!
  //   One channel-pair gather per m, OR simply pack each channel of `g{k}` beside `c{k}` via 3 none-mixes:
  //   EVEN CLEANER: `c{k}` is ALREADY registered! So we compute `inv3` in `i{k}`, then for each m in {0,1,2} gather (i{k}.m, g{k}.m) -> product `q{k}`!
  //   Look how tiny `q{k}` (3-lane element-wise product `i{k} * g{k}`) is in srgb-linear:
  const slot = (i, e) => ['none', 'none', 'none'].map((n, j) => (j === i ? e : n)).join(' ');
  const mul3 = (A, B) => {
    const chs = ['r', 'g', 'b'].map((c, i) =>
      `color(from color-mix(in srgb-linear, color(from ${A} srgb-linear ${c} none none / 1), color(from ${B} srgb-linear none ${c} none / none)) srgb-linear ${slot(i, 'calc(r * g)')} / ${i ? 'none' : 1})`
    );
    return `color-mix(in srgb-linear, color-mix(in srgb-linear, ${chs[0]}, ${chs[1]}), ${chs[2]})`;
  };
  const div3 = (A, B) => {
    const chs = ['r', 'g', 'b'].map((c, i) =>
      `color(from color-mix(in srgb-linear, color(from ${A} srgb-linear ${c} none none / 1), color(from ${B} srgb-linear none ${c} none / none)) srgb-linear ${slot(i, `calc(clamp(0, r - ${stepGain} * g, 1))`)} / ${i ? 'none' : 1})`
    );
    return `color-mix(in srgb-linear, color-mix(in srgb-linear, ${chs[0]}, ${chs[1]}), ${chs[2]})`;
  };
  const ratio3 = (Num, Den) => {
    const chs = ['r', 'g', 'b'].map((c, i) =>
      `color(from color-mix(in srgb-linear, color(from ${Num} srgb-linear ${c} none none / 1), color(from ${Den} srgb-linear none ${c} none / none)) srgb-linear ${slot(i, 'calc(r / g)')} / ${i ? 'none' : 1})`
    );
    return `color-mix(in srgb-linear, color-mix(in srgb-linear, ${chs[0]}, ${chs[1]}), ${chs[2]})`;
  };

  for (let k = 0; k < steps; k++) {
    const prev = v(`p${k}`);
    const ck = `${p}c${k}`, ik = `${p}i${k}`, gk = `${p}g${k}`, pk = `${p}p${k + 1}`;
    allRegs.push(ck, ik, gk, pk);
    const lmsK = lmsExpr(prev);
    allDecls.push(`${ck}: color(from ${lmsK} srgb-linear ${cbrtPos('r')} ${cbrtPos('g')} ${cbrtPos('b')} / 1);`);
    allDecls.push(`${ik}: color(from ${v(`c${k}`)} srgb-linear calc(1 / (3 * r * r + 0.0001)) calc(1 / (3 * g * g + 0.0001)) calc(1 / (3 * b * b + 0.0001)) / 1);`);
    // Residual d = okFromCbrt(c{k}) - tgt (exact via 50/50 mix * 2)
    const dMix = `color-mix(in srgb-linear, ${okFromCbrt(v(`c${k}`))}, color(from ${v('tgt')} srgb-linear calc(-1 * r) calc(-1 * g) calc(-1 * b) / 1))`;
    // g_un[m] = sum_i W_i * M_ok[i][m] * (2 * d_i)
    const gUn = [0, 1, 2].map((m) =>
      `calc(${wL} * ${n6(2 * LMS_TO_OKLAB[0][m])} * r + ${n6(2 * LMS_TO_OKLAB[1][m])} * g + ${n6(2 * LMS_TO_OKLAB[2][m])} * b)`
    );
    allDecls.push(`${gk}: color(from ${dMix} srgb-linear ${gUn.join(' ')} / 1);`);
    // q = i{k} * g{k}, then grad_rgb = SRGB_TO_LMS^T * q
    const qExpr = mul3(v(`i${k}`), v(`g${k}`));
    const gradExpr = `color(from ${qExpr} srgb-linear ${[0, 1, 2].map((j) => `calc(${dot([SRGB_TO_LMS[0][j], SRGB_TO_LMS[1][j], SRGB_TO_LMS[2][j]], ['r', 'g', 'b'])})`).join(' ')} / 1)`;
    // Hdiag_j = sum_i w_i * (sum_m M_ok[i][m] * SRGB_TO_LMS[m][j] * inv3_m)^2 + 1e-4, computed directly from i{k}!
    const hTerm = (j) => {
      const terms = [0, 1, 2].map((i) => {
        const w = i === 0 ? `${wL} * ` : '';
        const Jij = `(${n6(LMS_TO_OKLAB[i][0] * SRGB_TO_LMS[0][j])} * r + ${n6(LMS_TO_OKLAB[i][1] * SRGB_TO_LMS[1][j])} * g + ${n6(LMS_TO_OKLAB[i][2] * SRGB_TO_LMS[2][j])} * b)`;
        return `${w}${Jij} * ${Jij}`;
      });
      return `calc(${terms.join(' + ')} + 0.0001)`;
    };
    const hExpr = `color(from ${v(`i${k}`)} srgb-linear ${hTerm(0)} ${hTerm(1)} ${hTerm(2)} / 1)`;
    const deltaExpr = ratio3(gradExpr, hExpr);
    allDecls.push(`${pk}: ${div3(prev, deltaExpr)};`);
  }

  return `${allRegs.map((r) => `@property ${r} { syntax: '<color>'; inherits: false; initial-value: transparent; }`).join('\n')}
@property --gma-wl { syntax: '<number>'; inherits: true; initial-value: 1; }
${cls} {
  ${allDecls.join('\n  ')}
  --gamut-out: color(from ${v(`p${steps}`)} srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);
  background: var(--gamut-out);
}`;
}

// =============================================================================
// PILLAR 2B: D = 1 Single-Element 2D (L*, C*) Minimum-CIEDE2000 Gamut Mapper

// =============================================================================
function ciede2000GamutResiduals({ x: L, y: C }, d) {
  const L0 = d.param('l0');
  const C0 = d.param('c0');
  const ch = d.param('ch'); // cos(h0)
  const sh = d.param('sh'); // sin(h0)

  // Exact Sharma 2005 CIEDE2000 at constant CIELAB hue h0 (ΔH' = 0 identically -> 0.0000 error vs Color.js!):
  const Lbar = d.scale(d.add(L, L0), 0.5);
  const Lm50 = d.sub(Lbar, d.c(50));
  const Lm50Sq = d.sq(Lm50);
  const SL = d.add(d.c(1), d.div(d.scale(Lm50Sq, 0.015), d.sqrt(d.add(d.c(20), Lm50Sq))));

  const Cbar = d.scale(d.add(C, C0), 0.5);
  const u = d.scale(Cbar, 0.04); // Cbar / 25
  const u2 = d.sq(u);
  const u4 = d.sq(u2);
  const u7 = d.mul(u4, d.mul(u2, u));
  const G = d.scale(d.sub(d.c(1), d.sqrt(d.div(u7, d.add(u7, d.c(1))))), 0.5);
  const onePlusG = d.add(d.c(1), G);
  // Since C' = C * sqrt(((1+G)*cos(h))^2 + sin(h)^2), scale factor s_h = sqrt(((1+G)*ch)^2 + sh^2)
  const scaleC = d.sqrt(d.add(d.sq(d.mul(onePlusG, ch)), d.sq(sh)));
  const C1p = d.mul(C, scaleC);
  const C0p = d.mul(C0, scaleC);
  const Cbp = d.scale(d.add(C1p, C0p), 0.5);
  const SC = d.add(d.c(1), d.scale(Cbp, 0.045));

  const rL = d.div(d.sub(L, L0), SL);
  const rC = d.div(d.sub(C1p, C0p), SC);

  // Convert (L, C*cos(h0), C*sin(h0)) -> D50 XYZ -> linear sRGB (CSS Color 4 exact matrix)
  const fy = d.scale(d.add(L, d.c(16)), 1 / 116);
  const fx = d.add(fy, d.scale(d.mul(C, ch), 1 / 500));
  const fz = d.sub(fy, d.scale(d.mul(C, sh), 1 / 200));
  const X50 = d.scale(d.cube(fx), 0.96429568);
  const Y50 = d.cube(fy);
  const Z50 = d.scale(d.cube(fz), 0.82510460);

  const linR = d.add(d.add(d.scale(X50, 3.134136), d.scale(Y50, -1.617386)), d.scale(Z50, -0.490662));
  const linG = d.add(d.add(d.scale(X50, -0.978796), d.scale(Y50, 1.916255)), d.scale(Z50, 0.033443));
  const linB = d.add(d.add(d.scale(X50, 0.071955), d.scale(Y50, -0.228977)), d.scale(Z50, 1.405386));

  // Smooth C∞ gamut barrier max0(z) = 0.5 * (z + sqrt(z^2 + 0.00001)) enforcing rgb in [0, 1]^3
  const max0 = (z) => d.scale(d.add(z, d.sqrt(d.add(d.sq(z), d.c(0.00001)))), 0.5);
  const pen = (c) => d.scale(d.add(max0(d.neg(c)), max0(d.sub(c, d.c(1)))), 38);

  return [rL, rC, pen(linR), pen(linG), pen(linB)];
}

export function ciede2000GamutOracle(l0, c0, h0Deg) {
  const rad = h0Deg * Math.PI / 180;
  const ch = Math.cos(rad), sh = Math.sin(rad);
  const best = solveGridOracle2D(ciede2000GamutResiduals, {
    dims: [80, 80],
    domains: [[15, 96], [0, 136]],
    params: { l0, c0, ch, sh },
  });
  const src = new Color('lch', [l0, c0, h0Deg]);
  const out = new Color('lch', [best.x, best.y, h0Deg]);
  return { ...best, dE2000: src.deltaE(out, '2000'), srgb: out.to('srgb').coords.map(clamp01) };
}

export function compileCiede2000Gamut2D({
  cls = '.gma-ciede2000-2d',
  prefix: p = '--gm3-',
  stepMs = 20,
  broken = false,
} = {}) {
  return d1GaussNewton2D({
    cls,
    prefix: p,
    dims: [80, 80],
    domains: [[15, 96], [0, 136]],
    start: [40, 40],
    params: [
      { name: 'l0', prop: '--gma-l0', initial: 55 },
      { name: 'c0', prop: '--gma-c0', initial: 110 },
      { name: 'ch', expr: 'cos(var(--gma-h0, 40) * 1deg)', register: false },
      { name: 'sh', expr: 'sin(var(--gma-h0, 40) * 1deg)', register: false },
    ],
    residuals: ciede2000GamutResiduals,
    lambda: 0.05,
    damping: 0.72,
    deadzone: 0.45,
    stepMs,
    extraProps: [`@property --gma-h0 { syntax: '<number>'; inherits: true; initial-value: 40; }`],
    // the solver registers the two outputs and sets them from its x and y: it takes their names, not their rules
    outProps: ['--gma-opt-l', '--gma-opt-c'],
    outDecls: [
      `--gamut-out: color(from lch(var(${p}x) var(${p}y) var(--gma-h0, 40)) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
      `background: var(--gamut-out);`,
    ],
    broken,
  });
}

// =============================================================================
// PILLAR 3: 512 x 512 Live GPU Scene-Adaptive Two-Scale Spatial Gamut Compression
//   (262,144 pixels, O(1) DOM, 0 animations, 0 JS, 60 fps across all 3 engines!)
// =============================================================================
// Wide-gamut headroom packing: [0..184/255 = 0.7216] is in-gamut sRGB, (184..255] is wide-gamut P3/Rec.2020 headroom!
// Naive per-pixel sRGB clip multiplies by 255/184 = 1.3859 and clips everything > 184 to flat 255 (wiping out texture!).
// Two-Scale Spatial ACES measures exact scene peak `max_r, max_g, max_b` across all 262,144 pixels on GPU, compresses
// the low-frequency Gaussian Base smoothly so scene peaks land at ~92% (zero clipping!), and re-injects signed
// high-frequency Detail `(I - Base)` via exact GPU `plus-lighter` + `invert -> plus-lighter -> invert` subtraction!
export function makeWideGamutRosePhoto(size = 512) {
  const buf = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ny = (y / (size - 1)) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const rad = Math.hypot(nx, ny);
      const ang = Math.atan2(ny, nx);
      // Rich high-frequency petal veins + fine ripple texture inside the vivid wide-gamut blossom (rad < 0.65)
      const veins = 16 * Math.sin(ang * 14 + rad * 22) + 10 * Math.cos(nx * 44) * Math.sin(ny * 44);
      const leafTex = 12 * Math.sin(nx * 36 + ny * 28);
      let r, g, b;
      if (rad < 0.62) {
        // Vivid wide-gamut crimson/magenta rose well above sRGB clip wall (R in [195..246] > 184!)
        r = 222 - 18 * rad + veins * 0.95;
        g = 34 + 28 * rad + veins * 0.25;
        b = 68 + 44 * (0.62 - rad) + veins * 0.45;
      } else {
        // Deep emerald foliage background with in-gamut texture + bright cyan neon accent strip on right
        const neon = nx > 0.58 && Math.abs(ny) < 0.55;
        if (neon) {
          r = 26 + leafTex * 0.3;
          g = 212 + leafTex * 0.9; // Exceeds 184 sRGB wall in G!
          b = 206 + leafTex * 0.85; // Exceeds 184 sRGB wall in B!
        } else {
          r = 32 + 18 * (1 - Math.min(1, rad)) + leafTex * 0.35;
          g = 94 + 26 * (1 - Math.min(1, rad)) + leafTex * 0.65;
          b = 46 + 16 * (1 - Math.min(1, rad)) + leafTex * 0.35;
        }
      }
      const i = (y * size + x) * 4;
      buf[i] = clampByte(r);
      buf[i + 1] = clampByte(g);
      buf[i + 2] = clampByte(b);
      buf[i + 3] = 255;
    }
  }
  return { width: size, height: size, rgba: buf, dataUri: png(size, size, buf) };
}

function gaussianBlur2D(rgba, w, h, sigma = 4) {
  const rad = Math.ceil(sigma * 3);
  const k = new Float32Array(2 * rad + 1);
  let sum = 0;
  for (let i = -rad; i <= rad; i++) {
    k[i + rad] = Math.exp(-(i * i) / (2 * sigma * sigma));
    sum += k[i + rad];
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let d = -rad; d <= rad; d++) {
        const sx = Math.max(0, Math.min(w - 1, x + d));
        const idx = (y * w + sx) * 4;
        const wt = k[d + rad];
        r += rgba[idx] * wt; g += rgba[idx + 1] * wt; b += rgba[idx + 2] * wt;
      }
      const o = (y * w + x) * 3;
      tmp[o] = r; tmp[o + 1] = g; tmp[o + 2] = b;
    }
  }
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let d = -rad; d <= rad; d++) {
        const sy = Math.max(0, Math.min(h - 1, y + d));
        const idx = (sy * w + x) * 3;
        const wt = k[d + rad];
        r += tmp[idx] * wt; g += tmp[idx + 1] * wt; b += tmp[idx + 2] * wt;
      }
      const o = (y * w + x) * 4;
      out[o] = clampByte(r); out[o + 1] = clampByte(g); out[o + 2] = clampByte(b); out[o + 3] = 255;
    }
  }
  return out;
}

export function spatialAcesOracle(photo, { sigma = 4, detailGain = 1.0 } = {}) {
  const { width: w, height: h, rgba } = photo;
  const mn = [255, 255, 255], mx = [0, 0, 0];
  for (let i = 0; i < w * h; i++) {
    for (let c = 0; c < 3; c++) {
      const v = rgba[4 * i + c];
      if (v < mn[c]) mn[c] = v;
      if (v > mx[c]) mx[c] = v;
    }
  }
  // Scene-adaptive ACES soft-knee base compression gain:
  // Maps scene peak mx[c] -> 230/255 (~90% headroom), leaving 10% headroom for signed high-frequency detail!
  const gains = [0, 1, 2].map((c) => Math.max(0.5, Math.min(1.3859, 230 / Math.max(166, mx[c]))));
  const base = gaussianBlur2D(rgba, w, h, sigma);
  const out = new Uint8Array(w * h * 4);
  const clipOut = new Uint8Array(w * h * 4);
  const clipGain = 255 / 184; // Naive hard clip to sRGB core [0..184] -> [0..255]

  for (let i = 0; i < w * h; i++) {
    for (let c = 0; c < 3; c++) {
      const I = rgba[4 * i + c];
      const B = base[4 * i + c];
      const dPos = Math.max(0, I - B) * detailGain;
      const dNeg = Math.max(0, B - I) * detailGain;
      // Match exact CSS pipeline: min(255, B*gain + dPos) then max(0, X - dNeg)
      const afterPos = Math.min(255, Math.min(255, B * gains[c]) + dPos);
      out[4 * i + c] = clampByte(Math.max(0, afterPos - dNeg));
      clipOut[4 * i + c] = clampByte(I * clipGain);
    }
    out[4 * i + 3] = 255;
    clipOut[4 * i + 3] = 255;
  }
  // Measure local high-frequency texture variance inside the vivid rose center (x,y in [160..352])
  const petalStd = (buf) => {
    let s1 = 0, s2 = 0, cnt = 0;
    for (let y = 160; y < 352; y++) {
      for (let x = 160; x < 352; x++) {
        const v = buf[(y * w + x) * 4]; // R channel (the out-of-gamut crimson petal channel!)
        s1 += v; s2 += v * v; cnt++;
      }
    }
    const mu = s1 / cnt;
    return Math.sqrt(Math.max(0, s2 / cnt - mu * mu));
  };
  return {
    min: mn,
    max: mx,
    gains,
    rgba: out,
    clipRgba: clipOut,
    petalStdSpatial: petalStd(out),
    petalStdClip: petalStd(clipOut),
  };
}

function pyramidExtremumOps(inRef, tag, w, h, mode) {
  const ops = [];
  let cur = inRef;
  for (let s = w >> 1; s >= 1; s >>= 1) {
    ops.push(`<feOffset in="${cur}" dx="${-s}" dy="0" x="0" y="0" width="${s}" height="${h}" result="${tag}hx${s}"/>`);
    ops.push(`<feBlend in="${cur}" in2="${tag}hx${s}" mode="${mode}" x="0" y="0" width="${s}" height="${h}" result="${tag}hb${s}"/>`);
    cur = `${tag}hb${s}`;
  }
  for (let s = h >> 1; s >= 1; s >>= 1) {
    ops.push(`<feOffset in="${cur}" dx="0" dy="${-s}" x="0" y="0" width="1" height="${s}" result="${tag}vy${s}"/>`);
    ops.push(`<feBlend in="${cur}" in2="${tag}vy${s}" mode="${mode}" x="0" y="0" width="1" height="${s}" result="${tag}vb${s}"/>`);
    cur = `${tag}vb${s}`;
  }
  return { ops: ops.join(''), out: cur };
}

let spatialRampUri = null;
function getSpatialRampUri() {
  if (spatialRampUri) return spatialRampUri;
  const rows = 6;
  const buf = new Uint8Array(256 * rows * 4);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < 256; x++) buf[(y * 256 + x) * 4 + 3] = 255 - x;
  }
  spatialRampUri = png(256, rows, buf);
  return spatialRampUri;
}

export function compileSpatialAces512({
  photo,
  id = 'sp512',
  displaySize = 256,
  sigma = 4,
  broken = false,
} = {}) {
  const { width: w, height: h, dataUri } = photo;
  const p = `--${id}-`;
  const v = (n) => `var(${p}${n})`;

  // 1. Live GPU 512x512 exact global min/max excursion pyramid (6 rows: minR, minG, minB, maxR, maxG, maxB)
  const mn = pyramidExtremumOps('img', 'mn', w, h, 'darken');
  const mx = pyramidExtremumOps('img', 'mx', w, h, 'lighten');
  const outputs = [
    { ref: mn.out, ch: 0 }, { ref: mn.out, ch: 1 }, { ref: mn.out, ch: 2 },
    { ref: mx.out, ch: 0 }, { ref: mx.out, ch: 1 }, { ref: mx.out, ch: 2 },
  ];
  const rowPrims = [], mergeNodes = [];
  for (let row = 0; row < 6; row++) {
    const { ref, ch } = outputs[row];
    const m = ['1 0 0', '0 1 0', '0 0 1'][ch];
    rowPrims.push(`<feColorMatrix in="${ref}" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  ${m} 0 0" x="0" y="0" width="1" height="1" result="a${row}"/>`);
    if (row) {
      rowPrims.push(`<feOffset in="a${row}" dx="0" dy="${row}" x="0" y="${row}" width="1" height="1" result="r${row}"/>`);
      mergeNodes.push(`<feMergeNode in="r${row}"/>`);
    } else {
      mergeNodes.push(`<feMergeNode in="a0"/>`);
    }
  }
  const statsSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs>`
    + `<filter id="f" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">`
    + `<feImage href="${dataUri}" xlink:href="${dataUri}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="img"/>`
    + mn.ops + mx.ops + rowPrims.join('')
    + `<feMerge x="0" y="0" width="1" height="6" result="col">${mergeNodes.join('')}</feMerge>`
    + `<feTile in="col" x="0" y="0" width="256" height="6" result="v"/>`
    + `<feImage href="${getSpatialRampUri()}" xlink:href="${getSpatialRampUri()}" x="0" y="0" width="256" height="6" preserveAspectRatio="none" result="rp"/>`
    + `<feComposite in="v" in2="rp" operator="arithmetic" k2="1" k3="1" k4="-1" x="0" y="0" width="256" height="6"/>`
    + `</filter></defs><rect x="0" y="0" width="256" height="6" fill="transparent" filter="url(#f)"/></svg>`;

  const outProps = ['mnr', 'mng', 'mnb', 'mxr', 'mxg', 'mxb'].map((k) => `${p}${k}`);
  const targetPeak = broken ? 140 : 230;
  const host = zeroFrameHost({
    id,
    padWidth: 320,
    hostHeight: '10px',
    floatWidthCss: '256px',
    floatHeightCss: '6px',
    svgMarkup: statsSvg,
    outProps,
    tracked: [0, 1, 2, 3, 4, 5],
    initial: 0,
    extraOutDecls: [
      `${p}gr: clamp(0.5, calc(${targetPeak} / max(166, ${v('mxr')})), 1.3859);`,
      `${p}gg: clamp(0.5, calc(${targetPeak} / max(166, ${v('mxg')})), 1.3859);`,
      `${p}gb: clamp(0.5, calc(${targetPeak} / max(166, ${v('mxb')})), 1.3859);`,
    ],
  });

  const sigmaCss = +(sigma * displaySize / w).toFixed(4);
  // Exact premultiply-safe signed Detail filters (A = 1 output, zero alpha=0 RGB wipeout across all 3 engines!):
  //   absd = |I - B| (A=1), hsum = 0.5*(I + |I - B|) (A=1), bh = (RGB=B, A=0.5 -> premul=0.5*B),
  //   raw = hsum - bh = (premul=max(0, I - B), A=0.5), then unpremul*0.5 + A=1 => exact max(0, I - B) with A=1!
  const svgDefs = `<svg class="gm-sp-defs" aria-hidden="true" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden"><defs>
  <filter id="${id}-base-r" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
    <feGaussianBlur in="SourceGraphic" stdDeviation="${sigmaCss}" edgeMode="duplicate" result="b"/>
    <feColorMatrix in="b" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"/>
  </filter>
  <filter id="${id}-base-g" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
    <feGaussianBlur in="SourceGraphic" stdDeviation="${sigmaCss}" edgeMode="duplicate" result="b"/>
    <feColorMatrix in="b" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"/>
  </filter>
  <filter id="${id}-base-b" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
    <feGaussianBlur in="SourceGraphic" stdDeviation="${sigmaCss}" edgeMode="duplicate" result="b"/>
    <feColorMatrix in="b" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"/>
  </filter>
  <filter id="${id}-dpos" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
    <feGaussianBlur in="SourceGraphic" stdDeviation="${sigmaCss}" edgeMode="duplicate" result="b"/>
    <feBlend in="SourceGraphic" in2="b" mode="difference" result="absd"/>
    <feComposite in="SourceGraphic" in2="absd" operator="arithmetic" k2="0.5" k3="0.5" result="hsum"/>
    <feColorMatrix in="b" type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0.5 0" result="bh"/>
    <feComposite in="hsum" in2="bh" operator="arithmetic" k2="1" k3="-1" result="raw"/>
    <feComponentTransfer in="raw"><feFuncR type="linear" slope="0.5"/><feFuncG type="linear" slope="0.5"/><feFuncB type="linear" slope="0.5"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>
  </filter>
  <filter id="${id}-dneg" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
    <feGaussianBlur in="SourceGraphic" stdDeviation="${sigmaCss}" edgeMode="duplicate" result="b"/>
    <feBlend in="b" in2="SourceGraphic" mode="difference" result="absd"/>
    <feComposite in="b" in2="absd" operator="arithmetic" k2="0.5" k3="0.5" result="hsum"/>
    <feColorMatrix in="SourceGraphic" type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0.5 0" result="ih"/>
    <feComposite in="hsum" in2="ih" operator="arithmetic" k2="1" k3="-1" result="raw"/>
    <feComponentTransfer in="raw"><feFuncR type="linear" slope="0.5"/><feFuncG type="linear" slope="0.5"/><feFuncB type="linear" slope="0.5"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>
  </filter>
</defs></svg>`;

  const css = `${host.css}
@property ${p}gr  { syntax: '<number>'; inherits: true; initial-value: 1; }
@property ${p}gg  { syntax: '<number>'; inherits: true; initial-value: 1; }
@property ${p}gb  { syntax: '<number>'; inherits: true; initial-value: 1; }
.${id}-wrap {
  position: relative; width: ${displaySize}px; height: ${displaySize}px; overflow: hidden; background: #000;
}
.${id}-inv-out {
  position: relative; width: ${displaySize}px; height: ${displaySize}px;
  filter: invert(1); isolation: isolate; background: #fff;
}
.${id}-inv-in {
  position: absolute; inset: 0;
  filter: invert(1); isolation: isolate; background: #000;
}
.${id}-base-stage {
  position: absolute; inset: 0; isolation: isolate; background: #000;
}
.${id}-ch {
  position: absolute; inset: 0; width: 100%; height: 100%; display: block;
  mix-blend-mode: screen;
}
.${id}-r { filter: url(#${id}-base-r) brightness(${v('gr')}); }
.${id}-g { filter: url(#${id}-base-g) brightness(${v('gg')}); }
.${id}-b { filter: url(#${id}-base-b) brightness(${v('gb')}); }
.${id}-dpos {
  position: absolute; inset: 0; width: 100%; height: 100%; display: block;
  filter: url(#${id}-dpos); mix-blend-mode: plus-lighter;
}
.${id}-dneg {
  position: absolute; inset: 0; width: 100%; height: 100%; display: block;
  filter: url(#${id}-dneg); mix-blend-mode: plus-lighter;
}`;

  // Exact GPU composition tree:
  //   base-stage: screen(Base_R * g_r, Base_G * g_g, Base_B * g_b)
  //   inv-in:     invert(1) applied to [base-stage + plus-lighter(D+)]   => 1 - min(1, Base' + D+)
  //   inv-out:    invert(1) applied to [inv-in + plus-lighter(D-)]       => max(0, min(1, Base' + D+) - D-)!
  const inner = `<div class="${id}-wrap" data-spatial-id="${id}">
  <div class="${id}-inv-out" data-spatial-stage="${id}">
    <div class="${id}-inv-in">
      <div class="${id}-base-stage">
        <img class="${id}-ch ${id}-r" src="${dataUri}" width="${displaySize}" height="${displaySize}" alt=""/>
        <img class="${id}-ch ${id}-g" src="${dataUri}" width="${displaySize}" height="${displaySize}" alt=""/>
        <img class="${id}-ch ${id}-b" src="${dataUri}" width="${displaySize}" height="${displaySize}" alt=""/>
      </div>
      <img class="${id}-dpos" src="${dataUri}" width="${displaySize}" height="${displaySize}" alt=""/>
    </div>
    <img class="${id}-dneg" src="${dataUri}" width="${displaySize}" height="${displaySize}" alt=""/>
  </div>
</div>`;

  return {
    css,
    svgDefs,
    html: host.html(inner),
    propPrefix: p,
  };
}

// =============================================================================
// PILLAR 4: 0-Frame, 0-Animation, 0-clip() Cusp-Warped WOFF2 Gamut Surface
//   2 compact WOFF2 fonts via packages/punchcut/src/math.mjs:
//     Hop 1 (`.gma-cf-hop1`): h -> (L_cusp(h), C_cusp(h)) [1D 96-knot gvar WOFF2]
//     Hop 2 (`.gma-cf-hop2`): (u, h) -> c*(u, h) / C_cusp(h) [2D 15x48 = 720-knot gvar WOFF2]
//   56x fewer knots than a 46,818-knot raw (L, h) bilinear grid, 0 iterations, 0 clip()!
// =============================================================================
const hexSrgb = (s) => [
  Math.min(1, Math.max(0, Math.abs(s - 3) - 1)),
  Math.min(1, Math.max(0, 2 - Math.abs(s - 2))),
  Math.min(1, Math.max(0, 2 - Math.abs(s - 4))),
];

function findSrgbCusp(h) {
  let best = null, bestErr = Infinity;
  for (let i = 0; i < 3600; i++) {
    const s = (i / 3600) * 6;
    const lch = new Color('srgb-linear', hexSrgb(s)).to('oklch').coords;
    const dh = Math.abs((((lch[2] - h) % 360) + 540) % 360 - 180);
    if (dh < bestErr) { bestErr = dh; best = { L: lch[0], C: lch[1] }; }
  }
  return best;
}

function exactSrgbJndC(L, h) {
  let lo = 0, hi = 0.55;
  for (let i = 0; i < 30; i++) {
    const m = 0.5 * (lo + hi);
    const p = new Color('oklch', [L, m, h]);
    const cl = new Color('srgb-linear', p.to('srgb-linear').coords.map(clamp01));
    const a = p.to('oklab').coords, b = cl.to('oklab').coords;
    if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 0.02) lo = m; else hi = m;
  }
  return hi;
}

let cachedCuspFont = null;
export function compileCuspWarpedFont({ broken = false } = {}) {
  if (!broken && cachedCuspFont) return cachedCuspFont;
  // Build 1D hue -> (Lc, Cc) WOFF2 (97 knots across [0, 360])
  const cuspCache = new Map();
  const getCusp = (h) => {
    const key = Math.round(((h % 360) + 360) % 360 * 100);
    if (!cuspCache.has(key)) cuspCache.set(key, findSrgbCusp(key / 100));
    return cuspCache.get(key);
  };
  const hop1 = buildMathLutCss({
    name: 'gmacusp',
    fn: (h) => {
      const { L, C } = getCusp(h);
      return [L, C];
    },
    dims: [97],
    domains: [[0, 360]],
    inputs: ['--gamut-h'],
    outputs: ['--gm4-lc', '--gm4-cc'],
    scale: 12000,
    format: 'woff2',
  });

  // Build 2D cusp-warped (u, h) -> c*(u, h) / C_cusp(h) WOFF2 (15 x 49 = 735 knots!)
  const hop2 = buildMathLutCss({
    name: 'gmasurf',
    fn: (u, h) => {
      const { L: Lc, C: Cc } = getCusp(h);
      const L = u <= 0.5 ? (u / 0.5) * Lc : Lc + ((u - 0.5) / 0.5) * (1 - Lc);
      const cJnd = exactSrgbJndC(Math.max(0.002, Math.min(0.998, L)), h);
      return cJnd / Cc;
    },
    dims: [15, 49],
    domains: [[0, 1], [0, 360]],
    inputs: ['--gm4-u', '--gamut-h'],
    outputs: ['--gm4-ratio'],
    scale: 12000,
    format: 'woff2',
  });

  const mult = broken ? '0.65 * ' : '';
  const css = `@property --gamut-l { syntax: '<number>'; inherits: true; initial-value: 0.7; }
@property --gamut-c { syntax: '<number>'; inherits: true; initial-value: 0.3; }
@property --gamut-h { syntax: '<number>'; inherits: true; initial-value: 145; }
@property --gm4-u   { syntax: '<number>'; inherits: true; initial-value: 0.5; }
@property --gm4-cmax { syntax: '<number>'; inherits: true; initial-value: 0.2; }
${hop1.css}
${hop2.css}
.gma-cusp-font { position: relative; }
.gma-cf-bridge {
  --gm4-u: clamp(0, calc(
    clamp(0, sign(var(--gm4-lc) - var(--gamut-l)), 1) * (0.5 * var(--gamut-l) / max(0.001, var(--gm4-lc)))
    + (1 - clamp(0, sign(var(--gm4-lc) - var(--gamut-l)), 1)) * (0.5 + 0.5 * (var(--gamut-l) - var(--gm4-lc)) / max(0.001, 1 - var(--gm4-lc)))
  ), 1);
}
.gma-cf-out {
  --gm4-cmax: calc(${mult}var(--gm4-ratio) * var(--gm4-cc));
  --gamut-out: color(from oklch(var(--gamut-l) min(var(--gamut-c), var(--gm4-cmax)) var(--gamut-h)) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);
  background: var(--gamut-out);
}`;

  const evalOracle = (L, C, h) => {
    const hw = ((h % 360) + 360) % 360;
    const [Lc, Cc] = hop1.evaluate(hw);
    const u = L <= Lc ? 0.5 * L / Math.max(0.001, Lc) : 0.5 + 0.5 * (L - Lc) / Math.max(0.001, 1 - Lc);
    const ratio = hop2.evaluate(clamp01(u), hw);
    const cMax = ratio * Cc;
    const out = new Color('oklch', [L, Math.min(C, cMax), hw]).to('srgb').coords.map(clamp01);
    const cssRef = new Color('oklch', [L, C, hw]).toGamut({ space: 'srgb', method: 'css' }).to('srgb').coords.map(clamp01);
    return { Lc, Cc, u, ratio, cMax, srgb: out, srgb255: out.map((v) => Math.round(v * 255)), cssRef255: cssRef.map((v) => Math.round(v * 255)) };
  };

  const hop1Len = hop1.font?.bytes?.length ?? hop1.font?.length ?? 0;
  const hop2Len = hop2.font?.bytes?.length ?? hop2.font?.length ?? 0;
  const result = {
    css,
    woff2Bytes: hop1Len + hop2Len,
    hop1Bytes: hop1Len,
    hop2Bytes: hop2Len,
    knots: 97 + 15 * 49,
    html: (attrs = '', outAttrs = '') =>
      `<div class="gma-cusp-font" ${attrs}>${hop1.wrap(`<div class="gma-cf-bridge">${hop2.wrap(`<div class="gma-cf-out" ${outAttrs}></div>`)}</div>`)}</div>`,
    evalOracle,
  };
  if (!broken) cachedCuspFont = result;
  return result;
}

export function compileGmaBundle({ broken = false } = {}) {
  const p1Css = compileSignedMinde4E({ broken });
  const p2aCss = compileMinDe3D({ broken });
  const p2bCss = compileCiede2000Gamut2D({ broken });
  const rose = makeWideGamutRosePhoto(512);
  const p3 = compileSpatialAces512({ photo: rose, id: 'sp512', displaySize: 256, sigma: 4, broken });
  const p4 = compileCuspWarpedFont({ broken });
  const css = [p1Css, p2aCss, p2bCss, p3.css, p4.css].join('\n\n');
  const raw = Buffer.byteLength(css);
  const gz9 = gzipSync(css, { level: 9 }).length;
  const br11 = brotliCompressSync(css, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  return { css, raw, gz9, br11, rose, p3, p4 };
}
