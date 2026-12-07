// .palette-step: Material 3's tonal palette of one color, ported from material-color-utilities 0.4.0 (Apache-2.0),
// with wide-gamut `--gamut-target` support (srgb, display-p3, rec2020) and 5-step 1-eval Secant boundary solver.
import { IN0_ONE, SEED } from './common.mjs';
import { LINEAR_TO_XYZ } from './active-set-gma.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartFunction } from './part-ir.mjs';

export const PALETTE_STEP_T_NO_IF = 'clamp(0, var(--gamut-step, calc((sibling-index() - 1) / max(1, sibling-count() - 1))), 1)';
export const PALETTE_STEP_T_IF = 'clamp(0, if(style(--gamut-tone): 0; style(--gamut-step): var(--gamut-step); else: calc((sibling-index() - 1) / max(1, sibling-count() - 1))), 1)';
export const PALETTE_REL_EXPR = 'calc(var(--gamut-chroma-scale, 1) - 1)';

const mulM = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, a, k) => s + a * B[k][j], 0)));
const inv3M = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};

export function materialPart() {
  const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
  const S2X = [[0.41233895, 0.35762064, 0.18051042], [0.2126, 0.7152, 0.0722], [0.01932141, 0.11916382, 0.95034478]];
  const wp = [95.047, 100, 108.883];
  const yFromL = (l) => { const f = (l + 16) / 116; return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27)); };
  const La = (200 / Math.PI) * yFromL(50) / 100, W = M16.map((r) => r[0] * wp[0] + r[1] * wp[1] + r[2] * wp[2]);
  const d = Math.min(1, Math.max(0, 1 - Math.exp((-La - 42) / 92) / 3.6)), rgbD = W.map((w) => d * (100 / w) + 1 - d);
  const k4 = (1 / (5 * La + 1)) ** 4, fl = k4 * La + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * La);
  const n = yFromL(50) / 100, cz = 0.69 * (1.48 + Math.sqrt(n)), nbb = 0.725 / n ** 0.2;
  const rgbA = W.map((w, i) => { const f = (fl * rgbD[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
  const AWN = (2 * rgbA[0] + rgbA[1] + 0.05 * rgbA[2]), P1K = (50000 / 13) * nbb, K73 = (1.64 - 0.29 ** n) ** 0.73;
  const mul = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
  const SD_S = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * rgbD[i] * fl / 100 * S2X[k][j], 0)));
  const num = (x, p = 5) => Number(x.toPrecision(p)).toString().replace(/^(-?)0\./, '$1.');
  const sum = (terms) => terms.join(' + ').replace(/\+ -/g, '- '), lin = (cs, vars) => sum(cs.map((c, i) => `${num(c)} * ${vars[i]}`));
  const pm = (x) => `${x < 0 ? '-' : '+'} ${num(Math.abs(x))}`;
  const pre = '--gamut--mt-', R = (x) => `var(${pre}${x})`, regs = [], nums = [], steps = [], palSteps = [], hctSteps = [];
  const reg = (name, expr, to = steps) => { regs.push(pre + name); to.push({ name: pre + name, expr }); };
  const val = (name, expr, to = steps) => { nums.push(pre + name); to.push({ name: pre + name, expr }); };

  const targetConstants = (dest) => {
    const D2X = dest === 'srgb' ? S2X : LINEAR_TO_XYZ[dest];
    const OUT = dest === 'srgb' ? null : mulM(inv3M(LINEAR_TO_XYZ.srgb), D2X);
    const K = D2X[1];
    const SD = dest === 'srgb' ? SD_S : M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * rgbD[i] * fl / 100 * D2X[k][j], 0)));
    const LIN = inv3M(SD);
    const nk = Math.hypot(...K), kh = K.map((x) => x / nk), unit = (v) => v.map((x) => x / Math.hypot(...v));
    const E1 = unit([1 - kh[0] * kh[0], -kh[0] * kh[1], -kh[0] * kh[2]]), E2 = [kh[1] * E1[2] - kh[2] * E1[1], kh[2] * E1[0] - kh[0] * E1[2], kh[0] * E1[1] - kh[1] * E1[0]];
    const OPP = [[1, -12 / 11, 1 / 11], [1 / 9, 1 / 9, -2 / 9]], L = OPP.map((r) => [E1, E2].map((e) => r.reduce((s, x, i) => s + x * mul(SD, e)[i], 0)));
    const dl = L[0][0] * L[1][1] - L[0][1] * L[1][0];
    const U = [0, 1, 2].map((i) => (E1[i] * L[1][1] - E2[i] * L[1][0]) / dl / 100000);
    const V = [0, 1, 2].map((i) => (E2[i] * L[0][0] - E1[i] * L[0][1]) / dl / 100000);
    const SG = SD.map((r) => (r[0] + r[1] + r[2]) * 100);
    const SU = mul(SD, U).map((v) => v * 100), SV = mul(SD, V).map((v) => v * 100);
    const KL = [0, 1, 2].map((i) => K.reduce((s, k, j) => s + k * LIN[j][i], 0) / 100);
    return { K, SD, LIN, U, V, SG, SU, SV, KL, OUT };
  };

  val('tone', 'clamp(0, var(--gamut-tone, calc(95 - 85 * var(--gamut--step-t))), 100)', palSteps);
  hctSteps.push(
    { name: `${pre}tone`, expr: 'clamp(0, var(--gamut-hct-t, 50), 100)' },
    { name: `${pre}hr`, expr: 'calc((mod(var(--gamut-hct-h, 0) + 180, 360) - 180) * pi / 180)' },
  );
  val('yellow', `calc(clamp(0, sign(${R('hr')} - ${num(105 * Math.PI / 180, 5)}) + 1, 1) * clamp(0, sign(${num(125 * Math.PI / 180, 5)} - ${R('hr')}), 1))`, hctSteps);
  steps.push(
    { name: `${pre}yt`, expr: `calc(clamp(0, 1 - abs(${R('tone')} - 99) * 1000000, 1) * var(--gamut--mt-yellow))` },
    { name: `${pre}te`, expr: `calc(${R('tone')} - ${R('yt')})` },
  );
  const T = R('te'), Y = R('y'), above = `clamp(0, sign(${T} - 8), 1)`;
  val('y', `calc(${above} * (${T} + 16) * (${T} + 16) * (${T} + 16) / 1560896 + (1 - ${above}) * ${T} * ${num(27 / 24389)})`);

  const srgbC = targetConstants('srgb');
  const c5cz9 = num((5 * cz) / 9), cInv42 = num(1 / 0.42);
  const sgAvg = (2 * srgbC.SG[0] + srgbC.SG[1] + 0.05 * srgbC.SG[2]) / 3.05;
  steps.push(
    { name: `${pre}q0`, expr: `clamp(1e-9, ${num(3.05 * 400 / AWN)} / (1 + 27.13 * exp(-.42 * log(max(1e-30, ${num(sgAvg)} * ${Y})))), 1)` },
    { name: `${pre}iy0`, expr: `calc(1 / max(1e-9, ${Y}))` },
    { name: `${pre}iy1`, expr: `calc(1 / max(1e-9, 1 - ${Y}))` },
  );
  const x = (i) => `(${lin(SD_S[i].map((v) => v * 100), ['r', 'g', 'b'])})`;
  const ad = (e) => `calc(sign(${e}) * 400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, abs(${e}))))))`;
  const adBody = `srgb-linear ${['r', 'g', 'b'].map(ad).join(' ')} / 1`;
  const adStage = (src) => `color(from color(from ${src} srgb-linear ${[0, 1, 2].map((i) => `calc(${x(i)})`).join(' ')} / 1) var(${pre}ad))`;
  const a = '(11 * r - 12 * g + b)', b = '(r + g - 2 * b) * 11 / 9';
  const s1Stage = adStage('var(--gamut--in0)');
  const s2u = `color(from ${s1Stage} srgb-linear calc(${a}) calc(${b}) calc(max(0, (2 * r + g + .05 * b) / ${num(AWN)})) / calc(.5 + (r + g + 1.05 * b + .305) / 3000))`;
  const kq = `${num(23 * 11 * 3000)} * (alpha - .5) / max(1e-30, exp(${num(10 / 9)} * log(max(1e-30, var(--gamut--rel) + 1))) * (r * r + g * g) * exp(${c5cz9} * log(max(1e-30, b))))`;
  const s2a = `color(from ${s2u} srgb-linear r g calc(${kq}) / 1)`;
  reg('s2', `color(from ${s2a} srgb-linear calc(b * r) calc(b * g) calc(atan2(g, r) / 1rad) / 1)`, palSteps);
  const cEff = 'max(0, var(--gamut-hct-c, 48))';
  hctSteps.push(
    { name: `${pre}qd`, expr: `calc(sign(${cEff}) * ${num(23 * P1K * 0.25)} * (cos(${R('hr')} + 2) + 3.8) / exp(${num(10 / 9)} * log(max(1e-9, ${cEff} / ${num(K73)}))))` },
    { name: `${pre}s2`, expr: `color(srgb-linear calc(${R('qd')} * cos(${R('hr')})) calc(${R('qd')} * sin(${R('hr')})) ${R('hr')} / 1)` },
  );
  const grey = `1 - sign(hypot(r, g)) * max(0, sign(2e9 - hypot(r, g))) * max(0, sign(49.999 - abs(${T} - 50)))`;
  const WT = [[451, 288], [-891, -261], [-220, -6300]].map(([p, q]) => [p / 1403, q / 1403]);
  const X = (q, i) => `${num(460 * AWN / 1403)} * ${q} + b * (${lin(WT[i], ['r', 'g'])})`;
  const uInv = (q, i) => `calc(exp(${cInv42} * log(max(1e-30, 27.13 / (400 / (${X(q, i)}) - 1)))))`;
  const Gfrom = `${num(23 * AWN)} * (alpha + ${num(0.305 / AWN)}) / max(1e-9, (r * r + g * g) * exp(${c5cz9} * log(max(1e-30, alpha))) + 11 * r + 108 * g)`;

  const targetDecls = (dest) => {
    const { K, LIN, U, V, SG, SU, SV, KL, OUT } = dest === 'srgb' ? srgbC : targetConstants(dest);
    const Dcs = (i) => `${num(U[i])} * r ${pm(V[i])} * g`;
    const wExpr = `clamp(0, sign(min(r, g, b) + .00001), 1) * clamp(0, sign(1.0001 - max(r, g, b)), 1) * clamp(0, sign(${Y} / 100 - abs(${lin(K, ['r', 'g', 'b'])} - ${Y})), 1)`;
    return [
      { name: `${pre}fn`, expr: `srgb-linear none none calc(clamp(0, alpha * (.3925 + .9113 * ${Y} / (.5 * ${Y} + max(1e-11, ${lin(KL, ['r', 'g', 'b'])}))), 1)) / none` },
      { name: `${pre}lin`, expr: `srgb-linear ${LIN.map((row) => `calc(${lin(row.map((v) => v / 100), ['r', 'g', 'b'])})`).join(' ')} / 1` },
      { name: `${pre}w`, expr: `srgb-linear r g b / calc(${wExpr})` },
      { name: `${pre}mu`, expr: `calc(1 / max(max(${[0, 1, 2].map(Dcs).join(', ')}) * ${R('iy1')}, -1 * min(${[0, 1, 2].map(Dcs).join(', ')}) * ${R('iy0')}))` },
      { name: `${pre}ab`, expr: `srgb-linear ${[0, 1, 2].map((i) => `calc(1 / (1 + 27.13 * exp(-.42 * log(max(1e-30, ${num(SG[i])} * ${Y} + (${num(SU[i])} * r ${pm(SV[i])} * g) * b)))))`).join(' ')} / 1` },
      { name: `${pre}edg`, expr: `srgb-linear ${[0, 1, 2].map((i) => `calc(${Y} + (${Dcs(i)}) * b)`).join(' ')} / alpha` },
      { name: `${pre}p0`, expr: dest === 'srgb' ? `srgb-linear 0 0 calc((1 - clamp(0, sign(${T} - 98.5), 1) * max(0, sign(1.91 - abs(b - .077)))) * (b - .08 * sin(2 * b)) + clamp(0, sign(${T} - 98.5), 1) * max(0, sign(1.91 - abs(b - .077))) * (-.5166 - .434 * clamp(0, (-1.297 - b) / .536, 1) + 32 * pi)) / 1` : 'srgb-linear 0 0 calc(b - .08 * sin(2 * b)) / 1' },
      { name: `${pre}out`, expr: OUT ? `srgb-linear ${OUT.map((row) => `calc(${lin(row, ['r', 'g', 'b'])})`).join(' ')} / 1` : 'srgb-linear r g b / 1' },
    ];
  };

  steps.push(
    { name: `${pre}g`, expr: `srgb-linear r g calc(${Gfrom}) / alpha` },
    { name: `${pre}ux`, expr: `srgb-linear ${[0, 1, 2].map((i) => uInv('alpha', i)).join(' ')} / alpha` },
    ...targetDecls('srgb'),
    { name: `${pre}hh`, expr: 'calc(atan2((r + g - 2 * b) * 11 / 9, 11 * r - 12 * g + b) / 1rad)' },
  );
  const invPipe = (sqExpr) => `color(from color(from ${sqExpr} ${R('g')}) ${R('ux')})`;
  steps.push({ name: `${pre}gf`, expr: `color(from ${R('s2')} srgb-linear r g calc(${grey}) / 1)` });
  // NJ = 2 Pade(1,1) interior J steps from exact q_grey(Y) holds high-chroma wide-gamut interiors within <= 0.05/255.
  reg('j1', `color-mix(in srgb-linear, color(from ${R('gf')} srgb-linear r g none / 1), color(from ${invPipe(`color(from ${R('gf')} srgb-linear r g 0 / calc((1 - b) * ${R('q0')}))`)} ${R('fn')}))`);
  const j2Expr = `color-mix(in srgb-linear, color(from ${R('j1')} srgb-linear r g none / 1), color(from ${invPipe(`color(from ${R('j1')} srgb-linear r g 0 / b)`)} ${R('fn')}))`;
  const piExpr = invPipe(`color(from ${j2Expr} srgb-linear r g 0 / b)`);
  const pExpr = `color(from ${piExpr} ${R('lin')})`;
  steps.push({ name: `${pre}pw`, expr: `color(from ${pExpr} ${R('w')})` });

  // 5-step 1-eval-per-step Secant tonal boundary solver (kills Newton cube-edge kink 2-cycles across sRGB/P3/Rec2020).
  const edgeErr = (psiCol) => {
    const cs = `color(from ${psiCol} srgb-linear calc(cos(b)) calc(sin(b)) 0 / 1)`;
    const m = `color(from ${cs} srgb-linear r g ${R('mu')} / 1)`;
    const eh = `color(from color(from ${m} ${R('ab')}) srgb-linear calc(2 * ${R('hh')}) 0 0 / 1)`;
    const hTarget = `color(from ${R('s2')} srgb-linear 0 calc(2 * b) 0 / 1)`;
    return `color(from color-mix(in srgb-linear, ${eh}, ${hTarget}) srgb-linear calc(mod(r - g + 3 * pi, 2 * pi) - pi) 0 0 / 1)`;
  };
  const p0Col = `color(from ${R('s2')} ${R('p0')})`;
  const e0Col = edgeErr(p0Col);
  reg('st0', `color(from color-mix(in srgb-linear, color(from ${p0Col} srgb-linear calc(2 * b) 0 0 / 1), color(from ${e0Col} srgb-linear 0 calc(2 * r) 0 / 1)) srgb-linear r g calc(r - .65 * max(0, sign(50 - r)) * g) / 1)`);

  let st = R('st0');
  for (let k = 1; k <= 5; k++) {
    steps.push({ name: `${pre}ec${k}`, expr: edgeErr(st) });
    const ec = R(`ec${k}`);
    const dMix = `color-mix(in srgb-linear, color(from ${ec} srgb-linear calc(2 * r) 0 0 / 1), color(from ${st} srgb-linear 0 calc(2 * g) calc(2 * (b - r)) / 1))`;
    const dCol = `color(from ${dMix} srgb-linear 0 0 calc(clamp(-.8, r * b / (sign(r - g + 1e-12) * max(1e-7, abs(r - g))), .8)) / 1)`;
    const updMix = `color-mix(in srgb-linear, color(from ${st} srgb-linear calc(2 * b) 0 0 / 1), color-mix(in srgb-linear, color(from ${ec} srgb-linear 0 calc(4 * r) 0 / 1), color(from ${dCol} srgb-linear 0 0 calc(4 * b) / 1)))`;
    reg(`st${k}`, `color(from ${updMix} srgb-linear r g calc(r - max(0, sign(50 - r)) * b) / 1)`);
    st = R(`st${k}`);
  }
  const first = `color-mix(in srgb-linear, color(from ${R('pw')} srgb-linear calc(2 * alpha) none none), color(from ${R('gf')} srgb-linear calc(4 * b) none none))`;
  reg('mf', `color(from color-mix(in srgb-linear, ${first}, color(from ${st} srgb-linear none b none / none)) srgb-linear r g 0 / 1)`);
  const edgeCs = `color(from ${R('mf')} srgb-linear calc(cos(g)) calc(sin(g)) calc(max(0, 1 - r)) / min(1, abs(r - 1)))`;
  const edgeMu = `color(from ${edgeCs} srgb-linear r g calc(b * ${R('mu')}) / alpha)`;
  const edge = `color(from ${edgeMu} ${R('edg')})`;
  const destClamped = `color(from color-mix(in srgb-linear, ${R('pw')}, ${edge}) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  const clamped = `color(from ${destClamped} ${R('out')})`;
  const out = `color-mix(in srgb, ${clamped}, white calc(${R('yt')} * 50%))`;
  const targetBlocks = ['display-p3', 'rec2020'].map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: '.hct', decls: targetDecls(dest) }],
  }));
  const seed = 'var(--gamut-in, oklch(var(--gamut-l, 0.5) var(--gamut-c, 0) var(--gamut-h, 0)))';
  const hueR = `atan2((r + g - 2 * b) * 11 / 9, 11 * r - 12 * g + b) / 1rad`;
  const yf = (c) => `color(from color(from ${adStage(c)} srgb-linear calc(${hueR}) 0 0 / 1) srgb-linear calc(clamp(0, sign(r - ${num(105 * Math.PI / 180, 5)}) + 1, 1) * clamp(0, sign(${num(125 * Math.PI / 180, 5)} - r), 1)) 0 0)`;
  const parentStep = { name: '--gamut--mt-yf', expr: yf(seed) };
  const onStepDecls = [
    { name: '--gamut--mt-yf', expr: `color(from ${R('s2')} srgb-linear calc(clamp(0, sign(b - ${num(105 * Math.PI / 180, 5)}) + 1, 1) * clamp(0, sign(${num(125 * Math.PI / 180, 5)} - b), 1)) 0 0)` },
    { name: '--gamut--mt-yellow', expr: 'if(style(--gamut--mt-yf: color(srgb-linear 1 0 0)): 1; else: 0)' },
  ];
  return { regs, nums, steps, palSteps, hctSteps, out, targetBlocks, parentStep, onStepDecls, adStep: { name: `${pre}ad`, expr: adBody } };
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
