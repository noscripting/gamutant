// Jakob & Hanika (2019), https://rgl.epfl.ch/publications/Jakob2019Spectral.
// A CSS color supplies an opaque pigment's reflectance. Its alpha multiplies
// the pigment weight. The working cube is encoded Display P3. Other CSS spaces
// convert to P3 first and components outside the lookup domain meet its edge.
// All font construction and table generation happen before the page is served.
import { neuralSpectralIr, neuralSpectralPart } from './neural-color.mjs';
import { compileHelperFunction, compilePartFunction } from './part-ir.mjs';
import { compileTensorLut } from './tensor-lut.mjs';
import { inflateRawSync } from 'node:zlib';
import { buildDualSignAvarFont } from '../vendor/v16-var.mjs';
import { metricRuns } from '../vendor/v17-metric-runs.mjs';
import { SPD, bradford } from '../vendor/v18-spectra.mjs';
import { readFileSync } from 'node:fs';
import { allocate4, mix4Channel } from './ir.mjs';

const AXES = ['JR00', 'JG00', 'JB00'];
const Q = 15000;
const FONT_BIAS = Q + 10;
const TAGS = ['a', 'b', 'c', 'd'];
const prefix = '--gamut--jh-';
const prop = key => prefix + key;
const ref = key => `var(${prop(key)})`;
const fmt = value => String(+value.toPrecision(9));
const p3 = [
  [0.4865709486482162, 0.2656676931690931, 0.1982172852343625],
  [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
  [0, 0.04511338185890264, 1.043944368900976],
];
const mul = (matrix, v) => matrix.map(row => row.reduce((s, a, i) => s + a * v[i], 0));
const clamp = v => Math.max(0, Math.min(1, v));
const linear = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const xyzOf = encoded => mul(p3, encoded.map(linear));
const quantAxis = c => Math.round(clamp(c) * 8192);

// Regular P3 lattice with exact sRGB cube vertices. Knot positions are 2.14
// font coordinates. The first and last tents stay inside the positive half
// of each variation axis, including black and the corner at full intensity.
const baseKnots = Array.from({ length: 17 }, (_, j) => j / 16);
const srgbVertices = [
  [0.91748756, 0.20028681, 0.13856059], [0.45840159, 0.98526458, 0.29829471],
  [0, 0, 0.95958803], [1, 1, 0.33089732], [0.91748756, 0.20028681, 0.96747634],
  [0.45840159, 0.98526458, 0.99245300],
];
const knots = [0, 1, 2].map(ch => [...new Set([...baseKnots, ...srgbVertices.map(v => v[ch])].map(quantAxis))].sort((a, b) => a - b));
const dims = knots.map(k => k.length);
const count = dims.reduce((a, b) => a * b);

// The four interpolants are (a,b,c,1)/hypot(a,b,c,1). This projective
// interpolation preserves the two crossings of sharp reflectance curves even
// beside much smoother curves. The resolved coefficients occupy one color.
let stored;
function table() {
  if (!stored) {
    const bytes = inflateRawSync(Buffer.from(tableBase64, 'base64'));
    if (bytes.length !== count * 8) throw new Error('wrong spectral lookup length');
    stored = Int16Array.from({ length: count * 4 }, (_, i) => bytes.readInt16LE(i * 2));
  }
  return stored;
}

export function spectralLutSamples(sample) {
  const out = Buffer.alloc(count * 8);
  let offset = 0;
  for (const r of knots[0]) for (const g of knots[1]) for (const b of knots[2]) {
    let h;
    if (r === g && g === b) {
      const grey = linear(r / 8192), s = 2 * grey - 1;
      h = [0, 0, s, Math.sqrt(Math.max(0, 1 - s * s))];
    } else {
      const coeff = sample(xyzOf([r, g, b].map(v => v / 8192)));
      const length = Math.hypot(...coeff, 1);
      h = [...coeff, 1].map(v => v / length);
    }
    for (const v of h) { out.writeInt16LE(Math.round(Q * v), offset); offset += 2; }
  }
  return out;
}

function bracket(axis, value) {
  const v = quantAxis(Math.round(clamp(value) * 4095) / 4095);
  const upper = axis.findIndex(x => x >= v);
  const hi = Math.max(1, upper), lo = hi - 1;
  return [lo, (v - axis[lo]) / (axis[hi] - axis[lo])];
}

// Build-side reading of the quantized font knots, for testing against the
// independent 1 nm oracle. Browsers interpolate these as HVAR region weights.
export function spectralLookup(encoded, data = table()) {
  const coord = encoded.map((v, i) => bracket(knots[i], v));
  const h = [0, 0, 0, 0];
  for (let corner = 0; corner < 8; corner++) {
    let addr = 0, weight = 1;
    for (let j = 0; j < 3; j++) {
      const upper = (corner >> j) & 1, [lo, f] = coord[j];
      addr = addr * dims[j] + lo + upper;
      weight *= upper ? f : 1 - f;
    }
    for (let j = 0; j < 4; j++) h[j] += data[4 * addr + j] * weight;
  }
  return h.slice(0, 3).map(v => v / Math.max(1, h[3]));
}

let font;
function lookupFace() {
  if (font) return font;
  const data = table(), regions = [], items = [[], [], [], [], []];
  const tents = knots.map(axis => axis.map((v, i) => [
    i ? 4096 + axis[i - 1] : 0, 4096 + v, i + 1 < axis.length ? 4096 + axis[i + 1] : 16384,
  ]));
  let addr = 0;
  for (const r of tents[0]) for (const g of tents[1]) for (const b of tents[2]) {
    regions.push([r, g, b]);
    items[0].push(0);
    for (let j = 0; j < 4; j++) items[j + 1].push(data[addr++]);
  }
  font = buildDualSignAvarFont({
    family: 'gamut-jh', axes: AXES.map(tag => ({ tag, min: 0, def: 0, max: 16384 })),
    regions, items, advances: [1000, FONT_BIAS, FONT_BIAS, FONT_BIAS, 16],
    segments: [[0xe100, 0xe103, 1 - 0xe100]],
  });
  return font;
}

const observer = readFileSync(new URL('../vendor/data/d02-cie1931-2deg.csv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => line.split(',').map(Number));
const d65 = [46.6383, 49.3637, 52.0891, 51.0323, ...SPD.map(r => r[3]),
  63.8434, 64.304, 61.8779, 59.4519, 55.7054, 51.959, 54.6998, 57.4406, 58.8765, 60.3125];
const f11 = SPD.map(r => r[5]);
function interpolate(values, at) {
  const i = Math.floor(at), f = at - i;
  return values[i] + f * (values[Math.min(i + 1, values.length - 1)] - values[i]);
}
export const spectralBands = [360, ...Array.from({ length: 161 }, (_, i) => 380 + 2.5 * i), 830];
export const spectralLights = Object.fromEntries(['d65', 'a', 'f11'].map(light => {
  const rows = spectralBands.map(() => [0, 0, 0]);
  let k = 0;
  for (const [nm, x, y, z] of observer) {
    while (k + 2 < rows.length && spectralBands[k + 1] < nm) k++;
    const f = (nm - spectralBands[k]) / (spectralBands[k + 1] - spectralBands[k]);
    const power = light === 'd65' ? interpolate(d65, (nm - 360) / 5)
      : light === 'a' ? 100 * (560 / nm) ** 5 * Math.expm1(14350000 / (2848 * 560)) / Math.expm1(14350000 / (2848 * nm))
      : nm < 380 || nm > 780 ? 0 : interpolate(f11, (nm - 380) / 5);
    [x, y, z].forEach((v, j) => {
      rows[k][j] += (1 - f) * power * v;
      rows[k + 1][j] += f * power * v;
    });
  }
  const white = [0, 1, 2].map(j => rows.reduce((s, r) => s + r[j], 0));
  const adaptation = bradford(white.map(v => v / white[1]));
  return [light, rows.map(row => {
    const xyz = row.map(v => v / white[1]);
    return light === 'd65' ? xyz : mul(adaptation, xyz);
  })];
}));

// spectralUpsampleMarkup(3) takes --gamut-pigment-1..3 (any CSS color) and
// --gamut-weight-1..3 (relative amounts, default 1) on the outer element.
// A single pigment defaults to --gamut-in, then currentColor. The last child
// exposes --gamut-out (XYZ D65, Bradford-adapted for A/F11) and
// --gamut-spectral-reflectance (linear grey at --gamut-wavelength in nm).
// Add .gamut-illuminant-a, .gamut-illuminant-f11 or .gamut-illuminant-d65 to
// the outer element. Markup can be emitted once or written as static HTML.
const XYZ = ['x', 'y', 'z'];
const zero = 'color(xyz-d65 0 0 0)';
const rel = (source, channels, alpha = '1') => `color(from ${source} xyz-d65 ${channels.join(' ')} / ${alpha})`;
const calc = s => `calc(${s})`;
const reg = (name, type, initial, inherit) =>
  `@property ${name}{syntax:"<${type}>";inherits:${inherit};initial-value:${initial}}`;
const groups = Array.from({ length: Math.ceil(spectralBands.length / 3) }, (_, i) => spectralBands.slice(3 * i, 3 * i + 3));
const runs = TAGS.map((name, i) => ({
  name, property: prop('m' + name), offset: i === 3 ? 16 : 0, text: String.fromCodePoint(0xe100 + i),
}));
const layout = stem => metricRuns(stem, runs, 64);

export function spectralUpsampleMarkup(pigments = 1, { inner = '', classPrefix = 'gamut-', tensor = false, neural = false } = {}) {
  if (!Number.isSafeInteger(pigments) || pigments < 1) throw new RangeError('expected a positive pigment count');
  const stem = classPrefix + (tensor || neural ? 'spectral-mix' : 'spectral');
  if (neural) return `<div class="${stem}">${inner}</div>`;
  const table = tensor ? tensorTable(stem) : null;
  let body = `<span class="${stem}-result">${inner}</span>`;
  for (let i = pigments; i >= 1; i--) {
    const vars = `--gamut-pigment:var(--gamut-pigment-${i},var(--gamut-in,currentColor));--gamut-pigment-weight:var(--gamut-weight-${i},1)`;
    const read = tensor ? table.markup(`<div class="${stem}-metric-out">${body}</div>`) : layout(stem + '-metric').markup(body);
    const lookup = `<div class="${stem}-lookup">${read}</div>`;
    body = `<div class="${stem}-pigment" style="${vars}">${inputMarkup(stem, lookup, components)}</div>`;
  }
  return `<div class="${tensor ? stem : stem + '-upsample'}">${body}</div>`;
}

// Each shape encodes a six-bit digit in the position where a gradient crosses
// half opacity. An inline marker follows the float. Its position gives the
// width of a named anchor, so a size container can read two digits at once.
const digits = ['hi', 'lo'];
const components = ['r', 'g', 'b', 'a'];
const neuralComponents = ['mask','a'];
// The first reader in the 2.0 markup can carry the neutral mask directly.
const readClass = (stem, c) => stem + '-read-' + (c === 'mask' ? 'r' : c);
function inputMarkup(stem, inner, readComponents) {
  const sizer = '<svg width="300" height="0" aria-hidden="true"><animate attributeName="width" begin="transitionrun" values="296;300" dur="100ms"/></svg>';
  return readComponents.reduceRight((child, ch) => {
    const shapes = digits.map(d =>
      `<div class="${stem}-shape ${stem}-${d}">${sizer}<span class="${stem}-float"></span><i class="${stem}-width"></i></div>`).join('');
    return `<div class="${stem}-read ${readClass(stem,ch)}">${shapes}<div class="${stem}-xy"><div class="${stem}-size"><div class="${stem}-digit">${child}</div></div></div></div>`;
  }, inner);
}

function lookupInputs(stem, readComponents) {
  const box = '.' + stem, ch = ref('component');
  const pigment = 'var(--gamut-pigment,var(--gamut-in,currentColor))';
  const neural = readComponents.includes('mask');
  // Chrome can give an sRGB gray unequal P3 channels. Classify in sRGB to
  // one step of the 12-bit reader before selecting the flat neutral spectrum.
  const space = neural ? 'srgb' : 'display-p3';
  const word = `round(nearest, clamp(0,${ch},1) * 4095,1)`;
  const stages = digits.flatMap((d, i) => {
    const value = i === 0 ? `round(down,${word} / 64,1)` : `mod(${word},64)`;
    const unit = `((${value} + 0.5) / 64)`;
    const color = alpha => `color(from ${pigment} ${space} 0 0 0 / calc(${alpha}))`;
    const select = `${box}-${d} > ${box}-float`;
    return [
      `${select}::before{shape-outside:linear-gradient(to right,${color('0.5 + 0.5 * ' + unit)},${color('0.5 * ' + unit)})}`,
      `${select}::after{anchor-name:${prop('edge-' + d)}}`,
      `${box}-${d} > ${box}-width{position-anchor:${prop('edge-' + d)};anchor-name:${prop('width-' + d)}}`,
    ];
  });
  const decode = 'calc((64 * round(down,100cqw / 4px,1) + round(down,100cqh / 4px,1)) * 8192 / 4095)';
  return [
    ...readComponents.map(c => reg(prop('axis-' + c), 'number', '0', true)),
    `${box}-shape > svg${neural ? ','+box+'-tensor-shape,'+box+'-tensor-metric' : ''}{display:none}`,
    `${box}-read{position:relative;anchor-scope:all;direction:ltr;writing-mode:horizontal-tb}`,
    `${box}-shape{position:absolute;left:0;top:0;width:300px;height:2px;pointer-events:none;opacity:0}`,
    `${box}-float{display:block;width:100%;height:2px;font:0/2px sans-serif}`,
    `${box}-float::before{content:"";float:left;width:256px;height:2px;shape-image-threshold:0.5}`,
    `${box}-float::after{content:"";display:inline-block;width:1px;height:1px;vertical-align:top}`,
    `${box}-width{position:absolute;position-area:left;width:100%;height:1px}`,
    `${box}-xy{position:absolute;width:anchor-size(${prop('width-hi')} width);height:anchor-size(${prop('width-lo')} width)}`,
    `${box}-size{position:absolute;inset:0;container-type:size}`,
    // Firefox repaints currentColor without recomputing the float's wrap.
    // A native color transition briefly resizes the float's containing block.
    // The SVG is idle between color changes.
    `@supports (-moz-orient:inline){${box}-shape{width:max-content}${box}-shape > svg{display:block;color:${pigment};transition:color 1ms linear}}`,
    ...stages,
    ...readComponents.flatMap(c => [
      `${readClass(box,c)}{${prop('component')}:${c === 'a' ? 'alpha' : c === 'mask' ? 'calc(.5 * sign(max(0,r,g,b)) + .5 * sign(max(0,max(r,g,b) - min(r,g,b) - 1 / 4095)))' : c}}`,
      `${readClass(box,c)} > ${box}-xy > ${box}-size > ${box}-digit{${prop('axis-' + c)}:${decode}}`,
    ]),
  ].join('\n');
}

function coefficientRegister() {
  // HVAR advances are nonnegative. Center the three signed advances together
  // in one premultiplied gather, then undo its half and the projective scale.
  const widths = `color(xyz-d65 ${TAGS.slice(0, 3).map(k => ref('m' + k)).join(' ')})`;
  const bias = `color(xyz-d65 ${Array(3).fill(-FONT_BIAS).join(' ')})`;
  const centered = mix4Channel({ space: 'xyz-d65', aExpr: widths, bExpr: bias, weightExpr: '1' });
  const plan = allocate4([['coeff', XYZ.map((_, i) => ['in', i]), ['a', 'b', 'c']]], () => centered, ['coeff']);
  const input = plan.gather('coeff');
  const channels = [];
  plan.place('coeff').forEach((slot, i) => {
    channels[slot] = calc(`2 * ${input.chan[i]} / max(1, ${ref('md')})`);
  });
  return rel(input.css, channels);
}

function ksPolyChannels(wavelengths, sf = 9) {
  const polynomial = wavelengths
    ? wavelengths.map((nm) => {
      const t = (nm - 550) / 150;
      if (t === 0) return 'z';
      const ts = String(+t.toPrecision(sf));
      return calc(`(x * ${ts} + y) * ${ts} + z`);
    })
    : Array(3).fill(calc('(x * ((var(--gamut-wavelength,550) - 550) / 150) + y) * ((var(--gamut-wavelength,550) - 550) / 150) + z'));
  while (polynomial.length < 3) polynomial.push('0');
  return polynomial;
}

function ksColor(wavelengths, coeff = 'var(--gamut-spectral-coeff)', tpl = null, uTpl = null, polyTpl = null) {
  const x = polyTpl
    ? `color(from ${coeff} xyz-d65 var(${polyTpl}))`
    : rel(coeff, ksPolyChannels(wavelengths));
  // With u = hypot(1, c) - c, 2*hypot(1, c) = u + 1/u, so (h - c)^3 / (4h) = u^4 / (2 * (u^2 + 1)) — 0 pow(), 1 hypot() per lane.
  const u = uTpl ? `color(from ${x} xyz-d65 var(${uTpl}))` : rel(x, XYZ.map(c => calc(`hypot(1,${c}) - ${c}`)));
  if (tpl) return `color(from ${u} xyz-d65 var(${tpl}))`;
  return rel(u, XYZ.map(c => calc(`${c} * ${c} * ${c} * ${c} / (2 * (${c} * ${c} + 1))`)));
}
const reflect = (color, tpl = null) => (tpl
  ? `color(from ${color} xyz-d65 var(${tpl}))`
  : rel(color, XYZ.map(c => calc(`1 / (1 + ${c} + sqrt(${c} * (${c} + 2)))`))));
function sumTree(values) {
  let row = values;
  while (row.length > 1) {
    const next = [];
    for (let i = 0; i < row.length; i += 2) next.push(`color-mix(in xyz-d65,${row[i]},${row[i + 1]})`);
    row = next;
  }
  return row[0];
}

const built = new Map(), tensors = new Map();
const tensorTable = stem => {
  if (!tensors.has(stem)) tensors.set(stem, compileTensorLut(undefined, { name: stem + '-tensor', coefficientProperty:'--gamut-spectral-coeff' }));
  return tensors.get(stem);
};
// 6-band least-squares fitted Kubelka-Munk quadrature weights (exact white-point Lagrange constraint, 1-digit t) for
// neural spectral-mix: cuts 9 bands (3 groups, 81 weights) to 6 bands (2 groups, 54 weights, tighter D65/A/F11 ΔE_OK,
// 33% fewer ksEval/reflect evaluations, and 1 color-mix() in mixSum).
export const NEURAL_BANDS = [430, 460, 535, 565, 610, 655];
// Exact-white-point 2-decimal (when scaled by 3) 6-band quadrature weights (whiteErr <= 3.3e-4, D65 maxChart 0.0038).
export const NEURAL_LIGHTS = {
  d65: [[0.07, -0.026667, 0.34], [0.10667, 0.11667, 0.66], [0.043333, 0.39667, 0.16667], [0.29, 0.28, -0.093333], [0.34667, 0.20333, 0.02], [0.093333, 0.03, -0.0033333]],
  a: [[0.043333, -0.01, 0.24], [0.12, 0.093333, 0.74333], [0.02, 0.28667, 0.23], [0.20667, 0.33667, -0.16333], [0.41, 0.24333, 0.036667], [0.15, 0.05, 0.0033333]],
  f11: [[0.083333, 0.0066667, 0.43333], [0.093333, 0.04, 0.61333], [0.093333, 0.38667, 0.083333], [0.15333, 0.30333, -0.053333], [0.49, 0.25, 0.013333], [0.036667, 0.013333, 0]],
};
export function compileSpectralUpsample({ classPrefix = 'gamut-', tensor = false, neural = false } = {}) {
  const stem = classPrefix + (tensor || neural ? 'spectral-mix' : 'spectral'), metric = stem + '-metric';
  const key = stem + (neural ? '/neural' : '/table');
  if (built.has(key)) return built.get(key);
  const table = tensor ? tensorTable(stem) : null;
  const face = tensor || neural ? null : lookupFace();
  const bands = neural ? NEURAL_BANDS : spectralBands;
  const partGroups = neural ? Array.from({ length: Math.ceil(bands.length / 3) }, (_, i) => bands.slice(i * 3, i * 3 + 3)) : groups;
  const lights = neural ? NEURAL_LIGHTS : spectralLights;
  const all = [...partGroups, null];
  const pigment = 'var(--gamut-pigment,var(--gamut-in,currentColor))';
  const neutral = `color(from ${pigment} xyz-d65 0 0 calc((y - .5) / sqrt(max(1e-12,y * (1 - y)))) / 1)`;
  const leaves = neural && partGroups.length === 2 ? 2 : 2 ** Math.ceil(Math.log2(partGroups.length));
  const weight = neural ? value => String(+value.toPrecision(4)) : fmt;
  const terms = Object.fromEntries(Object.entries(lights).map(([name, rows]) => [name, partGroups.map((ws, j) =>
    XYZ.map((_, ch) => calc(ws.map((__, k) => `${weight(leaves * rows[3 * j + k][ch])} * ${XYZ[k]}`).join(' + '))).join(' '))]));
  const lightRules = Object.entries(terms).map(([light, values]) => {
    const cls = `.${classPrefix}illuminant-${light}`;
    const selectors = light === 'f11' ? `${cls},.${classPrefix}illuminant-fl11` : cls;
    // d65 weights are already the var(--gamut--jh-l*, d65) fallback on every reader; resetting to initial
    // handles nested .illuminant-d65 inside another illuminant without duplicating 30 high-entropy decimals.
    if (light === 'd65') return `${selectors}{${values.map((_, i) => `${prop('l' + i)}:initial;`).join('')}}`;
    return `${selectors}{${values.map((v, i) => `${prop('l' + i)}:${v};`).join('')}}`;
  });
  const parts = partGroups.map((_, i) =>
    `color(from ${reflect(ref('k' + i))} xyz-d65 var(${prop('l' + i)},${terms.d65[i]}) / 1)`);
  while (parts.length < leaves) parts.push(zero);
  let css;
  if (neural) {
    // Single-element 0-inherits pure-<color> 2-pigment Kubelka-Munk spectral mixer (0 floats, 0 anchors,
    // 0 animations, 0 inherits:true private registers). Works on one bare .gamut-spectral-mix element,
    // inside legacy 2.0/3.0 nested markup (--gamut-out inherits into .gamut-spectral-mix-result), and as
    // @function --gamut-spectral-mix(). Keeps .gamut-spectral-mix-lookup standalone for direct coefficient reads.
    const p1 = 'var(--gamut-pigment-1,var(--gamut-pigment,var(--gamut-in,currentColor)))';
    const p2 = 'var(--gamut-pigment-2,var(--gamut-pigment-1,var(--gamut-in,currentColor)))';
    const w1 = 'max(0,var(--gamut-weight-1,1))';
    const w2 = 'max(0,var(--gamut-weight-2,1))';
    const registrations = [
      ...['e1', 'e2', 'sh'].map(n => reg(prop(n), 'color', 'transparent', false)),
    ];
    const mkNeutral = (src) => `color(from ${src} xyz-d65 0 0 calc((y - .5) / sqrt(max(1e-12,y * (1 - y)))) / 1)`;
    // Wave 9 premul mux: alpha in {0, 1} selects exact cRef (alpha=0) or neutral (alpha=1) with 0 error in all 3 engines
    const mkGrey = (src) => `color(from ${src} srgb 0 0 0 / calc(1 - sign(max(0,max(r,g,b) - min(r,g,b) - 1 / 4095))))`;
    const mkEff = (cRef, gRef, src) => {
      const cMask = `color-mix(in xyz-d65,color(from ${cRef} xyz-d65 x y z / none),color(from ${gRef} xyz-d65 none none none / calc(1 - alpha)))`;
      const nMask = `color-mix(in xyz-d65,color(from ${mkNeutral(src)} xyz-d65 x y z / none),color(from ${gRef} xyz-d65 none none none / alpha))`;
      return `color(from color-mix(in xyz-d65,${cMask},${nMask}) xyz-d65 x y z / 1)`;
    };
    const mkMass = (src, w) => `color(from ${src} xyz-d65 calc(${w} * alpha) calc((1 - sign(max(0,x,y,z))) * sign(${w} * alpha)) 0 / 1)`;
    const mBoth = `color-mix(in xyz-d65,color(from ${ref('m1')} xyz-d65 x none y / 1),color(from ${ref('m2')} xyz-d65 none x y / 1))`;
    const shExpr = `color(from ${mBoth} xyz-d65 calc(x / max(1e-30,x + y)) calc(y / max(1e-30,x + y)) calc(sign(z)) / calc(sign(x + y)))`;
    const uTpl = prop('ku'), ksTpl = prop('ks'), rfTpl = prop('rf'), wxProp = prop('wx'), wyProp = prop('wy');
    // ksTpl outputs / none so mixKsInline needs 0 redundant color(from ... x y z / none) or outer / 1 wrappers (-63 color(from))
    const uBody = `${XYZ.map(c => calc(`hypot(1,${c}) - ${c}`)).join(' ')} / 1`;
    const ksBody = `${XYZ.map(c => calc(`${c} * ${c} * ${c} * ${c} / (2 * (${c} * ${c} + 1))`)).join(' ')} / none`;
    const rfBody = `${XYZ.map(c => calc(`1 / (1 + ${c} + sqrt(${c} * (${c} + 2)))`)).join(' ')} / 1`;
    const mixKsInline = (ws) => `color-mix(in xyz-d65,color-mix(in xyz-d65,${ksColor(ws, ref('e1'), ksTpl, uTpl)},${ref('wx')}),color-mix(in xyz-d65,${ksColor(ws, ref('e2'), ksTpl, uTpl)},${ref('wy')}))`;
    const mixParts = partGroups.map((ws, i) =>
      `color(from ${reflect(mixKsInline(ws), rfTpl)} xyz-d65 var(${prop('l' + i)},${terms.d65[i]}) / 1)`);
    const mixSum = mixParts.length === 2 && leaves === 2
      ? `color-mix(in xyz-d65,${mixParts[0]},${mixParts[1]})`
      : (() => { while (mixParts.length < leaves) mixParts.push(zero); return sumTree(mixParts); })();
    const gate = `color(from ${ref('sh')} xyz-d65 none none none / calc(.25 + .25 * alpha + .5 * (1 - z) * alpha))`;
    const withMass = (color) => `color(from color-mix(in xyz-d65,color(from ${color} xyz-d65 x y z / none),${gate}) xyz-d65 calc(x * clamp(0,sign(alpha - .75),1)) calc(y * clamp(0,sign(alpha - .75),1)) calc(z * clamp(0,sign(alpha - .75),1)) / calc(clamp(0,sign(alpha - .375),1)))`;
    // Share the Pigment-1 neural upsampler rule AND all MLP/quadrature/basis weight templates between Pigment 1 and Pigment 2!
    const p1Css = neuralSpectralPart(`.${stem}-lookup, .${stem}`, p1, { name: 'gamut--pigment', keyPrefix: '--gamut--jh-net-', output: prop('c1'), emitProps: true, weightPrefix: '--gamut--jh-w-', emitWeights: true });
    const p2Css = neuralSpectralPart('.' + stem, p2, { name: 'gamut--pigment2', keyPrefix: '--gamut--jh-net2-', output: prop('c2'), emitProps: true, weightPrefix: '--gamut--jh-w-', emitWeights: false });
    const mixDecls = [
      `${uTpl}:${uBody};`,
      `${ksTpl}:${ksBody};`,
      `${rfTpl}:${rfBody};`,
      `${wxProp}:color(from ${ref('sh')} xyz-d65 none none none / x);`,
      `${wyProp}:color(from ${ref('sh')} xyz-d65 none none none / y);`,
      `${prop('g1')}:${mkGrey(p1)};`,
      `${prop('g2')}:${mkGrey(p2)};`,
      `${prop('e1')}:${mkEff(ref('c1'), ref('g1'), p1)};`,
      `${prop('e2')}:${mkEff(ref('c2'), ref('g2'), p2)};`,
      `${prop('m1')}:${mkMass(p1, w1)};`,
      `${prop('m2')}:${mkMass(p2, w2)};`,
      `${prop('sh')}:${shExpr};`,
      `--gamut-out:${withMass(mixSum)};`,
      `--gamut-spectral-reflectance:${withMass(reflect(mixKsInline(null), rfTpl))};`,
    ];
    css = [
      p1Css, p2Css, ...registrations, ...lightRules,
      `.${stem}-lookup{--gamut-out:${ref('c1')};}`,
      `.${stem}{${mixDecls.join('')}}`,
    ].join('\n');
  } else {
    const registrations = [reg('--gamut-spectral-coeff', 'color', zero, true),
      ...['mass', 'black', 'amount', 'before', 'was-black'].map(n => reg(prop(n), 'number', '0', true)),
      reg(prop('share'), 'number', '0', false),
      ...all.map((_, j) => reg(prop('k' + j), 'color', zero, true))];
    const reset = [`${prop('mass')}:0;`, `${prop('black')}:0;`, ...all.map((_, j) => `${prop('k' + j)}:${zero};`)];
    const capture = [`${prop('before')}:${ref('mass')};`, `${prop('was-black')}:${ref('black')};`,
      ...all.map((_, j) => `${prop('p' + j)}:${ref('k' + j)};`)];
    const axes = AXES.map((tag, i) => `"${tag}" calc(4096 + ${ref('axis-' + 'rgb'[i])})`).join(',');
    const nonBlack = [ref('axis-r'), ref('axis-g'), ref('axis-b')].join(' + ');
    const form = [tensor ? '' : `--gamut-spectral-coeff:${coefficientRegister()};`,
      `${prop('mass')}:calc(${ref('before')} + ${ref('amount')});`,
      `${prop('share')}:calc(${ref('amount')} / max(1e-30,${ref('mass')}));`,
      `${prop('black')}:max(${ref('was-black')}, (1 - sign(${nonBlack})) * sign(${ref('amount')}));`,
      ...all.map((ws, j) => `${prop('k' + j)}:color-mix(in xyz-d65,${ref('p' + j)},${ksColor(ws)} calc(100% * ${ref('share')}));`)];
    const withMass = color => rel(color, XYZ.map(ch => calc(`${ch} * (1 - ${ref('black')}) * sign(${ref('mass')})`)), calc(`sign(${ref('mass')})`));
    css = [tensor ? table.css : face.fontFaceCss, ...registrations, tensor ? '' : layout(metric).css, lookupInputs(stem, components),
      `.${tensor ? stem : stem + '-upsample'}{${reset.join('')}}`,
      `.${stem}-pigment{${capture.join('')}}`,
      `.${stem}-lookup{${prop('amount')}:calc(max(0,var(--gamut-pigment-weight,1)) * ${ref('axis-a')} / 8192)}`,
      tensor ? `.${stem}-lookup{color:${pigment}}` : `${TAGS.map(k => `.${metric}-${k}::before`).join(',')}{font:64px/1 gamut-jh;font-variation-settings:${axes};font-synthesis:none;letter-spacing:0;word-spacing:0}`,
      `.${metric}-out{${form.join('')}}`, ...lightRules,
      `.${stem}-result{--gamut-out:${withMass(sumTree(parts))};--gamut-spectral-reflectance:${withMass(reflect(ref('k' + partGroups.length)))};}`].join('\n');
  }
  const result = { css, fontBytes: neural ? 0 : tensor ? table.fontBytes : face.bytes.length, knots: count,
    registers: (css.match(/@property\s/g) ?? []).length, gathers: (css.match(/color-mix\(/g) ?? []).length };
  built.set(key, result);
  return result;
}

export function spectralMixPartIr({ e1Prop = prop('e1') } = {}) {
  const partGroups = Array.from({ length: Math.ceil(NEURAL_BANDS.length / 3) }, (_, i) => NEURAL_BANDS.slice(3 * i, 3 * i + 3));
  const leaves = 3;
  const weight = value => +value.toFixed(2);
  const terms = Object.fromEntries(Object.entries(NEURAL_LIGHTS).map(([name, rows]) => [name, partGroups.map((ws, j) =>
    XYZ.map((_, ch) => {
      const ts = ws.flatMap((__, k) => {
        const w = weight(leaves * rows[3 * j + k][ch]);
        return w === 0 ? [] : [`${w} * ${XYZ[k]}`];
      });
      return calc(ts.length ? ts.join(' + ').replaceAll('+ -', '- ') : '0');
    }).join(' '))]));
  const p1 = 'var(--gamut-pigment-1,var(--gamut-pigment,var(--gamut-in,currentColor)))';
  const p2 = 'var(--gamut-pigment-2,var(--gamut-pigment-1,var(--gamut-in,currentColor)))';
  const p1Ref = ref('p1'), p2Ref = ref('p2');
  const w1 = 'max(0,var(--gamut-weight-1,1))';
  const w2 = 'max(0,var(--gamut-weight-2,1))';
  const ksTpl = prop('ks'), rfTpl = prop('rf'), wxProp = prop('wx'), wyProp = prop('wy');
  const tpProp = prop('tp'), gtProp = prop('gt'), wmProp = prop('wm');
  const polyTpls = partGroups.map((ws, i) => ({ name: prop('t' + i), expr: `${ksPolyChannels(ws, 3).join(' ')} / 1` }));
  const m1 = `color(from ${p1Ref} xyz calc(${w1} * alpha) none calc((1 - sign(max(0,x,y,z))) * sign(${w1} * alpha)) / 1)`;
  const m2 = `color(from ${p2Ref} xyz none calc(${w2} * alpha) calc((1 - sign(max(0,x,y,z))) * sign(${w2} * alpha)) / 1)`;
  const shExpr = `color(from color-mix(in xyz,${m1},${m2}) xyz calc(x / max(1e-9,x + y)) calc(y / max(1e-9,x + y)) calc(sign(z)) / calc(sign(x + y)))`;
  // Exact 1-hop K/S from Jakob-Hanika polynomial s: (1-R)^2/(2R) = (hypot(1,s) - s)^3 / (4 * hypot(1,s)), cutting 8 color(from) hops!
  const ksBody = `${XYZ.map(c => calc(`(hypot(1,${c}) - ${c}) * (hypot(1,${c}) - ${c}) * (hypot(1,${c}) - ${c}) / (4 * hypot(1,${c}))`)).join(' ')} / none`;
  const rfBody = XYZ.map(c => calc(`1 / (1 + ${c} + sqrt(${c} * (${c} + 2)))`)).join(' ');
  const ksEval = (src, polyTpl) => `color(from color(from ${src} xyz var(${polyTpl})) xyz var(${ksTpl}))`;
  const mixKsInline = (polyTpl) => `color-mix(in xyz,color-mix(in xyz,${ksEval(`var(${e1Prop})`, polyTpl)},${ref('wx')}),color-mix(in xyz,${ksEval(ref('e2'), polyTpl)},${ref('wy')}))`;
  const mixParts = partGroups.map((_, i) =>
    `color(from color(from ${mixKsInline(polyTpls[i].name)} xyz var(${rfTpl}) / 1) xyz var(${prop('l' + i)},${terms.d65[i]}) / 1)`);
  const mixSum = `color-mix(in xyz,${mixParts[0]},${mixParts[1]})`;
  const gate = `color(from ${ref('sh')} xyz none none none / calc(.25 + .25 * alpha + .5 * (1 - z) * alpha))`;
  const wmTail = `${XYZ.map(c => calc(`${c} * clamp(0,sign(alpha - .75),1)`)).join(' ')} / calc(clamp(0,sign(alpha - .375),1))`;
  // Weights in terms are scaled by leaves=3 (matching constants-check.mjs); 2-way mixSum averages by 1/2, so scale by 2/3 in the existing /none hop.
  const withMass = (color) => `color(from color-mix(in xyz,color(from ${color} xyz calc(2 * x / 3) calc(2 * y / 3) calc(2 * z / 3) / none),var(${gtProp})) xyz var(${wmProp}))`;
  const withMassNone = (colorNone) => `color(from color-mix(in xyz,${colorNone},var(${gtProp})) xyz var(${wmProp}))`;
  const commonSteps = [
    { name: prop('p2'), expr: p2 },
    { name: ksTpl, expr: ksBody },
    { name: rfTpl, expr: rfBody },
    { name: gtProp, expr: gate },
    { name: wmProp, expr: wmTail },
    ...polyTpls,
    { name: prop('tl'), expr: 'calc((var(--gamut-wavelength,550) - 550) / 150)' },
    { name: tpProp, expr: `calc((x * ${ref('tl')} + y) * ${ref('tl')} + z)` },
    { name: prop('tr'), expr: `var(${tpProp}) var(${tpProp}) var(${tpProp}) / 1` },
    { name: wxProp, expr: `color(from ${ref('sh')} xyz none none none / x)` },
    { name: wyProp, expr: `color(from ${ref('sh')} xyz none none none / y)` },
    { name: prop('sh'), expr: shExpr },
  ];
  const lightModifiers = Object.entries(terms).map(([light, values]) => ({
    selector: light === 'f11' ? '.illuminant-f11, .illuminant-fl11' : `.illuminant-${light}`,
    decls: values.map((v, i) => ({ name: prop('l' + i), expr: light === 'd65' ? 'initial' : v })),
  }));
  // Row-sum-exact 2-step Gauss-Newton upsampler is an exact fixed point on all neutrals, so e1/e2 need no grey bypass!
  const p1Css = neuralSpectralPart('.spectral-mix-lookup, .spectral-mix', p1Ref, { keyPrefix: '--gamut--jh-net-', output: e1Prop, weightPrefix: '--gamut--jh-w-', emitWeights: true, outAlpha: '1', extraDecls: [`${prop('p1')}:${p1}`] });
  const p2Css = neuralSpectralPart('.spectral-mix', p2Ref, { keyPrefix: '--gamut--jh-net2-', output: prop('e2'), weightPrefix: '--gamut--jh-w-', emitWeights: false, outAlpha: '1' });
  return {
    p1, p2, commonSteps, lightModifiers, p1Css, p2Css,
    outExpr: withMass(mixSum),
    reflExpr: withMassNone(`color(from ${mixKsInline(prop('tr'))} xyz var(${rfTpl}) / none)`),
  };
}

export function spectralMixDirectFunctions(pool) {
  const k = spectralMixPartIr();
  const netIr = neuralSpectralIr('var(--gamut-pigment-1)', { keyPrefix: '--gamut--jh-net-', weightPrefix: '--gamut--jh-w-' });
  const smCoeffFn = compileHelperFunction({
    fnName: '--gamut--sm-coeff',
    args: ['--gamut-pigment-1 <color>: currentColor'],
    registers: [],
    steps: netIr.steps,
    result: netIr.result,
    returnType: '<color>',
    paramSteps: true,
  });
  const spectralMixFn = compilePartFunction({
    name: 'spectral-mix',
    args: ['--gamut-pigment-1', '--gamut-pigment-2 none', '--gamut-weight-1 none', '--gamut-weight-2 none'],
    registers: ['e1', 'sh'].map((x) => ({ name: prop(x), syntax: '<color>', initial: 'transparent' })),
    steps: [
      { name: '--gamut-pigment', expr: 'initial' },
      { name: '--gamut-in', expr: 'initial' },
      { name: prop('l0'), expr: 'initial' },
      { name: prop('l1'), expr: 'initial' },
      { name: prop('p1'), expr: k.p1 },
      { name: prop('e1'), expr: `--gamut--sm-coeff(${k.p1})` },
      { name: prop('e2'), expr: `--gamut--sm-coeff(${k.p2})` },
      ...k.commonSteps,
    ],
    outExpr: k.outExpr,
  }, pool);
  return {
    helpersBefore: { 'spectral-mix': [smCoeffFn] },
    byPart: new Map([['spectral-mix', spectralMixFn]]),
  };
}

// Signed little-endian int16 (a,b,c,1) projective knots. Reproduce with
// node test/spectral-upsample-check.mjs --bake-lut.
const tableBase64 = `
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
IFktbBLDAV0ZUi5WGY0BAAAAAJg6AAA=
`;
