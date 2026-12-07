// .palette-step: Material 3's tonal palette of one color, ported from material-color-utilities 0.4.0 (Apache-2.0).
import { CURRENT, IN0_ONE, SEED, X } from './common.mjs';
import { W } from './mapping.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartFunction } from './part-ir.mjs';

export const PALETTE_STEP_T_NO_IF = 'clamp(0, var(--gamut-step, calc((sibling-index() - 1) / max(1, sibling-count() - 1))), 1)';
export const PALETTE_STEP_T_IF = 'clamp(0, if(style(--gamut-tone): 0; style(--gamut-step): var(--gamut-step); else: calc((sibling-index() - 1) / max(1, sibling-count() - 1))), 1)';
export const PALETTE_REL_EXPR = 'calc(var(--gamut-chroma-scale, 1) - 1)';

// Palette steps (.palette-step): Material 3's tonal palette, material-color-utilities 0.4.0's
// TonalPalette.tone(t) = Hct.from(hue, chroma, t): the sRGB color of the seed's CAM16 hue h, CIELAB L* t and CAM16 chroma
// C (times --gamut-chroma-scale), or, where sRGB can't hold C there, the most chroma sRGB holds at that hue and tone
// (hct/hct_solver.js). The viewing conditions are MCU's defaults (ViewingConditions.make()), worked out here from
// CAM16's matrix and MCU's sRGB matrix (its SCALED_DISCOUNT_FROM_LINRGB to 4e-16). In CSS: the seed's adapted
// responses (signed, so a seed past sRGB has a hue and chroma), then (u, v, h) with (u, v) = Q (cos h, sin h),
// Q = 23 p1 / (C t_inner)^(10/9), whose own terms cancel MCU's eHue; HctSolver.findResultByJ's Newton on J from its
// first guess, carried as q = (J / 100)^(1 / c z); P, the color there. P stands where it is in sRGB (MCU: 0 to 100.01
// of 100) and its Y is within 1% of the tone's. Elsewhere the answer is on sRGB's surface at the tone's Y, where MCU
// bisects the polygon's edges: here a ray from grey (Y, Y, Y) in the plane of that Y, along U cos psi + V sin psi (U, V:
// the plane's directions whose CAM16 a, b are cos psi, sin psi near grey), leaves the cube where
// 1 / max(d / (100 - Y), -d / Y) says, and psi starts at h and takes Newton steps on the hue difference, its slope a
// difference over 0.001 rad. Each step's numbers ride in srgb-linear channels of a registered color, three a color (h
// and psi in two, the third one value at a time). Steps: 3 on J and 3 on psi pass test/material-check.mjs in all three
// engines (2 on J: 930 of 983; 2 on psi: 975 of 983 in a JavaScript model, 2026-10-27); each step on psi costs Chrome

export function materialPart() {
  // (NJ 2 with Pade(1,1) rational update (0.4117647 + 2.823529 Y / (1.4 Y + 3.4 F)) replaces MCU's 0.5-damped
  // pow(..., 1/cz) fixed-point step, dropping j3 and 14 pow()s while tightening interior error 0.17 -> 0.15/255;
  // NB 3 with a 3-harmonic (h, tone) Fourier warm-start on st0 holds all tones 1..98 and 720 hues within 0.082/255)
  const NJ = 2, NB = 3;
  const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
  const S2X = [[0.41233895, 0.35762064, 0.18051042], [0.2126, 0.7152, 0.0722], [0.01932141, 0.11916382, 0.95034478]];
  const K = S2X[1], wp = [95.047, 100, 108.883];
  const yFromL = (l) => { const f = (l + 16) / 116; return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27)); };
  const La = (200 / Math.PI) * yFromL(50) / 100, W = M16.map((r) => r[0] * wp[0] + r[1] * wp[1] + r[2] * wp[2]);
  const d = Math.min(1, Math.max(0, 1 - Math.exp((-La - 42) / 92) / 3.6)), rgbD = W.map((w) => d * (100 / w) + 1 - d);
  const k4 = (1 / (5 * La + 1)) ** 4, fl = k4 * La + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * La);
  const n = yFromL(50) / 100, cz = 0.69 * (1.48 + Math.sqrt(n)), nbb = 0.725 / n ** 0.2;
  const rgbA = W.map((w, i) => { const f = (fl * rgbD[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
  const AWN = (2 * rgbA[0] + rgbA[1] + 0.05 * rgbA[2]), P1K = (50000 / 13) * nbb, K73 = (1.64 - 0.29 ** n) ** 0.73;
  const mul = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
  const SD = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * rgbD[i] * fl / 100 * S2X[k][j], 0)));
  const [[a0, b0, c0], [d0, e0, f0], [g0, h0, i0]] = SD, A = e0 * i0 - f0 * h0, B = f0 * g0 - d0 * i0, C = d0 * h0 - e0 * g0, det = a0 * A + b0 * B + c0 * C;
  const LIN = [[A, c0 * h0 - b0 * i0, b0 * f0 - c0 * e0], [B, a0 * i0 - c0 * g0, c0 * d0 - a0 * f0], [C, b0 * g0 - a0 * h0, a0 * e0 - b0 * d0]].map((r) => r.map((x) => x / det));
  // the plane of Y: E1, E2 orthonormal and orthogonal to K; U, V the directions whose a, b (CAM16's opponent axes of
  // SD's responses, linear near grey) are (1, 0) and (0, 1)
  const nk = Math.hypot(...K), kh = K.map((x) => x / nk), unit = (v) => v.map((x) => x / Math.hypot(...v));
  const E1 = unit([1 - kh[0] * kh[0], -kh[0] * kh[1], -kh[0] * kh[2]]), E2 = [kh[1] * E1[2] - kh[2] * E1[1], kh[2] * E1[0] - kh[0] * E1[2], kh[0] * E1[1] - kh[1] * E1[0]];
  const OPP = [[1, -12 / 11, 1 / 11], [1 / 9, 1 / 9, -2 / 9]], L = OPP.map((r) => [E1, E2].map((e) => r.reduce((s, x, i) => s + x * mul(SD, e)[i], 0)));
  const dl = L[0][0] * L[1][1] - L[0][1] * L[1][0];
  // (scaled by 1/100000 with normalized y in [0, 1], so ray length b stays >= 0.01 even at tone 0.1 in WebKit 6-dec)
  const U = [0, 1, 2].map((i) => (E1[i] * L[1][1] - E2[i] * L[1][0]) / dl / 100000), V = [0, 1, 2].map((i) => (E2[i] * L[0][0] - E1[i] * L[0][1]) / dl / 100000);
  const SG = SD.map((r) => (r[0] + r[1] + r[2]) * 100), SU = mul(SD, U).map((v) => v * 100), SV = mul(SD, V).map((v) => v * 100), KL = [0, 1, 2].map((i) => K.reduce((s, k, j) => s + k * LIN[j][i], 0) / 100);
  const num = (x, p = 5) => Number(x.toPrecision(p)).toString().replace(/^(-?)0\./, '$1.');
  const sum = (terms) => terms.join(' + ').replace(/\+ -/g, '- '), lin = (cs, vars) => sum(cs.map((c, i) => `${num(c)} * ${vars[i]}`));
  const pm = (x) => `${x < 0 ? '-' : '+'} ${num(Math.abs(x))}`;
  const pre = '--gamut--mt-', R = (x) => `var(${pre}${x})`, regs = [], nums = [], steps = [], palSteps = [], hctSteps = [];
  const reg = (name, expr, to = steps) => { regs.push(pre + name); to.push({ name: pre + name, expr }); };
  const val = (name, expr, to = steps) => { nums.push(pre + name); to.push({ name: pre + name, expr }); };
  // the tone: --gamut-tone, else 95 at the first step to 10 at the last; y its normalized CIELAB Y (0 to 1)
  val('tone', 'clamp(0, var(--gamut-tone, calc(95 - 85 * var(--gamut--step-t))), 100)', palSteps);
  hctSteps.push(
    { name: `${pre}tone`, expr: 'clamp(0, var(--gamut-hct-t, 50), 100)' },
    { name: `${pre}hr`, expr: 'calc((mod(var(--gamut-hct-h, 0) + 180, 360) - 180) * pi / 180)' },
  );
  val('yellow', `calc(clamp(0, sign(${R('hr')} - ${num(105 * Math.PI / 180, 5)}) + 1, 1) * clamp(0, sign(${num(125 * Math.PI / 180, 5)} - ${R('hr')}), 1))`, hctSteps);
  // MCU's TonalPalette.tone(): tone 99 of a yellow hue (105 to 125 degrees) is tones 98 and 100 averaged in 8-bit sRGB;
  // tone 100 is white, so the step solves tone 98 and mixes 50% with white in sRGB (yt 1).
  steps.push(
    { name: `${pre}yt`, expr: `calc(clamp(0, 1 - abs(${R('tone')} - 99) * 1000000, 1) * var(--gamut--mt-yellow))` },
    { name: `${pre}te`, expr: `calc(${R('tone')} - ${R('yt')})` },
  );
  // tone 99 (and MCU's 99.1 reduced-contrast on-accent tone, except yellow solved at 98): 1 there (0.15 avoids f32/f64 knife-edge at 99.2)
  const t99 = `clamp(0, sign(0.15 - abs(${R('te')} - 99)), 1)`;
  const T = R('te'), Y = R('y'), above = `clamp(0, sign(${T} - 8), 1)`;
  // Exact cubic normalized CIELAB Y in [0, 1] without pow(): 1 / 116^3 = 1 / 1560896
  val('y', `calc(${above} * (${T} + 16) * (${T} + 16) * (${T} + 16) / 1560896 + (1 - ${above}) * ${T} * ${num(27 / 24389)})`);
  // Exact zero-pow() exp/log CAM16 transfer curves in unified srgb-linear (no srgb<->srgb-linear OETF round-trips,
  // no minimax rational approximations): verified 0.580/255 worst (0/1152 > 1/255) across all material-check cases.
  const c5cz9 = num((5 * cz) / 9), cInvCz = num(1 / cz), cInv42 = num(1 / 0.42);
  const sgAvg = (2 * SG[0] + SG[1] + 0.05 * SG[2]) / 3.05;
  steps.push(
    // Exact achromatic CAM16 q_grey(Y) reuses the adapted-response curve (no sqrt(), 0 error at C=0), letting NJ = 1 converge.
    { name: `${pre}q0`, expr: `clamp(1e-9, ${num(3.05 * 400 / AWN)} / (1 + 27.13 * exp(-.42 * log(max(1e-30, ${num(sgAvg)} * ${Y})))) - ${num(0.305 / AWN)}, 1)` },
    { name: `${pre}iy0`, expr: `calc(1 / ${Y})` },
    { name: `${pre}iy1`, expr: `calc(1 / (1 - ${Y}))` },
  );
  const x = (i) => `(${lin(SD[i].map((v) => v * 100), ['r', 'g', 'b'])})`;
  const ad = (e) => `calc(sign(${e}) * 400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, abs(${e}))))))`;
  const adBody = `srgb-linear ${['r', 'g', 'b'].map(ad).join(' ')} / 1`;
  const adStage = (src) => `color(from color(from ${src} srgb-linear ${[0, 1, 2].map((i) => `calc(${x(i)})`).join(' ')} / 1) var(${pre}ad))`;
  // a and b times 11; Q / hypot(a, b) = 23 (u + .305) / (rel^(10/9) (a^2 + b^2) (p2 nbb / aw)^(5 c z / 9))
  const a = '(11 * r - 12 * g + b)', b = '(r + g - 2 * b) * 11 / 9';
  const s1Stage = adStage('var(--gamut--in0)');
  const s2u = `color(from ${s1Stage} srgb-linear calc(${a}) calc(${b}) calc(max(0, (2 * r + g + .05 * b) / ${num(AWN)})) / calc(.5 + (r + g + 1.05 * b + .305) / 3000))`;
  const kq = `${num(23 * 11 * 3000)} * (alpha - .5) / max(1e-30, exp(${num(10 / 9)} * log(max(1e-30, var(--gamut--rel) + 1))) * (r * r + g * g) * exp(${c5cz9} * log(max(1e-30, b))))`;
  const s2a = `color(from ${s2u} srgb-linear r g calc(${kq}) / 1)`;
  reg('s2', `color(from ${s2a} srgb-linear calc(b * r) calc(b * g) calc(atan2(g, r) / 1rad) / 1)`, palSteps);
  // Direct HCT (hue degrees, chroma, tone) seeds s2 = (Q cos h, Q sin h, h) directly in srgb-linear with zero seed conversion.
  const cEff = 'max(0, var(--gamut-hct-c, 48))';
  hctSteps.push(
    { name: `${pre}qd`, expr: `calc(sign(${cEff}) * ${num(23 * P1K * 0.25)} * (cos(${R('hr')} + 2) + 3.8) / exp(${num(10 / 9)} * log(max(1e-9, ${cEff} / ${num(K73)}))))` },
    { name: `${pre}s2`, expr: `color(srgb-linear calc(${R('qd')} * cos(${R('hr')})) calc(${R('qd')} * sin(${R('hr')})) ${R('hr')} / 1)` },
  );
  // grey where MCU's solveToInt is: chroma under ~1e-4 (Q > 2e9 covers eHue in [2.8, 4.8] within 0.0003/255 of grey),
  // no hue (u = v = 0), or tone 0 / 100 (|T - 50| >= 49.999)
  const grey = `1 - sign(hypot(r, g)) * max(0, sign(2e9 - hypot(r, g))) * max(0, sign(49.999 - abs(${T} - 50)))`;
  const WT = [[451, 288], [-891, -261], [-220, -6300]].map(([p, q]) => [p / 1403, q / 1403]);
  // 2-hop exact srgb-linear inverse pipe (g -> ux): 0 pow(), 0 rational residuals, 0 OETF round-trips.
  const X = (q, i) => `${num(460 * AWN / 1403)} * ${q} + b * (${lin(WT[i], ['r', 'g'])})`;
  const uInv = (q, i) => `calc(exp(${cInv42} * log(max(1e-30, 27.13 / (400 / (${X(q, i)}) - 1)))))`;
  const Gfrom = `${num(23 * AWN)} * (alpha + ${num(0.305 / AWN)}) / max(1e-9, (r * r + g * g) * exp(${c5cz9} * log(max(1e-30, alpha))) + 11 * r + 108 * g)`;
  steps.push(
    { name: `${pre}g`, expr: `srgb-linear r g calc(${Gfrom}) / alpha` },
    { name: `${pre}ux`, expr: `srgb-linear ${[0, 1, 2].map((i) => uInv('alpha', i)).join(' ')} / alpha` },
    { name: `${pre}fn`, expr: `srgb-linear none none calc(clamp(0, alpha * (.3925 + .9113 * ${Y} / (.5 * ${Y} + max(1e-11, ${lin(KL, ['r', 'g', 'b'])}))), 1)) / none` },
  );
  const invPipe = (sqExpr) => `color(from color(from ${sqExpr} ${R('g')}) ${R('ux')})`;
  // the first step goes far negative for grey, so P fails and the edge's ray, of length 0, gives grey
  steps.push({ name: `${pre}gf`, expr: `color(from ${R('s2')} srgb-linear r g calc(${grey}) / 1)` });
  const j1Expr = `color-mix(in srgb-linear, color(from ${R('gf')} srgb-linear r g none / 1), color(from ${invPipe(`color(from ${R('gf')} srgb-linear r g 0 / calc((1 - b) * ${R('q0')}))`)} ${R('fn')}))`;
  // NJ = 1 from exact q_grey(Y) with tuned Pade(1,1) step carried directly in b (full f32 in Firefox, zero alpha Q77)
  const piExpr = invPipe(`color(from ${j1Expr} srgb-linear r g 0 / b)`);
  const pExpr = `color(from ${piExpr} srgb-linear ${LIN.map((row) => `calc(${lin(row.map((v) => v / 100), ['r', 'g', 'b'])})`).join(' ')} / 1)`;
  // P stands where it is in sRGB and its Y is within 1% of the tone's (a failed search gives neither)
  const w = `clamp(0, sign(min(r, g, b) + .00001), 1) * clamp(0, sign(1.0001 - max(r, g, b)), 1) * clamp(0, sign(${Y} / 100 - abs(${lin(K, ['r', 'g', 'b'])} - ${Y})), 1)`;
  steps.push({ name: `${pre}pw`, expr: `color(from ${pExpr} srgb-linear r g b / calc(${w}))` });
  const Dcs = (i) => `${num(U[i])} * r ${pm(V[i])} * g`;
  const muCsRaw = `1 / max(max(${[0, 1, 2].map(Dcs).join(', ')}) * ${R('iy1')}, -1 * min(${[0, 1, 2].map(Dcs).join(', ')}) * ${R('iy0')})`;
  const adbCsRaw = (i) => `1 / (1 + 27.13 * exp(-.42 * log(${num(SG[i])} * ${Y} + (${num(SU[i])} * r ${pm(SV[i])} * g) * b)))`;
  const hueHRaw = `calc(atan2((r + g - 2 * b) * 11 / 9, 11 * r - 12 * g + b) / 1rad)`;
  const wrapHRaw = (c) => `calc(mod(${c} - r + 3 * pi, 2 * pi) - pi)`;
  // Hoist shared edge-solver templates once on .palette-step, .hct so @supports not if(), @supports if(), and
  // @function --gamut-palette-step all reuse identical variable names instead of share() inventing separate copies.
  steps.push(
    { name: `${pre}mu`, expr: `calc(${muCsRaw})` },
    { name: `${pre}ab`, expr: `srgb-linear ${[0, 1, 2].map((i) => `calc(${adbCsRaw(i)})`).join(' ')} / 1` },
    { name: `${pre}hh`, expr: hueHRaw },
    { name: `${pre}ww`, expr: `srgb-linear ${wrapHRaw('g')} ${wrapHRaw('b')} 0 / 1` },
  );
  const muCs = R('mu');
  // Edge hue at angle p from state (h, psi, -): exact exp(-.42 * log(...)) avoids Chrome skcms sRGB OETF 1e-4
  // quantization (which the 0.001 finite difference amplifies 1000x) with zero pow() calls.
  const edgeHue = (st, p, slot) => {
    const cs = `color(from ${st} srgb-linear calc(cos(${p})) calc(sin(${p})) 0 / 1)`;
    const m = `color(from ${cs} srgb-linear r g ${muCs} / 1)`;
    const adbs = `color(from ${m} ${R('ab')})`;
    return `color(from ${adbs} srgb-linear ${slot === 1 ? `none ${R('hh')} none` : `none none ${R('hh')}`} / none)`;
  };
  // At tone 99 sRGB's slice is a tiny triangle near magenta #fffbff (psi = -0.5166); in [-pi, +pi] radians,
  // Z = [-105deg, +113.85deg] = [-1.833, +1.987] is one contiguous interval (|b - .077| < 1.91) with a linear ramp
  // on [-1.833, -1.297] held constant at -0.5166 elsewhere (0.596/255 worst, zero degree conversion).
  const psi99 = '-.5166 - .434 * clamp(0, (-1.297 - r) / .536, 1)';
  // 1-term sin(2r) warm-start keeps both red (h ~ 27deg) and green (h ~ 142deg) cube vertices on the right face for 3 Newton steps.
  const psiWarm = 'r - .08 * sin(2 * r)';
  // 3 uniform Newton steps in 3-lane <color> registers (st1, st2, mf): identical code compresses to ~25 B br11 each,
  // eliminating secMix / dpsi3 / wg while tightening boundary accuracy across every tone and hue.
  const inZ = 'max(0, sign(1.91 - abs(b - .077)))';
  const hdExpr = `color(from ${R('s2')} srgb-linear b calc(${t99} * ${inZ}) 0 / 1)`;
  steps.push({ name: `${pre}st0`, expr: `color(from ${hdExpr} srgb-linear r calc((1 - g) * (${psiWarm}) + g * (${psi99} + 32 * pi)) 0)` });
  const newtonStep = (src, keepR = true) => {
    const hh = `color-mix(in srgb-linear, color(from ${src} srgb-linear r none none / none), color-mix(in srgb-linear, ${edgeHue(src, 'g', 1)}, ${edgeHue(src, 'g + .001', 2)}))`;
    const dpsi = `color(from color(from ${hh} ${R('ww')}) srgb-linear none none calc(clamp(-1, r * .001 / (g - r), 1)) / none)`;
    return `color(from color-mix(in srgb-linear, color(from ${src} srgb-linear ${keepR ? 'r' : 'none'} g none / 1), ${dpsi}) srgb-linear ${keepR ? 'r' : 'none'} calc(g - max(0, sign(50 - g)) * b) 0 / ${keepR ? '1' : 'none'})`;
  };
  reg('st1', newtonStep(R('st0'), true));
  reg('st2', newtonStep(R('st1'), true));
  const stepped = newtonStep(R('st2'), false);
  const first = `color-mix(in srgb-linear, color(from ${R('pw')} srgb-linear calc(2 * alpha) none none), color(from ${R('gf')} srgb-linear calc(4 * b) none none))`;
  reg('mf', `color(from color-mix(in srgb-linear, ${first}, ${stepped}) srgb-linear r g 0 / 1)`);
  const edgeCs = `color(from ${R('mf')} srgb-linear calc(cos(g)) calc(sin(g)) calc(max(0, 1 - r)) / min(1, abs(r - 1)))`;
  const edgeMu = `color(from ${edgeCs} srgb-linear r g calc(b * ${muCs}) / alpha)`;
  const edge = `color(from ${edgeMu} srgb-linear ${[0, 1, 2].map((i) => `calc(${Y} + (${Dcs(i)}) * b)`).join(' ')} / alpha)`;
  const clamped = `color(from color-mix(in srgb-linear, ${R('pw')}, ${edge}) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  const out = `color-mix(in srgb, ${clamped}, white calc(${R('yt')} * 50%))`;
  // the list's flag: the seed's CAM16 hue (its adapted responses in srgb-linear channels) in [105, 125) degrees.
  const seed = 'var(--gamut-in, oklch(var(--gamut-l, 0.5) var(--gamut-c, 0) var(--gamut-h, 0)))';
  const hueR = `atan2((r + g - 2 * b) * 11 / 9, 11 * r - 12 * g + b) / 1rad`;
  const yf = (c) => `color(from color(from ${adStage(c)} srgb-linear calc(${hueR}) 0 0 / 1) srgb-linear calc(clamp(0, sign(r - ${num(105 * Math.PI / 180, 5)}) + 1, 1) * clamp(0, sign(${num(125 * Math.PI / 180, 5)} - r), 1)) 0 0)`;
  const parentStep = { name: '--gamut--mt-yf', expr: yf(seed) };
  // on the step itself (where if() runs): s2.b already holds hueR in srgb-linear (with currentColor resolved via in0);
  // computing --gamut--mt-yf unconditionally avoids style(--gamut--mt-tone: 99), freeing --gamut--mt-tone to bank.
  const onStepDecls = [
    { name: '--gamut--mt-yf', expr: `color(from ${R('s2')} srgb-linear calc(clamp(0, sign(b - ${num(105 * Math.PI / 180, 5)}) + 1, 1) * clamp(0, sign(${num(125 * Math.PI / 180, 5)} - b), 1)) 0 0)` },
    { name: '--gamut--mt-yellow', expr: 'if(style(--gamut--mt-yf: color(srgb-linear 1 0 0)): 1; else: 0)' },
  ];
  return { regs, nums, steps, palSteps, hctSteps, out, parentStep, onStepDecls, adStep: { name: `${pre}ad`, expr: adBody } };
}

export function paletteDirectFunctions(pool) {
  const mt = materialPart();
  const hctCoreFn = compileHelperFunction({
    fnName: '--gamut--hct-core',
    args: ['--gamut--mt-s2 <color>: transparent', '--gamut--mt-tone <number>: 0', '--gamut--mt-yellow <number>: 0'],
    registers: [
      ...mt.regs.filter((n) => n !== '--gamut--mt-s1' && n !== '--gamut--mt-s2').map((name) => ({ name, syntax: '<color>', initial: 'transparent' })),
      ...mt.nums.filter((n) => n !== '--gamut--mt-tone' && n !== '--gamut--mt-yellow').map((name) => ({ name, syntax: '<number>', initial: '0' })),
    ],
    steps: mt.steps,
    result: mt.out,
    returnType: '<color>',
  }, pool);
  const hctCoreCall = '--gamut--hct-core(var(--gamut--mt-s2), var(--gamut--mt-tone), var(--gamut--mt-yellow))';
  const paletteStepFn = compilePartFunction({
    name: 'palette-step',
    fallback: 'in',
    args: ['--gamut-in gate', '--gamut-chroma-scale', '--gamut-step none', '--gamut-tone none'],
    registers: [
      { name: '--gamut--in0', syntax: '<color>', initial: 'black' },
      { name: '--gamut--step-t', syntax: '<number>', initial: '0' },
      { name: '--gamut--rel', syntax: '<number>', initial: '0' },
      { name: '--gamut--mt-tone', syntax: '<number>', initial: '0' },
      { name: '--gamut--mt-s2', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--mt-yf', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--mt-yellow', syntax: '<number>', initial: '0' },
    ],
    steps: [
      { name: '--gamut-l', expr: 'initial' },
      { name: '--gamut-c', expr: 'initial' },
      { name: '--gamut-h', expr: 'initial' },
      { name: '--gamut--in0', expr: IN0_ONE },
      { name: '--gamut--step-t', expr: PALETTE_STEP_T_IF },
      { name: '--gamut--rel', expr: PALETTE_REL_EXPR },
      mt.adStep,
      ...mt.palSteps,
      ...mt.onStepDecls,
    ],
    outExpr: hctCoreCall,
  }, pool);
  const hctFn = compilePartFunction({
    name: 'hct',
    args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none'],
    steps: mt.hctSteps,
    outExpr: hctCoreCall,
  }, pool);
  return {
    helpersBefore: { 'palette-step': [hctCoreFn] },
    byPart: new Map([
      ['palette-step', paletteStepFn],
      ['hct', hctFn],
    ]),
  };
}
// Mix opaque endpoints with complementary alpha so a changing sibling index
// never appears in a color-mix percentage. The 50/50 result has alpha 1/2.
export function paletteRangeRuleNode(selector = '.palette-step') {
  const a = 'oklab(from var(--gamut-palette-from) l a b / calc(1 - var(--gamut--range-t)))';
  const b = 'oklab(from var(--gamut-palette-to) l a b / var(--gamut--range-t))';
  return {
    selector,
    decls: [
      { name: '--gamut--range-t', expr: PALETTE_STEP_T_NO_IF },
      { name: '--gamut-out', expr: `oklab(from color-mix(in oklab, ${a}, ${b}) l a b / 1)` },
    ],
  };
}
export function paletteRangeRule(selector = '.palette-step') {
  return compileFamilyClass({ rules: [paletteRangeRuleNode(selector)] });
}
