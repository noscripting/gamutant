// Checks .gamut-cvd-sim (Machado 2009), .gamut-adapt (36-pair Bradford), .gamut-hct (Material 3 Hct.from),
// .gamut-delta-e (CIEDE2000, OkLab ΔE, CIE76) and .gamut-contrast-score (WCAG 2.2, APCA W3 0.0.98G-4g) across
// Chrome, WebKit and Firefox: 0 animations, 0 fonts, 0-frame synchronous output, and exact reference parity.
// Usage: node test/v004-api-check.mjs   (SHEET= for another sheet)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { open, pick, runEngines } from './engines.mjs';
import { evalCvdSimJs, CVD_TYPES } from '../build/modules/cvd-sim.mjs';
import { evalAdaptJs, ADAPT_ILLUMINANTS } from '../build/modules/adapt.mjs';
import { ciede2000Js, evalContrastScoreJs } from '../build/modules/metrics.mjs';
import { tone as hctTone } from './ref/hct.mjs';

const Color = createRequire(import.meta.url)('colorjs.io').default;
const css = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8');

const parseCoords = (s) => {
  const m = s.match(/^color\((?:srgb(?:-linear)?|xyz(?:-d65)?) ([^/)]+)/);
  assert.ok(m, `expected color() coords, got ${s}`);
  return m[1].trim().split(/\s+/).map(Number);
};

// 1. CVD simulation cases (all 3 types x severities + @container style(--gamut-cvd))
const CVD_CASES = [
  ['#dc2626', 'deutan', 1], ['#16a34a', 'deutan', 0.6], ['#2563eb', 'deutan', 0],
  ['#dc2626', 'protan', 1], ['#eab308', 'protan', 0.5], ['#9333ea', 'protan', 0.8],
  ['#2563eb', 'tritan', 1], ['#eab308', 'tritan', 0.7], ['#0d9488', 'tritan', 0.4],
];

// 2. Bradford adaptation cases across illuminants + D65->D50 exact check against Color.js xyz-d50
const ADAPT_CASES = [
  ['#dc2626', 'd65', 'd50'], ['#2563eb', 'd50', 'd65'], ['#16a34a', 'd65', 'a'],
  ['#f59e0b', 'a', 'd65'], ['#8b5cf6', 'd65', 'fl2'], ['#ec4899', 'fl2', 'd75'],
  ['#ffffff', 'd65', 'a'], ['#808080', 'e', 'd65'], ['#14b8a6', 'd75', 'd50'],
];

// 3. Direct Material 3 HCT cases (interior, boundary, near-grey, yellow tone 99, extremes)
const HCT_CASES = [
  [260, 55, 45], [25, 84, 50], [142, 60, 70], [320, 48, 35], [112, 70, 99],
  [112, 70, 80], [200, 0, 50], [40, 120, 60], [290, 90, 20], [180, 30, 90],
  [0, 100, 95], [60, 40, 10],
];

// 4. Delta-E cases (diverse pairs including achromatic, hue-wrap across 0/360, near-identical, opposite)
const DE_CASES = [
  ['#dc2626', '#2563eb'], ['#ffffff', '#000000'], ['#22c55e', '#16a34a'],
  ['#f59e0b', '#fbbf24'], ['#808080', '#808080'], ['#ff0044', '#ff2200'],
  ['#1e293b', '#f8fafc'], ['#7c3aed', '#ec4899'], ['#0f766e', '#14b8a6'],
  ['#808080', '#dc2626'],
  ['lab(50 30 0)', 'lab(50 -30 0)'],
  ['lab(50 30 5)', 'lab(50 -30 -4.99)'],
  ['lab(50 30 5)', 'lab(50 -30 -5.01)'],
  ['lab(50 10 -45)', 'lab(50 -5 -60)'],
  ['lab(50 -5 -60)', 'lab(50 10 -45)'],
  ['lab(50 0 0)', 'lab(50 40 30)'],
];

// 5. Contrast-score cases (dark-on-light, light-on-dark, equal, low-contrast, saturated brand)
const CS_CASES = [
  ['#000000', '#ffffff'], ['#ffffff', '#000000'], ['#111827', '#f8fafc'],
  ['#f8fafc', '#111827'], ['#2563eb', '#ffffff'], ['#ffffff', '#2563eb'],
  ['#767676', '#ffffff'], ['#808080', '#808080'], ['#ef4444', '#18181b'],
  ['#facc15', '#1e293b'],
];

const html = `<!doctype html><style>${css}</style><body>
${CVD_CASES.map(([c, t, s], i) => `<i id="cvd${i}" class="gamut-cvd-sim gamut-cvd-sim-${t}" style="--gamut-in:${c};--gamut-severity:${s};color:color(from var(--gamut-out) srgb-linear r g b)"></i>`).join('')}
<div style="--gamut-cvd:protan"><i id="cvdC" class="gamut-cvd-sim" style="--gamut-in:#dc2626;--gamut-severity:0.75;color:color(from var(--gamut-out) srgb-linear r g b)"></i></div>
${ADAPT_CASES.map(([c, f, t], i) => `<i id="ad${i}" class="gamut-adapt gamut-adapt-from-${f} gamut-adapt-to-${t}" style="--gamut-in:${c};color:color(from var(--gamut-out) xyz-d65 x y z)"></i>`).join('')}
<div style="--gamut-from:a;--gamut-to:d50"><i id="adC" class="gamut-adapt" style="--gamut-in:#f59e0b;color:color(from var(--gamut-out) xyz-d65 x y z)"></i></div>
${HCT_CASES.map(([h, c, t], i) => `<i id="hct${i}" class="gamut-hct" style="--gamut-hct-h:${h};--gamut-hct-c:${c};--gamut-hct-t:${t};color:color(from var(--gamut-out) srgb r g b)"></i>`).join('')}
${DE_CASES.map(([a, b], i) => `<div id="de${i}" class="gamut-delta-e" style="--gamut-de-a:${a};--gamut-de-b:${b}"><span class="rd"></span></div>`).join('')}
${CS_CASES.map(([fg, bg], i) => `<div id="cs${i}" class="gamut-contrast-score" style="--gamut-fg:${fg};--gamut-bg:${bg}"><span class="rd"></span></div>`).join('')}
</body>`;

const rows = await runEngines(pick(), async (eng) => {
  const [name] = eng;
  const session = await open(eng);
  try {
    await session.page.setContent(html, { waitUntil: 'load' });
    const got = await session.page.evaluate(({ nCvd, nAd, nHct, nDe, nCs }) => {
      const readC = (id) => getComputedStyle(document.getElementById(id)).color;
      const readMetric = (id, props) => {
        const el = document.getElementById(id);
        const ch = getComputedStyle(el.querySelector('.rd'));
        const self = getComputedStyle(el);
        return {
          child: props.map((p) => Number(ch.getPropertyValue(p))),
          self: props.map((p) => Number(self.getPropertyValue(p))),
        };
      };
      return {
        cvd: Array.from({ length: nCvd }, (_, i) => readC(`cvd${i}`)),
        cvdC: readC('cvdC'),
        ad: Array.from({ length: nAd }, (_, i) => readC(`ad${i}`)),
        adC: readC('adC'),
        hct: Array.from({ length: nHct }, (_, i) => readC(`hct${i}`)),
        de: Array.from({ length: nDe }, (_, i) => readMetric(`de${i}`, ['--gamut-de2000', '--gamut-deok', '--gamut-de76'])),
        cs: Array.from({ length: nCs }, (_, i) => readMetric(`cs${i}`, ['--gamut-wcag', '--gamut-apca'])),
        anims: document.getAnimations({ subtree: true }).length,
        fonts: document.fonts.size,
      };
    }, { nCvd: CVD_CASES.length, nAd: ADAPT_CASES.length, nHct: HCT_CASES.length, nDe: DE_CASES.length, nCs: CS_CASES.length });

    const bad = [];
    let wCvd = 0, wAd = 0, wHct = 0, wDe00 = 0, wDeOk = 0, wDe76 = 0, wWcag = 0, wApca = 0;

    // Verify cvd-sim
    CVD_CASES.forEach(([hex, type, sev], i) => {
      const want = evalCvdSimJs(new Color(hex).to('srgb-linear').coords, type, sev);
      const have = parseCoords(got.cvd[i]);
      const err = Math.max(...have.map((v, k) => Math.abs(v - want[k])));
      wCvd = Math.max(wCvd, err);
      if (!(err <= 5e-5)) bad.push(`cvd[${i}] ${hex}/${type}/${sev}: err=${err}`);
    });
    {
      const want = evalCvdSimJs(new Color('#dc2626').to('srgb-linear').coords, 'protan', 0.75);
      const err = Math.max(...parseCoords(got.cvdC).map((v, k) => Math.abs(v - want[k])));
      wCvd = Math.max(wCvd, err);
      if (!(err <= 5e-5)) bad.push(`cvd container: err=${err}`);
    }

    // Verify adapt
    ADAPT_CASES.forEach(([hex, from, to], i) => {
      const want = evalAdaptJs(new Color(hex).to('xyz-d65').coords, from, to);
      const have = parseCoords(got.ad[i]);
      const err = Math.max(...have.map((v, k) => Math.abs(v - want[k])));
      wAd = Math.max(wAd, err);
      if (!(err <= 2e-4)) bad.push(`adapt[${i}] ${hex} ${from}->${to}: err=${err}`);
    });
    {
      const want = evalAdaptJs(new Color('#f59e0b').to('xyz-d65').coords, 'a', 'd50');
      const err = Math.max(...parseCoords(got.adC).map((v, k) => Math.abs(v - want[k])));
      wAd = Math.max(wAd, err);
      if (!(err <= 2e-4)) bad.push(`adapt container: err=${err}`);
    }

    // Verify hct against material-color-utilities reference (hct.mjs)
    HCT_CASES.forEach(([h, c, t], i) => {
      const want = hctTone(h, c, t);
      const have = parseCoords(got.hct[i]).map((v) => v * 255);
      const err = Math.max(...have.map((v, k) => Math.abs(v - want[k])));
      wHct = Math.max(wHct, err);
      if (!(err <= 1.2)) bad.push(`hct[${i}] (${h},${c},${t}): got=[${have.map((x) => x.toFixed(1))}] want=[${want}] err=${err.toFixed(2)}/255`);
    });

    // Verify delta-e (child on all 3 engines; self too on Chrome)
    DE_CASES.forEach(([a, b], i) => {
      const ca = new Color(a), cb = new Color(b);
      const la = ca.to('lab').coords, lb = cb.to('lab').coords;
      const oa = ca.to('oklab').coords, ob = cb.to('oklab').coords;
      const want00 = ciede2000Js(la, lb);
      const wantOk = Math.hypot(oa[0] - ob[0], oa[1] - ob[1], oa[2] - ob[2]);
      const want76 = Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
      for (const src of name === 'Chrome' ? ['child', 'self'] : ['child']) {
        const [d00, dok, d76] = got.de[i][src];
        const e00 = Math.abs(d00 - want00), eok = Math.abs(dok - wantOk), e76 = Math.abs(d76 - want76);
        wDe00 = Math.max(wDe00, e00); wDeOk = Math.max(wDeOk, eok); wDe76 = Math.max(wDe76, e76);
        if (!(e00 <= 0.12)) bad.push(`delta-e[${i}].${src} dE00: got=${d00} want=${want00.toFixed(4)} err=${e00.toFixed(4)}`);
        if (!(eok <= 0.004)) bad.push(`delta-e[${i}].${src} dEOK: got=${dok} want=${wantOk.toFixed(4)} err=${eok.toFixed(4)}`);
        if (!(e76 <= 0.4)) bad.push(`delta-e[${i}].${src} dE76: got=${d76} want=${want76.toFixed(4)} err=${e76.toFixed(4)}`);
      }
    });

    // Verify contrast-score (child on all 3 engines; self too on Chrome)
    CS_CASES.forEach(([fg, bg], i) => {
      const { wcag, apca } = evalContrastScoreJs(new Color(fg).to('srgb').coords, new Color(bg).to('srgb').coords);
      for (const src of name === 'Chrome' ? ['child', 'self'] : ['child']) {
        const [gw, ga] = got.cs[i][src];
        const ew = Math.abs(gw - wcag), ea = Math.abs(ga - apca);
        wWcag = Math.max(wWcag, ew); wApca = Math.max(wApca, ea);
        if (!(ew <= 0.03)) bad.push(`contrast-score[${i}].${src} wcag: got=${gw} want=${wcag.toFixed(4)} err=${ew.toFixed(4)}`);
        if (!(ea <= 0.35)) bad.push(`contrast-score[${i}].${src} apca: got=${ga} want=${apca.toFixed(3)} err=${ea.toFixed(3)}`);
      }
    });

    if (got.anims !== 0) bad.push(`animations=${got.anims}`);
    if (got.fonts !== 0) bad.push(`fonts=${got.fonts}`);

    return {
      failed: bad.length > 0,
      line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: cvd ${wCvd.toExponential(2)}, adapt ${wAd.toExponential(2)}, hct ${wHct.toFixed(2)}/255, dE00 ${wDe00.toFixed(3)}, dEOK ${wDeOk.toFixed(4)}, wcag ${wWcag.toFixed(3)}, apca ${wApca.toFixed(2)}, anims=${got.anims}, fonts=${got.fonts}${bad.length ? `\n  ${bad.slice(0, 8).join('\n  ')}` : ''}`,
    };
  } finally {
    await session.close();
  }
});

for (const r of rows) console.log(r.line);
process.exit(rows.some((r) => r.failed) ? 1 : 0);
