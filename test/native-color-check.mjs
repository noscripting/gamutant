// Live currentColor must work across the whole cube, including missing hues.
// Compare the package against the unfused color-register graph, not samples
// from a table. Keep both versions on the same page for each input change.
import { createRequire } from 'node:module';
import { brotliCompressSync } from 'node:zlib';
import { pick, open } from './engines.mjs';
const { compileSheet } = await import(new URL('../dist/compiler/index.mjs', import.meta.url));
const C = createRequire(import.meta.url)('colorjs.io'), Color = C.default ?? C;
const toRGB = value => {
  const c = new Color(value).to('srgb');
  return [...c.coords.map(v => v ?? 0), c.alpha];
};
const names = ['cam16-vc','hdr-tone','adapt','cvd-sim','lut-filmic','lut-cine','lut-kodak'];
const inputs = ['red', 'black', 'white', 'transparent', 'oklch(.68 .22 none)', 'lch(62 42 none)',
  'hsl(none 33% 66%)', 'hwb(none 12% 25%)', 'rgb(255 10 8/.37123)', 'rgb(255 20 80/0)',
  'oklch(none .2 223)', 'rgb(none 200 30)', 'oklab(.5 none .2)', 'color(srgb-linear -.5 1.4 .23)',
  'color(display-p3 .91 .33 .17)', 'color(rec2020 .12 .78 .56)'];
let seed = 9227;
const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
for (let i = 0; i < 1008; ++i)
  inputs.push('color(' + ['srgb','display-p3','rec2020'][i % 3] + ' ' + [random(),random(),random()].join(' ') + ')');
const cases = [...names,'hdr-tone','hdr-tone'].map((name,index) => {
  const headroom = index < names.length ? '2' : index === names.length ? '1' : '3.5';
  const source = '.chip{color:var(--in);background-color:--gamut-' + name +
    '(currentColor' + (name === 'hdr-tone' ? ',aces,' + headroom + ',srgb' : '') + ')}';
  return { name, source, live: compileSheet(source, { staticFold: false }).css, tree: compileSheet(source).css };
});
let failed = false;
function check(ok, msg) { if (!ok) failed = true; console.log((ok ? 'PASS ' : 'FAIL ') + msg); }
const br = text => brotliCompressSync(text).length;
for (const r of cases) {
  const refs = r.tree.match(/var\(/g)?.length;
  check(refs === 1 && !r.tree.includes('@property') && r.tree.includes('font:-apple-system-body') &&
    br(r.tree) < br(r.live), r.name + ' one input read and zero registers, ' + br(r.live) + ' to ' + br(r.tree) + ' B br11');
}
for (const value of ['--gamut-cam16-fit(currentColor)', '--gamut-zcam(currentColor)', '--gamut-lut-filmic(var(--brand))',
  '--gamut-hdr-tone(currentColor, aces, var(--n), srgb)', '--gamut-adapt(currentColor, var(--from))']) {
  const source = '.chip{background:' + value + '}';
  const kept = compileSheet(source), before = compileSheet(source, { staticFold: false });
  check(kept.css === before.css && !kept.syntax.refused.length, 'live fallback for ' + value);
}
for (const engine of pick()) {
  const { browser, page } = await open(engine);
  try {
    for (const r of cases) {
      await page.setContent('<!doctype html><style>' + r.live.replaceAll('.chip', '.live') +
        r.tree.replaceAll('.chip', '.tree') + '</style><i class="live"></i><i class="tree"></i>');
      const rows = await page.evaluate(colors => {
        const nodes = [...document.querySelectorAll('i')];
        return colors.map(c => {
          for (const node of nodes) node.style.setProperty('--in', c);
          return nodes.map(node => getComputedStyle(node).backgroundColor);
        });
      }, inputs);
      const errors = rows.map(([a,b]) => {
        if (a === b) return 0;
        const x = toRGB(a), y = toRGB(b);
        return 255 * Math.max(...x.map((v, j) => Math.abs(v-y[j])));
      });
      const max = Math.max(...errors), worst = errors.indexOf(max);
      const different = new Set(rows.map(row => row[1])).size;
      check(max <= .12 && different > 20, engine[0] + ' ' + r.name + ' ' + inputs.length +
        ' changes, max ' + max.toFixed(6) + '/255' + (max <= .12 ? '' : ' on ' + inputs[worst] + ' ' + rows[worst]));
    }
  } finally { await browser.close(); }
}
if (failed) process.exitCode = 1;
