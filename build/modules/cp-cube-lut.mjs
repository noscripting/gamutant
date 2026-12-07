// Zero-font, zero-pow(), 0-frame pure-CSS 3D `.cube` LUT compilers:
//   - compileCpCubeLut(cubeText, { name, rank, grid, residual })
//     1-element affine-base + Rank-R Canonical Polyadic (CP) tensor decomposition compiled into
//     3 paused `linear` @keyframes (cpU, cpV, cpW) scrubbed synchronously by animation-delay.
//   - compileTrilinearCubeLut(cubeText, { name })
//     Exact 8-corner 3D trilinear interpolation (9^3..33^3) using single-active-bank
//     @container style(--<pfx>bk: k) animation-name selection over 1 active G-stop linear tube.
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { parseCube, evalCube } from '../vendor/v03-icc.mjs';

const CHANNELS = ['r', 'g', 'b'];
const NAME_RE = /^[a-z][a-z0-9-]*$/;

const clamp01 = (x) => Math.max(0, Math.min(1, x));

const brotli11 = (str) =>
  brotliCompressSync(Buffer.from(str, 'utf8'), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;

const fmtNum = (v, decimals = 5) => {
  if (Math.abs(v) < 0.5 * 10 ** -decimals) return '0';
  const s = String(Number(v.toFixed(decimals)));
  return s === '-0' ? '0' : s.replace(/^(-?)0\./, '$1.');
};

const pctOf = (i, total) => {
  if (i === 0) return '0%';
  if (i === total - 1) return '100%';
  return `${Number(((i * 100) / (total - 1)).toFixed(6))}%`;
};

const normExpr = (ch, lo, hi) => {
  if (lo === 0 && hi === 1) return `clamp(0,var(--gamut-lut-${ch},0),1)`;
  const span = hi - lo;
  const shift = lo === 0 ? `var(--gamut-lut-${ch},0)` : lo > 0
    ? `(var(--gamut-lut-${ch},0) - ${fmtNum(lo, 7)})`
    : `(var(--gamut-lut-${ch},0) + ${fmtNum(-lo, 7)})`;
  return `clamp(0,${shift} / ${fmtNum(span, 7)},1)`;
};

// Solve dense N x N linear system A x = b via partial-pivoted Gaussian elimination.
function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j;
    [M[i], M[p]] = [M[p], M[i]];
    const piv = M[i][i];
    if (Math.abs(piv) < 1e-18) continue;
    for (let j = i + 1; j < n; j++) {
      const f = M[j][i] / piv;
      for (let k = i; k <= n; k++) M[j][k] -= f * M[i][k];
    }
  }
  const x = Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    if (Math.abs(M[i][i]) < 1e-18) continue;
    let s = M[i][n];
    for (let k = i + 1; k < n; k++) s -= M[i][k] * x[k];
    x[i] = s / M[i][i];
  }
  return x;
}

// Per-channel 4x4 Ridge regression for affine base M * rgb + bias on a G^3 lattice.
function fitAffineBase(T, G, satMask = null, ridge = 1e-10) {
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const bias = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const ATA = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
    const rhs = [0, 0, 0, 0];
    let used = 0;
    for (let r = 0; r < G; r++) {
      const rn = r / (G - 1);
      for (let g = 0; g < G; g++) {
        const gn = g / (G - 1);
        for (let b = 0; b < G; b++) {
          const off = ((r * G + g) * G + b) * 3 + c;
          if (satMask && satMask[off]) continue;
          used++;
          const feat = [rn, gn, b / (G - 1), 1];
          const tv = T[off];
          for (let i = 0; i < 4; i++) {
            rhs[i] += feat[i] * tv;
            for (let j = 0; j < 4; j++) ATA[i][j] += feat[i] * feat[j];
          }
        }
      }
    }
    if (used < 8 && satMask) return fitAffineBase(T, G, null, ridge);
    for (let i = 0; i < 4; i++) ATA[i][i] += ridge;
    const w = solveLinear(ATA, rhs);
    M[c] = w.slice(0, 3);
    bias[c] = w[3];
  }
  return { M, bias };
}

// Keep endpoints plus any stop deviating from the piecewise-linear chord by > eps.
function thinPolyline(vals, eps = 1e-7) {
  const n = vals.length;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const split = (lo, hi) => {
    if (hi - lo <= 1) return;
    let worst = 0, idx = -1;
    const v0 = vals[lo], dv = vals[hi] - v0, span = hi - lo;
    for (let i = lo + 1; i < hi; i++) {
      const interp = v0 + (dv * (i - lo)) / span;
      const err = Math.abs(vals[i] - interp);
      if (err > worst) { worst = err; idx = i; }
    }
    if (worst > eps && idx >= 0) {
      keep[idx] = 1;
      split(lo, idx);
      split(idx, hi);
    }
  };
  split(0, n - 1);
  return keep;
}

// Evaluate a 1D piecewise-linear curve given uniform knot values at t in [0, 1].
function eval1DLinear(knots, t) {
  const n = knots.length - 1;
  const u = clamp01(t) * n;
  const i = Math.min(n - 1, Math.floor(u));
  const f = u - i;
  return knots[i] * (1 - f) + knots[i + 1] * f;
}

// Deterministic damped CP-ALS with Bro extrapolation and optional Tobit boundary relaxation.
function fitCpRun(T, G, R, { residual, iters, seed, initMode }) {
  let minT = Infinity, maxT = -Infinity;
  for (let i = 0; i < T.length; i++) {
    if (T[i] < minT) minT = T[i];
    if (T[i] > maxT) maxT = T[i];
  }
  const clampLo = minT >= -1e-7;
  const clampHi = maxT <= 1 + 1e-7;

  const satMask = new Uint8Array(T.length);
  let satCount = 0;
  for (let i = 0; i < T.length; i++) {
    if ((clampHi && T[i] >= 1 - 1e-6) || (clampLo && T[i] <= 1e-6)) {
      satMask[i] = 1;
      satCount++;
    }
  }
  const useTobit = satCount > G * 2 && satCount < T.length * 0.6;

  const aff = residual
    ? fitAffineBase(T, G, useTobit ? satMask : null)
    : { M: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bias: [0, 0, 0] };

  const base = new Float64Array(T.length);
  const E = new Float64Array(T.length);
  for (let r = 0; r < G; r++) {
    const rn = r / (G - 1);
    for (let g = 0; g < G; g++) {
      const gn = g / (G - 1);
      for (let b = 0; b < G; b++) {
        const bn = b / (G - 1);
        const off = ((r * G + g) * G + b) * 3;
        for (let c = 0; c < 3; c++) {
          const bv = aff.M[c][0] * rn + aff.M[c][1] * gn + aff.M[c][2] * bn + aff.bias[c];
          base[off + c] = bv;
          let target = T[off + c];
          if (useTobit && clampHi && target >= 1 - 1e-6 && bv > 1) target = Math.min(bv, 2.5);
          else if (useTobit && clampLo && target <= 1e-6 && bv < 0) target = Math.max(bv, -1.5);
          E[off + c] = target - bv;
        }
      }
    }
  }

  let st = seed >>> 0;
  const rand = () => ((st = (Math.imul(st, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const U = Array.from({ length: G }, () => new Float64Array(R));
  const V = Array.from({ length: G }, () => new Float64Array(R));
  const W = Array.from({ length: G }, () => new Float64Array(R));
  const C = Array.from({ length: 3 }, () => new Float64Array(R));

  if (initMode === 'marg') {
    const marg = [
      Array.from({ length: G }, () => [0, 0, 0]),
      Array.from({ length: G }, () => [0, 0, 0]),
      Array.from({ length: G }, () => [0, 0, 0]),
    ];
    const invG2 = 1 / (G * G);
    for (let r = 0; r < G; r++) for (let g = 0; g < G; g++) for (let b = 0; b < G; b++) {
      const off = ((r * G + g) * G + b) * 3;
      for (let c = 0; c < 3; c++) {
        const val = E[off + c] * invG2;
        marg[0][r][c] += val;
        marg[1][g][c] += val;
        marg[2][b][c] += val;
      }
    }
    for (let k = 0; k < R; k++) {
      if (k < 3) {
        for (let i = 0; i < G; i++) {
          U[i][k] = k === 0 ? marg[0][i][0] + 0.01 * rand() : 1 + 0.01 * rand();
          V[i][k] = k === 1 ? marg[1][i][1] + 0.01 * rand() : 1 + 0.01 * rand();
          W[i][k] = k === 2 ? marg[2][i][2] + 0.01 * rand() : 1 + 0.01 * rand();
        }
        for (let c = 0; c < 3; c++) C[c][k] = c === k ? 1 : 0.01 * rand();
      } else {
        for (let i = 0; i < G; i++) {
          const t = i / (G - 1);
          U[i][k] = Math.cos((k - 2) * Math.PI * t * 0.7) * 0.5 + 0.5 * rand();
          V[i][k] = Math.cos(((k - 1) % 4) * Math.PI * t * 0.7) * 0.5 + 0.5 * rand();
          W[i][k] = Math.cos((k % 4) * Math.PI * t * 0.7) * 0.5 + 0.5 * rand();
        }
        for (let c = 0; c < 3; c++) C[c][k] = rand() * 0.2;
      }
    }
  } else {
    for (let k = 0; k < R; k++) {
      for (let i = 0; i < G; i++) {
        const t = i / (G - 1);
        U[i][k] = Math.cos(k * Math.PI * t * 0.5) * 0.5 + 0.5 * rand();
        V[i][k] = Math.cos(((k + 1) % R) * Math.PI * t * 0.5) * 0.5 + 0.5 * rand();
        W[i][k] = Math.cos(((k + 2) % R) * Math.PI * t * 0.5) * 0.5 + 0.5 * rand();
      }
      for (let c = 0; c < 3; c++) C[c][k] = rand() * 0.2;
    }
  }

  const gram = (A, rows) => {
    const Gr = Array.from({ length: R }, () => new Float64Array(R));
    for (let i = 0; i < rows; i++) {
      const row = A[i];
      for (let a = 0; a < R; a++) {
        const ra = row[a];
        for (let b = a; b < R; b++) Gr[a][b] += ra * row[b];
      }
    }
    for (let a = 0; a < R; a++) for (let b = 0; b < a; b++) Gr[a][b] = Gr[b][a];
    return Gr;
  };

  const solveRight = (H, rhsRows, rows, ridge) => {
    const M = Array.from({ length: R }, (_, a) => Array.from({ length: R }, (_, b) => H[a][b] + (a === b ? ridge : 0)));
    const inv = Array.from({ length: R }, (_, a) => {
      const e = Array(R).fill(0);
      e[a] = 1;
      return solveLinear(M, e);
    });
    const out = Array.from({ length: rows }, () => new Float64Array(R));
    for (let i = 0; i < rows; i++) {
      const r = rhsRows[i];
      for (let a = 0; a < R; a++) {
        let s = 0;
        for (let b = 0; b < R; b++) s += inv[b][a] * r[b];
        out[i][a] = s;
      }
    }
    return out;
  };

  const normalize = (U_, V_, W_, C_) => {
    for (let k = 0; k < R; k++) {
      let mu = 0, mv = 0, mw = 0;
      for (let i = 0; i < G; i++) {
        mu = Math.max(mu, Math.abs(U_[i][k]));
        mv = Math.max(mv, Math.abs(V_[i][k]));
        mw = Math.max(mw, Math.abs(W_[i][k]));
      }
      if (mu > 1e-12) { for (let i = 0; i < G; i++) U_[i][k] /= mu; for (let c = 0; c < 3; c++) C_[c][k] *= mu; }
      if (mv > 1e-12) { for (let i = 0; i < G; i++) V_[i][k] /= mv; for (let c = 0; c < 3; c++) C_[c][k] *= mv; }
      if (mw > 1e-12) { for (let i = 0; i < G; i++) W_[i][k] /= mw; for (let c = 0; c < 3; c++) C_[c][k] *= mw; }
    }
  };

  const lossOf = (U_, V_, W_, C_) => {
    let ss = 0;
    for (let r = 0; r < G; r++) for (let g = 0; g < G; g++) for (let b = 0; b < G; b++) {
      const off = ((r * G + g) * G + b) * 3;
      const ur = U_[r], vg = V_[g], wb = W_[b];
      let s0 = 0, s1 = 0, s2 = 0;
      for (let k = 0; k < R; k++) {
        const p = ur[k] * vg[k] * wb[k];
        s0 += p * C_[0][k];
        s1 += p * C_[1][k];
        s2 += p * C_[2][k];
      }
      const d0 = E[off] - s0, d1 = E[off + 1] - s1, d2 = E[off + 2] - s2;
      ss += d0 * d0 + d1 * d1 + d2 * d2;
    }
    return ss;
  };

  const cloneM = (A) => A.map((row) => Float64Array.from(row));
  normalize(U, V, W, C);

  for (let iter = 0; iter < iters; iter++) {
    const ridge = iter < 20 ? 1e-6 : iter < 80 ? 1e-9 : 1e-11;
    if (useTobit && iter >= 3) {
      for (let r = 0; r < G; r++) for (let g = 0; g < G; g++) for (let b = 0; b < G; b++) {
        const off = ((r * G + g) * G + b) * 3;
        for (let c = 0; c < 3; c++) {
          if (!satMask[off + c]) continue;
          const tv = T[off + c];
          let s = 0;
          for (let k = 0; k < R; k++) s += U[r][k] * V[g][k] * W[b][k] * C[c][k];
          const yhat = base[off + c] + s;
          if (clampHi && tv >= 1 - 1e-6 && yhat > 1) E[off + c] = Math.min(yhat, 2.5) - base[off + c];
          else if (clampLo && tv <= 1e-6 && yhat < 0) E[off + c] = Math.max(yhat, -1.5) - base[off + c];
          else E[off + c] = tv - base[off + c];
        }
      }
    }

    const oU = cloneM(U), oV = cloneM(V), oW = cloneM(W), oC = cloneM(C);
    // Mode 0: U
    {
      const gV = gram(V, G), gW = gram(W, G), gC = gram(C, 3);
      const H = Array.from({ length: R }, (_, a) => Array.from({ length: R }, (_, b) => gV[a][b] * gW[a][b] * gC[a][b]));
      const rhs = Array.from({ length: G }, () => new Float64Array(R));
      for (let r = 0; r < G; r++) {
        const rr = rhs[r];
        for (let g = 0; g < G; g++) {
          const vg = V[g], acc = new Float64Array(R);
          for (let b = 0; b < G; b++) {
            const off = ((r * G + g) * G + b) * 3;
            const e0 = E[off], e1 = E[off + 1], e2 = E[off + 2], wb = W[b];
            for (let k = 0; k < R; k++) acc[k] += wb[k] * (e0 * C[0][k] + e1 * C[1][k] + e2 * C[2][k]);
          }
          for (let k = 0; k < R; k++) rr[k] += vg[k] * acc[k];
        }
      }
      const nextU = solveRight(H, rhs, G, ridge);
      for (let i = 0; i < G; i++) U[i].set(nextU[i]);
    }
    // Mode 1: V
    {
      const gU = gram(U, G), gW = gram(W, G), gC = gram(C, 3);
      const H = Array.from({ length: R }, (_, a) => Array.from({ length: R }, (_, b) => gU[a][b] * gW[a][b] * gC[a][b]));
      const rhs = Array.from({ length: G }, () => new Float64Array(R));
      for (let g = 0; g < G; g++) {
        const rg = rhs[g];
        for (let r = 0; r < G; r++) {
          const ur = U[r], acc = new Float64Array(R);
          for (let b = 0; b < G; b++) {
            const off = ((r * G + g) * G + b) * 3;
            const e0 = E[off], e1 = E[off + 1], e2 = E[off + 2], wb = W[b];
            for (let k = 0; k < R; k++) acc[k] += wb[k] * (e0 * C[0][k] + e1 * C[1][k] + e2 * C[2][k]);
          }
          for (let k = 0; k < R; k++) rg[k] += ur[k] * acc[k];
        }
      }
      const nextV = solveRight(H, rhs, G, ridge);
      for (let i = 0; i < G; i++) V[i].set(nextV[i]);
    }
    // Mode 2: W
    {
      const gU = gram(U, G), gV = gram(V, G), gC = gram(C, 3);
      const H = Array.from({ length: R }, (_, a) => Array.from({ length: R }, (_, b) => gU[a][b] * gV[a][b] * gC[a][b]));
      const rhs = Array.from({ length: G }, () => new Float64Array(R));
      for (let r = 0; r < G; r++) {
        const ur = U[r];
        for (let g = 0; g < G; g++) {
          const uv = new Float64Array(R);
          for (let k = 0; k < R; k++) uv[k] = ur[k] * V[g][k];
          for (let b = 0; b < G; b++) {
            const off = ((r * G + g) * G + b) * 3;
            const e0 = E[off], e1 = E[off + 1], e2 = E[off + 2], rb = rhs[b];
            for (let k = 0; k < R; k++) rb[k] += uv[k] * (e0 * C[0][k] + e1 * C[1][k] + e2 * C[2][k]);
          }
        }
      }
      const nextW = solveRight(H, rhs, G, ridge);
      for (let i = 0; i < G; i++) W[i].set(nextW[i]);
    }
    // Mode 3: C
    {
      const gU = gram(U, G), gV = gram(V, G), gW = gram(W, G);
      const H = Array.from({ length: R }, (_, a) => Array.from({ length: R }, (_, b) => gU[a][b] * gV[a][b] * gW[a][b]));
      const rhs = Array.from({ length: 3 }, () => new Float64Array(R));
      for (let r = 0; r < G; r++) {
        const ur = U[r];
        for (let g = 0; g < G; g++) {
          const uv = new Float64Array(R);
          for (let k = 0; k < R; k++) uv[k] = ur[k] * V[g][k];
          for (let b = 0; b < G; b++) {
            const off = ((r * G + g) * G + b) * 3;
            const wb = W[b];
            for (let k = 0; k < R; k++) {
              const p = uv[k] * wb[k];
              rhs[0][k] += E[off] * p;
              rhs[1][k] += E[off + 1] * p;
              rhs[2][k] += E[off + 2] * p;
            }
          }
        }
      }
      const nextC = solveRight(H, rhs, 3, ridge);
      for (let c = 0; c < 3; c++) C[c].set(nextC[c]);
    }
    normalize(U, V, W, C);

    if (iter > 10 && iter % 3 === 0) {
      const step = Math.min(2.5, (iter + 1) ** (1 / 3));
      const eU = U.map((row, i) => row.map((v, k) => oU[i][k] + step * (v - oU[i][k])));
      const eV = V.map((row, i) => row.map((v, k) => oV[i][k] + step * (v - oV[i][k])));
      const eW = W.map((row, i) => row.map((v, k) => oW[i][k] + step * (v - oW[i][k])));
      const eC = C.map((row, i) => row.map((v, k) => oC[i][k] + step * (v - oC[i][k])));
      if (lossOf(eU, eV, eW, eC) < lossOf(U, V, W, C)) {
        for (let i = 0; i < G; i++) { U[i].set(eU[i]); V[i].set(eV[i]); W[i].set(eW[i]); }
        for (let c = 0; c < 3; c++) C[c].set(eC[c]);
        normalize(U, V, W, C);
      }
    }
  }

  let maxErr = 0;
  for (let r = 0; r < G; r++) for (let g = 0; g < G; g++) for (let b = 0; b < G; b++) {
    const off = ((r * G + g) * G + b) * 3;
    for (let c = 0; c < 3; c++) {
      let s = base[off + c];
      for (let k = 0; k < R; k++) s += U[r][k] * V[g][k] * W[b][k] * C[c][k];
      if (clampLo && s < 0) s = 0;
      if (clampHi && s > 1) s = 1;
      const err = Math.abs(T[off + c] - s) * 255;
      if (err > maxErr) maxErr = err;
    }
  }
  return { aff, U, V, W, C, clampLo, clampHi, maxErr };
}

// =============================================================================
// 1. 1-Element Affine + Rank-R CP Tensor `.cube` Compiler
// =============================================================================
export function compileCpCubeLut(cubeText, { name = 'cp-lut', rank = 8, grid = 17, residual = true } = {}) {
  if (!NAME_RE.test(name)) throw new TypeError(`compileCpCubeLut: expected lowercase CSS name, got "${name}"`);
  if (!Number.isSafeInteger(rank) || rank < 1) throw new RangeError('compileCpCubeLut: rank must be a positive integer');
  if (!Number.isSafeInteger(grid) || grid < 2) throw new RangeError('compileCpCubeLut: grid must be an integer >= 2');

  const cube = parseCube(cubeText);
  const G = grid;
  const T = new Float64Array(G * G * G * 3);
  if (G === cube.size) {
    T.set(cube.grid);
  } else {
    for (let r = 0; r < G; r++) {
      const rv = cube.domMin[0] + (r / (G - 1)) * (cube.domMax[0] - cube.domMin[0]);
      for (let g = 0; g < G; g++) {
        const gv = cube.domMin[1] + (g / (G - 1)) * (cube.domMax[1] - cube.domMin[1]);
        for (let b = 0; b < G; b++) {
          const bv = cube.domMin[2] + (b / (G - 1)) * (cube.domMax[2] - cube.domMin[2]);
          T.set(evalCube(cube, [rv, gv, bv]), ((r * G + g) * G + b) * 3);
        }
      }
    }
  }

  // Run two deterministic ALS initializations and select the lower max error.
  const runA = fitCpRun(T, G, rank, { residual, iters: 260, seed: 1337, initMode: 'marg' });
  const runB = fitCpRun(T, G, rank, { residual, iters: 260, seed: 20261206, initMode: 'cos' });
  const fit = runA.maxErr <= runB.maxErr ? runA : runB;

  // Prune zero-weight CP columns.
  const active = [];
  for (let k = 0; k < rank; k++) {
    if (Math.max(Math.abs(fit.C[0][k]), Math.abs(fit.C[1][k]), Math.abs(fit.C[2][k])) >= 1e-6) active.push(k);
  }
  const R = active.length;
  const q5 = (v) => Number(fmtNum(v, 5));
  const Uq = Array.from({ length: G }, (_, i) => active.map((k) => q5(fit.U[i][k])));
  const Vq = Array.from({ length: G }, (_, i) => active.map((k) => q5(fit.V[i][k])));
  const Wq = Array.from({ length: G }, (_, i) => active.map((k) => q5(fit.W[i][k])));
  const Cq = [0, 1, 2].map((c) => active.map((k) => q5(fit.C[c][k])));
  const Mq = fit.aff.M.map((row) => row.map(q5));
  const bq = fit.aff.bias.map(q5);

  const stem = name.startsWith('gamut-') ? name : `gamut-${name}`;
  const pfx = `--_${name}-`;
  const kfU = `${name}-cpU`, kfV = `${name}-cpV`, kfW = `${name}-cpW`;

  const regProp = (prop, syntax = '<number>', inherits = false, initial = '0') =>
    `@property ${prop}{syntax:'${syntax}';inherits:${inherits};initial-value:${initial}}`;

  const props = [];
  for (const ax of ['u', 'v', 'w']) {
    for (let k = 0; k < R; k++) props.push(regProp(`${pfx}${ax}${k}`));
  }
  for (const c of CHANNELS) props.push(regProp(`--gamut-lut-out-${c}`, '<number>', true, '0'));
  props.push(regProp('--gamut-out', '<color>', true, 'transparent'));

  const emitModeKf = (kfName, ax, mat) => {
    // Per-column collinearity thinning keeps 0% and 100% and omits exact linear intermediates.
    const keeps = Array.from({ length: R }, (_, k) => thinPolyline(mat.map((row) => row[k]), 1e-6));
    const stops = [];
    for (let i = 0; i < G; i++) {
      const decls = [];
      for (let k = 0; k < R; k++) {
        if (keeps[k][i]) decls.push(`${pfx}${ax}${k}:${fmtNum(mat[i][k], 5)}`);
      }
      if (decls.length) stops.push(`${pctOf(i, G)}{${decls.join(';')}}`);
    }
    return `@keyframes ${kfName}{${stops.join('')}}`;
  };

  const keyframes = R > 0 ? [
    emitModeKf(kfU, 'u', Uq),
    emitModeKf(kfV, 'v', Vq),
    emitModeKf(kfW, 'w', Wq),
  ] : [];

  const [tr, tg, tb] = CHANNELS.map((c, i) => normExpr(c, cube.domMin[i], cube.domMax[i]));
  const decls = [];
  if (residual) {
    decls.push(`${pfx}r:${tr}`, `${pfx}g:${tg}`, `${pfx}b:${tb}`);
  }
  if (R > 0) {
    decls.push(
      `animation-name:${kfU},${kfV},${kfW}`,
      'animation-duration:1s,1s,1s',
      'animation-timing-function:linear,linear,linear',
      'animation-fill-mode:both,both,both',
      'animation-play-state:paused,paused,paused',
      `animation-delay:calc(-1s * ${residual ? `var(${pfx}r)` : tr}),calc(-1s * ${residual ? `var(${pfx}g)` : tg}),calc(-1s * ${residual ? `var(${pfx}b)` : tb})`,
    );
    for (let k = 0; k < R; k++) {
      decls.push(`${pfx}p${k}:calc(var(${pfx}u${k})*var(${pfx}v${k})*var(${pfx}w${k}))`);
    }
  }

  const joinTerms = (terms) => {
    if (!terms.length) return '0';
    let out = terms[0];
    for (let i = 1; i < terms.length; i++) {
      out += terms[i].startsWith('-') ? ` - ${terms[i].slice(1)}` : ` + ${terms[i]}`;
    }
    return out;
  };

  for (let c = 0; c < 3; c++) {
    const terms = [];
    if (residual) {
      if (bq[c] !== 0) terms.push(fmtNum(bq[c], 5));
      for (let j = 0; j < 3; j++) {
        if (Mq[c][j] !== 0) terms.push(`${fmtNum(Mq[c][j], 5)}*var(${pfx}${CHANNELS[j]})`);
      }
    }
    for (let k = 0; k < R; k++) {
      if (Cq[c][k] !== 0) terms.push(`${fmtNum(Cq[c][k], 5)}*var(${pfx}p${k})`);
    }
    const sum = joinTerms(terms);
    const expr = fit.clampLo && fit.clampHi
      ? `clamp(0,${sum},1)`
      : fit.clampLo ? `max(0,${sum})`
        : fit.clampHi ? `min(1,${sum})`
          : `calc(${sum})`;
    decls.push(`--gamut-lut-out-${CHANNELS[c]}:${expr}`);
  }
  decls.push('--gamut-out:color(srgb var(--gamut-lut-out-r) var(--gamut-lut-out-g) var(--gamut-lut-out-b))');

  const css = [...props, ...keyframes, `.${stem}{${decls.join(';')}}`].join('\n');

  // Exact JS mirror of the emitted quantized CSS (linear keyframe interpolation + calc contraction).
  const Ucols = Array.from({ length: R }, (_, k) => Uq.map((row) => row[k]));
  const Vcols = Array.from({ length: R }, (_, k) => Vq.map((row) => row[k]));
  const Wcols = Array.from({ length: R }, (_, k) => Wq.map((row) => row[k]));

  const evaluate = (rgb) => {
    const t = [0, 1, 2].map((i) => clamp01((rgb[i] - cube.domMin[i]) / (cube.domMax[i] - cube.domMin[i])));
    const p = new Float64Array(R);
    for (let k = 0; k < R; k++) {
      p[k] = eval1DLinear(Ucols[k], t[0]) * eval1DLinear(Vcols[k], t[1]) * eval1DLinear(Wcols[k], t[2]);
    }
    return [0, 1, 2].map((c) => {
      let s = residual ? (bq[c] + Mq[c][0] * t[0] + Mq[c][1] * t[1] + Mq[c][2] * t[2]) : 0;
      for (let k = 0; k < R; k++) s += Cq[c][k] * p[k];
      if (fit.clampLo && s < 0) s = 0;
      if (fit.clampHi && s > 1) s = 1;
      return s;
    });
  };

  let maxErr255 = 0, sumErr255 = 0, count = 0;
  for (let r = 0; r < G; r++) {
    const rv = cube.domMin[0] + (r / (G - 1)) * (cube.domMax[0] - cube.domMin[0]);
    for (let g = 0; g < G; g++) {
      const gv = cube.domMin[1] + (g / (G - 1)) * (cube.domMax[1] - cube.domMin[1]);
      for (let b = 0; b < G; b++) {
        const bv = cube.domMin[2] + (b / (G - 1)) * (cube.domMax[2] - cube.domMin[2]);
        const got = evaluate([rv, gv, bv]);
        const off = ((r * G + g) * G + b) * 3;
        for (let c = 0; c < 3; c++) {
          const e = Math.abs(T[off + c] - got[c]) * 255;
          if (e > maxErr255) maxErr255 = e;
          sumErr255 += e;
          count++;
        }
      }
    }
  }

  const markup = (optsOrInner = {}) => {
    const opts = typeof optsOrInner === 'string' ? { inner: optsOrInner } : (optsOrInner ?? {});
    const { id = '', r = 0.5, g = 0.5, b = 0.5, inner = '', style = '' } = opts;
    const idAttr = id ? ` id="${id}"` : '';
    const extra = style ? `;${style}` : '';
    return `<div${idAttr} class="${stem}" style="--gamut-lut-r:${r};--gamut-lut-g:${g};--gamut-lut-b:${b}${extra}">${inner}</div>`;
  };

  return {
    css,
    markup,
    rawBytes: Buffer.byteLength(css, 'utf8'),
    br11Bytes: brotli11(css),
    stats: {
      meanErr255: sumErr255 / count,
      maxErr255,
      rank,
      grid: G,
    },
    className: stem,
    evaluate,
  };
}

// =============================================================================
// 2. Exact Single-Active-Bank 3D Trilinear `.cube` Compiler (9^3..33^3)
// =============================================================================
export function compileTrilinearCubeLut(cubeText, { name = 'tri-lut' } = {}) {
  if (!NAME_RE.test(name)) throw new TypeError(`compileTrilinearCubeLut: expected lowercase CSS name, got "${name}"`);
  const cube = parseCube(cubeText);
  const G = cube.size;
  if (!Number.isSafeInteger(G) || G < 2 || G > 33) {
    throw new RangeError(`compileTrilinearCubeLut: expected LUT_3D_SIZE in 2..33, got ${G}`);
  }
  const cells = G - 1;
  const stem = name.startsWith('gamut-') ? name : `gamut-${name}`;
  const pfx = `--_${name}-`;
  const cornerKeys = ['0', '1', '2', '3']; // 0=(0,0), 1=(1,0), 2=(0,1), 3=(1,1)

  const regProp = (prop, syntax = '<number>', inherits = false, initial = '0') =>
    `@property ${prop}{syntax:'${syntax}';inherits:${inherits};initial-value:${initial}}`;

  const props = [
    regProp(`${pfx}ri`, '<number>', false, '0'),
    regProp(`${pfx}gi`, '<number>', false, '0'),
    // Register bank selector as <number> (not <integer>) so values > 255 match @container style() in Chrome.
    regProp(`${pfx}bk`, '<number>', true, '0'),
    regProp(`${pfx}fr`, '<number>', true, '0'),
    regProp(`${pfx}fg`, '<number>', true, '0'),
    regProp(`${pfx}tb`, '<number>', true, '0'),
    ...cornerKeys.flatMap((ck) => CHANNELS.map((c) => regProp(`${pfx}${ck}${c}`, '<number>', false, '0'))),
    ...CHANNELS.map((c) => regProp(`--gamut-lut-out-${c}`, '<number>', true, '0')),
    regProp('--gamut-out', '<color>', true, 'transparent'),
  ];

  const [tr, tg, tb] = CHANNELS.map((c, i) => normExpr(c, cube.domMin[i], cube.domMax[i]));
  const parentRule = `.${stem}{${[
    `${pfx}ur:calc(${cells}*${tr})`,
    `${pfx}ug:calc(${cells}*${tg})`,
    `${pfx}ri:min(${cells - 1},round(down,var(${pfx}ur),1))`,
    `${pfx}gi:min(${cells - 1},round(down,var(${pfx}ug),1))`,
    `${pfx}bk:calc(var(${pfx}ri)*${cells} + var(${pfx}gi))`,
    `${pfx}fr:calc(var(${pfx}ur) - var(${pfx}ri))`,
    `${pfx}fg:calc(var(${pfx}ug) - var(${pfx}gi))`,
    `${pfx}tb:${tb}`,
  ].join(';')}}`;

  const outDecls = [
    'animation-duration:1s',
    'animation-timing-function:linear',
    'animation-fill-mode:both',
    'animation-play-state:paused',
    `animation-delay:calc(-1s * var(${pfx}tb))`,
    ...CHANNELS.map((c) =>
      `--gamut-lut-out-${c}:calc((1 - var(${pfx}fr))*((1 - var(${pfx}fg))*var(${pfx}0${c}) + var(${pfx}fg)*var(${pfx}2${c})) + var(${pfx}fr)*((1 - var(${pfx}fg))*var(${pfx}1${c}) + var(${pfx}fg)*var(${pfx}3${c})))`),
    '--gamut-out:color(srgb var(--gamut-lut-out-r) var(--gamut-lut-out-g) var(--gamut-lut-out-b))',
  ];
  const childRule = `.${stem}>.${stem}-out{${outDecls.join(';')}}`;

  const q7 = (v) => Number(fmtNum(v, 7));
  const at = (r, g, b, c) => cube.grid[((r * G + g) * G + b) * 3 + c];
  const cornerCoords = [[0, 0], [1, 0], [0, 1], [1, 1]];

  const bodyToKf = new Map();
  const keyframes = [];
  const bankRules = [];
  const bankCurves = new Array(cells * cells);

  for (let ri = 0; ri < cells; ri++) {
    for (let gi = 0; gi < cells; gi++) {
      const k = ri * cells + gi;
      // 12 curves (4 corners x 3 channels) along b = 0..G-1
      const curves = [];
      const keeps = [];
      for (let ci = 0; ci < 4; ci++) {
        const [dr, dg] = cornerCoords[ci];
        for (let ch = 0; ch < 3; ch++) {
          const arr = Array.from({ length: G }, (_, b) => q7(at(ri + dr, gi + dg, b, ch)));
          curves.push(arr);
          keeps.push(thinPolyline(arr, 1e-7));
        }
      }
      bankCurves[k] = curves;

      const stops = [];
      for (let b = 0; b < G; b++) {
        const decls = [];
        let slot = 0;
        for (let ci = 0; ci < 4; ci++) {
          for (let ch = 0; ch < 3; ch++, slot++) {
            if (keeps[slot][b]) decls.push(`${pfx}${cornerKeys[ci]}${CHANNELS[ch]}:${fmtNum(curves[slot][b], 7)}`);
          }
        }
        if (decls.length) stops.push(`${pctOf(b, G)}{${decls.join(';')}}`);
      }
      const body = stops.join('');
      let kfName = bodyToKf.get(body);
      if (!kfName) {
        kfName = `${name}-b${k}`;
        bodyToKf.set(body, kfName);
        keyframes.push(`@keyframes ${kfName}{${body}}`);
      }
      bankRules.push(`@container style(${pfx}bk:${k}){.${stem}-out{animation-name:${kfName}}}`);
    }
  }

  const css = [...props, ...keyframes, parentRule, childRule, ...bankRules].join('\n');

  // Exact JS mirror of the single-active-bank trilinear CSS evaluation.
  const evaluate = (rgb) => {
    const trv = clamp01((rgb[0] - cube.domMin[0]) / (cube.domMax[0] - cube.domMin[0]));
    const tgv = clamp01((rgb[1] - cube.domMin[1]) / (cube.domMax[1] - cube.domMin[1]));
    const tbv = clamp01((rgb[2] - cube.domMin[2]) / (cube.domMax[2] - cube.domMin[2]));
    const ur = trv * cells, ug = tgv * cells;
    const ri = Math.min(cells - 1, Math.floor(ur));
    const gi = Math.min(cells - 1, Math.floor(ug));
    const fr = ur - ri, fg = ug - gi;
    const curves = bankCurves[ri * cells + gi];
    return [0, 1, 2].map((ch) => {
      const c00 = eval1DLinear(curves[0 * 3 + ch], tbv);
      const c10 = eval1DLinear(curves[1 * 3 + ch], tbv);
      const c01 = eval1DLinear(curves[2 * 3 + ch], tbv);
      const c11 = eval1DLinear(curves[3 * 3 + ch], tbv);
      return (1 - fr) * ((1 - fg) * c00 + fg * c01) + fr * ((1 - fg) * c10 + fg * c11);
    });
  };

  const markup = (optsOrInner = {}) => {
    const opts = typeof optsOrInner === 'string' ? { inner: optsOrInner } : (optsOrInner ?? {});
    const { id = '', r = 0.5, g = 0.5, b = 0.5, inner = '', style = '' } = opts;
    const idAttr = id ? ` id="${id}"` : '';
    const extra = style ? `;${style}` : '';
    return `<div${idAttr} class="${stem}" style="--gamut-lut-r:${r};--gamut-lut-g:${g};--gamut-lut-b:${b}${extra}"><div class="${stem}-out">${inner}</div></div>`;
  };

  return {
    css,
    markup,
    rawBytes: Buffer.byteLength(css, 'utf8'),
    br11Bytes: brotli11(css),
    size: G,
    className: stem,
    outputClass: `${stem}-out`,
    evaluate,
  };
}
