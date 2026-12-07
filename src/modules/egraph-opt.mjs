// Equality saturation for finite, defined color arithmetic. Importing a colorProgram makes
// its six-decimal stores explicit. Reassociation across one of those stores changes ties in
// the constrained solvers. Unallocated arithmetic and affine color stages use real identities.
// Willsey et al., POPL 2021, https://doi.org/10.1145/3434304
// SPDX-License-Identifier: MIT
import { colorProgram, evaluator, emitColorOptimizer } from './autodiff-color.mjs';
import { sheetStats } from './active-set-gma.mjs';
import { SPACE_CHANNELS, stageColor } from './ir.mjs';

// Minimal standalone union-find + hashcons + deferred congruence rebuild (Willsey et al., POPL 2021).
class CongruenceGraph {
  constructor() { this.parent = []; this.classes = new Map(); this.hashcons = new Map(); this.worklist = []; this.nodeCount = 0; }
  find(id) {
    let r = id;
    while (this.parent[r] !== r) r = this.parent[r];
    for (let c = id; c !== r;) { const n = this.parent[c]; this.parent[c] = r; c = n; }
    return r;
  }
  _key(n) { return n.op === 'num' ? `n:${n.val}` : n.op === 'var' ? `v:${n.name}` : `${n.op}(${n.args.join(',')})`; }
  addEnode(enode) {
    const c = this._canon(enode), key = this._key(c), hit = this.hashcons.get(key);
    if (hit !== undefined) return this.find(hit);
    const id = this.parent.length;
    this.parent.push(id);
    this.classes.set(id, { id, nodes: new Map([[key, c]]), constVal: this._evalConst(c) });
    this.hashcons.set(key, id);
    this.nodeCount++;
    return id;
  }
  union(a, b) {
    let ra = this.find(a), rb = this.find(b);
    if (ra === rb) return ra;
    if (this.classes.get(ra).nodes.size < this.classes.get(rb).nodes.size) [ra, rb] = [rb, ra];
    const keep = this.classes.get(ra), drop = this.classes.get(rb);
    this.parent[rb] = ra;
    for (const [k, nd] of drop.nodes) keep.nodes.set(k, nd);
    if (keep.constVal == null && drop.constVal != null) keep.constVal = drop.constVal;
    this.classes.delete(rb);
    this.worklist.push(ra);
    return ra;
  }
  rebuild() {
    while (this.worklist.length) {
      this.worklist.length = 0;
      const merges = [], newHash = new Map();
      for (const [cid, cls] of this.classes) {
        const nextNodes = new Map();
        for (const nd of cls.nodes.values()) {
          const c = this._canon(nd), k = this._key(c);
          nextNodes.set(k, c);
          const prev = newHash.get(k);
          if (prev !== undefined && this.find(prev) !== this.find(cid)) merges.push([prev, cid]);
          else newHash.set(k, cid);
          if (cls.constVal == null) { const cv = this._evalConst(c); if (cv != null) cls.constVal = cv; }
        }
        cls.nodes = nextNodes;
      }
      this.hashcons = newHash;
      for (const [a, b] of merges) this.union(a, b);
    }
    let added = false;
    for (const [cid, cls] of this.classes) {
      if (cls.constVal != null && !cls.nodes.has(`n:${cls.constVal}`)) {
        this.union(cid, this.addEnode({ op: 'num', val: cls.constVal }));
        added = true;
      }
    }
    if (added) this.rebuild();
  }
}

const MATH_FUNCS = new Set(['calc', 'min', 'max', 'clamp', 'abs', 'sqrt', 'cbrt', 'pow', 'log', 'log2', 'sign', 'mod', 'rem', 'round', 'hypot', 'progress']);
const ROUND_STRATS = new Set(['nearest', 'up', 'down', 'to-zero']);
export function parseCssExpr(src) {
  const s = src.trim(), toks = [];
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (s.startsWith('var(', i)) {
      let d = 1, j = i + 4;
      while (j < s.length && d > 0) { if (s[j] === '(') d++; else if (s[j] === ')') d--; j++; }
      if (d !== 0) throw new SyntaxError(`egraph: unclosed var( at ${i} in "${src}"`);
      toks.push({ t: 'var', v: s.slice(i, j) }); i = j; continue;
    }
    const nm = s.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i);
    if (nm) {
      const end = i + nm[0].length;
      if (s[end] && (s[end] === '%' || /[a-zA-Z_]/.test(s[end]))) throw new SyntaxError(`egraph: unsupported unit in "${src}"`);
      toks.push({ t: 'num', v: Number(nm[0]) }); i = end; continue;
    }
    const id = s.slice(i).match(/^[a-zA-Z_][\w-]*/);
    if (id) { toks.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    if ('+-*/(),'.includes(ch)) { toks.push({ t: ch, v: ch }); i++; continue; }
    throw new SyntaxError(`egraph: unexpected char "${ch}" at ${i} in "${src}"`);
  }
  let pos = 0;
  const peek = () => toks[pos];
  const eat = (t) => { const tk = toks[pos]; if (!tk || (t && tk.t !== t)) throw new SyntaxError(`egraph: expected ${t}, got ${tk?.v ?? 'EOF'}`); pos++; return tk; };
  const parseAdd = () => {
    let l = parseMul();
    while (peek() && (peek().t === '+' || peek().t === '-')) l = { op: eat().t === '+' ? 'add' : 'sub', args: [l, parseMul()] };
    return l;
  };
  const parseMul = () => {
    let l = parseUnary();
    while (peek() && (peek().t === '*' || peek().t === '/')) l = { op: eat().t === '*' ? 'mul' : 'div', args: [l, parseUnary()] };
    return l;
  };
  const parseUnary = () => {
    if (peek()?.t === '-') { eat('-'); const x = parseUnary(); return x.op === 'num' ? { op: 'num', val: -x.val } : { op: 'neg', args: [x] }; }
    if (peek()?.t === '+') { eat('+'); return parseUnary(); }
    const tk = peek();
    if (!tk) throw new SyntaxError(`egraph: unexpected EOF in "${src}"`);
    if (tk.t === 'num') { eat(); return { op: 'num', val: tk.v }; }
    if (tk.t === 'var') { eat(); return { op: 'var', name: tk.v }; }
    if (tk.t === '(') { eat('('); const e = parseAdd(); eat(')'); return e; }
    if (tk.t === 'id') {
      const rawName = eat('id').v, name = rawName.toLowerCase();
      if (peek()?.t === '(') {
        eat('(');
        let strat = null;
        if (name === 'round' && peek()?.t === 'id' && ROUND_STRATS.has(peek().v.toLowerCase()) && toks[pos + 1]?.t === ',') {
          strat = eat('id').v.toLowerCase(); eat(',');
        }
        const args = [];
        if (peek()?.t !== ')') { args.push(parseAdd()); while (peek()?.t === ',') { eat(','); args.push(parseAdd()); } }
        eat(')');
        if (name === 'round') return { op: `round-${strat ?? 'nearest'}`, args };
        if (name === 'calc' && args.length === 1) return args[0];
        if (!MATH_FUNCS.has(name)) throw new SyntaxError(`egraph: unknown function "${rawName}"`);
        return { op: name, args };
      }
      return { op: 'var', name: rawName };
    }
    throw new SyntaxError(`egraph: unexpected token "${tk.v}" in "${src}"`);
  };
  const ast = parseAdd();
  if (pos !== toks.length) throw new SyntaxError(`egraph: trailing token "${toks[pos].v}" in "${src}"`);
  return ast;
}

export function parseRelativeColor(expr) {
  const s = expr.trim(), m = /^(color|oklab|oklch)\(\s*from\s+/i.exec(s);
  if (!m) return null;
  let d = 0, close = -1;
  for (let i = s.indexOf('('); i < s.length; i++) {
    if (s[i] === '(') d++; else if (s[i] === ')') { d--; if (d === 0) { close = i; break; } }
  }
  if (close !== s.length - 1) return null;
  const fn = m[1].toLowerCase(), inner = s.slice(m[0].length, -1).trim();
  let slash = -1; d = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') d++; else if (inner[i] === ')') d--; else if (d === 0 && inner[i] === '/') { slash = i; break; }
  }
  const head = (slash >= 0 ? inner.slice(0, slash) : inner).trim(), alpha = slash >= 0 ? inner.slice(slash + 1).trim() : null;
  const toks = []; let start = -1; d = 0;
  for (let i = 0; i < head.length; i++) {
    const c = head[i];
    if (c === '(') { if (start < 0) start = i; d++; }
    else if (c === ')') d--;
    else if (d === 0 && /\s/.test(c)) { if (start >= 0) { toks.push(head.slice(start, i)); start = -1; } }
    else if (start < 0) start = i;
  }
  if (start >= 0) toks.push(head.slice(start));
  if (fn === 'color') {
    if (toks.length !== 5 || toks[1].startsWith('var(')) return null;
    return { fn, origin: toks[0], space: toks[1].toLowerCase(), channels: toks.slice(2), alpha };
  }
  if (toks.length !== 4) return null;
  return { fn, origin: toks[0], space: fn, channels: toks.slice(1), alpha };
}

const num = 'num';
const arithmetic = {
  add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b, div: (a, b) => a / b,
  min: Math.min, max: Math.max, abs: Math.abs, sign: Math.sign, pow: Math.pow,
  sqrt: Math.sqrt, cbrt: Math.cbrt, log: Math.log, pick: (p, a, b) => p ? a : b,
};
const identitySpaces = new Set(['xyz-d65', 'xyz-d50', 'srgb-linear', 'display-p3-linear', 'srgb', 'display-p3']);
const budgetReached = Symbol('node budget');

export const cssCost = ({ gathers = 0, registers = 0, ops = 0 }) => 10 * gathers + 3 * registers + ops;
const nodeCost = n => cssCost({
  gathers: Number(n.op === 'gather'), registers: Number(n.op === 'store'),
  ops: n.op === 'pick' ? 4 : n.op === 'cbrt' ? 4 : n.op === 'pow' ? 3 : Number(n.args.length > 0 && !['store', 'gather'].includes(n.op)),
});

// The shared union-find, hashcons and deferred rebuild maintain congruence. Payloads distinguish
// color channels. Extraction visits shared e-classes once even for thousands of dependent roots.
export class EGraph extends CongruenceGraph {
  _canon(n) {
    if (n.op === num) return { op: num, args: [], val: n.val };
    if (n.op === 'var') return { op: 'var', args: [], name: n.name };
    return { op: n.op, args: n.args.map(id => this.find(id)), data: n.data };
  }

  _key(n) {
    if (n.op === 'channel') return JSON.stringify([n.op, n.data.name, n.data.i, n.data.sourceSpace]);
    if (n.data !== undefined) return JSON.stringify([n.op, n.args, n.data]);
    return super._key(n);
  }

  // Constant admission goes through the same node budget as every other rewrite.
  _evalConst(n) { return n.op === num ? n.val : null; }

  add(op, args = [], data) {
    if (op === num && !Number.isFinite(data)) throw new RangeError('Expected a finite literal');
    const n = op === num ? { op, val: data } : op === 'var' ? { op, name: data } : { op, args, data };
    if (this.nodeCount >= this.limit && !this.hashcons.has(this._key(this._canon(n)))) throw budgetReached;
    return this.addEnode(n);
  }

  nodes(id) { return this.classes.get(this.find(id)).nodes.values(); }
  literal(id) { return this.classes.get(this.find(id)).constVal; }

  fold(n) {
    const fn = Object.hasOwn(arithmetic, n.op) && arithmetic[n.op];
    if (!fn) return;
    const vs = n.args.map(id => this.literal(id));
    if (vs.includes(null)) return;
    const value = fn(...vs);
    // The replacement literal must also round like the original sequence in binary32.
    if (Number.isFinite(value) && Math.fround(value) === Math.fround(fn(...vs.map(Math.fround)))) return value;
  }

  // Both the number of iterations and the number of newly proposed nodes are bounded.
  // A rule can add several nodes before its union. Stop before admitting an over-budget node.
  run(rules, { iterations = 6, newNodes = this.nodeCount + 64 } = {}) {
    if (![iterations, newNodes].every(n => Number.isSafeInteger(n) && n >= 0)) throw new RangeError('Invalid saturation budget');
    const start = performance.now(), hits = {}, initial = this.nodeCount;
    let rounds = 0, stopped = 'iterations';
    this.limit = initial + newNodes;
    const equate = (id, candidate, rule) => {
      if (this.find(id) === this.find(candidate)) return;
      this.union(id, candidate);
      hits[rule] = (hits[rule] ?? 0) + 1;
    };
    try {
      while (rounds < iterations) {
        rounds++;
        const before = this.nodeCount, classes = this.classes.size;
        // Snapshot the matches. An identity may introduce a cycle in its own e-class.
        const matches = Array.from(this.classes, ([id, c]) => [id, [...c.nodes.values()]]);
        for (const [id, terms] of matches) for (const n of terms) {
          const k = this.fold(n);
          if (k !== undefined) equate(id, this.add(num, [], k), 'constant');
          rules(this, id, n, equate);
        }
        this.rebuild();
        if (before === this.nodeCount && classes === this.classes.size) { stopped = 'fixed point'; break; }
      }
    } catch (error) {
      if (error !== budgetReached) throw error;
      stopped = 'nodes';
      this.rebuild();
    } finally { delete this.limit; }
    return { ms: performance.now() - start, rounds, stopped, nodes: this.nodeCount, hits };
  }

  // Extract a minimum-cost acyclic DAG for all roots. Cost is a nonnegative per-node
  // weight. Depth breaks ties in the initial bottom-up solution.
  extract(roots, cost = nodeCost) {
    this.rebuild();
    const weights = new Map();
    for (const c of this.classes.values()) for (const n of c.nodes.values()) {
      const w = cost(n);
      if (!Number.isFinite(w) || w < 0) throw new RangeError('Expected a finite nonnegative extraction cost');
      weights.set(n, w);
    }
    const best = new Map();
    let changed;
    do {
      changed = false;
      for (const [id, c] of this.classes) for (const n of c.nodes.values()) {
        const kids = n.args.map(k => best.get(this.find(k)));
        if (kids.includes(undefined)) continue;
        const depth = 1 + Math.max(0, ...kids.map(k => k.depth));
        const weight = weights.get(n) + [...new Set(kids)].reduce((sum, k) => sum + k.weight, 0);
        const old = best.get(id);
        if (!old || weight < old.weight || (weight === old.weight && depth < old.depth)) {
          best.set(id, { n, weight, depth });
          changed = true;
        }
      }
    } while (changed);
    // A bottom-up tree optimum can miss sharing between outputs. Use it as an upper bound,
    // discard dominated alternatives, then solve the remaining finite choice problem on
    // the live DAG. A chosen register/gather is paid for once across all outputs.
    const ids = roots.map(id => this.find(id)), choices = new Map();
    const todo = [...ids];
    while (todo.length) {
      const id = todo.pop();
      if (choices.has(id)) continue;
      const alternatives = [...this.nodes(id)].filter(n => !n.args.some(k => this.find(k) === id));
      choices.set(id, alternatives);
      for (const n of alternatives) for (const k of n.args) todo.push(this.find(k));
    }
    const footprint = (id, n) => {
      const fixed = new Set(), open = new Set(), queue = n.args.map(k => this.find(k));
      while (queue.length) {
        const k = queue.pop();
        if (k === id) return null;
        if (fixed.has(k) || open.has(k)) continue;
        const alternatives = choices.get(k);
        if (alternatives.length !== 1) { open.add(k); continue; }
        fixed.add(k);
        for (const child of alternatives[0].args) queue.push(this.find(child));
      }
      return { n, fixed, open };
    };
    for (const [id, alternatives] of choices) {
      if (alternatives.length < 2) continue;
      const live = [];
      const dominates = (a, b) => {
        for (const k of a.open) if (!b.open.has(k)) return false;
        let extra = cost(a.n);
        for (const k of a.fixed) if (!b.fixed.has(k)) extra += cost(choices.get(k)[0]);
        return extra <= cost(b.n);
      };
      for (const n of alternatives) {
        const f = footprint(id, n);
        if (!f || live.some(other => dominates(other, f))) continue;
        for (let i = live.length - 1; i >= 0; i--) if (dominates(f, live[i])) live.splice(i, 1);
        live.push(f);
      }
      choices.set(id, live.map(f => f.n));
    }

    function acyclic(selection) {
      const done = new Set(), active = new Set();
      const visit = id => {
        if (done.has(id)) return true;
        if (active.has(id)) return false;
        active.add(id);
        if (!selection.get(id).args.every(k => visit(k))) return false;
        active.delete(id); done.add(id);
        return true;
      };
      return ids.every(visit);
    }
    // Canonicalize once for the search and preserve operands' original order for emission.
    const canon = n => ({ ...n, args: n.args.map(k => this.find(k)) });
    for (const [id, alternatives] of choices) choices.set(id, alternatives.map(canon));
    let winner = new Map(), weight = 0;
    todo.push(...ids);
    while (todo.length) {
      const id = todo.pop();
      if (winner.has(id)) continue;
      const n = canon(best.get(id).n);
      winner.set(id, n); weight += cost(n); todo.push(...n.args);
    }
    let explored = 0;
    function search(pending, selection, paid) {
      explored++;
      while (pending.length) {
        if (paid >= weight) return;
        const id = pending.pop();
        if (selection.has(id)) continue;
        const alternatives = choices.get(id);
        if (alternatives.length !== 1) {
          for (const n of alternatives) {
            const branch = new Map(selection);
            branch.set(id, n);
            search([...pending, ...n.args], branch, paid + cost(n));
          }
          return;
        }
        const [n] = alternatives;
        selection.set(id, n); paid += cost(n); pending.push(...n.args);
      }
      if (paid < weight && acyclic(selection)) { winner = selection; weight = paid; }
    }
    search([...ids], new Map(), 0);
    const memo = new Map();
    const build = id => {
      if (!memo.has(id)) {
        const n = winner.get(id), args = n.args.map(build);
        memo.set(id, { op: n.op === num ? 'const' : n.op, args, id,
          data: n.op === num ? n.val : n.op === 'var' ? n.name : n.data });
      }
      return memo.get(id);
    };
    return { roots: ids.map(build), cost: weight, explored };

  }
}

function postorder(roots) {
  const tape = [], seen = new Set();
  const visit = n => {
    if (seen.has(n)) return;
    seen.add(n);
    n.args.forEach(visit);
    tape.push(n);
  };
  roots.forEach(visit);
  return tape;
}

// An affine form keeps at most three independent inputs. Stop at nonlinear terms and stores.
// A zero coefficient is removed only by arithmetic, never by a tolerance on a matrix entry.
function affineSum(a, b, scale = 1) {
  const terms = new Map(a.terms);
  for (const [id, k] of b.terms) {
    const v = (terms.get(id) ?? 0) + scale * k;
    if (v === 0) terms.delete(id);
    else terms.set(id, v);
  }
  return { terms, offset: a.offset + scale * b.offset };
}
const affineConstant = offset => ({ terms: new Map(), offset });
const affineAtom = id => ({ terms: new Map([[id, 1]]), offset: 0 });
const finiteForm = f => Number.isFinite(f.offset) && [...f.terms.values()].every(Number.isFinite);

function linearOp(op, a, b) {
  if (op === 'add' || op === 'sub') return affineSum(a, b, op === 'add' ? 1 : -1);
  if (op === 'mul' && !a.terms.size) return affineSum(affineConstant(0), b, a.offset);
  if (op === 'mul' && !b.terms.size) return affineSum(affineConstant(0), a, b.offset);
  if (op === 'div' && !b.terms.size && b.offset !== 0) return affineSum(affineConstant(0), a, 1 / b.offset);
}

function affineNode(g, f) {
  const term = ([id, k]) => k === 1 ? id : g.add('mul', [g.add(num, [], k), id]);
  const terms = [...f.terms].sort(([i], [j]) => i - j).map(term);
  if (f.offset !== 0 || !terms.length) terms.push(g.add(num, [], f.offset));
  return terms.reduce((a, b) => g.add('add', [a, b]));
}

// Bounds used by the rewrite guards include both doubles and binary32. Only order,
// sign and select operations propagate finite endpoints. General arithmetic stays unknown.
const unknown = [-Infinity, Infinity];
function bounds(op, a, b, c, same, k) {
  if (op === 'const') return [Math.min(k, Math.fround(k)), Math.max(k, Math.fround(k))];
  if (op === 'store') {
    const round = v => Math.fround(Math.round(Math.fround(v) * 256e6) / 256e6);
    return [Math.min(a[0], round(a[0])), Math.max(a[1], round(a[1]))];
  }
  if (op === 'sign') return a.map(Math.sign);
  if (op === 'abs') return [Math.max(0, a[0], -a[1]), Math.max(-a[0], a[1])];
  if (op === 'sqrt' || op === 'mul' && (same || a[0] >= 0 && b[0] >= 0 || a[1] <= 0 && b[1] <= 0)) return [0, Infinity];
  if (op === 'max') return [Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  if (op === 'min') return [Math.min(a[0], b[0]), Math.min(a[1], b[1])];
  if (op === 'pick') return [Math.min(b[0], c[0]), Math.max(b[1], c[1])];
  return unknown;
}

function applyIdentityRules(g, id, op, [a, b, c], av, bv, { range, nonnegative, predicates, int, use }) {
  if (op === 'add' && av === 0) use(b);
  if ((op === 'add' || op === 'sub') && bv === 0) use(a);
  if (op === 'mul' && av === 1) use(b);
  if (['mul', 'div', 'pow'].includes(op) && bv === 1) use(a);
  if ((op === 'mul' && (av === 0 || bv === 0)) || (op === 'sub' && a === b)) use(int(0));
  if (op === 'pow' && bv === 0) use(int(1));
  if (op === 'pow' && bv === 2) use(g.add('mul', [a, a]), 'square');
  if (op === 'pow' && bv === .5) use(g.add('sqrt', [a]), 'square root');
  if (op === 'abs' && nonnegative(a)) use(a);
  if (op === 'pick') {
    if (b === c || av === 1) use(b);
    if (av === 0) use(c);
    if (predicates.has(a)) {
      if (g.literal(c) === 0) use(g.add('mul', [a, b]), 'boolean select');
      if (bv === 0) use(g.add('mul', [g.add('sub', [int(1), a]), c]), 'boolean select');
    }
  }
  if (op === 'min' || op === 'max') {
    if (a === b) use(a);
    if (range(a)[1] <= range(b)[0]) use(op === 'min' ? a : b, 'range');
    if (range(b)[1] <= range(a)[0]) use(op === 'min' ? b : a, 'range');
    for (const [outer, inner] of [[a, b], [b, a]]) for (const ch of g.nodes(inner)) {
      if (ch.op === op && ch.args.some(x => g.find(x) === outer)) use(inner);
      if (ch.op === (op === 'max' ? 'min' : 'max') && ch.args.some(x => g.find(x) === outer)) use(outer);
    }
  }
  if (op === 'add' || op === 'sub') for (const r of g.nodes(b)) {
    if (r.op !== 'mul') continue;
    const j = r.args.findIndex(k => g.literal(k) === -1);
    if (j >= 0) use(g.add(op === 'add' ? 'sub' : 'add', [a, r.args[1 - j]]), 'negation');
  }
}

function applyRealAlgebraRules(g, id, op, [a, b], { nonnegative, int, use }) {
  const bv = b === undefined ? null : g.literal(b);
  if (op === 'pow' && bv === 3) use(g.add('mul', [g.add('mul', [a, a]), a]), 'cube');
  if (op === 'pow' && bv === 4) { const sq = g.add('mul', [a, a]); use(g.add('mul', [sq, sq]), 'fourth'); }
  if (op === 'pow' && bv === .25) use(g.add('sqrt', [g.add('sqrt', [a])]), 'fourth root');
  if (op === 'pow' && bv === -1) use(g.add('div', [int(1), a]), 'reciprocal');
  if (op === 'mul' && a === b) for (const ch of g.nodes(a)) {
    if (ch.op !== 'max') continue;
    for (const [m0, m1] of [[ch.args[0], ch.args[1]], [ch.args[1], ch.args[0]]]) {
      const k = g.literal(m1);
      if (k === null || k < 0) continue;
      for (const ab of g.nodes(m0)) if (ab.op === 'abs') {
        use(g.add('max', [g.add('mul', [ab.args[0], ab.args[0]]), int(k * k)]), 'abs-floor square');
      }
    }
  }
  if (op === 'sqrt') for (const ch of g.nodes(a)) {
    if (ch.op === 'mul' && g.find(ch.args[0]) === g.find(ch.args[1])) use(g.add('abs', [ch.args[0]]), 'square root');
  }
  if (op === 'mul' && a === b) for (const ch of g.nodes(a)) {
    if (ch.op === 'sqrt' && nonnegative(g.find(ch.args[0]))) use(ch.args[0], 'square root');
  }
  // Reassociate toward a pair already in the graph. Unrestricted AC expansion generates
  // every binary tree of a long dot product while adding no new shared subexpression.
  if (op === 'add' || op === 'mul') for (const [outer, inner] of [[a, b], [b, a]]) {
    for (const ch of g.nodes(inner)) if (ch.op === op) {
      for (let i = 0; i < 2; i++) {
        const term = g.find(ch.args[i]), rest = g.find(ch.args[1 - i]);
        if (rest === g.find(id) || term === g.find(id)) continue;
        const pair = g.hashcons.get(g._key({ op, args: [outer, term] }))
          ?? g.hashcons.get(g._key({ op, args: [term, outer] }));
        if (pair !== undefined && g.find(pair) !== inner) use(g.add(op, [pair, rest]), 'associate');
      }
    }
  }
  if (op === 'add' || op === 'sub') {
    for (const l of g.nodes(a)) if (l.op === 'mul') for (const r of g.nodes(b)) if (r.op === 'mul') {
      for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
        if (g.find(l.args[i]) === g.find(r.args[j])) {
          const sum = g.add(op, [l.args[1 - i], r.args[1 - j]]);
          use(g.add('mul', [l.args[i], sum]), 'factor');
        }
      }
    }
  }
}

function scalarRules(real, ranges, predicates) {
  return (g, id, n, equate) => {
    const args = n.args.map(k => g.find(k));
    if (args[0] === undefined) return;
    const av = g.literal(args[0]), bv = args[1] === undefined ? null : g.literal(args[1]);
    const range = k => ranges.get(k) ?? unknown;
    const nonnegative = k => range(k)[0] >= 0 || [...g.nodes(k)].some(ch =>
      ch.op === 'abs' || ch.op === 'sqrt' || (ch.op === 'mul' && g.find(ch.args[0]) === g.find(ch.args[1])));
    const int = v => g.add(num, [], v);
    const use = (to, label = 'identity') => equate(id, to, label);
    const ctx = { range, nonnegative, predicates, int, use };
    applyIdentityRules(g, id, n.op, args, av, bv, ctx);
    if (real) applyRealAlgebraRules(g, id, n.op, args, ctx);
  };
}

// Optimize an unallocated expression DAG, or preserve every read/write boundary in a supplied plan.
export function optimizeExpressions(roots, { cuts = new Set(), real = true, ...budget } = {}) {
  const g = new EGraph(), ids = new Map(), forms = new Map(), affine = new Map();
  const ranges = new Map(), predicates = new Set();
  for (const n of postorder(roots)) {
    const args = n.args.map(k => ids.get(k));
    let id = g.add(n.op === 'const' ? num : n.op, args, n.data);
    const [a, b, c] = args;
    const range = bounds(n.op, ranges.get(a), ranges.get(b), ranges.get(c), a === b, n.data);
    ranges.set(id, range);
    const binary = n.op === 'const' && [0,1].includes(n.data)
      || n.op === 'sign' && range[0] >= 0
      || n.op === 'abs' && n.args[0].op === 'sign'
      || n.op === 'max' && n.args.some(k => k.op === 'sign') && n.args.some(k => k.op === 'const' && k.data === 0)
      || (n.op === 'mul' || n.op === 'min' || n.op === 'max') && args.every(k => predicates.has(k));
    if (binary) predicates.add(id);
    if (real) {
      const f = n.op === 'const' ? affineConstant(n.data) : args.length === 2
        ? linearOp(n.op, forms.get(n.args[0]), forms.get(n.args[1])) : null;
      if (f && f.terms.size <= 3 && finiteForm(f)) {
        forms.set(n, f);
        if (args.length) affine.set(id, f);
      } else forms.set(n, affineAtom(id));
    }
    if (cuts.has(n)) {
      id = g.add('store', [id]);
      ranges.set(id, bounds('store', range));
      if (binary) predicates.add(id);
      if (real) forms.set(n, affineAtom(id));
    }
    ids.set(n, id);
  }
  const scalar = scalarRules(real, ranges, predicates), remaining = new Map(affine);
  const saturation = g.run((eg, id, n, merge) => {
    const f = remaining.get(id);
    if (f) {
      remaining.delete(id);
      merge(id, affineNode(eg, f), 'affine');
    }
    scalar(eg, id, n, merge);
  }, budget);
  const selected = g.extract(roots.map(n => ids.get(n))).roots;
  return { roots: selected, saturation };
}

// Strip a store marker into the stock lowerer's set of scalar cuts. If the same subexpression
// is also used unrounded, give the stored copy its own exact identity so the two cannot alias.
function materialize(roots) {
  const tape = postorder(roots), direct = new Set(roots), cuts = new Set(), values = new Map();
  for (const n of tape) if (n.op !== 'store') for (const a of n.args) direct.add(a);
  const one = { op: 'const', data: 1, args: [] };
  for (const n of tape) {
    const args = n.args.map(a => values.get(a));
    if (n.op === 'store') {
      let [v] = args;
      if (direct.has(n.args[0]) || !v.args.length) v = { op: 'mul', args: [v, one] };
      cuts.add(v);
      values.set(n, v);
    } else values.set(n, { op: n.op, args, data: n.data });
  }
  const outputs = roots.map(n => values.get(n));
  return { roots: outputs, plan: { cuts, tape: postorder(outputs) }, evaluate: evaluator(outputs, cuts) };
}

// A packed stage applies an open expression over three formal channels to an origin color.
// Intern the open terms while lowering the scalar DAG. Separate stages with different input
// registers can then call the very same matrix row, cube root or three-channel tuple.
function packedRows({ tape, cuts }) {
  const frontier = new Map(), depth = new Map(), layers = [];
  for (const n of tape) {
    const inputs = [...new Set(n.args.flatMap(a => frontier.get(a)))];
    if (!cuts.has(n)) {
      frontier.set(n, n.op === 'channel' ? [n] : inputs);
      continue;
    }
    if (inputs.length > 3) throw new RangeError('A color register can read three channels');
    const d = 1 + Math.max(-1, ...inputs.map(i => depth.get(i) ?? -1));
    const layer = layers[d] ??= [];
    let best, score = -1;
    for (const row of layer) {
      if (row.out.length === 3) continue;
      const common = inputs.filter(i => row.inputs.includes(i)).length;
      if (common > score && row.inputs.length + inputs.length - common <= 3) { best = row; score = common; }
    }
    if (!best) { best = { inputs: [], out: [] }; layer.push(best); }
    best.out.push(n);
    best.inputs = [...new Set([...best.inputs, ...inputs])];
    frontier.set(n, [n]);
    depth.set(n, d);
  }
  return layers.flat();
}

const rgb = ['r','g','b'];
const decimal = x => x !== 0 && Math.abs(x) < 1e-6
  ? '(' + Number((x * 2 ** 30).toPrecision(15)) + '/1073741824)' : String(x).replace(/^(-?)0\./, '$1.');

// The stock emitter owns the reversible Display-P3 input carrier. Retain precisely its
// single ingress register per live input, including the original alpha transfer.
function inputCarriers(css, prefix) {
  const carriers = new Map();
  for (const line of css.split('\n')) {
    if (!line.startsWith(prefix + '-p')) continue;
    const source = /var\((--[\w-]+)\) display-p3/.exec(line)?.[1];
    if (source) carriers.set(source, [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1, -1)]);
  }
  return carriers;
}

function kernelGraph(program, { prefix, output, selector }, carriers) {
  const pool = new Map(), stages = [], location = new Map(), usedCarriers = new Set();
  const term = (parts, share = false) => {
    const text = parts.map(p => typeof p === 'string' ? p : p.text).join('');
    let t = pool.get(text);
    if (!t) { t = { text, parts, share, uses: 0 }; pool.set(text, t); }
    return t;
  };
  const math = (...parts) => term(parts, true);
  const call = (fn, args) => math(fn + '(', ...args.flatMap((v, i) => i ? [',', v] : [v]), ')');
  const ref = name => 'var(' + name + ')';
  const rel = (origin, lanes, projection = false) => {
    const tuple = math('srgb-linear ', lanes[0], ' ', lanes[1], ' ', lanes[2], ' / 1');
    return term(['color(from ', origin, ' ', tuple, ')'], projection);
  };
  function gather(inputs) {
    const by = new Map(), names = new Map();
    for (const n of inputs) {
      const { name } = location.get(n);
      if (!by.has(name)) by.set(name, []);
      by.get(name).push(n);
    }
    if (by.size === 1) {
      const [[name, group]] = by;
      for (const n of group) names.set(n, rgb[location.get(n).lane]);
      return { origin: ref(name), names };
    }
    const used = new Set(), parts = [], masks = [];
    for (const [name, group] of by) {
      const { width, input } = location.get(group[0]);
      if (!input && group.length === width && group.every(n => !used.has(location.get(n).lane))) {
        for (const n of group) {
          const { lane } = location.get(n);
          used.add(lane); names.set(n, rgb[lane]);
        }
        parts.push(ref(name));
      } else masks.push([name, group]);
    }
    for (const [name, group] of masks) {
      const slots = ['none','none','none'];
      for (const n of group) {
        const { lane, input } = location.get(n), slot = rgb.findIndex((_, i) => !used.has(i));
        used.add(slot); names.set(n, rgb[slot]);
        slots[slot] = input ? 'calc(' + rgb[lane] + ' + 0)' : rgb[lane];
      }
      parts.push(rel(ref(name), slots, true));
    }
    return { origin: parts.reduce((a, b) => a ? term(['color-mix(in srgb-linear,', a, ',', b, ')']) : b, null), names };
  }
  function expression(n, names) {
    if (names.has(n)) return n.op === 'channel' ? names.get(n) : math('(', names.get(n), '/256)');
    if (n.op === 'const') return decimal(n.data);
    if (n.op === 'var') return ref(n.data.startsWith('--') ? n.data : '--' + n.data);
    const args = n.args.map(x => expression(x, names));
    const [a, b, c] = args;
    const infix = { add: ' + ', sub: ' - ', mul: '*', div: '/' }[n.op];
    if (infix) return math('(', a, infix, b, ')');
    if (n.op === 'cbrt') return math('(', call('sign', [a]), '*', call('pow', [call('abs', [a]), '1/3']), ')');
    if (n.op === 'pick') return math('(', a, '*', b, ' + ', math('(1 - ', a, ')'), '*', c, ')');
    return call(n.op, args);
  }
  const color = (origin, slots) => origin ? rel(origin, slots) :
    term(['color(srgb-linear ', slots[0], ' ', slots[1], ' ', slots[2], ' / 1)']);
  for (const n of program.plan.tape) if (n.op === 'channel') {
    let name = n.data.name;
    if (n.data.sourceSpace === 'display-p3') {
      const carrier = carriers.get(name);
      if (!carrier) throw new Error('Missing Display-P3 input carrier ' + name);
      if (!usedCarriers.has(name)) stages.push([carrier[0], term([carrier[1]])]);
      usedCarriers.add(name); name = carrier[0];
    }
    location.set(n, { name, lane: n.data.i, width: 3, input: true });
  }
  for (const [i, row] of packedRows(program.plan).entries()) {
    const name = prefix + i.toString(36), { origin, names } = gather(row.inputs);
    const slots = rgb.map((_, j) => j < row.out.length ? math('calc(256*', expression(row.out[j], names), ')') : 'none');
    stages.push([name, color(origin, slots)]);
    row.out.forEach((n, lane) => location.set(n, { name, lane, width: row.out.length }));
  }
  const { origin, names } = gather([...new Set(program.roots.filter(n => location.has(n)))]);
  const paint = color(origin, program.roots.map(n => math('calc(', expression(n, names), ')')));
  const rows = [...stages, [output, paint]];
  const header = stages.map(([name]) => "@property " + name + "{syntax:'<color>';inherits:false;initial-value:transparent}").join('\n');
  const sheet = decls => header + '\n' + selector + '{\n' + decls.join('\n') + '\n}';
  const expanded = sheet(rows.map(([name, t]) => name + ':' + t.text + ';'));

  function extractKernels() {
    // Count incoming uses before emitting any declaration. A named shared term contributes
    // one set of child uses, irrespective of its callers. Every edge shortens the text.
    const order = [...pool.values()].sort((a, b) => b.text.length - a.text.length);
    const reserved = new Set(expanded.match(/--[\w-]+/g));
    for (const [, t] of rows) t.uses++;
    let serial = 0;
    for (const t of order) {
      let name = prefix + '-k' + serial.toString(36);
      while (reserved.has(name)) name = prefix + '-k' + (++serial).toString(36);
      const cost = name.length + t.text.length + 3, saved = t.uses * (t.text.length - ref(name).length);
      if (t.share && t.uses > 1 && saved > cost) {
        t.name = name; reserved.add(name); serial++;
      }
      const uses = t.name ? 1 : t.uses;
      for (const child of t.parts) if (typeof child !== 'string') child.uses += uses;
    }
    const render = t => t.parts.map(p => typeof p === 'string' ? p : p.name ? ref(p.name) : render(p)).join('');
    const defs = order.filter(t => t.name).map(t => t.name + ':' + render(t) + ';');
    const decls = rows.map(([name, t]) => name + ':' + (t.name ? ref(t.name) : render(t)) + ';');
    return { css: sheet([...defs, ...decls]), kernels: defs.length };
  }
  return { expanded, extractKernels };
}

// Consider spilling a value or substituting it into its consumers. Removing a store is
// legal only if every consumer can still address its inputs and rounding the value is inert.
function elideStores(program) {
  const { roots, plan: { tape, cuts: original } } = program;
  const cuts = new Set(original), incoming = new Map(), users = new Map(), front = new Map();
  const boundsOf = new Map(), stable = new Set(), removable = [];
  const link = (i, out) => {
    if (!users.has(i)) users.set(i, new Set());
    users.get(i).add(out);
  };
  for (const n of tape) {
    const { args, op } = n;
    const [a, b, c] = args;
    const range = bounds(op, boundsOf.get(a), boundsOf.get(b), boundsOf.get(c), a === b, n.data);
    // At magnitude 1/8 a binary32 ULP exceeds the 1/(256*1e6) register quantum.
    const f = op === 'const' ? Math.fround(n.data) : NaN;
    const exact = op === 'sign' || range[0] >= .125 || range[1] <= -.125
      || op === 'const' && f === Math.fround(Math.round(f * 256e6) / 256e6)
      || ['min', 'max', 'abs'].includes(op) && args.every(x => stable.has(x))
      || op === 'pick' && stable.has(b) && stable.has(c);
    const ins = new Set(args.flatMap(x => [...front.get(x)]));
    if (cuts.has(n)) {
      if (exact && !roots.includes(n)) removable.push(n);
      incoming.set(n, ins);
      for (const x of ins) link(x, n);
    }
    if (cuts.has(n) || exact) stable.add(n);
    boundsOf.set(n, cuts.has(n) ? bounds('store', range) : range);
    front.set(n, cuts.has(n) || op === 'channel' ? [n] : ins);
  }
  for (const n of removable.reverse()) {
    const ins = incoming.get(n), dests = users.get(n) ?? new Set();
    if (ins.size > 1 && dests.size > 2) continue;
    const updates = [];
    for (const dest of dests) {
      const next = new Set(incoming.get(dest));
      next.delete(n);
      for (const x of ins) next.add(x);
      if (next.size > 3) break;
      updates.push([dest, next]);
    }
    if (updates.length !== dests.size) continue;
    cuts.delete(n);
    for (const x of ins) users.get(x)?.delete(n);
    for (const [dest, next] of updates) {
      incoming.set(dest, next);
      for (const x of ins) link(x, dest);
    }
  }
  return { roots, plan: { tape, cuts }, evaluate: evaluator(roots, cuts) };
}

// Count arithmetic in the expanded program. Sharing a channel formula saves source bytes
// but does not make its arithmetic free at execution. The alpha slash is not a division.
function loweredCost(css) {
  const ops = (css.match(/\b(?:abs|sign|pow|sqrt|log|min|max|round|clamp)\(|[*/]| [+-] /g) ?? []).length
    - (css.match(/ \/ /g) ?? []).length;
  return cssCost({ registers: (css.match(/@property /g) ?? []).length,
    gathers: (css.match(/color-mix\(/g) ?? []).length, ops });
}

// Pass three unallocated roots to fuse arithmetic before planning. A preallocated
// colorProgram keeps its precision boundaries. Score each legal lowering on the actual
// sheet and return the original emission as the comparison oracle.
export function optimizeColorProgram(input, options = {}) {
  const { prefix = '--gamut--ad', selector = '.gamut-autodiff', output = '--gamut-out', ...budget } = options;
  const unallocated = Array.isArray(input), program = unallocated ? colorProgram(input) : input;
  const { roots, saturation } = optimizeExpressions(program.roots, {
    ...budget, cuts: unallocated ? new Set() : program.plan.cuts, real: unallocated,
  });
  const stored = unallocated ? colorProgram(roots) : materialize(roots);
  const target = { prefix, selector, output }, baseline = emitColorOptimizer(program, target);
  const carriers = inputCarriers(baseline.css, prefix);
  let optimized = program, cost = loweredCost(baseline.css), bytes = baseline.stats.bytes, best;
  const elided = elideStores(stored);
  const candidates = elided.plan.cuts.size < stored.plan.cuts.size ? [stored, elided] : [stored];
  for (const p of candidates) {
    const graph = kernelGraph(p, target, carriers), score = loweredCost(graph.expanded);
    const size = Buffer.byteLength(graph.expanded);
    if (score < cost || score === cost && size <= bytes) {
      optimized = p; best = graph; cost = score; bytes = size;
    }
  }
  best ??= kernelGraph(program, target, carriers);
  const shared = best.extractKernels();
  const stats = sheetStats(shared.css);
  return { ...optimized, ...shared, stats, saturation, selector, output, cost, baseline,
    kernelBytesSaved: Buffer.byteLength(best.expanded) - stats.bytes };
}

// Compile affine rows from the channel grammar shared by mat3Color and createColorIr.
// Unknown expressions are barriers. An unused row may contain arbitrary nonlinear work.
function parseRow(text, channels) {
  try {
    const read = n => {
      if (n.op === 'num') return affineConstant(n.val);
      if (n.op === 'var') return channels.includes(n.name) ? affineAtom(channels.indexOf(n.name)) : null;
      const args = n.args.map(read);
      if (args.some(x => !x)) return null;
      if (n.op === 'neg') return affineSum(affineConstant(0), args[0], -1);
      return args.length === 2 ? linearOp(n.op, ...args) : null;
    };
    return read(parseCssExpr(text));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function rowText(f, channels) {
  const terms = [];
  for (const [i, k] of [...f.terms].sort(([a], [b]) => a - b)) {
    terms.push(k === 1 ? channels[i] : k + ' * ' + channels[i]);
  }
  if (f.offset || !terms.length) terms.push(String(f.offset));
  return terms.join(' + ').replaceAll(' + -', ' - ');
}

const alphaIdentity = a => a === null || a === 'alpha';
const simpleAlpha = a => alphaIdentity(a) || a === 'none' || /^-?(?:\d+\.?\d*|\.\d+)$/.test(a);
const sameChannels = ({ channels, space }) => channels.every((v, i) => v === SPACE_CHANNELS[space]?.[i]);
const absoluteColor = /^color\(([\w-]+)\s+(-?[.\d]+(?:e[+-]?\d+)?)\s+(-?[.\d]+(?:e[+-]?\d+)?)\s+(-?[.\d]+(?:e[+-]?\d+)?)(?:\s*\/\s*[.\d]+)?\)$/i;

function composeRows(inner, outer, channelVars) {
  const kw = SPACE_CHANNELS[outer.space];
  if (!kw || !simpleAlpha(outer.alpha) || !simpleAlpha(inner.alpha)) return;
  // A caller can certify a custom property as a channel keyword in this space. It
  // remains live in the fused result (ZCAM selects x, y or z at the point of use).
  const inputs = [...kw, ...channelVars.map(name => 'var(' + name + ')')];
  const source = inner.channels.map(s => parseRow(s, inputs));
  const rows = outer.channels.map(text => {
    if (text === 'none') return 'none';
    const row = parseRow(text, kw);
    if (!row) return;
    let fused = affineConstant(row.offset);
    for (const [i, k] of row.terms) {
      if (!source[i]) return;
      fused = affineSum(fused, source[i], k);
    }
    if (finiteForm(fused)) return rowText(fused, inputs);
  });
  if (!rows.includes(undefined)) return { space: outer.space, channels: rows,
    alpha: alphaIdentity(outer.alpha) ? inner.alpha : outer.alpha };
}

// Scalar channels of a supplied numeric triple are defined. For an arbitrary CSS color the
// caller may give that guarantee with complete: true. Otherwise keep cross-space and missing
// component barriers. Same-space outer identities do not need this assumption.
export function optimizeRelativeColor(value, { complete = false, channelVars = [], ...budget } = {}) {
  const g = new EGraph(), parsed = new Map();
  function read(s) {
    const v = parseRelativeColor(s);
    if (!v) return g.add('source', [], s);
    const { origin, space, channels, alpha } = v;
    const id = g.add('relative', [read(origin)], { space, channels, alpha });
    parsed.set(id, s);
    return id;
  }
  function definedChannels(id, seen = new Set()) {
    id = g.find(id);
    if (seen.has(id)) return false;
    const path = new Set(seen).add(id);
    for (const n of g.nodes(id)) {
      if (n.op === 'source' && (complete || absoluteColor.test(n.data))) return true;
      if (n.op === 'relative' && identitySpaces.has(n.data.space) &&
          n.data.channels.every(ch => parseRow(ch, SPACE_CHANNELS[n.data.space] ?? [])) &&
          definedChannels(n.args[0], path)) return true;
    }
    return false;
  }
  const root = read(value);
  const saturation = g.run((eg, id, n, eq) => {
    if (n.op !== 'relative') return;
    const outer = n.data;
    for (const child of eg.nodes(n.args[0])) {
      if (child.op === 'source') {
        const m = absoluteColor.exec(child.data);
        if (m?.[1] === outer.space && sameChannels(outer) && alphaIdentity(outer.alpha)) {
          eq(id, n.args[0], 'native identity');
        }
        continue;
      }
      if (child.op !== 'relative') continue;
      const inner = child.data, source = child.args[0];
      if (inner.space === outer.space && sameChannels(outer) && alphaIdentity(outer.alpha)) {
        eq(id, n.args[0], 'native identity');
        continue;
      }
      if (!identitySpaces.has(inner.space) || !definedChannels(source)) continue;
      if (sameChannels(inner) && alphaIdentity(inner.alpha)) {
        eq(id, eg.add('relative', [source], outer), 'native conversion');
      } else if (inner.space === outer.space) {
        const rows = composeRows(inner, outer, channelVars);
        if (rows) eq(id, eg.add('relative', [source], rows), 'affine');
      }
    }
  }, budget);
  const cost = n => n.op === 'relative' ? 1 + n.data.channels.reduce((s, ch) =>
    s + (ch.match(/[*/]| [+-] |\b(?:pow|sqrt|abs|min|max)\(/g) ?? []).length, 0) : 0;
  const result = g.extract([root], cost).roots[0];
  function emit(n) {
    if (n.op === 'source') return n.data;
    const src = emit(n.args[0]), { space, channels, alpha } = n.data;
    const original = parsed.get(n.id);
    if (original) {
      const v = parseRelativeColor(original);
      if (v.origin === src && v.space === space && v.alpha === alpha && v.channels.every((c, i) => c === channels[i])) return original;
    }
    return stageColor(src, channels, { space, alpha: alpha ?? 'alpha' });
  }
  return { css: emit(result), saturation };
}

// Use the IR's compiled lane placement and literal precision. A straight chain of generated
// relative-color registers has one origin at each step. Preserve arbitrary raw nodes, guards,
// scalar declarations and fan-in as external references at the boundary.
export function optimizeColorIr(ir, root, options = {}) {
  const compiled = ir.compile({ roots: [root] });
  if (!compiled.value.has(root)) throw new RangeError('Unknown IR output ' + root);
  const guarded = new Set(compiled.guardedDecls.map(decl => decl.slice(0, decl.indexOf(':')).trim()));
  if (guarded.has(ir.prefix + root)) throw new RangeError('Select an unguarded IR output');
  const opaque = new Set(ir.nodes.filter(([, ins, , , raw]) => raw || new Set(ins.map(([src]) => src)).size > 1)
    .map(([name]) => name));
  const named = new Map([...compiled.value.keys()].map(k => ['var(' + ir.prefix + k + ')', k]));
  function expand(k) {
    const value = compiled.value.get(k), stage = parseRelativeColor(value);
    const prev = named.get(stage?.origin);
    if (prev === undefined || opaque.has(k) || opaque.has(prev) || guarded.has(ir.prefix + prev)
      || !parseRelativeColor(compiled.value.get(prev))) return value;
    return value.replace(stage.origin, expand(prev));
  }
  return optimizeRelativeColor(expand(root), options);
}

// --- Universal hardware-op superoptimizer with 3-engine twin verification ---
const HW_K24 = +(100 ** 2.4).toPrecision(9);
const HW_KINV24_SCALE = 10000;
const HW_KINV24_DEN = +(1.055 * (HW_KINV24_SCALE ** (1 / 2.4))).toPrecision(9);

function countPowCalls(s) {
  return (s.match(/\bpow\(/gi) ?? []).length;
}

function replaceBalancedPow(src) {
  let out = src;
  const rules = [];
  // Replace scalar pow(expr, k) for exact integer/root exponents
  let changed = true;
  while (changed) {
    changed = false;
    const m = /\bpow\(/i.exec(out);
    if (!m) break;
    // Scan every pow( occurrence
    let idx = 0;
    while (true) {
      const hit = out.slice(idx).search(/\bpow\(/i);
      if (hit === -1) break;
      const start = idx + hit;
      const open = start + 3;
      let d = 1, close = -1, comma = -1;
      for (let i = open + 1; i < out.length; i++) {
        if (out[i] === '(') d++;
        else if (out[i] === ')') { d--; if (d === 0) { close = i; break; } }
        else if (out[i] === ',' && d === 1 && comma === -1) comma = i;
      }
      if (close === -1 || comma === -1) { idx = open + 1; continue; }
      const base = out.slice(open + 1, comma).trim();
      const expStr = out.slice(comma + 1, close).trim();
      const exp = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(expStr) ? Number(expStr) : NaN;
      let repl = null, tag = null;
      if (exp === 2) { repl = `((${base}) * (${base}))`; tag = 'pow2->mul'; }
      else if (exp === 3) { repl = `((${base}) * (${base}) * (${base}))`; tag = 'pow3->mul'; }
      else if (exp === 4) { repl = `(((${base}) * (${base})) * ((${base}) * (${base})))`; tag = 'pow4->mul'; }
      else if (exp === 0.5) { repl = `sqrt(${base})`; tag = 'pow.5->sqrt'; }
      else if (exp === 0.25) { repl = `sqrt(sqrt(${base}))`; tag = 'pow.25->sqrt2'; }
      else if (exp === -1) { repl = `(1 / (${base}))`; tag = 'pow-1->div'; }
      if (repl) {
        out = out.slice(0, start) + repl + out.slice(close + 1);
        rules.push(tag);
        changed = true;
        break;
      }
      idx = open + 1;
    }
  }
  return { css: out, rules };
}

function tryHardwareTransferRewrites(cssExpr, rawChannels = false) {
  const parsed = parseRelativeColor(cssExpr);
  if (!parsed) return [];
  const cands = [];
  const { origin, space, channels, alpha } = parsed;
  const aPart = alpha && alpha !== 'alpha' ? ` / ${alpha}` : ' / alpha';

  if (space !== 'srgb' && space !== 'srgb-linear') return [];

  // Detect uniform 3-lane pow(r/g/b, E) (optionally wrapped in max(0, ch) or clamp(0, ch, 1))
  const powMatches = channels.map((ch, i) => {
    const kw = ['r', 'g', 'b'][i];
    const m = ch.trim().match(new RegExp(`^(?:calc\\()?pow\\(\\s*(?:(?:max\\(\\s*0\\s*,\\s*|clamp\\(\\s*0\\s*,\\s*)?${kw}(?:\\s*,\\s*1)?\\)?)\\s*,\\s*([^)]+)\\)\\)?$`, 'i'));
    if (!m) return null;
    const rawExp = m[1].trim();
    const val = rawExp === '1 / 2.4' || rawExp === '1/2.4' ? 1 / 2.4
      : rawExp === '1 / 3' || rawExp === '1/3' ? 1 / 3
      : Number(rawExp);
    return Number.isFinite(val) ? val : null;
  });

  if (rawChannels && powMatches.every((v) => v !== null && Math.abs(v - powMatches[0]) < 1e-4)) {
    const e = powMatches[0];
    // 1. pow(r_srgb, 2.4) -> native srgb -> srgb-linear (0 pow(), 3 lanes at once)
    if (space === 'srgb' && Math.abs(e - 2.4) < 1e-4) {
      const scaled = `color(from ${origin} srgb calc(105.5 * clamp(0, r, 1) - .055) calc(105.5 * clamp(0, g, 1) - .055) calc(105.5 * clamp(0, b, 1) - .055)${aPart})`;
      const css = `color(from ${scaled} srgb-linear calc(r / ${HW_K24}) calc(g / ${HW_K24}) calc(b / ${HW_K24})${aPart})`;
      cands.push({ tag: 'hw-pow24-srgb', css });
    }
    // 2. pow(r_lin, 1/2.4) -> native srgb-linear -> xyz-d65 -> srgb (bypasses Chrome skcms powf_, 0 pow(), exact at 0 via sign())
    if (space === 'srgb-linear' && Math.abs(e - 1 / 2.4) < 1e-3) {
      const scaled = `color(from ${origin} srgb-linear calc(${HW_KINV24_SCALE} * max(0, r)) calc(${HW_KINV24_SCALE} * max(0, g)) calc(${HW_KINV24_SCALE} * max(0, b))${aPart})`;
      const viaXyz = `color(from ${scaled} xyz-d65 x y z${aPart})`;
      const css = `color(from ${viaXyz} srgb calc(sign(r) * (r + .055) / ${HW_KINV24_DEN}) calc(sign(g) * (g + .055) / ${HW_KINV24_DEN}) calc(sign(b) * (b + .055) / ${HW_KINV24_DEN})${aPart})`;
      cands.push({ tag: 'hw-inv24-xyz-srgb', css });
    }
  }

  // 3. Single-lane pow(r_lin, 1/3) -> native xyz-d65 -> oklab (0 pow())
  if (rawChannels && space === 'srgb-linear' && powMatches[0] !== null && Math.abs(powMatches[0] - 1 / 3) < 1e-3 && channels[1].trim() === '0' && channels[2].trim() === '0') {
    const neu = `color(from ${origin} srgb-linear max(0, r) max(0, r) max(0, r)${aPart})`;
    const css = `oklab(from ${neu} l 0 0${aPart})`;
    cands.push({ tag: 'hw-cbrt-oklab', css });
  }
  return cands;
}

// Saturate a relative-color CSS expression with algebraic + universal hardware-op rewrites,
// and prove equivalence across Chrome, WebKit and Firefox via the 3-engine color twin.
export async function optimizeRelativeWithTwin(cssExpr, {
  complete = true,
  tol = 0.1, // max error in /255 sRGB channel units across all 3 engines
  inProp = '--in',
  outSpace = 'srgb',
  rawChannels = false,
  inputs,
  verify,
  hardwareOps = true,
  ...budget
} = {}) {
  const base = optimizeRelativeColor(cssExpr, { complete, ...budget });
  const cands = [{ tag: 'egraph-relative', css: base.css, rules: Object.keys(base.saturation.hits) }];

  const scalar = replaceBalancedPow(base.css);
  if (scalar.css !== base.css) cands.push({ tag: 'scalar-pow', css: scalar.css, rules: scalar.rules });

  if (hardwareOps) {
    for (const hw of tryHardwareTransferRewrites(base.css, rawChannels)) {
      cands.push({ tag: hw.tag, css: hw.css, rules: [hw.tag] });
    }
  }

  let verifyFn = verify;
  if (!verifyFn) {
    const twinSpec = '../test/ref/' + 'twin-eval.mjs';
    const twin = await import(new URL(twinSpec, import.meta.url).href);
    const corpus = inputs ?? twin.adversarialColors(120);
    verifyFn = (a, b) => twin.compareCssAll3(a, b, { inputs: corpus, inProp, outSpace, rawChannels });
  }

  const score = (s) => countPowCalls(s) * 1000 + Buffer.byteLength(s);
  let best = {
    css: cssExpr,
    originalCss: cssExpr,
    rewrites: [],
    powBefore: countPowCalls(cssExpr),
    powAfter: countPowCalls(cssExpr),
    bytesBefore: Buffer.byteLength(cssExpr),
    bytesAfter: Buffer.byteLength(cssExpr),
    verification: null,
    rejected: [],
  };

  for (const cand of cands) {
    if (cand.css === cssExpr) continue;
    const rep = verifyFn(cssExpr, cand.css);
    const engines = Object.values(rep);
    const worstErr = Math.max(...engines.map((r) => r.maxErr255));
    const totalNaN = engines.reduce((s, r) => s + (r.nanCount ?? 0), 0);
    if (totalNaN === 0 && worstErr <= tol) {
      if (score(cand.css) < score(best.css)) {
        best = {
          ...best,
          css: cand.css,
          rewrites: cand.rules,
          powAfter: countPowCalls(cand.css),
          bytesAfter: Buffer.byteLength(cand.css),
          verification: rep,
        };
      }
    } else {
      best.rejected.push({ tag: cand.tag, worstErr, totalNaN, report: rep });
    }
  }
  return best;
}
