// Bit-accurate 3-engine CSS color arithmetic & conversion twin (Chrome 158, WebKit 26.4, Firefox 161),
// calibrated from notes/color/{computing,conversion}.md, pinned Skia skcms.cc / SkColorSpace.h,

//
// Supports all 15 CSS Color 4 spaces, exact per-engine matrices, transfer curves (including exact skcms
// powf_ on Chrome direct srgb-linear -> srgb/hsl/hwb), powerless hue thresholds, WebKit Q3 none-hue
// greying, Firefox Q4/Q77 alpha rounding, NaN/Inf sanitization, and @property serialization.

const F = Math.fround;
export const FLT_MAX = 3.4028234663852886e38;
export const ENGINES_ALL = ['Chrome', 'WebKit', 'Firefox'];

const D65 = [0.3127 / 0.3290, 1, (1 - 0.3127 - 0.3290) / 0.3290]; // [0.950455927, 1, 1.089057751]
const D50 = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585]; // [0.964295676, 1, 0.825104603]

const mm3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const mv3 = (M, v, f32 = false) => M.map((r) => {
  if (!f32) return r[0] * v[0] + r[1] * v[1] + r[2] * v[2];
  return F(F(F(r[0]) * F(v[0])) + F(F(r[1]) * F(v[1])) + F(F(r[2]) * F(v[2])));
});
const inv3 = ([[a, b, c], [d, e, f], [g, h, i]]) => {
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C;
  return [[A, c * h - b * i, b * f - c * e], [B, a * i - c * g, c * d - a * f], [C, b * g - a * h, a * e - b * d]].map((r) => r.map((x) => x / det));
};

// --- Exact CSS Color 4 §19 rational matrices (WebKit & Firefox) ---
const SRGB_TO_XYZ65 = [
  [506752 / 1228815, 87881 / 245763, 12673 / 70218],
  [87098 / 409605, 175762 / 245763, 12673 / 175545],
  [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
];
const XYZ65_TO_SRGB = inv3(SRGB_TO_XYZ65);

const P3_TO_XYZ65 = [
  [608311 / 1250200, 189793 / 714400, 198249 / 1000160],
  [35783 / 156275, 247089 / 357200, 198249 / 2500400],
  [0 / 1, 32229 / 714400, 5220557 / 5000800],
];
const XYZ65_TO_P3 = inv3(P3_TO_XYZ65);

const A98_TO_XYZ65 = [
  [0.5766690429101305, 0.1855582379065463, 0.1882286462349947],
  [0.29734497525053605, 0.6273635662554661, 0.07529145849399788],
  [0.02703136138641234, 0.07068885253582723, 0.9913375368376388],
];
const XYZ65_TO_A98 = inv3(A98_TO_XYZ65);

const REC2020_TO_XYZ65 = [
  [63426534 / 99577255, 20160776 / 139408157, 47086771 / 278816314],
  [26158966 / 99577255, 472592308 / 697040785, 8267143 / 139408157],
  [0 / 1, 19567812 / 697040785, 295819943 / 278816314],
];
const XYZ65_TO_REC2020 = inv3(REC2020_TO_XYZ65);

const BRADFORD = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
const bradfordAdapt = (src, dst) => {
  const s = mv3(BRADFORD, src), d = mv3(BRADFORD, dst);
  const diag = [[d[0] / s[0], 0, 0], [0, d[1] / s[1], 0], [0, 0, d[2] / s[2]]];
  return mm3(inv3(BRADFORD), mm3(diag, BRADFORD));
};
const SPEC_D65_TO_D50 = [
  [1.0479297925449969, 0.022946870601609652, -0.05019226628920524],
  [0.02962780877005599, 0.9904344267538799, -0.017073799063418826],
  [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371],
];
const SPEC_D50_TO_D65 = inv3(SPEC_D65_TO_D50);

const PROPHOTO_TO_XYZ50 = [
  [0.7977666449006423, 0.13518129740053308, 0.0313477341283922],
  [0.2880748288194013, 0.711835234241873, 0.00008993693872564],
  [0.0, 0.0, 0.8251046025104602],
];
const PROPHOTO_TO_XYZ65 = mm3(SPEC_D50_TO_D65, PROPHOTO_TO_XYZ50);
const XYZ65_TO_PROPHOTO = inv3(PROPHOTO_TO_XYZ65);

const XYZ65_TO_LMS = [
  [0.8190224379967030, 0.3619062600528904, -0.1288737815209879],
  [0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
  [0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
];
const LMS_TO_OK = [
  [0.2104542683093140, 0.7936177747023054, -0.0040720430116193],
  [1.9779985324311684, -2.4285922420485799, 0.4505937096174110],
  [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const OK_TO_LMS = inv3(LMS_TO_OK);
const LMS_TO_XYZ65 = inv3(XYZ65_TO_LMS);

// --- Chromium Skia matrices (include/core/SkColorSpace.h:239-264) ---
const skFx = (hex) => hex / 65536;
const CHROME_D50 = [0.96422, 1.0, 0.82521];
const CHROME_D65_TO_D50 = bradfordAdapt(D65, CHROME_D50);
const CHROME_D50_TO_D65 = inv3(CHROME_D65_TO_D50);
const CHROME_SRGB_TO_XYZ50 = [
  [skFx(0x6FA2), skFx(0x6299), skFx(0x24A0)],
  [skFx(0x38F5), skFx(0xB785), skFx(0x0F84)],
  [skFx(0x0390), skFx(0x18DA), skFx(0xB6CF)],
];
const CHROME_A98_TO_XYZ50 = [
  [skFx(0x9c18), skFx(0x348d), skFx(0x2631)],
  [skFx(0x4fa5), skFx(0xa02c), skFx(0x102f)],
  [skFx(0x04fc), skFx(0x0f95), skFx(0xbe9c)],
];
const CHROME_P3_TO_XYZ50 = [
  [0.515102, 0.291965, 0.157153],
  [0.241182, 0.692236, 0.0665819],
  [-0.00104941, 0.0418818, 0.784378],
];
const CHROME_REC2020_TO_XYZ50 = [
  [0.673459, 0.165661, 0.125100],
  [0.279033, 0.675338, 0.0456288],
  [-0.00193139, 0.0299794, 0.797162],
];
const CHROME_SRGB_TO_XYZ65 = mm3(CHROME_D50_TO_D65, CHROME_SRGB_TO_XYZ50);
const CHROME_XYZ65_TO_SRGB = inv3(CHROME_SRGB_TO_XYZ65);
const CHROME_A98_TO_XYZ65 = mm3(CHROME_D50_TO_D65, CHROME_A98_TO_XYZ50);
const CHROME_XYZ65_TO_A98 = inv3(CHROME_A98_TO_XYZ65);
const CHROME_P3_TO_XYZ65 = mm3(CHROME_D50_TO_D65, CHROME_P3_TO_XYZ50);
const CHROME_XYZ65_TO_P3 = inv3(CHROME_P3_TO_XYZ65);
const CHROME_REC2020_TO_XYZ65 = mm3(CHROME_D50_TO_D65, CHROME_REC2020_TO_XYZ50);
const CHROME_XYZ65_TO_REC2020 = inv3(CHROME_REC2020_TO_XYZ65);

// --- Exact Skia skcms_TransferFunction_eval (modules/skcms/skcms.cc:55-107) ---
const _f32Buf = new ArrayBuffer(4);
const _f32View = new Float32Array(_f32Buf);
const _i32View = new Int32Array(_f32Buf);

function skcmsLog2f(x) {
  _f32View[0] = x;
  const bits = _i32View[0];
  const e = F(F(bits) * F(1.0 / (1 << 23)));
  _i32View[0] = (bits & 0x007fffff) | 0x3f000000;
  const m = _f32View[0];
  return F(F(F(e - F(124.225514990)) - F(F(1.498030302) * m)) - F(F(1.725879990) / F(F(0.3520887068) + m)));
}

function skcmsExp2f(x) {
  const xf = F(x);
  if (xf > 128.0) return Infinity;
  if (xf < -127.0) return 0.0;
  const fract = F(xf - Math.floor(xf));
  const fbits = F(F(1 << 23) * F(F(F(xf + F(121.274057500)) - F(F(1.490129070) * fract)) + F(F(27.728023300) / F(F(4.84252568) - fract))));
  if (fbits >= 2147483648.0) return Infinity;
  if (fbits < 0) return 0.0;
  _i32View[0] = fbits | 0;
  return _f32View[0];
}

export function skcmsPowf(x, y) {
  const xf = F(x), yf = F(y);
  if (xf <= 0) return 0;
  if (xf === 1) return 1;
  return skcmsExp2f(F(skcmsLog2f(xf) * yf));
}

// Chrome direct srgb-linear -> srgb inverse sRGB transfer via exact skcms_TransferFunction_invert(&kSRGB)
const _skSrgbA = F(1 / 1.055), _skSrgbB = F(0.055 / 1.055), _skSrgbC = F(1 / 12.92), _skSrgbD = F(0.04045), _skSrgbG = F(2.4);
const _skSrgbInvD = F(_skSrgbC * _skSrgbD);
const _skSrgbInvC = F(1.0 / _skSrgbC);
const _skSrgbInvA = skcmsPowf(_skSrgbA, F(-_skSrgbG));
const _skSrgbInvG = F(1.0 / _skSrgbG);
// skcms.cc:2141-2152: tweak inv.e so inv(src(1.0f)) == 1.0f
const _skSrgb1 = skcmsPowf(F(F(_skSrgbA * 1.0) + _skSrgbB), _skSrgbG);
const _skSrgbInvE = F(1.0 - skcmsPowf(F(_skSrgbInvA * _skSrgb1), _skSrgbInvG));

export function skcmsSrgbEncode(c) {
  const s = c < 0 ? -1 : 1;
  const a = F(Math.abs(c));
  if (a < _skSrgbInvD) return F(s * F(_skSrgbInvC * a));
  return F(s * F(skcmsPowf(F(_skSrgbInvA * a), _skSrgbInvG) + _skSrgbInvE));
}

// --- Spec & per-engine transfer curves ---
const srgbDecode = (c) => {
  const a = Math.abs(c);
  return Math.sign(c) * (a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4);
};
const srgbEncode = (c) => {
  const a = Math.abs(c);
  return Math.sign(c) * (a <= 0.0031308 ? 12.92 * a : 1.055 * (a ** (1 / 2.4)) - 0.055);
};
const a98Decode = (eng, c) => {
  const g = eng === 'Chrome' ? 2.2 : 563 / 256;
  return Math.sign(c) * (Math.abs(c) ** g);
};
const a98Encode = (eng, c) => {
  const g = eng === 'Chrome' ? 1 / 2.2 : 256 / 563;
  return Math.sign(c) * (Math.abs(c) ** g);
};
const prophotoDecode = (eng, c) => {
  if (eng === 'WebKit' && c < 0) return 0;
  const a = Math.abs(c);
  if (eng === 'Chrome') return Math.sign(c) * (a ** 1.8);
  return Math.sign(c) * (a <= 16 / 512 ? a / 16 : a ** 1.8);
};
const prophotoEncode = (eng, c) => {
  if (eng === 'WebKit' && c < 0) return 0;
  const a = Math.abs(c);
  if (eng === 'Chrome') return Math.sign(c) * (a ** (1 / 1.8));
  return Math.sign(c) * (a < 1 / 512 ? 16 * a : a ** (1 / 1.8));
};
// All 3 engines use BT.2020 piecewise camera curve
const R20_A = 1.09929682680944;
const R20_B = 0.018053968510807;
const rec2020Decode = (eng, c) => {
  if (eng === 'WebKit' && c < 0) return 0;
  const a = Math.abs(c);
  return Math.sign(c) * (a < R20_B * 4.5 ? a / 4.5 : ((a + R20_A - 1) / R20_A) ** (1 / 0.45));
};
const rec2020Encode = (eng, c) => {
  if (eng === 'WebKit' && c < 0) return 0;
  const a = Math.abs(c);
  return Math.sign(c) * (a < R20_B ? 4.5 * a : R20_A * (a ** 0.45) - (R20_A - 1));
};

// --- Cylindrical RGB <-> HSL / HWB ---
function srgbToHsl([r, g, b]) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  let h = null, s = 0;
  if (d !== 0) {
    s = (l === 0 || l === 1) ? 0 : (max - l) / Math.min(l, 1 - l);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
    if (s < 0) { h = (h + 180) % 360; s = -s; }
  }
  return [h, s * 100, l * 100];
}
function hslToSrgb([h, sPct, lPct]) {
  const hh = ((h ?? 0) % 360 + 360) % 360, s = sPct / 100, l = lPct / 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + hh / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}
function srgbToHwb([r, g, b]) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = null;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return [h, min * 100, (1 - max) * 100];
}
function hwbToSrgb([h, wPct, bPct]) {
  const w = wPct / 100, bl = bPct / 100;
  if (w + bl >= 1) { const g = w / (w + bl); return [g, g, g]; }
  const rgb = hslToSrgb([h ?? 0, 100, 50]);
  return rgb.map((c) => c * (1 - w - bl) + w);
}

// --- CIE Lab <-> XYZ-D50 ---
const LAB_K = 24389 / 27, LAB_E = 216 / 24389;
function xyz50ToLab(xyz50, d50) {
  const f = xyz50.map((v, i) => {
    const r = v / d50[i];
    return r > LAB_E ? Math.cbrt(r) : (LAB_K * r + 16) / 116;
  });
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
}
function labToXyz50([L, a, b], d50) {
  const f1 = (L + 16) / 116;
  const f0 = a / 500 + f1;
  const f2 = f1 - b / 200;
  const x = f0 ** 3 > LAB_E ? f0 ** 3 : (116 * f0 - 16) / LAB_K;
  const y = L > LAB_K * LAB_E ? ((L + 16) / 116) ** 3 : L / LAB_K;
  const z = f2 ** 3 > LAB_E ? f2 ** 3 : (116 * f2 - 16) / LAB_K;
  return [x * d50[0], y * d50[1], z * d50[2]];
}

// --- Polar LCH / OKLCH with per-engine powerless hue thresholds ---
function isPowerless(eng, space, a, b, C) {
  if (space === 'oklch') {
    if (eng === 'Chrome') return C <= 0.02;
    if (eng === 'WebKit') return Math.abs(a) < 8e-6 && Math.abs(b) < 8e-6;
    return C < 1e-5 || (Math.abs(a) < 1e-5 && Math.abs(b) < 1e-5);
  }
  // lch
  if (eng === 'Chrome') return C <= 0.02;
  if (eng === 'WebKit') return Math.abs(a) < 0.0025 && Math.abs(b) < 0.0025;
  return C < 0.001 || (Math.abs(a) < 0.001 && Math.abs(b) < 0.001);
}
function rectToPolar(eng, space, [L, a, b]) {
  const C = Math.hypot(a, b);
  if (isPowerless(eng, space, a, b, C)) return [L, C, null];
  const h = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return [L, C, h];
}
function polarToRect(eng, space, [L, C, h]) {
  // WebKit Q3: converting lch()/oklch() with `none` hue to another space zeroes chroma (greys it)
  if (h === null && eng === 'WebKit' && (space === 'lch' || space === 'oklch')) {
    return [L, 0, 0];
  }
  const rad = ((h ?? 0) * Math.PI) / 180;
  return [L, C * Math.cos(rad), C * Math.sin(rad)];
}

// --- Per-engine calc sanitization & @property <color> text serialization ---
export function sanitize(eng, x) {
  if (x === null) return null;
  if (Number.isNaN(x)) return eng === 'Firefox' ? NaN : 0;
  if (!Number.isFinite(x)) return eng === 'Chrome' ? (x > 0 ? FLT_MAX : -FLT_MAX) : x;
  return eng === 'WebKit' ? x : F(x);
}

export function serializeChannel(eng, x) {
  if (x === null) return null;
  if (Number.isNaN(x)) return 0; // Across @property <color>, all 3 engines resolve NaN -> 0
  if (!Number.isFinite(x)) return eng === 'Chrome' ? (x > 0 ? FLT_MAX : -FLT_MAX) : x;
  if (eng === 'WebKit') {
    const r = Math.round(x * 1e6) / 1e6;
    return Math.abs(r) < 5e-7 ? 0 : r;
  }
  return x === 0 ? 0 : Number(F(x).toPrecision(6));
}

export function serializeAlpha(eng, a, legacyRgb = false) {
  if (a === null) return null;
  const c = Math.max(0, Math.min(1, Number.isNaN(a) ? 0 : a));
  if (eng === 'Firefox') {
    if (legacyRgb) {
      const two = Math.round(c * 100) / 100;
      return Math.round(two * 255) === Math.round(c * 255) ? two : Math.round(c * 1000) / 1000;
    }
    return Math.round(c * 1000) / 1000;
  }
  return serializeChannel(eng, c);
}

export function clampOutputSpace(eng, space, [c0, c1, c2, a = 1]) {
  let [x0, x1, x2] = [c0, c1, c2];
  if (space === 'oklab' || space === 'oklch') {
    if (x0 !== null) x0 = Math.max(0, Math.min(1, x0));
    if (space === 'oklch' && x1 !== null) x1 = Math.max(0, x1);
  } else if (space === 'lab' || space === 'lch') {
    if (x0 !== null) x0 = Math.max(0, Math.min(100, x0));
    if (space === 'lch' && x1 !== null) x1 = Math.max(0, x1);
  }
  const aa = a === null ? null : Math.max(0, Math.min(1, Number.isNaN(a) ? 0 : a));
  return [x0, x1, x2, aa];
}

export function hopColor(eng, space, [c0, c1, c2, a = 1]) {
  const cl = clampOutputSpace(eng, space, [c0, c1, c2, a]);
  return [
    serializeChannel(eng, cl[0]),
    serializeChannel(eng, cl[1]),
    serializeChannel(eng, cl[2]),
    serializeAlpha(eng, cl[3], true),
  ];
}

// --- Universal 15-space conversion ---
const z0 = (v) => (v === null ? 0 : v);

export function toXyz65(eng, space, raw) {
  const isF = eng !== 'WebKit';
  const [c0, c1, c2] = raw.map(z0);
  if (space === 'xyz-d65') return [c0, c1, c2].map((v) => (isF ? F(v) : v));
  if (space === 'xyz-d50') return mv3(eng === 'Chrome' ? CHROME_D50_TO_D65 : SPEC_D50_TO_D65, [c0, c1, c2], isF);
  if (space === 'srgb-linear') return mv3(eng === 'Chrome' ? CHROME_SRGB_TO_XYZ65 : SRGB_TO_XYZ65, [c0, c1, c2], isF);
  if (space === 'srgb') return toXyz65(eng, 'srgb-linear', [c0, c1, c2].map(srgbDecode));
  if (space === 'hsl') return toXyz65(eng, 'srgb', hslToSrgb([raw[0], c1, c2]));
  if (space === 'hwb') return toXyz65(eng, 'srgb', hwbToSrgb([raw[0], c1, c2]));
  if (space === 'display-p3-linear') return mv3(eng === 'Chrome' ? CHROME_P3_TO_XYZ65 : P3_TO_XYZ65, [c0, c1, c2], isF);
  if (space === 'display-p3') return toXyz65(eng, 'display-p3-linear', [c0, c1, c2].map(srgbDecode));
  if (space === 'a98-rgb') return mv3(eng === 'Chrome' ? CHROME_A98_TO_XYZ65 : A98_TO_XYZ65, [c0, c1, c2].map((v) => a98Decode(eng, v)), isF);
  if (space === 'prophoto-rgb') return mv3(PROPHOTO_TO_XYZ65, [c0, c1, c2].map((v) => prophotoDecode(eng, v)), isF);
  if (space === 'rec2020') return mv3(eng === 'Chrome' ? CHROME_REC2020_TO_XYZ65 : REC2020_TO_XYZ65, [c0, c1, c2].map((v) => rec2020Decode(eng, v)), isF);
  if (space === 'lab') {
    const xyz50 = labToXyz50([c0, c1, c2], eng === 'Chrome' ? CHROME_D50 : D50);
    return toXyz65(eng, 'xyz-d50', xyz50);
  }
  if (space === 'lch') return toXyz65(eng, 'lab', polarToRect(eng, 'lch', [c0, c1, raw[2]]));
  if (space === 'oklab') {
    const lms = mv3(OK_TO_LMS, [c0, c1, c2], isF).map((v) => (isF ? F(v * v * v) : v ** 3));
    return mv3(LMS_TO_XYZ65, lms, isF);
  }
  if (space === 'oklch') return toXyz65(eng, 'oklab', polarToRect(eng, 'oklch', [c0, c1, raw[2]]));
  throw new Error(`engine-twin: unsupported source space ${space}`);
}

export function fromXyz65(eng, space, xyz) {
  const isF = eng !== 'WebKit';
  if (space === 'xyz-d65') return xyz.map((v) => (isF ? F(v) : v));
  if (space === 'xyz-d50') return mv3(eng === 'Chrome' ? CHROME_D65_TO_D50 : SPEC_D65_TO_D50, xyz, isF);
  if (space === 'srgb-linear') return mv3(eng === 'Chrome' ? CHROME_XYZ65_TO_SRGB : XYZ65_TO_SRGB, xyz, isF);
  if (space === 'srgb') return fromXyz65(eng, 'srgb-linear', xyz).map((v) => (isF ? F(srgbEncode(v)) : srgbEncode(v)));
  if (space === 'hsl') return srgbToHsl(fromXyz65(eng, 'srgb', xyz));
  if (space === 'hwb') return srgbToHwb(fromXyz65(eng, 'srgb', xyz));
  if (space === 'display-p3-linear') return mv3(eng === 'Chrome' ? CHROME_XYZ65_TO_P3 : XYZ65_TO_P3, xyz, isF);
  if (space === 'display-p3') return fromXyz65(eng, 'display-p3-linear', xyz).map((v) => (isF ? F(srgbEncode(v)) : srgbEncode(v)));
  if (space === 'a98-rgb') return mv3(eng === 'Chrome' ? CHROME_XYZ65_TO_A98 : XYZ65_TO_A98, xyz, isF).map((v) => (isF ? F(a98Encode(eng, v)) : a98Encode(eng, v)));
  if (space === 'prophoto-rgb') return mv3(XYZ65_TO_PROPHOTO, xyz, isF).map((v) => (isF ? F(prophotoEncode(eng, v)) : prophotoEncode(eng, v)));
  if (space === 'rec2020') return mv3(eng === 'Chrome' ? CHROME_XYZ65_TO_REC2020 : XYZ65_TO_REC2020, xyz, isF).map((v) => (isF ? F(rec2020Encode(eng, v)) : rec2020Encode(eng, v)));
  if (space === 'lab') {
    const xyz50 = fromXyz65(eng, 'xyz-d50', xyz);
    return xyz50ToLab(xyz50, eng === 'Chrome' ? CHROME_D50 : D50).map((v) => (isF ? F(v) : v));
  }
  if (space === 'lch') return rectToPolar(eng, 'lch', fromXyz65(eng, 'lab', xyz));
  if (space === 'oklab') {
    const lms = mv3(XYZ65_TO_LMS, xyz, isF).map((v) => (isF ? F(Math.cbrt(v)) : Math.cbrt(v)));
    const ok = mv3(LMS_TO_OK, lms, isF);
    if (eng !== 'Chrome') ok[0] = Math.max(0, Math.min(1, ok[0]));
    return ok;
  }
  if (space === 'oklch') return rectToPolar(eng, 'oklch', fromXyz65(eng, 'oklab', xyz));
  throw new Error(`engine-twin: unsupported dest space ${space}`);
}

export function convert(eng, from, to, rgba) {
  const [c0, c1, c2, a = 1] = rgba;
  if (from === to) return [c0, c1, c2, a];
  const isF = eng !== 'WebKit';
  // Direct fast paths matching real engine pipelines (notes/color/conversion.md)
  if (from === 'srgb' && to === 'srgb-linear') return [srgbDecode(z0(c0)), srgbDecode(z0(c1)), srgbDecode(z0(c2)), a].map((v, i) => (i < 3 && isF ? F(v) : v));
  if (from === 'srgb-linear' && to === 'srgb') {
    const enc = eng === 'Chrome' ? skcmsSrgbEncode : (v) => (isF ? F(srgbEncode(v)) : srgbEncode(v));
    return [enc(z0(c0)), enc(z0(c1)), enc(z0(c2)), a];
  }
  if (from === 'srgb-linear' && (to === 'hsl' || to === 'hwb')) {
    const rgb = convert(eng, 'srgb-linear', 'srgb', rgba).slice(0, 3);
    return [...(to === 'hsl' ? srgbToHsl(rgb) : srgbToHwb(rgb)), a];
  }
  if (from === 'srgb' && (to === 'hsl' || to === 'hwb')) {
    const rgb = [z0(c0), z0(c1), z0(c2)];
    return [...(to === 'hsl' ? srgbToHsl(rgb) : srgbToHwb(rgb)), a];
  }
  if ((from === 'hsl' || from === 'hwb') && to === 'srgb') {
    const rgb = from === 'hsl' ? hslToSrgb([c0, z0(c1), z0(c2)]) : hwbToSrgb([c0, z0(c1), z0(c2)]);
    return [...rgb.map((v) => (isF ? F(v) : v)), a];
  }
  if (from === 'hsl' && to === 'hwb') return [...srgbToHwb(hslToSrgb([c0, z0(c1), z0(c2)])), a];
  if (from === 'hwb' && to === 'hsl') return [...srgbToHsl(hwbToSrgb([c0, z0(c1), z0(c2)])), a];
  if (from === 'display-p3' && to === 'display-p3-linear') return [srgbDecode(z0(c0)), srgbDecode(z0(c1)), srgbDecode(z0(c2)), a].map((v, i) => (i < 3 && isF ? F(v) : v));
  if (from === 'display-p3-linear' && to === 'display-p3') return [srgbEncode(z0(c0)), srgbEncode(z0(c1)), srgbEncode(z0(c2)), a].map((v, i) => (i < 3 && isF ? F(v) : v));
  if (from === 'oklab' && to === 'oklch') return [...rectToPolar(eng, 'oklch', [z0(c0), z0(c1), z0(c2)]), a];
  if (from === 'oklch' && to === 'oklab') return [...polarToRect(eng, 'oklch', [z0(c0), z0(c1), c2]), a];
  if (from === 'lab' && to === 'lch') return [...rectToPolar(eng, 'lch', [z0(c0), z0(c1), z0(c2)]), a];
  if (from === 'lch' && to === 'lab') return [...polarToRect(eng, 'lch', [z0(c0), z0(c1), c2]), a];

  const xyz = toXyz65(eng, from, [c0, c1, c2]);
  const out = fromXyz65(eng, to, xyz);
  return [...out, a];
}

// --- CSS Color 4 color-mix() with per-engine alpha rounding and none carry-forward ---
const HUE_INDEX = { hsl: 0, hwb: 0, lch: 2, oklch: 2 };
const ANALOGOUS = {
  srgb: ['r', 'g', 'b'], 'srgb-linear': ['r', 'g', 'b'],
  'display-p3': ['r', 'g', 'b'], 'display-p3-linear': ['r', 'g', 'b'],
  'a98-rgb': ['r', 'g', 'b'], 'prophoto-rgb': ['r', 'g', 'b'], rec2020: ['r', 'g', 'b'],
  'xyz-d65': ['r', 'g', 'b'], 'xyz-d50': ['r', 'g', 'b'],
  lab: ['L', 'a', 'b'], oklab: ['L', 'a', 'b'],
  lch: ['L', 'C', 'H'], oklch: ['L', 'C', 'H'],
  hsl: ['H', 'S', 'L'], hwb: ['H', 'W', 'B'],
};

function interpHue(h1, h2, p1, p2, mode = 'shorter') {
  let a = ((h1 % 360) + 360) % 360;
  let b = ((h2 % 360) + 360) % 360;
  const d = b - a;
  if (mode === 'shorter') {
    if (d > 180) a += 360;
    else if (d < -180) b += 360;
  } else if (mode === 'longer') {
    if (d > 0 && d < 180) a += 360;
    else if (d > -180 && d <= 0) b += 360;
  } else if (mode === 'increasing') {
    if (b < a) b += 360;
  } else if (mode === 'decreasing') {
    if (a < b) a += 360;
  }
  return ((a * p1 + b * p2) % 360 + 360) % 360;
}

export function mixColors(eng, space, c1, c2, p1In = null, p2In = null, hueMode = 'shorter') {
  // Normalize percentages per CSS Color 5 §2.1
  let p1 = p1In, p2 = p2In;
  if (p1 === null && p2 === null) { p1 = 0.5; p2 = 0.5; }
  else if (p1 === null) p1 = 1 - p2;
  else if (p2 === null) p2 = 1 - p1;
  const sum = p1 + p2;
  let alphaMult = 1;
  if (sum === 0) return { space, rgba: [0, 0, 0, 0] };
  if (sum < 1) { alphaMult = sum; p1 /= sum; p2 /= sum; }
  else if (sum > 1) { p1 /= sum; p2 /= sum; }

  const v1 = convert(eng, c1.space, space, c1.rgba);
  const v2 = convert(eng, c2.space, space, c2.rgba);
  const a1Missing = v1[3] === null, a2Missing = v2[3] === null;
  let a1 = a1Missing ? (a2Missing ? 0 : v2[3]) : v1[3];
  let a2 = a2Missing ? (a1Missing ? 0 : v1[3]) : v2[3];
  if (Number.isNaN(a1)) a1 = 0;
  if (Number.isNaN(a2)) a2 = 0;
  const aOutRaw = (a1Missing && a2Missing) ? null : (a1 * p1 + a2 * p2);
  const aDen = aOutRaw ?? 0;

  const hIdx = HUE_INDEX[space] ?? -1;
  const out = [0, 0, 0, 1];
  for (let i = 0; i < 3; i++) {
    const m1 = v1[i] === null, m2 = v2[i] === null;
    if (m1 && m2) {
      // Firefox quirk: nested color-mix(none, none) can resolve to 0
      out[i] = eng === 'Firefox' ? 0 : null;
    } else if (m1) {
      out[i] = v2[i];
    } else if (m2) {
      out[i] = v1[i];
    } else if (i === hIdx) {
      out[i] = interpHue(v1[i], v2[i], p1, p2, hueMode);
    } else if (aDen === 0) {
      out[i] = eng === 'Chrome' ? 0 : sanitize(eng, v1[i] * p1 + v2[i] * p2);
    } else {
      const premul = v1[i] * a1 * p1 + v2[i] * a2 * p2;
      out[i] = sanitize(eng, premul / aDen);
    }
  }
  let aFinal = aOutRaw === null ? null : Math.max(0, Math.min(1, aOutRaw * alphaMult));
  // Firefox Q77: color-mix() rounds non-missing alpha to 3 decimals (2/3 decimal serialization)
  if (eng === 'Firefox' && aFinal !== null) {
    aFinal = serializeAlpha('Firefox', aFinal);
  }
  out[3] = aFinal;
  return { space, rgba: out };
}

// --- Verified zero-pow() native hardware power ops ---
const K24 = 100 ** 2.4;
const KINV24 = 100 ** (1 / 2.4);

export const hwPow24 = (eng, rgb) => convert(eng, 'srgb', 'srgb-linear', [...rgb.map((x) => 105.5 * x - 0.055), 1]).slice(0, 3).map((v) => v / K24);
export const hwInv24 = (eng, rgb, viaXyz = false) => {
  const scaled = [...rgb.map((x) => 100 * x), 1];
  const mid = viaXyz ? convert(eng, 'srgb-linear', 'xyz-d65', scaled) : scaled;
  return convert(eng, viaXyz ? 'xyz-d65' : 'srgb-linear', 'srgb', mid).slice(0, 3).map((v) => (v + 0.055) / (1.055 * KINV24));
};
export const hwCube = (eng, x) => convert(eng, 'oklab', 'xyz-d65', [x, 0, 0, 1])[1];
export const hwCbrt = (eng, x) => convert(eng, 'xyz-d65', 'oklab', [D65[0] * x, x, D65[2] * x, 1])[0];
export const hwPow18 = (eng, x) => convert(eng, 'prophoto-rgb', 'xyz-d65', [x, x, x, 1])[1];
export const hwPow22 = (eng, x) => convert(eng, 'a98-rgb', 'xyz-d65', [x, x, x, 1])[1];

// --- Measured 3-engine depth limits and per-op style-recalc latency (µs/el, 2026-12-05) ---


export const ENGINE_DEPTH_LIMITS = Object.freeze({
  Chrome: { maxColorFromDepth: 128, propertyAlphaDecimals: null, colorMixAlphaDecimals: null },
  WebKit: { maxColorFromDepth: 128, propertyAlphaDecimals: null, colorMixAlphaDecimals: null },
  Firefox: { maxColorFromDepth: 72, propertyAlphaDecimals: 2, colorMixAlphaDecimals: 3 },
});

export const ENGINE_COST_MODEL = Object.freeze({
  Chrome: { base: 0.55, srgb_hop: 0.54, xyz_srgb: 0.53, p3_hop: 0.54, oklab_hop: 0.55, lab_hop: 0.53, lch_hop: 0.80, hwb_hop: 0.49, cc_hop: 0.46, mix_hop: 0.55, pow3: 0.55, sqrt3: 0.50, prog3: 0.53, clamp3: 0.63, reg_hop: 0.55, inl_hop: 0.53 },
  WebKit: { base: 2.90, srgb_hop: 3.80, xyz_srgb: 4.60, p3_hop: 3.80, oklab_hop: 3.70, lab_hop: 3.60, lch_hop: 3.70, hwb_hop: 3.80, cc_hop: 2.80, mix_hop: 3.50, pow3: 5.10, sqrt3: 4.30, prog3: 5.30, clamp3: 7.50, reg_hop: 7.40, inl_hop: 4.10 },
  Firefox: { base: 1.30, srgb_hop: 1.20, xyz_srgb: 1.10, p3_hop: 1.10, oklab_hop: 0.90, lab_hop: 1.00, lch_hop: 1.10, hwb_hop: 0.90, cc_hop: 1.00, mix_hop: 1.00, pow3: 1.00, sqrt3: 1.00, prog3: 1.00, clamp3: 1.40, reg_hop: 2.00, inl_hop: 1.00 },
});

export function estimateExprCost3Engine(cssExpr, regHops = 0) {
  const count = (re) => (cssExpr.match(re) || []).length;
  const nPow = count(/\bpow\(/g);
  const nSqrt = count(/\bsqrt\(/g);
  const nProg = count(/\bprogress\(/g);
  const nClamp = count(/\bclamp\(/g);
  const nMix = count(/\bcolor-mix\(/g);
  const nColorFrom = count(/\b(?:color|oklab|oklch|lab|lch|hwb)\(from\b/g);
  const nLch = count(/\blch\(from\b/g);
  const nOklab = count(/\boklab\(from\b/g);
  const nLab = count(/\blab\(from\b/g);
  const nHwb = count(/\bhwb\(from\b/g);
  const nCc = count(/\bcontrast-color\(/g);
  // Rough max static color-from nesting depth
  let depth = 0, maxDepth = 0;
  for (let i = 0; i < cssExpr.length; i++) {
    const sub = cssExpr.slice(i);
    if (/^(?:color|oklab|oklch|lab|lch|hwb)\(from\b/.test(sub)) { depth++; if (depth > maxDepth) maxDepth = depth; }
    else if (cssExpr[i] === ')' && depth > 0) depth--;
  }
  const perEngine = {};
  for (const eng of ENGINES_ALL) {
    const c = ENGINE_COST_MODEL[eng];
    const delta = (k) => Math.max(0.05, c[k] - c.base);
    const estUs = c.base
      + (nPow / 3) * delta('pow3')
      + (nSqrt / 3) * delta('sqrt3')
      + (nProg / 3) * delta('prog3')
      + (nClamp / 3) * delta('clamp3')
      + nMix * delta('mix_hop')
      + nLch * delta('lch_hop')
      + nOklab * delta('oklab_hop')
      + nLab * delta('lab_hop')
      + nHwb * delta('hwb_hop')
      + nCc * delta('cc_hop')
      + Math.max(0, nColorFrom - nLch - nOklab - nLab - nHwb) * delta('srgb_hop')
      + (regHops / 2) * Math.max(0, c.reg_hop - c.inl_hop);
    perEngine[eng] = {
      estUs: +estUs.toFixed(2),
      safeDepth: maxDepth <= ENGINE_DEPTH_LIMITS[eng].maxColorFromDepth,
    };
  }
  return { maxDepth, ops: { nPow, nSqrt, nProg, nClamp, nMix, nColorFrom, nLch, nOklab, nLab, nHwb, nCc, regHops }, perEngine };
}

export function checkAll3(evalFn, refFn, samples) {
  return Object.fromEntries(ENGINES_ALL.map((eng) => {
    let maxErr = 0, worst = null;
    for (const s of samples) {
      const got = evalFn(eng, s), want = refFn(s);
      const d = Array.isArray(got) ? Math.max(...got.map((v, i) => Math.abs(v - want[i]))) : Math.abs(got - want);
      if (d > maxErr) { maxErr = d; worst = s; }
    }
    return [eng, { maxErr, worst }];
  }));
}

export {
  adversarialColors,
  compareCssAll3,
  evalCalcExpr,
  evalColorExpr,
  evalDeclBlock,
  formatColor,
  resolveVars,
} from './v32-twin-eval.mjs';
