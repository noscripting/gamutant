// css-linker.mjs: a whole-sheet linker for gamutant.css. It reads the sheet as built and writes one that computes the
// same values on every element, with fewer registrations and less repeated text. Two passes:
//
//   1. Register coloring (Cooper & Torczon, Engineering a Compiler, ch. 13). Every private `inherits: false` @property
//      is a node; two nodes interfere when one element can hold both. The nodes of one descriptor (syntax and initial
//      value) are colored, and each color is one register of a shared pool. A register keeps the shortest name among
//      the names it replaces (pool: 'fresh' names them --gamut--g0, g1, ... instead, 6.7 KB more on gamutant.css).
//   2. Identical code folding (Tallam et al., Safe ICF). A custom-property declaration that several rules write the
//      same way is written once under their merged selector list, and a stage (a function-call subexpression) that
//      repeats is written once in an unregistered property and read by var().
//
// What "one element can hold both" means here (the liveness model), since CSS has no control flow:
//   - A register that does not inherit lives on one element. A declaration that names it, as its property or in its
//     value, puts it on the element the rule's subject matches, under the rule's conditions (its at-rule chain).
//   - Two subjects are the same element unless: their pseudo-elements differ; a class one requires the other excludes
//     with :not(); their :nth-child() / :nth-last-child() numbers differ; or they require two classes that write the

//     register that does not inherit survives).
//   - Two condition chains never hold together when one has a term the other negates (@supports X, @supports not X) or
//     both ask one unnamed style() query for different values.
//   - A register is left alone (pinned) when something reads it off the element that writes it or by a route this
//     model does not follow: an @container style() query (it reads an ancestor, which can be any element), a bare
//     dashed identifier in a value (a timeline, a transition), a registration under a condition or repeated, a
//     keyframes rule no animation in the sheet names, a free read in a function a page can call.
//   - @function bodies are renamed with the rest. The names one function and the functions it calls can see must
//     stay distinct (a callee reads its caller's locals), and a free read lives on every element that calls it.
//
// Folding is by text: an unregistered custom property is substituted as tokens, so `--h: E` beside `f(var(--h))`
// computes what `f(E)` computes, channel keywords and currentColor included. The definition always sits under the
// same selectors and conditions as its readers.
//
// On gamutant.css of 2026-11-29 (this file run on it; test/css-linker-check.mjs holds the values in the three engines):
//   - 785 @property to 763. build.mjs's bank() had pooled the parts that write one output already; of the 654 names


//     still be 346, each descriptor's largest demand on one element (.gamut-ciede2000-fit alone holds 171 colors),
//     and the sheet 477: 65 registers are read from an ancestor by @container style() and keep their names.
//   - 1,513,095 B to 1,199,208 raw, 158,122 to 157,785 gz9, 117,690 to 120,944 br11: 313 stages read 4,069 times, 14
//     declarations folded. The floors trade raw for brotli: --min-stage 100 --min-gain 60 gives 1,236,006 raw, 118,583 br11.
//   - Coloring look-alike stages of different parts alike was tried and changed no byte: the copies of a stage sit on
//     one element with different inputs, which CSS cannot share without a function.
//
// Usage: node modules/css-linker.mjs [sheet] [--out file] [--min-stage N] [--min-gain N] [--pool reuse|fresh] [--no-fold]
//        [--no-color] [--no-conditions] [--standard]
// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { gzipSync, brotliCompressSync, constants as zlibConstants } from 'node:zlib';

const measureCompression = (text) => {
  const buf = Buffer.from(text, 'utf8');
  return {
    raw: buf.length,
    gz9: gzipSync(buf, { level: 9 }).length,
    br11: brotliCompressSync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  };
};

const req = createRequire(import.meta.url);
const postcss = req('postcss'), selectorParser = req('postcss-selector-parser');

const IDENT = /[\w-]/;
const SKIP_AT = new Set(['function', 'keyframes', 'font-face', 'property', 'font-palette-values', 'counter-style', 'page', 'position-try']);
const b36 = (i) => i.toString(36);

// Every dashed identifier in a text that is not a function's name (followed by `(`) and not inside a string or url():
// fn(name, index, text) may return its replacement.
export function eachName(text, fn) {
  let out = '', last = 0, i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"' || c === "'") { i++; while (i < n && text[i] !== c) { if (text[i] === '\\') i++; i++; } i++; continue; }
    if (c === 'u' && text.startsWith('url(', i) && (i === 0 || !IDENT.test(text[i - 1]))) { const e = text.indexOf(')', i); i = e < 0 ? n : e + 1; continue; }
    if (c === '-' && text[i + 1] === '-' && (i === 0 || !IDENT.test(text[i - 1]))) {
      let j = i + 2;
      while (j < n && IDENT.test(text[j])) j++;
      if (j > i + 2 && text[j] !== '(') {
        const name = text.slice(i, j), to = fn(name, i, text);
        if (to !== undefined && to !== name) { out += text.slice(last, i) + to; last = j; }
      }
      i = j; continue;
    }
    i++;
  }
  return last ? out + text.slice(last) : text;
}
const namesIn = (text) => { const s = []; eachName(text, (n) => { s.push(n); }); return s; };
const callsIn = (text) => [...text.matchAll(/(?<![\w-])(--[\w-]+)\(/g)].map((m) => m[1]);

// Split at a top-level separator word (` and `, ` or `) or character (`,`).
function splitTop(s, sep) {
  const out = []; let d = 0, st = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') d++; else if (c === ')') d--;
    else if (!d && s.startsWith(sep, i)) { out.push(s.slice(st, i)); st = i + sep.length; i = st - 1; }
  }
  out.push(s.slice(st));
  return out;
}
const squash = (s) => s.replace(/\s+/g, ' ').replace(/\s*([:(),])\s*/g, '$1').trim();
const unwrap = (s) => { s = s.trim(); while (s.startsWith('(') && closeAt(s, 0) === s.length - 1 && /^\(\s*not\s/.test(s)) s = s.slice(1, -1).trim(); return s; };
function closeAt(s, open) { let d = 0; for (let i = open; i < s.length; i++) { if (s[i] === '(') d++; else if (s[i] === ')' && !--d) return i; } return -1; }

// The conditions a chain of at-rules puts on a rule: terms it needs true, terms it needs false, and the values it asks
// an unnamed style() query for. A chain with an `or` in an at-rule gives no terms for that at-rule (nothing is proved).
function chainTerms(chain) {
  const pos = new Set(), neg = new Set(), vals = new Map();
  for (const { name, params } of chain) {
    if (name !== 'supports' && name !== 'container' && name !== 'media') continue;
    if (name === 'container' && !/^\s*(?:style\(|not\s|\()/.test(params)) continue;   // a named container: another element
    if (splitTop(params, ' or ').length > 1) continue;
    for (let t of splitTop(params, ' and ')) {
      t = unwrap(t);
      const no = /^not\s/.test(t);
      if (no) t = unwrap(t.replace(/^not\s+/, ''));
      const key = `${name}:${squash(t)}`;
      (no ? neg : pos).add(key);
      const m = !no && name === 'container' && t.match(/^style\(\s*(--[\w-]+)\s*:\s*([a-z][\w-]*|-?\d*\.?\d+)\s*\)$/i);
      if (m) vals.set(m[1], m[2]);
    }
  }
  return { pos, neg, vals };
}
function chainsExclude(a, b) {
  for (const t of a.pos) if (b.neg.has(t)) return true;
  for (const t of b.pos) if (a.neg.has(t)) return true;
  for (const [p, v] of a.vals) if (b.vals.has(p) && b.vals.get(p) !== v) return true;
  return false;
}

// The subject of a complex selector: what the element itself must be.
function subjectOf(sel) {
  let start = 0;
  sel.nodes.forEach((n, i) => { if (n.type === 'combinator') start = i + 1; });
  const site = { pe: '', req: new Set(), not: new Set(), nth: null, nthLast: null };
  const classesOnly = (s) => s.nodes.length > 0 && s.nodes.every((x) => x.type === 'class');
  for (const n of sel.nodes.slice(start)) {
    if (n.type === 'class') site.req.add(n.value);
    else if (n.type === 'pseudo') {
      const v = n.value.toLowerCase();
      if (v.startsWith('::') || v === ':before' || v === ':after' || v === ':first-line' || v === ':first-letter') site.pe = v.replace(/^:+/, '');
      else if ((v === ':where' || v === ':is') && n.nodes.length === 1 && classesOnly(n.nodes[0])) n.nodes[0].nodes.forEach((x) => site.req.add(x.value));
      else if (v === ':not' && n.nodes.length === 1 && n.nodes[0].nodes.length === 1 && n.nodes[0].nodes[0].type === 'class') site.not.add(n.nodes[0].nodes[0].value);
      else if ((v === ':nth-child' || v === ':nth-last-child') && n.nodes.length === 1 && /^\d+$/.test(n.nodes[0].toString().trim())) site[v === ':nth-child' ? 'nth' : 'nthLast'] = +n.nodes[0].toString().trim();
    }
  }
  site.key = `${site.pe}|${[...site.req].sort().join('.')}|!${[...site.not].sort().join('.')}|${site.nth ?? ''}|${site.nthLast ?? ''}`;
  return site;
}

function collectRegistrations(root, { isPrivate, isColorable, kept, pin }) {
  const reg = new Map();
  root.walkAtRules('property', (a) => {
    const name = a.params.trim(), d = {};
    a.walkDecls((x) => { d[x.prop.toLowerCase()] = x.value.trim(); });
    const top = a.parent.type === 'root';
    const r = reg.get(name) ?? { name, nodes: [], syntax: d.syntax?.replace(/^['"]|['"]$/g, ''), inherits: d.inherits !== 'false', initial: d['initial-value'], top: true, same: true };
    if (r.nodes.length && (r.syntax !== d.syntax?.replace(/^['"]|['"]$/g, '') || r.inherits !== (d.inherits !== 'false') || r.initial !== d['initial-value'])) r.same = false;
    if (!top) r.top = false;
    r.nodes.push(a);
    reg.set(name, r);
  });
  const cand = new Set();
  for (const [n, r] of reg) {
    if (!isPrivate(n) || r.inherits || !r.syntax) continue;
    if (kept(n) || !isColorable(n)) { pin(n, 'a name kept as written'); continue; }
    if (!r.top || !r.same || r.nodes.length > 1) { pin(n, 'registered under a condition or more than once'); continue; }
    cand.add(n);
  }
  return { reg, cand };
}

function analyzeFunctionScopes(root) {
  const fns = new Map(), calledByFn = new Set();
  root.walkAtRules('function', (a) => {
    const m = a.params.match(/^(--[\w-]+)\s*\(/); if (!m) return;
    const open = a.params.indexOf('('), close = closeAt(a.params, open);
    const params = new Set(), free = new Set(), all = new Set(), calls = [];
    for (const p of splitTop(a.params.slice(open + 1, close), ',')) {
      const ns = namesIn(p);
      if (ns.length) params.add(ns[0]);
      for (const n of ns.slice(1)) free.add(n);
    }
    const decls = [], declared = new Map();
    a.walkDecls((d) => {
      decls.push(d);
      if (d.prop.startsWith('--')) { if (!declared.has(d.prop)) declared.set(d.prop, new Set()); declared.get(d.prop).add(d.parent); }
    });
    const bound = (name, d) => {
      if (params.has(name)) return true;
      const bs = declared.get(name);
      if (!bs) return false;
      for (let p = d.parent; p; p = p.parent) { if (bs.has(p)) return true; if (p === a) break; }
      return false;
    };
    for (const d of decls) {
      for (const n of namesIn(d.value)) { all.add(n); if (!bound(n, d)) free.add(n); }
      for (const n of namesIn(d.prop)) all.add(n);
      for (const c of callsIn(d.value)) calls.push({ callee: c, bound: (n) => bound(n, d) });
    }
    for (const n of [...params, ...free, ...namesIn(a.params.slice(close + 1))]) all.add(n);
    const prev = fns.get(m[1]);
    if (prev) { for (const n of all) prev.all.add(n); for (const n of free) prev.free.add(n); prev.calls.push(...calls); }
    else fns.set(m[1], { name: m[1], all, free, calls, called: false });
    for (const c of calls) calledByFn.add(c.callee);
  });
  for (let changed = true; changed;) {
    changed = false;
    for (const f of fns.values()) for (const c of f.calls) {
      const g = fns.get(c.callee); if (!g) continue;
      for (const n of g.free) if (!c.bound(n) && !f.free.has(n)) { f.free.add(n); changed = true; }
      for (const n of g.all) if (!f.all.has(n)) { f.all.add(n); changed = true; }
    }
  }
  return { fns, calledByFn };
}

function buildExclusivity(root, { sites, place, siteFor, isPrivate, standard, exclusiveGroups }) {
  const outputs = new Map(), readsOf = new Map(), together = new Set(), std = new Map();
  for (const s of sites.values()) { const r = [...s.req]; for (const a of r) for (const b of r) if (a !== b) together.add(`${a} ${b}`); }
  root.walkDecls((d) => {
    const where = place(d); if (!where) return;
    for (const s of siteFor(where.rule.selector)) {
      for (const c of s.req) for (const m of d.value.matchAll(/var\(\s*(--[\w-]+)/g)) { if (!readsOf.has(c)) readsOf.set(c, new Set()); readsOf.get(c).add(m[1]); }
      if (s.pe || s.req.size !== 1) continue;
      const c = [...s.req][0];
      if (!d.prop.startsWith('--')) {
        if (standard && /^[a-z-]+$/.test(d.prop)) {
          if (!std.has(c)) std.set(c, new Map());
          const p = std.get(c); if (!p.has(d.prop)) p.set(d.prop, new Set());
          p.get(d.prop).add(squash(d.value));
        }
        continue;
      }
      if (isPrivate(d.prop)) continue;
      if (!outputs.has(c)) outputs.set(c, new Set());
      outputs.get(c).add(d.prop);
    }
  });
  for (const [c, o] of outputs) for (const p of [...o]) if (readsOf.get(c)?.has(p)) o.delete(p);
  const exclusive = (a, b) => {
    if (a === b || together.has(`${a} ${b}`)) return false;
    if (exclusiveGroups) {
      const ga = exclusiveGroups.get(a), gb = exclusiveGroups.get(b);
      if (ga && gb && ga[0] === gb[0] && ga[1] !== gb[1]) return true;
    }
    const x = outputs.get(a), y = outputs.get(b);
    if (x && y) for (const p of x) if (y.has(p)) return true;
    const u = std.get(a), v = std.get(b);
    if (u && v) for (const [p, vals] of u) { const w = v.get(p); if (w && ![...vals].some((t) => w.has(t))) return true; }
    return false;
  };
  return { outputs, exclusive };
}

// Reads the sheet into the tables the passes work from. `preserve` names what must keep its name (a Set, or a test).
export function analyzeSheet(css, { preserve = null, isPrivate = (n) => n.startsWith('--gamut--'), isColorable = (n) => /^--gamut--[a-z0-9]{1,3}$/.test(n), conditions = true, standard = false, exclusiveGroups = null } = {}) {
  const root = typeof css === 'string' ? postcss.parse(css) : css;
  const kept = typeof preserve === 'function' ? preserve : (n) => Boolean(preserve?.has?.(n));
  const pinned = new Map();   // name -> why
  const pin = (n, why) => { if (!pinned.has(n)) pinned.set(n, why); };

  const { reg, cand } = collectRegistrations(root, { isPrivate, isColorable, kept, pin });
  const candNames = (text) => namesIn(text).filter((n) => cand.has(n));

  // sites
  const sites = new Map(), siteOfSel = new Map();
  const siteFor = (selText) => {
    if (siteOfSel.has(selText)) return siteOfSel.get(selText);
    const out = [];
    selectorParser((r) => { r.each((s) => { const x = subjectOf(s); if (!sites.has(x.key)) sites.set(x.key, x); out.push(sites.get(x.key)); }); }).processSync(selText);
    siteOfSel.set(selText, out);
    return out;
  };

  // where a node stands: its style rule, and every at-rule around it (outside the rule and nested in it)
  const chains = new Map();
  const place = (node) => {
    const at = []; let rule = null, below = false;
    for (let p = node.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'rule') { if (rule) return null; rule = p; }   // a rule nested in a rule: not written by the build
      else if (p.type === 'atrule') { if (SKIP_AT.has(p.name)) return null; at.unshift({ name: p.name, params: p.params }); if (!rule) below = true; }
    }
    if (!rule) return null;
    const key = at.map((a) => `@${a.name} ${squash(a.params)}`).join('{');
    if (!chains.has(key)) chains.set(key, { key, at, terms: conditions ? chainTerms(at) : { pos: new Set(), neg: new Set(), vals: new Map() } });
    return { rule, chain: chains.get(key), below };
  };

  // occurrences: (site, chain) pairs, interned
  const occs = new Map(), fp = new Map();
  const occ = (site, chain) => { const k = `${site.key}§${chain.key}`; if (!occs.has(k)) occs.set(k, { k, i: occs.size, site, chain }); return occs.get(k); };
  const touch = (name, where) => { if (!fp.has(name)) fp.set(name, new Set()); for (const s of siteFor(where.rule.selector)) fp.get(name).add(occ(s, where.chain)); };

  // keyframes and functions first: the declarations in rules point at them
  const keyframes = new Map();
  root.walkAtRules('keyframes', (a) => { const k = a.params.trim(); if (!keyframes.has(k)) keyframes.set(k, new Set()); a.walkDecls((d) => { for (const n of candNames(`${d.prop} ${d.value}`)) keyframes.get(k).add(n); }); });
  const { fns, calledByFn } = analyzeFunctionScopes(root);

  // the rules
  const declarers = new Map();   // custom property -> [{ decl, where }] in style rules
  const animUsers = new Map();
  root.walkDecls((d) => {
    const where = place(d);
    if (!where) return;
    const text = `${d.prop} ${d.value}`;
    if (d.prop.startsWith('--')) { if (!declarers.has(d.prop)) declarers.set(d.prop, []); declarers.get(d.prop).push({ decl: d, where }); }
    for (const n of candNames(text)) touch(n, where);
    if (cand.has(d.prop) && /^(?:inherit|unset|revert|revert-layer)$/i.test(d.value.trim())) pin(d.prop, 'takes its value by a keyword');
    eachName(d.value, (n, i, t) => { if (cand.has(n) && !/(?:var|style)\(\s*$/.test(t.slice(Math.max(0, i - 24), i))) pin(n, 'named bare in a value'); });
    if (/^animation(?:-name)?$/i.test(d.prop)) for (const w of d.value.match(/[\w-]+/g) ?? []) if (keyframes.has(w)) { if (!animUsers.has(w)) animUsers.set(w, []); animUsers.get(w).push(where); }
    for (const c of callsIn(d.value)) { const f = fns.get(c); if (!f) continue; f.called = true; for (const n of f.free) if (cand.has(n)) touch(n, where); }
  });
  for (const names of keyframes.values()) for (const n of names) pin(n, 'animated by @keyframes');
  for (const f of fns.values()) if (!isPrivate(f.name) || (!f.called && !calledByFn.has(f.name))) for (const n of f.free) if (cand.has(n)) pin(n, 'read free in a function a page can call');
  root.walkAtRules((a) => {
    if (a.name === 'property' || a.name === 'function' || a.name === 'keyframes') return;
    for (const n of candNames(a.params)) pin(n, a.name === 'container' ? 'read by an @container style() query, from an ancestor' : `named in @${a.name}`);
  });
  for (const n of cand) if (!fp.has(n) && !pinned.has(n)) fp.set(n, new Set());

  const { outputs, exclusive } = buildExclusivity(root, { sites, place, siteFor, isPrivate, standard, exclusiveGroups });
  const aliasMemo = new Map();
  const sitesAlias = (s, t) => {
    if (s === t) return true;
    const k = s.key < t.key ? `${s.key}\n${t.key}` : `${t.key}\n${s.key}`;
    if (aliasMemo.has(k)) return aliasMemo.get(k);
    let v = s.pe === t.pe
      && (s.nth === null || t.nth === null || s.nth === t.nth)
      && (s.nthLast === null || t.nthLast === null || s.nthLast === t.nthLast);
    if (v) v = ![...s.req].some((c) => t.not.has(c)) && ![...t.req].some((c) => s.not.has(c));
    if (v) outer: for (const a of s.req) for (const b of t.req) if (exclusive(a, b)) { v = false; break outer; }
    aliasMemo.set(k, v);
    return v;
  };
  const occsMeet = (a, b) => sitesAlias(a.site, b.site) && !chainsExclude(a.chain.terms, b.chain.terms);
  const scopes = [...fns.values()].map((f) => new Set([...f.all].filter((n) => cand.has(n)))).filter((s) => s.size > 1);
  const interfere = (p, q) => {
    for (const s of scopes) if (s.has(p) && s.has(q)) return 'a function scope';
    for (const a of fp.get(p) ?? []) for (const b of fp.get(q) ?? []) if (occsMeet(a, b)) return `${a.site.key} / ${b.site.key}`;
    return null;
  };
  const floorBy = new Map();
  for (const [n, f] of fp) { if (pinned.has(n)) continue; const r = reg.get(n), k = `${r.syntax}|${r.initial ?? ''}`; for (const o of f) { const key = `${k}\n${o.site.key}`; floorBy.set(key, (floorBy.get(key) ?? new Set()).add(n)); } }
  const perDesc = new Map(); for (const [key, set] of floorBy) { const k = key.split('\n')[0]; perDesc.set(k, Math.max(perDesc.get(k) ?? 0, set.size)); }
  const floor = [...perDesc.values()].reduce((a, b) => a + b, 0);
  return { root, reg, cand, pinned, fp, occs, sites, chains, fns, scopes, keyframes, declarers, outputs, exclusive, sitesAlias, occsMeet, interfere, place, siteFor, isPrivate, floor };
}

function dsaturColorClass(k, list, adj, isCoreNode, color) {
  const sat = new Map(list.map((n) => [n, new Set()]));
  const left = new Set(list), coreColors = new Set();
  let used = 0;
  while (left.size) {
    let best = null, bestSat = -1, bestDeg = -1;
    for (const n of left) {
      const s = sat.get(n).size, d = adj.get(n).size;
      if (s > bestSat || (s === bestSat && d > bestDeg)) { best = n; bestSat = s; bestDeg = d; }
    }
    left.delete(best);
    const taken = sat.get(best), inCore = isCoreNode(best);
    let pick = -1;
    if (inCore) for (let p = 0; p < used; p++) if (!taken.has(p) && coreColors.has(p)) { pick = p; break; }
    if (pick < 0) { pick = 0; while (taken.has(pick)) pick++; }
    color.set(best, { cls: k, color: pick });
    if (inCore) coreColors.add(pick);
    if (pick + 1 > used) used = pick + 1;
    for (const m of adj.get(best)) if (left.has(m)) sat.get(m).add(pick);
  }
  const byDeg = [...list].sort((a, b) => adj.get(b).size - adj.get(a).size);
  let clique = [];
  for (const start of byDeg) {
    if (adj.get(start).size + 1 <= clique.length) break;
    const cur = [start];
    for (const n of byDeg) if (n !== start && cur.every((m) => adj.get(n).has(m))) cur.push(n);
    if (cur.length > clique.length) clique = cur;
  }
  return { descriptor: k, names: list.length, registers: used, clique: clique.length };
}

function coalesceUnionRegisters(model, color, bits, reach, isCoreNode) {
  const { fp, scopes, keyframes, declarers, root } = model;
  const unionMeta = new Map(), styleQueried = new Set(), hasFallbackRead = new Set();
  root.walkAtRules((a) => {
    if (a.name === 'container' || a.name === 'supports') for (const n of namesIn(a.params)) styleQueried.add(n);
  });
  root.walkDecls((d) => {
    for (const m of d.value.matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);
    for (const m of d.value.matchAll(/var\(\s*(--[\w-]+)\s*,/g)) hasFallbackRead.add(m[1]);
  });
  const inSameScope = (a, b) => scopes.some((s) => s.has(a) && s.has(b));
  const groups = new Map();
  for (const [n, c] of color) {
    const gk = `${c.cls}#${c.color}`;
    if (!groups.has(gk)) groups.set(gk, { key: gk, cls: c.cls, color: c.color, members: [], unionKind: null });
    groups.get(gk).members.push(n);
  }
  const kfProps = new Set([...keyframes.values()].flatMap((s) => [...s]));
  const isUncondDeclaredEverywhere = (n) => {
    if (hasFallbackRead.has(n)) return false;
    const declList = declarers.get(n) ?? [];
    if (!declList.length) return false;
    const uncondSites = [];
    for (const { decl, where } of declList) {
      if (/--gamut-[1-6]\b/.test(decl.value)) return false;
      if (!where.chain.at.every((a) => a.name === 'supports' || a.name === 'layer')) continue;
      for (const s of model.siteFor(where.rule.selector)) uncondSites.push(s);
    }
    return [...(fp.get(n) ?? [])].every((o) => uncondSites.some((ds) => ds.pe === o.site.pe && [...ds.req].every((c) => o.site.req.has(c)) && ![...ds.not].some((c) => o.site.req.has(c))));
  };
  const okColorGroup = (g) => g.cls === '<color>|transparent'
    && !g.members.some((n) => kfProps.has(n) || styleQueried.has(n) || !isUncondDeclaredEverywhere(n));
  const colorTargets = [...groups.values()].filter(okColorGroup)
    .sort((a, b) => Number(a.members.some(isCoreNode)) - Number(b.members.some(isCoreNode)));
  const unionSources = [...groups.values()].filter((g) => (g.cls === '<percentage>|0%' || g.cls === '<angle>|0deg')
    && !g.members.some((n) => isCoreNode(n) || kfProps.has(n) || styleQueried.has(n)));
  const groupInterferes = (ga, gb) => ga.members.some((a) => gb.members.some((b) => (reach.get(a) & bits.get(b)) || inSameScope(a, b)));
  for (const src of unionSources) {
    const [syn, init] = src.cls.split('|');
    const target = colorTargets.find((t) => (!t.unionKind || t.unionKind === syn) && !groupInterferes(src, t));
    if (!target) continue;
    target.unionKind = syn;
    target.members.push(...src.members);
    for (const n of src.members) color.set(n, { cls: target.cls, color: target.color });
    unionMeta.set(target.key, { syntax: `<color> | ${syn}`, initial: init });
  }
  return unionMeta;
}

// Colors the interference graph of each descriptor. Returns Map(name -> { cls, color }) and the graph's sizes.
// When `union` is true, coalesces non-core, non-animated `<percentage>|0%` and `<angle>|0deg` registers into
// compatible non-interfering `<color>|transparent` registers using pairwise union syntax (`<color> | <percentage>`
// or `<color> | <angle>`) while preserving strict type-rejection gates across all 3 engines.
export function colorRegisters(model, { union = false } = {}) {
  const { reg, cand, pinned, fp, occs, scopes, occsMeet } = model;
  const nodes = [...cand].filter((n) => !pinned.has(n));
  const occList = [...occs.values()];
  const meets = occList.map((a) => { let m = 0n; for (const b of occList) if (occsMeet(a, b)) m |= 1n << BigInt(b.i); return m; });
  const bits = new Map(), reach = new Map();
  for (const n of nodes) { let b = 0n, r = 0n; for (const o of fp.get(n)) { b |= 1n << BigInt(o.i); r |= meets[o.i]; } bits.set(n, b); reach.set(n, r); }
  const classes = new Map();
  for (const n of nodes) { const r = reg.get(n), k = `${r.syntax}|${r.initial ?? ''}`; if (!classes.has(k)) classes.set(k, []); classes.get(k).push(n); }
  const adj = new Map(nodes.map((n) => [n, new Set()]));
  let edges = 0;
  const link = (a, b) => { if (a !== b && !adj.get(a).has(b)) { adj.get(a).add(b); adj.get(b).add(a); edges++; } };
  for (const list of classes.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (reach.get(list[i]) & bits.get(list[j])) link(list[i], list[j]);
  for (const s of scopes) { const l = [...s].filter((n) => adj.has(n)); for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) if (reg.get(l[i]).syntax === reg.get(l[j]).syntax && reg.get(l[i]).initial === reg.get(l[j]).initial) link(l[i], l[j]); }

  const CORE_CLS = new Set(['gamut-fit-screen', 'gamut-screen-edge']);
  const isCoreNode = (n) => [...(fp.get(n) ?? [])].some((o) => [...o.site.req].some((c) => CORE_CLS.has(c)));
  const color = new Map(), report = [];
  let lower = 0;
  for (const [k, list] of classes) {
    const entry = dsaturColorClass(k, list, adj, isCoreNode, color);
    lower += entry.clique;
    report.push(entry);
  }
  const unionMeta = union ? coalesceUnionRegisters(model, color, bits, reach, isCoreNode) : new Map();
  return { color, unionMeta, classes: report, nodes: nodes.length, edges, lower };
}

// Checks a coloring against the model pair by pair, without the bit rows the coloring used.
function verifyColoring(model, color, unionMeta = null) {
  const groups = new Map(), collisions = [];
  for (const [n, c] of color) { const k = `${c.cls}#${c.color}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(n); }
  for (const [k, l] of groups) {
    const um = unionMeta?.get(k);
    const allowedSyn = um ? new Set(um.syntax.split('|').map((s) => s.trim())) : null;
    for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) {
      const a = model.reg.get(l[i]), b = model.reg.get(l[j]);
      const descOk = allowedSyn
        ? (allowedSyn.has(a.syntax) && allowedSyn.has(b.syntax) && !a.inherits && !b.inherits)
        : (a.syntax === b.syntax && a.initial === b.initial && !a.inherits && !b.inherits);
      if (!descOk) collisions.push({ register: k, a: l[i], b: l[j], why: 'descriptors differ' });
      const w = model.interfere(l[i], l[j]);
      if (w) collisions.push({ register: k, a: l[i], b: l[j], why: w });
    }
  }
  return collisions;
}

const balancedGroups = (val, min, out) => {
  const stack = [];
  for (let i = 0; i < val.length; i++) {
    const c = val[i];
    if (c === '(') { let st = i; while (st > 0 && IDENT.test(val[st - 1])) st--; stack.push(st); }
    else if (c === ')') { const st = stack.pop(); if (st !== undefined && st < i && i + 1 - st >= min && val[st] !== '(') out.push(val.slice(st, i + 1)); }
  }
};
const stageOk = (g) => !g.startsWith('style(') && !g.startsWith('url(') && !g.startsWith('--') && !/(?:^|[^\w-])if\(/.test(g) && !/(?:^|[^\w-])--[\w-]+\(/.test(g) && !(g.startsWith('var(') && !g.includes(','));
// A selector list is not forgiving: one selector an engine cannot parse drops the rule for all of them. Only selectors
// made of classes, combinators and these pseudos are merged into one list.
const plainSelector = (sel) => /^(?:[\w\s.>+~,()-]|::?(?:before|after|where|is|not|nth-child|nth-last-child)\b)+$/.test(sel);
const placesOf = (t, g) => { const out = []; for (let i = t.indexOf(g); i >= 0; i = t.indexOf(g, i + 1)) { if (i === 0 || !IDENT.test(t[i - 1])) { out.push(i); i += g.length - 1; } } return out; };
const swap = (t, g, by) => { let out = '', last = 0; for (const i of placesOf(t, g)) { out += t.slice(last, i) + by; last = i + g.length; } return out + t.slice(last); };

function foldIdenticalDecls(root, model, { selKey, shared, order, minGain, out }) {
  const { place, siteFor, sitesAlias } = model;
  const groups = new Map();
  root.walkDecls((d) => {
    if (!d.prop.startsWith('--')) return;
    const where = place(d); if (!where || where.below || d.parent !== where.rule) return;
    const k = `${where.chain.key}\n${d.prop}\n${d.value}\n${d.important ? '!' : ''}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ d, where });
  });
  const plan = new Map();
  for (const l of groups.values()) {
    const rules = new Set(l.map((x) => x.where.rule));
    if (rules.size < 2 || rules.size !== l.length || l.some((x) => !plainSelector(x.where.rule.selector))) continue;
    const mine = new Set(l.map((x) => x.d)), sitesHere = l.flatMap((x) => siteFor(x.where.rule.selector));
    const others = (model.declarers.get(l[0].d.prop) ?? []).filter((x) => !mine.has(x.decl));
    if (others.some((x) => siteFor(x.where.rule.selector).some((s) => sitesHere.some((t) => sitesAlias(s, t))))) continue;
    const sels = [...new Set(l.flatMap((x) => selKey(x.where.rule)))].sort();
    const k = `${l[0].where.chain.key}\n${sels.join(',')}`;
    if (!plan.has(k)) plan.set(k, { chainKey: l[0].where.chain.key, sels, items: [] });
    plan.get(k).items.push(l);
  }
  for (const p of plan.values()) {
    const saved = p.items.reduce((a, l) => a + (l.length - 1) * (l[0].d.prop.length + l[0].d.value.length + 2), 0);
    if (saved - p.sels.join(',').length - 2 < minGain) continue;
    const first = p.items.flat().map((x) => x.where.rule).sort((a, b) => order.get(a) - order.get(b))[0];
    const block = shared(p.chainKey, p.sels, first);
    for (const l of p.items) {
      const keep = l[0].d.clone(); keep.raws = { before: '', between: ':' };
      block.append(keep);
      model.declarers.get(keep.prop)?.push({ decl: keep, where: { rule: block, chain: l[0].where.chain, below: false } });
      for (const x of l) { const r = x.where.rule; x.d.remove(); out.foldedDecls++; if (!r.nodes.length) { r.remove(); out.removedRules++; } }
      out.foldedDecls--;
    }
  }
  for (let pass = 0; pass < 4; pass++) root.walkAtRules((a) => { if (a.nodes && !a.nodes.length && ['supports', 'media', 'container', 'layer'].includes(a.name)) a.remove(); });
}

function foldRepeatedStages(root, model, { selKey, shared, order, mk, minStage, minGain, stagePrefix, maxPasses, out }) {
  const { place } = model;
  const readers = [];
  root.walkDecls((d) => {
    if (!d.prop.startsWith('--') || /["']|url\(/.test(d.value)) return;
    const where = place(d); if (!where) return;
    readers.push({ d, v: d.value, block: d.parent, rule: where.rule, chainKey: where.chain.key, nested: where.below || d.parent !== where.rule });
  });
  const REF = stagePrefix.length + 8, DEF = stagePrefix.length + 5;
  let seq = 0;
  for (let pass = 0; pass < maxPasses; pass++) {
    const seen = new Map(), groups = [];
    for (const r of readers) {
      if (r.v.length < minStage) continue;
      groups.length = 0; balancedGroups(r.v, minStage, groups);
      for (const g of groups) { let s = seen.get(g); if (!s) seen.set(g, s = { n: 0, rs: new Set() }); s.n++; s.rs.add(r); }
    }
    const cands = [];
    for (const [g, s] of seen) {
      if (s.n < 2 || !stageOk(g)) continue;
      const byChain = new Map();
      for (const r of s.rs) { if (!byChain.has(r.chainKey)) byChain.set(r.chainKey, []); byChain.get(r.chainKey).push(r); }
      let cost = s.n * REF;
      for (const l of byChain.values()) {
        const blocks = new Set(l.map((r) => r.block));
        if (blocks.size === 1) cost += g.length + DEF;
        else if (l.some((r) => r.nested || !plainSelector(r.rule.selector))) cost += blocks.size * (g.length + DEF);
        else { const sels = [...new Set(l.flatMap((r) => selKey(r.rule)))]; cost += g.length + DEF + sels.join(',').length + 2; }
      }
      const gain = s.n * g.length - cost;
      if (gain >= minGain) cands.push({ g, s, byChain, gain });
    }
    if (!cands.length) break;
    cands.sort((a, b) => b.gain - a.gain || (a.g < b.g ? -1 : 1));
    const taken = [];
    for (const c of cands) if (!taken.some((t) => t.g.includes(c.g) || c.g.includes(t.g))) taken.push(c);
    for (const c of taken) {
      const name = `${stagePrefix}-T${seq++}-`, ref = `var(${name})`;
      let uses = 0;
      for (const r of c.s.rs) { const n = placesOf(r.v, c.g).length; if (n) { uses += n; r.v = swap(r.v, c.g, ref); } }
      if (!uses) continue;
      out.stages++; out.stageUses += uses;
      for (const [chainKey, l] of c.byChain) {
        const blocks = new Set(l.map((r) => r.block)), targets = [];
        if (blocks.size === 1 || l.some((r) => r.nested || !plainSelector(r.rule.selector))) for (const b of blocks) targets.push(b);
        else {
          const sels = [...new Set(l.flatMap((r) => selKey(r.rule)))].sort();
          const first = [...new Set(l.map((r) => r.rule))].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))[0];
          targets.push(shared(chainKey, sels, first));
        }
        for (const b of targets) {
          const d = mk(name, c.g), firstDecl = b.nodes.find((n) => n.type === 'decl');
          if (firstDecl) b.insertBefore(firstDecl, d); else b.prepend(d);
          const rule = b.type === 'rule' ? b : l.find((r) => r.block === b).rule;
          readers.push({ d, v: c.g, block: b, rule, chainKey, nested: b !== rule });
        }
      }
    }
  }
  for (const r of readers) if (r.d.value !== r.v) r.d.value = r.v;
  const freq = new Map(), takenNames = new Set();
  root.walkDecls((d) => { eachName(`${d.prop} ${d.value}`, (n) => { if (n.startsWith(`${stagePrefix}-T`)) freq.set(n, (freq.get(n) ?? 0) + 1); else takenNames.add(n); }); });
  const names = new Map(); let k = 0;
  for (const [n] of [...freq].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) { let to; do { to = `${stagePrefix}${b36(k++)}`; } while (takenNames.has(to)); names.set(n, to); }
  root.walkDecls((d) => { if (names.has(d.prop)) d.prop = names.get(d.prop); if (d.value.includes(`${stagePrefix}-T`)) d.value = eachName(d.value, (n) => names.get(n)); });
}

// Folds a parsed sheet in place: identical declarations under one merged selector list, then repeated stages.
// Returns what it did. `dry` leaves the tree as it was in every way that matters to a caller that throws it away.
function foldSheet(root, model, { minStage = 32, minGain = 12, stagePrefix = '--gamut--h', declarations = true, stages = true, maxPasses = 40 } = {}) {
  const out = { foldedDecls: 0, removedRules: 0, stages: 0, stageUses: 0, sharedBlocks: 0 };
  const selKey = (rule) => [...new Set(rule.selectors.map((s) => squash(s)))];
  const buckets = new Map();   // chain + selector set -> the shared rule
  const shared = (chainKey, sels, before) => {
    const k = `${chainKey}\n${sels.join(',')}`;
    if (!buckets.has(k)) {
      const r = postcss.rule({ selector: sels.join(','), raws: { before: '\n', between: '', after: '', semicolon: false } });
      before.parent.insertBefore(before, r);
      buckets.set(k, r); out.sharedBlocks++;
    }
    return buckets.get(k);
  };
  const order = new Map(); let ix = 0;
  root.walk((n) => { order.set(n, ix++); });
  const mk = (prop, value) => postcss.decl({ prop, value, raws: { before: '', between: ':' } });
  const ctx = { selKey, shared, order, mk, minStage, minGain, stagePrefix, maxPasses, out };
  if (declarations) foldIdenticalDecls(root, model, ctx);
  if (stages) foldRepeatedStages(root, model, ctx);
  return out;
}

// How much stage text a sheet repeats: the stages the fold would write once at this size, their extra copies and bytes.
export function duplicateStages(css, { minStage = 150 } = {}) {
  const model = analyzeSheet(css);
  const before = model.root.toString().length;
  const r = foldSheet(model.root, model, { minStage, declarations: false, minGain: 1 });
  return { stages: r.stages, copies: r.stageUses - r.stages, bytes: before - model.root.toString().length };
}

const propertyCounts = (root) => { let n = 0, inh = 0; root.walkAtRules('property', (a) => { n++; let i = true; a.walkDecls('inherits', (d) => { i = d.value.trim() !== 'false'; }); if (i) inh++; }); return { properties: n, inheritsTrue: inh }; };

const MATH_FN_RE = /^(?:calc|min|max|clamp|round|mod|rem|abs|sign|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp|progress|sibling-index|sibling-count)$/i;
const COLOR_FROM_DEPTH_RE = /(?<![\w-])(color|oklab|oklch|lab|lch|hwb|rgb|hsl)\(\s*from\b/g;

// Measured 3-engine per-term incremental cost in us/el (Chrome 158 / WebKit 26.4 / Firefox 161):
// Engines charge per calc term (~0.70 us), not per pow() (~0.60 us); space-conversion hops are ~0.72 us;
// registered <color> barrier overhead is ~0.60 us (Chrome 0.99 / WebKit 0.42 / Firefox 0.40).
export function exprTermCount(val) {
  const s = val.replace(/var\([^)]*\)/g, ' ');
  const nMulDiv = (s.match(/[*/]/g) || []).length;
  const nAddSub = (s.match(/\s[+-]\s/g) || []).length;
  const nFn = (s.match(/\b(?:pow|exp|log|sqrt|hypot|sign|sin|cos|tan|atan2|asin|acos|clamp|min|max|round|mod|rem|abs)\(/g) || []).length;
  const nHops = (s.match(/\b(?:color|oklab|oklch|lab|lch|hsl|hwb)\(\s*from\b|\bcolor-mix\(/g) || []).length;
  return nMulDiv + nAddSub + nFn + nHops;
}

export function exprOpCostUs(val) {
  const s = val.replace(/var\([^)]*\)/g, ' ');
  const nMulDiv = (s.match(/[*/]/g) || []).length;
  const nAddSub = (s.match(/\s[+-]\s/g) || []).length;
  const nPow = (s.match(/\bpow\(/g) || []).length;
  const nExpLog = (s.match(/\b(?:exp|log)\(/g) || []).length;
  const nSqrt = (s.match(/\b(?:sqrt|hypot)\(/g) || []).length;
  const nSign = (s.match(/\bsign\(/g) || []).length;
  const nTrig = (s.match(/\b(?:sin|cos|tan|atan2|asin|acos)\(/g) || []).length;
  const nClamp = (s.match(/\b(?:clamp|min|max|round|mod|rem|abs)\(/g) || []).length;
  const nFrom = (s.match(/\b(?:color|oklab|oklch|lab|lch|hsl|hwb)\(\s*from\b/g) || []).length;
  const nMix = (s.match(/\bcolor-mix\(/g) || []).length;
  const nCC = (s.match(/\bcontrast-color\(/g) || []).length;
  return +(
    (nMulDiv + nAddSub) * 0.70 +
    nPow * 0.60 +
    nExpLog * 0.95 +
    nSqrt * 0.85 +
    nSign * 1.10 +
    nTrig * 1.10 +
    nClamp * 0.70 +
    nFrom * 0.72 +
    nMix * 0.73 +
    nCC * 0.24
  ).toFixed(3);
}

// Static evaluated-terms-per-sink report (expands unregistered var() references within matching selectors, stops at typed @property barriers).
export function evalTermsReport(css, { isPrivate = (n) => n.startsWith('--gamut--') } = {}) {
  const root = typeof css === 'string' ? postcss.parse(css) : css;
  const { reg, allDefs, stdDecls } = collectBarrierModel(root, { isPrivate, isPinnedByCaller: () => false });
  const activeTyped = new Set([...reg.entries()].filter(([, r]) => r.syntax && r.syntax !== '*').map(([n]) => n));
  const selClasses = (sel) => new Set([...(sel || '').matchAll(/\.([a-zA-Z_-][\w-]*)/g)].map((m) => m[1]));
  const defsWithCls = new Map();
  for (const [n, ds] of allDefs) {
    defsWithCls.set(n, ds.map((d) => ({ ...d, cls: selClasses(d.ctx.sel) })));
  }
  const compat = (a, b) => {
    if (!a.size || !b.size) return true;
    for (const c of a) if (b.has(c)) return true;
    return false;
  };
  const evalDef = (d, scopeCls, vis = new Set()) => {
    let tot = exprTermCount(d.rhs);
    for (const r of d.refs) tot += termsOf(r, scopeCls, vis);
    return tot;
  };
  const termsOf = (n, scopeCls, vis) => {
    if (activeTyped.has(n)) return 1;
    const ds = defsWithCls.get(n);
    if (!ds || !ds.length || vis.has(n)) return 0;
    vis.add(n);
    let mx = 0;
    for (const d of ds) {
      if (!compat(scopeCls, d.cls)) continue;
      const t = evalDef(d, scopeCls.size ? scopeCls : d.cls, vis);
      if (t > mx) mx = t;
    }
    vis.delete(n);
    return mx;
  };
  let totalTerms = 0, worstSink = '', worstTerms = 0;
  for (const [n, ds] of defsWithCls) {
    if (!activeTyped.has(n) && isPrivate(n)) continue;
    for (const d of ds) {
      const t = evalDef(d, d.cls);
      totalTerms += t;
      if (t > worstTerms) { worstTerms = t; worstSink = n; }
    }
  }
  for (const sd of stdDecls) {
    const t = evalDef(sd, selClasses(sd.ctx.sel));
    totalTerms += t;
    if (t > worstTerms) { worstTerms = t; worstSink = sd.key; }
  }
  return { totalTerms, worstSink, worstTerms, sinks: activeTyped.size };
}

function colorFromDepthOf(val) {
  const opens = new Set();
  for (const m of val.matchAll(COLOR_FROM_DEPTH_RE)) opens.add(m.index + m[1].length);
  if (!opens.size) return 0;
  const stack = [];
  let cur = 0, best = 0;
  for (let i = 0; i < val.length; i++) {
    if (val[i] === '(') {
      const isFrom = opens.has(i);
      stack.push(isFrom);
      if (isFrom) { cur++; if (cur > best) best = cur; }
    } else if (val[i] === ')') {
      if (stack.pop()) cur--;
    }
  }
  return best;
}

function mathDepthOf(val) {
  let maxD = 0;
  const stack = [];
  for (let i = 0; i < val.length; i++) {
    const c = val[i];
    if (c === '(') {
      let j = i - 1;
      while (j >= 0 && IDENT.test(val[j])) j--;
      const fn = val.slice(j + 1, i);
      const prev = stack.length ? stack[stack.length - 1] : 0;
      const d = MATH_FN_RE.test(fn) ? prev + 1 : (prev > 0 ? prev + 1 : 0);
      stack.push(d);
      if (d > maxD) maxD = d;
    } else if (c === ')') {
      if (stack.length) stack.pop();
    }
  }
  return maxD;
}

// Expansion-budgeted barrier demotion: removes private inherits:false @property registrations that are NOT needed for
// semantic isolation (no @keyframes, @container, style(), bare-ident, reset keyword, var() fallback, non-canonical
const OLD_PSEUDO_EL = new Set([':before', ':after', ':first-line', ':first-letter']);

function collectBarrierModel(root, { isPrivate, isPinnedByCaller }) {
  const reg = new Map();
  root.walkAtRules('property', (a) => {
    const name = a.params.trim(), d = {};
    a.walkDecls((x) => { d[x.prop.toLowerCase()] = x.value.trim(); });
    const top = a.parent.type === 'root';
    const syn = d.syntax?.replace(/^['"]|['"]$/g, '');
    const inh = d.inherits !== 'false';
    const init = d['initial-value'];
    const r = reg.get(name) ?? { name, nodes: [], syntax: syn, inherits: inh, initial: init, top: true, same: true };
    if (r.nodes.length && (r.syntax !== syn || r.inherits !== inh || r.initial !== init)) r.same = false;
    if (!top) r.top = false;
    r.nodes.push(a);
    reg.set(name, r);
  });

  const pinned = new Set();
  for (const [n, r] of reg) {
    if (!isPrivate(n) || r.inherits || !r.top || !r.same || r.nodes.length > 1 || isPinnedByCaller(n)) { pinned.add(n); continue; }
    const okColor = r.syntax === '<color>' && r.initial === 'transparent';
    const okNum = r.syntax === '<number>' && r.initial === '0';
    if (!okColor && !okNum) pinned.add(n);
  }

  // Pin any property observed by @keyframes, @function, or at-rule conditions (@container/@media/@supports).
  root.walkAtRules((a) => {
    if (a.name === 'property') return;
    if (a.name === 'keyframes' || a.name === 'function') {
      a.walkDecls((d) => { for (const n of namesIn(`${d.prop} ${d.value}`)) if (reg.has(n)) pinned.add(n); });
      for (const n of namesIn(a.params)) if (reg.has(n)) pinned.add(n);
      return;
    }
    for (const n of namesIn(a.params)) if (reg.has(n)) pinned.add(n);
  });

  const chainOf = (node) => {
    const at = [], rawChain = [];
    let rule = null;
    for (let p = node.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'rule') { if (rule) return null; rule = p; }
      else if (p.type === 'atrule') {
        if (SKIP_AT.has(p.name)) return null;
        at.unshift(`@${p.name} ${squash(p.params)}`);
        rawChain.unshift({ name: p.name, params: p.params });
      }
    }
    return rule ? { rule, sel: squash(rule.selector), at, rawChain } : null;
  };

  const allDefs = new Map(), stdDecls = [], readSites = new Map();
  const recordReads = (refs, owner, ctx, readerRhs, isStd) => {
    const counts = new Map();
    for (const r of refs) counts.set(r, (counts.get(r) ?? 0) + 1);
    for (const [r, count] of counts) {
      if (!readSites.has(r)) readSites.set(r, []);
      readSites.get(r).push({ owner, count, ctx, readerRhs, isStd });
    }
  };
  root.walkDecls((d) => {
    const ctx = chainOf(d);
    if (!ctx) {
      for (const n of namesIn(`${d.prop} ${d.value}`)) if (reg.has(n)) pinned.add(n);
      return;
    }
    for (const m of d.value.matchAll(/style\(\s*(--[\w-]+)/g)) if (reg.has(m[1])) pinned.add(m[1]);
    for (const m of d.value.matchAll(/var\(\s*(--[\w-]+)\s*,/g)) if (reg.has(m[1])) pinned.add(m[1]);
    eachName(d.value, (n, i, t) => {
      if (reg.has(n) && !/(?:var|style)\(\s*$/.test(t.slice(Math.max(0, i - 24), i))) pinned.add(n);
    });
    const rhs = d.value.trim();
    const refs = [...rhs.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
    if (d.prop.startsWith('--')) {
      if (reg.has(d.prop) && /^(?:initial|inherit|unset|revert|revert-layer)$/i.test(rhs)) pinned.add(d.prop);
      if (reg.has(d.prop) && /\bcurrentcolor\b/i.test(rhs)) pinned.add(d.prop);
      if (!allDefs.has(d.prop)) allDefs.set(d.prop, []);
      allDefs.get(d.prop).push({ rhs, refs, depth: mathDepthOf(rhs), colorDepth: colorFromDepthOf(rhs), opUs: exprOpCostUs(rhs), ctx });
      recordReads(refs, d.prop, ctx, rhs, false);
    } else if (refs.length) {
      stdDecls.push({ key: `@std:${stdDecls.length}:${d.prop}`, rhs, refs, depth: mathDepthOf(rhs), colorDepth: colorFromDepthOf(rhs), opUs: exprOpCostUs(rhs), ctx });
      recordReads(refs, d.prop, ctx, rhs, true);
    }
  });
  return { reg, pinned, allDefs, stdDecls, readSites };
}

function makeBarrierDominance() {
  const selCache = new Map();
  const parseCompound = (sel) => {
    if (selCache.has(sel)) return selCache.get(sel);
    let parsed = null;
    try {
      const ast = selectorParser().astSync(sel);
      if (ast.nodes.length === 1) {
        const s = ast.nodes[0];
        let hasCombinator = false, hasPseudoEl = false;
        const parts = new Set();
        for (const node of s.nodes) {
          if (node.type === 'combinator') { hasCombinator = true; break; }
          if (node.type === 'pseudo' && (node.value.startsWith('::') || OLD_PSEUDO_EL.has(node.value.toLowerCase()))) {
            hasPseudoEl = true;
            break;
          }
          if (node.type !== 'comment') parts.add(node.toString().trim());
        }
        if (!hasCombinator && !hasPseudoEl && parts.size) parsed = parts;
      }
    } catch { parsed = null; }
    selCache.set(sel, parsed);
    return parsed;
  };
  const selDominates = (ds, rs) => {
    if (rs === ds) return true;
    const dParts = parseCompound(ds), rParts = parseCompound(rs);
    if (!dParts || !rParts) return false;
    for (const p of dParts) if (!rParts.has(p)) return false;
    return true;
  };
  const selListDominates = (defSel, readSel) => {
    const defSels = splitTop(defSel, ',').map((s) => s.trim());
    const readSels = splitTop(readSel, ',').map((s) => s.trim());
    return readSels.every((rs) => defSels.some((ds) => selDominates(ds, rs)));
  };
  const dominates = (defCtx, readCtx) => {
    if (defCtx.at.some((a) => /^@(?:container|media)\b/.test(a))) {
      if (readCtx.at.length < defCtx.at.length) return false;
      for (let i = 0; i < defCtx.at.length; i++) if (readCtx.at[i] !== defCtx.at[i]) return false;
    } else {
      for (const a of defCtx.at) if (!readCtx.at.includes(a)) return false;
    }
    return selListDominates(defCtx.sel, readCtx.sel);
  };
  const termsCache = new WeakMap();
  const termsOf = (ctx) => {
    let t = termsCache.get(ctx);
    if (!t) { t = chainTerms(ctx.rawChain); termsCache.set(ctx, t); }
    return t;
  };
  const complementaryCovers = (d1, d2, rd) => {
    const a1 = d1.ctx.rawChain, a2 = d2.ctx.rawChain;
    if (a1.length !== a2.length || a1.length === 0) return false;
    let diffIdx = -1;
    for (let i = 0; i < a1.length; i++) {
      if (d1.ctx.at[i] !== d2.ctx.at[i]) {
        if (diffIdx !== -1) return false;
        diffIdx = i;
      }
    }
    if (diffIdx === -1 || a1[diffIdx].name !== 'supports' || a2[diffIdx].name !== 'supports') return false;
    const p1 = unwrap(a1[diffIdx].params), p2 = unwrap(a2[diffIdx].params);
    const n1 = /^not\s+/.test(p1), n2 = /^not\s+/.test(p2);
    if (n1 === n2) return false;
    const body1 = squash(unwrap(n1 ? p1.replace(/^not\s+/, '') : p1));
    const body2 = squash(unwrap(n2 ? p2.replace(/^not\s+/, '') : p2));
    if (body1 !== body2) return false;
    const sharedAt = d1.ctx.at.filter((_, i) => i !== diffIdx);
    return dominates({ sel: d1.ctx.sel, at: sharedAt }, rd.ctx) && dominates({ sel: d2.ctx.sel, at: sharedAt }, rd.ctx);
  };
  return function defsCoverReads(defs, reads) {
    if (!defs.length) return false;
    if (!reads.length) return true;
    if (defs.length === 1) return reads.every((rd) => dominates(defs[0].ctx, rd.ctx));
    for (const base of defs) {
      if (reads.every((rd) => dominates(base.ctx, rd.ctx)) && defs.every((d) => d === base || selListDominates(base.ctx.sel, d.ctx.sel))) {
        return true;
      }
    }
    for (let i = 0; i < defs.length; i++) {
      for (let j = i + 1; j < defs.length; j++) {
        if (!chainsExclude(termsOf(defs[i].ctx), termsOf(defs[j].ctx))) return false;
      }
    }
    return reads.every((rd) =>
      defs.some((d) => dominates(d.ctx, rd.ctx)) ||
      defs.some((d1, i) => defs.slice(i + 1).some((d2) => complementaryCovers(d1, d2, rd))),
    );
  };
}

function makeBarrierSafety(allDefs, readSites, activeTyped, isPrivate, defsCoverReads = null) {
  const tainted = new Set();
  const hasUnsafeFallback = (d) => {
    for (const m of d.rhs.matchAll(/var\(\s*(--[\w-]+)\s*,\s*([^)]*)\)/g)) {
      const ref = m[1], fb = m[2].trim();
      if (!isPrivate(ref)) {
        if (!activeTyped.has(ref)) return true;
        continue;
      }
      if (!defsCoverReads || !/^(?:0|red|black|white|transparent)$/i.test(fb)) return true;
      const rDefs = allDefs.get(ref);
      if (!rDefs || !rDefs.length || !defsCoverReads(rDefs, [{ ctx: d.ctx }])) return true;
    }
    return false;
  };
  const isRawTainted = (d) =>
    d.refs.some((x) => !isPrivate(x) && !activeTyped.has(x)) ||
    /\bcurrentcolor\b/i.test(d.rhs) ||
    /\bif\s*\(/.test(d.rhs) ||
    hasUnsafeFallback(d) ||
    /^(?:initial|inherit|unset|revert|revert-layer)$/i.test(d.rhs);
  for (const [n, ds] of allDefs) if (!activeTyped.has(n) && ds.some(isRawTainted)) tainted.add(n);
  for (let changed = true; changed;) {
    changed = false;
    for (const [n, ds] of allDefs) {
      if (!activeTyped.has(n) && !tainted.has(n) && ds.some((d) => d.refs.some((x) => tainted.has(x)))) {
        tainted.add(n);
        changed = true;
      }
    }
  }
  const isCleanDef = (d) =>
    !d.refs.some((x) => (!isPrivate(x) && !activeTyped.has(x)) || tainted.has(x)) &&
    !/\bif\s*\(/.test(d.rhs) &&
    !hasUnsafeFallback(d) &&
    !/^(?:initial|inherit|unset|revert|revert-layer)$/i.test(d.rhs);
  const safeAlphaVars = new Set();
  const hasSafeAlpha = (rhs, depth = 0) => {
    const t = rhs.trim();
    if (/\/\s*(?:1(?:\.0*)?|0?\.\d+|100%|none)\s*\)$/.test(t)) return true;
    const cm = /\/\s*(?:calc\(\s*)?clamp\(\s*0(?:\.0*)?%?\s*,[^,]+,\s*([^)]+)\)(?:\s*\))?\s*\)$/.exec(t);
    if (cm) {
      const hiStr = cm[1].trim();
      if (/^(?:\d+(?:\.\d*)?|\.\d+)%$/.test(hiStr)) return parseFloat(hiStr) <= 100;
      if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(hiStr)) return parseFloat(hiStr) <= 1;
      return false;
    }
    if (/^color-mix\(/i.test(t) && closeAt(t, t.indexOf('(')) === t.length - 1) return true;
    if (/^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(/i.test(t) && closeAt(t, t.indexOf('(')) === t.length - 1 && !/\bfrom\b/i.test(t)) {
      if (splitTop(t.slice(t.indexOf('(') + 1, -1), '/').length === 1) return true;
    }
    if (depth < 2) {
      const vm = /var\(\s*(--gamut--[\w-]+)(?:\s*,\s*0)?\s*\)\s*\)$/.exec(t);
      if (vm && !activeTyped.has(vm[1])) {
        const rDefs = allDefs.get(vm[1]);
        if (rDefs && rDefs.length >= 1 && rDefs.every((d) => !/\bif\s*\(/.test(d.rhs) && hasSafeAlpha(`${d.rhs})`, depth + 1))) {
          return true;
        }
      }
    }
    return false;
  };
  const reachesAlphaConsumer = (startName) => {
    const seen = new Set([startName]), queue = [startName];
    while (queue.length) {
      for (const rd of readSites.get(queue.shift()) ?? []) {
        if (rd.isStd || /\balpha\b|\bcolor-mix\s*\(/i.test(rd.readerRhs)) return true;
        if (!activeTyped.has(rd.owner) && !seen.has(rd.owner)) { seen.add(rd.owner); queue.push(rd.owner); }
      }
    }
    return false;
  };
  return { isCleanDef, hasSafeAlpha, safeAlphaVars, reachesAlphaConsumer };
}

function buildBankSlotTracker(reg, allDefs, groups) {
  const propTier = new Map(), bankUnits = new Map(), propUnit = new Map(), unitSlotCounts = new Map();
  if (groups) {
    const partNames = Object.keys(groups).sort((a, b) => b.length - a.length);
    const partRe = partNames.length ? new RegExp(`\\.(${partNames.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g') : null;
    for (const v of Object.values(groups)) {
      const [bk, u] = Array.isArray(v) ? v : [v, v];
      if (!bankUnits.has(bk)) bankUnits.set(bk, new Set());
      bankUnits.get(bk).add(u);
    }
    if (partRe) {
      for (const [n, r] of reg) {
        const units = new Set();
        let bankKey = null;
        for (const d of allDefs.get(n) ?? []) {
          for (const m of d.ctx.sel.matchAll(partRe)) {
            const g = groups[m[1]];
            const [bk, u] = Array.isArray(g) ? g : [g, m[1]];
            bankKey = bk;
            units.add(u);
          }
        }
        if (units.size === 1 && bankKey) {
          const u = [...units][0];
          propUnit.set(n, [bankKey, u]);
          const sk = `${bankKey}|${r.syntax}|${r.initial}`;
          if (!unitSlotCounts.has(sk)) unitSlotCounts.set(sk, new Map());
          const um = unitSlotCounts.get(sk);
          um.set(u, (um.get(u) ?? 0) + 1);
        }
      }
      for (const [n, [bk, u]] of propUnit) {
        const r = reg.get(n);
        const um = unitSlotCounts.get(`${bk}|${r.syntax}|${r.initial}`);
        const maxC = um ? Math.max(...um.values()) : 0;
        propTier.set(n, (bankUnits.get(bk)?.size ?? 0) <= 1 || (um?.get(u) ?? 0) >= maxC ? 0 : 1);
      }
    }
  }
  const atBankCeiling = (n) => {
    const pu = propUnit.get(n);
    if (!pu) return true;
    const [bk, u] = pu;
    if ((bankUnits.get(bk)?.size ?? 0) <= 1) return true;
    const r = reg.get(n);
    const um = unitSlotCounts.get(`${bk}|${r.syntax}|${r.initial}`);
    if (!um) return true;
    const myC = um.get(u) ?? 0;
    let otherMax = 0;
    for (const [v, cnt] of um) if (v !== u && cnt > otherMax) otherMax = cnt;
    return myC > otherMax;
  };
  const decUnitSlot = (n) => {
    const pu = propUnit.get(n);
    if (!pu) return;
    const [bk, u] = pu, r = reg.get(n);
    const um = unitSlotCounts.get(`${bk}|${r.syntax}|${r.initial}`);
    if (um) um.set(u, Math.max(0, (um.get(u) ?? 0) - 1));
  };
  return { propTier, atBankCeiling, decUnitSlot };
}

function evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget) {
  const memoE = new Map(), memoD = new Map(), memoC = new Map(), memoU = new Map(), memoT = new Map(), vis = new Set();
  const evalDefSize = (d) => {
    let tot = Math.max(1, d.rhs.length - d.refs.length * 8);
    for (const r of d.refs) { tot += sizeOf(r, false); if (tot > varBudget * 2) break; }
    return tot;
  };
  const sizeOf = (n, isRoot = false) => {
    if (!isRoot && activeTyped.has(n)) return 12;
    if (!isRoot && memoE.has(n)) return memoE.get(n);
    const ds = allDefs.get(n);
    if (!ds || !ds.length) return 8;
    if (vis.has(n)) return varBudget * 2;
    vis.add(n);
    let mx = 0;
    for (const d of ds) mx = Math.max(mx, evalDefSize(d));
    vis.delete(n);
    if (!isRoot) memoE.set(n, mx);
    return mx;
  };
  const evalDefCostUs = (d) => {
    let tot = d.opUs ?? exprOpCostUs(d.rhs);
    for (const r of d.refs) { tot += costOf(r, false); if (tot > 1e5) break; }
    return tot;
  };
  const costOf = (n, isRoot = false) => {
    if (!isRoot && activeTyped.has(n)) return 0.8;
    if (!isRoot && memoU.has(n)) return memoU.get(n);
    const ds = allDefs.get(n);
    if (!ds || !ds.length) return 0;
    if (vis.has(n)) return 1e5;
    vis.add(n);
    let mx = 0;
    for (const d of ds) mx = Math.max(mx, evalDefCostUs(d));
    vis.delete(n);
    if (!isRoot) memoU.set(n, mx);
    return mx;
  };
  const evalDefTerms = (d) => {
    let tot = d.terms ?? exprTermCount(d.rhs);
    for (const r of d.refs) { tot += termsOf(r, false); if (tot > 1e6) break; }
    return tot;
  };
  const termsOf = (n, isRoot = false) => {
    if (!isRoot && activeTyped.has(n)) return 1;
    if (!isRoot && memoT.has(n)) return memoT.get(n);
    const ds = allDefs.get(n);
    if (!ds || !ds.length) return 0;
    if (vis.has(n)) return 1e6;
    vis.add(n);
    let mx = 0;
    for (const d of ds) mx = Math.max(mx, evalDefTerms(d));
    vis.delete(n);
    if (!isRoot) memoT.set(n, mx);
    return mx;
  };
  const evalDefDepth = (d) => {
    let mx = 0;
    for (const r of d.refs) mx = Math.max(mx, depthOf(r, false));
    return d.depth + mx;
  };
  const depthOf = (n, isRoot = false) => {
    if (!isRoot && activeTyped.has(n)) return 0;
    if (!isRoot && memoD.has(n)) return memoD.get(n);
    const ds = allDefs.get(n);
    if (!ds || !ds.length) return 0;
    if (vis.has(n)) return calcDepthBudget + 1;
    vis.add(n);
    let mx = 0;
    for (const d of ds) mx = Math.max(mx, evalDefDepth(d));
    vis.delete(n);
    if (!isRoot) memoD.set(n, mx);
    return mx;
  };
  const evalDefColorDepth = (d) => {
    let mx = 0;
    for (const r of d.refs) mx = Math.max(mx, colDepthOf(r, false));
    return d.colorDepth + mx;
  };
  const colDepthOf = (n, isRoot = false) => {
    if (!isRoot && activeTyped.has(n)) return 0;
    if (!isRoot && memoC.has(n)) return memoC.get(n);
    const ds = allDefs.get(n);
    if (!ds || !ds.length) return 0;
    if (vis.has(n)) return colorFromDepthBudget + 1;
    vis.add(n);
    let mx = 0;
    for (const d of ds) mx = Math.max(mx, evalDefColorDepth(d));
    vis.delete(n);
    if (!isRoot) memoC.set(n, mx);
    return mx;
  };
  const sizes = new Map(), depths = new Map(), colorDepths = new Map();
  let maxE = 0, maxD = 0, maxC = 0;
  for (const n of allDefs.keys()) {
    const e = sizeOf(n, true), d = depthOf(n, true), c = colDepthOf(n, true);
    sizes.set(n, e); depths.set(n, d); colorDepths.set(n, c);
    if (e > maxE) maxE = e;
    if (d > maxD) maxD = d;
    if (c > maxC) maxC = c;
  }
  for (const sd of stdDecls) {
    const e = evalDefSize(sd), d = evalDefDepth(sd), c = evalDefColorDepth(sd);
    sizes.set(sd.key, e); depths.set(sd.key, d); colorDepths.set(sd.key, c);
    if (e > maxE) maxE = e;
    if (d > maxD) maxD = d;
    if (c > maxC) maxC = c;
  }
  return { maxE, maxD, maxC, sizes, depths, colorDepths, sizeOf, costOf, termsOf };
}

// initial-value, untrusted public input boundary, or unguarded alpha clamp), while strictly enforcing cross-engine
// var() token-expansion budget (WebKit 65,535 B cap), math nesting depth budget (Firefox 75 cap),
// color(from ...) depth budget (Firefox 72 cap / plumb-gate 64 cap), and measured 3-engine op/barrier cost law:
//   - fan-out <= 1: ALWAYS demote when safe (WebKit pays 1.93x / +0.8 us/hop penalty on fan-out=1 barriers).
//   - fan-out >= 2: protect barriers whose recompute penalty (reads-1)*costUs exceeds maxDupUs (1.5 us off-ceiling).
export function demoteBarriers(css, {
  varBudget = 32000,
  calcDepthBudget = 45,
  colorFromDepthBudget = 60,
  maxDupBytes = 1200,
  maxDupUs = 24,
  isPrivate = (n) => n.startsWith('--gamut--'),
  pin = null,
  groups = null,
} = {}) {
  const root = typeof css === 'string' ? postcss.parse(css) : css;
  const isPinnedByCaller = typeof pin === 'function' ? pin : (n) => Boolean(pin?.has?.(n));
  const { reg, pinned, allDefs, stdDecls, readSites } = collectBarrierModel(root, { isPrivate, isPinnedByCaller });
  const beforeProps = reg.size;
  const activeTyped = new Set([...reg.entries()].filter(([, r]) => r.syntax && r.syntax !== '*').map(([n]) => n));
  const defsCoverReads = makeBarrierDominance();
  const { isCleanDef, hasSafeAlpha, safeAlphaVars, reachesAlphaConsumer } = makeBarrierSafety(allDefs, readSites, activeTyped, isPrivate);
  const { propTier, atBankCeiling, decUnitSlot } = buildBankSlotTracker(reg, allDefs, groups);

  const eligible = [];
  for (const [n, r] of reg) {
    if (pinned.has(n)) continue;
    // Preserve test/scale-check.mjs contract on .gamut-color-interpolate registers (--gamut--scale-s1..s9, etc.).
    if (n.startsWith('--gamut--scale-')) continue;
    const defs = allDefs.get(n) ?? [];
    if (!defs.length) continue;
    if (defs.some((d) => !isCleanDef(d))) continue;
    const reads = readSites.get(n) ?? [];
    if (!defsCoverReads(defs, reads)) continue;
    if (r.syntax === '<color>' && defs.some((d) => !hasSafeAlpha(d.rhs)) && reachesAlphaConsumer(n)) continue;
    const maxOpUs = Math.max(...defs.map((d) => d.opUs ?? exprOpCostUs(d.rhs)));
    eligible.push({
      name: n,
      syntax: r.syntax,
      defs,
      maxRhs: Math.max(...defs.map((d) => d.rhs.length)),
      maxOpUs,
      totalReads: reads.reduce((s, x) => s + x.count, 0),
      tier: propTier.get(n) ?? 0,
    });
  }

  const sinkWork = (dag) => {
    let tot = 0;
    for (const [n, e] of dag.sizes) if (activeTyped.has(n) || !isPrivate(n) || !allDefs.has(n)) tot += e;
    return tot;
  };
  let cur = evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget);
  let curSinkWork = sinkWork(cur);
  eligible.sort((a, b) => {
    const fa = a.totalReads <= 1 ? 0 : 1, fb = b.totalReads <= 1 ? 0 : 1;
    if (fa !== fb) return fa - fb;
    if (a.tier !== b.tier) return a.tier - b.tier;
    const ua = Math.max(0, a.totalReads - 1) * a.maxOpUs, ub = Math.max(0, b.totalReads - 1) * b.maxOpUs;
    return ua - ub || a.maxRhs - b.maxRhs || a.name.localeCompare(b.name);
  });

  const demoted = [];
  for (const c of eligible) {
    // Re-check alpha safety dynamically against the current activeTyped / safeAlphaVars set.
    const alphaProven = c.syntax !== '<color>' || c.defs.every((d) => hasSafeAlpha(d.rhs));
    if (!alphaProven && reachesAlphaConsumer(c.name)) continue;
    activeTyped.delete(c.name);
    const next = evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget);
    const dupWork = Math.max(0, c.totalReads - 1) * next.sizeOf(c.name, true);
    const dupCostUs = Math.max(0, c.totalReads - 1) * next.costOf(c.name, true);
    const nextSinkWork = sinkWork(next);
    const isFan1 = c.totalReads <= 1;
    const atCeil = atBankCeiling(c.name);
    const dupLim = isFan1 ? Infinity : (atCeil ? maxDupBytes : 0);
    const usLim = isFan1 ? Infinity : (atCeil ? maxDupUs : 1.5);
    let ok = isFan1 || (dupWork <= dupLim && dupCostUs <= usLim && (nextSinkWork - curSinkWork) <= dupLim);
    if (ok) for (const [n, e] of next.sizes) if (e > (cur.sizes.get(n) ?? 0) && e > varBudget) { ok = false; break; }
    if (ok) for (const [n, d] of next.depths) if (d > (cur.depths.get(n) ?? 0) && d > calcDepthBudget) { ok = false; break; }
    if (ok) for (const [n, cd] of next.colorDepths) if (cd > (cur.colorDepths.get(n) ?? 0) && cd > colorFromDepthBudget) { ok = false; break; }
    if (ok) {
      cur = next; curSinkWork = nextSinkWork; decUnitSlot(c.name); demoted.push(c.name);
      if (alphaProven && c.syntax === '<color>') safeAlphaVars.add(c.name);
      for (const node of reg.get(c.name).nodes) node.remove();
    } else {
      activeTyped.add(c.name);
    }
  }
  return {
    css: root.toString(),
    demoted,
    stats: { beforeProps, afterProps: beforeProps - demoted.length, worstVarBytes: cur.maxE, worstCalcDepth: cur.maxD, worstColorFromDepth: cur.maxC },
  };
}

// Measured 3-engine barrier promotion: promotes heavy fan-out >= 2 unregistered standalone <color> locals into
// inherits:false @property <color> barriers when doing so eliminates >= minWastedUs of recomputation in WebKit/Chrome.
// When freeBankOnly is true, only promotes inside parts strictly below their output bank's <color> slot ceiling
// (adding ZERO @property declarations to the banked bundle!).
const STANDALONE_COLOR_RE = /^(?:color|oklab|oklch|lab|lch|hsl|hwb|color-mix|contrast-color)\(/i;
const FREE_CHANNEL_RE = /(?:^|[^a-zA-Z0-9_-])(?:r|g|b|l|a|c|h|s|w|x|y|z|alpha)(?![a-zA-Z0-9_-])/;

// Verify `rhs` is a standalone <color> expression with NO free relative-color channel keywords leaked from an outer
// `fn(from ...)` scope. Outer alpha safety is checked separately by `hasSafeAlpha(rhs) || !reachesAlphaConsumer(n)`.
function isStandaloneOpaqueColorExpr(rhs, { allowInnerAlpha = false } = {}) {
  const t = rhs.trim();
  if (!STANDALONE_COLOR_RE.test(t) || closeAt(t, t.indexOf('(')) !== t.length - 1) return false;
  if (/\bcurrentcolor\b|\bif\s*\(|--gamut-[1-6]\b/i.test(t)) return false;
  if (!allowInnerAlpha && /\/\s*(?:alpha|calc\()|\b[rgbxyz]\s*\*\s*[rgbxyz]\b|\/\s*[rgbxyz]\b/i.test(t)) return false;
  // Walk text, skipping inside `fn(from ...)` relative-color scopes where channel keywords are bound locally.
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const rest = t.slice(i);
    const m = /^(?:color|oklab|oklch|lab|lch|hsl|hwb|rgb|rgba|hsla)\(\s*from\b/i.exec(rest);
    if (m) {
      const open = i + rest.indexOf('(');
      const end = closeAt(t, open);
      if (end < 0) return false;
      // Still check the origin expression inside `fn(from <origin> ...)` only if it's plain var/color
      i = end;
      continue;
    }
    out += t[i];
  }
  // Remove known safe keywords (in, srgb, srgb-linear, oklab, oklch, display-p3, color-mix, xyz-d65, etc.) and var(--*)
  const cleaned = out
    .replace(/var\(\s*--[\w-]+\s*(?:,[^)]*)?\)/g, ' ')
    .replace(/\b(?:color-mix|contrast-color|color|in|srgb-linear|srgb|display-p3-linear|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz-d65|xyz-d50|xyz|oklab|oklch|lab|lch|hsl|hwb|rgb|rgba|hsla|shorter|longer|increasing|decreasing|hue|black|white|transparent|none)\b/gi, ' ');
  return !FREE_CHANNEL_RE.test(cleaned);
}

export function promoteHotBarriers(css, {
  minWastedUs = 25,
  maxPromote = 16,
  freeBankOnly = true,
  isPrivate = (n) => n.startsWith('--gamut--'),
  groups = null,
  skip = null,
} = {}) {
  const root = typeof css === 'string' ? postcss.parse(css) : css;
  const { reg, allDefs, stdDecls, readSites } = collectBarrierModel(root, { isPrivate, isPinnedByCaller: () => false });
  const activeTyped = new Set([...reg.entries()].filter(([, r]) => r.syntax && r.syntax !== '*').map(([n]) => n));
  const defsCoverReads = makeBarrierDominance();
  const { hasSafeAlpha, reachesAlphaConsumer } = makeBarrierSafety(allDefs, readSites, activeTyped, isPrivate);

  // Track existing <color> slots per (bankKey, unit) so freeBankOnly adds 0 bundle @property declarations.
  const bankCeiling = new Map();
  const unitSlots = new Map();
  const unitOfProp = new Map();
  if (groups) {
    const partNames = Object.keys(groups).sort((a, b) => b.length - a.length);
    const partRe = partNames.length ? new RegExp(`\\.(${partNames.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g') : null;
    const findUnit = (n) => {
      if (!partRe) return null;
      const units = new Set();
      let bk = null;
      for (const d of allDefs.get(n) ?? []) {
        for (const m of d.ctx.sel.matchAll(partRe)) {
          const g = groups[m[1]];
          const [b, u] = Array.isArray(g) ? g : [g, m[1]];
          bk = b;
          units.add(u);
        }
      }
      return units.size === 1 && bk ? [bk, [...units][0]] : null;
    };
    for (const [n, r] of reg) {
      if (r.syntax !== '<color>' || r.inherits || r.initial !== 'transparent') continue;
      const u = findUnit(n);
      if (!u) continue;
      const k = `${u[0]}|${u[1]}`;
      unitSlots.set(k, (unitSlots.get(k) ?? 0) + 1);
      bankCeiling.set(u[0], Math.max(bankCeiling.get(u[0]) ?? 0, unitSlots.get(k)));
    }
    for (const n of allDefs.keys()) {
      if (reg.has(n) || !isPrivate(n)) continue;
      const u = findUnit(n);
      if (u) unitOfProp.set(n, u);
    }
  }

  const HIGH_DYN_RE = /\b[rgbxyz]\s*\*\s*[rgbxyz]\b|\/\s*[rgbxyz]\b/i;
  const hdrMemo = new Map();
  const hasHighDynRange = (n, seen = new Set()) => {
    if (hdrMemo.has(n)) return hdrMemo.get(n);
    if (seen.has(n)) return false;
    seen.add(n);
    let hit = false;
    for (const d of allDefs.get(n) ?? []) {
      if (HIGH_DYN_RE.test(d.rhs) || d.refs.some((r) => hasHighDynRange(r, seen))) { hit = true; break; }
    }
    seen.delete(n);
    hdrMemo.set(n, hit);
    return hit;
  };

  const dag = evalBarrierDag(allDefs, stdDecls, activeTyped, 52000, 50, 60);
  const cands = [];
  for (const [n, defs] of allDefs) {
    if (reg.has(n) || !isPrivate(n) || defs.length !== 1 || (skip && skip(n))) continue;
    const reads = readSites.get(n) ?? [];
    const totalReads = reads.reduce((s, x) => s + x.count, 0);
    if (totalReads < 2) continue;
    if (!defsCoverReads(defs, reads)) continue;
    if (!isStandaloneOpaqueColorExpr(defs[0].rhs) || hasHighDynRange(n)) continue;
    // Verify every read uses var(--n) or anti-inline var(--n, 0) as a complete <color>, never partial tokens.
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const colorPosRe = new RegExp(`(?:\\bfrom\\s+|,\\s*)var\\(\\s*${esc}(?:\\s*,\\s*0)?\\s*\\)`);
    if (!reads.every((rd) => colorPosRe.test(rd.readerRhs))) continue;
    if (!hasSafeAlpha(defs[0].rhs) && reachesAlphaConsumer(n)) continue;
    const costUs = dag.costOf(n, true);
    const wastedUs = (totalReads - 1) * costUs - 0.6;
    if (wastedUs < minWastedUs) continue;
    const u = unitOfProp.get(n) ?? null;
    cands.push({ name: n, totalReads, costUs, wastedUs, unit: u });
  }
  cands.sort((a, b) => b.wastedUs - a.wastedUs || a.name.localeCompare(b.name));

  const promoted = [];
  for (const c of cands) {
    if (promoted.length >= maxPromote) break;
    if (freeBankOnly) {
      if (!c.unit) continue;
      const [bk, u] = c.unit;
      const curSlots = unitSlots.get(`${bk}|${u}`) ?? 0;
      const ceil = bankCeiling.get(bk) ?? 0;
      if (curSlots >= ceil) continue;
      unitSlots.set(`${bk}|${u}`, curSlots + 1);
    }
    // Strip any anti-inline `,0` fallback on promoted <color> reads so WebKit never drops var(--typed-color, 0).
    const fbRe = new RegExp(`var\\(\\s*${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*,\\s*0\\s*\\)`, 'g');
    root.walkDecls((d) => { if (d.value.includes(c.name)) d.value = d.value.replace(fbRe, `var(${c.name})`); });
    const at = postcss.atRule({ name: 'property', params: c.name, raws: { before: '', between: ' ', after: ' ' } });
    at.append(postcss.decl({ prop: 'syntax', value: "'<color>'", raws: { before: ' ', between: ': ' } }));
    at.append(postcss.decl({ prop: 'inherits', value: 'false', raws: { before: ' ', between: ': ' } }));
    at.append(postcss.decl({ prop: 'initial-value', value: 'transparent', raws: { before: ' ', between: ': ' } }));
    root.prepend(at);
    promoted.push({ name: c.name, uses: c.totalReads, wastedUs: +c.wastedUs.toFixed(1) });
  }
  return { css: root.toString(), promoted };
}

const COLOR_CSE_HEAD_RE = /(?<![\w-])(color|oklab|oklch|lab|lch|hsl|hwb|color-mix)\(/gi;
const HIGH_DYN_RANGE_RE = /\b[rgbxyz]\s*\*\s*[rgbxyz]\b|\/\s*[rgbxyz]\b/i;
const SAFE_COLOR_FB_RE = /^(?:0|red|black|white|transparent|#[0-9a-f]{3,8}|(?:color|rgb|rgba|hsl|hsla|oklab|oklch|lab|lch)\([^)]*\))$/i;

function buildMultiUnitBankTracker(reg, allDefs, readSites, groups) {
  const bankUnits = new Map();
  const unitSlotCounts = new Map();
  const propMeta = new Map(); // prop -> { bank, units: Set<string> }
  const partNames = groups ? Object.keys(groups).sort((a, b) => b.length - a.length) : [];
  const partRe = partNames.length
    ? new RegExp(`\\.(${partNames.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g')
    : null;
  if (groups) {
    for (const v of Object.values(groups)) {
      const [bk, u] = Array.isArray(v) ? v : [v, v];
      if (!bankUnits.has(bk)) bankUnits.set(bk, new Set());
      bankUnits.get(bk).add(u);
    }
  }
  const bankUnitsOfSelector = (sel) => {
    if (!partRe || !sel) return null;
    const banks = new Set(), units = new Set();
    for (const m of sel.matchAll(partRe)) {
      const g = groups[m[1]];
      const [bk, u] = Array.isArray(g) ? g : [g, m[1]];
      banks.add(bk);
      units.add(u);
    }
    return banks.size === 1 && units.size > 0 ? { bank: [...banks][0], units } : null;
  };
  const findPropBankUnits = (n) => {
    if (!partRe) return null;
    const banks = new Set(), units = new Set();
    let seenAny = false;
    for (const d of allDefs.get(n) ?? []) {
      const bu = bankUnitsOfSelector(d.ctx.sel);
      if (!bu) return null;
      seenAny = true;
      banks.add(bu.bank);
      for (const u of bu.units) units.add(u);
    }
    for (const rd of readSites.get(n) ?? []) {
      const bu = bankUnitsOfSelector(rd.ctx.sel);
      if (!bu) return null;
      seenAny = true;
      banks.add(bu.bank);
      for (const u of bu.units) units.add(u);
    }
    return seenAny && banks.size === 1 && units.size > 0 ? { bank: [...banks][0], units } : null;
  };
  const slotKey = (bank, syn, ini) => `${bank}|${syn}|${ini}`;
  const incUnits = (units, bank, syn, ini) => {
    const sk = slotKey(bank, syn, ini);
    if (!unitSlotCounts.has(sk)) unitSlotCounts.set(sk, new Map());
    const um = unitSlotCounts.get(sk);
    for (const u of units) um.set(u, (um.get(u) ?? 0) + 1);
  };
  const decUnits = (units, bank, syn, ini) => {
    const sk = slotKey(bank, syn, ini);
    const um = unitSlotCounts.get(sk);
    if (!um) return;
    for (const u of units) um.set(u, Math.max(0, (um.get(u) ?? 0) - 1));
  };
  for (const [n, r] of reg) {
    if (r.inherits || !r.syntax || !r.initial) continue;
    const bu = findPropBankUnits(n);
    if (!bu) continue;
    propMeta.set(n, bu);
    incUnits(bu.units, bu.bank, r.syntax, r.initial);
  }
  for (const n of allDefs.keys()) {
    if (propMeta.has(n)) continue;
    const bu = findPropBankUnits(n);
    if (bu) propMeta.set(n, bu);
  }
  const ceilingOf = (bank, syn, ini) => {
    const um = unitSlotCounts.get(slotKey(bank, syn, ini));
    if (!um || !um.size) return 0;
    let mx = 0;
    for (const c of um.values()) if (c > mx) mx = c;
    return mx;
  };
  const maxUnitCount = (units, bank, syn, ini) => {
    const um = unitSlotCounts.get(slotKey(bank, syn, ini));
    if (!um) return 0;
    let mx = 0;
    for (const u of units) { const c = um.get(u) ?? 0; if (c > mx) mx = c; }
    return mx;
  };
  const isFreeToAdd = (units, bank, syn, ini) => {
    const ceil = ceilingOf(bank, syn, ini);
    if (ceil <= 0) return false;
    return maxUnitCount(units, bank, syn, ini) < ceil;
  };
  const atCeiling = (n, syn, ini) => {
    const pm = propMeta.get(n);
    if (!pm) return true;
    const ceil = ceilingOf(pm.bank, syn, ini);
    if (ceil <= 0) return true;
    return maxUnitCount(pm.units, pm.bank, syn, ini) >= ceil;
  };
  const soleCeiling = (n, syn, ini) => {
    const pm = propMeta.get(n);
    if (!pm) return true;
    if ((bankUnits.get(pm.bank)?.size ?? 0) <= 1) return true;
    const um = unitSlotCounts.get(slotKey(pm.bank, syn, ini));
    if (!um) return true;
    const myMax = maxUnitCount(pm.units, pm.bank, syn, ini);
    let otherMax = 0;
    for (const [u, c] of um) if (!pm.units.has(u) && c > otherMax) otherMax = c;
    return myMax > otherMax;
  };
  return { propMeta, bankUnitsOfSelector, ceilingOf, maxUnitCount, isFreeToAdd, atCeiling, soleCeiling, incUnits, decUnits };
}

function isPureColorVarUsage(reads, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const varRe = new RegExp(`var\\(\\s*${esc}(?:\\s*,\\s*([^)]*))?\\s*\\)`, 'g');
  for (const rd of reads) {
    const s = rd.readerRhs;
    let hits = 0;
    for (const m of s.matchAll(varRe)) {
      hits++;
      const fb = m[1]?.trim();
      if (fb !== undefined && !SAFE_COLOR_FB_RE.test(fb)) return false;
      const before = s.slice(0, m.index).trimEnd();
      const wholeRhs = m.index === 0 && m[0].length === s.trim().length;
      const okPos = wholeRhs
        || /\bfrom$/i.test(before)
        || /,$/.test(before)
        || /contrast-color\($/i.test(before);
      if (!okPos) return false;
    }
    if (!hits) return false;
  }
  return true;
}

function stripPromotedColorFallbacks(root, name, stripValidColorFb = true) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numFbRe = new RegExp(`var\\(\\s*${esc}\\s*,\\s*-?(?:\\d+\\.?\\d*|\\.\\d+)\\s*\\)`, 'g');
  const anySafeFbRe = new RegExp(`var\\(\\s*${esc}\\s*,\\s*([^)]+)\\)`, 'g');
  root.walkDecls((d) => {
    if (!d.value.includes(name)) return;
    d.value = d.value.replace(numFbRe, `var(${name})`);
    if (stripValidColorFb) {
      d.value = d.value.replace(anySafeFbRe, (m0, fb) => (SAFE_COLOR_FB_RE.test(fb.trim()) ? `var(${name})` : m0));
    }
  });
}

// Public properties whose invalid values must propagate IACVT (FL5) rather than coerce through a <color> barrier.
const FL5_SENSITIVE_PUB_RE = /^--gamut-(?:in|bg|fg|peer|brand|hk-ref|de-[ab]|equal-[ab]|cvd|light|dark|try-\d|\d|c\d|seed|gradient-|ratio|rel|tone|pct-|at-|t$|wl|headroom|h[12]|alpha-value|temp|pq-signal|okhsl-|okhsv-|cmyk-|rec2100-|jzazbz-|jzczhz-|ictcp-|hct-|c2k-|space|target|method|press|step|chroma-scale)/;

function makePublicTaintChecker(allDefs, activeTyped, isPrivate) {
  const tainted = new Set();
  const exprHasRawPubTaint = (rhs) => {
    if (/\bcurrentcolor\b|\bif\s*\(/i.test(rhs)) return true;
    for (const m of rhs.matchAll(/var\(\s*(--[\w-]+)/g)) {
      const ref = m[1];
      if (isPrivate(ref) || activeTyped.has(ref)) continue;
      // Optional numeric- or whitepoint-defaulted tuning knobs (e.g. --gamut-gcr, --gamut-from/--gamut-to) are safe;
      // primary color inputs and FL5-checked numeric inputs always taint.
      if (FL5_SENSITIVE_PUB_RE.test(ref)) return true;
      const open = m.index + 3;
      const end = closeAt(rhs, open);
      const inner = end > open ? rhs.slice(m.index + m[0].length, end) : '';
      if (!inner || !/^\s*,\s*(?:-?(?:\d+\.?\d*|\.\d+)|color\([^)]*\))\s*$/.test(inner)) return true;
    }
    return false;
  };
  const recompute = () => {
    tainted.clear();
    for (const [n, ds] of allDefs) {
      if (activeTyped.has(n)) continue;
      if (ds.some((d) => exprHasRawPubTaint(d.rhs))) tainted.add(n);
    }
    for (let changed = true; changed;) {
      changed = false;
      for (const [n, ds] of allDefs) {
        if (activeTyped.has(n) || tainted.has(n)) continue;
        if (ds.some((d) => d.refs.some((r) => !activeTyped.has(r) && tainted.has(r)))) {
          tainted.add(n);
          changed = true;
        }
      }
    }
  };
  recompute();
  const exprTainted = (expr) => {
    if (exprHasRawPubTaint(expr)) return true;
    for (const m of expr.matchAll(/var\(\s*(--[\w-]+)/g)) {
      const r = m[1];
      if (activeTyped.has(r)) continue;
      if (tainted.has(r)) return true;
    }
    return false;
  };
  return { tainted, recompute, exprTainted };
}

function evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate) {
  const memo = new Map(), vis = new Set();
  const termsOf = (n, isRoot = false) => {
    if (!isRoot && activeTyped.has(n)) return 1;
    if (!isRoot && memo.has(n)) return memo.get(n);
    const ds = allDefs.get(n);
    if (!ds || !ds.length || vis.has(n)) return 0;
    vis.add(n);
    let mx = 0;
    for (const d of ds) {
      let t = d.terms ?? (d.terms = exprTermCount(d.rhs));
      for (const r of d.refs) t += termsOf(r, false);
      if (t > mx) mx = t;
    }
    vis.delete(n);
    if (!isRoot) memo.set(n, mx);
    return mx;
  };
  let totalTerms = 0;
  for (const [n, ds] of allDefs) {
    if (!activeTyped.has(n) && isPrivate(n)) continue;
    for (const d of ds) {
      let t = d.terms ?? (d.terms = exprTermCount(d.rhs));
      for (const r of d.refs) t += termsOf(r, false);
      totalTerms += t;
    }
  }
  for (const sd of stdDecls) {
    let t = sd.terms ?? (sd.terms = exprTermCount(sd.rhs));
    for (const r of sd.refs) t += termsOf(r, false);
    totalTerms += t;
  }
  return { totalTerms, termsOf };
}

function makeDynamicEvalCounter(allDefs, stdDecls, activeTyped, isPrivate) {
  const readers = new Map();
  const addEdges = (owner, refs) => {
    for (const r of refs) {
      if (!readers.has(r)) readers.set(r, []);
      readers.get(r).push(owner);
    }
  };
  for (const [n, ds] of allDefs) for (const d of ds) addEdges(n, d.refs);
  for (const sd of stdDecls) addEdges(sd.key, sd.refs);
  const memo = new Map(), vis = new Set();
  const countOf = (n) => {
    if (activeTyped.has(n) || !isPrivate(n) || n.startsWith('@std:')) return 1;
    if (memo.has(n)) return memo.get(n);
    if (vis.has(n)) return 1;
    vis.add(n);
    let c = 0;
    for (const owner of readers.get(n) ?? []) c += countOf(owner);
    vis.delete(n);
    memo.set(n, c);
    return c;
  };
  const readCountOf = (n) => {
    let c = 0;
    for (const owner of readers.get(n) ?? []) c += countOf(owner);
    return c;
  };
  return { countOf, readCountOf };
}

// Hoist repeated identical standalone <color> sub-expressions inside single-bank rules into free bank slots (0 extra @property).
export function hoistUnnamedColorCse(css, {
  minCseTerms = 32,
  maxCse = 24,
  minExprLen = 36,
  allowUpToCap = false,
  bankCaps = null,
  isPrivate = (n) => n.startsWith('--gamut--'),
  groups = null,
  skipCse = null,
  csePrefix = '--gamut--cse',
  _ctx = null,
} = {}) {
  const root = _ctx ? _ctx.root : (typeof css === 'string' ? postcss.parse(css) : css);
  const model = _ctx ? _ctx.model : collectBarrierModel(root, { isPrivate, isPinnedByCaller: () => false });
  const { reg, allDefs, stdDecls, readSites } = model;
  const activeTyped = _ctx ? _ctx.activeTyped : new Set([...reg.entries()].filter(([, r]) => r.syntax && r.syntax !== '*').map(([n]) => n));
  const tracker = _ctx ? _ctx.tracker : buildMultiUnitBankTracker(reg, allDefs, readSites, groups);
  const safety = _ctx ? _ctx.safety : makeBarrierSafety(allDefs, readSites, activeTyped, isPrivate, makeBarrierDominance());
  const pubTaint = _ctx ? _ctx.pubTaint : makePublicTaintChecker(allDefs, activeTyped, isPrivate);

  const hdrMemo = new Map();
  const hasHdrVar = (n, seen = new Set()) => {
    if (hdrMemo.has(n)) return hdrMemo.get(n);
    if (seen.has(n)) return false;
    seen.add(n);
    let hit = false;
    for (const d of allDefs.get(n) ?? []) {
      if (HIGH_DYN_RANGE_RE.test(d.rhs) || d.refs.some((r) => !activeTyped.has(r) && hasHdrVar(r, seen))) { hit = true; break; }
    }
    seen.delete(n);
    hdrMemo.set(n, hit);
    return hit;
  };
  const exprHasHdr = (expr) => {
    if (HIGH_DYN_RANGE_RE.test(expr)) return true;
    for (const m of expr.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (!activeTyped.has(m[1]) && hasHdrVar(m[1])) return true;
    }
    return false;
  };

  const existingNames = new Set([...root.toString().matchAll(/--[\w-]+/g)].map((m) => m[0]));
  let cseId = 0;
  const nextCseName = () => {
    let nm;
    do { nm = `${csePrefix}${cseId++}`; } while (existingNames.has(nm));
    existingNames.add(nm);
    return nm;
  };

  const canAddCseSlot = (bu) => {
    if (tracker.isFreeToAdd(bu.units, bu.bank, '<color>', 'transparent')) return true;
    if (allowUpToCap && bankCaps?.[bu.bank]) {
      return tracker.maxUnitCount(bu.units, bu.bank, '<color>', 'transparent') < bankCaps[bu.bank];
    }
    return false;
  };

  const hoisted = [];
  for (let iter = 0; iter < maxCse; iter++) {
    const { termsOf } = evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate);
    const { countOf } = makeDynamicEvalCounter(allDefs, stdDecls, activeTyped, isPrivate);
    const expTermsOfExpr = (expr) => {
      let tot = exprTermCount(expr);
      for (const m of expr.matchAll(/var\(\s*(--[\w-]+)/g)) tot += termsOf(m[1], false);
      return tot;
    };
    let best = null;
    root.walkRules((rule) => {
      for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && (SKIP_AT.has(p.name) || p.name === 'container' || p.name === 'media')) return;
      }
      const bu = tracker.bankUnitsOfSelector(rule.selector);
      if (!bu || !canAddCseSlot(bu)) return;
      const subInfo = new Map(); // sub -> { occs, dynUses }
      const decls = [];
      rule.each((d) => {
        if (d.type !== 'decl' || d.important) return;
        decls.push(d);
        const val = d.value;
        if (val.length < minExprLen) return;
        const mult = d.prop.startsWith('--') ? countOf(d.prop) : 1;
        if (mult <= 0) return;
        for (const m of val.matchAll(COLOR_CSE_HEAD_RE)) {
          const open = m.index + m[1].length;
          const end = closeAt(val, open);
          if (end < 0) continue;
          const sub = val.slice(m.index, end + 1);
          if (sub.length < minExprLen) continue;
          if (activeTyped.has(d.prop) && sub === val.trim()) continue;
          let info = subInfo.get(sub);
          if (!info) subInfo.set(sub, info = { occs: 0, dynUses: 0 });
          info.occs++;
          info.dynUses += mult;
        }
      });
      for (const [sub, { occs, dynUses }] of subInfo) {
        if (occs < 2 || dynUses < 2) continue;
        if (!isStandaloneOpaqueColorExpr(sub, { allowInnerAlpha: true })) continue;
        if (exprHasHdr(sub)) continue;
        if (pubTaint.exprTainted(sub)) continue;
        if (!safety.hasSafeAlpha(sub)) continue;
        if (skipCse && skipCse(sub, rule.selector)) continue;
        const et = expTermsOfExpr(sub);
        const savedTerms = (dynUses - 1) * (et - 1) - 1;
        if (savedTerms < minCseTerms) continue;
        if (!best || savedTerms > best.savedTerms || (savedTerms === best.savedTerms && sub.length > best.sub.length)) {
          best = { rule, decls, bu, sub, occs, dynUses, et, savedTerms };
        }
      }
    });
    if (!best) break;
    const nm = nextCseName();
    const ref = `var(${nm})`;
    let replaced = 0;
    for (const d of best.decls) {
      if (d.value.includes(best.sub)) {
        const parts = d.value.split(best.sub);
        replaced += parts.length - 1;
        d.value = parts.join(ref);
      }
    }
    if (replaced < 2) break;
    const newDecl = postcss.decl({ prop: nm, value: best.sub, raws: { before: '\n  ', between: ': ' } });
    const firstDecl = best.rule.nodes.find((n) => n.type === 'decl');
    if (firstDecl) best.rule.insertBefore(firstDecl, newDecl);
    else best.rule.prepend(newDecl);
    const at = postcss.atRule({ name: 'property', params: nm, raws: { before: '', between: ' ', after: ' ' } });
    at.append(postcss.decl({ prop: 'syntax', value: "'<color>'", raws: { before: ' ', between: ': ' } }));
    at.append(postcss.decl({ prop: 'inherits', value: 'false', raws: { before: ' ', between: ': ' } }));
    at.append(postcss.decl({ prop: 'initial-value', value: 'transparent', raws: { before: ' ', between: ': ' } }));
    root.prepend(at);
    activeTyped.add(nm);
    tracker.incUnits(best.bu.units, best.bu.bank, '<color>', 'transparent');
    allDefs.set(nm, [{
      rhs: best.sub,
      refs: [...best.sub.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]),
      depth: mathDepthOf(best.sub),
      colorDepth: colorFromDepthOf(best.sub),
      opUs: exprOpCostUs(best.sub),
      ctx: { rule: best.rule, sel: squash(best.rule.selector), at: [], rawChain: [] },
    }]);
    hoisted.push({ name: nm, bank: best.bu.bank, uses: replaced, dynUses: best.dynUses, expTerms: best.et, savedTerms: best.savedTerms, selector: best.rule.selector.slice(0, 40) });
  }
  return { css: _ctx ? null : root.toString(), hoisted };
}

// Post-inline / post-hop unnamed-color CSE: hoists repeated identical standalone <color> sub-expressions inside
// single-bank rules directly into ALREADY-REGISTERED free fixed-ABI bank slots (--gamut--v*, --gamut--t*, --gamut--g*).
// Creates ZERO new @property registrations and preserves 100% of FL4/FL5/FL6 cross-bundle ABI invariants.
export function hoistPostInlineColorCse(root, {
  groups = null,
  minCseTerms = 18,
  maxCse = 12,
  minExprLen = 36,
  isPrivate = (n) => n.startsWith('--gamut--'),
  skipCse = null,
} = {}) {
  if (!groups) return { hoisted: [] };
  const grpObj = groups instanceof Map ? Object.fromEntries(groups) : groups;
  const partNames = Object.keys(grpObj).sort((a, b) => b.length - a.length);
  if (!partNames.length) return { hoisted: [] };
  const partRe = new RegExp(`\\.(${partNames.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g');

  // Collect already-registered fixed-ABI <color>; inherits: false; initial-value: transparent slots.
  const availSlots = { o: [], t: [], g: [] };
  const activeTyped = new Set();
  root.walkAtRules('property', (a) => {
    const n = a.params.trim(), d = {};
    a.walkDecls((x) => { d[x.prop.toLowerCase()] = x.value.trim(); });
    const syn = d.syntax?.replace(/^['"]|['"]$/g, '');
    if (syn && syn !== '*') activeTyped.add(n);
    if (syn === '<color>' && d.inherits === 'false' && d['initial-value'] === 'transparent') {
      if (/^--gamut--v\d+$/.test(n)) availSlots.o.push(n);
      else if (/^--gamut--t\d+$/.test(n)) availSlots.t.push(n);
      else if (/^--gamut--g\d+$/.test(n)) availSlots.g.push(n);
    }
  });
  for (const k of ['o', 't', 'g']) availSlots[k].sort((a, b) => Number(a.match(/\d+$/)[0]) - Number(b.match(/\d+$/)[0]));
  if (!availSlots.o.length && !availSlots.t.length && !availSlots.g.length) return { hoisted: [] };

  const model = collectBarrierModel(root, { isPrivate, isPinnedByCaller: () => false });
  const { allDefs, readSites } = model;
  const safety = makeBarrierSafety(allDefs, readSites, activeTyped, isPrivate, makeBarrierDominance());
  const pubTaint = makePublicTaintChecker(allDefs, activeTyped, isPrivate);

  const hdrMemo = new Map();
  const hasHdrVar = (n, seen = new Set()) => {
    if (hdrMemo.has(n)) return hdrMemo.get(n);
    if (seen.has(n)) return false;
    seen.add(n);
    let hit = false;
    for (const d of allDefs.get(n) ?? []) {
      if (HIGH_DYN_RANGE_RE.test(d.rhs) || d.refs.some((r) => !activeTyped.has(r) && hasHdrVar(r, seen))) { hit = true; break; }
    }
    seen.delete(n);
    hdrMemo.set(n, hit);
    return hit;
  };
  const exprHasHdr = (expr) => {
    if (HIGH_DYN_RANGE_RE.test(expr)) return true;
    for (const m of expr.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (!activeTyped.has(m[1]) && hasHdrVar(m[1])) return true;
    }
    return false;
  };

  // Track which already-registered slots each unit touches (including nested/conditional rules).
  const usedByUnit = new Map();
  const bankUnitsOfSel = (sel) => {
    if (!sel) return null;
    const banks = new Set(), units = new Set();
    for (const s of sel.split(',')) {
      if (/[\s>+~]/.test(s.trim())) return null;
      const ms = [...s.matchAll(partRe)];
      if (!ms.length) return null;
      for (const m of ms) {
        const g = grpObj[m[1]];
        const [bk, u] = Array.isArray(g) ? g : [g, m[1]];
        banks.add(bk);
        units.add(u);
      }
    }
    return banks.size === 1 && units.size > 0 ? { bank: [...banks][0], units } : null;
  };
  root.walkRules((rule) => {
    for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'atrule' && (p.name === 'keyframes' || p.name === 'function')) return;
    }
    const units = new Set();
    for (const m of rule.selector.matchAll(partRe)) {
      const g = grpObj[m[1]];
      units.add(Array.isArray(g) ? g[1] : m[1]);
    }
    if (!units.size) return;
    rule.walkDecls((d) => {
      for (const m of `${d.prop} ${d.value}`.matchAll(/--gamut--[vtg]\d+\b/g)) {
        for (const u of units) {
          if (!usedByUnit.has(u)) usedByUnit.set(u, new Set());
          usedByUnit.get(u).add(m[0]);
        }
      }
    });
  });

  const pickFreeSlot = (bu) => {
    for (const slot of availSlots[bu.bank] ?? []) {
      let clash = false;
      for (const u of bu.units) if (usedByUnit.get(u)?.has(slot)) { clash = true; break; }
      if (!clash) return slot;
    }
    return null;
  };

  const hoisted = [];
  for (let iter = 0; iter < maxCse; iter++) {
    let best = null;
    root.walkRules((rule) => {
      for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && (SKIP_AT.has(p.name) || p.name === 'container' || p.name === 'media')) return;
      }
      const bu = bankUnitsOfSel(rule.selector);
      if (!bu) return;
      const slot = pickFreeSlot(bu);
      if (!slot) return;
      const subCount = new Map();
      const decls = [];
      rule.each((d) => {
        if (d.type !== 'decl' || d.important) return;
        decls.push(d);
        const val = d.value;
        if (val.length < minExprLen) return;
        for (const m of val.matchAll(COLOR_CSE_HEAD_RE)) {
          const open = m.index + m[1].length;
          const end = closeAt(val, open);
          if (end < 0) continue;
          const sub = val.slice(m.index, end + 1);
          if (sub.length < minExprLen) continue;
          if (activeTyped.has(d.prop) && sub === val.trim()) continue;
          subCount.set(sub, (subCount.get(sub) ?? 0) + 1);
        }
      });
      for (const [sub, occs] of subCount) {
        if (occs < 2) continue;
        // Require net raw byte reduction too so CSE also helps compression.
        if ((occs - 1) * sub.length <= occs * (slot.length + 5) + slot.length + 2) continue;
        if (!isStandaloneOpaqueColorExpr(sub, { allowInnerAlpha: true })) continue;
        if (exprHasHdr(sub)) continue;
        if (pubTaint.exprTainted(sub)) continue;
        if (!safety.hasSafeAlpha(sub)) continue;
        if (skipCse && skipCse(sub, rule.selector)) continue;
        const terms = exprTermCount(sub);
        const savedTerms = (occs - 1) * (terms - 1) - 1;
        if (savedTerms < minCseTerms) continue;
        if (!best || savedTerms > best.savedTerms || (savedTerms === best.savedTerms && sub.length > best.sub.length)) {
          best = { rule, decls, bu, slot, sub, occs, terms, savedTerms };
        }
      }
    });
    if (!best) break;
    const ref = `var(${best.slot})`;
    let replaced = 0;
    for (const d of best.decls) {
      if (d.value.includes(best.sub)) {
        const parts = d.value.split(best.sub);
        replaced += parts.length - 1;
        d.value = parts.join(ref);
      }
    }
    if (replaced < 2) break;
    const newDecl = postcss.decl({ prop: best.slot, value: best.sub, raws: { before: '', between: ':' } });
    const firstDecl = best.rule.nodes.find((n) => n.type === 'decl');
    if (firstDecl) best.rule.insertBefore(firstDecl, newDecl);
    else best.rule.prepend(newDecl);
    for (const u of best.bu.units) {
      if (!usedByUnit.has(u)) usedByUnit.set(u, new Set());
      usedByUnit.get(u).add(best.slot);
    }
    hoisted.push({ slot: best.slot, bank: best.bu.bank, uses: replaced, terms: best.terms, savedTerms: best.savedTerms, selector: best.rule.selector.slice(0, 40) });
  }
  return { hoisted };
}

// Unified whole-bundle cost-driven evaluate-once register scheduler + automatic Unnamed-Color CSE:
//   Uses exact whole-DAG `totalSinkTerms` deltas (accounting for transitive unregistered macro fan-out!):
//   Phase 1 (Demote): removes fan-out <= 1 barriers unconditionally when safe; preserves off-ceiling fan-out >= 2
//     barriers (free slots are never wasted); trims low-ROI ceiling-setting barriers above `bankCaps` priced by
//     exact whole-DAG evaluated calc terms delta (under WebKit 52 KB var(), Firefox 50 calc() & 60 color(from) caps).
//   Phase 2 (Promote & Swap): promotes high-ROI unregistered standalone <color> locals (single- or multi-unit same-bank)
//     into free bank slots (0 extra @property), safely stripping `,0` anti-inline numeric fallbacks, or performs 1-for-1
//     ceiling swaps when an unregistered candidate saves >= swapRatio x the weakest demotable barrier in the same unit.
//   Phase 3 (Unnamed-Color CSE): hoists repeated identical standalone <color> sub-expressions into free bank slots.
export function scheduleBarriers(css, {
  varBudget = 52000,
  calcDepthBudget = 50,
  colorFromDepthBudget = 60,
  minKeepFreeTerms = 2,
  maxDemoteCeilingTerms = 24,
  bankCaps = null,
  maxDemoteCapTerms = 145,
  minPromoteTerms = 30,
  maxPromote = 24,
  allowUpToCap = false,
  allowSwap = true,
  swapRatio = 1.5,
  minSwapGainTerms = 40,
  enableCse = true,
  minCseTerms = 32,
  maxCse = 24,
  isPrivate = (n) => n.startsWith('--gamut--'),
  pin = null,
  allowTaintedDemote = null,
  skipPromote = null,
  skipCse = null,
  groups = null,
} = {}) {
  const root = typeof css === 'string' ? postcss.parse(css) : css;
  const isPinnedByCaller = typeof pin === 'function' ? pin : (n) => Boolean(pin?.has?.(n));
  const model = collectBarrierModel(root, { isPrivate, isPinnedByCaller });
  const { reg, pinned, allDefs, stdDecls, readSites } = model;
  const beforeProps = reg.size;
  const activeTyped = new Set([...reg.entries()].filter(([, r]) => r.syntax && r.syntax !== '*').map(([n]) => n));
  const defsCoverReads = makeBarrierDominance();
  const safety = makeBarrierSafety(allDefs, readSites, activeTyped, isPrivate, defsCoverReads);
  const { isCleanDef, hasSafeAlpha, safeAlphaVars, reachesAlphaConsumer } = safety;
  const tracker = buildMultiUnitBankTracker(reg, allDefs, readSites, groups);

  const canDemoteProp = (n) => {
    const r = reg.get(n);
    if (!r || pinned.has(n) || n.startsWith('--gamut--scale-')) return false;
    const defs = allDefs.get(n) ?? [];
    if (!defs.length) return false;
    const allowTaint = typeof allowTaintedDemote === 'function' ? allowTaintedDemote(n) : Boolean(allowTaintedDemote?.has?.(n));
    if (!allowTaint && defs.some((d) => !isCleanDef(d))) return false;
    const reads = readSites.get(n) ?? [];
    if (!defsCoverReads(defs, reads)) return false;
    if (r.syntax === '<color>' && defs.some((d) => !hasSafeAlpha(d.rhs)) && reachesAlphaConsumer(n)) return false;
    return true;
  };

  const budgetOk = (cur, next) => {
    for (const [n, e] of next.sizes) if (e > (cur.sizes.get(n) ?? 0) && e > varBudget) return false;
    for (const [n, d] of next.depths) if (d > (cur.depths.get(n) ?? 0) && d > calcDepthBudget) return false;
    for (const [n, cd] of next.colorDepths) if (cd > (cur.colorDepths.get(n) ?? 0) && cd > colorFromDepthBudget) return false;
    return true;
  };

  let cur = evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget);
  let curTotalTerms = evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate).totalTerms;
  const demoted = [];

  // Phase 1: Exact whole-DAG cost-driven bank-ceiling-aware demotion.
  for (;;) {
    const { readCountOf } = makeDynamicEvalCounter(allDefs, stdDecls, activeTyped, isPrivate);
    let best = null;
    for (const [n, r] of reg) {
      if (!activeTyped.has(n) || !canDemoteProp(n)) continue;
      const dynReads = readCountOf(n);
      const isFan1 = dynReads <= 1;
      const pm = tracker.propMeta.get(n);
      const onCeil = tracker.atCeiling(n, r.syntax, r.initial);
      const soleCeil = tracker.soleCeiling(n, r.syntax, r.initial);
      const ceilNow = pm ? tracker.ceilingOf(pm.bank, r.syntax, r.initial) : 0;
      const cap = pm && r.syntax === '<color>' && bankCaps ? (bankCaps[pm.bank] ?? Infinity) : Infinity;
      const overCap = onCeil && ceilNow > cap;
      const lim = isFan1
        ? Infinity
        : overCap
          ? maxDemoteCapTerms
          : soleCeil
            ? maxDemoteCeilingTerms
            : minKeepFreeTerms;
      // Fast lower-bound screen before exact whole-DAG delta evaluation
      const est = Math.max(0, dynReads - 1) * Math.max(0, cur.termsOf(n, true) - 1);
      if (!isFan1 && est > lim * 1.5) continue;
      activeTyped.delete(n);
      const exactDelta = evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate).totalTerms - curTotalTerms;
      activeTyped.add(n);
      if (exactDelta > lim) continue;
      const prio = isFan1 ? 0 : (overCap ? 1 : 2);
      if (
        !best
        || prio < best.prio
        || (prio === best.prio && exactDelta < best.exactDelta)
        || (prio === best.prio && exactDelta === best.exactDelta && n < best.name)
      ) {
        best = { name: n, r, pm, dynReads, exactDelta, prio };
      }
    }
    if (!best) break;
    activeTyped.delete(best.name);
    const next = evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget);
    if (budgetOk(cur, next)) {
      cur = next;
      curTotalTerms += best.exactDelta;
      if (best.pm) tracker.decUnits(best.pm.units, best.pm.bank, best.r.syntax, best.r.initial);
      if (best.r.syntax === '<color>' && (allDefs.get(best.name) ?? []).every((d) => hasSafeAlpha(d.rhs))) safeAlphaVars.add(best.name);
      for (const node of best.r.nodes) node.remove();
      demoted.push({ name: best.name, dynReads: best.dynReads, deltaTerms: best.exactDelta });
    } else {
      activeTyped.add(best.name);
      pinned.add(best.name);
    }
  }

  // Phase 2: Exact whole-DAG cost-driven promotion into free slots + 1-for-1 ceiling swap + safe `,0` fallback stripping.
  const pubTaint = makePublicTaintChecker(allDefs, activeTyped, isPrivate);
  const hdrMemo = new Map();
  const hasHighDynRange = (n, seen = new Set()) => {
    if (hdrMemo.has(n)) return hdrMemo.get(n);
    if (seen.has(n)) return false;
    seen.add(n);
    let hit = false;
    for (const d of allDefs.get(n) ?? []) {
      if (HIGH_DYN_RANGE_RE.test(d.rhs) || d.refs.some((r) => !activeTyped.has(r) && hasHighDynRange(r, seen))) { hit = true; break; }
    }
    seen.delete(n);
    hdrMemo.set(n, hit);
    return hit;
  };

  const selClassesOf = (sel) => new Set([...(sel || '').matchAll(/\.([a-zA-Z_-][\w-]*)/g)].map((m) => m[1]));
  // Prevent a modifier-only candidate (e.g. .soft-proof-ecg) from evicting a primary-class barrier (.soft-proof):
  // every victim rule must share at least the candidate's class specificity (so whenever victim runs, candidate runs too).
  const sameSwapScope = (candDefs, victimDefs) => {
    if (!candDefs?.length || !victimDefs?.length) return false;
    const candClsList = candDefs.map((d) => selClassesOf(d.ctx.sel));
    return victimDefs.every((vd) => {
      const vCls = selClassesOf(vd.ctx.sel);
      return candClsList.some((cCls) => {
        if (!cCls.size || !vCls.size) return false;
        for (const c of cCls) if (!vCls.has(c)) return false;
        return true;
      });
    });
  };

  const promoted = [];
  const swapped = [];
  const rejectedPromote = new Set();
  for (let step = 0; step < maxPromote; step++) {
    pubTaint.recompute();
    curTotalTerms = evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate).totalTerms;
    const { readCountOf } = makeDynamicEvalCounter(allDefs, stdDecls, activeTyped, isPrivate);
    let best = null;
    for (const [n, defs] of allDefs) {
      if (activeTyped.has(n) || reg.has(n) || !isPrivate(n) || defs.length !== 1 || rejectedPromote.has(n)) continue;
      if (skipPromote && skipPromote(n, defs[0].ctx.sel)) continue;
      const pm = tracker.propMeta.get(n);
      if (!pm) continue;
      const reads = readSites.get(n) ?? [];
      const dynReads = readCountOf(n);
      if (dynReads < 2) continue;
      if (!defsCoverReads(defs, reads)) continue;
      if (!isStandaloneOpaqueColorExpr(defs[0].rhs, { allowInnerAlpha: true }) || hasHighDynRange(n)) continue;
      if (pubTaint.exprTainted(defs[0].rhs)) continue;
      if (!isPureColorVarUsage(reads, n)) continue;
      if (!hasSafeAlpha(defs[0].rhs) && reachesAlphaConsumer(n)) continue;
      activeTyped.add(n);
      const savedTerms = curTotalTerms - evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate).totalTerms;
      activeTyped.delete(n);
      if (savedTerms < minPromoteTerms) continue;
      const free = tracker.isFreeToAdd(pm.units, pm.bank, '<color>', 'transparent')
        || (allowUpToCap && bankCaps?.[pm.bank] && tracker.maxUnitCount(pm.units, pm.bank, '<color>', 'transparent') < bankCaps[pm.bank]);
      let swapVictim = null;
      if (!free) {
        if (!allowSwap || pm.units.size !== 1) continue;
        const myUnit = [...pm.units][0];
        let worst = null;
        for (const [wn, wr] of reg) {
          if (!activeTyped.has(wn) || wr.syntax !== '<color>' || wr.initial !== 'transparent') continue;
          const wpm = tracker.propMeta.get(wn);
          if (!wpm || wpm.bank !== pm.bank || wpm.units.size !== 1 || !wpm.units.has(myUnit)) continue;
          if (!canDemoteProp(wn)) continue;
          if (!sameSwapScope(defs, allDefs.get(wn))) continue;
          activeTyped.delete(wn);
          const wDelta = evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate).totalTerms - curTotalTerms;
          activeTyped.add(wn);
          if (savedTerms < swapRatio * Math.max(1, wDelta) || savedTerms - wDelta < minSwapGainTerms) continue;
          if (!worst || wDelta < worst.deltaTerms || (wDelta === worst.deltaTerms && wn < worst.name)) {
            worst = { name: wn, r: wr, pm: wpm, deltaTerms: wDelta };
          }
        }
        if (!worst) continue;
        swapVictim = worst;
      }
      const netGain = swapVictim ? savedTerms - swapVictim.deltaTerms : savedTerms;
      if (!best || netGain > best.netGain || (netGain === best.netGain && n < best.name)) {
        best = { name: n, pm, dynReads, savedTerms, netGain, swapVictim };
      }
    }
    if (!best) break;
    if (best.swapVictim) {
      activeTyped.delete(best.swapVictim.name);
      activeTyped.add(best.name);
      const next = evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget);
      const exactNetSaved = curTotalTerms - evalTotalSinkTerms(allDefs, stdDecls, activeTyped, isPrivate).totalTerms;
      if (!budgetOk(cur, next) || exactNetSaved < minPromoteTerms) {
        activeTyped.delete(best.name);
        activeTyped.add(best.swapVictim.name);
        rejectedPromote.add(best.name);
        continue;
      }
      cur = next;
      tracker.decUnits(best.swapVictim.pm.units, best.swapVictim.pm.bank, '<color>', 'transparent');
      for (const node of best.swapVictim.r.nodes) node.remove();
      swapped.push({ out: best.swapVictim.name, outDelta: best.swapVictim.deltaTerms, in: best.name, inSaved: best.savedTerms, exactNetSaved });
    } else {
      activeTyped.add(best.name);
      cur = evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget);
    }
    stripPromotedColorFallbacks(root, best.name, true);
    const at = postcss.atRule({ name: 'property', params: best.name, raws: { before: '', between: ' ', after: ' ' } });
    at.append(postcss.decl({ prop: 'syntax', value: "'<color>'", raws: { before: ' ', between: ': ' } }));
    at.append(postcss.decl({ prop: 'inherits', value: 'false', raws: { before: ' ', between: ': ' } }));
    at.append(postcss.decl({ prop: 'initial-value', value: 'transparent', raws: { before: ' ', between: ': ' } }));
    root.prepend(at);
    tracker.incUnits(best.pm.units, best.pm.bank, '<color>', 'transparent');
    promoted.push({ name: best.name, bank: best.pm.bank, dynReads: best.dynReads, savedTerms: best.savedTerms, swapped: best.swapVictim?.name ?? null });
  }

  // Phase 3: Automatic Unnamed-Color CSE into remaining free bank slots (0 extra @property).
  let cse = [];
  if (enableCse) {
    pubTaint.recompute();
    cse = hoistUnnamedColorCse(null, {
      minCseTerms,
      maxCse,
      allowUpToCap,
      bankCaps,
      isPrivate,
      groups,
      skipCse,
      _ctx: { root, model, activeTyped, tracker, safety, pubTaint },
    }).hoisted;
  }

  const outCss = root.toString();
  const finalDag = evalBarrierDag(allDefs, stdDecls, activeTyped, varBudget, calcDepthBudget, colorFromDepthBudget);
  return {
    css: outCss,
    demoted,
    promoted,
    swapped,
    cse,
    stats: {
      beforeProps,
      afterProps: beforeProps - demoted.length - swapped.length + promoted.length + cse.length,
      worstVarBytes: finalDag.maxE,
      worstCalcDepth: finalDag.maxD,
      worstColorFromDepth: finalDag.maxC,
    },
  };
}

// Links a sheet. Returns the linked text, the rename map, the pool, the collisions the check found (none, or the
// sheet is returned unlinked) and the counts before and after.
export function linkSheet(css, { preserve = null, color = true, union = false, fold = true, minStage = 32, minGain = 12, pool = 'reuse', poolPrefix = '--gamut--g', stagePrefix = '--gamut--h', conditions = true, standard = false, exclusiveGroups = null, measure = true } = {}) {
  const model = analyzeSheet(css, { preserve, conditions, standard, exclusiveGroups });
  const { root, reg } = model;
  const statsOf = (text, parsed) => ({ ...propertyCounts(parsed), ...(measure ? measureCompression(text) : { raw: Buffer.byteLength(text, 'utf8') }) });
  const before = statsOf(css, root);
  const map = new Map(), registers = [];
  let graph = null, collisions = [];
  if (color) {
    graph = colorRegisters(model, { union });
    collisions = verifyColoring(model, graph.color, graph.unionMeta);
    if (collisions.length) return { css, map, pool: [], collisions, graph, stats: { before, after: before }, model };
    const groups = new Map();
    for (const [n, c] of graph.color) { const k = `${c.cls}#${c.color}`; if (!groups.has(k)) groups.set(k, { key: k, members: [] }); groups.get(k).members.push(n); }
    const uses = new Map(), all = new Set();
    const count = (t) => eachName(t, (n) => { all.add(n); if (graph.color.has(n)) uses.set(n, (uses.get(n) ?? 0) + 1); });
    root.walkDecls((d) => { count(d.prop); count(d.value); });
    root.walkAtRules((a) => count(a.params));
    const list = [...groups.values()].map(({ key, members }) => ({ key, members, uses: members.reduce((a, n) => a + (uses.get(n) ?? 0), 0) })).sort((a, b) => b.uses - a.uses || (a.members[0] < b.members[0] ? -1 : 1));
    const free = new Set([...all].filter((n) => !graph.color.has(n)));
    let k = 0;
    for (const g of list) {
      let name;
      if (pool === 'reuse') name = [...g.members].sort((a, b) => a.length - b.length || (uses.get(b) ?? 0) - (uses.get(a) ?? 0) || (a < b ? -1 : 1))[0];
      else do { name = `${poolPrefix}${b36(k++)}`; } while (free.has(name));
      for (const n of g.members) map.set(n, name);
      const r = reg.get(g.members[0]);
      const um = graph.unionMeta?.get(g.key);
      registers.push({ name, syntax: um ? um.syntax : r.syntax, initial: um ? um.initial : r.initial, isUnion: Boolean(um), members: g.members, uses: g.uses });
    }
    // the registrations: the pool where the first of them stood, the rest gone
    const olds = [...map.keys()].flatMap((n) => reg.get(n).nodes);
    const idx = new Map(); let i = 0; root.walk((n) => { idx.set(n, i++); });
    olds.sort((a, b) => idx.get(a) - idx.get(b));
    const anchor = olds[0];
    for (const g of registers) {
      const a = reg.get(g.members[0]).nodes[0].clone();
      a.params = a.params.replace(/--[\w-]+/, g.name);
      if (g.isUnion) {
        a.walkDecls((d) => {
          const p = d.prop.toLowerCase();
          if (p === 'syntax') d.value = `'${g.syntax}'`;
          else if (p === 'initial-value') d.value = g.initial;
        });
      }
      anchor.parent.insertBefore(anchor, a);
    }
    for (const a of olds) a.remove();
    const to = (n) => map.get(n);
    root.walkDecls((d) => { d.prop = eachName(d.prop, to); d.value = eachName(d.value, to); });
    root.walkAtRules((a) => { if (a.name !== 'property' && a.name !== 'font-face') a.params = eachName(a.params, to); });
  }
  let folded = null;
  if (fold) {
    // the fold reads the renamed sheet: its declarers and places are the tree's own
    const m2 = analyzeSheet(root, { preserve, conditions });
    folded = foldSheet(root, m2, { minStage, minGain, stagePrefix });
  }
  const text = root.toString();
  const parsedAfter = postcss.parse(text);   // the linked sheet parses
  const after = statsOf(text, parsedAfter);
  return { css: text, map, pool: registers, collisions, graph, folded, stats: { before, after }, model };
}

// Every name the docs and the registry speak of: none of them is renamed, private stem or not.
export function documentedNames(dir = fileURLToPath(existsSync(new URL('../README.md', import.meta.url)) ? new URL('..', import.meta.url) : new URL('../..', import.meta.url))) {
  const out = new Set();
  for (const f of ['README.md', 'TUTORIAL.md', 'QUIRKS.md', 'registry.mjs', 'test/data/functions.json']) {
    let t = ''; try { t = readFileSync(`${dir}/${f}`, 'utf8'); } catch { continue; }
    for (const m of t.matchAll(/--gamut-[\w-]+/g)) out.add(m[0]);
  }
  return out;
}

// What a linked sheet must keep of the one it came from: every name outside the rename map, as often as before, and
// every registration that was not pooled, word for word.
function publicSurface(css) {
  const names = new Map(), regs = new Map();
  const root = postcss.parse(css);
  const count = (t) => eachName(t, (n) => { names.set(n, (names.get(n) ?? 0) + 1); });
  root.walkDecls((d) => { count(d.prop); count(d.value); });
  root.walkAtRules((a) => { if (a.name === 'property') regs.set(a.params.trim(), a.toString()); if (a.name !== 'font-face') count(a.params); });
  return { names, regs };
}
export function surfaceDiff(before, after, map, { stagePrefix = '--gamut--h' } = {}) {
  const a = publicSurface(before), b = publicSurface(after), made = new Set(map.values()), out = [];
  for (const [n] of a.names) { if (map.has(n)) continue; if (!b.names.has(n)) out.push(`${n} is gone`); }
  for (const [n, t] of a.regs) { if (map.has(n)) continue; if (b.regs.get(n) !== t) out.push(`@property ${n} changed`); }
  for (const [n] of b.names) if (!a.names.has(n) && !made.has(n) && !n.startsWith(stagePrefix)) out.push(`${n} is new`);
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), flag = (f) => { const i = args.indexOf(f); return i < 0 ? undefined : args[i + 1]; };
  const file = args.find((a, i) => !a.startsWith('--') && !(args[i - 1] ?? '').match(/^--(out|min-stage|pool|min-gain)$/)) ?? fileURLToPath(new URL('../dist/all.css', import.meta.url));
  const css = readFileSync(file, 'utf8');
  const t0 = performance.now();
  const dupBefore = duplicateStages(css);
  const r = linkSheet(css, { preserve: documentedNames(), color: !args.includes('--no-color'), fold: !args.includes('--no-fold'), minStage: +(flag('--min-stage') ?? 32), minGain: +(flag('--min-gain') ?? 12), pool: flag('--pool') ?? 'reuse', conditions: !args.includes('--no-conditions'), standard: args.includes('--standard') });
  const dupAfter = duplicateStages(r.css);
  const { before: b, after: a } = r.stats, pct = (x, y) => `${((y - x) / x * 100).toFixed(1)}%`;
  console.log(`${file}`);
  if (r.graph) {
    console.log(`graph: ${r.graph.nodes} names, ${r.graph.edges} edges; pool ${r.pool.length} registers (a clique bound of ${r.graph.lower}); pinned ${r.model.pinned.size}`);
    console.log(`floor: ${r.model.floor} registers if no two parts ever shared an element (each descriptor's largest demand on one element), ${b.properties - r.graph.nodes + r.model.floor} @property in all`);
    for (const c of r.graph.classes.sort((x, y) => y.names - x.names).slice(0, 12)) console.log(`  ${c.descriptor.padEnd(34)} ${String(c.names).padStart(4)} names -> ${String(c.registers).padStart(3)} registers (clique ${c.clique})`);
    const why = new Map(); for (const w of r.model.pinned.values()) why.set(w, (why.get(w) ?? 0) + 1);
    for (const [w, n] of why) console.log(`  pinned ${n}: ${w}`);
  }
  if (r.folded) console.log(`fold: ${r.folded.foldedDecls} declarations folded, ${r.folded.removedRules} rules gone, ${r.folded.stages} stages read ${r.folded.stageUses} times, ${r.folded.sharedBlocks} shared blocks`);
  console.log(`@property        ${b.properties} -> ${a.properties}  (${pct(b.properties, a.properties)})`);
  console.log(`inherits: true   ${b.inheritsTrue} -> ${a.inheritsTrue}`);
  console.log(`duplicate stages ${dupBefore.stages} (${dupBefore.copies} extra copies, ${dupBefore.bytes} B) -> ${dupAfter.stages} (${dupAfter.copies}, ${dupAfter.bytes} B)   [stages of 150 B or more]`);
  console.log(`raw              ${b.raw} -> ${a.raw}  (${pct(b.raw, a.raw)})`);
  console.log(`gz9              ${b.gz9} -> ${a.gz9}  (${pct(b.gz9, a.gz9)})`);
  console.log(`br11             ${b.br11} -> ${a.br11}  (${pct(b.br11, a.br11)})`);
  const diff = surfaceDiff(css, r.css, r.map);
  console.log(`public names: ${diff.length ? diff.slice(0, 8).join('; ') : 'all kept'}; liveness collisions: ${r.collisions.length}`);
  for (const c of r.collisions.slice(0, 8)) console.log(`  ${c.a} ${c.b}: ${c.why}`);
  console.log(`${Math.round(performance.now() - t0)} ms`);
  if (flag('--out')) { writeFileSync(flag('--out'), r.css); console.log(`wrote ${flag('--out')}`); }
}
