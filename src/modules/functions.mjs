// Shared @function helpers: depth-indexed typed identity evaluators (evalPool()), balanced parameter
// name extraction (extractParamNames()), AST-level @function subroutine collapsing (optimizeFnSheet()),
// and Brotli-locality function ordering (orderFnForBrotli()).
import { createRequire } from 'node:module';
import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { evalPool as makeEvalPool } from '../lib/fold.mjs';
import { optimizeAstAndHops } from '../vendor/v02-ast-hop-opt.mjs';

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

// Parse a @function's parameter list into [{ raw, name, hasDefault }] preserving balanced parens.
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
  // Compute max positional arg count passed to every private @function so we can safely prune unused default params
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

      // Prune unused default-only parameters in private @functions (only indices >= maxCallArgs[fnNm])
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

// ---- Pass 3: Core Domain Subroutines (None-Guards, CVD/APCA/WCAG, IN0) ----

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
  if (used && firstAnchor) {
    firstAnchor.before(makeFnRule('--gamut--fn-nn', ['--gamut--fn-x'], 'if(style(--gamut--fn-x:none):initial;else:var(--gamut--fn-x))'));
  }
}

function factorCvdApcaWcag(root) {
  const cvdSpecs = [
    {
      name: '--gamut--fn-cp',
      re: /clamp\(0,r \+ ([^*]+)\*\(-\.84771\*r \+ 1\.0526\*g - \.20487\*b\),1\) clamp\(0,g \+ \1\*\(\.1145\*r - \.21372\*g \+ \.099216\*b\),1\) clamp\(0,b \+ \1\*\(-\.003882\*r - \.048116\*g \+ \.051998\*b\),1\)\/(1|alpha)/g,
      body: 'clamp(0,r + var(--gamut--fn-s)*(-.84771*r + 1.0526*g - .20487*b),1) clamp(0,g + var(--gamut--fn-s)*(.1145*r - .21372*g + .099216*b),1) clamp(0,b + var(--gamut--fn-s)*(-.003882*r - .048116*g + .051998*b),1)',
    },
    {
      name: '--gamut--fn-cd',
      re: /clamp\(0,r \+ ([^*]+)\*\(-\.63268\*r \+ \.86065\*g - \.22797\*b\),1\) clamp\(0,g \+ \1\*\(\.28008\*r - \.3275\*g \+ \.047413\*b\),1\) clamp\(0,b \+ \1\*\(-\.01182\*r \+ \.04294\*g - \.031119\*b\),1\)\/(1|alpha)/g,
      body: 'clamp(0,r + var(--gamut--fn-s)*(-.63268*r + .86065*g - .22797*b),1) clamp(0,g + var(--gamut--fn-s)*(.28008*r - .3275*g + .047413*b),1) clamp(0,b + var(--gamut--fn-s)*(-.01182*r + .04294*g - .031119*b),1)',
    },
    {
      name: '--gamut--fn-ct',
      re: /clamp\(0,r \+ ([^*]+)\*\(\.25553\*r - \.076749\*g - \.17878\*b\),1\) clamp\(0,g \+ \1\*\(-\.078411\*r - \.069191\*g \+ \.1476\*b\),1\) clamp\(0,b \+ \1\*\(\.004733\*r \+ \.69137\*g - \.6961\*b\),1\)\/(1|alpha)/g,
      body: 'clamp(0,r + var(--gamut--fn-s)*(.25553*r - .076749*g - .17878*b),1) clamp(0,g + var(--gamut--fn-s)*(-.078411*r - .069191*g + .1476*b),1) clamp(0,b + var(--gamut--fn-s)*(.004733*r + .69137*g - .6961*b),1)',
    },
  ];
  let cvdAnchor = null;
  for (const spec of cvdSpecs) {
    let used = false;
    root.walkAtRules('function', (a) => {
      walkFnTexts(a, (txt) => txt.replace(spec.re, (_, sev, alf) => {
        used = true;
        if (!cvdAnchor) cvdAnchor = a;
        return `${spec.name}(${sev})/${alf}`;
      }));
    });
    if (used && cvdAnchor) cvdAnchor.before(makeFnRule(spec.name, ['--gamut--fn-s'], spec.body));
  }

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

  const fns = fnMap(root);
  const bnd0 = fns.get('--gamut--sv-bnd0');
  const bnd1 = fns.get('--gamut--sv-bnd1');
  if (bnd0 && bnd1) {
    const invRe = /color\(from color\(from color\(from (color\(from var\(--[\w-]+\) srgb-linear g 0 0\/calc\(\.5 \+ \.5\*r\)\)) srgb-linear exp\(log\(max\(0,exp\(\(\.47 \+ \.18\*alpha\)\*log\(r\)\) \+ \(4\*alpha - 3\)\*(var\(--[\w-]+\))\)\)\/\(\.52 \+ \.1\*alpha\)\) exp\(log\(max\(0,exp\(\(\.47 \+ \.18\*alpha\)\*log\(g\)\) \+ \(4\*alpha - 3\)\*\2\)\)\/\(\.52 \+ \.1\*alpha\)\) exp\(log\(max\(0,exp\(\(\.47 \+ \.18\*alpha\)\*log\(b\)\) \+ \(4\*alpha - 3\)\*\2\)\)\/\(\.52 \+ \.1\*alpha\)\)\/1\) srgb-linear calc\(r - \.26183\*max\(0,\.022 - r\)\) calc\(g - \.26183\*max\(0,\.022 - g\)\) calc\(b - \.26183\*max\(0,\.022 - b\)\)\/1\) srgb-linear none calc\(sign\(r\)\*exp\(log\(abs\(r\)\)\/3\)\) 0\/1\)/;
    bnd1.removeAll();
    const bnd1Params = [...extractParamNames(bnd1.params)];
    if (bnd1Params.length === 2) {
      bnd1.append(postcss.decl({ prop: 'result', value: `--gamut--sv-bnd0(var(${bnd1Params[0]}),var(${bnd1Params[1]}))` }));
    }
    let bnd2Used = false;
    for (const targetName of ['--gamut-apca-text', '--gamut-brand-repair']) {
      const fn = fns.get(targetName);
      if (!fn) continue;
      walkFnTexts(fn, (txt) => txt.replace(invRe, (_, argC, argF) => {
        const callee = targetName === '--gamut-apca-text' ? (bnd2Used = true, '--gamut--fn-bnd2') : '--gamut--sv-bnd0';
        return `color(from ${callee}(${argC},${argF}) srgb-linear none r 0/1)`;
      }));
    }
    if (bnd2Used) {
      bnd1.after(makeFnRule('--gamut--fn-bnd2', ['--gamut--fn-a', '--gamut--fn-b'], '--gamut--sv-bnd0(var(--gamut--fn-a),var(--gamut--fn-b))'));
    }
  }

  // Share APCA pole between apca-text & brand-repair + apca-text's 2x pass-check
  const ap = fns.get('--gamut-apca-text'), br = fns.get('--gamut-brand-repair');
  if (ap && br && bnd0) {
    ap.before(makeFnRule(
      '--gamut--fn-apole',
      ['--gamut--fn-b0', '--gamut--fn-b1', '--gamut--fn-q'],
      'color-mix(in srgb-linear,color(from var(--gamut--fn-p0) srgb-linear r none 0/1),color(from --gamut--fn-bnd2(color(from var(--gamut--fn-p0) srgb-linear g 0 0/calc(.5 + .5*r)),var(--gamut--fn-q)) srgb-linear none r 0/1))',
      {
        returnType: '<color>',
        decls: [[
          '--gamut--fn-p0',
          'color(from color(from color-mix(in srgb-linear,color(from var(--gamut--fn-b0) srgb-linear min(r,g,b) max(r,g,b) none/1),color(from var(--gamut--fn-b1) srgb-linear none none r/1)) srgb-linear min(r,b) max(g,b) 0/1) srgb-linear max(0,sign(1 - exp(.65*log(g)) - (exp(.56*log(r)) - .046135))) calc(r + max(0,sign(1 - exp(.65*log(g)) - (exp(.56*log(r)) - .046135)))*(g - r)) 0/1)',
        ]],
      },
    ));
    getSupportsBox(ap).walkDecls('--gamut--ap-pole', (d) => {
      d.value = '--gamut--fn-apole(var(--gamut--ap-b0),var(--gamut--ap-b1),var(--gamut--ap-q))';
    });
    getSupportsBox(br).walkDecls('--gamut--br-pole', (d) => {
      d.value = '--gamut--fn-apole(color(from --gamut--sv-la0(var(--gamut--br-bg),var(--gamut--br-sev)) srgb-linear calc(r + exp(1.414*log(max(0,.022 - r)))) calc(g + exp(1.414*log(max(0,.022 - g)))) calc(b + exp(1.414*log(max(0,.022 - b))))/1),color(from --gamut--sv-la1(var(--gamut--br-bg),var(--gamut--br-sev)) srgb-linear calc(r + exp(1.414*log(max(0,.022 - r)))) 0 0/1),var(--gamut--br-q))';
    });

    const apBox = getSupportsBox(ap);
    const chkRe = /color-mix\(in srgb-linear,color\(from color-mix\(in srgb-linear,color\(from (var\(--gamut--ap-b[01]\)) srgb-linear var\(--gamut--ap-p56\)\),color\(from (var\(--gamut--ap-ar[01]\)) srgb-linear calc\(-2\*exp\(\.57\*log\(r \+ exp\(1\.414\*log\(max\(0,\.022 - r\)\)\)\)\)\) calc\(-2\*exp\(\.57\*log\(g \+ exp\(1\.414\*log\(max\(0,\.022 - g\)\)\)\)\)\) calc\(-2\*exp\(\.57\*log\(b \+ exp\(1\.414\*log\(max\(0,\.022 - b\)\)\)\)\)\)\/1\)\) srgb-linear var\(--gamut--ap-pass\)\),color\(from color-mix\(in srgb-linear,color\(from \2 srgb-linear calc\(2\*exp\(\.62\*log\(r \+ exp\(1\.414\*log\(max\(0,\.022 - r\)\)\)\)\)\) calc\(2\*exp\(\.62\*log\(g \+ exp\(1\.414\*log\(max\(0,\.022 - g\)\)\)\)\)\) calc\(2\*exp\(\.62\*log\(b \+ exp\(1\.414\*log\(max\(0,\.022 - b\)\)\)\)\)\)\/1\),color\(from \1 srgb-linear var\(--gamut--ap-p65\)\)\) srgb-linear var\(--gamut--ap-pass\)\)\)/g;
    let apChkUsed = false;
    if (apBox) apBox.walkDecls('result', (d) => {
      d.value = d.value.replace(chkRe, (_, bVar, arVar) => {
        apChkUsed = true;
        return `--gamut--fn-apchk(${bVar},${arVar},var(--gamut--ap-q))`;
      });
    });
    if (apChkUsed) {
      ap.before(makeFnRule(
        '--gamut--fn-apchk',
        ['--gamut--fn-b', '--gamut--fn-ar', '--gamut--fn-q'],
        'color-mix(in srgb-linear,color(from color-mix(in srgb-linear,color(from var(--gamut--fn-b) srgb-linear calc(2*exp(.56*log(r))) calc(2*exp(.56*log(g))) calc(2*exp(.56*log(b)))/1),color(from var(--gamut--fn-ar) srgb-linear calc(-2*exp(.57*log(r + exp(1.414*log(max(0,.022 - r)))))) calc(-2*exp(.57*log(g + exp(1.414*log(max(0,.022 - g)))))) calc(-2*exp(.57*log(b + exp(1.414*log(max(0,.022 - b))))))/1)) srgb-linear var(--gamut--fn-ps)),color(from color-mix(in srgb-linear,color(from var(--gamut--fn-ar) srgb-linear calc(2*exp(.62*log(r + exp(1.414*log(max(0,.022 - r)))))) calc(2*exp(.62*log(g + exp(1.414*log(max(0,.022 - g)))))) calc(2*exp(.62*log(b + exp(1.414*log(max(0,.022 - b))))))/1),color(from var(--gamut--fn-b) srgb-linear calc(-2*exp(.65*log(r))) calc(-2*exp(.65*log(g))) calc(-2*exp(.65*log(b)))/1)) srgb-linear var(--gamut--fn-ps)))',
        { decls: [['--gamut--fn-ps', 'min(1,sign(r - var(--gamut--fn-q)) + 1) min(1,sign(g - var(--gamut--fn-q)) + 1) min(1,sign(b - var(--gamut--fn-q)) + 1)/1']] },
      ));
    }
  }

  // Factor wcag-cvd's repeated 3-CVD luminance pack + derive --gamut--wc-rpd from --gamut--wc-pd (1.5 - alpha) when present
  const wc = fns.get('--gamut-wcag-cvd');
  if (wc) {
    const wcBox = getSupportsBox(wc);
    let hasPd = false;
    wcBox.walkDecls('--gamut--wc-pd', () => { hasPd = true; });
    if (hasPd) {
      wcBox.walkDecls('--gamut--wc-rpd', (d) => {
        if (d.value.includes('--gamut--wc-pole')) {
          d.value = 'color(from var(--gamut--wc-pd) srgb-linear none none none/calc(1.5 - alpha))';
        }
      });
    }
    const wcLumRe = /color-mix\(in srgb-linear,color-mix\(in srgb-linear,color\(from (var\(--gamut--wc-(?:bg|in)\)) srgb-linear var\(--gamut--wc-wy\) none 0\/1\),color\(from color\(from \1 srgb-linear var\(--gamut--wc-obs1\)\) srgb-linear none var\(--gamut--wc-wy\) 0\/1\)\),color\(from color\(from \1 srgb-linear var\(--gamut--wc-obs2\)\) srgb-linear none none calc\(2\*var\(--gamut--wc-wy\)\)\/1\)\)/g;
    let wcMatches = 0;
    wcBox.walkDecls((d) => {
      if (d.prop !== '--gamut--wc-b0' && d.prop !== '--gamut--wc-ub') return;
      wcMatches += (d.value.match(wcLumRe) || []).length;
    });
    if (wcMatches >= 2) {
      wcBox.walkDecls((d) => {
        if (d.prop !== '--gamut--wc-b0' && d.prop !== '--gamut--wc-ub') return;
        d.value = d.value.replace(wcLumRe, (_, cVar) => `${d.prop === '--gamut--wc-b0' ? '--gamut--fn-wcl' : '--gamut--fn-wcl1'}(${cVar},var(--gamut--wc-sev))`);
      });
      wc.before(makeFnRule(
        '--gamut--fn-wcl',
        ['--gamut--fn-c', '--gamut--fn-s'],
        'color-mix(in srgb-linear,color-mix(in srgb-linear,color(from var(--gamut--fn-c) srgb-linear calc(.2126*r + .7152*g + .0722*b) none 0/1),color(from color(from var(--gamut--fn-c) srgb-linear --gamut--fn-cp(var(--gamut--fn-s))/alpha) srgb-linear none calc(.2126*r + .7152*g + .0722*b) 0/1)),color(from color(from var(--gamut--fn-c) srgb-linear --gamut--fn-cd(var(--gamut--fn-s))/alpha) srgb-linear none none calc(2*(.2126*r + .7152*g + .0722*b))/1))',
      ));
      emitTrampolines(wc, '--gamut--fn-wcl', ['--gamut--fn-c', '--gamut--fn-s'], 1);
    }
  }
}

const IN0_OKLAB_TAIL = 'l calc(a*(1 + 999*max(0,sign(.05 - hypot(a,b))))) calc(b*(1 + 999*max(0,sign(.05 - hypot(a,b)))))/calc(1 - .5*max(0,sign(.05 - hypot(a,b))))';
const IN0_OKLCH_TAIL = 'round(l,1e-6) calc(c/(1 + 1998*(1 - alpha))) calc(h)/1';

function rewriteIn0Tree(s, onHit) {
  if (!s.includes('999*max(0,sign(.05 - hypot(a,b)))')) return s;
  return rewriteCalls(s, 'oklch', (inner) => {
    if (inner.startsWith('from oklab(') && inner.endsWith(`) ${IN0_OKLCH_TAIL}`)) {
      const okClose = findClose(inner, 10);
      if (okClose > 0 && inner.slice(okClose + 1).trim() === IN0_OKLCH_TAIL) {
        const okInner = inner.slice(11, okClose);
        if (okInner.startsWith('from ') && okInner.endsWith(` ${IN0_OKLAB_TAIL}`)) {
          const src = okInner.slice(5, okInner.length - IN0_OKLAB_TAIL.length).trim();
          onHit();
          return `--gamut--fit-in0-fn(${src})`;
        }
      }
    }
    const rec = rewriteIn0Tree(inner, onHit);
    return rec === inner ? null : `oklch(${rec})`;
  });
}

function factorIn0(root) {
  let in0Used = false, in0Anchor = null;
  root.walkAtRules('function', (a) => {
    walkFnTexts(a, (txt) => rewriteIn0Tree(txt, () => {
      in0Used = true;
      if (!in0Anchor) in0Anchor = a;
    }));
  });
  if (in0Used && in0Anchor) {
    in0Anchor.before(makeFnRule(
      '--gamut--fit-in0-fn',
      ['--gamut--fn-a'],
      `oklch(from oklab(from var(--gamut--fn-a) ${IN0_OKLAB_TAIL}) ${IN0_OKLCH_TAIL})`,
    ));
  }
}

// ---- Pass 4: Active-Set 3D GMA Solver Unification (ONE shared solver for BOTH init & step!) ----

function factorActiveSetGma(root) {
  const fns = fnMap(root);
  const m3s = fns.get('--gamut--m3-step'), m3 = fns.get('--gamut-minde-3d');
  const c2s = fns.get('--gamut--c2-as'), c2 = fns.get('--gamut-ciede2000-fit');
  if (!m3s || !m3 || !c2s || !c2) return;

  const m3Box = getSupportsBox(m3), c2Box = getSupportsBox(c2);
  const m3Map = new Map(), c2Map = new Map();
  m3Box.walkDecls((d) => { if (d.prop.startsWith('--gamut--as-')) m3Map.set(d.prop, d.value); });
  c2Box.walkDecls((d) => { if (d.prop.startsWith('--gamut--as-')) c2Map.set(d.prop, d.value); });
  const sharedDecls = [];
  const AS_SHARED = new Set();
  for (const [k, v] of m3Map) {
    if (c2Map.get(k) === v) {
      AS_SHARED.add(k);
      sharedDecls.push([k, v]);
    }
  }
  if (sharedDecls.length < 18) return;

  // Unified active-set step helper holding all byte-identical --gamut--as-* decls ONCE.
  // Both --gamut--m3-step and --gamut--c2-as delegate directly to --gamut--fn-as1 (100% dynamic-scoped).
  const asParams = ['--gamut--fn-px', '--gamut--fn-d0', '--gamut--fn-s0', '--gamut--fn-dxm', '--gamut--fn-hd', '--gamut--fn-gm'];
  const stepBody = 'color(from color-mix(in srgb-linear,var(--gamut--fn-px),color-mix(in srgb-linear,color(from var(--gamut--fn-dx0) srgb-linear var(--gamut--as-dk)),color(from color-mix(in srgb-linear,color(from color(from var(--gamut--fn-s0) srgb-linear var(--gamut--as-sc)) srgb-linear var(--gamut--as-la)),color(from color-mix(in srgb-linear,color(from var(--gamut--fn-dx0) srgb-linear var(--gamut--as-of)),color(from color(from color(from color-mix(in srgb-linear,color(from var(--gamut--fn-s0) srgb-linear var(--gamut--as-li2)),color(from color(from var(--gamut--fn-d0) srgb-linear var(--gamut--fn-hd)) srgb-linear var(--gamut--as-ld))) srgb-linear var(--gamut--as-eh)) srgb-linear var(--gamut--fn-gm)) srgb-linear var(--gamut--as-oe))) srgb-linear var(--gamut--as-ld))) srgb-linear var(--gamut--as-cr)))) srgb-linear var(--gamut--as-j))';

  m3s.before(makeFnRule(
    '--gamut--fn-as',
    asParams,
    stepBody,
    {
      returnType: '<color>',
      decls: [
        ...sharedDecls,
        ['--gamut--fn-dx0', 'color(from color(from color-mix(in srgb-linear,color(from var(--gamut--fn-s0) srgb-linear var(--gamut--as-ls)),color(from var(--gamut--fn-d0) srgb-linear var(--gamut--as-ld))) srgb-linear var(--gamut--as-eh)) srgb-linear var(--gamut--fn-dxm))'],
      ],
    },
  ));
  emitTrampolines(m3s, '--gamut--fn-as', asParams, 1, { returnType: '<color>' });

  m3s.params = '--gamut--m3-step(--gamut--m3-px <color>:transparent,--gamut--m3-d0:color-mix(in srgb-linear,color(from var(--gamut--m3-px) srgb-linear var(--gamut--m3-lm)/1),var(--gamut--m3-t)),--gamut--m3-s0:color(from color(from var(--gamut--m3-px) srgb-linear var(--gamut--m3-lm)/var(--gamut--m3-fx)) srgb-linear var(--gamut--m3-sb))) returns <color>';
  m3s.removeAll();
  m3s.append(postcss.decl({ prop: 'result', value: '--gamut--fn-as1(var(--gamut--m3-px),var(--gamut--m3-d0),var(--gamut--m3-s0),var(--gamut--m3-dxm),var(--gamut--m3-hd),var(--gamut--m3-gm))' }));

  c2s.params = '--gamut--c2-as(--gamut--c2-x0,--gamut--c2-s0,--gamut--c2-d0) returns <color>';
  c2s.removeAll();
  c2s.append(postcss.decl({ prop: 'result', value: '--gamut--fn-as1(var(--gamut--c2-x0),var(--gamut--c2-d0),var(--gamut--c2-s0),var(--gamut--c2-t-dxm),var(--gamut--c2-t-hd),var(--gamut--c2-t-gm))' }));

  // Remove any moved --gamut--as-* decl from m3/c2 only when no remaining decl in that function references it
  // directly (closure over transitively referenced --gamut--as-* names so e.g. m3 warm-start keeps what it needs).
  for (const box of [m3Box, c2Box]) {
    const keep = new Set();
    const otherVals = [];
    box.walkDecls((d) => { if (!AS_SHARED.has(d.prop)) otherVals.push(d.value); });
    const seed = otherVals.join('\n');
    for (const k of AS_SHARED) if (seed.includes(k)) keep.add(k);
    let changed = true;
    while (changed) {
      changed = false;
      for (const k of [...keep]) {
        const val = (box === m3Box ? m3Map : c2Map).get(k) ?? '';
        for (const dep of AS_SHARED) {
          if (!keep.has(dep) && val.includes(dep)) { keep.add(dep); changed = true; }
        }
      }
    }
    box.walkDecls((d) => { if (AS_SHARED.has(d.prop) && !keep.has(d.prop)) d.remove(); });
  }
}

// ---- Pass 5: Unified OkLab Gamut Coefficients + Wide-Gamut RGB Matrices + Adaptive/OkHSL Collapses ----

function factorOkhslAndFitGamuts(root) {
  const fns = fnMap(root);

  // 1. Unify 3x duplicated @container style(--gamut-target: ...) in okhsl, okhsl-from, okhsv
  //    AND 6x if(style(--gamut--lin: ...)) in fit-adaptive into ONE shared gamut coeff table!
  const okTargets = ['--gamut-okhsl', '--gamut-okhsl-from', '--gamut-okhsv'].map((n) => fns.get(n)).filter(Boolean);
  const fitAd = fns.get('--gamut--fit-adaptive');
  if (okTargets.length === 3) {
    const firstOk = okTargets[0];
    firstOk.before(makeFnRule(
      '--gamut--ok-tgt',
      [],
      'var(--gamut--fn-t)',
      {
        decls: [['--gamut--fn-t', 'srgb']],
        containers: [
          ['style(--gamut-target:display-p3)', [['--gamut--fn-t', 'display-p3-linear']]],
          ['style(--gamut-target:rec2020)', [['--gamut--fn-t', 'rec2020']]],
          ['style(--gamut-target:a98-rgb)', [['--gamut--fn-t', 'a98-rgb']]],
        ],
      },
    ));
    // 6-row gamut matrix coefficient table (6-digit sRGB for okhsl-from, 4-digit wide gamuts for exact adaptive!)
    const COEF_TABLES = [
      ['--gamut--oc1', 'if(style(--gamut--fn-t:display-p3-linear):-2.257;style(--gamut--fn-t:rec2020):-1.246;style(--gamut--fn-t:a98-rgb):-1.622;style(--gamut--fn-t:prophoto-rgb):-.98795;else:-3.30771)'],
      ['--gamut--oc2', 'if(style(--gamut--fn-t:display-p3-linear):.1294;style(--gamut--fn-t:rec2020):.1065;style(--gamut--fn-t:a98-rgb):.06794;style(--gamut--fn-t:prophoto-rgb):.2496;else:.23097)'],
      ['--gamut--oc4', 'if(style(--gamut--fn-t:display-p3-linear):2.413;style(--gamut--fn-t:rec2020):2.163;style(--gamut--fn-t:a98-rgb):2.61;style(--gamut--fn-t:prophoto-rgb):1.9344;else:2.60976)'],
      ['--gamut--oc5', 'if(style(--gamut--fn-t:display-p3-linear):-.3223;style(--gamut--fn-t:rec2020):-.2785;style(--gamut--fn-t:a98-rgb):-.3413;style(--gamut--fn-t:prophoto-rgb):-.22732;else:-.341319)'],
      ['--gamut--oc7', 'if(style(--gamut--fn-t:display-p3-linear):-.508;style(--gamut--fn-t:rec2020):-.4545;style(--gamut--fn-t:a98-rgb):-.567;style(--gamut--fn-t:prophoto-rgb):-.35754;else:-.703419)'],
      ['--gamut--oc8', 'if(style(--gamut--fn-t:display-p3-linear):1.534;style(--gamut--fn-t:rec2020):1.503;style(--gamut--fn-t:a98-rgb):1.623;style(--gamut--fn-t:prophoto-rgb):1.4416;else:1.70761)'],
    ];
    firstOk.before(makeFnRule(
      '--gamut--ok-kc',
      ['--gamut--fn-t', '--gamut--fn-k'],
      COEF_TABLES.map(([, v], idx) => (idx < 5 ? `style(--gamut--fn-k:${idx}):${v}` : `else:${v}`)).join(';').replace(/^/, 'if(') + ')',
    ));
    const OC_PROPS = new Set(COEF_TABLES.map(([p]) => p));
    for (const okFn of okTargets) {
      const box = getSupportsBox(okFn);
      box.walkAtRules('container', (c) => {
        if (c.params.includes('--gamut-target:')) c.remove();
      });
      box.prepend(postcss.decl({ prop: '--gamut--fn-gt', value: '--gamut--ok-tgt()' }));
      box.walkDecls((d) => {
        if (!OC_PROPS.has(d.prop)) return;
        const idx = COEF_TABLES.findIndex(([p]) => p === d.prop);
        d.value = `--gamut--ok-kc(var(--gamut--fn-gt),${idx})`;
      });
    }
    if (fitAd) {
      const parsed = parseParamEntries(fitAd.params);
      if (parsed) {
        const nextEntries = parsed.entries.map((e) => {
          const idx = COEF_TABLES.findIndex(([p]) => p === e.name);
          if (idx >= 0) return { ...e, raw: `${e.name}:--gamut--ok-kc(var(--gamut--lin),${idx})` };
          return e;
        });
        fitAd.params = `${parsed.head}${nextEntries.map((e) => e.raw).join(',')}${parsed.tail}`;
      }
    }
  }

  // 3. Share wide-gamut linear RGB matrix (--gamut--sec-r/g/b) across fit-ray-trace, fit-edge-seeker, screen-edge!
  const secFns = ['--gamut--fit-ray-trace', '--gamut--fit-edge-seeker', '--gamut-screen-edge'].map((n) => fns.get(n)).filter(Boolean);
  if (secFns.length >= 2) {
    const anchor = secFns[0];
    anchor.before(makeFnRule(
      '--gamut--fit-sec',
      ['--gamut--fn-t', '--gamut--fn-k'],
      'if(style(--gamut--fn-k:0):if(style(--gamut--fn-t:rec2020):calc(r + .32928*(g - r) + .043313*(b - r));style(--gamut--fn-t:a98-rgb):calc(r + .28487*(g - r));style(--gamut--fn-t:prophoto-rgb):calc(r + .33015*(g - r) + .14057*(b - r));else:r);style(--gamut--fn-k:1):if(style(--gamut--fn-t:rec2020):calc(g + .069097*(r - g) + .011362*(b - g));style(--gamut--fn-t:prophoto-rgb):calc(g + .098366*(r - g) + .028163*(b - g));else:g);else:if(style(--gamut--fn-t:rec2020):calc(b + .016391*(r - b) + .088013*(g - b));style(--gamut--fn-t:a98-rgb):calc(b + .041162*(g - b));style(--gamut--fn-t:prophoto-rgb):calc(b + .016875*(r - b) + .11766*(g - b));else:b))',
    ));
    const rRe = /if\(style\((--[\w-]+):rec2020\):calc\(r \+ \.32928\*\(g - r\) \+ \.043313\*\(b - r\)\);style\(\1:a98-rgb\):calc\(r \+ \.28487\*\(g - r\)\)(?:;style\(\1:prophoto-rgb\):calc\(r \+ \.33015\*\(g - r\) \+ \.14057\*\(b - r\)\))?;else:(?:r|initial)\)/g;
    const gRe = /if\(style\((--[\w-]+):rec2020\):calc\(g \+ \.069097\*\(r - g\) \+ \.011362\*\(b - g\)\);style\(\1:a98-rgb\):g(?:;style\(\1:prophoto-rgb\):calc\(g \+ \.098366\*\(r - g\) \+ \.028163\*\(b - g\)\))?;else:(?:g|initial)\)/g;
    const bRe = /if\(style\((--[\w-]+):rec2020\):calc\(b \+ \.016391\*\(r - b\) \+ \.088013\*\(g - b\)\);style\(\1:a98-rgb\):calc\(b \+ \.041162\*\(g - b\)\)(?:;style\(\1:prophoto-rgb\):calc\(b \+ \.016875\*\(r - b\) \+ \.11766\*\(g - b\)\))?;else:(?:b|initial)\)/g;
    for (const f of secFns) {
      walkFnTexts(f, (txt) => txt
        .replace(rRe, (_, v) => `--gamut--fit-sec(var(${v}),0)`)
        .replace(gRe, (_, v) => `--gamut--fit-sec(var(${v}),1)`)
        .replace(bRe, (_, v) => `--gamut--fit-sec(var(${v}),2)`));
    }
  }

  // 4. Shared hexagon Newton step across --gamut--ad-s2-fn (2x) and --gamut--fit-edge-seeker (2x) (only 1 trampoline!)
  const s2 = fns.get('--gamut--ad-s2-fn'), es = fns.get('--gamut--fit-edge-seeker');
  if (s2 && es) {
    s2.before(makeFnRule(
      '--gamut--fit-hx',
      ['--gamut--fn-x', '--gamut--fn-b', '--gamut--fn-c', '--gamut--fn-d'],
      'color(from color-mix(in var(--gamut--fn-c),color(from var(--gamut--fn-x) var(--gamut--fn-c) r none none/1),color(from oklch(from color-mix(in oklch,color-mix(in oklch,oklch(from color(from color(from var(--gamut--fn-x) var(--gamut--fn-g)) var(--gamut--fn-d)) none none h/1),oklch(from color(from color(from color(from var(--gamut--fn-x) var(--gamut--fn-c) calc(r + .001) 0 0/1) var(--gamut--fn-g)) var(--gamut--fn-d)) calc(h/360) none none/none)),var(--gamut--fn-b)) none none none/calc(.5 - clamp(-3,.001*(mod(h - (c - .25)*720 + 540,360) - 180)/(mod(l*360 - h + 540,360) - 180),3)/8)) var(--gamut--fn-c) none calc(alpha) none/none)) var(--gamut--fn-c) calc(r + 8*g - 4) 0 0/1)',
      { returnType: '<color>', decls: [['--gamut--fn-g', 'var(--gamut--fn-c) progress(abs(r - 3),1,2) calc(progress(abs(r - 2),2,1) + progress(r,6,7)) calc(progress(abs(r - 4),2,1) + progress(r,0,-1))/1']] },
    ));
    emitTrampolines(s2, '--gamut--fit-hx', ['--gamut--fn-x', '--gamut--fn-b', '--gamut--fn-c', '--gamut--fn-d'], 1, { returnType: '<color>' });
    const hxRe = /color\(from color-mix\(in (var\(--[\w-]+\)),color\(from (var\(--[\w-]+\)) \1 r none none\/1\),color\(from oklch\(from color-mix\(in oklch,color-mix\(in oklch,oklch\(from color\(from color\(from \2 var\(--[\w-]+\)\) (var\(--[\w-]+\))\) none none h\/1\),oklch\(from color\(from color\(from color\(from \2 var\(--[\w-]+\)\) var\(--[\w-]+\)\) \3\) calc\(h\/360\) none none\/none\)\),(var\(--[\w-]+\))\) var\(--[\w-]+\)\) \1 none calc\(alpha\) none\/none\)\) \1 calc\(r \+ 8\*g - 4\) 0 0\/1\)/g;
    for (const f of [s2, es]) {
      let c = 0;
      walkFnTexts(f, (txt) => txt.replace(hxRe, (_, cVar, xVar, dVar, bVar) => `${c++ === 0 ? '--gamut--fit-hx' : '--gamut--fit-hx1'}(${xVar},${bVar},${cVar},${dVar})`));
    }
  }

  // 5. ok-getcs: 3x Halley polynomial -> 1 helper; okhsl/okhsl-from: S_T polynomial; okhsl/okhsv/ok-cusp: LMS matrix
  const getcs = fns.get('--gamut--ok-getcs');
  if (getcs) {
    const halRe = /calc\(\.5 \+ \.05\*\(\(1 - (var\(--[\w-]+\)) - (var\(--[\w-]+\))\)\*8\*l\*l\*l \+ \1\*a\*a\*a \+ \2\*b\*b\*b\)\) calc\(\(1 - \1 - \2\)\*\(2\*l - alpha\)\*4\*l\*l \+ \1\*\(a - alpha\)\*a\*a \+ \2\*\(b - alpha\)\*b\*b\) calc\(\(1 - \1 - \2\)\*\(2\*l - alpha\)\*\(2\*l - alpha\)\*2\*l \+ \1\*\(a - alpha\)\*\(a - alpha\)\*a \+ \2\*\(b - alpha\)\*\(b - alpha\)\*b\)\/1/g;
    let halUsed = false;
    walkFnTexts(getcs, (txt) => txt.replace(halRe, (_, u, v) => { halUsed = true; return `--gamut--ok-hal(${u},${v})`; }));
    if (halUsed) {
      getcs.before(makeFnRule('--gamut--ok-hal', ['--gamut--fn-u', '--gamut--fn-v'], 'calc(.5 + .05*((1 - var(--gamut--fn-u) - var(--gamut--fn-v))*8*l*l*l + var(--gamut--fn-u)*a*a*a + var(--gamut--fn-v)*b*b*b)) calc((1 - var(--gamut--fn-u) - var(--gamut--fn-v))*(2*l - alpha)*4*l*l + var(--gamut--fn-u)*(a - alpha)*a*a + var(--gamut--fn-v)*(b - alpha)*b*b) calc((1 - var(--gamut--fn-u) - var(--gamut--fn-v))*(2*l - alpha)*(2*l - alpha)*2*l + var(--gamut--fn-u)*(a - alpha)*(a - alpha)*a + var(--gamut--fn-v)*(b - alpha)*(b - alpha)*b)/1'));
    }
  }
  const stRe = /oklab\(from (var\(--[\w-]+\)) calc\(\.11517 \+ 1\/\(7\.4478 \+ 4\.159\*b \+ a\*\(-2\.1956 \+ 1\.752\*b \+ a\*\(-2\.137 - 10\.023\*b \+ a\*\(-4\.2489 \+ 5\.3877\*b \+ 4\.6989\*a\)\)\)\)\) calc\(\.1124 \+ 1\/\(1\.6132 - \.68124\*b \+ a\*\(\.40371 \+ \.90148\*b \+ a\*\(-\.27088 \+ \.61224\*b \+ a\*\(\.0029922 - \.454\*b - \.14662\*a\)\)\)\)\) none\/none\)/g;
  let stUsed = false, stAnchor = null;
  for (const nm of ['--gamut-okhsl', '--gamut-okhsl-from']) {
    const f = fns.get(nm);
    if (!f) continue;
    walkFnTexts(f, (txt) => txt.replace(stRe, (_, aVar) => { stUsed = true; if (!stAnchor) stAnchor = f; return `--gamut--ok-stfn(${aVar})`; }));
  }
  if (stUsed && stAnchor) {
    stAnchor.before(makeFnRule('--gamut--ok-stfn', ['--gamut--fn-a'], 'oklab(from var(--gamut--fn-a) calc(.11517 + 1/(7.4478 + 4.159*b + a*(-2.1956 + 1.752*b + a*(-2.137 - 10.023*b + a*(-4.2489 + 5.3877*b + 4.6989*a))))) calc(.1124 + 1/(1.6132 - .68124*b + a*(.40371 + .90148*b + a*(-.27088 + .61224*b + a*(.0029922 - .454*b - .14662*a))))) none/none)'));
  }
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
}

// ---- Pass 5B: evalPool Identity Wrapper Dedup ----

function factorRelightAndEvalPool(root) {
  const fns = fnMap(root);

  // Deduplicate redundant single-use/always-valid evalPool identity wrappers!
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
}

// ---- Pass 5C: Shared Bradford Whitepoints + HDR xyz3 Pack + Target-Space Selector ----

function factorBradfordHdrAndTarget(root) {
  const fns = fnMap(root);

  // 1. Share Bradford whitepoint lookup table inside --gamut-adapt (36 style() branches -> 18)
  const ad = fns.get('--gamut-adapt');
  if (ad && ad.toString().includes('.94138') && ad.toString().includes('1.1922')) {
    const box = getSupportsBox(ad);
    ad.before(makeFnRule(
      '--gamut--fn-bwp',
      ['--gamut--fn-w', '--gamut--fn-c'],
      'if(style(--gamut--fn-c:0):if(style(--gamut--fn-w:d65):.94138;style(--gamut--fn-w:a):1.1922;style(--gamut--fn-w:fl2):1.0454;style(--gamut--fn-w:e):1.0001;style(--gamut--fn-w:d75):.91856;else:.99637);style(--gamut--fn-c:1):if(style(--gamut--fn-w:d65):1.0404;style(--gamut--fn-w:a):.90246;style(--gamut--fn-w:fl2):.99414;style(--gamut--fn-w:e):1;style(--gamut--fn-w:d75):1.046;else:1.0204);else:if(style(--gamut--fn-w:d65):1.0898;style(--gamut--fn-w:a):.34061;style(--gamut--fn-w:fl2):.66396;style(--gamut--fn-w:e):1;style(--gamut--fn-w:d75):1.2311;else:.81854))',
    ));
    let fromVar = null, toVar = null;
    box.walkDecls((d) => {
      if (d.prop === '--gamut-from') fromVar = d.prop;
      if (d.prop === '--gamut-to') toVar = d.prop;
    });
    if (fromVar && toVar) {
      box.walkDecls('result', (d) => {
        if (d.value.includes('.8951*x + .2664*y - .1614*z')) {
          d.value = `color(from color(from var(--gamut-in,black) xyz-d65 calc((.8951*x + .2664*y - .1614*z)*--gamut--fn-bwp(var(${toVar},d50),0)/--gamut--fn-bwp(var(${fromVar},d65),0)) calc((-.7502*x + 1.7135*y + .0367*z)*--gamut--fn-bwp(var(${toVar},d50),1)/--gamut--fn-bwp(var(${fromVar},d65),1)) calc((.0389*x - .0685*y + 1.0296*z)*--gamut--fn-bwp(var(${toVar},d50),2)/--gamut--fn-bwp(var(${fromVar},d65),2))/alpha) xyz-d65 calc(.98699*x - .14705*y + .15996*z) calc(.43231*x + .51836*y + .049291*z) calc(-.0085287*x + .040043*y + .96849*z)/alpha)`;
        }
      });
    }
  }

  // 2. Share --gamut--rec2100-xyz3 across jzazbz, jzczhz, ictcp (replaces 16 ev-n0/ev-p0 decls + 3 color-mix packs)
  const jz = fns.get('--gamut-jzazbz'), jc = fns.get('--gamut-jzczhz'), ic = fns.get('--gamut-ictcp');
  if (jz && jc && ic) {
    jz.before(makeFnRule(
      '--gamut--rec2100-xyz3',
      ['--gamut--fn-a', '--gamut--fn-b', '--gamut--fn-c', '--gamut--fn-d', '--gamut--fn-k'],
      'color(from color-mix(in xyz-d65,color(xyz-d65 --gamut--ev-n0(var(--gamut--fn-a,0)) --gamut--ev-n0(var(--gamut--fn-b,0)) --gamut--ev-n0(var(--gamut--fn-c,0))),color(xyz-d65 --gamut--ev-p0(var(--gamut--fn-a,0%)) calc(--gamut--ev-p0(var(--gamut--fn-b,0%))*var(--gamut--fn-k)) calc(--gamut--ev-p0(var(--gamut--fn-c,0%))*var(--gamut--fn-k)))) xyz-d65 calc(2*x) calc(2*y) calc(2*z)/var(--gamut--fn-d,1))',
    ));
    const jzBox = getSupportsBox(jz), jcBox = getSupportsBox(jc), icBox = getSupportsBox(ic);
    const jzP = [...extractParamNames(jz.params)], jcP = [...extractParamNames(jc.params)], icP = [...extractParamNames(ic.params)];
    if (jzP.length === 4 && jcP.length === 4 && icP.length === 4) {
      jzBox.walkDecls('result', (d) => {
        const m = d.value.match(/^(--gamut--[\w-]+)\(color\(from color-mix\(in xyz-d65,.*\)\)$/);
        if (m) d.value = `${m[1]}(--gamut--rec2100-xyz3(var(${jzP[0]},0),var(${jzP[1]},0),var(${jzP[2]},0),var(${jzP[3]},1),.21))`;
      });
      jcBox.walkDecls('result', (d) => {
        const idx = d.value.indexOf(' xyz-d65 x calc(y*cos(');
        const m = d.value.match(/^(--gamut--[\w-]+)\(color\(from /);
        if (idx > 0 && m) {
          d.value = `${m[1]}(color(from --gamut--rec2100-xyz3(var(${jcP[0]},0),var(${jcP[1]},0),0,var(${jcP[3]},1),.26)${d.value.slice(idx)}`;
        }
      });
      icBox.walkDecls('result', (d) => {
        const idx = d.value.indexOf(' xyz-d65 calc(x + .008609037*y');
        const m = d.value.match(/^color\(from (--gamut--[\w-]+)\(color\(from /);
        if (idx > 0 && m) {
          d.value = `color(from ${m[1]}(color(from --gamut--rec2100-xyz3(var(${icP[0]},0),var(${icP[1]},0),var(${icP[2]},0),var(${icP[3]},1),.5)${d.value.slice(idx)}`;
        }
      });
    }
  }

  // 3. Share linear target-space resolver across fit-screen & fit-gradient
  const fs = fns.get('--gamut-fit-screen'), fg = fns.get('--gamut-fit-gradient');
  if (fs && fg) {
    fs.before(makeFnRule(
      '--gamut--fit-lin',
      ['--gamut--fn-t'],
      'if(style(--gamut--fn-t:srgb):srgb-linear;style(--gamut--fn-t:display-p3):display-p3-linear;style(--gamut--fn-t:rec2020):rec2020;style(--gamut--fn-t:a98-rgb):a98-rgb;style(--gamut--fn-t:prophoto-rgb):prophoto-rgb;else:var(--gamut--fn-s))',
      {
        decls: [['--gamut--fn-s', 'srgb-linear']],
      },
    ));
    const linFn = fns.get('--gamut--fit-lin') ?? fs.prev();
    if (linFn && fnNameOf(linFn) === '--gamut--fit-lin') {
      const m1 = postcss.atRule({ name: 'media', params: '(color-gamut:p3)', raws: { before: '\n', between: '', after: '' } });
      m1.append(postcss.decl({ prop: '--gamut--fn-s', value: 'display-p3-linear' }));
      const m2 = postcss.atRule({ name: 'media', params: '(color-gamut:rec2020)', raws: { before: '\n', between: '', after: '' } });
      m2.append(postcss.decl({ prop: '--gamut--fn-s', value: 'rec2020' }));
      linFn.append(m1, m2);
      const fsBox = getSupportsBox(fs);
      const fsTgt = [...extractParamNames(fs.params)][1];
      if (fsTgt) {
        fsBox.walkAtRules('media', (m) => m.remove());
        fsBox.walkDecls((d) => {
          if (d.prop === '--gamut--lin') d.value = `--gamut--fit-lin(var(${fsTgt}))`;
          else if (d.prop === '--gamut--screen') d.remove();
        });
      }
      const fgBox = getSupportsBox(fg);
      const fgTgt = [...extractParamNames(fg.params)][3];
      if (fgTgt) {
        fgBox.walkDecls((d) => {
          if (d.prop === '--gamut--lin') d.value = `--gamut--fit-lin(var(${fgTgt}))`;
        });
      }
    }
  }
}

// ---- Pass 9B: Depth-Guarded Safe Local & Default-Param Inliner (eliminates hundreds of local var names for Brotli-11) ----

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

function inlineFnLocals(root, { budget = 1200, maxUses = 7, maxDeclLen = 8000, maxDepth = 31 } = {}) {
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

// ---- Pass 6: LUTs (Unified lut3 + lut-filmic) ----

function factorLuts(root) {
  const fns = fnMap(root);
  const lf = fns.get('--gamut-lut-filmic');
  if (lf && lf.params.includes('--gamut-lut-r') && getSupportsBox(lf).toString().includes('.871 + .04287')) {
    lf.before(makeFnRule(
      '--gamut--fn-lf1',
      ['--gamut--fn-x <number>:0'],
      'calc(.871 + .04287*var(--gamut--fn-a) + (1 - var(--gamut--fn-d))*(.731/(var(--gamut--fn-b) + .5207) - .6183/(var(--gamut--fn-b) + .2718)) + var(--gamut--fn-d)*(.731/(var(--gamut--fn-b) + .5832) - .6183/(var(--gamut--fn-b) + .3343)))',
      {
        decls: [
          ['--gamut--fn-a', 'clamp(0,var(--gamut--fn-x),1)'],
          ['--gamut--fn-b', 'min(.9375,round(down,var(--gamut--fn-a),.0625))'],
          ['--gamut--fn-d', 'calc((var(--gamut--fn-a) - var(--gamut--fn-b))/.0625)'],
        ],
      },
    ));
    const box = getSupportsBox(lf);
    box.removeAll();
    box.append(postcss.decl({
      prop: 'result',
      value: 'color(srgb --gamut--fn-lf1(var(--gamut-lut-r,0)) --gamut--fn-lf1(var(--gamut-lut-g,0)) --gamut--fn-lf1(var(--gamut-lut-b,0)))',
    }));
  }

  const lc = fns.get('--gamut-lut-cine'), lk = fns.get('--gamut-lut-kodak');
  if (lc && lk && lc.params.includes('--gamut-lut-r') && lc.toString().includes('.92 + ') && lk.toString().includes('.15 + .85*')) {
    lc.before(makeFnRule(
      '--gamut--fn-lv',
      ['--gamut--fn-r <number>', '--gamut--fn-g <number>', '--gamut--fn-b <number>', '--gamut--fn-m'],
      'if(style(--gamut--fn-m:kodak):color(srgb clamp(0,.94*var(--gamut--fn-rs) + .08*var(--gamut--fn-gs) - .02*var(--gamut--fn-bs) + .04*var(--gamut--fn-yk)*(1 - var(--gamut--fn-yk)),1) calc(.03*var(--gamut--fn-rs) + .96*var(--gamut--fn-gs) + .01*var(--gamut--fn-bs)) clamp(0,-.04*var(--gamut--fn-rs) + .08*var(--gamut--fn-gs) + .92*var(--gamut--fn-bs) + .05*(1 - var(--gamut--fn-yk))*(1 - var(--gamut--fn-yk)),1));else:color(srgb min(1,var(--gamut--fn-r)*(.92 + var(--gamut--fn-yc)*(.32 - .02*var(--gamut--fn-yc))) + .05*var(--gamut--fn-yc)*var(--gamut--fn-yc)) min(1,var(--gamut--fn-g)*(1.02 + .04*(1 - var(--gamut--fn-yc))*(1 - var(--gamut--fn-yc))) + .03*(1 - var(--gamut--fn-yc))*(1 - var(--gamut--fn-yc))) min(1,var(--gamut--fn-b)*(1.16 + var(--gamut--fn-yc)*(.1*var(--gamut--fn-yc) - .44)) + .08*(1 - var(--gamut--fn-yc))*(1 - var(--gamut--fn-yc)))))',
      {
        returnType: '<color>',
        decls: [
          ['--gamut--fn-rs', 'calc(var(--gamut--fn-r)*(.15 + .85*var(--gamut--fn-r)*(3 - 2*var(--gamut--fn-r))))'],
          ['--gamut--fn-gs', 'calc(var(--gamut--fn-g)*(.15 + .85*var(--gamut--fn-g)*(3 - 2*var(--gamut--fn-g))))'],
          ['--gamut--fn-bs', 'calc(var(--gamut--fn-b)*(.15 + .85*var(--gamut--fn-b)*(3 - 2*var(--gamut--fn-b))))'],
          ['--gamut--fn-yk', 'calc(.299*var(--gamut--fn-r) + .587*var(--gamut--fn-g) + .114*var(--gamut--fn-b))'],
          ['--gamut--fn-yc', 'calc(.2126*var(--gamut--fn-r) + .7152*var(--gamut--fn-g) + .0722*var(--gamut--fn-b))'],
        ],
      },
    ));
    lc.before(makeFnRule(
      '--gamut--fn-lut3',
      ['--gamut--fn-ir <number>:0', '--gamut--fn-ig <number>:0', '--gamut--fn-ib <number>:0', '--gamut--fn-m:cine'],
      'color-mix(in srgb,color-mix(in srgb,--gamut--fn-lv(var(--gamut--fn-r0),var(--gamut--fn-g0),var(--gamut--fn-b0),var(--gamut--fn-m)),--gamut--fn-lv(calc(var(--gamut--fn-r0) + .0625*var(--gamut--fn-a1)),calc(var(--gamut--fn-g0) + .0625*var(--gamut--fn-b1)),calc(var(--gamut--fn-b0) + .0625*var(--gamut--fn-c1)),var(--gamut--fn-m)) calc((var(--gamut--fn-hi) - var(--gamut--fn-md))/max(1e-30,1 - var(--gamut--fn-md))*100%)),color-mix(in srgb,--gamut--fn-lv(calc(var(--gamut--fn-r0) + .0625*var(--gamut--fn-a2)),calc(var(--gamut--fn-g0) + .0625*var(--gamut--fn-b2)),calc(var(--gamut--fn-b0) + .0625*var(--gamut--fn-c2)),var(--gamut--fn-m)),--gamut--fn-lv(calc(var(--gamut--fn-r0) + .0625),calc(var(--gamut--fn-g0) + .0625),calc(var(--gamut--fn-b0) + .0625),var(--gamut--fn-m)) calc(var(--gamut--fn-w3)/max(1e-30,var(--gamut--fn-md))*100%)) calc(var(--gamut--fn-md)*100%))',
      {
        returnType: '<color>',
        decls: [
          ['--gamut--fn-rc', 'clamp(0,var(--gamut--fn-ir),1)'],
          ['--gamut--fn-r0', 'min(.9375,round(down,var(--gamut--fn-rc),.0625))'],
          ['--gamut--fn-fr', 'calc(16*(var(--gamut--fn-rc) - var(--gamut--fn-r0)))'],
          ['--gamut--fn-gc', 'clamp(0,var(--gamut--fn-ig),1)'],
          ['--gamut--fn-g0', 'min(.9375,round(down,var(--gamut--fn-gc),.0625))'],
          ['--gamut--fn-fg', 'calc(16*(var(--gamut--fn-gc) - var(--gamut--fn-g0)))'],
          ['--gamut--fn-bc', 'clamp(0,var(--gamut--fn-ib),1)'],
          ['--gamut--fn-b0', 'min(.9375,round(down,var(--gamut--fn-bc),.0625))'],
          ['--gamut--fn-fb', 'calc(16*(var(--gamut--fn-bc) - var(--gamut--fn-b0)))'],
          ['--gamut--fn-p1', 'calc(1 - max(0,sign(var(--gamut--fn-fg) - var(--gamut--fn-fr))))'],
          ['--gamut--fn-p2', 'calc(1 - max(0,sign(var(--gamut--fn-fb) - var(--gamut--fn-fg))))'],
          ['--gamut--fn-p3', 'calc(1 - max(0,sign(var(--gamut--fn-fb) - var(--gamut--fn-fr))))'],
          ['--gamut--fn-a1', 'calc(var(--gamut--fn-p1)*var(--gamut--fn-p3))'],
          ['--gamut--fn-b1', 'calc((1 - var(--gamut--fn-p1))*var(--gamut--fn-p2))'],
          ['--gamut--fn-c1', 'calc(1 - var(--gamut--fn-a1) - var(--gamut--fn-b1))'],
          ['--gamut--fn-a2', 'calc(var(--gamut--fn-p1) + var(--gamut--fn-p3) - var(--gamut--fn-a1))'],
          ['--gamut--fn-b2', 'calc(1 - var(--gamut--fn-p1)*(1 - var(--gamut--fn-p2)))'],
          ['--gamut--fn-c2', 'calc(1 - var(--gamut--fn-p3)*var(--gamut--fn-p2))'],
          ['--gamut--fn-hi', 'max(var(--gamut--fn-fr),var(--gamut--fn-fg),var(--gamut--fn-fb))'],
          ['--gamut--fn-w3', 'min(var(--gamut--fn-fr),var(--gamut--fn-fg),var(--gamut--fn-fb))'],
          ['--gamut--fn-md', 'calc(var(--gamut--fn-fr) + var(--gamut--fn-fg) + var(--gamut--fn-fb) - var(--gamut--fn-hi) - var(--gamut--fn-w3))'],
        ],
      },
    ));
    const lcBox = getSupportsBox(lc), lkBox = getSupportsBox(lk);
    lcBox.removeAll();
    lcBox.append(postcss.decl({ prop: 'result', value: '--gamut--fn-lut3(var(--gamut-lut-r,0),var(--gamut-lut-g,0),var(--gamut-lut-b,0),cine)' }));
    lkBox.removeAll();
    lkBox.append(postcss.decl({ prop: 'result', value: '--gamut--fn-lut3(var(--gamut-lut-r,0),var(--gamut-lut-g,0),var(--gamut-lut-b,0),kodak)' }));
  }
}

// ---- Pass 7: Paint-Unmix, Spectral-Mix, Color-Mix-Paint, Bt2390, Color-Equal ----

function factorPaintSpectralSmall(root) {
  const fns = fnMap(root);

  const bt = fns.get('--gamut-bt2390-pq');
  if (bt && bt.toString().includes('1.008779')) {
    bt.before(makeFnRule('--gamut--rec2100-oetf', ['--gamut--fn-x'], 'exp(78.84375*log(1.008779 - .1728418/(1 + 18.6875*exp(.1593018*log(max(1e-30,var(--gamut--fn-x))) - 1.467223))))'));
    const box = getSupportsBox(bt);
    const keepDecls = [];
    box.walkDecls((d) => { if (d.prop.startsWith('--gamut-pq-')) keepDecls.push(d.clone()); });
    box.removeAll();
    for (const d of keepDecls) box.append(d);
    for (const [prop, value] of [
      ['--gamut--pq-m', '--gamut--rec2100-oetf(var(--gamut-pq-master,1000))'],
      ['--gamut--pq-d0', '--gamut--rec2100-oetf(var(--gamut-pq-display,203))'],
      ['--gamut--pq-mb', '--gamut--rec2100-oetf(var(--gamut-pq-master-black,0))'],
      ['--gamut--pq-db', '--gamut--rec2100-oetf(var(--gamut-pq-display-black,0))'],
      ['--gamut--pq-d', 'min(var(--gamut--pq-m),var(--gamut--pq-d0))'],
      ['--gamut--pq-ks', 'calc(1.5*var(--gamut--pq-d) - .5*var(--gamut--pq-m))'],
      ['--gamut--pq-e2', 'calc(min(var(--gamut-pq-signal,.5806889),var(--gamut--pq-ks)) + (var(--gamut--pq-d) - var(--gamut--pq-ks))*(1 - exp(3*log(max(1e-30,1 - progress(var(--gamut-pq-signal,.5806889),var(--gamut--pq-ks),var(--gamut--pq-m)))))))'],
      ['result', 'calc(var(--gamut--pq-e2) + (var(--gamut--pq-db) - var(--gamut--pq-mb))*exp(4*log(max(1e-30,(var(--gamut--pq-m) - var(--gamut--pq-e2))/max(1e-8,var(--gamut--pq-m) - var(--gamut--pq-mb))))))'],
    ]) box.append(postcss.decl({ prop, value }));
  }

  const pu = fns.get('--gamut-paint-unmix');
  if (pu && pu.toString().includes('.025*(r + 1/r - 2)')) {
    pu.before(makeFnRule('--gamut--fn-cross', ['--gamut--fn-a', '--gamut--fn-b', '--gamut--fn-qa', '--gamut--fn-qb'], 'color-mix(in srgb-linear,color-mix(in srgb-linear,color(from color-mix(in srgb-linear,color(from var(--gamut--fn-a) srgb-linear g b r/1),color(from var(--gamut--fn-b) srgb-linear b r g/1)) srgb-linear calc(r*r) calc(g*g) calc(b*b)/1),color(from color-mix(in srgb-linear,color(from var(--gamut--fn-a) srgb-linear b r g/1),color(from var(--gamut--fn-b) srgb-linear g b r/1)) srgb-linear calc(-1*r*r) calc(-1*g*g) calc(-1*b*b)/1)),color-mix(in srgb-linear,var(--gamut--fn-qa),color(from var(--gamut--fn-qb) srgb-linear calc(-1*r) calc(-1*g) calc(-1*b)/1)))'));
    pu.before(makeFnRule('--gamut--fn-pudot', ['--gamut--fn-u', '--gamut--fn-v', '--gamut--fn-d'], 'color-mix(in srgb-linear,color-mix(in srgb-linear,color(from color-mix(in srgb-linear,var(--gamut--fn-u),var(--gamut--fn-v)) srgb-linear calc(r*r + g*g + b*b) 0 0/1),color(from var(--gamut--fn-v) srgb-linear calc(-.25*(r*r + g*g + b*b)) 0 0/1)),var(--gamut--fn-d))'));
    const box = getSupportsBox(pu);
    const crossRe = /^color-mix\(in srgb-linear,color-mix\(in srgb-linear,color\(from color-mix\(in srgb-linear,color\(from (var\(--[\w-]+\)) srgb-linear g b r\/1\),color\(from (var\(--[\w-]+\)) srgb-linear b r g\/1\)\) srgb-linear var\(--[\w-]+\)\),color\(from color-mix\(in srgb-linear,color\(from \1 srgb-linear b r g\/1\),color\(from \2 srgb-linear g b r\/1\)\) srgb-linear var\(--[\w-]+\)\)\),color-mix\(in srgb-linear,(var\(--[\w-]+\)),color\(from (var\(--[\w-]+\)) srgb-linear var\(--[\w-]+\)\)\)\)$/;
    const dotRe = /color-mix\(in srgb-linear,color-mix\(in srgb-linear,color\(from color-mix\(in srgb-linear,(var\(--[\w-]+\)),(var\(--[\w-]+\))\) srgb-linear var\(--[\w-]+\)\),(?:var\(--[\w-]+\)|color\(from \2 srgb-linear var\(--[\w-]+\)\))\),(var\(--[\w-]+\))\)/g;
    box.walkDecls((d) => {
      const m = d.value.match(crossRe);
      if (m) { d.value = `--gamut--fn-cross(${m[1]},${m[2]},${m[3]},${m[4]})`; return; }
      if (d.value.includes('round(down,15*max(0,r)')) {
        d.value = d.value.replace(dotRe, (_, u, v, dVar) => `--gamut--fn-pudot(${u},${v},${dVar})`);
      }
    });
  }

  const sm = fns.get('--gamut-spectral-mix');
  if (sm) {
    const bandRe = /color\(from color-mix\(in xyz,color-mix\(in xyz,color\(from color\(from (var\(--[\w-]+\)) xyz (var\(--[\w-]+\))\) xyz (var\(--[\w-]+\))\),(var\(--[\w-]+\))\),color-mix\(in xyz,color\(from color\(from (var\(--[\w-]+\)) xyz \2\) xyz \3\),(var\(--[\w-]+\))\)\) xyz (var\(--[\w-]+\))\/1\)/g;
    let smUsed = false;
    walkFnTexts(sm, (txt) => txt.replace(bandRe, (_, g, k, i, p, h, r) => { smUsed = true; return `--gamut--fn-smb(${g},${h},${k},${p},${r})`; }));
    if (smUsed) {
      sm.before(makeFnRule('--gamut--fn-smb', ['--gamut--fn-g', '--gamut--fn-h', '--gamut--fn-k', '--gamut--fn-p', '--gamut--fn-r'], 'color(from color-mix(in xyz,color-mix(in xyz,color(from color(from var(--gamut--fn-g) xyz var(--gamut--fn-k)) xyz calc((hypot(1,x) - x)*(hypot(1,x) - x)*(hypot(1,x) - x)/(4*hypot(1,x))) calc((hypot(1,y) - y)*(hypot(1,y) - y)*(hypot(1,y) - y)/(4*hypot(1,y))) calc((hypot(1,z) - z)*(hypot(1,z) - z)*(hypot(1,z) - z)/(4*hypot(1,z)))/none),var(--gamut--fn-p)),color-mix(in xyz,color(from color(from var(--gamut--fn-h) xyz var(--gamut--fn-k)) xyz calc((hypot(1,x) - x)*(hypot(1,x) - x)*(hypot(1,x) - x)/(4*hypot(1,x))) calc((hypot(1,y) - y)*(hypot(1,y) - y)*(hypot(1,y) - y)/(4*hypot(1,y))) calc((hypot(1,z) - z)*(hypot(1,z) - z)*(hypot(1,z) - z)/(4*hypot(1,z)))/none),var(--gamut--fn-r))) xyz calc(1/(1 + x + sqrt(x*(x + 2)))) calc(1/(1 + y + sqrt(y*(y + 2)))) calc(1/(1 + z + sqrt(z*(z + 2))))/1)'));
    }
  }

  const pm = fns.get('--gamut--color-mix-paint');
  if (pm) {
    const pmRe = /color\(from color-mix\(in srgb-linear,color\(from color\(from (var\(--[\w-]+\)) (var\(--[\w-]+\))\/(var\(--[\w-]+\))\) (var\(--[\w-]+\))\),color\(from color\(from (var\(--[\w-]+\)) \2\/(var\(--[\w-]+\))\) \4\)\) (var\(--[\w-]+\))\)/g;
    let pmUsed = false;
    walkFnTexts(pm, (txt) => txt.replace(pmRe, (_, g, m, k, i, h, l) => { pmUsed = true; return `--gamut--fn-pm(${g},${h},${m},${k},${l})`; }));
    if (pmUsed) {
      pm.before(makeFnRule('--gamut--fn-pm', ['--gamut--fn-g', '--gamut--fn-h', '--gamut--fn-m', '--gamut--fn-k', '--gamut--fn-l'], 'color(from color-mix(in srgb-linear,color(from color(from var(--gamut--fn-g) var(--gamut--fn-m)/var(--gamut--fn-k)) srgb-linear calc((1 - r)*(1 - r)/(2*r)) calc((1 - g)*(1 - g)/(2*g)) calc((1 - b)*(1 - b)/(2*b))/alpha),color(from color(from var(--gamut--fn-h) var(--gamut--fn-m)/var(--gamut--fn-l)) srgb-linear calc((1 - r)*(1 - r)/(2*r)) calc((1 - g)*(1 - g)/(2*g)) calc((1 - b)*(1 - b)/(2*b))/alpha)) srgb-linear calc(1/(1 + r + sqrt(r*r + 2*r))) calc(1/(1 + g + sqrt(g*g + 2*g))) calc(1/(1 + b + sqrt(b*b + 2*b))))'));
    }
    // Also factor the 18x 7-basis spectral channels inside paint-mix!
    const p7Re = /max\(1e-16,min\(r,g,b\)\*(-?[\de.-]+) ([+-]) min\(g,b\)\*([\de.-]+) ([+-]) min\(r,b\)\*([\de.-]+) ([+-]) min\(r,g\)\*([\de.-]+) ([+-]) r\*([\de.-]+) ([+-]) g\*([\de.-]+) ([+-]) b\*([\de.-]+)\)/g;
    let p7Used = false;
    const sgn = (op, n) => (op === '-' ? `-${n}` : n);
    walkFnTexts(pm, (txt) => txt.replace(p7Re, (_, a, o1, b, o2, c, o3, d, o4, e, o5, f, o6, g) => {
      p7Used = true;
      return `--gamut--fn-p7(${a},${sgn(o1, b)},${sgn(o2, c)},${sgn(o3, d)},${sgn(o4, e)},${sgn(o5, f)},${sgn(o6, g)})`;
    }));
    if (p7Used) {
      pm.before(makeFnRule('--gamut--fn-p7', ['--gamut--fn-a', '--gamut--fn-b', '--gamut--fn-c', '--gamut--fn-d', '--gamut--fn-e', '--gamut--fn-f', '--gamut--fn-g'], 'max(1e-16,min(r,g,b)*var(--gamut--fn-a) + min(g,b)*var(--gamut--fn-b) + min(r,b)*var(--gamut--fn-c) + min(r,g)*var(--gamut--fn-d) + r*var(--gamut--fn-e) + g*var(--gamut--fn-f) + b*var(--gamut--fn-g))'));
    }
  }
}

// ---- Pass 8: Low-Trampoline Mix, Interpolate, Layers, Contrast-Color ----

function factorMixInterpContrastLayers(root) {
  const fns = fnMap(root);

  // 1. contrast-color: 6x candidate contrast + single 6-candidate if() winner selector (0 trampolines, deletes --cc-f1..6 + premult tree!)
  const cc = fns.get('--gamut-contrast-color');
  if (cc) {
    const box = getSupportsBox(cc);
    const candRe = /^color\(from color-mix\(in xyz-d65,color\(from color-mix\(in srgb,(var\(--[\w-]+\)),color-mix\(in srgb,(var\(--[\w-]+\)),color\(from \1 srgb (var\(--[\w-]+\))\)\)\) xyz-d65 (var\(--[\w-]+\))\),(var\(--[\w-]+\))\) xyz-d65 (var\(--[\w-]+\))\)$/;
    let cc1Used = false;
    box.walkDecls((d) => {
      const m = d.value.match(candRe);
      if (m) { cc1Used = true; d.value = `--gamut--fn-cc1(${m[1]},${m[2]},${m[5]})`; }
    });
    if (cc1Used) {
      cc.before(makeFnRule('--gamut--fn-cc1', ['--gamut--fn-c', '--gamut--fn-bg', '--gamut--fn-bl'], 'color(from color-mix(in xyz-d65,color(from color-mix(in srgb,var(--gamut--fn-c),color-mix(in srgb,var(--gamut--fn-bg),color(from var(--gamut--fn-c) srgb none none none/calc(1 - alpha)))) xyz-d65 log(max(0,y) + .05) none none/none),var(--gamut--fn-bl)) xyz-d65 abs(x - y) none none/none)'));
    }
    if (box.toString().includes('--gamut--cc-f1') && box.toString().includes('--gamut--cc-f6')) {
      const cckParams = [
        '--gamut--fn-f1 <color>', '--gamut--fn-f2 <color>', '--gamut--fn-f3 <color>',
        '--gamut--fn-f4 <color>', '--gamut--fn-f5 <color>', '--gamut--fn-f6 <color>',
        '--gamut--fn-c1', '--gamut--fn-c2', '--gamut--fn-c3',
        '--gamut--fn-c4', '--gamut--fn-c5', '--gamut--fn-c6', '--gamut--fn-fb',
      ];
      cc.before(makeFnRule(
        '--gamut--fn-cck',
        cckParams,
        'if(style(--gamut--fn-f1:color(xyz-d65 1 0 0)):var(--gamut--fn-c1);style(--gamut--fn-f2:color(xyz-d65 1 0 0)):var(--gamut--fn-c2);style(--gamut--fn-f3:color(xyz-d65 1 0 0)):var(--gamut--fn-c3);style(--gamut--fn-f4:color(xyz-d65 1 0 0)):var(--gamut--fn-c4);style(--gamut--fn-f5:color(xyz-d65 1 0 0)):var(--gamut--fn-c5);style(--gamut--fn-f6:color(xyz-d65 1 0 0)):var(--gamut--fn-c6);else:var(--gamut--fn-fb))',
      ));
      const drop = new Set(['--gamut--cc-f1', '--gamut--cc-f2', '--gamut--cc-f3', '--gamut--cc-f4', '--gamut--cc-f5', '--gamut--cc-f6', '--gamut--cc-l', '--gamut--cc-n', '--gamut--cc-pa', '--gamut--cc-f']);
      let resD = null;
      box.walkDecls((d) => {
        if (drop.has(d.prop)) d.remove();
        else if (d.prop === 'result') resD = d;
      });
      if (resD) {
        const flg = (i) => `color(from color-mix(in xyz-d65,var(--gamut--cc-d${i}),var(--gamut--cc-th)) xyz-d65 min(1,sign(x - z) + 1) 0 0/1)`;
        resD.before(postcss.decl({ prop: '--gamut--cc-th', value: '--gamut--ev-t1(color(from color-mix(in xyz-d65,color(from var(--gamut--cc-m) xyz-d65 none z none/none),color(from var(--gamut--cc-t) xyz-d65 x none z/none)) xyz-d65 none none calc(y + z*(x - y) - (1 - z)*.000005)/none))' }));
        resD.before(postcss.decl({ prop: '--gamut--cc-wb', value: 'color(from color(from color-mix(in xyz-d65,var(--gamut--cc-lb),color(from var(--gamut--cc-t) xyz-d65 x none z/none)) xyz-d65 none none none/clamp(0,sign(abs(.04879 - y) - (y + 2.9957 + z*min(0,x - (y + 2.9957)))) + 1,1)) srgb alpha alpha alpha/1)' }));
        resD.value = `--gamut--fn-cck(${[1, 2, 3, 4, 5, 6].map(flg).join(',')},${[1, 2, 3, 4, 5, 6].map((i) => `var(--gamut--cc-c${i})`).join(',')},var(--gamut--cc-wb))`;
      }
    }
  }

  // 2. color-mix: collapse 24 q/o/w/v + 700 B rem + 700 B g into 1 pct-parser helper + 2-step mix helper (only 1 trampoline!)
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
    // 2-step sequential mix helper (folds 2 colors at once -> 3 calls for 5 steps -> only 1-2 trampolines!)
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
      if (d.prop === '--gamut-mix-count') keepDecls.push(d.clone());
      else if (d.prop.startsWith('--gamut-mix-pct-')) {
        const m = d.value.match(/^--gamut--fn-nn\((var\(--[\w-]+\))\)$/);
        pctRaw.set(d.prop, m ? m[1] : `var(${d.prop},none)`);
        if (!m) keepDecls.push(d.clone());
      }
    });
    box.removeAll();
    for (const d of keepDecls) box.append(d);
    const newDecls = [
      ['--gamut--mx-sp', 'in var(--gamut-space,oklab)'],
      ['--gamut--mx-n', 'var(--gamut-mix-count,2)'],
      ...[1, 2, 3, 4, 5, 6].map((i) => [`--gamut--mx-v${i}`, `--gamut--fn-mp(${pctRaw.get(`--gamut-mix-pct-${i}`) ?? `var(--gamut-mix-pct-${i},none)`},${i - 1},var(--gamut--mx-n))`]),
      ['--gamut--mx-rem', 'calc((100 - min(100,max(0,var(--gamut--mx-v1)) + max(0,var(--gamut--mx-v2)) + max(0,var(--gamut--mx-v3)) + max(0,var(--gamut--mx-v4)) + max(0,var(--gamut--mx-v5)) + max(0,var(--gamut--mx-v6))))/max(1,max(0,sign(-.5 - var(--gamut--mx-v1))) + max(0,sign(-.5 - var(--gamut--mx-v2))) + max(0,sign(-.5 - var(--gamut--mx-v3))) + max(0,sign(-.5 - var(--gamut--mx-v4))) + max(0,sign(-.5 - var(--gamut--mx-v5))) + max(0,sign(-.5 - var(--gamut--mx-v6)))))'],
      ['--gamut--mx-g', '--gamut--ev-p0(calc(max(0,sign(max(var(--gamut--mx-v1),var(--gamut--mx-v2),var(--gamut--mx-v3),var(--gamut--mx-v4),var(--gamut--mx-v5),var(--gamut--mx-v6)) - 100.5))*200%))'],
      ...[1, 2, 3, 4, 5, 6].map((i) => [`--gamut--mx-p${i}`, `calc(max(0,var(--gamut--mx-v${i})) + max(0,sign(-.5 - var(--gamut--mx-v${i})))*var(--gamut--mx-rem))`]),
      ['--gamut--mx-T', 'calc(var(--gamut--mx-p1) + var(--gamut--mx-p2) + var(--gamut--mx-p3) + var(--gamut--mx-p4) + var(--gamut--mx-p5) + var(--gamut--mx-p6))'],
      ['--gamut--mx-P3', '(var(--gamut--mx-p1) + var(--gamut--mx-p2) + var(--gamut--mx-p3))'],
      ['--gamut--mx-P5', '(var(--gamut--mx-P3) + var(--gamut--mx-p4) + var(--gamut--mx-p5))'],
      ['--gamut--mx-c3', '--gamut--ev-t0(--gamut--fn-m2(var(--gamut--mx-sp),var(--gamut-mix-1,transparent),var(--gamut-mix-2),var(--gamut-mix-3),var(--gamut--mx-p1),var(--gamut--mx-p2),var(--gamut--mx-p3)))'],
      ['--gamut--mx-c5', '--gamut--ev-t1(--gamut--fn-m21(var(--gamut--mx-sp),var(--gamut--mx-c3),var(--gamut-mix-4),var(--gamut-mix-5),var(--gamut--mx-P3),var(--gamut--mx-p4),var(--gamut--mx-p5)))'],
      ['--gamut--mx-u6', 'color-mix(var(--gamut--mx-sp),var(--gamut--mx-c5) calc((var(--gamut--mx-P5) + 1 - sign(var(--gamut--mx-T)))/(var(--gamut--mx-T) + 2*(1 - sign(var(--gamut--mx-T))))*100%),var(--gamut-mix-6))'],
      ['--gamut--mx-c6', 'var(--gamut--mx-u6,var(--gamut--mx-c5))'],
      ['result', 'if(style(--gamut-space:paint):--gamut--color-mix-paint();else:color-mix(var(--gamut--mx-sp),var(--gamut--mx-c6) calc(min(100,round(var(--gamut--mx-T),.001))*1%),color-mix(var(--gamut--mx-sp),var(--gamut--mx-c6) 100%,var(--gamut-mix-1,transparent) 0%) var(--gamut--mx-g)))'],
    ];
    for (const [prop, value] of newDecls) box.append(postcss.decl({ prop, value }));
  }

  // 3. color-layers: 2-step Porter-Duff helper (only 1 trampoline instead of 4, untyped for full precision!)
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

  // 4. color-interpolate: 4-stop helper (only 1 trampoline instead of 6!) + compact invalid gate!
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
      else if (/^var\(--gamut-stop-\d,/.test(d.value)) stopVars.push(d.prop);
      else if (/^var\(--gamut-at-1,0\)$/.test(d.value) || /var\(--gamut-at-[2-8],-infinity\)/.test(d.value)) posVars.push(d.prop);
    });
    let resDecl = null;
    box.walkDecls('result', (d) => { if (d.value.includes('color-mix(')) resDecl = d; });
    if (spVar && kVar && jVar && stopVars.length === 8 && posVars.length === 8 && resDecl) {
      const gateIdx = resDecl.value.indexOf(' 100%,color-mix(in srgb,');
      if (gateIdx > 0) {
        const gateTail = resDecl.value.slice(gateIdx);
        // Native @function if(style(--i:...)) stop selector: zero branchless 7-step fold, zero trampolines!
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
}

// ---- Pass 8B: Zero-24-bit-Packer Collapse of --gamut-readable-text (alpha = .75 + r/4 + native if()) ----

function factorReadableText(root) {
  const fns = fnMap(root);
  const rt = fns.get('--gamut-readable-text');
  if (!rt || !rt.toString().includes('--gamut--rt-pk') || !rt.toString().includes('--gamut--rt-up')) return;
  const box = getSupportsBox(rt);
  let p1Var = null;
  box.walkDecls('--gamut-readable-to', (d) => {
    const m = d.value.match(/^--gamut--fn-nn\(var\((--[\w-]+)\)\)$/);
    if (m) p1Var = m[1];
  });
  if (!p1Var) return;
  const isUnset = `style(${p1Var}:none)`;
  const drop = new Set(['--gamut-readable-to', '--gamut--rt-end', '--gamut--rt-pk', '--gamut--rt-up']);
  box.walkDecls((d) => {
    if (drop.has(d.prop)) { d.remove(); return; }
    if (d.prop === '--gamut--rt-im') {
      d.value = '(max(0,sign(abs(4*alpha - 3)*(1 - abs(4*alpha - 3)))))';
    } else if (d.prop === '--gamut--rt-at') {
      d.value = '(min(1,abs(4*alpha - 3) + 1e-6*var(--gamut--rt-im)))';
    } else if (d.prop === '--gamut--rt-ah') {
      d.value = '(.375 + .125*var(--gamut--rt-im)*sign(4*alpha - 3))';
    } else if (d.prop === '--gamut--rt-t') {
      d.value = d.value.replace(
        /color\(from color\(from color\(from var\(--gamut--rt-end\) srgb var\(--gamut--pm-va\)\/(?:calc\()?max\(0,sign\(-500 - r\)\)\)?\) srgb-linear 0 0 0\/calc\(\.5 \+ \.5\*\(var\(--gamut--pm-vm\)\*\(1 - alpha\) - alpha\)\)\) srgb none calc\(2\*alpha - 1\) 0\/1\)/,
        `if(${isUnset}:color(srgb none -1 0/1);else:color(from color(from color(from var(${p1Var}) srgb var(--gamut--pm-va)/1) srgb-linear 0 0 0/calc(var(--gamut--pm-vm))) srgb none alpha 0/1))`,
      );
    } else if (d.prop === 'result') {
      d.before(postcss.decl({ prop: '--gamut--rt-ta', value: 'color(from var(--gamut--rt-t) srgb none none none/calc(.75 + r/4))' }));
      d.before(postcss.decl({
        prop: '--gamut--rt-e1',
        value: `if(${isUnset}:color(from var(--gamut--rt-t) srgb max(0,sign(r)) max(0,sign(r)) max(0,sign(r))/calc(.75 + r/4));else:color-mix(in srgb,color(from var(${p1Var}) srgb var(--gamut--pm-va)/none),var(--gamut--rt-ta)))`,
      }));
      d.before(postcss.decl({
        prop: '--gamut--rt-s1',
        value: 'color-mix(in srgb,color(from var(--gamut-readable-from,var(--gamut--rt-bg)) srgb var(--gamut--pm-va)/none),var(--gamut--rt-ta))',
      }));
      d.value = 'color(from color(from color-mix(in srgb-linear,color(from var(--gamut--rt-e1) srgb-linear calc(2*var(--gamut--rt-at)*r) calc(2*var(--gamut--rt-at)*g) calc(2*var(--gamut--rt-at)*b)/calc(var(--gamut--rt-ah))),color(from var(--gamut--rt-s1) srgb-linear calc(2*(1 - var(--gamut--rt-at))*r) calc(2*(1 - var(--gamut--rt-at))*g) calc(2*(1 - var(--gamut--rt-at))*b)/calc(var(--gamut--rt-ah)))) xyz-d65 x y z/alpha) srgb calc(clamp(0,round(down,r*255 + (alpha - .25)*3.9999),255)/255) calc(clamp(0,round(down,g*255 + (alpha - .25)*3.9999),255)/255) calc(clamp(0,round(down,b*255 + (alpha - .25)*3.9999),255)/255)/1)';
    }
  });
}

// ---- Pass 9: Compact bound single-dash --gamut-* parameters & locals per dynamic-scope component ----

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
      if ((x.startsWith('--gamut-') && !x.startsWith('--gamut--')) || x === '--gamut' || x === '--method') {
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

// ---- Pass 10A: Strip Redundant Nested calc() Inside Enclosing Math Functions ----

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
  const opt = postcss.parse(optimizeAstAndHops(root.toString()).css);
  root.removeAll();
  for (const n of [...opt.nodes]) root.append(n);
}

// ---- Pass 10B: Multi-Candidate Cosine/Jaccard n-gram + 2-opt/Or-opt + Brotli Selection ----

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

export function orderFnForBrotli(root, compactFn = quickCompactPrivs) {
  const fns = [];
  root.each((n) => { if (n.type === 'atrule' && n.name === 'function') fns.push(n); });
  const N = fns.length;
  if (N < 4) return;
  const rawTexts = fns.map((n) => n.toString());
  const normTexts = rawTexts.map((t) => t.replace(/--gamut--[\w-]+/g, '--f'));
  const baseOrds = [
    solveOrder(buildNgramSim(normTexts, 4, 'cos'), N, 1),
    solveOrder(buildNgramSim(normTexts, 5, 'cos'), N, 1),
    solveOrder(buildNgramSim(normTexts, 6, 'cos'), N, 1),
    solveOrder(buildNgramSim(normTexts, 4, 'cos'), N, 2),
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
  let bestOrd = scored[0].ord, bestB11 = Infinity;
  for (const cand of scored.slice(0, 6)) {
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
  ['cvd-apca-wcag', factorCvdApcaWcag],
  ['in0', factorIn0],
  ['active-set-gma', factorActiveSetGma],
  ['okhsl-fit-gamuts', factorOkhslAndFitGamuts],
  ['relight-evalpool', factorRelightAndEvalPool],
  ['bradford-hdr-target', factorBradfordHdrAndTarget],
  ['luts', factorLuts],
  ['paint-spectral-small', factorPaintSpectralSmall],
  ['mix-interp-cc-ly', factorMixInterpContrastLayers],
  ['readable-text', factorReadableText],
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
