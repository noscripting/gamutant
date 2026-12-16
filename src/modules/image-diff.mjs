// compileImageDiff(): one SVG filter that compares two images pixel by pixel on the GPU, with no script: |A - B| by
// feBlend difference, amplified by a whole-number gain, summed over the three channels, binned to a false-color
// heatmap, and striped where A clips. A build-time generator: it returns the filter and the CSS that puts it on a box.
//
// Every step keeps off the engines' rounding edges, so all three paint the same bytes

// - feBlend difference and multiply of bytes are exact; the gain is a whole number (feComponentTransfer slope), and
//   the channels are summed by whole-number feColorMatrix rows, each clamped at 255;
// - the heat bins are a discrete table: bin floor(m * n / 255) of the summed byte m. With n coprime to 255 no byte
//   but 0 and 255 sits on an edge, so n is 2, 4, 7, 8, 11, 13, 14 or 16;
// - the clip mask is a discrete table of 256 entries: entry floor(v * 256 / 255), which is v itself for every byte
//   (v / 255 is never a whole number's distance from an edge), so any threshold from 1 to 255 is exact;
// - the stripes are an 8-pixel tile repeated by feTile, white on its diagonal half;
// - a heat color is written as its byte plus a quarter, over 255: Chrome truncates a table value to a byte (234 / 255
//   at six figures painted 233), the others round, and both land on the byte;
// - every region is the box's (objectBoundingBox): WebKit put userSpaceOnUse regions at the page's origin, not the box's.
// The images are read in sRGB (color-interpolation-filters), untagged or sRGB-tagged bytes as they are.
export const IMAGE_DIFF_PALETTE = Object.freeze([[0, 0, 0.2], [0, 0, 0.6], [0, 0.4, 1], [0, 0.8, 0.6], [0.6, 1, 0], [1, 0.8, 0], [1, 0.4, 0], [1, 0, 0]].map(Object.freeze));
const COPRIME = [2, 4, 7, 8, 11, 13, 14, 16];
const TILE = 8;

// an untagged 24-bit BMP: the same bytes in every engine
function bmp(w, h, at) {
  const row = (w * 3 + 3) & ~3, b = new Uint8Array(54 + row * h), v = new DataView(b.buffer);
  b[0] = 0x42; b[1] = 0x4d; v.setUint32(2, b.length, true); v.setUint32(10, 54, true); v.setUint32(14, 40, true); v.setInt32(18, w, true); v.setInt32(22, h, true);
  v.setUint16(26, 1, true); v.setUint16(28, 24, true); v.setUint32(34, row * h, true);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, bl] = at(x, y), o = 54 + (h - 1 - y) * row + x * 3; b[o] = bl; b[o + 1] = g; b[o + 2] = r; }
  let s = ''; for (const c of b) s += String.fromCharCode(c);
  return `data:image/bmp;base64,${btoa(s)}`;
}
const fmt = (n) => String(+n.toFixed(6));
const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * @param {object} o
 * @param {string} o.a  the first image's URL (the one whose clipping is striped)
 * @param {string} o.b  the second image's URL
 * @param {number} o.width  the images' width in CSS pixels
 * @param {number} o.height  their height
 * @param {number} [o.gain]  whole number from 1 to 255 the difference is multiplied by (10)
 * @param {number|false} [o.clip]  a channel of A at or over this byte (1 to 255) is clipped (252); false: no stripes
 * @param {number[][]} [o.palette]  the heat colors, rgb 0..1, from no difference to the most: 2, 4, 7, 8, 11, 13, 14 or 16
 * @param {string} [o.id]  the filter's id and the class that puts it on a box
 */
export function compileImageDiff({ a, b, width, height, gain = 10, clip = 252, palette = IMAGE_DIFF_PALETTE, id = 'gamut-image-diff' } = {}) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) throw new TypeError('compileImageDiff: a and b are image URLs');
  if (![width, height].every((v) => Number.isInteger(v) && v >= 1 && v <= 16384)) throw new RangeError('compileImageDiff: width and height are whole numbers of CSS pixels, 1 to 16384');
  if (!Number.isInteger(gain) || gain < 1 || gain > 255) throw new RangeError('compileImageDiff: gain is a whole number from 1 to 255');
  if (clip !== false && !(Number.isInteger(clip) && clip >= 1 && clip <= 255)) throw new RangeError('compileImageDiff: clip is a byte from 1 to 255, or false');
  if (!Array.isArray(palette) || !COPRIME.includes(palette.length) || palette.some((c) => !Array.isArray(c) || c.length !== 3 || !c.every((v) => v >= 0 && v <= 1)))
    throw new RangeError(`compileImageDiff: palette is ${COPRIME.join(', ')} colors, rgb 0 to 1 (a length coprime to 255 puts no byte on a bin's edge)`);
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('compileImageDiff: id is a name');
  const fn = (f) => ['R', 'G', 'B'].map((c, i) => `<feFunc${c} ${f(i)}/>`).join('');
  const img = (src, r, w = 1, h = 1) => `<feImage href="${attr(src)}" x="0" y="0" width="${fmt(w)}" height="${fmt(h)}" preserveAspectRatio="none" result="${r}"/>`;
  const SUM = '1 1 1 0 0 1 1 1 0 0 1 1 1 0 0 0 0 0 1 0';
  const tile = bmp(TILE, TILE, (x, y) => ((x + y) % TILE < TILE / 2 ? [255, 255, 255] : [0, 0, 0]));
  const prims = [
    img(a, 'a'), img(b, 'b'),
    '<feBlend mode="difference" in="a" in2="b" result="d"/>',
    `<feComponentTransfer in="d" result="g">${fn(() => `type="linear" slope="${gain}"`)}</feComponentTransfer>`,
    `<feColorMatrix in="g" type="matrix" values="${SUM}" result="m"/>`,
    `<feComponentTransfer in="m" result="heat">${fn((i) => `type="discrete" tableValues="${palette.map((p) => { const b = Math.round(p[i] * 255); return b === 255 ? '1' : String(+((b + 0.25) / 255).toFixed(8)); }).join(' ')}"`)}</feComponentTransfer>`,
  ];
  if (clip !== false) prims.push(
    `<feComponentTransfer in="a" result="hi">${fn(() => `type="discrete" tableValues="${Array.from({ length: 256 }, (_, v) => (v >= clip ? 1 : 0)).join(' ')}"`)}</feComponentTransfer>`,
    `<feColorMatrix in="hi" type="matrix" values="${SUM}" result="clip"/>`,
    img(tile, 't', TILE / width, TILE / height), '<feTile in="t" result="z"/>',
    '<feBlend mode="multiply" in="clip" in2="z" result="cz"/>',
    `<feComponentTransfer in="cz" result="mask">${fn(() => 'type="table" tableValues="1 0"')}</feComponentTransfer>`,
    '<feBlend mode="multiply" in="heat" in2="mask"/>',
  );
  const svg = `<svg width="0" height="0" style="position: absolute" aria-hidden="true"><filter id="${id}" filterUnits="objectBoundingBox" primitiveUnits="objectBoundingBox" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">${prims.join('')}</filter></svg>`;
  const css = `.${id} { width: ${width}px; height: ${height}px; background: #000; filter: url(#${id}); }`;
  // the bytes it paints for a pixel of A and of B, at (x, y)
  const model = (pa, pb, x, y) => {
    const m = Math.min(255, pa.reduce((s, v, i) => s + Math.min(255, gain * Math.abs(v - pb[i])), 0));
    const heat = palette[Math.min(palette.length - 1, Math.floor((m * palette.length) / 255))].map((v) => Math.round(v * 255));
    if (clip === false) return heat;
    const clipped = pa.some((v) => v >= clip), white = (x % TILE + y % TILE) % TILE < TILE / 2;
    return clipped && white ? [0, 0, 0] : heat;
  };
  return { svg, css, markup: (attrs = '') => `<div class="${id}"${attrs ? ` ${attrs}` : ''}></div>`, model, primitives: prims.length };
}
