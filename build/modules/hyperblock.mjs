// 1-Element 0-Frame Float & 3-Lane <color> Hyperblock Compiler for gamutant.
//
// Adapts Fisher Trace Scheduling + Mahlke Hyperblock Predication + Bala/Dynamo depth=1

// and 3-lane float32 <color> registers, keeping gamutant's strict 1-element, 0-frame,
// 0-animation, 0-@container contract across Chrome, WebKit, and Firefox:
//
//   1. lowerColorHyperblock(program):
//      Lowers structured loop IR (if/else/halt) or instruction CFG IR (BR/JMP/HALT)
//      into branchless predicated float SSA IR with a sticky `halted` bit, algebraic
//      simplification, and dead-temp / single-use inlining.
//   2. simColorHyperblock(program, opts):
//      Exact JS oracle for the lowered hyperblock IR (optional float32 channel rounding).
//   3. compileFloatHyperblock(program, opts):
//      Emits depth=1 single-element registered <number> chains + optional Chrome if()
//      early-exit tail skipping when `halted == 1`.
//   4. compileColorHyperblock(program, opts):
//      Emits depth=1 single-element registered 3-lane <color> chains (xyz-d65,
//      srgb-linear, oklab) with 0 reliance on Firefox 8-bit alpha, live <color> seeding,
//      O(1) token growth per iteration, and optional Chrome if() early-exit tail skipping.
//   5. compileStageHyperblock(opts):
//      Emits 1-element 0-frame multi-space <color> stage loops with sticky halt flags
//      and Chrome if() early-exit skipping for gamutant's shipped parts (palette.mjs,
//      mapping.mjs, etc.).
import { IF_SUPPORTS, NOT_IF_SUPPORTS } from './common.mjs';

const SPACE_CHANNELS = {
  'xyz-d65': ['x', 'y', 'z'],
  'xyz-d50': ['x', 'y', 'z'],
  'srgb-linear': ['r', 'g', 'b'],
  'display-p3-linear': ['r', 'g', 'b'],
  srgb: ['r', 'g', 'b'],
  oklab: ['l', 'a', 'b'],
  oklch: ['l', 'c', 'h'],
};

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
const NUM_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const VAR_RE = /^var\(--[a-zA-Z0-9_-]+\)$/;

function ident(name, label = 'identifier') {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new RangeError(`gamutant/hyperblock: invalid ${label} "${name}"`);
  }
  return name;
}

function fmtNum(v, precision = 9) {
  if (!Number.isFinite(v)) throw new RangeError(`gamutant/hyperblock: non-finite number ${v}`);
  if (Object.is(v, -0) || v === 0) return '0';
  if (Number.isInteger(v) && Math.abs(v) < 1e12) return String(v);
  const s = Number(v.toPrecision(precision)).toString();
  return s;
}

function unwrapCalc(s) {
  const t = String(s).trim();
  if (t.startsWith('calc(') && t.endsWith(')')) {
    let d = 0;
    for (let i = 4; i < t.length; i++) {
      if (t[i] === '(') d++;
      else if (t[i] === ')') {
        d--;
        if (d === 0 && i === t.length - 1) return t.slice(5, -1).trim();
      }
    }
  }
  return t;
}

function atom(expr) {
  const s = unwrapCalc(expr);
  if (NUM_RE.test(s) || VAR_RE.test(s) || /^[a-z]+$/.test(s)) return s;
  if (s.startsWith('(') && s.endsWith(')')) {
    let d = 0;
    let balanced = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') d++;
      else if (s[i] === ')') {
        d--;
        if (d === 0 && i < s.length - 1) { balanced = false; break; }
      }
    }
    if (balanced) return s;
  }
  if (/^[a-z0-9-]+\(/.test(s) && s.endsWith(')')) {
    let d = 0;
    let balanced = true;
    const open = s.indexOf('(');
    for (let i = open; i < s.length; i++) {
      if (s[i] === '(') d++;
      else if (s[i] === ')') {
        d--;
        if (d === 0 && i < s.length - 1) { balanced = false; break; }
      }
    }
    if (balanced) return s;
  }
  return `(${s})`;
}

function toCssCalc(expr) {
  const s = unwrapCalc(expr);
  if (NUM_RE.test(s) || VAR_RE.test(s)) return s;
  if (/^(?:min|max|clamp|abs|sign|round|mod|sqrt|hypot|pow|log|exp|sin|cos|atan2)\(/.test(s) && s.endsWith(')')) {
    let d = 0;
    let balanced = true;
    const open = s.indexOf('(');
    for (let i = open; i < s.length; i++) {
      if (s[i] === '(') d++;
      else if (s[i] === ')') {
        d--;
        if (d === 0 && i < s.length - 1) { balanced = false; break; }
      }
    }
    if (balanced) return s;
  }
  return `calc(${s})`;
}

function regProp(name, syntax, initial, inherits = false) {
  return `@property ${name} { syntax: '${syntax}'; inherits: ${inherits ? 'true' : 'false'}; initial-value: ${initial}; }`;
}

// =============================================================================
// 1. Float Expression Parser, Simplifier, Evaluator & CSS Emitter
// =============================================================================

function tokenizeExpr(src) {
  const s = String(src);
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    // Float / scientific literal: 123, 0.5, .5, 1e-6, 1.5e+3
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(s[i + 1] ?? ''))) {
      let j = i;
      while (j < s.length && /\d/.test(s[j])) j++;
      if (s[j] === '.') { j++; while (j < s.length && /\d/.test(s[j])) j++; }
      if ((s[j] === 'e' || s[j] === 'E') && /[+-]?\d/.test(s.slice(j + 1, j + 3))) {
        j++;
        if (s[j] === '+' || s[j] === '-') j++;
        while (j < s.length && /\d/.test(s[j])) j++;
      }
      toks.push({ type: 'num', value: Number(s.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[a-zA-Z0-9_]/.test(s[j])) j++;
      toks.push({ type: 'id', value: s.slice(i, j) });
      i = j;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      toks.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/%<>!?():,'.includes(ch)) {
      toks.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    throw new SyntaxError(`gamutant/hyperblock: unexpected character "${ch}" in "${src}"`);
  }
  return toks;
}

function parseExpr(src) {
  if (typeof src === 'number') return { kind: 'num', value: src };
  if (typeof src === 'boolean') return { kind: 'num', value: src ? 1 : 0 };
  if (src && typeof src === 'object' && src.kind) return src;
  const toks = tokenizeExpr(src);
  let i = 0;
  const peek = () => toks[i] ?? null;
  const eat = (val) => {
    const t = toks[i];
    if (!t || t.value !== val) {
      throw new SyntaxError(`gamutant/hyperblock: expected "${val}" in "${src}", got "${t?.value ?? 'EOF'}"`);
    }
    i++;
    return t;
  };

  const parseTernary = () => {
    let e = parseOr();
    if (peek()?.value === '?') {
      i++;
      const t = parseTernary();
      eat(':');
      const f = parseTernary();
      return { kind: 'ternary', cond: e, then: t, else: f };
    }
    return e;
  };
  const parseOr = () => {
    let e = parseAnd();
    while (peek()?.value === '||') { i++; e = { kind: 'bin', op: '||', left: e, right: parseAnd() }; }
    return e;
  };
  const parseAnd = () => {
    let e = parseEq();
    while (peek()?.value === '&&') { i++; e = { kind: 'bin', op: '&&', left: e, right: parseEq() }; }
    return e;
  };
  const parseEq = () => {
    let e = parseRel();
    while (peek()?.value === '==' || peek()?.value === '!=') {
      const op = peek().value; i++;
      e = { kind: 'bin', op, left: e, right: parseRel() };
    }
    return e;
  };
  const parseRel = () => {
    let e = parseAdd();
    while (['<', '<=', '>', '>='].includes(peek()?.value)) {
      const op = peek().value; i++;
      e = { kind: 'bin', op, left: e, right: parseAdd() };
    }
    return e;
  };
  const parseAdd = () => {
    let e = parseMul();
    while (peek()?.value === '+' || peek()?.value === '-') {
      const op = peek().value; i++;
      e = { kind: 'bin', op, left: e, right: parseMul() };
    }
    return e;
  };
  const parseMul = () => {
    let e = parseUnary();
    while (['*', '/', '%'].includes(peek()?.value)) {
      const op = peek().value; i++;
      e = { kind: 'bin', op, left: e, right: parseUnary() };
    }
    return e;
  };
  const parseUnary = () => {
    const t = peek();
    if (t?.value === '-' || t?.value === '!') {
      i++;
      return { kind: 'un', op: t.value, arg: parseUnary() };
    }
    if (t?.value === '+') { i++; return parseUnary(); }
    return parsePrimary();
  };
  const parsePrimary = () => {
    const t = peek();
    if (!t) throw new SyntaxError(`gamutant/hyperblock: unexpected end of expression "${src}"`);
    if (t.type === 'num') { i++; return { kind: 'num', value: t.value }; }
    if (t.value === '(') {
      i++;
      const e = parseTernary();
      eat(')');
      return e;
    }
    if (t.type === 'id') {
      i++;
      if (peek()?.value === '(') {
        i++;
        const args = [];
        if (peek()?.value !== ')') {
          args.push(parseTernary());
          while (peek()?.value === ',') { i++; args.push(parseTernary()); }
        }
        eat(')');
        return { kind: 'call', fn: t.value.toLowerCase(), args };
      }
      if (t.value === 'true') return { kind: 'num', value: 1 };
      if (t.value === 'false') return { kind: 'num', value: 0 };
      if (t.value === 'PI') return { kind: 'num', value: Math.PI };
      return { kind: 'var', name: t.value };
    }
    throw new SyntaxError(`gamutant/hyperblock: unexpected token "${t.value}" in "${src}"`);
  };

  const ast = parseTernary();
  if (i !== toks.length) throw new SyntaxError(`gamutant/hyperblock: trailing token "${toks[i].value}" in "${src}"`);
  return ast;
}

const cssMod = (a, b) => {
  if (b === 0) return 0;
  return ((a % b) + b) % b;
};

function isBoolNode(node, boolVars = null) {
  if (!node) return false;
  if (node.kind === 'num') return node.value === 0 || node.value === 1;
  if (node.kind === 'var') return Boolean(boolVars?.has(node.name));
  if (node.kind === 'un') return node.op === '!';
  if (node.kind === 'bin') return ['==', '!=', '<', '<=', '>', '>=', '&&', '||'].includes(node.op);
  if (node.kind === 'ternary') return isBoolNode(node.then, boolVars) && isBoolNode(node.else, boolVars);
  return false;
}

function astEquals(a, b) {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'num') return a.value === b.value;
  if (a.kind === 'var') return a.name === b.name;
  if (a.kind === 'un') return a.op === b.op && astEquals(a.arg, b.arg);
  if (a.kind === 'bin') return a.op === b.op && astEquals(a.left, b.left) && astEquals(a.right, b.right);
  if (a.kind === 'ternary') return astEquals(a.cond, b.cond) && astEquals(a.then, b.then) && astEquals(a.else, b.else);
  if (a.kind === 'call') return a.fn === b.fn && a.args.length === b.args.length && a.args.every((x, idx) => astEquals(x, b.args[idx]));
  return false;
}

const BIN_NUM_EVAL = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => (b !== 0 ? a / b : null),
  '%': (a, b) => (b !== 0 ? cssMod(a, b) : null),
  '==': (a, b) => (a === b ? 1 : 0),
  '!=': (a, b) => (a !== b ? 1 : 0),
  '<': (a, b) => (a < b ? 1 : 0),
  '<=': (a, b) => (a <= b ? 1 : 0),
  '>': (a, b) => (a > b ? 1 : 0),
  '>=': (a, b) => (a >= b ? 1 : 0),
  '&&': (a, b) => (a !== 0 && b !== 0 ? 1 : 0),
  '||': (a, b) => (a !== 0 || b !== 0 ? 1 : 0),
};

const CALL_NUM_EVAL = {
  min: (vs) => Math.min(...vs),
  max: (vs) => Math.max(...vs),
  abs: (vs) => Math.abs(vs[0]),
  sign: (vs) => Math.sign(vs[0]),
  clamp: (vs) => Math.max(vs[0], Math.min(vs[2], vs[1])),
  sqrt: (vs) => (vs[0] >= 0 ? Math.sqrt(vs[0]) : null),
  hypot: (vs) => Math.hypot(...vs),
  pow: (vs) => Math.pow(vs[0], vs[1]),
  log: (vs) => (vs[0] > 0 ? Math.log(vs[0]) : null),
  exp: (vs) => Math.exp(vs[0]),
  sin: (vs) => Math.sin(vs[0]),
  cos: (vs) => Math.cos(vs[0]),
  atan2: (vs) => Math.atan2(vs[0], vs[1]),
  mod: (vs) => (vs[1] !== 0 ? cssMod(vs[0], vs[1]) : null),
  round: (vs) => (vs.length > 1 ? Math.round(vs[0] / vs[1]) * vs[1] : Math.round(vs[0])),
  select: (vs) => (vs[0] !== 0 ? vs[1] : vs[2]),
};

const toBoolExpr = (expr, boolVars) => (isBoolNode(expr, boolVars) ? expr : { kind: 'bin', op: '!=', left: expr, right: { kind: 'num', value: 0 } });

function simplifyLogicalBin(op, left, right, boolVars) {
  const isZero = (x) => x.kind === 'num' && x.value === 0;
  const isNonZero = (x) => x.kind === 'num' && x.value !== 0;
  if (op === '&&') {
    if (isZero(left) || isZero(right)) return { kind: 'num', value: 0 };
    if (isNonZero(left)) return toBoolExpr(right, boolVars);
    if (isNonZero(right)) return toBoolExpr(left, boolVars);
    if (astEquals(left, right) && isBoolNode(left, boolVars)) return left;
    return null;
  }
  if (isNonZero(left) || isNonZero(right)) return { kind: 'num', value: 1 };
  if (isZero(left)) return toBoolExpr(right, boolVars);
  if (isZero(right)) return toBoolExpr(left, boolVars);
  if (astEquals(left, right) && isBoolNode(left, boolVars)) return left;
  if (left.kind === 'bin' && left.op === '&&' && right.kind === 'bin' && right.op === '&&' && astEquals(left.left, right.left)) {
    const a = left.right, b = right.right;
    if ((a.kind === 'un' && a.op === '!' && astEquals(a.arg, b)) || (b.kind === 'un' && b.op === '!' && astEquals(b.arg, a))) return left.left;
  }
  return null;
}

function simplifyBin(op, left, right, boolVars) {
  if (left.kind === 'num' && right.kind === 'num') {
    const val = BIN_NUM_EVAL[op]?.(left.value, right.value);
    if (val !== null && val !== undefined) return { kind: 'num', value: val };
  }
  if (op === '+') {
    if (left.kind === 'num' && left.value === 0) return right;
    if (right.kind === 'num' && right.value === 0) return left;
  } else if (op === '-') {
    if (right.kind === 'num' && right.value === 0) return left;
    if (astEquals(left, right)) return { kind: 'num', value: 0 };
  } else if (op === '*') {
    if ((left.kind === 'num' && left.value === 0) || (right.kind === 'num' && right.value === 0)) return { kind: 'num', value: 0 };
    if (left.kind === 'num' && left.value === 1) return right;
    if (right.kind === 'num' && right.value === 1) return left;
  } else if (op === '/') {
    if (right.kind === 'num' && right.value === 1) return left;
  } else if (op === '&&' || op === '||') {
    const res = simplifyLogicalBin(op, left, right, boolVars);
    if (res) return res;
  }
  return { kind: 'bin', op, left, right };
}

function simplifyTernary(node, boolVars) {
  const cond = simplifyAst(node.cond, boolVars);
  const t = simplifyAst(node.then, boolVars);
  const f = simplifyAst(node.else, boolVars);
  if (cond.kind === 'num') return cond.value !== 0 ? t : f;
  if (astEquals(t, f)) return t;
  if (t.kind === 'bin' && t.op === '+') {
    const other = astEquals(t.left, f) ? t.right : astEquals(t.right, f) ? t.left : null;
    if (other) {
      const delta = simplifyAst({ kind: 'bin', op: '*', left: cond, right: other }, boolVars);
      return simplifyAst({ kind: 'bin', op: '+', left: f, right: delta }, boolVars);
    }
  }
  return { kind: 'ternary', cond, then: t, else: f };
}

function simplifyAst(node, boolVars = null) {
  if (!node || node.kind === 'num' || node.kind === 'var') return node;
  if (node.kind === 'un') {
    const arg = simplifyAst(node.arg, boolVars);
    if (arg.kind === 'num') {
      if (node.op === '-') return { kind: 'num', value: -arg.value };
      if (node.op === '!') return { kind: 'num', value: arg.value === 0 ? 1 : 0 };
    }
    if (node.op === '!' && arg.kind === 'un' && arg.op === '!' && isBoolNode(arg.arg, boolVars)) return arg.arg;
    return { kind: 'un', op: node.op, arg };
  }
  if (node.kind === 'bin') return simplifyBin(node.op, simplifyAst(node.left, boolVars), simplifyAst(node.right, boolVars), boolVars);
  if (node.kind === 'ternary') return simplifyTernary(node, boolVars);
  if (node.kind === 'call') {
    const args = node.args.map((a) => simplifyAst(a, boolVars));
    if (args.every((a) => a.kind === 'num')) {
      const val = CALL_NUM_EVAL[node.fn]?.(args.map((a) => a.value));
      if (val !== null && val !== undefined) return { kind: 'num', value: val };
    }
    return { kind: 'call', fn: node.fn, args };
  }
  return node;
}

function astSize(node) {
  if (!node) return 0;
  if (node.kind === 'num' || node.kind === 'var') return 1;
  if (node.kind === 'un') return 1 + astSize(node.arg);
  if (node.kind === 'bin') return 1 + astSize(node.left) + astSize(node.right);
  if (node.kind === 'ternary') return 1 + astSize(node.cond) + astSize(node.then) + astSize(node.else);
  if (node.kind === 'call') return 1 + node.args.reduce((s, a) => s + astSize(a), 0);
  return 1;
}

function substAst(node, name, repl) {
  if (!node || node.kind === 'num') return node;
  if (node.kind === 'var') return node.name === name ? repl : node;
  if (node.kind === 'un') return { kind: 'un', op: node.op, arg: substAst(node.arg, name, repl) };
  if (node.kind === 'bin') return { kind: 'bin', op: node.op, left: substAst(node.left, name, repl), right: substAst(node.right, name, repl) };
  if (node.kind === 'ternary') {
    return {
      kind: 'ternary',
      cond: substAst(node.cond, name, repl),
      then: substAst(node.then, name, repl),
      else: substAst(node.else, name, repl),
    };
  }
  if (node.kind === 'call') return { kind: 'call', fn: node.fn, args: node.args.map((a) => substAst(a, name, repl)) };
  return node;
}

function countVarUses(node, counts) {
  if (!node) return;
  if (node.kind === 'var') { counts.set(node.name, (counts.get(node.name) ?? 0) + 1); return; }
  if (node.kind === 'un') return countVarUses(node.arg, counts);
  if (node.kind === 'bin') { countVarUses(node.left, counts); countVarUses(node.right, counts); return; }
  if (node.kind === 'ternary') { countVarUses(node.cond, counts); countVarUses(node.then, counts); countVarUses(node.else, counts); return; }
  if (node.kind === 'call') for (const a of node.args) countVarUses(a, counts);
}

function collectAstVars(node, out = new Set()) {
  if (!node) return out;
  if (node.kind === 'var') { out.add(node.name); return out; }
  if (node.kind === 'un') return collectAstVars(node.arg, out);
  if (node.kind === 'bin') { collectAstVars(node.left, out); return collectAstVars(node.right, out); }
  if (node.kind === 'ternary') {
    collectAstVars(node.cond, out);
    collectAstVars(node.then, out);
    return collectAstVars(node.else, out);
  }
  if (node.kind === 'call') for (const a of node.args) collectAstVars(a, out);
  return out;
}

function evalAst(node, env) {
  if (node.kind === 'num') return node.value;
  if (node.kind === 'var') {
    if (!(node.name in env)) throw new ReferenceError(`gamutant/hyperblock: unknown variable "${node.name}"`);
    return env[node.name];
  }
  if (node.kind === 'un') {
    const v = evalAst(node.arg, env);
    if (node.op === '-') return -v;
    if (node.op === '!') return v === 0 ? 1 : 0;
  }
  if (node.kind === 'bin') {
    const a = evalAst(node.left, env);
    const b = evalAst(node.right, env);
    switch (node.op) {
      case '+': return a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/': return a / b;
      case '%': return cssMod(a, b);
      case '==': return a === b ? 1 : 0;
      case '!=': return a !== b ? 1 : 0;
      case '<': return a < b ? 1 : 0;
      case '<=': return a <= b ? 1 : 0;
      case '>': return a > b ? 1 : 0;
      case '>=': return a >= b ? 1 : 0;
      case '&&': return (a !== 0 && b !== 0) ? 1 : 0;
      case '||': return (a !== 0 || b !== 0) ? 1 : 0;
    }
  }
  if (node.kind === 'ternary') {
    return evalAst(node.cond, env) !== 0 ? evalAst(node.then, env) : evalAst(node.else, env);
  }
  if (node.kind === 'call') {
    const vs = node.args.map((a) => evalAst(a, env));
    switch (node.fn) {
      case 'min': return Math.min(...vs);
      case 'max': return Math.max(...vs);
      case 'abs': return Math.abs(vs[0]);
      case 'sign': return Math.sign(vs[0]);
      case 'clamp': return Math.max(vs[0], Math.min(vs[2], vs[1]));
      case 'sqrt': return Math.sqrt(vs[0]);
      case 'hypot': return Math.hypot(...vs);
      case 'pow': return Math.pow(vs[0], vs[1]);
      case 'log': return Math.log(vs[0]);
      case 'exp': return Math.exp(vs[0]);
      case 'sin': return Math.sin(vs[0]);
      case 'cos': return Math.cos(vs[0]);
      case 'atan2': return Math.atan2(vs[0], vs[1]);
      case 'mod': return cssMod(vs[0], vs[1]);
      case 'round': return vs.length > 1 ? Math.round(vs[0] / vs[1]) * vs[1] : Math.round(vs[0]);
      case 'select': return vs[0] !== 0 ? vs[1] : vs[2];
      default: throw new RangeError(`gamutant/hyperblock: unsupported function "${node.fn}"`);
    }
  }
  throw new TypeError(`gamutant/hyperblock: invalid AST node "${node?.kind}"`);
}

function isZeroNode(n) { return n.kind === 'num' && n.value === 0; }

function emitBoolCss(node, env, boolVars, precision = 9) {
  const s = emitCssExpr(node, env, boolVars, precision);
  return isBoolNode(node, boolVars) ? s : `abs(sign(${unwrapCalc(s)}))`;
}

// Float-exact branchless CSS lowering:
//   a <  b  -> clamp(0, sign(b - a), 1)
//   a <= b  -> clamp(0, sign(b - a) + 1, 1)
//   a == b  -> (1 - abs(sign(a - b)))
//   a != b  -> abs(sign(a - b))
//   a || b  -> max(a, b)
//   a && b  -> (a * b)
//   c?t:f   -> (f + c * (t - f))
function emitCssExpr(node, env, boolVars, precision = 9) {
  if (node.kind === 'num') return fmtNum(node.value, precision);
  if (node.kind === 'var') {
    if (!(node.name in env)) throw new ReferenceError(`gamutant/hyperblock: unbound variable "${node.name}"`);
    return env[node.name];
  }
  if (node.kind === 'un') {
    if (node.op === '-') return `(-1 * ${atom(emitCssExpr(node.arg, env, boolVars, precision))})`;
    if (node.op === '!') {
      const b = emitBoolCss(node.arg, env, boolVars, precision);
      return `(1 - ${atom(b)})`;
    }
  }
  if (node.kind === 'bin') {
    if (node.op === '&&') {
      return `(${atom(emitBoolCss(node.left, env, boolVars, precision))} * ${atom(emitBoolCss(node.right, env, boolVars, precision))})`;
    }
    if (node.op === '||') {
      return `max(${unwrapCalc(emitBoolCss(node.left, env, boolVars, precision))}, ${unwrapCalc(emitBoolCss(node.right, env, boolVars, precision))})`;
    }
    const l = emitCssExpr(node.left, env, boolVars, precision);
    const r = emitCssExpr(node.right, env, boolVars, precision);
    const lr = unwrapCalc(l), rr = unwrapCalc(r);
    switch (node.op) {
      case '+': return `(${atom(l)} + ${atom(r)})`;
      case '-': return `(${atom(l)} - ${atom(r)})`;
      case '*': return `(${atom(l)} * ${atom(r)})`;
      case '/': return `(${atom(l)} / ${atom(r)})`;
      case '%': return `mod(${lr}, ${rr})`;
      case '==': {
        const diff = isZeroNode(node.right) ? lr : isZeroNode(node.left) ? rr : `${atom(l)} - ${atom(r)}`;
        return `(1 - abs(sign(${diff})))`;
      }
      case '!=': {
        const diff = isZeroNode(node.right) ? lr : isZeroNode(node.left) ? rr : `${atom(l)} - ${atom(r)}`;
        return `abs(sign(${diff}))`;
      }
      case '<': return `clamp(0, sign(${atom(r)} - ${atom(l)}), 1)`;
      case '>': return `clamp(0, sign(${atom(l)} - ${atom(r)}), 1)`;
      case '<=': return `clamp(0, sign(${atom(r)} - ${atom(l)}) + 1, 1)`;
      case '>=': return `clamp(0, sign(${atom(l)} - ${atom(r)}) + 1, 1)`;
    }
  }
  if (node.kind === 'ternary') {
    const c = emitBoolCss(node.cond, env, boolVars, precision);
    const t = emitCssExpr(node.then, env, boolVars, precision);
    const f = emitCssExpr(node.else, env, boolVars, precision);
    if (unwrapCalc(f) === '0') return `(${atom(c)} * ${atom(t)})`;
    if (unwrapCalc(t) === '0') return `((1 - ${atom(c)}) * ${atom(f)})`;
    const fRaw = unwrapCalc(f);
    if (VAR_RE.test(fRaw) || NUM_RE.test(fRaw) || /^[a-z]+$/.test(fRaw)) {
      return `(${atom(f)} + ${atom(c)} * (${atom(t)} - ${atom(f)}))`;
    }
    return `((1 - ${atom(c)}) * ${atom(f)} + ${atom(c)} * ${atom(t)})`;
  }
  if (node.kind === 'call') {
    if (node.fn === 'select') {
      return emitCssExpr({ kind: 'ternary', cond: node.args[0], then: node.args[1], else: node.args[2] }, env, boolVars, precision);
    }
    if (node.fn === 'atan2') {
      const a0 = unwrapCalc(emitCssExpr(node.args[0], env, boolVars, precision));
      const a1 = unwrapCalc(emitCssExpr(node.args[1], env, boolVars, precision));
      return `(atan2(${a0}, ${a1}) / 1rad)`;
    }
    const args = node.args.map((a) => unwrapCalc(emitCssExpr(a, env, boolVars, precision)));
    return `${node.fn}(${args.join(', ')})`;
  }
  throw new TypeError(`gamutant/hyperblock: cannot emit AST node "${node?.kind}"`);
}

// =============================================================================
// 2. Pass 1: Trace + Mahlke Hyperblock Predication (Structured & CFG IR)
// =============================================================================

function pruneTemps(ir, maxInlineSize = 10) {
  let changed = true;
  while (changed) {
    changed = false;
    const counts = new Map();
    for (const t of ir.temps) countVarUses(t.ast, counts);
    for (const v of ir.stateVars) countVarUses(ir.updates[v], counts);
    countVarUses(ir.nextHaltedAst, counts);
    countVarUses(ir.iterDeltaAst, counts);

    for (let i = ir.temps.length - 1; i >= 0; i--) {
      const t = ir.temps[i];
      const u = counts.get(t.name) ?? 0;
      if (u === 0) {
        ir.temps.splice(i, 1);
        changed = true;
        break;
      }
      const isDirectCopy = u === 1 && (
        ir.stateVars.some((v) => ir.updates[v].kind === 'var' && ir.updates[v].name === t.name)
        || (ir.nextHaltedAst.kind === 'var' && ir.nextHaltedAst.name === t.name)
        || (ir.iterDeltaAst.kind === 'var' && ir.iterDeltaAst.name === t.name)
      );
      if (isDirectCopy || (u === 1 && astSize(t.ast) <= maxInlineSize)) {
        for (let j = i + 1; j < ir.temps.length; j++) {
          ir.temps[j].ast = simplifyAst(substAst(ir.temps[j].ast, t.name, t.ast), ir.boolVars);
        }
        for (const v of ir.stateVars) {
          ir.updates[v] = simplifyAst(substAst(ir.updates[v], t.name, t.ast), ir.boolVars);
        }
        ir.nextHaltedAst = simplifyAst(substAst(ir.nextHaltedAst, t.name, t.ast), ir.boolVars);
        ir.iterDeltaAst = simplifyAst(substAst(ir.iterDeltaAst, t.name, t.ast), ir.boolVars);
        ir.temps.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  ir.stats.tempsPerIter = ir.temps.length;
  return ir;
}

// Lower a structured loop hyperblock:
//   {
//     name?: string,
//     state: ['lo', 'hi'] | { lo: 0, hi: 1 },
//     inputs?: ['target', ...],   // read-only loop-invariant parameters
//     init?: { lo: 0, hi: 1 },
//     cond?: 'hi - lo > 1e-4',    // pre-condition; when false -> sticky HALT
//     body: [
//       { set: 'm', expr: '(lo + hi) * 0.5' },   // local temp or state write
//       { if: 'm * m < target', then: [{ set: 'lo', expr: 'm' }], else: [{ set: 'hi', expr: 'm' }] },
//       { halt: 'abs(m * m - target) < 1e-5' },  // side-exit HALT
//     ],
//     maxIter?: 12,
//   }
export function lowerColorHyperblock(program, overrideMaxIter = null) {
  if (!program || typeof program !== 'object') {
    throw new TypeError('gamutant/hyperblock: program object required');
  }
  const stateVars = Array.isArray(program.state)
    ? program.state.map((v) => ident(v, 'state var'))
    : (program.state && typeof program.state === 'object' ? Object.keys(program.state).map((v) => ident(v, 'state var')) : null);
  if (!stateVars || !stateVars.length) {
    throw new RangeError('gamutant/hyperblock: program.state must be a non-empty array or object');
  }
  const inputVars = Array.isArray(program.inputs) ? program.inputs.map((v) => ident(v, 'input var')) : [];
  const stateSet = new Set(stateVars);
  const init = {};
  for (const v of stateVars) {
    const raw = program.init?.[v] ?? (!Array.isArray(program.state) ? program.state[v] : 0);
    init[v] = typeof raw === 'number' ? raw : 0;
  }

  const temps = [];
  const boolVars = new Set(['__active', '__halted']);
  let tmpSeq = 0;
  let branchesEliminated = 0;
  let opsPerIter = 0;

  const allocTemp = (hint, ast, isBool = false) => {
    const s = simplifyAst(ast, boolVars);
    if (s.kind === 'num' || s.kind === 'var') return s;
    const name = `${hint}${tmpSeq++}`;
    temps.push({ name, ast: s, isBool });
    if (isBool) boolVars.add(name);
    return { kind: 'var', name };
  };

  const curVal = {};
  for (const v of stateVars) curVal[v] = { kind: 'var', name: v };
  for (const v of inputVars) curVal[v] = { kind: 'var', name: v };
  curVal.iter = { kind: 'var', name: 'iter' };

  const resolveAst = (raw) => {
    const ast = parseExpr(raw);
    const substAll = (n) => {
      if (!n || n.kind === 'num') return n;
      if (n.kind === 'var') return n.name in curVal ? curVal[n.name] : n;
      if (n.kind === 'un') return { kind: 'un', op: n.op, arg: substAll(n.arg) };
      if (n.kind === 'bin') return { kind: 'bin', op: n.op, left: substAll(n.left), right: substAll(n.right) };
      if (n.kind === 'ternary') return { kind: 'ternary', cond: substAll(n.cond), then: substAll(n.then), else: substAll(n.else) };
      if (n.kind === 'call') return { kind: 'call', fn: n.fn, args: n.args.map(substAll) };
      return n;
    };
    return simplifyAst(substAll(ast), boolVars);
  };

  let curActive = { kind: 'var', name: '__active' };
  const exitPreds = [];
  let headerExitPred = null;

  // Optional loop header pre-condition (`cond`): when false, side-exit before running body.
  if (program.cond !== undefined && program.cond !== null) {
    branchesEliminated++;
    const cAst = resolveAst(program.cond);
    const cRef = allocTemp('c', isBoolNode(cAst, boolVars) ? cAst : { kind: 'bin', op: '!=', left: cAst, right: { kind: 'num', value: 0 } }, true);
    headerExitPred = allocTemp('he', { kind: 'bin', op: '&&', left: curActive, right: { kind: 'un', op: '!', arg: cRef } }, true);
    exitPreds.push(headerExitPred);
    curActive = allocTemp('p', { kind: 'bin', op: '&&', left: curActive, right: cRef }, true);
  }

  // Recursive Mahlke if-conversion over structured statements under predicate `pred`.
  // Returns the updated live predicate after any internal `halt` statements.
  const lowerStmts = (stmts, pred, { localExits = null } = {}) => {
    let p = pred;
    for (const st of stmts) {
      if (!st) continue;
      if ('halt' in st) {
        branchesEliminated++;
        const hAst = resolveAst(st.halt);
        const hBool = isBoolNode(hAst, boolVars) ? hAst : { kind: 'bin', op: '!=', left: hAst, right: { kind: 'num', value: 0 } };
        const hRef = allocTemp('hc', hBool, true);
        const exitP = allocTemp('hx', { kind: 'bin', op: '&&', left: p, right: hRef }, true);
        (localExits ?? exitPreds).push(exitP);
        p = allocTemp('p', { kind: 'bin', op: '&&', left: p, right: { kind: 'un', op: '!', arg: hRef } }, true);
        continue;
      }
      if ('if' in st) {
        branchesEliminated++;
        const cAst = resolveAst(st.if);
        const cBool = isBoolNode(cAst, boolVars) ? cAst : { kind: 'bin', op: '!=', left: cAst, right: { kind: 'num', value: 0 } };
        const cRef = allocTemp('c', cBool, true);
        // Inside each branch, state writes stay predicated by outer `p` (avoiding redundant `c` factors
        // because the merge below already muxes on `cRef`), while side-exit halts use `p && c` / `p && !c`.
        const snap = { ...curVal };
        const thenExits = [];
        const thenEndP = st.then?.length ? lowerStmts(st.then, p, { branchCond: cRef, localExits: thenExits }) : p;
        const thenVals = { ...curVal };
        for (const ex of thenExits) exitPreds.push(allocTemp('hx', { kind: 'bin', op: '&&', left: ex, right: cRef }, true));

        Object.assign(curVal, snap);
        const elseExits = [];
        const notC = { kind: 'un', op: '!', arg: cRef };
        const elseEndP = st.else?.length ? lowerStmts(st.else, p, { branchCond: notC, localExits: elseExits }) : p;
        const elseVals = { ...curVal };
        for (const ex of elseExits) exitPreds.push(allocTemp('hx', { kind: 'bin', op: '&&', left: ex, right: notC }, true));

        for (const v of stateVars) {
          const tv = thenVals[v], fv = elseVals[v];
          if (astEquals(tv, fv)) {
            curVal[v] = tv;
          } else {
            const merged = simplifyAst({ kind: 'ternary', cond: cRef, then: tv, else: fv }, boolVars);
            curVal[v] = allocTemp('r', merged, isBoolNode(merged, boolVars));
          }
        }
        const allKeys = new Set([...Object.keys(thenVals), ...Object.keys(elseVals)]);
        for (const k of allKeys) {
          if (stateSet.has(k) || k === 'iter' || inputVars.includes(k)) continue;
          if (k in thenVals && k in elseVals) {
            curVal[k] = astEquals(thenVals[k], elseVals[k])
              ? thenVals[k]
              : allocTemp('m', { kind: 'ternary', cond: cRef, then: thenVals[k], else: elseVals[k] }, isBoolNode(thenVals[k], boolVars) && isBoolNode(elseVals[k], boolVars));
          } else if (k in snap) {
            curVal[k] = snap[k];
          }
        }
        p = astEquals(thenEndP, elseEndP)
          ? thenEndP
          : allocTemp('p', { kind: 'ternary', cond: cRef, then: thenEndP, else: elseEndP }, true);
        continue;
      }
      if ('set' in st) {
        opsPerIter++;
        const dst = ident(st.set, 'target var');
        const rhs = resolveAst(st.expr);
        const isBoolRhs = isBoolNode(rhs, boolVars);
        if (stateSet.has(dst)) {
          const prev = curVal[dst];
          const rhsVal = (rhs.kind === 'num' || rhs.kind === 'var') ? rhs : allocTemp('v', rhs, isBoolRhs);
          const merged = simplifyAst({ kind: 'ternary', cond: p, then: rhsVal, else: prev }, boolVars);
          curVal[dst] = allocTemp('r', merged, isBoolNode(merged, boolVars));
        } else {
          curVal[dst] = (rhs.kind === 'num' || rhs.kind === 'var') ? rhs : allocTemp('t', rhs, isBoolRhs);
        }
        continue;
      }
      throw new TypeError(`gamutant/hyperblock: unknown statement ${JSON.stringify(st)}`);
    }
    return p;
  };

  lowerStmts(program.body ?? [], curActive);

  let didExitAst = { kind: 'num', value: 0 };
  for (const ep of exitPreds) {
    didExitAst = simplifyAst({ kind: 'bin', op: '||', left: didExitAst, right: ep }, boolVars);
  }
  const nextHaltedAst = simplifyAst({ kind: 'bin', op: '||', left: { kind: 'var', name: '__halted' }, right: didExitAst }, boolVars);
  const iterDeltaAst = headerExitPred
    ? simplifyAst({ kind: 'bin', op: '&&', left: { kind: 'var', name: '__active' }, right: { kind: 'un', op: '!', arg: headerExitPred } }, boolVars)
    : { kind: 'var', name: '__active' };

  const usedVars = new Set();
  for (const t of temps) collectAstVars(t.ast, usedVars);
  for (const v of stateVars) collectAstVars(curVal[v], usedVars);
  collectAstVars(nextHaltedAst, usedVars);

  const updates = {};
  for (const v of stateVars) updates[v] = curVal[v];

  return pruneTemps({
    kind: 'float-hyperblock',
    name: program.name || 'chb',
    stateVars,
    inputVars,
    init,
    maxIter: overrideMaxIter ?? program.maxIter ?? 8,
    temps,
    boolVars,
    updates,
    nextHaltedAst,
    iterDeltaAst,
    readsIter: usedVars.has('iter'),
    stats: { branchesEliminated, opsPerIter, tempsPerIter: temps.length },
  });
}

// =============================================================================
// 3. Exact JS Oracle for Float & 3-Lane <color> Hyperblocks
// =============================================================================

export function simColorHyperblock(program, {
  init = null,
  inputs = null,
  unroll = null,
  f32 = false,
} = {}) {
  const ir = program?.kind === 'float-hyperblock' ? program : lowerColorHyperblock(program);
  const q = f32 ? Math.fround : (x) => x;
  const state = {};
  for (const v of ir.stateVars) state[v] = q(init?.[v] ?? ir.init[v] ?? 0);
  const inv = {};
  for (const v of ir.inputVars) inv[v] = q(inputs?.[v] ?? 0);

  let halted = 0;
  let iter = 0;
  const K = unroll ?? ir.maxIter ?? 8;
  for (let k = 0; k < K; k++) {
    const env = { ...inv, ...state, iter, __halted: halted, __active: 1 - halted };
    for (const t of ir.temps) env[t.name] = q(evalAst(t.ast, env));
    const nextState = {};
    for (const v of ir.stateVars) nextState[v] = q(evalAst(ir.updates[v], env));
    const nextH = evalAst(ir.nextHaltedAst, env) ? 1 : 0;
    const dIt = evalAst(ir.iterDeltaAst, env) ? 1 : 0;
    for (const v of ir.stateVars) state[v] = nextState[v];
    halted = nextH;
    iter += dIt;
  }
  return { state, halted, iter };
}

// =============================================================================
// 4. Pass 2A: Single-Element 0-Frame Scalar <number> Hyperblock Compiler
// =============================================================================

export function compileFloatHyperblock(program, {
  stem = 'fhb',
  selector = `.${stem}`,
  unroll = null,
  precision = 9,
  trackIter = false,
  inputProps = null,     // { [inputVar]: 'var(--in-target, 0)' }
  initProps = null,      // { [stateVar]: 'var(--in-lo, 0)' }
  outputBindings = null, // { '--out-x': 'x' } or ({ state, halted, iter }) => ['--out: ...;']
  chromeEarlyExit = false,
  fastSteps = 1,
} = {}) {
  ident(stem, 'stem');
  const ir = program?.kind === 'float-hyperblock' ? program : lowerColorHyperblock(program);
  const K = unroll ?? ir.maxIter ?? 8;
  if (!Number.isInteger(K) || K < 1 || K > 256) {
    throw new RangeError(`gamutant/hyperblock: unroll must be 1..256 (got ${K})`);
  }
  const estProps = K * (ir.stateVars.length + ir.temps.length + 1 + (trackIter || ir.readsIter ? 1 : 0));
  if (estProps > 3950) {
    throw new RangeError(`gamutant/hyperblock: single-element unroll=${K} needs ~${estProps} properties (> 3950 safe cap)`);
  }

  const p = (s) => `--${stem}-${s}`;
  const v = (s) => `var(${p(s)})`;
  const props = [];
  const baseDecls = [];
  const ifDecls = [];

  // Input & seed bindings
  const invEnv = {};
  for (const iv of ir.inputVars) {
    const prop = p(`in-${iv}`);
    props.push(regProp(prop, '<number>', 0, false));
    baseDecls.push(`${prop}: ${inputProps?.[iv] ?? '0'};`);
    invEnv[iv] = `var(${prop})`;
  }
  for (const sv of ir.stateVars) {
    const prop = p(`s0-${sv}`);
    props.push(regProp(prop, '<number>', fmtNum(ir.init[sv], precision), false));
    baseDecls.push(`${prop}: ${initProps?.[sv] ?? fmtNum(ir.init[sv], precision)};`);
  }
  props.push(regProp(p('s0-h'), '<number>', 0, false));
  baseDecls.push(`${p('s0-h')}: 0;`);
  if (trackIter || ir.readsIter) {
    props.push(regProp(p('s0-it'), '<number>', 0, false));
    baseDecls.push(`${p('s0-it')}: 0;`);
  }

  const emitStepBody = (s, useIf) => {
    const prev = (name) => v(`s${s}-${name}`);
    const cur = (name) => p(`s${s + 1}-${name}`);
    const curV = (name) => v(`s${s + 1}-${name}`);
    const env = { ...invEnv, __halted: prev('h'), __active: `(1 - ${prev('h')})` };
    if (ir.readsIter) env.iter = prev('it');
    for (const sv of ir.stateVars) env[sv] = prev(sv);

    const guard = useIf && chromeEarlyExit && s >= fastSteps;
    const hCond = `style(${p(`s${s}-h`)}: 1)`;
    const wrap = (val, skipVal) => (guard ? `if(${hCond}: ${skipVal}; else: ${val})` : val);

    const out = [];
    for (const t of ir.temps) {
      const tn = `t-${t.name}`;
      if (!useIf) props.push(regProp(cur(tn), '<number>', 0, false));
      const expr = toCssCalc(emitCssExpr(t.ast, env, ir.boolVars, precision));
      out.push(`${cur(tn)}: ${wrap(expr, '0')};`);
      env[t.name] = curV(tn);
    }
    for (const sv of ir.stateVars) {
      if (!useIf) props.push(regProp(cur(sv), '<number>', 0, false));
      const expr = toCssCalc(emitCssExpr(ir.updates[sv], env, ir.boolVars, precision));
      out.push(`${cur(sv)}: ${wrap(expr, prev(sv))};`);
    }
    if (!useIf) props.push(regProp(cur('h'), '<number>', 0, false));
    const hExpr = toCssCalc(emitCssExpr(ir.nextHaltedAst, env, ir.boolVars, precision));
    out.push(`${cur('h')}: ${wrap(hExpr, '1')};`);

    if (trackIter || ir.readsIter) {
      if (!useIf) props.push(regProp(cur('it'), '<number>', 0, false));
      const dIt = emitCssExpr(ir.iterDeltaAst, env, ir.boolVars, precision);
      const itExpr = toCssCalc(`(${prev('it')} + ${atom(dIt)})`);
      out.push(`${cur('it')}: ${wrap(itExpr, prev('it'))};`);
    }
    return out;
  };

  for (let s = 0; s < K; s++) {
    const stepBase = emitStepBody(s, false);
    if (chromeEarlyExit && s >= fastSteps) {
      ifDecls.push(...emitStepBody(s, true));
    }
    baseDecls.push(...stepBase);
  }

  const finalState = Object.fromEntries(ir.stateVars.map((sv) => [sv, v(`s${K}-${sv}`)]));
  const finalHalted = v(`s${K}-h`);
  const finalIter = (trackIter || ir.readsIter) ? v(`s${K}-it`) : null;

  const extraOut = [];
  if (typeof outputBindings === 'function') {
    extraOut.push(...outputBindings({ state: finalState, halted: finalHalted, iter: finalIter }));
  } else if (outputBindings && typeof outputBindings === 'object') {
    for (const [prop, srcName] of Object.entries(outputBindings)) {
      const ref = srcName === 'halted' ? finalHalted : srcName === 'iter' ? finalIter : finalState[srcName];
      if (!ref) throw new ReferenceError(`gamutant/hyperblock: unknown output binding "${srcName}"`);
      extraOut.push(`${prop}: ${ref};`);
    }
  }

  const rules = [
    ...props,
    chromeEarlyExit && ifDecls.length
      ? `${selector} {\n  ${baseDecls.filter((d) => !ifDecls.some((id) => id.split(':')[0] === d.split(':')[0])).concat(extraOut).join('\n  ')}\n}\n@supports not ${IF_SUPPORTS.slice(10)} { ${selector} {\n  ${baseDecls.filter((d) => ifDecls.some((id) => id.split(':')[0] === d.split(':')[0])).join('\n  ')}\n} }\n${IF_SUPPORTS} { ${selector} {\n  ${ifDecls.join('\n  ')}\n} }`
      : `${selector} {\n  ${[...baseDecls, ...extraOut].join('\n  ')}\n}`,
  ];

  return {
    ir,
    unroll: K,
    props,
    baseDecls,
    ifDecls,
    state: finalState,
    halted: finalHalted,
    iter: finalIter,
    css: rules.join('\n'),
  };
}

// =============================================================================
// 5. Pass 2B: Single-Element 0-Frame 4-Lane <color> SIMD Hyperblock Compiler
// =============================================================================
//
// Compiles a 1-to-3-variable float hyperblock directly onto ONE registered `<color>`
// per iteration in an unbounded float32 space (`srgb-linear` or `xyz-d65`):
//   - 4-lane mode (`alphaPredicate = true`, default when stateVars.length === 3):
//     All 3 unclamped IEEE float32 channels `(r, g, b)` / `(x, y, z)` hold state
//     variables while hardware-clamped `[0, 1]` `alpha` carries the exact `{0, 1}`
//     sticky-active predicate (`1 - halted`). Exact across Chrome 158, WebKit 26.4,

//     Q4 8-bit alpha keeps 0 and 1 exact), with 0 `color-mix()` inside the loop body
//     and O(1) token growth per iteration.
//   - 3-lane mode (`alphaPredicate = false`, default for 1..2 state vars):
//     Packs `(v0, v1, halted)` into lanes 0..2 with `/ 1` alpha.


// Four to six live values span two Cartesian colors. Alpha in the first register
// encodes the sticky halt (0.5 active, 1 halted). Projecting operands as opaque
// colors with missing channels gathers them without premultiplication or loss of
// negative values. A shared subexpression is evaluated once per step.
function compilePairedColorHyperblock(ir, { stem, selector, space, K, precision, seedExpr, inputProps, outputProp, outputExpr }) {
  if (ir.stateVars.length > 6 || space === 'oklab' || space === 'oklch')
    throw new RangeError('paired registers require 4..6 state variables and a Cartesian RGB or XYZ space');
  const kw = SPACE_CHANNELS[space];
  const props = [], decls = [];
  function bind(suffix, expression) {
    const name = `--${stem}-${suffix}`;
    props.push(regProp(name, '<color>', 'transparent', false));
    decls.push(`${name}: ${expression};`);
    return `var(${name})`;
  }
  const literal = (values) => `color(${space} ${values.join(' ')})`;
  const relative = (src, channels, alpha = '1') => `color(from ${src} ${space} ${channels.join(' ')} / ${alpha})`;
  const scalar = (s) => literal([s, '0', '0']);
  const project = (src, from, to = 0) => relative(src, kw.map((_, i) => i === to ? from : 'none'));
  const gather = (xs) => xs.reduce((a, b) => `color-mix(in ${space}, ${a}, ${b})`);
  const suffix = ['a', 'b'];
  const invariants = new Map(ir.inputVars.map((key) => [key, scalar(inputProps?.[key] ?? '0')]));
  let pair = suffix.map((name, i) => {
    const fallback = literal(kw.map((_, j) => fmtNum(ir.init[ir.stateVars[3 * i + j]] ?? 0, precision)));
    const seed = typeof seedExpr === 'object' ? seedExpr?.[name] : (i === 0 ? seedExpr : null);
    return bind('s0-' + name, relative(seed ?? fallback, kw, i === 0 ? '0.5' : '1'));
  });
  const tempByName = new Map(ir.temps.map((t) => [t.name, t.ast]));
  for (let step = 0; step < K; step++) {
    const cache = new Map();
    const variables = new Map(invariants);
    for (const [i, name] of ir.stateVars.entries()) variables.set(name, project(pair[Math.floor(i / 3)], kw[i % 3]));
    variables.set('__halted', relative(pair[0], ['max(0, sign(alpha - 0.75))', '0', '0']));
    variables.set('__active', relative(pair[0], ['max(0, sign(0.75 - alpha))', '0', '0']));
    // Active iterations are consecutive. Once a halt occurs the lowered IR
    // predicates all further writes, including any expression that reads iter.
    variables.set('iter', scalar(step));
    function value(ast) {
      if (ast.kind === 'num') return scalar(fmtNum(ast.value, precision));
      if (ast.kind === 'var') {
        if (!variables.has(ast.name)) {
          if (!tempByName.has(ast.name)) throw new ReferenceError('unknown paired-register variable ' + ast.name);
          variables.set(ast.name, value(tempByName.get(ast.name)));
        }
        return variables.get(ast.name);
      }
      const key = JSON.stringify(ast);
      if (cache.has(key)) return cache.get(key);
      let args, local;
      const placeholder = kw.map((name) => ({ kind: 'var', name }));
      if (ast.kind === 'un') { args = [ast.arg]; local = { ...ast, arg: placeholder[0] }; }
      else if (ast.kind === 'bin') { args = [ast.left, ast.right]; local = { ...ast, left: placeholder[0], right: placeholder[1] }; }
      else if (ast.kind === 'ternary') {
        args = [ast.cond, ast.then, ast.else];
        local = { ...ast, cond: placeholder[0], then: placeholder[1], else: placeholder[2] };
      } else {
        args = [...ast.args];
        if (args.length > 3) {
          if (!['min', 'max', 'hypot'].includes(ast.fn)) throw new RangeError('too many arguments for ' + ast.fn);
          while (args.length > 3) args.splice(0, 3, { ...ast, args: args.slice(0, 3) });
        }
        local = { ...ast, args: placeholder.slice(0, args.length) };
      }
      const operands = gather(args.map((arg, i) => project(value(arg), kw[0], i)));
      const bools = new Set(kw.filter((_, i) => isBoolNode(args[i], ir.boolVars)));
      const env = Object.fromEntries(kw.map((c) => [c, c]));
      const result = toCssCalc(emitCssExpr(local, env, bools, precision));
      const saved = bind(`d${step}-${cache.size}`, relative(operands, [result, '0', '0']));
      cache.set(key, saved);
      return saved;
    }
    const halt = value(ir.nextHaltedAst);
    const flag = relative(halt, ['none', 'none', 'none'], `calc(0.5 + 0.5 * ${kw[0]})`);
    pair = suffix.map((name, group) => {
      const pieces = kw.map((_, lane) => {
        const state = ir.stateVars[group * 3 + lane];
        return project(state ? value(ir.updates[state]) : scalar(0), kw[0], lane);
      });
      const channels = gather(pieces);
      const s = group === 0 ? gather([relative(channels, kw, 'none'), flag]) : relative(channels, kw);
      return bind(`s${step + 1}-${name}`, s);
    });
  }
  const lastPair = pair.map((reg) => relative(reg, kw));
  const last = lastPair[0];
  if (outputProp) decls.push(`${outputProp}: ${typeof outputExpr === 'function' ? outputExpr(last, kw, lastPair[1]) : outputExpr ?? last};`);
  return { ir, space, paired: true, unroll: K, props, baseDecls: decls, last, lastPair,
    css: [...props, `${selector} {\n  ${decls.join('\n  ')}\n}`].join('\n') };
}

export function compileColorHyperblock(program, {
  stem = 'chb',
  selector = `.${stem}`,
  space = 'xyz-d65',
  unroll = null,
  precision = 9,
  alphaPredicate = null, // true: 4-lane (v0, v1, v2 / active); false: 3-lane (v0, v1, halted / 1)
  seedExpr = null,       // initial <color> expression holding (v0, v1, v2 / 1) or (v0, v1, 0 / 1) in `space`
  inputProps = null,     // { [inputVar]: 'var(--in-k, 0)' } (scalar <number> invariants)
  outputProp = '--gamut-out',
  outputExpr = null,     // (lastVar, kw) => CSS <color> expression; defaults to lastVar
  chromeEarlyExit = false,
  fastSteps = 1,
} = {}) {
  ident(stem, 'stem');
  const kw = SPACE_CHANNELS[space];
  if (!kw) throw new RangeError(`gamutant/hyperblock: unsupported color space "${space}"`);
  const ir = program?.kind === 'float-hyperblock' ? program : lowerColorHyperblock(program);
  const K = unroll ?? ir.maxIter ?? 8;
  if (!Number.isInteger(K) || K < 1 || K > 256) throw new RangeError(`gamutant/hyperblock: unroll must be 1..256 (got ${K})`);
  if (ir.stateVars.length > 3) return compilePairedColorHyperblock(ir, {
    stem, selector, space, K, precision, seedExpr, inputProps, outputProp, outputExpr,
  });
  const useAlpha = alphaPredicate ?? (ir.stateVars.length === 3);
  const maxVars = useAlpha ? 3 : 2;
  if (ir.stateVars.length > maxVars) {
    throw new RangeError(`gamutant/hyperblock: ${useAlpha ? '4-lane alpha-predicate' : '3-lane'} <color> mode supports 1..${maxVars} state vars (got ${ir.stateVars.length}: ${ir.stateVars.join(', ')})`);
  }
  const p = (s) => `--${stem}-${s}`;
  const v = (s) => `var(${p(s)})`;
  const props = [];
  const baseDecls = [];
  const guardedBase = [];
  const guardedIf = [];

  const invEnv = {};
  for (const iv of ir.inputVars) {
    const prop = p(`in-${iv}`);
    props.push(regProp(prop, '<number>', 0, false));
    baseDecls.push(`${prop}: ${inputProps?.[iv] ?? '0'};`);
    invEnv[iv] = `var(${prop})`;
  }

  const substAllTemps = (ast) => {
    let cur = ast;
    for (let i = ir.temps.length - 1; i >= 0; i--) {
      cur = simplifyAst(substAst(cur, ir.temps[i].name, ir.temps[i].ast), ir.boolVars);
    }
    return cur;
  };
  const stepUpdates = {};
  for (const sv of ir.stateVars) stepUpdates[sv] = substAllTemps(ir.updates[sv]);
  const stepHalt = substAllTemps(ir.nextHaltedAst);

  // Channel mapping inside `color(from var(--stem-s{k}) <space> ... / <alpha>)`:
  //   4-lane (useAlpha): kw[0..2] = stateVars[0..2], alpha = active (1 - halted) in {0, 1}
  //   3-lane (!useAlpha): kw[0..1] = stateVars[0..1], kw[2] = halted in {0, 1}, alpha = 1
  const chEnv = {
    ...invEnv,
    [ir.stateVars[0]]: kw[0],
    ...(ir.stateVars[1] ? { [ir.stateVars[1]]: kw[1] } : {}),
    ...(useAlpha && ir.stateVars[2] ? { [ir.stateVars[2]]: kw[2] } : {}),
    __halted: useAlpha ? '(1 - alpha)' : kw[2],
    __active: useAlpha ? 'alpha' : `(1 - ${kw[2]})`,
  };

  const fnPrefix = (src) => (space === 'oklab' || space === 'oklch' ? `${space}(from ${src}` : `color(from ${src} ${space}`);
  const colorLit = (c0, c1, c2, a = 1) => (space === 'oklab' || space === 'oklch'
    ? (a === 1 ? `${space}(${c0} ${c1} ${c2})` : `${space}(${c0} ${c1} ${c2} / ${a})`)
    : (a === 1 ? `color(${space} ${c0} ${c1} ${c2})` : `color(${space} ${c0} ${c1} ${c2} / ${a})`));

  const c0Expr = toCssCalc(emitCssExpr(stepUpdates[ir.stateVars[0]], chEnv, ir.boolVars, precision));
  const c1Expr = ir.stateVars[1]
    ? toCssCalc(emitCssExpr(stepUpdates[ir.stateVars[1]], chEnv, ir.boolVars, precision))
    : '0';
  const c2Expr = useAlpha
    ? (ir.stateVars[2] ? toCssCalc(emitCssExpr(stepUpdates[ir.stateVars[2]], chEnv, ir.boolVars, precision)) : '0')
    : toCssCalc(emitCssExpr(stepHalt, chEnv, ir.boolVars, precision));
  const alphaExpr = useAlpha
    ? toCssCalc(`(1 - ${atom(emitCssExpr(stepHalt, chEnv, ir.boolVars, precision))})`)
    : '1';

  // Initial state register s0
  props.push(regProp(p('s0'), '<color>', 'transparent', false));
  const init0 = fmtNum(ir.init[ir.stateVars[0]] ?? 0, precision);
  const init1 = ir.stateVars[1] ? fmtNum(ir.init[ir.stateVars[1]] ?? 0, precision) : '0';
  const init2 = useAlpha && ir.stateVars[2] ? fmtNum(ir.init[ir.stateVars[2]] ?? 0, precision) : '0';
  baseDecls.push(`${p('s0')}: ${seedExpr ?? colorLit(init0, init1, init2, 1)};`);

  // Same-element registered <color> chain s1 .. sK
  const haltLit = colorLit(1, 0, 0, 1);
  const haltChannel = useAlpha ? 'calc(1 - alpha)' : kw[2];
  for (let s = 0; s < K; s++) {
    const prevV = v(`s${s}`);
    const curP = p(`s${s + 1}`);
    props.push(regProp(curP, '<color>', 'transparent', false));
    const stepExpr = `${fnPrefix(prevV)} ${c0Expr} ${c1Expr} ${c2Expr} / ${alphaExpr})`;
    if (chromeEarlyExit && s >= fastSteps) {
      const flagP = p(`h${s}`);
      props.push(regProp(flagP, '<color>', 'transparent', false));
      // Extract 1-bit sticky halted flag into exact color(<space> 1 0 0) vs color(<space> 0 0 0) for Chrome if()
      guardedIf.push(`${flagP}: ${fnPrefix(prevV)} ${haltChannel} 0 0 / 1);`);
      guardedIf.push(`${curP}: if(style(${flagP}: ${haltLit}): ${prevV}; else: ${stepExpr});`);
      guardedBase.push(`${curP}: ${stepExpr};`);
    } else {
      baseDecls.push(`${curP}: ${stepExpr};`);
    }
  }

  const lastVar = v(`s${K}`);
  const outVal = typeof outputExpr === 'function' ? outputExpr(lastVar, kw) : (outputExpr ?? lastVar);
  const outDecl = outputProp ? `${outputProp}: ${outVal};` : null;

  const rules = [
    ...props,
    `${selector} {\n  ${[...baseDecls, ...(outDecl ? [outDecl] : [])].join('\n  ')}\n}`,
  ];
  if (guardedBase.length) {
    rules.push(`${NOT_IF_SUPPORTS} { ${selector} {\n  ${guardedBase.join('\n  ')}\n} }`);
    rules.push(`${IF_SUPPORTS} { ${selector} {\n  ${guardedIf.join('\n  ')}\n} }`);
  }

  return {
    ir,
    space,
    alphaPredicate: useAlpha,
    unroll: K,
    props,
    baseDecls,
    guardedBase,
    guardedIf,
    last: lastVar,
    css: rules.join('\n'),
  };
}

// =============================================================================
// 6. Pass 2C: Multi-Space Color Stage Hyperblock Emitter (for shipped gamutant parts)
// =============================================================================
//
// Lowers an explicit multi-space color iteration sequence onto registered <color>
// registers with optional sticky-halt flags and Chrome if() early-exit tail skipping.

// @function generators.

export function compileStageHyperblock({
  prefix,
  initial,               // initial state expression (e.g. 'var(--gamut--mt-st0)')
  steps,                 // array of { name, expr(prevState, k), haltExpr?(curState, k), skipVal?, earlyExit?: boolean }
  baseSkip = null,       // optional outer Chrome if() condition (e.g. 'not style(--gamut--mt-ok: color(srgb 0 0 0))')
  flagSpace = 'srgb',    // color space for 1-bit sticky halt flag registers
  hoist = false,         // when true, hoist identical base/if step expressions into unregistered -t templates
} = {}) {
  const regs = [];
  const tplDecls = [];
  const baseDecls = [];
  const ifDecls = [];
  const haltLit = flagSpace === 'oklab' || flagSpace === 'oklch'
    ? `${flagSpace}(1 0 0)`
    : `color(${flagSpace} 1 0 0)`;

  let state = initial;
  let activeSkip = baseSkip;

  for (let k = 0; k < steps.length; k++) {
    const st = steps[k];
    const prop = `${prefix}${st.name}`;
    const val = typeof st.expr === 'function' ? st.expr(state, k) : st.expr;
    const ifVal = st.ifExpr ? (typeof st.ifExpr === 'function' ? st.ifExpr(state, k) : st.ifExpr) : val;
    const skipVal = st.skipVal ?? (activeSkip === baseSkip ? 'black' : state);
    if (st.register !== false) {
      regs.push(prop);
      if (hoist && activeSkip && !st.ifExpr) {
        tplDecls.push(`${prop}-t: ${val};`);
        baseDecls.push(`${prop}: var(${prop}-t);`);
        ifDecls.push(`${prop}: if(${activeSkip}: ${skipVal}; else: var(${prop}-t));`);
      } else {
        baseDecls.push(`${prop}: ${val};`);
        ifDecls.push(activeSkip ? `${prop}: if(${activeSkip}: ${skipVal}; else: ${ifVal});` : `${prop}: ${ifVal};`);
      }
      state = `var(${prop})`;
    } else {
      state = val;
    }

    if (st.haltExpr) {
      const flagProp = `${prefix}${st.haltName ?? `h${k + 1}`}`;
      regs.push(flagProp);
      const hVal = typeof st.haltExpr === 'function' ? st.haltExpr(state, k) : st.haltExpr;
      // When haltSkipSafe is true, hVal already evaluates to haltLit under activeSkip (e.g. skipVal is black -> r=0).
      ifDecls.push(activeSkip && !st.haltSkipSafe ? `${flagProp}: if(${activeSkip}: ${haltLit}; else: ${hVal});` : `${flagProp}: ${hVal};`);
      activeSkip = `style(${flagProp}: ${haltLit})`;
    }
  }

  return { regs, tplDecls, baseDecls, ifDecls, last: state, activeSkip, haltLit };
}
