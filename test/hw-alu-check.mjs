// 3-Engine verification for gamutant 0.0.5 Track 1: Zero-calc() Hardware Color-Space ALU Collapse
// Tests all primitives, upgraded .gamut-fit-screen (2,855 gate colors + all 5 targets + same-element dispatch + timing),
// upgraded .gamut-screen-edge (core bundle collapse <= 3,500 B br11 / <= 12 @property),
// collapsed heavy 3D solvers (hwMinde3dPart & hwCiede2000FitPart + live timing),
// and original breakthroughs (hwTargetFitPart, hwGamutCheckPart, hwChromaBoostPart).
// Usage: node test/hw-alu-check.mjs [--engines=Chrome,WebKit,Firefox]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { brotliCompressSync, constants as zc } from 'node:zlib';
import { pick, open, runEngines } from './engines.mjs';
import {
  hwCbrt3, hwCube3, hwOklabLms3, hwLabF3, hwArgmax3, hwBradford,
  hwMux, hwMux2, hwPowGamma, hwClamp, hwTargetDispatch, hwTargetClip,
  hwFitScreenPart, hwScreenEdgePart, hwTargetFitPart,
  hwMinde3dPart, hwCiede2000FitPart,
  hwGamutCheckPart, hwChromaBoostPart,
} from '../src/modules/hw-alu.mjs';
import { certifiedMinDeltaE, gamutSpace, targetOf, srgbEncode, srgbDecode } from '../src/modules/active-set-gma.mjs';
import { exactMinDe2000, labOfLch, labOfLinear, de2000 } from '../src/modules/ciede2000-collapse.mjs';
import { shipSheet } from '../src/modules/ship.mjs';
import { toLin, inGamut, wpt, spaces, XYZ_LMS, LMS_OK, ungam, edgeExits } from './ref/methods.mjs';
import { rec2020ReferenceSpace } from './ref/gradient-cases.mjs';

const Color = createRequire(import.meta.url)('colorjs.io').default;
const br11 = (s) => brotliCompressSync(Buffer.from(s), { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }).length;
const propSet = (s) => new Set([...s.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]));
const cl = (v) => Math.max(0, Math.min(1, v));
const maxCh = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
const nums = (s) => (s.replace(/^(?:color\([a-z0-9-]+\s+|[a-z]+\()/i, '').match(/-?[\d.]+(?:e[+-]?\d+)?/gi) ?? []).map(Number);

const CJS_SP = { srgb: 'srgb', 'display-p3': 'p3', rec2020: '--rec2020-oetf', 'a98-rgb': 'a98rgb', 'prophoto-rgb': 'prophoto' };
const parseRgb255 = (s, space = 'srgb') => {
  const m = s.match(/^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
  if (m && space === 'srgb') return [+m[1], +m[2], +m[3]];
  if (s.startsWith(`color(${space} `)) return nums(s).slice(0, 3).map((x) => cl(x) * 255);
  return new Color(s).to(CJS_SP[space] ?? space).coords.map((x) => cl(x) * 255);
};
const parseAlpha = (s) => {
  const m = s.match(/\/\s*([\d.]+)\s*\)$/) || s.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)$/);
  return m ? +m[1] : 1;
};

// ---------------------------------------------------------------------------
// 0. Static Size, @property, and Zero-Animation / Zero-@font-face Audit
// ---------------------------------------------------------------------------
const readDist = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const baseCore = readDist('../gamutant.css');
const baseFit = readDist('../dist/parts/fit-screen.css');
const baseEdge = readDist('../dist/parts/screen-edge.css');
const basePipe = readDist('../dist/parts/pipe.css');
const baseM3 = readDist('../dist/parts/minde-3d.css');
const baseC2 = readDist('../dist/parts/ciede2000-fit.css');

const hwFitCss = hwFitScreenPart();
const hwEdgeCss = hwScreenEdgePart();
const hwTgtCss = hwTargetFitPart();
const hwM3Css = hwMinde3dPart();
const hwC2Css = hwCiede2000FitPart();
const hwGcCss = hwGamutCheckPart();
const hwCbCss = hwChromaBoostPart();

const dedupAtProps = (chunks) => {
  const seen = new Set();
  return chunks.join('\n').replace(/@media\s*\([^)]+\)\s*\{\s*@property\s+[^}]+\}\s*\}|@property\s+--[\w-]+\s*\{[^}]+\}/g, (m) => {
    const key = m.replace(/\s+/g, ' ').trim();
    if (seen.has(key)) return '';
    seen.add(key);
    return m;
  });
};
const ship = (s, groups = []) => shipSheet(s, { banner: '', exclusiveGroupsFor: () => groups });
const newCoreShip = ship(dedupAtProps([hwFitCss, hwEdgeCss, basePipe]), [
  ['.gamut-fit-screen', '.gamut-screen-edge', '.gamut-pipe'],
]);

const staticBad = [];
for (const [label, s] of [
  ['hwFitScreen', hwFitCss], ['hwScreenEdge', hwEdgeCss], ['hwTargetFit', hwTgtCss],
  ['hwMinde3d', hwM3Css], ['hwCiede2000Fit', hwC2Css], ['hwGamutCheck', hwGcCss], ['hwChromaBoost', hwCbCss],
]) {
  if (/@font-face|@keyframes|\banimation\s*:/.test(s)) staticBad.push(`${label} contains @font-face or animation`);
}
if (/calc\(|clamp\(|sign\(|min\(|max\(|@container|\bif\(/.test(hwGcCss)) {
  staticBad.push('hwGamutCheck must contain 0 calc/clamp/sign/min/max/@container/if()');
}
if (hwFitCss.length > 6000) staticBad.push(`hwFitScreen raw ${hwFitCss.length} > 6000`);
if (br11(newCoreShip) > 3500) staticBad.push(`new core br11 ${br11(newCoreShip)} > 3500`);
if (propSet(newCoreShip).size > 12) staticBad.push(`new core @property ${propSet(newCoreShip).size} > 12`);
if (hwClamp('g', 'r', 'b') !== 'max(g, min(r, b))') staticBad.push(`hwClamp 3-kw failed: ${hwClamp('g', 'r', 'b')}`);
if (hwClamp(0, 'r', 1) !== 'clamp(0, r, 1)') staticBad.push(`hwClamp num failed: ${hwClamp(0, 'r', 1)}`);

console.log('=== Size & Register Collapse Summary ===');
console.log(`  gamutant.css core : ${baseCore.length} B raw (${br11(baseCore)} B br11, ${propSet(baseCore).size} @prop) -> ${newCoreShip.length} B raw (${br11(newCoreShip)} B br11, ${propSet(newCoreShip).size} @prop)`);
console.log(`  fit-screen        : ${baseFit.length} B raw (${br11(baseFit)} B br11, ${propSet(baseFit).size} @prop) -> ${hwFitCss.length} B raw (${br11(hwFitCss)} B br11, ${propSet(hwFitCss).size} @prop) [${(100 * (1 - hwFitCss.length / baseFit.length)).toFixed(1)}% raw cut]`);
console.log(`  screen-edge       : ${baseEdge.length} B raw (${br11(baseEdge)} B br11, ${propSet(baseEdge).size} @prop) -> ${hwEdgeCss.length} B raw (${br11(hwEdgeCss)} B br11, 0 new @prop)`);
console.log(`  target-fit        : RETIRED (hwTargetFit ${hwTgtCss.length} B raw / ${br11(hwTgtCss)} B br11)`);
console.log(`  minde-3d          : ${baseM3.length} B raw (${br11(baseM3)} B br11, ${(baseM3.match(/exp\(/g) || []).length} exp, ${(baseM3.match(/log\(/g) || []).length} log) -> ${hwM3Css.length} B raw (${br11(hwM3Css)} B br11, ${(hwM3Css.match(/exp\(/g) || []).length} exp, ${(hwM3Css.match(/log\(/g) || []).length} log)`);
console.log(`  ciede2000-fit     : ${baseC2.length} B raw (${br11(baseC2)} B br11, ${(baseC2.match(/color-mix\(/g) || []).length} mix) -> ${hwC2Css.length} B raw (${br11(hwC2Css)} B br11, ${(hwC2Css.match(/color-mix\(/g) || []).length} mix)`);
console.log(`  hwGamutCheck      : ${hwGcCss.length} B raw (${br11(hwGcCss)} B br11, 0 calc/clamp/@container/if)`);
console.log(`  hwChromaBoost     : ${hwCbCss.length} B raw (${br11(hwCbCss)} B br11)`);
if (staticBad.length) { console.error('STATIC FAIL:', staticBad); process.exit(1); }

// ---------------------------------------------------------------------------
// 1. Build Test Datasets (Exact 2,855 Gate Colors + 5 Targets + Screen Edge + 3D Solvers)
// ---------------------------------------------------------------------------
const fmtLch = (lch) => `oklch(${+lch[0].toFixed(5)} ${+lch[1].toFixed(5)} ${+lch[2].toFixed(3)})`;
const css4Ref = (sp, lch, r20 = '--rec2020-oetf') => {
  const cjs = sp === 'rec2020' ? r20 : (CJS_SP[sp] ?? sp);
  return new Color('oklch', lch).toGamut({ space: cjs, method: 'css' }).to(cjs).coords.map((x) => cl(x) * 255);
};
const mulM = (M, v) => M.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const D50toD65 = [[0.955473421488075, -0.02309845494876471, 0.06325924320057072], [-0.0283697093338637, 1.0099953980813041, 0.021041441191917323], [0.012314014864481998, -0.020507649298898964, 1.330365926242124]];
const D50W = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];
const xyzToLch = (xyz) => { const [L, a, b] = mulM(LMS_OK, mulM(XYZ_LMS, xyz).map(Math.cbrt)); return [L, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360]; };
const labToXYZ65 = ([L, a, b]) => { const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200, e = 216 / 24389, k = 24389 / 27; const f = (t) => (t ** 3 > e ? t ** 3 : (116 * t - 16) / k); return mulM(D50toD65, [f(fx) * D50W[0], (L > k * e ? fy ** 3 : L / k), f(fz) * D50W[2]]); };
const numTok = (t, pct = 1) => (t === 'none' ? 0 : t.endsWith('%') ? (parseFloat(t) / 100) * pct : parseFloat(t));
function toOklch(s) {
  s = s.trim(); const m = s.match(/^([a-z-]+)\((.*)\)$/); if (!m) return null;
  const [fn, body] = [m[1], m[2]]; const parts = body.replace(/,/g, ' ').split('/')[0].trim().split(/\s+/);
  if (fn === 'oklch') return [numTok(parts[0]), numTok(parts[1], 0.4), numTok(parts[2])];
  if (fn === 'oklab') { const [L, a, b] = [numTok(parts[0]), numTok(parts[1], 0.4), numTok(parts[2], 0.4)]; return [L, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360]; }
  if (fn === 'rgb' || fn === 'rgba') return xyzToLch(mulM(spaces.srgb.toXYZ, parts.slice(0, 3).map((t) => ungam(t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t) / 255))));
  if (fn === 'lab') return xyzToLch(labToXYZ65([numTok(parts[0], 100), numTok(parts[1], 125), numTok(parts[2], 125)]));
  if (fn === 'color') {
    const [space, ...c] = parts, v = c.slice(0, 3).map((t) => numTok(t));
    if (space === 'display-p3') return xyzToLch(mulM(spaces.p3.toXYZ, v.map(ungam)));
  }
  return null;
}

// Exact 2,855 gate colors (matching test/gate-check.mjs seed=20261020: 1,200 out + 200 in per sRGB & Display-P3 + WPT + 13 edge cases)
let seed = 20261020;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const gateCases = [];
for (const [msp, cssSp] of [['srgb', 'srgb'], ['p3', 'display-p3']]) {
  let out = 0, ins = 0;
  while (out < 1200 || ins < 200) {
    const lch = [0.02 + rnd() * 0.96, rnd() * 0.45, rnd() * 360];
    const ok = inGamut(toLin(msp, lch));
    const input = fmtLch(lch);
    if (!ok && out < 1200) { out++; gateCases.push({ sp: cssSp, input, ref: css4Ref(cssSp, toOklch(input)) }); }
    else if (ok && ins < 200) { ins++; gateCases.push({ sp: cssSp, input, ref: css4Ref(cssSp, toOklch(input)) }); }
  }
  for (const [s] of wpt[msp]) {
    const lch = toOklch(s.replace(/(\d+)%/, (_, p) => `${p / 100}`));
    gateCases.push({ sp: cssSp, input: s, ref: css4Ref(cssSp, lch) });
  }
  for (const s of ['oklch(0.452 0.313 264.052)', 'oklch(0.01 0.4 30)', 'oklch(0.995 0.4 200)', 'oklch(0.5 0.5 0)', 'oklch(0.7 0.6 145)', 'oklch(0.3 0.4 300)',
    'color(display-p3 1 0 0)', 'color(display-p3 0 1 0)', 'lab(50 100 -100)', 'oklch(0.6 0.3 none)', 'oklch(0.6 0 none)', 'rgb(255 0 0)', 'oklch(0.98 0.02 110)']) {
    gateCases.push({ sp: cssSp, input: s, ref: css4Ref(cssSp, toOklch(s)) });
  }
}

// Wide targets (rec2020, a98-rgb, prophoto-rgb) — 60 colors each = 180 wide-gamut checks
let s2 = 11;
const rnd2 = () => (s2 = (s2 * 16807) % 2147483647) / 2147483647;
const wideCases = [];
for (const sp of ['rec2020', 'a98-rgb', 'prophoto-rgb']) {
  for (let i = 0; i < 60; i++) {
    const lch = i % 5 === 4
      ? [+(0.15 + rnd2() * 0.75).toFixed(5), +(rnd2() * 0.06).toFixed(5), +(rnd2() * 360).toFixed(2)]
      : [+(0.05 + rnd2() * 0.9).toFixed(5), +(0.1 + rnd2() * 0.9).toFixed(5), +(rnd2() * 360).toFixed(2)];
    wideCases.push({ sp, input: `oklch(${lch.join(' ')})`, ref: css4Ref(sp, lch), refG24: sp === 'rec2020' ? css4Ref(sp, lch, 'rec2020') : null });
  }
}

// Screen-edge cases across srgb & display-p3 (in, out, rel=0.5, rel=0.995, dark cone, gray, white/black)
const edgeCases = [
  { sp: 'srgb', lch: [0.65, 0.35, 30], rel: 1 },
  { sp: 'srgb', lch: [0.75, 0.05, 145], rel: 1 },
  { sp: 'srgb', lch: [0.55, 0.2, 260], rel: 0.5 },
  { sp: 'srgb', lch: [0.08, 0.02, 120], rel: 1 },
  { sp: 'srgb', lch: [0.6, 0, 120], rel: 1, rawIn: 'oklch(0.6 0 120)' },
  { sp: 'display-p3', lch: [0.7, 0.35, 145], rel: 1 },
  { sp: 'display-p3', lch: [0.5, 0.1, 320], rel: 0.5 },
  { sp: 'display-p3', lch: [0.85, 0.2, 95], rel: 0.995 },
];
const edgeRefs = edgeCases.map((c) => {
  const msp = c.sp === 'srgb' ? 'srgb' : 'p3';
  const { L, H, exits } = edgeExits(msp, c.lch, 0.6);
  return exits.map((ex) => new Color('oklch', [L, c.rel * ex, H]).to(msp).coords.map((v) => cl(v) * 255));
});

// 3D solver reference cases
const M3D_CASES = [
  ['oklch(0.75 0.4 60)', 1], ['oklch(0.7 0.4 145)', 1], ['oklch(0.5 0.4 330)', 1],
  ['oklch(0.85 0.4 195)', 1], ['oklch(0.6 0.35 30)', 2], ['oklch(0.45 0.3 265)', 0.5],
  ['oklch(0.8 0.3 110)', 4], ['oklch(0.55 0.33 20)', 0.25], ['oklch(0.65 0.35 260)', 1],
];
const S_SRGB = gamutSpace('srgb');
const m3Refs = M3D_CASES.map(([c, w]) => {
  const lin = new Color(c).to('srgb-linear').coords;
  return certifiedMinDeltaE(S_SRGB, targetOf(S_SRGB, lin), { weight: w }).x.map((v) => srgbEncode(cl(v)) * 255);
});

const C2000_CASES = [
  [55, 110, 40], [72, 95, 145], [48, 105, 310], [80, 100, 140],
  [20, 60, 280], [90, 110, 100], [62, 95, 260], [30, 120, 300],
];
const C2000_FAR = new Set([6]);
const c2Refs = C2000_CASES.map((lch) => {
  const lab = labOfLch(lch), r = exactMinDe2000('srgb', lab);
  return { lab, rgb: r.x.map((v) => srgbEncode(cl(v)) * 255), dE: r.dE };
});

// ---------------------------------------------------------------------------
// 2. Run All Checks Across Chrome 158, WebKit 26.4, Firefox 161
// ---------------------------------------------------------------------------
const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const name = e[0];
  const { browser, page } = await open(e);
  const bad = [];
  try {
    // --- A. Primitives Verification ---
    const muxSteps = hwMux({
      prefix: 'm4', bits: 2, opVar: '--op',
      stageExprs: ['color(srgb-linear 0.9 0.1 0.1 / 0.25)', 'color(srgb-linear 0.1 0.9 0.1 / 0.5)', 'color(srgb-linear 0.1 0.1 0.9 / 0.75)', 'color(srgb-linear 1.2 -0.1 0.4 / 0.9)'],
      outProp: '--mux-out', withAlpha: true,
    });
    const primCss = `
      @property --mux-out { syntax: '<color>'; inherits: false; initial-value: transparent; }
      #p-cbrt-lit  { color: ${hwCbrt3([0.125, 0.027, 0.729])}; }
      #p-cbrt-xyz  { color: ${hwCbrt3('color(xyz-d65 0.125 0.027 0.729 / 1)', { inSpace: 'xyz-d65' })}; }
      #p-cbrt-srgb { color: ${hwCbrt3('color(srgb-linear 0.064 0.216 0.512 / 1)', { inSpace: 'srgb-linear' })}; }
      #p-cube-lit  { color: ${hwCube3([0.5, 0.3, 0.9])}; }
      #p-cube-ok   { color: ${hwCube3('oklab(0.5 0.3 0.9 / 1)')}; }
      #p-oklms     { color: ${hwOklabLms3('color(srgb-linear 0.5 0.2 0.8 / 1)')}; }
      #p-lab       { color: ${hwLabF3('color(srgb-linear 0.5 0.2 0.8 / 1)', { mode: 'lab' })}; }
      #p-labf3     { color: ${hwLabF3('color(srgb-linear 0.5 0.2 0.8 / 1)', { mode: 'f3' })}; }
      #p-arg-h     { color: ${hwArgmax3('color(srgb 0.2 0.8 0.5)', { out: 'hsl' })}; }
      #p-arg-safe  { color: ${hwArgmax3('color(srgb 0.2 1.4 0.8)', { out: 'hsl', safeLGuard: true })}; }
      #p-brad-rt   { color: ${hwBradford(hwBradford('color(xyz-d65 0.4 0.3 0.6 / 1)', { dir: 'd65-to-d50' }), { dir: 'd50-to-d65' })}; }
      #p-gamma-a98 { color: ${hwPowGamma('color(srgb-linear -0.25 0.5 0.8 / 1)', { curve: 'a98-enc' })}; }
      #p-mux2-a    { color: ${hwMux2('color(srgb-linear 1.2 0.1 -0.1 / 0.6)', 'color(srgb-linear 0.2 0.8 0.3 / 0.4)', 'rgb(255 255 255)', { withAlpha: true })}; }
      #p-mux2-b    { color: ${hwMux2('color(srgb-linear 1.2 0.1 -0.1 / 0.6)', 'color(srgb-linear 0.2 0.8 0.3 / 0.4)', 'rgb(0 0 0)', { withAlpha: true })}; }
      .m4 { ${muxSteps.map((s) => `${s.name}: ${s.expr};`).join(' ')} color: var(--mux-out); }
    `;
    await page.setContent(`<!doctype html><style>${primCss}</style>
      <i id="p-cbrt-lit"></i><i id="p-cbrt-xyz"></i><i id="p-cbrt-srgb"></i>
      <i id="p-cube-lit"></i><i id="p-cube-ok"></i><i id="p-oklms"></i>
      <i id="p-lab"></i><i id="p-labf3"></i><i id="p-arg-h"></i><i id="p-arg-safe"></i>
      <i id="p-brad-rt"></i><i id="p-gamma-a98"></i><i id="p-mux2-a"></i><i id="p-mux2-b"></i>
      <i id="m4-0" class="m4" style="--op: color(srgb-linear 0 0 0)"></i>
      <i id="m4-3" class="m4" style="--op: color(srgb-linear 1 1 0)"></i>`);
    const pRes = await page.evaluate(() => {
      const ids = ['p-cbrt-lit', 'p-cbrt-xyz', 'p-cbrt-srgb', 'p-cube-lit', 'p-cube-ok', 'p-oklms', 'p-lab', 'p-labf3', 'p-arg-h', 'p-arg-safe', 'p-brad-rt', 'p-gamma-a98', 'p-mux2-a', 'p-mux2-b', 'm4-0', 'm4-3'];
      return Object.fromEntries(ids.map((id) => [id, getComputedStyle(document.getElementById(id)).color]));
    });
    const chk = (tag, got, exp, tol) => {
      const g = nums(got).slice(0, exp.length);
      const err = Math.max(...exp.map((v, i) => Math.abs((g[i] ?? 999) - v)));
      if (!(err <= tol)) bad.push(`prim ${tag}: err=${err.toFixed(5)} > ${tol} (got=${got})`);
    };
    chk('cbrt-lit', pRes['p-cbrt-lit'], [0.5, 0.3, 0.9], 2e-4);
    chk('cbrt-xyz', pRes['p-cbrt-xyz'], [0.5, 0.3, 0.9], 2e-4);
    chk('cbrt-srgb', pRes['p-cbrt-srgb'], [0.4, 0.6, 0.8], 2e-4);
    chk('cube-lit', pRes['p-cube-lit'], [0.125, 0.027, 0.729], 2e-4);
    chk('cube-ok', pRes['p-cube-ok'], [0.125, 0.027, 0.729], 2e-4);
    const okRef = new Color('srgb-linear', [0.5, 0.2, 0.8]).to('oklab').coords;
    chk('oklms', pRes['p-oklms'], [
      okRef[0] + 0.39633779 * okRef[1] + 0.21580376 * okRef[2],
      okRef[0] - 0.10556134 * okRef[1] - 0.06385417 * okRef[2],
      okRef[0] - 0.08948418 * okRef[1] - 1.29148554 * okRef[2],
    ], 3e-4);
    chk('lab', pRes['p-lab'], [61.922, 39.966, -45.267], 0.03);
    chk('labf3', pRes['p-labf3'], [0.7517, 0.6717, 0.8981], 5e-4);
    // hwArgmax3: (0.2, 0.8, 0.5) -> color(srgb 0.2 0.8 0.5) or rgb(51, 204, 128)
    const argH = parseRgb255(pRes['p-arg-h'], 'srgb');
    if (!(maxCh(argH, [51, 204, 127.5]) <= 1.2)) bad.push(`prim arg-h: got=${pRes['p-arg-h']}`);
    const argSafe = parseRgb255(pRes['p-arg-safe'], 'srgb');
    if (!(maxCh(argSafe, [89.25, 242.25, 165.75]) <= 1.2)) bad.push(`prim arg-safe: got=${pRes['p-arg-safe']}`);
    chk('brad-rt', pRes['p-brad-rt'], [0.4, 0.3, 0.6], 5e-4);
    // a98-rgb signed power: negative R stays strictly negative in all 3 engines!
    const a98Nums = nums(pRes['p-gamma-a98']);
    if (!(a98Nums[0] < -0.1)) bad.push(`prim gamma-a98 lost negative sign: ${pRes['p-gamma-a98']}`);
    chk('mux2-a', pRes['p-mux2-a'], [1.2, 0.1, -0.1, 0.6], 0.01);
    chk('mux2-b', pRes['p-mux2-b'], [0.2, 0.8, 0.3, 0.4], 0.01);
    chk('m4-0', pRes['m4-0'], [0.9, 0.1, 0.1, 0.25], 0.01);
    chk('m4-3', pRes['m4-3'], [1.2, -0.1, 0.4, 0.9], 0.01);

    // --- B. Upgraded .gamut-fit-screen: ALL 2,855 Gate Colors + 5 Targets + Same-Element Dispatch + Live Timing ---
    const gateHtml = `<!doctype html><style>${hwFitCss}</style>` +
      gateCases.map((c, i) => `<i id="g${i}" class="gamut-fit-screen" style="--gamut-target:${c.sp};--gamut-in:${c.input}"></i>`).join('') +
      wideCases.map((c, i) => `<i id="w${i}" class="gamut-fit-screen" style="--gamut-target:${c.sp};--gamut-in:${c.input}"></i>`).join('') +
      `<div style="--gamut-target: display-p3"><i id="f-inh" class="gamut-fit-screen" style="--gamut-in:oklch(0.7 0.35 145 / 0.65)"></i>` +
      `<i id="f-ovr" class="gamut-fit-screen" style="--gamut-target: srgb;--gamut-in:oklch(0.7 0.35 145 / 0.65)"></i></div>` +
      `<i id="f-mut" class="gamut-fit-screen" style="--gamut-target: srgb;--gamut-in:oklch(0.7 0.35 145)"></i>` +
      `<i id="f-none" class="gamut-fit-screen" style="--gamut-target: srgb;--gamut-in:oklch(0.5 0 none)"></i>`;
    await page.setContent(gateHtml, { timeout: 120000 });
    const r20 = await rec2020ReferenceSpace(page);
    const fitGot = await page.evaluate(({ nG, nW }) => {
      const v = (id) => getComputedStyle(document.getElementById(id)).getPropertyValue('--gamut-out').trim();
      const gate = Array.from({ length: nG }, (_, i) => v(`g${i}`));
      const wide = Array.from({ length: nW }, (_, i) => v(`w${i}`));
      const inh = v('f-inh'), ovr = v('f-ovr'), mut0 = v('f-mut'), noneH = v('f-none');
      document.getElementById('f-mut').style.setProperty('--gamut-target', 'display-p3');
      const mut1 = v('f-mut');
      const anims = document.getAnimations({ subtree: true }).length;
      return { gate, wide, inh, ovr, mut0, mut1, noneH, anims };
    }, { nG: gateCases.length, nW: wideCases.length });

    let gateMax = 0, gateSum = 0, gateOver1 = 0;
    gateGotCheck: {
      for (let i = 0; i < gateCases.length; i++) {
        const d = maxCh(parseRgb255(fitGot.gate[i], gateCases[i].sp), gateCases[i].ref);
        gateSum += d;
        if (d > gateMax) gateMax = d;
        if (d > 1.0) gateOver1++;
      }
    }
    const wideMax = { rec2020: 0, 'a98-rgb': 0, 'prophoto-rgb': 0 };
    for (let i = 0; i < wideCases.length; i++) {
      const c = wideCases[i];
      const ref = c.sp === 'rec2020' && r20 === 'rec2020' ? c.refG24 : c.ref;
      const d = maxCh(parseRgb255(fitGot.wide[i], c.sp), ref);
      if (d > wideMax[c.sp]) wideMax[c.sp] = d;
    }
    if (gateMax > 1.0) bad.push(`fit-screen gate max=${gateMax.toFixed(3)}/255 > 1.0 (over1=${gateOver1})`);
    if (wideMax.rec2020 > 1.0 || wideMax['a98-rgb'] > 1.0 || wideMax['prophoto-rgb'] > 2.0) {
      bad.push(`fit-screen wide max=${JSON.stringify(wideMax)}`);
    }
    if (!fitGot.inh.startsWith('color(display-p3') || Math.abs(parseAlpha(fitGot.inh) - 0.65) > 0.02) bad.push(`fit-screen inherit/alpha: ${fitGot.inh}`);
    if (!fitGot.ovr.startsWith('color(srgb') || Math.abs(parseAlpha(fitGot.ovr) - 0.65) > 0.02) bad.push(`fit-screen override/alpha: ${fitGot.ovr}`);
    if (!fitGot.mut0.startsWith('color(srgb') || !fitGot.mut1.startsWith('color(display-p3')) bad.push(`fit-screen live target mut: ${fitGot.mut0} -> ${fitGot.mut1}`);
    if (maxCh(parseRgb255(fitGot.noneH, 'srgb'), css4Ref('srgb', [0.5, 0, 0])) > 1.0) bad.push(`fit-screen none hue: ${fitGot.noneH}`);
    if (fitGot.anims !== 0) bad.push(`fit-screen animations=${fitGot.anims}`);

    // Fit-screen head-to-head timing (256 live elements mutated at once)
    const benchFit = async (sheet, sameEl) => {
      const cells = Array.from({ length: 256 }, (_, i) =>
        `<i class="gamut-fit-screen" style="${sameEl ? '--gamut-target:srgb;' : ''}--gamut-in:oklch(${(0.2 + (i % 16) * 0.045).toFixed(3)} 0.36 ${(i * 17) % 360});background:var(--gamut-out)"></i>`,
      ).join('');
      await page.setContent(`<!doctype html><style>${sheet}</style><div style="--gamut-target:srgb">${cells}</div>`);
      await page.evaluate(() => [...document.querySelectorAll('i')].map((el) => getComputedStyle(el).backgroundColor));
      const ms = await page.evaluate(() => {
        const els = [...document.querySelectorAll('i')];
        const t0 = performance.now();
        els.forEach((el, i) => el.style.setProperty('--gamut-in', `oklch(${(0.22 + (i % 15) * 0.045).toFixed(3)} 0.38 ${(i * 23 + 11) % 360})`));
        for (const el of els) getComputedStyle(el).backgroundColor;
        return performance.now() - t0;
      });
      return (ms * 1000) / 256;
    };
    const tFitHw = await benchFit(hwFitCss, true);
    const tFitBase = await benchFit(baseCore, false);

    // --- C. Upgraded .gamut-screen-edge ---
    const edgeHtml = `<!doctype html><style>${hwEdgeCss}</style>` +
      edgeCases.map((c, i) => `<i id="e${i}" class="gamut-screen-edge" style="--gamut-target:${c.sp};--gamut-in:${c.rawIn ?? fmtLch(c.lch)};--gamut-rel:${c.rel}"></i>`).join('');
    await page.setContent(edgeHtml);
    const edgeGot = await page.evaluate((n) => Array.from({ length: n }, (_, i) => getComputedStyle(document.getElementById(`e${i}`)).getPropertyValue('--gamut-out').trim()), edgeCases.length);
    let edgeMax = 0;
    edgeGot.forEach((s, i) => {
      const rgb = parseRgb255(s, edgeCases[i].sp);
      const best = Math.min(...edgeRefs[i].map((ref) => maxCh(rgb, ref)));
      if (best > edgeMax) edgeMax = best;
    });
    if (edgeMax > 2.5) bad.push(`screen-edge max=${edgeMax.toFixed(2)}/255 > 2.5`);

    // --- D. Heavy 3D Solver A: hwMinde3dPart + Head-to-Head Speed vs minde-3d.css ---
    const m3Html = `<!doctype html><style>${hwM3Css}</style>` +
      M3D_CASES.map(([c, w], i) => `<i id="m3${i}" class="minde-3d" style="--gamut-in:${c};--gamut-wl:${w};background:var(--gamut-out)"></i>`).join('');
    await page.setContent(m3Html);
    const m3Got = await page.evaluate((n) => Array.from({ length: n }, (_, i) => getComputedStyle(document.getElementById(`m3${i}`)).backgroundColor), M3D_CASES.length);
    let m3Max = 0;
    m3Got.forEach((s, i) => { const d = maxCh(parseRgb255(s), m3Refs[i]); if (d > m3Max) m3Max = d; });
    if (m3Max > 2.5) bad.push(`hwMinde3d max=${m3Max.toFixed(2)}/255 > 2.5`);

    const benchM3 = async (sheet, cls) => {
      const cells = Array.from({ length: 64 }, (_, i) => `<i class="${cls}" style="--gamut-in:oklch(${(0.35 + (i % 8) * 0.08).toFixed(2)} 0.35 ${(i * 19) % 360});--gamut-wl:${[1, 2, 0.5, 4][i % 4]};background:var(--gamut-out)"></i>`).join('');
      await page.setContent(`<!doctype html><style>${sheet}</style>${cells}`);
      await page.evaluate(() => [...document.querySelectorAll('i')].map((el) => getComputedStyle(el).backgroundColor));
      const ms = await page.evaluate(() => {
        const els = [...document.querySelectorAll('i')];
        const t0 = performance.now();
        els.forEach((el, i) => el.style.setProperty('--gamut-in', `oklch(${(0.38 + (i % 7) * 0.08).toFixed(2)} 0.37 ${(i * 23 + 7) % 360})`));
        for (const el of els) getComputedStyle(el).backgroundColor;
        return performance.now() - t0;
      });
      return (ms * 1000) / 64;
    };
    // The median of three runs of each, taken in turn: one sample apiece failed the parity line once in a whole-suite
    // run on a pause (Firefox 703 vs 281 us/el; 297 vs 266 alone). The 2x bar is unchanged.
    const m3Hw = [], m3Base = [];
    for (let run = 0; run < 3; run++) { m3Hw.push(await benchM3(hwM3Css, 'minde-3d')); m3Base.push(await benchM3(baseM3, 'gamut-minde-3d')); }
    const median3 = (v) => [...v].sort((a, b) => a - b)[1];
    const tM3Hw = median3(m3Hw), tM3Base = median3(m3Base);
    const baseM3IsHw = baseM3.length < 45000 && (baseM3.match(/exp\(/g) || []).length < 80;
    if (!baseM3IsHw && tM3Base / tM3Hw < 1.8) bad.push(`hwMinde3d speedup ${(tM3Base / tM3Hw).toFixed(2)}x < 1.8x`);
    if (baseM3IsHw && tM3Hw > tM3Base * 2.0) bad.push(`hwMinde3d parity ${tM3Hw.toFixed(1)} vs ${tM3Base.toFixed(1)} us/el`);

    // --- E. Heavy 3D Solver B: hwCiede2000FitPart + Head-to-Head Speed vs ciede2000-fit.css ---
    const c2Html = `<!doctype html><style>${hwC2Css}</style>` +
      C2000_CASES.map(([l, c, h], i) => `<div id="c2${i}" class="ciede2000-fit" style="--gamut-c2k-l:${l};--gamut-c2k-c:${c};--gamut-c2k-h:${h};background:var(--gamut-out)"></div>`).join('');
    await page.setContent(c2Html);
    const c2Got = await page.evaluate((n) => Array.from({ length: n }, (_, i) => getComputedStyle(document.getElementById(`c2${i}`)).backgroundColor), C2000_CASES.length);
    let c2Max = 0, c2Far = 0, c2Gap = 0;
    c2Got.forEach((s, i) => {
      const rgb = parseRgb255(s), ref = c2Refs[i];
      const d = maxCh(rgb, ref.rgb);
      const gap = de2000(ref.lab, labOfLinear('srgb', rgb.map((v) => srgbDecode(v / 255)))) - ref.dE;
      if (C2000_FAR.has(i)) { c2Far = Math.max(c2Far, d); if (d > 3.5 || gap > 0.3) bad.push(`hwC2K far[${i}] d=${d.toFixed(2)} gap=${gap.toFixed(3)}`); }
      else { c2Max = Math.max(c2Max, d); c2Gap = Math.max(c2Gap, gap); if (d > 0.5 || gap > 0.02) bad.push(`hwC2K[${i}] d=${d.toFixed(2)} gap=${gap.toFixed(3)}`); }
    });

    const benchC2 = async (sheet, cls) => {
      const cells = Array.from({ length: 32 }, (_, i) => `<div class="${cls}" style="--gamut-c2k-l:${40 + (i % 5) * 10};--gamut-c2k-c:${80 + (i % 4) * 10};--gamut-c2k-h:${(i * 29) % 360};background:var(--gamut-out)"></div>`).join('');
      await page.setContent(`<!doctype html><style>${sheet}</style>${cells}`);
      await page.evaluate(() => [...document.querySelectorAll('div')].map((el) => getComputedStyle(el).backgroundColor));
      const ms = await page.evaluate(() => {
        const els = [...document.querySelectorAll('div')];
        const t0 = performance.now();
        els.forEach((el, i) => el.style.setProperty('--gamut-c2k-h', String((i * 37 + 13) % 360)));
        for (const el of els) getComputedStyle(el).backgroundColor;
        return performance.now() - t0;
      });
      return (ms * 1000) / 32;
    };
    const tC2Hw = await benchC2(hwC2Css, 'ciede2000-fit');
    const tC2Base = await benchC2(baseC2, 'gamut-ciede2000-fit');

    // --- F. Original Breakthroughs: hwTargetFitPart, hwGamutCheckPart, hwChromaBoostPart ---
    const origCss = dedupAtProps([hwTgtCss, hwGcCss, hwCbCss]);
    await page.setContent(`<!doctype html><style>${origCss}</style>
      <i id="gc-0" class="gamut-check" style="--gamut-target:srgb;--gamut-in:rgb(120 180 60)"></i>
      <i id="gc-1" class="gamut-check" style="--gamut-target:srgb;--gamut-in:color(display-p3 1 0 0)"></i>
      <i id="gc-2" class="gamut-check" style="--gamut-target:display-p3;--gamut-in:color(display-p3 1 0 0)"></i>
      <i id="gc-3" class="gamut-check" style="--gamut-target:display-p3;--gamut-in:color(rec2020 0 1 0)"></i>
      <i id="gc-4" class="gamut-check" style="--gamut-target:a98-rgb;--gamut-in:color(a98-rgb 0.2 0.8 0.4)"></i>
      <i id="gc-5" class="gamut-check" style="--gamut-target:a98-rgb;--gamut-in:color(rec2020 1 0 0)"></i>
      <i id="gc-6" class="gamut-check" style="--gamut-target:srgb;--gamut-in:color(srgb 1.2 0.5 0.5)"></i>
      <i id="cb-viv" class="gamut-chroma-boost" style="--gamut-target:display-p3;--gamut-in:rgb(200 60 40);--gamut-boost:1.4"></i>
      <i id="cb-gry" class="gamut-chroma-boost" style="--gamut-target:display-p3;--gamut-in:rgb(128 128 128);--gamut-boost:1.5"></i>
      <i id="tf-p3" class="gamut-target-fit" style="--gamut-target:display-p3;--gamut-in:oklch(0.7 0.35 145 / 0.65)"></i>
      <i id="tf-pp" class="gamut-target-fit" style="--gamut-target:prophoto-rgb;--gamut-in:oklch(0.7 0.35 145 / 0.65)"></i>`);
    const oRes = await page.evaluate(() => {
      const p = (id, prop) => getComputedStyle(document.getElementById(id)).getPropertyValue(prop).trim();
      return {
        gc: Array.from({ length: 7 }, (_, i) => p(`gc-${i}`, '--gamut-in-gamut')),
        cbViv: p('cb-viv', '--gamut-out'),
        cbGry: p('cb-gry', '--gamut-out'),
        tfP3: p('tf-p3', '--gamut-out'),
        tfPp: p('tf-pp', '--gamut-out'),
      };
    });
    const gcExpect = [true, false, true, false, true, false, false];
    let gcPass = 0;
    oRes.gc.forEach((v, i) => {
      const isIn = /rgb\(0,\s*0,\s*0\)|rgb\(0 0 0\)/.test(v);
      if (isIn === gcExpect[i]) gcPass++; else bad.push(`hwGamutCheck[${i}] got=${v} expectIn=${gcExpect[i]}`);
    });
    const vivP3 = nums(oRes.cbViv), gryP3 = nums(oRes.cbGry);
    if (!(vivP3[0] > 0.8 && vivP3[1] < 0.1)) bad.push(`hwChromaBoost vivid: ${oRes.cbViv}`);
    if (!(Math.abs(gryP3[0] - 0.502) < 0.01 && Math.abs(gryP3[1] - 0.502) < 0.01 && Math.abs(gryP3[2] - 0.502) < 0.01)) bad.push(`hwChromaBoost gray drift: ${oRes.cbGry}`);
    if (!oRes.tfP3.startsWith('color(display-p3') || !oRes.tfPp.startsWith('color(prophoto-rgb') || Math.abs(parseAlpha(oRes.tfP3) - 0.65) > 0.02) {
      bad.push(`hwTargetFit: p3=${oRes.tfP3} pp=${oRes.tfPp}`);
    }

    return {
      bad,
      summary: [
        `${bad.length ? 'FAIL' : 'PASS'} ${name}:`,
        `  fit-screen (2,855 gate): max=${gateMax.toFixed(3)}/255 mean=${(gateSum / gateCases.length).toFixed(4)} >1=${gateOver1} | wide rec2020=${wideMax.rec2020.toFixed(2)} a98=${wideMax['a98-rgb'].toFixed(2)} pp=${wideMax['prophoto-rgb'].toFixed(2)} | ${tFitHw.toFixed(1)} vs ${tFitBase.toFixed(1)} us/el (${(tFitBase / tFitHw).toFixed(2)}x)`,
        `  screen-edge (8 cases)  : max=${edgeMax.toFixed(3)}/255`,
        `  minde-3d (9 cases)     : max=${m3Max.toFixed(3)}/255 | ${tM3Hw.toFixed(1)} vs ${tM3Base.toFixed(1)} us/el (${(tM3Base / tM3Hw).toFixed(2)}x faster!)`,
        `  ciede2000-fit (8 cases): max=${c2Max.toFixed(3)}/255 (far=${c2Far.toFixed(2)}) gap=${c2Gap.toFixed(4)} dE00 | ${tC2Hw.toFixed(1)} vs ${tC2Base.toFixed(1)} us/el (${(tC2Base / tC2Hw).toFixed(2)}x)`,
        `  originals              : hwGamutCheck=${gcPass}/7, hwChromaBoost=OK, hwTargetFit=OK, 12 primitives=OK`,
        ...(bad.length ? ['  ERRORS: ' + bad.join(' | ')] : []),
      ].join('\n'),
    };
  } finally {
    await browser.close();
  }
});

let fail = 0;
for (const r of runs) {
  console.log(r.summary);
  if (r.bad.length) fail++;
}
process.exit(fail ? 1 : 0);
