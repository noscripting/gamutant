// General 1D-4D continuous math function LUT compiler onto punchcut/lut (gvar) or punchcut/var (1D monotone avar v1 + HVAR,
// multi-curve dual-sign avar v1 + 1ch/1em zero-CQ readback, and 1-glyph avar v2 + gvar 2-layer neural networks).
// Zero external dependencies; isomorphic (Node + browser).
import { buildGridLutGvarFont } from './v12-lut.mjs';
import { buildDualSignAvarFont, buildAvar2MlpFont, buildAvar2VecFont, evalAvar2Vec } from './v16-var.mjs';

const fmt = (n) => (Object.is(n, -0) ? '0' : Number(n.toFixed(9)).toString());
const isIdent = (s) => typeof s === 'string' && /^[a-zA-Z][\w-]*$/.test(s);
const isVar = (s) => typeof s === 'string' && /^--[a-zA-Z][\w-]*$/.test(s);

// Emits 3-engine 0-frame same-element variable-font 1ch/1ic readback CSS (Chrome/WebKit plain cascade + Firefox


// calc(); multi-hop `fvs -> 1ch -> fvs` chains must keep parent .fvs + child .out in Firefox.
export function sameElementFontReadCss({ selector, keyframeName, decls }) {
  if (typeof selector !== 'string' || !selector.trim()) throw new RangeError('punchcut: sameElementFontReadCss requires a non-empty selector');
  if (!isIdent(keyframeName)) throw new RangeError(`punchcut: sameElementFontReadCss keyframeName (${keyframeName}) must be a CSS identifier`);
  const body = Array.isArray(decls) ? decls.join(' ') : String(decls ?? '').trim();
  if (!body) throw new RangeError('punchcut: sameElementFontReadCss requires non-empty decls');
  return [
    `${selector} { ${body} }`,
    `@supports (-moz-orient: inline) { @keyframes ${keyframeName} { from, to { ${body} } } ${selector} { animation: ${keyframeName} 1s linear paused both; } }`,
  ].join('\n');
}

const invertMonotone = (fn, lo, hi, target) => {
  let a = lo, b = hi;
  for (let i = 0; i < 64; i++) {
    const mid = (a + b) * 0.5;
    if (fn(mid) < target) a = mid; else b = mid;
  }
  return (a + b) * 0.5;
};

// Built-in analytical axis warps for buildMathLutCss({ warps }): linearize singular/heavy-tailed domains in CSS calc()
// so a small WOFF2 gvar grid stays accurate across extreme tails (100x-3,000x lower max error at identical font size).
export function warpLogit(eps = 0.0005) {
  const hi = 1 - eps;
  return {
    fn: (x) => { const c = Math.max(eps, Math.min(hi, x)); return Math.log(c / (1 - c)); },
    inv: (t) => 1 / (1 + Math.exp(-t)),
    css: (x) => `log(clamp(${fmt(eps)}, ${x}, ${fmt(hi)}) / (1 - clamp(${fmt(eps)}, ${x}, ${fmt(hi)})))`,
  };
}
export function warpBetaEnds(pLo = 0.5, pHi = 0.2, eps = 1e-6) {
  return {
    fn: (x) => Math.pow(Math.max(eps, Math.min(1, x)), pLo) - Math.pow(Math.max(eps, Math.min(1, 1 - x)), pHi),
    css: (x) => `(pow(clamp(${fmt(eps)}, ${x}, 1), ${fmt(pLo)}) - pow(clamp(${fmt(eps)}, 1 - ${x}, 1), ${fmt(pHi)}))`,
  };
}
export function warpNegLogPow(p = 0.67, eps = 0.0005) {
  const hi = 1 - eps;
  return {
    fn: (x) => Math.pow(-Math.log(1 - Math.max(eps, Math.min(hi, x))), p),
    inv: (t) => 1 - Math.exp(-Math.pow(Math.max(0, t), 1 / p)),
    css: (x) => `pow(log(1 / (1 - clamp(${fmt(eps)}, ${x}, ${fmt(hi)}))), ${fmt(p)})`,
  };
}

// Evaluates the exact piecewise-multilinear grid interpolation in JS (reference oracle for browser checks).
export function evalMathLutGrid({ dims, domains, grid, nOutputs = 1, inputs }) {
  const d = dims.length;
  const cells = dims.map((n) => n - 1);
  const cell = new Array(d);
  const frac = new Array(d);
  for (let a = 0; a < d; a++) {
    const [lo, hi] = domains[a];
    const t = Math.max(0, Math.min(1, (inputs[a] - lo) / (hi - lo)));
    const u = t * cells[a];
    const i = Math.min(cells[a] - 1, Math.floor(u));
    cell[a] = i;
    frac[a] = u - i;
  }
  const nCorners = 1 << d;
  const out = new Array(nOutputs).fill(0);
  const coords = new Array(d);
  for (let m = 0; m < nCorners; m++) {
    let w = 1;
    for (let a = 0; a < d; a++) {
      const bit = (m >> a) & 1;
      w *= bit ? frac[a] : 1 - frac[a];
      coords[a] = cell[a] + bit;
    }
    let idx = 0;
    for (let a = 0; a < d; a++) idx = idx * dims[a] + coords[a];
    for (let ch = 0; ch < nOutputs; ch++) out[ch] += w * grid[idx * nOutputs + ch];
  }
  return nOutputs === 1 ? out[0] : out;
}

// Compiles a continuous 1D-4D JS function fn(...xs) -> number | number[] into:
//   - a compact WOFF2/WOFF/TTF multilinear gvar LUT font (via buildGridLutGvarFont), and
//   - a 0-frame, 0-animation, 0-keyframe CSS + HTML snippet using BOARD.md rule 13 position-area: center readback.
export function buildMathLutCss({
  name = 'mathlut',
  family,
  fn,
  dims,
  domains,
  warps,
  inputs,
  outputs = ['--out'],
  upm = 1024,
  scale = 10000,
  base = 16,
  quantBudget = 0,
  mode = 'auto',
  readback = 'anchor',
  singleElement = false,
  format = 'woff2',
  fontUrl,
  selector = `.${name}`,
} = {}) {
  if (!isIdent(name)) throw new RangeError(`punchcut: buildMathLutCss name (${name}) must be a CSS identifier`);
  if (mode !== 'auto' && mode !== 'avar' && mode !== 'gvar') {
    throw new RangeError(`punchcut: buildMathLutCss mode (${mode}) must be 'auto', 'avar', or 'gvar'`);
  }
  if (readback !== 'anchor' && readback !== 'ch') {
    throw new RangeError(`punchcut: buildMathLutCss readback (${readback}) must be 'anchor' or 'ch'`);
  }
  if (fontUrl != null && (typeof fontUrl !== 'string' || !fontUrl.trim())) {
    throw new RangeError('punchcut: buildMathLutCss fontUrl must be a non-empty string');
  }
  if (typeof fn !== 'function') throw new TypeError('punchcut: buildMathLutCss requires a fn(...coords) callback');
  if (!Array.isArray(dims) || dims.length < 1 || dims.length > 4 || dims.some((n) => !Number.isInteger(n) || n < 2)) {
    throw new RangeError(`punchcut: buildMathLutCss dims must be 1..4 integers >= 2 (got ${JSON.stringify(dims)})`);
  }
  const d = dims.length;
  const doms = domains ?? Array.from({ length: d }, () => [0, 1]);
  if (!Array.isArray(doms) || doms.length !== d || doms.some((r) => !Array.isArray(r) || r.length !== 2 || !(r[1] > r[0]))) {
    throw new RangeError('punchcut: buildMathLutCss domains must be [min, max] pairs with max > min for each axis');
  }
  const warpList = warps ? Array.from({ length: d }, (_, a) => warps[a] ?? null) : Array(d).fill(null);
  if (warps && (!Array.isArray(warps) || warps.length !== d)) {
    throw new RangeError('punchcut: buildMathLutCss warps must be an array of length dims.length (null or { fn, css, inv? })');
  }
  const wDoms = doms.map(([lo, hi], a) => {
    const w = warpList[a];
    if (!w) return [lo, hi];
    if (typeof w.fn !== 'function' || typeof w.css !== 'function') {
      throw new TypeError(`punchcut: buildMathLutCss warps[${a}] must have fn(x) and css(expr) functions`);
    }
    const wLo = w.fn(lo), wHi = w.fn(hi);
    if (!Number.isFinite(wLo) || !Number.isFinite(wHi) || !(wHi > wLo)) {
      throw new RangeError(`punchcut: buildMathLutCss warps[${a}] must be strictly increasing over [${lo}, ${hi}]`);
    }
    return [wLo, wHi];
  });
  const inProps = inputs ?? Array.from({ length: d }, (_, a) => `--${name}-x${a}`);
  const outProps = Array.isArray(outputs) ? outputs : [outputs];
  if (inProps.length !== d || inProps.some((p) => !isVar(p))) {
    throw new RangeError('punchcut: buildMathLutCss inputs must be d custom property names (--...)');
  }
  if (!outProps.length || outProps.some((p) => !isVar(p))) {
    throw new RangeError('punchcut: buildMathLutCss outputs must be custom property names (--...)');
  }
  const nOut = outProps.length;

  // Sample fn across the regular grid and find per-output [min, max] bounds so every advance fits signed int16 gvar cleanly.
  const totalPts = dims.reduce((a, b) => a * b, 1);
  const rawGrid = new Float64Array(totalPts * nOut);
  const outMin = new Array(nOut).fill(Infinity);
  const outMax = new Array(nOut).fill(-Infinity);
  const coords = new Array(d).fill(0);
  const xs = new Array(d);

  const walk = (axis, flatIdx) => {
    if (axis === d) {
      for (let a = 0; a < d; a++) {
        const w = warpList[a];
        if (w) {
          const [wLo, wHi] = wDoms[a];
          const t = wLo + (wHi - wLo) * (coords[a] / (dims[a] - 1));
          xs[a] = w.inv ? w.inv(t) : invertMonotone(w.fn, doms[a][0], doms[a][1], t);
        } else {
          const [lo, hi] = doms[a];
          xs[a] = lo + (hi - lo) * (coords[a] / (dims[a] - 1));
        }
      }
      const res = fn(...xs);
      const vals = nOut === 1 ? [Array.isArray(res) ? res[0] : res] : res;
      for (let ch = 0; ch < nOut; ch++) {
        const v = Number(vals[ch]);
        if (!Number.isFinite(v)) throw new RangeError(`punchcut: buildMathLutCss fn returned non-finite ${v} at [${xs}]`);
        rawGrid[flatIdx * nOut + ch] = v;
        if (v < outMin[ch]) outMin[ch] = v;
        if (v > outMax[ch]) outMax[ch] = v;
      }
      return;
    }
    for (let j = 0; j < dims[axis]; j++) {
      coords[axis] = j;
      walk(axis + 1, flatIdx * dims[axis] + j);
    }
  };
  walk(0, 0);

  // Normalize each output channel into [0, scale] FUnits (clamped <= 28000 so base + delta stays well inside uint16/int16).
  const effScale = Math.min(28000, Math.max(100, Math.round(scale)));
  const span = outMin.map((lo, ch) => (outMax[ch] > lo ? outMax[ch] - lo : 1));
  const normGrid = new Float64Array(totalPts * nOut);
  for (let i = 0; i < totalPts; i++) {
    for (let ch = 0; ch < nOut; ch++) {
      normGrid[i * nOut + ch] = (rawGrid[i * nOut + ch] - outMin[ch]) / span[ch];
    }
  }

  // Detect 1D single-output monotonicity: monotone 1D curves compile directly to a 1-glyph avar v1 + HVAR font
  // (0 GSUB, 0 gvar, 0 font-feature-settings, 1 CSS axis property instead of 3, ~2x smaller WOFF2).
  let isInc = false, isDec = false;
  if (d === 1 && nOut === 1 && outMax[0] > outMin[0] && dims[0] <= 16385) {
    isInc = normGrid[0] <= 1e-12 && normGrid[totalPts - 1] >= 1 - 1e-12;
    isDec = normGrid[0] >= 1 - 1e-12 && normGrid[totalPts - 1] <= 1e-12;
    for (let i = 1; i < totalPts && (isInc || isDec); i++) {
      if (isInc && normGrid[i] < normGrid[i - 1] - 1e-12) isInc = false;
      if (isDec && normGrid[i] > normGrid[i - 1] + 1e-12) isDec = false;
    }
  }
  if (mode === 'avar' && !(isInc || isDec)) {
    throw new RangeError('punchcut: buildMathLutCss mode="avar" requires a 1D single-output monotone non-constant function');
  }
  const useAvar = d === 1 && nOut === 1 && (mode === 'avar' || (mode === 'auto' && (isInc || isDec)));
  if (readback === 'ch' && !useAvar) {
    throw new RangeError('punchcut: buildMathLutCss readback="ch" requires a 1D single-output monotone avar curve');
  }
  const useCh = readback === 'ch';

  const fontFamily = family ?? `PunchcutMath_${name}`;
  const axisTags = Array.from({ length: d }, (_, a) => `M${String(a).padStart(3, '0')}`);
  const chars = Array.from({ length: nOut }, (_, ch) => ({ cp: 65 + ch, ch }));
  const cp = useCh ? 0x30 : 65;
  const font = useAvar
    ? buildDualSignAvarFont({
        family: fontFamily,
        axes: [{
          tag: axisTags[0],
          min: 0,
          def: 0,
          max: 1000,
          map: [
            [-1, -1],
            ...Array.from({ length: dims[0] }, (_, i) => [
              i / (dims[0] - 1),
              Math.max(0, Math.min(1, isDec ? 1 - normGrid[i] : normGrid[i])),
            ]),
          ],
        }],
        regions: [[[0, 16384, 16384]]],
        items: [[0], [effScale]],
        advances: [useCh ? upm : 0, base],
        segments: [[cp, cp, 1 - cp]],
        upm,
        format,
      })
    : buildGridLutGvarFont({
        family: fontFamily,
        dims,
        axisTags,
        grid: normGrid,
        nOutputs: nOut,
        scale: effScale,
        base,
        upm,
        chars,
        quantBudget,
        format,
      });

  // Build 0-frame position-area: center CSS (BOARD.md rule 13: chained ::before -> reader nesting keeps every anchor inside its reader's CB).
  const cells = dims.map((n) => n - 1);
  const split = d === 1 ? 1 : Math.ceil(d / 2);
  const P = `--${name}`;
  const propRules = [
    ...inProps.map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`),
    ...(useAvar
      ? [`@property ${P}-f0 { syntax: '<number>'; inherits: true; initial-value: 0; }`]
      : Array.from({ length: d }, (_, a) => `@property ${P}-u${a} { syntax: '<number>'; inherits: true; initial-value: 0; }\n@property ${P}-i${a} { syntax: '<integer>'; inherits: true; initial-value: 0; }\n@property ${P}-f${a} { syntax: '<number>'; inherits: true; initial-value: 0; }`)),
    ...outProps.map((p) => `@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`),
    ...Array.from({ length: Math.max(0, nOut - 1) }, (_, ch) => `@property ${P}-w${ch} { syntax: '<number>'; inherits: true; initial-value: 0; }`),
  ];

  const coordDecls = [];
  if (useAvar) {
    const [wLo, wHi] = wDoms[0];
    const inv = 1000 / (wHi - wLo);
    const w = warpList[0];
    const rawIn = w ? w.css(`var(${inProps[0]})`) : `var(${inProps[0]})`;
    const shift = wLo === 0 ? rawIn : wLo < 0 ? `(${rawIn} + ${fmt(-wLo)})` : `(${rawIn} - ${fmt(wLo)})`;
    coordDecls.push(`${P}-f0: clamp(0, ${shift} * ${fmt(inv)}, 1000);`);
  } else {
    for (let a = 0; a < d; a++) {
      const [wLo, wHi] = wDoms[a];
      const inv = cells[a] / (wHi - wLo);
      const w = warpList[a];
      const rawIn = w ? w.css(`var(${inProps[a]})`) : `var(${inProps[a]})`;
      const shift = wLo === 0 ? rawIn : wLo < 0 ? `(${rawIn} + ${fmt(-wLo)})` : `(${rawIn} - ${fmt(wLo)})`;
      coordDecls.push(
        `${P}-u${a}: clamp(0, ${shift} * ${fmt(inv)}, ${cells[a]});`,
        `${P}-i${a}: min(${cells[a] - 1}, round(down, var(${P}-u${a}), 1));`,
        `${P}-f${a}: calc((var(${P}-u${a}) - var(${P}-i${a})) * 1000);`,
      );
    }
  }

  const horner = (lo, hi) => {
    let expr = `var(${P}-i${lo})`;
    for (let a = lo + 1; a < hi; a++) expr = `(${expr}) * ${cells[a]} + var(${P}-i${a})`;
    return expr;
  };
  const featPart = useAvar
    ? ''
    : ` font-feature-settings: ${d === 1 ? `"cv01" calc(var(${P}-i0) + 1)` : `"cv01" calc(${horner(0, split)} + 1), "cv02" calc(${horner(split, d)} + 1)`};`;
  const varDecls = axisTags.map((t, a) => `"${t}" var(${P}-f${a})`).join(', ');

  const ancNames = Array.from({ length: nOut }, (_, ch) => `${P}-a${ch}`);
  const probeBase = `display: block; width: max-content; height: 0; overflow: clip; visibility: hidden; pointer-events: none; writing-mode: horizontal-tb; direction: ltr; white-space: pre; font: ${upm}px/1 '${fontFamily}'; letter-spacing: 0; word-spacing: 0; font-synthesis: none;${featPart} font-variation-settings: ${varDecls};`;
  // Separate container-type: inline-size onto a width: 100% child (.cq) so WebKit commits layout before evaluating 100cqw synchronously on call 0.
  // Use width: anchor-size(width) so narrow/grid containing blocks (e.g. 40px tiles) never clamp Firefox's position-area IMCB below the glyph advance.
  const readerBase = (anc) => `position: absolute; position-anchor: ${anc}; position-area: center; position-visibility: always; justify-self: start; align-self: start; width: 100%; width: anchor-size(width);`;

  const rules = [];
  if (useCh) {
    const scaleExpr = `((1ch / 1em * ${upm}) - ${base}) * ${fmt(span[0] / effScale)}`;
    const outExpr = isDec
      ? `${fmt(outMax[0])} - ${scaleExpr}`
      : (outMin[0] === 0 ? scaleExpr : `${fmt(outMin[0])} + ${scaleExpr}`);
    const outDecl = `${outProps[0]}: calc(${outExpr});`;
    if (singleElement) {
      rules.push(
        `${selector} { font-family: '${fontFamily}'; font-weight: 400; font-synthesis: none; ${coordDecls.join(' ')} font-variation-settings: ${varDecls}; }`,
        sameElementFontReadCss({ selector, keyframeName: `pc-se-${name}`, decls: outDecl }),
      );
    } else {
      rules.push(
        `${selector} { font-family: '${fontFamily}'; font-weight: 400; font-synthesis: none; ${coordDecls.join(' ')} font-variation-settings: ${varDecls}; }`,
        `${selector} > * { font-weight: 400; font-synthesis: none; ${outDecl} }`,
      );
    }
  } else {
    rules.push(
      `${selector} { position: relative; overflow: clip; anchor-scope: ${ancNames.join(', ')}; ${coordDecls.join(' ')} }`,
      `${selector} .${name}-p { ${probeBase} font-style: normal; }`,
      `${selector} .${name}-cq { width: 100%; container-type: inline-size; }`,
    );
    for (let ch = 0; ch < nOut; ch++) {
      rules.push(`${selector} .${name}-p${ch} { anchor-name: ${ancNames[ch]}; }`);
      const readDecls = ch > 0 ? `${P}-w${ch - 1}: round(100cqw / 1px); ` : '';
      rules.push(`${selector} .${name}-r${ch} { ${readerBase(ancNames[ch])} ${readDecls}}`);
    }
    const finalDecls = outProps.map((p, ch) => {
      const wExpr = ch === nOut - 1 ? 'round(100cqw / 1px)' : `var(${P}-w${ch})`;
      const scaleExpr = `((${wExpr}) - ${base}) * ${fmt(span[ch] / effScale)}`;
      if (useAvar && isDec) {
        return `${p}: calc(${fmt(outMax[ch])} - ${scaleExpr});`;
      }
      return `${p}: calc(${outMin[ch] === 0 ? scaleExpr : `${fmt(outMin[ch])} + ${scaleExpr}`});`;
    });
    rules.push(`${selector} .${name}-out { ${finalDecls.join(' ')} }`);
  }

  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const fontFaceCss = fontUrl
    ? `@font-face { font-family: '${fontFamily}'; src: url('${fontUrl}') format('${fmtCss}'); font-display: block; }`
    : font.fontFaceCss.includes('font-display')
      ? font.fontFaceCss
      : font.fontFaceCss.replace(/\}$/, 'font-display: block; }');
  const openHtml = useCh
    ? (singleElement ? `<div class="${name}">` : `<div class="${name}"><div class="${name}-out">`)
    : `<div class="${name}">`
      + Array.from({ length: nOut }, (_, ch) => `<i class="${name}-p ${name}-p${ch}" aria-hidden="true">${String.fromCharCode(65 + ch)}</i><div class="${name}-r${ch}"><div class="${name}-cq">`).join('')
      + `<div class="${name}-out">`;
  const closeHtml = useCh ? (singleElement ? '</div>' : '</div></div>') : '</div>'.repeat(nOut * 2 + 2);
  const css = [fontFaceCss, ...propRules, ...rules].join('\n');

  return {
    name,
    family: fontFamily,
    mode: useAvar ? 'avar' : 'gvar',
    readback: useCh ? 'ch' : 'anchor',
    singleElement: Boolean(useCh && singleElement),
    dims,
    domains: doms,
    inputs: inProps,
    outputs: outProps,
    outMin,
    outMax,
    scale: effScale,
    base,
    upm,
    font,
    fontFaceCss,
    css,
    openHtml,
    closeHtml,
    wrap: (inner = '') => `${openHtml}${inner}${closeHtml}`,
    evaluate: (...args) => evalMathLutGrid({
      dims,
      domains: wDoms,
      grid: rawGrid,
      nOutputs: nOut,
      inputs: args.map((x, a) => (warpList[a] ? warpList[a].fn(Math.max(doms[a][0], Math.min(doms[a][1], x))) : x)),
    }),
  };
}

// Compiles multiple 1D monotone curves (up to 2 per axis: +half and -half) into ONE single 1-glyph ('0', U+0030)
// dual-sign avar v1 + HVAR WOFF2 font with 0-CQ, 0-anchor, 1-child `1ch / 1em * 1000` CSS readback at any font-size.
export function buildDualSignAvarCss({
  family = 'PunchcutDualAvar',
  curves,
  upm = 1000,
  scale = 12000,
  base = 100,
  singleElement = false,
  format = 'woff2',
  fontUrl,
} = {}) {
  if (!Array.isArray(curves) || !curves.length) {
    throw new RangeError('punchcut: buildDualSignAvarCss requires a non-empty curves array');
  }
  const effScale = Math.min(28000, Math.max(100, Math.round(scale)));
  const nAxes = Math.ceil(curves.length / 2);
  const axisTags = Array.from({ length: nAxes }, (_, a) => `D${String(a).padStart(3, '0')}`);

  const meta = curves.map((c, idx) => {
    const name = c.name ?? `avar${idx}`;
    if (!isIdent(name)) throw new RangeError(`punchcut: buildDualSignAvarCss curve name (${name}) must be a CSS identifier`);
    const knots = c.knots ?? 65;
    const [lo, hi] = c.domain ?? [0, 1];
    const warp = c.warp ?? null;
    const wLo = warp ? warp.fn(lo) : lo;
    const wHi = warp ? warp.fn(hi) : hi;
    const rawGrid = new Float64Array(knots);
    let outMin = Infinity, outMax = -Infinity;
    for (let i = 0; i < knots; i++) {
      const t = wLo + (wHi - wLo) * (i / (knots - 1));
      const x = warp ? (warp.inv ? warp.inv(t) : invertMonotone(warp.fn, lo, hi, t)) : t;
      const v = Number(c.fn(x));
      if (!Number.isFinite(v)) throw new RangeError(`punchcut: buildDualSignAvarCss ${name} returned non-finite ${v} at ${x}`);
      rawGrid[i] = v;
      if (v < outMin) outMin = v;
      if (v > outMax) outMax = v;
    }
    const span = outMax > outMin ? outMax - outMin : 1;
    const norm = Array.from(rawGrid, (v) => (v - outMin) / span);
    const isInc = norm[0] <= 1e-12 && norm[knots - 1] >= 1 - 1e-12 && norm.every((v, i) => i === 0 || v >= norm[i - 1] - 1e-12);
    const isDec = norm[0] >= 1 - 1e-12 && norm[knots - 1] <= 1e-12 && norm.every((v, i) => i === 0 || v <= norm[i - 1] + 1e-12);
    if (!isInc && !isDec) throw new RangeError(`punchcut: buildDualSignAvarCss ${name} must be monotone`);
    const stops = Array.from({ length: knots }, (_, i) => [
      i / (knots - 1),
      Math.max(0, Math.min(1, isDec ? 1 - norm[i] : norm[i])),
    ]);
    return {
      name,
      selector: c.selector ?? `.${name}`,
      input: c.input ?? `--${name}-x`,
      output: c.output ?? `--${name}-y`,
      domain: [lo, hi],
      wDom: [wLo, wHi],
      warp,
      knots,
      rawGrid,
      outMin,
      outMax,
      span,
      isDec,
      stops,
      axisIdx: Math.floor(idx / 2),
      sign: idx % 2 === 0 ? 1 : -1,
    };
  });

  const axes = Array.from({ length: nAxes }, (_, a) => {
    const posCurve = meta.find((m) => m.axisIdx === a && m.sign === 1);
    const negCurve = meta.find((m) => m.axisIdx === a && m.sign === -1);
    const negStops = negCurve
      ? negCurve.stops.slice(1).map(([x, y]) => [-x, -y]).reverse()
      : [[-1, -1]];
    const posStops = posCurve.stops.slice(1);
    return { tag: axisTags[a], min: -1000, def: 0, max: 1000, map: [...negStops, [0, 0], ...posStops] };
  });

  const full = [-16384, 0, 16384], posR = [0, 16384, 16384], negR = [-16384, -16384, 0];
  const regions = meta.map((m) =>
    Array.from({ length: nAxes }, (_, a) => (a === m.axisIdx ? (m.sign > 0 ? posR : negR) : full)),
  );
  const items = [
    Array(meta.length).fill(0),
    Array(meta.length).fill(effScale),
  ];

  const font = buildDualSignAvarFont({
    family,
    axes,
    regions,
    items,
    advances: [upm, base],
    segments: [[0x30, 0x30, 1 - 0x30]], // '0' for 1ch / 1em readback
    upm,
    format,
  });

  const seenProps = new Set();
  const propRules = [];
  const addProp = (name) => {
    if (seenProps.has(name)) return;
    seenProps.add(name);
    propRules.push(`@property ${name} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  };
  const rules = [];

  for (const m of meta) {
    addProp(m.input);
    addProp(`--${m.name}-f0`);
    addProp(m.output);
    const [wLo, wHi] = m.wDom;
    const inv = 1000 / (wHi - wLo);
    const rawIn = m.warp ? m.warp.css(`var(${m.input})`) : `var(${m.input})`;
    const shift = wLo === 0 ? rawIn : wLo < 0 ? `(${rawIn} + ${fmt(-wLo)})` : `(${rawIn} - ${fmt(wLo)})`;
    const fDecl = m.sign > 0
      ? `--${m.name}-f0: clamp(0, ${shift} * ${fmt(inv)}, 1000);`
      : `--${m.name}-f0: clamp(-1000, -1 * (${shift} * ${fmt(inv)}), 0);`;
    const fvs = axisTags.map((t, a) => `"${t}" ${a === m.axisIdx ? `var(--${m.name}-f0)` : '0'}`).join(', ');
    const scaleExpr = `((1ch / 1em * ${upm}) - ${base}) * ${fmt(m.span / effScale)}`;
    const outExpr = m.isDec
      ? `${fmt(m.outMax)} - ${scaleExpr}`
      : (m.outMin === 0 ? scaleExpr : `${fmt(m.outMin)} + ${scaleExpr}`);
    const outDecl = `${m.output}: calc(${outExpr});`;
    if (singleElement) {
      rules.push(
        `${m.selector} { font-family: '${family}'; font-weight: 400; font-synthesis: none; ${fDecl} font-variation-settings: ${fvs}; }`,
        sameElementFontReadCss({ selector: m.selector, keyframeName: `pc-se-${m.name}`, decls: outDecl }),
      );
    } else {
      rules.push(
        `${m.selector} { font-family: '${family}'; font-weight: 400; font-synthesis: none; ${fDecl} font-variation-settings: ${fvs}; }`,
        `${m.selector} > * { font-weight: 400; font-synthesis: none; ${outDecl} }`,
      );
    }
  }

  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const fontFaceCss = fontUrl
    ? `@font-face { font-family: '${family}'; src: url('${fontUrl}') format('${fmtCss}'); font-display: block; }`
    : font.fontFaceCss.includes('font-display')
      ? font.fontFaceCss
      : font.fontFaceCss.replace(/\}$/, 'font-display: block; }');
  const css = [fontFaceCss, ...propRules, ...rules].join('\n');

  const evaluateMap = Object.fromEntries(meta.map((m) => [
    m.name,
    (x) => evalMathLutGrid({
      dims: [m.knots],
      domains: [m.wDom],
      grid: m.rawGrid,
      nOutputs: 1,
      inputs: [m.warp ? m.warp.fn(Math.max(m.domain[0], Math.min(m.domain[1], x))) : x],
    }),
  ]));

  return { family, font, fontFaceCss, css, curves: meta, evaluate: evaluateMap };
}

// Compiles a 1- or 2-output 2-layer saturating-ReLU neural network (shared avar v2 hidden layer + shared-tuple gvar
// with int8 delta packing and optional tuple pruning) with 0-CQ `1ch / 1em` ('0') and `1ic / 1em` ('水') CSS readback.
// Optional `vec4: { emIn, lhIn, emOut, lhOut, offset, scalePx, maxFontSizePx }` adds 2 live `1em`/`1lh` pass-through channels!
export function buildAvar2VecCss({
  name = 'avar2vec',
  family,
  inputs,
  outputs = ['--out0', '--out1'],
  domains,
  warps,
  W1,
  b1 = null,
  W2,
  W2Neg = null,
  outOffset = 0,
  outScale = 1,
  base = 100,
  upm = 1000,
  packInt8 = true,
  minWeight = 0,
  pruneRmse = 0,
  singleElement = false,
  vec4 = null,
  format = 'woff2',
  fontUrl,
  selector = `.${name}`,
} = {}) {
  if (!isIdent(name)) throw new RangeError(`punchcut: buildAvar2VecCss name (${name}) must be a CSS identifier`);
  const outProps = Array.isArray(outputs) ? outputs : [outputs];
  if (outProps.length < 1 || outProps.length > 2 || outProps.some((p) => !isVar(p))) {
    throw new RangeError('punchcut: buildAvar2VecCss outputs must be 1 or 2 custom property names (--...)');
  }
  const nOut = outProps.length;
  const nIn = W1[0].length;
  const doms = domains ?? Array.from({ length: nIn }, () => [0, 1]);
  const warpList = warps ? Array.from({ length: nIn }, (_, a) => warps[a] ?? null) : Array(nIn).fill(null);
  const wDoms = doms.map(([lo, hi], a) => (warpList[a] ? [warpList[a].fn(lo), warpList[a].fn(hi)] : [lo, hi]));
  const inProps = inputs ?? Array.from({ length: nIn }, (_, a) => `--${name}-x${a}`);
  const bases = Array.isArray(base) ? base : Array(nOut).fill(base);
  const offsets = Array.isArray(outOffset) ? outOffset : Array(nOut).fill(outOffset);
  const scales = Array.isArray(outScale) ? outScale : Array(nOut).fill(outScale);
  const fontFamily = family ?? `PunchcutVec_${name}`;
  const codepoints = nOut === 1 ? [0x30] : [0x30, 0x6c34];
  const font = buildAvar2VecFont({
    family: fontFamily,
    W1,
    b1,
    W2: Array.isArray(W2[0]) ? W2 : [W2],
    W2Neg: W2Neg ? (Array.isArray(W2Neg[0]) ? W2Neg : [W2Neg]) : null,
    base: bases,
    upm,
    codepoints,
    packInt8,
    minWeight,
    pruneRmse,
    format,
  });

  const P = `--${name}`;
  const propSet = new Set();
  const propRules = [];
  const addNumProp = (p) => {
    if (propSet.has(p)) return;
    propSet.add(p);
    propRules.push(`@property ${p} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  };
  for (const p of inProps) addNumProp(p);
  for (let a = 0; a < nIn; a++) addNumProp(`${P}-x${a}`);
  for (const p of outProps) addNumProp(p);

  const coordDecls = [];
  for (let a = 0; a < nIn; a++) {
    const [wLo, wHi] = wDoms[a];
    const inv = 1000 / (wHi - wLo);
    const w = warpList[a];
    const rawIn = w ? w.css(`var(${inProps[a]})`) : `var(${inProps[a]})`;
    const shift = wLo === 0 ? rawIn : wLo < 0 ? `(${rawIn} + ${fmt(-wLo)})` : `(${rawIn} - ${fmt(wLo)})`;
    coordDecls.push(`${P}-x${a}: clamp(0, ${shift} * ${fmt(inv)}, 1000);`);
  }
  const fvsParts = Array.from({ length: nIn }, (_, a) => `"X${String(a).padStart(3, '0')}" var(${P}-x${a})`);
  if (font.hasBias) fvsParts.push('"B000" 1000');

  const units = ['1ch / 1em', '1ic / 1em'];
  const outDecls = outProps.map((prop, o) => {
    const scaleExpr = `((${units[o]} * ${upm}) - ${bases[o]}) * ${fmt(scales[o])}`;
    const outExpr = offsets[o] === 0 ? scaleExpr : `${fmt(offsets[o])} + ${scaleExpr}`;
    return `${prop}: calc(${outExpr});`;
  });

  let parentExtra = '';
  if (vec4) {
    const emIn = vec4.emIn ?? `${P}-em-in`;
    const lhIn = vec4.lhIn ?? `${P}-lh-in`;
    const emOut = vec4.emOut ?? `${P}-em-out`;
    const lhOut = vec4.lhOut ?? `${P}-lh-out`;
    const vOff = vec4.offset ?? 50;
    const vScale = vec4.scalePx ?? 4;
    const maxFs = vec4.maxFontSizePx ?? 2000;
    addNumProp(emIn);
    addNumProp(lhIn);
    addNumProp(emOut);
    addNumProp(lhOut);
    parentExtra = ` font-size: clamp(4px, calc((var(${emIn}) + ${fmt(vOff)}) * ${fmt(vScale)}px), ${fmt(maxFs)}px); line-height: clamp(4px, calc((var(${lhIn}) + ${fmt(vOff)}) * ${fmt(vScale)}px), ${fmt(maxFs)}px);`;
    outDecls.push(
      `${emOut}: calc(1em / ${fmt(vScale)}px - ${fmt(vOff)});`,
      `${lhOut}: calc(1lh / ${fmt(vScale)}px - ${fmt(vOff)});`,
    );
  }

  const useSingle = Boolean(singleElement && !vec4);
  const outDeclStr = outDecls.join(' ');
  const rules = useSingle
    ? [
      `${selector} { font-family: '${fontFamily}'; font-weight: 400; font-synthesis: none; ${coordDecls.join(' ')} font-variation-settings: ${fvsParts.join(', ')}; }`,
      sameElementFontReadCss({ selector, keyframeName: `pc-se-${name}`, decls: outDeclStr }),
    ]
    : [
      `${selector} { font-family: '${fontFamily}'; font-weight: 400; font-synthesis: none;${parentExtra} ${coordDecls.join(' ')} font-variation-settings: ${fvsParts.join(', ')}; }`,
      `${selector} > * { font-weight: 400; font-synthesis: none; ${outDeclStr} }`,
    ];
  const fmtCss = format === 'woff2' ? 'woff2' : format === 'woff' ? 'woff' : 'truetype';
  const fontFaceCss = fontUrl
    ? `@font-face { font-family: '${fontFamily}'; src: url('${fontUrl}') format('${fmtCss}'); font-display: block; }`
    : font.fontFaceCss;
  const css = [fontFaceCss, ...propRules, ...rules].join('\n');

  const evaluate = (...xs) => evalAvar2Vec({
    W1: font.W1,
    b1: font.b1,
    W2: font.W2,
    W2Neg: font.W2Neg,
    base: bases,
    outOffset: offsets,
    outScale: scales,
    domains: doms,
    warps: warpList,
  }, ...xs);

  return { name, family: fontFamily, outputs: outProps, font, fontFaceCss, css, evaluate };
}

// Compiles a 2-layer saturating-ReLU neural network (avar v2 + gvar, 1 glyph '0') with 0-CQ `1ch / 1em` CSS readback.
export function buildAvar2MlpCss({
  name = 'avar2mlp',
  family,
  inputs,
  output = '--out',
  domains,
  warps,
  W1,
  b1 = null,
  W2,
  W2Neg = null,
  outOffset = 0,
  outScale = 1,
  base = 100,
  upm = 1000,
  packInt8 = true,
  minWeight = 0,
  pruneRmse = 0,
  singleElement = false,
  format = 'woff2',
  fontUrl,
  selector = `.${name}`,
} = {}) {
  if (!isIdent(name)) throw new RangeError(`punchcut: buildAvar2MlpCss name (${name}) must be a CSS identifier`);
  const vec = buildAvar2VecCss({
    name,
    family: family ?? `PunchcutMlp_${name}`,
    inputs,
    outputs: [output],
    domains,
    warps,
    W1,
    b1,
    W2: [W2],
    W2Neg: W2Neg ? [W2Neg] : null,
    outOffset: [outOffset],
    outScale: [outScale],
    base: [base],
    upm,
    packInt8,
    minWeight,
    pruneRmse,
    singleElement,
    format,
    fontUrl,
    selector,
  });
  return {
    name: vec.name,
    family: vec.family,
    font: vec.font,
    fontFaceCss: vec.fontFaceCss,
    css: vec.css,
    evaluate: (...xs) => vec.evaluate(...xs)[0],
  };
}

function solveLinearSystem(A, rhs) {
  const n = rhs.length;
  const M = A.map((row, i) => Float64Array.from([...row, rhs[i]]));
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    [M[col], M[piv]] = [M[piv], M[col]];
    const d = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

function candidateHyperplanePool(d) {
  const dirs = [];
  for (let a = 0; a < d; a++) {
    const v = Array(d).fill(0); v[a] = 1; dirs.push(v);
  }
  const ratios = d <= 2 ? [1, 0.75, 0.5, 0.25] : [1, 0.5];
  for (let a = 0; a < d; a++) {
    for (let b = a + 1; b < d; b++) {
      for (const r of ratios) {
        for (const s of [1, -1]) {
          const v1 = Array(d).fill(0); v1[a] = 1; v1[b] = s * r; dirs.push(v1);
          if (r < 1) { const v2 = Array(d).fill(0); v2[a] = s * r; v2[b] = 1; dirs.push(v2); }
        }
      }
    }
  }
  const fracs = d === 1
    ? [0.06, 0.12, 0.2, 0.28, 0.36, 0.44, 0.5, 0.56, 0.64, 0.72, 0.8, 0.88, 0.94]
    : d === 2
      ? [0.08, 0.18, 0.28, 0.38, 0.5, 0.62, 0.72, 0.82, 0.92]
      : [0.15, 0.32, 0.5, 0.68, 0.85];
  const pool = [];
  for (const dir of dirs) {
    let mn = 0, mx = 0;
    for (const c of dir) { if (c > 0) mx += c; else mn += c; }
    for (const f of fracs) {
      const th = mn + f * (mx - mn);
      if (Math.abs(th) <= 1.95) pool.push({ w: dir, b: -th });
    }
  }
  return pool;
}

// Deterministic 2-column Orthogonal Matching Pursuit over candidate hyperplanes: picks the `hidden` hinges
// whose [ReLU+, ReLU-] pair maximizes residual reduction for any smooth 1D-4D target function.
function selectHyperplaneBasis(samples, d, hidden) {
  const pool = candidateHyperplanePool(d);
  const N = samples.length;
  const P = pool.length;
  const resid = Float64Array.from(samples, (s) => s.y);
  // Maintain orthogonalized candidate pairs [p, n] incrementally as new basis vectors enter Q.
  const candP = new Array(P);
  const candN = new Array(P);
  for (let c = 0; c < P; c++) {
    const { w, b } = pool[c];
    const p = new Float64Array(N), n = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      let h = b;
      const t = samples[i].t;
      for (let j = 0; j < d; j++) h += w[j] * t[j];
      h = Math.max(-1, Math.min(1, h));
      if (h > 0) p[i] = h;
      else n[i] = -h;
    }
    candP[c] = p;
    candN[c] = n;
  }
  const projectOut = (q) => {
    let dr = 0;
    for (let i = 0; i < N; i++) dr += resid[i] * q[i];
    for (let i = 0; i < N; i++) resid[i] -= dr * q[i];
    for (let c = 0; c < P; c++) {
      const p = candP[c];
      if (!p) continue;
      const n = candN[c];
      let dp = 0, dn = 0;
      for (let i = 0; i < N; i++) { dp += p[i] * q[i]; dn += n[i] * q[i]; }
      for (let i = 0; i < N; i++) { p[i] -= dp * q[i]; n[i] -= dn * q[i]; }
    }
  };
  const invSqrtN = 1 / Math.sqrt(N);
  projectOut(new Float64Array(N).fill(invSqrtN));

  const W1 = [], b1 = [];
  const limit = Math.min(hidden, P);
  for (let step = 0; step < limit; step++) {
    let bestIdx = -1, bestGain = -1;
    for (let c = 0; c < P; c++) {
      const u1 = candP[c];
      if (!u1) continue;
      const u2 = candN[c];
      let n1 = 0, n2 = 0, d12 = 0, r1 = 0, r2 = 0;
      for (let i = 0; i < N; i++) {
        const a = u1[i], b = u2[i], r = resid[i];
        n1 += a * a; n2 += b * b; d12 += a * b; r1 += a * r; r2 += b * r;
      }
      let g = 0;
      if (n1 > 1e-10) {
        g += (r1 * r1) / n1;
        const n2p = n2 - (d12 * d12) / n1;
        if (n2p > 1e-10) {
          const r2p = r2 - (d12 / n1) * r1;
          g += (r2p * r2p) / n2p;
        }
      } else if (n2 > 1e-10) {
        g += (r2 * r2) / n2;
      }
      if (g > bestGain) { bestGain = g; bestIdx = c; }
    }
    if (bestIdx < 0 || bestGain <= 1e-12) break;
    W1.push(pool[bestIdx].w.slice());
    b1.push(pool[bestIdx].b);
    const p = candP[bestIdx], n = candN[bestIdx];
    candP[bestIdx] = null;
    candN[bestIdx] = null;
    let np = 0;
    for (let i = 0; i < N; i++) np += p[i] * p[i];
    if (np > 1e-10) {
      const inv = 1 / Math.sqrt(np);
      const q1 = new Float64Array(N);
      for (let i = 0; i < N; i++) q1[i] = p[i] * inv;
      projectOut(q1);
      let dpn = 0;
      for (let i = 0; i < N; i++) dpn += n[i] * q1[i];
      for (let i = 0; i < N; i++) n[i] -= dpn * q1[i];
    }
    let nn = 0;
    for (let i = 0; i < N; i++) nn += n[i] * n[i];
    if (nn > 1e-10) {
      const inv = 1 / Math.sqrt(nn);
      const q2 = new Float64Array(N);
      for (let i = 0; i < N; i++) q2[i] = n[i] * inv;
      projectOut(q2);
    }
  }
  return { W1, b1 };
}

// Multi-output deterministic 2-column OMP over candidate hyperplanes: picks `hidden` shared hinges maximizing
// variance-normalized residual reduction across all outputs simultaneously.
function selectHyperplaneBasisMulti(samples, d, nOut, hidden) {
  const pool = candidateHyperplanePool(d);
  const N = samples.length;
  const P = pool.length;
  const resids = Array.from({ length: nOut }, (_, o) => Float64Array.from(samples, (s) => s.ys[o]));
  const invVars = resids.map((r) => {
    let mean = 0;
    for (let i = 0; i < N; i++) mean += r[i];
    mean /= N;
    let v = 0;
    for (let i = 0; i < N; i++) { const df = r[i] - mean; v += df * df; }
    return v > 1e-12 ? 1 / v : 1;
  });
  const candP = new Array(P);
  const candN = new Array(P);
  for (let c = 0; c < P; c++) {
    const { w, b } = pool[c];
    const p = new Float64Array(N), n = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      let h = b;
      const t = samples[i].t;
      for (let j = 0; j < d; j++) h += w[j] * t[j];
      h = Math.max(-1, Math.min(1, h));
      if (h > 0) p[i] = h;
      else n[i] = -h;
    }
    candP[c] = p;
    candN[c] = n;
  }
  const projectOut = (q) => {
    for (let o = 0; o < nOut; o++) {
      const r = resids[o];
      let dr = 0;
      for (let i = 0; i < N; i++) dr += r[i] * q[i];
      for (let i = 0; i < N; i++) r[i] -= dr * q[i];
    }
    for (let c = 0; c < P; c++) {
      const p = candP[c];
      if (!p) continue;
      const n = candN[c];
      let dp = 0, dn = 0;
      for (let i = 0; i < N; i++) { dp += p[i] * q[i]; dn += n[i] * q[i]; }
      for (let i = 0; i < N; i++) { p[i] -= dp * q[i]; n[i] -= dn * q[i]; }
    }
  };
  projectOut(new Float64Array(N).fill(1 / Math.sqrt(N)));

  const W1 = [], b1 = [];
  const limit = Math.min(hidden, P);
  for (let step = 0; step < limit; step++) {
    let bestIdx = -1, bestGain = -1;
    for (let c = 0; c < P; c++) {
      const u1 = candP[c];
      if (!u1) continue;
      const u2 = candN[c];
      let n1 = 0, n2 = 0, d12 = 0;
      for (let i = 0; i < N; i++) {
        const a = u1[i], b = u2[i];
        n1 += a * a; n2 += b * b; d12 += a * b;
      }
      const n2p = n1 > 1e-10 ? n2 - (d12 * d12) / n1 : n2;
      let totalG = 0;
      for (let o = 0; o < nOut; o++) {
        const res = resids[o];
        let r1 = 0, r2 = 0;
        for (let i = 0; i < N; i++) { r1 += u1[i] * res[i]; r2 += u2[i] * res[i]; }
        let g = 0;
        if (n1 > 1e-10) {
          g += (r1 * r1) / n1;
          if (n2p > 1e-10) {
            const r2p = r2 - (d12 / n1) * r1;
            g += (r2p * r2p) / n2p;
          }
        } else if (n2 > 1e-10) {
          g += (r2 * r2) / n2;
        }
        totalG += g * invVars[o];
      }
      if (totalG > bestGain) { bestGain = totalG; bestIdx = c; }
    }
    if (bestIdx < 0 || bestGain <= 1e-12) break;
    W1.push(pool[bestIdx].w.slice());
    b1.push(pool[bestIdx].b);
    const p = candP[bestIdx], n = candN[bestIdx];
    candP[bestIdx] = null;
    candN[bestIdx] = null;
    let np = 0;
    for (let i = 0; i < N; i++) np += p[i] * p[i];
    if (np > 1e-10) {
      const inv = 1 / Math.sqrt(np);
      const q1 = new Float64Array(N);
      for (let i = 0; i < N; i++) q1[i] = p[i] * inv;
      projectOut(q1);
      let dpn = 0;
      for (let i = 0; i < N; i++) dpn += n[i] * q1[i];
      for (let i = 0; i < N; i++) n[i] -= dpn * q1[i];
    }
    let nn = 0;
    for (let i = 0; i < N; i++) nn += n[i] * n[i];
    if (nn > 1e-10) {
      const inv = 1 / Math.sqrt(nn);
      const q2 = new Float64Array(N);
      for (let i = 0; i < N; i++) q2[i] = n[i] * inv;
      projectOut(q2);
    }
  }
  return { W1, b1 };
}

// Fits ANY smooth 1D-4D vector JS function fn(...xs) -> [y0, y1] into ONE shared-hidden-layer avar v2 + gvar WOFF2
// outputting simultaneously on '0' (1ch/1em) and '水' (1ic/1em) with int8 delta packing and optional tuple pruning.
export function fitAvar2VecCss({
  name = 'avar2vec',
  family,
  fn,
  domains,
  warps,
  inputs,
  outputs = ['--out0', '--out1'],
  hidden = 16,
  W1: customW1 = null,
  b1: customB1 = null,
  gridPerAxis,
  lambda = 1e-4,
  fScale,
  base,
  upm = 1000,
  packInt8 = true,
  minWeight = 0,
  pruneRmse = 0,
  singleElement = false,
  vec4 = null,
  format = 'woff2',
  fontUrl,
  selector = `.${name}`,
} = {}) {
  if (typeof fn !== 'function') throw new TypeError('punchcut: fitAvar2VecCss requires a fn(...coords) callback');
  if (!Array.isArray(domains) || domains.length < 1 || domains.length > 4) {
    throw new RangeError('punchcut: fitAvar2VecCss domains must be 1..4 [a, b] pairs');
  }
  const outProps = Array.isArray(outputs) ? outputs : [outputs];
  const nOut = outProps.length;
  const d = domains.length;
  const warpList = warps ? Array.from({ length: d }, (_, a) => warps[a] ?? null) : Array(d).fill(null);
  const wDoms = domains.map(([lo, hi], a) => (warpList[a] ? [warpList[a].fn(lo), warpList[a].fn(hi)] : [lo, hi]));

  const perAxis = Array.isArray(gridPerAxis)
    ? gridPerAxis
    : Array(d).fill(gridPerAxis ?? (d === 1 ? 65 : d === 2 ? 21 : d === 3 ? 9 : 5));
  const samples = [];
  const normPt = new Array(d);
  const xs = new Array(d);
  const walk = (axis) => {
    if (axis === d) {
      const res = fn(...xs);
      const vals = nOut === 1 ? [Array.isArray(res) ? res[0] : res] : res;
      const ys = Array.from({ length: nOut }, (_, o) => {
        const v = Number(vals[o]);
        if (!Number.isFinite(v)) throw new RangeError(`punchcut: fitAvar2VecCss fn returned non-finite ${v} at [${xs}]`);
        return v;
      });
      samples.push({ t: normPt.slice(), ys });
      return;
    }
    const n = perAxis[axis];
    const [lo, hi] = domains[axis];
    const [wLo, wHi] = wDoms[axis];
    const w = warpList[axis];
    const loMin = Math.min(lo, hi), hiMax = Math.max(lo, hi);
    for (let i = 0; i < n; i++) {
      const frac = n === 1 ? 0.5 : i / (n - 1);
      normPt[axis] = frac;
      const tv = wLo + frac * (wHi - wLo);
      xs[axis] = w ? (w.inv ? w.inv(tv) : invertMonotone(w.fn, loMin, hiMax, tv)) : tv;
      walk(axis + 1);
    }
  };
  walk(0);

  const basis = customW1
    ? { W1: customW1, b1: customB1 ?? Array(customW1.length).fill(0) }
    : selectHyperplaneBasisMulti(samples, d, nOut, hidden);
  const { W1, b1 } = basis;
  const nHid = W1.length;

  const nFeat = 1 + 2 * nHid;
  const A = Array.from({ length: nFeat }, () => new Float64Array(nFeat));
  const rhss = Array.from({ length: nOut }, () => new Float64Array(nFeat));
  const feat = new Float64Array(nFeat);
  for (const s of samples) {
    feat[0] = 1;
    for (let k = 0; k < nHid; k++) {
      let h = b1[k] ?? 0;
      for (let j = 0; j < d; j++) h += W1[k][j] * s.t[j];
      h = Math.max(-1, Math.min(1, h));
      feat[1 + k] = h > 0 ? h : 0;
      feat[1 + nHid + k] = h < 0 ? -h : 0;
    }
    for (let i = 0; i < nFeat; i++) {
      for (let o = 0; o < nOut; o++) rhss[o][i] += feat[i] * s.ys[o];
      for (let j = i; j < nFeat; j++) A[i][j] += feat[i] * feat[j];
    }
  }
  for (let i = 0; i < nFeat; i++) {
    A[i][i] += lambda;
    for (let j = 0; j < i; j++) A[i][j] = A[j][i];
  }

  const ws = rhss.map((rhs) => solveLinearSystem(A, rhs));
  const fScales = [];
  const bases = [];
  const W2 = [];
  const W2Neg = [];
  const outOffsets = [];
  const outScales = [];
  for (let o = 0; o < nOut; o++) {
    const w = ws[o];
    const rawW2 = w.slice(1);
    const maxAbsW = Math.max(1e-6, ...rawW2.map((v) => Math.abs(v)));
    let minDelta = 0, maxDelta = 0;
    for (const s of samples) {
      let delta = 0;
      for (let k = 0; k < nHid; k++) {
        let h = b1[k] ?? 0;
        for (let j = 0; j < d; j++) h += W1[k][j] * s.t[j];
        h = Math.max(-1, Math.min(1, h));
        if (h > 0) delta += w[1 + k] * h;
        else if (h < 0) delta += w[1 + nHid + k] * (-h);
      }
      if (delta < minDelta) minDelta = delta;
      if (delta > maxDelta) maxDelta = delta;
    }
    const spanDelta = Math.max(1e-6, maxDelta - minDelta);
    const effFS = (Array.isArray(fScale) ? fScale[o] : fScale) ?? Math.min(28000 / maxAbsW, 20000 / spanDelta);
    const effB = (Array.isArray(base) ? base[o] : base) ?? Math.max(200, Math.ceil(-minDelta * effFS) + 400);
    fScales.push(effFS);
    bases.push(effB);
    outOffsets.push(w[0]);
    outScales.push(1 / effFS);
    W2.push(w.slice(1, 1 + nHid).map((v) => Math.round(v * effFS)));
    W2Neg.push(w.slice(1 + nHid).map((v) => Math.round(v * effFS)));
  }

  const pruneRmseFUnits = pruneRmse > 0 ? pruneRmse * Math.min(...fScales) : 0;
  const res = buildAvar2VecCss({
    name,
    family,
    inputs,
    outputs: outProps,
    domains,
    warps,
    W1,
    b1,
    W2,
    W2Neg,
    outOffset: outOffsets,
    outScale: outScales,
    base: bases,
    upm,
    packInt8,
    minWeight,
    pruneRmse: pruneRmseFUnits,
    singleElement,
    vec4,
    format,
    fontUrl,
    selector,
  });

  const maxErrs = new Array(nOut).fill(0);
  const sqSums = new Array(nOut).fill(0);
  const effW1 = res.font.W1;
  const effB1 = res.font.b1;
  const effW2 = res.font.W2;
  const effW2Neg = res.font.W2Neg;
  for (const s of samples) {
    for (let o = 0; o < nOut; o++) {
      let adv = bases[o];
      for (let k = 0; k < effW1.length; k++) {
        let h = effB1 ? effB1[k] ?? 0 : 0;
        for (let j = 0; j < d; j++) h += effW1[k][j] * s.t[j];
        h = Math.max(-1, Math.min(1, h));
        if (h > 0) adv += effW2[o][k] * h;
        else if (h < 0) adv += effW2Neg[o][k] * (-h);
      }
      const err = Math.abs(outOffsets[o] + (adv - bases[o]) * outScales[o] - s.ys[o]);
      if (err > maxErrs[o]) maxErrs[o] = err;
      sqSums[o] += err * err;
    }
  }
  const rmses = sqSums.map((sq) => Math.sqrt(sq / samples.length));
  return {
    ...res,
    trainMaxErr: Math.max(...maxErrs),
    trainRmse: Math.max(...rmses),
    trainMaxErrs: maxErrs,
    trainRmses: rmses,
    W1: effW1,
    b1: effB1,
    W2: effW2,
    W2Neg: effW2Neg,
  };
}

// Fits ANY smooth 1D-4D JS function fn(...xs) -> number into a compact 1-glyph 2-layer avar v2 + gvar neural network
// via deterministic ridge regression over a hyperplane basis, emitting 0-CQ `1ch / 1em` CSS with optional warps & fontUrl.
export function fitAvar2MlpCss({
  name = 'avar2mlp',
  family,
  fn,
  domains,
  warps,
  inputs,
  output = '--out',
  hidden = 16,
  W1: customW1 = null,
  b1: customB1 = null,
  gridPerAxis,
  lambda = 1e-4,
  fScale,
  base,
  upm = 1000,
  packInt8 = true,
  minWeight = 0,
  pruneRmse = 0,
  singleElement = false,
  format = 'woff2',
  fontUrl,
  selector = `.${name}`,
} = {}) {
  if (typeof fn !== 'function') throw new TypeError('punchcut: fitAvar2MlpCss requires a fn(...coords) callback');
  if (!Array.isArray(domains) || domains.length < 1 || domains.length > 4) {
    throw new RangeError('punchcut: fitAvar2MlpCss domains must be 1..4 [a, b] pairs');
  }
  const d = domains.length;
  const warpList = warps ? Array.from({ length: d }, (_, a) => warps[a] ?? null) : Array(d).fill(null);
  const wDoms = domains.map(([lo, hi], a) => (warpList[a] ? [warpList[a].fn(lo), warpList[a].fn(hi)] : [lo, hi]));

  const perAxis = Array.isArray(gridPerAxis)
    ? gridPerAxis
    : Array(d).fill(gridPerAxis ?? (d === 1 ? 65 : d === 2 ? 21 : d === 3 ? 9 : 5));
  const samples = [];
  const normPt = new Array(d);
  const xs = new Array(d);
  const walk = (axis) => {
    if (axis === d) {
      const y = Number(fn(...xs));
      if (!Number.isFinite(y)) throw new RangeError(`punchcut: fitAvar2MlpCss fn returned non-finite ${y} at [${xs}]`);
      samples.push({ t: normPt.slice(), y });
      return;
    }
    const n = perAxis[axis];
    const [lo, hi] = domains[axis];
    const [wLo, wHi] = wDoms[axis];
    const w = warpList[axis];
    const loMin = Math.min(lo, hi), hiMax = Math.max(lo, hi);
    for (let i = 0; i < n; i++) {
      const frac = n === 1 ? 0.5 : i / (n - 1);
      normPt[axis] = frac;
      const tv = wLo + frac * (wHi - wLo);
      xs[axis] = w ? (w.inv ? w.inv(tv) : invertMonotone(w.fn, loMin, hiMax, tv)) : tv;
      walk(axis + 1);
    }
  };
  walk(0);

  const basis = customW1
    ? { W1: customW1, b1: customB1 ?? Array(customW1.length).fill(0) }
    : selectHyperplaneBasis(samples, d, hidden);
  const { W1, b1 } = basis;
  const nHid = W1.length;

  const nFeat = 1 + 2 * nHid;
  const A = Array.from({ length: nFeat }, () => new Float64Array(nFeat));
  const rhs = new Float64Array(nFeat);
  const feat = new Float64Array(nFeat);
  for (const s of samples) {
    feat[0] = 1;
    for (let k = 0; k < nHid; k++) {
      let h = b1[k] ?? 0;
      for (let j = 0; j < d; j++) h += W1[k][j] * s.t[j];
      h = Math.max(-1, Math.min(1, h));
      feat[1 + k] = h > 0 ? h : 0;
      feat[1 + nHid + k] = h < 0 ? -h : 0;
    }
    for (let i = 0; i < nFeat; i++) {
      rhs[i] += feat[i] * s.y;
      for (let j = i; j < nFeat; j++) A[i][j] += feat[i] * feat[j];
    }
  }
  for (let i = 0; i < nFeat; i++) {
    A[i][i] += lambda;
    for (let j = 0; j < i; j++) A[i][j] = A[j][i];
  }
  const w = solveLinearSystem(A, rhs);

  // Pick fScale & base automatically so every W2/W2Neg fits int16 and every sample advance stays comfortably positive.
  const rawW2 = w.slice(1);
  const maxAbsW = Math.max(1e-6, ...rawW2.map((v) => Math.abs(v)));
  let minDelta = 0, maxDelta = 0;
  for (const s of samples) {
    let delta = 0;
    for (let k = 0; k < nHid; k++) {
      let h = b1[k] ?? 0;
      for (let j = 0; j < d; j++) h += W1[k][j] * s.t[j];
      h = Math.max(-1, Math.min(1, h));
      if (h > 0) delta += w[1 + k] * h;
      else if (h < 0) delta += w[1 + nHid + k] * (-h);
    }
    if (delta < minDelta) minDelta = delta;
    if (delta > maxDelta) maxDelta = delta;
  }
  const spanDelta = Math.max(1e-6, maxDelta - minDelta);
  const effFScale = fScale ?? Math.min(28000 / maxAbsW, 20000 / spanDelta);
  const effBase = base ?? Math.max(200, Math.ceil(-minDelta * effFScale) + 400);
  const W2 = w.slice(1, 1 + nHid).map((v) => Math.round(v * effFScale));
  const W2Neg = w.slice(1 + nHid).map((v) => Math.round(v * effFScale));

  const res = buildAvar2MlpCss({
    name,
    family,
    inputs,
    output,
    domains,
    warps,
    W1,
    b1,
    W2,
    W2Neg,
    outOffset: w[0],
    outScale: 1 / effFScale,
    base: effBase,
    upm,
    packInt8,
    minWeight,
    pruneRmse: pruneRmse > 0 ? pruneRmse * effFScale : 0,
    singleElement,
    format,
    fontUrl,
    selector,
  });

  let maxErr = 0, sqSum = 0;
  const effW1 = res.font.W1;
  const effB1 = res.font.b1;
  const effW2 = res.font.W2[0];
  const effW2Neg = res.font.W2Neg[0];
  for (const s of samples) {
    let adv = effBase;
    for (let k = 0; k < effW1.length; k++) {
      let h = effB1 ? effB1[k] ?? 0 : 0;
      for (let j = 0; j < d; j++) h += effW1[k][j] * s.t[j];
      h = Math.max(-1, Math.min(1, h));
      if (h > 0) adv += effW2[k] * h;
      else if (h < 0) adv += effW2Neg[k] * (-h);
    }
    const err = Math.abs(w[0] + (adv - effBase) / effFScale - s.y);
    if (err > maxErr) maxErr = err;
    sqSum += err * err;
  }
  return { ...res, trainMaxErr: maxErr, trainRmse: Math.sqrt(sqSum / samples.length), W1: effW1, b1: effB1, W2: effW2, W2Neg: effW2Neg };
}
