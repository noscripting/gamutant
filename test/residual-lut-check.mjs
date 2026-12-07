// Compare the 65-cube to independent trilinear interpolation of the original
// .cube, including both sides of every octant and refinement boundary: the
// shipped .gamut-lut-cine-65, which carries no font, and compileResidualLut's
// own rules for a table that comes as text. --source runs the compiler alone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, pick, runEngines } from './engines.mjs';
import { makeCubeText, compileResidualLut, lutMarkup } from '../build/modules/lut.mjs';
import { parseCube, evalCube } from './vendor/v01-icc.mjs';

const text = makeCubeText('cine', 65), cube = parseCube(text);
const compiled = compileResidualLut({ cubeText: text });
assert.equal(compiled.knots, 274625);
assert.ok(compiled.retained < compiled.knots / 4 && compiled.maxKnotError255 <= 0.5);
const subjects = [{ label: 'compiler', css: compiled.css, faces: compiled.pages }];
if (!process.argv.includes('--source')) {
  subjects.push({ label: 'shipped', css: readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8'), faces: 0 });
}
const samples = [[0, 0, 0], [1, 1, 1], [1, 0, 1], [0, 1, 1]];
for (const k of [0.25, 0.5, 0.75]) {
  for (const delta of [-1 / 262144, 0, 1 / 262144])
    for (const a of [0.07, 0.49, 0.97]) samples.push([k + delta, a, 1 - a], [a, k + delta, 1], [1, a, k + delta]);
}
let state = 19;
const rand = () => (state = state * 16807 % 2147483647) / 2147483647;
for (let i = 0; i < 256; i++) samples.push(Array.from({ length: 3 }, () => i % 2 ? rand() : Math.round(rand() * 64) / 64));
console.log(`65³ compiled from a ${compiled.baseSize}³ rank-${compiled.rank} fit, ${compiled.retained} stored corrections, ${compiled.tiles} octants, ${compiled.pages} font pages, ${compiled.fontBytes} font bytes, worst node error ${compiled.maxKnotError255.toFixed(4)}/255`);

await runEngines(pick(), async (engine) => {
  for (const { label, css, faces } of subjects) {
    const session = await open(engine);
    try {
      await session.page.setContent(`<style>${css}</style>${lutMarkup('cine-65', { id: 'lut', residual: label === 'compiler', inner: '<i class="read" style="background:var(--gamut-out)"></i>' })}`);
      const used = await session.page.evaluate(async () => {
        const found = [...document.fonts].filter((f) => /^gamut-lut-cine-65-\d+$/.test(f.family.replace(/["']/g, '')));
        await Promise.all(found.map((f) => f.load())); await document.fonts.ready;
        return found.length;
      });
      assert.equal(used, faces, `${engine[0]} ${label}: font faces`);
      let worst = 0, index = 0;
      for (let offset = 0; offset < samples.length; offset += 48) {
        const got = await session.page.evaluate((batch) => {
          const root = document.querySelector('#lut'), out = root.querySelector('.read');
          return batch.map((rgb) => {
            ['r','g','b'].forEach((c, i) => root.style.setProperty('--gamut-lut-' + c, rgb[i]));
            return getComputedStyle(out).backgroundColor;
          });
        }, samples.slice(offset, offset + 48));
        for (const actual of got) {
          const rgb = samples[index++], want = evalCube(cube, rgb);
          const s = /^color\(srgb ([^)]+)\)$/.exec(actual)?.[1].split(/\s+/).map(Number);
          assert.equal(s?.length, 3, `${engine[0]} ${label} ${rgb}: ${actual}`);
          const error = 255 * Math.max(...s.map((v, j) => Math.abs(v - want[j])));
          assert.ok(error <= 0.5, `${engine[0]} ${label} ${rgb}: ${s} vs ${want}, error ${error}/255`);
          worst = Math.max(worst, error);
        }
      }
      assert.equal(await session.page.evaluate(() => document.getAnimations().length), 0);
      console.log(`PASS ${engine[0]} ${label}: ${samples.length} live inputs, max ${worst.toFixed(4)}/255`);
    } finally { await session.close(); }
  }
});
