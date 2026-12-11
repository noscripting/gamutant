// Checks .gamut-fit-screen with --gamut-target: rec2020, a98-rgb and prophoto-rgb (CSS Color 4 §14's other RGB destinations), in
// Chrome, WebKit and Firefox: random colors out of each gamut, against Color.js 0.7.1's css method in that space within
// 2/255 a channel of its encoded channels; and colors inside it, against the engine's own conversion of the input within
// 1/255 (Chrome encodes prophoto-rgb without its linear segment below 1/512, so its own conversion is the reference;
// measured by this check's in-gamut cases against Color.js, which encodes the segment). Also .gamut-screen-edge with these
// values: within 1/255 a channel of that gamut's edge, the color's own chroma ignored (#11946's relative chroma,
// methods.mjs edgeMax()) in its linear light (a98-rgb's encoding
// is a pure power: a chroma 3e-5 past the edge encodes 2.9/255 off; test/mappers-check.mjs has its own cases).
// Usage: node test/targets-check.mjs [colors=150]
// FIT_ONLY=1 keeps the existing .gamut-fit-screen cases for a mapping-only sheet.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { launch, pick, runEngines } from './engines.mjs';
import { toLch, toLin, edgeExits } from './ref/methods.mjs';
import { rec2020ReferenceSpace } from './ref/gradient-cases.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const css = readFileSync(process.env.SHEET ?? new URL('../gamutant.css', import.meta.url), 'utf8');
const fitOnly = process.env.FIT_ONLY === '1';
// rec2020: Chrome/Firefox use BT.2020 (--rec2020-oetf); WebKit 27.2 uses CSS Color 4 gamma 2.4 (rec2020).
// Probed per engine via rec2020ReferenceSpace(p).
const N = +(process.argv[2] ?? (process.env.QUICK ? 50 : 150)); if (!(N >= 1)) { console.log(`FAIL ${process.argv[2]} cases: at least 1`); process.exit(1); }
const TARGETS = { rec2020: '--rec2020-oetf', 'a98-rgb': 'a98rgb', 'prophoto-rgb': 'prophoto' };
let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const r6 = (x) => +x.toFixed(6);
const inputs = Array.from({ length: N }, (_, i) => i % 5 === 4
  ? [r6(0.15 + rnd() * 0.75), r6(rnd() * 0.06), r6(rnd() * 360)]          // a few low-chroma colors, inside every gamut
  : [r6(0.05 + rnd() * 0.9), r6(0.1 + rnd() * 0.9), r6(rnd() * 360)]);   // chroma up to 1, the search's reach
// prophoto-rgb at hues 196 to 206, lightness 0.42 to 0.56, where red dips under 0 and the line comes back in up to chroma
// 0.98 (a review, 2026-11-01): .gamut-screen-edge there must reach the most chroma, not an earlier exit (including 0.56
// and 206deg where the line comes back in for 0.0005)
const BAND = inputs.length;
for (let L = 0.42; L <= 0.561; L += 0.02) for (let h = 196; h <= 206; h += 2) inputs.push([r6(L), 0.3, h]);
// and at L 0.99 h 103, where green passes 1 by up to 0.0034 and the line comes back in for 0.0028 of chroma (an audit,
// 2026-11-01: oklch(0.99 0.3 103.1) was 100/255 short)
for (const L of [0.985, 0.99, 0.995]) for (let h = 102; h <= 104.01; h += 0.5) inputs.push([L, 0.3, r6(h)]);
const lin = (sp) => (sp === '--rec2020-oetf' || sp === 'rec2020' ? 'rec2020-linear' : `${sp}-linear`); // the linear space a target's gamut is tested in
const engineColor = (css, r20) => css.replace(/^color\(rec2020 /, `color(${r20} `);
const inGamut = (sp, l, c, h) => new Color('oklch', [l, c, h]).to(lin(sp)).coords.every((v) => v >= -1e-9 && v <= 1 + 1e-9);
const MS = { rec2020: 'rec2020', 'a98-rgb': 'a98', 'prophoto-rgb': 'prophoto' }; // methods.mjs's names
const edge = (g, l, c, h) => edgeExits(MS[g], [l, c, h]); // where the line at l and h leaves the target: the last is the most chroma
const html = `<!doctype html><style>${css}</style><body>${Object.keys(TARGETS).map((g) => `<div style="--gamut-target: ${g}">${inputs.map(([l, c, h], k) => `<i class="gamut-fit-screen" data-g="${g}" data-k="${k}" style="--gamut-in: oklch(${l} ${c} ${h})"></i><b class="gamut-screen-edge" data-g="${g}" data-k="${k}" style="--gamut-in: oklch(${l} ${c} ${h})"></b><s data-g="${g}" data-k="${k}" style="color: color(from oklch(${l} ${c} ${h}) ${g} r g b)"></s>`).join('')}</div>`).join('')}</body>`;
const off = (have, want) => Math.max(...have.map((v, j) => Math.abs(v - want[j]) * 255));
const PRE = Object.fromEntries(Object.keys(TARGETS).map((g) => {
  const sp = TARGETS[g];
  return [g, inputs.map(([l, c, h]) => {
    const inside = inGamut(sp, l, c, h);
    const mapped = inside ? null : new Color('oklch', [l, c, h]).toGamut({ space: sp, method: 'css' });
    const fitWant = inside ? null : mapped.to(sp).coords;
    const fitWantG24 = inside || g !== 'rec2020' ? null : mapped.to('rec2020').coords;
    const edgeWant = fitOnly ? null : (() => { const { L, H, exits } = edge(g, l, c, h); return exits.map((C) => toLin(MS[g], [L, C, H])); })();
    return { inside, fitWant, fitWantG24, edgeWant };
  })];
}));
const runs = await runEngines(pick(), async (e) => {
  const [name] = e, b = await launch(e), p = await b.newPage();
  let got, own, r20;
  try {
    await p.setContent(html, { timeout: 300000 });
    r20 = await rec2020ReferenceSpace(p);
    got = await p.evaluate((selector) => [...document.querySelectorAll(selector)].map((el) => [el.tagName, el.dataset.g, +el.dataset.k, getComputedStyle(el).getPropertyValue('--gamut-out').trim()]), fitOnly ? 'i' : 'i, b');
    own = await p.evaluate(() => Object.fromEntries([...document.querySelectorAll('s')].map((el) => [`${el.dataset.g} ${el.dataset.k}`, getComputedStyle(el).color])));
  } finally { await b.close(); }
  const res = {}, lines = []; let badAny = false;
  for (const [tag, g, k, out] of got) {
    const sp = g === 'rec2020' ? r20 : TARGETS[g], [l, c, h] = inputs[k], key = `${g} ${tag === 'I' ? 'fit-screen' : 'screen-edge'}`, r = (res[key] ??= { n: 0, bad: [], worst: 0 });
    const pre = PRE[g][k];
    const want = tag === 'I' ? (pre.inside ? new Color(engineColor(own[`${g} ${k}`], r20)).to(sp).coords : (g === 'rec2020' && r20 === 'rec2020' ? pre.fitWantG24 : pre.fitWant)) : pre.edgeWant;
    let have; try { const o = new Color(engineColor(out, r20)); have = tag === 'I' ? o.to(sp).coords : toLin(MS[g], o.to('oklch').coords.map((v) => v || 0)); } catch { r.n++; r.bad.push(`oklch(${l} ${c} ${h}): ${out}`); continue; }
    // .gamut-screen-edge: the nearest exit of the line passes; one short of the most chroma is counted apart
    const ds = tag === 'I' ? [off(have, want)] : want.map((w) => off(have, w)), d = Math.min(...ds); if (tag !== 'I' && d <= 1 && ds.at(-1) > 1) r.early = (r.early ?? 0) + 1;
    const tol = tag === 'B' || pre.inside ? 1 : 2; r.n++; r.worst = Math.max(r.worst, d);
    if (!(d <= tol)) r.bad.push(`oklch(${l} ${c} ${h}) ${d.toFixed(1)}/255`);
    else if (tag === 'B' && g === 'prophoto-rgb' && k >= BAND && !(ds.at(-1) <= tol)) r.bad.push(`oklch(${l} ${c} ${h}) at an earlier exit, ${ds.at(-1).toFixed(1)}/255 short of the most`);
  }
  for (const [key, r] of Object.entries(res)) { badAny ||= r.bad.length > 0;
    lines.push(`${name} ${key}: ${r.n - r.bad.length} of ${r.n} ${r.same ? 'the same' : `within 2/255 (1/255 inside the gamut), worst ${r.worst.toFixed(2)}/255`}${r.early ? `, ${r.early} at an earlier exit than the most chroma` : ''}${r.bad.length ? `; off: ${r.bad.slice(0, 3).join(', ')}` : ''}`); }
  return { badAny, lines };
});
let failed = false;
for (const r of runs) { failed ||= r.badAny; for (const l of r.lines) console.log(l); }
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
