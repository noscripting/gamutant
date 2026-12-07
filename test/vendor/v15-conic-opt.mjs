
// Generalized Color-Space Extractor, and 2D Forward-Mode Auto-Diff Full 2x2 Levenberg-Marquardt /
// Gauss-Newton Optimizer Compiler.
//

// one bare <div>, 0 children, 0 @container, 0 UA forks, 0 resting CSSTransitions):
//   1. `conicBus2D`: reusable 8-bit/shot dual-wedge conic-gradient color-to-layout bus primitive (`::before`
//      top: 0 always to avoid Firefox shape-outside shift; `::after` 24px x 1px anti-sliver marker).
//   2. `d1ExtractColor`: general D = 1 live `<color>` -> 3-channel 8-bit numeric extractor for any CSS Color 4
//      space (`srgb`, `display-p3`, `a98-rgb`, `rec2020`, `oklab`, `xyz-d65`, etc.) with live auto-rearm.
//   3. `d1GaussNewton2D`: general D = 1 2D nonlinear least-squares / root solver. Compiles any user-provided
//      declarative residual vector `residuals(env, d) -> [r_0, ..., r_{M-1}]` into 3-lane `<color>` forward-mode
//      dual jets `(val, df/dx, df/dy)` (zero hand-written derivatives!), assembles the full coupled 2x2 normal
//      equations `(J^T J + lambda*I) delta = -J^T r`, solves the exact 2x2 matrix inverse in CSS, and transmits
//      225 simultaneous signed 2D jump vectors `(du, dv) in [-7..+7]^2` per tick over `conicBus2D` with
//      warm-start live auto-rearm and 0 rest CSSTransitions across Chrome 158, WebKit 26.4, and Firefox 161.
// SPDX-License-Identifier: MIT
import { vec4, vswizzle, vpack3, vpair2, vadd, vsub, vscale } from './v25-simd.mjs';

const W = 65536;
const H = W / 2;
const S = 224; // stride in px; bus uses y in [64..192] and x in [0..169], both strictly < 224

const ident = (s) => {
  if (!/^[a-zA-Z][\w-]*$/.test(s)) throw new RangeError(`ctx/conic-opt: "${s}" is not a valid CSS identifier`);
  return s;
};

// =============================================================================
// 1. Reusable Dual-Wedge 2D Conic-Gradient Color-to-Layout Bus (8 bits/shot)
// =============================================================================
export function conicBus2D({
  encVar,
  prefix: p,
  naVar = `var(${p}na)`,
  fxVar = `var(${p}fx)`,
  modX = false,
} = {}) {
  const v = (n) => `var(${p}${n})`;
  const shapeDecl = `shape-outside: conic-gradient(from 90deg at 0px 0px,
    rgb(0 0 0 / 1) 0deg,
    rgb(0 0 0 / 1) 14.0362deg,
    color(from ${encVar} srgb 0 0 0 / calc(0.5 + 0.5 * r)) 14.0362deg,
    color(from ${encVar} srgb 0 0 0 / calc(0.5 * r)) 36.8699deg,
    transparent 36.8699deg,
    transparent 45deg,
    color(from ${encVar} srgb 0 0 0 / calc(0.5 * g)) 45deg,
    color(from ${encVar} srgb 0 0 0 / calc(0.5 + 0.5 * g)) 90deg,
    transparent 90deg);
  shape-image-threshold: 0.5;`;

  // Encode two 4-bit integers q0, q1 in [0..15] into pre-warped conic angles inside an srgb <color>
  const encodeFromColor = (srcColor, q0Expr = 'r', q1Expr = 'g') =>
    `color(from ${srcColor} srgb
    calc((atan((64 + 128 * ((${q0Expr} + 0.5) / 16)) / 256) / 1deg - 14.03624347) / 22.83365418)
    calc((atan(0.88 * ((${q1Expr} + 0.5) / 16)) / 1deg) / 45)
    0 / 1)`;

  const bxExpr = modX ? `mod(max(0, round(${fxVar} - ${H})), ${S})` : `calc(${fxVar} - ${H})`;
  const decodeDecls = (maxQ = 15) => [
    `${p}by: mod(max(0, round(${naVar} - ${H})), ${S});`,
    `${p}bx: ${bxExpr};`,
    `${p}q0: clamp(0, round(down, (${v('by')} + 3 - 64) / 128 * 16), ${maxQ});`,
    `${p}q1: clamp(0, round(down, ${v('bx')} / max(1, ${v('by')}) / 0.88 * 16), ${maxQ});`,
  ];

  return { W, H, S, shapeDecl, encodeFromColor, decodeDecls };
}

// =============================================================================
// 2. Generalized Single-Element (D = 1) Live <color> 3-Channel Extractor
// =============================================================================
const SPACE_SPECS = {
  srgb:          { fn: 'color', space: 'srgb',          chans: ['r', 'g', 'b'], ranges: [[0, 1], [0, 1], [0, 1]] },
  'srgb-linear': { fn: 'color', space: 'srgb-linear',   chans: ['r', 'g', 'b'], ranges: [[0, 1], [0, 1], [0, 1]] },
  'display-p3':  { fn: 'color', space: 'display-p3',    chans: ['r', 'g', 'b'], ranges: [[0, 1], [0, 1], [0, 1]] },
  'a98-rgb':     { fn: 'color', space: 'a98-rgb',       chans: ['r', 'g', 'b'], ranges: [[0, 1], [0, 1], [0, 1]] },
  rec2020:       { fn: 'color', space: 'rec2020',       chans: ['r', 'g', 'b'], ranges: [[0, 1], [0, 1], [0, 1]] },
  'xyz-d65':     { fn: 'color', space: 'xyz-d65',       chans: ['x', 'y', 'z'], ranges: [[0, 1], [0, 1], [0, 1.1]] },
  oklab:         { fn: 'oklab', space: 'oklab',         chans: ['l', 'a', 'b'], ranges: [[0, 1], [-0.4, 0.4], [-0.4, 0.4]] },
};

export function d1ExtractColor({
  cls = '.conic-extract',
  prefix: p = '--ce-',
  space = 'srgb',
  ranges = null,
  inProp = '--gamut-in',
  outProps = ['--gamut-c0', '--gamut-c1', '--gamut-c2'],
  byteProps = null,
  stepMs = 20,
  broken = false,
} = {}) {
  const spec = SPACE_SPECS[space];
  if (!spec) throw new RangeError(`ctx/conic-opt: unsupported space "${space}" (${Object.keys(SPACE_SPECS).join(', ')})`);
  const doms = ranges ?? spec.ranges;
  const v = (n) => `var(${p}${n})`;
  const kf = p.replace(/^-+|-+$/g, '');
  const bus = conicBus2D({ encVar: v('enc'), prefix: p, modX: true });

  const normByte = (ch, [lo, hi]) => {
    const span = hi - lo;
    const shifted = lo === 0 ? ch : lo < 0 ? `(${ch} + ${-lo})` : `(${ch} - ${lo})`;
    return `round(clamp(0, ${shifted} / ${span}, 1) * 255)`;
  };
  const b0 = normByte(spec.chans[0], doms[0]);
  const b1 = normByte(spec.chans[1], doms[1]);
  const b2 = normByte(spec.chans[2], doms[2]);

  const fromOpen = spec.fn === 'oklab'
    ? `oklab(from var(${inProp})`
    : `color(from var(${inProp}) ${spec.space}`;
  const packedSrc = spec.fn === 'oklab'
    ? `color(from ${fromOpen} calc((1 - min(1, ${v('tb')})) * ${b0} / 255 + (1 - min(1, abs(${v('tb')} - 1))) * ${b1} / 255 + (1 - min(1, abs(${v('tb')} - 2))) * ${b2} / 255 + clamp(0, ${v('tb')} - 2, 1) * min(1, abs(${b0} - ${v('c0')}) + abs(${b1} - ${v('c1')}) + abs(${b2} - ${v('c2')}))) 0 0 / 1) srgb calc(r * 255) 0 0 / 1)`
    : `${fromOpen} calc((1 - min(1, ${v('tb')})) * ${b0} + (1 - min(1, abs(${v('tb')} - 1))) * ${b1} + (1 - min(1, abs(${v('tb')} - 2))) * ${b2} + clamp(0, ${v('tb')} - 2, 1) * 255 * min(1, abs(${b0} - ${v('c0')}) + abs(${b1} - ${v('c1')}) + abs(${b2} - ${v('c2')}))) 0 0 / 1)`;
  // For oklab, avoid color(from oklab...) gamma conversion: map directly via oklab l channel (0..1) -> byte = round(l * 255)!
  const encExpr = spec.fn === 'oklab'
    ? `color(from ${fromOpen} calc(((1 - min(1, ${v('tb')})) * ${b0} + (1 - min(1, abs(${v('tb')} - 1))) * ${b1} + (1 - min(1, abs(${v('tb')} - 2))) * ${b2} + clamp(0, ${v('tb')} - 2, 1) * 255 * min(1, abs(${b0} - ${v('c0')}) + abs(${b1} - ${v('c1')}) + abs(${b2} - ${v('c2')}))) / 255) 0 0 / 1) srgb calc((atan((64 + 128 * ((round(down, round(r * 255) / 16) + 0.5) / 16)) / 256) / 1deg - 14.03624347) / 22.83365418) calc((atan(0.88 * ((mod(round(r * 255), 16) + 0.5) / 16)) / 1deg) / 45) 0 / 1)`
    : null;
  // Wait: oklab(l, 0, 0) converted to srgb has l^3 -> OETF(l^3), NOT l! To keep oklab byte lossless in r,
  // simply pass l = OETF_inv? No — compute the pre-warped angles INSIDE oklab(from var(--in) ...) directly into srgb!
  // WAIT: inside oklab(from var(--in) ...), we can't output srgb directly without 1 extra color(from ...),
  // UNLESS we store the 0..1 pre-warped angles directly in oklab(l, a, b) -> NO, alpha IS LINEAR [0,1] in EVERY space!!
  // Better yet: extract raw byte into a single srgb-linear-safe channel via `oklab(from ... l 0 0 / calc(byte / 255))` ->
  // `color(from ... srgb calc(alpha * 255) 0 0 / 1)`! ALPHA IS NEVER GAMMA-CONVERTED BETWEEN ANY TWO SPACES!!
  const byteAlphaColor = `${fromOpen} 0 0 0 / calc(((1 - min(1, ${v('tb')})) * ${b0} + (1 - min(1, abs(${v('tb')} - 1))) * ${b1} + (1 - min(1, abs(${v('tb')} - 2))) * ${b2} + clamp(0, ${v('tb')} - 2, 1) * 255 * min(1, abs(${b0} - ${v('c0')}) + abs(${b1} - ${v('c1')}) + abs(${b2} - ${v('c2')}))) / 255))`;
  const encFinal = `color(from ${byteAlphaColor} srgb
    calc((atan((64 + 128 * ((round(down, round(alpha * 255) / 16) + 0.5) / 16)) / 256) / 1deg - 14.03624347) / 22.83365418)
    calc((atan(0.88 * ((mod(round(alpha * 255), 16) + 0.5) / 16)) / 1deg) / 45)
    0 / 1)`;
  void packedSrc; void encExpr;

  const byteShift = broken ? ' + 17' : '';
  const denorm = (cVar, [lo, hi]) => {
    const span = hi - lo;
    const scaled = `(${cVar}${byteShift}) / 255 * ${span}`;
    return lo === 0 ? `calc(${scaled})` : `calc(${lo} + ${scaled})`;
  };

  const extraByteProps = byteProps
    ? byteProps.map((bp) => `@property ${bp} { syntax: '<integer>'; inherits: true; initial-value: 0; }`)
    : [];
  const extraByteDecls = byteProps
    ? byteProps.map((bp, i) => `${bp}: calc(${v(`c${i}`)}${byteShift});`)
    : [];

  return `@property ${inProp} { syntax: '<color>'; inherits: true; initial-value: rgb(0 0 0); }
${outProps.map((op) => `@property ${op} { syntax: '<number>'; inherits: true; initial-value: 0; }`).join('\n')}
${extraByteProps.join('\n')}
@property ${p}nb    { syntax: '<number>'; inherits: false; initial-value: ${H}; }
@property ${p}fb    { syntax: '<number>'; inherits: false; initial-value: ${H + S}; }
@property ${p}na    { syntax: '<number>'; inherits: false; initial-value: ${H + S}; }
@property ${p}fx    { syntax: '<number>'; inherits: false; initial-value: ${H}; }
@property ${p}hb    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}ta    { syntax: '<integer>'; inherits: true; initial-value: 1; }
@property ${p}la    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}tb    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}ticka { syntax: '<integer>'; inherits: true; initial-value: 1; }
@property ${p}c0    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}ghi   { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}glo   { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}c1    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}c2    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}by    { syntax: '<number>'; inherits: true; initial-value: 0; }
@property ${p}bx    { syntax: '<number>'; inherits: true; initial-value: 0; }
@property ${p}q0    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}q1    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}byte  { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}rearm { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}nh    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}nta   { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}nla   { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}enc   { syntax: '<color>'; inherits: true; initial-value: transparent; }

@keyframes ${kf}-kb { entry 0% { ${p}nb: ${W}; } exit 0% { ${p}nb: 0; } entry 100% { ${p}fb: ${W}; } to { ${p}fb: 0; } }
@keyframes ${kf}-ka { entry 0% { ${p}na: ${W}; } exit 0% { ${p}na: 0; } }
@keyframes ${kf}-kf { entry 0% { ${p}fx: ${W}; } exit 0% { ${p}fx: 0; } }

${cls} {
  position: relative; overflow: hidden; width: 256px; height: 24px; font-size: 0; line-height: 1px;
  timeline-scope: ${p}tlb, ${p}tla, ${p}tlf;
  animation: ${kf}-kb auto linear both, ${kf}-ka auto linear both, ${kf}-kf auto linear both;
  animation-timeline: ${p}tlb, ${p}tla, ${p}tlf;

  ${p}hb: clamp(0, round(${v('fb')} - ${v('nb')}) - ${S}, 12799);
  ${p}tb: calc(clamp(0, sign(${v('hb')}), 1) + clamp(0, sign(${v('hb')} - 511), 1) + clamp(0, sign(${v('hb')} - 4607), 1) + clamp(0, sign(${v('hb')} - 8703), 1));
  ${p}c0: calc((1 - min(1, abs(${v('tb')} - 1))) * max(0, ${v('hb')} - 1) + (1 - min(1, abs(${v('tb')} - 2))) * round(down, max(0, ${v('hb')} - 512) / 16) + (1 - min(1, abs(${v('tb')} - 3))) * round(down, max(0, ${v('hb')} - 4608) / 16) + (1 - min(1, abs(${v('tb')} - 4))) * round(down, max(0, ${v('hb')} - 8704) / 16));
  ${p}ghi: calc((1 - min(1, abs(${v('tb')} - 2))) * mod(max(0, ${v('hb')} - 512), 16) + (1 - min(1, abs(${v('tb')} - 3))) * mod(max(0, ${v('hb')} - 4608), 16) + (1 - min(1, abs(${v('tb')} - 4))) * mod(max(0, ${v('hb')} - 8704), 16));

  ${p}ta: clamp(0, round(down, (${v('na')} - ${H}) / ${S}), 67);
  ${p}la: clamp(0, round(down, (${v('fx')} - ${H}) / ${S}), 63);
  ${p}ticka: min(4, ${v('ta')});
  ${bus.decodeDecls(15).join('\n  ')}
  ${p}byte: calc(${v('q0')} * 16 + ${v('q1')});
  ${p}glo: mod(${v('la')}, 16);
  ${p}c1: calc(${v('ghi')} * 16 + ${v('glo')});
  ${p}c2: calc(clamp(0, ${v('ta')} - 4, 63) * 4 + round(down, ${v('la')} / 16));
  ${p}enc: ${encFinal};
  ${p}rearm: calc((1 - min(1, abs(${v('tb')} - 4))) * (1 - min(1, abs(${v('ticka')} - 4))) * clamp(0, sign(${v('q0')} - 7), 1));

  ${p}nh: calc(
    (1 - min(1, ${v('tb')} + ${v('ticka')})) * (1 + ${v('byte')})
    + (1 - min(1, abs(${v('tb')} - 1) + abs(${v('ticka')} - 2))) * (512 + ${v('c0')} * 16 + round(down, ${v('byte')} / 16))
    + (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 4))) * (4608 + ${v('c0')} * 16 + ${v('ghi')})
    + (1 - min(1, abs(${v('tb')} - 3) + abs(${v('ticka')} - 4))) * (8704 + ${v('c0')} * 16 + ${v('ghi')})
    + (1 - min(1, abs(${v('tb')} - 4) + abs(${v('ticka')} - 4))) * ((1 - ${v('rearm')}) * ${v('hb')})
    + (1 - (1 - min(1, ${v('tb')} + ${v('ticka')})) - (1 - min(1, abs(${v('tb')} - 1) + abs(${v('ticka')} - 2))) - (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 4))) - (1 - min(1, abs(${v('tb')} - 3) + abs(${v('ticka')} - 4))) - (1 - min(1, abs(${v('tb')} - 4) + abs(${v('ticka')} - 4)))) * ${v('hb')}
  );
  ${p}nta: calc(
    (1 - min(1, abs(${v('tb')} - 1) + ${v('ticka')})) * 1
    + (1 - min(1, abs(${v('tb')} - 1) + abs(${v('ticka')} - 1))) * 2
    + (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 2))) * 3
    + (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 3))) * (4 + round(down, ${v('byte')} / 4))
    + (1 - (1 - min(1, ${v('tb')})) - (1 - min(1, abs(${v('tb')} - 1) + ${v('ticka')})) - (1 - min(1, abs(${v('tb')} - 1) + abs(${v('ticka')} - 1))) - (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 2))) - (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 3)))) * ${v('ta')}
  );
  ${p}nla: calc(
    (1 - min(1, abs(${v('tb')} - 1) + abs(${v('ticka')} - 1))) * mod(${v('byte')}, 16)
    + (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 3))) * (mod(${v('byte')}, 4) * 16 + ${v('glo')})
    + (1 - (1 - min(1, ${v('tb')})) - (1 - min(1, abs(${v('tb')} - 1) + abs(${v('ticka')} - 1))) - (1 - min(1, abs(${v('tb')} - 2) + abs(${v('ticka')} - 3)))) * ${v('la')}
  );

  ${outProps[0]}: ${denorm(v('c0'), doms[0])};
  ${outProps[1]}: ${denorm(v('c1'), doms[1])};
  ${outProps[2]}: ${denorm(v('c2'), doms[2])};
  ${extraByteDecls.join('\n  ')}
}
${cls}::before {
  content: ""; float: left; width: 256px;
  height: calc((${v('nh')} + ${S}) * 1px);
  transition: height ${stepMs}ms step-end;
  ${bus.shapeDecl}
  view-timeline-name: ${p}tlb; view-timeline-axis: block;
  view-timeline-inset: -${H}px calc(100% - ${H}px);
}
${cls}::after {
  content: ""; display: inline-block; vertical-align: top; position: relative; width: 24px; height: 1px;
  top: calc(${v('nta')} * ${S}px);
  left: calc(${v('nla')} * ${S}px);
  transition: top ${stepMs}ms step-end, left ${stepMs}ms step-end;
  view-timeline-name: ${p}tlf, ${p}tla; view-timeline-axis: inline, block;
  view-timeline-inset: -${H}px calc(100% - ${H}px);
}`;
}

// =============================================================================
// 3. Universal D = 1 2D Forward-Mode Auto-Diff + Full 2x2 Gauss-Newton Compiler
// =============================================================================
// Dual-number JS evaluator (mirrors the exact CSS jet algebra for instant oracle verification)
export function evalDual2DResidualsJs(residualsFn, { x, y, params = {} }) {
  const mk = (v, dx = 0, dy = 0) => [v, dx, dy];
  const d = {
    c: (val) => mk(Number(val), 0, 0),
    param: (name) => mk(Number(params[name] ?? 0), 0, 0),
    add: (a, b) => mk(a[0] + b[0], a[1] + b[1], a[2] + b[2]),
    sub: (a, b) => mk(a[0] - b[0], a[1] - b[1], a[2] - b[2]),
    scale: (a, k) => mk(a[0] * k, a[1] * k, a[2] * k),
    neg: (a) => mk(-a[0], -a[1], -a[2]),
    mul: (a, b) => mk(a[0] * b[0], a[1] * b[0] + a[0] * b[1], a[2] * b[0] + a[0] * b[2]),
    recip: (a) => {
      const inv = 1 / a[0];
      const inv2 = -inv * inv;
      return mk(inv, a[1] * inv2, a[2] * inv2);
    },
    div: (a, b) => d.mul(a, d.recip(b)),
    sq: (a) => mk(a[0] * a[0], 2 * a[0] * a[1], 2 * a[0] * a[2]),
    cube: (a) => mk(a[0] ** 3, 3 * a[0] * a[0] * a[1], 3 * a[0] * a[0] * a[2]),
    sqrt: (a) => {
      const s = Math.sqrt(Math.max(1e-8, a[0]));
      return mk(s, a[1] / (2 * s), a[2] / (2 * s));
    },
    sin: (a) => mk(Math.sin(a[0]), Math.cos(a[0]) * a[1], Math.cos(a[0]) * a[2]),
    cos: (a) => mk(Math.cos(a[0]), -Math.sin(a[0]) * a[1], -Math.sin(a[0]) * a[2]),
    exp: (a) => {
      const e = Math.exp(a[0]);
      return mk(e, e * a[1], e * a[2]);
    },
    log: (a) => mk(Math.log(Math.max(1e-8, a[0])), a[1] / Math.max(1e-8, a[0]), a[2] / Math.max(1e-8, a[0])),
  };
  return residualsFn({ x: mk(x, 1, 0), y: mk(y, 0, 1) }, d);
}

// Brute-force global optimum oracle over the discrete dims[0] x dims[1] grid minimizing ||r(x, y)||_2
export function solveGridOracle2D(residualsFn, { dims = [80, 80], domains = [[0, 1], [0, 1]], params = {} }) {
  const [nu, nv] = dims;
  const [[x0, x1], [y0, y1]] = domains;
  let bestErr = Infinity;
  let best = { u: 0, v: 0, x: x0, y: y0, err: Infinity };
  for (let u = 0; u < nu; u++) {
    const x = x0 + (x1 - x0) * (u / (nu - 1));
    for (let v = 0; v < nv; v++) {
      const y = y0 + (y1 - y0) * (v / (nv - 1));
      const rs = evalDual2DResidualsJs(residualsFn, { x, y, params });
      let s = 0;
      for (const r of rs) s += r[0] * r[0];
      const err = Math.sqrt(s);
      if (err < bestErr) {
        bestErr = err;
        best = { u, v, x, y, err };
      }
    }
  }
  return best;
}

export function d1GaussNewton2D({
  cls,
  prefix: p,
  dims = [80, 80],
  domains = [[0, 1], [0, 1]],
  start = null,
  params = [],
  residuals,
  lambda = 0.004,
  damping = 0.72,
  deadzone = 0.48,
  stepMs = 20,
  extraProps = [],
  initDecls = [],
  outProps = null,
  outDecls = [],
  broken = false,
} = {}) {
  const [nu, nv] = dims;
  const area = nu * nv;
  if (area * 2 > 16000) {
    throw new RangeError(`ctx/conic-opt: d1GaussNewton2D dims ${nu}x${nv} (${area} states) exceeds 8,000-state zero-shift limit`);
  }
  if (typeof residuals !== 'function') {
    throw new TypeError('ctx/conic-opt: d1GaussNewton2D requires residuals(env, d) returning an array of dual jets');
  }
  const [[x0, x1], [y0, y1]] = domains;
  const spanX = x1 - x0;
  const spanY = y1 - y0;
  const su = start ? start[0] : Math.floor(nu / 2);
  const sv = start ? start[1] : Math.floor(nv / 2);
  const startIdx = su * nv + sv;
  const v = (n) => `var(${p}${n})`;
  const kf = p.replace(/^-+|-+$/g, '');
  ident(kf);
  const bus = conicBus2D({ encVar: v('enc'), prefix: p });

  // Build SSA steps for 3-lane <color> forward-mode dual jets (r = val, g = df/dx, b = df/dy)
  const jetSteps = [];
  let tmpIdx = 0;
  const emit = (expr) => {
    const name = `j${tmpIdx++}`;
    jetSteps.push({ name, expr });
    return { expr: v(name), isConst: false, val: null };
  };
  const asExpr = (node) => (typeof node === 'string' ? node : node.expr);
  const isConst = (node) => Boolean(node && typeof node === 'object' && node.isConst);

  const paramMap = new Map();
  const paramPropDecls = [];
  for (const pm of params) {
    const name = typeof pm === 'string' ? pm : pm.name;
    const cssProp = (typeof pm === 'object' && pm.prop) || `--${kf}-${name}`;
    const cssExpr = (typeof pm === 'object' && pm.expr) || `var(${cssProp})`;
    const initial = (typeof pm === 'object' && pm.initial !== undefined) ? pm.initial : 0;
    const register = !(typeof pm === 'object' && pm.register === false);
    if (register) {
      paramPropDecls.push(`@property ${cssProp} { syntax: '<number>'; inherits: true; initial-value: ${initial}; }`);
    }
    paramMap.set(name, cssExpr);
  }

  // Seed (x, 1, 0) and (y, 0, 1)
  const vx = emit(vec4(v('x'), 1, 0, 1));
  const vy = emit(vec4(v('y'), 0, 1, 1));

  const sd = {
    c: (val) => {
      const n = Number(val);
      return { expr: vec4(n, 0, 0, 1), isConst: true, val: n };
    },
    param: (name) => {
      const cssExpr = paramMap.get(name);
      if (!cssExpr) throw new RangeError(`ctx/conic-opt: unknown param "${name}"`);
      return emit(vec4(cssExpr, 0, 0, 1));
    },
    add: (a, b) => {
      if (isConst(a) && isConst(b)) return sd.c(a.val + b.val);
      if (isConst(b)) return emit(vswizzle(asExpr(a), [`r + (${b.val})`, 'g', 'b', '1']));
      if (isConst(a)) return emit(vswizzle(asExpr(b), [`(${a.val}) + r`, 'g', 'b', '1']));
      return emit(vadd(asExpr(a), asExpr(b)));
    },
    sub: (a, b) => {
      if (isConst(a) && isConst(b)) return sd.c(a.val - b.val);
      if (isConst(b)) return emit(vswizzle(asExpr(a), [`r - (${b.val})`, 'g', 'b', '1']));
      if (isConst(a)) return emit(vswizzle(asExpr(b), [`(${a.val}) - r`, '-1 * g', '-1 * b', '1']));
      return emit(vsub(asExpr(a), asExpr(b)));
    },
    scale: (a, k) => (isConst(a) ? sd.c(a.val * Number(k)) : emit(vscale(asExpr(a), Number(k)))),
    neg: (a) => (isConst(a) ? sd.c(-a.val) : emit(vscale(asExpr(a), -1))),
    mul: (a, b) => {
      if (isConst(a) && isConst(b)) return sd.c(a.val * b.val);
      if (isConst(b)) return emit(vscale(asExpr(a), b.val));
      if (isConst(a)) return emit(vscale(asExpr(b), a.val));
      const ae = asExpr(a), be = asExpr(b);
      const mulCh = (ca, cb) => `color(from ${vpair2(ae, be, { chA: ca, chB: cb })} srgb calc(r * g) 0 0 / 1)`;
      const p1 = emit(vpack3(mulCh('r', 'r'), mulCh('g', 'r'), mulCh('b', 'r')));
      const p2 = emit(vpack3('color(srgb 0 0 0 / 1)', mulCh('r', 'g'), mulCh('r', 'b')));
      return emit(vadd(asExpr(p1), asExpr(p2)));
    },
    recip: (a) => (isConst(a) ? sd.c(1 / a.val) : emit(vswizzle(asExpr(a), ['1 / r', '-1 * g / (r * r)', '-1 * b / (r * r)', '1']))),
    div: (a, b) => {
      if (isConst(a) && isConst(b)) return sd.c(a.val / b.val);
      if (isConst(b)) return emit(vscale(asExpr(a), 1 / b.val));
      return sd.mul(a, sd.recip(b));
    },
    sq: (a) => (isConst(a) ? sd.c(a.val * a.val) : emit(vswizzle(asExpr(a), ['r * r', '2 * r * g', '2 * r * b', '1']))),
    cube: (a) => (isConst(a) ? sd.c(a.val ** 3) : emit(vswizzle(asExpr(a), ['r * r * r', '3 * r * r * g', '3 * r * r * b', '1']))),
    sqrt: (a) => (isConst(a) ? sd.c(Math.sqrt(Math.max(1e-8, a.val))) : emit(vswizzle(asExpr(a), ['sqrt(max(0.000001, r))', 'g / (2 * sqrt(max(0.000001, r)))', 'b / (2 * sqrt(max(0.000001, r)))', '1']))),
    sin: (a) => (isConst(a) ? sd.c(Math.sin(a.val)) : emit(vswizzle(asExpr(a), ['sin(r)', 'cos(r) * g', 'cos(r) * b', '1']))),
    cos: (a) => (isConst(a) ? sd.c(Math.cos(a.val)) : emit(vswizzle(asExpr(a), ['cos(r)', '-1 * sin(r) * g', '-1 * sin(r) * b', '1']))),
    exp: (a) => (isConst(a) ? sd.c(Math.exp(a.val)) : emit(vswizzle(asExpr(a), ['exp(r)', 'exp(r) * g', 'exp(r) * b', '1']))),
    log: (a) => (isConst(a) ? sd.c(Math.log(Math.max(1e-8, a.val))) : emit(vswizzle(asExpr(a), ['log(max(0.000001, r))', 'g / max(0.000001, r)', 'b / max(0.000001, r)', '1']))),
  };

  const resNodes = residuals({ x: vx, y: vy }, sd);
  if (!Array.isArray(resNodes) || resNodes.length < 1) {
    throw new RangeError('ctx/conic-opt: residuals() must return a non-empty array of dual jets');
  }

  // Assemble exact coupled 2x2 Levenberg-Marquardt normal equations:
  //   gt_k = (r_k * gx_k, r_k * gy_k, gx_k * gy_k) -> sum -> G = (g_x, g_y, H_xy)
  //   dt_k = (gx_k^2,     gy_k^2,     r_k^2)       -> sum -> D = (H_xx + lambda, H_yy + lambda, ||r||^2)
  const gTerms = resNodes.map((rn) => emit(vswizzle(asExpr(rn), ['r * g', 'r * b', 'g * b', '1'])));
  const dTerms = resNodes.map((rn) => emit(vswizzle(asExpr(rn), ['g * g', 'b * b', 'r * r', '1'])));

  const sumVecs = (list) => {
    let acc = list[0];
    for (let i = 1; i < list.length; i++) acc = emit(vadd(asExpr(acc), asExpr(list[i])));
    return acc;
  };
  const gSum = sumVecs(gTerms);
  const dRaw = sumVecs(dTerms);
  const dSum = emit(vswizzle(asExpr(dRaw), [`r + ${lambda}`, `g + ${lambda}`, 'b', '1']));

  // Exact 2x2 matrix inverse via lane pairing:
  //   det  = max(0.0001, H_xx * H_yy - H_xy^2)
  //   numX = H_yy * g_x - H_xy * g_y
  //   numY = H_xx * g_y - H_xy * g_x
  const hhProd = emit(vswizzle(asExpr(dSum), ['r * g', 'r', 'g', '1'])); // r = H_xx*H_yy
  const xySq = emit(vswizzle(asExpr(gSum), ['b * b', '0', '0', '1']));     // r = H_xy^2
  const detReg = emit(`color(from ${vpair2(asExpr(hhProd), asExpr(xySq), { chA: 'r', chB: 'r' })} srgb calc(max(0.0001, r - g)) 0 0 / 1)`);

  const pHyGx = emit(`color(from ${vpair2(asExpr(dSum), asExpr(gSum), { chA: 'g', chB: 'r' })} srgb calc(r * g) 0 0 / 1)`);
  const pHxyGy = emit(`color(from ${vpair2(asExpr(gSum), asExpr(gSum), { chA: 'b', chB: 'g' })} srgb calc(r * g) 0 0 / 1)`);
  const numX = emit(vsub(asExpr(pHyGx), asExpr(pHxyGy)));

  const pHxGy = emit(`color(from ${vpair2(asExpr(dSum), asExpr(gSum), { chA: 'r', chB: 'g' })} srgb calc(r * g) 0 0 / 1)`);
  const pHxyGx = emit(`color(from ${vpair2(asExpr(gSum), asExpr(gSum), { chA: 'b', chB: 'r' })} srgb calc(r * g) 0 0 / 1)`);
  const numY = emit(vsub(asExpr(pHxGy), asExpr(pHxyGx)));

  const signMult = broken ? damping : -damping; // --break climbs uphill!
  const scaleU = +(signMult * (nu - 1) / spanX).toFixed(6);
  const scaleV = +(signMult * (nv - 1) / spanY).toFixed(6);

  const duRaw = emit(`color(from ${vpair2(asExpr(numX), asExpr(detReg), { chA: 'r', chB: 'r' })} srgb calc(${scaleU} * r / g) 0 0 / 1)`);
  const dvRaw = emit(`color(from ${vpair2(asExpr(numY), asExpr(detReg), { chA: 'r', chB: 'r' })} srgb calc(${scaleV} * r / g) 0 0 / 1)`);
  const stepPair = emit(vpair2(asExpr(duRaw), asExpr(dvRaw), { chA: 'r', chB: 'r' }));

  const roundBias = +(1 - deadzone).toFixed(4);
  const stepReg = emit(vswizzle(asExpr(stepPair), [
    `7 + clamp(-7, sign(r) * clamp(0, round(down, abs(r) + ${roundBias}), 7), 7)`,
    `7 + clamp(-7, sign(g) * clamp(0, round(down, abs(g) + ${roundBias}), 7), 7)`,
    '0',
    '1',
  ]));

  const jetPropDecls = jetSteps.map(({ name }) => `@property ${p}${name} { syntax: '<color>'; inherits: false; initial-value: transparent; }`);
  const jetAssignDecls = jetSteps.map(({ name, expr }) => `${p}${name}: ${expr};`);

  const outXProp = outProps?.[0] ?? `--${kf}-x`;
  const outYProp = outProps?.[1] ?? `--${kf}-y`;
  const xExpr = x0 === 0 ? `calc(${v('u')} / ${nu - 1} * ${spanX})` : `calc(${x0} + ${v('u')} / ${nu - 1} * ${spanX})`;
  const yExpr = y0 === 0 ? `calc(${v('v')} / ${nv - 1} * ${spanY})` : `calc(${y0} + ${v('v')} / ${nv - 1} * ${spanY})`;

  return `${paramPropDecls.join('\n')}
${extraProps.join('\n')}
@property ${outXProp} { syntax: '<number>'; inherits: true; initial-value: ${x0 + (su / (nu - 1)) * spanX}; }
@property ${outYProp} { syntax: '<number>'; inherits: true; initial-value: ${y0 + (sv / (nv - 1)) * spanY}; }
@property ${p}nb    { syntax: '<number>'; inherits: false; initial-value: ${H}; }
@property ${p}fb    { syntax: '<number>'; inherits: false; initial-value: ${H + S}; }
@property ${p}na    { syntax: '<number>'; inherits: false; initial-value: ${H + S}; }
@property ${p}fx    { syntax: '<number>'; inherits: false; initial-value: ${H}; }
@property ${p}hb    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}phb   { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}pha   { syntax: '<integer>'; inherits: true; initial-value: 1; }
@property ${p}idx   { syntax: '<integer>'; inherits: true; initial-value: ${startIdx}; }
@property ${p}u     { syntax: '<integer>'; inherits: true; initial-value: ${su}; }
@property ${p}v     { syntax: '<integer>'; inherits: true; initial-value: ${sv}; }
@property ${p}x     { syntax: '<number>'; inherits: true; initial-value: ${x0 + (su / (nu - 1)) * spanX}; }
@property ${p}y     { syntax: '<number>'; inherits: true; initial-value: ${y0 + (sv / (nv - 1)) * spanY}; }
@property ${p}by    { syntax: '<number>'; inherits: true; initial-value: 0; }
@property ${p}bx    { syntax: '<number>'; inherits: true; initial-value: 0; }
@property ${p}q0    { syntax: '<integer>'; inherits: true; initial-value: 7; }
@property ${p}q1    { syntax: '<integer>'; inherits: true; initial-value: 7; }
@property ${p}du    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}dv    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}nu    { syntax: '<integer>'; inherits: true; initial-value: ${su}; }
@property ${p}nv    { syntax: '<integer>'; inherits: true; initial-value: ${sv}; }
@property ${p}moved { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}ready { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}nh    { syntax: '<integer>'; inherits: true; initial-value: 0; }
@property ${p}enc   { syntax: '<color>'; inherits: true; initial-value: transparent; }
${jetPropDecls.join('\n')}

@keyframes ${kf}-kb { entry 0% { ${p}nb: ${W}; } exit 0% { ${p}nb: 0; } entry 100% { ${p}fb: ${W}; } to { ${p}fb: 0; } }
@keyframes ${kf}-ka { entry 0% { ${p}na: ${W}; } exit 0% { ${p}na: 0; } }
@keyframes ${kf}-kf { entry 0% { ${p}fx: ${W}; } exit 0% { ${p}fx: 0; } }

${cls} {
  position: relative; overflow: hidden; width: 256px; height: 24px; font-size: 0; line-height: 1px;
  timeline-scope: ${p}tlb, ${p}tla, ${p}tlf;
  animation: ${kf}-kb auto linear both, ${kf}-ka auto linear both, ${kf}-kf auto linear both;
  animation-timeline: ${p}tlb, ${p}tla, ${p}tlf;

  ${p}hb: clamp(0, round(${v('fb')} - ${v('nb')}) - ${S}, ${2 * area - 1});
  ${p}phb: round(down, ${v('hb')} / ${area});
  ${p}idx: mod(mod(${v('hb')}, ${area}) + ${startIdx}, ${area});
  ${p}u: round(down, ${v('idx')} / ${nv});
  ${p}v: mod(${v('idx')}, ${nv});
  ${p}x: ${xExpr};
  ${p}y: ${yExpr};

  ${p}pha: clamp(0, round(down, (${v('na')} - ${H}) / ${S}), 1);
  ${bus.decodeDecls(14).join('\n  ')}
  ${p}du: calc(${v('q0')} - 7);
  ${p}dv: calc(${v('q1')} - 7);

  ${initDecls.join('\n  ')}
  ${jetAssignDecls.join('\n  ')}
  ${p}enc: ${bus.encodeFromColor(asExpr(stepReg))};

  ${p}ready: calc(1 - min(1, abs(${v('pha')} - ${v('phb')})));
  ${p}nu: clamp(0, ${v('u')} + ${v('du')}, ${nu - 1});
  ${p}nv: clamp(0, ${v('v')} + ${v('dv')}, ${nv - 1});
  ${p}moved: min(1, abs(${v('nu')} - ${v('u')}) + abs(${v('nv')} - ${v('v')}));
  ${p}nh: calc(
    (1 - ${v('ready')} * ${v('moved')}) * ${v('hb')}
    + (${v('ready')} * ${v('moved')}) * ((1 - ${v('phb')}) * ${area} + mod(${v('nu')} * ${nv} + ${v('nv')} + ${area - startIdx}, ${area}))
  );

  ${outXProp}: ${v('x')};
  ${outYProp}: ${v('y')};
  ${outDecls.join('\n  ')}
}
${cls}::before {
  content: ""; float: left; width: 256px;
  height: calc((${v('nh')} + ${S}) * 1px);
  transition: height ${stepMs}ms step-end;
  ${bus.shapeDecl}
  view-timeline-name: ${p}tlb; view-timeline-axis: block;
  view-timeline-inset: -${H}px calc(100% - ${H}px);
}
${cls}::after {
  content: ""; display: inline-block; vertical-align: top; position: relative; width: 24px; height: 1px;
  top: calc(${v('phb')} * ${S}px);
  transition: top ${stepMs}ms step-end;
  view-timeline-name: ${p}tlf, ${p}tla; view-timeline-axis: inline, block;
  view-timeline-inset: -${H}px calc(100% - ${H}px);
}`;
}
