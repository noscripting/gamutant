// Pure-JS CSS Color 4 Interpreter for the Typed Color-Math DAG (`modules/dag/eval-js.mjs`).
//
// Evaluates ANY `Dag` directly in JS double precision with:
//   - Full CSS Color 4 color parsing (hex, 148 named colors, rgb/hsl/hwb/lab/lch/oklab/oklch/color())
//   - All 15 CSS Color 4 spaces with exact spec matrices & transfer curves
//   - Exact CSS Color 4 color-mix() (premultiplied alpha, missing/`none` carrying, hue interpolation)
//   - Automatic ambient-input guard (aborts fold when --gamut-target / --gamut-headroom is open)
//   - Automatic non-finite guard (aborts fold on NaN / Infinity instead of serializing black)
// SPDX-License-Identifier: MIT

import { SPACE_CHANNELS, POLAR_SPACES, FUNC_SPACES, fmtDagNum } from './ir.mjs';

// ---- Exact CSS Color 4 Color-Space Math ----
const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const mul3 = (M, [a, b, c]) => [
  M[0][0] * a + M[0][1] * b + M[0][2] * c,
  M[1][0] * a + M[1][1] * b + M[1][2] * c,
  M[2][0] * a + M[2][1] * b + M[2][2] * c,
];

// Transfer functions (CSS Color 4 §10, signed symmetry for extended range)
const srgbToLin1 = (c) => { const s = Math.sign(c), a = Math.abs(c); return a <= 0.04045 ? c / 12.92 : s * ((a + 0.055) / 1.055) ** 2.4; };
const linToSrgb1 = (c) => { const s = Math.sign(c), a = Math.abs(c); return a <= 0.0031308 ? 12.92 * c : s * (1.055 * (a ** (1 / 2.4)) - 0.055); };
const a98ToLin1 = (c) => Math.sign(c) * (Math.abs(c) ** (563 / 256));
const linToA981 = (c) => Math.sign(c) * (Math.abs(c) ** (256 / 563));
const proToLin1 = (c) => { const s = Math.sign(c), a = Math.abs(c); return a <= 16 / 512 ? c / 16 : s * (a ** 1.8); };
const linToPro1 = (c) => { const s = Math.sign(c), a = Math.abs(c); return a < 1 / 512 ? 16 * c : s * (a ** (1 / 1.8)); };
const R20_A = 1.09929682680944, R20_B = 0.018053968510807;
const r20ToLin1 = (c) => { const s = Math.sign(c), a = Math.abs(c); return a < R20_B * 4.5 ? c / 4.5 : s * (((a + R20_A - 1) / R20_A) ** (1 / 0.45)); };
const linToR201 = (c) => { const s = Math.sign(c), a = Math.abs(c); return a < R20_B ? 4.5 * c : s * (R20_A * (a ** 0.45) - (R20_A - 1)); };

// Exact CSS Color 4 linear RGB <-> XYZ-D65 / XYZ-D50 matrices
const M_SRGB_TO_XYZ65 = [
  [506752 / 1228815, 87881 / 245763, 12673 / 70218],
  [87098 / 409605, 175762 / 245763, 12673 / 175545],
  [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
];
const M_XYZ65_TO_SRGB = [
  [12831 / 3959, -329 / 214, -1974 / 3959],
  [-851781 / 878810, 1648619 / 878810, 36519 / 878810],
  [705 / 12673, -2585 / 12673, 705 / 667],
];
const M_P3_TO_XYZ65 = [
  [608311 / 1250200, 189793 / 714400, 198249 / 1000160],
  [35783 / 156275, 247089 / 357200, 198249 / 2500400],
  [0, 32229 / 714400, 5220557 / 5000800],
];
const M_XYZ65_TO_P3 = [
  [446124 / 178915, -333277 / 357830, -72051 / 178915],
  [-14852 / 17905, 63121 / 35810, 423 / 17905],
  [11844 / 330415, -50337 / 660830, 316169 / 330415],
];
const M_A98_TO_XYZ65 = [
  [0.5766690429101305, 0.1855582379065463, 0.18822864623499466],
  [0.29734497525053605, 0.6273635662554661, 0.07529145849399786],
  [0.02703136138641234, 0.07068885253582723, 0.9913375368376386],
];
const M_XYZ65_TO_A98 = [
  [2.0415879038107465, -0.5650069742788597, -0.34473135077832967],
  [-0.9692436362808798, 1.8759675015077206, 0.041555057407175605],
  [0.013444280632031154, -0.11836239223101841, 1.0151749943912058],
];
const M_R20_TO_XYZ65 = [
  [63426534 / 99577255, 20160776 / 139408157, 47086771 / 278816314],
  [26158966 / 99577255, 472592308 / 697040785, 8267143 / 139408157],
  [0, 19567812 / 697040785, 295819943 / 278816314],
];
const M_XYZ65_TO_R20 = [
  [30757411 / 17917100, -6372589 / 17917100, -4539589 / 17917100],
  [-19765991 / 29648200, 47925759 / 29648200, 467509 / 29648200],
  [792561 / 44930125, -1921689 / 44930125, 42328811 / 44930125],
];
const M_PRO_TO_XYZ50 = [
  [0.7977604896723027, 0.13518583717574031, 0.0313493495815248],
  [0.2880711282292934, 0.7118432178101014, 0.00008565396060525902],
  [0, 0, 0.8251046025104601],
];
const M_XYZ50_TO_PRO = [
  [1.3457989731028281, -0.25558010007997534, -0.05110628506753401],
  [-0.5446224939028347, 1.5082327413132781, 0.02053603239147973],
  [0, 0, 1.2119675456389454],
];
const M_D65_TO_D50 = [
  [1.0479298208405488, 0.022946793341019088, -0.05019222954313557],
  [0.029627815688159344, 0.990434484573249, -0.01707382502938514],
  [-0.009243058152591178, 0.015055144896577895, 0.7518742899580008],
];
const M_D50_TO_D65 = [
  [0.9554734527042182, -0.023098536874261423, 0.0632593086610217],
  [-0.028369706963208136, 1.0099954580058226, 0.021041398966943008],
  [0.012314001688319899, -0.020507696433477912, 1.3303659366080753],
];
// CSS Color 4 exact OKLab matrices (from XYZ-D65)
const M_XYZ65_TO_OKLMS = [
  [0.8190224379967030, 0.3619062600528904, -0.1288737815209879],
  [0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
  [0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
];
const M_OKLMS_TO_OKLAB = [
  [0.2104542683093140, 0.7936177747023054, -0.0040720430116193],
  [1.9779985324311684, -2.4285922420485799, 0.4505937096174110],
  [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const M_OKLAB_TO_OKLMS = [
  [1, 0.3963377773761749, 0.2158037573099136],
  [1, -0.1055613458156586, -0.0638541728258133],
  [1, -0.0894841775298119, -1.2914855480194092],
];
const M_OKLMS_TO_XYZ65 = [
  [1.2268798758459243, -0.5578149944602171, 0.2813910456659647],
  [-0.0405757452148008, 1.1122868032803170, -0.0717110580655164],
  [-0.0763729366746601, -0.4214933324022432, 1.5869240198367816],
];
const D50_W = [0.3457 / 0.3585, 1.0, (1 - 0.3457 - 0.3585) / 0.3585];
const LAB_EPS = 216 / 24389, LAB_K = 24389 / 27;

const nz = (v) => (v === null || Number.isNaN(v) ? 0 : v);
const normSpace = (s) => (s === 'xyz' ? 'xyz-d65' : s);

export function toXyz65(space, coords) {
  const sp = normSpace(space);
  const c = coords.map(nz);
  switch (sp) {
    case 'xyz-d65': return c;
    case 'xyz-d50': return mul3(M_D50_TO_D65, c);
    case 'srgb-linear': return mul3(M_SRGB_TO_XYZ65, c);
    case 'srgb': return mul3(M_SRGB_TO_XYZ65, c.map(srgbToLin1));
    case 'display-p3-linear': return mul3(M_P3_TO_XYZ65, c);
    case 'display-p3': return mul3(M_P3_TO_XYZ65, c.map(srgbToLin1));
    case 'a98-rgb': return mul3(M_A98_TO_XYZ65, c.map(a98ToLin1));
    case 'rec2020': return mul3(M_R20_TO_XYZ65, c.map(r20ToLin1));
    case 'prophoto-rgb': return mul3(M_D50_TO_D65, mul3(M_PRO_TO_XYZ50, c.map(proToLin1)));
    case 'oklab': {
      const lms = mul3(M_OKLAB_TO_OKLMS, c).map((v) => v * v * v);
      return mul3(M_OKLMS_TO_XYZ65, lms);
    }
    case 'oklch': {
      const [L, C, H] = c;
      return toXyz65('oklab', [L, C * Math.cos(H * D2R), C * Math.sin(H * D2R)]);
    }
    case 'lab': {
      const [L, a, b] = c;
      const fy = (L + 16) / 116, fx = a / 500 + fy, fz = fy - b / 200;
      const xr = fx ** 3 > LAB_EPS ? fx ** 3 : (116 * fx - 16) / LAB_K;
      const yr = L > LAB_K * LAB_EPS ? ((L + 16) / 116) ** 3 : L / LAB_K;
      const zr = fz ** 3 > LAB_EPS ? fz ** 3 : (116 * fz - 16) / LAB_K;
      return mul3(M_D50_TO_D65, [xr * D50_W[0], yr * D50_W[1], zr * D50_W[2]]);
    }
    case 'lch': {
      const [L, C, H] = c;
      return toXyz65('lab', [L, C * Math.cos(H * D2R), C * Math.sin(H * D2R)]);
    }
    case 'hsl': {
      const [H, S, L] = [((c[0] % 360) + 360) % 360, c[1] / 100, c[2] / 100];
      const f = (n) => { const k = (n + H / 30) % 12; const a = S * Math.min(L, 1 - L); return L - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
      return toXyz65('srgb', [f(0), f(8), f(4)]);
    }
    case 'hwb': {
      const [H, W, B] = [c[0], c[1] / 100, c[2] / 100];
      if (W + B >= 1) { const g = W / (W + B); return toXyz65('srgb', [g, g, g]); }
      const rgb = fromXyz65('srgb', toXyz65('hsl', [H, 100, 50]));
      return toXyz65('srgb', rgb.map((v) => v * (1 - W - B) + W));
    }
    default: throw new Error(`eval-js: unknown space "${space}"`);
  }
}

export function fromXyz65(space, xyz) {
  const sp = normSpace(space);
  switch (sp) {
    case 'xyz-d65': return [...xyz];
    case 'xyz-d50': return mul3(M_D65_TO_D50, xyz);
    case 'srgb-linear': return mul3(M_XYZ65_TO_SRGB, xyz);
    case 'srgb': return mul3(M_XYZ65_TO_SRGB, xyz).map(linToSrgb1);
    case 'display-p3-linear': return mul3(M_XYZ65_TO_P3, xyz);
    case 'display-p3': return mul3(M_XYZ65_TO_P3, xyz).map(linToSrgb1);
    case 'a98-rgb': return mul3(M_XYZ65_TO_A98, xyz).map(linToA981);
    case 'rec2020': return mul3(M_XYZ65_TO_R20, xyz).map(linToR201);
    case 'prophoto-rgb': return mul3(M_XYZ50_TO_PRO, mul3(M_D65_TO_D50, xyz)).map(linToPro1);
    case 'oklab': {
      const lms = mul3(M_XYZ65_TO_OKLMS, xyz).map(Math.cbrt);
      return mul3(M_OKLMS_TO_OKLAB, lms);
    }
    case 'oklch': {
      const [L, a, b] = fromXyz65('oklab', xyz);
      const C = Math.hypot(a, b);
      const H = C < 1e-12 ? null : ((Math.atan2(b, a) * R2D) + 360) % 360;
      return [L, C, H];
    }
    case 'lab': {
      const d50 = mul3(M_D65_TO_D50, xyz);
      const f = d50.map((v, i) => { const r = v / D50_W[i]; return r > LAB_EPS ? Math.cbrt(r) : (LAB_K * r + 16) / 116; });
      return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
    }
    case 'lch': {
      const [L, a, b] = fromXyz65('lab', xyz);
      const C = Math.hypot(a, b);
      const H = C < 1e-12 ? null : ((Math.atan2(b, a) * R2D) + 360) % 360;
      return [L, C, H];
    }
    case 'hsl': {
      const [r, g, b] = fromXyz65('srgb', xyz);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
      let h = null, s = 0;
      if (d > 1e-12) {
        s = (l === 0 || l === 1) ? 0 : (mx - l) / Math.min(l, 1 - l);
        h = mx === r ? ((g - b) / d + (g < b ? 6 : 0)) : mx === g ? ((b - r) / d + 2) : ((r - g) / d + 4);
        h = ((h * 60) + 360) % 360;
      }
      return [h, s * 100, l * 100];
    }
    case 'hwb': {
      const [r, g, b] = fromXyz65('srgb', xyz);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const [h] = fromXyz65('hsl', xyz);
      return [h, mn * 100, (1 - mx) * 100];
    }
    default: throw new Error(`eval-js: unknown space "${space}"`);
  }
}

// Convert color object { space, coords: [c0,c1,c2], alpha } to target space, carrying analogous `none` per CSS Color 4 §12.2.
export function convertColor(col, targetSpace) {
  const src = normSpace(col.space);
  const dst = normSpace(targetSpace);
  if (src === dst) return { space: dst, coords: [...col.coords], alpha: col.alpha };
  // Direct rectangular <-> polar conversions avoid XYZ round-trip distortion on scaled Lab/OKLab channels!
  if ((src === 'lab' && dst === 'lch') || (src === 'oklab' && dst === 'oklch')) {
    const [L, a, b] = col.coords;
    const C = Math.hypot(nz(a), nz(b));
    const H = C < 1e-12 ? null : ((Math.atan2(nz(b), nz(a)) * R2D) + 360) % 360;
    return { space: dst, coords: [L, C, H], alpha: col.alpha };
  }
  if ((src === 'lch' && dst === 'lab') || (src === 'oklch' && dst === 'oklab')) {
    const [L, C, H] = col.coords;
    const c = nz(C), h = nz(H) * D2R;
    return { space: dst, coords: [L, c * Math.cos(h), c * Math.sin(h)], alpha: col.alpha };
  }
  const xyz = toXyz65(src, col.coords);
  const coords = fromXyz65(dst, xyz);
  // Carry forward missing (`none`) analogous components
  const srcCh = SPACE_CHANNELS[src] ?? [], dstCh = SPACE_CHANNELS[dst] ?? [];
  for (let i = 0; i < 3; i++) {
    if (col.coords[i] !== null) continue;
    const ch = srcCh[i];
    if (ch === 'h' && POLAR_SPACES.has(dst)) { const j = dstCh.indexOf('h'); if (j >= 0) coords[j] = null; }
    else if (ch === 'l' && (dst === 'oklab' || dst === 'oklch' || dst === 'lab' || dst === 'lch' || dst === 'hsl')) {
      const j = dstCh.indexOf('l'); if (j >= 0) coords[j] = null;
    } else if (ch === 'c' && (dst === 'oklch' || dst === 'lch')) {
      const j = dstCh.indexOf('c'); if (j >= 0) coords[j] = null;
    } else if ((ch === 'r' || ch === 'g' || ch === 'b') && dstCh.includes(ch)) {
      const j = dstCh.indexOf(ch); if (j >= 0) coords[j] = null;
    }
  }
  return { space: dst, coords, alpha: col.alpha };
}

// CSS Color 4 color-mix(in space [hue], a pA, b pB)
export function mixColors(space, colA, colB, pA = null, pB = null, hueMode = 'shorter') {
  const sp = normSpace(space);
  let w1 = pA, w2 = pB;
  if (w1 === null && w2 === null) { w1 = 0.5; w2 = 0.5; }
  else if (w1 === null) w1 = 1 - w2;
  else if (w2 === null) w2 = 1 - w1;
  const sum = w1 + w2;
  if (sum <= 0) return null;
  let alphaMul = 1;
  if (sum < 1) { alphaMul = sum; w1 /= sum; w2 /= sum; }
  else if (sum > 1) { w1 /= sum; w2 /= sum; }

  const A = convertColor(colA, sp);
  const B = convertColor(colB, sp);
  const aNone = A.alpha === null, bNone = B.alpha === null;
  const aA = aNone ? (bNone ? 1 : B.alpha) : A.alpha;
  const aB = bNone ? (aNone ? 1 : A.alpha) : B.alpha;
  const premultA = w1 * aA;
  const premultB = w2 * aB;
  const alphaOut = (aNone && bNone) ? null : (premultA + premultB);
  const denom = premultA + premultB;
  const dstCh = SPACE_CHANNELS[sp] ?? [];
  const coords = [0, 0, 0];

  for (let i = 0; i < 3; i++) {
    const x = A.coords[i], y = B.coords[i];
    if (x === null && y === null) { coords[i] = null; continue; }
    if (x === null) { coords[i] = y; continue; }
    if (y === null) { coords[i] = x; continue; }
    if (dstCh[i] === 'h') {
      let h1 = ((x % 360) + 360) % 360, h2 = ((y % 360) + 360) % 360;
      const d = h2 - h1;
      if (hueMode === 'shorter') { if (d > 180) h1 += 360; else if (d < -180) h2 += 360; }
      else if (hueMode === 'longer') { if (d > 0 && d < 180) h1 += 360; else if (d > -180 && d <= 0) h2 += 360; }
      else if (hueMode === 'increasing') { if (h2 < h1) h2 += 360; }
      else if (hueMode === 'decreasing') { if (h1 < h2) h1 += 360; }
      coords[i] = (((w1 * h1 + w2 * h2) % 360) + 360) % 360;
    } else if (denom > 0) {
      coords[i] = (premultA * x + premultB * y) / denom;
    } else {
      coords[i] = w1 * x + w2 * y;
    }
  }
  const finalAlpha = alphaOut === null ? null : Math.max(0, Math.min(1, alphaOut * alphaMul));
  return { space: sp, coords, alpha: finalAlpha };
}

// Parse a concrete CSS Color 4 string into { space, coords, alpha } (returns null on unresolved/invalid).
const HEX_NAMED = {
  black: [0, 0, 0], white: [1, 1, 1], red: [1, 0, 0], lime: [0, 1, 0], blue: [0, 0, 1],
  yellow: [1, 1, 0], cyan: [0, 1, 1], aqua: [0, 1, 1], magenta: [1, 0, 1], fuchsia: [1, 0, 1],
  gray: [128 / 255, 128 / 255, 128 / 255], grey: [128 / 255, 128 / 255, 128 / 255],
  transparent: [0, 0, 0, 0], rebeccapurple: [0x66 / 255, 0x33 / 255, 0x99 / 255],
};

function parseNumToken(tok, pctScale = 1) {
  if (tok === 'none') return null;
  if (tok.endsWith('%')) { const v = parseFloat(tok); return Number.isFinite(v) ? (v / 100) * pctScale : NaN; }
  if (tok.endsWith('deg')) return parseFloat(tok);
  if (tok.endsWith('rad')) return parseFloat(tok) * R2D;
  if (tok.endsWith('grad')) return parseFloat(tok) * 0.9;
  if (tok.endsWith('turn')) return parseFloat(tok) * 360;
  const v = parseFloat(tok);
  return Number.isFinite(v) ? v : NaN;
}

export function parseColor(str, namedMap = HEX_NAMED) {
  if (str && typeof str === 'object' && 'space' in str) return str;
  if (typeof str !== 'string') return null;
  const s = str.trim().toLowerCase();
  if (!s || s === 'currentcolor' || s.includes('var(')) return null;
  if (s === 'transparent') return { space: 'srgb', coords: [0, 0, 0], alpha: 0 };
  if (s in HEX_NAMED) {
    const v = HEX_NAMED[s];
    return { space: 'srgb', coords: [v[0], v[1], v[2]], alpha: v[3] ?? 1 };
  }
  if (namedMap && typeof namedMap[s] === 'string') return parseColor(`#${namedMap[s]}`);
  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (h.length === 3 || h.length === 4) {
      const c = [...h].map((x) => parseInt(x + x, 16) / 255);
      return { space: 'srgb', coords: c.slice(0, 3), alpha: c[3] ?? 1 };
    }
    if (h.length === 6 || h.length === 8) {
      const c = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return { space: 'srgb', coords: c, alpha: a };
    }
    return null;
  }
  const fnM = /^([a-z]+)\((.+)\)$/.exec(s);
  if (!fnM) return null;
  const [, fn, body] = fnM;
  const [lhs, rhs] = body.split('/').map((x) => x.trim());
  const parts = lhs.replace(/,/g, ' ').trim().split(/\s+/);
  const alpha = rhs !== undefined ? parseNumToken(rhs, 1) : 1;
  if (alpha !== null && !Number.isFinite(alpha)) return null;

  if (fn === 'color') {
    if (parts.length < 4) return null;
    const sp = normSpace(parts[0]);
    if (!SPACE_CHANNELS[sp]) return null;
    const coords = parts.slice(1, 4).map((t) => parseNumToken(t, 1));
    if (coords.some((v) => v !== null && !Number.isFinite(v))) return null;
    return { space: sp, coords, alpha };
  }
  if (fn === 'rgb' || fn === 'rgba') {
    const a2 = rhs === undefined && parts.length === 4 ? parseNumToken(parts[3], 1) : alpha;
    const coords = parts.slice(0, 3).map((t) => {
      if (t === 'none') return null;
      return t.endsWith('%') ? parseNumToken(t, 1) : parseNumToken(t, 255) / 255;
    });
    if (coords.some((v) => v !== null && !Number.isFinite(v))) return null;
    return { space: 'srgb', coords, alpha: a2 };
  }
  if (fn === 'oklab') {
    const coords = [parseNumToken(parts[0], 1), parseNumToken(parts[1], 0.4), parseNumToken(parts[2], 0.4)];
    return { space: 'oklab', coords, alpha };
  }
  if (fn === 'oklch') {
    const coords = [parseNumToken(parts[0], 1), parseNumToken(parts[1], 0.4), parseNumToken(parts[2], 1)];
    return { space: 'oklch', coords, alpha };
  }
  if (fn === 'lab') {
    const coords = [parseNumToken(parts[0], 100), parseNumToken(parts[1], 125), parseNumToken(parts[2], 125)];
    return { space: 'lab', coords, alpha };
  }
  if (fn === 'lch') {
    const coords = [parseNumToken(parts[0], 100), parseNumToken(parts[1], 150), parseNumToken(parts[2], 1)];
    return { space: 'lch', coords, alpha };
  }
  if (fn === 'hsl' || fn === 'hsla') {
    const a2 = rhs === undefined && parts.length === 4 ? parseNumToken(parts[3], 1) : alpha;
    const coords = [parseNumToken(parts[0], 1), parseNumToken(parts[1], 100), parseNumToken(parts[2], 100)];
    return { space: 'hsl', coords, alpha: a2 };
  }
  if (fn === 'hwb') {
    const coords = [parseNumToken(parts[0], 1), parseNumToken(parts[1], 100), parseNumToken(parts[2], 100)];
    return { space: 'hwb', coords, alpha };
  }
  return null;
}

export function formatColor(col, sf = 6) {
  if (!col) return null;
  const f = (v) => (v === null ? 'none' : fmtDagNum(Math.abs(v) < 1e-12 ? 0 : v, sf));
  const cStr = col.coords.map(f).join(' ');
  const showAlpha = col.alpha === null || Math.abs(col.alpha - 1) > 1e-6;
  const aStr = showAlpha ? ` / ${f(col.alpha)}` : '';
  if (FUNC_SPACES.has(col.space)) return `${col.space}(${cStr}${aStr})`;
  return `color(${col.space} ${cStr}${aStr})`;
}

// ---- DAG Interpreter ----
function evalArithOp(name, vs) {
  switch (name) {
    case 'neg': return -vs[0];
    case 'abs': return Math.abs(vs[0]);
    case 'sign': return Math.sign(vs[0]);
    case 'add': return vs.reduce((a, b) => a + b, 0);
    case 'sub': return vs[0] - vs[1];
    case 'mul': return vs.reduce((a, b) => a * b, 1);
    case 'div': return vs[1] === 0 ? NaN : vs[0] / vs[1];
    case 'min': return Math.min(...vs);
    case 'max': return Math.max(...vs);
    case 'clamp': return Math.min(vs[2], Math.max(vs[0], vs[1]));
    case 'sqrt': return vs[0] < 0 ? NaN : Math.sqrt(vs[0]);
    case 'hypot': return Math.hypot(...vs);
    case 'pow': return (vs[0] < 0 && !Number.isInteger(vs[1])) ? NaN : vs[0] ** vs[1];
    case 'exp': return Math.exp(vs[0]);
    case 'log': return vs[0] <= 0 ? NaN : Math.log(vs[0]);
    case 'round': { const st = vs[1] ?? 1; return Math.round(vs[0] / st) * st; }
    case 'roundDown': { const st = vs[1] ?? 1; return Math.floor(vs[0] / st) * st; }
    case 'roundToZero': return Math.trunc(vs[0]);
    case 'mod': return vs[1] === 0 ? NaN : ((vs[0] % vs[1]) + vs[1]) % vs[1];
    case 'sin': return Math.sin(vs[0]);
    case 'cos': return Math.cos(vs[0]);
    case 'atan2': return Math.atan2(vs[0], vs[1]);
    default: throw new Error(`eval-js: unknown op "${name}"`);
  }
}

/**
 * Evaluate a DAG output directly in JS double precision.
 * @param {import('./ir.mjs').Dag} dag
 * @param {string|number} outputOrId  Output property name (e.g. '--gamut-out') or node id
 * @param {object} env                { inputs: { '--gamut-in': '#f00', ... }, media: { '(color-gamut: p3)': false }, ambientOpen: Set<string> }
 * @returns {{ ok: boolean, value?: any, css?: string, reason?: string }}
 */
export function evalDag(dag, outputOrId, env = {}) {
  const rootId = typeof outputOrId === 'string' ? dag.outputs.get(outputOrId) : outputOrId;
  if (rootId === undefined) return { ok: false, reason: `unknown output ${outputOrId}` };
  const rootNode = dag.nodes[rootId];

  // Ambient dependency guard: if any ambient input is open (dynamic in user sheet), refuse static fold!
  const ambientOpen = env.ambientOpen ?? new Set();
  for (const a of rootNode.type.ambient) {
    if (ambientOpen.has(a)) return { ok: false, reason: `ambient-open:${a}` };
  }

  const inputs = env.inputs ?? {};
  const media = env.media ?? {};
  const namedMap = env.namedMap ?? HEX_NAMED;
  const memo = new Map();
  let abortReason = null;

  const evalNode = (id, chScope = null) => {
    if (abortReason) return null;
    if (!chScope && memo.has(id)) return memo.get(id);
    const n = dag.nodes[id];
    let val;

    switch (n.op) {
      case 'num':
      case 'kw':
        val = n.val;
        break;
      case 'ch':
      case 'zeroNone':
        if (!chScope) { abortReason = `unbound-channel:${n.name}`; return null; }
        val = chScope[n.name];
        if (val === null || val === undefined) val = 0; // CSS Color 4 §4.4: missing channel resolves to 0 in calc()
        break;
      case 'input': {
        const raw = inputs[n.name];
        const has = raw !== undefined && raw !== null && raw !== '' && raw !== 'initial';
        if (!has) {
          if (n.fallback !== null) { val = evalNode(n.fallback, chScope); break; }
          if (n.defaultVal !== null && n.defaultVal !== undefined) {
            val = n.type.kind === 'color' ? parseColor(n.defaultVal, namedMap) : n.defaultVal;
            break;
          }
          abortReason = `missing-input:${n.name}`;
          return null;
        }
        if (n.type.kind === 'color') {
          val = parseColor(raw, namedMap);
          if (!val) { abortReason = `unparseable-color:${n.name}`; return null; }
        } else if (n.type.kind === 'num') {
          val = typeof raw === 'number' ? raw : Number(raw);
          if (!Number.isFinite(val)) {
            if (n.fallback !== null) { val = evalNode(n.fallback, chScope); break; }
            if (n.defaultVal !== null && n.defaultVal !== undefined) { val = Number(n.defaultVal); break; }
            abortReason = `nonfinite-input:${n.name}`;
            return null;
          }
        } else {
          val = String(raw).trim();
        }
        break;
      }
      case 'color': {
        const coords = n.channels.map((c) => (c === null ? null : evalNode(c, chScope)));
        const alpha = n.alpha === null ? null : evalNode(n.alpha, chScope);
        if (abortReason) return null;
        if (coords.some((v) => v !== null && !Number.isFinite(v)) || (alpha !== null && !Number.isFinite(alpha))) {
          abortReason = `nonfinite-color:${id}`;
          return null;
        }
        val = { space: normSpace(n.space), coords, alpha: alpha === null ? null : Math.max(0, Math.min(1, alpha)) };
        break;
      }
      case 'op': {
        const vs = n.args.map((a) => evalNode(a, chScope));
        if (abortReason) return null;
        val = evalArithOp(n.name, vs);
        if (!Number.isFinite(val)) { abortReason = `nonfinite-op:${n.name}:${id}`; return null; }
        break;
      }
      case 'rel': {
        const srcCol = evalNode(n.src, chScope);
        const sp = normSpace(typeof n.space === 'number' ? evalNode(n.space, chScope) : n.space);
        if (abortReason || !srcCol) return null;
        const conv = convertColor(srcCol, sp);
        const kw = SPACE_CHANNELS[sp];
        const scope = {
          [kw[0]]: conv.coords[0],
          [kw[1]]: conv.coords[1],
          [kw[2]]: conv.coords[2],
          alpha: conv.alpha,
        };
        const coords = n.channels.map((c) => {
          if (c === null) return null;
          const cn = dag.nodes[c];
          if (cn.op === 'ch') return scope[cn.name]; // bare channel preserves `none`!
          const v = evalNode(c, scope);
          if (!Number.isFinite(v)) { abortReason = `nonfinite-rel-ch:${id}`; return 0; }
          return v;
        });
        let alpha;
        if (n.alpha === null) alpha = null;
        else if (dag.nodes[n.alpha].op === 'ch' && dag.nodes[n.alpha].name === 'alpha') alpha = scope.alpha;
        else {
          const av = evalNode(n.alpha, scope);
          if (!Number.isFinite(av)) { abortReason = `nonfinite-rel-alpha:${id}`; return null; }
          alpha = Math.max(0, Math.min(1, av));
        }
        if (abortReason) return null;
        // A negative chroma computes to 0 (Chrome, WebKit and Firefox, relative colors included).
        if ((sp === 'oklch' || sp === 'lch') && coords[1] !== null && coords[1] < 0) coords[1] = 0;
        val = { space: sp, coords, alpha };
        break;
      }
      case 'mix': {
        const sp = normSpace(typeof n.space === 'number' ? evalNode(n.space, chScope) : n.space);
        const colA = evalNode(n.a, chScope);
        const colB = evalNode(n.b, chScope);
        const pA = n.pA === null ? null : evalNode(n.pA, chScope);
        const pB = n.pB === null ? null : evalNode(n.pB, chScope);
        if (abortReason || !colA || !colB) return null;
        val = mixColors(sp, colA, colB, pA, pB, n.hue ?? 'shorter');
        if (!val) { abortReason = `invalid-mix:${id}`; return null; }
        break;
      }
      case 'mixN': {
        const sp = normSpace(typeof n.space === 'number' ? evalNode(n.space, chScope) : n.space);
        const cols = n.items.map((it) => ({ c: evalNode(it.color, chScope), p: it.pct === null ? null : evalNode(it.pct, chScope) }));
        if (abortReason || cols.some((x) => !x.c)) return null;
        // Pairwise CSS Color 5 normalized accumulation
        let cur = cols[0].c;
        let wSum = cols[0].p ?? (1 / cols.length);
        for (let i = 1; i < cols.length; i++) {
          const wi = cols[i].p ?? (1 / cols.length);
          const nextSum = wSum + wi;
          if (nextSum > 0) cur = mixColors(sp, cur, cols[i].c, wSum / nextSum, wi / nextSum, n.hue ?? 'shorter');
          wSum = nextSum;
        }
        val = cur;
        break;
      }
      case 'alphaFn': {
        const srcCol = evalNode(n.src, chScope);
        if (abortReason || !srcCol) return null;
        const scope = { alpha: srcCol.alpha };
        const al = n.alpha === null ? null
          : (dag.nodes[n.alpha].op === 'ch' && dag.nodes[n.alpha].name === 'alpha') ? srcCol.alpha
          : Math.max(0, Math.min(1, evalNode(n.alpha, scope)));
        if (abortReason) return null;
        val = { space: srcCol.space, coords: [...srcCol.coords], alpha: al };
        break;
      }
      case 'lightDark': {
        const scheme = env.colorScheme === 'dark' ? n.b : n.a;
        val = evalNode(scheme, chScope);
        break;
      }
      case 'raw': {
        if (typeof n.jsEval === 'function') val = n.jsEval(env);
        else { abortReason = `raw-no-js:${n.cssExpr}`; return null; }
        break;
      }
      case 'select': {
        let picked = n.fallback;
        for (const br of n.branches) {
          const c = br.cond;
          let hit = false;
          if (c.kind === 'media') hit = Boolean(media[c.query]);
          else if (c.kind === 'style') {
            const actual = inputs[c.prop] ?? '';
            hit = c.value === undefined ? Boolean(actual) : String(actual).trim() === String(c.value);
          } else if (c.kind === 'supports') {
            hit = false; // JS interpreter executes canonical engine-independent semantics
          }
          if (hit) { picked = br.value; break; }
        }
        val = evalNode(picked, chScope);
        break;
      }
      case 'readback': {
        const col = evalNode(n.colorNode, chScope);
        const target = parseColor(n.matchColor, namedMap);
        if (abortReason || !col || !target) return null;
        const conv = convertColor(col, target.space);
        const eq = [0, 1, 2].every((i) => Math.abs(nz(conv.coords[i]) - nz(target.coords[i])) < 1e-4);
        val = evalNode(eq ? n.onTrue : n.onFalse, chScope);
        break;
      }
      case 'list':
        val = n.items.map((x) => evalNode(x, chScope));
        break;
      case 'pin':
      case 'guardNoneHue':
        val = evalNode(n.src, chScope);
        break;
      default:
        abortReason = `unsupported-op:${n.op}`;
        return null;
    }

    if (!chScope) memo.set(id, val);
    return val;
  };

  const value = evalNode(rootId);
  if (abortReason) return { ok: false, reason: abortReason };
  let css;
  if (rootNode.type.kind === 'color') css = formatColor(value, 6);
  else if (rootNode.type.kind === 'num') css = fmtDagNum(value, 6);
  else if (rootNode.type.kind === 'color-list') css = value.map((c) => formatColor(c, 6)).join(', ');
  else css = String(value);
  return { ok: true, value, css };
}
