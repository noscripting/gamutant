// Zero-PNG cross-engine spatial GPU filter compilers (Chrome 158, WebKit 26.4, Firefox 161):
//   1. compilePoisson14  — single-tile (R_hi = V>>7, G_lo = V&127) 14-bit carry-coupled 2-level V-cycle Poisson/Laplace solver
//   2. compileSpatialCnn — 3-primitive-per-layer hardware RGB Conv2D + ReLU + MaxPool filter
//   3. compileWhtDenoise — 1-pass 2D 4x4 Walsh-Hadamard forward + spectral hard-threshold + inverse denoiser
// Zero PNGs, zero runtime JS, zero external dependencies.

const BIAS14 = 8192; // 64 * 128 -> rgb(64, 0, 0); unbias -64 + 0.25 = -63.75 = -0.25 * 255 exact
const ADD_GUARD = Number((0.25 / 255).toFixed(6));
const tblByte = (v) => Number(((Math.max(0, Math.min(255, Math.round(v))) + 0.25) / 255).toFixed(6));
const discrete256 = (fn) => Array.from({ length: 256 }, (_, i) => tblByte(fn(i))).join(' ');
const svgDataUri = (svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

const LUT_Q4 = discrete256((i) => i >> 2);
const LUT_R4_X32 = discrete256((i) => (i & 3) * 32);
const LUT_R4 = discrete256((i) => i & 3);
const LUT_CARRY128 = discrete256((i) => i >> 7);
const LUT_MOD128 = discrete256((i) => i & 127);
const LUT_ROUNDDIV4 = discrete256((i) => Math.floor((i + 2) / 4));
const LUT_COMP127 = discrete256((i) => Math.max(0, 127 - i));
const LUT_COMP128 = discrete256((i) => Math.max(0, 128 - i));

// ---------------------------------------------------------------------------
// 1. Zero-PNG Single-Tile 14-Bit 2-Level V-Cycle Poisson / Laplace Solver
// ---------------------------------------------------------------------------

// Encode a W x H array of 14-bit integers (0..16383) as zero-PNG crisp-edges SVG <rect> markup
// using horizontal run-length merging.
function encodeField14Rects(values, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2) {
    throw new RangeError('encodeField14Svg: width and height must be integers >= 2');
  }
  if (!values || values.length < width * height) {
    throw new RangeError(`encodeField14Svg: expected at least ${width * height} values`);
  }
  const rects = [`<rect width="${width}" height="${height}" fill="rgb(64,0,0)"/>`];
  for (let y = 0; y < height; y++) {
    let x = 0;
    while (x < width) {
      const v = clamp(Math.round(values[y * width + x]), 0, 16383);
      let run = 1;
      while (x + run < width && clamp(Math.round(values[y * width + x + run]), 0, 16383) === v) run++;
      if (v !== BIAS14) {
        rects.push(`<rect x="${x}" y="${y}" width="${run}" height="1" fill="rgb(${v >> 7},${v & 127},0)"/>`);
      }
      x += run;
    }
  }
  return rects.join('');
}

export function encodeField14Svg(values, width, height) {
  const inner = encodeField14Rects(values, width, height);
  return svgDataUri(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" shape-rendering="crispEdges">${inner}</svg>`);
}

function makeParityBitplanes(w, h) {
  const mk = (id, x2, y2) => svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs>`
    + `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${x2}" y2="${y2}" spreadMethod="repeat">`
    + '<stop offset="0%" stop-color="rgb(0,0,0)" stop-opacity="0"/><stop offset="50%" stop-color="rgb(0,0,0)" stop-opacity="0"/>'
    + '<stop offset="50%" stop-color="rgb(255,255,255)" stop-opacity="1"/><stop offset="100%" stop-color="rgb(255,255,255)" stop-opacity="1"/>'
    + `</linearGradient></defs><rect width="${w}" height="${h}" fill="url(#${id})"/></svg>`,
  );
  return { bxUri: mk('bx', 2, 0), byUri: mk('by', 0, 2) };
}

function makeDecimateMaps(w, h) {
  const cw = w >> 1, ch = h >> 1;
  const xRects = Array.from({ length: cw }, (_, cx) => `<rect x="${cx}" y="0" width="1" height="${ch}" fill="rgb(${128 + 2 * cx},0,0)"/>`).join('');
  const yRects = Array.from({ length: ch }, (_, cy) => `<rect x="0" y="${cy}" width="${cw}" height="1" fill="rgb(0,${128 + 2 * cy},0)"/>`).join('');
  return {
    dxUri: svgDataUri(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges"><rect width="${w}" height="${h}" fill="rgb(128,0,0)"/>${xRects}</svg>`),
    dyUri: svgDataUri(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges"><rect width="${w}" height="${h}" fill="rgb(0,128,0)"/>${yRects}</svg>`),
  };
}

function makeProlongateMaps(w, h) {
  const cw = w >> 1, ch = h >> 1;
  const xRects = Array.from({ length: w }, (_, x) => `<rect x="${x}" y="0" width="1" height="${h}" fill="rgb(${128 + 2 * (cw + (x >> 1) - x)},0,0)"/>`).join('');
  const yRects = Array.from({ length: h }, (_, y) => `<rect x="0" y="${y}" width="${w}" height="1" fill="rgb(0,${128 + 2 * (ch + (y >> 1) - y)},0)"/>`).join('');
  return {
    pxUri: svgDataUri(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges"><rect width="${w}" height="${h}" fill="rgb(128,0,0)"/>${xRects}</svg>`),
    pyUri: svgDataUri(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges"><rect width="${w}" height="${h}" fill="rgb(0,128,0)"/>${yRects}</svg>`),
  };
}

function poissonCandPrims(p, inRef, rhsRef, reg, outRef) {
  return [
    `<feConvolveMatrix in="${inRef}" order="1 3" targetX="0" targetY="1" kernelMatrix="1 0 1" divisor="1" edgeMode="duplicate" preserveAlpha="true" ${reg} result="${p}_ns"/>`,
    `<feConvolveMatrix in="${inRef}" order="3 1" targetX="1" targetY="0" kernelMatrix="1 0 1" divisor="1" edgeMode="duplicate" preserveAlpha="true" ${reg} result="${p}_ew"/>`,
    `<feComponentTransfer in="${p}_ns" ${reg} result="${p}_nsq"><feFuncR type="discrete" tableValues="${LUT_Q4}"/><feFuncG type="discrete" tableValues="${LUT_Q4}"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer>`,
    `<feComponentTransfer in="${p}_ew" ${reg} result="${p}_ewq"><feFuncR type="discrete" tableValues="${LUT_Q4}"/><feFuncG type="discrete" tableValues="${LUT_Q4}"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer>`,
    `<feComponentTransfer in="${p}_ns" ${reg} result="${p}_nsr"><feFuncR type="discrete" tableValues="${LUT_R4_X32}"/><feFuncG type="discrete" tableValues="${LUT_R4}"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer>`,
    `<feComponentTransfer in="${p}_ew" ${reg} result="${p}_ewr"><feFuncR type="discrete" tableValues="${LUT_R4_X32}"/><feFuncG type="discrete" tableValues="${LUT_R4}"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer>`,
    `<feComposite in="${p}_nsq" in2="${p}_ewq" operator="arithmetic" k1="0" k2="1" k3="1" k4="${ADD_GUARD}" ${reg} result="${p}_q"/>`,
    `<feComposite in="${p}_nsr" in2="${p}_ewr" operator="arithmetic" k1="0" k2="1" k3="1" k4="${ADD_GUARD}" ${reg} result="${p}_rm"/>`,
    `<feColorMatrix in="${p}_rm" type="matrix" values="1 0 0 0 0  0 1 0 0 0  1 0 0 0 0  0 0 0 1 0" ${reg} result="${p}_rm3"/>`,
    `<feComponentTransfer in="${p}_rm3" ${reg} result="${p}_rc"><feFuncR type="discrete" tableValues="${LUT_CARRY128}"/><feFuncG type="discrete" tableValues="${LUT_ROUNDDIV4}"/><feFuncB type="discrete" tableValues="${LUT_MOD128}"/></feComponentTransfer>`,
    `<feComposite in="${p}_q" in2="${p}_rc" operator="arithmetic" k1="0" k2="1" k3="1" k4="${ADD_GUARD}" ${reg} result="${p}_u"/>`,
    `<feColorMatrix in="${p}_u" type="matrix" values="1 0 0 0 0  0 1 1 0 0  0 1 1 0 0  0 0 0 1 0" ${reg} result="${p}_tm"/>`,
    `<feComponentTransfer in="${p}_tm" ${reg} result="${p}_tc"><feFuncR type="identity"/><feFuncG type="discrete" tableValues="${LUT_MOD128}"/><feFuncB type="discrete" tableValues="${LUT_CARRY128}"/></feComponentTransfer>`,
    `<feComposite in="${p}_tc" in2="${rhsRef}" operator="arithmetic" k1="0" k2="1" k3="1" k4="${ADD_GUARD}" ${reg} result="${p}_s"/>`,
    `<feColorMatrix in="${p}_s" type="matrix" values="1 0 1 0 0  0 1 0 0 0  0 1 0 0 0  0 0 0 1 0" ${reg} result="${p}_sm"/>`,
    `<feComponentTransfer in="${p}_sm" ${reg} result="${p}_tc2"><feFuncR type="identity"/><feFuncG type="discrete" tableValues="${LUT_MOD128}"/><feFuncB type="discrete" tableValues="${LUT_CARRY128}"/></feComponentTransfer>`,
    `<feColorMatrix in="${p}_tc2" type="matrix" values="1 0 1 0 -0.25  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" ${reg} result="${outRef}"/>`,
  ];
}

function biasedAdd14Prims(p, aRef, bRef, reg, outRef) {
  return [
    `<feComposite in="${aRef}" in2="${bRef}" operator="arithmetic" k1="0" k2="1" k3="1" k4="${ADD_GUARD}" ${reg} result="${p}_s"/>`,
    `<feColorMatrix in="${p}_s" type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 1 0 0 0  0 0 0 1 0" ${reg} result="${p}_sm"/>`,
    `<feComponentTransfer in="${p}_sm" ${reg} result="${p}_tc"><feFuncR type="identity"/><feFuncG type="discrete" tableValues="${LUT_MOD128}"/><feFuncB type="discrete" tableValues="${LUT_CARRY128}"/></feComponentTransfer>`,
    `<feColorMatrix in="${p}_tc" type="matrix" values="1 0 1 0 -0.25  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" ${reg} result="${outRef}"/>`,
  ];
}

function rbgsStepPrims(p, inRef, rhsRef, maskRef, reg, outRef) {
  return [
    ...poissonCandPrims(p, inRef, rhsRef, reg, `${p}_cand`),
    `<feComposite in="${p}_cand" in2="${maskRef}" operator="in" ${reg} result="${p}_upd"/>`,
    `<feComposite in="${inRef}" in2="${maskRef}" operator="out" ${reg} result="${p}_keep"/>`,
    `<feComposite in="${p}_upd" in2="${p}_keep" operator="over" ${reg} result="${outRef}"/>`,
  ];
}

export function evalPoisson14Js(u0, rhs, { width = 64, height = 64, vcycles = 1 } = {}) {
  const W = width, H = height, CW = W >> 1, CH = H >> 1;
  const d = rhs ?? new Int16Array(W * H);
  const rbgsHalf = (u, f, w, h, parity) => {
    const out = new Uint16Array(u);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        if (((x + y) & 1) !== parity) continue;
        const i = y * w + x;
        const avg = Math.floor((u[i - w] + u[i + w] + u[i - 1] + u[i + 1] + 2) / 4);
        out[i] = clamp(avg + f[i], 0, 16383);
      }
    }
    return out;
  };
  let u = new Uint16Array(u0);
  for (let c = 0; c < vcycles; c++) {
    u = rbgsHalf(rbgsHalf(u, d, W, H, 0), d, W, H, 1);
    const rFine = new Int16Array(W * H);
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        rFine[i] = Math.floor((u[i - W] + u[i + W] + u[i - 1] + u[i + 1] + 2) / 4) + d[i] - u[i];
      }
    }
    const rCoarse = new Int16Array(CW * CH);
    for (let cy = 1; cy < CH - 1; cy++) {
      for (let cx = 1; cx < CW - 1; cx++) {
        const x = cx * 2, y = cy * 2;
        rCoarse[cy * CW + cx] = rFine[y * W + x] + rFine[(y + 1) * W + (x + 1)];
      }
    }
    let e = new Uint16Array(CW * CH).fill(BIAS14);
    e = rbgsHalf(rbgsHalf(e, rCoarse, CW, CH, 0), rCoarse, CW, CH, 1);
    const uCorr = new Uint16Array(u);
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        uCorr[y * W + x] = clamp(u[y * W + x] + (e[(y >> 1) * CW + (x >> 1)] - BIAS14), 0, 16383);
      }
    }
    u = rbgsHalf(rbgsHalf(uCorr, d, W, H, 0), d, W, H, 1);
  }
  return u;
}

function buildPoisson14Ops({ W, H, CW, CH, R, RC, bp, dec, prol, rhsSrc, u0Src = null }) {
  const srcRef = u0Src ? 'u_in0' : 'SourceGraphic';
  return [
    ...(u0Src ? [`<feImage href="${u0Src}" xlink:href="${u0Src}" ${R} preserveAspectRatio="none" result="u_in0"/>`] : []),
    rhsSrc
      ? `<feImage href="${rhsSrc}" xlink:href="${rhsSrc}" ${R} preserveAspectRatio="none" result="d_rhs"/>`
      : `<feFlood flood-color="rgb(64,0,0)" flood-opacity="1" ${R} result="d_rhs"/>`,
    `<feImage href="${bp.bxUri}" xlink:href="${bp.bxUri}" ${R} preserveAspectRatio="none" result="bx"/>`,
    `<feImage href="${bp.byUri}" xlink:href="${bp.byUri}" ${R} preserveAspectRatio="none" result="by"/>`,
    `<feComposite in="bx" in2="by" operator="arithmetic" k1="2" k2="-1" k3="-1" k4="1" ${R} result="par_red"/>`,
    `<feComposite in="bx" in2="by" operator="arithmetic" k1="-2" k2="1" k3="1" k4="0" ${R} result="par_blk"/>`,
    `<feFlood flood-color="rgb(255,255,255)" flood-opacity="1" x="1" y="1" width="${W - 2}" height="${H - 2}" result="m_int"/>`,
    `<feComposite in="par_red" in2="m_int" operator="in" ${R} result="m_red"/>`,
    `<feComposite in="par_blk" in2="m_int" operator="in" ${R} result="m_blk"/>`,
    `<feFlood flood-color="rgb(255,255,255)" flood-opacity="1" x="1" y="1" width="${CW - 2}" height="${CH - 2}" result="m_cint"/>`,
    `<feComposite in="m_red" in2="m_cint" operator="in" ${RC} result="m_cred"/>`,
    `<feComposite in="m_blk" in2="m_cint" operator="in" ${RC} result="m_cblk"/>`,
    `<feFlood flood-color="rgb(64,0,0)" flood-opacity="1" ${RC} result="z_c"/>`,
    // Pre-smooth RBGS
    ...rbgsStepPrims('pr', srcRef, 'd_rhs', 'm_red', R, 'u_pr'),
    ...rbgsStepPrims('pb', 'u_pr', 'd_rhs', 'm_blk', R, 'u_pre'),
    // Residual + 2-tap Red-site restriction + 0-PNG decimation
    ...poissonCandPrims('rc', 'u_pre', 'd_rhs', R, 'r_cand'),
    `<feComponentTransfer in="u_pre" ${R} result="u_bar"><feFuncR type="discrete" tableValues="${LUT_COMP127}"/><feFuncG type="discrete" tableValues="${LUT_COMP128}"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer>`,
    ...biasedAdd14Prims('rs', 'r_cand', 'u_bar', R, 'r_raw'),
    `<feConvolveMatrix in="r_raw" order="3 3" targetX="1" targetY="1" kernelMatrix="1 0 0 0 1 0 0 0 0" divisor="1" edgeMode="duplicate" preserveAlpha="true" ${R} result="r_2c"/>`,
    `<feColorMatrix in="r_2c" type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 1 0 0 0  0 0 0 1 0" ${R} result="r_2m"/>`,
    `<feComponentTransfer in="r_2m" ${R} result="r_2t"><feFuncR type="identity"/><feFuncG type="discrete" tableValues="${LUT_MOD128}"/><feFuncB type="discrete" tableValues="${LUT_CARRY128}"/></feComponentTransfer>`,
    `<feColorMatrix in="r_2t" type="matrix" values="1 0 1 0 -0.25  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" ${R} result="r_2s"/>`,
    `<feImage href="${dec.dxUri}" xlink:href="${dec.dxUri}" ${R} preserveAspectRatio="none" result="d_x"/>`,
    `<feImage href="${dec.dyUri}" xlink:href="${dec.dyUri}" ${R} preserveAspectRatio="none" result="d_y"/>`,
    `<feComposite in="d_x" in2="d_y" operator="arithmetic" k1="0" k2="1" k3="1" k4="${ADD_GUARD}" ${R} result="d_map"/>`,
    `<feDisplacementMap in="r_2s" in2="d_map" scale="127.5" xChannelSelector="R" yChannelSelector="G" ${R} result="r_c"/>`,
    // Coarse RBGS solve
    `<feComposite in="r_c" in2="m_cred" operator="in" ${RC} result="ec0_in"/>`,
    `<feComposite in="ec0_in" in2="z_c" operator="over" ${RC} result="ec0"/>`,
    ...rbgsStepPrims('cb', 'ec0', 'r_c', 'm_cblk', RC, 'e_c'),
    // 2x prolongation + carry-coupled correction
    `<feOffset in="e_c" dx="${CW}" dy="${CH}" ${R} result="e_br"/>`,
    `<feImage href="${prol.pxUri}" xlink:href="${prol.pxUri}" ${R} preserveAspectRatio="none" result="p_x"/>`,
    `<feImage href="${prol.pyUri}" xlink:href="${prol.pyUri}" ${R} preserveAspectRatio="none" result="p_y"/>`,
    `<feComposite in="p_x" in2="p_y" operator="arithmetic" k1="0" k2="1" k3="1" k4="${ADD_GUARD}" ${R} result="p_map"/>`,
    `<feDisplacementMap in="e_br" in2="p_map" scale="127.5" xChannelSelector="R" yChannelSelector="G" ${R} result="pe"/>`,
    ...biasedAdd14Prims('pa', 'u_pre', 'pe', R, 'u_corr'),
    // Post-smooth RBGS
    ...rbgsStepPrims('qr', 'u_corr', 'd_rhs', 'm_red', R, 'u_qr'),
    ...rbgsStepPrims('qb', 'u_qr', 'd_rhs', 'm_blk', R, 'u_out'),
  ];
}

// Compile a zero-PNG single-tile (R_hi = V>>7, G_lo = V&127) 14-bit 2-level V-cycle Poisson/Laplace filter (153 prims).
// Applies cleanly to any W x H single-tile field (even W, H in 8..128) with zero [HI|LO] width doubling.
export function compilePoisson14({
  id = 'gamut-poisson14-filter',
  width = 64,
  height = 64,
  rhs = null,
  rhsUri = null,
  vcycles = 1,
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('compilePoisson14: invalid filter id');
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8 || width > 128 || height > 128 || (width & 1) || (height & 1)) {
    throw new RangeError('compilePoisson14: width and height must be even integers in 8..128');
  }
  if (!Number.isInteger(vcycles) || vcycles < 1 || vcycles > 8) {
    throw new RangeError('compilePoisson14: vcycles must be an integer in 1..8');
  }
  const W = width, H = height, CW = W >> 1, CH = H >> 1;
  const R = `x="0" y="0" width="${W}" height="${H}"`;
  const RC = `x="0" y="0" width="${CW}" height="${CH}"`;
  const bp = makeParityBitplanes(W, H);
  const dec = makeDecimateMaps(W, H);
  const prol = makeProlongateMaps(W, H);
  const rhsSrc = rhsUri ?? (rhs ? encodeField14Svg(rhs.map((d) => BIAS14 + d), W, H) : null);

  const ops = buildPoisson14Ops({ W, H, CW, CH, R, RC, bp, dec, prol, rhsSrc });
  const filterXml = `<filter id="${id}" filterUnits="userSpaceOnUse" ${R} color-interpolation-filters="sRGB">${ops.join('')}</filter>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="0" height="0" aria-hidden="true" style="position:absolute;width:0;height:0;pointer-events:none"><defs>${filterXml}</defs></svg>`;
  const filter = Array.from({ length: vcycles }, () => `url(#${id})`).join(' ');
  const css = `.${id}{width:${W}px;height:${H}px;filter:${filter};transform:translateZ(0)}`;
  const wrap = (innerHtml) => Array.from({ length: vcycles }).reduce(
    (acc) => `<div style="width:${W}px;height:${H}px;filter:url(#${id});contain:paint;transform:translateZ(0)">${acc}</div>`,
    innerHtml,
  );
  // Self-contained zero-PNG SVG document: feeds u0 through sRGB <feImage> (bypassing WebKit's LinearSRGB SourceGraphic dark-toe loss).
  const renderSvg = (u0ValuesOrUri) => {
    const u0Src = typeof u0ValuesOrUri === 'string' ? u0ValuesOrUri : encodeField14Svg(u0ValuesOrUri, W, H);
    const f0 = `<filter id="${id}" filterUnits="userSpaceOnUse" ${R} color-interpolation-filters="sRGB">${buildPoisson14Ops({ W, H, CW, CH, R, RC, bp, dec, prol, rhsSrc, u0Src }).join('')}</filter>`;
    const extra = vcycles > 1 ? `<filter id="${id}-n" filterUnits="userSpaceOnUse" ${R} color-interpolation-filters="sRGB">${ops.join('')}</filter>` : '';
    let body = `<rect width="${W}" height="${H}" fill="transparent" filter="url(#${id})"/>`;
    for (let c = 1; c < vcycles; c++) body = `<g filter="url(#${id}-n)">${body}</g>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges"><defs>${f0}${extra}</defs>${body}</svg>`;
  };
  return { id, width: W, height: H, vcycles, primitives: ops.length, svg, css, filter, wrap, renderSvg, bytes: svg.length };
}

// ---------------------------------------------------------------------------
// 2. Zero-PNG 3-Channel Hardware GPU Spatial CNN (Conv2D + Bias + ReLU + MaxPool)
// ---------------------------------------------------------------------------

export function evalSpatialCnnJs(pixels, width, height, { layers } = {}) {
  const list = layers ?? [{ order: [3, 3], kernel: [-1, -1, -1, -1, 8, -1, -1, -1, -1], divisor: 8, bias: 0.5, relu: true, poolRadius: 1 }];
  let cur = pixels.map((p) => [p[0], p[1], p[2]]);
  for (const layer of list) {
    const [kw, kh] = Array.isArray(layer.order) ? layer.order : [3, 3];
    const k = layer.kernel;
    const div = layer.divisor ?? (k.reduce((a, b) => a + b, 0) || 1);
    const bias = (layer.bias ?? 0.5) * 255;
    const tx = Math.floor(kw / 2), ty = Math.floor(kh / 2);
    const conv = Array.from({ length: width * height }, () => [0, 0, 0]);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let ky = 0; ky < kh; ky++) {
            const sy = clamp(y + ky - ty, 0, height - 1);
            for (let kx = 0; kx < kw; kx++) {
              const sx = clamp(x + kx - tx, 0, width - 1);
              sum += k[(kh - 1 - ky) * kw + (kw - 1 - kx)] * cur[sy * width + sx][c];
            }
          }
          conv[y * width + x][c] = clamp(sum / div + bias, 0, 255);
        }
      }
    }
    let act = conv;
    if (layer.relu !== false) {
      act = conv.map((px) => px.map((v) => clamp(2 * v - 255, 0, 255)));
    }
    const r = layer.poolRadius ?? 0;
    if (r > 0) {
      const pooled = Array.from({ length: width * height }, () => [0, 0, 0]);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          for (let c = 0; c < 3; c++) {
            let mx = 0;
            for (let dy = -r; dy <= r; dy++) {
              const sy = clamp(y + dy, 0, height - 1);
              for (let dx = -r; dx <= r; dx++) {
                const sx = clamp(x + dx, 0, width - 1);
                const v = act[sy * width + sx][c];
                if (v > mx) mx = v;
              }
            }
            pooled[y * width + x][c] = mx;
          }
        }
      }
      cur = pooled;
    } else {
      cur = act;
    }
  }
  return cur;
}

// Compile a zero-PNG 3-channel RGB Conv2D + hardware ReLU + spatial MaxPool SVG filter (3 prims/layer).
export function compileSpatialCnn({
  id = 'gamut-spatial-cnn-filter',
  layers = [{ order: [3, 3], kernel: [-1, -1, -1, -1, 8, -1, -1, -1, -1], divisor: 8, bias: 0.5, relu: true, poolRadius: 1 }],
  space = 'sRGB',
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('compileSpatialCnn: invalid filter id');
  if (!Array.isArray(layers) || !layers.length) throw new RangeError('compileSpatialCnn: layers must be a non-empty array');
  if (space !== 'sRGB' && space !== 'linearRGB') throw new RangeError('compileSpatialCnn: space must be sRGB or linearRGB');

  const ops = [];
  let prev = 'SourceGraphic';
  layers.forEach((layer, idx) => {
    const [kw, kh] = Array.isArray(layer.order) ? layer.order : [3, 3];
    if (!Array.isArray(layer.kernel) || layer.kernel.length !== kw * kh || kw * kh > 256) {
      throw new RangeError(`compileSpatialCnn: layer ${idx} kernel must have ${kw * kh} entries (<= 256)`);
    }
    const div = layer.divisor ?? (layer.kernel.reduce((a, b) => a + b, 0) || 1);
    const bias = layer.bias ?? 0.5;
    const convId = `c${idx}`;
    ops.push(`<feConvolveMatrix in="${prev}" order="${kw} ${kh}" kernelMatrix="${layer.kernel.join(' ')}" divisor="${div}" bias="${bias}" edgeMode="duplicate" preserveAlpha="true" result="${convId}"/>`);
    prev = convId;
    if (layer.relu !== false) {
      const reluId = `r${idx}`;
      ops.push(`<feComponentTransfer in="${prev}" result="${reluId}"><feFuncR type="linear" slope="2" intercept="-1"/><feFuncG type="linear" slope="2" intercept="-1"/><feFuncB type="linear" slope="2" intercept="-1"/><feFuncA type="identity"/></feComponentTransfer>`);
      prev = reluId;
    }
    const poolRadius = layer.poolRadius ?? 0;
    if (poolRadius > 0) {
      const poolId = `p${idx}`;
      ops.push(`<feMorphology in="${prev}" operator="dilate" radius="${poolRadius}" result="${poolId}"/>`);
      prev = poolId;
    }
  });

  const filterXml = `<filter id="${id}" filterUnits="objectBoundingBox" x="0" y="0" width="100%" height="100%" color-interpolation-filters="${space}">${ops.join('')}</filter>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute;width:0;height:0;pointer-events:none"><defs>${filterXml}</defs></svg>`;
  const filter = `url(#${id})`;
  const css = `.${id}{filter:${filter};transform:translateZ(0)}`;
  return { id, primitives: ops.length, svg, css, filter, bytes: svg.length };
}

// ---------------------------------------------------------------------------
// 3. Zero-PNG 1-Pass 2D 4x4 Walsh-Hadamard Spectral Shrinkage Denoiser
// ---------------------------------------------------------------------------

const B32 = 'x="0" y="0" width="32" height="32"';
const B128 = 'x="0" y="0" width="128" height="128"';

const bipMul = (in1, in2, box, result) =>
  `<feComposite in="${in1}" in2="${in2}" operator="arithmetic" k1="2" k2="-1" k3="-1" k4="1" ${box}${result ? ` result="${result}"` : ''}/>`;

function buildReduce4(inName, prefix, mode) {
  const k = mode === 'mean' ? '0.5' : '1';
  const prims = [];
  let prev = inName;
  for (let b = 0; b < 2; b++) {
    const d = 8 << b;
    prims.push(`<feOffset in="${prev}" dx="${d}" dy="0" ${B128} result="${prefix}sx${b}"/>`);
    prims.push(`<feComposite in="${prev}" in2="${prefix}sx${b}" operator="arithmetic" k1="0" k2="${k}" k3="${k}" k4="0" ${B128} result="${prefix}rx${b}"/>`);
    prev = `${prefix}rx${b}`;
  }
  for (let b = 0; b < 2; b++) {
    const d = 8 << b;
    prims.push(`<feOffset in="${prev}" dx="0" dy="${d}" ${B128} result="${prefix}sy${b}"/>`);
    prims.push(`<feComposite in="${prev}" in2="${prefix}sy${b}" operator="arithmetic" k1="0" k2="${k}" k3="${k}" k4="0" ${B128} result="${prefix}ry${b}"/>`);
    prev = `${prefix}ry${b}`;
  }
  return { prims, out: prev };
}

// Chain feComposite operator="over" (WebKit-safe on HTML <div> subregions, unlike <feMerge>).
function mergeOver(nodes, box, p, outName) {
  const ops = [];
  let acc = nodes[0];
  for (let i = 1; i < nodes.length; i++) {
    const res = i === nodes.length - 1 ? outName : `${p}m${i}`;
    ops.push(`<feComposite in="${nodes[i]}" in2="${acc}" operator="over" ${box}${res ? ` result="${res}"` : ''}/>`);
    acc = res;
  }
  return ops;
}

function buildPack16(inName, pfx, outName) {
  return [
    `<feOffset in="${inName}" dx="-24" dy="0" x="0" y="0" width="8" height="128" result="${pfx}c0"/>`,
    `<feOffset in="${inName}" dx="-48" dy="0" x="8" y="0" width="8" height="128" result="${pfx}c1"/>`,
    `<feOffset in="${inName}" dx="-72" dy="0" x="16" y="0" width="8" height="128" result="${pfx}c2"/>`,
    `<feOffset in="${inName}" dx="-96" dy="0" x="24" y="0" width="8" height="128" result="${pfx}c3"/>`,
    ...mergeOver([`${pfx}c0`, `${pfx}c1`, `${pfx}c2`, `${pfx}c3`], 'x="0" y="0" width="32" height="128"', `${pfx}x`, `${pfx}px`),
    `<feOffset in="${pfx}px" dx="0" dy="-24" x="0" y="0" width="32" height="8" result="${pfx}r0"/>`,
    `<feOffset in="${pfx}px" dx="0" dy="-48" x="0" y="8" width="32" height="8" result="${pfx}r1"/>`,
    `<feOffset in="${pfx}px" dx="0" dy="-72" x="0" y="16" width="32" height="8" result="${pfx}r2"/>`,
    `<feOffset in="${pfx}px" dx="0" dy="-96" x="0" y="24" width="32" height="8" result="${pfx}r3"/>`,
    ...mergeOver([`${pfx}r0`, `${pfx}r1`, `${pfx}r2`, `${pfx}r3`], B32, `${pfx}y`, outName),
  ];
}

// 1D 4-point Walsh-Hadamard basis matching the Rademacher planes:
//   W_0 = [+1,+1,+1,+1], W_1 = [+1,-1,+1,-1], W_2 = [+1,+1,-1,-1], W_3 = [+1,-1,-1,+1]
const W4 = [[1, 1, 1, 1], [1, -1, 1, -1], [1, 1, -1, -1], [1, -1, -1, 1]];

// Exact JS reference oracle for 4x4 2D Walsh-Hadamard forward -> hard-threshold -> inverse on a 4x4 cell block (0..255).
export function evalWhtDenoiseJs(block4x4, { threshold = 24 } = {}) {
  const spec = Array.from({ length: 4 }, () => new Array(4).fill(0));
  for (let v = 0; v < 4; v++) {
    for (let u = 0; u < 4; u++) {
      let acc = 0;
      for (let by = 0; by < 4; by++) {
        for (let bx = 0; bx < 4; bx++) {
          acc += (block4x4[by][bx] - 127.5) * W4[u][bx] * W4[v][by];
        }
      }
      const c = acc / 16;
      spec[v][u] = Math.abs(c) > threshold + 0.5 ? Math.round(c) : 0;
    }
  }
  const recon = Array.from({ length: 4 }, () => new Array(4).fill(0));
  for (let by = 0; by < 4; by++) {
    for (let bx = 0; bx < 4; bx++) {
      let acc = 128;
      for (let v = 0; v < 4; v++) {
        for (let u = 0; u < 4; u++) {
          acc += spec[v][u] * W4[u][bx] * W4[v][by];
        }
      }
      recon[by][bx] = clamp(Math.round(acc), 0, 255);
    }
  }
  return { spec, recon };
}

// Recursive-doubling tilers (0 <feTile>, 0 <feMerge> so HTML <div> filters work at arbitrary (x, y) offsets in WebKit too).
function tileRow32to128(inName, p, outName) {
  return [
    `<feOffset in="${inName}" dx="0" dy="32" x="0" y="32" width="128" height="32" result="${p}y1"/>`,
    `<feComposite in="${p}y1" in2="${inName}" operator="over" x="0" y="0" width="128" height="64" result="${p}h64"/>`,
    `<feOffset in="${p}h64" dx="0" dy="64" x="0" y="64" width="128" height="64" result="${p}y2"/>`,
    `<feComposite in="${p}y2" in2="${p}h64" operator="over" ${B128} result="${outName}"/>`,
  ];
}
function tileCol32to128(inName, p, outName) {
  return [
    `<feOffset in="${inName}" dx="32" dy="0" x="32" y="0" width="32" height="128" result="${p}x1"/>`,
    `<feComposite in="${p}x1" in2="${inName}" operator="over" x="0" y="0" width="64" height="128" result="${p}w64"/>`,
    `<feOffset in="${p}w64" dx="64" dy="0" x="64" y="0" width="64" height="128" result="${p}x2"/>`,
    `<feComposite in="${p}x2" in2="${p}w64" operator="over" ${B128} result="${outName}"/>`,
  ];
}
function tile32to128(inName, p, outName) {
  return [
    `<feOffset in="${inName}" dx="32" dy="0" x="32" y="0" width="32" height="32" result="${p}x1"/>`,
    `<feComposite in="${p}x1" in2="${inName}" operator="over" x="0" y="0" width="64" height="32" result="${p}w64"/>`,
    `<feOffset in="${p}w64" dx="64" dy="0" x="64" y="0" width="64" height="32" result="${p}x2"/>`,
    `<feComposite in="${p}x2" in2="${p}w64" operator="over" x="0" y="0" width="128" height="32" result="${p}row"/>`,
    ...tileRow32to128(`${p}row`, `${p}r`, outName),
  ];
}

// Zero-<feImage>, zero-<feTile>, zero-<feMerge> synthesis of all 16 2D 4x4 Walsh-Hadamard basis functions W_{u,v} into a 128x128 atlas.
function buildWhtAtlasPure() {
  return [
    `<feFlood ${B32} flood-color="rgb(255,255,255)" result="w00"/>`,
    `<feFlood x="0" y="0" width="8" height="32" flood-color="rgb(255,255,255)" result="rx0a"/>`,
    `<feFlood x="8" y="0" width="8" height="32" flood-color="rgb(0,0,0)" result="rx0b"/>`,
    `<feComposite in="rx0b" in2="rx0a" operator="over" x="0" y="0" width="16" height="32" result="rx0p"/>`,
    `<feOffset in="rx0p" dx="16" dy="0" x="16" y="0" width="16" height="32" result="rx0q"/>`,
    `<feComposite in="rx0q" in2="rx0p" operator="over" ${B32} result="rx0"/>`,
    `<feFlood x="0" y="0" width="16" height="32" flood-color="rgb(255,255,255)" result="rx1a"/>`,
    `<feFlood x="16" y="0" width="16" height="32" flood-color="rgb(0,0,0)" result="rx1b"/>`,
    `<feComposite in="rx1b" in2="rx1a" operator="over" ${B32} result="rx1"/>`,
    `<feFlood x="0" y="0" width="32" height="8" flood-color="rgb(255,255,255)" result="ry0a"/>`,
    `<feFlood x="0" y="8" width="32" height="8" flood-color="rgb(0,0,0)" result="ry0b"/>`,
    `<feComposite in="ry0b" in2="ry0a" operator="over" x="0" y="0" width="32" height="16" result="ry0p"/>`,
    `<feOffset in="ry0p" dx="0" dy="16" x="0" y="16" width="32" height="16" result="ry0q"/>`,
    `<feComposite in="ry0q" in2="ry0p" operator="over" ${B32} result="ry0"/>`,
    `<feFlood x="0" y="0" width="32" height="16" flood-color="rgb(255,255,255)" result="ry1a"/>`,
    `<feFlood x="0" y="16" width="32" height="16" flood-color="rgb(0,0,0)" result="ry1b"/>`,
    `<feComposite in="ry1b" in2="ry1a" operator="over" ${B32} result="ry1"/>`,
    bipMul('rx0', 'rx1', B32, 'hx3'),
    bipMul('ry0', 'ry1', B32, 'hy3'),
    `<feOffset in="rx0" dx="32" dy="0" x="32" y="0" width="32" height="32" result="rc1"/>`,
    `<feOffset in="rx1" dx="64" dy="0" x="64" y="0" width="32" height="32" result="rc2"/>`,
    `<feOffset in="hx3" dx="96" dy="0" x="96" y="0" width="32" height="32" result="rc3"/>`,
    ...mergeOver(['w00', 'rc1', 'rc2', 'rc3'], 'x="0" y="0" width="128" height="32"', 'rs', 'rowStrip'),
    ...tileRow32to128('rowStrip', 'mx', 'matX'),
    `<feOffset in="ry0" dx="0" dy="32" x="0" y="32" width="32" height="32" result="cc1"/>`,
    `<feOffset in="ry1" dx="0" dy="64" x="0" y="64" width="32" height="32" result="cc2"/>`,
    `<feOffset in="hy3" dx="0" dy="96" x="0" y="96" width="32" height="32" result="cc3"/>`,
    ...mergeOver(['w00', 'cc1', 'cc2', 'cc3'], 'x="0" y="0" width="32" height="128"', 'cs', 'colStrip'),
    ...tileCol32to128('colStrip', 'my', 'matY'),
    bipMul('matX', 'matY', B128, 'W_atlas'),
  ];
}

// Compile a 0-PNG, 0-<feImage>, 0-<feTile> 2-stage 2D 4x4 Walsh-Hadamard spectral hard-threshold denoiser for a 32x32 block.
// Split into forward+threshold (-fwd) and split-sign inverse (-inv) so Chrome OOP-R never hits diamond blowup,
// and wrapped in a 128x128 paint stage so WebKit keeps the full 128x128 WHT atlas at any (x, y) offset.
export function compileWhtDenoise({
  id = 'gamut-wht-denoise-filter',
  threshold = 24,
  mode = 'gray',
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('compileWhtDenoise: invalid filter id');
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 120) {
    throw new RangeError('compileWhtDenoise: threshold must be in 0..120');
  }
  if (mode !== 'gray' && mode !== 'luma') throw new RangeError('compileWhtDenoise: mode must be "gray" or "luma"');

  const hiCut = Math.floor(127.5 + threshold + 0.5);
  const loCut = Math.ceil(127.5 - threshold - 0.5);
  const lutPos = discrete256((i) => (i > hiCut ? Math.round(i - 127.5) : 0));
  const lutNeg = discrete256((i) => (i < loCut ? Math.round(127.5 - i) : 0));
  const lutCtr = discrete256((i) => ((i > hiCut || i < loCut) ? i : 128));
  const reconBias = Number((128.25 / 255).toFixed(6));
  const reconMatrix = `1 -1 0 0 ${reconBias}  1 -1 0 0 ${reconBias}  1 -1 0 0 ${reconBias}  0 0 0 1 0`;

  const fwdRed = buildReduce4('fwdProd', 'f', 'mean');
  const invRed = buildReduce4('invTerm', 'i', 'sum');
  const atlas = buildWhtAtlasPure();

  // Stage 1: Luma extract -> 2D WHT forward -> hard-threshold -> pack SpecRG into (0..32, 0..32)
  const fwdOps = [
    ...atlas,
    `<feColorMatrix in="SourceGraphic" ${B32} type="matrix" values="0.2126 0.7152 0.0722 0 0  0.2126 0.7152 0.0722 0 0  0.2126 0.7152 0.0722 0 0  0 0 0 0 1" result="S"/>`,
    ...tile32to128('S', 'st', 'S_tiled'),
    bipMul('S_tiled', 'W_atlas', B128, 'fwdProd'),
    ...fwdRed.prims,
    `<feComponentTransfer in="${fwdRed.out}" ${B128} result="threshRG">`
      + `<feFuncR type="discrete" tableValues="${lutPos}"/><feFuncG type="discrete" tableValues="${lutNeg}"/>`
      + `<feFuncB type="discrete" tableValues="${lutCtr}"/><feFuncA type="identity"/></feComponentTransfer>`,
    ...buildPack16('threshRG', 'sp', 'SpecRG'),
    ...(mode === 'luma'
      ? [
          `<feOffset in="SourceGraphic" dx="32" dy="0" x="32" y="0" width="32" height="32" result="origR"/>`,
          `<feMerge x="0" y="0" width="64" height="32"><feMergeNode in="SpecRG"/><feMergeNode in="origR"/></feMerge>`,
        ]
      : []),
  ];

  // Stage 2: Split-sign zero-bias inverse 2D WHT -> pack Recon into (0..32, 0..32)
  const invOps = [
    ...atlas,
    `<feOffset in="SourceGraphic" dx="0" dy="0" ${B32} result="SpecRG"/>`,
    ...tile32to128('SpecRG', 'sp', 'specTiled'),
    `<feColorMatrix in="W_atlas" ${B128} type="matrix" values="-1 0 0 0 1  0 -1 0 0 1  0 0 -1 0 1  0 0 0 1 0" result="W_inv"/>`,
    `<feComposite in="specTiled" in2="W_atlas" operator="arithmetic" k1="1" k2="0" k3="0" k4="0" ${B128} result="posHit"/>`,
    `<feComposite in="specTiled" in2="W_inv" operator="arithmetic" k1="1" k2="0" k3="0" k4="0" ${B128} result="negHit"/>`,
    `<feColorMatrix in="negHit" ${B128} type="matrix" values="0 1 0 0 0  1 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="negSwap"/>`,
    `<feComposite in="posHit" in2="negSwap" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" ${B128} result="invTerm"/>`,
    ...invRed.prims,
    `<feColorMatrix in="${invRed.out}" ${B128} type="matrix" values="${reconMatrix}" result="invRecon"/>`,
    ...buildPack16('invRecon', 'rc', 'Recon'),
    ...(mode === 'luma'
      ? [
          `<feOffset in="SourceGraphic" dx="-32" dy="0" ${B32} result="origL"/>`,
          `<feBlend in="Recon" in2="origL" mode="luminosity" ${B32}/>`,
        ]
      : []),
  ];

  const f1 = `<filter id="${id}-fwd" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">${fwdOps.join('')}</filter>`;
  const f2 = `<filter id="${id}-inv" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">${invOps.join('')}</filter>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute;width:0;height:0;pointer-events:none"><defs>${f1}${f2}</defs></svg>`;
  const filterIds = [`${id}-fwd`, `${id}-inv`];
  const filter = `url(#${id}-fwd) url(#${id}-inv)`;
  const css = `.${id}-crop{width:32px;height:32px}`
    + `.${id}-stage{width:128px;height:128px;contain:paint;transform:translateZ(0)}`
    + `.${id}-s1{filter:url(#${id}-fwd)}.${id}-s2{filter:url(#${id}-inv)}`;
  const wrap = (innerHtml) => `<div class="${id}-crop"><div class="${id}-stage ${id}-s2"><div class="${id}-stage ${id}-s1">${innerHtml}</div></div></div>`;
  const renderSvg = (srcMarkup) => `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" shape-rendering="crispEdges"><defs>${f1}${f2}</defs><g filter="url(#${id}-inv)"><g filter="url(#${id}-fwd)"><rect width="128" height="128" fill="transparent"/>${srcMarkup}</g></g></svg>`;
  return { id, filterIds, threshold, mode, primitives: fwdOps.length + invOps.length, svg, css, filter, wrap, renderSvg, bytes: svg.length };
}
