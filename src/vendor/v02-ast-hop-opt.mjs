// AST-node contraction, interval-proven bound pruning, and template-aware same-space
// relative-color hop fusion pass for CSS color stylesheets.
// Runs before cross-rule sharing so fused relative-color bodies stay deduplicated.
import { optimizeMathInSheet, intervalOfChannel } from './v20-math-ast-opt.mjs';

const UNCLAMPED_SPACES = new Set([
  'xyz-d65', 'xyz-d50', 'srgb-linear', 'display-p3-linear',
  'srgb', 'display-p3', 'a98-rgb', 'prophoto-rgb', 'rec2020',
]);
// Cartesian Lab spaces where a and b are unclamped and only l clamps to [0, lMax]
const LAB_L_MAX = { oklab: 1, lab: 100 };
const SPACE_CH = {
  'xyz-d65': ['x', 'y', 'z'],
  'xyz-d50': ['x', 'y', 'z'],
  'srgb-linear': ['r', 'g', 'b'],
  'display-p3-linear': ['r', 'g', 'b'],
  srgb: ['r', 'g', 'b'],
  'display-p3': ['r', 'g', 'b'],
  rec2020: ['r', 'g', 'b'],
  'a98-rgb': ['r', 'g', 'b'],
  'prophoto-rgb': ['r', 'g', 'b'],
  oklab: ['l', 'a', 'b'],
  oklch: ['l', 'c', 'h'],
  lab: ['l', 'a', 'b'],
  lch: ['l', 'c', 'h'],
};
const STANDALONE_MATH = new Set([
  'min', 'max', 'clamp', 'abs', 'sign', 'round', 'mod', 'rem',
  'sqrt', 'hypot', 'pow', 'log', 'exp', 'sin', 'cos', 'tan',
  'asin', 'acos', 'atan', 'atan2', 'progress',
]);
const NUM_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const SIMPLE_CH_RE = /^(?:[a-z]+|none|-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)$/i;

function findClose(s, openIdx) {
  let d = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')') { d--; if (d === 0) return i; }
  }
  return -1;
}

function splitTopSpaces(s) {
  const out = [];
  let d = 0, start = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') { if (start < 0) start = i; d++; }
    else if (c === ')') d--;
    else if (d === 0 && /\s/.test(c)) {
      if (start >= 0) { out.push(s.slice(start, i)); start = -1; }
    } else if (start < 0) start = i;
  }
  if (start >= 0) out.push(s.slice(start));
  return out;
}

function splitTopCommas(s) {
  const out = [];
  let d = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') d++;
    else if (c === ')') d--;
    else if (d === 0 && c === ',') { out.push(s.slice(start, i).trim()); start = i + 1; }
  }
  out.push(s.slice(start).trim());
  return out;
}

function parseRelColor(expr) {
  const s = expr.trim();
  const m = /^(color|oklab|oklch|lab|lch)\(\s*from\s+/i.exec(s);
  if (!m) return null;
  const openIdx = s.indexOf('(');
  if (findClose(s, openIdx) !== s.length - 1) return null;
  const fn = m[1].toLowerCase();
  const inner = s.slice(m[0].length, -1).trim();
  let slashIdx = -1, d = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') d++;
    else if (inner[i] === ')') d--;
    else if (d === 0 && inner[i] === '/') { slashIdx = i; break; }
  }
  const head = (slashIdx >= 0 ? inner.slice(0, slashIdx) : inner).trim();
  const alpha = slashIdx >= 0 ? inner.slice(slashIdx + 1).trim() : null;
  const toks = splitTopSpaces(head);
  if (fn === 'color') {
    if (toks.length !== 5) return null;
    if (toks[1].startsWith('var(')) return null;
    return { fn, origin: toks[0], space: toks[1].toLowerCase(), channels: [toks[2], toks[3], toks[4]], alpha };
  }
  if (toks.length !== 4) return null;
  return { fn, origin: toks[0], space: fn, channels: [toks[1], toks[2], toks[3]], alpha };
}

function formatRelColor({ fn, origin, space, channels, alpha }) {
  const head = fn === 'color'
    ? `color(from ${origin} ${space} ${channels.join(' ')})`
    : `${fn}(from ${origin} ${channels.join(' ')})`;
  if (alpha === null) return head;
  return `${head.slice(0, -1)}/${alpha})`;
}

function wrapChannel(expr) {
  const s = expr.trim();
  if (SIMPLE_CH_RE.test(s) || /^var\([^()]+\)$/.test(s)) return s;
  const fm = /^([a-z0-9-]+)\(/i.exec(s);
  if (fm && findClose(s, fm[0].length - 1) === s.length - 1) {
    const fn = fm[1].toLowerCase();
    if (fn === 'calc' || STANDALONE_MATH.has(fn)) return s;
  }
  return `calc(${s})`;
}

function unwrapCalc(s) {
  let cur = s.trim();
  if (/^calc\(/i.test(cur) && findClose(cur, 4) === cur.length - 1) {
    cur = cur.slice(5, -1).trim();
  }
  while (cur.startsWith('(') && findClose(cur, 0) === cur.length - 1) {
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

function countIdentUses(expr, id) {
  const re = new RegExp(`(?<![\\w-])${id}(?![\\w-(])`, 'g');
  return (expr.match(re) ?? []).length;
}

function replaceIdent(expr, id, repl) {
  const re = new RegExp(`(?<![\\w-])${id}(?![\\w-(])`, 'g');
  return expr.replace(re, repl);
}

// Pass 1: Algebraic & interval-proven math AST rewrites.
export function optimizeMathAst(css, stats = null) {
  const st = stats ?? {
    constDivFold: 0,
    constMulFold: 0,
    zeroMulFold: 0,
    clampHalfDrop: 0,
    alphaClampDrop: 0,
    calcUnwrap: 0,
    constFold: 0,
    identityFold: 0,
    signFold: 0,
    roundFold: 0,
    minMaxFold: 0,
    clampFuse: 0,
    intervalPrune: 0,
    powLower: 0,
    parensDropped: 0,
  };
  let out = optimizeMathInSheet(css, st).css;

  // Hardware relative-color alpha [0, 1] clamp elimination:
  // `.../ clamp(0, E, 1)` -> `.../ calc(E)` (or bare E)
  // `.../ clamp(lo, E, 1)` (lo > 0) -> `.../ max(lo, E)`
  // `.../ clamp(0, E, hi)` (hi < 1) -> `.../ min(hi, E)`
  {
    let res = '', i = 0;
    const re = /\/\s*clamp\(/g;
    let m;
    while ((m = re.exec(out))) {
      const clampStart = m.index + m[0].length - 6;
      const close = findClose(out, clampStart + 5);
      if (close < 0) continue;
      const after = out[close + 1];
      if (after !== ')' && after !== ';') continue;
      const args = splitTopCommas(out.slice(clampStart + 6, close));
      if (args.length !== 3) continue;
      let repl = null;
      if (args[0] === '0' && args[2] === '1') {
        repl = wrapChannel(args[1]);
      } else if (args[2] === '1' && NUM_RE.test(args[0]) && +args[0] > 0) {
        repl = `max(${args[0]},${args[1]})`;
      } else if (args[0] === '0' && NUM_RE.test(args[2]) && +args[2] < 1) {
        repl = `min(${args[2]},${args[1]})`;
      }
      if (repl) {
        res += out.slice(i, clampStart) + repl;
        i = close + 1;
        re.lastIndex = i;
        st.alphaClampDrop++;
      }
    }
    res += out.slice(i);
    out = res;
  }

  // Hardware color-mix() [0%, 100%] percentage clamp elimination:
  // Inside a 2-color color-mix() where only one color has a percentage, `calc(clamp(0, E, 1) * 100%)`
  // is clamped to [0%, 100%] by all 3 engines natively -> `calc((E) * 100%)`.
  {
    let res = '', i = 0;
    const stripMixClamp = (str) => {
      let o = '', p = 0;
      while (p < str.length) {
        const hit = str.indexOf('color-mix(', p);
        if (hit < 0) { o += str.slice(p); break; }
        if (hit > 0 && /[\w-]/.test(str[hit - 1])) { o += str.slice(p, hit + 10); p = hit + 10; continue; }
        const close = findClose(str, hit + 9);
        if (close < 0) { o += str.slice(p); break; }
        o += str.slice(p, hit);
        const inner = stripMixClamp(str.slice(hit + 10, close));
        const args = splitTopCommas(inner);
        let head = null, c1 = null, c2 = null;
        if (args.length === 3 && /^in\s+/i.test(args[0])) { head = args[0]; c1 = args[1]; c2 = args[2]; }
        else if (args.length === 2 && !/^in\s+/i.test(args[0])) { c1 = args[0]; c2 = args[1]; }
        const pctTail = (arg) => {
          const toks = splitTopSpaces(arg);
          if (toks.length !== 2) return null;
          const t = toks[1];
          if (t.endsWith('%') || /^calc\([\s\S]*%\)$/.test(t)) return { color: toks[0], pct: t };
          return null;
        };
        const unwrapClampPct = (pct) => {
          const m = /^calc\(\s*clamp\(([\s\S]+)\)\s*\*\s*100%\s*\)$/.exec(pct);
          if (!m) return null;
          const clampEnd = findClose(pct, pct.indexOf('clamp(') + 5);
          if (clampEnd < 0 || !/^\s*\*\s*100%\s*\)$/.test(pct.slice(clampEnd + 1))) return null;
          const cArgs = splitTopCommas(pct.slice(pct.indexOf('clamp(') + 6, clampEnd));
          if (cArgs.length !== 3 || cArgs[0] !== '0' || cArgs[2] !== '1') return null;
          st.alphaClampDrop++;
          return `calc((${cArgs[1]})*100%)`;
        };
        if (c1 && c2) {
          const t1 = pctTail(c1), t2 = pctTail(c2);
          if (t1 && !t2) {
            const np = unwrapClampPct(t1.pct);
            if (np) c1 = `${t1.color} ${np}`;
          } else if (t2 && !t1) {
            const np = unwrapClampPct(t2.pct);
            if (np) c2 = `${t2.color} ${np}`;
          }
          o += head ? `color-mix(${head},${c1},${c2})` : `color-mix(${c1},${c2})`;
        } else {
          o += `color-mix(${inner})`;
        }
        p = close + 1;
      }
      return o;
    };
    out = stripMixClamp(out);
  }

  // Re-run AST simplification once after alpha/color-mix clamp elimination so newly exposed calc() / min() / max() fold
  out = optimizeMathInSheet(out, st).css;

  return { css: out, stats: st };
}

// Pass 2: Template-aware same-space unclamped relative-color hop fusion & identity elimination.
export function fuseSameSpaceHops(css, {
  registered = null,
  isPublic = (n) => n.startsWith('--gamut-') && !n.startsWith('--gamut--'),
  maxInlineLen = 140,
} = {}) {
  const stats = { hopsFused: 0, identityDropped: 0 };
  const regSet = new Set(registered ?? []);
  for (const m of css.matchAll(/@property\s+(--[\w-]+)/g)) regSet.add(m[1]);

  const fuseExpr = (expr, tpls) => {
    const rewrite = (str) => {
      let out = '', i = 0;
      while (i < str.length) {
        const m = /(?<![\w-])(color|oklab|oklch|lab|lch)\(\s*from\s+/i.exec(str.slice(i));
        if (!m) { out += str.slice(i); break; }
        const hit = i + m.index;
        const openIdx = str.indexOf('(', hit);
        const closeIdx = findClose(str, openIdx);
        if (closeIdx < 0) { out += str.slice(i); break; }
        out += str.slice(i, hit);
        const fn = m[1].toLowerCase();
        const recInner = rewrite(str.slice(openIdx + 1, closeIdx));
        let rebuilt = `${fn}(${recInner})`;

        let outer = parseRelColor(rebuilt);
        if (!outer && /^color\(\s*from\s+/i.test(rebuilt)) {
          const mOutTpl = /^color\(\s*from\s+(\S[\s\S]*?)\s+([a-z0-9-]+)\s+var\((--[\w-]+)\)\s*\)$/i.exec(rebuilt.trim());
          if (mOutTpl && !regSet.has(mOutTpl[3]) && tpls.has(mOutTpl[3])) {
            outer = parseRelColor(`color(from ${mOutTpl[1]} ${mOutTpl[2]} ${tpls.get(mOutTpl[3])})`);
          }
        }
        if (outer && (UNCLAMPED_SPACES.has(outer.space) || outer.space in LAB_L_MAX)) {
          const kw = SPACE_CH[outer.space];
          let innerParsed = parseRelColor(outer.origin);
          if (!innerParsed && /^color\(\s*from\s+/i.test(outer.origin)) {
            const mTpl = /^color\(\s*from\s+(\S[\s\S]*?)\s+([a-z0-9-]+)\s+var\((--[\w-]+)\)\s*\)$/i.exec(outer.origin.trim());
            if (mTpl && !regSet.has(mTpl[3]) && tpls.has(mTpl[3])) {
              innerParsed = parseRelColor(`color(from ${mTpl[1]} ${mTpl[2]} ${tpls.get(mTpl[3])})`);
            }
          }
          if (innerParsed && innerParsed.space === outer.space && kw) {
            const innerMap = {
              [kw[0]]: innerParsed.channels[0],
              [kw[1]]: innerParsed.channels[1],
              [kw[2]]: innerParsed.channels[2],
              alpha: innerParsed.alpha ?? 'alpha',
            };
            const outerParts = [...outer.channels, ...(outer.alpha !== null ? [outer.alpha] : [])];
            const hasChanKw = (v) => [...kw, 'alpha'].some((k) => countIdentUses(v, k) > 0);
            const isSafeVar = (name) => {
              if (regSet.has(name) || isPublic(name)) return true;
              const body = tpls.get(name);
              if (!body || hasChanKw(body)) return false;
              for (const sub of body.matchAll(/\bvar\(\s*(--[\w-]+)/gi)) {
                if (!regSet.has(sub[1]) && !isPublic(sub[1])) return false;
              }
              return true;
            };
            let safe = true;
            // For oklab/lab, l clamps to [0, lMax] at the inner stage boundary:
            // only fuse if outer does not read l, OR inner.l is `l` (already clamped), OR intervalOfChannel proves inner.l in [0, lMax].
            if (outer.space in LAB_L_MAX) {
              const lUses = outerParts.reduce((s, p) => s + countIdentUses(p, 'l'), 0);
              if (lUses > 0) {
                const lIn = innerParsed.channels[0];
                const iv = intervalOfChannel(lIn);
                if (!(iv.lo >= 0 && iv.hi <= LAB_L_MAX[outer.space])) safe = false;
              }
            }
            if (safe) {
              for (const part of outerParts) {
                for (const vm of part.matchAll(/\bvar\(\s*(--[\w-]+)/gi)) {
                  if (!isSafeVar(vm[1])) { safe = false; break; }
                }
                if (!safe) break;
              }
            }
            if (safe) {
              if (outer.channels[0] === kw[0] && outer.channels[1] === kw[1] && outer.channels[2] === kw[2]
                && (outer.alpha === null || outer.alpha === 'alpha')) {
                rebuilt = outer.origin;
                stats.identityDropped++;
                out += rebuilt;
                i = closeIdx + 1;
                continue;
              }
              for (const [k, v] of Object.entries(innerMap)) {
                const uses = outerParts.reduce((s, p) => s + countIdentUses(p, k), 0);
                if (uses === 0) continue;
                if (v === 'none') { safe = false; break; }
                if (k === 'alpha' && v !== 'alpha' && !(NUM_RE.test(v) && +v >= 0 && +v <= 1)) { safe = false; break; }
                if (!SIMPLE_CH_RE.test(v) && uses > 1) { safe = false; break; }
                if (!SIMPLE_CH_RE.test(v) && v.length > maxInlineLen) { safe = false; break; }
              }
            }
            if (safe) {
              const subst = (part) => {
                if (part === 'none') return 'none';
                if (part in innerMap) return innerMap[part];
                let cur = part;
                const keys = Object.keys(innerMap);
                keys.forEach((k, idx) => { cur = replaceIdent(cur, k, `__F${idx}__`); });
                keys.forEach((k, idx) => {
                  const val = innerMap[k];
                  const atom = SIMPLE_CH_RE.test(val) ? val : `(${unwrapCalc(val)})`;
                  cur = cur.replaceAll(`__F${idx}__`, atom);
                });
                return wrapChannel(cur);
              };
              rebuilt = formatRelColor({
                fn: outer.fn,
                origin: innerParsed.origin,
                space: outer.space,
                channels: outer.channels.map(subst),
                alpha: outer.alpha !== null ? subst(outer.alpha) : innerParsed.alpha,
              });
              stats.hopsFused++;
            }
          }
        }
        out += rebuilt;
        i = closeIdx + 1;
      }
      return out;
    };
    return rewrite(expr);
  };

  const findTopDelim = (src, start) => {
    let pd = 0;
    for (let k = start; k < src.length; k++) {
      const c = src[k];
      if (c === '(') pd++;
      else if (c === ')') pd--;
      else if (pd === 0 && (c === '{' || c === ';')) return k;
    }
    return -1;
  };

  // Count non-@function declarations per custom property so hop fusion never inlines or drops a
  // custom property that is overridden by a @container / @media / @supports / modifier rule.
  const globalDeclCount = new Map();
  const countGlobalDecls = (src) => {
    let i = 0;
    while (i < src.length) {
      if (src.startsWith('/*', i)) {
        const end = src.indexOf('*/', i + 2);
        i = end < 0 ? src.length : end + 2;
        continue;
      }
      if (src[i] === '@') {
        const delim = findTopDelim(src, i);
        if (delim < 0 || src[delim] === ';') { i = delim < 0 ? src.length : delim + 1; continue; }
        const head = src.slice(i, delim);
        let d = 1, j = delim + 1;
        for (; d && j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') d--; }
        if (!/^@(?:property|keyframes|function)\b/i.test(head.trim())) countGlobalDecls(src.slice(delim + 1, j - 1));
        i = j; continue;
      }
      const brace = src.indexOf('{', i);
      if (brace < 0) break;
      let d = 1, j = brace + 1;
      for (; d && j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') d--; }
      const body = src.slice(brace + 1, j - 1);
      if (body.includes('{')) countGlobalDecls(body);
      else for (const m of body.matchAll(/(?:^|;)\s*(--[\w-]+)\s*:/g)) globalDeclCount.set(m[1], (globalDeclCount.get(m[1]) ?? 0) + 1);
      i = j;
    }
  };
  countGlobalDecls(css);
  const walk = (src) => {
    let res = '', i = 0;
    while (i < src.length) {
      if (/\s/.test(src[i])) {
        let j = i + 1;
        while (j < src.length && /\s/.test(src[j])) j++;
        res += src.slice(i, j); i = j; continue;
      }
      if (src.startsWith('/*', i)) {
        const end = src.indexOf('*/', i + 2);
        const j = end < 0 ? src.length : end + 2;
        res += src.slice(i, j); i = j; continue;
      }
      if (src[i] === '@') {
        const delim = findTopDelim(src, i);
        if (delim < 0 || src[delim] === ';') {
          const j = delim < 0 ? src.length : delim + 1;
          res += src.slice(i, j); i = j; continue;
        }
        const brace = delim;
        const head = src.slice(i, brace);
        let d = 1, j = brace + 1;
        for (; d && j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') d--; }
        const body = src.slice(brace + 1, j - 1);
        if (/^@(?:property|keyframes)\b/i.test(head.trim())) {
          res += src.slice(i, j);
        } else if (/^@function\b/i.test(head.trim())) {
          const fnCounts = new Map();
          for (const m of body.matchAll(/(?:^|;)\s*(--[\w-]+)\s*:/g)) fnCounts.set(m[1], (fnCounts.get(m[1]) ?? 0) + 1);
          const tpls = new Map();
          for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
            if (!regSet.has(m[1]) && (fnCounts.get(m[1]) ?? 0) === 1) tpls.set(m[1], m[2].trim());
          }
          const newBody = body.replace(/((?:^|;)\s*(?:--[\w-]+|result)\s*:\s*)([^;]+)/g, (m, pre, val) => (
            val.includes('from ') ? `${pre}${fuseExpr(val, tpls)}` : m
          ));
          res += `${head}{${newBody}}`;
        } else {
          res += `${head}{${walk(body)}}`;
        }
        i = j; continue;
      }
      const brace = src.indexOf('{', i);
      if (brace < 0) { res += src.slice(i); break; }
      const head = src.slice(i, brace);
      let d = 1, j = brace + 1;
      for (; d && j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') d--; }
      const body = src.slice(brace + 1, j - 1);
      if (body.includes('{')) {
        res += `${head}{${walk(body)}}`;
      } else {
        const tpls = new Map();
        for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
          if (!regSet.has(m[1]) && (globalDeclCount.get(m[1]) ?? 0) === 1) tpls.set(m[1], m[2].trim());
        }
        const newBody = body.replace(/((?:^|;)\s*[\w-]+\s*:\s*)([^;]+)/g, (m, pre, val) => (
          val.includes('from ') ? `${pre}${fuseExpr(val, tpls)}` : m
        ));
        res += `${head}{${newBody}}`;
      }
      i = j;
    }
    return res;
  };

  return { css: walk(css), stats };
}

export function optimizeAstAndHops(css, opts = {}) {
  const m1 = optimizeMathAst(css);
  const f1 = fuseSameSpaceHops(m1.css, opts);
  const m2 = optimizeMathAst(f1.css, m1.stats);
  const f2 = fuseSameSpaceHops(m2.css, opts);
  return {
    css: f2.css,
    stats: {
      ...m2.stats,
      hopsFused: f1.stats.hopsFused + f2.stats.hopsFused,
      identityDropped: f1.stats.identityDropped + f2.stats.identityDropped,
    },
  };
}
