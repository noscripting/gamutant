// Hash-Consed Typed Color-Math SSA DAG (`modules/dag/ir.mjs`).
//
// Single source of truth for gamutant parts: each solver is constructed once as a typed DAG
// and lowered mechanically to all three targets:
//   1. Pure-CSS class bundles (`lower-class.mjs`)
//   2. Native Chrome `@function` bundle (`lower-fn.mjs`)
//   3. Pure-JS static-fold evaluator (`eval-js.mjs`)
//
// Every builder method returns a branded `DagRef` (`{ [DAG_REF]: true, id }`) so raw JS numbers
// (`0`, `1`, `0.5`) can NEVER collide with node IDs (`0`, `1`, ...).
//
// Every node carries static invariants computed bottom-up:
//   - kind:      'color' | 'num' | 'kw' | 'color-list'
//   - alpha:     'opaque' | 'unit' | 'missing' | 'unknown'
//   - noBarrier: boolean (`lockF64()` forbids <color> barrier quantization on this node)
//   - minSf:     number (minimum significant digits on numeric constants)
//   - noneSafe:  boolean (true once WebKit Q3 / Chrome none-hue hazards are normalized)
//   - symbolic:  boolean (true if tainted by an unresolved <color> input such as currentColor)
//   - range:     [lo, hi] | null (conservative finite interval for 'num' nodes; proves /, log, sqrt, pow)
//   - ambient:   string[] (ambient CSS properties like --gamut-target / --gamut-headroom)
// SPDX-License-Identifier: MIT

export const DAG_REF = Symbol('dag-ref');
export const isRef = (x) => Boolean(x && typeof x === 'object' && x[DAG_REF] === true);
export const refId = (x) => (isRef(x) ? x.id : x);

export const SPACE_CHANNELS = Object.freeze({
  srgb: ['r', 'g', 'b'],
  'srgb-linear': ['r', 'g', 'b'],
  'display-p3': ['r', 'g', 'b'],
  'display-p3-linear': ['r', 'g', 'b'],
  'a98-rgb': ['r', 'g', 'b'],
  'prophoto-rgb': ['r', 'g', 'b'],
  rec2020: ['r', 'g', 'b'],
  'xyz-d65': ['x', 'y', 'z'],
  'xyz-d50': ['x', 'y', 'z'],
  xyz: ['x', 'y', 'z'],
  oklab: ['l', 'a', 'b'],
  oklch: ['l', 'c', 'h'],
  lab: ['l', 'a', 'b'],
  lch: ['l', 'c', 'h'],
  hsl: ['h', 's', 'l'],
  hwb: ['h', 'w', 'b'],
});

export const POLAR_SPACES = new Set(['oklch', 'lch', 'hsl', 'hwb']);
export const FUNC_SPACES = new Set(['oklab', 'oklch', 'lab', 'lch', 'hsl', 'hwb']);

const unionAmbient = (...lists) => {
  const s = new Set();
  for (const l of lists) if (l) for (const x of l) s.add(x);
  return s.size ? [...s].sort() : [];
};

const INF = Infinity;
const isFin = (r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]);
const iv = (lo, hi) => [lo, hi];
const ivUnk = () => [-INF, INF];

export function inferArithRange(op, ranges) {
  const r0 = ranges[0] ?? ivUnk();
  const r1 = ranges[1] ?? ivUnk();
  const r2 = ranges[2] ?? ivUnk();
  switch (op) {
    case 'neg': return iv(-r0[1], -r0[0]);
    case 'abs': {
      const [a, b] = r0;
      if (a >= 0) return iv(a, b);
      if (b <= 0) return iv(-b, -a);
      return iv(0, Math.max(-a, b));
    }
    case 'sign': {
      const [a, b] = r0;
      return iv(a > 0 ? 1 : a === 0 ? 0 : -1, b < 0 ? -1 : b === 0 ? 0 : 1);
    }
    case 'add': {
      let lo = 0, hi = 0;
      for (const r of ranges) { lo += r[0]; hi += r[1]; }
      return iv(lo, hi);
    }
    case 'sub': return iv(r0[0] - r1[1], r0[1] - r1[0]);
    case 'mul': {
      let [lo, hi] = r0;
      for (let i = 1; i < ranges.length; i++) {
        const [c, d] = ranges[i];
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || !Number.isFinite(c) || !Number.isFinite(d)) {
          if (lo >= 0 && c >= 0) { lo = lo * c; hi = INF; }
          else { lo = -INF; hi = INF; }
        } else {
          const ps = [lo * c, lo * d, hi * c, hi * d];
          lo = Math.min(...ps);
          hi = Math.max(...ps);
        }
      }
      return iv(lo, hi);
    }
    case 'div': {
      const [a, b] = r0, [c, d] = r1;
      if (c > 0 || d < 0) {
        if (isFin(r0) && isFin(r1)) {
          const ps = [a / c, a / d, b / c, b / d];
          return iv(Math.min(...ps), Math.max(...ps));
        }
        if (a >= 0 && c > 0) return iv(0, INF);
        if (b <= 0 && c > 0) return iv(-INF, 0);
      }
      return ivUnk();
    }
    case 'min': {
      let lo = ranges[0][0], hi = ranges[0][1];
      for (let i = 1; i < ranges.length; i++) {
        lo = Math.min(lo, ranges[i][0]);
        hi = Math.min(hi, ranges[i][1]);
      }
      return iv(lo, hi);
    }
    case 'max': {
      let lo = ranges[0][0], hi = ranges[0][1];
      for (let i = 1; i < ranges.length; i++) {
        lo = Math.max(lo, ranges[i][0]);
        hi = Math.max(hi, ranges[i][1]);
      }
      return iv(lo, hi);
    }
    case 'clamp': {
      const lo = Math.max(r0[0], Math.min(r2[1], r1[0]));
      const hi = Math.min(r2[1], Math.max(r0[0], r1[1]));
      return iv(Math.min(lo, hi), Math.max(lo, hi));
    }
    case 'sqrt': {
      const [a, b] = r0;
      if (a >= 0) return iv(Math.sqrt(a), Math.sqrt(b));
      return iv(0, b >= 0 ? Math.sqrt(b) : INF);
    }
    case 'hypot': {
      let minSq = 0, maxSq = 0;
      for (const [a, b] of ranges) {
        const loA = a <= 0 && b >= 0 ? 0 : Math.min(Math.abs(a), Math.abs(b));
        const hiA = Math.max(Math.abs(a), Math.abs(b));
        minSq += loA * loA;
        maxSq += hiA * hiA;
      }
      return iv(Math.sqrt(minSq), Math.sqrt(maxSq));
    }
    case 'exp': return iv(Math.exp(r0[0]), Math.exp(r0[1]));
    case 'log': return r0[0] > 0 ? iv(Math.log(r0[0]), Math.log(r0[1])) : ivUnk();
    case 'pow': {
      const [a, b] = r0, [p, q] = r1;
      if (p === q && Number.isFinite(p)) {
        if (a >= 0) {
          if (p > 0) return iv(a ** p, b ** p);
          if (p < 0 && a > 0) return iv(b ** p, a ** p);
          if (p === 0) return iv(1, 1);
        }
        if (Number.isInteger(p) && p > 0 && p % 2 === 0) {
          const loA = a <= 0 && b >= 0 ? 0 : Math.min(Math.abs(a), Math.abs(b));
          const hiA = Math.max(Math.abs(a), Math.abs(b));
          return iv(loA ** p, hiA ** p);
        }
      }
      return ivUnk();
    }
    case 'round': {
      const [a, b] = r0;
      const step = ranges[1] && ranges[1][0] === ranges[1][1] && ranges[1][0] > 0 ? ranges[1][0] : 1;
      return isFin(r0) ? iv(Math.floor(a / step) * step, Math.ceil(b / step) * step) : ivUnk();
    }
    case 'roundDown': {
      const [a, b] = r0;
      const step = ranges[1] && ranges[1][0] === ranges[1][1] && ranges[1][0] > 0 ? ranges[1][0] : 1;
      return isFin(r0) ? iv(Math.floor(a / step) * step, Math.floor(b / step) * step) : ivUnk();
    }
    case 'roundToZero': return isFin(r0) ? iv(Math.trunc(r0[0]), Math.trunc(r0[1])) : ivUnk();
    case 'mod': return r1[0] > 0 && Number.isFinite(r1[1]) ? iv(0, r1[1]) : ivUnk();
    case 'sin':
    case 'cos': return iv(-1, 1);
    case 'atan2': return iv(-Math.PI, Math.PI);
    default: return ivUnk();
  }
}

export function fmtDagNum(x, minSf = 6) {
  if (x === 0 || Object.is(x, -0)) return '0';
  if (Number.isInteger(x) && Math.abs(x) < 1e12) return String(x);
  const rounded = +x.toPrecision(minSf);
  const abs = Math.abs(rounded);
  if (abs < 1e-6 || abs >= 1e9) {
    return String(rounded).replace(/e\+/, 'e');
  }
  let dec = String(rounded);
  if (dec.includes('e')) dec = rounded.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  dec = dec.replace(/^(-?)0\./, '$1.');
  if (abs < 1e-3) {
    const exp = rounded.toExponential().replace(/(\.\d*?)0+e/, '$1e').replace(/\.e/, 'e').replace(/e\+/, 'e');
    if (exp.length < dec.length) return exp;
  }
  return dec;
}

export class Dag {
  constructor(name = 'part') {
    this.name = name;
    this.nodes = [];
    this._refs = [];
    this._intern = new Map();
    this.inputs = new Map();    // propName -> nodeId
    this.outputs = new Map();   // propName -> nodeId
    this.rootTokens = [];       // [{ name, node: nodeId }]
    this.modifiers = [];        // [{ selector, decls: [{ name, node }] }]
    this.keyframes = [];        // raw @keyframes blocks (e.g. gamut-current-in)
    this.meta = {};             // part metadata (bank, extraSelectors, etc.)
  }

  _add(key, spec) {
    const existing = this._intern.get(key);
    if (existing !== undefined) return this._refs[existing];
    const id = this.nodes.length;
    const node = Object.freeze({ id, ...spec });
    const ref = Object.freeze({ [DAG_REF]: true, id });
    this.nodes.push(node);
    this._refs.push(ref);
    this._intern.set(key, id);
    return ref;
  }

  node(x) {
    return this.nodes[refId(x)];
  }

  _id(x) {
    if (isRef(x)) return x.id;
    throw new Error(`Dag: expected DagRef, got ${JSON.stringify(x)}`);
  }

  _numId(v, minSf = 6) {
    if (isRef(v)) return v.id;
    if (typeof v === 'number') return this.num(v, minSf).id;
    if (typeof v === 'string' && /^[a-z]+$/.test(v)) return this.ch(v).id;
    throw new Error(`Dag: invalid numeric operand ${JSON.stringify(v)}`);
  }

  // 1. Public input declaration
  input(name, {
    kind = 'color',
    fallback = null,
    defaultVal = null,
    ambient = false,
    noBarrier = false,
    noneSafe = kind !== 'color',
    symbolic = kind === 'color',
    range = null,
    space = null,
    alpha = kind === 'color' ? 'unknown' : null,
    syntax = null,
  } = {}) {
    const fbId = isRef(fallback) ? fallback.id : null;
    const amb = ambient ? [name] : [];
    const r = range ?? (kind === 'num' ? ivUnk() : null);
    const ref = this._add(
      `input:${name}:${kind}:${fbId ?? JSON.stringify(defaultVal)}:${noBarrier}:${noneSafe}:${symbolic}:${ambient}`,
      {
        op: 'input',
        name,
        fallback: fbId,
        defaultVal,
        syntax,
        type: Object.freeze({ kind, space, alpha, noBarrier, minSf: 6, noneSafe, symbolic, range: r, ambient: amb }),
      },
    );
    if (!this.inputs.has(name)) this.inputs.set(name, ref.id);
    return ref;
  }

  // 2. Constants
  num(val, minSf = 6) {
    const v = Object.is(val, -0) ? 0 : Number(val);
    if (!Number.isFinite(v)) throw new Error(`Dag.num: non-finite constant ${val}`);
    return this._add(`num:${v}:${minSf}`, {
      op: 'num',
      val: v,
      type: Object.freeze({ kind: 'num', space: null, alpha: null, noBarrier: false, minSf, noneSafe: true, symbolic: false, range: iv(v, v), ambient: [] }),
    });
  }

  kw(val) {
    return this._add(`kw:${val}`, {
      op: 'kw',
      val: String(val),
      type: Object.freeze({ kind: 'kw', space: null, alpha: null, noBarrier: false, minSf: 6, noneSafe: true, symbolic: false, range: null, ambient: [] }),
    });
  }

  color(space, channels, alpha = 1) {
    const chIds = channels.map((c) => (c === null || c === 'none' ? null : this._numId(c)));
    const aId = alpha === null || alpha === 'none' ? null : this._numId(alpha);
    const deps = [...chIds, aId].filter((x) => x !== null);
    const symbolic = deps.some((d) => this.nodes[d].type.symbolic);
    const ambient = unionAmbient(...deps.map((d) => this.nodes[d].type.ambient));
    const aType = aId === null ? 'missing'
      : (this.nodes[aId].op === 'num' && this.nodes[aId].val === 1) ? 'opaque'
      : (this.nodes[aId].type.range && this.nodes[aId].type.range[0] >= 0 && this.nodes[aId].type.range[1] <= 1) ? 'unit'
      : 'unknown';
    return this._add(`color:${space}:${chIds.join(',')}:${aId}`, {
      op: 'color',
      space,
      channels: chIds,
      alpha: aId,
      type: Object.freeze({ kind: 'color', space, alpha: aType, noBarrier: false, minSf: 6, noneSafe: true, symbolic, range: null, ambient }),
    });
  }

  // 3. Relative-color channel keyword. `c` is a chroma (lch, oklch), which CSS clamps at 0.
  ch(name) {
    const r = name === 'alpha' ? iv(0, 1) : name === 'c' ? iv(0, Infinity) : ivUnk();
    return this._add(`ch:${name}`, {
      op: 'ch',
      name,
      type: Object.freeze({ kind: 'num', space: null, alpha: null, noBarrier: false, minSf: 6, noneSafe: true, symbolic: false, range: r, ambient: [] }),
    });
  }

  // CSS Color 4 §4.4 missing (`none`) -> 0 coercion (`calc(ch + 0)`), never folded back to bare `ch`.
  zeroNone(name) {
    const r = name === 'alpha' ? iv(0, 1) : ivUnk();
    return this._add(`zeroNone:${name}`, {
      op: 'zeroNone',
      name,
      type: Object.freeze({ kind: 'num', space: null, alpha: null, noBarrier: false, minSf: 6, noneSafe: true, symbolic: false, range: r, ambient: [] }),
    });
  }

  // 4. Arithmetic / math op with constant folding + algebraic simplification + interval inference
  op(name, ...rawArgs) {
    const args = rawArgs.map((a) => this._numId(a));
    const ns = args.map((id) => this.nodes[id]);

    if (ns.every((n) => n.op === 'num')) {
      const vs = ns.map((n) => n.val);
      const minSf = Math.max(...ns.map((n) => n.type.minSf));
      const folded = evalConstArith(name, vs);
      if (folded !== null && Number.isFinite(folded)) return this.num(folded, minSf);
    }

    if (name === 'neg' && ns[0].op === 'op' && ns[0].name === 'neg') return this._refs[ns[0].args[0]];
    if (name === 'add') {
      const flat = [];
      for (const a of args) {
        const n = this.nodes[a];
        if (n.op === 'num' && n.val === 0) continue;
        if (n.op === 'op' && n.name === 'add') flat.push(...n.args);
        else flat.push(a);
      }
      if (flat.length === 0) return this.num(0);
      if (flat.length === 1) return this._refs[flat[0]];
      if (flat.length !== args.length) return this.op('add', ...flat.map((id) => this._refs[id]));
    }
    if (name === 'mul') {
      const flat = [];
      for (const a of args) {
        const n = this.nodes[a];
        if (n.op === 'num' && n.val === 0) return this.num(0);
        if (n.op === 'num' && n.val === 1) continue;
        if (n.op === 'op' && n.name === 'mul') flat.push(...n.args);
        else flat.push(a);
      }
      if (flat.length === 0) return this.num(1);
      if (flat.length === 1) return this._refs[flat[0]];
      if (flat.length !== args.length) return this.op('mul', ...flat.map((id) => this._refs[id]));
    }
    if (name === 'sub' && ns[1].op === 'num' && ns[1].val === 0) return this._refs[args[0]];
    if (name === 'div' && ns[1].op === 'num' && ns[1].val === 1) return this._refs[args[0]];

    const range = inferArithRange(name, ns.map((n) => n.type.range ?? ivUnk()));
    const symbolic = ns.some((n) => n.type.symbolic);
    const ambient = unionAmbient(...ns.map((n) => n.type.ambient));
    return this._add(`op:${name}:${args.join(',')}`, {
      op: 'op',
      name,
      args,
      type: Object.freeze({ kind: 'num', space: null, alpha: null, noBarrier: false, minSf: 6, noneSafe: true, symbolic, range, ambient }),
    });
  }

  add(...a) { return this.op('add', ...a); }
  sub(a, b) { return this.op('sub', a, b); }
  mul(...a) { return this.op('mul', ...a); }
  div(a, b) { return this.op('div', a, b); }
  neg(a) { return this.op('neg', a); }
  min(...a) { return this.op('min', ...a); }
  max(...a) { return this.op('max', ...a); }
  clamp(lo, x, hi) { return this.op('clamp', lo, x, hi); }
  abs(a) { return this.op('abs', a); }
  sign(a) { return this.op('sign', a); }
  sqrt(a) { return this.op('sqrt', a); }
  hypot(...a) { return this.op('hypot', ...a); }
  pow(a, b) { return this.op('pow', a, b); }
  exp(a) { return this.op('exp', a); }
  log(a) { return this.op('log', a); }
  round(a, step = 1) { return step === 1 ? this.op('round', a) : this.op('round', a, step); }
  roundDown(a, step = 1) { return this.op('roundDown', a, step); }
  roundToZero(a) { return this.op('roundToZero', a); }
  mod(a, b) { return this.op('mod', a, b); }
  sin(a) { return this.op('sin', a); }
  cos(a) { return this.op('cos', a); }
  pos(a) { return this.max(0, this.sign(a)); }
  ge0(a) { return this.min(1, this.add(this.sign(a), 1)); }

  // 5. Relative color hop
  rel(srcRef, space, channels, alpha = 'alpha') {
    const src = this._id(srcRef);
    const srcNode = this.nodes[src];
    const spaceIsRef = isRef(space);
    const spaceVal = spaceIsRef ? space.id : String(space);
    const chIds = channels.map((c) => (c === null || c === 'none' ? null : this._numId(c)));
    const aId = alpha === null || alpha === 'none' ? null : alpha === 'alpha' ? this.ch('alpha').id : this._numId(alpha);
    const deps = [src, ...(spaceIsRef ? [spaceVal] : []), ...chIds.filter((x) => x !== null), ...(aId !== null ? [aId] : [])];
    const symbolic = deps.some((d) => this.nodes[d].type.symbolic);
    const ambient = unionAmbient(...deps.map((d) => this.nodes[d].type.ambient));
    const aType = aId === null ? 'missing'
      : (this.nodes[aId].op === 'num' && this.nodes[aId].val === 1) ? 'opaque'
      : (this.nodes[aId].op === 'ch' && this.nodes[aId].name === 'alpha') ? srcNode.type.alpha
      : (this.nodes[aId].type.range && this.nodes[aId].type.range[0] >= 0 && this.nodes[aId].type.range[1] <= 1) ? 'unit'
      : 'unknown';
    return this._add(`rel:${src}:${spaceIsRef ? `@${spaceVal}` : spaceVal}:${chIds.join(',')}:${aId}`, {
      op: 'rel',
      src,
      space: spaceVal,
      channels: chIds,
      alpha: aId,
      type: Object.freeze({
        kind: 'color',
        space: spaceIsRef ? null : spaceVal,
        alpha: aType,
        noBarrier: false,
        minSf: 6,
        noneSafe: srcNode.type.noneSafe || (!spaceIsRef && !POLAR_SPACES.has(spaceVal)),
        symbolic,
        range: null,
        ambient,
      }),
    });
  }

  // 6. color-mix()
  mix(space, aRef, bRef, { pA = null, pB = null, hue = null } = {}) {
    const a = this._id(aRef), b = this._id(bRef);
    const spaceIsRef = isRef(space);
    const spaceVal = spaceIsRef ? space.id : String(space);
    const pAId = pA === null ? null : this._numId(pA);
    const pBId = pB === null ? null : this._numId(pB);
    const deps = [a, b, ...(spaceIsRef ? [spaceVal] : []), ...(pAId !== null ? [pAId] : []), ...(pBId !== null ? [pBId] : [])];
    const na = this.nodes[a], nb = this.nodes[b];
    const symbolic = deps.some((d) => this.nodes[d].type.symbolic);
    const ambient = unionAmbient(...deps.map((d) => this.nodes[d].type.ambient));
    const aType = (na.type.alpha === 'opaque' && nb.type.alpha === 'opaque' && pAId === null && pBId === null) ? 'opaque'
      : (na.type.alpha === 'missing' && nb.type.alpha === 'missing') ? 'missing'
      : (na.type.alpha === 'opaque' && nb.type.alpha === 'missing') || (na.type.alpha === 'missing' && nb.type.alpha === 'opaque') ? 'opaque'
      : 'unit';
    return this._add(`mix:${spaceIsRef ? `@${spaceVal}` : spaceVal}:${hue ?? ''}:${a}:${pAId}:${b}:${pBId}`, {
      op: 'mix',
      space: spaceVal,
      hue,
      a,
      b,
      pA: pAId,
      pB: pBId,
      type: Object.freeze({
        kind: 'color',
        space: spaceIsRef ? null : spaceVal,
        alpha: aType,
        noBarrier: false,
        minSf: 6,
        noneSafe: na.type.noneSafe && nb.type.noneSafe,
        symbolic,
        range: null,
        ambient,
      }),
    });
  }

  // 6b. Multi-argument color-mix(in space, c1 p1, c2 p2, ...)
  mixN(space, items, { hue = null } = {}) {
    const spaceIsRef = isRef(space);
    const spaceVal = spaceIsRef ? space.id : String(space);
    const norm = items.map((it) => {
      if (isRef(it)) return { color: it.id, pct: null };
      return { color: this._id(it.color), pct: it.pct === null || it.pct === undefined ? null : this._numId(it.pct) };
    });
    const deps = [
      ...(spaceIsRef ? [spaceVal] : []),
      ...norm.flatMap((x) => (x.pct !== null ? [x.color, x.pct] : [x.color])),
    ];
    const symbolic = deps.some((d) => this.nodes[d].type.symbolic);
    const ambient = unionAmbient(...deps.map((d) => this.nodes[d].type.ambient));
    const noneSafe = norm.every((x) => this.nodes[x.color].type.noneSafe);
    const key = `mixN:${spaceIsRef ? `@${spaceVal}` : spaceVal}:${hue ?? ''}:${norm.map((x) => `${x.color}@${x.pct}`).join(',')}`;
    return this._add(key, {
      op: 'mixN',
      space: spaceVal,
      hue,
      items: norm,
      type: Object.freeze({ kind: 'color', space: spaceIsRef ? null : spaceVal, alpha: 'unit', noBarrier: false, minSf: 6, noneSafe, symbolic, range: null, ambient }),
    });
  }

  // 6c. CSS Color 5 alpha(from src / newAlpha)
  alphaFn(srcRef, alphaExpr = 'alpha') {
    const src = this._id(srcRef);
    const aId = alphaExpr === null || alphaExpr === 'none' ? null : alphaExpr === 'alpha' ? this.ch('alpha').id : this._numId(alphaExpr);
    const n = this.nodes[src];
    const deps = [src, ...(aId !== null ? [aId] : [])];
    const symbolic = deps.some((d) => this.nodes[d].type.symbolic);
    const ambient = unionAmbient(...deps.map((d) => this.nodes[d].type.ambient));
    return this._add(`alphaFn:${src}:${aId}`, {
      op: 'alphaFn',
      src,
      alpha: aId,
      type: Object.freeze({ kind: 'color', space: n.type.space, alpha: aId === null ? 'missing' : 'unit', noBarrier: false, minSf: 6, noneSafe: n.type.noneSafe, symbolic, range: null, ambient }),
    });
  }

  // 6d. Native light-dark(a, b)
  lightDark(aRef, bRef) {
    const a = this._id(aRef), b = this._id(bRef);
    const na = this.nodes[a], nb = this.nodes[b];
    return this._add(`lightDark:${a}:${b}`, {
      op: 'lightDark',
      a,
      b,
      type: Object.freeze({ kind: 'color', space: null, alpha: 'unknown', noBarrier: false, minSf: 6, noneSafe: true, symbolic: na.type.symbolic || nb.type.symbolic, range: null, ambient: unionAmbient(na.type.ambient, nb.type.ambient) }),
    });
  }

  // 6e. Typed escape hatch for non-color CSS builtins (e.g. sibling-index(), var(--gamut-tgt)) with optional JS evaluator
  raw(cssExpr, { kind = 'num', range = null, symbolic = false, ambient = [], jsEval = null, noBarrier = false } = {}) {
    const r = range ?? (kind === 'num' ? ivUnk() : null);
    return this._add(`raw:${kind}:${cssExpr}:${noBarrier}`, {
      op: 'raw',
      cssExpr,
      jsEval,
      type: Object.freeze({ kind, space: null, alpha: kind === 'color' ? 'unknown' : null, noBarrier, minSf: 6, noneSafe: true, symbolic, range: r, ambient }),
    });
  }

  addModifier(selector, decls) {
    this.modifiers.push({ selector, decls: decls.map(({ name, node }) => ({ name, node: this._id(node) })) });
  }

  addKeyframe(css) {
    this.keyframes.push(css);
  }

  // 7. Abstract conditional select
  select(branches, fallbackRef) {
    const fb = this._id(fallbackRef);
    const normBr = branches.map((b) => ({ cond: b.cond, value: this._id(b.value) }));
    const allIds = [...normBr.map((b) => b.value), fb];
    const first = this.nodes[fb];
    const symbolic = allIds.some((d) => this.nodes[d].type.symbolic);
    const ambient = unionAmbient(...allIds.map((d) => this.nodes[d].type.ambient));
    const noneSafe = allIds.every((d) => this.nodes[d].type.noneSafe);
    const alpha = first.type.kind === 'color'
      ? (allIds.every((d) => this.nodes[d].type.alpha === 'opaque') ? 'opaque' : 'unknown')
      : null;
    const range = first.type.kind === 'num'
      ? [
        Math.min(...allIds.map((d) => (this.nodes[d].type.range ?? ivUnk())[0])),
        Math.max(...allIds.map((d) => (this.nodes[d].type.range ?? ivUnk())[1])),
      ]
      : null;
    const key = `select:${normBr.map((b) => `${JSON.stringify(b.cond)}=>${b.value}`).join('|')}:else=>${fb}`;
    return this._add(key, {
      op: 'select',
      branches: normBr,
      fallback: fb,
      type: Object.freeze({ kind: first.type.kind, space: first.type.space, alpha, noBarrier: false, minSf: 6, noneSafe, symbolic, range, ambient }),
    });
  }

  // 8. Iterative solver loop
  loop(initRef, stepFn, n, { hint = 'loop', pinSteps = false } = {}) {
    let cur = initRef;
    for (let k = 0; k < n; k++) {
      let next = stepFn(cur, k);
      if (pinSteps && k < n - 1) next = this.pin(next, { name: `${hint}${k}`, reason: 'loop-step' });
      cur = next;
    }
    return cur;
  }

  // 9. Readback
  readback(colorRef, matchColor, onTrueRef, onFalseRef) {
    const cId = this._id(colorRef), tId = this._id(onTrueRef), fId = this._id(onFalseRef);
    const t = this.nodes[tId], f = this.nodes[fId];
    const symbolic = this.nodes[cId].type.symbolic || t.type.symbolic || f.type.symbolic;
    const ambient = unionAmbient(this.nodes[cId].type.ambient, t.type.ambient, f.type.ambient);
    const range = t.type.kind === 'num' && f.type.kind === 'num'
      ? [Math.min((t.type.range ?? ivUnk())[0], (f.type.range ?? ivUnk())[0]), Math.max((t.type.range ?? ivUnk())[1], (f.type.range ?? ivUnk())[1])]
      : null;
    return this._add(`readback:${cId}:${matchColor}:${tId}:${fId}`, {
      op: 'readback',
      colorNode: cId,
      matchColor,
      onTrue: tId,
      onFalse: fId,
      type: Object.freeze({ kind: t.type.kind, space: t.type.space, alpha: t.type.alpha, noBarrier: false, minSf: 6, noneSafe: true, symbolic, range, ambient }),
    });
  }

  // 10. Color list
  list(...itemRefs) {
    const items = itemRefs.map((r) => this._id(r));
    const symbolic = items.some((d) => this.nodes[d].type.symbolic);
    const ambient = unionAmbient(...items.map((d) => this.nodes[d].type.ambient));
    return this._add(`list:${items.join(',')}`, {
      op: 'list',
      items,
      type: Object.freeze({ kind: 'color-list', space: null, alpha: null, noBarrier: false, minSf: 6, noneSafe: true, symbolic, range: null, ambient }),
    });
  }

  // ---- First-Class Engine-Law Primitives ----

  pin(nodeRef, { name = null, pin = true, noBarrier = false, initial = null, optional = false, allowMissingAlpha = false, reason = '' } = {}) {
    const srcId = this._id(nodeRef);
    const src = this.nodes[srcId];
    const nb = noBarrier || src.type.noBarrier;
    if (pin && nb && src.type.kind === 'color') {
      throw new Error(`Dag.pin(${name ?? srcId}): cannot pin a <color> barrier on an f64-locked node (${reason})`);
    }
    if (pin && !allowMissingAlpha && src.type.kind === 'color' && src.type.alpha === 'missing') {
      throw new Error(`Dag.pin(${name ?? srcId}): cannot pin a <color> barrier with missing (/ none) alpha — wrap with opaqueWrap() first (${reason})`);
    }
    // An absent input can make an opaque expression compute to its
    // transparent initial value. Mixes downstream must keep explicit / 1.
    const alpha = optional && src.type.kind === 'color' ? 'unknown' : src.type.alpha;
    return this._add(`pin:${srcId}:${name ?? ''}:${pin}:${nb}:${initial ?? ''}:${optional}`, {
      op: 'pin',
      src: srcId,
      name,
      pin,
      initial,
      reason,
      type: Object.freeze({ ...src.type, alpha, noBarrier: nb }),
    });
  }

  // Lock THIS node to f64 precision (never quantized to a <color> barrier).
  // Downstream nodes built from it remain free to become barriers unless also locked.
  lockF64(nodeRef, reason = 'exact-precision') {
    return this.pin(nodeRef, { pin: false, noBarrier: true, reason });
  }

  // `space` is where WebKit's guard carries the color: the one the part reads it in, so the guard changes no digit of it.
  guardNoneHue(srcRef, { preserveAlpha = true, preserveHdr = true, space = preserveAlpha ? 'srgb-linear' : 'srgb' } = {}) {
    const src = this._id(srcRef);
    const n = this.nodes[src];
    if (n.type.noneSafe) return this._refs[src];
    return this._add(`guardNoneHue:${src}:${preserveAlpha}:${preserveHdr}:${space}`, {
      op: 'guardNoneHue',
      src,
      preserveAlpha,
      preserveHdr,
      space,
      type: Object.freeze({ ...n.type, noneSafe: true }),
    });
  }

  keepAlpha(rgbRef, alphaSrcRef, { space = 'srgb-linear', floor = 0.5 } = {}) {
    const chs = isRef(space) ? ['r', 'g', 'b'] : (SPACE_CHANNELS[space] ?? ['r', 'g', 'b']);
    const rgbMissing = this.rel(rgbRef, space, chs, null);
    // A nonzero floor keeps hidden RGB alive through a zero-alpha mix
    // in Chrome. A smaller floor reduces the effect of alpha rounding
    // in Firefox. Keep the exact multiply for the usual half-range.
    const alphaCarry = this.rel(alphaSrcRef, space, [null, null, null], this.add(floor, this.mul(1 - floor, 'alpha')));
    const mixed = this.mix(space, rgbMissing, alphaCarry);
    const restored = floor === 0.5 ? this.sub(this.mul(2, 'alpha'), 1)
      : this.clamp(0, this.div(this.sub('alpha', floor), 1 - floor), 1);
    return this.rel(mixed, space, chs, restored);
  }

  mat3(srcRef, M, { space = 'xyz-d65', alpha = 1, minSf = 6 } = {}) {
    const kw = SPACE_CHANNELS[space] ?? ['x', 'y', 'z'];
    const chs = M.map((row) => {
      const terms = [];
      for (let j = 0; j < 3; j++) {
        if (row[j] === 0) continue;
        terms.push(row[j] === 1 ? this.ch(kw[j]) : this.mul(this.num(row[j], minSf), this.ch(kw[j])));
      }
      return terms.length ? this.add(...terms) : this.num(0);
    });
    return this.rel(srcRef, space, chs, alpha);
  }

  output(propName, nodeRef) {
    this.outputs.set(propName, this._id(nodeRef));
    return nodeRef;
  }

  addRootToken(name, nodeRef) {
    this.rootTokens.push({ name, node: this._id(nodeRef) });
  }
}

function evalConstArith(op, vs) {
  switch (op) {
    case 'neg': return -vs[0];
    case 'abs': return Math.abs(vs[0]);
    case 'sign': return Math.sign(vs[0]);
    case 'add': return vs.reduce((a, b) => a + b, 0);
    case 'sub': return vs[0] - vs[1];
    case 'mul': return vs.reduce((a, b) => a * b, 1);
    case 'div': return vs[1] === 0 ? null : vs[0] / vs[1];
    case 'min': return Math.min(...vs);
    case 'max': return Math.max(...vs);
    case 'clamp': return Math.min(vs[2], Math.max(vs[0], vs[1]));
    case 'sqrt': return vs[0] < 0 ? null : Math.sqrt(vs[0]);
    case 'hypot': return Math.hypot(...vs);
    case 'pow': return (vs[0] < 0 && !Number.isInteger(vs[1])) ? null : vs[0] ** vs[1];
    case 'exp': return Math.exp(vs[0]);
    case 'log': return vs[0] <= 0 ? null : Math.log(vs[0]);
    case 'round': { const st = vs[1] ?? 1; return Math.round(vs[0] / st) * st; }
    case 'roundDown': { const st = vs[1] ?? 1; return Math.floor(vs[0] / st) * st; }
    case 'roundToZero': return Math.trunc(vs[0]);
    case 'mod': return vs[1] === 0 ? null : ((vs[0] % vs[1]) + vs[1]) % vs[1];
    case 'sin': return Math.sin(vs[0]);
    case 'cos': return Math.cos(vs[0]);
    case 'atan2': return Math.atan2(vs[0], vs[1]);
    default: return null;
  }
}
