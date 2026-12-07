// A forward expression, its reverse derivatives, and a fixed number of box-constrained
// Gauss–Newton steps share one scalar DAG. Coordinates are linear sRGB. A caller writes only
// the forward objective and starting color, for example:
//   const g = colorGraph(), c = ['r', 'g', 'b'].map(g.var), brand = g.displayP3('--gamut-in');
//   const objective = g.oklabDist2(c, brand);
//   const program = colorOptimizer(g, { variables: c, initial: brand, objective });
//   const { css } = emitColorOptimizer(program);
// Griewank & Walther, Evaluating Derivatives, ch. 3. Nocedal & Wright, Numerical Optimization,
// chs. 10 and 16. The free-set test follows active-set-gma.mjs.
// SPDX-License-Identifier: MIT
import { gamutSpace, oklabOf, sheetStats } from './v37-active-set-gma.mjs';
import { MACHADO_MATRICES as MACHADO_2009 } from './v38-common.mjs';
import { stageColor } from './v36-ir.mjs';

const axes = [0, 1, 2];
const luminanceWeights = [.2126, .7152, .0722];
const basis = axes.map(i => axes.map(j => Number(i === j)));
const labMatrix = axes.map(i => basis.map(e => oklabOf(e)[i]));
// CSS Color 4 sample code, OKLab to cube-rooted LMS.
const labInverse = [
  [1, 0.3963377773761749, 0.2158037573099136],
  [1, -0.1055613458156586, -0.0638541728258133],
  [1, -0.0894841775298119, -1.2914855480194092],
];
const space = gamutSpace('srgb');
const scale = 256; // Each internal register carries 256*x. Six decimal places retain small normal-equation terms.
const cssName = /^--[a-zA-Z_][\w-]*$/;
const isLeaf = n => !n.args.length;

function value(op, a, b, c) {
  switch (op) {
    case 'add': return a + b;
    case 'sub': return a - b;
    case 'mul': return a * b;
    case 'div': return a / b;
    case 'pow': return Math.pow(a, b);
    case 'sqrt': return Math.sqrt(a);
    case 'cbrt': return Math.cbrt(a);
    case 'log': return Math.log(a);
    case 'abs': return Math.abs(a);
    case 'sign': return Math.sign(a);
    case 'max': return Math.max(a, b);
    case 'min': return Math.min(a, b);
    case 'pick': return a ? b : c;
    default: throw new TypeError(`Unknown operation ${op}`);
  }
}

function order(roots) {
  const seen = new Set(), result = [];
  function visit(n) {
    if (seen.has(n)) return;
    seen.add(n);
    n.args.forEach(visit);
    result.push(n);
  }
  roots.forEach(visit);
  return result;
}

// Each graph interns constants, variables and operations. Literal numbers are accepted everywhere.
// min/max choose their first operand at equality. The pullback of abs/sign at zero is zero.
// sqrt and cbrt have no finite derivative at zero: use zero there for a bounded optimizer step.
// div, log and general pow require their usual real domains.
export function colorGraph() {
  const nodes = [], cache = new Map();
  function intern(key, op, args, data) {
    if (cache.has(key)) return cache.get(key);
    const n = Object.freeze({ id: nodes.length, op, args: Object.freeze(args), data });
    nodes.push(n);
    cache.set(key, n);
    return n;
  }
  function constant(x) {
    if (!Number.isFinite(x)) throw new RangeError('A constant must be finite');
    return intern(`n:${x}`, 'const', [], x);
  }
  function node(x) {
    if (typeof x === 'number') return constant(x);
    if (!x || nodes[x.id] !== x) throw new TypeError('Expected an expression from this graph');
    return x;
  }
  const variable = name => {
    if (typeof name !== 'string' || !/^(--)?[a-zA-Z_][\w-]*$/.test(name)) throw new TypeError('Invalid variable name');
    return intern(`v:${name}`, 'var', [], name);
  };
  const channels = (name, sourceSpace) => {
    if (!cssName.test(name)) throw new TypeError('A color input needs a CSS custom property name');
    return axes.map(i => intern(`c:${sourceSpace}:${name}:${i}`, 'channel', [], Object.freeze({ name, i, sourceSpace })));
  };
  const color = name => channels(name, 'srgb-linear');
  function make(op, ...raw) {
    let a = raw.map(node);
    if (['mul', 'add'].includes(op) && a[0].id > a[1].id) a = [a[1], a[0]];
    const [x, y, z] = a;
    const k = (n, v) => n?.op === 'const' && n.data === v;
    if (a.every(t => t.op === 'const')) {
      const v = value(op, ...a.map(t => t.data));
      if (Number.isFinite(v)) return constant(v);
    }
    if (op === 'add' && k(x, 0)) return y;
    if ((op === 'add' || op === 'sub') && k(y, 0)) return x;
    if (op === 'sub' && x === y) return constant(0);
    if (op === 'mul' && (k(x, 0) || k(y, 0))) return constant(0);
    if (op === 'mul' && k(x, 1)) return y;
    if (['mul', 'div', 'pow'].includes(op) && k(y, 1)) return x;
    if (op === 'pow' && k(y, 0)) return constant(1);
    if ((op === 'min' || op === 'max') && x === y) return x;
    if (op === 'pick' && (y === z || k(x, 1))) return y;
    if (op === 'pick' && k(x, 0)) return z;
    return intern(op + ':' + a.map(t => t.id).join(','), op, a);
  }
  const ops = {};
  for (const op of ['sqrt', 'log', 'cbrt', 'abs', 'sign']) ops[op] = x => make(op, x);
  for (const op of ['add', 'sub', 'mul', 'div', 'pow', 'min', 'max']) ops[op] = (x, y) => make(op, x, y);
  ops.pick = (flag, yes, no) => make('pick', flag, yes, no);
  const { add, sub, mul, div, pow, sqrt, cbrt, log, min, max, abs, sign, pick } = ops;
  const sum = xs => xs.reduce(add, constant(0));
  const dot = (a, b) => sum(a.map((x, i) => mul(x, b[i])));
  const mat = (m, v) => m.map(row => dot(row, v));
  const sq = x => mul(x, x);
  const pos = x => max(0, sign(x)); // strict greater-than-zero
  const clamp = (lo, x, hi) => max(lo, min(x, hi));
  const unit = x => clamp(0, x, 1);
  const nonzero = x => abs(sign(x));
  const safeDiv = (x, y) => div(x, add(y, sub(1, nonzero(y))));
  const zeroSlope = (adj, denominator) => mul(nonzero(denominator), safeDiv(adj, denominator));
  const dist2 = (a, b) => sum(a.map((v, i) => sq(sub(v, b[i]))));
  const linearToLab = c => mat(labMatrix, mat(space.M1, c).map(cbrt));
  const decode = x => pick(pos(sub(abs(x), .04045)), mul(sign(x), pow(div(add(abs(x), .055), 1.055), 2.4)), div(x, 12.92));
  const displayP3 = name => mat(gamutSpace('display-p3').OUT, channels(name, 'display-p3').map(decode));
  const encode = x => pick(pos(sub(abs(x), .0031308)), mul(sign(x), sub(mul(1.055, pow(abs(x), 1 / 2.4)), .055)), mul(12.92, x));
  const srgbToOklab = c => linearToLab(c.map(decode));
  const labToLinear = lab => mat(space.N, mat(labInverse, lab).map(x => mul(sq(x), x)));
  const oklabToSrgb = lab => labToLinear(lab).map(encode);
  const oklabDist2 = (a, b) => dist2(linearToLab(a), linearToLab(b));
  const relLuminance = c => dot(luminanceWeights, c);
  const machadoCvd = (c, observer, { clip = true } = {}) => {
    if (!Object.hasOwn(MACHADO_2009, observer)) throw new RangeError('Unknown Machado observer');
    const simulated = mat(MACHADO_2009[observer], c);
    return clip ? simulated.map(unit) : simulated;
  };

  // Reverse accumulation adds every fan-out edge's contribution before visiting its source.
  // Only differentiate operands on a path to the requested independent variables (e.g. for pow).
  function grad(output, wrt) {
    const root = node(output), tape = order([root]), independent = new Set(wrt.map(node));
    const live = new Set(independent);
    for (const n of tape) if (n.args.some(x => live.has(x))) live.add(n);
    const adj = new Map([[root, constant(1)]]);
    for (let i = tape.length - 1; i >= 0; i--) {
      const n = tape[i], t = adj.get(n);
      if (!t || !live.has(n) || isLeaf(n)) continue;
      const [x, y, z] = n.args;
      const send = (child, partial) => {
        if (live.has(child)) adj.set(child, add(adj.get(child) ?? 0, partial()));
      };
      switch (n.op) {
        case 'add': send(x, () => t); send(y, () => t); break;
        case 'sub': send(x, () => t); send(y, () => mul(-1, t)); break;
        case 'mul': send(x, () => mul(t, y)); send(y, () => mul(t, x)); break;
        case 'div': send(x, () => div(t, y)); send(y, () => div(mul(-1, mul(t, n)), y)); break;
        case 'pow':
          send(x, () => mul(mul(t, y), pow(x, sub(y, 1))));
          send(y, () => mul(mul(t, n), log(x)));
          break;
        case 'sqrt': send(x, () => zeroSlope(t, mul(2, n))); break;
        case 'cbrt': send(x, () => zeroSlope(t, mul(3, sq(n)))); break;
        case 'log': send(x, () => div(t, x)); break;
        case 'abs': send(x, () => mul(t, sign(x))); break;
        case 'sign': break;
        case 'pick': send(y, () => pick(x, t, 0)); send(z, () => pick(x, 0, t)); break;
        case 'min': case 'max': {
          const right = pos(n.op === 'max' ? sub(y, x) : sub(x, y));
          send(x, () => pick(right, 0, t));
          send(y, () => pick(right, t, 0));
          break;
        }
        default: throw new TypeError(`No pullback for ${n.op}`);
      }
    }
    return wrt.map(x => adj.get(node(x)) ?? constant(0));
  }
  const jacobian = (outputs, wrt) => outputs.map(y => grad(y, wrt));

  // Recover residuals from additions, squares and color-independent nonnegative weights. For an
  // arbitrary signed term t there is no intrinsic least-squares factorization. At the current
  // iterate use r(u)=sqrt(1+t(u)-t(c)): r(c)=1, J=grad(t)/2, and r² differs from t by a constant
  // locally. This supplies honest (possibly rank-one) normal equations for a general scalar loss.
  function normalEquations(objective, wrt) {
    const terms = [], coords = new Set(wrt), depends = new Set(wrt);
    for (const n of order([node(objective)])) if (n.args.some(x => depends.has(x))) depends.add(n);
    function split(n, w) {
      if (!depends.has(n)) return;
      const [x, y] = n.args;
      if (n.op === 'add') { split(x, w); split(y, w); return; }
      if (n.op === 'mul' && x === y || n.op === 'pow' && y.op === 'const' && y.data === 2) {
        terms.push({ residual: x, row: grad(x, wrt), weight: w });
        return;
      }
      if (n.op === 'mul' && (!depends.has(x) || !depends.has(y))) {
        const weight = depends.has(x) ? y : x, inner = weight === x ? y : x;
        if (weight.op === 'const' && weight.data >= 0) { split(inner, mul(w, weight)); return; }
        // A live weight can change sign: retain the signed remainder as a general scalar term.
        if (weight.op !== 'const') {
          split(inner, mul(w, max(0, weight)));
          terms.push({ residual: constant(1), row: grad(mul(min(0, weight), inner), wrt).map(v => mul(.5, v)), weight: w });
          return;
        }
      }
      terms.push({ residual: constant(1), row: grad(n, wrt).map(v => mul(.5, v)), weight: w });
    }
    if (coords.size !== wrt.length) throw new TypeError('Repeated coordinate');
    split(node(objective), constant(1));
    const rhs = wrt.map((_, i) => sum(terms.map(t => mul(t.weight, mul(t.row[i], t.residual)))));
    const H = wrt.map((_, i) => wrt.map((__, j) => sum(terms.map(t => mul(t.weight, mul(t.row[i], t.row[j]))))));
    return { terms, H, rhs }; // H d = -rhs, grad(objective) = 2 rhs
  }
  function bind(roots, from, to) {
    const map = new Map(from.map((v, i) => [v, node(to[i])]));
    return roots.map(function subst(n) {
      if (map.has(n)) return map.get(n);
      if (isLeaf(n)) return n;
      const args = n.args.map(subst);
      const result = args.every((x, i) => x === n.args[i]) ? n : make(n.op, ...args);
      map.set(n, result);
      return result;
    });
  }
  return { ...ops, var: variable, const: constant, color, displayP3, sum, dot, sq, pos, clamp, unit, safeDiv, dist2,
    srgbToOklab, oklabToSrgb, linearToLab, labToLinear, relLuminance, machadoCvd, oklabDist2,
    grad, jacobian, normalEquations, bind, node };
}

// Order and index the live subgraph once; JS executes precisely these operations. WebKit mode
// applies binary32 at arithmetic operations and six decimal places at stored color channels.
export function evaluator(roots, registers = new Set()) {
  const tape = order(roots), index = new Map(tape.map((v, i) => [v, i]));
  const code = tape.map(n => ({ op: n.op, data: n.data, args: n.args.map(v => index.get(v)), store: registers.has(n) }));
  const output = roots.map(v => index.get(v)), tmp = new Float64Array(code.length);
  return (params, mode = 'double') => {
    if (!['double', 'f32', 'webkit6'].includes(mode)) throw new RangeError('Unknown evaluation precision');
    const f = mode === 'double' ? x => x : Math.fround;
    for (let i = 0; i < code.length; i++) {
      const { op, data, args, store } = code[i];
      let v;
      if (op === 'const') v = data;
      else if (op === 'var') v = params[data];
      else if (op === 'channel') {
        v = params[data.name]?.[data.i];
        if (v !== undefined && data.sourceSpace === 'display-p3' && mode !== 'double') {
          const u = f(f(.5) + f(.5 * f(f(v) / f(1 + Math.abs(f(v))))));
          const z = f(2 * u - 1);
          v = f(z / f(1 - Math.abs(z)));
          if (mode === 'webkit6') v = Math.round(v * 1e6) / 1e6;
        }
      }
      else v = value(op, tmp[args[0]], tmp[args[1]], tmp[args[2]]);
      if (v === undefined) throw new TypeError(`Missing input ${data?.name ?? data}`);
      tmp[i] = f(v);
      if (mode === 'webkit6' && store) tmp[i] = f(Math.round(tmp[i] * scale * 1e6) / (scale * 1e6));
    }
    return output.map(i => tmp[i]);
  };
}

// In row i, solve on the free channels UNION {i}. A channel at a bound can therefore return
// to the interior. Equilibrating to unit diagonal keeps determinants dimensionless in binary32.
function tentativeInverse(g, h, x) {
  const { add, sub, mul, div, max, min, sqrt, sq, pos } = g;
  const free = x.map(v => pos(min(v, sub(1, v))));
  const largest = h.reduce((v, row, i) => max(v, row[i]), g.const(1e-6));
  const ridge = max(1e-8, mul(1e-6, largest));
  const s = axes.map(i => div(1, sqrt(add(h[i][i], ridge))));
  const corr = axes.map(i => axes.map(j => mul(h[i][j], mul(s[i], s[j]))));
  return axes.map(i => {
    const j = (i + 1) % 3, k = (i + 2) % 3;
    const a = mul(free[j], corr[i][j]), b = mul(free[k], corr[i][k]);
    const e = mul(mul(free[j], free[k]), corr[j][k]);
    const row = [];
    row[i] = sub(1, sq(e));
    row[j] = sub(mul(b, e), a);
    row[k] = sub(mul(a, e), b);
    const det = max(1e-12, add(row[i], add(mul(a, row[j]), mul(b, row[k]))));
    return row.map((v, t) => mul(div(v, det), mul(s[i], s[t])));
  });
}

// Dual of the linearized inequality problem. The usual one- and two-row cases have a closed
// solution. More simultaneous inequalities use projected coordinate updates on the same Gram matrix.
function multipliers(g, slack, gram) {
  const { add, sub, mul, div, max, pos, pick, dot } = g;
  const positiveRatio = (n, d) => max(0, div(n, max(1e-9, d)));
  const one = slack.map((p, j) => positiveRatio(mul(-1, p), gram[j][j]));
  if (one.length <= 1) return one;
  if (one.length === 2) {
    const [[a, b], [, d]] = gram, [p, q] = slack;
    const det = sub(mul(a, d), mul(b, b));
    const needB = pos(sub(mul(-1, q), mul(b, one[0])));
    const needA = pos(sub(mul(-1, p), mul(b, one[1])));
    return [
      pick(needB, mul(needA, positiveRatio(sub(mul(b, q), mul(d, p)), det)), one[0]),
      mul(needB, pick(needA, positiveRatio(sub(mul(b, p), mul(a, q)), det), one[1])),
    ];
  }
  const lambda = slack.map(() => g.const(0));
  for (let sweep = 0; sweep < 3; sweep++) for (let j = 0; j < slack.length; j++) {
    lambda[j] = max(0, sub(lambda[j], div(add(slack[j], dot(gram[j], lambda)), max(1e-9, gram[j][j]))));
  }
  return lambda;
}

function constrainedDirection(g, x, inverse, delta, normals, slacks) {
  const { add, sub, mul, div, min, max, pos, dot } = g;
  const free = x.map(v => pos(min(v, sub(1, v))));
  const freeDelta = delta.map((v, i) => mul(free[i], v));
  const z = normals.map(a => inverse.map(row => dot(row, a)));
  const pred = normals.map((a, j) => sub(add(slacks[j], dot(a, freeDelta)), 2e-6));
  const gram = normals.map(a => z.map(zk => dot(a, zk.map((v, i) => mul(free[i], v)))));
  // Adding one bound coordinate to F is a rank-one update. This computes its tentative
  // release under the inequalities too, without refactoring seven separate KKT systems.
  return axes.map(i => {
    const lift = div(sub(1, free[i]), max(1e-12, inverse[i][i]));
    const zi = z.map(v => v[i]);
    const s = pred.map((v, j) => add(v, mul(lift, mul(zi[j], delta[i]))));
    const G = gram.map((row, j) => row.map((v, k) => add(v, mul(lift, mul(zi[j], zi[k])))));
    return add(delta[i], dot(zi, multipliers(g, s, G)));
  });
}

// Plan register boundaries without emitting CSS. Up to three independent color channels feed
// one relative color. Inline single-use arithmetic until that budget is exhausted.
function registerPlan(roots) {
  const tape = order(roots), uses = new Map(), cuts = new Set(), leaves = new Map();
  for (const n of tape) for (const arg of n.args) uses.set(arg, (uses.get(arg) ?? 0) + 1);
  const refs = n => cuts.has(n) || n.op === 'channel' ? [n] : leaves.get(n);
  for (const n of tape) {
    let inputs = [...new Set(n.args.flatMap(refs))];
    while (inputs.length > 3) {
      // Spilling all nontrivial operands always leaves at most the operation's arity.
      const eligible = n.args.filter(a => !isLeaf(a) && !cuts.has(a) && refs(a).length > 1);
      const best = eligible.sort((a, b) => refs(b).length - refs(a).length)[0];
      if (!best) throw new Error('Cannot gather expression operands');
      cuts.add(best);
      inputs = [...new Set(n.args.flatMap(refs))];
    }
    leaves.set(n, inputs);
    if (!isLeaf(n) && (uses.get(n) > 1 || roots.includes(n))) cuts.add(n);
  }
  return { tape, cuts };
}

// Three scalar outputs can also be a gradient, a Jacobian row or a normal-equation row.
// The same lowering used for an optimizer exposes them as the channels of a CSS color.
export function colorProgram(roots) {
  if (roots?.length !== 3) throw new TypeError('A CSS color program needs three expression outputs');
  const plan = registerPlan(roots);
  return { roots, plan, evaluate: evaluator(roots, plan.cuts) };
}

// Compile any scalar color objective. constraints are DAG expressions >= 0. Starts (including
// live expressions) are optional. At each constrained step project the linearized violations
// in the normal-equation metric, then compare the actual nonlinear losses at the proposals.
export function colorOptimizer(g, { variables, objective, initial, constraints = [], starts = [], steps = 3 }) {
  const { add, sub, mul, div, max, min, pos, unit, dot, pick } = g;
  if (![2, 3].includes(steps)) throw new RangeError('Expected two or three steps');
  if (variables?.length !== 3 || new Set(variables).size !== 3 || variables.some(v => g.node(v).op !== 'var')) {
    throw new TypeError('Expected three distinct coordinate variables');
  }
  const triple = v => {
    if (v?.length !== 3) throw new TypeError('Expected a linear RGB triple');
    return v.map(unit);
  };
  const at = (expr, x) => g.bind(expr, variables, x);
  objective = g.node(objective);
  constraints = constraints.map(g.node);
  const { H, rhs, terms } = g.normalEquations(objective, variables);
  const scalarLift = terms.some(t => t.residual.op === 'const' && t.residual.data === 1);
  const normals = g.jacobian(constraints, variables);
  const metric = x => {
    const [loss, ...slacks] = at([objective, ...constraints], x);
    const violation = slacks.reduce((v, s) => max(v, mul(-1, s)), g.const(0));
    return { x, loss, slacks, violation };
  };
  function better(prev, next) {
    // Lexicographic: improve feasibility first, then minimize the original objective. Stable on ties.
    const d = sub(prev.violation, next.violation);
    const choose = max(pos(d), mul(sub(1, g.abs(g.sign(d))), pos(sub(prev.loss, next.loss))));
    const select = (a, b) => pick(choose, b, a);
    return { x: prev.x.map((v, i) => select(v, next.x[i])), loss: select(prev.loss, next.loss),
      violation: select(prev.violation, next.violation), slacks: prev.slacks.map((v, i) => select(v, next.slacks[i])) };
  }
  let state = metric(triple(initial));
  for (const seed of starts) state = better(state, metric(triple(seed)));
  for (let step = 0; step < steps; step++) {
    const { x, slacks } = state;
    const inverse = tentativeInverse(g, H.map(row => at(row, x)), x);
    const gradient = at(rhs, x);
    const delta = inverse.map(row => mul(-1, dot(row, gradient)));
    if (!constraints.length) {
      const next = x.map((v, i) => unit(add(v, delta[i])));
      if (scalarLift) {
        const half = x.map((v, i) => mul(.5, add(v, next[i])));
        state = better(better(state, metric(next)), metric(half));
      } else state = { x: next, slacks: [] };
      continue;
    }
    const proposed = constrainedDirection(g, x, inverse, delta, normals.map(a => at(a, x)), slacks);
    const direction = proposed.map((d, i) => add(mul(pos(sub(1, x[i])), max(0, d)), mul(pos(x[i]), min(0, d))));
    const untilBound = direction.reduce((limit, d, i) => {
      const room = pick(pos(d), sub(1, x[i]), x[i]);
      return min(limit, pick(g.abs(g.sign(d)), div(room, max(1e-12, g.abs(d))), 1));
    }, g.const(1));
    const next = x.map((v, i) => unit(add(v, mul(untilBound, direction[i]))));
    const full = metric(next);
    // On a linear boundary the secant reaches it exactly. For a curved one also try half
    // the distance. Keep the incumbent if both overshoot, including at a degenerate peer.
    const fraction = slacks.reduce((u, s, i) => {
      const desc = sub(s, full.slacks[i]);
      return min(u, pick(pos(mul(-1, full.slacks[i])), unit(div(max(0, s), max(1e-9, desc))), 1));
    }, g.const(1));
    const cut = mul(.99999, fraction);
    const along = t => metric(x.map((v, i) => add(v, mul(t, sub(next[i], v)))));
    state = better(better(better(state, full), along(cut)), along(mul(.5, cut)));
  }
  return { ...colorProgram(state.x), steps };
}

// The three examples differ only in their forward objective, constraints and starting points.
// CSS inputs are native colors. In JS, gamut takes encoded Display-P3, repairs take linear sRGB.
export function colorTask(task, { steps = 3 } = {}) {
  if (!['gamut', 'contrast', 'joint'].includes(task)) throw new RangeError('Unknown color task');
  const g = colorGraph(), c = ['r', 'g', 'b'].map(g.var);
  const brand = task === 'gamut' ? g.displayP3('--gamut-in') : g.color('--gamut-in');
  const objective = g.oklabDist2(c, brand);
  const problem = { variables: c, objective, initial: brand, steps };
  if (task === 'gamut') return colorOptimizer(g, problem);
  const { sub, add, mul, div, max, min, unit, relLuminance } = g;
  const yb = relLuminance(g.color('--gamut-bg')), y = relLuminance(c);
  const dark = sub(div(add(yb, .05), 4.5), .05);
  const light = sub(mul(4.5, add(yb, .05)), .05);
  // Two disjoint feasible luminance intervals; preserve both through initialization. The tiny
  // interior margin protects comparisons after a color register is serialized.
  const margin = .000006;
  const contrast = sub(max(sub(dark, y), sub(y, light)), margin);
  const constraints = [contrast], starts = [];
  const base = brand.map(unit), y0 = relLuminance(base), [L, a, b] = g.linearToLab(base);
  for (const [endpoint, boundary] of [[0, sub(dark, 2 * margin)], [1, add(light, 2 * margin)]]) {
    const t = unit(g.safeDiv(sub(boundary, y0), sub(endpoint, y0)));
    starts.push(base.map(v => add(v, mul(t, sub(endpoint, v)))));
    starts.push(axes.map(() => unit(boundary)), axes.map(() => endpoint));
    // Also start on the boundary with approximately the brand's original OKLab chroma.
    const goal = unit(boundary);
    const shifted = g.labToLinear([add(L, sub(g.cbrt(goal), g.cbrt(y0))), a, b]).map(unit);
    const y1 = relLuminance(shifted), anchor = g.pos(sub(goal, y1));
    const adjust = unit(g.safeDiv(sub(goal, y1), sub(anchor, y1)));
    starts.push(shifted.map(v => add(v, mul(adjust, sub(anchor, v)))));
    // Include the cube edges incident on black or white. Near the WCAG polarity crossover
    // the entire feasible cap can be smaller than one percent of the RGB cube.
    for (const axis of axes) {
      starts.push(axes.map(j => j === axis ? unit(add(endpoint, div(sub(goal, endpoint), luminanceWeights[j]))) : endpoint));
    }
  }
  if (task === 'joint') {
    const separation = .08012;
    const peer = g.color('--gamut-peer');
    const observers = Object.keys(MACHADO_2009);
    const labs = v => observers.map(o => g.linearToLab(g.machadoCvd(v, o)));
    const peerLab = labs(peer), brandLab = labs(base);
    const raw = observers.map(o => g.machadoCvd(base, o, { clip: false }).map(v => max(0, v)));
    const rawL = raw.map(v => g.linearToLab(v)[0]);
    const lastUnclipped = div(1, g.cbrt(raw.flat().reduce(max, g.const(1))));
    const distances = labs(c).map((v, j) => g.dist2(v, peerLab[j]));
    constraints.push(sub(distances.reduce(min), separation ** 2));
    for (const primary of basis) starts.push(primary, primary.map(v => 1 - v));
    // At c=peer every squared distance has zero gradient. Give the constrained method
    // a point on either side. Scaling linear RGB by k³ scales OKLab by k until a channel
    // clips. A lightness difference alone bounds DeltaE from below; metric() checks the
    // actual clipped observer colors before any start can win.
    for (const side of [-1, 1]) {
      const limit = side < 0 ? min : max;
      const levels = peerLab.map(v => add(v[0], side * (separation + .00008)));
      const baseL = side < 0 ? rawL : brandLab.map(v => v[0]);
      const crossing = max(0, levels.map((v, i) => div(v, max(.0001, baseL[i]))).reduce(limit));
      const k = side < 0 ? min(lastUnclipped, crossing) : crossing;
      const gray = unit(levels.reduce(limit));
      starts.push(base.map(v => mul(v, g.pow(k, 3))), axes.map(() => g.pow(gray, 3)));
    }
  }
  return colorOptimizer(g, { ...problem, starts, constraints });
}

// Cross-element layout, animation and color-to-number extraction are unnecessary. A register
// stores up to three independent expressions in an extended-range linear-sRGB color. Its alpha
// is always one. Mixing disjoint, missing channels gathers operands without averaging them.
const kw = ['r', 'g', 'b'];
const relative = (src, channels) => stageColor(src, channels, { space: 'srgb-linear', alpha: '1' });

function colorLeaves(root, cuts) {
  const inputs = new Set();
  function visit(n) {
    if (n.op === 'channel' || (n !== root && cuts.has(n))) { inputs.add(n); return; }
    n.args.forEach(visit);
  }
  visit(root);
  return [...inputs];
}

// Greedily pack unrelated scalars at the same dependency depth when they can share a gather.
function pack(plan) {
  const depths = new Map(), layers = [];
  for (const n of plan.tape) {
    if (!plan.cuts.has(n)) continue;
    const inputs = colorLeaves(n, plan.cuts);
    const depth = 1 + Math.max(-1, ...inputs.map(i => depths.get(i) ?? -1));
    depths.set(n, depth);
    const layer = layers[depth] ??= [];
    let best, overlap = -1;
    for (const row of layer) {
      if (row.out.length === 3) continue;
      const common = inputs.filter(i => row.inputs.includes(i)).length;
      if (common > overlap && inputs.length + row.inputs.length - common <= 3) { best = row; overlap = common; }
    }
    if (!best) { best = { inputs: [], out: [] }; layer.push(best); }
    best.inputs = [...new Set([...best.inputs, ...inputs])];
    best.out.push(n);
  }
  return layers.flat();
}

// A bare packed register is usable in a mix if all its occupied lanes are requested in place.
function gather(inputs, locations) {
  const groups = new Map(), names = new Map();
  for (const n of inputs) {
    const src = locations.get(n);
    if (!groups.has(src.name)) groups.set(src.name, []);
    groups.get(src.name).push([n, src]);
  }
  if (groups.size === 1) {
    const [name, entries] = [...groups][0];
    for (const [n, src] of entries) names.set(n, kw[src.lane]);
    return { src: `var(${name})`, names };
  }
  const occupied = new Set(), parts = [], cuts = [];
  for (const [name, entries] of groups) {
    if (entries.length === entries[0][1].width && entries.every(([, s]) => !occupied.has(s.lane)) && !entries[0][1].input) {
      for (const [n, s] of entries) { occupied.add(s.lane); names.set(n, kw[s.lane]); }
      parts.push(`var(${name})`);
    } else cuts.push([name, entries]);
  }
  for (const [name, entries] of cuts) {
    const lanes = ['none', 'none', 'none'];
    for (const [n, s] of entries) {
      const slot = axes.find(i => !occupied.has(i));
      occupied.add(slot);
      names.set(n, kw[slot]);
      lanes[slot] = s.input ? `calc(${kw[s.lane]} + 0)` : kw[s.lane];
    }
    parts.push(relative(`var(${name})`, lanes));
  }
  return { src: parts.reduce((a, b) => a ? `color-mix(in srgb-linear,${a},${b})` : b, ''), names };
}

function number(x) {
  // WebKit serializes small literals in unresolved relative colors to six decimals.
  if (x !== 0 && Math.abs(x) < 1e-6) return `(${Number((x * 2 ** 30).toPrecision(15))}/1073741824)`;
  return String(x).replace(/^(-?)0\./, '$1.');
}

function expression(n, names) {
  if (names.has(n)) return n.op === 'channel' ? names.get(n) : `(${names.get(n)}/${scale})`;
  if (n.op === 'const') return number(n.data);
  if (n.op === 'var') return `var(${n.data.startsWith('--') ? n.data : '--' + n.data})`;
  const [a, b, c] = n.args.map(x => expression(x, names));
  switch (n.op) {
    case 'add': return `(${a} + ${b})`;
    case 'sub': return `(${a} - ${b})`;
    case 'mul': return `(${a}*${b})`;
    case 'div': return `(${a}/${b})`;
    case 'cbrt': return `(sign(${a})*pow(abs(${a}),1/3))`;
    case 'pick': return `(${a}*${b} + (1 - ${a})*${c})`;
    default: return `${n.op}(${[a, b].filter(v => v !== undefined).join(',')})`;
  }
}

// emitColorOptimizer(colorOptimizer(g, problem), options) -> {css, stats, evaluate, ...}
// Example: emitColorOptimizer(colorTask('joint')).css reads --gamut-in, --gamut-bg and
// --gamut-peer on .gamut-autodiff and publishes a native color as --gamut-out.
export function emitColorOptimizer(program, { prefix = '--gamut--ad', selector = '.gamut-autodiff', output = '--gamut-out' } = {}) {
  if (![prefix, output].every(v => cssName.test(v))) throw new TypeError('Invalid CSS property name');
  const { roots, plan } = program, locations = new Map(), props = [], decls = [];
  const sourceRegisters = new Map();
  function register(name, expr) {
    props.push(`@property ${name}{syntax:'<color>';inherits:false;initial-value:transparent}`);
    decls.push(`${name}:${expr};`);
  }
  for (const n of plan.tape) if (n.op === 'channel') {
    let name = n.data.name;
    if (n.data.sourceSpace === 'display-p3') {
      if (!sourceRegisters.has(name)) {
        // Transfer each original P3 channel through a nested alpha before CSS converts the
        // primaries or applies a transfer curve. The reversible map also carries signed channels.
        const pieces = kw.map((ch, i) => {
          const carrier = `color(from var(${name}) display-p3 0 0 0 / calc(.5 + .5*${ch}/(1 + abs(${ch}))))`;
          const z = '(2*alpha - 1)';
          return relative(carrier, axes.map(j => j === i ? `calc(${z}/(1 - abs(${z})))` : 'none'));
        });
        const prop = prefix + '-p' + sourceRegisters.size;
        register(prop, pieces.reduce((a, b) => `color-mix(in srgb-linear,${a},${b})`));
        sourceRegisters.set(name, prop);
      }
      name = sourceRegisters.get(name);
    }
    locations.set(n, { name, lane: n.data.i, width: 3, input: true });
  }
  function color(src, channels) {
    return src ? relative(src, channels) : `color(srgb-linear ${channels.join(' ')} / 1)`;
  }
  for (const [i, row] of pack(plan).entries()) {
    const name = prefix + i.toString(36);
    const { src, names } = gather(row.inputs, locations);
    const channels = axes.map(j => j < row.out.length ? `calc(${scale}*${expression(row.out[j], names)})` : 'none');
    register(name, color(src, channels));
    row.out.forEach((n, lane) => locations.set(n, { name, lane, width: row.out.length }));
  }
  const { src, names } = gather([...new Set(roots.filter(n => locations.has(n)))], locations);
  decls.push(`${output}:${color(src, roots.map(n => `calc(${expression(n, names)})`))};`);
  const css = props.join('\n') + '\n' + selector + '{\n' + decls.join('\n') + '\n}';
  return { css, stats: sheetStats(css), evaluate: program.evaluate, selector, output };
}
