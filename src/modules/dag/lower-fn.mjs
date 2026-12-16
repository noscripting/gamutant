// Native Chrome `@function` Emitter for the Typed Color-Math DAG (`modules/dag/lower-fn.mjs`).
//
// Lowers the EXACT SAME scheduled DAG into standalone `@function` definitions:
//   - Zero hand-ported `fn-wiring.mjs` copies — mathematically identical to `lowerClass()`
//   - Depth-indexed typed barrier helpers (`--gamut--dc0`, `--gamut--dc1`, ...) guarantee strictly
//     increasing helper depth along every dependency edge -> ZERO Blink hash-order false cycles
//     by mathematical construction!
//   - `select` (media / style) lowers directly to native Chrome `if(...)`
//   - `guardNoneHue` lowers to zero-cost identity (Chrome does not have WebKit Q3)
//   - Preserves exact per-constant `minSf` (zero hardcoded `VERIFIED_FLOAT_SF` tables)
// SPDX-License-Identifier: MIT

import { emitColorOrAny, emitNumExpr } from './lower-class.mjs';
import { childIds, usesRelativeChannel } from './schedule.mjs';
import { FN_SUPPORTS } from '../common.mjs';

// Shared depth-indexed typed identity evaluator pool for `@function` barrier lowering.
// Because a barrier at DAG barrier-depth `d` calls `--gamut--dc<d>` (or `--gamut--dn<d>`),
// and every upstream barrier has strictly smaller depth `< d`, Blink's hash-table local evaluation
// order can NEVER hit a false reentrancy cycle!
export class DagFnPool {
  constructor(prefix = '--gamut--d') {
    this.prefix = prefix;
    this.colorDepths = new Set();
    this.numDepths = new Set();
  }

  colorEval(depth, expr) {
    this.colorDepths.add(depth);
    return `${this.prefix}c${depth}(${expr})`;
  }

  numEval(depth, expr) {
    this.numDepths.add(depth);
    return `${this.prefix}n${depth}(${expr})`;
  }

  emit() {
    const out = [];
    for (const d of [...this.colorDepths].sort((a, b) => a - b)) {
      out.push(`@function ${this.prefix}c${d}(--v <color>) returns <color> { result: var(--v); }`);
    }
    for (const d of [...this.numDepths].sort((a, b) => a - b)) {
      out.push(`@function ${this.prefix}n${d}(--v <number>) returns <number> { result: var(--v); }`);
    }
    return out.join('\n');
  }
}

// Compute barrier depth for every scheduled barrier (0 for barriers with no upstream barriers,
// 1 + max(upstream barrier depth) otherwise). Strictly monotonic along every DAG edge!
function computeBarrierDepths(dag, postOrder, barriers, resolveSupports = null) {
  const maxUpstream = new Map();
  const bDepth = new Map();
  for (const id of postOrder) {
    let up = -1;
    for (const rawC of childIds(dag.nodes[id])) {
      const c = resolveSupports ? resolveSupports(rawC) : rawC;
      const cd = barriers.has(c) ? bDepth.get(c) : (maxUpstream.get(c) ?? -1);
      if (cd > up) up = cd;
    }
    if (barriers.has(id)) {
      const d = up + 1;
      bDepth.set(id, d);
      maxUpstream.set(id, d);
    } else {
      maxUpstream.set(id, up);
    }
  }
  return bDepth;
}

/**
 * Lower a scheduled DAG into a standalone Chrome `@function` definition.
 * @param {import('./ir.mjs').Dag} dag
 * @param {ReturnType<import('./schedule.mjs').scheduleDag>} sched
 * @param {DagFnPool} pool
 * @param {object} opts { fnName, args, returnType, fallback, outProp, rootTokenDefaults, extraReachIds, overrideResultExpr }
 */
export function lowerFn(dag, sched, pool, opts = {}) {
  const fnName = opts.fnName ?? `--gamut-${dag.name}`;
  const outProp = opts.outProp ?? [...dag.outputs.keys()][0];
  const outId = dag.outputs.get(outProp);
  const outNode = dag.nodes[outId];
  const returnType = opts.returnType ?? (outNode.type.kind === 'color' ? '<color>' : outNode.type.kind === 'num' ? '<number>' : 'type(*)');
  const fallback = opts.fallback ?? (returnType === '<color>' ? 'transparent' : '0');
  const args = opts.args ?? [...dag.inputs.keys()];

  // Chrome @function runs inside FN_SUPPORTS (`if()` + `alpha()` + not-firefox):
  //   1. Resolve supports-only `select` statically for Chrome.
  //   2. Resolve non-parameter private class-only modifier hooks (`--gamut--*`) directly to their fallback/default
  //      so standalone `@function` definitions have ZERO unbound free private variables!
  const CHROME_SUPPORTS = new Set(['alpha', 'if', 'not-firefox', 'alpha-not-firefox']);
  const isWebkitSplitSelect = (n) => opts.normalizeHue && n.op === 'select'
    && n.branches.length === 1 && n.branches[0].cond.kind === 'supports' && n.branches[0].cond.feature === 'alpha-not-firefox';
  const paramNames = new Set(args.map((a) => /^(--[\w-]+)/.exec(a.trim())?.[1]).filter(Boolean));
  const resolveSupportsBase = (id) => {
    const n = dag.nodes[id];
    if (n.op === 'select' && opts.styleValues && n.branches.every(({ cond }) =>
      cond.kind === 'style' && Object.hasOwn(opts.styleValues, cond.prop))) {
      const branch = n.branches.find(({ cond }) => opts.styleValues[cond.prop] === cond.value);
      return resolveSupportsBase(branch ? branch.value : n.fallback);
    }
    if (n.op === 'select' && n.branches.every((b) => b.cond.kind === 'supports')) {
      if (isWebkitSplitSelect(n)) return id;
      for (const b of n.branches) if (CHROME_SUPPORTS.has(b.cond.feature)) return resolveSupportsBase(b.value);
      return resolveSupportsBase(n.fallback);
    }
    if (n.op === 'input' && n.name.startsWith('--gamut--') && !paramNames.has(n.name) && n.fallback !== null) {
      return resolveSupportsBase(n.fallback);
    }
    return id;
  };
  // Collapse pure passthrough barriers (a `pin` whose resolved source is ALREADY a same-kind barrier
  // with compatible fallback, e.g. `lmsEff` wrapping `lr` in `spectral-31`) to avoid redundant double
  // `--gamut--dcN(--gamut--dcM(...))` calls and inflated barrier depths.
  const resolveSupports = (id) => {
    const rid = resolveSupportsBase(id);
    if (sched.barriers.has(rid)) {
      const n = dag.nodes[rid];
      if (n.op === 'pin') {
        const src = resolveSupports(n.src);
        if (
          src !== rid
          && sched.barriers.has(src)
          && dag.nodes[src].type.kind === n.type.kind
          && (n.initial == null || (dag.nodes[src].op === 'pin' && dag.nodes[src].initial === n.initial))
        ) {
          return src;
        }
      }
    }
    return rid;
  };

  // Reachability & fan-out AFTER resolving Chrome supports-only selects, class-only hooks, and passthrough barriers,
  // so untaken supports branches and other-output subgraphs (e.g. --gamut-cmyk-from inside
  // soft-proof) are dead, while private auxiliary outputs (`--_*`, e.g. `--_bad`) stay alive.
  const resolvedFanOut = new Map();
  const fnReach = new Set();
  const visitFn = (rawId) => {
    const id = resolveSupports(rawId);
    resolvedFanOut.set(id, (resolvedFanOut.get(id) ?? 0) + 1);
    if (fnReach.has(id)) return;
    fnReach.add(id);
    const n = dag.nodes[id];
    if (n.op === 'raw' && /var\(--_b\d+/.test(n.cssExpr)) {
      for (const bid of sched.barriers) visitFn(bid);
    }
    for (const c of childIds(n)) visitFn(c);
  };
  visitFn(outId);
  if (opts.extraReachIds) {
    for (const eid of opts.extraReachIds) visitFn(eid);
  }
  for (const [k, oid] of dag.outputs) {
    if (k.startsWith('--_')) visitFn(oid);
  }

  // Compute barrier depths ONLY over barriers reachable in this `@function` (tighter depth indices -> fewer --gamut--d* helpers!).
  const fnReachBarriers = new Set();
  for (const id of sched.barriers) {
    if (fnReach.has(id)) fnReachBarriers.add(id);
  }
  const bDepth = computeBarrierDepths(dag, sched.postOrder, fnReachBarriers, resolveSupports);

  // Assign local names for reachable barriers + profitable high-fan-out intermediates (including relative-channel macros!).
  const localName = new Map();
  const localFallback = new Map();
  const canFailFromInput = (startId) => {
    const seen = new Set();
    const n0 = dag.nodes[startId];
    const stack = [resolveSupports(n0.op === 'pin' ? n0.src : startId)];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (localFallback.has(cur)) continue;
      const cn = dag.nodes[cur];
      if (cn.op === 'input' || cn.op === 'raw') return true;
      for (const rawC of childIds(cn)) stack.push(resolveSupports(rawC));
    }
    return false;
  };
  let bIdx = 0, uIdx = 0;
  for (const id of sched.postOrder) {
    if (!fnReachBarriers.has(id)) continue;
    localName.set(id, `--_b${bIdx++}`);
    const bn = dag.nodes[id];
    if (bn.op === 'pin' && bn.initial != null && (bn.reason?.startsWith('fl5-') || canFailFromInput(id))) {
      localFallback.set(id, String(bn.initial));
    }
  }
  const mkRef = (selfId) => (id) => {
    const rid = resolveSupports(id);
    if (rid === selfId) return null;
    const rn = dag.nodes[rid];
    if (rn.op === 'input' && rn.name.startsWith('--gamut--') && !paramNames.has(rn.name) && rn.fallback === null && rn.defaultVal !== null) {
      return String(rn.defaultVal);
    }
    const nm = localName.get(rid);
    if (nm) {
      const fb = localFallback.get(rid);
      return fb != null ? `var(${nm}, ${fb})` : `var(${nm})`;
    }
    if (rid !== id) return emitColorOrAny(dag, rid, mkRef(rid), { topExpr: false });
    return null;
  };
  for (const id of sched.postOrder) {
    if (!fnReach.has(id)) continue;
    const n = dag.nodes[id];
    if (localName.has(id) || id === outId) continue;
    const isNonSupportsSelect = n.op === 'select' && (!n.branches.every((b) => b.cond.kind === 'supports') || isWebkitSplitSelect(n));
    const fo = resolvedFanOut.get(id) ?? 0;
    if (isNonSupportsSelect || (opts.normalizeHue && n.op === 'guardNoneHue')) {
      localName.set(id, `--_u${uIdx++}`);
    } else if (
      fo >= 2
      && n.op !== 'input' && n.op !== 'num' && n.op !== 'kw' && n.op !== 'ch' && n.op !== 'zeroNone'
      && n.op !== 'pin' && n.op !== 'guardNoneHue'
    ) {
      const isRelCh = usesRelativeChannel(dag, id);
      if (!isRelCh || n.type.kind === 'num') {
        const probe = emitColorOrAny(dag, id, mkRef(id), { topExpr: true });
        if ((fo - 1) * probe.length > 12 * (fo + 1) + (isRelCh ? 20 : 6)) {
          localName.set(id, `--_u${uIdx++}`);
        }
      }
    }
  }

  // Root token substitutions (e.g. --gamut-d65 -> color(xyz ...)) so standalone @function works without :root!
  const rootMap = new Map();
  for (const { name, node } of dag.rootTokens) {
    rootMap.set(name, emitColorOrAny(dag, node, () => null, { topExpr: true }));
  }

  // Optional `none` parameter sentinels (`'--foo none'`): passing CSS `none` binds `--foo: none`
  // (not `initial`), so `var(--foo, default)` would read `none` -> IACVT. Normalize each `none`-sentinel
  // parameter once via `--_p<k>: if(style(--foo: none): initial; else: var(--foo));` and redirect body reads!
  const noneSentinelMap = new Map();
  let pIdx = 0;
  for (const a of args) {
    if (a.endsWith(' none')) {
      const pName = a.slice(0, -5).trim();
      noneSentinelMap.set(pName, `--_p${pIdx++}`);
    }
  }
  const rewriteNoneSentinels = (expr) => {
    let s = expr;
    for (const [orig, alias] of noneSentinelMap) {
      s = s.replace(new RegExp(`\\bvar\\(${orig.replace(/-/g, '\\-')}(?=[,)])`, 'g'), `var(${alias}`);
    }
    return s;
  };

  // Track which nodes are guaranteed opaque (never transparent on IACVT) so `/ 1` is kept on transparent-fallback barriers.
  const opaqueBarriers = new Set();
  for (let i = 0; i < dag.nodes.length; i++) {
    if (fnReachBarriers.has(i)) {
      const bn = dag.nodes[i];
      if (bn.type.kind === 'color' && bn.op === 'pin' && bn.initial != null && bn.initial !== 'transparent') {
        opaqueBarriers.add(i);
      }
    } else if (dag.nodes[i].type.alpha === 'opaque') {
      opaqueBarriers.add(i);
    }
  }

  // Dry-run count of repeated `rel` channel tuples inside this `@function` body so repeated
  // 3-channel relative-color transforms hoist into local `--_rN` macros (cuts `dist/fn.css` dramatically!).
  const relCounts = new Map();
  for (const id of sched.postOrder) {
    if (!localName.has(id)) continue;
    const n = dag.nodes[id];
    const targetId = resolveSupports(n.op === 'pin' ? n.src : id);
    emitColorOrAny(dag, targetId, mkRef(id), { topExpr: true, opaqueBarriers, relCounts });
  }
  if (!opts.overrideResultExpr) {
    if (outNode.op === 'readback') {
      emitColorOrAny(dag, outNode.onTrue, mkRef(outId), { topExpr: true, opaqueBarriers, relCounts });
      emitColorOrAny(dag, outNode.onFalse, mkRef(outId), { topExpr: true, opaqueBarriers, relCounts });
    } else {
      emitColorOrAny(dag, resolveSupports(outId), mkRef(-1), { topExpr: true, opaqueBarriers, relCounts });
    }
  }
  const relMacros = new Map();
  const bodyLines = [];
  for (const [orig, alias] of noneSentinelMap) {
    bodyLines.push(`    ${alias}: if(style(${orig}: none): initial; else: var(${orig}));`);
  }
  let rIdx = 0;
  for (const tuple of dag.meta.fnChannelTuples ?? []) {
    const channels = tuple.channels.map(ch => emitNumExpr(dag, ch.id, mkRef(-1), { topChannel: true }));
    const body = [tuple.space, ...channels].join(' ');
    if (!relCounts.has(body)) continue;
    const alias = `--_r${rIdx++}`;
    relMacros.set(body, alias);
    bodyLines.push(`    ${alias}: ${tuple.value};`);
  }
  for (const [body, cnt] of relCounts) {
    if (relMacros.has(body)) continue;
    if (cnt >= 2 && (cnt - 1) * body.length > 10 * (cnt + 1) + 10) {
      const mName = `--_r${rIdx++}`;
      relMacros.set(body, mName);
      let mExpr = body;
      for (const [rk, rv] of rootMap) mExpr = mExpr.replaceAll(`var(${rk})`, rv);
      mExpr = rewriteNoneSentinels(mExpr);
      bodyLines.push(`    ${mName}: ${mExpr};`);
    }
  }
  const emitOpts = { topExpr: true, opaqueBarriers, relMacros };

  // Emit local declarations in topological order (wrapping scheduled barriers with depth-indexed typed evaluators).
  for (const id of sched.postOrder) {
    if (!localName.has(id)) continue;
    const nm = localName.get(id);
    const n = dag.nodes[id];
    const targetId = resolveSupports(n.op === 'pin' ? n.src : id);
    let expr = emitColorOrAny(dag, targetId, mkRef(id), emitOpts);
    if (n.type.kind === 'num' && expr.startsWith('if(')) expr = `calc(${expr})`;
    for (const [rk, rv] of rootMap) expr = expr.replaceAll(`var(${rk})`, rv);
    expr = rewriteNoneSentinels(expr);
    if (isWebkitSplitSelect(n)) {
      let chExpr = emitColorOrAny(dag, resolveSupports(n.branches[0].value), mkRef(id), emitOpts);
      let wkExpr = emitColorOrAny(dag, resolveSupports(n.fallback), mkRef(id), emitOpts);
      for (const [rk, rv] of rootMap) {
        chExpr = chExpr.replaceAll(`var(${rk})`, rv);
        wkExpr = wkExpr.replaceAll(`var(${rk})`, rv);
      }
      chExpr = rewriteNoneSentinels(chExpr);
      wkExpr = rewriteNoneSentinels(wkExpr);
      bodyLines.push(`    ${nm}: ${chExpr};`, `    @supports ${opts.normalizeHue} { ${nm}: ${wkExpr}; }`);
      continue;
    }
    if (opts.normalizeHue && n.op === 'guardNoneHue') {
      const wk = opts.normalizeLab ? `oklab(from --gamut--missing-hue(${expr}) l a b / 1)` : `--gamut--missing-hue(${expr})`;
      bodyLines.push(`    ${nm}: ${expr};`, `    @supports ${opts.normalizeHue} { ${nm}: ${wk}; }`);
      continue;
    }
    const untypedWhen = dag.meta.untypedColorWhen?.get(id);
    if (untypedWhen && fnReachBarriers.has(id)) {
      const held = `${nm}-held`;
      bodyLines.push(`    ${held}: ${pool.colorEval(bDepth.get(id), expr)};`, `    ${nm}: var(${held});`,
        `    @supports ${untypedWhen} { ${held}: transparent; ${nm}: ${expr}; }`);
      continue;
    }
    if (fnReachBarriers.has(id)) {
      const d = bDepth.get(id);
      if (n.type.kind === 'color') expr = pool.colorEval(d, expr);
      else if (n.type.kind === 'num') expr = pool.numEval(d, expr);
    }
    bodyLines.push(`    ${nm}: ${expr};`);
  }

  // Emit result expression (with native if() for readback/select)
  let resultExpr;
  if (opts.overrideResultExpr) {
    resultExpr = opts.overrideResultExpr(mkRef(-1), { localName, dag, resolveSupports });
  } else if (outNode.op === 'readback') {
    const colRef = localName.get(resolveSupports(outNode.colorNode));
    const tExpr = emitColorOrAny(dag, outNode.onTrue, mkRef(outId), emitOpts);
    const fExpr = emitColorOrAny(dag, outNode.onFalse, mkRef(outId), emitOpts);
    resultExpr = `if(style(${colRef}: ${outNode.matchColor}): ${tExpr}; else: ${fExpr})`;
  } else if (dag.meta.projection) {
    // Keep the same identity as the class before the common alpha restore.
    // Compare directly. Passing the right side through a second typed local
    // lost equality on dark P3 colors in WebKit.
    const { first, input, solution } = dag.meta.projection;
    const fId = resolveSupports(first.id);
    let point = localName.get(fId);
    if (!point) {
      const fNode = dag.nodes[fId];
      const fSrc = resolveSupports(fNode.op === 'pin' ? fNode.src : fId);
      let fExpr = emitColorOrAny(dag, fSrc, mkRef(-1), emitOpts);
      for (const [rk, rv] of rootMap) fExpr = fExpr.replaceAll(`var(${rk})`, rv);
      fExpr = rewriteNoneSentinels(fExpr);
      point = '--_clip';
      bodyLines.push(`    ${point}: ${pool.colorEval(0, fExpr)};`);
    }
    const ref = mkRef(-1);
    const target = emitColorOrAny(dag, input.id, ref, emitOpts);
    const search = emitColorOrAny(dag, solution.id, ref, emitOpts);
    const pick = `if(style(${point}: ${target}): var(${point}); else: ${search})`;
    resultExpr = emitColorOrAny(dag, resolveSupports(outId), id => id === solution.id ? pick : ref(id), emitOpts);
  } else {
    resultExpr = emitColorOrAny(dag, resolveSupports(outId), mkRef(-1), emitOpts);
  }
  for (const [rk, rv] of rootMap) resultExpr = resultExpr.replaceAll(`var(${rk})`, rv);
  resultExpr = rewriteNoneSentinels(resultExpr);

  // Build `@function` signature with `: initial` defaults for optional untyped params
  const sig = args.map((a) => {
    if (a.includes(':')) return a;
    if (a.endsWith(' none')) return `${a.slice(0, -5)}: initial`;
    return `${a}: initial`;
  }).join(', ');

  const css = [
    `@function ${fnName}(${sig}) returns ${returnType} {`,
    `  result: ${fallback};`,
    `  ${FN_SUPPORTS} {`,
    ...bodyLines,
    `    result: ${resultExpr};`,
    `  }`,
    `}`,
  ].join('\n');

  return { css, fnName, maxBarrierDepth: Math.max(-1, ...bDepth.values()) };
}
