// A binary ICC profile as a function from sRGB to sRGB, in doubles: what a table sampled from the profile is held to.

//   iccSrgbMap(bytes, { intent = 1, direction = 'proof' })  ->  (rgb in 0..1) => rgb in 0..1
//     direction 'proof'   sRGB -> PCS -> the device (B2A, or the inverse of a matrix/TRC profile, clipped to 0..1)
//                         -> PCS -> sRGB: what the device can show of an sRGB color
//     direction 'device'  the three numbers are the device's own (an RGB profile only) -> PCS -> sRGB
// The PCS is ICC's D50; sRGB goes there by css-color-4's matrices (linear sRGB to XYZ D65, Bradford to D50). No black
// point compensation. Intent 0, 1 or 2 picks A2Bn and B2An, A2B0 and B2A0 where a profile has no other.
import { read, transform, evalCurve, evalCurveInv, evalClut, evalMab, mMul, mMulV, mInv3 } from '../vendor/v04-icc.mjs';

const SRGB_XYZ65 = [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]];
const D65_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
const TO50 = mMul(D65_D50, SRGB_XYZ65), FROM50 = mInv3(TO50);
const WHITE = [0.9642, 1, 0.8249];   // the PCS illuminant, ICC.1:2022 7.2.16
const toLin = (v) => (Math.abs(v) <= 0.04045 ? v / 12.92 : Math.sign(v) * ((Math.abs(v) + 0.055) / 1.055) ** 2.4);
const toGam = (v) => (Math.abs(v) <= 0.0031308 ? 12.92 * v : Math.sign(v) * (1.055 * Math.abs(v) ** (1 / 2.4) - 0.055));
const E = 216 / 24389, K = 24389 / 27;
const xyzToLab = (xyz) => { const f = xyz.map((v, i) => { const t = v / WHITE[i]; return t > E ? Math.cbrt(t) : (K * t + 16) / 116; }); return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])]; };
const labToXyz = ([L, a, b]) => { const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200, g = (f) => (f ** 3 > E ? f ** 3 : (116 * f - 16) / K); return [g(fx), g(fy), g(fz)].map((v, i) => v * WHITE[i]); };
// a tag's own encoding of the PCS: lut16Type keeps the v2 Lab encoding, lut8Type and the v4 pipelines the other
const pcsCodec = (pcs, t) => {
  if (pcs === 'XYZ') return { enc: (xyz) => xyz.map((v) => (v * 32768) / 65535), dec: (v) => v.map((x) => (x * 65535) / 32768) };
  if (pcs !== 'Lab') throw new Error(`iccSrgbMap: a ${pcs} PCS is not read`);
  const old = t.kind === 'lut' && t.bits === 16, kL = old ? 65280 / 65535 / 100 : 1 / 100, kab = old ? 256 / 65535 : 1 / 255;
  return { enc: (xyz) => { const [L, a, b] = xyzToLab(xyz); return [L * kL, (a + 128) * kab, (b + 128) * kab]; }, dec: ([L, a, b]) => labToXyz([L / kL, a / kab - 128, b / kab - 128]) };
};
const cl = (v) => Math.min(1, Math.max(0, v));
// xyzIn: a lut8Type or lut16Type fed XYZ applies its 3x3 matrix first (ICC.1:2022 10.10, 10.11)
const runTag = (t, v, xyzIn = false) => {
  if (t.kind === 'mab') return evalMab(t, v);
  if (t.kind !== 'lut') throw new Error(`iccSrgbMap: ${t.tag} is not a table`);
  if (xyzIn && t.I === 3) v = [0, 1, 2].map((r) => cl(t.matrix[3 * r] * v[0] + t.matrix[3 * r + 1] * v[1] + t.matrix[3 * r + 2] * v[2]));
  const x = v.map((c, i) => evalCurve({ kind: 'table', v: t.inT[i] }, c));
  return evalClut(t.dims, t.O, t.grid, x).map((c, i) => evalCurve({ kind: 'table', v: t.outT[i] }, c));
};

export function iccSrgbMap(bytes, { intent = 1, direction = 'proof' } = {}) {
  if (![0, 1, 2].includes(intent)) throw new RangeError('iccSrgbMap: intent is 0 (perceptual), 1 (relative colorimetric) or 2 (saturation)');
  if (direction !== 'proof' && direction !== 'device') throw new RangeError("iccSrgbMap: direction is 'proof' or 'device'");
  const pr = read(bytes), A = transform(pr, intent, 'A2B');
  if (A.kind === 'gray') throw new Error('iccSrgbMap: a gray profile is not read');
  let toPcs, fromPcs = null;   // device numbers <-> XYZ D50
  if (A.kind === 'matrix') {
    const M = [0, 1, 2].map((r) => A.columns.map((col) => col[r])), Mi = mInv3(M);
    toPcs = (d) => mMulV(M, d.map((c, i) => evalCurve(A.curves[i], c)));
    fromPcs = (xyz) => mMulV(Mi, xyz).map((c, i) => evalCurveInv(A.curves[i], cl(c)));
  } else {
    const ca = pcsCodec(pr.pcs, A);
    toPcs = (d) => ca.dec(runTag(A, d, pr.space === 'XYZ'));
    let B = null; try { B = transform(pr, intent, 'B2A'); } catch { /* a profile with no way back */ }
    if (B && B.kind !== 'matrix') { const cb = pcsCodec(pr.pcs, B); fromPcs = (xyz) => runTag(B, cb.enc(xyz).map(cl), pr.pcs === 'XYZ'); }
  }
  const channels = A.kind === 'matrix' ? 3 : A.I;
  const out = (xyz) => mMulV(FROM50, xyz).map((v) => cl(toGam(v)));
  if (direction === 'device') {
    if (channels !== 3) throw new Error(`iccSrgbMap: direction 'device' needs a three-channel profile, this one has ${channels}`);
    return (rgb) => out(toPcs(rgb.map(cl)));
  }
  if (!fromPcs) throw new Error(`iccSrgbMap: the profile has no B2A${intent} or B2A0 tag to proof through`);
  return (rgb) => out(toPcs(fromPcs(mMulV(TO50, rgb.map((v) => toLin(cl(v)))))));
}
// what the profile is: for a caller's message or a check's label
export function iccInfo(bytes, intent = 1) {
  const pr = read(bytes), A = transform(pr, intent, 'A2B'); let B = null; try { B = transform(pr, intent, 'B2A'); } catch { /* none */ }
  const kind = (t) => (!t ? null : t.kind === 'matrix' ? 'matrix/TRC' : `${pr.tags[t.tag]?.type.trim()} ${t.tag}`);
  return { version: pr.version, class: pr.cls, space: pr.space, pcs: pr.pcs, a2b: kind(A), b2a: A.kind === 'matrix' ? 'matrix/TRC inverse' : kind(B), channels: A.kind === 'matrix' ? 3 : A.I };
}
