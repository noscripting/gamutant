// Checks .gamut-okhsl-from (build/modules/spaces.mjs okhslFromPart()) against okhsl.mjs (ok_color.h in doubles), both ways, in Chrome,
// WebKit and Firefox: random colors (sRGB and some Display P3, some translucent), with l, s, both or neither replaced.
// A case passes when its sRGB bytes are at most 1 apart (1.5/255) and its alpha is kept; colors past sRGB or given s
// above 1 (Okhsl extrapolates there, and past its pole the reference's own s turns negative) are reported apart.
// Usage: node test/okhsl-from-check.mjs [cases]
import { launch, pick, runEngines } from './engines.mjs';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { okhslFromCases } from './ref/okhsl-from-cases.mjs';
const r2 = createRequire(import.meta.url); const cjs = r2('colorjs.io'); const Color = cjs.default ?? cjs;
const css = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-spaces.css', import.meta.url), 'utf8');
const N = +(process.argv[2] ?? (process.env.QUICK ? 300 : 1000));
const read = (c) => { const k = new Color(c.replace(/-?[0-9.]+e[-+]?[0-9]+/g, (m) => (+m).toFixed(12))); return [...k.to('srgb').coords, k.alpha ?? 1]; };
const cases = okhslFromCases(N);
const page = `<!doctype html><style>${css}</style>${cases.map((t) => `<i class="gamut-okhsl-from" style="--gamut-in: ${t.c};${t.l != null ? ` --gamut-okhsl-l: ${t.l};` : ''}${t.s != null ? ` --gamut-okhsl-s: ${t.s};` : ''}${t.end ? ' color: oklch(from var(--gamut-out) l c h);' : ''}"></i>`).join('')}`;
const runs = await runEngines(pick(), async (e) => {
  const [name] = e, b = await launch(e), p = await b.newPage();
  try {
    await p.setContent(page);
    const [got, lch] = await p.evaluate(() => [
      [...document.querySelectorAll('i')].map((el) => getComputedStyle(el).getPropertyValue('--gamut-out')),
      [...document.querySelectorAll('i')].map((el) => getComputedStyle(el).color),
    ]);
    const bad = []; let worst = 0, past = 0, pastWorst = 0;
    cases.forEach((t, i) => { let g; try { g = read(got[i]); } catch { bad.push(`${t.c}: unreadable ${got[i]}`); return; }
      const off = Math.max(...[0, 1, 2].map((k) => Math.abs(g[k] - t.want[k]))) * 255, offA = Math.abs(g[3] - t.want[3]) * 255;
      if (t.end && !(+lch[i].match(/oklch\(\S+ (\S+)/)?.[1] <= 1e-6)) bad.push(`${t.c} s ${t.s}: ${lch[i]}, not ${t.c === 'black' ? 'black' : 'white'}`);
      // past sRGB the channels extrapolate apart from the reference, but alpha doesn't
      if (t.past) { past++; pastWorst = Math.max(pastWorst, off); if (!(offA <= 2)) bad.push(`${t.c}: alpha ${g[3]}, want ${t.want[3]}`); return; }
      worst = Math.max(worst, off);
      if (!(off <= 1.5 && offA <= 2)) bad.push(`${t.c} l ${t.l ?? '-'} s ${t.s ?? '-'} -> ${got[i]}, want ${t.want.map((x) => x.toFixed(4)).join(' ')} (${off.toFixed(2)}/255)`); });
    return { bad: bad.length > 0, line: `${name}: ${cases.length - past - bad.length} of ${cases.length - past} within 1 of 255 of ok_color.h (worst ${worst.toFixed(3)}/255); ${past} past sRGB (a color past sRGB or s above 1: Okhsl extrapolates, and past its pole even the reference turns its s negative), worst ${pastWorst.toFixed(2)}/255${bad.length ? `\n  ${bad.slice(0, 8).join('\n  ')}` : ''}` };
  } finally { await b.close(); }
});
let failed = false;
for (const r of runs) { failed ||= r.bad; console.log(r.line); }
process.exit(failed ? 1 : 0);
