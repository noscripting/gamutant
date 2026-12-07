// .gamut-current beside the other parts that read --gamut-in: .gamut-screen-edge, .gamut-palette-step and
// .gamut-okhsl-from. An input built from currentColor (itself, a relative color of it, a color-mix() with it), the
// color set on the element or inherited: the part's output against the same part on the same sheet given the color
// written out, within 1/255 a channel (the settled input is the element's color through one blend); then the color
// changed on the element and on its parent, read again. Chrome, WebKit and Firefox; in Firefox the class does nothing

// .gamut-screen-edge and .gamut-palette-step map such an input as it is and are held to the same bound, and

// Usage: node test/current-parts-check.mjs   (SHEET= for another sheet)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pick, open } from './engines.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const css = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8');
const PARTS = [['screen-edge', '--gamut-rel: 0.8'], ['palette-step', '--gamut-tone: 60'], ['palette-step', '--gamut-tone: 85; --gamut-chroma-scale: 0.5'], ['okhsl-from', '--gamut-okhsl-s: 0.5'], ['okhsl-from', '--gamut-okhsl-l: 0.7']];
const INPUTS = ['currentColor', 'oklch(from currentColor l calc(c * 0.8) h)', 'color-mix(in oklab, currentColor 60%, oklch(0.6 0.2 30))'];
const COLORS = ['oklch(0.7 0.2 150)', '#3366cc', 'oklch(0.55 0.26 30)'], NEXT = ['oklch(0.62 0.18 300)', 'rgb(204 51 102)'];
const cases = PARTS.flatMap(([part, extra]) => INPUTS.flatMap((input) => COLORS.flatMap((color, k) => [false, true].map((inherited) => ({ part, extra, input, color, inherited, k })))));
const lit = (input, color) => input.replaceAll('currentColor', color);
// an element the engine is not asked to map is left out of its page (it would take seconds to style)
const html = (skip) => `<!doctype html><style>${css}</style>${cases.map((c, i) => skip(c) ? '' : `<div id=p${i} style="${c.inherited ? `color: ${c.color}` : ''}"><i id=a${i} class="gamut-${c.part} gamut-current" style="${c.inherited ? '' : `color: ${c.color}; `}--gamut-in: ${c.input}; ${c.extra}"></i>`
  + `<i id=b${i} class="gamut-${c.part}" style="--gamut-in: ${lit(c.input, c.color)}; ${c.extra}"></i></div>`).join('')}`;
const off = (a, b) => { try { const x = new Color(a).to('srgb'), y = new Color(b).to('srgb'); return Math.max(...[...x.coords, x.alpha].map((v, k) => Math.abs((v ?? 0) - ([...y.coords, y.alpha][k] ?? 0)))) * 255; } catch { return NaN; } };
let fails = 0;
for (const e of pick()) {
  const { browser, page } = await open(e);
  const skip = (c) => e[0] === 'Firefox' && c.part === 'okhsl-from';
  await page.setContent(html(skip));
  const read = () => page.evaluate((n) => Array.from({ length: n }, (_, i) => ['a', 'b'].map((x) => { const el = document.getElementById(x + i); return el ? getComputedStyle(el).getPropertyValue('--gamut-out').trim() : ''; })), cases.length);
  const judge = (rows, what) => { let bad = [], worst = 0; rows.forEach(([a, b], i) => { const c = cases[i]; if (skip(c)) return; const d = off(a, b); if (d > worst || Number.isNaN(d)) worst = Number.isNaN(d) ? Infinity : d;
    if (!(d <= 1) || /currentcolor/i.test(a)) bad.push(`${c.part} (${c.extra}) ${c.input} at ${c.color}${c.inherited ? ' inherited' : ''}, ${what}: ${a.slice(0, 70)} for ${b.slice(0, 70)}`); }); return { bad, worst }; };
  const first = judge(await read(), 'at load');
  // the color changed where it was set: the element's own, or its parent's; the written-out twin gets the new color
  await page.evaluate(([cs, NEXT, INPUTS]) => cs.forEach((c, i) => { if (!document.getElementById('a' + i)) return; const col = NEXT[i % NEXT.length]; (c.inherited ? document.getElementById('p' + i) : document.getElementById('a' + i)).style.color = col;
    document.getElementById('b' + i).style.setProperty('--gamut-in', c.input.replaceAll('currentColor', col)); }), [cases, NEXT, INPUTS]);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const after = judge(await read(), 'after its color changed');
  const n = cases.filter((c) => !skip(c)).length, skipped = cases.length - n;
  const bad = [...first.bad, ...after.bad]; if (bad.length) fails++;
  console.log(`${e[0]}: ${bad.length ? 'FAIL' : 'PASS'} ${2 * n - bad.length} of ${2 * n} outputs of .gamut-screen-edge, .gamut-palette-step and .gamut-okhsl-from with .gamut-current within 1/255 of the part given the color written out (worst ${first.worst.toFixed(2)}/255 at load, ${after.worst.toFixed(2)} after the color changed${skipped ? `; skipped: .gamut-okhsl-from in Firefox, ${2 * skipped} outputs, facts/transition/currentcolor-bare-transition-two-stage.mjs` : ''})${bad.length ? `\n  ${bad.slice(0, 6).join('\n  ')}` : ''}`);
  await browser.close();
}
process.exit(fails ? 1 : 0);
