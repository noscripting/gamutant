// 3-engine verification for .gamut-hdr-tone & --gamut-hdr-tone() (src/modules/hdr-tone.mjs):
//   - 200+ SDR + HDR colors (0.01 to 10,000 nits, incl. extreme out-of-gamut Rec.2020/XYZ primaries & .gamut-rec2100-pq chain)
//   - All 6 methods: agx, bt2390, pbr-neutral, aces, ictcp (Dolby Vision constant-hue), inv-pbr (closed-form SDR->HDR inverse)
//   - All 3 target gamuts: srgb, display-p3, rec2020 (modifier classes + @container style() queries)
//   - Live headrooms: 1.0 (SDR), 2.0 (406 nits), 4.0 (812 nits) + alpha preservation (incl. alpha 0)
//   - Follow-Up #1: Exact inv-pbr(pbr-neutral(hdr, 1), 4) round-trip + safe SDR brand-color lift into HDR
//   - Follow-Up #2: Measured ICtCp hue drift (deg) on live browser output across 1..10,000 nits
//   - Follow-Up #3: Live @media (dynamic-range: high) adaptive headroom (1 -> 4) + Chrome @function --gamut-hdr-tone() parity
// Bar: <= 0.15/255 max error vs JS reference oracles, 0 NaNs, 0 animations, 0 fonts in Chrome, WebKit, Firefox.
// Usage: node test/hdr-tone-check.mjs [--engines=chrome,webkit,firefox]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, pick, runEngines } from './engines.mjs';
import {
  HDR_TONE_METHODS,
  HDR_TONE_TARGETS,
  evalHdrToneJs,
  pbrNeutralJs,
  pqOetfJs,
} from '../src/modules/hdr-tone.mjs';

const spacesCss = readFileSync(process.env.SHEET ?? new URL('../dist/spaces.css', import.meta.url), 'utf8');
const fnCss = readFileSync(new URL('../dist/fn.css', import.meta.url), 'utf8');

const oetf = (v) => {
  const c = Math.max(0, Math.min(1, v));
  return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055);
};
const gap255 = (got, want, H = 1) => Math.max(
  Math.abs(oetf(got[0] / H) - oetf(want[0] / H)),
  Math.abs(oetf(got[1] / H) - oetf(want[1] / H)),
  Math.abs(oetf(got[2] / H) - oetf(want[2] / H)),
);

const parseColor = (s) => {
  const m = s.match(/^color\([a-z0-9-]+\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)(?:\s*\/\s*([^\s)]+))?\)/i);
  if (!m) return null;
  const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]), a = m[4] === undefined ? 1 : Number(m[4]);
  return [r, g, b, a];
};

// Deterministic 200-color SDR + HDR corpus (0.01 to 10,000 nits = 4.926e-5 to 49.261 media-white units)
let seed = 20261207;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const f4 = (x) => +x.toFixed(5);

const CORPUS = [];
// 1. Anchor luminances across 6 orders of magnitude (0.01 to 10,000 nits) x 6 chromaticities (66 colors)
const NITS_LEVELS = [0, 0.01, 0.2, 1, 10, 36.5, 100, 203, 406, 812, 2030, 5000, 10000];
const CHROMAS = [
  [1, 1, 1],
  [1.4, 0.5, 0.08],
  [0.12, 1.3, 0.45],
  [0.08, 0.25, 1.8],
  [1.5, 1.1, 0.05],
  [0.85, 0.08, 1.2],
];
for (const nits of NITS_LEVELS) {
  const s = nits / 203;
  for (const ch of CHROMAS) {
    CORPUS.push({
      label: `lin-${nits}nit`,
      css: `color(srgb-linear ${f4(s * ch[0])} ${f4(s * ch[1])} ${f4(s * ch[2])})`,
    });
  }
}
// 2. Extreme out-of-gamut primaries & wide-gamut inputs (Rec.2020, Display P3, unbounded XYZ D65, negative sRGB-linear) (24 colors)
const EXTREME = [
  'color(rec2020 1 0 0)',
  'color(rec2020 0 1 0)',
  'color(rec2020 0 0 1)',
  'color(rec2020 1 1 0)',
  'color(rec2020 0 1 1)',
  'color(rec2020 1 0 1)',
  'color(display-p3 1 0 0)',
  'color(display-p3 0 1 0)',
  'color(display-p3 0 0 1)',
  'color(display-p3 1 0.8 0.05)',
  'color(xyz-d65 40 20 0.5)',
  'color(xyz-d65 2 35 1)',
  'color(xyz-d65 8 4 45)',
  'color(xyz-d65 46.8 49.26 53.6)', // ~10,000 nit D65 white
  'color(xyz-d65 0.00005 0.00005 0.00005)', // ~0.01 nit
  'color(srgb-linear -0.5 2.5 -0.2)',
  'color(srgb-linear 12 -0.8 0.3)',
  'color(srgb-linear 0.2 -0.3 8.5)',
  'color(srgb-linear 4 0.5 0.1 / 0.5)',
  'color(srgb-linear 2 1.2 0.3 / 0)',
  'color(srgb-linear 0.85 0.35 0.12 / 0.75)',
  '#ff3300',
  '#2563eb',
  '#ffffff',
];
for (const css of EXTREME) CORPUS.push({ label: css, css });

// 3. Random log-uniform SDR + HDR colors spanning 0.01..10,000 nits to reach 200+ total (114 colors)
while (CORPUS.length < 204) {
  const nits = 0.01 * (1e6 ** rnd());
  const s = nits / 203;
  const r = f4(s * (0.02 + 1.5 * rnd()));
  const g = f4(s * (0.02 + 1.5 * rnd()));
  const b = f4(s * (0.02 + 1.5 * rnd()));
  CORPUS.push({ label: `rnd-${CORPUS.length}`, css: `color(srgb-linear ${r} ${g} ${b})` });
}

// ICtCp hue helper (BT.2100) for Follow-Up #2 verification
const SRGB_TO_XYZ = [
  [0.41239079926595934, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151027, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559182, 0.11919477979462598, 0.9505321522496607],
];
const IC_XYZ_TO_LMS = [
  [0.3592833, 0.6976051, -0.03589159],
  [-0.1920808, 1.100477, 0.07537487],
  [0.007079784, 0.07483967, 0.8433265],
];
const IC_LMS_TO_IPT = [
  [0.5, 0.5, 0],
  [1.61377, -3.323486, 1.709717],
  [4.378174, -4.245605, -0.1325684],
];
const mv = (M, v) => M.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const toIctcp = (srgbLin) => {
  const lms = mv(IC_XYZ_TO_LMS, mv(SRGB_TO_XYZ, srgbLin)).map((v) => pqOetfJs(203 * Math.max(0, v)));
  return mv(IC_LMS_TO_IPT, lms);
};

// Build test matrix:
// A) 204 colors across all 5 forward methods (agx, bt2390, pbr-neutral, aces, ictcp) with mixed headrooms (1, 2, 4) & targets (srgb, display-p3, rec2020)
// B) 48 SDR + forward-PBR colors for inv-pbr (Follow-Up #1: exact round-trip + brand expansion)
// C) Container style() query checks (--gamut-method & --gamut-target) + live .gamut-rec2100-pq -> .gamut-hdr-tone chain
const FWD_METHODS = ['agx', 'bt2390', 'pbr-neutral', 'aces', 'ictcp'];
const HEADROOMS = [1, 2, 4];
const TARGET_CLS = { srgb: 'gamut-hdr-target-srgb', 'display-p3': 'gamut-hdr-target-p3', rec2020: 'gamut-hdr-target-rec2020' };

const fwdCases = [];
for (const method of FWD_METHODS) {
  CORPUS.forEach((c, idx) => {
    const headroom = HEADROOMS[idx % HEADROOMS.length];
    const target = HDR_TONE_TARGETS[Math.floor(idx / 3) % HDR_TONE_TARGETS.length];
    fwdCases.push({ css: c.css, label: c.label, method, headroom, target });
  });
}

// Follow-Up #1: 36 round-trip HDR colors (0.005..3.9 in sRGB) -> pbrNeutralJs(c, 1) -> CSS inv-pbr at H=4
const invRtCases = [];
for (const lum of [0.005, 0.02, 0.06, 0.18, 0.5, 0.85, 1.5, 2.8, 3.8]) {
  for (const ch of [[1, 1, 1], [1, 0.45, 0.08], [0.1, 1, 0.35], [0.15, 0.25, 1]]) {
    const orig = ch.map((v) => f4(v * lum));
    const sdr = pbrNeutralJs(orig, 1);
    invRtCases.push({
      orig,
      css: `color(srgb-linear ${sdr[0].toPrecision(8)} ${sdr[1].toPrecision(8)} ${sdr[2].toPrecision(8)})`,
      headroom: 4,
      target: 'srgb',
    });
  }
}
const BRAND_COLORS = ['#ff3300', '#2563eb', '#eab308', '#16a34a', '#ec4899', '#ffffff', '#808080', '#1e293b'];

// Follow-Up #2: ICtCp hue-constancy cases (saturated HDR inputs at H=1, 2, 4 in srgb)
const ictcpHueCases = [];
for (const H of [1, 2, 4]) {
  for (const lum of [0.5, 1.5, 4, 12, 30]) {
    for (const ch of [[1, 0.35, 0.08], [0.15, 1, 0.3], [0.15, 0.3, 1], [1, 0.85, 0.1]]) {
      ictcpHueCases.push({
        css: `color(srgb-linear ${f4(lum * ch[0])} ${f4(lum * ch[1])} ${f4(lum * ch[2])})`,
        headroom: H,
      });
    }
  }
}

const CONTAINER_CASES = [
  { css: 'color(srgb-linear 4 0.5 0.1)', method: 'pbr-neutral', target: 'display-p3', headroom: 2 },
  { css: 'color(xyz-d65 12 8 2)', method: 'bt2390', target: 'rec2020', headroom: 4 },
  { css: 'color(srgb-linear 8 2 0.4)', method: 'aces', target: 'srgb', headroom: 1 },
  { css: 'color(srgb-linear 6 1.5 0.2)', method: 'ictcp', target: 'display-p3', headroom: 2 },
  { css: 'color(srgb-linear 0.92 0.5 0.2)', method: 'inv-pbr', target: 'srgb', headroom: 4 },
  { css: 'color(srgb-linear 3 1.5 0.5)', method: 'agx', target: 'a98-rgb', expectTarget: 'srgb', headroom: 2 },
  { css: 'color(srgb-linear 3 1.5 0.5)', method: 'agx', target: 'prophoto-rgb', expectTarget: 'srgb', headroom: 2 },
];

const rows = await runEngines(pick(), async (eng) => {
  const [name] = eng;
  const session = await open(eng);
  try {
    const page = session.page;
    // Build compact HTML harness that reuses 64 DOM elements in batches for fast execution across 1,020+ cases
    const html = `<!doctype html><style>${spacesCss}\n${fnCss}</style><body>
      <div id="batch"></div>
      <div id="cwrap">
        ${CONTAINER_CASES.map((c, i) => `<div style="--gamut-method:${c.method};--gamut-target:${c.target}"><i id="cq${i}" class="gamut-hdr-tone" style="--gamut-in:${c.css};--gamut-headroom:${c.headroom};color:var(--gamut-out)"></i></div>`).join('')}
      </div>
      <div id="pqchain" class="gamut-rec2100-pq" style="--gamut-rec2100-r:0.75;--gamut-rec2100-g:0.55;--gamut-rec2100-b:0.35;--gamut-in:var(--gamut-out)">
        <i id="pqout" class="gamut-hdr-tone gamut-hdr-bt2390 gamut-hdr-target-rec2020" style="--gamut-headroom:2;color:var(--gamut-out)"></i>
      </div>
      <i id="autoEl" class="gamut-hdr-tone gamut-hdr-pbr-neutral" style="--gamut-in:color(srgb-linear 3 1.5 0.5);color:var(--gamut-out)"></i>
      <i id="pinEl" class="gamut-hdr-tone gamut-hdr-pbr-neutral" style="--gamut-in:color(srgb-linear 3 1.5 0.5);--gamut-headroom:2;color:var(--gamut-out)"></i>
      <i id="autoFn" style="color:--gamut-hdr-tone(color(srgb-linear 3 1.5 0.5), pbr-neutral)"></i>
      <i id="pinFn" style="color:--gamut-hdr-tone(color(srgb-linear 3 1.5 0.5), pbr-neutral, 2)"></i>
      <i id="probe"></i>
    </body>`;
    await page.setContent(html, { waitUntil: 'load' });

    const data = await page.evaluate(({ corpus, fwdCases, invRtCases, brandColors, ictcpHueCases, targetCls }) => {
      const probe = document.getElementById('probe');
      const batch = document.getElementById('batch');
      const toLin = (c) => {
        probe.style.color = `color(from ${c} srgb-linear r g b / alpha)`;
        return getComputedStyle(probe).color;
      };
      // Read engine's own srgb-linear coordinates for each unique corpus color
      const uniq = [...new Set([...corpus.map((c) => c.css), ...brandColors])];
      const ownLin = Object.fromEntries(uniq.map((c) => [c, toLin(c)]));

      // Helper to evaluate a list of tone-map specs via 64 pooled elements
      const N = 64;
      const pool = Array.from({ length: N }, () => {
        const el = document.createElement('i');
        batch.appendChild(el);
        return el;
      });
      const evalList = (items) => {
        const out = [];
        for (let i = 0; i < items.length; i += N) {
          const slice = items.slice(i, i + N);
          for (let j = 0; j < slice.length; j++) {
            const it = slice[j], el = pool[j];
            el.className = `gamut-hdr-tone gamut-hdr-${it.method} ${targetCls[it.target]}`;
            el.style.cssText = `--gamut-in:${it.css};--gamut-headroom:${it.headroom};color:var(--gamut-out)`;
          }
          for (let j = 0; j < slice.length; j++) out.push(getComputedStyle(pool[j]).color);
        }
        return out;
      };

      const fwdOut = evalList(fwdCases);
      const invRtOut = evalList(invRtCases.map((c) => ({ ...c, method: 'inv-pbr' })));
      const brandOut = evalList(brandColors.map((css) => ({ css, method: 'inv-pbr', headroom: 4, target: 'srgb' })));
      const hueOut = evalList(ictcpHueCases.map((c) => ({ ...c, method: 'ictcp', target: 'srgb' })));
      const cqOut = Array.from(document.querySelectorAll('#cwrap i'), (el) => getComputedStyle(el).color);
      const pqParent = getComputedStyle(document.getElementById('pqchain')).getPropertyValue('--gamut-out').trim();
      const pqParentLin = toLin(pqParent);
      const pqChild = getComputedStyle(document.getElementById('pqout')).color;

      // Chrome @function --gamut-hdr-tone() parity check across all 6 methods x 3 targets x 3 headrooms
      const fnCheck = [];
      const fnSupported = CSS.supports('color: if(style(--a: b): red)');
      if (fnSupported) {
        const fnSpecs = [];
        const sampleColors = ['color(srgb-linear 4 0.5 0.1)', 'color(xyz-d65 10 6 1)', 'color(srgb-linear 0.9 0.4 0.2)', 'color(srgb-linear 0.3 0.6 0.2 / 0.5)'];
        for (const method of ['agx', 'bt2390', 'pbr-neutral', 'aces', 'ictcp', 'inv-pbr']) {
          for (const target of ['srgb', 'display-p3', 'rec2020']) {
            for (const headroom of [1, 2, 4]) {
              const css = sampleColors[(fnSpecs.length) % sampleColors.length];
              fnSpecs.push({ css, method, headroom, target });
            }
          }
        }
        const clsVals = evalList(fnSpecs);
        const fnVals = [];
        for (let i = 0; i < fnSpecs.length; i += N) {
          const slice = fnSpecs.slice(i, i + N);
          for (let j = 0; j < slice.length; j++) {
            const it = slice[j], el = pool[j];
            el.className = '';
            el.style.cssText = `color:--gamut-hdr-tone(${it.css}, ${it.method}, ${it.headroom}, ${it.target})`;
          }
          for (let j = 0; j < slice.length; j++) fnVals.push(getComputedStyle(pool[j]).color);
        }
        for (let i = 0; i < fnSpecs.length; i++) fnCheck.push({ spec: fnSpecs[i], cls: clsVals[i], fn: fnVals[i] });
      }

      return {
        ownLin,
        fwdOut,
        invRtOut,
        brandOut,
        hueOut,
        cqOut,
        pqParentLin,
        pqChild,
        fnCheck,
        anims: document.getAnimations({ subtree: true }).length,
        fonts: document.fonts.size,
      };
    }, { corpus: CORPUS, fwdCases, invRtCases, brandColors: BRAND_COLORS, ictcpHueCases, targetCls: TARGET_CLS });

    // Follow-Up #3: Verify @media (dynamic-range: high) adaptive headroom (1 -> 4) in BOTH .gamut-hdr-tone and @function --gamut-hdr-tone()
    // Test live stylesheet activation (on standard headless screens where CDP doesn't emulate dynamic-range, activate the
    // exact @media (dynamic-range: high) block by substituting `(dynamic-range: standard)` to verify runtime execution in all 3 engines).
    const readAuto = () => page.evaluate(() => ({
      autoCls: getComputedStyle(document.getElementById('autoEl')).color,
      pinCls: getComputedStyle(document.getElementById('pinEl')).color,
      autoFn: getComputedStyle(document.getElementById('autoFn')).color,
      pinFn: getComputedStyle(document.getElementById('pinFn')).color,
      drMatchesHigh: matchMedia('(dynamic-range: high)').matches,
      hasDrRule: [...document.styleSheets].some((ss) => {
        try { return [...ss.cssRules].some((r) => /dynamic-range\s*:\s*high/i.test(r.cssText)); } catch { return false; }
      }),
    }));
    const std = await readAuto();
    // Activate the exact @media (dynamic-range: high) rule via (dynamic-range: standard) (which matches in all 3 engines)
    const highCss = spacesCss.replaceAll('dynamic-range:high', 'dynamic-range:standard').replaceAll('dynamic-range: high', 'dynamic-range: standard');
    const highFnCss = fnCss.replaceAll('dynamic-range:high', 'dynamic-range:standard').replaceAll('dynamic-range: high', 'dynamic-range: standard');
    await page.setContent(`<!doctype html><style>${highCss}\n${highFnCss}</style><body>
      <i id="autoEl" class="gamut-hdr-tone gamut-hdr-pbr-neutral" style="--gamut-in:color(srgb-linear 3 1.5 0.5);color:var(--gamut-out)"></i>
      <i id="pinEl" class="gamut-hdr-tone gamut-hdr-pbr-neutral" style="--gamut-in:color(srgb-linear 3 1.5 0.5);--gamut-headroom:2;color:var(--gamut-out)"></i>
      <i id="autoFn" style="color:--gamut-hdr-tone(color(srgb-linear 3 1.5 0.5), pbr-neutral)"></i>
      <i id="pinFn" style="color:--gamut-hdr-tone(color(srgb-linear 3 1.5 0.5), pbr-neutral, 2)"></i>
    </body>`, { waitUntil: 'load' });
    const high = await readAuto();
    const drCheck = { std, high };

    const bad = [];
    let nanCount = 0;
    const worstByMethod = Object.fromEntries(HDR_TONE_METHODS.map((m) => [m, 0]));
    let worstAlpha = 0;

    // 1. Verify all 1,020 forward cases (5 methods x 204 colors)
    fwdCases.forEach((c, i) => {
      const got = parseColor(data.fwdOut[i]);
      const inp = parseColor(data.ownLin[c.css]);
      if (!got || got.some((v) => !Number.isFinite(v))) {
        nanCount++;
        bad.push(`fwd[${i}] ${c.method}/${c.target}/H${c.headroom} ${c.label}: invalid=${data.fwdOut[i]}`);
        return;
      }
      const want = evalHdrToneJs(inp.slice(0, 3), { method: c.method, headroom: c.headroom, target: c.target });
      const err = gap255(got, want, c.headroom);
      worstByMethod[c.method] = Math.max(worstByMethod[c.method], err);
      const aErr = Math.abs(got[3] - inp[3]);
      worstAlpha = Math.max(worstAlpha, aErr);
      if (!(err <= 0.15)) {
        bad.push(`fwd[${i}] ${c.method}/${c.target}/H${c.headroom} ${c.label}: err=${err.toFixed(4)}/255 got=[${got.slice(0, 3).map((x) => x.toFixed(5))}] want=[${want.map((x) => x.toFixed(5))}]`);
      }
      if (!(aErr <= 0.015)) {
        bad.push(`fwd[${i}] alpha: got=${got[3]} want=${inp[3]}`);
      }
    });

    // 2. Verify Follow-Up #1: Exact inv-pbr round-trip + brand expansion
    let invRtMax = 0, invOracleMax = 0;
    invRtCases.forEach((c, i) => {
      const got = parseColor(data.invRtOut[i]);
      if (!got || got.some((v) => !Number.isFinite(v))) { nanCount++; bad.push(`inv-rt[${i}] invalid=${data.invRtOut[i]}`); return; }
      const inp = parseColor(c.css);
      const want = evalHdrToneJs(inp.slice(0, 3), { method: 'inv-pbr', headroom: c.headroom, target: c.target });
      const errOracle = gap255(got, want, c.headroom);
      const errRt = gap255(got, c.orig, c.headroom);
      invOracleMax = Math.max(invOracleMax, errOracle);
      invRtMax = Math.max(invRtMax, errRt);
      worstByMethod['inv-pbr'] = Math.max(worstByMethod['inv-pbr'], errOracle);
      if (!(errOracle <= 0.15)) bad.push(`inv-pbr oracle[${i}]: err=${errOracle.toFixed(4)}/255`);
      if (!(errRt <= 0.15)) bad.push(`inv-pbr round-trip[${i}]: err=${errRt.toFixed(4)}/255`);
    });
    let brandMinCh = Infinity, brandMaxPeak = 0;
    BRAND_COLORS.forEach((hex, i) => {
      const got = parseColor(data.brandOut[i]);
      const inp = parseColor(data.ownLin[hex]);
      if (!got || got.some((v) => !Number.isFinite(v))) { nanCount++; bad.push(`brand[${hex}] invalid`); return; }
      const want = evalHdrToneJs(inp.slice(0, 3), { method: 'inv-pbr', headroom: 4, target: 'srgb' });
      const err = gap255(got, want, 4);
      worstByMethod['inv-pbr'] = Math.max(worstByMethod['inv-pbr'], err);
      brandMinCh = Math.min(brandMinCh, got[0], got[1], got[2]);
      brandMaxPeak = Math.max(brandMaxPeak, got[0], got[1], got[2]);
      if (!(err <= 0.15)) bad.push(`brand[${hex}]: err=${err.toFixed(4)}/255`);
    });
    if (!(brandMinCh >= -1e-5 && brandMaxPeak >= 3.9)) {
      bad.push(`brand HDR lift bounds: minCh=${brandMinCh}, maxPeak=${brandMaxPeak}`);
    }

    // 3. Verify Follow-Up #2: Dolby Vision ICtCp hue constancy directly on live browser output
    let maxIctcpHueDrift = 0;
    ictcpHueCases.forEach((c, i) => {
      const got = parseColor(data.hueOut[i]);
      const inp = parseColor(c.css);
      if (!got || got.some((v) => !Number.isFinite(v))) { nanCount++; return; }
      const [, ct1, cp1] = toIctcp(inp.slice(0, 3));
      const [, ct2, cp2] = toIctcp(got.slice(0, 3));
      if (Math.hypot(ct1, cp1) > 0.01 && Math.hypot(ct2, cp2) > 0.005) {
        let dh = Math.abs(Math.atan2(cp2, ct2) - Math.atan2(cp1, ct1)) * 180 / Math.PI;
        if (dh > 180) dh = 360 - dh;
        maxIctcpHueDrift = Math.max(maxIctcpHueDrift, dh);
      }
    });
    if (!(maxIctcpHueDrift <= 0.15)) bad.push(`ICtCp hue drift=${maxIctcpHueDrift.toFixed(4)} deg (> 0.15 deg)`);

    // 4. Verify @container style() queries & .gamut-rec2100-pq -> .gamut-hdr-tone chain
    CONTAINER_CASES.forEach((c, i) => {
      const got = parseColor(data.cqOut[i]);
      const inp = parseColor(c.css.startsWith('color(srgb-linear') ? c.css : data.ownLin[c.css] ?? c.css);
      if (!got || got.some((v) => !Number.isFinite(v))) { bad.push(`cq[${i}] invalid=${data.cqOut[i]}`); return; }
      // For xyz-d65 container case, convert via exact XYZ->sRGB
      const linIn = c.css.startsWith('color(xyz-d65')
        ? [12 * 3.2409699419045226 - 8 * 1.537383177570094 - 2 * 0.4986107602930034, -12 * 0.9692436362808796 + 8 * 1.8759675015077202 + 2 * 0.04155505740717559, 12 * 0.05563007969699366 - 8 * 0.20397695888897652 + 2 * 1.0569715142428786]
        : inp.slice(0, 3);
      const want = evalHdrToneJs(linIn, { method: c.method, headroom: c.headroom, target: c.expectTarget ?? c.target });
      const err = gap255(got, want, c.headroom);
      if (!(err <= 0.15)) bad.push(`cq[${i}] ${c.method}/${c.target}: err=${err.toFixed(4)}/255`);
    });
    {
      const pqIn = parseColor(data.pqParentLin);
      const pqGot = parseColor(data.pqChild);
      const pqWant = evalHdrToneJs(pqIn.slice(0, 3), { method: 'bt2390', headroom: 2, target: 'rec2020' });
      const pqErr = pqGot ? gap255(pqGot, pqWant, 2) : Infinity;
      if (!(pqErr <= 0.15)) bad.push(`rec2100-pq chain: err=${pqErr.toFixed(4)}/255`);
    }

    // 5. Verify Chrome @function parity & dynamic-range: standard vs high live switch
    let fnMaxDiff = 0;
    for (const row of data.fnCheck) {
      const a = parseColor(row.cls), b = parseColor(row.fn);
      if (!a || !b) { bad.push(`fn ${row.spec.method}/${row.spec.target}/H${row.spec.headroom}: parse fail (${row.cls} vs ${row.fn})`); continue; }
      const d = gap255(a, b, row.spec.headroom);
      fnMaxDiff = Math.max(fnMaxDiff, d);
      if (!(d <= 0.02)) bad.push(`fn parity ${row.spec.method}/${row.spec.target}/H${row.spec.headroom}: delta=${d.toFixed(4)}/255`);
    }
    let drSummary = '';
    if (drCheck) {
      const sCls = parseColor(drCheck.std.autoCls), hCls = parseColor(drCheck.high.autoCls);
      const sPin = parseColor(drCheck.std.pinCls), hPin = parseColor(drCheck.high.pinCls);
      const wantStd = evalHdrToneJs([3, 1.5, 0.5], { method: 'pbr-neutral', headroom: drCheck.std.drMatchesHigh ? 4 : 1, target: 'srgb' });
      const wantHigh = evalHdrToneJs([3, 1.5, 0.5], { method: 'pbr-neutral', headroom: 4, target: 'srgb' });
      const wantPin = evalHdrToneJs([3, 1.5, 0.5], { method: 'pbr-neutral', headroom: 2, target: 'srgb' });
      const eStd = gap255(sCls, wantStd, drCheck.std.drMatchesHigh ? 4 : 1), eHigh = gap255(hCls, wantHigh, 4);
      const ePinS = gap255(sPin, wantPin, 2), ePinH = gap255(hPin, wantPin, 2);
      if (!drCheck.std.hasDrRule || !(eStd <= 0.05 && eHigh <= 0.05 && ePinS <= 0.05 && ePinH <= 0.05 && hCls[0] > 2.5)) {
        bad.push(`dynamic-range media switch failed: hasRule=${drCheck.std.hasDrRule} std=${drCheck.std.autoCls} high=${drCheck.high.autoCls}`);
      }
      let fnPart = '';
      if (name === 'Chrome') {
        const sFn = parseColor(drCheck.std.autoFn), hFn = parseColor(drCheck.high.autoFn);
        const eFnS = gap255(sFn, wantStd, drCheck.std.drMatchesHigh ? 4 : 1), eFnH = gap255(hFn, wantHigh, 4);
        if (!(eFnS <= 0.05 && eFnH <= 0.05)) {
          bad.push(`fn dynamic-range switch failed: std=${drCheck.std.autoFn} high=${drCheck.high.autoFn}`);
        }
        fnPart = `, fn=${sFn[0].toFixed(3)}->${hFn[0].toFixed(3)}, fnParity=${fnMaxDiff.toFixed(4)}/255`;
      }
      drSummary = `, dr-auto(${sCls[0].toFixed(3)}->${hCls[0].toFixed(3)}${fnPart})`;
    }

    if (data.anims !== 0) bad.push(`animations=${data.anims}`);
    if (data.fonts !== 0) bad.push(`fonts=${data.fonts}`);
    if (nanCount !== 0) bad.push(`NaNs=${nanCount}`);

    const summary = HDR_TONE_METHODS.map((m) => `${m}=${worstByMethod[m].toFixed(4)}`).join(' ');
    return {
      failed: bad.length > 0,
      line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: ${fwdCases.length + invRtCases.length + BRAND_COLORS.length} cases, max(/255): ${summary}, invRT=${invRtMax.toFixed(4)}/255, ictcpHue=${maxIctcpHueDrift.toFixed(4)}deg, alpha=${worstAlpha.toFixed(4)}, NaN=${nanCount}, anim=${data.anims}, font=${data.fonts}${drSummary}${bad.length ? `\n  ${bad.slice(0, 10).join('\n  ')}` : ''}`,
    };
  } finally {
    await session.close();
  }
});

for (const r of rows) console.log(r.line);
process.exit(rows.some((r) => r.failed) ? 1 : 0);
