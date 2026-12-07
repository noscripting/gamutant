
// Turns SVG filter GPU results back into registered CSS <number> custom properties across
// Chrome 158, WebKit 26.4, and Firefox 161 via either:
//   - 0-frame untainted `position-area: left` + `anchor-size()` joiners (`zeroFrame: true`, 0 view-timelines, 0 rAF, 0 taint)
//   - 1-frame `view-timeline` marker readback (default for legacy builders & autonomous stepping loops)
//   - 0-child single-element pure-CSS mode (`zeroMarkup: true`)
//
// Builders:
//   - gpuProgram():    general programmable 0-frame/1-frame GPU shader compiler (0..6 packed live inputs + thresholdProp + arbitrary SVG/compileFilter chain + contour/ramp/argmax readout + N-row vector readback)
//   - gpuShader():     preset sugar over gpuProgram() ('rgb', 'lighting', 'displacement', 'csg', 'probit', 'dilate')
//   - gpuGraph():      auto-wired DAG 0-frame pipeline composer (vector fan-out, diamond joins, multi-stage chains)
//   - gpuChain():      linear multi-stage 0-frame pipeline shorthand over gpuGraph()
//   - gpuReadback():   1-lane alpha (0..255) or 3-lane RGB bias-128 ([128..255] lossless in WebKit) tensor + GPU chain -> CSS (1-frame or zeroFrame: true)
//   - gpuReduce():     O(log W) binary-tree GPU row reduction (max, min, sum) -> CSS (1-frame or zeroFrame: true)
//   - gpuArgmax():     zero-dilation O(log W) GPU argmax (no 256 px dilation, no ramp PNG) -> 0-based CSS index (1-frame or zeroFrame: true)
//   - gpuAdd15():      single-pass 15-bit exact base-128 carry-propagating GPU adder (0..32,767) -> CSS (1-frame or zeroFrame: true)
//   - gpuEval():       2 live CSS inputs (100vw, 100vh) + GPU filter chain -> N CSS outputs (1-frame or zeroFrame: true)
//   - gpuPackedEval(): 4 live bit-packed CSS inputs in one compact float + GPU filter chain -> N CSS outputs (1-frame or zeroFrame: true)
//   - gpuStepLoop():   autonomous zero-JS closed-loop state machine through shape-outside + GPU filter
//   - gpuStateBank():  multi-register parallel GPU state bank stepping K persistent CSS registers per frame
//
// Engine traps guarded automatically:
//   - WebKit feMorphology linear-light colour conversion (alpha mode or +128-biased RGB [128..255] lossless mode)
//   - WebKit edge-column 0-read on shifted PNGs (1 spare pad column on each side, pre-clip filter region x="-1")
//   - WebKit ignoring 1 px primitive subregions (column cut via <clipPath> before dilation)
//   - WebKit ignoring CSS filter shorthand functions inside SVG images (always uses SVG <filter> url(#f))
//   - Firefox stale anchor() on float shape changes (view-timeline marker readback OR zeroFrame position-area: left leaving all insets auto)
//   - Chrome/WebKit/Firefox filter compiler traps (compileFilter() on every user & preset GPU chain)
// SPDX-License-Identifier: MIT
import {
  compileFilter,
  ADD_GUARD,
  SUB1_GUARD,
  nzMaskOp,
  eqZeroOp,
  scaleMaskOp,
  topKOps,
  popcountOps,
} from '../../src/vendor/v21-compile.mjs';
import { png } from './v02-paint.mjs';

const whole = (n) => Number.isInteger(n) && n > 0;
const svgDataUri = (markup) => `url('data:image/svg+xml,${encodeURIComponent(markup).replace(/'/g, '%27')}')`;

// Build the exact 256 x R alpha ramp PNG (pixel x has alpha 255 - x) used to convert an alpha byte v into
// an opaque horizontal run [0, v) so shape-outside places row y's inline marker at exact x = v.
function rampPng(rows) {
  const buf = new Uint8Array(256 * rows * 4);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < 256; x++) {
      const i = (y * 256 + x) * 4;
      buf[i + 3] = 255 - x;
    }
  }
  return png(256, rows, buf);
}

// Encode a rows x cols byte matrix into an alpha-encoded PNG (with 1 spare column on each side).
function alphaTablePng(matrix, rows, cols) {
  const w = cols + 2;
  const buf = new Uint8Array(w * rows * 4);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const v = Math.max(0, Math.min(255, Math.round(matrix[y][x])));
      const i = (y * w + (x + 1)) * 4;
      buf[i] = 255;
      buf[i + 1] = 255;
      buf[i + 2] = 255;
      buf[i + 3] = v;
    }
  }
  return png(w, rows, buf);
}

// Encode a rows x cols multi-lane RGBA tensor (each cell [r, g, b, a?]) with 1 spare column on each side.
// When `bias128` is true, 7-bit values 0..127 in R, G, B are stored at 128..255 so they survive WebKit's
// sRGB -> 8-bit linearRGB -> sRGB roundtrip 100.0% bit-exact.
function rgbaTablePng(matrix, rows, cols, { bias128 = false } = {}) {
  const w = cols + 2;
  const buf = new Uint8Array(w * rows * 4);
  const enc = (v) => bias128
    ? 128 + Math.max(0, Math.min(127, Math.round(v)))
    : Math.max(0, Math.min(255, Math.round(v)));
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const cell = matrix[y][x];
      const i = (y * w + (x + 1)) * 4;
      buf[i] = enc(cell[0] ?? 0);
      buf[i + 1] = enc(cell[1] ?? 0);
      buf[i + 2] = enc(cell[2] ?? 0);
      buf[i + 3] = cell[3] === undefined ? 255 : Math.max(0, Math.min(255, Math.round(cell[3])));
    }
  }
  return png(w, rows, buf);
}

// Helper to emit a Firefox-safe view-timeline marker readback for elements inside a W-wide overflow:hidden pad.
// A 1 px marker at x = v + offset has progress t = (W - (v + offset)) / (W + 1), so
// from { prop: W - offset } to { prop: -1 - offset } evaluates to v identically across Chrome, WebKit, and Firefox.
function markerReadbackCss({ scopeSel, padWidth, items, outPrefix, outProps, keyframePrefix, offset = 0 }) {
  const props = [];
  const keyframes = [];
  const timelines = [];
  const rules = [];
  const animNames = [];
  const animTimelines = [];

  for (let i = 0; i < items.length; i++) {
    const idx = items[i];
    const prop = outProps ? outProps[i] : `${outPrefix}${idx}`;
    const tl = `--_fc-tl-${keyframePrefix}-${idx}`;
    const kf = `fc-kf-${keyframePrefix}-${idx}`;
    props.push(`@property ${prop} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
    keyframes.push(`@keyframes ${kf} { from { ${prop}: ${padWidth - offset}; } to { ${prop}: ${-1 - offset}; } }`);
    timelines.push(tl);
    rules.push(`${scopeSel} .fc-m${idx} { view-timeline: ${tl} x; }`);
    animNames.push(`${kf} auto linear both`);
    animTimelines.push(tl);
  }

  return {
    props,
    keyframes,
    timelines,
    rules,
    targetAnim: animNames.length
      ? `animation: ${animNames.join(', ')}; animation-timeline: ${animTimelines.join(', ')};`
      : '',
  };
}

// Emit a universal 0-frame, zero-view-timeline, zero-taint readback host for 1..N scanline rows.
// - Float sits on `::before` inside a `display: flow-root` BFC (no `.fc-f` element; floats never leak to siblings).
// - Leaves all four inset properties auto via `position-area: left; width: 100%` so Firefox 161 relayouts synchronously.
// - 1 tracked row: puts `anchor-name` directly on `::after` and `container-type: inline-size` on `.fc-pos`
//   (2 child nodes total: `.fc-pos > .fc-out`, 0 `<i>` tokens, 0 view-timelines, 0 animations).
// - N >= 2 tracked rows: each row k gets a `position: absolute; position-area: left; anchor-name: --wK` measurer inside
//   the host, and ceil(N/2) nested `anchor-size()` joiners (`container-type: size`, `position: absolute` for N=2,
//   `position: fixed` for N>=3) collect all N outputs synchronously onto ONE shared `.fc-out` in 0 frames, position-independently.
export function zeroFrameHost({
  id,
  padWidth,
  hostHeight,
  floatWidthCss,
  floatHeightCss,
  svgMarkup,
  outProps,
  tracked = [0],
  thresholdCss = null,
  lineHeightPx = 1,
  offset = 0,
  scale = 1,
  initial = -1,
  extraProps = [],
  extraOutDecls = [],
}) {
  if (!Array.isArray(tracked) || !tracked.length || tracked.length !== outProps.length) {
    throw new RangeError('gamutant: zeroFrameHost requires matching non-empty tracked and outProps arrays');
  }
  const thDecl = thresholdCss !== null ? ` shape-image-threshold: ${thresholdCss};` : '';
  const mapExpr = (unit) => {
    const raw = `round(100${unit} / 1px)`;
    if (offset === 0 && scale === 1) return raw;
    const shifted = offset === 0 ? raw : `(${raw} - ${offset})`;
    return scale === 1 ? `calc(${shifted})` : `calc(${shifted} * ${scale})`;
  };
  const extraOut = extraOutDecls.length ? ` ${extraOutDecls.join(' ')}` : '';

  const propDecls = [
    ...extraProps,
    ...outProps.map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: ${initial}; }`),
  ];

  // Fast minimal-DOM path: 1 tracked row (::before float + ::after anchor, no <i> token, 2 child nodes total).
  if (tracked.length === 1) {
    const anchor = `--_fc-zf-${id}-0`;
    const row = tracked[0];
    const brs = row > 0 ? '<br>'.repeat(row) : '';
    const css = [
      ...propDecls,
      `.${id} { display: flow-root; position: relative; width: ${padWidth}px; min-height: ${hostHeight}; font: 0/${lineHeightPx}px monospace; }`,
      `.${id}::before { content: ""; float: left; width: ${floatWidthCss}; height: ${floatHeightCss}; shape-outside: ${svgDataUri(svgMarkup)};${thDecl} }`,
      `.${id}::after { content: ""; display: inline-block; width: 1px; height: 1px; vertical-align: top; anchor-name: ${anchor}; }`,
      `.${id} > .fc-pos { position: absolute; position-anchor: ${anchor}; position-area: left; width: 100%; height: 1px; container-type: inline-size; }`,
      `.${id} > .fc-pos > .fc-out { ${outProps[0]}: ${mapExpr('cqw')};${extraOut} }`,
    ].join('\n');
    const html = (innerHtml = '') =>
      `<div class="${id}">${brs}<div class="fc-pos"><div class="fc-out">${innerHtml}</div></div></div>`;
    return { css, html };
  }

  // Build sorted token scanlines with exact <br> spacers so row y sits on scanline y.
  const sorted = tracked.map((row, idx) => ({ row, idx })).sort((a, b) => a.row - b.row);
  let tokensHtml = '';
  let curRow = 0;
  for (const { row, idx } of sorted) {
    if (row > curRow) {
      tokensHtml += '<br>'.repeat(row - curRow);
      curRow = row;
    }
    tokensHtml += `<i class="fc-tk fc-tk${idx}"></i>`;
  }

  // Multi-row path: N >= 2 outputs hoisted synchronously onto ONE shared `.fc-out` via paired anchor-size() joiners.
  const rules = [
    ...propDecls,
    `.${id} { display: flow-root; position: relative; width: ${padWidth}px; min-height: ${hostHeight}; font: 0/${lineHeightPx}px monospace; }`,
    `.${id}::before { content: ""; float: left; width: ${floatWidthCss}; height: ${floatHeightCss}; shape-outside: ${svgDataUri(svgMarkup)};${thDecl} }`,
    `.${id} > .fc-tk { display: inline-block; width: 1px; height: 1px; vertical-align: top; }`,
    `.${id} > .fc-p { position: absolute; position-area: left; width: 100%; height: 1px; }`,
  ];

  const measurersHtml = [];
  for (let i = 0; i < tracked.length; i++) {
    const tAnchor = `--_fc-zf-t-${id}-${i}`;
    const wAnchor = `--_fc-zf-w-${id}-${i}`;
    rules.push(`.${id} > .fc-tk${i} { anchor-name: ${tAnchor}; }`);
    rules.push(`.${id} > .fc-p${i} { position-anchor: ${tAnchor}; anchor-name: ${wAnchor}; }`);
    measurersHtml.push(`<div class="fc-p fc-p${i}"></div>`);
  }

  // Pair outputs 2-by-2: N = 2 uses position: absolute (zero fixed boxes); N >= 3 uses position: fixed so every nested
  // joiner keeps the ICB as its containing block and sees all --_fc-zf-w-* anchors regardless of host offset.
  // Keep container-type on an inner `.fc-cq` (`position: absolute; inset: 0`) because WebKit 26.4 drops nested
  // `anchor-size()` container queries at depth >= 2 (width=0) and depth >= 8 when `container-type` sits on the joiner itself.
  const joinPos = tracked.length === 2 ? 'absolute' : 'fixed';
  rules.push(`.${id} .fc-cq { position: absolute; inset: 0; container-type: size; }`);
  const pairs = [];
  for (let i = 0; i < tracked.length; i += 2) {
    const j = i >> 1;
    const wA = `--_fc-zf-w-${id}-${i}`;
    const hasB = i + 1 < tracked.length;
    const wB = hasB ? `--_fc-zf-w-${id}-${i + 1}` : null;
    const isLast = i + 2 >= tracked.length;
    const extraOut = isLast && extraOutDecls.length ? ` ${extraOutDecls.join(' ')}` : '';
    if (hasB) {
      rules.push(`.${id} .fc-j-${id}-${j} { position: ${joinPos}; width: anchor-size(${wA} width); height: anchor-size(${wB} width); }`);
      rules.push(`.${id} .fc-r-${id}-${j} { ${outProps[i]}: ${mapExpr('cqw')}; ${outProps[i + 1]}: ${mapExpr('cqh')};${extraOut} }`);
    } else {
      rules.push(`.${id} .fc-j-${id}-${j} { position: ${joinPos}; width: anchor-size(${wA} width); height: 1px; }`);
      rules.push(`.${id} .fc-r-${id}-${j} { ${outProps[i]}: ${mapExpr('cqw')};${extraOut} }`);
    }
    pairs.push(j);
  }

  const html = (innerHtml = '') => {
    let acc = innerHtml;
    for (let p = pairs.length - 1; p >= 0; p--) {
      const j = pairs[p];
      const cls = p === pairs.length - 1 ? `fc-r${j} fc-r-${id}-${j} fc-out fc-out-${id}` : `fc-r${j} fc-r-${id}-${j}`;
      acc = `<div class="fc-j${j} fc-j-${id}-${j}"><div class="fc-cq"><div class="${cls}">${acc}</div></div></div>`;
    }
    return `<div class="${id}">${tokensHtml}${measurersHtml.join('')}${acc}</div>`;
  };

  return { css: rules.join('\n'), html };
}

// Emit zero-extra-markup single-element CSS (::before = shape-outside float, ::after = view-timeline marker,
// timeline-scope + animation directly on the host element `.${id}`). Requires 0 child elements and 0 inline <svg>.
function zeroMarkupHost({
  id,
  padWidth,
  hostHeight,
  floatWidthCss,
  floatHeightCss,
  svgMarkup,
  outProp,
  initial = 0,
  offset = 0,
  fontCss = '1px/1px monospace',
  extraProps = [],
}) {
  const tl = `--_fc-zm-${id}`;
  const kf = `fc-zm-kf-${id}`;
  return [
    ...extraProps,
    `@property ${outProp} { syntax: '<number>'; inherits: true; initial-value: ${initial}; }`,
    `@keyframes ${kf} { from { ${outProp}: ${padWidth - offset}; } to { ${outProp}: ${-1 - offset}; } }`,
    `.${id} { position: relative; width: ${padWidth}px; height: ${hostHeight}; overflow: hidden; font: ${fontCss}; timeline-scope: ${tl}; animation: ${kf} auto linear both; animation-timeline: ${tl}; }`,
    `.${id}::before { content: ""; float: left; width: ${floatWidthCss}; height: ${floatHeightCss}; shape-outside: ${svgDataUri(svgMarkup)}; }`,
    `.${id}::after { content: ""; display: inline-block; width: 1px; height: 1px; vertical-align: top; view-timeline: ${tl} x; }`,
  ].join('\n');
}

// Channel projection matrix copying R, G, B, or A into alpha with optional bias offset.
function channelToAlphaOp(channel, { inRef, bias = 0, result } = {}) {
  const idx = { R: 15, G: 16, B: 17, A: 18 }[channel];
  if (idx === undefined) throw new RangeError(`gamutant: channel must be A, R, G, or B, got ${channel}`);
  const vals = new Array(20).fill(0);
  vals[idx] = 1;
  vals[19] = bias;
  const op = { type: 'matrix', values: vals };
  if (inRef) op.in = inRef;
  if (result) op.result = result;
  return op;
}

// Build O(1) 5-primitive zero-diamond argmax filter suffix (turns a width x height alpha image into left-filled
// winning column [0, peak] with zero diamond composites so WebKit/Blink/Gecko DAG traversal stays strictly O(1)).
// Requires filter region covering x: -width .. width and caller clip-path [0, width).
function argmaxSuffixOps(width, inRef = 'SourceGraphic') {
  const eqZero = [1, ...new Array(255).fill(0)];
  return [
    { type: 'morphology', in: inRef, operator: 'dilate', radius: [width, 0], result: '__am_mx' },
    { type: 'arithmetic', in: '__am_mx', in2: inRef, k2: 1, k3: -1, result: '__am_df' },
    { type: 'transfer', in: '__am_df', funcA: { type: 'discrete', tableValues: eqZero }, result: '__am_pk' },
    { type: 'offset', in: '__am_pk', dx: -width, dy: 0, result: '__am_sh' },
    { type: 'morphology', in: '__am_sh', operator: 'dilate', radius: [width, 0], result: '__am_fl' },
  ];
}

// Pack 0..6 live host CSS custom properties into (100vw, 100vh) float dimensions and emit SVG :root unpack rules.
function packInputs(rawInputs, { radix, baseWidth, baseHeight }) {
  const inputs = rawInputs.map((spec) => {
    if (typeof spec === 'string') return { prop: spec, name: spec, initial: 0 };
    if (!spec || typeof spec.prop !== 'string' || !spec.prop.startsWith('--')) {
      throw new RangeError('gamutant: each input must be a CSS custom property string or { prop: "--...", initial?, name? }');
    }
    return { prop: spec.prop, name: spec.name ?? spec.prop, initial: spec.initial ?? 0 };
  });
  if (inputs.length > 6) {
    throw new RangeError(`gamutant: gpuProgram supports up to 6 packed inputs per float (got ${inputs.length}); split across stages in gpuGraph()`);
  }

  let wList = [];
  let hList = [];
  if (inputs.length === 1) {
    hList = [inputs[0]];
  } else if (inputs.length === 2) {
    wList = [inputs[0]];
    hList = [inputs[1]];
  } else if (inputs.length === 3) {
    wList = [inputs[0], inputs[1]];
    hList = [inputs[2]];
  } else if (inputs.length === 4) {
    wList = [inputs[0], inputs[1]];
    hList = [inputs[2], inputs[3]];
  } else if (inputs.length === 5) {
    wList = [inputs[0], inputs[1], inputs[2]];
    hList = [inputs[3], inputs[4]];
  } else if (inputs.length === 6) {
    wList = [inputs[0], inputs[1], inputs[2]];
    hList = [inputs[3], inputs[4], inputs[5]];
  }

  const encodeAxis = (list, basePx, dim) => {
    if (!list.length) return { sizeCss: `${basePx}px`, unpackDecls: [] };
    const m = list.length;
    const terms = [`${basePx}px`];
    const unpackDecls = [];
    for (let i = 0; i < m; i++) {
      const mul = radix ** (m - 1 - i);
      terms.push(`var(${list[i].prop}) * ${mul}px`);
      if (m === 1) {
        unpackDecls.push(`${list[i].name}: calc((${dim} - ${basePx}px) / 1px);`);
      } else if (i === 0) {
        unpackDecls.push(`${list[i].name}: round(down, (${dim} - ${basePx}px) / ${mul}px);`);
      } else if (i < m - 1) {
        const modSpan = radix ** (m - i);
        unpackDecls.push(`${list[i].name}: round(down, mod(${dim} - ${basePx}px, ${modSpan}px) / ${mul}px);`);
      } else {
        unpackDecls.push(`${list[i].name}: calc(mod(${dim} - ${basePx}px, ${radix}px) / 1px);`);
      }
    }
    return { sizeCss: `calc(${terms.join(' + ')})`, unpackDecls };
  };

  const wEnc = encodeAxis(wList, baseWidth, '100vw');
  const hEnc = encodeAxis(hList, baseHeight, '100vh');
  const unpackDecls = [...wEnc.unpackDecls, ...hEnc.unpackDecls];
  const unpackCss = unpackDecls.length ? `:root { ${unpackDecls.join(' ')} }` : '';
  const extraProps = inputs.map((x) => `@property ${x.prop} { syntax: '<number>'; inherits: true; initial-value: ${x.initial}; }`);

  return {
    inputs,
    inProps: inputs.map((x) => x.prop),
    floatWidthCss: wEnc.sizeCss,
    floatHeightCss: hEnc.sizeCss,
    unpackCss,
    extraProps,
    wPackedCount: wList.length,
    hPackedCount: hList.length,
  };
}

// ---- gpuReadback: read a rows x cols byte or RGBA tensor (with optional GPU filter chain) into CSS ----
// Supports:
//   - channel: 'A' (default, 8-bit 0..255 in alpha)
//   - channel: 'R' | 'G' | 'B' with `data[y][x] = [r, g, b, a?]` and optional `bias128: true` (7-bit 0..127
//     encoded at 128..255, 100% lossless through WebKit's RGB linear-light pipeline -> 3 RGB + 1 Alpha = 29 bits/px)
//   - zeroFrame: true (0-frame untainted position-area: left + anchor-size() readback for 1..N rows)
//   - zeroMarkup: true (0-child single-element pure-CSS 1-frame mode for 1 row)
export function gpuReadback({
  id = 'fc-rb',
  data,
  chain = [],
  channel = 'A',
  bias128 = false,
  colProp = '--col',
  outPrefix = '--gpu-',
  outProp,
  readRows,
  padWidth = 600,
  zeroMarkup = false,
  zeroFrame = false,
} = {}) {
  if (!Array.isArray(data) || !data.length || !Array.isArray(data[0]) || !data[0].length) {
    throw new RangeError('gamutant: gpuReadback requires a non-empty 2D array data[rows][cols]');
  }
  const rows = data.length;
  const cols = data[0].length;
  if (zeroMarkup && rows !== 1) {
    throw new RangeError(`gamutant: gpuReadback zeroMarkup mode supports 1 row per element (got ${rows}); use multi-row mode or gpuReduce/gpuArgmax`);
  }
  if (zeroMarkup && zeroFrame) {
    throw new RangeError('gamutant: gpuReadback zeroMarkup and zeroFrame are mutually exclusive');
  }
  if (!whole(padWidth) || padWidth < 260) {
    throw new RangeError('gamutant: gpuReadback padWidth must be an integer >= 260');
  }
  const tracked = readRows ?? Array.from({ length: rows }, (_, i) => i);
  for (const r of tracked) {
    if (!Number.isInteger(r) || r < 0 || r >= rows) {
      throw new RangeError(`gamutant: gpuReadback readRows entry ${r} out of range 0..${rows - 1}`);
    }
  }

  const isRgb = channel !== 'A';
  const dataUri = isRgb ? rgbaTablePng(data, rows, cols, { bias128 }) : alphaTablePng(data, rows, cols);
  const rampUri = rampPng(rows);

  const fullChain = [...chain];
  if (isRgb) {
    fullChain.push(channelToAlphaOp(channel));
  }

  let computeDefs = '';
  let computeAttr = '';
  if (fullChain.length > 0) {
    const compiled = compileFilter('c', fullChain, {
      attrs: { x: -1, y: 0, width: cols + 2, height: rows, filterUnits: 'userSpaceOnUse' },
    });
    computeDefs = compiled.defs.join('');
    computeAttr = ` filter="${compiled.filterCss}"`;
  }

  const readout = compileFilter('ro', [
    { type: 'morphology', in: 'SourceGraphic', operator: 'dilate', radius: [256, 0], result: 'v' },
    { type: 'image', href: rampUri, preserveAspectRatio: 'none', result: 'ramp' },
    { type: 'arithmetic', in: 'v', in2: 'ramp', k2: 1, k3: 1, k4: -1 },
  ], { attrs: { x: 0, y: 0, width: 256, height: rows, filterUnits: 'userSpaceOnUse' } });

  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`
    + `<style>.d { transform: translateX(calc(${rows}px - 100vh)); image-rendering: pixelated; }</style>`
    + `<defs><clipPath id="cp"><rect width="1" height="${rows}"/></clipPath>${computeDefs}${readout.defs.join('')}</defs>`
    + `<g filter="url(#ro)"><g clip-path="url(#cp)"><g class="d"><image${computeAttr} href="${dataUri}" xlink:href="${dataUri}" x="-1" y="0" width="${cols + 2}" height="${rows}"/></g></g></g>`
    + `</svg>`;

  const outProps = tracked.length === 1 && outProp ? [outProp] : tracked.map((k) => `${outPrefix}${k}`);
  const offset = isRgb && bias128 ? 128 : 0;

  if (zeroFrame) {
    const zf = zeroFrameHost({
      id,
      padWidth,
      hostHeight: `${rows}px`,
      floatWidthCss: '256px',
      floatHeightCss: `calc(${rows}px + var(${colProp}) * 1px)`,
      svgMarkup,
      outProps,
      tracked,
      offset,
      extraProps: [`@property ${colProp} { syntax: '<number>'; inherits: true; initial-value: 0; }`],
    });
    return {
      id, rows, cols, channel, zeroFrame: true,
      inProps: [colProp],
      outProp: outProps.length === 1 ? outProps[0] : undefined,
      outProps,
      css: zf.css,
      html: zf.html,
    };
  }

  if (zeroMarkup) {
    const prop = outProps[0];
    const css = zeroMarkupHost({
      id,
      padWidth,
      hostHeight: '1px',
      floatWidthCss: '256px',
      floatHeightCss: `calc(1px + var(${colProp}) * 1px)`,
      svgMarkup,
      outProp: prop,
      offset,
      extraProps: [`@property ${colProp} { syntax: '<number>'; inherits: true; initial-value: 0; }`],
    });
    return {
      id, rows, cols, channel, zeroMarkup: true,
      inProps: [colProp],
      outProp: prop,
      outProps: [prop],
      css,
      html: () => `<div class="${id}"></div>`,
    };
  }

  const scopeSel = `.${id}`;
  const rb = markerReadbackCss({ scopeSel, padWidth, items: tracked, outPrefix, outProps, keyframePrefix: id, offset });

  const css = [
    `@property ${colProp} { syntax: '<number>'; inherits: true; initial-value: 0; }`,
    ...rb.props,
    ...rb.keyframes,
    `${scopeSel} { position: relative; width: ${padWidth}px; height: ${rows}px; overflow: hidden; font: 1px/1px monospace; ${rb.timelines.length ? `timeline-scope: ${rb.timelines.join(', ')};` : ''} }`,
    `${scopeSel} .fc-out { ${rb.targetAnim} }`,
    `${scopeSel} .fc-f { float: left; width: 256px; height: calc(${rows}px + var(${colProp}) * 1px); shape-outside: ${svgDataUri(svgMarkup)}; }`,
    `${scopeSel} i { display: inline-block; width: 1px; height: 1px; vertical-align: top; }`,
    ...rb.rules,
  ].join('\n');

  const markers = Array.from({ length: rows }, (_, k) => `<i class="fc-m${k}"></i>`).join('<br>');
  const html = (innerHtml = '') =>
    `<div class="${id}"><div class="fc-f"></div>${markers}<div class="fc-out">${innerHtml}</div></div>`;

  return { id, rows, cols, channel, inProps: [colProp], outProps, css, html };
}

// ---- gpuReduce: O(log W) binary-tree GPU row reduction (max | min | sum) -> CSS custom properties ----
// Collapses all `cols` columns of each row into column 0 on the GPU in ceil(log2(cols)) steps, reading back
// only column 0 in a single pass with zero column stepping.
export function gpuReduce({
  id = 'fc-red',
  data,
  op = 'max',
  outPrefix = '--red-',
  outProp,
  readRows,
  padWidth = 600,
  zeroMarkup = false,
  zeroFrame = false,
} = {}) {
  if (!Array.isArray(data) || !data.length || !Array.isArray(data[0]) || data[0].length < 2) {
    throw new RangeError('gamutant: gpuReduce requires a 2D byte array with at least 2 columns');
  }
  if (!['max', 'min', 'sum'].includes(op)) {
    throw new RangeError(`gamutant: gpuReduce op must be 'max', 'min', or 'sum', got ${op}`);
  }
  const cols = data[0].length;
  // Pad columns to next power of 2 with identity element (0 for max/sum, 255 for min) so tree reduction is exact
  const pow2 = 1 << Math.ceil(Math.log2(cols));
  const ident = op === 'min' ? 255 : 0;
  const padded = data.map((row) =>
    row.length === pow2 ? row : [...row, ...new Array(pow2 - row.length).fill(ident)]
  );

  const chain = [];
  let cur = 'SourceGraphic';
  for (let step = pow2 >> 1; step >= 1; step >>= 1) {
    const o = `o${step}`;
    const m = `m${step}`;
    chain.push({ type: 'offset', in: cur, dx: -step, dy: 0, result: o });
    if (op === 'sum') {
      chain.push({ type: 'arithmetic', in: cur, in2: o, k2: 1, k3: 1, result: m });
    } else if (op === 'max') {
      // max(a, b) = clamp(a - b, 0, 1) + b exact in alpha
      const d = `d${step}`;
      chain.push({ type: 'arithmetic', in: cur, in2: o, k2: 1, k3: -1, result: d });
      chain.push({ type: 'arithmetic', in: d, in2: o, k2: 1, k3: 1, result: m });
    } else {
      // min(a, b) = a - clamp(a - b, 0, 1) exact in alpha
      const d = `d${step}`;
      chain.push({ type: 'arithmetic', in: cur, in2: o, k2: 1, k3: -1, result: d });
      chain.push({ type: 'arithmetic', in: cur, in2: d, k2: 1, k3: -1, result: m });
    }
    cur = m;
  }

  const res = gpuReadback({
    id,
    data: padded,
    chain,
    colProp: `--_${id}-col`,
    outPrefix,
    outProp,
    readRows,
    padWidth,
    zeroMarkup,
    zeroFrame,
  });
  return { ...res, inProps: [] };
}

// ---- gpuArgmax: zero-dilation O(log W) GPU argmax straight into 0-based CSS custom properties ----
// Computes each row's winning column index (0..cols-1) on the GPU via feMorphology dilate + diff + equality mask
// + O(log W) left-prefix fill. Uses NO 256 px alpha dilation and NO ramp PNG; shape-outside reads argmax directly!
export function gpuArgmax({
  id = 'fc-am',
  data,
  outPrefix = '--am-',
  outProp,
  readRows,
  padWidth = 600,
  zeroMarkup = false,
  zeroFrame = false,
} = {}) {
  if (!Array.isArray(data) || !data.length || !Array.isArray(data[0]) || data[0].length < 2) {
    throw new RangeError('gamutant: gpuArgmax requires a 2D byte array with at least 2 columns');
  }
  const rows = data.length;
  const cols = data[0].length;
  if (zeroMarkup && rows !== 1) {
    throw new RangeError(`gamutant: gpuArgmax zeroMarkup mode supports 1 row per element (got ${rows})`);
  }
  if (zeroMarkup && zeroFrame) {
    throw new RangeError('gamutant: gpuArgmax zeroMarkup and zeroFrame are mutually exclusive');
  }
  if (!whole(padWidth) || padWidth <= cols + 2) {
    throw new RangeError('gamutant: gpuArgmax padWidth must exceed cols + 2');
  }
  const tracked = readRows ?? Array.from({ length: rows }, (_, i) => i);
  const dataUri = alphaTablePng(data, rows, cols);
  const chain = argmaxSuffixOps(cols, 'SourceGraphic');

  const compiled = compileFilter('am', chain, {
    attrs: { x: -cols, y: 0, width: cols * 2, height: rows, filterUnits: 'userSpaceOnUse' },
  });

  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`
    + `<defs><clipPath id="cp"><rect x="0" y="0" width="${cols}" height="${rows}"/></clipPath><clipPath id="cp0"><rect x="0" y="0" width="${cols}" height="${rows}"/></clipPath>${compiled.defs.join('')}</defs>`
    + `<g clip-path="url(#cp)"><g filter="${compiled.filterCss}"><g clip-path="url(#cp0)"><image href="${dataUri}" xlink:href="${dataUri}" x="-1" y="0" width="${cols + 2}" height="${rows}"/></g></g></g>`
    + `</svg>`;

  const outProps = tracked.length === 1 && outProp ? [outProp] : tracked.map((k) => `${outPrefix}${k}`);

  if (zeroFrame) {
    const zf = zeroFrameHost({
      id,
      padWidth,
      hostHeight: `${rows}px`,
      floatWidthCss: `${cols}px`,
      floatHeightCss: `${rows}px`,
      svgMarkup,
      outProps,
      tracked,
      offset: 1,
    });
    return {
      id, rows, cols, zeroFrame: true,
      inProps: [],
      outProp: outProps.length === 1 ? outProps[0] : undefined,
      outProps,
      css: zf.css,
      html: zf.html,
    };
  }

  if (zeroMarkup) {
    const prop = outProps[0];
    const css = zeroMarkupHost({
      id,
      padWidth,
      hostHeight: '1px',
      floatWidthCss: `${cols}px`,
      floatHeightCss: '1px',
      svgMarkup,
      outProp: prop,
      offset: 1,
    });
    return {
      id, rows, cols, zeroMarkup: true,
      inProps: [],
      outProp: prop,
      outProps: [prop],
      css,
      html: () => `<div class="${id}"></div>`,
    };
  }

  const scopeSel = `.${id}`;
  // Line start is argmax + 1, so offset = 1 maps marker x = argmax + 1 directly to 0-based argmax in CSS!
  const rb = markerReadbackCss({ scopeSel, padWidth, items: tracked, outPrefix, outProps, keyframePrefix: id, offset: 1 });

  const css = [
    ...rb.props,
    ...rb.keyframes,
    `${scopeSel} { position: relative; width: ${padWidth}px; height: ${rows}px; overflow: hidden; font: 1px/1px monospace; ${rb.timelines.length ? `timeline-scope: ${rb.timelines.join(', ')};` : ''} }`,
    `${scopeSel} .fc-out { ${rb.targetAnim} }`,
    `${scopeSel} .fc-f { float: left; width: ${cols}px; height: ${rows}px; shape-outside: ${svgDataUri(svgMarkup)}; }`,
    `${scopeSel} i { display: inline-block; width: 1px; height: 1px; vertical-align: top; }`,
    ...rb.rules,
  ].join('\n');

  const markers = Array.from({ length: rows }, (_, k) => `<i class="fc-m${k}"></i>`).join('<br>');
  const html = (innerHtml = '') =>
    `<div class="${id}"><div class="fc-f"></div>${markers}<div class="fc-out">${innerHtml}</div></div>`;

  return { id, rows, cols, inProps: [], outProps, css, html };
}

// ---- gpuAdd15: single-pass 15-bit exact carry-propagating GPU adder (0..32,767) -> CSS ----
// Encodes each pair [a, b] in base-128 across paired rows (even row 2y = [a_hi, b_hi], odd row 2y+1 = [a_lo, b_lo]).
// Because a_lo + b_lo <= 254 never overflows 8 bits, LUT_mod128 + LUT_div128 carry propagation is 100.0% bit-exact
// across Chrome, WebKit, and Firefox. Exposes `${outPrefix}0` .. `${outPrefix}(N-1)` directly as CSS <number>s
// in a single pass with zero column switching!
export function gpuAdd15({
  id = 'fc-add15',
  pairs,
  outPrefix = '--sum-',
  padWidth = 600,
  zeroFrame = false,
} = {}) {
  if (!Array.isArray(pairs) || !pairs.length) {
    throw new RangeError('gamutant: gpuAdd15 requires a non-empty array of [a, b] pairs in 0..32767');
  }
  const count = pairs.length;
  const rows = count * 2;
  const cols = 2;
  const data = [];
  for (let y = 0; y < count; y++) {
    const [a, b] = pairs[y];
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a + b > 32767) {
      throw new RangeError(`gamutant: gpuAdd15 pair [${a}, ${b}] must be integers with 0 <= a + b <= 32767`);
    }
    data.push([Math.floor(a / 128), Math.floor(b / 128)]);
    data.push([a % 128, b % 128]);
  }

  const w = cols + 2;
  const evenBuf = new Uint8Array(w * rows * 4);
  const oddBuf = new Uint8Array(w * rows * 4);
  for (let y = 0; y < count; y++) {
    for (let x = 0; x < w; x++) {
      evenBuf[((2 * y) * w + x) * 4 + 3] = 255;
      oddBuf[((2 * y + 1) * w + x) * 4 + 3] = 255;
    }
  }
  const evenMaskUri = png(w, rows, evenBuf);
  const oddMaskUri = png(w, rows, oddBuf);
  const mod128 = Array.from({ length: 256 }, (_, i) => Number((((i % 128) + 0.25) / 255).toFixed(6)));
  const div128 = Array.from({ length: 256 }, (_, i) => Number((((i >= 128 ? 1 : 0) + 0.25) / 255).toFixed(6)));

  const chain = [
    { type: 'offset', in: 'SourceGraphic', dx: -1, dy: 0, result: 'b' },
    { type: 'arithmetic', in: 'SourceGraphic', in2: 'b', k2: 1, k3: 1, result: 'raw' },
    { type: 'transfer', in: 'raw', funcA: { type: 'discrete', tableValues: div128 }, result: 'cry0' },
    { type: 'offset', in: 'cry0', dx: 0, dy: -1, result: 'cry' },
    { type: 'arithmetic', in: 'raw', in2: 'cry', k2: 1, k3: 1, result: 'hi0' },
    { type: 'transfer', in: 'raw', funcA: { type: 'discrete', tableValues: mod128 }, result: 'lo0' },
    { type: 'image', href: evenMaskUri, x: -1, y: 0, width: w, height: rows, preserveAspectRatio: 'none', result: 'me' },
    { type: 'image', href: oddMaskUri, x: -1, y: 0, width: w, height: rows, preserveAspectRatio: 'none', result: 'mo' },
    { type: 'composite', in: 'hi0', in2: 'me', operator: 'in', result: 'hi' },
    { type: 'composite', in: 'lo0', in2: 'mo', operator: 'in', result: 'lo' },
    { type: 'arithmetic', in: 'hi', in2: 'lo', k2: 1, k3: 1 },
  ];

  const rawPrefix = `--_${id}-r-`;
  const base = gpuReadback({
    id,
    data,
    chain,
    colProp: `--_${id}-col`,
    outPrefix: rawPrefix,
    padWidth,
    zeroFrame,
  });

  const sumProps = [];
  const sumAssign = [];
  const outProps = [];
  for (let y = 0; y < count; y++) {
    const sp = `${outPrefix}${y}`;
    outProps.push(sp);
    sumProps.push(`@property ${sp} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
    sumAssign.push(`${sp}: calc(var(${rawPrefix}${2 * y}) * 128 + var(${rawPrefix}${2 * y + 1}));`);
  }

  const css = [
    base.css,
    ...sumProps,
    `.${id} .fc-sum { ${sumAssign.join(' ')} }`,
  ].join('\n');

  const html = (innerHtml = '') => base.html(`<div class="fc-sum">${innerHtml}</div>`);

  return {
    id,
    count,
    zeroFrame,
    inProps: [],
    outProp: outProps.length === 1 ? outProps[0] : undefined,
    outProps,
    css,
    html,
  };
}

// ---- gpuEval: 2 live CSS inputs (xProp, yProp) -> N parallel SVG+GPU formulas -> CSS custom properties ----
export function gpuEval({
  id = 'fc-ev',
  widthProp = '--gx',
  heightProp = '--gy',
  maxWidth = 400,
  padWidth = 600,
  rowWidths,
  chain = [],
  outPrefix = '--ev-',
  outProp,
  readRows,
  zeroMarkup = false,
  zeroFrame = false,
} = {}) {
  if (!Array.isArray(rowWidths) || !rowWidths.length) {
    throw new RangeError('gamutant: gpuEval requires a non-empty array of CSS width expressions rowWidths');
  }
  if (zeroMarkup && rowWidths.length !== 1) {
    throw new RangeError(`gamutant: gpuEval zeroMarkup mode supports 1 row per element (got ${rowWidths.length})`);
  }
  if (zeroMarkup && zeroFrame) {
    throw new RangeError('gamutant: gpuEval zeroMarkup and zeroFrame are mutually exclusive');
  }
  if (!whole(maxWidth) || !whole(padWidth) || padWidth <= maxWidth) {
    throw new RangeError('gamutant: gpuEval requires integer maxWidth > 0 and padWidth > maxWidth');
  }
  const rows = rowWidths.length;
  const tracked = readRows ?? Array.from({ length: rows }, (_, i) => i);

  let defs = '';
  let filterAttr = '';
  if (chain.length > 0) {
    const compiled = compileFilter('f', chain, {
      attrs: { x: 0, y: 0, width: '100%', height: '100%', filterUnits: 'userSpaceOnUse' },
    });
    defs = `<defs>${compiled.defs.join('')}</defs>`;
    filterAttr = ` filter="${compiled.filterCss}"`;
  }

  const rects = rowWidths
    .map((expr, k) => `<rect y="${k}" height="1" style="width:${expr}"/>`)
    .join('');
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg">${defs}<g${filterAttr}>${rects}</g></svg>`;
  const outProps = tracked.length === 1 && outProp ? [outProp] : tracked.map((k) => `${outPrefix}${k}`);

  if (zeroFrame) {
    const zf = zeroFrameHost({
      id,
      padWidth,
      hostHeight: `${rows}px`,
      floatWidthCss: `calc(var(${widthProp}) * 1px)`,
      floatHeightCss: `calc(var(${heightProp}) * 1px)`,
      svgMarkup,
      outProps,
      tracked,
      extraProps: [
        `@property ${widthProp} { syntax: '<number>'; inherits: true; initial-value: ${maxWidth}; }`,
        `@property ${heightProp} { syntax: '<number>'; inherits: true; initial-value: ${rows}; }`,
      ],
    });
    return {
      id, rows, zeroFrame: true,
      inProps: [widthProp, heightProp],
      outProp: outProps.length === 1 ? outProps[0] : undefined,
      outProps,
      css: zf.css,
      html: zf.html,
    };
  }

  if (zeroMarkup) {
    const prop = outProps[0];
    const css = zeroMarkupHost({
      id,
      padWidth,
      hostHeight: '1px',
      floatWidthCss: `calc(var(${widthProp}) * 1px)`,
      floatHeightCss: `calc(var(${heightProp}) * 1px)`,
      svgMarkup,
      outProp: prop,
      extraProps: [
        `@property ${widthProp} { syntax: '<number>'; inherits: true; initial-value: ${maxWidth}; }`,
        `@property ${heightProp} { syntax: '<number>'; inherits: true; initial-value: ${rows}; }`,
      ],
    });
    return {
      id, rows, zeroMarkup: true,
      inProps: [widthProp, heightProp],
      outProp: prop,
      outProps: [prop],
      css,
      html: () => `<div class="${id}"></div>`,
    };
  }

  const scopeSel = `.${id}`;
  const rb = markerReadbackCss({ scopeSel, padWidth, items: tracked, outPrefix, outProps, keyframePrefix: id });

  const css = [
    `@property ${widthProp} { syntax: '<number>'; inherits: true; initial-value: ${maxWidth}; }`,
    `@property ${heightProp} { syntax: '<number>'; inherits: true; initial-value: ${rows}; }`,
    ...rb.props,
    ...rb.keyframes,
    `${scopeSel} { position: relative; width: ${padWidth}px; height: ${rows}px; overflow: hidden; font: 1px/1px monospace; ${rb.timelines.length ? `timeline-scope: ${rb.timelines.join(', ')};` : ''} }`,
    `${scopeSel} .fc-out { ${rb.targetAnim} }`,
    `${scopeSel} .fc-f { float: left; width: calc(var(${widthProp}) * 1px); height: calc(var(${heightProp}) * 1px); shape-outside: ${svgDataUri(svgMarkup)}; }`,
    `${scopeSel} i { display: inline-block; width: 1px; height: 1px; vertical-align: top; }`,
    ...rb.rules,
  ].join('\n');

  const markers = Array.from({ length: rows }, (_, k) => `<i class="fc-m${k}"></i>`).join('<br>');
  const html = (innerHtml = '') =>
    `<div class="${id}"><div class="fc-f"></div>${markers}<div class="fc-out">${innerHtml}</div></div>`;

  return { id, rows, inProps: [widthProp, heightProp], outProps, css, html };
}

// ---- gpuPackedEval: 4 live bit-packed CSS inputs in ONE compact float -> N parallel GPU outputs ----
// Packs (x0, x1) in [0..radix-1] into float width (baseWidth + x0 * radix + x1) and (y0, y1) into float height
// (baseHeight + y0 * radix + y1). Inside the SVG image, `--x0`, `--x1`, `--y0`, `--y1` are unpacked as unitless
// numbers via `round(down, ...)` and `mod(...) / 1px` so `rowWidths` can use `var(--x0)` .. `var(--y1)` freely.
export function gpuPackedEval({
  id = 'fc-pk',
  inProps = ['--x0', '--x1', '--y0', '--y1'],
  radix = 16,
  baseWidth = 256,
  baseHeight = 16,
  padWidth = 600,
  rowWidths,
  chain = [],
  outPrefix = '--pk-',
  outProp,
  readRows,
  zeroMarkup = false,
  zeroFrame = false,
} = {}) {
  if (!Array.isArray(inProps) || inProps.length !== 4) {
    throw new RangeError('gamutant: gpuPackedEval requires 4 input custom property names [x0, x1, y0, y1]');
  }
  if (!Array.isArray(rowWidths) || !rowWidths.length) {
    throw new RangeError('gamutant: gpuPackedEval requires non-empty rowWidths');
  }
  if (zeroMarkup && rowWidths.length !== 1) {
    throw new RangeError(`gamutant: gpuPackedEval zeroMarkup mode supports 1 row per element (got ${rowWidths.length})`);
  }
  if (zeroMarkup && zeroFrame) {
    throw new RangeError('gamutant: gpuPackedEval zeroMarkup and zeroFrame are mutually exclusive');
  }
  if (!whole(radix) || radix < 2 || !whole(baseWidth) || !whole(baseHeight)) {
    throw new RangeError('gamutant: gpuPackedEval requires positive integer radix, baseWidth, baseHeight');
  }
  const maxFloatW = baseWidth + radix * radix;
  if (!whole(padWidth) || padWidth <= maxFloatW) {
    throw new RangeError(`gamutant: gpuPackedEval padWidth (${padWidth}) must exceed max float width (${maxFloatW})`);
  }
  const rows = rowWidths.length;
  const tracked = readRows ?? Array.from({ length: rows }, (_, i) => i);

  let defs = '';
  let filterAttr = '';
  if (chain.length > 0) {
    const compiled = compileFilter('p', chain, {
      attrs: { x: 0, y: 0, width: '100%', height: '100%', filterUnits: 'userSpaceOnUse' },
    });
    defs = `<defs>${compiled.defs.join('')}</defs>`;
    filterAttr = ` filter="${compiled.filterCss}"`;
  }

  const [p0, p1, p2, p3] = inProps;
  const unpackCss = `:root { `
    + `${p0}: round(down, (100vw - ${baseWidth}px) / ${radix}px); `
    + `${p1}: calc(mod(100vw - ${baseWidth}px, ${radix}px) / 1px); `
    + `${p2}: round(down, (100vh - ${baseHeight}px) / ${radix}px); `
    + `${p3}: calc(mod(100vh - ${baseHeight}px, ${radix}px) / 1px); }`;
  const rects = rowWidths
    .map((expr, k) => `<rect y="${k}" height="1" style="width:${expr}"/>`)
    .join('');
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg"><style>${unpackCss}</style>${defs}<g${filterAttr}>${rects}</g></svg>`;
  const outProps = tracked.length === 1 && outProp ? [outProp] : tracked.map((k) => `${outPrefix}${k}`);

  if (zeroFrame) {
    const zf = zeroFrameHost({
      id,
      padWidth,
      hostHeight: `${rows}px`,
      floatWidthCss: `calc(${baseWidth}px + var(${p0}) * ${radix}px + var(${p1}) * 1px)`,
      floatHeightCss: `calc(${baseHeight}px + var(${p2}) * ${radix}px + var(${p3}) * 1px)`,
      svgMarkup,
      outProps,
      tracked,
      extraProps: inProps.map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`),
    });
    return {
      id, rows, inProps, zeroFrame: true,
      outProp: outProps.length === 1 ? outProps[0] : undefined,
      outProps,
      css: zf.css,
      html: zf.html,
    };
  }

  if (zeroMarkup) {
    const prop = outProps[0];
    const css = zeroMarkupHost({
      id,
      padWidth,
      hostHeight: '1px',
      floatWidthCss: `calc(${baseWidth}px + var(${p0}) * ${radix}px + var(${p1}) * 1px)`,
      floatHeightCss: `calc(${baseHeight}px + var(${p2}) * ${radix}px + var(${p3}) * 1px)`,
      svgMarkup,
      outProp: prop,
      extraProps: inProps.map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`),
    });
    return {
      id, rows, inProps, zeroMarkup: true,
      outProp: prop,
      outProps: [prop],
      css,
      html: () => `<div class="${id}"></div>`,
    };
  }

  const scopeSel = `.${id}`;
  const rb = markerReadbackCss({ scopeSel, padWidth, items: tracked, outPrefix, outProps, keyframePrefix: id });

  const css = [
    ...inProps.map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`),
    ...rb.props,
    ...rb.keyframes,
    `${scopeSel} { position: relative; width: ${padWidth}px; height: ${rows}px; overflow: hidden; font: 1px/1px monospace; ${rb.timelines.length ? `timeline-scope: ${rb.timelines.join(', ')};` : ''} }`,
    `${scopeSel} .fc-out { ${rb.targetAnim} }`,
    `${scopeSel} .fc-f { float: left; width: calc(${baseWidth}px + var(${p0}) * ${radix}px + var(${p1}) * 1px); height: calc(${baseHeight}px + var(${p2}) * ${radix}px + var(${p3}) * 1px); shape-outside: ${svgDataUri(svgMarkup)}; }`,
    `${scopeSel} i { display: inline-block; width: 1px; height: 1px; vertical-align: top; }`,
    ...rb.rules,
  ].join('\n');

  const markers = Array.from({ length: rows }, (_, k) => `<i class="fc-m${k}"></i>`).join('<br>');
  const html = (innerHtml = '') =>
    `<div class="${id}"><div class="fc-f"></div>${markers}<div class="fc-out">${innerHtml}</div></div>`;

  return { id, rows, inProps, outProps, css, html };
}

// ---- gpuStepLoop: autonomous zero-JS closed-loop state machine through shape-outside + GPU filter ----
export function gpuStepLoop({
  id = 'fc-loop',
  stateProp = '--bx',
  initial = 0,
  heightOffset = 10,
  floatWidth = 400,
  padWidth = 600,
  widthExpr = 'calc(mod(100vh - 10px, 300px) + 1px)',
  chain = [{ type: 'morphology', operator: 'dilate', radius: [1, 0] }],
  zeroMarkup = false,
} = {}) {
  if (!stateProp.startsWith('--')) {
    throw new RangeError(`gamutant: gpuStepLoop stateProp must start with '--', got ${stateProp}`);
  }
  if (!whole(floatWidth) || !whole(padWidth) || padWidth <= floatWidth) {
    throw new RangeError('gamutant: gpuStepLoop requires integer padWidth > floatWidth > 0');
  }

  let defs = '';
  let filterAttr = '';
  if (chain.length > 0) {
    const compiled = compileFilter('s', chain, {
      attrs: { x: 0, y: 0, width: '100%', height: '100%', filterUnits: 'userSpaceOnUse' },
    });
    defs = `<defs>${compiled.defs.join('')}</defs>`;
    filterAttr = ` filter="${compiled.filterCss}"`;
  }

  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg">`
    + `<style>rect { width: ${widthExpr}; height: 100%; }</style>`
    + `${defs}<rect${filterAttr}/></svg>`;

  if (zeroMarkup) {
    const css = zeroMarkupHost({
      id,
      padWidth,
      hostHeight: `${floatWidth}px`,
      floatWidthCss: `${floatWidth}px`,
      floatHeightCss: `calc(var(${stateProp}) * 1px + ${heightOffset}px)`,
      svgMarkup,
      outProp: stateProp,
      initial,
      fontCss: '10px/10px monospace',
    });
    return {
      id, stateProp, zeroMarkup: true,
      css,
      html: () => `<div class="${id}"></div>`,
    };
  }

  const scopeSel = `.${id}`;
  const tl = `--_fc-loop-${id}`;
  const kf = `fc-loop-kf-${id}`;

  const css = [
    `@property ${stateProp} { syntax: '<number>'; inherits: true; initial-value: ${initial}; }`,
    `@keyframes ${kf} { from { ${stateProp}: ${padWidth}; } to { ${stateProp}: -1; } }`,
    `${scopeSel} { position: relative; width: ${padWidth}px; height: ${floatWidth}px; overflow: hidden; timeline-scope: ${tl}; font: 10px/10px monospace; }`,
    `${scopeSel} .fc-loop-got { animation: ${kf} auto linear both; animation-timeline: ${tl}; }`,
    `${scopeSel} .fc-f { float: left; width: ${floatWidth}px; height: calc(var(${stateProp}) * 1px + ${heightOffset}px); shape-outside: ${svgDataUri(svgMarkup)}; }`,
    `${scopeSel} .fc-m { display: inline-block; width: 1px; height: 1px; view-timeline: ${tl} x; }`,
  ].join('\n');

  const html = (innerHtml = '') =>
    `<div class="${id}"><div class="fc-loop-got"><div class="fc-f"></div><i class="fc-m"></i>${innerHtml}</div></div>`;

  return { id, stateProp, css, html };
}

// ---- gpuStateBank: K parallel persistent GPU-stepped state registers inside one shared CSS scope ----
// Each register spec `{ stateProp, initial, widthExpr, chain, floatWidth, heightOffset }` gets its own
// independent shape-outside float + view-timeline feedback loop, all hoisted into one `.${id}` bank so
// any child inside `.fc-bank-out` reads all K live registers simultaneously via `var(--r0)` .. `var(--rN)`.
export function gpuStateBank({
  id = 'fc-bank',
  registers,
  padWidth = 600,
} = {}) {
  if (!Array.isArray(registers) || !registers.length) {
    throw new RangeError('gamutant: gpuStateBank requires a non-empty array of register specs');
  }
  const props = [];
  const keyframes = [];
  const timelines = [];
  const rules = [];
  const anims = [];
  const animTls = [];
  const floats = [];

  for (let i = 0; i < registers.length; i++) {
    const reg = registers[i];
    const stateProp = reg.stateProp ?? `--r${i}`;
    const initial = reg.initial ?? 0;
    const heightOffset = reg.heightOffset ?? 10;
    const floatWidth = reg.floatWidth ?? 400;
    const widthExpr = reg.widthExpr ?? 'calc(mod(100vh - 10px, 300px) + 1px)';
    const chain = reg.chain ?? [{ type: 'morphology', operator: 'dilate', radius: [1, 0] }];
    const tl = `--_fc-bk-${id}-${i}`;
    const kf = `fc-bk-kf-${id}-${i}`;

    let defs = '';
    let filterAttr = '';
    if (chain.length > 0) {
      const compiled = compileFilter(`s${i}`, chain, {
        attrs: { x: 0, y: 0, width: '100%', height: '100%', filterUnits: 'userSpaceOnUse' },
      });
      defs = `<defs>${compiled.defs.join('')}</defs>`;
      filterAttr = ` filter="${compiled.filterCss}"`;
    }
    const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg">`
      + `<style>rect { width: ${widthExpr}; height: 100%; }</style>`
      + `${defs}<rect${filterAttr}/></svg>`;

    props.push(`@property ${stateProp} { syntax: '<number>'; inherits: true; initial-value: ${initial}; }`);
    keyframes.push(`@keyframes ${kf} { from { ${stateProp}: ${padWidth}; } to { ${stateProp}: -1; } }`);
    timelines.push(tl);
    anims.push(`${kf} auto linear both`);
    animTls.push(tl);
    rules.push(
      `.${id} .fc-reg-${i} { position: relative; width: ${padWidth}px; height: ${floatWidth}px; overflow: hidden; font: 10px/10px monospace; }`,
      `.${id} .fc-reg-${i} .fc-f { float: left; width: ${floatWidth}px; height: calc(var(${stateProp}) * 1px + ${heightOffset}px); shape-outside: ${svgDataUri(svgMarkup)}; }`,
      `.${id} .fc-reg-${i} .fc-m { display: inline-block; width: 1px; height: 1px; view-timeline: ${tl} x; }`,
    );
    floats.push(`<div class="fc-reg-${i}"><div class="fc-f"></div><i class="fc-m"></i></div>`);
  }

  const css = [
    ...props,
    ...keyframes,
    `.${id} { timeline-scope: ${timelines.join(', ')}; }`,
    `.${id} .fc-bank-got { animation: ${anims.join(', ')}; animation-timeline: ${animTls.join(', ')}; }`,
    ...rules,
  ].join('\n');

  const html = (innerHtml = '') =>
    `<div class="${id}"><div class="fc-bank-got">${floats.join('')}<div class="fc-bank-out">${innerHtml}</div></div></div>`;

  return {
    id,
    stateProps: registers.map((r, i) => r.stateProp ?? `--r${i}`),
    css,
    html,
  };
}

// ---- gpuProgram: general programmable 0-frame / 1-frame calc -> paint -> layout -> calc shader compiler ----
// Compiles any user SVG scene + compileFilter()-guarded GPU filter chain + 0..6 live packed host CSS inputs
// (+ optional live shape-image-threshold) + pluggable readout ('contour' | 'ramp' | 'argmax') into N registered
// CSS <number> outputs on ONE shared `.fc-out` in 0 frames (0 view-timelines, 0 rAF, 0 animation taint).
export function gpuProgram({
  id = 'fc-prog',
  inputs = [],
  radix = 16,
  baseWidth,
  baseHeight,
  thresholdProp = null,
  thresholdInitial = 0.5,
  threshold = null,
  width = 256,
  height = 1,
  colorSpace = 'sRGB',
  svgStyle = '',
  svgBody,
  chain = [],
  readout = 'contour',
  channel = 'A',
  rampBias = 0,
  readRows,
  outPrefix = '--prog-',
  outProp,
  offset,
  scale = 1,
  padWidth = 600,
  zeroFrame = true,
} = {}) {
  if (!whole(width) || !whole(height)) {
    throw new RangeError('gamutant: gpuProgram requires positive integer width and height');
  }
  if (!['contour', 'ramp', 'argmax'].includes(readout)) {
    throw new RangeError(`gamutant: gpuProgram readout must be 'contour', 'ramp', or 'argmax', got ${readout}`);
  }
  if (!whole(radix) || radix < 2) {
    throw new RangeError('gamutant: gpuProgram radix must be an integer >= 2');
  }

  const filterW = readout === 'ramp' ? Math.max(width, 256) : width;
  const effBaseW = baseWidth ?? (readout === 'ramp' ? Math.max(filterW, 260) : filterW);
  const effBaseH = baseHeight ?? (inputs.length > 0 ? Math.max(height, 10) : height);
  const packed = packInputs(inputs, { radix, baseWidth: effBaseW, baseHeight: effBaseH });

  const tracked = readRows ?? [0];
  if (!Array.isArray(tracked) || !tracked.length) {
    throw new RangeError('gamutant: gpuProgram readRows must be a non-empty array of non-negative integers');
  }
  for (const r of tracked) {
    if (!Number.isInteger(r) || r < 0) {
      throw new RangeError(`gamutant: gpuProgram readRows entry ${r} must be a non-negative integer`);
    }
  }
  const outProps = tracked.length === 1 && outProp ? [outProp] : tracked.map((k) => `${outPrefix}${k}`);
  const effOffset = offset ?? (readout === 'argmax' ? 1 : 0);

  // Assemble guarded compileFilter() chain + pluggable readout suffix.
  const ops = chain.map((p) => ({ ...p }));
  if (readout === 'ramp') {
    let lastRef = 'SourceGraphic';
    if (ops.length > 0) {
      const last = ops[ops.length - 1];
      if (!last.result) last.result = '__fc_v';
      lastRef = last.result;
    }
    let alphaRef = lastRef;
    if (channel !== 'A' || rampBias !== 0) {
      ops.push(channelToAlphaOp(channel, { inRef: lastRef, bias: rampBias, result: '__fc_a' }));
      alphaRef = '__fc_a';
    }
    const ramp = rampPng(height);
    ops.push({ type: 'image', href: ramp, x: 0, y: 0, width: 256, height, preserveAspectRatio: 'none', result: '__fc_rp' });
    ops.push({ type: 'arithmetic', in: alphaRef, in2: '__fc_rp', k2: 1, k3: 1, k4: -1 });
  } else if (readout === 'argmax') {
    let lastRef = 'SourceGraphic';
    if (ops.length > 0) {
      const last = ops[ops.length - 1];
      if (!last.result) last.result = '__fc_v';
      lastRef = last.result;
    }
    ops.push(...argmaxSuffixOps(width, lastRef));
  }

  let defs = '';
  let filterAttr = '';
  if (ops.length > 0) {
    const fAttrs = readout === 'argmax'
      ? {
          x: -width,
          y: 0,
          width: width * 2,
          height,
          filterUnits: 'userSpaceOnUse',
          'color-interpolation-filters': colorSpace,
        }
      : {
          x: 0,
          y: 0,
          width: filterW,
          height,
          filterUnits: 'userSpaceOnUse',
          'color-interpolation-filters': colorSpace,
        };
    const compiled = compileFilter('f', ops, { attrs: fAttrs });
    const cpDef = readout === 'argmax' ? `<clipPath id="__fc_am_cp"><rect x="0" y="0" width="${width}" height="${height}"/></clipPath>` : '';
    defs = `<defs>${cpDef}${compiled.defs.join('')}</defs>`;
    filterAttr = ` filter="${compiled.filterCss}"`;
  }

  const styleBlock = [packed.unpackCss, svgStyle].filter(Boolean).join('');
  const styleTag = styleBlock ? `<style>${styleBlock}</style>` : '';
  const bodyMarkup = svgBody ?? `<rect x="0" y="0" width="${width}" height="${height}" fill="#000"/>`;
  const svgAttrs = packed.inputs.length === 0 ? ` width="${width}" height="${height}"` : '';
  const filteredGroup = readout === 'argmax' && ops.length > 0
    ? `<g clip-path="url(#__fc_am_cp)"><g${filterAttr}>${bodyMarkup}</g></g>`
    : `<g${filterAttr}>${bodyMarkup}</g>`;
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"${svgAttrs}>`
    + `${styleTag}${defs}${filteredGroup}</svg>`;

  const extraProps = [...packed.extraProps];
  let thresholdCss = null;
  const allInProps = [...packed.inProps];
  if (thresholdProp) {
    thresholdCss = `var(${thresholdProp})`;
    extraProps.push(`@property ${thresholdProp} { syntax: '<number>'; inherits: true; initial-value: ${thresholdInitial}; }`);
    allInProps.push(thresholdProp);
  } else if (threshold !== null) {
    thresholdCss = String(threshold);
  }

  const maxRow = Math.max(...tracked) + 1;
  const hostHeightPx = Math.max(height, maxRow);

  if (zeroFrame) {
    const zf = zeroFrameHost({
      id,
      padWidth,
      hostHeight: `${hostHeightPx}px`,
      floatWidthCss: packed.floatWidthCss,
      floatHeightCss: packed.floatHeightCss,
      svgMarkup,
      outProps,
      tracked,
      thresholdCss,
      offset: effOffset,
      scale,
      extraProps,
    });
    return {
      id,
      readout,
      zeroFrame: true,
      inProps: allInProps,
      outProp: outProps.length === 1 ? outProps[0] : undefined,
      outProps,
      css: zf.css,
      html: zf.html,
    };
  }

  const scopeSel = `.${id}`;
  const rb = markerReadbackCss({ scopeSel, padWidth, items: tracked, outPrefix, outProps, keyframePrefix: id, offset: effOffset });
  const thDecl = thresholdCss !== null ? ` shape-image-threshold: ${thresholdCss};` : '';
  const css = [
    ...extraProps,
    ...rb.props,
    ...rb.keyframes,
    `${scopeSel} { position: relative; width: ${padWidth}px; height: ${hostHeightPx}px; overflow: hidden; font: 1px/1px monospace; ${rb.timelines.length ? `timeline-scope: ${rb.timelines.join(', ')};` : ''} }`,
    `${scopeSel} .fc-out { ${rb.targetAnim} }`,
    `${scopeSel} .fc-f { float: left; width: ${packed.floatWidthCss}; height: ${packed.floatHeightCss}; shape-outside: ${svgDataUri(svgMarkup)};${thDecl} }`,
    `${scopeSel} i { display: inline-block; width: 1px; height: 1px; vertical-align: top; }`,
    ...rb.rules,
  ].join('\n');

  const markers = Array.from({ length: hostHeightPx }, (_, k) => `<i class="fc-m${k}"></i>`).join('<br>');
  const html = (innerHtml = '') =>
    `<div class="${id}"><div class="fc-f"></div>${markers}<div class="fc-out">${innerHtml}</div></div>`;

  return {
    id,
    readout,
    zeroFrame: false,
    inProps: allInProps,
    outProp: outProps.length === 1 ? outProps[0] : undefined,
    outProps,
    css,
    html,
  };
}

// ---- gpuShader: 6 continuous 0-frame presets built cleanly over gpuProgram() + compileFilter() ----
// Modes: 'rgb' | 'lighting' | 'displacement' | 'csg' | 'probit' | 'dilate'
export function gpuShader({
  id = 'fc-sh',
  mode = 'rgb',
  rProp = '--sr',
  gProp = '--sg',
  vProp = '--sv',
  thProp = '--sth',
  outProp = '--sh-out',
  weights = [0.5, 0.5, 0, 0, -0.001],
  scale = 100,
  baseBar = 100,
  operator = 'in',
  clipX = 130,
  sigma = 30,
  edgeX = 128,
  radius = 25,
  padWidth = 600,
  initR = 200,
  initG = 60,
  initV = 60,
  initTh = 0.5,
} = {}) {
  let res;
  if (mode === 'rgb') {
    res = gpuProgram({
      id,
      inputs: [
        { prop: rProp, name: '--r', initial: initR },
        { prop: gProp, name: '--g', initial: initG },
      ],
      baseWidth: 260,
      baseHeight: 10,
      width: 256,
      height: 1,
      svgStyle: '.in{fill:rgb(var(--r),var(--g),0)}',
      svgBody: '<rect class="in" x="0" y="0" width="256" height="1"/>',
      chain: [{ type: 'matrix', values: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...weights] }],
      readout: 'ramp',
      channel: 'A',
      outProp,
      padWidth,
    });
  } else if (mode === 'lighting') {
    res = gpuProgram({
      id,
      inputs: [{ prop: vProp, name: '--lv', initial: initV }],
      baseWidth: 260,
      baseHeight: 10,
      width: 256,
      height: 10,
      svgStyle: 'feDiffuseLighting{lighting-color:rgb(var(--lv),0,0)}',
      svgBody: '<rect x="0" y="0" width="256" height="10" fill="#000"/>',
      chain: [{ type: 'diffuse', in: 'SourceAlpha', surfaceScale: 1, diffuseConstant: 1, light: { type: 'distant', azimuth: 0, elevation: 90 } }],
      readout: 'ramp',
      channel: 'R',
      outProp,
      padWidth,
    });
  } else if (mode === 'displacement') {
    res = gpuProgram({
      id,
      inputs: [{ prop: vProp, name: '--dx', initial: initV }],
      baseWidth: 256,
      baseHeight: 10,
      width: 256,
      height: 20,
      threshold: 0.5,
      svgStyle: 'feFlood{flood-color:rgb(var(--dx),128,128)}',
      svgBody: `<rect x="0" y="0" width="${baseBar}" height="20" fill="#000"/>`,
      chain: [
        { type: 'flood', result: 'm' },
        { type: 'displacement', in: 'SourceGraphic', in2: 'm', scale, xChannelSelector: 'R', yChannelSelector: 'G' },
      ],
      readout: 'contour',
      outProp,
      padWidth,
    });
  } else if (mode === 'csg') {
    res = gpuProgram({
      id,
      inputs: [{ prop: vProp, name: '--ang', initial: initV }],
      baseWidth: 250,
      baseHeight: 100,
      width: 250,
      height: 100,
      threshold: 0.5,
      readRows: [50],
      svgStyle: '.a{transform-origin:100px 50px;transform:rotate(calc(var(--ang) * 1deg))}',
      svgBody: '<rect class="a" x="40" y="35" width="120" height="30" fill="#000"/>',
      chain: [
        { type: 'flood', x: 0, y: 0, width: clipX, height: 100, floodColor: '#000', result: 'mask' },
        { type: 'composite', in: 'SourceGraphic', in2: 'mask', operator },
      ],
      readout: 'contour',
      outProp,
      padWidth,
    });
  } else if (mode === 'probit') {
    res = gpuProgram({
      id,
      thresholdProp: thProp,
      thresholdInitial: initTh,
      width: 256,
      height: 100,
      readRows: [50],
      svgBody: `<rect x="-100" y="0" width="${edgeX + 100}" height="100" fill="#000"/>`,
      chain: [{ type: 'gaussian', stdDeviation: [sigma, 0] }],
      readout: 'contour',
      outProp,
      padWidth,
    });
  } else if (mode === 'dilate') {
    res = gpuProgram({
      id,
      inputs: [{ prop: vProp, name: '--w', initial: initV }],
      baseWidth: 256,
      baseHeight: 10,
      width: 256,
      height: 1,
      svgStyle: 'rect{width:calc(var(--w) * 1px);height:100%}',
      svgBody: '<rect x="0" y="0" height="1" fill="#000"/>',
      chain: [{ type: 'morphology', operator: 'dilate', radius: [radius, 0] }],
      readout: 'contour',
      outProp,
      padWidth,
    });
  } else {
    throw new RangeError(`gamutant: gpuShader unsupported mode "${mode}"`);
  }

  return { ...res, mode };
}

// ---- gpuGraph: auto-wired DAG composer for multi-stage / vector / diamond / fan-out 0-frame GPU pipelines ----
// Accepts any mix of `zeroFrame: true` builders (gpuProgram, gpuShader, gpuReadback, gpuReduce, gpuArgmax,
// gpuAdd15, gpuEval, gpuPackedEval) in arbitrary order. Automatically infers producer -> consumer edges from
// `outProps` -> `inProps` (plus any explicit `{ stage, after: [...] }` entries), validates acyclicity, and
// emits minimal-depth CSS + HTML:
//   - pure fan-out trees nest children as siblings inside their parent's `.fc-out` (minimal depth);
//   - multi-parent diamond joins (or `combineOutputs: true`) thread along a topological spine so downstream
//     join nodes and `.fc-graph-out` inherit EVERY required upstream custom property simultaneously in 0 frames!
export function gpuGraph({ id = 'fc-graph', stages, combineOutputs = false } = {}) {
  if (!Array.isArray(stages) || stages.length < 1) {
    throw new RangeError('gamutant: gpuGraph requires a non-empty array of zeroFrame stages');
  }

  const entries = stages.map((item, idx) => {
    const stage = item?.stage ?? item;
    const after = Array.isArray(item?.after) ? item.after : [];
    if (!stage?.zeroFrame || typeof stage.html !== 'function') {
      throw new RangeError(`gamutant: gpuGraph stage ${idx} (${stage?.id ?? 'unnamed'}) must be a zeroFrame builder`);
    }
    return { idx, id: stage.id, stage, explicitAfter: after, deps: new Set(), children: new Set() };
  });

  const byId = new Map();
  const producerOf = new Map();
  for (const e of entries) {
    if (byId.has(e.id)) throw new RangeError(`gamutant: gpuGraph duplicate stage id "${e.id}"`);
    byId.set(e.id, e);
    for (const p of e.stage.outProps ?? []) {
      if (producerOf.has(p)) {
        throw new RangeError(`gamutant: gpuGraph output property "${p}" produced by both "${producerOf.get(p).id}" and "${e.id}"`);
      }
      producerOf.set(p, e);
    }
  }

  for (const e of entries) {
    for (const depId of e.explicitAfter) {
      const dep = byId.get(depId);
      if (!dep) throw new RangeError(`gamutant: gpuGraph stage "${e.id}" references unknown dependency "${depId}"`);
      if (dep === e) throw new RangeError(`gamutant: gpuGraph self-cycle on stage "${e.id}"`);
      e.deps.add(dep);
    }
    for (const inp of e.stage.inProps ?? []) {
      const prod = producerOf.get(inp);
      if (prod && prod !== e) e.deps.add(prod);
    }
  }

  for (const e of entries) {
    for (const d of e.deps) d.children.add(e);
  }

  // Kahn topological sort (preserving input order for ties) + cycle detection.
  const inDeg = new Map(entries.map((e) => [e, e.deps.size]));
  const ready = entries.filter((e) => e.deps.size === 0);
  const order = [];
  while (ready.length) {
    ready.sort((a, b) => a.idx - b.idx);
    const cur = ready.shift();
    order.push(cur);
    for (const ch of cur.children) {
      const next = inDeg.get(ch) - 1;
      inDeg.set(ch, next);
      if (next === 0) ready.push(ch);
    }
  }
  if (order.length !== entries.length) {
    throw new RangeError('gamutant: gpuGraph detected a cycle in stage dependencies');
  }

  const hasMultiParent = entries.some((e) => e.deps.size > 1);
  const roots = entries.filter((e) => e.deps.size === 0);
  const useSpine = combineOutputs || hasMultiParent || roots.length > 1 && combineOutputs;

  const css = order.map((e) => e.stage.css).join('\n');
  const html = (innerHtml = '') => {
    if (useSpine) {
      let acc = innerHtml ? `<div class="fc-graph-out">${innerHtml}</div>` : '<div class="fc-graph-out"></div>';
      for (let i = order.length - 1; i >= 0; i--) {
        acc = order[i].stage.html(acc);
      }
      return `<div class="${id}">${acc}</div>`;
    }
    // Pure forest / fan-out tree: render each parent once with its children as parallel siblings inside `.fc-out`.
    const renderTree = (node) => {
      const kids = [...node.children].sort((a, b) => a.idx - b.idx);
      const body = kids.length ? kids.map(renderTree).join('') : innerHtml;
      return node.stage.html(body);
    };
    return `<div class="${id}">${roots.map(renderTree).join('')}</div>`;
  };

  const sinks = order.filter((e) => e.children.size === 0);
  const allOutProps = order.flatMap((e) => e.stage.outProps ?? []);
  const sinkOutProps = sinks.flatMap((e) => e.stage.outProps ?? []);
  const externalInProps = [...new Set(
    order.flatMap((e) => (e.stage.inProps ?? []).filter((p) => !producerOf.has(p)))
  )];

  return {
    id,
    stages: order.length,
    order: order.map((e) => e.id),
    zeroFrame: true,
    inProps: externalInProps,
    outProp: sinkOutProps.length === 1 ? sinkOutProps[0] : undefined,
    outProps: combineOutputs ? allOutProps : sinkOutProps,
    allOutProps,
    css,
    html,
  };
}

// ---- gpuChain: linear multi-stage 0-frame GPU pipeline shorthand over gpuGraph() ----
export function gpuChain({ id = 'fc-ch', stages } = {}) {
  if (!Array.isArray(stages) || stages.length < 2) {
    throw new RangeError('gamutant: gpuChain requires an array of >= 2 zeroFrame stages');
  }
  const wired = stages.map((stage, i) => (i === 0 ? { stage } : { stage, after: [stages[i - 1].id] }));
  const g = gpuGraph({ id, stages: wired, combineOutputs: true });
  return {
    ...g,
    outProp: stages[stages.length - 1].outProp,
    outProps: stages.flatMap((s) => s.outProps ?? []),
  };
}

// ---- gpuPopcount: 0-frame O(log W) <feTile> non-zero count over a 1..256 byte vector ----
export function gpuPopcount({
  id = 'fc-pc',
  values,
  outProp,
  padWidth = 320,
} = {}) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 256) {
    throw new RangeError(`gamutant: gpuPopcount requires 1..256 byte values, got ${values?.length}`);
  }
  const cols = values.length;
  const prop = outProp ?? `--${id}-count`;
  const dataUri = alphaTablePng([values], 1, cols);
  const rampUri = rampPng(1);
  const pc = popcountOps({ inRef: 'SourceGraphic', width: cols, rampUri, targetRow: 0, prefix: 'pc' });
  const compiled = compileFilter(id, pc.ops, {
    attrs: { x: 0, y: 0, width: 256, height: 1, filterUnits: 'userSpaceOnUse' },
  });
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg">`
    + `<defs><clipPath id="c0"><rect x="0" y="0" width="${cols}" height="1"/></clipPath>${compiled.defs.join('')}</defs>`
    + `<g filter="${compiled.filterCss}"><g clip-path="url(#c0)"><image href="${dataUri}" x="-1" y="0" width="${cols + 2}" height="1" style="image-rendering:pixelated"/></g></g>`
    + `</svg>`;
  const host = zeroFrameHost({
    id,
    padWidth: Math.max(padWidth, 272),
    hostHeight: '1px',
    floatWidthCss: '256px',
    floatHeightCss: '1px',
    svgMarkup,
    outProps: [prop],
    tracked: [0],
  });
  return {
    id,
    cols,
    zeroFrame: true,
    primitives: compiled.primitives,
    outProp: prop,
    outProps: [prop],
    css: host.css,
    html: host.html,
  };
}

// Encode a rows x cols matrix with 1-px transparent padding on all 4 sides (safe for translateY row slicing).
function paddedAlphaPng(mat, rows, cols) {
  const w = cols + 2;
  const h = rows + 2;
  const buf = new Uint8Array(w * h * 4);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = ((y + 1) * w + (x + 1)) * 4;
      buf[i] = 255;
      buf[i + 1] = 255;
      buf[i + 2] = 255;
      buf[i + 3] = Math.max(0, Math.min(255, Math.round(mat[y][x])));
    }
  }
  return png(w, h, buf);
}

// ---- gpuVectorGather: 0-frame multi-vector PNG gather + programmable GPU scoring + Top-K + popcount ----
// Packs up to 3 live CSS integer row selectors into `100vw` and `100vh`, deduplicates shared PNG matrices
// via `<defs><image>` + `<use>`, slices `rows` stacked 1-px vectors onto `SourceGraphic` `y = 0..M-1`,
// runs caller `scoreOps({ rowRefs, maskRef, cols, outRows })` producing `s0`, and appends optional
// `topKOps` (1..8 ranked indices) and `popcountOps` (exact 0..255 non-zero hit count) in ONE 0-frame filter.
export function gpuVectorGather({
  id = 'fc-vg',
  cols,
  tables,
  rows,
  selectors,
  scoreOps,
  topK = 0,
  popcount = false,
  topPrefix,
  hitsProp,
  zeroSuppress = true,
  extraProps = [],
} = {}) {
  if (!Number.isInteger(cols) || cols < 1 || cols > 256) {
    throw new RangeError(`gamutant: gpuVectorGather cols must be an integer in 1..256, got ${cols}`);
  }
  if (!Array.isArray(tables) || !tables.length) {
    throw new RangeError('gamutant: gpuVectorGather requires a non-empty tables array');
  }
  if (!Array.isArray(rows) || !rows.length || rows.length > 4) {
    throw new RangeError('gamutant: gpuVectorGather requires 1..4 stacked rows');
  }
  if (!Array.isArray(selectors) || selectors.length < 1 || selectors.length > 3) {
    throw new RangeError('gamutant: gpuVectorGather supports 1..3 live selectors');
  }
  if (topK < 0 || topK > 8 || !Number.isInteger(topK)) {
    throw new RangeError(`gamutant: gpuVectorGather topK must be an integer in 0..8, got ${topK}`);
  }
  if (topK === 0 && !popcount) {
    throw new RangeError('gamutant: gpuVectorGather requires topK >= 1 and/or popcount: true');
  }

  // Encode each unique table once so repeated rows referencing the same table share ONE PNG via <use>
  const encodedTables = tables.map((t, ti) => {
    const mat = Array.isArray(t) ? t : t.data;
    const nRows = mat.length;
    const uri = paddedAlphaPng(mat, nRows, cols);
    return {
      id: `t${ti}`,
      rows: nRows,
      uri,
      bytes: Math.round((uri.length * 3) / 4),
    };
  });

  const outRows = topK + (popcount ? 1 : 0);
  const filterW = Math.max(256, cols);
  const row0MaskBuf = new Uint8Array(cols * outRows * 4);
  for (let x = 0; x < cols; x++) row0MaskBuf[x * 4 + 3] = 255;
  const row0MaskUri = png(cols, outRows, row0MaskBuf);

  // Extract stacked rows y = 0..M-1 onto y = 0 as r0, r1, ...
  const ops = [
    { type: 'image', href: row0MaskUri, x: 0, y: 0, width: cols, height: outRows, preserveAspectRatio: 'none', result: 'm0' },
  ];
  const rowRefs = [];
  for (let r = 0; r < rows.length; r++) {
    const ref = `r${r}`;
    rowRefs.push(ref);
    if (r === 0) {
      ops.push({ type: 'composite', in: 'SourceGraphic', in2: 'm0', operator: 'in', result: ref });
    } else {
      ops.push(
        { type: 'offset', in: 'SourceGraphic', dx: 0, dy: -r, result: `${ref}a` },
        { type: 'composite', in: `${ref}a`, in2: 'm0', operator: 'in', result: ref },
      );
    }
  }

  // Append caller scoring ops (defaults to passing r0 directly as s0)
  let scoreRef = 'r0';
  if (typeof scoreOps === 'function') {
    const custom = scoreOps({ rowRefs, maskRef: 'm0', cols, outRows });
    if (Array.isArray(custom)) {
      ops.push(...custom);
      scoreRef = custom[custom.length - 1]?.result || 's0';
    } else if (custom && Array.isArray(custom.ops)) {
      ops.push(...custom.ops);
      scoreRef = custom.output || 's0';
    }
  }

  const mergeNodes = [];
  if (topK > 0) {
    const tk = topKOps({ inRef: scoreRef, maskRef: 'm0', width: cols, topK, prefix: 'tk', startRow: 0, zeroSuppress });
    ops.push(...tk.ops);
    mergeNodes.push(...tk.mergeNodes);
  }
  if (popcount) {
    const rampUri = rampPng(1);
    const pc = popcountOps({ inRef: scoreRef, width: cols, rampUri, targetRow: topK, prefix: 'pc' });
    ops.push(...pc.ops);
    mergeNodes.push(pc.output);
  }
  if (mergeNodes.length > 1) {
    ops.push({ type: 'merge', nodes: mergeNodes });
  }

  const filterX = topK > 0 ? -cols : 0;
  const filterWidth = topK > 0 ? cols + filterW : filterW;
  const compiled = compileFilter(id, ops, {
    attrs: { x: filterX, y: 0, width: filterWidth, height: outRows, filterUnits: 'userSpaceOnUse' },
  });

  // Pack 1..3 live selectors into (100vw, 100vh):
  //   1 sel:  vw = filterW + s0,                     vh = 16
  //   2 sels: vw = filterW + s0,                     vh = 16 + s1
  //   3 sels: vw = filterW + s2 * stride0 + s0,      vh = 16 + s1
  // (where s0 = selectors[0], s1 = selectors[1], s2 = selectors[2], stride0 = selectors[0].stride ?? maxRows)
  const s0 = selectors[0];
  const s1 = selectors[1];
  const s2 = selectors[2];
  const stride0 = s0.stride ?? s0.max ?? 128;
  const max2 = s2 ? (s2.max ?? 8) : 1;

  const rootVars = [];
  let floatWidthCss;
  let floatHeightCss;
  let maxFloatW;

  if (selectors.length === 1) {
    rootVars.push(`--s0: calc((100vw - ${filterW}px) / 1px);`);
    floatWidthCss = `calc(${filterW}px + var(${s0.prop}) * 1px)`;
    floatHeightCss = '16px';
    maxFloatW = filterW + (s0.max ?? 256) + 64;
  } else if (selectors.length === 2) {
    rootVars.push(
      `--s0: calc((100vw - ${filterW}px) / 1px);`,
      `--s1: calc((100vh - 16px) / 1px);`,
    );
    floatWidthCss = `calc(${filterW}px + var(${s0.prop}) * 1px)`;
    floatHeightCss = `calc(16px + var(${s1.prop}) * 1px)`;
    maxFloatW = filterW + (s0.max ?? 256) + 64;
  } else {
    rootVars.push(
      `--s2: round(down, (100vw - ${filterW}px) / ${stride0}px);`,
      `--s0: calc(mod(100vw - ${filterW}px, ${stride0}px) / 1px);`,
      `--s1: calc((100vh - 16px) / 1px);`,
    );
    floatWidthCss = `calc(${filterW}px + var(${s2.prop}) * ${stride0}px + var(${s0.prop}) * 1px)`;
    floatHeightCss = `calc(16px + var(${s1.prop}) * 1px)`;
    maxFloatW = filterW + max2 * stride0 + 64;
  }

  // Deduplicate <image> elements in <defs> when referenced by >= 2 rows via <use>
  const tableRefCount = new Array(encodedTables.length).fill(0);
  for (const r of rows) tableRefCount[r.table]++;

  const defImgs = encodedTables
    .map((t, ti) => (tableRefCount[ti] >= 2
      ? `<image id="${t.id}" href="${t.uri}" x="-1" y="0" width="${cols + 2}" height="${t.rows + 2}"/>`
      : ''))
    .join('');

  const rowCss = rows.map((r, ri) =>
    `.r${ri} { transform: translateY(calc(${ri - 1}px - var(--s${r.selector}) * 1px)); image-rendering: pixelated; }`
  ).join('');

  const clipDefs = rows.map((_, ri) =>
    `<clipPath id="c${ri}"><rect x="0" y="${ri}" width="${cols}" height="1"/></clipPath>`
  ).join('');

  const rowEls = rows.map((r, ri) => {
    const t = encodedTables[r.table];
    const el = tableRefCount[r.table] >= 2
      ? `<use class="r${ri}" href="#${t.id}"/>`
      : `<image class="r${ri}" href="${t.uri}" x="-1" y="0" width="${cols + 2}" height="${t.rows + 2}"/>`;
    return `<g clip-path="url(#c${ri})">${el}</g>`;
  }).join('');

  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`
    + `<style>:root { ${rootVars.join(' ')} } ${rowCss}</style>`
    + `<defs>${defImgs}${clipDefs}${compiled.defs.join('')}</defs>`
    + `<g filter="${compiled.filterCss}">${rowEls}</g>`
    + `</svg>`;

  const rawProps = Array.from({ length: topK }, (_, k) => `--_${id}-r${k}`);
  const tPrefix = topPrefix ?? `--${id}-top`;
  const topProps = Array.from({ length: topK }, (_, k) => `${tPrefix}${k}`);
  const hProp = popcount ? (hitsProp ?? `--${id}-hits`) : null;
  const hostOutProps = hProp ? [...rawProps, hProp] : [...rawProps];

  const selPropDecls = selectors.map((s) =>
    `@property ${s.prop} { syntax: '<integer>'; inherits: true; initial-value: ${s.initial ?? 0}; }`
  );
  const topPropDecls = topProps.map((p) =>
    `@property ${p} { syntax: '<integer>'; inherits: true; initial-value: -1; }`
  );

  const host = zeroFrameHost({
    id,
    padWidth: maxFloatW,
    hostHeight: `${outRows}px`,
    floatWidthCss,
    floatHeightCss,
    svgMarkup,
    outProps: hostOutProps,
    tracked: Array.from({ length: outRows }, (_, i) => i),
    extraProps: [...selPropDecls, ...topPropDecls, ...extraProps],
    extraOutDecls: topProps.map((p, k) => `${p}: calc(var(${rawProps[k]}) - 1);`),
  });

  return {
    id,
    cols,
    outRows,
    topK,
    popcount,
    zeroFrame: true,
    primitives: compiled.primitives,
    tableBytes: encodedTables.map((t) => t.bytes),
    totalTableBytes: encodedTables.reduce((a, t) => a + t.bytes, 0),
    inProps: selectors.map((s) => s.prop),
    topProps,
    hitsProp: hProp,
    outProps: hProp ? [...topProps, hProp] : [...topProps],
    css: host.css,
    html: host.html,
  };
}

// ---- rankedListCss: O(1)-CSS ranked/filtered card display + anchored-below-controls UI shell ----
// Turns K integer rank-index custom properties (`topProps`) into a sorted, filtered DOM card list in
// 4 CSS rules total (0 per-doc CSS rules, 0 posting DOM nodes). Uses registered `@property --_${id}-i`
// (`inherits: false`, set inline on each `.${id}-doc`) to avoid WebKit 26.4's `sibling-index()` restyle crash,
// and anchors `.${id}-out` below `--${controlsAnchor}` so interactive controls stay outside `.fc-out`.
export function rankedListCss({
  id = 'fc-list',
  topProps,
  outRows,
  controlsAnchor,
  maxWidth = '840px',
  gutter = '18px',
  gapTop = '14px',
} = {}) {
  if (!Array.isArray(topProps) || !topProps.length) {
    throw new RangeError('gamutant: rankedListCss requires a non-empty topProps array');
  }
  const rankExpr = topProps
    .map((p, k) => `(1 - min(1, abs(var(--_${id}-i) - var(${p})))) * ${k + 1}`)
    .join(' + ');
  const listCss = [
    `@property --_${id}-i { syntax: '<integer>'; inherits: false; initial-value: 0; }`,
    `@property --_${id}-rk { syntax: '<integer>'; inherits: true; initial-value: 0; }`,
    `.${id}-results { display: flex; flex-direction: column; }`,
    `.${id}-doc { --_${id}-rk: calc(${rankExpr}); order: var(--_${id}-rk); }`,
    `@container style(--_${id}-rk: 0) { .${id}-doc > .${id}-card { display: none; } }`,
  ].join('\n');

  const rowsCount = outRows ?? topProps.length;
  const pairCount = Math.ceil(rowsCount / 2);
  const joinerSel = Array.from({ length: pairCount }, (_, j) => `.${id} .fc-j${j}`).join(', ');
  const anchorName = controlsAnchor ?? `--${id}-controls`;
  const hostOverlayCss = [
    `.${id} { position: fixed; top: 0; left: 0; pointer-events: none; }`,
    `.${id}::before, .${id} > .fc-tk, .${id} > .fc-p { opacity: 0; pointer-events: none; }`,
    `${joinerSel} { top: 0; left: 0; pointer-events: none; }`,
    `.${id}-out { position: fixed; top: calc(anchor(${anchorName} bottom, 320px) + ${gapTop}); left: anchor(${anchorName} left, ${gutter}); width: anchor-size(${anchorName} width, min(calc(100vw - ${gutter} * 2), ${maxWidth})); padding-bottom: 48px; pointer-events: auto; box-sizing: border-box; }`,
  ].join('\n');

  return {
    indexProp: `--_${id}-i`,
    rankProp: `--_${id}-rk`,
    controlsAnchor: anchorName,
    listCss,
    hostOverlayCss,
    css: `${listCss}\n${hostOverlayCss}`,
  };
}
