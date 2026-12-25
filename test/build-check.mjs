// The build against the files it wrote: dist/all.css, the six bundles cut from it (gamutant.css the core),
// each parts/<part>.css, filters/*, compiler/*.mjs and test/data/functions.json built again in memory,
// compared byte for byte with the files as committed. A change to a part, a constant or a folding pass that moves
// one byte of the published CSS fails here, before any engine runs; `npm run build` writes the files again. Then the
// registry (registry.mjs) against the sheet: every class the sheet defines belongs to one part, every part's file and
// checks exist, zero undeclared private reads in public @functions, and zero FL4 register collisions. No browser.
// Exits 1 on a fail. Usage: node test/build-check.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync, brotliCompressSync, constants } from 'node:zlib';
import { createRequire } from 'node:module';
import { buildBundles, composeAll, shippedFnSheet, FUNCTIONS } from '../src/build.mjs';
import { parts, filtersKit, PARTS } from '../src/parts.mjs';
import { compilerBundles } from '../src/build-compiler.mjs';
import { bankFixedAbi, isFixedAbi } from '../src/modules/bundle-abi.mjs';
import { expandedCounts } from '../src/modules/expanded-counts.mjs';
import { REGISTRY, BUNDLES, ALL, FN_SHEET, SIZE_LIMITS } from '../src/registry.mjs';

const postcss = createRequire(import.meta.url)('postcss');
const at = (f) => new URL(`../${f}`, import.meta.url);
const t0 = Date.now(), bad = [];
const same = (file, built) => {
  let was;
  try { was = readFileSync(at(file), 'utf8'); } catch { bad.push(`${file}: missing on disk`); return; }
  if (was === built) return;
  let i = 0; while (i < was.length && was[i] === built[i]) i++;
  bad.push(`${file}: ${built.length - was.length >= 0 ? '+' : ''}${built.length - was.length} bytes, first difference at byte ${i}: ${JSON.stringify(was.slice(i, i + 40))} built as ${JSON.stringify(built.slice(i, i + 40))}`);
};

// A same-element query can use a shared slot. An ancestor or a different
// subject can hold it at the same time and needs its own registration.
const querySlots = ['--gamut--local', '--gamut--other', '--gamut--parent', '--gamut--child'];
const queryCSS = querySlots.map(name =>
  `@property ${name} { syntax: '<number>'; inherits: false; initial-value: 0; }`).join('\n');
const banking = bankFixedAbi([queryCSS,
  '.first { --gamut--local: 1; --gamut--parent: 2; --gamut--child: 3; --v: if(style(--gamut--local: 1): red; else: blue); }',
  '.second { --gamut--other: 3; }',
  '@container style(--gamut--parent: 2) { .second { color: green; } }',
  '.first > i { color: if(style(--gamut--child: 3): red; else: blue); }',
], { groups: { first: 'o', second: 'o' } });
const localSlot = banking.rename.get('--gamut--local');
if (!localSlot || localSlot !== banking.rename.get('--gamut--other')
  || banking.rename.has('--gamut--parent') || banking.rename.has('--gamut--child')) {
  bad.push('same-element and ancestor style queries must use distinct register lifetimes');
}

const compFiles = await compilerBundles();
for (const [name, text] of Object.entries(compFiles)) same(`dist/compiler/${name}`, text);
const extraComp = readdirSync(at('dist/compiler')).filter((f) => f.endsWith('.mjs') && !(f in compFiles));
if (extraComp.length) bad.push(`dist/compiler/: ${extraComp.join(', ')} not written by the build`);

const kit = filtersKit();
for (const [name, text] of Object.entries(kit)) same(`dist/filters/${name}`, text);
const extraFilters = readdirSync(at('dist/filters')).filter((f) => !(f in kit));
if (extraFilters.length) bad.push(`dist/filters/: ${extraFilters.join(', ')} not written by the build`);
if (Buffer.byteLength(kit['photo.svg']) > 70000) bad.push(`dist/filters/photo.svg exceeds 70 KB raw (${Buffer.byteLength(kit['photo.svg'])} B)`);
const staleHtml = readdirSync(at('dist/parts')).filter((f) => f.endsWith('.html'));
if (staleHtml.length) bad.push(`dist/parts/: unexpected HTML files (${staleHtml.join(', ')})`);

const cuts = buildBundles();
for (const [file, text] of Object.entries(cuts)) same(file, text);
const full = composeAll(cuts), css = full;
same(ALL, css);
const fnFull = shippedFnSheet(undefined, { rawCss: full });
same(FN_SHEET, fnFull);
if (/@font-face\b/.test(fnFull)) bad.push(`${FN_SHEET}: holds an @font-face`);

// Fixed-ABI cross-bundle isolation check: every non-ABI private `--gamut--*` name belongs to at most one bundle.
{
  const owner = new Map();
  for (const [file, text] of Object.entries(cuts)) {
    const names = new Set([...text.matchAll(/--gamut--[a-zA-Z0-9_-]+/g)].map((m) => m[0]));
    for (const n of names) {
      if (isFixedAbi(n)) continue;
      const prev = owner.get(n);
      if (prev && prev !== file) bad.push(`cross-bundle private collision on ${n} (${prev} vs ${file})`);
      else owner.set(n, file);
    }
  }
}

// All bundles carry zero @font-face, zero private inherits:true / public inherits:false registrations,
// zero DOM-geometry side effects (::before, anchor-size, display, position, transform, filter:url(#), empty @layer),
// wrap class rules in @layer gamutant, keep @layer/@property/@keyframes unnested at top level, and expose @layer gamutant-anim where animated.
const ANIM_BUNDLES = new Set([ALL, BUNDLES.core.file, BUNDLES.spaces.file, BUNDLES.mix.file]);
for (const [file, text] of [[ALL, css], ...Object.entries(cuts)]) {
  if (/@font-face\b/.test(text)) bad.push(`${file}: holds an @font-face`);
  if (!/@layer gamutant\{/.test(text)) bad.push(`${file}: missing @layer gamutant block`);
  if (/\bgamut-anim\b/.test(text)) bad.push(`${file}: stale @layer gamut-anim (must be gamutant-anim)`);
  if (/::before\b|anchor-size\(|filter:\s*url\(#|(?:^|[;{])\s*(?:display|position|transform)\s*:/m.test(text)) {
    bad.push(`${file}: pure-CSS color sheet contains non-color layout/filter/pseudo-element rule`);
  }
  const parsed = postcss.parse(text);
  let topAnim = 0, nestedBad = 0, emptyAt = 0;
  parsed.walkAtRules((a) => {
    if (a.parent === parsed && a.name === 'layer' && a.params.trim() === 'gamutant-anim' && a.nodes?.length) topAnim++;
    else if (a.parent !== parsed && ['layer', 'property', 'keyframes'].includes(a.name) && !(a.name === 'property' && a.parent?.type === 'atrule' && a.parent.name === 'media')) nestedBad++;
    if (['layer', 'media', 'supports', 'container'].includes(a.name) && a.nodes && a.nodes.length === 0) emptyAt++;
  });
  if (nestedBad) bad.push(`${file}: ${nestedBad} nested @layer/@property/@keyframes block(s) inside conditional or layer wrappers`);
  if (emptyAt) bad.push(`${file}: ${emptyAt} empty @layer/@media/@supports/@container shell(s)`);
  if (ANIM_BUNDLES.has(file) && topAnim === 0) bad.push(`${file}: missing non-empty top-level @layer gamutant-anim shield`);
  // Static WebKit safety gate: never read a registered <color> property with an invalid-syntax fallback (e.g. `,0`), which WebKit drops.
  const colorRegs = new Set();
  for (const m of text.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]*)\}/g)) {
    if (/syntax\s*:\s*['"]<color>['"]/.test(m[2])) colorRegs.add(m[1]);
  }

  // only an initial value can give to a target that can't be read, and only @media can make depend on the screen.
  const seenProps = new Map();
  postcss.parse(text).walkAtRules('property', (r) => {
    const media = r.parent.type === 'atrule' && r.parent.name === 'media' ? r.parent.params.replace(/\s+/g, '') : '';
    const key = r.params.trim() === '--gamut--tgt' && ['(color-gamut:p3)', '(color-gamut:rec2020)'].includes(media) ? `${r.params.trim()} ${media}` : r.params.trim();
    seenProps.set(key, (seenProps.get(key) ?? 0) + 1);
  });
  const twice = [...seenProps].filter(([, n]) => n > 1);
  if (twice.length) bad.push(`${file}: registered more than once: ${twice.map(([n, k]) => `${n} x${k}`).join(', ')}`);
  const badTypedFallbacks = [];
  for (const m of text.matchAll(/var\(\s*(--[\w-]+)\s*,\s*([^,)]+)/g)) {
    if (!colorRegs.has(m[1])) continue;
    const fb = m[2].trim();
    if (/^(?:-?\d|\.\d)/.test(fb)) badTypedFallbacks.push(`${m[1]},${fb}`);
  }
  if (badTypedFallbacks.length) bad.push(`${file}: ${badTypedFallbacks.length} registered <color> var() read(s) with numeric fallback (${[...new Set(badTypedFallbacks)].slice(0, 6).join(', ')})`);
}

const gz9 = gzipSync(css, { level: 9 }).length, br11 = brotliCompressSync(css, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const allProps = [...css.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]*)\}/g)];
if (allProps.length > SIZE_LIMITS.allRegisters) bad.push(`${ALL}: ${allProps.length} registrations exceed ${SIZE_LIMITS.allRegisters}`);
const inhProps = allProps.filter((m) => !/inherits\s*:\s*false/.test(m[2]));
const privInh = inhProps.filter((m) => m[1].startsWith('--gamut--'));
const pubNonInh = allProps.filter((m) => !m[1].startsWith('--gamut--') && /inherits\s*:\s*false/.test(m[2]));
if (privInh.length) bad.push(`${ALL}: ${privInh.length} private inherits:true registrations (${privInh.map((m) => m[1]).join(', ')})`);
if (pubNonInh.length) bad.push(`${ALL}: ${pubNonInh.length} public inherits:false registrations (${pubNonInh.map((m) => m[1]).join(', ')})`);

// Static invariants on dist/all.css and gamutant-fn.css: zero undeclared private reads in public @function, zero conflicting FL4 writes.
{
  const root = postcss.parse(css);
  const fnRoot = postcss.parse(fnFull);
  fnRoot.walkAtRules('function', (a) => {
    const name = a.params.match(/^(--[\w-]+)/)?.[1] ?? '';
    if (!/^--gamut-[^-]/.test(name)) return;
    const params = new Set([...a.params.slice(name.length).matchAll(/--[\w-]+/g)].map((m) => m[0]));
    const decls = new Set();
    a.walkDecls((d) => { if (d.prop.startsWith('--')) decls.add(d.prop); });
    a.walkDecls((d) => {
      for (const m of d.value.matchAll(/(?:var|style)\(\s*(--gamut--[\w-]+)/g)) {
        if (!params.has(m[1]) && !decls.has(m[1])) bad.push(`@function ${name} reads undeclared private ${m[1]}`);
      }
    });
  });
  const partSet = new Set(REGISTRY.map((r) => r.part));
  const pubOut = new Map(), privWrites = new Map();
  for (const p of partSet) { pubOut.set(p, new Set()); privWrites.set(p, new Map()); }
  root.walkRules((r) => {
    if (r.parent?.type === 'atrule' && (r.parent.name === 'keyframes' || r.parent.name === 'function')) return;
    const hits = [...r.selector.matchAll(/\.gamut-([a-z0-9-]+)/g)].map((m) => m[1]).filter((c) => partSet.has(c));
    if (!hits.length) return;
    r.walkDecls((d) => {
      if (d.prop.startsWith('--gamut-') && !d.prop.startsWith('--gamut--')) for (const c of hits) pubOut.get(c).add(d.prop);
      if (d.prop.startsWith('--gamut--') && d.value.trim() !== 'initial') {
        for (const c of hits) {
          const m = privWrites.get(c);
          if (!m.has(d.prop)) m.set(d.prop, new Set());
          m.get(d.prop).add(d.value.trim());
        }
      }
    });
  });
  const partList = [...partSet];
  const fl4Conflicts = [];
  for (let i = 0; i < partList.length; i++) for (let j = i + 1; j < partList.length; j++) {
    const a = partList[i], b = partList[j];
    const oa = pubOut.get(a), ob = pubOut.get(b);
    if (oa.has('--gamut-out') === ob.has('--gamut-out')) continue;
    for (const [prop, va] of privWrites.get(a)) {
      const vb = privWrites.get(b).get(prop);
      if (!vb) continue;
      // Conflicting if the two parts write distinct expressions to the same private variable.
      if ([...va].sort().join('\0') !== [...vb].sort().join('\0')) fl4Conflicts.push(`${a}/${b} ${prop}`);
    }
  }
  if (fl4Conflicts.length) bad.push(`FL4: ${fl4Conflicts.length} conflicting private variable writes across disjoint-output part pairs (${fl4Conflicts.slice(0, 8).join(', ')})`);
}

// Count the final search even when a projection explicitly resets its
// shortcut. An empty switch and a registered color both remain usable.
const reset = postcss.parse(`
  @property --gamut--color { syntax: '<color>'; inherits: false; initial-value: red; }
  .p { --gamut--pass: initial; --gamut--empty: ; --gamut--color: initial;
    --gamut-out: var(--gamut--pass, calc(1 + 2)) var(--gamut--empty, max(1,2,3)) var(--gamut--color, min(1,2,3)); }`);
const { total: fallback } = expandedCounts(reset, '.p');
if (fallback.math !== 1 || fallback.operands !== 2) bad.push('expanded counts lost the initial switch fallback');

const files = parts(cuts), names = Object.keys(files);
for (const p of names) {
  same(`dist/parts/${p}.css`, files[p]);
  if (/@font-face\b/.test(files[p])) bad.push(`dist/parts/${p}.css: holds an @font-face`);
}
const mix = cuts[BUNDLES.mix.file];
const mixBr = brotliCompressSync(mix, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const baseMix = postcss.parse(mix);
let livePalette = 0;
baseMix.walkAtRules('supports', rule => {
  if (rule.params !== '(-moz-orient:inline)') return;
  const live = rule.nodes.find(n => n.selector === '.gamut-palette-step:where(.gamut-current)');
  if (!live) return;
  livePalette++;
  const out = live.nodes.find(n => n.prop === '--gamut-out')?.value ?? '';
  if ((out.match(/color-mix\(/g) ?? []).length !== 1 || !out.includes('color(srgb 1 1 1)'))
    bad.push('live palette: expected a single mix with white');
  rule.remove();
});
if (livePalette !== 1) bad.push(`expected one Firefox live palette, found ${livePalette}`);
const baseBr = brotliCompressSync(baseMix.toString(), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
if (baseBr > SIZE_LIMITS.mixBaseBr11) bad.push(`shared mix: ${baseBr} B br11 exceeds ${SIZE_LIMITS.mixBaseBr11}`);
if (mixBr > SIZE_LIMITS.mixBr11) bad.push(`mix: ${mixBr} B br11 exceeds ${SIZE_LIMITS.mixBr11}`);
for (const [name, text, max] of [
  ['mix', mix, SIZE_LIMITS.mixRegisters],
  ['palette-step', files['palette-step'], SIZE_LIMITS.paletteStepRegisters],
]) {
  const count = (text.match(/@property\s/g) ?? []).length;
  if (count > max) bad.push(`${name}: ${count} registrations exceed ${max}`);
}
const core = cuts[BUNDLES.core.file];
const coreRegs = (core.match(/@property\s/g) ?? []).length;
const coreBr = brotliCompressSync(core, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
if (/@font-face|data:font/i.test(files['spectral-31'])) bad.push('spectral-31 contains a font');
const extra = readdirSync(at('dist/parts')).filter((f) => f.endsWith('.css') && !names.includes(f.slice(0, -4)));
if (extra.length) bad.push(`dist/parts/: ${extra.join(', ')} not written by the build`);
same('test/data/functions.json', JSON.stringify(FUNCTIONS.map(({ cls, args, out, container, number }) => ({ cls, args, out, container, number })), null, 1) + '\n');

const classes = new Set([...full.matchAll(/\.gamut-([a-z0-9-]+)/g)].map((m) => m[1])), owned = new Set(Object.entries(PARTS).flat(2));
const loose = [...classes].filter((c) => !owned.has(c));
if (loose.length) bad.push(`registry.mjs: ${loose.map((c) => `.gamut-${c}`).join(', ')} in no part's row`);
for (const { part, file, checks = [] } of REGISTRY) {
  if (!classes.has(part)) bad.push(`registry.mjs: ${part} has no .gamut-${part} in the sheet`);
  for (const f of [new URL(file, new URL('../src/registry.mjs', import.meta.url)), ...checks.map((c) => new URL(c, import.meta.url))]) {
    try { readFileSync(f); } catch { bad.push(`registry.mjs: ${part}'s ${f.pathname.split('/').slice(-2).join('/')} is missing`); }
  }
}

for (const b of bad) console.log(`FAIL ${b}`);
console.log(`${bad.length ? 'FAIL' : 'PASS'} the build writes ${ALL} (${Buffer.byteLength(css).toLocaleString('en')} B raw, ${gz9.toLocaleString('en')} B gz9, ${br11.toLocaleString('en')} B br11, ${inhProps.length} inherits:true), ${Object.keys(cuts).length} bundles (${BUNDLES.core.file} ${Buffer.byteLength(core).toLocaleString('en')} B raw, ${coreBr.toLocaleString('en')} B br11, ${coreRegs} @property), ${names.length} part files, ${Object.keys(compFiles).length} compiler files and functions.json as committed, ${REGISTRY.length} parts in the registry${bad.length ? `: ${bad.length} differ; npm run build writes them again` : ''} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
process.exit(bad.length ? 1 : 0);
