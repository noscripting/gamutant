// The fontless LUTs against the .cube text, tetrahedral for cine and Kodak,
// separable for filmic (trilinear and tetrahedral give the same answer):
//   .gamut-lut-filmic, .gamut-lut-cine, .gamut-lut-kodak (17 knots an axis), .gamut-lut-cine-65 (65)
// One element a LUT, its inputs changed in place: cube vertices, both sides of cell boundaries, inputs outside the
// domain, random points, and the points where the output clamp bends a cell. No fonts, no animations.
// Usage: node test/lut-crush-check.mjs [--source] [--engines=chrome,webkit,firefox]   (SHEET=)
//   --source runs the module's own rules, without a built sheet.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { open, pick, runEngines } from './engines.mjs';
import { compileLiveCubeLut, lutFilmicPart, lutCinePart, lutKodakPart, lutMarkup, makeCubeText } from '../src/modules/lut.mjs';
import { compileIccProfile, proofIccProfile } from '../dist/compiler/icc.mjs';
import { read as readIcc, transform, evalMab, evalClut, evalCurve, parseCube, evalCube } from '../src/vendor/v04-icc.mjs';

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
  : readFileSync(process.env.SHEET ?? new URL('../dist/all.css', import.meta.url), 'utf8');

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

const generated = LUTS.filter(lut => lut.size === 17).map(({ formula, size }) => {
  const name = 'compiled-' + formula;
  const result = compileLiveCubeLut(makeCubeText(formula, size), { name });
  assert.equal(result.registers, 0);
  assert.doesNotMatch(result.css, /@property|@keyframes/);
  assert.match(result.css, /mod\(r,1\)/);
  return { name, formula, size, css: result.css };
});
// An independent affine table exercises the general fit on both sides
// of cells whose spacing is not representable in binary.
const affine = ([r, g, b]) => [.11 + .58*r + .14*g, .2 + .77*g, .1 + .5*b + .2*r];
const general = compileLiveCubeLut(parseCube(makeCubeText(affine, 18)), {
  name: 'compiled-custom', prefix: '--gamut--test-cube-',
});
generated.push({ name: 'compiled-custom', formula: affine, size: 18, css: general.css });
const cases = [...LUTS, ...generated].map((lut) => {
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


// Keep a portable 4x4x4 mAB profile alongside the host ColorSync profiles.
// The even grid has a final odd vertex and every output depends on all inputs.
function sampleProfile() {
  const bytes = Buffer.alloc(144 + 52 + 3 * 64);
  bytes[8] = 4;
  bytes.write('abstRGB Lab ', 12);
  bytes.write('acsp', 36);
  bytes.writeUInt32BE(1, 128);
  bytes.write('A2B0', 132);
  bytes.writeUInt32BE(144, 136);
  bytes.writeUInt32BE(bytes.length - 144, 140);
  bytes.write('mAB ', 144);
  bytes[152] = bytes[153] = 3;
  bytes.writeUInt32BE(32, 168);
  bytes.fill(4, 176, 179);
  bytes[192] = 1;
  for (let i = 196; i < bytes.length; i++) bytes[i] = (i * i + 53 * i + 7) % 251;
  return bytes;
}

function profileCases() {
  const out = [], system = '/System/Library/ColorSync/Profiles/';
  for (const path of [null, system + 'sRGB Profile.icc', system + 'Display P3.icc',
    '/Library/ColorSync/Profiles/Gray Tone.icc', '/Library/ColorSync/Profiles/Sepia Tone.icc']) {
    if (path && !existsSync(path)) continue;
    const data = path ? readFileSync(path) : sampleProfile();
    const t = transform(readIcc(data));
    const matrix = t.kind === 'matrix';
    const css = compileIccProfile(data, 'live');
    const count = (css.match(/@property /g) ?? []).length;
    assert.ok(count <= (matrix ? 3 : 23), path + ' ' + count);
    const rows = Array.from({ length:128 }, (_, i) => [0, 1, 2].map(j => i < 8 ? (i >> j) & 1 :
      i < 26 ? (i - 8) / 17 : ((i * [13, 27, 43][j]) % 107) / 106));
    const want = rows.map(rgb => matrix ?
      [0, 1, 2].map(i => t.columns.reduce((sum, col, j) => sum + col[i] * evalCurve(t.curves[j], rgb[j]), 0)) :
      t.kind === 'mab' ? evalMab(t, rgb) : evalClut(t.dims, 3, t.grid, rgb));
    out.push({ name: path?.split('/').at(-1) ?? 'mAB', css, rows, want, matrix, bits:t.bits });
  }
  return out;
}
const profiles = profileCases();
async function checkProfiles(page, failures, engine) {
  for (const { name, css, rows, want, matrix, bits } of profiles) {
    await page.setContent('<style>' + css + 'i{color:var(--gamut-out)}</style><i class="color-profile-live"></i>');
    const colors = await page.evaluate(rows => {
      const el = document.querySelector('i');
      return rows.map((x, j) => {
        el.style.cssText = j === 0 ? '' : x.map((v, i) => '--gamut-profile-' + (i + 1) + ':calc(' + v + ' + 0)').join(';');
        return getComputedStyle(el).color;
      });
    }, rows);
    const head = matrix ? 'color(xyz-d50 ' : 'lab(';
    let worst = 0, first;
    for (const [i, s] of colors.entries()) {
      const v = s.slice(head.length, -1).split(/\s+/).map(Number);
      const pcs = matrix ? v : [v[0] / 100, (v[1] + 128) / 255, (v[2] + 128) / 255]
        .map(x => bits === 16 ? x * 65280 / 65535 : x);
      const err = s.startsWith(head) ? 255 * Math.max(...want[i].map((x,j) => Math.abs(x - pcs[j]))) : Infinity;
      if (!(err <= .005)) first ??= [i, s, want[i]];
      worst = Math.max(worst, err);
    }
    if (first) failures.push(name + ' peak ' + worst + ' first ' + JSON.stringify(first));
    if (!first) console.log('PASS ' + engine + ' ' + name + ' 128 PCS samples peak /255 ' + worst);
  }

  const proof = '/System/Library/ColorSync/Profiles/Generic CMYK Profile.icc';
  if (!existsSync(proof)) return;
  const data = readFileSync(proof), profile = readIcc(data);
  const a = transform(profile), b = transform(profile, 1, 'B2A');
  const sheet = proofIccProfile(data, 'print', ['swatch']);
  assert.equal((sheet.match(/@property /g) ?? []).length, 3);
  await page.setContent('<style>' + sheet + 'i{color:var(--swatch)}</style><i></i>');
  const list = profiles[0].rows.slice(0, 24);
  const answers = await page.evaluate(list => {
    const root = document.documentElement, el = document.querySelector('i');
    root.classList.add('color-proof-print');
    return list.map(([l,a,b]) => {
      root.style.setProperty('--swatch','lab('+l*100+' '+(a*255-128)+' '+(b*255-128)+')');
      return getComputedStyle(el).color;
    });
  }, list);
  const apply = (t,x) => evalClut(t.dims,t.O,t.grid,x);
  for (const [i,s] of answers.entries()) {
    const [l,u,v] = s.slice(4,-1).split(/\s+/).map(Number);
    const ref = apply(a,apply(b,list[i]));
    const err = Math.max(...[l*2.55,u+128,v+128].map((x,j)=>Math.abs(x-ref[j]*255)));
    if (!s.startsWith('lab(') || !(err < .005)) failures.push('four inks at '+i+' '+s+' '+err);
  }
}

await runEngines(pick(), async (engine) => {
  const session = await open(engine);
  try {
    await session.page.setContent(`<style>${css}\n${generated.map(row => row.css).join('\n')}</style>${html}`, { timeout: 120000 });
    const worst = [];
    const failures = [];
    for (const { name, points, want } of cases) {
      const got = await session.page.evaluate(({ name, points }) => {
        const root = document.querySelector(`#lut-${name}`);
        const read = root.querySelector('.read');
        return points.map((rgb) => {
          root.style.setProperty('--gamut-in', `color(srgb ${rgb[0]} ${rgb[1]} ${rgb[2]})`);
          return getComputedStyle(read).backgroundColor;
        });
      }, { name, points });
      let max = 0, at = '';
      got.forEach((color, i) => {
        const channels = /^color\(srgb ([^)/]+)/.exec(color)?.[1].trim().split(/\s+/).map(Number);
        const error = channels?.length === 3 && channels.every(Number.isFinite)
          ? 255 * Math.max(...channels.map((x, c) => Math.abs(x - want[i][c]))) : Infinity;
        if (error > max) { max = error; at = `${points[i].map((x) => +x.toFixed(6))} got ${color}, want ${want[i].map((x) => +x.toFixed(6))}`; }
      });
      worst.push(`${name} ${max.toFixed(4)}`);
      if (!(max <= TOLERANCE)) failures.push(`${name}: ${max.toFixed(4)}/255 at ${at}`);
    }
    // The 65-knot switch is private to its own element. A nested 17-knot
    // transform must keep its resolution when the ancestor changes class.
    const nested = await session.page.evaluate(() => {
      const outer = document.createElement('div');
      document.body.append(outer);
      const nodes = ['cine', 'kodak', 'filmic'].map(name => {
        const node = document.querySelector('#lut-' + name);
        outer.append(node);
        node.style.setProperty('--gamut-in', 'color(srgb .839 .002 .598)');
        return node.querySelector('.read');
      });
      return ['', 'gamut-lut-cine-65', ''].map(cls => {
        outer.className = cls;
        return nodes.map(node => getComputedStyle(node).backgroundColor);
      });
    });
    if (!nested.every(values => values.every((value, i) => value === nested[0][i])))
      failures.push('nested look changed grid: ' + JSON.stringify(nested));
    const animations = await session.page.evaluate(() => document.getAnimations().length);
    if (animations) failures.push(`${animations} animations`);
    await checkProfiles(session.page, failures, engine[0]);
    assert.equal(failures.length, 0, `${engine[0]}:\n  ${failures.join('\n  ')}`);
    console.log(`PASS ${engine[0]}: ${cases.reduce((n, c) => n + c.points.length, 0)} live inputs, max /255: ${worst.join(', ')}; 0 animations`);
  } finally {
    await session.close();
  }
});
