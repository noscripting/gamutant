
//   - primitive(), filter(), svg()
//   - compileFilter(): trap-safe 3-engine GPU filter compiler
// SPDX-License-Identifier: MIT

const num = (v) => (Array.isArray(v) ? v.join(' ') : String(v));
const io = (p) => `${p.in ? ` in="${p.in}"` : ''}${p.in2 ? ` in2="${p.in2}"` : ''}${p.result ? ` result="${p.result}"` : ''}`;
const fn = (c, f) => `<feFunc${c} type="${f.type}"${f.tableValues ? ` tableValues="${f.tableValues.join(' ')}"` : ''}${
  ['slope', 'intercept', 'amplitude', 'exponent', 'offset'].filter((k) => k in f).map((k) => ` ${k}="${f[k]}"`).join('')}/>`;
const lightEl = (l) => {
  if (!l || l.type === 'distant') {
    return `<feDistantLight azimuth="${l?.azimuth ?? 225}" elevation="${l?.elevation ?? 45}"/>`;
  }
  if (l.type === 'point') {
    return `<fePointLight x="${l.x ?? 0}" y="${l.y ?? 0}" z="${l.z ?? 40}"/>`;
  }
  if (l.type === 'spot') {
    const opt = ['specularExponent', 'limitingConeAngle'].filter((k) => k in l).map((k) => ` ${k}="${l[k]}"`).join('');
    return `<feSpotLight x="${l.x ?? 0}" y="${l.y ?? 0}" z="${l.z ?? 40}" pointsAtX="${l.pointsAtX ?? 0}" pointsAtY="${l.pointsAtY ?? 0}" pointsAtZ="${l.pointsAtZ ?? 0}"${opt}/>`;
  }
  throw new RangeError(`gamutant: unknown light type ${l.type}`);
};

// one primitive as SVG
export function primitive(p) {
  const a = (keys) => keys.filter((k) => k in p).map((k) => ` ${k}="${num(p[k])}"`).join('');
  const region = a(['x', 'y', 'width', 'height']);
  switch (p.type) {
    case 'convolve': return `<feConvolveMatrix${io(p)}${region}${a(['order', 'kernelMatrix', 'divisor', 'bias', 'targetX', 'targetY', 'edgeMode', 'preserveAlpha'])}/>`;
    case 'transfer': return `<feComponentTransfer${io(p)}${region}>${['R', 'G', 'B', 'A'].filter((c) => p['func' + c]).map((c) => fn(c, p['func' + c])).join('')}</feComponentTransfer>`;
    case 'matrix': return `<feColorMatrix${io(p)}${region} type="matrix" values="${p.values.join(' ')}"/>`;
    case 'arithmetic': return `<feComposite${io(p)}${region} operator="arithmetic"${a(['k1', 'k2', 'k3', 'k4'])}/>`;
    case 'morphology': return `<feMorphology${io(p)}${region}${a(['operator', 'radius'])}/>`;
    case 'offset': return `<feOffset${io(p)}${region}${a(['dx', 'dy'])}/>`;
    case 'gaussian': return `<feGaussianBlur${io(p)}${region}${a(['stdDeviation', 'edgeMode'])}/>`;
    case 'composite': return `<feComposite${io(p)}${region}${a(['operator'])}/>`;
    case 'blend': return `<feBlend${io(p)}${region}${a(['mode'])}/>`;
    case 'merge': return `<feMerge${io(p)}${region}>${p.nodes.map((n) => `<feMergeNode in="${n}"/>`).join('')}</feMerge>`;
    case 'tile': return `<feTile${io(p)}${region}/>`;
    case 'flood': return `<feFlood${io(p)}${region}${p.floodColor !== undefined ? ` flood-color="${p.floodColor}"` : ''}${p.floodOpacity !== undefined ? ` flood-opacity="${p.floodOpacity}"` : ''}/>`;
    case 'image': return `<feImage${io(p)}${region}${p.href ? ` href="${p.href}"` : ''}${a(['preserveAspectRatio'])}/>`;
    case 'displacement': return `<feDisplacementMap${io(p)}${region}${a(['scale', 'xChannelSelector', 'yChannelSelector'])}/>`;
    case 'turbulence': return `<feTurbulence${io(p)}${region} type="${p.turbulenceType ?? 'fractalNoise'}"${a(['baseFrequency', 'numOctaves', 'seed', 'stitchTiles'])}/>`;
    case 'diffuse': return `<feDiffuseLighting${io(p)}${region}${a(['surfaceScale', 'diffuseConstant'])}${p.lightingColor ? ` lighting-color="${p.lightingColor}"` : ''}>${lightEl(p.light)}</feDiffuseLighting>`;
    case 'specular': return `<feSpecularLighting${io(p)}${region}${a(['surfaceScale', 'specularConstant', 'specularExponent'])}${p.lightingColor ? ` lighting-color="${p.lightingColor}"` : ''}>${lightEl(p.light)}</feSpecularLighting>`;
    default: throw new Error(p.type);
  }
}

// a <filter>; region: the input's box exactly (x=0 y=0 width=1 height=1), so edgeMode meets the image's own edge
export const filter = (id, chain, attrs = {}) => {
  const merged = { x: 0, y: 0, width: 1, height: 1, 'color-interpolation-filters': 'sRGB', ...attrs };
  return `<filter id="${id}"${Object.entries(merged).map(([k, v]) => ` ${k}="${v}"`).join('')}>${chain.map(primitive).join('')}</filter>`;
};

export const svg = (filters) => `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>${filters.join('')}</defs></svg>`;

const TAINTED_INPUTS = new Set(['SourceGraphic', 'SourceAlpha', 'FillPaint', 'StrokePaint']);

// Trap-safe 3-engine GPU filter compiler:
// - Enforces Chrome's <= 256 kernel-entry cap on feConvolveMatrix
// - Enforces Firefox's feDisplacementMap untainted in2 rule
// - Enforces WebKit's |c| < 128 feColorMatrix coefficient cap across all 20 entries
// - Breaks Chrome's > 12 consecutive color-op (transfer/matrix) screenshot bug with an identity feOffset(0,0)
// - Splits chains exceeding WebKit's 200-primitive cap (maxPrimitives <= 198) into chained filters when linear
// - Emits layerCss (`transform: translateZ(0)`) for WebKit userSpaceOnUse isolation
export function compileFilter(id, chain, {
  attrs = {},
  maxPrimitives = 198,
  allowTainted = false,
} = {}) {
  if (!id || !Array.isArray(chain) || !chain.length) {
    throw new RangeError('gamutant: compileFilter requires a non-empty id and primitive chain');
  }
  const usedResults = new Set(chain.map((p) => p?.result).filter(Boolean));
  let breakSeq = 0;
  const nextBreakName = () => {
    let name;
    do { name = `__fc_brk_${breakSeq++}`; } while (usedResults.has(name));
    usedResults.add(name);
    return name;
  };

  const guarded = [];
  let colorRun = 0;
  for (let idx = 0; idx < chain.length; idx++) {
    const p = chain[idx];
    if (p.type === 'convolve') {
      const [ox, oy] = Array.isArray(p.order) ? p.order : [p.order, p.order];
      if (ox * oy > 256) {
        throw new RangeError(`gamutant: feConvolveMatrix ${ox}x${oy} (${ox * oy} entries) exceeds Chrome's 256-entry cap`);
      }
    }
    if (p.type === 'displacement' && !allowTainted) {
      const effectiveIn2 = p.in2 ?? (idx === 0 ? 'SourceGraphic' : null);
      if (effectiveIn2 && TAINTED_INPUTS.has(effectiveIn2)) {
        throw new RangeError(`gamutant: feDisplacementMap in2="${p.in2 ?? '(implicit SourceGraphic)'}" is ignored as tainted in Firefox 161; put the live scene in in="SourceGraphic" and use an untainted in2 map`);
      }
    }
    if (p.type === 'matrix' && Array.isArray(p.values)) {
      for (const v of p.values) {
        if (typeof v === 'number' && (!Number.isFinite(v) || Math.abs(v) >= 128)) {
          throw new RangeError(`gamutant: feColorMatrix coefficient ${v} has |c| >= 128 and wraps WebKit's signed 16-bit vImage divisor 256`);
        }
      }
    }
    let nextP = p;
    if (p.type === 'transfer' || p.type === 'matrix') {
      if (colorRun >= 12) {
        // Break > 12 consecutive color primitives for Chrome GPU stability (probes/runs.mjs)
        const breakOp = { type: 'offset', dx: 0, dy: 0 };
        if (p.in) {
          const brkResult = nextBreakName();
          breakOp.in = p.in;
          breakOp.result = brkResult;
          nextP = { ...p, in: brkResult };
        }
        guarded.push(breakOp);
        colorRun = 0;
      }
      colorRun++;
    } else {
      colorRun = 0;
    }
    guarded.push(nextP);
  }

  // Split into sequential <filter> chunks if the chain exceeds WebKit's 200-primitive limit and has no cross-chunk named refs
  const chunks = [];
  if (guarded.length <= maxPrimitives) {
    chunks.push({ id, chain: guarded });
  } else {
    for (let i = 0; i < guarded.length; i += maxPrimitives) {
      const part = guarded.slice(i, i + maxPrimitives);
      const cid = `${id}-${chunks.length}`;
      const defined = new Set(['SourceGraphic', 'SourceAlpha']);
      for (const p of part) {
        if (p.in && !defined.has(p.in)) {
          throw new RangeError(`gamutant: chunk ${cid} references named result "${p.in}" from an earlier filter (> ${maxPrimitives} primitives); split into explicit filter passes`);
        }
        if (p.in2 && !defined.has(p.in2)) {
          throw new RangeError(`gamutant: chunk ${cid} references named result "${p.in2}" from an earlier filter (> ${maxPrimitives} primitives); split into explicit filter passes`);
        }
        if (p.result) defined.add(p.result);
      }
      chunks.push({ id: cid, chain: part });
    }
  }

  const defs = chunks.map((ch) => filter(ch.id, ch.chain, attrs));
  const filterCss = chunks.map((ch) => `url(#${ch.id})`).join(' ');
  const layerCss = `filter: ${filterCss}; transform: translateZ(0);`;
  return { id, ids: chunks.map((c) => c.id), defs, svg: svg(defs), filterCss, layerCss, primitives: guarded.length };
}

// ---- Compact 3-engine linear mask & arithmetic guards (35-byte ramps vs 512-byte discrete LUTs) ----
// Adding +0.25/255 keeps WebKit's floor quantization identical to Chrome & Firefox's round quantization.
export const ADD_GUARD = Number((0.25 / 255).toFixed(6));
export const SUB1_GUARD = Number((-1 + 0.25 / 255).toFixed(6));

// Map alpha 0 -> 0 and alpha >= 1/255 -> 1 in 35 bytes (replaces 256-entry discrete nzOne LUT).
export function nzMaskOp(inRef, result, region = {}) {
  return {
    type: 'transfer',
    in: inRef,
    funcA: { type: 'linear', slope: 255, intercept: 0 },
    ...region,
    ...(result ? { result } : {}),
  };
}

// Map alpha 0 -> 1 and alpha >= 1/255 -> 0 in 37 bytes (replaces 256-entry discrete eqZero LUT).
export function eqZeroOp(inRef, result, region = {}) {
  return {
    type: 'transfer',
    in: inRef,
    funcA: { type: 'linear', slope: -255, intercept: 1 },
    ...region,
    ...(result ? { result } : {}),
  };
}

// Map a {0, 1} alpha mask to exact byte `byteValue` (1..255) across WebKit floor and Chrome/Firefox round.
export function scaleMaskOp(inRef, byteValue, result, region = {}) {
  if (!Number.isFinite(byteValue) || byteValue < 0 || byteValue > 255) {
    throw new RangeError(`gamutant: scaleMaskOp byteValue must be in 0..255, got ${byteValue}`);
  }
  const slope = byteValue === 0 ? 0 : Number(((byteValue + 0.25) / 255).toFixed(6));
  return {
    type: 'transfer',
    in: inRef,
    funcA: { type: 'linear', slope, intercept: 0 },
    ...region,
    ...(result ? { result } : {}),
  };
}

// Composable WebKit-safe tie-safe Top-K filter ops over row y=0 (`width` in 1..256, `topK` in 1..8).
// Outputs left-prefix bars of length `winnerIdx + 1` (or 0 when score === 0 and `zeroSuppress` is true)
// on rows `y = startRow .. startRow + topK - 1`. Caller's <filter> must cover `x = -width, width = width + max(256, width)`.
export function topKOps({
  inRef = 's0',
  maskRef = 'm0',
  width,
  topK = 5,
  prefix = 'tk',
  startRow = 0,
  zeroSuppress = true,
} = {}) {
  if (!Number.isInteger(width) || width < 1 || width > 256) {
    throw new RangeError(`gamutant: topKOps width must be an integer in 1..256, got ${width}`);
  }
  if (!Number.isInteger(topK) || topK < 1 || topK > 8) {
    throw new RangeError(`gamutant: topKOps topK must be an integer in 1..8, got ${topK}`);
  }
  const row0 = { x: 0, y: 0, width, height: 1 };
  const wide = { x: -width, y: 0, width: width * 2, height: 1 };
  const ops = [];
  const mergeNodes = [];
  let curScore = inRef;

  for (let k = 0; k < topK; k++) {
    const mx = `${prefix}_mx${k}`;
    const nzs = `${prefix}_nz${k}`;
    const df = `${prefix}_df${k}`;
    const pkr = `${prefix}_pkr${k}`;
    const pk = `${prefix}_pk${k}`;
    const sh = `${prefix}_sh${k}`;
    const fl0 = `${prefix}_fl${k}`;
    const flc = `${prefix}_flc${k}`;
    const flm = `${prefix}_flm${k}`;
    const rowk = `${prefix}_row${k}`;

    ops.push(
      { type: 'morphology', in: curScore, operator: 'dilate', radius: [width, 0], ...row0, result: mx },
    );
    if (zeroSuppress) ops.push(nzMaskOp(mx, nzs, row0));
    ops.push(
      { type: 'arithmetic', in: mx, in2: curScore, k2: 1, k3: -1, ...row0, result: df },
      eqZeroOp(df, pkr, row0),
      { type: 'composite', in: pkr, in2: maskRef, operator: 'in', ...row0, result: pk },
      // BOTH sh and fl0 span [-width, width) so WebKit never clips shifted inputs to fl0's x subregion
      { type: 'offset', in: pk, dx: -width, dy: 0, ...wide, result: sh },
      { type: 'morphology', in: sh, operator: 'dilate', radius: [width, 0], ...wide, result: fl0 },
      { type: 'composite', in: fl0, in2: maskRef, operator: 'in', ...row0, result: flc },
    );
    const barRef = zeroSuppress ? flm : flc;
    if (zeroSuppress) {
      ops.push({ type: 'composite', in: flc, in2: nzs, operator: 'in', ...row0, result: flm });
    }
    const yOut = startRow + k;
    if (yOut === 0) {
      mergeNodes.push(barRef);
    } else {
      ops.push({ type: 'offset', in: barRef, dx: 0, dy: yOut, x: 0, y: yOut, width, height: 1, result: rowk });
      mergeNodes.push(rowk);
    }
    if (k < topK - 1) {
      const flr = `${prefix}_flr${k}`;
      const win = `${prefix}_win${k}`;
      const nextS = `${prefix}_s${k + 1}`;
      ops.push(
        { type: 'offset', in: flc, dx: -1, dy: 0, ...row0, result: flr },
        { type: 'arithmetic', in: flc, in2: flr, k2: 1, k3: -1, ...row0, result: win },
        { type: 'composite', in: curScore, in2: win, operator: 'out', ...row0, result: nextS },
      );
      curScore = nextS;
    }
  }
  return { ops, mergeNodes };
}

// Composable O(log W) tree-sum + O(1) <feTile> alpha-ramp popcount over row y=0 (`width` in 1..256).
// Counts non-zero alpha pixels in [0, width) exact across Chrome, WebKit, and Firefox (saturates at 255).
export function popcountOps({
  inRef = 's0',
  width,
  rampUri,
  targetRow = 0,
  prefix = 'pc',
} = {}) {
  if (!Number.isInteger(width) || width < 1 || width > 256) {
    throw new RangeError(`gamutant: popcountOps width must be an integer in 1..256, got ${width}`);
  }
  if (!rampUri) {
    throw new RangeError('gamutant: popcountOps requires rampUri (256x1 alpha ramp PNG)');
  }
  const row0 = { x: 0, y: 0, width, height: 1 };
  const bar0 = { x: 0, y: 0, width: 256, height: 1 };
  const pow2 = 1 << Math.ceil(Math.log2(Math.max(1, width)));
  const ops = [
    nzMaskOp(inRef, `${prefix}_m`, row0),
    scaleMaskOp(`${prefix}_m`, 1, `${prefix}_0`, row0),
  ];
  let cur = `${prefix}_0`;
  for (let step = pow2 >> 1; step >= 1; step >>= 1) {
    const ho = `${prefix}_o${step}`;
    const hs = `${prefix}_s${step}`;
    ops.push(
      { type: 'offset', in: cur, dx: -step, dy: 0, ...row0, result: ho },
      { type: 'arithmetic', in: cur, in2: ho, k2: 1, k3: 1, k4: ADD_GUARD, ...row0, result: hs },
    );
    cur = hs;
  }
  ops.push(
    { type: 'offset', in: cur, dx: 0, dy: 0, x: 0, y: 0, width: 1, height: 1, result: `${prefix}_col` },
    { type: 'tile', in: `${prefix}_col`, ...bar0, result: `${prefix}_tile` },
    { type: 'image', href: rampUri, ...bar0, preserveAspectRatio: 'none', result: `${prefix}_ramp` },
    { type: 'arithmetic', in: `${prefix}_tile`, in2: `${prefix}_ramp`, k2: 1, k3: 1, k4: SUB1_GUARD, ...bar0, result: `${prefix}_bar` },
  );
  if (targetRow === 0) {
    return { ops, output: `${prefix}_bar` };
  }
  const outName = `${prefix}_row`;
  ops.push({ type: 'offset', in: `${prefix}_bar`, dx: 0, dy: targetRow, x: 0, y: targetRow, width: 256, height: 1, result: outName });
  return { ops, output: outName };
}
