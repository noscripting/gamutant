// Pure-JS static constant folding and 5-gamut profile-conditioned folding for gamutant's stylesheet compiler.
// Loaded lazily by scripts/syntax.mjs so cold imports and dynamic-only compilations pay zero parse/load cost.
// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { MACHADO_MATRICES, WCAG_WEIGHTS, APCA_WEIGHTS } from './common.mjs';
import { evalKelvinJs } from './kelvin.mjs';
import { evalAdaptJs } from './adapt.mjs';
import { evalCvdSimJs } from './cvd-sim.mjs';
import { evalHdrToneJs } from './hdr-tone.mjs';
import { zcamViewingJs, zcamConeToXyz, evalZcamTransferJs, evalHkMatchJs, evalCam16VcForwardJs, evalCam16VcInverseJs, evalHctVcJs } from './zcam.mjs';
import { solveSoftProofJs } from './soft-proof-eval.mjs';
import { upsampleSpectral31Js, evalSpectral31Js } from './spectral-31.mjs';
import { evalIccCmykJs } from './icc-cmyk.mjs';
import { LUT_FORMULAS } from './lut.mjs';
import { ciede2000Js, evalContrastScoreJs } from './metrics.mjs';
import { gamutSpace, targetOf, certifiedMinDeltaE } from './active-set-gma.mjs';
import { exactMinDe2000 } from './ciede2000-collapse.mjs';
import { extendChain, clippedResponse, linearValue } from './linear-chain.mjs';

const PAINT_DATA = JSON.parse(readFileSync(new URL('../paint.json', import.meta.url), 'utf8'));
const CAM16_FACE_MLP = JSON.parse(readFileSync(new URL('../cam16-face.json', import.meta.url), 'utf8'));
const C2K_FACE_MLP = JSON.parse(readFileSync(new URL('../c2k-face.json', import.meta.url), 'utf8'));

let ColorCls;
try { const C0 = createRequire(import.meta.url)('colorjs.io'); ColorCls = C0.default ?? C0; } catch { ColorCls = null; }

// All 148 CSS Color 4 named colors (hex) so static color parsing works identically with or without colorjs.io.
export const CSS4_NAMED = Object.fromEntries((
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

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const PERCENT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?%$/i;
const SCHEME_COLOR = /\b(canvas|canvastext|linktext|visitedtext|activetext|buttonface|buttontext|buttonborder|field|fieldtext|highlight|highlighttext|selecteditem|selecteditemtext|mark|marktext|graytext|accentcolor|accentcolortext)\b/i;
const REL_UNIT = /(?:^|[\s(+-])(?:\d+\.?\d*|\.\d+)(?:em|ex|cap|ch|ic|lh|rlh|cq[whib]|cqmin|cqmax)\b/i;
const GRAD_HUES = new Set(['shorter', 'longer', 'increasing', 'decreasing']);
export const PROFILE_TARGETS = ['srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb'];

function skipCssString(s, i) {
  const q = s.charCodeAt(i++);
  while (i < s.length) {
    const c = s.charCodeAt(i++);
    if (c === 92) { if (i < s.length) i++; continue; }
    if (c === q) return i;
  }
  return i;
}
const cut = (s, at) => {
  const out = [];
  let depth = 0, cur = '';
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
  return out;
};

const M_XYZ65_SRGB = [[3.2409699419045226, -1.537383177570094, -0.4986107602930034], [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559], [0.05563007969699366, -0.20397695888897652, 1.0569715142428786]];
const M_D50_D65 = [[0.9554734527042182, -0.023098536874261423, 0.0632593086610217], [-0.028369706963208136, 1.0099954580058226, 0.021041398966943008], [0.012314001688319899, -0.020507696433477912, 1.3303659366080753]];
const M_SPACE_XYZ = {
  'display-p3': [[0.4865709486482162, 0.26566769316909306, 0.1982172852343625], [0.2289745640697488, 0.6917385218365064, 0.079286914093745], [0, 0.04511338185890264, 1.043944368900976]],
  'a98-rgb': [[0.5766690429101305, 0.1855582379065463, 0.1882286462349947], [0.29734497525053605, 0.6273635662554661, 0.07529145849399788], [0.02703136138641234, 0.07068885253582723, 0.9913375368376388]],
  rec2020: [[0.6369580483012914, 0.14461690358620832, 0.1688809751641721], [0.2627002120112671, 0.6779980715188708, 0.05930171646986196], [0, 0.028072693049087428, 1.060985057710791]],
  'prophoto-rgb': [[0.7977604896723027, 0.13518583717574031, 0.0313493495815248], [0.2880711282292934, 0.7118432178101014, 0.00008565396060525902], [0, 0, 0.8251046025104601]],
};
const mv3 = (m, v) => [m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2], m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2], m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2]];
const mm3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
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
const srgbToLin = (v) => {
  const a = Math.abs(v);
  return Math.sign(v) * (a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4);
};
const linToSrgb = (v) => {
  const a = Math.abs(v);
  return Math.sign(v) * (a <= 0.0031308 ? 12.92 * a : 1.055 * (a ** (1 / 2.4)) - 0.055);
};
const parseAngleDeg = (tok) => {
  if (tok === 'none') return 0;
  const n = parseFloat(tok);
  if (!Number.isFinite(n)) return NaN;
  if (tok.endsWith('rad')) return (n * 180) / Math.PI;
  if (tok.endsWith('grad')) return n * 0.9;
  if (tok.endsWith('turn')) return n * 360;
  return n;
};
const parseLabVal = (t, pctScale) => (t === 'none' ? 0 : t.endsWith('%') ? parseFloat(t) * pctScale : parseFloat(t));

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

const COLOR_FN_SPACES = new Set(['srgb', 'srgb-linear', 'display-p3', 'display-p3-linear', 'a98-rgb', 'prophoto-rgb', 'rec2020', 'xyz', 'xyz-d65', 'xyz-d50']);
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
const xyz65ToTargetLin = (xyz, target) => mv3(M_XYZ_SPACE[target], target === 'prophoto-rgb' ? mv3(M_D65_D50, xyz) : xyz);
const targetLinToXyz65 = (lin, target) => {
  if (target === 'srgb' || target === 'srgb-linear') return mv3(M_SRGB_XYZ65, lin);
  const xyz = mv3(M_SPACE_XYZ[target === 'display-p3-linear' ? 'display-p3' : target], lin);
  return target === 'prophoto-rgb' ? mv3(M_D50_D65, xyz) : xyz;
};
const xyz65ToTarget = (xyz, target) => xyz65ToTargetLin(xyz, target).map(TRANSFER[target].fromLin);
const targetToXyz65 = (rgb, target) => targetLinToXyz65(rgb.map(TRANSFER[target].toLin), target);
const inUnitCube = (v, eps = 0) => v[0] >= -eps && v[0] <= 1 + eps && v[1] >= -eps && v[1] <= 1 + eps && v[2] >= -eps && v[2] <= 1 + eps;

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
const fmtShort = (x) => fmtNum(x).replace(/^(-?)0\./, '$1.');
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

export function parseStaticColor(raw) {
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
    if (!COLOR_FN_SPACES.has(space)) return null;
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
export function paletteYellow(color, step, tone) {
  if (tone !== undefined && NUMBER.test(tone) && Math.abs(parseFloat(tone) - 99) >= 1e-4) return 0;
  if (tone === undefined && step !== undefined && NUMBER.test(step)) return 0;
  if (!/\b(var|calc|currentcolor|light-dark)\b/i.test(color) && !SCHEME_COLOR.test(color)) {
    const parsed = parseStaticColor(color);
    let lin = parsed ? mv3(M_XYZ65_SRGB, parsed.xyz65) : null;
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

// A hue can stay open even when *every* point on its circle is in gamut.
// Keep this recognizer deliberately smaller than the literal color parser.
// In particular, never parseFloat a calc(), an unknown unit or a partial token.
function hueCircle(input) {
  const body = /^oklch\((.*)\)$/i.exec(input)?.[1];
  if (!body) return null;
  const p = cut(body, ' ');
  if (p.length !== 3 || !p.slice(0, 2).every(s => /^(?:\d+|\d*\.\d+)%?$/.test(s))) return null;
  const l = parseFloat(p[0]) / (p[0].endsWith('%') ? 100 : 1);
  const c = parseFloat(p[1]) * (p[1].endsWith('%') ? .004 : 1);
  if (!(l > 0 && l < 1 && c > .00001 && c < .5)) return null;
  const angle = /^[+-]?(?:\d+|\d*\.\d+)(?:deg|rad|turn|grad)?$/i;
  const variable = /^var\(\s*--[\w-]+\s*(?:,\s*([^()]+))?\)$/i.exec(p[2]);
  if (variable ? variable[1] && !angle.test(variable[1].trim()) : !angle.test(p[2])) return null;
  return { l, c, live: !!variable, fallback: !!variable?.[1] };
}

// Each linear target channel is a weighted sum of (uL + va + wb)^3.
// Collect the common L^3 and L^2 terms before taking absolute values. Bound
// the linear form on the chroma disk by its norm, and the remaining square
// and cube terms separately. Interpolation stays in the lightness interval
// and below the larger chroma, even on a longer-hue arc.
function circleBounds(start, end, target) {
  const lo = Math.min(start.l, end.l), hi = Math.max(start.l, end.l);
  const c = Math.max(start.c, end.c);
  const xyz = target === 'prophoto-rgb' ? mm3(M_D65_D50, M_LMS_XYZ65) : M_LMS_XYZ65;
  return mm3(M_XYZ_SPACE[target], xyz).map(row => {
    let base = 0, a = 0, b = 0, tail = 0;
    for (let i = 0; i < 3; i++) {
      const [u, v, w] = M_OKLAB_LMS[i], x = row[i];
      const radius = c * Math.hypot(v, w);
      base += x * u ** 3;
      a += x * u * u * v;
      b += x * u * u * w;
      tail += Math.abs(x) * radius ** 2 * (3 * Math.abs(u) * hi + radius);
    }
    const error = 3 * hi * hi * c * Math.hypot(a, b) + tail;
    // Stay clear of float conversion noise at the cube faces.
    return [base * lo ** 3 - error, base * hi ** 3 + error];
  });
}

function circleFits(start, end, target) {
  return circleBounds(start, end, target).every(([l,h]) => l > .001 && h < .999);
}

const corners = (a,b) => Array.from({length:8}, (_, mask) =>
  a.map((v,i) => mask & (1 << i) ? b[i] : v));

// The box around a two-color sRGB mix encloses its linear RGB values
// because the transfer is monotone. Test its corners after conversion.
function mixBox(input) {
  const body = /^color-mix\(\s*in\s+srgb\s*,(.*)\)$/i.exec(input)?.[1];
  if (!body) return null;
  const parts = cut(body, ',').map(s => cut(s, ' '));
  if (parts.length !== 2 || !parts.every(([color]) => /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color))) return null;
  const pct = parts.flatMap(p => p.slice(1));
  if (pct.length !== 1) return null;
  const prop = /^clamp\(\s*0%\s*,\s*var\(\s*--[\w-]+\s*(?:,\s*(\d+(?:\.\d+)?%))?\)\s*,\s*100%\s*\)$/i.exec(pct[0]);
  if (!prop) return null;
  const [a,b] = parts.map(([s]) => parseStaticColor(s).coords);
  const point = t => a.map((v,i) => srgbToLin(v + t * (b[i] - v)));
  const points = n => Array.from({length:n}, (_,i) => corners(point(i/n),point((i+1)/n))).flat();
  const box = points(1).map(x => mv3(M_SRGB_XYZ65, x));
  return {
    fallback: !!prop[1], points,
    fits: target => box.every(xyz => xyz65ToTargetLin(xyz, target).every(v => v > .001 && v < .999)),
  };
}

export const toXYZMatrix=m=>mm3(M_SRGB_XYZ65,mm3(m,M_XYZ65_SRGB));
export const toLinearMatrix=m=>mm3(M_XYZ65_SRGB,mm3(m,M_SRGB_XYZ65));
export function spectralWeights(lamp,matrix) {
  const banks=clippedResponse(lamp);
  if (!banks) throw Error('Unexpected spectral basis');
  return pin=>linearValue({pin,banks,matrix,mm:mm3,opaque:true});
}

function chainDomain(input) {
  const mix = mixBox(input);
  if (mix) return mix;
  // Independent channel intervals have no mixing parameter to subdivide.
  const rgb = /^color\(\s*(srgb(?:-linear)?)\s+(.+)\)$/i.exec(input);
  if (rgb) {
    const decode = rgb[1].toLowerCase() === 'srgb' ? srgbToLin : x => x;
    const bounds = cut(rgb[2],' ').map(token => {
      if (NUMBER.test(token)) return [+token,+token];
      const body = /^clamp\((.*)\)$/i.exec(token)?.[1];
      const p = body && cut(body,',');
      if (p?.length !== 3 || !NUMBER.test(p[0]) || !NUMBER.test(p[2]) ||
          !/^var\(\s*--[\w-]+\s*,\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*\)$/i.test(p[1])) return null;
      // NaN reaches the channel as 0 in Chrome and WebKit even when

      return [Math.min(0,+p[0]),Math.max(+p[0],+p[2])];
    });
    if (bounds.length !== 3 || !bounds.every(p=>p && p[0]>=0 && p[0]<=p[1] && p[1]<=1)) return null;
    const box = corners(bounds.map(p=>decode(p[0])),bounds.map(p=>decode(p[1])));
    return { points: () => box, fallback: true, fixedBox: true };
  }
  const ring = hueCircle(input);
  if (!ring?.live || !circleFits(ring,ring,'srgb')) return null;
  const bounds = circleBounds(ring,ring,'srgb');
  const box = corners(bounds.map(p=>p[0]),bounds.map(p=>p[1]));
  return { points: () => box, fallback: ring.fallback, hue: true, fixedBox: true };
}

// Internal to the syntax compiler. No public caller assumptions.
function mappingRange(name, got) {
  if (name === '--gamut-spectral-31') {
    const src = new Map(got.set).get('--gamut-in');
    const ring = hueCircle(src);
    // A leading var() could supply "from" and make an rgb() relative.
    const absolute = /^rgba?\(\s*(?:[+.-]?\d|calc\(|clamp\()/i.test(src);
    return { unitRGB: absolute || !!mixBox(src) || !!ring && circleFits(ring, ring, 'srgb') };
  }
  const { fit, gradient } = got;
  const cam = name === '--gamut-cam16-fit', de = name === '--gamut-ciede2000-fit';
  if (!gradient && !fit && !cam && !de && name !== '--gamut-minde-3d') return null;
  if (fit && fit.method !== 'css') return null;
  if (!gradient && !fit && (got.set.length !== 1 || got.set[0][0] !== '--gamut-in')) return null;
  const input = gradient?.from ?? fit?.input ?? got.set[0][1];
  const start = hueCircle(input), end = gradient ? hueCircle(gradient.to) : start;
  const box = !gradient && !start && mixBox(input);
  if (!box && (!start || !end || !(start.live || end.live))) return null;
  // An absent CIEDE2000 input selects lch(55 110 40), outside this proof.
  if (de && !(box || start).fallback) return null;
  const target = (gradient ?? fit)?.target;
  const screen = target === 'screen';
  const targets = screen ? ['srgb', 'display-p3', 'rec2020'] : target ? [target] : PROFILE_TARGETS;
  if (!targets.every(t => box ? box.fits(t) : circleFits(start, end, t))) return null;
  const property = screen ? '--gamut--range-screen' : cam ? '--gamut--ptgt' : null;
  const space = property ? 'var(' + property + ')' : target ?? 'srgb-linear';
  // Reuse the reader's missing-hue substitutions. A single color needs
  // calc(h) so WebKit converts a missing hue as zero (Q3).
  const colors = gradient ? gradient.stops : [box ? input : 'oklch(from ' + input + ' l c calc(h))'];
  return { property, screen, colors: colors.map(s => 'color(from ' + s + ' ' + space + ' r g b)') };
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

export const isStaticColor = s => typeof s === "string" && !!parseStaticColor(s);

// Reconstruct cone coordinates at the two ends of an interval in dJ.
// Fixed C and h make each opponent input an affine function of Iz.
// Inverse PQ is monotone here. Each cone lies between its endpoints,
// even when a row of the final RGB transform has mixed signs.
export function zcamEnvelope(seed) {
  const xyz=parseStaticColor(seed).xyz65;
  const vc=zcamViewingJs();
  const columns=[0,1,2].map(i=>mv3(M_XYZ65_SRGB,zcamConeToXyz([0,1,2].map(k=>+(k===i)),vc)));
  const rows=columns.map((_,i)=>columns.map(c=>c[i]));
  const inverse=inv3(rows);
  const at=dj=>mv3(M_XYZ65_SRGB,evalZcamTransferJs(xyz,vc,vc,{edits:{dj}}).xyz);
  return {at,bound(a,b,upper) {
    const x=mv3(inverse,a),y=mv3(inverse,b);
    return rows.map(row=>row.reduce((s,w,i)=>s+(upper?Math.max:Math.min)(w*x[i],w*y[i]),0));
  }};
}

export function pathLab(s) {
  const c=parseStaticColor(s);
  if(c && c.alpha===1 && !c.none?.some(Boolean)) return xyz65ToOklab(c.xyz65);
}
export const labLinear=v=>mv3(M_XYZ65_SRGB,oklabToXyz65(v));

export function contrastLinear(s) {
  return mv3(M_XYZ65_SRGB,parseStaticColor(s).xyz65);
}

// A missing component, unlike an ordinary opaque endpoint, can take
// its value from the other end even at zero interpolation weight.
export function fixedEndpoints({from,to,target}) {
  // Partial component expressions belong to the range proof. Keep
  // its refusals for missing, malformed and unbounded components.
  const variable=/^var\(\s*--[\w-]+\s*\)$/;
  if (variable.test(to)) return {0:fixedEndpoint(from,target)};
  if (variable.test(from)) return {4:fixedEndpoint(to,target)};
}

function fixedEndpoint(input,target) {
  if (target==='screen') return null;
  const c=parseStaticColor(input);
  if (!c || c.alpha!==1 || c.none?.some(Boolean)) return null;
  const lch=colorToSpace(c,'oklch');
  if (lch.none.some(Boolean) || lch.coords[1]<1e-6) return null;
  if (!xyz65ToTarget(c.xyz65,target).every(v=>v>=-1e-6 && v<=1.000001)) return null;
  return staticFitGamut(c.xyz65,1,target);
}

function staticFitGradient(fromStr, toStr, hue, target) {
  const cA = parseStaticColor(fromStr), cB = parseStaticColor(toStr);
  if (!cA || !cB) return null;
  const a = colorToSpace(cA, 'oklch'), b = colorToSpace(cB, 'oklch');
  if (a.none[2] && !b.none[2]) { a.coords[2] = b.coords[2]; a.none[2] = false; }
  if (b.none[2] && !a.none[2]) { b.coords[2] = a.coords[2]; b.none[2] = false; }
  const stops = [];
  for (let k = 0; k < 5; k++) {
    const m = mixTwoInSpace(a, b, k / 4, 'oklch', hue);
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

// Exact WCAG 2.1 luminance + readable-text & contrast-color evaluators
const Y_COEFFS = M_SRGB_XYZ65[1];
const relLumLin = (lin) => Math.max(0, Y_COEFFS[0] * lin[0] + Y_COEFFS[1] * lin[1] + Y_COEFFS[2] * lin[2]);
const wcagRatio = (y1, y2) => (Math.max(y1, y2) + 0.05) / (Math.min(y1, y2) + 0.05);
const srgbOver = (top, topA, under) => [0, 1, 2].map((i) => topA * top[i] + (1 - topA) * under[i]);

function staticContrastColor(bgStr, ratioVal, tryStrs) {
  const bg = parseStaticColor(bgStr);
  if (!bg || bg.alpha < 1 - 1e-6) return null;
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

// Exact Ottosson Okhsl / Okhsv across sRGB, Display P3, A98 RGB, and Rec. 2020 (matching modules/spaces.mjs & modules/oklab.mjs)
const OK_K1 = 0.206, OK_K2 = 0.03, OK_K3 = (1 + OK_K1) / (1 + OK_K2);
const okToeInv = (x) => (x * x + OK_K1 * x) / (OK_K3 * (x + OK_K2));
const OK_RGB = [[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.7076147010]];
const OK_RT = [[-1.88170328, -0.80936493], [1.81444104, -1.19445276]];
const OK_K = [
  [1.19086277, 1.76576728, 0.59662641, 0.75515197, 0.56771245],
  [0.73956515, -0.45954404, 0.08285427, 0.12541070, 0.14503204],
  [1.35733652, -0.00915799, -1.15130210, -0.50559606, 0.00692167],
];
const OK_LMS_TO_LIN = {
  srgb: OK_RGB,
  'display-p3': mm3(M_XYZ_SPACE['display-p3'], M_LMS_XYZ65),
  'a98-rgb': mm3(M_XYZ_SPACE['a98-rgb'], M_LMS_XYZ65),
  rec2020: mm3(M_XYZ_SPACE.rec2020, M_LMS_XYZ65),
};
const okLabToLinWith = (W, L, a, b) => {
  const c = [L + 0.3963377774 * a + 0.2158037573 * b, L - 0.1055613458 * a - 0.0638541728 * b, L - 0.0894841775 * a - 1.2914855480 * b].map((x) => x * x * x);
  return W.map((w) => w[0] * c[0] + w[1] * c[1] + w[2] * c[2]);
};
const okLabToLinSrgb = (L, a, b) => okLabToLinWith(OK_RGB, L, a, b);
const okTargetOf = (t) => (t === 'display-p3' || t === 'a98-rgb' || t === 'rec2020' ? t : 'srgb');

function okCuspFor(a, b, target = 'srgb') {
  const g = okTargetOf(target);
  if (g === 'srgb') {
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
  const W = OK_LMS_TO_LIN[g];
  const ok = (S) => okLabToLinWith(W, 1, S * a, S * b).every((v) => v >= 0);
  let lo = 0, hi = 0.05;
  while (ok(hi) && hi < 5) { lo = hi; hi *= 1.5; }
  for (let i = 0; i < 55; i++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m; }
  const rgb = okLabToLinWith(W, 1, lo * a, lo * b);
  const L = Math.cbrt(1 / Math.max(...rgb));
  return [L, L * lo];
}

function okGetCs(L, a, b, target = 'srgb') {
  const g = okTargetOf(target);
  const W = OK_LMS_TO_LIN[g];
  const [Lc, Cc] = okCuspFor(a, b, g);
  let Cmax;
  if (-(Lc - L) <= 0) Cmax = (Cc * L) / Lc;
  else if (g === 'srgb') {
    const t = (Cc * (L - 1)) / (Lc - 1);
    const kl = 0.3963377774 * a + 0.2158037573 * b, km = -0.1055613458 * a - 0.0638541728 * b, ks = -0.0894841775 * a - 1.2914855480 * b;
    const [l_, m_, s_] = [L + t * kl, L + t * km, L + t * ks], c = [l_ ** 3, m_ ** 3, s_ ** 3];
    const d1 = [3 * kl * l_ * l_, 3 * km * m_ * m_, 3 * ks * s_ * s_], d2 = [6 * kl * kl * l_, 6 * km * km * m_, 6 * ks * ks * s_];
    const steps = OK_RGB.map((w) => {
      const r = w[0] * c[0] + w[1] * c[1] + w[2] * c[2] - 1, r1 = w[0] * d1[0] + w[1] * d1[1] + w[2] * d1[2], r2 = w[0] * d2[0] + w[1] * d2[1] + w[2] * d2[2];
      const u = r1 / (r1 * r1 - 0.5 * r * r2); return u >= 0 ? -r * u : Number.MAX_VALUE;
    });
    Cmax = t + Math.min(...steps);
  } else {
    let lo = 0, hi = Cc;
    for (let i = 0; i < 45; i++) {
      const m = (lo + hi) / 2;
      if (Math.max(...okLabToLinWith(W, L, m * a, m * b)) <= 1) lo = m; else hi = m;
    }
    Cmax = lo;
  }
  const Smax = Cc / Lc, Tmax = Cc / (1 - Lc), k = Cmax / Math.min(L * Smax, (1 - L) * Tmax);
  const Sm = 0.11516993 + 1 / (7.44778970 + 4.15901240 * b + a * (-2.19557347 + 1.75198401 * b + a * (-2.13704948 - 10.02301043 * b + a * (-4.24894561 + 5.38770819 * b + 4.69891013 * a))));
  const Tm = 0.11239642 + 1 / (1.61320320 - 0.68124379 * b + a * (0.40370612 + 0.90148123 * b + a * (-0.27087943 + 0.61223990 * b + a * (0.00299215 - 0.45399568 * b - 0.14661872 * a))));
  const Ca = L * Sm, Cb = (1 - L) * Tm;
  const Cmid = 0.9 * k * Math.sqrt(Math.sqrt(1 / (1 / Ca ** 4 + 1 / Cb ** 4)));
  const C0 = Math.sqrt(1 / (1 / (L * 0.4) ** 2 + 1 / ((1 - L) * 0.8) ** 2));
  return [C0, Cmid, Cmax];
}

function staticOkhsl(hDeg, s, l, target = 'srgb') {
  const g = okTargetOf(target);
  if (l >= 1) return fmtColor('srgb', [1, 1, 1]);
  if (l <= 0) return fmtColor('srgb', [0, 0, 0]);
  const a = Math.cos((hDeg * Math.PI) / 180), b = Math.sin((hDeg * Math.PI) / 180), L = okToeInv(clamp01(l));
  const [C0, Cmid, Cmax] = okGetCs(L, a, b, g);
  const sc = clamp01(s);
  let C;
  if (sc < 0.8) { const t = 1.25 * sc, k1 = 0.8 * C0, k2 = 1 - k1 / Cmid; C = (t * k1) / (1 - k2 * t); }
  else { const t = (sc - 0.8) / 0.2, k0 = Cmid, k1 = (0.2 * Cmid * Cmid * 1.25 * 1.25) / C0, k2 = 1 - k1 / (Cmax - Cmid); C = k0 + (t * k1) / (1 - k2 * t); }
  if (g === 'srgb') return fmtColor('srgb', okLabToLinSrgb(L, C * a, C * b).map((v) => clamp01(linToSrgb(v))));
  return fmtColor('oklab', [L, C * a, C * b]);
}

function staticOkhsv(hDeg, s, v, target = 'srgb') {
  const g = okTargetOf(target);
  const vc = clamp01(v), sc = clamp01(s);
  if (vc <= 0) return fmtColor('srgb', [0, 0, 0]);
  const a = Math.cos((hDeg * Math.PI) / 180), b = Math.sin((hDeg * Math.PI) / 180);
  const [Lc, Cc] = okCuspFor(a, b, g), Smax = Cc / Lc, Tmax = Cc / (1 - Lc), S0 = 0.5, k = 1 - S0 / Smax;
  const Lv = 1 - (sc * S0) / (S0 + Tmax - Tmax * k * sc), Cv = (sc * Tmax * S0) / (S0 + Tmax - Tmax * k * sc);
  let L = vc * Lv, C = vc * Cv;
  const Lvt = okToeInv(Lv), Cvt = (Cv * Lvt) / Lv, Lnew = okToeInv(L);
  C = (C * Lnew) / L; L = Lnew;
  const W = OK_LMS_TO_LIN[g];
  const scaleL = Math.cbrt(1 / Math.max(...okLabToLinWith(W, Lvt, a * Cvt, b * Cvt), 1e-12));
  if (g === 'srgb') return fmtColor('srgb', okLabToLinSrgb(L * scaleL, C * scaleL * a, C * scaleL * b).map((x) => clamp01(linToSrgb(x))));
  return fmtColor('oklab', [L * scaleL, C * scaleL * a, C * scaleL * b]);
}

function staticOkhslFrom(col, sArg, lArg, target = 'srgb') {
  const g = okTargetOf(target);
  const [L0, a0, b0] = xyz65ToOklab(col.xyz65);
  const C0 = Math.hypot(a0, b0);
  const aU = C0 > 1e-4 ? a0 / C0 : 1, bU = C0 > 1e-4 ? b0 / C0 : 0;
  let sOwn = 0;
  if (C0 > 1e-4 && L0 > 1e-4 && L0 < 1 - 1e-4) {
    const [C_0, Cmid, Cmax] = okGetCs(L0, aU, bU, g);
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
  const [C_0, Cmid, Cmax] = okGetCs(L, aU, bU, g);
  let C;
  if (s < 0.8) { const t = 1.25 * s, k1 = 0.8 * C_0, k2 = 1 - k1 / Cmid; C = (t * k1) / (1 - k2 * t); }
  else { const t = (s - 0.8) / 0.2, k0 = Cmid, k1 = (0.2 * Cmid * Cmid * 1.25 * 1.25) / C_0, k2 = 1 - k1 / (Cmax - Cmid); C = k0 + (t * k1) / (1 - k2 * t); }
  return fmtColor('oklab', [L, C * aU, C * bU], col.alpha);
}

// Exact Material 3 HCT / TonalPalette solver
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
function materialColor(channels, continuous) {
  const values=channels.map(v=>v/255);
  return continuous ? 'color(srgb '+values.join(' ')+')' : fmtColor('srgb',values);
}
const solveHctSrgb8 = (hue, chroma, tc, continuous) => {
  const { K, yFromL, n, z, c, nbb, aw, SD, LIN, PLANES } = HCT_ENV;
  const adapt = (x) => { const af = Math.abs(x) ** 0.42; return (Math.sign(x) * 400 * af) / (af + 27.13); };
  const unadapt = (x) => Math.sign(x) * Math.max(0, (27.13 * Math.abs(x)) / (400 - Math.abs(x))) ** (1 / 0.42);
  const delin = (x) => { const v = x / 100; return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055); };
  const toInt = (lin) => lin.map((x) => Math.min(255, Math.max(0, continuous ? delin(x) : Math.round(delin(x)))));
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
function staticPaletteStep(colorStr, scaleStr, stepStr, toneStr, continuous) {
  if (stepStr === undefined && toneStr === undefined) return null;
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
  return materialColor(solveHctSrgb8(hue, chroma, tVal, continuous), continuous);
}

const parseStaticNum = (s, def) => (s === undefined ? def : NUMBER.test(s) ? parseFloat(s) : NaN);
const parseStaticUnit = (s, def, pctScale = 1) => {
  if (s === undefined) return def;
  const t = s.trim().toLowerCase();
  if (t === 'none') return 0;
  if (PERCENT.test(t)) return (parseFloat(t) / 100) * pctScale;
  return NUMBER.test(t) ? parseFloat(t) : NaN;
};

function targetCuspAtHue(target, hueRad) {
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
    const [, a0, b0] = xyz65ToOklab(targetLinToXyz65(edge(0.5), target));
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
  return okCuspFor(ca, sa, 'srgb');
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

// 3D CAM16-UCS gamut mapper across all 5 RGB targets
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
function evalDeep1FaceMapJs(xyz65, alpha, target, mlp) {
  const e0 = xyz65ToTarget(xyz65, target);
  if (inUnitCube(e0, 1e-6)) return fmtColor(target, e0.map(clamp01), alpha);
  const g0 = xyz65ToTarget([M_SRGB_XYZ65[0][0], M_SRGB_XYZ65[1][0], M_SRGB_XYZ65[2][0]], target);
  const [r, g, b] = e0;
  const feat = [r, g, b, Math.abs(r), Math.abs(g), Math.abs(b), Math.abs(r - 1), Math.abs(g - 1), Math.abs(b - 1), g0[0], g0[1], g0[2]];
  const ex = [Math.max(0, -r), Math.max(0, -g), Math.max(0, -b), Math.max(0, r - 1), Math.max(0, g - 1), Math.max(0, b - 1)];
  const { H1, W1, b1, V, Ws } = mlp;
  const h1 = new Array(H1);
  for (let i = 0; i < H1; i++) {
    let s = b1[i];
    const row = W1[i];
    for (let j = 0; j < 12; j++) s += row[j] * feat[j];
    h1[i] = Math.max(0, s);
  }
  const eInf = Math.max(Math.abs(r - 0.5), Math.abs(g - 0.5), Math.abs(b - 0.5)) - 0.5;
  const gate = clamp01(30 * eInf);
  const out = [0, 1, 2].map((c) => {
    let d = 0, sk = clamp01(e0[c]);
    for (let i = 0; i < H1; i++) d += V[c][i] * h1[i];
    for (let j = 0; j < 6; j++) sk += Ws[c][j] * ex[j];
    return clamp01(sk + gate * d);
  });
  return fmtColor(target, out, alpha);
}
function staticCam16Fit(xyz65, alpha, target = 'srgb') {
  return evalDeep1FaceMapJs(xyz65, alpha, target, CAM16_FACE_MLP);
}

function staticContrastScore(fg, bg, outProp, target = 'srgb') {
  if (target === 'srgb') {
    const res = evalContrastScoreJs(xyz65ToTarget(fg.xyz65, 'srgb').map(clamp01), xyz65ToTarget(bg.xyz65, 'srgb').map(clamp01));
    return fmtNum(outProp === '--gamut-apca' ? res.apca : res.wcag);
  }
  const fgRgb = xyz65ToTarget(fg.xyz65, target).map(clamp01);
  const bgRgb = xyz65ToTarget(bg.xyz65, target).map(clamp01);
  if (outProp !== '--gamut-apca') {
    const yf = Math.max(0, targetToXyz65(fgRgb, target)[1]);
    const yb = Math.max(0, targetToXyz65(bgRgb, target)[1]);
    return fmtNum((Math.max(yf, yb) + 0.05) / (Math.min(yf, yb) + 0.05));
  }
  const soft = (y) => (y > 0.022 ? y : y + (0.022 - y) ** 1.414);
  const yt = soft(Math.max(0, targetLinToXyz65(fgRgb.map((v) => v ** 2.4), target)[1]));
  const yb = soft(Math.max(0, targetLinToXyz65(bgRgb.map((v) => v ** 2.4), target)[1]));
  if (Math.abs(yb - yt) < 0.0005) return '0';
  const sapc = yb > yt ? (yb ** 0.56 - yt ** 0.57) * 1.14 : (yb ** 0.65 - yt ** 0.62) * 1.14;
  if (Math.abs(sapc) < 0.1) return '0';
  return fmtNum((sapc > 0 ? sapc - 0.027 : sapc + 0.027) * 100);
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

export function tryStaticFold(name, got, { target = 'srgb', allowProfileScreenEdge = false, continuous = false } = {}) {
  if (got.fit) {
    const { input, target: ft, method } = got.fit;
    if (ft === 'screen') return null;
    const c = parseStaticColor(input);
    if (!c) return null;
    if (method === 'css') return staticFitGamut(c.xyz65, c.alpha, ft);
    if (method === 'adaptive') return staticFitGamutAdaptive(c.xyz65, c.alpha, ft);
    if (method === 'ray-trace') return staticFitGamutRayTrace(c.xyz65, c.alpha, ft);
    if (method === 'edge-seeker') return staticFitGamutEdgeSeeker(c.xyz65, c.alpha, ft);
    return null;
  }
  if (got.gradient) {
    const { from, to, hue, target: gt } = got.gradient;
    if (gt === 'screen') return null;
    return staticFitGradient(from, to, hue, gt);
  }
  if (got.palette) {
    const { color, scale, step, tone } = got.palette;
    return staticPaletteStep(color, scale, step, tone, continuous);
  }
  const map = new Map(got.set ?? []);
  if (name === '--gamut-screen-edge') {
    const effTarget = got.targetVariant ?? (allowProfileScreenEdge ? target : null);
    if (!effTarget) return null;
    const col = parseStaticColor(map.get('--gamut-in'));
    const rel = parseStaticNum(map.get('--gamut-rel'), 1);
    return col && Number.isFinite(rel) ? staticScreenEdge(col, rel, effTarget) : null;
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
    return [h, s, l].every(Number.isFinite) ? staticOkhsl(h, s, l, target) : null;
  }
  if (name === '--gamut-okhsl-from') {
    const col = parseStaticColor(map.get('--gamut-in'));
    if (!col) return null;
    const sS = map.get('--gamut-okhsl-s'), lS = map.get('--gamut-okhsl-l');
    const s = sS === undefined ? undefined : NUMBER.test(sS) ? parseFloat(sS) : NaN;
    const l = lS === undefined ? undefined : NUMBER.test(lS) ? parseFloat(lS) : NaN;
    if ((s !== undefined && !Number.isFinite(s)) || (l !== undefined && !Number.isFinite(l))) return null;
    return staticOkhslFrom(col, s, l, target);
  }
  if (name === '--gamut-okhsv') {
    const hS = map.get('--gamut-okhsv-h'), sS = map.get('--gamut-okhsv-s'), vS = map.get('--gamut-okhsv-v');
    const h = hS === undefined ? 0 : parseAngleDeg(hS);
    const s = sS === undefined ? 0 : PERCENT.test(sS) ? parseFloat(sS) / 100 : NUMBER.test(sS) ? parseFloat(sS) : NaN;
    const v = vS === undefined ? 1 : PERCENT.test(vS) ? parseFloat(vS) / 100 : NUMBER.test(vS) ? parseFloat(vS) : NaN;
    return [h, s, v].every(Number.isFinite) ? staticOkhsv(h, s, v, target) : null;
  }
  if (name === '--gamut-hct') {
    const h = parseStaticNum(map.get('--gamut-hct-h'), 0);
    const c = parseStaticNum(map.get('--gamut-hct-c'), 48);
    const t = parseStaticNum(map.get('--gamut-hct-t'), 50);
    return [h, c, t].every(Number.isFinite) ? materialColor(solveHctSrgb8(h, Math.max(0, c), t, continuous), continuous) : null;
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
    if (hrStr === undefined || !NUMBER.test(hrStr)) return null;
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
    if (!got.meta?.hasRoom) return null;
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
    const lin = xyz65ToTargetLin(col.xyz65, target);
    if (inUnitCube(lin, 1e-6)) return fmtColor(target, lin.map((v) => clamp01(TRANSFER[target].fromLin(clamp01(v)))), col.alpha);
    const S = gamutSpace(target);
    const res = certifiedMinDeltaE(S, targetOf(S, lin), { weight: wl, clip: lin });
    return fmtColor(target, res.x.map((v) => clamp01(TRANSFER[target].fromLin(clamp01(v)))), col.alpha);
  }
  if (name === '--gamut-ciede2000-fit') {
    const col = parseStaticColor(map.get('--gamut-in'));
    return col ? evalDeep1FaceMapJs(col.xyz65, col.alpha, target, C2K_FACE_MLP) : null;
  }
  if (name === '--gamut-cam16-fit') {
    const col = parseStaticColor(map.get('--gamut-in'));
    return col ? staticCam16Fit(col.xyz65, col.alpha, target) : null;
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
    return staticContrastScore(fg, bg, got.out ?? '--gamut-wcag', target);
  }
  if (name === '--gamut-soft-proof' || name === '--gamut-cmyk-from') {
    const col = parseStaticColor(map.get('--gamut-in'));
    const press = got.meta?.press ?? 'fogra39';
    const gcr = parseStaticNum(map.get('--gamut-gcr'), 0.5);
    const tacRaw = map.get('--gamut-tac');
    const tac = tacRaw === undefined ? null : parseStaticNum(tacRaw, NaN);
    const bpc = parseStaticNum(map.get('--gamut-bpc'), 0);
    const paperSim = parseStaticNum(map.get('--gamut-paper-sim'), 0);
    if (!col || ![gcr, bpc, paperSim].every(Number.isFinite) || (tac !== null && !Number.isFinite(tac))) return null;
    const res = solveSoftProofJs(mv3(M_XYZ65_SRGB, col.xyz65), { press, gcr, tac, bpc, paperSim, exact: false });
    if (name === '--gamut-cmyk-from') return fmtColor('srgb-linear', res.cmyk.slice(0,3), 1);
    return fmtColor('srgb-linear', res.lin, col.alpha);
  }
  if (name === '--gamut-spectral-31') {
    const illuminant = got.meta?.illuminant ?? 'd65';
    if (illuminant === 'kelvin') return null;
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

const PROFILE_THRESH = ['.45', '.53', '.607', '.696'];
function buildSignChannel(vs) {
  const c0 = (vs[0] + vs[4]) / 2;
  const terms = [];
  for (let j = 0; j < 4; j++) {
    const d = (vs[j + 1] - vs[j]) / 2;
    if (Math.abs(d) >= 5e-7) {
      terms.push(`${d >= 0 ? ' + ' : ' - '}${fmtShort(Math.abs(d))}*sign(x - ${PROFILE_THRESH[j]})`);
    }
  }
  if (!terms.length) return fmtShort(c0);
  return `calc(${fmtShort(c0)}${terms.join('')})`;
}

// Profile-conditioned static folding when a stylesheet declares ambient `--gamut-target`:
// precomputes all 5 RGB targets (srgb, display-p3, a98-rgb, rec2020, prophoto-rgb) at compile time and
// returns either a 0 B constant (when all 5 targets agree), a ~220 B 3-engine color(from ...) 5-gamut selector
// (handles BOTH inherited and same-element --gamut-target live switching in Chrome, WebKit, and Firefox),
// or a compact 5-gamut numeric selector map for --gamut-contrast-score().
function profileValue(name, got, { sameRuleTarget = null } = {}) {
  const isScreenEdge = name === '--gamut-screen-edge' && !got.targetVariant;
  const isNumeric = name === '--gamut-contrast-score';
  // Same-rule static --gamut-target on numeric contrast-score (or explicit static override)
  if (sameRuleTarget && isNumeric) {
    const v = tryStaticFold(name, got, { target: sameRuleTarget });
    return v !== null ? { kind: 'const', value: v } : null;
  }
  const vals = [];
  for (const target of PROFILE_TARGETS) {
    const v = tryStaticFold(name, got, { target, allowProfileScreenEdge: isScreenEdge });
    if (v === null) return null;
    vals.push(v);
  }
  if (isNumeric) {
    const nums = vals.map(Number);
    if (nums.every((n) => Number.isFinite(n) && Math.abs(n - nums[0]) < 1e-4)) {
      return { kind: 'const', value: vals[0] };
    }
    return {
      kind: 'num-profile',
      values: Object.fromEntries(PROFILE_TARGETS.map((t, i) => [t, vals[i]])),
    };
  }
  const parsed = vals.map(parseStaticColor);
  if (parsed.some((c) => !c)) return null;
  const ref = parsed[0];
  const allSame = parsed.every((c) =>
    Math.abs(c.xyz65[0] - ref.xyz65[0]) < 1e-5
    && Math.abs(c.xyz65[1] - ref.xyz65[1]) < 1e-5
    && Math.abs(c.xyz65[2] - ref.xyz65[2]) < 1e-5
    && Math.abs(c.alpha - ref.alpha) < 1e-5,
  );
  if (allSame) return { kind: 'const', value: vals[0] };
  const tgtProp = isScreenEdge ? '--gamut--pstgt' : '--gamut--ptgt';
  const cx = buildSignChannel(parsed.map((c) => c.xyz65[0]));
  const cy = buildSignChannel(parsed.map((c) => c.xyz65[1]));
  const cz = buildSignChannel(parsed.map((c) => c.xyz65[2]));
  const alphas = parsed.map((c) => c.alpha);
  const alphaSame = alphas.every((a) => Math.abs(a - alphas[0]) < 1e-5);
  const aPart = alphaSame
    ? (alphas[0] >= 1 - 5e-7 ? '' : ` / ${fmtShort(alphas[0])}`)
    : ` / ${buildSignChannel(alphas)}`;
  return {
    kind: 'color-profile',
    tgtProp,
    needsMediaScreen: isScreenEdge,
    expr: `color(from color(var(${tgtProp}) 1 0 0) xyz ${cx} ${cy} ${cz}${aPart})`,
  };
}

const PROFILE_TGT_SYNTAX = PROFILE_TARGETS.join(' | ');

function sameRuleLiteralTarget(rule) {
  let val = null;
  rule.each((n) => {
    if (n.type === 'decl' && n.prop === '--gamut-target') val = n.value.trim().toLowerCase();
  });
  return val && PROFILE_TARGETS.includes(val) ? val : null;
}

function profileTgtProps(tgtProp, needsMediaScreen) {
  const base = `@property ${tgtProp}{syntax:'${PROFILE_TGT_SYNTAX}';inherits:false;initial-value:srgb}`;
  if (!needsMediaScreen) return [base];
  return [
    base,
    `@media (color-gamut:p3){@property ${tgtProp}{syntax:'${PROFILE_TGT_SYNTAX}';inherits:false;initial-value:display-p3}}`,
    `@media (color-gamut:rec2020){@property ${tgtProp}{syntax:'${PROFILE_TGT_SYNTAX}';inherits:false;initial-value:rec2020}}`,
  ];
}

// Keep the profile selector and range-specific output in the lazy module.
// With no declaration state this returns just the static profile as before.
export function tryProfileFold(name, got, opts = {}) {
  const { state: st, targetBlocked, rule, scope, ifCond } = opts;
  if (!st) return profileValue(name, got, opts);
  let rep = null;
  if (targetBlocked) {
    const pf = profileValue(name, got, { sameRuleTarget: sameRuleLiteralTarget(rule) });
    if (pf?.kind === 'const') {
      rep = pf.value;
      st.dFolded++;
    } else if (pf?.kind === 'color-profile') {
      st.props.push(...profileTgtProps(pf.tgtProp, pf.needsMediaScreen));
      st.profileTgtProps.add(pf.tgtProp);
      rep = pf.expr;
      st.dFolded++;
    } else if (pf?.kind === 'num-profile') {
      const k = `${scope}${++st.sid}`;
      const outVar = `--gamut-out_${k}`;
      const baseV = pf.values.srgb;
      const diffEntries = Object.entries(pf.values).filter(([t, v]) => t !== 'srgb' && v !== baseV);
      st.add.push([outVar, baseV]);
      const ifBranches = diffEntries.map(([t, v]) => `style(--gamut-target:${t}):${v}`).join(';');
      st.pendingLocalAt.push({
        chain: [['supports', ifCond]],
        decls: [`${outVar}:if(${ifBranches};else:${baseV});`],
      });
      for (const [t, v] of diffEntries) {
        st.pendingLocalAt.push({
          chain: [['supports', `not ${ifCond}`], ['container', `style(--gamut-target:${t})`]],
          decls: [`${outVar}:${v};`],
        });
      }
      rep = `var(${outVar})`;
      st.dFolded++;
    }
  }
  if (rep !== null) return rep;
  if (opts.inner || st.chains || name==='--gamut-spectral-31' && got.set.length>1) {
    rep = extendChain(name, got, opts, {
      domain: chainDomain, profiles: PROFILE_TARGETS, profileTgtProps, cut,
      linear: srgbToLin, xyz: M_SRGB_XYZ65, rgb: M_XYZ65_SRGB, target: xyz65ToTargetLin,
      parse: parseStaticColor, mv: mv3, mm: mm3,
    });
    if (rep !== null) return rep;
  }
  const range = mappingRange(name, got);
  if (range?.unitRGB !== undefined) {
    got.unitRGB = range.unitRGB || st.knownSRGB.has(new Map(got.set).get('--gamut-in'));
  } else if (range) {
    if (range.property) {
      st.props.push(...profileTgtProps(range.property, range.screen));
      if (!range.screen) st.profileTgtProps.add(range.property);
    }
    // Keep the output barrier. A missing variable or an invalid
    // substitution must not invalidate the consuming declaration.
    rep = range.colors.map(value => {
      const out = '--gamut-out_' + scope + ++st.sid;
      st.props.push("@property " + out + "{syntax:'<color>';inherits:true;initial-value:transparent}");
      st.add.push([out, value]);
      return 'var(' + out + ')';
    }).join(', ');
    if (got.fit?.target === 'srgb') st.knownSRGB.add(rep);
  }
  return rep;
}

// Evaluate the same color conversions as the system role graph. Clamp
// in the destination space before and after the linear luminance repair.
export function systemSeed(brand,target) {
  const color=parseStaticColor(brand);
  if(!color || color.none.some(Boolean))throw Error('Invalid literal system brand');
  const [L,a,b]=xyz65ToOklab(color.xyz65);
  const C=Math.hypot(a,b), l=clamp01(L), alpha=clamp01(C);
  const scale=Math.min(1,alpha/.18)/Math.max(1e-5,alpha);
  const u=a*scale,v=b*scale;
  const fit=xyz=>xyz65ToTarget(xyz,target).map(clamp01);
  // Keep the final conversion in the engine. In particular WebKit
  // uses a different transfer function for Rec.2020. All inputs to
  // these relative colors are constants, without any custom properties.
  const paint=coords=>'color(from '+fmtColor('oklab',coords)+' '+target+' clamp(0,r,1) clamp(0,g,1) clamp(0,b,1))';
  const Y=([r,g,b])=>.2126*r+.7152*g+.0722*b;
  return {
    tone:(light,k)=>paint([light,u*k,v*k]),
    accent(boost,rotation,limit,dark) {
      const h=Math.atan2(b,a)+rotation*Math.PI/180;
      const xyz=oklabToXyz65([l,C*boost*Math.cos(h),C*boost*Math.sin(h)]);
      const linear=rgb=>xyz65ToTargetLin(targetToXyz65(rgb,target),'srgb');
      const src=linear(fit(xyz)), y=clamp01(Y(src));
      const m=Math.min(1,limit/Math.max(1e-6,dark?1-y:y));
      const rgb=fit(targetLinToXyz65(src.map(c=>c*m+(dark?1-m:0)),'srgb'));
      const coords=xyz65ToOklab(targetToXyz65(rgb,target));
      const gap=Y(linear(rgb))-.28;
      // Keep the native comparison at either decision boundary.
      return {coords,on:Math.abs(gap)<.001?null:gap>0?'black':'white'};
    },
    state(primary,v,alt,delta) {
      const gap=Math.hypot(...v.map((x,i)=>x-primary[i]))-.14;
      if(Math.abs(gap)<.001)return null;
      const [L,a,b]=gap<0?alt:v;
      return paint([L+delta,a,b]);
    },
  };
}
