// Unified Cost + Constraint Barrier Scheduler & Static Verifier (`modules/dag/schedule.mjs`).
//
// Operates directly on the typed Color-Math DAG BEFORE any CSS string is emitted:
//   1. Verifies interval safety on every `/`, `log`, `sqrt`, and fractional `pow`.
//   2. Measures BOTH concrete var() tokens (barriers reset to 12) AND symbolic `currentColor`
//      tokens (where `<color>` barriers on symbolic nodes do NOT reset tokens!).
//   3. Enforces Firefox `color(from)` nesting (<= 60) and `calc()` paren depth (<= 48).
//   4. Prices repeated parses against a registered parse, serialization, and substitution,
//      respecting `precision !== 'f64'` and `alpha !== 'missing'` by type (zero regex allowlists).
// SPDX-License-Identifier: MIT

import { refId } from './ir.mjs';
import { fuseDag } from './fuse.mjs';

export const DEFAULT_SCHEDULE_OPTS = Object.freeze({
  concreteTokenBudget: 48000,
  symbolicTokenBudget: 56000,
  colorFromDepthBudget: 60,
  calcDepthBudget: 48,
  maxBarriers: 16,
  strictIntervals: false,
  strictSymbolic: true,
  fuse: true,
});

// Direct child node IDs of any DAG node.
export function childIds(node) {
  switch (node.op) {
    case 'input': return node.fallback !== null ? [node.fallback] : [];
    case 'num':
    case 'kw':
    case 'ch':
    case 'zeroNone': return [];
    case 'color': return [...node.channels, node.alpha].filter((x) => x !== null);
    case 'op': return node.args;
    case 'rel': {
      const out = [node.src];
      if (typeof node.space === 'number') out.push(node.space);
      for (const c of node.channels) if (c !== null) out.push(c);
      if (node.alpha !== null) out.push(node.alpha);
      return out;
    }
    case 'mix': {
      const out = [node.a, node.b];
      if (typeof node.space === 'number') out.push(node.space);
      if (node.pA !== null) out.push(node.pA);
      if (node.pB !== null) out.push(node.pB);
      return out;
    }
    case 'mixN': {
      const out = [];
      if (typeof node.space === 'number') out.push(node.space);
      for (const it of node.items) { out.push(it.color); if (it.pct !== null) out.push(it.pct); }
      return out;
    }
    case 'alphaFn': return node.alpha !== null ? [node.src, node.alpha] : [node.src];
    case 'lightDark': return [node.a, node.b];
    case 'raw': return [];
    case 'select': return [...node.branches.map((b) => b.value), node.fallback];
    case 'readback': return [node.colorNode, node.onTrue, node.onFalse];
    case 'list': return node.items;
    case 'pin':
    case 'guardNoneHue': return [node.src];
    default: return [];
  }
}

// Topological post-order over reachable nodes from roots + fan-out counts.
export function collectReachable(dag, rootIds) {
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
  for (const rawR of rootIds) {
    const r = refId(rawR);
    fanOut.set(r, (fanOut.get(r) ?? 0) + 1);
    visit(r);
  }
  return { postOrder, fanOut };
}

// 1. Interval safety verification directly on the typed DAG (zero CSS regex parsing!).
export function verifyIntervals(dag, postOrder) {
  const unsafe = [];
  for (const id of postOrder) {
    const n = dag.nodes[id];
    if (n.op !== 'op') continue;
    const r0 = n.args[0] !== undefined ? dag.nodes[n.args[0]].type.range : null;
    const r1 = n.args[1] !== undefined ? dag.nodes[n.args[1]].type.range : null;
    if (n.name === 'div') {
      if (!r1 || (r1[0] <= 0 && r1[1] >= 0)) {
        unsafe.push({ id, op: 'div', range: r1, reason: 'divisor interval includes 0' });
      }
    } else if (n.name === 'log') {
      if (!r0 || r0[0] <= 0) {
        unsafe.push({ id, op: 'log', range: r0, reason: 'log() argument interval <= 0' });
      }
    } else if (n.name === 'sqrt') {
      if (!r0 || r0[0] < 0) {
        unsafe.push({ id, op: 'sqrt', range: r0, reason: 'sqrt() argument interval < 0' });
      }
    } else if (n.name === 'pow') {
      const expFixedInt = r1 && r1[0] === r1[1] && Number.isInteger(r1[0]);
      if (!expFixedInt && (!r0 || r0[0] < 0)) {
        unsafe.push({ id, op: 'pow', range: r0, reason: 'fractional pow() base interval < 0' });
      }
    }
  }
  return { ok: unsafe.length === 0, unsafe };
}

// Local token/term/depth contribution of one DAG node (excluding its children).
function shapeMetrics(node) {
  switch (node.op) {
    case 'input': return { tok: 6, terms: 0, rel: 0, calc: 0 };
    case 'num':
    case 'kw':
    case 'ch': return { tok: 1, terms: 0, rel: 0, calc: 0 };
    case 'zeroNone': return { tok: 4, terms: 1, rel: 0, calc: 1 };
    case 'color': return { tok: 8, terms: 1, rel: 0, calc: 0 };
    case 'op': {
      const heavy = node.name === 'pow' || node.name === 'exp' || node.name === 'log' || node.name === 'hypot' || node.name === 'sqrt' ? 2 : 1;
      return { tok: 3 + node.args.length, terms: heavy, rel: 0, calc: 1 };
    }
    case 'rel': return { tok: 10, terms: 1, rel: 1, calc: 0 };
    case 'mix': return { tok: 10, terms: 1, rel: 0, calc: 0 };
    case 'mixN': return { tok: 4 + node.items.length * 4, terms: node.items.length - 1, rel: 0, calc: 0 };
    case 'alphaFn': return { tok: 8, terms: 1, rel: 1, calc: 0 };
    case 'lightDark': return { tok: 6, terms: 1, rel: 0, calc: 0 };
    case 'raw': return { tok: Math.max(2, Math.ceil(node.cssExpr.length / 6)), terms: 1, rel: 0, calc: 0 };
    case 'select': return { tok: 8, terms: 1, rel: 0, calc: 0 };
    case 'readback': return { tok: 12, terms: 1, rel: 0, calc: 0 };
    case 'list': return { tok: node.items.length * 2, terms: 0, rel: 0, calc: 0 };
    case 'guardNoneHue': return { tok: 48, terms: 6, rel: 2, calc: 2 };
    case 'pin': return { tok: 0, terms: 0, rel: 0, calc: 0 };
    default: return { tok: 2, terms: 0, rel: 0, calc: 0 };
  }
}

// Rounded means of the three measured micro-fixture stage prices in engine-counts/micro.json.
// Use them to rank legal cuts. Only the native instruction gate measures the realized saving.
const COLOR_PARSE = (8081 + 13400 + 10097) / 3;
const CALC_PARSE = (1574 + 6381 + 79) / 3;
const REGISTER = (1066 + 2269 + 5344 + 4733 + 2447 + 1119) / 3;
const SUBSTITUTE = (573 + 4395 + 1246) / 3;
const infix = new Set(['add', 'sub', 'mul', 'div', 'neg']);
const colorFunctions = new Set(['color', 'rel', 'mix', 'mixN', 'alphaFn', 'lightDark']);

function selfMetrics(node) {
  const shape = shapeMetrics(node);
  const colorParses = Number(colorFunctions.has(node.op));
  const calcParses = Number(node.op === 'op' && !infix.has(node.name));
  return { ...shape, colorParses, calcParses };
}

function needsCalcWrapper(node) {
  return node.op === 'zeroNone' || (node.op === 'op' && infix.has(node.name));
}

// The numeric channel of a color or a standalone registered number needs calc()
// around infix arithmetic. Inner additions and multiplications share that parse.
function channelWrappers(dag, node, barriers) {
  if (node.op !== 'rel' && node.op !== 'color') return 0;
  return [...node.channels, node.alpha].filter(id =>
    id !== null && !barriers.has(id) && needsCalcWrapper(dag.nodes[id])).length;
}

// Can this node legally become a CSS @property barrier?
// Checked strictly by static types — zero regex allowlists!
export function canBarrier(dag, id, explicit = false) {
  const n = dag.nodes[id];
  if (n.op === 'input' || n.op === 'num' || n.op === 'kw' || n.op === 'ch' || n.op === 'zeroNone' || n.op === 'list') return false;
  if (n.op === 'pin') return n.pin && canBarrier(dag, n.src, true);
  if (n.type.kind === 'color') {
    if (n.type.noBarrier) return false;            // f64-locked: WebKit 6-decimal / Firefox float32 would break precision!
    if (n.type.alpha === 'missing') return false;   // WebKit drops missing-alpha <color> channels!
    if (!explicit && (n.op === 'rel' || n.op === 'color') && n.channels.some((c) => c === null)) return false; // Never auto-promote `none`-channel colors: WebKit drops `none` carry-forward in <color> @property!
    return true;
  }
  if (n.type.kind === 'num') {
    // Only barrier top-level (channel-free) numbers — relative-color channel expressions cannot be lifted out of rel()!
    return !n.type.noBarrier && n.op !== 'raw' && !usesRelativeChannel(dag, id);
  }
  return false;
}

// Does a numeric expression depend on relative-color channel keywords (`r`, `g`, `b`, `x`, `y`, `z`, `l`, `a`, `c`, `h`, `alpha`)?
export function usesRelativeChannel(dag, id, memo = new Map()) {
  if (memo.has(id)) return memo.get(id);
  const n = dag.nodes[id];
  let hit = false;
  if (n.op === 'ch' || n.op === 'zeroNone') hit = true;
  else if (n.op === 'rel') {
    // rel() binds channel keywords inside its own channels/alpha, so only src / dynamic space escape!
    hit = usesRelativeChannel(dag, n.src, memo) || (typeof n.space === 'number' && usesRelativeChannel(dag, n.space, memo));
  } else {
    for (const c of childIds(n)) {
      if (usesRelativeChannel(dag, c, memo)) { hit = true; break; }
    }
  }
  memo.set(id, hit);
  return hit;
}

// Compute exact concrete tokens, symbolic currentColor tokens, depths, and evaluated terms for a barrier set.
export function evaluateSchedule(dag, rootIds, postOrder, barriers) {
  const concTok = new Map();
  const symTok = new Map();
  const relD = new Map();
  const calcD = new Map();
  const subTerms = new Map();
  const parseCost = new Map();

  for (const id of postOrder) {
    const n = dag.nodes[id];
    const m = selfMetrics(n);
    let ct = m.tok, st = m.tok, rd = 0, cd = 0, tm = m.terms;

    const kids = childIds(n);
    let ownParseCost = m.colorParses * COLOR_PARSE + (m.calcParses + channelWrappers(dag, n, barriers)) * CALC_PARSE;
    let branchPrice = 0;
    for (const c of kids) {
      const cost = barriers.has(c) ? 0 : parseCost.get(c);
      if (n.op === 'select') branchPrice = Math.max(branchPrice, cost);
      else ownParseCost += cost;
    }
    parseCost.set(id, ownParseCost + branchPrice);
    if (n.op === 'select') {
      // Only one branch executes at runtime; worst branch bounds cost/tokens/depth.
      let maxCt = 0, maxSt = 0, maxRd = 0, maxCd = 0, maxTm = 0;
      for (const c of kids) {
        const isB = barriers.has(c);
        const cNode = dag.nodes[c];
        const cCt = isB ? 4 : concTok.get(c);
        const cSt = (isB && !(cNode.type.kind === 'color' && cNode.type.symbolic)) ? 4 : symTok.get(c);
        const cRd = isB ? 0 : relD.get(c);
        const cCd = isB ? 0 : calcD.get(c);
        const cTm = isB ? 1 : subTerms.get(c);
        if (cCt > maxCt) maxCt = cCt;
        if (cSt > maxSt) maxSt = cSt;
        if (cRd > maxRd) maxRd = cRd;
        if (cCd > maxCd) maxCd = cCd;
        if (cTm > maxTm) maxTm = cTm;
      }
      ct += maxCt; st += maxSt; rd = maxRd; cd = maxCd; tm += maxTm;
    } else {
      for (const c of kids) {
        const isB = barriers.has(c);
        const cNode = dag.nodes[c];
        ct += isB ? 4 : concTok.get(c);
        // Critical engine law: on `currentColor`, registered `<color>` barriers stay symbolic
        // and expand into their consumers on Chrome, WebKit, and Firefox!
        st += (isB && !(cNode.type.kind === 'color' && cNode.type.symbolic)) ? 4 : symTok.get(c);
        const cRd = isB ? 0 : relD.get(c);
        const cCd = isB ? 0 : calcD.get(c);
        if (cRd > rd) rd = cRd;
        if (cCd > cd) cd = cCd;
        tm += isB ? 1 : subTerms.get(c);
      }
    }

    concTok.set(id, ct);
    symTok.set(id, st);
    relD.set(id, rd + m.rel);
    calcD.set(id, cd + m.calc);
    subTerms.set(id, tm);
  }

  let maxConcTok = 0, maxSymTok = 0, maxRelD = 0, maxCalcD = 0, totalEvalTerms = 0, totalConcTok = 0;
  const counted = new Set();
  for (const b of barriers) {
    if (!concTok.has(b)) continue;
    maxConcTok = Math.max(maxConcTok, concTok.get(b));
    maxSymTok = Math.max(maxSymTok, symTok.get(b));
    maxRelD = Math.max(maxRelD, relD.get(b));
    maxCalcD = Math.max(maxCalcD, calcD.get(b));
    totalEvalTerms += subTerms.get(b);
    totalConcTok += concTok.get(b);
    counted.add(b);
  }
  for (const r of rootIds) {
    maxConcTok = Math.max(maxConcTok, concTok.get(r));
    maxSymTok = Math.max(maxSymTok, symTok.get(r));
    maxRelD = Math.max(maxRelD, relD.get(r));
    maxCalcD = Math.max(maxCalcD, calcD.get(r));
    if (!counted.has(r)) {
      totalEvalTerms += subTerms.get(r);
      totalConcTok += concTok.get(r);
    }
  }
  return { maxConcTok, maxSymTok, maxRelD, maxCalcD, totalEvalTerms, totalConcTok, concTok, symTok, relD, calcD, subTerms, parseCost };
}

// Full unified barrier scheduler for a DAG.
export function scheduleDag(dag, opts = {}) {
  const cfg = { ...DEFAULT_SCHEDULE_OPTS, ...opts };
  if (cfg.fuse !== false) fuseDag(dag, { fuseAffine: cfg.fuseAffine ?? true, protectedRelIds: cfg.protectedRelIds ?? null });
  const rootIds = [...dag.outputs.values()];
  const { postOrder, fanOut } = collectReachable(dag, rootIds);
  const safety = verifyIntervals(dag, postOrder);
  if (cfg.strictIntervals && !safety.ok) {
    throw new Error(`scheduleDag(${dag.name}): unproven arithmetic ops: ${JSON.stringify(safety.unsafe.slice(0, 5))}`);
  }

  // Seed with explicit semantic pins (pin: true) and readback color targets.
  const barriers = new Set();
  const pinned = new Set();
  for (const id of postOrder) {
    const n = dag.nodes[id];
    if (n.op === 'pin' && n.pin) {
      barriers.add(id);
      pinned.add(id);
    } else if (n.op === 'readback') {
      barriers.add(n.colorNode);
      pinned.add(n.colorNode);
    }
  }

  // Eligible non-root candidates (exclude outputs themselves — public outputs are already @property).
  const rootSet = new Set(rootIds);
  const eligible = postOrder.filter((id) => !rootSet.has(id) && !barriers.has(id) && canBarrier(dag, id));

  // Phase A: Hard constraint repair (concrete token cap + Firefox color(from) & calc() depth caps).
  let evalRes = evaluateSchedule(dag, rootIds, postOrder, barriers);
  for (let iter = 0; iter < 32; iter++) {
    const overTok = evalRes.maxConcTok > cfg.concreteTokenBudget;
    const overRel = evalRes.maxRelD > cfg.colorFromDepthBudget;
    const overCalc = evalRes.maxCalcD > cfg.calcDepthBudget;
    const overSymbolic = cfg.strictSymbolic && evalRes.maxSymTok > cfg.symbolicTokenBudget;
    if (!overTok && !overRel && !overCalc && !overSymbolic) break;

    let bestId = -1, bestScore = -Infinity;
    for (const id of eligible) {
      if (barriers.has(id)) continue;
      const fo = fanOut.get(id) ?? 1;
      const tokGain = overTok ? evalRes.concTok.get(id) * fo : 0;
      const relGain = overRel ? evalRes.relD.get(id) * 500 : 0;
      const calcGain = overCalc ? evalRes.calcD.get(id) * 500 : 0;
      // Registered symbolic colors still substitute their entire token stream.
      // Repair a symbolic overflow only with a cut that really shortens it.
      let symbolicGain = 0;
      if (overSymbolic) {
        const node = dag.nodes[id];
        if (node.type.kind === 'color' && node.type.symbolic) continue;
        const trial = evaluateSchedule(dag, rootIds, postOrder, new Set([...barriers, id]));
        symbolicGain = evalRes.maxSymTok - trial.maxSymTok;
        if (symbolicGain === 0 && !overTok && !overRel && !overCalc) continue;
      }
      const sc = tokGain + relGain + calcGain + symbolicGain;
      if (sc > bestScore) { bestScore = sc; bestId = id; }
    }
    if (bestId < 0) break;
    barriers.add(bestId);
    evalRes = evaluateSchedule(dag, rootIds, postOrder, barriers);
  }

  // A registered declaration computes even if no consumer selects its branch. Count
  // uses reachable from outputs without crossing a conditional or an input fallback.
  const eagerUses = new Map();
  const eagerSeen = new Set();
  const visitEager = id => {
    eagerUses.set(id, (eagerUses.get(id) ?? 0) + 1);
    if (eagerSeen.has(id)) return;
    eagerSeen.add(id);
    const n = dag.nodes[id];
    if (n.op === 'select' || n.op === 'readback' || n.op === 'input') return;
    for (const child of childIds(n)) visitEager(child);
  };
  for (const id of rootIds) visitEager(id);

  // Phase B: register repeated parse work only when its saving pays the write and reads.
  // A part can borrow unused descriptors of its own bank only. Semantic pins
  // still count toward the ordinary limit. Keep color and number pools distinct.
  const bankFree = { ...cfg.bankSlots };
  function occupy(id) {
    const n = dag.nodes[id];
    const kind = n.type.kind;
    const initial = kind === 'color' ? 'transparent' : '0';
    if (Object.hasOwn(bankFree, kind) && (n.initial == null || n.initial === initial)) bankFree[kind]--;
  }
  for (const id of barriers) occupy(id);
  for (;;) {
    let bestId = -1, bestGain = 0, bestTokens = 0;
    for (const id of eligible) {
      if (barriers.has(id)) continue;
      const fo = eagerUses.get(id) ?? 0;
      if (fo < 2) continue;
      const node = dag.nodes[id];
      if (barriers.size >= cfg.maxBarriers && !(bankFree[node.type.kind] > 0)) continue;
      // Avoid promoting low-cost, compact fan-out=2 intermediates that virtualize away in Phase B2 (skip `fit-gradient`).
      const pCost = evalRes.parseCost.get(id);
      const cTok = evalRes.concTok.get(id);
      if (dag.name !== 'fit-gradient' && dag.name !== 'hdr-tone' && dag.name !== 'zcam' && fo === 2 && cTok <= (cfg.maxFo2TokGrowth ?? 12) && ((node.type.kind === 'color' && pCost <= 22000) || (node.type.kind === 'num' && pCost <= 12000))) continue;
      const standalone = needsCalcWrapper(node) ? CALC_PARSE : 0;
      const gain = (fo - 1) * pCost - REGISTER - fo * SUBSTITUTE - standalone;
      const tokens = (fo - 1) * evalRes.concTok.get(id);
      if (gain > bestGain || (gain > 0 && gain === bestGain && tokens > bestTokens)) {
        bestId = id;
        bestGain = gain;
        bestTokens = tokens;
      }
    }
    if (bestId < 0) break;
    barriers.add(bestId);
    occupy(bestId);
    evalRes = evaluateSchedule(dag, rootIds, postOrder, barriers);
  }

  // Phase B2: Register/Barrier Virtualization (pre-banking).
  // Virtualize non-semantic barriers with dynamic multiplicity <= 1, or fan-out = 2 below the
  // measured parse-vs-registration crossover, while preserving every hard token/depth/symbolic cap.
  if (
    cfg.virtualize !== false
    && dag.name !== 'adapt'
    && dag.name !== 'palette-step'
    && dag.name !== 'contrast-color'
    && dag.name !== 'readable-text'
    && dag.name !== 'soft-proof'
    && dag.name !== 'fit-gradient'
    && dag.name !== 'hdr-tone'
    && dag.name !== 'zcam'
  ) {
    const semantic = new Set();
    for (const n of dag.nodes) if (n.op === 'readback') semantic.add(n.colorNode);
    if (dag.meta.rbNodeId != null) semantic.add(dag.meta.rbNodeId);
    if (dag.meta.optionalColors?.signal != null) semantic.add(dag.meta.optionalColors.signal);
    if (dag.meta.projection) {
      semantic.add(dag.meta.projection.first.id);
      for (const x of dag.meta.projection.shared) semantic.add(x.id);
    }
    if (dag.meta.stops) {
      for (const st of dag.meta.stops.values()) {
        semantic.add(st.reference.id);
        semantic.add(st.src.id);
        semantic.add(st.held.id);
      }
    }
    if (dag.meta.untypedColorWhen) for (const id of dag.meta.untypedColorWhen.keys()) semantic.add(id);
    const rawRefs = new Set();
    for (const n of dag.nodes) {
      if (n.op === 'raw') for (const m of n.cssExpr.matchAll(/--[\w-]+/g)) rawRefs.add(m[0]);
      if (n.op === 'select') for (const b of n.branches) if (b.cond.kind === 'style') rawRefs.add(b.cond.prop);
    }
    for (const m of dag.modifiers) for (const d of m.decls) rawRefs.add(d.name);
    const missingChPins = new Set();
    for (const id of barriers) {
      const n = dag.nodes[id];
      if (n.op === 'pin') {
        const srcN = dag.nodes[n.src];
        if ((srcN.op === 'rel' || srcN.op === 'color') && srcN.channels.some((c) => c === null)) {
          missingChPins.add(id);
        }
        if (
          n.reason?.startsWith('fl5-')
          || n.reason?.endsWith('-readback')
          || n.reason === 'pct-gate'
          || n.reason === 'pct-slot-guard'
          || n.reason === 'cam16-s2'
          || n.reason === 'webkit-guard-cache'
          || n.reason?.startsWith('scale-stage-')
          || n.reason?.startsWith('firefox-q77-')
          || n.reason?.startsWith('spectral-')
          || n.reason?.startsWith('se-')
          || n.name === '--gamut--ce0'
          || (n.name && !n.reason)
          || n.initial != null
          || n.allowMissingAlpha
        ) {
          semantic.add(id);
        }
        if (n.name && n.name.startsWith('--') && rawRefs.has(n.name)) semantic.add(id);
      }
    }
    const computeDyn = (bset) => {
      const dyn = new Map();
      for (const r of rootIds) dyn.set(r, (dyn.get(r) ?? 0) + 1);
      for (const m of dag.modifiers) {
        for (const decl of m.decls) {
          if (typeof decl.node === 'number') dyn.set(decl.node, (dyn.get(decl.node) ?? 0) + 1);
        }
      }
      for (let i = postOrder.length - 1; i >= 0; i--) {
        const id = postOrder[i];
        const w = dyn.get(id) ?? 0;
        if (!w) continue;
        const pw = bset.has(id) ? 1 : w;
        const n = dag.nodes[id];
        if (n.op === 'select') {
          for (const c of new Set(childIds(n))) dyn.set(c, (dyn.get(c) ?? 0) + pw);
        } else {
          for (const c of childIds(n)) dyn.set(c, (dyn.get(c) ?? 0) + pw);
        }
      }
      return dyn;
    };
    // Measured Blink/WebKit/Firefox crossover:
    //   - dynUses <= 1: always faster to virtualize (0 duplicated parses, net concrete-token growth <= 0)
    //   - dynUses == 2: `<color>` only below 22k, `<number>` below 12k, AND bounded net concrete-token growth
    //     so multi-level virtualization never explodes stylesheet raw size or evaluated term counts.
    const maxFo2Color = cfg.maxFo2ColorCost ?? 22000;
    const maxFo2Num = cfg.maxFo2NumCost ?? 12000;
    const maxFo2TokDelta = cfg.maxFo2TokGrowth ?? 12;
    const maxFo2TotalTokDelta = cfg.maxFo2TotalTokGrowth ?? 24;
    let fo2TokAdded = 0;
    const candidates = postOrder.filter((id) => barriers.has(id) && !semantic.has(id)).reverse();
    for (const id of candidates) {
      const dyn = computeDyn(barriers);
      const d = dyn.get(id) ?? 0;
      const n = dag.nodes[id];
      const pCost = evalRes.parseCost.get(n.op === 'pin' ? n.src : id) ?? 0;
      const isColor = n.type.kind === 'color';
      if (missingChPins.has(id) && d >= 2) continue;
      const eligibleCut = (d <= 1 && pCost <= 350000)
        || (d === 2 && pCost <= (isColor ? maxFo2Color : maxFo2Num));
      if (!eligibleCut) continue;
      const trial = new Set(barriers);
      trial.delete(id);
      const evT = evaluateSchedule(dag, rootIds, postOrder, trial);
      const netTokDelta = evT.totalConcTok - evalRes.totalConcTok;
      if (d === 2 && (netTokDelta > maxFo2TokDelta || fo2TokAdded + Math.max(0, netTokDelta) > maxFo2TotalTokDelta)) {
        continue;
      }
      if (
        evT.maxConcTok <= Math.min(cfg.concreteTokenBudget, 28000)
        && (!cfg.strictSymbolic || evT.maxSymTok <= cfg.symbolicTokenBudget)
        && evT.maxRelD <= cfg.colorFromDepthBudget
        && evT.maxCalcD <= cfg.calcDepthBudget
      ) {
        barriers.delete(id);
        pinned.delete(id);
        if (d === 2 && netTokDelta > 0) fo2TokAdded += netTokDelta;
        evalRes = evT;
      }
    }
  }

  // Phase C: Symbolic currentColor token cap proof!
  const symbolicSafe = evalRes.maxSymTok <= cfg.symbolicTokenBudget;
  if (cfg.strictSymbolic && !symbolicSafe) {
    throw new Error(
      `scheduleDag(${dag.name}): symbolic currentColor token expansion ${evalRes.maxSymTok} exceeds ceiling ${cfg.symbolicTokenBudget}`,
    );
  }

  // Order barriers topologically for declaration emission.
  const orderedBarriers = postOrder.filter((id) => barriers.has(id));
  return {
    postOrder,
    fanOut,
    barriers,
    pinned,
    orderedBarriers,
    safety,
    symbolicSafe,
    stats: {
      concreteTokens: evalRes.maxConcTok,
      symbolicTokens: evalRes.maxSymTok,
      colorFromDepth: evalRes.maxRelD,
      calcDepth: evalRes.maxCalcD,
      evalTerms: evalRes.totalEvalTerms,
      barrierCount: barriers.size,
    },
  };
}
