// Count the arithmetic the parser sees after substituting unregistered
// custom properties. The caller supplies a parsed, compiler-generated rule

const MATH = new Set('calc min max clamp pow sqrt hypot sin cos tan atan2 atan asin acos exp log abs sign round mod rem'.split(' '));
const COLOR = new Set('color oklab oklch lab lch color-mix rgb hsl hwb light-dark'.split(' '));
export function tally(text) {
  const stack = []; let math = 0, color = 0, args = 0, bare = 0, ops = 0;
  const re = /([a-z][a-z0-9-]*)?\(|\)|,|[*/]|\s[+-]\s/g;
  for (let m; (m = re.exec(text));) {
    const top = stack[stack.length - 1];
    if (m[0].endsWith('(')) { const n = m[1]; if (n && MATH.has(n)) { math++; args++; stack.push('m'); } else if (n && COLOR.has(n)) { color++; stack.push('c'); } else if (!n) { bare++; stack.push('p'); } else stack.push('o'); }
    else if (m[0] === ')') stack.pop();
    else if (m[0] === ',') { if (top === 'm') args++; }
    else ops++;
  }
  return { math, color, operands: ops + args + bare, len: text.length };
}
export function expandedCounts(root, cls) {
  const registered = new Set(); const decls = new Map();
  root.walkAtRules('property', (r) => registered.add(r.params.trim()));
  root.walkRules((r) => {
    if (r.parent.type === 'atrule' && r.parent.name !== 'layer') return;
    if (r.selector.split(',').some((s) => [cls, ':root'].includes(s.trim()))) r.walkDecls((d) => decls.set(d.prop, d.value));
  });
  const memo = new Map();
  const expand = (text) => {
    let out = '', i = 0;
    while (i < text.length) {
      const at = text.indexOf('var(', i); if (at < 0) { out += text.slice(i); break; }
      out += text.slice(i, at); let j = at + 4, lv = 1; while (j < text.length && lv) { if (text[j] === '(') lv++; else if (text[j] === ')') lv--; j++; }
      const inner = text.slice(at + 4, j - 1); let comma = -1;
      for (let k = 0, l = 0; k < inner.length; k++) { if (inner[k] === '(') l++; else if (inner[k] === ')') l--; else if (inner[k] === ',' && !l) { comma = k; break; } }
      const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
      if (registered.has(name) && decls.has(name)) out += ' 1 ';
      // An unregistered switch set to initial takes its var() fallback.
      // An empty value is valid and suppresses the fallback.
      else if (decls.has(name) && !/^initial$/i.test(decls.get(name))) {
        if (!memo.has(name)) memo.set(name, expand(decls.get(name)));
        out += memo.get(name);
      }
      else out += comma < 0 ? ' 1 ' : expand(inner.slice(comma + 1));
      i = j;
    }
    return out;
  };
  const rows = [];
  for (const [n, v] of decls) if (registered.has(n) || !n.startsWith('--gamut--')) rows.push({ n, reg: registered.has(n), ...tally(expand(v)) });
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  return { decls, registered, memo, expand, rows, total: { color: sum('color'), math: sum('math'), operands: sum('operands'), len: sum('len') } };
}
