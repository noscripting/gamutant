// Checks .gamut-fit-screen against the one engine that implements CSS Color 4's gamut mapping: Firefox, with
// layout.css.gamut-mapping.method = 1 (the spec's binary search with local MINDE, servo/components/style/color/gamut.rs;

// Each color is painted twice on an sRGB screen: as written, which Firefox maps itself, and as the sheet's --gamut-out.
// The two are compared in screenshot bytes, every color within 2 of 255 (mapper-check.mjs's bar against Color.js).
// The colors: the lightness edges, the colors of csswg-drafts #9449, predefined spaces and Lab, and random OkLCh and
// Rec. 2020 colors outside sRGB, and a few inside it. A first color, oklch(1 0.3 30), must paint white, or the pref did
// not take and the check fails. Then --gamut-method: ray-trace against Firefox's method 2, its ray trace, the same
// way; the two methods must paint some colors apart (more than 2/255) in both, or a method did not switch.
// Chrome and WebKit ship no mapper (Chrome's, kBakedGamutMapping, maps oklab and oklch only, into Rec. 2020; WebKit
// clips): skipped there.
// --fuzz draws the random colors wider: every space the sheet reads (oklch, oklab, lab, lch, srgb, display-p3, a98-rgb,
// prophoto-rgb, rec2020, xyz-d65), channels past their range, lightness at and near 0 and 1, chroma up to 0.5, and sRGB
// colors pushed just outside. A color off by more than 2/255 is printed with Color.js 0.7.1's answer for the same
// method (css; raytrace for ray-trace) and which side it agrees with.
// Usage: node test/firefox-mapper-check.mjs [count=400] [--seed=11] [--fuzz]  (random colors)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { launch, need, pick } from './engines.mjs';
const { PNG } = need('pngjs');
const args = process.argv.slice(2), opt = (k) => args.find((a) => a.startsWith(`--${k}`));
const N = +(args.find((a) => !a.startsWith('--')) ?? 400), FUZZ = Boolean(opt('fuzz'));
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const css = readFileSync(process.env.SHEET ?? new URL('../gamutant.css', import.meta.url), 'utf8');

// mulberry32: a 32-bit stream a seed (an LCG in doubles loses its low bits past 2^53 and seeds run together)
let seed = +(opt('seed')?.split('=')[1] ?? 11) >>> 0;
const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const f = (x) => +x.toFixed(5);
const SENTINEL = 'oklch(1 0.3 30)';
const FIXED = [
  SENTINEL, 'oklch(0 0.3 30)', 'lab(100 60 0)', 'lab(0 -67 -125)', 'oklab(1 0.287 -0.351)', 'oklch(0.999 0.2 120)',
  'oklch(0.001 0.2 260)', 'oklch(99% .12 182.55)', 'oklch(99% .20 9.96)', 'color(display-p3 1 0.25 0.3)',
  'color(display-p3 0 1 0)', 'color(rec2020 1 0 0)', 'color(rec2020 0 0 1)', 'lab(50 100 -100)', 'lch(60 130 40)',
  'oklch(0.5 0.35 300)', 'oklch(0.85 0.3 145)', 'oklch(0.45 0.32 264)', 'oklch(90% 90% 0deg)',
  'color(display-p3 1.406 0.347 0.823)', 'color(srgb 1.2 -0.1 0.5)', 'color(prophoto-rgb 0.1 0.9 0.2)',
  'oklch(0.6 0.1 30)', 'rgb(10 200 90)', '#808080',
];
const RANDOM = [];
const span = (lo, hi) => lo + rnd() * (hi - lo), one = (xs) => xs[Math.floor(rnd() * xs.length)];
const lightness = () => one([() => 0, () => 1, () => span(0, 0.03), () => span(0.97, 1), () => span(0, 1), () => span(0, 1)])();
const FUZZERS = [
  () => `oklch(${f(lightness())} ${f(span(0, 0.5))} ${f(span(0, 360))})`,
  () => `oklab(${f(lightness())} ${f(span(-0.5, 0.5))} ${f(span(-0.5, 0.5))})`,
  () => `lab(${f(lightness() * 100)} ${f(span(-160, 160))} ${f(span(-160, 160))})`,
  () => `lch(${f(lightness() * 100)} ${f(span(0, 230))} ${f(span(0, 360))})`,
  ...['srgb', 'display-p3', 'a98-rgb', 'prophoto-rgb', 'rec2020'].map((sp) => () => `color(${sp} ${f(span(-0.2, 1.2))} ${f(span(-0.2, 1.2))} ${f(span(-0.2, 1.2))})`),
  () => `color(xyz-d65 ${f(span(0, 1))} ${f(span(0, 1))} ${f(span(0, 1.1))})`,
  // an sRGB color with its OkLCh chroma pushed 0.1% to 5% past itself: the edge's neighbourhood
  () => { const [l, c, h] = new Color('srgb', [rnd(), rnd(), rnd()]).to('oklch').coords; return `oklch(${f(l)} ${f(c * span(1.001, 1.05))} ${f(h || 0)})`; },
];
if (FUZZ) for (let i = 0; i < N; i++) RANDOM.push(one(FUZZERS)());
else {
  for (let i = 0; i < N; i++) RANDOM.push(`oklch(${f(0.02 + rnd() * 0.96)} ${f(0.05 + rnd() * 0.35)} ${f(rnd() * 360)})`);
  for (let i = 0; i < N / 4; i++) RANDOM.push(`color(rec2020 ${f(rnd())} ${f(rnd())} ${f(rnd())})`);
}
const COLORS = [...FIXED, ...RANDOM];

const S = 6, COLS = 100;   // one 6 px cell a color; a row of written colors, then a row of the sheet's below it
const at = (i) => [(i % COLS) * S, Math.floor(i / COLS) * 2 * S];
const page = (method) => `<!doctype html><style>${css} body { margin: 0; } i, b { position: absolute; width: ${S}px; height: ${S}px; }</style>
<body style="--gamut-target: srgb; --gamut-method: ${method}">${COLORS.map((c, i) => { const [x, y] = at(i);
  return `<b style="left: ${x}px; top: ${y}px; background: ${c}"></b><i class="gamut-fit-screen" style="left: ${x}px; top: ${y + S}px; --gamut-in: ${c}; background: var(--gamut-out)"></i>`; }).join('')}</body>`;
const W = COLS * S, H = Math.ceil(COLORS.length / COLS) * 2 * S;

async function paint(e, method, pref) {
  const b = await launch(e, { own: true, firefoxUserPrefs: { 'layout.css.gamut-mapping.method': pref } });
  try {
    const p = await (await b.newContext({ viewport: { width: Math.max(W, 800), height: Math.max(H, 600) } })).newPage();
    await p.setContent(page(method), { timeout: 180000 });
    await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const s = PNG.sync.read(await p.screenshot({ clip: { x: 0, y: 0, width: W, height: H } })), k = s.width / W;
    const px = (x, y) => { const o = (Math.floor((y + S / 2) * k) * s.width + Math.floor((x + S / 2) * k)) * 4; return [s.data[o], s.data[o + 1], s.data[o + 2]]; };
    return COLORS.map((c, i) => { const [x, y] = at(i); const engine = px(x, y), sheet = px(x, y + S);
      return { c, engine, sheet, off: Math.max(...engine.map((v, j) => Math.abs(v - sheet[j]))) }; });
  } finally { await b.close(); }
}
const worst = (rs) => rs.reduce((a, r) => (r.off > a.off ? r : a), { off: -1 });
const bytes = (c, method) => { try { return new Color(c).toGamut({ space: 'srgb', method }).to('srgb').coords.map((v) => Math.round(Math.min(1, Math.max(0, v || 0)) * 255)); } catch { return null; } };
const d = (a, b) => (a && b ? Math.max(...a.map((v, j) => Math.abs(v - b[j]))) : NaN);
const line = (r, method) => { const cj = method && bytes(r.c, method);
  const side = cj ? ` Color.js ${cj.join(',')}: ${d(cj, r.engine) <= 2 && d(cj, r.sheet) <= 2 ? 'both' : d(cj, r.engine) <= 2 ? 'Firefox' : d(cj, r.sheet) <= 2 ? 'the sheet' : 'neither'} within 2` : '';
  return `${r.c}: Firefox ${r.engine.join(',')}, sheet ${r.sheet.join(',')} (${r.off}/255)${side}`; };

let failed = false;
for (const e of pick()) {
  const [name] = e;
  if (name !== 'Firefox') { console.log(`${name}: skipped, ships no CSS gamut mapping to compare with`); continue; }
  const css1 = await paint(e, 'css', 1);
  const sentinel = css1[0];
  if (sentinel.engine.join() !== '255,255,255') {
    failed = true;
    console.log(`${name}: layout.css.gamut-mapping.method = 1 did not take: ${SENTINEL} painted ${sentinel.engine.join(',')}, not white`);
    continue;
  }
  const bad = css1.filter((r) => !(r.off <= 2));
  failed ||= bad.length > 0;
  console.log(`${name}, method 1 (the spec's binary search) against --gamut-method: css: ${css1.length - bad.length} of ${css1.length} colors within 2/255, worst ${worst(css1).off}/255 (${worst(css1).c})`);
  for (const r of bad) console.log(`  off: ${line(r, 'css')}`);
  const rt = await paint(e, 'ray-trace', 2);
  const rtBad = rt.filter((r) => !(r.off <= 2));
  const apart = (a, b, k) => a.filter((r, i) => Math.max(...r[k].map((v, j) => Math.abs(v - b[i][k][j]))) > 2).length;
  const moved = [apart(rt, css1, 'engine'), apart(rt, css1, 'sheet')];
  failed ||= rtBad.length > 0 || !moved[0] || !moved[1];
  console.log(`${name}, method 2 (its ray trace) against --gamut-method: ray-trace: ${rt.length - rtBad.length} of ${rt.length} colors within 2/255, worst ${worst(rt).off}/255 (${worst(rt).c}); ${moved[0]} colors painted apart from method 1 by Firefox, ${moved[1]} by the sheet`);
  for (const r of rtBad) console.log(`  off: ${line(r, 'raytrace')}`);
}
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
