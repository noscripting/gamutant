// Build-time compiler for one three-input, three-output CLUT. Link its CSS and
// insert its static markup. --gamut-in accepts a CSS color in the chosen input
// space. Raw coordinates use --gamut-lut-r/g/b and markup(inner, {numeric:true}).
// Give coexisting tables distinct names. A neutral authored diagonal stays neutral.
// The result element exposes --gamut-out and --gamut-lut-out-r/g/b. Inputs
// clamp to the table domain. Output values may be negative or greater than one.
// Kasson et al., https://research.ibm.com/publications/performing-color-space-conversions-with-three-dimensional-linear-interpolation
import { brotliCompressSync } from 'node:zlib';
import { cat, pack, toBase64 } from '../vendor/v10-binary.mjs';
import { buildBaseTables, packSfnt, packWoff } from '../vendor/v11-sfnt.mjs';
import { toWoff2 } from '../vendor/v12-woff2.mjs';
import { buildGsubMulti, covRange, wrapLookup } from '../vendor/v13-ot.mjs';
import { makeAltLookup } from '../vendor/v14-lut.mjs';
import { lutTag, read } from '../vendor/v03-icc.mjs';

const buildFont = ({ format = 'woff', compress = true, ...opts }) => {
  const tables = buildBaseTables(opts);
  if (format === 'ttf' || format === 'sfnt') return packSfnt(tables);
  if (format === 'woff2') return toWoff2(packSfnt(tables));
  return packWoff(tables, { compress });
};

const channels = ['r', 'g', 'b'];
const colorSpaces = new Set([
  'srgb',
  'srgb-linear',
  'display-p3',
  'display-p3-linear',
  'rec2020',
  'a98-rgb',
  'prophoto-rgb',
]);
const dimension = (n) => Number.isInteger(n) && n >= 9 && n <= 17;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const triplet = (v) => v?.length === 3 && v.every(Number.isFinite);
const extent = (lo, hi) => {
  if (!triplet(lo) || !triplet(hi) || !lo.every((v, i) => v < hi[i] && Number.isFinite(hi[i] - v))) {
    throw new RangeError('expected three finite, increasing domain intervals');
  }
};

// Adobe Cube LUT Specification 1.0. Convert red-fastest rows to the ICC
// ordering (blue fastest) while reading. Titles are metadata, never CSS.
export function parseTetraCube(text) {
  let size,
    grid,
    count = 0,
    title = '';
  let domMin = [0, 0, 0],
    domMax = [1, 1, 1];
  const seen = new Set();
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const quoted = /^TITLE\s+"([^"]*)"\s*(?:#.*)?$/.exec(line);
    if (quoted) {
      if (count || seen.has('TITLE')) throw new Error('misplaced or repeated TITLE');
      title = quoted[1];
      seen.add('TITLE');
      continue;
    }
    line = line.split('#', 1)[0].trim();
    const fields = line.split(/\s+/),
      key = fields[0];
    if (/^[A-Z_]/.test(key)) {
      if (count || seen.has(key)) throw new Error('misplaced or repeated ' + key);
      seen.add(key);
      const values = fields.slice(1).map(Number);
      if (key === 'LUT_3D_SIZE' && fields.length === 2 && /^\d+$/.test(fields[1]) && dimension(values[0])) {
        size = values[0];
        grid = new Float64Array(size ** 3 * 3);
      } else if (
        (key === 'DOMAIN_MIN' || key === 'DOMAIN_MAX') &&
        triplet(values) &&
        fields.slice(1).every((s) => decimal.test(s))
      ) {
        if (key === 'DOMAIN_MIN') domMin = values;
        else domMax = values;
      } else {
        throw new Error('unsupported or malformed Cube header: ' + key);
      }
      continue;
    }
    if (!grid || fields.length !== 3 || !fields.every((s) => decimal.test(s) && Number.isFinite(Number(s)))) {
      throw new Error('invalid Cube RGB row at vertex ' + count);
    }
    if (count >= size ** 3) throw new RangeError('too many Cube vertices');
    const r = count % size,
      g = Math.floor(count / size) % size,
      b = Math.floor(count / (size * size));
    grid.set(fields.map(Number), ((r * size + g) * size + b) * 3);
    count++;
  }
  if (!size || count !== size ** 3) throw new RangeError('incomplete Cube lattice: ' + count + ' vertices');
  extent(domMin, domMax);
  return { title, size, dims: [size, size, size], grid, domMin, domMax };
}

function lattice(data) {
  const { dims = Array(3).fill(data.size), grid, domMin = [0, 0, 0], domMax = [1, 1, 1] } = data;
  if (dims.length !== 3 || !dims.every(dimension) || (data.O !== undefined && data.O !== 3)) {
    throw new RangeError('expected a three-channel CLUT with 9 to 17 knots per axis');
  }
  if (grid?.length !== 3 * dims[0] * dims[1] * dims[2] || !grid.every(Number.isFinite)) {
    throw new RangeError('expected three finite outputs at every CLUT vertex');
  }
  extent(domMin, domMax);
  return { dims, grid, domMin, domMax };
}

// Extract the CLUT stage of an ICC v2 lut8/lut16 or v4 lutAToB/lutBToA tag.
// Its coordinates and outputs are the encoded values immediately on either
// side of that stage. The profile's TRCs, matrix and PCS are separate stages.
export function parseIccClut(bytes, tag = 'A2B0') {
  const t = lutTag(read(bytes), tag);
  if (t.I !== 3 || t.O !== 3) throw new RangeError(tag + ' requires three inputs and outputs');
  const clut = t.kind === 'mab' ? t.clut : t;
  if (!clut) throw new RangeError(tag + ' contains no CLUT');
  return lattice(clut);
}

const PAGE = 64,
  EM = 1024;
// cv01 selects a page, cv02 selects its column. The three channel characters
// share a dictionary of advance widths. Every selector is below HarfBuzz's
// 255-alternate limit even for 17³ vertices.
function atlas(family, grid, vertex) {
  let low = Infinity,
    high = -Infinity;
  for (const v of grid) {
    low = Math.min(low, v);
    high = Math.max(high, v);
  }
  const span = high - low;
  if (!Number.isFinite(span)) throw new RangeError('CLUT output span exceeds finite arithmetic');
  // Keep vertex rounding within a quarter of an 8-bit code for ordinary
  // cinema ranges. Larger numeric ranges use the maximum TrueType UPM.
  const upm = 2 ** Math.max(8, Math.min(14, Math.ceil(Math.log2(1 + 510 * span))));
  const maxCode = upm - 1;
  const vertices = grid.length / 3,
    pages = Math.ceil(vertices / PAGE);
  const firstPage = 4,
    firstValue = firstPage + channels.length * pages;
  const advances = new Array(firstValue).fill(0);
  const first = [],
    second = [],
    glyphs = new Map();
  const codes = Uint16Array.from(grid, (v) => (span ? Math.round(((v - low) / span) * maxCode) : 0));
  for (const code of [...new Set(codes)].sort((a, b) => a - b)) {
    glyphs.set(code, advances.length);
    advances.push(code);
  }
  for (let c = 0; c < 3; c++) {
    const pageGlyphs = [];
    for (let p = 0; p < pages; p++) {
      const glyph = firstPage + c * pages + p,
        row = [];
      for (let v = p * PAGE; v < Math.min(vertices, (p + 1) * PAGE); v++) row.push(glyphs.get(codes[3 * v + c]));
      pageGlyphs.push(glyph);
      second.push([glyph, row]);
    }
    first.push([c + 1, pageGlyphs]);
  }
  const segments = [[0xe000, 0xe002, 1 - 0xe000]];
  const face = (widths, bodies, features) =>
    buildFont({
      family,
      format: 'woff2',
      upm,
      advances: widths,
      segments,
      extra: { GSUB: buildGsubMulti({ bodies, features }) },
    });
  const paged = {
    addressing: 'pages',
    font: face(
      advances,
      [makeAltLookup(first), makeAltLookup(second)],
      [
        ['cv01', [0]],
        ['cv02', [1]],
      ],
    ),
    settings: `"cv01" calc(1 + round(down,${vertex} / ${PAGE},1)),"cv02" calc(1 + mod(${vertex},${PAGE}))`,
  };

  // Alternatively keep the RGB advances next to each other. Each enabled
  // SingleSubst adds one address bit to the glyph ID. A range coverage and
  // a constant offset encode a whole routing level in 16 bytes.
  const shifts = Array.from({ length: Math.ceil(Math.log2(vertices)) }, (_, i) => 2 ** i);
  const tag = (i) => 'ss' + String(i + 1).padStart(2, '0');
  const offsets = shifts.map((bit) => {
    const delta = 3 * bit;
    const end = Math.min(delta, codes.length - delta);
    return wrapLookup(1, [cat([pack('HHh', 1, 6, delta), covRange(1, end)])]);
  });
  const direct = {
    addressing: 'bits',
    font: face(
      [0, ...codes],
      offsets,
      shifts.map((_, i) => [tag(i), [i]]),
    ),
    settings: shifts.map((bit, i) => `"${tag(i)}" calc(mod(round(down,${vertex} / ${bit},1),2))`).join(','),
  };
  return { candidates: [paged, direct], low, span, fullWidth: (EM * maxCode) / upm };
}

const digits = [
  [1024, 64],
  [32, 32],
  [1, 32],
];
const reg = (name, inherits = true) => `@property ${name}{syntax:"<number>";inherits:${inherits};initial-value:0}`;
// CSS Color 4 sample matrices, written relative to green: every row sums
// to one, so equal inputs remain equal even in float32. A steep film LUT can
// magnify the browser's native P3 -> sRGB rounding past a display code.
function inputConversion(stem, target) {
  const source = target === 'srgb' ? 'display-p3' : 'srgb';
  const input = 'var(--gamut-in,currentColor)',
    p = (s) => '--' + stem + '-' + s;
  const sample = p('sample'),
    origin = p('origin');
  const scoped = `.${stem}-ingress`;
  const css = [
    `@property ${sample}{syntax:"<color>";inherits:true;initial-value:black}`,
    `${scoped}{${sample}:${input}}`,
  ];
  if (target !== 'srgb' && target !== 'display-p3') return css;
  const rows =
    target === 'srgb'
      ? [
          [1.224940176281, 0],
          [-0.04205695471, 0],
          [-0.01963755459, 1.098273600141],
        ]
      : [
          [0.822461968714, 0],
          [0.033194198851, 0],
          [0.017082630721, 0.910519928615],
        ];
  const relative = (from, expr) => `color(from ${from} ${source} ${expr.map((v) => 'calc(' + v + ')').join(' ')} / 1)`;
  function transfer(c, encode) {
    const a = `abs(${c})`,
      gate = `max(0,sign(${a} - ${encode ? 0.0031308 : 0.04045}))`;
    const line = encode ? `12.92 * ${a}` : `${a} / 12.92`;
    const curve = encode ? `1.055 * pow(${a},${1 / 2.4}) - 0.055` : `pow((${a} + 0.055) / 1.055,2.4)`;
    return `sign(${c}) * ((1 - ${gate}) * (${line}) + ${gate} * (${curve}))`;
  }
  const linear = relative(
    input,
    channels.map((c) => transfer(c, false)),
  );
  const mapped = relative(
    linear,
    rows.map(([r, b]) => `g + ${r} * (r - g)${b ? ' + ' + b + ' * (b - g)' : ''}`),
  );
  const encoded = relative(
    mapped,
    channels.map((c) => transfer(c, true)),
  );
  css.push(
    `@property ${origin}{syntax:"<color>";inherits:false;initial-value:black}`,
    `.${stem}{container-name:${stem};${origin}:${input}}`,
    `@container ${stem} style(${origin}:color(from ${input} ${source} r g b / alpha)){${scoped}{${sample}:${encoded};${p('space')}:${source}}}`,
  );
  return css;
}
function inputBridge(stem, lut, space) {
  const box = '.' + stem,
    p = (s) => '--' + stem + '-' + s,
    v = (s) => `var(${p(s)})`;
  const ch = v('channel'),
    radix = v('radix');
  const word = `round(nearest,progress(${ch},${v('min')},${v('max')}) * 65535,1)`;
  const bin = `(mod(round(down,${word} / ${v('shift')},1),${radix}) + 0.5) / ${radix}`;
  const stop = (a) => `color(from ${v('sample')} var(${p('space')},${space}) 0 0 0 / calc(${a}))`;
  const digit = `round(down,100cqw * ${radix} / 256px,1)`;
  const wrap = box + '-axis',
    src = box + '-src',
    capture = ` > ${box}-pos > ${box}-cq > ${box}-digit`;
  const css = [
    ...inputConversion(stem, space),
    ...['hi', 'mid', ...channels.map((c) => 'input-' + c)].map((s) => reg(p(s))),
    `${wrap}{position:relative;anchor-scope:${p('edge')};width:300px;height:2px;direction:ltr;writing-mode:horizontal-tb}`,
    `${wrap}>svg{display:none}`,
    // Firefox updates the float's wrap after an inherited color changes when
    // its containing width changes. A transition supplies just that event.
    `@supports (-moz-orient:inline){${wrap}{width:max-content}${wrap}>svg{display:block;color:var(--gamut-in,currentColor);transition:color 1ms linear}}`,
    `${src}{display:block;width:100%;height:2px;font:0/2px sans-serif}`,
    `${src}::before{content:"";float:left;width:256px;height:2px;shape-image-threshold:.5;shape-outside:linear-gradient(to right,${stop('0.5 + 0.5 * (' + bin + ')')},${stop('0.5 * (' + bin + ')')})}`,
    `${src}::after{content:"";display:inline-block;width:1px;height:1px;vertical-align:top;anchor-name:${p('edge')}}`,
    `${box}-pos{position:absolute;position-anchor:${p('edge')};position-area:left;width:100%;height:1px}`,
    `${box}-cq{width:100%;container-type:inline-size}`,
    ...channels.map(
      (c, d) =>
        `${box}-${c}{${p('channel')}:${c};${p('min')}:${lut.domMin[d]};${p('max')}:${lut.domMax[d]}}`,
    ),
    ...digits.map(([shift, base], d) => `${box}-d${d}{${p('shift')}:${shift};${p('radix')}:${base}}`),
    `${box}-d0${capture}{${p('hi')}:${digit}}`,
    `${box}-d1${capture}{${p('mid')}:calc(${v('hi')} * 32 + ${digit})}`,
    ...channels.map(
      (c) => `${box}-d2${box}-${c}${capture}{${p('input-' + c)}:calc((${v('mid')} * 32 + ${digit}) / 65535)}`,
    ),
  ];
  function markup(inner) {
    const sizer =
      '<svg width="300" height="0" aria-hidden="true"><animate attributeName="width" begin="transitionrun" values="296;300" dur="100ms"/></svg>';
    let node = inner;
    for (const c of [...channels].reverse())
      for (let j = digits.length - 1; j >= 0; j--) {
        node = `<div class="${stem}-axis ${stem}-${c} ${stem}-d${j}">${sizer}<span class="${stem}-src"></span><div class="${stem}-pos"><div class="${stem}-cq"><div class="${stem}-digit">${node}</div></div></div></div>`;
      }
    return `<div class="${stem}-ingress">${node}</div>`;
  }
  return { css, markup };
}

// The four addresses are shared by all three output rows. The width of each
// glyph is its selected vertex value times its barycentric weight (font size).
// The intrinsic width of the four adjacent glyphs is their dot product.
export function compileLut3dTetra(
  source,
  { name = 'custom', inputSpace = 'srgb', outputSpace = inputSpace, iccTag = 'A2B0' } = {},
) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError('expected a lowercase LUT name');
  if (!colorSpaces.has(inputSpace) || !colorSpaces.has(outputSpace))
    throw new RangeError('unsupported RGB working space');
  const lut =
    typeof source === 'string'
      ? parseTetraCube(source)
      : source instanceof Uint8Array || source instanceof ArrayBuffer
        ? parseIccClut(source, iccTag)
        : lattice(source);
  const stem = 'gamut-tetra-' + name,
    box = '.' + stem,
    family = stem + '-atlas';
  const p = (s) => '--' + stem + '-' + s,
    v = (s) => `var(${p(s)})`;
  const { candidates, low, span, fullWidth } = atlas(family, lut.grid, v('vertex'));
  const bridge = inputBridge(stem, lut, inputSpace);
  const [R, G, B] = [lut.dims[1] * lut.dims[2], lut.dims[2], 1],
    all = R + G + B;
  const [r, g, b] = channels.map((c) => v('f' + c)),
    rg = v('rg'),
    rb = v('rb'),
    gb = v('gb');
  const register = [
    'base',
    'first',
    'last',
    'rg',
    'rb',
    'gb',
    'hi',
    'mid',
    'lo',
    ...channels.flatMap((c) => ['i' + c, 'f' + c]),
  ];
  const rules = [],
    core = [];
  for (const [j, c] of channels.entries()) {
    const min = lut.domMin[j],
      range = lut.domMax[j] - min,
      n = lut.dims[j] - 1;
    const raw = `var(--gamut-lut-${c},calc(${min} + ${range} * ${v('input-' + c)}))`;
    core.push(
      `${p('u' + c)}:calc(${n} * progress(${raw},${min},${lut.domMax[j]}))`,
      `${p('i' + c)}:min(${n - 1},round(down,${v('u' + c)},1))`,
      `${p('f' + c)}:calc(${v('u' + c)} - ${v('i' + c)})`,
    );
  }
  // >= resolves ties R before G before B. At ties the differing intermediate
  // vertex has weight zero, including both off-axis vertices on the diagonal.
  for (const [key, a, z] of [
    ['rg', r, g],
    ['rb', r, b],
    ['gb', g, b],
  ])
    core.push(`${p(key)}:calc(1 - max(0,sign(${z} - ${a})))`);
  core.push(
    `${p('base')}:calc(${v('ir')} * ${R} + ${v('ig')} * ${G} + ${v('ib')})`,
    `${p('first')}:calc(${rg} * ${rb} * ${R} + (1 - ${rg}) * ${gb} * ${G} + (1 - ${rb}) * (1 - ${gb}))`,
    `${p('last')}:calc((1 - ${rg}) * (1 - ${rb}) * ${R} + ${rg} * (1 - ${gb}) * ${G} + ${rb} * ${gb})`,
    `${p('hi')}:max(${r},${g},${b})`,
    `${p('lo')}:min(${r},${g},${b})`,
    `${p('mid')}:max(min(${r},${g}),min(max(${r},${g}),${b}))`,
  );
  const offset = ['0', v('first'), `${all} - ${v('last')}`, all];
  const weight = [`1 - ${v('hi')}`, `${v('hi')} - ${v('mid')}`, `${v('mid')} - ${v('lo')}`, v('lo')];
  for (let j = 0; j < 4; j++)
    rules.push(
      `${box}-v${j}{${p('vertex')}:calc(${v('base')} + ${offset[j]});font-size:calc((${weight[j]}) * ${EM}px)}`,
    );
  const resultNames = channels.map((c) => p('out-' + c));
  const result = `color(from var(--gamut-in,currentColor) ${outputSpace} ${resultNames.map((k) => 'var(' + k + ')').join(' ')} / alpha)`;
  const common = [
    ...bridge.css,
    ...register.map((n) => reg(p(n))),
    ...resultNames.map((n) => reg(n)),
    `${box}-core{${core.join(';')};direction:ltr;writing-mode:horizontal-tb}`,
    `${box}-row{position:relative;display:block;width:max-content;height:0;padding:0;border:0}`,
    `${box}-sum{display:flex;width:max-content;visibility:hidden;height:0;font:normal 0/0 ${family};font-synthesis:none;font-kerning:none;letter-spacing:0;word-spacing:0;white-space:pre;text-transform:none}`,
    ...rules,
    `${box}-measure{position:absolute;inset:0;container-type:inline-size}`,
    ...channels.map((c, i) => `${box}-read-${c}{${resultNames[i]}:calc(${low} + ${span} * (100cqw / ${fullWidth}px))}`),
    `${box}-out{${channels.map((c, i) => '--gamut-lut-out-' + c + ':var(' + resultNames[i] + ')').join(';')};--gamut-out:${result}}`,
  ].join('\n');
  const variants = candidates.map(({ addressing, font, settings }) => {
    const css = `@font-face{font-family:${family};src:url(data:font/woff2;base64,${toBase64(font)}) format("woff2")}\n${common}\n${box}-sum>span{flex:none;font-feature-settings:${settings}}`;
    return { css, addressing, fontBytes: font.length, brotliBytes: brotliCompressSync(css).length };
  });
  const selected = variants[0].brotliBytes <= variants[1].brotliBytes ? variants[0] : variants[1];
  function markup(inner = '', { numeric = false } = {}) {
    let node = `<span class="${stem}-out">${inner}</span>`;
    for (let i = 2; i >= 0; i--) {
      const run = weight
        .map((_, j) => `<span class="${stem}-v${j}">${String.fromCharCode(0xe000 + i)}</span>`)
        .join('');
      node = `<div class="${stem}-row"><span class="${stem}-sum" aria-hidden="true">${run}</span><div class="${stem}-measure"><div class="${stem}-read-${channels[i]}">${node}</div></div></div>`;
    }
    const body = `<div class="${stem}-core">${node}</div>`;
    return `<div class="${stem}">${numeric ? body : bridge.markup(body)}</div>`;
  }
  return { ...selected, markup, className: stem, outputClass: stem + '-out', family, vertexLookups: 4, layoutReads: 3 };
}
