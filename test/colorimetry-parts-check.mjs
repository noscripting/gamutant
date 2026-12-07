// Three-engine verification for the 0.0.3 colorimetric CSS parts:
//   .gamut-icc-cmyk   ISO Coated v2 (FOGRA39) 16-primary Demichel/Yule-Nielsen CMYK
//   .gamut-relight    Mallett & Yuksel (2019) spectral surface relighting under 6 CIE illuminants + camera mode
//   .gamut-kelvin     CIE 1931 2-deg Planckian locus (1,000-25,000 K) + Ohno (2014) perpendicular Duv tint
// Verifies embedded relight matrices against reference spectra, kelvin locus against exact CIE 1931
// Planck integration, CSS outputs against JS oracles in Chrome, WebKit, and Firefox, live DOM mutations, and 0 anims.
// Usage: node test/colorimetry-parts-check.mjs   (SHEET=, ENGINES=)
import { readFileSync } from 'node:fs';
import { open, pick, runEngines } from './engines.mjs';
import { evalIccCmykJs } from '../build/modules/icc-cmyk.mjs';
import { RELIGHT_ILLUMINANTS, RELIGHT_MATRICES, evalRelightJs } from '../build/modules/relight.mjs';
import { evalKelvinJs } from '../build/modules/kelvin.mjs';
import { A, ILL, M, key } from './vendor/v06-spectra.mjs';

const css = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8');

// 1. Verify embedded RELIGHT_MATRICES match reference spectra * XYZ_D65_to_sRGB_lin to 1e-6.
const mmul = (X, Y) => X.map((r) => Y[0].map((_, j) => r.reduce((s, v, k) => s + v * Y[k][j], 0)));
const XYZ_TO_SRGB_LIN = [
  [3.2409699419045226, -1.537383177570094, -0.4986107602930034],
  [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559],
  [0.05563007969699366, -0.20397695888897652, 1.0569715142428786],
];
let worstMat = 0;
for (const name of ILL) {
  const id = key(name).replace('-', '');
  const wantEye = mmul(mmul(A[name], M[name]), XYZ_TO_SRGB_LIN);
  const wantCam = mmul(M[name], XYZ_TO_SRGB_LIN);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      worstMat = Math.max(
        worstMat,
        Math.abs(RELIGHT_MATRICES[id].eye[i][j] - wantEye[i][j]),
        Math.abs(RELIGHT_MATRICES[id].camera[i][j] - wantCam[i][j]),
      );
    }
  }
}
if (worstMat > 1e-6) {
  console.log(`FAIL relight embedded matrices drift ${worstMat.toExponential(2)} from spectra.mjs`);
  process.exit(1);
}

// 2. Verify evalKelvinJs Planckian curve against exact CIE 1931 2-deg Planck integration (1,000-25,000 K).
const CMF = readFileSync(new URL('./vendor/data/d01-cie1931-2deg.csv', import.meta.url), 'utf8')
  .trim().split('\n').map((l) => l.split(',').map(Number));
const C2 = 1.438776877e-2;
const exactPlanckUv = (T) => {
  let X = 0, Y = 0, Z = 0;
  for (const [nm, xb, yb, zb] of CMF) {
    const lam = nm * 1e-9;
    const e = (1 / lam ** 5) / Math.expm1(C2 / (lam * T));
    X += e * xb; Y += e * yb; Z += e * zb;
  }
  const den = X + 15 * Y + 3 * Z;
  return [(4 * X) / den, (6 * Y) / den];
};
let worstPlanckUv = 0;
for (const T of [1000, 1500, 2000, 2700, 3200, 4000, 5000, 6500, 8000, 10000, 15000, 25000]) {
  const [eu, ev] = exactPlanckUv(T);
  const got = evalKelvinJs(T, 0);
  worstPlanckUv = Math.max(worstPlanckUv, Math.abs(got.u - eu), Math.abs(got.v - ev));
}
if (worstPlanckUv > 2.5e-4) {
  console.log(`FAIL kelvin Planckian fit max UCS error ${worstPlanckUv.toExponential(2)} > 2.5e-4`);
  process.exit(1);
}

const CMYK_CASES = [
  [0, 0, 0, 0, 1],
  [1, 0, 0, 0, 1],
  [0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1],
  [0, 0, 0, 1, 1],
  [1, 1, 0, 0, 1],
  [1, 0, 1, 0, 1],
  [0, 1, 1, 0, 1],
  [1, 1, 1, 1, 1],
  [0.2, 0.65, 0.85, 0.1, 1],
  [0.75, 0.15, 0.4, 0.25, 0.6],
  [0.5, 0.5, 0.5, 0.2, 1],
];

const RELIGHT_INPUTS = [
  [0.8, 0.2, 0.1],
  [0.1, 0.6, 0.2],
  [0.15, 0.25, 0.85],
  [0.7, 0.65, 0.5],
  [1, 1, 1],
];

const KELVIN_CASES = [
  [1000, 0],
  [1800, 0],
  [2700, 0],
  [3200, 0.005],
  [4000, -0.008],
  [5000, 0],
  [6500, 0],
  [6500, 0.02],
  [6500, -0.02],
  [10000, 0],
  [18000, 0.01],
  [25000, -0.015],
];

const parseColor = (s) => {
  const m = s.match(/^color\(([a-z0-9-]+)\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)(?:\s*\/\s*([-\d.e+]+))?\)$/i);
  if (!m) return null;
  return { space: m[1].toLowerCase(), ch: [+m[2], +m[3], +m[4]], alpha: m[5] !== undefined ? +m[5] : 1 };
};

const results = await runEngines(pick(), async (engine) => {
  const name = engine[0];
  const handle = await open(engine);
  const { page } = handle;
  const bad = [];
  try {
    const html = [
      ...CMYK_CASES.map(([c, m, y, k, a], i) =>
        `<i id="cm${i}" class="gamut-icc-cmyk" style="--gamut-cmyk-c:${c};--gamut-cmyk-m:${m};--gamut-cmyk-y:${y};--gamut-cmyk-k:${k};--gamut-cmyk-alpha:${a};background:var(--gamut-out)"></i>`,
      ),
      ...RELIGHT_ILLUMINANTS.flatMap((ill) =>
        RELIGHT_INPUTS.flatMap(([r, g, b], i) => [
          `<i id="rl-e-${ill}-${i}" class="gamut-relight gamut-relight-${ill}" style="--gamut-in:color(srgb-linear ${r} ${g} ${b});background:var(--gamut-out)"></i>`,
          `<i id="rl-c-${ill}-${i}" class="gamut-relight gamut-relight-${ill} gamut-relight-camera" style="--gamut-in:color(srgb-linear ${r} ${g} ${b});background:var(--gamut-out)"></i>`,
        ]),
      ),
      ...RELIGHT_ILLUMINANTS.map((ill) =>
        `<div style="--gamut-illuminant:${ill}"><i id="rl-ce-${ill}" class="gamut-relight" style="--gamut-in:color(srgb-linear .8 .2 .1);background:var(--gamut-out)"></i><i id="rl-cc-${ill}" class="gamut-relight gamut-relight-camera" style="--gamut-in:color(srgb-linear .2 .85 .15);background:var(--gamut-out)"></i></div>`,
      ),
      ...KELVIN_CASES.map(([T, duv], i) =>
        `<i id="kv${i}" class="gamut-kelvin" style="--gamut-temp:${T};--gamut-duv:${duv};background:var(--gamut-out)"></i>`,
      ),
      `<i id="kv-mut" class="gamut-kelvin" style="--gamut-temp:2700;--gamut-duv:0;background:var(--gamut-out)"></i>`,
    ].join('');

    await page.setContent(`<!doctype html><style>${css}</style>${html}`);
    const data = await page.evaluate(({ nCm, ills, nRl, nKv }) => {
      const bg = (id) => getComputedStyle(document.getElementById(id)).backgroundColor;
      const cmyk = Array.from({ length: nCm }, (_, i) => bg(`cm${i}`));
      const relight = [];
      for (const ill of ills) {
        for (let i = 0; i < nRl; i++) {
          relight.push({ ill, i, cam: false, val: bg(`rl-e-${ill}-${i}`) });
          relight.push({ ill, i, cam: true, val: bg(`rl-c-${ill}-${i}`) });
        }
      }
      const relightCont = ills.flatMap((ill) => [
        { ill, cam: false, rgb: [0.8, 0.2, 0.1], val: bg(`rl-ce-${ill}`) },
        { ill, cam: true, rgb: [0.2, 0.85, 0.15], val: bg(`rl-cc-${ill}`) },
      ]);
      const kelvin = Array.from({ length: nKv }, (_, i) => bg(`kv${i}`));
      const mutEl = document.getElementById('kv-mut');
      const beforeMut = bg('kv-mut');
      mutEl.style.setProperty('--gamut-temp', '12000');
      mutEl.style.setProperty('--gamut-duv', '-0.015');
      const afterMut = bg('kv-mut');
      return { cmyk, relight, relightCont, kelvin, beforeMut, afterMut, anims: document.getAnimations({ subtree: true }).length };
    }, { nCm: CMYK_CASES.length, ills: RELIGHT_ILLUMINANTS, nRl: RELIGHT_INPUTS.length, nKv: KELVIN_CASES.length });

    if (data.anims !== 0) bad.push(`anims=${data.anims}`);

    let worstCm = 0;
    CMYK_CASES.forEach(([c, m, y, k, a], i) => {
      const p = parseColor(data.cmyk[i]);
      const want = evalIccCmykJs(c, m, y, k, a);
      if (!p || p.space !== 'srgb-linear') { bad.push(`icc-cmyk[${i}] unexpected ${data.cmyk[i]}`); return; }
      const err = Math.max(
        Math.abs(p.ch[0] - want.lin[0]),
        Math.abs(p.ch[1] - want.lin[1]),
        Math.abs(p.ch[2] - want.lin[2]),
        Math.abs(p.alpha - want.alpha),
      );
      worstCm = Math.max(worstCm, err);
      if (err > 1e-3) bad.push(`icc-cmyk[${i}] err=${err.toExponential(2)} got=${data.cmyk[i]}`);
    });

    let worstRl = 0;
    for (const r of data.relight) {
      const p = parseColor(r.val);
      const want = evalRelightJs(RELIGHT_INPUTS[r.i], r.ill, r.cam);
      if (!p || !p.space.startsWith('xyz')) { bad.push(`relight ${r.ill} ${r.cam ? 'cam' : 'eye'}[${r.i}] unexpected ${r.val}`); continue; }
      const err = Math.max(Math.abs(p.ch[0] - want[0]), Math.abs(p.ch[1] - want[1]), Math.abs(p.ch[2] - want[2]));
      worstRl = Math.max(worstRl, err);
      if (err > 5e-4) bad.push(`relight ${r.ill} ${r.cam ? 'cam' : 'eye'}[${r.i}] err=${err.toExponential(2)}`);
    }
    for (const rc of data.relightCont) {
      const pCont = parseColor(rc.val);
      const wantCont = evalRelightJs(rc.rgb, rc.ill, rc.cam);
      const errCont = pCont ? Math.max(...wantCont.map((w, j) => Math.abs(pCont.ch[j] - w))) : Infinity;
      worstRl = Math.max(worstRl, errCont);
      if (!pCont || errCont > 5e-4) {
        bad.push(`relight @container ${rc.ill} ${rc.cam ? 'cam' : 'eye'} err=${errCont.toExponential(2)} got=${rc.val}`);
      }
    }

    let worstKv = 0;
    KELVIN_CASES.forEach(([T, duv], i) => {
      const p = parseColor(data.kelvin[i]);
      const want = evalKelvinJs(T, duv).xyz;
      if (!p || !p.space.startsWith('xyz')) { bad.push(`kelvin[${i}] unexpected ${data.kelvin[i]}`); return; }
      const err = Math.max(Math.abs(p.ch[0] - want[0]), Math.abs(p.ch[1] - want[1]), Math.abs(p.ch[2] - want[2]));
      worstKv = Math.max(worstKv, err);
      if (err > 1e-3) bad.push(`kelvin[${i}] (${T}K, ${duv}) err=${err.toExponential(2)} got=${data.kelvin[i]}`);
    });
    const pMut = parseColor(data.afterMut), wantMut = evalKelvinJs(12000, -0.015).xyz;
    if (!pMut || data.afterMut === data.beforeMut || Math.max(...wantMut.map((w, j) => Math.abs(pMut.ch[j] - w))) > 1e-3) {
      bad.push(`kelvin live mutation failed: ${data.beforeMut} -> ${data.afterMut}`);
    }

    return {
      name,
      bad,
      summary: `icc-cmyk(12) ${worstCm.toExponential(1)}, relight(60+cont) ${worstRl.toExponential(1)} (mat ${worstMat.toExponential(1)}), kelvin(12+mut) ${worstKv.toExponential(1)} (Planck UCS ${worstPlanckUv.toExponential(2)}), anims=${data.anims}`,
    };
  } finally {
    await handle.close();
  }
});

let fail = 0;
for (const r of results) {
  if (r.bad.length) fail++;
  console.log(`${r.bad.length ? 'FAIL' : 'PASS'} ${r.name}: ${r.summary}${r.bad.length ? '\n  ' + r.bad.join('\n  ') : ''}`);
}
process.exit(fail ? 1 : 0);
