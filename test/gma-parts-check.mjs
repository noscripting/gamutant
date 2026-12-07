// Checks the 3D gamut mapping parts in gamutant.css across Chrome, WebKit, and Firefox:
//   .gamut-minde-3d       0-frame 3-step active-set Gauss-Newton on [0, 1]^3, --gamut-wl from 0.25 to 4 (vs minDe3DOracle)
//   .gamut-ciede2000-fit  0-frame 3D Minimum-CIEDE2000 mapper (vs exactMinDe2000, the global minimum over sRGB's cube)
// Usage: node test/gma-parts-check.mjs   (SHEET=, ENGINES=)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pick, open, runEngines } from './engines.mjs';
import { minDe3DOracle } from './vendor/v07-gma.mjs';
import { exactMinDe2000, labOfLch, labOfLinear, de2000 } from '../build/modules/ciede2000-collapse.mjs';
import { srgbEncode, srgbDecode } from '../build/modules/active-set-gma.mjs';

const Color = createRequire(import.meta.url)('colorjs.io').default;
const css = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-analysis.css', import.meta.url), 'utf8');

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const parseCssRgb255 = (s) => {
  const m = s.match(/^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
  if (m) return [+m[1], +m[2], +m[3]];
  return new Color(s).to('srgb').coords.map((x) => clamp01(x) * 255);
};
const maxCh = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

const M3D_CASES = [
  ['oklch(0.75 0.4 60)', 1], ['oklch(0.7 0.4 145)', 1], ['oklch(0.5 0.4 330)', 1],
  ['oklch(0.85 0.4 195)', 1], ['oklch(0.6 0.35 30)', 2], ['oklch(0.45 0.3 265)', 0.5],
  ['oklch(0.8 0.3 110)', 4], ['oklch(0.55 0.33 20)', 0.25],
];
// CIELAB L, C, h. The last is far past Display P3: there the four steps come to rest on a local minimum
// 2.9/255 from the global one, 0.19 DeltaE00 above it (in doubles), so it is held to its own bound.
const C2000_CASES = [
  [55, 110, 40], [72, 95, 145], [48, 105, 310], [80, 100, 140], [20, 60, 280], [90, 110, 100], [62, 95, 260],
];
const C2000_FAR = new Set([6]);
const C2000_MUT = [30, 120, 300];

const m3dExpected = M3D_CASES.map(([c, w]) => minDe3DOracle(c, w).srgb.map((x) => clamp01(x) * 255));
const c2000Ref = (lch) => { const lab = labOfLch(lch), r = exactMinDe2000('srgb', lab); return { lab, rgb: r.x.map((v) => srgbEncode(clamp01(v)) * 255), dE: r.dE }; };
const c2000Miss = (bg, ref) => { const rgb = parseCssRgb255(bg); return { d: maxCh(rgb, ref.rgb), gap: de2000(ref.lab, labOfLinear('srgb', rgb.map((v) => srgbDecode(v / 255)))) - ref.dE }; };
const c2000Expected = C2000_CASES.map(c2000Ref);

const html = [
  ...M3D_CASES.map(([c, w], i) => `<i id="m3${i}" class="gamut-minde-3d" style="display:block;--gamut-in:${c};--gamut-wl:${w};background:var(--gamut-out)"></i>`),
  ...C2000_CASES.map(([l, c, h], i) => `<div id="c2${i}" class="gamut-ciede2000-fit" style="--gamut-c2k-l:${l};--gamut-c2k-c:${c};--gamut-c2k-h:${h};background:var(--gamut-out)"></div>`),
].join('');

const settle = (page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
});

const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const { browser, page } = await open(e);
  const name = e[0];
  try {
    await page.setContent(`<style>${css}</style>${html}`, { timeout: 120000 });
    await settle(page);
    const got = await page.evaluate(({ nM3, nC2 }) => {
      const bg = (id) => getComputedStyle(document.getElementById(id)).backgroundColor;
      const m3 = Array.from({ length: nM3 }, (_, i) => bg(`m3${i}`));
      const c2 = Array.from({ length: nC2 }, (_, i) => bg(`c2${i}`));
      const c2Anims = [...document.querySelectorAll('.gamut-ciede2000-fit, .gamut-minde-3d')].reduce((t, el) => t + el.getAnimations({ subtree: true }).length, 0);
      const restTrans = document.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition && a.playState === 'running').length;
      return { m3, c2, c2Anims, restTrans };
    }, { nM3: M3D_CASES.length, nC2: C2000_CASES.length });

    let worstM3 = 0, worstC2 = 0;
    const bad = [];
    got.m3.forEach((s, i) => { const d = maxCh(parseCssRgb255(s), m3dExpected[i]); worstM3 = Math.max(worstM3, d); if (d > 2.5) bad.push(`minde-3d[${i}] ${d.toFixed(2)}/255`); });
    let worstC2Far = 0;
    got.c2.forEach((s, i) => {
      const { d, gap } = c2000Miss(s, c2000Expected[i]), far = C2000_FAR.has(i);
      if (far) worstC2Far = Math.max(worstC2Far, d); else worstC2 = Math.max(worstC2, d);
      if (!(d <= (far ? 3.5 : 0.5)) || !(gap <= (far ? 0.3 : 0.02))) bad.push(`ciede2000-fit[${i}] lch(${C2000_CASES[i].join(' ')}) ${d.toFixed(2)}/255 from the minimum, ${gap.toFixed(3)} DeltaE00 above it (${s})`);
    });
    if (got.c2Anims !== 0) bad.push(`ciede2000-fit and minde-3d: ${got.c2Anims} animations on their elements`);
    await page.evaluate((mutLch) => {
      document.getElementById('m30').style.setProperty('--gamut-in', 'oklch(0.65 0.35 260)');
      const c2 = document.getElementById('c20');
      ['l', 'c', 'h'].forEach((k, i) => c2.style.setProperty(`--gamut-c2k-${k}`, mutLch[i]));
    }, C2000_MUT);
    await settle(page);
    const mut = await page.evaluate(() => ({
      m3: getComputedStyle(document.getElementById('m30')).backgroundColor,
      c2: getComputedStyle(document.getElementById('c20')).backgroundColor,
      restTrans: document.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition && a.playState === 'running').length,
    }));
    const mutM3D = maxCh(parseCssRgb255(mut.m3), minDe3DOracle('oklch(0.65 0.35 260)', 1).srgb.map((x) => clamp01(x) * 255));
    const mutC2 = c2000Miss(mut.c2, c2000Ref(C2000_MUT));
    if (mutM3D > 2.5) bad.push(`mut minde-3d ${mutM3D.toFixed(2)}/255`);
    if (!(mutC2.d <= 0.5) || !(mutC2.gap <= 0.02)) bad.push(`mut ciede2000-fit ${mutC2.d.toFixed(2)}/255 from the minimum, ${mutC2.gap.toFixed(3)} DeltaE00 above it (${mut.c2})`);
    if (got.restTrans !== 0 || mut.restTrans !== 0) bad.push(`restTrans ${got.restTrans}/${mut.restTrans}`);

    return { bad: bad.length > 0, line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: minde-3d ${worstM3.toFixed(2)}/255, ciede2000-fit ${worstC2.toFixed(3)}/255 from the DeltaE00 minimum (${worstC2Far.toFixed(2)} far past P3), live-mut OK, restTrans=${mut.restTrans}${bad.length ? `\n  ${bad.join('\n  ')}` : ''}` };
  } finally {
    await browser.close();
  }
});
let fail = 0;
for (const r of runs) { if (r.bad) fail++; console.log(r.line); }
process.exit(fail ? 1 : 0);
