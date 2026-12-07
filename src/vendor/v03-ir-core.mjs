// Core SVG filter SSA, dead-primitive elimination, Chaitin interval-graph buffer coloring,
// Chrome <= 12 color-op run breaking, and WebKit <= 198 multi-filter/tiled-atlas splitting.
// Zero optimization-pass dependencies (conv-opt / bounds-pass / fusion stay in ir.mjs).
// SPDX-License-Identifier: MIT

import { compileFilter, svg } from './v21-compile.mjs';

export const BUILTIN_INPUTS = new Set([
  'SourceGraphic',
  'SourceAlpha',
  'BackgroundImage',
  'BackgroundAlpha',
  'FillPaint',
  'StrokePaint',
]);

export const NO_INPUT_TYPES = new Set(['flood', 'image', 'turbulence']);
export const TWO_INPUT_TYPES = new Set(['arithmetic', 'composite', 'blend', 'displacement']);
export const COLOR_OP_TYPES = new Set(['transfer', 'matrix']);
export const REGION_KEYS = ['x', 'y', 'width', 'height'];
export const CHANNELS = ['R', 'G', 'B', 'A'];

export function getInputs(node) {
  if (NO_INPUT_TYPES.has(node.type)) return [];
  if (node.type === 'merge') return node.nodes ? [...node.nodes] : [];
  if (TWO_INPUT_TYPES.has(node.type)) {
    const out = [];
    if (node.in) out.push(node.in);
    if (node.in2) out.push(node.in2);
    return out;
  }
  return node.in ? [node.in] : [];
}

export function replaceInputRef(node, oldRef, newRef) {
  if (NO_INPUT_TYPES.has(node.type)) return;
  if (node.type === 'merge') {
    node.nodes = (node.nodes ?? []).map((n) => (n === oldRef ? newRef : n));
    return;
  }
  if (node.in === oldRef) node.in = newRef;
  if (TWO_INPUT_TYPES.has(node.type) && node.in2 === oldRef) node.in2 = newRef;
}

export function clonePrim(p) {
  const copy = { ...p };
  if (Array.isArray(p.values)) copy.values = [...p.values];
  if (Array.isArray(p.kernelMatrix)) copy.kernelMatrix = [...p.kernelMatrix];
  if (Array.isArray(p.order)) copy.order = [...p.order];
  if (Array.isArray(p.radius)) copy.radius = [...p.radius];
  if (Array.isArray(p.nodes)) copy.nodes = [...p.nodes];
  for (const c of CHANNELS) {
    const k = 'func' + c;
    if (p[k]) copy[k] = { ...p[k], ...(p[k].tableValues ? { tableValues: [...p[k].tableValues] } : {}) };
  }
  if (p.light) copy.light = { ...p.light };
  return copy;
}

// Convert SVG filter chain into explicit SSA nodes with unique `result` ids `__v0`, `__v1`, ...
export function toSSA(chain) {
  const env = new Map();
  let prevId = 'SourceGraphic';
  const nodes = [];
  for (let i = 0; i < chain.length; i++) {
    const p = clonePrim(chain[i]);
    const origResult = p.result ?? null;
    const resolve = (ref) => {
      if (!ref) return prevId;
      if (BUILTIN_INPUTS.has(ref)) return ref;
      return env.get(ref) ?? ref;
    };
    if (p.type === 'merge') {
      p.nodes = (p.nodes ?? []).map(resolve);
    } else if (!NO_INPUT_TYPES.has(p.type)) {
      p.in = resolve(p.in);
      if (TWO_INPUT_TYPES.has(p.type)) p.in2 = resolve(p.in2);
    }
    const id = `__v${i}`;
    p.result = id;
    nodes.push({ id, origResult, prim: p });
    if (origResult) env.set(origResult, id);
    prevId = id;
  }
  return nodes;
}

export function buildUseCounts(nodes) {
  const uses = new Map();
  for (const n of nodes) uses.set(n.id, 0);
  for (const n of nodes) {
    for (const ref of getInputs(n.prim)) {
      if (uses.has(ref)) uses.set(ref, uses.get(ref) + 1);
    }
  }
  // Pin the final output so it is never treated as having 0 consumers
  if (nodes.length > 0) {
    const lastId = nodes[nodes.length - 1].id;
    uses.set(lastId, (uses.get(lastId) ?? 0) + 1);
  }
  return uses;
}

export function maxColorRun(chain) {
  let run = 0, best = 0;
  for (const p of chain) {
    if (COLOR_OP_TYPES.has(p.type)) {
      run++;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return best;
}

// Compute live ranges and peak simultaneous live intermediate buffers for a primitive chain
export function analyzeLiveness(chain) {
  if (!chain.length) {
    return { peakLive: 0, distinctNamed: 0, intervals: [] };
  }
  const nodes = toSSA(chain);
  const idxOf = new Map(nodes.map((n, i) => [n.id, i]));
  const lastUse = new Int32Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) lastUse[i] = i;
  for (let i = 0; i < nodes.length; i++) {
    for (const ref of getInputs(nodes[i].prim)) {
      const def = idxOf.get(ref);
      if (def !== undefined && i > lastUse[def]) lastUse[def] = i;
    }
  }
  let peakLive = 0;
  for (let i = 0; i < nodes.length; i++) {
    let live = 0;
    for (let j = 0; j <= i; j++) {
      if (lastUse[j] >= i) live++;
    }
    if (live > peakLive) peakLive = live;
  }
  const distinctNamed = new Set(chain.map((p) => p.result).filter(Boolean)).size;
  const intervals = nodes.map((n, i) => ({ id: n.id, def: i, lastUse: lastUse[i] }));
  return { peakLive, distinctNamed, intervals };
}

export function runDCE(nodes, stats) {
  if (!nodes.length) return;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const live = new Set();
  const stack = [nodes[nodes.length - 1].id];
  while (stack.length) {
    const id = stack.pop();
    if (live.has(id)) continue;
    live.add(id);
    const n = byId.get(id);
    if (!n) continue;
    for (const ref of getInputs(n.prim)) {
      if (byId.has(ref) && !live.has(ref)) stack.push(ref);
    }
  }
  const before = nodes.length;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (!live.has(nodes[i].id)) nodes.splice(i, 1);
  }
  stats.deadEliminated += before - nodes.length;
}

// Optimal interval-graph Chaitin coloring for linear SSA order:
// Assigns compact reusable names (`t0`, `t1`, ...) with minimum chromatic number.
export function runBufferColoring(nodes, { allowInPlace = false, bufferPrefix = 't' } = {}) {
  const m = nodes.length;
  if (!m) return { chain: [], colorsUsed: 0 };

  const idxOf = new Map(nodes.map((n, i) => [n.id, i]));
  const lastUse = new Int32Array(m);
  for (let i = 0; i < m; i++) lastUse[i] = i;
  for (let i = 0; i < m; i++) {
    for (const ref of getInputs(nodes[i].prim)) {
      const def = idxOf.get(ref);
      if (def !== undefined && i > lastUse[def]) lastUse[def] = i;
    }
  }

  const colorOf = new Int32Array(m).fill(-1);
  const active = [];
  let maxColor = -1;

  for (let i = 0; i < m - 1; i++) {
    for (let k = active.length - 1; k >= 0; k--) {
      const expired = allowInPlace ? (active[k].end <= i) : (active[k].end < i);
      if (expired) active.splice(k, 1);
    }
    const used = new Set(active.map((a) => a.color));
    let c = 0;
    while (used.has(c)) c++;
    colorOf[i] = c;
    if (c > maxColor) maxColor = c;
    active.push({ color: c, end: lastUse[i] });
  }

  const nameMap = new Map();
  for (let i = 0; i < m - 1; i++) {
    nameMap.set(nodes[i].id, `${bufferPrefix}${colorOf[i]}`);
  }

  const outChain = nodes.map((n, i) => {
    const p = clonePrim(n.prim);
    const mapRef = (ref) => nameMap.get(ref) ?? ref;
    if (p.type === 'merge') {
      p.nodes = (p.nodes ?? []).map(mapRef);
    } else if (!NO_INPUT_TYPES.has(p.type)) {
      if (p.in) p.in = mapRef(p.in);
      if (TWO_INPUT_TYPES.has(p.type) && p.in2) p.in2 = mapRef(p.in2);
    }
    if (i < m - 1) {
      p.result = nameMap.get(n.id);
    } else {
      delete p.result;
    }
    return p;
  });

  return { chain: outChain, colorsUsed: maxColor + 1 };
}

export function initIrStats(chain) {
  const beforeLive = analyzeLiveness(chain);
  return {
    primsBefore: chain.length,
    primsAfter: chain.length,
    primsSaved: 0,
    matrixFusions: 0,
    transferFusions: 0,
    identityEliminated: 0,
    deadEliminated: 0,
    sumsLowered: 0,
    convsDecomposed: 0,
    tapsBefore: 0,
    tapsAfter: 0,
    factoredMatrices: 0,
    maxCoeffBefore: 0,
    maxCoeffAfter: 0,
    subregionsExpanded: 0,
    clipsInserted: 0,
    firefoxOffsetGuards: 0,
    rootExpanded: false,
    skippedClampFusions: 0,
    skippedWebKitLimitFusions: 0,
    distinctBuffersBefore: beforeLive.distinctNamed,
    distinctBuffersAfter: beforeLive.distinctNamed,
    peakLiveBuffersBefore: beforeLive.peakLive,
    peakLiveBuffersAfter: beforeLive.peakLive,
    colorRunMaxBefore: maxColorRun(chain),
    colorRunMaxAfter: maxColorRun(chain),
  };
}

// Split an already-guarded chain into <= maxPrimitives chunks at valid 1-live-buffer cut points
// (rewiring the cut boundary into SourceGraphic for the next <filter> in the CSS filter list).
export function splitAtCutPoints(chain, maxPrimitives) {
  if (chain.length <= maxPrimitives) return [chain];

  const nodes = toSSA(chain);
  const idxOf = new Map(nodes.map((n, i) => [n.id, i]));
  const lastUse = new Int32Array(nodes.length);
  let lastSourceUse = -1;
  for (let i = 0; i < nodes.length; i++) lastUse[i] = i;
  for (let i = 0; i < nodes.length; i++) {
    for (const ref of getInputs(nodes[i].prim)) {
      if (ref === 'SourceGraphic' || ref === 'SourceAlpha') lastSourceUse = i;
      const def = idxOf.get(ref);
      if (def !== undefined && i > lastUse[def]) lastUse[def] = i;
    }
  }

  const earlierUse = new Int32Array(nodes.length);
  for (let i = 1; i < nodes.length; i++) earlierUse[i] = Math.max(earlierUse[i - 1], lastUse[i - 1]);
  const chunks = [];
  let start = 0;
  while (start < nodes.length) {
    if (nodes.length - start <= maxPrimitives) {
      chunks.push([start, nodes.length]);
      break;
    }
    let cut = -1;
    const limit = Math.min(nodes.length - 1, start + maxPrimitives - 1);
    for (let cand = limit; cand >= start; cand--) {
      if (lastSourceUse > cand) continue;
      if (earlierUse[cand] <= cand) { cut = cand; break; }
    }
    if (cut < 0) {
      throw new RangeError(`gamutant: cannot split filter of ${nodes.length} primitives at <= ${maxPrimitives} without crossing multiple live buffers`);
    }
    chunks.push([start, cut + 1]);
    start = cut + 1;
  }

  return chunks.map(([s, e], cIdx) => {
    const prevCutId = cIdx > 0 ? nodes[s - 1].id : null;
    const subNodes = nodes.slice(s, e).map((n) => ({
      id: n.id,
      origResult: n.origResult,
      prim: clonePrim(n.prim),
    }));
    if (prevCutId) {
      for (const n of subNodes) replaceInputRef(n.prim, prevCutId, 'SourceGraphic');
    }
    return runBufferColoring(subNodes).chain;
  });
}

// Every operation still runs on the original image rectangle. Only between
// filters are simultaneously live images moved into disjoint atlas tiles.
export function tilePasses(chain, limit, width, height) {
  if (![width, height].every((v) => Number.isSafeInteger(v) && v > 0)) {
    throw new RangeError('gamutant: splitting a branching graph requires positive integer width and height');
  }
  const nodes = toSSA(chain);
  const lastUse = new Map();
  for (const [i, node] of nodes.entries()) {
    for (const ref of getInputs(node.prim)) lastUse.set(ref, i);
  }
  const region = { x: 0, y: 0, width, height };
  const sourceNames = ['SourceGraphic', 'SourceAlpha'].filter((ref) => lastUse.has(ref));
  let incoming = sourceNames;
  let tiles = 1;
  const passes = [];
  for (let start = 0; start < nodes.length;) {
    let live = new Set(incoming);
    let cut = start;
    let outgoing = [];
    for (let i = start; i < nodes.length && incoming.length + i - start + 1 <= limit; i++) {
      const { id, prim } = nodes[i];
      for (const ref of getInputs(prim)) if (lastUse.get(ref) === i) live.delete(ref);
      if (lastUse.has(id)) live.add(id);
      const packing = i + 1 === nodes.length ? 0 : live.size + 1;
      if (incoming.length + i - start + 1 + packing <= limit) {
        cut = i + 1;
        outgoing = [...live];
      }
    }
    if (cut === start) throw new RangeError(`gamutant: ${limit} operations cannot carry the images live at operation ${start}`);
    const part = [];
    const aliases = new Map();
    for (const [slot, ref] of incoming.entries()) {
      const result = `__tile_in${slot}`;
      part.push({ type: 'offset', ...region, in: start ? 'SourceGraphic' : ref,
        dx: start ? -slot * width : 0, dy: 0, result });
      aliases.set(ref, result);
    }
    for (const { id, prim } of nodes.slice(start, cut)) {
      const op = { ...region, ...clonePrim(prim), result: id };
      for (const ref of getInputs(op)) if (aliases.has(ref)) replaceInputRef(op, ref, aliases.get(ref));
      part.push(op);
    }
    if (cut < nodes.length) {
      const saved = outgoing.map((ref, slot) => {
        const result = `__tile_out${slot}`;
        part.push({ type: 'offset', ...region, x: slot * width, in: aliases.get(ref) ?? ref,
          dx: slot * width, dy: 0, result });
        return result;
      });
      part.push({ type: 'merge', x: 0, y: 0, width: width * Math.max(1, saved.length), height, nodes: saved });
      tiles = Math.max(tiles, saved.length);
    }
    passes.push(part);
    start = cut;
    incoming = outgoing;
  }
  return { passes, tiles, width, height };
}

// Break any remaining > 12 consecutive color-op run (transfer/matrix) with an identity 1x1 feConvolveMatrix.
export function guardChromeColorRuns(chain, maxRun = 12) {
  const used = new Set(chain.map((p) => p?.result).filter(Boolean));
  let seq = 0;
  const fresh = () => {
    let name;
    do { name = `__ir_cbreak_${seq++}`; } while (used.has(name));
    used.add(name);
    return name;
  };
  const out = [];
  let run = 0;
  const pathRuns = new Map();
  let previousRun = 0;
  for (let i = 0; i < chain.length; i++) {
    const p = chain[i];
    let nextP = p;
    let inputRun = p.in ? (pathRuns.get(p.in) ?? 0) : previousRun;
    if (COLOR_OP_TYPES.has(p.type)) {
      if (run >= maxRun || inputRun >= maxRun) {
        const brk = { type: 'convolve', order: 1, kernelMatrix: [1], divisor: 1, preserveAlpha: true };
        if (p.in) {
          const bName = fresh();
          brk.in = p.in;
          brk.result = bName;
          nextP = { ...p, in: bName };
        }
        out.push(brk);
        run = 0;
        inputRun = 0;
      }
      run++;
      previousRun = inputRun + 1;
    } else {
      run = 0;
      previousRun = 0;
    }
    if (p.result) pathRuns.set(p.result, previousRun);
    out.push(nextP);
  }
  return out;
}

export function finalizeCompiledFilter(id, optimizedChain, {
  stats,
  bounds = null,
  effectiveAttrs = {},
  maxPrimitives = 198,
  allowTainted = false,
  width = undefined,
  height = undefined,
}) {
  const chromeSafeChain = guardChromeColorRuns(optimizedChain, 12);

  if (chromeSafeChain.length <= maxPrimitives) {
    const compiled = compileFilter(id, chromeSafeChain, { attrs: effectiveAttrs, maxPrimitives, allowTainted });
    return { ...compiled, optimizedChain: chromeSafeChain, stats, ...(bounds ? { bounds, filterAttrs: effectiveAttrs } : {}) };
  }

  const chunkLimit = maxPrimitives > 12 ? Math.max(12, Math.floor(maxPrimitives * 12 / 13)) : Math.max(1, maxPrimitives);
  let layout;
  let splitChains;
  try {
    splitChains = splitAtCutPoints(chromeSafeChain, chunkLimit);
  } catch (err) {
    if (!(err instanceof RangeError) || !width || !height) throw err;
    if (effectiveAttrs.primitiveUnits === 'objectBoundingBox') {
      throw new RangeError('gamutant: tiled passes require user-space primitive coordinates');
    }
    layout = tilePasses(chromeSafeChain, chunkLimit, width, height);
    splitChains = layout.passes;
  }
  const passAttrs = layout ? { ...effectiveAttrs, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse',
    x: 0, y: 0, width: layout.width * layout.tiles, height: layout.height } : effectiveAttrs;
  const compiledParts = splitChains.map((part, i) =>
    compileFilter(`${id}-${i}`, part, { attrs: passAttrs, maxPrimitives, allowTainted }),
  );
  const ids = compiledParts.flatMap((c) => c.ids);
  const defs = compiledParts.flatMap((c) => c.defs);
  const filterCss = ids.map((cid) => `url(#${cid})`).join(' ');
  const layerCss = `filter: ${filterCss}; transform: translateZ(0);`;
  const primitives = compiledParts.reduce((a, c) => a + c.primitives, 0);
  const passStyle = layout ? `<style>.${id}-atlas{filter:${filterCss};transform:translateZ(0)}@supports (-moz-appearance:none){.${id}-atlas{filter:none}${ids.map((cid, i) => `.${id}-pass-${i}{filter:url(#${cid});transform:translateZ(0)}`).join('')}}</style>` : '';
  return { id, ids, defs, svg: svg(defs) + passStyle, filterCss, layerCss, primitives, optimizedChain: chromeSafeChain, stats,
    ...(layout ? {
      spillTiles: layout.tiles, surfaceWidth: layout.width * layout.tiles, surfaceHeight: layout.height,
      wrap: (source) => {
        const size = `width:${layout.width * layout.tiles}px;height:${layout.height}px`;
        const passes = ids.reduce((inner, _, i) =>
          `<div class="${id}-pass-${i}" style="${size}">${inner}</div>`, source);
        return `<div style="width:${layout.width}px;height:${layout.height}px;overflow:hidden"><div class="${id}-atlas" style="${size}">${passes}</div></div>`;
      },
    } : {}),
    ...(bounds ? { bounds, filterAttrs: effectiveAttrs } : {}) };
}

// Minimal SSA + DCE + Chaitin buffer-coloring compiler (no matrix/transfer/conv/bounds passes).
export function compileScheduledFilter(id, chain, {
  attrs = {},
  maxPrimitives = 198,
  allowTainted = false,
  dce = true,
  colorBuffers = true,
  allowInPlace = false,
  bufferPrefix = 't',
  width = undefined,
  height = undefined,
} = {}) {
  if (!Array.isArray(chain) || !chain.length) {
    throw new RangeError('gamutant: compileScheduledFilter requires a non-empty primitive chain');
  }
  const stats = initIrStats(chain);
  const nodes = toSSA(chain);
  if (dce) runDCE(nodes, stats);
  const outChain = colorBuffers
    ? runBufferColoring(nodes, { allowInPlace, bufferPrefix }).chain
    : nodes.map((n, i) => {
        const p = clonePrim(n.prim);
        if (i === nodes.length - 1 && !n.origResult) delete p.result;
        return p;
      });
  const afterLive = analyzeLiveness(outChain);
  stats.primsAfter = outChain.length;
  stats.primsSaved = stats.primsBefore - stats.primsAfter;
  stats.distinctBuffersAfter = afterLive.distinctNamed;
  stats.peakLiveBuffersAfter = afterLive.peakLive;
  stats.colorRunMaxAfter = maxColorRun(outChain);
  return finalizeCompiledFilter(id, outChain, { stats, effectiveAttrs: attrs, maxPrimitives, allowTainted, width, height });
}
