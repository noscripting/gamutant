// Joint PartIR Barrier & Precision Scheduler.
// Analyzes a PartIR SSA DAG once and chooses the minimal safe set of typed `@property` barriers shared
// identically by BOTH `compilePartClass()` and `compilePartFunction()`, enforcing:
//   - WebKit 65,535 B var() token expansion ceiling (default budget: 52,000 B)
//   - Firefox 72-deep color(from ...) nesting ceiling (default budget: 60)
//   - Firefox 75-deep calc() paren ceiling (default budget: 48)
//   - Fan-out duplication ceiling (default: 1,200 B)
//   - Optional 3-engine precision verification via caller-supplied `twin: { engines, evalDeclBlock }`


const COLOR_FROM_RE = /\b(?:color|oklab|oklch|lab|lch|hsl|hwb)\(from\b/g;

function staticColorFromDepth(expr) {
  let maxD = 0, d = 0;
  const stack = [];
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') {
      let st = i - 1;
      while (st >= 0 && /[\w-]/.test(expr[st])) st--;
      const fn = expr.slice(st + 1, i).toLowerCase();
      const isFrom = (fn === 'color' || fn === 'oklab' || fn === 'oklch' || fn === 'lab' || fn === 'lch' || fn === 'hsl' || fn === 'hwb')
        && /^\s*from\b/i.test(expr.slice(i + 1));
      stack.push(isFrom ? 1 : 0);
      if (isFrom) { d++; if (d > maxD) maxD = d; }
    } else if (ch === ')' && stack.length) {
      d -= stack.pop();
    }
  }
  return maxD;
}

function staticParenDepth(expr) {
  let d = 0, maxD = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') { d++; if (d > maxD) maxD = d; }
    else if (expr[i] === ')' && d > 0) d--;
  }
  return maxD;
}

function refsIn(expr) {
  return [...expr.matchAll(/var\(\s*(--[\w-]+)\s*(?:,|\))/g)].map((m) => m[1]);
}

function hasSafeAlpha(rhs) {
  // Explicitly specifies a bounded [0, 1] alpha at the outer color expression or uses color-mix() of opaque inputs.
  const t = rhs.trim();
  if (/\/\s*(?:0(?:\.0*)?|1(?:\.0*)?|0?\.\d+|100%|0%|none|alpha)\s*\)$/.test(t)) return true;
  if (/\/\s*(?:calc\(\s*)?(?:progress|clamp\(\s*0(?:\.0*)?%?\s*,[^,]+,\s*(?:1(?:\.0*)?|100%))\b/.test(t)) return true;
  if (/\/\s*(?:calc\(\s*)?(?:max\(\s*0\s*,\s*sign\(|min\(\s*1\s*,\s*(?:1\s*-\s*sign\(|sign\([^)]+\)\s*\+\s*1))\b/.test(t)) return true;
  return /^color-mix\(/i.test(t);
}

function maxChannelDiff(a, b) {
  if (!a || !b || !a.rgba || !b.rgba) return Infinity;
  let mx = 0;
  for (let i = 0; i < 4; i++) {
    const va = a.rgba[i] ?? 0, vb = b.rgba[i] ?? 0;
    const d = Math.abs(va - vb);
    if (d > mx) mx = d;
  }
  return mx;
}

function evaluateDag(stepMap, outExpr, activeTyped, varBudget, colorDepthBudget, calcDepthBudget) {
  const memoSize = new Map(), memoCol = new Map(), memoCalc = new Map(), vis = new Set();

  const exprSize = (expr) => {
    const refs = refsIn(expr);
    let tot = Math.max(1, expr.length - refs.length * 8);
    for (const r of refs) {
      tot += sizeOf(r, false);
      if (tot > varBudget * 2) break;
    }
    return tot;
  };
  const sizeOf = (name, isRoot = false) => {
    if (!isRoot && activeTyped.has(name)) return 12;
    if (!isRoot && memoSize.has(name)) return memoSize.get(name);
    const exprs = stepMap.get(name);
    if (!exprs || !exprs.length) return 8;
    if (vis.has(name)) return varBudget * 2;
    vis.add(name);
    let mx = 0;
    for (const e of exprs) mx = Math.max(mx, exprSize(e));
    vis.delete(name);
    if (!isRoot) memoSize.set(name, mx);
    return mx;
  };

  const exprColDepth = (expr) => {
    const own = staticColorFromDepth(expr);
    let mx = 0;
    for (const r of refsIn(expr)) mx = Math.max(mx, colDepthOf(r, false));
    return own + mx;
  };
  const colDepthOf = (name, isRoot = false) => {
    if (!isRoot && activeTyped.has(name)) return 0;
    if (!isRoot && memoCol.has(name)) return memoCol.get(name);
    const exprs = stepMap.get(name);
    if (!exprs || !exprs.length) return 0;
    if (vis.has(name)) return colorDepthBudget + 1;
    vis.add(name);
    let mx = 0;
    for (const e of exprs) mx = Math.max(mx, exprColDepth(e));
    vis.delete(name);
    if (!isRoot) memoCol.set(name, mx);
    return mx;
  };

  const exprCalcDepth = (expr) => {
    const own = staticParenDepth(expr);
    let mx = 0;
    for (const r of refsIn(expr)) mx = Math.max(mx, calcDepthOf(r, false));
    return own + mx;
  };
  const calcDepthOf = (name, isRoot = false) => {
    if (!isRoot && activeTyped.has(name)) return 0;
    if (!isRoot && memoCalc.has(name)) return memoCalc.get(name);
    const exprs = stepMap.get(name);
    if (!exprs || !exprs.length) return 0;
    if (vis.has(name)) return calcDepthBudget + 1;
    vis.add(name);
    let mx = 0;
    for (const e of exprs) mx = Math.max(mx, exprCalcDepth(e));
    vis.delete(name);
    if (!isRoot) memoCalc.set(name, mx);
    return mx;
  };

  let maxVarBytes = 0, maxColorDepth = 0, maxCalcDepth = 0;
  for (const name of stepMap.keys()) {
    maxVarBytes = Math.max(maxVarBytes, sizeOf(name, true));
    maxColorDepth = Math.max(maxColorDepth, colDepthOf(name, true));
    maxCalcDepth = Math.max(maxCalcDepth, calcDepthOf(name, true));
  }
  if (outExpr) {
    maxVarBytes = Math.max(maxVarBytes, exprSize(outExpr));
    maxColorDepth = Math.max(maxColorDepth, exprColDepth(outExpr));
    maxCalcDepth = Math.max(maxCalcDepth, exprCalcDepth(outExpr));
  }
  return { maxVarBytes, maxColorDepth, maxCalcDepth, sizeOf };
}

const ENGINE_COST_WEIGHTS = {
  chrome: { reg: 1.8, rcs: 0.9, mix: 0.7, math: 0.4, bytes: 0.002 },
  webkit: { reg: 1.5, rcs: 1.1, mix: 0.8, math: 0.5, bytes: 0.003 },
  firefox: { reg: 1.4, rcs: 1.2, mix: 0.8, math: 0.45, bytes: 0.0025 },
};

function estimateIrCost(steps, outExpr, regCount) {
  const joined = [...steps.map((s) => s.expr), outExpr ?? ''].join(' ');
  const rcs = (joined.match(COLOR_FROM_RE) ?? []).length;
  const mix = (joined.match(/\bcolor-mix\(/g) ?? []).length;
  const math = (joined.match(/\b(?:pow|sqrt|atan2|hypot|log|exp|sin|cos|tan)\(/g) ?? []).length;
  const bytes = joined.length;
  const out = {};
  for (const [eng, w] of Object.entries(ENGINE_COST_WEIGHTS)) {
    out[eng] = +(regCount * w.reg + rcs * w.rcs + mix * w.mix + math * w.math + bytes * w.bytes).toFixed(2);
  }
  return out;
}

function twinVerifyIr(ir, activeTyped, samples, maxDrift, twin) {
  if (!twin?.evalDeclBlock || !twin?.engines?.length) return true;
  const decls = [
    ...(ir.steps ?? []).filter((s) => !s.when).map((s) => [s.name, s.expr]),
    [ir.outProp ?? '--gamut-out', ir.outExpr],
  ];
  const baseRegs = new Map((ir.registers ?? []).map((r) => [r.name, { syntax: r.syntax, initial: r.initial }]));
  const nextRegs = new Map((ir.registers ?? []).filter((r) => activeTyped.has(r.name)).map((r) => [r.name, { syntax: r.syntax, initial: r.initial }]));
  const outProp = ir.outProp ?? '--gamut-out';
  for (const eng of twin.engines) {
    for (const env of samples) {
      const ref = twin.evalDeclBlock(eng, decls, baseRegs, env, outProp);
      const got = twin.evalDeclBlock(eng, decls, nextRegs, env, outProp);
      if (maxChannelDiff(ref, got) > maxDrift) return false;
    }
  }
  return true;
}

/**
 * Jointly schedule `@property` barriers on a PartIR so both class and @function backends share
 * identical barrier placement under WebKit varBytes, Firefox color(from)/calc depth, and optional
 * 3-engine color-twin precision guarantees.
 */
export function schedulePartIr(ir, {
  varBudget = 52000,
  colorDepthBudget = 60,
  calcDepthBudget = 48,
  maxDupBytes = 1200,
  pin = null,
  twinVerify = false,
  twin = null,
  aggressive = false,
} = {}) {
  const regs = ir.registers ?? [];
  if (!regs.length) {
    return {
      ...ir,
      schedule: {
        beforeRegs: 0, afterRegs: 0, demoted: [],
        maxVarBytes: 0, maxColorDepth: 0, maxCalcDepth: 0,
      },
    };
  }

  const regByName = new Map(regs.map((r) => [r.name, r]));
  const stepMap = new Map();
  const condWritten = new Set();
  const styleQueried = new Set();
  const readCount = new Map();

  const scanExpr = (expr) => {
    if (!expr) return;
    for (const m of expr.matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);
    for (const r of refsIn(expr)) readCount.set(r, (readCount.get(r) ?? 0) + 1);
  };
  const addStep = (name, expr, conditional = false) => {
    if (!stepMap.has(name)) stepMap.set(name, []);
    stepMap.get(name).push(expr);
    if (conditional) condWritten.add(name);
    scanExpr(expr);
  };

  for (const s of ir.steps ?? []) addStep(s.name, s.expr, Boolean(s.when));
  for (const mod of ir.modifiers ?? []) {
    for (const d of mod.decls ?? []) {
      if (typeof d === 'object') addStep(d.name, d.expr, true);
    }
  }
  for (const c of ir.containers ?? []) {
    scanExpr(c.cond);
    for (const s of c.steps ?? []) addStep(s.name, s.expr, true);
  }
  for (const m of ir.media ?? []) {
    for (const s of m.steps ?? []) addStep(s.name, s.expr, true);
    if (m.result) scanExpr(m.result);
  }
  const scanBlock = (blk) => {
    if (!blk) return;
    if (typeof blk === 'string') { scanExpr(blk); return; }
    if (blk.at) scanExpr(blk.at);
    for (const d of blk.decls ?? []) {
      if (typeof d === 'string') scanExpr(d);
      else if (d.at) scanBlock(d);
      else if (d.expr) scanExpr(d.expr);
    }
    for (const r of blk.rules ?? []) scanBlock(r);
    for (const b of blk.blocks ?? []) scanBlock(b);
  };
  for (const blk of ir.blocks ?? []) scanBlock(blk);
  scanExpr(ir.outExpr);
  if (ir.fnResult && ir.fnResult !== ir.outExpr) scanExpr(ir.fnResult);

  const isPinned = (r) => {
    if (r.pin || r.inherits || !r.syntax || r.syntax === '*') return true;
    if (typeof pin === 'function' ? pin(r.name) : pin?.has?.(r.name)) return true;
    if (styleQueried.has(r.name) || condWritten.has(r.name)) return true;
    const exprs = stepMap.get(r.name);
    if (!exprs || exprs.length !== 1) return true;
    const rhs = exprs[0];
    // Keep public-input coercion / fallback / if() barriers pinned so invalid author inputs fall back safely (FL5).
    if (/\bif\s*\(/.test(rhs) || /var\([^)]*,/.test(rhs)) return true;
    for (const ref of refsIn(rhs)) {
      if (!ref.startsWith('--gamut--')) return true;
    }
    if (r.syntax === '<color>' && !hasSafeAlpha(rhs)) {
      // Check if any reader reads `alpha` inside a relative color of this register.
      const readerRe = new RegExp(`from\\s+var\\(\\s*${r.name.replace(/-/g, '\\-')}\\s*\\)[^)]*\\balpha\\b`);
      for (const list of stepMap.values()) if (list.some((e) => readerRe.test(e))) return true;
      if (ir.outExpr && readerRe.test(ir.outExpr)) return true;
    }
    return false;
  };

  const activeTyped = new Set(regs.map((r) => r.name));
  const beforeDag = evaluateDag(stepMap, ir.outExpr, activeTyped, varBudget, colorDepthBudget, calcDepthBudget);
  const costBefore = estimateIrCost(ir.steps ?? [], ir.outExpr, activeTyped.size);

  const candidates = regs
    .filter((r) => !isPinned(r) && (aggressive || (readCount.get(r.name) ?? 0) <= 1))
    .map((r) => ({
      name: r.name,
      reads: readCount.get(r.name) ?? 0,
      rhsLen: (stepMap.get(r.name)?.[0] ?? '').length,
    }))
    .sort((a, b) => a.reads - b.reads || a.rhsLen - b.rhsLen || a.name.localeCompare(b.name));

  let cur = beforeDag;
  const demoted = [];
  const samples = ir.verifySamples ?? null;
  const maxDrift = ir.maxDrift ?? 1e-4;

  for (const c of candidates) {
    activeTyped.delete(c.name);
    const next = evaluateDag(stepMap, ir.outExpr, activeTyped, varBudget, colorDepthBudget, calcDepthBudget);
    const dupWork = Math.max(0, c.reads - 1) * next.sizeOf(c.name, true);
    let ok = dupWork <= maxDupBytes
      && next.maxVarBytes <= varBudget
      && next.maxColorDepth <= colorDepthBudget
      && next.maxCalcDepth <= calcDepthBudget;
    if (ok && (twinVerify || samples) && samples?.length && twin) {
      ok = twinVerifyIr(ir, activeTyped, samples, maxDrift, twin);
    }
    if (ok) {
      cur = next;
      demoted.push(c.name);
    } else {
      activeTyped.add(c.name);
    }
  }

  const keptRegs = regs.filter((r) => activeTyped.has(r.name));
  const costAfter = estimateIrCost(ir.steps ?? [], ir.outExpr, keptRegs.length);
  return {
    ...ir,
    registers: keptRegs,
    schedule: {
      beforeRegs: regs.length,
      afterRegs: keptRegs.length,
      demoted,
      maxVarBytes: cur.maxVarBytes,
      maxColorDepth: cur.maxColorDepth,
      maxCalcDepth: cur.maxCalcDepth,
      costBefore,
      costAfter,
    },
  };
}
