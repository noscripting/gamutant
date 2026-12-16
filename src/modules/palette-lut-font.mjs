// A swatch is one em square, painted by one COLR layer. All glyphs
// reference the same outline. Only their CPAL indices differ.
import { cat, fromBytes, pack, toBase64 } from '../vendor/v01-binary.mjs';
import { buildBaseTables, packSfnt, packWoff } from '../vendor/v05-sfnt.mjs';
import { toWoff2 } from '../vendor/v06-woff2.mjs';

const rgbToBgra = (r, g, b, a = 255) => [b & 0xff, g & 0xff, r & 0xff, a & 0xff];
function buildColrCpal(bgraPalette, glyphs) {
  const numEntries = bgraPalette.length;
  const CPAL = cat([pack('HHHHI', 0, numEntries, 1, numEntries, 14), pack('H', 0), fromBytes(bgraPalette.flat())]);
  const sorted = [...glyphs].sort((a, b) => a.gid - b.gid);
  const baseRecs = [], layerRecs = [];
  for (const g of sorted) {
    baseRecs.push(pack('HHH', g.gid, layerRecs.length, g.layers.length));
    for (const [shapeGid, palIdx] of g.layers) layerRecs.push(pack('HH', shapeGid, palIdx));
  }
  const baseBuf = cat(baseRecs), layerBuf = cat(layerRecs);
  const COLR = cat([pack('HHIIH', 0, sorted.length, 14, 14 + baseBuf.length, layerRecs.length), baseBuf, layerBuf]);
  return { COLR, CPAL };
}
function buildFont({ format = 'woff', compress = true, ...opts }) {
  const tables = buildBaseTables(opts);
  if (format === 'ttf' || format === 'sfnt') return packSfnt(tables);
  if (format === 'woff2') return toWoff2(packSfnt(tables));
  return packWoff(tables, { compress });
}

// CPAL has only byte channels. Keep the original components for both
// CSS interpolation paths. The font alone gets a clipped sRGB fallback.
function swatch(color) {
  if (typeof color==='string' && /^color\(display-p3(?:\s+(?:\d*\.)?\d+){3}\)$/i.test(color)) {
    const p3=color.slice(6,-1).split(/\s+/).slice(1).map(Number);
    if (p3.every(v=>v<=1)) return {p3};
  }
  return bytes(color);
}
function fallback(c) {
  if (!c.p3) return c;
  const [r,g,b]=c.p3.map(x=>x<=.04045 ? x/12.92 : ((x+.055)/1.055)**2.4);
  // Display P3 to linear sRGB, D65 (also used by oklab-gpu).
  return [1.2249401763*r-.2249401763*g,1.0420569547*g-.0420569547*r,
    1.0982736002*b-.0196375546*r-.0786360456*g].map(x=>{
    const v=Math.min(1,Math.max(0,x));
    return Math.round(255*(v<=.0031308 ? 12.92*v : 1.055*v**(1/2.4)-.055));
  });
}

function bytes(color) {
  if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))
    return color.slice(1).match(/../g).map(x => parseInt(x, 16));
  if (Array.isArray(color) && color.length === 3 && [...color].every(x => Number.isInteger(x) && x >= 0 && x <= 255))
    return color.slice();
  throw new TypeError('Expected #rrggbb, three sRGB bytes or an opaque Display P3 literal');
}

export function compilePaletteLutFont(colors, options) {
  return palette(colors, options);
}

// A glyph advances by one cell and shares its layer outlines with every
// other column. CPAL indices stay in row order, including overrides.
export function compilePaletteGridFont(rows, { to, ...options } = {}) {
  const h=rows?.length, w=rows?.[0]?.length;
  function table(v) {
    if (!Array.isArray(v) || !Number.isInteger(h) || h<1 || h>16 ||
        !Number.isInteger(w) || w<1 || w>16 || v.length!==h ||
        !Array.from(v).every(row=>Array.isArray(row) && row.length===w))
      throw new RangeError('Expected matching rectangular palettes of 1 to 16 rows and columns');
    return Array.from(v, row=>Array.from(row)).flat();
  }
  return palette(table(rows), {...options, to:to===undefined ? undefined : table(to)}, h);
}

function palette(colors, { space = 'oklab', to, mix = 50, name } = {}, height) {
  if (!Array.isArray(colors) || !colors.length || colors.length > 256)
    throw new RangeError('Expected 1 to 256 swatches');
  if (to !== undefined && (!Array.isArray(to) || to.length !== colors.length))
    throw new RangeError('Expected a second palette of the same length');
  if (!['oklab', 'srgb', 'oklch'].includes(space) || !Number.isFinite(mix) || mix < 0 || mix > 100)
    throw new RangeError('Expected oklab, oklch or srgb and a percentage from 0 to 100');
  const a = Array.from(colors, swatch), b = to && Array.from(to, swatch), n = a.length;
  if (name === undefined) {
    // Give independent tables independent @font-face and palette names.
    let hash = 2166136261;
    for (const c of JSON.stringify([a, b, space, mix])) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
    name = (hash >>> 0).toString(36);
  }
  if (typeof name !== 'string' || !/^[a-z0-9_-]+$/i.test(name)) throw new TypeError('Invalid palette name');
  const family = (height ? 'gamut-grid-'+height+'-' : 'gamut-lut-') + name;
  const first = 0xe000;
  const h=height || 1, w=n/h, cell=height ? 100 : 1000;
  const rects=Array.from({length:h},(_,i)=>[0,cell*(h-1-i),cell,cell*(h-i)]);
  const font = buildFont({
    format: 'woff2', family: 'Ramp', advances: Array(w+h+1).fill(cell), upm: cell*h,
    shapes: [...Array(w+1).fill([0,0]), ...rects], segments: [[first,first+w-1,1-first]],
    extra: buildColrCpal(a.map(c=>rgbToBgra(...fallback(c))),Array.from({length:w},(_,i)=>({
      gid:i+1, layers:rects.map((_,j)=>[w+1+j,w*j+i]),
    }))),
  });
  const text=Array.from({length:w},(_,i)=>String.fromCodePoint(first+i)).join('');
  const css = [
    `@font-face{font-family:${family};src:url(data:font/woff2;base64,${toBase64(font)}) format("woff2")}`,
    `.${family}{font:${h}em/1 ${family};letter-spacing:0;white-space:pre;direction:ltr;unicode-bidi:isolate${height ? ';display:inline-block;vertical-align:top' : ''}}`,
  ];
  const wide=a.some(c=>c.p3);
  if (b || wide) {
    const rgb = c => c.p3 ? 'color(display-p3 '+c.p3.join(' ')+')' : 'rgb(' + c.join(' ') + ')';
    const palette = (id, entries) => `@font-palette-values --${family}-${id}{font-family:${family};override-colors:${entries.map((v,i) => i + ' ' + v).join(',')}}`;
    if (!b) css.push(palette('a',a.map(rgb)),'.'+family+'{font-palette:--'+family+'-a}');
    else {
      const blend = (fn, l, r) => `${fn}(in ${space},${l} ${100 - mix}%,${r})`;
      const mixed = blend('palette-mix', '--' + family + '-a', '--' + family + '-b');
      // Firefox computes each override. WebKit instead needs palette-mix.
      css.push(palette('mix', a.map((c,i) => blend('color-mix', rgb(c), rgb(b[i])))),
        `.${family}{font-palette:--${family}-mix}`,
        `@supports (font-palette:${mixed}){${palette('a', a.map(rgb))}${palette('b', b.map(rgb))}.${family}{font-palette:${mixed}}}`);
    }
  }
  return { font, css: css.join('\n'), class: family, text, markup: () => `<span class="${family}" aria-hidden="true">${text}</span>` };
}
