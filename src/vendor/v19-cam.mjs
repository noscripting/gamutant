
// color solutions: CAM16, CAT16, and CAM16-UCS", Color Res. Appl. 42(6), 2017) and CIECAM02 (CIE 159:2004), forward,
// from .gamut-color-extract's --gamut-x, -y, -z (xyz-d65, white's Y 1) under stated viewing conditions, as the formulas
// colour-science 0.4.7 writes them (colour/appearance/cam16.py, ciecam02.py; sign-preserving powers where it uses spow,
// its hue_quadrature): lightness J, brightness Q, chroma C, colorfulness M, saturation s, hue h, hue quadrature H;
// CAM16-UCS (J', a', b'; Li 2017 §4, colour-science's JMh_CAM16_to_CAM16UCS) and its Euclidean distance; HCT (Material's
// hue, chroma, tone: CAM16 h and C under its viewing conditions, tone CIE 1976 L* of Y; material-color-utilities,
// typescript/hct/viewing_conditions.ts and cam16.ts, Apache-2.0); corresponding colors through CAT16 (von Kries,
// complete adaptation, Li 2017 §3; colour-science's chromatic_adaptation_VonKries with CAT_CAT16).
//
// Everything the color does not change (D, F_L, n, z, N_bb, N_cb, the white's responses, A_w) is computed here once.
// At run time the sharpened, adapted responses RGB_c (CIECAM02: the Hunt-Pointer-Estévez responses) are one matrix on

// parts, registered, and the number as text that adds them up, so each reaches the next step and var() as the double
// calc() worked out (a registered number alone keeps 6 significant digits). A class .cam-<id> on an element inside
// .gamut-color-extract-read gives --cam-<id>-j, -q, -c, -m, -s, -h (degrees), -hq (H), and for UCS -jp, -ap, -bp;
// .cam-<id>-de gives --cam-<id>-de, the distance from .cam-<ref>'s. A script reads one exactly with keep.mjs's KEPT on
// the element that has the class.
//   import { conditions, SURROUNDS, D65, cam, ucs, hct, cat16, css } from './v19-cam.mjs'
//   conditions({ LA, Yb, surround, white, model })  the constants of one set of viewing conditions
//   cam(id, cond) -> { css, read }                   the model's CSS for class .cam-<id>; read: its output names
//   ucs(id) -> css                                   J', a', b' from .cam-<id>'s J, M, h; de(id, ref): their distance
//   hct(id) -> css                                   .cam-<id>-tone: --cam-<id>-tone, CIE 1976 L* of Y (Material's T)
//   cat16(id, from, to) -> css                       .cam-<id>: --cam-<id>-x, -y, -z, the corresponding color's XYZ
// Numbers are written with every digit a double has (String()).

import { keep } from './v04-keep.mjs';

// Surround induction factors, CIE 159:2004 table 1 (CAM16 keeps them, Li 2017 table 1): F, c, N_c
export const SURROUNDS = { average: { F: 1, c: 0.69, Nc: 1 }, dim: { F: 0.9, c: 0.59, Nc: 0.9 }, dark: { F: 0.8, c: 0.525, Nc: 0.8 } };
// CSS Color 4's D65 (xy 0.3127, 0.3290, as gamut's xyz-d65), Y 1; Material's D65 white (utils.whitePointD65()),
// Y 100; CIE illuminant A (colour-science's CCS_ILLUMINANTS, CIE 1931 2°, xy 0.44758 0.40745)
const fromXY = (x, y) => [x / y, 1, (1 - x - y) / y];
export const D65 = fromXY(0.3127, 0.329), D65_MATERIAL = [95.047, 100, 108.883], ILLUMINANT_A = fromXY(0.44758, 0.40745);
// Material's default viewing conditions (viewing_conditions.ts: ViewingConditions.make() with its defaults): adapting
// luminance 200/π · Y(L* 50)/100 cd/m², background L* 50, surround 2 (average: F 1, c 0.69, N_c 1), the illuminant not discounted
const yFromLstar = (l) => 100 * Math.pow((l + 16) / 116, 3);
export const HCT = { LA: 200 / Math.PI * yFromLstar(50) / 100, Yb: yFromLstar(50), surround: 'average', white: D65_MATERIAL };

// the matrices: M16 (Li 2017 eq. 2), CAT02 and the Hunt-Pointer-Estévez matrix (CIE 159:2004), as colour-science holds them
export const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
export const CAT02 = [[0.7328, 0.4296, -0.1624], [-0.7036, 1.6975, 0.0061], [0.003, 0.0136, 0.9834]];
export const HPE = [[0.38971, 0.68898, -0.07868], [-0.22981, 1.1834, 0.04641], [0, 0, 1]];
export const mul = (M, v) => M.map((r) => r.reduce((s, m, i) => s + m * v[i], 0));
export const mmul = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, a, k) => s + a * B[k][j], 0)));
export const inv = (M) => { const [[a, b, c], [d, e, f], [g, h, i]] = M, det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [[(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det], [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det], [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det]]; };
const diag = (v) => v.map((x, i) => v.map((_, j) => (i === j ? x : 0)));
export const spow = (x, p) => Math.sign(x) * Math.pow(Math.abs(x), p);

// one set of viewing conditions: LA the adapting luminance (cd/m²), Yb the background's Y (0 to 100), surround a key of
// SURROUNDS, white the reference white's XYZ (any scale: its Y is Y_w), model 'cam16' or 'ciecam02'
export function conditions({ LA, Yb, surround = 'average', white = D65, model = 'cam16' }) {
  // the model is written on XYZ 0 to 100: the white's Y is 100 (W), and this page's XYZ (white's Y 1) is scaled by 100
  const S = SURROUNDS[surround], W = white.map((v) => v * 100 / white[1]), Mcat = model === 'cam16' ? M16 : CAT02;
  const RGBw = mul(Mcat, W);
  let D = S.F * (1 - (1 / 3.6) * Math.exp((-LA - 42) / 92)); if (model === 'cam16') D = Math.min(1, Math.max(0, D));
  const DRGB = RGBw.map((v) => D * 100 / v + 1 - D);
  const k = 1 / (5 * LA + 1), k4 = k ** 4, FL = 0.2 * k4 * 5 * LA + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * LA);
  const n = Yb / 100, z = 1.48 + Math.sqrt(n), Nbb = 0.725 * Math.pow(1 / n, 0.2), Ncb = Nbb;
  // the matrix from XYZ (0 to 100) to the responses the compression takes: CAM16 D_RGB ∘ M16; CIECAM02
  // M_HPE M_CAT02⁻¹ D_RGB ∘ M_CAT02 (colour-science's RGB_to_rgb after full_chromatic_adaptation_forward); Mc takes the page's
  const adapt = mmul(diag(DRGB), Mcat), M100 = model === 'cam16' ? adapt : mmul(mmul(HPE, inv(CAT02)), adapt);
  const Mc = M100.map((r) => r.map((v) => v * 100));
  const compress = (v) => Math.sign(v) * 400 * Math.pow(FL * Math.abs(v) / 100, 0.42) / (Math.pow(FL * Math.abs(v) / 100, 0.42) + 27.13) + 0.1;
  const RGBaw = mul(M100, W).map(compress);
  const Aw = (2 * RGBaw[0] + RGBaw[1] + RGBaw[2] / 20 - 0.305) * Nbb;
  return { model, LA, Yb, surround, white, W, Mc, D, FL, n, z, Nbb, Ncb, c: S.c, Nc: S.Nc, F: S.F, RGBaw, Aw };
}

const S = (x) => String(x);
const lin = (r) => `(${S(r[0])} * var(--gamut-x) + ${S(r[1])} * var(--gamut-y) + ${S(r[2])} * var(--gamut-z))`.replace(/\+ -/g, '- ');
const cspow = (x, p) => `(sign(${x}) * pow(abs(${x}), ${p}))`;
// a rule of kept steps: k(name, expr) keeps expr (parenthesized, keep() multiplies it) as --name
const kept = () => { const props = [], decls = [];
  return { props, decls, k: (n, e) => { const p = keep(n, `(${e})`); props.push(...p.props); decls.push(...p.decls); },
    css: (sel) => `${props.join('\n')}\n${sel} {\n  ${decls.join('\n  ')}\n}` }; };

// the model's CSS for .cam-<id>: outputs --cam-<id>-j, -q, -c, -m, -s, -h, -hq
export function cam(id, cond) {
  const P = `--cam-${id}`, v = (n) => `var(${P}-${n})`, { Mc, FL, Nbb, Ncb, Nc, c, z, n, Aw } = cond;
  const R = kept(), k = (n, e) => R.k(`${P}-${n}`, e);
  // the responses, then their compression (colour-science's post_adaptation_non_linear_response_compression_forward)
  ['r', 'g', 'b'].forEach((ch, i) => k(`${ch}c`, lin(Mc[i])));
  const comp = (ch) => `sign(${v(ch + 'c')}) * 400 * pow(${S(FL)} * abs(${v(ch + 'c')}) / 100, 0.42) / (pow(${S(FL)} * abs(${v(ch + 'c')}) / 100, 0.42) + 27.13) + 0.1`;
  ['r', 'g', 'b'].forEach((ch) => k(`${ch}a`, comp(ch)));
  // opponent dimensions; hue (degrees, 0 to 360), eccentricity, achromatic response
  k('a', `${v('ra')} - 12 * ${v('ga')} / 11 + ${v('ba')} / 11`);
  k('b', `(${v('ra')} + ${v('ga')} - 2 * ${v('ba')}) / 9`);
  k('h', `mod(atan2(${v('b')}, ${v('a')}) / 1deg + 360, 360)`);
  k('et', `(cos(${v('h')} * pi / 180 + 2) + 3.8) / 4`);
  k('aa', `(2 * ${v('ra')} + ${v('ga')} + ${v('ba')} / 20 - 0.305) * ${S(Nbb)}`);
  // J, Q (sign-preserving powers as colour-science's spow; Q's root of J likewise, so a stimulus past black reads a sign, not NaN)
  k('j', `100 * ${cspow(`${v('aa')} / ${S(Aw)}`, S(c * z))}`);
  k('q', `${S(4 / c)} * ${cspow(`${v('j')} / 100`, 0.5)} * ${S(Aw + 4)} * ${S(Math.pow(FL, 0.25))}`);
  // t, C, M, s: s is 100 sqrt(M / Q), written as Material's cam16.ts has it, 50 sqrt(t^0.9 (1.64 - 0.29^n)^0.73 c / (A_w + 4)),
  // the same quantity with J cancelled, so black (Q 0) reads 0 as colour-science's sdiv gives it
  k('t', `${S(50000 / 13 * Nc * Ncb)} * ${v('et')} * hypot(${v('a')}, ${v('b')}) / (${v('ra')} + ${v('ga')} + 21 * ${v('ba')} / 20)`);
  k('al', `${cspow(v('t'), 0.9)} * ${S(Math.pow(1.64 - Math.pow(0.29, n), 0.73))}`);
  k('c', `${v('al')} * ${cspow(`${v('j')} / 100`, 0.5)}`);
  k('m', `${v('c')} * ${S(Math.pow(FL, 0.25))}`);
  k('s', `50 * ${cspow(`${v('al')} * ${S(c)} / ${S(Aw + 4)}`, 0.5)}`);
  // hue quadrature as colour-science's hue_quadrature: the four segments of CIE 159:2004's table, the red end as it writes it
  k('hq', hueQuadrature(v('h')));
  return { props: R.props, decls: R.decls, css: R.css(`.cam-${id}`), read: ['j', 'q', 'c', 'm', 's', 'h', 'hq'].map((x) => `${P}-${x}`) };
}
// H from h: colour-science's hue_quadrature. Segment i of (h_i, e_i, H_i) for h in [h_i, h_i+1): H_i + 100 (h-h_i)/e_i / ((h-h_i)/e_i +
// (h_i+1-h)/e_i+1); below 20.14: 385.9 + 14.1 (h/0.856) / (h/0.856 + (20.14-h)/0.8); from 237.53: 300 + 85.9 (h-237.53)/1.2 /
// ((h-237.53)/1.2 + (360-h)/0.856). A weight is 1 in its segment: at or past its start, before its end.
export const HUE = { h: [20.14, 90, 164.25, 237.53, 380.14], e: [0.8, 0.7, 1, 1.2, 0.8], H: [0, 100, 200, 300, 400] };
function hueQuadrature(h) {
  const inSeg = (lo, hi) => `clamp(0, sign(${h} - ${lo}) + 1, 1) * clamp(0, sign(${hi} - ${h}), 1)`;
  const segs = [];
  segs.push(`${inSeg(-1, 20.14)} * (385.9 + (14.1 * ${h} / 0.856) / (${h} / 0.856 + (20.14 - ${h}) / 0.8))`);
  for (let i = 0; i < 3; i++) segs.push(`${inSeg(HUE.h[i], HUE.h[i + 1])} * (${HUE.H[i]} + (100 * (${h} - ${HUE.h[i]}) / ${HUE.e[i]}) / ((${h} - ${HUE.h[i]}) / ${HUE.e[i]} + (${HUE.h[i + 1]} - ${h}) / ${HUE.e[i + 1]}))`);
  segs.push(`${inSeg(237.53, 361)} * (300 + (85.9 * (${h} - 237.53) / 1.2) / ((${h} - 237.53) / 1.2 + (360 - ${h}) / 0.856))`);
  return segs.join(' + ');
}
// the same in JS (for a page's labels; the oracle at check time is colour-science)
export function hueQuadratureJS(h) {
  if (h < 20.14) return 385.9 + (14.1 * h / 0.856) / (h / 0.856 + (20.14 - h) / 0.8);
  if (h >= 237.53) return 300 + (85.9 * (h - 237.53) / 1.2) / ((h - 237.53) / 1.2 + (360 - h) / 0.856);
  const i = HUE.h.findIndex((x, k) => h >= x && h < HUE.h[k + 1]);
  return HUE.H[i] + (100 * (h - HUE.h[i]) / HUE.e[i]) / ((h - HUE.h[i]) / HUE.e[i] + (HUE.h[i + 1] - h) / HUE.e[i + 1]);
}

// The inverse model (colour-science's CAM16_to_XYZ; Li 2017 appendix): .cam-<id> gives --cam-<id>-x, -y, -z, the XYZ (white's Y 1)
// of the stimulus whose J, C and h under `cond` are .cam-<from>'s. The opponent dimensions come from one formula: the
// reference's two branches (dividing by sin h or cos h, whichever is larger) are the same expression once multiplied
// through, and multiplied through by t as well, a = K p2 t cos h / Dn, b = K p2 t sin h / Dn with Dn = p1 t + t ((2 + p3)
// 220/1403 cos h - 27/1403 sin h + p3 6300/1403 sin h) and p1 t = 50000/13 N_c N_cb e_t, so no step divides by a small
// number or carries an infinity; a grey (t 0) gives a, b 0, as the reference gives.
export function inverse(id, from, cond) {
  const P = `--cam-${id}`, F = `--cam-${from}`, v = (n) => `var(${P}-${n})`, { Mc, FL, Nbb, Ncb, Nc, c, z, n, Aw } = cond;
  const R = kept(), k = (n, e) => R.k(`${P}-${n}`, e);
  const p3 = 21 / 20, K = (2 + p3) * 460 / 1403, hr = `${v('h')} * pi / 180`;
  k('t', cspow(`var(${F}-c) / (${cspow(`var(${F}-j) / 100`, 0.5)} * ${S(Math.pow(1.64 - Math.pow(0.29, n), 0.73))})`, S(1 / 0.9)));
  k('h', `var(${F}-h)`);
  k('et', `(cos(${hr} + 2) + 3.8) / 4`);
  k('aa', `${S(Aw)} * ${cspow(`var(${F}-j) / 100`, S(1 / (c * z)))}`);
  k('p2', `${v('aa')} / ${S(Nbb)} + 0.305`);
  k('dn', `${S(50000 / 13 * Nc * Ncb)} * ${v('et')} + ${v('t')} * (${S((2 + p3) * 220 / 1403)} * cos(${hr}) - ${S(27 / 1403)} * sin(${hr}) + ${S(p3 * 6300 / 1403)} * sin(${hr}))`);
  k('a', `${S(K)} * ${v('p2')} * ${v('t')} * cos(${hr}) / ${v('dn')}`);
  k('b', `${S(K)} * ${v('p2')} * ${v('t')} * sin(${hr}) / ${v('dn')}`);
  // the compressed responses from p2, a, b (colour-science's matrix_post_adaptation_non_linear_response_compression)
  const M = [[460, 451, 288], [460, -891, -261], [460, -220, -6300]];
  ['r', 'g', 'b'].forEach((ch, i) => k(`${ch}a`, `(${M[i][0]} * ${v('p2')} + ${M[i][1]} * ${v('a')} + ${M[i][2]} * ${v('b')}) / 1403`.replace(/\+ -/g, '- ')));
  // undo the compression, the adaptation and the matrix: RGB_c = sign(x) 100 / F_L (27.13 |x| / (400 - |x|))^(1/0.42), x = RGB_a - 0.1
  ['r', 'g', 'b'].forEach((ch) => k(`${ch}c`, `sign(${v(ch + 'a')} - 0.1) * ${S(100 / FL)} * pow(27.13 * abs(${v(ch + 'a')} - 0.1) / (400 - abs(${v(ch + 'a')} - 0.1)), ${S(1 / 0.42)})`));
  const Mi = inv(Mc);
  ['x', 'y', 'z'].forEach((ch, i) => k(ch, `${S(Mi[i][0])} * ${v('rc')} + ${S(Mi[i][1])} * ${v('gc')} + ${S(Mi[i][2])} * ${v('bc')}`.replace(/\+ -/g, '- ')));
  return { props: R.props, decls: R.decls, css: R.css(`.cam-${id}`) };
}

// CAM16-UCS from .cam-<id>'s J, M, h (Li 2017 eq. 24-26; colour-science's coefficients K_L 1, c1 0.007, c2 0.0228):
// --cam-<id>-jp, -ap, -bp; de(id, ref): --cam-<id>-de, the Euclidean distance to .cam-<ref>'s, read from an ancestor
export const UCS = { c1: 0.007, c2: 0.0228 };
export function ucs(id) {
  const P = `--cam-${id}`, v = (n) => `var(${P}-${n})`, R = kept(), k = (n, e) => R.k(`${P}-${n}`, e);
  k('jp', `${S(1 + 100 * UCS.c1)} * ${v('j')} / (1 + ${S(UCS.c1)} * ${v('j')})`);
  k('mp', `log(1 + ${S(UCS.c2)} * ${v('m')}) / ${S(UCS.c2)}`);
  k('ap', `${v('mp')} * cos(${v('h')} * pi / 180)`);
  k('bp', `${v('mp')} * sin(${v('h')} * pi / 180)`);
  return R.css(`.cam-${id}`);
}
export const de = (id, ref) => { const R = kept();
  R.k(`--cam-${id}-de`, `hypot(var(--cam-${id}-jp) - var(--cam-${ref}-jp), var(--cam-${id}-ap) - var(--cam-${ref}-ap), var(--cam-${id}-bp) - var(--cam-${ref}-bp))`);
  return R.css(`.cam-${id}-de`); };

// HCT's tone: CIE 1976 L* of Y against the white's Y (Material's lstarFromY: labF with ε 216/24389, κ 24389/27)
export const hct = (id) => { const R = kept(), y = 'var(--gamut-y)';
  R.k(`--cam-${id}-tone`, `116 * (clamp(0, sign(${y} - ${S(216 / 24389)}), 1) * pow(max(${y}, 0), 1 / 3) + clamp(0, sign(${S(216 / 24389)} - ${y}) + 1, 1) * (${S(24389 / 27)} * ${y} + 16) / 116) - 16`);
  return R.css(`.cam-${id}-tone`); };

// CAT16, complete adaptation (D 1), from white `from` to white `to` (XYZ, their Y 1): XYZ_c = M16⁻¹ diag(RGB_to / RGB_from) M16 XYZ
export function cat16Matrix(from, to) { const f = mul(M16, from), t = mul(M16, to); return mmul(mmul(inv(M16), diag(t.map((v, i) => v / f[i]))), M16); }
export function cat16(id, from, to) {
  const M = cat16Matrix(from, to);
  const R = kept(); ['x', 'y', 'z'].forEach((ch, i) => R.k(`--cam-${id}-${ch}`, lin(M[i])));
  return R.css(`.cam-${id}`);
}
