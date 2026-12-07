
// Nonlinear Root Finder (`d1Root`) & N-Dimensional Lyapunov-Monotone Muller-Ring Optimizer (`d1Ring`).
//
// Exploits two 3-engine CSS Color 5 / Layout capabilities:
//   1. Unbounded `srgb` `<color>` custom properties act as 4-lane IEEE float SIMD registers (`r, g, b` unclamped
//      floats, `alpha` in [0, 1]), supporting 3-lane parallel arithmetic, single-declaration 3x3 matrix-vector
//      products, `none`-channel `color-mix()` lane splicing, and up to 4,000 dependent steps (= 16,000 scalar
//      float ops) on ONE bare DOM element with 0 children, 0 `@container`, and 0 resting animations.
//   2. `d1Root` compiles any monotone 1D residual F(t) = 0 (scalar or color-space) into a 0-frame 6-step
//      Illinois bracketed secant solver on 1 element (0 transitions, 0 pseudo-elements, 0 layout).
//   3. `d1Ring` compiles any N-dimensional (1D/2D/3D, prod(dims) <= 16,384) nonlinear objective J(u) into a
//      single-element Muller C-element steepest-axis coordinate-descent ring (binary tournament argmin over
//      256px shape-outside, strict Lyapunov monotonicity -> 0 oscillation & 0 resting CSSTransitions, warm-start
//      live auto-rearm on any input mutation, and optional untouched-text conic-gradient mode).
// SPDX-License-Identifier: MIT

const ident = (s) => {
  if (!/^[a-zA-Z][\w-]*$/.test(s)) throw new RangeError(`ctx/simd: "${s}" is not a valid CSS identifier`);
  return s;
};

const W16 = 16384;
const H16 = W16 / 2;

// =============================================================================
// 1. Unclamped 4-Lane Float SIMD Expression Algebra (`srgb` / `srgb-linear` / `oklab`)
// =============================================================================

const isOklab = (space) => space === 'oklab';
const chansOf = (space) => (isOklab(space) ? ['l', 'a', 'b'] : ['r', 'g', 'b']);

const fnOpen = (src, space) => (isOklab(space) ? `oklab(from ${src}` : `color(from ${src} ${space}`);
const literalOpen = (space) => (isOklab(space) ? 'oklab(' : `color(${space} `);

const wrapCalc = (x) => {
  const s = String(x).trim();
  if (s === 'none' || /^[+-]?\d+(\.\d+)?$/.test(s) || /^(?:r|g|b|a|l|alpha)$/.test(s) || s.startsWith('calc(')) {
    return s;
  }
  return `calc(${s})`;
};

// Construct a literal or expression-driven 4-lane float vector in `<color>` space.
export function vec4(c0 = 0, c1 = 0, c2 = 0, a = 1, space = 'srgb') {
  return `${literalOpen(space)}${wrapCalc(c0)} ${wrapCalc(c1)} ${wrapCalc(c2)} / ${wrapCalc(a)})`;
}

// Per-lane unary/swizzle transform over a single `<color>` register (channels r/g/b/alpha or l/a/b/alpha).
export function vswizzle(src, [e0, e1, e2, ea = 'alpha'], space = 'srgb') {
  return `${fnOpen(src, space)} ${wrapCalc(e0)} ${wrapCalc(e1)} ${wrapCalc(e2)} / ${wrapCalc(ea)})`;
}

// Splice 1 scalar lane from each of 3 `<color>` registers into 1 `<color>` register via `none`-channel `color-mix`.
export function vpack3(c0, c1, c2, {
  ch0, ch1, ch2, alpha = '1', space = 'srgb',
} = {}) {
  const [x] = chansOf(space);
  const k0 = ch0 ?? x;
  const k1 = ch1 ?? x;
  const k2 = ch2 ?? x;
  const p0 = `${fnOpen(c0, space)} ${k0} none none / ${wrapCalc(alpha)})`;
  const p1 = `${fnOpen(c1, space)} none ${k1} none / none)`;
  const p2 = `${fnOpen(c2, space)} none none ${k2} / none)`;
  return `color-mix(in ${space}, color-mix(in ${space}, ${p0}, ${p1}), ${p2})`;
}

// Pair two scalar lanes (`a[chA]` -> lane 0, `b[chB]` -> lane 1) into 1 `<color>` register for exact binary lane math.
export function vpair2(a, b, { chA, chB, space = 'srgb', lane2 = '0', alpha = '1' } = {}) {
  const [x] = chansOf(space);
  const kA = chA ?? x;
  const kB = chB ?? x;
  const pa = `${fnOpen(a, space)} ${kA} none ${wrapCalc(lane2)} / ${wrapCalc(alpha)})`;
  const pb = `${fnOpen(b, space)} none ${kB} none / none)`;
  return `color-mix(in ${space}, ${pa}, ${pb})`;
}

// Splice lanes from two `<color>` registers `a` and `b` according to a 3- or 4-char mask of `'a'`/`'b'` (e.g. `'aab'`).
export function vsplice(a, b, mask = 'aab', space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  const m = [...mask];
  const pick = (who, ch, i) => (m[i] === who ? ch : 'none');
  const aAlpha = m.length >= 4 ? (m[3] === 'a' ? 'alpha' : 'none') : '1';
  const bAlpha = m.length >= 4 ? (m[3] === 'b' ? 'alpha' : 'none') : 'none';
  const pa = `${fnOpen(a, space)} ${pick('a', c0, 0)} ${pick('a', c1, 1)} ${pick('a', c2, 2)} / ${aAlpha})`;
  const pb = `${fnOpen(b, space)} ${pick('b', c0, 0)} ${pick('b', c1, 1)} ${pick('b', c2, 2)} / ${bAlpha})`;
  return `color-mix(in ${space}, ${pa}, ${pb})`;
}

// 3-lane parallel addition: [a0+b0, a1+b1, a2+b2] in ONE `color-mix(..., 50%, ... 50%)` + 2x scale.
export function vadd(a, b, space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  const a1 = `${fnOpen(a, space)} ${c0} ${c1} ${c2} / 1)`;
  const b1 = `${fnOpen(b, space)} ${c0} ${c1} ${c2} / 1)`;
  const mid = `color-mix(in ${space}, ${a1} 50%, ${b1} 50%)`;
  return `${fnOpen(mid, space)} calc(2 * ${c0}) calc(2 * ${c1}) calc(2 * ${c2}) / 1)`;
}

// 3-lane parallel subtraction: [a0-b0, a1-b1, a2-b2].
export function vsub(a, b, space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  const a1 = `${fnOpen(a, space)} ${c0} ${c1} ${c2} / 1)`;
  const nb = `${fnOpen(b, space)} calc(-1 * ${c0}) calc(-1 * ${c1}) calc(-1 * ${c2}) / 1)`;
  const mid = `color-mix(in ${space}, ${a1} 50%, ${nb} 50%)`;
  return `${fnOpen(mid, space)} calc(2 * ${c0}) calc(2 * ${c1}) calc(2 * ${c2}) / 1)`;
}

// 3-lane scalar multiply: [a0*s, a1*s, a2*s] (single expression).
export function vscale(a, s, space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  return `${fnOpen(a, space)} calc(${c0} * (${s})) calc(${c1} * (${s})) calc(${c2} * (${s})) / 1)`;
}

// Exact per-lane binary op across all 3 channels via `none`-channel splicing (zero catastrophic cancellation).
function vbin3(a, b, opExpr, space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  const laneOp = (ch) => {
    const pair = vpair2(a, b, { chA: ch, chB: ch, space });
    return `${fnOpen(pair, space)} calc(${opExpr(c0, c1)}) 0 0 / 1)`;
  };
  return vpack3(laneOp(c0), laneOp(c1), laneOp(c2), { space });
}

export const vmul = (a, b, space = 'srgb') => vbin3(a, b, (x, y) => `${x} * ${y}`, space);
export const vdiv = (a, b, space = 'srgb') => vbin3(a, b, (x, y) => `${x} / ${y}`, space);
export const vmin = (a, b, space = 'srgb') => vbin3(a, b, (x, y) => `min(${x}, ${y})`, space);
export const vmax = (a, b, space = 'srgb') => vbin3(a, b, (x, y) => `max(${x}, ${y})`, space);
export const vfma = (a, b, c, space = 'srgb') => vadd(vmul(a, b, space), c, space);

// Branchless 3-lane SIMD select: returns `a` when `flag` == 1, `b` when `flag` == 0 (`flag` is a scalar 0/1 calc).
export function vselect(flag, a, b, space = 'srgb') {
  return vadd(vscale(a, flag, space), vscale(b, `1 - (${flag})`, space), space);
}

// Single-declaration 3x3 matrix * vec3 product: M is [[m00,m01,m02],[m10,m11,m12],[m20,m21,m22]].
export function mat3Mul(M, v, space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  const row = (r) => `calc(${r[0]} * ${c0} + ${r[1]} * ${c1} + ${r[2]} * ${c2})`;
  return `${fnOpen(v, space)} ${row(M[0])} ${row(M[1])} ${row(M[2])} / 1)`;
}
export const vmatvec3 = mat3Mul;

// 3D dot product -> lane 0 of returned `<color>` register.
export function dot3(a, b, space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  const prod = vmul(a, b, space);
  return `${fnOpen(prod, space)} calc(${c0} + ${c1} + ${c2}) 0 0 / 1)`;
}
export const vdot3 = dot3;

// 3D cross product -> exact [a1*b2 - a2*b1, a2*b0 - a0*b2, a0*b1 - a1*b0] in `<color>` register.
export function cross3(a, b, space = 'srgb') {
  const [c0, c1, c2] = chansOf(space);
  const mulCh = (ca, cb) => `${fnOpen(vpair2(a, b, { chA: ca, chB: cb, space }), space)} calc(${c0} * ${c1}) 0 0 / 1)`;
  const p = vpack3(mulCh(c1, c2), mulCh(c2, c0), mulCh(c0, c1), { space });
  const q = vpack3(mulCh(c2, c1), mulCh(c0, c2), mulCh(c1, c0), { space });
  return vsub(p, q, space);
}

// Exact lossless scalar transfer: sRGB channel `b` (t in [0, 1]) -> neutral sRGB OETF(t^3) -> Oklab `l = t`.
export const srgbOetf = (y) => `(clamp(0, sign(${y} - 0.0031308), 1) * (1.055 * pow(max(0, ${y}), 1 / 2.4) - 0.055) + (1 - clamp(0, sign(${y} - 0.0031308), 1)) * 12.92 * (${y}))`;
export const srgbBToOklabL = (abVar) =>
  `oklab(from color(from ${abVar} srgb calc(${srgbOetf('b * b * b')}) calc(${srgbOetf('b * b * b')}) calc(${srgbOetf('b * b * b')}) / 1) none l none / none)`;

// =============================================================================
// 2. General 0-Frame Same-Element `<color>` Vec4 SIMD SSA DAG Compiler (`vec4Chain`)
// =============================================================================

// (= up to 16,000 scalar float ops) onto ONE bare DOM element (0 children, 0 @container, 0 animations).
export function vec4Chain(stem, {
  inputs = [],
  steps = [],
  outputs,
  inherits = false,
  outputInherits = true,
  className,
  layer,
  registerInputs = false,
} = {}) {
  ident(stem);
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 4000) {
    throw new RangeError(`ctx/simd: vec4Chain requires 1..4000 steps, got ${steps?.length}`);
  }
  const cls = className ? ident(className) : `${stem}-simd`;
  const propOf = (name) => (name.startsWith('--') ? name : `--${stem}-${name}`);

  const inProps = inputs.map((x) => propOf(typeof x === 'string' ? x : x.name));
  const outSet = new Set((outputs ?? [steps[steps.length - 1].name]).map(propOf));
  const regs = [];
  const decls = [];
  const stepProps = [];

  if (registerInputs) {
    for (const x of inputs) {
      const p = propOf(typeof x === 'string' ? x : x.name);
      const syn = (typeof x === 'object' && x.syntax) || '<color>';
      const iv = (typeof x === 'object' && x.initial !== undefined) ? x.initial : 'color(srgb 0 0 0 / 1)';
      regs.push(`@property ${p} { syntax: '${syn}'; inherits: true; initial-value: ${iv}; }`);
    }
  }

  for (const s of steps) {
    if (!s || !s.name || s.expr === undefined) {
      throw new RangeError('ctx/simd: every vec4Chain step requires { name, expr }');
    }
    const p = propOf(s.name);
    const syn = s.syntax ?? '<color>';
    const inh = s.inherits ?? (outSet.has(p) ? outputInherits : inherits);
    const iv = s.initial ?? (syn === '<color>' ? 'transparent' : 0);
    regs.push(`@property ${p} { syntax: '${syn}'; inherits: ${inh}; initial-value: ${iv}; }`);
    decls.push(`  ${p}: ${s.expr};`);
    stepProps.push(p);
  }

  const rule = `.${cls} {\n${decls.join('\n')}\n}`;
  const css = [
    ...regs,
    layer ? `@layer ${ident(layer)} {\n${rule}\n}` : rule,
  ].join('\n');

  const outProps = [...outSet];
  const html = (innerHtml = '', initValues = null) => {
    let styleAttr = '';
    if (initValues && typeof initValues === 'object') {
      const pairs = Object.entries(initValues).map(([k, val]) => `${propOf(k)}:${val}`);
      if (pairs.length) styleAttr = ` style="${pairs.join(';')}"`;
    }
    return `<div class="${cls}"${styleAttr}>${innerHtml}</div>`;
  };

  return {
    stem,
    className: cls,
    css,
    html,
    inProps,
    stepProps,
    outProps,
    steps: steps.length,
    scalarLanes: steps.length * 4,
    propOf,
  };
}

// =============================================================================
// 3. Universal Compiler 1: 0-Frame Illinois Bracketed Secant Root Finder (`d1Root`)
// =============================================================================
// Solves F(t) = 0 on t in [lo, hi] in 0 frames (0 ms settle, 0 transitions, 0 pseudo-elements, 0 layout)
// using bounded Illinois-damped secant steps in unbounded srgb <color> registers.
//
// Two modes:
//   A) Color-space mode (e.g. APCA/WCAG 4-observer contrast): provide `candAtZero`, `candAtOne`, `candFromB(abVar)`,
//      `evalResidual(candVar, linVar)`, `outProp`.
//   B) General scalar mode (`F(t) = 0` on [lo, hi]): provide `evalF(tExpr)` (returns a CSS calc expression for F(t)
//      where F(lo) <= 0 and F(hi) >= 0), optional `lo = 0`, `hi = 1`, `outProp` (stores root t* in srgb `r` & `b`!).
export function d1Root({
  cls,
  prefix: p,
  steps = 6,
  lo = 0,
  hi = 1,
  extraProps = [],
  initDecls = [],
  candAtZero,
  candAtOne,
  candFromB,
  evalResidual,
  evalF,
  outProp = '--root-out',
  extraOutDecls = [],
} = {}) {
  const v = (n) => `var(${p}${n})`;

  // Scalar mode: map u in [0, 1] -> t = lo + u * (hi - lo), store t in srgb r/b, evaluate F(t) directly in srgb b!
  if (typeof evalF === 'function') {
    const tOf = (uExpr) => (lo === 0 && hi === 1 ? uExpr : `(${lo}) + (${uExpr}) * ((${hi}) - (${lo}))`);
    const mkCand = (uExpr) => `color(srgb calc(${tOf(uExpr)}) 0 calc(${tOf(uExpr)}) / 1)`;
    const props = [
      ...extraProps,
      `@property ${outProp} { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
      ...['f0', 'f1', 'ab0', 'ff0', 'tfin'].map(
        (n) => `@property ${p}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      ),
      ...Array.from({ length: steps }, (_, i) => {
        const k = i + 1;
        return ['m', 'e', 'ab', 'ff']
          .map((n) => `@property ${p}${n}${k} { syntax: '<color>'; inherits: false; initial-value: transparent; }`)
          .join('\n');
      }),
    ].join('\n');

    const stepDecls = Array.from({ length: steps }, (_, i) => {
      const k = i + 1;
      const prev = i;
      const wMix = `color-mix(in srgb, color(from ${v(`ab${prev}`)} srgb r g none / 1), color(from ${v(`ff${prev}`)} srgb none none calc(clamp(0.12, -1 * r / max(0.000001, g - r), 0.88)) / none))`;
      const mDecl = `${p}m${k}: color(from ${wMix} srgb r g calc(r + b * (g - r)) / 1);`;
      const eDecl = `${p}e${k}: color(from ${v(`m${k}`)} srgb 0 0 calc(${evalF(tOf('b'))}) / 1);`;
      const abMix = `color-mix(in srgb, color(from ${v(`m${k}`)} srgb r g b / none), color(from ${v(`e${k}`)} srgb none none none / calc(0.5 + 0.5 * clamp(0, sign(-1 * b), 1))))`;
      const abDecl = `${p}ab${k}: color(from ${abMix} srgb calc((2 * alpha - 1) * b + (2 - 2 * alpha) * r) calc((2 * alpha - 1) * g + (2 - 2 * alpha) * b) 0 / 1);`;
      const ffMix = `color-mix(in srgb, color(from ${v(`ff${prev}`)} srgb r g none / 1), color(from ${v(`e${k}`)} srgb none none b / none))`;
      const gr = `clamp(0, sign(-1 * b), 1)`;
      const ffDecl = `${p}ff${k}: color(from ${ffMix} srgb calc(${gr} * b + (1 - ${gr}) * 0.7 * r) calc(${gr} * 0.7 * g + (1 - ${gr}) * b) 0 / 1);`;
      return [mDecl, eDecl, abDecl, ffDecl].join('\n  ');
    }).join('\n  ');

    const mFinMix = `color-mix(in srgb, color(from ${v(`ab${steps}`)} srgb r g none / 1), color(from ${v(`ff${steps}`)} srgb none none calc(clamp(0, -1 * r / max(0.000001, g - r), 1)) / none))`;
    const mFin = `color(from ${mFinMix} srgb 0 0 calc(r + b * (g - r)) / 1)`;
    const tfinMix = `color-mix(in srgb, color(from ${v('ff0')} srgb r g none / 1), color(from ${mFin} srgb none none b / none))`;
    const tfinDecl = `${p}tfin: color(from ${tfinMix} srgb 0 0 calc((1 - clamp(0, sign(r) + 1, 1)) * (clamp(0, sign(-1 * g) + 1, 1) + (1 - clamp(0, sign(-1 * g) + 1, 1)) * b)) / 1);`;

    return `${props}
${cls} {
  ${initDecls.join('\n  ')}
  ${p}f0: color(srgb 0 0 calc(${evalF(String(lo))}) / 1);
  ${p}f1: color(srgb 0 0 calc(${evalF(String(hi))}) / 1);
  ${p}ab0: color(srgb 0 1 0 / 1);
  ${p}ff0: color-mix(in srgb, color(from ${v('f0')} srgb b none 0 / 1), color(from ${v('f1')} srgb none b 0 / none));
  ${stepDecls}
  ${tfinDecl}
  ${outProp}: color(from ${v('tfin')} srgb calc(${tOf('b')}) 0 calc(${tOf('b')}) / 1);
  ${extraOutDecls.join('\n  ')}
}`;
  }

  // Color-space mode (candAtZero, candAtOne, candFromB, evalResidual)
  const props = [
    ...extraProps,
    ...['cinit0', 'cinit1', 'linit0', 'linit1', 'f0', 'f1', 'ab0', 'ff0', 'tfin'].map(
      (n) => `@property ${p}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    ),
    ...Array.from({ length: steps }, (_, i) => {
      const k = i + 1;
      return ['m', 'c', 'lin', 'e', 'ab', 'ff']
        .map((n) => `@property ${p}${n}${k} { syntax: '<color>'; inherits: false; initial-value: transparent; }`)
        .join('\n');
    }),
  ].join('\n');

  const stepDecls = Array.from({ length: steps }, (_, i) => {
    const k = i + 1;
    const prev = i;
    const wMix = `color-mix(in srgb, color(from ${v(`ab${prev}`)} srgb r g none / 1), color(from ${v(`ff${prev}`)} srgb none none calc(clamp(0.12, -1 * r / max(0.000001, g - r), 0.88)) / none))`;
    const mDecl = `${p}m${k}: color(from ${wMix} srgb r g calc(r + b * (g - r)) / 1);`;
    const cDecl = `${p}c${k}: ${candFromB(v(`m${k}`))};`;
    const lDecl = `${p}lin${k}: color(from ${v(`c${k}`)} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`;
    const eDecl = `${p}e${k}: ${evalResidual(v(`c${k}`), v(`lin${k}`))};`;
    const abMix = `color-mix(in srgb, color(from ${v(`m${k}`)} srgb r g b / none), color(from ${v(`e${k}`)} srgb none none none / calc(0.5 + 0.5 * clamp(0, sign(-1 * b), 1))))`;
    const abDecl = `${p}ab${k}: color(from ${abMix} srgb calc((2 * alpha - 1) * b + (2 - 2 * alpha) * r) calc((2 * alpha - 1) * g + (2 - 2 * alpha) * b) 0 / 1);`;
    const ffMix = `color-mix(in srgb, color(from ${v(`ff${prev}`)} srgb r g none / 1), color(from ${v(`e${k}`)} srgb none none b / none))`;
    const gr = `clamp(0, sign(-1 * b), 1)`;
    const ffDecl = `${p}ff${k}: color(from ${ffMix} srgb calc(${gr} * b + (1 - ${gr}) * 0.7 * r) calc(${gr} * 0.7 * g + (1 - ${gr}) * b) 0 / 1);`;
    return [mDecl, cDecl, lDecl, eDecl, abDecl, ffDecl].join('\n  ');
  }).join('\n  ');

  const tfinMix = `color-mix(in srgb, color(from ${v('ff0')} srgb r g none / 1), color(from ${v(`ab${steps}`)} srgb none none g / none))`;
  const tfinDecl = `${p}tfin: color(from ${tfinMix} srgb 0 0 calc((1 - clamp(0, sign(r) + 1, 1)) * (clamp(0, sign(-1 * g) + 1, 1) + (1 - clamp(0, sign(-1 * g) + 1, 1)) * b)) / 1);`;

  return `${props}
${cls} {
  ${initDecls.join('\n  ')}
  ${p}cinit0: ${candAtZero};
  ${p}cinit1: ${candAtOne};
  ${p}linit0: color(from ${v('cinit0')} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);
  ${p}linit1: color(from ${v('cinit1')} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);
  ${p}f0: ${evalResidual(v('cinit0'), v('linit0'))};
  ${p}f1: ${evalResidual(v('cinit1'), v('linit1'))};
  ${p}ab0: color(srgb 0 1 0 / 1);
  ${p}ff0: color-mix(in srgb, color(from ${v('f0')} srgb b none 0 / 1), color(from ${v('f1')} srgb none b 0 / none));
  ${stepDecls}
  ${tfinDecl}
  ${outProp}: ${candFromB(v('tfin'))};
  ${extraOutDecls.join('\n  ')}
}`;
}

// =============================================================================
// 4. Universal Compiler 2: Generalized N-Dimensional Lyapunov-Monotone Ring (`d1Ring`, D = 1)
// =============================================================================
// Minimizes an arbitrary N-dimensional objective J(u_0, ..., u_{N-1}) on ONE bare DOM element (0 children,
// 0 @container, 0 resting CSSTransitions, warm-start live auto-rearm on any input mutation):
//   - Provide either `evalAction(coords, i)` returning an `oklab` `<color>` whose `l` channel is cost, OR
//     `evalCost(coords, i)` returning a plain CSS numeric cost expression (auto-wrapped in `oklab(...)`)!
export function d1Ring({
  cls,
  prefix: p,
  dims,
  start,
  actions,
  penalty = 0.0005,
  stepMs = 16,
  extraProps = [],
  initDecls = [],
  evalAction,
  evalCost,
  outDecls = [],
  untouchedText = false,
} = {}) {
  const totalStates = dims.reduce((a, b) => a * b, 1);
  if (totalStates > W16) throw new RangeError(`ctx/simd: d1Ring ${totalStates} states exceeds ${W16}`);
  if (!Array.isArray(actions) || actions.length < 2 || actions.length > 15) {
    throw new RangeError(`ctx/simd: d1Ring actions length ${actions?.length} must be in 2..15`);
  }
  const v = (n) => `var(${p}${n})`;
  const kf = p.replace(/^-+|-+$/g, '');

  const strides = dims.map((_, d) => dims.slice(d + 1).reduce((a, b) => a * b, 1));
  const startIdx = start.reduce((acc, u, d) => acc + u * strides[d], 0);

  // Balanced binary tournament min of two oklab(cost, actionIdx, 0) colors; prefers first on tie
  const minPair = (cA, cB) => {
    const m = `color-mix(in oklab, oklab(from ${cA} l a none / 1), oklab(from ${cB} none none l / none))`;
    const mix = `color-mix(in oklab, oklab(from ${m} calc(min(l, b)) a none / calc(0.5 + 0.5 * clamp(0, sign(l - b), 1))), oklab(from ${cB} none none a / none))`;
    return `oklab(from ${mix} l calc((2 * alpha - 1) * b + (2 - 2 * alpha) * a) 0 / 1)`;
  };

  const tourProps = [];
  const tourDecls = [];
  let layer = actions.map((_, i) => v(`c${i}`));
  let tIdx = 0;
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      if (i + 1 < layer.length) {
        const name = `t${tIdx++}`;
        tourProps.push(`@property ${p}${name} { syntax: '<color>'; inherits: false; initial-value: transparent; }`);
        tourDecls.push(`${p}${name}: ${minPair(layer[i], layer[i + 1])};`);
        next.push(v(name));
      } else {
        next.push(layer[i]);
      }
    }
    layer = next;
  }
  const winnerVar = layer[0];

  const coordProps = dims.flatMap((_, d) => [
    `@property ${p}u${d}  { syntax: '<integer>'; inherits: true; initial-value: ${start[d]}; }`,
    `@property ${p}u${d}a { syntax: '<integer>'; inherits: true; initial-value: ${start[d]}; }`,
  ]);

  const props = [
    ...extraProps,
    `@property ${p}nb    { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@property ${p}fb    { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@property ${p}na    { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@property ${p}fa    { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@property ${p}fx    { syntax: '<number>'; inherits: false; initial-value: ${H16}; }`,
    `@property ${p}ib    { syntax: '<integer>'; inherits: true; initial-value: ${startIdx}; }`,
    `@property ${p}ia    { syntax: '<integer>'; inherits: true; initial-value: ${startIdx}; }`,
    ...coordProps,
    `@property ${p}act   { syntax: '<integer>'; inherits: true; initial-value: 15; }`,
    `@property ${p}ready { syntax: '<integer>'; inherits: true; initial-value: 0; }`,
    `@property ${p}nidx  { syntax: '<integer>'; inherits: true; initial-value: ${startIdx}; }`,
    `@property ${p}mout  { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    ...actions.map((_, i) => `@property ${p}c${i} { syntax: '<color>'; inherits: false; initial-value: transparent; }`),
    ...tourProps,
  ].join('\n');

  const decodeDecls = dims.flatMap((dim, d) => {
    const s = strides[d];
    const dec = (src) => (s === 1 ? `mod(${src}, ${dim})` : `mod(round(down, ${src} / ${s}), ${dim})`);
    return [`${p}u${d}: ${dec(v('ib'))};`, `${p}u${d}a: ${dec(v('ia'))};`];
  });

  const actDecls = actions.map((deltas, i) => {
    const coords = dims.map((dim, d) => (deltas[d] ? `clamp(0, ${v(`u${d}`)} + (${deltas[d]}), ${dim - 1})` : v(`u${d}`)));
    const pen = i === 0 ? '' : ` + ${penalty}`;
    if (typeof evalCost === 'function') {
      return `${p}c${i}: oklab(calc((${evalCost(coords, i)})${pen}) ${i} 0 / 1);`;
    }
    return `${p}c${i}: oklab(from ${evalAction(coords, i)} calc(l${pen}) ${i} 0 / 1);`;
  });

  const eq = (n) => `(1 - min(1, abs(${v('act')} - ${n})))`;
  const nextCoordExprs = dims.map((dim, d) => {
    const terms = [];
    for (let i = 1; i < actions.length; i++) {
      if (actions[i][d] !== 0) terms.push(`(${actions[i][d]}) * ${eq(i)}`);
    }
    const delta = terms.length ? terms.join(' + ') : '0';
    return `clamp(0, ${v(`u${d}a`)} + ${delta}, ${dim - 1})${strides[d] > 1 ? ` * ${strides[d]}` : ''}`;
  });

  const beforeShape = untouchedText
    ? `shape-outside: conic-gradient(from 0deg at 0px 24px, transparent 0deg 90deg, oklab(from ${v('mout')} 0 0 0 / calc(0.5 + 0.5 * alpha)) 90deg, oklab(from ${v('mout')} 0 0 0 / calc(0.5 * alpha)) 180deg, transparent 180deg);`
    : `shape-outside: linear-gradient(to right, oklab(from ${v('mout')} 0 0 0 / calc(0.5 + 0.5 * alpha)) 0%, oklab(from ${v('mout')} 0 0 0 / calc(0.5 * alpha)) 100%);`;

  const hostBox = untouchedText
    ? `position: relative; overflow: hidden; min-width: 280px;`
    : `position: relative; overflow: hidden; width: 320px; height: 24px; font-size: 0; line-height: 1px;`;

  return `${props}
@keyframes ${kf}-kb { entry 0% { ${p}nb: ${W16}; } exit 0% { ${p}nb: 0; } entry 100% { ${p}fb: ${W16}; } to { ${p}fb: 0; } }
@keyframes ${kf}-ka { entry 0% { ${p}na: ${W16}; } exit 0% { ${p}na: 0; } entry 100% { ${p}fa: ${W16}; } to { ${p}fa: 0; } }
@keyframes ${kf}-kf { entry 0% { ${p}fx: ${W16}; } exit 0% { ${p}fx: 0; } }
${cls} {
  ${hostBox}
  timeline-scope: ${p}tlb, ${p}tla, ${p}tlf;
  animation: ${kf}-kb auto linear both, ${kf}-ka auto linear both, ${kf}-kf auto linear both;
  animation-timeline: ${p}tlb, ${p}tla, ${p}tlf;
  ${p}ib: max(0, round(${v('fb')} - ${v('nb')}) - 1);
  ${p}ia: max(0, round(${v('fa')} - ${v('na')}) - 1);
  ${decodeDecls.join('\n  ')}
  ${p}act: clamp(0, round((${v('fx')} - ${H16} - 8) / 16), ${actions.length - 1});
  ${p}ready: calc(1 - min(1, abs(${v('ia')} - ${v('ib')})));
  ${initDecls.join('\n  ')}
  ${actDecls.join('\n  ')}
  ${tourDecls.join('\n  ')}
  ${p}mout: oklab(from ${winnerVar} 0 0 0 / calc((round(a) + 0.5) / 16));
  ${p}nidx: calc((1 - ${v('ready')}) * ${v('ib')} + ${v('ready')} * (${nextCoordExprs.join(' + ')}));
  ${outDecls.join('\n  ')}
}
${cls}::before {
  content: ""; float: left; width: 256px;
  height: calc((${v('nidx')} + 1) * 1px);
  transition: height ${stepMs}ms step-end;
  ${beforeShape}
  shape-image-threshold: 0.5;
  view-timeline-name: ${p}tlb; view-timeline-axis: block;
  view-timeline-inset: -${H16}px calc(100% - ${H16}px);
}
${cls}::after {
  content: ""; display: inline-block; vertical-align: top; width: 1px;
  height: calc((${v('ib')} + 1) * 1px);
  transition: height ${stepMs}ms step-end;
  view-timeline-name: ${p}tlf, ${p}tla; view-timeline-axis: inline, block;
  view-timeline-inset: -${H16}px calc(100% - ${H16}px);
}`;
}
