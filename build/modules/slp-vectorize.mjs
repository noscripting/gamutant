// SLP on straight-line scalar SSA. Adjacent result and input lanes seed pairs. Matching
// operands and users extend them in both directions (Larsen & Amarasinghe, PLDI 2000).
// https://groups.csail.mit.edu/cag/slp/SLP-PLDI-2000.pdf
// A CSS relative color has one origin. When a cut really needs two origins, gather at
// that boundary. Inside a pack all lanes read the same origin in one declaration.
// SPDX-License-Identifier: MIT
import { parseCssExpr, parseRelativeColor } from './egraph-opt.mjs';
import { SPACE_CHANNELS } from './ir.mjs';

const rgb = [0, 1, 2];
const unique = xs => [...new Set(xs)];
const ident = /^--[A-Za-z_][\w-]*$/;
const ops = new Set('add sub mul div neg abs sign sqrt cbrt pow log min max clamp hypot pick floor nearest log2 progress'.split(' '));
const binary = { add: ' + ', sub: ' - ', mul: '*', div: '/' };
const isValue = n => n.op === 'channel' || n.args.length > 0;

function ordered(roots) {
  const tape = [], seen = new Set(), active = new Set();
  function visit(n) {
    if (seen.has(n)) return;
    if (!n || !Array.isArray(n.args) || active.has(n)) throw new TypeError('Expected an acyclic scalar graph');
    if (!ops.has(n.op) && !['var', 'param', 'channel', 'const'].includes(n.op)) throw new TypeError(`Unknown scalar operation: ${n.op}`);
    active.add(n);
    n.args.forEach(visit);
    active.delete(n);
    seen.add(n);
    tape.push(n);
  }
  roots.forEach(visit);
  return tape;
}

// Relative-color division can multiply by a rounded reciprocal. Normalize the
// quotient into progress()'s unit interval to use its native direct division.
// Correct the cube-root estimate with a residual. Splitting the estimate at 7
// and 15 fractional bits keeps the leading products exact in binary32.
export function binary32Roots(roots) {
  const tape = ordered(roots), pool = new Map(), visited = new Map(), kinds = new Map();
  const make = (op, args, data = null) => {
    const key = JSON.stringify([op, data, ...args.map(n => n.id)]);
    if (!pool.has(key)) pool.set(key,{op,args,data,id:pool.size});
    return pool.get(key);
  };
  const op = (name,...args) => make(name,args.map(a => typeof a === 'number' ? make('const',[],Math.fround(a)) : a));
  const mul = (a,b) => op('mul',a,b), add = (a,b) => op('add',a,b), sub = (a,b) => op('sub',a,b);
  const div = (a,b) => op('div',a,b), power = e => op('pow',2,e);
  const abs = a => op('abs',a), sign = a => op('sign',a);
  function quotient(a,b) {
    if (b.op === 'const' && (b.data === 0 || Number.isInteger(Math.log2(Math.abs(b.data))))) return div(a,b);
    const q = div(a,b);
    const magnitude = abs(q);
    const e = op('floor',op('log2',op('max',magnitude,sub(1,abs(sign(q))))));
    const scale = power(add(e,1));
    return mul(mul(sign(a),sign(b)),mul(scale,op('progress',abs(a),0,mul(abs(b),scale))));
  }
  function cubeRoot(a) {
    const x = abs(a), e = op('floor',mul(op('log2',op('max',x,2**-126)),1/3));
    const z = div(x,power(mul(3,e))), y = op('pow',z,1/3);
    const h = mul(op('nearest',mul(128,y)),1/128), l = sub(y,h), h2 = mul(h,h);
    const mid = mul(op('nearest',mul(l,32768)),1/32768);
    const threeH2 = mul(3,h2);
    const leading = sub(sub(z,mul(h2,h)),mul(threeH2,mid));
    const tail = sub(leading,mul(threeH2,sub(l,mid)));
    const residual = sub(tail,mul(mul(l,l),add(mul(3,h),l)));
    const correction = div(residual,op('max',2**-24,mul(3,mul(y,y))));
    return mul(sign(a),mul(add(y,correction),power(e)));
  }
  function visit(n) {
    if (visited.has(n)) return visited.get(n);
    const args = n.args.map(visit);
    kinds.set(n,unitKind(n,kinds));
    if (n.op === 'pick' && kinds.get(n.args[0]) !== 2) args[0] = abs(sign(args[0]));
    const result = n.op === 'cbrt' ? cubeRoot(args[0]) : n.op === 'div' ? quotient(...args) :
      make(n.op,args,n.op === 'const' ? Math.fround(n.data) : n.data);
    visited.set(n,result);
    return result;
  }
  const lowered = roots.map(visit);
  // A rounded subtraction can cross zero and change an entire branch. Preserve
  // the source operations feeding that comparison, including shared ancestors.
  const marked = new Set();
  function mark(n) {
    if (marked.has(n)) return;
    marked.add(n);
    const binaryScale = a => a.op === 'const' && Number.isInteger(Math.log2(Math.abs(a.data)));
    const rounded = ['add','sub','div','cbrt','sqrt','hypot','log','pow'].includes(n.op)
      || (n.op === 'mul' && !n.args.some(binaryScale));
    if (rounded) visited.get(n).boundary = true;
    n.args.forEach(mark);
  }
  for (const n of tape) if (n.op === 'sign' && n.args[0].op === 'sub') mark(n);
  return lowered;
}

// Accept the arithmetic basic block of createColorIr, including registered numeric
// expressions. Raw CSS and style-dependent guards are not arithmetic instructions.
function scalarizeColorIr(ir, { roots, input = '--gamut-in' } = {}) {
  if (!ident.test(input)) throw new TypeError('Invalid input property');
  const pool = new Map(), rows = new Map(), numbers = new Map(), active = new Set();
  const declarations = new Map(ir.scalars.map(s => [ir.prefix + s.name, s]));
  const make = (op, args = [], data = null) => {
    const key = JSON.stringify([op, data, ...args.map(n => n.id)]);
    if (!pool.has(key)) pool.set(key, { id: pool.size, op, args, data });
    return pool.get(key);
  };
  const constant = x => make('const', [], x);
  const expr = (value, inputs) => {
    const ast = parseCssExpr(String(value).replace(/\$(\d+)/g, 'slot$1'));
    function read(a) {
      if (a.op === 'num') return constant(a.val);
      if (a.op === 'var') {
        const slot = /^slot(\d+)$/.exec(a.name);
        if (slot && inputs[+slot[1]]) return inputs[+slot[1]];
        const m = /^var\(\s*(--[\w-]+)\s*(?:,\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*)?\)$/i.exec(a.name);
        if (!m) throw new TypeError(`Unresolved scalar operand ${a.name}`);
        if (declarations.has(m[1])) return scalar(m[1]);
        return m[2] === undefined ? make('var', [], m[1]) : make('param', [], [m[1], Number(m[2])]);
      }
      return make(a.op, a.args.map(read));
    }
    return read(ast);
  };
  function scalar(name) {
    if (numbers.has(name)) return numbers.get(name);
    if (active.has(name)) throw new TypeError(`Cyclic scalar definition ${name}`);
    const {syntax, expr: value} = declarations.get(name);
    if (syntax !== '<number>') throw new TypeError(`Unsupported scalar syntax ${syntax}`);
    active.add(name);
    const result = expr(value, []);
    active.delete(name);
    numbers.set(name, result);
    return result;
  }
  for (const name of declarations.keys()) scalar(name);
  if (ir.nodes.some(([, , , , raw]) => raw)) throw new TypeError('Raw CSS is outside the arithmetic block');
  if (ir.nodes.length && ir.compile({lanes:4, roots:ir.nodes.map(row => row[0])}).guardedDecls.length) {
    throw new TypeError('Select an unconditional arithmetic block before vectorizing style guards');
  }
  rows.set('in', [0, 1, 2, 3].map(i => make('channel', [], { name: input, i, sourceSpace: ir.space })));
  for (const [name, ins, outs, stage, raw] of ir.nodes) {
    if (raw || (!ins.length && outs.some(x => /\$\d/.test(x)))) throw new TypeError(`Opaque color instruction ${name}: select its arithmetic block`);
    const values = ins.map(([from, i]) => {
      const v = rows.get(from)?.[i];
      if (!v) throw new TypeError(`Unknown color operand ${from}[${i}]`);
      return v;
    });
    const origin = stage ? stage.map(x => expr(x, values)) : values;
    const channels = outs.map(x => expr(x, origin));
    if (channels[3]) channels[3] = make('clamp', [constant(0), channels[3], constant(1)]);
    rows.set(name, channels);
  }
  const last = ir.nodes.at(-1)?.[0];
  const keys = roots ?? (last ? [last] : ir.scalars.slice(-3).map(s => s.name));
  const resolved = keys.flatMap(key => {
    const v = Array.isArray(key) ? rows.get(key[0])?.[key[1]] : rows.get(key) ?? numbers.get(ir.prefix + key);
    if (!v) throw new TypeError(`Unknown output ${key}`);
    return v;
  });
  return { roots: resolved };
}

// Same-op adjacency is a preference, not a legality test. Scheduling cuts by
// dependence depth below prevents cycles even when shared subtrees have many users.
function seedPairs(tape, roots, uses) {
  const id = new Map(tape.map((n, i) => [n, i]));
  const pairs = new Set(), queue = [];
  const key = (a, b) => id.get(a) * tape.length + id.get(b);
  const pair = (a, b) => {
    if (a === b || a.op !== b.op || a.args.length !== b.args.length || a.op === 'const' || a.op === 'var') return;
    if (id.get(a) > id.get(b)) [a, b] = [b, a];
    const k = key(a, b);
    if (!pairs.has(k)) { pairs.add(k); queue.push([a, b]); }
  };
  const inputs = new Map();
  for (const n of tape) if (n.op === 'channel') {
    const group = n.data.name + '/' + n.data.sourceSpace;
    if (!inputs.has(group)) inputs.set(group, []);
    inputs.get(group)[n.data.i] = n;
  }
  for (const row of [roots, ...inputs.values()]) {
    for (let i = 1; i < row.length; i++) if (row[i] && row[i - 1]) pair(row[i - 1], row[i]);
  }
  // Align commutative operands after interning (the autodiff builder sorts by id).
  for (let i = 0; i < queue.length; i++) {
    const [a, b] = queue[i];
    let args = b.args;
    if (['add', 'mul'].includes(a.op) && a.args[0].op !== args[0].op && a.args[0].op === args[1].op) args = [args[1], args[0]];
    a.args.forEach((n, j) => pair(n, args[j]));
    const users = uses.get(b) ?? [];
    for (const x of uses.get(a) ?? []) {
      // Pair corresponding uses; a broadcast with hundreds of users is not lane adjacency.
      const y = users.find(n => n !== x && n.op === x.op && n.args.length === x.args.length);
      if (y) pair(x, y);
    }
  }
  return (a, b) => pairs.has(id.get(a) < id.get(b) ? key(a, b) : key(b, a));
}

function unitKind(n, kind) {
  if (n.op === 'const') return n.data === 0 || n.data === 1 ? 2 : Number(n.data >= 0 && n.data <= 1);
  if (n.op === 'channel') return Number(n.data.i === 3);
  const [a, b, c] = n.args;
  if (n.op === 'abs' && a.op === 'sign') return 2;
  if (n.op === 'clamp' && a.data === 0 && c.data === 1) return b.op === 'sign' || kind.get(b) === 2 ? 2 : 1;
  if (n.op === 'max' && n.args.some(v => v.data === 0) && n.args.some(v => v.op === 'sign')) return 2;
  if (n.op === 'max' && a.data === 0 && b.op === 'min' && b.args.some(v => v.data === 1)) return 1;
  if (['mul', 'max', 'min'].includes(n.op)) return Math.min(...n.args.map(v => kind.get(v)));
  if (n.op === 'sub' && a.data === 1) return kind.get(b);
  if (n.op === 'pick') return Math.min(kind.get(b), kind.get(c));
  return 0;
}


// Inline small expression trees while their frontier fits the three numeric gather
// slots. Repeated operands count as one input. Leave large shared subtrees in SSA.
function cutTrees(tape, roots, uses) {
  const cuts = new Set(), leaves = new Map(), sizes = new Map();
  const refs = n => cuts.has(n) || n.op === 'channel' ? [n] : leaves.get(n);
  const size = n => cuts.has(n) ? 0 : sizes.get(n);
  for (const n of tape) {
    const footprint = () => unique(n.args.flatMap(refs));
    const work = () => 1 + n.args.reduce((s, a) => s + size(a), 0);
    let inputs = footprint();
    while (inputs.length > 3 || work() > 72) {
      const choices = n.args.filter(a => a.args.length && !cuts.has(a));
      if (!choices.length) break;
      choices.sort((a, b) => inputs.length > 3 ? refs(b).length - refs(a).length || size(b) - size(a) : size(b) - size(a));
      cuts.add(choices[0]);
      inputs = footprint();
    }
    if (n.boundary) cuts.add(n);
    leaves.set(n, inputs);
    sizes.set(n, n.args.length ? work() : 0);
    if (n.args.length && (uses.get(n)?.length ?? 0) > 1 && (inputs.length > 1 || work() > 3)) cuts.add(n);
  }
  // A cut discovered late can shrink an earlier tree's frontier.
  const frontiers = new Map();
  for (const n of roots) if (n.args.length) cuts.add(n);
  // Roots may themselves feed other roots.
  for (const n of tape) frontiers.set(n, unique(n.args.flatMap(a => cuts.has(a) || a.op === 'channel' ? [a] : frontiers.get(a))));
  return { cuts, frontiers };
}

function literal(x) {
  if (!Number.isFinite(x)) throw new TypeError('Expected a finite literal');
  if (x && Math.abs(x) < 1e-6) {
    // Scale dyadically before a deliberately unresolved WebKit color is serialized.
    const shift = Math.min(120, -Math.floor(Math.log2(Math.abs(x))));
    return `(${x * 2 ** shift}/${2 ** shift})`;
  }
  return String(x).replace(/^(-?)0\./, '$1.');
}

function expression(n, bindings) {
  const e = scalarExpression(n,bindings);
  // Keep the parsed calc tree grouped on engines that reassociate arithmetic.
  return !bindings.has(n) && ['add','sub','mul','div','pow','sqrt','hypot','log'].includes(n.op) ?
    `min(infinity,${e})` : e;
}
function scalarExpression(n, bindings) {
  if (bindings.has(n)) return bindings.get(n);
  if (n.op === 'const') return literal(n.data);
  if (n.op === 'param') return `var(${n.data[0]},${literal(n.data[1])})`;
  if (n.op === 'var') {
    const name = n.data.startsWith('--') ? n.data : '--' + n.data;
    if (!ident.test(name)) throw new TypeError('Invalid numeric input');
    return `var(${name})`;
  }
  if (n.op === 'channel') throw new Error('Unbound input channel');
  const args = n.args.map(x => expression(x, bindings)), [a, b, c] = args;
  if (n.op in binary) return `(${a}${binary[n.op]}${b})`;
  if (n.op === 'neg') return `(-1*${a})`;
  if (n.op === 'cbrt') return `(sign(${a})*pow(abs(${a}),1/3))`;
  if (n.op === 'pick') return `max(min(${b},3.402823466e38*(2*${a} - 1)),min(${c},3.402823466e38*(1 - 2*${a})))`;
  if (n.op === 'log2') return `log(${a},2)`;
  if (n.op === 'floor') return `round(down,${a},1)`;
  if (n.op === 'nearest') return `round(${a},1)`;
  return `${n.op}(${args.join(',')})`;
}

const math = e => e.startsWith('(') ? 'calc' + e : e;
const relative = (src, space, ch, alpha = '1') => {
  const head = space === 'oklab' ? `oklab(from ${src}` : `color(from ${src} ${space}`;
  return `${head} ${ch.map(math).join(' ')} / ${math(alpha)})`;
};

const customRef = /var\((--[\w-]+)\)/g;
const channelNames = expressions => new Set(expressions.join(' ').replace(/var\([^)]*\)/g,'').match(/[a-z]+/g));
function mixArms(css) {
  const start = css.indexOf(',')+1;
  let depth = 0, split = start;
  for (;split<css.length;split++) {
    const c = css[split];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (!depth && c === ',') break;
  }
  return [css.slice(start,split),css.slice(split+1,-1)];
}

// Forwarded operands occupy spare lanes speculatively. Follow actual channel
// reads from the output before paying to encode those lanes at a checkpoint.
function liveLanes(stages, value, space) {
  const needed = new Map(), all = [0,1,2,3];
  function read(css, lanes, target) {
    const name = /^var\((--[\w-]+)\)$/.exec(css)?.[1];
    if (name) {
      if (!needed.has(name)) needed.set(name,new Set());
      for (const i of lanes) needed.get(name).add(i);
    } else if (css.startsWith('color-mix(')) {
      const mask = unique([...lanes,3]);
      for (const arm of mixArms(css)) read(arm,mask,target);
    } else {
      const rel = parseRelativeColor(css);
      if (!rel) return;
      const kw = [...(SPACE_CHANNELS[rel.space] ?? ['r','g','b']),'alpha'];
      const outputs = [...rel.channels,rel.alpha ?? 'alpha'];
      const observed = rel.space !== target && lanes.some(i => i < 3) ? all : lanes;
      const symbols = channelNames(observed.map(i => outputs[i]));
      read(rel.origin,all.filter(i => symbols.has(kw[i])),rel.space);
    }
  }
  read(value,all,space);
  for (let i=stages.length-1;i>=0;i--) {
    const s = stages[i], lanes = needed.get(s.reg);
    if (!lanes) continue;
    read(s.value,[...lanes],space);
    s.channels = s.channels.map((x,j) => lanes.has(j) ? x : 'none');
    if (!lanes.has(3)) s.alpha = '1';
    const rel = parseRelativeColor(s.value);
    if (rel && rel.space === space) {
      s.value = relative(rel.origin,space,rel.channels.map((x,j) => lanes.has(j) ? x : 'none'),s.alpha);
    }
  }
}

// A registered <color> is substituted as text. Store the exponent and the two
// halves of a binary32 significand as integers, all exactly printable in six
// digits. Ordinary nested relative colors already deliver native float channels.
// Only break their expression trees when duplication or depth needs a checkpoint.
export function emitBinary32Registers(stages, value, { prefix, space, selector, output }, inline = false) {
  const kw = SPACE_CHANNELS[space], props = [], decls = [], formulas = new Map(), sizes = new Map();
  const projections = new Map(), reads = new Map();
  if (inline) {
    for (const css of [...stages.map(s => s.value),value]) for (const m of css.matchAll(customRef)) {
      reads.set(m[1],1+(reads.get(m[1]) ?? 0));
    }
  }
  const variable = name => `var(${name})`;
  const formula = (name, body) => {
    const key = prefix + '-' + name;
    formulas.set(key, body);
    return variable(key);
  };
  const property = (name, css) => {
    props.push(name);
    decls.push([name,css]);
  };
  // A gather often reads just one lane of a multi-lane checkpoint. Its own
  // decoded wire supplies that lane and the original alpha without a full join.
  function project(css) {
    if (css.startsWith('color-mix(')) {
      const [a,b] = mixArms(css);
      return `color-mix(in ${space},${project(a)},${project(b)})`;
    }
    const rel = parseRelativeColor(css);
    if (!rel || rel.space !== space) return css;
    const source = /^var\((--[\w-]+)\)$/.exec(rel.origin)?.[1];
    const wires = projections.get(source);
    let origin = rel.origin;
    if (wires) {
      const symbols = channelNames([...rel.channels,rel.alpha ?? 'alpha']);
      const lanes = rgb.filter(i => symbols.has(kw[i]));
      if (lanes.length === 1 && wires[lanes[0]]) origin = wires[lanes[0]];
    } else if (!source) origin = project(origin);
    return origin === rel.origin ? css : relative(origin,space,rel.channels,rel.alpha ?? 'alpha');
  }
  for (const {reg, value: original, channels, alpha = '1', transient} of stages) {
    const css = inline ? project(original) : original;
    const active = rgb.filter(i => !['none','0'].includes(channels[i]));
    let size = css.length, depth = 1;
    for (const match of css.matchAll(customRef)) {
      const child = sizes.get(match[1]);
      if (child) { size += child.size; depth = Math.max(depth, child.depth + 1); }
    }
    // A shared scalar is cheap to spill and expensive to expand at every use.
    // One-use expressions and vector rows can stay inline up to a byte budget.
    const budget = reads.get(reg) === 1 ? 4200 : active.length >= 2 ? 2400 : 0;
    if (transient || (inline && size <= budget && depth <= 8)) {
      decls.push([reg,css]);
      sizes.set(reg, {size, depth});
      continue;
    }
    if (!active.length) { property(reg, css); continue; }
    const source = active.length === 1 ? css : variable(reg + '-i');
    if (active.length > 1) decls.push([reg+'-i',css]);
    const wires = [];
    const arms = active.map((i, j) => {
      const k = kw[i], wire = reg + '-' + k;
      const mag = formula('a'+k, `max(abs(${k}),pow(2,-126))`);
      const ep = formula('p'+k, `round(nearest,log(${mag},2),1)`);
      const e = formula('e'+k, `clamp(-126,${ep} - max(0,sign(pow(2,${ep}) - ${mag})),127)`);
      const m = formula('m'+k, `calc(abs(${k})/pow(2,${e})*8388608)`);
      // Keep nonempty masks opaque even when the original predicate is false.
      const high = formula('h'+k,`calc(sign(${k})*(1 + round(down,${m}/4096,1)))`), low = formula('l'+k,`mod(${m},4096)`);
      property(wire, relative(source,space,[high,low,e],
        alpha === '1' ? '1' : '(.5 + .5*alpha)'));
      const [h,l,exp] = kw;
      const decode = formula('unpack',`calc(sign(${h})*((abs(${h}) - 1)*4096 + ${l})/8388608*pow(2,${exp}))`);
      if (inline && active.length > 1) {
        wires[i] = relative(variable(wire),space,rgb.map(lane => lane === i ? decode : 'none'),alpha === '1' ? '1' : '(2*alpha - 1)');
      }
      const mask = channels.map(x => x === '0' ? '0' : 'none');
      mask[i] = active.length === 3 && j === 2 ? `(2*${decode})` : decode;
      if (active.length === 3 && j === 0) mask[2] = '0';
      return relative(variable(wire),space,mask,alpha === '1' ? '1' : 'alpha');
    });
    const joined = arms.reduce((a,b) => `color-mix(in ${space},${a},${b})`);
    const decoded = alpha === '1' ? joined : relative(joined,space,channels.map((x,i) => x === 'none' ? x : kw[i]),'(2*alpha - 1)');
    decls.push([reg,decoded]);
    sizes.set(reg,{size:decoded.length,depth:1});
    if (wires.length) projections.set(reg,wires);
  }
  const definitions = [...formulas,...decls], used = new Set();
  if (inline) {
    value = project(value);
    const visit = s => { for (const m of s.matchAll(customRef)) used.add(m[1]); };
    visit(value);
    for (let i=definitions.length-1;i>=0;i--) {
      const [name,expr] = definitions[i];
      if (used.has(name)) visit(expr);
    }
  }
  const kept = name => !inline || used.has(name);
  const rules = props.filter(kept).map(name => `@property ${name}{syntax:'<color>';inherits:false;initial-value:transparent}`);
  const values = definitions.filter(([name]) => kept(name)).map(([name,expr]) => name+':'+expr);
  return rules.join('') + selector + '{' + [...values,output+':'+value].join(';') + '}';
}

// Each entry in locations is a physical register and lane. A mask
// always writes opaque alpha. Never consume the rounded output alpha of color-mix.
function gather(inputs, locations, kw, space) {
  const groups = new Map(), bindings = new Map();
  for (const n of inputs) {
    const loc = locations.get(n);
    if (!loc) throw new Error('Unscheduled input');
    if (!groups.has(loc.reg)) groups.set(loc.reg, []);
    groups.get(loc.reg).push([n, loc]);
  }
  if (groups.size === 1) {
    const [[reg, items]] = groups;
    for (const [n, loc] of items) bindings.set(n,kw[loc.i]);
    return { src: `var(${reg})`, bindings };
  }
  if (inputs.length > 3) throw new Error('Too many independent gather operands');
  const parts = [];
  let slot = 0;
  for (const [reg, items] of groups) {
    const mask = ['none', 'none', 'none'];
    for (const [n, loc] of items) {
      const ch = kw[loc.i];
      mask[slot] = ch === 'alpha' ? 'calc(alpha)' : ch;
      bindings.set(n,kw[slot++]);
    }
    parts.push(relative(`var(${reg})`, space, mask));
  }
  // Three disjoint masks need an explicit last slot. Firefox can drop a missing
  // component of the inner mix; double the outer component against a literal zero.
  if (parts.length === 3) {
    parts[0] = parts[0].replace(' none none /', ' none 0 /');
    const last = [...groups.values()][2][0][1];
    parts[2] = relative(`var(${last.reg})`, space, ['none', 'none', `(2*${kw[last.i]})`]);
  }
  return { src: parts.reduce((a, b) => a ? `color-mix(in ${space},${a},${b})` : b, ''), bindings };
}

// program: colorProgram/colorTask, an array of scalar roots, or a createColorIr
// arithmetic block. The first three outputs are numeric channels; an optional fourth
// is color alpha. A fractional internal alpha is an unregistered expression, so the
// next relative color consumes it before any registered-property serialization.
export function slpVectorize(program, options = {}) {
  const { prefix = '--gamut--sv', selector = '.gamut-slp', output = '--gamut-out',
    space = 'srgb-linear', rematerialize = 480 } = options;
  if (![prefix, output].every(x => ident.test(x)) || !['srgb-linear', 'xyz-d65'].includes(space)) throw new TypeError('Invalid SLP target');
  const source = program.nodes ? scalarizeColorIr(program, options) : Array.isArray(program) ? { roots: program } : program;
  if (!source.roots?.length || source.roots.length > 4) throw new TypeError('Expected one to four scalar outputs');
  const roots = binary32Roots(source.roots);
  const tape = ordered(roots), uses = new Map(), kind = new Map();
  for (const n of tape) {
    for (const a of n.args) {
      if (!uses.has(a)) uses.set(a, []);
      uses.get(a).push(n);
    }
    kind.set(n, unitKind(n, kind));
  }
  const adjacent = seedPairs(tape, roots, uses);
  const { cuts, frontiers } = cutTrees(tape, roots, uses);
  const kw = [...SPACE_CHANNELS[space], 'alpha'];
  const locations = new Map(), stages = [], sourceRegs = new Map();
  const register = (value, width, transient = false, channels = kw.slice(0,3), alpha = '1') => {
    const reg = prefix + stages.length.toString(36);
    stages.push({ reg, value, width, transient, channels, alpha });
    return reg;
  };
  for (const n of tape) if (n.op === 'channel') {
    const { name, sourceSpace, i } = n.data;
    if (!ident.test(name) || !Number.isInteger(i) || i < 0 || i > 3) throw new TypeError('Invalid color input');
    let reg = name;
    if (sourceSpace !== space) {
      const key = name + '/' + sourceSpace;
      if (!sourceRegs.has(key)) {
        const srcKw = SPACE_CHANNELS[sourceSpace] ?? (sourceSpace === 'display-p3' ? ['r', 'g', 'b'] : null);
        if (!srcKw) throw new TypeError(`Unsupported input space ${sourceSpace}`);
        const parts = srcKw.map((ch, j) => {
          const carrier = relative(`var(${name})`, sourceSpace, ['0', '0', '0'], `(.5 + .5*${ch}/(1 + abs(${ch})))`);
          const z = '(2*alpha - 1)';
          const decoded = `(${z}/(1 - abs(${z})))`;
          return relative(carrier, space, rgb.map(k => {
            if (k === j) return j === 2 ? `(2*${decoded})` : decoded;
            return j === 0 && k === 2 ? '0' : 'none';
          }));
        });
        const ab = `color-mix(in ${space},${parts[0]},${parts[1]})`;
        sourceRegs.set(key, register(`color-mix(in ${space},${ab},${parts[2]})`, 3));
      }
      reg = sourceRegs.get(key);
      if (i === 3) {
        // Color-space conversion does not transform opacity.
        reg = name;
      }
    }
    locations.set(n, { reg, i });
  }

  const depths = new Map(), levels = [];
  for (const n of tape) if (cuts.has(n)) {
    const inputs = frontiers.get(n);
    const depth = 1 + Math.max(-1, ...inputs.map(a => depths.get(a) ?? -1));
    depths.set(n, depth);
    (levels[depth] ??= []).push(n);
  }
  // Track short alternate expressions against earlier origins. Two values stored in
  // different registers may still be cheap sibling subtrees of a single packed color.
  // Bounded rematerialization also lets a register forward an operand in a spare lane.
  const copies = new Map(), partners = new Map();
  for (const inputs of [...cuts].map(n => frontiers.get(n)).concat([roots])) {
    for (const a of inputs) {
      if (!partners.has(a)) partners.set(a, new Map());
      for (const b of inputs) if (a !== b) partners.get(a).set(b, 1 + (partners.get(a).get(b) ?? 0));
    }
  }
  const remember = (n, reg, i) => {
    if (!copies.has(n)) copies.set(n, new Map());
    copies.get(n).set(reg,kw[i]);
  };
  for (const [n, loc] of locations) remember(n,loc.reg,loc.i);
  function alternatives(n, memo) {
    if (memo.has(n)) return memo.get(n);
    const found = new Map(copies.get(n)), args = n.args.filter(isValue);
    if (args.length && !n.boundary) {
      const byArg = args.map(a => alternatives(a, memo));
      for (const [reg] of byArg[0]) {
        if (found.has(reg) || !byArg.every(m => m.has(reg))) continue;
        const bindings = new Map(args.map((a, j) => [a, byArg[j].get(reg)]));
        const e = expression(n, bindings);
        if (e.length <= rematerialize) found.set(reg, e);
      }
    }
    memo.set(n, found);
    return found;
  }
  function origin(inputs, memo) {
    const fallback = () => gather(inputs, locations, kw, space);
    if (!inputs.length) return fallback();
    const choices = inputs.map(n => alternatives(n, memo));
    let best = null, cost = Infinity;
    for (const [reg] of choices[0]) {
      if (!choices.every(m => m.has(reg))) continue;
      const size = choices.reduce((s, m) => s + m.get(reg).length, 0);
      if (size < cost) {
        cost = size;
        best = { src: `var(${reg})`, bindings: new Map(inputs.map((n, j) => [n, choices[j].get(reg)])) };
      }
    }
    if (best) return best;
    if (inputs.length === 4) {
      const flag = inputs.find(n => kind.get(n) === 2);
      if (!flag) throw new RangeError('Four independent continuous operands need a shared color origin');
      const other = inputs.filter(n => n !== flag);
      const three = origin(other, memo);
      const loc = locations.get(flag);
      const b = relative(`var(${loc.reg})`, space, ['none','none','none'], `(.5 + .5*${kw[loc.i]})`);
      // Put the three values in ordinary RGB before giving their old alpha away.
      const projected = relative(three.src, space, other.map(n => three.bindings.get(n)), 'none');
      const result = new Map(other.map((n, i) => [n, kw[i]]));
      result.set(flag, '(2*alpha - 1)');
      return {src:`color-mix(in ${space},${projected},${b})`, bindings: result};
    }
    if (inputs.length === 3) {
      for (const i of rgb) {
        const j = (i + 1) % 3, k = (i + 2) % 3, tail = locations.get(inputs[k]);
        for (const [reg, left] of choices[i]) {
          const right = choices[j].get(reg);
          if (!right || reg === tail.reg || left.length + right.length > 150) continue;
          const a = relative(`var(${reg})`, space, [left, right, 'none']);
          const b = relative(`var(${tail.reg})`, space, ['none', 'none', kw[tail.i]]);
          return { src: `color-mix(in ${space},${a},${b})`, bindings: new Map([[inputs[i], kw[0]], [inputs[j], kw[1]], [inputs[k], kw[2]]]) };
        }
      }
    }
    return fallback();
  }
  const packs = new Map();
  for (const level of levels) {
    const memo = new Map();
    const rows = [];
    for (const n of level) {
      const ins = frontiers.get(n);
      const sources = ns => unique(ns.map(v => locations.get(v).reg)).length;
      let best = null, score = -Infinity;
      for (const row of rows) {
        if (row.out.length === 4 || (row.out.length === 3 && ![...row.out, n].some(v => kind.get(v)))) continue;
        const union = unique([...row.ins, ...ins]);
        const srcs = sources(union);
        if (union.length > 3 && srcs !== 1) continue;
        const savedMix = Math.max(0, sources(ins) - 1) + Math.max(0, sources(row.ins) - 1) - Math.max(0, srcs - 1);
        const friends = row.out.filter(v => adjacent(v, n)).length;
        if (savedMix < 0 && !friends) continue;
        const rank = 8 * savedMix + 4 * friends + ins.filter(a => row.ins.includes(a)).length;
        if (rank > score) { best = row; score = rank; }
      }
      if (!best) { best = { ins: [], out: [] }; rows.push(best); }
      best.ins = unique([...best.ins, ...ins]);
      best.out.push(n);
    }
    for (const { ins, out } of rows) {
      if (out.length === 4) {
        const i = out.findIndex(n => kind.get(n) === 2);
        const j = i < 0 ? out.findIndex(n => kind.get(n)) : i;
        [out[j], out[3]] = [out[3], out[j]];
      }
      const { src, bindings } = origin(ins, memo);
      const values = out.map(n => expression(n,bindings));
      const ch = rgb.map(j => values[j] ?? 'none');
      const alpha = values[3] ?? '1';
      const forwarded = [];
      if (src && out.length < 3) {
        const reg = src.startsWith('var(') ? src.slice(4, -1) : null;
        const candidates = new Map();
        for (const v of out) for (const [n, score] of partners.get(v) ?? []) {
          if (out.includes(n) || !locations.has(n)) continue;
          const e = bindings.get(n) ?? (reg && alternatives(n, memo).get(reg));
          if (e && e.length < 35) candidates.set(n, { n, e, score: score + (candidates.get(n)?.score ?? 0) });
        }
        for (const item of [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, 3 - out.length)) {
          const i = out.length + forwarded.length;
          ch[i] = item.e;
          forwarded.push({ ...item, i });
        }
      }
      const value = src ? relative(src, space, ch, alpha) : `color(${space} ${ch.map(math).join(' ')} / ${math(alpha)})`;
      const reg = register(value, out.length, out.length === 4 && kind.get(out[3]) !== 2, ch, alpha);
      packs.set(reg, out);
      out.forEach((n, i) => {
        locations.set(n, { reg, i });
        remember(n,reg,i);
      });
      for (const { n, i } of forwarded) remember(n,reg,i);
    }
  }
  const rootInputs = unique(roots.filter(isValue));
  // Independent continuous results may use alpha only on a shared, unrounded origin.
  const { src, bindings } = origin(rootInputs, new Map());
  const result = roots.map(n => expression(n, bindings));
  const ch = rgb.map(i => result[i] ?? '0'), alpha = result[3] ?? '1';
  const value = src ? relative(src, space, ch, alpha) : `color(${space} ${ch.map(math).join(' ')} / ${math(alpha)})`;
  const live = new Set(), refs = v => { for (const m of v.matchAll(/var\((--[\w-]+)\)/g)) live.add(m[1]); };
  refs(value);
  for (let i = stages.length - 1; i >= 0; i--) if (live.has(stages[i].reg)) refs(stages[i].value);
  const kept = stages.filter(s => live.has(s.reg));
  liveLanes(kept,value,space);
  const css = emitBinary32Registers(kept,value,{prefix,space,selector,output},true);
  return { css, selector, output, stages: kept, packs: kept.flatMap(s => packs.has(s.reg) ? [packs.get(s.reg)] : []) };
}
