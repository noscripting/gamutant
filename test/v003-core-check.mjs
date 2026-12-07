// Three-engine integration check for gamutant 0.0.3 core-color additions across Chrome, WebKit and Firefox:
//   1. Live-<color> --gamut-in on .gamut-lut-filmic, -cine, -cine-65 and -kodak (0 animations, 0 fonts, <= 0.05/255)
//   2. 6-pigment .gamut-color-mix.gamut-mix-paint vs spectral.js 3.0.0 (<= 1e-4 linear sRGB, <= 1/255)
//   3. Direct-<color> multi-gamut .gamut-ciede2000-fit and .gamut-minde-3d (srgb, display-p3, rec2020, <= 0.5/255)
//   4. New .gamut-cam16-fit 3D CAM16-UCS gamut mapper (srgb, display-p3, rec2020, <= 0.15/255)
//   5. Wide-gamut .gamut-hct (display-p3, rec2020, <= 1/255) + P7 sRGB invariant on .gamut-palette-step
//   6. Zero-SVG dist/filters/shaders.css: .gamut-css-scurve (0/255), .gamut-css-reinhard (<= 1/255),
//      and .gamut-css-matrix (<= 3/255 Bradford D65->A & Machado protanopia + live mutation, 0 <svg>)
// Usage: node test/v003-core-check.mjs [--engines=Chrome,WebKit,Firefox]
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { pick, open, runEngines } from './engines.mjs';
import { spectral } from './vendor/spectral.mjs';
import { makeCubeText } from '../src/vendor/v06-tensor-lut.mjs';
import { parseCube } from '../src/vendor/v01-icc.mjs';
import { LINEAR_TO_XYZ, srgbEncode } from '../src/modules/active-set-gma.mjs';
import { exactMinDe2000, labOfLinear } from '../src/modules/ciede2000-collapse.mjs';
import { cssMatrixMarkup } from '../src/modules/css-shaders.mjs';
import { tone as srgbHctTone } from './ref/hct.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const allCss = read('dist/all.css');
const shadersCss = read('dist/filters/shaders.css');

const cl = (v) => Math.max(0, Math.min(1, v));
const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const mul3 = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, a, k) => s + a * B[k][j], 0)));
const inv3 = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};
const byteDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(srgbEncode(cl(v)) - srgbEncode(cl(b[i]))))) * 255;

// ---- 1. Tetrahedral .cube oracle ----
function evalCubeTetra(cube, rgb) {
  const N = cube.size, N1 = N - 1;
  const [cr, cg, cb] = rgb.map(cl);
  const rx = cr * N1, gx = cg * N1, bx = cb * N1;
  const r0 = Math.min(N - 2, Math.floor(rx)), g0 = Math.min(N - 2, Math.floor(gx)), b0 = Math.min(N - 2, Math.floor(bx));
  const fr = rx - r0, fg = gx - g0, fb = bx - b0;
  const at = (dr, dg, db) => {
    const i = (((r0 + dr) * N + (g0 + dg)) * N + (b0 + db)) * 3;
    return [cube.grid[i], cube.grid[i + 1], cube.grid[i + 2]];
  };
  const v000 = at(0, 0, 0), v111 = at(1, 1, 1);
  let w0, w1, w2, w3, v1, v2;
  if (fr >= fg) {
    if (fg >= fb) { w0 = 1 - fr; w1 = fr - fg; w2 = fg - fb; w3 = fb; v1 = at(1, 0, 0); v2 = at(1, 1, 0); }
    else if (fr >= fb) { w0 = 1 - fr; w1 = fr - fb; w2 = fb - fg; w3 = fg; v1 = at(1, 0, 0); v2 = at(1, 0, 1); }
    else { w0 = 1 - fb; w1 = fb - fr; w2 = fr - fg; w3 = fg; v1 = at(0, 0, 1); v2 = at(1, 0, 1); }
  } else {
    if (fb > fg) { w0 = 1 - fb; w1 = fb - fg; w2 = fg - fr; w3 = fr; v1 = at(0, 0, 1); v2 = at(0, 1, 1); }
    else if (fb > fr) { w0 = 1 - fg; w1 = fg - fb; w2 = fb - fr; w3 = fr; v1 = at(0, 1, 0); v2 = at(0, 1, 1); }
    else { w0 = 1 - fg; w1 = fg - fr; w2 = fr - fb; w3 = fb; v1 = at(0, 1, 0); v2 = at(1, 1, 0); }
  }
  return [0, 1, 2].map((c) => w0 * v000[c] + w1 * v1[c] + w2 * v2[c] + w3 * v111[c]);
}
const CUBES = {
  filmic: parseCube(makeCubeText('filmic', 17)),
  cine: parseCube(makeCubeText('cine', 17)),
  'cine-65': parseCube(makeCubeText('cine', 65)),
  kodak: parseCube(makeCubeText('kodak', 17)),
};
const LUT_COLORS = ['#1c3cbe', '#fcd200', 'rgb(210 90 40)', 'hsl(200 80% 45%)', 'oklch(0.65 0.18 140)', 'color(display-p3 0.9 0.2 0.1)', 'color-mix(in oklch, #ff2040 40%, #00d0ff)'];

// ---- 2. 6-pigment KM cases ----
const KM6_CASES = [
  [['#002185', 25], ['#fcd200', 25], ['#ff2702', 15], ['#00a86b', 15], ['#ffffff', 10], ['#000000', 10]],
  [['#020202', 30], ['#002185', 30], ['#101820', 20], ['#301010', 10], ['#fcd200', 5], ['#ffffff', 5]],
  [['#000000', 10], ['#000000', 20], ['#000000', 20], ['#000000', 20], ['#000000', 20], ['#000000', 10]],
  [['#1c3cbe', 10], ['#000000', 0], ['#fcd200', 20], ['#ffffff', 0], ['#d62d84', 30], ['#00a86b', 40]],
].map((paints) => {
  const m = spectral.mix(...paints.map(([h, w]) => [new spectral.Color(h), w / 100]));
  return { paints, lrgb: m.lRGB, srgb: m.sRGB };
});

// ---- 3. 3D GMA Oracles (OkLab, CIEDE2000, CAM16-UCS) ----
const P3_TO_SRGB = mul3(inv3(LINEAR_TO_XYZ.srgb), LINEAR_TO_XYZ['display-p3']);
const REC_TO_SRGB = mul3(inv3(LINEAR_TO_XYZ.srgb), LINEAR_TO_XYZ.rec2020);
const SRGB_TO_P3 = mul3(inv3(LINEAR_TO_XYZ['display-p3']), LINEAR_TO_XYZ.srgb);
const SRGB_TO_REC = mul3(inv3(LINEAR_TO_XYZ.rec2020), LINEAR_TO_XYZ.srgb);
const SRGB_TO_A98 = mul3(inv3(LINEAR_TO_XYZ['a98-rgb']), LINEAR_TO_XYZ.srgb);
const SRGB_TO_PRO = mul3(inv3(LINEAR_TO_XYZ['prophoto-rgb']), LINEAR_TO_XYZ.srgb);
const XYZ_TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
const LMS_TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
const exactOklab3D = (dest, rgbSrgbLin) => {
  const M1 = mul3(XYZ_TO_LMS, LINEAR_TO_XYZ[dest]);
  const xt = mv(mul3(inv3(LINEAR_TO_XYZ[dest]), LINEAR_TO_XYZ.srgb), rgbSrgbLin);
  if (xt.every((v) => v >= 0 && v <= 1)) return xt;
  const okT = mv(LMS_TO_OKLAB, mv(mul3(XYZ_TO_LMS, LINEAR_TO_XYZ.srgb), rgbSrgbLin).map((l) => Math.cbrt(Math.max(1e-12, l))));
  const d2 = (x) => { const ok = mv(LMS_TO_OKLAB, mv(M1, x).map((l) => Math.cbrt(Math.max(1e-12, l)))); return (ok[0] - okT[0]) ** 2 + (ok[1] - okT[1]) ** 2 + (ok[2] - okT[2]) ** 2; };
  let best = { x: xt.map(cl), f: d2(xt.map(cl)) };
  for (let ax = 0; ax < 3; ax++) for (const b of [0, 1]) for (let i = 0; i <= 14; i++) for (let j = 0; j <= 14; j++) {
    const x = [0, 0, 0]; x[ax] = b; x[(ax + 1) % 3] = (i / 14) ** 2.4; x[(ax + 2) % 3] = (j / 14) ** 2.4;
    const f = d2(x); if (f < best.f) best = { x, f };
  }
  let x = [...best.x], step = 0.04;
  for (let it = 0; it < 60; it++) {
    let imp = false;
    for (let k = 0; k < 3; k++) for (const dir of [-1, 1]) {
      const q = [...x]; q[k] = cl(q[k] + dir * step);
      const f = d2(q); if (f < best.f) { x = q; best = { x, f }; imp = true; }
    }
    if (!imp) step *= 0.5;
  }
  return best.x;
};

const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
const wp = [95.047, 100, 108.883];
const yFromL = (l) => { const f = (l + 16) / 116; return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27)); };
const La = (200 / Math.PI) * yFromL(50) / 100;
const W16 = M16.map((r) => r[0] * wp[0] + r[1] * wp[1] + r[2] * wp[2]);
const dAd = Math.min(1, Math.max(0, 1 - Math.exp((-La - 42) / 92) / 3.6));
const rgbD = W16.map((w) => dAd * (100 / w) + 1 - dAd);
const k4 = (1 / (5 * La + 1)) ** 4, fl = k4 * La + 0.1 * (1 - k4) ** 2 * Math.cbrt(5 * La);
const nC = yFromL(50) / 100, cz = 0.69 * (1.48 + Math.sqrt(nC)), nbb = 0.725 / nC ** 0.2;
const rgbAW = W16.map((w, i) => { const f = (fl * rgbD[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
const AWN = 2 * rgbAW[0] + rgbAW[1] + 0.05 * rgbAW[2], P1K = (50000 / 13) * nbb, K73 = (1.64 - 0.29 ** nC) ** 0.73;
const FL25 = Math.pow(fl, 0.25), COS2 = Math.cos(2), SIN2 = Math.sin(2);
const adapt = (y) => Math.sign(y) * 400 / (1 + 27.13 * Math.exp(-0.42 * Math.log(Math.max(1e-9, Math.abs(y)))));
const unadapt = (a) => Math.sign(a) * (100 / fl) * Math.pow((27.13 * Math.abs(a)) / (400 - Math.abs(a)), 1 / 0.42);
const ucsFromA = (a) => {
  const A = Math.max(1e-9, 2 * a[0] + a[1] + 0.05 * a[2] - 0.305);
  const J = 100 * Math.pow(A / AWN, cz);
  const Jp = 1.7 * J / (1 + 0.007 * J);
  const ac = (11 * a[0] - 12 * a[1] + a[2]) / 11, bc = (a[0] + a[1] - 2 * a[2]) / 9;
  const r = Math.max(1e-9, Math.hypot(ac, bc)), ch = ac / r, sh = bc / r;
  const eh = 0.25 * (COS2 * ch - SIN2 * sh + 3.8);
  const t = P1K * eh * r / Math.max(1e-9, a[0] + a[1] + 1.05 * a[2] + 0.305);
  const M = FL25 * K73 * Math.pow(Math.max(0, t), 0.9) * Math.sqrt(J / 100);
  const Mp = Math.log(1 + 0.0228 * M) / 0.0228;
  return [Jp, Mp * ch, Mp * sh];
};
const exactCam16Ucs = (dest, rgbSrgbLin) => {
  const M = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * rgbD[i] * fl * LINEAR_TO_XYZ[dest][k][j], 0) * 100));
  const xt = mv(mul3(inv3(LINEAR_TO_XYZ[dest]), LINEAR_TO_XYZ.srgb), rgbSrgbLin);
  if (xt.every((v) => v >= 0 && v <= 1)) return xt;
  const ucsT = ucsFromA(mv(M, xt).map(adapt));
  const d2 = (x) => { const u = ucsFromA(mv(M, x).map(adapt)); return (u[0] - ucsT[0]) ** 2 + (u[1] - ucsT[1]) ** 2 + (u[2] - ucsT[2]) ** 2; };
  let best = { x: xt.map(cl), f: d2(xt.map(cl)) };
  for (let ax = 0; ax < 3; ax++) for (const b of [0, 1]) for (let i = 0; i <= 14; i++) for (let j = 0; j <= 14; j++) {
    const x = [0, 0, 0]; x[ax] = b; x[(ax + 1) % 3] = (i / 14) ** 2.4; x[(ax + 2) % 3] = (j / 14) ** 2.4;
    const f = d2(x); if (f < best.f) best = { x, f };
  }
  let x = [...best.x], step = 0.04;
  for (let it = 0; it < 60; it++) {
    let imp = false;
    for (let k = 0; k < 3; k++) for (const dir of [-1, 1]) {
      const q = [...x]; q[k] = cl(q[k] + dir * step);
      const f = d2(q); if (f < best.f) { x = q; best = { x, f }; imp = true; }
    }
    if (!imp) step *= 0.5;
  }
  return best.x;
};

// Wide-gamut HCT oracle (exact CAM16 J,C,h + CIE Y(tone) in destination linear RGB [0,1]^3)
function exactWideHct(dest, hueDeg, chroma, tone) {
  const Y = yFromL(tone);
  const M16_INV = inv3(M16);
  const XYZ_TO_DST = inv3(LINEAR_TO_XYZ[dest]);
  const LIN = mul3(XYZ_TO_DST, M16_INV.map((r) => r.map((x, j) => x / (100 * rgbD[j]))));
  const rad = (hueDeg * Math.PI) / 180, ch = Math.cos(rad), sh = Math.sin(rad);
  const eh = 0.25 * (Math.cos(rad + 2) + 3.8);
  const linForJ = (J) => {
    const t = Math.pow(chroma / (Math.sqrt(J / 100) * K73), 1 / 0.9);
    const A = AWN * Math.pow(J / 100, 1 / cz);
    const p2 = A / nbb + 0.305;
    const p1 = (50000 / 13) * nbb * eh;
    const gam = 23 * (p2 + 0.305) * t / (23 * p1 + 11 * t * ch + 108 * t * sh);
    const a = gam * ch, b = gam * sh;
    return mv(LIN, [460 * p2 + 451 * a + 288 * b, 460 * p2 - 891 * a - 261 * b, 460 * p2 - 220 * a - 6300 * b].map((x) => unadapt(x / 1403)));
  };
  const yOf = (lin) => LINEAR_TO_XYZ[dest][1][0] * lin[0] + LINEAR_TO_XYZ[dest][1][1] * lin[1] + LINEAR_TO_XYZ[dest][1][2] * lin[2];
  // Binary search J for interior exact chroma; if out of [0,1]^3, binary search max chroma in [0, chroma]
  const solveC = (cTry) => {
    let lo = 1e-4, hi = 100;
    const evalC = (J) => {
      const t = cTry <= 1e-6 ? 0 : Math.pow(cTry / (Math.sqrt(J / 100) * K73), 1 / 0.9);
      const p2 = AWN * Math.pow(J / 100, 1 / cz);
      const p1 = (50000 / 13) * nbb * eh;
      const gam = t === 0 ? 0 : 23 * (p2 + 0.305) * t / (23 * p1 + 11 * t * ch + 108 * t * sh);
      const a = gam * ch, b = gam * sh;
      return mv(LIN, [460 * p2 + 451 * a + 288 * b, 460 * p2 - 891 * a - 261 * b, 460 * p2 - 220 * a - 6300 * b].map((x) => unadapt(x / 1403)));
    };
    for (let it = 0; it < 50; it++) {
      const mid = (lo + hi) / 2;
      if (yOf(evalC(mid)) * 100 < Y) lo = mid; else hi = mid;
    }
    return evalC((lo + hi) / 2);
  };
  const inside = (lin) => lin.every((v) => v >= -1e-9 && v <= 1 + 1e-9);
  const full = solveC(chroma);
  if (inside(full)) return full.map(cl);
  let lo = 0, hi = chroma;
  for (let it = 0; it < 45; it++) {
    const mid = (lo + hi) / 2;
    if (inside(solveC(mid))) lo = mid; else hi = mid;
  }
  return solveC(lo).map(cl);
}

// ---- 4. Minimal PNG encode/decode for zero-SVG shader pixel verification ----
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const pngChunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 4, 'ascii'); data.copy(out, 8); out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
function readPngRgb(buf, x, y) {
  let off = 8, w = 0, bitDepth = 8, colorType = 6; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = (colorType === 6 ? 4 : colorType === 2 ? 3 : 1) * (bitDepth / 8), stride = w * bpp, raw = inflateSync(Buffer.concat(idat)), recon = Buffer.alloc((y + 1) * stride);
  for (let row = 0; row <= y; row++) {
    const f = raw[row * (stride + 1)], src = row * (stride + 1) + 1, dst = row * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? recon[dst + i - bpp] : 0, b = row > 0 ? recon[dst - stride + i] : 0, c = row > 0 && i >= bpp ? recon[dst - stride + i - bpp] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      recon[dst + i] = (raw[src + i] + p) & 255;
    }
  }
  const idx = y * stride + x * bpp;
  return [recon[idx], recon[idx + 1], recon[idx + 2]];
}
const PATCHES = [[0, 0, 0], [32, 48, 80], [128, 128, 128], [220, 50, 40], [40, 200, 70], [45, 90, 230], [255, 255, 255]];
const PW = 16, PH = 16, W = PATCHES.length * PW;
function makeChartPng() {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(PH, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((W * 4 + 1) * PH);
  for (let y = 0; y < PH; y++) {
    const row = y * (W * 4 + 1); raw[row] = 0;
    for (let x = 0; x < W; x++) {
      const [r, g, b] = PATCHES[Math.floor(x / PW)], o = row + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  return 'data:image/png;base64,' + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}
const chartUrl = makeChartPng();
const BRADFORD_A = [[1.0478, 0.0229, -0.0502], [0.0296, 0.9905, -0.0171], [-0.0092, 0.0151, 0.7519]];
const MACHADO_PROTAN = [[0.1523, 1.0526, -0.2049], [0.1145, 0.7863, 0.0992], [-0.0039, -0.0481, 1.0520]];
const matStyle = (M) => M.map((row, r) => row.map((v, c) => `--gamut-m${r}${c}:${v}`).join(';')).join(';');

// ---- Test case sets ----
const GMA_P3_IN = [
  ['p3-red', [1, 0, 0]], ['p3-green', [0, 1, 0]], ['p3-blue', [0, 0, 1]],
  ['p3-cyan', [0, 1, 1]], ['p3-mag', [1, 0, 1]], ['p3-org', [1, 0.35, 0]],
].map(([n, p3]) => ({ n, css: `color(display-p3-linear ${p3.join(' ')})`, rgbS: mv(P3_TO_SRGB, p3) }));
const GMA_REC_IN = [
  ['rec-red', [1, 0, 0]], ['rec-green', [0, 1, 0]], ['rec-blue', [0, 0, 1]],
  ['rec-cyan', [0, 1, 1]], ['rec-mag', [1, 0, 1]],
].map(([n, rec]) => {
  const rgbS = mv(REC_TO_SRGB, rec);
  return { n, css: `color(srgb-linear ${rgbS.map((v) => +v.toFixed(7)).join(' ')})`, rgbS };
});
const HCT_WIDE_CASES = [
  ['display-p3', 25, 115, 50], ['display-p3', 142, 110, 70], ['display-p3', 260, 85, 45], ['display-p3', 320, 95, 55],
  ['rec2020', 25, 130, 50], ['rec2020', 142, 135, 70], ['rec2020', 260, 100, 45], ['rec2020', 112, 95, 85],
];

const coreHtml = `<!doctype html><style>${allCss}</style><body>
${LUT_COLORS.map((c, i) => `
  <i id="lr${i}" style="color:color(from ${c} srgb clamp(0,r,1) clamp(0,g,1) clamp(0,b,1) / 1)"></i>
  <i id="lf${i}" class="gamut-lut-filmic" style="--gamut-in:${c};color:var(--gamut-out)"></i>
  <i id="lc${i}" class="gamut-lut-cine" style="--gamut-in:${c};color:var(--gamut-out)"></i>
  <i id="l6${i}" class="gamut-lut-cine-65" style="--gamut-in:${c};color:var(--gamut-out)"></i>
  <i id="lk${i}" class="gamut-lut-kodak" style="--gamut-in:${c};color:var(--gamut-out)"></i>`).join('')}
${KM6_CASES.map((c, i) => `<i id="km${i}" class="gamut-color-mix gamut-mix-paint" style="--gamut-mix-count:6;${c.paints.map(([h, w], k) => `--gamut-mix-${k + 1}:${h};--gamut-mix-pct-${k + 1}:${w}`).join(';')};color:color(from var(--gamut-out) srgb-linear r g b)"></i>`).join('')}
${GMA_P3_IN.map((c, i) => `
  <i id="c2s${i}" class="gamut-ciede2000-fit" style="--gamut-in:${c.css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="cms${i}" class="gamut-cam16-fit" style="--gamut-in:${c.css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>`).join('')}
<div style="--gamut-target:display-p3">${GMA_REC_IN.map((c, i) => `
  <i id="m3p${i}" class="gamut-minde-3d" style="--gamut-in:${c.css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="c2p${i}" class="gamut-ciede2000-fit" style="--gamut-in:${c.css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="cmp${i}" class="gamut-cam16-fit" style="--gamut-in:${c.css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>`).join('')}</div>
<div style="--gamut-target:rec2020">
  <i id="cmr0" class="gamut-cam16-fit" style="--gamut-in:color(xyz-d65 0.9 0.1 0.05);color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <ul style="--gamut-in:#ff0000"><li id="p7" class="gamut-palette-step" style="--gamut-tone:50;color:color(from var(--gamut-out) srgb r g b)"></li></ul>
</div>
<div style="--gamut-target:a98-rgb">
  <i id="m3a0" class="gamut-minde-3d" style="--gamut-in:${GMA_REC_IN[0].css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="c2a0" class="gamut-ciede2000-fit" style="--gamut-in:${GMA_REC_IN[0].css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="cma0" class="gamut-cam16-fit" style="--gamut-in:${GMA_REC_IN[0].css};color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="ha0" class="gamut-hct" style="--gamut-hct-h:142;--gamut-hct-c:115;--gamut-hct-t:70;color:color(from var(--gamut-out) srgb-linear r g b)"></i>
</div>
<div style="--gamut-target:prophoto-rgb">
  <i id="m3pr0" class="gamut-minde-3d" style="--gamut-in:color(xyz-d65 0.9 0.1 0.05);color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="c2pr0" class="gamut-ciede2000-fit" style="--gamut-in:color(xyz-d65 0.9 0.1 0.05);color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="cmpr0" class="gamut-cam16-fit" style="--gamut-in:color(xyz-d65 0.9 0.1 0.05);color:color(from var(--gamut-out) srgb-linear r g b)"></i>
  <i id="hpr0" class="gamut-hct" style="--gamut-hct-h:142;--gamut-hct-c:140;--gamut-hct-t:70;color:color(from var(--gamut-out) srgb-linear r g b)"></i>
</div>
${HCT_WIDE_CASES.map(([tgt, h, c, t], i) => `<div style="--gamut-target:${tgt}"><i id="hw${i}" class="gamut-hct" style="--gamut-hct-h:${h};--gamut-hct-c:${c};--gamut-hct-t:${t};color:color(from var(--gamut-out) srgb-linear r g b)"></i></div>`).join('')}
</body>`;

const shaderHtml = `<!doctype html><style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#000}
${shadersCss}
.row{width:${W}px;height:${PH}px;background-size:100% 100%;background-repeat:no-repeat;--gamut-img:url("${chartUrl}")}
</style><body>
<div id="sc" class="row gamut-css-scurve"></div>
<div id="rh" class="row gamut-css-reinhard" style="--gamut-reinhard-k:0.65"></div>
${cssMatrixMarkup({ id: 'mx', className: 'row', style: matStyle(BRADFORD_A) })}
</body>`;

const parseLin = (s) => {
  const m = String(s).match(/color\((?:srgb-linear|srgb)\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)/);
  if (m) return [+m[1], +m[2], +m[3]];
  const r = String(s).match(/rgba?\(\s*([-\d.e+]+)[,\s]+([-\d.e+]+)[,\s]+([-\d.e+]+)/);
  return r ? [+r[1] / 255, +r[2] / 255, +r[3] / 255] : null;
};

const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (eng) => {
  const [name] = eng;
  const { browser, page } = await open(eng);
  const bad = [];
  try {
    await page.setViewportSize({ width: 256, height: 128 });
    await page.setContent(coreHtml, { timeout: 120000 });
    const data = await page.evaluate(({ nLut, nKm, nP3, nRec, nHct }) => {
      const c = (id) => getComputedStyle(document.getElementById(id)).color;
      return {
        anims: document.getAnimations({ subtree: true }).length,
        lut: Array.from({ length: nLut }, (_, i) => ({ ref: c(`lr${i}`), filmic: c(`lf${i}`), cine: c(`lc${i}`), 'cine-65': c(`l6${i}`), kodak: c(`lk${i}`) })),
        km: Array.from({ length: nKm }, (_, i) => c(`km${i}`)),
        c2s: Array.from({ length: nP3 }, (_, i) => c(`c2s${i}`)),
        cms: Array.from({ length: nP3 }, (_, i) => c(`cms${i}`)),
        m3p: Array.from({ length: nRec }, (_, i) => c(`m3p${i}`)),
        c2p: Array.from({ length: nRec }, (_, i) => c(`c2p${i}`)),
        cmp: Array.from({ length: nRec }, (_, i) => c(`cmp${i}`)),
        cmr0: c('cmr0'),
        p7: c('p7'),
        a98: { m3: c('m3a0'), c2: c('c2a0'), cm: c('cma0'), h: c('ha0') },
        pro: { m3: c('m3pr0'), c2: c('c2pr0'), cm: c('cmpr0'), h: c('hpr0') },
        hw: Array.from({ length: nHct }, (_, i) => c(`hw${i}`)),
      };
    }, { nLut: LUT_COLORS.length, nKm: KM6_CASES.length, nP3: GMA_P3_IN.length, nRec: GMA_REC_IN.length, nHct: HCT_WIDE_CASES.length });

    if (data.anims !== 0) bad.push(`anims=${data.anims}`);

    let lutWorst = 0;
    for (const row of data.lut) {
      const refRgb = parseLin(row.ref);
      for (const k of ['filmic', 'cine', 'cine-65', 'kodak']) {
        const got = parseLin(row[k]), want = evalCubeTetra(CUBES[k], refRgb);
        const err = Math.max(...got.map((v, j) => Math.abs(v - want[j]) * 255));
        lutWorst = Math.max(lutWorst, err);
        if (err > 0.05) bad.push(`lut-${k} ${err.toFixed(3)}/255`);
      }
    }

    let kmWorst = 0;
    data.km.forEach((s, i) => {
      const got = parseLin(s), want = KM6_CASES[i].lrgb;
      const err = Math.max(...got.map((v, j) => Math.abs(v - want[j])));
      kmWorst = Math.max(kmWorst, err);
      if (err > 1e-4) bad.push(`km6[${i}] ${err.toExponential(2)}`);
    });

    let c2Worst = 0, m3Worst = 0, camWorst = 0;
    GMA_P3_IN.forEach((c, i) => {
      const gotC2 = parseLin(data.c2s[i]), refC2 = exactMinDe2000('srgb', labOfLinear('srgb', c.rgbS)).x;
      const eC2 = byteDiff(gotC2, refC2); c2Worst = Math.max(c2Worst, eC2);
      if (eC2 > 0.5) bad.push(`c2k-srgb[${c.n}] ${eC2.toFixed(3)}/255`);
      const gotCm = parseLin(data.cms[i]), refCm = exactCam16Ucs('srgb', c.rgbS);
      const eCm = byteDiff(gotCm, refCm); camWorst = Math.max(camWorst, eCm);
      if (eCm > 0.15) bad.push(`cam16-srgb[${c.n}] ${eCm.toFixed(3)}/255`);
    });
    GMA_REC_IN.forEach((c, i) => {
      const gotM3 = mv(SRGB_TO_P3, parseLin(data.m3p[i])), refM3 = exactOklab3D('display-p3', c.rgbS);
      const eM3 = byteDiff(gotM3, refM3); m3Worst = Math.max(m3Worst, eM3);
      if (eM3 > 0.5) bad.push(`minde3d-p3[${c.n}] ${eM3.toFixed(3)}/255`);
      const gotC2 = mv(SRGB_TO_P3, parseLin(data.c2p[i])), refC2 = exactMinDe2000('display-p3', labOfLinear('srgb', c.rgbS)).x;
      const eC2 = byteDiff(gotC2, refC2); c2Worst = Math.max(c2Worst, eC2);
      if (eC2 > 1.1) bad.push(`c2k-p3[${c.n}] ${eC2.toFixed(3)}/255`);
      const gotCm = mv(SRGB_TO_P3, parseLin(data.cmp[i])), refCm = exactCam16Ucs('display-p3', c.rgbS);
      const eCm = byteDiff(gotCm, refCm); camWorst = Math.max(camWorst, eCm);
      if (eCm > 0.15) bad.push(`cam16-p3[${c.n}] ${eCm.toFixed(3)}/255`);
    });
    const cmrGot = mv(SRGB_TO_REC, parseLin(data.cmr0));
    if (cmrGot.some((v) => !Number.isFinite(v) || v < -0.01 || v > 1.01)) bad.push(`cam16-rec2020 out of bounds ${cmrGot}`);
    // 5-gamut a98-rgb & prophoto-rgb verification across minde-3d, ciede2000-fit, cam16-fit, and hct
    const eM3a = byteDiff(mv(SRGB_TO_A98, parseLin(data.a98.m3)), exactOklab3D('a98-rgb', GMA_REC_IN[0].rgbS));
    const eC2a = byteDiff(mv(SRGB_TO_A98, parseLin(data.a98.c2)), exactMinDe2000('a98-rgb', labOfLinear('srgb', GMA_REC_IN[0].rgbS)).x);
    const eCma = byteDiff(mv(SRGB_TO_A98, parseLin(data.a98.cm)), exactCam16Ucs('a98-rgb', GMA_REC_IN[0].rgbS));
    const eHa = byteDiff(mv(SRGB_TO_A98, parseLin(data.a98.h)), exactWideHct('a98-rgb', 142, 115, 70));
    if (eM3a > 0.5 || eC2a > 1.1 || eCma > 0.15 || eHa > 1.2) {
      bad.push(`a98-rgb m3=${eM3a.toFixed(2)} c2=${eC2a.toFixed(2)} cam=${eCma.toFixed(2)} hct=${eHa.toFixed(2)}`);
    }
    for (const [k, raw] of Object.entries(data.pro)) {
      const pGot = mv(SRGB_TO_PRO, parseLin(raw));
      if (pGot.some((v) => !Number.isFinite(v) || v < -0.02 || v > 1.02)) bad.push(`prophoto-rgb[${k}] out of bounds ${pGot}`);
    }

    // P7 invariant: .gamut-palette-step stays sRGB under --gamut-target: rec2020
    const p7Got = parseLin(data.p7).map((v) => v * 255), p7Ref = srgbHctTone(27.408, 113.357, 50);
    const p7Err = Math.max(...p7Got.map((v, j) => Math.abs(v - p7Ref[j])));
    if (p7Err > 1.5) bad.push(`palette-step P7 drift ${p7Err.toFixed(2)}/255`);

    let hctWorst = 0;
    HCT_WIDE_CASES.forEach(([tgt, h, c, t], i) => {
      const toDst = tgt === 'display-p3' ? SRGB_TO_P3 : SRGB_TO_REC;
      const got = mv(toDst, parseLin(data.hw[i])), ref = exactWideHct(tgt, h, c, t);
      const err = byteDiff(got, ref); hctWorst = Math.max(hctWorst, err);
      if (err > 1.2) bad.push(`hct-${tgt}(${h},${c},${t}) ${err.toFixed(2)}/255`);
    });

    // Zero-SVG pure-CSS shaders (scurve, reinhard, matrix + live mutation)
    await page.setContent(shaderHtml, { timeout: 120000 });
    const svgCount = await page.evaluate(() => document.querySelectorAll('svg').length);
    if (svgCount !== 0) bad.push(`shaders svgCount=${svgCount}`);
    const shot1 = await page.screenshot({ type: 'png' });
    let scWorst = 0, rhWorst = 0, mxWorst = 0;
    const checkRow = (buf, rowIdx, fn) => {
      let worst = 0;
      for (let i = 0; i < PATCHES.length; i++) {
        const got = readPngRgb(buf, i * PW + 8, rowIdx * PH + 8);
        const want = fn(PATCHES[i]);
        worst = Math.max(worst, ...got.map((v, j) => Math.abs(v - want[j])));
      }
      return worst;
    };
    scWorst = checkRow(shot1, 0, (p) => p.map((v) => { const x = v / 255; return Math.round((x <= 0.5 ? 2 * x * x : 1 - 2 * (1 - x) * (1 - x)) * 255); }));
    rhWorst = checkRow(shot1, 1, (p) => p.map((v) => { const x = v / 255; return Math.round((x / (1 - 0.65 + 0.65 * x)) * 255); }));
    mxWorst = checkRow(shot1, 2, (p) => BRADFORD_A.map((row) => Math.round(cl(row[0] * p[0] / 255 + row[1] * p[1] / 255 + row[2] * p[2] / 255) * 255)));
    // Live-mutate matrix to Machado protanopia and reinhard k to 0.85
    await page.evaluate((M) => {
      const mx = document.getElementById('mx');
      M.forEach((row, r) => row.forEach((v, c) => mx.style.setProperty(`--gamut-m${r}${c}`, String(v))));
      document.getElementById('rh').style.setProperty('--gamut-reinhard-k', '0.85');
    }, MACHADO_PROTAN);
    const shot2 = await page.screenshot({ type: 'png' });
    rhWorst = Math.max(rhWorst, checkRow(shot2, 1, (p) => p.map((v) => { const x = v / 255; return Math.round((x / (1 - 0.85 + 0.85 * x)) * 255); })));
    mxWorst = Math.max(mxWorst, checkRow(shot2, 2, (p) => MACHADO_PROTAN.map((row) => Math.round(cl(row[0] * p[0] / 255 + row[1] * p[1] / 255 + row[2] * p[2] / 255) * 255))));
    if (scWorst > 0) bad.push(`css-scurve ${scWorst}/255`);
    if (rhWorst > 1) bad.push(`css-reinhard ${rhWorst}/255`);
    if (mxWorst > 3) bad.push(`css-matrix ${mxWorst}/255`);

    return {
      bad: bad.length > 0,
      line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: lut ${lutWorst.toFixed(4)}/255, km6 ${kmWorst.toExponential(2)}, minde3d-p3 ${m3Worst.toFixed(3)}/255, c2k ${c2Worst.toFixed(3)}/255, cam16 ${camWorst.toFixed(4)}/255, hct-wide ${hctWorst.toFixed(2)}/255, shaders sc=${scWorst} rh=${rhWorst} mx=${mxWorst}/255 (0 anims, 0 svg)${bad.length ? `\n  ${bad.slice(0, 8).join('\n  ')}` : ''}`,
    };
  } finally {
    await browser.close();
  }
});

let fail = 0;
for (const r of runs) { if (r.bad) fail++; console.log(r.line); }
process.exit(fail ? 1 : 0);
