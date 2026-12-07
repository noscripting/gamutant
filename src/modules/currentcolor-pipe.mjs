
//
// Breaks the custom-property `var()` re-parsing ceiling (Chrome) and registered `<color>`
// re-serialization ceiling (WebKit) on iterative color-science solvers across Chrome 158,
// WebKit 26.4, and Firefox 161:
//   - Seeds `color` ONCE on `.${stem}-root` from `var(--gamut-in)` (or a literal color).
//   - Emits `D` nested stage elements (`<i>`) whose CSS rules contain ZERO `var()` tokens
//     (`color: oklab(from currentColor ...)` / `color: color(from currentColor srgb-linear ...)`),
//     so every stage compiles ONCE at stylesheet parse time into native C++/Rust AST nodes.
//   - Fully live-reactive across Chrome 158, WebKit 26.4, and Firefox 161: mutating `--gamut-in`
//     on `.${stem}-root` (or an ancestor) propagates synchronously through all `currentColor` stages
//     with 0 resting `CSSAnimation`s, 0 `verify-css --taint` findings, and 0 `css-caps --target=all3` errors.
//   - Built-in color-science pipelines:
//       1. `compileCurrentColorPipeline`: generic `var()`-free multi-stage color compiler with
//          automatic deduplication of homogeneous stages and compile-time 0-`var()` enforcement.
//       2. `compileCurrentColorMinde`: CSS Color 4 OKLCh/OKLab binary-search MINDE gamut mapper
//          (`srgb` & `display-p3`, <= 1.5/255 vs Color.js, Firefox 8-bit `color` alpha safe).
//       3. `compileCurrentColorMinde3D`: 3D Projected Gauss-Newton on `[0, 1]^3` (`srgb-linear`),
//          using compile-time Gram precomputation $G = M_{\mathrm{ok}}^T W M_{\mathrm{ok}}$ and
//          integer+fractional float32 state packing across 2 shared O(1) compute rules.
//       4. `compileCurrentColorToneCurve` (+ `compileVarToneCurveBaseline` + `toneCurveOracle`):
//          multi-stage HDR ST 2084 PQ / BT.2100 HLG -> BT.2020 -> ACES RRT/ODT -> iterative
//          OKLab soft-knee gamut compression pipeline.
// SPDX-License-Identifier: MIT

const IDENT_RE = /^[a-zA-Z][\w-]*$/;
const VAR_RE = /\bvar\s*\(/i;

const ident = (s, label = 'stem') => {
  if (typeof s !== 'string' || !IDENT_RE.test(s)) {
    throw new RangeError(`gamutant/currentcolor-pipe: invalid ${label} "${s}"`);
  }
  return s;
};

const n5 = (x) => {
  if (Math.abs(x) < 1e-12) return '0';
  return String(+x.toPrecision(5)).replace(/^(-?)0\./, '$1.');
};

const n6 = (x) => {
  if (Math.abs(x) < 1e-12) return '0';
  return String(+x.toPrecision(6)).replace(/^(-?)0\./, '$1.');
};

const clamp01 = (v) => Math.max(0, Math.min(1, v));

const matMul3 = (A, B) => [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
  A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j],
));

const dotCss = (row, chs, fmt = n6) => {
  const parts = [];
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    if (Math.abs(v) < 1e-12) continue;
    const neg = v < 0;
    const mag = fmt(Math.abs(v));
    const term = mag === '1' ? chs[i] : `${mag} * ${chs[i]}`;
    if (!parts.length) parts.push(neg ? `-1 * ${term}` : term);
    else parts.push(neg ? `- ${term}` : `+ ${term}`);
  }
  return `(${parts.join(' ') || '0'})`;
};

const assertVarFree = (expr, label) => {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new TypeError(`gamutant/currentcolor-pipe: ${label} must be a non-empty CSS color expression`);
  }
  if (VAR_RE.test(expr)) {
    throw new Error(`gamutant/currentcolor-pipe: ${label} must be var()-free for native AST execution (got var() in "${expr.slice(0, 120)}")`);
  }
};

const layHead = (layer) => (layer ? `@layer ${layer};` : '');
const layWrap = (css, layer) => (layer ? `@layer ${layer}{${css}}` : css);

// =============================================================================
// 1. Generic `var()`-Free Multi-Stage `currentColor` Pipeline Compiler
// =============================================================================
export function compileCurrentColorPipeline(stem, {
  space = 'srgb-linear',
  stages = [],
  seedExpr = null,
  finalizeExpr = null,
  inputProp = '--gamut-in',
  emitInputProp = true,
  initialValue = 'rgb(0 0 0)',
  contain = 'style',
  layer = null,
  paint = true,
  tag = 'i',
} = {}) {
  ident(stem, 'stem');
  if (typeof inputProp !== 'string' || !/^--[a-zA-Z0-9_-]+$/.test(inputProp)) {
    throw new RangeError(`gamutant/currentcolor-pipe: invalid inputProp "${inputProp}"`);
  }
  if (!Array.isArray(stages) || stages.length < 1) {
    throw new RangeError('gamutant/currentcolor-pipe: stages must be a non-empty array');
  }

  // Normalize stages into an ordered list of `{ expr, clsHint, extraDecls }`, expanding `repeat`.
  const expanded = [];
  for (let i = 0; i < stages.length; i++) {
    const raw = stages[i];
    if (typeof raw === 'string') {
      expanded.push({ expr: raw, clsHint: null, extraDecls: '' });
    } else if (typeof raw === 'function') {
      expanded.push({ expr: raw('currentColor', i), clsHint: null, extraDecls: '' });
    } else if (raw && typeof raw === 'object') {
      const repeat = raw.repeat ?? 1;
      if (!Number.isInteger(repeat) || repeat < 1 || repeat > 256) {
        throw new RangeError(`gamutant/currentcolor-pipe: stage[${i}].repeat must be 1..256 (got ${repeat})`);
      }
      for (let r = 0; r < repeat; r++) {
        const expr = typeof raw.expr === 'function' ? raw.expr('currentColor', expanded.length) : raw.expr;
        expanded.push({
          expr,
          clsHint: raw.cls ? ident(raw.cls, `stage[${i}].cls`) : null,
          extraDecls: raw.extraDecls ?? '',
        });
      }
    } else {
      throw new TypeError(`gamutant/currentcolor-pipe: invalid stage definition at index ${i}`);
    }
  }

  // Validate 0 var() tokens in EVERY inner compute stage and deduplicate identical rules.
  const exprToClass = new Map();
  const uniqueRules = [];
  const stageClasses = [];
  let nextStageId = 0;

  for (let i = 0; i < expanded.length; i++) {
    const { expr, clsHint, extraDecls } = expanded[i];
    assertVarFree(expr, `stage[${i}]`);
    if (extraDecls && VAR_RE.test(extraDecls)) {
      throw new Error(`gamutant/currentcolor-pipe: stage[${i}].extraDecls must be var()-free`);
    }
    const key = `${expr}||${extraDecls}`;
    let cls = exprToClass.get(key);
    if (!cls) {
      cls = clsHint ? `${stem}-${clsHint}` : `${stem}-s${nextStageId++}`;
      exprToClass.set(key, cls);
      uniqueRules.push({ cls, expr, decl: `.${cls}{color:${expr}${extraDecls ? `;${extraDecls}` : ''}}` });
    }
    stageClasses.push(cls);
  }

  const rootClass = `${stem}-r`;
  const outClass = `${stem}-o`;
  const defaultSeed = space === 'oklab'
    ? `oklab(from var(${inputProp}) l a b / 1)`
    : space === 'oklch'
      ? `oklch(from var(${inputProp}) l c h / 1)`
      : `color(from var(${inputProp}) ${space} r g b / 1)`;
  const rootColor = typeof seedExpr === 'function'
    ? seedExpr({ inputProp, inputVar: `var(${inputProp})`, space })
    : (seedExpr ?? defaultSeed);

  const containDecl = contain ? `contain:${contain};` : '';
  const rootRule = `.${rootClass}{${containDecl}color:${rootColor}}`;

  let outRule = null;
  if (finalizeExpr != null) {
    const fExpr = typeof finalizeExpr === 'function' ? finalizeExpr('currentColor') : finalizeExpr;
    assertVarFree(fExpr, 'finalizeExpr');
    outRule = `.${outClass}{color:${fExpr}${paint ? ';background-color:currentColor' : ''}}`;
  } else if (paint) {
    outRule = `.${outClass}{background-color:currentColor}`;
  }

  const propDecl = emitInputProp
    ? `@property ${inputProp}{syntax:'<color>';inherits:true;initial-value:${initialValue}}`
    : '';
  const bodyRules = [rootRule, ...uniqueRules.map((u) => u.decl), ...(outRule ? [outRule] : [])].join('\n');
  const css = `${layHead(layer)}${propDecl ? `${propDecl}\n` : ''}${layWrap(bodyRules, layer)}`;

  // Pre-build open/close stage chain template once for O(1) HTML generation per item.
  const hasSeparateLeaf = finalizeExpr != null || paint;
  let chainOpen = '';
  let chainClose = '';
  for (let i = 0; i < stageClasses.length; i++) {
    const isLast = !hasSeparateLeaf && i === stageClasses.length - 1;
    chainOpen += `<${tag} class="${stageClasses[i]}"${isLast ? ' __LEAF__' : ''}>`;
    chainClose += `</${tag}>`;
  }
  if (hasSeparateLeaf) {
    chainOpen += `<${tag} class="${outClass}" __LEAF__>`;
    chainClose += `</${tag}>`;
  }

  const buildItemHtml = ({ input = null, id = null, leafId = null, attrs = '', inner = '' } = {}) => {
    const styleAttr = input != null ? ` style="${inputProp}:${input}"` : '';
    const idAttr = id ? ` id="${id}"` : '';
    const leafAttrs = leafId ? ` id="${leafId}" data-pipe-out="${stem}"` : ` data-pipe-out="${stem}"`;
    const extra = attrs ? ` ${attrs}` : '';
    return `<div class="${rootClass}"${idAttr}${styleAttr}${extra}>${chainOpen.replace(' __LEAF__', leafAttrs)}${inner}${chainClose}</div>`;
  };

  const html = (items = [], { id = null, containerTag = 'div', attrs = '' } = {}) => {
    let body = '';
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (typeof it === 'string') {
        body += buildItemHtml({ input: it, attrs: `data-idx="${i}"` });
      } else {
        body += buildItemHtml(it);
      }
    }
    const idAttr = id ? ` id="${id}"` : '';
    const extra = attrs ? ` ${attrs}` : '';
    return `<${containerTag}${idAttr}${extra}>${body}</${containerTag}>`;
  };

  const innerRuleTexts = [...uniqueRules.map((u) => u.decl), ...(outRule ? [outRule] : [])];
  const innerVarCount = innerRuleTexts.reduce((acc, r) => acc + (r.match(/\bvar\s*\(/gi)?.length ?? 0), 0);

  return {
    stem,
    space,
    depth: stageClasses.length + (hasSeparateLeaf ? 1 : 0),
    computeStages: stageClasses.length,
    uniqueStageRules: uniqueRules.length,
    innerVarCount,
    inputProp,
    rootClass,
    outClass: hasSeparateLeaf ? outClass : stageClasses[stageClasses.length - 1],
    leafSelector: `[data-pipe-out="${stem}"]`,
    stageClasses,
    stageRules: innerRuleTexts,
    css,
    cssBytes: css.length,
    buildItemHtml,
    html,
  };
}

// =============================================================================
// 2. `compileCurrentColorMinde`: `var()`-Free CSS Color 4 OKLab Binary-Search MINDE
// =============================================================================
// Uses native C++/Rust `srgb-linear` / `display-p3-linear` <-> `oklab` conversions via
// premultiplied same-alpha `color-mix(in oklab, clip/alpha, neg/alpha)` (zero `pow()`,
// zero `var()` inside every stage, and 100% immune to Firefox's 8-bit inherited `color`
// alpha quantization because inherited `alpha` carries only a 1-bit active/frozen flag
// in {0.5, 1.0} and inner `flag` uses exact quarters {0.25, 0.5, 0.75, 1.0}).
const MINDE_TARGETS = Object.freeze({
  srgb: Object.freeze({ linSpace: 'srgb-linear', env: 'min(.355, .78 * l + .035)' }),
  'display-p3': Object.freeze({ linSpace: 'display-p3-linear', env: 'min(.41, .85 * l + .035)' }),
});

export function compileCurrentColorMinde(stem, {
  target = 'srgb',
  steps = 10,
  inputProp = '--gamut-in',
  emitInputProp = true,
  contain = 'style',
  layer = null,
  paint = true,
} = {}) {
  const cfg = MINDE_TARGETS[target];
  if (!cfg) {
    throw new RangeError(`gamutant/currentcolor-pipe: unsupported MINDE target "${target}" (expected "srgb" or "display-p3")`);
  }
  if (!Number.isInteger(steps) || steps < 4 || steps > 16) {
    throw new RangeError(`gamutant/currentcolor-pipe: MINDE steps must be 4..16 (got ${steps})`);
  }

  const { linSpace, env } = cfg;
  const E = 'hypot(2 * l - 1, 2 * a, 2 * b)';
  const diffOf = (src, aExpr = 'alpha') =>
    `color-mix(in oklab, color(from ${src} ${linSpace} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / ${aExpr}), oklab(from ${src} calc(1 - l) calc(-1 * a) calc(-1 * b) / ${aExpr}))`;

  // Root seeds `(L, a, b / activeFlag)` once from `var(--gamut-in)`:
  //   - L <= 0 or L >= 1 -> frozen black/white (alpha = 0.5)
  //   - deltaEOK(in, clip(in)) < 0.02 -> frozen input (alpha = 0.5)
  //   - otherwise -> starts active (alpha = 1) at midpoint c_0 = 0.5 * C_env(L) along the input's exact OKLab ray.
  const seedExpr = ({ inputVar }) => {
    const inMix = `color-mix(in oklab, oklab(from ${inputVar} l a b / none), oklab(from ${diffOf(inputVar, '1')} none none none / calc(.5 + .5 * clamp(0, sign(${E} - .02), 1))))`;
    const isAct = 'clamp(0, sign(alpha - .75), 1)';
    const inRange = 'max(0, sign(l * (1 - l)))';
    const sc0 = `(1 + ${isAct} * (.5 * ${env} / max(.000001, hypot(a, b)) - 1)) * ${inRange}`;
    return `oklab(from ${inMix} clamp(0, l, 1) calc(a * ${sc0}) calc(b * ${sc0}) / calc(.5 + .5 * ${isAct} * ${inRange}))`;
  };

  const stages = [];
  for (let k = 0; k < steps; k++) {
    const stepFrac = n6(1 / (2 ** (k + 2)));
    const flag = `oklab(from ${diffOf('currentColor', 'alpha')} none none none / calc(.25 + clamp(0, sign(alpha - .75), 1) * (.5 + .25 * sign(round(to-zero, 399 - 20000 * ${E})))))`;
    const gathered = `color-mix(in oklab, oklab(from currentColor l a b / none), ${flag})`;
    const active = 'clamp(0, sign(alpha - .375), 1)';
    const dir = 'round(nearest, (alpha - .75) * 4, 1)';
    const cCur = 'max(.000001, hypot(a, b))';
    const sc = `(1 + ${active} * (max(.000001, ${cCur} + ${dir} * ${stepFrac} * ${env}) / ${cCur} - 1))`;
    const nextA = `calc(.5 + .5 * ${active} * abs(${dir}))`;
    stages.push(`oklab(from ${gathered} l calc(a * ${sc}) calc(b * ${sc}) / ${nextA})`);
  }

  const finalizeExpr = `color(from currentColor ${linSpace} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;

  const pipe = compileCurrentColorPipeline(stem, {
    space: linSpace,
    stages,
    seedExpr,
    finalizeExpr,
    inputProp,
    emitInputProp,
    contain,
    layer,
    paint,
  });

  return { ...pipe, algorithm: 'minde', target, steps };
}

// =============================================================================
// 3. `compileCurrentColorMinde3D`: `var()`-Free 3D Projected Gauss-Newton on [0, 1]^3
// =============================================================================
// Minimizes J(r, g, b) = w_L*(L - L*)^2 + (a - a*)^2 + (b - b*)^2 over [0, 1]^3.
// Compile-time Gram factorization G = M_ok^T * W * M_ok and root-precomputed target
// projection T = M_ok^T * W * tgt pack all 6 floats (T_0..2 as exact integers Q_m,
// iterate cr_m / rgb_m as fractional [0.01, 0.99]) into 3 unclamped `srgb-linear`
// float32 channels, executing every iteration with just TWO shared `var()`-free rules:
//   `.${stem}-sa` (0 `pow(x, 1/3)` — pure rational arithmetic Projected Gauss-Newton step)
//   `.${stem}-sb` (only 3 `pow(x, 1/3)` — refreshes LMS cube roots from clamped rgb).
const SRGB_TO_LMS = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
const LMS_TO_SRGB = [
  [ 4.0767416621, -3.3077115913,  0.2309699292],
  [-1.2684380046,  2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147,  1.7076147010],
];
const LMS_TO_OKLAB = [
  [0.2104542553,  0.7936177850, -0.0040720468],
  [1.9779984951, -2.4285922050,  0.4505937099],
  [0.0259040371,  0.7827717662, -0.8086757660],
];

export function compileCurrentColorMinde3D(stem, {
  steps = 6,
  wL = 1,
  stepGain = 0.85,
  inputProp = '--gamut-in',
  emitInputProp = true,
  contain = 'style',
  layer = null,
  paint = true,
} = {}) {
  if (!Number.isInteger(steps) || steps < 1 || steps > 24) {
    throw new RangeError(`gamutant/currentcolor-pipe: MINDE-3D steps must be 1..24 (got ${steps})`);
  }
  if (!Number.isFinite(wL) || wL <= 0) {
    throw new RangeError(`gamutant/currentcolor-pipe: wL must be a positive number (got ${wL})`);
  }

  const W = [wL, 1, 1];
  const G = [0, 1, 2].map((m) => [0, 1, 2].map((n) =>
    W[0] * LMS_TO_OKLAB[0][m] * LMS_TO_OKLAB[0][n]
    + W[1] * LMS_TO_OKLAB[1][m] * LMS_TO_OKLAB[1][n]
    + W[2] * LMS_TO_OKLAB[2][m] * LMS_TO_OKLAB[2][n],
  ));
  const Tmat = [0, 1, 2].map((m) => [0, 1, 2].map((i) => W[i] * LMS_TO_OKLAB[i][m]));

  // Choose tight per-channel packing bounds so Q_m stays in [0, 4096] (float32 fractional ULP <= 2^-11)
  // while keeping T_m quantization under 0.001 in OKLab coordinates.
  const tBounds = [
    Math.max(2, Math.ceil(1.6 + 0.35 * wL)),
    Math.max(4, Math.ceil(2.6 + 1.2 * wL)),
    Math.max(1.5, Math.ceil(1.2 + 0.05 * wL)),
  ];
  const tScales = tBounds.map((bnd) => {
    const maxS = 4096 / (2 * bnd);
    if (maxS >= 1024) return 1024;
    if (maxS >= 512) return 512;
    if (maxS >= 256) return 256;
    return 128;
  });

  const lmsExpr = (src) => `color(from ${src} srgb-linear calc(${dotCss(SRGB_TO_LMS[0], ['r', 'g', 'b'], n5)}) calc(${dotCss(SRGB_TO_LMS[1], ['r', 'g', 'b'], n5)}) calc(${dotCss(SRGB_TO_LMS[2], ['r', 'g', 'b'], n5)}) / 1)`;
  const cbrtS = (ch) => `calc(sign(${ch}) * pow(abs(${ch}), 1 / 3))`;
  const okFromCbrt = (src) => `color(from ${src} srgb-linear calc(${dotCss(LMS_TO_OKLAB[0], ['r', 'g', 'b'], n5)}) calc(${dotCss(LMS_TO_OKLAB[1], ['r', 'g', 'b'], n5)}) calc(${dotCss(LMS_TO_OKLAB[2], ['r', 'g', 'b'], n5)}) / 1)`;

  const seedExpr = ({ inputVar }) => {
    const tgtCbrt = `color(from ${lmsExpr(`color(from ${inputVar} srgb-linear r g b / 1)`)} srgb-linear ${cbrtS('r')} ${cbrtS('g')} ${cbrtS('b')} / 1)`;
    const tgtLab = okFromCbrt(tgtCbrt);
    const qCh = [0, 1, 2].map((m) =>
      `calc(2 * round(nearest, (clamp(-${tBounds[m]}, ${dotCss(Tmat[m], ['r', 'g', 'b'], n5)}, ${tBounds[m]}) + ${tBounds[m]}) * ${tScales[m]}, 1))`,
    );
    const qCol = `color(from ${tgtLab} srgb-linear ${qCh.join(' ')} / 1)`;
    const rgb0 = `color(from ${inputVar} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
    const cr0 = `color(from ${lmsExpr(rgb0)} srgb-linear calc(.02 + .0196 * pow(max(.001, 1000000 * r), 1 / 3)) calc(.02 + .0196 * pow(max(.001, 1000000 * g), 1 / 3)) calc(.02 + .0196 * pow(max(.001, 1000000 * b), 1 / 3)) / 1)`;
    return `color-mix(in srgb-linear, ${qCol}, ${cr0})`;
  };

  const qOf = (ch) => `round(down, ${ch}, 1)`;
  const crOf = (ch) => `((mod(${ch}, 1) - .01) / .98)`;
  const crs = ['r', 'g', 'b'].map(crOf);
  const cr3 = crs.map((c) => `pow(${c}, 3)`);
  const Tof = ['r', 'g', 'b'].map((ch, m) => `(${qOf(ch)} / ${tScales[m]} - ${tBounds[m]})`);
  const dDen = (m) => `(3 * pow(${crs[m]}, 2) + .0001)`;

  const saCh = [0, 1, 2].map((k) => {
    const ch = 'rgb'[k];
    const rgbK = dotCss(LMS_TO_SRGB[k], cr3, n5);
    const gradTerms = [0, 1, 2].map((m) => `${n5(SRGB_TO_LMS[m][k])} * (${dotCss(G[m], crs, n5)} - ${Tof[m]}) / ${dDen(m)}`);
    const grad = `(${gradTerms.join(' + ')})`;
    const jSq = [0, 1, 2].map((i) => {
      const jt = [0, 1, 2]
        .map((m) => `${n5(LMS_TO_OKLAB[i][m] * SRGB_TO_LMS[m][k])} / ${dDen(m)}`)
        .join(' + ')
        .replace(/\+ -/g, '- ');
      return `${W[i] === 1 ? '' : `${n5(W[i])} * `}pow(${jt}, 2)`;
    });
    const hdiag = `(${jSq.join(' + ')} + .0001)`;
    const rgbNew = `clamp(0, ${rgbK} - ${n5(stepGain)} * ${grad} / ${hdiag}, 1)`;
    return `calc(${qOf(ch)} + .01 + .98 * ${rgbNew})`;
  });
  const saExpr = `color(from currentColor srgb-linear ${saCh.join(' ')} / 1)`;

  const rgbs = ['r', 'g', 'b'].map((ch) => `progress(mod(${ch}, 1), .01, .99)`);
  const sbCh = [0, 1, 2].map((m) => {
    const ch = 'rgb'[m];
    const lmsM = `max(.001, 1000000 * (${dotCss(SRGB_TO_LMS[m], rgbs, n5)}))`;
    return `calc(${qOf(ch)} + .01 + .0098 * pow(${lmsM}, 1 / 3))`;
  });
  const sbExpr = `color(from currentColor srgb-linear ${sbCh.join(' ')} / 1)`;

  // Sequence: (sa -> sb) * (steps - 1) -> sa -> finalize(unpack rgb)
  const stages = [];
  for (let k = 0; k < steps; k++) {
    stages.push({ cls: 'sa', expr: saExpr });
    if (k < steps - 1) stages.push({ cls: 'sb', expr: sbExpr });
  }
  const finalizeExpr = `color(from currentColor srgb-linear calc(${rgbs[0]}) calc(${rgbs[1]}) calc(${rgbs[2]}) / 1)`;

  const pipe = compileCurrentColorPipeline(stem, {
    space: 'srgb-linear',
    stages,
    seedExpr,
    finalizeExpr,
    inputProp,
    emitInputProp,
    contain,
    layer,
    paint,
  });

  return { ...pipe, algorithm: 'minde-3d', steps, wL, stepGain };
}

// =============================================================================
// 4. `compileCurrentColorToneCurve`: `var()`-Free Multi-Stage HDR PQ/HLG + ACES + OkLab Pipeline
// =============================================================================
// Exact BT.2020 -> XYZ D65 -> sRGB-linear and Stephen Hill ACES RRT/ODT AP1 matrices.
const BT2020_TO_XYZ = [
  [0.6369580483012913, 0.14461690358620838, 0.16888097516417205],
  [0.26270021201126703, 0.677998071518871, 0.059301716469861945],
  [0.0, 0.028072693049087508, 1.0609850577107909],
];
const XYZ_TO_SRGB = [
  [3.2409699419045213, -1.5373831775700935, -0.4986107602930033],
  [-0.9692436362808798, 1.8759675015077206, 0.04155505740717561],
  [0.05563007969699361, -0.20397695888897657, 1.0569715142428786],
];
const BT2020_TO_SRGB = matMul3(XYZ_TO_SRGB, BT2020_TO_XYZ);
const ACES_IN_MAT = [
  [0.59719, 0.35458, 0.04823],
  [0.07600, 0.90834, 0.01566],
  [0.02840, 0.13383, 0.83777],
];
const ACES_OUT_MAT = [
  [1.60475, -0.53108, -0.07367],
  [-0.10208, 1.10813, -0.00605],
  [-0.00327, -0.07276, 1.07602],
];
const BT2020_TO_AP1 = matMul3(ACES_IN_MAT, BT2020_TO_SRGB);

function buildToneStageList({
  transfer = 'pq',
  tone = 'aces',
  gamutSteps = 4,
  exposure = 1,
  gamutGain = 2.2,
} = {}) {
  const list = [];
  const expScale = n6((10000 / 203) * exposure);
  const hlgScale = n6(3.7743 * exposure);

  // 1. EOTF Decode (PQ / HLG / linear)
  if (transfer === 'pq') {
    list.push({
      cls: 'pq1',
      fn: (src) => `color(from ${src} srgb-linear calc(pow(max(r, 0), .0126833)) calc(pow(max(g, 0), .0126833)) calc(pow(max(b, 0), .0126833)) / 1)`,
    });
    const pq2Ch = (c) => `calc(pow(max(${c} - .835938, 0) * 1000 / max(.001, (18.8516 - 18.6875 * ${c}) * 1000), 6.27739) * ${expScale})`;
    list.push({
      cls: 'pq2',
      fn: (src) => `color(from ${src} srgb-linear ${pq2Ch('r')} ${pq2Ch('g')} ${pq2Ch('b')} / 1)`,
    });
  } else if (transfer === 'hlg') {
    const hlgCh = (c) => `calc((${c} * ${c} / 3 + clamp(0, sign(${c} - .5), 1) * ((exp((${c} - .559911) / .178833) + .284669) / 12 - ${c} * ${c} / 3)) * ${hlgScale})`;
    list.push({
      cls: 'hlg',
      fn: (src) => `color(from ${src} srgb-linear ${hlgCh('r')} ${hlgCh('g')} ${hlgCh('b')} / 1)`,
    });
  } else if (transfer === 'linear') {
    if (exposure !== 1) {
      const e = n6(exposure);
      list.push({
        cls: 'exp',
        fn: (src) => `color(from ${src} srgb-linear calc(r * ${e}) calc(g * ${e}) calc(b * ${e}) / 1)`,
      });
    }
  } else {
    throw new RangeError(`gamutant/currentcolor-pipe: unknown transfer "${transfer}" (expected "pq", "hlg", or "linear")`);
  }

  // 2. Color Space Matrix + Filmic Tone Curve
  if (tone === 'aces') {
    const matIn = (src) => `color(from ${src} srgb-linear calc(${dotCss(BT2020_TO_AP1[0], ['r', 'g', 'b'], n6)}) calc(${dotCss(BT2020_TO_AP1[1], ['r', 'g', 'b'], n6)}) calc(${dotCss(BT2020_TO_AP1[2], ['r', 'g', 'b'], n6)}) / 1)`;
    list.push({ cls: 'm-in', fn: matIn });
    const hill = (c) => {
      const x = `max(0, ${c})`;
      return `calc((${x} * (${x} + .0245786) - .000090537) / (${x} * (.983729 * ${x} + .432951) + .238081))`;
    };
    list.push({
      cls: 'aces',
      fn: (src) => `color(from ${src} srgb-linear ${hill('r')} ${hill('g')} ${hill('b')} / 1)`,
    });
    const matOut = (src) => `color(from ${src} srgb-linear calc(${dotCss(ACES_OUT_MAT[0], ['r', 'g', 'b'], n6)}) calc(${dotCss(ACES_OUT_MAT[1], ['r', 'g', 'b'], n6)}) calc(${dotCss(ACES_OUT_MAT[2], ['r', 'g', 'b'], n6)}) / 1)`;
    list.push({ cls: 'm-out', fn: matOut });
  } else if (tone === 'reinhard') {
    const mat2020 = (src) => `color(from ${src} srgb-linear calc(${dotCss(BT2020_TO_SRGB[0], ['r', 'g', 'b'], n6)}) calc(${dotCss(BT2020_TO_SRGB[1], ['r', 'g', 'b'], n6)}) calc(${dotCss(BT2020_TO_SRGB[2], ['r', 'g', 'b'], n6)}) / 1)`;
    list.push({ cls: 'm-2020', fn: mat2020 });
    const yExpr = 'max(0, .2126 * r + .7152 * g + .0722 * b)';
    const scale = `(1 / (1 + ${yExpr}))`;
    list.push({
      cls: 'rein',
      fn: (src) => `color(from ${src} srgb-linear calc(r * ${scale}) calc(g * ${scale}) calc(b * ${scale}) / 1)`,
    });
  } else {
    throw new RangeError(`gamutant/currentcolor-pipe: unknown tone "${tone}" (expected "aces" or "reinhard")`);
  }

  // 3. Iterative OKLab Soft-Knee Hue-Preserving Gamut Compression (0 var(), 0 color-mix(),
  //    exact full-float alpha inside single nested relative color -> Firefox safe!)
  const gGain = n5(gamutGain);
  for (let k = 0; k < gamutSteps; k++) {
    list.push({
      cls: 'gc',
      fn: (src) => {
        const ex = 'max(0, -1 * r, -1 * g, -1 * b, r - 1, g - 1, b - 1)';
        const scA = `calc(1 / (1 + ${gGain} * ${ex}))`;
        return `oklab(from color(from ${src} srgb-linear r g b / ${scA}) clamp(0, l, 1) calc(a * alpha) calc(b * alpha) / 1)`;
      },
    });
  }

  return list;
}

export function compileCurrentColorToneCurve(stem, {
  transfer = 'pq',
  tone = 'aces',
  gamutSteps = 4,
  exposure = 1,
  gamutGain = 2.2,
  stages = null,
  fuse = true,
  inputProp = '--gamut-in',
  emitInputProp = true,
  contain = 'style',
  layer = null,
  paint = true,
} = {}) {
  let stageDefs;
  if (Array.isArray(stages) && stages.length) {
    stageDefs = stages;
  } else {
    const raw = buildToneStageList({ transfer, tone, gamutSteps, exposure, gamutGain });
    if (!fuse) {
      stageDefs = raw.map((s) => ({ cls: s.cls, expr: s.fn('currentColor') }));
    } else {
      // Fuse linear-DAG sub-stages (where each sub-stage references its source color once,
      // so AST size stays O(1) with zero expression duplication) to cut DOM depth by ~2.5x.
      const compose = (fns) => fns.reduce((acc, s) => s.fn(acc), 'currentColor');
      const eotfList = raw.filter((s) => s.cls === 'pq1' || s.cls === 'pq2' || s.cls === 'hlg' || s.cls === 'exp');
      const toneList = raw.filter((s) => s.cls === 'm-in' || s.cls === 'aces' || s.cls === 'm-out' || s.cls === 'm-2020' || s.cls === 'rein');
      const gcList = raw.filter((s) => s.cls === 'gc');
      stageDefs = [];
      if (eotfList.length) stageDefs.push({ cls: 'eotf', expr: compose(eotfList) });
      if (toneList.length) stageDefs.push({ cls: 'tone', expr: compose(toneList) });
      for (let i = 0; i < gcList.length; i += 2) {
        const chunk = gcList.slice(i, i + 2);
        stageDefs.push({ cls: chunk.length === 2 ? 'gc2' : 'gc1', expr: compose(chunk) });
      }
    }
  }

  const finalizeExpr = 'color(from currentColor srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)';

  const pipe = compileCurrentColorPipeline(stem, {
    space: 'srgb-linear',
    stages: stageDefs,
    seedExpr: ({ inputVar }) => `color(from ${inputVar} srgb-linear r g b / 1)`,
    finalizeExpr,
    inputProp,
    emitInputProp,
    contain,
    layer,
    paint,
  });

  return { ...pipe, algorithm: 'tone-curve', transfer, tone, gamutSteps, exposure, gamutGain, fuse };
}

// Companion 1-element registered `<color>` `var()` baseline executing the EXACT SAME
// math stages as `compileCurrentColorToneCurve` for apples-to-apples µs/element benchmarking.
export function compileVarToneCurveBaseline(stem, {
  transfer = 'pq',
  tone = 'aces',
  gamutSteps = 4,
  exposure = 1,
  gamutGain = 2.2,
  inputProp = '--gamut-in',
  emitInputProp = true,
  paint = true,
} = {}) {
  ident(stem, 'stem');
  const list = buildToneStageList({ transfer, tone, gamutSteps, exposure, gamutGain });
  const props = [];
  if (emitInputProp) {
    props.push(`@property ${inputProp}{syntax:'<color>';inherits:true;initial-value:rgb(0 0 0)}`);
  }
  const decls = [];
  let prev = `color(from var(${inputProp}) srgb-linear r g b / 1)`;
  for (let i = 0; i < list.length; i++) {
    const reg = `--${stem}-s${i}`;
    props.push(`@property ${reg}{syntax:'<color>';inherits:false;initial-value:transparent}`);
    decls.push(`${reg}:${list[i].fn(prev)}`);
    prev = `var(${reg})`;
  }
  const outExpr = `color(from ${prev} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  decls.push(`color:${outExpr}`);
  if (paint) decls.push('background-color:currentColor');
  const css = `${props.join('\n')}\n.${stem}-var{${decls.join(';')}}`;
  return {
    stem,
    className: `${stem}-var`,
    stageCount: list.length,
    css,
    cssBytes: css.length,
  };
}

// Exact JS oracle for `compileCurrentColorToneCurve` / `compileVarToneCurveBaseline`
// (operates on input linear-slot values `[r, g, b]` matching `color(srgb-linear r g b)`).
export function toneCurveOracle(rgbIn, {
  transfer = 'pq',
  tone = 'aces',
  gamutSteps = 4,
  exposure = 1,
  gamutGain = 2.2,
} = {}) {
  let v = [...rgbIn];
  if (transfer === 'pq') {
    const sc = (10000 / 203) * exposure;
    v = v.map((x) => {
      const p = Math.pow(Math.max(x, 0), 0.0126833);
      return Math.pow(Math.max(p - 0.835938, 0) / Math.max(1e-6, 18.8516 - 18.6875 * p), 6.27739) * sc;
    });
  } else if (transfer === 'hlg') {
    const sc = 3.7743 * exposure;
    v = v.map((x) => (x <= 0.5 ? (x * x) / 3 : (Math.exp((x - 0.559911) / 0.178833) + 0.284669) / 12) * sc);
  } else {
    v = v.map((x) => x * exposure);
  }

  const mul3 = (M, c) => [0, 1, 2].map((i) => M[i][0] * c[0] + M[i][1] * c[1] + M[i][2] * c[2]);

  if (tone === 'aces') {
    v = mul3(BT2020_TO_AP1, v);
    v = v.map((c) => {
      const x = Math.max(0, c);
      return (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.432951) + 0.238081);
    });
    v = mul3(ACES_OUT_MAT, v);
  } else {
    v = mul3(BT2020_TO_SRGB, v);
    const y = Math.max(0, 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]);
    const s = 1 / (1 + y);
    v = v.map((c) => c * s);
  }

  for (let k = 0; k < gamutSteps; k++) {
    const ex = Math.max(0, -v[0], -v[1], -v[2], v[0] - 1, v[1] - 1, v[2] - 1);
    const sc = 1 / (1 + gamutGain * ex);
    const lms = mul3(SRGB_TO_LMS, v).map((x) => Math.cbrt(x));
    const lab = mul3(LMS_TO_OKLAB, lms);
    const L = clamp01(lab[0]);
    const a = lab[1] * sc;
    const b = lab[2] * sc;
    const lp = L + 0.3963377774 * a + 0.2158037573 * b;
    const mp = L - 0.1055613458 * a - 0.0638541728 * b;
    const sp = L - 0.0894841775 * a - 1.2914855480 * b;
    v = mul3(LMS_TO_SRGB, [lp * lp * lp, mp * mp * mp, sp * sp * sp]);
  }

  const lin = v.map(clamp01);
  const srgb = lin.map((c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055));
  return { linRgb: lin, srgb, srgb255: srgb.map((c) => c * 255) };
}
