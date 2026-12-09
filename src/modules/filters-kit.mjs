// Lightweight runtime kit reader for dist/compiler/filters.mjs: slices shipped dist/filters/*.svg and dist/filters/filters.css
// with byte-identical parity to modules/filters-svg.mjs without bundling build-time filter generators.
import { existsSync, readFileSync } from 'node:fs';

let kitCache;
const spriteCache = new Map();

function loadKit() {
  if (kitCache) return kitCache;
  const dir = ['../filters/', '../dist/filters/', '../../dist/filters/']
    .map((p) => new URL(p, import.meta.url))
    .find((u) => existsSync(new URL('filters.css', u))) ?? new URL('../filters/', import.meta.url);
  const read = (file) => readFileSync(new URL(file, dir), 'utf8').trim();
  const cssRaw = read('filters.css');
  const body = cssRaw.match(/@layer\s+gamutant\{\n([\s\S]*?)\n\}/)?.[1] ?? '';
  const parts = new Map();
  for (const line of body.split('\n')) {
    const name = line.match(/^\.gamut-([a-z0-9-]+)/)?.[1];
    if (!name) continue;
    const ids = new Set([...line.matchAll(/url\(#(gamut-[^)]+)\)/g)].map((m) => m[1]));
    parts.set(name, { css: line, ids });
  }
  const sprites = {
    'grade-live': read('grade-live.svg'),
    photo: read('photo.svg'),
    dither: read('dither.svg'),
  };
  const filtersById = new Map();
  const spriteOrder = [];
  for (const svg of [sprites['grade-live'], sprites.photo, sprites.dither]) {
    for (const raw of svg.match(/<filter\b[\s\S]*?<\/filter>/g) ?? []) {
      const id = raw.match(/\bid="([^"]+)"/)?.[1];
      if (id) {
        filtersById.set(id, raw);
        spriteOrder.push(id);
      }
    }
  }
  kitCache = { parts, sprites, filtersById, spriteOrder };
  return kitCache;
}

const LIVE_GRADE_PARTS = ['grade-live', 'affine-live', 'relight-live'];
function selectFilterNames(parts, { group = 'photo', parts: pick = null } = {}) {
  const keys = [...parts.keys()];
  return pick
    ? pick
    : group === 'dither'
      ? ['dither']
      : group === 'grade-live'
        ? LIVE_GRADE_PARTS
        : group === 'all'
          ? keys
          : keys.filter((k) => k !== 'dither' && !LIVE_GRADE_PARTS.includes(k));
}

export function filtersSvg({ group = 'photo', parts = null, idPrefix = '' } = {}) {
  const kit = loadKit();
  const names = parts ? [...parts] : null;
  if (names) {
    for (const part of names) {
      if (!kit.parts.has(part)) throw new Error(`filtersSvg: unknown filter part "${part}"`);
    }
  }
  const key = names ? `parts:${names.join('\0')}` : `group:${group}`;
  let baseSvg = spriteCache.get(key);
  if (!baseSvg) {
    if (!names && (group === 'photo' || group === 'dither' || group === 'grade-live')) {
      baseSvg = kit.sprites[group];
    } else {
      const picked = selectFilterNames(kit.parts, { group, parts: names });
      const defs = [], seen = new Set();
      for (const part of picked) {
        const entry = kit.parts.get(part);
        if (!entry) throw new Error(`filtersSvg: unknown filter part "${part}"`);
        for (const id of kit.spriteOrder) {
          if (!entry.ids.has(id) || seen.has(id)) continue;
          seen.add(id);
          defs.push(kit.filtersById.get(id));
        }
      }
      baseSvg = `<svg class="gamut-filters-svg" xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute;width:0;height:0;pointer-events:none"><defs>${defs.join('')}</defs></svg>`;
    }
    spriteCache.set(key, baseSvg);
  }
  return idPrefix ? baseSvg.replace(/\bid="(gamut-[^"]+)"/g, (_, id) => `id="${idPrefix}${id}"`) : baseSvg;
}

export function filtersCss({ group = 'all', parts = null, idPrefix = '', layer = 'gamutant', classPrefix = 'gamut-' } = {}) {
  const kit = loadKit();
  const names = selectFilterNames(kit.parts, { group, parts });
  const rules = names.map((part) => {
    const entry = kit.parts.get(part);
    if (!entry) throw new Error(`filtersCss: unknown filter part "${part}"`);
    let css = classPrefix === 'gamut-' ? entry.css : entry.css.replace(/\.gamut-([a-z0-9-]+)/g, (_, cls) => `.${classPrefix}${cls}`);
    if (idPrefix) css = css.replace(/url\(#(gamut-[^)]+)\)/g, (_, id) => `url(#${idPrefix}${id})`);
    return css;
  });
  const body = rules.join('\n');
  return layer ? `@layer ${layer}{\n${body}\n}` : body;
}
