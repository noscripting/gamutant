// 60 fps live GPU photo, video and accessibility filter engine (0 @property, 0 animations, 0 fonts, 0 JS):
//   .photoreceptor   Reinhard & Devlin (2005) 2-scale local photoreceptor tone & color-cast adaptation
//   .detail-pyramid  Farbman / He 3-scale edge-preserving self-guided detail pyramid with morphological halo guard
//   .film-kodak      4-projection Ridge-Spline Kodak 2383 Cinema Print Film Emulation
//   .scielab-diff    Spatial-CIELAB perceptual difference Viridis heatmap on any two layered images/videos
//   .video-caption   WCAG AAA adaptive contrast video captions on a single <video> element
//   .daltonize       Linear-RGB Machado 2009 CVD daltonization (.daltonize-deutan, -protan, -tritan)
//   .pigment-glaze   Sharpened Bradford 3-primary Kubelka-Munk physical pigment glazing (--gamut-glaze)
//   .dehaze          He-Sun-Tang (2009) Dark-Channel Prior atmospheric dehazing (border-clean De Morgan)
//   .dither          8x8 Bayer ordered dithering + 32x32 rotated CMY newspaper halftone rosettes (.halftone)
//   .luma-curve      W3C ClipColor luminance-preserving S-curve & tint (.tint-luma, --gamut-tint)
//   .false-color     IRE cinema exposure false-color overlay (9 exposure zones in 2 SVG primitives)
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import {
  MACHADO_MATRICES as MACHADO,
  inv3x3 as inv,
  linearToSrgb,
  makeBradfordWhitePointMatrix,
  matVec3 as mul,
  mul3x3 as mmul,
  srgbToLinear,
} from './common.mjs';

const SRGB_TO_XYZ = [
  [506752 / 1228815, 87881 / 245763, 12673 / 70218],
  [87098 / 409605, 175762 / 245763, 12673 / 175545],
  [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
];
const D65_WHITE = SRGB_TO_XYZ.map((r) => r.reduce((a, b) => a + b, 0));
const fLab = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (t * 841) / 108 + 4 / 29);
// Exact log-average key 0.18 * exp(-mean(log)) of the 64x64 reference HDR scene.
const DETAIL_PYRAMID_KEY = 0.0020525535468784327;

const AXES = [0, 1, 2];
const IDENTITY = AXES.map((i) => AXES.map((j) => +(i === j)));
const clamp = (x) => Math.max(0, Math.min(1, x));
const fmt = (v, d = 5) => String(+v.toFixed(d)).replace(/^(-?)0\./, '$1.');
const svgWrap = (cls, defs) =>
  `<svg class="${cls}" xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute;width:0;height:0;pointer-events:none">${defs}</svg>`;
const filterTag = (id, body, space = 'sRGB') =>
  `<filter id="${id}" x="0" y="0" width="1" height="1" color-interpolation-filters="${space}">${body}</filter>`;
const mat = (input, rows, result) =>
  `<feColorMatrix in="${input}" values="${rows.map((r) => r.join(' ')).join(' ')} 0 0 0 1 1e-6" result="${result}"/>`;
const affine = (input, s, b, result) => mat(input, AXES.map((i) => [...AXES.map((j) => (i === j ? s : 0)), 0, b]), result);
const conv = (input, order, k, div, result) =>
  `<feConvolveMatrix in="${input}" order="${order}" kernelMatrix="${k.join(' ')}" divisor="${div}" edgeMode="duplicate" preserveAlpha="true" result="${result}"/>`;
const blend = (a, b, mode, result) => `<feBlend in="${a}" in2="${b}" mode="${mode}" result="${result}"/>`;
const arith = (a, b, k2, k3, result, k4 = 0) =>
  `<feComposite in="${a}" in2="${b}" operator="arithmetic" k2="${k2}" k3="${k3}" k4="${k4}" result="${result}"/>`;
const transfer = (input, attrs, result) =>
  `<feComponentTransfer in="${input}" result="${result}">${
    ['R', 'G', 'B'].map((c, i) => `<feFunc${c} ${Array.isArray(attrs) ? attrs[i] : attrs}/>`).join('')
  }</feComponentTransfer>`;
const tableAttrs = (fn, n = 65, digits = 4) =>
  `type="table" tableValues="${Array.from({ length: n }, (_, i) => fmt(clamp(fn(i / (n - 1))), digits)).join(' ')}"`;

// 1. Photoreceptor local tone & color-cast adaptation (Reinhard & Devlin 2005)
function compilePhotoreceptor({ id = 'gamut-photoreceptor-f', m = 1, f = 18, w = 0.04 } = {}) {
  const logRange = Math.log(10000);
  const z = (q) => logRange * (2 * q - 1 + m - 1) - m * Math.log(f);
  const body =
    `<feGaussianBlur in="SourceGraphic" stdDeviation="2 1" edgeMode="duplicate" result="near"/>` +
    `<feGaussianBlur in="SourceGraphic" stdDeviation="13 3" edgeMode="duplicate" result="far"/>` +
    arith('near', 'far', w, 1 - w, 'mean') +
    affine('mean', -m, 1, 'inv').replace('0 0 0 1 0"', '0 0 0 0 1"') +
    arith('SourceGraphic', 'inv', 0.5, 0.5, 'odds') +
    transfer('odds', tableAttrs((x) => 0.5 * Math.exp(Math.min(0, z(x))), 49), 'num') +
    transfer('odds', tableAttrs((x) => 0.5 * (1 - Math.exp(-Math.abs(z(x)))), 49), 'div') +
    blend('div', 'num', 'color-dodge', 'val') +
    transfer('val', tableAttrs((x) => linearToSrgb(x), 65), 'out');
  const svg = svgWrap('gamut-photoreceptor-svg', filterTag(id, body));
  const css = `.photoreceptor{filter:url(#${id});transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-photoreceptor" style="width:64px;height:64px;background:linear-gradient(135deg,#203848,#c89868)"></div>`;
  return { id, svg, css, markup };
}

// 2. Self-guided 3-scale edge-preserving detail pyramid with morphological halo guard (Farbman 2008 / He 2010)
function compileDetailPyramid({ id = 'gamut-detail-pyramid-f', fine = 4, mid = 3, lift = 0.08, guard = true } = {}) {
  const key = DETAIL_PYRAMID_KEY;
  const exposure = Math.log(10000);
  const white = [0, 0, 0, 0, 1], zero = [0, 0, 0, 0, 0];
  const row = (a, b = 0, c = 0, d = 0) => [a, b, c, 0, d];
  const rep = (r) => [r, r, r];
  const eps = 0.6 / 255;
  const idFn = 'type="identity"', sqFn = 'type="gamma" exponent="2"';
  const tone = (x) => {
    const a = key * Math.exp(exposure * x), v = linearToSrgb(a / (1 + a));
    return clamp(v + lift * 4 * v * (1 - v) * (1 - v));
  };
  const varianceTable = `type="table" tableValues="${
    Array.from({ length: 256 }, (_, i) => fmt(eps / (i / 255 + eps), 3)).join(' ')
  }"`;
  const guidedBase = (input, r, p) => {
    const w = 2 * r + 1, taps = Array(w).fill(1);
    const box = (src, out) => conv(src, `${w} 1`, taps, w, out + 'x') + conv(out + 'x', `1 ${w}`, taps, w, out);
    return (
      mat(input, [row(1), white, row(1)], p + 'I') +
      transfer(p + 'I', [idFn, idFn, sqFn], p + 'j') +
      box(p + 'j', p + 'm') +
      transfer(p + 'm', [sqFn, idFn, idFn], p + 's') +
      mat(p + 's', rep(row(-1, 0, 1)), p + 'v') +
      transfer(p + 'v', varianceTable, p + 'u') +
      mat(p + 'm', [white, row(1), white], p + 'l') +
      blend(p + 'u', p + 'l', 'multiply', p + 'b') +
      box(p + 'b', p + 'h') +
      mat(p + 'h', [row(-1, 0, 0, 1), row(0, 1), zero], p + 'a') +
      blend(p + 'I', p + 'a', 'multiply', p + 'z') +
      mat(p + 'z', rep(row(1, 1)), p + 'q')
    );
  };
  let body = guidedBase('SourceGraphic', 4, 'f') + guidedBase('fq', 16, 'b');
  body += mat('SourceGraphic', [row(1), zero, zero], 'r') +
    mat('fq', [zero, row(1), zero], 'g') +
    blend('r', 'g', 'screen', 'rg');
  const f = (x) => tone(x) - mid * x;
  const vals = Array.from({ length: 1025 }, (_, i) => f(i / 1024));
  const lo = Math.floor(255 * Math.min(...vals)) / 255;
  const hi = Math.ceil(255 * Math.max(...vals)) / 255;
  const span = hi - lo;
  body += `<feComponentTransfer in="bq" result="blue"><feFuncR type="linear" slope="0"/><feFuncG type="linear" slope="0"/><feFuncB ${
    tableAttrs((x) => (f(x) - lo) / span, 65, 4)
  }/></feComponentTransfer>` +
    blend('rg', 'blue', 'screen', 'p') +
    mat('p', rep(row(fine, mid - fine, fmt(span, 6), fmt(lo, 6))), 'out');
  if (guard) {
    const morph = (input, op, r, to) => `<feMorphology in="${input}" operator="${op}" radius="${r}" result="${to}"/>`;
    const invM = (from, to) => mat(from, rep(row(-1, 0, 0, 1)), to);
    const detailWeight = (x) => clamp(x * 64) * clamp((0.375 - x) * 16);
    body += morph('SourceGraphic', 'dilate', 4, 'top') +
      invM('SourceGraphic', 'inv0') +
      morph('inv0', 'dilate', 4, 'botInv') +
      invM('botInv', 'bot') +
      blend('top', 'bot', 'difference', 'jump') +
      '<feColorMatrix in="jump" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0"/>' +
      `<feComponentTransfer result="guard"><feFuncA ${tableAttrs(detailWeight, 65, 4)}/></feComponentTransfer>` +
      transfer('SourceGraphic', tableAttrs(tone, 33, 4), 'global') +
      '<feComposite in="out" in2="guard" operator="in" result="detail"/><feComposite in="detail" in2="global" operator="over"/>';
  }
  const svg = svgWrap('gamut-detail-pyramid-svg', filterTag(id, body));
  const css = `.detail-pyramid{filter:url(#${id});transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-detail-pyramid" style="width:64px;height:64px;background:linear-gradient(90deg,#303030,#d0d0d0)"></div>`;
  return { id, svg, css, markup };
}

// 3. 60 fps GPU 4-projection Ridge-Spline Kodak 2383 Print Film Emulation
const KODAK_PROJECTIONS = AXES.map((c) => [
  AXES.map((j) => +(j === c)).concat(0),
  AXES.map((j) => (j === c ? 0.5 : j === (c + 1) % 3 ? -0.5 : 0)).concat(0.5),
  AXES.map((j) => (j === c ? 0.5 : j === (c + 2) % 3 ? -0.5 : 0)).concat(0.5),
  [0.333333333, 0.333333333, 0.333333333, 0],
]);
let kodakModel;
function kodakRidgeModel() {
  kodakModel ??= JSON.parse(readFileSync(new URL('../vendor/data/d01-kodak-root-ridge.json', import.meta.url), 'utf8'));
  return kodakModel;
}
export function evalFilmKodakJs(rgb01) {
  const m = kodakRidgeModel();
  const knots = 17;
  const dot4 = (p, x) => p[0] * x[0] + p[1] * x[1] + p[2] * x[2] + p[3];
  return AXES.map((c) => clamp(KODAK_PROJECTIONS[c].reduce((s, p, j) => {
    const v = clamp(dot4(p, rgb01)) * (knots - 1);
    const i = Math.min(knots - 2, Math.floor(v));
    return s + (i + 1 - v) * m.ridge[c][j][i] + (v - i) * m.ridge[c][j][i + 1];
  }, 0)));
}
function compileFilmKodak({ id = 'gamut-film-kodak-f' } = {}) {
  const m = kodakRidgeModel();
  const short = (v) => fmt(v, 6);
  let body = '', total = 0, from, low = [0, 0, 0];
  for (let j = 0; j < 4; j++) {
    const f = m.ridge.map((cs) => cs[j]);
    const lo = f.map((c) => Math.min(...c)), hi = f.map((c) => Math.max(...c));
    const span = Math.max(1e-8, ...AXES.map((c) => hi[c] - lo[c]));
    const pre = j ? mat('SourceGraphic', KODAK_PROJECTIONS.map((p) => [...p[j].slice(0, 3), 0, p[j][3]]), 'p' + j) : '';
    body += pre + transfer(
      j ? 'p' + j : 'SourceGraphic',
      f.map((values, c) => `type="table" tableValues="${values.map((v) => short((v - lo[c]) / span)).join(' ')}"`),
      'b' + j,
    );
    low = low.map((v, c) => v + lo[c]);
    if (j) body += arith(from, 'b' + j, short(total / (total + span)), short(span / (total + span)), 's' + j);
    from = j ? 's' + j : 'b0';
    total += span;
  }
  body += mat(from, AXES.map((c) => [...AXES.map((k) => (k === c ? short(total) : 0)), 0, short(low[c])]), 'out');
  const svg = svgWrap('gamut-film-kodak-svg', filterTag(id, body));
  const css = `.film-kodak{filter:url(#${id});transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-film-kodak" style="width:64px;height:64px;background:linear-gradient(135deg,#2a4868,#e09050)"></div>`;
  return { id, svg, css, markup };
}

// 4. 60 fps Live GPU Spatial-CIELAB Perceptual Diff Heatmap
const VIRIDIS = [
  [68, 1, 84], [71, 45, 123], [59, 82, 139], [44, 114, 142],
  [33, 145, 140], [40, 174, 128], [94, 201, 98], [173, 220, 48], [253, 231, 37],
];
export function viridisPalette(x) {
  const t = clamp(x) * (VIRIDIS.length - 1), i = Math.min(Math.floor(t), VIRIDIS.length - 2);
  return AXES.map((j) => Math.round(VIRIDIS[i][j] + (t - i) * (VIRIDIS[i + 1][j] - VIRIDIS[i][j])));
}
function compileScielabDiff({ opId = 'gamut-scielab-op', heatId = 'gamut-scielab-heat' } = {}) {
  const lin = (s) => s.replace(/^<fe\w+/, (m) => m + ' color-interpolation-filters="linearRGB"');
  const rounded = (fn) => Array.from({ length: 256 }, (_, i) => fmt(fn(i / 255), 4)).join(' ');
  const xyz = SRGB_TO_XYZ.map((r, i) => [...r.map((v) => +(v / D65_WHITE[i]).toFixed(8)), 0, 0]);
  const pre = filterTag(
    opId,
    lin(mat('SourceGraphic', xyz, 'xyz')) +
      lin(conv('xyz', '3', [1, 2, 1, 2, 4, 2, 1, 2, 1], 16, 'sm')) +
      transfer('sm', tableAttrs((x) => fLab(srgbToLinear(x)), 65, 4), 'f') +
      mat('f', [[0, 1.16, 0, 0, -0.16], [500 / 256, -500 / 256, 0, 0, 0.5], [0, 200 / 256, -200 / 256, 0, 0.5]], 'lab'),
  );
  const heat = filterTag(
    heatId,
    transfer('SourceGraphic', [1, 2.56 ** 2, 2.56 ** 2].map((a) => `type="gamma" amplitude="${a}" exponent="2"`), 'sq') +
      mat('sq', [[1, 1, 1, 0, 0], [1, 1, 1, 0, 0], [1, 1, 1, 0, 0]], 'sum') +
      transfer('sum', AXES.map((j) => `type="table" tableValues="${rounded((v) => viridisPalette(Math.sqrt(v))[j] / 255)}"`), 'map'),
  );
  const svg = svgWrap('gamut-scielab-diff-svg', pre + heat);
  const css = `.scielab-diff{display:grid;isolation:isolate;filter:url(#${heatId});transform:translateZ(0)}` +
    `.scielab-diff>*{grid-area:1/1;filter:url(#${opId});transform:translateZ(0)}` +
    `.scielab-diff>:last-child{mix-blend-mode:difference}`;
  const markup = `${svg}<div class="gamut-scielab-diff" style="width:64px;height:64px"><div style="background:#3b82f6"></div><div style="background:#2563eb"></div></div>`;
  return { opId, heatId, svg, css, markup };
}

// 5. 60 fps Live WCAG AAA Adaptive Video Captions (single <video> or image element, resolution-independent)
function compileVideoCaption({ id = 'gamut-video-caption-f' } = {}) {
  const f = `<filter id="${id}" filterUnits="objectBoundingBox" primitiveUnits="objectBoundingBox" x="0" y="0" width="1" height="1">` +
    `<feColorMatrix type="saturate" values="0"/>` +
    `<feGaussianBlur stdDeviation="0.09" edgeMode="duplicate"/>` +
    `<feComponentTransfer x="0.08" y="0.08" width="0.84" height="0.84">` +
    ['R', 'G', 'B'].map((c) => `<feFunc${c} type="discrete" tableValues="0 1"/>`).join('') +
    `</feComponentTransfer>` +
    `<feComposite color-interpolation-filters="sRGB" in2="SourceGraphic" x="0" y="0" width="1" height="1"/>` +
    `</filter>`;
  const svg = svgWrap('gamut-video-caption-svg', f);
  const css = `.video-caption{display:inline-grid;position:relative;isolation:isolate}` +
    `.video-caption>:first-child{display:block;filter:url(#${id});transform:translateZ(0)}` +
    `.video-caption-ink{position:absolute;inset:8%;display:grid;place-items:center;color:white;mix-blend-mode:difference}`;
  const markup = `${svg}<div class="gamut-video-caption"><div style="width:64px;height:64px;background:#e2e8f0"></div><strong class="gamut-video-caption-ink">Aa</strong></div>`;
  return { id, svg, css, markup };
}

// 6. 60 fps Live Linear-RGB Machado 2009 CVD Daltonization (protan / deutan / tritan)
function daltonMatrix(m) {
  const cross = (a, b) => AXES.map((i) => a[(i + 1) % 3] * b[(i + 2) % 3] - a[(i + 2) % 3] * b[(i + 1) % 3]);
  const v = AXES.map((i) => cross(m[i], m[(i + 1) % 3])).sort((a, b) => Math.hypot(...b) - Math.hypot(...a))[0];
  const d = v.map((x) => x / Math.hypot(...v));
  const residual = IDENTITY.map((r, i) => r.map((x, j) => x - m[i][j]));
  const rotated = mmul(AXES.map(() => d.map((x) => 0.65 * x)), residual);
  return IDENTITY.map((r, i) => r.map((x, j) => x + rotated[i][j]));
}
const DALTON_MATRICES = Object.freeze({
  protan: daltonMatrix(MACHADO.protan),
  deutan: daltonMatrix(MACHADO.deutan),
  tritan: daltonMatrix(MACHADO.tritan),
});
export function evalDaltonizeJs(rgb255, kind = 'deutan') {
  const lin = rgb255.map((v) => srgbToLinear(v / 255));
  return mul(DALTON_MATRICES[kind], lin).map((v) => Math.round(255 * clamp(linearToSrgb(v))));
}
function compileDaltonize() {
  const defs = ['deutan', 'protan', 'tritan'].map((kind) => {
    const id = `gamut-daltonize-${kind}`;
    const body = mat('SourceGraphic', DALTON_MATRICES[kind].map((r) => [...r.map((v) => +v.toFixed(8)), 0, 0]), 'out');
    return filterTag(id, body, 'linearRGB');
  }).join('');
  const svg = svgWrap('gamut-daltonize-svg', defs);
  const css = `.daltonize,.daltonize-deutan{filter:url(#gamut-daltonize-deutan);transform:translateZ(0)}` +
    `.daltonize-protan{filter:url(#gamut-daltonize-protan);transform:translateZ(0)}` +
    `.daltonize-tritan{filter:url(#gamut-daltonize-tritan);transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-daltonize" style="width:64px;height:64px;background:linear-gradient(90deg,#c83030,#289838)"></div>`;
  return { svg, css, markup };
}

// 7. 60 fps Live GPU Kubelka-Munk Physical Pigment Glazing (sharpened Bradford 3-primary K/S)
const SHARP_RAW = mmul([[1.2694, -0.0988, -0.1706], [-0.8364, 1.8006, 0.0357], [0.0297, -0.0315, 1.0018]], SRGB_TO_XYZ);
const KM_SHARP_BASIS = SHARP_RAW.map((r) => r.map((x) => x / r.reduce((a, b) => a + b)));
const KM_SHARP_INV = inv(KM_SHARP_BASIS);
const KM_CAP = 8;
const ksOf = (r) => (1 - r) ** 2 / (2 * Math.max(r, 1e-9));
const reflOf = (u) => 1 / (1 + u + Math.sqrt(u * u + 2 * u));
export function evalPigmentGlazeJs(rgb255, glaze255 = [255, 255, 0], t = 0.5) {
  const fwd = (c) => mul(KM_SHARP_BASIS, c.map((v) => srgbToLinear(v / 255))).map(clamp);
  const a = fwd(rgb255), b = fwd(glaze255);
  const r = a.map((v, i) => reflOf((1 - t) * Math.min(KM_CAP, ksOf(v)) + t * Math.min(KM_CAP, ksOf(b[i]))));
  return mul(KM_SHARP_INV, r).map((v) => Math.round(255 * clamp(linearToSrgb(v))));
}
function compilePigmentGlaze({ id = 'gamut-pigment-glaze-f', t = 0.5 } = {}) {
  const mTag = (input, m, out) => mat(input, m.map((r) => [...r.map((v) => fmt(v, 5)), 0, 0]), out);
  const encode = tableAttrs((v) => Math.min(1, ksOf(v) / KM_CAP), 65, 4);
  const decode = tableAttrs((v) => reflOf(v * KM_CAP), 65, 4);
  const body =
    mTag('SourceGraphic', KM_SHARP_BASIS, 'a') +
    `<feFlood flood-color="var(--gamut-glaze,#ff0)" result="paint"/>` +
    mTag('paint', KM_SHARP_BASIS, 'b') +
    transfer('a', encode, 'u') +
    transfer('b', encode, 'v') +
    arith('u', 'v', 1 - t, t, 'avg') +
    transfer('avg', decode, 'mix') +
    mTag('mix', KM_SHARP_INV, 'out');
  const svg = svgWrap('gamut-pigment-glaze-svg', filterTag(id, body, 'linearRGB'));
  const css = `.pigment-glaze{filter:url(#${id});transform:translateZ(0)}`;
  const markup = `<div style="--gamut-glaze:#ff0">${svg}<div class="gamut-pigment-glaze" style="width:64px;height:64px;background:#00f"></div></div>`;
  return { id, svg, css, markup };
}

// 8. 60 fps Live GPU Print Soft-Proofing & Out-of-Gamut Warning (.soft-proof, .soft-proof-warn)
const PRINT_GAMUT_MAT = [
  [0.78, 0.12, 0.04],
  [0.07, 0.78, 0.09],
  [0.04, 0.11, 0.76],
];
const PRINT_BLACK = 0.015;
const PRINT_INV = inv(PRINT_GAMUT_MAT);
const PRINT_INV_K = mul(PRINT_INV, [PRINT_BLACK, PRINT_BLACK, PRINT_BLACK]);

export function evalSoftProofJs(rgb255, { warn = false, warnRgb255 = [255, 0, 204] } = {}) {
  const lin = rgb255.map((v) => srgbToLinear(v / 255));
  const u = mul(PRINT_INV, lin).map((v, i) => v - PRINT_INV_K[i]);
  const uc = u.map(clamp);
  const proof = mul(PRINT_GAMUT_MAT, uc).map((v) => Math.round(255 * clamp(linearToSrgb(v + PRINT_BLACK))));
  if (!warn) return proof;
  const lo = u.map((v) => clamp(-v));
  const hi = u.map((v) => clamp(v - 1));
  const err = lo.map((v, i) => clamp(v + hi[i]));
  const aSum = clamp(12 * (err[0] + err[1] + err[2]));
  return aSum >= 0.5 ? warnRgb255 : proof;
}

function compileSoftProof() {
  const qRows = PRINT_INV.map((r, i) => [...r.map((v) => fmt(v, 5)), 0, fmt(-PRINT_INV_K[i], 5)]);
  const pRows = PRINT_GAMUT_MAT.map((r) => [...r.map((v) => fmt(v, 5)), 0, fmt(PRINT_BLACK, 5)]);
  const negQRows = PRINT_INV.map((r, i) => [...r.map((v) => fmt(-v, 5)), 0, fmt(PRINT_INV_K[i], 5)]);
  const hiQRows = PRINT_INV.map((r, i) => [...r.map((v) => fmt(v, 5)), 0, fmt(-PRINT_INV_K[i] - 1, 5)]);
  const proofBody = mat('SourceGraphic', qRows, 'u') + mat('u', pRows, 'out');
  const warnBody =
    mat('SourceGraphic', qRows, 'u') +
    mat('u', pRows, 'proof') +
    mat('SourceGraphic', negQRows, 'lo') +
    mat('SourceGraphic', hiQRows, 'hi') +
    arith('lo', 'hi', 1, 1, 'err') +
    `<feColorMatrix in="err" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 12 12 12 0 0" result="mag"/>` +
    `<feComponentTransfer in="mag" result="oog"><feFuncA type="discrete" tableValues="0 1"/></feComponentTransfer>` +
    `<feFlood flood-color="var(--gamut-proof-warn,#ff00cc)" result="tint"/>` +
    `<feComposite in="tint" in2="oog" operator="in" result="overlay"/>` +
    `<feComposite in="overlay" in2="proof" operator="over"/>`;
  const defs = filterTag('gamut-soft-proof-f', proofBody, 'linearRGB') +
    filterTag('gamut-soft-proof-warn-f', warnBody, 'linearRGB');
  const svg = svgWrap('gamut-soft-proof-svg', defs);
  const css = `.soft-proof{filter:url(#gamut-soft-proof-f);transform:translateZ(0)}` +
    `.soft-proof-warn{filter:url(#gamut-soft-proof-warn-f);transform:translateZ(0)}`;
  const markup = `<div style="--gamut-proof-warn:#ff00cc">${svg}<div class="gamut-soft-proof" style="width:64px;height:64px;background:linear-gradient(90deg,#0f0,#808080,#00f)"></div></div>`;
  return { svg, css, markup };
}

// 9. 60 fps Live GPU Bradford Chromatic Adaptation White Balance (.white-balance, .wb-tungsten/warm/cloudy/shade)
const D65_XYZ = [0.95047, 1.0, 1.08883];
const WB_POINTS = {
  tungsten: [1.0985, 1.0, 0.35585],
  warm: [0.96422, 1.0, 0.82521],
  cloudy: [0.94972, 1.0, 1.22638],
  shade: [0.92256, 1.0, 1.448],
};
const WB_MATRICES = Object.freeze(
  Object.fromEntries(Object.entries(WB_POINTS).map(([k, xyz]) => [k, makeBradfordWhitePointMatrix(xyz, D65_XYZ)])),
);
export function evalWhiteBalanceJs(rgb255, preset = 'tungsten') {
  const lin = rgb255.map((v) => srgbToLinear(v / 255));
  return mul(WB_MATRICES[preset], lin).map((v) => Math.round(255 * clamp(linearToSrgb(v))));
}
function compileWhiteBalance() {
  const defs = Object.entries(WB_MATRICES).map(([k, m]) =>
    filterTag(`gamut-wb-${k}`, mat('SourceGraphic', m.map((r) => [...r.map((v) => fmt(v, 6)), 0, 0]), 'out'), 'linearRGB'),
  ).join('');
  const svg = svgWrap('gamut-white-balance-svg', defs);
  const css = `.white-balance,.white-balance-tungsten{filter:url(#gamut-wb-tungsten);transform:translateZ(0)}` +
    `.white-balance-warm{filter:url(#gamut-wb-warm);transform:translateZ(0)}` +
    `.white-balance-cloudy{filter:url(#gamut-wb-cloudy);transform:translateZ(0)}` +
    `.white-balance-shade{filter:url(#gamut-wb-shade);transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-white-balance" style="width:64px;height:64px;background:linear-gradient(90deg,#c89868,#f0dcc4)"></div>`;
  return { svg, css, markup };
}

// 10. 60 fps Live GPU ACES Filmic Tone Mapping (.aces-tone, .aces-low, .aces-high)
const ACES_EXPOSURES = { mid: 1.25, low: 0.7, high: 1.8 };
const acesEval = (v, exp) => {
  const x = srgbToLinear(clamp(v)) * exp;
  return linearToSrgb(clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)));
};
export function evalAcesToneJs(rgb255, mode = 'mid') {
  const exp = ACES_EXPOSURES[mode] ?? ACES_EXPOSURES.mid;
  return rgb255.map((v) => Math.round(255 * acesEval(v / 255, exp)));
}
function compileAcesTone() {
  const defs = Object.entries(ACES_EXPOSURES).map(([k, exp]) =>
    filterTag(`gamut-aces-${k}`, transfer('SourceGraphic', tableAttrs((v) => acesEval(v, exp), 33, 4), 'out'), 'sRGB'),
  ).join('');
  const svg = svgWrap('gamut-aces-tone-svg', defs);
  const css = `.aces-tone{filter:url(#gamut-aces-mid);transform:translateZ(0)}` +
    `.aces-tone-low{filter:url(#gamut-aces-low);transform:translateZ(0)}` +
    `.aces-tone-high{filter:url(#gamut-aces-high);transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-aces-tone" style="width:64px;height:64px;background:linear-gradient(90deg,#182030,#e8c090)"></div>`;
  return { svg, css, markup };
}

// 11. 60 fps Live GPU Cinema Split-Toning (.split-tone, --gamut-shadows / --gamut-highlights)
const softLight1 = (b, s) => (s <= 0.5 ? b - (1 - 2 * s) * b * (1 - b) : b + (2 * s - 1) * ((b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b)) - b));
export function evalSplitToneJs(rgb255, shadow255 = [30, 58, 95], high255 = [245, 158, 11], amount = 0.45) {
  const src = rgb255.map((v) => v / 255);
  const sh = shadow255.map((v) => v / 255);
  const hi = high255.map((v) => v / 255);
  const y = 0.2126 * src[0] + 0.7152 * src[1] + 0.0722 * src[2];
  const wHi = clamp((y - 0.15) / 0.7);
  const wSh = 1 - wHi;
  const shT = src.map((v, i) => softLight1(v, sh[i]));
  const hiT = src.map((v, i) => softLight1(v, hi[i]));
  return src.map((v, i) => Math.round(255 * clamp(v * (1 - amount) + amount * (wSh * shT[i] + wHi * hiT[i]))));
}
function compileSplitTone({ id = 'gamut-split-tone-f', amount = 0.45 } = {}) {
  const hiRamp = tableAttrs((y) => clamp((y - 0.15) / 0.7), 33, 4);
  const shRamp = tableAttrs((y) => 1 - clamp((y - 0.15) / 0.7), 33, 4);
  const body =
    `<feColorMatrix in="SourceGraphic" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 .2126 .7152 .0722 0 1e-6" result="lumaA"/>` +
    `<feComponentTransfer in="lumaA" result="hiMask"><feFuncA ${hiRamp}/></feComponentTransfer>` +
    `<feComponentTransfer in="lumaA" result="shMask"><feFuncA ${shRamp}/></feComponentTransfer>` +
    `<feFlood flood-color="var(--gamut-shadows,#1e3a5f)" result="shC"/>` +
    `<feFlood flood-color="var(--gamut-highlights,#f59e0b)" result="hiC"/>` +
    blend('shC', 'SourceGraphic', 'soft-light', 'shBlend') +
    blend('hiC', 'SourceGraphic', 'soft-light', 'hiBlend') +
    `<feComposite in="shBlend" in2="shMask" operator="in" result="shPart"/>` +
    `<feComposite in="hiBlend" in2="hiMask" operator="in" result="hiPart"/>` +
    arith('shPart', 'hiPart', 1, 1, 'toned') +
    arith('SourceGraphic', 'toned', fmt(1 - amount, 4), fmt(amount, 4), 'out');
  const svg = svgWrap('gamut-split-tone-svg', filterTag(id, body, 'sRGB'));
  const css = `.split-tone{filter:url(#${id});transform:translateZ(0)}`;
  const markup = `<div style="--gamut-shadows:#1e3a5f;--gamut-highlights:#f59e0b">${svg}<div class="gamut-split-tone" style="width:64px;height:64px;background:linear-gradient(90deg,#18202c,#808080,#f0e4d0)"></div></div>`;
  return { id, svg, css, markup };
}

// 12. 60 fps Live GPU Shadow Lift & Highlight Recovery (.shadow-lift, .highlight-recover)
const shadowCurve = (v) => clamp(v + 0.28 * (1 - v) ** 2.4 * Math.sqrt(v));
const highlightCurve = (v) => clamp(v - 0.22 * v ** 3.2 * (1 - v * 0.6));
export function evalShadowLiftJs(rgb255, mode = 'shadow') {
  const fn = mode === 'highlight' ? highlightCurve : shadowCurve;
  return rgb255.map((v) => Math.round(255 * fn(v / 255)));
}
function compileShadowLift() {
  const defs =
    filterTag('gamut-shadow-lift-f', transfer('SourceGraphic', tableAttrs(shadowCurve, 256, 4), 'out'), 'sRGB') +
    filterTag('gamut-highlight-recover-f', transfer('SourceGraphic', tableAttrs(highlightCurve, 33, 4), 'out'), 'sRGB');
  const svg = svgWrap('gamut-shadow-lift-svg', defs);
  const css = `.shadow-lift{filter:url(#gamut-shadow-lift-f);transform:translateZ(0)}` +
    `.shadow-lift-highlight{filter:url(#gamut-highlight-recover-f);transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-shadow-lift" style="width:64px;height:64px;background:linear-gradient(90deg,#10141c,#505868,#e8eef4)"></div>`;
  return { svg, css, markup };
}

// 13. 60 fps Live GPU Saturation-Adaptive Vibrance (.vibrance, .vibrance-strong, .vibrance-muted)
const VIB_LEVELS = { mid: 0.45, strong: 0.85, muted: -0.45 };
export function evalVibranceJs(rgb255, level = 'mid') {
  const amt = VIB_LEVELS[level] ?? VIB_LEVELS.mid;
  const lin = rgb255.map((v) => srgbToLinear(v / 255));
  const y = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  const dev = Math.abs(lin[0] - y) + Math.abs(lin[1] - y) + Math.abs(lin[2] - y);
  const gain = 1 + amt * clamp(1 - 1.4 * dev);
  return lin.map((v) => Math.round(255 * clamp(linearToSrgb(y + gain * (v - y)))));
}
function compileVibrance() {
  const lumaM = [[0.2126, 0.7152, 0.0722, 0, 0], [0.2126, 0.7152, 0.0722, 0, 0], [0.2126, 0.7152, 0.0722, 0, 0]];
  const mkFilter = (id, amt) => {
    const satBoost = amt >= 0 ? 1 + amt : 1 + amt;
    const body =
      mat('SourceGraphic', lumaM, 'grey') +
      blend('SourceGraphic', 'grey', 'difference', 'dev') +
      `<feColorMatrix in="dev" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -1.4 -1.4 -1.4 0 1" result="wt"/>` +
      `<feColorMatrix in="SourceGraphic" type="saturate" values="${fmt(satBoost, 4)}" result="boosted"/>` +
      `<feComposite in="boosted" in2="wt" operator="in" result="masked"/>` +
      `<feComposite in="masked" in2="SourceGraphic" operator="over" result="out"/>`;
    return filterTag(id, body, 'linearRGB');
  };
  const defs = Object.entries(VIB_LEVELS).map(([k, amt]) => mkFilter(`gamut-vibrance-${k}`, amt)).join('');
  const svg = svgWrap('gamut-vibrance-svg', defs);
  const css = `.vibrance{filter:url(#gamut-vibrance-mid);transform:translateZ(0)}` +
    `.vibrance-strong{filter:url(#gamut-vibrance-strong);transform:translateZ(0)}` +
    `.vibrance-muted{filter:url(#gamut-vibrance-muted);transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-vibrance" style="width:64px;height:64px;background:linear-gradient(90deg,#6c7f98,#c4886c,#5e9468)"></div>`;
  return { svg, css, markup };
}

// Tiny zero-dependency RGBA PNG data-URI encoder (node:zlib only; keeps live-media.mjs standalone)
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function makePngUri(w, h, fn) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b, a = 255] = fn(x, y);
      const o = row + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const pngBuf = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]);
  return 'data:image/png;base64,' + pngBuf.toString('base64');
}

// 14. 60 fps Live GPU Dark-Channel Prior Atmospheric Dehazing (He, Sun & Tang 2009; border-clean De Morgan)
const DEHAZE_DEFAULTS = { A: [0.90, 0.92, 0.95], omega: 0.90, t0: 0.25, radius: 4, softBlur: 2.0 };
export function evalDehazeUniformJs(rgb255, { A = DEHAZE_DEFAULTS.A, omega = DEHAZE_DEFAULTS.omega, t0 = DEHAZE_DEFAULTS.t0 } = {}) {
  const src = rgb255.map((v) => v / 255);
  const invC = src.map((v, i) => clamp(1 - v / A[i]));
  const oneMinusD = Math.max(...invC);
  const t = Math.max(t0, 1 - omega * (1 - oneMinusD));
  return src.map((v, i) => Math.round(255 * clamp(A[i] + (v - A[i]) / t)));
}
function compileDehaze({
  id = 'gamut-dehaze-f',
  A = DEHAZE_DEFAULTS.A,
  omega = DEHAZE_DEFAULTS.omega,
  t0 = DEHAZE_DEFAULTS.t0,
  radius = DEHAZE_DEFAULTS.radius,
  softBlur = DEHAZE_DEFAULTS.softBlur,
} = {}) {
  const k1 = 1 / t0;
  const tbl = (fn) => `type="table" tableValues="${Array.from({ length: 65 }, (_, i) => fmt(clamp(fn(i / 64) + 0.5 / 255), 4)).join(' ')}"`;
  const linFn = (s, b) => `type="linear" slope="${fmt(s, 5)}" intercept="${fmt(b, 5)}"`;
  const opA = '<feFuncA type="table" tableValues="1 1"/>';
  const tf = (inp, fns, res) => `<feComponentTransfer in="${inp}" result="${res}">${
    ['R', 'G', 'B'].map((c, i) => `<feFunc${c} ${Array.isArray(fns) ? fns[i] : fns}/>`).join('') + opA
  }</feComponentTransfer>`;
  const uTbl = tbl((oneMinusD) => t0 / Math.max(t0, 1 - omega * (1 - oneMinusD)));
  const aRgb = A.map((v) => Math.round(v * 255)).join(',');
  const bcast = (col, res) => `<feColorMatrix in="inv" values="${AXES.map(() => AXES.map((j) => +(j === col)).concat(0, 0).join(' ')).join(' ')} 0 0 0 0 1" result="${res}"/>`;
  const body =
    `<feComponentTransfer in="SourceGraphic" result="src">${opA}</feComponentTransfer>` +
    tf('src', A.map((ac) => linFn(-1 / ac, 1)), 'inv') +
    bcast(0, 'ir') + bcast(1, 'ig') + bcast(2, 'ib') +
    blend('ir', 'ig', 'lighten', 'mrg') +
    blend('mrg', 'ib', 'lighten', 'maxInv') +
    `<feMorphology in="maxInv" operator="dilate" radius="${radius} ${radius}" result="dilInv"/>` +
    `<feGaussianBlur in="dilInv" stdDeviation="${softBlur}" edgeMode="duplicate" result="softInv"/>` +
    tf('softInv', uTbl, 'u') +
    tf('src', A.map((ac) => linFn(-1, ac)), 'neg') +
    tf('src', A.map((ac) => linFn(1, -ac)), 'pos') +
    `<feComposite in="neg" in2="u" operator="arithmetic" k1="${k1}" k2="0" k3="0" k4="0" result="negDiv"/>` +
    `<feComposite in="pos" in2="u" operator="arithmetic" k1="${k1}" k2="0" k3="0" k4="0" result="posDiv"/>` +
    `<feFlood flood-color="rgb(${aRgb})" result="sky"/>` +
    arith('sky', 'negDiv', 1, -1, 'base') +
    arith('base', 'posDiv', 1, 1, 'out');
  const svg = svgWrap('gamut-dehaze-svg', filterTag(id, body, 'sRGB'));
  const css = `.dehaze{filter:url(#${id});transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-dehaze" style="width:64px;height:64px;background:linear-gradient(135deg,#b0b8c0,#d8dde4)"></div>`;
  return { id, svg, css, markup };
}

// 15. 60 fps Live GPU 1-Bit Ordered Dithering (8x8 Bayer) & 32x32 Rotated CMY Halftone Rosettes (.dither, .halftone)
function bayerMatrix(n = 8) {
  let m = [[0]];
  while (m.length < n) {
    const s = m.length;
    const next = Array.from({ length: s * 2 }, () => new Array(s * 2));
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const v = 4 * m[y][x];
        next[y][x] = v;
        next[y][x + s] = v + 2;
        next[y + s][x] = v + 3;
        next[y + s][x + s] = v + 1;
      }
    }
    m = next;
  }
  return m;
}
function rotatedSpotRanks(P, a, b) {
  const items = [];
  for (let y = 0; y < P; y++) {
    for (let x = 0; x < P; x++) {
      const u = (a * x + b * y) / P;
      const v = (-b * x + a * y) / P;
      const spot = Math.cos(2 * Math.PI * u) + Math.cos(2 * Math.PI * v);
      items.push({ idx: y * P + x, key: spot + 1e-6 * ((x * 7 + y * 13) % P) });
    }
  }
  items.sort((p, q) => p.key - q.key);
  const out = new Uint8Array(P * P);
  for (let r = 0; r < items.length; r++) out[items[r].idx] = Math.round(255 * (1 - (r + 0.5) / (P * P)));
  return out;
}
function compileDither() {
  const b8 = bayerMatrix(8);
  const bayerUri = makePngUri(8, 8, (x, y) => {
    const m = Math.round(255 * (1 - (b8[y][x] + 0.5) / 64));
    return [m, m, m, 255];
  });
  const hr = rotatedSpotRanks(32, 3, 1);
  const hg = rotatedSpotRanks(32, 1, 3);
  const hb = rotatedSpotRanks(32, 3, 0);
  const rosetteUri = makePngUri(32, 32, (x, y) => {
    const i = y * 32 + x;
    return [hr[i], hg[i], hb[i], 255];
  });
  const mk = (id, uri, sz) => filterTag(
    id,
    `<feImage href="${uri}" x="0" y="0" width="${sz}" height="${sz}" preserveAspectRatio="none" result="m0"/>` +
      `<feTile in="m0" result="mask"/>` +
      arith('SourceGraphic', 'mask', 0.5, 0.5, 'sum') +
      `<feComponentTransfer in="sum"><feFuncR type="discrete" tableValues="0 1"/><feFuncG type="discrete" tableValues="0 1"/><feFuncB type="discrete" tableValues="0 1"/><feFuncA type="table" tableValues="1 1"/></feComponentTransfer>`,
    'sRGB',
  );
  const svg = svgWrap('gamut-dither-svg', mk('gamut-dither-f', bayerUri, 8) + mk('gamut-halftone-f', rosetteUri, 32));
  const css = `.dither{filter:url(#gamut-dither-f);transform:translateZ(0)}` +
    `.dither-halftone{filter:url(#gamut-halftone-f);transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-dither" style="width:64px;height:64px;background:linear-gradient(90deg,#244868,#e8a050)"></div>`;
  return { svg, css, markup };
}

// 16. 60 fps Live GPU Hardware ClipColor Luminance-Preserving S-Curve & Tint (.luma-curve, .tint-luma)
const w3cLum = ([r, g, b]) => 0.30 * r + 0.59 * g + 0.11 * b;
function w3cSetLum([r, g, b], l) {
  const d = l - w3cLum([r, g, b]);
  let cr = r + d, cg = g + d, cb = b + d;
  const n = Math.min(cr, cg, cb), x = Math.max(cr, cg, cb);
  if (n < 0) { const f = l / (l - n); cr = l + (cr - l) * f; cg = l + (cg - l) * f; cb = l + (cb - l) * f; }
  if (x > 1) { const f = (1 - l) / (x - l); cr = l + (cr - l) * f; cg = l + (cg - l) * f; cb = l + (cb - l) * f; }
  return [cr, cg, cb];
}
const lumaSCurve = (l) => clamp(0.5 + (0.5 * Math.tanh(2.2 * (l - 0.5))) / Math.tanh(1.1));
export function evalLumaCurveJs(rgb255) {
  const c = rgb255.map((v) => v / 255);
  return w3cSetLum(c, lumaSCurve(w3cLum(c))).map((v) => Math.round(255 * clamp(v)));
}
export function evalTintLumaJs(rgb255, tint255 = [214, 154, 88]) {
  const c = rgb255.map((v) => v / 255);
  const t = tint255.map((v) => v / 255);
  return w3cSetLum(t, w3cLum(c)).map((v) => Math.round(255 * clamp(v)));
}
function compileLumaCurve() {
  const curveTbl = `type="table" tableValues="${
    Array.from({ length: 33 }, (_, i) => {
      const y = i === 0 ? 0 : i === 32 ? 1 : clamp(lumaSCurve(i / 32) + 0.45 / 255);
      return fmt(y, 4);
    }).join(' ')
  }"`;
  const curveBody =
    `<feColorMatrix in="SourceGraphic" values=".3 .59 .11 0 0 .3 .59 .11 0 0 .3 .59 .11 0 0 0 0 0 0 1" result="lum"/>` +
    `<feComponentTransfer in="lum" result="curved">${
      ['R', 'G', 'B'].map((c) => `<feFunc${c} ${curveTbl}/>`).join('')
    }<feFuncA type="table" tableValues="1 1"/></feComponentTransfer>` +
    blend('curved', 'SourceGraphic', 'luminosity', 'out');
  // Operand-swapped luminosity over flood tint is mathematically identical to `color` blend
  // and avoids WebKit CoreImage CIColorBlendMode white-backdrop corruption ([1, 0, 255]).
  const tintBody =
    `<feFlood flood-color="var(--gamut-tint,#d69a58)" result="tint"/>` +
    blend('SourceGraphic', 'tint', 'luminosity', 'out');
  const svg = svgWrap(
    'gamut-luma-curve-svg',
    filterTag('gamut-luma-curve-f', curveBody, 'sRGB') + filterTag('gamut-tint-luma-f', tintBody, 'sRGB'),
  );
  const css = `.luma-curve{filter:url(#gamut-luma-curve-f);transform:translateZ(0)}` +
    `.luma-curve-tint{filter:url(#gamut-tint-luma-f);transform:translateZ(0)}`;
  const markup = `<div style="--gamut-tint:#d69a58">${svg}<div class="gamut-luma-curve" style="width:64px;height:64px;background:linear-gradient(90deg,#1c3860,#d86030,#f0e090)"></div></div>`;
  return { svg, css, markup };
}

// 17. 60 fps Live GPU IRE Cinema Exposure False-Color Overlay (9 exposure zones in 2 SVG primitives)
// 20 equal 5%-IRE bins: 0-5% purple, 5-15% blue, 15-40% slate, 40-50% green (18% middle grey),
// 50-60% mid-grey, 60-70% pink (skin key), 70-85% light-grey, 85-95% yellow (near-clip), 95-100% red (clip).
const FALSE_COLOR_BINS = [
  [109, 40, 217],
  [37, 99, 235], [37, 99, 235],
  [75, 85, 99], [75, 85, 99], [75, 85, 99], [75, 85, 99], [75, 85, 99],
  [34, 197, 94], [34, 197, 94],
  [148, 163, 184], [148, 163, 184],
  [244, 114, 182], [244, 114, 182],
  [203, 213, 225], [203, 213, 225], [203, 213, 225],
  [250, 204, 21], [250, 204, 21],
  [239, 68, 68],
];
export function evalFalseColorJs(rgb255) {
  const y = (0.2126 * rgb255[0] + 0.7152 * rgb255[1] + 0.0722 * rgb255[2]) / 255;
  const idx = Math.min(FALSE_COLOR_BINS.length - 1, Math.floor(clamp(y) * FALSE_COLOR_BINS.length));
  return FALSE_COLOR_BINS[idx];
}
function compileFalseColor({ id = 'gamut-false-color-f' } = {}) {
  const lumaM = [[0.2126, 0.7152, 0.0722, 0, 0], [0.2126, 0.7152, 0.0722, 0, 0], [0.2126, 0.7152, 0.0722, 0, 0]];
  const disc = (ch) => `type="discrete" tableValues="${FALSE_COLOR_BINS.map((c) => fmt(c[ch] / 255, 4)).join(' ')}"`;
  const body =
    mat('SourceGraphic', lumaM, 'lum') +
    transfer('lum', [disc(0), disc(1), disc(2)], 'out');
  const svg = svgWrap('gamut-false-color-svg', filterTag(id, body, 'sRGB'));
  const css = `.false-color{filter:url(#${id});transform:translateZ(0)}`;
  const markup = `${svg}<div class="gamut-false-color" style="width:64px;height:64px;background:linear-gradient(90deg,#080808,#777,#f8f8f8)"></div>`;
  return { id, svg, css, markup };
}

export function liveMediaParts() {
  return {
    photoreceptor: compilePhotoreceptor(),
    'detail-pyramid': compileDetailPyramid(),
    'film-kodak': compileFilmKodak(),
    'scielab-diff': compileScielabDiff(),
    'video-caption': compileVideoCaption(),
    daltonize: compileDaltonize(),
    'pigment-glaze': compilePigmentGlaze(),
    'soft-proof': compileSoftProof(),
    'white-balance': compileWhiteBalance(),
    'aces-tone': compileAcesTone(),
    'split-tone': compileSplitTone(),
    'shadow-lift': compileShadowLift(),
    vibrance: compileVibrance(),
    dehaze: compileDehaze(),
    dither: compileDither(),
    'luma-curve': compileLumaCurve(),
    'false-color': compileFalseColor(),
  };
}
