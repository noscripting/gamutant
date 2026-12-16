import { createRequire } from 'node:module';
import { MACHADO_MATRICES as MACHADO } from '../../src/modules/common.mjs';
const Color = createRequire(import.meta.url)('colorjs.io').default;
export const clamp01 = (v) => Math.max(0, Math.min(1, v));
export const eotf = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const oetf = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * clamp01(c) ** (1 / 2.4) - 0.055);
export const toSrgb = (s) => new Color(s).to('srgb').coords.map(clamp01);
export const simCvd = (srgb, mat, sev = 1) => {
  const lin = srgb.map(eotf);
  const out = [0, 1, 2].map((i) =>
    clamp01((1 - sev) * lin[i] + sev * (mat[i][0] * lin[0] + mat[i][1] * lin[1] + mat[i][2] * lin[2]))
  );
  return out.map(oetf);
};
const yApca = ([r, g, b]) => {
  const y = 0.2126729 * r ** 2.4 + 0.7151522 * g ** 2.4 + 0.072175 * b ** 2.4;
  return y < 0.022 ? y + (0.022 - y) ** 1.414 : y;
};
const apcaAbs = (fg, bg) => {
  const yt = yApca(fg), yb = yApca(bg);
  const s = yb >= yt ? (yb ** 0.56 - yt ** 0.57) * 1.14 : (yt ** 0.62 - yb ** 0.65) * 1.14;
  return s < 0.1 ? 0 : (s - 0.027) * 100;
};
export const min4Apca = (fg, bg, sev = 1) =>
  Math.min(
    apcaAbs(fg, bg),
    ...['protan', 'deutan', 'tritan'].map((k) => apcaAbs(simCvd(fg, MACHADO[k], sev), simCvd(bg, MACHADO[k], sev))),
  );
export const APCA_CASES = [
  ['#12161e', '#eb2d2d', 75, 1],
  ['#ffffff', '#22c55e', 60, 1],
  ['#0f172a', '#3b82f6', 70, 0.7],
  ['#f8fafc', '#d97706', 65, 1],
  ['#12161e', '#eb2d2d', 60, 1],
  ['#12161e', '#eb2d2d', 60, 0.5],
];
