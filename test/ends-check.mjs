// Checks .gamut-fit-screen at the ends of lightness, with chroma: CSS Color 4 §14.2.2 returns white for L >= 1 and black for
// L <= 0 before any search, and just inside them maps as usual. sRGB and Display P3 targets, in Chrome, WebKit and
// Firefox: each computed --gamut-out, parsed and converted in JS, against Color.js 0.7.1's css method in the target's
// channels, within 1/255. Then, with no --gamut-target, the screen's gamut as the target. Usage: node test/ends-check.mjs
// Optional: GATE_BATCH=1 GATE_RSS_MIB=512 GATE_REPORT=memory.json (RSS requires Chrome).
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { launch, pick } from './engines.mjs';
import { readFixture } from './renderer-budget.mjs';
import { withFunctions } from './ref/classes.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const css = withFunctions(readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8'));
const INS = ['oklch(1 0.2 150)', 'oklch(1 0.1 300)', 'oklch(1 0.37 30)', 'oklch(1.2 0.2 150)', 'oklch(0 0.2 150)', 'oklch(0 0.3 264)', 'oklch(-0.1 0.2 30)',
  'oklch(0.999 0.2 150)', 'oklch(0.001 0.2 150)', 'oklch(0.995 0.4 359)', 'oklch(0.005 0.3 264)',
  // at lightness 0 the cap's own color is within Chrome's in-gamut test at hues 330 to 350
  'oklch(0 0.47 350)', 'oklch(0 0.47 330)', 'oklch(0.0002 0.4705 350.68)', 'oklch(0.0002 0.2 350)', 'oklch(0.00005 0.47 350)'];
const GAMUTS = { srgb: 'srgb', 'display-p3': 'p3' };
const html = `<!doctype html><style>${css}</style><body>${Object.keys(GAMUTS).map((g) => `<div style="--gamut-target: ${g}">${INS.map((c) => `<i class="gamut-fit-screen" data-g="${g}" data-in="${c}" style="--gamut-in: ${c}"></i>`).join('')}</div>`).join('')}</body>`;
let failed = false;
const launchOpts = { own: Boolean(process.env.GATE_RSS_MIB) };
for (const e of pick()) {
  const [name] = e, b = await launch(e, launchOpts), p = await b.newPage();
  let got;
  try { got = await readFixture(b, p, name, html, () => [...document.querySelectorAll('i')].map((e) => [e.dataset.g, e.dataset.in, getComputedStyle(e).getPropertyValue('--gamut-out').trim()])); }
  finally { await b.close(); }
  const bad = [];
  for (const [g, input, out] of got) {
    const sp = GAMUTS[g], want = new Color(input).toGamut({ space: sp, method: 'css' }).to(sp).coords;
    let have; try { have = new Color(out).to(sp).coords; } catch { bad.push(`${g} ${input}: ${out}`); continue; }
    const off = Math.max(...have.map((v, i) => Math.abs(v - want[i]) * 255));
    if (!(off <= 1)) bad.push(`${g} ${input}: ${have.map((v) => (v * 255).toFixed(1)).join(' ')} want ${want.map((v) => (v * 255).toFixed(1)).join(' ')}`);
  }
  failed ||= bad.length > 0;
  console.log(`${name}: ${got.length - bad.length} of ${got.length} colors at lightness 1, 0 and just inside within 1/255 of Color.js${bad.length ? `; off: ${bad.slice(0, 4).join(', ')}` : ''}`);
}
// with no --gamut-target (or one the sheet doesn't name), the target is the screen's: Rec. 2020 where (color-gamut: rec2020)
// matches, Display P3 where (color-gamut: p3) matches, sRGB elsewhere. The screen is read from the page: headless Chrome
// and Firefox report sRGB, headless WebKit 26.4 on macOS reports P3, and Chrome is also run with P3 and Rec. 2020 emulated.
{ const ins = ['oklch(0.7 0.3 150)', 'oklch(0.6 0.3 30)', 'oklch(0.5 0.3 264)', 'oklch(0.65 0.237 150)', 'oklch(0.7 0.4 145)'];
  // and with a value the sheet doesn't name, which means the screen's too
  const page = `<!doctype html><style>${css}</style><body>${['', 'screen', 'cmyk'].map((g) => `<div${g ? ` style="--gamut-target: ${g}"` : ''}>${ins.map((c) => `<i class="gamut-fit-screen" data-in="${c}" style="--gamut-in: ${c}"></i>`).join('')}</div>`).join('')}</body>`;
  for (const [e, emulate] of pick().flatMap((e) => (e[0] === 'Chrome' ? [[e, null], [e, 'p3'], [e, 'rec2020']] : [[e, null]]))) {
    const [name] = e, b = await launch(e, launchOpts), p = await b.newPage();
    if (emulate) await (await p.context().newCDPSession(p)).send('Emulation.setEmulatedMedia', { features: [{ name: 'color-gamut', value: emulate }] });
    let got, r20, p3;
    try { got = await readFixture(b, p, name, page, () => [...document.querySelectorAll('i')].map((e) => [e.dataset.in, getComputedStyle(e).getPropertyValue('--gamut-out').trim()]));
      [r20, p3] = await p.evaluate(() => [matchMedia('(color-gamut: rec2020)').matches, matchMedia('(color-gamut: p3)').matches]); }
    finally { await b.close(); }
    const sp = r20 ? '--rec2020-oetf' : p3 ? 'p3' : 'srgb';
    const eng = (s) => s.replace(/^color\(rec2020 /, 'color(--rec2020-oetf ');
    const bad = got.filter(([i, o]) => { const w = new Color(i).toGamut({ space: sp, method: 'css' }).to(sp).coords, h = new Color(eng(o)).to(sp).coords; return !(Math.max(...h.map((v, k) => Math.abs(v - w[k]) * 255)) <= 1); });
    failed ||= bad.length > 0;
    const scr = r20 ? `Rec. 2020 screen${emulate ? ' (emulated)' : ''}` : p3 ? `P3 screen${emulate ? ' (emulated)' : ''}` : 'sRGB screen';
    console.log(`${name}, ${scr}: ${got.length - bad.length} of ${got.length} colors with no --gamut-target, or screen or cmyk, mapped to the screen's gamut within 1/255${bad.length ? `; off: ${bad.map(([i]) => i).join(', ')}` : ''}`);
  }
}
// On a Rec. 2020 screen in Chrome: every screen-aware part (fit-screen across all 4 methods, screen-edge, fit-gradient,
// and their @function forms) matches explicit --gamut-target: rec2020, while explicit srgb / display-p3 targets still override.
{ const chrome = pick(['Chrome'])[0];
  if (chrome) {
    const [name] = chrome, b = await launch(chrome, launchOpts), p = await b.newPage();
    await (await p.context().newCDPSession(p)).send('Emulation.setEmulatedMedia', { features: [{ name: 'color-gamut', value: 'rec2020' }] });
    const c = 'oklch(0.7 0.4 145)', c2 = 'oklch(0.6 0.35 30)';
    const methods = ['css', 'adaptive', 'ray-trace', 'edge-seeker'];
    const html20 = `<!doctype html><style>${css}</style><body>`
      + methods.map((m) => `<div style="--gamut-method:${m}">`
        + `<i class="gamut-fit-screen" data-k="fs-${m}-scr" style="--gamut-in:${c}"></i>`
        + `<i style="--gamut-out: --gamut-fit-screen(${c}, screen, ${m})" data-k="fn-${m}-scr"></i>`
        + `<div style="--gamut-target:rec2020"><i class="gamut-fit-screen" data-k="fs-${m}-ref" style="--gamut-in:${c}"></i></div>`
        + `<div style="--gamut-target:srgb"><i class="gamut-fit-screen" data-k="fs-${m}-srgb" style="--gamut-in:${c}"></i><i style="--gamut-out: --gamut-fit-screen(${c}, srgb, ${m})" data-k="fn-${m}-srgb"></i></div>`
        + `<div style="--gamut-target:display-p3"><i class="gamut-fit-screen" data-k="fs-${m}-p3" style="--gamut-in:${c}"></i><i style="--gamut-out: --gamut-fit-screen(${c}, display-p3, ${m})" data-k="fn-${m}-p3"></i></div>`
        + `</div>`).join('')
      + `<i class="gamut-screen-edge" data-k="se-scr" style="--gamut-in:${c}"></i>`
      + `<i style="--gamut-out: --gamut-screen-edge(${c})" data-k="se-fn-scr"></i>`
      + `<div style="--gamut-target:rec2020"><i class="gamut-screen-edge" data-k="se-ref" style="--gamut-in:${c}"></i></div>`
      + `<div style="--gamut-target:srgb"><i class="gamut-screen-edge" data-k="se-srgb" style="--gamut-in:${c}"></i><i style="--gamut-out: --gamut-screen-edge(${c}, 1, srgb)" data-k="se-fn-srgb"></i></div>`
      + `<div style="--gamut-target:display-p3"><i class="gamut-screen-edge" data-k="se-p3" style="--gamut-in:${c}"></i><i style="--gamut-out: --gamut-screen-edge(${c}, 1, display-p3)" data-k="se-fn-p3"></i></div>`
      + `<i class="gamut-fit-gradient" data-k="fg-scr" style="--gamut-gradient-from:${c};--gamut-gradient-to:${c2}"></i>`
      + `<div style="--gamut-target:rec2020"><i class="gamut-fit-gradient" data-k="fg-ref" style="--gamut-gradient-from:${c};--gamut-gradient-to:${c2}"></i></div>`
      + `<div style="--gamut-target:srgb"><i class="gamut-fit-gradient" data-k="fg-srgb" style="--gamut-gradient-from:${c};--gamut-gradient-to:${c2}"></i></div>`
      + `</body>`;
    let vals;
    try { vals = await readFixture(b, p, name, html20, () => Object.fromEntries([...document.querySelectorAll('[data-k]')].map((el) => {
      const s = getComputedStyle(el);
      return [el.dataset.k, { out: s.getPropertyValue('--gamut-out').trim(), stops: s.getPropertyValue('--gamut-gradient-stops').trim(), space: s.getPropertyValue('--gamut-gradient-space').trim() }];
    }))); }
    finally { await b.close(); }
    const dist = (a, b, sp = 'rec2020') => Math.max(...new Color(a).to(sp).coords.map((v, i) => Math.abs(v - new Color(b).to(sp).coords[i]) * 255));
    const bad = [];
    for (const m of methods) {
      if (!(dist(vals[`fs-${m}-scr`].out, vals[`fs-${m}-ref`].out) <= 0.1)) bad.push(`fs-${m}-scr`);
      if (!(dist(vals[`fn-${m}-scr`].out, vals[`fs-${m}-ref`].out) <= 0.1)) bad.push(`fn-${m}-scr`);
      if (!(dist(vals[`fs-${m}-srgb`].out, vals[`fn-${m}-srgb`].out, 'srgb') <= 0.1)) bad.push(`fs-${m}-srgb-override`);
      if (!(dist(vals[`fs-${m}-p3`].out, vals[`fn-${m}-p3`].out, 'p3') <= 0.1)) bad.push(`fs-${m}-p3-override`);
      // Verify srgb override actually clamped to srgb, not rec2020
      if (dist(vals[`fs-${m}-srgb`].out, vals[`fs-${m}-ref`].out) < 5) bad.push(`fs-${m}-srgb-leaked-rec2020`);
    }
    if (!(dist(vals['se-scr'].out, vals['se-ref'].out) <= 0.1)) bad.push('se-scr');
    if (!(dist(vals['se-fn-scr'].out, vals['se-ref'].out) <= 0.1)) bad.push('se-fn-scr');
    if (!(dist(vals['se-srgb'].out, vals['se-fn-srgb'].out, 'srgb') <= 0.1) || dist(vals['se-srgb'].out, vals['se-ref'].out) < 5) bad.push('se-srgb-override');
    if (!(dist(vals['se-p3'].out, vals['se-fn-p3'].out, 'p3') <= 0.1) || dist(vals['se-p3'].out, vals['se-ref'].out) < 5) bad.push('se-p3-override');
    if (vals['fg-scr'].space !== 'rec2020' || vals['fg-scr'].stops !== vals['fg-ref'].stops) bad.push('fg-scr');
    if (vals['fg-srgb'].space !== 'srgb' || vals['fg-srgb'].stops === vals['fg-ref'].stops) bad.push('fg-srgb-override');
    failed ||= bad.length > 0;
    console.log(`${name}, Rec. 2020 screen parts & target overrides: ${bad.length ? `FAIL (${bad.join(', ')})` : '26 of 26 pass'}`);
  }
}
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
