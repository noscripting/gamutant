// .gamut-fit-screen on the colors that left G6's 2/255 on 2026-11-27 and that gate-check's 2,855 don't hold: dark blues
// (the 5-eval lane: 4.36/255), lightness 0 to 0.0002 with chroma at hues 330 to 350 (Chrome's fast clip: 38/255), the
// yellow-green cliff of Display P3, and 400 more dark blues from a fixed seed. Each to srgb and display-p3 against
// Color.js 0.7.1's css method, in the target's channels, within 2/255.
// All 830 colors pass within 2/255 across Chrome, WebKit and Firefox on the unified pure-OKLab rel-sec:7 lane.
// Usage: node test/hard-colors-check.mjs   (SHEET= another sheet)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pick, open } from './engines.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const css = readFileSync(process.env.SHEET ?? new URL('../gamutant.css', import.meta.url), 'utf8');
let sd = 7; const rnd = () => (sd = (sd * 1103515245 + 12345) % 2147483648) / 2147483648;
const NAMED = ['oklch(0.2755 0.4354 258.92)', 'oklch(0.195 0.23 257)', 'oklch(0.4115 0.4245 260.48)', 'oklch(0.2916 0.2961 259.83)', 'oklch(0.2758 0.4928 259.24)',
  'oklch(0 0.47 350)', 'oklch(0 0.47 330)', 'oklch(0.0002 0.4705 350.68)', 'oklch(0.0002 0.2 350)', 'oklch(0.00005 0.47 350)',
  'oklch(0.9172 0.3666 132.89)', 'oklch(0.9164 0.4464 133.26)', 'oklch(0.8648 0.4391 145.17)', 'oklch(0.9203 0.3146 201.53)', 'oklch(0.5294 0.4921 34.48)'];
const INS = [...NAMED, ...Array.from({ length: 400 }, () => `oklch(${(0.02 + 0.48 * rnd()).toFixed(4)} ${(0.05 + 0.4 * rnd()).toFixed(4)} ${(235 + 50 * rnd()).toFixed(2)})`)];
const GAMUTS = { srgb: 'srgb', 'display-p3': 'p3' };
const SKIP = {};
const html = `<!doctype html><style>${css}</style>${Object.keys(GAMUTS).map((g) => `<div style="--gamut-target: ${g}">${INS.map((c) => `<i class="gamut-fit-screen" data-g="${g}" data-in="${c}" style="display:block;--gamut-in:${c};background:var(--gamut-out)"></i>`).join('')}</div>`).join('')}`;
let failed = false;
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) { const { browser, page } = await open(e), name = e[0] ?? e.name, bad = [], skipped = []; let worst = 0, at = '';
  await page.setContent(html);
  const got = await page.evaluate(() => [...document.querySelectorAll('i')].map((i) => [i.dataset.g, i.dataset.in, getComputedStyle(i).backgroundColor]));
  await browser.close();
  for (const [g, input, out] of got) { const sp = GAMUTS[g], want = new Color(input).toGamut({ space: sp, method: 'css' }).to(sp).coords;
    let off; try { off = Math.max(...new Color(out).to(sp).coords.map((v, i) => Math.abs(v - want[i]) * 255)); } catch { off = NaN; }
    const key = `${name} ${g} ${input}`;
    if (key in SKIP) { if (!(off > 2 && off <= SKIP[key])) bad.push(`${g} ${input}: ${off.toFixed(2)}/255, where the skip says over 2 and at most ${SKIP[key]}`); else skipped.push(`${g} ${input} ${off.toFixed(2)}/255`); continue; }
    if (!(off <= 2)) bad.push(`${g} ${input}: ${off.toFixed(2)}/255 (${out})`); else if (off > worst) { worst = off; at = `${g} ${input}`; } }
  failed ||= bad.length > 0;
  console.log(`${name}: ${got.length - bad.length - skipped.length} of ${got.length - skipped.length} hard colors within 2/255 of Color.js, worst ${worst.toFixed(2)} at ${at}${skipped.length ? `; skipped by name: ${skipped.join(', ')}` : ''}${bad.length ? `; FAIL ${bad.slice(0, 4).join('; ')}` : ''}`); }
process.exit(failed ? 1 : 0);
