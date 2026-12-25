// compileLiveLut(): a 16x16x16 table applied by an SVG filter to a live CSS color, with no style math. The color
// enters as <feFlood style="flood-color: var(--gamut-in)"> (one flood, or two joined into a gradient by an alpha
// ramp), or the filter takes SourceGraphic and grades an image. A build-time generator: it returns the filter and
// the markup that holds it.
//
// compileGpuLut16Trilinear() (gpu-lut.mjs) keeps each blue slice as a 30 px picture already blended along red and
// green, and <feDisplacementMap> reads it at the nearest pixel, so a color lands up to half a pixel from where it

// oklab-alpha-transplant.mjs). For floods and fixed images the atlas holds the table's nodes themselves, two pixels a node, and the filter
// reads the eight corners of the cell and blends them:
//   - a 256-entry discrete table turns a channel's byte into its node's address (4 n + 1, so that half of it plus
//     half of the coordinate ramp is a whole byte and the read lands on the line between the node's two pixels,
//     whichever way an engine rounds), a second one into the next node's;
//   - eight <feDisplacementMap>, one a corner; seven blends, each two <feBlend mode="multiply"> and a sum, with weights from a
//     third table ((byte - 17 n) / 17: 255 is 15 x 17, so the weights are exact).
// The table is the limit of what it shows: the nodes are bytes, and each blend rounds to a byte.
import { encodeRgbaPngUri, evalGpuLut16TrilinearJs, makeProceduralRampUri } from './gpu-lut.mjs';
import { LUT_FORMULAS } from './lut.mjs';
import { solveSoftProofJs, PRESS_PROFILES } from './soft-proof-eval.mjs';
import { iccSrgbMap } from './icc-eval.mjs';

const W = 128, G = 16;
const toLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGam = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055), cl = (v) => Math.min(1, Math.max(0, v));
// The gamut alarm and the DeltaE heatmap of .gamut-soft-proof (modules/dag/bundles/spectral.mjs, the same numbers), for
// a picture. de is the press's distance from the color asked for. A 16-point table cannot hold either as colors (an
// edge, a steep colormap: 33 and 87 of an 8-bit step off at worst), so the table holds de itself, de / 20 as a gray,
// and what is drawn comes after the lookup, from 256-entry tables of the interpolated de:
//   heatmap  de through the colormap;
//   alarm    a mask, 0 at `threshold` and 1 at threshold + scale (scale 0: a step), that lays `color` over the pixel.
const DE_MAX = 20, deOf = (rgb, press) => solveSoftProofJs(rgb.map((v) => toLin(cl(v))), { press }).oogDe;
const heatOfDe = (de) => [Math.min(1, Math.max(0.01, (de - 6) / 8)), Math.min(0.9, Math.max(0.01, Math.min((de - 1) / 5, (18 - de) / 8))),
  Math.min(1, Math.max(0.01, Math.max(0.08 * (1 - de / 4), 1 - Math.abs(de - 3) / 4, (de - 16) / 8)))].map(toGam);
const maskOfDe = (de, { threshold = 1.5, scale = 15 } = {}) => (scale > 0 ? cl((de - threshold) / scale) : de > threshold ? 1 : 0);
const ALARM = Object.freeze({ threshold: 1.5, scale: 15, color: Object.freeze([255, 0, 204]) });
export const softProofHeatmap = (rgb, { press = 'fogra39' } = {}) => heatOfDe(deOf(rgb, press));
export const softProofAlarm = (rgb, { press = 'fogra39', ...al } = {}) => { const o = { ...ALARM, ...al }, m = maskOfDe(deOf(rgb, press), o); return rgb.map((v, i) => cl(v) * (1 - m) + (o.color[i] / 255) * m); };
const POST = { 'soft-proof-alarm': 'alarm', 'soft-proof-heatmap': 'heatmap' };
// sRGB in 0..1 in, sRGB in 0..1 out
export const LIVE_LUT_PRESETS = Object.freeze({
  ...Object.fromEntries(Object.keys(PRESS_PROFILES).map((p) => [p === 'fogra39' ? 'soft-proof' : `soft-proof-${p}`, (rgb) => solveSoftProofJs(rgb.map(toLin), { press: p }).srgb])),
  ...Object.fromEntries(Object.entries(LUT_FORMULAS).map(([k, f]) => [`lut-${k}`, f])),
  'soft-proof-alarm': (rgb) => softProofAlarm(rgb), 'soft-proof-heatmap': (rgb) => softProofHeatmap(rgb),
});
// the table's own trilinear value for a color in bytes: what the filter is held to
export const evalLiveLutJs = (rgbBytes, cube) => evalGpuLut16TrilinearJs(rgbBytes, cube);

function parseCube16(text) {
  let size = 0; const rows = [];
  for (const raw of String(text).replace(/^﻿/, '').split(/\r\n?|\n/)) {
    const line = raw.split('#', 1)[0].trim(); if (!line) continue;
    const f = line.split(/\s+/);
    if (f[0] === 'LUT_3D_SIZE') { size = +f[1]; continue; }
    if (/^[A-Z_]/.test(f[0])) { if (/^DOMAIN_(MIN|MAX)$/.test(f[0]) && f.slice(1).join(' ') !== (f[0] === 'DOMAIN_MIN' ? '0 0 0' : '1 1 1') && f.slice(1).map(Number).join(' ') !== (f[0] === 'DOMAIN_MIN' ? '0 0 0' : '1 1 1')) throw new RangeError('compileLiveLut: a .cube over a domain other than 0 to 1 is not read'); continue; }
    const v = f.map(Number); if (v.length !== 3 || !v.every(Number.isFinite)) throw new SyntaxError(`compileLiveLut: not a .cube row: ${line}`);
    rows.push(v);
  }
  if (size < 2 || rows.length !== size ** 3) throw new SyntaxError(`compileLiveLut: the .cube has ${rows.length} rows for LUT_3D_SIZE ${size}`);
  const at = (r, g, b) => rows[(b * size + g) * size + r], M = size - 1;
  // resampled to 16 points by its own trilinear value (a 16-point cube is taken as it is)
  return (rgb) => { const q = rgb.map((v) => Math.min(M, Math.max(0, v * M))), i = q.map((v) => Math.min(M - 1, Math.floor(v))), f = q.map((v, k) => v - i[k]);
    return [0, 1, 2].map((k) => { let s = 0; for (let m = 0; m < 8; m++) s += ((m & 1) ? f[0] : 1 - f[0]) * ((m & 2) ? f[1] : 1 - f[1]) * ((m & 4) ? f[2] : 1 - f[2]) * at(i[0] + (m & 1), i[1] + ((m >> 1) & 1), i[2] + ((m >> 2) & 1))[k]; return s; }); };
}

const n0 = (b) => Math.min(G - 2, Math.floor(b / 17));
// a quarter of a step above the byte meant: Chrome 159 truncates a table value to its byte (1/255 written as .00392
// reads 0), an engine that rounds still lands on it
const table = (fn) => Array.from({ length: 256 }, (_, b) => String(+(Math.min(255, fn(b) + 0.25) / 255).toFixed(5)).replace(/^0\./, '.')).join(' ');
const T = {
  lo: table((b) => 4 * n0(b) + 1), hi: table((b) => 4 * (n0(b) + 1) + 1), // a node's address along red or green
  w1: table((b) => (255 * (b - 17 * n0(b))) / 17), w0: table((b) => 255 - (255 * (b - 17 * n0(b))) / 17),
  x0: table((b) => 64 * (n0(b) & 3)), y0: table((b) => 64 * (n0(b) >> 2)), x1: table((b) => 64 * ((n0(b) + 1) & 3)), y1: table((b) => 64 * ((n0(b) + 1) >> 2)),
};
const ct = (input, result, r, g, b = '0') => `<feComponentTransfer in="${input}" result="${result}"><feFuncR type="discrete" tableValues="${r}"/><feFuncG type="discrete" tableValues="${g}"/><feFuncB type="discrete" tableValues="${b}"/><feFuncA type="discrete" tableValues="1"/></feComponentTransfer>`;
const arith = (a, b, k, result) => `<feComposite in="${a}" in2="${b}" operator="arithmetic" k1="${k[0]}" k2="${k[1]}" k3="${k[2]}" k4="${k[3]}"${result ? ` result="${result}"` : ''}/>`;
const spread = (input, ch, result) => { const row = [0, 1, 2].map((i) => (i === ch ? 1 : 0)).join(' '); return `<feColorMatrix in="${input}" type="matrix" values="${row} 0 0  ${row} 0 0  ${row} 0 0  0 0 0 0 1" result="${result}"/>`; };

// Each red-green corner fits in a byte. Fetch the 16 blue planes with component
// tables. Two disjoint sets of masks select the even and odd neighbors. Using
// only opaque or empty masks keeps intermediate products out of the lookup.
function planeCorners(nodes, gray) {
  const p = [], src = 'SourceGraphic';
  const red = [0, 1].map(k => table(b => n0(b) + k));
  const green = [0, 1].map(k => table(b => 16 * (n0(b) + k)));
  const corners = ['00', '10', '01', '11'];
  const matrix = (input, out, rows) => `<feColorMatrix in="${input}" values="${rows}" result="${out}"/>`;
  for (const c of corners) {
    p.push(ct(src, 'i' + c, red[c[0]], green[c[1]]),
      matrix('i' + c, 'j' + c, '1 1 0 0 0  1 1 0 0 0  1 1 0 0 0  0 0 0 0 1'));
  }
  p.push(matrix(src, 'blue', '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0'));
  for (let b = 0; b < 16; b++) {
    const mask = Array.from({ length: 256 }, (_, i) => +(b === n0(i) || b === n0(i) + 1)).join(' ');
    p.push(`<feComponentTransfer in="blue" result="m${b}"><feFuncA type="discrete" tableValues="${mask}"/></feComponentTransfer>`);
    // A thousandth is .255 byte. Round upward so both truncation and
    // rounding read the node. Emit each plane once in the generator.
    const channels = (gray ? [0] : [0, 1, 2]).map(k => Array.from({ length: 256 }, (_, i) => {
      const byte = Math.round(nodes[(b * 256 + i) * 3 + k]);
      return String(Math.ceil(byte * 1000 / 255) / 1000).replace(/^0\./, '.');
    }).join(' '));
    for (const c of corners) p.push(ct('j' + c, 'v', ...(gray ? [channels[0], '0', '0'] : channels)),
      `<feComposite in="v" in2="m${b}" operator="in" result="q${c}-${b}"/>`);
  }
  for (const k of [0, 1]) {
    // When the lower plane is odd, swap the two blue weights.
    const t = table(i => Math.abs(k * 255 - 15 * (i - 17 * n0(i))));
    const u = table(i => Math.abs((k ^ (n0(i) & 1)) * 255 - 15 * (i - 17 * n0(i))));
    if (gray) {
      const wName = 'r' + (1 - k);
      p.push(ct(src, wName, t, t, u), spread(wName, 1, 'g' + (1 - k)), spread(wName, 2, 'b' + (1 - k)));
    } else {
      p.push(ct(src, 'w', t, t, u), ...['r', 'g', 'b'].map((ch, i) => spread('w', i, ch + (1 - k))));
    }
  }
  for (const s of [0, 1]) {
    for (const c of corners) {
      const planes = Array.from({ length: 8 }, (_, i) => `<feMergeNode in="q${c}-${2*i+s}"/>`);
      p.push(`<feMerge result="s${c}${s}">${planes.join('')}</feMerge>`);
    }
  }
  return p;
}

// icc: the bytes of an ICC profile; the table is the profile's proof of sRGB (direction 'proof': to the device and
// back) or, for an RGB profile, its device numbers shown in sRGB (direction 'device'), at intent 0, 1 or 2.
// alarm: { threshold, scale, color: [r, g, b] in bytes } for the soft-proof-alarm preset (1.5, 15, #ff00cc).
export function compileLiveLut({ cube, lutFn, preset, icc, intent = 1, direction = 'proof', alarm, id = 'gamut-live-lut', inputs = ['--gamut-in'], source = false } = {}) {
  if ([cube, lutFn, preset, icc].filter((x) => x != null).length !== 1) throw new TypeError('compileLiveLut: give one of cube, lutFn, preset or icc');
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('compileLiveLut: id is a name');
  if (typeof source !== 'boolean' && !(typeof source === 'string' && source && !/["<>]/.test(source))) throw new TypeError('compileLiveLut: source is true (the element the filter is put on) or the address of a picture');
  if (!source && (inputs.length < 1 || inputs.length > 2 || inputs.some((p) => !/^--[\w-]+$/.test(p)))) throw new TypeError('compileLiveLut: inputs are one or two custom property names');
  let fn = lutFn;
  if (icc != null) fn = iccSrgbMap(icc, { intent, direction });
  const post = preset != null && Object.hasOwn(POST, preset) ? POST[preset] : null, al = { ...ALARM, ...alarm };
  if (post === 'alarm' && (!Array.isArray(al.color) || al.color.length !== 3 || !al.color.every((v) => v >= 0 && v <= 255) || !(al.scale >= 0) || !Number.isFinite(al.threshold))) throw new RangeError('compileLiveLut: alarm is { threshold, scale (0 or more), color: three bytes }');
  if (post) fn = (rgb) => { const g = Math.min(1, deOf(rgb, 'fogra39') / DE_MAX); return [g, g, g]; };
  else if (preset != null) { fn = LIVE_LUT_PRESETS[preset]; if (!fn) throw new RangeError(`compileLiveLut: no preset ${preset}; there are ${Object.keys(LIVE_LUT_PRESETS).join(', ')}`); }
  let nodes;
  if (cube != null && typeof cube !== 'string') { if (cube.length !== G ** 3 * 3) throw new RangeError(`compileLiveLut: a table is ${G ** 3 * 3} numbers in 0..255, blue outermost`); nodes = Float32Array.from(cube); }
  else {
    if (cube != null) fn = parseCube16(cube);
    nodes = new Float32Array(G ** 3 * 3);
    for (let b = 0; b < G; b++) for (let g = 0; g < G; g++) for (let r = 0; r < G; r++) nodes.set(fn([r / 15, g / 15, b / 15]).map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)), ((b * G + g) * G + r) * 3);
  }
  const src = typeof source === 'string' ? 'pic' : source ? 'SourceGraphic' : 'live';
  const times = (a, b, result) => `<feBlend in="${a}" in2="${b}" mode="multiply" result="${result}"/>`;
  const atlasCorners = () => {
    const node = (r, g, b) => { const o = ((b * G + g) * G + r) * 3; return [nodes[o], nodes[o + 1], nodes[o + 2]]; };
    // the atlas: slice b at tile (b & 3, b >> 2), node (r, g) the 2x2 pixels at (2 r, 2 g) of it
    const lutUri = encodeRgbaPngUri(W, W, (x, y) => [...node((x & 31) >> 1, (y & 31) >> 1, ((y >> 5) << 2) | (x >> 5)).map(Math.round), 255]);
    const rampUri = makeProceduralRampUri(W, W);
    const img = (uri, result) => `<feImage href="${uri}" xlink:href="${uri}" x="0" y="0" width="${W}" height="${W}" preserveAspectRatio="none" result="${result}"/>`;
    const flood = (p, result) => `<feFlood style="flood-color:var(${p})" flood-opacity="1" result="${result}"/>`;
    const live = typeof source === 'string' ? img(source, 'pic') : inputs.length === 1 ? flood(inputs[0], 'live')
      // two floods blended across the width by two opaque ramps and <feBlend mode="multiply"> (an alpha "in" then "over"
      // is cut down twice in Firefox 162)
      : flood(inputs[0], 'fa') + flood(inputs[1], 'fb') + img(encodeRgbaPngUri(W, W, (x) => { const t = Math.round((x / (W - 1)) * 255); return [t, 255 - t, 0, 255]; }), 'ft')
        + spread('ft', 0, 't1') + spread('ft', 1, 't0') + times('fa', 't0', 'fat') + times('fb', 't1', 'fbt') + arith('fat', 'fbt', [0, 1, 1, 0], 'live');
    const prims = [img(rampUri, 'ramp'), img(lutUri, 'lut'), live,
      // addresses of the four red-green corners, and of the two blue slices
      ct(src, 'i00', T.lo, T.lo), ct(src, 'i10', T.hi, T.lo), ct(src, 'i01', T.lo, T.hi), ct(src, 'i11', T.hi, T.hi),
      spread(src, 2, 'bbb'), ct('bbb', 'o0', T.x0, T.y0), ct('bbb', 'o1', T.x1, T.y1),
      // weights, each on all three channels
      ct(src, 'w1', T.w1, T.w1, T.w1), ct(src, 'w0', T.w0, T.w0, T.w0),
      ...[['w1', 'r1', 0], ['w0', 'r0', 0], ['w1', 'g1', 1], ['w0', 'g0', 1], ['w1', 'b1', 2], ['w0', 'b0', 2]].map(([w, name, ch]) => spread(w, ch, name))];
    for (const s of [0, 1]) {
      for (const c of ['00', '10', '01', '11']) prims.push(arith(`i${c}`, `o${s}`, [0, 1, 1, 0], `u${c}${s}`), arith(`u${c}${s}`, 'ramp', [0, 0.5, 0.5, 0], `d${c}${s}`),
        `<feDisplacementMap in="lut" in2="d${c}${s}" scale="255" xChannelSelector="R" yChannelSelector="G" result="s${c}${s}"/>`);
    }
    return prims;
  };
  let gray = true;
  for (let i = 0; i < nodes.length; i += 3) if (nodes[i] !== nodes[i + 1] || nodes[i] !== nodes[i + 2]) { gray = false; break; }
  const prims = source === true ? planeCorners(nodes, gray) : atlasCorners();
  // a product is <feBlend mode="multiply">, which rounds to the nearest byte in Chrome 159, WebKit 27.2 and Firefox 162;
  // <feComposite operator="arithmetic" k1="1"> cuts it down in WebKit and Firefox, a step a blend and three blends deep

  const lerp = (a, b, w, result) => times(a, `${w}0`, `${result || 'z'}a`) + times(b, `${w}1`, `${result || 'z'}b`) + arith(`${result || 'z'}a`, `${result || 'z'}b`, [0, 1, 1, 0], result);
  for (const s of [0, 1]) {
    prims.push(lerp(`s00${s}`, `s10${s}`, 'r', `a0${s}`), lerp(`s01${s}`, `s11${s}`, 'r', `a1${s}`), lerp(`a0${s}`, `a1${s}`, 'g', `c${s}`));
  }
  if (source === true && gray) {
    prims.push(lerp('c0', 'c1', 'b', 'de0'), spread('de0', 0, post ? 'de' : ''));
  } else {
    prims.push(lerp('c0', 'c1', 'b', post ? 'de' : ''));
  }
  // after the lookup: the interpolated de, a byte b for de = 20 b / 255, through 256-entry tables
  const deAt = (b) => (b * DE_MAX) / 255, maskByte = (b) => Math.round(255 * maskOfDe(deAt(b), al));
  if (post === 'heatmap') prims.push(ct('de', '', ...[0, 1, 2].map((c) => table((b) => Math.round(255 * heatOfDe(deAt(b))[c])))));
  if (post === 'alarm') { const m1 = table(maskByte), m0 = table((b) => 255 - maskByte(b));
    prims.push(ct('de', 'am', m1, m1, m1), ct('de', 'an', m0, m0, m0), `<feFlood flood-color="rgb(${al.color.map(Math.round).join(' ')})" flood-opacity="1" result="af"/>`,
      times(src, 'an', 'ax'), times('af', 'am', 'ay'), arith('ax', 'ay', [0, 1, 1, 0], '')); }
  const body = prims.join('').replace(/ result=""/g, '');
  const filter = (fid = id) => `<filter id="${fid}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${W}" color-interpolation-filters="sRGB">${body}</filter>`;
  // one swatch: the filter and a rect it paints, the colors set on the <svg> (a flood reads var() where the filter is)
  const markup = ({ id: fid = id, style = '', size = W } = {}) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"${style ? ` style="${style}"` : ''}><defs>${filter(fid)}</defs><rect width="${W}" height="${W}" fill="#000" filter="url(#${fid})"/></svg>`;
  // what is painted for a color in bytes. eval: the table's trilinear value in doubles (then the stage after the lookup).
  // evalBytes: the filter's own arithmetic, a product rounded to a byte, a blend two products and a sum
  // ({ raw: true }: the lookup's bytes, before the stage after it).
  const after = (v, rgb, q) => { if (!post) return v; const b = q ? v[0] : Math.min(255, Math.max(0, v[0]));
    if (post === 'heatmap') return heatOfDe(deAt(b)).map((x) => (q ? Math.round(255 * x) : 255 * x));
    const m = q ? maskByte(b) / 255 : maskOfDe(deAt(b), al); return rgb.map((x, i) => (q ? Math.min(255, Math.round(x * (1 - m)) + Math.round(al.color[i] * m)) : x * (1 - m) + al.color[i] * m)); };
  const evalBytes = (rgb, { raw = false } = {}) => { const n = rgb.map(n0), w = rgb.map((x, i) => 15 * (x - 17 * n[i])), P = (a, k) => Math.round((a * k) / 255), L = (a, b, k) => Math.min(255, P(a, 255 - k) + P(b, k));
    const v = [0, 1, 2].map((c) => { const at = (i, j, k) => nodes[(((n[2] + k) * G + n[1] + j) * G + n[0] + i) * 3 + c];
      return L(L(L(at(0, 0, 0), at(1, 0, 0), w[0]), L(at(0, 1, 0), at(1, 1, 0), w[0]), w[1]), L(L(at(0, 0, 1), at(1, 0, 1), w[0]), L(at(0, 1, 1), at(1, 1, 1), w[0]), w[1]), w[2]); }); return raw ? v : after(v, rgb, true); };
  return { id, filter, markup, cube: nodes, width: W, height: W, primitives: (body.match(/<fe(?!Func|MergeNode)/g) ?? []).length, bytes: filter().length, eval: (rgbBytes) => after(evalLiveLutJs(rgbBytes, nodes), rgbBytes, false), evalBytes,
    // for the two presets drawn after the lookup: what is painted where the lookup gives the byte `de` (de = 20 de / 255)
    post: post ? (de, rgbBytes) => after([de], rgbBytes, true) : null };
}
