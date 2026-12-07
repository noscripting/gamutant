// Minimal zero-dependency PNG encoder (RGBA8 + indexed palette PLTE/tRNS) and ASCII pixel-art / sprite-strip helpers.
import { asciiBytes, concatBytes, crc32, dataUri, deflateBest, u32be } from './v11-bytes.mjs';

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

export function pngChunk(type, data) {
  const tag = asciiBytes(type);
  const body = concatBytes([tag, data]);
  return concatBytes([u32be(data.length), body, u32be(crc32(body))]);
}

export function parseColor(input) {
  if (Array.isArray(input)) {
    return [input[0] ?? 0, input[1] ?? 0, input[2] ?? 0, input[3] ?? 255];
  }
  if (!input || input === 'transparent' || input === '.') return [0, 0, 0, 0];
  const h = String(input).trim().replace(/^#/, '');
  if (h.length === 3) {
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), 255];
  }
  if (h.length === 4) {
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), parseInt(h[3] + h[3], 16)];
  }
  if (h.length === 6) {
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 255];
  }
  if (h.length === 8) {
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), parseInt(h.slice(6, 8), 16)];
  }
  throw new Error(`uripack: unsupported color "${input}" (use #rgb, #rgba, #rrggbb, #rrggbbaa, [r,g,b,a], or null)`);
}

export function encodeRgbaPng(width, height, rgba, { compress = true } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`uripack: invalid PNG dimensions ${width}x${height}`);
  }
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new Error(`uripack: expected ${expected} RGBA bytes for ${width}x${height}, got ${rgba.length}`);
  }
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateBest(raw, { compress });
  return concatBytes([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))]);
}

// Indexed palette PNG (colorType 3, auto-picks 1/2/4/8-bit depth; emits PLTE and optional tRNS when any entry has alpha < 255).
export function encodeIndexedPng(width, height, indices, palette, { compress = true } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`uripack: invalid PNG dimensions ${width}x${height}`);
  }
  if (!palette.length || palette.length > 256) {
    throw new Error(`uripack: palette must have 1..256 entries (got ${palette.length})`);
  }
  if (indices.length !== width * height) {
    throw new Error(`uripack: expected ${width * height} pixel indices, got ${indices.length}`);
  }
  const rgbaPal = palette.map(parseColor);
  const bitDepth = rgbaPal.length <= 2 ? 1 : rgbaPal.length <= 4 ? 2 : rgbaPal.length <= 16 ? 4 : 8;
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr[8] = bitDepth;
  ihdr[9] = 3; // Indexed-color

  const plte = new Uint8Array(rgbaPal.length * 3);
  let lastAlpha = -1;
  for (let i = 0; i < rgbaPal.length; i++) {
    plte[i * 3] = rgbaPal[i][0];
    plte[i * 3 + 1] = rgbaPal[i][1];
    plte[i * 3 + 2] = rgbaPal[i][2];
    if (rgbaPal[i][3] < 255) lastAlpha = i;
  }
  const trns = lastAlpha >= 0 ? new Uint8Array(lastAlpha + 1) : null;
  if (trns) {
    for (let i = 0; i <= lastAlpha; i++) trns[i] = rgbaPal[i][3];
  }

  const rowBytes = Math.ceil((width * bitDepth) / 8);
  const raw = new Uint8Array((rowBytes + 1) * height);
  const perByte = 8 / bitDepth;
  const mask = (1 << bitDepth) - 1;
  for (let y = 0; y < height; y++) {
    const rowOff = y * (rowBytes + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const idx = indices[y * width + x] & mask;
      const bytePos = rowOff + 1 + Math.floor(x / perByte);
      const shift = 8 - bitDepth * ((x % perByte) + 1);
      raw[bytePos] |= idx << shift;
    }
  }
  const idat = deflateBest(raw, { compress });
  const chunks = [PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('PLTE', plte)];
  if (trns) chunks.push(pngChunk('tRNS', trns));
  chunks.push(pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0)));
  return concatBytes(chunks);
}

function normalizeRows(rows) {
  const list = typeof rows === 'string'
    ? rows.trim().split('\n').map((l) => l.trim()).filter(Boolean)
    : rows;
  if (!list.length) throw new Error('uripack: pixelArt expects non-empty rows');
  const height = list.length;
  const width = Math.max(...list.map((r) => r.length));
  return { list, width, height };
}

export function pixelArtPng(rows, palette = {}, { indexed = true, compress = true } = {}) {
  const { list, width, height } = normalizeRows(rows);
  const parsed = {};
  for (const [k, v] of Object.entries(palette)) parsed[k] = parseColor(v);

  if (indexed) {
    const palList = [[0, 0, 0, 0]];
    const keyToIdx = new Map([['.', 0], [' ', 0]]);
    for (const [k, c] of Object.entries(parsed)) {
      if (c[0] === 0 && c[1] === 0 && c[2] === 0 && c[3] === 0) {
        keyToIdx.set(k, 0);
      } else {
        keyToIdx.set(k, palList.length);
        palList.push(c);
      }
    }
    if (palList.length <= 256) {
      const indices = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) {
        const row = list[y];
        for (let x = 0; x < width; x++) {
          indices[y * width + x] = keyToIdx.get(row[x] ?? '.') ?? 0;
        }
      }
      return encodeIndexedPng(width, height, indices, palList, { compress });
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = list[y];
    for (let x = 0; x < width; x++) {
      const ch = row[x] ?? '.';
      const c = ch === '.' || ch === ' ' ? [0, 0, 0, 0] : (parsed[ch] ?? [0, 0, 0, 0]);
      const o = (y * width + x) * 4;
      rgba[o] = c[0];
      rgba[o + 1] = c[1];
      rgba[o + 2] = c[2];
      rgba[o + 3] = c[3];
    }
  }
  return encodeRgbaPng(width, height, rgba, { compress });
}

export function pixelArt(rows, palette = {}, opts = {}) {
  return dataUri('image/png', pixelArtPng(rows, palette, opts));
}

export function spriteStrip(frames, palette = {}, opts = {}) {
  if (!frames.length) throw new Error('uripack: spriteStrip expects at least one frame');
  const norm = frames.map(normalizeRows);
  const frameWidth = Math.max(...norm.map((f) => f.width));
  const height = Math.max(...norm.map((f) => f.height));
  const merged = Array.from({ length: height }, (_, y) =>
    norm.map((f) => (f.list[y] ?? '').padEnd(frameWidth, '.')).join(''),
  );
  const png = pixelArtPng(merged, palette, opts);
  return {
    png,
    uri: dataUri('image/png', png),
    width: frameWidth * frames.length,
    height,
    frameWidth,
    frames: frames.length,
  };
}
