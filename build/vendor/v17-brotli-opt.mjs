
// Sound, PostCSS AST-backed whole-sheet compression optimizer combining 4 semantics-preserving passes:
//   1. Safe Peephole Canonicalization (`peepholeCanonicalize`):
//      balanced double-paren unwrapping `((expr)) -> (expr)` & `calc((expr)) -> calc(expr)` inside math trees,
//      redundant `calc(f(...)) -> f(...)` (preserving `counter-*`), Values-4 `clamp(0, sign(X), 1)` /
//      `clamp(0, 1 - sign(X), 1)` folds, safe `*`/`/` tightening inside math functions (always preserving
//      `+`/`-` spaces), leading/trailing zero & safe `0px -> 0` cleanup, comment/whitespace/selector minification.
//   2. Huffman-Frequency & Locality-Aware Private Custom-Property Renaming (`compactPrivateVars`):
//      100% sound open-world (`--*--*` / caller `privatePattern` + `@function` locals) and closed-world
//      (HTML+CSS) bijective renaming with automatic metric-gated strategy selection across:
//        (a) Huffman-frequency & first-appearance locality 1-char/2-char encoding (`--a..--z`, `--aa..--z9`),
//        (b) common private-stem stripping (preserves indexed LZ77 periodicity in compiled array sheets),
//        (c) hybrid stem-strip + 1-char hot-tier renaming.
//      Never renames public API vars, anchor/timeline/function dashed-idents, or any name referenced in
//      HTML / `preserveNames` / `externalCss`.
//   3. Canonical `@property` & `@keyframes` Grouping / Sorting (`canonicalizeAtRules`):
//      groups unique top-level `@property` rules by `(syntax, inherits, initial-value)` descriptor signature
//      and unique top-level `@keyframes` by structural template for maximal LZ77 repetition while strictly
//      preserving last-wins source order on duplicate names and keeping `@charset`/`@import`/`@layer` barriers intact.
//   4. Cascade-Disjoint Rule-Order Annealing (`annealCascadeDisjointOrder`):
//      builds the exact selector-conflict / property-conflict cascade DAG per container (`root`, `@layer`,
//      `@scope`, `@media`, `@supports`, `@container`), runs structural-similarity Kahn topological grouping +
//      DAG-preserving simulated annealing scored against the whole sheet with fast Brotli-4 + exact Brotli-11
//      & Gzip-9 polish, plus monotonic adjacent identical group/rule merging, with an explicit DAG assertion.
// SPDX-License-Identifier: MIT
import postcss from 'postcss';
import { gzipSync, brotliCompressSync, constants } from 'node:zlib';
import { propsConflict } from './v33-satcss.mjs';
import { areSelectorsDisjoint } from './v34-satcss-smt.mjs';

const DEFAULT_PRIVATE_RE = /^--[a-zA-Z0-9_-]+--[a-zA-Z0-9_-]+$/;
const MATH_FN_NAMES = new Set([
  'calc', 'min', 'max', 'clamp', 'round', 'mod', 'rem',
  'abs', 'sign', 'hypot', 'sqrt', 'pow', 'log', 'exp',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2',
]);
const UNWRAP_MATH_HEAD = new Set([
  'min', 'max', 'clamp', 'round', 'mod', 'rem',
  'abs', 'sign', 'hypot', 'sqrt', 'pow', 'log', 'exp',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2',
]);
const COUNTER_PROPS = new Set(['counter-reset', 'counter-increment', 'counter-set']);
const SKIP_NUMERIC_PROPS = new Set(['content', 'font-family', 'unicode-range', 'font-feature-settings', 'font-variation-settings']);
const SAFE_ZERO_PX_PROPS = new Set([
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-width', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-radius', 'top', 'right', 'bottom', 'left', 'inset',
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'gap', 'row-gap', 'column-gap', 'outline-width', 'outline-offset',
  'letter-spacing', 'word-spacing', 'text-indent', 'box-shadow', 'background-position',
]);
const DASHED_IDENT_PROPS = new Set([
  'anchor-name', 'position-anchor', 'anchor-scope',
  'view-timeline', 'view-timeline-name',
  'scroll-timeline', 'scroll-timeline-name',
  'animation-timeline', 'timeline-scope',
  'container-name', 'container',
  'animation', 'animation-name',
  'counter-reset', 'counter-increment', 'counter-set',
  'font-family', 'position-try', 'position-try-fallbacks',
]);
const GROUP_AT_RULES = new Set(['media', 'supports', 'container', 'layer', 'scope', 'starting-style']);
const MERGEABLE_GROUP_AT_RULES = new Set(['media', 'supports', 'container', 'layer', 'scope']);

// Extended physical/logical & shorthand conflict families (superset of satcss.mjs App. B.3)
const EXTENDED_CONFLICT_GROUPS = [
  ['margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'margin-inline', 'margin-inline-start', 'margin-inline-end', 'margin-block', 'margin-block-start', 'margin-block-end'],
  ['padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'padding-inline', 'padding-inline-start', 'padding-inline-end', 'padding-block', 'padding-block-start', 'padding-block-end'],
  ['inset', 'inset-inline', 'inset-inline-start', 'inset-inline-end', 'inset-block', 'inset-block-start', 'inset-block-end', 'top', 'right', 'bottom', 'left'],
  ['width', 'height', 'inline-size', 'block-size'],
  ['min-width', 'min-height', 'min-inline-size', 'min-block-size'],
  ['max-width', 'max-height', 'max-inline-size', 'max-block-size'],
  ['font', 'font-style', 'font-variant', 'font-weight', 'font-stretch', 'font-size', 'line-height', 'font-family'],
  ['place-items', 'align-items', 'justify-items'],
  ['place-content', 'align-content', 'justify-content'],
  ['place-self', 'align-self', 'justify-self'],
  ['gap', 'row-gap', 'column-gap', 'grid-gap', 'grid-row-gap', 'grid-column-gap'],
  ['overflow', 'overflow-x', 'overflow-y', 'overflow-inline', 'overflow-block'],
  ['overscroll-behavior', 'overscroll-behavior-x', 'overscroll-behavior-y', 'overscroll-behavior-inline', 'overscroll-behavior-block'],
  ['columns', 'column-width', 'column-count'],
  ['white-space', 'white-space-collapse', 'text-wrap', 'text-wrap-mode', 'text-wrap-style'],
  ['overflow-wrap', 'word-wrap'],
  ['contain-intrinsic-size', 'contain-intrinsic-width', 'contain-intrinsic-height', 'contain-intrinsic-inline-size', 'contain-intrinsic-block-size'],
  ['flex', 'flex-grow', 'flex-shrink', 'flex-basis', 'flex-flow', 'flex-direction', 'flex-wrap'],
];
const CONFLICT_GROUP_ID = new Map();
EXTENDED_CONFLICT_GROUPS.forEach((fam, idx) => {
  for (const p of fam) {
    if (!CONFLICT_GROUP_ID.has(p)) CONFLICT_GROUP_ID.set(p, []);
    CONFLICT_GROUP_ID.get(p).push(idx);
  }
});
const PREFIX_CONFLICT_ROOTS = [
  'border', 'scroll-margin', 'scroll-padding', 'background', 'mask', 'animation',
  'transition', 'grid', 'outline', 'text-decoration', 'offset', 'list-style',
  'view-timeline', 'scroll-timeline', 'container', 'font', 'column-rule',
];

function stripVendorPrefix(p) {
  return p.replace(/^-(?:webkit|moz|ms|o)-/, '');
}

function conflictBucketKeys(propLower) {
  if (propLower.startsWith('--')) return [propLower];
  const base = stripVendorPrefix(propLower);
  const keys = [base];
  const gids = CONFLICT_GROUP_ID.get(base);
  if (gids) for (const g of gids) keys.push(`#g${g}`);
  for (const r of PREFIX_CONFLICT_ROOTS) {
    if (base === r || base.startsWith(`${r}-`)) keys.push(`#p:${r}`);
  }
  return keys;
}

export function propsConflictExtended(p1Raw, p2Raw) {
  const p1 = p1Raw.toLowerCase();
  const p2 = p2Raw.toLowerCase();
  if (p1 === p2) return true;
  if (p1.startsWith('--') || p2.startsWith('--')) return false;
  if (p1 === 'all' || p2 === 'all') return true;
  const b1 = stripVendorPrefix(p1);
  const b2 = stripVendorPrefix(p2);
  if (b1 === b2) return true;
  if (propsConflict(b1, b2)) return true;
  if (b1.startsWith(`${b2}-`) || b2.startsWith(`${b1}-`)) return true;
  const g1 = CONFLICT_GROUP_ID.get(b1);
  const g2 = CONFLICT_GROUP_ID.get(b2);
  if (g1 && g2) {
    for (const a of g1) if (g2.includes(a)) return true;
  }
  for (const r of PREFIX_CONFLICT_ROOTS) {
    if ((b1 === r || b1.startsWith(`${r}-`)) && (b2 === r || b2.startsWith(`${r}-`))) return true;
  }
  return false;
}

export function measureCompression(text) {
  const buf = Buffer.from(text, 'utf8');
  return {
    raw: buf.length,
    gz9: gzipSync(buf, { level: 9 }).length,
    br11: brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  };
}

function measureFast(text, metric = 'brotli') {
  const buf = Buffer.from(text, 'utf8');
  if (metric === 'raw') return buf.length;
  if (metric === 'gzip') return gzipSync(buf, { level: 6 }).length;
  return brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }).length;
}

function measureExact(text, metric = 'brotli') {
  const buf = Buffer.from(text, 'utf8');
  if (metric === 'raw') return buf.length;
  if (metric === 'gzip') return gzipSync(buf, { level: 9 }).length;
  return brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
}

function scoreTuple(m, metric = 'brotli') {
  if (metric === 'raw') return [m.raw, m.br11, m.gz9];
  if (metric === 'gzip') return [m.gz9, m.br11, m.raw];
  return [m.br11, m.gz9, m.raw];
}

function tupleBetter(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

const roundPct = (num, den) => (den > 0 ? Math.round((num / den) * 10000) / 100 : 0);

// =============================================================================
// String / URL / Space-Fallback Masking Helpers
// =============================================================================
function maskLiterals(str, { maskVarSpaceFallback = false } = {}) {
  const saved = [];
  let out = '';
  let i = 0;
  const n = str.length;
  while (i < n) {
    const ch = str[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i++;
      while (i < n) {
        if (str[i] === '\\') { i += 2; continue; }
        if (str[i] === ch) { i++; break; }
        i++;
      }
      const idx = saved.length;
      saved.push(str.slice(start, i));
      out += `\0L${idx}\0`;
      continue;
    }
    if ((ch === 'u' || ch === 'U') && /^url\(/i.test(str.slice(i, i + 4)) && (i === 0 || !/[\w-]/.test(str[i - 1]))) {
      const start = i;
      i += 4;
      let depth = 1;
      let q = '';
      while (i < n && depth > 0) {
        const c = str[i];
        if (q) {
          if (c === '\\') { i += 2; continue; }
          if (c === q) q = '';
          i++;
          continue;
        }
        if (c === '"' || c === "'") { q = c; i++; continue; }
        if (c === '(') depth++;
        else if (c === ')') depth--;
        i++;
      }
      const idx = saved.length;
      saved.push(str.slice(start, i));
      out += `\0L${idx}\0`;
      continue;
    }
    out += ch;
    i++;
  }
  if (maskVarSpaceFallback) {
    out = out.replace(/var\(\s*(--[\w-]+)\s*,\s+\)/g, (m) => {
      const idx = saved.length;
      saved.push(m.replace(/\s*(--[\w-]+)\s*,/, '$1,'));
      return `\0L${idx}\0`;
    });
  }
  return { text: out, saved };
}

function unmaskLiterals(str, saved) {
  if (!saved.length) return str;
  return str.replace(/\0L(\d+)\0/g, (_, idx) => saved[Number(idx)]);
}

// =============================================================================
// Pass 1: Safe Peephole Canonicalization & AST Minification
// =============================================================================
function findMatchingParen(s, openIdx) {
  let depth = 1;
  for (let i = openIdx + 1; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function canonicalizeMathTree(expr, { allowUnwrapCalc = true } = {}) {
  let s = expr;
  // Tighten `*` and `/` spaces inside math trees (NEVER touch `+` or `-` spaces!)
  s = s.replace(/ \* /g, '*').replace(/ \/ /g, '/');

  for (let iter = 0; iter < 8; iter++) {
    let changed = false;

    // 1. Values-4 exact clamp/sign folds
    if (s.includes('clamp(0,')) {
      let out = '', i = 0;
      while (i < s.length) {
        const j = s.indexOf('clamp(0,', i);
        if (j < 0) { out += s.slice(i); break; }
        out += s.slice(i, j);
        if (j > 0 && /[\w-]/.test(s[j - 1])) {
          out += 'clamp(0,';
          i = j + 8;
          continue;
        }
        const close = findMatchingParen(s, j + 5);
        if (close < 0) { out += 'clamp(0,'; i = j + 8; continue; }
        const inner = s.slice(j + 8, close);
        const body = inner.endsWith(',1') ? inner.slice(0, -2) : '';
        const isWholeSign = (x) => x.startsWith('sign(') && findMatchingParen(x, 4) === x.length - 1;
        if (body && isWholeSign(body)) {
          out += `max(0,${body})`;
          i = close + 1;
          changed = true;
        } else if (body && body.startsWith('1 - ') && isWholeSign(body.slice(4))) {
          out += `min(1,${body})`;
          i = close + 1;
          changed = true;
        } else {
          out += 'clamp(0,';
          i = j + 8;
        }
      }
      s = out;
    }

    // 2. Redundant `calc(calc(...))`, `calc(mathFn(...))`, `calc(<number>)` unwrapping
    if (allowUnwrapCalc && s.includes('calc(')) {
      let out = '', i = 0;
      while (i < s.length) {
        const j = s.indexOf('calc(', i);
        if (j < 0) { out += s.slice(i); break; }
        out += s.slice(i, j);
        if (j > 0 && /[\w-]/.test(s[j - 1])) {
          out += 'calc(';
          i = j + 5;
          continue;
        }
        const close = findMatchingParen(s, j + 4);
        if (close < 0) { out += 'calc('; i = j + 5; continue; }
        const inner = s.slice(j + 5, close);
        const fnM = inner.match(/^([a-z0-9]+)\(/i);
        const isWholeMathFn = fnM
          && (fnM[1].toLowerCase() === 'calc' || UNWRAP_MATH_HEAD.has(fnM[1].toLowerCase()))
          && findMatchingParen(inner, fnM[1].length) === inner.length - 1;
        const isBareNumber = /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(inner);
        if (isWholeMathFn || isBareNumber) {
          out += inner;
          i = close + 1;
          changed = true;
        } else {
          out += 'calc(';
          i = j + 5;
        }
      }
      s = out;
    }

    // 3. Balanced double-paren unwrapping: `((expr)) -> (expr)` and `calc((expr)) -> calc(expr)`
    if (s.includes('((')) {
      let out = '', i = 0;
      let unwrapped = false;
      while (i < s.length) {
        if (s[i] === '(' && s[i + 1] === '(') {
          const outerClose = findMatchingParen(s, i);
          const innerClose = findMatchingParen(s, i + 1);
          if (outerClose > 0 && innerClose === outerClose - 1) {
            let k = i - 1;
            while (k >= 0 && /[\w-]/.test(s[k])) k--;
            const fnName = s.slice(k + 1, i).toLowerCase();
            if (fnName === '' || fnName === 'calc') {
              out += '(' + s.slice(i + 2, innerClose) + ')';
              i = outerClose + 1;
              unwrapped = true;
              changed = true;
              continue;
            }
          }
        }
        out += s[i++];
      }
      if (unwrapped) s = out;
    }

    if (!changed) break;
  }
  return s;
}

function transformMathFunctionsInValue(text, opts) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (/[a-zA-Z]/.test(text[i]) && (i === 0 || !/[\w-]/.test(text[i - 1]))) {
      let j = i;
      while (j < n && /[a-zA-Z0-9-]/.test(text[j])) j++;
      if (j < n && text[j] === '(') {
        const fnName = text.slice(i, j).toLowerCase();
        if (MATH_FN_NAMES.has(fnName)) {
          const close = findMatchingParen(text, j);
          if (close > j) {
            out += canonicalizeMathTree(text.slice(i, close + 1), opts);
            i = close + 1;
            continue;
          }
        }
      }
    }
    out += text[i++];
  }
  return out;
}

function stripTopLevelZeroPx(text) {
  let out = '';
  let depth = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '(') { depth++; out += ch; i++; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); out += ch; i++; continue; }
    if (depth === 0 && ch === '0' && (text[i + 1] === 'p' || text[i + 1] === 'P') && (text[i + 2] === 'x' || text[i + 2] === 'X')) {
      const prev = i > 0 ? text[i - 1] : '';
      const next = i + 3 < n ? text[i + 3] : '';
      if (!/[\w.-]/.test(prev) && !/[\w-]/.test(next)) {
        out += '0';
        i += 3;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function peepholeValue(val, prop, { inProperty = false, inKeyframes = false, inFontFace = false } = {}) {
  const propLower = prop.toLowerCase();
  const isCustom = prop.startsWith('--');
  if (isCustom && val.trim() === '') return ' ';

  const { text: masked, saved } = maskLiterals(val, { maskVarSpaceFallback: true });
  let s = masked.replace(/\s+/g, ' ').trim();
  if (inFontFace) {
    s = s.replace(/\s*,\s*/g, ',').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
    return unmaskLiterals(s, saved);
  }

  s = s.replace(/\s*,\s*/g, ',').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');

  if (s.includes('if(')) {
    s = s
      .replace(/;\s+else:\s*/g, ';else:')
      .replace(/;\s+style\(/g, ';style(')
      .replace(/style\((--[\w-]+):\s+/g, 'style($1:')
      .replace(/\):\s+/g, '):');
  }

  if (/\b(?:calc|min|max|clamp|round|mod|rem|abs|sign|hypot|sqrt|pow|log|exp|sin|cos|tan|asin|acos|atan|atan2)\(/i.test(s)) {
    s = transformMathFunctionsInValue(s, { allowUnwrapCalc: !COUNTER_PROPS.has(propLower) });
  }

  if (!SKIP_NUMERIC_PROPS.has(propLower)) {
    s = s.replace(/(?<![\w.-])0\.0+(?![\d])/g, '0');
    s = s.replace(/(?<![\w.])(\d+)\.0+(?![\d])/g, '$1');
    s = s.replace(/(?<![\w.])(\d*\.\d*[1-9])0+(?![\d])/g, '$1');
    s = s.replace(/(?<![\w.])0(\.\d+)/g, '$1');
  }

  if (!inProperty && !inKeyframes && !isCustom && SAFE_ZERO_PX_PROPS.has(propLower) && /0px/i.test(s)) {
    s = stripTopLevelZeroPx(s);
  }

  return unmaskLiterals(s, saved);
}

function normalizeSelector(sel) {
  // Preserves strings, `[...]`, and `(...)` verbatim (never breaks `:nth-child(n - 1)` or `[attr="a + b"]`)
  let out = '';
  let i = 0;
  const n = sel.length;
  let quote = '';
  let depthP = 0;
  let depthB = 0;
  let pendingSpace = false;

  while (i < n) {
    const ch = sel[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) { out += sel[++i]; }
      else if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace && out.length && !/[,>+~(]$/.test(out)) out += ' ';
      pendingSpace = false;
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (depthP > 0 || depthB > 0) {
      if (ch === '(') depthP++;
      else if (ch === ')') depthP = Math.max(0, depthP - 1);
      else if (ch === '[') depthB++;
      else if (ch === ']') depthB = Math.max(0, depthB - 1);
      out += ch;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      i++;
      continue;
    }
    if (ch === ',' || ch === '>' || ch === '+' || ch === '~') {
      pendingSpace = false;
      out += ch;
      i++;
      continue;
    }
    if (pendingSpace && out.length && !/[,>+~]$/.test(out)) out += ' ';
    pendingSpace = false;
    if (ch === '(') depthP++;
    else if (ch === '[') depthB++;
    out += ch;
    i++;
  }
  return out.trim();
}

function normalizeKeyframeSelector(sel) {
  return sel
    .split(',')
    .map((part) => {
      const p = part.replace(/\s+/g, ' ').trim();
      if (/^from$/i.test(p)) return '0%';
      if (/^100%$/.test(p)) return 'to';
      return p;
    })
    .join(',');
}

function normalizeAtParams(name, params) {
  if (!params) return '';
  const an = name.toLowerCase();
  if (an === 'property' || an === 'keyframes' || an === '-webkit-keyframes') return params.trim();
  const { text, saved } = maskLiterals(params);
  let s = text.replace(/\s+/g, ' ').trim();
  if (an === 'layer') {
    s = s.replace(/\s*,\s*/g, ',');
  } else if (an === 'media' || an === 'supports' || an === 'container' || an === 'scope' || an === 'function') {
    s = s
      .replace(/\s*,\s*/g, ',')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .replace(/:\s+/g, ':');
  }
  return unmaskLiterals(s, saved);
}

function hasAncestorAtRule(node, re) {
  for (let p = node.parent; p && p.type !== 'root'; p = p.parent) {
    if (p.type === 'atrule' && re.test(p.name)) return true;
  }
  return false;
}

export function peepholeCanonicalize(cssOrRoot, {
  stripComments = true,
  keepLicenseComments = false,
  newlineBetweenTopRules = false,
} = {}) {
  const isRoot = typeof cssOrRoot !== 'string';
  const root = isRoot ? cssOrRoot : postcss.parse(cssOrRoot);
  let commentsRemoved = 0;
  let declsChanged = 0;
  let selectorsChanged = 0;

  if (stripComments) {
    root.walkComments((c) => {
      if (keepLicenseComments && (/^!/.test(c.text) || /SPDX-License-Identifier/i.test(c.text))) return;
      c.remove();
      commentsRemoved++;
    });
  }

  root.walk((n) => {
    if (n.type === 'decl') {
      n.raws.before = '';
      n.raws.between = ':';
      if (n.important) n.raws.important = '!important';
      const inProperty = n.parent?.type === 'atrule' && n.parent.name.toLowerCase() === 'property';
      const inFontFace = n.parent?.type === 'atrule' && n.parent.name.toLowerCase() === 'font-face';
      const inKeyframes = hasAncestorAtRule(n, /keyframes$/i);
      const nextVal = peepholeValue(n.value, n.prop, { inProperty, inKeyframes, inFontFace });
      if (nextVal !== n.value) {
        n.value = nextVal;
        declsChanged++;
      }
    } else if (n.type === 'rule') {
      const top = n.parent === root;
      n.raws.before = top && newlineBetweenTopRules ? '\n' : '';
      n.raws.between = '';
      n.raws.after = '';
      const lastDecl = n.nodes?.length ? n.nodes[n.nodes.length - 1] : null;
      n.raws.semicolon = Boolean(lastDecl?.type === 'decl' && /^view-timeline-(?:name|axis)$/i.test(lastDecl.prop));
      const inKeyframes = hasAncestorAtRule(n, /keyframes$/i);
      const nextSel = inKeyframes ? normalizeKeyframeSelector(n.selector) : normalizeSelector(n.selector);
      if (nextSel !== n.selector) {
        n.selector = nextSel;
        selectorsChanged++;
      }
    } else if (n.type === 'atrule') {
      const top = n.parent === root;
      n.raws.before = top && newlineBetweenTopRules ? '\n' : '';
      n.raws.between = '';
      n.raws.after = '';
      n.raws.semicolon = false;
      const nextParams = normalizeAtParams(n.name, n.params);
      if (nextParams !== n.params) n.params = nextParams;
      n.raws.afterName = n.params ? ' ' : '';
    }
  });

  if (root.nodes?.length) root.nodes[0].raws.before = '';
  return isRoot
    ? { root, commentsRemoved, declsChanged, selectorsChanged }
    : { css: root.toString(), commentsRemoved, declsChanged, selectorsChanged };
}

// =============================================================================
// Pass 2: Huffman-Frequency & Locality-Aware Private Custom-Property Renaming
// =============================================================================
function makeNameMatcher(spec) {
  if (!spec) return () => false;
  const list = Array.isArray(spec) ? spec : (spec instanceof Set ? [...spec] : [spec]);
  const exact = new Set();
  const prefixes = [];
  const regexes = [];
  for (const item of list) {
    if (!item) continue;
    if (item instanceof RegExp) regexes.push(item);
    else if (typeof item === 'string') {
      if (item.endsWith('*')) prefixes.push(item.slice(0, -1));
      else exact.add(item);
    }
  }
  return (name) => {
    if (exact.has(name)) return true;
    for (const p of prefixes) if (name.startsWith(p)) return true;
    for (const re of regexes) if (re.test(name)) return true;
    return false;
  };
}

function makePrivateMatcher(privatePattern, privatePrefixes) {
  const regexes = [];
  const prefixes = [];
  if (privatePattern === undefined) {
    regexes.push(DEFAULT_PRIVATE_RE);
  } else if (privatePattern) {
    const arr = Array.isArray(privatePattern) ? privatePattern : [privatePattern];
    for (const p of arr) {
      if (p instanceof RegExp) regexes.push(p);
      else if (typeof p === 'string') prefixes.push(p);
    }
  }
  if (privatePrefixes) {
    for (const p of (Array.isArray(privatePrefixes) ? privatePrefixes : [privatePrefixes])) {
      if (typeof p === 'string' && p) prefixes.push(p);
    }
  }
  return (name) => {
    for (const p of prefixes) if (name.startsWith(p)) return true;
    for (const re of regexes) if (re.test(name)) return true;
    return false;
  };
}

function collectUntouchableDashedIdents(root) {
  const untouchable = new Set();
  root.walkAtRules((at) => {
    const an = at.name.toLowerCase();
    if (an === 'function') {
      const m = at.params.match(/^(--[\w-]+)/);
      if (m) untouchable.add(m[1]);
    } else if (/keyframes$/i.test(an) || an === 'position-try' || an === 'counter-style' || an === 'font-palette-values') {
      for (const m of at.params.matchAll(/--[\w-]+/g)) untouchable.add(m[0]);
    }
  });
  root.walkDecls((d) => {
    const p = d.prop.toLowerCase();
    const { text } = maskLiterals(d.value);
    if (DASHED_IDENT_PROPS.has(p)) {
      for (const m of text.matchAll(/--[\w-]+/g)) untouchable.add(m[0]);
    }
    for (const m of text.matchAll(/\b(?:anchor|anchor-size|scroll|view|attr)\s*\(\s*(--[\w-]+)/gi)) {
      untouchable.add(m[1]);
    }
    for (const m of text.matchAll(/(--[\w-]+)\s*\(/g)) {
      untouchable.add(m[1]);
    }
  });
  return untouchable;
}

function collectExternalHtmlVars(html, { includeHtmlStyle = false } = {}) {
  const out = new Set();
  if (!html) return out;
  const source = includeHtmlStyle
    ? html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    : html;
  for (const m of source.matchAll(/--[a-zA-Z0-9_-]+/g)) out.add(m[0]);
  return out;
}

function replaceDashedOutsideLiterals(str, map) {
  if (!str || !str.includes('--')) return str;
  const { text, saved } = maskLiterals(str);
  const replaced = text.replace(/--[a-zA-Z0-9_-]+/g, (m) => map.get(m) ?? m);
  return unmaskLiterals(replaced, saved);
}

function applyRenameMapToRoot(root, renameMap) {
  if (!renameMap.size) return;
  root.walk((n) => {
    if (n.type === 'atrule') {
      const an = n.name.toLowerCase();
      if (an === 'property') {
        const pn = n.params.trim();
        if (renameMap.has(pn)) n.params = renameMap.get(pn);
      } else if (an === 'container' || an === 'supports') {
        n.params = replaceDashedOutsideLiterals(n.params, renameMap);
      } else if (an === 'function') {
        const fnName = n.params.match(/^(--[\w-]+)/)?.[1] ?? '';
        n.params = fnName + replaceDashedOutsideLiterals(n.params.slice(fnName.length), renameMap);
      }
    } else if (n.type === 'decl') {
      if (renameMap.has(n.prop)) n.prop = renameMap.get(n.prop);
      if (n.value.includes('--')) {
        n.value = replaceDashedOutsideLiterals(n.value, renameMap);
      }
    }
  });
}

function compactFunctionLocals(root, { untouchable, existingNames, renamePrefix = '--_' }) {
  const classAndPropNames = new Set();
  root.walkAtRules('property', (a) => classAndPropNames.add(a.params.trim()));
  root.walkRules((r) => {
    if (hasAncestorAtRule(r, /^function$/i)) return;
    r.walkDecls((d) => {
      if (d.prop.startsWith('--')) classAndPropNames.add(d.prop);
      for (const m of d.value.matchAll(/--[a-zA-Z0-9_-]+/g)) classAndPropNames.add(m[0]);
    });
  });

  const freeReads = new Set();
  root.walkAtRules('function', (fn) => {
    const fnName = fn.params.match(/^(--[\w-]+)/)?.[1] ?? '';
    const params = new Set([...fn.params.slice(fnName.length).matchAll(/--[a-zA-Z0-9_-]+/g)].map((m) => m[0]));
    const decls = new Set();
    fn.walkDecls((d) => { if (d.prop.startsWith('--')) decls.add(d.prop); });
    fn.walkDecls((d) => {
      const { text } = maskLiterals(d.value);
      for (const m of text.matchAll(/(?:var|style)\(\s*(--[a-zA-Z0-9_-]+)/g)) {
        if (!params.has(m[1]) && !decls.has(m[1])) freeReads.add(m[1]);
      }
    });
  });

  const AL = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const enc = (i) => (i < 36 ? AL[i] : AL[Math.floor((i - 36) / 36)] + AL[(i - 36) % 36]);
  let totalRenamed = 0;

  root.walkAtRules('function', (fn) => {
    const fnName = fn.params.match(/^(--[\w-]+)/)?.[1] ?? '';
    const paramPart = fn.params.slice(fnName.length);
    const params = new Set([...paramPart.matchAll(/--[a-zA-Z0-9_-]+/g)].map((m) => m[0]));
    const decls = new Set();
    fn.walkDecls((d) => { if (d.prop.startsWith('--')) decls.add(d.prop); });
    const locals = [...new Set([...params, ...decls])].filter(
      (x) => !untouchable.has(x) && !freeReads.has(x) && !classAndPropNames.has(x),
    );
    if (!locals.length) return;

    const txt = fn.toString();
    const freq = new Map();
    for (const l of locals) {
      let c = 0;
      for (const m of txt.matchAll(/--[a-zA-Z0-9_-]+/g)) if (m[0] === l) c++;
      freq.set(l, c);
    }
    locals.sort((a, b) => freq.get(b) - freq.get(a) || (a < b ? -1 : a > b ? 1 : 0));

    const map = new Map();
    let k = 0;
    for (const l of locals) {
      let cand;
      do { cand = `${renamePrefix}f${enc(k++)}`; } while (existingNames.has(cand) || untouchable.has(cand));
      if (cand.length < l.length) map.set(l, cand);
    }
    if (!map.size) return;

    fn.params = fnName + replaceDashedOutsideLiterals(paramPart, map);
    fn.walkDecls((d) => {
      if (map.has(d.prop)) d.prop = map.get(d.prop);
      d.value = replaceDashedOutsideLiterals(d.value, map);
    });
    totalRenamed += map.size;
  });

  return totalRenamed;
}

function buildHuffmanLocalityMap(eligible, firstPos, rawStr, prefix, reserved, preserveMatch, maxCount = Infinity) {
  const eligibleSet = new Set(eligible.map(([n]) => n));
  const stripped = rawStr.replace(/--[a-zA-Z0-9_-]+/g, (m) => (eligibleSet.has(m) ? prefix : m));
  const chFreq = new Map();
  for (let i = 0; i < stripped.length; i++) {
    const c = stripped[i];
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
      chFreq.set(c, (chFreq.get(c) ?? 0) + 1);
    }
  }
  const byCh = (chars) => [...chars].sort((a, b) => (chFreq.get(b) ?? 0) - (chFreq.get(a) ?? 0) || a.localeCompare(b)).join('');
  const hotAlpha = byCh('abcdefghijklmnopqrstuvwxyz');
  const hotAlnum = byCh('abcdefghijklmnopqrstuvwxyz0123456789');
  const A1 = hotAlpha;
  const A2A = hotAlpha.slice(0, 21);
  const A2B = hotAlnum.slice(0, 32);
  const m2 = A2A.length * A2B.length;

  const enc = (idx) => {
    if (idx < A1.length) return A1[idx];
    idx -= A1.length;
    if (idx < m2) return A2A[Math.floor(idx / A2B.length)] + A2B[idx % A2B.length];
    idx -= m2;
    const m3 = A2A.length * A2B.length * A2B.length;
    if (idx < m3) {
      return A2A[Math.floor(idx / (A2B.length * A2B.length))]
        + A2B[Math.floor((idx % (A2B.length * A2B.length)) / A2B.length)]
        + A2B[idx % A2B.length];
    }
    idx -= m3;
    return 'z' + idx.toString(36);
  };

  const byFreq = eligible.slice().sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const active = byFreq.slice(0, maxCount);
  const tier1 = active.slice(0, A1.length).sort((a, b) => firstPos.get(a[0]) - firstPos.get(b[0]));
  const tier2 = active.slice(A1.length, A1.length + m2).sort((a, b) => firstPos.get(a[0]) - firstPos.get(b[0]));
  const tier3 = active.slice(A1.length + m2).sort((a, b) => firstPos.get(a[0]) - firstPos.get(b[0]));
  const ordered = [...tier1, ...tier2, ...tier3];

  const used = new Set(reserved);
  if (maxCount < byFreq.length) {
    for (let i = maxCount; i < byFreq.length; i++) used.add(byFreq[i][0]);
  }
  const map = new Map();
  let k = 0;
  for (const [name] of ordered) {
    let short;
    do {
      short = `${prefix}${enc(k++)}`;
    } while (used.has(short) || preserveMatch(short));
    used.add(short);
    if (short !== name) map.set(name, short);
  }
  return map;
}

function buildStemStripMap(eligible, prefix, reserved, preserveMatch) {
  // Find common redundant private stem(s) (e.g. `--newt-f-`, `--ctx-`, `--gamut--`) to strip while preserving
  // indexed periodic array structure (e.g. `--newt-f-s1x..s12x` -> `--s1x..s12x`) for maximal LZ77 matches!
  const stemScore = new Map();
  for (const [name, count] of eligible) {
    for (let i = 3; i < name.length - 1; i++) {
      if (name[i] === '-') {
        const stem = name.slice(0, i + 1);
        if (stem.length <= prefix.length) continue;
        stemScore.set(stem, (stemScore.get(stem) ?? 0) + count * (stem.length - prefix.length));
      }
    }
  }
  const ranked = [...stemScore.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return new Map();

  const bestStem = ranked[0][0];
  const used = new Set(reserved);
  for (const [name] of eligible) {
    if (!name.startsWith(bestStem)) used.add(name);
  }
  const map = new Map();
  for (const [name] of eligible) {
    if (!name.startsWith(bestStem) || name.length <= bestStem.length) continue;
    const suffix = name.slice(bestStem.length);
    const cand = `${prefix}${suffix}`;
    if (cand.length < name.length && !used.has(cand) && !preserveMatch(cand)) {
      used.add(cand);
      map.set(name, cand);
    }
  }
  return map;
}

export function compactPrivateVars(cssOrRoot, {
  html = null,
  includeHtmlStyle = false,
  closedWorld = undefined,
  privatePattern = undefined,
  privatePrefixes = null,
  preserveNames = null,
  externalCss = '',
  renamePrefix = undefined,
  compactFnLocals = true,
  strategy = 'auto',
  metric = 'brotli',
} = {}) {
  const isRoot = typeof cssOrRoot !== 'string';
  const root = isRoot ? cssOrRoot : postcss.parse(cssOrRoot);

  const isClosedWorld = closedWorld !== undefined ? Boolean(closedWorld) : Boolean(html);
  const preserveMatch = makeNameMatcher(preserveNames);
  const privateMatch = makePrivateMatcher(privatePattern, privatePrefixes);
  const untouchable = collectUntouchableDashedIdents(root);

  const externalNames = collectExternalHtmlVars(html, { includeHtmlStyle });
  if (externalCss) {
    for (const m of externalCss.matchAll(/--[a-zA-Z0-9_-]+/g)) externalNames.add(m[0]);
  }

  const existingNames = new Set(externalNames);
  const declaredOrRegistered = new Set();
  const freq = new Map();
  const firstPos = new Map();
  let seqPos = 0;

  const recordOcc = (name) => {
    existingNames.add(name);
    freq.set(name, (freq.get(name) ?? 0) + 1);
    if (!firstPos.has(name)) firstPos.set(name, seqPos);
    seqPos++;
  };

  root.walk((n) => {
    if (n.type === 'atrule') {
      const an = n.name.toLowerCase();
      if (an === 'property') {
        const pn = n.params.trim();
        if (pn.startsWith('--')) {
          declaredOrRegistered.add(pn);
          recordOcc(pn);
        }
      } else if (an === 'container' || an === 'supports' || an === 'function') {
        const { text } = maskLiterals(n.params);
        for (const m of text.matchAll(/--[a-zA-Z0-9_-]+/g)) recordOcc(m[0]);
      }
    } else if (n.type === 'decl') {
      if (n.prop.startsWith('--')) {
        declaredOrRegistered.add(n.prop);
        recordOcc(n.prop);
      }
      const { text } = maskLiterals(n.value);
      for (const m of text.matchAll(/--[a-zA-Z0-9_-]+/g)) recordOcc(m[0]);
    }
  });

  const prefix = renamePrefix ?? (isClosedWorld ? '--' : '--_');

  let fnLocalsRenamed = 0;
  if (compactFnLocals) {
    fnLocalsRenamed = compactFunctionLocals(root, { untouchable, existingNames, renamePrefix: isClosedWorld ? '--' : '--_' });
  }

  const eligible = [];
  for (const [name, count] of freq) {
    if (untouchable.has(name)) continue;
    if (externalNames.has(name)) continue;
    if (preserveMatch(name)) continue;
    if (isClosedWorld) {
      if (!declaredOrRegistered.has(name)) continue;
    } else {
      if (!privateMatch(name)) continue;
    }
    eligible.push([name, count]);
  }

  if (!eligible.length) {
    return isRoot
      ? { root, renamedCount: 0, fnLocalsRenamed, strategy: 'none', renameMap: new Map() }
      : { css: root.toString(), renamedCount: 0, fnLocalsRenamed, strategy: 'none', renameMap: new Map() };
  }

  const eligibleSet = new Set(eligible.map(([n]) => n));
  const reserved = new Set();
  for (const name of existingNames) {
    if (!eligibleSet.has(name)) reserved.add(name);
  }
  for (const name of untouchable) reserved.add(name);

  const rawStr = root.toString();

  // Build candidate maps
  const candidates = [];
  if (strategy === 'huffman') {
    candidates.push({ name: 'huffman', map: buildHuffmanLocalityMap(eligible, firstPos, rawStr, prefix, reserved, preserveMatch) });
  } else if (strategy === 'stem') {
    candidates.push({ name: 'stem', map: buildStemStripMap(eligible, prefix, reserved, preserveMatch) });
  } else {
    // Auto strategy: compare Huffman-locality, common-stem stripping, hot-26 only, and no-op on target metric!
    candidates.push({ name: 'huffman', map: buildHuffmanLocalityMap(eligible, firstPos, rawStr, prefix, reserved, preserveMatch) });
    const stemMap = buildStemStripMap(eligible, prefix, reserved, preserveMatch);
    if (stemMap.size > 0) candidates.push({ name: 'stem', map: stemMap });
    if (eligible.length > 40) {
      candidates.push({ name: 'hot26', map: buildHuffmanLocalityMap(eligible, firstPos, rawStr, prefix, reserved, preserveMatch, 26) });
    }
    candidates.push({ name: 'none', map: new Map() });
  }

  let bestName = candidates[0].name;
  let bestMap = candidates[0].map;

  if (candidates.length > 1) {
    // Fast preview replacement on serialized CSS (safe because all keys are excluded from untouchables & literals masked)
    const { text: maskedSheet, saved: sheetSaved } = maskLiterals(rawStr);
    const preview = (map) => (map.size
      ? unmaskLiterals(maskedSheet.replace(/--[a-zA-Z0-9_-]+/g, (m) => map.get(m) ?? m), sheetSaved)
      : rawStr);

    // Score with fast metric first; for large sheets verify top 2 with exact metric!
    const scored = candidates.map((c) => {
      const txt = preview(c.map);
      return { ...c, txt, fast: measureFast(txt, metric), raw: Buffer.byteLength(txt, 'utf8') };
    });
    scored.sort((a, b) => a.fast - b.fast || a.raw - b.raw);

    // Check top 2 fast strategies + 'none' with exact metric so br11/gz9 is guaranteed monotonic
    const finalists = scored.slice(0, 2);
    if (!finalists.some((x) => x.name === 'stem')) {
      const stemCand = scored.find((x) => x.name === 'stem');
      if (stemCand) finalists.push(stemCand);
    }
    if (!finalists.some((x) => x.name === 'none')) {
      const noneCand = scored.find((x) => x.name === 'none');
      if (noneCand) finalists.push(noneCand);
    }
    let bestTuple = null;
    for (const f of finalists) {
      const ex = measureExact(f.txt, metric);
      const gz = metric === 'gzip' ? ex : measureExact(f.txt, 'gzip');
      const tup = [ex, gz, f.raw];
      if (!bestTuple || tupleBetter(tup, bestTuple)) {
        bestTuple = tup;
        bestName = f.name;
        bestMap = f.map;
      }
    }
  }

  applyRenameMapToRoot(root, bestMap);

  return isRoot
    ? { root, renamedCount: bestMap.size, fnLocalsRenamed, strategy: bestName, renameMap: bestMap }
    : { css: root.toString(), renamedCount: bestMap.size, fnLocalsRenamed, strategy: bestName, renameMap: bestMap };
}

// =============================================================================
// Pass 3: Canonical `@property` & `@keyframes` Grouping / Sorting
// =============================================================================
const PROP_DESC_ORDER = new Map([['syntax', 0], ['inherits', 1], ['initial-value', 2]]);

function canonicalizePropertyRule(at) {
  if (!at.nodes?.length) return '';
  const decls = at.nodes.filter((n) => n.type === 'decl');
  const others = at.nodes.filter((n) => n.type !== 'decl');
  for (const d of decls) {
    if (d.prop.toLowerCase() === 'syntax') {
      const m = d.value.trim().match(/^"([^"']*)"$/);
      if (m) d.value = `'${m[1]}'`;
    }
  }
  decls.sort((a, b) => {
    const oa = PROP_DESC_ORDER.get(a.prop.toLowerCase()) ?? 99;
    const ob = PROP_DESC_ORDER.get(b.prop.toLowerCase()) ?? 99;
    return oa - ob || a.prop.localeCompare(b.prop);
  });
  at.removeAll();
  for (const d of decls) at.append(d);
  for (const o of others) at.append(o);
  return decls.map((d) => `${d.prop.toLowerCase()}:${d.value}`).join(';');
}

function keyframeStructuralTemplate(at) {
  return at.nodes
    .map((n) => n.toString())
    .join('')
    .replace(/--[a-zA-Z0-9_-]+/g, '--_')
    .replace(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi, '#');
}

export function canonicalizeAtRules(cssOrRoot, {
  sortProperties = true,
  sortKeyframes = true,
  groupFontFaces = false,
} = {}) {
  const isRoot = typeof cssOrRoot !== 'string';
  const root = isRoot ? cssOrRoot : postcss.parse(cssOrRoot);
  if (!root.nodes?.length) {
    return isRoot
      ? { root, propertiesSorted: 0, keyframesSorted: 0, duplicatePropertiesPreserved: 0, duplicateKeyframesPreserved: 0 }
      : { css: root.toString(), propertiesSorted: 0, keyframesSorted: 0, duplicatePropertiesPreserved: 0, duplicateKeyframesPreserved: 0 };
  }

  const isHeaderPrelude = (n) => {
    if (n.type !== 'atrule') return false;
    const an = n.name.toLowerCase();
    if (an === 'charset' || an === 'import' || an === 'namespace') return true;
    if (an === 'layer' && (!n.nodes || n.nodes.length === 0)) return true;
    return false;
  };

  let propertiesSorted = 0;
  let duplicatePropertiesPreserved = 0;
  let keyframesSorted = 0;
  let duplicateKeyframesPreserved = 0;

  // 1. Top-level @property rules
  const propNodes = [];
  if (sortProperties) {
    const propCounts = new Map();
    for (const n of root.nodes) {
      if (n.type === 'atrule' && n.name.toLowerCase() === 'property') {
        const pn = n.params.trim();
        propCounts.set(pn, (propCounts.get(pn) ?? 0) + 1);
      }
    }
    const uniqueProps = [];
    const dupProps = [];
    for (const n of [...root.nodes]) {
      if (n.type === 'atrule' && n.name.toLowerCase() === 'property') {
        const pn = n.params.trim();
        const sig = canonicalizePropertyRule(n);
        n.remove();
        if (propCounts.get(pn) > 1) {
          dupProps.push(n);
        } else {
          uniqueProps.push({ node: n, sig, name: pn });
        }
      }
    }
    if (uniqueProps.length > 0 || dupProps.length > 0) {
      const sigFreq = new Map();
      for (const u of uniqueProps) sigFreq.set(u.sig, (sigFreq.get(u.sig) ?? 0) + 1);
      uniqueProps.sort((a, b) =>
        (sigFreq.get(b.sig) - sigFreq.get(a.sig))
        || (a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0)
        || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      );
      for (const u of uniqueProps) propNodes.push(u.node);
      for (const d of dupProps) propNodes.push(d);
      propertiesSorted = uniqueProps.length;
      duplicatePropertiesPreserved = dupProps.length;
    }
  }

  // 2. Top-level @keyframes rules
  const kfNodes = [];
  if (sortKeyframes) {
    const kfCounts = new Map();
    for (const n of root.nodes) {
      if (n.type === 'atrule' && /^(-webkit-)?keyframes$/i.test(n.name)) {
        const kn = `${n.name.toLowerCase()}:${n.params.trim()}`;
        kfCounts.set(kn, (kfCounts.get(kn) ?? 0) + 1);
      }
    }
    const uniqueKfs = [];
    const dupKfs = [];
    for (const n of [...root.nodes]) {
      if (n.type === 'atrule' && /^(-webkit-)?keyframes$/i.test(n.name)) {
        const kn = `${n.name.toLowerCase()}:${n.params.trim()}`;
        n.remove();
        if (kfCounts.get(kn) > 1) {
          dupKfs.push(n);
        } else {
          uniqueKfs.push({ node: n, tpl: keyframeStructuralTemplate(n), name: kn });
        }
      }
    }
    if (uniqueKfs.length > 0 || dupKfs.length > 0) {
      const tplFreq = new Map();
      for (const u of uniqueKfs) tplFreq.set(u.tpl, (tplFreq.get(u.tpl) ?? 0) + 1);
      uniqueKfs.sort((a, b) =>
        (tplFreq.get(b.tpl) - tplFreq.get(a.tpl))
        || (a.tpl < b.tpl ? -1 : a.tpl > b.tpl ? 1 : 0)
        || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      );
      for (const u of uniqueKfs) kfNodes.push(u.node);
      for (const d of dupKfs) kfNodes.push(d);
      keyframesSorted = uniqueKfs.length;
      duplicateKeyframesPreserved = dupKfs.length;
    }
  }

  const ffNodes = [];
  if (groupFontFaces) {
    for (const n of [...root.nodes]) {
      if (n.type === 'atrule' && n.name.toLowerCase() === 'font-face') {
        n.remove();
        ffNodes.push(n);
      }
    }
  }

  let anchor = null;
  for (const n of root.nodes) {
    if (isHeaderPrelude(n)) anchor = n;
    else break;
  }
  const toInsert = [...propNodes, ...kfNodes];
  if (toInsert.length) {
    if (anchor) {
      for (let i = toInsert.length - 1; i >= 0; i--) anchor.after(toInsert[i]);
    } else {
      for (let i = toInsert.length - 1; i >= 0; i--) root.prepend(toInsert[i]);
    }
  }
  if (ffNodes.length) {
    for (const ff of ffNodes) root.append(ff);
  }

  return isRoot
    ? { root, propertiesSorted, keyframesSorted, duplicatePropertiesPreserved, duplicateKeyframesPreserved }
    : { css: root.toString(), propertiesSorted, keyframesSorted, duplicatePropertiesPreserved, duplicateKeyframesPreserved };
}

// =============================================================================
// Pass 4: Exact Cascade-Disjoint Dependency DAG + Locality Grouping + SA
// =============================================================================
function normalizeSelectorForDisjoint(sel) {
  return sel.replace(/(?<!:):(before|after|first-line|first-letter)(?![\w-])/gi, '::$1');
}

function canAnalyzeSelectorsForDisjoint(node) {
  if (node.type === 'rule') {
    if (node.selector.includes('&') || /\s+i\s*\]/i.test(node.selector)) return null;
    if (node.nodes?.some((c) => c.type === 'rule' || c.type === 'atrule')) return null;
    return node.selectors.map((s) => normalizeSelectorForDisjoint(s.trim())).filter(Boolean);
  }
  let ok = true;
  const sels = [];
  node.walkRules((r) => {
    if (!ok) return;
    for (let p = r.parent; p && p !== node; p = p.parent) {
      if (p.type === 'rule') { ok = false; return; }
    }
    if (r.selector.includes('&') || /\s+i\s*\]/i.test(r.selector)) {
      ok = false;
      return;
    }
    for (const s of r.selectors) {
      const trimmed = s.trim();
      if (!trimmed) continue;
      sels.push(normalizeSelectorForDisjoint(trimmed));
    }
  });
  return ok && sels.length ? sels : null;
}

function classifyContainerNode(node) {
  if (node.type === 'rule') {
    const props = new Set();
    node.walkDecls((d) => props.add(d.prop.toLowerCase()));
    const selectors = canAnalyzeSelectorsForDisjoint(node);
    return { kind: 'rule', props, selectors, name: null };
  }
  if (node.type === 'atrule') {
    const an = node.name.toLowerCase();
    if (an === 'charset' || an === 'import' || an === 'namespace') {
      return { kind: 'prelude', props: new Set(), selectors: null, name: an };
    }
    if (an === 'layer') {
      const isStmt = !node.nodes || node.nodes.length === 0;
      return { kind: isStmt ? 'layer-stmt' : 'layer-block', props: new Set(), selectors: null, name: node.params.trim() };
    }
    if (an === 'property') {
      return { kind: 'property', props: new Set(), selectors: null, name: node.params.trim() };
    }
    if (/^(-webkit-)?keyframes$/i.test(an)) {
      return { kind: 'keyframes', props: new Set(), selectors: null, name: `${an}:${node.params.trim()}` };
    }
    if (an === 'function') {
      const m = node.params.match(/^(--[\w-]+)/);
      return { kind: 'function', props: new Set(), selectors: null, name: m ? m[1] : node.params.trim() };
    }
    if (GROUP_AT_RULES.has(an)) {
      let hasSpecialAt = false;
      node.walkAtRules((sub) => {
        if (!GROUP_AT_RULES.has(sub.name.toLowerCase())) hasSpecialAt = true;
      });
      if (hasSpecialAt) return { kind: 'pinned', props: new Set(), selectors: null, name: an };
      const props = new Set();
      node.walkDecls((d) => props.add(d.prop.toLowerCase()));
      const selectors = an === 'scope' ? null : canAnalyzeSelectorsForDisjoint(node);
      return { kind: 'cond', props, selectors, name: `${an} ${node.params}` };
    }
    return { kind: 'pinned', props: new Set(), selectors: null, name: an };
  }
  return { kind: 'pinned', props: new Set(), selectors: null, name: node.type };
}

function allSelectorPairsDisjoint(selsA, selsB, cache) {
  if (!selsA || !selsB || !selsA.length || !selsB.length) return false;
  if (selsA.length * selsB.length > 64) return false;
  for (const sA of selsA) {
    for (const sB of selsB) {
      if (sA === sB) return false;
      const key = sA < sB ? `${sA}\0${sB}` : `${sB}\0${sA}`;
      let disj = cache.get(key);
      if (disj === undefined) {
        disj = areSelectorsDisjoint(sA, sB);
        cache.set(key, disj);
      }
      if (!disj) return false;
    }
  }
  return true;
}

export function buildCascadeDag(nodes) {
  const N = nodes.length;
  const info = nodes.map(classifyContainerNode);
  const preds = Array.from({ length: N }, () => new Set());
  const succs = Array.from({ length: N }, () => new Set());
  const edges = [];

  const addEdge = (u, v) => {
    if (u >= v || succs[u].has(v)) return;
    succs[u].add(v);
    preds[v].add(u);
    edges.push([u, v]);
  };

  let lastPrelude = -1;
  let lastLayerStmt = -1;
  const lastLayerIdx = [];
  const lastByKindName = new Map();
  const lastPinnedByKind = new Map();

  for (let i = 0; i < N; i++) {
    const inf = info[i];
    if (inf.kind === 'prelude') {
      if (lastPrelude >= 0) addEdge(lastPrelude, i);
      lastPrelude = i;
      continue;
    }
    if (lastPrelude >= 0) addEdge(lastPrelude, i);

    if (inf.kind === 'layer-stmt') {
      if (lastLayerStmt >= 0) addEdge(lastLayerStmt, i);
      for (const li of lastLayerIdx) addEdge(li, i);
      lastLayerStmt = i;
      lastLayerIdx.push(i);
      continue;
    }
    if (lastLayerStmt >= 0) addEdge(lastLayerStmt, i);

    if (inf.kind === 'layer-block') {
      for (const li of lastLayerIdx) addEdge(li, i);
      lastLayerIdx.push(i);
      continue;
    }

    if (inf.kind === 'property' || inf.kind === 'keyframes' || inf.kind === 'function') {
      const k = `${inf.kind}\0${inf.name}`;
      const prev = lastByKindName.get(k);
      if (prev !== undefined) addEdge(prev, i);
      lastByKindName.set(k, i);
      continue;
    }

    if (inf.kind === 'pinned') {
      const prev = lastPinnedByKind.get(inf.name);
      if (prev !== undefined) addEdge(prev, i);
      lastPinnedByKind.set(inf.name, i);
      if (inf.name !== 'font-face' && inf.name !== 'counter-style') {
        for (let j = 0; j < i; j++) {
          if (info[j].kind === 'rule' || info[j].kind === 'cond') addEdge(j, i);
        }
      }
    }
  }
  for (let i = 0; i < N; i++) {
    if (info[i].kind === 'pinned' && info[i].name !== 'font-face' && info[i].name !== 'counter-style') {
      for (let j = i + 1; j < N; j++) {
        if (info[j].kind === 'rule' || info[j].kind === 'cond') addEdge(i, j);
      }
    }
  }

  const bucketToNodes = new Map();
  const allPropNodes = [];
  for (let i = 0; i < N; i++) {
    const inf = info[i];
    if (inf.kind !== 'rule' && inf.kind !== 'cond') continue;
    for (const p of inf.props) {
      if (p === 'all') { allPropNodes.push(i); continue; }
      for (const bk of conflictBucketKeys(p)) {
        let arr = bucketToNodes.get(bk);
        if (!arr) { arr = []; bucketToNodes.set(bk, arr); }
        if (arr[arr.length - 1] !== i) arr.push(i);
      }
    }
  }

  const disjointCache = new Map();
  const checkedPairs = new Set();

  const checkPair = (u, v) => {
    const pk = u * N + v;
    if (checkedPairs.has(pk)) return;
    checkedPairs.add(pk);
    let propHit = false;
    const pA = info[u].props;
    const pB = info[v].props;
    const [small, big] = pA.size <= pB.size ? [pA, pB] : [pB, pA];
    for (const a of small) {
      if (big.has(a)) { propHit = true; break; }
      for (const b of big) {
        if (propsConflictExtended(a, b)) { propHit = true; break; }
      }
      if (propHit) break;
    }
    if (!propHit) return;
    if (allSelectorPairsDisjoint(info[u].selectors, info[v].selectors, disjointCache)) return;
    addEdge(u, v);
  };

  for (const arr of bucketToNodes.values()) {
    if (arr.length < 2) continue;
    for (let a = 0; a < arr.length; a++) {
      const u = arr[a];
      for (let b = a + 1; b < arr.length; b++) {
        checkPair(u, arr[b]);
      }
    }
  }

  for (const u of allPropNodes) {
    for (let v = 0; v < N; v++) {
      if (u === v) continue;
      const infV = info[v];
      if (infV.kind !== 'rule' && infV.kind !== 'cond') continue;
      let hasStd = false;
      for (const p of infV.props) if (!p.startsWith('--')) { hasStd = true; break; }
      if (!hasStd) continue;
      const [lo, hi] = u < v ? [u, v] : [v, u];
      if (!allSelectorPairsDisjoint(info[lo].selectors, info[hi].selectors, disjointCache)) {
        addEdge(lo, hi);
      }
    }
  }

  return { info, preds, succs, edges };
}

export function verifyDagOrder(order, edges) {
  const pos = new Int32Array(order.length);
  for (let i = 0; i < order.length; i++) pos[order[i]] = i;
  for (let e = 0; e < edges.length; e++) {
    const [u, v] = edges[e];
    if (pos[u] >= pos[v]) return false;
  }
  return true;
}

function nodeLocalitySignature(node, inf) {
  if (inf.kind === 'property') return { group: '0:prop', tokens: new Set(['@property']) };
  if (inf.kind === 'keyframes') return { group: '1:kf', tokens: new Set(['@keyframes']) };
  if (inf.kind === 'prelude' || inf.kind === 'layer-stmt') return { group: '0:pre', tokens: new Set(['@pre']) };
  const s = node.toString();
  const tokens = new Set();
  if (node.type === 'atrule') {
    tokens.add(`@${node.name.toLowerCase()}`);
    tokens.add(`@${node.name.toLowerCase()}:${node.params.replace(/\d+/g, '#')}`);
  }
  for (const p of inf.props) {
    tokens.add(p.startsWith('--') ? p.replace(/\d+/g, '#') : p);
  }
  for (const m of s.slice(0, 160).matchAll(/(?:\.[a-zA-Z_-][\w-]*|\[[a-zA-Z0-9_-]+(?:=[^\]]+)?\])/g)) {
    tokens.add(m[0].replace(/\d+/g, '#'));
  }
  const group = node.type === 'atrule'
    ? `2:@${node.name.toLowerCase()}:${node.params.replace(/\d+/g, '#').slice(0, 48)}`
    : `3:${[...inf.props].sort().slice(0, 4).join(',')}`;
  return { group, tokens };
}

function similarityScore(sigA, sigB) {
  if (!sigA || !sigB) return 0;
  let score = sigA.group === sigB.group ? 4 : 0;
  const [small, big] = sigA.tokens.size <= sigB.tokens.size ? [sigA.tokens, sigB.tokens] : [sigB.tokens, sigA.tokens];
  let inter = 0;
  for (const t of small) if (big.has(t)) inter++;
  const union = sigA.tokens.size + sigB.tokens.size - inter;
  if (union > 0) score += (inter / union) * 3;
  return score;
}

function serializeChildNode(n) {
  const s = n.toString();
  if (n.type === 'atrule' && !n.nodes) return s.endsWith(';') ? s : `${s};`;
  return s;
}

function buildSuperUnits(nodes, dag) {
  const N = nodes.length;
  const unitOf = new Int32Array(N);
  const units = [];
  let i = 0;
  while (i < N) {
    const k = dag.info[i].kind;
    if (k === 'property' || k === 'keyframes') {
      const start = i;
      while (i < N && dag.info[i].kind === k) i++;
      const uid = units.length;
      const members = [];
      let text = '';
      for (let m = start; m < i; m++) {
        unitOf[m] = uid;
        members.push(m);
        text += serializeChildNode(nodes[m]);
      }
      units.push({ members, kind: k, text, sig: nodeLocalitySignature(nodes[start], dag.info[start]) });
    } else {
      const uid = units.length;
      unitOf[i] = uid;
      units.push({
        members: [i],
        kind: k,
        text: serializeChildNode(nodes[i]),
        sig: nodeLocalitySignature(nodes[i], dag.info[i]),
      });
      i++;
    }
  }

  const U = units.length;
  const uPreds = Array.from({ length: U }, () => new Set());
  const uSuccs = Array.from({ length: U }, () => new Set());
  const uEdges = [];
  for (const [u, v] of dag.edges) {
    const uu = unitOf[u];
    const vv = unitOf[v];
    if (uu !== vv && !uSuccs[uu].has(vv)) {
      uSuccs[uu].add(vv);
      uPreds[vv].add(uu);
      uEdges.push([uu, vv]);
    }
  }
  return { units, uPreds, uSuccs, uEdges };
}

function localityTopoOrder(units, uPreds, uSuccs) {
  const U = units.length;
  const indeg = new Int32Array(U);
  const ready = [];
  for (let u = 0; u < U; u++) {
    indeg[u] = uPreds[u].size;
    if (indeg[u] === 0) ready.push(u);
  }
  const order = [];
  let prevSig = null;

  while (ready.length > 0) {
    let bestIdx = 0;
    if (prevSig && ready.length > 1) {
      let bestScore = -1;
      const scanCap = Math.min(ready.length, 64);
      for (let i = 0; i < scanCap; i++) {
        const u = ready[i];
        const kindBonus = units[u].kind === 'prelude' || units[u].kind === 'layer-stmt'
          ? 100
          : (units[u].kind === 'property' ? 50 : (units[u].kind === 'keyframes' ? 40 : 0));
        const sc = kindBonus + similarityScore(prevSig, units[u].sig);
        if (sc > bestScore || (sc === bestScore && u < ready[bestIdx])) {
          bestScore = sc;
          bestIdx = i;
        }
      }
    } else if (ready.length > 1) {
      for (let i = 1; i < ready.length; i++) {
        if (ready[i] < ready[bestIdx]) bestIdx = i;
      }
    }
    const chosen = ready.splice(bestIdx, 1)[0];
    order.push(chosen);
    prevSig = units[chosen].sig;
    for (const v of uSuccs[chosen]) {
      indeg[v]--;
      if (indeg[v] === 0) ready.push(v);
    }
  }
  return order.length === U ? order : units.map((_, i) => i);
}

function mergeAdjacentIdenticalBlocksMonotonic(container, root, metric) {
  if (!container.nodes || container.nodes.length < 2) return 0;
  // Snapshot original children so we only keep merges that don't hurt whole-sheet exact metric
  const hasCandidate = container.nodes.some((a, i) => {
    const b = container.nodes[i + 1];
    if (!b) return false;
    if (
      a.type === 'atrule' && b.type === 'atrule'
      && a.name.toLowerCase() === b.name.toLowerCase()
      && MERGEABLE_GROUP_AT_RULES.has(a.name.toLowerCase())
      && a.params.trim() !== '' && a.params === b.params
      && a.nodes?.length && b.nodes?.length
    ) return true;
    if (
      a.type === 'rule' && b.type === 'rule'
      && a.selector === b.selector
      && a.nodes && b.nodes
      && !a.nodes.some((c) => c.type !== 'decl')
      && !b.nodes.some((c) => c.type !== 'decl')
    ) return true;
    return false;
  });
  if (!hasCandidate) return 0;

  const beforeM = measureCompression(root.toString());
  const beforeTup = scoreTuple(beforeM, metric);
  const snapClones = container.nodes.map((n) => n.clone());

  let merged = 0;
  let i = 0;
  while (i < container.nodes.length - 1) {
    const a = container.nodes[i];
    const b = container.nodes[i + 1];
    if (
      a.type === 'atrule' && b.type === 'atrule'
      && a.name.toLowerCase() === b.name.toLowerCase()
      && MERGEABLE_GROUP_AT_RULES.has(a.name.toLowerCase())
      && a.params.trim() !== '' && a.params === b.params
      && a.nodes?.length && b.nodes?.length
    ) {
      for (const ch of [...b.nodes]) { ch.remove(); a.append(ch); }
      b.remove();
      merged++;
      continue;
    }
    if (
      a.type === 'rule' && b.type === 'rule'
      && a.selector === b.selector
      && a.nodes && b.nodes
      && !a.nodes.some((c) => c.type !== 'decl')
      && !b.nodes.some((c) => c.type !== 'decl')
    ) {
      for (const ch of [...b.nodes]) { ch.remove(); a.append(ch); }
      b.remove();
      merged++;
      continue;
    }
    i++;
  }

  if (merged > 0) {
    const afterM = measureCompression(root.toString());
    const afterTup = scoreTuple(afterM, metric);
    if (tupleBetter(beforeTup, afterTup)) {
      container.removeAll();
      for (const cl of snapClones) container.append(cl);
      return 0;
    }
  }
  return merged;
}

function getContainerWholeSheetWrap(root, container) {
  if (container === root) return { prefix: '', suffix: '' };
  const SENTINEL = '/*__FOLD_BROTLI_SLOT__*/';
  const origChildren = [...container.nodes];
  container.removeAll();
  container.append(postcss.comment({ text: '__FOLD_BROTLI_SLOT__' }));
  const full = root.toString();
  container.removeAll();
  for (const ch of origChildren) container.append(ch);
  const idx = full.indexOf(SENTINEL);
  if (idx < 0) return { prefix: '', suffix: '' };
  return { prefix: full.slice(0, idx), suffix: full.slice(idx + SENTINEL.length) };
}

function annealContainer(container, root, {
  moves = 200,
  polishMoves = 10,
  seed = 9,
  metric = 'brotli',
  timeBudgetMs = 4000,
} = {}) {
  if (!container.nodes || container.nodes.length < 3) {
    const merged = mergeAdjacentIdenticalBlocksMonotonic(container, root, metric);
    return { moved: false, edges: 0, movesRun: 0, merged };
  }

  const nodes = [...container.nodes];
  const dag = buildCascadeDag(nodes);
  const { units, uPreds, uSuccs, uEdges } = buildSuperUnits(nodes, dag);
  const U = units.length;

  const { prefix: outerPrefix, suffix: outerSuffix } = getContainerWholeSheetWrap(root, container);
  const renderUnits = (ord) => {
    let body = '';
    for (let i = 0; i < ord.length; i++) body += units[ord[i]].text;
    return outerPrefix + body + outerSuffix;
  };

  const baseOrder = units.map((_, i) => i);
  const baseText = renderUnits(baseOrder);
  const baseM = measureCompression(baseText);
  let bestOrder = baseOrder;
  let bestTup = scoreTuple(baseM, metric);

  // Step 4b: Deterministic structural-similarity Kahn topological sort candidate (scored on whole sheet!)
  const locOrder = localityTopoOrder(units, uPreds, uSuccs);
  if (verifyDagOrder(locOrder, uEdges)) {
    const locM = measureCompression(renderUnits(locOrder));
    const locTup = scoreTuple(locM, metric);
    if (tupleBetter(locTup, bestTup)) {
      bestOrder = locOrder;
      bestTup = locTup;
    }
  }

  const movable = [];
  for (let u = 0; u < U; u++) {
    const k = units[u].kind;
    if (k === 'prelude' || k === 'layer-stmt' || k === 'property') continue;
    movable.push(u);
  }

  let movesRun = 0;
  if (movable.length >= 2 && moves > 0) {
    let s = (seed % 2147483647) || 1;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);

    let order = bestOrder.slice();
    const pos = new Int32Array(U);
    const syncPos = (ord) => { for (let i = 0; i < U; i++) pos[ord[i]] = i; };
    syncPos(order);

    const validRange = (u) => {
      let lo = 0;
      for (const p of uPreds[u]) if (pos[p] + 1 > lo) lo = pos[p] + 1;
      let hi = U - 1;
      for (const sc of uSuccs[u]) if (pos[sc] - 1 < hi) hi = pos[sc] - 1;
      return [lo, hi];
    };

    const proposeMove = (ord) => {
      syncPos(ord);
      // 25% of moves relocate a contiguous 2..5 unit block while keeping its internal relative order!
      if (rnd() < 0.25 && U >= 6) {
        const startPos = Math.floor(rnd() * (U - 2));
        const len = 2 + Math.floor(rnd() * Math.min(4, U - startPos - 1));
        const block = ord.slice(startPos, startPos + len);
        if (block.every((u) => {
          const k = units[u].kind;
          return k !== 'prelude' && k !== 'layer-stmt' && k !== 'property';
        })) {
          const blockSet = new Set(block);
          const rest = ord.filter((u) => !blockSet.has(u));
          const restPos = new Int32Array(U);
          for (let i = 0; i < rest.length; i++) restPos[rest[i]] = i;
          let lo = 0;
          let hi = rest.length;
          for (const u of block) {
            for (const p of uPreds[u]) if (!blockSet.has(p) && restPos[p] + 1 > lo) lo = restPos[p] + 1;
            for (const sc of uSuccs[u]) if (!blockSet.has(sc) && restPos[sc] < hi) hi = restPos[sc];
          }
          if (hi > lo) {
            const to = lo + Math.floor(rnd() * (hi - lo + 1));
            if (to !== startPos) {
              rest.splice(to, 0, ...block);
              return rest;
            }
          }
        }
      }

      for (let tries = 0; tries < 8; tries++) {
        const u = movable[Math.floor(rnd() * movable.length)];
        const [lo, hi] = validRange(u);
        if (hi <= lo) continue;
        const from = pos[u];
        let to;
        if (rnd() < 0.55) {
          let bestT = -1, bestSim = -1;
          for (let q = 0; q < 6; q++) {
            const cand = lo + Math.floor(rnd() * (hi - lo + 1));
            if (cand === from) continue;
            const sim = similarityScore(units[u].sig, units[ord[cand]].sig);
            if (sim > bestSim) { bestSim = sim; bestT = cand; }
          }
          to = bestT >= 0 ? bestT : (lo + Math.floor(rnd() * (hi - lo + 1)));
        } else {
          to = lo + Math.floor(rnd() * (hi - lo + 1));
        }
        if (to === from) continue;
        const next = ord.slice();
        next.splice(from, 1);
        next.splice(to, 0, u);
        return next;
      }
      return null;
    };

    let curFast = measureFast(renderUnits(order), metric);
    let bestFast = curFast;
    const topPool = [{ fast: curFast, ord: order.slice() }];
    const tStart = performance.now();

    for (let it = 0; it < moves; it++) {
      if (it > 0 && (it & 15) === 0 && (performance.now() - tStart) > timeBudgetMs * 0.6) break;
      const next = proposeMove(order);
      if (!next) continue;
      movesRun++;
      const nFast = measureFast(renderUnits(next), metric);
      const temp = 24 * (1 - it / moves);
      if (nFast < curFast || rnd() < Math.exp((curFast - nFast) / Math.max(1e-9, temp))) {
        order = next;
        curFast = nFast;
        if (curFast < bestFast) {
          bestFast = curFast;
          topPool.push({ fast: curFast, ord: order.slice() });
          if (topPool.length > 3) topPool.shift();
        }
      }
    }

    // Exact whole-sheet Brotli-11 + Gzip-9 evaluation of top fast-search candidates
    for (let ci = topPool.length - 1; ci >= 0; ci--) {
      if (ci < topPool.length - 1 && (performance.now() - tStart) > timeBudgetMs) break;
      const cand = topPool[ci];
      if (!verifyDagOrder(cand.ord, uEdges)) continue;
      const m = measureCompression(renderUnits(cand.ord));
      const tup = scoreTuple(m, metric);
      if (tupleBetter(tup, bestTup)) {
        bestTup = tup;
        bestOrder = cand.ord.slice();
      }
    }

    // Exact whole-sheet Brotli-11 + Gzip-9 greedy polish
    for (let p = 0; p < polishMoves; p++) {
      if ((performance.now() - tStart) > timeBudgetMs) break;
      const next = proposeMove(bestOrder);
      if (!next || !verifyDagOrder(next, uEdges)) continue;
      const m = measureCompression(renderUnits(next));
      const tup = scoreTuple(m, metric);
      if (tupleBetter(tup, bestTup)) {
        bestTup = tup;
        bestOrder = next;
      }
    }
  }

  const finalNodeOrder = [];
  for (const uid of bestOrder) {
    for (const m of units[uid].members) finalNodeOrder.push(m);
  }
  if (!verifyDagOrder(finalNodeOrder, dag.edges)) {
    throw new Error('brotli-opt: internal invariant failure — emitted order violated cascade DAG');
  }

  const moved = finalNodeOrder.some((idx, pos) => idx !== pos);
  if (moved) {
    const preCommitTup = scoreTuple(measureCompression(root.toString()), metric);
    container.removeAll();
    for (const idx of finalNodeOrder) container.append(nodes[idx]);
    const postCommitTup = scoreTuple(measureCompression(root.toString()), metric);
    if (!tupleBetter(postCommitTup, preCommitTup)) {
      container.removeAll();
      for (const n of nodes) container.append(n);
    }
  }
  const merged = mergeAdjacentIdenticalBlocksMonotonic(container, root, metric);
  return { moved, edges: dag.edges.length, movesRun, merged };
}

export function annealCascadeDisjointOrder(cssOrRoot, {
  moves = 200,
  polishMoves = 10,
  seed = 9,
  metric = 'brotli',
  timeBudgetMs = 4000,
  recurseGroups = true,
} = {}) {
  const isRoot = typeof cssOrRoot !== 'string';
  const root = isRoot ? cssOrRoot : postcss.parse(cssOrRoot);

  let containersOptimized = 0;
  let totalEdges = 0;
  let totalMoves = 0;
  let totalMerged = 0;

  if (recurseGroups) {
    const groupNodes = [];
    root.walkAtRules((at) => {
      if (GROUP_AT_RULES.has(at.name.toLowerCase()) && at.nodes && at.nodes.length >= 4) {
        groupNodes.push(at);
      }
    });
    groupNodes.reverse();
    // Focus nested annealing on sizable group containers (>= 2 KB or >= 8 rules)
    const sizable = groupNodes.filter((at) => at.nodes.length >= 8 || at.toString().length >= 2048);
    const innerBudget = Math.max(400, Math.floor((timeBudgetMs * 0.4) / Math.max(1, sizable.length)));
    for (const at of sizable) {
      const res = annealContainer(at, root, {
        moves: Math.min(moves, 150),
        polishMoves: Math.min(polishMoves, 8),
        seed: seed + containersOptimized,
        metric,
        timeBudgetMs: innerBudget,
      });
      containersOptimized++;
      totalEdges += res.edges;
      totalMoves += res.movesRun;
      totalMerged += res.merged;
    }
  }

  const topRes = annealContainer(root, root, {
    moves,
    polishMoves,
    seed,
    metric,
    timeBudgetMs,
  });
  containersOptimized++;
  totalEdges += topRes.edges;
  totalMoves += topRes.movesRun;
  totalMerged += topRes.merged;

  return isRoot
    ? { root, containersOptimized, totalEdges, totalMoves, totalMerged }
    : { css: root.toString(), containersOptimized, totalEdges, totalMoves, totalMerged };
}

// =============================================================================
// Unified 4-Pass Whole-Sheet Super-Compiler (`optimizeBrotli`)
// =============================================================================
export function optimizeBrotli(css, opts = {}) {
  const t0 = performance.now();
  const metric = opts.metric ?? 'brotli';
  const before = measureCompression(css);

  if (!css || !css.trim()) {
    return {
      css,
      accepted: false,
      before,
      after: before,
      savings: { raw: 0, rawPct: 0, gz9: 0, gz9Pct: 0, br11: 0, br11Pct: 0 },
      passes: {},
      ms: 0,
    };
  }

  const root = postcss.parse(css);

  // Pass 1: Safe Peephole Canonicalization & AST Minification
  let peepholeRes = { skipped: true };
  if (opts.peephole !== false) {
    peepholeRes = peepholeCanonicalize(root, {
      stripComments: opts.stripComments !== false,
      keepLicenseComments: Boolean(opts.keepLicenseComments),
      newlineBetweenTopRules: Boolean(opts.newlineBetweenTopRules),
    });
  }

  // Pass 3a (pre-grouping before variable renaming so renaming strategy scores on canonical @property/@keyframes layout)
  let atRulesRes = { skipped: true, propertiesSorted: 0, keyframesSorted: 0, duplicatePropertiesPreserved: 0, duplicateKeyframesPreserved: 0 };
  if (opts.sortAtRules !== false) {
    atRulesRes = canonicalizeAtRules(root, {
      sortProperties: opts.sortProperties !== false,
      sortKeyframes: opts.sortKeyframes !== false,
      groupFontFaces: Boolean(opts.groupFontFaces),
    });
  }

  // Pass 2: Huffman-Frequency & Locality-Aware Private Custom-Property Renaming
  let privateRes = { skipped: true, renamedCount: 0, fnLocalsRenamed: 0, strategy: 'none', renameMap: new Map() };
  if (opts.privateVars !== false) {
    privateRes = compactPrivateVars(root, {
      html: opts.html ?? null,
      includeHtmlStyle: Boolean(opts.includeHtmlStyle),
      closedWorld: opts.closedWorld,
      privatePattern: opts.privatePattern,
      privatePrefixes: opts.privatePrefixes ?? null,
      preserveNames: opts.preserveNames ?? null,
      externalCss: opts.externalCss ?? '',
      renamePrefix: opts.renamePrefix,
      compactFnLocals: opts.compactFnLocals !== false,
      strategy: opts.renameStrategy ?? 'auto',
      metric,
    });
  }

  // Pass 3b: Re-sort `@property` & `@keyframes` now that final compacted names are assigned
  if (opts.sortAtRules !== false && privateRes.renamedCount > 0) {
    atRulesRes = canonicalizeAtRules(root, {
      sortProperties: opts.sortProperties !== false,
      sortKeyframes: opts.sortKeyframes !== false,
      groupFontFaces: Boolean(opts.groupFontFaces),
    });
  }

  // Pass 4: Cascade-Disjoint Rule-Order Annealing + Monotonic Adjacent Block Merging
  let annealRes = { skipped: true, containersOptimized: 0, totalEdges: 0, totalMoves: 0, totalMerged: 0 };
  if (opts.anneal !== false) {
    annealRes = annealCascadeDisjointOrder(root, {
      moves: opts.moves ?? 200,
      polishMoves: opts.polishMoves ?? 10,
      seed: opts.seed ?? 9,
      metric,
      timeBudgetMs: opts.timeBudgetMs ?? 4000,
      recurseGroups: opts.recurseGroups !== false,
    });
  }

  if (root.nodes?.length) root.nodes[0].raws.before = '';
  const candidateCss = root.toString();

  // Safety guard: output MUST parse cleanly with PostCSS
  postcss.parse(candidateCss);

  const candMetrics = measureCompression(candidateCss);
  const accepted = !tupleBetter(scoreTuple(before, metric), scoreTuple(candMetrics, metric));
  const finalCss = accepted ? candidateCss : css;
  const after = accepted ? candMetrics : before;

  const rawSaved = before.raw - after.raw;
  const gz9Saved = before.gz9 - after.gz9;
  const br11Saved = before.br11 - after.br11;

  return {
    css: finalCss,
    accepted,
    before,
    after,
    savings: {
      raw: rawSaved,
      rawPct: roundPct(rawSaved, before.raw),
      gz9: gz9Saved,
      gz9Pct: roundPct(gz9Saved, before.gz9),
      br11: br11Saved,
      br11Pct: roundPct(br11Saved, before.br11),
    },
    passes: {
      peephole: {
        commentsRemoved: peepholeRes.commentsRemoved ?? 0,
        declsChanged: peepholeRes.declsChanged ?? 0,
        selectorsChanged: peepholeRes.selectorsChanged ?? 0,
      },
      privateVars: {
        renamedCount: privateRes.renamedCount ?? 0,
        fnLocalsRenamed: privateRes.fnLocalsRenamed ?? 0,
        strategy: privateRes.strategy ?? 'none',
        renameMap: privateRes.renameMap ?? new Map(),
      },
      atRules: {
        propertiesSorted: atRulesRes.propertiesSorted ?? 0,
        keyframesSorted: atRulesRes.keyframesSorted ?? 0,
        duplicatePropertiesPreserved: atRulesRes.duplicatePropertiesPreserved ?? 0,
        duplicateKeyframesPreserved: atRulesRes.duplicateKeyframesPreserved ?? 0,
      },
      anneal: {
        containersOptimized: annealRes.containersOptimized ?? 0,
        totalEdges: annealRes.totalEdges ?? 0,
        totalMoves: annealRes.totalMoves ?? 0,
        totalMerged: annealRes.totalMerged ?? 0,
      },
    },
    ms: Math.round((performance.now() - t0) * 10) / 10,
  };
}
