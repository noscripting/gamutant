// Canonical PartIR -> Dual-Backend Compiler (Pure-CSS Class Backend + Direct @function Backend).
//
// Each part (or part family sharing a kernel) declares its typed inputs, registers, SSA steps,
// capability branches, and output ONCE as data. Two peer backends emit from that same IR without
// PostCSS decompilation (`asFunction`) or post-bank string rewriting (`applyBank`):
//   1. compilePartClass(ir) / compileFamilyClass(family):
//        Pure-CSS class rules with 0 @function (preserves Blink's MatchedPropertiesCache).
//   2. compilePartFunction(ir, pool) / compileHelperFunction(helper):
//        Standalone Chrome @function definitions (guarded by FN_SUPPORTS) with direct typed
//        parameters, minimal evalPool type-coercion wrappers (never wrapping single-use <color>
//        steps passed into typed helper parameters), and automatic `none` / `currentColor` param wiring.
import {
  ALPHA_SUPPORTS,
  COLOR_MIX_3_SUPPORTS,
  CURRENT,
  FIREFOX_SUPPORTS,
  FN_SUPPORTS,
  GUARD,
  IF_SUPPORTS,
  NOT_ALPHA_SUPPORTS,
  NOT_COLOR_MIX_3_SUPPORTS,
  NOT_FIREFOX_SUPPORTS,
  NOT_IF_SUPPORTS,
  NOT_PCT_DIV_SUPPORTS,
} from './common.mjs';
import { schedulePartIr } from './ir-schedule.mjs';
export { schedulePartIr };

const WHEN_WRAP = Object.freeze({
  alpha: ALPHA_SUPPORTS,
  'not-alpha': NOT_ALPHA_SUPPORTS,
  if: IF_SUPPORTS,
  'not-if': NOT_IF_SUPPORTS,
  firefox: FIREFOX_SUPPORTS,
  'not-firefox': NOT_FIREFOX_SUPPORTS,
  'color-mix-3': COLOR_MIX_3_SUPPORTS,
  'not-color-mix-3': NOT_COLOR_MIX_3_SUPPORTS,
  'not-pct-div': NOT_PCT_DIV_SUPPORTS,
  guard: `@supports ${GUARD}`,
});

/**
 * Build a minimal CSS `if(style(--prop: k1): v1; ...; else: vDefault)` without duplicating `defaultKey`.
 */
export function selectIf(prop, entries, defaultKey) {
  const def = entries.find(([k]) => k === defaultKey)?.[1];
  const branches = entries.filter(([k, v]) => k !== defaultKey && v !== def).map(([k, v]) => `style(${prop}: ${k}): ${v}`);
  return branches.length ? `if(${branches.join('; ')}; else: ${def})` : def;
}

/**
 * Split a CSS declaration block body into `{ name, expr }` pairs using paren-balanced `;` scanning
 * (safe for `if(...; else: ...)` values, zero PostCSS dependency).
 */
export function splitDecls(body) {
  const out = [];
  let depth = 0, start = 0;
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if ((ch === ';' || i === body.length) && depth === 0) {
      const seg = body.slice(start, i).trim();
      start = i + 1;
      if (!seg) continue;
      const colon = seg.indexOf(':');
      if (colon < 0) continue;
      out.push({ name: seg.slice(0, colon).trim(), expr: seg.slice(colon + 1).trim() });
    }
  }
  return out;
}

/**
 * Emit a typed private step `@function` (`paramSteps: true`) plus 1-line continuation-passing
 * trampolines for `steps` sequential iterations (avoids Blink's hash-order reentrancy false cycles).
 */
export function compileCpsChain({ prefix, input, stepRegisters = [], stepSteps = [], stepResult, steps, wrapLast = null }) {
  const stepName = `${prefix}step`, px = `${prefix}px`, pk = `${prefix}pk`;
  const subIn = (e) => e.replaceAll(`var(${input})`, `var(${px})`);
  const stepFn = compileHelperFunction({
    fnName: stepName,
    args: [`${px} <color>: transparent`],
    registers: stepRegisters,
    steps: stepSteps.map((s) => ({ ...s, expr: subIn(s.expr) })),
    result: subIn(stepResult),
    returnType: '<color>',
    paramSteps: true,
  });
  const fns = [stepFn];
  for (let i = steps - 1; i >= 1; i--) {
    const stepCall = `${stepName}(var(${pk}))`;
    const body = i === steps - 1 ? (wrapLast ? wrapLast(stepCall) : stepCall) : `${prefix}k${i + 1}(${stepCall})`;
    fns.push(compileHelperFunction({
      fnName: `${prefix}k${i}`,
      args: [`${pk} <color>: transparent`],
      result: body,
      returnType: '<color>',
    }));
  }
  const call = steps > 1 ? `${prefix}k1(${stepName}(var(${input})))` : `${stepName}(var(${input}))`;
  return { fns, call };
}

const REG_PROP = ({ name, syntax, initial = null, inherits = false, pin = false }) => (
  syntax === '*'
    ? `@property ${name} { syntax: '*'; inherits: ${inherits}; }`
    : pin
      ? `@property ${name} { syntax: '${syntax}'; initial-value: ${initial}; inherits: ${inherits}; }`
      : `@property ${name} { syntax: '${syntax}'; inherits: ${inherits}; initial-value: ${initial}; }`
);

// Parse a registry-style argument descriptor:
//   '--gamut-in' | '--gamut-step none' | '--gamut-in gate' | '--gamut-metric: de2000'
//   or an object { prop, none, gate, defaultVal }
function parseArg(a) {
  if (typeof a === 'object' && a !== null) {
    return { prop: a.prop, none: !!a.none, gate: !!a.gate, defaultVal: a.defaultVal ?? null };
  }
  const colon = a.indexOf(':');
  if (colon >= 0) {
    return { prop: a.slice(0, colon).trim(), none: false, gate: false, defaultVal: a.slice(colon + 1).trim() };
  }
  const parts = a.trim().split(/\s+/);
  return { prop: parts[0], none: parts.includes('none'), gate: parts.includes('gate'), defaultVal: null };
}

// Substitute `var(--name)` occurrences of inlined IR steps cleanly (respecting identifier boundaries).
function inlineExpr(expr, inlines) {
  if (!inlines.size) return expr;
  let out = expr;
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    out = out.replace(/var\(\s*(--[\w-]+)\s*\)/g, (m, name) => {
      if (!inlines.has(name)) return m;
      changed = true;
      return inlines.get(name);
    });
    if (!changed) break;
  }
  return out;
}

// Compute per-(syntax, initial) DAG depth of registered steps inside a @function so evalPool() calls
// never re-enter the same evaluator name along a lazy local dependency chain (Blink hash-order cycle invariant).
function computeEvalDepths(steps, regMap) {
  const byName = new Map(steps.map((s) => [s.name, s]));
  const keyOf = (r) => `${r.syntax}\0${r.initial}`;
  const memo = new Map();
  const depthForKey = (name, targetKey, stack = new Set()) => {
    const mk = `${name}\0${targetKey}`;
    if (memo.has(mk)) return memo.get(mk);
    if (stack.has(name)) return 0;
    stack.add(name);
    const step = byName.get(name);
    const expr = step?.expr ?? '';
    let maxDep = 0;
    const refs = [...[...expr.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)].map((m) => m[1]), ...(step?.deps ?? [])];
    for (const dep of refs) {
      if (dep === name || !byName.has(dep)) continue;
      const d = depthForKey(dep, targetKey, stack);
      if (d > maxDep) maxDep = d;
    }
    stack.delete(name);
    const r = regMap.get(name);
    const own = r && keyOf(r) === targetKey ? 1 : 0;
    const res = own + maxDep;
    memo.set(mk, res);
    return res;
  };
  const out = new Map();
  for (const s of steps) {
    const r = regMap.get(s.name);
    if (r) out.set(s.name, Math.max(0, depthForKey(s.name, keyOf(r)) - 1));
  }
  return out;
}

function emitDecl(d) {
  if (!d) return '';
  if (typeof d === 'string') return d;
  if (d.at) return emitBlock(d);
  return `${d.name}: ${d.expr};`;
}

function emitRule(rule) {
  const lines = [
    ...(rule.decls ?? []).map(emitDecl),
    ...(rule.blocks ?? []).map(emitBlock),
  ].filter(Boolean);
  if (!lines.length) return '';
  const block = lines.length === 1 && !lines[0].includes('\n')
    ? `${rule.selector} { ${lines[0]} }`
    : `${rule.selector} {\n  ${lines.join('\n  ')}\n}`;
  return rule.wrap ? `${rule.wrap} { ${block} }` : block;
}

function emitBlock(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.keyframes) {
    const stops = Object.entries(node.stops ?? {}).map(([k, decls]) => {
      const body = decls.map(emitDecl).filter(Boolean).join(' ');
      return `${k} { ${body} }`;
    });
    return `@keyframes ${node.keyframes} { ${stops.join(' ')} }`;
  }
  if (node.selector) return emitRule(node);
  if (node.at) {
    const body = [
      ...(node.decls ?? []).map(emitDecl),
      ...(node.rules ?? []).map(emitRule),
      ...(node.blocks ?? []).map(emitBlock),
    ].filter(Boolean);
    if (!body.length) return '';
    return body.length === 1 && !body[0].includes('\n')
      ? `${node.at} { ${body[0]} }`
      : `${node.at} {\n${body.join('\n')}\n}`;
  }
  return '';
}

/**
 * Emit a pure-CSS class stylesheet chunk for a single PartIR or a family of parts sharing
 * registers, rules, and structured at-rule/keyframes blocks (0 raw CSS string templates).
 */
export function compileFamilyClass({ doc = '', registers = [], rules = [], blocks = [] }) {
  const out = [];
  if (doc) out.push(doc.trim());
  const seenReg = new Set();
  for (const r of registers) {
    if (seenReg.has(r.name)) continue;
    seenReg.add(r.name);
    out.push(REG_PROP(r));
  }
  for (const rule of rules) {
    const s = emitRule(rule);
    if (s) out.push(s);
  }
  for (const blk of blocks) {
    const s = emitBlock(blk);
    if (s) out.push(s);
  }
  return out.join('\n');
}

/**
 * Emit a pure-CSS class stylesheet chunk directly from a single canonical PartIR descriptor
 * (0 @function, Blink MatchedPropertiesCache safe). Supports registers, publicRegisters,
 * capability-guarded `when` steps, modifier classes, @container rules, @media rules, and extraRules.
 */
export function compilePartClass(ir) {
  const cls = ir.selector ?? `.${ir.name}`;
  const outProp = ir.outProp ?? '--gamut-out';
  const rules = [];

  const baseDecls = [];
  const byWhen = new Map();
  for (const s of ir.steps ?? []) {
    if (s.classSkip) continue;
    if (s.when) {
      if (!byWhen.has(s.when)) byWhen.set(s.when, []);
      byWhen.get(s.when).push({ name: s.name, expr: s.expr });
    } else {
      baseDecls.push({ name: s.name, expr: s.expr });
    }
  }
  if (ir.outExpr !== undefined && !ir.skipOutDecl) {
    baseDecls.push({ name: outProp, expr: ir.outExpr });
  }
  if (baseDecls.length) {
    rules.push({ selector: cls, decls: baseDecls, wrap: ir.wrap ?? null });
  }

  for (const [when, decls] of byWhen) {
    const wrap = WHEN_WRAP[when];
    if (!wrap) throw new Error(`compilePartClass: unknown when '${when}' in ${ir.name}`);
    rules.push({ selector: cls, decls, wrap });
  }

  for (const mod of ir.modifiers ?? []) {
    rules.push({ selector: mod.selector, decls: mod.decls, wrap: mod.wrap ?? null });
  }

  for (const c of ir.containers ?? []) {
    const decls = (c.steps ?? []).map((s) => ({ name: s.name, expr: s.expr }));
    if (c.result !== undefined) decls.push({ name: outProp, expr: c.result });
    rules.push({ selector: c.selector ?? cls, decls, wrap: `@container ${c.cond}` });
  }

  for (const m of ir.media ?? []) {
    const decls = (m.steps ?? []).map((s) => ({ name: s.name, expr: s.expr }));
    if (m.result !== undefined) decls.push({ name: outProp, expr: m.result });
    rules.push({ selector: m.selector ?? cls, decls, wrap: `@media ${m.cond}` });
  }

  const allRegs = [
    ...(ir.publicRegisters ?? []),
    ...(ir.registers ?? []),
  ];
  return compileFamilyClass({ doc: ir.doc ?? '', registers: allRegs, rules, blocks: ir.blocks ?? [] });
}

/**
 * Schedule barriers once on a PartIR and emit BOTH pure-CSS class rules and Chrome @function
 * from the exact same scheduled barrier set (eliminating class-vs-@function barrier drift).
 */
export function compilePartDual(ir, pool = null, { schedule = true, ...scheduleOpts } = {}) {
  const scheduled = schedule ? schedulePartIr(ir, scheduleOpts) : ir;
  return {
    scheduled,
    classCss: compilePartClass(scheduled),
    fnCss: pool ? compilePartFunction(scheduled, pool) : null,
  };
}

/**
 * Emit a private helper @function directly from an IR kernel spec (no PostCSS scraping).
 * When `paramSteps: true`, registered steps become typed parameter defaults (`--x <type>: <expr>`)
 * so Chrome evaluates each once with zero nested evalPool() calls.
 */
export function compileHelperFunction({
  fnName,
  args = [],
  steps = [],
  result,
  returnType = '<color>',
  registers = [],
  paramSteps = false,
  supports = null,
  fallback = null,
  media = [],
  containers = [],
}, pool = null) {
  const regMap = new Map(registers.map((r) => [r.name, r]));
  const inlines = new Map();
  const kept = [];
  for (const s of steps) {
    if (s.at) kept.push(s);
    else if (s.fnInline) inlines.set(s.name, inlineExpr(s.expr, inlines));
    else kept.push({ name: s.name, expr: inlineExpr(s.expr, inlines), noEval: s.noEval, param: s.param, syntax: s.syntax });
  }
  const resExpr = inlineExpr(result, inlines);
  const ret = returnType ? ` returns ${returnType}` : '';
  const paramList = [...args];
  const bodySteps = [];
  for (const s of kept) {
    if (s.at) { bodySteps.push(s); continue; }
    if (paramSteps || s.param) {
      const r = regMap.get(s.name);
      const syn = s.syntax ?? (r && !s.noEval ? r.syntax : null);
      paramList.push(syn ? `${s.name} ${syn}: ${s.expr}` : `${s.name}: ${s.expr}`);
    } else {
      bodySteps.push(s);
    }
  }
  if (!bodySteps.length && !containers.length && !media.length && !supports) {
    return `@function ${fnName}(${paramList.join(', ')})${ret} {\n  result: ${resExpr};\n}`;
  }
  const depths = pool ? computeEvalDepths(bodySteps.filter((s) => !s.at), regMap) : new Map();
  const bodyLines = bodySteps.map((s) => {
    if (s.at) {
      return emitBlock({
        ...s,
        decls: (s.decls ?? []).map((d) => (typeof d === 'string' ? d : { ...d, expr: inlineExpr(d.expr, inlines) })),
      });
    }
    const r = regMap.get(s.name);
    if (r && pool && !s.noEval) {
      const ev = pool.use(r.syntax, r.initial, depths.get(s.name) ?? 0);
      return `${s.name}: ${ev}(${s.expr});`;
    }
    return `${s.name}: ${s.expr};`;
  });
  for (const c of containers) {
    const parts = (c.steps ?? []).map((s) => `${s.name}: ${inlineExpr(s.expr, inlines)};`);
    if (c.result !== undefined) parts.push(`result: ${inlineExpr(c.result, inlines)};`);
    if (parts.length) bodyLines.push(`@container ${c.cond} { ${parts.join(' ')} }`);
  }
  bodyLines.push(`result: ${resExpr};`);
  for (const m of media) {
    const parts = (m.steps ?? []).map((s) => `${s.name}: ${inlineExpr(s.expr, inlines)};`);
    if (m.result !== undefined) parts.push(`result: ${inlineExpr(m.result, inlines)};`);
    if (parts.length) bodyLines.push(`@media ${m.cond} { ${parts.join(' ')} }`);
  }
  if (supports) {
    const fb = fallback !== null ? `  result: ${fallback};\n` : '';
    return `@function ${fnName}(${paramList.join(', ')})${ret} {\n${fb}  ${supports} {\n    ${bodyLines.join('\n    ')}\n  }\n}`;
  }
  return `@function ${fnName}(${paramList.join(', ')})${ret} {\n  ${bodyLines.join('\n  ')}\n}`;
}

/**
 * Emit a public `--gamut-<name>()` @function directly from a PartIR descriptor.
 * - Typed registers listed in `registers` are wrapped via `pool.use(syntax, initial, depth)` ONLY
 *   when `fnEval !== false` and `fnInline !== true`, eliminating redundant color-evaluator hops.
 * - `when: 'not-alpha'` / `'not-if'` branches are dropped statically (FN_SUPPORTS guarantees both).
 * - `none` and `gate` (currentColor) public arguments emit the exact same guards as `asFunction()`.
 */
export function compilePartFunction(ir, pool) {
  const fnName = ir.fnName ?? `--gamut-${ir.name}`;
  const retType = ir.returnType ?? '<color>';
  const parsedArgs = (ir.args ?? []).map(parseArg);

  const paramSig = [];
  const argSetup = [];
  const rawNameOf = new Map();
  let argIdx = 0;
  for (const a of parsedArgs) {
    if (a.none) {
      const raw = `--gamut--_p${argIdx++}`;
      rawNameOf.set(a.prop, raw);
      paramSig.push(`${raw}: none`);
      argSetup.push(`${a.prop}: if(style(${raw}: none): initial; else: var(${raw}));`);
    } else if (a.gate) {
      const raw = `--gamut--_p${argIdx++}`;
      rawNameOf.set(a.prop, raw);
      paramSig.push(`${raw}: initial`);
      argSetup.push(`${a.prop}: if(${CURRENT(raw)}: transparent; else: var(${raw}));`);
    } else if (a.defaultVal !== null) {
      rawNameOf.set(a.prop, a.prop);
      paramSig.push(`${a.prop}: ${a.defaultVal}`);
    } else {
      rawNameOf.set(a.prop, a.prop);
      paramSig.push(`${a.prop}: initial`);
    }
  }
  const fallback = ir.fallback === 'in'
    ? `var(${rawNameOf.get('--gamut-in') ?? '--gamut-in'})`
    : (ir.fallback ?? (retType === '<number>' ? '0' : 'transparent'));

  // Filter steps for the FN_SUPPORTS target (alpha() = true, if() = true, not Firefox).
  const activeSteps = (ir.steps ?? []).filter((s) => s.when !== 'not-alpha' && s.when !== 'not-if' && s.when !== 'firefox');
  const regMap = new Map((ir.registers ?? []).filter((r) => r.fnEval !== false).map((r) => [r.name, r]));

  const inlines = new Map();
  const kept = [];
  for (const s of activeSteps) {
    const resolved = inlineExpr(s.expr, inlines);
    if (s.fnInline) inlines.set(s.name, resolved);
    else kept.push({ ...s, expr: resolved });
  }

  const depths = computeEvalDepths(kept, regMap);
  const bodyDecls = [...argSetup];
  for (const s of kept) {
    const r = regMap.get(s.name);
    if (r && !s.noEval) {
      const ev = pool.use(r.syntax, r.initial, depths.get(s.name) ?? 0);
      bodyDecls.push(`${s.name}: ${ev}(${s.expr});`);
    } else {
      bodyDecls.push(`${s.name}: ${s.expr};`);
    }
  }

  for (const c of ir.containers ?? []) {
    const cDecls = c.steps.map((s) => `${s.name}: ${s.expr};`).join(' ');
    bodyDecls.push(`@container ${c.cond} { ${cDecls} }`);
  }

  const resultExpr = inlineExpr(ir.fnResult ?? ir.outExpr, inlines);
  bodyDecls.push(`result: ${resultExpr};`);

  for (const m of ir.media ?? []) {
    const mParts = (m.steps ?? []).map((s) => `${s.name}: ${inlineExpr(s.expr, inlines)};`);
    if (m.result !== undefined) mParts.push(`result: ${inlineExpr(m.result, inlines)};`);
    if (mParts.length) bodyDecls.push(`@media ${m.cond} { ${mParts.join(' ')} }`);
  }

  return `@function ${fnName}(${paramSig.join(', ')}) returns ${retType} {\n  result: ${fallback};\n  ${FN_SUPPORTS} {\n    ${bodyDecls.join('\n    ')}\n  }\n}`;
}
