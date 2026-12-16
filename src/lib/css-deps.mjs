// A stylesheet's dependency graph: every style rule and every definition (@property, @font-face, @keyframes,
// @counter-style, @position-try, @function) a node; the edges are names, a custom property one rule sets and another
// reads (var(), a style query), an anchor name, a font family, a keyframes or counter-style name, a function another
// calls. Only what css-trim.mjs reads: graph() and namesOf(). Blocks are PostCSS's, selectors postcss-selector-parser's,
// values and conditions CSSTools' tokenizer's.
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { tokenize, TokenType as T } from '@csstools/css-tokenizer';

// ---- tokens

const tokens = (css) => tokenize({ css }).filter((t) => t[0] !== T.EOF);
const trivia = (t) => t[0] === T.Whitespace || t[0] === T.Comment;
const opens = new Set([T.Function, T.OpenParen, T.OpenSquare, T.OpenCurly]), closes = new Set([T.CloseParen, T.CloseSquare, T.CloseCurly]);
// a value's groups: each function or parenthesis, its name (lowercase, '' for a parenthesis), its range and inner tokens
function groups(value, ts = tokens(value)) {
  const stack = [], out = [];
  for (let i = 0; i < ts.length; i++) {
    if (opens.has(ts[i][0])) stack.push(i);
    else if (closes.has(ts[i][0])) { const s = stack.pop(); if (s === undefined) continue;
      out.push({ fn: ts[s][0] === T.Function ? ts[s][4].value.toLowerCase() : '', start: ts[s][2], end: ts[i][3] + 1, inner: ts.slice(s + 1, i) }); } }
  return out;
}
// the tokens at a list's own level (nothing inside a function or parenthesis), trivia dropped
const level = (ts) => { let d = 0; return ts.filter((t) => { if (opens.has(t[0])) { d++; return false; } if (closes.has(t[0])) { d--; return false; } return d === 0 && !trivia(t); }); };
// a group's arguments: its inner tokens split at its own commas, trivia dropped
const args = (inner) => { const out = [[]]; let d = 0;
  for (const t of inner) { if (opens.has(t[0])) d++; else if (closes.has(t[0])) d--;
    if (d === 0 && t[0] === T.Comma) out.push([]); else if (!trivia(t)) out.at(-1).push(t); }
  return out; };
// a property or at-rule prelude's name, decoded
const ident = (raw) => { const t = tokens(raw).find((x) => !trivia(x)); return t && (t[0] === T.Ident || t[0] === T.String) ? t[4].value : raw.trim(); };
const isIdent = (t) => t?.[0] === T.Ident, dashed = (t) => isIdent(t) && t[4].value.startsWith('--'), lc = (t) => t[4].value.toLowerCase();
const text = (ts) => ts.map((t) => t[1]).join('').trim();
// CSS Fonts 4's generic family keywords (unquoted they name no @font-face), and the CSS-wide keywords
const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong', 'inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const WIDE = new Set(['initial', 'inherit', 'unset', 'revert', 'revert-layer', 'none']);
// the keywords of the animation shorthand's other longhands: an identifier among them is that keyword, not a name (css-animations-1 §3.11)
const ANIM_KW = new Set([...WIDE, 'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end', 'infinite', 'normal', 'reverse', 'alternate', 'alternate-reverse', 'forwards', 'backwards', 'both', 'running', 'paused', 'auto', 'replace', 'add', 'accumulate']);

const SIZE_KW = new Set(['xx-small', 'x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large', 'larger', 'smaller']);
// where the `font` shorthand's first family starts: after its size (a length, a percentage, a size keyword or a math
// function, the last at the top level) and the `/ line-height` after it; a system font (`font: caption`) has none
function afterSize(a) {
  let d = 0, k = -1; const sized = (t) => t[0] === T.Dimension || t[0] === T.Percentage || (isIdent(t) && SIZE_KW.has(lc(t)));
  for (let i = 0; i < a.length; i++) { const t = a[i];
    if (opens.has(t[0])) { if (d++ === 0 && t[0] === T.Function) { let j = i, e = 1; while (e && ++j < a.length) { if (opens.has(a[j][0])) e++; else if (closes.has(a[j][0])) e--; } d = 0; k = j + 1; i = j; } continue; }
    if (closes.has(t[0])) { d--; continue; }
    if (d === 0 && sized(t)) k = i + 1; }
  if (k < 0) return a.length;
  let j = k; while (j < a.length && trivia(a[j])) j++;
  if (a[j]?.[0] === T.Delim && a[j][4].value === '/') { j++; while (j < a.length && trivia(a[j])) j++;
    if (a[j]?.[0] === T.Function) { let e = 1; while (e && ++j < a.length) { if (opens.has(a[j][0])) e++; else if (closes.has(a[j][0])) e--; } }
    k = j + 1; }
  return k;
}
// a font list's families with their ranges: each comma item a string, or its identifiers joined by a space; in the
// `font` shorthand the first item's family is what follows the size
function families(prop, ts) {
  return args(ts).map((a, i) => {
    const k = prop === 'font' && i === 0 ? afterSize(a) : 0;
    const tail = a.slice(k).filter((t) => isIdent(t) || t[0] === T.String); if (!tail.length) return null;
    const name = tail[0][0] === T.String ? tail[0][4].value : tail.filter(isIdent).map((t) => t[4].value).join(' ');
    return { name: name.toLowerCase(), start: tail[0][2], end: tail.at(-1)[3] + 1 }; }).filter((x) => x && x.name && !GENERIC.has(x.name));
}

// ---- occurrences

// what one declaration names: occurrences { key, role, via, start, end } (on a var(): `fallback`, it has one, and
// `inFallback`, it sits in another's; on a style() test: `value`, null when it asks for the name alone), role one of
// define (anchor-name, a timeline's or a container's name), set (a counter), read, observe (transition-property: the
// name is watched, not read), mention (an identifier or string in a custom property's value, which the graph resolves
// against the sheet's definitions: a sheet may keep keyframes names in custom properties); ranges index the value
function valueUses(prop, value) {
  const p = prop.toLowerCase(), ts = tokens(value), out = [], custom = p.startsWith('--');
  const add = (key, role, via, t, extra) => out.push({ key, role, via, start: t[2], end: t[3] + 1, ...extra });
  for (const g of groups(value, ts)) { const a = args(g.inner), head = a[0]?.[0], lv = level(g.inner);
    if (g.fn === 'var' && dashed(head)) out.push({ key: head[4].value, role: 'read', via: 'var()', start: g.start, end: g.end, fallback: a.length > 1 });   // (fallback: it has one)
    else if (g.fn === 'anchor' || g.fn === 'anchor-size') { const n = lv.find(dashed); if (n) add(`anchor:${n[4].value}`, 'read', `${g.fn}()`, n); }
    else if (g.fn === 'style') for (const q of queries(g.inner)) add(q.name, 'read', 'style()', q.t, { value: q.value });
    else if (g.fn === 'counter' || g.fn === 'counters') { if (isIdent(head)) add(`counter:${head[4].value}`, 'read', `${g.fn}()`, head);
      const sa = a[g.fn === 'counter' ? 1 : 2] ?? [], s = sa[0]; if (isIdent(s)) add(`counter-style:${s[4].value}`, 'read', `${g.fn}()`, s);
      // a style chosen by var() names its fallback's style: counter(d, var(--loc, fmt-dot)) reads fmt-dot
      else if (s?.[0] === T.Function && s[4].value.toLowerCase() === 'var') for (const t of sa) if (isIdent(t) && !dashed(t)) add(`counter-style:${t[4].value}`, 'read', `${g.fn}() var() fallback`, t); }
    else if (g.fn === 'attr' && isIdent(head)) add(`attr:${head[4].value}`, 'read', 'attr()', head);
    else if (g.fn === 'reversed' && /^counter-(reset|set|increment)$/.test(p) && isIdent(head)) add(`counter:${head[4].value}`, 'set', p, head); }
  for (const t of ts) if (t[0] === T.Function && t[4].value.startsWith('--')) add(`function:${t[4].value}`, 'read', 'call', t);
  // a var() inside another's fallback is read only when that one has no value: `inFallback`
  const vs = out.filter((o) => o.via === 'var()'); for (const o of vs) o.inFallback = vs.some((w) => w !== o && w.fallback && w.start < o.start && o.end <= w.end);
  const top = level(ts), names = (f) => top.filter(f);
  const kw = (t) => isIdent(t) && !WIDE.has(lc(t));
  if (custom) for (const t of names((t) => isIdent(t) || t[0] === T.String)) add(t[4].value, 'mention', 'value', t);
  else if (p === 'anchor-name') for (const t of names(dashed)) add(`anchor:${t[4].value}`, 'define', p, t);
  else if (p === 'position-anchor' || p === 'anchor-scope') for (const t of names(dashed)) add(`anchor:${t[4].value}`, 'read', p, t);
  else if (p === 'font-family' || p === 'font') for (const f of families(p, ts)) out.push({ key: `font-face:${f.name}`, role: 'read', via: p, start: f.start, end: f.end });
  else if (p === 'animation') for (const t of names((t) => (isIdent(t) && !ANIM_KW.has(lc(t))) || t[0] === T.String)) add(`keyframes:${t[4].value}`, 'read', p, t);
  else if (p === 'animation-name') for (const t of names((t) => kw(t) || t[0] === T.String)) add(`keyframes:${t[4].value}`, 'read', p, t);
  else if (p === 'animation-timeline') for (const t of names(dashed)) add(`timeline:${t[4].value}`, 'read', p, t);
  else if (/^(view|scroll)-timeline(-name)?$|^timeline-scope$/.test(p)) for (const t of names(dashed)) add(`timeline:${t[4].value}`, 'define', p, t);
  else if (p === 'position-try' || p === 'position-try-fallbacks') for (const t of names(dashed)) add(`position-try:${t[4].value}`, 'read', p, t);
  else if (p === 'list-style' || p === 'list-style-type') for (const t of names((t) => kw(t) && !['inside', 'outside'].includes(lc(t)))) add(`counter-style:${t[4].value}`, 'read', p, t);
  else if (/^counter-(reset|set|increment)$/.test(p)) for (const t of names(kw)) add(`counter:${t[4].value}`, 'set', p, t);
  else if (p === 'container-name' || p === 'container') { const slash = top.findIndex((t) => t[0] === T.Delim && t[4].value === '/');
    for (const t of (slash < 0 ? top : top.slice(0, slash)).filter((t) => kw(t) && !(p === 'container' && ['normal', 'size', 'inline-size', 'scroll-state'].includes(lc(t))))) add(`container:${t[4].value}`, 'define', p, t); }
  else if (p === 'transition' || p === 'transition-property') for (const t of names(dashed)) add(t[4].value, 'observe', p, t);
  return out;
}
// what a declaration reads, as keys (valueUses' reads)
const valueReads = (prop, value) => [...new Set(valueUses(prop, value).filter((o) => o.role === 'read').map((o) => o.key))];
// the custom properties a value reads by var() alone, in order
const varReads = (value) => groups(value).filter((g) => g.fn === 'var').map((g) => args(g.inner)[0]?.[0]).filter(dashed).map((t) => t[4].value);

// a style() query's tests: style(--x), style(--x: 1), style((--a: 1) and (--b: 2)), each its name and value (null
// when it only asks for the name), `t` its name's token
function queries(inner) {
  const out = [], walk = (ts) => {
    const lv = level(ts);
    // Literal closed ranges start with a number, not the name. Keep the
    // bounds separate from equality and presence gates, including in held
    // value diagnostics.
    const range = /^(-?\d+)\s*<=\s*(--[\w-]+)\s*<=\s*(-?\d+)$/.exec(text(ts));
    if (range) {
      const t = lv.find(dashed);
      if (t) out.push({ name: range[2], value: null, range: [range[1], range[3]], t });
      return;
    }
    if (dashed(lv[0])) { const colon = ts.findIndex((t) => t[0] === T.Colon); out.push({ name: lv[0][4].value, value: colon < 0 ? null : text(ts.slice(colon + 1)), t: lv[0] }); return; }
    let d = 0, s = -1; for (let i = 0; i < ts.length; i++) { if (opens.has(ts[i][0])) { if (d++ === 0) s = i; } else if (closes.has(ts[i][0]) && --d === 0) walk(ts.slice(s + 1, i)); } };
  walk(inner); return out;
}
// what an at-rule's condition names: a @container's container names and its style() tests; each { key, via, value }
function conditionUses(at) {
  if (at.name.toLowerCase() !== 'container') return [];
  const ts = tokens(at.params), out = [];
  for (const part of args(ts)) { const h = part[0]; if (isIdent(h) && !['not', 'and', 'or'].includes(lc(h))) out.push({ key: `container:${h[4].value}`, via: '@container', value: null }); }
  for (const g of groups(at.params, ts)) if (g.fn === 'style') for (const q of queries(g.inner)) {
    out.push({ key: q.name, via: 'style()', value: q.value, ...(q.range && { range: q.range }) });
    // a test's value may read other names: style(--uuid-1: var(--uuid-pick-1))
    if (q.value) for (const v of varReads(q.value)) out.push({ key: v, via: 'var()', value: null });
  }
  return out;
}
const conditionReads = (at) => conditionUses(at).map((c) => c.key);
// the conditions a rule sits under, nearest first: the names they read
const conditionsOf = (rule) => { const out = []; for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule') out.push(...conditionReads(p)); return out; };

// ---- selectors

// a complex selector as the class sequences it can match: compounds of classes and attributes ([data-x]), an :is() or
// :where() one sequence an alternative (its last compound merged into the compound it sits in), :has() a reach from its
// compound to the classes inside it, :not() nothing (capped at 64 sequences a selector); its pseudo-classes and
// pseudo-elements by name
const ANY = /^:(is|where|matches|-webkit-any)$/;
function seqs(complex) {
  let out = [{ seq: [[]], has: [], tags: [] }];
  complex.each((t) => {
    if (t.type === 'combinator') out.forEach((v) => v.seq.push([]));
    else if (t.type === 'tag') out.forEach((v) => v.tags.push(t.value.toLowerCase()));
    else if (t.type === 'class') out.forEach((v) => v.seq.at(-1).push(t.value));
    else if (t.type === 'attribute' && t.attribute !== 'style') out.forEach((v) => v.seq.at(-1).push(`[${t.attribute}]`));
    else if (t.type === 'pseudo' && ANY.test(t.value)) { const alts = t.nodes.flatMap((x) => seqs(x));
      out = out.flatMap((v) => alts.map((a) => { const head = v.seq.slice(0, -1).map((c) => [...c]), inner = a.seq.map((c) => [...c]), tail = inner.pop();
        return { seq: [...head, ...inner, [...v.seq.at(-1), ...tail]], has: [...v.has, ...a.has], tags: [...v.tags, ...a.tags] }; })).slice(0, 64); }
    else if (t.type === 'pseudo' && t.value === ':has') { const ks = t.nodes.flatMap((x) => seqs(x)).flatMap((a) => a.seq.flat());
      out.forEach((v) => { if (v.seq.at(-1).length && ks.length) v.has.push([[...v.seq.at(-1)], ks]); }); } });
  return out;
}

// ---- definitions

const DEF = ['property', 'font-face', 'keyframes', '-webkit-keyframes', 'counter-style', 'position-try', 'function'];
const kindOf = (n) => { const at = n.name.toLowerCase(); return at === '-webkit-keyframes' ? 'keyframes' : at; };
// a definition's key: what defines it and the name it gives
function defKey(n) {
  const at = kindOf(n);
  const name = at === 'font-face' ? (() => { const d = n.nodes?.find((x) => x.type === 'decl' && x.prop.toLowerCase() === 'font-family'); return d ? families('font-family', tokens(d.value))[0]?.name ?? '' : ''; })()
    : at === 'function' ? (tokens(n.params).find((t) => !trivia(t))?.[4]?.value ?? '') : ident(n.params);
  return `${at === 'property' ? '' : `${at}:`}${name}`;
}
// a @function's own parameter group: the outermost `(` group belonging to its `--name(` prelude token
// (groups() emits innermost-first, so groups()[0] would pick a nested call inside a parameter default).
function fnParamGroup(n) {
  const ts = tokens(n.params), t0 = ts.find((t) => !trivia(t));
  return t0 ? groups(n.params, ts).find((x) => x.start === t0[2]) ?? null : null;
}
// a @function's own names (css-mixins-1: its parameters and its local custom properties; any other var() in it is the
// calling element's custom property, a read)
function bound(n) {
  const s = new Set(), g = fnParamGroup(n);
  if (g) for (const a of args(g.inner)) if (dashed(a[0])) s.add(a[0][4].value);
  n.walkDecls((d) => { const p = ident(d.prop); if (p.startsWith('--')) s.add(p); });
  return s;
}

// ---- the graph

const occOf = (d, p, conds) => { const u = valueUses(p, d.value); for (const c of conds) u.push({ key: c.key, role: 'read', via: c.via, value: c.value, ...(c.range && { range: c.range }), start: -1, end: -1, cond: true }); return u; };
const declOf = (d, conds) => { const p = ident(d.prop), uses = occOf(d, p, conds);
  return { decl: d, prop: p, value: d.value, important: !!d.important, uses, sets: p.startsWith('--') ? [p] : [], reads: [...new Set(uses.filter((o) => o.role === 'read').map((o) => o.key))] }; };
const condsOf = (from, stop) => { const out = []; for (let p = from.parent; p && p !== stop && p.type !== 'root'; p = p.parent) if (p.type === 'atrule') out.push(...conditionUses(p)); return out; };
const chainOf = (n) => { const out = []; for (let p = n.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule') out.unshift(`@${p.name} ${p.params}`.trim()); return out; };
const layerOf = (n) => { const out = []; for (let p = n.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule' && p.name.toLowerCase() === 'layer') out.unshift(p.params.trim() || '(anonymous)'); return out.join('.'); };
// the CSS a node uses: its at-rules, functions, properties, pseudo-classes and pseudo-elements
function featuresOf(n, decls, selector) {
  const f = new Set(); for (let p = n.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule') f.add(`@${p.name.toLowerCase()}`);
  if (n.type === 'atrule') f.add(`@${n.name.toLowerCase()}`);
  for (const d of decls) { f.add(d.prop.startsWith('--') ? 'custom property' : d.prop.toLowerCase()); for (const t of tokens(d.value)) if (t[0] === T.Function) f.add(`${t[4].value.toLowerCase()}()`); }
  if (selector) try { selectorParser((s) => { s.walkPseudos((x) => { f.add(x.value.toLowerCase()); }); }).processSync(selector); } catch {}
  return [...f];
}

// the graph of one sheet's text: its nodes in the sheet's order, who provides each name, and what a class reaches.
// `line0` places a sheet that starts inside a page (a <style>): its lines are the page's
function sheetGraph(src, from = 'sheet.css', { line0 = 1, sheet = from } = {}) {
  const root = postcss.parse(src, { from }), nodes = [], ruleNode = new Map();
  const defOf = (n) => { for (let p = n.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule' && DEF.includes(p.name.toLowerCase())) return p; return null; };
  root.walk((n) => {
    if (defOf(n)) return;   // a definition's own declarations are part of it
    if (n.type === 'atrule' && DEF.includes(n.name.toLowerCase())) {
      const key = defKey(n), at = kindOf(n), local = at === 'function' ? bound(n) : new Set(), decls = [], sets = [], reads = [];
      if (at === 'function') {
        const g = fnParamGroup(n);
        if (g) {
          const open = n.params.indexOf('(', g.start);
          if (open >= 0 && g.end - 1 > open) {
            for (const o of valueUses('--', n.params.slice(open + 1, g.end - 1))) {
              if (o.role === 'read' && !local.has(o.key) && o.key !== key) reads.push(o.key);
            }
          }
        }
      }
      n.walkDecls((d) => { const e = declOf(d, condsOf(d, n)); decls.push(e);
        if (at === 'keyframes') { if (e.prop.startsWith('--')) sets.push(e.prop); e.frame = d.parent.selector; }   // an animation writes what it steps
        for (const o of e.uses) if (o.role === 'read' && !(at === 'function' && local.has(o.key)) && o.key !== key) reads.push(o.key); });
      if (at === 'counter-style') n.walkDecls((d) => { const p = ident(d.prop), v = tokens(d.value).filter(isIdent).map((t) => t[4].value);
        if (p === 'system' && (v[0] ?? '').toLowerCase() === 'extends' && v[1]) reads.push(`counter-style:${v[1]}`); if (p === 'fallback' && v[0]) reads.push(`counter-style:${v[0]}`); });
      nodes.push({ n, kind: `@${at}`, defines: [key], classes: [], sets: [...new Set(sets)], reads: [...new Set(reads)], gates: [], decls, ...(at === 'function' ? { bound: [...local] } : {}) }); return; }
    if (n.type !== 'rule') return;
    const sels = [], has = [], tagsets = [];
    try { selectorParser((sel) => { sel.each((complex) => { for (const v of seqs(complex)) { sels.push(v.seq); has.push(...v.has); tagsets.push(v.tags); } }); }).processSync(n.selector); } catch {}
    const outer = condsOf(n, null), decls = [];
    // its declarations: its own, and those of the at-rules nested in it (a read may sit in a nested @supports),
    // each under its own conditions; a nested rule's are that rule's
    n.walkDecls((d) => { let o = d.parent; while (o.type !== 'rule') o = o.parent; if (o !== n) return; decls.push(declOf(d, [...condsOf(d, n), ...outer])); });
    const x = { n, kind: 'rule', sels, has, tagsets, classes: [...new Set(sels.flat(2))], decls };
    ruleNode.set(n, x); nodes.push(x); });
  nodes.forEach((x, i) => { x.id = i; x.sheet = sheet; x.lines = [x.n.source.start.line + line0 - 1, x.n.source.end.line + line0 - 1]; x.bytes = x.n.toString().length; x.in = chainOf(x.n); });
  // a definition's name mentioned in a custom property's value is a read of it (a keyframes
  // name or a font family in a variable)
  const defName = new Map(); for (const x of nodes) if (x.kind !== 'rule' && x.kind !== '@property') { const k = x.defines[0], nm = k.split(':').slice(1).join(':'); if (nm) defName.set(x.kind === '@font-face' ? nm.toLowerCase() : nm, k); }
  for (const x of nodes) for (const e of x.decls) for (const o of e.uses) if (o.role === 'mention') { const k = defName.get(o.key) ?? defName.get(o.key.toLowerCase()); if (k) { o.resolved = k; e.reads.push(k); } }
  for (const x of nodes) if (x.kind === 'rule') {
    const all = x.decls.flatMap((e) => e.uses);
    x.defines = [...new Set(all.filter((o) => o.role === 'define').map((o) => o.key))];
    x.sets = [...new Set([...x.decls.flatMap((e) => e.sets), ...all.filter((o) => o.role === 'set').map((o) => o.key)])];
    x.reads = [...new Set([...x.decls.flatMap((e) => e.reads), ...condsOf(x.n, null).map((c) => c.key)])];   // (its conditions even with no declaration under them)
    x.observes = [...new Set(all.filter((o) => o.role === 'observe').map((o) => o.key))];
    // its gates: each style() test it waits on, from the @container rules around it (and nested in it) and from if()
    x.gates = []; const seen = new Set();
    for (const e of x.decls) for (const o of e.uses) if (o.via === 'style()') { const g = { name: o.key, ...(o.range && { range: o.range }), value: o.value ?? (o.cond ? null : undefined), where: o.cond ? '@container' : `if() in ${e.prop}` }; const k = JSON.stringify(g); if (!seen.has(k)) { seen.add(k); x.gates.push(g); } }
    for (const c of condsOf(x.n, null)) if (c.via === 'style()') { const g = { name: c.key, ...(c.range && { range: c.range }), value: c.value, where: '@container' }, k = JSON.stringify(g); if (!seen.has(k)) { seen.add(k); x.gates.push(g); } }
    for (const g of x.gates) if (g.value === undefined) g.value = null;
    x.layer = layerOf(x.n); x.features = featuresOf(x.n, x.decls, x.n.selector);
    // nesting: the rule it sits in, and the rules in it
    for (let p = x.n.parent; p && p.type !== 'root'; p = p.parent) if (ruleNode.has(p)) { x.parent = ruleNode.get(p).id; break; }
    x.parent ??= null; }
  for (const x of nodes) if (x.kind !== 'rule') { x.observes = []; x.layer = layerOf(x.n); x.features = featuresOf(x.n, x.decls); x.parent = null; }
  for (const x of nodes) x.children = []; for (const x of nodes) if (x.parent != null) nodes[x.parent].children.push(x.id);
  return finish({ src, root, nodes, sheets: [sheet] });
}
// who provides each name, and what a class reaches through the selectors below it (a compound reaches only when all
// its classes are in: .a.m and .b.m are two features' modifiers)
function finish(g) {
  const { nodes } = g, providers = new Map(), readers = new Map(), add = (m, k, x) => { if (!m.has(k)) m.set(k, []); m.get(k).push(x); };
  for (const x of nodes) { for (const k of new Set([...x.defines, ...x.sets])) add(providers, k, x); for (const k of x.reads) add(readers, k, x); }
  const below = new Map(), steps = [];
  const step = (comp, ds) => { steps.push([comp, ds]); comp.forEach((k) => { if (!below.has(k)) below.set(k, new Set()); ds.forEach((d) => below.get(k).add(d)); }); };
  for (const x of nodes) { for (const c of x.sels ?? []) c.forEach((comp, i) => { const ds = c.slice(i + 1).flat(); if (comp.length && ds.length) step(comp, ds); }); for (const [comp, ds] of x.has ?? []) step(comp, ds); }
  const reach = (cls) => { const S = new Set(cls); for (let grew = true; grew;) { grew = false; for (const [comp, ds] of steps) if (comp.every((k) => S.has(k))) for (const d of ds) if (!S.has(d)) { S.add(d); grew = true; } } return S; };
  const inside = (x, S) => x.kind === 'rule' && x.classes.length && x.sels.some((c) => { const ks = c.flat(); return ks.length && ks.every((k) => S.has(k)); });
  return { ...g, providers, readers, below, reach, inside };
}

// the graph as css-trim cuts it: a rule reads what the rules nested in it read (a cut keeps them together), and a
// read nothing in the sheet defines or sets is no edge (a page's input, a builtin); each node keeps its own as `own`
export function closed(g) {
  const known = new Set(g.nodes.flatMap((x) => [...x.defines, ...x.sets])), acc = g.nodes.map((x) => [...x.reads]);
  for (let i = g.nodes.length - 1; i >= 0; i--) { const p = g.nodes[i].parent; if (p != null) acc[p].push(...acc[i]); }
  g.nodes.forEach((x, i) => { x.own = x.reads; x.reads = [...new Set(acc[i])].filter((r) => known.has(r)); });
  return g;
}
// the graph of one sheet's text, and the views over it: slice / sheetOf / ranges
export function graph(src, from = 'sheet.css') {
const g = closed(sheetGraph(src, from)), { root, nodes, providers, reach, inside } = g;
// a slice: the classes' rules, then what they read: definitions, global rules, and (listed, not taken) another
// feature's rules that set or define it
// (the names a page's markup holds, a custom property it sets or reads, an animation it names: their
// registrations and the classless rules that provide them)
// (seed: the rules to start from instead of the classes' own, as css-trim.mjs picks them by the page's elements)
// (accept: whether a provider rule may be taken; a page's cut takes only the ones whose selectors match the page)
function slice(cls, { names = [], seed, accept = () => true } = {}) {
  const S = reach(cls), take = new Set(seed ?? nodes.filter((x) => inside(x, S)).map((x) => x.id)), outside = new Map();
  for (const k of names) for (const p of [...(providers.get(k) ?? []), ...['keyframes', 'counter-style', 'font-face', 'position-try', 'function'].flatMap((t) => providers.get(`${t}:${k}`) ?? [])]) if ((p.kind !== 'rule' || !p.classes.length) && (p.kind !== 'rule' || accept(p))) take.add(p.id);
  const todo = [...take];
  while (todo.length) { const x = nodes[todo.pop()];
    for (const r of [...x.reads, ...x.sets]) { const ps = providers.get(r) ?? [], mine = ps.filter((p) => take.has(p.id));
      for (const p of ps) { if (take.has(p.id)) continue;
        if ((p.kind !== 'rule' || !p.classes.length) && (p.kind !== 'rule' || accept(p))) { take.add(p.id); todo.push(p.id); }
        else if (x.reads.includes(r) && !mine.some((m) => m.defines.includes(r) || m.sets.includes(r))) { if (!outside.has(r)) outside.set(r, new Set()); p.classes.forEach((k) => outside.get(r).add(k)); } } } }
  return { S, ids: [...take].sort((a, b) => a - b), outside, names };
}
const ranges = (ids) => { const out = []; for (const id of ids) { const [a, b] = nodes[id].lines, last = out.at(-1); if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b); else out.push([a, b]); } return out; };
// the cut sheet: the nodes, each in its at-rules; a classless rule keeps its custom properties only where the cut
// reads them (followed through the declarations it keeps: a :root of many features' values gives each its own)
let readSomewhere = null;
const sheetOf = (ids, names = [], selectors = new Map(), { keepCustom = false } = {}) => { const keep = new Set(ids.map((id) => nodes[id].n)), copy = root.clone(), orig = [], cl = [];
  const vars = varReads, globalIds = ids.filter((id) => nodes[id].kind === 'rule' && !nodes[id].classes.length);
  // (a node's reads: var() in its values, a style query over it, and, for a definition, what its own text reads)
  const need = new Set([...names, ...ids.filter((id) => !globalIds.includes(id)).flatMap((id) => [...nodes[id].reads, ...vars(nodes[id].n.toString())])]);
  for (let grew = true; grew;) { grew = false; for (const id of globalIds) for (const d of nodes[id].n.nodes) if (d.type === 'decl' && (!d.prop.startsWith('--') || need.has(d.prop))) for (const r of vars(d.value)) if (!need.has(r)) { need.add(r); grew = true; } }
  root.walk((n) => { orig.push(n); }); copy.walk((n) => { cl.push(n); });
  const map = new Map(orig.map((n, i) => [n, cl[i]])), kept = new Set([...keep].map((n) => map.get(n)));
  const keepTree = new Set(); for (const n of kept) { n.walk?.((d) => { keepTree.add(d); }); for (let p = n; p && p.type !== 'root'; p = p.parent) keepTree.add(p); }
  // a custom property no CSS in the sheet reads is an output (one a script reads): it stays; one the
  // sheet reads elsewhere but this cut does not is plumbing and goes
  readSomewhere ??= new Set(nodes.flatMap((x) => [...x.reads, ...vars(x.n.toString())]));
  if (!keepCustom) for (const id of globalIds) for (const d of map.get(nodes[id].n).nodes ?? []) if (d.type === 'decl' && d.prop.startsWith('--') && !need.has(d.prop) && readSomewhere.has(d.prop)) keepTree.delete(d);
  // statements every cut keeps: @import, @charset, @namespace, @layer a, b;
  copy.each((n) => { if (n.type === 'atrule' && (['import', 'charset', 'namespace'].includes(n.name) || (n.name === 'layer' && !n.nodes))) keepTree.add(n); });
  for (const [id, sel] of selectors) { const n = map.get(nodes[id].n); if (n) n.selector = sel; }   // a kept rule's selector list cut to what matched (css-trim)
  copy.walk((n) => { if (!keepTree.has(n) && n.type !== 'comment') n.remove(); });
  copy.walkComments((c) => { c.remove(); });
  return copy.toString().replace(/\n{3,}/g, '\n\n').trim() + '\n'; };
const kb = (b) => `${(b / 1024).toFixed(1)} KB`, total = (ids) => ids.reduce((s, id) => s + nodes[id].bytes, 0);
  return { ...g, slice, sheetOf, ranges, total, kb };
}
// the names a page's text holds (its markup, its other sheets): custom properties and animation names, whose
// definitions a page's cut keeps (css-trim.mjs)
export const namesOf = (html) => [...new Set([...html.matchAll(/--[A-Za-z_][\w-]*/g)].map((m) => m[0]).concat([...html.matchAll(/animation(?:-name)?\s*:\s*([\w-]+)/g)].map((m) => m[1])))];
