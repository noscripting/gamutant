import { liveGradePart, affineLivePart, relightLivePart } from './live-grade-gpu.mjs';
import { liveMediaParts } from './live-media.mjs';

let filterCache;
const spriteCache = new Map();

export function filterEntries() {
  if (filterCache) return filterCache;
  const media = liveMediaParts();
  filterCache = {
    'grade-live': liveGradePart(),
    'affine-live': affineLivePart(),
    'relight-live': relightLivePart(),
    ...Object.fromEntries(Object.entries(media).map(([k, v]) => [k, { css: v.css, markup: v.markup }])),
  };
  return filterCache;
}

const LIVE_GRADE_PARTS = ['grade-live', 'affine-live', 'relight-live'];
function selectFilterNames(all, { group = 'photo', parts = null } = {}) {
  return parts
    ? parts
    : group === 'dither'
      ? ['dither']
      : group === 'grade-live'
        ? LIVE_GRADE_PARTS
        : group === 'all'
          ? Object.keys(all)
          : Object.keys(all).filter((k) => k !== 'dither' && !LIVE_GRADE_PARTS.includes(k));
}

// Build a combined hidden <svg> filter sprite for live resolution-independent GPU filters.
// group: 'photo' (default, live photo/accessibility filters excluding dither PNGs and grade-live's 76 KB table),
// 'dither' (Bayer/halftone PNGs), 'grade-live' (3x3 programmable color-grade filter), or 'all'.
// parts: optional array of specific filter part names to include.
// idPrefix: optional per-instance prefix (e.g. 'card-a-') prepended to every filter id to prevent DOM ID collisions.
export function filtersSvg({ group = 'photo', parts = null, idPrefix = '' } = {}) {
  const all = filterEntries();
  const names = selectFilterNames(all, { group, parts });
  for (const part of names) {
    if (!all[part]) throw new Error(`filtersSvg: unknown filter part "${part}"`);
  }
  const key = parts ? `parts:${names.join('\0')}` : `group:${group}`;
  let baseSvg = spriteCache.get(key);
  if (!baseSvg) {
    const defs = [], seen = new Set();
    for (const part of names) {
      const entry = all[part];
      const svgs = entry.markup.match(/<svg\b[\s\S]*?<\/svg>/g);
      if (!svgs) continue;
      for (const raw of svgs.join('').match(/<filter\b[\s\S]*?<\/filter>/g) ?? []) {
        const id = raw.match(/\bid="([^"]+)"/)?.[1];
        if (!id) throw new Error(`filtersSvg: filter in ${part} missing id`);
        if (seen.has(id)) throw new Error(`filtersSvg: duplicate filter id "${id}" in ${part}`);
        seen.add(id);
        defs.push(raw);
      }
    }
    baseSvg = `<svg class="gamut-filters-svg" xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute;width:0;height:0;pointer-events:none"><defs>${defs.join('')}</defs></svg>`;
    spriteCache.set(key, baseSvg);
  }
  return idPrefix ? baseSvg.replace(/\bid="(gamut-[^"]+)"/g, (_, id) => `id="${idPrefix}${id}"`) : baseSvg;
}

// Build the matching CSS rules for the standalone SVG GPU filter kit (filters/filters.css).
// Uses `@layer gamutant` by default and rewrites url(#gamut-...) when idPrefix is supplied.
export function filtersCss({ group = 'all', parts = null, idPrefix = '', layer = 'gamutant', classPrefix = 'gamut-' } = {}) {
  const all = filterEntries();
  const names = selectFilterNames(all, { group, parts });
  const rules = names.map((part) => {
    const entry = all[part];
    if (!entry) throw new Error(`filtersCss: unknown filter part "${part}"`);
    let css = entry.css.replace(/\.([a-z][a-z0-9-]*)/g, (m, cls) => (cls.startsWith(classPrefix) ? m : `.${classPrefix}${cls}`));
    if (idPrefix) css = css.replace(/url\(#(gamut-[^)]+)\)/g, (_, id) => `url(#${idPrefix}${id})`);
    return css;
  });
  const body = rules.join('\n');
  return layer ? `@layer ${layer}{\n${body}\n}` : body;
}
