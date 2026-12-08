// The part files: the whole sheet (gamutant-all.css) cut to one part each, so a page's build step (or a <link>) carries only the parts it
// imports. Each file is the shipped sheet's own text, never generated apart from it (the passes fold each part, counting a property's readers over the whole sheet):
// the part's rules, the registrations and keyframes they read, its Chrome @function forms and every @function they
// call, cut by a page trimmer (lib/css-trim.mjs) on a page with every class the part's selectors name and a
// call of its function. A function form stays in its part's file: Chrome paints a call to a function no sheet defines
// transparent, past a plain fallback color, where WebKit and Firefox keep the fallback.
//   parts(css, { functions = true }) -> { '<part>': text }; node parts.mjs writes parts/<part>.css from gamutant-all.css
//   and the opt-in SVG GPU filter kit into filters/ (filters.css, photo.svg, dither.svg, grade-live.svg)
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { filtersSvg, filtersCss } from './modules/filters-svg.mjs';
import { cssShadersCss } from './modules/css-shaders.mjs';
import { livePixelShadersCss } from './modules/live-pixel-shaders.mjs';
import { RUNTIME, trim } from './lib/css-trim.mjs';
import { REGISTRY, BUNDLES, BUNDLE_OF, ALL } from './registry.mjs';

const postcss = createRequire(import.meta.url)('postcss');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// each part (registry.mjs) and the classes its selectors pair it with, bare; the sheet's classes are gamut-<name>
// (build.mjs CLASS_PREFIX)
const sheetText = readFileSync(new URL(`../${ALL}`, import.meta.url), 'utf8');
export const CLASS = (name) => `gamut-${name}`;
export const PARTS = Object.fromEntries(REGISTRY.map(({ part, more = [] }) => [part, typeof more === 'function' ? more(sheetText) : more]));

// a page where every selector of the part can match: the classes on 32 siblings (including a live palette list), the first with a child and a grandchild, and a child without them (.gamut-color-equal
// > :not(.gamut-color-equal))
const page = (part, more) => { const c = [part, ...more].map(CLASS).join(' ');
  return `<!doctype html><html><body><div class="${CLASS(part)}"></div><div class="${c}"><div class="${c}"><div class="${c}"></div></div><i></i></div>${`<div class="${c}"></div>`.repeat(31)}</body></html>`; };

// the trimmer cuts again until nothing changes (a cut keeps what the rules it drops read);
// other: the CSS that calls the part's function, so its forms are kept
const cut = (css, html, other) => { for (let k = 0, last = css; k < 4; k++, last = css) { css = trim(css, html, { other, runtime: new RegExp(RUNTIME.source + '|^data-gamut-(?:space|white|cat|surround)$', 'i') }).css; if (css.length === last.length) break; } return css; };

// The trimmer can leave :root or split @layer gamutant blocks empty when their last rule belongs to
// another part. Remove empty shells before comparing cuts to the whole.
function cutRules(body) {
  const root = postcss.parse(body), registered = new Set();
  root.each(rule => {
    if (rule.type !== 'atrule' || rule.name !== 'property') return;
    const text = rule.toString();
    if (registered.has(text)) rule.remove();
    else registered.add(text);
  });
  root.walkRules(':root',rule => {
    if (rule.nodes.length) return;
    let parent = rule.parent;
    rule.remove();
    while (parent.type === 'atrule' && ['media','supports','container','layer'].includes(parent.name) && !parent.nodes.length) {
      const outer = parent.parent;
      parent.remove();
      parent = outer;
    }
  });
  // Prune any remaining empty @layer / @media / @supports / @container block (preserve statement `@layer a, b;` where nodes is undefined).
  let pruned = true;
  while (pruned) {
    pruned = false;
    root.walkAtRules((at) => {
      if (['media', 'supports', 'container', 'layer'].includes(at.name) && Array.isArray(at.nodes) && at.nodes.length === 0) {
        at.remove();
        pruned = true;
      }
    });
  }
  return root;
}

// the parts that include others' code: each holder's copyright and what was taken and changed (registry.mjs from;
// LICENSE-THIRD-PARTY has the notices)
const FROM = Object.fromEntries(REGISTRY.map(({ part, from = [] }) => [part, from]));

export function parts(source = null) {
  const byBundle = source && typeof source === 'object'
    ? source
    : source === null
      ? Object.fromEntries(Object.values(BUNDLES).map((b) => [b.file, readFileSync(new URL(`../${b.file}`, import.meta.url), 'utf8')]))
      : null;
  const out = {};
  for (const [part, more] of Object.entries(PARTS)) {
    const srcCss = byBundle ? byBundle[BUNDLES[BUNDLE_OF[part]].file] : source;
    const fns = new Set([...srcCss.matchAll(/@function (--[\w-]+)\(/g)].map((m) => m[1]));
    const own = `--gamut-${part}`;
    const body = cut(srcCss, page(part, more), fns.has(own) ? `i { color: ${own}(); }` : '');
    // registrations once each
    const rules = cutRules(body);
    const from = FROM[part] ?? [];
    // SPDX files the 2023 W3C licence under W3C-20150513
    const spdx = ['MIT', ...new Set(from.map(([, , id]) => id).filter(Boolean))].join(' AND ');
    out[part] = (`/*! gamutant.css ${version}, ${part}.css: the ${part} part alone\n   SPDX-License-Identifier: ${spdx}\n`
      + from.filter(([h]) => h).map(([h]) => `   Copyright (c) ${h}\n`).join('') + from.map(([, what]) => `   ${what}\n`).join('') + (from.length ? '   Their licences are in LICENSE-THIRD-PARTY.\n' : '')).trimEnd() + ' */\n'
      + `${rules.toString().trim()}\n`;
  }
  return out;
}

// The bundles (registry.mjs BUNDLES): built independently against the fixed output-class ABI by build.mjs.
export async function bundles() {
  const { buildBundles } = await import('./build.mjs');
  return buildBundles();
}

function dedupShadersCss(css) {
  const root = postcss.parse(css);
  // Merge adjacent @layer gamutant blocks into a single block.
  const layers = [];
  root.each((n) => { if (n.type === 'atrule' && n.name === 'layer' && n.params.trim() === 'gamutant') layers.push(n); });
  if (layers.length > 1) {
    for (let i = 1; i < layers.length; i++) {
      for (const kid of (layers[i].nodes ?? []).slice()) { kid.remove(); layers[0].append(kid); }
      layers[i].remove();
    }
  }
  const propsOf = (node) => {
    const s = new Set();
    node.walkDecls?.((d) => s.add(d.prop));
    return s;
  };
  const rootsOf = (sel) => {
    const s = new Set();
    for (const part of sel.split(',')) {
      const m = part.trim().match(/^\.(gamut-[a-z0-9-]+)/);
      if (!m) return null;
      s.add(m[1]);
    }
    return s.size ? s : null;
  };
  const bodyOf = (rule) => rule.nodes.map((d) => (d.type === 'decl' ? `${d.prop}:${d.value}${d.important ? '!important' : ''}` : d.toString())).join(';');
  const dedupContainer = (container) => {
    const nodes = container.nodes ?? [];
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      if (a.type !== 'rule' || !a.nodes?.length || a.nodes.some((n) => n.type !== 'decl')) continue;
      const aBody = bodyOf(a);
      for (let j = i + 1; j < nodes.length;) {
        const b = nodes[j];
        if (b.type === 'rule' && b.nodes?.length && !b.nodes.some((n) => n.type !== 'decl') && bodyOf(b) === aBody) {
          const bRoots = rootsOf(b.selector), bProps = propsOf(b);
          let ok = true;
          for (let k = i + 1; k < j && ok; k++) {
            const mid = nodes[k];
            if (mid.type !== 'rule') { ok = false; break; }
            const mRoots = rootsOf(mid.selector);
            const rootOverlap = !bRoots || !mRoots || [...bRoots].some((r) => mRoots.has(r));
            if (rootOverlap) {
              const mProps = propsOf(mid);
              for (const p of bProps) if (mProps.has(p)) { ok = false; break; }
            }
          }
          if (ok) {
            const merged = [...new Set([...a.selectors, ...b.selectors])].join(',');
            a.selector = merged;
            b.remove();
            continue;
          }
        }
        j++;
      }
    }
  };
  if (layers.length) dedupContainer(layers[0]);
  return root.toString().replace(/\n\s*\n/g, '\n').trim();
}

export function filtersKit() {
  const header = `/*! gamutant.css ${version}, dist/filters/filters.css: standalone SVG GPU pixel filter kit (20 filters)\n   SPDX-License-Identifier: MIT\n   Include the matching SVG sprite (dist/filters/photo.svg, dist/filters/dither.svg, or dist/filters/grade-live.svg) in the document. */\n`;
  const shadersHeader = `/*! gamutant.css ${version}, dist/filters/shaders.css: zero-SVG pure-CSS 2D GPU color shader & live-backdrop perceptual engine (27 CSS shaders + adaptive glass, chromatic glass, and live <img>/<video> linear-light/AgX/filmic/zebra/softproof/OOG/IRE shaders)\n   SPDX-License-Identifier: MIT\n   0 SVG sprites, 0 canvas, 0 JS, 0 resting animations. */\n`;
  return {
    'filters.css': header + filtersCss({ group: 'all', layer: 'gamutant' }) + '\n',
    'shaders.css': shadersHeader + dedupShadersCss(cssShadersCss({ layer: 'gamutant' }) + '\n' + livePixelShadersCss({ layer: 'gamutant' })) + '\n',
    'photo.svg': filtersSvg({ group: 'photo' }) + '\n',
    'dither.svg': filtersSvg({ group: 'dither' }) + '\n',
    'grade-live.svg': filtersSvg({ group: 'grade-live' }) + '\n',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = new URL('../dist/parts/', import.meta.url); mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (f.endsWith('.css') || f.endsWith('.html')) rmSync(new URL(f, dir));
  rmSync(new URL('./classes/', dir), { recursive: true, force: true });
  const filtersDir = new URL('../dist/filters/', import.meta.url); mkdirSync(filtersDir, { recursive: true });
  for (const f of readdirSync(filtersDir)) if (f.endsWith('.css') || f.endsWith('.svg')) rmSync(new URL(f, filtersDir));
  const kit = filtersKit();
  for (const [name, text] of Object.entries(kit)) writeFileSync(new URL(name, filtersDir), text);
  const t = Date.now(), files = parts();
  for (const [part, text] of Object.entries(files)) writeFileSync(new URL(`${part}.css`, dir), text);
  console.log(`dist/parts/: ${Object.keys(files).length} pure-CSS files + dist/filters/: ${Object.keys(kit).length} files in ${Date.now() - t} ms`);
}
