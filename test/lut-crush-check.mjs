// The fontless LUT parts (build/modules/lut.mjs) against trilinear interpolation of the .cube text each one stands for:
//   .gamut-lut-filmic, .gamut-lut-cine, .gamut-lut-kodak (17 knots an axis), .gamut-lut-cine-65 (65)
// One element a LUT, its inputs changed in place: cube vertices, both sides of cell boundaries, inputs outside the
// domain, random points, and the points where the output clamp bends a cell. No fonts, no animations.
// Usage: node test/lut-crush-check.mjs [--source] [--engines=chrome,webkit,firefox]   (SHEET=)
//   --source runs the module's own rules, without a built sheet.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, pick, runEngines } from './engines.mjs';
import { lutFilmicPart, lutCinePart, lutKodakPart, lutMarkup, makeCubeText } from '../build/modules/lut.mjs';
import { parseCube, evalCube } from './vendor/v01-icc.mjs';

const TOLERANCE = 0.05;   // /255
const module = [lutFilmicPart(), lutCinePart(), lutKodakPart()];
for (const css of module) assert.doesNotMatch(css, /@font-face|url\(|@keyframes|animation/);

const source = () => {
  // the sheet's classes are gamut-<name> and its head registers --gamut-out once
  const rules = module.join('\n').replace(/\.lut-/g, '.gamut-lut-');
  const seen = new Set();
  return `@property --gamut-out{syntax:'<color>';inherits:true;initial-value:transparent}\n${rules.replace(
    /@property (--[\w-]+)\{[^}]*\}/g, (rule, name) => (seen.has(name) ? '' : (seen.add(name), rule)))}`;
};
const css = process.argv.includes('--source') ? source()
  : readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8');

const LUTS = [
  { name: 'filmic', formula: 'filmic', size: 17 },
  { name: 'cine', formula: 'cine', size: 17 },
  { name: 'cine-65', formula: 'cine', size: 65 },
  { name: 'kodak', formula: 'kodak', size: 17 },
];

let state = 19;
const rand = () => (state = (state * 16807) % 2147483647) / 2147483647;
function inputs({ size }, cube) {
  const cells = size - 1;
  const out = [];
  for (const r of [0, 1]) for (const g of [0, 1]) for (const b of [0, 1]) out.push([r, g, b]);
  for (const k of [1, cells >> 2, cells >> 1, cells - 1]) {
    for (const delta of [-1 / 262144, 0, 1 / 262144]) {
      const x = k / cells + delta;
      out.push([x, 0.07, 0.93], [0.49, x, 1], [1, 0.97, x], [x, x, x]);
    }
  }
  out.push([-0.5, 0.4, 1.7], [2, -1, 0.5], [0.3, 1.2, -0.2]);
  for (let i = 0; i < 300; i++) out.push([rand(), rand(), rand()]);
  // where interpolating clamped vertices differs most from clamping the interpolation: the middle of the cells
  // whose vertices straddle 0 or 1
  const kinks = [];
  for (let i = 0; i < 4000 && kinks.length < 100; i++) {
    const cell = [0, 1, 2].map(() => Math.floor(rand() * cells));
    const ends = [];
    for (let k = 0; k < 8; k++) ends.push(evalCube(cube, cell.map((c, axis) => (c + ((k >> (2 - axis)) & 1)) / cells)));
    if ([0, 1, 2].some((c) => ends.some((e) => e[c] === 0 || e[c] === 1) && ends.some((e) => e[c] > 0 && e[c] < 1))) {
      kinks.push(cell.map((c) => (c + 0.5) / cells));
    }
  }
  return [...out, ...kinks];
}

// Exact Kasson/Sakamoto 6-simplex tetrahedral .cube lookup oracle
function evalCubeTetra(cube, rgb) {
  const N = cube.size, N1 = N - 1;
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const [cr, cg, cb] = rgb.map(clamp);
  const rx = cr * N1, gx = cg * N1, bx = cb * N1;
  const r0 = Math.min(N - 2, Math.floor(rx)), g0 = Math.min(N - 2, Math.floor(gx)), b0 = Math.min(N - 2, Math.floor(bx));
  const fr = rx - r0, fg = gx - g0, fb = bx - b0;
  const at = (dr, dg, db) => {
    const i = (((r0 + dr) * N + (g0 + dg)) * N + (b0 + db)) * 3;
    return [cube.grid[i], cube.grid[i + 1], cube.grid[i + 2]];
  };
  const v000 = at(0, 0, 0), v111 = at(1, 1, 1);
  let w0, w1, w2, w3, v1, v2;
  if (fr >= fg) {
    if (fg >= fb) { w0 = 1 - fr; w1 = fr - fg; w2 = fg - fb; w3 = fb; v1 = at(1, 0, 0); v2 = at(1, 1, 0); }
    else if (fr >= fb) { w0 = 1 - fr; w1 = fr - fb; w2 = fb - fg; w3 = fg; v1 = at(1, 0, 0); v2 = at(1, 0, 1); }
    else { w0 = 1 - fb; w1 = fb - fr; w2 = fr - fg; w3 = fg; v1 = at(0, 0, 1); v2 = at(1, 0, 1); }
  } else {
    if (fb > fg) { w0 = 1 - fb; w1 = fb - fg; w2 = fg - fr; w3 = fr; v1 = at(0, 0, 1); v2 = at(0, 1, 1); }
    else if (fb > fr) { w0 = 1 - fg; w1 = fg - fb; w2 = fb - fr; w3 = fr; v1 = at(0, 1, 0); v2 = at(0, 1, 1); }
    else { w0 = 1 - fg; w1 = fg - fr; w2 = fr - fb; w3 = fb; v1 = at(0, 1, 0); v2 = at(1, 1, 0); }
  }
  return [0, 1, 2].map((c) => w0 * v000[c] + w1 * v1[c] + w2 * v2[c] + w3 * v111[c]);
}

const cases = LUTS.map((lut) => {
  const cube = parseCube(makeCubeText(lut.formula, lut.size));
  const points = inputs(lut, cube);
  // the domain is [0, 1]: inputs outside it read as its ends
  return {
    ...lut,
    points,
    want: lut.name === 'filmic'
      ? points.map((p) => evalCube(cube, p.map((x) => Math.max(0, Math.min(1, x)))))
      : points.map((p) => evalCubeTetra(cube, p)),
  };
});
const html = cases.map(({ name }) => lutMarkup(name, {
  id: `lut-${name}`, inner: '<i class="read" style="display:block;width:4px;height:4px;background:var(--gamut-out)"></i>',
})).join('');

await runEngines(pick(), async (engine) => {
  const session = await open(engine);
  try {
    await session.page.setContent(`<style>${css}</style>${html}`, { timeout: 120000 });
    const worst = [];
    const failures = [];
    for (const { name, points, want } of cases) {
      const got = await session.page.evaluate(({ name, points }) => {
        const root = document.querySelector(`#lut-${name}`);
        const read = root.querySelector('.read');
        return points.map((rgb) => {
          ['r', 'g', 'b'].forEach((c, i) => root.style.setProperty(`--gamut-lut-${c}`, rgb[i]));
          const style = getComputedStyle(root);
          return {
            color: getComputedStyle(read).backgroundColor,
            numbers: ['r', 'g', 'b'].map((c) => style.getPropertyValue(`--gamut-lut-out-${c}`)),
          };
        });
      }, { name, points });
      let max = 0, at = '';
      got.forEach(({ color, numbers }, i) => {
        const channels = /^color\(srgb ([^)/]+)/.exec(color)?.[1].trim().split(/\s+/).map(Number);
        const values = [channels, numbers.map(Number)];
        for (const value of values) {
          const error = value?.length === 3 && value.every(Number.isFinite)
            ? 255 * Math.max(...value.map((x, c) => Math.abs(x - want[i][c]))) : Infinity;
          if (error > max) { max = error; at = `${points[i].map((x) => +x.toFixed(6))} got ${color}, want ${want[i].map((x) => +x.toFixed(6))}`; }
        }
      });
      worst.push(`${name} ${max.toFixed(4)}`);
      if (!(max <= TOLERANCE)) failures.push(`${name}: ${max.toFixed(4)}/255 at ${at}`);
    }
    const animations = await session.page.evaluate(() => document.getAnimations().length);
    if (animations) failures.push(`${animations} animations`);
    assert.equal(failures.length, 0, `${engine[0]}:\n  ${failures.join('\n  ')}`);
    console.log(`PASS ${engine[0]}: ${cases.reduce((n, c) => n + c.points.length, 0)} live inputs, max /255: ${worst.join(', ')}; 0 animations`);
  } finally {
    await session.close();
  }
});
