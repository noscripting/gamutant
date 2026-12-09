// Compile CSS Color 5/6/HDR drafts and gamutant @function calls onto pure-CSS custom-property rules. A sheet that writes
//   color: contrast-color(wheat tbd-bg wcag2(aa), bisque, olive, var(--accent));          CSS Color 6 §2
//   background: color-mix(in oklch, red 50%, var(--brand), lime);                         CSS Color 5 §3, 3 to 6 colors
//   border-color: device-cmyk(0 81% 81% 30% / 0.5);                                       CSS Color 5 §6
//   outline-color: color-hdr(color(display-p3 1 1 0.33) 0.5, color(xyz-d65 18 21 7) 4);   CSS Color HDR §5
//   background: --gamut-fit-screen(oklch(0.7 0.35 150), display-p3, css);                 gamutant gamut mapping
//   color: --gamut-readable-text(#1a73e8, 4.5);                                           gamutant contrast
//   background: --gamut-palette-step(#1a73e8, 1, none, 40);                               gamutant Material 3 palette
//   background: --gamut-color-mix(paint, #002185, none, #fcd200, none);                   gamutant mix / Kubelka-Munk
//   background: linear-gradient(to right, --gamut-fit-gradient(oklch(90% .4 250), oklch(40% .1 20), shorter, srgb));
// comes out with each call replaced by var() of an output (or 9 comma-separated var()s for --gamut-fit-gradient()), and
// its part's declarations and registrations either hoisted & deduplicated on :root (when element-independent) or placed
// under the author's own selector, with the inputs set from the call's arguments. The arguments stay as written, so a
// var() in one is followed at run time.
// Every call gets its own names (a suffix on each --gamut- name; deterministic hash for hoisted :root tokens so
// separately compiled sheets never collide), so calls on one element, in one rule or several, share nothing; a call in
// another's arguments is compiled first and read as its output.
// Chrome, WebKit and Firefox get the same text, with no @function.
//   node syntax.mjs in.css > out.css        refusals on stderr, exit 1 on any
// import { compile } from './syntax.mjs'  → { css, calls, hoisted, deduped, by: { <function>: n }, refused, bytes: { in, out } }
// compile(css, { all: true }) takes an outermost color-mix() of one or two colors too (test/wpt-mix-check.mjs holds the
// part to WPT that way)
// Left as written: CSS Color 5's contrast-color(<color>) and color-mix() of one or two colors, which engines have.
// Refused, each with its reason, its declaration left as written: see each reader below.
// color-hdr() reads the page's --gamut-headroom (no CSS gives the screen's), which is not suffixed.
import postcss from 'postcss';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { REGISTRY } from './registry.mjs';
import { GUARD, IF_SUPPORTS, IN0, SEED, MACHADO_MATRICES, WCAG_WEIGHTS, APCA_WEIGHTS } from './modules/common.mjs';
import { A75, ADAPTIVE_TARGETS, ES_ENC, RAY_FAR, STEPS, adaptive, adaptiveConstants, edgeSeeker, hexBody, rayTrace, secRows, secVals } from './modules/mapping.mjs';
import { gradientMinde } from './modules/mix.mjs';
import { evalKelvinJs } from './modules/kelvin.mjs';
import { evalAdaptJs, WHITE_POINT_TOKENS, WHITE_POINTS_XYZ } from './modules/adapt.mjs';
import { evalCvdSimJs, CVD_TOKENS } from './modules/cvd-sim.mjs';
import { HDR_TONE_METHODS, HDR_TONE_TARGETS, evalHdrToneJs } from './modules/hdr-tone.mjs';
import { ZCAM_SURROUNDS, ZCAM_WHITES, SURROUND_TOKENS, evalZcamTransferJs, evalHkMatchJs, evalCam16VcForwardJs, evalCam16VcInverseJs, evalHctVcJs } from './modules/zcam.mjs';
import { PRESS_PROFILES, solveSoftProofJs } from './modules/soft-proof-eval.mjs';
import { SPECTRAL_31_ILLUMINANT_IDS, upsampleSpectral31Js, evalSpectral31Js } from './modules/spectral-31.mjs';
import { evalIccCmykJs } from './modules/icc-cmyk.mjs';
import { LUT_FORMULAS } from './modules/lut.mjs';
import { ciede2000Js, evalContrastScoreJs } from './modules/metrics.mjs';
import { gamutSpace, targetOf, certifiedMinDeltaE } from './modules/active-set-gma.mjs';
import { exactMinDe2000 } from './modules/ciede2000-collapse.mjs';

const PAINT_DATA = JSON.parse(readFileSync(new URL('../src/paint.json', import.meta.url), 'utf8'));

// Read dist/parts/*.css lazily on demand (works from dist/compiler/, scripts/, and src/).
const PARTS_DIR = ['../parts/', '../dist/parts/', '../../dist/parts/']
  .map((p) => new URL(p, import.meta.url))
  .find((u) => existsSync(new URL('fit-screen.css', u))) ?? new URL('../parts/', import.meta.url);
const readPartCss = (file) => readFileSync(new URL(`${file}.css`, PARTS_DIR), 'utf8');

let ColorCls;
try { const C0 = createRequire(import.meta.url)('colorjs.io'); ColorCls = C0.default ?? C0; } catch { ColorCls = null; }

// All 148 CSS Color 4 named colors (hex) so static tone-99 yellow detection works identically with or without colorjs.io.
const CSS4_NAMED = Object.fromEntries((
  'aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,black:000000,' +
  'blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,chartreuse:7fff00,' +
  'chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,darkblue:00008b,' +
  'darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,darkkhaki:bdb76b,darkmagenta:8b008b,' +
  'darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,darksalmon:e9967a,darkseagreen:8fbc8f,' +
  'darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,' +
  'deepskyblue:00bfff,dimgray:696969,dimgrey:696969,dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,' +
  'fuchsia:ff00ff,gainsboro:dcdcdc,ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,' +
  'grey:808080,honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,' +
  'lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,' +
  'lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,lightsalmon:ffa07a,' +
  'lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,lightsteelblue:b0c4de,lightyellow:ffffe0,' +
  'lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,mediumaquamarine:66cdaa,mediumblue:0000cd,' +
  'mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,mediumslateblue:7b68ee,mediumspringgreen:00fa9a,' +
  'mediumturquoise:48d1cc,mediumvioletred:c71585,midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,' +
  'navajowhite:ffdead,navy:000080,oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,' +
  'palegoldenrod:eee8aa,palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,' +
  'peru:cd853f,pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,' +
  'royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,' +
  'silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,' +
  'steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,' +
  'white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32'
).split(',').map((e) => e.split(':')));

const M_XYZ65_SRGB = [[3.2409699419045226, -1.537383177570094, -0.4986107602930034], [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559], [0.05563007969699366, -0.20397695888897652, 1.0569715142428786]];
const M_D50_D65 = [[0.9554734527042182, -0.023098536874261423, 0.0632593086610217], [-0.028369706963208136, 1.0099954580058226, 0.021041398966943008], [0.012314001688319899, -0.020507696433477912, 1.3303659366080753]];
const M_SPACE_XYZ = {
  'display-p3': [[0.4865709486482162, 0.26566769316909306, 0.1982172852343625], [0.2289745640697488, 0.6917385218365064, 0.079286914093745], [0, 0.04511338185890264, 1.043944368900976]],
  'a98-rgb': [[0.5766690429101305, 0.1855582379065463, 0.1882286462349947], [0.29734497525053605, 0.6273635662554661, 0.07529145849399788], [0.02703136138641234, 0.07068885253582723, 0.9913375368376388]],
  rec2020: [[0.6369580483012914, 0.14461690358620832, 0.1688809751641721], [0.2627002120112671, 0.6779980715188708, 0.05930171646986196], [0, 0.028072693049087428, 1.060985057710791]],
  'prophoto-rgb': [[0.7977604896723027, 0.13518583717574031, 0.0313493495815248], [0.2880711282292934, 0.7118432178101014, 0.00008565396060525902], [0, 0, 0.8251046025104601]],
};
const mv3 = (m, v) => [m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2], m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2], m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2]];
const parseAngleDeg = (tok) => {
  if (tok === 'none') return 0;
  const n = parseFloat(tok);
  if (!Number.isFinite(n)) return NaN;
  if (tok.endsWith('rad')) return (n * 180) / Math.PI;
  if (tok.endsWith('grad')) return n * 0.9;
  if (tok.endsWith('turn')) return n * 360;
  return n;
};

const srgbToLin = (v) => {
  const a = Math.abs(v);
  return Math.sign(v) * (a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4);
};

function parseHexColor(s) {
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(s)) return null;
  const h = s.slice(1), short = h.length <= 4;
  return [0, 1, 2].map((i) => srgbToLin(parseInt(short ? h[i] + h[i] : h.slice(2 * i, 2 * i + 2), 16) / 255));
}

function parseRgbColor(s) {
  const m = /^rgba?\(\s*(none|[+-]?\d*\.?\d+%?)[,\s]+(none|[+-]?\d*\.?\d+%?)[,\s]+(none|[+-]?\d*\.?\d+%?)(?:\s*[,/]\s*[^)]+)?\s*\)$/.exec(s);
  if (!m) return null;
  const ch = m.slice(1, 4).map((t) => (t === 'none' ? 0 : t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t) / 255));
  return ch.every(Number.isFinite) ? ch.map((v) => srgbToLin(Math.max(0, Math.min(1, v)))) : null;
}

function parseHslColor(s) {
  const m = /^hsla?\(\s*(none|[+-]?\d*\.?\d+(?:deg|rad|grad|turn)?)[,\s]+(none|[+-]?\d*\.?\d+%?)[,\s]+(none|[+-]?\d*\.?\d+%?)(?:\s*[,/]\s*[^)]+)?\s*\)$/.exec(s);
  if (!m) return null;
  const h = ((parseAngleDeg(m[1]) % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, m[2] === 'none' ? 0 : parseFloat(m[2]) / 100));
  const lig = Math.max(0, Math.min(1, m[3] === 'none' ? 0 : parseFloat(m[3]) / 100));
  if (![h, sat, lig].every(Number.isFinite)) return null;
  const a = sat * Math.min(lig, 1 - lig);
  const f = (n) => { const k = (n + h / 30) % 12; return lig - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)].map(srgbToLin);
}

function parseHwbColor(s) {
  const m = /^hwb\(\s*(none|[+-]?\d*\.?\d+(?:deg|rad|grad|turn)?)\s+(none|[+-]?\d*\.?\d+%?)\s+(none|[+-]?\d*\.?\d+%?)(?:\s*\/\s*[^)]+)?\s*\)$/.exec(s);
  if (!m) return null;
  const h = ((parseAngleDeg(m[1]) % 360) + 360) % 360;
  const w = m[2] === 'none' ? 0 : parseFloat(m[2]) / 100;
  const bl = m[3] === 'none' ? 0 : parseFloat(m[3]) / 100;
  if (![h, w, bl].every(Number.isFinite)) return null;
  if (w + bl >= 1) { const g = w / (w + bl); return [g, g, g].map(srgbToLin); }
  const f = (n) => { const k = (n + h / 30) % 12; return (0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * (1 - w - bl) + w; };
  return [f(0), f(8), f(4)].map(srgbToLin);
}

const COLOR_FN_TO_SRGB_LIN = {
  'srgb-linear': (ch) => ch,
  srgb: (ch) => ch.map(srgbToLin),
  xyz: (ch) => mv3(M_XYZ65_SRGB, ch),
  'xyz-d65': (ch) => mv3(M_XYZ65_SRGB, ch),
  'xyz-d50': (ch) => mv3(M_XYZ65_SRGB, mv3(M_D50_D65, ch)),
  'display-p3-linear': (ch) => mv3(M_XYZ65_SRGB, mv3(M_SPACE_XYZ['display-p3'], ch)),
  'display-p3': (ch) => mv3(M_XYZ65_SRGB, mv3(M_SPACE_XYZ['display-p3'], ch.map(srgbToLin))),
  'a98-rgb': (ch) => mv3(M_XYZ65_SRGB, mv3(M_SPACE_XYZ['a98-rgb'], ch.map((v) => Math.sign(v) * (Math.abs(v) ** (563 / 256))))),
  rec2020: (ch) => {
    const a = 1.09929682680944, b = 0.018053968510807;
    const lin = ch.map((v) => { const av = Math.abs(v); return Math.sign(v) * (av < 4.5 * b ? av / 4.5 : ((av + a - 1) / a) ** (1 / 0.45)); });
    return mv3(M_XYZ65_SRGB, mv3(M_SPACE_XYZ.rec2020, lin));
  },
  'prophoto-rgb': (ch) => {
    const lin = ch.map((v) => { const av = Math.abs(v); return Math.sign(v) * (av <= 16 / 512 ? av / 16 : av ** 1.8); });
    return mv3(M_XYZ65_SRGB, mv3(M_D50_D65, mv3(M_SPACE_XYZ['prophoto-rgb'], lin)));
  },
};

function parseColorFn(s) {
  const m = /^color\(\s*(srgb|srgb-linear|display-p3|display-p3-linear|a98-rgb|prophoto-rgb|rec2020|xyz|xyz-d65|xyz-d50)\s+(none|[+-]?\d*\.?\d+%?)\s+(none|[+-]?\d*\.?\d+%?)\s+(none|[+-]?\d*\.?\d+%?)(?:\s*\/\s*[^)]+)?\s*\)$/.exec(s);
  if (!m) return null;
  const ch = m.slice(2, 5).map((t) => (t === 'none' ? 0 : t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t)));
  return ch.every(Number.isFinite) ? COLOR_FN_TO_SRGB_LIN[m[1]](ch) : null;
}

const parseLabVal = (t, pctScale) => (t === 'none' ? 0 : t.endsWith('%') ? parseFloat(t) * pctScale : parseFloat(t));

function parseLabLch(s) {
  const m = /^(lab|lch)\(\s*(none|[+-]?\d*\.?\d+%?)\s+(none|[+-]?\d*\.?\d+%?)\s+(none|[+-]?\d*\.?\d+(?:deg|rad|grad|turn)?%?)(?:\s*\/\s*[^)]+)?\s*\)$/.exec(s);
  if (!m) return null;
  const L = m[2] === 'none' ? 0 : parseFloat(m[2]);
  const [a, b] = m[1] === 'lab'
    ? [parseLabVal(m[3], 1.25), parseLabVal(m[4], 1.25)]
    : (() => { const C = parseLabVal(m[3], 1.5), rad = (parseAngleDeg(m[4]) * Math.PI) / 180; return [C * Math.cos(rad), C * Math.sin(rad)]; })();
  if (![L, a, b].every(Number.isFinite)) return null;
  const k = 24389 / 27, e = 216 / 24389;
  const f1 = (L + 16) / 116, f0 = a / 500 + f1, f2 = f1 - b / 200;
  const xr = f0 ** 3 > e ? f0 ** 3 : (116 * f0 - 16) / k;
  const yr = L > k * e ? ((L + 16) / 116) ** 3 : L / k;
  const zr = f2 ** 3 > e ? f2 ** 3 : (116 * f2 - 16) / k;
  return mv3(M_XYZ65_SRGB, mv3(M_D50_D65, [xr * 0.9642956764295677, yr, zr * 0.8251046025104602]));
}

function parseOklabOklch(s) {
  const m = /^(oklab|oklch)\(\s*(none|[+-]?\d*\.?\d+%?)\s+(none|[+-]?\d*\.?\d+%?)\s+(none|[+-]?\d*\.?\d+(?:deg|rad|grad|turn)?%?)(?:\s*\/\s*[^)]+)?\s*\)$/.exec(s);
  if (!m) return null;
  const L = parseLabVal(m[2], 0.01);
  const [a, b] = m[1] === 'oklab'
    ? [parseLabVal(m[3], 0.004), parseLabVal(m[4], 0.004)]
    : (() => { const C = parseLabVal(m[3], 0.004), rad = (parseAngleDeg(m[4]) * Math.PI) / 180; return [C * Math.cos(rad), C * Math.sin(rad)]; })();
  if (![L, a, b].every(Number.isFinite)) return null;
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mv = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const sv = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * mv + 0.2309699292 * sv,
    -1.2684380046 * l + 2.6097574011 * mv - 0.3413193965 * sv,
    -0.0041960863 * l - 0.7034186147 * mv + 1.7076147010 * sv,
  ];
}

const STATIC_COLOR_PARSERS = [parseHexColor, parseRgbColor, parseHslColor, parseHwbColor, parseColorFn, parseLabLch, parseOklabOklch];

// Pure-JS sRGB-linear parser for static CSS Color 4 colors (named, #hex, rgb/rgba, hsl/hsla, hwb, lab/lch, oklab/oklch,
// color(...)) so --gamut-palette-step() tone-99 yellow detection works without colorjs.io installed.
function parseStaticSrgbLinear(raw) {
  let s = raw.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CSS4_NAMED, s)) s = `#${CSS4_NAMED[s]}`;
  for (const parse of STATIC_COLOR_PARSERS) {
    const res = parse(s);
    if (res) return res;
  }
  return null;
}

// CSS Syntax Level 3 function-call tokenizer: skips comments, strings, and unquoted url(...) tokens,
// decodes CSS escapes (\HEX / \<char>), preserves case-sensitivity for dashed names (--*), and balances parens.
const isHexDigit = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isIdentChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95 || c >= 128;

function skipCssString(s, i) {
  const q = s.charCodeAt(i++);
  while (i < s.length) {
    const c = s.charCodeAt(i++);
    if (c === 92) { if (i < s.length) i++; continue; }
    if (c === q) return i;
  }
  return i;
}

function readCssEscape(s, i) {
  if (i >= s.length) return { ch: '\uFFFD', next: i };
  const c = s.charCodeAt(i);
  if (isHexDigit(c)) {
    let j = i, hex = '';
    while (j < s.length && hex.length < 6 && isHexDigit(s.charCodeAt(j))) hex += s[j++];
    if (j < s.length && isWs(s.charCodeAt(j))) {
      if (s.charCodeAt(j) === 13 && s.charCodeAt(j + 1) === 10) j += 2;
      else j++;
    }
    const cp = parseInt(hex, 16);
    const ch = (cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) ? '\uFFFD' : String.fromCodePoint(cp);
    return { ch, next: j };
  }
  return { ch: s[i], next: i + 1 };
}

function skipUnquotedUrl(s, openIdx) {
  let i = openIdx + 1;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 92) { i += 2; continue; }
    if (c === 41) return i + 1;
    i++;
  }
  return i;
}

export function scanCssFunctionCalls(value, matchFn) {
  const out = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    const c = value.charCodeAt(i);
    if (c === 47 && value.charCodeAt(i + 1) === 42) {
      const end = value.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === 34 || c === 39) { i = skipCssString(value, i); continue; }
    if (isIdentChar(c) || c === 92) {
      const start = i;
      let decoded = '';
      while (i < n) {
        const ch = value.charCodeAt(i);
        if (ch === 92) {
          const esc = readCssEscape(value, i + 1);
          decoded += esc.ch;
          i = esc.next;
        } else if (isIdentChar(ch)) {
          decoded += value[i++];
        } else break;
      }
      if (i < n && value.charCodeAt(i) === 40) {
        const openIdx = i;
        if (decoded.toLowerCase() === 'url') {
          let k = openIdx + 1;
          while (k < n && isWs(value.charCodeAt(k))) k++;
          const q = value.charCodeAt(k);
          if (q !== 34 && q !== 39) { i = skipUnquotedUrl(value, openIdx); continue; }
        }
        const key = decoded.startsWith('--') ? decoded : decoded.toLowerCase();
        if (matchFn(key)) out.push([start, key, openIdx]);
        i = openIdx + 1;
      }
      continue;
    }
    i++;
  }
  return out;
}

export function hasGamutFnCall(css) {
  return scanCssFunctionCalls(css, (name) => name.startsWith('--gamut-')).length > 0;
}

export function hasCompilerCall(css) {
  return scanCssFunctionCalls(css, (key) => Object.prototype.hasOwnProperty.call(FUNCTIONS, key)).length > 0;
}

// "a, f(b, c) d" cut at its top-level commas, spaces or slashes (skipping comments & strings)
const cut = (s, at) => { const out = []; let depth = 0, cur = '';
  const sep = (ch) => (at === ' ' ? /\s/.test(ch) : ch === at), keep = at !== ' ';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      const next = end < 0 ? s.length : end + 2;
      cur += s.slice(i, next);
      i = next - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = skipCssString(s, i);
      cur += s.slice(i, next);
      i = next - 1;
      continue;
    }
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (!depth && sep(ch)) { if (cur.trim() || keep) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim() || keep) out.push(cur.trim());
  return out; };
// the call whose name starts at value[i] (with opening paren at openIdx): its end and its arguments' text
const callAt = (value, i, openIdx = value.indexOf('(', i)) => {
  if (openIdx < 0) return null;
  let depth = 0;
  for (let j = openIdx; j < value.length; j++) {
    const ch = value[j];
    if (ch === '/' && value[j + 1] === '*') { const end = value.indexOf('*/', j + 2); j = end < 0 ? value.length - 1 : end + 1; continue; }
    if (ch === '"' || ch === "'") { j = skipCssString(value, j) - 1; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && !--depth) return { end: j + 1, args: value.slice(openIdx + 1, j) };
  }
  return null;
};
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i, PERCENT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?%$/i;
const computed = (t) => /^(calc|var|min|max|clamp)\(/i.test(t); // a value the page works out: passed on as written
const isOmitted = (t) => t === undefined || /^(none|initial)$/i.test(t.trim());
const normText = (s) => s.replace(/\s+/g, ' ').trim();
const hashKey = (s) => {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `h${h1.toString(36)}${h2.toString(36).slice(0, 4)}`;
};

// --- contrast-color( [ <color> && [ tbd-fg | tbd-bg ] && <target-contrast>? ] [, <color>#]? ) ----------------------
// <wcag2> = wcag2 | wcag2([<number> | [ aa | aaa ] && large? ]): its ratio, null for none, undefined when it isn't one
const LEVEL = { aa: 4.5, 'aa large': 3, aaa: 7, 'aaa large': 4.5 };
const wcag2 = (t) => { const s = t.toLowerCase();
  if (s === 'wcag2') return null;
  const m = /^wcag2\((.*)\)$/s.exec(s); if (!m) return undefined;
  const inner = m[1].trim(), words = inner.split(/\s+/).sort().join(' '); // "large aa" → "aa large"
  return words in LEVEL ? LEVEL[words] : NUMBER.test(inner) || computed(inner) ? inner : undefined; };
// Refused: tbd-fg (the part composites each candidate over the base, not the base over each), over six candidates.
function contrastColor(args) {
  const [head, ...tries] = cut(args, ','), words = cut(head, ' ');
  let base, role, ratio, target = false;
  for (const w of words) {
    const lw = w.toLowerCase(), r = wcag2(w);
    if (lw === 'tbd-bg' || lw === 'tbd-fg') { if (role) return { refuse: 'two role keywords' }; role = lw; }
    else if (r !== undefined) { if (target) return { refuse: 'two targets' }; target = true; ratio = r; }
    else if (/^wcag2\(/i.test(w)) return { refuse: `${w} is not a <wcag2>` };
    else { if (base) return { refuse: `two base colors, ${base} and ${w}` }; base = w; }
  }
  if (!base) return { refuse: 'no base color' };
  if (!role) return target || tries.length ? { refuse: 'a target or candidates with neither tbd-bg nor tbd-fg' } : null;
  if (role === 'tbd-fg') return { refuse: 'tbd-fg: the part takes the base as the background' };
  if (tries.length && !target) return { refuse: 'candidates with no <target-contrast>' };
  if (tries.some((t) => !t)) return { refuse: 'an empty candidate' };
  if (tries.length > 6) return { refuse: `${tries.length} candidates, the part holds 6` };
  return { set: [['--gamut-bg', base], ...(ratio != null ? [['--gamut-ratio', String(ratio)]] : []), ...tries.map((t, i) => [`--gamut-try-${i + 1}`, t])] };
}

// a calc() of written percentages, numbers and + - * / alone, folded to its percentage and clamped to 0% to 100% as a
// calc() share is (css-color-5 §3.1: "calc(60%)" -> "60%", "calc(-10%)" -> "0%"); else as written
const fold = (t) => { const m = /^calc\((.*)\)$/is.exec(t); if (!m || !/%/.test(m[1]) || !/^[\d.\s%+*\/()-]+$/.test(m[1])) return t;
  const js = m[1].replace(/(\d*\.?\d+)%/g, '($1)'); if (/%/.test(js)) return t;
  try { const v = Function(`"use strict"; return (${js});`)(); return Number.isFinite(v) ? `${+Math.min(100, Math.max(0, v)).toFixed(6)}%` : t; } catch { return t; } };
// --- color-mix( <color-interpolation-method>? , [ <color> && <percentage [0,100]>? ]# ) ----------------------------
// Refused: over six colors; a share that isn't a written percentage (or a calc() of written ones, folded) (beside a var() the compiler can't tell which of
// the two is the color); a share outside 0% to 100%. One or two colors: left as written.
function colorMix(args, { all = false } = {}) {
  const items = cut(args, ','); let space;
  if (/^in\s/i.test(items[0] ?? '')) space = items.shift().replace(/^in\s+/i, '');
  if (items.some((t) => !t)) return { refuse: 'an empty color' };
  if (items.length < 3 && !all) return null;
  if (items.length > 6) return { refuse: `${items.length} colors, the part holds 6` };
  const set = [['--gamut-count', String(items.length)]]; if (space) set.push(['--gamut-space', space]);
  for (const [i, item] of items.entries()) {
    // (a calc() of a percentage the compiler can't fold, one with a length in it, goes to the part as written: Chrome
    // and WebKit read it, Firefox 159 doesn't divide a percentage by 1% there, SPEC M1)
    const isPct = (w) => PERCENT.test(w) || (/^calc\(/i.test(w) && /%/.test(w));
    const words = cut(item, ' ').map(fold), pct = words.filter(isPct), rest = words.filter((w) => !isPct(w));
    if (pct.length > 1) return { refuse: `two percentages in "${item}"` };
    if (rest.length !== 1) return { refuse: `"${item}": a color and at most one written percentage` };
    set.push([`--gamut-${i + 1}`, rest[0]]);
    const pctCalcToNum = (e) => e.replace(/(\d+(?:\.\d+)?|\.\d+)%/g, '$1');
    if (pct.length && !PERCENT.test(pct[0])) set.push([`--gamut-pct-${i + 1}`, `clamp(0, ${pctCalcToNum(pct[0])}, 100)`]);
    else if (pct.length) { const p = parseFloat(pct[0]); if (!(p >= 0 && p <= 100)) return { refuse: `${pct[0]} is outside 0% to 100%` };
      set.push([`--gamut-pct-${i + 1}`, String(p)]); }   // a number: Firefox doesn't read a percentage here
  }
  return { set, variant: 'light' };
}

// --- --gamut-color-mix( <space>, <c1> [, <p1> [, <c2> [, <p2> ...]]] ) ---------------------------------------------
// Compiles gamutant's color-mix function form (including Kubelka-Munk `paint`) onto pure CSS (no @function).
function gamutColorMix(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 13) return { refuse: `${items.length} arguments, --gamut-color-mix() takes a space and 1 to 6 colors` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const space = items[0], rest = items.slice(1);
  const paint = space.toLowerCase() === 'paint';
  const count = Math.ceil(rest.length / 2);
  const set = [['--gamut-count', String(count)]];
  if (!paint) set.push(['--gamut-space', space]);
  for (let i = 0; i < count; i++) {
    const col = rest[2 * i], rawP = rest[2 * i + 1];
    set.push([`--gamut-${i + 1}`, col]);
    if (!isOmitted(rawP)) {
      const folded = fold(rawP);
      if (PERCENT.test(folded)) {
        const p = parseFloat(folded);
        if (!(p >= 0 && p <= 100)) return { refuse: `${rawP} is outside 0% to 100%` };
        set.push([`--gamut-pct-${i + 1}`, String(p)]);
      } else {
        set.push([`--gamut-pct-${i + 1}`, folded]);
      }
    }
  }
  return { set, variant: paint ? 'paint' : 'light' };
}

// --- device-cmyk( <number>#{4} ) | device-cmyk( <cmyk-component>{4} [ / [ <alpha-value> | none ] ]? ) ---------------
// A written percentage becomes its number; none is 0, as a missing component is. Refused: an alpha of none.
const unit = (t) => (PERCENT.test(t) ? String(parseFloat(t) / 100) : t.toLowerCase() === 'none' ? '0' : NUMBER.test(t) || computed(t) ? t : undefined);
function deviceCmyk(args) {
  let parts, alpha;
  if (cut(args, ',').length > 1) { parts = cut(args, ','); if (parts.some((t) => !NUMBER.test(t) && !computed(t))) return { refuse: 'the legacy syntax takes four numbers' }; }
  else { const [body, a, ...more] = cut(args, '/'); if (more.length) return { refuse: 'two slashes' }; parts = cut(body, ' '); alpha = a; }
  if (parts.length !== 4) return { refuse: `${parts.length} components, device-cmyk() takes 4` };
  const got = parts.map(unit); if (got.includes(undefined)) return { refuse: `"${parts[got.indexOf(undefined)]}" is not a <cmyk-component>` };
  const set = ['c', 'm', 'y', 'k'].map((k, i) => [`--gamut-cmyk-${k}`, got[i]]);
  if (alpha !== undefined) { if (alpha.toLowerCase() === 'none') return { refuse: 'an alpha of none' };
    const a = unit(alpha); if (a === undefined) return { refuse: `"${alpha}" is not an <alpha-value>` }; set.push(['--gamut-cmyk-alpha', a]); }
  return { set };
}

// --- color-hdr( [ <color> && <number [0,∞]>? ]#{2} ), the draft's heading names it hdr-color() ----------------------
// A headroom left out is left to the part (0 for the first, 1 for the second). Refused: a pair with two colors or none.
function colorHdr(args) {
  const items = cut(args, ','); if (items.length !== 2) return { refuse: `${items.length} colors, color-hdr() takes 2` };
  const set = [];
  for (const [i, item] of items.entries()) {
    const words = cut(item, ' '), n = words.filter((w) => NUMBER.test(w)), rest = words.filter((w) => !NUMBER.test(w));
    if (n.length > 1 || rest.length !== 1) return { refuse: `"${item}": a color and at most one written headroom` };
    set.push([`--gamut-${i + 1}`, rest[0]]); if (n.length) set.push([`--gamut-h${i + 1}`, n[0]]);
  }
  return { set };
}

// --- --gamut-readable-text( <bg> [, <ratio> [, <from> [, <to>]]] ) ------------------------------------------------
function readableText(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 4) return { refuse: `${items.length} arguments, --gamut-readable-text() takes 1 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-bg', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-ratio', items[1]]);
  if (!isOmitted(items[2])) set.push(['--gamut-readable-from', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-readable-to', items[3]]);
  return { set };
}

// --- --gamut-palette-step( <color> [, <chroma-scale> [, <step> [, <tone>]]] ) -------------------------------------
// Compile-time CAM16 yellow-hue test ([105, 125) deg, matching modules/palette.mjs) so static colors at tone 99 need no
// runtime style query or if() in Chrome, WebKit or Firefox.
const PAL_SD100 = (() => {
  const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
  const S2X = [[0.41233895, 0.35762064, 0.18051042], [0.2126, 0.7152, 0.0722], [0.01932141, 0.11916382, 0.95034478]];
  const wp = [95.047, 100, 108.883], y50 = 100 * ((50 + 16) / 116) ** 3;
  const La = (200 / Math.PI) * y50 / 100, W = M16.map((r) => r[0] * wp[0] + r[1] * wp[1] + r[2] * wp[2]);
  const d = Math.min(1, Math.max(0, 1 - Math.exp((-La - 42) / 92) / 3.6)), rgbD = W.map((w) => d * (100 / w) + 1 - d);
  const k4 = (1 / (5 * La + 1)) ** 4, fl = k4 * La + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * La);
  return M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * rgbD[i] * fl * S2X[k][j], 0)));
})();
function paletteYellow(color, step, tone) {
  if (tone !== undefined && NUMBER.test(tone) && Math.abs(parseFloat(tone) - 99) >= 1e-4) return 0;
  if (tone === undefined && step !== undefined && NUMBER.test(step)) return 0; // 95 - 85 * clamp(0, step, 1) <= 95
  if (!/\b(var|calc|currentcolor|light-dark)\b/i.test(color) && !SCHEME_COLOR.test(color)) {
    let lin = parseStaticSrgbLinear(color);
    if (!lin && ColorCls) {
      try { lin = new ColorCls(color).to('srgb-linear').coords.map((v) => (Number.isFinite(v) ? v : 0)); } catch { lin = null; }
    }
    if (lin) {
      const [r0, g0, b0] = lin;
      const ad = PAL_SD100.map((row) => {
        const e = row[0] * r0 + row[1] * g0 + row[2] * b0;
        return e === 0 ? 0 : (400 * Math.sign(e)) / (1 + 27.13 * Math.abs(e) ** -0.42);
      });
      const h = Math.atan2(((ad[0] + ad[1] - 2 * ad[2]) * 11) / 9, 11 * ad[0] - 12 * ad[1] + ad[2]);
      return h >= (105 * Math.PI) / 180 && h < (125 * Math.PI) / 180 ? 1 : 0;
    }
  }
  return 'dynamic';
}
function paletteStep(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 4) return { refuse: `${items.length} arguments, --gamut-palette-step() takes 1 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const rawColor = items[0];
  const color = /^currentcolor$/i.test(rawColor.trim()) ? 'transparent' : rawColor;
  const scale = isOmitted(items[1]) ? undefined : items[1];
  const step = isOmitted(items[2]) ? undefined : items[2];
  const tone = isOmitted(items[3]) ? undefined : items[3];
  return { palette: { color, scale, step, tone, yellow: paletteYellow(color, step, tone) } };
}
let palCache;
function paletteData() {
  if (palCache) return palCache;
  const root = postcss.parse(readPartCss('palette-step'));
  const props = []; let yfProp = '';
  root.walkAtRules('property', (a) => {
    if (a.params.trim() === '--gamut--mt-yf') yfProp = a.toString();
    else props.push(a.toString());
  });
  const bodyDecls = [], noScrollIn0Decls = [], scrollIn0Decls = [], rawNotIfEdgeDecls = [], yesIfEdgeDecls = [], onStepIfDecls = [], parentYfDecls = [], rootDecls = [];
  let inVar = '', yellowVar = '--gamut--mt-yellow';
  root.walkRules((r) => {
    // Skip rules inside @function / @keyframes.
    for (let a = r.parent; a && a.type !== 'root'; a = a.parent) {
      if (a.type === 'atrule' && (a.name === 'function' || a.name === 'keyframes')) return;
    }
    // The function takes a Material seed, so read the seeded branch inside
    // the class's endpoint switch as if it were in its enclosing @supports.
    const scope = r.parent;
    const p = scope.name === 'container' && scope.params === 'not (style(--gamut-palette-from) and style(--gamut-palette-to))'
      ? scope.parent : scope;
    const isTop = p?.type === 'root' || (p?.type === 'atrule' && p.name === 'layer');
    const isStep = r.selectors.includes('.gamut-palette-step');
    if (r.selector.includes(':has(> .gamut-palette-step)')) {
      r.each((d) => {
        if (d.type !== 'decl') return;
        if (d.value.startsWith('var(--gamut-in,')) inVar = d.prop;
        else parentYfDecls.push([d.prop, d.value]);
      });
    }
    if (p?.type === 'atrule' && p.name === 'supports' && p.params.includes('atan2') && isStep) {
      r.each((d) => { if (d.type === 'decl' && d.prop !== '--gamut--step-t') bodyDecls.push([d.prop, d.value]); });
    } else if (p?.type === 'atrule' && p.name === 'supports' && (p.params.includes('scroll-state') || p.params.includes('alpha(from red')) && isStep) {
      const dst = /^\s*not\b/i.test(p.params) ? noScrollIn0Decls : scrollIn0Decls;
      r.each((d) => { if (d.type === 'decl') dst.push([d.prop, d.value]); });
    } else if (p?.type === 'atrule' && p.name === 'supports' && p.params.includes('if(') && isStep) {
      const isNot = /^\s*not\b/i.test(p.params);
      r.each((d) => {
        if (d.type !== 'decl') return;
        if (!isNot && d.value.includes('--gamut--mt-yf')) yellowVar = d.prop;
        const dst = isNot ? rawNotIfEdgeDecls : (d.prop === '--gamut--mt-yf' || d.prop === yellowVar) ? onStepIfDecls : yesIfEdgeDecls;
        dst.push([d.prop, d.value]);
      });
    } else if (isTop && isStep) {
      r.each((d) => { if (d.type === 'decl' && d.prop.startsWith('--gamut--')) rootDecls.push([d.prop, d.value]); });
    }
  });
  const notIfEdgeDecls = rawNotIfEdgeDecls.filter(([prop]) => prop !== yellowVar);
  const notIfYellowDecls = rawNotIfEdgeDecls.filter(([prop]) => prop === yellowVar);
  if (!bodyDecls.length || (!noScrollIn0Decls.length && !rootDecls.length)) throw new Error('parts/palette-step.css structure changed');
  return (palCache = { props, yfProp, bodyDecls, noScrollIn0Decls, scrollIn0Decls, notIfEdgeDecls, notIfYellowDecls, yesIfEdgeDecls, inVar, yellowVar, rootDecls, parentYfDecls, onStepIfDecls });
}
const resolveFullSelector = (rule) => {
  const chain = [];
  for (let p = rule; p && p.type !== 'root'; p = p.parent) {
    if (p.type === 'rule') chain.unshift(p.selector.trim());
  }
  if (chain.length <= 1) return rule.selector.trim();
  return chain.reduce((parentSel, childSel) => {
    const ps = cut(parentSel, ','), cs = cut(childSel, ',');
    return ps.flatMap((a) => cs.map((b) => (b.includes('&') ? b.replace(/&/g, a) : `${a} ${b}`))).join(', ');
  });
};
function emitPaletteGroup(sel, items, propsOut, isRoot, fullSel = sel) {
  const { props, yfProp, bodyDecls, noScrollIn0Decls, scrollIn0Decls, notIfEdgeDecls, notIfYellowDecls, yesIfEdgeDecls, inVar, yellowVar, rootDecls, parentYfDecls, onStepIfDecls } = paletteData();
  const ren = (t, k) => t.replace(/--gamut-[a-zA-Z0-9_-]+/g, (n) => `${n}_${k}`);
  const mainDecls = [], noScrollDecls = [], scrollDecls = [], notIfDecls = [], ifDecls = [], parentDecls = [], contBlocks = [], nthBlocks = [];
  for (const { k, color, scale, step, tone, yellow } of items) {
    for (const p of props) propsOut.push(ren(p, k));
    if (yellow === 'dynamic' && yfProp) propsOut.push(ren(yfProp, k));
    mainDecls.push(`--gamut-in_${k}: ${color};`);
    if (inVar) mainDecls.push(`${inVar}_${k}: var(--gamut-in_${k});`);
    for (const [p, v] of rootDecls) mainDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    if (scale !== undefined) mainDecls.push(`--gamut-chroma-scale_${k}: ${scale};`);
    if (step !== undefined) mainDecls.push(`--gamut-step_${k}: ${step};`);
    if (tone !== undefined) mainDecls.push(`--gamut-tone_${k}: ${tone};`);
    if (step !== undefined) mainDecls.push(`--gamut--step-t_${k}: clamp(0, var(--gamut-step_${k}), 1);`);
    else if (tone !== undefined) mainDecls.push(`--gamut--step-t_${k}: 0;`);
    else {
      mainDecls.push(`--gamut--step-t_${k}: clamp(0, calc((sibling-index() - 1) / max(1, sibling-count() - 1)), 1);`);
      const nth = [
        Array.from({ length: STEPS }, (_, j) => `${sel}:nth-child(${j + 1}) { --gamut--i_${k}: ${j + 1}; }`).join(' '),
        Array.from({ length: STEPS }, (_, j) => `${sel}:nth-last-child(${j + 1}) { --gamut--m_${k}: ${j + 1}; }`).join(' '),
        `${sel} { --gamut--step-t_${k}: clamp(0, calc((var(--gamut--i_${k}) - 1) / max(1, var(--gamut--i_${k}) + var(--gamut--m_${k}) - 2)), 1); }`,
      ].join('\n');
      nthBlocks.push(nth);
    }
    if (yellow === 0 || yellow === 1) mainDecls.push(`${yellowVar}_${k}: ${yellow};`);
    for (const [p, v] of bodyDecls) mainDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of noScrollIn0Decls) noScrollDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of scrollIn0Decls) scrollDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of notIfEdgeDecls) notIfDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of yesIfEdgeDecls) ifDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    if (yellow === 'dynamic') {
      for (const [p, v] of notIfYellowDecls) notIfDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
      for (const [p, v] of onStepIfDecls) ifDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
      if (!isRoot && !fullSel.includes('&')) {
        parentDecls.push(`--gamut-in_${k}: ${color};`);
        if (inVar) parentDecls.push(`${inVar}_${k}: var(--gamut-in_${k});`);
        for (const [p, v] of parentYfDecls) parentDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
        contBlocks.push(`@container style(--gamut--mt-yf_${k}: color(srgb-linear 1 0 0)) { ${fullSel} { ${yellowVar}_${k}: 1; } }`);
      }
    }
  }
  const inner = [`${sel} { ${mainDecls.join(' ')} }`];
  if (nthBlocks.length) inner.push(`@supports not (order: sibling-index()) {\n${nthBlocks.join('\n')}\n}`);
  const outer = parentDecls.length ? [`@supports ${GUARD} {\n:where(:has(> ${fullSel})) { ${parentDecls.join(' ')} }\n${contBlocks.join('\n')}\n}`] : [];
  if (noScrollDecls.length) inner.push(`@supports not (color: alpha(from red / 0.5)) { ${sel} { ${noScrollDecls.join(' ')} } }`);
  if (scrollDecls.length) inner.push(`@supports (color: alpha(from red / 0.5)) { ${sel} { ${scrollDecls.join(' ')} } }`);
  if (notIfDecls.length) inner.push(`@supports not ${IF_SUPPORTS.slice(10)} { ${sel} { ${notIfDecls.join(' ')} } }`);
  if (ifDecls.length) inner.push(`${IF_SUPPORTS} { ${sel} { ${ifDecls.join(' ')} } }`);
  return { local: [`@supports ${GUARD} {\n${inner.join('\n')}\n}`], outer };
}

// --- --gamut-fit-screen( <color> [, <target> [, <method>]] ) & --gamut-fit-gradient( <from>, <to> [, <hue> [, <target>]] )
// Compiles gamutant's gamut mapper & gradient stops onto pure CSS (no @function, works in Chrome, WebKit and Firefox).
// Element-independent calls (no var() outside hoisted outputs, no currentColor, no light-dark(), no color-scheme
// system colors, no element-relative units, top-level / @layer rule) are hoisted onto :root and deduplicated so N consumers pay O(palette).
const FIT_TARGETS = new Set(['screen', 'srgb', 'display-p3', 'rec2020', 'a98-rgb', 'prophoto-rgb']);
const FIT_METHODS = new Set(['css', 'adaptive', 'ray-trace', 'edge-seeker']);
const GRAD_HUES = new Set(['shorter', 'longer', 'increasing', 'decreasing']);
const FIT_TAG = { screen: 'scr', srgb: 'srgb', 'display-p3': 'p3', rec2020: 'r20', 'a98-rgb': 'a98', 'prophoto-rgb': 'pp' };
const FIT_MCH = { css: 'c', grad: 'g', adaptive: 'a', 'ray-trace': 'r', 'edge-seeker': 'e' };
const SCHEME_COLOR = /\b(canvas|canvastext|linktext|visitedtext|activetext|buttonface|buttontext|buttonborder|field|fieldtext|highlight|highlighttext|selecteditem|selecteditemtext|mark|marktext|graytext|accentcolor|accentcolortext)\b/i;
const REL_UNIT = /(?:^|[\s(+-])(?:\d+\.?\d*|\.\d+)(?:em|ex|cap|ch|ic|lh|rlh|cq[whib]|cqmin|cqmax)\b/i;
function fitScreen(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-fit-screen() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const input = items[0];
  const target = isOmitted(items[1]) ? 'screen' : items[1].toLowerCase();
  if (!FIT_TARGETS.has(target)) return { refuse: `"${items[1]}" is not a gamut target` };
  const rawMethod = isOmitted(items[2]) ? 'css' : items[2].toLowerCase();
  if (!FIT_METHODS.has(rawMethod)) return { refuse: `"${items[2]}" is not a gamut method` };
  // CSS Color 4 §14.2.4: edge-seeker on prophoto-rgb falls back to css
  const method = rawMethod === 'edge-seeker' && target === 'prophoto-rgb' ? 'css' : rawMethod;
  return { fit: { input, target, method } };
}
function fitGradient(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 4) return { refuse: `${items.length} arguments, --gamut-fit-gradient() takes 2 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const from = items[0], to = items[1];
  const hue = isOmitted(items[2]) ? 'shorter' : items[2].trim().toLowerCase().replace(/\s+hue$/, '');
  if (!GRAD_HUES.has(hue)) return { refuse: `"${items[2]}" is not a hue interpolation method` };
  const target = isOmitted(items[3]) ? 'screen' : items[3].trim().toLowerCase();
  if (!FIT_TARGETS.has(target)) return { refuse: `"${items[3]}" is not a gamut target` };
  // Fill missing/powerless hue from the other end (matches modules/mix.mjs stopsPart() and avoids WebKit Q71 on `longer`)
  const ga = `color-mix(in oklch, ${from} 100%, ${to} 0%)`;
  const gb = `color-mix(in oklch, ${to} 100%, ${from} 0%)`;
  const stops = Array.from({ length: 9 }, (_, k) => (k === 0 ? ga : k === 8 ? gb : `color-mix(in oklch ${hue} hue, ${ga}, ${gb} ${k * 12.5}%)`));
  return { gradient: { from, to, hue, target, stops } };
}
// Hardware-ALU Chord-7 OKLab MINDE emitter for dynamic --gamut-fit-screen() (matches modules/hw-alu.mjs
// hwCoreMappersPart() bit-for-bit: 6 halvings + e + b1 secant + t2 Chord-Newton + inFlag directly in var(--_t),
// 5 @property total, 0 CAP_SC, 0 ProPhoto split; ~4.2 KB raw / ~900 B gzipped vs 7,773 B legacy minde()).
function hwFitMinde() {
  const AIM = 0.019945, BAND = 0.0001, INV_U = 256, N = 7;
  const w2 = +(1 / 2 ** N).toPrecision(9);
  const T = 'var(--_t)';
  const helperDecls = [
    '--_a:l calc(a*alpha) calc(b*alpha)/alpha;',
    `--_c:${T} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/alpha;`,
    `--_s:calc(l/alpha/${INV_U}) calc(a/(alpha*alpha)) calc(b/(alpha*alpha))/alpha;`,
    `--_l:hypot(${2 * INV_U}*alpha*l - 1,(4*alpha - 2)*alpha*a,(4*alpha - 2)*alpha*b);`,
    `--_d:sign(round(to-zero,${+(2 * AIM / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)}*var(--_l)));`,
  ];
  const atLab = (t) => `oklab(from color-mix(in oklab,var(--_r),${t}) var(--_a))`;
  const testLab = (p) => `color-mix(in oklab,oklab(from color(from ${p} var(--_c)) var(--_s)),var(--_n))`;
  let cur = 'oklab(from var(--_r) l calc(a*.5) calc(b*.5)/.5)';
  for (let k = 0; k < N - 1; k++) {
    const stepW = String(+(0.5 / 2 ** (k + 1)).toPrecision(9)).replace(/^0\./, '.');
    cur = `oklab(from ${testLab(k ? atLab(cur) : cur)} none none none/calc(2*alpha - 1 + ${stepW}*var(--_d)))`;
  }
  const nDecl = `--_n:oklab(from var(--_r) calc((1 - l)/${INV_U}) calc(-1*a) calc(-1*b)/1);`;
  const eDecl = `--_e:oklab(from ${testLab(atLab(cur))} calc(var(--_l)/2) calc(2*alpha - 1) none/1);`;
  const other = atLab(`oklab(from var(--_e) none none none/clamp(.004,a + ${w2}*sign(${AIM / 2} - l),1))`);
  const mixB1 = `color-mix(in oklab,var(--_e),oklab(from ${testLab(other)} none none calc(var(--_l)/2)/none))`;
  const t1Expr = `round(clamp(.002,a + ${w2}*clamp(-1,(${AIM / 2} - l)/max(1e-6,abs(b - l)),1),1),.002)`;
  const invSlope = `${w2}/max(1e-6,2*abs(b - l))`;
  const b1Decl = `--_b:oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none/1);`;
  const p1 = atLab('oklab(from var(--_b) none none none/l)');
  const mixB2 = `color-mix(in oklab,var(--_b),oklab(from ${testLab(p1)} none none calc(var(--_l))/none))`;
  const fitT2 = `oklab(from ${mixB2} none none clamp(.001,l + clamp(${-w2},(${AIM} - b)*a,${w2}),1)/none)`;
  const inFlag = `oklab(from ${testLab('oklab(from var(--_r) l a b/1)')} none none none/calc(.5 + .5*max(0,sign(${AIM} - var(--_l)))))`;
  const fitTFinal = `oklab(from color-mix(in oklab,${fitT2},${inFlag}) none 0 0/calc(.001/max(b,2*alpha - 1) - .001))`;
  const mappedOpaque = `color(from oklab(from color-mix(in oklab,oklab(from var(--_r) l a b/.001),${fitTFinal}) l a b/1) ${T} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/none)`;
  const out = `color(from color-mix(in ${T},${mappedOpaque},color(from ${SEED} ${T} none none none/calc(.5 + alpha/2))) ${T} r g b/calc(2*alpha - 1))`;
  const srcExpr = `oklab(from oklab(from color-mix(in oklab,oklab(from oklch(from ${SEED} l c calc(h)/clamp(0,sign(c - 1e-6),1)) l a b/alpha),oklab(from lch(from ${SEED} l min(c,400) calc(h)) l a b/1e-6)) l a b/calc(max(0,sign(round(l,1e-6)*(1 - round(l,1e-6))))*min(1,4/max(4,hypot(a,b))))) round(l,1e-6) calc(a*alpha) calc(b*alpha)/none)`;
  return {
    regs: ['--_r', '--_n', '--_e', '--_b'],
    noIn0: true,
    srcExpr,
    helperDecls,
    decls: [nDecl, eDecl, b1Decl],
    out,
  };
}

let fitCache;
function fitData() {
  if (fitCache) return fitCache;
  const m = hwFitMinde(), gm = gradientMinde({ halvings: 5 }), ad = adaptive(), rt = rayTrace(), es = edgeSeeker();
  const n9 = (x) => +x.toPrecision(9);
  const adHx0 = hexBody(0, 0.5, null), adHxA98 = hexBody(0, 0.5, ES_ENC['a98-rgb'].p);
  const esHx0 = hexBody(`var(--gamut--es-a, ${n9(A75)})`, 0.75, null), esHxA98 = hexBody(`var(--gamut--es-a, ${n9(A75)})`, 0.75, ES_ENC['a98-rgb'].p);
  const kc = Object.fromEntries(Object.keys(ADAPTIVE_TARGETS).map((g) => [g, adaptiveConstants(g, g === 'a98-rgb' ? ES_ENC[g].p : 1)]));
  const sv = Object.fromEntries(['rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => [g, secVals(g)]));
  const kcDecls = (g) => {
    const kg = g === 'display-p3' ? 'srgb' : g;
    const prec = ['display-p3', 'rec2020', 'a98-rgb'].includes(g) ? 4 : 5;
    return `--gamut--ad-s: ${kc[kg].s}; --gamut--ad-h0: ${kc[kg].h0}; --gamut--ad-hx: ${g === 'a98-rgb' ? adHxA98 : adHx0}; --gamut--ad-p: ${kc[g].p}; ${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => `--gamut--oc${i}: ${+kc[g][`m${i}`].toPrecision(prec)};`).join(' ')}`;
  };
  return (fitCache = { m, gm, ad, rt, es, kc, sv, kcDecls, adHx0, adHxA98, esHx0, esHxA98 });
}
const inTopScope = (decl) => {
  for (let p = decl.parent?.parent; p && p.type !== 'root'; p = p.parent) {
    if (p.type !== 'atrule' || p.name !== 'layer') return false;
  }
  return true;
};
const canHoist = (inputs, decl, hoistedOuts, pendingOuts) => {
  if (!inTopScope(decl)) return false;
  for (const input of inputs) {
    if (!input) continue;
    if (/\bcurrentcolor\b/i.test(input) || /\blight-dark\s*\(/i.test(input) || SCHEME_COLOR.test(input) || REL_UNIT.test(input)) return false;
    for (const [, name] of input.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (!hoistedOuts.has(name) && !pendingOuts.has(name)) return false;
    }
  }
  return true;
};
const isRootRule = (rule) => rule.type === 'rule' && /^(:root|html)$/i.test(rule.selector.trim());
const fitLinOf = (g) => (g === 'srgb' ? 'srgb-linear' : g === 'display-p3' ? 'display-p3-linear' : g);

function emitFitTagSetup(method, target, tag, data, { mainDecls, p3Decls, r20Decls, ffDecls }) {
  const { m, gm, ad, rt, kc, sv, kcDecls, adHx0, adHxA98, esHx0, esHxA98 } = data;
  const renT = (t) => t.replace(/--(?:gamut-[a-zA-Z0-9_-]+|_[a-z0-9]+)/g, (n) => `${n}_${tag}`);
  const g = target === 'screen' ? 'srgb' : target;
  if (method === 'grad') {
    mainDecls.push(renT(`--gamut--tgt: ${g};`));
    for (const d of gm.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--gamut--tgt: display-p3;'));
      r20Decls.push(renT('--gamut--tgt: rec2020;'));
    }
    return;
  }
  if (method === 'css') {
    mainDecls.push(renT(`--_t:${g};`));
    for (const d of m.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--_t:display-p3;'));
      r20Decls.push(renT('--_t:rec2020;'));
    }
    return;
  }
  if (method === 'adaptive') {
    mainDecls.push(renT(`--gamut--lin: ${fitLinOf(g)}; ${kcDecls(g)}`));
    for (const d of ad.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT(`--gamut--lin: display-p3-linear; ${kcDecls('display-p3')}`));
      r20Decls.push(renT(`--gamut--lin: rec2020; ${kcDecls('rec2020')}`));
    }
    return;
  }
  if (method === 'ray-trace') {
    const lin = g === 'display-p3' ? 'display-p3-linear' : 'srgb-linear';
    const extra = ['rec2020', 'a98-rgb', 'prophoto-rgb'].includes(g) ? ` ${secRows(g)} --gamut--clip: ${g}; --gamut--rk: ${RAY_FAR};` : '';
    mainDecls.push(renT(`--gamut--lin: ${lin};${extra}`));
    for (const d of rt.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--gamut--lin: display-p3-linear;'));
      r20Decls.push(renT(`--gamut--lin: srgb-linear; ${secRows('rec2020')} --gamut--clip: rec2020; --gamut--rk: ${RAY_FAR};`));
    }
    return;
  }
  const kg = g === 'display-p3' ? 'srgb' : g;
  const hx = g === 'a98-rgb' ? `--gamut--ad-hx: ${adHxA98}; --gamut--es-hx: ${esHxA98};` : `--gamut--ad-hx: ${adHx0}; --gamut--es-hx: ${esHx0};`;
  const extra = ['rec2020', 'a98-rgb'].includes(g) ? ` --gamut--fl: srgb-linear; --gamut--dist: ${sv[g].dist}; --gamut--es-a: ${ES_ENC[g].a}; --gamut--es-p: ${ES_ENC[g].p};` : '';
  mainDecls.push(renT(`--gamut--lin: ${fitLinOf(g)}; --gamut--ad-s: ${kc[kg].s}; --gamut--ad-h0: ${kc[kg].h0}; ${hx}${extra}`));
  if (target === 'screen') {
    p3Decls.push(renT('--gamut--lin: display-p3-linear;'));
    r20Decls.push(renT(`--gamut--lin: rec2020; --gamut--ad-s: ${kc.rec2020.s}; --gamut--ad-h0: ${kc.rec2020.h0}; --gamut--fl: srgb-linear; --gamut--dist: ${sv.rec2020.dist}; --gamut--es-a: ${ES_ENC.rec2020.a}; --gamut--es-p: ${ES_ENC.rec2020.p};`));
  }
}

function emitFitItem(method, { k, input, target }, ren, { m, gm, ad, rt, es }, { mainDecls, r20Decls, ffDecls }) {
  if (method === 'css') {
    mainDecls.push(`--_i_${k}:${input};`, ren(`--_r:${m.srcExpr};`));
    for (const d of m.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}:${ren(m.out)};`);
    return;
  }
  mainDecls.push(`--gamut-in_${k}: ${input};`, `--gamut--in0_${k}: ${ren(IN0)};`);
  if (method === 'grad') {
    mainDecls.push(ren('--gamut--src: oklch(from var(--gamut--in0) round(l, 0.000001) calc(min(c, 4) * max(0, sign(l * (1 - l)))) h / none);'));
    for (const d of gm.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}: ${ren(gm.out)};`);
    return;
  }
  if (method === 'adaptive') {
    mainDecls.push(ren('--gamut--src: oklch(from var(--gamut--in0) l c h / none);'));
    for (const d of ad.decls) mainDecls.push(ren(d));
    const wideDecls = [ren(`--gamut--ad-p2: ${ad.p2Expr};`), ren(`--gamut--ad-p3: ${ad.p3Expr};`), ren('--gamut--ad-pf: var(--gamut--ad-p3);')];
    if (['rec2020', 'a98-rgb', 'prophoto-rgb'].includes(target)) mainDecls.push(...wideDecls);
    else if (target === 'screen') r20Decls.push(...wideDecls);
    if (target === 'a98-rgb') mainDecls.push(ren(`--gamut--ad-lpf: ${ad.a98Lp};`), ren(`--gamut--ad-ex: ${ad.a98Exit};`));
    mainDecls.push(`--gamut-out_${k}: ${ren(ad.out)};`);
    return;
  }
  if (method === 'ray-trace') {
    mainDecls.push(ren(rt.src));
    for (const d of rt.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}: ${ren(rt.out)};`);
    if (rt.ff?.length) ffDecls.push(...rt.ff.map(ren));
    return;
  }
  mainDecls.push(ren(es.src));
  for (const d of es.decls) mainDecls.push(ren(d));
  if (target === 'rec2020') mainDecls.push(ren(es.s2Decl), ren('--gamut--es-sf: var(--gamut--es-s2);'));
  else if (target === 'screen') r20Decls.push(ren(es.s2Decl), ren('--gamut--es-sf: var(--gamut--es-s2);'));
  mainDecls.push(`--gamut-out_${k}: ${ren(es.out)};`);
}

function emitFitGroup(sel, items, propsOut) {
  const data = fitData();
  const objs = { css: data.m, grad: { ...data.gm, regs: data.gm.fused }, adaptive: data.ad, 'ray-trace': data.rt, 'edge-seeker': data.es };
  const regColor = (name, inh = false) => `@property ${name}{syntax:'<color>';inherits:${inh};initial-value:${inh ? 'transparent' : 'black'}}`;
  const rename = (text, k, regSet, tag, seedVar = 'var(--gamut-in)') => text
    .replaceAll(SEED, seedVar)
    .replace(/--(?:gamut-[a-zA-Z0-9_-]+|_[a-z0-9]+)/g, (name) => (regSet.has(name) ? `${name}_${k}` : `${name}_${tag}`));
  const byMethod = new Map();
  for (const it of items) {
    if (!byMethod.has(it.method)) byMethod.set(it.method, []);
    byMethod.get(it.method).push(it);
  }
  const blocks = [];
  const P3_SUP = '@supports (color: color(display-p3-linear 1 0 0))';
  for (const [method, list] of byMethod) {
    const obj = objs[method];
    const declVars = [...(obj.decls ?? []), ...(obj.ff ?? [])].map((d) => d.match(/^(--[\w-]+):/)?.[1]).filter(Boolean);
    const regSet = new Set(['--gamut-in', '--gamut-out', '--gamut--in0', '--gamut--src', '--gamut--t2', '--gamut--ad-ex', '--gamut--ad-lpf', '--gamut--ad-pf', '--gamut--es-sf', '--_i', '--_r', '--_m', ...declVars, ...obj.regs]);
    const buckets = { mainDecls: [], p3Decls: [], r20Decls: [], ffDecls: [] };
    const seenTags = new Set();
    for (const item of list) {
      propsOut.push(regColor(`--gamut-out_${item.k}`, true));
      const baseRegs = obj.noIn0 ? obj.regs : ['--gamut--in0', '--gamut--src', ...obj.regs];
      for (const r of baseRegs) propsOut.push(regColor(`${r}_${item.k}`, false));
      const tag = method === 'css' ? FIT_TAG[item.target].slice(0, 2) : `${FIT_MCH[method]}_${FIT_TAG[item.target]}`;
      if (!seenTags.has(tag)) { seenTags.add(tag); emitFitTagSetup(method, item.target, tag, data, buckets); }
      const seedVar = method === 'css' ? 'var(--_i)' : 'var(--gamut-in)';
      emitFitItem(method, item, (t) => rename(t, item.k, regSet, tag, seedVar), data, buckets);
    }
    const parts = [`${sel} { ${buckets.mainDecls.join(' ')} }`];
    if (buckets.p3Decls.length) parts.push(method === 'css' || method === 'grad' ? `@media (color-gamut: p3) { ${sel} { ${buckets.p3Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: p3) { ${sel} { ${buckets.p3Decls.join(' ')} } } }`);
    if (buckets.r20Decls.length) parts.push(method === 'css' || method === 'grad' ? `@media (color-gamut: rec2020) { ${sel} { ${buckets.r20Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: rec2020) { ${sel} { ${buckets.r20Decls.join(' ')} } } }`);
    if (buckets.ffDecls.length) parts.push(`@supports (-moz-orient: inline) { ${sel} { ${buckets.ffDecls.join(' ')} } }`);
    blocks.push(`@supports ${GUARD} {\n${parts.join('\n')}\n}`);
  }
  return blocks;
}

// a part loaded from parts/<file>.css: its base declarations, nested @supports/@media/@container overrides,
// optional modifier variants (such as .gamut-mix-paint or .gamut-hdr-aces), optional child readback rules for
// :root -> body / :has(> sel) @container style() numeric outputs on non-if() engines, and @property registrations
const part = (file, cls, out, read, { ambient = [], hoistable = false, paintCls = null, variants = null, targetVariants = false, drop = [], childReadback = false, outs = null, dropIfOnVariant = false } = {}) => { let got;
  const dropSet = new Set(drop);
  const allOuts = outs ?? [out];
  const outSet = new Set(allOuts);
  return { out, outs: allOuts, read, ambient, hoistable, dropIfOnVariant, get text() { return got ??= (() => {
    const root = postcss.parse(readPartCss(file));
    const decls = [], paintBase = [], paintDecls = [], atRules = [], variantDecls = {}, variantAt = {};
    const childBase = [], childAtRaw = [];
    root.walkRules((r) => {
      const chain = [];
      let skip = false;
      for (let p = r.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && p.name === 'layer') continue;
        if (p.type !== 'atrule' || !['supports', 'media', 'container'].includes(p.name)) { skip = true; break; }
        chain.unshift([p.name, p.params]);
      }
      if (skip) return;
      const list = [];
      const nestedContainers = [];
      r.each((d) => {
        if (d.type === 'decl' && d.prop.startsWith('--') && !dropSet.has(d.prop) && !(dropSet.size && d.value.trim() === 'initial')) {
          list.push([d.prop, d.value]);
        } else if (childReadback && d.type === 'atrule' && d.name === 'container') {
          const nDecls = [];
          d.each((nd) => { if (nd.type === 'decl' && nd.prop.startsWith('--') && !dropSet.has(nd.prop)) nDecls.push([nd.prop, nd.value]); });
          if (nDecls.length) nestedContainers.push({ params: d.params, decls: nDecls });
        }
      });
      if (!list.length && !nestedContainers.length) return;
      const sels = r.selectors.map((s) => s.trim());
      if (sels.includes(cls)) {
        if (!chain.length) {
          decls.push(...list);
          if (paintCls && !list.some(([p]) => p === '--gamut--mx-c1')) paintBase.push(...list);
        } else {
          if (targetVariants) {
            const cIdx = chain.findIndex(([n, p]) => n === 'container' && /style\(\s*--gamut-target\s*:/.test(p));
            if (cIdx >= 0) {
              const tm = chain[cIdx][1].match(/style\(\s*--gamut-target\s*:\s*([a-z0-9-]+)\s*\)/i);
              if (tm) {
                const tk = tm[1].toLowerCase();
                const stripped = chain.filter((_, i) => i !== cIdx);
                (variantAt[tk] ??= []).push({ chain: stripped, decls: list });
              }
            }
          }
          atRules.push({ chain, decls: list });
        }
      } else if (childReadback && sels.some((s) => s.startsWith(`${cls} >`))) {
        const innerChain = chain.filter(([n, p]) => !(n === 'supports' && /\bnot\s*\(\s*color:\s*if\(/i.test(p)));
        if (!innerChain.length) {
          for (const [p, v] of list) if (outSet.has(p)) childBase.push([p, v]);
        } else if (list.length) {
          childAtRaw.push({ chain: innerChain, decls: list });
        }
        for (const nc of nestedContainers) {
          childAtRaw.push({ chain: [...innerChain, ['container', nc.params]], decls: nc.decls });
        }
      } else if (paintCls && !chain.length && sels.includes(paintCls)) {
        paintDecls.push(...list);
      } else if (variants && !chain.length) {
        for (const [vk, vSel] of Object.entries(variants)) {
          const targets = Array.isArray(vSel) ? vSel : [vSel];
          if (targets.some((ts) => sels.includes(ts))) (variantDecls[vk] ??= []).push(...list);
        }
      }
    });
    const childByOut = {};
    if (childReadback) {
      for (const o of allOuts) {
        const base = childBase.filter(([p]) => p === o);
        const usedVars = new Set([o]);
        for (const [, v] of base) for (const m of v.matchAll(/--gamut-[a-zA-Z0-9_-]+/g)) usedVars.add(m[0]);
        const at = childAtRaw
          .map((a) => ({ chain: a.chain, decls: a.decls.filter(([p]) => usedVars.has(p)) }))
          .filter((a) => a.decls.length);
        childByOut[o] = { childBase: base, childAt: at };
      }
    }
    const props = [];
    root.walkAtRules('property', (a) => {
      const n = a.params.trim();
      if (ambient.includes(n) || dropSet.has(n)) return;
      let text = a.toString();
      let mediaGamut = false;
      for (let p = a.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && (p.name === 'media' || p.name === 'supports')) {
          if (p.name === 'media' && /color-gamut/i.test(p.params)) mediaGamut = true;
          text = `@${p.name} ${p.params} { ${text} }`;
        }
      }
      props.push({ name: n, text, mediaGamut });
    });
    // If a childReadback part's Chrome if() branch delegates to a private @function (e.g. nibble readback),
    // drop that branch in zero-@function syntax.mjs output and run the universal @container readback in all 3 engines.
    const dropFnIf = childReadback && atRules.some((a) => a.decls.some(([, v]) => /--gamut--[\w-]+\(/.test(v)));
    const cleanAtRules = dropFnIf ? atRules.filter((a) => !a.decls.some(([, v]) => /--gamut--[\w-]+\(/.test(v))) : atRules;
    if (!decls.length && !cleanAtRules.length) throw new Error(`parts/${file}.css has no ${cls} rule`);
    return { decls, paintDecls: paintCls ? [...paintBase, ...paintDecls] : null, variantDecls, variantAt, atRules: cleanAtRules, childByOut, childAllEngines: dropFnIf, props };
  })(); } }; };

// Positional argument reader for gamutant's @function forms: specs are [prop, flag?] where flag is 'none' or 'gate'.
function positional(fnName, specs, minArgs = 1, extra = null) {
  const parsed = specs.map((s) => (Array.isArray(s) ? { prop: s[0], flag: s[1] } : { prop: s, flag: null }));
  return (args) => {
    const raw = args.trim() === '' ? [] : cut(args, ',');
    if (raw.length < minArgs || raw.length > parsed.length) {
      return { refuse: `${raw.length} arguments, ${fnName}() takes ${minArgs === parsed.length ? minArgs : `${minArgs} to ${parsed.length}`}` };
    }
    if (raw.some((t) => !t)) return { refuse: 'an empty argument' };
    const set = [];
    raw.forEach((v, i) => {
      const { prop, flag } = parsed[i];
      if (flag === 'none' && isOmitted(v)) return;
      if (flag === 'gate' && /^currentcolor$/i.test(v.trim())) { set.push([prop, 'transparent']); return; }
      set.push([prop, v]);
    });
    return extra ? extra(raw, set) : { set };
  };
}

function gamutScreenEdge(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-screen-edge() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-rel', items[1]]);
  if (isOmitted(items[2]) || items[2].trim().toLowerCase() === 'screen') return { set };
  const t = items[2].trim().toLowerCase();
  if (!FIT_TARGETS.has(t)) return { refuse: `"${items[2]}" is not a gamut target` };
  set.push(['--gamut-target', t]);
  return { set, targetVariant: t, hoistable: true };
}

function gamutColorInterpolate(args) {
  const items = cut(args, ',');
  if (items.length < 4 || items.length > 18) return { refuse: `${items.length} arguments, --gamut-color-interpolate() takes space, t, and 1 to 8 stop/position pairs` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const space = items[0], t = items[1], rest = items.slice(2);
  const count = Math.ceil(rest.length / 2);
  const set = [['--gamut-space', space], ['--gamut-t', t], ['--gamut-stops', String(count)]];
  for (let i = 0; i < count; i++) {
    set.push([`--gamut-${i + 1}`, rest[2 * i]]);
    if (!isOmitted(rest[2 * i + 1])) set.push([`--gamut-at-${i + 1}`, rest[2 * i + 1]]);
  }
  return { set };
}

function gamutHdrColor(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 5) return { refuse: `${items.length} arguments, --gamut-hdr-color() takes 1 to 5` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const names = ['--gamut-1', '--gamut-h1', '--gamut-2', '--gamut-h2', '--gamut-headroom'];
  const set = [];
  items.forEach((v, i) => { if (!isOmitted(v)) set.push([names[i], v]); });
  const hasRoom = !isOmitted(items[4]);
  if (!hasRoom) set.push(['--gamut-headroom', 'var(--gamut-headroom, 0)']);
  return { set, hoistable: hasRoom };
}

const CVD_TOKEN_MAP = { 'var(--gamut-protan)': 'protan', 'var(--gamut-deutan)': 'deutan', 'var(--gamut-tritan)': 'tritan' };
const WHITE_TOKEN_MAP = Object.fromEntries(Object.keys(WHITE_POINTS_XYZ).map((id) => [`var(--gamut-${id})`, id]));
const SURROUND_TOKEN_MAP = { 'var(--gamut-surround-average)': 'average', 'var(--gamut-surround-dim)': 'dim', 'var(--gamut-surround-dark)': 'dark' };
const SURROUND_NUM_TO_KEY = { 1: 'average', 0.9: 'dim', 0.8: 'dark' };
const normTok = (s) => s.trim().replace(/\s+/g, '').toLowerCase();

function gamutCvdSim(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-cvd-sim() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  let kind = 'deutan';
  if (!isOmitted(items[1])) {
    const raw = items[1].trim(), n = normTok(raw);
    if (CVD_TOKEN_MAP[n]) {
      kind = CVD_TOKEN_MAP[n];
      set.push(['--gamut-cvd', CVD_TOKENS[`--gamut-${kind}`]]);
    } else if (/^(?:color|rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|var)\(|^#/i.test(raw)) {
      kind = null;
      set.push(['--gamut-cvd', raw]);
    } else {
      return { refuse: `"${items[1]}" is not a CVD token (var(--gamut-deutan), var(--gamut-protan), var(--gamut-tritan)) or color` };
    }
  }
  if (!isOmitted(items[2])) set.push(['--gamut-severity', items[2]]);
  return { set, meta: { cvd: kind } };
}

function gamutAdapt(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-adapt() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const parseWp = (raw, defId) => {
    if (isOmitted(raw)) return { id: defId, css: null };
    const t = raw.trim(), n = normTok(t);
    if (WHITE_TOKEN_MAP[n]) return { id: WHITE_TOKEN_MAP[n], css: WHITE_POINT_TOKENS[`--gamut-${WHITE_TOKEN_MAP[n]}`] };
    if (/^(?:color|rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|var)\(|^#/i.test(t) || CSS4_NAMED[n]) return { id: null, css: t };
    return null;
  };
  const f = parseWp(items[1], 'd65');
  const t = parseWp(items[2], 'd50');
  if (!f) return { refuse: `"${items[1]}" is not a white-point token (var(--gamut-d65..d75)) or color` };
  if (!t) return { refuse: `"${items[2]}" is not a white-point token (var(--gamut-d65..d75)) or color` };
  if (f.css) set.push(['--gamut-from', f.css]);
  if (t.css) set.push(['--gamut-to', t.css]);
  return { set, meta: { from: f.id, to: t.id, fromCss: f.css, toCss: t.css } };
}

const DELTA_E_METRICS = { de2000: '--gamut-de2000', ok: '--gamut-deok', 76: '--gamut-de76' };
function gamutDeltaE(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 3) return { refuse: `${items.length} arguments, --gamut-delta-e() takes 2 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-de-a', items[0]], ['--gamut-de-b', items[1]]];
  if (isOmitted(items[2])) return { set, out: '--gamut-de2000' };
  const m = items[2].trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(DELTA_E_METRICS, m)) return { refuse: `"${items[2]}" is not a delta-e metric (de2000, ok, 76)` };
  return { set, out: DELTA_E_METRICS[m] };
}
const CONTRAST_METRICS = { wcag: '--gamut-wcag', apca: '--gamut-apca' };
function gamutContrastScore(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 3) return { refuse: `${items.length} arguments, --gamut-contrast-score() takes 2 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-fg', items[0]], ['--gamut-bg', items[1]]];
  if (isOmitted(items[2])) return { set, out: '--gamut-wcag' };
  const m = items[2].trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(CONTRAST_METRICS, m)) return { refuse: `"${items[2]}" is not a contrast-score metric (wcag, apca)` };
  return { set, out: CONTRAST_METRICS[m] };
}

const HDR_TONE_METHOD_SET = new Set(HDR_TONE_METHODS);
const HDR_TONE_TARGET_SET = new Set(HDR_TONE_TARGETS);
function gamutHdrTone(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 4) return { refuse: `${items.length} arguments, --gamut-hdr-tone() takes 1 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const method = isOmitted(items[1]) ? 'agx' : items[1].trim().toLowerCase();
  if (!HDR_TONE_METHOD_SET.has(method)) return { refuse: `"${items[1]}" is not an HDR tone method (${HDR_TONE_METHODS.join(', ')})` };
  const hasRoom = !isOmitted(items[2]);
  if (hasRoom) set.push(['--gamut-headroom', items[2]]);
  const target = isOmitted(items[3]) ? 'srgb' : items[3].trim().toLowerCase();
  if (!HDR_TONE_TARGET_SET.has(target)) return { refuse: `"${items[3]}" is not an HDR tone target (${HDR_TONE_TARGETS.join(', ')})` };
  return { set, variants: [`method-${method}`, `target-${target}`], meta: { method, target, hasRoom } };
}

const VC_WHITE_SET = new Set(Object.keys(ZCAM_WHITES));
function parseSurroundArg(raw, defKey = 'average') {
  if (isOmitted(raw)) return { key: defKey, css: null };
  const t = raw.trim(), n = normTok(t);
  if (SURROUND_TOKEN_MAP[n]) {
    const key = SURROUND_TOKEN_MAP[n];
    return { key, css: SURROUND_TOKENS[`--gamut-surround-${key}`] };
  }
  if (NUMBER.test(t)) {
    const num = parseFloat(t);
    return { key: SURROUND_NUM_TO_KEY[num] ?? null, css: t };
  }
  if (/^var\(/i.test(t)) return { key: null, css: t };
  return null;
}

function gamutZcam(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 7) return { refuse: `${items.length} arguments, --gamut-zcam() takes 1 to 7` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-zcam-dj', items[1]]);
  if (!isOmitted(items[2])) set.push(['--gamut-zcam-dc', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-zcam-dh', items[3]]);
  const sur = parseSurroundArg(items[4], 'average');
  if (!sur) return { refuse: `"${items[4]}" is not a ZCAM surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (sur.css) set.push(['--gamut-surround', sur.css]);
  if (!isOmitted(items[5])) set.push(['--gamut-hdr-la', items[5]]);
  const white = isOmitted(items[6]) ? 'd65' : items[6].trim().toLowerCase();
  if (!VC_WHITE_SET.has(white)) return { refuse: `"${items[6]}" is not a ZCAM white (d65, d50, a)` };
  return { set, variants: [`white-${white}`], meta: { surround: sur.key, white } };
}

function gamutCam16Vc(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 7) return { refuse: `${items.length} arguments, --gamut-cam16-vc() takes 1 to 7` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const sur = parseSurroundArg(items[4], 'average');
  if (!sur) return { refuse: `"${items[4]}" is not a CAM16 surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (sur.css) set.push(['--gamut-surround', sur.css]);
  const white = isOmitted(items[6]) ? 'd65' : items[6].trim().toLowerCase();
  if (!VC_WHITE_SET.has(white)) return { refuse: `"${items[6]}" is not a CAM16 white (d65, d50, a)` };
  const toSur = isOmitted(items[1]) ? { key: sur.key, css: null } : parseSurroundArg(items[1], sur.key);
  if (!toSur) return { refuse: `"${items[1]}" is not a CAM16 surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (toSur.css) set.push(['--gamut-to-surround', toSur.css]);
  if (!isOmitted(items[2])) set.push(['--gamut-to-la', items[2]]);
  const toWhite = isOmitted(items[3]) ? white : items[3].trim().toLowerCase();
  if (!VC_WHITE_SET.has(toWhite)) return { refuse: `"${items[3]}" is not a CAM16 white (d65, d50, a)` };
  if (!isOmitted(items[5])) set.push(['--gamut-hdr-la', items[5]]);
  return {
    set,
    variants: [`white-${white}`, `to-${toWhite}`],
    meta: { surround: sur.key, white, toSurround: toSur.key, toWhite },
  };
}

function gamutHctVc(args) {
  const raw = args.trim() === '' ? [] : cut(args, ',');
  if (raw.length > 6) return { refuse: `${raw.length} arguments, --gamut-hct-vc() takes 0 to 6` };
  if (raw.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [];
  if (!isOmitted(raw[0])) set.push(['--gamut-hct-h', raw[0]]);
  if (!isOmitted(raw[1])) set.push(['--gamut-hct-c', raw[1]]);
  if (!isOmitted(raw[2])) set.push(['--gamut-hct-t', raw[2]]);
  const sur = parseSurroundArg(raw[3], 'average');
  if (!sur) return { refuse: `"${raw[3]}" is not an HCT surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (sur.css) set.push(['--gamut-surround', sur.css]);
  if (!isOmitted(raw[4])) set.push(['--gamut-hdr-la', raw[4]]);
  const white = isOmitted(raw[5]) ? 'd65' : raw[5].trim().toLowerCase();
  if (!VC_WHITE_SET.has(white)) return { refuse: `"${raw[5]}" is not an HCT white (d65, d50, a)` };
  return { set, variants: [`white-${white}`], meta: { surround: sur.key, white } };
}

const PRESS_SET = new Set(Object.keys(PRESS_PROFILES));
function gamutSoftProof(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 6) return { refuse: `${items.length} arguments, --gamut-soft-proof() takes 1 to 6` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-gcr', items[1]]);
  if (!isOmitted(items[2])) set.push(['--gamut-tac', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-bpc', items[3]]);
  if (!isOmitted(items[4])) set.push(['--gamut-paper-sim', items[4]]);
  const press = isOmitted(items[5]) ? 'fogra39' : items[5].trim().toLowerCase();
  if (!PRESS_SET.has(press)) return { refuse: `"${items[5]}" is not a press profile (fogra39, uncoated, newsprint)` };
  return { set, variants: press === 'fogra39' ? ['fogra39'] : [press], meta: { press } };
}

const SPECTRAL_ILL_ALIAS = { ledb1: 'led-b1', hps: 'sodium-hps' };
const SPECTRAL_ILL_SET = new Set([...SPECTRAL_31_ILLUMINANT_IDS, 'ledb1', 'hps', 'kelvin', 'uv']);
function gamutSpectral31(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 5) return { refuse: `${items.length} arguments, --gamut-spectral-31() takes 1 to 5` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const rawIll = isOmitted(items[1]) ? 'd65' : items[1].trim().toLowerCase();
  if (!SPECTRAL_ILL_SET.has(rawIll)) return { refuse: `"${items[1]}" is not a spectral illuminant (${[...SPECTRAL_31_ILLUMINANT_IDS, 'kelvin', 'uv'].join(', ')})` };
  const illuminant = SPECTRAL_ILL_ALIAS[rawIll] ?? rawIll;
  if (!isOmitted(items[2])) set.push(['--gamut-metamer-1', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-metamer-2', items[3]]);
  if (!isOmitted(items[4])) set.push(['--gamut-metamer-3', items[4]]);
  return { set, variant: illuminant, hoistable: illuminant !== 'kelvin', meta: { illuminant } };
}

const hdr = part('hdr-color', '.gamut-hdr-color', '--gamut-out', colorHdr, { ambient: ['--gamut-headroom'], hoistable: false });
const mixPartSpec = (read) => part('color-mix', '.gamut-color-mix', '--gamut-out', read, { hoistable: true, paintCls: '.gamut-color-mix.gamut-mix-paint' });
const hdrToneVariants = {
  ...Object.fromEntries(HDR_TONE_METHODS.map((m) => [`method-${m}`, `.gamut-hdr-${m}`])),
  'target-srgb': '.gamut-hdr-target-srgb',
  'target-display-p3': '.gamut-hdr-target-p3',
  'target-rec2020': '.gamut-hdr-target-rec2020',
};
const vcSurroundWhiteVariants = {
  ...Object.fromEntries([...VC_WHITE_SET].map((w) => [`white-${w}`, `.gamut-white-${w}`])),
};
const vcFullVariants = {
  ...vcSurroundWhiteVariants,
  ...Object.fromEntries([...VC_WHITE_SET].map((w) => [`to-${w}`, `.gamut-to-${w}`])),
};
const softProofVariants = {
  fogra39: [],
  uncoated: '.gamut-soft-proof.gamut-press-uncoated',
  newsprint: '.gamut-soft-proof.gamut-press-newsprint',
};
const spectralVariants = {
  d65: '.gamut-illuminant-d65',
  a: '.gamut-illuminant-a',
  d50: '.gamut-illuminant-d50',
  fl2: '.gamut-illuminant-fl2',
  fl11: '.gamut-illuminant-fl11',
  'led-b1': '.gamut-illuminant-led-b1',
  'sodium-hps': '.gamut-illuminant-sodium-hps',
  kelvin: '.gamut-illuminant-kelvin',
  uv: '.gamut-illuminant-uv',
};

// Parse a REGISTRY fn.args array into a positional() reader automatically (respecting `none`, `gate`, and `: default`).
const ZERO_ARG_PARTS = new Set(['hct', 'okhsl', 'okhsv', 'device-cmyk', 'icc-cmyk', 'rec2100-pq', 'rec2100-hlg', 'rec2100-linear', 'jzazbz', 'jzczhz', 'ictcp', 'kelvin', 'hct-vc']);
const TWO_ARG_PARTS = new Set(['color-equal']);
function registryReader(entry) {
  const fnName = `--gamut-${entry.part}`;
  const minArgs = ZERO_ARG_PARTS.has(entry.part) ? 0 : TWO_ARG_PARTS.has(entry.part) ? 2 : 1;
  const specs = entry.fn.args.map((raw, i) => {
    const bare = raw.split(':')[0].trim();
    const [prop, flag] = bare.split(/\s+/);
    if (flag === 'gate' || flag === 'none') return [prop, flag];
    if (i >= minArgs) return [prop, 'none'];
    return prop;
  });
  return positional(fnName, specs, minArgs);
}

// Per-part behavioral overrides layered on top of REGISTRY metadata (custom parsers, modifier variants, ambient inputs).
const REGISTRY_OVERRIDES = {
  'screen-edge': { read: gamutScreenEdge, ambient: ['--gamut-target'], hoistable: false, targetVariants: true },
  'palette-step': { custom: { out: '--gamut-out', read: paletteStep, ambient: [], hoistable: true } },
  'color-equal': { hoistable: true, childReadback: true },
  'readable-text': { read: readableText, hoistable: true },
  'contrast-color': { hoistable: false },
  'color-mix': { custom: mixPartSpec(gamutColorMix) },
  'color-interpolate': { read: gamutColorInterpolate, hoistable: true },
  okhsl: { ambient: ['--gamut-target'], hoistable: false },
  'okhsl-from': { ambient: ['--gamut-target'], hoistable: false },
  okhsv: { ambient: ['--gamut-target'], hoistable: false },
  'hdr-color': { read: gamutHdrColor, hoistable: false },
  'hdr-tone': { read: gamutHdrTone, hoistable: true, variants: hdrToneVariants },
  zcam: { read: gamutZcam, hoistable: true, variants: vcSurroundWhiteVariants, dropIfOnVariant: true },
  'hk-match': { ambient: ['--gamut-surround', '--gamut-white', '--gamut-hdr-la'], hoistable: false },
  'cam16-vc': { read: gamutCam16Vc, hoistable: true, variants: vcFullVariants, dropIfOnVariant: true },
  'hct-vc': { read: gamutHctVc, hoistable: true, variants: vcSurroundWhiteVariants, dropIfOnVariant: true },
  'cam16-fit': { ambient: ['--gamut-target'], hoistable: false },
  'minde-3d': { ambient: ['--gamut-target'], hoistable: false },
  'ciede2000-fit': { ambient: ['--gamut-target'], hoistable: false },
  'cvd-sim': { read: gamutCvdSim, hoistable: true },
  adapt: { read: gamutAdapt, hoistable: true },
  'delta-e': { read: gamutDeltaE, hoistable: true, outs: ['--gamut-de2000', '--gamut-deok', '--gamut-de76'], childReadback: true },
  'contrast-score': { read: gamutContrastScore, ambient: ['--gamut-target'], hoistable: true, outs: ['--gamut-wcag', '--gamut-apca'], childReadback: true },
  'soft-proof': { read: gamutSoftProof, hoistable: true, variants: softProofVariants },
  'spectral-31': { read: gamutSpectral31, ambient: ['--gamut-kelvin'], hoistable: true, variants: spectralVariants },
};
export const CUSTOM_READER_PARTS = new Set(
  Object.entries(REGISTRY_OVERRIDES).filter(([, v]) => v.read || v.custom).map(([k]) => k).concat(['fit-screen', 'fit-gradient']),
);

// Build FUNCTIONS data-driven from REGISTRY (every fn part + fit-screen + fit-gradient + 5 CSS Color 5/6/HDR drafts).
export const FUNCTIONS = {
  'contrast-color': part('contrast-color', '.gamut-contrast-color', '--gamut-text', contrastColor, { hoistable: false }),
  'color-mix': mixPartSpec(colorMix),
  'device-cmyk': part('device-cmyk', '.gamut-device-cmyk', '--gamut-out', deviceCmyk, { hoistable: true }),
  'color-hdr': hdr, 'hdr-color': hdr,
  '--gamut-fit-screen': { out: '--gamut-out', read: fitScreen, ambient: [], hoistable: true },
  '--gamut-fit-gradient': { out: '--gamut-out', read: fitGradient, ambient: [], hoistable: true },
};
for (const entry of REGISTRY) {
  if (!entry.fn) continue;
  const ov = REGISTRY_OVERRIDES[entry.part] ?? {};
  const fnName = `--gamut-${entry.part}`;
  if (ov.custom) {
    FUNCTIONS[fnName] = ov.custom;
    continue;
  }
  FUNCTIONS[fnName] = part(
    entry.part,
    `.gamut-${entry.part}`,
    entry.fn.out ?? '--gamut-out',
    ov.read ?? registryReader(entry),
    {
      ambient: ov.ambient ?? [],
      hoistable: ov.hoistable ?? true,
      variants: ov.variants ?? null,
      targetVariants: ov.targetVariants ?? false,
      drop: ov.drop ?? entry.fn.drop ?? [],
      childReadback: ov.childReadback ?? false,
      outs: ov.outs ?? null,
      dropIfOnVariant: ov.dropIfOnVariant ?? false,
    },
  );
}
const IF_COND = IF_SUPPORTS.replace(/^@supports\s+/, '');
const CALL = new RegExp(`(?<![\\w-])(${Object.keys(FUNCTIONS).sort((a, b) => b.length - a.length).join('|')})\\(`, 'gi');
const named = (text, k, keep) => text.replace(/--gamut-[a-zA-Z0-9_-]+/g, (n) => (keep.includes(n) ? n : `${n}_${k}`));

const chainKey = (chain) => chain.map(([n, p]) => `${n}\0${p}`).join('\x01');

function allocPendingHoist(ctx, st, key) {
  const base = hashKey(key);
  let k = base, n = 2;
  while (ctx.usedHoistIds.has(k) || st.pendingIds.has(k)) k = `${base}_${n++}`;
  st.pendingIds.add(k);
  return k;
}

function ensureFitStop(ctx, d, st, input, target, method, hoist, fromGrad = false) {
  const normKey = `fit\0${normText(input)}\0${target}\0${method}`;
  if (hoist) {
    const hit = ctx.hoistFitMap.get(normKey) ?? st.pendingHoistFits.find((x) => x.key === normKey)?.k;
    if (hit) return { k: hit, reused: true };
    const k = allocPendingHoist(ctx, st, normKey);
    st.pendingHoistFits.push({ key: normKey, k, input, target, method, fromGrad, outVar: `--gamut-out_${k}` });
    st.pendingOuts.add(`--gamut-out_${k}`);
    return { k, reused: false };
  }
  const rKeys = ctx.localFitKeys.get(d.parent);
  const lHit = rKeys?.get(normKey) ?? st.pendingLocalFits.find((x) => x.key === normKey)?.k;
  if (lHit) return { k: lHit, reused: true };
  const k = `${ctx.scope}${++st.sid}`;
  st.pendingLocalFits.push({ key: normKey, k, input, target, method });
  st.add.push([`--gamut-out_${k}`, input]);
  return { k, reused: false };
}

function rewriteFitOrGradientCall(ctx, d, st, got, onRoot) {
  if (got.fit) {
    const { input, target, method } = got.fit;
    const hoist = onRoot || canHoist([input], d, ctx.hoistedOuts, st.pendingOuts);
    const res = ensureFitStop(ctx, d, st, input, target, method, hoist);
    if (res.reused) st.dDeduped++;
    return `var(--gamut-out_${res.k})`;
  }
  const { from: gFrom, to: gTo, hue, target, stops } = got.gradient;
  const hoist = onRoot || canHoist([gFrom, gTo], d, ctx.hoistedOuts, st.pendingOuts);
  if (hoist) {
    const gradKey = `grad\0${normText(gFrom)}\0${normText(gTo)}\0${hue}\0${target}`;
    const hit = ctx.hoistGradMap.get(gradKey) ?? st.pendingHoistGrads.find((x) => x.key === gradKey)?.ks;
    if (hit) {
      st.dDeduped++;
      return hit.map((k) => `var(--gamut-out_${k})`).join(', ');
    }
    const ks = stops.map((s) => ensureFitStop(ctx, d, st, s, target, 'grad', true, true).k);
    st.pendingHoistGrads.push({ key: gradKey, ks });
    return ks.map((k) => `var(--gamut-out_${k})`).join(', ');
  }
  const ks = stops.map((s) => ensureFitStop(ctx, d, st, s, target, 'grad', false, true).k);
  return ks.map((k) => `var(--gamut-out_${k})`).join(', ');
}

function rewritePaletteCall(ctx, d, st, got, onRoot) {
  const { color, scale, step, tone, yellow } = got.palette;
  const hasPos = step !== undefined || tone !== undefined;
  // Never hoist dynamic yellow tone-99 calls to :root because :root has no parent for the non-if() @container probe.
  const hoist = onRoot || (hasPos && yellow !== 'dynamic' && canHoist([color, scale, step, tone], d, ctx.hoistedOuts, st.pendingOuts));
  const normKey = `pal\0${normText(color)}\0${scale === undefined ? '' : normText(scale)}\0${step === undefined ? '' : normText(step)}\0${tone === undefined ? '' : normText(tone)}`;
  if (hoist) {
    const hit = ctx.hoistPalMap.get(normKey) ?? st.pendingHoistPals.find((x) => x.key === normKey)?.k;
    if (hit) { st.dDeduped++; return `var(--gamut-out_${hit})`; }
    const k = allocPendingHoist(ctx, st, normKey);
    st.pendingHoistPals.push({ key: normKey, k, color, scale, step, tone, yellow, outVar: `--gamut-out_${k}` });
    st.pendingOuts.add(`--gamut-out_${k}`);
    return `var(--gamut-out_${k})`;
  }
  const rKeys = ctx.localPalKeys.get(d.parent);
  const lHit = hasPos ? (rKeys?.get(normKey) ?? st.pendingLocalPals.find((x) => x.key === normKey)?.k) : null;
  if (lHit) { st.dDeduped++; return `var(--gamut-out_${lHit})`; }
  const k = `${ctx.scope}${++st.sid}`;
  st.pendingLocalPals.push({ key: normKey, k, color, scale, step, tone, yellow, hasPos });
  st.add.push([`--gamut-out_${k}`, color]);
  return `var(--gamut-out_${k})`;
}

function selectPartSlice(f, got) {
  const outProp = got.out ?? f.out;
  const otherOuts = new Set((f.outs ?? [outProp]).filter((o) => o !== outProp));
  const { decls: baseDecls, paintDecls, variantDecls, variantAt, atRules: rawAtRules, childByOut = {}, childAllEngines = false, props: rawReg } = f.text;
  const { childBase = [], childAt = [] } = childByOut[outProp] ?? {};
  let decls = got.variant === 'paint' && paintDecls ? paintDecls
    : got.variants?.length ? [...baseDecls, ...got.variants.flatMap((v) => variantDecls?.[v] ?? [])]
    : got.variant && variantDecls?.[got.variant] ? [...baseDecls, ...variantDecls[got.variant]] : baseDecls;
  if (otherOuts.size) decls = decls.filter(([p]) => !otherOuts.has(p));
  let atRules = otherOuts.size
    ? rawAtRules.map((a) => ({ chain: a.chain, decls: a.decls.filter(([p]) => !otherOuts.has(p)) })).filter((a) => a.decls.length)
    : rawAtRules;
  const hasExplicitVariant = (got.variant && got.variant !== 'paint' && (variantDecls?.[got.variant] !== undefined || got.variant === 'fogra39')) || Boolean(got.variants?.length);
  if (hasExplicitVariant) {
    // Explicit preset (e.g. --gamut-hdr-tone(c, aces), --gamut-zcam(..., dim, ..., d50), --gamut-soft-proof(..., uncoated)):
    // drop ambient @container queries (and Chrome inline if() VC switches when dropIfOnVariant is set).
    atRules = atRules.filter((a) => !a.chain.some(([n, p]) => n === 'container' || (f.dropIfOnVariant && n === 'supports' && /\bif\(/i.test(p))));
  } else if (got.targetVariant) {
    // Explicit target (e.g. --gamut-screen-edge(c, 0.8, display-p3)): drop @media/@container target switches and apply target's rules
    atRules = [
      ...atRules.filter((a) => !a.chain.some(([n, p]) => (n === 'media' && /color-gamut/i.test(p)) || (n === 'container' && /--gamut-target/i.test(p)))),
      ...(variantAt?.[got.targetVariant] ?? []),
    ];
  }
  // Collect custom properties actually referenced by this slice so multi-class parts emit zero dead @property rules.
  const used = new Set([outProp]);
  const scan = (s) => { for (const m of s.matchAll(/--gamut-[a-zA-Z0-9_-]+/g)) used.add(m[0]); };
  for (const [p, v] of decls) { used.add(p); scan(v); }
  for (const a of atRules) {
    for (const [, pr] of a.chain) scan(pr);
    for (const [p, v] of a.decls) { used.add(p); scan(v); }
  }
  for (const [p, v] of childBase) { used.add(p); scan(v); }
  for (const a of childAt) {
    for (const [, pr] of a.chain) scan(pr);
    for (const [p, v] of a.decls) { used.add(p); scan(v); }
  }
  const reg = rawReg
    .filter((entry) => !otherOuts.has(entry.name) && used.has(entry.name) && !(got.targetVariant && entry.mediaGamut))
    .map((entry) => entry.text);
  return { outProp, reg, decls, atRules, childBase, childAt, childAllEngines };
}

function rewriteGenericPartCall(ctx, d, st, name, f, got, onRoot, where) {
  const { outProp, reg, decls, atRules, childBase, childAt, childAllEngines } = selectPartSlice(f, got);
  const ambient = got.targetVariant ? f.ambient.filter((a) => a !== '--gamut-target') : f.ambient;
  const mapChain = (chain, k) => chain.map(([n, p]) => [n, n === 'container' ? named(p, k, ambient) : p]);
  const vTag = got.variants?.length ? got.variants.join(',') : got.variant ?? got.targetVariant ?? '';
  const partKind = vTag ? `${name}:${outProp}:${vTag}` : `${name}:${outProp}`;
  const normKey = `part\0${partKind}\0${got.set.map(([p, v]) => `${p}=${normText(v)}`).join('\0')}`;
  const blocksHoistByAmbient = (ctx.hasAmbientTarget && ambient.includes('--gamut-target'))
    || (ctx.hasAmbientHeadroom && ambient.includes('--gamut-headroom'));
  const allowHoist = (got.hoistable ?? f.hoistable) && !blocksHoistByAmbient;
  const hoist = allowHoist && (onRoot || canHoist(got.set.map(([, v]) => v), d, ctx.hoistedOuts, st.pendingOuts));
  if (hoist) {
    const hit = ctx.hoistPartMap.get(normKey) ?? st.pendingHoistParts.find((x) => x.key === normKey)?.k;
    if (hit) { st.dDeduped++; return { rep: `var(${outProp}_${hit})` }; }
    const k = allocPendingHoist(ctx, st, normKey);
    const outVar = `${outProp}_${k}`;
    const hDecls = [...got.set.map(([p, v]) => `${p}_${k}: ${v};`), ...decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`)];
    const hAt = atRules.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    const bDecls = childBase.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`);
    const bAt = childAt.map((a) => ({ chain: childAllEngines ? mapChain(a.chain, k) : [['supports', `not ${IF_COND}`], ...mapChain(a.chain, k)], decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    st.props.push(...reg.map((p) => named(p, k, ambient)));
    st.pendingHoistParts.push({ key: normKey, k, outVar, hDecls, hAt, bDecls, bAt, bAll: childAllEngines });
    st.pendingOuts.add(outVar);
    return { rep: `var(${outVar})` };
  }
  // Intra-rule local reuse: share one emitted computation across repeated identical calls in the same rule & declaration epoch.
  const localKey = `${ctx.ruleEpoch.get(d.parent) ?? 0}\0${normKey}`;
  const rKeys = ctx.localPartKeys.get(d.parent);
  const lHit = rKeys?.get(localKey) ?? st.pendingLocalParts.find((x) => x.key === localKey)?.outVar;
  if (lHit) { st.dDeduped++; return { rep: `var(${lHit})` }; }
  if (childBase.length || childAt.length) {
    const fullSel = resolveFullSelector(d.parent);
    if (fullSel.includes('&')) {
      return { refuse: `${where}: ${name}() with dynamic element-dependent arguments requires CSS if() or hoisting; use static inputs or the .gamut-${name.slice(8)} class with a child element for WebKit/Firefox` };
    }
    const k = `${ctx.scope}${++st.sid}`;
    const outVar = `${outProp}_${k}`;
    const pDecls = [...got.set.map(([p, v]) => `${p}_${k}: ${v};`), ...decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`)];
    const pAt = atRules.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    const cDecls = childBase.map(([p, v]) => [named(p, k, ambient), named(v, k, ambient)]);
    const cAt = childAt.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    st.add.push(...cDecls);
    if (cAt.length) st.pendingLocalAt.push(...cAt);
    st.pendingLocalParent.push({ parentSel: `:where(:has(> ${fullSel}))`, pDecls, pAt });
    st.pendingLocalParts.push({ key: localKey, outVar });
    st.props.push(...reg.map((p) => named(p, k, ambient)));
    return { rep: `var(${outVar})` };
  }
  const k = `${ctx.scope}${++st.sid}`;
  const outVar = `${outProp}_${k}`;
  st.add.push(...got.set.map(([p, v]) => [`${p}_${k}`, v]), ...decls.map(([p, v]) => [named(p, k, ambient), named(v, k, ambient)]));
  if (atRules.length) st.pendingLocalAt.push(...atRules.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) })));
  st.pendingLocalParts.push({ key: localKey, outVar });
  st.props.push(...reg.map((p) => named(p, k, ambient)));
  return { rep: `var(${outVar})` };
}

function commitDeclState(ctx, d, st) {
  for (const [prop, v] of st.add) d.before({ prop, value: v });
  for (const id of st.pendingIds) ctx.usedHoistIds.add(id);
  for (const h of st.pendingHoistFits) {
    ctx.hoistFitMap.set(h.key, h.k); ctx.hoistedOuts.add(h.outVar); ctx.hoistFitList.push(h);
    if (!h.fromGrad) ctx.hoisted++;
  }
  for (const g of st.pendingHoistGrads) { ctx.hoistGradMap.set(g.key, g.ks); ctx.hoisted++; }
  for (const h of st.pendingHoistPals) { ctx.hoistPalMap.set(h.key, h.k); ctx.hoistedOuts.add(h.outVar); ctx.hoistPalList.push(h); ctx.hoisted++; }
  const pushAt = (map, list) => {
    for (const a of list) {
      const ak = chainKey(a.chain);
      if (!map.has(ak)) map.set(ak, { chain: a.chain, decls: [] });
      map.get(ak).decls.push(...a.decls);
    }
  };
  for (const h of st.pendingHoistParts) {
    ctx.hoistPartMap.set(h.key, h.k); ctx.hoistedOuts.add(h.outVar); ctx.hoisted++;
    ctx.hoistPartDecls.push(...h.hDecls);
    pushAt(ctx.hoistPartAt, h.hAt);
    if (h.bDecls?.length) (h.bAll ? ctx.hoistBodyAllDecls : ctx.hoistBodyDecls).push(...h.bDecls);
    if (h.bAt?.length) pushAt(ctx.hoistBodyAt, h.bAt);
  }
  if (st.pendingLocalFits.length) {
    if (!ctx.localFit.has(d.parent)) { ctx.localFit.set(d.parent, []); ctx.localFitKeys.set(d.parent, new Map()); }
    for (const l of st.pendingLocalFits) { ctx.localFit.get(d.parent).push(l); ctx.localFitKeys.get(d.parent).set(l.key, l.k); }
  }
  if (st.pendingLocalPals.length) {
    if (!ctx.localPal.has(d.parent)) { ctx.localPal.set(d.parent, []); ctx.localPalKeys.set(d.parent, new Map()); }
    for (const l of st.pendingLocalPals) { ctx.localPal.get(d.parent).push(l); if (l.hasPos) ctx.localPalKeys.get(d.parent).set(l.key, l.k); }
  }
  if (st.pendingLocalParts.length) {
    if (!ctx.localPartKeys.has(d.parent)) ctx.localPartKeys.set(d.parent, new Map());
    for (const l of st.pendingLocalParts) ctx.localPartKeys.get(d.parent).set(l.key, l.outVar);
  }
  if (st.pendingLocalAt.length) {
    if (!ctx.localAt.has(d.parent)) ctx.localAt.set(d.parent, new Map());
    pushAt(ctx.localAt.get(d.parent), st.pendingLocalAt);
  }
  if (st.pendingLocalParent.length) {
    if (!ctx.localParent.has(d.parent)) ctx.localParent.set(d.parent, []);
    ctx.localParent.get(d.parent).push(...st.pendingLocalParent);
  }
  d.value = st.value; ctx.head.push(...st.props); ctx.slotId = st.sid; ctx.calls += st.dCalls; ctx.deduped += st.dDeduped;
  for (const [name, c] of Object.entries(st.count)) ctx.by[name] = (ctx.by[name] ?? 0) + c;
}

// --- Zero-Runtime Pure-JS Static Constant Folder (CSS Color 4/5/6, Kubelka-Munk, Okhsl/Okhsv, Material 3 HCT) ---
// Evaluates 100% static literal calls at compile time with ZERO node_modules and ZERO runtime CSS custom properties.
// Falls back seamlessly to the reactive pure-CSS emitter whenever ANY argument is dynamic (var(), currentColor,
// light-dark(), system color, relative unit, screen target, sibling-index palette, or translucent contrast-color bg).
const inv3 = ([[a, b, c], [d, e, f], [g, h, i]]) => {
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [C / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
};
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const linToSrgb = (v) => {
  const a = Math.abs(v);
  return Math.sign(v) * (a <= 0.0031308 ? 12.92 * a : 1.055 * (a ** (1 / 2.4)) - 0.055);
};
const M_SRGB_XYZ65 = inv3(M_XYZ65_SRGB);
const M_D65_D50 = inv3(M_D50_D65);
const M_XYZ_SPACE = {
  srgb: M_XYZ65_SRGB,
  'srgb-linear': M_XYZ65_SRGB,
  'display-p3': inv3(M_SPACE_XYZ['display-p3']),
  'display-p3-linear': inv3(M_SPACE_XYZ['display-p3']),
  'a98-rgb': inv3(M_SPACE_XYZ['a98-rgb']),
  rec2020: inv3(M_SPACE_XYZ.rec2020),
  'prophoto-rgb': inv3(M_SPACE_XYZ['prophoto-rgb']),
};
const M_XYZ65_LMS = [
  [0.8190224379967030, 0.3619062600528904, -0.1288737815209879],
  [0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
  [0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
];
const M_LMS_OKLAB = [
  [0.2104542683093140, 0.7936177747023054, -0.0040720430116193],
  [1.9779985324311684, -2.4285922420485799, 0.4505937096174110],
  [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const M_OKLAB_LMS = inv3(M_LMS_OKLAB);
const M_LMS_XYZ65 = inv3(M_XYZ65_LMS);
const D50_WP = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];

const REC2020_A = 1.09929682680944, REC2020_B = 0.018053968510807;
const TRANSFER = {
  srgb: { toLin: srgbToLin, fromLin: linToSrgb },
  'srgb-linear': { toLin: (v) => v, fromLin: (v) => v },
  'display-p3': { toLin: srgbToLin, fromLin: linToSrgb },
  'display-p3-linear': { toLin: (v) => v, fromLin: (v) => v },
  'a98-rgb': {
    toLin: (v) => Math.sign(v) * (Math.abs(v) ** (563 / 256)),
    fromLin: (v) => Math.sign(v) * (Math.abs(v) ** (256 / 563)),
  },
  rec2020: {
    toLin: (v) => { const a = Math.abs(v); return Math.sign(v) * (a < 4.5 * REC2020_B ? a / 4.5 : ((a + REC2020_A - 1) / REC2020_A) ** (1 / 0.45)); },
    fromLin: (v) => { const a = Math.abs(v); return Math.sign(v) * (a < REC2020_B ? 4.5 * a : REC2020_A * (a ** 0.45) - (REC2020_A - 1)); },
  },
  'prophoto-rgb': {
    toLin: (v) => { const a = Math.abs(v); return Math.sign(v) * (a <= 16 / 512 ? a / 16 : a ** 1.8); },
    fromLin: (v) => { const a = Math.abs(v); return Math.sign(v) * (a < 1 / 512 ? 16 * a : a ** (1 / 1.8)); },
  },
};

const xyz65ToOklab = (xyz) => mv3(M_LMS_OKLAB, mv3(M_XYZ65_LMS, xyz).map(Math.cbrt));
const oklabToXyz65 = (lab) => mv3(M_LMS_XYZ65, mv3(M_OKLAB_LMS, lab).map((x) => x * x * x));
const xyz65ToLab = (xyz) => {
  const d50 = mv3(M_D65_D50, xyz);
  const k = 24389 / 27, e = 216 / 24389;
  const f = d50.map((v, i) => { const r = v / D50_WP[i]; return r > e ? Math.cbrt(r) : (k * r + 16) / 116; });
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
};
const labToXyz65 = ([L, a, b]) => {
  const k = 24389 / 27, e = 216 / 24389;
  const f1 = (L + 16) / 116, f0 = a / 500 + f1, f2 = f1 - b / 200;
  const xr = f0 ** 3 > e ? f0 ** 3 : (116 * f0 - 16) / k;
  const yr = L > k * e ? ((L + 16) / 116) ** 3 : L / k;
  const zr = f2 ** 3 > e ? f2 ** 3 : (116 * f2 - 16) / k;
  return mv3(M_D50_D65, [xr * D50_WP[0], yr * D50_WP[1], zr * D50_WP[2]]);
};
const xyz65ToTarget = (xyz, target) => {
  const src = target === 'prophoto-rgb' ? mv3(M_D65_D50, xyz) : xyz;
  const lin = mv3(M_XYZ_SPACE[target], src);
  return lin.map(TRANSFER[target].fromLin);
};
const targetToXyz65 = (rgb, target) => {
  const lin = rgb.map(TRANSFER[target].toLin);
  if (target === 'srgb' || target === 'srgb-linear') return mv3(M_SRGB_XYZ65, lin);
  const xyz = mv3(M_SPACE_XYZ[target === 'display-p3-linear' ? 'display-p3' : target], lin);
  return target === 'prophoto-rgb' ? mv3(M_D50_D65, xyz) : xyz;
};
const srgbToHsl = ([r, g, b]) => {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
  if (d < 1e-7) return [0, 0, l * 100, true];
  const s = l === 0 || l === 1 ? 0 : (mx - l) / Math.min(l, 1 - l);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [((h * 60) % 360 + 360) % 360, s * 100, l * 100, s < 1e-6];
};
const hslToSrgb = ([h, sPct, lPct]) => {
  const s = sPct / 100, l = lPct / 100, a = s * Math.min(l, 1 - l);
  const f = (n) => { const k = (n + (((h % 360) + 360) % 360) / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)];
};
const srgbToHwb = ([r, g, b]) => {
  const [h, , , pwr] = srgbToHsl([r, g, b]);
  const w = Math.min(r, g, b) * 100, bl = (1 - Math.max(r, g, b)) * 100;
  return [h, w, bl, pwr || w + bl >= 100 - 1e-6];
};
const hwbToSrgb = ([h, wPct, bPct]) => {
  const w = wPct / 100, bl = bPct / 100;
  if (w + bl >= 1) { const g = w / (w + bl); return [g, g, g]; }
  const rgb = hslToSrgb([h, 100, 50]);
  return rgb.map((v) => v * (1 - w - bl) + w);
};

const fmtNum = (x) => {
  if (!Number.isFinite(x) || Math.abs(x) < 5e-7) return '0';
  return String(+x.toFixed(6));
};
const fmtColor = (space, coords, alpha = 1) => {
  if (!coords.every(Number.isFinite) || !Number.isFinite(alpha)) return null;
  const a = clamp01(alpha);
  const aStr = a >= 1 - 5e-7 ? '' : ` / ${fmtNum(a)}`;
  if (space === 'oklab' || space === 'oklch' || space === 'lab' || space === 'lch') {
    return `${space}(${coords.map(fmtNum).join(' ')}${aStr})`;
  }
  return `color(${space} ${coords.map(fmtNum).join(' ')}${aStr})`;
};

const HAS_DYNAMIC = /\b(?:var|calc|min|max|clamp|env|light-dark|color-mix|currentcolor)\b|\bfrom\s|--gamut-/i;
const parseStaticAlpha = (tok) => {
  if (tok === undefined) return { v: 1, none: false };
  const s = tok.trim().toLowerCase();
  if (s === 'none') return { v: 0, none: true };
  if (PERCENT.test(s)) return { v: clamp01(parseFloat(s) / 100), none: false };
  if (NUMBER.test(s)) return { v: clamp01(parseFloat(s)), none: false };
  return null;
};

function parseStaticColor(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s0 = raw.trim();
  if (!s0 || HAS_DYNAMIC.test(s0) || SCHEME_COLOR.test(s0) || REL_UNIT.test(s0)) return null;
  let s = s0.toLowerCase();
  if (s === 'transparent') return { space: 'srgb', coords: [0, 0, 0], alpha: 0, none: [false, false, false, false], xyz65: [0, 0, 0] };
  if (Object.prototype.hasOwnProperty.call(CSS4_NAMED, s)) s = `#${CSS4_NAMED[s]}`;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(s)) {
    const h = s.slice(1), sh = h.length <= 4;
    const g = (i) => parseInt(sh ? h[i] + h[i] : h.slice(2 * i, 2 * i + 2), 16) / 255;
    const coords = [g(0), g(1), g(2)];
    const alpha = h.length === 4 || h.length === 8 ? g(3) : 1;
    return { space: 'srgb', coords, alpha, none: [false, false, false, false], xyz65: targetToXyz65(coords, 'srgb') };
  }
  const fnM = /^([a-z]+)\((.*)\)$/.exec(s);
  if (!fnM) return null;
  const fn = fnM[1], inner = fnM[2].trim();
  const splitBodyAlpha = () => {
    const sl = cut(inner, '/');
    if (sl.length > 2) return null;
    const a = parseStaticAlpha(sl[1]);
    if (!a) return null;
    const parts = sl.length === 1 && cut(sl[0], ',').length > 1 ? cut(sl[0], ',') : cut(sl[0], ' ');
    return { parts, a };
  };
  if (fn === 'rgb' || fn === 'rgba') {
    const sp = splitBodyAlpha();
    if (!sp) return null;
    let parts = sp.parts, a = sp.a;
    if (parts.length === 4 && inner.includes(',')) { a = parseStaticAlpha(parts[3]); if (!a) return null; parts = parts.slice(0, 3); }
    if (parts.length !== 3) return null;
    const none = [false, false, false, a.none];
    const coords = parts.map((t, i) => {
      if (t === 'none') { none[i] = true; return 0; }
      return clamp01(t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t) / 255);
    });
    if (!coords.every(Number.isFinite)) return null;
    return { space: 'srgb', coords, alpha: a.v, none, xyz65: targetToXyz65(coords, 'srgb') };
  }
  if (fn === 'hsl' || fn === 'hsla') {
    const sp = splitBodyAlpha();
    if (!sp) return null;
    let parts = sp.parts, a = sp.a;
    if (parts.length === 4 && inner.includes(',')) { a = parseStaticAlpha(parts[3]); if (!a) return null; parts = parts.slice(0, 3); }
    if (parts.length !== 3) return null;
    const none = [parts[0] === 'none', parts[1] === 'none', parts[2] === 'none', a.none];
    const h = none[0] ? 0 : ((parseAngleDeg(parts[0]) % 360) + 360) % 360;
    const sat = none[1] ? 0 : clamp01(parseFloat(parts[1]) / 100) * 100;
    const lig = none[2] ? 0 : clamp01(parseFloat(parts[2]) / 100) * 100;
    if (![h, sat, lig].every(Number.isFinite)) return null;
    const rgb = hslToSrgb([h, sat, lig]);
    return { space: 'hsl', coords: [h, sat, lig], alpha: a.v, none, xyz65: targetToXyz65(rgb, 'srgb') };
  }
  if (fn === 'hwb') {
    const sp = splitBodyAlpha();
    if (!sp || sp.parts.length !== 3) return null;
    const parts = sp.parts, a = sp.a;
    const none = [parts[0] === 'none', parts[1] === 'none', parts[2] === 'none', a.none];
    const h = none[0] ? 0 : ((parseAngleDeg(parts[0]) % 360) + 360) % 360;
    const w = none[1] ? 0 : parseFloat(parts[1]);
    const bl = none[2] ? 0 : parseFloat(parts[2]);
    if (![h, w, bl].every(Number.isFinite)) return null;
    const rgb = hwbToSrgb([h, w, bl]);
    return { space: 'hwb', coords: [h, w, bl], alpha: a.v, none, xyz65: targetToXyz65(rgb, 'srgb') };
  }
  if (fn === 'oklab' || fn === 'oklch') {
    const sp = splitBodyAlpha();
    if (!sp || sp.parts.length !== 3) return null;
    const parts = sp.parts, a = sp.a;
    const none = [parts[0] === 'none', parts[1] === 'none', parts[2] === 'none', a.none];
    const L = none[0] ? 0 : clamp01(parseLabVal(parts[0], 0.01));
    if (fn === 'oklab') {
      const ca = none[1] ? 0 : parseLabVal(parts[1], 0.004);
      const cb = none[2] ? 0 : parseLabVal(parts[2], 0.004);
      if (![L, ca, cb].every(Number.isFinite)) return null;
      return { space: 'oklab', coords: [L, ca, cb], alpha: a.v, none, xyz65: oklabToXyz65([L, ca, cb]) };
    }
    const C = none[1] ? 0 : Math.max(0, parseLabVal(parts[1], 0.004));
    const H = none[2] ? 0 : ((parseAngleDeg(parts[2]) % 360) + 360) % 360;
    if (![L, C, H].every(Number.isFinite)) return null;
    const rad = (H * Math.PI) / 180;
    return { space: 'oklch', coords: [L, C, H], alpha: a.v, none, xyz65: oklabToXyz65([L, C * Math.cos(rad), C * Math.sin(rad)]) };
  }
  if (fn === 'lab' || fn === 'lch') {
    const sp = splitBodyAlpha();
    if (!sp || sp.parts.length !== 3) return null;
    const parts = sp.parts, a = sp.a;
    const none = [parts[0] === 'none', parts[1] === 'none', parts[2] === 'none', a.none];
    const L = none[0] ? 0 : Math.max(0, Math.min(100, parseFloat(parts[0])));
    if (fn === 'lab') {
      const ca = none[1] ? 0 : parseLabVal(parts[1], 1.25);
      const cb = none[2] ? 0 : parseLabVal(parts[2], 1.25);
      if (![L, ca, cb].every(Number.isFinite)) return null;
      return { space: 'lab', coords: [L, ca, cb], alpha: a.v, none, xyz65: labToXyz65([L, ca, cb]) };
    }
    const C = none[1] ? 0 : Math.max(0, parseLabVal(parts[1], 1.5));
    const H = none[2] ? 0 : ((parseAngleDeg(parts[2]) % 360) + 360) % 360;
    if (![L, C, H].every(Number.isFinite)) return null;
    const rad = (H * Math.PI) / 180;
    return { space: 'lch', coords: [L, C, H], alpha: a.v, none, xyz65: labToXyz65([L, C * Math.cos(rad), C * Math.sin(rad)]) };
  }
  if (fn === 'color') {
    const sp = splitBodyAlpha();
    if (!sp || sp.parts.length !== 4) return null;
    const space = sp.parts[0], chRaw = sp.parts.slice(1), a = sp.a;
    if (!(space in COLOR_FN_TO_SRGB_LIN)) return null;
    const none = [false, false, false, a.none];
    const coords = chRaw.map((t, i) => {
      if (t === 'none') { none[i] = true; return 0; }
      return t.endsWith('%') ? parseFloat(t) / 100 : parseFloat(t);
    });
    if (!coords.every(Number.isFinite)) return null;
    const xyz65 = space === 'xyz' || space === 'xyz-d65' ? coords
      : space === 'xyz-d50' ? mv3(M_D50_D65, coords)
      : targetToXyz65(coords, space);
    return { space: space === 'xyz' ? 'xyz-d65' : space, coords, alpha: a.v, none, xyz65 };
  }
  return null;
}

function colorToSpace(col, space) {
  const s = space === 'xyz' ? 'xyz-d65' : space;
  const xyz = col.xyz65;
  const same = col.space === s;
  const n = same ? [...col.none] : [false, false, false, col.none[3]];
  if (same) {
    const c = [...col.coords];
    if ((s === 'oklch' || s === 'lch') && c[1] < 1e-6) n[2] = true;
    if (s === 'hsl' && (c[1] < 1e-6 || c[2] <= 0 || c[2] >= 100)) n[0] = true;
    if (s === 'hwb' && c[1] + c[2] >= 100 - 1e-6) n[0] = true;
    return { coords: c, alpha: col.alpha, none: n };
  }
  if (s === 'xyz-d65') return { coords: [...xyz], alpha: col.alpha, none: n };
  if (s === 'xyz-d50') return { coords: mv3(M_D65_D50, xyz), alpha: col.alpha, none: n };
  if (s === 'oklab') return { coords: xyz65ToOklab(xyz), alpha: col.alpha, none: n };
  if (s === 'oklch') {
    const [L, a, b] = xyz65ToOklab(xyz), C = Math.hypot(a, b);
    const pwr = C < 1e-6;
    return { coords: [L, C, pwr ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360], alpha: col.alpha, none: [false, false, pwr, n[3]] };
  }
  if (s === 'lab') return { coords: xyz65ToLab(xyz), alpha: col.alpha, none: n };
  if (s === 'lch') {
    const [L, a, b] = xyz65ToLab(xyz), C = Math.hypot(a, b);
    const pwr = C < 1e-6;
    return { coords: [L, C, pwr ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360], alpha: col.alpha, none: [false, false, pwr, n[3]] };
  }
  if (s === 'hsl') {
    const [h, sat, lig, pwr] = srgbToHsl(xyz65ToTarget(xyz, 'srgb'));
    return { coords: [h, sat, lig], alpha: col.alpha, none: [pwr, false, false, n[3]] };
  }
  if (s === 'hwb') {
    const [h, w, bl, pwr] = srgbToHwb(xyz65ToTarget(xyz, 'srgb'));
    return { coords: [h, w, bl], alpha: col.alpha, none: [pwr, false, false, n[3]] };
  }
  return { coords: xyz65ToTarget(xyz, s), alpha: col.alpha, none: n };
}

function spaceToXyz65(space, coords) {
  const s = space === 'xyz' ? 'xyz-d65' : space;
  if (s === 'xyz-d65') return coords;
  if (s === 'xyz-d50') return mv3(M_D50_D65, coords);
  if (s === 'oklab') return oklabToXyz65(coords);
  if (s === 'oklch') { const r = (coords[2] * Math.PI) / 180; return oklabToXyz65([coords[0], coords[1] * Math.cos(r), coords[1] * Math.sin(r)]); }
  if (s === 'lab') return labToXyz65(coords);
  if (s === 'lch') { const r = (coords[2] * Math.PI) / 180; return labToXyz65([coords[0], coords[1] * Math.cos(r), coords[1] * Math.sin(r)]); }
  if (s === 'hsl') return targetToXyz65(hslToSrgb(coords), 'srgb');
  if (s === 'hwb') return targetToXyz65(hwbToSrgb(coords), 'srgb');
  return targetToXyz65(coords, s);
}

// Exact CSS Color 4 §14.2.1 OKLCh binary-search gamut mapping into target (`srgb | display-p3 | rec2020 | a98-rgb | prophoto-rgb`).
function staticFitGamut(xyz65, alpha, target) {
  const rawRgb = xyz65ToTarget(xyz65, target);
  if (rawRgb.every((v) => v >= -1e-6 && v <= 1 + 1e-6)) {
    return fmtColor(target, rawRgb.map(clamp01), alpha);
  }
  const [L, a, b] = xyz65ToOklab(xyz65);
  if (L >= 1) return fmtColor(target, [1, 1, 1], alpha);
  if (L <= 0) return fmtColor(target, [0, 0, 0], alpha);
  const C = Math.hypot(a, b);
  if (C < 1e-7) return fmtColor(target, xyz65ToTarget(oklabToXyz65([L, 0, 0]), target).map(clamp01), alpha);
  const ua = a / C, ub = b / C;
  const clipAt = (cVal) => {
    const pXyz = oklabToXyz65([L, cVal * ua, cVal * ub]);
    const rgb = xyz65ToTarget(pXyz, target);
    const inG = rgb.every((v) => v >= 0 && v <= 1);
    const cl = rgb.map(clamp01);
    const back = xyz65ToOklab(targetToXyz65(cl, target));
    const dE = Math.hypot(back[0] - L, back[1] - cVal * ua, back[2] - cVal * ub);
    return { inG, cl, dE };
  };
  const JND = 0.02, EPS = 0.0001;
  let lo = 0, hi = C, loIn = true, clipped = clipAt(C).cl;
  while (hi - lo > EPS) {
    const mid = (lo + hi) / 2;
    const res = clipAt(mid);
    if (loIn && res.inG) { lo = mid; continue; }
    if (res.dE < JND) {
      if (JND - res.dE < EPS) { clipped = res.cl; break; }
      loIn = false; lo = mid; clipped = res.cl;
    } else {
      hi = mid;
    }
  }
  return fmtColor(target, clipped, alpha);
}

// Exact CSS Color 4 §12.4 polar hue interpolation + premultiplied pairwise mix
const POLAR_HUE_IDX = { oklch: 2, lch: 2, hsl: 0, hwb: 0 };
function interpHue(h1, h2, method, t) {
  let a = ((h1 % 360) + 360) % 360, b = ((h2 % 360) + 360) % 360;
  if (method === 'shorter') { if (b - a > 180) a += 360; else if (b - a < -180) b += 360; }
  else if (method === 'longer') { if (b - a > 0 && b - a < 180) a += 360; else if (b - a > -180 && b - a <= 0) b += 360; }
  else if (method === 'increasing') { if (b < a) b += 360; }
  else if (method === 'decreasing') { if (a < b) a += 360; }
  return (((a + t * (b - a)) % 360) + 360) % 360;
}
function mixTwoInSpace(c1, c2, t2, space, hueMethod = 'shorter') {
  const t1 = 1 - t2;
  const n1 = c1.none, n2 = c2.none;
  const a1 = n1[3] ? (n2[3] ? 1 : c2.alpha) : c1.alpha;
  const a2 = n2[3] ? (n1[3] ? 1 : c1.alpha) : c2.alpha;
  const aOut = t1 * a1 + t2 * a2;
  const hIdx = POLAR_HUE_IDX[space] ?? -1;
  const out = [0, 0, 0], outNone = [false, false, false, n1[3] && n2[3]];
  for (let i = 0; i < 3; i++) {
    if (n1[i] && n2[i]) { out[i] = 0; outNone[i] = true; continue; }
    const v1 = n1[i] ? c2.coords[i] : c1.coords[i];
    const v2 = n2[i] ? c1.coords[i] : c2.coords[i];
    if (i === hIdx) {
      out[i] = interpHue(v1, v2, hueMethod, t2);
    } else if (aOut > 1e-12) {
      out[i] = (t1 * a1 * v1 + t2 * a2 * v2) / aOut;
    } else {
      out[i] = t1 * v1 + t2 * v2;
    }
  }
  return { coords: out, alpha: aOut, none: outNone };
}

function staticFitGradient(fromStr, toStr, hue, target) {
  const cA = parseStaticColor(fromStr), cB = parseStaticColor(toStr);
  if (!cA || !cB) return null;
  const a = colorToSpace(cA, 'oklch'), b = colorToSpace(cB, 'oklch');
  // Fill missing/powerless hue from the other end (CSS Color 4 §12.4)
  if (a.none[2] && !b.none[2]) { a.coords[2] = b.coords[2]; a.none[2] = false; }
  if (b.none[2] && !a.none[2]) { b.coords[2] = a.coords[2]; b.none[2] = false; }
  const stops = [];
  for (let k = 0; k < 9; k++) {
    const m = mixTwoInSpace(a, b, k / 8, 'oklch', hue);
    stops.push(staticFitGamut(spaceToXyz65('oklch', m.coords), m.alpha, target));
  }
  return stops.join(', ');
}

// Exact Kubelka-Munk 18-wavelength paint mix (matching modules/mix.mjs paintIr() & src/paint.json)
const PAINT_B = (() => {
  const { A } = PAINT_DATA;
  return [
    A[0].map((v, q) => v + A[4][q] + A[5][q] + A[6][q]),
    A[1].map((v, q) => v - A[5][q] - A[6][q]),
    A[2].map((v, q) => v - A[4][q] - A[6][q]),
    A[3].map((v, q) => v - A[4][q] - A[5][q]),
    A[4], A[5], A[6],
  ];
})();
function staticPaintMix(items) {
  const { W } = PAINT_DATA, S = PAINT_B[0].length;
  const parsed = items.map(([cStr, p]) => [parseStaticColor(cStr), p]);
  if (parsed.some(([c]) => !c)) return null;
  const n = parsed.length;
  let sumGiven = 0, omitted = 0;
  for (const [, p] of parsed) { if (p === undefined) omitted++; else sumGiven += p; }
  const eachOmit = omitted ? Math.max(0, 100 - sumGiven) / omitted : 0;
  const rawP = parsed.map(([, p]) => (p === undefined ? eachOmit : p));
  const total = rawP.reduce((s, v) => s + v, 0);
  if (total <= 0) return null;
  const normP = total > 100 ? rawP.map((p) => (p * 100) / total) : rawP;
  const alphaMult = Math.min(100, total) / 100;
  const ksNum = new Array(S).fill(0);
  let cSum = 0;
  for (let i = 0; i < n; i++) {
    const [r, g, b] = mv3(M_XYZ65_SRGB, parsed[i][0].xyz65);
    const y = Math.max(1e-16, 0.212639 * r + 0.715169 * g + 0.0721923 * b);
    const conc = y * normP[i] * normP[i] * 1e-4;
    cSum += conc;
    const mn = Math.min(r, g, b), mgb = Math.min(g, b), mrb = Math.min(r, b), mrg = Math.min(r, g);
    for (let q = 0; q < S; q++) {
      const rq = Math.max(1e-16, mn * PAINT_B[0][q] + mgb * PAINT_B[1][q] + mrb * PAINT_B[2][q] + mrg * PAINT_B[3][q] + r * PAINT_B[4][q] + g * PAINT_B[5][q] + b * PAINT_B[6][q]);
      ksNum[q] += conc * ((1 - rq) * (1 - rq)) / (2 * rq);
    }
  }
  const outLin = [0, 0, 0];
  for (let q = 0; q < S; q++) {
    const num = ksNum[q], d = cSum;
    const rq = d / Math.max(1e-30, d + num + Math.sqrt(num * (num + 2 * d)));
    outLin[0] += W[0][q] * rq; outLin[1] += W[1][q] * rq; outLin[2] += W[2][q] * rq;
  }
  return fmtColor('srgb-linear', outLin, alphaMult);
}

const LIGHT_SPACES = new Set(['srgb', 'srgb-linear', 'display-p3', 'display-p3-linear', 'a98-rgb', 'prophoto-rgb', 'rec2020', 'xyz', 'xyz-d65', 'xyz-d50', 'lab', 'lch', 'oklab', 'oklch', 'hsl', 'hwb']);
function staticLightMix(spaceStr, items) {
  const words = (spaceStr ? spaceStr.trim().toLowerCase() : 'oklab').split(/\s+/);
  const space = words[0] === 'xyz' ? 'xyz-d65' : words[0];
  if (!LIGHT_SPACES.has(space)) return null;
  let hue = 'shorter';
  if (words.length > 1) {
    if (words[words.length - 1] !== 'hue' || words.length !== 3 || !GRAD_HUES.has(words[1])) return null;
    hue = words[1];
  }
  const parsed = items.map(([cStr, p]) => [parseStaticColor(cStr), p]);
  if (parsed.some(([c]) => !c)) return null;
  let sumGiven = 0, omitted = 0;
  for (const [, p] of parsed) { if (p === undefined) omitted++; else sumGiven += p; }
  const eachOmit = omitted ? Math.max(0, 100 - sumGiven) / omitted : 0;
  const rawP = parsed.map(([, p]) => (p === undefined ? eachOmit : p));
  const total = rawP.reduce((s, v) => s + v, 0);
  if (total <= 0) return null;
  const alphaMult = Math.min(1, total / 100);
  const weights = rawP.map((p) => p / total);
  // Pairwise mix down the list matching .gamut-color-mix (CSS Color 5 §3)
  let acc = null, accW = 0;
  for (let i = 0; i < parsed.length; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const sp = colorToSpace(parsed[i][0], space);
    if (!acc) { acc = sp; accW = w; continue; }
    acc = mixTwoInSpace(acc, sp, w / (accW + w), space, hue);
    accW += w;
  }
  if (!acc) return null;
  const finalAlpha = acc.alpha * alphaMult;
  if (space === 'hsl') return fmtColor('srgb', hslToSrgb(acc.coords), finalAlpha);
  if (space === 'hwb') return fmtColor('srgb', hwbToSrgb(acc.coords), finalAlpha);
  return fmtColor(space, acc.coords, finalAlpha);
}

// Exact WCAG 2.1 luminance + readable-text & contrast-color evaluators (zero node_modules)
const Y_COEFFS = M_SRGB_XYZ65[1];
const relLumLin = (lin) => Math.max(0, Y_COEFFS[0] * lin[0] + Y_COEFFS[1] * lin[1] + Y_COEFFS[2] * lin[2]);
const wcagRatio = (y1, y2) => (Math.max(y1, y2) + 0.05) / (Math.min(y1, y2) + 0.05);
const srgbOver = (top, topA, under) => [0, 1, 2].map((i) => topA * top[i] + (1 - topA) * under[i]);

function staticContrastColor(bgStr, ratioVal, tryStrs) {
  const bg = parseStaticColor(bgStr);
  if (!bg || bg.alpha < 1 - 1e-6) return null; // translucent bg depends on runtime Canvas
  let target = null;
  if (ratioVal !== undefined && ratioVal !== null) {
    if (!NUMBER.test(String(ratioVal))) return null;
    target = parseFloat(ratioVal);
    if (!(target > 0)) target = null;
  }
  const bgSrgb = xyz65ToTarget(bg.xyz65, 'srgb');
  const Yb = relLumLin(bgSrgb.map(srgbToLin));
  const list = tryStrs.length ? tryStrs : ['white', 'black'];
  const parsedTries = list.map((s) => [s, parseStaticColor(s)]);
  if (parsedTries.some(([, c]) => !c)) return null;
  const score = (c) => {
    const rgb = xyz65ToTarget(c.xyz65, 'srgb');
    return wcagRatio(Yb, relLumLin(srgbOver(rgb, c.alpha, bgSrgb).map(srgbToLin)));
  };
  if (target !== null) {
    const white = parseStaticColor('white'), black = parseStaticColor('black');
    for (const [s, c] of [...parsedTries, ['white', white], ['black', black]]) {
      if (score(c) >= target) return s.trim();
    }
    return score(white) >= score(black) ? 'white' : 'black';
  }
  let bestS = parsedTries[0][0], bestR = score(parsedTries[0][1]);
  for (let i = 1; i < parsedTries.length; i++) {
    const r = score(parsedTries[i][1]);
    if (r > bestR) { bestR = r; bestS = parsedTries[i][0]; }
  }
  return bestS.trim();
}

function staticReadableText(bgStr, ratioStr, fromStr, toStr) {
  const bg = parseStaticColor(bgStr);
  if (!bg || bg.alpha < 1 - 1e-6) return null;
  const R = ratioStr === undefined ? 4.5 : NUMBER.test(ratioStr) ? Math.max(1, parseFloat(ratioStr)) : NaN;
  if (!Number.isFinite(R)) return null;
  const fromC = fromStr === undefined ? bg : parseStaticColor(fromStr);
  if (!fromC || fromC.alpha < 1 - 1e-6) return null;
  const toC = toStr === undefined ? null : parseStaticColor(toStr);
  if (toStr !== undefined && (!toC || toC.alpha < 1 - 1e-6)) return null;
  // Quantize to 8-bit sRGB channels matching .gamut-readable-text (modules/contrast.mjs)
  const q8 = (col) => xyz65ToTarget(col.xyz65, 'srgb').map((v) => Math.round(clamp01(v) * 255));
  const lin8 = (b) => b.map((v) => srgbToLin(v / 255));
  const bg8 = q8(bg), s8 = q8(fromC);
  const Yb = relLumLin(lin8(bg8)), Ys = relLumLin(lin8(s8));
  const reaches = (Y) => wcagRatio(Y, Yb) >= R;
  if (reaches(Ys)) return fmtColor('srgb', s8.map((v) => v / 255));
  let e8;
  if (toC) {
    e8 = q8(toC);
  } else {
    const up = R * (Yb + 0.05) - 0.05 <= 1, down = (Yb + 0.05) / R - 0.05 >= 0;
    e8 = up && down && Ys !== Yb ? (Ys > Yb ? [255, 255, 255] : [0, 0, 0]) : (Yb < 0.179129 ? [255, 255, 255] : [0, 0, 0]);
  }
  const ls = lin8(s8), le = lin8(e8), Ye = relLumLin(le);
  if (!reaches(Ye)) {
    const win = wcagRatio(Ye, Yb) > wcagRatio(Ys, Yb) ? e8 : s8;
    return fmtColor('srgb', win.map((v) => v / 255));
  }
  let lo = 0, hi = 1;
  for (let k = 0; k < 60; k++) {
    const m = (lo + hi) / 2;
    if (reaches(relLumLin(ls.map((v, i) => v + m * (le[i] - v))))) hi = m; else lo = m;
  }
  if (hi === 1) return fmtColor('srgb', e8.map((v) => v / 255));
  const upward = Ye > Ys;
  const out8 = ls.map((v, i) => {
    const enc = linToSrgb(v + hi * (le[i] - v)) * 255;
    return clamp01((upward ? Math.ceil(enc - 1e-9) : Math.floor(enc + 1e-9)) / 255);
  });
  return fmtColor('srgb', out8);
}

// Exact Ottosson Okhsl / Okhsv in sRGB (matching modules/spaces.mjs & test/ref/okhsl.mjs)
const OK_K1 = 0.206, OK_K2 = 0.03, OK_K3 = (1 + OK_K1) / (1 + OK_K2);
const okToeInv = (x) => (x * x + OK_K1 * x) / (OK_K3 * (x + OK_K2));
const OK_RGB = [[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.7076147010]];
const OK_RT = [[-1.88170328, -0.80936493], [1.81444104, -1.19445276]];
const OK_K = [
  [1.19086277, 1.76576728, 0.59662641, 0.75515197, 0.56771245],
  [0.73956515, -0.45954404, 0.08285427, 0.12541070, 0.14503204],
  [1.35733652, -0.00915799, -1.15130210, -0.50559606, 0.00692167],
];
const okLabToLinSrgb = (L, a, b) => {
  const c = [L + 0.3963377774 * a + 0.2158037573 * b, L - 0.1055613458 * a - 0.0638541728 * b, L - 0.0894841775 * a - 1.2914855480 * b].map((x) => x * x * x);
  return OK_RGB.map((w) => w[0] * c[0] + w[1] * c[1] + w[2] * c[2]);
};
function okCusp(a, b) {
  const Rt = OK_RT[0][0] * a + OK_RT[0][1] * b, Gt = OK_RT[1][0] * a + OK_RT[1][1] * b;
  const idx = Rt > 1 ? 0 : Gt > 1 ? 1 : 2;
  const k = OK_K[idx], w = OK_RGB[idx];
  const S0 = k[0] + k[1] * a + k[2] * b + k[3] * a * a + k[4] * a * b;
  const kl = 0.3963377774 * a + 0.2158037573 * b, km = -0.1055613458 * a - 0.0638541728 * b, ks = -0.0894841775 * a - 1.2914855480 * b;
  const l_ = 1 + S0 * kl, m_ = 1 + S0 * km, s_ = 1 + S0 * ks;
  const f = w[0] * l_ ** 3 + w[1] * m_ ** 3 + w[2] * s_ ** 3;
  const f1 = w[0] * 3 * kl * l_ * l_ + w[1] * 3 * km * m_ * m_ + w[2] * 3 * ks * s_ * s_;
  const f2 = w[0] * 6 * kl * kl * l_ + w[1] * 6 * km * km * m_ + w[2] * 6 * ks * ks * s_;
  const S = S0 - (f * f1) / (f1 * f1 - 0.5 * f * f2);
  const rgb = okLabToLinSrgb(1, S * a, S * b);
  const L = Math.cbrt(1 / Math.max(...rgb));
  return [L, L * S];
}
function staticOkhsl(hDeg, s, l) {
  if (l >= 1) return fmtColor('srgb', [1, 1, 1]);
  if (l <= 0) return fmtColor('srgb', [0, 0, 0]);
  const a = Math.cos((hDeg * Math.PI) / 180), b = Math.sin((hDeg * Math.PI) / 180), L = okToeInv(clamp01(l));
  const [Lc, Cc] = okCusp(a, b);
  let Cmax;
  if (-(Lc - L) <= 0) Cmax = (Cc * L) / Lc;
  else {
    const t = (Cc * (L - 1)) / (Lc - 1);
    const kl = 0.3963377774 * a + 0.2158037573 * b, km = -0.1055613458 * a - 0.0638541728 * b, ks = -0.0894841775 * a - 1.2914855480 * b;
    const [l_, m_, s_] = [L + t * kl, L + t * km, L + t * ks], c = [l_ ** 3, m_ ** 3, s_ ** 3];
    const d1 = [3 * kl * l_ * l_, 3 * km * m_ * m_, 3 * ks * s_ * s_], d2 = [6 * kl * kl * l_, 6 * km * km * m_, 6 * ks * ks * s_];
    const steps = OK_RGB.map((w) => {
      const r = w[0] * c[0] + w[1] * c[1] + w[2] * c[2] - 1, r1 = w[0] * d1[0] + w[1] * d1[1] + w[2] * d1[2], r2 = w[0] * d2[0] + w[1] * d2[1] + w[2] * d2[2];
      const u = r1 / (r1 * r1 - 0.5 * r * r2); return u >= 0 ? -r * u : Number.MAX_VALUE;
    });
    Cmax = t + Math.min(...steps);
  }
  const Smax = Cc / Lc, Tmax = Cc / (1 - Lc), k = Cmax / Math.min(L * Smax, (1 - L) * Tmax);
  const Sm = 0.11516993 + 1 / (7.44778970 + 4.15901240 * b + a * (-2.19557347 + 1.75198401 * b + a * (-2.13704948 - 10.02301043 * b + a * (-4.24894561 + 5.38770819 * b + 4.69891013 * a))));
  const Tm = 0.11239642 + 1 / (1.61320320 - 0.68124379 * b + a * (0.40370612 + 0.90148123 * b + a * (-0.27087943 + 0.61223990 * b + a * (0.00299215 - 0.45399568 * b - 0.14661872 * a))));
  const Ca = L * Sm, Cb = (1 - L) * Tm;
  const Cmid = 0.9 * k * Math.sqrt(Math.sqrt(1 / (1 / Ca ** 4 + 1 / Cb ** 4)));
  const C0 = Math.sqrt(1 / (1 / (L * 0.4) ** 2 + 1 / ((1 - L) * 0.8) ** 2));
  const sc = clamp01(s);
  let C;
  if (sc < 0.8) { const t = 1.25 * sc, k1 = 0.8 * C0, k2 = 1 - k1 / Cmid; C = (t * k1) / (1 - k2 * t); }
  else { const t = (sc - 0.8) / 0.2, k0 = Cmid, k1 = (0.2 * Cmid * Cmid * 1.25 * 1.25) / C0, k2 = 1 - k1 / (Cmax - Cmid); C = k0 + (t * k1) / (1 - k2 * t); }
  return fmtColor('srgb', okLabToLinSrgb(L, C * a, C * b).map((v) => clamp01(linToSrgb(v))));
}
function staticOkhsv(hDeg, s, v) {
  const vc = clamp01(v), sc = clamp01(s);
  if (vc <= 0) return fmtColor('srgb', [0, 0, 0]);
  const a = Math.cos((hDeg * Math.PI) / 180), b = Math.sin((hDeg * Math.PI) / 180);
  const [Lc, Cc] = okCusp(a, b), Smax = Cc / Lc, Tmax = Cc / (1 - Lc), S0 = 0.5, k = 1 - S0 / Smax;
  const Lv = 1 - (sc * S0) / (S0 + Tmax - Tmax * k * sc), Cv = (sc * Tmax * S0) / (S0 + Tmax - Tmax * k * sc);
  let L = vc * Lv, C = vc * Cv;
  const Lvt = okToeInv(Lv), Cvt = (Cv * Lvt) / Lv, Lnew = okToeInv(L);
  C = (C * Lnew) / L; L = Lnew;
  const scaleL = Math.cbrt(1 / Math.max(...okLabToLinSrgb(Lvt, a * Cvt, b * Cvt), 1e-12));
  return fmtColor('srgb', okLabToLinSrgb(L * scaleL, C * scaleL * a, C * scaleL * b).map((x) => clamp01(linToSrgb(x))));
}

// Exact Material 3 HCT / TonalPalette solver (matching modules/palette.mjs & test/ref/hct.mjs)
const HCT_ENV = (() => {
  const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
  const S2X = [[0.41233895, 0.35762064, 0.18051042], [0.2126, 0.7152, 0.0722], [0.01932141, 0.11916382, 0.95034478]];
  const WP = [95.047, 100, 108.883];
  const yFromL = (l) => { const ft = (l + 16) / 116; return 100 * (ft ** 3 > 216 / 24389 ? ft ** 3 : (116 * ft - 16) / (24389 / 27)); };
  const La = ((200 / Math.PI) * yFromL(50)) / 100, W = M16.map((r) => r[0] * WP[0] + r[1] * WP[1] + r[2] * WP[2]);
  const d = Math.min(1, Math.max(0, 1 - Math.exp((-La - 42) / 92) / 3.6)), rgbD = W.map((w) => d * (100 / w) + 1 - d);
  const k4 = (1 / (5 * La + 1)) ** 4, fl = k4 * La + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * La);
  const n = yFromL(50) / 100, z = 1.48 + Math.sqrt(n), c = 0.69, nbb = 0.725 / n ** 0.2;
  const rgbA = W.map((w, i) => { const f = ((fl * rgbD[i] * w) / 100) ** 0.42; return (400 * f) / (f + 27.13); });
  const aw = (2 * rgbA[0] + rgbA[1] + 0.05 * rgbA[2]) * nbb;
  const SD = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + ((x * rgbD[i] * fl) / 100) * S2X[k][j], 0)));
  const LIN = inv3(SD);
  const PLANES = Array.from({ length: 255 }, (_, i) => { const v = (i + 0.5) / 255; return 100 * (v <= 0.040449936 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); });
  return { K: S2X[1], yFromL, n, z, c, nbb, aw, SD, LIN, PLANES };
})();
const solveHctSrgb8 = (hue, chroma, tc) => {
  const { K, yFromL, n, z, c, nbb, aw, SD, LIN, PLANES } = HCT_ENV;
  const adapt = (x) => { const af = Math.abs(x) ** 0.42; return (Math.sign(x) * 400 * af) / (af + 27.13); };
  const unadapt = (x) => Math.sign(x) * Math.max(0, (27.13 * Math.abs(x)) / (400 - Math.abs(x))) ** (1 / 0.42);
  const delin = (x) => { const v = x / 100; return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055); };
  const toInt = (lin) => lin.map((x) => Math.min(255, Math.max(0, Math.round(delin(x)))));
  const hueOf = (lin) => { const [x, y, w] = mv3(SD, lin).map(adapt); return Math.atan2((x + y - 2 * w) / 9, (11 * x - 12 * y + w) / 11); };
  const sanitize = (x) => (x + Math.PI * 8) % (Math.PI * 2);
  const cyclic = (a, b, q) => sanitize(b - a) < sanitize(q - a);
  const nthVertex = (y, i) => {
    const A = i % 4 <= 1 ? 0 : 100, B = i % 2 === 0 ? 0 : 100, ok = (x) => x >= 0 && x <= 100;
    if (i < 4) { const r = (y - A * K[1] - B * K[2]) / K[0]; return ok(r) ? [r, A, B] : null; }
    if (i < 8) { const g = (y - B * K[0] - A * K[2]) / K[1]; return ok(g) ? [B, g, A] : null; }
    const b = (y - A * K[0] - B * K[1]) / K[2]; return ok(b) ? [A, B, b] : null;
  };
  const bisectToLimit = (y, target) => {
    let left = null, right = null, lh = 0, rh = 0, uncut = true;
    for (let i = 0; i < 12; i++) {
      const mid = nthVertex(y, i); if (!mid) continue; const mh = hueOf(mid);
      if (!left) { left = right = mid; lh = rh = mh; continue; }
      if (uncut || cyclic(lh, mh, rh)) { uncut = false; if (cyclic(lh, target, mh)) { right = mid; rh = mh; } else { left = mid; lh = mh; } }
    }
    lh = hueOf(left);
    for (let axis = 0; axis < 3; axis++) {
      if (left[axis] === right[axis]) continue;
      let lp, rp;
      if (left[axis] < right[axis]) { lp = Math.floor(delin(left[axis]) - 0.5); rp = Math.ceil(delin(right[axis]) - 0.5); }
      else { lp = Math.ceil(delin(left[axis]) - 0.5); rp = Math.floor(delin(right[axis]) - 0.5); }
      for (let i = 0; i < 8 && Math.abs(rp - lp) > 1; i++) {
        const mp = Math.floor((lp + rp) / 2), tt = (PLANES[mp] - left[axis]) / (right[axis] - left[axis]);
        const mid = left.map((v, k) => v + (right[k] - v) * tt), mh = hueOf(mid);
        if (cyclic(lh, target, mh)) { right = mid; rp = mp; } else { left = mid; lh = mh; lp = mp; }
      }
    }
    return left.map((v, k) => (v + right[k]) / 2);
  };
  const solveTone = (lstar) => {
    const y = yFromL(lstar);
    if (chroma < 0.0001 || lstar < 0.0001 || lstar > 99.9999) return toInt([y, y, y]);
    const h = ((((hue % 360) + 360) % 360) * Math.PI) / 180;
    let j = Math.sqrt(y) * 11;
    const tInner = 1 / (1.64 - 0.29 ** n) ** 0.73, p1 = 0.25 * (Math.cos(h + 2) + 3.8) * (50000 / 13) * nbb, hs = Math.sin(h), hc = Math.cos(h);
    for (let round = 0; round < 5; round++) {
      const jn = j / 100, alpha = chroma === 0 || j === 0 ? 0 : chroma / Math.sqrt(jn), t = (alpha * tInner) ** (1 / 0.9), jp2 = (aw * jn ** (1 / c / z)) / nbb;
      const gamma = (23 * (jp2 + 0.305) * t) / (23 * p1 + 11 * t * hc + 108 * t * hs), ga = gamma * hc, gb = gamma * hs;
      const lin = mv3(LIN, [460 * jp2 + 451 * ga + 288 * gb, 460 * jp2 - 891 * ga - 261 * gb, 460 * jp2 - 220 * ga - 6300 * gb].map((x) => unadapt(x / 1403)));
      if (lin.some((x) => x < 0)) return toInt(bisectToLimit(y, h));
      const fnj = K[0] * lin[0] + K[1] * lin[1] + K[2] * lin[2];
      if (fnj <= 0) return toInt(bisectToLimit(y, h));
      if (round === 4 || Math.abs(fnj - y) < 0.002) return lin.some((x) => x > 100.01) ? toInt(bisectToLimit(y, h)) : toInt(lin);
      j -= ((fnj - y) * j) / (2 * fnj);
    }
    return toInt(bisectToLimit(y, h));
  };
  const clT = Math.max(0, Math.min(100, tc));
  return Math.abs(clT - 99) < 1e-4 && hue >= 105 && hue < 125
    ? (() => { const a = solveTone(98), b = solveTone(100); return a.map((v, k) => Math.round((v + b[k]) / 2)); })()
    : solveTone(clT);
};
function staticPaletteStep(colorStr, scaleStr, stepStr, toneStr) {
  if (stepStr === undefined && toneStr === undefined) return null; // sibling-index() is DOM-dependent
  const col = parseStaticColor(colorStr);
  if (!col) return null;
  const sc = scaleStr === undefined ? 1 : NUMBER.test(scaleStr) ? parseFloat(scaleStr) : NaN;
  const tVal = toneStr !== undefined
    ? (NUMBER.test(toneStr) ? parseFloat(toneStr) : NaN)
    : (NUMBER.test(stepStr) ? 95 - 85 * clamp01(parseFloat(stepStr)) : NaN);
  if (!Number.isFinite(sc) || !Number.isFinite(tVal)) return null;
  const { n, z, c, nbb, aw, SD } = HCT_ENV;
  const adapt = (x) => { const af = Math.abs(x) ** 0.42; return (Math.sign(x) * 400 * af) / (af + 27.13); };
  const rgbLin = mv3(M_XYZ65_SRGB, col.xyz65);
  const [rA, gA, bA] = mv3(SD, rgbLin.map((x) => x * 100)).map(adapt);
  const ca = (11 * rA - 12 * gA + bA) / 11, cb = (rA + gA - 2 * bA) / 9, u = (20 * rA + 20 * gA + 21 * bA) / 20, p2 = (40 * rA + 20 * gA + bA) / 20;
  const deg = (Math.atan2(cb, ca) * 180) / Math.PI, hue = deg < 0 ? deg + 360 : deg >= 360 ? deg - 360 : deg;
  const J = 100 * ((p2 * nbb) / aw) ** (c * z), hp = hue < 20.14 ? hue + 360 : hue;
  const ct = ((50000 / 13) * 0.25 * (Math.cos((hp * Math.PI) / 180 + 2) + 3.8) * nbb * Math.hypot(ca, cb)) / (u + 0.305);
  if (!Number.isFinite(J) || !Number.isFinite(ct) || ct < 0) return null;
  const chroma = Math.max(0, ct ** 0.9 * (1.64 - 0.29 ** n) ** 0.73 * Math.sqrt(Math.max(0, J) / 100) * sc);
  if (!Number.isFinite(chroma)) return null;
  return fmtColor('srgb', solveHctSrgb8(hue, chroma, tVal).map((v) => v / 255));
}

// --- Static evaluators for all remaining gamutant parts (zero runtime CSS) -----------------------------------------
const parseStaticNum = (s, def) => (s === undefined ? def : NUMBER.test(s) ? parseFloat(s) : NaN);
const parseStaticUnit = (s, def, pctScale = 1) => {
  if (s === undefined) return def;
  const t = s.trim().toLowerCase();
  if (t === 'none') return 0;
  if (PERCENT.test(t)) return (parseFloat(t) / 100) * pctScale;
  return NUMBER.test(t) ? parseFloat(t) : NaN;
};
const xyz65ToTargetLin = (xyz, target) => mv3(M_XYZ_SPACE[target], target === 'prophoto-rgb' ? mv3(M_D65_D50, xyz) : xyz);
const targetLinToXyz65 = (lin, target) => {
  if (target === 'srgb' || target === 'srgb-linear') return mv3(M_SRGB_XYZ65, lin);
  const xyz = mv3(M_SPACE_XYZ[target === 'display-p3-linear' ? 'display-p3' : target], lin);
  return target === 'prophoto-rgb' ? mv3(M_D50_D65, xyz) : xyz;
};
const inUnitCube = (v, eps = 0) => v[0] >= -eps && v[0] <= 1 + eps && v[1] >= -eps && v[1] <= 1 + eps && v[2] >= -eps && v[2] <= 1 + eps;

function targetCuspAtHue(target, hueRad) {
  // Exact gamut cusp on the 6 saturated edges of target's linear RGB cube matching OKLab hue.
  const edges = [
    (t) => [1, t, 0], (t) => [1 - t, 1, 0], (t) => [0, 1, t],
    (t) => [0, 1 - t, 1], (t) => [t, 0, 1], (t) => [1, 0, 1 - t],
  ];
  const ca = Math.cos(hueRad), sa = Math.sin(hueRad);
  const sinDiff = (lin) => {
    const [, a, b] = xyz65ToOklab(targetLinToXyz65(lin, target));
    return ca * b - sa * a;
  };
  for (const edge of edges) {
    const f0 = sinDiff(edge(0)), f1 = sinDiff(edge(1));
    const [L0, a0, b0] = xyz65ToOklab(targetLinToXyz65(edge(0.5), target));
    if (f0 * f1 <= 0 && (ca * a0 + sa * b0) > -0.1) {
      let lo = 0, hi = 1;
      for (let i = 0; i < 40; i++) {
        const m = (lo + hi) / 2;
        if (f0 * sinDiff(edge(m)) <= 0) hi = m; else lo = m;
      }
      const [Lc, ac, bc] = xyz65ToOklab(targetLinToXyz65(edge((lo + hi) / 2), target));
      if (ca * ac + sa * bc > 0) return [Lc, Math.hypot(ac, bc)];
    }
  }
  return okCusp(ca, sa);
}

function staticFitGamutAdaptive(xyz65, alpha, target) {
  const lin0 = xyz65ToTargetLin(xyz65, target);
  if (inUnitCube(lin0, 1e-6)) return fmtColor(target, lin0.map((v) => clamp01(TRANSFER[target].fromLin(clamp01(v)))), alpha);
  const [L, a, b] = xyz65ToOklab(xyz65);
  if (L >= 1) return fmtColor(target, [1, 1, 1], alpha);
  if (L <= 0) return fmtColor(target, [0, 0, 0], alpha);
  const C = Math.hypot(a, b);
  if (C < 1e-7) return fmtColor(target, xyz65ToTarget(oklabToXyz65([L, 0, 0]), target).map(clamp01), alpha);
  const [Lc] = targetCuspAtHue(target, Math.atan2(b, a));
  const Ld = L - Lc, k = 2 * (L > Lc ? 1 - Lc : Lc);
  const e1 = 0.5 * k + Math.abs(Ld) + (0.05 * C) / k;
  const L0 = Lc + (k * Ld) / (e1 + Math.sqrt(Math.max(0, e1 * e1 - 2 * k * Math.abs(Ld))));
  let lo = 0, hi = 1;
  for (let i = 0; i < 50; i++) {
    const t = (lo + hi) / 2;
    const p = oklabToXyz65([L0 + t * (L - L0), t * a, t * b]);
    if (inUnitCube(xyz65ToTargetLin(p, target))) lo = t; else hi = t;
  }
  const lin = xyz65ToTargetLin(oklabToXyz65([L0 + lo * (L - L0), lo * a, lo * b]), target).map(clamp01);
  return fmtColor(target, lin.map(TRANSFER[target].fromLin), alpha);
}

function staticFitGamutRayTrace(xyz65, alpha, target) {
  const lin0 = xyz65ToTargetLin(xyz65, target);
  if (inUnitCube(lin0, 2e-5)) return fmtColor(target, lin0.map((v) => clamp01(TRANSFER[target].fromLin(clamp01(v)))), alpha);
  const [L, a, b] = xyz65ToOklab(xyz65);
  if (L >= 1) return fmtColor(target, [1, 1, 1], alpha);
  if (L <= 0) return fmtColor(target, [0, 0, 0], alpha);
  const H = Math.atan2(b, a);
  const toLin = (c) => xyz65ToTargetLin(oklabToXyz65([L, c * Math.cos(H), c * Math.sin(H)]), target);
  const cast = (start, end) => {
    let tnear = -Infinity, tfar = Infinity;
    const dir = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const s = start[i], d = end[i] - s; dir[i] = d;
      if (Math.abs(d) > 1e-12) {
        const t1 = -s / d, t2 = (1 - s) / d;
        tnear = Math.max(Math.min(t1, t2), tnear);
        tfar = Math.min(Math.max(t1, t2), tfar);
      } else if (s < 0 || s > 1) return null;
    }
    if (tnear > tfar || tfar < 0) return null;
    if (tnear < 0) tnear = tfar;
    return Number.isFinite(tnear) ? start.map((s, i) => s + dir[i] * tnear) : null;
  };
  let anchor = toLin(0), rgb = lin0, last = rgb;
  for (let i = 0; i < 4; i++) {
    if (i > 0) {
      const [, ra, rb] = xyz65ToOklab(targetLinToXyz65(rgb, target));
      rgb = toLin(Math.hypot(ra, rb));
    }
    const hit = cast(anchor, rgb);
    if (!hit) { rgb = last; break; }
    if (i > 0 && rgb.every((v) => v > 1e-6 && v < 1 - 1e-6)) anchor = rgb;
    rgb = hit; last = rgb;
  }
  return fmtColor(target, rgb.map((v) => TRANSFER[target].fromLin(clamp01(v))), alpha);
}

function staticFitGamutEdgeSeeker(xyz65, alpha, target) {
  const lin0 = xyz65ToTargetLin(xyz65, target);
  if (inUnitCube(lin0, 2e-5)) return fmtColor(target, lin0.map((v) => clamp01(TRANSFER[target].fromLin(clamp01(v)))), alpha);
  const [L, a, b] = xyz65ToOklab(xyz65);
  if (L >= 1) return fmtColor(target, [1, 1, 1], alpha);
  if (L <= 0) return fmtColor(target, [0, 0, 0], alpha);
  const C = Math.hypot(a, b);
  if (C < 1e-7) return fmtColor(target, xyz65ToTarget(oklabToXyz65([L, 0, 0]), target).map(clamp01), alpha);
  const ua = a / C, ub = b / C;
  let lo = 0, hi = C;
  for (let i = 0; i < 55; i++) {
    const m = (lo + hi) / 2;
    if (inUnitCube(xyz65ToTargetLin(oklabToXyz65([L, m * ua, m * ub]), target))) lo = m; else hi = m;
  }
  const lin = xyz65ToTargetLin(oklabToXyz65([L, lo * ua, lo * ub]), target).map(clamp01);
  return fmtColor(target, lin.map(TRANSFER[target].fromLin), alpha);
}

function staticScreenEdge(col, relVal, target) {
  const lch = col.space === 'oklch'
    ? { coords: [...col.coords], alpha: col.alpha, none: [...col.none] }
    : colorToSpace(col, 'oklch');
  const L = lch.coords[0];
  if (L >= 1) return fmtColor(target, [1, 1, 1], col.alpha);
  if (L <= 0) return fmtColor(target, [0, 0, 0], col.alpha);
  const hRad = (lch.coords[2] * Math.PI) / 180, ca = Math.cos(hRad), sa = Math.sin(hRad);
  const ok = (c) => inUnitCube(xyz65ToTargetLin(oklabToXyz65([L, c * ca, c * sa]), target));
  const top = target === 'prophoto-rgb' ? 1.8 : 0.7;
  const exits = [];
  for (let c = 0.002, was = true; c <= top + 0.002; c += 0.002) {
    const is = ok(c);
    if (was && !is) {
      let lo = c - 0.002, hi = c;
      for (let i = 0; i < 45; i++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m; }
      exits.push(lo);
    }
    was = is;
  }
  const cEdge = (exits.length ? exits[exits.length - 1] : top) * Math.max(0, relVal);
  const lin = xyz65ToTargetLin(oklabToXyz65([L, cEdge * ca, cEdge * sa]), target).map(clamp01);
  return fmtColor(target, lin.map(TRANSFER[target].fromLin), col.alpha);
}

function staticOkhslFrom(col, sArg, lArg) {
  const [L0, a0, b0] = xyz65ToOklab(col.xyz65);
  const C0 = Math.hypot(a0, b0);
  const aU = C0 > 1e-4 ? a0 / C0 : 1, bU = C0 > 1e-4 ? b0 / C0 : 0;
  const getCs = (L) => {
    const [Lc, Cc] = okCusp(aU, bU);
    let Cmax;
    if (-(Lc - L) <= 0) Cmax = (Cc * L) / Lc;
    else {
      const t = (Cc * (L - 1)) / (Lc - 1);
      const kl = 0.3963377774 * aU + 0.2158037573 * bU, km = -0.1055613458 * aU - 0.0638541728 * bU, ks = -0.0894841775 * aU - 1.2914855480 * bU;
      const [l_, m_, s_] = [L + t * kl, L + t * km, L + t * ks], cc = [l_ ** 3, m_ ** 3, s_ ** 3];
      const d1 = [3 * kl * l_ * l_, 3 * km * m_ * m_, 3 * ks * s_ * s_], d2 = [6 * kl * kl * l_, 6 * km * km * m_, 6 * ks * ks * s_];
      const steps = OK_RGB.map((w) => {
        const r = w[0] * cc[0] + w[1] * cc[1] + w[2] * cc[2] - 1, r1 = w[0] * d1[0] + w[1] * d1[1] + w[2] * d1[2], r2 = w[0] * d2[0] + w[1] * d2[1] + w[2] * d2[2];
        const u = r1 / (r1 * r1 - 0.5 * r * r2); return u >= 0 ? -r * u : Number.MAX_VALUE;
      });
      Cmax = t + Math.min(...steps);
    }
    const Smax = Cc / Lc, Tmax = Cc / (1 - Lc), k = Cmax / Math.min(L * Smax, (1 - L) * Tmax);
    const Sm = 0.11516993 + 1 / (7.44778970 + 4.15901240 * bU + aU * (-2.19557347 + 1.75198401 * bU + aU * (-2.13704948 - 10.02301043 * bU + aU * (-4.24894561 + 5.38770819 * bU + 4.69891013 * aU))));
    const Tm = 0.11239642 + 1 / (1.61320320 - 0.68124379 * bU + aU * (0.40370612 + 0.90148123 * bU + aU * (-0.27087943 + 0.61223990 * bU + aU * (0.00299215 - 0.45399568 * bU - 0.14661872 * aU))));
    const Ca = L * Sm, Cb = (1 - L) * Tm;
    const Cmid = 0.9 * k * Math.sqrt(Math.sqrt(1 / (1 / Ca ** 4 + 1 / Cb ** 4)));
    const C_0 = Math.sqrt(1 / (1 / (L * 0.4) ** 2 + 1 / ((1 - L) * 0.8) ** 2));
    return [C_0, Cmid, Cmax];
  };
  let sOwn = 0;
  if (C0 > 1e-4 && L0 > 1e-4 && L0 < 1 - 1e-4) {
    const [C_0, Cmid, Cmax] = getCs(L0);
    if (C0 < Cmid) {
      const k1 = 0.8 * C_0, k2 = 1 - k1 / Cmid;
      sOwn = 0.8 * (C0 / (k1 + k2 * C0));
    } else {
      const k0 = Cmid, k1 = (0.2 * Cmid * Cmid * 1.25 * 1.25) / C_0, k2 = 1 - k1 / (Cmax - Cmid);
      sOwn = 0.8 + 0.2 * ((C0 - k0) / (k1 + k2 * (C0 - k0)));
    }
  }
  const L = lArg !== undefined ? okToeInv(clamp01(lArg)) : L0;
  const s = sArg !== undefined ? clamp01(sArg) : sOwn;
  if (L >= 1 - 1e-6) return fmtColor('oklab', [1, 0, 0], col.alpha);
  if (L <= 1e-6) return fmtColor('oklab', [0, 0, 0], col.alpha);
  const [C_0, Cmid, Cmax] = getCs(L);
  let C;
  if (s < 0.8) { const t = 1.25 * s, k1 = 0.8 * C_0, k2 = 1 - k1 / Cmid; C = (t * k1) / (1 - k2 * t); }
  else { const t = (s - 0.8) / 0.2, k0 = Cmid, k1 = (0.2 * Cmid * Cmid * 1.25 * 1.25) / C_0, k2 = 1 - k1 / (Cmax - Cmid); C = k0 + (t * k1) / (1 - k2 * t); }
  return fmtColor('oklab', [L, C * aU, C * bU], col.alpha);
}

// HDR spaces & BT.2390-8 PQ EETF (matching modules/hdr.mjs)
const REC2100_M = [[0.63696, 0.14462, 0.16888], [0.2627, 0.678, 0.059302], [0, 0.028073, 1.061]];
const JZ_PQ_M = [[1, 0.13861, 0.058047], [1, -0.13861, -0.058047], [1, -0.096019, -0.81189]];
const JZ_XYZ_M = [[1.9242, -1.0048, 0.037651], [0.35032, 0.72648, -0.065384], [-0.090983, -0.31273, 1.5228]];
const IC_PQ_M = [[1, 0.008609, 0.11103], [1, -0.008609, -0.11103], [1, 0.56003, -0.32063]];
const IC_XYZ_M = [[2.07015, -1.32635, 0.206651], [0.364739, 0.680566, -0.0453045], [-0.0497472, -0.049261, 1.18807]];
const hdrPqEotf = (c, k, s) => {
  const u = Math.sign(c) * Math.exp(k * Math.log(Math.max(1e-30, Math.abs(c)))) - 1;
  const q = Math.max(s, 21 / 128 + u) / Math.max(1e-9, 21 / 128 - (299 / 16) * u);
  return Math.sign(q) * Math.exp((8192 / 1305) * Math.log(Math.max(1e-30, Math.abs(q)))) * (10000 / 203);
};
const staticJzazbzCore = (jz, az, bz, alpha) => {
  const iz = (jz + 1.63e-11) / (0.44 + 0.56 * jz);
  const pq = mv3(JZ_PQ_M, [iz, az, bz]);
  const lms = pq.map((v) => hdrPqEotf(v, 320 / 42891, -1e9));
  const [x0, y0, z0] = mv3(JZ_XYZ_M, lms);
  const x = (x0 + 0.15 * z0) / 1.15;
  const y = (y0 - 0.34 * x) / 0.66;
  return fmtColor('xyz-d65', [x, y, z0], alpha);
};
const staticBt2390Pq = (sig, master, disp, masterBlk, dispBlk) => {
  const pqEnc = (L) => (1.00878 - 0.172842 / (1 + 18.6875 * (Math.max(1e-30, L) / 10000) ** 0.159302)) ** 78.8438;
  const M = pqEnc(master), D = Math.min(M, pqEnc(disp)), B = pqEnc(masterBlk), F = pqEnc(dispBlk);
  const K = 1.5 * D - 0.5 * M;
  const p = M === K ? (sig >= K ? 1 : 0) : clamp01((sig - K) / (M - K));
  const base = Math.min(sig, K) + (D - K) * (1 - Math.max(0, 1 - p) ** 3);
  const u = Math.max(0, (M - base) / Math.max(1e-8, M - B));
  return fmtNum(base + (F - B) * u ** 4);
};

// Exact 17-knot separable / 17^3 Kasson-Sakamoto tetrahedral LUT evaluator (matching modules/lut.mjs)
function staticEvalLut(kind, col) {
  const [r, g, b] = xyz65ToTarget(col.xyz65, 'srgb').map(clamp01);
  if (kind === 'filmic') {
    const pole = (x) => 0.731 / (x + 0.5207) - 0.6183 / (x + 0.2718);
    const ev = (c) => {
      const x0 = Math.min(15 / 16, Math.floor(c * 16) / 16);
      const f = (c - x0) * 16;
      return 0.871 + 0.04287 * c + (1 - f) * pole(x0) + f * pole(x0 + 0.0625);
    };
    return fmtColor('srgb', [ev(r), ev(g), ev(b)], 1);
  }
  const fn = LUT_FORMULAS[kind];
  const s = 1 / 16, cm = 1 - s;
  const r0 = Math.min(cm, Math.floor(r * 16) * s), g0 = Math.min(cm, Math.floor(g * 16) * s), b0 = Math.min(cm, Math.floor(b * 16) * s);
  const fr = (r - r0) * 16, fg = (g - g0) * 16, fb = (b - b0) * 16;
  const hi = Math.max(fr, fg, fb), lo = Math.min(fr, fg, fb), mid = fr + fg + fb - hi - lo;
  const sgn = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
  const v0 = fn([r0, g0, b0]);
  const v1 = fn([r0 + s * (1 - sgn(hi - fr)), g0 + s * (1 - sgn(hi - fg)), b0 + s * (1 - sgn(hi - fb))]);
  const v2 = fn([r0 + s * sgn(fr - lo), g0 + s * sgn(fg - lo), b0 + s * sgn(fb - lo)]);
  const v3 = fn([r0 + s, g0 + s, b0 + s]);
  const w0 = 1 - hi, w1 = hi - mid, w2 = mid - lo, w3 = lo;
  return fmtColor('srgb', [0, 1, 2].map((i) => clamp01(w0 * v0[i] + w1 * v1[i] + w2 * v2[i] + w3 * v3[i])), 1);
}

// 3D CAM16-UCS gamut mapper on sRGB cube (matching modules/cam16-fit-hw.mjs & test/v003-core-check.mjs)
const CAM16_UCS_ENV = (() => {
  const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
  const wp = [95.047, 100, 108.883], y50 = 100 * ((50 + 16) / 116) ** 3;
  const La = (200 / Math.PI) * y50 / 100, W16 = M16.map((r) => r[0] * wp[0] + r[1] * wp[1] + r[2] * wp[2]);
  const dAd = Math.min(1, Math.max(0, 1 - Math.exp((-La - 42) / 92) / 3.6)), rgbD = W16.map((w) => dAd * (100 / w) + 1 - dAd);
  const k4 = (1 / (5 * La + 1)) ** 4, fl = k4 * La + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * La);
  const nC = y50 / 100, cz = 0.69 * (1.48 + Math.sqrt(nC)), nbb = 0.725 / nC ** 0.2;
  const rgbAW = W16.map((w, i) => { const f = (fl * rgbD[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
  const aw = (2 * rgbAW[0] + rgbAW[1] + 0.05 * rgbAW[2]) * nbb, k73 = (1.64 - 0.29 ** nC) ** 0.73, fl25 = fl ** 0.25;
  const toUcs = (xyz) => {
    const r = M16.map((row, i) => {
      const v = (row[0] * xyz[0] + row[1] * xyz[1] + row[2] * xyz[2]) * 100 * rgbD[i] * fl;
      const f = Math.abs(v) ** 0.42;
      return Math.sign(v) * 400 * f / (f + 27.13);
    });
    const a = r[0] - (12 * r[1]) / 11 + r[2] / 11, b = (r[0] + r[1] - 2 * r[2]) / 9;
    const u = r[0] + r[1] + 1.05 * r[2] + 0.305, A = (2 * r[0] + r[1] + 0.05 * r[2]) * nbb;
    if (A <= 0) return [0, 0, 0];
    const J = 100 * (A / aw) ** cz, h = Math.atan2(b, a), et = 0.25 * (Math.cos(h + 2) + 3.8);
    const t = ((50000 / 13) * nbb * et * Math.hypot(a, b)) / u;
    const C = Math.max(0, t) ** 0.9 * k73 * Math.sqrt(J / 100), M = C * fl25;
    const Jp = (1.7 * J) / (1 + 0.007 * J), Mp = Math.log(1 + 0.0228 * M) / 0.0228;
    return [Jp, Mp * Math.cos(h), Mp * Math.sin(h)];
  };
  return { toUcs };
})();
function staticCam16Fit(xyz65, alpha) {
  const lin = mv3(M_XYZ65_SRGB, xyz65);
  if (inUnitCube(lin, 1e-6)) return fmtColor('srgb', lin.map((v) => clamp01(linToSrgb(clamp01(v)))), alpha);
  const uT = CAM16_UCS_ENV.toUcs(xyz65);
  const d2 = (e) => {
    const u = CAM16_UCS_ENV.toUcs(mv3(M_SRGB_XYZ65, e.map(srgbToLin)));
    return (u[0] - uT[0]) ** 2 + (u[1] - uT[1]) ** 2 + (u[2] - uT[2]) ** 2;
  };
  let bestE = lin.map((v) => clamp01(linToSrgb(clamp01(v)))), bestF = d2(bestE);
  for (let ax = 0; ax < 3; ax++) for (const b of [0, 1]) for (let i = 0; i <= 14; i++) for (let j = 0; j <= 14; j++) {
    const e = [0, 0, 0]; e[ax] = b; e[(ax + 1) % 3] = i / 14; e[(ax + 2) % 3] = j / 14;
    const f = d2(e); if (f < bestF) { bestF = f; bestE = e; }
  }
  let x = [...bestE], step = 0.04;
  for (let it = 0; it < 60; it++) {
    let imp = false;
    for (let k = 0; k < 3; k++) for (const dir of [-1, 1]) {
      const q = [...x]; q[k] = clamp01(q[k] + dir * step);
      const f = d2(q); if (f < bestF) { x = q; bestF = f; imp = true; }
    }
    if (!imp) step *= 0.5;
  }
  return fmtColor('srgb', x, alpha);
}

// Exact JS mirrors of modules/solve.mjs (.apca-text, .wcag-cvd, .brand-repair, .paint-unmix)
const SOLVE_OBS = [null, MACHADO_MATRICES.protan, MACHADO_MATRICES.deutan, MACHADO_MATRICES.tritan];
const simLinObs = (lin, m, sev) => (m
  ? [0, 1, 2].map((i) => clamp01((1 - sev) * lin[i] + sev * (m[i][0] * lin[0] + m[i][1] * lin[1] + m[i][2] * lin[2])))
  : lin);
const apcaSoft = (y) => Math.max(0.00448, y, 0.00448 + 0.741 * y, 0.00348 + 0.83 * y);
const apcaRaw = (y) => Math.max(0, y - 0.26183 * Math.max(0, 0.022 - y));
const apcaYOfLin = (lin) => {
  const s = lin.map((v) => linToSrgb(clamp01(v)) ** 2.4);
  return APCA_WEIGHTS[0] * s[0] + APCA_WEIGHTS[1] * s[1] + APCA_WEIGHTS[2] * s[2];
};
const wcagYOfLin = (lin) => WCAG_WEIGHTS[0] * lin[0] + WCAG_WEIGHTS[1] * lin[1] + WCAG_WEIGHTS[2] * lin[2];
const solveRayFromPole = (seed, poleDir, limits, keep, sev) => {
  const flipped = seed.map((v) => v + poleDir * (1 - 2 * v));
  const half = flipped.map((v) => 0.5 * v);
  let u = 1;
  for (let i = 0; i < 4; i++) {
    const obs = simLinObs(half, SOLVE_OBS[i], sev);
    const aSlope = WCAG_WEIGHTS[0] * obs[0] + WCAG_WEIGHTS[1] * obs[1] + WCAG_WEIGHTS[2] * obs[2];
    const bSlope = WCAG_WEIGHTS[1] * obs[1] + WCAG_WEIGHTS[2] * obs[2];
    const lim = limits[i];
    const ui = clamp01(Math.max(lim / Math.max(1e-6, 2 * aSlope), (lim - WCAG_WEIGHTS[0]) / Math.max(1e-6, 2 * bSlope)));
    u = Math.min(u, ui);
  }
  const ret = u + keep * (1 - u);
  const scaled = half.map((v) => 2 * v * ret);
  const outLin = scaled.map((v) => clamp01(v + poleDir * (1 - 2 * v)));
  return fmtColor('srgb', outLin.map(linToSrgb));
};
function staticApcaText(bgCol, fgCol, lc, sev) {
  const s = clamp01(sev);
  const bg = mv3(M_XYZ65_SRGB, bgCol.xyz65).map(clamp01);
  const fg = mv3(M_XYZ65_SRGB, fgCol.xyz65).map(clamp01);
  const yb = SOLVE_OBS.map((m) => apcaSoft(apcaYOfLin(simLinObs(bg, m, s))));
  const yf = SOLVE_OBS.map((m) => apcaSoft(apcaYOfLin(simLinObs(fg, m, s))));
  const q = Math.max(0.1, lc / 100 + 0.027) / 1.14;
  const minB = Math.min(...yb), maxB = Math.max(...yb);
  const poleDir = (1 + 0.00448 ** 0.57) - maxB ** 0.65 - minB ** 0.56 > 0 ? 1 : 0;
  const alpha = 0.5 + 0.5 * poleDir;
  const limits = yb.map((y) => {
    const aim = Math.max(0, y ** (0.47 + 0.18 * alpha) + (4 * alpha - 3) * q) ** (1.895869 - 0.282966 * alpha);
    const raw = apcaRaw(aim);
    return (2 * alpha - 1) * (1 - 0.88 * raw - 0.12 * Math.sqrt(raw)) + (2 - 2 * alpha) * raw;
  });
  const keep = lc <= 0 || yb.every((b, i) => Math.max(b ** 0.56 - yf[i] ** 0.57, yf[i] ** 0.62 - b ** 0.65) >= q) ? 1 : 0;
  return solveRayFromPole(fg, poleDir, limits, keep, s);
}
function staticWcagCvd(bgCol, fgCol, ratio, sev) {
  const s = clamp01(sev), R = Math.max(1, ratio);
  const bg = mv3(M_XYZ65_SRGB, bgCol.xyz65).map(clamp01);
  const fg = mv3(M_XYZ65_SRGB, fgCol.xyz65).map(clamp01);
  const b = SOLVE_OBS.map((m) => wcagYOfLin(simLinObs(bg, m, s)));
  const poleDir = 1.05 / (Math.max(...b) + 0.05) - 20 * Math.min(...b) - 1 > 0 ? 1 : 0;
  const limOf = (y, p) => (p ? 1.05 - (y + 0.05) * R : (y + 0.05) / R - 0.05);
  const limits = b.map((y) => limOf(y, poleDir));
  const revLimits = b.map((y) => limOf(y, 1 - poleDir));
  const flipped = fg.map((v) => v + poleDir * (1 - 2 * v));
  const half = flipped.map((v) => 0.5 * v);
  const keep = SOLVE_OBS.every((m, i) => 2 * wcagYOfLin(simLinObs(half, m, s)) + revLimits[i] >= 1) ? 1 : 0;
  return solveRayFromPole(fg, poleDir, limits, keep, s);
}
function staticBrandRepair(inCol, bgCol, peerCol, lc, sep, sev) {
  const s = clamp01(sev), separation = Math.max(0, sep);
  const inLch = colorToSpace(inCol, 'oklch').coords;
  const peerLch = colorToSpace(peerCol, 'oklch').coords;
  const bg = mv3(M_XYZ65_SRGB, bgCol.xyz65).map(clamp01);
  const peer = mv3(M_XYZ65_SRGB, peerCol.xyz65).map(clamp01);
  const yb = SOLVE_OBS.map((m) => apcaSoft(apcaYOfLin(simLinObs(bg, m, s))));
  const q = Math.max(0.1, lc / 100 + 0.027) / 1.14;
  const minB = Math.min(...yb), maxB = Math.max(...yb);
  const poleDir = (1 + 0.00448 ** 0.57) - maxB ** 0.65 - minB ** 0.56 > 0 ? 1 : 0;
  const alpha = 0.5 + 0.5 * poleDir;
  const hardY = minB + poleDir * (maxB - minB);
  const aim = Math.max(0, hardY ** (0.47 + 0.18 * alpha) + (4 * alpha - 3) * q) ** (1.895869 - 0.282966 * alpha);
  const poleL = Math.cbrt(apcaRaw(aim));
  const hDiff = (((inLch[2] - peerLch[2]) / 360) % 1 + 1) % 1;
  const hBit = 0.5 - hDiff > 0 ? 1 : 0;
  const grayE = 0.016 + 0.08 * poleDir + 0.944 * poleL;
  const lStart = Math.max(0.05, Math.min(0.98, inLch[0] + (lc > 0 ? 1 : 0) * (2 * poleDir - 1) * Math.max(0, (2 * poleDir - 1) * (grayE - inLch[0]))));
  const brandAt = (lVal, hb) => {
    const taper = Math.min(1, 2.2 * Math.min(lVal, 1 - lVal));
    const hDeg = inLch[2] + 16.875 * hb;
    const rad = (hDeg * Math.PI) / 180;
    const xyz = oklabToXyz65([lVal, inLch[1] * taper * Math.cos(rad), inLch[1] * taper * Math.sin(rad)]);
    return mv3(M_XYZ65_SRGB, xyz).map(clamp01);
  };
  const cand = brandAt(lStart, hBit);
  const sepVal = separation + 0.003;
  let maxEx = 0;
  for (let i = 0; i < 4; i++) {
    const oc = xyz65ToOklab(mv3(M_SRGB_XYZ65, simLinObs(cand, SOLVE_OBS[i], s)));
    const op = xyz65ToOklab(mv3(M_SRGB_XYZ65, simLinObs(peer, SOLVE_OBS[i], s)));
    const dl = oc[0] - op[0], da = oc[1] - op[1], db = oc[2] - op[2];
    const rem = sepVal * sepVal - (da * da + db * db);
    if (rem > dl * dl) {
      const ex = Math.sqrt(Math.max(0, rem)) - (2 * poleDir - 1) * dl;
      if (ex > maxEx) maxEx = ex;
    }
  }
  const lvl = Math.max(0, Math.min(15, Math.floor((lStart + (2 * poleDir - 1) * 1.06 * maxEx - 0.05) / 0.062) + poleDir));
  const outLin = brandAt(0.05 + lvl * 0.062, hBit);
  return fmtColor('srgb', outLin.map(linToSrgb));
}
function staticPaintUnmix(inCol, pCols) {
  const toKs = (col) => mv3(M_XYZ65_SRGB, col.xyz65).map((v) => {
    const c = Math.max(0.004, Math.min(0.999, v));
    return 0.03125 * (c + 1 / c - 2);
  });
  const ks = pCols.map(toKs), kt = toKs(inCol);
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const d1 = sub(ks[0], ks[3]), d2 = sub(ks[1], ks[3]), d3 = sub(ks[2], ks[3]), db = sub(kt, ks[3]);
  const c23 = cross(d2, d3), c31 = cross(d3, d1), c12 = cross(d1, d2);
  const detRaw = dot(d1, c23);
  const detSafe = (detRaw < 0 ? -1 : 1) * Math.max(1e-12, Math.abs(detRaw));
  const r = dot(db, c23) / detSafe, g = dot(db, c31) / detSafe, b = dot(db, c12) / detSafe;
  const u1 = Math.max(0, r), u2 = Math.max(0, g), u3 = Math.max(0, b), u4 = Math.max(0, 1 - r - g - b);
  const wSum = u1 + u2 + u3 + u4;
  const q15 = (u) => Math.floor(((15 * u) / wSum) * 16) / 16;
  const w1 = q15(u1) / 15, w2 = q15(u2) / 15, w3 = q15(u3) / 15, w4 = 1 - w1 - w2 - w3;
  const kAvg = [0, 1, 2].map((i) => w1 * ks[0][i] + w2 * ks[1][i] + w3 * ks[2][i] + w4 * ks[3][i]);
  const refl = kAvg.map((k) => { const x = 16 * k; return 1 / (1 + x + Math.sqrt(Math.max(0, x * (x + 2)))); });
  return fmtColor('srgb-linear', refl);
}

function tryStaticFold(name, got) {
  if (got.fit) {
    const { input, target, method } = got.fit;
    if (target === 'screen') return null;
    const c = parseStaticColor(input);
    if (!c) return null;
    if (method === 'css') return staticFitGamut(c.xyz65, c.alpha, target);
    if (method === 'adaptive') return staticFitGamutAdaptive(c.xyz65, c.alpha, target);
    if (method === 'ray-trace') return staticFitGamutRayTrace(c.xyz65, c.alpha, target);
    if (method === 'edge-seeker') return staticFitGamutEdgeSeeker(c.xyz65, c.alpha, target);
    return null;
  }
  if (got.gradient) {
    const { from, to, hue, target } = got.gradient;
    if (target === 'screen') return null;
    return staticFitGradient(from, to, hue, target);
  }
  if (got.palette) {
    const { color, scale, step, tone } = got.palette;
    return staticPaletteStep(color, scale, step, tone);
  }
  const map = new Map(got.set ?? []);
  if (name === '--gamut-screen-edge') {
    if (!got.targetVariant) return null; // screen target depends on display gamut
    const col = parseStaticColor(map.get('--gamut-in'));
    const rel = parseStaticNum(map.get('--gamut-rel'), 1);
    return col && Number.isFinite(rel) ? staticScreenEdge(col, rel, got.targetVariant) : null;
  }
  if (name === '--gamut-color-equal') {
    const a = parseStaticColor(map.get('--gamut-equal-a')), b = parseStaticColor(map.get('--gamut-equal-b'));
    if (!a || !b) return null;
    if (a.none.some(Boolean) || b.none.some(Boolean)) {
      if (a.space !== b.space || a.none.some((v, i) => v !== b.none[i])) return '0';
      const sameCh = a.coords.every((v, i) => a.none[i] || Math.abs(v - b.coords[i]) < 1e-5);
      return sameCh && (a.none[3] || Math.abs(a.alpha - b.alpha) < 1e-5) ? '1' : '0';
    }
    const okA = xyz65ToOklab(a.xyz65), okB = xyz65ToOklab(b.xyz65);
    const diff = Math.max(Math.abs(okA[0] - okB[0]), Math.abs(okA[1] - okB[1]), Math.abs(okA[2] - okB[2]), Math.abs(a.alpha - b.alpha));
    return diff < 1e-5 ? '1' : '0';
  }
  if (name === '--gamut-color-interpolate') {
    const words = (map.get('--gamut-space') ?? 'oklab').trim().toLowerCase().split(/\s+/);
    const space = words[0] === 'xyz' ? 'xyz-d65' : words[0];
    if (!LIGHT_SPACES.has(space)) return null;
    let hue = 'shorter';
    if (words.length > 1) {
      if (words[words.length - 1] !== 'hue' || words.length !== 3 || !GRAD_HUES.has(words[1])) return null;
      hue = words[1];
    }
    const t = parseStaticNum(map.get('--gamut-t'), NaN);
    const count = parseInt(map.get('--gamut-stops'), 10);
    if (!Number.isFinite(t) || !Number.isFinite(count) || count < 1) return null;
    const stops = [];
    for (let i = 1; i <= count; i++) {
      const c = parseStaticColor(map.get(`--gamut-${i}`));
      const pRaw = map.get(`--gamut-at-${i}`);
      if (!c || pRaw === undefined || !NUMBER.test(pRaw)) return null;
      const p = parseFloat(pRaw);
      stops.push({ c: colorToSpace(c, space), p: stops.length ? Math.max(stops[stops.length - 1].p, p) : p });
    }
    let res;
    if (count === 1 || t <= stops[0].p) res = stops[0].c;
    else if (t >= stops[count - 1].p) res = stops[count - 1].c;
    else {
      let k = 0;
      while (k < count - 2 && stops[k + 1].p <= t) k++;
      const d = stops[k + 1].p - stops[k].p;
      res = d <= 0 ? stops[k + 1].c : mixTwoInSpace(stops[k].c, stops[k + 1].c, (t - stops[k].p) / d, space, hue);
    }
    if (space === 'hsl') return fmtColor('srgb', hslToSrgb(res.coords), res.alpha);
    if (space === 'hwb') return fmtColor('srgb', hwbToSrgb(res.coords), res.alpha);
    return fmtColor(space, res.coords, res.alpha);
  }
  if (name === 'device-cmyk' || name === '--gamut-device-cmyk') {
    const vals = ['c', 'm', 'y', 'k'].map((k) => {
      const s = map.get(`--gamut-cmyk-${k}`);
      if (s === undefined) return 0;
      if (PERCENT.test(s)) return clamp01(parseFloat(s) / 100);
      return NUMBER.test(s) ? clamp01(parseFloat(s)) : NaN;
    });
    const aRaw = map.get('--gamut-cmyk-alpha');
    const a = aRaw === undefined ? 1 : PERCENT.test(aRaw) ? clamp01(parseFloat(aRaw) / 100) : NUMBER.test(aRaw) ? clamp01(parseFloat(aRaw)) : NaN;
    if (!vals.every(Number.isFinite) || !Number.isFinite(a)) return null;
    const [c, m, y, k] = vals;
    return fmtColor('srgb', [c, m, y].map((v) => 1 - Math.min(1, v * (1 - k) + k)), a);
  }
  if (name === '--gamut-icc-cmyk') {
    const vals = ['c', 'm', 'y', 'k'].map((k) => parseStaticUnit(map.get(`--gamut-cmyk-${k}`), 0, 1));
    const a = parseStaticUnit(map.get('--gamut-cmyk-alpha'), 1, 1);
    if (!vals.every(Number.isFinite) || !Number.isFinite(a)) return null;
    return fmtColor('srgb-linear', evalIccCmykJs(vals[0], vals[1], vals[2], vals[3], a).lin, a);
  }
  if (name === 'color-mix' || name === '--gamut-color-mix') {
    const count = parseInt(map.get('--gamut-count'), 10);
    if (!Number.isFinite(count) || count < 1) return null;
    const items = [];
    for (let i = 1; i <= count; i++) {
      const cStr = map.get(`--gamut-${i}`), pStr = map.get(`--gamut-pct-${i}`);
      if (!cStr) return null;
      let p;
      if (pStr !== undefined) {
        if (PERCENT.test(pStr)) p = parseFloat(pStr);
        else if (NUMBER.test(pStr)) p = parseFloat(pStr);
        else return null;
      }
      items.push([cStr, p]);
    }
    return got.variant === 'paint' ? staticPaintMix(items) : staticLightMix(map.get('--gamut-space'), items);
  }
  if (name === '--gamut-readable-text') {
    return staticReadableText(map.get('--gamut-bg'), map.get('--gamut-ratio'), map.get('--gamut-readable-from'), map.get('--gamut-readable-to'));
  }
  if (name === 'contrast-color' || name === '--gamut-contrast-color') {
    const tries = [];
    for (let i = 1; i <= 6; i++) { const t = map.get(`--gamut-try-${i}`); if (t !== undefined) tries.push(t); }
    return staticContrastColor(map.get('--gamut-bg'), map.get('--gamut-ratio'), tries);
  }
  if (name === '--gamut-okhsl') {
    const hS = map.get('--gamut-okhsl-h'), sS = map.get('--gamut-okhsl-s'), lS = map.get('--gamut-okhsl-l');
    const h = hS === undefined ? 0 : parseAngleDeg(hS);
    const s = sS === undefined ? 0 : PERCENT.test(sS) ? parseFloat(sS) / 100 : NUMBER.test(sS) ? parseFloat(sS) : NaN;
    const l = lS === undefined ? 0.5 : PERCENT.test(lS) ? parseFloat(lS) / 100 : NUMBER.test(lS) ? parseFloat(lS) : NaN;
    return [h, s, l].every(Number.isFinite) ? staticOkhsl(h, s, l) : null;
  }
  if (name === '--gamut-okhsl-from') {
    const col = parseStaticColor(map.get('--gamut-in'));
    if (!col) return null;
    const sS = map.get('--gamut-okhsl-s'), lS = map.get('--gamut-okhsl-l');
    const s = sS === undefined ? undefined : NUMBER.test(sS) ? parseFloat(sS) : NaN;
    const l = lS === undefined ? undefined : NUMBER.test(lS) ? parseFloat(lS) : NaN;
    if ((s !== undefined && !Number.isFinite(s)) || (l !== undefined && !Number.isFinite(l))) return null;
    return staticOkhslFrom(col, s, l);
  }
  if (name === '--gamut-okhsv') {
    const hS = map.get('--gamut-okhsv-h'), sS = map.get('--gamut-okhsv-s'), vS = map.get('--gamut-okhsv-v');
    const h = hS === undefined ? 0 : parseAngleDeg(hS);
    const s = sS === undefined ? 0 : PERCENT.test(sS) ? parseFloat(sS) / 100 : NUMBER.test(sS) ? parseFloat(sS) : NaN;
    const v = vS === undefined ? 1 : PERCENT.test(vS) ? parseFloat(vS) / 100 : NUMBER.test(vS) ? parseFloat(vS) : NaN;
    return [h, s, v].every(Number.isFinite) ? staticOkhsv(h, s, v) : null;
  }
  if (name === '--gamut-hct') {
    const h = parseStaticNum(map.get('--gamut-hct-h'), 0);
    const c = parseStaticNum(map.get('--gamut-hct-c'), 48);
    const t = parseStaticNum(map.get('--gamut-hct-t'), 50);
    return [h, c, t].every(Number.isFinite) ? fmtColor('srgb', solveHctSrgb8(h, Math.max(0, c), t).map((v) => v / 255)) : null;
  }
  if (name === '--gamut-rec2100-pq' || name === '--gamut-rec2100-hlg' || name === '--gamut-rec2100-linear') {
    const ch = ['r', 'g', 'b'].map((k) => parseStaticUnit(map.get(`--gamut-rec2100-${k}`), 0, 1));
    const a = parseStaticUnit(map.get('--gamut-rec2100-alpha'), 1, 1);
    if (!ch.every(Number.isFinite) || !Number.isFinite(a)) return null;
    const lin = name === '--gamut-rec2100-pq' ? ch.map((v) => hdrPqEotf(v, 32 / 2523, 0))
      : name === '--gamut-rec2100-hlg' ? ch.map((v) => (v <= 0.5 ? 1.2581 * v * v : Math.exp(5.5918 * v - 4.2876) + 0.089536))
      : ch;
    return fmtColor('xyz-d65', mv3(REC2100_M, lin), a);
  }
  if (name === '--gamut-jzazbz') {
    const jz = parseStaticUnit(map.get('--gamut-jzazbz-jz'), 0, 1);
    const az = parseStaticUnit(map.get('--gamut-jzazbz-az'), 0, 0.21);
    const bz = parseStaticUnit(map.get('--gamut-jzazbz-bz'), 0, 0.21);
    const a = parseStaticUnit(map.get('--gamut-jzazbz-alpha'), 1, 1);
    return [jz, az, bz, a].every(Number.isFinite) ? staticJzazbzCore(jz, az, bz, a) : null;
  }
  if (name === '--gamut-jzczhz') {
    const jz = parseStaticUnit(map.get('--gamut-jzczhz-jz'), 0, 1);
    const cz = parseStaticUnit(map.get('--gamut-jzczhz-cz'), 0, 0.26);
    const hS = map.get('--gamut-jzczhz-hz');
    const hz = hS === undefined ? 0 : parseAngleDeg(hS);
    const a = parseStaticUnit(map.get('--gamut-jzczhz-alpha'), 1, 1);
    if (![jz, cz, hz, a].every(Number.isFinite)) return null;
    const rad = (hz * Math.PI) / 180;
    return staticJzazbzCore(jz, cz * Math.cos(rad), cz * Math.sin(rad), a);
  }
  if (name === '--gamut-ictcp') {
    const iVal = parseStaticUnit(map.get('--gamut-ictcp-i'), 0, 1);
    const ct = parseStaticUnit(map.get('--gamut-ictcp-ct'), 0, 0.5);
    const cp = parseStaticUnit(map.get('--gamut-ictcp-cp'), 0, 0.5);
    const a = parseStaticUnit(map.get('--gamut-ictcp-alpha'), 1, 1);
    if (![iVal, ct, cp, a].every(Number.isFinite)) return null;
    const lms = mv3(IC_PQ_M, [iVal, ct, cp]).map((v) => hdrPqEotf(v, 32 / 2523, 0));
    return fmtColor('xyz-d65', mv3(IC_XYZ_M, lms), a);
  }
  if (name === '--gamut-hdr-color') {
    const hrStr = map.get('--gamut-headroom');
    if (hrStr === undefined || !NUMBER.test(hrStr)) return null; // ambient headroom stays reactive
    const c1Str = map.get('--gamut-1') ?? map.get('--gamut-2');
    const c2Str = map.get('--gamut-2') ?? map.get('--gamut-1');
    const c1 = parseStaticColor(c1Str), c2 = parseStaticColor(c2Str);
    const h1 = parseStaticNum(map.get('--gamut-h1'), 0);
    const h2 = parseStaticNum(map.get('--gamut-h2'), 1);
    const H = parseFloat(hrStr);
    if (!c1 || !c2 || ![h1, h2, H].every(Number.isFinite)) return null;
    const w = h1 === h2 ? (H >= h2 ? 1 : 0) : clamp01((H - h1) / (h2 - h1));
    const eps = 4.926e-6;
    const xyz = [0, 1, 2].map((i) => {
      const x = c1.xyz65[i], y = c2.xyz65[i], mn = Math.min(0, x, y);
      const sx = x - mn + eps, sy = y - mn + eps, off = eps - mn;
      return sx * Math.exp(w * Math.log(sy / sx)) - off;
    });
    return fmtColor('xyz-d65', xyz, c1.alpha + w * (c2.alpha - c1.alpha));
  }
  if (name === '--gamut-bt2390-pq') {
    const sig = parseStaticNum(map.get('--gamut-pq-signal'), 0.58069);
    const master = parseStaticNum(map.get('--gamut-pq-master'), 1000);
    const disp = parseStaticNum(map.get('--gamut-pq-display'), 203);
    const mBlk = parseStaticNum(map.get('--gamut-pq-master-black'), 0);
    const dBlk = parseStaticNum(map.get('--gamut-pq-display-black'), 0);
    return [sig, master, disp, mBlk, dBlk].every(Number.isFinite) ? staticBt2390Pq(sig, master, disp, mBlk, dBlk) : null;
  }
  if (name === '--gamut-hdr-tone') {
    if (!got.meta?.hasRoom) return null; // omitted headroom adapts to @media (dynamic-range: high)
    const col = parseStaticColor(map.get('--gamut-in'));
    const headroom = parseStaticNum(map.get('--gamut-headroom'), NaN);
    if (!col || !Number.isFinite(headroom)) return null;
    const srgbLin = mv3(M_XYZ65_SRGB, col.xyz65);
    const outLin = evalHdrToneJs(srgbLin, { method: got.meta.method, headroom, target: got.meta.target });
    return fmtColor('srgb-linear', outLin, col.alpha);
  }
  if (name === '--gamut-zcam') {
    const col = parseStaticColor(map.get('--gamut-in'));
    const dj = parseStaticNum(map.get('--gamut-zcam-dj'), 0);
    const dc = parseStaticNum(map.get('--gamut-zcam-dc'), 0);
    const dh = parseStaticNum(map.get('--gamut-zcam-dh'), 0);
    const la = parseStaticNum(map.get('--gamut-hdr-la'), 100);
    if (!col || !got.meta?.surround || ![dj, dc, dh, la].every(Number.isFinite)) return null;
    const vc = { surround: got.meta.surround, la: Math.max(1e-6, la), white: got.meta?.white ?? 'd65' };
    return fmtColor('xyz-d65', evalZcamTransferJs(col.xyz65, vc, vc, { edits: { dj, dc, dh } }).xyz, col.alpha);
  }
  if (name === '--gamut-hk-match') {
    const col = parseStaticColor(map.get('--gamut-in'));
    const refStr = map.get('--gamut-hk-ref');
    const refCol = refStr !== undefined ? parseStaticColor(refStr) : null;
    const jStr = map.get('--gamut-hk-j');
    const targetJhk = jStr !== undefined ? parseStaticNum(jStr, NaN) : null;
    const strength = parseStaticNum(map.get('--gamut-hk-strength'), 1);
    if (!col || (refStr !== undefined && !refCol) || (jStr !== undefined && !Number.isFinite(targetJhk)) || !Number.isFinite(strength)) return null;
    const res = evalHkMatchJs(col.xyz65, { targetJhk, refXyz: refCol?.xyz65 ?? null, vc: { surround: 'average', la: 100, white: 'd65' }, strength });
    return fmtColor('xyz-d65', res.xyz, col.alpha);
  }
  if (name === '--gamut-cam16-vc') {
    const col = parseStaticColor(map.get('--gamut-in'));
    const la = parseStaticNum(map.get('--gamut-hdr-la'), 31.830989);
    const toLa = parseStaticNum(map.get('--gamut-to-la'), la);
    if (!col || !got.meta?.surround || !got.meta?.toSurround || ![la, toLa].every(Number.isFinite)) return null;
    const fromVc = { surround: got.meta.surround, la: Math.max(1e-6, la), white: got.meta?.white ?? 'd65' };
    const toVc = { surround: got.meta.toSurround, la: Math.max(1e-6, toLa), white: got.meta?.toWhite ?? fromVc.white };
    return fmtColor('xyz-d65', evalCam16VcInverseJs(evalCam16VcForwardJs(col.xyz65, fromVc), toVc), col.alpha);
  }
  if (name === '--gamut-hct-vc') {
    const H = parseStaticNum(map.get('--gamut-hct-h'), 0);
    const C = parseStaticNum(map.get('--gamut-hct-c'), 48);
    const T = parseStaticNum(map.get('--gamut-hct-t'), 50);
    const la = parseStaticNum(map.get('--gamut-hdr-la'), 11.725678);
    if (!got.meta?.surround || ![H, C, T, la].every(Number.isFinite)) return null;
    const vc = { surround: got.meta.surround, la: Math.max(1e-6, la), white: got.meta?.white ?? 'd65' };
    return fmtColor('xyz-d65', evalHctVcJs(((H % 360) + 360) % 360, Math.max(0, C), Math.max(0, Math.min(100, T)), vc));
  }
  if (name === '--gamut-minde-3d') {
    const col = parseStaticColor(map.get('--gamut-in'));
    const wl = parseStaticNum(map.get('--gamut-wl'), 1);
    if (!col || !Number.isFinite(wl) || !(wl > 0)) return null;
    const lin = mv3(M_XYZ65_SRGB, col.xyz65);
    if (inUnitCube(lin, 1e-6)) return fmtColor('srgb', lin.map((v) => clamp01(linToSrgb(clamp01(v)))), col.alpha);
    const S = gamutSpace('srgb');
    const res = certifiedMinDeltaE(S, targetOf(S, lin), { weight: wl, clip: lin });
    return fmtColor('srgb', res.x.map((v) => clamp01(linToSrgb(clamp01(v)))), col.alpha);
  }
  if (name === '--gamut-ciede2000-fit') {
    const col = parseStaticColor(map.get('--gamut-in'));
    if (!col) return null;
    const lin = mv3(M_XYZ65_SRGB, col.xyz65);
    if (inUnitCube(lin, 1e-6)) return fmtColor('srgb', lin.map((v) => clamp01(linToSrgb(clamp01(v)))), col.alpha);
    const res = exactMinDe2000('srgb', xyz65ToLab(col.xyz65));
    return fmtColor('srgb', res.e.map(clamp01), col.alpha);
  }
  if (name === '--gamut-cam16-fit') {
    const col = parseStaticColor(map.get('--gamut-in'));
    return col ? staticCam16Fit(col.xyz65, col.alpha) : null;
  }
  if (name === '--gamut-apca-text') {
    const bg = parseStaticColor(map.get('--gamut-bg'));
    const fg = parseStaticColor(map.get('--gamut-fg') ?? '#eb2d2d');
    const lc = parseStaticNum(map.get('--gamut-lc'), 60);
    const sev = parseStaticNum(map.get('--gamut-severity'), 1);
    return bg && fg && Number.isFinite(lc) && Number.isFinite(sev) ? staticApcaText(bg, fg, lc, sev) : null;
  }
  if (name === '--gamut-wcag-cvd') {
    const bg = parseStaticColor(map.get('--gamut-bg'));
    const fg = parseStaticColor(map.get('--gamut-fg') ?? '#eb2d2d');
    const ratio = parseStaticNum(map.get('--gamut-ratio'), 4.5);
    const sev = parseStaticNum(map.get('--gamut-severity'), 1);
    return bg && fg && Number.isFinite(ratio) && Number.isFinite(sev) ? staticWcagCvd(bg, fg, ratio, sev) : null;
  }
  if (name === '--gamut-brand-repair') {
    const inC = parseStaticColor(map.get('--gamut-in'));
    const bg = parseStaticColor(map.get('--gamut-bg') ?? '#ffffff');
    const peer = parseStaticColor(map.get('--gamut-peer') ?? '#eab308');
    const lc = parseStaticNum(map.get('--gamut-lc'), 60);
    const sep = parseStaticNum(map.get('--gamut-sep'), 0.16);
    const sev = parseStaticNum(map.get('--gamut-severity'), 1);
    return inC && bg && peer && [lc, sep, sev].every(Number.isFinite) ? staticBrandRepair(inC, bg, peer, lc, sep, sev) : null;
  }
  if (name === '--gamut-paint-unmix') {
    const inC = parseStaticColor(map.get('--gamut-in'));
    const defs = ['#1c3cbe', '#f5dc20', '#d62d84', '#f9f9f7'];
    const ps = defs.map((d, i) => parseStaticColor(map.get(`--gamut-${i + 1}`) ?? d));
    return inC && ps.every(Boolean) ? staticPaintUnmix(inC, ps) : null;
  }
  if (name === '--gamut-lut-filmic' || name === '--gamut-lut-cine' || name === '--gamut-lut-kodak') {
    const col = parseStaticColor(map.get('--gamut-in'));
    return col ? staticEvalLut(name.slice(12), col) : null;
  }
  if (name === '--gamut-kelvin') {
    const tS = map.get('--gamut-temp'), dS = map.get('--gamut-duv');
    const T = tS === undefined ? 6500 : NUMBER.test(tS) ? parseFloat(tS) : NaN;
    const duv = dS === undefined ? 0 : NUMBER.test(dS) ? parseFloat(dS) : NaN;
    return [T, duv].every(Number.isFinite) ? fmtColor('xyz-d65', evalKelvinJs(T, duv).xyz) : null;
  }
  if (name === '--gamut-adapt') {
    const col = parseStaticColor(map.get('--gamut-in'));
    if (!col) return null;
    const fromArg = got.meta?.from ?? (got.meta?.fromCss ? parseStaticColor(got.meta.fromCss)?.xyz65 : 'd65');
    const toArg = got.meta?.to ?? (got.meta?.toCss ? parseStaticColor(got.meta.toCss)?.xyz65 : 'd50');
    if (!fromArg || !toArg) return null;
    return fmtColor('xyz-d65', evalAdaptJs(col.xyz65, fromArg, toArg), col.alpha);
  }
  if (name === '--gamut-cvd-sim') {
    const col = parseStaticColor(map.get('--gamut-in'));
    if (!col || !got.meta?.cvd) return null;
    const sevS = map.get('--gamut-severity');
    const sev = sevS === undefined ? 1 : NUMBER.test(sevS) ? parseFloat(sevS) : NaN;
    if (!Number.isFinite(sev)) return null;
    return fmtColor('srgb-linear', evalCvdSimJs(mv3(M_XYZ65_SRGB, col.xyz65), got.meta.cvd, sev), col.alpha);
  }
  if (name === '--gamut-delta-e') {
    const a = parseStaticColor(map.get('--gamut-de-a')), b = parseStaticColor(map.get('--gamut-de-b'));
    if (!a || !b) return null;
    const out = got.out ?? '--gamut-de2000';
    if (out === '--gamut-deok') {
      const okA = xyz65ToOklab(a.xyz65), okB = xyz65ToOklab(b.xyz65);
      return fmtNum(Math.hypot(okA[0] - okB[0], okA[1] - okB[1], okA[2] - okB[2]));
    }
    const labA = xyz65ToLab(a.xyz65), labB = xyz65ToLab(b.xyz65);
    if (out === '--gamut-de76') return fmtNum(Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]));
    return fmtNum(ciede2000Js(labA, labB));
  }
  if (name === '--gamut-contrast-score') {
    const fg = parseStaticColor(map.get('--gamut-fg')), bg = parseStaticColor(map.get('--gamut-bg'));
    if (!fg || !bg) return null;
    const res = evalContrastScoreJs(xyz65ToTarget(fg.xyz65, 'srgb').map(clamp01), xyz65ToTarget(bg.xyz65, 'srgb').map(clamp01));
    return fmtNum((got.out ?? '--gamut-wcag') === '--gamut-apca' ? res.apca : res.wcag);
  }
  if (name === '--gamut-soft-proof') {
    const col = parseStaticColor(map.get('--gamut-in'));
    const press = got.meta?.press ?? 'fogra39';
    const gcr = parseStaticNum(map.get('--gamut-gcr'), 0.5);
    const tacRaw = map.get('--gamut-tac');
    const tac = tacRaw === undefined ? null : parseStaticNum(tacRaw, NaN);
    const bpc = parseStaticNum(map.get('--gamut-bpc'), 0);
    const paperSim = parseStaticNum(map.get('--gamut-paper-sim'), 0);
    if (!col || ![gcr, bpc, paperSim].every(Number.isFinite) || (tac !== null && !Number.isFinite(tac))) return null;
    const res = solveSoftProofJs(mv3(M_XYZ65_SRGB, col.xyz65), { press, gcr, tac, bpc, paperSim });
    return fmtColor('srgb-linear', res.lin, col.alpha);
  }
  if (name === '--gamut-spectral-31') {
    const illuminant = got.meta?.illuminant ?? 'd65';
    if (illuminant === 'kelvin') return null; // reads ambient --gamut-kelvin
    const col = parseStaticColor(map.get('--gamut-in'));
    const m1 = parseStaticNum(map.get('--gamut-metamer-1'), 0);
    const m2 = parseStaticNum(map.get('--gamut-metamer-2'), 0);
    const m3 = parseStaticNum(map.get('--gamut-metamer-3'), 0);
    if (!col || ![m1, m2, m3].every(Number.isFinite)) return null;
    const R31 = upsampleSpectral31Js(mv3(M_XYZ65_SRGB, col.xyz65), { m1, m2, m3 });
    return fmtColor('srgb-linear', evalSpectral31Js(R31, { illuminant }).lin, col.alpha);
  }
  if (name === '--gamut-alpha') {
    const col = parseStaticColor(map.get('--gamut-in'));
    if (!col) return null;
    const aS = map.get('--gamut-alpha-value');
    const a = aS === undefined ? col.alpha : parseStaticAlpha(aS)?.v;
    if (!Number.isFinite(a)) return null;
    if (col.space === 'hsl') return fmtColor('srgb', hslToSrgb(col.coords), a);
    if (col.space === 'hwb') return fmtColor('srgb', hwbToSrgb(col.coords), a);
    return fmtColor(col.space, col.coords, a);
  }
  if (name === '--gamut-color-layers') {
    const layers = [];
    for (let i = 1; i <= 6; i++) {
      const s = map.get(`--gamut-${i}`);
      if (s === undefined) continue;
      const c = parseStaticColor(s);
      if (!c) return null;
      layers.push([xyz65ToTarget(c.xyz65, 'srgb'), c.alpha]);
    }
    if (!layers.length) return null;
    // Composite bottom-to-top (layer 1 on top of layer 2 ... on top of layer N)
    let [r, g, b] = layers[layers.length - 1][0], a = layers[layers.length - 1][1];
    for (let i = layers.length - 2; i >= 0; i--) {
      const [[sr, sg, sb], sa] = layers[i];
      const ao = sa + a * (1 - sa);
      if (ao > 1e-12) {
        r = (sa * sr + (1 - sa) * a * r) / ao;
        g = (sa * sg + (1 - sa) * a * g) / ao;
        b = (sa * sb + (1 - sa) * a * b) / ao;
      } else { r = g = b = 0; }
      a = ao;
    }
    return fmtColor('srgb', [r, g, b], a);
  }
  return null;
}

export function compile(css, { from, all = false, staticFold = false } = {}) {
  const root = postcss.parse(css, { from });
  const scopeN = parseInt(hashKey((from ? `${from}\0` : '') + css).slice(0, 5), 36);
  const scope = String.fromCharCode(97 + (scopeN % 26), 97 + (Math.floor(scopeN / 26) % 26));
  const hasAmbientTarget = /--gamut-target\s*:/.test(css);
  const hasAmbientHeadroom = /--gamut-headroom\s*:/.test(css);
  const ctx = {
    scope, hasAmbientTarget, hasAmbientHeadroom,
    refused: [], head: [], by: {}, calls: 0, folded: 0, slotId: 0, hoisted: 0, deduped: 0,
    usedHoistIds: new Set(), hoistFitMap: new Map(), hoistFitList: [],
    hoistGradMap: new Map(), hoistPalMap: new Map(), hoistPalList: [],
    hoistPartMap: new Map(), hoistPartDecls: [], hoistPartAt: new Map(),
    hoistBodyDecls: [], hoistBodyAllDecls: [], hoistBodyAt: new Map(),
    hoistedOuts: new Set(), localFit: new Map(), localFitKeys: new Map(),
    localPal: new Map(), localPalKeys: new Map(), localPartKeys: new Map(), ruleEpoch: new Map(),
    localAt: new Map(), localParent: new Map(),
  };

  root.walkDecls((d) => {
    if (d.prop.startsWith('--') && !d.prop.startsWith('--gamut--')) {
      ctx.ruleEpoch.set(d.parent, (ctx.ruleEpoch.get(d.parent) ?? 0) + 1);
    }
    const starts = scanCssFunctionCalls(d.value, (key) => Object.prototype.hasOwnProperty.call(FUNCTIONS, key));
    if (!starts.length) return;
    const where = `${d.source?.input.file ? d.source.input.file + ':' : ''}${d.source?.start?.line ?? '?'}`;
    const st = {
      value: d.value, sid: ctx.slotId, dCalls: 0, dFolded: 0, dDeduped: 0,
      add: [], props: [], count: {}, pendingOuts: new Set(), pendingIds: new Set(),
      pendingHoistFits: [], pendingHoistGrads: [], pendingHoistPals: [], pendingHoistParts: [],
      pendingLocalFits: [], pendingLocalPals: [], pendingLocalParts: [], pendingLocalAt: [], pendingLocalParent: [],
    };
    const spans = starts.map(([at, , openIdx]) => [at, callAt(st.value, at, openIdx)?.end ?? at]);
    for (const [at, name, openIdx] of starts.reverse()) {
      const c = callAt(st.value, at, openIdx); if (!c) { ctx.refused.push(`${where}: an unclosed ${name}(`); return; }
      const inner = spans.some(([a, e]) => a < at && e > at);
      const f = FUNCTIONS[name], got = f.read(c.args, { all: all && !inner });
      if (got === null) continue;
      if (got.refuse) { ctx.refused.push(`${where}: ${name}(${c.args}): ${got.refuse}`); return; }
      if (d.parent.type !== 'rule') { ctx.refused.push(`${where}: ${name}() outside a style rule`); return; }
      const amb = got.targetVariant ? (f.ambient ?? []).filter((a) => a !== '--gamut-target') : (f.ambient ?? []);
      const ambientBlocked = (ctx.hasAmbientTarget && amb.includes('--gamut-target'))
        || (ctx.hasAmbientHeadroom && amb.includes('--gamut-headroom'));
      let rep = staticFold && !ambientBlocked ? tryStaticFold(name, got) : null;
      if (rep !== null) {
        st.dFolded++;
      } else {
        const onRoot = isRootRule(d.parent) && inTopScope(d);
        if (got.fit || got.gradient) rep = rewriteFitOrGradientCall(ctx, d, st, got, onRoot);
        else if (got.palette) rep = rewritePaletteCall(ctx, d, st, got, onRoot);
        else {
          const res = rewriteGenericPartCall(ctx, d, st, name, f, got, onRoot, where);
          if (res.refuse) { ctx.refused.push(res.refuse); return; }
          rep = res.rep;
        }
      }
      st.dCalls++;
      st.count[name] = (st.count[name] ?? 0) + 1;
      st.value = `${st.value.slice(0, at)}${rep}${st.value.slice(c.end)}`;
    }
    if (st.dCalls) {
      ctx.folded += st.dFolded;
      commitDeclState(ctx, d, st);
    }
  });

  const { refused, head, by, calls, folded, hoisted, deduped, hoistFitList, hoistPalList, hoistPartDecls, hoistPartAt, hoistBodyDecls, hoistBodyAllDecls, hoistBodyAt, localFit, localPal, localAt, localParent } = ctx;

  const wrapChain = (chain, sel, decls) => chain.reduceRight((inner, [n, p]) => `@${n} ${p} { ${inner} }`, `${sel} { ${decls.join(' ')} }`);
  // Local follow-up blocks (in reverse insertion order via rule.after so source order matches)
  for (const [rule, am] of localAt) {
    const blocks = [...am.values()].map((a) => wrapChain(a.chain, rule.selector, a.decls));
    for (const b of blocks.reverse()) rule.after(postcss.parse(b));
  }
  for (const [rule, list] of localParent) {
    let anchor = rule;
    while (anchor.parent && anchor.parent.type === 'rule') anchor = anchor.parent;
    const pBlocks = [];
    for (const { parentSel, pDecls, pAt } of list) {
      pBlocks.push(`${parentSel} { ${pDecls.join(' ')} }`);
      for (const a of pAt) pBlocks.push(wrapChain(a.chain, parentSel, a.decls));
    }
    for (const b of pBlocks.reverse()) anchor.after(postcss.parse(b));
  }
  for (const [rule, list] of localPal) {
    const fullSel = resolveFullSelector(rule);
    const { local: blocks, outer } = emitPaletteGroup(rule.selector, list, head, false, fullSel);
    let after = rule;
    for (const b of blocks) {
      const parsed = postcss.parse(b);
      const last = parsed.last;
      after.after(parsed);
      if (last) after = last;
    }
    if (outer.length) {
      let anchor = rule;
      while (anchor.parent && anchor.parent.type === 'rule') anchor = anchor.parent;
      const target = anchor === rule ? after : anchor;
      for (const b of outer.reverse()) target.after(postcss.parse(b));
    }
  }
  for (const [rule, list] of localFit) {
    const blocks = emitFitGroup(rule.selector, list, head);
    for (const b of blocks.reverse()) rule.after(postcss.parse(b));
  }

  // Hoisted :root blocks: base decls + fallbacks first, then @supports/@media overrides, then palette & fit groups
  const hoistBlocks = [];
  const rootBase = [
    ...hoistPartDecls,
    ...hoistPalList.map((h) => `--gamut-out_${h.k}: ${h.color};`),
    ...hoistFitList.map((h) => `--gamut-out_${h.k}: ${h.input};`),
  ];
  if (rootBase.length) hoistBlocks.push(`:root { ${rootBase.join(' ')} }`);
  for (const a of hoistPartAt.values()) hoistBlocks.push(wrapChain(a.chain, ':root', a.decls));
  if (hoistBodyAllDecls.length) hoistBlocks.push(`body { ${hoistBodyAllDecls.join(' ')} }`);
  if (hoistBodyDecls.length) hoistBlocks.push(`@supports not ${IF_COND} { body { ${hoistBodyDecls.join(' ')} } }`);
  for (const a of hoistBodyAt.values()) hoistBlocks.push(wrapChain(a.chain, 'body', a.decls));
  if (hoistPalList.length) hoistBlocks.push(...emitPaletteGroup(':root', hoistPalList, head, true).local);
  if (hoistFitList.length) hoistBlocks.push(...emitFitGroup(':root', hoistFitList, head));

  const uniqueHead = [...new Set(head)];
  const out = (uniqueHead.length ? uniqueHead.join('\n') + '\n' : '') + (hoistBlocks.length ? hoistBlocks.join('\n') + '\n' : '') + root.toString();
  return { css: out, calls, folded, hoisted, deduped, by, refused, bytes: { in: css.length, out: out.length } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const staticFold = args.includes('--fold') || !args.includes('--no-fold') && args.includes('--static-fold');
  const file = args.find((a) => !a.startsWith('-'));
  if (!file) { console.error('usage: node syntax.mjs [--fold] in.css > out.css'); process.exit(2); }
  const r = compile(readFileSync(file, 'utf8'), { from: file, staticFold });
  for (const line of r.refused) console.error(`refused ${line}`);
  process.stdout.write(r.css);
  console.error(`${r.calls} call(s) (${Object.entries(r.by).map(([k, v]) => `${k} ${v}`).join(', ')})${r.folded ? `, ${r.folded} folded` : ''}${r.hoisted ? `, ${r.hoisted} hoisted` : ''}${r.deduped ? `, ${r.deduped} deduped` : ''}: ${r.bytes.in} bytes in, ${r.bytes.out} out`);
  process.exit(r.refused.length ? 1 : 0);
}
