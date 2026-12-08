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
import { GUARD, IF_SUPPORTS, IN0, SEED } from './modules/common.mjs';
import { A75, ADAPTIVE_TARGETS, CAP_SC, ES_ENC, FF_CAP, RAY_FAR, STEPS, adaptive, adaptiveConstants, edgeSeeker, hexBody, minde, rayTrace, secRows, secVals } from './modules/mapping.mjs';
import { GRAD_CIRC_K, gradientMinde } from './modules/mix.mjs';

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

// "a, f(b, c) d" cut at its top-level commas, spaces or slashes
const cut = (s, at) => { const out = []; let depth = 0, cur = '';
  const sep = (ch) => (at === ' ' ? /\s/.test(ch) : ch === at), keep = at !== ' ';
  for (const ch of s) {
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (!depth && sep(ch)) { if (cur.trim() || keep) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim() || keep) out.push(cur.trim());
  return out; };
// the call whose name starts at value[i]: its end and its arguments' text
const callAt = (value, i) => { const open = value.indexOf('(', i); let depth = 0;
  for (let j = open; j < value.length; j++) { if (value[j] === '(') depth++; else if (value[j] === ')' && !--depth) return { end: j + 1, args: value.slice(open + 1, j) }; }
  return null; };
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
  const set = [['--gamut-mix-count', String(items.length)]]; if (space) set.push(['--gamut-space', space]);
  for (const [i, item] of items.entries()) {
    // (a calc() of a percentage the compiler can't fold, one with a length in it, goes to the part as written: Chrome
    // and WebKit read it, Firefox 159 doesn't divide a percentage by 1% there, SPEC M1)
    const isPct = (w) => PERCENT.test(w) || (/^calc\(/i.test(w) && /%/.test(w));
    const words = cut(item, ' ').map(fold), pct = words.filter(isPct), rest = words.filter((w) => !isPct(w));
    if (pct.length > 1) return { refuse: `two percentages in "${item}"` };
    if (rest.length !== 1) return { refuse: `"${item}": a color and at most one written percentage` };
    set.push([`--gamut-mix-${i + 1}`, rest[0]]);
    if (pct.length && !PERCENT.test(pct[0])) set.push([`--gamut-mix-pct-${i + 1}`, `clamp(0%, ${pct[0]}, 100%)`]);
    else if (pct.length) { const p = parseFloat(pct[0]); if (!(p >= 0 && p <= 100)) return { refuse: `${pct[0]} is outside 0% to 100%` };
      set.push([`--gamut-mix-pct-${i + 1}`, String(p)]); }   // a number: Firefox doesn't read a percentage here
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
  const set = [['--gamut-mix-count', String(count)]];
  if (!paint) set.push(['--gamut-space', space]);
  for (let i = 0; i < count; i++) {
    const col = rest[2 * i], rawP = rest[2 * i + 1];
    set.push([`--gamut-mix-${i + 1}`, col]);
    if (!isOmitted(rawP)) {
      const folded = fold(rawP);
      if (PERCENT.test(folded)) {
        const p = parseFloat(folded);
        if (!(p >= 0 && p <= 100)) return { refuse: `${rawP} is outside 0% to 100%` };
        set.push([`--gamut-mix-pct-${i + 1}`, String(p)]);
      } else {
        set.push([`--gamut-mix-pct-${i + 1}`, folded]);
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
    set.push([`--gamut-hdr-${i + 1}`, rest[0]]); if (n.length) set.push([`--gamut-hdr-h${i + 1}`, n[0]]);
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
let fitCache;
function fitData() {
  if (fitCache) return fitCache;
  const m = minde(), gm = gradientMinde(), ad = adaptive(), rt = rayTrace(), es = edgeSeeker();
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

function emitFitTagSetup(method, target, tag, data, { mainDecls, p3Decls, r20Decls }) {
  const { m, gm, ad, rt, kc, sv, kcDecls, adHx0, adHxA98, esHx0, esHxA98 } = data;
  const renT = (t) => t.replace(/--gamut-[a-zA-Z0-9_-]+/g, (n) => `${n}_${tag}`);
  const g = target === 'screen' ? 'srgb' : target;
  if (method === 'grad') {
    mainDecls.push(renT(`--gamut--glin: ${fitLinOf(g)}; --gamut--ck: ${GRAD_CIRC_K[g]};`));
    for (const d of gm.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'prophoto-rgb') for (const d of gm.prophotoHelperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT(`--gamut--glin: display-p3-linear; --gamut--ck: ${GRAD_CIRC_K['display-p3']};`));
      r20Decls.push(renT(`--gamut--glin: rec2020; --gamut--ck: ${GRAD_CIRC_K.rec2020};`));
    }
    return;
  }
  if (method === 'css') {
    mainDecls.push(renT(`--gamut--lin: ${fitLinOf(g)}; --gamut--cap-sc: ${CAP_SC[g]};${target === 'prophoto-rgb' && m.prophotoParams ? ` ${m.prophotoParams}` : ''}`));
    for (const d of m.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'prophoto-rgb') for (const d of m.prophotoHelperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT(`--gamut--lin: display-p3-linear; --gamut--cap-sc: ${CAP_SC['display-p3']};`));
      r20Decls.push(renT(`--gamut--lin: rec2020; --gamut--cap-sc: ${CAP_SC.rec2020};`));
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
  mainDecls.push(`--gamut-in_${k}: ${input};`, `--gamut--in0_${k}: ${ren(IN0)};`);
  if (method === 'grad') {
    mainDecls.push(ren('--gamut--src: oklch(from var(--gamut--in0) round(l, 0.000001) calc(min(c, var(--gamut--ck)) * max(0, sign(l * (1 - l)))) h / none);'));
    for (const d of gm.decls) mainDecls.push(ren(d));
    mainDecls.push(ren(`--gamut--t2: ${gm.t2Color};`));
    const out = target === 'prophoto-rgb'
      ? gm.outVar.replace('var(--gamut--cs, var(--gamut--t2))', gm.prophotoCs)
      : gm.outVar.replace('var(--gamut--cs, var(--gamut--t2))', 'var(--gamut--t2)');
    mainDecls.push(`--gamut-out_${k}: ${ren(out)};`);
    return;
  }
  if (method === 'css') {
    mainDecls.push(ren('--gamut--src: oklab(from oklab(from var(--gamut--in0) l a b / calc(var(--gamut--cap-sc) * max(0, sign(l * (1 - l))))) round(l, 0.000001) calc(a * alpha) calc(b * alpha) / none);'));
    const ppDecls = m.prophotoFnDecls ?? m.prophotoDecls;
    const cssDecls = target === 'prophoto-rgb' && ppDecls ? ppDecls : m.decls;
    const cssOut = target === 'prophoto-rgb' && m.prophotoCs
      ? (m.prophotoOut ? m.prophotoOut.replace('var(--gamut--cs)', m.prophotoCs.replace('var(--gamut--t2)', m.prophotoT2 ?? m.t2Color)) : m.outVar.replace('var(--gamut--cs, var(--gamut--t2))', m.prophotoCs.replace('var(--gamut--t2)', m.prophotoT2 ?? m.t2Color)))
      : m.out;
    for (const d of cssDecls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}: ${ren(cssOut)};`);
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
  const objs = { css: data.m, grad: { ...data.gm, regs: ['--gamut--e'] }, adaptive: data.ad, 'ray-trace': data.rt, 'edge-seeker': data.es };
  const regColor = (name, inh = false) => `@property ${name} { syntax: '<color>'; inherits: ${inh}; initial-value: ${inh ? 'transparent' : 'black'}; }`;
  const rename = (text, k, regSet, tag) => text
    .replaceAll(SEED, 'var(--gamut-in)')
    .replace(/--gamut-[a-zA-Z0-9_-]+/g, (name) => (regSet.has(name) ? `${name}_${k}` : `${name}_${tag}`));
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
    const regSet = new Set(['--gamut-in', '--gamut-out', '--gamut--in0', '--gamut--src', '--gamut--t2', '--gamut--ad-ex', '--gamut--ad-lpf', '--gamut--ad-pf', '--gamut--es-sf', ...declVars, ...obj.regs]);
    const buckets = { mainDecls: [], p3Decls: [], r20Decls: [], ffDecls: [] };
    const seenTags = new Set();
    for (const item of list) {
      propsOut.push(regColor(`--gamut-out_${item.k}`, true));
      for (const r of ['--gamut--in0', '--gamut--src', ...obj.regs]) propsOut.push(regColor(`${r}_${item.k}`, false));
      const tag = `${FIT_MCH[method]}_${FIT_TAG[item.target]}`;
      if (!seenTags.has(tag)) { seenTags.add(tag); emitFitTagSetup(method, item.target, tag, data, buckets); }
      emitFitItem(method, item, (t) => rename(t, item.k, regSet, tag), data, buckets);
    }
    const parts = [`${sel} { ${buckets.mainDecls.join(' ')} }`];
    if (buckets.p3Decls.length) parts.push(`${P3_SUP} { @media (color-gamut: p3) { ${sel} { ${buckets.p3Decls.join(' ')} } } }`);
    if (buckets.r20Decls.length) parts.push(`${P3_SUP} { @media (color-gamut: rec2020) { ${sel} { ${buckets.r20Decls.join(' ')} } } }`);
    if (buckets.ffDecls.length) parts.push(`@supports (-moz-orient: inline) { ${sel} { ${buckets.ffDecls.join(' ')} } }`);
    blocks.push(`@supports ${GUARD} {\n${parts.join('\n')}\n}`);
  }
  return blocks;
}

// a part loaded from parts/<file>.css: its base declarations, nested @supports/@media/@container overrides,
// optional modifier variants (such as .gamut-mix-paint or .gamut-relight-d50), optional child readback rules for
// :root -> body @container style() numeric outputs on non-if() engines, and @property registrations
const part = (file, cls, out, read, { ambient = [], hoistable = false, paintCls = null, variants = null, targetVariants = false, drop = [], childReadback = false, outs = null } = {}) => { let got;
  const dropSet = new Set(drop);
  const allOuts = outs ?? [out];
  const outSet = new Set(allOuts);
  return { out, outs: allOuts, read, ambient, hoistable, get text() { return got ??= (() => {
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
          if (sels.includes(vSel)) (variantDecls[vk] ??= []).push(...list);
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
    const props = []; root.walkAtRules('property', (a) => { const n = a.params.trim(); if (!ambient.includes(n) && !dropSet.has(n)) props.push(a.toString()); });
    // If a childReadback part's Chrome if() branch delegates to a private @function (e.g. nibble readback),
    // drop that branch in zero-@function syntax.mjs output and run the universal :root -> body @container readback in all 3 engines.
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
    set.push([`--gamut-stop-${i + 1}`, rest[2 * i]]);
    if (!isOmitted(rest[2 * i + 1])) set.push([`--gamut-at-${i + 1}`, rest[2 * i + 1]]);
  }
  return { set };
}

const RELIGHT_ILLS = new Set(['a', 'd50', 'd65', 'fl2', 'fl11', 'ledb1']);
function gamutRelight(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 2) return { refuse: `${items.length} arguments, --gamut-relight() takes 1 to 2` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  if (isOmitted(items[1])) return { set, variant: 'a' };
  const ill = items[1].trim().toLowerCase();
  if (!RELIGHT_ILLS.has(ill)) return { refuse: `"${items[1]}" is not a CIE illuminant (a, d50, d65, fl2, fl11, ledb1)` };
  return { set, variant: ill };
}

function gamutHdrColor(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 5) return { refuse: `${items.length} arguments, --gamut-hdr-color() takes 1 to 5` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const names = ['--gamut-hdr-1', '--gamut-hdr-h1', '--gamut-hdr-2', '--gamut-hdr-h2', '--gamut-headroom'];
  const set = [];
  items.forEach((v, i) => { if (!isOmitted(v)) set.push([names[i], v]); });
  const hasRoom = !isOmitted(items[4]);
  if (!hasRoom) set.push(['--gamut-headroom', 'var(--gamut-headroom, 0)']);
  return { set, hoistable: hasRoom };
}

const CVD_TYPES = new Set(['deutan', 'protan', 'tritan']);
function gamutCvdSim(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-cvd-sim() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  let kind = 'deutan';
  if (!isOmitted(items[1])) {
    kind = items[1].trim().toLowerCase();
    if (!CVD_TYPES.has(kind)) return { refuse: `"${items[1]}" is not a CVD type (deutan, protan, tritan)` };
  }
  if (!isOmitted(items[2])) set.push(['--gamut-severity', items[2]]);
  return { set, variant: kind };
}

const ADAPT_ILLS = new Set(['d65', 'd50', 'a', 'fl2', 'e', 'd75']);
function gamutAdapt(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-adapt() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const from = isOmitted(items[1]) ? 'd65' : items[1].trim().toLowerCase();
  const to = isOmitted(items[2]) ? 'd50' : items[2].trim().toLowerCase();
  if (!ADAPT_ILLS.has(from)) return { refuse: `"${items[1]}" is not a Bradford illuminant (d65, d50, a, fl2, e, d75)` };
  if (!ADAPT_ILLS.has(to)) return { refuse: `"${items[2]}" is not a Bradford illuminant (d65, d50, a, fl2, e, d75)` };
  return { set, variants: [`from-${from}`, `to-${to}`] };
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

const hdr = part('hdr-color', '.gamut-hdr-color', '--gamut-out', colorHdr, { ambient: ['--gamut-headroom'], hoistable: false });
const mixPartSpec = (read) => part('color-mix', '.gamut-color-mix', '--gamut-out', read, { hoistable: true, paintCls: '.gamut-color-mix.gamut-mix-paint' });
const cmykArgs = ['c', 'm', 'y', 'k', 'alpha'].map((c) => [`--gamut-cmyk-${c}`, 'none']);
const recArgs = ['r', 'g', 'b', 'alpha'].map((c) => [`--gamut-rec2100-${c}`, 'none']);
const lutArgs = ['r', 'g', 'b'].map((c) => [`--gamut-lut-${c}`, 'none']);
const relightVariants = Object.fromEntries([...RELIGHT_ILLS].map((id) => [id, `.gamut-relight-${id}`]));
const cvdVariants = Object.fromEntries([...CVD_TYPES].map((id) => [id, `.gamut-cvd-sim-${id}`]));
const adaptVariants = Object.fromEntries([
  ...[...ADAPT_ILLS].map((id) => [`from-${id}`, `.gamut-adapt-from-${id}`]),
  ...[...ADAPT_ILLS].map((id) => [`to-${id}`, `.gamut-adapt-to-${id}`]),
]);

export const FUNCTIONS = {
  'contrast-color': part('contrast-color', '.gamut-contrast-color', '--gamut-text', contrastColor, { hoistable: false }),
  'color-mix': mixPartSpec(colorMix),
  'device-cmyk': part('device-cmyk', '.gamut-device-cmyk', '--gamut-out', deviceCmyk, { hoistable: true }),
  'color-hdr': hdr, 'hdr-color': hdr,
  '--gamut-fit-screen': { out: '--gamut-out', read: fitScreen, ambient: [], hoistable: true },
  '--gamut-fit-gradient': { out: '--gamut-out', read: fitGradient, ambient: [], hoistable: true },
  '--gamut-screen-edge': part('screen-edge', '.gamut-screen-edge', '--gamut-out', gamutScreenEdge, { ambient: ['--gamut-target'], hoistable: false, targetVariants: true }),
  '--gamut-palette-step': { out: '--gamut-out', read: paletteStep, ambient: [], hoistable: true },
  '--gamut-hct': part('hct', '.gamut-hct', '--gamut-out', positional('--gamut-hct', [['--gamut-hct-h', 'none'], ['--gamut-hct-c', 'none'], ['--gamut-hct-t', 'none']], 0), { hoistable: true }),
  '--gamut-alpha': part('alpha', '.gamut-alpha', '--gamut-out', positional('--gamut-alpha', ['--gamut-in', ['--gamut-alpha-value', 'none']], 1), { hoistable: true }),
  '--gamut-color-equal': part('color-equal', '.gamut-color-equal', '--gamut-equal', positional('--gamut-color-equal', ['--gamut-equal-a', '--gamut-equal-b'], 2), { hoistable: true, childReadback: true }),
  '--gamut-delta-e': part('delta-e', '.gamut-delta-e', '--gamut-de2000', gamutDeltaE, { hoistable: true, outs: ['--gamut-de2000', '--gamut-deok', '--gamut-de76'], childReadback: true }),
  '--gamut-contrast-score': part('contrast-score', '.gamut-contrast-score', '--gamut-wcag', gamutContrastScore, { hoistable: true, outs: ['--gamut-wcag', '--gamut-apca'], childReadback: true }),
  '--gamut-cvd-sim': part('cvd-sim', '.gamut-cvd-sim', '--gamut-out', gamutCvdSim, { hoistable: true, variants: cvdVariants }),
  '--gamut-adapt': part('adapt', '.gamut-adapt', '--gamut-out', gamutAdapt, { hoistable: true, variants: adaptVariants }),
  '--gamut-readable-text': part('readable-text', '.gamut-readable-text', '--gamut-text', readableText, { hoistable: true }),
  '--gamut-contrast-color': part('contrast-color', '.gamut-contrast-color', '--gamut-text', positional('--gamut-contrast-color', ['--gamut-bg', ['--gamut-ratio', 'none'], ...Array.from({ length: 6 }, (_, i) => [`--gamut-try-${i + 1}`, 'none'])], 1), { hoistable: false }),
  '--gamut-color-mix': mixPartSpec(gamutColorMix),
  '--gamut-color-interpolate': part('color-interpolate', '.gamut-color-interpolate', '--gamut-out', gamutColorInterpolate, { hoistable: true }),
  '--gamut-color-layers': part('color-layers', '.gamut-color-layers', '--gamut-out', positional('--gamut-color-layers', Array.from({ length: 6 }, (_, i) => [`--gamut-layer-${i + 1}`, 'none']), 1), { hoistable: true }),
  '--gamut-okhsl': part('okhsl', '.gamut-okhsl', '--gamut-out', positional('--gamut-okhsl', [['--gamut-okhsl-h', 'none'], ['--gamut-okhsl-s', 'none'], ['--gamut-okhsl-l', 'none']], 0), { ambient: ['--gamut-target'], hoistable: false }),
  '--gamut-okhsl-from': part('okhsl-from', '.gamut-okhsl-from', '--gamut-out', positional('--gamut-okhsl-from', [['--gamut-in', 'gate'], ['--gamut-okhsl-s', 'none'], ['--gamut-okhsl-l', 'none']], 1), { ambient: ['--gamut-target'], hoistable: false }),
  '--gamut-okhsv': part('okhsv', '.gamut-okhsv', '--gamut-out', positional('--gamut-okhsv', [['--gamut-okhsv-h', 'none'], ['--gamut-okhsv-s', 'none'], ['--gamut-okhsv-v', 'none']], 0), { ambient: ['--gamut-target'], hoistable: false }),
  '--gamut-device-cmyk': part('device-cmyk', '.gamut-device-cmyk', '--gamut-out', positional('--gamut-device-cmyk', cmykArgs, 0), { hoistable: true }),
  '--gamut-icc-cmyk': part('icc-cmyk', '.gamut-icc-cmyk', '--gamut-out', positional('--gamut-icc-cmyk', cmykArgs, 0), { hoistable: true }),
  '--gamut-rec2100-pq': part('rec2100-pq', '.gamut-rec2100-pq', '--gamut-out', positional('--gamut-rec2100-pq', recArgs, 0), { hoistable: true }),
  '--gamut-rec2100-hlg': part('rec2100-hlg', '.gamut-rec2100-hlg', '--gamut-out', positional('--gamut-rec2100-hlg', recArgs, 0), { hoistable: true }),
  '--gamut-rec2100-linear': part('rec2100-linear', '.gamut-rec2100-linear', '--gamut-out', positional('--gamut-rec2100-linear', recArgs, 0), { hoistable: true }),
  '--gamut-jzazbz': part('jzazbz', '.gamut-jzazbz', '--gamut-out', positional('--gamut-jzazbz', ['jz', 'az', 'bz', 'alpha'].map((c) => [`--gamut-jzazbz-${c}`, 'none']), 0), { hoistable: true }),
  '--gamut-jzczhz': part('jzczhz', '.gamut-jzczhz', '--gamut-out', positional('--gamut-jzczhz', ['jz', 'cz', 'hz', 'alpha'].map((c) => [`--gamut-jzczhz-${c}`, 'none']), 0), { hoistable: true }),
  '--gamut-ictcp': part('ictcp', '.gamut-ictcp', '--gamut-out', positional('--gamut-ictcp', ['i', 'ct', 'cp', 'alpha'].map((c) => [`--gamut-ictcp-${c}`, 'none']), 0), { hoistable: true }),
  '--gamut-hdr-color': part('hdr-color', '.gamut-hdr-color', '--gamut-out', gamutHdrColor, { hoistable: false }),
  '--gamut-bt2390-pq': part('bt2390-pq', '.gamut-bt2390-pq', '--gamut-pq-out', positional('--gamut-bt2390-pq', ['--gamut-pq-signal', ['--gamut-pq-master', 'none'], ['--gamut-pq-display', 'none'], ['--gamut-pq-master-black', 'none'], ['--gamut-pq-display-black', 'none']], 1), { hoistable: true }),
  '--gamut-minde-3d': part('minde-3d', '.gamut-minde-3d', '--gamut-out', positional('--gamut-minde-3d', ['--gamut-in', ['--gamut-wl', 'none']], 1), { hoistable: true }),
  '--gamut-ciede2000-fit': part('ciede2000-fit', '.gamut-ciede2000-fit', '--gamut-out', positional('--gamut-ciede2000-fit', ['--gamut-in'], 1), { hoistable: true }),
  '--gamut-cam16-fit': part('cam16-fit', '.gamut-cam16-fit', '--gamut-out', positional('--gamut-cam16-fit', ['--gamut-in'], 1), { ambient: ['--gamut-target'], hoistable: false }),
  '--gamut-apca-text': part('apca-text', '.gamut-apca-text', '--gamut-text', positional('--gamut-apca-text', ['--gamut-bg', ['--gamut-fg', 'none'], ['--gamut-lc', 'none'], ['--gamut-severity', 'none']], 1), { hoistable: true }),
  '--gamut-wcag-cvd': part('wcag-cvd', '.gamut-wcag-cvd', '--gamut-text', positional('--gamut-wcag-cvd', ['--gamut-bg', ['--gamut-fg', 'none'], ['--gamut-ratio', 'none'], ['--gamut-severity', 'none']], 1), { hoistable: true }),
  '--gamut-brand-repair': part('brand-repair', '.gamut-brand-repair', '--gamut-out', positional('--gamut-brand-repair', ['--gamut-in', ['--gamut-bg', 'none'], ['--gamut-peer', 'none'], ['--gamut-lc', 'none'], ['--gamut-sep', 'none'], ['--gamut-severity', 'none']], 1), { hoistable: true, drop: ['--gamut-dl', '--gamut-dh'] }),
  '--gamut-paint-unmix': part('paint-unmix', '.gamut-paint-unmix', '--gamut-out', positional('--gamut-paint-unmix', ['--gamut-in', ['--gamut-p1', 'none'], ['--gamut-p2', 'none'], ['--gamut-p3', 'none'], ['--gamut-p4', 'none']], 1), { hoistable: true, drop: ['--gamut-w1', '--gamut-w2', '--gamut-w3', '--gamut-w4'] }),
  '--gamut-spectral-mix': part('spectral-mix', '.gamut-spectral-mix', '--gamut-out', positional('--gamut-spectral-mix', ['--gamut-pigment-1', ['--gamut-pigment-2', 'none'], ['--gamut-weight-1', 'none'], ['--gamut-weight-2', 'none']], 1), { hoistable: true }),
  '--gamut-lut-filmic': part('lut-filmic', '.gamut-lut-filmic', '--gamut-out', positional('--gamut-lut-filmic', ['--gamut-in'], 1), { hoistable: true }),
  '--gamut-lut-cine': part('lut-cine', '.gamut-lut-cine', '--gamut-out', positional('--gamut-lut-cine', ['--gamut-in'], 1), { hoistable: true }),
  '--gamut-lut-kodak': part('lut-kodak', '.gamut-lut-kodak', '--gamut-out', positional('--gamut-lut-kodak', ['--gamut-in'], 1), { hoistable: true }),
  '--gamut-relight': part('relight', '.gamut-relight', '--gamut-out', gamutRelight, { hoistable: true, variants: relightVariants }),
  '--gamut-kelvin': part('kelvin', '.gamut-kelvin', '--gamut-out', positional('--gamut-kelvin', [['--gamut-temp', 'none'], ['--gamut-duv', 'none']], 0), { hoistable: true }),
};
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
  const k = `s${++st.sid}`;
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
  const k = `s${++st.sid}`;
  st.pendingLocalPals.push({ key: normKey, k, color, scale, step, tone, yellow, hasPos });
  st.add.push([`--gamut-out_${k}`, color]);
  return `var(--gamut-out_${k})`;
}

function selectPartSlice(f, got) {
  const outProp = got.out ?? f.out;
  const otherOuts = new Set((f.outs ?? [outProp]).filter((o) => o !== outProp));
  const { decls: baseDecls, paintDecls, variantDecls, variantAt, atRules: rawAtRules, childByOut = {}, childAllEngines = false, props: rawReg } = f.text;
  const { childBase = [], childAt = [] } = childByOut[outProp] ?? {};
  const reg = otherOuts.size ? rawReg.filter((p) => !otherOuts.has(p.match(/^@property\s+(--[\w-]+)/)?.[1])) : rawReg;
  let decls = got.variant === 'paint' && paintDecls ? paintDecls
    : got.variants?.length ? [...baseDecls, ...got.variants.flatMap((v) => variantDecls?.[v] ?? [])]
    : got.variant && variantDecls?.[got.variant] ? [...baseDecls, ...variantDecls[got.variant]] : baseDecls;
  if (otherOuts.size) decls = decls.filter(([p]) => !otherOuts.has(p));
  let atRules = otherOuts.size
    ? rawAtRules.map((a) => ({ chain: a.chain, decls: a.decls.filter(([p]) => !otherOuts.has(p)) })).filter((a) => a.decls.length)
    : rawAtRules;
  if ((got.variant && variantDecls?.[got.variant]) || got.variants?.length) {
    // Explicit preset (e.g. --gamut-relight(c, d50), --gamut-adapt(c, d65, a)): drop ambient @container queries
    atRules = atRules.filter((a) => !a.chain.some(([n]) => n === 'container'));
  } else if (got.targetVariant) {
    // Explicit target (e.g. --gamut-screen-edge(c, 0.8, display-p3)): drop @media/@container target switches and apply target's rules
    atRules = [
      ...atRules.filter((a) => !a.chain.some(([n, p]) => (n === 'media' && /color-gamut/i.test(p)) || (n === 'container' && /--gamut-target/i.test(p)))),
      ...(variantAt?.[got.targetVariant] ?? []),
    ];
  }
  return { outProp, reg, decls, atRules, childBase, childAt, childAllEngines };
}

function rewriteGenericPartCall(ctx, d, st, name, f, got, onRoot, where) {
  const { outProp, reg, decls, atRules, childBase, childAt, childAllEngines } = selectPartSlice(f, got);
  const ambient = got.targetVariant ? f.ambient.filter((a) => a !== '--gamut-target') : f.ambient;
  const mapChain = (chain, k) => chain.map(([n, p]) => [n, n === 'container' ? named(p, k, ambient) : p]);
  const allowHoist = got.hoistable ?? f.hoistable;
  const hoist = allowHoist && (onRoot || canHoist(got.set.map(([, v]) => v), d, ctx.hoistedOuts, st.pendingOuts));
  if (hoist) {
    const vTag = got.variants?.length ? got.variants.join(',') : got.variant ?? got.targetVariant ?? '';
    const partKind = vTag ? `${name}:${outProp}:${vTag}` : `${name}:${outProp}`;
    const normKey = `part\0${partKind}\0${got.set.map(([p, v]) => `${p}=${normText(v)}`).join('\0')}`;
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
  if (childBase.length || childAt.length) {
    return { refuse: `${where}: ${name}() with dynamic element-dependent arguments requires CSS if() or hoisting; use static inputs or the .gamut-${name.slice(8)} class with a child element for WebKit/Firefox` };
  }
  const k = `s${++st.sid}`;
  st.add.push(...got.set.map(([p, v]) => [`${p}_${k}`, v]), ...decls.map(([p, v]) => [named(p, k, ambient), named(v, k, ambient)]));
  if (atRules.length) st.pendingLocalAt.push(...atRules.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) })));
  st.props.push(...reg.map((p) => named(p, k, ambient)));
  return { rep: `var(${outProp}_${k})` };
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
  if (st.pendingLocalAt.length) {
    if (!ctx.localAt.has(d.parent)) ctx.localAt.set(d.parent, new Map());
    pushAt(ctx.localAt.get(d.parent), st.pendingLocalAt);
  }
  d.value = st.value; ctx.head.push(...st.props); ctx.slotId = st.sid; ctx.calls += st.dCalls; ctx.deduped += st.dDeduped;
  for (const [name, c] of Object.entries(st.count)) ctx.by[name] = (ctx.by[name] ?? 0) + c;
}

export function compile(css, { from, all = false } = {}) {
  const root = postcss.parse(css, { from });
  const ctx = {
    refused: [], head: [], by: {}, calls: 0, slotId: 0, hoisted: 0, deduped: 0,
    usedHoistIds: new Set(), hoistFitMap: new Map(), hoistFitList: [],
    hoistGradMap: new Map(), hoistPalMap: new Map(), hoistPalList: [],
    hoistPartMap: new Map(), hoistPartDecls: [], hoistPartAt: new Map(),
    hoistBodyDecls: [], hoistBodyAllDecls: [], hoistBodyAt: new Map(),
    hoistedOuts: new Set(), localFit: new Map(), localFitKeys: new Map(),
    localPal: new Map(), localPalKeys: new Map(), localAt: new Map(),
  };

  root.walkDecls((d) => {
    const starts = [...d.value.matchAll(CALL)].map((m) => [m.index, m[1].toLowerCase()]);
    if (!starts.length) return;
    const where = `${d.source?.input.file ? d.source.input.file + ':' : ''}${d.source?.start?.line ?? '?'}`;
    const st = {
      value: d.value, sid: ctx.slotId, dCalls: 0, dDeduped: 0,
      add: [], props: [], count: {}, pendingOuts: new Set(), pendingIds: new Set(),
      pendingHoistFits: [], pendingHoistGrads: [], pendingHoistPals: [], pendingHoistParts: [],
      pendingLocalFits: [], pendingLocalPals: [], pendingLocalAt: [],
    };
    const spans = starts.map(([at]) => [at, callAt(st.value, at)?.end ?? at]);
    for (const [at, name] of starts.reverse()) {
      const c = callAt(st.value, at); if (!c) { ctx.refused.push(`${where}: an unclosed ${name}(`); return; }
      const inner = spans.some(([a, e]) => a < at && e > at);
      const f = FUNCTIONS[name], got = f.read(c.args, { all: all && !inner });
      if (got === null) continue;
      if (got.refuse) { ctx.refused.push(`${where}: ${name}(${c.args}): ${got.refuse}`); return; }
      if (d.parent.type !== 'rule') { ctx.refused.push(`${where}: ${name}() outside a style rule`); return; }
      const onRoot = isRootRule(d.parent) && inTopScope(d);
      let rep;
      if (got.fit || got.gradient) rep = rewriteFitOrGradientCall(ctx, d, st, got, onRoot);
      else if (got.palette) rep = rewritePaletteCall(ctx, d, st, got, onRoot);
      else {
        const res = rewriteGenericPartCall(ctx, d, st, name, f, got, onRoot, where);
        if (res.refuse) { ctx.refused.push(res.refuse); return; }
        rep = res.rep;
      }
      st.dCalls++;
      st.count[name] = (st.count[name] ?? 0) + 1;
      st.value = `${st.value.slice(0, at)}${rep}${st.value.slice(c.end)}`;
    }
    if (st.dCalls) commitDeclState(ctx, d, st);
  });

  const { refused, head, by, calls, hoisted, deduped, hoistFitList, hoistPalList, hoistPartDecls, hoistPartAt, hoistBodyDecls, hoistBodyAllDecls, hoistBodyAt, localFit, localPal, localAt } = ctx;

  const wrapChain = (chain, sel, decls) => chain.reduceRight((inner, [n, p]) => `@${n} ${p} { ${inner} }`, `${sel} { ${decls.join(' ')} }`);
  // Local follow-up blocks (in reverse insertion order via rule.after so source order matches)
  for (const [rule, am] of localAt) {
    const blocks = [...am.values()].map((a) => wrapChain(a.chain, rule.selector, a.decls));
    for (const b of blocks.reverse()) rule.after(postcss.parse(b));
  }
  for (const [rule, list] of localPal) {
    const fullSel = resolveFullSelector(rule);
    const { local: blocks, outer } = emitPaletteGroup(rule.selector, list, head, false, fullSel);
    for (const b of blocks.reverse()) rule.after(postcss.parse(b));
    if (outer.length) {
      let anchor = rule;
      while (anchor.parent && anchor.parent.type === 'rule') anchor = anchor.parent;
      for (const b of outer.reverse()) anchor.after(postcss.parse(b));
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
  return { css: out, calls, hoisted, deduped, by, refused, bytes: { in: css.length, out: out.length } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2]; if (!file) { console.error('usage: node syntax.mjs in.css > out.css'); process.exit(2); }
  const r = compile(readFileSync(file, 'utf8'), { from: file });
  for (const line of r.refused) console.error(`refused ${line}`);
  process.stdout.write(r.css);
  console.error(`${r.calls} call(s) (${Object.entries(r.by).map(([k, v]) => `${k} ${v}`).join(', ')})${r.hoisted ? `, ${r.hoisted} hoisted` : ''}${r.deduped ? `, ${r.deduped} deduped` : ''}: ${r.bytes.in} bytes in, ${r.bytes.out} out`);
  process.exit(r.refused.length ? 1 : 0);
}
