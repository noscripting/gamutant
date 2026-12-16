// Pre-Schedule Algebraic Color-DAG Fusion Pass (`modules/dag/fuse.mjs`).
//

//   1. Opaque same-origin rectangular `color-mix()` fusion:
//      `color-mix(in S, A, B)` where both arms are opaque, complete, and derive
//      from the same origin `X` in unclamped rectangular space `S` collapses into
//      a single `rel(X, S, [wA*a + wB*b, ...], 1)` with exact linear coefficient
//      collection — reducing origin fan-out (2 -> 1) and eliminating `@property`
//      barriers + `color-mix()` hops before scheduling.
//   2. Single-use adjacent same-space `rel(rel(X, S, f), S, g)` composition:
//      When the inner `rel` has fan-out 1 (not shared, not pinned, not protected)
//      and both hops share an unclamped rectangular space `S`, substitute `f` into
//      `g` with exact constant/linear folding whenever weighted operand cost does
//      not grow and no transcendental/conditional is duplicated.
//
// Runs non-destructively on `Dag` via its hash-consed constructors before
// `scheduleDag()` computes barriers, so `lowerClass`, `lowerFn`, and `evalDag`
// inherit every fusion identically.
// SPDX-License-Identifier: MIT

import { SPACE_CHANNELS, refId } from './ir.mjs';
import { childIds } from './schedule.mjs';

// Rectangular spaces whose channels are unbounded in all three engines
// (Chrome 159, WebKit 27.2, Firefox 162). Excludes `oklab`/`lab` (L clamps at
// construction) and `rec2020`/`prophoto-rgb`/`a98-rgb` (WebKit negative clip).
const UNCLAMPED_RECT = new Set([
  'srgb',
  'srgb-linear',
  'display-p3',
  'display-p3-linear',
  'xyz-d65',
  'xyz-d50',
  'xyz',
]);

const HEAVY_OPS = new Set(['pow', 'exp', 'log', 'sqrt', 'hypot', 'sin', 'cos', 'atan2']);

// Extract constant numeric weight pair (wA, wB) when the CSS Color 5 mix
// percentages normalize with alpha multiplier === 1 (sum >= 1 or omitted).
function constantMixWeights(dag, node) {
  const { pA, pB } = node;
  if (pA === null && pB === null) return [0.5, 0.5];
  const aNode = pA !== null ? dag.nodes[pA] : null;
  const bNode = pB !== null ? dag.nodes[pB] : null;
  if (aNode && aNode.op !== 'num') return null;
  if (bNode && bNode.op !== 'num') return null;
  if (aNode && !bNode) {
    const v = aNode.val;
    if (v > 0 && v <= 1) return [v, 1 - v];
    return null;
  }
  if (!aNode && bNode) {
    const v = bNode.val;
    if (v > 0 && v <= 1) return [1 - v, v];
    return null;
  }
  const va = aNode.val, vb = bNode.val;
  if (va > 0 && vb > 0 && va + vb >= 1 - 1e-12) {
    const s = va + vb;
    return [va / s, vb / s];
  }
  return null;
}

// True CSS operand count + calc() depth + special-op counts for a numeric tree
// inside a single `rel()` scope (stopping at nested `rel` / color boundaries).
function exprProfile(dag, rootId) {
  if (rootId === null || rootId === undefined) return { operands: 0, depth: 0, heavy: 0, selects: 0 };
  const n = dag.nodes[rootId];
  if (n.op === 'num' || n.op === 'ch' || n.op === 'kw' || n.op === 'input') {
    return { operands: 1, depth: 0, heavy: 0, selects: 0 };
  }
  if (n.op === 'zeroNone') return { operands: 2, depth: 1, heavy: 0, selects: 0 };
  if (n.op === 'raw') return { operands: 4, depth: 1, heavy: 0, selects: 0 };
  if (n.op === 'select') return { operands: 12, depth: 1, heavy: 0, selects: 1 };
  if (n.op === 'op') {
    const isHeavy = HEAVY_OPS.has(n.name);
    let operands = isHeavy ? 1 : 0;
    let maxD = 0;
    let heavy = isHeavy ? 1 : 0;
    let selects = 0;
    for (const a of n.args) {
      const p = exprProfile(dag, a);
      operands += p.operands;
      if (p.depth > maxD) maxD = p.depth;
      heavy += p.heavy;
      selects += p.selects;
    }
    return { operands, depth: maxD + 1, heavy, selects };
  }
  return { operands: 2, depth: 1, heavy: 0, selects: 0 };
}

function relProfile(dag, node) {
  let operands = 0, depth = 0, heavy = 0, selects = 0;
  for (const c of [...node.channels, node.alpha]) {
    const p = exprProfile(dag, c);
    operands += p.operands;
    if (p.depth > depth) depth = p.depth;
    heavy += p.heavy;
    selects += p.selects;
  }
  return { operands, depth, heavy, selects };
}

// Exact algebraic multiplication: folds numeric factors and distributes over
// negation, preserving the existing constant precision (`minSf`).
function mkMul(dag, ...refs) {
  let coeff = 1;
  let minSf = 0;
  const factors = [];

  const pushFactor = (id) => {
    const n = dag.nodes[id];
    if (n.op === 'num') {
      coeff *= n.val;
      minSf = Math.max(minSf, n.type.minSf);
      return;
    }
    if (n.op === 'op' && n.name === 'neg') {
      coeff = -coeff;
      pushFactor(n.args[0]);
      return;
    }
    if (n.op === 'op' && n.name === 'mul') {
      for (const a of n.args) pushFactor(a);
      return;
    }
    factors.push(id);
  };

  for (const r of refs) {
    const id = typeof r === 'number' ? dag.num(r).id : refId(r);
    pushFactor(id);
  }
  const sf = minSf || 6;
  if (coeff === 0 || Object.is(coeff, -0)) return dag.num(0);
  if (factors.length === 0) return dag.num(coeff, sf);
  if (coeff === 1) {
    return factors.length === 1 ? dag._refs[factors[0]] : dag.op('mul', ...factors.map((id) => dag._refs[id]));
  }
  if (coeff === -1) {
    const body = factors.length === 1 ? dag._refs[factors[0]] : dag.op('mul', ...factors.map((id) => dag._refs[id]));
    return dag.neg(body);
  }
  return dag.op('mul', dag.num(coeff, sf), ...factors.map((id) => dag._refs[id]));
}

// Extract (coeff, baseKey, baseRef) for linear term collection inside `mkAdd`.
function splitScaledTerm(dag, id) {
  const n = dag.nodes[id];
  if (n.op === 'num') return { isConst: true, coeff: n.val, minSf: n.type.minSf, baseId: null };
  if (n.op === 'op' && n.name === 'neg') {
    const inner = splitScaledTerm(dag, n.args[0]);
    return { ...inner, coeff: -inner.coeff };
  }
  if (n.op === 'op' && n.name === 'mul') {
    let coeff = 1, minSf = 0;
    const rest = [];
    for (const a of n.args) {
      const an = dag.nodes[a];
      if (an.op === 'num') { coeff *= an.val; minSf = Math.max(minSf, an.type.minSf); }
      else rest.push(a);
    }
    if (rest.length === 0) return { isConst: true, coeff, minSf: minSf || 6, baseId: null };
    const baseRef = rest.length === 1 ? dag._refs[rest[0]] : dag.op('mul', ...rest.map((x) => dag._refs[x]));
    return { isConst: false, coeff, minSf: minSf || 6, baseId: baseRef.id };
  }
  return { isConst: false, coeff: 1, minSf: 6, baseId: id };
}

// Exact algebraic sum: flattens add/sub/neg, sums constants, and collects
// identical linear terms `k1 * x + k2 * x -> (k1 + k2) * x`.
function mkAdd(dag, ...refs) {
  let constSum = 0;
  let constSf = 0;
  const order = [];
  const terms = new Map(); // baseId -> { coeff, minSf }

  const pushTerm = (id, sign = 1) => {
    const n = dag.nodes[id];
    if (n.op === 'op' && n.name === 'add') {
      for (const a of n.args) pushTerm(a, sign);
      return;
    }
    if (n.op === 'op' && n.name === 'sub') {
      pushTerm(n.args[0], sign);
      pushTerm(n.args[1], -sign);
      return;
    }
    if (n.op === 'op' && n.name === 'neg') {
      pushTerm(n.args[0], -sign);
      return;
    }
    const s = splitScaledTerm(dag, id);
    const c = sign * s.coeff;
    if (c === 0) return;
    if (s.isConst) {
      constSum += c;
      constSf = Math.max(constSf, s.minSf);
      return;
    }
    const prev = terms.get(s.baseId);
    if (prev) {
      prev.coeff += c;
      prev.minSf = Math.max(prev.minSf, s.minSf);
    } else {
      order.push(s.baseId);
      terms.set(s.baseId, { coeff: c, minSf: s.minSf });
    }
  };

  for (const r of refs) {
    const id = typeof r === 'number' ? dag.num(r).id : refId(r);
    pushTerm(id, 1);
  }

  const out = [];
  for (const baseId of order) {
    const { coeff, minSf } = terms.get(baseId);
    if (Math.abs(coeff) < 1e-15) continue;
    if (coeff === 1) out.push(dag._refs[baseId]);
    else if (coeff === -1) out.push(dag.neg(dag._refs[baseId]));
    else out.push(mkMul(dag, dag.num(coeff, minSf), dag._refs[baseId]));
  }
  if (Math.abs(constSum) >= 1e-15) out.push(dag.num(constSum, constSf || 6));
  if (out.length === 0) return dag.num(0);
  if (out.length === 1) return out[0];
  return dag.op('add', ...out);
}

// Distribute scalar multiplication over a pure sum `k * (a + b) -> k*a + k*b`
// so affine compositions (`M2 * (M1 * v + t1) + t2`) collapse cleanly.
function mkScaled(dag, scale, exprRef, scaleSf = 6) {
  if (scale === 0) return dag.num(0);
  if (scale === 1) return exprRef;
  const n = dag.nodes[refId(exprRef)];
  if (n.op === 'num') return dag.num(scale * n.val, Math.max(scaleSf, n.type.minSf));
  if (n.op === 'op' && n.name === 'add') {
    return mkAdd(dag, ...n.args.map((a) => mkScaled(dag, scale, dag._refs[a], scaleSf)));
  }
  if (n.op === 'op' && n.name === 'sub') {
    return mkAdd(dag, mkScaled(dag, scale, dag._refs[n.args[0]], scaleSf), mkScaled(dag, -scale, dag._refs[n.args[1]], scaleSf));
  }
  if (n.op === 'op' && n.name === 'neg') {
    return mkScaled(dag, -scale, dag._refs[n.args[0]], scaleSf);
  }
  return mkMul(dag, dag.num(scale, scaleSf), exprRef);
}

// Substitute channel keywords inside a numeric DAG expression (`rel` scope).
function substChannels(dag, id, chMap, memo = new Map()) {
  if (id === null || id === undefined) return null;
  if (memo.has(id)) return memo.get(id);
  const n = dag.nodes[id];
  let res;
  if (n.op === 'ch') {
    const rep = chMap.get(n.name);
    res = rep !== undefined ? dag._refs[rep] : dag._refs[id];
  } else if (n.op === 'zeroNone') {
    const rep = chMap.get(n.name);
    if (rep === undefined) res = dag._refs[id];
    else {
      const rn = dag.nodes[rep];
      res = rn.op === 'ch' ? dag.zeroNone(rn.name) : dag._refs[rep];
    }
  } else if (n.op === 'op') {
    const subArgs = n.args.map((a) => substChannels(dag, a, chMap, memo));
    const changed = subArgs.some((r, i) => r.id !== n.args[i]);
    if (!changed) {
      res = dag._refs[id];
    } else if (n.name === 'add') {
      res = mkAdd(dag, ...subArgs);
    } else if (n.name === 'sub') {
      res = mkAdd(dag, subArgs[0], mkScaled(dag, -1, subArgs[1]));
    } else if (n.name === 'neg') {
      res = mkScaled(dag, -1, subArgs[0]);
    } else if (n.name === 'mul') {
      // If one side is a constant and the other is an add/sub, distribute so
      // affine matrices `M2 * (M1 * v + t1)` collect into one linear form.
      const constIdx = subArgs.findIndex((r) => dag.nodes[r.id].op === 'num');
      if (subArgs.length === 2 && constIdx >= 0) {
        const cn = dag.nodes[subArgs[constIdx].id];
        const k = cn.val;
        const other = subArgs[1 - constIdx];
        if (isAffineExpr(dag, other.id)) {
          res = mkScaled(dag, k, other, cn.type.minSf);
        } else {
          res = mkMul(dag, ...subArgs);
        }
      } else {
        res = mkMul(dag, ...subArgs);
      }
    } else if (n.name === 'div') {
      const denom = dag.nodes[subArgs[1].id];
      if (denom.op === 'num' && denom.val !== 0 && Number.isFinite(1 / denom.val)) {
        const numNode = dag.nodes[subArgs[0].id];
        if (numNode.op === 'num') res = dag.num(numNode.val / denom.val, Math.max(6, numNode.type.minSf, denom.type.minSf));
        else res = dag.op('div', subArgs[0], subArgs[1]);
      } else {
        res = dag.op('div', subArgs[0], subArgs[1]);
      }
    } else {
      res = dag.op(n.name, ...subArgs);
    }
  } else {
    // Inputs, literals, selects, raw, etc. are channel-free or opaque to channel subst.
    res = dag._refs[id];
  }
  memo.set(id, res);
  return res;
}

// Count channel keyword references inside a `rel` node's channels and alpha.
function scanChannelUses(dag, node) {
  const inChannels = new Map();
  const inAlpha = new Map();
  const walk = (nid, map) => {
    if (nid === null || nid === undefined) return;
    const n = dag.nodes[nid];
    if (n.op === 'ch' || n.op === 'zeroNone') {
      map.set(n.name, (map.get(n.name) ?? 0) + 1);
      return;
    }
    if (n.op === 'rel') return;
    for (const c of childIds(n)) walk(c, map);
  };
  for (const c of node.channels) walk(c, inChannels);
  walk(node.alpha, inAlpha);
  return { inChannels, inAlpha };
}

function isUnitProven(dag, id) {
  if (id === null || id === undefined) return false;
  const n = dag.nodes[id];
  if (n.op === 'ch' && n.name === 'alpha') return true;
  if (n.op === 'num') return n.val >= 0 && n.val <= 1;
  const r = n.type.range;
  return Boolean(r && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[0] >= 0 && r[1] <= 1);
}

function isCompleteOpaqueColor(dag, id) {
  const n = dag.nodes[id];
  if (n.type.kind !== 'color' || n.type.alpha !== 'opaque') return false;
  if (n.op === 'rel' || n.op === 'color') {
    return n.channels.every((c) => c !== null);
  }
  return n.type.noneSafe;
}

// Compute reachable post-order and fan-out across ALL roots (outputs, rootTokens, modifiers, optionalColors).
function collectAllReachable(dag) {
  const roots = [];
  for (const id of dag.outputs.values()) roots.push(id);
  for (const rt of dag.rootTokens) roots.push(rt.node);
  for (const mod of dag.modifiers) for (const d of mod.decls) roots.push(d.node);
  const opt = dag.meta.optionalColors;
  if (opt) {
    if (opt.signal !== undefined) roots.push(opt.signal);
    if (opt.nodes) for (const nid of opt.nodes) roots.push(refId(nid));
  }
  const collectMetaIds = (val, out) => {
    if (val === null || val === undefined) return;
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val < dag.nodes.length) { out.push(val); return; }
    if (typeof val === 'object') {
      if (typeof val.id === 'number' && dag.nodes[val.id]) { out.push(val.id); return; }
      if (Array.isArray(val) || val instanceof Set) { for (const x of val) collectMetaIds(x, out); return; }
      for (const v of Object.values(val)) collectMetaIds(v, out);
    }
  };
  if (dag.meta.modeNodes) collectMetaIds(dag.meta.modeNodes, roots);
  if (dag.meta.projection) collectMetaIds(dag.meta.projection, roots);

  const visited = new Set();
  const postOrder = [];
  const fanOut = new Map();
  const visit = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    const n = dag.nodes[id];
    for (const c of childIds(n)) {
      fanOut.set(c, (fanOut.get(c) ?? 0) + 1);
      visit(c);
    }
    postOrder.push(id);
  };
  for (const r of roots) {
    fanOut.set(r, (fanOut.get(r) ?? 0) + 1);
    visit(r);
  }
  return { postOrder, fanOut, roots };
}

// Rebuild a DAG node with rewritten child IDs via `dag`'s hash-consed builders.
function rebuildNode(dag, n, mapId) {
  const m = (id) => (id === null || id === undefined ? null : mapId(id));
  const mRef = (id) => (id === null || id === undefined ? null : dag._refs[mapId(id)]);
  switch (n.op) {
    case 'input': {
      const fb = m(n.fallback);
      if (fb === n.fallback) return n.id;
      return dag.input(n.name, {
        kind: n.type.kind,
        fallback: fb !== null ? dag._refs[fb] : null,
        defaultVal: n.defaultVal,
        ambient: n.type.ambient.includes(n.name),
        noBarrier: n.type.noBarrier,
        noneSafe: n.type.noneSafe,
        symbolic: n.type.symbolic,
        range: n.type.range,
        space: n.type.space,
        alpha: n.type.alpha,
        syntax: n.syntax,
      }).id;
    }
    case 'color': {
      const chs = n.channels.map(m);
      const al = m(n.alpha);
      if (al === n.alpha && chs.every((c, i) => c === n.channels[i])) return n.id;
      const built = dag.color(n.space, chs.map((c) => (c === null ? null : dag._refs[c])), al === null ? null : dag._refs[al]);
      return n.type.noBarrier ? dag.lockF64(built).id : built.id;
    }
    case 'op': {
      const args = n.args.map(m);
      if (args.every((a, i) => a === n.args[i])) return n.id;
      return dag.op(n.name, ...args.map((a) => dag._refs[a])).id;
    }
    case 'rel': {
      const src = m(n.src);
      const sp = typeof n.space === 'number' ? m(n.space) : n.space;
      const chs = n.channels.map(m);
      const al = m(n.alpha);
      if (src === n.src && sp === n.space && al === n.alpha && chs.every((c, i) => c === n.channels[i])) return n.id;
      const spArg = typeof sp === 'number' ? dag._refs[sp] : sp;
      const built = dag.rel(dag._refs[src], spArg, chs.map((c) => (c === null ? null : dag._refs[c])), al === null ? null : dag._refs[al]);
      return n.type.noBarrier ? dag.lockF64(built).id : built.id;
    }
    case 'mix': {
      const a = m(n.a), b = m(n.b);
      const sp = typeof n.space === 'number' ? m(n.space) : n.space;
      const pA = m(n.pA), pB = m(n.pB);
      if (a === n.a && b === n.b && sp === n.space && pA === n.pA && pB === n.pB) return n.id;
      const spArg = typeof sp === 'number' ? dag._refs[sp] : sp;
      const built = dag.mix(spArg, dag._refs[a], dag._refs[b], {
        pA: pA === null ? null : dag._refs[pA],
        pB: pB === null ? null : dag._refs[pB],
        hue: n.hue,
      });
      return n.type.noBarrier ? dag.lockF64(built).id : built.id;
    }
    case 'mixN': {
      const sp = typeof n.space === 'number' ? m(n.space) : n.space;
      let changed = sp !== n.space;
      const items = n.items.map((it) => {
        const c = m(it.color), p = m(it.pct);
        if (c !== it.color || p !== it.pct) changed = true;
        return { color: dag._refs[c], pct: p === null ? null : dag._refs[p] };
      });
      if (!changed) return n.id;
      const spArg = typeof sp === 'number' ? dag._refs[sp] : sp;
      const built = dag.mixN(spArg, items, { hue: n.hue });
      return n.type.noBarrier ? dag.lockF64(built).id : built.id;
    }
    case 'alphaFn': {
      const src = m(n.src), al = m(n.alpha);
      if (src === n.src && al === n.alpha) return n.id;
      const built = dag.alphaFn(dag._refs[src], al === null ? null : dag._refs[al]);
      return n.type.noBarrier ? dag.lockF64(built).id : built.id;
    }
    case 'lightDark': {
      const a = m(n.a), b = m(n.b);
      if (a === n.a && b === n.b) return n.id;
      return dag.lightDark(dag._refs[a], dag._refs[b]).id;
    }
    case 'select': {
      const fb = m(n.fallback);
      let changed = fb !== n.fallback;
      const brs = n.branches.map((b) => {
        const v = m(b.value);
        if (v !== b.value) changed = true;
        return { cond: b.cond, value: dag._refs[v] };
      });
      if (!changed) return n.id;
      return dag.select(brs, dag._refs[fb]).id;
    }
    case 'readback': {
      const cn = m(n.colorNode), ot = m(n.onTrue), of_ = m(n.onFalse);
      if (cn === n.colorNode && ot === n.onTrue && of_ === n.onFalse) return n.id;
      return dag.readback(dag._refs[cn], n.matchColor, dag._refs[ot], dag._refs[of_], {
        propHint: n.propHint,
        containerMatch: n.containerMatch,
      }).id;
    }
    case 'list': {
      const items = n.items.map(m);
      if (items.every((x, i) => x === n.items[i])) return n.id;
      return dag.list(...items.map((x) => dag._refs[x])).id;
    }
    case 'pin': {
      const src = m(n.src);
      if (src === n.src) return n.id;
      if (!n.pin) return dag.lockF64(dag._refs[src], n.reason).id;
      return dag.pin(dag._refs[src], {
        name: n.name,
        pin: true,
        reason: n.reason,
        initial: n.initial,
      }).id;
    }
    case 'guardNoneHue': {
      const src = m(n.src);
      if (src === n.src) return n.id;
      return dag.guardNoneHue(dag._refs[src], {
        space: n.space,
        preserveAlpha: n.preserveAlpha,
      }).id;
    }
    default:
      return n.id;
  }
}

// Attempt Pass 1: fuse opaque same-origin rectangular `mix(S, A, B)`.
function tryFuseMix(dag, node) {
  if (node.op !== 'mix' || typeof node.space !== 'string' || !UNCLAMPED_RECT.has(node.space) || node.hue) return null;
  const weights = constantMixWeights(dag, node);
  if (!weights) return null;
  const [wA, wB] = weights;
  const S = node.space;
  const chNames = SPACE_CHANNELS[S];
  const aNode = dag.nodes[node.a];
  const bNode = dag.nodes[node.b];
  if (!isCompleteOpaqueColor(dag, node.a) || !isCompleteOpaqueColor(dag, node.b)) return null;

  const armAIsRel = aNode.op === 'rel' && aNode.space === S && aNode.channels.every((c) => c !== null);
  const armBIsRel = bNode.op === 'rel' && bNode.space === S && bNode.channels.every((c) => c !== null);
  if (!armAIsRel && !armBIsRel) return null;

  const origA = armAIsRel ? aNode.src : node.a;
  const origB = armBIsRel ? bNode.src : node.b;
  if (origA !== origB) return null;

  const chA = armAIsRel ? aNode.channels.map((c) => dag._refs[c]) : chNames.map((c) => dag.ch(c));
  const chB = armBIsRel ? bNode.channels.map((c) => dag._refs[c]) : chNames.map((c) => dag.ch(c));

  const fusedChs = [0, 1, 2].map((i) => {
    if (chA[i].id === chB[i].id) return chA[i];
    return mkAdd(dag, mkScaled(dag, wA, chA[i]), mkScaled(dag, wB, chB[i]));
  });

  const fusedRef = dag.rel(dag._refs[origA], S, fusedChs, 1);
  const fusedNode = dag.nodes[fusedRef.id];
  const pFused = relProfile(dag, fusedNode);
  const pA = armAIsRel ? relProfile(dag, aNode) : { operands: 0, depth: 0, heavy: 0, selects: 0 };
  const pB = armBIsRel ? relProfile(dag, bNode) : { operands: 0, depth: 0, heavy: 0, selects: 0 };

  if (pFused.depth > 28) return null;
  if (pFused.heavy > pA.heavy + pB.heavy) return null;
  if (pFused.selects > pA.selects + pB.selects) return null;
  if (pFused.operands > pA.operands + pB.operands + 6) return null;

  return node.type.noBarrier ? dag.lockF64(fusedRef).id : fusedRef.id;
}

function isAffineExpr(dag, id) {
  if (id === null || id === undefined) return false;
  const n = dag.nodes[id];
  if (n.op === 'num' || n.op === 'ch') return true;
  if (n.op === 'op') {
    if (n.name === 'neg') return isAffineExpr(dag, n.args[0]);
    if (n.name === 'add' || n.name === 'sub') return n.args.every((a) => isAffineExpr(dag, a));
    if (n.name === 'mul' && n.args.length === 2) {
      const a = dag.nodes[n.args[0]], b = dag.nodes[n.args[1]];
      if (a.op === 'num') return isAffineExpr(dag, b.id);
      if (b.op === 'num') return isAffineExpr(dag, a.id);
    }
    if (n.name === 'div' && n.args.length === 2) {
      const b = dag.nodes[n.args[1]];
      return b.op === 'num' && b.val !== 0 && isAffineExpr(dag, n.args[0]);
    }
  }
  return false;
}

function isPureAffineRel(dag, node) {
  return node.channels.every((c) => c !== null && isAffineExpr(dag, c))
    && (node.alpha === null || isAffineExpr(dag, node.alpha));
}

function relTupleKey(node) {
  return `${node.space}:${node.channels.join(',')}`;
}

function isTrivialExpr(dag, id) {
  if (id === null || id === undefined) return true;
  const n = dag.nodes[id];
  return n.op === 'num' || n.op === 'ch';
}

function isLabLightnessSafe(dag, space, innerL, lUsed) {
  if (lUsed === 0) return true;
  if (innerL === null || innerL === undefined) return false;
  const n = dag.nodes[innerL];
  if (n.op === 'ch' && n.name === 'l') return true;
  const hi = space === 'lab' ? 100 : 1;
  if (n.op === 'num') return n.val >= 0 && n.val <= hi;
  const r = n.type.range;
  return Boolean(r && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[0] >= 0 && r[1] <= hi);
}

function canFuseSpace(dag, space, inner, inChannels, inAlpha) {
  if (typeof space !== 'string') return false;
  if (UNCLAMPED_RECT.has(space)) return true;
  if (space === 'oklab' || space === 'lab') {
    const lUsed = (inChannels.get('l') ?? 0) + (inAlpha.get('l') ?? 0);
    return isLabLightnessSafe(dag, space, inner.channels[0], lUsed);
  }
  return false;
}

function maxChannelOperands(dag, node) {
  let mx = 0;
  for (const c of [...node.channels, node.alpha]) {
    const ops = exprProfile(dag, c).operands;
    if (ops > mx) mx = ops;
  }
  return mx;
}

// Attempt Pass 2: compose single-use adjacent same-space `rel(rel(X, S, f), S, g)`.
// Sound for:
//   (a) Pure-affine pairs (arbitrary channel reuse when total operands do not grow), AND
//   (b) General 1-use chains (exp/pow/clamp/max/min/div/etc.) where every non-trivial
//       inner channel/alpha expression is referenced at most once in `outer`, so zero
//       operations are duplicated while eliminating an entire `color(from ...)` parse + resolve.
function tryFuseRel(dag, outer, fanOut, protectedIds, relTupleCounts, sharedSigs) {
  if (outer.op !== 'rel' || typeof outer.space !== 'string') return null;
  if (sharedSigs?.has(outer.id)) return null;
  const innerId = outer.src;
  if (protectedIds.has(innerId)) return null;
  if ((fanOut.get(innerId) ?? 0) !== 1) return null;
  const inner = dag.nodes[innerId];
  if (inner.op !== 'rel' || inner.space !== outer.space) return null;
  if (sharedSigs?.has(innerId)) return null;

  const S = outer.space;
  const chNames = SPACE_CHANNELS[S];
  if (!chNames) return null;
  const { inChannels, inAlpha } = scanChannelUses(dag, outer);
  if (!canFuseSpace(dag, S, inner, inChannels, inAlpha)) return null;

  const bothAffine = isPureAffineRel(dag, inner) && isPureAffineRel(dag, outer);
  const pInner = relProfile(dag, inner);
  const pOuter = relProfile(dag, outer);
  // Preserve hoisted multi-channel macros (e.g. shared 3x3 Bradford/quadrature matrices).
  if ((relTupleCounts.get(relTupleKey(outer)) ?? 0) >= 2 && pOuter.operands >= 8) return null;
  if ((relTupleCounts.get(relTupleKey(inner)) ?? 0) >= 2 && pInner.operands >= 8) return null;

  const chMap = new Map();
  for (let i = 0; i < 3; i++) {
    const nm = chNames[i];
    const used = (inChannels.get(nm) ?? 0) + (inAlpha.get(nm) ?? 0);
    if (used > 0 && inner.channels[i] === null) return null;
    if (!bothAffine && used > 1 && !isTrivialExpr(dag, inner.channels[i])) return null;
    if (inner.channels[i] !== null) chMap.set(nm, inner.channels[i]);
  }

  // Alpha clamping soundness: `inner` clamps its alpha to [0, 1].
  const alphaInCh = inChannels.get('alpha') ?? 0;
  const alphaInAl = inAlpha.get('alpha') ?? 0;
  const alphaUsed = alphaInCh + alphaInAl;
  if (!bothAffine && alphaUsed > 1 && !isTrivialExpr(dag, inner.alpha)) return null;

  let newAlpha;
  if (alphaUsed === 0) {
    newAlpha = outer.alpha === null ? null : substChannels(dag, outer.alpha, chMap);
  } else if (
    alphaInCh === 0
    && outer.alpha !== null
    && dag.nodes[outer.alpha].op === 'ch'
    && dag.nodes[outer.alpha].name === 'alpha'
  ) {
    newAlpha = inner.alpha === null ? null : dag._refs[inner.alpha];
  } else if (isUnitProven(dag, inner.alpha)) {
    chMap.set('alpha', inner.alpha);
    newAlpha = outer.alpha === null ? null : substChannels(dag, outer.alpha, chMap);
  } else {
    return null;
  }

  const newChannels = outer.channels.map((c) => (c === null ? null : substChannels(dag, c, chMap)));
  const fusedRef = dag.rel(dag._refs[inner.src], S, newChannels, newAlpha);
  const fusedNode = dag.nodes[fusedRef.id];

  const pFused = relProfile(dag, fusedNode);

  // Guard against depth blowup, Chrome flat-term cap, or operation duplication.
  if (pFused.depth > 22) return null;
  if (maxChannelOperands(dag, fusedNode) > 28) return null;
  if (pFused.heavy > pInner.heavy + pOuter.heavy) return null;
  if (pFused.selects > pInner.selects + pOuter.selects) return null;
  if (pFused.operands > pInner.operands + pOuter.operands) return null;

  const preserveLock = outer.type.noBarrier || inner.type.noBarrier;
  return preserveLock ? dag.lockF64(fusedRef).id : fusedRef.id;
}

/**
 * Run fixed-point algebraic fusion on `dag` in-place (idempotent).
 * Returns stats `{ passes, mixFused, relFused }`.
 */
export function fuseDag(dag, { maxPasses = 24, fuseAffine = false, protectedRelIds = null } = {}) {
  if (dag._fused) return dag._fuseStats;
  let totalMix = 0, totalRel = 0, passes = 0;

  for (let pass = 0; pass < maxPasses; pass++) {
    const { postOrder, fanOut } = collectAllReachable(dag);
    const protectedIds = new Set();
    for (const id of dag.outputs.values()) protectedIds.add(id);
    for (const rt of dag.rootTokens) protectedIds.add(rt.node);
    for (const mod of dag.modifiers) for (const d of mod.decls) protectedIds.add(d.node);
    const opt = dag.meta.optionalColors;
    if (opt) {
      if (opt.signal !== undefined) protectedIds.add(opt.signal);
      if (opt.nodes) for (const nid of opt.nodes) protectedIds.add(refId(nid));
    }
    const protectMeta = (val) => {
      if (val === null || val === undefined) return;
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val < dag.nodes.length) { protectedIds.add(val); return; }
      if (typeof val === 'object') {
        if (typeof val.id === 'number' && dag.nodes[val.id]) { protectedIds.add(val.id); return; }
        if (Array.isArray(val) || val instanceof Set) { for (const x of val) protectMeta(x); return; }
        for (const v of Object.values(val)) protectMeta(v);
      }
    };
    if (dag.meta.modeNodes) protectMeta(dag.meta.modeNodes);
    if (dag.meta.projection) protectMeta(dag.meta.projection);

    const remap = new Map();
    const mapId = (id) => remap.get(id) ?? id;
    const relTupleCounts = new Map();
    for (const id of postOrder) {
      const n = dag.nodes[id];
      if (n.op === 'rel' && typeof n.space === 'string') {
        const k = relTupleKey(n);
        relTupleCounts.set(k, (relTupleCounts.get(k) ?? 0) + 1);
      }
    }
    let passMix = 0, passRel = 0;

    for (const id of postOrder) {
      const orig = dag.nodes[id];
      let curId = rebuildNode(dag, orig, mapId);
      let curNode = dag.nodes[curId];

      // Pass 1: opaque same-origin rectangular mix fusion
      const mixRep = tryFuseMix(dag, curNode);
      if (mixRep !== null && mixRep !== curId) {
        curId = mixRep;
        curNode = dag.nodes[curId];
        passMix++;
      }

      // Pass 2: compose single-use adjacent pure-affine `rel(rel)` chains
      // once branch fusion has collapsed same-origin forks (or when opted in).
      if ((fuseAffine || totalMix > 0 || passMix > 0) && curNode.op === 'rel' && !remap.has(orig.src)) {
        const relRep = tryFuseRel(dag, curNode, fanOut, protectedIds, relTupleCounts, protectedRelIds);
        if (relRep !== null && relRep !== curId) {
          curId = relRep;
          passRel++;
        }
      }

      if (curId !== id) remap.set(id, curId);
    }

    if (passMix === 0 && passRel === 0) break;

    // Update all external root pointers on `dag`.
    for (const [k, oid] of [...dag.outputs.entries()]) {
      const nid = mapId(oid);
      if (nid !== oid) dag.outputs.set(k, nid);
    }
    for (const rt of dag.rootTokens) rt.node = mapId(rt.node);
    for (const mod of dag.modifiers) {
      for (const d of mod.decls) d.node = mapId(d.node);
    }
    if (opt) {
      if (opt.signal !== undefined) opt.signal = mapId(opt.signal);
      if (opt.nodes instanceof Set) {
        const next = new Set();
        for (const x of opt.nodes) next.add(typeof x === 'number' ? mapId(x) : dag._refs[mapId(refId(x))]);
        opt.nodes = next;
      } else if (Array.isArray(opt.nodes)) {
        opt.nodes = opt.nodes.map((x) => (typeof x === 'number' ? mapId(x) : dag._refs[mapId(refId(x))]));
      }
    }
    const remapMeta = (val) => {
      if (val === null || val === undefined) return val;
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val < dag.nodes.length) return mapId(val);
      if (typeof val === 'object') {
        if (typeof val.id === 'number' && dag.nodes[val.id]) return dag._refs[mapId(val.id)];
        if (Array.isArray(val)) return val.map(remapMeta);
        if (val instanceof Set) return new Set([...val].map(remapMeta));
        for (const k of Object.keys(val)) val[k] = remapMeta(val[k]);
        return val;
      }
      return val;
    };
    if (dag.meta.modeNodes) dag.meta.modeNodes = remapMeta(dag.meta.modeNodes);
    if (dag.meta.projection) dag.meta.projection = remapMeta(dag.meta.projection);

    totalMix += passMix;
    totalRel += passRel;
    passes++;
  }

  dag._fused = true;
  dag._fuseStats = { passes, mixFused: totalMix, relFused: totalRel };
  return dag._fuseStats;
}
