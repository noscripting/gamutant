
const STANDALONE_MATH = new Set([
  'min', 'max', 'clamp', 'abs', 'sign', 'round', 'mod', 'rem',
  'sqrt', 'hypot', 'pow', 'log', 'exp', 'sin', 'cos', 'tan',
  'asin', 'acos', 'atan', 'atan2', 'progress',
]);
const ALL_MATH = new Set(['calc', ...STANDALONE_MATH]);
const ROUND_KW = new Set(['nearest', 'up', 'down', 'to-zero']);
const CHAN_KW = new Set(['r', 'g', 'b', 'l', 'a', 'c', 'h', 'x', 'y', 'z', 's', 'w', 'alpha']);
const NUM_TOK_RE = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i;
const UNIT_RE = /^(?:%|[a-z]+)/i;

function findClose(s, openIdx) {
  let d = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')') { d--; if (d === 0) return i; }
  }
  return -1;
}

export function fmtNum(n) {
  if (Object.is(n, -0) || n === 0) return '0';
  let s = String(n);
  if (s.startsWith('0.')) s = s.slice(1);
  else if (s.startsWith('-0.')) s = '-' + s.slice(2);
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const mDec = /^\.(0+)([1-9]\d*)$/.exec(body);
  if (mDec && mDec[1].length >= 3) {
    const exp = -(mDec[1].length + mDec[2].length);
    const sci = `${neg ? '-' : ''}${mDec[2]}e${exp}`;
    if (sci.length < s.length && Number(sci) === n) return sci;
  }
  const mInt = /^([1-9]\d*?)(0{4,})$/.exec(body);
  if (mInt) {
    const sci = `${neg ? '-' : ''}${mInt[1]}e${mInt[2].length}`;
    if (sci.length < s.length && Number(sci) === n) return sci;
  }
  return s;
}

function lexMath(src) {
  const toks = [];
  let i = 0;
  const len = src.length;
  const canUnary = () => toks.length === 0 || toks[toks.length - 1].t === '(' || toks[toks.length - 1].t === ',' || toks[toks.length - 1].t === 'op';
  while (i < len) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if ((ch >= '0' && ch <= '9') || ch === '.' || ((ch === '-' || ch === '+') && canUnary() && i + 1 < len && ((src[i + 1] >= '0' && src[i + 1] <= '9') || src[i + 1] === '.'))) {
      const sign = (ch === '-' || ch === '+') ? ch : '';
      const start = i + (sign ? 1 : 0);
      const nm = NUM_TOK_RE.exec(src.slice(start));
      if (!nm) return null;
      const rawNum = sign + nm[0];
      let end = start + nm[0].length;
      const um = UNIT_RE.exec(src.slice(end));
      if (um && !/^e[+-]?\d/i.test(um[0])) {
        const raw = rawNum + um[0];
        toks.push({ t: 'unit', raw, unit: um[0].toLowerCase(), val: Number(rawNum) });
        i = end + um[0].length;
      } else {
        toks.push({ t: 'num', val: Number(rawNum), raw: rawNum });
        i = end;
      }
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || (ch === '-' && src[i + 1] === '-')) {
      const idm = /^-{0,2}[a-zA-Z_][\w-]*/.exec(src.slice(i));
      if (!idm) return null;
      const name = idm[0], low = name.toLowerCase();
      const after = i + name.length;
      if (src[after] === '(') {
        if (ALL_MATH.has(low)) {
          toks.push({ t: 'fn', name: low });
          i = after + 1;
        } else {
          const close = findClose(src, after);
          if (close < 0) return null;
          toks.push({ t: 'opaque', raw: src.slice(i, close + 1) });
          i = close + 1;
        }
      } else {
        toks.push({ t: 'id', name });
        i = after;
      }
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',') { toks.push({ t: ch }); i++; continue; }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      toks.push({ t: 'op', op: ch });
      i++;
      continue;
    }
    return null;
  }
  return toks;
}

function parseMath(src) {
  const toks = lexMath(src);
  if (!toks || !toks.length) return null;
  let k = 0;
  const peek = () => toks[k];
  const parseAdd = () => {
    let left = parseMul();
    if (!left) return null;
    while (peek()?.t === 'op' && (peek().op === '+' || peek().op === '-')) {
      const op = toks[k++].op === '+' ? 'add' : 'sub';
      const right = parseMul();
      if (!right) return null;
      left = { op, args: [left, right] };
    }
    return left;
  };
  const parseMul = () => {
    let left = parseUnary();
    if (!left) return null;
    while (peek()?.t === 'op' && (peek().op === '*' || peek().op === '/')) {
      const op = toks[k++].op === '*' ? 'mul' : 'div';
      const right = parseUnary();
      if (!right) return null;
      left = { op, args: [left, right] };
    }
    return left;
  };
  const parseUnary = () => {
    const tk = peek();
    if (!tk) return null;
    if (tk.t === 'op' && tk.op === '-') {
      k++;
      const sub = parseUnary();
      if (!sub) return null;
      if (sub.op === 'num') return { op: 'num', val: -sub.val, raw: fmtNum(-sub.val) };
      return { op: 'mul', args: [{ op: 'num', val: -1, raw: '-1' }, sub] };
    }
    if (tk.t === 'op' && tk.op === '+') { k++; return parseUnary(); }
    if (tk.t === 'num') { k++; return { op: 'num', val: tk.val, raw: tk.raw }; }
    if (tk.t === 'unit') { k++; return { op: 'unit', raw: tk.raw, unit: tk.unit, val: tk.val }; }
    if (tk.t === 'opaque') { k++; return { op: 'opaque', raw: tk.raw }; }
    if (tk.t === 'id') { k++; return { op: 'id', name: tk.name }; }
    if (tk.t === '(') {
      k++;
      const inner = parseAdd();
      if (!inner || peek()?.t !== ')') return null;
      k++;
      return inner;
    }
    if (tk.t === 'fn') {
      const name = tk.name;
      k++;
      let strategy = null;
      if (name === 'round' && peek()?.t === 'id' && ROUND_KW.has(peek().name.toLowerCase()) && toks[k + 1]?.t === ',') {
        strategy = toks[k].name.toLowerCase();
        k += 2;
      }
      const args = [];
      if (peek()?.t !== ')') {
        for (;;) {
          const a = parseAdd();
          if (!a) return null;
          args.push(a);
          if (peek()?.t === ',') { k++; continue; }
          break;
        }
      }
      if (peek()?.t !== ')') return null;
      k++;
      if (name === 'calc') return args.length === 1 ? args[0] : null;
      return strategy ? { op: 'fn', name, strategy, args } : { op: 'fn', name, args };
    }
    return null;
  };
  const ast = parseAdd();
  if (!ast || k !== toks.length) return null;
  return ast;
}

function astEq(a, b) {
  if (a === b) return true;
  if (!a || !b || a.op !== b.op) return false;
  if (a.op === 'num') return a.val === b.val;
  if (a.op === 'id') return a.name === b.name;
  if (a.op === 'unit' || a.op === 'opaque') return a.raw === b.raw;
  if (a.op === 'fn' && (a.name !== b.name || a.strategy !== b.strategy)) return false;
  if (a.args.length !== b.args.length) return false;
  for (let i = 0; i < a.args.length; i++) if (!astEq(a.args[i], b.args[i])) return false;
  return true;
}

function hasUnit(n) {
  if (n.op === 'unit') return true;
  if (n.op === 'opaque') return /%|px|deg|rad|turn|grad|em|rem|cq|vw|vh|s\b|ms\b/i.test(n.raw);
  if (n.op === 'id') return false;
  if (n.op === 'num') return false;
  if (n.op === 'fn' && (n.name === 'atan' || n.name === 'atan2' || n.name === 'asin' || n.name === 'acos')) return true;
  return n.args ? n.args.some(hasUnit) : false;
}

function isBareChannelOrVar(n) {
  if (n.op === 'id') return CHAN_KW.has(n.name.toLowerCase());
  if (n.op === 'opaque') return true;
  return false;
}

function isSimpleLeaf(n) {
  if (n.op === 'num' || n.op === 'id') return true;
  if (n.op === 'opaque') return n.raw.length <= 18 && /^var\(--[\w-]+\)$/.test(n.raw);
  return false;
}

const EXPENSIVE_POW_CHILD = new Set([
  'pow', 'sqrt', 'log', 'exp', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'hypot',
]);

function isPureCompactPowExpr(n, maxLen = 16) {
  if (isSimpleLeaf(n)) return true;
  if (containsNoneFallback(n)) return false;
  let vars = 0;
  const ok = (nd) => {
    if (nd.op === 'num' || nd.op === 'id') return true;
    if (nd.op === 'unit') return false;
    if (nd.op === 'opaque') {
      if (!/^var\(--[\w-]+\)$/.test(nd.raw)) return false;
      vars++;
      return vars <= 1;
    }
    if (nd.op === 'fn') {
      if (EXPENSIVE_POW_CHILD.has(nd.name)) return false;
      return nd.args.every(ok);
    }
    return nd.args ? nd.args.every(ok) : false;
  };
  if (!ok(n)) return false;
  return printNode(n, 0, false).length <= maxLen;
}

function containsNoneFallback(n) {
  if (n.op === 'opaque') return /,\s*none\s*\)/i.test(n.raw) || /\bnone\b/i.test(n.raw);
  if (n.op === 'id') return n.name.toLowerCase() === 'none';
  return n.args ? n.args.some(containsNoneFallback) : false;
}

const ANY_IV = { lo: -Infinity, hi: Infinity, finite: false };
function ivConst(v) { return { lo: v, hi: v, finite: Number.isFinite(v) }; }

function intervalOf(n, env = null) {
  if (n.op === 'num') return ivConst(n.val);
  if (n.op === 'unit') return ANY_IV;
  if (n.op === 'opaque') {
    if (env) {
      const m = /^var\(\s*(--[\w-]+)\s*\)$/.exec(n.raw);
      if (m && env.has(m[1])) return env.get(m[1]);
    }
    return ANY_IV;
  }
  if (n.op === 'id') {
    const low = n.name.toLowerCase();
    if (low === 'alpha') return { lo: 0, hi: 1, finite: true };
    if (low === 'pi') return ivConst(Math.PI);
    if (low === 'e') return ivConst(Math.E);
    return ANY_IV;
  }
  if (n.op === 'add') {
    const a = intervalOf(n.args[0], env), b = intervalOf(n.args[1], env);
    return { lo: a.lo + b.lo, hi: a.hi + b.hi, finite: a.finite && b.finite };
  }
  if (n.op === 'sub') {
    const a = intervalOf(n.args[0], env), b = intervalOf(n.args[1], env);
    return { lo: a.lo - b.hi, hi: a.hi - b.lo, finite: a.finite && b.finite };
  }
  if (n.op === 'mul') {
    if (astEq(n.args[0], n.args[1])) {
      const a = intervalOf(n.args[0], env);
      const m1 = a.lo * a.lo, m2 = a.hi * a.hi;
      const lo = (a.lo <= 0 && a.hi >= 0) ? 0 : Math.min(m1, m2);
      const hi = Math.max(m1, m2);
      return { lo, hi, finite: a.finite };
    }
    const a = intervalOf(n.args[0], env), b = intervalOf(n.args[1], env);
    if (!Number.isFinite(a.lo) || !Number.isFinite(a.hi) || !Number.isFinite(b.lo) || !Number.isFinite(b.hi)) {
      if (a.lo >= 0 && b.lo >= 0) return { lo: 0, hi: Infinity, finite: false };
      if (a.hi <= 0 && b.hi <= 0) return { lo: 0, hi: Infinity, finite: false };
      if ((a.lo >= 0 && b.hi <= 0) || (a.hi <= 0 && b.lo >= 0)) return { lo: -Infinity, hi: 0, finite: false };
      return ANY_IV;
    }
    const ps = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
    return { lo: Math.min(...ps), hi: Math.max(...ps), finite: a.finite && b.finite };
  }
  if (n.op === 'div') {
    const a = intervalOf(n.args[0], env), b = intervalOf(n.args[1], env);
    if (b.lo > 0 || b.hi < 0) {
      if (Number.isFinite(a.lo) && Number.isFinite(a.hi) && Number.isFinite(b.lo) && Number.isFinite(b.hi)) {
        const qs = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];
        return { lo: Math.min(...qs), hi: Math.max(...qs), finite: a.finite && b.finite };
      }
      if (a.lo >= 0 && b.lo > 0) return { lo: 0, hi: Infinity, finite: false };
      if (a.hi <= 0 && b.lo > 0) return { lo: -Infinity, hi: 0, finite: false };
    }
    return ANY_IV;
  }
  if (n.op === 'fn') {
    const f = n.name, ivs = n.args.map((a) => intervalOf(a, env));
    if (f === 'progress') return { lo: 0, hi: 1, finite: true };
    if (f === 'abs') {
      const a = ivs[0];
      if (a.lo >= 0) return a;
      if (a.hi <= 0) return { lo: -a.hi, hi: -a.lo, finite: a.finite };
      return { lo: 0, hi: Math.max(-a.lo, a.hi), finite: a.finite };
    }
    if (f === 'hypot') {
      const finite = ivs.every((x) => x.finite);
      const hi = finite ? Math.hypot(...ivs.map((x) => Math.max(Math.abs(x.lo), Math.abs(x.hi)))) : Infinity;
      return { lo: 0, hi, finite };
    }
    if (f === 'sqrt') {
      const a = ivs[0];
      if (a.lo < 0) return { lo: 0, hi: a.hi >= 0 ? Math.sqrt(a.hi) : Infinity, finite: false };
      return { lo: Math.sqrt(a.lo), hi: Math.sqrt(a.hi), finite: a.finite };
    }
    if (f === 'exp') {
      const a = ivs[0];
      return { lo: Number.isFinite(a.lo) ? Math.exp(a.lo) : 0, hi: a.hi < 700 ? Math.exp(a.hi) : Infinity, finite: a.finite && a.hi < 700 };
    }
    if (f === 'sign') {
      const a = ivs[0];
      if (a.lo > 0) return { lo: 1, hi: 1, finite: true };
      if (a.hi < 0) return { lo: -1, hi: -1, finite: true };
      if (a.lo >= 0) return { lo: 0, hi: 1, finite: true };
      if (a.hi <= 0) return { lo: -1, hi: 0, finite: true };
      return { lo: -1, hi: 1, finite: true };
    }
    if (f === 'sin' || f === 'cos') return { lo: -1, hi: 1, finite: true };
    if (f === 'min') {
      return {
        lo: Math.min(...ivs.map((x) => x.lo)),
        hi: Math.min(...ivs.map((x) => x.hi)),
        finite: ivs.every((x) => x.finite),
      };
    }
    if (f === 'max') {
      return {
        lo: Math.max(...ivs.map((x) => x.lo)),
        hi: Math.max(...ivs.map((x) => x.hi)),
        finite: ivs.every((x) => x.finite),
      };
    }
    if (f === 'clamp' && ivs.length === 3) {
      const [loIv, xIv, hiIv] = ivs;
      const lo = Math.max(loIv.lo, Math.min(xIv.lo, hiIv.hi));
      const hi = Math.max(loIv.hi, Math.min(xIv.hi, hiIv.hi));
      return { lo: Math.min(lo, hi), hi: Math.max(lo, hi), finite: loIv.finite && hiIv.finite };
    }
    if (f === 'pow' && ivs.length === 2) {
      const [b, e] = ivs;
      const exactE = e.lo === e.hi && Number.isFinite(e.lo);
      if (exactE && e.lo > 0 && b.lo >= 0) {
        return { lo: b.lo ** e.lo, hi: Number.isFinite(b.hi) ? b.hi ** e.lo : Infinity, finite: b.finite };
      }
      if (exactE && Number.isInteger(e.lo) && e.lo > 0 && e.lo % 2 === 0) {
        return { lo: 0, hi: Number.isFinite(b.lo) && Number.isFinite(b.hi) ? Math.max(Math.abs(b.lo), Math.abs(b.hi)) ** e.lo : Infinity, finite: b.finite };
      }
    }
    if (f === 'round' && ivs.length >= 1) {
      const v = ivs[0];
      const step = ivs.length === 2 && ivs[1].lo === ivs[1].hi && ivs[1].lo > 0 ? ivs[1].lo : 1;
      if (Number.isFinite(v.lo) && Number.isFinite(v.hi)) {
        return { lo: Math.floor(v.lo / step) * step, hi: Math.ceil(v.hi / step) * step, finite: v.finite };
      }
    }
  }
  return ANY_IV;
}

export function intervalOfChannel(expr) {
  const s = expr.trim();
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) return ivConst(Number(s));
  const ast = parseMath(s);
  return ast ? intervalOf(ast) : ANY_IV;
}

function canExactFold(a, b, res, op) {
  if (!Number.isFinite(res)) return false;
  if (op === '/') {
    if (res * b.val !== a.val) return false;
    const f = fmtNum(res);
    return f.length <= a.raw.length + b.raw.length + 1 && f.length <= 6;
  }
  const f = fmtNum(res);
  if (f.length > Math.max(a.raw.length, b.raw.length) + 4) return false;
  return f.length <= a.raw.length + b.raw.length + 1;
}

function makeNum(v) { return { op: 'num', val: v, raw: fmtNum(v) }; }

const ABS_LENGTH_UNITS = new Set(['px', 'cm', 'mm', 'q', 'in', 'pc', 'pt']);
const FONT_REL_UNITS = new Set(['em', 'ex', 'cap', 'ch', 'ic', 'lh']);
const NON_CANON_LENGTH_UNITS = new Set([
  'em', 'rem', 'ex', 'rex', 'cap', 'rcap', 'ch', 'rch', 'ic', 'ric', 'lh', 'rlh',
  'vw', 'vh', 'vi', 'vb', 'vmin', 'vmax',
  'svw', 'svh', 'svi', 'svb', 'svmin', 'svmax',
  'lvw', 'lvh', 'lvi', 'lvb', 'lvmin', 'lvmax',
  'dvw', 'dvh', 'dvi', 'dvb', 'dvmin', 'dvmax',
  'cqw', 'cqh', 'cqi', 'cqb', 'cqmin', 'cqmax',
]);
const ANGLE_UNITS = new Set(['deg', 'rad', 'grad', 'turn']);
const TIME_UNITS = new Set(['s', 'ms']);

function unitDimension(u) {
  if (!u) return null;
  if (ABS_LENGTH_UNITS.has(u) || NON_CANON_LENGTH_UNITS.has(u)) return 'length';
  if (ANGLE_UNITS.has(u)) return 'angle';
  if (TIME_UNITS.has(u)) return 'time';
  return null;
}

function isCanonicalUnit(u) {
  return ABS_LENGTH_UNITS.has(u) || ANGLE_UNITS.has(u) || TIME_UNITS.has(u);
}

function isNonCanonicalUnit(u) {
  return u === '%' || NON_CANON_LENGTH_UNITS.has(u);
}

function makeUnit(v, unit) {
  return { op: 'unit', val: v, unit, raw: `${fmtNum(v)}${unit}` };
}

function isTypedDiv(n) {
  return Boolean(n && n.op === 'div' && hasUnit(n.args[1]));
}

function containsTypedDiv(n) {
  if (!n) return false;
  if (isTypedDiv(n)) return true;
  if (n.op === 'add' || n.op === 'sub' || n.op === 'mul' || n.op === 'div') {
    return n.args.some(containsTypedDiv);
  }
  return false;
}

function hasNonCanonicalUnit(n) {
  if (!n) return false;
  if (n.op === 'unit') return isNonCanonicalUnit(n.unit);
  if (n.op === 'opaque') return /%|(?:\d|\.)(?:em|rem|cqw|cqh|cqi|cqb|cqmin|cqmax|vw|vh|vi|vb|vmin|vmax|ch|ex|lh)\b/i.test(n.raw);
  return n.args ? n.args.some(hasNonCanonicalUnit) : false;
}

function hasFontRelativeUnit(n) {
  if (!n) return false;
  if (n.op === 'unit') return FONT_REL_UNITS.has(n.unit);
  if (n.op === 'opaque') return /(?:\d|\.)(?:em|ex|cap|ch|ic|lh)\b/i.test(n.raw);
  return n.args ? n.args.some(hasFontRelativeUnit) : false;
}

function isSafeTypedProgressTarget(n, dim) {
  if (!n || hasPercent(n) || hasFontRelativeUnit(n)) return false;
  if (n.op === 'unit') return unitDimension(n.unit) === dim;
  if (n.op === 'opaque') {
    return /^(?:var|anchor(?:-size)?)\(/i.test(n.raw);
  }
  if (n.op === 'add' || n.op === 'sub') {
    return isSafeTypedProgressTarget(n.args[0], dim) && isSafeTypedProgressTarget(n.args[1], dim);
  }
  if (n.op === 'mul') {
    return (n.args[0].op === 'num' && isSafeTypedProgressTarget(n.args[1], dim))
      || (n.args[1].op === 'num' && isSafeTypedProgressTarget(n.args[0], dim));
  }
  if (n.op === 'div') {
    return isSafeTypedProgressTarget(n.args[0], dim) && n.args[1].op === 'num';
  }
  if (n.op === 'fn') {
    if (n.name === 'atan' || n.name === 'atan2' || n.name === 'asin' || n.name === 'acos') return dim === 'angle';
    if (n.name === 'min' || n.name === 'max' || n.name === 'clamp' || n.name === 'abs') {
      return n.args.every((a) => isSafeTypedProgressTarget(a, dim));
    }
  }
  return false;
}

function flattenAddSub(node, sign = 1, out = []) {
  if (node.op === 'add') {
    flattenAddSub(node.args[0], sign, out);
    flattenAddSub(node.args[1], sign, out);
  } else if (node.op === 'sub') {
    flattenAddSub(node.args[0], sign, out);
    flattenAddSub(node.args[1], -sign, out);
  } else if (node.op === 'num' && node.val < 0) {
    out.push({ sign: -sign, node: makeNum(-node.val) });
  } else if (node.op === 'unit' && node.val < 0) {
    out.push({ sign: -sign, node: makeUnit(-node.val, node.unit) });
  } else {
    out.push({ sign, node });
  }
  return out;
}

function simplifyAddSubChain(node, st, keepExact) {
  if (keepExact) return node;
  const terms = flattenAddSub(node);
  if (terms.length < 2) return node;
  let hasTd = false;
  let sawTd = false;
  let needTdReorder = false;
  let numCount = 0;
  const unitCounts = new Map();
  for (const t of terms) {
    const isNum = t.node.op === 'num';
    const isUnit = t.node.op === 'unit';
    const isTd = !isNum && !isUnit && containsTypedDiv(t.node);
    if (isTd) { hasTd = true; sawTd = true; }
    if (isNum) {
      numCount++;
      if (sawTd) needTdReorder = true;
    } else if (isUnit) {
      unitCounts.set(t.node.unit, (unitCounts.get(t.node.unit) ?? 0) + 1);
      if (sawTd) needTdReorder = true;
    }
  }
  const canFoldNums = numCount >= 2;
  let canFoldUnits = false;
  for (const c of unitCounts.values()) { if (c >= 2) { canFoldUnits = true; break; } }
  if (!canFoldNums && !canFoldUnits && !needTdReorder) return node;

  const numTerms = [];
  const unitGroups = new Map();
  const otherTerms = [];
  for (const t of terms) {
    if (t.node.op === 'num') numTerms.push(t);
    else if (t.node.op === 'unit') {
      if (!unitGroups.has(t.node.unit)) unitGroups.set(t.node.unit, []);
      unitGroups.get(t.node.unit).push(t);
    } else {
      otherTerms.push(t);
    }
  }

  let foldedCount = 0;
  const foldedNumTerms = [];
  if (numTerms.length) {
    const acc = [];
    for (const t of numTerms) {
      const sv = t.sign * t.node.val;
      if (acc.length > 0) {
        const prev = acc[acc.length - 1];
        const sum = prev.sv + sv;
        if (canExactFold(makeNum(Math.abs(prev.sv)), makeNum(Math.abs(t.node.val)), sum, sv >= 0 ? '+' : '-')) {
          prev.sv = sum;
          foldedCount++;
          continue;
        }
      }
      acc.push({ sv });
    }
    for (const item of acc) {
      if (item.sv === 0) continue;
      foldedNumTerms.push({ sign: item.sv < 0 ? -1 : 1, node: makeNum(Math.abs(item.sv)) });
    }
  }

  const foldedUnitTerms = [];
  for (const [unit, list] of unitGroups) {
    const acc = [];
    for (const t of list) {
      const sv = t.sign * t.node.val;
      if (acc.length > 0) {
        const prev = acc[acc.length - 1];
        const sum = prev.sv + sv;
        if (canExactFold(makeNum(Math.abs(prev.sv)), makeNum(Math.abs(t.node.val)), sum, sv >= 0 ? '+' : '-')) {
          prev.sv = sum;
          foldedCount++;
          continue;
        }
      }
      acc.push({ sv });
    }
    for (const item of acc) {
      if (item.sv === 0) continue;
      foldedUnitTerms.push({ sign: item.sv < 0 ? -1 : 1, node: makeUnit(Math.abs(item.sv), unit) });
    }
  }

  const constTerms = [...foldedNumTerms, ...foldedUnitTerms];
  if (constTerms.length === 0 && otherTerms.length === 1 && numTerms.length > 0 && isBareChannelOrVar(otherTerms[0].node)) {
    constTerms.push({ sign: 1, node: makeNum(0) });
  }
  if (constTerms.length === 0 && otherTerms.length === 0) {
    const fallback = unitGroups.size > 0 ? makeUnit(0, unitGroups.keys().next().value) : makeNum(0);
    st.constFold += foldedCount;
    return fallback;
  }

  let ordered;
  if (hasTd) {
    ordered = [...constTerms, ...otherTerms];
  } else {
    const startedWithConst = terms[0].node.op === 'num' || terms[0].node.op === 'unit';
    const firstOtherNeg = otherTerms.length > 0 && otherTerms[0].sign === -1 && constTerms.some((c) => c.sign === 1);
    ordered = (startedWithConst || firstOtherNeg) ? [...constTerms, ...otherTerms] : [...otherTerms, ...constTerms];
  }

  let accNode;
  const t0 = ordered[0];
  if (t0.sign === 1) {
    accNode = t0.node;
  } else if (t0.node.op === 'num') {
    accNode = makeNum(-t0.node.val);
  } else if (t0.node.op === 'unit') {
    accNode = makeUnit(-t0.node.val, t0.node.unit);
  } else {
    accNode = { op: 'mul', args: [makeNum(-1), t0.node] };
  }
  for (let i = 1; i < ordered.length; i++) {
    const ti = ordered[i];
    accNode = { op: ti.sign === 1 ? 'add' : 'sub', args: [accNode, ti.node] };
  }

  if (astEq(accNode, node)) return node;
  if (foldedCount > 0) st.constFold += foldedCount;
  if (needTdReorder) st.typedDivFix = (st.typedDivFix ?? 0) + 1;
  return accNode;
}

function exactVal(n) {
  if (n.op === 'num') return n.val;
  if (n.op === 'div' && n.args[0].op === 'num' && n.args[1].op === 'num' && n.args[1].val !== 0) {
    return n.args[0].val / n.args[1].val;
  }
  return null;
}

function hasPercent(n) {
  if (n.op === 'unit') return n.unit === '%';
  if (n.op === 'opaque') return n.raw.includes('%');
  return n.args ? n.args.some(hasPercent) : false;
}

function isExactRecip(k) {
  if (!Number.isFinite(k) || k === 0) return false;
  const inv = 1 / k;
  return Number.isFinite(inv) && fmtNum(inv).length <= 6 && Math.abs(inv * k - 1) <= 1e-12;
}

function simplifyOnce(node, st, { keepExact = false, env = null, allowProgress = true } = {}) {
  if (!node.args) return node;
  const childAllowProg = allowProgress && !hasPercent(node);
  let args = node.args.map((a) => simplifyOnce(a, st, { keepExact, env, allowProgress: childAllowProg }));
  let n = node.strategy ? { op: node.op, name: node.name, strategy: node.strategy, args }
    : node.name ? { op: node.op, name: node.name, args }
    : { op: node.op, args };

  if (n.op === 'add') {
    const [a, b] = n.args;
    if (!keepExact && a.op === 'num' && b.op === 'num') {
      const res = a.val + b.val;
      if (canExactFold(a, b, res, '+')) { st.constFold++; return makeNum(res); }
    }
    if (b.op === 'num' && b.val === 0 && !isBareChannelOrVar(a)) { st.identityFold++; return a; }
    if (a.op === 'num' && a.val === 0 && !isBareChannelOrVar(b)) { st.identityFold++; return b; }
    if (b.op === 'num' && b.val < 0) { st.signFold++; return { op: 'sub', args: [a, makeNum(-b.val)] }; }
    if (b.op === 'mul' && b.args[0].op === 'num' && b.args[0].val < 0) {
      st.signFold++;
      const posB = b.args[0].val === -1 ? b.args[1] : { op: 'mul', args: [makeNum(-b.args[0].val), b.args[1]] };
      return { op: 'sub', args: [a, posB] };
    }
    if (b.op === 'mul' && b.args[1].op === 'num' && b.args[1].val < 0) {
      st.signFold++;
      const posB = b.args[1].val === -1 ? b.args[0] : { op: 'mul', args: [b.args[0], makeNum(-b.args[1].val)] };
      return { op: 'sub', args: [a, posB] };
    }
    return simplifyAddSubChain(n, st, keepExact);
  }

  if (n.op === 'sub') {
    const [a, b] = n.args;
    if (!keepExact && a.op === 'num' && b.op === 'num') {
      const res = a.val - b.val;
      if (canExactFold(a, b, res, '-')) { st.constFold++; return makeNum(res); }
    }
    if (b.op === 'num' && b.val === 0 && !isBareChannelOrVar(a)) { st.identityFold++; return a; }
    if (b.op === 'num' && b.val < 0) { st.signFold++; return { op: 'add', args: [a, makeNum(-b.val)] }; }
    if (b.op === 'mul' && b.args[0].op === 'num' && b.args[0].val < 0) {
      st.signFold++;
      const posB = b.args[0].val === -1 ? b.args[1] : { op: 'mul', args: [makeNum(-b.args[0].val), b.args[1]] };
      return { op: 'add', args: [a, posB] };
    }
    if (b.op === 'mul' && b.args[1].op === 'num' && b.args[1].val < 0) {
      st.signFold++;
      const posB = b.args[1].val === -1 ? b.args[0] : { op: 'mul', args: [b.args[0], makeNum(-b.args[1].val)] };
      return { op: 'add', args: [a, posB] };
    }
    if (a.op === 'num' && a.val === 1 && b.op === 'fn' && b.name === 'min' && b.args.length === 2
      && b.args[0].op === 'num' && b.args[0].val === 1) {
      const m = b.args[1];
      if (m.op === 'sub' && m.args[0].op === 'num' && m.args[0].val === 1 && m.args[1].op === 'fn' && m.args[1].name === 'sign' && m.args[1].args.length === 1) {
        st.signFold++;
        return { op: 'fn', name: 'max', args: [makeNum(0), m.args[1]] };
      }
      let sgn = null;
      if (m.op === 'add' && m.args[1].op === 'num' && m.args[1].val === 1 && m.args[0].op === 'fn' && m.args[0].name === 'sign') sgn = m.args[0];
      else if (m.op === 'add' && m.args[0].op === 'num' && m.args[0].val === 1 && m.args[1].op === 'fn' && m.args[1].name === 'sign') sgn = m.args[1];
      if (sgn && sgn.args.length === 1 && sgn.args[0].op === 'sub') {
        st.signFold++;
        return { op: 'fn', name: 'max', args: [makeNum(0), { op: 'fn', name: 'sign', args: [{ op: 'sub', args: [sgn.args[0].args[1], sgn.args[0].args[0]] }] }] };
      }
    }
    if (a.op === 'num' && b.op === 'sub' && b.args[0].op === 'num' && a.val === b.args[0].val && !isBareChannelOrVar(b.args[1]) && intervalOf(b.args[1], env).finite) {
      st.identityFold++;
      return b.args[1];
    }
    return simplifyAddSubChain(n, st, keepExact);
  }

  if (n.op === 'mul') {
    const [a, b] = n.args;
    if (!keepExact && a.op === 'num' && b.op === 'num') {
      const res = a.val * b.val;
      if (canExactFold(a, b, res, '*')) { st.constFold++; return makeNum(res); }
    }
    if (a.op === 'num' && a.val === 1) { st.identityFold++; return b; }
    if (b.op === 'num' && b.val === 1) { st.identityFold++; return a; }
    if (a.op === 'num' && a.val === 0 && intervalOf(b, env).finite) { st.identityFold++; return makeNum(0); }
    if (b.op === 'num' && b.val === 0 && intervalOf(a, env).finite) { st.identityFold++; return makeNum(0); }
    if (b.op === 'div' && b.args[0].op === 'num' && b.args[0].val === 1) {
      st.identityFold++;
      return { op: 'div', args: [a, b.args[1]] };
    }
    if (a.op === 'div' && a.args[0].op === 'num' && a.args[0].val === 1) {
      st.identityFold++;
      return { op: 'div', args: [b, a.args[1]] };
    }
    if (a.op === 'num' && a.val === -1 && b.op === 'sub') {
      st.signFold++;
      return { op: 'sub', args: [b.args[1], b.args[0]] };
    }
    if (!keepExact && a.op === 'num' && b.op === 'mul' && b.args[0].op === 'num') {
      const prod = a.val * b.args[0].val;
      if (canExactFold(a, b.args[0], prod, '*')) {
        st.constFold++;
        return prod === 1 ? b.args[1] : { op: 'mul', args: [makeNum(prod), b.args[1]] };
      }
    }
    if (!keepExact && b.op === 'num' && a.op === 'mul' && a.args[0].op === 'num') {
      const prod = a.args[0].val * b.val;
      if (canExactFold(a.args[0], b, prod, '*')) {
        st.constFold++;
        return prod === 1 ? a.args[1] : { op: 'mul', args: [makeNum(prod), a.args[1]] };
      }
    }
    if (!keepExact && a.op === 'num' && b.op === 'div' && b.args[1].op === 'num' && b.args[1].val !== 0) {
      const q = a.val / b.args[1].val;
      if (canExactFold(a, b.args[1], q, '/')) {
        st.constFold++;
        return q === 1 ? b.args[0] : { op: 'mul', args: [makeNum(q), b.args[0]] };
      }
    }
    if (!keepExact && a.op === 'unit' && b.op === 'num') {
      const prod = a.val * b.val;
      if (canExactFold(makeNum(a.val), b, prod, '*')) {
        st.constFold++;
        return makeUnit(prod, a.unit);
      }
    }
    if (!keepExact && a.op === 'num' && b.op === 'unit') {
      const prod = a.val * b.val;
      if (canExactFold(a, makeNum(b.val), prod, '*')) {
        st.constFold++;
        return makeUnit(prod, b.unit);
      }
    }
    if (!keepExact && a.op === 'div' && a.args[0].op === 'unit' && a.args[1].op === 'unit' && b.op === 'num') {
      const prod = a.args[0].val * b.val;
      if (canExactFold(makeNum(a.args[0].val), b, prod, '*')) {
        st.constFold++;
        return { op: 'div', args: [makeUnit(prod, a.args[0].unit), a.args[1]] };
      }
    }
    if (!keepExact && b.op === 'div' && b.args[0].op === 'unit' && b.args[1].op === 'unit' && a.op === 'num') {
      const prod = a.val * b.args[0].val;
      if (canExactFold(a, makeNum(b.args[0].val), prod, '*')) {
        st.constFold++;
        return { op: 'div', args: [makeUnit(prod, b.args[0].unit), b.args[1]] };
      }
    }
    if (!keepExact && b.op === 'num' && a.op === 'mul' && a.args[1].op === 'num') {
      const prod = a.args[1].val * b.val;
      if (canExactFold(a.args[1], b, prod, '*')) {
        st.constFold++;
        if (prod === 1) return a.args[0];
        return containsTypedDiv(a.args[0])
          ? { op: 'mul', args: [makeNum(prod), a.args[0]] }
          : { op: 'mul', args: [a.args[0], makeNum(prod)] };
      }
    }
    return n;
  }

  if (n.op === 'div') {
    const [a, b] = n.args;
    if (!keepExact && a.op === 'num' && b.op === 'num' && b.val !== 0) {
      const res = a.val / b.val;
      if (canExactFold(a, b, res, '/')) { st.constFold++; return makeNum(res); }
    }
    if (b.op === 'num' && b.val === 1) { st.identityFold++; return a; }
    if (!keepExact && a.op === 'mul' && a.args[0].op === 'num' && b.op === 'num' && b.val !== 0) {
      const q = a.args[0].val / b.val;
      if (canExactFold(a.args[0], b, q, '/')) {
        st.constFold++;
        return q === 1 ? a.args[1] : { op: 'mul', args: [makeNum(q), a.args[1]] };
      }
    }
    if (a.op === 'mul' && b.op === 'unit' && isCanonicalUnit(b.unit) && b.val !== 0) {
      const bDim = unitDimension(b.unit);
      const [m0, m1] = a.args;
      const isCanonCompat = (nd) => nd.op === 'unit' && isCanonicalUnit(nd.unit) && unitDimension(nd.unit) === bDim;
      if (hasNonCanonicalUnit(m0) && isCanonCompat(m1)) {
        st.typedDivFix = (st.typedDivFix ?? 0) + 1;
        return { op: 'mul', args: [m0, { op: 'div', args: [m1, b] }] };
      }
      if (hasNonCanonicalUnit(m1) && isCanonCompat(m0)) {
        st.typedDivFix = (st.typedDivFix ?? 0) + 1;
        return { op: 'mul', args: [m1, { op: 'div', args: [m0, b] }] };
      }
    }
    return n;
  }

  if (n.op === 'fn') {
    const f = n.name;

    if (f === 'round') {
      let strat = n.strategy ?? null;
      let rArgs = n.args;
      if (strat === 'nearest') { strat = null; st.roundFold++; }
      if (rArgs.length === 2 && rArgs[1].op === 'num' && rArgs[1].val === 1) {
        rArgs = [rArgs[0]];
        st.roundFold++;
      }
      return strat ? { op: 'fn', name: 'round', strategy: strat, args: rArgs } : { op: 'fn', name: 'round', args: rArgs };
    }

    if (f === 'abs' && n.args.length === 1) {
      const x = n.args[0];
      if (x.op === 'fn' && x.name === 'abs') { st.intervalPrune++; return x; }
      if (x.op === 'mul' && x.args[0].op === 'num' && x.args[0].val === -1) {
        st.signFold++;
        return { op: 'fn', name: 'abs', args: [x.args[1]] };
      }
      const iv = intervalOf(x, env);
      if (iv.lo >= 0) { st.intervalPrune++; return x; }
      return n;
    }

    if (f === 'sign' && n.args.length === 1) {
      const x = n.args[0];
      const iv = intervalOf(x, env);
      if (iv.lo > 0) { st.intervalPrune++; return makeNum(1); }
      if (iv.hi < 0) { st.intervalPrune++; return makeNum(-1); }
      if (x.op === 'mul' && x.args[0].op === 'num' && x.args[0].val > 0 && !hasUnit(x)) {
        st.signFold++;
        return { op: 'fn', name: 'sign', args: [x.args[1]] };
      }
      if (x.op === 'mul' && x.args[1].op === 'num' && x.args[1].val > 0 && !hasUnit(x)) {
        st.signFold++;
        return { op: 'fn', name: 'sign', args: [x.args[0]] };
      }
      return n;
    }

    if (f === 'min' || f === 'max') {
      const isMin = f === 'min';
      const flat = [];
      let flattened = false;
      for (const a of n.args) {
        if (a.op === 'fn' && a.name === f) { flat.push(...a.args); flattened = true; }
        else flat.push(a);
      }
      if (flattened) st.minMaxFold++;
      let bestConst = null;
      const nonConst = [];
      for (const a of flat) {
        if (a.op === 'num') {
          if (bestConst === null) bestConst = a;
          else {
            bestConst = (isMin ? a.val < bestConst.val : a.val > bestConst.val) ? a : bestConst;
            st.minMaxFold++;
          }
        } else if (!nonConst.some((x) => astEq(x, a))) {
          nonConst.push(a);
        } else {
          st.minMaxFold++;
        }
      }
      let items = bestConst ? [bestConst, ...nonConst] : nonConst;
      if (items.length > 1) {
        const ivs = items.map((x) => intervalOf(x, env));
        const kept = [];
        for (let i = 0; i < items.length; i++) {
          let dominated = false;
          for (let j = 0; j < items.length; j++) {
            if (i === j) continue;
            if (isMin ? (ivs[j].hi <= ivs[i].lo && !(ivs[i].hi <= ivs[j].lo && j > i))
              : (ivs[j].lo >= ivs[i].hi && !(ivs[i].lo >= ivs[j].hi && j > i))) {
              dominated = true;
              break;
            }
          }
          if (dominated) st.intervalPrune++;
          else kept.push(items[i]);
        }
        items = kept;
      }
      if (items.length === 1) return items[0];
      if (items.length === 2 && items[0].op === 'num') {
        const outerC = items[0], other = items[1];
        const opp = isMin ? 'max' : 'min';
        if (other.op === 'fn' && other.name === opp && other.args.length === 2 && other.args[0].op === 'num') {
          const innerC = other.args[0], innerX = other.args[1];
          const lo = isMin ? innerC : outerC;
          const hi = isMin ? outerC : innerC;
          if (lo.val <= hi.val) {
            st.clampFuse++;
            return { op: 'fn', name: 'clamp', args: [lo, innerX, hi] };
          }
        }
      }
      return { op: 'fn', name: f, args: items };
    }

    if (f === 'clamp' && n.args.length === 3) {
      let [lo, x, hi] = n.args;
      if (lo.op === 'num' && hi.op === 'num' && x.op === 'fn' && x.name === 'clamp' && x.args.length === 3 && x.args[0].op === 'num' && x.args[2].op === 'num') {
        const newLo = Math.max(lo.val, x.args[0].val);
        const newHi = Math.min(hi.val, x.args[2].val);
        if (newLo <= newHi) {
          st.clampFuse++;
          return { op: 'fn', name: 'clamp', args: [makeNum(newLo), x.args[1], makeNum(newHi)] };
        }
      }
      if (lo.op === 'num' && hi.op === 'num' && x.op === 'fn' && x.name === 'max' && x.args.length === 2 && x.args[0].op === 'num') {
        const newLo = Math.max(lo.val, x.args[0].val);
        if (newLo <= hi.val) {
          st.clampFuse++;
          return { op: 'fn', name: 'clamp', args: [makeNum(newLo), x.args[1], hi] };
        }
      }
      if (lo.op === 'num' && hi.op === 'num' && x.op === 'fn' && x.name === 'min' && x.args.length === 2 && x.args[0].op === 'num') {
        const newHi = Math.min(hi.val, x.args[0].val);
        if (lo.val <= newHi) {
          st.clampFuse++;
          return { op: 'fn', name: 'clamp', args: [lo, x.args[1], makeNum(newHi)] };
        }
      }
      const loIv = intervalOf(lo, env), xIv = intervalOf(x, env), hiIv = intervalOf(hi, env);
      const geLo = xIv.lo >= loIv.hi;
      const leHi = xIv.hi <= hiIv.lo;
      if (geLo && leHi) { st.intervalPrune++; return x; }
      if (geLo) { st.clampHalfDrop++; return { op: 'fn', name: 'min', args: [hi, x] }; }
      if (leHi) { st.clampHalfDrop++; return { op: 'fn', name: 'max', args: [lo, x] }; }
      if (allowProgress && !keepExact && lo.op === 'num' && lo.val === 0 && hi.op === 'num' && hi.val === 1) {
        const isSignBased = (node) => node && (
          (node.op === 'fn' && node.name === 'sign')
          || (node.op === 'mul' && (isSignBased(node.args[0]) || isSignBased(node.args[1])))
        );
        const makeProg = (target, aVal, bVal) => {
          if (aVal === bVal || !Number.isFinite(aVal) || !Number.isFinite(bVal) || hasUnit(target) || isSignBased(target)) return null;
          st.clampFuse++;
          return { op: 'fn', name: 'progress', args: [target, makeNum(aVal), makeNum(bVal)] };
        };
        const matchScaled = (node) => {
          if (node.op === 'mul' && (node.args[0].op === 'num' || node.args[1].op === 'num')) {
            const kNode = node.args[0].op === 'num' ? node.args[0] : node.args[1];
            const other = node.args[0].op === 'num' ? node.args[1] : node.args[0];
            if (isExactRecip(kNode.val)) return { k: kNode.val, inv: 1 / kNode.val, target: other };
          }
          return null;
        };
        const makeTypedProg = (target, startVal, endVal, unit, dim) => {
          if (startVal === endVal || !Number.isFinite(startVal) || !Number.isFinite(endVal)) return null;
          if (isSignBased(target) || !isSafeTypedProgressTarget(target, dim)) return null;
          st.clampFuse++;
          st.typedProgress = (st.typedProgress ?? 0) + 1;
          return { op: 'fn', name: 'progress', args: [target, makeUnit(startVal, unit), makeUnit(endVal, unit)] };
        };
        if (x.op === 'div' && x.args[1].op === 'unit' && x.args[1].val !== 0) {
          const dNode = x.args[1];
          const dDim = unitDimension(dNode.unit);
          if ((dDim === 'length' || dDim === 'angle') && !FONT_REL_UNITS.has(dNode.unit)) {
            const dVal = dNode.val, dUnit = dNode.unit;
            const num = x.args[0];
            if (num.op === 'sub' && num.args[1].op === 'unit' && num.args[1].unit === dUnit) {
              const aVal = num.args[1].val, endVal = aVal + dVal;
              if (canExactFold(makeNum(aVal), makeNum(dVal), endVal, '+')) {
                const p = makeTypedProg(num.args[0], aVal, endVal, dUnit, dDim); if (p) return p;
              }
            } else if (num.op === 'sub' && num.args[0].op === 'unit' && num.args[0].unit === dUnit) {
              const aVal = num.args[0].val, endVal = aVal - dVal;
              if (canExactFold(makeNum(aVal), makeNum(dVal), endVal, '-')) {
                const p = makeTypedProg(num.args[1], aVal, endVal, dUnit, dDim); if (p) return p;
              }
            } else if (num.op === 'add' && num.args[1].op === 'unit' && num.args[1].unit === dUnit) {
              const aVal = -num.args[1].val, endVal = dVal - num.args[1].val;
              if (canExactFold(makeNum(dVal), makeNum(num.args[1].val), endVal, '-')) {
                const p = makeTypedProg(num.args[0], aVal, endVal, dUnit, dDim); if (p) return p;
              }
            } else if (num.op === 'add' && num.args[0].op === 'unit' && num.args[0].unit === dUnit) {
              const aVal = -num.args[0].val, endVal = dVal - num.args[0].val;
              if (canExactFold(makeNum(dVal), makeNum(num.args[0].val), endVal, '-')) {
                const p = makeTypedProg(num.args[1], aVal, endVal, dUnit, dDim); if (p) return p;
              }
            } else {
              const p = makeTypedProg(num, 0, dVal, dUnit, dDim); if (p) return p;
            }
          }
        } else if (x.op === 'div' && x.args[1].op === 'num' && x.args[1].val !== 0) {
          const dVal = x.args[1].val;
          const num = x.args[0];
          if (num.op === 'sub' && num.args[1].op === 'num') {
            const aVal = num.args[1].val, endVal = aVal + dVal;
            if (canExactFold(num.args[1], x.args[1], endVal, '+')) {
              const p = makeProg(num.args[0], aVal, endVal); if (p) return p;
            }
          } else if (num.op === 'sub' && num.args[0].op === 'num') {
            const aVal = num.args[0].val, endVal = aVal - dVal;
            if (canExactFold(num.args[0], x.args[1], endVal, '-')) {
              const p = makeProg(num.args[1], aVal, endVal); if (p) return p;
            }
          } else if (num.op === 'add' && num.args[1].op === 'num') {
            const aVal = -num.args[1].val, endVal = dVal - num.args[1].val;
            if (canExactFold(x.args[1], num.args[1], endVal, '-')) {
              const p = makeProg(num.args[0], aVal, endVal); if (p) return p;
            }
          } else if (num.op === 'add' && num.args[0].op === 'num') {
            const aVal = -num.args[0].val, endVal = dVal - num.args[0].val;
            if (canExactFold(x.args[1], num.args[0], endVal, '-')) {
              const p = makeProg(num.args[1], aVal, endVal); if (p) return p;
            }
          } else {
            const p = makeProg(num, 0, dVal); if (p) return p;
          }
        } else if (x.op === 'mul' && (x.args[0].op === 'num' || x.args[1].op === 'num')) {
          const kNode = x.args[0].op === 'num' ? x.args[0] : x.args[1];
          const other = x.args[0].op === 'num' ? x.args[1] : x.args[0];
          if (isExactRecip(kNode.val)) {
            const inv = 1 / kNode.val;
            if (other.op === 'sub' && other.args[1].op === 'num') {
              const aVal = other.args[1].val, endVal = aVal + inv;
              if (canExactFold(other.args[1], makeNum(inv), endVal, '+')) {
                const p = makeProg(other.args[0], aVal, endVal); if (p) return p;
              }
            } else if (other.op === 'sub' && other.args[0].op === 'num') {
              const aVal = other.args[0].val, endVal = aVal - inv;
              if (canExactFold(other.args[0], makeNum(inv), endVal, '-')) {
                const p = makeProg(other.args[1], aVal, endVal); if (p) return p;
              }
            } else {
              const p = makeProg(other, 0, inv); if (p) return p;
            }
          }
        } else if (x.op === 'sub') {
          const [lhs, rhs] = x.args;
          if (rhs.op === 'num') {
            const sc = matchScaled(lhs);
            if (sc) {
              const aVal = rhs.val * sc.inv, endVal = (rhs.val + 1) * sc.inv;
              if (canExactFold(rhs, makeNum(sc.inv), aVal, '*') && canExactFold(makeNum(rhs.val + 1), makeNum(sc.inv), endVal, '*')) {
                const p = makeProg(sc.target, aVal, endVal); if (p) return p;
              }
            } else if (lhs.op === 'div' && lhs.args[1].op === 'unit' && lhs.args[1].val !== 0) {
              const dNode = lhs.args[1];
              const dDim = unitDimension(dNode.unit);
              if ((dDim === 'length' || dDim === 'angle') && !FONT_REL_UNITS.has(dNode.unit)) {
                const startVal = rhs.val * dNode.val, endVal = (rhs.val + 1) * dNode.val;
                if (canExactFold(rhs, makeNum(dNode.val), startVal, '*') && canExactFold(makeNum(rhs.val + 1), makeNum(dNode.val), endVal, '*')) {
                  const p = makeTypedProg(lhs.args[0], startVal, endVal, dNode.unit, dDim); if (p) return p;
                }
              }
            } else {
              const aVal = rhs.val, endVal = aVal + 1;
              if (canExactFold(rhs, makeNum(1), endVal, '+')) {
                const p = makeProg(lhs, aVal, endVal); if (p) return p;
              }
            }
          } else if (lhs.op === 'num') {
            const sc = matchScaled(rhs);
            if (sc) {
              const aVal = lhs.val * sc.inv, endVal = (lhs.val - 1) * sc.inv;
              if (canExactFold(lhs, makeNum(sc.inv), aVal, '*') && canExactFold(makeNum(lhs.val - 1), makeNum(sc.inv), endVal, '*')) {
                const p = makeProg(sc.target, aVal, endVal); if (p) return p;
              }
            } else if (rhs.op === 'div' && rhs.args[1].op === 'unit' && rhs.args[1].val !== 0) {
              const dNode = rhs.args[1];
              const dDim = unitDimension(dNode.unit);
              if ((dDim === 'length' || dDim === 'angle') && !FONT_REL_UNITS.has(dNode.unit)) {
                const startVal = lhs.val * dNode.val, endVal = (lhs.val - 1) * dNode.val;
                if (canExactFold(lhs, makeNum(dNode.val), startVal, '*') && canExactFold(makeNum(lhs.val - 1), makeNum(dNode.val), endVal, '*')) {
                  const p = makeTypedProg(rhs.args[0], startVal, endVal, dNode.unit, dDim); if (p) return p;
                }
              }
            } else {
              const aVal = lhs.val, endVal = aVal - 1;
              if (canExactFold(lhs, makeNum(1), endVal, '-')) {
                const p = makeProg(rhs, aVal, endVal); if (p) return p;
              }
            }
          }
        } else if (x.op === 'add' && (x.args[0].op === 'num' || x.args[1].op === 'num')) {
          const cNode = x.args[0].op === 'num' ? x.args[0] : x.args[1];
          const other = x.args[0].op === 'num' ? x.args[1] : x.args[0];
          const sc = matchScaled(other);
          if (sc) {
            const aVal = -cNode.val * sc.inv, endVal = (1 - cNode.val) * sc.inv;
            if (canExactFold(cNode, makeNum(sc.inv), -aVal, '*') && canExactFold(makeNum(1 - cNode.val), makeNum(sc.inv), endVal, '*')) {
              const p = makeProg(sc.target, aVal, endVal); if (p) return p;
            }
          } else if (other.op === 'div' && other.args[1].op === 'unit' && other.args[1].val !== 0) {
            const dNode = other.args[1];
            const dDim = unitDimension(dNode.unit);
            if ((dDim === 'length' || dDim === 'angle') && !FONT_REL_UNITS.has(dNode.unit)) {
              const startVal = -cNode.val * dNode.val, endVal = (1 - cNode.val) * dNode.val;
              if (canExactFold(cNode, makeNum(dNode.val), -startVal, '*') && canExactFold(makeNum(1 - cNode.val), makeNum(dNode.val), endVal, '*')) {
                const p = makeTypedProg(other.args[0], startVal, endVal, dNode.unit, dDim); if (p) return p;
              }
            }
          } else {
            const aVal = -cNode.val, endVal = 1 - cNode.val;
            if (canExactFold(makeNum(1), cNode, endVal, '-')) {
              const p = makeProg(other, aVal, endVal); if (p) return p;
            }
          }
        }
      }
      return n;
    }

    if (f === 'pow' && n.args.length === 2) {
      const [base, exp] = n.args;
      const ev = exactVal(exp);
      if (ev === 0.5) { st.powLower++; return { op: 'fn', name: 'sqrt', args: [base] }; }
      if (ev === 0.25) {
        st.powLower++;
        return { op: 'fn', name: 'sqrt', args: [{ op: 'fn', name: 'sqrt', args: [base] }] };
      }
      if (ev === 1.5 && isSimpleLeaf(base)) {
        st.powLower++;
        return { op: 'mul', args: [base, { op: 'fn', name: 'sqrt', args: [base] }] };
      }
      if (ev === 1 && !containsNoneFallback(base) && !isBareChannelOrVar(base)) {
        st.powLower++;
        return base;
      }
      if (ev === 2) {
        if (base.op === 'fn' && base.name === 'abs' && isPureCompactPowExpr(base.args[0], 16)) {
          st.powLower++;
          return { op: 'mul', args: [base.args[0], base.args[0]] };
        }
        if (isPureCompactPowExpr(base, 16)) { st.powLower++; return { op: 'mul', args: [base, base] }; }
      }
      if (ev === 3 && isPureCompactPowExpr(base, 16)) {
        st.powLower++;
        return { op: 'mul', args: [{ op: 'mul', args: [base, base] }, base] };
      }
      if (ev === -1 && isSimpleLeaf(base)) {
        st.powLower++;
        return { op: 'div', args: [makeNum(1), base] };
      }
      return n;
    }

    if (f === 'hypot') {
      const nonZero = n.args.filter((a) => !(a.op === 'num' && a.val === 0));
      if (nonZero.length === 0) { st.identityFold++; return makeNum(0); }
      if (nonZero.length === 1) { st.identityFold++; return { op: 'fn', name: 'abs', args: [nonZero[0]] }; }
      if (nonZero.length < n.args.length) { st.identityFold++; return { op: 'fn', name: 'hypot', args: nonZero }; }
      return n;
    }
  }
  return n;
}

function prec(n) {
  if (n.op === 'add' || n.op === 'sub') return 1;
  if (n.op === 'mul' || n.op === 'div') return 2;
  return 3;
}

function printNode(n, parentPrec = 0, isRightOfNonAssoc = false) {
  if (n.op === 'num') return n.raw;
  if (n.op === 'id') return n.name;
  if (n.op === 'unit' || n.op === 'opaque') return n.raw;
  if (n.op === 'fn') {
    const inner = n.args.map((a) => printNode(a, 0, false)).join(',');
    return n.strategy ? `${n.name}(${n.strategy},${inner})` : `${n.name}(${inner})`;
  }
  const p = prec(n);
  let out;
  if (n.op === 'add') {
    out = `${printNode(n.args[0], 1, false)} + ${printNode(n.args[1], 1, false)}`;
  } else if (n.op === 'sub') {
    out = `${printNode(n.args[0], 1, false)} - ${printNode(n.args[1], 1, true)}`;
  } else if (n.op === 'mul') {
    const [l, r] = n.args;
    const parenR = isTypedDiv(r) && hasNonCanonicalUnit(l);
    const parenL = isTypedDiv(l) && hasNonCanonicalUnit(r);
    const ls = parenL ? `(${printNode(l, 0, false)})` : printNode(l, 2, false);
    const rs = parenR ? `(${printNode(r, 0, false)})` : printNode(r, 2, false);
    out = `${ls}*${rs}`;
  } else if (n.op === 'div') {
    out = `${printNode(n.args[0], 2, false)}/${printNode(n.args[1], 2, true)}`;
  } else {
    throw new Error(`math-ast-opt: unknown op ${n.op}`);
  }
  const needParens = p < parentPrec || (p === parentPrec && isRightOfNonAssoc);
  return needParens ? `(${out})` : out;
}

export function simplifyMathCall(callStr, stats = null, { keepExact = false, canUnwrapCalc = true, env = null, allowProgress = true } = {}) {
  const st = stats ?? {
    constFold: 0, identityFold: 0, signFold: 0, roundFold: 0,
    minMaxFold: 0, clampFuse: 0, clampHalfDrop: 0, intervalPrune: 0, powLower: 0, parensDropped: 0,
    typedDivFix: 0, typedProgress: 0,
  };
  const m = /^([a-z0-9]+)\(/i.exec(callStr);
  if (!m || !ALL_MATH.has(m[1].toLowerCase())) return callStr;
  const wasCalc = m[1].toLowerCase() === 'calc';
  let ast = parseMath(callStr);
  if (!ast) return callStr;

  const tdBefore = st.typedDivFix ?? 0;
  const typedProgBefore = st.typedProgress ?? 0;
  const canProg = allowProgress && !hasPercent(ast);
  for (let iter = 0; iter < 6; iter++) {
    const before = JSON.stringify(ast);
    ast = simplifyOnce(ast, st, { keepExact, env, allowProgress: canProg });
    if (JSON.stringify(ast) === before) break;
  }

  const body = printNode(ast, 0, false);
  let out;
  if (ast.op === 'fn' && STANDALONE_MATH.has(ast.name)) {
    out = body;
  } else if (ast.op === 'num' && canUnwrapCalc) {
    out = body;
  } else if (wasCalc) {
    out = `calc(${body})`;
  } else {
    if (ast.op === 'num' || ast.op === 'id' || ast.op === 'unit') {
      out = canUnwrapCalc ? body : `calc(${body})`;
    } else if (ast.op === 'opaque') {
      out = canUnwrapCalc ? body : `calc(${body})`;
    } else {
      out = `calc(${body})`;
    }
  }
  if (out.length < callStr.length) {
    const pDiff = (callStr.match(/\(/g)?.length ?? 0) - (out.match(/\(/g)?.length ?? 0);
    if (pDiff > 0) st.parensDropped += pDiff;
  }
  const powBefore = (callStr.match(/\bpow\(/g) ?? []).length;
  const powAfter = (out.match(/\bpow\(/g) ?? []).length;
  const progBefore = (callStr.match(/\bprogress\(/g) ?? []).length;
  const progAfter = (out.match(/\bprogress\(/g) ?? []).length;
  const tdDelta = (st.typedDivFix ?? 0) - tdBefore;
  const typedProgDelta = (st.typedProgress ?? 0) - typedProgBefore;
  const allowedExtra = (progAfter > progBefore ? (typedProgDelta > 0 ? 5 * typedProgDelta : 2) : 0) + tdDelta * 2;
  if (out.length > callStr.length + allowedExtra && powAfter >= powBefore) {
    return callStr;
  }
  return out;
}

export function optimizeMathValue(val, stats = null, { keepExact = false, env = null, allowProgress = true } = {}) {
  if (!val || !/[a-z]\(/i.test(val)) return val;
  let out = '', i = 0;
  while (i < val.length) {
    if (val.startsWith('style(', i) && (i === 0 || !/[\w-]/.test(val[i - 1]))) {
      const close = findClose(val, i + 5);
      if (close < 0) { out += val.slice(i); break; }
      out += val.slice(i, close + 1);
      i = close + 1;
      continue;
    }
    const ch = val[i];
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      const prev = i > 0 ? val[i - 1] : '';
      if (!/[\w-]/.test(prev)) {
        const fm = /^([a-z][a-z0-9]*)\(/i.exec(val.slice(i));
        if (fm) {
          const low = fm[1].toLowerCase();
          if (ALL_MATH.has(low)) {
            const close = findClose(val, i + fm[1].length);
            if (close >= 0) {
              const seg = val.slice(i, close + 1);
              const canUnwrapCalc = i === 0 || /[\s:/,]/.test(prev);
              out += simplifyMathCall(seg, stats, { keepExact, canUnwrapCalc, env, allowProgress });
              i = close + 1;
              continue;
            }
          }
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function optimizeMathInSheet(css, stats = null) {
  const st = stats ?? {
    constFold: 0, identityFold: 0, signFold: 0, roundFold: 0,
    minMaxFold: 0, clampFuse: 0, clampHalfDrop: 0, intervalPrune: 0, powLower: 0, parensDropped: 0,
    typedDivFix: 0, typedProgress: 0,
  };
  const globalWriteCount = new Map();
  for (const m of css.matchAll(/(?:^|[;{\s])(--[a-zA-Z0-9_-]*--[a-zA-Z0-9_-]+)\s*:/gm)) {
    globalWriteCount.set(m[1], (globalWriteCount.get(m[1]) ?? 0) + 1);
  }
  const registeredProps = new Set([...css.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]));
  const collectMixPctProps = (src, skipRegistered) => {
    const blocked = new Set();
    for (let p = 0; (p = src.indexOf('color-mix(', p)) >= 0; p += 10) {
      const close = findClose(src, p + 9);
      if (close < 0) break;
      const mixBody = src.slice(p + 10, close);
      for (let c = 0; (c = mixBody.indexOf('calc(', c)) >= 0; c += 5) {
        const cc = findClose(mixBody, c + 4);
        if (cc < 0) break;
        const seg = mixBody.slice(c, cc + 1);
        if (!seg.includes('%')) continue;
        for (const vm of seg.matchAll(/var\(\s*(--[\w-]+)/g)) {
          if (!skipRegistered || !registeredProps.has(vm[1])) blocked.add(vm[1]);
        }
      }
    }
    if (!blocked.size) return blocked;
    const declRefs = new Map();
    for (const dm of src.matchAll(/(?:^|[;{\s])(--[\w-]+)\s*:([^;{}]+)/gm)) {
      const nm = dm[1];
      if (skipRegistered && registeredProps.has(nm)) continue;
      if (!declRefs.has(nm)) declRefs.set(nm, []);
      for (const vm of dm[2].matchAll(/var\(\s*(--[\w-]+)/g)) declRefs.get(nm).push(vm[1]);
    }
    for (let changed = true; changed;) {
      changed = false;
      for (const nm of [...blocked]) {
        for (const r of declRefs.get(nm) ?? []) {
          if ((!skipRegistered || !registeredProps.has(r)) && !blocked.has(r)) {
            blocked.add(r);
            changed = true;
          }
        }
      }
    }
    return blocked;
  };
  let classOnlySrc = '';
  for (let i = 0; i < css.length;) {
    const hit = css.indexOf('@function', i);
    if (hit < 0) { classOnlySrc += css.slice(i); break; }
    classOnlySrc += css.slice(i, hit);
    const open = css.indexOf('{', hit);
    if (open < 0) break;
    let d = 1, j = open + 1;
    for (; d && j < css.length; j++) { if (css[j] === '{') d++; else if (css[j] === '}') d--; }
    i = j;
  }
  const noProgressProps = collectMixPctProps(classOnlySrc, true);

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
        const trimHead = head.trim();
        if (/^@(?:property|keyframes)\b/i.test(trimHead)) {
          res += src.slice(i, j);
        } else if (/^@function\b/i.test(trimHead)) {
          const keepExact = trimHead.includes('color-extract');
          res += `${optFnHead(head, keepExact)}{${optDecls(body, keepExact, true)}}`;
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
        const keepExact = head.includes('color-extract');
        res += `${head}{${optDecls(body, keepExact, false)}}`;
      }
      i = j;
    }
    return res;
  };

  const optFnHead = (head, keepExact) => {
    const open = head.indexOf('(');
    if (open < 0) return head;
    const close = findClose(head, open);
    if (close < 0) return head;
    const inner = head.slice(open + 1, close);
    const segs = [];
    let d = 0, stIdx = 0;
    for (let k = 0; k < inner.length; k++) {
      if (inner[k] === '(') d++;
      else if (inner[k] === ')') d--;
      else if (d === 0 && inner[k] === ',') { segs.push(inner.slice(stIdx, k)); stIdx = k + 1; }
    }
    segs.push(inner.slice(stIdx));
    const optSegs = segs.map((seg) => {
      let cd = 0, colon = -1;
      for (let k = 0; k < seg.length; k++) {
        if (seg[k] === '(') cd++;
        else if (seg[k] === ')') cd--;
        else if (cd === 0 && seg[k] === ':') { colon = k; break; }
      }
      if (colon < 0) return seg;
      return `${seg.slice(0, colon + 1)}${optimizeMathValue(seg.slice(colon + 1), st, { keepExact, env: new Map() })}`;
    });
    return `${head.slice(0, open + 1)}${optSegs.join(',')}${head.slice(close)}`;
  };

  const optDecls = (body, keepExact, isFn, outerEnv = null, outerBlocked = null) => {
    const blockedProg = outerBlocked ?? (isFn ? collectMixPctProps(body, false) : noProgressProps);
    const items = [];
    let i = 0;
    while (i < body.length) {
      let ws = i;
      while (ws < body.length && /\s/.test(body[ws])) ws++;
      if (ws < body.length && body[ws] === '@') {
        const semi = body.indexOf(';', ws);
        const brace = body.indexOf('{', ws);
        if (brace >= 0 && (semi < 0 || brace < semi)) {
          let bd = 1, j = brace + 1;
          for (; bd && j < body.length; j++) { if (body[j] === '{') bd++; else if (body[j] === '}') bd--; }
          items.push({ atHead: body.slice(i, brace), atBody: body.slice(brace + 1, j - 1) });
          i = j;
          continue;
        }
      }
      let d = 0, end = i;
      for (; end < body.length; end++) {
        if (body[end] === '(') d++;
        else if (body[end] === ')') d--;
        else if (d === 0 && body[end] === ';') break;
      }
      const chunk = body.slice(i, end);
      const colon = chunk.indexOf(':');
      items.push(colon > 0
        ? { prop: chunk.slice(0, colon), name: chunk.slice(0, colon).trim(), val: chunk.slice(colon + 1), semi: end < body.length }
        : { raw: chunk, semi: end < body.length });
      if (end < body.length) i = end + 1; else break;
    }
    const localWrites = new Map();
    const countWrites = (s) => {
      for (const m of s.matchAll(/(?:^|[;{\s])(--[a-zA-Z0-9_-]+)\s*:/gm)) {
        localWrites.set(m[1], (localWrites.get(m[1]) ?? 0) + 1);
      }
    };
    if (isFn) countWrites(body);
    else for (const it of items) if (it.name) localWrites.set(it.name, (localWrites.get(it.name) ?? 0) + 1);
    const env = outerEnv ? new Map(outerEnv) : new Map();
    const tryBind = (name, val) => {
      if (!name.startsWith('--')) return;
      if (isFn) {
        if (localWrites.get(name) !== 1) return;
      } else if (globalWriteCount.get(name) !== 1) {
        return;
      }
      const trimmed = val.trim();
      if (!/^(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|(?:calc|min|max|clamp|abs|sign|round|mod|rem|sqrt|hypot|pow|log|exp|sin|cos|tan|progress)\()/.test(trimmed)) return;
      const ast = parseMath(trimmed);
      if (!ast) return;
      const hasChan = (nd) => (nd.op === 'id' && CHAN_KW.has(nd.name.toLowerCase())) || (nd.args ? nd.args.some(hasChan) : false);
      if (hasChan(ast)) return;
      const iv = intervalOf(ast, env);
      if (iv.lo > -Infinity || iv.hi < Infinity) env.set(name, iv);
    };

    let out = '';
    for (const it of items) {
      if (it.atHead !== undefined) {
        out += `${it.atHead}{${optDecls(it.atBody, keepExact, isFn, env, blockedProg)}}`;
      } else if (it.raw !== undefined) {
        out += it.raw + (it.semi ? ';' : '');
      } else {
        const nextVal = optimizeMathValue(it.val, st, { keepExact, env, allowProgress: !blockedProg.has(it.name) });
        tryBind(it.name, nextVal);
        out += `${it.prop}:${nextVal}${it.semi ? ';' : ''}`;
      }
    }
    return out;
  };

  return { css: walk(css), stats: st };
}
