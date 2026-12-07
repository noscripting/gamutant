#!/usr/bin/env node

// + TreePed Interactive Fixed-DOM Dead-Rule Pruner & Descendant-to-Child Strengthener (Hague, Lin, Ong — OOPSLA 2015, W2950222175).
//
// Generalized implementation:
//   1. Exact 4-tuple specificity (important, a, b, c) + ~100-pair CSS shorthand conflict table (W2950200854 App. B.3).
//   2. Recursive optimization inside conditional group at-rules (`@media`, `@supports`, `@container`, `@layer`, `@scope`)
//      while preserving `@keyframes`, `@property`, `@font-face`, `@page`, and nested CSS rules verbatim.
//   3. Full SatCSS relaxed cascade order `<` + Hague et al. Theorem 1 orderable-biclique insertion (`<<_j^B` interval
//      feasibility check across BOTH free AND cascade-ordered edges!) + gzip-friendly sorting.
//   4. Full multi-compound TreePed fixed-DOM interactive dead-rule pruning and descendant-to-child strengthening
//      (handles arbitrary multi-compound chains `.a .b .c` -> `.a > .b > .c` via exact suffix entry-node matching).

import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

// ---- Shorthand Conflict Map (W2950200854 App. B.3) ----
const SHORTHAND_FAMILIES = [
  ['font', 'font-style', 'font-variant', 'font-weight', 'font-stretch', 'font-size', 'line-height', 'font-family'],
  ['margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'margin-inline', 'margin-inline-start', 'margin-inline-end', 'margin-block', 'margin-block-start', 'margin-block-end'],
  ['padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'padding-inline', 'padding-inline-start', 'padding-inline-end', 'padding-block', 'padding-block-start', 'padding-block-end'],
  ['border', 'border-width', 'border-style', 'border-color', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'],
  ['background', 'background-color', 'background-image', 'background-position', 'background-size', 'background-repeat', 'background-origin', 'background-clip', 'background-attachment'],
  ['flex', 'flex-grow', 'flex-shrink', 'flex-basis'],
  ['flex-flow', 'flex-direction', 'flex-wrap'],
  ['grid', 'grid-template', 'grid-template-rows', 'grid-template-columns', 'grid-template-areas', 'grid-auto-rows', 'grid-auto-columns', 'grid-auto-flow'],
  ['grid-area', 'grid-row', 'grid-column', 'grid-row-start', 'grid-row-end', 'grid-column-start', 'grid-column-end'],
  ['place-items', 'align-items', 'justify-items'],
  ['place-content', 'align-content', 'justify-content'],
  ['place-self', 'align-self', 'justify-self'],
  ['gap', 'row-gap', 'column-gap'],
  ['inset', 'top', 'right', 'bottom', 'left', 'inset-inline', 'inset-inline-start', 'inset-inline-end', 'inset-block', 'inset-block-start', 'inset-block-end'],
  ['overflow', 'overflow-x', 'overflow-y'],
  ['animation', 'animation-name', 'animation-duration', 'animation-timing-function', 'animation-delay', 'animation-iteration-count', 'animation-direction', 'animation-fill-mode', 'animation-play-state', 'animation-timeline', 'animation-range'],
  ['transition', 'transition-property', 'transition-duration', 'transition-timing-function', 'transition-delay', 'transition-behavior'],
  ['outline', 'outline-width', 'outline-style', 'outline-color'],
  ['border-radius', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
  ['container', 'container-name', 'container-type'],
  ['all'],
];

const SHORTHAND_MAP = new Map();
for (const fam of SHORTHAND_FAMILIES) {
  const short = fam[0];
  for (const p of fam) {
    if (!SHORTHAND_MAP.has(p)) SHORTHAND_MAP.set(p, new Set());
    SHORTHAND_MAP.get(p).add(short);
  }
}

export function propsConflict(p1, p2) {
  if (p1 === p2) return true;
  if (p1 === 'all' || p2 === 'all') return true;
  const f1 = SHORTHAND_MAP.get(p1);
  const f2 = SHORTHAND_MAP.get(p2);
  if (!f1 || !f2) return false;
  for (const short of f1) {
    if (f2.has(short) && (p1 === short || p2 === short)) return true;
  }
  return false;
}

// ---- Exact CSS Specificity (important, a, b, c) ----
export function selectorSpecificity(sel) {
  const cleaned = sel.replace(/:where\([^)]*\)/g, '');
  const a = (cleaned.match(/#[a-zA-Z_-][\w-]*/g) ?? []).length;
  const attrs = (cleaned.match(/\[[^\]]+\]/g) ?? []).length;
  const classes = (cleaned.match(/\.[a-zA-Z_-][\w-]*/g) ?? []).length;
  const pClasses = (cleaned.match(/(?<!:):[a-zA-Z-]+/g) ?? []).filter((m) => !/^:(?:not|is|where|has)$/i.test(m)).length;
  const pElems = (cleaned.match(/::[a-zA-Z-]+/g) ?? []).length;
  const tags = (cleaned.replace(/#[a-zA-Z_-][\w-]*/g, ' ').replace(/\.[a-zA-Z_-][\w-]*/g, ' ').replace(/\[[^\]]+\]/g, ' ').replace(/::?[a-zA-Z-]+(?:\([^)]*\))?/g, ' ').match(/\b[a-zA-Z][a-zA-Z0-9-]*\b/g) ?? []).length;
  return [a, classes + attrs + pClasses, tags + pElems];
}

export function declSpecificity(sel, decl) {
  const [a, b, c] = selectorSpecificity(sel);
  return `${decl.important ? 1 : 0}:${a}:${b}:${c}`;
}

// ---- Recursive Zero-Dep CSS Parser (supports @media, @supports, @container, @layer, @scope) ----
const RECURSIVE_AT_RULES = new Set(['media', 'supports', 'container', 'layer', 'scope']);

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitTopLevel(str, sep) {
  const out = [];
  let depthP = 0, depthB = 0, quote = '', start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) { if (ch === quote && str[i - 1] !== '\\') quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depthP++;
    else if (ch === ')') depthP = Math.max(0, depthP - 1);
    else if (ch === '[') depthB++;
    else if (ch === ']') depthB = Math.max(0, depthB - 1);
    else if (ch === sep && depthP === 0 && depthB === 0) {
      out.push(str.slice(start, i));
      start = i + 1;
    }
  }
  out.push(str.slice(start));
  return out;
}

export function parseStylesheet(css) {
  const s = stripComments(css);
  const items = []; // { kind: 'at' | 'group' | 'rule', raw?, header?, items?, selectors?, decls? }
  let i = 0, n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;
    const start = i;
    let quote = '', depthP = 0, depthB = 0;
    if (s[i] === '@') {
      while (i < n) {
        const ch = s[i];
        if (quote) { if (ch === quote && s[i - 1] !== '\\') quote = ''; i++; continue; }
        if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
        if (ch === ';') { i++; items.push({ kind: 'at', raw: s.slice(start, i).trim() }); break; }
        if (ch === '{') {
          const header = s.slice(start, i).trim();
          const atName = header.match(/^@([a-zA-Z-]+)/)?.[1]?.toLowerCase() ?? '';
          const bodyStart = i + 1;
          let depth = 1; i++;
          while (i < n && depth > 0) {
            const c2 = s[i];
            if (quote) { if (c2 === quote && s[i - 1] !== '\\') quote = ''; i++; continue; }
            if (c2 === '"' || c2 === "'") { quote = c2; i++; continue; }
            if (c2 === '{') depth++;
            else if (c2 === '}') depth--;
            i++;
          }
          const inner = s.slice(bodyStart, i - 1).trim();
          if (RECURSIVE_AT_RULES.has(atName)) {
            items.push({ kind: 'group', header, items: parseStylesheet(inner) });
          } else {
            items.push({ kind: 'at', raw: s.slice(start, i).trim() });
          }
          break;
        }
        i++;
      }
      continue;
    }
    while (i < n && !(s[i] === '{' && !quote && depthP === 0 && depthB === 0)) {
      const ch = s[i];
      if (quote) { if (ch === quote && s[i - 1] !== '\\') quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depthP++;
      else if (ch === ')') depthP = Math.max(0, depthP - 1);
      else if (ch === '[') depthB++;
      else if (ch === ']') depthB = Math.max(0, depthB - 1);
      i++;
    }
    if (i >= n) break;
    const selStr = s.slice(start, i).trim();
    i++;
    const bodyStart = i;
    let depth = 1;
    while (i < n && depth > 0) {
      const ch = s[i];
      if (quote) { if (ch === quote && s[i - 1] !== '\\') quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') depth--;
      i++;
    }
    const body = s.slice(bodyStart, i - 1).trim();
    if (body.includes('{')) {
      items.push({ kind: 'at', raw: `${selStr} { ${body} }` });
      continue;
    }
    const selectors = splitTopLevel(selStr, ',').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean);
    const decls = splitTopLevel(body, ';').map((d) => d.trim()).filter(Boolean).map((d) => {
      const colon = d.indexOf(':');
      if (colon < 0) return null;
      const prop = d.slice(0, colon).trim();
      let val = d.slice(colon + 1).trim();
      let important = false;
      if (/!\s*important$/i.test(val)) {
        important = true;
        val = val.replace(/!\s*important$/i, '').trim();
      }
      const key = `${prop}:${val}${important ? '!important' : ''}`;
      return { prop, val, important, key };
    }).filter(Boolean);
    if (selectors.length && decls.length) {
      items.push({ kind: 'rule', selectors, decls });
    }
  }
  return items;
}

// ---- Minimal Fixed-DOM HTML Parser & Multi-Compound TreePed Matcher (W2950222175) ----
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

export function parseStaticDom(html) {
  const nodes = [];
  const root = { id: 0, tag: '#document', elId: '', classes: new Set(), attrs: new Map(), parent: null, children: [] };
  const stack = [root];
  const tagRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>/g;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const closeTag = m[1].toLowerCase();
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === closeTag) { stack.length = k; break; }
      }
      continue;
    }
    const tag = m[2].toLowerCase();
    const attrStr = m[3] || '';
    const selfClose = !!m[4] || VOID_TAGS.has(tag);
    const attrs = new Map();
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs.set(am[1].toLowerCase(), am[2] ?? am[3] ?? am[4] ?? '');
    }
    const parent = stack[stack.length - 1];
    const node = {
      id: nodes.length + 1,
      tag,
      elId: attrs.get('id') || '',
      classes: new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean)),
      attrs,
      parent: parent === root ? null : parent,
      children: [],
    };
    parent.children.push(node);
    nodes.push(node);
    if (!selfClose) stack.push(node);
  }
  return { root, nodes };
}

const INTERACTIVE_PSEUDOS = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within', 'checked', 'indeterminate',
  'open', 'popover-open', 'target', 'valid', 'invalid', 'user-valid', 'user-invalid',
  'placeholder-shown', 'disabled', 'enabled', 'in-range', 'out-of-range', 'visited', 'link',
  'modal', 'fullscreen', 'empty', 'first-child', 'last-child', 'only-child',
]);

function matchSimpleCompound(compound, node) {
  let s = compound.replace(/::[a-zA-Z-]+/g, '');
  if (/:(?:has|not|is|where|nth-[a-z-]+)\(/i.test(s)) return true;
  s = s.replace(/:([a-zA-Z-]+)/g, (_, p) => (INTERACTIVE_PSEUDOS.has(p.toLowerCase()) ? '' : `:${p}`));
  if (s.includes(':')) return true;

  const attrRe = /\[([a-zA-Z0-9_:-]+)(?:([~|^$*]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let am;
  while ((am = attrRe.exec(s)) !== null) {
    const k = am[1].toLowerCase(), op = am[2], v = am[3] ?? am[4] ?? am[5] ?? '';
    if (!node.attrs.has(k)) return false;
    const actual = node.attrs.get(k);
    if (op === '=' && actual !== v) return false;
    if (op === '^=' && !actual.startsWith(v)) return false;
    if (op === '$=' && !actual.endsWith(v)) return false;
    if (op === '*=' && !actual.includes(v)) return false;
    if (op === '~=' && !actual.split(/\s+/).includes(v)) return false;
  }
  s = s.replace(attrRe, '');

  for (const im of s.matchAll(/#([a-zA-Z_-][\w-]*)/g)) {
    if (node.elId !== im[1]) return false;
  }
  s = s.replace(/#[a-zA-Z_-][\w-]*/g, '');

  for (const cm of s.matchAll(/\.([a-zA-Z_-][\w-]*)/g)) {
    if (!node.classes.has(cm[1])) return false;
  }
  s = s.replace(/\.[a-zA-Z_-][\w-]*/g, '');

  const tag = s.trim().toLowerCase();
  if (tag && tag !== '*' && node.tag !== tag) return false;
  return true;
}

function parseSelectorChain(sel) {
  const parts = [];
  let cur = '', depthP = 0, depthB = 0, quote = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) { cur += ch; if (ch === quote && sel[i - 1] !== '\\') quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') { depthP++; cur += ch; continue; }
    if (ch === ')') { depthP = Math.max(0, depthP - 1); cur += ch; continue; }
    if (ch === '[') { depthB++; cur += ch; continue; }
    if (ch === ']') { depthB = Math.max(0, depthB - 1); cur += ch; continue; }
    if (depthP === 0 && depthB === 0 && (ch === '>' || ch === '+' || ch === '~' || ch === ' ')) {
      if (cur.trim()) parts.push({ kind: 'comp', text: cur.trim() });
      cur = '';
      if (ch !== ' ') {
        if (parts.length && parts[parts.length - 1].kind === 'comb') parts[parts.length - 1].op = ch;
        else parts.push({ kind: 'comb', op: ch });
      } else if (parts.length && parts[parts.length - 1].kind === 'comp') {
        parts.push({ kind: 'comb', op: ' ' });
      }
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push({ kind: 'comp', text: cur.trim() });
  if (parts.length && parts[parts.length - 1].kind === 'comb') parts.pop();
  return parts;
}

function matchChainAt(parts, idx, node) {
  if (!node || !matchSimpleCompound(parts[idx].text, node)) return false;
  if (idx === 0) return true;
  const comb = parts[idx - 1].op;
  const prevIdx = idx - 2;
  if (comb === '>') return node.parent ? matchChainAt(parts, prevIdx, node.parent) : false;
  if (comb === ' ') {
    let cur = node.parent;
    while (cur) {
      if (matchChainAt(parts, prevIdx, cur)) return true;
      cur = cur.parent;
    }
    return false;
  }
  const sibs = node.parent ? node.parent.children : null;
  if (!sibs) return false;
  const pos = sibs.indexOf(node);
  if (comb === '+') return pos > 0 && matchChainAt(parts, prevIdx, sibs[pos - 1]);
  if (comb === '~') {
    for (let k = pos - 1; k >= 0; k--) if (matchChainAt(parts, prevIdx, sibs[k])) return true;
    return false;
  }
  return true;
}

// Collect all entry nodes (nodes matched by parts[0]) that participate in a valid match of `parts` ending at `node`.
function matchChainEntryNodes(parts, idx, node, outSet) {
  if (!node || !matchSimpleCompound(parts[idx].text, node)) return;
  if (idx === 0) { outSet.add(node); return; }
  const comb = parts[idx - 1].op;
  const prevIdx = idx - 2;
  if (comb === '>') {
    if (node.parent) matchChainEntryNodes(parts, prevIdx, node.parent, outSet);
    return;
  }
  if (comb === ' ') {
    let cur = node.parent;
    while (cur) {
      matchChainEntryNodes(parts, prevIdx, cur, outSet);
      cur = cur.parent;
    }
    return;
  }
  const sibs = node.parent ? node.parent.children : null;
  if (!sibs) return;
  const pos = sibs.indexOf(node);
  if (comb === '+') {
    if (pos > 0) matchChainEntryNodes(parts, prevIdx, sibs[pos - 1], outSet);
  } else if (comb === '~') {
    for (let k = pos - 1; k >= 0; k--) matchChainEntryNodes(parts, prevIdx, sibs[k], outSet);
  }
}

export function matchedNodesOnDom(sel, dom) {
  const parts = parseSelectorChain(sel);
  if (!parts.length) return new Set();
  const out = new Set();
  for (const node of dom.nodes) {
    if (matchChainAt(parts, parts.length - 1, node)) out.add(node.id);
  }
  return out;
}

// Generalized TreePed Sec. 7 (W2950222175 L1452-1460): Descendant-to-Child Strengthening across
// arbitrary multi-compound chains (`.a .b .c` -> `.a > .b > .c`) via exact suffix entry-node matching!
export function strengthenDescendantToChild(sel, dom) {
  const parts = parseSelectorChain(sel);
  let changed = false;
  for (let i = 1; i < parts.length; i += 2) {
    if (parts[i].op !== ' ') continue;
    const prefix = parts.slice(0, i);
    const suffix = parts.slice(i + 1);
    const entryNodes = new Set();
    for (const node of dom.nodes) {
      matchChainEntryNodes(suffix, suffix.length - 1, node, entryNodes);
    }
    let directHit = false;
    let deepHit = false;
    for (const entry of entryNodes) {
      if (entry.parent && matchChainAt(prefix, prefix.length - 1, entry.parent)) directHit = true;
      let anc = entry.parent?.parent ?? null;
      while (anc) {
        if (matchChainAt(prefix, prefix.length - 1, anc)) { deepHit = true; break; }
        anc = anc.parent;
      }
      if (deepHit) break;
    }
    if (directHit && !deepHit) {
      parts[i].op = '>';
      changed = true;
    }
  }
  if (!changed) return sel;
  return parts.map((p) => (p.kind === 'comp' ? p.text : (p.op === ' ' ? ' ' : ` ${p.op} `))).join('');
}

// ---- SatCSS Relaxed Cascade Edge Order & Full Orderable Biclique Rule Merger (W2950200854) ----
function selectorsMayIntersect(s1, s2, dom, matchCache) {
  if (s1 === s2) return true;
  if (dom) {
    let m1 = matchCache.get(s1);
    if (!m1) { m1 = matchedNodesOnDom(s1, dom); matchCache.set(s1, m1); }
    let m2 = matchCache.get(s2);
    if (!m2) { m2 = matchedNodesOnDom(s2, dom); matchCache.set(s2, m2); }
    for (const id of m1) if (m2.has(id)) return true;
    return false;
  }
  const pe1 = s1.match(/::[a-zA-Z-]+/)?.[0] ?? '';
  const pe2 = s2.match(/::[a-zA-Z-]+/)?.[0] ?? '';
  if (pe1 !== pe2) return false;
  return true;
}

// Generalized SatCSS biclique merger implementing Hague et al. Theorem 1 (`<<_j^B` orderability):
// Merges BOTH order-free edges AND cascade-ordered edges whenever an order-preserving insertion slot `j` exists!
function mergeRuleBlock(rules, dom, matchCache, { gzipSort = true } = {}) {
  if (rules.length <= 1) return rules;
  const declByKey = new Map();
  const edgeLast = new Map();
  for (let r = 0; r < rules.length; r++) {
    for (const sel of rules[r].selectors) {
      for (let d = 0; d < rules[r].decls.length; d++) {
        const decl = rules[r].decls[d];
        declByKey.set(decl.key, decl);
        edgeLast.set(`${sel}\0${decl.key}`, { ruleIdx: r, declIdx: d, sel, decl });
      }
    }
  }

  const activeEdges = [...edgeLast.values()];
  const eKey = (e) => `${e.sel}\0${e.decl.key}`;
  const posOrd = (a, b) => (a.ruleIdx !== b.ruleIdx ? a.ruleIdx - b.ruleIdx : a.declIdx - b.declIdx);

  const bySel = new Map();
  for (const e of activeEdges) {
    if (!bySel.has(e.sel)) bySel.set(e.sel, new Map());
    bySel.get(e.sel).set(e.decl.key, e);
  }

  // Compute exact relaxed precedence `<` (W2950200854 L1418-1430)
  const preds = new Map(); // edgeKey -> Set<edgeKey>
  const succs = new Map(); // edgeKey -> Set<edgeKey>
  const bySpec = new Map();
  for (const e of activeEdges) {
    const sp = declSpecificity(e.sel, e.decl);
    if (!bySpec.has(sp)) bySpec.set(sp, []);
    bySpec.get(sp).push(e);
  }

  for (const grp of bySpec.values()) {
    for (let i = 0; i < grp.length; i++) {
      const a = grp[i], ak = eKey(a);
      for (let j = 0; j < grp.length; j++) {
        if (i === j) continue;
        const b = grp[j];
        if (a.decl.key === b.decl.key) continue;
        if (!propsConflict(a.decl.prop, b.decl.prop)) continue;
        if (posOrd(a, b) >= 0) continue;
        if (!selectorsMayIntersect(a.sel, b.sel, dom, matchCache)) continue;
        const alt = bySel.get(b.sel)?.get(a.decl.key);
        if (alt && posOrd(alt, b) > 0) continue;
        const bk = eKey(b);
        if (!succs.has(ak)) succs.set(ak, new Set());
        if (!preds.has(bk)) preds.set(bk, new Set());
        succs.get(ak).add(bk);
        preds.get(bk).add(ak);
      }
    }
  }

  // Maintain live ordered rule slots (initially one slot per original rule, active edges only) so we can
  // insert orderable bicliques `B` at any valid slot `j` in `[lo(B), hi(B)]` (Hague et al. `C[B -> j]↓`)!
  const slots = Array.from({ length: rules.length }, () => new Set()); // slotIdx -> Set<edgeKey>
  const edgeSlot = new Map(); // edgeKey -> current slotIdx
  for (const e of activeEdges) {
    const ek = eKey(e);
    slots[e.ruleIdx].add(ek);
    edgeSlot.set(ek, e.ruleIdx);
  }
  const lockedEdges = new Set(); // edges already placed inside a merged biclique

  // Helper: check if biclique edge-set `bEdges` has no internal precedence edge and find valid insertion slot `j`.
  function findOrderableSlot(bEdges) {
    for (const ek of bEdges) {
      const sc = succs.get(ek);
      if (sc) for (const s of sc) if (bEdges.has(s)) return -1;
    }
    let lo = 0, hi = slots.length;
    for (const ek of bEdges) {
      const pr = preds.get(ek);
      if (pr) for (const p of pr) if (!bEdges.has(p)) lo = Math.max(lo, edgeSlot.get(p) + 1);
      const sc = succs.get(ek);
      if (sc) for (const s of sc) if (!bEdges.has(s)) hi = Math.min(hi, edgeSlot.get(s));
    }
    return lo <= hi ? lo : -1;
  }

  // Build bipartite adjacency over ALL active edges (free + cascade-ordered!)
  const declToSels = new Map();
  const selToDecls = new Map();
  for (const e of activeEdges) {
    if (!declToSels.has(e.decl.key)) declToSels.set(e.decl.key, new Set());
    if (!selToDecls.has(e.sel)) selToDecls.set(e.sel, new Set());
    declToSels.get(e.decl.key).add(e.sel);
    selToDecls.get(e.sel).add(e.decl.key);
  }

  const remSelsForDecl = new Map([...declToSels.entries()].map(([k, s]) => [k, new Set(s)]));
  const bicliqueRules = new Map(); // slotIdx -> { selectors, declKeys } (merged rules inserted into slots)

  while (true) {
    let bestB = null;
    let bestGain = 0;
    let bestSlot = -1;
    const seenSelSets = new Set();

    for (const [, sels] of remSelsForDecl) {
      if (sels.size < 2) continue;
      const selArr = [...sels].sort();
      const sig = selArr.join('\0');
      if (seenSelSets.has(sig)) continue;
      seenSelSets.add(sig);

      const commonDecls = [];
      for (const dk of selToDecls.get(selArr[0])) {
        if (selArr.every((s) => !lockedEdges.has(`${s}\0${dk}`) && selToDecls.get(s)?.has(dk))) {
          commonDecls.push(dk);
        }
      }
      if (!commonDecls.length) continue;

      const bEdges = new Set();
      for (const s of selArr) for (const dk of commonDecls) bEdges.add(`${s}\0${dk}`);
      const insSlot = findOrderableSlot(bEdges);
      if (insSlot < 0) continue;

      const declBytes = commonDecls.reduce((sum, dk) => sum + dk.length + 1, 0);
      const selBytes = selArr.reduce((sum, s) => sum + s.length + 1, 0);
      const separateCost = selArr.length * declBytes + selBytes;
      const mergedCost = selBytes + declBytes + 2;
      const gain = separateCost - mergedCost;
      if (gain > bestGain) {
        bestGain = gain;
        bestB = { selectors: selArr, declKeys: commonDecls, bEdges };
        bestSlot = insSlot;
      }
    }

    if (!bestB || bestGain <= 0) break;

    // Insert new slot at `bestSlot` and move all `bEdges` into it (updating slot indices for slots >= bestSlot).
    for (const ek of bestB.bEdges) {
      slots[edgeSlot.get(ek)].delete(ek);
    }
    slots.splice(bestSlot, 0, new Set(bestB.bEdges));
    // Re-index bicliqueRules and edgeSlot after insertion
    const shifted = new Map();
    for (const [idx, val] of bicliqueRules) shifted.set(idx >= bestSlot ? idx + 1 : idx, val);
    bicliqueRules.clear();
    for (const [idx, val] of shifted) bicliqueRules.set(idx, val);
    bicliqueRules.set(bestSlot, { selectors: bestB.selectors, declKeys: bestB.declKeys });

    for (let sIdx = 0; sIdx < slots.length; sIdx++) {
      for (const ek of slots[sIdx]) edgeSlot.set(ek, sIdx);
    }
    for (const ek of bestB.bEdges) {
      lockedEdges.add(ek);
      const [sel, dk] = ek.split('\0');
      remSelsForDecl.get(dk)?.delete(sel);
    }
  }

  // Emit all non-empty slots in exact cascade-preserving order, consolidating identical-decl selectors within each slot.
  const outRules = [];
  for (let sIdx = 0; sIdx < slots.length; sIdx++) {
    const slotEdges = slots[sIdx];
    if (!slotEdges.size) continue;
    const merged = bicliqueRules.get(sIdx);
    if (merged) {
      const dks = gzipSort ? merged.declKeys.slice().sort() : merged.declKeys;
      outRules.push({
        kind: 'rule',
        selectors: gzipSort ? merged.selectors.slice().sort() : merged.selectors,
        decls: dks.map((k) => declByKey.get(k)),
      });
      continue;
    }
    const perSel = new Map();
    for (const ek of slotEdges) {
      const e = edgeLast.get(ek);
      if (!perSel.has(e.sel)) perSel.set(e.sel, []);
      perSel.get(e.sel).push(e);
    }
    const sigMap = new Map();
    for (const [sel, es] of perSel) {
      es.sort((a, b) => a.declIdx - b.declIdx);
      // Only sort declarations within a selector when none of them conflict with each other!
      const hasInternalConflict = es.some((a, i) => es.some((b, j) => i < j && propsConflict(a.decl.prop, b.decl.prop)));
      const dks = (gzipSort && !hasInternalConflict) ? es.map((x) => x.decl.key).sort() : es.map((x) => x.decl.key);
      const sig = dks.join('\0');
      if (!sigMap.has(sig)) sigMap.set(sig, { selectors: [], decls: dks.map((k) => declByKey.get(k)) });
      sigMap.get(sig).selectors.push(sel);
    }
    for (const { selectors, decls } of sigMap.values()) {
      outRules.push({ kind: 'rule', selectors: gzipSort ? selectors.sort() : selectors, decls });
    }
  }

  return outRules;
}

export function emitStylesheet(items) {
  return items.map((it) => {
    if (it.kind === 'at') return it.raw;
    if (it.kind === 'group') {
      const inner = emitStylesheet(it.items);
      return inner ? `${it.header}{\n${inner}\n}` : '';
    }
    const body = it.decls.map((d) => `${d.prop}:${d.val}${d.important ? '!important' : ''}`).join(';');
    return `${it.selectors.join(',')}{${body}}`;
  }).filter(Boolean).join('\n');
}

// ---- Recursive Optimizer over Item Lists ----
function optimizeItems(items, dom, matchCache, opts, counters) {
  let cur = items;
  if (dom) {
    const next = [];
    for (const it of cur) {
      if (it.kind === 'group') {
        const sub = optimizeItems(it.items, dom, matchCache, opts, counters);
        if (sub.length) next.push({ ...it, items: sub });
        continue;
      }
      if (it.kind !== 'rule') { next.push(it); continue; }
      const kept = [];
      for (let sel of it.selectors) {
        if (opts.pruneDead) {
          let m = matchCache.get(sel);
          if (!m) { m = matchedNodesOnDom(sel, dom); matchCache.set(sel, m); }
          if (m.size === 0) { counters.prunedSelectors++; continue; }
        }
        if (opts.strengthenChild) {
          const stronger = strengthenDescendantToChild(sel, dom);
          if (stronger !== sel) { counters.strengthenedSelectors++; sel = stronger; }
        }
        kept.push(sel);
      }
      if (kept.length) next.push({ ...it, selectors: kept });
    }
    cur = next;
  } else {
    cur = cur.map((it) => (it.kind === 'group' ? { ...it, items: optimizeItems(it.items, dom, matchCache, opts, counters) } : it));
  }

  if (opts.mergeBicliques) {
    const merged = [];
    let run = [];
    const flush = () => {
      if (run.length) { merged.push(...mergeRuleBlock(run, dom, matchCache, { gzipSort: opts.gzipSort })); run = []; }
    };
    for (const it of cur) {
      if (it.kind === 'rule') run.push(it);
      else { flush(); merged.push(it); }
    }
    flush();
    cur = merged;
  }

  return cur;
}

// ---- Main SatCSS + TreePed Optimizer Entry Point ----
export function satCssOptimize(css, {
  html = null,
  pruneDead = true,
  strengthenChild = true,
  mergeBicliques = true,
  gzipSort = true,
} = {}) {
  const dom = html ? parseStaticDom(html) : null;
  const matchCache = new Map();
  const counters = { prunedSelectors: 0, strengthenedSelectors: 0 };
  const items = optimizeItems(parseStylesheet(css), dom, matchCache, {
    pruneDead, strengthenChild, mergeBicliques, gzipSort,
  }, counters);

  const outCss = emitStylesheet(items);
  const inBytes = Buffer.byteLength(css);
  const outBytes = Buffer.byteLength(outCss);
  const inGzip = gzipSync(Buffer.from(css)).length;
  const outGzip = gzipSync(Buffer.from(outCss)).length;

  return {
    css: outCss,
    stats: {
      inBytes,
      outBytes,
      savedBytes: inBytes - outBytes,
      savedPct: inBytes ? Number((((inBytes - outBytes) / inBytes) * 100).toFixed(2)) : 0,
      inGzip,
      outGzip,
      savedGzip: inGzip - outGzip,
      prunedSelectors: counters.prunedSelectors,
      strengthenedSelectors: counters.strengthenedSelectors,
    },
  };
}

// ---- CLI Self-Test ----
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--self-test')) {
  const checks = [];
  const ok = (name, cond, detail) => checks.push({ name, pass: !!cond, detail });

  // 1. SatCSS biclique merge across 4 rules
  {
    const css = `
      .a { color: red; padding: 8px; display: flex; }
      .b { color: red; padding: 8px; display: flex; }
      .c { color: red; padding: 8px; margin: 4px; }
      .d { color: red; padding: 8px; margin: 4px; }
    `;
    const res = satCssOptimize(css);
    ok('SatCSS biclique merger consolidates shared declarations across 4 rules cleanly',
      res.stats.savedBytes > 40 && res.css.includes('.a,.b,.c,.d'),
      res.stats);
  }

  // 2. Orderable biclique insertion across cascade-ordered rules (W2950200854 Theorem 1)
  {
    const css = `
      .x { color: red; padding: 12px; display: grid; }
      .y { color: blue; padding: 12px; display: grid; }
    `;
    const html = `<div class="x y"></div>`;
    const res = satCssOptimize(css, { html });
    const posRed = res.css.indexOf('color:red');
    const posBlue = res.css.indexOf('color:blue');
    ok('SatCSS orderable biclique merges shared padding+display while preserving .x color < .y color',
      posRed >= 0 && posBlue > posRed && res.css.includes('.x,.y{display:grid;padding:12px}'),
      { css: res.css });
  }

  // 3. Recursive @media / @layer optimization + multi-compound TreePed strengthening (.app .card .title -> .app > .card > .title)
  {
    const html = `<div class="app"><div class="card"><span class="title">hi</span><input type="checkbox" class="chk"></div></div>`;
    const css = `
      @media (min-width: 100px) {
        .app .card .title { font-weight: 700; color: navy; padding: 6px; }
        .app .card .chk:checked { opacity: 0.5; color: navy; padding: 6px; }
        .ghost .missing { color: magenta; }
      }
    `;
    const res = satCssOptimize(css, { html });
    ok('Recursive @media + multi-compound TreePed strengthens .app > .card > .title, prunes .ghost, merges inside @media',
      res.stats.prunedSelectors === 1 && res.stats.strengthenedSelectors === 2
      && !res.css.includes('.ghost')
      && res.css.includes('.app > .card > .title')
      && res.css.includes('.app > .card > .chk:checked')
      && res.css.includes('color:navy;padding:6px'),
      { stats: res.stats, css: res.css });
  }

  // 4. Shorthand conflict table catches `font` <-> `line-height`
  {
    ok('shorthand conflict table detects font <-> line-height and margin <-> margin-left',
      propsConflict('font', 'line-height') && propsConflict('margin', 'margin-left') && !propsConflict('color', 'margin'));
  }

  let fail = 0;
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i];
    if (!c.pass) fail++;
    console.log(`${c.pass ? 'ok' : 'not ok'} ${i + 1} - ${c.name}`, c.pass ? '' : JSON.stringify(c.detail));
  }
  console.log(`1..${checks.length}\n# ${checks.length - fail} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
