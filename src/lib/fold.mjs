// The folding passes: the sheet cut into rules and expressions, rewritten, put back together, every output the same.
// nest: a registered color read once is written inside its reader. across: an expression two or more rules write is
// written once for all of them. share: an expression one rule writes more than once is written once. build.mjs runs
// them on each group of parts (sheets()).

// the sheet as top-level pieces, braces matched, comments and strings skipped
export function pieces(css) {
  const out = []; let i = 0;
  while (i < css.length) {
    if (/\s/.test(css[i])) { let j = i; while (j < css.length && /\s/.test(css[j])) j++; out.push({ kind: 'ws', text: css.slice(i, j) }); i = j; continue; }
    if (css.startsWith('/*', i)) { const j = css.indexOf('*/', i + 2) + 2; out.push({ kind: 'comment', text: css.slice(i, j) }); i = j; continue; }
    let j = i, depth = 0, q = null;
    for (; j < css.length; j++) { const ch = css[j]; if (q) { if (ch === q && css[j - 1] !== '\\') q = null; continue; }
      if (ch === '"' || ch === "'") q = ch; else if (css.startsWith('/*', j)) j = css.indexOf('*/', j + 2) + 1;
      else if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) { j++; break; } } else if (ch === ';' && depth === 0) { j++; break; } }
    out.push({ kind: 'rule', text: css.slice(i, j) }); i = j;
  }
  return out;
}
// An expression is found and replaced whole: never right after a name's character, so `(x)` is not the tail of
// `calc(x)` nor `rgb(x)` of `srgb(x)` (a split on the text wrote `calcvar(--_s-…)`: 26 on gamutant.css, 21 on newt.css,
// 0 with this, 2026-11-21; here since 2026-11-01)
const NAME = /[\w-]/;
const places = (t, g) => { const out = []; for (let i = t.indexOf(g); i >= 0; i = t.indexOf(g, i + 1)) if (i === 0 || !NAME.test(t[i - 1])) { out.push(i); i += g.length - 1; } return out; };
export const count = (t, g) => places(t, g).length;
export const replace = (t, g, by) => { let out = '', last = 0; for (const i of places(t, g)) { out += t.slice(last, i) + by; last = i + g.length; } return out + t.slice(last); };
// Pass nest: a registered, non-inherited <color> declared once and read once in the whole sheet, by a later declaration of
// the same rule, is written inside its reader, a relative color nested in it: worked out once there with no
// registration, and its 32-bit floats reach the reader whole (through var() a registered color arrives at 6 digits).
//   nest(css, sheet) -> { css, report }   (sheet: the whole stylesheet the counts are taken over; css by default)
export function nest(css, sheet = css) {
  const props = new Map([...sheet.matchAll(/@property (--[\w-]+) \{ syntax: '<color>'; inherits: false;[^}]*\}\n?/g)].map((m) => [m[1], m[0]]));
  const count = (t, s) => t.split(s).length - 1;
  const P = pieces(css), gone = new Set();
  for (const p of P) {
    if (p.kind !== 'rule' || p.text.trimStart().startsWith('@')) continue;
    for (let changed = true; changed;) {
      changed = false;
      for (const m of p.text.matchAll(/(?<=^|[{;])\s*(--[\w-]+): ([^;]*);/g)) {
        const [, name, value] = m, ref = `var(${name})`;
        if (!props.has(name) || gone.has(name) || count(sheet, ref) !== 1 || count(p.text, ref) !== 1 || count(sheet, `${name}:`) !== 1) continue;
        const at = p.text.indexOf(`${name}: ${value};`);
        if (p.text.indexOf(ref) < at) continue;
        p.text = p.text.replace(new RegExp(`\\n?\\s*${name.replace(/-/g, '\\-')}: [^;]*;`), '').replace(ref, value);
        sheet = sheet.replace(ref, value).replace(`${name}:`, ''); gone.add(name); changed = true; break;
      }
    }
  }
  const out = P.map((p) => (p.kind === 'rule' && p.text.startsWith('@property') && gone.has(p.text.match(/@property (--[\w-]+)/)?.[1]) ? '' : p.text)).join('');
  return { css: out.replace(/\n{3,}/g, '\n\n'), report: `${gone.size} registered colors nested in their one reader` };
}
// Pass share: an expression a rule writes more than once is written once, as an unregistered property of that rule the
// others read by var(): the same tokens come back where it is read (worked out there, as before), so every output is
// the same; the rule's own declaration is the one its elements see, so inheritance never reaches it.
//   share(css, { prefix, minLength }) -> { css, report }
export function share(css, { prefix = '', minLength = 40 } = {}) {
  let n = 0, saved = 0;
  // a group: a parenthesized expression or a function call, whole
  const groups = (body) => { const out = new Map();
    for (let i = 0; i < body.length; i++) { if (body[i] !== '(') continue;
      let st = i; while (st > 0 && /[\w-]/.test(body[st - 1])) st--;
      let d = 0, j = i; for (; j < body.length; j++) { if (body[j] === '(') d++; else if (body[j] === ')' && !--d) break; }
      const g = body.slice(st, j + 1); if (g.length >= minLength && !/[;{}]/.test(g) && !g.startsWith('style(') && (!g.startsWith('var(') || g.includes(','))) out.set(g, (out.get(g) ?? 0) + 1); }
    return out; };
  const rule = (text) => {
    const open = text.indexOf('{'), head = text.slice(0, open + 1); let body = text.slice(open + 1, text.lastIndexOf('}'));
    const added = [];
    for (;;) {
      const name = () => `--_s-${prefix}${n.toString(36)}`, cost = (g, k) => (k - 1) * g.length - (name().length + 4 + k * (name().length + 5));
      const best = [...groups(body)].map(([g]) => [g, count(body, g)]).filter(([g, k]) => k > 1 && cost(g, k) > 0).sort((a, b) => cost(b[0], b[1]) - cost(a[0], a[1]))[0];
      if (!best) break;
      const v = name(); n++; saved += cost(...best); body = replace(body, best[0], `var(${v})`); added.push(`${v}: ${best[0]};`);
    }
    return added.length ? `${head}\n  ${added.join('\n  ')}${body}}` : text;
  };
  const walk = (src) => pieces(src).map((p) => {
    if (p.kind !== 'rule' || p.text.startsWith('@property')) return p.text;
    if (p.text.trimStart().startsWith('@')) { const o = p.text.indexOf('{'), c = p.text.lastIndexOf('}'); return o < 0 ? p.text : `${p.text.slice(0, o + 1)}${walk(p.text.slice(o + 1, c))}}`; }
    return p.text.includes('{') ? rule(p.text) : p.text;
  }).join('');
  const out = walk(css);
  return { css: out, report: `${n} expressions written once, ${saved} bytes` };
}
// Pass across: an expression written in two or more rules is written once, as an unregistered property declared on every
// element those rules select (one rule of their selectors, at the end); each rule reads it by var(). The rules select
// different elements, so each element works it out once, as before; the text that comes back is the same.
//   across(css, { prefix, minLength }) -> { css, report }   (before share: share's names belong to one rule)
export function across(css, { prefix = '', minLength = 60, scope = false, noWrapWhole = false } = {}) {
  const P = pieces(css), rules = [];
  const collect = (list, ctx = []) => list.forEach((p) => {
    if (p.kind !== 'rule' || p.text.startsWith('@property') || p.text.startsWith('@keyframes')) return;
    const o = p.text.indexOf('{'); if (o < 0) return;
    if (p.text.trimStart().startsWith('@')) {
      const inner = pieces(p.text.slice(o + 1, p.text.lastIndexOf('}')));
      p.inner = inner;
      collect(inner, [...ctx, p.text.slice(0, o).trim()]);
      return;
    }
    p.ctx = ctx;
    rules.push(p);
  });
  collect(P);
  const splitAnd = (s) => {
    const out = []; let d = 0, st = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') d++; else if (s[i] === ')') d--;
      else if (!d && s.slice(i, i + 5) === ' and ') { out.push(s.slice(st, i).trim()); st = i + 5; i += 4; }
    }
    out.push(s.slice(st).trim());
    return out;
  };
  const normGuard = (s) => s.replace(/\s+/g, '');
  const ENGINE_GUARDS = new Set([
    '@supports (-moz-orient: inline)', '@supports not (-moz-orient: inline)',
    '@supports (font: -apple-system-body)',
    '@supports (font: -apple-system-body) and (not (color: if(style(--a: b): red)))',
    '@supports (color: if(style(--a: b): red)) and (font: -apple-system-body)',
    '@supports (container-type: scroll-state)', '@supports not (container-type: scroll-state)',
    '@supports (color: alpha(from red / 0.5))', '@supports not (color: alpha(from red / 0.5))',
    '@supports (color: alpha(from red / 0.5)) and (not (font: -apple-system-body))',
    '@supports (not (color: alpha(from red / 0.5))) or (font: -apple-system-body)',
    '@supports (color: if(style(--a: b): red))', '@supports not (color: if(style(--a: b): red))',
    '@supports (color: color-mix(in srgb, red 50%, red 50%, red 0%))', '@supports not (color: color-mix(in srgb, red 50%, red 50%, red 0%))',
  ].map(normGuard));
  const isIfGuard = (c) => normGuard(c) === '@supports(color:if(style(--a:b):red))';
  const commonCtx = (rs) => {
    if (!scope) return [];
    // Keep only engine/feature-exclusive @supports guards; skip verbose universal feature guards that bloat output.
    const exact = (r) => r.ctx.filter((c) => ENGINE_GUARDS.has(normGuard(c)));
    const common = exact(rs[0]).filter((c) => rs.every((r) => exact(r).some((x) => normGuard(x) === normGuard(c))));
    // Shared @container conditions: if every rule in rs is inside a @container query restricting the same
    // custom property to concrete style(--prop: val) clauses (e.g. --gamut-method: adaptive / ray-trace / edge-seeker),
    // guard the hoisted rule with the union of those clauses so default elements never allocate dormant variables.
    const cClauses = (r) => r.ctx.filter((c) => c.startsWith('@container')).flatMap((c) => splitAnd(c.slice(10).trim()));
    const byProp = (r) => {
      const m = new Map();
      for (const cl of cClauses(r)) {
        const inner = cl.startsWith('(') && cl.endsWith(')') ? cl.slice(1, -1).trim() : cl;
        const parts = inner.split(/\s+or\s+/).map((x) => x.trim());
        const ms = parts.map((x) => x.match(/^style\((--[\w-]+):\s*([\w-]+)\)$/));
        if (ms.every(Boolean) && new Set(ms.map((x) => x[1])).size === 1) {
          const prop = ms[0][1];
          if (!m.has(prop)) m.set(prop, new Set());
          for (const x of ms) m.get(prop).add(x[2]);
        }
      }
      return m;
    };
    const maps = rs.map(byProp);
    // Prefer scoping by a single @container property (method first, else target) to keep wrappers minimal.
    for (const prop of maps[0].keys()) {
      if (maps.every((m) => m.has(prop))) {
        const vals = [...new Set(maps.flatMap((m) => [...m.get(prop)]))];
        common.push(`@container ${vals.map((v) => `style(${prop}: ${v})`).join(' or ')}`);
        break;
      }
    }
    return common;
  };
  const head = (p) => p.text.slice(0, p.text.indexOf('{')).trim(), body = (p) => p.text.slice(p.text.indexOf('{') + 1);
  const groupsOf = (t) => { const out = new Set();
    for (let i = 0; i < t.length; i++) { if (t[i] !== '(') continue; let st = i; while (st > 0 && /[\w-]/.test(t[st - 1])) st--;
      let d = 0, j = i; for (; j < t.length; j++) { if (t[j] === '(') d++; else if (t[j] === ')' && !--d) break; }
      const g = t.slice(st, j + 1); if (g.length >= minLength && !/[;{}]/.test(g) && !g.startsWith('style(') && (!g.startsWith('var(') || g.includes(','))) out.add(g); }
    return out; };
  const shared = new Map(); let n = 0, saved = 0;
  for (;;) {
    const where = new Map();
    for (const r of rules) for (const g of groupsOf(body(r))) { if (!where.has(g)) where.set(g, []); where.get(g).push(r); }
    const gain = ([g, rs]) => { const k = rs.reduce((t, r) => t + count(body(r), g), 0), name = `--_x-${prefix}${n.toString(36)}`;
      return (k - 1) * g.length - k * (name.length + 5) - (name.length + 4) - [...new Set(rs.map(head))].join(', ').length - 4; };
    // Never hoist an expression out of an @supports (color: if(...)) rule to share with a non-if() rule:
    // doing so forces eager custom-property allocation on every element and defeats lazy if() short-circuiting.
    const canHoist = (rs) => !scope || !(rs.some((r) => r.ctx.some(isIfGuard)) && rs.some((r) => !r.ctx.some(isIfGuard)));
    const isWholeDecl = (r, g) => {
      const b = body(r);
      let i = b.indexOf(g);
      while (i >= 0) {
        let l = i - 1; while (l >= 0 && /\s/.test(b[l])) l--;
        let ri = i + g.length; while (ri < b.length && /\s/.test(b[ri])) ri++;
        if (b[l] === ':' && (ri >= b.length || b[ri] === ';' || b[ri] === '}')) return true;
        i = b.indexOf(g, i + 1);
      }
      return false;
    };
    const best = [...where]
      .filter(([g, rs]) => rs.length > 1 && canHoist(rs) && (!noWrapWhole || !(rs.every((r) => count(body(r), g) === 1) && rs.some((r) => isWholeDecl(r, g)))))
      .map((x) => [x, gain(x)]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])[0];
    if (!best) break;
    const [[g, rs], v] = best, name = `--_x-${prefix}${(n++).toString(36)}`; saved += v;
    for (const r of rs) r.text = `${r.text.slice(0, r.text.indexOf('{') + 1)}${replace(body(r), g, `var(${name})`)}`;
    const sel = [...new Set(rs.map(head))].join(', '), ctx = commonCtx(rs), key = `${ctx.join('\0')}\x01${sel}`;
    if (!shared.has(key)) shared.set(key, { ctx, sel, decls: [] }); shared.get(key).decls.push(`${name}: ${g};`);
  }
  const emit = (list) => list.map((p) => (p.inner ? `${p.text.slice(0, p.text.indexOf('{') + 1)}${emit(p.inner)}}` : p.text)).join('');
  const wrapCtx = (ctx, inner) => ctx.reduceRight((acc, c) => `${c} { ${acc} }`, inner);
  const out = emit(P) + [...shared.values()].map(({ ctx, sel, decls }) => `\n${wrapCtx(ctx, `${sel} {\n  ${decls.join('\n  ')}\n}`)}`).join('');
  return { css: out, report: `${n} expressions written once across rules, ${saved} bytes` };
}

// Shared pool of depth-indexed typed @function identity evaluators:
//   @function <prefix><tag><depth>(--x <type>: <initial>) returns <type> { result: var(--x); }
// Keying by (type, initial, DAG-depth) prevents self-nesting cycles while keeping function count O(depth) instead of
// O(parts * steps).
export function evalPool({ prefix = '--ev-' } = {}) {
  const fns = new Map();
  const slug = (type, initial) => {
    if (type === '<color>' && initial === 'black') return 'c';
    if (type === '<color>' && initial === 'transparent') return 't';
    if (type === '<color>' && initial === 'oklch(none none none / none)') return 'o';
    if (type === '<number>' && initial === '0') return 'n';
    if (type === '<number>' && initial === '1') return 'u';
    if (type === '<number>' && initial === '-1') return 'm';
    if (type === '<percentage>' && initial === '0%') return 'p';
    if (type === '<percentage>' && initial === '-1%') return 'q';
    if (type === '<angle>' && initial === '0deg') return 'a';
    return `${type.replace(/[^a-z]/g, '')}-${initial.replace(/[^a-z0-9]/gi, '_')}_`;
  };
  return {
    use(type, initial, depth) {
      const name = `${prefix}${slug(type, initial)}${depth}`;
      if (!fns.has(name)) fns.set(name, `@function ${name}(--x ${type}: ${initial}) returns ${type} { result: var(--x); }`);
      return name;
    },
    emit() { return [...fns.values()].join('\n'); },
    get size() { return fns.size; },
  };
}

// Pass stage: register-free float32 common-subexpression elimination inside relative color() calls in unbounded linear
// spaces (xyz-d65, srgb-linear). Hoists repeated subexpressions into an inner color(from ... <space> ... / alpha) stage
// so each evaluates once at 32-bit float precision with zero @property registrations, bounded by maxDepth to stay under
// Firefox's 75-deep color-function nesting limit.
const COLOR_CALL = /\b(?:color|color-mix|oklab|oklch|lab|lch|rgb|hsl|hwb)\(/gi;
const UNSAFE_STAGE = /\b(?:alpha|none|random|random-item|attr|color|color-mix|oklab|oklch|lab|lch)\b/i;
const SPACE_KW = { 'xyz-d65': ['x', 'y', 'z'], 'srgb-linear': ['r', 'g', 'b'] };

function splitTop(str, sep = ' ') {
  const out = []; let depth = 0, cur = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (!depth && (sep === ' ' ? /\s/.test(ch) : ch === sep)) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function colorNestDepth(expr) {
  let depth = 0, max = 0;
  const stack = [];
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') {
      let st = i; while (st > 0 && /[\w-]/.test(expr[st - 1])) st--;
      const fn = expr.slice(st, i).toLowerCase();
      const isColor = /^(color|color-mix|oklab|oklch|lab|lch|rgb|hsl|hwb)$/.test(fn);
      stack.push(isColor);
      if (isColor) { depth++; if (depth > max) max = depth; }
    } else if (expr[i] === ')') {
      if (stack.pop()) depth--;
    }
  }
  return max;
}

function parseRelativeColor(body) {
  const trimmed = body.trim();
  if (!/^from\s+/i.test(trimmed)) return null;
  const slashParts = splitTop(trimmed, '/');
  if (slashParts.length > 2) return null;
  const alpha = slashParts.length === 2 ? slashParts[1].trim() : null;
  const tokens = splitTop(slashParts[0], ' ');
  // Expected: ['from', origin, space, c0, c1, c2]
  if (tokens.length !== 6 || tokens[0].toLowerCase() !== 'from') return null;
  const [, origin, space, c0, c1, c2] = tokens;
  return { origin, space: space.toLowerCase(), channels: [c0, c1, c2], alpha };
}

function stageSubexprs(text, minLength) {
  const out = new Map();
  const add = (g) => {
    const t = g.trim();
    if (t.length < minLength || /[;{}]/.test(t) || UNSAFE_STAGE.test(t) || t.startsWith('var(') || t.startsWith('calc(')) return;
    out.set(t, (out.get(t) ?? 0) + 1);
  };
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '(') continue;
    let st = i; while (st > 0 && /[\w-]/.test(text[st - 1])) st--;
    let d = 0, j = i;
    for (; j < text.length; j++) { if (text[j] === '(') d++; else if (text[j] === ')' && !--d) break; }
    if (d !== 0) continue;
    add(text.slice(st, j + 1));
    // Also consider the inner expression of unary math wrappers like sign(E) / abs(E) when it has no top-level comma.
    if (st < i) {
      const inner = text.slice(i + 1, j);
      if (splitTop(inner, ',').length === 1) add(inner);
    }
  }
  return out;
}

const hasKw = (text, kw) => new RegExp(`(?<![\\w-])${kw}(?![\\w-])`).test(text);
const wrapCalc = (e) => (/^[a-z]$/i.test(e) ? e : `calc(${e})`);

function stageOneColor(fullCall, { spaces, minLength }) {
  const inner = fullCall.slice(6, -1); // strip color( ... )
  const parsed = parseRelativeColor(inner);
  if (!parsed || !spaces.includes(parsed.space)) return null;
  const kw = SPACE_KW[parsed.space];
  if (!kw) return null;
  const { origin, space, channels, alpha } = parsed;
  const alphaTail = alpha != null ? ` / ${alpha}` : '';
  const innerAlpha = alpha != null ? ' / alpha' : '';

  // Case A: a single repeated subexpression across channels hoisted into a free/overwritable channel slot.
  const combined = channels.join(' ');
  const candidates = [...stageSubexprs(combined, minLength)]
    .map(([g]) => [g, count(combined, g)])
    .filter(([, k]) => k >= 2)
    .sort((a, b) => (b[1] - 1) * b[0].length - (a[1] - 1) * a[0].length);
  for (const [g] of candidates) {
    const after = channels.map((c) => replace(c, g, '__SLOT__'));
    const afterAll = after.join(' ') + (alpha != null ? ` ${alpha}` : '');
    const slot = kw.findIndex((k) => !hasKw(afterAll, k));
    if (slot < 0) continue;
    const targetKw = kw[slot];
    const outerCh = after.map((c) => c.replaceAll('__SLOT__', targetKw));
    const innerCh = kw.map((k, i) => (i === slot ? wrapCalc(g) : k));
    const rewritten = `color(from color(from ${origin} ${space} ${innerCh.join(' ')}${innerAlpha}) ${space} ${outerCh.join(' ')}${alphaTail})`;
    if (rewritten.length < fullCall.length) return rewritten;
  }

  // Case B: per-channel repeated subexpression (E0, E1, E2) when each outer channel uses only its own E_i
  // and alpha uses no channel keywords.
  if (alpha != null && kw.some((k) => hasKw(alpha, k))) return null;
  const picked = [];
  for (let i = 0; i < 3; i++) {
    const ch = channels[i];
    const best = [...stageSubexprs(ch, minLength)]
      .map(([g]) => [g, count(ch, g)])
      .filter(([, k]) => k >= 2)
      .sort((a, b) => (b[1] - 1) * b[0].length - (a[1] - 1) * a[0].length)[0];
    if (!best) { picked.push(null); continue; }
    const after = replace(ch, best[0], kw[i]);
    const otherUsed = kw.some((k, j) => j !== i && hasKw(after, k)) || hasKw(replace(ch, best[0], '__X__'), kw[i]);
    if (otherUsed) return null;
    picked.push({ g: best[0], after });
  }
  if (picked.filter(Boolean).length >= 2) {
    const innerCh = kw.map((k, i) => (picked[i] ? wrapCalc(picked[i].g) : k));
    const outerCh = channels.map((c, i) => (picked[i] ? picked[i].after : c));
    if (picked.every((p, i) => p || !kw.some((k, j) => j !== i && picked[j] && hasKw(channels[i], k)))) {
      const rewritten = `color(from color(from ${origin} ${space} ${innerCh.join(' ')}${innerAlpha}) ${space} ${outerCh.join(' ')}${alphaTail})`;
      if (rewritten.length < fullCall.length) return rewritten;
    }
  }
  return null;
}

export function stage(css, { maxDepth = 60, minLength = 24, spaces = ['xyz-d65', 'srgb-linear'] } = {}) {
  let staged = 0;
  const stageValue = (val) => {
    let cur = val;
    for (let guard = 0; guard < 16; guard++) {
      if (colorNestDepth(cur) >= maxDepth) break;
      let changed = false;
      for (let i = 0; i < cur.length; i++) {
        if (!cur.startsWith('color(', i) || (i > 0 && NAME.test(cur[i - 1]))) continue;
        let d = 0, j = i + 5;
        for (; j < cur.length; j++) { if (cur[j] === '(') d++; else if (cur[j] === ')' && !--d) break; }
        if (d !== 0) continue;
        const call = cur.slice(i, j + 1);
        const next = stageOneColor(call, { spaces, minLength });
        if (next) {
          cur = cur.slice(0, i) + next + cur.slice(j + 1);
          staged++; changed = true; break;
        }
      }
      if (!changed) break;
    }
    return cur;
  };
  const stageRule = (text) => {
    const open = text.indexOf('{'), close = text.lastIndexOf('}');
    if (open < 0 || close < 0) return text;
    const head = text.slice(0, open + 1), body = text.slice(open + 1, close);
    const out = body.replace(/((?:^|;)\s*[\w-]+\s*:\s*)([^;]+)/g, (m, pre, val) => (
      val.includes('color(from') ? `${pre}${stageValue(val)}` : m
    ));
    return `${head}${out}}`;
  };
  const walk = (src) => pieces(src).map((p) => {
    if (p.kind !== 'rule' || p.text.startsWith('@property') || p.text.startsWith('@keyframes')) return p.text;
    if (p.text.trimStart().startsWith('@')) {
      const o = p.text.indexOf('{'), c = p.text.lastIndexOf('}');
      if (o < 0) return p.text;
      if (p.text.trimStart().startsWith('@function')) return stageRule(p.text);
      return `${p.text.slice(0, o + 1)}${walk(p.text.slice(o + 1, c))}}`;
    }
    return p.text.includes('{') ? stageRule(p.text) : p.text;
  }).join('');
  const out = walk(css);
  return { css: out, staged, report: `${staged} relative color stage(s) inserted` };
}

// Pass bank: pools private `inherits: false` @property registrations across mutually exclusive parts that share an
// output group (e.g. parts that all write --gamut-out). `groups` maps each class name either to a group string (one
// unit per class) or `[group, unit]` (several classes sharing one unit, e.g. `.decimal-add/.sub/.mul/.fma` in one
// `fma` unit). Any property with inherits: true, universal syntax (`*`, unless `universal: true`), missing
// initial-value (except `*`), referenced in style(...), written in @keyframes, listed in `pin`, or touched by >1 unit
// or an unclassified selector is left pinned. Single-unit groups are left untouched. Accepts an array of CSS chunk
// strings (or one string) and returns { chunks, css, propsCss, slots, renamed, saved, apply, report }.
export function bank(input, { groups = {}, prefix = '--_b-', pin = [], universal = false, radix = 10 } = {}) {
  const isArr = Array.isArray(input), chunks = isArr ? [...input] : [input];
  const whole = chunks.join('\n');
  const props = new Map();
  for (const m of whole.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]+)\}/g)) {
    const [, name, body] = m;
    const syn = body.match(/syntax:\s*(['"])([^'"]+)\1/)?.[2];
    const inh = body.match(/inherits:\s*(true|false)/)?.[1];
    const ini = body.match(/initial-value:\s*([^;]+)/)?.[1]?.trim();
    if (!props.has(name)) props.set(name, { syn, inh, ini });
  }
  const pinned = new Set(typeof pin === 'function' ? [...props.keys()].filter(pin) : pin);
  for (const [n, p] of props) {
    if (p.inh !== 'false' || !p.syn) { pinned.add(n); continue; }
    if (p.syn === '*') { if (!universal || p.ini !== undefined) pinned.add(n); continue; }
    if (!p.ini) pinned.add(n);
  }
  for (const m of whole.matchAll(/style\(\s*(--[\w-]+)/g)) pinned.add(m[1]);
  const partNames = Object.keys(groups).sort((a, b) => b.length - a.length);
  const partRe = partNames.length ? new RegExp(`\\.(${partNames.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g') : null;
  const groupOf = (p) => (Array.isArray(groups[p]) ? groups[p][0] : groups[p]);
  const unitOf = (p) => (Array.isArray(groups[p]) ? groups[p][1] : p);
  const touches = new Map(), unitGroup = new Map();
  const touch = (n, p) => {
    if (!props.has(n)) return;
    const u = unitOf(p);
    unitGroup.set(u, groupOf(p));
    if (!touches.has(n)) touches.set(n, new Set());
    touches.get(n).add(u);
  };
  const scan = (src) => {
    for (const p of pieces(src)) {
      if (p.kind !== 'rule') continue;
      const t = p.text.trimStart();
      if (t.startsWith('@property')) continue;
      if (t.startsWith('@keyframes')) { for (const m of t.matchAll(/(--[\w-]+)/g)) pinned.add(m[1]); continue; }
      if (t.startsWith('@function')) continue;
      const o = p.text.indexOf('{'), c = p.text.lastIndexOf('}');
      if (o < 0 || c < 0) continue;
      if (t.startsWith('@')) { scan(p.text.slice(o + 1, c)); continue; }
      const sel = p.text.slice(0, o), body = p.text.slice(o + 1, c);
      const hit = partRe ? new Set([...sel.matchAll(partRe)].map((m) => m[1])) : new Set();
      for (const m of body.matchAll(/(--[\w-]+)/g)) {
        const n = m[1];
        if (!props.has(n)) continue;
        if (!hit.size) pinned.add(n);
        else for (const h of hit) touch(n, h);
      }
    }
  };
  scan(whole);
  const byGroup = new Map();
  for (const [n] of props) {
    if (pinned.has(n)) continue;
    const ts = touches.get(n);
    if (!ts || ts.size !== 1) continue;
    const unit = [...ts][0], g = unitGroup.get(unit);
    if (!byGroup.has(g)) byGroup.set(g, new Map());
    if (!byGroup.get(g).has(unit)) byGroup.get(g).set(unit, []);
    byGroup.get(g).get(unit).push(n);
  }
  const existing = new Set([...whole.matchAll(/--[\w-]+/g)].map((m) => m[0]));
  const rename = new Map(), slots = new Map(), slugMap = new Map();
  const slugOf = (syn, ini) => {
    const key = `${syn}|${ini}`;
    if (slugMap.has(key)) return slugMap.get(key);
    const known = { '<color>|black': 'cb', '<color>|transparent': 'ct', '<number>|0': 'n0', '<number>|1': 'n1', '<number>|-1': 'nm', '<number>|-1e30': 'ne', '<integer>|0': 'i0', '<integer>|-1': 'im', '*|undefined': 'u', '<percentage>|0%': 'p0', '<percentage>|-1%': 'pm', '<angle>|0deg': 'a0' };
    const s = known[key] ?? `s${slugMap.size}`;
    slugMap.set(key, s);
    return s;
  };
  for (const [g, unitMap] of [...byGroup].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
    if (unitMap.size < 2) continue;
    const gPre = g ? `${prefix}${g}-` : prefix;
    for (const [, list] of [...unitMap].sort((a, b) => a[0].localeCompare(b[0]))) {
      const local = new Map();
      for (const n of list) {
        const { syn, ini } = props.get(n), k = `${syn}|${ini}`;
        let idx = local.get(k) ?? 0, slot = `${gPre}${slugOf(syn, ini)}${idx.toString(radix)}`;
        while (existing.has(slot) && !slots.has(slot)) { idx++; slot = `${gPre}${slugOf(syn, ini)}${idx.toString(radix)}`; }
        local.set(k, idx + 1);
        rename.set(n, slot);
        if (!slots.has(slot)) slots.set(slot, syn === '*' ? `@property ${slot} { syntax: '*'; inherits: false; }` : `@property ${slot} { syntax: '${syn}'; inherits: false; initial-value: ${ini}; }`);
      }
    }
  }
  const saved = rename.size - slots.size;
  const apply = (s) => (saved > 0 ? s.replace(/--[\w-]+/g, (m) => rename.get(m) ?? m) : s);
  if (saved <= 0) return { chunks, css: whole, propsCss: '', slots, renamed: 0, saved: 0, apply, report: '0 @property pooled' };
  const stripProps = (src) => pieces(src).map((p) => {
    if (p.kind !== 'rule') return p.text;
    const t = p.text.trimStart();
    if (t.startsWith('@property')) return rename.has(p.text.match(/@property\s+(--[\w-]+)/)?.[1]) ? '' : p.text;
    if (t.startsWith('@') && !t.startsWith('@keyframes') && !t.startsWith('@function')) {
      const o = p.text.indexOf('{'), c = p.text.lastIndexOf('}');
      if (o >= 0 && c > o) return p.text.slice(0, o + 1) + stripProps(p.text.slice(o + 1, c)) + p.text.slice(c);
    }
    return p.text;
  }).join('');
  const outChunks = chunks.map((chunk) => apply(stripProps(chunk)).replace(/\n{3,}/g, '\n\n'));
  const propsCss = [...slots.values()].join('\n');
  return { chunks: outChunks, css: `${propsCss}\n${outChunks.join('\n')}`, propsCss, slots, renamed: rename.size, saved, apply, report: `${rename.size} @property pooled into ${slots.size} slots (-${saved})` };
}
