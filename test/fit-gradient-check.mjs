// Checks .gamut-fit-gradient and --gamut-fit-gradient(), mapped gradient stops: 9 stops, each the OkLCh interpolation of --gamut-gradient-from
// and --gamut-gradient-to at t = 0, 1/8 ... 1 with --gamut-gradient-hue's method (css-color-4 §13, premultiplied as §13.4 says), mapped as
// .gamut-fit-screen maps (css-color-4 §14.2.1) to the gamut --gamut-target names on an ancestor. Against Color.js 0.7.1 (range()
// in oklch, then toGamut() with method css), each stop within 2/255 a channel in the target's own channels (in linear light for rec2020, a98-rgb and prophoto-rgb), alpha within
// 2/255: the pairs posted in csswg-drafts #9449 and random pairs (every hue method, some translucent, some with lightness
// 0 or 1), and 20 from an end near white or black at chroma 0.2 to 0.5, where the search's last steps decide a stop, to
// srgb, display-p3, rec2020, a98-rgb and prophoto-rgb. The class in Chrome, WebKit and Firefox; the function where @function parses, and where
// it doesn't, a declaration before the call keeps its value. ONLY=function checks the function alone.
// Usage: node test/fit-gradient-check.mjs [pairs=60]   (SHEET= for another sheet, ONLY=class for a class-only build)
import { readFileSync } from 'node:fs';
import { gradientPairs, TARGETS, want, colorsIn, off, rec2020ReferenceSpace, stopChannels } from './ref/gradient-cases.mjs';
import { pick, open } from './engines.mjs';
import { withFunctions } from './ref/classes.mjs';
const sheet = withFunctions(readFileSync(process.env.SHEET ?? new URL('../dist/mix.css', import.meta.url), 'utf8'));
const N = +(process.argv[2] ?? 60), only = process.env.ONLY;
// At exactly 180 degrees, increasing and decreasing can disagree with
// shorter. An explicit zero chroma can still have a hue. A missing hue
// borrows the other endpoint before choosing the arc.
const PAIRS = gradientPairs(N).concat([
  ['oklch(.5 .1 180)', 'oklch(.4 .1 0)', 'increasing'],
  ['oklch(.5 .1 0)', 'oklch(.4 .1 180)', 'decreasing'],
  ['oklch(.4 0 100)', '#f00', 'increasing'],
  ['oklch(.4 .12 none)', '#f00', 'longer'],
  ['oklch(.4 .12 none)', '#f00', 'decreasing'],
  ['oklch(.5 .1 0)', 'oklch(.4 .1 0)', 'longer'],
]);
const row = (style) => `<i style="display:block;height:2px;${style}"></i>`;
const html = (fn) => TARGETS.map((t) => `<div style="--gamut-target: ${t}">${PAIRS.map(([a, b, h]) => (fn
  ? row(`background-image: linear-gradient(to right, --gamut-fit-gradient(${a}, ${b}, ${h}))`)
  : row(`--gamut-gradient-from: ${a}; --gamut-gradient-to: ${b}; --gamut-gradient-hue: ${h}; background-image: linear-gradient(to right, var(--gamut-gradient-stops))`).replace('<i', '<i class="gamut-fit-gradient"'))).join('')}</div>`).join('');
let fail = 0;
const forms = only === 'class' ? [false] : only === 'function' ? [true] : [false, true];
for (const e of pick()) {
  for (const fn of forms) {
    const { browser, page } = await open(e);
    await page.setContent(`<style>${sheet}</style>${html(fn)}<b id=fallback style="background-image: linear-gradient(red, blue); background-image: linear-gradient(--gamut-fit-gradient(red, blue))"></b>`, { timeout: 120000 });
    const rec2020 = await rec2020ReferenceSpace(page);
    const r = await page.evaluate(() => ({
      fn: [...document.styleSheets[0].cssRules].some(function has(x) { return x.constructor.name === 'CSSFunctionRule' || [...(x.cssRules ?? [])].some(has); }),
      v: [...document.querySelectorAll('i')].map((x) => getComputedStyle(x).backgroundImage),
      defaults: (() => {
        const rows = [...document.querySelectorAll('i.gamut-fit-gradient')];
        const key = '--gamut-gradient-hue';
        const image = el => getComputedStyle(el).backgroundImage;
        const set = value => {
          for (const el of rows) el.style.setProperty(key, value);
          return rows.map(image);
        };
        const single = rows.map(image);
        for (const el of rows) el.style.setProperty(key, el.style.getPropertyValue(key) + ' hue');
        const spelling = rows.filter((el, i) => image(el) !== single[i]).length;
        const explicit = set('shorter');
        const longer = set('longer hue');
        const implicit = set('');
        return { total: rows.length, spelling, changed: longer.some((x, i) => x !== explicit[i]),
          bad: implicit.filter((x, i) => x === 'none' || x !== explicit[i]).length };
      })(),
      fallback: getComputedStyle(document.getElementById('fallback')).backgroundImage }));
    await browser.close();
    const what = `${e[0]} ${fn ? '--gamut-fit-gradient()' : '.gamut-fit-gradient'}`;
    if (!fn) {
      const { total, spelling, changed, bad } = r.defaults;
      if (!changed || spelling || bad || total !== PAIRS.length * TARGETS.length) fail++;
      console.log(`${what}: removing longer hue matches shorter in ${total - bad}/${total} gradients, ${spelling} spelling differences, live change ${changed}`);
    }
    if (fn && !r.fn) {
      const ok = /^linear-gradient\(rgb\(255, 0, 0\), rgb\(0, 0, 255\)\)$/.test(r.fallback);
      if (!ok) fail++;
      console.log(`${what}: ${ok ? 'PRECONDITION_FAILED' : 'FAIL'}: @function doesn't parse; the declaration before the call keeps ${r.fallback}`);
      continue;
    }
    const bad = []; let worst = 0, good = 0;
    r.v.forEach((img, i) => {
      const t = TARGETS[Math.floor(i / PAIRS.length)], p = PAIRS[i % PAIRS.length], stops = colorsIn(img), w = want(p, t);
      if (stops.length !== 9) return bad.push(`${t} ${p.join(' ')}: ${stops.length} stops in ${img.slice(0, 80)}`);
      stops.forEach((s, k) => { const o = off(s, w[k], t, rec2020); worst = Math.max(worst, o || 0);
        if (o <= 2) good++; else bad.push(`${t} ${p.join(' ')} stop ${k}: ${s}, want ${w[k].map((x) => (x * 255).toFixed(1)).join(' ')} (${o.toFixed(2)}/255)`); });
    });
    if (bad.length) fail++;
    console.log(`${what}: ${bad.length ? 'FAIL' : 'PASS'}: ${good} of ${PAIRS.length * TARGETS.length * 9} stops within 2/255, worst ${worst.toFixed(2)}/255${bad.length ? `\n  ${bad.slice(0, 5).join('\n  ')}` : ''}`);
  }
}
// the function maps its stops by the css method, as the class does, whatever --gamut-method an ancestor sets (left
// out, it took the ancestor's: adaptive gave stops 5.66/255 off, a review, 2026-10-28); where @function parses
for (const e of only === 'class' ? [] : pick()) {
  const { browser, page } = await open(e), name = e[0] ?? e.name, o = 'oklch(0.75 0.4 60)';
  await page.setContent(`<style>${sheet}</style>${['css', 'adaptive', 'ray-trace', 'edge-seeker'].map((m) => `<div style="--gamut-target: srgb; --gamut-method: ${m}"><i class="gamut-fit-gradient" style="--gamut-gradient-from: ${o}; --gamut-gradient-to: ${o}; background-image: linear-gradient(var(--gamut-gradient-stops))"></i><b style="background-image: linear-gradient(--gamut-fit-gradient(${o}, ${o}, shorter, srgb))"></b></div>`).join('')}`);
  const { r, fn } = await page.evaluate(() => ({ r: [...document.querySelectorAll('div')].map((d) => [getComputedStyle(d.children[0]).backgroundImage, getComputedStyle(d.children[1]).backgroundImage]),
    fn: [...document.styleSheets[0].cssRules].some(function has(x) { return x.constructor.name === 'CSSFunctionRule' || [...(x.cssRules ?? [])].some(has); }) }));
  // whether @function parses, asked of the sheet: a function that gives no gradient where it parses is a failure
  if (!fn) { console.log(`${name} function under --gamut-method: PRECONDITION_FAILED: @function doesn't parse`); await browser.close(); continue; }
  // The method must leave each form unchanged. Across forms the shipping
  // function contract allows 1e-4 per channel, including alpha.
  const [baseClass, baseFn] = r[0];
  const same = r.filter(([cls, fn]) => {
    if (cls !== baseClass || fn !== baseFn) return false;
    const classStops = colorsIn(cls), fnStops = colorsIn(fn);
    return classStops.length === 9 && fnStops.length === 9 && classStops.every((s, k) =>
      off(fnStops[k], stopChannels(s, 'srgb'), 'srgb') <= 255 * 1e-4);
  }).length;
  if (same !== r.length) fail++;
  console.log(`${name} function under --gamut-method: ${same === r.length ? 'PASS' : 'FAIL'}: ${same} of ${r.length} methods on an ancestor give the class's stops${same === r.length ? '' : `\n  ${r.map(([c, f]) => `${c.slice(0, 70)} | ${f.slice(0, 70)}`).join('\n  ')}`}`);
  await browser.close();
}
process.exit(fail ? 1 : 0);
