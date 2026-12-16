// Checks compileLiveLut() (src/modules/live-lut.mjs) in Chrome, WebKit and Firefox: a 16-point table applied by an SVG
// filter to a live CSS color, read from the pixels it paints.
// For each of three tables (a cube that is no product of its axes, the soft-proof preset, lut-kodak):
// - 24 solid swatches, each a color set on its <svg>: the pixel painted must be the table's own trilinear value
//   (compileLiveLut().eval) within 2 of an 8-bit step;
// - one gradient between two floods, read at 15 columns, against the table's value of the color the two floods
//   blend to at that column, within 2 and half a step of the blend;
// - the same after every color changes by setProperty and one frame passes;
// - what is not an opaque sRGB color (lut-kodak): a color past sRGB paints the table's value of the color clipped to
//   it; a translucent one paints the value of its opaque color, opaque, within 3 at half alpha (the flood is stored
//   times its alpha in 8 bits); a fully transparent one has no color left and paints the table's value of black;
// - twelve colors written in a row paint the last one; no animation on the page;
// - a .cube that is not one, or over another domain than 0..1, throws (Node);
// - soft-proof-alarm (the ramp and, with alarm.scale 0, the step), soft-proof-heatmap and the table of an ICC profile
//   (macOS's Generic CMYK, where the file is there): 16 solid swatches, and one <img> of the same 16 colors through
//   the filter made with source: true. The alarm and the heatmap draw after the lookup, from the interpolated de: the
//   pixel must be what that stage paints for a de byte within 2 of the filter's own arithmetic (evalBytes), within 2.
// Prints how far the soft-proof table is from solveSoftProofJs (the table's limit, not the filter's).
// A failing case is listed, every one.  Usage: node test/live-lut-filter-check.mjs  (--engines= narrows)
import { PNG } from 'pngjs';
import { existsSync, readFileSync } from 'node:fs';
import { pick, open } from './engines.mjs';
import { compileLiveLut, LIVE_LUT_PRESETS } from '../src/modules/live-lut.mjs';
let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const byte = () => Math.floor(rnd() * 256), css = (c) => `rgb(${c.join(' ')})`;
const W = 128, N = 24, COLS = 5, TOL = 2;
const fixed = [[0, 0, 0], [255, 255, 255], [255, 0, 0], [0, 255, 0], [0, 0, 255], [17, 34, 51], [16, 33, 50], [254, 1, 128]];
const colors = (n) => [...fixed, ...Array.from({ length: n - fixed.length }, () => [byte(), byte(), byte()])];
const setA = colors(N), setB = [...setA.slice(5), ...setA.slice(0, 5)].map((c, i) => (i % 3 ? c : c.map((v) => 255 - v)));
const gradA = [[200, 60, 40], [30, 120, 220]], gradB = [[20, 200, 90], [240, 230, 30]];
const cubeFn = ([r, g, b]) => [0.5 + 0.5 * Math.sin(3 * r + 2 * g * b), r * g * b + 0.3 * (1 - r) * b, Math.abs(r - g) * (0.3 + 0.7 * b)];
const luts = [['cube', { lutFn: cubeFn }], ['soft-proof', { preset: 'soft-proof' }], ['lut-kodak', { preset: 'lut-kodak' }]];
const PIC = colors(16), CMYK = '/System/Library/ColorSync/Profiles/Generic CMYK Profile.icc';
const drawn = [['soft-proof-alarm', { preset: 'soft-proof-alarm' }], ['soft-proof-alarm as a step', { preset: 'soft-proof-alarm', alarm: { scale: 0 } }], ['soft-proof-heatmap', { preset: 'soft-proof-heatmap' }],
  ...(existsSync(CMYK) ? [['the Generic CMYK profile', { icc: readFileSync(CMYK) }]] : [])];
// the 16 colors as one 128 px picture, 32 px a block
const picUri = (() => { const png = new PNG({ width: W, height: W });
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) png.data.set([...PIC[(y >> 5) * 4 + (x >> 5)], 255], (y * W + x) * 4);
  return `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`; })();
const XS = Array.from({ length: 15 }, (_, i) => 8 + 8 * i);
const bad = [];
{ const rows = (n) => Array.from({ length: n }, () => '0 0 0').join('\n');
  const wrong = [['no size', rows(8)], ['a row short', 'LUT_3D_SIZE 2\n' + rows(7)], ['a row that is not numbers', 'LUT_3D_SIZE 2\n' + rows(7) + '\n0 x 0'], ['a domain from -1', 'DOMAIN_MIN -1 -1 -1\nLUT_3D_SIZE 2\n' + rows(8)], ['a domain to 2', 'DOMAIN_MAX 2 2 2\nLUT_3D_SIZE 2\n' + rows(8)]];
  const opts = [['two sources', { preset: 'lut-kodak', lutFn: (p) => p }], ['no source', {}], ['a preset there is not', { preset: 'nope' }], ['three inputs', { preset: 'lut-kodak', inputs: ['--a', '--b', '--c'] }], ['an input that is no custom property', { preset: 'lut-kodak', inputs: ['color'] }], ['a table of the wrong length', { cube: new Float32Array(30) }],
    ['an alarm color that is no three bytes', { preset: 'soft-proof-alarm', alarm: { color: [300, 0, 0] } }], ['an alarm with a scale under 0', { preset: 'soft-proof-alarm', alarm: { scale: -1 } }],
    ['a source that is no address', { preset: 'lut-kodak', source: '"><script>' }], ['bytes that are no profile', { icc: new Uint8Array(300) }], ['a profile and a preset', { icc: new Uint8Array(300), preset: 'lut-kodak' }]];
  const kept = [...wrong.map(([w, cube]) => [w, { cube }]), ...opts].filter(([, o]) => { try { compileLiveLut(o); return true; } catch { return false; } });
  for (const [what] of kept) bad.push(`compileLiveLut with ${what} did not throw`);
  const two = compileLiveLut({ cube: 'DOMAIN_MIN 0 0 0\nDOMAIN_MAX 1.0 1.0 1.0\nLUT_3D_SIZE 2\n' + [0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${r} ${g} ${b}`))).join('\n') }).eval([51, 102, 204]);
  if (Math.max(...two.map((v, k) => Math.abs(v - [51, 102, 204][k]))) > 1e-3) bad.push(`a 2-point identity .cube with its domain written out gives ${two} for 51 102 204`);
  console.log(`not a table: ${wrong.length + opts.length - kept.length} of ${wrong.length + opts.length} bad inputs throw; a 2-point identity .cube resampled to 16 points gives ${two.map((v) => +v.toFixed(3)).join(' ')} for 51 102 204`); }
{ const s = compileLiveLut({ preset: 'soft-proof' }), ref = LIVE_LUT_PRESETS['soft-proof'], cs = colors(256);
  const e = cs.map((c) => Math.max(...s.eval(c).map((v, k) => Math.abs(v - ref(c.map((x) => x / 255))[k] * 255))));
  // the alarm as a step must flag some of the 16 colors and leave some, or the pixel test above says nothing
  const step = compileLiveLut({ preset: 'soft-proof-alarm', alarm: { scale: 0 } }), on = PIC.filter((c) => step.evalBytes(c).some((v, k) => v !== c[k])).length;
  if (on < 3 || PIC.length - on < 3) bad.push(`the alarm as a step flags ${on} of the ${PIC.length} colors: the check needs both kinds`);
  console.log(`soft-proof-alarm as a step flags ${on} of the ${PIC.length} colors of the picture`);
  console.log(`soft-proof: the 16-point table is ${(e.reduce((a, b) => a + b, 0) / e.length).toFixed(2)} of an 8-bit step from the solver on average, ${Math.max(...e).toFixed(1)} at worst (the table's limit)`); }
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const name = e[0], { browser, page } = await open(e, { viewport: { width: COLS * W, height: COLS * W } });
  for (const [label, opt] of luts) {
    const solid = compileLiveLut({ ...opt, id: 'solid' }), grad = compileLiveLut({ ...opt, id: 'grad', inputs: ['--a', '--b'] });
    const cell = (html, i) => `<div style="position:absolute;left:${(i % COLS) * W}px;top:${Math.floor(i / COLS) * W}px">${html}</div>`;
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>* { margin: 0 } body { background: #808080 } svg { display: block }</style>`
      + setA.map((c, i) => cell(solid.markup({ id: `s${i}`, style: `--gamut-in: ${css(c)}` }), i)).join('')
      + cell(grad.markup({ id: 'g', style: `--a: ${css(gradA[0])}; --b: ${css(gradA[1])}` }), N), { timeout: 120000 });
    const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const measure = async (set, g, tag) => {
      await frame();
      const png = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: COLS * W, height: COLS * W } })), sc = png.width / (COLS * W);
      const at = (x, y) => { const o = (Math.round(y * sc) * png.width + Math.round(x * sc)) * 4; return [png.data[o], png.data[o + 1], png.data[o + 2]]; };
      let worstS = 0, worstG = 0, okS = 0, okG = 0;
      set.forEach((c, i) => { const want = solid.eval(c);
        // four places in the swatch: the filter must give one color everywhere
        const off = Math.max(...[[20, 20], [64, 64], [100, 30], [40, 110]].map(([x, y]) => Math.max(...at((i % COLS) * W + x, Math.floor(i / COLS) * W + y).map((v, k) => Math.abs(v - want[k])))));
        worstS = Math.max(worstS, off);
        if (off <= TOL) okS++; else bad.push(`${name} ${label}${tag} solid ${css(c)}: painted ${at((i % COLS) * W + 64, Math.floor(i / COLS) * W + 64).join(' ')}, the table ${want.map((v) => v.toFixed(1)).join(' ')}, off by ${off.toFixed(1)}`); });
      XS.forEach((x) => { const t = Math.round((x / (W - 1)) * 255) / 255, mid = g[0].map((v, k) => v + (g[1][k] - v) * t), px = at((N % COLS) * W + x, Math.floor(N / COLS) * W + 64);
        // the blend lands on a byte: the nearest table value over the bytes half a step either side
        let off = Infinity; for (let m = 0; m < 27; m++) { const c = mid.map((v, k) => Math.min(255, Math.max(0, Math.round(v) + (Math.floor(m / 3 ** k) % 3) - 1))); if (c.some((v, k) => Math.abs(v - mid[k]) > 1)) continue; off = Math.min(off, Math.max(...grad.eval(c).map((v, k) => Math.abs(v - px[k])))); }
        worstG = Math.max(worstG, off);
        if (off <= TOL) okG++; else bad.push(`${name} ${label}${tag} gradient column ${x}: painted ${px.join(' ')}, the table at ${mid.map((v) => v.toFixed(1)).join(' ')} gives ${grad.eval(mid.map(Math.round)).map((v) => v.toFixed(1)).join(' ')}, off by ${off.toFixed(1)}`); });
      return `${okS} of ${set.length} solid (worst ${worstS.toFixed(2)}), ${okG} of ${XS.length} gradient columns (worst ${worstG.toFixed(2)})`;
    };
    const first = await measure(setA, gradA, '');
    await page.evaluate(([set, g]) => { const svgs = [...document.querySelectorAll('svg')];
      set.forEach((c, i) => svgs[i].style.setProperty('--gamut-in', c)); svgs[set.length].style.setProperty('--a', g[0]); svgs[set.length].style.setProperty('--b', g[1]); }, [setB.map(css), gradB.map(css)]);
    const second = await measure(setB, gradB, ' (changed)');
    console.log(`${name} ${label}: ${first}; after a change ${second}; ${solid.primitives} primitives, ${solid.bytes} B`);
  }
  // what is not an opaque sRGB color, twelve writes in a row, and animations
  { const k = compileLiveLut({ preset: 'lut-kodak', id: 'edge' });
    const EDGE = [['color(display-p3 1 0 0)', [255, 0, 0], 2], ['color(srgb 1.4 -0.2 0.5)', [255, 0, 128], 2], ['color(srgb-linear 4 0.5 -1)', [255, 188, 0], 2], ['rgb(200 60 40 / 0.5)', [200, 60, 40], 3], ['rgb(30 120 220 / 0.5)', [30, 120, 220], 3], ['rgb(200 60 40 / 0)', [0, 0, 0], 2], ['transparent', [0, 0, 0], 2], ['rgb(1 2 3)', [1, 2, 3], 2]];
    const cellAt = (html, i) => `<div style="position:absolute;left:${(i % COLS) * W}px;top:${Math.floor(i / COLS) * W}px">${html}</div>`;
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>* { margin: 0 } body { background: #808080 } svg { display: block }</style>` + EDGE.map(([c], i) => cellAt(k.markup({ id: `e${i}`, style: `--gamut-in: ${c}` }), i)).join(''), { timeout: 120000 });
    const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const shot = async () => { await frame(); const png = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: COLS * W, height: COLS * W } })), sc = png.width / (COLS * W);
      return (i) => { const o = (Math.round((Math.floor(i / COLS) * W + 64) * sc) * png.width + Math.round(((i % COLS) * W + 64) * sc)) * 4; return [png.data[o], png.data[o + 1], png.data[o + 2]]; }; };
    let at = await shot(), okE = 0, worstE = 0;
    EDGE.forEach(([c, bytes, tol], i) => { const want = k.eval(bytes), off = Math.max(...at(i).map((v, j) => Math.abs(v - want[j]))); worstE = Math.max(worstE, off);
      if (off <= tol) okE++; else bad.push(`${name} lut-kodak ${c}: painted ${at(i).join(' ')}, the table at ${bytes.join(' ')} ${want.map((v) => v.toFixed(1)).join(' ')}, off by ${off.toFixed(1)} (${tol} allowed)`); });
    // twelve colors in one task on the last swatch, then one frame: the last one is painted
    const seq = Array.from({ length: 12 }, (_, j) => [(j * 53 + 20) % 256, (j * 97 + 7) % 256, (j * 31 + 90) % 256]);
    await page.evaluate((cols) => { const svg = [...document.querySelectorAll('svg')].at(-1); for (const c of cols) svg.style.setProperty('--gamut-in', c); }, seq.map(css));
    at = await shot();
    const wantL = k.eval(seq.at(-1)), offL = Math.max(...at(EDGE.length - 1).map((v, j) => Math.abs(v - wantL[j])));
    if (offL > TOL) bad.push(`${name} lut-kodak after twelve writes: painted ${at(EDGE.length - 1).join(' ')}, the table at the last (${seq.at(-1).join(' ')}) ${wantL.map((v) => v.toFixed(1)).join(' ')}`);
    const anims = await page.evaluate(() => document.getAnimations().length);
    if (anims) bad.push(`${name}: ${anims} animations on the page`);
    console.log(`${name} lut-kodak edges: ${okE} of ${EDGE.length} (past sRGB, translucent, transparent; worst ${worstE.toFixed(2)}), the last of twelve writes off by ${offL.toFixed(2)}, ${anims} animations`); }
  // what is drawn after the lookup, and a profile's table: on a flood and on a real <img>
  for (const [label, opt] of drawn) {
    const solid = compileLiveLut({ ...opt, id: 'p' }), pic = compileLiveLut({ ...opt, id: 'pic', source: true }), still = compileLiveLut({ ...opt, id: 'still', source: picUri });
    // Firefox leaves a displacement undone when its map comes from the element (Filter Effects 1, feDisplacementMap:
    // a map tainted by SourceGraphic), so the filter on an element is Chrome's and WebKit's; a still picture read by
    // <feImage> is all three's
    const onElement = name !== 'Firefox';
    const cellAt = (html, i) => `<div style="position:absolute;left:${(i % COLS) * W}px;top:${Math.floor(i / COLS) * W}px">${html}</div>`;
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>* { margin: 0 } body { background: #808080 } svg, img { display: block }</style>`
      + PIC.map((c, i) => cellAt(solid.markup({ id: `p${i}`, style: `--gamut-in: ${css(c)}` }), i)).join('')
      + cellAt(`<svg width="0" height="0" style="position:absolute"><defs>${pic.filter('pic')}</defs></svg><img src="${picUri}" width="${W}" height="${W}" style="filter:url(#pic);transform:translateZ(0)">`, PIC.length) + cellAt(still.markup({ id: "still" }), PIC.length + 1), { timeout: 120000 });
    await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const png = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: COLS * W, height: COLS * W } })), sc = png.width / (COLS * W);
    const at = (x, y) => { const o = (Math.round(y * sc) * png.width + Math.round(x * sc)) * 4; return [png.data[o], png.data[o + 1], png.data[o + 2]]; };
    // how far a pixel is from what the filter may paint for the color c
    const off = (s, c, px) => { if (!s.post) return Math.max(...s.eval(c).map((v, k) => Math.abs(v - px[k])));
      const d = s.evalBytes(c, { raw: true })[0]; let best = Infinity;
      for (let b = Math.max(0, d - TOL); b <= Math.min(255, d + TOL); b++) best = Math.min(best, Math.max(...s.post(b, c).map((v, k) => Math.abs(v - px[k]))));
      return best; };
    let okS = 0, okP = 0, okI = 0, worstS = 0, worstP = 0, worstI = 0;
    const block = (cellI, i) => at((cellI % COLS) * W + (i % 4) * 32 + 16, Math.floor(cellI / COLS) * W + (i >> 2) * 32 + 16);
    PIC.forEach((c, i) => {
      const pxS = at((i % COLS) * W + 64, Math.floor(i / COLS) * W + 64), eS = off(solid, c, pxS); worstS = Math.max(worstS, eS);
      if (eS <= TOL) okS++; else bad.push(`${name} ${label} solid ${css(c)}: painted ${pxS.join(' ')}, the filter's arithmetic gives ${solid.evalBytes(c).join(' ')}, off by ${eS.toFixed(1)}`);
      const pxI = block(PIC.length + 1, i), eI = off(still, c, pxI); worstI = Math.max(worstI, eI);
      if (eI <= TOL) okI++; else bad.push(`${name} ${label} still picture block ${css(c)}: painted ${pxI.join(' ')}, the filter's arithmetic gives ${still.evalBytes(c).join(' ')}, off by ${eI.toFixed(1)}`);
      if (!onElement) return;
      const pxP = block(PIC.length, i), eP = off(pic, c, pxP); worstP = Math.max(worstP, eP);
      if (eP <= TOL) okP++; else bad.push(`${name} ${label} <img> block ${css(c)}: painted ${pxP.join(' ')}, the filter's arithmetic gives ${pic.evalBytes(c).join(' ')}, off by ${eP.toFixed(1)}`); });
    console.log(`${name} ${label}: ${okS} of ${PIC.length} solid (worst ${worstS.toFixed(2)}), ${okI} of ${PIC.length} blocks of a still picture (worst ${worstI.toFixed(2)}), ${onElement ? `${okP} of ${PIC.length} blocks of an <img> the filter is put on (worst ${worstP.toFixed(2)})` : "the filter on an <img> skipped: Firefox does no displacement by a map read from the element"}; ${solid.primitives} primitives, ${solid.bytes} B`);
  }
  await browser.close();
}
if (bad.length) console.log(`  ${bad.length} failing:\n  ${bad.join('\n  ')}`);
process.exit(bad.length ? 1 : 0);
