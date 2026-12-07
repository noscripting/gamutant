// Static interval & affine arithmetic auditor for any CSS stylesheet (zero external dependencies).
// Parses every outermost CSS math expression (calc, min, max, clamp, hypot, sqrt, pow, log, exp, trig, mod, rem, round)
// over continuous affine forms (Cousot & Cousot 1977; de Figueiredo & Stolfi 2004) and flags operations no interval
// bound proves safe:
//   div   divisor whose range contains 0 (including mod/rem modulus and negative-integer pow base)
//   sqrt  sqrt() whose argument range drops below 0
//   log   log() whose argument range reaches <= 0
//   pow   pow() with a non-integer exponent whose base range drops below 0
//   lost  subtraction with sqrt() on one side (32-bit float cancellation hazard)
// SPDX-License-Identifier: MIT

const MATH = new Set([
  'calc', 'min', 'max', 'clamp', 'hypot', 'sqrt', 'pow', 'log', 'exp',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'abs', 'sign', 'round', 'mod', 'rem',
]);
const BIG = 1e6;
const UNIT = { deg: 1, rad: 180 / Math.PI, turn: 360, '%': 1, px: 1, s: 1, ms: 0.001 };

let _nextSym = 1;
const freshSym = () => _nextSym++;
const afConst = (c) => ({ c0: c, terms: new Map(), rad: 0 });
const afInterval = (lo, hi) => {
  const c0 = (lo + hi) / 2;
  const half = (hi - lo) / 2;
  const terms = new Map();
  if (half > 0) terms.set(freshSym(), half);
  return { c0, terms, rad: 0 };
};
const afRange = (a) => {
  let r = a.rad;
  for (const v of a.terms.values()) r += Math.abs(v);
  return [a.c0 - r, a.c0 + r];
};
const afLinear = (a, alpha, b, beta, delta = 0) => {
  const c0 = alpha * a.c0 + (b ? beta * b.c0 : 0) + delta;
  const terms = new Map();
  for (const [k, v] of a.terms) {
    const nv = alpha * v;
    if (nv !== 0) terms.set(k, nv);
  }
  if (b) {
    for (const [k, v] of b.terms) {
      const nv = (terms.get(k) ?? 0) + beta * v;
      if (Math.abs(nv) < 1e-18) terms.delete(k);
      else terms.set(k, nv);
    }
  }
  const rad = Math.abs(alpha) * a.rad + (b ? Math.abs(beta) * b.rad : 0);
  return { c0, terms, rad };
};
const afAdd = (a, b) => afLinear(a, 1, b, 1);
const afSub = (a, b) => afLinear(a, 1, b, -1);
const afMul = (a, b) => {
  const c0 = a.c0 * b.c0;
  const terms = new Map();
  const keys = new Set([...a.terms.keys(), ...b.terms.keys()]);
  let ra = a.rad, rb = b.rad;
  for (const v of a.terms.values()) ra += Math.abs(v);
  for (const v of b.terms.values()) rb += Math.abs(v);
  for (const k of keys) {
    const nv = a.c0 * (b.terms.get(k) ?? 0) + b.c0 * (a.terms.get(k) ?? 0);
    if (nv !== 0) terms.set(k, nv);
  }
  return { c0, terms, rad: Math.abs(a.c0) * b.rad + Math.abs(b.c0) * a.rad + ra * rb };
};
const afChebyshev = (a, fn, isConvex = false) => {
  const [lo, hi] = afRange(a);
  if (hi - lo < 1e-15) return afConst(fn(lo));
  const flo = fn(lo), fhi = fn(hi);
  const alpha = (fhi - flo) / (hi - lo);
  let minRes = Infinity, maxRes = -Infinity;
  for (let i = 0; i <= 32; i++) {
    const t = lo + ((hi - lo) * i) / 32;
    const res = fn(t) - alpha * t;
    if (res < minRes) minRes = res;
    if (res > maxRes) maxRes = res;
  }
  const lin = afLinear(a, alpha, null, 0, (minRes + maxRes) / 2);
  lin.rad += ((maxRes - minRes) / 2) * (isConvex ? 1.001 : 1.05) + 1e-12;
  return lin;
};
const afDiv = (a, b) => afMul(a, afChebyshev(b, (t) => 1 / t, true));
const afSqrt = (a) => afChebyshev(a, Math.sqrt, true);
const afLog = (a) => afChebyshev(a, Math.log, true);
const afExp = (a) => afChebyshev(a, Math.exp, true);
const afSin = (a) => afChebyshev(a, Math.sin, false);
const afCos = (a) => afChebyshev(a, Math.cos, false);
const afAbs = (a) => {
  const [lo, hi] = afRange(a);
  if (lo >= 0) return a;
  if (hi <= 0) return afLinear(a, -1, null, 0);
  return afInterval(0, Math.max(-lo, hi));
};
const afMin = (a, b) => {
  const [alo, ahi] = afRange(a), [blo, bhi] = afRange(b);
  if (ahi <= blo) return a;
  if (bhi <= alo) return b;
  return afInterval(Math.min(alo, blo), Math.min(ahi, bhi));
};
const afMax = (a, b) => {
  const [alo, ahi] = afRange(a), [blo, bhi] = afRange(b);
  if (alo >= bhi) return a;
  if (blo >= ahi) return b;
  return afInterval(Math.max(alo, blo), Math.max(ahi, bhi));
};
const afClamp = (lo, x, hi) => afMin(afMax(lo, x), hi);

const ANY = () => afInterval(-BIG, BIG);
const box = (lo, hi) => (lo === hi ? afConst(lo) : afInterval(lo, hi));

function lex(s) {
  const out = [];
  let i = 0;
  const unaryHere = () => !out.length || ['op', '(', ','].includes(out[out.length - 1].t);
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = s.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i)
      ?? ((c === '-' || c === '+') && unaryHere() ? s.slice(i).match(/^[-+](?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i) : null);
    if (num) {
      i += num[0].length;
      const u = s.slice(i).match(/^(?:%|[a-z]+)/i);
      if (u && !/^e[-+]?\d/i.test(u[0])) i += u[0].length;
      out.push({ t: 'num', v: +num[0] * (u ? UNIT[u[0].toLowerCase()] ?? 1 : 1) });
      continue;
    }
    const id = s.slice(i).match(/^-{0,2}[a-zA-Z_][\w-]*/);
    if (id) {
      i += id[0].length;
      if (s[i] === '(' && !MATH.has(id[0])) {
        let d = 1;
        for (i++; d && i < s.length; i++) {
          if (s[i] === '(') d++;
          else if (s[i] === ')') d--;
        }
        out.push({ t: 'any' });
      } else if (s[i] === '(') {
        out.push({ t: 'fn', v: id[0] });
        i++;
      } else {
        out.push({ t: 'id', v: id[0] });
      }
      continue;
    }
    if (c === '(') { out.push({ t: 'fn', v: '' }); i++; continue; }
    if (c === ')') { out.push({ t: ')' }); i++; continue; }
    if (c === ',') { out.push({ t: ',' }); i++; continue; }
    if ('+-*/'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    throw new Error(`token ${JSON.stringify(s.slice(i, i + 12))}`);
  }
  return out;
}

function parse(s) {
  const toks = lex(s);
  let k = 0;
  const sum = () => {
    let a = prod();
    while (toks[k]?.t === 'op' && '+-'.includes(toks[k].v)) {
      const op = toks[k++].v;
      a = { op, args: [a, prod()] };
    }
    return a;
  };
  const prod = () => {
    let a = unary();
    while (toks[k]?.t === 'op' && '*/'.includes(toks[k].v)) {
      const op = toks[k++].v;
      a = { op, args: [a, unary()] };
    }
    return a;
  };
  const unary = () => {
    const t = toks[k++];
    if (!t) throw new Error('end');
    if (t.t === 'num') return { op: 'num', v: t.v };
    if (t.t === 'id') return { op: 'id', v: t.v };
    if (t.t === 'any') return { op: 'any' };
    if (t.t === 'op' && t.v === '-') return { op: '*', args: [{ op: 'num', v: -1 }, unary()] };
    if (t.t === 'op' && t.v === '+') return unary();
    if (t.t === 'fn') {
      const list = [];
      if (toks[k]?.t !== ')') {
        for (;;) {
          list.push(sum());
          if (toks[k]?.t === ',') { k++; continue; }
          break;
        }
      }
      if (toks[k++]?.t !== ')') throw new Error(`unclosed ${t.v}(`);
      return t.v === '' || t.v === 'calc' ? list[0] : { op: 'fn', v: t.v, args: list };
    }
    throw new Error(`unexpected ${t.t} ${t.v ?? ''}`);
  };
  const tree = sum();
  if (k < toks.length) throw new Error(`left over at token ${k}`);
  return tree;
}

const show = (n) => (
  n.op === 'num' ? String(n.v)
    : n.op === 'id' ? n.v
      : n.op === 'any' ? '…'
        : n.op === 'fn' ? `${n.v}(${n.args.map(show).join(', ')})`
          : `(${show(n.args[0])} ${n.op} ${show(n.args[1])})`
);
const hasSqrt = (n) => n.op === 'fn' && n.v === 'sqrt';

function evalRange(n, found) {
  const R = (x) => evalRange(x, found);
  const span = (f) => afRange(f);
  const flag = (kind, node) => found.push(`${kind}\t${show(node)}`);
  if (n.op === 'num') return afConst(n.v);
  if (n.op === 'any') return ANY();
  if (n.op === 'id') {
    if (n.v === 'alpha') return box(0, 1);
    if (n.v === 'pi') return afConst(Math.PI);
    if (n.v === 'e') return afConst(Math.E);
    if (n.v === 'infinity') return afConst(BIG);
    return ANY();
  }
  if (n.op === '+') return afAdd(R(n.args[0]), R(n.args[1]));
  if (n.op === '-') {
    if (hasSqrt(n.args[0]) !== hasSqrt(n.args[1])) flag('lost', n);
    return afSub(R(n.args[0]), R(n.args[1]));
  }
  if (n.op === '*') return afMul(R(n.args[0]), R(n.args[1]));
  if (n.op === '/') {
    const d = R(n.args[1]);
    const [lo, hi] = span(d);
    if (lo <= 0 && hi >= 0) {
      flag('div', n.args[1]);
      return afMul(R(n.args[0]), ANY());
    }
    return afDiv(R(n.args[0]), d);
  }
  const a = n.args.map(R);
  const sp = a.map(span);
  const f = n.v;
  if (f === 'min') return a.reduce((x, y) => afMin(x, y));
  if (f === 'max') return a.reduce((x, y) => afMax(x, y));
  if (f === 'clamp') return afClamp(a[0], a[1], a[2]);
  if (f === 'abs') return afAbs(a[0]);
  if (f === 'sign') return box(sp[0][0] > 0 ? 1 : -1, sp[0][1] < 0 ? -1 : 1);
  if (f === 'sqrt') {
    if (sp[0][0] < 0) {
      flag('sqrt', n.args[0]);
      return box(0, Math.sqrt(Math.max(0, sp[0][1])));
    }
    return afSqrt(a[0]);
  }
  if (f === 'log') {
    if (sp[0][0] <= 0) {
      flag('log', n.args[0]);
      return ANY();
    }
    return a.length > 1 ? ANY() : afLog(a[0]);
  }
  if (f === 'exp') return sp[0][1] > 700 ? box(0, BIG) : afExp(a[0]);
  if (f === 'sin') return afSin(a[0]);
  if (f === 'cos') return afCos(a[0]);
  if (f === 'hypot') return box(0, Math.min(BIG, Math.hypot(...sp.map(([lo, hi]) => Math.max(Math.abs(lo), Math.abs(hi))))));
  if (f === 'pow') {
    const [plo, phi] = sp[1];
    const whole = plo === phi && Number.isInteger(plo);
    const [lo, hi] = sp[0];
    if (!whole && lo < 0) flag('pow', n.args[0]);
    if (whole && plo < 0 && lo <= 0 && hi >= 0) flag('div', n.args[0]);
    if (plo === phi && lo >= 0 && plo > 0) return box(lo ** plo, Math.min(BIG, hi ** plo));
    return whole && plo % 2 === 0 && plo > 0
      ? box(0, Math.min(BIG, Math.max(Math.abs(lo), Math.abs(hi)) ** plo))
      : ANY();
  }
  if (f === 'mod' || f === 'rem') {
    const [lo, hi] = sp[sp.length - 1];
    if (lo <= 0 && hi >= 0) flag('div', n.args[n.args.length - 1]);
    return lo > 0 ? box(f === 'mod' ? 0 : -hi, hi) : ANY();
  }
  if (f === 'round') {
    const v = sp[sp.length - 2] ?? sp[0];
    const step = sp.length > 1 ? Math.max(Math.abs(sp[sp.length - 1][0]), Math.abs(sp[sp.length - 1][1])) : 1;
    return box(Math.max(-BIG, v[0] - step), Math.min(BIG, v[1] + step));
  }
  if (f === 'atan2' || f === 'atan' || f === 'asin' || f === 'acos') return box(-180, 180);
  return ANY();
}

export function auditArithmetic(css, { blankPattern = null, allowlist = null } = {}) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = [];
  const unread = [];
  let expressions = 0;
  const re = /(?<![\w-])([a-z][a-z0-9]*)\(/g;
  for (let m; (m = re.exec(clean));) {
    if (!MATH.has(m[1])) continue;
    let d = 1;
    let j = re.lastIndex;
    for (; d && j < clean.length; j++) {
      if (clean[j] === '(') d++;
      else if (clean[j] === ')') d--;
    }
    const text = clean.slice(m.index, j);
    re.lastIndex = j;
    expressions++;
    try {
      evalRange(parse(text.replace(/round\((nearest|up|down|to-zero),/g, 'round(')), found);
    } catch (e) {
      unread.push(`${e.message}: ${text.slice(0, 80)}`);
    }
  }
  const blank = blankPattern
    ? (s) => s.replace(blankPattern, '--·')
    : (s) => s;
  const distinct = [...new Set(found.map(blank))].sort();
  const counts = Object.fromEntries(
    ['div', 'sqrt', 'log', 'pow', 'lost'].map((k) => [k, distinct.filter((x) => x.startsWith(`${k}\t`)).length]),
  );
  const allow = allowlist ? new Set(allowlist) : null;
  const fresh = allow ? distinct.filter((x) => !allow.has(x)) : distinct;
  const gone = allow ? [...allow].filter((x) => !distinct.includes(x)) : [];
  return {
    ok: unread.length === 0 && (allow ? fresh.length === 0 : distinct.length === 0),
    expressions,
    totalFindings: found.length,
    distinct,
    counts,
    fresh,
    gone,
    unread,
  };
}
