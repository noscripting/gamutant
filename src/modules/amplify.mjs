// The last step before a bundle's registers are pooled into bank slots: an unregistered number the sheet writes out
// many times is registered, where its part has a <number> slot to spare.
//
// An unregistered custom property is kept as text, and every var() of it is parsed again with whatever reads it, so a
// local read by a local read by a channel is parsed once for every path from a registered declaration down to it. What a
// parse costs goes by the operands it holds (arithmetic operators and math-function arguments); a registered property
// is parsed once and reads as a plain value. modules/dag/schedule.mjs does this for the nodes of a part's graph; the
// viewing conditions, the mixing weights and the PQ constants are text beside the graph, which it can't see.
//
// SPDX-License-Identifier: MIT
const MATH = new Set('calc min max clamp pow sqrt hypot sin cos tan atan2 atan asin acos exp log abs sign round mod rem progress'.split(' '));
const CHANNEL = /(^|[^\w-])(l|a|b|c|h|r|g|x|y|z|s|w|alpha)(?![\w(-])/;

export function operandsOf(text) {
  let n = 0; const stack = [];
  const re = /([a-z][a-z0-9-]*)?\(|\)|,|[*/]|\s[+-]\s/g;
  for (let m; (m = re.exec(text));) {
    if (m[0].endsWith('(')) { const k = !m[1] ? 'p' : MATH.has(m[1]) ? 'm' : 'c'; if (k !== 'c') n++; stack.push(k); }
    else if (m[0] === ')') stack.pop();
    else if (m[0] === ',') { if (stack.at(-1) === 'm') n++; }
    else n++;
  }
  return n;
}

// Every var() of a text: its name and its fallback.
export function varsOf(text) {
  const out = [];
  for (let i = text.indexOf('var('); i >= 0; i = text.indexOf('var(', i)) {
    let j = i + 4, depth = 1, comma = -1;
    for (; j < text.length && depth; j++) { const c = text[j]; if (c === '(') depth++; else if (c === ')') depth--; else if (c === ',' && depth === 1 && comma < 0) comma = j; }
    const inner = text.slice(i + 4, j - 1), cut = comma < 0 ? inner.length : comma - i - 4;
    out.push({ at: i, end: j, name: inner.slice(0, cut).trim(), fallback: comma < 0 ? null : inner.slice(cut + 1) });
    i = j;
  }
  return out;
}

// A part's declarations: name -> { registered, text }. Returns each unregistered number's copies and operands.
export function copiesOf(decls, registered) {
  const memo = new Map();
  const expand = (text) => {
    let out = '', i = 0;
    for (const v of varsOf(text)) {
      out += text.slice(i, v.at); i = v.end;
      if (registered.has(v.name) && decls.has(v.name)) out += ' 1 ';
      else if (decls.has(v.name)) { if (!memo.has(v.name)) { memo.set(v.name, ''); memo.set(v.name, expand(decls.get(v.name))); } out += memo.get(v.name); }
      else out += v.fallback === null ? ' 1 ' : expand(v.fallback);
    }
    return out + text.slice(i);
  };
  const uses = new Map();
  const visit = (text, seen) => {
    for (const v of varsOf(text)) {
      if (decls.has(v.name)) {
        if (registered.has(v.name) || seen.includes(v.name)) continue;
        uses.set(v.name, (uses.get(v.name) ?? 0) + 1);
        visit(decls.get(v.name), [...seen, v.name]);
      } else if (v.fallback !== null) visit(v.fallback, seen);
    }
  };
  for (const [n, text] of decls) if (registered.has(n) || !n.startsWith('--gamut--')) visit(text, []);
  return [...uses].map(([name, k]) => ({ name, uses: k, text: decls.get(name), full: expand(decls.get(name)) }));
}

// A number: math, a literal, or a local that is one; no channel keyword (a template is another number at each read),
// no color, no percentage or angle.
const isNumber = (full) => !CHANNEL.test(full) && !/%|deg|#|--|[\w-]*(?:color|oklab|oklch|srgb|xyz|transparent|none|currentcolor)/i.test(full)
  && /^\s*(?:calc|min|max|clamp|pow|sqrt|hypot|exp|log|abs|sign|round|mod|rem|progress|sin|cos)\(/.test(full);

// Every math function and parenthesis of a text that reads a var(): its start, end and text.
function groupsOf(text) {
  const out = [], stack = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') { const name = /[a-z][a-z0-9-]*$/.exec(text.slice(Math.max(0, i - 14), i))?.[0] ?? ''; stack.push({ at: i - name.length, name }); }
    else if (text[i] === ')') {
      const { at, name } = stack.pop();
      if (name && !MATH.has(name)) continue;
      const group = text.slice(at, i + 1);
      if (group.includes('var(')) out.push({ at, end: i + 1, text: group });
    }
  }
  return out;
}

// What a register would lose. WebKit keeps six decimals, so a number floored at a tiny constant can be one it rounds to
// 0, unless all the floor holds is an input (a luminance in cd/m2). An input in `asText` may be a formula over the
// channels of the color it is used in, so it is read where it is used.
const losesDigits = (text) => /^\s*(?:calc)?\(*max\((?:1e-\d+|0?\.000\d+),(?!\s*var\(--gamut-[a-z])/.test(text);

// registerCopies(root, postcss, { parts, room, unit, exact, pin, floor, name }): registers, across one bundle, the
// numbers whose copies cost the most: a local that is one, and a number written inside a channel's formula, which gets a
// local of its own first. `parts` are the part classes, unit(part) the part whose element a variant's class sits on;
// room(unit, numbers, colors) says if an element with so many numbers of this pass and so many colors may take one
// more; a number shared by parts of two banks takes a register outside them, so it has to save 100; `exact` are the parts whose numbers stay text; floor is the
// fewest operands a register has to save each part. Computing and reading one costs as much as about two operands, but it
// also adds a declaration and often a registration: below 60 the sheets grew past their limits for 1 to 3% of a part.
export function registerCopies(root, postcss, { parts, room, exact = new Set(), unit = (p) => p, bank = () => '', pin = () => false, floor = 12, name = 'amp', asText = [] }) {
  const registered = new Set(), numbers = new Set(), colors = new Set();
  root.walkAtRules('property', (r) => {
    registered.add(r.params.trim());
    const t = r.toString();
    if (!/inherits:\s*true/.test(t) && !/syntax:\s*['"]<(?:number|percentage)(?:\s*\|[^'"]*)?>['"]/.test(t)) colors.add(r.params.trim());
  });
  const decls = new Map([...parts].map((p) => [p, new Map()])), owners = new Map(), bad = new Set(), rules = [];
  root.walkRules((r) => {
    if (r.parent?.type === 'atrule' && /keyframes|function/.test(r.parent.name)) return;
    const guarded = r.parent?.type === 'atrule' && r.parent.name !== 'layer';
    const sels = r.selector.split(',').map((s) => s.trim()), own = sels.map((sel) => [...parts].find((p) => sel === `.${p}`));
    if (!guarded && own.every((p) => p && !exact.has(p))) rules.push({ rule: r, parts: own });
    for (const [i, sel] of sels.entries()) {
      const near = own[i] ?? [...parts].filter((p) => sel.includes(`.${p}`)).sort((a, b) => b.length - a.length)[0];
      if (!near) continue;
      r.walkDecls((d) => {
        if (d.prop.startsWith('--gamut--')) {
          if (!owners.has(d.prop)) owners.set(d.prop, new Set());
          owners.get(d.prop).add(unit(near));
          if (!own[i] || exact.has(near) || guarded || d.prop.endsWith('-s')) bad.add(d.prop);
        }
        if (own[i] && !guarded) decls.get(own[i]).set(d.prop, d.value);
      });
    }
  });
  const held = (set, u) => [...set].filter((n) => owners.get(n)?.has(u)).length;
  const fits = (units, gain) => (gain >= 100 || new Set([...units].map(bank)).size === 1) && [...units].every((u) => room(u, held(numbers, u), held(colors, u)));
  // the inputs a text reads, through the locals still kept as text
  const reads = (text, ds, seen = new Set()) => {
    for (const v of varsOf(text)) {
      if (seen.has(v.name)) continue;
      seen.add(v.name);
      if (ds.has(v.name) && !registered.has(v.name)) reads(ds.get(v.name), ds, seen);
      else if (v.fallback !== null) reads(v.fallback, ds, seen);
    }
    return seen;
  };
  const number = (text, whole, ds) => isNumber(whole) && !losesDigits(text) && (!asText.length || !asText.some((n) => reads(text, ds).has(n)));
  const picked = [];
  for (;;) {
    const copies = new Map([...decls].map(([p, ds]) => [p, copiesOf(ds, registered)])), score = new Map();
    for (const [p, list] of copies) for (const c of list) {
      const ds = decls.get(p);
      if (bad.has(c.name) || pin(c.name) || !number(c.text, c.full, ds)) continue;
      const gain = (c.uses - 1) * operandsOf(c.full);
      if (gain > 0) score.set(c.name, { gain: (score.get(c.name)?.gain ?? 0) + gain, parts: [...(score.get(c.name)?.parts ?? []), p], units: owners.get(c.name) });
    }
    // the numbers inside a rule's formulas
    for (const [at, { rule, parts: own }] of rules.entries()) {
      const found = new Map(), full = new Map(copies.get(own[0]).map((c) => [c.name, c.full]));
      const uses = (p, n) => (registered.has(n) || !n.startsWith('--gamut--') ? 1 : copies.get(p).find((c) => c.name === n)?.uses ?? 0);
      rule.walkDecls((d) => {
        if (bad.has(d.prop)) return;
        for (const g of groupsOf(d.value)) {
          if (g.text === d.value) continue;
          if (!found.has(g.text)) found.set(g.text, 0);
          found.set(g.text, found.get(g.text) + own.reduce((n, p) => n + uses(p, d.prop), 0));
        }
      });
      for (const [text, n] of found) {
        if (n <= own.length) continue;
        let whole = text;
        for (const v of varsOf(text).reverse()) whole = whole.slice(0, v.at) + (registered.has(v.name) ? ' 1 ' : full.get(v.name) ?? (v.fallback === null || v.name.startsWith('--gamut--') ? ' 1 ' : v.fallback)) + whole.slice(v.end);
        if (!number(text, whole.startsWith('(') ? `calc${whole}` : whole, decls.get(own[0]))) continue;
        const gain = (n - own.length) * operandsOf(whole);
        if (gain > 0) score.set(`${at} ${text}`, { gain, parts: own, units: new Set(own.map(unit)), rule, text });
      }
    }
    const next = [...score].filter(([, s]) => s.gain >= Math.max(65, floor * s.parts.length) && fits(s.units, s.gain)).sort((a, b) => b[1].gain - a[1].gain)[0];
    if (!next) break;
    let [prop, s] = next;
    if (s.rule) {
      prop = `--gamut--${name}${picked.length}`;
      s.rule.walkDecls((d) => { d.value = d.value.split(s.text).join(`var(${prop})`); });
      s.rule.prepend(postcss.decl({ prop, value: s.text.startsWith('(') ? `calc${s.text}` : s.text }));
      owners.set(prop, s.units);
      for (const p of s.parts) s.rule.walkDecls((d) => { if (decls.get(p).has(d.prop) || d.prop === prop) decls.get(p).set(d.prop, d.value); });
    }
    registered.add(prop); numbers.add(prop); picked.push({ name: prop, gain: s.gain, parts: s.parts });
    root.append(postcss.parse(`@property ${prop} { syntax: '<number> | <color>'; inherits: false; initial-value: transparent; }`).first);
  }
  return picked;
}
