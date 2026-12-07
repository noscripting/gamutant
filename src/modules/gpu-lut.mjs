// Core-tech GPU & color-space LUT compilers for gamutant (zero external dependencies, pure Node ESM):
//   - compileGpuLut2d                 4-primitive coordinate-cancelled <feDisplacementMap> 2D pixel LUT(R, G)
//   - compileGpuLut3d                 5-primitive coordinate-cancelled <feDisplacementMap> 3D Hald LUT(R, G, B)
//   - compileGpuLut16Trilinear        14-primitive 16x16x16 (4,096-knot) 2-slice trilinear GPU 3D .cube LUT
//   - compileContinuousGamutGradient  zero-banding GPU OKLCh-to-sRGB continuous gamut-mapped gradient
//   - compileIccFeImageLut            0-primitive native CMS iCCP A2B0 mft2 Lab 3D-CLUT PNG inside SVG <feImage>
//   - compileColorHardwareOps         3-lane zero-pow() hardware cbrt / x^2.4 / x^(5/12) via native color-space hops
//   - compileOklabAddBus              1-level N-way signed OKLab weighted sum via animation-composition: add on `color`
//   - compileLinearCuspLut            corner-aligned paused linear() OkLCh sRGB gamut cusp LUT
//   - compileHwbSetSat                exact 1-mix hwb() + round(down, alpha) Compositing 1 SetSat identity
//   - compilePolarRotate              zero-trig oklab <-> oklch 2D vector rotation ALU
//   - compileShapeColorAdc            0-frame 0-@container guard-banded 4/5/6-bit shape-outside <color> -> <number> ADC
//   - compilePremulQuotient           1-mix full-f32 premultiplied color-mix() homomorphic quotient d_a / (d_a + d_b)
//   - compileLuminanceMaskSvg         3-engine SVG <mask mask-type="luminance"> Rec.709 RGB-to-alpha wrapper
//   - compileApcaSemigroupSimd        3-lane zero-pow() prophoto-rgb (x^(5/9)) + rational residual APCA exponent ALU
//   - compileBitplaneWalshCss         zero-SVG repeating-linear-gradient() binary bitplanes & 2D Walsh XOR checkerboard
// SPDX-License-Identifier: MIT
import { deflateSync } from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  if (data.length) data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const clampByte = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));

export function encodeRgbaPngUri(width, height, fillFn, extraChunks = []) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + stride);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = fillFn(x, y);
      const o = rowOff + 1 + x * 4;
      raw[o] = clampByte(r); raw[o + 1] = clampByte(g); raw[o + 2] = clampByte(b); raw[o + 3] = clampByte(a);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), ...extraChunks, pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function encodeRgbPngUri(width, height, pixels, extraChunks = []) {
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const off = y * (1 + width * 3);
    raw[off] = 0;
    for (let x = 0; x < width; x++) {
      const p = pixels[y * width + x];
      raw[off + 1 + x * 3] = clampByte(p[0]);
      raw[off + 2 + x * 3] = clampByte(p[1]);
      raw[off + 3 + x * 3] = clampByte(p[2]);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), ...extraChunks, pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

// ---------------------------------------------------------------------------
// 1. Coordinate-cancelled <feDisplacementMap> 2D & 3D GPU LUTs (0 LSB in 3/3)
// ---------------------------------------------------------------------------

// Zero-PNG procedural SVG linearGradient + mix-blend-mode: plus-lighter coordinate ramp (255 - 2*x, 255 - 2*y)
// at pixel centers (x + 0.5, y + 0.5) for any width/height <= 128 (0 LSB in all three engines).
export function makeProceduralRampUri(width, height) {
  if (width > 128 || height > 128) throw new RangeError(`gpu-lut: width/height must be <= 128 for exact 2x coordinate ramp, got ${width}x${height}`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="rx" x1="0.5" y1="0" x2="128" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="rgb(255,0,0)"/><stop offset="1" stop-color="rgb(0,0,0)"/></linearGradient><linearGradient id="gy" x1="0" y1="0.5" x2="0" y2="128" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="rgb(0,255,0)"/><stop offset="1" stop-color="rgb(0,0,0)"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#rx)"/><rect width="${width}" height="${height}" fill="url(#gy)" style="mix-blend-mode: plus-lighter"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}
const makeInvRampUri = makeProceduralRampUri;

export function evalGpuLut2dJs(rgb, { grid = 16, lutFn }) {
  const u = Math.min(grid - 1, Math.floor((clampByte(rgb[0]) / 256) * grid));
  const v = Math.min(grid - 1, Math.floor((clampByte(rgb[1]) / 256) * grid));
  return lutFn(u, v).slice(0, 3).map(clampByte);
}

export function compileGpuLut2d({
  id = 'gamut-lut2d-filter',
  width = 64,
  height = 64,
  grid = 16,
  lutFn,
  srcUri = null,
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('gpu-lut: expected a valid filter id');
  if (typeof lutFn !== 'function') throw new TypeError('gpu-lut: lutFn(u, v) is required');
  if (width % grid !== 0 || height % grid !== 0) throw new RangeError(`gpu-lut: width (${width}) and height (${height}) must be multiples of grid (${grid})`);
  const cellW = width / grid, cellH = height / grid;
  const rampUri = makeInvRampUri(width, height);
  const lutUri = encodeRgbaPngUri(width, height, (x, y) => {
    const out = lutFn(Math.floor(x / cellW), Math.floor(y / cellH));
    return [out[0], out[1], out[2], out[3] ?? 255];
  });
  const tabX = Array.from({ length: grid }, (_, u) => ((2 * (u * cellW + Math.floor(cellW / 2))) / 255).toFixed(6)).join(' ');
  const tabY = Array.from({ length: grid }, (_, v) => ((2 * (v * cellH + Math.floor(cellH / 2))) / 255).toFixed(6)).join(' ');

  const buildFilterXml = (inputUri = srcUri) => {
    const srcPrim = inputUri
      ? `<feImage href="${inputUri}" xlink:href="${inputUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="src"/>`
      : '';
    const srcIn = inputUri ? 'src' : 'SourceGraphic';
    return `<filter id="${id}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}" color-interpolation-filters="sRGB">`
      + srcPrim
      + `<feImage href="${rampUri}" xlink:href="${rampUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="ramp"/>`
      + `<feImage href="${lutUri}" xlink:href="${lutUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="lut"/>`
      + `<feComponentTransfer in="${srcIn}" result="q"><feFuncR type="discrete" tableValues="${tabX}"/><feFuncG type="discrete" tableValues="${tabY}"/><feFuncB type="discrete" tableValues="0"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`
      + `<feComposite in="q" in2="ramp" operator="arithmetic" k1="0" k2="0.5" k3="0.5" k4="0" result="disp"/>`
      + `<feDisplacementMap in="lut" in2="disp" scale="255" xChannelSelector="R" yChannelSelector="G"/>`
      + '</filter>';
  };
  const renderSvg = (inputUri = srcUri) => {
    const xml = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${buildFilterXml(inputUri)}</defs><rect width="${width}" height="${height}" fill="#000" filter="url(#${id})"/></svg>`;
    return `data:image/svg+xml;base64,${Buffer.from(xml).toString('base64')}`;
  };
  return { id, width, height, grid, rampUri, lutUri, filterXml: buildFilterXml(), renderSvg };
}

export function evalGpuLut3dJs(rgb, { grid = 4, lutFn }) {
  const ri = Math.min(grid - 1, Math.floor((clampByte(rgb[0]) / 256) * grid));
  const gi = Math.min(grid - 1, Math.floor((clampByte(rgb[1]) / 256) * grid));
  const bi = Math.min(grid - 1, Math.floor((clampByte(rgb[2]) / 256) * grid));
  return lutFn(ri, gi, bi).slice(0, 3).map(clampByte);
}

export function compileGpuLut3d({
  id = 'gamut-lut3d-filter',
  width = 64,
  height = 64,
  grid = 4,
  lutFn,
  srcUri = null,
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('gpu-lut: expected a valid filter id');
  if (typeof lutFn !== 'function') throw new TypeError('gpu-lut: lutFn(ri, gi, bi) is required');
  const tilesX = grid * grid;
  if (width % tilesX !== 0 || height % grid !== 0) {
    throw new RangeError(`gpu-lut: width (${width}) must be a multiple of grid^2 (${tilesX}) and height (${height}) of grid (${grid})`);
  }
  const cellW = width / tilesX, cellH = height / grid;
  const rampUri = makeInvRampUri(width, height);
  const lutUri = encodeRgbaPngUri(width, height, (x, y) => {
    const tx = Math.floor(x / cellW);
    const ri = tx % grid;
    const bi = Math.floor(tx / grid);
    const gi = Math.floor(y / cellH);
    const out = lutFn(ri, gi, bi);
    return [out[0], out[1], out[2], out[3] ?? 255];
  });
  const tabR = Array.from({ length: grid }, (_, r) => ((2 * (r * cellW + Math.floor(cellW / 2))) / 255).toFixed(6)).join(' ');
  const tabB = Array.from({ length: grid }, (_, b) => ((2 * (b * grid * cellW)) / 255).toFixed(6)).join(' ');
  const tabG = Array.from({ length: grid }, (_, g) => ((2 * (g * cellH + Math.floor(cellH / 2))) / 255).toFixed(6)).join(' ');

  const buildFilterXml = (inputUri = srcUri) => {
    const srcPrim = inputUri
      ? `<feImage href="${inputUri}" xlink:href="${inputUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="src"/>`
      : '';
    const srcIn = inputUri ? 'src' : 'SourceGraphic';
    return `<filter id="${id}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}" color-interpolation-filters="sRGB">`
      + srcPrim
      + `<feImage href="${rampUri}" xlink:href="${rampUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="ramp"/>`
      + `<feImage href="${lutUri}" xlink:href="${lutUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="lut"/>`
      + `<feComponentTransfer in="${srcIn}" result="q"><feFuncR type="discrete" tableValues="${tabR}"/><feFuncG type="discrete" tableValues="${tabG}"/><feFuncB type="discrete" tableValues="${tabB}"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`
      + `<feColorMatrix in="q" type="matrix" values="1 0 1 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 0 1" result="uv"/>`
      + `<feComposite in="uv" in2="ramp" operator="arithmetic" k1="0" k2="0.5" k3="0.5" k4="0" result="disp"/>`
      + `<feDisplacementMap in="lut" in2="disp" scale="255" xChannelSelector="R" yChannelSelector="G"/>`
      + '</filter>';
  };
  const renderSvg = (inputUri = srcUri) => {
    const xml = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${buildFilterXml(inputUri)}</defs><rect width="${width}" height="${height}" fill="#000" filter="url(#${id})"/></svg>`;
    return `data:image/svg+xml;base64,${Buffer.from(xml).toString('base64')}`;
  };
  return { id, width, height, grid, rampUri, lutUri, filterXml: buildFilterXml(), renderSvg };
}

// ---------------------------------------------------------------------------
// 1b. 14-primitive 16x16x16 (4,096-knot) 2-slice trilinear GPU 3D .cube LUT
// ---------------------------------------------------------------------------

const HALD16_TABLES = (() => {
  const b0x = [], b0y = [], b1x = [], b1y = [], fb = [], omfb = [];
  for (let b = 0; b < 256; b++) {
    const b0 = Math.min(14, Math.floor(b / 17)), b1 = b0 + 1, f = (b - 17 * b0) / 17;
    b0x.push(((64 * (b0 & 3)) / 255).toFixed(6));
    b0y.push(((64 * (b0 >> 2)) / 255).toFixed(6));
    b1x.push(((64 * (b1 & 3)) / 255).toFixed(6));
    b1y.push(((64 * (b1 >> 2)) / 255).toFixed(6));
    fb.push(f.toFixed(6));
    omfb.push((1 - f).toFixed(6));
  }
  return {
    b0x: b0x.join(' '), b0y: b0y.join(' '),
    b1x: b1x.join(' '), b1y: b1y.join(' '),
    fb: fb.join(' '), omfb: omfb.join(' '),
  };
})();

export function evalGpuLut16TrilinearJs(rgb, cube) {
  const G = 16;
  const rx = (clampByte(rgb[0]) / 255) * 15;
  const gx = (clampByte(rgb[1]) / 255) * 15;
  const bx = (clampByte(rgb[2]) / 255) * 15;
  const r0 = Math.min(14, Math.floor(rx)), g0 = Math.min(14, Math.floor(gx)), b0 = Math.min(14, Math.floor(bx));
  const fr = rx - r0, fg = gx - g0, fb = bx - b0;
  const at = (ri, gi, bi, c) => cube[((bi * G + gi) * G + ri) * 3 + c];
  return [0, 1, 2].map((c) => {
    const c00 = at(r0, g0, b0, c) * (1 - fr) + at(r0 + 1, g0, b0, c) * fr;
    const c10 = at(r0, g0 + 1, b0, c) * (1 - fr) + at(r0 + 1, g0 + 1, b0, c) * fr;
    const c01 = at(r0, g0, b0 + 1, c) * (1 - fr) + at(r0 + 1, g0, b0 + 1, c) * fr;
    const c11 = at(r0, g0 + 1, b0 + 1, c) * (1 - fr) + at(r0 + 1, g0 + 1, b0 + 1, c) * fr;
    return (c00 * (1 - fg) + c10 * fg) * (1 - fb) + (c01 * (1 - fg) + c11 * fg) * fb;
  });
}

export function compileGpuLut16Trilinear({
  id = 'gamut-lut16-filter',
  lutFn = null,
  cube = null,
  srcUri = null,
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('gpu-lut: expected a valid filter id');
  const W = 128, H = 128, G = 16;
  let table;
  if (cube) {
    if (cube.length !== G * G * G * 3) throw new RangeError(`gpu-lut: cube length must be ${G * G * G * 3}, got ${cube.length}`);
    table = Float32Array.from(cube);
  } else if (typeof lutFn === 'function') {
    table = new Float32Array(G * G * G * 3);
    for (let bi = 0; bi < G; bi++) {
      for (let gi = 0; gi < G; gi++) {
        for (let ri = 0; ri < G; ri++) {
          const out = lutFn(ri / 15, gi / 15, bi / 15);
          const idx = ((bi * G + gi) * G + ri) * 3;
          table[idx] = out[0]; table[idx + 1] = out[1]; table[idx + 2] = out[2];
        }
      }
    }
  } else {
    throw new TypeError('gpu-lut: lutFn(r01, g01, b01) or 16x16x16 cube is required');
  }

  const rampUri = makeInvRampUri(W, H);
  const lutUri = encodeRgbaPngUri(W, H, (x, y) => {
    const bi = ((y >> 5) << 2) | (x >> 5);
    const u = Math.max(0, Math.min(1, ((x & 31) - 1) / 30));
    const v = Math.max(0, Math.min(1, ((y & 31) - 1) / 30));
    return [...evalGpuLut16TrilinearJs([u * 255, v * 255, (bi / 15) * 255], table), 255];
  });

  const buildFilterXml = (inputUri = srcUri) => {
    const srcPrim = inputUri
      ? `<feImage href="${inputUri}" xlink:href="${inputUri}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="none" result="src"/>`
      : '';
    const srcIn = inputUri ? 'src' : 'SourceGraphic';
    return `<filter id="${id}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}" color-interpolation-filters="sRGB">`
      + srcPrim
      + `<feImage href="${rampUri}" xlink:href="${rampUri}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="none" result="ramp"/>`
      + `<feImage href="${lutUri}" xlink:href="${lutUri}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="none" result="lut"/>`
      + `<feComponentTransfer in="${srcIn}" result="rg"><feFuncR type="linear" slope="${(60 / 255).toFixed(7)}" intercept="${(2 / 255).toFixed(7)}"/><feFuncG type="linear" slope="${(60 / 255).toFixed(7)}" intercept="${(2 / 255).toFixed(7)}"/><feFuncB type="linear" slope="0" intercept="0"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`
      + `<feColorMatrix in="${srcIn}" type="matrix" values="0 0 1 0 0  0 0 1 0 0  0 0 1 0 0  0 0 0 0 1" result="bdup"/>`
      + `<feComponentTransfer in="bdup" result="b0off"><feFuncR type="discrete" tableValues="${HALD16_TABLES.b0x}"/><feFuncG type="discrete" tableValues="${HALD16_TABLES.b0y}"/><feFuncB type="discrete" tableValues="0"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`
      + `<feComposite in="rg" in2="b0off" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="uv0"/>`
      + `<feComposite in="uv0" in2="ramp" operator="arithmetic" k1="0" k2="0.5" k3="0.5" k4="0" result="disp0"/>`
      + `<feDisplacementMap in="lut" in2="disp0" scale="255" xChannelSelector="R" yChannelSelector="G" result="s0"/>`
      + `<feComponentTransfer in="bdup" result="b1off"><feFuncR type="discrete" tableValues="${HALD16_TABLES.b1x}"/><feFuncG type="discrete" tableValues="${HALD16_TABLES.b1y}"/><feFuncB type="discrete" tableValues="0"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`
      + `<feComposite in="rg" in2="b1off" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="uv1"/>`
      + `<feComposite in="uv1" in2="ramp" operator="arithmetic" k1="0" k2="0.5" k3="0.5" k4="0" result="disp1"/>`
      + `<feDisplacementMap in="lut" in2="disp1" scale="255" xChannelSelector="R" yChannelSelector="G" result="s1"/>`
      + `<feComponentTransfer in="bdup" result="w1"><feFuncR type="discrete" tableValues="${HALD16_TABLES.fb}"/><feFuncG type="discrete" tableValues="${HALD16_TABLES.fb}"/><feFuncB type="discrete" tableValues="${HALD16_TABLES.fb}"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`
      + `<feComponentTransfer in="bdup" result="w0"><feFuncR type="discrete" tableValues="${HALD16_TABLES.omfb}"/><feFuncG type="discrete" tableValues="${HALD16_TABLES.omfb}"/><feFuncB type="discrete" tableValues="${HALD16_TABLES.omfb}"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`
      + `<feComposite in="s0" in2="w0" operator="arithmetic" k1="1" k2="0" k3="0" k4="0" result="p0"/>`
      + `<feComposite in="s1" in2="w1" operator="arithmetic" k1="1" k2="0" k3="0" k4="0" result="p1"/>`
      + `<feComposite in="p0" in2="p1" operator="arithmetic" k1="0" k2="1" k3="1" k4="0"/>`
      + '</filter>';
  };
  const renderSvg = (inputUri = srcUri) => {
    const xml = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs>${buildFilterXml(inputUri)}</defs><rect width="${W}" height="${H}" fill="#000" filter="url(#${id})"/></svg>`;
    return `data:image/svg+xml;base64,${Buffer.from(xml).toString('base64')}`;
  };
  return { id, width: W, height: H, grid: G, primitives: 14, cube: table, rampUri, lutUri, filterXml: buildFilterXml(), renderSvg };
}

// ---------------------------------------------------------------------------
// 2. Native Browser CMS iCCP A2B0 mft2 Lab 3D-CLUT PNG inside SVG <feImage>
// ---------------------------------------------------------------------------

const srgbToLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const clamp16 = (x) => Math.max(0, Math.min(65535, Math.round(x)));

function encodeLab16(r, g, b) {
  const lr = srgbToLin(r), lg = srgbToLin(g), lb = srgbToLin(b);
  const X = 0.436065674 * lr + 0.385147095 * lg + 0.143066406 * lb;
  const Y = 0.222488403 * lr + 0.716873169 * lg + 0.060607910 * lb;
  const Z = 0.013916016 * lr + 0.097076416 * lg + 0.714096069 * lb;
  const f = (t) => (t > 0.008856451679 ? Math.cbrt(t) : 7.787037037 * t + 16 / 116);
  const fx = f(X / 0.9642), fy = f(Y), fz = f(Z / 0.8249);
  const L = 116 * fy - 16, a = 500 * (fx - fy), bv = 200 * (fy - fz);
  return [clamp16((L / 100) * 65280), clamp16((a + 128) * 256), clamp16((bv + 128) * 256)];
}

export function buildIccLabClut(grid, lutFn, { description = 'gamutant-clut' } = {}) {
  const inCh = 3, outCh = 3, tblEntries = 16;
  const descStr = Buffer.from(description + '\0', 'ascii');
  const descTag = Buffer.alloc(12 + descStr.length + 78);
  descTag.write('desc', 0, 4, 'ascii');
  descTag.writeUInt32BE(descStr.length, 8);
  descStr.copy(descTag, 12);
  const cprtStr = Buffer.from('CC0\0', 'ascii');
  const cprtTag = Buffer.alloc(8 + cprtStr.length);
  cprtTag.write('text', 0, 4, 'ascii');
  cprtStr.copy(cprtTag, 8);
  const wtptTag = Buffer.alloc(20);
  wtptTag.write('XYZ ', 0, 4, 'ascii');
  wtptTag.writeUInt32BE(0x0000f6d6, 8);
  wtptTag.writeUInt32BE(0x00010000, 12);
  wtptTag.writeUInt32BE(0x0000d32d, 16);

  const mftLen = 52 + inCh * tblEntries * 2 + (grid ** 3) * outCh * 2 + outCh * tblEntries * 2;
  const mftTag = Buffer.alloc(mftLen);
  mftTag.write('mft2', 0, 4, 'ascii');
  mftTag[8] = inCh; mftTag[9] = outCh; mftTag[10] = grid;
  mftTag.writeUInt32BE(0x00010000, 12);
  mftTag.writeUInt32BE(0x00010000, 28);
  mftTag.writeUInt32BE(0x00010000, 44);
  mftTag.writeUInt16BE(tblEntries, 48);
  mftTag.writeUInt16BE(tblEntries, 50);
  let pos = 52;
  for (let ch = 0; ch < inCh; ch++) for (let i = 0; i < tblEntries; i++) { mftTag.writeUInt16BE(i * 4369, pos); pos += 2; }
  const d = grid - 1;
  for (let ir = 0; ir < grid; ir++) {
    for (let ig = 0; ig < grid; ig++) {
      for (let ib = 0; ib < grid; ib++) {
        const [L, a, b] = encodeLab16(...lutFn(ir / d, ig / d, ib / d));
        mftTag.writeUInt16BE(L, pos); mftTag.writeUInt16BE(a, pos + 2); mftTag.writeUInt16BE(b, pos + 4);
        pos += 6;
      }
    }
  }
  for (let ch = 0; ch < outCh; ch++) for (let i = 0; i < tblEntries; i++) { mftTag.writeUInt16BE(i * 4369, pos); pos += 2; }

  const tags = [['desc', descTag], ['cprt', cprtTag], ['wtpt', wtptTag], ['A2B0', mftTag]];
  const pad4 = (n) => (n + 3) & ~3;
  let offset = 128 + 4 + tags.length * 12;
  const entries = tags.map(([sig, buf]) => { const start = offset; offset += pad4(buf.length); return { sig, buf, start }; });
  const out = Buffer.alloc(offset);
  out.writeUInt32BE(offset, 0);
  out.writeUInt32BE(0x02400000, 8);
  out.write('scnr', 12, 4, 'ascii');
  out.write('RGB ', 16, 4, 'ascii');
  out.write('Lab ', 20, 4, 'ascii');
  out.writeUInt16BE(2026, 24); out.writeUInt16BE(12, 26); out.writeUInt16BE(5, 28);
  out.write('acsp', 36, 4, 'ascii');
  out.writeUInt32BE(0, 64);
  out.writeUInt32BE(0x0000f6d6, 68); out.writeUInt32BE(0x00010000, 72); out.writeUInt32BE(0x0000d32d, 76);
  out.writeUInt32BE(entries.length, 128);
  entries.forEach((e, i) => {
    const t = 132 + i * 12;
    out.write(e.sig, t, 4, 'ascii');
    out.writeUInt32BE(e.start, t + 4);
    out.writeUInt32BE(e.buf.length, t + 8);
    e.buf.copy(out, e.start);
  });
  return out;
}

export function compileIccFeImageLut({
  id = 'gamut-icc-clut-filter',
  width = 4,
  height = 1,
  grid = 5,
  lutFn,
  pixels,
  matrix = null,
  space = 'sRGB',
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('gpu-lut: expected a valid filter id');
  if (typeof lutFn !== 'function') throw new TypeError('gpu-lut: lutFn(r, g, b) is required');
  if (!Array.isArray(pixels) || pixels.length !== width * height) throw new RangeError('gpu-lut: pixels length must equal width * height');
  const icc = buildIccLabClut(grid, lutFn);
  const iccp = pngChunk('iCCP', Buffer.concat([Buffer.from('clut\0\0', 'ascii'), deflateSync(icc)]));
  const pngUri = encodeRgbPngUri(width, height, pixels, [iccp]);
  const mat = matrix ? `<feColorMatrix in="img" type="matrix" values="${Array.isArray(matrix) ? matrix.join(' ') : matrix}"/>` : '';
  const filterXml = `<filter id="${id}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}" color-interpolation-filters="${space}">`
    + `<feImage href="${pngUri}" xlink:href="${pngUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="img"/>`
    + mat + '</filter>';
  const svgXml = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${filterXml}</defs><rect width="${width}" height="${height}" fill="#000" filter="url(#${id})"/></svg>`;
  return { id, icc, pngUri, filterXml, svgUri: `data:image/svg+xml;base64,${Buffer.from(svgXml).toString('base64')}` };
}

// ---------------------------------------------------------------------------
// 3. Zero-pow() 3-lane color-space hardware cbrt / x^2.4 / x^(5/12)
// ---------------------------------------------------------------------------

function inv3(M) {
  const [[a, b, c], [d, e, f], [g, h, i]] = M;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const D = -(b * i - c * h), E = a * i - c * g, F = -(a * h - b * g);
  const G = b * f - c * e, H = -(a * f - c * d), I = a * e - b * d;
  const det = a * A + b * B + c * C;
  return [[A / det, D / det, G / det], [B / det, E / det, H / det], [C / det, F / det, I / det]];
}
const M1 = [
  [0.8190224379967030, 0.3619062600528904, -0.1288737815209879],
  [0.0329836539323885, 0.9292868615863434,  0.0361446663506424],
  [0.0481771893596242, 0.2642395317527308,  0.6335478284694309],
];
const M2 = [
  [0.2104542683093140,  0.7936177747023054, -0.0040720430116193],
  [1.9779985324311684, -2.4285922420485799,  0.4505937096174110],
  [0.0259040424655478,  0.7827717124575296, -0.8086757549230774],
];
const M1_INV = inv3(M1);
const M2_INV = inv3(M2);
const A98_TO_XYZ65 = [
  [0.5766690429101305, 0.1855582379065463, 0.1882286462349947],
  [0.29734497525053605, 0.6273635662554661, 0.07529145849399788],
  [0.02703136138641234, 0.07068885253582723, 0.9913375368376388],
];
const XYZ65_TO_A98 = inv3(A98_TO_XYZ65);
const XYZ50_TO_PP = [
  [1.3457868816471583, -0.25557208737979464, -0.05110186497554526],
  [-0.5446307051249019, 1.5082477428451468, 0.02052744743642139],
  [0, 0, 1.2119675456389452],
];
const XYZ65_TO_PP = [
  [1.4031904633774983, -0.22301514479051648, -0.10160668507413796],
  [-0.5262384021633069, 1.4816319629234642, 0.01701879027252685],
  [-0.011202265286221482, 0.018246403479620983, 0.9112472274915048],
];
const mul3 = (a, b) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j]));
const M_POW06 = mul3(M1_INV, XYZ65_TO_PP);
const REC2020_TO_XYZ65 = [
  [0.6369580483012914, 0.14461690358620832, 0.1688809751641721],
  [0.2627002120112671, 0.6779980715188708,  0.05930171646986196],
  [0.000000000000000,  0.028072693049087428, 1.060985057710791],
];
const XYZ65_TO_REC2020 = inv3(REC2020_TO_XYZ65);
const REC2020_ALPHA = 1.09929682680944;
const linRow = (row, ks) => `calc(${row.map((c, i) => `${c.toFixed(9)} * ${ks[i]}`).join(' + ')})`;

let hct42Fit;
function getHct42Fit() {
  if (hct42Fit) return hct42Fit;
  let best = { err: Infinity, a: 1, b: 0, c: 1 };
  const xs = Array.from({ length: 240 }, (_, i) => 0.0001 + 0.9999 * ((i / 239) ** 2));
  const base = 256 / 563;
  for (let c = 0.005; c <= 1.5; c += 0.005) {
    let s00 = 0, s01 = 0, s11 = 0, t0 = 0, t1 = 0;
    for (const x of xs) {
      const u = x ** base, f0 = (u * u) / (u + c), f1 = u / (u + c), y = x ** 0.42;
      s00 += f0 * f0; s01 += f0 * f1; s11 += f1 * f1; t0 += f0 * y; t1 += f1 * y;
    }
    const det = s00 * s11 - s01 * s01;
    const a = (s11 * t0 - s01 * t1) / det, b = (s00 * t1 - s01 * t0) / det;
    let err = 0;
    for (const x of xs) { const u = x ** base; err = Math.max(err, Math.abs(u * ((a * u + b) / (u + c)) - x ** 0.42)); }
    if (err < best.err) best = { err, a, b, c };
  }
  return (hct42Fit = best);
}

export function evalColorHardwareOpJs(vec3, mode = 'cbrt') {
  if (mode === 'cbrt') return vec3.map((x) => Math.cbrt(x));
  if (mode === 'pow24') return vec3.map((x) => x ** 2.4);
  if (mode === 'pow512') return vec3.map((x) => x ** (5 / 12));
  if (mode === 'a98Enc') return vec3.map((x) => x ** (256 / 563));
  if (mode === 'a98Dec') return vec3.map((x) => x ** (563 / 256));
  if (mode === 'rec45') return vec3.map((x) => x ** 0.45);
  if (mode === 'hct42') return vec3.map((x) => x ** 0.42);
  if (mode === 'pow18') return vec3.map((x) => x ** 1.8);
  if (mode === 'pow222') return vec3.map((x) => x ** (1 / 0.45));
  if (mode === 'pow06') return vec3.map((x) => x ** 0.6);
  if (mode === 'cube') return vec3.map((x) => x ** 3);
  if (mode === 'hslArgmax') {
    const [r, g, b] = vec3;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const h = d === 0 ? 0 : (((mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60) % 360 + 360) % 360;
    return [h / 100, h / 100, h / 100];
  }
  if (mode === 'bradfordD65D50') {
    const M = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
    return M.map((row) => row[0] * vec3[0] + row[1] * vec3[1] + row[2] * vec3[2]);
  }
  throw new RangeError(`gpu-lut: unknown mode ${mode}`);
}

export function compileColorHardwareOps({
  selector = '.gamut-hw-op',
  inputProp = '--gamut-hw-in',
  outputProp = 'color',
  mode = 'cbrt',
  trueVec = [1, 0, 0],
  falseVec = [0, 0, 1],
} = {}) {
  const preXyz65 = (M) => `color(from var(${inputProp}) xyz-d65 ${linRow(M[0], ['x', 'y', 'z'])} ${linRow(M[1], ['x', 'y', 'z'])} ${linRow(M[2], ['x', 'y', 'z'])})`;
  if (mode === 'cbrt') {
    return `${selector} { --gamut--hw-xyz: ${preXyz65(M1_INV)}; --gamut--hw-ok: oklab(from var(--gamut--hw-xyz) l a b); ${outputProp}: oklab(from var(--gamut--hw-ok) ${linRow(M2_INV[0], ['l', 'a', 'b'])} ${linRow(M2_INV[1], ['l', 'a', 'b'])} ${linRow(M2_INV[2], ['l', 'a', 'b'])}); }`;
  }
  if (mode === 'pow24') {
    return `${selector} { --gamut--hw-enc: color(from var(${inputProp}) srgb calc(1.055 * r - 0.055) calc(1.055 * g - 0.055) calc(1.055 * b - 0.055)); ${outputProp}: color(from var(--gamut--hw-enc) srgb-linear r g b); }`;
  }
  if (mode === 'pow512') {
    return `${selector} { --gamut--hw-dt: color(from color(from var(${inputProp}) xyz-d65 x y z) srgb r g b); ${outputProp}: color(from var(--gamut--hw-dt) srgb calc((r + 0.055) / 1.055) calc((g + 0.055) / 1.055) calc((b + 0.055) / 1.055)); }`;
  }
  if (mode === 'a98Enc') {
    return `${selector} { ${outputProp}: color(from ${preXyz65(A98_TO_XYZ65)} a98-rgb r g b); }`;
  }
  if (mode === 'a98Dec') {
    return `${selector} { --gamut--hw-xyz: color(from var(${inputProp}) xyz-d65 x y z); ${outputProp}: color(from var(--gamut--hw-xyz) xyz-d65 ${linRow(XYZ65_TO_A98[0], ['x', 'y', 'z'])} ${linRow(XYZ65_TO_A98[1], ['x', 'y', 'z'])} ${linRow(XYZ65_TO_A98[2], ['x', 'y', 'z'])}); }`;
  }
  if (mode === 'rec45') {
    const off = (REC2020_ALPHA - 1).toFixed(9);
    const al = REC2020_ALPHA.toFixed(9);
    return `${selector} { --gamut--hw-rec: color(from ${preXyz65(REC2020_TO_XYZ65)} rec2020 r g b); ${outputProp}: color(from var(--gamut--hw-rec) rec2020 calc((r + ${off}) / ${al}) calc((g + ${off}) / ${al}) calc((b + ${off}) / ${al})); }`;
  }
  if (mode === 'hct42') {
    const f = getHct42Fit();
    const rat = (ch) => `calc(${ch} * (${f.a.toFixed(7)} * ${ch} + ${f.b.toFixed(7)}) / (${ch} + ${f.c.toFixed(7)}))`;
    return `${selector} { --gamut--hw-a98: color(from ${preXyz65(A98_TO_XYZ65)} a98-rgb r g b); ${outputProp}: color(from var(--gamut--hw-a98) a98-rgb ${rat('r')} ${rat('g')} ${rat('b')}); }`;
  }
  if (mode === 'pow18') {
    return `${selector} { --gamut--hw-x50: color(from var(${inputProp}) xyz-d50 x y z); ${outputProp}: color(from var(--gamut--hw-x50) xyz-d50 ${linRow(XYZ50_TO_PP[0], ['x', 'y', 'z'])} ${linRow(XYZ50_TO_PP[1], ['x', 'y', 'z'])} ${linRow(XYZ50_TO_PP[2], ['x', 'y', 'z'])}); }`;
  }
  if (mode === 'pow222') {
    const off = (REC2020_ALPHA - 1).toFixed(9);
    const al = REC2020_ALPHA.toFixed(9);
    return `${selector} { --gamut--hw-rc: color(from var(${inputProp}) rec2020 calc(${al} * r - ${off}) calc(${al} * g - ${off}) calc(${al} * b - ${off})); --gamut--hw-x65: color(from var(--gamut--hw-rc) xyz-d65 x y z); ${outputProp}: color(from var(--gamut--hw-x65) xyz-d65 ${linRow(XYZ65_TO_REC2020[0], ['x', 'y', 'z'])} ${linRow(XYZ65_TO_REC2020[1], ['x', 'y', 'z'])} ${linRow(XYZ65_TO_REC2020[2], ['x', 'y', 'z'])}); }`;
  }
  if (mode === 'pow06') {
    return `${selector} { --gamut--hw-x65: color(from var(${inputProp}) xyz-d65 x y z); --gamut--hw-lms: color(from var(--gamut--hw-x65) xyz-d65 ${linRow(M_POW06[0], ['x', 'y', 'z'])} ${linRow(M_POW06[1], ['x', 'y', 'z'])} ${linRow(M_POW06[2], ['x', 'y', 'z'])}); --gamut--hw-ok: oklab(from var(--gamut--hw-lms) l a b); ${outputProp}: oklab(from var(--gamut--hw-ok) ${linRow(M2_INV[0], ['l', 'a', 'b'])} ${linRow(M2_INV[1], ['l', 'a', 'b'])} ${linRow(M2_INV[2], ['l', 'a', 'b'])}); }`;
  }
  if (mode === 'cube') {
    return `${selector} { --gamut--hw-ok: oklab(from var(${inputProp}) ${linRow(M2[0], ['l', 'a', 'b'])} ${linRow(M2[1], ['l', 'a', 'b'])} ${linRow(M2[2], ['l', 'a', 'b'])}); --gamut--hw-x65: color(from var(--gamut--hw-ok) xyz-d65 x y z); ${outputProp}: color(from var(--gamut--hw-x65) xyz-d65 ${linRow(M1[0], ['x', 'y', 'z'])} ${linRow(M1[1], ['x', 'y', 'z'])} ${linRow(M1[2], ['x', 'y', 'z'])}); }`;
  }

  if (mode === 'hslArgmax') {
    return `${selector} { ${outputProp}: hsl(from var(${inputProp}) 0 0 h); }`;
  }
  // Zero-calc() 1-hop D65 -> D50 Bradford 3x3 chromatic adaptation matvec.
  if (mode === 'bradfordD65D50') {
    return `${selector} { ${outputProp}: color(from var(${inputProp}) xyz-d50 x y z); }`;
  }
  // Zero-calc() zero-sign() zero-@property 3-vector binary mux via contrast-color() + complement alpha-gated color-mix()

  if (mode === 'contrastMux') {
    const a = trueVec.join(' '), b = falseVec.join(' ');
    return `${selector} { ${outputProp}: color(from color-mix(in srgb-linear, color(from contrast-color(var(${inputProp})) srgb-linear ${a} / r), color(from contrast-color(contrast-color(var(${inputProp}))) srgb-linear ${b} / r)) srgb-linear r g b / 1); }`;
  }
  throw new RangeError(`gpu-lut: unknown mode ${mode}`);
}

// ---------------------------------------------------------------------------
// 4. 1-level N-way signed OKLab weighted / live bilinear vector bus via animation-composition: add
// ---------------------------------------------------------------------------

export function evalOklabAddBusJs(terms) {
  let L = 0, a = 0, b = 0;
  for (const { color, weight } of terms) {
    L += weight * color[0];
    a += weight * color[1];
    b += weight * color[2];
  }
  return [L, a, b];
}

export function compileOklabAddBus({
  selector = '.gamut-oklab-bus',
  childSelector = '.gamut-oklab-bus > span',
  terms,
  prefix = 'gamut-okb',
} = {}) {
  if (!Array.isArray(terms) || !terms.length) throw new RangeError('gpu-lut: terms must be a non-empty array');
  const kfs = terms.map(({ color, colorProp }, i) => {
    const target = colorProp
      ? (color ? `var(${colorProp}, oklab(${color[0]} ${color[1]} ${color[2]}))` : `var(${colorProp})`)
      : `oklab(${color[0]} ${color[1]} ${color[2]})`;
    return `@keyframes ${prefix}-${i} { from { color: oklab(0 0 0); } to { color: ${target}; } }`;
  });
  const names = terms.map((_, i) => `${prefix}-${i}`).join(', ');
  const durs = terms.map(() => '1s').join(', ');
  const eases = terms.map(() => 'linear').join(', ');
  const delays = terms.map(({ weightProp, weight }) => (weightProp ? `calc(-1s * var(${weightProp}, ${weight ?? 0}))` : `${-weight}s`)).join(', ');
  return [
    ...kfs,
    `${selector} { color: oklab(0 0 0); animation-name: ${names}; animation-duration: ${durs}; animation-timing-function: ${eases}; animation-delay: ${delays}; animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    `${childSelector} { background-color: oklab(from currentcolor l a b); }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 5. Corner-aligned paused linear() OkLCh sRGB gamut cusp LUT
// ---------------------------------------------------------------------------

const SRGB_TO_LMS = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
function srgbLinToOklab(r, g, b) {
  const l = Math.cbrt(SRGB_TO_LMS[0][0] * r + SRGB_TO_LMS[0][1] * g + SRGB_TO_LMS[0][2] * b);
  const m = Math.cbrt(SRGB_TO_LMS[1][0] * r + SRGB_TO_LMS[1][1] * g + SRGB_TO_LMS[1][2] * b);
  const s = Math.cbrt(SRGB_TO_LMS[2][0] * r + SRGB_TO_LMS[2][1] * g + SRGB_TO_LMS[2][2] * b);
  return [
    M2[0][0] * l + M2[0][1] * m + M2[0][2] * s,
    M2[1][0] * l + M2[1][1] * m + M2[1][2] * s,
    M2[2][0] * l + M2[2][1] * m + M2[2][2] * s,
  ];
}
const CUBE_EDGES = [
  [[1, 0, 0], [1, 1, 0]], [[1, 1, 0], [0, 1, 0]], [[0, 1, 0], [0, 1, 1]],
  [[0, 1, 1], [0, 0, 1]], [[0, 0, 1], [1, 0, 1]], [[1, 0, 1], [1, 0, 0]],
];
const EXACT_CUSP_TABLE = (() => {
  const pts = [];
  for (const [p0, p1] of CUBE_EDGES) {
    for (let i = 0; i < 400; i++) {
      const t = i / 400;
      const [L, a, b] = srgbLinToOklab(p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t, p0[2] + (p1[2] - p0[2]) * t);
      pts.push({ h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360, L, C: Math.hypot(a, b) });
    }
  }
  return pts.sort((a, b) => a.h - b.h);
})();

export function evalSrgbCuspJs(hDeg) {
  const h = ((hDeg % 360) + 360) % 360;
  let lo = 0, hi = EXACT_CUSP_TABLE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (EXACT_CUSP_TABLE[mid].h < h) lo = mid + 1; else hi = mid;
  }
  const p1 = EXACT_CUSP_TABLE[lo];
  const p0 = EXACT_CUSP_TABLE[(lo - 1 + EXACT_CUSP_TABLE.length) % EXACT_CUSP_TABLE.length];
  let dh = p1.h - p0.h; if (dh < 0) dh += 360;
  let d = h - p0.h; if (d < 0) d += 360;
  const t = dh > 0 ? d / dh : 0;
  return { L: p0.L + (p1.L - p0.L) * t, C: p0.C + (p1.C - p0.C) * t };
}

export function compileLinearCuspLut({
  selector = '.gamut-cusp-lut',
  hueProp = '--gamut-h',
  outL = '--gamut-cusp-l',
  outC = '--gamut-cusp-c',
  samplesPerEdge = 8,
  prefix = 'gamut-cusp',
} = {}) {
  const corners = CUBE_EDGES.map(([p0]) => {
    const [, a, b] = srgbLinToOklab(...p0);
    return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  }).sort((a, b) => a - b);
  const knots = [0];
  for (let i = 0; i < corners.length; i++) {
    const h0 = corners[i];
    const h1 = i + 1 < corners.length ? corners[i + 1] : corners[0] + 360;
    for (let k = 0; k < samplesPerEdge; k++) knots.push((h0 + ((h1 - h0) * k) / samplesPerEdge) % 360);
  }
  knots.push(360);
  knots.sort((a, b) => a - b);
  const linearL = `linear(${knots.map((h) => `${evalSrgbCuspJs(h).L.toFixed(5)} ${(h / 3.6).toFixed(3)}%`).join(', ')})`;
  const linearC = `linear(${knots.map((h) => `${evalSrgbCuspJs(h).C.toFixed(5)} ${(h / 3.6).toFixed(3)}%`).join(', ')})`;
  return [
    `@property ${outL} { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@property ${outC} { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@keyframes ${prefix}-l { from { ${outL}: 0; } to { ${outL}: 1; } }`,
    `@keyframes ${prefix}-c { from { ${outC}: 0; } to { ${outC}: 1; } }`,
    `${selector} { animation-name: ${prefix}-l, ${prefix}-c; animation-duration: 1s, 1s; animation-timing-function: ${linearL}, ${linearC}; animation-delay: calc(-1s * mod(var(${hueProp}, 0), 360) / 360), calc(-1s * mod(var(${hueProp}, 0), 360) / 360); animation-play-state: paused; animation-fill-mode: both; }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 6. Zero-banding GPU continuous OKLCh-to-sRGB gamut-mapped gradient (16^3)
// ---------------------------------------------------------------------------

const LMS_TO_SRGB = inv3(SRGB_TO_LMS);
const linToSrgbByte = (v) => {
  const c = Math.max(0, Math.min(1, v));
  return (c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055) * 255;
};
function oklabToLinSrgb(L, a, b) {
  const l_ = M2_INV[0][0] * L + M2_INV[0][1] * a + M2_INV[0][2] * b;
  const m_ = M2_INV[1][0] * L + M2_INV[1][1] * a + M2_INV[1][2] * b;
  const s_ = M2_INV[2][0] * L + M2_INV[2][1] * a + M2_INV[2][2] * b;
  const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
  return [
    LMS_TO_SRGB[0][0] * l + LMS_TO_SRGB[0][1] * m + LMS_TO_SRGB[0][2] * s,
    LMS_TO_SRGB[1][0] * l + LMS_TO_SRGB[1][1] * m + LMS_TO_SRGB[1][2] * s,
    LMS_TO_SRGB[2][0] * l + LMS_TO_SRGB[2][1] * m + LMS_TO_SRGB[2][2] * s,
  ];
}

export function evalOklchGamutMapJs(L, C, hDeg) {
  const Lc = Math.max(0, Math.min(1, L));
  if (Lc <= 0) return [0, 0, 0];
  if (Lc >= 1) return [255, 255, 255];
  const rad = (hDeg * Math.PI) / 180;
  const ca = Math.cos(rad), sa = Math.sin(rad);
  const inGamut = (c) => {
    const [r, g, b] = oklabToLinSrgb(Lc, c * ca, c * sa);
    return r >= -1e-6 && r <= 1 + 1e-6 && g >= -1e-6 && g <= 1 + 1e-6 && b >= -1e-6 && b <= 1 + 1e-6;
  };
  let cUse = Math.max(0, C);
  if (!inGamut(cUse)) {
    let lo = 0, hi = cUse;
    for (let i = 0; i < 18; i++) {
      const mid = 0.5 * (lo + hi);
      if (inGamut(mid)) lo = mid; else hi = mid;
    }
    cUse = lo;
  }
  return oklabToLinSrgb(Lc, cUse * ca, cUse * sa).map(linToSrgbByte);
}

export function compileContinuousGamutGradient({
  id = 'gamut-grad-filter',
  fromLch = [0.65, 0.32, 30],
  toLch = [0.75, 0.30, 260],
  hueMethod = 'shorter',
} = {}) {
  const [L0, C0, h0Raw] = fromLch;
  const [L1, C1, h1Raw] = toLch;
  const h0 = ((h0Raw % 360) + 360) % 360;
  const h1 = ((h1Raw % 360) + 360) % 360;
  let dh = h1 - h0;
  if (hueMethod === 'shorter') { if (dh > 180) dh -= 360; else if (dh < -180) dh += 360; }
  else if (hueMethod === 'longer') { if (dh > 0 && dh < 180) dh -= 360; else if (dh < 0 && dh > -180) dh += 360; }
  else if (hueMethod === 'increasing') { if (dh < 0) dh += 360; }
  else if (hueMethod === 'decreasing') { if (dh > 0) dh -= 360; }

  const lMin = Math.min(L0, L1), lSpan = Math.max(1e-4, Math.abs(L1 - L0));
  const cMin = Math.min(C0, C1), cSpan = Math.max(1e-4, Math.abs(C1 - C0));
  const lchAt = (t) => [L0 + (L1 - L0) * t, C0 + (C1 - C0) * t, h0 + dh * t];
  const encodeLch = (L, C, hUnwrapped) => [
    Math.max(0, Math.min(255, Math.round(((L - lMin) / lSpan) * 255))),
    Math.max(0, Math.min(255, Math.round(((C - cMin) / cSpan) * 255))),
    Math.max(0, Math.min(255, Math.round((Math.abs(dh) > 1e-6 ? (hUnwrapped - h0) / dh : 0) * 255))),
  ];
  const srcUri = encodeRgbaPngUri(128, 128, (x) => [...encodeLch(...lchAt(x / 127)), 255]);
  const lut = compileGpuLut16Trilinear({
    id,
    lutFn: (r01, g01, b01) => evalOklchGamutMapJs(lMin + r01 * lSpan, cMin + g01 * cSpan, h0 + b01 * dh),
    srcUri,
  });
  return { ...lut, fromLch, toLch, hueMethod, srcUri, lchAt, encodeLch };
}

// ---------------------------------------------------------------------------
// 7. 1-mix hwb() + round(down, alpha) Compositing 1 SetSat & Polar Rotate ALU
// ---------------------------------------------------------------------------

export function evalHwbSetSatJs(X, Y) {
  const cX = X.map((v) => Math.max(0, Math.min(1, v)));
  const cY = Y.map((v) => Math.max(0, Math.min(1, v)));
  const s = Math.max(...cY) - Math.min(...cY);
  const idx = [0, 1, 2].sort((a, b) => cX[a] - cX[b]);
  const out = [0, 0, 0];
  if (cX[idx[2]] > cX[idx[0]]) {
    out[idx[1]] = ((cX[idx[1]] - cX[idx[0]]) * s) / (cX[idx[2]] - cX[idx[0]]);
    out[idx[2]] = s;
  }
  return out;
}

export function compileHwbSetSat({
  selector = '.gamut-hwb-setsat',
  xProp = '--gamut-x',
  yProp = '--gamut-y',
  outputProp = 'color',
} = {}) {
  const c01 = (p) => `color(from var(${p}) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  const expr = `color(from color-mix(in hwb, hwb(from ${c01(xProp)} h 0 none / calc(sign(100 - w - b))), hwb(from ${c01(yProp)} none none calc(w + b) / 1)) srgb calc(r * round(down, alpha)) calc(g * round(down, alpha)) calc(b * round(down, alpha)) / 1)`;
  return `${selector} { ${outputProp}: ${expr}; }`;
}

export function evalPolarRotateJs(lab, deg) {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  return [lab[0], lab[1] * c - lab[2] * s, lab[1] * s + lab[2] * c];
}

export function compilePolarRotate({
  selector = '.gamut-polar-rot',
  inputProp = '--gamut-vec',
  angleProp = '--gamut-deg',
  outputProp = 'color',
} = {}) {
  return `${selector} { ${outputProp}: oklab(from oklch(from var(${inputProp}) l c calc(h + var(${angleProp}, 0))) l a b); }`;
}

// ---------------------------------------------------------------------------
// 8. Guard-banded 4/5/6-bit shape-outside <color> -> <number> 0-frame ADC
// ---------------------------------------------------------------------------

export function evalShapeColorAdcJs(val01, bits = 6) {
  const maxD = (1 << bits) - 1;
  return Math.max(0, Math.min(maxD, Math.round(Math.max(0, Math.min(1, val01)) * maxD)));
}

export function compileShapeColorAdc({
  selector = '.gamut-adc',
  colorProp = '--gamut-in',
  outProp = '--gamut-digit',
  bits = 6,
  channel = 'r',
  space = 'srgb',
  anchorName = '--gamut-adc-a',
  zeroCq = false,
} = {}) {
  if (![4, 5, 6, 8, 24].includes(bits)) throw new RangeError(`gpu-lut: bits must be 4, 5, 6, 8, or 24, got ${bits}`);
  const fn = (a) => (space === 'oklab' || space === 'oklch' || space === 'lab' || space === 'lch'
    ? `${space}(from var(${colorProp}) 0 0 0 / ${a})`
    : `color(from var(${colorProp}) ${space} 0 0 0 / ${a})`);
  if (bits === 24 || (zeroCq && bits === 24)) {
    // Zero-CQ (cqCount: 0), 0-frame full 24-bit IEEE-754 f32 mantissa (16,777,216 levels) direct anchor()
    // <color> -> (left, top) ADC on ONE position: fixed element (5 DOM nodes: 2 horizontal + 2 vertical-lr 6-bit floats + reader).

    const q = `clamp(0, round(nearest, ${channel} * 16777216, 1), 16777215)`;
    const grad = (dir, shift) => {
      const d = shift === 18 ? `round(down, ${q} / 262144, 1)`
        : shift === 12 ? `round(down, mod(${q}, 262144) / 4096, 1)`
          : shift === 6 ? `round(down, mod(${q}, 4096) / 64, 1)` : `mod(${q}, 64)`;
      const f = (a) => (space === 'oklab' || space === 'oklch' || space === 'lab' || space === 'lch'
        ? `${space}(from currentcolor 0 0 0 / ${a})`
        : `color(from currentcolor ${space} 0 0 0 / ${a})`);
      return `shape-outside: linear-gradient(${dir}, ${f(`calc(0.5 + (${d} + 0.5) / 128)`)}, ${f(`calc((${d} + 0.5) / 128)`)});`;
    };
    const a3 = `${anchorName}-b3`, a2 = `${anchorName}-b2`, a1 = `${anchorName}-b1`, a0 = `${anchorName}-b0`;
    return [
      `${selector} { position: fixed; top: 0; left: 0; display: grid; grid-template-columns: 302px 8px 8px; align-items: start; height: 302px; anchor-scope: ${a3}, ${a2}, ${a1}, ${a0}; }`,
      `${selector} .gamut-adc-h { display: flow-root; width: 300px; height: 4px; font: 0/1px monospace; }`,
      `${selector}.alt .gamut-adc-h { width: 301px; }`,
      `${selector} .gamut-adc-h::before { content: ""; float: left; width: 256px; height: 4px; shape-image-threshold: 0.5; }`,
      `${selector} .gamut-adc-h::after, ${selector} .gamut-adc-v::after { content: ""; display: inline-block; width: 1px; height: 1px; vertical-align: top; }`,
      `${selector} .gamut-adc-v { display: flow-root; writing-mode: vertical-lr; width: 4px; height: 300px; font: 0/1px monospace; }`,
      `${selector}.alt .gamut-adc-v { height: 301px; }`,
      `${selector} .gamut-adc-v::before { content: ""; float: left; width: 4px; height: 256px; shape-image-threshold: 0.5; }`,
      `${selector} .gamut-adc-b3::before { ${grad('to right', 18)} }`,
      `${selector} .gamut-adc-b2::before { ${grad('to right', 12)} }`,
      `${selector} .gamut-adc-b1::before { ${grad('to bottom', 6)} }`,
      `${selector} .gamut-adc-b0::before { ${grad('to bottom', 0)} }`,
      `${selector} .gamut-adc-b3::after { anchor-name: ${a3}; }`,
      `${selector} .gamut-adc-b2::after { anchor-name: ${a2}; }`,
      `${selector} .gamut-adc-b1::after { anchor-name: ${a1}; }`,
      `${selector} .gamut-adc-b0::after { anchor-name: ${a0}; }`,
      `${selector} .gamut-adc-out { position: fixed; right: auto; bottom: auto; left: calc(round(down, anchor(${a3} left), 4px) * 16 + round(down, anchor(${a2} left), 4px) * 0.25); top: calc(round(down, anchor(${a1} top), 4px) * 16 + round(down, anchor(${a0} top), 4px) * 0.25); width: 1px; height: 1px; }`,
    ].join('\n');
  }
  if (bits === 8) {
    // 64px 2-float 4+4-bit nibble split: 256/256 exact across all three engines at 0 frames (4x narrower than 6-bit).
    const ah = `${anchorName}-hi`, al = `${anchorName}-lo`;
    const hiExpr = `round(down, ${channel} * 255 / 16, 1)`;
    const loExpr = `mod(round(${channel} * 255, 1), 16)`;
    return [
      `@property ${outProp} { syntax: '<number>'; inherits: true; initial-value: -1; }`,
      `${selector} { display: flow-root; position: relative; width: 100px; height: 12px; font: 0/1px monospace; anchor-scope: ${ah}, ${al}; }`,
      `${selector} > .gamut-adc-fh { float: left; width: 64px; height: 4px; shape-image-threshold: 0.5; shape-outside: linear-gradient(to right, ${fn(`calc(0.5 + (${hiExpr} + 0.5) / 32)`)}, ${fn(`calc((${hiExpr} + 0.5) / 32)`)}); }`,
      `${selector} > .gamut-adc-fl { float: left; clear: left; width: 64px; height: 4px; shape-image-threshold: 0.5; shape-outside: linear-gradient(to right, ${fn(`calc(0.5 + (${loExpr} + 0.5) / 32)`)}, ${fn(`calc((${loExpr} + 0.5) / 32)`)}); }`,
      `${selector} > .gamut-adc-mh { display: inline-block; width: 1px; height: 4px; vertical-align: top; anchor-name: ${ah}; }`,
      `${selector} > .gamut-adc-ml { display: inline-block; width: 1px; height: 4px; vertical-align: top; anchor-name: ${al}; }`,
      `${selector} > .gamut-adc-pah { position: absolute; position-anchor: ${ah}; position-area: left; width: 100%; height: 4px; }`,
      `${selector} > .gamut-adc-pal { position: absolute; position-anchor: ${al}; position-area: left; width: 100%; height: 4px; }`,
      `${selector} > .gamut-adc-pah > .gamut-adc-cq, ${selector} > .gamut-adc-pal > .gamut-adc-cq { position: absolute; inset: 0; container-type: inline-size; }`,
      `${selector} > .gamut-adc-pah > .gamut-adc-cq > .gamut-adc-oh, ${selector} > .gamut-adc-pal > .gamut-adc-cq > .gamut-adc-ol { display: block; ${outProp}: round(down, (100cqw / 1px) / 4, 1); }`,
    ].join('\n');
  }
  const R = 1 << bits;
  const maxD = R - 1;
  const stride = 256 / R;
  const den = 2 * R;
  const a0 = `calc(0.5 + (${channel} * ${maxD} + 0.5) / ${den})`;
  const a1 = `calc((${channel} * ${maxD} + 0.5) / ${den})`;
  return [
    `@property ${outProp} { syntax: '<number>'; inherits: true; initial-value: -1; }`,
    `${selector} { display: flow-root; position: relative; width: 270px; height: 4px; font: 0/1px monospace; anchor-scope: ${anchorName}; }`,
    `${selector} > .gamut-adc-flt { float: left; width: 256px; height: 4px; shape-image-threshold: 0.5; shape-outside: linear-gradient(to right, ${fn(a0)}, ${fn(a1)}); }`,
    `${selector} > .gamut-adc-mk { display: inline-block; width: 1px; height: 1px; vertical-align: top; anchor-name: ${anchorName}; }`,
    `${selector} > .gamut-adc-pa { position: absolute; position-anchor: ${anchorName}; position-area: left; width: 100%; height: 4px; }`,
    `${selector} > .gamut-adc-pa > .gamut-adc-cq { position: absolute; inset: 0; container-type: inline-size; }`,
    `${selector} > .gamut-adc-pa > .gamut-adc-cq > .gamut-adc-out { display: block; ${outProp}: round(down, (100cqw / 1px) / ${stride}, 1); }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 9. Premultiplied color-mix() full-f32 homomorphic quotient d_a / (d_a + d_b)
// ---------------------------------------------------------------------------

export function evalPremulQuotientJs(da, db) {
  return da / (da + db);
}

export function compilePremulQuotient({
  selector = '.gamut-quot',
  aProp = '--gamut-a',
  bProp = '--gamut-b',
  outputProp = 'color',
  space = 'xyz-d65',
  channel = 'x',
} = {}) {
  return `${selector} { ${outputProp}: color-mix(in ${space}, color(from var(${aProp}) ${space} 1 1 1 / ${channel}), color(from var(${bProp}) ${space} 0 0 0 / ${channel})); }`;
}

// ---------------------------------------------------------------------------
// 10. 3-engine SVG <mask mask-type="luminance"> Rec.709 RGB-to-alpha wrapper
// ---------------------------------------------------------------------------

export function evalLuminanceMaskJs(rgb, alpha = 1) {
  return Math.round((0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) * alpha);
}

export function compileLuminanceMaskSvg({
  id = 'gamut-luma-mask',
  width = 8,
  height = 8,
  fill = 'rgb(255 0 0)',
  targetFill = '#fff',
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('gpu-lut: expected a valid mask id');
  const maskXml = `<mask id="${id}" mask-type="luminance" maskUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><rect width="${width}" height="${height}" style="fill: ${fill}"/></mask>`;
  const svgXml = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${maskXml}</defs><rect width="${width}" height="${height}" fill="${targetFill}" mask="url(#${id})"/></svg>`;
  return { id, width, height, maskXml, svgUri: `data:image/svg+xml;base64,${Buffer.from(svgXml).toString('base64')}` };
}

// ---------------------------------------------------------------------------
// 11. 3-lane zero-pow() prophoto-rgb (x^(5/9)) + rational residual APCA ALU
// ---------------------------------------------------------------------------

const PP_TO_XYZ50 = inv3([
  [1.3457868816471583, -0.25557208737979464, -0.05110186497554526],
  [-0.5446307051249019, 1.5082477428451468, 0.02052744743642139],
  [0, 0, 1.2119675456389452],
]);

function fitProPhotoResidual(exp, lo = 0.022, hi = 1.0) {
  let best = { err: Infinity, a: 1, b: 0, c: 1 };
  const xs = Array.from({ length: 200 }, (_, i) => lo + ((hi - lo) * i) / 199);
  for (let c = 0.02; c <= 2.5; c += 0.005) {
    let s00 = 0, s01 = 0, s11 = 0, t0 = 0, t1 = 0;
    for (const x of xs) {
      const u = x ** (5 / 9);
      const f0 = (u * u) / (u + c), f1 = u / (u + c), y = x ** exp;
      s00 += f0 * f0; s01 += f0 * f1; s11 += f1 * f1; t0 += f0 * y; t1 += f1 * y;
    }
    const det = s00 * s11 - s01 * s01;
    const a = (s11 * t0 - s01 * t1) / det, b = (s00 * t1 - s01 * t0) / det;
    let err = 0;
    for (const x of xs) {
      const u = x ** (5 / 9);
      err = Math.max(err, Math.abs(u * ((a * u + b) / (u + c)) - x ** exp));
    }
    if (err < best.err) best = { err, a, b, c };
  }
  return best;
}

const APCA_FIT_CACHE = new Map();
function getProPhotoResidual(exp) {
  if (!APCA_FIT_CACHE.has(exp)) APCA_FIT_CACHE.set(exp, fitProPhotoResidual(exp));
  return APCA_FIT_CACHE.get(exp);
}

export function evalApcaSemigroupJs(vec3, exponent = 0.56) {
  return vec3.map((y) => Math.max(0, y) ** exponent);
}

export function compileApcaSemigroupSimd({
  selector = '.gamut-apca-simd',
  inputProp = '--gamut-y3',
  outputProp = 'color',
  exponent = 0.56,
} = {}) {
  if (!Number.isFinite(exponent) || exponent <= 0.2 || exponent >= 1.2) {
    throw new RangeError(`gpu-lut: exponent must be in (0.2, 1.2), got ${exponent}`);
  }
  const f = getProPhotoResidual(exponent);
  const pre = `color(from var(${inputProp}) xyz-d50 ${linRow(PP_TO_XYZ50[0], ['x', 'y', 'z'])} ${linRow(PP_TO_XYZ50[1], ['x', 'y', 'z'])} ${linRow(PP_TO_XYZ50[2], ['x', 'y', 'z'])})`;
  const rat = (ch) => `calc(${ch} * (${f.a.toFixed(7)} * ${ch} + ${f.b.toFixed(7)}) / (${ch} + ${f.c.toFixed(7)}))`;
  return `${selector} { --gamut--apca-u: color(from ${pre} prophoto-rgb r g b); ${outputProp}: color(from var(--gamut--apca-u) prophoto-rgb ${rat('r')} ${rat('g')} ${rat('b')}); }`;
}

// ---------------------------------------------------------------------------
// 12. Zero-SVG repeating-linear-gradient() binary bitplanes & 2D Walsh XOR
// ---------------------------------------------------------------------------

export function evalWalshXorJs(x, y, periodX = 8, periodY = 8) {
  const bx = (x % periodX) >= (periodX / 2) ? 1 : 0;
  const by = (y % periodY) >= (periodY / 2) ? 1 : 0;
  return (bx ^ by) ? 255 : 0;
}

export function compileBitplaneWalshCss({
  selector = '.gamut-walsh',
  periodX = 8,
  periodY = 8,
  axis = '2d',
} = {}) {
  const validPeriod = (p) => Number.isInteger(p) && p >= 2 && p % 2 === 0;
  if (!validPeriod(periodX) || !validPeriod(periodY)) {
    throw new RangeError(`gpu-lut: bitplane periods must be even integers >= 2, got ${periodX}x${periodY}`);
  }
  const gx = `repeating-linear-gradient(to right, #000 0px, #000 ${periodX / 2}px, #fff ${periodX / 2}px, #fff ${periodX}px)`;
  const gy = `repeating-linear-gradient(to bottom, #000 0px, #000 ${periodY / 2}px, #fff ${periodY / 2}px, #fff ${periodY}px)`;
  if (axis === 'x') return `${selector} { background: ${gx}; }`;
  if (axis === 'y') return `${selector} { background: ${gy}; }`;
  // 1 single childless element, 0 SVG, 1024/1024 exact via background-blend-mode: difference across all 3 engines.
  return `${selector} { background-image: ${gy}, ${gx}; background-blend-mode: difference; }`;
}

// ---------------------------------------------------------------------------
// 13. Zero-PNG procedural <feTurbulence> + 3x3 Laplacian high-pass blue noise
// ---------------------------------------------------------------------------

export function compileBlueNoiseFilterSvg({
  id = 'gamut-blue-noise',
  width = 128,
  height = 64,
  baseFrequency = 0.9,
  seed = 7,
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('gpu-lut: expected a valid filter id');
  const filterXml = `<filter id="${id}" x="0" y="0" width="${width}" height="${height}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">`
    + `<feTurbulence type="fractalNoise" baseFrequency="${baseFrequency}" numOctaves="1" seed="${seed}" stitchTiles="stitch" result="n"/>`
    + `<feConvolveMatrix in="n" order="3" kernelMatrix="-0.125 -0.125 -0.125 -0.125 1 -0.125 -0.125 -0.125 -0.125" divisor="1" bias="0.5" edgeMode="wrap" preserveAlpha="true"/>`
    + '</filter>';
  const svgXml = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${filterXml}</defs><rect width="${width}" height="${height}" filter="url(#${id})"/></svg>`;
  return { id, width, height, filterXml, svgUri: `data:image/svg+xml;base64,${Buffer.from(svgXml).toString('base64')}` };
}

// ---------------------------------------------------------------------------
// 14. Zero-frame untainted <color> -> shape-outside ADC -> animation-delay color bus loop
// ---------------------------------------------------------------------------

export function compileZeroFrameAdcColorLoop({
  selector = '.gamut-adc-loop',
  srcProp = '--gamut-src',
  weightProp = '--gamut-w',
  channel = 'r',
  space = 'srgb',
  anchorName = '--gamut-adcl-a',
  prefix = 'gamut-adcl',
  baseColor = [0.20, 0.10, -0.05],
  deltaColor = [0.60, -0.12, 0.18],
  stages = 1,
  stepDelta = 10 / 63,
} = {}) {
  const a0 = `calc(0.5 + (${channel} * 63 + 0.5) / 128)`;
  const a1 = `calc((${channel} * 63 + 0.5) / 128)`;
  const fn = (src, a) => (space === 'oklab' || space === 'oklch' || space === 'lab' || space === 'lch'
    ? `${space}(from ${src} 0 0 0 / ${a})`
    : `color(from ${src} ${space} 0 0 0 / ${a})`);
  if (stages > 1) {
    // Depth-N 0-frame combinational cascade cracked across Chrome, WebKit, and Firefox via @property <color> capture
    // plus downstream shape-image-threshold/shape-margin dependency on the upstream 100cqw digit.
    const rules = [];
    for (let s = 1; s <= stages; s++) {
      const inSrc = s === 1 ? `var(${srcProp})` : `var(--${prefix}-c${s - 1})`;
      const wProp = `--${prefix}-w${s}`;
      const cProp = `--${prefix}-c${s}`;
      const prevW = `--${prefix}-w${s - 1}`;
      const anc = `${anchorName}-${s}`;
      const stSel = `${selector}-${s}`;
      const thresh = s === 1 ? '0.5' : `calc(0.5 + 0.0001 * var(${prevW}))`;
      const margin = s === 1 ? '' : ` shape-margin: calc(0.001px * var(${prevW}));`;
      rules.push(
        `@property ${wProp} { syntax: '<number>'; inherits: true; initial-value: -1; }`,
        `@property ${cProp} { syntax: '<color>'; inherits: true; initial-value: rgb(0 0 0); }`,
        `@keyframes ${prefix}-k${s} { from { color: rgb(0 0 0); } to { color: rgb(255 0 0); } }`,
        `${stSel} { display: flow-root; position: relative; width: 270px; height: 4px; font: 0/1px monospace; anchor-scope: ${anc}; }`,
        `${stSel} > .gamut-adc-flt { float: left; width: 256px; height: 4px; shape-image-threshold: ${thresh};${margin} shape-outside: linear-gradient(to right, ${fn(inSrc, a0)}, ${fn(inSrc, a1)}); }`,
        `${stSel} > .gamut-adc-mk { display: inline-block; width: 1px; height: 1px; vertical-align: top; anchor-name: ${anc}; }`,
        `${stSel} > .gamut-adc-pa { position: absolute; position-anchor: ${anc}; position-area: left; width: 100%; height: 4px; }`,
        `${stSel} > .gamut-adc-pa > .gamut-adc-cq { position: absolute; inset: 0; container-type: inline-size; }`,
        `${stSel} > .gamut-adc-pa > .gamut-adc-cq > .gamut-adc-bus { display: block; ${wProp}: calc(round(down, (100cqw / 1px) / 4, 1) / 63); color: rgb(0 0 0); animation: ${prefix}-k${s} 1s linear calc(-1s * min(1, var(${wProp}) + ${stepDelta})) paused both; animation-composition: add; }`,
        `${stSel} > .gamut-adc-pa > .gamut-adc-cq > .gamut-adc-bus > .gamut-adc-cap { ${cProp}: color(from currentcolor srgb r g b); }`,
      );
    }
    return rules.join('\n');
  }
  return [
    `@property ${weightProp} { syntax: '<number>'; inherits: true; initial-value: 0; }`,
    `@keyframes ${prefix}-0 { from { color: oklab(0 0 0); } to { color: oklab(${baseColor.join(' ')}); } }`,
    `@keyframes ${prefix}-1 { from { color: oklab(0 0 0); } to { color: oklab(${deltaColor.join(' ')}); } }`,
    `${selector} { display: flow-root; position: relative; width: 270px; height: 4px; font: 0/1px monospace; anchor-scope: ${anchorName}; }`,
    `${selector} > .gamut-adc-flt { float: left; width: 256px; height: 4px; shape-image-threshold: 0.5; shape-outside: linear-gradient(to right, ${fn(`var(${srcProp})`, a0)}, ${fn(`var(${srcProp})`, a1)}); }`,
    `${selector} > .gamut-adc-mk { display: inline-block; width: 1px; height: 1px; vertical-align: top; anchor-name: ${anchorName}; }`,
    `${selector} > .gamut-adc-pa { position: absolute; position-anchor: ${anchorName}; position-area: left; width: 100%; height: 4px; }`,
    `${selector} > .gamut-adc-pa > .gamut-adc-cq { position: absolute; inset: 0; container-type: inline-size; }`,
    `${selector} > .gamut-adc-pa > .gamut-adc-cq > .gamut-adc-bus { display: block; ${weightProp}: calc(round(down, (100cqw / 1px) / 4, 1) / 63); color: oklab(0 0 0); animation-name: ${prefix}-0, ${prefix}-1; animation-duration: 1s, 1s; animation-timing-function: linear, linear; animation-delay: -1s, calc(-1s * var(${weightProp})); animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    `${selector} > .gamut-adc-pa > .gamut-adc-cq > .gamut-adc-bus > span { background-color: oklab(from currentcolor l a b); }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 15. Single-<div> zero-SVG in-srgb color-hint pow(x,gamma) 2D blend surface
// ---------------------------------------------------------------------------

export function evalSrgbHintSurfaceJs(u01, v01, { gammaX = 0.5, gammaY = 2.0, mode = 'multiply' } = {}) {
  const fx = Math.max(0, Math.min(1, u01)) ** gammaX;
  const fy = Math.max(0, Math.min(1, v01)) ** gammaY;
  if (mode === 'color-dodge') return Math.min(1, (0.5 * fx) / (1 - 0.5 * fy)) * 255;
  return fx * fy * 255;
}

export function compileSrgbHintSurfaceCss({
  selector = '.gamut-srgb-surface',
  gammaX = 0.5,
  gammaY = 2.0,
  hintXProp = null,
  hintYProp = null,
  mode = 'multiply',
} = {}) {
  if (!['multiply', 'color-dodge'].includes(mode)) throw new RangeError(`gpu-lut: unknown mode ${mode}`);
  const toHint = (g) => (0.5 ** (1 / g) * 100).toFixed(4);
  const hx = hintXProp ? `calc(var(${hintXProp}, ${toHint(gammaX)}) * 1%)` : `${toHint(gammaX)}%`;
  const hy = hintYProp ? `calc(var(${hintYProp}, ${toHint(gammaY)}) * 1%)` : `${toHint(gammaY)}%`;
  if (mode === 'color-dodge') {
    return `${selector} { background-image: linear-gradient(to bottom in srgb, rgb(0 0 0), ${hy}, rgb(128 128 128)), linear-gradient(to right in srgb, rgb(0 0 0), ${hx}, rgb(128 128 128)); background-blend-mode: color-dodge, normal; }`;
  }
  return `${selector} { background-image: linear-gradient(to right in srgb, #000, ${hx}, #fff), linear-gradient(to bottom in srgb, #000, ${hy}, #fff); background-blend-mode: multiply, normal; }`;
}

// ---------------------------------------------------------------------------
// 16. 3-engine exact live cubic Bezier & signed Catmull-Rom OKLab spline bus
// ---------------------------------------------------------------------------

const SPLINE_BASES = {
  bezier: [(t) => (1 - t) ** 3, (t) => 3 * t * (1 - t) ** 2, (t) => 3 * t * t * (1 - t), (t) => t ** 3],
  'catmull-rom': [
    (t) => 0.5 * (-t + 2 * t * t - t ** 3),
    (t) => 0.5 * (2 - 5 * t * t + 3 * t ** 3),
    (t) => 0.5 * (t + 4 * t * t - 3 * t ** 3),
    (t) => 0.5 * (-t * t + t ** 3),
  ],
};

function sampleLinearCurve(fn, steps = 32) {
  return `linear(${Array.from({ length: steps + 1 }, (_, i) => `${fn(i / steps).toFixed(5)} ${((i / steps) * 100).toFixed(2)}%`).join(', ')})`;
}

export function evalColorSplineJs(pts, t, basis = 'bezier') {
  const fns = SPLINE_BASES[basis];
  if (!fns) throw new RangeError(`gpu-lut: unknown spline basis ${basis}`);
  return [0, 1, 2].map((ch) => fns.reduce((s, f, i) => s + f(t) * pts[i][ch], 0));
}

export function compileLiveColorSpline({
  abSelector = '.gamut-spline-ab',
  lSelector = '.gamut-spline-l',
  colorProps = ['--c0', '--c1', '--c2', '--c3'],
  tProp = '--t',
  basis = 'bezier',
  steps = 32,
  prefix = 'gamut-spl',
} = {}) {
  const fns = SPLINE_BASES[basis];
  if (!fns) throw new RangeError(`gpu-lut: unknown spline basis ${basis}`);
  if (!Array.isArray(colorProps) || colorProps.length !== 4) throw new RangeError('gpu-lut: colorProps must have 4 entries');
  const timing = fns.map((f) => sampleLinearCurve(f, steps)).join(', ');
  const delays = colorProps.map(() => `calc(-1s * var(${tProp}, 0))`).join(', ');
  const abNames = colorProps.map((_, i) => `${prefix}-ab-${i}`).join(', ');
  const lNames = colorProps.map((_, i) => `${prefix}-l-${i}`).join(', ');
  // Route L through the signed a-channel on lSelector to bypass WebKit/Firefox linear() L-drop (<= 0.0003 in 3/3).
  return [
    ...colorProps.map((p, i) => `@keyframes ${prefix}-ab-${i} { from { color: oklab(0 0 0); } to { color: var(${p}); } }`),
    ...colorProps.map((p, i) => `@keyframes ${prefix}-l-${i} { from { color: oklab(0 0 0); } to { color: oklab(from var(${p}) 0.2 calc(l * 0.5) 0); } }`),
    `${abSelector} { color: oklab(0 0 0); animation-name: ${abNames}; animation-duration: 1s, 1s, 1s, 1s; animation-timing-function: ${timing}; animation-delay: ${delays}; animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    `${lSelector} { color: oklab(0 0 0); animation-name: ${lNames}; animation-duration: 1s, 1s, 1s, 1s; animation-timing-function: ${timing}; animation-delay: ${delays}; animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    `${abSelector} > span, ${lSelector} > span { background-color: oklab(from currentcolor l a b); }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 17. 0-frame native width live var() animation-composition: add + linear() KAN
// ---------------------------------------------------------------------------

export function evalWidthKanJs(xs, wsOrT, fns = null) {
  return xs.reduce((s, x, i) => s + x * (fns ? fns[i](wsOrT) : wsOrT[i]), 0);
}

export function compileWidthKanBus({
  selector = '.gamut-wkan',
  outProp = '--gamut-wkan-out',
  terms,
  tProp = null,
  steps = 32,
  prefix = 'gamut-wk',
} = {}) {
  if (!Array.isArray(terms) || !terms.length) throw new RangeError('gpu-lut: terms must be a non-empty array');
  const kfs = terms.map(({ valueProp, value }, i) => {
    const target = valueProp ? `calc(var(${valueProp}, ${value ?? 0}) * 1px)` : `${value}px`;
    return `@keyframes ${prefix}-${i} { from { width: 0px; } to { width: ${target}; } }`;
  });
  const names = terms.map((_, i) => `${prefix}-${i}`).join(', ');
  const durs = terms.map(() => '1s').join(', ');
  const timing = terms.map(({ fn }) => (typeof fn === 'function' ? sampleLinearCurve(fn, steps) : 'linear')).join(', ');
  const delays = terms.map(({ weightProp, weight }) => (
    tProp ? `calc(-1s * var(${tProp}, 0))` : (weightProp ? `calc(-1s * var(${weightProp}, ${weight ?? 0}))` : `${-weight}s`)
  )).join(', ');
  return [
    `@property ${outProp} { syntax: '<number>'; inherits: true; initial-value: -1; }`,
    ...kfs,
    `${selector} { width: 0px; height: 4px; container-type: inline-size; animation-name: ${names}; animation-duration: ${durs}; animation-timing-function: ${timing}; animation-delay: ${delays}; animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    `${selector} > i { display: block; ${outProp}: calc(100cqw / 1px); }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 18. Single-element N-color live premultiplied barycentric color-mix() tree
// ---------------------------------------------------------------------------

export function evalBarycentricColorJs(colors, weights) {
  const sw = weights.reduce((a, b) => a + b, 0);
  return [0, 1, 2].map((k) => colors.reduce((s, c, i) => s + c[k] * weights[i], 0) / sw);
}

export function compileBarycentricColorMix({
  selector = '.gamut-bary',
  outputProp = 'color',
  space = 'srgb-linear',
  terms,
} = {}) {
  if (!Array.isArray(terms) || terms.length < 2) throw new RangeError('gpu-lut: terms must have at least 2 entries');
  const chs = space === 'oklab' ? 'l a b' : space === 'xyz-d65' || space === 'xyz-d50' ? 'x y z' : 'r g b';
  const wrap = ({ colorProp, weightProp, color, weight }) => {
    const c = colorProp ? `var(${colorProp})` : color;
    const w = weightProp ? `var(${weightProp})` : weight;
    return space === 'oklab'
      ? `oklab(from ${c} ${chs} / ${w})`
      : `color(from ${c} ${space} ${chs} / ${w})`;
  };
  let nodes = terms.map(wrap);
  while (nodes.length > 1) {
    const next = [];
    for (let i = 0; i < nodes.length; i += 2) {
      next.push(i + 1 < nodes.length ? `color-mix(in ${space}, ${nodes[i]}, ${nodes[i + 1]})` : nodes[i]);
    }
    nodes = next;
  }
  return `${selector} { ${outputProp}: ${nodes[0]}; }`;
}

// ---------------------------------------------------------------------------
// 19. Single-element zero-trig complex field ALU (z^2, sqrt, 1/z, mul, div)
// ---------------------------------------------------------------------------

export function evalComplexFieldJs(op, z1, z2 = null) {
  const [a, b] = z1;
  if (op === 'sq') return [a * a - b * b, 2 * a * b];
  if (op === 'sqrt') {
    const r = Math.hypot(a, b);
    const phi = Math.atan2(b, a);
    const ang = (phi < 0 ? phi + 2 * Math.PI : phi) / 2;
    return [Math.sqrt(r) * Math.cos(ang), Math.sqrt(r) * Math.sin(ang)];
  }
  if (op === 'inv') { const d = a * a + b * b; return [a / d, -b / d]; }
  const [c, d] = z2;
  if (op === 'mul') return [a * c - b * d, a * d + b * c];
  if (op === 'div') { const m = c * c + d * d; return [(a * c + b * d) / m, (b * c - a * d) / m]; }
  throw new RangeError(`gpu-lut: unknown complex op ${op}`);
}

export function compileComplexFieldAlu({
  selector = '.gamut-complex',
  z1Prop = '--z1',
  z2Prop = '--z2',
  outputProp = 'color',
  op = 'mul',
} = {}) {
  if (op === 'sq') return `${selector} { ${outputProp}: oklab(from oklch(from var(${z1Prop}) 0.5 calc(c * c) calc(h * 2)) l a b); }`;
  if (op === 'sqrt') return `${selector} { ${outputProp}: oklab(from oklch(from var(${z1Prop}) 0.5 sqrt(c) calc(h / 2)) l a b); }`;
  if (op === 'inv') return `${selector} { ${outputProp}: oklab(from oklch(from var(${z1Prop}) 0.5 calc(1 / c) calc(-1 * h)) l a b); }`;
  if (op === 'mul') {
    return `${selector} { --gamut--zp1: oklch(from var(${z1Prop}) calc(0.5 + log(c) / 20) 0.1 calc(h / 2)); --gamut--zp2: oklch(from var(${z2Prop}) calc(0.5 + log(c) / 20) 0.1 calc(h / 2)); ${outputProp}: oklab(from oklch(from color-mix(in oklch shorter hue, var(--gamut--zp1), var(--gamut--zp2)) 0.5 calc(exp((l - 0.5) * 40)) calc(h * 4)) l a b); }`;
  }
  if (op === 'div') {
    return `${selector} { --gamut--zp1: oklch(from var(${z1Prop}) calc(0.5 + log(c) / 20) 0.1 calc(h / 2)); --gamut--zp2: oklch(from var(${z2Prop}) calc(0.5 - log(c) / 20) 0.1 calc((360 - h) / 2)); ${outputProp}: oklab(from oklch(from color-mix(in oklch shorter hue, var(--gamut--zp1), var(--gamut--zp2)) 0.5 calc(exp((l - 0.5) * 40)) calc(h * 4)) l a b); }`;
  }
  throw new RangeError(`gpu-lut: unknown complex op ${op}`);
}

// ---------------------------------------------------------------------------
// 20. Single-element live Softmax Attention & Gaussian RBF Kernel Regression
// ---------------------------------------------------------------------------

export function evalSoftmaxAttentionJs(values, scoresOrX, { mode = 'softmax', centers = null, gamma = 8 } = {}) {
  const ws = mode === 'rbf'
    ? centers.map((u) => Math.exp(-gamma * (scoresOrX - u) * (scoresOrX - u)))
    : (() => { const m = Math.max(...scoresOrX); return scoresOrX.map((s) => Math.exp(s - m)); })();
  return evalBarycentricColorJs(values, ws);
}

export function compileSoftmaxAttention({
  selector = '.gamut-softmax',
  outputProp = 'color',
  space = 'srgb-linear',
  mode = 'softmax',
  queryProp = '--gamut-qx',
  gamma = 8,
  terms,
} = {}) {
  if (!Array.isArray(terms) || terms.length < 2) throw new RangeError('gpu-lut: terms must have at least 2 entries');
  if (mode !== 'softmax' && mode !== 'rbf') throw new RangeError(`gpu-lut: unknown attention mode ${mode}`);
  const chs = space === 'oklab' ? 'l a b' : space === 'xyz-d65' || space === 'xyz-d50' ? 'x y z' : 'r g b';
  const maxDecl = mode === 'softmax'
    ? `--gamut--sm-m: max(${terms.map((t) => `var(${t.scoreProp})`).join(', ')}); `
    : '';
  let nodes = terms.map((t) => {
    const c = t.colorProp ? `var(${t.colorProp})` : t.color;
    const alpha = mode === 'softmax'
      ? `calc(exp(var(${t.scoreProp}) - var(--gamut--sm-m)))`
      : `calc(exp(${-gamma} * (var(${queryProp}) - ${t.center}) * (var(${queryProp}) - ${t.center})))`;
    return space === 'oklab' ? `oklab(from ${c} ${chs} / ${alpha})` : `color(from ${c} ${space} ${chs} / ${alpha})`;
  });
  while (nodes.length > 1) {
    const next = [];
    for (let i = 0; i < nodes.length; i += 2) {
      next.push(i + 1 < nodes.length ? `color-mix(in ${space}, ${nodes[i]}, ${nodes[i + 1]})` : nodes[i]);
    }
    nodes = next;
  }
  return `${selector} { ${maxDecl}${outputProp}: ${nodes[0]}; }`;
}

// ---------------------------------------------------------------------------
// 21. 0-frame signed multi-variable & multi-layer chained margin-left KAN
// ---------------------------------------------------------------------------

export function evalSignedMarginKanJs(xs, ws, fns) {
  return xs.reduce((s, x, i) => s + ws[i] * (fns?.[i] ? fns[i](x) : x), 0);
}

export function compileSignedMarginKan({
  wrapSelector = '.gamut-mkan-wrap',
  selector = '.gamut-mkan',
  outProp = '--gamut-mkan-out',
  halfRange = 500,
  terms,
  steps = 32,
  prefix = 'gamut-mk',
} = {}) {
  if (!Array.isArray(terms) || !terms.length) throw new RangeError('gpu-lut: terms must be a non-empty array');
  const kfs = terms.map(({ weightProp, weight }, i) => {
    const target = weightProp ? `calc(var(${weightProp}, ${weight ?? 0}) * 1px)` : `${weight}px`;
    return `@keyframes ${prefix}-${i} { from { margin-left: 0px; } to { margin-left: ${target}; } }`;
  });
  const names = terms.map((_, i) => `${prefix}-${i}`).join(', ');
  const durs = terms.map(() => '1s').join(', ');
  const timing = terms.map(({ fn }) => (typeof fn === 'function' ? sampleLinearCurve(fn, steps) : 'linear')).join(', ');
  const delays = terms.map(({ inputProp, input }) => (
    inputProp ? `calc(-1s * var(${inputProp}, ${input ?? 0}))` : `${-input}s`
  )).join(', ');
  return [
    `@property ${outProp} { syntax: '<number>'; inherits: true; initial-value: 0; }`,
    ...kfs,
    `${wrapSelector} { width: ${halfRange * 2}px; }`,
    `${selector} { margin-left: ${halfRange}px; width: auto; height: 4px; container-type: inline-size; animation-name: ${names}; animation-duration: ${durs}; animation-timing-function: ${timing}; animation-delay: ${delays}; animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    `${selector} > i { display: block; ${outProp}: calc(${halfRange} - 100cqw / 1px); }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 22. Live 16-color 2D bicubic Bezier / Catmull-Rom OKLab color surface
// ---------------------------------------------------------------------------

export function evalBicubicColorSurfaceJs(grid4x4, u, v, basis = 'bezier') {
  const fns = SPLINE_BASES[basis];
  if (!fns) throw new RangeError(`gpu-lut: unknown spline basis ${basis}`);
  return [0, 1, 2].map((k) => {
    let s = 0;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) s += fns[i](u) * fns[j](v) * grid4x4[j][i][k];
    return s;
  });
}

export function compileBicubicColorSurface({
  abSelector = '.gamut-bicubic-ab',
  lSelector = '.gamut-bicubic-l',
  gridProps = null,
  uProp = '--u',
  vProp = '--v',
  basis = 'bezier',
  steps = 32,
  prefix = 'gamut-bc',
} = {}) {
  const fns = SPLINE_BASES[basis];
  if (!fns) throw new RangeError(`gpu-lut: unknown spline basis ${basis}`);
  const props = gridProps ?? Array.from({ length: 4 }, (_, j) => Array.from({ length: 4 }, (_, i) => `--p${j}${i}`));
  const uExprs = basis === 'bezier'
    ? [
      `calc((1 - var(${uProp})) * (1 - var(${uProp})) * (1 - var(${uProp})))`,
      `calc(3 * var(${uProp}) * (1 - var(${uProp})) * (1 - var(${uProp})))`,
      `calc(3 * var(${uProp}) * var(${uProp}) * (1 - var(${uProp})))`,
      `calc(var(${uProp}) * var(${uProp}) * var(${uProp}))`,
    ]
    : [
      `calc(0.5 * (-1 * var(${uProp}) + 2 * var(${uProp}) * var(${uProp}) - var(${uProp}) * var(${uProp}) * var(${uProp})))`,
      `calc(0.5 * (2 - 5 * var(${uProp}) * var(${uProp}) + 3 * var(${uProp}) * var(${uProp}) * var(${uProp})))`,
      `calc(0.5 * (var(${uProp}) + 4 * var(${uProp}) * var(${uProp}) - 3 * var(${uProp}) * var(${uProp}) * var(${uProp})))`,
      `calc(0.5 * (-1 * var(${uProp}) * var(${uProp}) + var(${uProp}) * var(${uProp}) * var(${uProp})))`,
    ];
  const kfAb = [], kfL = [], nAb = [], nL = [], timing = [], delays = [];
  for (let j = 0; j < 4; j++) {
    const vj = sampleLinearCurve(fns[j], steps);
    for (let i = 0; i < 4; i++) {
      const p = props[j][i], bu = `--${prefix}-bu${i}`;
      kfAb.push(`@keyframes ${prefix}-ab-${j}-${i} { from { color: oklab(0 0 0); } to { color: oklab(from var(${p}) 0.2 calc(a * var(${bu})) calc(b * var(${bu}))); } }`);
      kfL.push(`@keyframes ${prefix}-l-${j}-${i} { from { color: oklab(0 0 0); } to { color: oklab(from var(${p}) 0.2 calc(l * var(${bu}) * 0.5) 0); } }`);
      nAb.push(`${prefix}-ab-${j}-${i}`);
      nL.push(`${prefix}-l-${j}-${i}`);
      timing.push(vj);
      delays.push(`calc(-1s * var(${vProp}, 0))`);
    }
  }
  const buProps = [0, 1, 2, 3].map((i) => `@property --${prefix}-bu${i} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  const buDecls = [0, 1, 2, 3].map((i) => `--${prefix}-bu${i}: ${uExprs[i]};`).join(' ');
  const durs = nAb.map(() => '1s').join(', ');
  return [
    ...buProps,
    ...kfAb,
    ...kfL,
    `${abSelector}, ${lSelector} { ${buDecls} color: oklab(0 0 0); animation-duration: ${durs}; animation-timing-function: ${timing.join(', ')}; animation-delay: ${delays.join(', ')}; animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    `${abSelector} { animation-name: ${nAb.join(', ')}; }`,
    `${lSelector} { animation-name: ${nL.join(', ')}; }`,
    `${abSelector} > span, ${lSelector} > span { background-color: oklab(from currentcolor l a b); }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 23. Single-element zero-trig complex linear algebra (Mobius, Quadratic, 4-pt DFT)
// ---------------------------------------------------------------------------

export function evalComplexLinearJs(op, args) {
  if (op === 'mobius') {
    const { a, b, c, d, z } = args;
    const cm = ([x, y], [u, v]) => [x * u - y * v, x * v + y * u];
    const num = [cm(a, z)[0] + b[0], cm(a, z)[1] + b[1]];
    const den = [cm(c, z)[0] + d[0], cm(c, z)[1] + d[1]];
    const m = den[0] * den[0] + den[1] * den[1];
    return [(num[0] * den[0] + num[1] * den[1]) / m, (num[1] * den[0] - num[0] * den[1]) / m];
  }
  if (op === 'quadratic') {
    const { a, b, c } = args;
    const D = b * b - 4 * a * c;
    return D >= 0 ? [(-b + Math.sqrt(D)) / (2 * a), 0] : [-b / (2 * a), Math.sqrt(-D) / (2 * a)];
  }
  if (op === 'dft4') {
    const { x, k = 1 } = args;
    let re = 0, im = 0;
    for (let n = 0; n < 4; n++) {
      const ang = (-Math.PI / 2) * k * n;
      const co = Math.round(Math.cos(ang)), si = Math.round(Math.sin(ang));
      re += x[n][0] * co - x[n][1] * si;
      im += x[n][0] * si + x[n][1] * co;
    }
    return [re, im];
  }
  throw new RangeError(`gpu-lut: unknown complex linear op ${op}`);
}

export function compileComplexLinearAlu({
  selector = '.gamut-clinalg',
  outputProp = 'color',
  op = 'mobius',
  aProp = '--za', bProp = '--zb', cProp = '--zc', dProp = '--zd', zProp = '--zz',
  qaProp = '--qa', qbProp = '--qb', qcProp = '--qc',
  xProps = ['--x0', '--x1', '--x2', '--x3'],
  bin = 1,
} = {}) {
  const polarOut = (p1, p2) => `oklab(from oklch(from color-mix(in oklch shorter hue, var(${p1}), var(${p2})) 0.5 calc(exp((l - 0.5) * 40)) calc(h * 4)) l a b)`;
  if (op === 'mobius') {
    return `${selector} { --gamut--cm1: oklch(from var(${aProp}) calc(0.5 + log(c) / 20) 0.1 calc(h / 2)); --gamut--cm2: oklch(from var(${zProp}) calc(0.5 + log(c) / 20) 0.1 calc(h / 2)); --gamut--caz: ${polarOut('--gamut--cm1', '--gamut--cm2')}; --gamut--cnum: oklab(from color-mix(in oklab, var(--gamut--caz), var(${bProp})) 0.5 calc(a * 2) calc(b * 2)); --gamut--cm3: oklch(from var(${cProp}) calc(0.5 + log(c) / 20) 0.1 calc(h / 2)); --gamut--ccz: ${polarOut('--gamut--cm3', '--gamut--cm2')}; --gamut--cden: oklab(from color-mix(in oklab, var(--gamut--ccz), var(${dProp})) 0.5 calc(a * 2) calc(b * 2)); --gamut--cd1: oklch(from var(--gamut--cnum) calc(0.5 + log(c) / 20) 0.1 calc(h / 2)); --gamut--cd2: oklch(from var(--gamut--cden) calc(0.5 - log(c) / 20) 0.1 calc((360 - h) / 2)); ${outputProp}: ${polarOut('--gamut--cd1', '--gamut--cd2')}; }`;
  }
  if (op === 'quadratic') {
    return `${selector} { --gamut--qd: oklab(0.5 calc(var(${qbProp}) * var(${qbProp}) - 4 * var(${qaProp}) * var(${qcProp})) 0); --gamut--qs: oklab(from oklch(from var(--gamut--qd) 0.5 sqrt(c) calc(h / 2)) l a b); ${outputProp}: oklab(from var(--gamut--qs) 0.5 calc((-1 * var(${qbProp}) + a) / (2 * var(${qaProp}))) calc(b / (2 * var(${qaProp})))); }`;
  }
  if (op === 'dft4') {
    const k = ((bin % 4) + 4) % 4;
    const rot = (p, n) => {
      const deg = ((-90 * k * n) % 360 + 360) % 360;
      return deg === 0 ? `var(${p})` : `oklab(from oklch(from var(${p}) l c calc(h + ${deg})) l a b)`;
    };
    return `${selector} { --gamut--dt0: ${rot(xProps[0], 0)}; --gamut--dt1: ${rot(xProps[1], 1)}; --gamut--dt2: ${rot(xProps[2], 2)}; --gamut--dt3: ${rot(xProps[3], 3)}; ${outputProp}: oklab(from color-mix(in oklab, color-mix(in oklab, var(--gamut--dt0), var(--gamut--dt1)), color-mix(in oklab, var(--gamut--dt2), var(--gamut--dt3))) 0.5 calc(a * 4) calc(b * 4)); }`;
  }
  throw new RangeError(`gpu-lut: unknown complex linear op ${op}`);
}

// ---------------------------------------------------------------------------
// 24. WebKit-safe live SVG GPU flood-color / lighting-color uniform & add bus
// ---------------------------------------------------------------------------

export function compileLiveSvgFloodBus({
  id = 'gamut-live-flood',
  mode = 'flood',
  colorProp = '--gamut-flood-c',
  terms = null,
  prefix = 'gamut-fl',
} = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('gpu-lut: expected a valid filter id');
  if (mode === 'flood') {
    return {
      id,
      css: '',
      filterXml: `<filter id="${id}" color-interpolation-filters="sRGB"><feFlood style="flood-color: var(${colorProp})" flood-opacity="1"/></filter>`,
    };
  }
  if (mode === 'lighting') {
    return {
      id,
      css: '',
      filterXml: `<filter id="${id}" color-interpolation-filters="sRGB"><feDiffuseLighting style="lighting-color: var(${colorProp})" surfaceScale="0" diffuseConstant="1"><feDistantLight azimuth="0" elevation="90"/></feDiffuseLighting></filter>`,
    };
  }
  if (mode === 'add') {
    if (!Array.isArray(terms) || !terms.length) throw new RangeError('gpu-lut: terms must be non-empty for add mode');
    const elId = `${id}-prim`;
    const kfs = terms.map(({ colorProp: cp, color }, i) => `@keyframes ${prefix}-${i} { from { flood-color: rgb(0 0 0); } to { flood-color: ${cp ? `var(${cp})` : color}; } }`);
    const names = terms.map((_, i) => `${prefix}-${i}`).join(', ');
    const durs = terms.map(() => '1s').join(', ');
    const eases = terms.map(() => 'linear').join(', ');
    const delays = terms.map(({ weightProp, weight = 1 }) => (weightProp ? `calc(-1s * var(${weightProp}))` : `${-weight}s`)).join(', ');
    const css = [
      ...kfs,
      `#${elId} { flood-color: rgb(0 0 0); animation-name: ${names}; animation-duration: ${durs}; animation-timing-function: ${eases}; animation-delay: ${delays}; animation-play-state: paused; animation-fill-mode: both; animation-composition: add; }`,
    ].join('\n');
    const filterXml = `<filter id="${id}" color-interpolation-filters="sRGB"><feFlood id="${elId}" flood-opacity="1"/></filter>`;
    return { id, css, filterXml };
  }
  throw new RangeError(`gpu-lut: unknown live SVG flood mode ${mode}`);
}

// ---------------------------------------------------------------------------
// 25. Zero-@property zero-var() multi-gamut closed-form analytic GMA


// ---------------------------------------------------------------------------

const CFG_OK_MATS = {
  srgb: [
    [4.0767416621, -3.3077115913, 0.2309699292],
    [-1.2684380046, 2.6097574011, -0.3413193965],
    [-0.0041960863, -0.7034186147, 1.7076147010],
  ],
  'display-p3': [
    [3.1277689714, -2.2571357626, 0.1293667912],
    [-1.0910090184, 2.4133317103, -0.3223226919],
    [-0.0260108019, -0.5080413317, 1.5340521336],
  ],
  'a98-rgb': [
    [2.5540368386, -1.6219761807, 0.0679393421],
    [-1.2684379733, 2.6097573493, -0.3413193760],
    [-0.0562347359, -0.5670418396, 1.6232765755],
  ],
};
const CFG_SRGB_TO_A98 = [
  [0.7151256069, 0.2848743931, 0],
  [0, 1, 0],
  [0, 0.0411619485, 0.9588380515],
];

export function compileClosedFormGma({
  dest = 'srgb',
  steps = 2,
  mode = 'newton',
  prefix = 'gamut-cfg',
} = {}) {
  if (!CFG_OK_MATS[dest]) throw new RangeError(`gpu-lut: unsupported dest "${dest}" (srgb, display-p3, a98-rgb)`);
  if (!['ray', 'newton'].includes(mode)) throw new RangeError(`gpu-lut: mode must be "ray" or "newton", got "${mode}"`);
  if (steps < 1 || steps > 4) throw new RangeError(`gpu-lut: steps must be 1..4, got ${steps}`);
  const fmtTerm = (w, expr, first) => {
    const s = +Math.abs(w).toFixed(10);
    if (first) return w < 0 ? `-1 * ${s} * ${expr}` : `${s} * ${expr}`;
    return w < 0 ? `- ${s} * ${expr}` : `+ ${s} * ${expr}`;
  };
  const fmtLin = (row, vars) => {
    const t = [];
    for (let i = 0; i < 3; i++) if (Math.abs(row[i]) >= 1e-12) t.push(fmtTerm(row[i], vars[i], t.length === 0));
    return `(${t.join(' ')})`;
  };
  const g0 = '(alpha * alpha * alpha)';
  const tHi = (c) => `((1 - ${g0}) / max(1e-12, 1 - ${g0}, ${c} - ${g0}))`;
  const tLoL = (c) => `(${g0} / max(1e-12, ${g0}, ${g0} - ${c}))`;
  const tLoC = (c) => `(alpha / max(1e-12, alpha, alpha + pow(max(0, -1 * ${c}), 1 / 3)))`;
  const chs = dest === 'a98-rgb' ? [0, 1, 2].map((i) => fmtLin(CFG_SRGB_TO_A98[i], ['r', 'g', 'b'])) : ['r', 'g', 'b'];
  const seedSpace = dest === 'display-p3' ? 'display-p3-linear' : 'srgb-linear';
  const outSpace = dest === 'display-p3' ? 'display-p3-linear' : dest === 'a98-rgb' ? 'a98-rgb' : 'srgb-linear';

  const okRule = `.${prefix}-ok { color: oklab(from currentcolor l a b / clamp(0, l, 1)); }`;
  if (mode === 'ray') {
    const tRay = `min(1, ${chs.map((c) => `${tHi(c)}, ${tLoL(c)}`).join(', ')})`;
    const rayRule = `.${prefix}-out { color: color(from currentcolor ${seedSpace} ${['r', 'g', 'b'].map((c) => `calc(clamp(0, ${g0} + ${tRay} * (${c} - ${g0}), 1))`).join(' ')} / 1); }`;
    return {
      dest, mode, steps: 0, stages: 2,
      css: `${okRule}\n${rayRule}`,
      markup: (inner = '') => `<div class="${prefix}-ok"><div class="${prefix}-out">${inner}</div></div>`,
    };
  }
  const tHyb = `min(1, ${chs.map((c) => `${tHi(c)}, max(${tLoL(c)}, ${tLoC(c)})`).join(', ')})`;
  const dl = '(0.3963377774 * a + 0.2158037573 * b)';
  const dm = '(-0.1055613458 * a - 0.0638541728 * b)';
  const ds = '(-0.0894841775 * a - 1.2914855480 * b)';
  const lp = `(l + alpha * ${dl})`, mp = `(l + alpha * ${dm})`, sp = `(l + alpha * ${ds})`;
  const g0L = '(l * l * l)';
  const M = CFG_OK_MATS[dest];
  const nTerms = [];
  for (let i = 0; i < 3; i++) {
    const [w0, w1, w2] = M[i];
    const V = `(${fmtTerm(w0, `${lp} * ${lp} * ${lp}`, true)} ${fmtTerm(w1, `${mp} * ${mp} * ${mp}`, false)} ${fmtTerm(w2, `${sp} * ${sp} * ${sp}`, false)})`;
    const D = `(3 * (${fmtTerm(w0, `${dl} * ${lp} * ${lp}`, true)} ${fmtTerm(w1, `${dm} * ${mp} * ${mp}`, false)} ${fmtTerm(w2, `${ds} * ${sp} * ${sp}`, false)}))`;
    nTerms.push(
      `(alpha + (1 - ${V}) / max(1e-9, ${D}, clamp(0, sign(${V} - 1), 1) * (${V} - ${g0L}) / max(1e-6, alpha)))`,
      `(alpha + ${V} / max(1e-9, -1 * ${D}, clamp(0, sign(-1 * ${V}), 1) * (${g0L} - ${V}) / max(1e-6, alpha)))`,
    );
  }
  const tNewton = `clamp(0, sign(alpha), 1) * min(1, ${nTerms.join(', ')})`;
  const css = [
    okRule,
    `.${prefix}-t0 { color: color(from currentcolor ${seedSpace} r g b / calc(clamp(0, ${tHyb}, 1))); }`,
    `.${prefix}-step { color: oklab(from currentcolor l a b / calc(clamp(0, ${tNewton}, 1))); }`,
    `.${prefix}-out { color: color(from oklab(from currentcolor l calc(a * alpha) calc(b * alpha) / 1) ${outSpace} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1); }`,
  ].join('\n');
  const markup = (inner = '') => {
    let body = `<div class="${prefix}-out">${inner}</div>`;
    for (let k = 0; k < steps; k++) body = `<div class="${prefix}-step">${body}</div>`;
    return `<div class="${prefix}-ok"><div class="${prefix}-t0">${body}</div></div>`;
  };
  return { dest, mode, steps, stages: steps + 3, css, markup };
}

// ---------------------------------------------------------------------------
// 26. Zero-@property zero-calc() box-shadow animation-composition: accumulate
//     parallel vector ALU (up to 1,024 shadows = 7,168 lanes on one element)

// ---------------------------------------------------------------------------

export function compileShadowVectorAlu({
  selector = '.gamut-shadow-alu',
  prefix = 'gamut-sa',
  base,
  layers,
  weights,
} = {}) {
  if (!Array.isArray(base) || !base.length) throw new RangeError('gpu-lut: base must be a non-empty array of [x,y,blur,spread,r,g,b]');
  if (!Array.isArray(layers) || !layers.length) throw new RangeError('gpu-lut: layers must be a non-empty array of shadow lists');
  const n = base.length;
  const shFmt = (s) => `${s[0]}px ${s[1]}px ${s[2]}px ${s[3]}px rgb(${s[4]} ${s[5]} ${s[6]})`;
  const shList = (arr) => arr.map(shFmt).join(', ');
  const zero = shList(Array.from({ length: n }, () => [0, 0, 0, 0, 0, 0, 0]));
  const kfs = layers.map((layer, j) => {
    if (layer.length !== n) throw new RangeError(`gpu-lut: layer ${j} length ${layer.length} != base length ${n}`);
    return `@keyframes ${prefix}-${j} { from { box-shadow: ${zero}; } to { box-shadow: ${shList(layer)}; } }`;
  });
  const ws = weights ?? layers.map(() => 1);
  const anims = layers.map((_, j) => `${prefix}-${j} 100s linear ${-ws[j] * 100}s paused both`).join(', ');
  const css = [
    ...kfs,
    `${selector} { display: block; visibility: hidden; width: 0; height: 0; box-shadow: ${shList(base)}; animation: ${anims}; animation-composition: accumulate; }`,
  ].join('\n');
  return { css, shadows: n, lanes: n * 7, layers: layers.length };
}
