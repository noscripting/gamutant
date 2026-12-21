// Builds the six themed bundles (registry.mjs BUNDLES) independently from one Typed Color-Math DAG
// per part (modules/dag/bundles/index.mjs) against a shared fixed output-class register ABI, composes
// dist/all.css verbatim from them, and compiles dist/fn.css directly from the same DAGs.
// Zero legacy string-template IR, zero fn-wiring.mjs copies, zero barrier/CSE regex hacks.
// SPDX-License-Identifier: MIT
import { writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { across, share } from './lib/fold.mjs';
import { ALL, BUNDLES, FN_SHEET, REGISTRY, SIZE_LIMITS } from './registry.mjs';
import { compileDagBundleByName, compileAllDagFunctions } from './modules/dag/bundles/index.mjs';
import { shareScreen } from './modules/dag/bundles/core.mjs';
import { proofColors } from './modules/dag/bundles/spectral.mjs';
import { registerViewingConditions } from './modules/dag/bundles/spaces.mjs';
import { nativePolarity } from './modules/dag/bundles/contrast.mjs';
import { fitFunctionSheet } from './modules/functions.mjs';
import { topRules, peephole } from './modules/build-passes.mjs';
import { registerCopies } from './modules/amplify.mjs';
import { ALL_BANNER, shipFunctions, shipSheet, formatFnSheet } from './modules/ship.mjs';
import { BANK_SLOTS, BUNDLE_TAG, isFixedAbi, bankFixedAbi, formatBundleBanner, composeAllFromBundles } from './modules/bundle-abi.mjs';
export * from './modules/mapping.mjs';
export * from './modules/common.mjs';
export * from './modules/extract.mjs';
export { topRules, peephole };

const postcss = createRequire(import.meta.url)('postcss');

// The function forms, in the sheet's order: registry.mjs's fn, one a part
export const FUNCTIONS = REGISTRY.filter((p) => p.fn).map(({ part, fn }) => ({ cls: part, ...fn }));

// WebKit keeps six decimals of a registered <number>. These parts need more: color-interpolate divides by the distance of
// two positions that can be a hair apart, kelvin puts its number in a channel a rational fit magnifies. Theirs stay text.
// So do system's, whose tokens are text until something reads them: with three in use, a page paid for all of them.
const TEXT_NUMBERS = new Set(['color-interpolate', 'kelvin', 'system', 'spectral-glaze']);

const DISJOINT_OUTPUT_PARTS = new Set(['check', 'system', 'ramp', 'palette-solve', 'fit-gradient', 'contrast-score', 'delta-e', 'theme-solve', 'bt2390-pq', 'color-extract', 'color-equal']);

const PINNED_BANK_EXACT = new Set([
  '--gamut--mt-yf', '--gamut--th-t2', '--gamut--tgt', '--gamut--gma-tgt', '--gamut--fg-tgt',
  '--gamut--q0', '--gamut--q1', '--gamut--q2', '--gamut--q3', '--gamut--q4', '--gamut--q5', '--gamut--q6', '--gamut--q7', '--gamut--q8',
]);

export function exclusiveGroupsFor(css = '', prefix = CLASS_PREFIX) {
  const outputs = new Map();
  if (css) {
    const root = postcss.parse(css);
    const partSet = new Set(REGISTRY.map((r) => prefix + r.part));
    const clsRe = new RegExp(`\\.(${prefix}[a-z0-9-]+)(?![\\w-])`, 'g');
    root.walkRules((r) => {
      if (r.parent?.type === 'atrule' && (r.parent.name === 'keyframes' || r.parent.name === 'function')) return;
      const hits = [...r.selector.matchAll(clsRe)].map((m) => m[1]).filter((c) => partSet.has(c));
      if (!hits.length) return;
      r.walkDecls((d) => {
        if (d.prop.startsWith('--gamut-') && !d.prop.startsWith('--gamut--')) {
          for (const c of hits) {
            if (!outputs.has(c)) outputs.set(c, new Set());
            outputs.get(c).add(d.prop);
          }
        }
      });
    });
  }
  const map = new Map();
  for (const { part, more } of REGISTRY) {
    const cls = prefix + part;
    const outs = outputs.get(cls);
    const bankKey = part === 'fit-gradient'
      ? 'g'
      : part === 'color-extract'
        ? 'e'
        : css
          ? (outs?.has('--gamut-out') ? 'o' : 't')
          : (DISJOINT_OUTPUT_PARTS.has(part) || part === 'readable-text' || part === 'contrast-color' || part === 'apca-text' || part === 'wcag-cvd' ? 't' : 'o');
    const unit = part === 'palette-step' || part === 'hct' ? 'palette'
      : part.startsWith('rec2100-') ? 'rec2100'
        : part === 'jzazbz' || part === 'jzczhz' ? 'jz'
          : part === 'zcam' || part === 'surround' || part === 'dark-adapt' || part === 'hk-match' ? 'zcam'
            : part === 'cam16-vc' ? 'cam16vc'
              : part === 'hct-vc' ? 'hctvc'
                : part === 'lut-kodak' ? 'lut-kodak' : part.startsWith('lut-') ? 'lut' : part;
    const grp = [bankKey, unit];
    map.set(cls, grp);
    const extra = typeof more === 'function' ? (css ? more(css, prefix) : []) : more;
    if (Array.isArray(extra)) for (const c of extra) if (c !== 'current' && !map.has(prefix + c)) map.set(prefix + c, grp);
  }
  return map;
}

// Compile ONE bundle's raw pre-shipped CSS from its Typed Color-Math DAG in complete isolation.
export function bundleRaw(name) {
  const { classCss } = compileDagBundleByName(name);
  const tag = BUNDLE_TAG[name];
  const ml = ({ contrast: 250, spectral: 48, analysis: 128, mix: 144 })[name] ?? 80;
  let folded = classCss;
  if (!PLAIN) {
    folded = share(across(classCss, { prefix: `${tag}_`, minLength: name === 'spectral' ? 64 : ml, scope: true, noWrapWhole: true }).css, { prefix: `${tag}_`, minLength: ml }).css
      .replaceAll('--_s-', '--gamut--s-').replaceAll('--_x-', '--gamut--x-');
  }
  const flat = [folded];
  if (!PLAIN) {
    const OUT_GROUP = Object.fromEntries(exclusiveGroupsFor(folded, ''));
    const pin = (n) => !n.startsWith('--gamut--') || PINNED_BANK_EXACT.has(n) || isFixedAbi(n);
    const root = postcss.parse(flat[0]), bankOf = (unit) => Object.values(OUT_GROUP).find((g) => g[1] === unit)[0];
    const picked = registerCopies(root, postcss, { parts: new Set(Object.keys(OUT_GROUP)), exact: TEXT_NUMBERS, name: `${tag}-amp`, asText: ['--gamut-lc'], unit: (p) => OUT_GROUP[p][1], bank: bankOf, floor: 60, room: (unit) => {
      const b = bankOf(unit);
      return b === 'o' || b === 't' || b === 'g';
    }, pin });
    if (process.argv.includes('--picks')) console.log(name, picked.map((p) => `${p.name} ${p.gain} ${p.parts}`).join('\n  '));
    if (picked.length) flat[0] = root.toString();
    const banked = bankFixedAbi(flat, { groups: OUT_GROUP, tag, pin, loose: new Set(picked.map((p) => p.name)) });
    flat[0] = banked.chunks[0];
    if (banked.propsCss) flat[0] = `${banked.propsCss}\n${flat[0]}`;
  }
  const seenProp = new Set();
  const seenMediaProp = new Set();
  const dedupProps = (t) => t
    .replace(/^@media\s*\([^)]*\)\s*\{\s*@property\s+(--[\w-]+)\s*\{[^}]*\}\s*\}\n?/gm, (m0) => {
      const k = m0.replace(/\s+/g, ' ').trim();
      return seenMediaProp.has(k) ? '' : (seenMediaProp.add(k), m0);
    })
    .replace(/(?:^|(?<=\}))@property\s+(--[\w-]+)\s*\{[^}]*\}\n?/gm, (m0, n) => (seenProp.has(n) ? '' : (seenProp.add(n), m0)));
  return flat.map(dedupProps).join('\n');
}

export const NAMING = {
  core: { alphabet: '0123456789abcdef', firstName: 3 }, spaces: { alphabet: '0123456789abcdefghijklmnopqrstuvwxyz', firstName: 0 },
  mix: { alphabet: '0123456789abcdef', firstName: 0 }, analysis: { alphabet: '0123456789abcdefgh', firstName: 0, prioritySelector: '.gamut-ciede2000-fit' },
  contrast: { alphabet: '0123456789', firstName: 30 }, spectral: { alphabet: '0123456789abcdef', firstName: 0 },
};

export function buildBundle(name, { final = {} } = {}) {
  const raw = bundleRaw(name);
  const tag = BUNDLE_TAG[name];
  const sheet = shipSheet(raw, {
    plain: PLAIN,
    classPrefix: CLASS_PREFIX,
    final,
    defaultLink: FINAL.link,
    outPrefix: `--gamut--${tag}`,
    pin: isFixedAbi,
    poolPrefix: `--gamut--${tag}g`,
    // Private names are counted out from `firstName` in an alphabet's digits: the pair that compressed best.
    // Fixed register names and the bundle prefix keep independent sheets compatible.
    ...NAMING[name],
    banner: formatBundleBanner(name),
    exclusiveGroupsFor,
  });
  if (name === 'core' && !PLAIN) return shareScreen(sheet, postcss);
  if (name === 'spaces' && !PLAIN) return registerViewingConditions(sheet, postcss);
  if (name === 'contrast' && !PLAIN) return nativePolarity(sheet, postcss);
  if (name !== 'spectral') return sheet;
  // The last inlining pass duplicates press expressions after the first
  // share pass. Register the repeated, complete colors only after
  // assigning names so the press controls keep their existing aliases.
  const shared = sheet.replace(/\.gamut-soft-proof,\.gamut-cmyk-from\{[^}]+\}/g, rule =>
    share(rule, { minLength: 90 }).css.replaceAll('--_s-', '--gamut--es-')
      .replace(/\s*\n\s*/g, '').replaceAll(': ', ':'));
  return PLAIN ? shared : proofColors(shared, postcss);
}

export function buildBundles({ final = {} } = {}) {
  const out = {};
  for (const [name, { file }] of Object.entries(BUNDLES)) {
    out[file] = buildBundle(name, { final });
  }
  return out;
}

export function composeAll(bundleSheets) {
  return composeAllFromBundles(bundleSheets, postcss, ALL_BANNER);
}

export const MODULES = Object.keys(BUNDLES).filter((k) => k !== 'core');

export function sheets() {
  const rawByBundle = Object.fromEntries(Object.keys(BUNDLES).map((k) => [k, bundleRaw(k)]));
  const functions = compileAllDagFunctions({ FUNCTIONS }).fnCss;
  return {
    core: rawByBundle.core,
    modules: Object.fromEntries(MODULES.map((k) => [k, [rawByBundle[k]]])),
    functions,
    cstar: null,
  };
}

export function sheet(options) {
  const { core, modules } = sheets(options);
  return [core, ...MODULES.map((k) => modules[k].join('\n'))].join('\n');
}
export function functionsSheet() { return compileAllDagFunctions({ FUNCTIONS }).fnCss; }

export const CLASS_PREFIX = 'gamut-';
const PLAIN = process.argv.includes('--plain');
export const FINAL = { link: { color: true, union: true, fold: false, pool: 'fresh', minStage: 300, minGain: 100 } };

export function shippedFunctions(fnCss = functionsSheet(), opts = {}) {
  return shipFunctions(fnCss, { plain: PLAIN, ...opts });
}

export function shipped(css, { final = {}, fnCss, includeFunctions = false } = {}) {
  if (css === undefined && !PLAIN && !includeFunctions && !fnCss && Object.keys(final).length === 0) {
    return composeAll(buildBundles());
  }
  if (css === undefined) {
    const s = sheets();
    css = [s.core, ...MODULES.map((k) => s.modules[k].join('\n'))].join('\n');
    if (fnCss === undefined) fnCss = includeFunctions ? s.functions : '';
  }
  return shipSheet(css, { plain: PLAIN, classPrefix: CLASS_PREFIX, final, defaultLink: FINAL.link, fnCss, exclusiveGroupsFor });
}

export function shippedFnSheet(fnCss, { rawCss } = {}) {
  const fnSrc = fnCss ?? compileAllDagFunctions({ FUNCTIONS }).fnCss;
  const raw = rawCss ?? composeAll(buildBundles());
  const bodyRegs = new Set([...raw.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]));
  const sheet = formatFnSheet(shippedFunctions(fnSrc, { bodyRegs }));
  return PLAIN ? sheet : fitFunctionSheet(sheet, SIZE_LIMITS.functionsBrotli);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (PLAIN) {
    const css = shipped(), to = new URL('../gen/gamutant.plain.css', import.meta.url);
    mkdirSync(new URL('.', to), { recursive: true });
    writeFileSync(to, css);
    console.log(`gen/gamutant.plain.css ${css.length}`);
    process.exit(0);
  }
  const bundleSheets = buildBundles();
  for (const [file, text] of Object.entries(bundleSheets)) {
    const outUrl = new URL(`../${file}`, import.meta.url);
    mkdirSync(new URL('.', outUrl), { recursive: true });
    writeFileSync(outUrl, text);
    console.log(`${file} ${text.length}`);
  }
  const allCss = composeAll(bundleSheets);
  const allOutUrl = new URL(`../${ALL}`, import.meta.url);
  mkdirSync(new URL('.', allOutUrl), { recursive: true });
  writeFileSync(allOutUrl, allCss);
  console.log(`${ALL} ${allCss.length}`);
  const fnSheet = shippedFnSheet(undefined, { rawCss: allCss });
  const fnOutUrl = new URL(`../${FN_SHEET}`, import.meta.url);
  mkdirSync(new URL('.', fnOutUrl), { recursive: true });
  writeFileSync(fnOutUrl, fnSheet);
  console.log(`${FN_SHEET} ${fnSheet.length}`);
  const fj = new URL('../test/data/functions.json', import.meta.url);
  mkdirSync(new URL('.', fj), { recursive: true });
  writeFileSync(fj, JSON.stringify(FUNCTIONS.map(({ cls, args, out, container, number }) => ({ cls, args, out, container, number })), null, 1) + '\n');
}
