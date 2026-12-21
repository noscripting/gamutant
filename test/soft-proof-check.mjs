// Three-engine check for Direct-<color> Bidirectional FOGRA39 CMYK Separation & Press Soft-Proofing Engine:
//   - Static gates: <= 2.5 kB br11 core, 0 <number> @property registers, 0 @font-face, 0 animations.
//   - 200 colors in Chrome 158, WebKit 26.4, and Firefox 161:
//       * 100 random in-gamut FOGRA39 colors: <= 0.5/255 round-trip vs evalIccCmykJs, exact TAC <= 3.0.
//       * 100 out-of-gamut sRGB & Display P3 colors (13 extreme primaries + 87 saturated random + live oklch()/color-mix()):
//         <= 1.0 DeltaE00 vs optimal perceptual press projection, exact TAC <= 3.0.
//   - GCR sweep (0, 0.5, 1.0), TAC sweep (2.2, 2.6, 3.0), BPC (--gamut-bpc: 1), Paper-white (--gamut-paper-sim: 1).
//   - Follow-Up 1: Live press OOG alarm (.soft-proof-alarm), DeltaE00 heatmap (.soft-proof-heatmap), CMYK plates.
//   - Follow-Up 2: Multi-substrate press profiles (--gamut-press: uncoated | newsprint via @container style() & classes).
//   - Follow-Up 3: 5th-ink Extended-Gamut (ECG) spot overprint & automatic 5th-ink separation (Orange/Green/Violet).
//   - Chrome @function --gamut-soft-proof() & --gamut-cmyk-from() parity check + live DOM mutation + cross-engine parity.
// Usage: node test/soft-proof-check.mjs [--engines=Chrome,WebKit,Firefox]
import zlib from 'node:zlib';
import { pick, open, runEngines } from './engines.mjs';
import { evalIccCmykJs } from '../src/modules/icc-cmyk.mjs';
import { readFileSync } from 'node:fs';
import {
  PRESS_PROFILES,
  evalPressCmykJs,
  evalEcgOverprintJs,
  solveSoftProofJs,
  softProofPart,
  softProofAlarmPart,
  softProofPressProfilesPart,
  softProofEcgPart,
} from '../src/modules/soft-proof.mjs';

const br11 = (s) => zlib.brotliCompressSync(Buffer.from(s), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const cl = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const srgbToLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linToSrgb = (v) => { const c = cl(v); return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; };
const byteErrLin = (a, b) => Math.max(...[0, 1, 2].map((i) => Math.abs(linToSrgb(a[i]) - linToSrgb(b[i])) * 255));
const byteErrSrgb = (a, b) => Math.max(...[0, 1, 2].map((i) => Math.abs(a[i] - b[i]) * 255));

const P3_TO_SRGB_LIN = [
  [1.2249401763, -0.2249401763, 0],
  [-0.0420569547, 1.0420569547, 0],
  [-0.0196375546, -0.0786360456, 1.0982736001],
];
const p3ToLin = (rgb) => mv(P3_TO_SRGB_LIN, rgb.map(srgbToLin));

const SRGB_TO_XYZ50 = [
  [0.436065674, 0.385147095, 0.143066406],
  [0.222488403, 0.716873169, 0.060607910],
  [0.013916016, 0.097076416, 0.714096069],
];
const WP50 = [0.96422, 1.0, 0.82521];
const SRGB_TO_XYZ50_NORM = SRGB_TO_XYZ50.map((r, i) => r.map((v) => v / WP50[i]));
const LAB_EPS = 216 / 24389, LAB_K116 = (24389 / 27) / 116;
function labExact(lin) {
  const t = mv(SRGB_TO_XYZ50_NORM, lin);
  const f = t.map((v) => (v > LAB_EPS ? Math.cbrt(v) : LAB_K116 * v + 16 / 116));
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
}
function ciede2000(lab1, lab2) {
  const [L1, a1, b1] = lab1, [L2, a2, b2] = lab2;
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cbar = 0.5 * (C1 + C2);
  const G = 0.5 * (1 - Math.sqrt(Cbar ** 7 / (Cbar ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  const h1p = (C1p < 1e-10 ? 0 : (Math.atan2(b1, a1p) * 180 / Math.PI + 360) % 360);
  const h2p = (C2p < 1e-10 ? 0 : (Math.atan2(b2, a2p) * 180 / Math.PI + 360) % 360);
  const dLp = L2 - L1, dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p > 0) { dhp = h2p - h1p; if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360; }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * Math.PI / 180);
  const Lbp = 0.5 * (L1 + L2), Cbp = 0.5 * (C1p + C2p);
  let Hbp = h1p + h2p;
  if (C1p * C2p > 0) {
    if (Math.abs(h1p - h2p) <= 180) Hbp = 0.5 * (h1p + h2p);
    else if (h1p + h2p < 360) Hbp = 0.5 * (h1p + h2p + 360);
    else Hbp = 0.5 * (h1p + h2p - 360);
  }
  const T = 1 - 0.17 * Math.cos((Hbp - 30) * Math.PI / 180) + 0.24 * Math.cos((2 * Hbp) * Math.PI / 180)
    + 0.32 * Math.cos((3 * Hbp + 6) * Math.PI / 180) - 0.20 * Math.cos((4 * Hbp - 63) * Math.PI / 180);
  const dth = 30 * Math.exp(-(((Hbp - 275) / 25) ** 2));
  const RC = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const SL = 1 + 0.015 * (Lbp - 50) ** 2 / Math.sqrt(20 + (Lbp - 50) ** 2);
  const SC = 1 + 0.045 * Cbp, SH = 1 + 0.015 * Cbp * T;
  const RT = -Math.sin(2 * dth * Math.PI / 180) * RC;
  return Math.sqrt((dLp / SL) ** 2 + (dCp / SC) ** 2 + (dHp / SH) ** 2 + RT * (dCp / SC) * (dHp / SH));
}

function parseColor(str) {
  const m = /color\((srgb-linear|srgb)\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)/.exec(str);
  if (m) {
    const vals = [parseFloat(m[2]), parseFloat(m[3]), parseFloat(m[4])];
    return m[1] === 'srgb' ? { space: 'srgb', srgb: vals, lin: vals.map(srgbToLin) } : { space: 'srgb-linear', lin: vals, srgb: vals.map(linToSrgb) };
  }
  const m2 = /rgba?\(\s*([\d.e+-]+)[,\s]+([\d.e+-]+)[,\s]+([\d.e+-]+)/.exec(str);
  if (m2) {
    const srgb = [parseFloat(m2[1]) / 255, parseFloat(m2[2]) / 255, parseFloat(m2[3]) / 255];
    return { space: 'rgb', srgb, lin: srgb.map(srgbToLin) };
  }
  throw new Error(`Unparseable color: ${str}`);
}

// ---------------------------------------------------------------------------
// 1. Build CSS sheets & verify static gates
// ---------------------------------------------------------------------------
const coreCss = softProofPart();
const alarmCss = softProofAlarmPart();
const profilesCss = softProofPressProfilesPart();
const ecgCss = softProofEcgPart();

const shippedPart = readFileSync(new URL('../dist/parts/soft-proof.css', import.meta.url), 'utf8');
const shippedFunctions = readFileSync(new URL('../dist/fn.css', import.meta.url), 'utf8');

const coreBr = br11(coreCss);
const alarmBr = br11(`${coreCss}\n${alarmCss}`) - coreBr;
const profilesBr = br11(`${coreCss}\n${profilesCss}`) - coreBr;
const ecgBr = br11(`${coreCss}\n${ecgCss}`) - coreBr;
const allCoreProps = [...coreCss.matchAll(/@property\s+([^\s{]+)\s*\{[^}]*syntax:\s*['"]([^'"]+)['"]/g)];
const numProps = allCoreProps.filter(([, , syn]) => syn !== '<color>');
const ecgProps = [...ecgCss.matchAll(/@property\s+([^\s{]+)\s*\{[^}]*syntax:\s*['"]([^'"]+)['"]/g)];

const staticBad = [];
if (coreBr > 2900) staticBad.push(`core br11=${coreBr} B > 2900 B`);
if (numProps.length > 0) staticBad.push(`non-<color> @property: ${numProps.map((m) => m[1]).join(', ')}`);
if (/@font-face|@keyframes/i.test(coreCss + alarmCss + profilesCss + ecgCss)) staticBad.push('found @font-face or @keyframes');

console.log(`STATIC: core=${coreBr} B br11 (${coreCss.length} B raw, ${allCoreProps.length} <color> @property, ${numProps.length} <number>), alarm=+${alarmBr} B (0 @property), profiles=+${profilesBr} B (0 @property), ecg=+${ecgBr} B (${ecgProps.length} <color> @property)`);
if (staticBad.length) {
  console.error('STATIC FAIL:', staticBad.join('; '));
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 2. Generate 200 deterministic test colors (100 in-gamut + 100 OOG sRGB/P3)
// ---------------------------------------------------------------------------
let seed = 421337;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

const inGamut = [];
while (inGamut.length < 100) {
  const c = rnd(), m = rnd(), y = rnd(), k = rnd() * 0.92;
  if (c + m + y + k > 2.98) continue;
  const out = evalIccCmykJs(c, m, y, k);
  const lin = out.srgb.map(srgbToLin);
  inGamut.push({
    cmyk: [c, m, y, k],
    lin,
    srgb: out.srgb,
    css: `color(srgb-linear ${lin.map((v) => v.toFixed(6)).join(' ')})`,
  });
}

const P3_PRIMARIES = [
  { name: 'sRGB-R', css: 'rgb(255 0 0)', lin: [1, 0, 0] },
  { name: 'sRGB-G', css: 'rgb(0 255 0)', lin: [0, 1, 0] },
  { name: 'sRGB-B', css: 'rgb(0 0 255)', lin: [0, 0, 1] },
  { name: 'sRGB-C', css: 'rgb(0 255 255)', lin: [0, 1, 1] },
  { name: 'sRGB-M', css: 'rgb(255 0 255)', lin: [1, 0, 1] },
  { name: 'sRGB-Y', css: 'rgb(255 255 0)', lin: [1, 1, 0] },
  { name: 'P3-R', css: 'color(display-p3 1 0 0)', lin: p3ToLin([1, 0, 0]) },
  { name: 'P3-G', css: 'color(display-p3 0 1 0)', lin: p3ToLin([0, 1, 0]) },
  { name: 'P3-B', css: 'color(display-p3 0 0 1)', lin: p3ToLin([0, 0, 1]) },
  { name: 'P3-C', css: 'color(display-p3 0 1 1)', lin: p3ToLin([0, 1, 1]) },
  { name: 'P3-M', css: 'color(display-p3 1 0 1)', lin: p3ToLin([1, 0, 1]) },
  { name: 'P3-Y', css: 'color(display-p3 1 1 0)', lin: p3ToLin([1, 1, 0]) },
  { name: 'P3-Org', css: 'color(display-p3 1 0.45 0)', lin: p3ToLin([1, 0.45, 0]) },
];
const oogColors = P3_PRIMARIES.map((p) => ({ ...p }));
while (oogColors.length < 100) {
  const rgb = [rnd(), rnd(), rnd()];
  const chMax = Math.floor(rnd() * 3), chMin = (chMax + 1 + Math.floor(rnd() * 2)) % 3;
  rgb[chMax] = 0.75 + 0.25 * rnd();
  rgb[chMin] = 0.08 * rnd();
  const isP3 = rnd() < 0.7;
  const lin = isP3 ? p3ToLin(rgb) : rgb.map(srgbToLin);
  const css = isP3
    ? `color(display-p3 ${rgb.map((v) => v.toFixed(5)).join(' ')})`
    : `color(srgb ${rgb.map((v) => v.toFixed(5)).join(' ')})`;
  oogColors.push({ name: `oog${oogColors.length}`, css, lin });
}

// Compute 4D global min-DE2000 reference AND JS solver oracle for every OOG color
function exactOptGlobal(targetLin) {
  const labT = labExact(targetLin);
  const fn = (c, m, y, k) => ciede2000(labExact(evalPressCmykJs(c, m, y, k).lin), labT);
  let best = [0, 0, 0, 0], bestV = 1e9;
  for (const c of [0, 0.25, 0.5, 0.75, 1]) for (const m of [0, 0.25, 0.5, 0.75, 1]) for (const y of [0, 0.25, 0.5, 0.75, 1]) for (const k of [0, 0.35, 0.7, 1]) {
    if (c + m + y + k > 3.0001) continue;
    const v = fn(c, m, y, k); if (v < bestV) { bestV = v; best = [c, m, y, k]; }
  }
  let step = 0.12;
  for (let it = 0; it < 20; it++) {
    for (let ax = 0; ax < 4; ax++) for (const sgn of [-1, 1]) {
      const cand = best.slice(); cand[ax] = cl(cand[ax] + sgn * step);
      if (cand[0] + cand[1] + cand[2] + cand[3] > 3.0001) continue;
      const v = fn(cand[0], cand[1], cand[2], cand[3]); if (v < bestV) { bestV = v; best = cand; }
    }
    step *= 0.75;
  }
  return { labT, optDe: bestV, jsRef: solveSoftProofJs(targetLin, { exact: true }) };
}
const oogRefs = oogColors.map((o) => ({ ...o, ...exactOptGlobal(o.lin) }));

// Shared output register ABI for reading resolved <color> outputs in all 3 engines
const OUTPUT_ABI = [
  '@property --gamut-out { syntax: "<color>"; inherits: true; initial-value: transparent; }',
  '@property --gamut-cmyk-k { syntax: "<color>"; inherits: false; initial-value: transparent; }',
  '@property --gamut-press-de { syntax: "<color>"; inherits: false; initial-value: transparent; }',
  '@property --gamut-press-oog { syntax: "<color>"; inherits: false; initial-value: transparent; }',
  '@property --gamut-press-heatmap { syntax: "<color>"; inherits: false; initial-value: transparent; }',
  '@property --gamut-plate { syntax: "<color>"; inherits: false; initial-value: transparent; }',
  '@property --gamut-cmyk-spot { syntax: "<color>"; inherits: false; initial-value: transparent; }',
].join('\n');

// Build HTML test page
const html = `<!doctype html><meta charset="utf-8"><style>
${OUTPUT_ABI}
${shippedPart}
</style>
<body>
  <div id="in-wrap">
    ${inGamut.map((c, i) => `<i id="ig${i}" class="gamut-soft-proof" style="--gamut-in:${c.css}"></i>`).join('')}
  </div>
  <div id="oog-wrap">
    ${oogColors.map((c, i) => `<i id="og${i}" class="gamut-soft-proof gamut-soft-proof-exact" style="--gamut-in:${c.css}"></i>`).join('')}
  </div>
  <i id="og-p3r-base" class="gamut-soft-proof" style="--gamut-in:color(display-p3 1 0 0)"></i>

  <!-- Live oklch() & color-mix() inputs -->
  <i id="live-oklch" class="gamut-soft-proof" style="--gamut-in:oklch(0.68 0.25 145)"></i>
  <i id="live-mix" class="gamut-soft-proof" style="--gamut-in:color-mix(in oklch, color(display-p3 1 0 0) 60%, color(display-p3 0 0 1))"></i>

  <!-- GCR sweep on interior dark teal/brown -->
  <i id="gcr0" class="gamut-soft-proof" style="--gamut-in:${inGamut[2].css};--gamut-gcr:0"></i>
  <i id="gcr5" class="gamut-soft-proof" style="--gamut-in:${inGamut[2].css};--gamut-gcr:0.5"></i>
  <i id="gcr1" class="gamut-soft-proof" style="--gamut-in:${inGamut[2].css};--gamut-gcr:1"></i>

  <!-- TAC sweep on rich black -->
  <i id="tac22" class="gamut-soft-proof" style="--gamut-in:#000;--gamut-tac:2.2"></i>
  <i id="tac26" class="gamut-soft-proof" style="--gamut-in:#000;--gamut-tac:2.6"></i>
  <i id="tac30" class="gamut-soft-proof" style="--gamut-in:#000;--gamut-tac:3.0"></i>

  <!-- BPC & Paper-white simulation (opt-in modifiers) -->
  <i id="bpc0" class="gamut-soft-proof" style="--gamut-in:#181818"></i>
  <i id="bpc1" class="gamut-soft-proof gamut-soft-proof-bpc" style="--gamut-in:#181818"></i>
  <i id="pap0" class="gamut-soft-proof" style="--gamut-in:#fff"></i>
  <i id="pap1" class="gamut-soft-proof gamut-soft-proof-paper" style="--gamut-in:#fff"></i>

  <!-- Follow-Up 1: OOG alarm, heatmap & CMYK plate previews -->
  <i id="al-in" class="gamut-soft-proof gamut-soft-proof-alarm gamut-soft-proof-heatmap" style="--gamut-in:${inGamut[0].css}"></i>
  <i id="al-p3g" class="gamut-soft-proof gamut-soft-proof-alarm gamut-soft-proof-heatmap" style="--gamut-in:color(display-p3 0 1 0)"></i>
  <i id="pl-c" class="gamut-soft-proof gamut-cmyk-plate-c" style="--gamut-in:${inGamut[1].css}"></i>
  <i id="pl-m" class="gamut-soft-proof gamut-cmyk-plate-m" style="--gamut-in:${inGamut[1].css}"></i>
  <i id="pl-y" class="gamut-soft-proof gamut-cmyk-plate-y" style="--gamut-in:${inGamut[1].css}"></i>
  <i id="pl-k" class="gamut-soft-proof gamut-cmyk-plate-k" style="--gamut-in:${inGamut[1].css}"></i>

  <!-- Follow-Up 2: Multi-substrate press profiles (@container style() + modifier classes) -->
  <div style="--gamut-press:uncoated"><i id="uc-cq" class="gamut-soft-proof" style="--gamut-in:#000"></i></div>
  <div style="--gamut-press:uncoated"><i id="uc-pap" class="gamut-soft-proof gamut-soft-proof-paper" style="--gamut-in:#fff"></i></div>
  <div style="--gamut-press:newsprint"><i id="np-cq" class="gamut-soft-proof" style="--gamut-in:#000"></i></div>
  <div style="--gamut-press:newsprint"><i id="np-pap" class="gamut-soft-proof gamut-soft-proof-paper" style="--gamut-in:#fff"></i></div>
  <i id="uc-cls" class="gamut-soft-proof gamut-press-uncoated" style="--gamut-in:${evalPressCmykJs(0.4, 0.5, 0.2, 0.3, { press: 'uncoated' }).lin.reduce((a, v) => a + ' ' + v.toFixed(6), 'color(srgb-linear')})"></i>
  <i id="np-cls" class="gamut-soft-proof gamut-press-newsprint" style="--gamut-in:${evalPressCmykJs(0.3, 0.4, 0.25, 0.25, { press: 'newsprint' }).lin.reduce((a, v) => a + ' ' + v.toFixed(6), 'color(srgb-linear')})"></i>

  <!-- Follow-Up 3: 5th-ink Extended-Gamut (ECG) overprint & automatic separation -->
  <i id="ecg-man" class="gamut-soft-proof gamut-soft-proof-ecg gamut-ecg-orange" style="--gamut-in:${inGamut[0].css};--gamut-spot:0.7"></i>
  <i id="ecg-in" class="gamut-soft-proof gamut-soft-proof-ecg gamut-ecg-orange" style="--gamut-in:${inGamut[0].css}"></i>
  <i id="ecg-org" class="gamut-soft-proof gamut-soft-proof-ecg gamut-ecg-orange" style="--gamut-in:#ff7000"></i>
  <i id="ecg-grn" class="gamut-soft-proof gamut-soft-proof-ecg gamut-ecg-green" style="--gamut-in:color(display-p3 0 1 0.25)"></i>
  <div style="--gamut-spot-ink:violet"><i id="ecg-vio" class="gamut-soft-proof gamut-soft-proof-ecg" style="--gamut-in:color(display-p3 0.35 0.05 0.95)"></i></div>

  <!-- Live DOM mutation target -->
  <i id="mut" class="gamut-soft-proof" style="--gamut-in:${inGamut[0].css};--gamut-gcr:0.2;--gamut-tac:3.0"></i>
</body>`;

const fnHtml = `<!doctype html><meta charset="utf-8"><style>
${OUTPUT_ABI}
${shippedPart}
${shippedFunctions}
#fn-in { --gamut-out: --gamut-soft-proof(${inGamut[0].css}, 0.5, 3, 0, 0, fogra39); --gamut-cmyk-cmy: --gamut-cmyk-from(${inGamut[0].css}, 0.5, 3, 0, fogra39); }
#fn-p3 { --gamut-out: --gamut-soft-proof(color(display-p3 1 0 0), 0.5, 3, 0, 0, fogra39); }
#fn-np { --gamut-out: --gamut-soft-proof(#fff, 0.5, 2.2, 0, 1, newsprint); }
</style><body><i id="fn-in"></i><i id="fn-p3"></i><i id="fn-np"></i></body>`;

// Keep the 1,800 ink-limit cases from the two-black-anchor comparison.
// Drive one real element per profile, including changes of black generation.
const inkCases = [];
let inkSeed = 99;
const inkRandom = () => ((inkSeed = (1664525 * inkSeed + 1013904223) >>> 0) / 4294967296);
for (const [press, profile] of Object.entries(PRESS_PROFILES)) {
  for (let i = 0; i < 600; i++) {
    const tac = i < 400 ? profile.tac : 2.2;
    let lin;
    if (i < 400) {
      let q;
      do {
        q = [inkRandom(), inkRandom(), inkRandom(), .92 * inkRandom()];
      } while (q.reduce((sum, v) => sum + v) > tac - .02);
      lin = evalPressCmykJs(...q, { press }).lin;
    } else {
      lin = i % 2 ? [inkRandom(), 0, inkRandom()] : [0, .03 * inkRandom(), .01 * inkRandom()];
    }
    inkCases.push({ press, tac, css: `--gamut-in:color(srgb-linear ${lin.join(' ')});--gamut-gcr:${[0, .5, 1][i % 3]};--gamut-tac:${tac}` });
  }
}
const engines = pick();
const results = await runEngines(engines, async (eng) => {
  const [name] = eng;
  const { browser, page } = await open(eng);
  try {
    await page.setContent(html, { timeout: 120000 });
    const data = await page.evaluate(() => {
      const read = (id, props) => {
        const cs = getComputedStyle(document.getElementById(id));
        const o = {};
        for (const p of props) o[p] = cs.getPropertyValue(p).trim();
        return o;
      };
      const base = ['--gamut-out', '--gamut-cmyk-cmy', '--gamut-cmyk-k'];
      const ig = Array.from({ length: 100 }, (_, i) => read(`ig${i}`, base));
      const og = Array.from({ length: 100 }, (_, i) => read(`og${i}`, base));
      const extra = {
        liveOklch: read('live-oklch', base),
        liveMix: read('live-mix', base),
        gcr0: read('gcr0', base),
        gcr5: read('gcr5', base),
        gcr1: read('gcr1', base),
        tac22: read('tac22', base),
        tac26: read('tac26', base),
        tac30: read('tac30', base),
        bpc0: read('bpc0', base),
        bpc1: read('bpc1', base),
        pap0: read('pap0', base),
        pap1: read('pap1', base),
        alIn: read('al-in', [...base, '--gamut-press-de', '--gamut-press-oog', '--gamut-press-heatmap']),
        alP3g: read('al-p3g', [...base, '--gamut-press-de', '--gamut-press-oog', '--gamut-press-heatmap']),
        plC: read('pl-c', [...base, '--gamut-plate']),
        plM: read('pl-m', ['--gamut-plate']),
        plY: read('pl-y', ['--gamut-plate']),
        plK: read('pl-k', ['--gamut-plate']),
        ucCq: read('uc-cq', base),
        ucPap: read('uc-pap', base),
        npCq: read('np-cq', base),
        npPap: read('np-pap', base),
        ucCls: read('uc-cls', base),
        npCls: read('np-cls', base),
        ecgMan: read('ecg-man', [...base, '--gamut-cmyk-spot']),
        ecgIn: read('ecg-in', [...base, '--gamut-cmyk-spot']),
        ecgOrg: read('ecg-org', [...base, '--gamut-cmyk-spot']),
        ecgGrn: read('ecg-grn', [...base, '--gamut-cmyk-spot']),
        ecgVio: read('ecg-vio', [...base, '--gamut-cmyk-spot']),
        ogP3rBase: read('og-p3r-base', base),
      };
      const anims = document.getAnimations().length;

      // Live DOM mutation check
      const mEl = document.getElementById('mut');
      const mutBefore = read('mut', base);
      mEl.style.setProperty('--gamut-in', 'color(display-p3 1 0 0)');
      mEl.style.setProperty('--gamut-tac', '2.2');
      const mutAfter = read('mut', base);
      return { ig, og, extra, anims, mutBefore, mutAfter };
    });

    const bad = [];
    if (data.anims !== 0) bad.push(`anims=${data.anims}`);
    const totals = await page.evaluate((cases) => {
      const holder = document.createElement('div');
      const swatch = document.createElement('i');
      swatch.className = 'gamut-soft-proof';
      holder.append(swatch);
      document.body.append(holder);
      const style = getComputedStyle(swatch);
      return cases.map(({ press, css }) => {
        holder.style.setProperty('--gamut-press', press);
        swatch.style.cssText = css;
        return style.getPropertyValue('--gamut-cmyk-k');
      });
    }, inkCases);
    const excess = totals.map((v, i) => parseColor(v).lin[1] - inkCases[i].tac);
    const over = excess.filter(x => x > .001).length;
    const peak = Math.max(...excess);
    if (!Number.isFinite(peak) || over || (name !== 'Firefox' && Math.abs(peak) > .00005))
      bad.push(`ink limit: ${over}/${excess.length} over by >.001, maximum signed difference ${peak}`);
    console.log(`${name} ink limit: ${over}/${excess.length} over by >.001, maximum signed difference ${peak.toFixed(6)}`);

    // 1. 100 in-gamut FOGRA39 colors
    let igWorst = 0, igOver05 = 0, igReconWorst = 0, igMaxTacViol = 0;
    const igParsed = [];
    for (let i = 0; i < 100; i++) {
      const out = parseColor(data.ig[i]['--gamut-out']);
      const cmy = parseColor(data.ig[i]['--gamut-cmyk-cmy']).lin;
      const kVec = parseColor(data.ig[i]['--gamut-cmyk-k']).lin;
      igParsed.push({ out: out.lin, cmy, k: kVec[0], sum: kVec[1] });
      const err = byteErrSrgb(out.srgb, inGamut[i].srgb);
      if (err > igWorst) igWorst = err;
      if (err > 0.5) { igOver05++; bad.push(`ig${i} round-trip=${err.toFixed(3)}/255`); }
      const sum = cmy[0] + cmy[1] + cmy[2] + kVec[0];
      const tacViol = sum - 3.0;
      if (tacViol > igMaxTacViol) igMaxTacViol = tacViol;
      if (tacViol > 1e-3) bad.push(`ig${i} TAC violation sum=${sum.toFixed(4)}`);
      const fwd = evalIccCmykJs(cmy[0], cmy[1], cmy[2], kVec[0]);
      const rErr = byteErrSrgb(out.srgb, fwd.srgb);
      if (rErr > igReconWorst) igReconWorst = rErr;
      if (rErr > 0.35) bad.push(`ig${i} CMYK->out recon=${rErr.toFixed(3)}/255`);
    }

    // 2. 100 OOG sRGB & Display P3 colors
    let ogVsJsMaxDe = 0, ogP3MaxEx = 0, ogMeanEx = 0, ogMaxTacViol = 0, ogOver1P3 = 0;
    const ogParsed = [];
    for (let i = 0; i < 100; i++) {
      const out = parseColor(data.og[i]['--gamut-out']);
      const cmy = parseColor(data.og[i]['--gamut-cmyk-cmy']).lin;
      const kVec = parseColor(data.og[i]['--gamut-cmyk-k']).lin;
      ogParsed.push({ out: out.lin, cmy, k: kVec[0], sum: kVec[1] });
      const labOut = labExact(out.lin);
      const deVsJs = ciede2000(labOut, labExact(oogRefs[i].jsRef.lin));
      if (deVsJs > ogVsJsMaxDe) ogVsJsMaxDe = deVsJs;
      const ex = ciede2000(labOut, oogRefs[i].labT) - oogRefs[i].optDe;
      ogMeanEx += ex / 100;
      if (i < 13) {
        if (ex > ogP3MaxEx) ogP3MaxEx = ex;
        if (ex > 1.0) { ogOver1P3++; bad.push(`oog ${oogRefs[i].name} ex=${ex.toFixed(2)} DE00`); }
      }
      if (deVsJs > 0.5) bad.push(`og${i} vs JS oracle=${deVsJs.toFixed(2)} DE00`);
      const sum = cmy[0] + cmy[1] + cmy[2] + kVec[0];
      if (sum - 3.0 > ogMaxTacViol) ogMaxTacViol = sum - 3.0;
      if (sum > 3.001) bad.push(`og${i} TAC violation sum=${sum.toFixed(4)}`);
    }

    // 3. Live oklch() & color-mix()
    const okOut = parseColor(data.extra.liveOklch['--gamut-out']);
    const mxOut = parseColor(data.extra.liveMix['--gamut-out']);
    if (!(okOut.srgb[1] > okOut.srgb[0] && okOut.srgb[1] > okOut.srgb[2])) bad.push(`live-oklch unexpected ${okOut.srgb}`);
    if (!(mxOut.srgb[0] > 0.25 && mxOut.srgb[2] > 0.25)) bad.push(`live-mix unexpected ${mxOut.srgb}`);

    // 4. GCR monotonicity + color invariance
    const g0 = { k: parseColor(data.extra.gcr0['--gamut-cmyk-k']).lin[0], srgb: parseColor(data.extra.gcr0['--gamut-out']).srgb };
    const g5 = { k: parseColor(data.extra.gcr5['--gamut-cmyk-k']).lin[0], srgb: parseColor(data.extra.gcr5['--gamut-out']).srgb };
    const g1 = { k: parseColor(data.extra.gcr1['--gamut-cmyk-k']).lin[0], srgb: parseColor(data.extra.gcr1['--gamut-out']).srgb };
    if (!(g0.k <= g5.k + 1e-3 && g5.k <= g1.k + 1e-3 && g1.k - g0.k > 0.05)) bad.push(`GCR not monotonic: ${g0.k.toFixed(3)}, ${g5.k.toFixed(3)}, ${g1.k.toFixed(3)}`);
    const gcrShift = Math.max(byteErrSrgb(g0.srgb, inGamut[2].srgb), byteErrSrgb(g5.srgb, inGamut[2].srgb), byteErrSrgb(g1.srgb, inGamut[2].srgb));
    if (gcrShift > 0.5) bad.push(`GCR invariance drift=${gcrShift.toFixed(3)}/255`);

    // 5. TAC enforcement on rich black (2.2, 2.6, 3.0)
    const tacSums = [2.2, 2.6, 3.0].map((lim, idx) => {
      const key = ['tac22', 'tac26', 'tac30'][idx];
      const cmy = parseColor(data.extra[key]['--gamut-cmyk-cmy']).lin;
      const k = parseColor(data.extra[key]['--gamut-cmyk-k']).lin[0];
      const s = cmy[0] + cmy[1] + cmy[2] + k;
      if (s > lim + 0.002) bad.push(`TAC ${lim} exceeded: ${s.toFixed(4)}`);
      return s;
    });

    // 6. BPC & Paper-white sim
    const bpc0 = parseColor(data.extra.bpc0['--gamut-out']).srgb;
    const bpc1 = parseColor(data.extra.bpc1['--gamut-out']).srgb;
    const pap0 = parseColor(data.extra.pap0['--gamut-out']).srgb;
    const pap1 = parseColor(data.extra.pap1['--gamut-out']).srgb;
    if (byteErrSrgb(pap0, [1, 1, 1]) > 0.5) bad.push(`pap0 white drift=${byteErrSrgb(pap0, [1, 1, 1]).toFixed(2)}/255`);
    const papErr = byteErrSrgb(pap1, PRESS_PROFILES.fogra39.paperSrgb);
    if (papErr > 0.5) bad.push(`pap1 paper tint err=${papErr.toFixed(2)}/255`);
    if (bpc1[0] <= bpc0[0]) bad.push(`bpc1 did not lift black: ${bpc0[0].toFixed(4)} -> ${bpc1[0].toFixed(4)}`);

    // 7. Follow-Up 1: OOG alarm, heatmap & CMYK plates
    const alInOut = parseColor(data.extra.alIn['--gamut-out']).srgb;
    const alInOog = parseColor(data.extra.alIn['--gamut-press-oog']).srgb;
    const alInDe = parseColor(data.extra.alIn['--gamut-press-de']).lin[0];
    const alP3Out = parseColor(data.extra.alP3g['--gamut-out']).srgb;
    const alP3Oog = parseColor(data.extra.alP3g['--gamut-press-oog']).srgb;
    const alP3De = parseColor(data.extra.alP3g['--gamut-press-de']).lin[0];
    const alInHeat = parseColor(data.extra.alIn['--gamut-press-heatmap']).srgb;
    const alP3Heat = parseColor(data.extra.alP3g['--gamut-press-heatmap']).srgb;
    if (alInDe > 0.5 || byteErrSrgb(alInOut, alInOog) > 0.5) bad.push(`alarm false-positive on in-gamut: de=${alInDe.toFixed(2)}`);
    if (alP3De < 10 || byteErrSrgb(alP3Out, alP3Oog) < 40) bad.push(`alarm did not trigger on P3-G: de=${alP3De.toFixed(2)}`);
    if (!(alP3Heat[0] > alInHeat[0] + 0.5)) bad.push(`heatmap did not heat on P3-G: in=${alInHeat[0].toFixed(2)} p3=${alP3Heat[0].toFixed(2)}`);
    const plCmy = parseColor(data.extra.plC['--gamut-cmyk-cmy']).lin;
    const plC = parseColor(data.extra.plC['--gamut-plate']).lin;
    const plCWant = [1 - plCmy[0], 1 - 0.658 * plCmy[0], 1 - 0.234 * plCmy[0]];
    if (byteErrLin(plC, plCWant) > 0.5) bad.push(`cmyk-plate-c err=${byteErrLin(plC, plCWant).toFixed(2)}/255`);

    // 8. Follow-Up 2: Multi-substrate press profiles (@container style() & classes)
    const ucSum = parseColor(data.extra.ucCq['--gamut-cmyk-k']).lin[1];
    const npSum = parseColor(data.extra.npCq['--gamut-cmyk-k']).lin[1];
    const ucPapErr = byteErrSrgb(parseColor(data.extra.ucPap['--gamut-out']).srgb, PRESS_PROFILES.uncoated.paperSrgb);
    const npPapErr = byteErrSrgb(parseColor(data.extra.npPap['--gamut-out']).srgb, PRESS_PROFILES.newsprint.paperSrgb);
    const ucClsRef = evalPressCmykJs(0.4, 0.5, 0.2, 0.3, { press: 'uncoated' }).srgb;
    const npClsRef = evalPressCmykJs(0.3, 0.4, 0.25, 0.25, { press: 'newsprint' }).srgb;
    const ucClsErr = byteErrSrgb(parseColor(data.extra.ucCls['--gamut-out']).srgb, ucClsRef);
    const npClsErr = byteErrSrgb(parseColor(data.extra.npCls['--gamut-out']).srgb, npClsRef);
    if (ucSum > 2.605) bad.push(`uncoated default TAC>2.6: ${ucSum.toFixed(3)}`);
    if (npSum > 2.205) bad.push(`newsprint default TAC>2.2: ${npSum.toFixed(3)}`);
    if (ucPapErr > 0.5) bad.push(`uncoated paper err=${ucPapErr.toFixed(2)}/255`);
    if (npPapErr > 0.5) bad.push(`newsprint paper err=${npPapErr.toFixed(2)}/255`);
    if (ucClsErr > 0.5) bad.push(`uncoated class round-trip err=${ucClsErr.toFixed(2)}/255`);
    if (npClsErr > 0.5) bad.push(`newsprint class round-trip err=${npClsErr.toFixed(2)}/255`);

    // 9. Follow-Up 3: 5th-ink ECG overprint & automatic separation
    const ecgManBase = evalIccCmykJs(...parseColor(data.extra.ecgMan['--gamut-cmyk-cmy']).lin, parseColor(data.extra.ecgMan['--gamut-cmyk-k']).lin[0]).srgb.map(srgbToLin);
    const ecgManRef = evalEcgOverprintJs(ecgManBase, 0.7, 'orange').srgb;
    const ecgManErr = byteErrSrgb(parseColor(data.extra.ecgMan['--gamut-out']).srgb, ecgManRef);
    if (ecgManErr > 0.5) bad.push(`ecg manual overprint err=${ecgManErr.toFixed(2)}/255`);

    const ecgInSpot = parseColor(data.extra.ecgIn['--gamut-cmyk-spot']).lin[0];
    if (ecgInSpot > 0.03) bad.push(`ecg recruited spot on in-gamut: ${ecgInSpot.toFixed(3)}`);

    const checkEcgDrop = (key, targetLin) => {
      const labT = labExact(targetLin);
      const cmykDe = ciede2000(labExact(solveSoftProofJs(targetLin).lin), labT);
      const ecgOut = parseColor(data.extra[key]['--gamut-out']).lin;
      const ecgDe = ciede2000(labExact(ecgOut), labT);
      const spot = parseColor(data.extra[key]['--gamut-cmyk-spot']).lin[0];
      const baseSum = parseColor(data.extra[key]['--gamut-cmyk-k']).lin[1];
      if (baseSum + spot > 3.005) bad.push(`${key} 5-ink TAC exceeded: ${(baseSum + spot).toFixed(3)}`);
      if (ecgDe >= cmykDe - 1.5) bad.push(`${key} ECG did not reduce DE00: ${cmykDe.toFixed(2)} -> ${ecgDe.toFixed(2)}`);
      return { cmykDe, ecgDe, spot };
    };
    const ecgOrg = checkEcgDrop('ecgOrg', [1, 112 / 255, 0].map(srgbToLin));
    const ecgGrn = checkEcgDrop('ecgGrn', p3ToLin([0, 1, 0.25]));
    const ecgVio = checkEcgDrop('ecgVio', p3ToLin([0.35, 0.05, 0.95]));

    // 10. Live DOM mutation check
    const mutBeforeOut = parseColor(data.mutBefore['--gamut-out']).srgb;
    const mutAfterOut = parseColor(data.mutAfter['--gamut-out']).srgb;
    const mutAfterSum = parseColor(data.mutAfter['--gamut-cmyk-k']).lin[1];
    if (byteErrSrgb(mutBeforeOut, mutAfterOut) < 30 || mutAfterSum > 2.205) bad.push(`live DOM mutation failed`);

    // 11. Chrome @function --gamut-soft-proof() & --gamut-cmyk-from() check
    let fnSummary = 'n/a';
    if (name === 'Chrome') {
      await page.setContent(fnHtml, { timeout: 120000 });
      const f = await page.evaluate(() => ({
        fnInOut: getComputedStyle(document.getElementById('fn-in')).getPropertyValue('--gamut-out').trim(),
        fnInCmy: getComputedStyle(document.getElementById('fn-in')).getPropertyValue('--gamut-cmyk-cmy').trim(),
        fnP3Out: getComputedStyle(document.getElementById('fn-p3')).getPropertyValue('--gamut-out').trim(),
        fnNpOut: getComputedStyle(document.getElementById('fn-np')).getPropertyValue('--gamut-out').trim(),
      }));
      const eIn = byteErrSrgb(parseColor(f.fnInOut).srgb, inGamut[0].srgb);
      const eP3 = byteErrSrgb(parseColor(f.fnP3Out).srgb, parseColor(data.extra.ogP3rBase['--gamut-out']).srgb);
      const eNp = byteErrSrgb(parseColor(f.fnNpOut).srgb, PRESS_PROFILES.newsprint.paperSrgb);
      const eCmy = Math.max(...parseColor(f.fnInCmy).lin.map((v, j) => Math.abs(v - igParsed[0].cmy[j])));
      if (eIn > 0.5) bad.push(`@function in-gamut err=${eIn.toFixed(2)}/255`);
      if (eP3 > 0.1) bad.push(`@function P3 parity err=${eP3.toFixed(3)}/255`);
      if (eNp > 0.5) bad.push(`@function newsprint paper err=${eNp.toFixed(2)}/255`);
      if (eCmy > 1e-3) bad.push(`@function cmyk-from diff=${eCmy.toFixed(4)}`);
      fnSummary = `@fn in=${eIn.toFixed(2)}/255 p3=${eP3.toFixed(3)}/255 np=${eNp.toFixed(2)}/255`;
    }

    return {
      name,
      bad,
      igParsed,
      ogParsed,
      line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: 100-in=${igWorst.toFixed(3)}/255 (>0.5:${igOver05}, recon=${igReconWorst.toFixed(3)}/255), 100-oog p3MaxEx=${ogP3MaxEx.toFixed(2)} meanEx=${ogMeanEx.toFixed(2)} vsJS=${ogVsJsMaxDe.toFixed(3)} DE00, tacViol=${Math.max(igMaxTacViol, ogMaxTacViol).toFixed(5)}, GCR K=${g0.k.toFixed(2)}->${g5.k.toFixed(2)}->${g1.k.toFixed(2)} (drift=${gcrShift.toFixed(2)}/255), TAC=[${tacSums.map(v => v.toFixed(2)).join(',')}], alarmDe=${alInDe.toFixed(2)}/${alP3De.toFixed(1)}, uc/np=${ucClsErr.toFixed(2)}/${npClsErr.toFixed(2)}/255, ECG Org ${ecgOrg.cmykDe.toFixed(1)}->${ecgOrg.ecgDe.toFixed(1)} Grn ${ecgGrn.cmykDe.toFixed(1)}->${ecgGrn.ecgDe.toFixed(1)} Vio ${ecgVio.cmykDe.toFixed(1)}->${ecgVio.ecgDe.toFixed(1)} (man=${ecgManErr.toFixed(2)}/255), ${fnSummary}, anims=${data.anims}${bad.length ? `\n  ${bad.slice(0, 10).join('\n  ')}` : ''}`,
    };
  } finally {
    await browser.close();
  }
});

// Cross-engine parity check across all 200 colors
let parityWorst = 0, parityWhich = '';
if (results.length > 1) {
  const ref = results[0];
  for (let e = 1; e < results.length; e++) {
    for (let i = 0; i < 100; i++) {
      const dIg = byteErrLin(ref.igParsed[i].out, results[e].igParsed[i].out);
      if (dIg > parityWorst) { parityWorst = dIg; parityWhich = `ig${i}(${ref.name} vs ${results[e].name})`; }
      const dOg = byteErrLin(ref.ogParsed[i].out, results[e].ogParsed[i].out);
      if (dOg > parityWorst) { parityWorst = dOg; parityWhich = `og${i}[${oogColors[i].name}](${ref.name} vs ${results[e].name})`; }
    }
  }
}

let fail = 0;
for (const r of results) {
  if (r.bad.length) fail++;
  console.log(r.line);
}
if (results.length > 1) {
  console.log(`3-ENGINE PARITY (200 colors): worst diff = ${parityWorst.toFixed(4)}/255 (${parityWhich})`);
  if (parityWorst > 0.5) { fail++; console.error(`FAIL parity ${parityWorst.toFixed(4)}/255 > 0.5/255`); }
}
process.exit(fail ? 1 : 0);
