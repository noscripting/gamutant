// Sparse, signed trilinear corrections to a coarse Tucker fit. Each refinement
// level adds only the nodal errors that exceed its budget. At the last level
// both the source cube and the corrected fit are trilinear in each source cell.
import { buildDualSignAvarFont } from './v18-var.mjs';
import { parseCube, evalClut, evalCube } from './v03-icc.mjs';
import { metricRuns } from './v19-metric-runs.mjs';
import { compileTensorLut, makeCubeText } from './v08-tensor-lut.mjs';

const channels = ['r', 'g', 'b'];
const tags = ['RR00', 'GG00', 'BB00'];
const pos = (i, j, k, n) => ((i * n + j) * n + k) * 3;
const firstGlyph = 0xe000;
const fontSize = 100;

function levelsFor(cells) {
  const levels = [cells];
  while (cells % 2 === 0) { cells /= 2; levels.unshift(cells); }
  if (levels[0] > 1) levels.unshift(1);
  return levels;
}

function correctionPages(cube, base, baseSize, budget) {
  const cells = cube.size - 1;
  const coarse = new Float64Array(baseSize ** 3 * 3);
  for (let r = 0; r < baseSize; r++) for (let g = 0; g < baseSize; g++) for (let b = 0; b < baseSize; b++) {
    const input = [r, g, b].map((n) => n / (baseSize - 1));
    coarse.set(base.evaluateTucker(input, { clip: false }), pos(r, g, b, baseSize));
  }
  const dims = [baseSize, baseSize, baseSize];
  const residual = new Float64Array(cube.grid.length);
  let maxDelta = 0;
  for (let i = 0; i < cube.size; i++) for (let j = 0; j < cube.size; j++) for (let k = 0; k < cube.size; k++) {
    const p = pos(i, j, k, cube.size);
    const approx = evalClut(dims, 3, coarse, [i / cells, j / cells, k / cells]);
    for (let c = 0; c < 3; c++) {
      residual[p + c] = cube.grid[p + c] - approx[c];
      maxDelta = Math.max(maxDelta, Math.abs(residual[p + c]));
    }
  }
  const scale = Math.min(262144, Math.floor(15000 / (maxDelta + budget)));
  if (scale < 1) throw new RangeError('LUT residual exceeds the signed font range');
  const tiles = new Map();
  let previous = null, kept = 0, maxError = 0;
  for (const div of levelsFor(cells)) {
    const n = div + 1, stride = cells / div, next = new Float64Array(n ** 3 * 3);
    for (let r = 0; r < n; r++) for (let g = 0; g < n; g++) for (let b = 0; b < n; b++) {
      const coord = [r / div, g / div, b / div];
      const before = previous ? evalClut(previous.dims, 3, previous.values, coord) : [0, 0, 0];
      const p = pos(r * stride, g * stride, b * stride, cube.size), local = pos(r, g, b, n);
      const deltas = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const delta = residual[p + c] - before[c];
        if (Math.abs(delta) > budget) deltas[c] = Math.round(delta * scale);
        next[local + c] = before[c] + deltas[c] / scale;
        if (div === cells) maxError = Math.max(maxError, Math.abs(next[local + c] - residual[p + c]));
      }
      if (!deltas.some(Boolean)) continue;
      kept++;
      // Octants partition the stored nodes. Tents reach past tile boundaries,
      // so their native advance sum also interpolates across those boundaries.
      const tile = coord.reduce((a, x) => a * 2 + +(x >= 0.5), 0);
      if (!tiles.has(tile)) tiles.set(tile, []);
      const knot = (j) => Math.round(4096 + 8192 * j / div);
      const region = [r, g, b].map((j) => [j ? knot(j - 1) : 0, knot(j), j < div ? knot(j + 1) : 16384]);
      tiles.get(tile).push({ div, region, deltas });
    }
    previous = { dims: [n, n, n], values: next };
  }
  const pages = [];
  for (const entries of tiles.values()) {
    // Keep the ItemVariationData column index and HarfBuzz work per face bounded.
    for (let start = 0; start < entries.length; start += 2048) pages.push(entries.slice(start, start + 2048));
  }
  return { pages, scale, kept, tileCount: tiles.size, maxError255: 255 * maxError };
}

function makePage(family, page, pageIndex) {
  const code = firstGlyph + pageIndex * 3;
  if (code + 2 > 0xf8ff) throw new RangeError('too many residual font pages for the private-use character range');
  const advances = channels.map((_, c) => {
    const lows = new Map();
    for (const { div, deltas } of page) lows.set(div, Math.min(lows.get(div) ?? 0, deltas[c]));
    // The nonnegative trilinear weights at each level sum to one. Even the
    // most negative contribution from every level leaves a positive advance.
    const advance = 2 - [...lows.values()].reduce((a, b) => a + b, 0);
    if (advance > 32767) throw new RangeError('residual advance exceeds the font metric range');
    return advance;
  });
  const { bytes } = buildDualSignAvarFont({
    family: `${family}-${pageIndex}`, axes: tags.map((tag) => ({ tag, min: 0, def: 0, max: 16384 })),
    regions: page.map((t) => t.region), items: [page.map(() => 0), ...channels.map((_, c) => page.map((t) => t.deltas[c]))],
    advances: [1000, ...advances], segments: [[code, code + 2, 1 - code]], format: 'woff',
  });
  const rule = `@font-face { font-family: '${family}-${pageIndex}'; unicode-range: U+${code.toString(16)}-${(code + 2).toString(16)}; src: url(data:font/woff;base64,${Buffer.from(bytes).toString('base64')}) format('woff'); }`;
  return { code, rule, advances, bytes: bytes.length };
}

const stemOf = (name, classPrefix) => `${classPrefix}lut-${name}`;
function readRuns(stem, family, pages) {
  return metricRuns(stem, channels.map((name, channel) => ({
    name, property: `--${family}-d${name}`, offset: pages.reduce((a, p) => a + p.advances[channel], 0),
    text: pages.map((p) => String.fromCodePoint(p.code + channel)).join(''),
  })), fontSize);
}

export function residualLutMarkup(name, { id = '', r = 0.5, g = 0.5, b = 0.5, inner = '', classPrefix = 'gamut-' } = {}) {
  const stem = stemOf(name, classPrefix), layout = readRuns(stem, `gamut-lut-${name}`, []);
  return `<div${id ? ` id="${id}"` : ''} class="${stem}" style="--gamut-lut-r:${r};--gamut-lut-g:${g};--gamut-lut-b:${b}">${layout.markup(inner)}</div>`;
}

export function compileResidualLut({ name = 'cine-65', cubeText, rank = 4, tolerance255 = 0.5, classPrefix = 'gamut-' } = {}) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError('invalid LUT name');
  if (!Number.isSafeInteger(rank) || rank < 1) throw new RangeError('rank must be a positive integer');
  if (!Number.isFinite(tolerance255) || tolerance255 <= 0) throw new RangeError('tolerance255 must be positive');
  const cube = parseCube(cubeText);
  if (cube.size < 2 || cube.size > 65 || cube.grid.some((v) => !Number.isFinite(v) || v < 0 || v > 1))
    throw new RangeError('residual LUTs accept 2..65 knots per axis and finite normalized RGB outputs');
  if (cube.domMin.length !== 3 || cube.domMax.length !== 3 || !cube.domMin.every((v, c) =>
    Number.isFinite(v) && Number.isFinite(cube.domMax[c]) && v < cube.domMax[c]))
    throw new RangeError('invalid LUT domain');
  const baseSize = 1 + Math.max(...levelsFor(cube.size - 1).filter((v) => v <= 16));
  const base = compileTensorLut({
    name, rank: Math.min(rank, baseSize), cubeText: makeCubeText((u) => evalClut(cube.dims, 3, cube.grid, u), baseSize),
  });
  // Leave a numerical margin for variation-axis, glyph and layout rounding.
  const data = correctionPages(cube, base, baseSize, 0.68 * tolerance255 / 255);
  const stem = stemOf(name, classPrefix), family = `gamut-lut-${name}`, prefix = `--gamut--${name}`;
  const pages = data.pages.map((page, i) => makePage(family, page, i));
  const layout = readRuns(stem, family, pages);
  const coords = channels.map((c) => `${prefix}-${c}`);
  const xyz = coords.map((p, i) => `${p}: clamp(0, (var(--gamut-lut-${channels[i]}, 0) - ${cube.domMin[i]}) / ${cube.domMax[i] - cube.domMin[i]}, 1);`);
  const fit = base.scalarBasis(coords, prefix);
  const vars = [...coords, ...fit.factors.map((f) => f.name)].map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  const axes = tags.map((tag, i) => `"${tag}" calc(4096 + 8192 * var(${coords[i]}))`).join(', ');
  const outputs = channels.map((c, i) => `--gamut-lut-out-${c}: clamp(0, ${fit.channels[i]} + var(--${family}-d${c}, 0) / ${data.scale}, 1);`);
  const families = pages.map((_, i) => `'${family}-${i}'`).join(', ') || 'serif';
  const css = [...pages.map((p) => p.rule), layout.css, ...vars,
    `.${stem} { ${xyz.join(' ')} font: ${fontSize}px/1 ${families}; font-variation-settings: ${axes}; font-synthesis: none; letter-spacing: 0; word-spacing: 0; }`,
    `.${stem}-out { ${fit.factors.map((f) => `${f.name}: calc(${f.expr});`).join(' ')} ${outputs.join(' ')} --gamut-out: color(srgb var(--gamut-lut-out-r) var(--gamut-lut-out-g) var(--gamut-lut-out-b)); }`,
  ].join('\n');
  return { css, markup: (opts) => residualLutMarkup(name, { ...opts, classPrefix }), evaluateCube: (rgb) => evalCube(cube, rgb),
    knots: cube.size ** 3, baseSize, rank: base.rank, retained: data.kept, tiles: data.tileCount, pages: pages.length,
    fontBytes: pages.reduce((a, p) => a + p.bytes, 0), maxKnotError255: data.maxError255 };
}
