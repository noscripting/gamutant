// Holds .gamut-color-mix and syntax.mjs's color-mix() to web-platform-tests: every fuzzy_test_computed_color() case
// of css/css-color/parsing/color-computed-color-mix-function.html, read in Chrome, WebKit and Firefox and compared the
// way WPT compares (css/support/color-testcommon.js: each number within the case's epsilon, 0.01 by default, and the
// text without its numbers equal).
// - compiled: the cases of three or more colors, written as the draft spells them in a sheet and compiled by
//   syntax.mjs (the way a page uses them; calls of one or two colors it leaves to the engine);
// - part: every case's outer call, of one to six colors, given to .gamut-color-mix by syntax.mjs's reader
//   (compile(css, { all: true })), so the part's own mixing meets all of WPT's: each space, hue method, share and
//   missing component; a call in its arguments is left to the engine, as the compiler leaves one;
// - native, the control: the engine's own color-mix() of the same text.
// WPT's tests come from a sparse checkout of web-platform-tests (~/.cache/noscripting-wpt, or
// NOSCRIPTING_WPT), its css/css-color and css/support added on first use.
// Usage: node test/wpt-mix-check.mjs [--list]   (--list also prints the cases the part and the engine both miss)
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pick, open } from './engines.mjs';
import { compile } from '../build/syntax.mjs';

const HOME = process.env.NOSCRIPTING_WPT ?? `${process.env.HOME}/.cache/noscripting-wpt`;
const FILE = `${HOME}/css/css-color/parsing/color-computed-color-mix-function.html`;
if (!existsSync(FILE)) {
  if (!existsSync(`${HOME}/.git`)) {
    execFileSync('git', ['clone', '-q', '--depth', '1', '--filter=blob:none', '--sparse', 'https://github.com/web-platform-tests/wpt', HOME], { stdio: 'inherit' });
    execFileSync('git', ['-C', HOME, 'sparse-checkout', 'set', 'tools', 'resources', 'docs'], { stdio: 'inherit' });
  }
  execFileSync('git', ['-C', HOME, 'sparse-checkout', 'add', 'css/css-color', 'css/support'], { stdio: 'inherit' });
}
const LIST = process.argv.includes('--list');
const wptRev = execFileSync('git', ['-C', HOME, 'log', '-1', '--format=%h %cs'], { encoding: 'utf8' }).trim();
const src = readFileSync(FILE, 'utf8');
// the cases as WPT's own script makes them (some in loops over spaces): its inline script run with a collecting stub
const cases = [];
for (const [, js] of src.matchAll(/<script>([\s\S]*?)<\/script>/g))
  new Function('fuzzy_test_computed_color', js)((spec, want, eps) => cases.push({ spec, want, eps: eps || 0.01 }));
cases.splice(0, cases.length, ...cases.filter((c) => /^color-mix\(/i.test(c.spec) && c.want));

// WPT's fuzzy_compare_colors, as color-testcommon.js writes it
const numbers = (c) => c.split(/( |\(|,)/).map(parseFloat).filter((n) => !isNaN(n));
const text = (c) => c.replace(/[0-9.]/g, '');
const same = (got, want, eps) => { const a = numbers(got), b = numbers(want);
  return a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) <= eps) && text(got) === text(want); };

// the outer call's arguments cut at top-level commas
const top = (spec) => { const inner = spec.slice(spec.indexOf('(') + 1, spec.lastIndexOf(')')), out = ['']; let d = 0;
  for (const ch of inner) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && !d) out.push(''); else out[out.length - 1] += ch; }
  return out.map((s) => s.trim()); };
const count = (spec) => { const a = top(spec); return /^in\s/i.test(a[0]) ? a.length - 1 : a.length; };

// part: each case's inputs, from the compiler's reader
const partCase = (c, i) => { const r = compile(`.p${i} { color: ${c.spec}; }`, { all: true });
  if (r.refused.length) return { refused: r.refused[0].replace(/^[^:]*: /, '') };
  // the compiler's declarations for the outer call (the last suffix: it compiles inner calls first, but leaves an inner
  // call of one or two colors as written only without all, so here every call is compiled; keep the whole rule)
  return { css: r.css }; };
const compiled = cases.map((c, i) => ({ ...c, i, n: count(c.spec) }));
const parts = compiled.map((c) => ({ ...c, ...partCase(c, c.i) }));
const many = compiled.filter((c) => c.n >= 3);
const manyCss = compile(many.map((c) => `.m${c.i} { color: ${c.spec}; }`).join('\n'));

// Known, each skipped by name in the engines named, with its reason:
// - every share 0%: the part's last mix is of two 0% (the total, then the gate), which WebKit 26.4 takes for an invalid
//   color-mix() and Firefox 159 mixes to black (QUIRKS.md Q5); WPT wants the shares' 50/50 steps at alpha 0
const KNOWN = { 'color-mix(in srgb, red 0%, green 0%, blue 0%)': ['WebKit', 'Firefox'] };
// Passes when every compiled case not known passes, and the part is wrong in no case the engine's own color-mix() gets
// right (it mixes two at a time by the engine's own, so it shares the engine's misses there; each count is printed)
let failed = false;
console.log(`WPT ${wptRev}: ${cases.length} color-mix() cases in color-computed-color-mix-function.html, ${many.length} of three or more colors`);
for (const eng of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const { browser, page } = await open(eng);
  // native
  await page.setContent(`<!doctype html><body>${cases.map((c, i) => `<i id="n${i}"></i>`).join('')}</body>`);
  const native = await page.evaluate((specs) => specs.map((s, i) => { const e = document.getElementById(`n${i}`); e.style.color = s; return e.style.color ? getComputedStyle(e).color : null; }), cases.map((c) => c.spec));
  // compiled, three or more colors
  await page.setContent(`<!doctype html><style>${manyCss.css}</style><body>${many.map((c) => `<i class="m${c.i}"></i>`).join('')}</body>`, { timeout: 300000 });
  const gotMany = await page.evaluate((ids) => ids.map((i) => getComputedStyle(document.querySelector(`.m${i}`)).color), many.map((c) => c.i));
  // part, every case, in pages of 40 (each call carries its own copy of the part)
  const gotPart = {};
  const ok = parts.filter((c) => c.css);
  for (let k = 0; k < ok.length; k += 40) {
    const chunk = ok.slice(k, k + 40);
    await page.setContent(`<!doctype html><style>${chunk.map((c) => c.css).join('\n')}</style><body>${chunk.map((c) => `<i class="p${c.i}"></i>`).join('')}</body>`, { timeout: 300000 });
    Object.assign(gotPart, await page.evaluate((ids) => Object.fromEntries(ids.map((i) => [i, getComputedStyle(document.querySelector(`.p${i}`)).color])), chunk.map((c) => c.i)));
  }
  await browser.close();
  const nat = cases.map((c, i) => native[i] !== null && same(native[i], c.want, c.eps));
  const mOk = many.map((c, k) => same(gotMany[k], c.want, c.eps));
  const pOk = parts.map((c) => c.css && same(gotPart[c.i], c.want, c.eps));
  const nMany = many.map((c) => nat[c.i]);
  const pw = parts.filter((c, k) => pOk[k] && !nat[c.i]).length, wp = parts.filter((c, k) => !pOk[k] && nat[c.i]);
  console.log(`${eng[0]}: the part right where the engine's own is wrong: ${pw}; wrong where it is right: ${wp.length}`);
  console.log(`${eng[0]}: compiled ${mOk.filter(Boolean).length} of ${many.length} (native ${nMany.filter(Boolean).length}); part ${pOk.filter(Boolean).length} of ${cases.length}, ${parts.filter((c) => c.refused).length} refused by the reader (native ${nat.filter(Boolean).length} of ${cases.length})`);
  const known = (c) => KNOWN[c.spec]?.includes(eng[0]);
  const bad = [...many.flatMap((c, k) => (mOk[k] || known(c) ? [] : [`compiled ${c.spec}: ${gotMany[k]} want ${c.want}`])),
    ...wp.map((c) => `part, engine right: ${c.spec}: ${c.refused ? `refused: ${c.refused}` : gotPart[c.i]} want ${c.want}`)];
  const skipped = many.filter((c, k) => !mOk[k] && known(c));
  if (skipped.length) console.log(`  known, skipped: ${skipped.map((c) => c.spec).join('; ')}`);
  if (bad.length) { failed = true; for (const b of bad) console.log(`  FAIL ${b}`); }
  if (LIST) for (const c of parts.filter((c, k) => !pOk[k] && !nat[c.i])) console.log(`  part and engine both off: ${c.spec}: ${c.refused ? `refused: ${c.refused}` : gotPart[c.i]} want ${c.want}`);
}
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
