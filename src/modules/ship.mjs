// Shipping pipeline for gamutant.css and fn/gamutant-fn.css:
// prefixing, same-element dominance leak resets, @layer animation shielding, AST optimization,
// register linking, Huffman-locality private-name compaction, and @layer gamutant wrapping.
import { createRequire } from 'node:module';
import { optimizeAstAndHops } from '../vendor/v03-ast-hop-opt.mjs';
import { superoptimizeColors } from '../vendor/v07-twin-superopt.mjs';
import { layerImportantAnim } from '../lib/layer-anim.mjs';
import { linkSheet } from './css-linker.mjs';
import {
  colocateFitGradient, inlineSingleUse, inlineSingleUseFn, colocateShared,
  mergeReadbackContainers, coalesceSupports, mergeSameSelectorRules, pruneDeadPrivates, pruneDeadFunctions,
  hoistProperties, minifyAst, compactFnLocals, poolPrivateLocals, compactPrivates, startNamesAt, wrapInLayer, canonicalizeAtRules,
  channelKeywordFirst,
} from './build-passes.mjs';

const req = createRequire(import.meta.url);
const postcss = req('postcss');
const selectorParser = req('postcss-selector-parser');

const LICENSE_LINES = `SPDX-License-Identifier: MIT AND Apache-2.0 AND W3C-20150513 AND CC-BY-SA-4.0
Spectral observer weights: CIE 2019, DOI 10.25039/CIE.DS.xvudnb9b (CC BY-SA 4.0).
Copyright (c) 2021 Björn Ottosson
Copyright (c) 2025 Ronald van Wijnen
Copyright (c) 2021 Google LLC
Copyright (c) 2021 Lea Verou, Chris Lilley
Copyright (c) 2026 World Wide Web Consortium
The licenses are in LICENSE and LICENSE-THIRD-PARTY.`;

export const ALL_BANNER = `/* gamutant.css
${LICENSE_LINES}
CSS functions use dist/fn.css.
*/`;

function condChainOf(r) {
  const out = [];
  for (let a = r.parent; a && a.type !== 'root'; a = a.parent) {
    if (a.type === 'atrule' && (a.name === 'function' || a.name === 'keyframes')) return null;
    if (a.type === 'atrule' && (a.name === 'container' || a.name === 'media' || a.name === 'supports')) {
      out.push(`@${a.name} ${a.params.replace(/\s+/g, ' ').trim()}`);
    }
  }
  return out;
}

// Prepend `initial` resets for conditional private properties that could inherit across nested parts,
// pruning any reset already dominated on the same element.
function injectLeakResets(root) {
  const reg = new Map();
  root.walkAtRules('property', (a) => { let inh = 'true'; a.walkDecls('inherits', (d) => { inh = d.value.trim(); }); reg.set(a.params.trim(), inh); });
  const where = (chain) => (chain.some((c) => c.startsWith('@container ') || c.startsWith('@media ')) ? 'cond' : 'base');
  const classes = new Set();
  root.walkRules((r) => { const m = r.selector.match(/^\.(gamut-[a-z0-9-]+)$/); if (m) classes.add(m[1]); });
  const allReads = new Map();
  const addRead = (prop, entry) => { if (!allReads.has(prop)) allReads.set(prop, []); allReads.get(prop).push(entry); };
  root.walkRules((r) => {
    const chain = condChainOf(r);
    if (!chain) return;
    const sels = r.selector.split(',').map((s) => s.trim());
    const scanVal = (txt) => {
      for (const m of txt.matchAll(/var\(\s*(--gamut--[\w-]+)\s*(,?)/g)) for (const sel of sels) addRead(m[1], { sel, chain, hasFallback: m[2] === ',' });
      for (const m of txt.matchAll(/style\(\s*(--gamut--[\w-]+)/g)) for (const sel of sels) addRead(m[1], { sel, chain, hasFallback: true });
    };
    r.walkDecls((d) => scanVal(d.value));
    for (const c of chain) if (c.startsWith('@container ')) {
      for (const m of c.matchAll(/style\(\s*(--gamut--[\w-]+)/g)) for (const sel of sels) addRead(m[1], { sel, chain, hasFallback: true });
    }
  });
  const resets = [];
  for (const cls of classes) {
    const re = new RegExp(`\\.${cls}(?![\\w-])`), seen = { base: new Set(), cond: new Set() }, writes = new Map();
    const sameElRe = new RegExp(`^\\.${cls}(?:\\.[a-z0-9-]+|:where\\([^)]+\\)|:is\\([^)]+\\))*$`);
    root.walkRules((r) => {
      const chain = condChainOf(r);
      if (!chain || !re.test(r.selector)) return;
      const w = where(chain);
      const sels = r.selector.split(',').map((s) => s.trim()).filter((s) => re.test(s));
      const bare = sels.some((s) => s === `.${cls}`);
      r.walkDecls((d) => {
        if (!d.prop.startsWith('--gamut--')) return;
        seen[w].add(d.prop);
        if (!writes.has(d.prop)) writes.set(d.prop, []);
        writes.get(d.prop).push({ bare, sels, chain });
      });
    });
    const isDominated = (prop) => {
      const rds = allReads.get(prop);
      if (!rds || !rds.length) return true;
      const wrs = writes.get(prop) ?? [];
      return rds.every((rd) => {
        if (rd.hasFallback || !sameElRe.test(rd.sel)) return false;
        const rdSet = new Set(rd.chain);
        return wrs.some((wr) => (wr.bare || wr.sels.includes(rd.sel)) && wr.chain.every((c) => rdSet.has(c)));
      });
    };
    const leak = [...seen.cond].filter((x) => !seen.base.has(x) && reg.get(x) !== 'false' && !x.startsWith('--gamut--s-') && !x.startsWith('--gamut--x-') && !x.startsWith('--gamut--fg-b') && !isDominated(x));
    if (leak.length) resets.push(postcss.rule({ selector: `.${cls}`, nodes: leak.map((x) => postcss.decl({ prop: x, value: 'initial' })) }));
  }
  root.prepend(...resets);
}

function finalStages(body, { link, recompact = true, outPrefix = '--gamut--', pin = null, poolPrefix = '--gamut--g', mapOut = null, boost = null, alphabet = null, exclusiveGroupsFor }) {
  let css = body;
  const linkRenames = new Map();
  if (link) {
    const r = linkSheet(css, { preserve: pin ?? new Set(), poolPrefix, exclusiveGroups: exclusiveGroupsFor(css), measure: false, ...link });
    if (r.collisions.length) throw new Error(`css-linker: ${r.collisions.length} registers one element holds were given one name (${r.collisions[0].a}, ${r.collisions[0].b})`);
    if (r.map) for (const [k, v] of r.map) linkRenames.set(k, v);
    css = r.css;
  }
  const postRoot = postcss.parse(css);
  mergeSameSelectorRules(postRoot);
  inlineSingleUse(postRoot, { maxNet: 900, maxLen: 600, maxLen2: 1400, maxLen3: 800, allowCrossRule: true });
  pruneDeadPrivates(postRoot);
  minifyAst(postRoot);
  css = postRoot.toString().replace(/\n\s*\n/g, '\n').trim();
  const hopRoot = postcss.parse(optimizeAstAndHops(css).css);
  poolPrivateLocals(hopRoot, exclusiveGroupsFor(css), { pin });
  colocateShared(hopRoot);
  mergeSameSelectorRules(hopRoot);
  minifyAst(hopRoot);
  css = hopRoot.toString().replace(/\n\s*\n/g, '\n').trim();
  if (css === body || !recompact) return css;
  const finalMap = new Map();
  const boostMid = boost ? new Set([...boost].map((n) => linkRenames.get(n) ?? n)) : null;
  const out = compactPrivates(css, { outPrefix, pin, mapOut: finalMap, boost: boostMid, alphabet });
  if (mapOut) {
    for (const [k, v] of finalMap) mapOut.set(k, v);
    for (const [k, mid] of linkRenames) mapOut.set(k, finalMap.get(mid) ?? mid);
  }
  return out;
}

export function shipFunctions(fnCss, { plain = false, hintMap = null, classProps = null, bodyFns = null, bodyRegs = null } = {}) {
  const root = postcss.parse(fnCss);
  if (!plain) {
    root.walkComments((comment) => comment.remove());
    pruneDeadFunctions(root);
    inlineSingleUseFn(root);
    minifyAst(root);
    // Disable cross-function Brotli CSE here: zero-arg helpers capture `--_u*` as free variables and block `functions.mjs` inlining/factoring.
    const optCss = superoptimizeColors(optimizeAstAndHops(root.toString(), { registered: bodyRegs }).css, { brotliCse: false }).css;
    const optRoot = postcss.parse(optCss);
    pruneDeadFunctions(optRoot);
    inlineSingleUseFn(optRoot);
    compactFnLocals(optRoot, { localPrefix: '--', samePrefix: classProps ? '--gamut---_' : null, hintMap, classProps });
    minifyAst(optRoot);
    // the class sheet's last pass too: it reorders sums, so without it a function rounds its sums in another order than
    // its class (cam16-fit's 4.9e-3 apart in Chrome)
    channelKeywordFirst(optRoot);
    // Safe opaque /1 omission on absolute colors inside @function bodies only (smaller raw & br11 on fn.css).
    optRoot.walkDecls((d) => {
      if (d.value.includes('/1)')) {
        d.value = d.value.replace(/\b(?:color|oklab|oklch|lab|lch|hsl|hwb)\((?!from\b)([^()]+)\/1\)/g, (m, inner) => m.slice(0, -3) + ')');
      }
    });
    let bodyCss = optRoot.toString().replace(/\n\s*\n/g, '\n').trim();
    if (bodyFns?.size && hintMap) {
      bodyCss = bodyCss.replace(/(--gamut--[\w-]+)(?=\()/g, (m) => (bodyFns.has(m) && hintMap.has(m) ? `--gamut---_${hintMap.get(m)}` : m));
    }
    return compactPrivates(bodyCss, { outPrefix: '--gamut--_' }).replaceAll('--gamut---_', '--gamut--');
  }
  return root.toString().replace(/\n\s*\n/g, '\n').trim();
}

// Where if() is missing (Firefox 162), .palette-step's step is var(--gamut-step, <sibling-index() position>). A set
// --gamut-tone makes that step unused, but the engine still evaluates sibling-index() for it, and an element whose
// style reads its position shares its style with no sibling (lab/sharing/carriers.mjs: 125 µs a sibling against 5).
// The tone stands in for the unused step, so the position is only read when neither is set. Done on the final text:
// the pooled names are numbered from the text before it, and the two-endpoint range rule keeps its own step.
const SIBLING_STEP = /var\(--gamut-step,\s*(calc\(\(sibling-index\(\) - 1\)\s*\/\s*max\(1,\s*sibling-count\(\) - 1\)\))\)/;
export function gateSiblingIndexOnTone(css) {
  if (!SIBLING_STEP.test(css)) return css;
  const root = postcss.parse(css);
  root.walkDecls((decl) => {
    if (!SIBLING_STEP.test(decl.value)) return;
    for (let p = decl.parent; p; p = p.parent) if (p.type === 'atrule' && p.name === 'container' && /^\s*style\(--gamut-palette-from\)/.test(p.params)) return;
    // the space is worth 82 B of Brotli on dist/all.css (40,669 against 40,751; without calc() 40,699)
    decl.value = decl.value.replace(SIBLING_STEP, 'var(--gamut-step,var(--gamut-tone, $1))');
  });
  return root.toString();
}

export function shipSheet(css, { plain = false, classPrefix, final = {}, defaultLink, fnCss = '', outPrefix = '--gamut--', pin = null, poolPrefix = '--gamut--g', banner = ALL_BANNER, alphabet = null, firstName = 0, prioritySelector, exclusiveGroupsFor }) {
  let root = postcss.parse(css);
  root.walkRules((rule) => {
    if (rule.selector !== '.palette-step' || !rule.nodes.some((d) => d.prop?.startsWith('--gamut--mt-') || d.prop === '--gamut--rel')) return;
    if (rule.parent?.type === 'atrule' && rule.parent.name === 'container' && rule.parent.params.includes('--gamut-palette-from')) return;
    const guard = postcss.atRule({ name: 'container', params: 'not (style(--gamut-palette-from) and style(--gamut-palette-to))' });
    rule.replaceWith(guard);
    guard.append(rule);
  });
  if (!plain) root.walkComments((comment) => comment.remove());
  const prefix = selectorParser((sel) => { sel.walkClasses((c) => { if (!c.value.startsWith(classPrefix)) c.value = classPrefix + c.value; }); });
  root.walkRules((r) => { if (r.parent?.type === 'atrule' && r.parent.name === 'keyframes') return; r.selector = prefix.processSync(r.selector); });
  injectLeakResets(root);
  const ANIM_PROP = /^(?:animation|transition)(?:-|$)/i;
  root.walkDecls((d) => {
    if (!ANIM_PROP.test(d.prop)) return;
    for (let p = d.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'atrule' && /^(layer|.*keyframes)$/i.test(p.name)) return;
    }
    d.important = true;
  });
  postcss([layerImportantAnim('gamutant-anim')]).process(root, { from: undefined }).sync();
  if (!plain) {
    inlineSingleUse(root); colocateShared(root); colocateFitGradient(root); minifyAst(root); mergeReadbackContainers(root); coalesceSupports(root);
    root = postcss.parse(superoptimizeColors(optimizeAstAndHops(root.toString()).css, { brotliCse: false, ruleCse: false }).css);
    pruneDeadPrivates(root);
    mergeSameSelectorRules(root);
    inlineSingleUse(root);
    minifyAst(root);
    coalesceSupports(root);
    mergeSameSelectorRules(root);
    channelKeywordFirst(root);
  }
  root.prepend(postcss.atRule({ name: 'layer', params: 'gamutant-anim,gamutant,gamutant-s1,gamutant-s2,gamutant-s3,gamutant-s4' }));
  if (!plain) {
    canonicalizeAtRules(root, { sortProperties: true, sortKeyframes: true, groupFontFaces: false });
    hoistProperties(root);
  }
  const bodyCss = root.toString().replace(/\n\s*\n/g, '\n').trim();
  let classCss = bodyCss;
  const hintMap = new Map();
  if (!plain) {
    const coreSyms = new Set();
    root.walkRules((r) => {
      if (!/\.gamut-(?:fit-screen|screen-edge|pipe)(?![\w-])/.test(r.selector)) return;
      for (const m of r.toString().matchAll(/--gamut--[a-zA-Z0-9_-]+/g)) coreSyms.add(m[0]);
    });
    const map1 = new Map(), map2 = new Map();
    const first = compactPrivates(bodyCss, { outPrefix, pin, mapOut: map1, boost: coreSyms, alphabet });
    const coreMid = new Set([...coreSyms].map((n) => map1.get(n) ?? n));
    classCss = finalStages(first, { link: defaultLink, ...final, outPrefix, pin, poolPrefix, mapOut: map2, boost: coreMid, alphabet, exclusiveGroupsFor });
    for (const [orig, mid] of map1) {
      const fin = map2.get(mid) ?? mid;
      if (fin.startsWith('--gamut--')) hintMap.set(orig, fin.slice('--gamut--'.length));
    }
  }
  classCss = gateSiblingIndexOnTone(classCss);
  // Last: the layer sorts a rule's declarations by name.
  let layeredCss = wrapInLayer(classCss, 'gamutant', postcss, { exclusiveGroups: exclusiveGroupsFor(classCss) });
  if (firstName || prioritySelector) layeredCss = startNamesAt(layeredCss, firstName, { prefix: outPrefix, alphabet, pin, prioritySelector });
  const classProps = new Set([...classCss.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]));
  const bodyRegs = new Set([...bodyCss.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]));
  const bodyFns = new Set([...bodyCss.matchAll(/@function\s+(--gamut--[\w-]+)\s*\(/g)].map((m) => m[1]));
  const fnOut = fnCss ? shipFunctions(fnCss, { plain, hintMap, classProps, bodyFns, bodyRegs }) : '';
  const combined = fnOut ? `${layeredCss}\n${fnOut}` : layeredCss;
  return `${banner}\n${combined}\n`;
}

export function formatFnSheet(fnOut) {
  return `/* gamutant.css functions
${LICENSE_LINES}
*/\n${fnOut}\n`;
}
