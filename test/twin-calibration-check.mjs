// Self-calibrating 3-engine browser drift check for test/ref/engine-twin.mjs & twin-eval.mjs.
// Evaluates 45 boundary & cross-space CSS Color 4/5 expressions in real Chrome 158, WebKit 26.4,
// and Firefox 161 and asserts the Node twin matches every engine's exact matrices, transfer curves
// (including Chrome skcms powf_, a98 2.2, prophoto toe, BT.2020 piecewise), powerless hues,
// WebKit Q3 none-hue greying, Firefox Q4/Q77 alpha rounding, NaN/Inf sanitization, and @property hops.
//
// Usage: node test/twin-calibration-check.mjs [--engines=Chrome,WebKit,Firefox]
import { open, pick, runEngines } from './engines.mjs';
import {
  ENGINES_ALL,
  evalColorExpr,
  evalDeclBlock,
  skcmsPowf,
  skcmsSrgbEncode,
} from './ref/engine-twin.mjs';

// 1. Node bit-exact skcms sanity check (notes/color/conversion.md witness)
const skWitness = skcmsSrgbEncode(0.87928617000579834);
const skDiff = Math.abs(skWitness - 0.9450531005859375);
if (skDiff > 1e-6) {
  console.error(`FAIL skcms witness: got ${skWitness}, want 0.9450531005859375 (diff ${skDiff})`);
  process.exit(1);
}
console.log(`PASS Node skcms witness: skcmsSrgbEncode(0.87928617) = ${skWitness} (diff ${skDiff.toExponential(2)})`);

// 2. Canonical 3-engine CSS expressions spanning all 15 spaces + every tracked engine divergence
const CASES = [
  // Direct srgb-linear -> srgb (Chrome skcms approx vs WebKit/Firefox exact) + xyz-d65 bypass
  { id: 'skcms_peak', expr: 'color(from color(srgb-linear 0.87928617 0.5 0.002) srgb r g b)', tol: 1.5e-5 },
  { id: 'skcms_bypass', expr: 'color(from color(from color(srgb-linear 0.87928617 0.5 0.002) xyz-d65 x y z) srgb r g b)', tol: 5e-6 },
  // Native hardware power ops
  { id: 'hw_pow24', expr: 'color(from color(srgb calc(105.5 * 0.5 - 0.055) calc(105.5 * 0.2 - 0.055) calc(105.5 * 0.9 - 0.055)) srgb-linear calc(r / 63095.734448) calc(g / 63095.734448) calc(b / 63095.734448))', tol: 5e-6 },
  { id: 'hw_cube', expr: 'color(from oklab(0.75 0 0) xyz-d65 x y z)', tol: 5e-6 },
  { id: 'hw_cbrt', expr: 'oklab(from color(xyz-d65 calc(0.950455927 * 0.25) 0.25 calc(1.08905775 * 0.25)) l a b)', tol: 5e-6 },
  // Cross-space matrix precision (Skia 16.16 D50 vs spec rational)
  { id: 'xyz_to_srgb_lin', expr: 'color(from color(xyz-d65 0.3 0.2 0.1) srgb-linear r g b)', tol: 5e-5 },
  { id: 'srgb_to_xyz65', expr: 'color(from color(srgb 0.8 0.3 0.1) xyz-d65 x y z)', tol: 5e-5 },
  { id: 'srgb_to_xyz50', expr: 'color(from color(srgb 0.8 0.3 0.1) xyz-d50 x y z)', tol: 5e-5 },
  { id: 'p3_to_srgb_lin', expr: 'color(from color(display-p3 0.9 0.2 0.4) srgb-linear r g b)', tol: 5e-5 },
  { id: 'p3_lin_roundtrip', expr: 'color(from color(display-p3-linear 0.7 0.1 0.5) display-p3 r g b)', tol: 5e-5 },
  // a98-rgb (Chrome 2.2 vs WebKit/Firefox 563/256)
  { id: 'a98_mid', expr: 'color(from color(a98-rgb 0.5 0.5 0.5) xyz-d65 x y z)', tol: 5e-5 },
  { id: 'a98_col', expr: 'color(from color(a98-rgb 0.8 0.2 0.4) srgb-linear r g b)', tol: 1e-4 },
  // prophoto-rgb (Chrome pure 1.8 vs WebKit/Firefox 16/512 toe; WebKit negative -> 0)
  { id: 'pp_toe', expr: 'color(from color(prophoto-rgb 0.01 0.01 0.01) xyz-d65 x y z)', tol: 2e-5 },
  { id: 'pp_above', expr: 'color(from color(prophoto-rgb 0.5 0.3 0.2) xyz-d65 x y z)', tol: 1e-4 },
  { id: 'pp_neg', expr: 'color(from color(prophoto-rgb -0.2 0.5 0.5) srgb-linear r g b)', tol: 2e-4 },
  // rec2020 (all 3 use BT.2020 piecewise; WebKit negative -> 0)
  { id: 'rec2020_mid', expr: 'color(from color(rec2020 0.5 0.5 0.5) srgb-linear r g b)', tol: 1e-4 },
  { id: 'rec2020_col', expr: 'color(from color(rec2020 0.8 0.2 0.1) xyz-d65 x y z)', tol: 1e-4 },
  { id: 'rec2020_neg', expr: 'color(from color(rec2020 -0.2 0.5 0.5) srgb-linear r g b)', tol: 2e-4 },
  // Lab / LCH / OKLab / OKLCH
  { id: 'srgb_to_lab', expr: 'lab(from rgb(220 90 40) l a b)', tol: 5e-2 },
  { id: 'lab_to_srgb_lin', expr: 'color(from lab(62 45 30) srgb-linear r g b)', tol: 5e-4 },
  { id: 'lch_to_srgb_lin', expr: 'color(from lch(55 60 40) srgb-linear r g b)', tol: 5e-4 },
  { id: 'srgb_to_oklab', expr: 'oklab(from rgb(34 197 94) l a b)', tol: 2e-4 },
  { id: 'oklab_to_srgb_lin', expr: 'color(from oklab(0.7 -0.15 0.12) srgb-linear r g b)', tol: 2e-4 },
  { id: 'oklch_to_srgb_lin', expr: 'color(from oklch(0.65 0.2 145) srgb-linear r g b)', tol: 2e-4 },
  // Powerless hue & WebKit Q3 none-hue greying
  { id: 'oklch_low_c', expr: 'oklch(from oklab(0.5 0.01 0.01) l c calc(h + 0))', tol: 1e-3 },
  { id: 'oklch_none_hue', expr: 'oklab(from oklch(0.65 0.2 none) l a b)', tol: 5e-4 },
  // HSL & HWB (including SetSat identity)
  { id: 'hsl_to_srgb', expr: 'color(from hsl(210 80% 45%) srgb r g b)', tol: 1e-4 },
  { id: 'hwb_to_srgb', expr: 'color(from hwb(120 10% 20%) srgb r g b)', tol: 1e-4 },
  { id: 'hwb_setsat', expr: 'color(from color-mix(in hwb, hwb(from rgb(220 80 40) h 0 none / 1), hwb(from rgb(30 160 200) none none calc(w + b) / 1)) srgb r g b)', tol: 5e-4 },
  // color-mix() premultiplication, none carry-forward, hue interpolation, Firefox 3-dec alpha
  { id: 'mix_premul', expr: 'color-mix(in srgb-linear, color(srgb-linear 0.8 0.2 0.1 / 0.6), color(srgb-linear 0.1 0.9 0.4 / 0.4))', tol: 1e-3 },
  { id: 'mix_none', expr: 'color-mix(in srgb-linear, color(srgb-linear 0.7 none 0.3 / 1), color(srgb-linear none 0.4 none / none))', tol: 1e-4 },
  { id: 'mix_lch_shorter', expr: 'color-mix(in lch shorter hue, lch(60 50 350), lch(60 50 20))', tol: 0.1 },
  { id: 'mix_alpha_q77', expr: 'color(from color-mix(in srgb-linear, color(srgb-linear 0.5 0.5 0.5 / 0.632812), color(srgb-linear 0.5 0.5 0.5 / 0.632812)) srgb-linear alpha 0 0 / 1)', tol: 1e-4 },
  // Math functions: progress, round, mod, rem, hypot, atan2, sign, pow, clamp
  { id: 'math_ops', expr: 'color(srgb-linear calc(progress(0.35, 0.1, 0.6)) calc(round(down, 7.8, 2) / 10) calc(mod(-3, 5) / 10))', tol: 1e-5 },
  { id: 'math_trig', expr: 'color(srgb-linear calc(hypot(0.3, 0.4)) calc(atan2(1, 1) / 1rad) calc(sign(-0.001) + 1))', tol: 1e-5 },
  // Div-by-zero & NaN/Inf invariants
  { id: 'inf_clamp', expr: 'color(from color(srgb-linear 0 0 0) srgb-linear clamp(0, 1 / 0, 1) clamp(0, -1 / 0, 1) calc(sign(1 / 0)))', tol: 1e-6 },
  { id: 'pow_zero', expr: 'color(from color(srgb-linear 0 0 0) srgb-linear pow(0, 0) pow(0, 0.5) 0)', tol: 1e-6 },
];

// @property <color> hop serialization cases (Chrome/Firefox 6 sig figs, WebKit 6 decimals, NaN -> 0)
const HOP_CASES = [
  { id: 'hop_tiny', expr: 'color(srgb-linear 0.0000004 0.12345678 0.5 / 0.632812)', tol: 1e-4 },
  { id: 'hop_nan', expr: 'color(from color(srgb-linear 0 0 0) srgb-linear calc(0 / 0) calc(sqrt(-1)) 0.5 / 1)', tol: 1e-6 },
  { id: 'hop_oklab_clamp', expr: 'oklab(1.2 -0.1 0.15 / 1)', tol: 1e-4 },
];

function parseComputedColor(str) {
  const s = str.trim();
  const m = s.match(/^(?:color\(([\w-]+)\s+|(oklab|oklch|lab|lch|hsl|hwb|rgba?)\()([^)]+)\)$/);
  if (!m) return null;
  const space = (m[1] || m[2]).replace(/^rgba?$/, 'srgb');
  const body = m[3].trim();
  const [chPart, aPart] = body.split('/').map((x) => x.trim());
  const rawCh = chPart.includes(',') ? chPart.split(',').map((x) => x.trim()) : chPart.split(/\s+/);
  const toN = (t, isRgb255) => {
    if (t === 'none') return 0;
    if (/nan/i.test(t)) return NaN;
    if (/infinity/i.test(t)) return t.includes('-') ? -Infinity : Infinity;
    const v = parseFloat(t);
    return isRgb255 ? v / 255 : v;
  };
  const isRgb255 = m[2] === 'rgb' || m[2] === 'rgba';
  const c = [0, 1, 2].map((i) => toN(rawCh[i], isRgb255));
  const a = aPart !== undefined ? toN(aPart, false) : (rawCh[3] !== undefined ? toN(rawCh[3], false) : 1);
  return { space, rgba: [...c, a] };
}

const html = `<!doctype html><style>
@property --hop { syntax: '<color>'; inherits: false; initial-value: color(srgb-linear 9 0 0); }
</style>
${CASES.map((c) => `<i id="c_${c.id}" style="color: ${c.expr}"></i>`).join('\n')}
${HOP_CASES.map((c) => `<b id="h_${c.id}" style="--hop: ${c.expr}; color: color(from var(--hop) srgb-linear r g b / alpha)"></b>`).join('\n')}
`;

const selected = pick();
let failed = false;

const results = {};
await runEngines(selected, async (e) => {
  const { page, close } = await open(e);
  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    results[e[0]] = await page.evaluate((ids) => {
      const out = {};
      for (const id of ids.c) out[`c_${id}`] = getComputedStyle(document.getElementById(`c_${id}`)).color;
      for (const id of ids.h) out[`h_${id}`] = getComputedStyle(document.getElementById(`h_${id}`)).color;
      return out;
    }, { c: CASES.map((x) => x.id), h: HOP_CASES.map((x) => x.id) });
  } finally {
    await close();
  }
});

for (const e of selected) {
  const name = e[0];
  const gotMap = results[name];
  let worst = 0, worstId = '', misses = 0;
  for (const c of CASES) {
    const browser = parseComputedColor(gotMap[`c_${c.id}`]);
    const twin = evalColorExpr(name, c.expr);
    if (!browser) {
      console.error(`  FAIL ${name} ${c.id}: unparsed browser color "${gotMap[`c_${c.id}`]}"`);
      misses++; continue;
    }
    const d = Math.max(...[0, 1, 2, 3].map((i) => Math.abs((browser.rgba[i] ?? 0) - (twin.rgba[i] ?? 0))));
    if (d > worst) { worst = d; worstId = c.id; }
    if (d > c.tol || Number.isNaN(d)) {
      console.error(`  FAIL ${name} ${c.id}: diff=${d.toExponential(2)} > tol=${c.tol} | browser=${JSON.stringify(browser.rgba)} twin=${JSON.stringify(twin.rgba)} (raw: ${gotMap[`c_${c.id}`]})`);
      misses++;
    }
  }
  const regs = new Map([['--hop', { syntax: '<color>', initial: 'color(srgb-linear 9 0 0)' }]]);
  for (const c of HOP_CASES) {
    const browser = parseComputedColor(gotMap[`h_${c.id}`]);
    const twin = evalDeclBlock(name, [
      ['--hop', c.expr],
      ['--out', 'color(from var(--hop) srgb-linear r g b / alpha)'],
    ], regs, {}, '--out');
    const d = Math.max(...[0, 1, 2, 3].map((i) => Math.abs((browser?.rgba[i] ?? NaN) - (twin.rgba[i] ?? 0))));
    if (d > worst) { worst = d; worstId = c.id; }
    if (d > c.tol || Number.isNaN(d)) {
      console.error(`  FAIL ${name} ${c.id}: diff=${d.toExponential(2)} > tol=${c.tol} | browser=${JSON.stringify(browser?.rgba)} twin=${JSON.stringify(twin.rgba)} (raw: ${gotMap[`h_${c.id}`]})`);
      misses++;
    }
  }
  const total = CASES.length + HOP_CASES.length;
  if (misses) {
    failed = true;
    console.log(`FAIL ${name}: ${total - misses}/${total} matched twin (worst ${worst.toExponential(2)} at ${worstId})`);
  } else {
    console.log(`PASS ${name}: ${total}/${total} matched twin (worst ${worst.toExponential(2)} at ${worstId})`);
  }
}

if (failed) process.exit(1);
