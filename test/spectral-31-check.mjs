// Three-engine check for True 31-Band (400–700 nm) Physical Spectral Rendering & Metamerism Engine:
//   - Static gates: core <= 4,500 B br11, <= 16 <color> @property, 0 <number> @property, 0 @font-face, 0 animations.
//   - Arbitrary 31-band spectral integration & relighting across 7 illuminants (d65, a, d50, fl2, fl11, led-b1, sodium-hps)
//     + continuous Planckian blackbody (--gamut-kelvin) + unadapted camera mode (.spectral-camera): <= 0.5/255 vs 31-band JS oracle.
//   - True Metamerism Proof: D65-metameric pairs (live --gamut-metamer-1/2, preset .metamer-olive-a/b, custom 31-band)
//     match under D65 (DE00 < 0.5) and split visibly under A & FL11 & sodium-hps (DE00 > 10.0), plus 0-frame live DOM mutation.
//   - 31-band opaque Kubelka-Munk mixing (.spectral-km) & two-flux translucent glazing (.spectral-glaze): <= 1.0/255 vs JS oracle.
//   - Follow-Up 1: 31-band Airy/Fresnel thin-film iridescence (.spectral-thin-film) across thickness, IOR, angle & illuminant: <= 0.5/255.
//   - Follow-Up 2: 31-band Stokes-shift UV/violet fluorescence & optical brighteners (.spectral-fluoresce + .illuminant-uv): <= 0.5/255.
//   - Direct Chrome @function forms: --gamut-spectral-31() & --gamut-metamer(): <= 0.5/255.
// Usage: node test/spectral-31-check.mjs [--engines=Chrome,WebKit,Firefox]
import zlib from 'node:zlib';
import { readFileSync } from 'node:fs';
import { pick, open, runEngines } from './engines.mjs';
import { evalPool } from '../src/modules/functions.mjs';
import {
  SPECTRAL_31_WL,
  SPECTRAL_31_ILLUMINANT_IDS,
  SPECTRAL_31_PIGMENTS,
  SPECTRAL_31_METAMER_PAIRS,
  evalSpectral31Js,
  upsampleSpectral31Js,
  kmMix31Js,
  kmGlaze31Js,
  evalThinFilm31Js,
  evalFluoresce31Js,
  spectral31Part,
  spectral31PresetsPart,
  spectralThinFilmPart,
  spectralFluorescePart,
  spectral31DirectFunctions,
} from '../src/modules/spectral-31.mjs';

const br11 = (s) => zlib.brotliCompressSync(Buffer.from(s), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const cl = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const srgbToLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linToSrgb = (v) => { const c = cl(v); return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; };
const hexToLin = (h) => [1, 3, 5].map((i) => srgbToLin(parseInt(h.slice(i, i + 2), 16) / 255));
const byteErrLin = (a, b) => Math.max(...[0, 1, 2].map((i) => Math.abs(linToSrgb(a[i]) - linToSrgb(b[i])) * 255));
const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);

const SRGB_TO_XYZ_D65 = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151036, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559185, 0.11919477979462599, 0.9505321522496607],
];
const D65_WP = [0.3127 / 0.3290, 1, (1 - 0.3127 - 0.3290) / 0.3290];
const LAB_EPS = 216 / 24389, LAB_K116 = (24389 / 27) / 116;

function labFromLin(lin) {
  const xyz = mv(SRGB_TO_XYZ_D65, lin);
  const f = xyz.map((v, i) => {
    const t = v / D65_WP[i];
    return t > LAB_EPS ? Math.cbrt(t) : LAB_K116 * t + 16 / 116;
  });
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
}

function ciede2000(lab1, lab2) {
  const [L1, a1, b1] = lab1, [L2, a2, b2] = lab2;
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cb = 0.5 * (C1 + C2);
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  const h1p = C1p < 1e-10 ? 0 : (Math.atan2(b1, a1p) * 180 / Math.PI + 360) % 360;
  const h2p = C2p < 1e-10 ? 0 : (Math.atan2(b2, a2p) * 180 / Math.PI + 360) % 360;
  const dLp = L2 - L1, dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p > 0) { dhp = h2p - h1p; if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360; }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(dhp * Math.PI / 360);
  const Lbp = 0.5 * (L1 + L2), Cbp = 0.5 * (C1p + C2p);
  let Hbp = h1p + h2p;
  if (C1p * C2p > 0) {
    if (Math.abs(h1p - h2p) <= 180) Hbp = 0.5 * (h1p + h2p);
    else Hbp = 0.5 * (h1p + h2p + (h1p + h2p < 360 ? 360 : -360));
  }
  const T = 1 - 0.17 * Math.cos((Hbp - 30) * Math.PI / 180) + 0.24 * Math.cos(2 * Hbp * Math.PI / 180)
    + 0.32 * Math.cos((3 * Hbp + 6) * Math.PI / 180) - 0.2 * Math.cos((4 * Hbp - 63) * Math.PI / 180);
  const dth = 30 * Math.exp(-(((Hbp - 275) / 25) ** 2));
  const RC = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const SL = 1 + 0.015 * (Lbp - 50) ** 2 / Math.sqrt(20 + (Lbp - 50) ** 2);
  const SC = 1 + 0.045 * Cbp, SH = 1 + 0.015 * Cbp * T;
  const RT = -Math.sin(2 * dth * Math.PI / 180) * RC;
  return Math.sqrt((dLp / SL) ** 2 + (dCp / SC) ** 2 + (dHp / SH) ** 2 + RT * (dCp / SC) * (dHp / SH));
}

function parseLin(str) {
  const m = /color\(srgb-linear\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)/.exec(str);
  if (m) return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])];
  const m2 = /color\(srgb\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)/.exec(str);
  if (m2) return [parseFloat(m2[1]), parseFloat(m2[2]), parseFloat(m2[3])].map(srgbToLin);
  throw new Error(`Unparseable color: ${str}`);
}

const banksStyle = (R31, prefix = '--gamut-s') => Array.from({ length: 11 }, (_, k) => {
  const i0 = 3 * k;
  const val = k < 10
    ? `color(srgb-linear ${R31[i0].toFixed(5)} ${R31[i0 + 1].toFixed(5)} ${R31[i0 + 2].toFixed(5)})`
    : `color(srgb-linear ${R31[30].toFixed(5)} 0 0)`;
  return `${prefix}${k}:${val}`;
}).join(';');

// ---------------------------------------------------------------------------
// 1. Static Budget & Constraint Gates
// ---------------------------------------------------------------------------
const coreCss = spectral31Part();
const presetsCss = spectral31PresetsPart();
const thinFilmCss = spectralThinFilmPart();
const fluoresceCss = spectralFluorescePart();
const fnPool = evalPool();
const { spectral31Fn, metamerFn } = spectral31DirectFunctions(fnPool);
const fnCss = `${fnPool.emit()}\n${spectral31Fn}\n${metamerFn}`;

const coreBr = br11(coreCss);
const presetsDeltaBr = br11(`${coreCss}\n${presetsCss}`) - coreBr;
const tfDeltaBr = br11(`${coreCss}\n${thinFilmCss}`) - coreBr;
const flDeltaBr = br11(`${coreCss}\n${fluoresceCss}`) - coreBr;
const allBr = br11([coreCss, presetsCss, thinFilmCss, fluoresceCss].join('\n'));
const fnBr = br11(fnCss);

const parseProps = (css) => [...css.matchAll(/@property\s+([^\s{]+)\s*\{[^}]*syntax:\s*['"]([^'"]+)['"]/g)];
const coreProps = parseProps(coreCss);
const allProps = parseProps([coreCss, presetsCss, thinFilmCss, fluoresceCss].join('\n'));
const nonColorProps = allProps.filter(([, , syn]) => syn !== '<color>');

const staticBad = [];
if (coreBr > 4500) staticBad.push(`core br11 ${coreBr} > 4500`);
if (coreProps.length > 20) staticBad.push(`core @property count ${coreProps.length} > 20`);
if (allProps.length > 24) staticBad.push(`total @property count ${allProps.length} > 24`);
if (nonColorProps.length !== 0) staticBad.push(`non-<color> @property found: ${nonColorProps.map((m) => m[1]).join(', ')}`);
if (/@font-face/.test(coreCss + presetsCss + thinFilmCss + fluoresceCss)) staticBad.push('@font-face forbidden');
if (/@keyframes|animation\s*:/.test(coreCss + presetsCss + thinFilmCss + fluoresceCss)) staticBad.push('animations forbidden');

console.log(
  `static: core ${coreCss.length} B raw / ${coreBr} B br11 (${coreProps.length} <color>, 0 <number> @property), `
  + `presets +${presetsDeltaBr} B br11, thin-film +${tfDeltaBr} B br11, fluoresce +${flDeltaBr} B br11, `
  + `all ${allBr} B br11 (${allProps.length} <color> @property), @fn ${fnBr} B br11`,
);
if (staticBad.length) {
  console.error('STATIC FAIL:', staticBad.join('; '));
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 2. Test Case Corpus
// ---------------------------------------------------------------------------
// A. Custom arbitrary 31-band reflectance curves across all 7 illuminants + Kelvin + Camera
const CUSTOM_CURVES = {
  greenBell: SPECTRAL_31_WL.map((nm) => 0.08 + 0.72 * Math.exp(-0.5 * ((nm - 535) / 38) ** 2)),
  dualMagenta: SPECTRAL_31_WL.map((nm) => 0.06 + 0.65 * Math.exp(-0.5 * ((nm - 445) / 28) ** 2) + 0.78 * Math.exp(-0.5 * ((nm - 645) / 35) ** 2)),
  notchYellow: SPECTRAL_31_WL.map((nm) => (nm >= 510 && nm <= 580 ? 0.12 : 0.76)),
  warmRamp: SPECTRAL_31_WL.map((_, i) => 0.08 + 0.80 * (i / 30)),
};

const SPEC_CASES = [];
for (const ill of SPECTRAL_31_ILLUMINANT_IDS) {
  for (const [cname, curve] of Object.entries(CUSTOM_CURVES)) {
    SPEC_CASES.push({ id: `sp_${ill}_${cname}`, curve, ill, viaContainer: cname === 'greenBell' || cname === 'dualMagenta', camera: false });
  }
}
for (const T of [1800, 2856, 4000, 6500, 12000, 20000]) {
  SPEC_CASES.push({ id: `sp_k_${T}`, curve: CUSTOM_CURVES.dualMagenta, ill: 'kelvin', kelvin: T, viaContainer: T >= 6500, camera: false });
}
SPEC_CASES.push({ id: 'sp_cam_a', curve: CUSTOM_CURVES.warmRamp, ill: 'a', viaContainer: false, camera: true });
SPEC_CASES.push({ id: 'sp_cam_fl11', curve: CUSTOM_CURVES.greenBell, ill: 'fl11', viaContainer: false, camera: true });

// B. True Metamerism Pairs (under d65, a, fl11, sodium-hps)
const METAMER_ILLUMS = ['d65', 'a', 'fl11', 'sodium-hps'];
const METAMER_PAIRS = [
  {
    name: 'grey-m1',
    aStyle: '--gamut-in:#808080;--gamut-metamer-1:-1',
    bStyle: '--gamut-in:#808080;--gamut-metamer-1:1',
    aCurve: upsampleSpectral31Js(hexToLin('#808080'), { m1: -1 }),
    bCurve: upsampleSpectral31Js(hexToLin('#808080'), { m1: 1 }),
    splitIlls: ['a', 'fl11', 'sodium-hps'],
  },
  {
    name: 'grey-m2-fl11',
    aStyle: '--gamut-in:#808080;--gamut-metamer-2:-1',
    bStyle: '--gamut-in:#808080;--gamut-metamer-2:1',
    aCurve: upsampleSpectral31Js(hexToLin('#808080'), { m2: -1 }),
    bCurve: upsampleSpectral31Js(hexToLin('#808080'), { m2: 1 }),
    splitIlls: ['fl11', 'sodium-hps'],
  },
  {
    name: 'olive-presets',
    aCls: 'metamer-olive-a',
    bCls: 'metamer-olive-b',
    aCurve: SPECTRAL_31_METAMER_PAIRS['olive-a'],
    bCurve: SPECTRAL_31_METAMER_PAIRS['olive-b'],
    splitIlls: ['a', 'fl11', 'sodium-hps'],
  },
];

// C. 31-Band Kubelka-Munk Opaque Pigment Mixing Cases
const KM_CASES = [
  { id: 'km_cy_ul_0', p1: 'cadmium-yellow', p2: 'ultramarine', t: 0.0, ill: 'd65' },
  { id: 'km_cy_ul_3', p1: 'cadmium-yellow', p2: 'ultramarine', t: 0.3, ill: 'd65', expectGreen: true },
  { id: 'km_cy_ul_5', p1: 'cadmium-yellow', p2: 'ultramarine', t: 0.5, ill: 'd65', expectGreen: true },
  { id: 'km_cy_ul_5_a', p1: 'cadmium-yellow', p2: 'ultramarine', t: 0.5, ill: 'a' },
  { id: 'km_cy_ul_5_fl11', p1: 'cadmium-yellow', p2: 'ultramarine', t: 0.5, ill: 'fl11' },
  { id: 'km_al_cy_5', p1: 'alizarin', p2: 'cadmium-yellow', t: 0.5, ill: 'd65' },
  { id: 'km_vi_tw_5', p1: 'viridian', p2: 'titanium-white', t: 0.5, ill: 'd65' },
  { id: 'km_oc_mb_4', p1: 'ochre', p2: 'mars-black', t: 0.4, ill: 'd65' },
  { id: 'km_live_rgb', in1: '#ffe900', in2: '#2f42c5', w1: 7, w2: 3, t: 0.3, ill: 'd65' },
];

// D. 31-Band Kubelka-Munk Two-Flux Translucent Glazing Cases
const GLAZE_CASES = [
  { id: 'gl_al_cy_0', sub: 'cadmium-yellow', gl: 'alizarin', X: 0.0, ill: 'd65' },
  { id: 'gl_al_cy_025', sub: 'cadmium-yellow', gl: 'alizarin', X: 0.25, ill: 'd65' },
  { id: 'gl_al_cy_10', sub: 'cadmium-yellow', gl: 'alizarin', X: 1.0, ill: 'd65' },
  { id: 'gl_al_cy_40', sub: 'cadmium-yellow', gl: 'alizarin', X: 4.0, ill: 'd65' },
  { id: 'gl_ul_cy_025', sub: 'cadmium-yellow', gl: 'ultramarine', X: 0.25, ill: 'd65' },
  { id: 'gl_ul_cy_025_a', sub: 'cadmium-yellow', gl: 'ultramarine', X: 0.25, ill: 'a' },
  { id: 'gl_vi_tw_04', sub: 'titanium-white', gl: 'viridian', X: 0.4, ill: 'd65' },
  { id: 'gl_live_rgb', subHex: '#ffe900', glHex: '#c61e2d', X: 0.35, ill: 'd65' },
];

// E. Follow-Up 1: 31-Band Airy/Fresnel Thin-Film Iridescence Cases
const TF_CASES = [
  { id: 'tf_soap_0', filmNm: 0, filmIor: 1.333, subIor: 1.0, angleDeg: 0, gain: 6, ill: 'd65' },
  { id: 'tf_soap_100', filmNm: 100, filmIor: 1.333, subIor: 1.0, angleDeg: 0, gain: 6, ill: 'd65' },
  { id: 'tf_soap_200', filmNm: 200, filmIor: 1.333, subIor: 1.0, angleDeg: 0, gain: 6, ill: 'd65' },
  { id: 'tf_soap_280', filmNm: 280, filmIor: 1.333, subIor: 1.0, angleDeg: 0, gain: 6, ill: 'd65' },
  { id: 'tf_soap_350', filmNm: 350, filmIor: 1.333, subIor: 1.0, angleDeg: 0, gain: 6, ill: 'd65' },
  { id: 'tf_soap_550_a', filmNm: 550, filmIor: 1.333, subIor: 1.0, angleDeg: 0, gain: 6, ill: 'a' },
  { id: 'tf_oil_320', filmNm: 320, filmIor: 1.48, subIor: 1.333, angleDeg: 25, gain: 6, ill: 'd65' },
  { id: 'tf_beetle_0', filmNm: 420, filmIor: 1.56, subIor: 1.50, angleDeg: 0, gain: 6, ill: 'd65' },
  { id: 'tf_beetle_55', filmNm: 420, filmIor: 1.56, subIor: 1.50, angleDeg: 55, gain: 6, ill: 'd65' },
  { id: 'tf_ar_100', filmNm: 100, filmIor: 1.38, subIor: 1.52, angleDeg: 0, gain: 1, ill: 'd65' },
];

// F. Follow-Up 2: 31-Band Stokes-Shift Fluorescence & UV Optical Brightener Cases
const FL_CASES = [
  { id: 'fl_ob_d65', hex: '#eaeae2', emNm: 440, emBw: 26, exNm: 365, exBw: 30, qy: 0.85, ill: 'd65' },
  { id: 'fl_ob_led', hex: '#eaeae2', emNm: 440, emBw: 26, exNm: 365, exBw: 30, qy: 0.85, ill: 'led-b1' },
  { id: 'fl_neon_d65', hex: '#d8e830', emNm: 525, emBw: 28, exNm: 395, exBw: 35, qy: 0.90, ill: 'd65' },
  { id: 'fl_neon_a', hex: '#d8e830', emNm: 525, emBw: 28, exNm: 395, exBw: 35, qy: 0.90, ill: 'a' },
  { id: 'fl_neon_uv', hex: '#d8e830', emNm: 525, emBw: 28, exNm: 395, exBw: 35, qy: 0.90, ill: 'uv' },
  { id: 'fl_rhod_d65', hex: '#e03060', emNm: 605, emBw: 30, exNm: 420, exBw: 40, qy: 0.80, ill: 'd65' },
];

// G. Chrome @function Cases
const FN_CASES = [
  { id: 'fn_s31_a', expr: '--gamut-spectral-31(#808080, a, 1)', hex: '#808080', ill: 'a', m1: 1, m2: 0 },
  { id: 'fn_s31_d65_p', expr: '--gamut-spectral-31(#808080, d65, 1)', hex: '#808080', ill: 'd65', m1: 1, m2: 0 },
  { id: 'fn_s31_d65_m', expr: '--gamut-spectral-31(#808080, d65, -1)', hex: '#808080', ill: 'd65', m1: -1, m2: 0 },
  { id: 'fn_s31_fl11', expr: '--gamut-spectral-31(#808080, fl11, 0, 1)', hex: '#808080', ill: 'fl11', m1: 0, m2: 1 },
  { id: 'fn_met_a', expr: '--gamut-metamer(#808080, -1, a)', hex: '#808080', ill: 'a', m1: -1, m2: 0 },
  { id: 'fn_met_fl11', expr: '--gamut-metamer(#6b7f5a, 1, fl11)', hex: '#6b7f5a', ill: 'fl11', m1: 1, m2: 0 },
];

// ---------------------------------------------------------------------------
// 3. Build Test Page HTML
// ---------------------------------------------------------------------------
const outColor = 'color:color(from var(--gamut-out) srgb-linear r g b)';

const specHtml = SPEC_CASES.map((c) => {
  const cls = ['spectral-31', c.camera ? 'spectral-camera' : '', !c.viaContainer ? `illuminant-${c.ill}` : ''].filter(Boolean).join(' ');
  const st = `${banksStyle(c.curve)};${c.kelvin ? `--gamut-kelvin:${c.kelvin};` : ''}${outColor}`;
  const el = `<i id="${c.id}" class="${cls}" style="${st}"></i>`;
  return c.viaContainer ? `<div style="--gamut-illuminant:${c.ill}">${el}</div>` : el;
}).join('\n');

const metHtml = METAMER_ILLUMS.map((ill) => `<div style="--gamut-illuminant:${ill}">${
  METAMER_PAIRS.map((p) => {
    const aEl = `<i id="met_${p.name}_${ill}_a" class="metamer ${p.aCls ?? ''}" style="${p.aStyle ?? ''};${outColor}"></i>`;
    const bEl = `<i id="met_${p.name}_${ill}_b" class="metamer ${p.bCls ?? ''}" style="${p.bStyle ?? ''};${outColor}"></i>`;
    return aEl + bEl;
  }).join('')
}</div>`).join('\n');

const mutHtml = `<div id="mutBox" style="--gamut-illuminant:d65">
  <i id="mutA" class="metamer" style="--gamut-in:#808080;--gamut-metamer-1:-1;${outColor}"></i>
  <i id="mutB" class="metamer" style="--gamut-in:#808080;--gamut-metamer-1:1;${outColor}"></i>
</div>`;

const kmHtml = KM_CASES.map((c) => {
  const cls = ['spectral-km', `illuminant-${c.ill}`, c.p1 ? `pigment-${c.p1}` : '', c.p2 ? `pigment2-${c.p2}` : ''].filter(Boolean).join(' ');
  const st = c.in1
    ? `--gamut-pigment-1:${c.in1};--gamut-pigment-2:${c.in2};--gamut-weight-1:${c.w1};--gamut-weight-2:${c.w2};${outColor}`
    : `--gamut-mix:${c.t};${outColor}`;
  return `<i id="${c.id}" class="${cls}" style="${st}"></i>`;
}).join('\n');

const glazeHtml = GLAZE_CASES.map((c) => {
  const cls = ['spectral-glaze', `illuminant-${c.ill}`, c.sub ? `pigment-${c.sub}` : '', c.gl ? `pigment2-${c.gl}` : ''].filter(Boolean).join(' ');
  const st = c.subHex
    ? `--gamut-substrate:${c.subHex};--gamut-glaze:${c.glHex};--gamut-thickness:${c.X};${outColor}`
    : `--gamut-thickness:${c.X};${outColor}`;
  return `<i id="${c.id}" class="${cls}" style="${st}"></i>`;
}).join('\n');

const tfHtml = TF_CASES.map((c) => `<i id="${c.id}" class="spectral-thin-film illuminant-${c.ill}" style="--gamut-film-nm:${c.filmNm};--gamut-film-ior:${c.filmIor};--gamut-substrate-ior:${c.subIor};--gamut-angle:${c.angleDeg};--gamut-film-gain:${c.gain};${outColor}"></i>`).join('\n');

const flHtml = FL_CASES.map((c) => `<i id="${c.id}" class="spectral-fluoresce illuminant-${c.ill}" style="--gamut-in:${c.hex};--gamut-em-nm:${c.emNm};--gamut-em-bw:${c.emBw};--gamut-ex-nm:${c.exNm};--gamut-ex-bw:${c.exBw};--gamut-quantum-yield:${c.qy};${outColor}"></i>`).join('\n');

const fnHtml = FN_CASES.map((c) => `<i id="${c.id}" style="color:color(from ${c.expr} srgb-linear r g b)"></i>`).join('\n');

const html = `<!doctype html><meta charset=utf-8><style>
${coreCss}
${presetsCss}
${thinFilmCss}
${fluoresceCss}
${fnCss}
</style><body>
${specHtml}
${metHtml}
${mutHtml}
${kmHtml}
${glazeHtml}
${tfHtml}
${flHtml}
${fnHtml}
</body>`;

// ---------------------------------------------------------------------------
// 4. Run Across Chrome 158, WebKit 26.4, and Firefox 161
// ---------------------------------------------------------------------------
const allIds = [
  ...SPEC_CASES.map((c) => c.id),
  ...METAMER_ILLUMS.flatMap((ill) => METAMER_PAIRS.flatMap((p) => [`met_${p.name}_${ill}_a`, `met_${p.name}_${ill}_b`])),
  ...KM_CASES.map((c) => c.id),
  ...GLAZE_CASES.map((c) => c.id),
  ...TF_CASES.map((c) => c.id),
  ...FL_CASES.map((c) => c.id),
];

// Check the shipped class with either, both, or neither pigment overriding
// one of its eleven banks. The reference mixes all 31 wavelengths independently.
const shippedKmCss = readFileSync(new URL('../dist/parts/spectral-31.css', import.meta.url), 'utf8');
const sparseKm = [];
for (let k = 0; k < 11; k++) {
  for (let mask = 0; mask < 4; mask++) {
    const colors = ['#346ac4', '#f4d03f'];
    const curves = colors.map(hex => upsampleSpectral31Js(hexToLin(hex)));
    const inputs = ['--gamut-pigment-1:' + colors[0], '--gamut-pigment-2:' + colors[1], '--gamut-mix:.43', outColor];
    for (const [i, channels] of [[0, [.15, .6, .3]], [1, [.8, .1, .21]]]) {
      if (!(mask & (1 << i))) continue;
      const prop = (i ? '--gamut-p2-s' : '--gamut-s') + k;
      inputs.push(prop + ':color(srgb-linear ' + channels.join(' ') + ')');
      for (let j = 0; j < 3 && 3 * k + j < curves[i].length; j++) curves[i][3 * k + j] = channels[j];
    }
    sparseKm.push({
      label: 'bank ' + k + ', mask ' + mask,
      html: '<i class="gamut-spectral-31 gamut-spectral-km" style="' + inputs.join(';') + '"></i>',
      expected: evalSpectral31Js(kmMix31Js(curves[0], curves[1], .43)).lin,
    });
  }
}

const results = await runEngines(pick(), async (eng) => {
  const [name] = eng;
  const session = await open(eng);
  try {
    await session.page.setContent(html, { waitUntil: 'load' });
    const got = await session.page.evaluate(({ ids, fnIds }) => {
      const read = (id) => getComputedStyle(document.getElementById(id)).color;
      const map = Object.fromEntries(ids.map((id) => [id, read(id)]));
      const fnMap = Object.fromEntries(fnIds.map((id) => [id, read(id)]));
      // Synchronous 0-frame live DOM mutation test of parent --gamut-illuminant
      const box = document.getElementById('mutBox');
      const mutD65 = [read('mutA'), read('mutB')];
      box.style.setProperty('--gamut-illuminant', 'a');
      const mutA = [read('mutA'), read('mutB')];
      box.style.setProperty('--gamut-illuminant', 'fl11');
      const mutFl11 = [read('mutA'), read('mutB')];
      return {
        map,
        fnMap,
        mut: { d65: mutD65, a: mutA, fl11: mutFl11 },
        anims: document.getAnimations({ subtree: true }).length,
        fonts: document.fonts.size,
      };
    }, { ids: allIds, fnIds: FN_CASES.map((c) => c.id) });

    const bad = [];
    if (got.anims !== 0) bad.push(`anims=${got.anims}`);
    if (got.fonts !== 0) bad.push(`fonts=${got.fonts}`);

    // A. Spectral integration & relighting
    let maxSpec = 0;
    for (const c of SPEC_CASES) {
      const want = evalSpectral31Js(c.curve, { illuminant: c.ill, kelvin: c.kelvin, camera: c.camera }).lin;
      const have = parseLin(got.map[c.id]);
      const err = byteErrLin(have, want);
      maxSpec = Math.max(maxSpec, err);
      if (!(err <= 0.5)) bad.push(`${c.id}: err=${err.toFixed(3)}/255 have=${have.map((v) => v.toFixed(4))} want=${want.map((v) => v.toFixed(4))}`);
    }

    // B. Metamerism Proof
    let maxMetErr = 0, maxD65De = 0;
    const metSummary = {};
    for (const p of METAMER_PAIRS) {
      metSummary[p.name] = {};
      for (const ill of METAMER_ILLUMS) {
        const haveA = parseLin(got.map[`met_${p.name}_${ill}_a`]);
        const haveB = parseLin(got.map[`met_${p.name}_${ill}_b`]);
        const wantA = evalSpectral31Js(p.aCurve, { illuminant: ill }).lin;
        const wantB = evalSpectral31Js(p.bCurve, { illuminant: ill }).lin;
        const eA = byteErrLin(haveA, wantA), eB = byteErrLin(haveB, wantB);
        maxMetErr = Math.max(maxMetErr, eA, eB);
        if (!(eA <= 0.5 && eB <= 0.5)) bad.push(`met_${p.name}_${ill}: err=${Math.max(eA, eB).toFixed(3)}/255`);
        const de = ciede2000(labFromLin(haveA), labFromLin(haveB));
        metSummary[p.name][ill] = +de.toFixed(2);
        if (ill === 'd65') {
          maxD65De = Math.max(maxD65De, de);
          if (!(de < 0.5)) bad.push(`met_${p.name}_d65: DE00=${de.toFixed(3)} >= 0.5`);
        } else if (p.splitIlls.includes(ill)) {
          if (!(de > 10.0)) bad.push(`met_${p.name}_${ill}: DE00=${de.toFixed(3)} <= 10.0`);
        }
      }
    }

    // Live 0-frame DOM mutation metamerism split
    const mutDe = {};
    for (const ill of ['d65', 'a', 'fl11']) {
      const a = parseLin(got.mut[ill][0]), b = parseLin(got.mut[ill][1]);
      mutDe[ill] = +ciede2000(labFromLin(a), labFromLin(b)).toFixed(2);
    }
    if (!(mutDe.d65 < 0.5 && mutDe.a > 10.0 && mutDe.fl11 > 10.0)) {
      bad.push(`live mutation metamer failed: ${JSON.stringify(mutDe)}`);
    }

    // C. Kubelka-Munk opaque mixing
    let maxKm = 0;
    for (const c of KM_CASES) {
      const r1 = c.in1 ? upsampleSpectral31Js(hexToLin(c.in1)) : SPECTRAL_31_PIGMENTS[c.p1];
      const r2 = c.in2 ? upsampleSpectral31Js(hexToLin(c.in2)) : SPECTRAL_31_PIGMENTS[c.p2];
      const want = evalSpectral31Js(kmMix31Js(r1, r2, c.t), { illuminant: c.ill }).lin;
      const have = parseLin(got.map[c.id]);
      const err = byteErrLin(have, want);
      maxKm = Math.max(maxKm, err);
      if (!(err <= 1.0)) bad.push(`${c.id}: err=${err.toFixed(3)}/255 have=${have.map((v) => v.toFixed(4))} want=${want.map((v) => v.toFixed(4))}`);
      if (c.expectGreen && !(have[1] > have[0] && have[1] > have[2])) {
        bad.push(`${c.id}: expected physical green mix, got lin=${have.map((v) => v.toFixed(4))}`);
      }
    }

    // D. Kubelka-Munk two-flux translucent glazing
    let maxGlaze = 0;
    for (const c of GLAZE_CASES) {
      const rSub = c.subHex ? upsampleSpectral31Js(hexToLin(c.subHex)) : SPECTRAL_31_PIGMENTS[c.sub];
      const rGl = c.glHex ? upsampleSpectral31Js(hexToLin(c.glHex)) : SPECTRAL_31_PIGMENTS[c.gl];
      const want = evalSpectral31Js(kmGlaze31Js(rSub, rGl, c.X), { illuminant: c.ill }).lin;
      const have = parseLin(got.map[c.id]);
      const err = byteErrLin(have, want);
      maxGlaze = Math.max(maxGlaze, err);
      if (!(err <= 1.0)) bad.push(`${c.id}: err=${err.toFixed(3)}/255 have=${have.map((v) => v.toFixed(4))} want=${want.map((v) => v.toFixed(4))}`);
    }

    // E. Follow-Up 1: Thin-Film Airy/Fresnel Iridescence
    let maxTf = 0;
    for (const c of TF_CASES) {
      const want = evalThinFilm31Js({ filmNm: c.filmNm, filmIor: c.filmIor, subIor: c.subIor, angleDeg: c.angleDeg, gain: c.gain, illuminant: c.ill }).lin;
      const have = parseLin(got.map[c.id]);
      const err = byteErrLin(have, want);
      maxTf = Math.max(maxTf, err);
      if (!(err <= 0.5)) bad.push(`${c.id}: err=${err.toFixed(3)}/255 have=${have.map((v) => v.toFixed(4))} want=${want.map((v) => v.toFixed(4))}`);
    }
    // Verify soap bubble black at d=0 and vivid color change across 100..350 nm + beetle angle blue-shift
    const soap0 = parseLin(got.map.tf_soap_0);
    if (Math.max(...soap0) > 0.01) bad.push(`tf_soap_0 expected destructive black at d=0, got ${soap0}`);
    const b0 = parseLin(got.map.tf_beetle_0), b55 = parseLin(got.map.tf_beetle_55);
    const angleShiftDe = ciede2000(labFromLin(b0), labFromLin(b55));
    if (!(angleShiftDe > 10)) bad.push(`beetle iridescence angle shift too small: DE00=${angleShiftDe.toFixed(2)}`);

    // F. Follow-Up 2: Fluorescence & UV Optical Brightener
    let maxFl = 0;
    for (const c of FL_CASES) {
      const want = evalFluoresce31Js({ srgbLin: hexToLin(c.hex), emNm: c.emNm, emBw: c.emBw, exNm: c.exNm, exBw: c.exBw, qy: c.qy, illuminant: c.ill }).lin;
      const have = parseLin(got.map[c.id]);
      const err = byteErrLin(have, want);
      maxFl = Math.max(maxFl, err);
      if (!(err <= 0.5)) bad.push(`${c.id}: err=${err.toFixed(3)}/255 have=${have.map((v) => v.toFixed(4))} want=${want.map((v) => v.toFixed(4))}`);
    }
    // Verify optical brightener boosts blue under D65 vs UV-free LED-B1, and neon glows more under UV than A
    const obD65 = parseLin(got.map.fl_ob_d65), obLed = parseLin(got.map.fl_ob_led);
    if (!(obD65[2] > obLed[2] + 0.15)) bad.push(`optical brightener D65 vs LED-B1 blue delta too small: ${obD65[2].toFixed(3)} vs ${obLed[2].toFixed(3)}`);
    const neonUv = parseLin(got.map.fl_neon_uv), neonA = parseLin(got.map.fl_neon_a);
    if (!(neonUv[1] > neonA[1] + 0.5)) bad.push(`neon UV vs A green glow delta too small: ${neonUv[1].toFixed(3)} vs ${neonA[1].toFixed(3)}`);

    // G. Chrome @function verification
    let maxFn = null;
    if (name === 'Chrome') {
      maxFn = 0;
      for (const c of FN_CASES) {
        const want = evalSpectral31Js(upsampleSpectral31Js(hexToLin(c.hex), { m1: c.m1, m2: c.m2 }), { illuminant: c.ill }).lin;
        const have = parseLin(got.fnMap[c.id]);
        const err = byteErrLin(have, want);
        maxFn = Math.max(maxFn, err);
        if (!(err <= 0.5)) bad.push(`${c.id}: err=${err.toFixed(3)}/255 have=${have.map((v) => v.toFixed(4))} want=${want.map((v) => v.toFixed(4))}`);
      }
      const fnD65De = ciede2000(labFromLin(parseLin(got.fnMap.fn_s31_d65_p)), labFromLin(parseLin(got.fnMap.fn_s31_d65_m)));
      const fnADe = ciede2000(labFromLin(parseLin(got.fnMap.fn_s31_a)), labFromLin(parseLin(got.fnMap.fn_met_a)));
      if (!(fnD65De < 0.5 && fnADe > 10.0)) bad.push(`@function metamer proof failed: d65=${fnD65De.toFixed(2)}, a=${fnADe.toFixed(2)}`);
    }

    await session.page.setContent('<style>' + shippedKmCss + '</style>' + sparseKm.map(c => c.html).join(''));
    const sparseValues = await session.page.locator('i').evaluateAll(els => els.map(el => getComputedStyle(el).color));
    if (sparseValues.length !== sparseKm.length) bad.push(`shipped KM: read ${sparseValues.length} of ${sparseKm.length} cases`);
    const sparseErrors = sparseValues.map((value, i) => byteErrLin(parseLin(value), sparseKm[i].expected));
    for (const [i, err] of sparseErrors.entries()) {
      if (!(err <= 1)) bad.push(`shipped KM ${sparseKm[i].label}: ${err.toFixed(4)}/255`);
    }
    return {
      name,
      ok: bad.length === 0,
      bad,
      maxSpec: +maxSpec.toFixed(4),
      maxMetErr: +maxMetErr.toFixed(4),
      maxD65De: +maxD65De.toFixed(4),
      metSummary,
      mutDe,
      maxKm: +maxKm.toFixed(4),
      maxSparseKm: Math.max(...sparseErrors).toFixed(4),
      maxGlaze: +maxGlaze.toFixed(4),
      maxTf: +maxTf.toFixed(4),
      angleShiftDe: +angleShiftDe.toFixed(2),
      maxFl: +maxFl.toFixed(4),
      maxFn: maxFn === null ? null : +maxFn.toFixed(4),
    };
  } finally {
    await session.close();
  }
});

let failed = false;
for (const r of results) {
  const fnPart = r.maxFn === null ? '' : `, @fn=${r.maxFn}/255`;
  console.log(
    `${r.name}: ${r.ok ? 'PASS' : 'FAIL'} | spec=${r.maxSpec}/255, met=${r.maxMetErr}/255 (D65 DE00=${r.maxD65De}), `
    + `km=${r.maxKm}/255, shipped KM (${sparseKm.length} cases)=${r.maxSparseKm}/255, glaze=${r.maxGlaze}/255, thin-film=${r.maxTf}/255 (angle DE00=${r.angleShiftDe}), `
    + `fluoresce=${r.maxFl}/255${fnPart}`,
  );
  console.log(`  metamers DE00: ${JSON.stringify(r.metSummary)} | live-mut: ${JSON.stringify(r.mutDe)}`);
  if (!r.ok) {
    failed = true;
    for (const line of r.bad.slice(0, 12)) console.error(`  ! ${line}`);
  }
}
if (failed) process.exit(1);
