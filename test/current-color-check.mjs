// Checks .gamut-fit-screen and --gamut-fit-screen() on inputs built from currentColor (one of them sh1boot's, csswg-drafts #9449)
// them (bare, relative colors, color-mix()), on elements whose color is set on them or inherited, to sRGB and Display P3:
// each output against Color.js 0.7.1's css method on the input resolved in JS at the element's color, within 2/255; a
// page of them loads within twice the time of the same page with each input written out as its color, plus 1 s (the
// chain doubled in text at each step before, seconds an element; WebKit's page alone runs 250 to 500 ms against
// 45 to 130 written out, 2026-10-30, so 300 ms failed a quiet run); the output follows a change of the element's color.
// Chrome (class and function), WebKit and Firefox (class), and the class with .gamut-current in all three.
// Usage: node test/current-color-check.mjs   (SHEET= for another sheet)
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pick, open } from './engines.mjs';
import { withFunctions } from './ref/classes.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const css = withFunctions(readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8'));
const lch = (c) => new Color(c).to('oklch').coords.map((v) => v || 0);
// [input, the element's color, the input resolved at that color]
const CASES = [
  ['currentColor', 'oklch(0.7 0.35 150)', (c) => c],
  ['oklch(from currentColor clamp(.2, l, .8) .3 270deg)', 'oklch(0.95 0.05 90)', (c) => `oklch(${Math.min(0.8, Math.max(0.2, lch(c)[0]))} 0.3 270)`], // sh1boot, #9449
  ['oklch(from currentColor 95% c h)', 'oklch(0.6 0.3 250)', (c) => { const [, C, h] = lch(c); return `oklch(0.95 ${C} ${h})`; }],
  ['oklch(from currentColor l calc(c * 3) h / 0.5)', 'oklch(0.65 0.12 200)', (c) => { const [L, C, h] = lch(c); return `oklch(${L} ${C * 3} ${h} / 0.5)`; }],
  ['color-mix(in oklch, currentColor 60%, oklch(0.6 0.3 30))', 'oklch(0.8 0.3 140)', (c) => Color.mix(c, 'oklch(0.6 0.3 30)', 0.4, { space: 'oklch' }).toString()],
  ['color-mix(in oklab, currentColor, white)', 'color(display-p3 0 1 0)', (c) => Color.mix(c, 'white', 0.5, { space: 'oklab' }).toString()],
  ['currentColor', '#3366cc', (c) => c],
  ['currentColor', 'rgb(255 0 0 / 0.4)', (c) => c],
];
const SP = { srgb: 'srgb', 'display-p3': 'p3' };
const want = (c, t) => { const m = new Color(c).toGamut({ space: SP[t], method: 'css' }).to(SP[t]); return [...m.coords, m.alpha]; };
const off = (s, w, t) => { try { const c = new Color(s).to(SP[t]); return Math.max(...[...c.coords, c.alpha].map((v, k) => Math.abs((v ?? 0) - w[k]))) * 255; } catch { return NaN; } };
// fn: true the function, 'current' the class with .gamut-current (the author's word that the input is from currentColor)
const el = (fn, style, inp) => (fn === true ? `style="${style}background: --gamut-fit-screen(${inp})"` : `class="gamut-fit-screen${fn ? ` gamut-${fn}` : ''}" style="${style}--gamut-in: ${inp}; background: var(--gamut-out)"`);
// each case twice a target: the color on the element, and inherited from its parent
const page = (fn, out) => ['srgb', 'display-p3'].map((t) => `<div style="--gamut-target: ${t}">${CASES.map(([inp, col, res], i) => {
  const x = out ? new Color(res(col)).toString() : inp;
  return `<i data-t="${t}" data-i="${i}" ${el(fn, `color: ${col}; `, x)}></i><b style="color: ${col}"><i data-t="${t}" data-i="${i}" ${el(fn, '', x)}></i></b>`; }).join('')}</div>`).join('');
let failed = false;
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  for (const fn of e[0] === 'Chrome' ? [false, true, 'current'] : [false, 'current']) {
    const form = fn === true ? '--gamut-fit-screen()' : fn ? '.gamut-fit-screen.gamut-current' : '.gamut-fit-screen';
    const load = async (out) => { const { browser, page: p } = await open(e), t0 = Date.now(); let ms = Infinity;
      try { await p.setContent(`<!doctype html><style>${css}</style><body>${page(fn, out)}</body>`, { timeout: 60000 }); ms = Date.now() - t0; } catch { /* past 60 s */ }
      return { browser, p, ms }; };
    const { browser, p, ms } = await load(false);
    if (ms === Infinity) { console.log(`${e[0]} ${form}: FAIL: the page did not load in 60 s`); failed = true; await browser.close(); continue; }
    const got = await p.evaluate(() => [...document.querySelectorAll('i')].map((x) => [x.dataset.t, +x.dataset.i, getComputedStyle(x).backgroundColor]));
    const bad = got.filter(([t, i, bg]) => { const [, col, res] = CASES[i]; return !(off(bg, want(res(col), t), t) <= 2); })
      .map(([t, i, bg]) => `${t} ${CASES[i][0]} on ${CASES[i][1]}: ${bg}`);
    // a change of color reaches the output: the first element's color set to the third case's
    const moved = await p.evaluate(() => { const x = document.querySelector('i'), a = getComputedStyle(x).backgroundColor; x.style.color = 'oklch(0.6 0.3 30)'; return [a, getComputedStyle(x).backgroundColor]; });
    if (!(off(moved[1], want('oklch(0.6 0.3 30)', 'srgb'), 'srgb') <= 2)) bad.push(`after color changed: ${moved[1]} (was ${moved[0]})`);
    await browser.close();
    // load times swing from run to run (WebKit's written-out page took 52 to 170 ms on one machine, 2026-10-28): each
    // page loads again, up to three times, while it looks slow, and the fastest of each is compared
    let fast = ms, baseMs = Infinity;
    for (let k = 0; k < 3 && !(k && fast <= 2 * baseMs + 1000); k++) {
      const b = await load(true); baseMs = Math.min(baseMs, b.ms); await b.browser.close();
      if (k && fast > 2 * baseMs + 1000) { const a = await load(false); fast = Math.min(fast, a.ms); await a.browser.close(); } }
    // a machine busier than its cores (another run beside this one) says nothing about load time: the time is printed
    // and not judged (2026-10-29: at load average 34 on 14 cores WebKit took 455 to 561 ms, its bound 402)
    const busy = os.loadavg()[0] > os.cpus().length, base = { ms: baseMs }, slow = !busy && fast > 2 * base.ms + 1000;
    // a baseline that never loaded (past 60 s) judges nothing: that is a failure, not a pass
    if (!Number.isFinite(baseMs) || !Number.isFinite(fast)) bad.push(`the page or its written-out baseline didn't load (${fast} ms, baseline ${baseMs} ms)`);
    const ok = !bad.length && !slow;
    failed ||= !ok;
    console.log(`${e[0]} ${form}: ${ok ? 'PASS' : 'FAIL'}: ${got.length + 1 - bad.length} of ${got.length + 1} within 2/255 of Color.js, loaded in ${fast} ms${busy ? ` (not judged: load average ${os.loadavg()[0].toFixed(0)} on ${os.cpus().length} cores)` : ''} (written out ${base.ms} ms; fastest of up to 3)${bad.length ? `\n  ${bad.slice(0, 4).join('\n  ')}` : ''}`);
  }
}
// a bare currentColor into .gamut-okhsl-from, .gamut-palette-step and their functions gives transparent in Chrome (the gate,
// common.mjs CURRENT): one element loads within three times the same element given the color written out, plus 400 ms
// (ungated, 1.2 s for okhsl-from's class and no load in 10 s for the functions, 2026-11-01)
if (pick(['Chrome', 'WebKit', 'Firefox']).some((e) => e[0] === 'Chrome')) {
  const { browser } = await open(pick(['Chrome']).find((e) => e[0] === 'Chrome'));
  const gated = { 'class okhsl-from': (x) => `<i class="gamut-okhsl-from" style="display:block;--gamut-in:${x};--gamut-okhsl-l:0.9;background:var(--gamut-out)"></i>`,
    'class palette-step': (x) => `<i class="gamut-palette-step" style="display:block;--gamut-in:${x};--gamut-tone:99;background:var(--gamut-out)"></i>`,
    'fn okhsl-from': (x) => `<i style="display:block;background:--gamut-okhsl-from(${x}, none, 0.9)"></i>`,
    'fn palette-step': (x) => `<i style="display:block;background:--gamut-palette-step(${x}, 1, 0, 40)"></i>` };
  const load = async (html) => { const p = await browser.newPage(), t0 = Date.now();
    const ok = await p.setContent(`<style>${css}</style><div style="color:#ff3366">${html}</div>`, { timeout: 10000 }).then(() => p.evaluate(() => getComputedStyle(document.querySelector('i')).backgroundColor)).then(() => true, () => false);
    const ms = Date.now() - t0; await p.close().catch(() => {}); return ok ? ms : Infinity; };
  for (const [k, f] of Object.entries(gated)) { const w = await load(f('#ff3366')), c = await load(f('currentColor')), ok = Number.isFinite(w) && Number.isFinite(c) && c <= 3 * w + 400;   // a page that never loaded is a fail
    if (!ok) failed = true;
    console.log(`Chrome ${k} given currentColor: ${ok ? 'PASS' : 'FAIL'} ${Number.isFinite(c) ? `${c} ms` : 'no load in 10 s'}, written out ${Number.isFinite(w) ? `${w} ms` : 'no load in 10 s'}`); }
  await browser.close();
}
// --gamut-method: ray-trace with currentColor (bare + color-mix()) in all three engines without .gamut-current
// (mapping.mjs rayTrace() computes X = AL + (K * D / hypot(D)) * sw, keeping expanded tokens well under WebKit's 65K cap)
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const { browser, page: p } = await open(e);
  const rtCases = [
    ['currentColor', 'oklch(0.7 0.35 150)', 'oklch(0.7 0.35 150)'],
    ['color-mix(in oklch, currentColor 80%, oklch(0.7 0.35 260))', 'oklch(0.7 0.35 150)', Color.mix('oklch(0.7 0.35 150)', 'oklch(0.7 0.35 260)', 0.2, { space: 'oklch' }).toString()],
  ];
  await p.setContent(`<!doctype html><style>${css}</style><div style="--gamut-method:ray-trace;--gamut-target:srgb">${rtCases.map(([inp, col], i) => `<i data-rt="${i}" class="gamut-fit-screen" style="color:${col};--gamut-in:${inp};background:var(--gamut-out)"></i>`).join('')}</div>`);
  const got = await p.evaluate(() => [...document.querySelectorAll('[data-rt]')].map((x) => getComputedStyle(x).backgroundColor));
  await browser.close();
  const bad = got.filter((bg, i) => {
    const m = new Color(rtCases[i][2]).toGamut({ space: 'srgb', method: 'raytrace' }).to('srgb');
    return !(off(bg, [...m.coords, m.alpha], 'srgb') <= 1);
  });
  if (bad.length) failed = true;
  console.log(`${e[0]} ray-trace currentColor: ${bad.length ? 'FAIL' : 'PASS'}: ${got.length - bad.length} of ${got.length} within 1/255 of Color.js raytrace`);
}
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
