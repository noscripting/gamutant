// Low-rank tensor decompositions (Oseledets 2011 TT-SVD, De Lathauwer et al. 2000 Tucker/HOSVD,
// pure-JS Jacobi SVD) and automatic <=250-axis OpenType unicode-range multi-font sharding +
// 2-stage contracted evaluation past the 256-axis per-font ceiling (zero dependencies; isomorphic).
import { alloc, cat, f2dot14, fontDataUri, fromBytes, pack } from './v27-binary.mjs';
import { buildBaseTables, packSfnt, packWoff } from './v28-sfnt.mjs';
import { buildAvar2, buildFvar, buildIvs } from './v29-var.mjs';
import { toWoff2 } from './v30-woff2.mjs';

const MAX_OT_AXES = 256;
const DEFAULT_SHARD_AXES = 250;
const MAX_SHARD_SPAN = 24000;
const MAX_SHARD_ADVANCE = 32700;
const SHARD_BASE_MARGIN = 64;

const fmtNum = (n) => (Object.is(n, -0) ? '0' : Number(Number(n).toFixed(9)).toString());
const isIdent = (s) => typeof s === 'string' && /^[a-zA-Z][\w-]*$/.test(s);
const isVar = (s) => typeof s === 'string' && /^--[a-zA-Z][\w-]*$/.test(s);
const clampF2 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 16384)));

// =============================================================================
// 1. Pure-JS Exact One-Sided Jacobi Truncated SVD
// =============================================================================

function normalizeMatrixInput(matrix) {
  if (matrix && !Array.isArray(matrix) && matrix.data && Number.isInteger(matrix.rows) && Number.isInteger(matrix.cols)) {
    const { data, rows, cols } = matrix;
    if (rows < 1 || cols < 1 || data.length !== rows * cols) {
      throw new RangeError(`punchcut: invalid matrix dimensions ${rows}x${cols} for length ${data.length}`);
    }
    return { rows, cols, get: (i, j) => Number(data[i * cols + j]) };
  }
  if (!Array.isArray(matrix) || !matrix.length || !Array.isArray(matrix[0]) || !matrix[0].length) {
    throw new RangeError('punchcut: svdTruncated requires a non-empty 2D matrix [rows][cols]');
  }
  const rows = matrix.length;
  const cols = matrix[0].length;
  for (let i = 1; i < rows; i++) {
    if (!Array.isArray(matrix[i]) || matrix[i].length !== cols) {
      throw new RangeError(`punchcut: ragged matrix at row ${i} (expected ${cols} cols)`);
    }
  }
  return { rows, cols, get: (i, j) => Number(matrix[i][j]) };
}

// One-sided Jacobi SVD on column-major flat matrix A (M x N, with M >= N).
function jacobiSvdTall(Acol, M, N, maxSweeps) {
  const Vcol = new Float64Array(N * N);
  for (let j = 0; j < N; j++) Vcol[j * N + j] = 1;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let converged = true;
    for (let p = 0; p < N - 1; p++) {
      const pOff = p * M;
      const vpOff = p * N;
      for (let q = p + 1; q < N; q++) {
        const qOff = q * M;
        const vqOff = q * N;
        let app = 0;
        let aqq = 0;
        let apq = 0;
        for (let i = 0; i < M; i++) {
          const ap = Acol[pOff + i];
          const aq = Acol[qOff + i];
          app += ap * ap;
          aqq += aq * aq;
          apq += ap * aq;
        }
        if (Math.abs(apq) <= 1e-15 * Math.sqrt(app * aqq)) continue;
        converged = false;
        const tau = (aqq - app) / (2 * apq);
        const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = c * t;
        for (let i = 0; i < M; i++) {
          const ap = Acol[pOff + i];
          const aq = Acol[qOff + i];
          Acol[pOff + i] = c * ap - s * aq;
          Acol[qOff + i] = s * ap + c * aq;
        }
        for (let i = 0; i < N; i++) {
          const vp = Vcol[vpOff + i];
          const vq = Vcol[vqOff + i];
          Vcol[vpOff + i] = c * vp - s * vq;
          Vcol[vqOff + i] = s * vp + c * vq;
        }
      }
    }
    if (converged) break;
  }

  const norms = new Float64Array(N);
  for (let j = 0; j < N; j++) {
    const off = j * M;
    let sq = 0;
    for (let i = 0; i < M; i++) sq += Acol[off + i] * Acol[off + i];
    norms[j] = Math.sqrt(sq);
  }
  const order = Array.from({ length: N }, (_, j) => j).sort((a, b) => norms[b] - norms[a]);
  return { Acol, Vcol, norms, order };
}

export function svdTruncated(matrix, { maxRank = null, relTol = 0, absTol = 0, maxSweeps = 64 } = {}) {
  const { rows: m, cols: n, get } = normalizeMatrixInput(matrix);
  const transposed = m < n;
  const M = transposed ? n : m;
  const N = transposed ? m : n;

  // Build column-major M x N buffer.
  const Acol = new Float64Array(M * N);
  if (!transposed) {
    for (let j = 0; j < N; j++) {
      const off = j * M;
      for (let i = 0; i < M; i++) Acol[off + i] = get(i, j);
    }
  } else {
    for (let j = 0; j < N; j++) {
      const off = j * M;
      for (let i = 0; i < M; i++) Acol[off + i] = get(j, i);
    }
  }

  const { Vcol, norms, order } = jacobiSvdTall(Acol, M, N, maxSweeps);

  const allS = order.map((idx) => norms[idx]);
  let frobSq = 0;
  for (let k = 0; k < N; k++) frobSq += allS[k] * allS[k];
  const frobeniusNorm = Math.sqrt(frobSq);

  let rank = N;
  const tolSq = Math.max(
    relTol > 0 ? (relTol * frobeniusNorm) ** 2 : 0,
    absTol > 0 ? absTol * absTol : 0,
  );
  if (tolSq > 0) {
    let tailSq = 0;
    while (rank > 1) {
      const s = allS[rank - 1];
      if (tailSq + s * s <= tolSq) {
        tailSq += s * s;
        rank--;
      } else {
        break;
      }
    }
  }
  if (maxRank != null) {
    if (!Number.isInteger(maxRank) || maxRank < 1) {
      throw new RangeError(`punchcut: svdTruncated maxRank (${maxRank}) must be a positive integer`);
    }
    rank = Math.min(rank, maxRank);
  }

  let errSq = 0;
  for (let k = rank; k < N; k++) errSq += allS[k] * allS[k];
  const rmse = Math.sqrt(errSq / (m * n));
  const relError = frobeniusNorm > 0 ? Math.sqrt(errSq) / frobeniusNorm : 0;

  // Extract U_tall (M x rank) and V_short (N x rank) with orthonormal columns.
  const Utall = Array.from({ length: M }, () => new Array(rank).fill(0));
  const Vshort = Array.from({ length: N }, () => new Array(rank).fill(0));
  for (let k = 0; k < rank; k++) {
    const j = order[k];
    const s = norms[j];
    const aOff = j * M;
    const vOff = j * N;
    if (s > 1e-15) {
      const inv = 1 / s;
      for (let i = 0; i < M; i++) Utall[i][k] = Acol[aOff + i] * inv;
    } else if (k < M) {
      Utall[k][k] = 1;
    }
    for (let i = 0; i < N; i++) Vshort[i][k] = Vcol[vOff + i];
  }

  const U = transposed ? Vshort : Utall;
  const V = transposed ? Utall : Vshort;
  const S = allS.slice(0, rank);
  const compressionRatio = (m * n) / (rank * (m + n + 1));

  return {
    U,
    S,
    V,
    rank,
    fullRank: N,
    rows: m,
    cols: n,
    rmse,
    relError,
    frobeniusNorm,
    compressionRatio,
  };
}

export function reconstructSvd({ U, S, V }) {
  const m = U.length;
  const n = V.length;
  const r = S.length;
  const out = Array.from({ length: m }, () => new Array(n).fill(0));
  for (let i = 0; i < m; i++) {
    const row = out[i];
    const ui = U[i];
    for (let k = 0; k < r; k++) {
      const us = ui[k] * S[k];
      for (let j = 0; j < n; j++) row[j] += us * V[j][k];
    }
  }
  return out;
}

// =============================================================================
// 2. Tucker (De Lathauwer et al. SIAM 2000 HOSVD / HOOI) &
//    Tensor-Train (Oseledets SIAM 2011 TT-SVD) Decompositions
// =============================================================================

function validateTensorInput(tensor, dims, fnName) {
  if (!Array.isArray(dims) || dims.length < 2 || dims.some((d) => !Number.isInteger(d) || d < 1)) {
    throw new RangeError(`punchcut: ${fnName} dims must be an array of >= 2 positive integers`);
  }
  const total = dims.reduce((a, b) => a * b, 1);
  if (!tensor || tensor.length !== total) {
    throw new RangeError(`punchcut: ${fnName} tensor length (${tensor?.length}) must equal prod(dims) (${total})`);
  }
  return { total, data: Float64Array.from(tensor) };
}

function unfoldMode(data, dims, mode) {
  const nMode = dims[mode];
  let outer = 1;
  for (let k = 0; k < mode; k++) outer *= dims[k];
  let inner = 1;
  for (let k = mode + 1; k < dims.length; k++) inner *= dims[k];
  const cols = outer * inner;
  const mat = Array.from({ length: nMode }, () => new Array(cols));
  for (let o = 0; o < outer; o++) {
    const oBase = o * nMode * inner;
    const cBase = o * inner;
    for (let i = 0; i < nMode; i++) {
      const row = mat[i];
      const srcBase = oBase + i * inner;
      for (let k = 0; k < inner; k++) row[cBase + k] = data[srcBase + k];
    }
  }
  return mat;
}

function modeProduct(data, dims, mat, mode) {
  const inDim = dims[mode];
  const outDim = mat.length;
  let outer = 1;
  for (let k = 0; k < mode; k++) outer *= dims[k];
  let inner = 1;
  for (let k = mode + 1; k < dims.length; k++) inner *= dims[k];
  const out = new Float64Array(outer * outDim * inner);
  for (let o = 0; o < outer; o++) {
    const srcO = o * inDim * inner;
    const dstO = o * outDim * inner;
    for (let p = 0; p < outDim; p++) {
      const mRow = mat[p];
      const dstP = dstO + p * inner;
      for (let i = 0; i < inDim; i++) {
        const w = mRow[i];
        if (w === 0) continue;
        const srcI = srcO + i * inner;
        for (let k = 0; k < inner; k++) out[dstP + k] += w * data[srcI + k];
      }
    }
  }
  const newDims = dims.slice();
  newDims[mode] = outDim;
  return { data: out, dims: newDims };
}

function transpose2D(mat) {
  const rows = mat.length;
  const cols = mat[0].length;
  const out = Array.from({ length: cols }, () => new Array(rows));
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) out[j][i] = mat[i][j];
  }
  return out;
}

function computeTensorError(orig, approx) {
  let errSq = 0;
  let normSq = 0;
  for (let i = 0; i < orig.length; i++) {
    const d = orig[i] - approx[i];
    errSq += d * d;
    normSq += orig[i] * orig[i];
  }
  const frobeniusNorm = Math.sqrt(normSq);
  const rmse = Math.sqrt(errSq / orig.length);
  const relError = frobeniusNorm > 0 ? Math.sqrt(errSq) / frobeniusNorm : 0;
  return { frobeniusNorm, rmse, relError };
}

export function reconstructTucker({ core, coreDims, factors }) {
  let cur = Float64Array.from(core);
  let curDims = coreDims.slice();
  for (let k = 0; k < factors.length; k++) {
    const next = modeProduct(cur, curDims, factors[k], k);
    cur = next.data;
    curDims = next.dims;
  }
  return cur;
}

export function evalTuckerModeContract({ core, coreDims, factors }, modeVectors) {
  if (!Array.isArray(modeVectors) || modeVectors.length !== factors.length) {
    throw new RangeError(`punchcut: evalTuckerModeContract expects ${factors.length} mode vectors`);
  }
  // Project each mode vector z^(k) = (U^(k))^T v^(k), then contract with core.
  let cur = Float64Array.from(core);
  let curDims = coreDims.slice();
  for (let k = 0; k < factors.length; k++) {
    const U = factors[k];
    const v = modeVectors[k];
    const rk = coreDims[k];
    const z = new Array(rk).fill(0);
    for (let i = 0; i < U.length; i++) {
      const vi = Number(v[i] ?? 0);
      if (vi === 0) continue;
      for (let p = 0; p < rk; p++) z[p] += U[i][p] * vi;
    }
    const next = modeProduct(cur, curDims, [z], k);
    cur = next.data;
    curDims = next.dims;
  }
  return cur[0];
}

export function tuckerFactorize(tensor, dims, { ranks = null, relTol = 0, maxIter = 0 } = {}) {
  const { total, data } = validateTensorInput(tensor, dims, 'tuckerFactorize');
  const d = dims.length;
  const factors = new Array(d);
  const effRanks = new Array(d);

  // HOSVD (De Lathauwer et al. SIAM 2000): truncated SVD of each mode-k unfolding.
  const modeTol = relTol > 0 ? relTol / Math.sqrt(d) : 0;
  for (let k = 0; k < d; k++) {
    const unfolded = unfoldMode(data, dims, k);
    const cap = Array.isArray(ranks) ? ranks[k] : (typeof ranks === 'number' ? ranks : null);
    const svd = svdTruncated(unfolded, { maxRank: cap, relTol: modeTol });
    factors[k] = svd.U;
    effRanks[k] = svd.rank;
  }

  // Optional HOOI alternating least-squares refinement.
  for (let iter = 0; iter < maxIter; iter++) {
    for (let k = 0; k < d; k++) {
      let yData = data;
      let yDims = dims.slice();
      for (let j = 0; j < d; j++) {
        if (j === k) continue;
        const next = modeProduct(yData, yDims, transpose2D(factors[j]), j);
        yData = next.data;
        yDims = next.dims;
      }
      const svd = svdTruncated(unfoldMode(yData, yDims, k), { maxRank: effRanks[k] });
      factors[k] = svd.U;
    }
  }

  // Core G = T x_0 U_0^T x_1 U_1^T ... x_{d-1} U_{d-1}^T
  let coreData = data;
  let coreDims = dims.slice();
  for (let k = 0; k < d; k++) {
    const next = modeProduct(coreData, coreDims, transpose2D(factors[k]), k);
    coreData = next.data;
    coreDims = next.dims;
  }

  const approx = reconstructTucker({ core: coreData, coreDims, factors });
  const { frobeniusNorm, rmse, relError } = computeTensorError(data, approx);
  const factorParams = dims.reduce((acc, n, k) => acc + n * effRanks[k], 0);
  const compressedParams = coreData.length + factorParams;

  return {
    kind: 'tucker',
    core: coreData,
    coreDims,
    factors,
    dims: dims.slice(),
    ranks: effRanks,
    originalParams: total,
    compressedParams,
    compressionRatio: total / compressedParams,
    rmse,
    relError,
    frobeniusNorm,
  };
}

export function reconstructTensorTrain({ cores, dims }) {
  const d = cores.length;
  let cur = Float64Array.from(cores[0].data);
  let curRows = dims[0];
  let curRank = cores[0].shape[2];
  for (let k = 1; k < d; k++) {
    const { shape: [rPrev, nk, rNext], data: gk } = cores[k];
    const next = new Float64Array(curRows * nk * rNext);
    for (let p = 0; p < curRows; p++) {
      const cOff = p * rPrev;
      const nBase = p * nk * rNext;
      for (let i = 0; i < nk; i++) {
        const dstBase = nBase + i * rNext;
        for (let a = 0; a < rPrev; a++) {
          const cv = cur[cOff + a];
          if (cv === 0) continue;
          const gOff = (a * nk + i) * rNext;
          for (let b = 0; b < rNext; b++) next[dstBase + b] += cv * gk[gOff + b];
        }
      }
    }
    cur = next;
    curRows *= nk;
    curRank = rNext;
  }
  return cur;
}

export function evalTensorTrainEntry({ cores }, indices) {
  let vec = [1];
  for (let k = 0; k < cores.length; k++) {
    const { shape: [rPrev, nk, rNext], data: gk } = cores[k];
    const idx = indices[k];
    const next = new Array(rNext).fill(0);
    for (let a = 0; a < rPrev; a++) {
      const va = vec[a];
      if (va === 0) continue;
      const off = (a * nk + idx) * rNext;
      for (let b = 0; b < rNext; b++) next[b] += va * gk[off + b];
    }
    vec = next;
  }
  return vec[0];
}

export function evalTensorTrainModeContract({ cores }, modeVectors) {
  if (!Array.isArray(modeVectors) || modeVectors.length !== cores.length) {
    throw new RangeError(`punchcut: evalTensorTrainModeContract expects ${cores.length} mode vectors`);
  }
  let vec = [1];
  for (let k = 0; k < cores.length; k++) {
    const { shape: [rPrev, nk, rNext], data: gk } = cores[k];
    const mv = modeVectors[k];
    const next = new Array(rNext).fill(0);
    for (let a = 0; a < rPrev; a++) {
      const va = vec[a];
      if (va === 0) continue;
      for (let i = 0; i < nk; i++) {
        const vi = Number(mv[i] ?? 0);
        if (vi === 0) continue;
        const coeff = va * vi;
        const off = (a * nk + i) * rNext;
        for (let b = 0; b < rNext; b++) next[b] += coeff * gk[off + b];
      }
    }
    vec = next;
  }
  return vec[0];
}

// Oseledets (SIAM J. Sci. Comput. 2011) TT-SVD Algorithm 1.
export function tensorTrainFactorize(tensor, dims, { maxRank = null, relTol = 0 } = {}) {
  const { total, data } = validateTensorInput(tensor, dims, 'tensorTrainFactorize');
  const d = dims.length;
  let normSq = 0;
  for (let i = 0; i < total; i++) normSq += data[i] * data[i];
  const frobeniusNorm = Math.sqrt(normSq);
  const delta = relTol > 0 && d > 1 ? (relTol * frobeniusNorm) / Math.sqrt(d - 1) : 0;

  const cores = new Array(d);
  const ranks = [1];
  let cur = data;
  let rPrev = 1;
  let rem = total;

  for (let k = 0; k < d - 1; k++) {
    const nk = dims[k];
    const rows = rPrev * nk;
    const cols = rem / nk;
    const mat = { data: cur, rows, cols };
    const cap = Array.isArray(maxRank) ? maxRank[k] : maxRank;
    const svd = svdTruncated(mat, { maxRank: cap, absTol: delta });
    const rNext = svd.rank;

    const coreData = new Float64Array(rPrev * nk * rNext);
    for (let r = 0; r < rows; r++) {
      const row = svd.U[r];
      const base = r * rNext;
      for (let b = 0; b < rNext; b++) coreData[base + b] = row[b];
    }
    cores[k] = { shape: [rPrev, nk, rNext], data: coreData };
    ranks.push(rNext);

    const nextC = new Float64Array(rNext * cols);
    for (let b = 0; b < rNext; b++) {
      const sb = svd.S[b];
      const base = b * cols;
      for (let j = 0; j < cols; j++) nextC[base + j] = sb * svd.V[j][b];
    }
    cur = nextC;
    rPrev = rNext;
    rem = cols;
  }

  cores[d - 1] = { shape: [rPrev, dims[d - 1], 1], data: Float64Array.from(cur) };
  ranks.push(1);

  const approx = reconstructTensorTrain({ cores, dims });
  const { rmse, relError } = computeTensorError(data, approx);
  const compressedParams = cores.reduce((acc, c) => acc + c.data.length, 0);

  return {
    kind: 'tt',
    cores,
    dims: dims.slice(),
    ranks,
    originalParams: total,
    compressedParams,
    compressionRatio: total / compressedParams,
    rmse,
    relError,
    frobeniusNorm,
  };
}

// =============================================================================
// 3. Automatic <=250-Axis OpenType unicode-range Multi-Font Sharder
// =============================================================================

function buildCodepointPool(count) {
  const cps = [];
  for (let cp = 0x41; cp <= 0x5a && cps.length < count; cp++) cps.push(cp); // A..Z
  for (let cp = 0x61; cp <= 0x7a && cps.length < count; cp++) cps.push(cp); // a..z
  for (let cp = 0x30; cp <= 0x39 && cps.length < count; cp++) cps.push(cp); // 0..9
  for (let cp = 0xe000; cp <= 0xf8ff && cps.length < count; cp++) cps.push(cp); // PUA
  if (cps.length < count) {
    throw new RangeError(`punchcut: requested ${count} shard codepoints exceeds pool capacity`);
  }
  return cps;
}

function formatUnicodeRange(cps) {
  const sorted = [...cps].sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0];
  let prev = sorted[0];
  const hex = (cp) => cp.toString(16).toUpperCase().padStart(4, '0');
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? `U+${hex(start)}` : `U+${hex(start)}-${hex(prev)}`);
      start = prev = sorted[i];
    }
  }
  ranges.push(start === prev ? `U+${hex(start)}` : `U+${hex(start)}-${hex(prev)}`);
  return ranges.join(', ');
}

function makeAxisTags(nShards, shardSizes) {
  const shardTags = [];
  const allTags = [];
  if (nShards <= 26) {
    for (let s = 0; s < nShards; s++) {
      const pfx = String.fromCharCode(65 + s);
      const tags = Array.from({ length: shardSizes[s] }, (_, j) => `${pfx}${String(j).padStart(3, '0')}`);
      shardTags.push(tags);
      allTags.push(...tags);
    }
  } else {
    let g = 0;
    for (let s = 0; s < nShards; s++) {
      const tags = Array.from({ length: shardSizes[s] }, () => {
        const tag = `T${(g++).toString(36).toUpperCase().padStart(3, '0')}`;
        return tag;
      });
      shardTags.push(tags);
      allTags.push(...tags);
    }
  }
  return { shardTags, allTags };
}

function buildLinearShardGvar(axisCount, weightRows, packInt8 = true) {
  const nOut = weightRows.length;
  const nGlyphs = 1 + nOut;
  // Emit shared tuples only for axes that have at least one non-zero delta across outputs.
  const activeAxes = [];
  for (let a = 0; a < axisCount; a++) {
    for (let o = 0; o < nOut; o++) {
      if (weightRows[o][a] !== 0) {
        activeAxes.push(a);
        break;
      }
    }
  }
  const sharedBuf = alloc(activeAxes.length * axisCount * 2);
  const sdv = new DataView(sharedBuf.buffer, sharedBuf.byteOffset, sharedBuf.byteLength);
  for (let t = 0; t < activeAxes.length; t++) {
    sdv.setInt16((t * axisCount + activeAxes[t]) * 2, 16384, false);
  }

  const blocks = [alloc(0)];
  const offs = [0, 0];
  let gPos = 0;
  for (let o = 0; o < nOut; o++) {
    const row = weightRows[o];
    const records = [];
    const data = [];
    for (let t = 0; t < activeAxes.length; t++) {
      const d = row[activeAxes[t]];
      if (d === 0) continue;
      if (d < -32768 || d > 32767) throw new RangeError(`punchcut: gvar delta ${d} exceeds int16`);
      const is8 = packInt8 && d >= -128 && d <= 127;
      const deltas = is8
        ? fromBytes([0x03, 0, d & 0xff, 0, 0, 0x83])
        : cat([fromBytes([0x43]), pack('hhhh', 0, d, 0, 0), fromBytes([0x83])]);
      records.push(pack('HH', deltas.length, t));
      data.push(deltas);
    }
    let blk = records.length
      ? cat([pack('HH', 0x8000 | records.length, 4 + 4 * records.length), ...records, fromBytes([0]), ...data])
      : alloc(0);
    if (blk.length % 2) blk = cat([blk, alloc(1)]);
    blocks.push(blk);
    gPos += blk.length;
    offs.push(gPos);
  }

  const useLong = gPos > 0x1fffe;
  const offTable = useLong ? cat(offs.map((o) => pack('I', o))) : cat(offs.map((o) => pack('H', o >>> 1)));
  const sharedOff = 20 + offTable.length;
  return cat([
    pack('HHHHIHHI', 1, 0, axisCount, activeAxes.length, sharedOff, nGlyphs, useLong ? 1 : 0, sharedOff + sharedBuf.length),
    offTable,
    sharedBuf,
    ...blocks,
  ]);
}

function buildLinearShardHvar(axisCount, weightRows) {
  const nOut = weightRows.length;
  const activeAxes = [];
  for (let a = 0; a < axisCount; a++) {
    for (let o = 0; o < nOut; o++) {
      if (weightRows[o][a] !== 0) {
        activeAxes.push(a);
        break;
      }
    }
  }
  if (!activeAxes.length) activeAxes.push(0);
  const full = [-16384, 0, 16384];
  const pos = [0, 16384, 16384];
  const regions = activeAxes.map((ax) =>
    Array.from({ length: axisCount }, (_, a) => (a === ax ? pos : full)),
  );
  const items = [
    Array(activeAxes.length).fill(0),
    ...weightRows.map((row) => activeAxes.map((ax) => row[ax])),
  ];
  const ivs = buildIvs(axisCount, regions, items);
  return cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), ivs]);
}

function normalizeWeights2D(weights) {
  if (!weights || !weights.length) {
    throw new RangeError('punchcut: buildShardedTensorFont requires a non-empty weights array');
  }
  const is2D = Array.isArray(weights[0]) || ArrayBuffer.isView(weights[0]);
  const rows = is2D ? Array.from(weights, (r) => Float64Array.from(r)) : [Float64Array.from(weights)];
  const nAxes = rows[0].length;
  if (!nAxes) throw new RangeError('punchcut: buildShardedTensorFont weights cannot be empty');
  for (let o = 1; o < rows.length; o++) {
    if (rows[o].length !== nAxes) {
      throw new RangeError(`punchcut: buildShardedTensorFont row ${o} length (${rows[o].length}) must match ${nAxes}`);
    }
  }
  return { is2D, rows, nOut: rows.length, nAxes };
}

export function buildShardedTensorFont({
  family = 'ShardedTensor',
  weights,
  bias = 0,
  maxAxesPerShard = DEFAULT_SHARD_AXES,
  axisMax = 1000,
  upm = 1000,
  basePerShard = 100,
  quantScale = null,
  codepoints = null,
  table = 'gvar',
  packInt8 = true,
  format = 'woff2',
  compress = true,
} = {}) {
  if (!Number.isInteger(maxAxesPerShard) || maxAxesPerShard < 1 || maxAxesPerShard > MAX_OT_AXES) {
    throw new RangeError(`punchcut: maxAxesPerShard (${maxAxesPerShard}) must be an integer in 1..${MAX_OT_AXES}`);
  }
  if (table !== 'gvar' && table !== 'hvar') {
    throw new RangeError(`punchcut: table (${table}) must be 'gvar' or 'hvar'`);
  }

  const { is2D, rows, nOut, nAxes } = normalizeWeights2D(weights);
  const biases = Array.isArray(bias) ? bias.map(Number) : Array(nOut).fill(Number(bias));
  if (biases.length !== nOut) {
    throw new RangeError(`punchcut: bias array length (${biases.length}) must match nOut (${nOut})`);
  }

  const nShards = Math.ceil(nAxes / maxAxesPerShard);
  const shardSizes = Array.from({ length: nShards }, (_, s) =>
    Math.min(maxAxesPerShard, nAxes - s * maxAxesPerShard),
  );
  const { shardTags, allTags } = makeAxisTags(nShards, shardSizes);

  // Choose quantScale so every shard stays strictly within [SHARD_BASE_MARGIN, MAX_SHARD_ADVANCE]
  // while preserving bit-exact integer weights whenever they already fit.
  let effScale = quantScale;
  if (effScale == null) {
    let allInt = true;
    let maxSpanRaw = 0;
    let maxAbsW = 0;
    for (let o = 0; o < nOut; o++) {
      const row = rows[o];
      for (let s = 0; s < nShards; s++) {
        const start = s * maxAxesPerShard;
        const end = start + shardSizes[s];
        let neg = 0;
        let pos = 0;
        for (let i = start; i < end; i++) {
          const w = row[i];
          if (!Number.isInteger(w)) allInt = false;
          const a = Math.abs(w);
          if (a > maxAbsW) maxAbsW = a;
          if (w < 0) neg -= w;
          else pos += w;
        }
        const span = Math.max(basePerShard, neg + SHARD_BASE_MARGIN) + pos;
        if (span > maxSpanRaw) maxSpanRaw = span;
      }
    }
    if (allInt && maxSpanRaw <= MAX_SHARD_ADVANCE && maxAbsW <= 32767) {
      effScale = 1;
    } else {
      let maxRawDeltaSpan = 0;
      for (let o = 0; o < nOut; o++) {
        const row = rows[o];
        for (let s = 0; s < nShards; s++) {
          const start = s * maxAxesPerShard;
          const end = start + shardSizes[s];
          let absSum = 0;
          for (let i = start; i < end; i++) absSum += Math.abs(row[i]);
          if (absSum > maxRawDeltaSpan) maxRawDeltaSpan = absSum;
        }
      }
      const bySpan = maxRawDeltaSpan > 0 ? MAX_SHARD_SPAN / maxRawDeltaSpan : 1;
      const byElem = maxAbsW > 0 ? 30000 / maxAbsW : 1;
      effScale = Number(Math.min(bySpan, byElem).toPrecision(6));
      if (!(effScale > 0)) effScale = 1;
    }
  }

  const qRows = rows.map((row) => Int32Array.from(row, (w) => Math.round(w * effScale)));
  const pool = codepoints ? Array.from(codepoints) : buildCodepointPool(nShards * nOut);
  if (pool.length < nShards * nOut) {
    throw new RangeError(`punchcut: codepoints length (${pool.length}) must be >= nShards * nOut (${nShards * nOut})`);
  }

  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';

  const shards = [];
  const totalBases = Array(nOut).fill(0);
  let totalBytes = 0;

  for (let s = 0; s < nShards; s++) {
    const axisOffset = s * maxAxesPerShard;
    const axisCount = shardSizes[s];
    const tags = shardTags[s];
    const shardCps = pool.slice(s * nOut, (s + 1) * nOut);
    const shardChars = shardCps.map((cp) => String.fromCodePoint(cp));
    const unicodeRange = formatUnicodeRange(shardCps);

    const shardQRows = qRows.map((row) => row.subarray(axisOffset, axisOffset + axisCount));
    const shardBases = new Array(nOut);
    for (let o = 0; o < nOut; o++) {
      let negSum = 0;
      let posSum = 0;
      const qr = shardQRows[o];
      for (let j = 0; j < axisCount; j++) {
        if (qr[j] < 0) negSum -= qr[j];
        else posSum += qr[j];
      }
      const b = Math.max(basePerShard, negSum + SHARD_BASE_MARGIN);
      if (b + posSum > MAX_SHARD_ADVANCE) {
        throw new RangeError(
          `punchcut: shard ${s} output ${o} peak advance ${b + posSum} exceeds safe cap ${MAX_SHARD_ADVANCE}; reduce quantScale`,
        );
      }
      shardBases[o] = b;
      totalBases[o] += b;
    }

    const fvar = buildFvar(tags, axisMax);
    const varTable = table === 'hvar'
      ? { HVAR: buildLinearShardHvar(axisCount, shardQRows) }
      : { gvar: buildLinearShardGvar(axisCount, shardQRows, packInt8) };

    const segments = shardCps
      .map((cp, o) => [cp, cp, (1 + o) - cp])
      .sort((a, b) => a[0] - b[0]);

    const tables = buildBaseTables({
      family,
      advances: [upm, ...shardBases],
      segments,
      upm,
      variable: true,
      axisNames: tags,
      extra: { fvar, ...varTable },
    });
    const sfnt = packSfnt(tables);
    const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(tables, { compress }) : sfnt;
    totalBytes += bytes.length;

    const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); unicode-range: ${unicodeRange}; font-display: block; }`;

    shards.push({
      index: s,
      axisOffset,
      axisCount,
      axisTags: tags,
      codepoints: shardCps,
      chars: shardChars,
      unicodeRange,
      bases: shardBases,
      weightsQuantized: shardQRows,
      bytes,
      sfnt,
      byteLength: bytes.length,
      fontFaceCss,
    });
  }

  const texts = Array.from({ length: nOut }, (_, o) => shards.map((sh) => sh.chars[o]).join(''));
  const fontFaceCss = shards.map((sh) => sh.fontFaceCss).join('\n');

  // Exact float oracle: xs in [0, 1] (or [0, axisMax] if normalized=false).
  const evaluate = (xs, { normalized = true } = {}) => {
    const scaleIn = normalized ? 1 : 1 / axisMax;
    const out = new Array(nOut);
    for (let o = 0; o < nOut; o++) {
      let acc = biases[o];
      const row = rows[o];
      for (let i = 0; i < nAxes; i++) acc += row[i] * (Number(xs[i] ?? 0) * scaleIn);
      out[o] = acc;
    }
    return is2D ? out : out[0];
  };

  // Exact per-shard FUnit-rounded font oracle (matches browser gvar integer phantom-point rounding).
  const evaluateQuantized = (xs, { normalized = true } = {}) => {
    const out = new Array(nOut);
    for (let o = 0; o < nOut; o++) {
      let sumAdv = 0;
      for (let s = 0; s < nShards; s++) {
        const sh = shards[s];
        const qr = sh.weightsQuantized[o];
        let delta = 0;
        for (let j = 0; j < sh.axisCount; j++) {
          const raw = Number(xs[sh.axisOffset + j] ?? 0);
          const norm = Math.max(0, Math.min(1, normalized ? raw : raw / axisMax));
          const qCoord = Math.round(norm * 16384) / 16384;
          delta += qr[j] * qCoord;
        }
        sumAdv += sh.bases[o] + Math.round(delta);
      }
      out[o] = biases[o] + (sumAdv - totalBases[o]) / effScale;
    }
    return is2D ? out : out[0];
  };

  return {
    family,
    nAxes,
    nOut,
    is2D,
    nShards,
    maxAxesPerShard,
    table,
    format,
    upm,
    axisMax,
    quantScale: effScale,
    bias: is2D ? biases : biases[0],
    biases,
    axisTags: allTags,
    shards,
    text: texts[0],
    texts,
    totalBase: totalBases[0],
    totalBases,
    totalBytes,
    fontFaceCss,
    evaluate,
    evaluateQuantized,
  };
}

export function buildShardedTensorCss({
  name = 'tensor',
  family,
  weights,
  bias = 0,
  inputs = null,
  domains = null,
  output = '--out',
  outputs = null,
  maxAxesPerShard = DEFAULT_SHARD_AXES,
  axisMax = 1000,
  upm = 1000,
  basePerShard = 100,
  quantScale = null,
  codepoints = null,
  table = 'gvar',
  readback = 'cqw',
  format = 'woff2',
  selector = `.${name}`,
} = {}) {
  if (!isIdent(name)) throw new RangeError(`punchcut: buildShardedTensorCss name (${name}) must be a CSS identifier`);
  if (readback !== 'cqw' && readback !== 'inline') {
    throw new RangeError(`punchcut: buildShardedTensorCss readback (${readback}) must be 'cqw' or 'inline'`);
  }

  const fontFamily = family ?? `PunchcutTensor_${name}`;
  const font = buildShardedTensorFont({
    family: fontFamily,
    weights,
    bias,
    maxAxesPerShard,
    axisMax,
    upm,
    basePerShard,
    quantScale,
    codepoints,
    table,
    format,
  });

  const inProps = Array.isArray(inputs) && inputs.length === font.nAxes
    ? inputs
    : Array.from({ length: font.nAxes }, (_, i) => `--${name}-x${i}`);
  for (const p of inProps) {
    if (!isVar(p)) throw new RangeError(`punchcut: invalid input custom property "${p}"`);
  }
  const outProps = outputs
    ? (Array.isArray(outputs) ? outputs : [outputs])
    : (font.nOut === 1 ? [output] : Array.from({ length: font.nOut }, (_, o) => `${output}-${o}`));
  if (outProps.length !== font.nOut) {
    throw new RangeError(`punchcut: outputs length (${outProps.length}) must match nOut (${font.nOut})`);
  }

  const doms = domains ?? Array.from({ length: font.nAxes }, () => [0, 1]);
  const propRules = [];
  const seen = new Set();
  const addProp = (p, inherits = true, init = 0) => {
    if (seen.has(p)) return;
    seen.add(p);
    propRules.push(`@property ${p} { syntax: '<number>'; inherits: ${inherits}; initial-value: ${init}; }`);
  };
  for (let i = 0; i < font.nAxes; i++) addProp(inProps[i], true, doms[i][0]);
  if (readback === 'cqw') {
    for (const p of outProps) addProp(p, false, 0);
  }

  // Bind font-variation-settings directly to inputs (normalized [lo, hi] -> [0, axisMax]).
  const fvsParts = font.axisTags.map((tag, i) => {
    const [lo, hi] = doms[i];
    const inv = axisMax / (hi - lo);
    if (lo === 0 && Math.abs(inv - 1) < 1e-12) return `'${tag}' var(${inProps[i]})`;
    const shifted = lo === 0 ? `var(${inProps[i]})` : lo < 0 ? `(var(${inProps[i]}) + ${fmtNum(-lo)})` : `(var(${inProps[i]}) - ${fmtNum(lo)})`;
    return `'${tag}' calc(clamp(0, ${shifted} * ${fmtNum(inv)}, ${fmtNum(axisMax)}))`;
  });

  const rules = [
    `${selector} .${name}-el { display: inline-block; width: max-content; font-family: '${fontFamily}'; font-size: ${upm}px; line-height: 1; font-weight: 400; font-synthesis: none; letter-spacing: 0; word-spacing: 0; white-space: pre; font-variation-settings: ${fvsParts.join(', ')}; }`,
  ];

  let html;
  if (readback === 'inline') {
    html = font.nOut === 1
      ? `<div class="${name}"><div class="${name}-el">${font.text}</div></div>`
      : `<div class="${name}">${font.texts.map((t, o) => `<div class="${name}-el" data-out="${o}">${t}</div>`).join('')}</div>`;
  } else {
    rules.push(`${selector} .${name}-cq { width: 100%; height: 1px; container-type: inline-size; }`);
    for (let o = 0; o < font.nOut; o++) {
      const b = font.biases[o];
      const base = font.totalBases[o];
      const scale = font.quantScale;
      const diffExpr = base === 0 ? 'round(100cqw / 1px)' : `(round(100cqw / 1px) - ${base})`;
      const scaled = Math.abs(scale - 1) < 1e-12 ? diffExpr : `(${diffExpr} / ${fmtNum(scale)})`;
      const fullExpr = b === 0 ? scaled : `(${fmtNum(b)} + ${scaled})`;
      rules.push(`${selector} .${name}-out-${o} { ${outProps[o]}: calc(${fullExpr}); }`);
    }
    html = `<div class="${name}">`
      + font.texts.map((t, o) =>
        `<div class="${name}-el" data-out="${o}">${t}<div class="${name}-cq"><b class="${name}-out ${name}-out-${o}"></b></div></div>`,
      ).join('')
      + '</div>';
  }

  const css = [font.fontFaceCss, ...propRules, ...rules].join('\n');

  const evaluate = (xs) => {
    const norm = xs.map((v, i) => {
      const [lo, hi] = doms[i];
      return Math.max(0, Math.min(1, (Number(v) - lo) / (hi - lo)));
    });
    return font.evaluate(norm, { normalized: true });
  };
  const evaluateQuantized = (xs) => {
    const norm = xs.map((v, i) => {
      const [lo, hi] = doms[i];
      return Math.max(0, Math.min(1, (Number(v) - lo) / (hi - lo)));
    });
    return font.evaluateQuantized(norm, { normalized: true });
  };

  return {
    name,
    family: fontFamily,
    font,
    css,
    html,
    inputs: inProps,
    outputs: outProps,
    domains: doms,
    text: font.text,
    texts: font.texts,
    nAxes: font.nAxes,
    nShards: font.nShards,
    totalBytes: font.totalBytes,
    totalBase: font.totalBase,
    totalBases: font.totalBases,
    quantScale: font.quantScale,
    evaluate,
    evaluateQuantized,
  };
}

// =============================================================================
// 4. 2-Stage TT / Tucker Contracted Zero-Frame Compiler (`buildTensorTrainCss`)
// =============================================================================

// Compute affine [0, 1] rescaling for linear projection row w on x in [0, 1]^n:
//   z = sum_i w[i] x[i] = alpha + beta * s,  s = b0 + sum_i (w[i] / beta) x[i] in [0, 1].
function affineNormalizeRow(w) {
  let neg = 0;
  let pos = 0;
  for (let i = 0; i < w.length; i++) {
    if (w[i] < 0) neg += w[i];
    else pos += w[i];
  }
  const alpha = neg;
  const beta = pos - neg;
  if (beta <= 1e-15) {
    return { alpha: 0, beta: 0, bias: 0, normW: new Float64Array(w.length) };
  }
  const normW = new Float64Array(w.length);
  for (let i = 0; i < w.length; i++) normW[i] = w[i] / beta;
  return { alpha, beta, bias: -alpha / beta, normW };
}

// Expand 3D Tucker or TT contraction into positive-octant multilinear monomials in normalized
// projection variables s_0..s_{R-1} in [0, 1].
export function build3DContractionPlan(fact) {
  if (fact.dims.length !== 3) {
    throw new RangeError(`punchcut: buildTensorTrainCss 2-stage contraction currently expects a 3D tensor (got ${fact.dims.length}D)`);
  }
  const [n0, n1, n2] = fact.dims;
  const projections = []; // { mode, offsetIn, weights (len n_mode), alpha, beta, bias, normW }
  const modeOffsets = [0, n0, n0 + n1];
  const termsMap = new Map(); // key "a" | "a,b" | "a,b,c" -> coeff
  let constantTerm = 0;

  const addTerm = (axes, coeff) => {
    if (Math.abs(coeff) <= 1e-14) return;
    if (!axes.length) {
      constantTerm += coeff;
      return;
    }
    const key = axes.slice().sort((a, b) => a - b).join(',');
    termsMap.set(key, (termsMap.get(key) ?? 0) + coeff);
  };

  if (fact.kind === 'tucker') {
    const [r0, r1, r2] = fact.ranks;
    const idx0 = [];
    const idx1 = [];
    const idx2 = [];
    for (let p = 0; p < r0; p++) {
      const w = Float64Array.from({ length: n0 }, (_, i) => fact.factors[0][i][p]);
      idx0.push(projections.length);
      projections.push({ mode: 0, offsetIn: modeOffsets[0], weights: w, ...affineNormalizeRow(w) });
    }
    for (let q = 0; q < r1; q++) {
      const w = Float64Array.from({ length: n1 }, (_, j) => fact.factors[1][j][q]);
      idx1.push(projections.length);
      projections.push({ mode: 1, offsetIn: modeOffsets[1], weights: w, ...affineNormalizeRow(w) });
    }
    for (let r = 0; r < r2; r++) {
      const w = Float64Array.from({ length: n2 }, (_, k) => fact.factors[2][k][r]);
      idx2.push(projections.length);
      projections.push({ mode: 2, offsetIn: modeOffsets[2], weights: w, ...affineNormalizeRow(w) });
    }
    for (let p = 0; p < r0; p++) {
      const P0 = projections[idx0[p]];
      for (let q = 0; q < r1; q++) {
        const P1 = projections[idx1[q]];
        for (let r = 0; r < r2; r++) {
          const P2 = projections[idx2[r]];
          const g = fact.core[(p * r1 + q) * r2 + r];
          if (Math.abs(g) <= 1e-14) continue;
          const a0 = P0.alpha, b0 = P0.beta;
          const a1 = P1.alpha, b1 = P1.beta;
          const a2 = P2.alpha, b2 = P2.beta;
          addTerm([], g * a0 * a1 * a2);
          addTerm([idx0[p]], g * b0 * a1 * a2);
          addTerm([idx1[q]], g * a0 * b1 * a2);
          addTerm([idx2[r]], g * a0 * a1 * b2);
          addTerm([idx0[p], idx1[q]], g * b0 * b1 * a2);
          addTerm([idx0[p], idx2[r]], g * b0 * a1 * b2);
          addTerm([idx1[q], idx2[r]], g * a0 * b1 * b2);
          addTerm([idx0[p], idx1[q], idx2[r]], g * b0 * b1 * b2);
        }
      }
    }
  } else if (fact.kind === 'tt') {
    const [, r1, r2] = fact.ranks;
    const g0 = fact.cores[0].data; // [1, n0, r1]
    const g1 = fact.cores[1].data; // [r1, n1, r2]
    const g2 = fact.cores[2].data; // [r2, n2, 1]

    const idxA = [];
    for (let a = 0; a < r1; a++) {
      const w = Float64Array.from({ length: n0 }, (_, i) => g0[i * r1 + a]);
      idxA.push(projections.length);
      projections.push({ mode: 0, offsetIn: modeOffsets[0], weights: w, ...affineNormalizeRow(w) });
    }
    const idxB = Array.from({ length: r1 }, () => new Array(r2));
    for (let a = 0; a < r1; a++) {
      for (let b = 0; b < r2; b++) {
        const w = Float64Array.from({ length: n1 }, (_, j) => g1[(a * n1 + j) * r2 + b]);
        idxB[a][b] = projections.length;
        projections.push({ mode: 1, offsetIn: modeOffsets[1], weights: w, ...affineNormalizeRow(w) });
      }
    }
    const idxC = [];
    for (let b = 0; b < r2; b++) {
      const w = Float64Array.from({ length: n2 }, (_, k) => g2[b * n2 + k]);
      idxC.push(projections.length);
      projections.push({ mode: 2, offsetIn: modeOffsets[2], weights: w, ...affineNormalizeRow(w) });
    }

    for (let a = 0; a < r1; a++) {
      const PA = projections[idxA[a]];
      for (let b = 0; b < r2; b++) {
        const PB = projections[idxB[a][b]];
        const PC = projections[idxC[b]];
        const a0 = PA.alpha, b0 = PA.beta;
        const a1 = PB.alpha, b1 = PB.beta;
        const a2 = PC.alpha, b2 = PC.beta;
        addTerm([], a0 * a1 * a2);
        addTerm([idxA[a]], b0 * a1 * a2);
        addTerm([idxB[a][b]], a0 * b1 * a2);
        addTerm([idxC[b]], a0 * a1 * b2);
        addTerm([idxA[a], idxB[a][b]], b0 * b1 * a2);
        addTerm([idxA[a], idxC[b]], b0 * a1 * b2);
        addTerm([idxB[a][b], idxC[b]], a0 * b1 * b2);
        addTerm([idxA[a], idxB[a][b], idxC[b]], b0 * b1 * b2);
      }
    }
  } else {
    throw new RangeError(`punchcut: unsupported factorization kind "${fact.kind}"`);
  }

  const terms = [];
  for (const [key, coeff] of termsMap.entries()) {
    if (Math.abs(coeff) > 1e-12) {
      terms.push({ axes: key.split(',').map(Number), coeff });
    }
  }
  return { nIn: n0 + n1 + n2, modeDims: [n0, n1, n2], modeOffsets, projections, constantTerm, terms };
}

function buildCoreGvar(totalAxes, axisOffset, terms, quantScale, packInt8 = true) {
  const activeTerms = [];
  let negSum = 0;
  let posSum = 0;
  for (const t of terms) {
    const d = Math.round(t.coeff * quantScale);
    if (d === 0) continue;
    activeTerms.push({ axes: t.axes, delta: d });
    if (d < 0) negSum -= d;
    else posSum += d;
  }

  const sharedBuf = alloc(activeTerms.length * totalAxes * 2);
  const sdv = new DataView(sharedBuf.buffer, sharedBuf.byteOffset, sharedBuf.byteLength);
  const records = [];
  const data = [];
  for (let i = 0; i < activeTerms.length; i++) {
    const { axes, delta } = activeTerms[i];
    for (const a of axes) {
      sdv.setInt16((i * totalAxes + axisOffset + a) * 2, 16384, false);
    }
    // Emit one or more int8/int16 tuple records referencing the same shared tuple `i` when |delta| > 32767.
    let rem = delta;
    while (rem !== 0) {
      const chunk = Math.max(-32767, Math.min(32767, rem));
      rem -= chunk;
      const is8 = packInt8 && chunk >= -128 && chunk <= 127;
      const deltas = is8
        ? fromBytes([0x03, 0, chunk & 0xff, 0, 0, 0x83])
        : cat([fromBytes([0x43]), pack('hhhh', 0, chunk, 0, 0), fromBytes([0x83])]);
      records.push(pack('HH', deltas.length, i));
      data.push(deltas);
    }
  }

  let blk = records.length
    ? cat([pack('HH', 0x8000 | records.length, 4 + 4 * records.length), ...records, fromBytes([0]), ...data])
    : alloc(0);
  if (blk.length % 2) blk = cat([blk, alloc(1)]);

  const offs = [0, 0, blk.length];
  const useLong = blk.length > 0x1fffe;
  const offTable = useLong ? cat(offs.map((o) => pack('I', o))) : cat(offs.map((o) => pack('H', o >>> 1)));
  const sharedOff = 20 + offTable.length;
  const gvar = cat([
    pack('HHHHIHHI', 1, 0, totalAxes, activeTerms.length, sharedOff, 2, useLong ? 1 : 0, sharedOff + sharedBuf.length),
    offTable,
    sharedBuf,
    blk,
  ]);
  return { gvar, activeTerms, negSum, posSum };
}

export function buildTensorTrainCss({
  name = 'tt',
  family,
  tensor = null,
  dims = null,
  factorization = null,
  planOverride = null,
  method = 'tucker',
  ranks = null,
  maxRank = null,
  relTol = 0,
  maxIter = 0,
  stageMode = 'auto',
  maxAxesPerShard = DEFAULT_SHARD_AXES,
  axisMax = 1000,
  upm = 1000,
  base = 100,
  output = '--out',
  format = 'woff2',
  selector = `.${name}`,
} = {}) {
  if (!isIdent(name)) throw new RangeError(`punchcut: buildTensorTrainCss name (${name}) must be a CSS identifier`);
  if (!isVar(output)) throw new RangeError(`punchcut: buildTensorTrainCss output (${output}) must be a CSS custom property`);
  if (stageMode !== 'auto' && stageMode !== 'avar2' && stageMode !== 'sharded') {
    throw new RangeError(`punchcut: stageMode (${stageMode}) must be 'auto', 'avar2', or 'sharded'`);
  }

  const fact = factorization ?? (
    method === 'tt'
      ? tensorTrainFactorize(tensor, dims, { maxRank: maxRank ?? ranks, relTol })
      : tuckerFactorize(tensor, dims, { ranks: ranks ?? maxRank, relTol, maxIter })
  );
  const plan = planOverride ?? build3DContractionPlan(fact);
  const R = plan.projections.length;
  const nIn = plan.nIn;
  const hasBias = plan.projections.some((p) => p.bias !== 0);
  const nSrc = nIn + (hasBias ? 1 : 0);
  const fusedTotalAxes = nSrc + R;

  const chosenMode = stageMode === 'auto'
    ? (fusedTotalAxes <= DEFAULT_SHARD_AXES ? 'avar2' : 'sharded')
    : stageMode;
  if (chosenMode === 'avar2' && fusedTotalAxes > MAX_OT_AXES) {
    throw new RangeError(`punchcut: avar2 fused mode requires <= ${MAX_OT_AXES} axes (got ${fusedTotalAxes}); use stageMode: 'sharded' or 'auto'`);
  }

  // Compute safe quantization scale for Stage-2 core monomials (or use explicit override from quant-opt).
  let maxAbsCoeff = 0;
  let sumAbsCoeff = 0;
  for (const t of plan.terms) {
    const a = Math.abs(t.coeff);
    if (a > maxAbsCoeff) maxAbsCoeff = a;
    sumAbsCoeff += a;
  }
  const coreScale = plan.coreScale != null
    ? plan.coreScale
    : (sumAbsCoeff > 0
      ? Number(Math.min(MAX_SHARD_SPAN / sumAbsCoeff, 30000 / maxAbsCoeff).toPrecision(6))
      : 1);

  const fontFamily = family ?? `PunchcutTT_${name}`;
  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const uriFmt = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'ttf';

  const inProps = Array.from({ length: nIn }, (_, i) => `--${name}-x${i}`);
  const propRules = [
    ...inProps.map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`),
    `@property ${output} { syntax: '<number>'; inherits: false; initial-value: 0; }`,
  ];

  const fonts = [];
  let totalBytes = 0;
  let css = '';
  let html = '';
  let coreBase = base;
  let activeTermCount = 0;

  if (chosenMode === 'avar2') {
    // Single-font fused 2-stage: avar v2 computes R linear mode projections in [0, 1],
    // gvar evaluates the exact multilinear core contraction on the same glyph in 1 DOM element!
    const inTags = Array.from({ length: nIn }, (_, i) => `X${String(i).padStart(3, '0')}`);
    const hidTags = Array.from({ length: R }, (_, k) => `H${String(k).padStart(3, '0')}`);
    const tags = [...inTags, ...(hasBias ? ['B000'] : []), ...hidTags];

    const fvar = buildFvar(tags, axisMax);
    const full = [-16384, 0, 16384];
    const pos = [0, 16384, 16384];
    const regions = Array.from({ length: nSrc }, (_, k) =>
      Array.from({ length: fusedTotalAxes }, (_, a) => (a === k ? pos : full)),
    );
    const items = [
      ...Array.from({ length: nSrc }, () => Array(nSrc).fill(0)),
      ...plan.projections.map((p) => {
        const row = Array(nSrc).fill(0);
        for (let i = 0; i < p.normW.length; i++) row[p.offsetIn + i] = clampF2(p.normW[i]);
        if (hasBias) row[nIn] = clampF2(p.bias);
        return row;
      }),
    ];
    const avar = buildAvar2(fusedTotalAxes, buildIvs(fusedTotalAxes, regions, items));

    const { gvar, activeTerms, negSum } = buildCoreGvar(fusedTotalAxes, nSrc, plan.terms, coreScale);
    activeTermCount = activeTerms.length;
    coreBase = plan.coreBase != null ? Math.max(base, Math.round(plan.coreBase)) : Math.max(base, negSum + SHARD_BASE_MARGIN);

    const tables = buildBaseTables({
      family: fontFamily,
      advances: [upm, coreBase],
      segments: [[0x41, 0x41, 1 - 0x41]],
      upm,
      variable: true,
      axisNames: tags,
      extra: { fvar, avar, gvar },
    });
    const sfnt = packSfnt(tables);
    const bytes = format === 'woff2' ? toWoff2(sfnt) : format === 'woff' ? packWoff(tables) : sfnt;
    totalBytes = bytes.length;
    const fontFaceCss = `@font-face { font-family: '${fontFamily}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
    fonts.push({ stage: 'fused', family: fontFamily, bytes, sfnt, byteLength: bytes.length, axisTags: tags });

    const fvsParts = [
      ...inTags.map((t, i) => `'${t}' calc(clamp(0, var(${inProps[i]}) * ${axisMax}, ${axisMax}))`),
      ...(hasBias ? [`'B000' ${axisMax}`] : []),
    ];
    const outExpr = `calc(${fmtNum(plan.constantTerm)} + (round(100cqw / 1px) - ${coreBase}) / ${fmtNum(coreScale)})`;
    css = [
      fontFaceCss,
      ...propRules,
      `${selector} .${name}-el { display: inline-block; width: max-content; font-family: '${fontFamily}'; font-size: ${upm}px; line-height: 1; font-weight: 400; font-synthesis: none; letter-spacing: 0; word-spacing: 0; white-space: pre; font-variation-settings: ${fvsParts.join(', ')}; }`,
      `${selector} .${name}-cq { width: 100%; height: 1px; container-type: inline-size; }`,
      `${selector} .${name}-out { ${output}: ${outExpr}; }`,
    ].join('\n');
    html = `<div class="${name}"><div class="${name}-el">A<div class="${name}-cq"><b class="${name}-out"></b></div></div></div>`;
  } else {
    // Explicit 2-stage sharded pipeline:
    // Stage 1: 3 sharded mode-projection fonts (auto-sharded <=250 axes/shard) compute R projections
    //          in [0, axisMax] via nested 100cqw (0 frames, 0 @container, 0 animations).
    // Stage 2: 1 compact R-axis gvar font contracts the core monomials into the scalar output.
    const stage1FontFace = [];
    const stage1Rules = [];
    const hProps = Array.from({ length: R }, (_, k) => `--${name}-h${k}`);
    for (const hp of hProps) propRules.push(`@property ${hp} { syntax: '<number>'; inherits: true; initial-value: 0; }`);

    const projMeta = new Array(R);
    // Use 16,000 FUnits per [0, 1] projection (matching F2Dot14 ~1/16384 precision while staying <= 16,200 FUnits per glyph).
    const stage1Scale = 16000;
    const stage1Div = stage1Scale / axisMax;
    for (let m = 0; m < 3; m++) {
      const mProjs = [];
      const mGlobalIds = [];
      for (let k = 0; k < R; k++) {
        if (plan.projections[k].mode === m) {
          mProjs.push(plan.projections[k]);
          mGlobalIds.push(k);
        }
      }
      if (!mProjs.length) continue;
      // Scale normW by stage1Scale so advance delta = round(stage1Scale * sum(normW_i * x_i)).
      const wMat = mProjs.map((p) => Float64Array.from(p.normW, (v) => v * stage1Scale));
      const modeFam = `${fontFamily}_M${m}`;
      const modeFont = buildShardedTensorFont({
        family: modeFam,
        weights: wMat,
        bias: mProjs.map((p) => p.bias * axisMax),
        maxAxesPerShard,
        axisMax,
        upm,
        basePerShard: base,
        quantScale: 1,
        table: 'gvar',
        format,
      });
      stage1FontFace.push(modeFont.fontFaceCss);
      totalBytes += modeFont.totalBytes;
      for (const sh of modeFont.shards) {
        fonts.push({ stage: `stage1-m${m}-s${sh.index}`, family: modeFam, bytes: sh.bytes, sfnt: sh.sfnt, byteLength: sh.byteLength });
      }
      const modeOff = plan.modeOffsets[m];
      const fvs = modeFont.axisTags
        .map((t, i) => `'${t}' calc(clamp(0, var(${inProps[modeOff + i]}) * ${axisMax}, ${axisMax}))`)
        .join(', ');
      stage1Rules.push(
        `${selector} .${name}-m${m} { display: inline-block; width: max-content; font-family: '${modeFam}'; font-size: ${upm}px; line-height: 1; font-weight: 400; font-synthesis: none; letter-spacing: 0; word-spacing: 0; white-space: pre; font-variation-settings: ${fvs}; }`,
      );
      for (let loc = 0; loc < mProjs.length; loc++) {
        const k = mGlobalIds[loc];
        projMeta[k] = {
          mode: m,
          text: modeFont.texts[loc],
          totalBase: modeFont.totalBases[loc],
          biasPx: mProjs[loc].bias * axisMax,
        };
      }
    }

    // Stage 2: compact R-axis core contraction gvar font.
    const coreFam = `${fontFamily}_Core`;
    const coreTags = Array.from({ length: R }, (_, k) => `H${String(k).padStart(3, '0')}`);
    const coreFvar = buildFvar(coreTags, axisMax);
    const { gvar: coreGvar, activeTerms, negSum } = buildCoreGvar(R, 0, plan.terms, coreScale);
    activeTermCount = activeTerms.length;
    coreBase = Math.max(base, negSum + SHARD_BASE_MARGIN);
    const coreTables = buildBaseTables({
      family: coreFam,
      advances: [upm, coreBase],
      segments: [[0x41, 0x41, 1 - 0x41]],
      upm,
      variable: true,
      axisNames: coreTags,
      extra: { fvar: coreFvar, gvar: coreGvar },
    });
    const coreSfnt = packSfnt(coreTables);
    const coreBytes = format === 'woff2' ? toWoff2(coreSfnt) : format === 'woff' ? packWoff(coreTables) : coreSfnt;
    totalBytes += coreBytes.length;
    const coreFaceCss = `@font-face { font-family: '${coreFam}'; src: url(${fontDataUri(coreBytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
    fonts.push({ stage: 'stage2-core', family: coreFam, bytes: coreBytes, sfnt: coreSfnt, byteLength: coreBytes.length });

    const stage2Fvs = coreTags.map((t, k) => `'${t}' clamp(0, var(${hProps[k]}), ${axisMax})`).join(', ');
    const outExpr = `calc(${fmtNum(plan.constantTerm)} + (round(100cqw / 1px) - ${coreBase}) / ${fmtNum(coreScale)})`;

    const projRules = projMeta.map((pm, k) =>
      `${selector} .${name}-p${k} { ${hProps[k]}: calc(${fmtNum(pm.biasPx)} + (round(100cqw / 1px) - ${pm.totalBase}) / ${fmtNum(stage1Div)}); }`,
    );

    css = [
      ...stage1FontFace,
      coreFaceCss,
      ...propRules,
      ...stage1Rules,
      `${selector} .${name}-cq { width: 100%; height: 1px; container-type: inline-size; }`,
      ...projRules,
      `${selector} .${name}-core { display: inline-block; width: max-content; font-family: '${coreFam}'; font-size: ${upm}px; line-height: 1; font-weight: 400; font-synthesis: none; letter-spacing: 0; word-spacing: 0; white-space: pre; font-variation-settings: ${stage2Fvs}; }`,
      `${selector} .${name}-out { ${output}: ${outExpr}; }`,
    ].join('\n');

    // Nest the R Stage-1 containers so all R custom properties inherit synchronously into Stage 2.
    let inner = `<div class="${name}-core">A<div class="${name}-cq"><b class="${name}-out"></b></div></div>`;
    for (let k = R - 1; k >= 0; k--) {
      const pm = projMeta[k];
      inner = `<div class="${name}-m${pm.mode}">${pm.text}<div class="${name}-cq"><div class="${name}-p${k}">${inner}</div></div></div>`;
    }
    html = `<div class="${name}">${inner}</div>`;
  }

  // Exact factorized tensor contraction oracle on modeVectors [u, v, w] (or flat concat array of length n0+n1+n2).
  const splitModeVectors = (input) => {
    if (Array.isArray(input) && input.length === 3 && (Array.isArray(input[0]) || ArrayBuffer.isView(input[0]))) {
      return input;
    }
    const [n0, n1, n2] = plan.modeDims;
    return [input.slice(0, n0), input.slice(n0, n0 + n1), input.slice(n0 + n1, n0 + n1 + n2)];
  };

  const evaluateFactorized = (input) => {
    const mv = splitModeVectors(input);
    return fact.kind === 'tt' ? evalTensorTrainModeContract(fact, mv) : evalTuckerModeContract(fact, mv);
  };

  // Exact original-tensor contraction oracle (when raw tensor was provided).
  const evaluateExact = (input) => {
    const [u, v, w] = splitModeVectors(input);
    const src = tensor ?? (fact.kind === 'tt' ? reconstructTensorTrain(fact) : reconstructTucker(fact));
    const [n0, n1, n2] = plan.modeDims;
    let acc = 0;
    for (let i = 0; i < n0; i++) {
      const ui = Number(u[i] ?? 0);
      if (ui === 0) continue;
      for (let j = 0; j < n1; j++) {
        const uivj = ui * Number(v[j] ?? 0);
        if (uivj === 0) continue;
        const baseIdx = (i * n1 + j) * n2;
        for (let k = 0; k < n2; k++) acc += src[baseIdx + k] * uivj * Number(w[k] ?? 0);
      }
    }
    return acc;
  };

  return {
    name,
    family: fontFamily,
    method: fact.kind,
    stageMode: chosenMode,
    factorization: fact,
    dims: plan.modeDims,
    nInputs: nIn,
    nProjections: R,
    nCoreTerms: activeTermCount,
    coreBase,
    coreScale,
    constantTerm: plan.constantTerm,
    inputs: inProps,
    output,
    fonts,
    totalBytes,
    css,
    html,
    evaluateFactorized,
    evaluateExact,
  };
}
