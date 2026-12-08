// Pure IEEE-754 Float64 color-science matrices and SMPTE ST 2084 PQ / Jzazbz constants.
// Zero external dependencies so build-time compilers do not pull double-float SIMD libraries.
// SPDX-License-Identifier: MIT

export const COLOR_MATRICES = {
  // CSS Color 4 xyz-d65 -> a98-rgb-linear (exact Float64)
  'a98-rgb': [
    [2.0415879038107465, -0.5650069742788596, -0.34473135077832956],
    [-0.9692436362808795, 1.8759675015077202, 0.04155505740717557],
    [0.013444280632031142, -0.11836239223101838, 1.0151749943912054],
  ],
  // CSS Color 4 xyz-d65 -> prophoto-rgb-linear (D65 -> D50 Bradford -> ProPhoto linear, exact Float64)
  'prophoto-rgb': [
    [1.4031904633774983, -0.22301514479051648, -0.10160668507413796],
    [-0.5262384021633069, 1.4816319629234642, 0.01701879027252685],
    [-0.011202265286221482, 0.018246403479620983, 0.9112472274915048],
  ],
  // CSS Color 4 xyz-d65 -> srgb-linear
  'srgb-linear': [
    [3.2409699419045226, -1.537383177570094, -0.4986107602930034],
    [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559],
    [0.05563007969699366, -0.20397695888897652, 1.0569715142428786],
  ],
  // CSS Color 4 xyz-d65 -> rec2020-linear
  'rec2020-linear': [
    [1.716651187971268, -0.355670783776392, -0.25336628137366],
    [-0.666684351832489, 1.616481236634939, 0.0157685458139111],
    [0.017639857445311, -0.042770613257809, 0.942103121235474],
  ],
  // Jzazbz LMS -> XYZ
  'jz-xyz': [
    [1.9242264357876067, -1.0047923125953657, 0.037651404030618],
    [0.35031676209499907, 0.7264811939316552, -0.06538442294808501],
    [-0.09098281098284752, -0.3127282905230739, 1.5227665613052603],
  ],
  // Jzazbz [Iz, az, bz] -> PQ LMS
  'jz-pq': [
    [1, 0.13860504327153927, 0.05804731615611883],
    [1, -0.1386050432715393, -0.058047316156118904],
    [1, -0.09601924202631895, -0.811891896056039],
  ],
};

// Exact dyadic SMPTE ST 2084 PQ constants
export const ST2084_PQ = {
  c1: 107 / 128,      // 0.8359375 (exact)
  c2: 2413 / 128,     // 18.8515625 (exact)
  c3: 2392 / 128,     // 18.6875 (exact)
  m1: 1305 / 8192,    // 0.1593017578125 (exact)
  m2: 2523 / 32,      // 78.84375 (exact)
  invM1: 8192 / 1305, // 6.277394636015326
  invM2: 32 / 2523,   // 0.012683313515655966
  peakNits: 10000,
};

// CSS Color HDR Jzazbz constants
export const JZAZBZ = {
  d: -0.56,
  d0: 1.6295499532821566e-11,
  pqScale: 1.7,
  mediaWhite: 203,
};

export function pqOetfExact(Y, pqScale = 1) {
  const { c1, c2, c3, m1, m2, peakNits } = ST2084_PQ;
  const L = Y / peakNits;
  const u = Math.pow(L, m1);
  const P = (c1 + c2 * u) / (1 + c3 * u);
  return Math.pow(P, m2 * pqScale);
}

export function pqEotfExact(N, pqScale = 1, { f32 = false } = {}) {
  const { c1, c2, c3, m1, m2, peakNits } = ST2084_PQ;
  const effM2 = m2 * pqScale;
  if (f32) {
    const F = Math.fround;
    const Nf = F(N);
    const P = F(Math.pow(Nf, F(1 / effM2)));
    const u = F(F(P - F(c1)) / F(F(c2) - F(F(c3) * P)));
    const Y = F(peakNits * F(Math.pow(Math.max(u, 0), F(1 / m1))));
    return { P, u, Y };
  }
  const P = Math.pow(N, 1 / effM2);
  const u = Math.max(P - c1, 0) / (c2 - c3 * P);
  const Y = peakNits * Math.pow(u, 1 / m1);
  return { P, u, Y };
}

// CIECAM16 / CIECAM02 surround factors, illuminant whites, cone matrices, and 3x3 algebra
export const SURROUNDS = {
  average: { F: 1, c: 0.69, Nc: 1 },
  dim: { F: 0.9, c: 0.59, Nc: 0.9 },
  dark: { F: 0.8, c: 0.525, Nc: 0.8 },
};
const fromXY = (x, y) => [x / y, 1, (1 - x - y) / y];
export const D65 = fromXY(0.3127, 0.329);
export const ILLUMINANT_A = fromXY(0.44758, 0.40745);
export const M16 = [
  [0.401288, 0.650173, -0.051461],
  [-0.250268, 1.204414, 0.045854],
  [-0.002079, 0.048952, 0.953127],
];
export const CAT02 = [
  [0.7328, 0.4296, -0.1624],
  [-0.7036, 1.6975, 0.0061],
  [0.003, 0.0136, 0.9834],
];
export const mul = (M, v) => M.map((r) => r.reduce((s, m, i) => s + m * v[i], 0));
export const mmul = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, a, k) => s + a * B[k][j], 0)));
export const inv = (M) => {
  const [[a, b, c], [d, e, f], [g, h, i]] = M;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
};
