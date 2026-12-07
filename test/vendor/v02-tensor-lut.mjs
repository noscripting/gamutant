
// Low-Rank 4D Tucker/HOSVD + Exact 17-Knot Spline WOFF2 Font 3D Color LUT Compiler.
//

//   1. 4D joint Tucker/HOOI low-rank factorization (`packages/punchcut/src/tensor.mjs` `tuckerFactorize`)
//      with core-channel folding C[p,q,s,c] = sum_m G[p,q,s,m] * U_c[c,m].
//   2. Closed-form exact N-knot piecewise-linear mode factor splines compiled onto compact `avar v2 + gvar`
//      WOFF2 fonts (`packages/punchcut/src/math.mjs` `buildAvar2VecCss`), packing 2 factor curves per
//      parent/child pair (`1ch / 1em` + `1ic / 1em`, 0 `@keyframes`, 0 UA forks) with automatic symmetric-mode
//      font deduplication (e.g. ACES Filmic deduplicates to 1 single ~700 B WOFF2 font).
//   3. Exact IEEE-754 Horner-factored multilinear core contraction in CSS `calc()` (0 quantization in the
//      core tensor, 0 SVG-embedded PNGs, 0 `@container`, 0 `anchor-name`, 0 running animations at rest,
//      0-frame synchronous evaluation across Chrome 158, WebKit 26.4, and Firefox 161 — including WebKit
//      at load!).
//   4. Optional live CSS `<color>` wrapper (`.tlut-color-<name>`) piping any CSS Color 4 `--gamut-in`

//      Bus) -> `container-type: size` taint-wash -> 0-frame Tucker Tensor LUT -> `--gamut-out`.
// SPDX-License-Identifier: MIT
import { gzipSync, brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { tuckerFactorize, reconstructTucker } from './v13-tensor.mjs';
import { buildAvar2VecCss } from './v14-math.mjs';
import { d1ExtractColor } from './v15-conic-opt.mjs';
import { parseCube, evalCube } from './v01-icc.mjs';

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const oetfJs = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055);
const acesNarkowicz = (x) => (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);

const fmt = (n) => {
  if (Math.abs(n) < 1e-12) return '0';
  return Number(n.toFixed(7)).toString();
};

const sizeOf = (s) => {
  const buf = Buffer.from(s, 'utf8');
  return {
    raw: buf.length,
    gz9: gzipSync(buf, { level: 9 }).length,
    br11: brotliCompressSync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  };
};

// =============================================================================
// Published / Analytical Benchmark 3D `.cube` LUT Generators
// =============================================================================
export const LUT_FORMULAS = {
  // Krzysztof Narkowicz (2016) ACES Filmic tone mapping + sRGB OETF (same benchmark as lab/lut3d & lab/conic2d)
  filmic: ([r, g, b]) => [r, g, b].map((x) => oetfJs(clamp01(acesNarkowicz(x)))),

  // True 3D non-separable Cinematic Teal-Orange film grade (exact same formula as lab/conic2d)
  cine: ([r, g, b]) => {
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const sh = (1 - l) * (1 - l);
    const hi = l * l;
    return [
      clamp01(r * (1.08 + 0.14 * hi - 0.16 * sh) + 0.05 * hi),
      clamp01(g * (1.02 + 0.04 * sh) + 0.03 * sh),
      clamp01(b * (0.94 + 0.22 * sh - 0.12 * hi) + 0.08 * sh),
    ];
  },

  // Cinema Print Film Emulation (cross-channel dye coupling + warm highlight / cool shadow split-tone S-curve)
  kodak: ([r, g, b]) => {
    const s = (x) => 0.15 * x + 0.85 * x * x * (3 - 2 * x);
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    const lr = s(r), lg = s(g), lb = s(b);
    return [
      clamp01(0.94 * lr + 0.08 * lg - 0.02 * lb + 0.04 * l * (1 - l)),
      clamp01(0.03 * lr + 0.96 * lg + 0.01 * lb),
      clamp01(-0.04 * lr + 0.08 * lg + 0.92 * lb + 0.05 * (1 - l) * (1 - l)),
    ];
  },
};

export function makeCubeText(kind, size = 17) {
  const fn = typeof kind === 'function' ? kind : LUT_FORMULAS[kind];
  if (!fn) throw new Error(`tensor-lut: unknown LUT kind "${kind}"`);
  const title = typeof kind === 'string' ? `tensor-lut ${kind}` : 'tensor-lut custom';
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    lines.push(fn([r / (size - 1), g / (size - 1), b / (size - 1)]).map((x) => x.toFixed(6)).join(' '));
  }
  return `${lines.join('\n')}\n`;
}

// =============================================================================
// Closed-Form Exact N-Knot Piecewise-Linear Spline -> `avar v2 + gvar` Font
// =============================================================================
// Any 1D piecewise-linear function on N uniform knots k/(N-1) (k = 0..N-1) is an exact linear
// combination of N-1 ReLU hinges:
//   f(x) = y[0] + m_0 * max(0, x) + sum_{k=1}^{N-2} (m_k - m_{k-1}) * max(0, x - k/(N-1))
// where m_k = (N-1) * (y[k+1] - y[k]).
// Every weight in W1 is 1 and b1[k] = -k/(N-1) in [-1, 0], fitting F2Dot14 exactly (0 training, 0 OMP!).
function splineHingeWeights(ys) {
  const segs = ys.length - 1;
  const m = Array.from({ length: segs }, (_, k) => segs * (ys[k + 1] - ys[k]));
  const d = [m[0]];
  for (let k = 1; k < segs; k++) d.push(m[k] - m[k - 1]);
  return { y0: ys[0], d };
}

function chooseQuantScale(d) {
  let maxD = 1e-9;
  let sumNeg = 0;
  let sumPos = 0;
  for (const v of d) {
    const a = Math.abs(v);
    if (a > maxD) maxD = a;
    if (v < 0) sumNeg -= v;
    else sumPos += v;
  }
  // Keep every gvar delta <= 12,000 FUnits and total negative/positive swing <= 12,000 FUnits
  return Math.min(12000 / maxD, 12000 / Math.max(sumNeg, sumPos, 1e-9));
}

function buildFactorSplineFont({ name, family, curves, inputProp, outProps, selector }) {
  const nOut = curves.length; // 1 or 2
  const segs = curves[0].length - 1;
  const parsed = curves.map(splineHingeWeights);
  const scales = parsed.map((p) => chooseQuantScale(p.d));
  const W1 = Array.from({ length: segs }, () => [1]);
  const b1 = Array.from({ length: segs }, (_, k) => -k / segs);
  const W2 = parsed.map((p, o) => p.d.map((v) => v * scales[o]));
  const bases = parsed.map((p, o) => {
    const neg = p.d.reduce((s, v) => s + (v < 0 ? -v * scales[o] : 0), 0);
    return Math.ceil(neg) + 128;
  });

  const built = buildAvar2VecCss({
    name,
    family,
    inputs: [inputProp],
    outputs: outProps,
    domains: [[0, 1]],
    W1,
    b1,
    W2,
    outOffset: parsed.map((p) => p.y0),
    outScale: scales.map((s) => 1 / s),
    base: bases,
    upm: 1000,
    packInt8: true,
    singleElement: false,
    selector,
  });

  return {
    built,
    bases,
    offsets: parsed.map((p) => p.y0),
    scales: scales.map((s) => 1 / s),
    fontBytes: built.font.bytes?.length ?? built.font.woff2?.length ?? 0,
  };
}

// Canonicalize factor column signs so symmetric modes (like ACES Filmic) share identical factor matrices
function canonicalizeTucker(dec) {
  const [R0, R1, R2, Rc] = dec.ranks;
  const factors = dec.factors.map((F) => F.map((row) => row.slice()));
  const core = Float64Array.from(dec.core);

  for (let mode = 0; mode < 3; mode++) {
    const F = factors[mode];
    const R = dec.ranks[mode];
    for (let col = 0; col < R; col++) {
      // Pick deterministic sign: first entry with |v| > 1e-6 (or max-abs entry) must be positive
      let pivot = 0;
      let bestAbs = 0;
      for (let i = 0; i < F.length; i++) {
        if (Math.abs(F[i][col]) > bestAbs) {
          bestAbs = Math.abs(F[i][col]);
          pivot = F[i][col];
        }
      }
      if (pivot < 0) {
        for (let i = 0; i < F.length; i++) F[i][col] = -F[i][col];
        for (let p = 0; p < R0; p++) for (let q = 0; q < R1; q++) for (let s = 0; s < R2; s++) {
          const hit = (mode === 0 && p === col) || (mode === 1 && q === col) || (mode === 2 && s === col);
          if (!hit) continue;
          for (let m = 0; m < Rc; m++) {
            const idx = ((p * R1 + q) * R2 + s) * Rc + m;
            core[idx] = -core[idx];
          }
        }
      }
    }
  }
  return { ...dec, factors, core };
}

function curvesMatch(a, b, tol = 1e-6) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) {
      if (Math.abs(a[i][j] - b[i][j]) > tol) return false;
    }
  }
  return true;
}

// =============================================================================
// Core Multilinear Contraction in CSS calc() (Horner-Factored, Zero Quantization)
// =============================================================================
// Evaluates: out[c] = sum_p u_p * (sum_q v_q * (sum_s C[p,q,s,c] * w_s))
function buildCoreCalcExpr(C, R0, R1, R2, c, uVars, vVars, wVars, pruneEps = 1e-5) {
  const pTerms = [];
  let termCount = 0;
  for (let p = 0; p < R0; p++) {
    const qTerms = [];
    for (let q = 0; q < R1; q++) {
      const sTerms = [];
      for (let s = 0; s < R2; s++) {
        const val = C[((p * R1 + q) * R2 + s) * 3 + c];
        if (Math.abs(val) < pruneEps) continue;
        sTerms.push(`${fmt(val)} * var(${wVars[s]})`);
        termCount++;
      }
      if (!sTerms.length) continue;
      const sExpr = sTerms.length === 1 ? sTerms[0] : `(${sTerms.join(' + ')})`;
      qTerms.push(`var(${vVars[q]}) * ${sExpr}`);
    }
    if (!qTerms.length) continue;
    const qExpr = qTerms.length === 1 ? qTerms[0] : `(${qTerms.join(' + ')})`;
    pTerms.push(`var(${uVars[p]}) * ${qExpr}`);
  }
  const expr = pTerms.length ? pTerms.join(' + ') : '0';
  return { expr, termCount };
}

// =============================================================================
// Main Compiler: `.cube` 3D LUT -> 0-Frame Tucker Tensor Font CSS
// =============================================================================
export function compileTensorLut({
  name = 'cine',
  cubeText = null,
  rank = 'auto',
  maxRank = 4,
  targetRmse255 = 0.05,
  maxIter = 12,
  pruneEps = 1e-5,
  inputProps = ['--lut-r', '--lut-g', '--lut-b'],
  outputProps = ['--lut-out-r', '--lut-out-g', '--lut-out-b'],
  outColorProp = '--gamut-out',
  broken = false,
} = {}) {
  const text = cubeText ?? makeCubeText(name, 17);
  const cube = parseCube(text);
  const N = cube.size;
  const tensor = Float64Array.from(cube.grid);

  // Pick rank automatically (smallest R in 2..maxRank achieving targetRmse255) or use explicit rank
  let chosenRank = typeof rank === 'number' ? rank : maxRank;
  let dec = null;
  if (rank === 'auto') {
    for (let r = 2; r <= maxRank; r++) {
      const cand = tuckerFactorize(tensor, [N, N, N, 3], { ranks: [r, r, r, 3], maxIter });
      dec = cand;
      chosenRank = r;
      if (cand.rmse * 255 <= targetRmse255) break;
    }
  } else {
    dec = tuckerFactorize(tensor, [N, N, N, 3], { ranks: [chosenRank, chosenRank, chosenRank, 3], maxIter });
  }
  dec = canonicalizeTucker(dec);

  const [R0, R1, R2, Rc] = dec.ranks;
  const R = chosenRank;

  // Fold output-channel factor U_c (3 x Rc) into the core tensor -> C[p, q, s, c]
  const C = new Float64Array(R0 * R1 * R2 * 3);
  const Uc = dec.factors[3];
  for (let p = 0; p < R0; p++) for (let q = 0; q < R1; q++) for (let s = 0; s < R2; s++) {
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let m = 0; m < Rc; m++) {
        acc += dec.core[((p * R1 + q) * R2 + s) * Rc + m] * Uc[c][m];
      }
      C[((p * R1 + q) * R2 + s) * 3 + c] = acc;
    }
  }

  // Extract 1D mode factor curves and group in pairs (2 factors per element via 1ch + 1ic)
  const modePrefixes = ['u', 'v', 'w'];
  const factorVars = [[], [], []];
  const uniqueFonts = []; // { curves, family, built, bases, offsets, scales, fontBytes }
  const stageMeta = [];   // { cls, mode, inputProp, outVars, fontIdx, nOut }
  const propSet = new Set([...inputProps, ...outputProps]);
  const propRules = [];
  const addNumProp = (p) => {
    if (propSet.has(p)) return;
    propSet.add(p);
    propRules.push(`@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  };
  for (const p of inputProps) propRules.push(`@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  for (const p of outputProps) propRules.push(`@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  propRules.push(`@property ${outColorProp} { syntax: '<color>'; inherits: true; initial-value: transparent; }`);

  const fontFaceRules = [];
  const stageRules = [];
  let totalFontBytes = 0;

  for (let mode = 0; mode < 3; mode++) {
    const Rm = dec.ranks[mode];
    const F = dec.factors[mode];
    for (let k = 0; k < Rm; k += 2) {
      const cols = [];
      const outVars = [];
      for (let j = k; j < Math.min(Rm, k + 2); j++) {
        cols.push(Array.from({ length: N }, (_, i) => F[i][j]));
        const vName = `--tlut-${name}-${modePrefixes[mode]}${j}`;
        factorVars[mode].push(vName);
        outVars.push(vName);
        addNumProp(vName);
      }

      const stageId = `tlut-${name}-m${mode}p${k >> 1}`;
      const stageCls = `.${stageId}`;
      const xProp = `--${stageId}-x`;
      addNumProp(xProp);

      // Deduplicate identical factor curve pairs across modes (e.g. symmetric LUTs like ACES Filmic)
      let fontIdx = uniqueFonts.findIndex((uf) => curvesMatch(uf.curves, cols));
      if (fontIdx < 0) {
        const family = `PunchcutTLut_${name}_F${uniqueFonts.length}`;
        const compiled = buildFactorSplineFont({
          name: stageId,
          family,
          curves: cols,
          inputProp: inputProps[mode],
          outProps: outVars,
          selector: stageCls,
        });
        fontIdx = uniqueFonts.length;
        uniqueFonts.push({ curves: cols, family, ...compiled });
        fontFaceRules.push(compiled.built.fontFaceCss);
        totalFontBytes += compiled.fontBytes;
      }

      const uf = uniqueFonts[fontIdx];
      const units = ['1ch / 1em', '1ic / 1em'];
      const outDecls = outVars.map((vName, o) => {
        const scaleExpr = `((${units[o]} * 1000) - ${uf.bases[o]}) * ${fmt(uf.scales[o])}`;
        const expr = Math.abs(uf.offsets[o]) < 1e-12 ? scaleExpr : `${fmt(uf.offsets[o])} + ${scaleExpr}`;
        return `${vName}: calc(${expr});`;
      });

      // Pure 0-animation, 0-UA-fork 1ch/1em + 1ic/1em readback: parent sets font-family + fvs at 100px
      // (6x finer subpixel precision), child inherits font and reads 1ch/1em & 1ic/1em synchronously in all 3 engines.
      stageRules.push(
        `${stageCls} { display: block; font-family: '${uf.family}'; font-size: 100px; font-weight: 400; font-synthesis: none; ${xProp}: clamp(0, var(${inputProps[mode]}) * 1000, 1000); font-variation-settings: "X000" var(${xProp}), "B000" 1000; }`,
        `${stageCls} > .${stageId}-rd { display: block; font-weight: 400; font-synthesis: none; ${outDecls.join(' ')} }`,
      );

      stageMeta.push({
        id: stageId,
        cls: stageCls,
        mode,
        inputProp: inputProps[mode],
        outVars,
        fontIdx,
        nOut: cols.length,
      });
    }
  }

  // Final innermost reader carries the exact IEEE-754 multilinear Tucker core contraction in CSS calc()
  const bias = broken ? ' + 0.18' : '';
  let coreTermCount = 0;
  const outCalcDecls = [0, 1, 2].map((c) => {
    const { expr, termCount } = buildCoreCalcExpr(C, R0, R1, R2, c, factorVars[0], factorVars[1], factorVars[2], pruneEps);
    coreTermCount += termCount;
    return `${outputProps[c]}: clamp(0, calc(${expr}${bias}), 1);`;
  });
  const colorDecl = `${outColorProp}: color(srgb var(${outputProps[0]}) var(${outputProps[1]}) var(${outputProps[2]}));`;
  const lastCls = stageMeta[stageMeta.length - 1].cls;
  stageRules.push(`.tlut-${name}-out { ${outCalcDecls.join(' ')} ${colorDecl} }`);

  const css = [...fontFaceRules, ...propRules, ...stageRules].join('\n');

  // Exact Tucker trilinear JS oracle (with exact 17-knot spline evaluation of U_r, U_g, U_b + pruned core C)
  const eval1D = (F, col, x) => {
    const t = clamp01(x) * (N - 1);
    const i = Math.min(N - 2, Math.floor(t));
    const f = t - i;
    return F[i][col] * (1 - f) + F[i + 1][col] * f;
  };
  const evaluateTucker = ([r, g, b], { clip = true } = {}) => {
    const u = Array.from({ length: R0 }, (_, p) => eval1D(dec.factors[0], p, r));
    const v = Array.from({ length: R1 }, (_, q) => eval1D(dec.factors[1], q, g));
    const w = Array.from({ length: R2 }, (_, s) => eval1D(dec.factors[2], s, b));
    const out = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let p = 0; p < R0; p++) for (let q = 0; q < R1; q++) for (let s = 0; s < R2; s++) {
        const cv = C[((p * R1 + q) * R2 + s) * 3 + c];
        if (Math.abs(cv) < pruneEps) continue;
        acc += cv * u[p] * v[q] * w[s];
      }
      out[c] = clip ? clamp01(acc + (broken ? 0.18 : 0)) : acc;
    }
    return out;
  };

  // Exact quantized font-oracle (runs punchcut's exact quantized avar2+gvar evaluator + core contraction)
  const evaluateFont = ([r, g, b]) => {
    const xs = [r, g, b];
    const vals = [[], [], []];
    for (const st of stageMeta) {
      const res = uniqueFonts[st.fontIdx].built.evaluate(xs[st.mode]);
      for (let o = 0; o < st.nOut; o++) vals[st.mode].push(res[o]);
    }
    const [u, v, w] = vals;
    const out = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let p = 0; p < R0; p++) for (let q = 0; q < R1; q++) for (let s = 0; s < R2; s++) {
        const cv = C[((p * R1 + q) * R2 + s) * 3 + c];
        if (Math.abs(cv) < pruneEps) continue;
        acc += cv * u[p] * v[q] * w[s];
      }
      out[c] = clamp01(acc + (broken ? 0.18 : 0));
    }
    return out;
  };

  // Measure full 4,913-knot Tucker RMSE & max error against the .cube grid
  const rec = reconstructTucker(dec);
  let gridMax255 = 0;
  let gridSq = 0;
  for (let i = 0; i < tensor.length; i++) {
    const d = Math.abs(tensor[i] - clamp01(rec[i])) * 255;
    if (d > gridMax255) gridMax255 = d;
    gridSq += d * d;
  }
  const gridRmse255 = Math.sqrt(gridSq / tensor.length);

  // The residual compiler interpolates the same Tucker fit arithmetically.
  // Its reference and its emitted basis must meet before the output clamp.
  function scalarBasis(coords, prefix) {
    const factors = dec.factors.slice(0, 3).map((rows, axis) =>
      Array.from({ length: dec.ranks[axis] }, (_, column) => {
        const { y0, d } = splineHingeWeights(rows.map((row) => row[column]));
        const x = `var(${coords[axis]})`;
        const terms = d.flatMap((v, i) => Math.abs(v) < 1e-12 ? [] :
          [`${fmt(v)} * ${i ? `max(0, ${x} - ${fmt(i / (rows.length - 1))})` : x}`]);
        return { name: `${prefix}-${axis}-${column}`, expr: [fmt(y0), ...terms].join(' + ') };
      }));
    const names = factors.map((row) => row.map((f) => f.name));
    const channels = [0, 1, 2].map((c) => buildCoreCalcExpr(C, R0, R1, R2, c, ...names, pruneEps).expr);
    return { factors: factors.flat(), channels };
  }

  const markup = ({ id = '', style = '', inner = '', extraClass = '' } = {}) => {
    const idAttr = id ? ` id="${id}"` : '';
    const styleAttr = style ? ` style="${style}"` : '';
    const lastIdx = stageMeta.length - 1;
    const open = stageMeta.map((st, idx) => {
      const fvsTag = idx === 0
        ? `<div${idAttr} class="tlut tlut-${name} ${st.id}${extraClass ? ` ${extraClass}` : ''}"${styleAttr}>`
        : `<span class="${st.id}">`;
      const rdCls = idx === lastIdx ? `${st.id}-rd tlut-out tlut-${name}-out` : `${st.id}-rd`;
      return `${fvsTag}<span class="${rdCls}">`;
    }).join('');
    const close = '</span>'.repeat(stageMeta.length * 2 - 1) + '</div>';
    return `${open}${inner}${close}`;
  };

  return {
    name,
    cube,
    rank: R,
    ranks: dec.ranks,
    uniqueFontCount: uniqueFonts.length,
    stageCount: stageMeta.length,
    domElements: stageMeta.length * 2,
    coreTermCount,
    fontBytes: totalFontBytes,
    sizes: sizeOf(css),
    gridRmse255,
    gridMax255,
    css,
    markup,
    evaluateCube: (rgb) => evalCube(cube, rgb),
    evaluateTucker,
    scalarBasis,
    evaluateFont,
    lastCls,
  };
}

// =============================================================================
// Full Bundle: 3 Zero-Frame Tensor LUTs + Live `<color>` Bridge (`d1ExtractColor`)
// =============================================================================
export function compileTensorLutBundle({ broken = false } = {}) {
  const filmic = compileTensorLut({ name: 'filmic', rank: 'auto', maxRank: 4, broken });
  const cine = compileTensorLut({ name: 'cine', rank: 4, broken });
  const kodak = compileTensorLut({ name: 'kodak', rank: 4, broken });

  // Live CSS `<color>` -> D=1 Dual-Wedge Conic 24-bit sRGB extractor -> cqw/cqh taint-wash -> 0-frame Tucker LUT
  const extractCss = d1ExtractColor({
    cls: '.tlut-color-host',
    prefix: '--tlx-',
    space: 'srgb',
    inProp: '--gamut-in',
    outProps: ['--tlx-r', '--tlx-g', '--tlx-b'],
    byteProps: ['--tlx-br', '--tlx-bg', '--tlx-bb'],
    stepMs: 20,
    broken: false,
  });

  const bridgeCss = `${extractCss}
.tlut-wash-1 {
  position: absolute; top: 0; left: 0; pointer-events: none;
  width: calc(var(--tlx-br) * 4px);
  height: calc(var(--tlx-bg) * 4px);
  container-type: size;
}
.tlut-wash-2 {
  position: absolute; top: 0; left: 0; pointer-events: none;
  --lut-r: clamp(0, 100cqw / 1020px, 1);
  --lut-g: clamp(0, 100cqh / 1020px, 1);
  width: calc(var(--tlx-bb) * 4px);
  height: 1px;
  container-type: inline-size;
}
.tlut-wash-2 > .tlut {
  --lut-b: clamp(0, 100cqw / 1020px, 1);
}`;

  const css = [filmic.css, cine.css, kodak.css, bridgeCss].join('\n');

  const colorMarkup = (lut, { id = '', color = '', inner = '' } = {}) => {
    const idAttr = id ? ` id="${id}"` : '';
    const styleAttr = color ? ` style="--gamut-in: ${color}"` : '';
    return `<div${idAttr} class="tlut-color-host"${styleAttr}><div class="tlut-wash-1"><div class="tlut-wash-2">${lut.markup({ inner })}</div></div></div>`;
  };

  return {
    luts: { filmic, cine, kodak },
    css,
    colorMarkup,
    sizes: {
      total: sizeOf(css),
      filmic: { ...filmic.sizes, fontBytes: filmic.fontBytes, uniqueFonts: filmic.uniqueFontCount, domElements: filmic.domElements },
      cine: { ...cine.sizes, fontBytes: cine.fontBytes, uniqueFonts: cine.uniqueFontCount, domElements: cine.domElements },
      kodak: { ...kodak.sizes, fontBytes: kodak.fontBytes, uniqueFonts: kodak.uniqueFontCount, domElements: kodak.domElements },
      bridge: sizeOf(bridgeCss),
    },
  };
}
