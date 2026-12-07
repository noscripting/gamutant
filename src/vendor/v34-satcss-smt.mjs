
// (Matthew Hague, Anthony Widjaja Lin, Chih-Duo Hong — "CSS Minification via Constraint Solving", ACM TOPLAS 2019 / PLDI 2018).
//

//   1. Parses CSS via `parseStylesheet()`, computes exact 4-tuple specificity (`declSpecificity`)
//      and shorthand conflict graph (`propsConflict` — App. B.3).
//   2. Hague–Lin–Hong TOPLAS 2019 §7.1 closed-world `noord` & `disjointClasses` selector-disjointness analysis:
//      drops spurious selector-overlap cascade edges for mutually exclusive states/attributes/classes
//      (`[data-state="0"]` vs `[data-state="1"]`, `:checked` vs `:not(:checked)`, explicit `disjointClasses`,
//      unique tags/ids/pseudo-elements, and optional static `html` DOM).
//   3. Hague–Lin–Hong Prop. 7.1 `>_p` polytime intra-biclique topological ordering (`topoOrderDecls`) +
//      cost-guided biclique factoring so merged blocks preserve exact shorthand/longhand cascade order while
//      unlocking maximum biclique shrinking.
//   4. Segments top-level rules around cascade-sensitive group barriers (`@media`, `@container`, `@supports`, `@layer`, `@scope`)
//      and encodes candidate merge pairs into Z3 `QF_LIA` (`(assert-soft)` MaxSAT), verifying every cascade edge
//      in the returned model.
// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import {
  parseStylesheet,
  emitStylesheet,
  propsConflict,
  declSpecificity,
  satCssOptimize,
  parseStaticDom,
  matchedNodesOnDom,
} from './v33-satcss.mjs';

// =============================================================================
// 1. Prop. 7.1 `>_p` Polytime Intra-Biclique Topological Ordering
// =============================================================================
const SUB_SHORTHAND_FAMILIES = [
  ['border-width', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-inline-width', 'border-block-width'],
  ['border-style', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style', 'border-inline-style', 'border-block-style'],
  ['border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'border-inline-color', 'border-block-color'],
  ['border-top', 'border-top-width', 'border-top-style', 'border-top-color'],
  ['border-right', 'border-right-width', 'border-right-style', 'border-right-color'],
  ['border-bottom', 'border-bottom-width', 'border-bottom-style', 'border-bottom-color'],
  ['border-left', 'border-left-width', 'border-left-style', 'border-left-color'],
  ['margin-inline', 'margin-inline-start', 'margin-inline-end'],
  ['margin-block', 'margin-block-start', 'margin-block-end'],
  ['padding-inline', 'padding-inline-start', 'padding-inline-end'],
  ['padding-block', 'padding-block-start', 'padding-block-end'],
  ['inset-inline', 'inset-inline-start', 'inset-inline-end'],
  ['inset-block', 'inset-block-start', 'inset-block-end'],
  ['grid-row', 'grid-row-start', 'grid-row-end'],
  ['grid-column', 'grid-column-start', 'grid-column-end'],
];
const SUB_SHORTHAND_MAP = new Map();
for (const fam of SUB_SHORTHAND_FAMILIES) {
  const short = fam[0];
  for (const p of fam) {
    if (!SUB_SHORTHAND_MAP.has(p)) SUB_SHORTHAND_MAP.set(p, new Set());
    SUB_SHORTHAND_MAP.get(p).add(short);
  }
}

function declsPropsConflict(p1, p2) {
  if (propsConflict(p1, p2)) return true;
  const f1 = SUB_SHORTHAND_MAP.get(p1);
  const f2 = SUB_SHORTHAND_MAP.get(p2);
  if (!f1 || !f2) return false;
  for (const short of f1) {
    if (f2.has(short) && (p1 === short || p2 === short)) return true;
  }
  return false;
}

function declKey(d) {
  return `${d.prop}:${d.val}${d.important ? '!important' : ''}`;
}

/**
 * Computes the Prop. 7.1 `>_p` intra-rule precedence DAG and emits a canonical,
 * cascade-preserving, lexicographically tie-broken topological ordering of `decls`.
 *
 * For declarations `a` before `b` in the same rule (or `extraEdges` `[keyA, keyB]`):
 * if `propsConflict(a.prop, b.prop)` and `a.important === b.important`, then `b >_p a`
 * (`a` must appear before `b` in the emitted block).
 *
 * Returns `{ ok, decls, edges }` where `ok === false` iff `>_p` contains a cycle.
 */
export function topoOrderDecls(decls, extraEdges = []) {
  // Deduplicate exact identical keys while keeping the last effective occurrence per exact (prop, important)
  const effective = [];
  const lastByPropImp = new Map();
  for (let i = 0; i < decls.length; i++) {
    const d = decls[i];
    const pi = `${d.prop}\0${d.important ? 1 : 0}`;
    lastByPropImp.set(pi, i);
  }
  for (let i = 0; i < decls.length; i++) {
    const d = decls[i];
    const pi = `${d.prop}\0${d.important ? 1 : 0}`;
    if (lastByPropImp.get(pi) === i) {
      effective.push({ ...d, key: d.key ?? declKey(d) });
    }
  }

  const m = effective.length;
  if (m <= 1) return { ok: true, decls: effective, edges: 0 };

  const keyToIdx = new Map();
  for (let i = 0; i < m; i++) keyToIdx.set(effective[i].key, i);

  const adj = Array.from({ length: m }, () => new Set());
  const indeg = new Int32Array(m);

  const addEdge = (u, v) => {
    if (u === v || adj[u].has(v)) return;
    adj[u].add(v);
    indeg[v]++;
  };

  // Intra-rule `>_p` conflict edges: earlier conflicting declaration must precede later one
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      if (effective[i].important !== effective[j].important) continue;
      if (declsPropsConflict(effective[i].prop, effective[j].prop)) {
        addEdge(i, j);
      }
    }
  }

  // Optional cross-rule intra-biclique `>_p` constraints
  for (const [kA, kB] of extraEdges) {
    const u = keyToIdx.get(kA);
    const v = keyToIdx.get(kB);
    if (u !== undefined && v !== undefined) addEdge(u, v);
  }

  // Kahn's topological sort with deterministic lexicographic tie-breaking (gzip-friendly!)
  const ready = [];
  for (let i = 0; i < m; i++) {
    if (indeg[i] === 0) ready.push(i);
  }
  const cmpKey = (a, b) => (effective[a].key < effective[b].key ? -1 : (effective[a].key > effective[b].key ? 1 : 0));
  ready.sort(cmpKey);

  const ordered = [];
  let edgeCount = 0;
  for (let i = 0; i < m; i++) edgeCount += adj[i].size;

  while (ready.length > 0) {
    const u = ready.shift();
    ordered.push(effective[u]);
    let pushed = false;
    for (const v of adj[u]) {
      indeg[v]--;
      if (indeg[v] === 0) {
        ready.push(v);
        pushed = true;
      }
    }
    if (pushed) ready.sort(cmpKey);
  }

  if (ordered.length !== m) {
    return { ok: false, decls: effective, edges: edgeCount };
  }
  return { ok: true, decls: ordered, edges: edgeCount };
}

function ruleSignature(decls) {
  const ord = topoOrderDecls(decls);
  return ord.decls.map((d) => d.key ?? declKey(d)).join(';');
}

// =============================================================================
// 2. Hague–Lin–Hong TOPLAS 2019 §7.1 Closed-World `noord` Disjointness Analysis
// =============================================================================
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

function findBalancedPseudos(compound, name) {
  const out = [];
  const needle = `:${name}(`;
  let i = 0;
  while (i < compound.length) {
    const idx = compound.toLowerCase().indexOf(needle, i);
    if (idx < 0) break;
    let depth = 1, k = idx + needle.length, quote = '';
    while (k < compound.length && depth > 0) {
      const ch = compound[k];
      if (quote) { if (ch === quote && compound[k - 1] !== '\\') quote = ''; k++; continue; }
      if (ch === '"' || ch === "'") { quote = ch; k++; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      k++;
    }
    if (depth === 0) {
      out.push({ start: idx, end: k, inner: compound.slice(idx + needle.length, k - 1).trim() });
      i = k;
    } else {
      break;
    }
  }
  return out;
}

function stripBalancedFnPseudos(compound) {
  let out = '';
  let depthP = 0, quote = '';
  for (let i = 0; i < compound.length; i++) {
    const ch = compound[i];
    if (quote) { if (ch === quote && compound[i - 1] !== '\\') quote = ''; if (depthP === 0) out += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; if (depthP === 0) out += ch; continue; }
    if (ch === '(') { depthP++; continue; }
    if (ch === ')') { depthP = Math.max(0, depthP - 1); continue; }
    if (depthP === 0) out += ch;
  }
  return out.replace(/:[a-zA-Z-]+(?=\s|$|[.#:[\]]|::)/g, (m) => m);
}

/**
 * Extracts exact closed-world structural & state predicates from a single compound selector.
 */
function parseCompoundPredicates(compound) {
  const pseudoElem = compound.match(/::[a-zA-Z-]+(?:\([^)]*\))?/i)?.[0]?.toLowerCase() ?? '';
  const nots = findBalancedPseudos(compound, 'not');
  const hases = findBalancedPseudos(compound, 'has');

  // Remove functional pseudo-class contents (`:not(...)`, `:has(...)`, `:is(...)`, `:where(...)`) before scanning positive tokens
  const fnRanges = [];
  for (const fn of ['not', 'has', 'is', 'where', 'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type']) {
    for (const h of findBalancedPseudos(compound, fn)) fnRanges.push([h.start, h.end]);
  }
  fnRanges.sort((a, b) => a[0] - b[0]);
  let bare = '';
  let cursor = 0;
  for (const [s, e] of fnRanges) {
    if (s > cursor) bare += compound.slice(cursor, s);
    cursor = Math.max(cursor, e);
  }
  if (cursor < compound.length) bare += compound.slice(cursor);
  bare = bare.replace(/::[a-zA-Z-]+(?:\([^)]*\))?/gi, '');

  const attrsExact = new Map(); // attr -> Set<string>
  const attrsPresent = new Set();
  const attrRe = /\[([a-zA-Z0-9_:-]+)(?:\s*([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))(?:\s+[is])?)?\s*\]/g;
  let am;
  while ((am = attrRe.exec(bare)) !== null) {
    const k = am[1].toLowerCase();
    attrsPresent.add(k);
    if (am[2] === '=') {
      const v = am[3] ?? am[4] ?? am[5] ?? '';
      if (!attrsExact.has(k)) attrsExact.set(k, new Set());
      attrsExact.get(k).add(v);
    }
  }
  const noAttr = bare.replace(attrRe, '');

  const ids = new Set();
  for (const im of noAttr.matchAll(/#([a-zA-Z_-][\w-]*)/g)) ids.add(im[1]);
  const noId = noAttr.replace(/#[a-zA-Z_-][\w-]*/g, '');

  const classes = new Set();
  for (const cm of noId.matchAll(/\.([a-zA-Z_-][\w-]*)/g)) classes.add(`.${cm[1]}`);
  const noCls = noId.replace(/\.[a-zA-Z_-][\w-]*/g, '');

  const pseudos = new Set();
  for (const pm of noCls.matchAll(/:([a-zA-Z-]+)/g)) pseudos.add(`:${pm[1].toLowerCase()}`);
  const noPseudo = noCls.replace(/:[a-zA-Z-]+/g, '').trim().toLowerCase();
  const tag = /^[a-z][a-z0-9-]*$/.test(noPseudo) ? noPseudo : '';

  // Collect negated simple tokens inside `:not(...)`
  const negatedTokens = new Set();
  const negatedAttrsExact = new Map();
  const negatedAttrsPresent = new Set();
  for (const n of nots) {
    // Only single-argument simple negations (comma-separated inside :not(a, b) means neither a nor b!)
    for (const arg of n.inner.split(',').map((x) => x.trim()).filter(Boolean)) {
      if (/[ >+~]/.test(arg)) continue;
      negatedTokens.add(arg.toLowerCase());
      const nam = arg.match(/^\[([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\]$/);
      if (nam) {
        const k = nam[1].toLowerCase();
        const v = nam[2] ?? nam[3] ?? nam[4];
        if (v === undefined) negatedAttrsPresent.add(k);
        else {
          if (!negatedAttrsExact.has(k)) negatedAttrsExact.set(k, new Set());
          negatedAttrsExact.get(k).add(v);
        }
      }
    }
  }

  return {
    raw: compound,
    pseudoElem,
    tag,
    ids,
    classes,
    pseudos,
    attrsExact,
    attrsPresent,
    negatedTokens,
    negatedAttrsExact,
    negatedAttrsPresent,
    hases: hases.map((h) => h.inner),
  };
}

const MUTUALLY_EXCLUSIVE_PSEUDO_PAIRS = [
  [':enabled', ':disabled'],
  [':valid', ':invalid'],
  [':read-only', ':read-write'],
  [':in-range', ':out-of-range'],
];

function compoundsDisjoint(cA, cB, disjointGroups = []) {
  // 1. Different pseudo-elements
  if (cA.pseudoElem !== cB.pseudoElem) return 'pseudo-element';

  // 2. Different explicit tag names
  if (cA.tag && cB.tag && cA.tag !== cB.tag) return 'tag';

  // 3. Different explicit #id (an element has at most one id)
  if (cA.ids.size > 0 && cB.ids.size > 0) {
    for (const idA of cA.ids) {
      for (const idB of cB.ids) {
        if (idA !== idB) return 'id';
      }
    }
  }

  // 4. Mutually exclusive exact attribute values `[attr="v1"]` vs `[attr="v2"]`
  for (const [attr, valsA] of cA.attrsExact) {
    const valsB = cB.attrsExact.get(attr);
    if (valsB) {
      let overlap = false;
      for (const v of valsA) if (valsB.has(v)) { overlap = true; break; }
      if (!overlap) return `attr:${attr}`;
    }
  }

  // 5. Positive vs `:not(...)` on attribute, class, id, tag, or state pseudo-class
  for (const [attr, valsA] of cA.attrsExact) {
    if (cB.negatedAttrsPresent.has(attr)) return `not-attr:${attr}`;
    const negB = cB.negatedAttrsExact.get(attr);
    if (negB) for (const v of valsA) if (negB.has(v)) return `not-attr-val:${attr}`;
  }
  for (const [attr, valsB] of cB.attrsExact) {
    if (cA.negatedAttrsPresent.has(attr)) return `not-attr:${attr}`;
    const negA = cA.negatedAttrsExact.get(attr);
    if (negA) for (const v of valsB) if (negA.has(v)) return `not-attr-val:${attr}`;
  }
  for (const attr of cA.attrsPresent) if (cB.negatedAttrsPresent.has(attr)) return `not-attr:${attr}`;
  for (const attr of cB.attrsPresent) if (cA.negatedAttrsPresent.has(attr)) return `not-attr:${attr}`;

  for (const cls of cA.classes) if (cB.negatedTokens.has(cls.toLowerCase())) return `not-class:${cls}`;
  for (const cls of cB.classes) if (cA.negatedTokens.has(cls.toLowerCase())) return `not-class:${cls}`;
  for (const p of cA.pseudos) if (cB.negatedTokens.has(p)) return `not-pseudo:${p}`;
  for (const p of cB.pseudos) if (cA.negatedTokens.has(p)) return `not-pseudo:${p}`;
  for (const id of cA.ids) if (cB.negatedTokens.has(`#${id.toLowerCase()}`)) return `not-id:#${id}`;
  for (const id of cB.ids) if (cA.negatedTokens.has(`#${id.toLowerCase()}`)) return `not-id:#${id}`;
  if (cA.tag && cB.negatedTokens.has(cA.tag)) return `not-tag:${cA.tag}`;
  if (cB.tag && cA.negatedTokens.has(cB.tag)) return `not-tag:${cB.tag}`;

  // 6. Standard mutually exclusive pseudo pairs (:enabled/:disabled, :valid/:invalid, etc.)
  for (const [p1, p2] of MUTUALLY_EXCLUSIVE_PSEUDO_PAIRS) {
    if ((cA.pseudos.has(p1) && cB.pseudos.has(p2)) || (cA.pseudos.has(p2) && cB.pseudos.has(p1))) {
      return `pseudo-pair:${p1}/${p2}`;
    }
  }

  // 7. User-declared closed-world `disjointClasses` partitions
  for (const group of disjointGroups) {
    let hitA = -1, hitB = -1;
    for (let i = 0; i < group.length; i++) {
      const tok = group[i];
      if (hitA < 0 && compoundMatchesToken(cA, tok)) hitA = i;
      if (hitB < 0 && compoundMatchesToken(cB, tok)) hitB = i;
    }
    if (hitA >= 0 && hitB >= 0 && hitA !== hitB) {
      return `disjoint-group:${group[hitA]}/${group[hitB]}`;
    }
  }

  return null;
}

function compoundMatchesToken(comp, tok) {
  const t = tok.trim();
  if (!t) return false;
  if (t.startsWith('.')) return comp.classes.has(t);
  if (t.startsWith('#') && !t.includes(':') && !t.includes('[')) return comp.ids.has(t.slice(1));
  if (t.startsWith(':') && !t.includes('(')) return comp.pseudos.has(t.toLowerCase());
  // Composite token like `#r0:checked` or `[data-s="0"]`
  const sub = parseCompoundPredicates(t);
  if (sub.tag && comp.tag !== sub.tag) return false;
  for (const id of sub.ids) if (!comp.ids.has(id)) return false;
  for (const cls of sub.classes) if (!comp.classes.has(cls)) return false;
  for (const p of sub.pseudos) if (!comp.pseudos.has(p)) return false;
  for (const [k, vals] of sub.attrsExact) {
    const cv = comp.attrsExact.get(k);
    if (!cv) return false;
    for (const v of vals) if (!cv.has(v)) return false;
  }
  return true;
}

function isSingletonCompound(comp) {
  return comp.tag === 'html' || comp.tag === 'body' || comp.pseudos.has(':root') || comp.ids.size > 0;
}

function sameSingletonIdentity(cA, cB) {
  if ((cA.pseudos.has(':root') || cA.tag === 'html') && (cB.pseudos.has(':root') || cB.tag === 'html')) return true;
  if (cA.tag === 'body' && cB.tag === 'body') return true;
  for (const id of cA.ids) if (cB.ids.has(id)) return true;
  return false;
}

function selectorMatchesDisjointGroup(sel, parts, group) {
  // Check whether any compound or :has(...) inside `sel` activates an exclusive state token in `group`
  for (let i = 0; i < group.length; i++) {
    const tok = group[i].trim();
    if (!tok) continue;
    for (const p of parts) {
      if (p.kind !== 'comp') continue;
      if (compoundMatchesToken(p.pred, tok)) return i;
      for (const inner of p.pred.hases) {
        const innerParts = parseSelectorChain(inner);
        if (innerParts.length === 1 && innerParts[0].kind === 'comp') {
          if (compoundMatchesToken(parseCompoundPredicates(innerParts[0].text), tok)) return i;
        }
      }
    }
  }
  return -1;
}

/**
 * Sound closed-world selector disjointness test (Hague, Lin & Hong TOPLAS 2019 §7.1 `noord`).
 * Returns a non-null reason string iff `selA` and `selB` cannot match the same element simultaneously.
 */
export function extractDisjointEvidence(selA, selB, { disjointClasses = [], dom = null, matchCache = null } = {}) {
  if (selA === selB) return null;

  // Optional static DOM disjointness
  if (dom) {
    let mA = matchCache?.get(selA);
    if (!mA) { mA = matchedNodesOnDom(selA, dom); matchCache?.set(selA, mA); }
    let mB = matchCache?.get(selB);
    if (!mB) { mB = matchedNodesOnDom(selB, dom); matchCache?.set(selB, mB); }
    let intersects = false;
    for (const id of mA) if (mB.has(id)) { intersects = true; break; }
    if (!intersects) return 'static-dom';
  }

  const partsA = parseSelectorChain(selA).map((p) => (p.kind === 'comp' ? { ...p, pred: parseCompoundPredicates(p.text) } : p));
  const partsB = parseSelectorChain(selB).map((p) => (p.kind === 'comp' ? { ...p, pred: parseCompoundPredicates(p.text) } : p));
  if (!partsA.length || !partsB.length) return null;

  // 1. Check subject (rightmost) compound disjointness
  const subjA = partsA[partsA.length - 1].pred;
  const subjB = partsB[partsB.length - 1].pred;
  const subjReason = compoundsDisjoint(subjA, subjB, disjointClasses);
  if (subjReason) return `subject:${subjReason}`;

  // 2. Check singleton ancestor/sibling prefix disjointness (e.g. `:root[data-s="0"] .x` vs `:root[data-s="1"] .x`,
  //    or `#chk:checked ~ .out` vs `#chk:not(:checked) ~ .out`, or `:root:has(#chk:checked) .x` vs `:root:has(#chk:not(:checked)) .x`)
  if (partsA.length >= 3 && partsB.length >= 3) {
    const headA = partsA[0].pred;
    const headB = partsB[0].pred;
    if (isSingletonCompound(headA) && isSingletonCompound(headB) && sameSingletonIdentity(headA, headB)) {
      const headReason = compoundsDisjoint(headA, headB, disjointClasses);
      if (headReason) return `singleton-prefix:${headReason}`;
      // Also check :has(singleton-pred) inside the same singleton head
      for (const hA of headA.hases) {
        const hpA = parseSelectorChain(hA);
        if (hpA.length !== 1 || hpA[0].kind !== 'comp') continue;
        const cpA = parseCompoundPredicates(hpA[0].text);
        if (!isSingletonCompound(cpA)) continue;
        for (const hB of headB.hases) {
          const hpB = parseSelectorChain(hB);
          if (hpB.length !== 1 || hpB[0].kind !== 'comp') continue;
          const cpB = parseCompoundPredicates(hpB[0].text);
          if (!sameSingletonIdentity(cpA, cpB)) continue;
          const hr = compoundsDisjoint(cpA, cpB, disjointClasses);
          if (hr) return `singleton-has:${hr}`;
        }
      }
    }
  }

  // 3. Global mutually exclusive state partitions in `disjointClasses` (e.g. radio group `['#r0:checked', '#r1:checked']`)
  //    where each token contains a unique #id or global state anchor
  for (const group of disjointClasses) {
    const isGlobalStateGroup = group.every((tok) => /^#/.test(tok.trim()) || /^:root\b/i.test(tok.trim()));
    if (!isGlobalStateGroup) continue;
    const iA = selectorMatchesDisjointGroup(selA, partsA, group);
    const iB = selectorMatchesDisjointGroup(selB, partsB, group);
    if (iA >= 0 && iB >= 0 && iA !== iB) {
      return `global-disjoint:${group[iA]}/${group[iB]}`;
    }
  }

  return null;
}

export function areSelectorsDisjoint(selA, selB, opts = {}) {
  return extractDisjointEvidence(selA, selB, opts) !== null;
}

// =============================================================================
// 3. Cascade Partial Order, Biclique Factoring & Z3 QF_LIA MaxSAT Solver
// =============================================================================
function rulesCascadeConflictOpen(rA, rB) {
  for (const sA of rA.selectors) {
    for (const dA of rA.decls) {
      const spA = declSpecificity(sA, dA);
      for (const sB of rB.selectors) {
        for (const dB of rB.decls) {
          if (!declsPropsConflict(dA.prop, dB.prop)) continue;
          if (dA.prop === dB.prop && dA.val === dB.val && dA.important === dB.important) continue;
          if (spA === declSpecificity(sB, dB)) return true;
        }
      }
    }
  }
  return false;
}

function rulesCascadeConflict(rA, rB, noordCtx) {
  for (const sA of rA.selectors) {
    for (const sB of rB.selectors) {
      if (noordCtx && extractDisjointEvidence(sA, sB, noordCtx) !== null) continue;
      for (const dA of rA.decls) {
        const spA = declSpecificity(sA, dA);
        for (const dB of rB.decls) {
          if (!declsPropsConflict(dA.prop, dB.prop)) continue;
          if (dA.prop === dB.prop && dA.val === dB.val && dA.important === dB.important) continue;
          if (spA === declSpecificity(sB, dB)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Prop. 7.1 cost-guided biclique factoring:
 * Identifies shared declaration subsets `D` across rules whose intra-biclique `>_p` graph is acyclic,
 * verifies safe non-interleaving split order (`D` before `R`, or `R` before `D`) per rule,
 * and splits profitable bicliques so Z3 QF_LIA can merge them while preserving all hard cascade edges!
 */
function factorRulesForBicliques(runRules, { maxSmtRules }) {
  // Canonicalize each rule's declarations with Prop. 7.1 `>_p` ordering
  let cur = runRules.map((r) => {
    const ord = topoOrderDecls(r.decls);
    return {
      kind: 'rule',
      selectors: [...r.selectors],
      decls: ord.decls,
    };
  });

  // Iteratively extract the highest-byte-saving shared declaration subset `D` while staying within `maxSmtRules`
  const maxIters = 16;
  for (let iter = 0; iter < maxIters; iter++) {
    if (cur.length >= maxSmtRules) break;

    // Map each declaration key -> set of rule indices containing it
    const keyToRules = new Map();
    const keyToDecl = new Map();
    for (let i = 0; i < cur.length; i++) {
      for (const d of cur[i].decls) {
        const k = d.key ?? declKey(d);
        if (!keyToRules.has(k)) keyToRules.set(k, new Set());
        keyToRules.get(k).add(i);
        keyToDecl.set(k, d);
      }
    }

    // Group declaration keys by their exact co-occurring rule-set signature
    const ruleSetToKeys = new Map();
    for (const [k, rset] of keyToRules) {
      if (rset.size < 2) continue;
      const sig = [...rset].sort((a, b) => a - b).join(',');
      if (!ruleSetToKeys.has(sig)) ruleSetToKeys.set(sig, { ruleIdxs: [...rset].sort((a, b) => a - b), keys: [] });
      ruleSetToKeys.get(sig).keys.push(k);
    }

    let best = null;
    for (const { ruleIdxs, keys } of ruleSetToKeys.values()) {
      const keySet = new Set(keys);
      // Skip if every participating rule ALREADY consists solely of `keys` (Z3 merges them without splitting!)
      const hasPartial = ruleIdxs.some((idx) => cur[idx].decls.length > keys.length);
      if (!hasPartial) continue;

      // Collect combined intra-biclique `>_p` edges across all participating rules restricted to `keys`
      const bicliqueEdges = [];
      const splitPlan = []; // { idx, placement: 'whole' | 'before' | 'after', sharedDecls, restDecls }
      let allSafe = true;

      for (const idx of ruleIdxs) {
        const decls = cur[idx].decls;
        if (decls.length === keys.length) {
          splitPlan.push({ idx, placement: 'whole', sharedDecls: decls, restDecls: [] });
        } else {
          const sharedDecls = [];
          const restDecls = [];
          let conflictRestBeforeShared = false;
          let conflictSharedBeforeRest = false;

          for (let a = 0; a < decls.length; a++) {
            const kA = decls[a].key ?? declKey(decls[a]);
            const inSharedA = keySet.has(kA);
            if (inSharedA) sharedDecls.push(decls[a]);
            else restDecls.push(decls[a]);
            for (let b = a + 1; b < decls.length; b++) {
              const kB = decls[b].key ?? declKey(decls[b]);
              const inSharedB = keySet.has(kB);
              if (decls[a].important !== decls[b].important) continue;
              if (!declsPropsConflict(decls[a].prop, decls[b].prop)) continue;
              if (inSharedA && inSharedB) {
                bicliqueEdges.push([kA, kB]);
              } else if (inSharedA && !inSharedB) {
                conflictSharedBeforeRest = true;
              } else if (!inSharedA && inSharedB) {
                conflictRestBeforeShared = true;
              }
            }
          }

          if (conflictSharedBeforeRest && conflictRestBeforeShared) {
            // Interleaved `D <_p R <_p D`: cannot safely split `D` out of this rule
            allSafe = false;
            break;
          }
          const placement = conflictRestBeforeShared ? 'after' : 'before';
          splitPlan.push({ idx, placement, sharedDecls, restDecls });
        }
      }
      if (!allSafe) continue;

      // Verify Prop. 7.1 `>_p` acyclicity of the combined biclique declaration block!
      const protoDecls = keys.map((k) => keyToDecl.get(k));
      const topo = topoOrderDecls(protoDecls, bicliqueEdges);
      if (!topo.ok) continue;

      // Compute exact byte gain of factoring & merging this biclique
      const declBytes = topo.decls.reduce((s, d) => s + (d.key ?? declKey(d)).length + 1, 0);
      let extraRules = 0;
      let extraSelBytes = 0;
      for (const sp of splitPlan) {
        if (sp.placement !== 'whole') {
          extraRules++;
          extraSelBytes += cur[sp.idx].selectors.join(',').length + 3; // `,` + `{}` + `\n`
        }
      }
      if (cur.length + extraRules > maxSmtRules) continue;
      const gain = (splitPlan.length - 1) * declBytes - extraSelBytes;
      if (gain > 0 && (!best || gain > best.gain)) {
        best = { gain, splitPlan, orderedSharedDecls: topo.decls };
      }
    }

    if (!best) break;

    const planByIdx = new Map(best.splitPlan.map((sp) => [sp.idx, sp]));
    const next = [];
    for (let i = 0; i < cur.length; i++) {
      const sp = planByIdx.get(i);
      if (!sp || sp.placement === 'whole') {
        next.push(sp ? { ...cur[i], decls: best.orderedSharedDecls } : cur[i]);
      } else if (sp.placement === 'before') {
        next.push({ kind: 'rule', selectors: [...cur[i].selectors], decls: best.orderedSharedDecls });
        next.push({ kind: 'rule', selectors: [...cur[i].selectors], decls: topoOrderDecls(sp.restDecls).decls });
      } else {
        next.push({ kind: 'rule', selectors: [...cur[i].selectors], decls: topoOrderDecls(sp.restDecls).decls });
        next.push({ kind: 'rule', selectors: [...cur[i].selectors], decls: best.orderedSharedDecls });
      }
    }
    cur = next;
  }

  return cur;
}

function solveRunZ3(runRules, { z3Bin, timeoutMs, maxSmtRules, fallbackGreedy, noordCtx, factorBicliques }) {
  const origN = runRules.length;
  if (origN < 2) {
    return {
      rules: runRules,
      status: 'trivial',
      merges: 0,
      cascadeEdges: 0,
      openCascadeEdges: 0,
      droppedEdges: 0,
      mergeCandidates: 0,
      bicliqueSplits: 0,
      smt2: '',
    };
  }

  // Canonicalize & optionally factor shared bicliques using Prop. 7.1 `>_p` ordering
  const workingRules = factorBicliques
    ? factorRulesForBicliques(runRules, { maxSmtRules })
    : runRules.map((it) => ({ ...it, decls: topoOrderDecls(it.decls).decls }));
  const bicliqueSplits = Math.max(0, workingRules.length - origN);
  const N = workingRules.length;

  const rules = workingRules.map((it, rIdx) => {
    const ord = topoOrderDecls(it.decls);
    return {
      rIdx,
      selectors: [...it.selectors],
      decls: ord.decls,
      sig: ord.decls.map((d) => d.key ?? declKey(d)).join(';'),
    };
  });

  // Group identical-signature rules (exact Prop. 7.1 `>_p`-compatible declaration lists) as MaxSAT merge candidates
  const bySig = new Map();
  for (const r of rules) {
    if (!bySig.has(r.sig)) bySig.set(r.sig, []);
    bySig.get(r.sig).push(r.rIdx);
  }
  const mergePairs = [];
  for (const [sig, group] of bySig) {
    if (group.length < 2) continue;
    const weight = Math.max(1, sig.length + 2);
    for (let a = 0; a < group.length; a++) {
      for (let b = a + 1; b < group.length; b++) {
        mergePairs.push([group[a], group[b], weight]);
      }
    }
  }
  if (mergePairs.length === 0) {
    return {
      rules: runRules,
      status: 'no-candidates',
      merges: 0,
      cascadeEdges: 0,
      openCascadeEdges: 0,
      droppedEdges: 0,
      mergeCandidates: 0,
      bicliqueSplits: 0,
      smt2: '',
    };
  }

  // For very large rule runs (> maxSmtRules), delegate to exact cascade-safe interval biclique solver in satcss.mjs
  if (N > maxSmtRules && fallbackGreedy) {
    const raw = emitStylesheet(runRules);
    const res = satCssOptimize(raw);
    const parsed = parseStylesheet(res.css);
    return {
      rules: parsed,
      status: 'fallback-biclique',
      merges: Math.max(0, origN - parsed.length),
      cascadeEdges: 0,
      openCascadeEdges: 0,
      droppedEdges: 0,
      mergeCandidates: mergePairs.length,
      bicliqueSplits,
      smt2: '',
    };
  }

  // Build strict cascade partial order edges `i < j` (measuring open-world vs closed-world `noord` dropped edges!)
  const cascadeEdges = [];
  let openCascadeEdges = 0;
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      const openConflict = rulesCascadeConflictOpen(rules[i], rules[j]);
      if (openConflict) openCascadeEdges++;
      if (!openConflict) continue;
      if (!noordCtx || rulesCascadeConflict(rules[i], rules[j], noordCtx)) {
        cascadeEdges.push([i, j]);
      }
    }
  }
  const droppedEdges = openCascadeEdges - cascadeEdges.length;

  // Build SMT-LIB2 `(optimize)` program over QF_LIA
  const lines = [];
  for (let i = 0; i < N; i++) {
    lines.push(`(declare-const p_${i} Int)`);
    lines.push(`(assert (>= p_${i} 0))`);
    lines.push(`(assert (< p_${i} ${N}))`);
  }
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      if (rules[i].sig !== rules[j].sig) {
        lines.push(`(assert (not (= p_${i} p_${j})))`);
      }
    }
  }
  for (const [i, j] of cascadeEdges) {
    lines.push(`(assert (< p_${i} p_${j}))`);
  }
  for (const [i, j, w] of mergePairs) {
    lines.push(`(assert-soft (= p_${i} p_${j}) :weight ${w})`);
  }
  lines.push('(check-sat)');
  lines.push(`(get-value (${Array.from({ length: N }, (_, i) => `p_${i}`).join(' ')}))`);
  const smt2 = lines.join('\n');

  const run = spawnSync(z3Bin, ['-in', `-T:${Math.ceil(timeoutMs / 1000)}`], {
    input: smt2,
    encoding: 'utf8',
    timeout: timeoutMs + 1000,
  });
  if (run.error) {
    if (fallbackGreedy) {
      const raw = emitStylesheet(runRules);
      const res = satCssOptimize(raw);
      const parsed = parseStylesheet(res.css);
      return {
        rules: parsed,
        status: 'fallback-no-z3',
        merges: Math.max(0, origN - parsed.length),
        cascadeEdges: cascadeEdges.length,
        openCascadeEdges,
        droppedEdges,
        mergeCandidates: mergePairs.length,
        bicliqueSplits,
        smt2,
      };
    }
    throw new Error(`satcss-smt: Z3 failed: ${run.error.message}`);
  }
  const stdout = (run.stdout ?? '').trim();
  const status = stdout.split(/\s+/)[0] || 'unknown';
  if (status !== 'sat') {
    return {
      rules: runRules,
      status,
      merges: 0,
      cascadeEdges: cascadeEdges.length,
      openCascadeEdges,
      droppedEdges,
      mergeCandidates: mergePairs.length,
      bicliqueSplits,
      smt2,
    };
  }

  // Parse Z3 `(get-value ...)` positions
  const pos = new Array(N).fill(0);
  const valRe = /\(p_(\d+)\s+(\d+)\)/g;
  let vm;
  while ((vm = valRe.exec(stdout)) !== null) pos[Number(vm[1])] = Number(vm[2]);

  // Verify every single cascade edge `pos[i] < pos[j]` holds in the returned model!
  for (const [i, j] of cascadeEdges) {
    if (!(pos[i] < pos[j])) {
      throw new Error(`satcss-smt: Z3 model violated cascade edge ${i} < ${j} (${pos[i]} vs ${pos[j]})`);
    }
  }

  // Group rules by their Z3-assigned slot `p_i`, merge selectors sharing a slot, emit sorted by slot
  // with Prop. 7.1 `>_p` topological declaration order!
  const byPos = new Map();
  for (let i = 0; i < N; i++) {
    const p = pos[i];
    if (!byPos.has(p)) {
      byPos.set(p, { kind: 'rule', selectors: [], decls: topoOrderDecls(rules[i].decls).decls });
    }
    const entry = byPos.get(p);
    for (const s of rules[i].selectors) {
      if (!entry.selectors.includes(s)) entry.selectors.push(s);
    }
  }
  const mergedRules = Array.from(byPos.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, r]) => r);

  // Guard: if biclique splitting + Z3 failed to shrink raw bytes vs unfactored rules, retain the smaller form
  const rawBefore = emitStylesheet(runRules).length;
  const rawAfter = emitStylesheet(mergedRules).length;
  if (bicliqueSplits > 0 && rawAfter >= rawBefore) {
    const unfactored = solveRunZ3(runRules, {
      z3Bin,
      timeoutMs,
      maxSmtRules,
      fallbackGreedy,
      noordCtx,
      factorBicliques: false,
    });
    return unfactored;
  }

  return {
    rules: mergedRules,
    status,
    merges: Math.max(0, N - mergedRules.length),
    cascadeEdges: cascadeEdges.length,
    openCascadeEdges,
    droppedEdges,
    mergeCandidates: mergePairs.length,
    bicliqueSplits,
    smt2,
  };
}

function isNonInterferingAtRule(item) {
  if (item.kind !== 'at') return false;
  return /^@(?:property|keyframes|-webkit-keyframes|font-face|charset|import|namespace|counter-style|font-palette-values)\b/i.test(item.raw.trim())
    || /^@layer\s+[^;{]+;\s*$/i.test(item.raw.trim());
}

// =============================================================================
// 4. Z3 QF_LIA MaxSAT Cascade-Safe Minifier (Hague-Lin-Hong TOPLAS 2019 §7.1)
// =============================================================================
export function satCssOptimizeZ3(css, {
  z3Bin = 'z3',
  timeoutMs = 5000,
  maxSmtRules = 80,
  fallbackGreedy = true,
  recursive = true,
  noord = false,
  disjointClasses = [],
  html = null,
  factorBicliques = undefined,
} = {}) {
  const items = parseStylesheet(css);
  const useNoord = Boolean(noord || (Array.isArray(disjointClasses) && disjointClasses.length > 0) || html);
  const dom = html ? parseStaticDom(html) : null;
  const noordCtx = useNoord ? { disjointClasses: disjointClasses ?? [], dom, matchCache: new Map() } : null;
  const useFactor = factorBicliques !== undefined ? Boolean(factorBicliques) : useNoord;

  let rulesBefore = 0;
  let rulesAfter = 0;
  let totalMerges = 0;
  let totalCascadeEdges = 0;
  let totalOpenCascadeEdges = 0;
  let totalDroppedEdges = 0;
  let totalMergeCandidates = 0;
  let totalBicliqueSplits = 0;
  let lastStatus = 'trivial';
  let lastSmt2 = '';

  const optimizeItemList = (list) => {
    const out = [];
    const nonInterfering = [];
    let currentRun = [];

    const flushRun = () => {
      if (nonInterfering.length) {
        out.push(...nonInterfering);
        nonInterfering.length = 0;
      }
      if (!currentRun.length) return;
      rulesBefore += currentRun.length;
      const res = solveRunZ3(currentRun, {
        z3Bin,
        timeoutMs,
        maxSmtRules,
        fallbackGreedy,
        noordCtx,
        factorBicliques: useFactor,
      });
      rulesAfter += res.rules.length;
      totalMerges += res.merges;
      totalCascadeEdges += res.cascadeEdges;
      totalOpenCascadeEdges += res.openCascadeEdges;
      totalDroppedEdges += res.droppedEdges;
      totalMergeCandidates += res.mergeCandidates;
      totalBicliqueSplits += res.bicliqueSplits;
      if (res.status === 'sat' || lastStatus === 'trivial' || lastStatus === 'no-candidates') lastStatus = res.status;
      if (res.smt2) lastSmt2 = res.smt2;
      out.push(...res.rules);
      currentRun = [];
    };

    for (const it of list) {
      if (it.kind === 'rule') {
        currentRun.push(it);
      } else if (isNonInterferingAtRule(it)) {
        nonInterfering.push(it);
      } else if (it.kind === 'group') {
        flushRun();
        if (recursive && it.items) {
          out.push({ ...it, items: optimizeItemList(it.items) });
        } else {
          out.push(it);
        }
      } else {
        flushRun();
        out.push(it);
      }
    }
    flushRun();
    return out;
  };

  const outItems = optimizeItemList(items);
  if (rulesBefore < 2 && totalMerges === 0) {
    return {
      css,
      status: 'trivial',
      rulesBefore,
      rulesAfter: rulesBefore,
      merges: 0,
      cascadeEdges: 0,
      openCascadeEdges: 0,
      droppedEdges: 0,
      mergeCandidates: 0,
      bicliqueSplits: 0,
      noord: useNoord,
      inBytes: css.length,
      outBytes: css.length,
      savedBytes: 0,
    };
  }

  const outCss = totalMerges > 0 ? emitStylesheet(outItems) : css;
  return {
    css: outCss,
    status: lastStatus,
    rulesBefore,
    rulesAfter,
    merges: totalMerges,
    cascadeEdges: totalCascadeEdges,
    openCascadeEdges: totalOpenCascadeEdges,
    droppedEdges: totalDroppedEdges,
    mergeCandidates: totalMergeCandidates,
    bicliqueSplits: totalBicliqueSplits,
    noord: useNoord,
    inBytes: css.length,
    outBytes: outCss.length,
    savedBytes: css.length - outCss.length,
    smt2: lastSmt2,
  };
}
