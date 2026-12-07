// Chunked <= 128-primitive `<feFlood>` live CSS-color texture wrapper shared by gpu-batch, retinex-awb, and spatial-gma.
// Self-contained `<feFlood>` DAC generator keeps lightweight GPU filter pipelines free of heavy filter optimizer passes.
// SPDX-License-Identifier: MIT

import { compileScheduledFilter } from '../vendor/v03-ir-core.mjs';

const whole = (n) => Number.isInteger(n) && n > 0;
const clampByte = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
const IDENTITY20 = [
  1, 0, 0, 0, 0,
  0, 1, 0, 0, 0,
  0, 0, 1, 0, 0,
  0, 0, 0, 1, 0,
];

function resolveGridDims({ words = null, cols = null, rows = null }) {
  if (cols !== null && rows !== null) {
    if (!whole(cols) || !whole(rows)) throw new RangeError(`gamutant/gpu-texture: cols/rows must be positive integers, got ${cols}x${rows}`);
    const n = cols * rows;
    if (words !== null && words !== n) throw new RangeError(`gamutant/gpu-texture: words (${words}) does not match cols*rows (${n})`);
    return { words: n, cols, rows };
  }
  const n = words ?? 64;
  if (!whole(n)) throw new RangeError(`gamutant/gpu-texture: words must be a positive integer, got ${n}`);
  if (cols !== null) {
    if (!whole(cols)) throw new RangeError(`gamutant/gpu-texture: cols must be a positive integer, got ${cols}`);
    return { words: n, cols, rows: Math.ceil(n / cols) };
  }
  if (rows !== null) {
    if (!whole(rows)) throw new RangeError(`gamutant/gpu-texture: rows must be a positive integer, got ${rows}`);
    return { words: n, cols: Math.ceil(n / rows), rows };
  }
  const c = Math.ceil(Math.sqrt(n));
  return { words: n, cols: c, rows: Math.ceil(n / c) };
}

function buildFloodDac(stem, {
  words = null,
  cols = null,
  rows = null,
  channels = 3,
  inputFormat = 'channels',
  maxChunk = 128,
  initialValues = null,
  useFilterList = false,
} = {}) {
  if (!whole(maxChunk) || maxChunk > 190) {
    throw new RangeError(`gamutant/gpu-texture: maxChunk must be an integer in 1..190, got ${maxChunk}`);
  }
  const dims = resolveGridDims({ words, cols, rows });
  const K = dims.words, W = dims.cols, H = dims.rows;
  const chunks = [];
  for (let start = 0; start < K; start += maxChunk) {
    chunks.push({ start, end: Math.min(K, start + maxChunk), idx: chunks.length });
  }
  const propDecls = [], floodRules = [], inProps = [];
  for (let i = 0; i < K; i++) {
    const init = Array.isArray(initialValues) ? initialValues[i] : null;
    if (inputFormat === 'packed24') {
      const pW = `--${stem}-w${i}`;
      const initW = Array.isArray(init)
        ? ((clampByte(init[0]) << 16) | (clampByte(init[1]) << 8) | clampByte(init[2]))
        : Math.max(0, Math.min(0xffffff, Math.round(Number(init) || 0)));
      propDecls.push(`@property ${pW} { syntax: '<integer>'; inherits: true; initial-value: ${initW}; }`);
      floodRules.push(`.${stem}-f${i} { flood-color: rgb(round(down, var(${pW}) / 65536) mod(round(down, var(${pW}) / 256), 256) mod(var(${pW}), 256)); }`);
      inProps.push(pW);
    } else {
      const pR = `--${stem}-r${i}`, pG = `--${stem}-g${i}`, pB = `--${stem}-b${i}`;
      const ir = Array.isArray(init) ? clampByte(init[0]) : 0;
      const ig = Array.isArray(init) ? clampByte(init[1]) : 0;
      const ib = Array.isArray(init) ? clampByte(init[2]) : 0;
      propDecls.push(
        `@property ${pR} { syntax: '<number>'; inherits: true; initial-value: ${ir}; }`,
        `@property ${pG} { syntax: '<number>'; inherits: true; initial-value: ${ig}; }`,
        `@property ${pB} { syntax: '<number>'; inherits: true; initial-value: ${ib}; }`,
      );
      floodRules.push(`.${stem}-f${i} { flood-color: rgb(var(${pR}) var(${pG}) var(${pB})); }`);
      inProps.push([pR, pG, pB]);
    }
  }
  const filterIds = [], filterDefs = [], primitivesPerChunk = [];
  for (const { start, end, idx } of chunks) {
    const fid = `${stem}-dac${idx}`;
    filterIds.push(fid);
    const floods = [], nodes = [];
    if (idx > 0) nodes.push('<feMergeNode in="SourceGraphic"/>');
    for (let i = start; i < end; i++) {
      const x = i % W, y = Math.floor(i / W);
      floods.push(`<feFlood class="${stem}-f${i}" x="${x}" y="${y}" width="1" height="1" result="p${i}"/>`);
      nodes.push(`<feMergeNode in="p${i}"/>`);
    }
    primitivesPerChunk.push((end - start) + 1);
    filterDefs.push(
      `<filter id="${fid}" x="0" y="0" width="${W}" height="${H}" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">`
      + `${floods.join('')}<feMerge x="0" y="0" width="${W}" height="${H}">${nodes.join('')}</feMerge></filter>`,
    );
  }
  const filterCss = filterIds.map((fid) => `url(#${fid})`).join(' ');
  const layoutRules = [
    `.${stem}-svg { position: absolute; width: 0; height: 0; pointer-events: none; }`,
    `.${stem}-box { width: ${W}px; height: ${H}px; }`,
    ...filterIds.map((fid, idx) => `.${stem}-p${idx} { width: ${W}px; height: ${H}px; filter: url(#${fid}); transform: translateZ(0); }`),
    `.${stem}-list { width: ${W}px; height: ${H}px; filter: ${filterCss}; transform: translateZ(0); }`,
  ];
  const svg = `<svg class="${stem}-svg" width="0" height="0" aria-hidden="true"><defs>${filterDefs.join('')}</defs></svg>`;
  const nestedInner = (innerHtml = '') => {
    let acc = `<div class="${stem}-box">${innerHtml}</div>`;
    for (let idx = 0; idx < filterIds.length; idx++) acc = `<div class="${stem}-p${idx}">${acc}</div>`;
    return acc;
  };
  const nestedHtml = (innerHtml = '', { includeSvg = true } = {}) => `${includeSvg ? svg : ''}<div class="${stem} ${stem}-box">${nestedInner(innerHtml)}</div>`;
  const listHtml = (innerHtml = '', { includeSvg = true } = {}) => `${includeSvg ? svg : ''}<div class="${stem} ${stem}-list">${innerHtml}</div>`;
  return {
    stem, words: K, cols: W, rows: H, channels, inputFormat, chunks: chunks.length, maxChunk,
    primitivesPerChunk, totalPrimitives: primitivesPerChunk.reduce((a, b) => a + b, 0),
    filterIds, filterDefs, filterCss, svg, inProps,
    css: [...propDecls, ...floodRules, ...layoutRules].join('\n'),
    nestedInner, nestedHtml, listHtml, html: useFilterList ? listHtml : nestedHtml,
  };
}

export function buildFloodColorTexture(stem, {
  count = 256,
  cols = null,
  rows = null,
  inputFormat = 'color',
  maxChunk = 128,
  initialColors = null,
  useFilterList = false,
} = {}) {
  if (!whole(count)) {
    throw new RangeError(`gamutant/gpu-batch: count must be a positive integer, got ${count}`);
  }
  if (!['color', 'packed24', 'channels'].includes(inputFormat)) {
    throw new RangeError(`gamutant/gpu-batch: inputFormat must be 'color', 'packed24', or 'channels', got "${inputFormat}"`);
  }

  const dac = buildFloodDac(stem, {
    words: count,
    cols,
    rows,
    channels: 3,
    inputFormat: inputFormat === 'color' ? 'packed24' : inputFormat,
    maxChunk,
    initialValues: initialColors,
    useFilterList,
  });

  const W = dac.cols;
  const H = dac.rows;

  let inProps;
  let dacCss;
  if (inputFormat === 'color') {
    const propDecls = [];
    const floodRules = [];
    inProps = [];
    for (let i = 0; i < count; i++) {
      const p = `--${stem}-c${i}`;
      inProps.push(p);
      const init = Array.isArray(initialColors) && initialColors[i] !== undefined ? initialColors[i] : null;
      let initStr = 'rgb(0 0 0)';
      if (Array.isArray(init)) {
        initStr = `rgb(${clampByte(init[0])} ${clampByte(init[1])} ${clampByte(init[2])})`;
      } else if (typeof init === 'string') {
        initStr = init;
      } else if (typeof init === 'number') {
        const n = Math.max(0, Math.min(0xffffff, Math.round(init)));
        initStr = `rgb(${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255})`;
      }
      propDecls.push(`@property ${p} { syntax: '<color>'; inherits: true; initial-value: ${initStr}; }`);
      floodRules.push(`.${stem}-f${i} { flood-color: var(${p}); }`);
    }
    const layoutRules = [
      `.${stem}-svg { position: absolute; width: 0; height: 0; pointer-events: none; }`,
      `.${stem}-box { width: ${W}px; height: ${H}px; }`,
      ...dac.filterIds.map((fid, idx) => `.${stem}-p${idx} { width: ${W}px; height: ${H}px; filter: url(#${fid}); transform: translateZ(0); }`),
      `.${stem}-list { width: ${W}px; height: ${H}px; filter: ${dac.filterCss}; transform: translateZ(0); }`,
    ];
    dacCss = [...propDecls, ...floodRules, ...layoutRules].join('\n');
  } else {
    inProps = dac.inProps;
    dacCss = dac.css;
  }

  return { dac, W, H, inProps, dacCss };
}

// Identity-kernel live color texture (identical CSS/SVG/HTML to compileGpuColorBatch with op: 'mat3', matrix: I).
export function compileGpuColorTexture(stem, opts = {}) {
  const { inputFormat = 'color', useFilterList = false } = opts;
  const { dac, W, H, inProps, dacCss } = buildFloodColorTexture(stem, opts);
  const compiled = compileScheduledFilter(`${stem}-kern`, [
    { type: 'matrix', in: 'SourceGraphic', values: IDENTITY20, x: 0, y: 0, width: W, height: H },
  ], {
    attrs: { x: 0, y: 0, width: W, height: H, filterUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' },
    width: W, height: H, colorBuffers: true, dce: true,
  });
  const svg = `<svg class="${stem}-svg" width="0" height="0" aria-hidden="true"><defs>${[...dac.filterDefs, ...compiled.defs].join('')}</defs></svg>`;
  const combinedFilterCss = `${dac.filterCss} ${compiled.filterCss}`;
  const extraRules = [
    `.${stem}-kpass { width: ${W}px; height: ${H}px; filter: ${compiled.filterCss}; transform: translateZ(0); }`,
    `.${stem}-klist { width: ${W}px; height: ${H}px; filter: ${combinedFilterCss}; transform: translateZ(0); }`,
  ];
  const nestedHtml = (innerHtml = '', { includeSvg = true } = {}) =>
    `${includeSvg ? svg : ''}<div class="${stem} ${stem}-box"><div class="${stem}-kpass">${dac.nestedInner(innerHtml)}</div></div>`;
  const listHtml = (innerHtml = '', { includeSvg = true } = {}) =>
    `${includeSvg ? svg : ''}<div class="${stem} ${stem}-klist">${innerHtml}</div>`;
  return {
    inputFormat,
    inProps,
    totalPrimitives: dac.totalPrimitives + compiled.primitives,
    css: `${dacCss}\n${extraRules.join('\n')}`,
    html: useFilterList ? listHtml : nestedHtml,
  };
}
