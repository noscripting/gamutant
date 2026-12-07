// Safdar, Hardeberg & Luo, "ZCAM, a colour appearance model based on a high
// dynamic range uniform colour space", Optics Express 29 (2021), 6036–6052.
// https://doi.org/10.1364/OE.413659 (equations 1–16, 20 and Table 2).
// Their worked examples are in Supplement 1, Table S1 (CC BY 4.0).
// https://doi.org/10.6084/m9.figshare.13640927
import assert from 'node:assert/strict';
import { CAT02, D65, ILLUMINANT_A, M16, SURROUNDS, conditions, inv, mmul, mul } from '../../src/vendor/v19-cam.mjs';
import { JZAZBZ, pqEotfExact, pqOetfExact } from '../../src/modules/color-constants.mjs';
import { LMS_OK, XYZ_LMS, spaces } from './methods.mjs';

const deg = 180 / Math.PI;
const identity = x => x;
const scale = (v, k) => v.map(x => x * k);
const wrap = h => (h % 360 + 360) % 360;
const d65Paper = [0.950429, 1, 1.0889]; // Authors' white, reported in LuxPy issue 20.
const white1 = [256, 264, 202], white2 = [2103, 2259, 1401];
// XYZ and the white are absolute cd/m². Order of correlates is J, C, h, Q, M, S.
const safdar = [
  [[185, 206, 163], white1, 'average', 264, 100, [92.2520, 3.0216, 196.3524, 321.3464, 10.5252, 19.1314]],
  [[89, 96, 120], white1, 'average', 264, 100, [71.2071, 6.8539, 250.6422, 248.0394, 23.8744, 32.7963]],
  // S1.3 erratum: its F_L=1.0970, F_b=0.6155 and correlates use L_A=264,
  // Y_b=100. The printed 150/60 would give F_L=0.9086, F_b=0.4767, C_z=1.30970.
  [[79, 81, 62], white1, 'dim', 264, 100, [68.8890, 0.9774, 58.7532, 196.7686, 2.7918, 12.5916]],
  [[910, 1114, 500], white2, 'dark', 359, 16, [82.6445, 13.0838, 123.9464, 114.7431, 18.1655, 44.7277]],
  [[96, 67, 28], white2, 'dark', 359, 16, [33.0139, 19.4070, 389.7720, 45.8363, 26.9446, 86.1882]],
];
// CIE 248:2022 §7 (last row) and Colour 0.4.7's CIECAM16 reference cases
// in the range of Li et al. 2017, Appendix A (https://doi.org/10.1002/col.22131).
// https://github.com/colour-science/colour/blob/v0.4.7/colour/appearance/tests/test_ciecam16.py
const cieD65 = [95.05, 100, 108.88], cieA = [109.85, 100, 35.58];
const cie = [
  [[19.01, 20, 21.78], cieD65, 318.31, 20, [41.73120791, 0.10335574, 217.06795977, 195.37170899, 0.10743677, 2.34501507]],
  [[57.06, 43.06, 31.96], cieD65, 31.83, 20, [65.42828069, 49.67956420, 17.48659243, 152.06985268, 42.62473321, 52.94308868]],
  [[3.53, 6.56, 2.14], cieA, 318.31, 20, [21.36052893, 50.99381895, 178.86724266, 139.78582768, 53.00732582, 61.57953092]],
  [[19.01, 20, 21.78], cieA, 318.31, 20, [41.36326063, 52.81154022, 258.88676291, 194.52011798, 54.89682038, 53.12406914]],
  [[60.70, 49.60, 10.29], [96.46, 100, 108.62], 40, 16, [70.4406, 58.6035, 57.9145, 172.1555, 51.2479, 54.5604]],
];

const exact = { reg: identity, pq: identity, dot: mul };
const prime = [[1.15, 0, -0.15], [0.34, 0.66, 0], [0, 0, 1]];
const cones = mmul([
  [0.41478972, 0.579999, 0.0146480],
  [-0.2015100, 1.120649, 0.0531008],
  [-0.0166008, 0.264800, 0.6684799],
], prime);
const opponent = [[0, 1, 0], [3.524, -4.066708, 0.542708], [0.199076, 1.096799, -1.295875]];
const invCones = inv(cones), invOpponent = inv(opponent);
const epsilon = 3.7035226210190005e-11;

function adaptation(basis, white, degree) {
  const from = mul(basis, scale(white, 1 / white[1]));
  const to = mul(basis, d65Paper);
  const scaled = basis.map((row, i) => scale(row, (1 - degree) + degree * to[i] / from[i]));
  return mmul(inv(basis), scaled);
}
function intensity(xyz, math) {
  const rgb = math.dot(cones, xyz).map(x => math.pq(pqOetfExact(x, JZAZBZ.pqScale)));
  const [i, a, b] = math.dot(opponent, rgb);
  return [math.pq(Math.max(0, i - math.pq(epsilon))), math.pq(a), math.pq(b)];
}
function viewing(white, surround, la, yb, basis, math) {
  const { c: fs, F } = SURROUNDS[surround];
  const D = F * (1 - Math.exp((-la - 42) / 92) / 3.6);
  const adapt = adaptation(basis, white, D);
  const fb = Math.sqrt(yb / white[1]);
  const fl = 0.171 * Math.cbrt(la) * -Math.expm1(-48 * la / 9);
  // Table S1 uses the original reference white for Iz,w (LuxPy issue 20).
  const [iw] = intensity(white, math);
  const exponent = 1.6 * fs / fb ** 0.12;
  const brightness = 2700 * fs ** 2.2 * Math.sqrt(fb) * fl ** 0.2;
  const colourfulness = 100 * fl ** 0.2 / (fb ** 0.1 * iw ** 0.78);
  return { adapt, undo: inv(adapt), exponent, brightness, qw: brightness * iw ** exponent, colourfulness, fl };
}
const eccentricity = h => (1.015 + Math.cos((h + 89.038) / deg)) ** 0.068;
function forward(xyz, v, math) {
  if (xyz.every(x => x === 0)) return [0, 0, 0, 0, 0, 0];
  const [i, a, b] = intensity(math.dot(v.adapt, xyz.map(math.reg)), math);
  const h = wrap(Math.atan2(b, a) * deg);
  const q = v.brightness * i ** v.exponent;
  const m = v.colourfulness * (a * a + b * b) ** 0.37 * eccentricity(h);
  return [100 * q / v.qw, 100 * m / v.qw, h, q, m, 100 * v.fl ** 0.6 * Math.sqrt(m / q)].map(math.reg);
}
function inverse([j, c, h], v, math) {
  if (j === 0 && c === 0) return [0, 0, 0];
  const i = (j * v.qw / (100 * v.brightness)) ** (1 / v.exponent);
  const radius = (c * v.qw / (100 * v.colourfulness * eccentricity(h))) ** (1 / 0.74);
  const pq = math.dot(invOpponent, [i + epsilon, radius * Math.cos(h / deg), radius * Math.sin(h / deg)]);
  const rgb = pq.map(channel => math.pq(pqEotfExact(channel, JZAZBZ.pqScale).Y));
  return math.dot(v.undo, math.dot(invCones, rgb)).map(math.reg);
}
function cam16(xyz, white, la, yb, surround, math) {
  // Li's relative background is specified on a 0..100 scale.
  const v = conditions({ LA: la, Yb: 100 * yb / white[1], surround, white });
  const [r, g, b] = math.dot(v.Mc, scale(xyz, 1 / white[1]).map(math.reg)).map(x => {
    const p = math.reg((v.FL * Math.abs(x) / 100) ** 0.42);
    return math.reg(Math.sign(x) * 400 * p / (p + 27.13));
  });
  const a = (r - g) + (b - g) / 11, by = (r + g - 2 * b) / 9;
  const h = wrap(Math.atan2(by, a) * deg);
  const j = 100 * (((2 * r + g + b / 20) * v.Nbb) / v.Aw) ** (v.c * v.z);
  const q = (4 / v.c) * Math.sqrt(j / 100) * (v.Aw + 4) * v.FL ** 0.25;
  const t = 50000 / 13 * v.Nc * v.Ncb * (Math.cos(h / deg + 2) + 3.8) / 4
    * Math.hypot(a, by) / (r + g + 1.05 * b + 0.305);
  const c = t ** 0.9 * (1.64 - 0.29 ** v.n) ** 0.73 * Math.sqrt(j / 100);
  const m = c * v.FL ** 0.25;
  return [j, c, h, q, m, q ? 100 * Math.sqrt(m / q) : 0].map(math.reg);
}

const lab = xyz => mul(LMS_OK, mul(XYZ_LMS, xyz).map(Math.cbrt));
function deltaE(xyz, back, whiteY) {
  const a = lab(scale(xyz, 1 / whiteY)), b = lab(scale(back, 1 / whiteY));
  return Math.hypot(...a.map((x, i) => x - b[i]));
}
// Relative to the reference for magnitudes, percent of a turn for circular hue.
function errors(got, want) {
  return want.map((x, i) => {
    if (!Number.isFinite(got[i]) || !Number.isFinite(x)) return Infinity;
    if (i === 2) return Math.abs(wrap(got[i] - x + 180) - 180) / 3.6;
    if (x === 0) return got[i] === 0 ? 0 : Infinity;
    return 100 * Math.abs(got[i] - x) / Math.abs(x);
  });
}

const primaries = ['srgb', 'p3', 'rec2020'];
const whites = [D65, [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585], ILLUMINANT_A];
const rgb = [[0, 0, 0], [0.18, 0.18, 0.18], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1.7, 0.8, 0.2]];
const names = ['j', 'c', 'h', 'q', 'm', 's'];
const outputNames = group => names.map(k => `--gamut-${group}-${k}`);
const catNames = outputNames('cam16'), zNames = outputNames('zcam');
const coords = ['--gamut-hdr-x', '--gamut-hdr-y', '--gamut-hdr-z'];
const cases = [];
const customWhites = {};
function addCase({ id, space, code, white, whiteKey, surround, la, yb, xyz, target,
  alpha = 1, cat = 'cat16', paper, camPaper, defaults = false }) {
  const v = viewing(white, surround, la, yb, cat === 'cat02' ? CAT02 : M16, exact);
  cases.push({ id, space, code, whiteKey, whiteY: white[1], surround, la, yb, alpha, cat, defaults,
    want: forward(xyz, v, exact), cam: cam16(xyz, white, la, yb, surround, exact),
    jch: forward(target, v, exact).slice(0, 3), xyz, target, paper, camPaper });
}
// A genuinely independent inverse input for every source, including black.
for (const [i, [xyz, white, surround, la, yb, paper]] of safdar.entries()) {
  const whiteKey = i < 3 ? 's1-white' : 's1-dark';
  customWhites[whiteKey] = white;
  addCase({ id: `S1.${i + 1}`, space: 'xyz-d65', code: scale(xyz, 1 / white[1]), white, whiteKey, surround,
    la, yb, xyz, target: scale(xyz, 0.5), cat: 'cat02', paper });
}
for (const [i, [xyz, white, la, yb, camPaper]] of cie.entries()) {
  const whiteKey = 'cie-' + i;
  customWhites[whiteKey] = white;
  addCase({ id: `CIE.${i + 1}`, space: 'xyz-d65', code: scale(xyz, 1 / white[1]), white, whiteKey,
    surround: 'average', la, yb, xyz, target: scale(xyz, 0.75), camPaper });
}
const spaceNames = { srgb: 'srgb', p3: 'display-p3', rec2020: 'rec2020' };
function encode(x, space, legacy = false) {
  if (space === 'xyz-d65') return x;
  const a = Math.abs(x);
  if (space === 'rec2020') return Math.sign(x) * (legacy ? (a < 0.018053968510807
    ? 4.5 * a : 1.09929682680944 * a ** 0.45 - 0.09929682680944) : a ** (1 / 2.4));
  return Math.sign(x) * (a <= 0.0031308 ? 12.92 * a : 1.055 * a ** (1 / 2.4) - 0.055);
}
for (const la of [100, 318.31, 1000, 4000, 10000]) for (const surround of Object.keys(SURROUNDS)) {
  for (const [wi, wp] of whites.entries()) for (const sp of primaries) for (const [i, linear] of rgb.entries()) {
    const white = scale(wp, 203), whiteKey = ['d65', 'd50', 'a'][wi], space = spaceNames[sp];
    const xyz = scale(mul(spaces[sp].toXYZ, linear), 203);
    const target = scale(mul(spaces[sp].toXYZ, rgb[(i + 1) % rgb.length]), 203);
    addCase({ id: `${space}/${whiteKey}/${surround}/${la}/${i}`, space, code: linear.map(x => encode(x, space)),
      white, whiteKey, surround, la, yb: 40.6, xyz, target, alpha: [1, 0.375, 1, 0, 0.7, 1][i],
      defaults: la === 100 && surround === 'average' && wi === 0 && sp === 'srgb' });
  }
}
assert.equal(cases.length, 820);
// Exercise physical luminance as well as L_A. Include values on both sides
// of the sRGB transfer knee, narrow cone contrasts and a signed RGB channel.
for (const [i, linear] of [[1, 1, 1], [0.000001, 0.00001, 0.00002], [0.003, 0.0032, 0.004],
  [0.61, 0.613, 0.615], [-0.012, 0.8, 0.04]].entries()) {
  const white = scale(D65, 10000), xyz = scale(mul(spaces.p3.toXYZ, linear), 10000);
  addCase({ id: 'absolute-HDR-' + i, space: 'display-p3', code: linear.map(x => encode(x, 'display-p3')),
    white, whiteKey: 'd65', surround: 'average', la: 10000, yb: 2000, xyz, target: scale(xyz, 0.5) });
}

assert.equal(cases.length, 825);

export { cases, customWhites, safdar, cie, exact, viewing, forward, inverse, cam16, deltaE, errors, scale, identity, primaries, whites, rgb, names, catNames, zNames, coords, encode };
