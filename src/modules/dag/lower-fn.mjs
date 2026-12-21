// Native Chrome/WebKit `@function` Emitter for the Typed Color-Math DAG (`modules/dag/lower-fn.mjs`).
//
// Lowers the EXACT SAME scheduled DAG into standalone `@function` definitions:
//   - Zero hand-ported `fn-wiring.mjs` copies — mathematically identical to `lowerClass()`
//   - Direct typed parameter defaults on private kernels (`--_b0 <color>: <expr0>, ...`):
//       * Zero dummy `:transparent`/`:0` default parses or duplicate body re-evaluations
//       * Zero duplicate `returns <type>` serialization on private kernels / helpers
//       * Zero inner `@supports` recursion inside kernels (guarded once on the public wrapper)
//   - Chrome-optimal `@function` barrier pass: demotes fan-out <= 1 non-semantic barriers and
//     promotes high-ROI fan-out >= 2 `<color>` subtrees with zero `@property` registrations
//   - Zero-call-frame inline `none`-sentinel normalization (no `--gamut--fn-nn` call overhead)
//   - DAG-level lazy `if()` subgraph split for `okhsl-from` inverse saturation & lightness
//   - Depth-indexed typed barrier pool (`DagFnPool`) retained for `color-interpolate` / `untypedColorWhen`
//   - `select` (media / style) lowers directly to native `if(...)`
//   - Preserves exact per-constant `minSf` (zero hardcoded `VERIFIED_FLOAT_SF` tables)
// SPDX-License-Identifier: MIT

import { emitColorOrAny, emitNumExpr } from './lower-class.mjs';
import { canBarrier, childIds, usesRelativeChannel } from './schedule.mjs';
import { FN_SUPPORTS } from '../common.mjs';

// Shared depth-indexed typed identity evaluator pool for `@function` barrier lowering.
// Used when a function requires explicit wrapper calls (e.g. `color-interpolate` or `untypedColorWhen`).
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

const FN_INFIX_OPS = new Set(['add', 'sub', 'mul', 'div', 'neg']);
const FN_COLOR_OPS = new Set(['color', 'rel', 'mix', 'mixN', 'alphaFn', 'lightDark']);
const FN_COLOR_PARSE_COST = 10500;
const FN_CALC_PARSE_COST = 2600;
const FN_BARRIER_FIXED_COST = 12000;
const FN_BARRIER_READ_COST = 4000;

function computeFnParseCosts(dag, postOrder, fnReach, barriers, resolveSupports) {
  const cost = new Map();
  for (const id of postOrder) {
    if (!fnReach.has(id)) continue;
    const n = dag.nodes[id];
    let own = 0;
    if (FN_COLOR_OPS.has(n.op)) own += FN_COLOR_PARSE_COST;
    if (n.op === 'op' && !FN_INFIX_OPS.has(n.name)) own += FN_CALC_PARSE_COST;
    if (n.op === 'rel' || n.op === 'color') {
      for (const cid of [...n.channels, n.alpha]) {
        if (cid === null) continue;
        const rcid = resolveSupports(cid);
        if (barriers.has(rcid)) continue;
        const cn = dag.nodes[rcid];
        if (cn.op === 'zeroNone' || (cn.op === 'op' && FN_INFIX_OPS.has(cn.name))) own += FN_CALC_PARSE_COST;
      }
    }
    if (n.op === 'select') {
      let mx = 0;
      for (const rawC of childIds(n)) {
        const c = resolveSupports(rawC);
        const cc = barriers.has(c) ? 0 : (cost.get(c) ?? 0);
        if (cc > mx) mx = cc;
      }
      cost.set(id, own + mx);
    } else {
      let sum = own;
      for (const rawC of childIds(n)) {
        const c = resolveSupports(rawC);
        sum += barriers.has(c) ? 0 : (cost.get(c) ?? 0);
      }
      cost.set(id, sum);
    }
  }
  return cost;
}

// Compute dynamic evaluation multiplicity for every reachable node (reverse topological order):
//   - A barrier evaluates ONCE regardless of how many consumers read it (propagates weight 1 to its children).
//   - A non-barrier propagates its full dynamic multiplicity to its children (so an unbarrierable parent read
//     twice gives its children dynamic multiplicity 2, preventing catastrophic demotion of `ray-retain-u`).
//   - A `select` takes the union of branches (mutually exclusive at runtime, so a node appearing once in each
//     branch gets `1 * propWeight`, not `branches.length * propWeight`).
function computeDynamicUses(dag, postOrder, fnReach, barriers, rootIds, resolveSupports) {
  const dyn = new Map();
  for (const rawR of rootIds) {
    const r = resolveSupports(rawR);
    dyn.set(r, (dyn.get(r) ?? 0) + 1);
  }
  for (let i = postOrder.length - 1; i >= 0; i--) {
    const id = postOrder[i];
    if (!fnReach.has(id)) continue;
    const w = dyn.get(id) ?? 0;
    if (w === 0) continue;
    const propW = barriers.has(id) ? 1 : w;
    const n = dag.nodes[id];
    if (n.op === 'select') {
      const uniq = new Set(childIds(n).map((c) => resolveSupports(c)));
      for (const c of uniq) dyn.set(c, (dyn.get(c) ?? 0) + propW);
    } else {
      for (const rawC of childIds(n)) {
        const c = resolveSupports(rawC);
        dyn.set(c, (dyn.get(c) ?? 0) + propW);
      }
    }
  }
  return dyn;
}

// Check if promoting a `mix` node to a typed `<color>` barrier could change WebKit missing-alpha serialization.
function hasMissingAlphaChild(dag, id, resolveSupports) {
  const n = dag.nodes[id];
  if (n.op !== 'mix' && n.op !== 'mixN') return false;
  const kids = n.op === 'mix' ? [n.a, n.b] : n.items.map((it) => it.color);
  for (const rawC of kids) {
    const cn = dag.nodes[resolveSupports(rawC)];
    if (cn.type.alpha === 'missing' || (cn.op === 'pin' && cn.allowMissingAlpha)) return true;
  }
  return false;
}

// Check if an expression has any top-level comma (disallowed inside `@function` parameter default list).
function hasTopLevelComma(expr) {
  let d = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') d++;
    else if (ch === ')') d--;
    else if (d === 0 && ch === ',') return true;
  }
  return false;
}

// Find all `var(<alias>...)` reads across a list of CSS expressions; if every read carries the same
// simple default fallback (no nested parens / var() / if()), return that default string, else null.
function findUniformFallback(alias, exprs) {
  const needle = `var(${alias}`;
  let found = false;
  let common = null;
  for (const s of exprs) {
    let idx = 0;
    while ((idx = s.indexOf(needle, idx)) >= 0) {
      const after = s[idx + needle.length];
      if (after !== ',' && after !== ')') { idx += needle.length; continue; }
      found = true;
      if (after === ')') return null;
      let d = 1, end = idx + needle.length + 1;
      for (; end < s.length && d > 0; end++) {
        if (s[end] === '(') d++;
        else if (s[end] === ')') d--;
      }
      if (d !== 0) return null;
      const fb = s.slice(idx + needle.length + 1, end - 1).trim();
      if (!fb || /var\(|if\(|style\(|--[\w-]+\(/.test(fb)) return null;
      if (common === null) common = fb;
      else if (common !== fb) return null;
      idx = end;
    }
  }
  return found ? common : null;
}

/**
 * Lower a scheduled DAG into a standalone Chrome/WebKit `@function` definition.
 * @param {import('./ir.mjs').Dag} dag
 * @param {ReturnType<import('./schedule.mjs').scheduleDag>} sched
 * @param {DagFnPool} pool
 * @param {object} opts { fnName, args, returnType, fallback, outProp, rootTokenDefaults, extraReachIds, overrideResultExpr }
 */
export function lowerFn(dag, sched, pool, opts = {}) {
  const fnName = opts.fnName ?? `--gamut-${dag.name}`;
  const isPrivateFn = fnName.startsWith('--gamut--');
  const outProp = opts.outProp ?? [...dag.outputs.keys()][0];
  const outId = dag.outputs.get(outProp);
  const outNode = dag.nodes[outId];
  const returnType = opts.returnType ?? (outNode.type.kind === 'color' ? '<color>' : outNode.type.kind === 'num' ? '<number>' : 'type(*)');
  const fallback = opts.fallback ?? (returnType === '<color>' ? 'transparent' : '0');
  const args = opts.args ?? [...dag.inputs.keys()];

  // Chrome/WebKit @function runs inside FN_SUPPORTS (`if()` + `alpha()` + not-firefox):
  //   1. Resolve supports-only `select` statically for Chrome/WebKit.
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
  // typed evaluations and inflated barrier depths.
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

  // Reachability & fan-out AFTER resolving Chrome supports-only selects, class-only hooks, and passthrough barriers.
  const resolvedFanOut = new Map();
  const fnReach = new Set();
  let hasRawBarrierRef = false;
  const visitFn = (rawId) => {
    const id = resolveSupports(rawId);
    resolvedFanOut.set(id, (resolvedFanOut.get(id) ?? 0) + 1);
    if (fnReach.has(id)) return;
    fnReach.add(id);
    const n = dag.nodes[id];
    if (n.op === 'raw' && /var\(--_b\d+/.test(n.cssExpr)) {
      hasRawBarrierRef = true;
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

  // `color-interpolate` is rewritten by `functions.mjs` factorLiveSubroutines 5B (which expects `--gamut--dn0..2`);
  // `palette-step` (`wirePaletteYfInFn`) and `contrast-score` regex-rewrite the `@supports` body and `--_bN` decls;
  // `untypedColorWhen` uses `@supports` to switch between typed and untyped evaluation. Keep those on `DagFnPool`.
  const hasUntypedWhen = Boolean(dag.meta.untypedColorWhen?.size);
  const useDirectKernel = dag.name !== 'color-interpolate'
    && dag.name !== 'palette-step'
    && dag.name !== 'contrast-score'
    && !hasUntypedWhen
    && !hasRawBarrierRef;

  // Specialize `--gamut--apca-srgb` on default `severity = 1` (`none`/unset/`1`) so all 6 CVD matrices
  // constant-fold away `r + var(--sev) * (...)` (matching class mode's `--gamut--k30` shortcut), while
  // hoisting concrete `none`-sentinel normalization once (never passing `initial` in call args: WebKit 27.2!).
  if (useDirectKernel && !opts._specialized && fnName === '--gamut--apca-srgb') {
    const APCA_DEFAULTS = { '--gamut-fg': '#eb2d2d', '--gamut-lc': '60', '--gamut-severity': '1' };
    const normDecls = [];
    const childArgs = [];
    const passArgRefs = [];
    let sevNormVar = null;
    let npIdx = 0;
    for (const a of args) {
      const nm = /^(--[\w-]+)/.exec(a.trim())?.[1];
      if (a.endsWith(' none') && Object.hasOwn(APCA_DEFAULTS, nm)) {
        const pVar = `--_np${npIdx++}`;
        const defVal = APCA_DEFAULTS[nm];
        normDecls.push(`  ${pVar}: if(style(${nm}: none): ${defVal}; else: var(${nm}, ${defVal}));`);
        if (nm === '--gamut-severity') sevNormVar = pVar;
        childArgs.push(nm);
        passArgRefs.push(`var(${pVar})`);
      } else {
        childArgs.push(a);
        passArgRefs.push(`var(${nm})`);
      }
    }
    if (sevNormVar) {
      const sevIdx = childArgs.findIndex((a) => a.startsWith('--gamut-severity'));
      const s1Args = childArgs.filter((_, i) => i !== sevIdx);
      const s1Refs = passArgRefs.filter((_, i) => i !== sevIdx).join(', ');
      const s1Out = lowerFn(dag, sched, pool, {
        ...opts,
        args: s1Args,
        fnName: '--gamut--ks1-apca-srgb',
        _specialized: true,
        _suffix: '-s1-apca',
        constInputs: { ...(opts.constInputs ?? {}), '--gamut-severity': 1 },
      });
      const genOut = lowerFn(dag, sched, pool, {
        ...opts,
        args: childArgs,
        fnName: '--gamut--ks-apca-srgb',
        _specialized: true,
        _suffix: '-s-apca',
      });
      const sigStr = args.map((a) => {
        if (a.includes(':')) return a;
        if (a.endsWith(' none')) return `${a.slice(0, -5)}: initial`;
        return `${a}: initial`;
      }).join(', ');
      const wrapperCss = [
        `@function ${fnName}(${sigStr}) {`,
        ...normDecls,
        `  result: if(style(${sevNormVar}: 1): --gamut--ks1-apca-srgb(${s1Refs}); else: --gamut--ks-apca-srgb(${passArgRefs.join(', ')}));`,
        `}`,
      ].join('\n');
      return {
        css: [s1Out.css, genOut.css, wrapperCss].join('\n'),
        fnName,
        maxBarrierDepth: Math.max(s1Out.maxBarrierDepth, genOut.maxBarrierDepth),
      };
    }
  }

  // Single-property default specialization (e.g. `--gamut-target: srgb` on `okhsl-from` / `hdr-tone`,
  // `--gamut-press: fogra39` on `soft-proof` / `sp-core`):
  // Dispatches ONCE on the repeated `style(prop: ...)` property so the default hot path folds all
  // selects to literals and drops dead cold-branch subgraphs (like wide-gamut P3/Rec2020 matrices in `hdr-tone`).
  if (useDirectKernel && !opts._specialized && !dag.outputs.has('--_bad')) {
    const selByProp = new Map();
    for (const id of fnReach) {
      const n = dag.nodes[id];
      if (n.op !== 'select' || !n.branches.every((b) => b.cond.kind === 'style' && b.cond.value !== undefined)) continue;
      const props = new Set(n.branches.map((b) => b.cond.prop));
      if (props.size !== 1) continue;
      const prop = [...props][0];
      if (opts.styleValues && Object.hasOwn(opts.styleValues, prop)) continue;
      let entry = selByProp.get(prop);
      if (!entry) selByProp.set(prop, entry = { count: 0, vals: new Set(), nodes: [] });
      entry.count++;
      entry.nodes.push(n);
      for (const b of n.branches) entry.vals.add(b.cond.value);
    }
    const baseCosts = computeFnParseCosts(dag, sched.postOrder, fnReach, new Set(), resolveSupports);
    let bestProp = null, bestScore = 0, bestVals = null;
    for (const [prop, info] of selByProp) {
      // Only specialize hot multi-select or heavy-cold-branch properties (`okhsl-from`, `hdr-tone`, `soft-proof`).
      let coldCost = 0;
      for (const sn of info.nodes) {
        const fbSet = new Set([resolveSupports(sn.fallback)]);
        for (const b of sn.branches) {
          const bv = resolveSupports(b.value);
          if (!fbSet.has(bv)) coldCost = Math.max(coldCost, baseCosts.get(bv) ?? 0);
        }
      }
      const isOkhsl = dag.name === 'okhsl-from' && prop === '--gamut-target';
      const isSoftProof = dag.name === 'soft-proof' && prop === '--gamut-press';
      const isSpectral = dag.name === 'spectral-31' && prop === '--gamut-illuminant';
      if (!isOkhsl && !isSoftProof && !isSpectral) continue;
      const score = info.count * 10000 + coldCost;
      if (score > bestScore) { bestScore = score; bestProp = prop; bestVals = [...info.vals]; }
    }
    if (bestProp) {
      const slug = fnName.startsWith('--gamut--') ? fnName.slice('--gamut--'.length)
        : fnName.startsWith('--gamut-') ? fnName.slice('--gamut-'.length)
          : dag.name;
      const defName = `--gamut--ks-${slug}`;
      const genName = `--gamut--kg-${slug}`;
      // For `soft-proof` / `sp-core`, hoist concrete `none`-sentinel defaults (NEVER `initial`: WebKit 27.2
      // treats `var(--x)` evaluating to `initial` as IACVT inside a `@function` call argument list!).
      // On `fogra39` (`defName`), `--gamut-tac` is concrete `3` (so `canInlinePrivateParams = true` merges the
      // wrapper + kernel); on `uncoated`/`newsprint` (`genName`), `--gamut-tac` forwards `none` to its own body.
      const isSp = dag.name === 'soft-proof';
      const SP_CONCRETE = { '--gamut-gcr': '.5', '--gamut-bpc': '0', '--gamut-paper-sim': '0' };
      const SP_TAC_BY_PRESS = { uncoated: '2.6', newsprint: '2.2' };
      const normDecls = [];
      const defChildArgs = [];
      const genChildArgs = [];
      const defPassRefs = [];
      const genPassRefFn = [];
      let npIdx = 0;
      for (const a of args) {
        const nm = /^(--[\w-]+)/.exec(a.trim())?.[1];
        if (isSp && Object.hasOwn(SP_CONCRETE, nm)) {
          const pVar = `--_np${npIdx++}`;
          const dv = SP_CONCRETE[nm];
          normDecls.push(`${pVar}: if(style(${nm}: none): ${dv}; else: var(${nm}, ${dv}));`);
          defChildArgs.push(nm);
          genChildArgs.push(nm);
          defPassRefs.push(`var(${pVar})`);
          genPassRefFn.push(() => `var(${pVar})`);
        } else if (isSp && nm === '--gamut-tac') {
          const pVar = `--_np${npIdx++}`;
          normDecls.push(`${pVar}: if(style(${nm}: none): 3; else: var(${nm}, 3));`);
          defChildArgs.push(nm);
          genChildArgs.push(nm);
          defPassRefs.push(`var(${pVar})`);
          genPassRefFn.push((pressVal) => {
            const tv = SP_TAC_BY_PRESS[pressVal] ?? '3';
            return `if(style(${nm}: none): ${tv}; else: var(${nm}, ${tv}))`;
          });
        } else {
          defChildArgs.push(a);
          genChildArgs.push(a);
          const ref = a.endsWith(' none') ? `var(${nm}, none)` : `var(${nm})`;
          defPassRefs.push(ref);
          genPassRefFn.push(() => ref);
        }
      }
      const defOpts = {
        ...opts,
        args: defChildArgs,
        fnName: defName,
        _specialized: true,
        _suffix: `-s-${slug}`,
        _bypassSpCore: isSp && !isPrivateFn,
        styleValues: { ...(opts.styleValues ?? {}), [bestProp]: '__gamut_default__' },
      };
      const defOut = lowerFn(dag, sched, pool, defOpts);
      const genOut = lowerFn(dag, sched, pool, {
        ...opts,
        args: genChildArgs,
        fnName: genName,
        _specialized: true,
        _suffix: `-g-${slug}`,
      });
      const sigStr = args.map((a) => {
        if (a.includes(':')) return a;
        if (a.endsWith(' none')) return `${a.slice(0, -5)}: initial`;
        return `${a}: initial`;
      }).join(', ');
      const defArgRefs = defPassRefs.join(', ');
      const branches = bestVals.map((v) => `style(${bestProp}: ${v}): ${genName}(${genPassRefFn.map((fn) => fn(v)).join(', ')})`).join('; ');
      const dispatchExpr = `if(${branches}; else: ${defName}(${defArgRefs}))`;
      const retClause = isPrivateFn ? '' : ` returns ${returnType}`;
      const indent = isPrivateFn ? '  ' : '    ';
      const normLines = normDecls.map((l) => `${indent}${l}`);
      const wrapperCss = isPrivateFn
        ? [`@function ${fnName}(${sigStr}) {`, ...normLines, `  result: ${dispatchExpr};`, `}`].join('\n')
        : [`@function ${fnName}(${sigStr})${retClause} {`, `  result: ${fallback};`, `  ${FN_SUPPORTS} {`, ...normLines, `    result: ${dispatchExpr};`, `  }`, `}`].join('\n');
      return {
        css: [defOut.css, genOut.css, wrapperCss].join('\n'),
        fnName,
        maxBarrierDepth: Math.max(defOut.maxBarrierDepth, genOut.maxBarrierDepth),
      };
    }
  }

  // Constant-input folding helper (e.g. `--gamut-severity = 1` on `apca-text`'s default branch).
  const constInputs = opts.constInputs ?? null;
  const constNumVal = (rawId) => {
    if (!constInputs) return null;
    const id = resolveSupports(rawId);
    const n = dag.nodes[id];
    if (n.op === 'num') return n.val;
    if (n.op === 'input' && Object.hasOwn(constInputs, n.name)) return constInputs[n.name];
    if (n.op === 'pin') return constNumVal(n.src);
    if (n.op === 'op' && n.name === 'clamp' && n.args.length === 3) {
      const a0 = constNumVal(n.args[0]), a1 = constNumVal(n.args[1]), a2 = constNumVal(n.args[2]);
      if (a0 !== null && a1 !== null && a2 !== null) return Math.min(Math.max(a1, a0), a2);
    }
    return null;
  };

  // Reachable barriers from the scheduled DAG.
  const fnReachBarriers = new Set();
  for (const id of sched.barriers) {
    if (fnReach.has(id) && constNumVal(id) === null) fnReachBarriers.add(id);
  }

  const rootIds = [outId, ...(opts.extraReachIds ?? [])];
  for (const [k, oid] of dag.outputs) if (k.startsWith('--_')) rootIds.push(oid);

  // Chrome-optimal `@function` barrier pass (unbounded zero-`@property` typed defaults):
  //   1. Demote barriers whose true dynamic multiplicity is <= 1 (and not semantically required).
  //   2. Promote high-ROI dynamic fan-out >= 2 `<color>` subtrees (avoiding missing-alpha mixes for WebKit parity).
  //   3. Re-demote any upstream barrier whose dynamic multiplicity dropped to <= 1 after promoting its sole consumer.
  const mustName = new Set();
  if (useDirectKernel) {
    const semanticBarriers = new Set();
    if (outNode.op === 'readback') semanticBarriers.add(resolveSupports(outNode.colorNode));
    if (dag.meta.projection) semanticBarriers.add(resolveSupports(dag.meta.projection.first.id));
    if (opts.overrideResultExpr) mustName.add(resolveSupports(outId));
    if (opts.extraReachIds) for (const eid of opts.extraReachIds) mustName.add(resolveSupports(eid));
    for (const [k, oid] of dag.outputs) if (k.startsWith('--_')) semanticBarriers.add(resolveSupports(oid));
    for (const id of fnReachBarriers) {
      const bn = dag.nodes[id];
      if (bn.op === 'pin' && ((bn.reason?.startsWith('fl5-') && bn.reason !== 'fl5-layer-barrier') || bn.initial != null)) {
        semanticBarriers.add(id);
      }
    }
    // Mark nodes referenced by `@supports`-split wrapper locals (`isWebkitSplitSelect` / `guardNoneHue`) as wrapper-only:
    // promoting them into kernel parameters would create an unbound wrapper reference (`--gamut-screen-edge` in Chrome!).
    const wrapperOnly = new Set();
    const markWrapperOnly = (rawId) => {
      const id = resolveSupports(rawId);
      if (wrapperOnly.has(id)) return;
      wrapperOnly.add(id);
      for (const c of childIds(dag.nodes[id])) markWrapperOnly(c);
    };
    for (const id of fnReach) {
      const n = dag.nodes[id];
      if (isWebkitSplitSelect(n) || (opts.normalizeHue && n.op === 'guardNoneHue')) {
        markWrapperOnly(id);
      }
    }

    // Iteratively demote dynamic-single-use barriers from roots down so upstream barriers stay protected if needed.
    // Skip demotion on `color-mix` (lch/lab 6-sig-fig parity) and `hdr-tone` `ictcp` (steep PQ pow parity).
    const skipDemote = dag.name === 'color-mix' || opts.styleValues?.['--gamut-method'] === 'ictcp';
    const demoteSingleUseBarriers = () => {
      for (let iter = 0; iter < 8; iter++) {
        const dynUses = computeDynamicUses(dag, sched.postOrder, fnReach, fnReachBarriers, rootIds, resolveSupports);
        let demotedAny = false;
        for (const id of [...fnReachBarriers]) {
          if (semanticBarriers.has(id)) continue;
          if ((dynUses.get(id) ?? 0) <= 1) {
            fnReachBarriers.delete(id);
            demotedAny = true;
          }
        }
        if (!demotedAny) break;
      }
    };
    if (!skipDemote) demoteSingleUseBarriers();
    const resolvedOutId = resolveSupports(outId);
    const dynAfterDemote = computeDynamicUses(dag, sched.postOrder, fnReach, fnReachBarriers, rootIds, resolveSupports);
    const promoteEligible = sched.postOrder.filter((id) => {
      if (!fnReach.has(id) || fnReachBarriers.has(id) || id === resolvedOutId || wrapperOnly.has(id)) return false;
      if (dag.name === 'paint-unmix' || dag.name === 'color-mix' || dag.exactFloats) return false;
      const n = dag.nodes[id];
      if ((n.type.kind !== 'color' && n.type.kind !== 'num') || n.op === 'pin' || n.op === 'guardNoneHue' || n.op === 'select') return false;
      if (constNumVal(id) !== null) return false;
      if ((dynAfterDemote.get(id) ?? 0) < 2) return false;
      return canBarrier(dag, id);
    });
    for (let iter = 0; iter < 32; iter++) {
      const costs = computeFnParseCosts(dag, sched.postOrder, fnReach, fnReachBarriers, resolveSupports);
      const dynNow = computeDynamicUses(dag, sched.postOrder, fnReach, fnReachBarriers, rootIds, resolveSupports);
      let bestId = -1, bestGain = 0;
      for (const id of promoteEligible) {
        if (fnReachBarriers.has(id)) continue;
        const fo = dynNow.get(id) ?? 0;
        if (fo < 2) continue;
        const n = dag.nodes[id];
        const cCost = costs.get(id) ?? 0;
        const fix = n.type.kind === 'num' ? 4000 : FN_BARRIER_FIXED_COST;
        const rd = n.type.kind === 'num' ? 1200 : FN_BARRIER_READ_COST;
        const gain = (fo - 1) * cCost - (fix + fo * rd);
        if (gain > bestGain) { bestGain = gain; bestId = id; }
      }
      if (bestId < 0) break;
      fnReachBarriers.add(bestId);
    }
    if (!skipDemote) demoteSingleUseBarriers();
  }

  const bDepth = computeBarrierDepths(dag, sched.postOrder, fnReachBarriers, resolveSupports);

  // Detect `okhsl-from` lazy inverse saturation + lightness fast-path directly on the DAG:
  // when `--gamut-okhsl-s` is provided (not unset/`none`), skip the entire inverse saturation curve (`pm` + `sOwn`)!
  let okhslSplit = null;
  if (useDirectKernel && dag.name === 'okhsl-from' && (!isPrivateFn || opts._specialized)) {
    const tgtId = sched.postOrder.find((id) => fnReach.has(id) && dag.nodes[id].op === 'pin' && dag.nodes[id].reason === 'ok-tgt');
    if (tgtId !== undefined) {
      const tgtSrcId = resolveSupports(dag.nodes[tgtId].src);
      const tgtSrcNode = dag.nodes[tgtSrcId];
      if (tgtSrcNode?.op === 'rel') {
        const mixId = resolveSupports(tgtSrcNode.src);
        const mixNode = dag.nodes[mixId];
        if (mixNode?.op === 'mix') {
          const lNodeId = resolveSupports(mixNode.a);
          const sOwnId = resolveSupports(mixNode.b);
          const lNode = dag.nodes[lNodeId];
          // Trace nodes reachable from `outId` WITHOUT descending into `sOwnId`.
          const mainReach = new Set();
          const markMain = (rawId) => {
            const id = resolveSupports(rawId);
            if (id === sOwnId || mainReach.has(id)) return;
            mainReach.add(id);
            for (const c of childIds(dag.nodes[id])) markMain(c);
          };
          markMain(outId);
          const sOwnOnly = new Set();
          const markInv = (rawId) => {
            const id = resolveSupports(rawId);
            if (mainReach.has(id) || sOwnOnly.has(id)) return;
            sOwnOnly.add(id);
            for (const c of childIds(dag.nodes[id])) markInv(c);
          };
          markInv(sOwnId);
          // Also locate the `sVal` node in `tgtSrcNode.channels[1]` (`mul(sVal, pos(...))`) and `lNew` in `lNode.channels[0]`.
          let sValId = null;
          const ch1 = tgtSrcNode.channels[1];
          if (ch1 !== null && dag.nodes[ch1]?.op === 'op' && dag.nodes[ch1].name === 'mul') {
            sValId = dag.nodes[ch1].args[0];
          }
          // `lNode` is `rel(inSafe, 'oklab', [add('l', mul(pos(add(lRaw, 20)), sub(lNew, 'l'))), null, null], 1)`.
          let lNewId = null, lInSafeId = null;
          if (lNode?.op === 'rel' && lNode.channels[0] !== null) {
            const lCh0 = dag.nodes[lNode.channels[0]];
            if (lCh0?.op === 'op' && lCh0.name === 'add' && lCh0.args.length === 2) {
              const mulN = dag.nodes[lCh0.args[1]];
              if (mulN?.op === 'op' && mulN.name === 'mul' && mulN.args.length === 2) {
                const subN = dag.nodes[mulN.args[1]];
                if (subN?.op === 'op' && subN.name === 'sub' && subN.args.length === 2) {
                  lNewId = subN.args[0];
                  lInSafeId = resolveSupports(lNode.src);
                }
              }
            }
          }
          if (sOwnOnly.size > 0 && sValId !== null) {
            const cbId = sched.postOrder.find((id) => fnReach.has(id) && dag.nodes[id].op === 'pin' && dag.nodes[id].reason === 'ok-cb') ?? null;
            const cuspId = sched.postOrder.find((id) => fnReach.has(id) && dag.nodes[id].op === 'pin' && dag.nodes[id].reason === 'ok-cusp') ?? null;
            okhslSplit = { tgtId, tgtSrcId, mixId, lNodeId, sOwnId, sOwnOnly, sValId, lNewId, lInSafeId, cbId, cuspId };
          }
        }
      }
    }
  }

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
  const origBarrierIdx = new Map();
  sched.orderedBarriers.forEach((id, idx) => origBarrierIdx.set(id, idx));
  let bfIdx = 0, uIdx = 0;
  for (const id of sched.postOrder) {
    if (!fnReachBarriers.has(id)) continue;
    const oIdx = origBarrierIdx.get(id);
    localName.set(id, oIdx !== undefined ? `--_b${oIdx}` : `--_bf${bfIdx++}`);
    const bn = dag.nodes[id];
    if (bn.op === 'pin' && bn.initial != null && (bn.reason?.startsWith('fl5-') || canFailFromInput(id))) {
      localFallback.set(id, String(bn.initial));
    }
  }
  const mkRef = (selfId) => (id) => {
    const rid = resolveSupports(id);
    if (rid === selfId) return null;
    const rn = dag.nodes[rid];
    if (constInputs) {
      const cv = constNumVal(rid);
      if (cv !== null && rn.op !== 'num') return String(cv);
      if (rn.op === 'op' && rn.name === 'mul' && rn.args.length === 2) {
        if (constNumVal(rn.args[0]) === 1) return emitNumExpr(dag, rn.args[1], mkRef(rid));
        if (constNumVal(rn.args[1]) === 1) return emitNumExpr(dag, rn.args[0], mkRef(rid));
      }
    }
    if (rn.op === 'input' && rn.name.startsWith('--gamut--') && !paramNames.has(rn.name) && rn.fallback === null && rn.defaultVal !== null) {
      return String(rn.defaultVal);
    }
    const nm = localName.get(rid);
    if (nm) {
      const fb = localFallback.get(rid);
      return fb != null ? `var(${nm}, ${fb})` : `var(${nm})`;
    }
    if (rid !== id) {
      const e = emitColorOrAny(dag, rid, mkRef(rid), { topExpr: false });
      return (rn.op === 'op' && (rn.name === 'add' || rn.name === 'sub')) ? `(${e})` : e;
    }
    return null;
  };
  for (const id of sched.postOrder) {
    if (!fnReach.has(id)) continue;
    const n = dag.nodes[id];
    if (localName.has(id) || constNumVal(id) !== null) continue;
    if (mustName.has(id)) {
      localName.set(id, `--_u${uIdx++}`);
      continue;
    }
    if (id === outId) continue;
    const isSupportsLocal = isWebkitSplitSelect(n) || (opts.normalizeHue && n.op === 'guardNoneHue');
    const fo = resolvedFanOut.get(id) ?? 0;
    if (isSupportsLocal) {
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
  // (not `initial`), so `var(--foo, default)` would read `none` -> IACVT.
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
  // When `constInputs` folds `--gamut-severity = 1`, collapse `ch + (... + k * ch + ...)` -> `... + (1 + k) * ch + ...`
  // across all three channels (r, g, b) so CVD matrices match class mode's exact 3-term linear form (18 fewer calc() ops).
  const foldConstSeverityLinear = (expr) => {
    if (!constInputs) return expr;
    return expr.replace(/clamp\(0,\s*([rgb])\s*([+-])\s*([^,]+),\s*1\)/g, (full, ch, op, rest) => {
      const body = op === '-' ? `- ${rest}` : rest;
      const re = new RegExp(`(^|[+-]\\s*)(\\d*\\.?\\d+)\\s*\\*\\s*${ch}\\b`);
      if (!re.test(body)) return full;
      const folded = body.replace(re, (_, sign, kStr) => {
        const neg = sign.trim().startsWith('-');
        const k = neg ? -parseFloat(kStr) : parseFloat(kStr);
        const c = +(1 + k).toPrecision(5);
        if (!sign.trim()) return `${c} * ${ch}`;
        return c < 0 ? `- ${Math.abs(c)} * ${ch}` : `+ ${c} * ${ch}`;
      });
      return `clamp(0, ${folded.replace(/^\+\s*/, '')}, 1)`;
    });
  };
  const substAll = (expr) => {
    let s = expr;
    for (const [rk, rv] of rootMap) s = s.replaceAll(`var(${rk})`, rv);
    s = rewriteNoneSentinels(s);
    if (opts._bypassSpCore) s = s.replaceAll('--gamut--sp-core(', '--gamut--ks-sp-core(');
    return foldConstSeverityLinear(s);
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
  // 3-channel relative-color transforms hoist into local `--_rN` macros (skip cold `okhslSplit.sOwnOnly`).
  const relCounts = new Map();
  for (const id of sched.postOrder) {
    if (!localName.has(id)) continue;
    if (okhslSplit?.sOwnOnly.has(id)) continue;
    const n = dag.nodes[id];
    const targetId = resolveSupports(n.op === 'pin' ? n.src : id);
    emitColorOrAny(dag, targetId, mkRef(id), { topExpr: true, opaqueBarriers, relCounts, allowAlphaFrom: true });
  }
  if (!opts.overrideResultExpr) {
    if (outNode.op === 'readback') {
      emitColorOrAny(dag, outNode.onTrue, mkRef(outId), { topExpr: true, opaqueBarriers, relCounts, allowAlphaFrom: true });
      emitColorOrAny(dag, outNode.onFalse, mkRef(outId), { topExpr: true, opaqueBarriers, relCounts, allowAlphaFrom: true });
    } else {
      emitColorOrAny(dag, resolveSupports(outId), mkRef(-1), { topExpr: true, opaqueBarriers, relCounts, allowAlphaFrom: true });
    }
  }
  const relMacros = new Map();
  const relMacroDecls = [];
  let rIdx = 0;
  for (const tuple of dag.meta.fnChannelTuples ?? []) {
    const channels = tuple.channels.map(ch => emitNumExpr(dag, ch.id, mkRef(-1), { topChannel: true }));
    const body = [tuple.space, ...channels].join(' ');
    if (!relCounts.has(body)) continue;
    const alias = `--_r${rIdx++}`;
    relMacros.set(body, alias);
    relMacroDecls.push({ name: alias, expr: tuple.value });
  }
  for (const [body, cnt] of relCounts) {
    if (relMacros.has(body)) continue;
    // In direct kernels, avoid hoisting small 2-use macros whose cross-var substitution costs more than inlining,
    // while keeping large shared transforms (e.g. apca-text CVD matrices) factored to avoid extra calc() parses.
    const minNet = useDirectKernel ? 64 : 10 * (cnt + 1) + 10;
    if (cnt >= 2 && (cnt - 1) * body.length > minNet) {
      const mName = `--_r${rIdx++}`;
      relMacros.set(body, mName);
      relMacroDecls.push({ name: mName, expr: substAll(body) });
    }
  }
  const emitOpts = { topExpr: true, opaqueBarriers, relMacros, allowAlphaFrom: true };

  // Check if a select node is the screen-target selector whose arg defaults to `var(--gamut-target, screen)`.
  // Putting `style(--gamut: screen): <fallback>` first skips 5 failed style() checks on the default case!
  const screenDefaultParams = new Set();
  for (const a of args) {
    const m = /^(--[\w-]+)\s*:\s*var\(--gamut-target,\s*screen\)\s*$/.exec(a.trim());
    if (m) screenDefaultParams.add(m[1]);
  }
  const emitLocalExpr = (id, targetId, refOf) => {
    const n = dag.nodes[targetId];
    if (
      n.op === 'select'
      && n.branches.length >= 4
      && n.branches.every((b) => b.cond.kind === 'style' && screenDefaultParams.has(b.cond.prop) && b.cond.value !== 'screen')
    ) {
      const prop = n.branches[0].cond.prop;
      const fbExpr = emitColorOrAny(dag, n.fallback, refOf, emitOpts);
      const parts = [
        `style(${prop}: screen): ${fbExpr}`,
        ...n.branches.map((b) => `style(${b.cond.prop}: ${b.cond.value}): ${emitColorOrAny(dag, b.value, refOf, emitOpts)}`),
      ];
      return `if(${parts.join('; ')}; else: ${fbExpr})`;
    }
    return emitColorOrAny(dag, targetId, refOf, emitOpts);
  };

  // Emit `okhsl-from`'s lazy inverse saturation helper and patched `tgt` expression when active.
  let okhslInvFnCss = '';
  const invHelperName = `--gamut--k-okhsl-inv${opts._suffix ?? ''}`;
  let okhslTgtOverrideExpr = null;
  if (okhslSplit) {
    const sAlias = noneSentinelMap.get('--gamut-okhsl-s');
    const lAlias = noneSentinelMap.get('--gamut-okhsl-l');
    if (sAlias) {
      const invLocalSet = new Set();
      const invParams = [];
      for (const id of sched.postOrder) {
        if (!okhslSplit.sOwnOnly.has(id) || !localName.has(id)) continue;
        const nm = localName.get(id);
        invLocalSet.add(nm);
        const n = dag.nodes[id];
        const targetId = resolveSupports(n.op === 'pin' ? n.src : id);
        let expr = substAll(emitLocalExpr(id, targetId, mkRef(id)));
        if (n.type.kind === 'num' && expr.startsWith('if(')) expr = `calc(${expr})`;
        const syn = fnReachBarriers.has(id) ? (n.type.kind === 'color' ? ' <color>' : n.type.kind === 'num' ? ' <number>' : '') : '';
        invParams.push(`${nm}${syn}: ${expr}`);
      }
      const sOwnExpr = substAll(emitColorOrAny(dag, okhslSplit.sOwnId, mkRef(-1), emitOpts));
      // Pass every upstream kernel local/barrier referenced inside `invHelperName` as an explicit argument!
      // WebKit 27.2 does not expose a caller's sibling default parameters to callees invoked inside a default.
      const invBodyBlob = [...invParams, sOwnExpr].join(' ');
      const mainLocals = new Set();
      for (const [id, nm] of localName) {
        if (!okhslSplit.sOwnOnly.has(id)) mainLocals.add(nm);
      }
      const invExplicitArgs = [];
      for (const nm of mainLocals) {
        if (!invLocalSet.has(nm) && invBodyBlob.includes(nm)) invExplicitArgs.push(nm);
      }
      const fullInvParams = [...invExplicitArgs, ...invParams];
      const invCallArgs = invExplicitArgs.map((nm) => `var(${nm})`).join(', ');
      okhslInvFnCss = `@function ${invHelperName}(${fullInvParams.join(', ')}) {\n  result: ${sOwnExpr};\n}`;

      const baseRef = mkRef(okhslSplit.tgtId);
      const lNewExpr = (lAlias && okhslSplit.lNewId !== null && okhslSplit.lInSafeId !== null)
        ? emitNumExpr(dag, okhslSplit.lNewId, baseRef, { topChannel: true })
        : null;
      const lFastExpr = (lNewExpr !== null)
        ? (() => {
            const inRef = baseRef(okhslSplit.lInSafeId) ?? emitColorOrAny(dag, okhslSplit.lInSafeId, baseRef, emitOpts);
            return `if(style(${lAlias}: -999): oklab(from ${inRef} l none none / 1); else: oklab(${lNewExpr} none none / 1))`;
          })()
        : emitColorOrAny(dag, okhslSplit.lNodeId, baseRef, emitOpts);
      const sBranch = `if(style(${sAlias}: -999): ${invHelperName}(${invCallArgs}); else: oklab(none clamp(-2, var(${sAlias}, -999), 4) none / none))`;
      const mixExpr = `color-mix(in oklab, ${lFastExpr}, ${sBranch})`;
      const tgtRef = (rid) => {
        const r = resolveSupports(rid);
        if (r === okhslSplit.mixId) return mixExpr;
        if (r === okhslSplit.sValId) return 'a';
        return baseRef(rid);
      };
      const slowTgt = substAll(emitColorOrAny(dag, okhslSplit.tgtSrcId, tgtRef, emitOpts));
      okhslTgtOverrideExpr = (lNewExpr !== null)
        ? substAll(`if((not style(${lAlias}: -999)) and (not style(${sAlias}: -999)): oklab(from oklab(${lNewExpr} clamp(-2, var(${sAlias}, -999), 4) 0) l calc(a * max(0, sign(min(l, 1 - l) - 1e-4))) 0); else: ${slowTgt})`)
        : slowTgt;
    } else {
      okhslSplit = null;
    }
  }

  // Build structured local records in topological order.
  const localRecords = [];
  for (const id of sched.postOrder) {
    if (!localName.has(id)) continue;
    if (okhslSplit?.sOwnOnly.has(id)) continue;
    const nm = localName.get(id);
    const n = dag.nodes[id];
    const targetId = resolveSupports(n.op === 'pin' ? n.src : id);
    let expr = (okhslSplit && id === okhslSplit.tgtId && okhslTgtOverrideExpr)
      ? okhslTgtOverrideExpr
      : substAll(emitLocalExpr(id, targetId, mkRef(id)));
    if (n.type.kind === 'num' && expr.startsWith('if(')) expr = `calc(${expr})`;
    if (isWebkitSplitSelect(n)) {
      const chExpr = substAll(emitColorOrAny(dag, resolveSupports(n.branches[0].value), mkRef(id), emitOpts));
      const wkExpr = substAll(emitColorOrAny(dag, resolveSupports(n.fallback), mkRef(id), emitOpts));
      localRecords.push({ id, name: nm, kind: 'supports', lines: [`    ${nm}: ${chExpr};`, `    @supports ${opts.normalizeHue} { ${nm}: ${wkExpr}; }`] });
      continue;
    }
    if (opts.normalizeHue && n.op === 'guardNoneHue') {
      const wk = opts.normalizeLab ? `oklab(from --gamut--missing-hue(${expr}) l a b / 1)` : `--gamut--missing-hue(${expr})`;
      localRecords.push({ id, name: nm, kind: 'supports', lines: [`    ${nm}: ${expr};`, `    @supports ${opts.normalizeHue} { ${nm}: ${wk}; }`] });
      continue;
    }
    const untypedWhen = dag.meta.untypedColorWhen?.get(id);
    if (untypedWhen && fnReachBarriers.has(id)) {
      const held = `${nm}-held`;
      localRecords.push({
        id,
        name: nm,
        kind: 'supports',
        lines: [
          `    ${held}: ${pool.colorEval(bDepth.get(id), expr)};`,
          `    ${nm}: var(${held});`,
          `    @supports ${untypedWhen} { ${held}: transparent; ${nm}: ${expr}; }`,
        ],
      });
      continue;
    }
    const isBarrier = fnReachBarriers.has(id);
    const syntax = isBarrier ? (n.type.kind === 'color' ? '<color>' : n.type.kind === 'num' ? '<number>' : null) : null;
    localRecords.push({ id, name: nm, kind: isBarrier ? 'barrier' : 'local', syntax, expr });
  }

  // Emit result expression (with native if() for readback / projection).
  let resultExpr;
  let projMeta = null;
  const projectionRecords = [];
  if (opts.overrideResultExpr) {
    resultExpr = opts.overrideResultExpr(mkRef(-1), { localName, dag, resolveSupports });
  } else if (outNode.op === 'readback') {
    const colRef = localName.get(resolveSupports(outNode.colorNode));
    const tExpr = emitColorOrAny(dag, outNode.onTrue, mkRef(outId), emitOpts);
    const fExpr = emitColorOrAny(dag, outNode.onFalse, mkRef(outId), emitOpts);
    resultExpr = `if(style(${colRef}: ${outNode.matchColor}): ${tExpr}; else: ${fExpr})`;
  } else if (dag.meta.projection) {
    // Keep the same identity as the class before the common alpha restore.
    // In direct-kernel mode, WebKit 27.2 compares `style(--a: var(--b))` token-for-token
    // on typed `<color>` default parameters, so both sides must be typed `<color>` params.
    const { first, input, solution } = dag.meta.projection;
    const fId = resolveSupports(first.id);
    let point = localName.get(fId);
    if (!point) {
      const fNode = dag.nodes[fId];
      const fSrc = resolveSupports(fNode.op === 'pin' ? fNode.src : fId);
      const fExpr = substAll(emitColorOrAny(dag, fSrc, mkRef(-1), emitOpts));
      point = '--_clip';
      projectionRecords.push({ id: -1, name: point, kind: 'barrier', syntax: '<color>', expr: fExpr });
    }
    const ref = mkRef(-1);
    const target = emitColorOrAny(dag, input.id, ref, emitOpts);
    const search = emitColorOrAny(dag, solution.id, ref, emitOpts);
    let rhs = target;
    if (useDirectKernel) {
      projectionRecords.push({ id: -1, name: '--_ptgt', kind: 'barrier', syntax: '<color>', expr: substAll(target) });
      rhs = 'var(--_ptgt)';
      projMeta = { point, rhs, search: substAll(search) };
    }
    const pick = `if(style(${point}: ${rhs}): var(${point}); else: ${search})`;
    resultExpr = emitColorOrAny(dag, resolveSupports(outId), id => id === solution.id ? pick : ref(id), emitOpts);
  } else {
    resultExpr = emitColorOrAny(dag, resolveSupports(outId), mkRef(-1), emitOpts);
  }
  resultExpr = substAll(resultExpr);

  // Build inline zero-call-frame `none`-sentinel normalizer declarations.
  const allScanExprs = [
    ...relMacroDecls.map((r) => r.expr),
    ...localRecords.flatMap((r) => (r.lines ? r.lines : [r.expr])),
    ...projectionRecords.map((r) => r.expr),
    ...(okhslInvFnCss ? [okhslInvFnCss] : []),
    resultExpr,
  ];
  const noneSentinelDecls = [];
  const allScanJoined = allScanExprs.join(' ');
  for (const [orig, alias] of noneSentinelMap) {
    // Skip dead `none`-sentinel normalizers (e.g. specialized `--gamut-target` no longer referenced in the default branch).
    if (!allScanJoined.includes(alias)) continue;
    if (useDirectKernel) {
      const uni = findUniformFallback(alias, allScanExprs);
      const expr = uni !== null
        ? `if(style(${orig}: none): ${uni}; else: var(${orig}, ${uni}))`
        : `if(style(${orig}: none): initial; else: var(${orig}, initial))`;
      noneSentinelDecls.push({ name: alias, expr });
    } else {
      noneSentinelDecls.push({ name: alias, expr: `if(style(${orig}: none): initial; else: var(${orig}))` });
    }
  }

  // Build `@function` signature with `: initial` defaults for optional untyped params.
  const sig = args.map((a) => {
    if (a.includes(':')) return a;
    if (a.endsWith(' none')) return `${a.slice(0, -5)}: initial`;
    return `${a}: initial`;
  }).join(', ');

  // Legacy DagFnPool path (used for `color-interpolate` / `untypedColorWhen` / raw barrier refs).
  if (!useDirectKernel) {
    const bodyLines = [];
    for (const d of noneSentinelDecls) bodyLines.push(`    ${d.name}: ${d.expr};`);
    for (const d of relMacroDecls) bodyLines.push(`    ${d.name}: ${d.expr};`);
    for (const r of localRecords) {
      if (r.lines) { bodyLines.push(...r.lines); continue; }
      let expr = r.expr;
      if (r.kind === 'barrier') {
        const d = bDepth.get(r.id);
        if (r.syntax === '<color>') expr = pool.colorEval(d, expr);
        else if (r.syntax === '<number>') expr = pool.numEval(d, expr);
      }
      bodyLines.push(`    ${r.name}: ${expr};`);
    }
    for (const r of projectionRecords) {
      bodyLines.push(`    ${r.name}: ${pool.colorEval(0, r.expr)};`);
    }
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

  // Direct Typed-Default Kernel path:
  // Every typed barrier becomes a typed default parameter (`--_b0 <color>: <expr0>`) evaluated ONCE!
  // Leaf compute kernels emit `returns <type>` when `resultExpr` is large (>80 chars): paying 1 cheap 6k
  // serialization collapses a 1,000+ char token stream to ~30 chars so enclosing wrappers don't re-tokenize it!
  const allRecords = projectionRecords.length ? [...localRecords, ...projectionRecords] : localRecords;
  const hasTypedBarrier = allRecords.some((r) => r.kind === 'barrier' && r.syntax);
  const hasSupportsLocal = allRecords.some((r) => r.kind === 'supports');
  const leafRetClause = (returnType === '<color>' || returnType === '<number>')
    && resultExpr.length > 80
    && dag.name !== 'color-mix'
    && outNode.type.alpha !== 'missing'
    && !outNode.type.noBarrier
    ? ` returns ${returnType}`
    : '';

  // No typed barriers: emit directly as one function.
  if (!hasTypedBarrier) {
    const bodyLines = [];
    for (const d of noneSentinelDecls) bodyLines.push(`    ${d.name}: ${d.expr};`);
    for (const d of relMacroDecls) bodyLines.push(`    ${d.name}: ${d.expr};`);
    for (const r of allRecords) {
      if (r.lines) bodyLines.push(...r.lines);
      else bodyLines.push(`    ${r.name}: ${r.expr};`);
    }
    const retClause = isPrivateFn ? leafRetClause : ` returns ${returnType}`;
    const css = [
      ...(okhslInvFnCss ? [okhslInvFnCss] : []),
      `@function ${fnName}(${sig})${retClause} {`,
      ...(isPrivateFn && !hasSupportsLocal
        ? [...bodyLines.map((l) => l.slice(2)), `  result: ${resultExpr};`]
        : [`  result: ${fallback};`, `  ${FN_SUPPORTS} {`, ...bodyLines, `    result: ${resultExpr};`, `  }`]),
      `}`,
    ].join('\n');
    return { css, fnName, maxBarrierDepth: Math.max(-1, ...bDepth.values()) };
  }

  // Partition locals AND relMacros into:
  //   - `preLines`: wrapper-level untyped locals (none-sentinels, @supports locals, and any untyped
  //     local / relMacro that does NOT reference any kernel-level typed barrier or kernel local)
  //   - `kernelParamItems`: typed barriers + any kernel-resident local / relMacro referenced by a typed barrier
  //   - `kernelBodyLines`: remaining kernel-resident untyped locals evaluated inside the kernel body
  const allUnordered = [
    ...relMacroDecls.map((d) => ({ id: -1, name: d.name, kind: 'local', syntax: null, expr: d.expr, isRelMacro: true })),
    ...allRecords,
  ];
  const kernelSet = new Set();
  for (const r of allUnordered) {
    if (r.kind === 'barrier' && r.syntax) kernelSet.add(r.name);
  }
  const refsSet = (expr, set) => {
    for (const nm of set) {
      if (expr.includes(nm)) return true;
    }
    return false;
  };
  // Propagate forward: any local/relMacro referencing a kernel var becomes kernel-resident.
  for (let changed = true; changed;) {
    changed = false;
    for (const r of allUnordered) {
      if (r.kind === 'local' && !kernelSet.has(r.name) && refsSet(r.expr, kernelSet)) {
        kernelSet.add(r.name);
        changed = true;
      }
    }
  }
  // Find which kernel-resident untyped locals/relMacros are referenced by any typed barrier (must be default params, not body).
  const neededInDefaults = new Set();
  for (const r of allUnordered) {
    if (r.kind === 'barrier' && r.syntax) neededInDefaults.add(r.name);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const r of allUnordered) {
      if (!neededInDefaults.has(r.name)) continue;
      for (const other of allUnordered) {
        if (other.kind === 'local' && kernelSet.has(other.name) && !neededInDefaults.has(other.name) && r.expr.includes(other.name)) {
          neededInDefaults.add(other.name);
          changed = true;
        }
      }
    }
  }
  // Also: if a wrapper-side local/relMacro (NOT in `kernelSet`) is referenced by a kernel param, keep it in wrapper (already in scope);
  // it CANNOT reference `kernelSet` because of the fixed-point propagation above!

  // Order helper: `inlineFnLocals` in `functions.mjs` only substitutes forward (`j > i`) across default params,
  // so every default parameter MUST appear AFTER all default parameters it references!
  const topoOrderParams = (items) => {
    const byName = new Map(items.map((it) => [it.name, it]));
    const visited = new Set();
    const out = [];
    const visit = (it) => {
      if (visited.has(it.name)) return;
      visited.add(it.name);
      for (const m of it.expr.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)) {
        const dep = byName.get(m[1]);
        if (dep && dep !== it) visit(dep);
      }
      out.push(it);
    };
    for (const it of items) visit(it);
    return out;
  };

  // WebKit 27.2 evaluates `style(--arg: ...)` inside a parameter default against the CALLER's scope, NOT the
  // current function's incoming parameters. Only inline defaults onto a private function's own signature when
  // no default parameter queries `style(--arg)` on one of its own incoming `paramNames`.
  const queriesOwnParam = (expr) => {
    for (const m of expr.matchAll(/style\(\s*(--[\w-]+)/g)) {
      if (paramNames.has(m[1])) return true;
    }
    return false;
  };
  const canInlinePrivateParams = isPrivateFn
    && !hasSupportsLocal
    && !noneSentinelDecls.some((d) => queriesOwnParam(d.expr))
    && !allUnordered.some((r) => (r.kind === 'barrier' || !kernelSet.has(r.name) || neededInDefaults.has(r.name)) && r.expr && queriesOwnParam(r.expr));

  if (canInlinePrivateParams) {
    // Private helper with no self-param `style()` queries in defaults:
    // Append typed defaults + prerequisite untyped defaults directly onto its parameter list!
    const paramItems = [];
    const bodyLines = [];
    for (const d of noneSentinelDecls) {
      if (!hasTopLevelComma(d.expr)) paramItems.push({ name: d.name, syntax: null, expr: d.expr });
      else bodyLines.push(`  ${d.name}: ${d.expr};`);
    }
    for (const r of allUnordered) {
      if (r.kind === 'barrier' && r.syntax) {
        paramItems.push({ name: r.name, syntax: r.syntax, expr: r.expr });
      } else if (!kernelSet.has(r.name) || neededInDefaults.has(r.name)) {
        if (!hasTopLevelComma(r.expr)) paramItems.push({ name: r.name, syntax: null, expr: r.expr });
        else bodyLines.push(`  ${r.name}: ${r.expr};`);
      } else {
        bodyLines.push(`  ${r.name}: ${r.expr};`);
      }
    }
    const defaultParams = topoOrderParams(paramItems).map((it) => (it.syntax ? `${it.name} ${it.syntax}: ${it.expr}` : `${it.name}: ${it.expr}`));
    const fullParams = sig ? `${sig}, ${defaultParams.join(', ')}` : defaultParams.join(', ');
    const css = [
      ...(okhslInvFnCss ? [okhslInvFnCss] : []),
      `@function ${fnName}(${fullParams})${leafRetClause} {`,
      ...bodyLines,
      `  result: ${resultExpr};`,
      `}`,
    ].join('\n');
    return { css, fnName, maxBarrierDepth: Math.max(-1, ...bDepth.values()) };
  }

  // Wrapper + zero-arg typed-default kernel:
  // Public functions carry their frozen signature, `returns <type>`, and `FN_SUPPORTS` once;
  // private helpers needing body-bound `style(--arg)` normalization emit a thin untyped-return wrapper.
  const slug = fnName.startsWith('--gamut--') ? fnName.slice('--gamut--'.length)
    : fnName.startsWith('--gamut-') ? fnName.slice('--gamut-'.length)
      : dag.name;
  const kernelName = `--gamut--k-${slug}`;
  const indent = isPrivateFn ? '  ' : '    ';
  const preLines = [];
  for (const d of noneSentinelDecls) preLines.push(`${indent}${d.name}: ${d.expr};`);
  const kernelParamItems = [];
  const kernelBodyLines = [];
  for (const r of allUnordered) {
    if (r.lines) {
      preLines.push(...(isPrivateFn ? r.lines.map((l) => l.slice(2)) : r.lines));
    } else if (r.kind === 'barrier' && r.syntax) {
      kernelParamItems.push({ name: r.name, syntax: r.syntax, expr: r.expr });
    } else if (!kernelSet.has(r.name)) {
      preLines.push(`${indent}${r.name}: ${r.expr};`);
    } else if (neededInDefaults.has(r.name) && !hasTopLevelComma(r.expr)) {
      kernelParamItems.push({ name: r.name, syntax: null, expr: r.expr });
    } else {
      kernelBodyLines.push(`  ${r.name}: ${r.expr};`);
    }
  }
  const kernelParams = topoOrderParams(kernelParamItems).map((it) => (it.syntax ? `${it.name} ${it.syntax}: ${it.expr}` : `${it.name}: ${it.expr}`));
  let kernelCss;
  // Direct L <= Lc, s <= 0.8 fast-path for default sRGB `--gamut-okhsl-from()`:
  // Evaluates ONLY (inSafe, cb, cusp) before checking L <= Lc && s <= 0.8; when satisfied,
  // computes the output directly in 5 oklab hops and skips tgt / pa / pt1 / qm completely!
  const canOkhslFastSplit = okhslSplit
    && opts.styleValues?.['--gamut-target'] === '__gamut_default__'
    && okhslSplit.cbId !== null
    && okhslSplit.cuspId !== null
    && okhslSplit.lNewId !== null
    && noneSentinelMap.has('--gamut-okhsl-s')
    && noneSentinelMap.has('--gamut-okhsl-l');
  if (canOkhslFastSplit) {
    const cbName = localName.get(okhslSplit.cbId);
    const cuspName = localName.get(okhslSplit.cuspId);
    const tgtName = localName.get(okhslSplit.tgtId);
    const sAlias = noneSentinelMap.get('--gamut-okhsl-s');
    const lAlias = noneSentinelMap.get('--gamut-okhsl-l');
    const orderedK = topoOrderParams(kernelParamItems);
    const tgtIdx = orderedK.findIndex((it) => it.name === tgtName);
    const cbIdx = orderedK.findIndex((it) => it.name === cbName);
    const cuspIdx = orderedK.findIndex((it) => it.name === cuspName);
    if (cbName && cuspName && tgtName && tgtIdx > cuspIdx && cuspIdx > cbIdx) {
      // Partition kernel parameters into prefix (up to & including cusp, needed by fast path) vs tail (slow path only).
      const fastItems = [];
      const slowItems = [];
      const slowNames = new Set();
      for (const it of orderedK) {
        const isSlow = it.name === tgtName || [...slowNames].some((sn) => it.expr.includes(sn));
        if (isSlow) { slowNames.add(it.name); slowItems.push(it); }
        else fastItems.push(it);
      }
      const lNewStr = substAll(emitNumExpr(dag, okhslSplit.lNewId, mkRef(okhslSplit.tgtId), { topChannel: true }));
      const slowName = `--gamut--k-okhsl-slow${opts._suffix ?? ''}`;
      const slowBlob = [...slowItems.map((it) => it.expr), ...kernelBodyLines, resultExpr].join(' ');
      const slowBound = new Set(slowItems.map((it) => it.name));
      const slowExplicit = [];
      const slowExplicitParams = [];
      for (const it of fastItems) {
        if (!slowBound.has(it.name) && slowBlob.includes(it.name)) {
          slowExplicit.push(it.name);
          const esc = it.name.replace(/-/g, '\\-');
          const needsType = new RegExp(`style\\([^)]*${esc}(?=[\\s:)])|var\\(\\s*${esc}\\s*,`).test(slowBlob);
          slowExplicitParams.push(it.syntax && needsType ? `${it.name} ${it.syntax}` : it.name);
        }
      }
      for (const d of noneSentinelDecls) {
        if (!slowBound.has(d.name) && slowBlob.includes(d.name)) {
          slowExplicit.push(d.name);
          slowExplicitParams.push(d.name);
        }
      }
      const slowParamList = [
        ...slowExplicitParams,
        ...slowItems.map((it) => (it.syntax ? `${it.name} ${it.syntax}: ${it.expr}` : `${it.name}: ${it.expr}`)),
      ];
      const slowCall = `${slowName}(${slowExplicit.map((nm) => `var(${nm})`).join(', ')})`;
      const slowFnCss = [
        `@function ${slowName}(${slowParamList.join(', ')})${leafRetClause} {`,
        ...kernelBodyLines,
        `  result: ${resultExpr};`,
        `}`,
      ].join('\n');
      const midL = `oklab(from var(${cbName}) calc(.115 + 1 / max(1e-6, 7.45 + 4.16 * b + a * (-2.2 + 1.75 * b + a * (-2.14 - 10 * b + a * (-4.25 + 5.39 * b + 4.7 * a))))) calc(.112 + 1 / max(1e-6, 1.61 - .681 * b + a * (.404 + .901 * b + a * (-.271 + .612 * b + a * (-.454 * b - .147 * a))))) clamp(1e-6, var(--_ln), .999999) / 1)`;
      const c0Mid = `oklab(from ${midL} calc(.9 * b * l * (1 - b) * a / max(1e-30, sqrt(hypot(pow(b * l, 2), pow((1 - b) * a, 2))))) calc(.8 * b * (1 - b) / max(1e-30, hypot(b, 2 * (1 - b)))) 0 / 1)`;
      const sCl = `clamp(-2, var(${sAlias}, -999), 4)`;
      const cDirect = `oklab(from ${c0Mid} calc(${sCl} * a / max(1e-30, 1 - (1.25 - a / max(1e-30, l)) * ${sCl})) none none / none)`;
      const lExpr = 'max(0, var(--_ln))';
      const alphaSrc = 'if(style(--gamut-in: currentcolor): transparent; style(--gamut-in: currentColor): transparent; else: var(--gamut-in, black))';
      const outDirect = `oklab(from color-mix(in oklab, oklab(from color-mix(in oklab, oklab(from var(${cbName}) none a b / 1), ${cDirect}) none calc(l * a) calc(l * b) / none), oklab(from ${alphaSrc} none none none / calc(alpha * .5 + .5))) ${lExpr} calc(a * min(1, 1e6 * ${lExpr}, 1e6 * (1 - ${lExpr}))) calc(b * min(1, 1e6 * ${lExpr}, 1e6 * (1 - ${lExpr}))) / calc(alpha * 2 - 1))`;
      const fastParams = [
        ...fastItems.map((it) => (it.syntax ? `${it.name} ${it.syntax}: ${it.expr}` : `${it.name}: ${it.expr}`)),
        `--_ln <number>: if(style(${lAlias}: -999): -1; else: ${lNewStr})`,
        `--_kf <color>: if(style(${sAlias}: -999) or style(${lAlias}: -999): oklab(0 0 0); else: oklab(from var(${cuspName}) 0 0 0 / calc(max(0, sign(clamp(1e-6, var(--_ln), .999999) - l)) + max(0, sign(${sCl} - 0.800001)))))`,
      ];
      kernelCss = [
        slowFnCss,
        `@function ${kernelName}(${fastParams.join(', ')})${leafRetClause} {`,
        `  result: if(style(--_kf: oklab(0 0 0 / 0)): ${outDirect}; else: ${slowCall});`,
        `}`,
      ].join('\n');
    }
  }
  // Call-by-need projection-guard lazy thunk splitting for `dag.meta.projection`
  // (`fit-screen`, `minde-3d`, `cam16-fit`, `ciede2000-fit`):
  // Evaluates ONLY the in-gamut gate (`point` + `--_ptgt` + prerequisites) in the fast kernel,
  // deferring all 5-14 out-of-gamut solver barriers into a private lazy `--gamut--kp-<slug>()` thunk!
  if (!kernelCss && projMeta && dag.name !== 'fit-screen' && !opts._noProjSplit && resultExpr.includes(projMeta.search)) {
    const orderedK = topoOrderParams(kernelParamItems);
    const byName = new Map(orderedK.map((it) => [it.name, it]));
    const bodyDeclMap = new Map();
    for (const ln of kernelBodyLines) {
      const m = /^\s*(--[\w-]+):\s*([\s\S]+);$/.exec(ln);
      if (m) bodyDeclMap.set(m[1], m[2]);
    }
    const outerNoSearch = resultExpr.replace(projMeta.search, '');
    const fastNeeded = new Set([projMeta.point, '--_ptgt']);
    const scanFast = (txt) => {
      for (const m of txt.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)) {
        if (!fastNeeded.has(m[1])) {
          fastNeeded.add(m[1]);
          if (byName.has(m[1])) scanFast(byName.get(m[1]).expr);
          if (bodyDeclMap.has(m[1])) scanFast(bodyDeclMap.get(m[1]));
        }
      }
    };
    scanFast(outerNoSearch);
    for (const nm of [...fastNeeded]) {
      if (byName.has(nm)) scanFast(byName.get(nm).expr);
      if (bodyDeclMap.has(nm)) scanFast(bodyDeclMap.get(nm));
    }
    const fastItems = orderedK.filter((it) => fastNeeded.has(it.name));
    const slowItems = orderedK.filter((it) => !fastNeeded.has(it.name));
    if (slowItems.length >= 2) {
      const slowNames = new Set(slowItems.map((it) => it.name));
      const fastBodyLines = [];
      const slowBodyLines = [];
      for (const ln of kernelBodyLines) {
        const m = /^\s*(--[\w-]+):/.exec(ln);
        if (m && fastNeeded.has(m[1])) fastBodyLines.push(ln);
        else slowBodyLines.push(ln);
      }
      const slowName = `--gamut--kp-${slug}`;
      const slowBlob = [...slowItems.map((it) => it.expr), ...slowBodyLines, projMeta.search].join(' ');
      const slowExplicit = [];
      const slowExplicitParams = [];
      for (const it of fastItems) {
        if (!slowNames.has(it.name) && slowBlob.includes(it.name)) {
          slowExplicit.push(it.name);
          const esc = it.name.replace(/-/g, '\\-');
          const needsType = new RegExp(`style\\([^)]*${esc}(?=[\\s:)])|var\\(\\s*${esc}\\s*,`).test(slowBlob);
          slowExplicitParams.push(it.syntax && needsType ? `${it.name} ${it.syntax}` : it.name);
        }
      }
      for (const d of noneSentinelDecls) {
        if (!slowNames.has(d.name) && !slowExplicit.includes(d.name) && slowBlob.includes(d.name)) {
          slowExplicit.push(d.name);
          slowExplicitParams.push(d.name);
        }
      }
      for (const ln of fastBodyLines) {
        const m = /^\s*(--[\w-]+):/.exec(ln);
        if (m && !slowNames.has(m[1]) && !slowExplicit.includes(m[1]) && slowBlob.includes(m[1])) {
          slowExplicit.push(m[1]);
          slowExplicitParams.push(m[1]);
        }
      }
      const slowParamList = [
        ...slowExplicitParams,
        ...slowItems.map((it) => (it.syntax ? `${it.name} ${it.syntax}: ${it.expr}` : `${it.name}: ${it.expr}`)),
      ];
      const slowRet = returnType === '<color>' ? ' returns <color>' : '';
      const slowCall = `${slowName}(${slowExplicit.map((nm) => `var(${nm})`).join(', ')})`;
      const slowFnCss = [
        `@function ${slowName}(${slowParamList.join(', ')})${slowRet} {`,
        ...slowBodyLines,
        `  result: ${projMeta.search};`,
        `}`,
      ].join('\n');
      const fastParams = fastItems.map((it) => (it.syntax ? `${it.name} ${it.syntax}: ${it.expr}` : `${it.name}: ${it.expr}`));
      const fastResult = resultExpr.replace(projMeta.search, slowCall);
      kernelCss = [
        slowFnCss,
        `@function ${kernelName}(${fastParams.join(', ')})${leafRetClause} {`,
        ...fastBodyLines,
        `  result: ${fastResult};`,
        `}`,
      ].join('\n');
    }
  }
  if (!kernelCss) {
    kernelCss = [
      `@function ${kernelName}(${kernelParams.join(', ')})${leafRetClause} {`,
      ...kernelBodyLines,
      `  result: ${resultExpr};`,
      `}`,
    ].join('\n');
  }
  const kernelCallExpr = `${kernelName}()`;
  const wrapperCss = isPrivateFn
    ? [
        `@function ${fnName}(${sig}) {`,
        ...preLines,
        `  result: ${kernelCallExpr};`,
        `}`,
      ].join('\n')
    : [
        `@function ${fnName}(${sig}) returns ${returnType} {`,
        `  result: ${fallback};`,
        `  ${FN_SUPPORTS} {`,
        ...preLines,
        `    result: ${kernelCallExpr};`,
        `  }`,
        `}`,
      ].join('\n');
  const css = [
    ...(okhslInvFnCss ? [okhslInvFnCss] : []),
    kernelCss,
    wrapperCss,
  ].join('\n');

  return { css, fnName, maxBarrierDepth: Math.max(-1, ...bDepth.values()) };
}
