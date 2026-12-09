// Shared @function helpers: depth-indexed typed identity evaluators (evalPool()), balanced parameter
// name extraction (extractParamNames()), AST-level @function subroutine collapsing (optimizeFnSheet()),
// canonical alpha-equivalence pooling (dedupAlphaEquivFns()), and Brotli-locality function ordering.
import { createRequire } from 'node:module';
import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { evalPool as makeEvalPool } from '../lib/fold.mjs';
import { optimizeAstAndHops } from '../vendor/v01-ast-hop-opt.mjs';

const postcss = createRequire(import.meta.url)('postcss');

// Shared pool of typed identity evaluators under gamutant's stem:
// @function --gamut--ev-<tag><d>(--x <type>: <initial>) returns <type> { result: var(--x); }
export const evalPool = () => makeEvalPool({ prefix: '--gamut--ev-' });

// Extract declared @function parameter names (ignoring var() references inside parameter default values).
export function extractParamNames(pStr) {
  const out = new Set(), open = pStr.indexOf('(');
  if (open < 0) return out;
  let d = 0, start = open + 1;
  const take = (seg) => { const m = seg.trim().match(/^(--[\w-]+)/); if (m) out.add(m[1]); };
  for (let i = open; i < pStr.length; i++) {
    const ch = pStr[i];
    if (ch === '(') d++;
    else if (ch === ')') { d--; if (d === 0) { take(pStr.slice(start, i)); break; } }
    else if (ch === ',' && d === 1) { take(pStr.slice(start, i)); start = i + 1; }
  }
  return out;
}

// ---- Low-level balanced token & AST helpers ----

const fnNameOf = (at) => at.params.match(/^(--[\w-]+)/)?.[1] ?? '';

function findClose(s, openIdx) {
  let d = 1;
  for (let i = openIdx + 1; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')') { d--; if (d === 0) return i; }
  }
  return -1;
}

function splitTopLevel(s, sep = ',') {
  const out = [];
  let d = 0, st = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') d++;
    else if (c === ')') d--;
    else if (d === 0 && c === sep) { out.push(s.slice(st, i)); st = i + 1; }
  }
  out.push(s.slice(st));
  return out;
}

function makeFnRule(name, params, resultExpr, { returnType = null, decls = [], containers = [] } = {}) {
  const ret = returnType ? ` returns ${returnType}` : '';
  const at = postcss.atRule({ name: 'function', params: `${name}(${params.join(',')})${ret}`, raws: { before: '\n', between: '', after: '' } });
  for (const [prop, value] of decls) at.append(postcss.decl({ prop, value }));
  for (const [cond, cDecls] of containers) {
    const c = postcss.atRule({ name: 'container', params: cond, raws: { before: '\n', between: '', after: '' } });
    for (const [prop, value] of cDecls) c.append(postcss.decl({ prop, value }));
    at.append(c);
  }
  at.append(postcss.decl({ prop: 'result', value: resultExpr }));
  return at;
}

function emitTrampolines(anchor, baseName, params, count, { returnType = null } = {}) {
  const bare = params.map((p) => p.match(/^(--[\w-]+)/)[1]);
  const fwd = bare.map((p) => `var(${p})`).join(',');
  for (let i = 1; i <= count; i++) {
    anchor.before(makeFnRule(`${baseName}${i}`, params, `${baseName}(${fwd})`, { returnType }));
  }
}

function fnMap(root) {
  const m = new Map();
  root.walkAtRules('function', (a) => m.set(fnNameOf(a), a));
  return m;
}

function walkFnTexts(fnRule, visit) {
  const name = fnNameOf(fnRule);
  const tail = fnRule.params.slice(name.length);
  const nextTail = visit(tail, { kind: 'params', node: fnRule });
  if (typeof nextTail === 'string' && nextTail !== tail) fnRule.params = name + nextTail;
  fnRule.walkDecls((d) => {
    const next = visit(d.value, { kind: 'decl', node: d, prop: d.prop });
    if (typeof next === 'string' && next !== d.value) d.value = next;
  });
}

function collectFreeAcross(root) {
  const freeAcross = new Set();
  root.walkAtRules('function', (a) => {
    const bound = extractParamNames(a.params);
    a.walkDecls((d) => { if (d.prop.startsWith('--')) bound.add(d.prop); });
    const scan = (txt) => {
      for (const m of txt.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)) {
        if (!bound.has(m[1])) freeAcross.add(m[1]);
      }
    };
    scan(a.params.slice(fnNameOf(a).length));
    a.walkDecls((d) => scan(d.value));
  });
  return freeAcross;
}

function rewriteCalls(s, callName, fn) {
  let out = '', i = 0;
  const needle = `${callName}(`;
  while (i < s.length) {
    const j = s.indexOf(needle, i);
    if (j < 0) { out += s.slice(i); break; }
    if (j > 0 && /[\w-]/.test(s[j - 1])) { out += s.slice(i, j + needle.length); i = j + needle.length; continue; }
    const close = findClose(s, j + callName.length);
    if (close < 0) { out += s.slice(i); break; }
    const inner = s.slice(j + needle.length, close);
    const full = s.slice(j, close + 1);
    const rep = fn(inner, full, j);
    if (rep === null || rep === undefined) {
      out += s.slice(i, j + needle.length);
      i = j + needle.length;
    } else {
      out += s.slice(i, j) + rep;
      i = close + 1;
    }
  }
  return out;
}

function parseColorFrom(inner) {
  if (!inner.startsWith('from ')) return null;
  let k = 5, d = 0;
  while (k < inner.length && (d > 0 || inner[k] !== ' ')) {
    if (inner[k] === '(') d++;
    else if (inner[k] === ')') d--;
    k++;
  }
  const origin = inner.slice(5, k);
  while (k < inner.length && inner[k] === ' ') k++;
  const restStart = k;
  d = 0;
  while (k < inner.length && (d > 0 || inner[k] !== ' ')) {
    if (inner[k] === '(') d++;
    else if (inner[k] === ')') d--;
    k++;
  }
  return { origin, space: inner.slice(restStart, k), rest: inner.slice(k).trim() };
}

function getSupportsBox(fnRule) {
  return fnRule.nodes?.find((n) => n.type === 'atrule' && n.name === 'supports') ?? fnRule;
}

function parseParamEntries(pStr) {
  const open = pStr.indexOf('('), close = pStr.lastIndexOf(')');
  if (open < 0 || close <= open) return null;
  const inner = pStr.slice(open + 1, close);
  const segs = inner.trim() ? splitTopLevel(inner, ',') : [];
  return {
    head: pStr.slice(0, open + 1),
    tail: pStr.slice(close),
    entries: segs.map((raw) => {
      const m = raw.trim().match(/^(--[\w-]+)/);
      let d = 0, colon = -1;
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] === '(') d++;
        else if (raw[i] === ')') d--;
        else if (d === 0 && raw[i] === ':') { colon = i; break; }
      }
      return { raw: raw.trim(), name: m ? m[1] : '', hasDefault: colon >= 0 };
    }),
  };
}

// Static Blink safety check: returns true if a @function rule has a hash-order false cycle or nested self-call.
function fnHasBlinkHazard(fnRule) {
  const parsed = parseParamEntries(fnRule.params);
  const decls = new Map(), exprs = [];
  if (parsed) {
    for (const e of parsed.entries) {
      if (!e.name || !e.hasDefault) continue;
      let d = 0, colon = -1;
      for (let i = 0; i < e.raw.length; i++) {
        if (e.raw[i] === '(') d++;
        else if (e.raw[i] === ')') d--;
        else if (d === 0 && e.raw[i] === ':') { colon = i; break; }
      }
      if (colon >= 0) {
        const val = e.raw.slice(colon + 1).trim();
        decls.set(e.name, val);
        exprs.push(val);
      }
    }
  }
  fnRule.walkDecls((d) => {
    if (d.prop.startsWith('--')) decls.set(d.prop, d.value);
    exprs.push(d.value);
  });
  for (const expr of exprs) {
    for (const m of expr.matchAll(/(?<![\w-])(--[\w-]+)\(/g)) {
      const nm = m[1], close = findClose(expr, m.index + nm.length);
      if (close < 0) continue;
      const inner = expr.slice(m.index + nm.length + 1, close);
      if (new RegExp(`(?<![\\w-])${nm.replace(/-/g, '\\-')}\\(`).test(inner)) return true;
    }
  }
  const directCalls = new Map(), deps = new Map();
  for (const [k, expr] of decls) {
    directCalls.set(k, new Set([...expr.matchAll(/(?<![\w-])(--[\w-]+)\(/g)].map((m) => m[1])));
    deps.set(k, new Set([...expr.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)].map((m) => m[1]).filter((v) => v !== k && decls.has(v))));
  }
  const memo = new Map();
  const reachCalls = (k, stack = new Set()) => {
    if (memo.has(k)) return memo.get(k);
    const out = new Set();
    if (stack.has(k)) return out;
    stack.add(k);
    for (const d of deps.get(k) ?? []) {
      for (const c of directCalls.get(d) ?? []) out.add(c);
      for (const c of reachCalls(d, stack)) out.add(c);
    }
    stack.delete(k);
    memo.set(k, out);
    return out;
  };
  for (const [k] of decls) {
    const up = reachCalls(k);
    for (const c of directCalls.get(k) ?? []) if (up.has(c)) return true;
  }
  return false;
}

// ---- Pass 1: Eliminate all pow() calls and unify ST 2084 PQ EOTF ----

function replacePowInExpr(s) {
  if (!s.includes('pow(')) return s;
  return rewriteCalls(s, 'pow', (inner) => {
    const rec = replacePowInExpr(inner);
    const args = splitTopLevel(rec, ',');
    if (args.length !== 2) return null;
    const base = args[0].trim(), expArg = args[1].trim();
    const wrappedExp = /[+-]/.test(expArg.replace(/e[+-]\d+/gi, '')) && !(expArg.startsWith('(') && findClose(expArg, 0) === expArg.length - 1)
      ? `(${expArg})`
      : expArg;
    return `exp(${wrappedExp}*log(${base}))`;
  });
}

const PQ_S3 = 'calc(sign(x)*pow(abs(x),6.277395)*10000/203) calc(sign(y)*pow(abs(y),6.277395)*10000/203) calc(sign(z)*pow(abs(z),6.277395)*10000/203)/alpha';
const PQ_S2_RE = /^calc\(max\((-?[\de]+),\.1640625 \+ x\)\/max\(1e-9,\.1640625 - 18\.6875\*x\)\) calc\(max\(\1,\.1640625 \+ y\)\/max\(1e-9,\.1640625 - 18\.6875\*y\)\) calc\(max\(\1,\.1640625 \+ z\)\/max\(1e-9,\.1640625 - 18\.6875\*z\)\)\/alpha$/;
const PQ_S1_RE = /^calc\(sign\(x\)\*pow\(abs\(x\),(\.\d+)\) - 1\) calc\(sign\(y\)\*pow\(abs\(y\),\1\) - 1\) calc\(sign\(z\)\*pow\(abs\(z\),\1\) - 1\)\/alpha$/;

function rewritePqTree(s, onHit) {
  if (!s.includes('6.277395')) return s;
  return rewriteCalls(s, 'color', (inner) => {
    const p3 = parseColorFrom(inner);
    if (p3 && p3.space === 'xyz-d65' && p3.rest === PQ_S3 && p3.origin.startsWith('color(') && p3.origin.endsWith(')')) {
      const p2 = parseColorFrom(p3.origin.slice(6, -1));
      const m2 = p2 && p2.space === 'xyz-d65' ? p2.rest.match(PQ_S2_RE) : null;
      if (m2 && p2.origin.startsWith('color(') && p2.origin.endsWith(')')) {
        const p1 = parseColorFrom(p2.origin.slice(6, -1));
        const m1 = p1 && p1.space === 'xyz-d65' ? p1.rest.match(PQ_S1_RE) : null;
        if (m1) {
          onHit();
          const e1 = m1[1], lo = m2[1];
          const src = rewritePqTree(p1.origin, onHit);
          return e1 === '.01268331' && lo === '0'
            ? `--gamut--rec2100-pq-fn(${src})`
            : `--gamut--rec2100-pq-fn(${src},${e1},${lo})`;
        }
      }
    }
    const rec = rewritePqTree(inner, onHit);
    return rec === inner ? null : `color(${rec})`;
  });
}

function eliminatePowAndSharePq(root) {
  let pqUsed = false, firstAnchor = null;
  root.walkAtRules('function', (a) => {
    walkFnTexts(a, (txt) => {
      if (!txt.includes('pow(')) return txt;
      const next = rewritePqTree(txt, () => { pqUsed = true; if (!firstAnchor) firstAnchor = a; });
      return replacePowInExpr(next);
    });
  });
  if (pqUsed && firstAnchor) {
    firstAnchor.before(makeFnRule(
      '--gamut--rec2100-pq-fn',
      ['--gamut--fn-a', '--gamut--fn-e:.01268331', '--gamut--fn-l:0'],
      'color(from color(from color(from var(--gamut--fn-a) xyz-d65 calc(sign(x)*exp(var(--gamut--fn-e)*log(abs(x))) - 1) calc(sign(y)*exp(var(--gamut--fn-e)*log(abs(y))) - 1) calc(sign(z)*exp(var(--gamut--fn-e)*log(abs(z))) - 1)/alpha) xyz-d65 calc(max(var(--gamut--fn-l),.1640625 + x)/max(1e-9,.1640625 - 18.6875*x)) calc(max(var(--gamut--fn-l),.1640625 + y)/max(1e-9,.1640625 - 18.6875*y)) calc(max(var(--gamut--fn-l),.1640625 + z)/max(1e-9,.1640625 - 18.6875*z))/alpha) xyz-d65 calc(sign(x)*exp(6.277395*log(abs(x)))*10000/203) calc(sign(y)*exp(6.277395*log(abs(y)))*10000/203) calc(sign(z)*exp(6.277395*log(abs(z)))*10000/203)/alpha)',
    ));
  }
}

// ---- Pass 2: Unconditional `initial` propagation, alias copy-prop, dead local & dead default param pruning ----

function unwrapVarFallbacks(txt, initSet) {
  return rewriteCalls(txt, 'var', (inner) => {
    let d = 0, comma = -1;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '(') d++;
      else if (inner[i] === ')') d--;
      else if (d === 0 && inner[i] === ',') { comma = i; break; }
    }
    if (comma < 0) return null;
    const nm = inner.slice(0, comma).trim();
    if (!initSet.has(nm)) return null;
    return unwrapVarFallbacks(inner.slice(comma + 1).trim(), initSet);
  });
}

function simplifyInfAndSelfMix(txt) {
  let out = rewriteCalls(txt, 'max', (inner) => {
    const rec = simplifyInfAndSelfMix(inner);
    const args = splitTopLevel(rec, ',');
    if (args.length === 2 && args[1].trim() === '-infinity') return args[0].trim();
    if (args.length === 2 && args[0].trim() === '-infinity') return args[1].trim();
    return rec === inner ? null : `max(${rec})`;
  });
  out = rewriteCalls(out, 'color-mix', (inner) => {
    const rec = simplifyInfAndSelfMix(inner);
    const args = splitTopLevel(rec, ',');
    if (args.length === 3) {
      const c1 = args[1].trim(), c2 = args[2].trim();
      if (/^var\(--[\w-]+\)$/.test(c1) && c2.startsWith(`${c1} calc(`) && /max\(1e-30,(var\(--[\w-]+\)) - \1\)/.test(c2)) {
        return c1;
      }
    }
    return rec === inner ? null : `color-mix(${rec})`;
  });
  return out;
}

function collectCalleeFreeMap(root) {
  const fnNames = new Set(), byName = new Map();
  root.walkAtRules('function', (a) => { const nm = fnNameOf(a); if (nm) fnNames.add(nm); });
  root.walkAtRules('function', (a) => {
    const nm = fnNameOf(a);
    const bound = extractParamNames(a.params);
    a.walkDecls((d) => { if (d.prop.startsWith('--')) bound.add(d.prop); });
    const ownFree = new Set(), calls = new Set();
    const scan = (txt) => {
      for (const m of txt.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)) if (!bound.has(m[1])) ownFree.add(m[1]);
      for (const m of txt.matchAll(/(?<![\w-])(--[\w-]+)\(/g)) if (m[1] !== nm && fnNames.has(m[1])) calls.add(m[1]);
    };
    scan(a.params.slice(nm.length));
    a.walkDecls((d) => scan(d.value));
    a.walkAtRules((sub) => scan(sub.params));
    byName.set(nm, { ownFree, calls });
  });
  const cache = new Map();
  const get = (nm, seen = new Set()) => {
    if (cache.has(nm)) return cache.get(nm);
    if (seen.has(nm)) return new Set();
    seen.add(nm);
    const out = new Set();
    const info = byName.get(nm);
    if (info) {
      for (const c of info.calls) {
        const ci = byName.get(c);
        if (!ci) continue;
        for (const v of ci.ownFree) out.add(v);
        for (const v of get(c, seen)) out.add(v);
      }
    }
    cache.set(nm, out);
    return out;
  };
  for (const nm of byName.keys()) get(nm);
  return cache;
}

function propagateInitialAndPruneDead(root) {
  const freeAcross = collectFreeAcross(root);
  const calleeFreeMap = collectCalleeFreeMap(root);
  const maxCallArgs = new Map();
  root.walkAtRules('function', (a) => {
    const scan = (txt) => {
      for (const m of txt.matchAll(/(?<![\w-])(--gamut--[\w-]+)\(/g)) {
        const close = findClose(txt, m.index + m[1].length);
        if (close < 0) continue;
        const inner = txt.slice(m.index + m[1].length + 1, close).trim();
        const argc = inner ? splitTopLevel(inner, ',').length : 0;
        if (argc > (maxCallArgs.get(m[1]) ?? 0)) maxCallArgs.set(m[1], argc);
      }
    };
    scan(a.params.slice(fnNameOf(a).length));
    a.walkDecls((d) => scan(d.value));
  });

  root.walkAtRules('function', (a) => {
    const fnNm = fnNameOf(a);
    const params = extractParamNames(a.params);
    const calleeFree = calleeFreeMap.get(fnNm) ?? new Set();
    for (let pass = 0; pass < 6; pass++) {
      let changed = false;
      const declMap = new Map();
      const styleQueried = new Set();
      a.walkDecls((d) => {
        if (d.prop.startsWith('--')) {
          if (!declMap.has(d.prop)) declMap.set(d.prop, []);
          declMap.get(d.prop).push(d);
        }
        for (const m of d.value.matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);
      });
      a.walkAtRules('container', (c) => {
        for (const m of c.params.matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);
      });
      for (const m of a.params.matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);

      const initSet = new Set();
      for (const [prop, ds] of declMap) {
        if (ds.length === 1 && ds[0].value.trim() === 'initial' && !params.has(prop) && !styleQueried.has(prop) && !calleeFree.has(prop)) {
          const p = ds[0].parent;
          if (p === a || (p.type === 'atrule' && p.name === 'supports' && p.parent === a)) initSet.add(prop);
        }
      }
      if (initSet.size) {
        walkFnTexts(a, (txt) => {
          const next = simplifyInfAndSelfMix(unwrapVarFallbacks(txt, initSet));
          if (next !== txt) changed = true;
          return next;
        });
      }

      const aliases = new Map();
      for (const [prop, ds] of declMap) {
        if (ds.length !== 1 || params.has(prop) || styleQueried.has(prop) || freeAcross.has(prop)) continue;
        const p = ds[0].parent;
        if (p !== a && !(p.type === 'atrule' && p.name === 'supports' && p.parent === a)) continue;
        const m = ds[0].value.trim().match(/^var\((--[\w-]+)\)$/);
        if (m && m[1] !== prop && !styleQueried.has(m[1])) {
          const srcDs = declMap.get(m[1]);
          if (params.has(m[1]) || (srcDs && srcDs.length === 1 && (srcDs[0].parent === a || (srcDs[0].parent.type === 'atrule' && srcDs[0].parent.name === 'supports')))) {
            aliases.set(prop, m[1]);
          }
        }
      }
      if (aliases.size) {
        const resolve = (x) => { const seen = new Set(); let cur = x; while (aliases.has(cur) && !seen.has(cur)) { seen.add(cur); cur = aliases.get(cur); } return cur; };
        walkFnTexts(a, (txt) => {
          const next = simplifyInfAndSelfMix(txt.replace(/var\(\s*(--[\w-]+)\s*\)/g, (m0, v) => (aliases.has(v) ? `var(${resolve(v)})` : m0)));
          if (next !== txt) changed = true;
          return next;
        });
      }

      const reads = new Set();
      const scanReads = (txt) => { for (const m of txt.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)) reads.add(m[1]); };
      scanReads(a.params.slice(fnNm.length));
      a.walkDecls((d) => scanReads(d.value));
      a.walkAtRules((sub) => scanReads(sub.params));
      for (const [prop, ds] of declMap) {
        if (!reads.has(prop) && !params.has(prop) && !freeAcross.has(prop)) {
          for (const d of ds) { d.remove(); changed = true; }
        }
      }

      if (fnNm.startsWith('--gamut--')) {
        const parsed = parseParamEntries(a.params);
        const minKeep = maxCallArgs.get(fnNm) ?? 0;
        if (parsed && parsed.entries.length > minKeep) {
          const kept = parsed.entries.filter((e, idx) => idx < minKeep || !e.hasDefault || reads.has(e.name) || freeAcross.has(e.name));
          if (kept.length < parsed.entries.length) {
            a.params = `${parsed.head}${kept.map((e) => e.raw).join(',')}${parsed.tail}`;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
  });
}

// ---- Pass 3: Upgraded None-Guards (Emit + Deferred Default-Arg Folding) ----

function factorNoneGuards(root) {
  let used = false, firstAnchor = null;
  const re = /^if\(style\((--[\w-]+):none\):initial;else:var\(\1\)\)$/;
  root.walkAtRules('function', (a) => {
    a.walkDecls((d) => {
      const m = d.value.trim().match(re);
      if (m) {
        used = true;
        if (!firstAnchor) firstAnchor = a;
        d.value = `--gamut--fn-nn(var(${m[1]}))`;
      }
    });
  });
  if (!used || !firstAnchor) return;
  firstAnchor.before(makeFnRule(
    '--gamut--fn-nn',
    ['--gamut--fn-x', '--gamut--fn-d:initial'],
    'if(style(--gamut--fn-x:none):var(--gamut--fn-d);else:var(--gamut--fn-x))',
  ));
}

function foldNoneGuardDefaults(root) {
  // Fold `--a: --gamut--fn-nn(var(--p))` + `var(--a, D)` into `--gamut--fn-nn(var(--p), D)` when safe.
  const freeAcross = collectFreeAcross(root);
  root.walkAtRules('function', (a) => {
    const fnNm = fnNameOf(a);
    const params = extractParamNames(a.params);
    const byProp = new Map();
    a.walkDecls((d) => {
      if (!d.prop.startsWith('--')) return;
      if (!byProp.has(d.prop)) byProp.set(d.prop, []);
      byProp.get(d.prop).push(d);
    });
    const fullTxt = a.toString();
    for (const [prop, ds] of byProp) {
      if (ds.length !== 1 || params.has(prop) || freeAcross.has(prop)) continue;
      const d = ds[0];
      if (d.parent !== a && !(d.parent.type === 'atrule' && d.parent.name === 'supports')) continue;
      const nmMatch = d.value.trim().match(/^--gamut--fn-nn\((var\(--[\w-]+\))\)$/);
      if (!nmMatch) continue;
      const rawVar = nmMatch[1];
      if (fullTxt.includes(`style(${prop}`)) continue;
      if (a.params.slice(fnNm.length).includes(prop)) continue;
      const sites = [];
      let unsafe = false;
      a.walkDecls((other) => {
        if (other === d) return;
        const txt = other.value;
        let idx = 0;
        while ((idx = txt.indexOf(`var(${prop}`, idx)) >= 0) {
          const chAfter = txt[idx + 4 + prop.length];
          if (chAfter !== ',' && chAfter !== ')') { idx += 4; continue; }
          const close = findClose(txt, idx + 3);
          if (close < 0) { unsafe = true; break; }
          const fb = chAfter === ',' ? txt.slice(idx + 5 + prop.length, close).trim() : null;
          if (fb === null || fb.includes('--gamut--fn-nn(') || fb.includes(`var(${prop}`)) { unsafe = true; break; }
          sites.push({ decl: other, fb });
          idx = close + 1;
        }
      });
      if (unsafe || !sites.length) continue;
      const fb0 = sites[0].fb;
      if (sites.length === 1) {
        const target = sites[0].decl;
        if (!canInlineCallSafely(a, d, target)) continue;
        const oldVal = target.value;
        target.value = rewriteCalls(target.value, 'var', (inner) => {
          const parts = splitTopLevel(inner, ',');
          if (parts.length >= 2 && parts[0].trim() === prop) return `--gamut--fn-nn(${rawVar},${parts.slice(1).join(',').trim()})`;
          return null;
        });
        d.remove();
        if (fnHasBlinkHazard(a)) {
          target.value = oldVal;
          target.before(d);
        }
      } else if (sites.every((s) => s.fb === fb0) && !fb0.includes('var(')) {
        d.value = `--gamut--fn-nn(${rawVar},${fb0})`;
        for (const s of sites) {
          s.decl.value = rewriteCalls(s.decl.value, 'var', (inner) => {
            const parts = splitTopLevel(inner, ',');
            if (parts.length >= 2 && parts[0].trim() === prop) return `var(${prop})`;
            return null;
          });
        }
      }
    }
  });
}

// ---- Pass 4: Live Domain Subroutines (APCA ay, OkLab LMS, color-mix, color-layers, color-interpolate) ----

function factorLiveSubroutines(root) {
  const fns = fnMap(root);

  // 1. APCA sRGB 1055*r - .055 encoder (used by apca-text, brand-repair, sv-la0/1)
  let ayUsed = false, ayAnchor = null;
  const ayChanRe = /srgb clamp\(0,1055\*r - \.055,1054\.9\) clamp\(0,1055\*g - \.055,1054\.9\) clamp\(0,1055\*b - \.055,1054\.9\)\/1\)/g;
  root.walkAtRules('function', (a) => {
    walkFnTexts(a, (txt) => txt.replace(ayChanRe, () => {
      ayUsed = true;
      if (!ayAnchor) ayAnchor = a;
      return 'srgb --gamut--fn-ay())';
    }));
  });
  if (ayUsed && ayAnchor) {
    ayAnchor.before(makeFnRule('--gamut--fn-ay', [], 'clamp(0,1055*r - .055,1054.9) clamp(0,1055*g - .055,1054.9) clamp(0,1055*b - .055,1054.9)/1'));
  }

  // 2. OkLab LMS linear matrix across ok-cusp, okhsl, okhsl-from, okhsv
  const lmsRe = /oklab\(from (var\(--[\w-]+\)) calc\(\.5 \+ \.396338\*a \+ \.215804\*b\) calc\(-\.105561\*a - \.0638542\*b\) calc\(-\.0894842\*a - 1\.29149\*b\)\/none\)/g;
  let lmsUsed = false, lmsAnchor = null;
  for (const nm of ['--gamut--ok-cusp', '--gamut-okhsl', '--gamut-okhsl-from', '--gamut-okhsv']) {
    const f = fns.get(nm);
    if (!f) continue;
    walkFnTexts(f, (txt) => txt.replace(lmsRe, (_, aVar) => { lmsUsed = true; if (!lmsAnchor) lmsAnchor = f; return `--gamut--ok-lmsfn(${aVar})`; }));
  }
  if (lmsUsed && lmsAnchor) {
    lmsAnchor.before(makeFnRule('--gamut--ok-lmsfn', ['--gamut--fn-a'], 'oklab(from var(--gamut--fn-a) calc(.5 + .396338*a + .215804*b) calc(-.105561*a - .0638542*b) calc(-.0894842*a - 1.29149*b)/none)'));
  }

  // 3. color-mix: 1 pct-parser helper + 2-step mix helper (only 1 trampoline!)
  const cm = fns.get('--gamut-color-mix');
  if (cm && cm.toString().includes('--gamut--mx-rem') && cm.toString().includes('--gamut--mx-g')) {
    const box = getSupportsBox(cm);
    cm.before(makeFnRule(
      '--gamut--fn-mp',
      ['--gamut--fn-p', '--gamut--fn-k', '--gamut--fn-n'],
      'calc(clamp(0,var(--gamut--fn-n) - var(--gamut--fn-k),1)*if(style(--gamut--fn-p:none):-1;else:calc(var(--gamut--fn-v) + max(0,sign(abs(var(--gamut--fn-v) - 50) - 50))*(200 - var(--gamut--fn-v)))))',
      {
        returnType: '<number>',
        decls: [
          ['--gamut--fn-q', '--gamut--ev-n0(calc(var(--gamut--fn-p) + 1))'],
          ['--gamut--fn-o', '--gamut--ev-p0(calc(var(--gamut--fn-p) + 1%))'],
          ['--gamut--fn-v', '(max(var(--gamut--fn-q,0),var(--gamut--fn-o,0%)/1%) - 1)'],
        ],
      },
    ));
    const m2p = ['--gamut--fn-sp', '--gamut--fn-a', '--gamut--fn-b', '--gamut--fn-c', '--gamut--fn-w0', '--gamut--fn-w1', '--gamut--fn-w2'];
    cm.before(makeFnRule(
      '--gamut--fn-m2',
      m2p,
      'var(--gamut--fn-u2,var(--gamut--fn-c1))',
      {
        decls: [
          ['--gamut--fn-s1', '(var(--gamut--fn-w0) + var(--gamut--fn-w1))'],
          ['--gamut--fn-s2', '(var(--gamut--fn-s1) + var(--gamut--fn-w2))'],
          ['--gamut--fn-u1', 'color-mix(var(--gamut--fn-sp),var(--gamut--fn-a) calc((var(--gamut--fn-w0) + 1 - sign(var(--gamut--fn-s1)))/(var(--gamut--fn-s1) + 2*(1 - sign(var(--gamut--fn-s1))))*100%),var(--gamut--fn-b))'],
          ['--gamut--fn-c1', 'var(--gamut--fn-u1,var(--gamut--fn-a))'],
          ['--gamut--fn-u2', 'color-mix(var(--gamut--fn-sp),var(--gamut--fn-c1) calc((var(--gamut--fn-s1) + 1 - sign(var(--gamut--fn-s2)))/(var(--gamut--fn-s2) + 2*(1 - sign(var(--gamut--fn-s2))))*100%),var(--gamut--fn-c))'],
        ],
      },
    ));
    emitTrampolines(cm, '--gamut--fn-m2', m2p, 1);

    const keepDecls = [];
    const pctRaw = new Map();
    box.walkDecls((d) => {
      if (d.prop === '--gamut-count') keepDecls.push(d.clone());
      else if (d.prop.startsWith('--gamut-pct-')) {
        const m = d.value.match(/^--gamut--fn-nn\((var\(--[\w-]+\))\)$/);
        pctRaw.set(d.prop, m ? m[1] : `var(${d.prop},none)`);
        if (!m) keepDecls.push(d.clone());
      }
    });
    box.removeAll();
    for (const d of keepDecls) box.append(d);
    const newDecls = [
      ['--gamut--mx-sp', 'in var(--gamut-space,oklab)'],
      ['--gamut--mx-n', 'var(--gamut-count,2)'],
      ...[1, 2, 3, 4, 5, 6].map((i) => [`--gamut--mx-v${i}`, `--gamut--fn-mp(${pctRaw.get(`--gamut-pct-${i}`) ?? `var(--gamut-pct-${i},none)`},${i - 1},var(--gamut--mx-n))`]),
      ['--gamut--mx-rem', 'calc((100 - min(100,max(0,var(--gamut--mx-v1)) + max(0,var(--gamut--mx-v2)) + max(0,var(--gamut--mx-v3)) + max(0,var(--gamut--mx-v4)) + max(0,var(--gamut--mx-v5)) + max(0,var(--gamut--mx-v6))))/max(1,max(0,sign(-.5 - var(--gamut--mx-v1))) + max(0,sign(-.5 - var(--gamut--mx-v2))) + max(0,sign(-.5 - var(--gamut--mx-v3))) + max(0,sign(-.5 - var(--gamut--mx-v4))) + max(0,sign(-.5 - var(--gamut--mx-v5))) + max(0,sign(-.5 - var(--gamut--mx-v6)))))'],
      ['--gamut--mx-g', '--gamut--ev-p0(calc(max(0,sign(max(var(--gamut--mx-v1),var(--gamut--mx-v2),var(--gamut--mx-v3),var(--gamut--mx-v4),var(--gamut--mx-v5),var(--gamut--mx-v6)) - 100.5))*200%))'],
      ...[1, 2, 3, 4, 5, 6].map((i) => [`--gamut--mx-p${i}`, `calc(max(0,var(--gamut--mx-v${i})) + max(0,sign(-.5 - var(--gamut--mx-v${i})))*var(--gamut--mx-rem))`]),
      ['--gamut--mx-T', 'calc(var(--gamut--mx-p1) + var(--gamut--mx-p2) + var(--gamut--mx-p3) + var(--gamut--mx-p4) + var(--gamut--mx-p5) + var(--gamut--mx-p6))'],
      ['--gamut--mx-P3', '(var(--gamut--mx-p1) + var(--gamut--mx-p2) + var(--gamut--mx-p3))'],
      ['--gamut--mx-P5', '(var(--gamut--mx-P3) + var(--gamut--mx-p4) + var(--gamut--mx-p5))'],
      ['--gamut--mx-c3', '--gamut--ev-t0(--gamut--fn-m2(var(--gamut--mx-sp),var(--gamut-1,transparent),var(--gamut-2),var(--gamut-3),var(--gamut--mx-p1),var(--gamut--mx-p2),var(--gamut--mx-p3)))'],
      ['--gamut--mx-c5', '--gamut--ev-t1(--gamut--fn-m21(var(--gamut--mx-sp),var(--gamut--mx-c3),var(--gamut-4),var(--gamut-5),var(--gamut--mx-P3),var(--gamut--mx-p4),var(--gamut--mx-p5)))'],
      ['--gamut--mx-u6', 'color-mix(var(--gamut--mx-sp),var(--gamut--mx-c5) calc((var(--gamut--mx-P5) + 1 - sign(var(--gamut--mx-T)))/(var(--gamut--mx-T) + 2*(1 - sign(var(--gamut--mx-T))))*100%),var(--gamut-6))'],
      ['--gamut--mx-c6', 'var(--gamut--mx-u6,var(--gamut--mx-c5))'],
      ['result', 'if(style(--gamut-space:paint):--gamut--color-mix-paint();else:color-mix(var(--gamut--mx-sp),var(--gamut--mx-c6) calc(min(100,round(var(--gamut--mx-T),.001))*1%),color-mix(var(--gamut--mx-sp),var(--gamut--mx-c6) 100%,var(--gamut-1,transparent) 0%) var(--gamut--mx-g)))'],
    ];
    for (const [prop, value] of newDecls) box.append(postcss.decl({ prop, value }));
  }

  // 4. color-layers: 2-step Porter-Duff helper (only 1 trampoline instead of 4, untyped for full precision!)
  const ly = fns.get('--gamut-color-layers');
  if (ly && ly.toString().includes('--gamut--ly-r5')) {
    const box = getSupportsBox(ly);
    const l2p = ['--gamut--fn-t1', '--gamut--fn-t2', '--gamut--fn-b', '--gamut--fn-a1', '--gamut--fn-a2'];
    ly.before(makeFnRule(
      '--gamut--fn-ly2',
      l2p,
      'color(from color-mix(in srgb,color(from var(--gamut--fn-t1) var(--gamut--fn-z0)),color-mix(in srgb,color(from var(--gamut--fn-m) srgb r g b/none),color(from var(--gamut--fn-a1) srgb none none none/calc(g*(1 - r))))) srgb r g b/calc(2*alpha))',
      {
        decls: [
          ['--gamut--fn-z0', 'srgb calc(r + 0) calc(g + 0) calc(b + 0)/calc(alpha + 0)'],
          ['--gamut--fn-m', 'color(from color-mix(in srgb,color(from var(--gamut--fn-t2) var(--gamut--fn-z0)),color-mix(in srgb,color(from var(--gamut--fn-b) srgb r g b/none),color(from var(--gamut--fn-a2) srgb none none none/calc(g*(1 - r))))) srgb r g b/calc(2*alpha))'],
        ],
      },
    ));
    emitTrampolines(ly, '--gamut--fn-ly2', l2p, 1);
    box.walkDecls((d) => {
      if (d.prop === '--gamut--ly-r5') d.remove();
      else if (d.prop === '--gamut--ly-r4') d.value = '--gamut--ev-t2(--gamut--fn-ly2(var(--gamut--ly-l4),var(--gamut--ly-l5),var(--gamut--ly-r6),var(--gamut--ly-a4),var(--gamut--ly-a5)))';
      else if (d.prop === '--gamut--ly-r3') d.value = '--gamut--ev-t3(color(from color-mix(in srgb,color(from var(--gamut--ly-l3) var(--gamut--ly-z0)),color-mix(in srgb,color(from var(--gamut--ly-r4) var(--gamut--ly-rn)),color(from var(--gamut--ly-a3) var(--gamut--ly-ga)))) var(--gamut--ly-2a)))';
      else if (d.prop === 'result' && d.value.includes('--gamut--ly-l1')) {
        d.value = '--gamut--fn-ly21(var(--gamut--ly-l1),var(--gamut--ly-l2),var(--gamut--ly-r3),var(--gamut--ly-a1),var(--gamut--ly-a2))';
      }
    });
  }

  // 5. color-interpolate: native if(style(--i:...)) stop selector
  const ci = fns.get('--gamut-color-interpolate');
  if (ci) {
    const box = getSupportsBox(ci);
    let spVar = null, kVar = null, jVar = null;
    const stopVars = [], posVars = [];
    box.walkDecls((d) => {
      if (d.value.startsWith('--gamut--ev-n2(') && d.value.endsWith(')')) d.value = d.value.slice(15, -1);
      if (d.value.startsWith('in var(--gamut-space,')) spVar = d.prop;
      else if (d.value === 'var(--gamut-t,0)') kVar = d.prop;
      else if (d.value.includes('clamp(1,var(--gamut-stops,2),8)')) jVar = d.prop;
      else if (/^var\(--gamut-\d,/.test(d.value)) stopVars.push(d.prop);
      else if (/^var\(--gamut-at-1,0\)$/.test(d.value) || /var\(--gamut-at-[2-8],-infinity\)/.test(d.value)) posVars.push(d.prop);
    });
    let resDecl = null;
    box.walkDecls('result', (d) => { if (d.value.includes('color-mix(')) resDecl = d; });
    if (spVar && kVar && jVar && stopVars.length === 8 && posVars.length === 8 && resDecl) {
      const gateIdx = resDecl.value.indexOf(' 100%,color-mix(in srgb,');
      if (gateIdx > 0) {
        const gateTail = resDecl.value.slice(gateIdx);
        ci.before(makeFnRule(
          '--gamut--fn-pk',
          ['--gamut--fn-i <number>', '--gamut--fn-a', '--gamut--fn-b', '--gamut--fn-c', '--gamut--fn-d', '--gamut--fn-e', '--gamut--fn-f', '--gamut--fn-g'],
          'if(style(--gamut--fn-i:1):var(--gamut--fn-a);style(--gamut--fn-i:2):var(--gamut--fn-b);style(--gamut--fn-i:3):var(--gamut--fn-c);style(--gamut--fn-i:4):var(--gamut--fn-d);style(--gamut--fn-i:5):var(--gamut--fn-e);style(--gamut--fn-i:6):var(--gamut--fn-f);else:var(--gamut--fn-g))',
        ));
        const p = (i) => `var(${posVars[i]})`, c = (i) => `var(${stopVars[i]})`;
        const idxTerms = [1, 2, 3, 4, 5, 6].map((i) => `min(1,sign(var(${kVar}) - ${p(i)}) + 1)*clamp(0,var(${jVar}) - ${i + 1},1)`).join(' + ');
        resDecl.before(postcss.decl({ prop: '--gamut--fn-ci', value: `calc(1 + ${idxTerms})` }));
        resDecl.before(postcss.decl({ prop: '--gamut--fn-ca', value: `--gamut--fn-pk(var(--gamut--fn-ci),${c(0)},${c(1)},${c(2)},${c(3)},${c(4)},${c(5)},${c(6)})` }));
        resDecl.before(postcss.decl({ prop: '--gamut--fn-cb', value: `--gamut--fn-pk(var(--gamut--fn-ci),${c(1)},${c(2)},${c(3)},${c(4)},${c(5)},${c(6)},${c(7)})` }));
        resDecl.before(postcss.decl({ prop: '--gamut--fn-pa', value: `--gamut--fn-pk(var(--gamut--fn-ci),${p(0)},${p(1)},${p(2)},${p(3)},${p(4)},${p(5)},${p(6)})` }));
        resDecl.before(postcss.decl({ prop: '--gamut--fn-pb', value: `--gamut--fn-pk(var(--gamut--fn-ci),${p(1)},${p(2)},${p(3)},${p(4)},${p(5)},${p(6)},${p(7)})` }));
        const fin = `color-mix(var(${spVar}),color-mix(var(${spVar}),var(--gamut--fn-ca),var(--gamut--fn-cb) 0%),var(--gamut--fn-cb) calc(clamp(0,(var(${kVar}) - var(--gamut--fn-pa))/max(1e-30,max(0,var(--gamut--fn-pb) - var(--gamut--fn-pa))) + 1 - sign(max(0,var(--gamut--fn-pb) - var(--gamut--fn-pa))),1)*clamp(0,var(${jVar}) - var(--gamut--fn-ci),1)*100%))`;
        resDecl.value = `color-mix(var(${spVar}),${fin}${gateTail}`;
      }
    }
  }

  // 6. Factor 6x pt-n0..pt-n5 inside --gamut--color-mix-paint into ONE --gamut--fn-ptn(--r) helper
  const cmp = fns.get('--gamut--color-mix-paint');
  if (cmp) {
    let ptnBody = null, ptnHits = 0;
    cmp.walkDecls((d) => {
      if (!/^--gamut--pt-n[0-5]$/.test(d.prop)) return;
      const m = d.value.match(/var\((--gamut--pt-r\d)\)/);
      if (!m || !d.value.includes('--gamut--pt-wks')) return;
      const inner = d.value.startsWith('--gamut--ev-') ? d.value.slice(d.value.indexOf('(') + 1, -1) : d.value;
      if (!ptnBody) ptnBody = inner.replaceAll(`var(${m[1]})`, 'var(--gamut--fn-r)');
      d.value = `--gamut--fn-ptn(var(${m[1]}))`;
      ptnHits++;
    });
    if (ptnHits >= 2 && ptnBody) {
      cmp.before(makeFnRule('--gamut--fn-ptn', ['--gamut--fn-r'], ptnBody, { returnType: '<color>' }));
    }
  }

  // 6B. Factor 3x cross8 in --gamut-paint-unmix into ONE --gamut--fn-pux helper
  const pu = fns.get('--gamut-paint-unmix');
  if (pu) {
    const puBox = getSupportsBox(pu);
    let puxHits = 0;
    const puxBody = 'color-mix(in srgb-linear,color-mix(in srgb-linear,color(from color-mix(in srgb-linear,color(from var(--gamut--fn-u) srgb-linear g b r/1),color(from var(--gamut--fn-v) srgb-linear b r g/1)) srgb-linear calc(r*r) calc(g*g) calc(b*b)/1),color(from color-mix(in srgb-linear,color(from var(--gamut--fn-u) srgb-linear b r g/1),color(from var(--gamut--fn-v) srgb-linear g b r/1)) srgb-linear calc(-1*r*r) calc(-1*g*g) calc(-1*b*b)/1)),color-mix(in srgb-linear,var(--gamut--fn-qu),color(from var(--gamut--fn-qv) srgb-linear calc(-1*r) calc(-1*g) calc(-1*b)/1)))';
    puBox.walkDecls((d) => {
      if (!/^--gamut--pu-c(?:23|31|12)$/.test(d.prop)) return;
      const m = d.value.match(/color\(from (var\(--gamut--pu-d\d\)) srgb-linear g b r\/1\),color\(from (var\(--gamut--pu-d\d\)) srgb-linear b r g\/1\).*color-mix\(in srgb-linear,(var\(--gamut--pu-q\d\)),color\(from (var\(--gamut--pu-q\d\))/);
      if (m) {
        d.value = `--gamut--fn-pux(${m[1]},${m[2]},${m[3]},${m[4]})`;
        puxHits++;
      }
    });
    if (puxHits >= 2) {
      pu.before(makeFnRule('--gamut--fn-pux', ['--gamut--fn-u', '--gamut--fn-v', '--gamut--fn-qu', '--gamut--fn-qv'], puxBody, { returnType: '<color>' }));
    }
  }

  // 7. Share 5-gamut target resolver across ciede2000-fit, cam16-fit, minde-3d, contrast-score
  const tgtRe = /^if\(style\(--gamut-target:\s*display-p3\):\s*display-p3;\s*style\(--gamut-target:\s*a98-rgb\):\s*a98-rgb;\s*style\(--gamut-target:\s*rec2020\):\s*rec2020;\s*style\(--gamut-target:\s*prophoto-rgb\):\s*prophoto-rgb;\s*else:\s*srgb\)$/;
  let tgtAnchor = null, tgtHits = 0;
  root.walkAtRules('function', (a) => {
    a.walkDecls('--gamut--gma-tgt', (d) => {
      if (tgtRe.test(d.value.trim())) {
        if (!tgtAnchor) tgtAnchor = a;
        d.value = '--gamut--fn-tgt(var(--gamut-target))';
        tgtHits++;
      }
    });
  });
  if (tgtHits >= 2 && tgtAnchor) {
    tgtAnchor.before(makeFnRule(
      '--gamut--fn-tgt',
      ['--gamut--fn-t'],
      'if(style(--gamut--fn-t:display-p3):display-p3;style(--gamut--fn-t:a98-rgb):a98-rgb;style(--gamut--fn-t:rec2020):rec2020;style(--gamut--fn-t:prophoto-rgb):prophoto-rgb;else:srgb)',
    ));
  }

  // 8. Share screen-aware 5-gamut target resolver across fit-screen & screen-edge
  let stgtAnchor = null, stgtHits = 0;
  for (const nm of ['--gamut-fit-screen', '--gamut-screen-edge']) {
    const f = fns.get(nm);
    if (!f) continue;
    let scrDecl = null, tgtDecl = null;
    f.walkDecls((d) => {
      if (d.prop === '--gamut--screen' && d.value.includes('media(color-gamut: rec2020)')) scrDecl = d;
      if (d.prop === '--gamut--tgt' && d.value.includes('var(--gamut--screen)')) tgtDecl = d;
    });
    if (scrDecl && tgtDecl) {
      if (!stgtAnchor) stgtAnchor = f;
      scrDecl.remove();
      tgtDecl.value = '--gamut--fn-stgt(var(--gamut))';
      stgtHits++;
    }
  }
  if (stgtHits >= 2 && stgtAnchor) {
    stgtAnchor.before(makeFnRule(
      '--gamut--fn-stgt',
      ['--gamut--fn-g: screen'],
      'if(style(--gamut--fn-g:srgb):srgb;style(--gamut--fn-g:display-p3):display-p3;style(--gamut--fn-g:rec2020):rec2020;style(--gamut--fn-g:a98-rgb):a98-rgb;style(--gamut--fn-g:prophoto-rgb):prophoto-rgb;else:if(media(color-gamut:rec2020):rec2020;media(color-gamut:p3):display-p3;else:srgb))',
    ));
  }
}

// ---- Pass 4B: Strip redundant `,0` fallbacks on guaranteed-defined unconditional local decls ----

function stripLocalZeroFallbacks(root) {
  const freeAcross = collectFreeAcross(root);
  root.walkAtRules('function', (a) => {
    const params = extractParamNames(a.params);
    const byProp = new Map();
    a.walkDecls((d) => {
      if (!d.prop.startsWith('--')) return;
      if (!byProp.has(d.prop)) byProp.set(d.prop, []);
      byProp.get(d.prop).push(d);
    });
    const safeLocals = new Set();
    for (const [prop, ds] of byProp) {
      if (ds.length !== 1 || params.has(prop) || freeAcross.has(prop)) continue;
      const p = ds[0].parent;
      if (p !== a && !(p.type === 'atrule' && p.name === 'supports' && p.parent === a)) continue;
      const v = ds[0].value.trim();
      if (v === 'initial' || v.includes('--gamut--fn-nn(')) continue;
      safeLocals.add(prop);
    }
    if (!safeLocals.size) return;
    walkFnTexts(a, (txt) => txt.replace(/var\((--[\w-]+),0\)/g, (m, nm) => (safeLocals.has(nm) ? `var(${nm})` : m)));
  });
}

// ---- Pass 4C: Verified per-function float precision trimming (every entry verified < 1e-4 vs class) ----

const VERIFIED_FLOAT_SF = new Map([
  // 3-sf verified 200/200 (< 1e-4); --gamut--color-mix-paint stays 4-sf for 555/555 spectral.js 1e-4 parity
  ['--gamut-color-mix', 3],
  ['--gamut-minde-3d', 3], ['--gamut--hm-st', 3], ['--gamut--hm-k1', 3], ['--gamut--hm-k2', 3],
  ['--gamut-contrast-color', 3], ['--gamut-color-interpolate', 3], ['--gamut-color-layers', 3],
  ['--gamut-hdr-color', 3], ['--gamut-icc-cmyk', 3],
  // 4-sf verified 200/200 (< 1e-4)
  ['--gamut-paint-unmix', 4], ['--gamut-lut-filmic', 4], ['--gamut-lut-cine', 4], ['--gamut-lut-kodak', 4],
  ['--gamut-kelvin', 4],
  ['--gamut-ciede2000-fit', 4], ['--gamut--cgr', 4], ['--gamut--cst', 4], ['--gamut--cls', 4], ['--gamut--ck0', 4],
]);

function trimVerifiedFloats(root) {
  root.walkAtRules('function', (a) => {
    const sf = VERIFIED_FLOAT_SF.get(fnNameOf(a));
    if (!sf) return;
    walkFnTexts(a, (txt) => txt.replace(/(?<![\w.])(\d*\.\d+)(?![eE\w.])/g, (m) => {
      const n = Number(m);
      if (!Number.isFinite(n) || n === 0) return m;
      const r = String(+n.toPrecision(sf)).replace(/^(-?)0\./, '$1.');
      return !r.includes('e') && r.length < m.length ? r : m;
    }));
  });
}

// ---- Pass 5A: Interprocedural Pure Dynamic-Scope Constant Template Propagation ----

function propagatePureDynamicTemplates(root) {
  const fns = fnMap(root);
  const fnNames = new Set(fns.keys());
  const declOwners = new Map();
  const declByFnProp = new Map();
  const callsOf = new Map();
  const callersOf = new Map();
  for (const nm of fnNames) { callsOf.set(nm, new Set()); callersOf.set(nm, new Set()); }

  root.walkAtRules('function', (a) => {
    const nm = fnNameOf(a);
    const params = extractParamNames(a.params);
    const propCount = new Map();
    a.walkDecls((d) => {
      if (!d.prop.startsWith('--gamut--')) return;
      propCount.set(d.prop, (propCount.get(d.prop) ?? 0) + 1);
      if (!declOwners.has(d.prop)) declOwners.set(d.prop, new Set());
      declOwners.get(d.prop).add(nm);
      if (!params.has(d.prop)) declByFnProp.set(`${nm}\0${d.prop}`, d);
    });
    const scanCalls = (txt) => {
      for (const m of txt.matchAll(/(?<![\w-])(--[\w-]+)\(/g)) {
        if (m[1] !== nm && fnNames.has(m[1])) {
          callsOf.get(nm).add(m[1]);
          callersOf.get(m[1]).add(nm);
        }
      }
    };
    scanCalls(a.params.slice(nm.length));
    a.walkDecls((d) => scanCalls(d.value));
    // Mark multi-decl or conditional decls unsafe
    for (const [p, c] of propCount) {
      if (c > 1) declByFnProp.delete(`${nm}\0${p}`);
    }
  });

  // Compute transitive public/root owners of every private function
  const rootOwners = (fnNm) => {
    const seen = new Set(), roots = new Set(), q = [fnNm];
    while (q.length) {
      const cur = q.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      const cs = callersOf.get(cur);
      if (!cs || !cs.size) roots.add(cur);
      else for (const c of cs) q.push(c);
    }
    return roots;
  };

  for (const [prop, owners] of declOwners) {
    if (owners.size !== 1) continue;
    const ownerNm = [...owners][0];
    const d = declByFnProp.get(`${ownerNm}\0${prop}`);
    if (!d) continue;
    const ownerFn = fns.get(ownerNm);
    if (d.parent !== ownerFn && !(d.parent.type === 'atrule' && d.parent.name === 'supports')) continue;
    const val = d.value.trim();
    // Only propagate pure constant templates (no var(), no style(), no @function calls, no if())
    if (/var\(|style\(|--[\w-]+\(|\bif\(/.test(val)) continue;
    const esc = prop.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const readers = [];
    let totalUses = 0, unsafe = false;
    root.walkAtRules('function', (a) => {
      const nm = fnNameOf(a);
      const txt = a.toString();
      if (!txt.includes(prop)) return;
      if (txt.includes(`style(${prop}`)) { unsafe = true; return; }
      const ms = [...txt.matchAll(new RegExp(`var\\(${esc}([,)])`, 'g'))];
      if (!ms.length) return;
      if (ms.some((x) => x[1] === ',')) { unsafe = true; return; }
      if (nm !== ownerNm) {
        const ro = rootOwners(nm);
        if (ro.size !== 1 || !ro.has(ownerNm)) { unsafe = true; return; }
      }
      totalUses += ms.length;
      readers.push(a);
    });
    if (unsafe || !readers.length || (totalUses > 5 && val.length > 90) || totalUses * val.length > 900) continue;
    const repRe = new RegExp(`var\\(${esc}\\)`, 'g');
    let depthExceeded = false;
    for (const r of readers) {
      r.walkDecls((rd) => {
        if (rd !== d && rd.value.includes(`var(${prop})`)) {
          if (calcExprDepth(rd.value.replace(repRe, () => val)) > 31) depthExceeded = true;
        }
      });
    }
    if (depthExceeded) continue;
    for (const r of readers) {
      walkFnTexts(r, (txt) => txt.replace(repRe, () => val));
    }
    d.remove();
  }
}

// ---- Pass 5: Canonical Alpha-Equivalence Pooling + evalPool Dedup (Blink-Cycle Safe) ----

function canonicalizePrivateFn(fnRule) {
  const nm = fnNameOf(fnRule);
  const bound = new Set([...extractParamNames(fnRule.params)]);
  fnRule.walkDecls((d) => { if (d.prop.startsWith('--')) bound.add(d.prop); });
  const raw = fnRule.params.slice(nm.length) + '{' + fnRule.nodes.map((n) => n.toString()).join(';') + '}';
  const map = new Map();
  let seq = 0;
  return raw
    .replace(/\s+/g, ' ')
    .replace(/--[\w-]+(?![\w-(])/g, (id) => {
      if (!bound.has(id)) return id;
      if (!map.has(id)) map.set(id, `--$${seq++}`);
      return map.get(id);
    });
}

function dedupAlphaEquivFns(root) {
  const fns = fnMap(root);

  // 1. Deduplicate redundant evalPool identity wrappers when caller does not already call target
  const swaps = [
    ['--gamut--ev-color-color_srgb_linear_0_0_0___1__0', '--gamut--ev-t0'],
    ['--gamut--ev-c0', '--gamut--ev-t0'],
    ['--gamut--ev-p1', '--gamut--ev-p0'],
  ];
  for (const [from, to] of swaps) {
    if (!fns.has(from) || !fns.has(to)) continue;
    root.walkAtRules('function', (a) => {
      const txt = a.toString();
      if (!txt.includes(`${from}(`) || txt.includes(`${to}(`)) return;
      walkFnTexts(a, (s) => s.replaceAll(`${from}(`, `${to}(`));
    });
  }

  // 2. Canonical alpha-equivalence pooling across all non-evalPool private @functions
  const byCanon = new Map();
  const merges = [];
  root.walkAtRules('function', (a) => {
    const nm = fnNameOf(a);
    if (!nm.startsWith('--gamut--') || nm.startsWith('--gamut--ev-')) return;
    const key = canonicalizePrivateFn(a);
    if (byCanon.has(key)) merges.push([nm, byCanon.get(key)]);
    else byCanon.set(key, nm);
  });
  for (const [dup, canon] of merges) {
    const dupRe = new RegExp(`(?<![\\w-])${dup.replace(/-/g, '\\-')}\\(`, 'g');
    let allReplaced = true;
    root.walkAtRules('function', (a) => {
      if (fnNameOf(a) === dup) return;
      if (!a.toString().includes(`${dup}(`)) return;
      const snapshot = a.clone();
      walkFnTexts(a, (txt) => txt.replace(dupRe, `${canon}(`));
      if (fnHasBlinkHazard(a)) {
        a.params = snapshot.params;
        a.removeAll();
        for (const n of [...snapshot.nodes]) a.append(n);
        allReplaced = false;
      }
    });
    if (allReplaced) fns.get(dup)?.remove();
  }
}

// ---- Pass 6: Compact bound single-dash --gamut-* parameters & locals per dynamic-scope component ----

function compactBoundPublicParams(root) {
  const fnInfos = [], byName = new Map(), fnNames = new Set();
  root.walkAtRules('function', (a) => { const nm = fnNameOf(a); if (nm) fnNames.add(nm); });
  root.walkAtRules('function', (a) => {
    const name = fnNameOf(a);
    const params = extractParamNames(a.params);
    const decls = new Set(), ownFree = new Set(), calls = new Set();
    a.walkDecls((d) => { if (d.prop.startsWith('--')) decls.add(d.prop); });
    const scan = (txt) => {
      for (const m of txt.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)) {
        if (!params.has(m[1]) && !decls.has(m[1])) ownFree.add(m[1]);
      }
      for (const m of txt.matchAll(/(?<![\w-])(--[\w-]+)\(/g)) {
        if (m[1] !== name && fnNames.has(m[1])) calls.add(m[1]);
      }
    };
    scan(a.params.slice(name.length));
    a.walkDecls((d) => scan(d.value));
    a.walkAtRules((sub) => scan(sub.params));
    const info = { idx: fnInfos.length, a, name, params, decls, ownFree, calls };
    fnInfos.push(info);
    if (name) byName.set(name, info);
  });

  const hasFree = new Map();
  const reachesFree = (info, seen = new Set()) => {
    if (hasFree.has(info.idx)) return hasFree.get(info.idx);
    if (info.ownFree.size > 0) { hasFree.set(info.idx, true); return true; }
    if (seen.has(info.idx)) return false;
    seen.add(info.idx);
    for (const c of info.calls) {
      const ci = byName.get(c);
      if (ci && reachesFree(ci, seen)) { hasFree.set(info.idx, true); return true; }
    }
    hasFree.set(info.idx, false);
    return false;
  };
  for (const info of fnInfos) reachesFree(info);
  const parent = fnInfos.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const unite = (x, y) => { const rx = find(x), ry = find(y); if (rx !== ry) parent[ry] = rx; };
  for (const info of fnInfos) {
    for (const c of info.calls) {
      const ci = byName.get(c);
      if (ci && hasFree.get(ci.idx)) unite(info.idx, ci.idx);
    }
  }
  const comps = new Map();
  for (const info of fnInfos) {
    const r = find(info.idx);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r).push(info);
  }

  let seq = 0;
  for (const group of comps.values()) {
    const compBound = new Set(), compFree = new Set();
    for (const info of group) {
      for (const x of info.params) compBound.add(x);
      for (const x of info.decls) compBound.add(x);
    }
    for (const info of group) {
      for (const x of info.ownFree) if (!compBound.has(x)) compFree.add(x);
    }
    const rename = new Map();
    for (const x of compBound) {
      if (fnNames.has(x) || compFree.has(x)) continue;
      if (x.startsWith('--') && !x.startsWith('--gamut--')) {
        rename.set(x, `--gamut--fn-arg${seq++}`);
      }
    }
    if (!rename.size) continue;
    const rep = (txt) => txt.replace(/--[\w-]+(?![\w-(])/g, (m) => rename.get(m) ?? m);
    for (const info of group) {
      info.a.params = info.name + rep(info.a.params.slice(info.name.length));
      info.a.walkDecls((d) => {
        d.prop = rename.get(d.prop) ?? d.prop;
        d.value = rep(d.value);
      });
    }
  }
}

// ---- Pass 7: Depth- & Runtime-Guarded Safe Local & Default-Param Inliner ----

function calcExprDepth(s) {
  let depth = 0, maxD = 0;
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') {
      const pre = s.slice(Math.max(0, i - 16), i);
      const isMath = /(?:calc|min|max|clamp|round|mod|rem|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp|abs|sign|progress)\s*$/i.test(pre);
      stack.push(isMath);
      if (isMath && ++depth > maxD) maxD = depth;
    } else if (s[i] === ')' && stack.pop()) depth--;
  }
  return maxD;
}

function maxPrivateCallArity(root) {
  const maxA = new Map();
  const full = root.toString();
  const re = /(--gamut--[\w-]+)\(/g;
  let m;
  while ((m = re.exec(full)) !== null) {
    const nm = m[1], open = m.index + nm.length;
    if (full.slice(Math.max(0, m.index - 11), m.index).includes('@function')) continue;
    let d = 1, i = open + 1, args = 0, hasNonWs = false;
    for (; i < full.length && d > 0; i++) {
      if (full[i] === '(') d++;
      else if (full[i] === ')') { d--; if (d === 0) break; }
      else if (d === 1 && full[i] === ',') { args++; hasNonWs = true; }
      else if (d === 1 && !/\s/.test(full[i])) hasNonWs = true;
    }
    const n = hasNonWs ? args + 1 : 0;
    if (n > (maxA.get(nm) ?? 0)) maxA.set(nm, n);
  }
  return maxA;
}

function canInlineCallSafely(fnRule, decl, targetDecl) {
  const myCalls = new Set([...decl.value.matchAll(/(--gamut--[\w-]+)\(/g)].map((m) => m[1]));
  if (!myCalls.size) return true;
  const declByProp = new Map();
  fnRule.walkDecls((d) => { if (d.prop.startsWith('--')) declByProp.set(d.prop, d); });
  const transCalls = (d, skipProp, seen = new Set()) => {
    const out = new Set();
    if (!d || seen.has(d)) return out;
    seen.add(d);
    for (const m of d.value.matchAll(/(--gamut--[\w-]+)\(/g)) out.add(m[1]);
    for (const m of d.value.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (m[1] === skipProp) continue;
      const dep = declByProp.get(m[1]);
      if (dep) for (const c of transCalls(dep, skipProp, seen)) out.add(c);
    }
    return out;
  };
  const otherCalls = transCalls(targetDecl, decl.prop);
  for (const c of myCalls) if (otherCalls.has(c)) return false;
  return true;
}

function isSafeIfInline(val, targetTxt, prop) {
  if (!/\bif\(/.test(val)) return true;
  let d = 0;
  for (let i = 0; i < val.length; i++) {
    if (val[i] === '(') d++;
    else if (val[i] === ')') d--;
    else if (d === 0 && (val[i] === ' ' || val[i] === '/')) return false;
  }
  const esc = prop.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
  if (new RegExp(`(?:from|in)\\s+[^,;]*var\\(${esc}\\)`).test(targetTxt)) return false;
  if (new RegExp(`color-mix\\(var\\(${esc}\\)`).test(targetTxt)) return false;
  const inner = val.slice(val.indexOf('(') + 1, val.lastIndexOf(')'));
  for (const part of inner.split(';')) {
    const colon = part.lastIndexOf(':');
    if (colon < 0) continue;
    const rhs = part.slice(colon + 1).trim();
    let dp = 0;
    for (let i = 0; i < rhs.length; i++) {
      if (rhs[i] === '(') dp++;
      else if (rhs[i] === ')') dp--;
      else if (dp === 0 && (rhs[i] === ' ' || rhs[i] === '/')) return false;
    }
  }
  return true;
}

function inlineFnLocals(root, { budget = 2800, maxUses = 12, maxDeclLen = 12000, maxDepth = 31 } = {}) {
  const freeVars = collectFreeAcross(root);
  const maxA = maxPrivateCallArity(root);

  // 1. Inline untyped internal default-param locals past maxCallArity (private @functions only)
  root.walkAtRules('function', (a) => {
    const nm = fnNameOf(a);
    if (!nm.startsWith('--gamut--')) return;
    const arity = maxA.get(nm) ?? 0;
    for (let pass = 0; pass < 24; pass++) {
      const parsed = parseParamEntries(a.params);
      if (!parsed) break;
      let changed = false;
      const fullTxt = a.toString();
      for (let i = parsed.entries.length - 1; i >= arity; i--) {
        const e = parsed.entries[i];
        const t = e.raw.trim();
        const colon = (() => { let dp = 0; for (let k = 0; k < t.length; k++) { if (t[k] === '(') dp++; else if (t[k] === ')') dp--; else if (dp === 0 && t[k] === ':') return k; } return -1; })();
        if (!e.name || colon < 0 || t.slice(e.name.length, colon).trim()) continue;
        if (freeVars.has(e.name) || fullTxt.includes(`style(${e.name}`)) continue;
        const def = t.slice(colon + 1).trim();
        const esc = e.name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
        const matches = [...fullTxt.matchAll(new RegExp(`var\\(${esc}([,)])`, 'g'))];
        if (matches.some((x) => x[1] === ',')) continue;
        const callNames = [...def.matchAll(/(--gamut--[\w-]+)\(/g)].map((x) => x[1]);
        const hasCall = callNames.length > 0;
        const u = matches.length;
        if (u > maxUses || (u > 1 && (hasCall || u * def.length > budget))) continue;
        if (hasCall && callNames.some((cn) => (fullTxt.match(new RegExp(`${cn.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\(`, 'g')) || []).length > 1)) continue;
        const repRe = new RegExp(`var\\(${esc}\\)`, 'g');
        let blocked = false;
        for (let j = i + 1; j < parsed.entries.length; j++) {
          if (parsed.entries[j].raw.includes(`var(${e.name})`)) {
            if (!isSafeIfInline(def, parsed.entries[j].raw, e.name)) { blocked = true; break; }
            const nxt = parsed.entries[j].raw.replace(repRe, () => def);
            if (nxt.length > maxDeclLen || calcExprDepth(nxt) > maxDepth) { blocked = true; break; }
          }
        }
        if (!blocked) a.walkDecls((d) => {
          if (d.value.includes(`var(${e.name})`)) {
            if (!isSafeIfInline(def, d.value, e.name)) { blocked = true; return; }
            const nxt = d.value.replace(repRe, () => def);
            if (nxt.length > maxDeclLen || calcExprDepth(nxt) > maxDepth) blocked = true;
          }
        });
        if (blocked) continue;
        for (let j = i + 1; j < parsed.entries.length; j++) parsed.entries[j].raw = parsed.entries[j].raw.replace(repRe, () => def);
        a.walkDecls((d) => { d.value = d.value.replace(repRe, () => def); });
        parsed.entries.splice(i, 1);
        a.params = `${parsed.head}${parsed.entries.map((x) => x.raw).join(',')}${parsed.tail}`;
        changed = true;
        break;
      }
      if (!changed) break;
    }
  });

  // 2. Inline safe unconditional body locals inside @functions
  root.walkAtRules('function', (a) => {
    const nm = fnNameOf(a);
    const params = extractParamNames(a.params);
    for (let pass = 0; pass < 24; pass++) {
      let changed = false;
      const byProp = new Map();
      a.walkDecls((d) => {
        if (!d.prop.startsWith('--')) return;
        if (!byProp.has(d.prop)) byProp.set(d.prop, []);
        byProp.get(d.prop).push(d);
      });
      const fullTxt = a.toString();
      for (const [prop, list] of byProp) {
        if (list.length !== 1) continue;
        const d = list[0];
        if (d.parent !== a && !(d.parent.type === 'atrule' && d.parent.name === 'supports')) continue;
        if (params.has(prop) || freeVars.has(prop) || fullTxt.includes(`style(${prop}`)) continue;
        const esc = prop.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
        const matches = [...fullTxt.matchAll(new RegExp(`var\\(${esc}([,)])`, 'g'))];
        if (matches.length === 0 || matches.length > maxUses || matches.some((x) => x[1] === ',')) continue;
        if (new RegExp(`var\\(${esc}\\b`).test(d.value) || new RegExp(`var\\(${esc}\\b`).test(a.params.slice(nm.length))) continue;
        const hasCall = /--gamut--[\w-]+\(/.test(d.value);
        const u = matches.length;
        if (u > 1 && (hasCall || u * d.value.length > budget)) continue;
        const val = d.value;
        const repRe = new RegExp(`var\\(${esc}\\)`, 'g');
        const targets = [];
        a.walkDecls((other) => { if (other !== d && other.value.includes(`var(${prop})`)) targets.push(other); });
        if (hasCall && (targets.length !== 1 || !canInlineCallSafely(a, d, targets[0]))) continue;
        if (targets.some((t) => !isSafeIfInline(val, t.value, prop))) continue;
        if (targets.some((t) => { const nxt = t.value.replace(repRe, () => val); return nxt.length > maxDeclLen || calcExprDepth(nxt) > maxDepth; })) continue;
        for (const t of targets) t.value = t.value.replace(repRe, () => val);
        d.remove();
        changed = true;
      }
      if (!changed) break;
    }
  });
}

// ---- Pass 8A: Strip Redundant Nested calc() Inside Enclosing Math Functions ----

function stripNestedCalcExpr(s) {
  let out = '';
  const mathStack = [];
  const isMathName = /(?:^|[^\w-])(?:calc|min|max|clamp|round|mod|rem|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp|abs|sign|progress)$/i;
  const resets = /(?:^|[^\w-])(?:color|color-mix|oklab|oklch|lab|lch|rgb|hsl|hwb|var|if|style|--[\w-]+)$/i;
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith('calc(', i) && (i === 0 || !/[\w-]/.test(s[i - 1]))) {
      const inMath = mathStack.length > 0 && mathStack[mathStack.length - 1] === true;
      if (inMath) { out += '('; mathStack.push(true); i += 4; continue; }
      out += 'calc('; mathStack.push(true); i += 4; continue;
    }
    if (s[i] === '(') {
      const pre = s.slice(Math.max(0, i - 16), i);
      const isM = isMathName.test(pre);
      const isR = resets.test(pre);
      mathStack.push(isM ? true : isR ? false : (mathStack[mathStack.length - 1] ?? false));
      out += '(';
    } else if (s[i] === ')') {
      mathStack.pop();
      out += ')';
    } else {
      out += s[i];
    }
  }
  return out;
}

export function stripNestedCalc(root) {
  root.walkAtRules('function', (a) => {
    a.params = stripNestedCalcExpr(a.params);
    a.walkDecls((d) => { d.value = stripNestedCalcExpr(d.value); });
  });
}

export function runAstHopOpt(root) {
  let css = optimizeAstAndHops(root.toString()).css;
  // Exact CSS Color 4 alias (`xyz` === `xyz-d65`) + canonicalize ultra-tiny epsilons
  css = css
    .replace(/\bxyz-d65\b/g, 'xyz')
    .replace(/(?<![.\d])1e-(?:30|20|16|15)\b/g, '1e-12');
  const opt = postcss.parse(css);
  root.removeAll();
  for (const n of [...opt.nodes]) root.append(n);
}

// ---- Pass 8B: Multi-Candidate n-gram TSP + Brotli-6 Or-opt Hill-Climbing + Brotli-11 Selection ----

function buildNgramSim(texts, k, mode) {
  const N = texts.length;
  const grams = texts.map((t) => {
    const s = new Set();
    for (let i = 0; i + k <= t.length; i++) s.add(t.slice(i, i + k));
    return s;
  });
  const mat = Array.from({ length: N }, () => new Float32Array(N));
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      let inter = 0;
      const [sm, lg] = grams[i].size < grams[j].size ? [grams[i], grams[j]] : [grams[j], grams[i]];
      for (const g of sm) if (lg.has(g)) inter++;
      mat[i][j] = mat[j][i] = mode === 'cos'
        ? inter / Math.sqrt((grams[i].size + 1) * (grams[j].size + 1))
        : inter / (grams[i].size + grams[j].size - inter + 1);
    }
  }
  return mat;
}

function solveOrder(mat, N, W = 1) {
  let bestOrd = null, bestScore = -1;
  for (let s0 = 0; s0 < N; s0++) {
    const used = new Uint8Array(N), ord = [s0];
    used[s0] = 1;
    let sc = 0;
    while (ord.length < N) {
      let bj = -1, bs = -1;
      for (let j = 0; j < N; j++) {
        if (used[j]) continue;
        let s = mat[ord[ord.length - 1]][j];
        if (W > 1 && ord.length >= 2) s += 0.5 * mat[ord[ord.length - 2]][j];
        if (s > bs) { bs = s; bj = j; }
      }
      used[bj] = 1; ord.push(bj); sc += bs;
    }
    if (sc > bestScore) { bestScore = sc; bestOrd = ord; }
  }
  const ord = [...bestOrd];
  for (let imp = true; imp;) {
    imp = false;
    for (let i = 0; i < N - 2; i++) {
      for (let j = i + 2; j < N; j++) {
        const a = ord[i], b = ord[i + 1], c = ord[j], d = j + 1 < N ? ord[j + 1] : -1;
        if (mat[a][c] + (d >= 0 ? mat[b][d] : 0) > mat[a][b] + (d >= 0 ? mat[c][d] : 0) + 1e-6) {
          for (let l = i + 1, r = j; l < r; l++, r--) [ord[l], ord[r]] = [ord[r], ord[l]];
          imp = true;
        }
      }
    }
  }
  for (let imp = true; imp;) {
    imp = false;
    for (let i = 0; i < N; i++) {
      const x = ord[i], prev = i > 0 ? ord[i - 1] : -1, next = i + 1 < N ? ord[i + 1] : -1;
      const rem = (prev >= 0 && next >= 0 ? mat[prev][next] : 0) - (prev >= 0 ? mat[prev][x] : 0) - (next >= 0 ? mat[x][next] : 0);
      let bp = -1, bd = 1e-6;
      for (let j = 0; j <= N; j++) {
        if (j === i || j === i + 1) continue;
        const p = j > 0 ? ord[j - 1] : -1, q = j < N ? ord[j] : -1;
        const ins = (p >= 0 ? mat[p][x] : 0) + (q >= 0 ? mat[x][q] : 0) - (p >= 0 && q >= 0 ? mat[p][q] : 0);
        if (rem + ins > bd) { bd = rem + ins; bp = j; }
      }
      if (bp >= 0) {
        ord.splice(i, 1);
        ord.splice(bp > i ? bp - 1 : bp, 0, x);
        imp = true;
        break;
      }
    }
  }
  return ord;
}

function quickCompactPrivs(s) {
  const freq = new Map(), fp = new Map();
  for (const m of s.matchAll(/--gamut--[\w-]+/g)) {
    const n = m[0];
    freq.set(n, (freq.get(n) ?? 0) + 1);
    if (!fp.has(n)) fp.set(n, m.index);
  }
  const A1 = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const byFreq = [...freq.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const sorted = [
    ...byFreq.slice(0, 36).sort((a, b) => fp.get(a[0]) - fp.get(b[0])),
    ...byFreq.slice(36).sort((a, b) => fp.get(a[0]) - fp.get(b[0])),
  ];
  const map = new Map();
  sorted.forEach(([n], idx) => {
    map.set(n, idx < 36 ? `--gamut--_${A1[idx]}` : `--gamut--_${A1[Math.floor((idx - 36) / 36)]}${A1[(idx - 36) % 36]}`);
  });
  return s.replace(/--gamut--[\w-]+/g, (m) => map.get(m) ?? m);
}

// Fast Brotli-5 Or-opt hill-climbing over function order (pre-compacted chunks -> zero regex work per probe).
function brotliOrOpt(seedOrd, rawTexts, simMat, compactFn, passes = 2) {
  const N = seedOrd.length;
  const ord = [...seedOrd];
  // Compact once using seed order to get short private names per function without re-running regexes in the loop
  const delim = '\n/*__FN__*/\n';
  const seedCompacted = compactFn(seedOrd.map((i) => rawTexts[i]).join(delim)).split(delim);
  const compByIdx = new Array(N);
  seedOrd.forEach((origIdx, pos) => { compByIdx[origIdx] = seedCompacted[pos] ?? rawTexts[origIdx]; });
  const evalB = (o) => brotliCompressSync(
    o.map((i) => compByIdx[i]).join('\n'),
    { params: { [zlibConst.BROTLI_PARAM_QUALITY]: 5 } },
  ).length;
  let curB = evalB(ord);
  const topPartners = Array.from({ length: N }, (_, i) => {
    const pairs = [];
    for (let j = 0; j < N; j++) if (j !== i) pairs.push([simMat[i][j], j]);
    pairs.sort((a, b) => b[0] - a[0]);
    return pairs.slice(0, 8).map((p) => p[1]);
  });
  for (let pass = 0; pass < passes; pass++) {
    let improved = false;
    const posOf = new Int32Array(N);
    for (let p = 0; p < N; p++) posOf[ord[p]] = p;
    const visitOrder = Array.from({ length: N }, (_, i) => i)
      .filter((i) => rawTexts[i].length >= 250)
      .sort((a, b) => rawTexts[b].length - rawTexts[a].length);
    for (const x of visitOrder) {
      const i = posOf[x];
      const cands = new Set();
      for (const nb of topPartners[x]) {
        const p = posOf[nb];
        cands.add(p);
        if (p + 1 <= N) cands.add(p + 1);
      }
      for (let g = 0; g <= 8; g++) cands.add(Math.round((g * (N - 1)) / 8));
      cands.delete(i);
      cands.delete(i + 1);
      let bestPos = -1, bestScore = curB;
      for (const j of cands) {
        const trial = [...ord];
        trial.splice(i, 1);
        const ins = j > i ? j - 1 : j;
        trial.splice(ins, 0, x);
        const sc = evalB(trial);
        if (sc < bestScore) { bestScore = sc; bestPos = ins; }
      }
      if (bestPos >= 0) {
        ord.splice(i, 1);
        ord.splice(bestPos, 0, x);
        curB = bestScore;
        for (let p = 0; p < N; p++) posOf[ord[p]] = p;
        improved = true;
      }
    }
    if (!improved) break;
  }
  return ord;
}

export function orderFnForBrotli(root, compactFn = quickCompactPrivs) {
  const fns = [];
  root.each((n) => { if (n.type === 'atrule' && n.name === 'function') fns.push(n); });
  const N = fns.length;
  if (N < 4) return;
  const rawTexts = fns.map((n) => n.toString());
  const normTexts = rawTexts.map((t) => t.replace(/--gamut--[\w-]+/g, '--f'));
  const sim4 = buildNgramSim(normTexts, 4, 'cos');
  const baseOrds = [
    solveOrder(sim4, N, 1),
    solveOrder(buildNgramSim(normTexts, 5, 'cos'), N, 1),
    solveOrder(buildNgramSim(normTexts, 6, 'cos'), N, 1),
    solveOrder(sim4, N, 2),
    solveOrder(buildNgramSim(normTexts, 5, 'cos'), N, 2),
    solveOrder(buildNgramSim(normTexts, 3, 'cos'), N, 1),
    solveOrder(buildNgramSim(normTexts, 4, 'jac'), N, 1),
  ];
  const allOrds = [...baseOrds, ...baseOrds.map((o) => [...o].reverse())];
  const scored = allOrds.map((ord) => {
    const compacted = compactFn(ord.map((i) => rawTexts[i]).join('\n'));
    const b9 = brotliCompressSync(compacted, { params: { [zlibConst.BROTLI_PARAM_QUALITY]: 9 } }).length;
    return { ord, compacted, b9 };
  });
  scored.sort((a, b) => a.b9 - b.b9);

  // Hill-climb the top 2 seeds with Brotli-5 Or-opt (only on full-sized sheets so tiny cut sheets stay instant)
  const finals = scored.slice(0, 5).map((c) => ({ ord: c.ord, compacted: c.compacted }));
  if (N >= 16) {
    for (let k = 0; k < Math.min(2, scored.length); k++) {
      const hcOrd = brotliOrOpt(scored[k].ord, rawTexts, sim4, compactFn, 2);
      finals.push({ ord: hcOrd, compacted: compactFn(hcOrd.map((i) => rawTexts[i]).join('\n')) });
    }
  }

  let bestOrd = finals[0].ord, bestB11 = Infinity;
  for (const cand of finals) {
    const b11 = brotliCompressSync(cand.compacted, { params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 } }).length;
    if (b11 < bestB11) { bestB11 = b11; bestOrd = cand.ord; }
  }
  for (const n of fns) n.remove();
  for (const i of bestOrd) root.append(fns[i]);
}

// ---- Main Entry Point (called from compactFnLocals in build-passes.mjs) ----

export const FN_PASSES = [
  ['pow-pq', eliminatePowAndSharePq],
  ['init-dead', propagateInitialAndPruneDead],
  ['none-guards', factorNoneGuards],
  ['live-subroutines', factorLiveSubroutines],
  ['fold-none-defaults', foldNoneGuardDefaults],
  ['strip-local-zero-fb', stripLocalZeroFallbacks],
  ['trim-verified-floats', trimVerifiedFloats],
  ['pure-dyn-templates', propagatePureDynamicTemplates],
  ['alpha-dedup', dedupAlphaEquivFns],
  ['init-dead-2', propagateInitialAndPruneDead],
  ['compact-pub-params', compactBoundPublicParams],
  ['inline-fn-locals', inlineFnLocals],
];

export function optimizeFnSheet(root, { skip = null } = {}) {
  for (const [name, fn] of FN_PASSES) {
    if (skip?.has(name)) continue;
    fn(root);
  }
}
