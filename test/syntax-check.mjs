// Checks syntax.mjs: four functions written in a sheet as their drafts spell them, compiled onto gamutant's parts and
// read as the element's computed color in Chrome, WebKit and Firefox.
// - contrast-color() (CSS Color 6 §2) against §2 in JS (contrast-color-check.mjs's winner()): the draft's examples,
//   then random calls.
// - color-mix() of 3 to 6 colors (CSS Color 5 §3), device-cmyk() (§6) and color-hdr() (CSS Color HDR §5): each random
//   call against its class part given the same inputs by hand, on the same page (the parts' own checks hold them to
//   the drafts), and against answers worked here: §6.1's naive conversion, equal and stated shares in srgb, the two
//   ends of a headroom range.
// - a base that is a var() changed after load; several calls on one element (one rule, two rules, one declaration); a
//   call in another's arguments; what is left as written; what is refused; and, as the control, what each engine does
//   with the drafts' calls uncompiled.
// Usage: node test/syntax-check.mjs [random contrast-color cases, 200]
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { launch, pick, runEngines } from './engines.mjs';
import { compile } from '../src/syntax.mjs';
import { makeCubeText } from '../src/modules/lut.mjs';
import { winner, rgba } from './contrast-color-check.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;

const N = +(process.argv[2] ?? (process.env.QUICK ? 50 : 200));
let failed = false;
const say = (ok, line) => { failed ||= !ok; console.log(`${ok ? 'PASS' : 'FAIL'} ${line}`); };
const eachEngine = async (fn) => {
  const runs = await runEngines(pick(), async (e) => {
    const [name] = e, b = await launch(e), p = await b.newPage();
    const lines = []; let bad = false;
    const log = (ok, line) => { bad ||= !ok; lines.push(`${ok ? 'PASS' : 'FAIL'} ${line}`); };
    const note = (line) => lines.push(line);
    try { await fn({ name, b, p, log, note }); } finally { await b.close(); }
    return { bad, lines };
  });
  for (const r of runs) { failed ||= r.bad; for (const l of r.lines) console.log(l); }
};
let seed = 20261117; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const f = (x) => +x.toFixed(4), int = (n) => Math.floor(rnd() * n), one = (list) => list[int(list.length)];
const color = (alpha = 0.15) => { const k = rnd(), a = rnd() < alpha ? ` / ${f(0.2 + 0.8 * rnd())}` : '';
  if (k < 0.6) return `rgb(${[0, 0, 0].map(() => int(256)).join(' ')}${a})`;
  if (k < 0.85) return `oklch(${f(rnd())} ${f(rnd() * 0.3)} ${f(rnd() * 360)}${a})`;
  return `color(display-p3 ${f(rnd())} ${f(rnd())} ${f(rnd())}${a})`; };

// --- contrast-color() -------------------------------------------------------------------------------------------
const spec = 'bisque, darkgoldenrod, olive, sienna, darkgreen, maroon';
const cases = [
  { call: `contrast-color(wheat tbd-bg wcag2(aa), ${spec})`, want: 'darkgreen' },
  { call: `contrast-color(wheat tbd-bg wcag2(5.8), ${spec})`, want: 'maroon' },
  { call: 'contrast-color(wheat tbd-bg wcag2(AA), bisque, darkgoldenrod, olive)', want: 'black' },
  { call: 'contrast-color(wheat tbd-bg wcag2, tan, sienna, var(--myAccent), #d2691e)', want: '#b22222' },
  { call: 'contrast-color(wcag2(large aa) tbd-bg wheat, olive, maroon)', want: 'olive' },          // && : any order
  { call: 'contrast-color(wheat tbd-bg wcag2(aaa), olive, darkgreen, maroon)', want: 'maroon' },
  { call: 'contrast-color(#222 tbd-bg)', want: 'white' }, { call: 'contrast-color(wheat tbd-bg wcag2)', want: 'black' },
  { call: 'contrast-color(rgb(0 0 0 / 0.5) tbd-bg wcag2(4.5), #888, white)', bg: 'rgb(0 0 0 / 0.5)', tries: ['#888', 'white'], target: 4.5 },
];
const LEVELS = [['aa', 4.5], ['aa large', 3], ['large aa', 3], ['aaa', 7], ['AAA large', 4.5]];
while (cases.length < N) {
  const n = int(7), tries = Array.from({ length: n }, () => color()), bg = color(), t = rnd();
  const [word, target] = t < 0.35 ? ['wcag2', undefined] : t < 0.6 ? (([w, r]) => [`wcag2(${w})`, r])(one(LEVELS)) : ((r) => [`wcag2(${r})`, r])(f(1 + 20 * rnd()));
  const headWords = rnd() < 0.5 ? [bg, 'tbd-bg', word] : [word, bg, 'tbd-bg'];
  cases.push({ call: `contrast-color(${headWords.join(' ')}${tries.map((x) => `, ${x}`).join('')})`, bg, tries, target });
}

// --- the other three: a draft call, the class part's inputs for the same thing, and an answer where one is worked --
const twins = [];   // { fn, call, cls, style, want?, on? (the element's own style) }
const naive = ([c, m, y, k]) => [c, m, y].map((v) => 1 - Math.min(1, v * (1 - k) + k));   // CSS Color 5 §6.1
const srgb = (v, a = 1) => `color(srgb ${v.map(f).join(' ')}${a === 1 ? '' : ` / ${f(a)}`})`;
const cmykTwin = (call, v, a) => twins.push({ fn: 'device-cmyk', call, cls: 'gamut-device-cmyk', want: srgb(naive(v), a ?? 1),
  style: `--gamut-cmyk-c: ${v[0]}; --gamut-cmyk-m: ${v[1]}; --gamut-cmyk-y: ${v[2]}; --gamut-cmyk-k: ${v[3]};${a === undefined ? '' : ` --gamut-cmyk-alpha: ${a};`}` });
cmykTwin('device-cmyk(0 81% 81% 30%)', [0, 0.81, 0.81, 0.3]);                 // the draft's example
cmykTwin('device-cmyk(0, 0.5, 1, 0)', [0, 0.5, 1, 0]); cmykTwin('device-cmyk(none 0.2 none 0.1 / 50%)', [0, 0.2, 0, 0.1], 0.5);
for (let i = 0; i < 60; i++) { const v = [0, 0, 0, 0].map(() => f(rnd())), form = int(4), a = f(0.2 + 0.8 * rnd());
  const pct = (x) => `${f(x * 100)}%`;
  cmykTwin(form === 0 ? `device-cmyk(${v.join(' ')})` : form === 1 ? `device-cmyk(${v.map(pct).join(' ')})` : form === 2 ? `device-cmyk(${v.join(', ')})`
    : `device-cmyk(${v[0]} ${pct(v[1])} ${v[2]} ${pct(v[3])} / ${rnd() < 0.5 ? a : pct(a)})`, v, form === 3 ? a : undefined); }

const mixTwin = (space, items, want) => twins.push({ fn: 'color-mix', want, cls: 'gamut-color-mix',
  call: `color-mix(${space ? `in ${space}, ` : ''}${items.map(([c, p, first]) => (p === undefined ? c : first ? `${p}% ${c}` : `${c} ${p}%`)).join(', ')})`,
  style: `--gamut-count: ${items.length};${space ? ` --gamut-space: ${space};` : ''}${items.map(([c, p], i) => ` --gamut-${i + 1}: ${c};${p === undefined ? '' : ` --gamut-pct-${i + 1}: ${p};`}`).join('')}` });
mixTwin('srgb', [['red'], ['lime'], ['blue']], srgb([1 / 3, 1 / 3, 1 / 3]));                       // equal shares
mixTwin('srgb', [['red', 50], ['lime'], ['blue']], srgb([0.5, 0.25, 0.25]));                      // the rest split
mixTwin('srgb', [['red', 20], ['lime', 30], ['blue', 50], ['white', 0]], srgb([0.2, 0.3, 0.5]));
for (let i = 0; i < 60; i++) { const n = 3 + int(4), space = one([undefined, 'srgb', 'oklab', 'oklch', 'oklch longer hue', 'hsl', 'xyz-d65']);
  const items = Array.from({ length: n }, () => [color(0.1), rnd() < 0.5 ? undefined : 1 + int(60), rnd() < 0.3]);
  mixTwin(space, items); }

const hdrTwin = (c1, h1, c2, h2, room, want) => twins.push({ fn: 'color-hdr', want, cls: 'gamut-hdr-color', on: `--gamut-headroom: ${room};`,
  call: `${rnd() < 0.5 ? 'color-hdr' : 'hdr-color'}(${c1}${h1 === undefined ? '' : ` ${h1}`}, ${h2 === undefined ? c2 : rnd() < 0.5 ? `${c2} ${h2}` : `${h2} ${c2}`})`,
  style: `--gamut-1: ${c1}; --gamut-2: ${c2};${h1 === undefined ? '' : ` --gamut-h1: ${h1};`}${h2 === undefined ? '' : ` --gamut-h2: ${h2};`}` });
hdrTwin('color(srgb 0.9 1 0.8)', 0, 'color(srgb 1 1 0.2)', 2, 0, 'color(srgb 0.9 1 0.8)');           // at or under the first headroom
hdrTwin('color(srgb 0.9 1 0.8)', 0, 'color(srgb 1 1 0.2)', 2, 3, 'color(srgb 1 1 0.2)');             // at or over the second
hdrTwin('color(srgb 0.9 1 0.8)', undefined, 'color(srgb 1 1 0.2)', undefined, 5, 'color(srgb 1 1 0.2)');   // headrooms left out: 0 and 1
for (let i = 0; i < 40; i++) { const h1 = f(rnd() * 2), h2 = f(h1 + 0.5 + rnd() * 4), bright = `color(xyz-d65 ${f(rnd() * 8)} ${f(rnd() * 8)} ${f(rnd() * 8)})`;
  hdrTwin(color(0), h1, rnd() < 0.5 ? bright : color(0), h2, f(rnd() * 7)); }

const sheet = `:root { --myAccent: #b22222; }\n${cases.map((c, i) => `.c${i} { color: ${c.call}; }`).join('\n')}
${twins.map((t, i) => `.t${i} { color: ${t.call}; }`).join('\n')}
.live { --bg: wheat; color: contrast-color(var(--bg) tbd-bg wcag2(aa), sienna, darkgreen, khaki); }
.live.dark { --bg: #123; }
.two { color: contrast-color(wheat tbd-bg wcag2(aa), sienna, darkgreen); border: 2px solid contrast-color(#123 tbd-bg wcag2(aa), sienna, khaki); }
.pair-a { color: contrast-color(white tbd-bg wcag2(7), red, navy); }
.pair-b { outline: 2px solid device-cmyk(0 0 1 0); }
.three { background: linear-gradient(contrast-color(wheat tbd-bg wcag2(aa), darkgreen), color-mix(in srgb, red, lime, blue) 50%, device-cmyk(0 1 1 0)); }
.nest { color: contrast-color(color-mix(in srgb, white, white, black) tbd-bg wcag2(aa), device-cmyk(0 0 0 0.4), navy); }
.nest-won { color: contrast-color(black tbd-bg wcag2(aa), device-cmyk(0 0 0 0.2), white); }
.kept { color: contrast-color(wheat); background-color: color-mix(in srgb, red, blue); }
`;

// --- the compiler, with no browser ------------------------------------------------------------------------------
const built = compile(sheet);
const callsWanted = cases.length + twins.length + 1 + 2 + 2 + 3 + 3 + 2;
const sizes = [['contrast-color', cases[0].call], ['color-mix', 'color-mix(in oklch, red 50%, blue, lime)'], ['device-cmyk', 'device-cmyk(0 81% 81% 30%)'], ['color-hdr', 'color-hdr(red 0, color(xyz-d65 2 2 2) 2)']]
  .map(([name, call]) => { const css = compile(`.a { color: ${call}; }`).css; return `${name} ${css.length} (${gzipSync(css).length} gzipped)`; });
say(built.refused.length === 0 && built.calls === callsWanted, `syntax.mjs takes ${built.calls} of ${callsWanted} calls (${Object.entries(built.by).map(([k, v]) => `${k} ${v}`).join(', ')}), none refused${built.refused.length ? ': ' + built.refused[0] : ''}`);
console.log(`     bytes for one call in a sheet: ${sizes.join(', ')}`);
say(/\.kept \{ color: contrast-color\(wheat\); background-color: color-mix\(in srgb, red, blue\); \}/.test(built.css), `contrast-color(wheat) and a color-mix() of two are left as written`);
say(!/tbd-|device-cmyk\(|(color-hdr|hdr-color)\(/i.test(built.css), 'no call the engines lack is left in the output');
const no = [['contrast-color(wheat tbd-fg wcag2, red, blue)', /tbd-fg/], [`contrast-color(wheat tbd-bg wcag2(aa), ${spec}, teal)`, /7 candidates/],
  ['contrast-color(wheat tbd-bg, red, blue)', /no <target-contrast>/], ['contrast-color(wheat tbd-bg wcag2(aa big), red)', /not a <wcag2>/],
  ['contrast-color(wheat wcag2(aa), red)', /neither tbd-bg nor tbd-fg/],
  ['color-mix(in srgb, red, lime, blue, cyan, teal, navy, gold)', /7 colors/], ['color-mix(in srgb, red var(--share), lime, blue)', /at most one written percentage/],
  ['color-mix(in srgb, red 120%, lime, blue)', /outside 0% to 100%/], ['device-cmyk(0 0.5 1)', /3 components/], ['device-cmyk(0 0.5 1 0 / none)', /alpha of none/],
  ['device-cmyk(0, 50%, 1, 0)', /legacy syntax/], ['color-hdr(red 0, blue 1, lime 2)', /3 colors/], ['color-hdr(red 0 1, blue)', /at most one written headroom/]];
const refusedRight = no.filter(([call, why]) => { const r = compile(`a { color: ${call}; }`); return r.refused.length === 1 && why.test(r.refused[0]) && r.css.includes(call) && r.calls === 0; });
say(refusedRight.length === no.length, `${refusedRight.length} of ${no.length} calls outside what the parts do are refused with their reason and left as written${refusedRight.length === no.length ? '' : ': not ' + no.filter((x) => !refusedRight.includes(x)).map((x) => x[0]).join('; ')}`);

// --- the browsers -------------------------------------------------------------------------------------------------
const partsCss = ['color-mix', 'device-cmyk', 'hdr-color'].map((p) => readFileSync(new URL(`../dist/parts/${p}.css`, import.meta.url), 'utf8')).join('\n');
const body = `<b id="canvas" style="background: Canvas"></b>${cases.map((_, i) => `<i class="c${i}"></i>`).join('')}
${twins.map((t, i) => `<u class="t${i}" style="${t.on ?? ''}"></u><s class="${t.cls}" style="${t.on ?? ''} ${t.style} color: var(--gamut-out)"></s>`).join('')}
<i class="live" id="live"></i><i class="two" id="two"></i><i class="pair-a pair-b" id="pair"></i><i class="three" id="three"></i>
<i class="nest" id="nest"></i><i class="nest-won" id="nest-won"></i>`;
const off = (got, want) => { let g; try { g = rgba(got); } catch { return Infinity; } const w = rgba(want);
  return Math.max(...[0, 1, 2].map((k) => Math.abs(g[k] - w[k])) , Math.abs(g[3] - w[3]) / 2) * 255; };
const near = (got, want, by = 1) => off(got, want) <= by;
const DRAFT = { 'contrast-color': 'contrast-color(wheat tbd-bg wcag2(aa), sienna, darkgreen)', 'color-mix': 'color-mix(in srgb, red, lime, blue)',
  'device-cmyk': 'device-cmyk(0 81% 81% 30%)', 'color-hdr': 'color-hdr(red 0, color(xyz-d65 2 2 2) 2)' };
await eachEngine(async ({ name, p, log, note }) => {
  // the control: the drafts' calls, as written
  await p.setContent(`<!doctype html><style>${sheet}</style>${body}`);
  const has = await p.evaluate((d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, CSS.supports('color', v)])), DRAFT);
  const lacks = Object.keys(DRAFT).filter((k) => !has[k]);
  log(!has['contrast-color'] && !has['device-cmyk'] && !has['color-hdr'], `${name}: uncompiled, the engine drops ${lacks.join(', ')}${lacks.length < 4 ? ` and takes ${Object.keys(DRAFT).filter((k) => has[k]).join(', ')}` : ''}`);

  const t0 = Date.now();
  await p.setContent(`<!doctype html><style>${partsCss}\n${built.css}</style>${body}`);
  const got = await p.evaluate(() => [...document.querySelectorAll('i[class^=c]')].map((e) => getComputedStyle(e).color));
  const pairs = await p.evaluate(() => [...document.querySelectorAll('u')].map((e) => [getComputedStyle(e).color, getComputedStyle(e.nextElementSibling).color]));
  const ms = Date.now() - t0;
  const canvas = rgba(await p.evaluate(() => getComputedStyle(document.getElementById('canvas')).backgroundColor));
  const bad = [];
  cases.forEach((c, i) => { const want = c.want ?? winner(c.bg, c.tries, c.target, canvas);
    if (!near(got[i], want)) bad.push(`${c.call} -> ${got[i]}, want ${want}`); });
  log(!bad.length, `${name}: contrast-color(): ${cases.length - bad.length} of ${cases.length} calls give CSS Color 6's winner as the computed color${bad.length ? '\n  ' + bad.slice(0, 4).join('\n  ') : ''}`);
  for (const fn of ['color-mix', 'device-cmyk', 'color-hdr']) {
    const mine = twins.map((t, i) => [t, pairs[i]]).filter(([t]) => t.fn === fn);
    const same = mine.filter(([, [a, z]]) => a === z).length, worked = mine.filter(([t]) => t.want);
    const wrong = mine.filter(([t, [a, z]]) => !near(a, z, 0.01) || (t.want && !near(a, t.want, 0.5)));
    log(!wrong.length, `${name}: ${fn}(): ${mine.length - wrong.length} of ${mine.length} calls match the class part given the same inputs (${same} to the digit) and ${worked.length} worked answers within 0.5/255${
      wrong.length ? '\n  ' + wrong.slice(0, 4).map(([t, [a, z]]) => `${t.call} -> ${a}, the part ${z}${t.want ? ', want ' + t.want : ''}`).join('\n  ') : ''}`);
  }
  note(`     ${name}: ${ms} ms to load ${built.calls} calls and read them`);

  const live = await p.evaluate(() => { const e = document.getElementById('live'), a = getComputedStyle(e).color; e.classList.add('dark');
    const z = getComputedStyle(e).color; e.classList.remove('dark'); e.style.setProperty('--bg', 'gray'); return [a, z, getComputedStyle(e).color]; });
  log(near(live[0], 'darkgreen') && near(live[1], 'khaki') && near(live[2], 'black'),
    `${name}: a var() base followed at run time: wheat ${live[0]}, #123 by a class ${live[1]}, gray by the style attribute ${live[2]} (darkgreen, khaki, black)`);

  const many = await p.evaluate(() => { const cs = (id) => getComputedStyle(document.getElementById(id));
    return { two: [cs('two').color, cs('two').borderTopColor], pair: [cs('pair').color, cs('pair').outlineColor], three: cs('three').backgroundImage, nest: cs('nest').color, won: cs('nest-won').color }; });
  const stops = many.three.match(/(rgba?|color)\([^()]*\)/g) ?? [];
  log(near(many.two[0], 'darkgreen') && near(many.two[1], 'khaki'), `${name}: two calls in one rule: color ${many.two[0]}, border ${many.two[1]} (darkgreen, khaki)`);
  log(near(many.pair[0], 'navy') && near(many.pair[1], 'yellow'), `${name}: two rules on one element, two functions: color ${many.pair[0]}, outline ${many.pair[1]} (navy, yellow)`);
  log(stops.length === 3 && near(stops[0], 'darkgreen') && near(stops[1], 'rgb(85 85 85)') && near(stops[2], 'red'), `${name}: three functions in one declaration: ${many.three} (darkgreen, rgb(85 85 85), red)`);
  log(near(many.nest, 'navy') && near(many.won, 'rgb(204 204 204)'), `${name}: calls in a call's arguments: a color-mix() base and a device-cmyk() candidate give ${many.nest} (navy); the device-cmyk() candidate winning gives ${many.won} (rgb(204 204 204))`);
});

// --- --gamut-fit-screen(): hoisted & deduplicated :root tokens, all 5 targets, live var(), local isolation ---
const FIT_TARGETS = ['srgb', 'display-p3', 'rec2020', 'a98-rgb', 'prophoto-rgb'];
const FIT_COLORS = ['oklch(0.7 0.35 150)', 'oklch(0.6 0.32 30)', 'oklch(0.8897 0.9149 87.53)', 'oklch(0.55 0.05 220)'];
const fitCases = [];
for (const target of FIT_TARGETS) for (const col of FIT_COLORS) {
  fitCases.push({ col, target, method: 'css', call: `--gamut-fit-screen(${col}, ${target}, css)` });
}
const fitSheet = `:root { --brand: oklch(0.7 0.35 150); --brand-fit: --gamut-fit-screen(var(--brand), srgb); }
${fitCases.map((c, i) => `.f${i} { color: ${c.call}; }`).join('\n')}
.f-dup-a { color: --gamut-fit-screen(oklch(0.7 0.35 150), srgb); }
.f-dup-b { background: --gamut-fit-screen(oklch(0.7 0.35 150), srgb, css); border-color: --gamut-fit-screen(oklch(0.7 0.35 150), srgb); }
.f-scr { color: --gamut-fit-screen(oklch(0.7 0.35 150)); }
.f-brand { color: var(--brand-fit); }
.f-local { --lc: oklch(0.7 0.35 150); color: --gamut-fit-screen(var(--lc), srgb); }
.f-local.alt { --lc: oklch(0.6 0.35 30); }
.f-cc { color: oklch(0.7 0.35 150); background: --gamut-fit-screen(currentColor, srgb); }
.f-nest-out { color: contrast-color(--gamut-fit-screen(oklch(0.85 0.3 150), srgb) tbd-bg wcag2(aa), white, black); }
.f-nest-in { color: --gamut-fit-screen(color-mix(in oklch, oklch(0.7 0.35 150), oklch(0.7 0.35 150), oklch(0.7 0.35 150)), srgb); }
`;
const fitBuilt = compile(fitSheet);
const fitNo = [['--gamut-fit-screen()', /empty argument/], ['--gamut-fit-screen(red, srgb, css, extra)', /1 to 3/],
  ['--gamut-fit-screen(red, cmyk)', /not a gamut target/], ['--gamut-fit-screen(red, srgb, nope)', /not a gamut method/],
  ['--gamut-fit-screen(red, )', /empty argument/]];
const fitRefOk = fitNo.every(([call, why]) => { const r = compile(`a { color: ${call}; }`); return r.refused.length === 1 && why.test(r.refused[0]) && r.css.includes(call) && r.calls === 0 && r.hoisted === 0; });
say(fitBuilt.refused.length === 0 && !/--gamut-fit-screen\(/.test(fitBuilt.css) && fitBuilt.deduped >= 3 && fitBuilt.hoisted >= 20 && fitRefOk,
  `--gamut-fit-screen(): ${fitBuilt.calls} calls compiled (${fitBuilt.hoisted} hoisted, ${fitBuilt.deduped} deduped), ${fitNo.length} refusals clean`);
const oneFit = compile('.a { color: --gamut-fit-screen(oklch(0.7 0.35 150)); }').css;
console.log(`     bytes for one --gamut-fit-screen() call: ${oneFit.length} (${gzipSync(oneFit).length} gzipped)`);

const fitPartCss = readFileSync(new URL('../dist/parts/fit-screen.css', import.meta.url), 'utf8');
const fitBody = `${fitCases.map((c, i) => `<div style="--gamut-target:${c.target}"><i class="f${i}"></i><s class="gamut-fit-screen" style="--gamut-in:${c.col};color:var(--gamut-out)"></s></div>`).join('')}
<i class="f-dup-a" id="fda"></i><i class="f-dup-b" id="fdb"></i><i class="f-scr" id="fscr"></i>
<i class="f-brand" id="fbr"></i><i class="f-local" id="floc"></i><i class="f-cc" id="fcc"></i>
<i class="f-nest-out" id="fno"></i><i class="f-nest-in" id="fni"></i>`;
const engineRec = (s) => s.replace(/^color\(rec2020 /, 'color(--rec2020-oetf ');
const spOf = (t) => ({ srgb: 'srgb', 'display-p3': 'p3', rec2020: '--rec2020-oetf', 'a98-rgb': 'a98rgb', 'prophoto-rgb': 'prophoto' }[t]);
const diff255 = (a, b, sp) => { const ca = new Color(engineRec(a)).to(sp).coords, cb = new Color(engineRec(b)).to(sp).coords;
  return Math.max(...ca.map((v, j) => Math.abs(v - cb[j]))) * 255; };

await eachEngine(async ({ name, p, log }) => {
  await p.setContent(`<!doctype html><style>${fitPartCss}\n${fitBuilt.css}</style>${fitBody}`);
  const got = await p.evaluate(() => ({
    pairs: [...document.querySelectorAll('div > i')].map((e) => [getComputedStyle(e).color, getComputedStyle(e.nextElementSibling).color]),
    dup: [getComputedStyle(document.getElementById('fda')).color, getComputedStyle(document.getElementById('fdb')).backgroundColor, getComputedStyle(document.getElementById('fdb')).borderTopColor],
    scr: getComputedStyle(document.getElementById('fscr')).color,
    p3: matchMedia('(color-gamut: p3)').matches,
    brand0: getComputedStyle(document.getElementById('fbr')).color,
    cc: getComputedStyle(document.getElementById('fcc')).backgroundColor,
    no: getComputedStyle(document.getElementById('fno')).color,
    ni: getComputedStyle(document.getElementById('fni')).color,
  }));
  const bad = [];
  fitCases.forEach((c, i) => {
    const [a, z] = got.pairs[i];
    const d = diff255(a, z, spOf(c.target));
    if (!(d <= 2)) bad.push(`${c.target}/${c.method}: ${d.toFixed(2)}/255 (${a} vs ${z})`);
  });
  log(!bad.length, `${name}: --gamut-fit-screen(): ${fitCases.length - bad.length} of ${fitCases.length} target x color calls match .gamut-fit-screen within 2/255${bad.length ? ': ' + bad.slice(0, 3).join('; ') : ''}`);
  const scrWant = new Color('oklch(0.7 0.35 150)').toGamut({ space: got.p3 ? 'p3' : 'srgb', method: 'css' }).to(got.p3 ? 'p3' : 'srgb').toString();
  const scrD = diff255(got.scr, scrWant, got.p3 ? 'p3' : 'srgb');
  const ccWant = new Color('oklch(0.7 0.35 150)').toGamut({ space: 'srgb', method: 'css' }).to('srgb').toString();
  const ccD = diff255(got.cc, ccWant, 'srgb');
  const niD = diff255(got.ni, ccWant, 'srgb');
  log(got.dup[0] === got.dup[1] && got.dup[1] === got.dup[2] && scrD <= 2 && ccD <= 2 && niD <= 2 && near(got.no, 'black'),
    `${name}: --gamut-fit-screen() dedup, screen (${got.p3 ? 'p3' : 'srgb'} ${scrD.toFixed(2)}/255), currentColor (${ccD.toFixed(2)}/255) and nested calls pass`);

  const dyn = await p.evaluate(() => {
    document.documentElement.style.setProperty('--brand', 'oklch(0.6 0.35 30)');
    const brand1 = getComputedStyle(document.getElementById('fbr')).color;
    const loc = document.getElementById('floc');
    const loc0 = getComputedStyle(loc).color;
    loc.classList.add('alt');
    const loc1 = getComputedStyle(loc).color;
    loc.style.setProperty('--lc', 'oklch(0.5 0.3 260)');
    const loc2 = getComputedStyle(loc).color;
    return { brand1, loc0, loc1, loc2 };
  });
  const dB1 = diff255(dyn.brand1, new Color('oklch(0.6 0.35 30)').toGamut({ space: 'srgb', method: 'css' }).to('srgb').toString(), 'srgb');
  const dL0 = diff255(dyn.loc0, ccWant, 'srgb');
  const dL1 = diff255(dyn.loc1, new Color('oklch(0.6 0.35 30)').toGamut({ space: 'srgb', method: 'css' }).to('srgb').toString(), 'srgb');
  const dL2 = diff255(dyn.loc2, new Color('oklch(0.5 0.3 260)').toGamut({ space: 'srgb', method: 'css' }).to('srgb').toString(), 'srgb');
  log(dB1 <= 2 && dL0 <= 2 && dL1 <= 2 && dL2 <= 2, `${name}: :root var(--brand) live (${dB1.toFixed(2)}/255) and local var(--lc) isolation (${Math.max(dL0, dL1, dL2).toFixed(2)}/255)`);
});

// --- --gamut-readable-text(), --gamut-palette-step(), --gamut-color-mix(), --gamut-fit-gradient() ---------------
const rtCases = [
  { call: '--gamut-readable-text(#1a73e8)', style: '--gamut-bg: #1a73e8;' },
  { call: '--gamut-readable-text(#1a73e8, 7)', style: '--gamut-bg: #1a73e8; --gamut-ratio: 7;' },
  { call: '--gamut-readable-text(#f5f5f5, 4.5, #1a73e8)', style: '--gamut-bg: #f5f5f5; --gamut-ratio: 4.5; --gamut-readable-from: #1a73e8;' },
  { call: '--gamut-readable-text(#222, 4.5, #88c0d0, #ffffff)', style: '--gamut-bg: #222; --gamut-ratio: 4.5; --gamut-readable-from: #88c0d0; --gamut-readable-to: #ffffff;' },
  { call: '--gamut-readable-text(wheat, 3, none, #003300)', style: '--gamut-bg: wheat; --gamut-ratio: 3; --gamut-readable-to: #003300;' },
  { call: '--gamut-readable-text(oklch(0.7 0.25 145), 4.5)', style: '--gamut-bg: oklch(0.7 0.25 145); --gamut-ratio: 4.5;' },
  { call: '--gamut-readable-text(color(display-p3 0.5569 0.6824 0.0824), 4.5)', style: '--gamut-bg: color(display-p3 0.5569 0.6824 0.0824); --gamut-ratio: 4.5;' },
  { call: '--gamut-readable-text(rgb(120 120 120), 4.5, rgb(140 90 40))', style: '--gamut-bg: rgb(120 120 120); --gamut-ratio: 4.5; --gamut-readable-from: rgb(140 90 40);' },
];
const palCases = [
  { call: '--gamut-palette-step(#1a73e8, 1, none, 95)', seed: '#1a73e8', style: '--gamut-chroma-scale: 1; --gamut-tone: 95;' },
  { call: '--gamut-palette-step(#1a73e8, 1, none, 80)', seed: '#1a73e8', style: '--gamut-chroma-scale: 1; --gamut-tone: 80;' },
  { call: '--gamut-palette-step(#1a73e8, 1, none, 40)', seed: '#1a73e8', style: '--gamut-chroma-scale: 1; --gamut-tone: 40;' },
  { call: '--gamut-palette-step(#1a73e8, 1, none, 10)', seed: '#1a73e8', style: '--gamut-chroma-scale: 1; --gamut-tone: 10;' },
  { call: '--gamut-palette-step(#1a73e8, 0.5, 0.5)', seed: '#1a73e8', style: '--gamut-chroma-scale: 0.5; --gamut-step: 0.5;' },
  { call: '--gamut-palette-step(#fe0003, 1, none, 53)', seed: '#fe0003', style: '--gamut-chroma-scale: 1; --gamut-tone: 53;' },
  { call: '--gamut-palette-step(#ffff00, 1, none, 99)', seed: '#ffff00', style: '--gamut-chroma-scale: 1; --gamut-tone: 99;' },
  { call: '--gamut-palette-step(#1a73e8, 1, none, 99)', seed: '#1a73e8', style: '--gamut-chroma-scale: 1; --gamut-tone: 99;' },
  { call: '--gamut-palette-step(oklch(0.65 0.25 140), 0.8, none, 30)', seed: 'oklch(0.65 0.25 140)', style: '--gamut-chroma-scale: 0.8; --gamut-tone: 30;' },
  { call: '--gamut-palette-step(#808080, 1, none, 50)', seed: '#808080', style: '--gamut-chroma-scale: 1; --gamut-tone: 50;' },
];
const gMixCases = [
  { call: '--gamut-color-mix(paint, #002185, none, #fcd200, none)', cls: 'gamut-color-mix gamut-mix-paint', style: '--gamut-count: 2; --gamut-1: #002185; --gamut-2: #fcd200;' },
  { call: '--gamut-color-mix(paint, blue, 40, yellow, 60)', cls: 'gamut-color-mix gamut-mix-paint', style: '--gamut-count: 2; --gamut-1: blue; --gamut-pct-1: 40; --gamut-2: yellow; --gamut-pct-2: 60;' },
  { call: '--gamut-color-mix(paint, #ff2702, 30%, #002185, 70%)', cls: 'gamut-color-mix gamut-mix-paint', style: '--gamut-count: 2; --gamut-1: #ff2702; --gamut-pct-1: 30; --gamut-2: #002185; --gamut-pct-2: 70;' },
  { call: '--gamut-color-mix(paint, #002185, 40)', cls: 'gamut-color-mix gamut-mix-paint', style: '--gamut-count: 1; --gamut-1: #002185; --gamut-pct-1: 40;' },
  { call: '--gamut-color-mix(paint, blue, none, yellow, none, red, none)', cls: 'gamut-color-mix gamut-mix-paint', style: '--gamut-count: 3; --gamut-1: blue; --gamut-2: yellow; --gamut-3: red;' },
  { call: '--gamut-color-mix(oklch, red, 20, lime, 30, blue, 50)', cls: 'gamut-color-mix', style: '--gamut-count: 3; --gamut-space: oklch; --gamut-1: red; --gamut-pct-1: 20; --gamut-2: lime; --gamut-pct-2: 30; --gamut-3: blue; --gamut-pct-3: 50;' },
  { call: '--gamut-color-mix(oklch longer hue, #ff0088, none, #00ccff, none, #ffee00)', cls: 'gamut-color-mix', style: '--gamut-count: 3; --gamut-space: oklch longer hue; --gamut-1: #ff0088; --gamut-2: #00ccff; --gamut-3: #ffee00;' },
  { call: '--gamut-color-mix(srgb, red, none, lime, none, blue, none, white, 0)', cls: 'gamut-color-mix', style: '--gamut-count: 4; --gamut-space: srgb; --gamut-1: red; --gamut-2: lime; --gamut-3: blue; --gamut-4: white; --gamut-pct-4: 0;' },
];
const gradCases = [
  { from: 'oklch(90% 0.4 250)', to: 'oklch(40% 0.1 20)', hue: 'shorter hue', target: 'srgb' },
  { from: 'oklch(50% 0.16 0)', to: 'oklch(50% 0.16 180)', hue: 'longer hue', target: 'srgb' },
  { from: '#ff0000', to: 'oklch(0.7 0.37 145)', hue: 'increasing hue', target: 'display-p3' },
  { from: 'oklch(0.85 0.32 140)', to: 'oklch(0.55 0.3 290)', hue: 'decreasing hue', target: 'rec2020' },
  { from: 'oklch(0.8 0.35 90 / 0.6)', to: 'oklch(0.4 0.25 320 / 0.9)', hue: 'shorter hue', target: 'a98-rgb' },
  { from: 'white', to: 'oklch(0.6 0.32 150)', hue: 'longer hue', target: 'prophoto-rgb' },
];
const slowSheet = `:root {
  --seed: #1a73e8;
  --rt-root: --gamut-readable-text(var(--seed), 4.5);
  --pal-root: --gamut-palette-step(var(--seed), 1, none, 40);
  --paint-root: --gamut-color-mix(paint, var(--seed), none, #fcd200, none);
}
${rtCases.map((c, i) => `.rt${i} { color: ${c.call}; }`).join('\n')}
${palCases.map((c, i) => `.pl${i} { color: ${c.call}; }`).join('\n')}
${gMixCases.map((c, i) => `.gm${i} { color: ${c.call}; }`).join('\n')}
${gradCases.map((c, i) => `.gr${i} { background-image: linear-gradient(to right, --gamut-fit-gradient(${c.from}, ${c.to}, ${c.hue}, ${c.target})); }`).join('\n')}
.rt-dup { color: --gamut-readable-text(#1a73e8); }
.pl-dup { color: --gamut-palette-step(#1a73e8, 1, none, 40); }
.gm-dup { color: --gamut-color-mix(paint, #002185, none, #fcd200, none); }
.gr-dup { background-image: linear-gradient(to right, --gamut-fit-gradient(oklch(90% 0.4 250), oklch(40% 0.1 20), shorter, srgb)); }
.pl-sib { color: --gamut-palette-step(#1a73e8, 1); }
.slow-root-rt { color: var(--rt-root); }
.slow-root-pal { color: var(--pal-root); }
.slow-root-paint { color: var(--paint-root); }
.slow-local { --bg: #112233; color: --gamut-readable-text(var(--bg), 4.5); background: --gamut-palette-step(var(--bg), 1, none, 80); }
.slow-local.alt { --bg: #eef2ff; }
.slow-pipe { color: --gamut-readable-text(--gamut-palette-step(#1a73e8, 1, none, 40), 4.5); background: --gamut-fit-screen(--gamut-color-mix(paint, #002185, none, #fcd200, none), srgb); }
`;
const slowBuilt = compile(slowSheet);
const slowNo = [
  ['--gamut-readable-text()', /empty argument/],
  ['--gamut-readable-text(red, 4.5, white, black, extra)', /1 to 4/],
  ['--gamut-palette-step()', /empty argument/],
  ['--gamut-palette-step(red, 1, 0, 50, extra)', /1 to 4/],
  ['--gamut-color-mix(oklch)', /takes a space and 1 to 6 colors/],
  ['--gamut-color-mix(paint, red, 120%, blue)', /outside 0% to 100%/],
  ['--gamut-fit-gradient(red)', /2 to 4/],
  ['--gamut-fit-gradient(red, blue, zigzag)', /not a hue interpolation method/],
  ['--gamut-fit-gradient(red, blue, shorter, cmyk)', /not a gamut target/],
];
const slowRefOk = slowNo.every(([call, why]) => { const r = compile(`a { color: ${call}; }`); return r.refused.length === 1 && why.test(r.refused[0]) && r.css.includes(call) && r.calls === 0; });
say(slowBuilt.refused.length === 0 && !/--gamut-(readable-text|palette-step|color-mix|fit-gradient)\(/.test(slowBuilt.css) && slowBuilt.deduped >= 6 && slowBuilt.hoisted >= 35 && slowRefOk,
  `slow parts (--gamut-readable-text, --gamut-palette-step, --gamut-color-mix, --gamut-fit-gradient): ${slowBuilt.calls} calls (${slowBuilt.hoisted} hoisted, ${slowBuilt.deduped} deduped), ${slowNo.length} refusals clean`);
const slowSizes = [
  ['--gamut-readable-text', '--gamut-readable-text(#1a73e8, 4.5)'],
  ['--gamut-palette-step', '--gamut-palette-step(#1a73e8, 1, none, 40)'],
  ['--gamut-color-mix(paint)', '--gamut-color-mix(paint, #002185, none, #fcd200, none)'],
  ['--gamut-fit-gradient', 'linear-gradient(to right, --gamut-fit-gradient(oklch(90% 0.4 250), oklch(40% 0.1 20), shorter, srgb))'],
].map(([label, expr]) => { const css = compile(`.a { background: ${expr}; }`).css; return `${label} ${css.length} (${gzipSync(css).length} gz)`; });
console.log(`     bytes for one call: ${slowSizes.join(', ')}`);

const slowPartsCss = ['readable-text', 'palette-step', 'color-mix', 'fit-gradient']
  .map((p) => readFileSync(new URL(`../dist/parts/${p}.css`, import.meta.url), 'utf8')).join('\n');
const slowBody = `
${rtCases.map((c, i) => `<div class="rt-pair"><i class="rt${i}"></i><s class="gamut-readable-text" style="${c.style} color: var(--gamut-text)"></s></div>`).join('')}
${palCases.map((c, i) => `<div class="pl-pair" style="--gamut-in: ${c.seed}"><i class="pl${i}"></i><s class="gamut-palette-step" style="${c.style} color: var(--gamut-out)"></s></div>`).join('')}
${gMixCases.map((c, i) => `<div class="gm-pair"><i class="gm${i}"></i><s class="${c.cls}" style="${c.style} color: var(--gamut-out)"></s></div>`).join('')}
${gradCases.map((c, i) => `<div class="gr-pair" style="--gamut-target: ${c.target}"><i class="gr${i}"></i><s class="gamut-fit-gradient" style="--gamut-gradient-from: ${c.from}; --gamut-gradient-to: ${c.to}; --gamut-gradient-hue: ${c.hue}; background-image: linear-gradient(to right, var(--gamut-gradient-stops))"></s></div>`).join('')}
<div id="sib-c">${Array.from({ length: 4 }, () => `<i class="pl-sib"></i>`).join('')}</div>
<div id="sib-r" style="--gamut-in: #1a73e8; --gamut-chroma-scale: 1">${Array.from({ length: 4 }, () => `<s class="gamut-palette-step" style="color: var(--gamut-out)"></s>`).join('')}</div>
<i class="rt-dup" id="s-rtd"></i><i class="pl-dup" id="s-pld"></i><i class="gm-dup" id="s-gmd"></i><i class="gr-dup" id="s-grd"></i>
<i class="slow-root-rt" id="s-rrt"></i><i class="slow-root-pal" id="s-rpl"></i><i class="slow-root-paint" id="s-rpa"></i>
<i class="slow-local" id="s-loc"></i><i class="slow-pipe" id="s-pipe"></i>`;
const colorsIn = (text) => { const out = [], re = /\b(rgba?|oklch|oklab|lab|lch|color)\(/g; let m;
  while ((m = re.exec(text))) { let d = 0, j = m.index + m[0].length - 1;
    for (; j < text.length; j++) { if (text[j] === '(') d++; else if (text[j] === ')' && --d === 0) break; }
    out.push(text.slice(m.index, j + 1)); re.lastIndex = j + 1; }
  return out; };

await eachEngine(async ({ name, p, log }) => {
  await p.setContent(`<!doctype html><style>${slowPartsCss}\n${slowBuilt.css}</style>${slowBody}`);
  const got = await p.evaluate(() => ({
    rt: [...document.querySelectorAll('.rt-pair')].map((d) => [getComputedStyle(d.children[0]).color, getComputedStyle(d.children[1]).color]),
    pl: [...document.querySelectorAll('.pl-pair')].map((d) => [getComputedStyle(d.children[0]).color, getComputedStyle(d.children[1]).color]),
    gm: [...document.querySelectorAll('.gm-pair')].map((d) => [getComputedStyle(d.children[0]).color, getComputedStyle(d.children[1]).color]),
    gr: [...document.querySelectorAll('.gr-pair')].map((d) => [getComputedStyle(d.children[0]).backgroundImage, getComputedStyle(d.children[1]).backgroundImage]),
    sibC: [...document.querySelectorAll('#sib-c > i')].map((e) => getComputedStyle(e).color),
    sibR: [...document.querySelectorAll('#sib-r > s')].map((e) => getComputedStyle(e).color),
    dups: [getComputedStyle(document.getElementById('s-rtd')).color, getComputedStyle(document.getElementById('s-pld')).color,
      getComputedStyle(document.getElementById('s-gmd')).color, getComputedStyle(document.getElementById('s-grd')).backgroundImage],
    pipe: [getComputedStyle(document.getElementById('s-pipe')).color, getComputedStyle(document.getElementById('s-pipe')).backgroundColor],
    root0: [getComputedStyle(document.getElementById('s-rrt')).color, getComputedStyle(document.getElementById('s-rpl')).color, getComputedStyle(document.getElementById('s-rpa')).color],
  }));
  const rtBad = got.rt.map(([a, z], i) => [i, off(a, z), a, z]).filter(([, d]) => !(d <= 0.1));
  log(!rtBad.length, `${name}: --gamut-readable-text(): ${rtCases.length - rtBad.length} of ${rtCases.length} match .gamut-readable-text within 0.1/255${rtBad.length ? ': ' + rtBad.slice(0, 2).map(([i, d, a, z]) => `#${i} ${d.toFixed(2)} (${a} vs ${z})`).join('; ') : ''}`);
  const plBad = got.pl.map(([a, z], i) => [i, off(a, z), a, z]).filter(([, d]) => !(d <= 0.1));
  const sibBad = got.sibC.map((a, i) => [i, off(a, got.sibR[i]), a, got.sibR[i]]).filter(([, d]) => !(d <= 0.1));
  log(!plBad.length && !sibBad.length, `${name}: --gamut-palette-step(): ${palCases.length - plBad.length}/${palCases.length} toned (incl. #ffff00 tone 99) + ${4 - sibBad.length}/4 sibling steps match .gamut-palette-step within 0.1/255${plBad.length || sibBad.length ? ': ' + [...plBad, ...sibBad].slice(0, 2).map(([i, d, a, z]) => `#${i} ${d.toFixed(2)} (${a} vs ${z})`).join('; ') : ''}`);
  const gmBad = got.gm.map(([a, z], i) => [i, off(a, z), a, z]).filter(([, d]) => !(d <= 0.1));
  log(!gmBad.length, `${name}: --gamut-color-mix(): ${gMixCases.length - gmBad.length} of ${gMixCases.length} (paint + light) match .gamut-color-mix within 0.1/255${gmBad.length ? ': ' + gmBad.slice(0, 2).map(([i, d, a, z]) => `#${i} ${d.toFixed(2)} (${a} vs ${z})`).join('; ') : ''}`);
  // the compiled call maps each of its 5 stops by .gamut-fit-screen (the exact css method); the class solves each stop
  // to the just noticeable difference, so it is held to S2's own bar against it, 2/255 a channel
  const grBad = [];
  gradCases.forEach((c, i) => {
    const csA = colorsIn(got.gr[i][0]), csB = colorsIn(got.gr[i][1]);
    if (csA.length !== 5 || csB.length !== 5) { grBad.push(`#${i} stops ${csA.length}/${csB.length}`); return; }
    const maxD = Math.max(...csA.map((a, k) => diff255(a, csB[k], spOf(c.target))));
    if (!(maxD <= 2)) grBad.push(`#${i} ${c.target}/${c.hue} ${maxD.toFixed(2)}/255`);
  });
  log(!grBad.length, `${name}: --gamut-fit-gradient(): ${gradCases.length - grBad.length} of ${gradCases.length} gradients (30 stops) match .gamut-fit-gradient within 2/255 (S2)${grBad.length ? ': ' + grBad.slice(0, 3).join('; ') : ''}`);
  const dedupOk = got.dups[0] === got.rt[0][0] && got.dups[1] === got.pl[2][0] && got.dups[2] === got.gm[0][0] && got.dups[3] === got.gr[0][0];
  const pipeContrast = new Color(got.pl[2][0]).contrast(new Color(got.pipe[0]), 'WCAG21');
  const pipeOk = pipeContrast >= 4.49 && off(got.pipe[1], got.gm[0][0]) <= 2;
  const dyn = await p.evaluate(() => {
    document.documentElement.style.setProperty('--seed', '#ffcc00');
    const root1 = [getComputedStyle(document.getElementById('s-rrt')).color, getComputedStyle(document.getElementById('s-rpl')).color, getComputedStyle(document.getElementById('s-rpa')).color];
    const loc = document.getElementById('s-loc');
    const loc0 = [getComputedStyle(loc).color, getComputedStyle(loc).backgroundColor];
    loc.classList.add('alt');
    const loc1 = [getComputedStyle(loc).color, getComputedStyle(loc).backgroundColor];
    return { root1, loc0, loc1 };
  });
  const liveOk = dyn.root1[0] !== got.root0[0] && dyn.root1[1] !== got.root0[1] && dyn.root1[2] !== got.root0[2]
    && dyn.loc0[0] !== dyn.loc1[0] && dyn.loc0[1] !== dyn.loc1[1];
  let p3Ok = true;
  if (name === 'Chrome') {
    await p.emulateMedia({ colorGamut: 'p3' });
    const p3Pair = await p.evaluate(() => { const d = document.querySelectorAll('.rt-pair')[6]; return [getComputedStyle(d.children[0]).color, getComputedStyle(d.children[1]).color]; });
    p3Ok = off(p3Pair[0], p3Pair[1]) <= 0.1;
  }
  log(dedupOk && pipeOk && liveOk && p3Ok, `${name}: slow parts dedup=${dedupOk}, nested pipeline (WCAG ${pipeContrast.toFixed(2)}:1)=${pipeOk}, live=${liveOk}${name === 'Chrome' ? `, P3 @media=${p3Ok}` : ''}`);
});

// --- Universal cross-engine --gamut-*() compilation (all remaining single-value parts) ---------------------------
const univCases = [
  { name: 'screen-edge', call: '--gamut-screen-edge(oklch(0.7 0.3 250), 0.8, display-p3)', cls: 'gamut-screen-edge', target: 'display-p3', style: '--gamut-in: oklch(0.7 0.3 250); --gamut-rel: 0.8;', out: '--gamut-out' },
  { name: 'alpha', call: '--gamut-alpha(teal, 0.45)', cls: 'gamut-alpha', style: '--gamut-in: teal; --gamut-alpha-value: 0.45;', out: '--gamut-out' },
  { name: 'contrast-color', call: '--gamut-contrast-color(#fdf6e3, 4.5, #cb4b16, #268bd2)', cls: 'gamut-contrast-color', style: '--gamut-bg: #fdf6e3; --gamut-ratio: 4.5; --gamut-try-1: #cb4b16; --gamut-try-2: #268bd2;', out: '--gamut-text' },
  { name: 'color-interpolate', call: '--gamut-color-interpolate(oklab, 0.4, #e11d48, 0, #f59e0b, 0.5, #16a34a, 1)', cls: 'gamut-color-interpolate', style: '--gamut-space: oklab; --gamut-t: 0.4; --gamut-stops: 3; --gamut-1: #e11d48; --gamut-at-1: 0; --gamut-2: #f59e0b; --gamut-at-2: 0.5; --gamut-3: #16a34a; --gamut-at-3: 1;', out: '--gamut-out' },
  { name: 'color-layers', call: '--gamut-color-layers(rgb(0 0 255 / 0.5), gold)', cls: 'gamut-color-layers', style: '--gamut-1: rgb(0 0 255 / 0.5); --gamut-2: gold;', out: '--gamut-out' },
  { name: 'okhsl', call: '--gamut-okhsl(260, 0.9, 0.6)', cls: 'gamut-okhsl', target: 'display-p3', style: '--gamut-okhsl-h: 260; --gamut-okhsl-s: 0.9; --gamut-okhsl-l: 0.6;', out: '--gamut-out' },
  { name: 'okhsl-from', call: '--gamut-okhsl-from(#ff3366, none, 0.85)', cls: 'gamut-okhsl-from', style: '--gamut-in: #ff3366; --gamut-okhsl-l: 0.85;', out: '--gamut-out' },
  { name: 'okhsv', call: '--gamut-okhsv(145, 0.85, 0.75)', cls: 'gamut-okhsv', style: '--gamut-okhsv-h: 145; --gamut-okhsv-s: 0.85; --gamut-okhsv-v: 0.75;', out: '--gamut-out' },
  { name: 'device-cmyk', call: '--gamut-device-cmyk(0.1, 0.5, 0.9, 0.1)', cls: 'gamut-device-cmyk', style: '--gamut-cmyk-c: 0.1; --gamut-cmyk-m: 0.5; --gamut-cmyk-y: 0.9; --gamut-cmyk-k: 0.1;', out: '--gamut-out' },
  { name: 'icc-cmyk', call: '--gamut-icc-cmyk(0.2, 0.65, 0.85, 0.1)', cls: 'gamut-icc-cmyk', style: '--gamut-cmyk-c: 0.2; --gamut-cmyk-m: 0.65; --gamut-cmyk-y: 0.85; --gamut-cmyk-k: 0.1;', out: '--gamut-out' },
  { name: 'rec2100-pq', call: '--gamut-rec2100-pq(0.55, 0.5, 0.4)', cls: 'gamut-rec2100-pq', style: '--gamut-rec2100-r: 0.55; --gamut-rec2100-g: 0.5; --gamut-rec2100-b: 0.4;', out: '--gamut-out' },
  { name: 'rec2100-hlg', call: '--gamut-rec2100-hlg(0.5, 0.4, 0.3)', cls: 'gamut-rec2100-hlg', style: '--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3;', out: '--gamut-out' },
  { name: 'rec2100-linear', call: '--gamut-rec2100-linear(0.5, 0.4, 0.3)', cls: 'gamut-rec2100-linear', style: '--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3;', out: '--gamut-out' },
  { name: 'jzazbz', call: '--gamut-jzazbz(0.1, 0.01, -0.02)', cls: 'gamut-jzazbz', style: '--gamut-jzazbz-jz: 0.1; --gamut-jzazbz-az: 0.01; --gamut-jzazbz-bz: -0.02;', out: '--gamut-out' },
  { name: 'jzczhz', call: '--gamut-jzczhz(0.12, 0.03, 210)', cls: 'gamut-jzczhz', style: '--gamut-jzczhz-jz: 0.12; --gamut-jzczhz-cz: 0.03; --gamut-jzczhz-hz: 210;', out: '--gamut-out' },
  { name: 'ictcp', call: '--gamut-ictcp(0.4, 0.02, -0.03)', cls: 'gamut-ictcp', style: '--gamut-ictcp-i: 0.4; --gamut-ictcp-ct: 0.02; --gamut-ictcp-cp: -0.03;', out: '--gamut-out' },
  { name: 'hdr-color', call: '--gamut-hdr-color(color(display-p3 1 1 0.33), 0.5, color(xyz-d65 18.6 21.5 7.8), 4, 2)', cls: 'gamut-hdr-color', style: '--gamut-1: color(display-p3 1 1 0.33); --gamut-h1: 0.5; --gamut-2: color(xyz-d65 18.6 21.5 7.8); --gamut-h2: 4; --gamut-headroom: 2;', out: '--gamut-out' },
  { name: 'bt2390-pq', call: '--gamut-bt2390-pq(0.75, 1000, 203)', cls: 'gamut-bt2390-pq', style: '--gamut-pq-signal: 0.75; --gamut-pq-master: 1000; --gamut-pq-display: 203;', out: '--gamut-pq-out', num: true },
  { name: 'minde-3d', call: '--gamut-minde-3d(oklch(0.75 0.4 60), 1)', cls: 'gamut-minde-3d', style: '--gamut-in: oklch(0.75 0.4 60); --gamut-wl: 1;', out: '--gamut-out' },
  { name: 'ciede2000-fit', call: '--gamut-ciede2000-fit(lch(55 110 40))', cls: 'gamut-ciede2000-fit', style: '--gamut-in: lch(55 110 40);', out: '--gamut-out' },
  { name: 'cam16-fit', call: '--gamut-cam16-fit(oklch(0.7 0.35 150))', cls: 'gamut-cam16-fit', style: '--gamut-in: oklch(0.7 0.35 150);', out: '--gamut-out' },
  { name: 'hdr-tone', call: '--gamut-hdr-tone(color(srgb-linear 2.5 0.9 0.3), aces, 2, display-p3)', cls: 'gamut-hdr-tone gamut-hdr-aces gamut-hdr-target-p3', style: '--gamut-in: color(srgb-linear 2.5 0.9 0.3); --gamut-headroom: 2;', out: '--gamut-out' },
  { name: 'zcam', call: '--gamut-zcam(#cc6633, 6, 4, 15, var(--gamut-surround-dim), 100, d50)', cls: 'gamut-zcam gamut-white-d50', style: '--gamut-in: #cc6633; --gamut-zcam-dj: 6; --gamut-zcam-dc: 4; --gamut-zcam-dh: 15; --gamut-surround: var(--gamut-surround-dim); --gamut-hdr-la: 100;', out: '--gamut-out' },
  { name: 'hk-match', call: '--gamut-hk-match(#e11d48, #808080, none, 1)', cls: 'gamut-hk-match', style: '--gamut-in: #e11d48; --gamut-hk-ref: #808080; --gamut-hk-strength: 1;', out: '--gamut-out' },
  { name: 'cam16-vc', call: '--gamut-cam16-vc(#3b82f6, var(--gamut-surround-dim), 20, d50, var(--gamut-surround-average), 64, d65)', cls: 'gamut-cam16-vc gamut-white-d65 gamut-to-d50', style: '--gamut-in: #3b82f6; --gamut-surround: var(--gamut-surround-average); --gamut-to-surround: var(--gamut-surround-dim); --gamut-to-la: 20; --gamut-hdr-la: 64;', out: '--gamut-out' },
  { name: 'hct-vc', call: '--gamut-hct-vc(250, 48, 55, var(--gamut-surround-dim), 12, d50)', cls: 'gamut-hct-vc gamut-white-d50', style: '--gamut-hct-h: 250; --gamut-hct-c: 48; --gamut-hct-t: 55; --gamut-surround: var(--gamut-surround-dim); --gamut-hdr-la: 12;', out: '--gamut-out' },
  { name: 'soft-proof', call: '--gamut-soft-proof(#e11d48, 0.5, 2.6, 0.2, 0.3, uncoated)', cls: 'gamut-soft-proof gamut-press-uncoated gamut-soft-proof-bpc gamut-soft-proof-paper', style: '--gamut-in: #e11d48; --gamut-gcr: 0.5; --gamut-tac: 2.6; --gamut-bpc: 0.2; --gamut-paper-sim: 0.3;', out: '--gamut-out' },
  { name: 'spectral-31', call: '--gamut-spectral-31(#6b7a4f, a, 0.5, -0.3, 0)', cls: 'gamut-spectral-31 gamut-illuminant-a', style: '--gamut-in: #6b7a4f; --gamut-metamer-1: 0.5; --gamut-metamer-2: -0.3; --gamut-metamer-3: 0;', out: '--gamut-out' },
  { name: 'apca-text', call: '--gamut-apca-text(#12161e, #eb2d2d, 75, 1)', cls: 'gamut-apca-text gamut-apca-cvd', style: '--gamut-bg: #12161e; --gamut-fg: #eb2d2d; --gamut-lc: 75; --gamut-severity: 1;', out: '--gamut-text' },
  { name: 'wcag-cvd', call: '--gamut-wcag-cvd(#12161e, #eb2d2d, 4.5, 1)', cls: 'gamut-wcag-cvd', style: '--gamut-bg: #12161e; --gamut-fg: #eb2d2d; --gamut-ratio: 4.5; --gamut-severity: 1;', out: '--gamut-text' },
  { name: 'brand-repair', call: '--gamut-brand-repair(#22c55e, #ffffff, #eab308, 60, 0.16, 1)', cls: 'gamut-brand-repair gamut-brand-cvd', style: '--gamut-in: #22c55e; --gamut-bg: #ffffff; --gamut-peer: #eab308; --gamut-lc: 60; --gamut-sep: 0.16; --gamut-severity: 1;', out: '--gamut-out' },
  { name: 'lut-filmic', call: '--gamut-lut-filmic(color(srgb 0.75 0.4 0.2))', cls: 'gamut-lut-filmic', style: '--gamut-in: color(srgb 0.75 0.4 0.2);', out: '--gamut-out' },
  { name: 'lut-cine', call: '--gamut-lut-cine(color(srgb 0.75 0.4 0.2))', cls: 'gamut-lut-cine', style: '--gamut-in: color(srgb 0.75 0.4 0.2);', out: '--gamut-out' },
  { name: 'lut-kodak', call: '--gamut-lut-kodak(color(srgb 0.75 0.4 0.2))', cls: 'gamut-lut-kodak', style: '--gamut-in: color(srgb 0.75 0.4 0.2);', out: '--gamut-out' },
  { name: 'kelvin', call: '--gamut-kelvin(3200, 0.005)', cls: 'gamut-kelvin', style: '--gamut-temp: 3200; --gamut-duv: 0.005;', out: '--gamut-out' },
  { name: 'cvd-sim', call: '--gamut-cvd-sim(#ff3344, var(--gamut-protan), 0.8)', cls: 'gamut-cvd-sim', style: '--gamut-in: #ff3344; --gamut-cvd: var(--gamut-protan); --gamut-severity: 0.8;', out: '--gamut-out' },
  { name: 'adapt', call: '--gamut-adapt(#cc6633, var(--gamut-d65), var(--gamut-a))', cls: 'gamut-adapt', style: '--gamut-in: #cc6633; --gamut-from: var(--gamut-d65); --gamut-to: var(--gamut-a);', out: '--gamut-out' },
  { name: 'hct', call: '--gamut-hct(255, 48, 45)', cls: 'gamut-hct', style: '--gamut-hct-h: 255; --gamut-hct-c: 48; --gamut-hct-t: 45;', out: '--gamut-out' },
  { name: 'paint-unmix', call: '--gamut-paint-unmix(rgb(126 62 128))', cls: 'gamut-paint-unmix', style: '--gamut-in: rgb(126 62 128);', out: '--gamut-out' },
  { name: 'color-equal', call: '--gamut-color-equal(#1a73e8, rgb(26 115 232))', cls: 'gamut-color-equal', style: '--gamut-equal-a: #1a73e8; --gamut-equal-b: rgb(26 115 232);', out: '--gamut-equal', num: true, child: true },
  { name: 'delta-e', call: '--gamut-delta-e(#1a73e8, #e11d48)', cls: 'gamut-delta-e', style: '--gamut-de-a: #1a73e8; --gamut-de-b: #e11d48;', out: '--gamut-de2000', num: true, scale: 100, child: true },
  { name: 'delta-e-ok', call: '--gamut-delta-e(#1a73e8, #e11d48, ok)', cls: 'gamut-delta-e', style: '--gamut-de-a: #1a73e8; --gamut-de-b: #e11d48;', out: '--gamut-deok', num: true, scale: 2, child: true },
  { name: 'delta-e-76', call: '--gamut-delta-e(#1a73e8, #e11d48, 76)', cls: 'gamut-delta-e', style: '--gamut-de-a: #1a73e8; --gamut-de-b: #e11d48;', out: '--gamut-de76', num: true, scale: 160, child: true },
  { name: 'contrast-score', call: '--gamut-contrast-score(#1a73e8, #ffffff)', cls: 'gamut-contrast-score', style: '--gamut-fg: #1a73e8; --gamut-bg: #ffffff;', out: '--gamut-wcag', num: true, scale: 21, child: true },
  { name: 'contrast-score-apca', call: '--gamut-contrast-score(#1a73e8, #ffffff, apca)', cls: 'gamut-contrast-score', style: '--gamut-fg: #1a73e8; --gamut-bg: #ffffff;', out: '--gamut-apca', num: true, scale: 108, child: true },
];
const univSheet = univCases.map((c, i) => (c.num ? `.u${i} { opacity: calc(${c.call}${c.scale ? ` / ${c.scale}` : ''}); }` : `.u${i} { color: ${c.call}; }`)).join('\n');
const univBuilt = compile(univSheet);
say(univBuilt.refused.length === 0 && univBuilt.calls === univCases.length && !/--gamut-[a-z0-9-]+\(/.test(univBuilt.css),
  `universal --gamut-*() compiler: ${univBuilt.calls} of ${univCases.length} functions compiled (${univBuilt.hoisted} hoisted), 0 refused${univBuilt.refused.length ? ': ' + univBuilt.refused[0] : ''}`);
const univAllCss = readFileSync(new URL('../dist/all.css', import.meta.url), 'utf8');
const univBody = univCases.map((c, i) => {
  const refEl = c.child
    ? `<s class="${c.cls}" style="${c.style}"><b style="opacity: calc(var(${c.out})${c.scale ? ` / ${c.scale}` : ''})"></b></s>`
    : `<s class="${c.cls}" style="${c.style} ${c.num ? `opacity: calc(var(${c.out})${c.scale ? ` / ${c.scale}` : ''})` : `color: var(${c.out})`}"></s>`;
  return `<div class="u-pair"${c.target ? ` style="--gamut-target:${c.target}"` : ''}><i class="u${i}"></i>${refEl}</div>`;
}).join('');
await eachEngine(async ({ name, p, log }) => {
  await p.setContent(`<!doctype html><style>${univAllCss}\n${univBuilt.css}</style>${univBody}`);
  const pairs = await p.evaluate(() => [...document.querySelectorAll('.u-pair')].map((d) => {
    const a = d.children[0], z = d.children[1].firstElementChild ?? d.children[1];
    return [getComputedStyle(a).color, getComputedStyle(z).color, Number(getComputedStyle(a).opacity), Number(getComputedStyle(z).opacity)];
  }));
  const uBad = [];
  univCases.forEach((c, i) => {
    const [ca, cz, oa, oz] = pairs[i];
    if (c.num) {
      if (!(Math.abs(oa - oz) <= 1e-3)) uBad.push(`${c.name}: opacity ${oa} vs ${oz}`);
    } else if (!(off(ca, cz) <= 0.25)) {
      uBad.push(`${c.name}: ${ca} vs ${cz}`);
    }
  });
  log(!uBad.length, `${name}: universal --gamut-*() (${univCases.length} functions): ${univCases.length - uBad.length} of ${univCases.length} match their class part cross-engine${uBad.length ? '\n  ' + uBad.slice(0, 6).join('\n  ') : ''}`);
});

// --- Standalone compiler bundle exports (0-browser) -------------------------------------------------------------
const compilerMod = await import(new URL('../dist/compiler/index.mjs', import.meta.url));
const cube17 = makeCubeText('cine', 17);
const parsed17 = compilerMod.parseCube(cube17);
const tetraEval = compilerMod.evalCubeTetra(parsed17, [0.5, 0.25, 0.75]);
const compiledCube = compilerMod.compileCubeLut(cube17, { name: 'check-cine' });
const compiledSpec1nm = compilerMod.compileSpectral1nm();
const sheetRes = compilerMod.compileSheet(
  '.card { color: --gamut-cvd-sim(#ff3344, var(--gamut-protan), 0.8); background: --gamut-adapt(#cc6633, var(--gamut-d65), var(--gamut-a)); }',
  { html: '<div class="gamut-cvd-sim"></div>', bundleCss: univAllCss },
);
let iccOk = true;
const sysSrgb = '/System/Library/ColorSync/Profiles/sRGB Profile.icc';
if (existsSync(sysSrgb)) {
  const iccCss = compilerMod.compileIccProfile(readFileSync(sysSrgb), 'sys-srgb');
  iccOk = iccCss.includes('.color-profile-sys-srgb') && iccCss.includes('--gamut-out');
}
const sysCmyk = '/System/Library/ColorSync/Profiles/Generic CMYK Profile.icc';
if (iccOk && existsSync(sysCmyk)) {
  const proofCss = compilerMod.proofIccProfile(readFileSync(sysCmyk), 'cmyk', ['accent']);
  iccOk = proofCss.includes(':root.color-proof-cmyk') && proofCss.includes('--accent');
}
say(
  tetraEval.length === 3 && tetraEval.every(Number.isFinite)
  && compiledCube.css.includes('.gamut-lut-check-cine')
  && compiledSpec1nm.includes('.gamut-spectral-1nm')
  && sheetRes.syntax.calls === 2 && sheetRes.trimmed && sheetRes.css.length < univAllCss.length / 4
  && iccOk,
  `gamutant.css/compiler bundle: compileCubeLut, evalCubeTetra, compileSpectral1nm, compileSheet (${sheetRes.bytes.out} B), compileIccProfile/proofIccProfile`,
);
process.exit(failed ? 1 : 0);
