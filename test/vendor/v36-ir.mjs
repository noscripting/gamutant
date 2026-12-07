// Unified 3/4-lane <color> + scalar <number> SSA IR compiler for gamutant.
// Lowers declarative color pipelines onto:
//   1. Pure zero-markup CSS (3-lane `allocate` or 4-lane `allocate4` + `mix4Channel` unrounded-alpha

//      Chrome if() short-circuiting), and

import { allocate, allocate4, mix4Channel } from './v46-lanes.mjs';
import { auditArithmetic } from './v47-audit.mjs';
import { IF_SUPPORTS, NOT_IF_SUPPORTS } from './v38-common.mjs';
export { allocate, allocate4, mix4Channel };
export {
  lowerColorHyperblock,
  simColorHyperblock,
  compileFloatHyperblock,
  compileColorHyperblock,
  compileStageHyperblock,
} from './v48-hyperblock.mjs';

export const SPACE_CHANNELS = {
  'xyz-d65': ['x', 'y', 'z'],
  'xyz-d50': ['x', 'y', 'z'],
  'srgb-linear': ['r', 'g', 'b'],
  'display-p3-linear': ['r', 'g', 'b'],
  srgb: ['r', 'g', 'b'],
  oklab: ['l', 'a', 'b'],
  oklch: ['l', 'c', 'h'],
};

const BARE_IDENT = /^[a-z]+$/;

// 3-term linear combination preserving exact `c * v` spacing for test/constants-check.mjs.
export function dot3(row, vec = ['x', 'y', 'z'], { dropZero = false, dropOne = false } = {}) {
  const terms = [];
  for (let i = 0; i < 3; i++) {
    const m = row[i];
    if (dropZero && m === 0) continue;
    terms.push(dropOne && m === 1 ? vec[i] : `${m} * ${vec[i]}`);
  }
  return `(${terms.join(' + ').replace(/\+ -/g, '- ')})`;
}

function mat3Rows(M, vec = ['x', 'y', 'z'], opts = {}) {
  return M.map((r) => dot3(r, vec, opts));
}

// Wrap a single-space relative-color stage: bare keywords/none stay bare, expressions wrap in calc().
function isSingleCall(s) {
  const m = /^(?:calc|clamp|min|max|round|mod|rem|var)\(/.exec(s);
  if (!m) return false;
  let d = 0;
  for (let i = m[0].length - 1; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')' && !--d) return i === s.length - 1;
  }
  return false;
}

export function stageColor(src, chExprs, { space = 'xyz-d65', alpha = 'alpha', wrapBare = false } = {}) {
  const fmt = (e) => {
    const s = String(e);
    if (s === 'none' || (!wrapBare && BARE_IDENT.test(s))) return s;
    if (isSingleCall(s)) return s;
    return `calc(${s})`;
  };
  const fn = space === 'oklab' || space === 'oklch' ? `${space}(from ${src}` : `color(from ${src} ${space}`;
  return `${fn} ${chExprs.map(fmt).join(' ')} / ${alpha})`;
}

// 3x3 matrix multiply as one relative-color expression.
export function mat3Color(src, M, { space = 'xyz-d65', alpha = 'alpha', vec, dropZero = false, dropOne = false } = {}) {
  const kw = vec ?? SPACE_CHANNELS[space] ?? ['x', 'y', 'z'];
  const rows = M.map((r) => {
    const terms = [];
    for (let i = 0; i < 3; i++) {
      const m = r[i];
      if (dropZero && m === 0) continue;
      terms.push(dropOne && m === 1 ? kw[i] : `${m} * ${kw[i]}`);
    }
    return `calc(${terms.join(' + ').replace(/\+ -/g, '- ')})`;
  });
  return stageColor(src, rows, { space, alpha });
}

// Compose an ordered list of per-channel or 3-tuple stages into nested single-space relative colors.
// Each stage is either:
//   - a function (ch, idx) => expr applied to each channel keyword,
//   - a 3-element array [e0, e1, e2], or
//   - an object { channels, alpha, space } (where channels is a function or 3-tuple).
export function pipelineColor(src, stages, { space = 'xyz-d65', alpha = 'alpha' } = {}) {
  let cur = src;
  for (const st of stages) {
    const sp = (st && typeof st === 'object' && !Array.isArray(st) && st.space) || space;
    const al = (st && typeof st === 'object' && !Array.isArray(st) && st.alpha) || alpha;
    const kw = SPACE_CHANNELS[sp] ?? ['x', 'y', 'z'];
    const spec = st && typeof st === 'object' && !Array.isArray(st) ? st.channels : st;
    const chs = typeof spec === 'function' ? kw.map((c, i) => spec(c, i)) : spec;
    cur = stageColor(cur, chs, { space: sp, alpha: al });
  }
  return cur;
}

// Unified 3/4-lane <color> + scalar <number> SSA IR graph builder.
export function createColorIr({ prefix, space = 'xyz-d65', bounded = null, lanes = 3, precision = 10 } = {}) {
  if (!prefix) throw new Error('createColorIr: prefix required');
  const defaultLanes = lanes === 4 ? 4 : 3;
  const defaultBounded = bounded;
  const kw = SPACE_CHANNELS[space] ?? ['x', 'y', 'z'];
  const kw4 = [...kw, 'alpha'];
  const nodes = [];
  const scalars = [];
  const guards = [];
  const mix4Specs = new Map();

  const short = (e) => (precision > 0 ? String(e).replace(new RegExp(`(\\d+\\.\\d{${precision}})\\d+`, 'g'), '$1') : String(e));

  const api = {
    prefix,
    space,
    lanes: defaultLanes,
    kw,
    kw4,
    nodes,
    scalars,

    // Positional SSA node API (matches spaces.mjs's 3-lane color-DAG convention; also accepts 4-element outs in 4-lane mode).
    node(name, ins, outs, stage = null, raw = null) {
      nodes.push([name, ins, outs, stage, raw]);
      return name;
    },

    // Named-options alias for node().
    vec3(name, ins, outs, { stage = null, raw = null } = {}) {
      return api.node(name, ins, outs, stage, raw);
    },

    // 4-lane color step [ch0, ch1, ch2, ch3] where ch3 rides in `alpha` (hardware-clamped {0, 1} predicates or bounded (0, 1] scalars).
    step4(name, ins, outs, { stage = null, alpha = null, raw = null } = {}) {
      const fullOuts = outs.length === 3 && alpha != null ? [...outs, alpha] : [...outs];
      return api.node(name, ins, fullOuts, stage, raw);
    },


    // packs the 4th scalar `weight` in (0, 1] as A's unrounded float32 alpha against B / 1,
    // computing exact `(weight * a_i + b_i) / (weight + 1)` in ONE color-mix() across Chrome 158,
    // WebKit 26.4, and Firefox 161 (0 Q4/Q77 alpha rounding loss), with optional 3- or 4-lane post-mix `outs`.
    mix4(name, { a, b, weight, outs = null, alpha = null, stage = null } = {}) {
      if (a == null || b == null || weight == null) {
        throw new Error(`createColorIr.mix4(${name}): a, b, and weight are required`);
      }
      const outArr = outs
        ? (outs.length === 3 && alpha != null ? [...outs, alpha] : [...outs])
        : (alpha != null ? ['$0', '$1', '$2', alpha] : ['$0', '$1', '$2']);
      mix4Specs.set(name, { a, b, weight, outs, alpha, stage, outArr });
      nodes.push([name, [], outArr, null, null]);
      return name;
    },

    // 3x3 matrix multiply over an existing 3-lane node (or 'in').
    mat3(name, inputName, M, { stage = null, dropZero = false, dropOne = false } = {}) {
      const ins = [[inputName, 0], [inputName, 1], [inputName, 2]];
      return api.node(name, ins, mat3Rows(M, ['$0', '$1', '$2'], { dropZero, dropOne }), stage);
    },

    // Registered scalar <number> (or custom syntax) SSA node.
    scalar(name, expr, { syntax = '<number>', initial = 0 } = {}) {
      scalars.push({ name, expr, syntax, initial });
      return name;
    },

    // Mark a subset of nodes as Chrome if()-short-circuited when `cond` holds.
    guard(names, { cond, fallback = 'black' }) {
      guards.push({ names: new Set(names), cond, fallback });
      return api;
    },

    // Compile the IR into allocated 3- or 4-lane <color> + scalar <number> CSS declarations.
    compile({ roots = [], regOf, label, bounded = defaultBounded, lanes: compileLanes = defaultLanes, unregistered = null } = {}) {
      const reg = regOf ?? ((n) => `var(${prefix}${n})`);
      const has4LaneNodes = nodes.some(([, ins, outs]) => outs.length > 3 || ins.some(([, sl]) => sl >= 3)) || mix4Specs.size > 0;
      const useLanes4 = compileLanes === 4 || has4LaneNodes;
      const native3Space = space === 'xyz-d65' || space === 'oklab';

      const fmtRel = (src, chs, al = 'none') => (
        space === 'oklab' || space === 'oklch'
          ? `${space}(from ${src} ${chs} / ${al})`
          : `color(from ${src} ${space} ${chs} / ${al})`
      );
      const subVars = (e, ch) => String(e).replace(/\$([0-3])/g, (_, i) => ch[+i]);
      const fmtCh = (e, ch) => {
        const s = String(e);
        if (s === 'none') return 'none';
        if (/^\$[0-3]$/.test(s)) {
          const mapped = ch[+s[1]];
          return mapped === 'alpha' ? 'calc(alpha)' : mapped;
        }
        const subbed = short(subVars(s, ch));
        if (isSingleCall(subbed) || /^-?\d+(?:\.\d+)?$/.test(subbed)) return subbed;
        return `calc(${subbed})`;
      };
      const fmtAlpha = (e, ch) => {
        const s = String(e);
        if (s === 'none') return 'none';
        const subbed = short(subVars(s, ch));
        if (subbed === 'none' || subbed === 'alpha' || /^-?\d+(?:\.\d+)?$/.test(subbed)) return subbed;
        if (isSingleCall(subbed)) return subbed;
        return `calc(${subbed})`;
      };

      const nodesByName = new Map(nodes.map((row) => [row[0], row]));
      let lanesObj = null;
      if (nodes.length) {
        if (useLanes4) {
          if (bounded) {
            const base = allocate(
              nodes.map(([n, ins, outs]) => [n, ins.filter(([, sl]) => sl < 3), outs.slice(0, 3)]),
              reg,
              roots,
              { space, bounded },
            );
            const place4 = (n) => {
              const row = nodesByName.get(n);
              const ch = [...(base.place(n) ?? [])];
              if (row && row[2].length > 3) ch.push(3);
              return ch;
            };
            lanesObj = { ...base, place: place4, kw: kw4 };
          } else {
            lanesObj = allocate4(nodes, reg, roots);
          }
        } else {
          lanesObj = allocate(nodes, reg, roots, { space, bounded });
        }
      }
      if (lanesObj && process.env.FOLD_REPORT && label) console.error(`${label}: ${lanesObj.report}`);

      const hasAlpha = new Set(nodes.filter(([, , outs]) => outs.length > 3).map(([n]) => n));

      // Space-aware 3/4-lane gatherer: handles all SPACE_CHANNELS keywords, single-source 4-lane alpha reads
      // with 0 color-mix(), and safely avoids mixing 4-lane nodes bare when their alpha can premultiply/drop channels.
      const gatherAware = (node) => {
        const [, ins] = node;
        const from = [...new Set(ins.map(([r]) => r))];
        if (from.length === 0) {
          const z = space === 'oklab' || space === 'oklch' ? `${space}(0 0 0 / 1)` : `color(${space} 0 0 0 / 1)`;
          return { css: z, chan: [], bareCount: 0 };
        }
        if (from.length === 1) {
          const r = from[0];
          const pR = r === 'in' ? [0, 1, 2, 3] : lanesObj.place(r);
          const chan = ins.map(([, sl]) => (sl === 3 ? 'alpha' : kw[pR[sl] ?? sl]));
          return { css: reg(r), chan, bareCount: r === 'in' ? 0 : 1 };
        }
        const bare = [];
        const used = new Set();
        const eligible = from
          .filter((x) => x !== 'in' && !hasAlpha.has(x))
          .sort((a, b) => lanesObj.place(a).length - lanesObj.place(b).length);
        for (const r of eligible) {
          const ch = lanesObj.place(r);
          if (ch.some((c) => used.has(c))) continue;
          const restItems = [];
          for (const [q, sl] of ins) {
            if (q !== r && !bare.includes(q) && !restItems.some(([a, b]) => a === q && b === sl)) restItems.push([q, sl]);
          }
          const freeAfter = [0, 1, 2].filter((c) => !used.has(c) && !ch.includes(c));
          if (freeAfter.length < restItems.length) continue;
          if (bounded && freeAfter.includes(0) && restItems.length === freeAfter.length
            && !restItems.some(([q, sl]) => bounded.has(`${q}:${sl}`))) continue;
          bare.push(r);
          ch.forEach((c) => used.add(c));
        }
        const chan = [];
        const parts = bare.map(reg);
        const free = [0, 1, 2].filter((c) => !used.has(c));
        const cut = new Map();
        const uniqueIns = [];
        ins.forEach(([r, sl], j) => {
          if (bare.includes(r)) {
            chan[j] = sl === 3 ? 'alpha' : kw[lanesObj.place(r)?.[sl] ?? sl];
            return;
          }
          const k = `${r}:${sl}`;
          if (!uniqueIns.some((u) => u.k === k)) uniqueIns.push({ k, r, sl, b: !bounded || bounded.has(k) });
        });
        if (bounded) uniqueIns.sort((a, b) => Number(b.b) - Number(a.b));
        for (const u of uniqueIns) {
          const slot = u.b ? free.shift() : (free.find((c) => c !== 0) ?? free.shift());
          const idx = free.indexOf(slot);
          if (idx >= 0) free.splice(idx, 1);
          cut.set(u.k, [u.r, u.sl, slot]);
        }
        ins.forEach(([r, sl], j) => {
          if (!bare.includes(r)) chan[j] = kw[cut.get(`${r}:${sl}`)[2]];
        });
        const by = new Map();
        for (const [r, sl, c] of cut.values()) {
          if (!by.has(r)) by.set(r, []);
          by.get(r).push([sl, c]);
        }
        for (const [r, m] of by) {
          const ident = r === 'in' && m.length === 3 && m.every(([sl, c]) => sl === c) && by.size === 1 && !parts.length;
          if (ident) {
            parts.push(reg(r));
          } else {
            const pR = r === 'in' ? [0, 1, 2, 3] : lanesObj.place(r);
            const slots = [0, 1, 2].map((c) => {
              const f = m.find(([, cc]) => cc === c);
              if (!f) return 'none';
              return f[0] === 3 ? 'calc(alpha)' : kw[r === 'in' ? f[0] : pR[f[0]]];
            }).join(' ');
            parts.push(fmtRel(reg(r), slots, 'none'));
          }
        }
        return {
          css: parts.reduce((a, b) => `color-mix(in ${space}, ${a}, ${b})`),
          chan,
          bareCount: bare.length,
        };
      };

      const compileMix4 = (name, spec) => {
        const resolveSide = (side) => {
          if (typeof side === 'string') {
            if (side === 'in' || nodesByName.has(side)) {
              const p = side === 'in' ? [0, 1, 2, 3] : lanesObj.place(side);
              const srcCh = [kw[p[0] ?? 0], kw[p[1] ?? 1], kw[p[2] ?? 2], 'alpha'];
              return { kind: 'node', name: side, expr: reg(side), place: p, srcCh, custom: false };
            }
            return { kind: 'raw', expr: side, place: [0, 1, 2], srcCh: kw4, custom: false };
          }
          const from = side.from;
          const p = from === 'in' ? [0, 1, 2, 3] : (nodesByName.has(from) ? lanesObj.place(from) : [0, 1, 2, 3]);
          const srcCh = [kw[p[0] ?? 0], kw[p[1] ?? 1], kw[p[2] ?? 2], 'alpha'];
          if (!side.channels) {
            return { kind: 'node', name: from, expr: reg(from), place: p, srcCh, custom: false };
          }
          const chCss = side.channels.slice(0, 3).map((e) => fmtCh(e, srcCh)).join(' ');
          return { kind: 'custom', from, srcExpr: reg(from), chCss, place: [0, 1, 2], srcCh, custom: true };
        };

        const sideA = resolveSide(spec.a);
        const sideB = resolveSide(spec.b);
        const isIdent3 = (p) => p.length >= 3 && p[0] === 0 && p[1] === 1 && p[2] === 2;
        const alignedPlain = !sideA.custom && !sideB.custom
          && sideA.place.length >= 3 && sideB.place.length >= 3
          && sideA.place[0] === sideB.place[0]
          && sideA.place[1] === sideB.place[1]
          && sideA.place[2] === sideB.place[2];

        let aExpr;
        let bExpr;
        let weightExpr;
        let mixChan;

        if (alignedPlain) {
          aExpr = sideA.expr;
          bExpr = sideB.expr;
          weightExpr = short(subVars(spec.weight, sideA.srcCh));
          mixChan = [kw[sideA.place[0]], kw[sideA.place[1]], kw[sideA.place[2]]];
        } else {
          mixChan = kw;
          const weightUsesA = /\$[0-3]/.test(String(spec.weight));
          if (sideA.custom) {
            const wAlpha = weightUsesA ? fmtAlpha(spec.weight, sideA.srcCh) : '1';
            aExpr = fmtRel(sideA.srcExpr, sideA.chCss, wAlpha);
            weightExpr = weightUsesA ? 'alpha' : short(String(spec.weight));
          } else if (isIdent3(sideA.place)) {
            aExpr = sideA.expr;
            weightExpr = short(subVars(spec.weight, sideA.srcCh));
          } else {
            const wAlpha = weightUsesA ? fmtAlpha(spec.weight, sideA.srcCh) : '1';
            aExpr = fmtRel(sideA.expr, [0, 1, 2].map((i) => kw[sideA.place[i]]).join(' '), wAlpha);
            weightExpr = weightUsesA ? 'alpha' : short(String(spec.weight));
          }

          if (sideB.custom) {
            bExpr = fmtRel(sideB.srcExpr, sideB.chCss, '1');
          } else if (isIdent3(sideB.place)) {
            bExpr = sideB.expr;
          } else {
            bExpr = fmtRel(sideB.expr, [0, 1, 2].map((i) => kw[sideB.place[i]]).join(' '), '1');
          }
        }

        const at = lanesObj.place(name);
        const identityOut = at.length >= 3 && at[0] === 0 && at[1] === 1 && at[2] === 2
          && mixChan[0] === kw[0] && mixChan[1] === kw[1] && mixChan[2] === kw[2];

        if (!spec.outs && !spec.stage && identityOut) {
          const alphaOut = spec.alpha != null ? fmtAlpha(spec.alpha, [...mixChan, 'alpha']) : '1';
          return mix4Channel({ space, aExpr, bExpr, weightExpr, alphaOut });
        }

        const rawMix = mix4Channel({ space, aExpr, bExpr, weightExpr, alphaOut: 'raw' });
        const src = spec.stage
          ? fmtRel(rawMix, spec.stage.map((e) => fmtCh(e, mixChan)).join(' '), '1')
          : rawMix;
        const ch = spec.stage ? kw : mixChan;
        const outs = spec.outArr;
        const chOut = [0, 1, 2].map((c) => {
          const i = at.indexOf(c);
          return i >= 0 && i < 3 ? fmtCh(outs[i], ch) : 'none';
        }).join(' ');
        const alOut = outs.length > 3 ? fmtAlpha(outs[3], ch) : (spec.alpha != null ? fmtAlpha(spec.alpha, ch) : '1');
        return fmtRel(src, chOut, alOut);
      };

      const value = new Map();
      let bareMixesCount = 0;

      for (const row of nodes) {
        const [n, ins, outs, stage, raw] = row;
        const at = lanesObj.place(n);
        if (mix4Specs.has(n)) {
          value.set(n, compileMix4(n, mix4Specs.get(n)));
          continue;
        }
        if (raw) {
          const outSlots = (expr) => [0, 1, 2].map((c) => (at.indexOf(c) === 0 ? short(expr) : 'none')).join(' ');
          const g = ins.length ? ((!useLanes4 && native3Space) ? lanesObj.gather(n) : gatherAware(row)) : null;
          value.set(n, raw((m) => lanesObj.place(m), outSlots, g));
          continue;
        }
        if (!useLanes4 && native3Space) {
          const { css, chan } = lanesObj.gather(n);
          const sub = (e, ch = chan) => String(e).replace(/\$([0-2])/g, (_, i) => ch[+i]);
          const src = stage
            ? fmtRel(css, stage.map((e) => (/^\$[0-2]$/.test(e) ? sub(e) : `calc(${short(sub(e))})`)).join(' '))
            : css;
          const ch = stage ? kw : chan;
          const chOut = [0, 1, 2].map((c) => {
            const i = at.indexOf(c);
            return i >= 0 ? (/^\$[0-2]$/.test(outs[i]) ? sub(outs[i], ch) : `calc(${short(sub(outs[i], ch))})`) : 'none';
          }).join(' ');
          value.set(n, fmtRel(src, chOut));
          continue;
        }

        const g = gatherAware(row);
        bareMixesCount += g.bareCount;
        const src = stage
          ? fmtRel(g.css, stage.map((e) => fmtCh(e, g.chan)).join(' '), 'none')
          : g.css;
        const ch = stage ? kw : g.chan;
        const chOut = [0, 1, 2].map((c) => {
          const i = at.indexOf(c);
          return i >= 0 && i < 3 ? fmtCh(outs[i], ch) : 'none';
        }).join(' ');
        const alOut = outs.length > 3 ? fmtAlpha(outs[3], ch) : 'none';
        value.set(n, fmtRel(src, chOut, alOut));
      }

      if (!useLanes4 && native3Space) {
        const bareMatch = lanesObj?.report?.match(/^(\d+)\s+colors mixed bare/);
        bareMixesCount = bareMatch ? Number(bareMatch[1]) : 0;
      }

      const gatherMixesCount = [...value.values()].reduce((t, v) => t + (v.match(/color-mix\(/g) || []).length, 0);
      const fourOutputNodes = nodes.filter(([, , outs]) => outs.length > 3).length;
      const mix4Fusions = mix4Specs.size;
      const spillRegistersSaved = useLanes4 ? fourOutputNodes + mix4Fusions : 0;
      const stats = {
        lanes: useLanes4 ? 4 : 3,
        registers: value.size + scalars.length,
        colorRegisters: value.size,
        scalarRegisters: scalars.length,
        gathers: gatherMixesCount,
        bareMixes: bareMixesCount,
        spillRegistersSaved,
        mix4Fusions,
      };

      const props = [...value.keys()]
        .filter((n) => !unregistered?.has(n))
        .map((n) => `@property ${prefix}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`);
      const scalarProps = scalars.map(({ name, syntax, initial }) => `@property ${prefix}${name} { syntax: '${syntax}'; inherits: false; initial-value: ${initial}; }`);
      const scalarDecls = scalars.map(({ name, expr }) => `${prefix}${name}: calc(${short(expr)});`);

      const baseDecls = [];
      const guardedDecls = [];
      const guardedIfDecls = [];
      const findGuard = (n) => guards.find((g) => g.names.has(n)) ?? null;

      for (const [n, expr] of value) {
        const g = findGuard(n);
        if (!g) {
          baseDecls.push(`${prefix}${n}: ${expr};`);
          continue;
        }
        const fb = typeof g.fallback === 'function'
          ? g.fallback(n, { place: (m) => lanesObj.place(m), space, kw })
          : g.fallback;
        // Hoist guarded expression once on the base rule so @supports not if() and @supports if() share one copy
        baseDecls.push(`${prefix}${n}-t: ${expr};`);
        guardedDecls.push(`${prefix}${n}: var(${prefix}${n}-t);`);
        guardedIfDecls.push(`${prefix}${n}: if(${g.cond}: ${fb}; else: var(${prefix}${n}-t));`);
      }

      const decls = [...value].map(([n, v]) => `${prefix}${n}: ${v};`);

      const emitRules = (selector, { extraBase = [], extraIf = [] } = {}) => {
        const out = [
          ...scalarProps,
          ...props,
          `${selector} {\n  ${[...scalarDecls, ...baseDecls, ...extraBase].join('\n  ')}\n}`,
        ];
        if (guardedDecls.length) {
          out.push(`${NOT_IF_SUPPORTS} { ${selector} {\n  ${guardedDecls.join('\n  ')}\n} }`);
          out.push(`${IF_SUPPORTS} { ${selector} {\n  ${[...extraIf, ...guardedIfDecls].join('\n  ')}\n} }`);
        } else if (extraIf.length) {
          out.push(`${IF_SUPPORTS} { ${selector} {\n  ${extraIf.join('\n  ')}\n} }`);
        }
        return out.join('\n');
      };

      return {
        value,
        lanes: lanesObj,
        place: (n) => lanesObj?.place(n),
        stats,
        props,
        decls,
        scalarProps,
        scalarDecls,
        baseDecls,
        guardedDecls,
        guardedIfDecls,
        emitRules,
      };
    },
  };

  return api;
}


export function auditIrCss(css, opts = {}) {
  return auditArithmetic(css, opts);
}

// Cross-engine currentColor resolution barrier (collapses unresolved currentColor ASTs before multi-step chains):
//   - mode: 'bare-zero-anim':
//     Uses @starting-style + transition: linear(0.9999999, 0.9999999) with ZERO `animation` property to resolve
//     bare `currentColor` into a concrete <40-byte color across Chrome 158, WebKit 26.4, AND Firefox 161.
//   - mode: 'full-keyframes':
//     Uses paused @keyframes + bare `currentcolor` invalidation tracker for relative/color-mix currentColor
//     and self-element `color` mutations in Chrome 158 and WebKit 26.4.
export function currentColorBarrier({
  selector = '.cc-barrier',
  prop = '--cc-res',
  input = 'currentColor',
  mode = 'bare-zero-anim',
  keyframesName = 'gamut-cc-barrier',
  trackerProp = '--cc-track',
} = {}) {
  const reg = `@property ${prop} { syntax: '<color>'; inherits: false; initial-value: transparent; }`;
  if (mode === 'bare-zero-anim') {
    const css = `${reg}\n${selector} { ${prop}: ${input}; transition: ${prop} 1e7s linear(0.9999999, 0.9999999); }\n@starting-style { ${selector} { ${prop}: oklch(0 0 0); } }`;
    return { prop, mode, css };
  }
  const trackReg = `@property ${trackerProp} { syntax: '<color>'; inherits: false; initial-value: black; }`;
  const css = `${reg}\n${trackReg}\n:where(${selector}) { color: inherit; }\n@keyframes ${keyframesName} { from { ${prop}: ${input}; ${trackerProp}: currentcolor; } to { ${prop}: oklch(0 0 0); ${trackerProp}: currentcolor; } }\n${selector} { animation: ${keyframesName} 1s linear paused; }`;
  return { prop, trackerProp, mode, css };
}
