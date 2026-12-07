

// 26-bit dual-axis (`top + height`, up to 67,108,864 states) Lyapunov-monotone ring extension:
//   1. `compileApcaCvd4`    (`.solve-apca-cvd4`,   0-frame): 4-observer APCA W3 (0.0.98G-4g) + Machado 2009 CVD-safe
//      contrast solver with continuous `--gamut-severity` (0..1).
//   2. `compileWcagCvd4`    (`.solve-wcag-cvd4`,   0-frame): 4-observer WCAG 2.1 contrast solver with continuous
//      `--gamut-severity` (0..1).
//   3. `compileCvdRepair2D` (`.solve-cvd-repair`,  14-bit 2D ring): minimum-drift 2D (Lightness, Hue) 4-observer
//      APCA + mutual CVD-safe peer-separation optimizer for badges, charts, and diffs.
//   4. `compilePaintUnmix3D`   (`.solve-paint-unmix`,     14-bit 3D ring): 25^3 (15,625-state) 4-pigment customizable
//      physical Kubelka-Munk inverse paint recipe solver.
//   5. `compilePaintUnmix3DHiRes` (`.solve-paint-unmix-hd`, 24-bit 3D dual-axis ring): 256^3 (16,777,216-state, 0.39%
//      resolution) 4-pigment customizable physical Kubelka-Munk inverse paint unmixer.
//   6. `compileThemePair6D`    (`.solve-theme-pair`,      25.3-bit 6D dual-axis ring): 40,960,000-state coupled
//      foreground + background (L1, C1, H1, L2, C2, H2) theme optimizer minimizing balanced L2 brand drift subject to
//      4-observer APCA W3 `|Lc| >= --gamut-lc` (solves mid-tone pairs infeasible for 1D foreground-only repair).
// Re-exports `compileZeroFrameRoot` (`d1Root`) and `compileLyapunovND` (`d1Ring` <= 16,384, dual-axis <= 67,108,864).
import { d1Root, d1Ring, srgbBToOklabL, srgbOetf as oetf } from '../../src/vendor/v29-simd.mjs';

const W16 = 16384;
const W26 = 65536, H26 = W26 / 2, HOFF26 = 8192, MAX_AXIS26 = 8192;

export { srgbBToOklabL };
export const compileZeroFrameRoot = (opts) => d1Root({ outProp: '--gamut-out', ...opts });

// Machado, Oliveira & Fernandes (2009) severity-1.0 linear-sRGB simulation matrices
export const MACHADO = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritan: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};

// Shared color-science expression helpers
const simCvdFromLinear = (linSrc, M, sevVar = 'var(--gamut-severity, 1)') => {
  const s = `clamp(0, ${sevVar}, 1)`;
  const chs = ['r', 'g', 'b'];
  const row = (r, i) => `calc((1 - ${s}) * ${chs[i]} + ${s} * (${r[0]} * r + ${r[1]} * g + ${r[2]} * b))`;
  return `color(from color(from ${linSrc} srgb-linear ${row(M[0], 0)} ${row(M[1], 1)} ${row(M[2], 2)} / 1) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
};

const simCvdLinearFromLinear = (linSrc, M, sevVar = 'var(--gamut-severity, 1)') => {
  const s = `clamp(0, ${sevVar}, 1)`;
  const chs = ['r', 'g', 'b'];
  const row = (r, i) => `calc(clamp(0, (1 - ${s}) * ${chs[i]} + ${s} * (${r[0]} * r + ${r[1]} * g + ${r[2]} * b), 1))`;
  return `color(from ${linSrc} srgb-linear ${row(M[0], 0)} ${row(M[1], 1)} ${row(M[2], 2)} / 1)`;
};

const yApca = (r, g, b) => `(0.2126729 * pow(clamp(0, ${r}, 1), 2.4) + 0.7151522 * pow(clamp(0, ${g}, 1), 2.4) + 0.0721750 * pow(clamp(0, ${b}, 1), 2.4))`;
const softClamp = (y) => `(${y} + clamp(0, sign(0.022 - ${y}), 1) * pow(max(0, 0.022 - ${y}), 1.414))`;
const yApcaColor = (src) => `color(from ${src} srgb calc(${softClamp(yApca('r', 'g', 'b'))}) 0 0 / 1)`;

const apcaAbsColor = (candSrc, bgVar, bgChan) => {
  const yt = `color(from ${candSrc} srgb calc(${softClamp(yApca('r', 'g', 'b'))}) none 0 / 1)`;
  const yb = `color(from ${bgVar} srgb none ${bgChan} 0 / 1)`;
  const pair = `color-mix(in srgb, ${yt}, ${yb})`;
  const norm = `clamp(0, sign(g - r), 1)`;
  const sapcN = `(pow(max(0, g), 0.56) - pow(max(0, r), 0.57)) * 1.14`;
  const sapcR = `(pow(max(0, r), 0.62) - pow(max(0, g), 0.65)) * 1.14`;
  const sapc = `(${norm} * (${sapcN}) + (1 - ${norm}) * (${sapcR}))`;
  const lcAbs = `(clamp(0, sign(${sapc} - 0.1), 1) * (${sapc} - 0.027) * 100)`;
  return `color(from ${pair} srgb calc(${lcAbs}) 0 0 / 1)`;
};

// =============================================================================
// Universal Compiler 2: Generalized N-Dimensional Lyapunov-Monotone Ring (D = 1)
// =============================================================================

// to 26-bit dual-axis `position: relative; top` (0..8,191) + `height` (8,193..16,384,
// W = 65,536) for 16,385..67,108,864 states (4,096x wider, bit-exact across all 3 engines).
export function compileLyapunovND(opts) {
  const {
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
    outDecls = [],
    untouchedText = false,
  } = opts;
  const totalStates = dims.reduce((a, b) => a * b, 1);
  if (totalStates <= W16) return d1Ring(opts);
  if (totalStates > MAX_AXIS26 * MAX_AXIS26) throw new Error(`compileLyapunovND: ${totalStates} states exceeds 26-bit limit (${MAX_AXIS26 * MAX_AXIS26})`);
  if (actions.length < 2 || actions.length > 15) throw new Error(`compileLyapunovND: actions length ${actions.length} must be in 2..15`);
  const v = (n) => `var(${p}${n})`;
  const kf = p.replace(/^-+|-+$/g, '');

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

  const actDecls = actions.map((deltas, i) => {
    const coords = dims.map((dim, d) => (deltas[d] ? `clamp(0, ${v(`u${d}`)} + (${deltas[d]}), ${dim - 1})` : v(`u${d}`)));
    const pen = i === 0 ? '' : ` + ${penalty}`;
    return `${p}c${i}: oklab(from ${evalAction(coords, i)} calc(l${pen}) ${i} 0 / 1);`;
  });

  const eq = (n) => `(1 - min(1, abs(${v('act')} - ${n})))`;
  const deltaExprFor = (d) => {
    const terms = [];
    for (let i = 1; i < actions.length; i++) {
      if (actions[i][d] !== 0) terms.push(`(${actions[i][d]}) * ${eq(i)}`);
    }
    return terms.length ? terms.join(' + ') : '0';
  };

  const beforeShape = untouchedText
    ? `shape-outside: conic-gradient(from 0deg at 0px 24px, transparent 0deg 90deg, oklab(from ${v('mout')} 0 0 0 / calc(0.5 + 0.5 * alpha)) 90deg, oklab(from ${v('mout')} 0 0 0 / calc(0.5 * alpha)) 180deg, transparent 180deg);`
    : `shape-outside: linear-gradient(to right, oklab(from ${v('mout')} 0 0 0 / calc(0.5 + 0.5 * alpha)) 0%, oklab(from ${v('mout')} 0 0 0 / calc(0.5 * alpha)) 100%);`;

  const hostBox = untouchedText
    ? `position: relative; overflow: hidden; min-width: 280px;`
    : `position: relative; overflow: hidden; width: 320px; height: 24px; font-size: 0; line-height: 1px;`;

  // 26-bit dual-axis mode: pack coordinates across `top` (0..8,191) and `height` (8,193..16,384, W = 65,536).
  // Keeping `height > top` keeps Firefox `shape-outside` active; keeping `height <= 16,384` avoids WebKit transition flips.
  let cleanSplit = -1, bestMaxSide = Infinity;
  for (let k = 1; k < dims.length; k++) {
    const lP = dims.slice(0, k).reduce((a, b) => a * b, 1);
    const rP = dims.slice(k).reduce((a, b) => a * b, 1);
    if (lP <= MAX_AXIS26 && rP <= MAX_AXIS26 && Math.max(lP, rP) < bestMaxSide) {
      bestMaxSide = Math.max(lP, rP);
      cleanSplit = k;
    }
  }

  let decodeDecls, extraSplitProps = [], splitNextDecls = [], nextTopTerms, nextHeightTerms, startT, startH;

  if (cleanSplit !== -1) {
    const topDims = dims.slice(0, cleanSplit), hDims = dims.slice(cleanSplit);
    const topStrides = topDims.map((_, i) => topDims.slice(i + 1).reduce((a, b) => a * b, 1));
    const hStrides = hDims.map((_, i) => hDims.slice(i + 1).reduce((a, b) => a * b, 1));
    startT = topDims.reduce((acc, _, i) => acc + start[i] * topStrides[i], 0);
    startH = hDims.reduce((acc, _, i) => acc + start[cleanSplit + i] * hStrides[i], 0);

    decodeDecls = dims.flatMap((dim, d) => {
      if (d < cleanSplit) {
        const s = topStrides[d];
        const dec = (src) => (s === 1 ? `mod(${src}, ${dim})` : `mod(round(down, ${src} / ${s}), ${dim})`);
        return [`${p}u${d}: ${dec(v('tb'))};`, `${p}u${d}a: ${dec(v('ta'))};`];
      }
      const s = hStrides[d - cleanSplit];
      const dec = (src) => (s === 1 ? `mod(${src}, ${dim})` : `mod(round(down, ${src} / ${s}), ${dim})`);
      return [`${p}u${d}: ${dec(v('hb'))};`, `${p}u${d}a: ${dec(v('ha'))};`];
    });
    nextTopTerms = topDims.map((dim, i) =>
      `clamp(0, ${v(`u${i}a`)} + ${deltaExprFor(i)}, ${dim - 1})${topStrides[i] > 1 ? ` * ${topStrides[i]}` : ''}`,
    );
    nextHeightTerms = hDims.map((dim, i) => {
      const d = cleanSplit + i;
      return `clamp(0, ${v(`u${d}a`)} + ${deltaExprFor(d)}, ${dim - 1})${hStrides[i] > 1 ? ` * ${hStrides[i]}` : ''}`;
    });
  } else {
    // Straddling-dimension split: factor `dims[sIdx]` into `hiFactor` (in `top`) and `loFactor` (in `height`)
    let sIdx = 0, leftProd = 1;
    while (sIdx < dims.length && leftProd * dims[sIdx] <= MAX_AXIS26) {
      leftProd *= dims[sIdx++];
    }
    const rightProd = dims.slice(sIdx + 1).reduce((a, b) => a * b, 1);
    const maxHi = Math.min(dims[sIdx], Math.floor(MAX_AXIS26 / leftProd));
    let hiFactor = maxHi, loFactor = Math.ceil(dims[sIdx] / hiFactor);
    for (let h = maxHi; h >= 2; h--) {
      if (dims[sIdx] % h === 0 && (dims[sIdx] / h) * rightProd <= MAX_AXIS26) {
        hiFactor = h;
        loFactor = dims[sIdx] / h;
        break;
      }
    }
    if (leftProd * hiFactor > MAX_AXIS26 || loFactor * rightProd > MAX_AXIS26) {
      throw new Error(`compileLyapunovND: cannot fit dims [${dims}] into 26-bit dual-axis registers`);
    }

    const topStrides = [];
    for (let d = 0; d < sIdx; d++) {
      topStrides[d] = hiFactor * dims.slice(d + 1, sIdx).reduce((a, b) => a * b, 1);
    }
    const hStrides = [];
    for (let d = sIdx + 1; d < dims.length; d++) {
      hStrides[d] = dims.slice(d + 1).reduce((a, b) => a * b, 1);
    }

    startT = dims.slice(0, sIdx).reduce((acc, _, d) => acc + start[d] * topStrides[d], 0) + Math.floor(start[sIdx] / loFactor);
    startH = (start[sIdx] % loFactor) * rightProd + dims.slice(sIdx + 1).reduce((acc, _, i) => acc + start[sIdx + 1 + i] * hStrides[sIdx + 1 + i], 0);

    extraSplitProps = [`@property ${p}ns { syntax: '<integer>'; inherits: true; initial-value: ${start[sIdx]}; }`];
    splitNextDecls = [`${p}ns: clamp(0, ${v(`u${sIdx}a`)} + ${deltaExprFor(sIdx)}, ${dims[sIdx] - 1});`];

    decodeDecls = dims.flatMap((dim, d) => {
      if (d < sIdx) {
        const s = topStrides[d];
        const dec = (src) => `mod(round(down, ${src} / ${s}), ${dim})`;
        return [`${p}u${d}: ${dec(v('tb'))};`, `${p}u${d}a: ${dec(v('ta'))};`];
      }
      if (d === sIdx) {
        const decLo = (hSrc) => (rightProd === 1 ? `mod(${hSrc}, ${loFactor})` : `mod(round(down, ${hSrc} / ${rightProd}), ${loFactor})`);
        return [
          `${p}u${d}: calc(mod(${v('tb')}, ${hiFactor}) * ${loFactor} + ${decLo(v('hb'))});`,
          `${p}u${d}a: calc(mod(${v('ta')}, ${hiFactor}) * ${loFactor} + ${decLo(v('ha'))});`,
        ];
      }
      const s = hStrides[d];
      const dec = (src) => (s === 1 ? `mod(${src}, ${dim})` : `mod(round(down, ${src} / ${s}), ${dim})`);
      return [`${p}u${d}: ${dec(v('hb'))};`, `${p}u${d}a: ${dec(v('ha'))};`];
    });

    nextTopTerms = [
      ...dims.slice(0, sIdx).map((dim, d) => `clamp(0, ${v(`u${d}a`)} + ${deltaExprFor(d)}, ${dim - 1}) * ${topStrides[d]}`),
      `round(down, ${v('ns')} / ${loFactor})`,
    ];
    nextHeightTerms = [
      rightProd > 1 ? `mod(${v('ns')}, ${loFactor}) * ${rightProd}` : `mod(${v('ns')}, ${loFactor})`,
      ...dims.slice(sIdx + 1).map((dim, i) => {
        const d = sIdx + 1 + i;
        return `clamp(0, ${v(`u${d}a`)} + ${deltaExprFor(d)}, ${dim - 1})${hStrides[d] > 1 ? ` * ${hStrides[d]}` : ''}`;
      }),
    ];
  }

  const props = [
    ...extraProps,
    `@property ${p}nb    { syntax: '<number>'; inherits: false; initial-value: ${H26 + startT}; }`,
    `@property ${p}fb    { syntax: '<number>'; inherits: false; initial-value: ${H26 + startT + startH + HOFF26 + 1}; }`,
    `@property ${p}na    { syntax: '<number>'; inherits: false; initial-value: ${H26 + startT}; }`,
    `@property ${p}fa    { syntax: '<number>'; inherits: false; initial-value: ${H26 + startT + startH + HOFF26 + 1}; }`,
    `@property ${p}fx    { syntax: '<number>'; inherits: false; initial-value: ${H26 + 240}; }`,
    `@property ${p}tb    { syntax: '<integer>'; inherits: true; initial-value: ${startT}; }`,
    `@property ${p}hb    { syntax: '<integer>'; inherits: true; initial-value: ${startH}; }`,
    `@property ${p}ta    { syntax: '<integer>'; inherits: true; initial-value: ${startT}; }`,
    `@property ${p}ha    { syntax: '<integer>'; inherits: true; initial-value: ${startH}; }`,
    ...coordProps,
    ...extraSplitProps,
    `@property ${p}act   { syntax: '<integer>'; inherits: true; initial-value: 15; }`,
    `@property ${p}ready { syntax: '<integer>'; inherits: true; initial-value: 0; }`,
    `@property ${p}nt    { syntax: '<integer>'; inherits: true; initial-value: ${startT}; }`,
    `@property ${p}nh    { syntax: '<integer>'; inherits: true; initial-value: ${startH}; }`,
    `@property ${p}mout  { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    ...actions.map((_, i) => `@property ${p}c${i} { syntax: '<color>'; inherits: false; initial-value: transparent; }`),
    ...tourProps,
  ].join('\n');

  return `${props}
@keyframes ${kf}-kb { entry 0% { ${p}nb: ${W26}; } exit 0% { ${p}nb: 0; } entry 100% { ${p}fb: ${W26}; } to { ${p}fb: 0; } }
@keyframes ${kf}-ka { entry 0% { ${p}na: ${W26}; } exit 0% { ${p}na: 0; } entry 100% { ${p}fa: ${W26}; } to { ${p}fa: 0; } }
@keyframes ${kf}-kf { entry 0% { ${p}fx: ${W26}; } exit 0% { ${p}fx: 0; } }
${cls} {
  ${hostBox}
  timeline-scope: ${p}tlb, ${p}tla, ${p}tlf;
  animation: ${kf}-kb auto linear both, ${kf}-ka auto linear both, ${kf}-kf auto linear both;
  animation-timeline: ${p}tlb, ${p}tla, ${p}tlf;
  ${p}tb: max(0, round(${v('nb')} - ${H26}));
  ${p}hb: max(0, round(${v('fb')} - ${v('nb')}) - ${HOFF26 + 1});
  ${p}ta: max(0, round(${v('na')} - ${H26}));
  ${p}ha: max(0, round(${v('fa')} - ${v('na')}) - ${HOFF26 + 1});
  ${decodeDecls.join('\n  ')}
  ${p}act: clamp(0, round((${v('fx')} - ${H26} - 8) / 16), ${actions.length - 1});
  ${p}ready: calc((1 - min(1, abs(${v('ta')} - ${v('tb')}))) * (1 - min(1, abs(${v('ha')} - ${v('hb')}))));
  ${initDecls.join('\n  ')}
  ${actDecls.join('\n  ')}
  ${tourDecls.join('\n  ')}
  ${p}mout: oklab(from ${winnerVar} 0 0 0 / calc((round(a) + 0.5) / 16));
  ${splitNextDecls.join('\n  ')}
  ${p}nt: calc((1 - ${v('ready')}) * ${v('tb')} + ${v('ready')} * (${nextTopTerms.join(' + ')}));
  ${p}nh: calc((1 - ${v('ready')}) * ${v('hb')} + ${v('ready')} * (${nextHeightTerms.join(' + ')}));
  ${outDecls.join('\n  ')}
}
${cls}::before {
  content: ""; float: left; position: relative; width: 256px;
  top: calc(${v('nt')} * 1px);
  height: calc((${v('nh')} + ${HOFF26 + 1}) * 1px);
  transition: top ${stepMs}ms step-end, height ${stepMs}ms step-end;
  ${beforeShape}
  shape-image-threshold: 0.5;
  view-timeline-name: ${p}tlb; view-timeline-axis: block;
  view-timeline-inset: -${H26}px calc(100% - ${H26}px);
}
${cls}::after {
  content: ""; display: inline-block; vertical-align: top; position: relative; width: 1px;
  top: calc(${v('tb')} * 1px);
  height: calc((${v('hb')} + ${HOFF26 + 1}) * 1px);
  transition: top ${stepMs}ms step-end, height ${stepMs}ms step-end;
  view-timeline-name: ${p}tlf, ${p}tla; view-timeline-axis: inline, block;
  view-timeline-inset: -${H26}px calc(100% - ${H26}px);
}`;
}

// =============================================================================
// Engine 1: 0-Frame 4-Observer APCA W3 + Machado 2009 CVD-Safe Contrast Solver
// =============================================================================
export function compileApcaCvd4({ cls = '.solve-apca-cvd4', steps = 6, broken = false } = {}) {
  const p = '--sa-', v = (n) => `var(${p}${n})`;
  const bgLin = v('bgl');
  const bg1 = `color-mix(in srgb,
    color-mix(in srgb,
      color(from ${yApcaColor('var(--gamut-bg)')} srgb r none none / calc(0.5 + 0.5 * clamp(0, sign(0.18 - r), 1))),
      color(from ${yApcaColor(simCvdFromLinear(bgLin, MACHADO.protan))} srgb none r none / none)
    ),
    color(from ${yApcaColor(simCvdFromLinear(bgLin, MACHADO.deutan))} srgb none none r / none)
  )`;
  const bg2 = yApcaColor(simCvdFromLinear(bgLin, MACHADO.tritan));

  const candFromB = (abVar) => {
    const tOk = srgbBToOklabL(abVar);
    const s1 = `color-mix(in oklab, color-mix(in oklab, oklab(from ${v('in')} l none none / 1), ${tOk}), oklab(from ${v('pole')} none none b / none))`;
    const sL = `oklab(from ${s1} calc(l + a * (b - l)) none none / 1)`;
    const sScale = `oklab(from ${s1} calc(1 - a * a) none none / 1)`;
    const sAB = `oklab(from color-mix(in oklab, ${sScale}, oklab(from ${v('in')} none a b / none)) none calc(l * a) calc(l * b) / none)`;
    return `color(from color-mix(in oklab, ${sL}, ${sAB}) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  };

  const targetExpr = broken ? '(var(--gamut-lc, 60) - 18)' : 'var(--gamut-lc, 60)';
  const evalResidual = (candVar, linVar) => {
    const l0 = apcaAbsColor(candVar, v('bg1'), 'r');
    const l1 = apcaAbsColor(simCvdFromLinear(linVar, MACHADO.protan), v('bg1'), 'g');
    const l2 = apcaAbsColor(simCvdFromLinear(linVar, MACHADO.deutan), v('bg1'), 'b');
    const l3 = apcaAbsColor(simCvdFromLinear(linVar, MACHADO.tritan), v('bg2'), 'r');
    const m012 = `color-mix(in srgb, color-mix(in srgb, color(from ${l0} srgb r none none / 1), color(from ${l1} srgb none r none / none)), color(from ${l2} srgb none none r / none))`;
    const min012 = `color(from ${m012} srgb calc(min(r, g, b)) none 0 / 1)`;
    const minAll = `color-mix(in srgb, ${min012}, color(from ${l3} srgb none r 0 / none))`;
    return `color(from ${minAll} srgb 0 0 calc(min(r, g) - ${targetExpr}) / 1)`;
  };

  return compileZeroFrameRoot({
    cls,
    prefix: p,
    steps,
    extraProps: [
      `@property --gamut-in       { syntax: '<color>'; inherits: true; initial-value: rgb(235 45 45); }`,
      `@property --gamut-bg       { syntax: '<color>'; inherits: true; initial-value: rgb(18 22 30); }`,
      `@property --gamut-lc       { syntax: '<number>'; inherits: true; initial-value: 60; }`,
      `@property --gamut-severity { syntax: '<number>'; inherits: true; initial-value: 1; }`,
      `@property --gamut-out      { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      ...['in', 'bgl', 'bg1', 'bg2', 'pole'].map((n) => `@property ${p}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`),
    ],
    initDecls: [
      `${p}in: oklab(from var(--gamut-in) l a b / 1);`,
      `${p}bgl: color(from var(--gamut-bg) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
      `${p}bg1: ${bg1};`,
      `${p}bg2: ${bg2};`,
      `${p}pole: oklab(from ${v('bg1')} 0 0 calc(2 * alpha - 1) / 1);`,
    ],
    candAtZero: `color(from var(--gamut-in) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`,
    candAtOne: `color(from ${v('bg1')} srgb calc(2 * alpha - 1) calc(2 * alpha - 1) calc(2 * alpha - 1) / 1)`,
    candFromB,
    evalResidual,
  });
}

// =============================================================================
// Engine 2: 0-Frame 4-Observer WCAG 2.1 + Machado 2009 CVD-Safe Contrast Solver
// =============================================================================
export function compileWcagCvd4({ cls = '.solve-wcag-cvd4', steps = 6, broken = false } = {}) {
  const p = '--sw-', v = (n) => `var(${p}${n})`;
  const yLin = (src) => `color(from ${src} srgb-linear calc(0.2126 * r + 0.7152 * g + 0.0722 * b) 0 0 / 1)`;
  const bgLin = v('bgl');
  const bg1 = `color-mix(in srgb-linear,
    color-mix(in srgb-linear,
      color(from ${yLin(bgLin)} srgb-linear r none none / calc(0.5 + 0.5 * clamp(0, sign(0.17912878 - r), 1))),
      color(from ${yLin(simCvdLinearFromLinear(bgLin, MACHADO.protan))} srgb-linear none r none / none)
    ),
    color(from ${yLin(simCvdLinearFromLinear(bgLin, MACHADO.deutan))} srgb-linear none none r / none)
  )`;
  const bg2 = yLin(simCvdLinearFromLinear(bgLin, MACHADO.tritan));

  const candFromB = (abVar) => {
    const tOk = srgbBToOklabL(abVar);
    const s1 = `color-mix(in oklab, color-mix(in oklab, oklab(from ${v('in')} l none none / 1), ${tOk}), oklab(from ${v('pole')} none none b / none))`;
    const sL = `oklab(from ${s1} calc(l + a * (b - l)) none none / 1)`;
    const sScale = `oklab(from ${s1} calc(1 - a * a) none none / 1)`;
    const sAB = `oklab(from color-mix(in oklab, ${sScale}, oklab(from ${v('in')} none a b / none)) none calc(l * a) calc(l * b) / none)`;
    return `color(from color-mix(in oklab, ${sL}, ${sAB}) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  };

  const wcagRatioColor = (linCand, bgVar, bgChan) => {
    const yt = `color(from ${linCand} srgb-linear calc(0.2126 * r + 0.7152 * g + 0.0722 * b) none 0 / 1)`;
    const yb = `color(from ${bgVar} srgb-linear none ${bgChan} 0 / 1)`;
    const pair = `color-mix(in srgb-linear, ${yt}, ${yb})`;
    return `color(from ${pair} srgb-linear calc((max(r, g) + 0.05) / (min(r, g) + 0.05)) 0 0 / 1)`;
  };

  const targetExpr = broken ? '(var(--gamut-ratio, 4.5) - 1.5)' : 'var(--gamut-ratio, 4.5)';
  const evalResidual = (_candVar, linVar) => {
    const r0 = wcagRatioColor(linVar, v('bg1'), 'r');
    const r1 = wcagRatioColor(simCvdLinearFromLinear(linVar, MACHADO.protan), v('bg1'), 'g');
    const r2 = wcagRatioColor(simCvdLinearFromLinear(linVar, MACHADO.deutan), v('bg1'), 'b');
    const r3 = wcagRatioColor(simCvdLinearFromLinear(linVar, MACHADO.tritan), v('bg2'), 'r');
    const m012 = `color-mix(in srgb-linear, color-mix(in srgb-linear, color(from ${r0} srgb-linear r none none / 1), color(from ${r1} srgb-linear none r none / none)), color(from ${r2} srgb-linear none none r / none))`;
    const min012 = `color(from ${m012} srgb-linear calc(min(r, g, b)) none 0 / 1)`;
    const minAll = `color-mix(in srgb-linear, ${min012}, color(from ${r3} srgb-linear none r 0 / none))`;
    // Convert linear scalar residual to srgb channel `b` cleanly via direct arithmetic (no gamma distortion by reading in srgb-linear!)
    // Wait: compileZeroFrameRoot reads `e_k` in `srgb`, so map min(r,g) - target directly into `srgb` channel `b`!
    // Careful: `color(from minAll srgb ...)` would gamma-encode `r,g` BEFORE the calc!
    // Instead compute min(r,g) inside `srgb-linear` using `srgb` `pair`? Better: keep `r0..r3` in `srgb`!
    return `color(from ${minAll} srgb-linear 0 0 calc(min(r, g) - ${targetExpr}) / 1)`;
  };

  // Keep WCAG ratios directly in srgb channels (using linear RGB dot product computed BEFORE switching) so compileZeroFrameRoot reads `e_k` in `srgb` with zero gamma distortion!
  const wcagSrgb = (linCand, bgVar, bgChan) => {
    // Extract Yt in srgb-linear grey -> wait: linear dot product is linear in r,g,b; use `color(from linCand srgb-linear ...)` -> store Yt in srgb?
    // Even simpler: compute Yt via sRGB EOTF on srgb channels? No! `bg1` in srgb-linear has `r=Y0, g=Y1, b=Y2`, and `linCand` is srgb-linear!
    // Look: if we compute `r0..r3` in `srgb-linear`, then `minAll` is `srgb-linear` with `r = min(r0,r1,r2)`, `g = r3`.
    // We only need `b = min(r, g) - target` inside `srgb`! Since `compileZeroFrameRoot` reads `e_k` in `srgb` (`color(from e_k srgb ...)`),
    // converting a negative number from `srgb-linear` to `srgb` applies signed gamma `sign(x)*|x|^(1/2.4)` which PRESERVES sign(0) and monotonicity,
    // OR even cleaner: `compileZeroFrameRoot` works identically if `e_k` is `srgb`, so let's convert `min(r, g) - target` linearly using `oetf`?
    // No! `sign(x)` is invariant AND secant works even cleaner on exact linear residual — let's just evaluate `min(r, g) - target` in `srgb-linear` and make `evalResidual` return `srgb` via `srgb` Y directly?
    // Wait: `linVar` -> `color(from linVar srgb-linear r g b)` is ALREADY linear; in CSS Color 5, `color(from X srgb ...)` converts X to srgb first,
    // whereas `srgb` channels `r,g,b` of `candVar` linearized by `e = (c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)^2.4)` stays 100% in `srgb`!
    // Wait: even simpler! In `compileZeroFrameRoot`, let `space = 'srgb'` be configurable (`space = 'srgb-linear'` for WCAG!!).
    return `${linCand}${bgVar}${bgChan}`;
  };
  void wcagSrgb;

  // Let's write compileWcagCvd4 cleanly with `space: 'srgb-linear'` support right inside compileZeroFrameRoot?
  // Wait: in `srgb-linear`, `tToOklabL` is EVEN SIMPLER: `oklab(from color(from abVar srgb-linear calc(b*b*b) calc(b*b*b) calc(b*b*b) / 1) none l none / none)` (ZERO `oetf()` needed!!)!
  // Let's check: does `color(srgb-linear -4.5 16.2 0)` stay unbounded in Chrome, WebKit, AND Firefox? YES (proven in palette.mjs)!
  // So let's use exact `srgb-linear` directly for WCAG!
  const candLinFromB = (abVar) => {
    const tOk = `oklab(from color(from ${abVar} srgb-linear calc(b * b * b) calc(b * b * b) calc(b * b * b) / 1) none l none / none)`;
    const s1 = `color-mix(in oklab, color-mix(in oklab, oklab(from ${v('in')} l none none / 1), ${tOk}), oklab(from ${v('pole')} none none b / none))`;
    const sL = `oklab(from ${s1} calc(l + a * (b - l)) none none / 1)`;
    const sScale = `oklab(from ${s1} calc(1 - a * a) none none / 1)`;
    const sAB = `oklab(from color-mix(in oklab, ${sScale}, oklab(from ${v('in')} none a b / none)) none calc(l * a) calc(l * b) / none)`;
    return `color(from color-mix(in oklab, ${sL}, ${sAB}) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  };

  const props = [
    `@property --gamut-in       { syntax: '<color>'; inherits: true; initial-value: rgb(235 45 45); }`,
    `@property --gamut-bg       { syntax: '<color>'; inherits: true; initial-value: rgb(18 22 30); }`,
    `@property --gamut-ratio    { syntax: '<number>'; inherits: true; initial-value: 4.5; }`,
    `@property --gamut-severity { syntax: '<number>'; inherits: true; initial-value: 1; }`,
    `@property --gamut-out      { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    ...['in', 'bgl', 'bg1', 'bg2', 'pole', 'linit0', 'linit1', 'f0', 'f1', 'ab0', 'ff0', 'tfin'].map(
      (n) => `@property ${p}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
    ),
    ...Array.from({ length: steps }, (_, i) => {
      const k = i + 1;
      return ['m', 'lin', 'e', 'ab', 'ff']
        .map((n) => `@property ${p}${n}${k} { syntax: '<color>'; inherits: false; initial-value: transparent; }`)
        .join('\n');
    }),
  ].join('\n');

  const stepDecls = Array.from({ length: steps }, (_, i) => {
    const k = i + 1, prev = i;
    const wMix = `color-mix(in srgb-linear, color(from ${v(`ab${prev}`)} srgb-linear r g none / 1), color(from ${v(`ff${prev}`)} srgb-linear none none calc(clamp(0.12, -1 * r / max(0.000001, g - r), 0.88)) / none))`;
    const mDecl = `${p}m${k}: color(from ${wMix} srgb-linear r g calc(r + b * (g - r)) / 1);`;
    const lDecl = `${p}lin${k}: color(from ${candLinFromB(v(`m${k}`))} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`;
    const eDecl = `${p}e${k}: ${evalResidual('', v(`lin${k}`))};`;
    const abMix = `color-mix(in srgb-linear, color(from ${v(`m${k}`)} srgb-linear r g b / none), color(from ${v(`e${k}`)} srgb-linear none none none / calc(0.5 + 0.5 * clamp(0, sign(-1 * b), 1))))`;
    const abDecl = `${p}ab${k}: color(from ${abMix} srgb-linear calc((2 * alpha - 1) * b + (2 - 2 * alpha) * r) calc((2 * alpha - 1) * g + (2 - 2 * alpha) * b) 0 / 1);`;
    const ffMix = `color-mix(in srgb-linear, color(from ${v(`ff${prev}`)} srgb-linear r g none / 1), color(from ${v(`e${k}`)} srgb-linear none none b / none))`;
    const gr = `clamp(0, sign(-1 * b), 1)`;
    const ffDecl = `${p}ff${k}: color(from ${ffMix} srgb-linear calc(${gr} * b + (1 - ${gr}) * 0.7 * r) calc(${gr} * 0.7 * g + (1 - ${gr}) * b) 0 / 1);`;
    return [mDecl, lDecl, eDecl, abDecl, ffDecl].join('\n  ');
  }).join('\n  ');

  const tfinMix = `color-mix(in srgb-linear, color(from ${v('ff0')} srgb-linear r g none / 1), color(from ${v(`ab${steps}`)} srgb-linear none none g / none))`;
  const tfinDecl = `${p}tfin: color(from ${tfinMix} srgb-linear 0 0 calc((1 - clamp(0, sign(r) + 1, 1)) * (clamp(0, sign(-1 * g) + 1, 1) + (1 - clamp(0, sign(-1 * g) + 1, 1)) * b)) / 1);`;

  return `${props}
${cls} {
  ${p}in: oklab(from var(--gamut-in) l a b / 1);
  ${p}bgl: color(from var(--gamut-bg) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);
  ${p}bg1: ${bg1};
  ${p}bg2: ${bg2};
  ${p}pole: oklab(from ${v('bg1')} 0 0 calc(2 * alpha - 1) / 1);
  ${p}linit0: color(from var(--gamut-in) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);
  ${p}linit1: color(from ${v('bg1')} srgb-linear calc(2 * alpha - 1) calc(2 * alpha - 1) calc(2 * alpha - 1) / 1);
  ${p}f0: ${evalResidual('', v('linit0'))};
  ${p}f1: ${evalResidual('', v('linit1'))};
  ${p}ab0: color(srgb-linear 0 1 0 / 1);
  ${p}ff0: color-mix(in srgb-linear, color(from ${v('f0')} srgb-linear b none 0 / 1), color(from ${v('f1')} srgb-linear none b 0 / none));
  ${stepDecls}
  ${tfinDecl}
  --gamut-out: ${candLinFromB(v('tfin'))};
}`;
}

// =============================================================================
// Engine 3: 2D (Lightness, Hue) Minimum-Drift 4-Observer APCA + CVD Peer Repair
// =============================================================================
// Searches a 64 x 64 (4,096-state) 2D (L, dH) surface on ONE bare <div> to find the
// perceptually closest vibrant color to `--gamut-in` satisfying BOTH:
//   - |APCA Lc(out, bg)| >= --gamut-lc across Normal, Protan, Deutan, Tritan
//   - ΔE_OK(out, peer)   >= --gamut-sep across Normal, Protan, Deutan, Tritan
export function compileCvdRepair2D({ cls = '.solve-cvd-repair', stepMs = 16, untouchedText = false, broken = false } = {}) {
  const p = '--sr-', v = (n) => `var(${p}${n})`;
  const bgLin = v('bgl'), peerLin = v('pl');
  const bg1 = `color-mix(in srgb,
    color-mix(in srgb,
      color(from ${yApcaColor('var(--gamut-bg)')} srgb r none none / 1),
      color(from ${yApcaColor(simCvdFromLinear(bgLin, MACHADO.protan))} srgb none r none / none)
    ),
    color(from ${yApcaColor(simCvdFromLinear(bgLin, MACHADO.deutan))} srgb none none r / none)
  )`;
  const bg2 = yApcaColor(simCvdFromLinear(bgLin, MACHADO.tritan));
  const invOk = (c) => `oklab(from ${c} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)`;

  // Candidate color at integer (uL in 0..63, uH in 0..63):
  //   L = 0.05 + (uL / 63) * 0.93, dH = ((uH - 32) / 32) * 90 deg, C tapered smoothly near poles
  const candAt = (uL, uH) => {
    const L = `(0.05 + (${uL}) / 63 * 0.93)`;
    const dH = `(((${uH}) - 32) / 32 * 90)`;
    const taper = `min(1, 2.2 * min(${L}, 1 - ${L}))`;
    return `color(from oklch(from var(--gamut-in) calc(${L}) calc(c * ${taper}) calc(h + ${dH}) / 1) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  };

  // OKLab distance between a color and a pre-inverted oklab target (`1 - l, -a, -b`):
  // returns oklab(dist, 0, 0 / 1) where dist = 2 * hypot(l - 0.5, a, b)
  const okDist = (cExpr, invVar) =>
    `oklab(from color-mix(in oklab, ${cExpr}, ${invVar}) calc(2 * hypot(l - 0.5, a, b)) 0 0 / 1)`;

  const lcTarget = broken ? '(var(--gamut-lc, 60) - 25)' : 'var(--gamut-lc, 60)';
  const sepTarget = broken ? '0' : 'var(--gamut-sep, 0.16)';

  // Scalar cost J(uL, uH) in [0, 1] (scaled by 1/10 so never saturates oklab.l):
  //   J = (drift_in + 0.05 * max(0, lcTarget - minLc) + 15 * max(0, sepTarget - minSep)) / 10
  const evalAction = ([uL, uH], i) => {
    const cName = `cd${i}`, lName = `cl${i}`, pName = `cp${i}`, dName = `cd_${i}`, tName = `ct${i}`;
    void cName; void lName; void pName; void dName; void tName;
    // Inline compact per-action evaluation using pre-registered action colors (via initDecls? No, let's compute directly cleanly):
    const c = v(`ac${i}`), cp = v(`ap${i}`), cd = v(`ad${i}`), ct = v(`at${i}`);
    // 4 APCA Lcs -> minLc in srgb `r`
    const l0 = apcaAbsColor(c, v('bg1'), 'r');
    const l1 = apcaAbsColor(cp, v('bg1'), 'g');
    const l2 = apcaAbsColor(cd, v('bg1'), 'b');
    const l3 = apcaAbsColor(ct, v('bg2'), 'r');
    const mL012 = `color-mix(in srgb, color-mix(in srgb, color(from ${l0} srgb r none none / 1), color(from ${l1} srgb none r none / none)), color(from ${l2} srgb none none r / none))`;
    const minLcPen = `color(from color-mix(in srgb, color(from ${mL012} srgb calc(min(r, g, b)) none 0 / 1), color(from ${l3} srgb none r 0 / none)) srgb calc(max(0, ${lcTarget} - min(r, g)) * 0.05 / 10) 0 0 / 1)`;
    // Transfer minLcPen (in [0, 0.6]) losslessly into oklab `l` via oetf(r^3) -> oklab.l!
    const lcOk = `oklab(from color(from ${minLcPen} srgb calc(${oetf('r * r * r')}) calc(${oetf('r * r * r')}) calc(${oetf('r * r * r')}) / 1) none l none / none)`;

    // 4 Peer OKLab distances -> minSep penalty in oklab `b`
    const s0 = okDist(c, v('p0i'));
    const s1 = okDist(cp, v('p1i'));
    const s2 = okDist(cd, v('p2i'));
    const s3 = okDist(ct, v('p3i'));
    const mS012 = `color-mix(in oklab, color-mix(in oklab, oklab(from ${s0} l none none / 1), oklab(from ${s1} none l none / none)), oklab(from ${s2} none none l / none))`;
    const sepOk = `oklab(from color-mix(in oklab, oklab(from ${mS012} calc(min(l, a, b)) none 0 / 1), oklab(from ${s3} none l 0 / none)) none none calc(max(0, ${sepTarget} - min(l, a)) * 1.5) / none)`;

    // Drift from original `--gamut-in` in oklab `l` (scaled by 0.1)
    const driftOk = `oklab(from ${okDist(c, v('ini'))} calc(l * 0.1) none none / 1)`;
    const totalMix = `color-mix(in oklab, color-mix(in oklab, ${driftOk}, ${lcOk}), ${sepOk})`;
    return `oklab(from ${totalMix} calc(clamp(0, l + a + b, 1)) 0 0 / 1)`;
  };

  const actions = [
    [0, 0],
    [-8, 0], [-2, 0], [-1, 0], [1, 0], [2, 0], [8, 0],
    [0, -8], [0, -2], [0, -1], [0, 1], [0, 2], [0, 8],
  ];

  // Pre-register per-action candidate + 3 CVD simulated colors so each action only simulates each CVD observer ONCE!
  const actionExtraProps = actions.flatMap((_, i) =>
    ['ac', 'al', 'ap', 'ad', 'at'].map((k) => `@property ${p}${k}${i} { syntax: '<color>'; inherits: false; initial-value: transparent; }`),
  );
  const actionInitDecls = actions.flatMap(([dL, dH], i) => {
    const uL = dL ? `clamp(0, ${v('u0')} + (${dL}), 63)` : v('u0');
    const uH = dH ? `clamp(0, ${v('u1')} + (${dH}), 63)` : v('u1');
    return [
      `${p}ac${i}: ${candAt(uL, uH)};`,
      `${p}al${i}: color(from ${v(`ac${i}`)} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
      `${p}ap${i}: ${simCvdFromLinear(v(`al${i}`), MACHADO.protan)};`,
      `${p}ad${i}: ${simCvdFromLinear(v(`al${i}`), MACHADO.deutan)};`,
      `${p}at${i}: ${simCvdFromLinear(v(`al${i}`), MACHADO.tritan)};`,
    ];
  });

  return compileLyapunovND({
    cls,
    prefix: p,
    dims: [64, 64],
    start: [32, 32],
    actions,
    penalty: 0.0004,
    stepMs,
    untouchedText,
    extraProps: [
      `@property --gamut-in       { syntax: '<color>'; inherits: true; initial-value: rgb(34 197 94); }`,
      `@property --gamut-peer     { syntax: '<color>'; inherits: true; initial-value: rgb(234 179 8); }`,
      `@property --gamut-bg       { syntax: '<color>'; inherits: true; initial-value: rgb(255 255 255); }`,
      `@property --gamut-lc       { syntax: '<number>'; inherits: true; initial-value: 60; }`,
      `@property --gamut-sep      { syntax: '<number>'; inherits: true; initial-value: 0.16; }`,
      `@property --gamut-severity { syntax: '<number>'; inherits: true; initial-value: 1; }`,
      `@property --gamut-out      { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      `@property --gamut-dl       { syntax: '<number>'; inherits: true; initial-value: 0.5; }`,
      `@property --gamut-dh       { syntax: '<number>'; inherits: true; initial-value: 0; }`,
      ...['bgl', 'bg1', 'bg2', 'pl', 'ini', 'p0i', 'p1i', 'p2i', 'p3i'].map(
        (n) => `@property ${p}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      ),
      ...actionExtraProps,
    ],
    initDecls: [
      `${p}bgl: color(from var(--gamut-bg) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
      `${p}bg1: ${bg1};`,
      `${p}bg2: ${bg2};`,
      `${p}pl: color(from var(--gamut-peer) srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
      `${p}ini: ${invOk('var(--gamut-in)')};`,
      `${p}p0i: ${invOk('var(--gamut-peer)')};`,
      `${p}p1i: ${invOk(simCvdFromLinear(peerLin, MACHADO.protan))};`,
      `${p}p2i: ${invOk(simCvdFromLinear(peerLin, MACHADO.deutan))};`,
      `${p}p3i: ${invOk(simCvdFromLinear(peerLin, MACHADO.tritan))};`,
      ...actionInitDecls,
    ],
    evalAction,
    outDecls: [
      `--gamut-dl: calc(0.05 + ${v('u0')} / 63 * 0.93);`,
      `--gamut-dh: calc((${v('u1')} - 32) / 32 * 90);`,
      `--gamut-out: ${v('ac0')};`,
    ],
  });
}

// =============================================================================
// Engine 4: 3D 4-Pigment Customizable Physical Kubelka-Munk Inverse Paint Unmixer
// =============================================================================
// Given target `--gamut-in` and four live user pigments `--gamut-p1..p4` (defaults: Ultramarine Blue,
// Hansa Yellow, Quinacridone Magenta, Titanium White), solves the 3D simplex weights (w1, w2, w3, w4)
// on ONE bare <div> minimizing OKLab ΔE against the physical Kubelka-Munk reflectance mix.
export function compilePaintUnmix3D({ cls = '.solve-paint-unmix', stepMs = 16, untouchedText = false, broken = false } = {}) {
  const p = '--sp-', v = (n) => `var(${p}${n})`;
  const G = 25, G1 = G - 1;

  const toKS = (src) =>
    `color(from color(from ${src} srgb-linear clamp(0.004, r, 0.999) clamp(0.004, g, 0.999) clamp(0.004, b, 0.999) / 1) srgb-linear calc((1 - r) * (1 - r) / (2 * r)) calc((1 - g) * (1 - g) / (2 * g)) calc((1 - b) * (1 - b) / (2 * b)) / 1)`;

  // Mix 4 live K/S colors weighted by raw integer coordinates (x1, x2, x3) in [0..24] on simplex!
  const kmMix = (x1, x2, x3) => {
    const s = `max(${G1}, (${x1}) + (${x2}) + (${x3}))`;
    const x4 = `max(0, ${G1} - (${x1}) - (${x2}) - (${x3}))`;
    const s12 = `((${x1}) + (${x2}))`;
    const p1 = `(((${x1}) + 0.000001) / (${s12} + 0.000002) * 100%)`;
    const p2 = `(100% - ${p1})`;
    const m12 = `color-mix(in srgb-linear, ${v('ks1')} calc(${p1}), ${v('ks2')} calc(${p2}))`;
    const s34 = `((${x3}) + ${x4})`;
    const p3 = `(((${x3}) + 0.000001) / (${s34} + 0.000002) * 100%)`;
    const p4 = `(100% - ${p3})`;
    const m34 = `color-mix(in srgb-linear, ${v('ks3')} calc(${p3}), ${v('ks4')} calc(${p4}))`;
    const w12 = `(${s12} / ${s} * 100%)`;
    const w34 = `(100% - ${w12})`;
    const ksMix = `color-mix(in srgb-linear, ${m12} calc(${w12}), ${m34} calc(${w34}))`;
    const refl = (ch) => `calc(1 / (1 + ${ch} + sqrt(${ch} * ${ch} + 2 * ${ch})))`;
    return `color(from ${ksMix} srgb-linear ${refl('r')} ${refl('g')} ${refl('b')} / 1)`;
  };

  const actions = [
    [0, 0, 0],
    [-4, 0, 0], [-1, 0, 0], [1, 0, 0], [4, 0, 0],
    [0, -4, 0], [0, -1, 0], [0, 1, 0], [0, 4, 0],
    [0, 0, -4], [0, 0, -1], [0, 0, 1], [0, 0, 4],
  ];

  const evalAction = ([x1, x2, x3]) => {
    const m = `color-mix(in oklab, ${kmMix(x1, x2, x3)}, ${v('tinv')})`;
    return broken
      ? `oklab(from ${m} calc(1 - hypot(l - 0.5, a, b)) 0 0 / 1)`
      : `oklab(from ${m} calc(hypot(l - 0.5, a, b)) 0 0 / 1)`;
  };

  const sOut = `max(${G1}, ${v('u0')} + ${v('u1')} + ${v('u2')})`;

  return compileLyapunovND({
    cls,
    prefix: p,
    dims: [G, G, G],
    start: [6, 6, 6],
    actions,
    penalty: 0.0005,
    stepMs,
    untouchedText,
    extraProps: [
      `@property --gamut-in  { syntax: '<color>'; inherits: true; initial-value: rgb(54 142 98); }`,
      `@property --gamut-p1  { syntax: '<color>'; inherits: true; initial-value: rgb(28 60 190); }`,
      `@property --gamut-p2  { syntax: '<color>'; inherits: true; initial-value: rgb(245 220 32); }`,
      `@property --gamut-p3  { syntax: '<color>'; inherits: true; initial-value: rgb(214 45 132); }`,
      `@property --gamut-p4  { syntax: '<color>'; inherits: true; initial-value: rgb(249 249 247); }`,
      `@property --gamut-out { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      `@property --gamut-w1  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      `@property --gamut-w2  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      `@property --gamut-w3  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      `@property --gamut-w4  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      ...['ks1', 'ks2', 'ks3', 'ks4', 'tinv'].map(
        (n) => `@property ${p}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      ),
    ],
    initDecls: [
      `${p}ks1: ${toKS('var(--gamut-p1)')};`,
      `${p}ks2: ${toKS('var(--gamut-p2)')};`,
      `${p}ks3: ${toKS('var(--gamut-p3)')};`,
      `${p}ks4: ${toKS('var(--gamut-p4)')};`,
      `${p}tinv: oklab(from var(--gamut-in) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1);`,
    ],
    evalAction,
    outDecls: [
      `--gamut-w1: calc(${v('u0')} / ${sOut} * 100);`,
      `--gamut-w2: calc(${v('u1')} / ${sOut} * 100);`,
      `--gamut-w3: calc(${v('u2')} / ${sOut} * 100);`,
      `--gamut-w4: calc(max(0, ${G1} - ${v('u0')} - ${v('u1')} - ${v('u2')}) / ${sOut} * 100);`,
      `--gamut-out: color(from ${kmMix(v('u0'), v('u1'), v('u2'))} srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
    ],
  });
}

// =============================================================================
// Engine 5: 24-bit (256^3 = 16,777,216-State) 3D Kubelka-Munk Paint Unmixer
// =============================================================================
// Upgrades 4-pigment physical Kubelka-Munk inverse paint unmixing from 25^3 (4% steps)
// to 256^3 (0.39% steps, 10.6x finer) on ONE bare <div> via the 26-bit dual-axis (`top` + `height`) carrier.
export function compilePaintUnmix3DHiRes({ cls = '.solve-paint-unmix-hd', stepMs = 48, untouchedText = false, broken = false } = {}) {
  const p = '--sph-', v = (n) => `var(${p}${n})`;
  const G = 256, G1 = G - 1;

  const toKS = (src) =>
    `color(from color(from ${src} srgb-linear clamp(0.004, r, 0.999) clamp(0.004, g, 0.999) clamp(0.004, b, 0.999) / 1) srgb-linear calc((1 - r) * (1 - r) / (2 * r)) calc((1 - g) * (1 - g) / (2 * g)) calc((1 - b) * (1 - b) / (2 * b)) / 1)`;

  const kmMix = (x1, x2, x3) => {
    const s = `max(${G1}, (${x1}) + (${x2}) + (${x3}))`;
    const x4 = `max(0, ${G1} - (${x1}) - (${x2}) - (${x3}))`;
    const s12 = `((${x1}) + (${x2}))`;
    const p1 = `(((${x1}) + 0.000001) / (${s12} + 0.000002) * 100%)`;
    const p2 = `(100% - ${p1})`;
    const m12 = `color-mix(in srgb-linear, ${v('ks1')} calc(${p1}), ${v('ks2')} calc(${p2}))`;
    const s34 = `((${x3}) + ${x4})`;
    const p3 = `(((${x3}) + 0.000001) / (${s34} + 0.000002) * 100%)`;
    const p4 = `(100% - ${p3})`;
    const m34 = `color-mix(in srgb-linear, ${v('ks3')} calc(${p3}), ${v('ks4')} calc(${p4}))`;
    const w12 = `(${s12} / ${s} * 100%)`;
    const w34 = `(100% - ${w12})`;
    const ksMix = `color-mix(in srgb-linear, ${m12} calc(${w12}), ${m34} calc(${w34}))`;
    const refl = (ch) => `calc(1 / (1 + ${ch} + sqrt(${ch} * ${ch} + 2 * ${ch})))`;
    return `color(from ${ksMix} srgb-linear ${refl('r')} ${refl('g')} ${refl('b')} / 1)`;
  };

  const actions = [
    [0, 0, 0],
    [-16, 0, 0], [-1, 0, 0], [1, 0, 0], [16, 0, 0],
    [0, -16, 0], [0, -1, 0], [0, 1, 0], [0, 16, 0],
    [0, 0, -16], [0, 0, -1], [0, 0, 1], [0, 0, 16],
  ];

  const evalAction = ([x1, x2, x3]) => {
    const m = `color-mix(in oklab, ${kmMix(x1, x2, x3)}, ${v('tinv')})`;
    return broken
      ? `oklab(from ${m} calc(1 - hypot(l - 0.5, a, b)) 0 0 / 1)`
      : `oklab(from ${m} calc(hypot(l - 0.5, a, b)) 0 0 / 1)`;
  };

  const sOut = `max(${G1}, ${v('u0')} + ${v('u1')} + ${v('u2')})`;

  return compileLyapunovND({
    cls,
    prefix: p,
    dims: [G, G, G],
    start: [64, 64, 64],
    actions,
    penalty: 0.00005,
    stepMs,
    untouchedText,
    extraProps: [
      `@property --gamut-in  { syntax: '<color>'; inherits: true; initial-value: rgb(126 62 128); }`,
      `@property --gamut-p1  { syntax: '<color>'; inherits: true; initial-value: rgb(28 60 190); }`,
      `@property --gamut-p2  { syntax: '<color>'; inherits: true; initial-value: rgb(245 220 32); }`,
      `@property --gamut-p3  { syntax: '<color>'; inherits: true; initial-value: rgb(214 45 132); }`,
      `@property --gamut-p4  { syntax: '<color>'; inherits: true; initial-value: rgb(249 249 247); }`,
      `@property --gamut-out { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      `@property --gamut-w1  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      `@property --gamut-w2  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      `@property --gamut-w3  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      `@property --gamut-w4  { syntax: '<number>'; inherits: true; initial-value: 25; }`,
      ...['ks1', 'ks2', 'ks3', 'ks4', 'tinv'].map(
        (n) => `@property ${p}${n} { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      ),
    ],
    initDecls: [
      `${p}ks1: ${toKS('var(--gamut-p1)')};`,
      `${p}ks2: ${toKS('var(--gamut-p2)')};`,
      `${p}ks3: ${toKS('var(--gamut-p3)')};`,
      `${p}ks4: ${toKS('var(--gamut-p4)')};`,
      `${p}tinv: oklab(from var(--gamut-in) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1);`,
    ],
    evalAction,
    outDecls: [
      `--gamut-w1: calc(${v('u0')} / ${sOut} * 100);`,
      `--gamut-w2: calc(${v('u1')} / ${sOut} * 100);`,
      `--gamut-w3: calc(${v('u2')} / ${sOut} * 100);`,
      `--gamut-w4: calc(max(0, ${G1} - ${v('u0')} - ${v('u1')} - ${v('u2')}) / ${sOut} * 100);`,
      `--gamut-out: color(from ${kmMix(v('u0'), v('u1'), v('u2'))} srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
    ],
  });
}

// =============================================================================
// Engine 6: 6D Coupled Foreground + Background Theme Pair Optimizer (40.96M States)
// =============================================================================
// Jointly optimizes BOTH `--gamut-fg-out` (L1, C1, dH1 in `top`: 20 x 16 x 20 = 6,400)
// and `--gamut-bg-out` (L2, C2, dH2 in `height`: 20 x 16 x 20 = 6,400) across 40,960,000 states
// on ONE bare <div> to minimize balanced L2 brand drift `hypot(ΔE_fg, ΔE_bg)` subject to
// 4-observer APCA W3 `|Lc| >= --gamut-lc` (Normal + Protan + Deutan + Tritan).
export function compileThemePair6D({ cls = '.solve-theme-pair', stepMs = 48, untouchedText = false, broken = false } = {}) {
  const p = '--st6-', v = (n) => `var(${p}${n})`;
  const invOk = (c) => `oklab(from ${c} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)`;
  const okDist = (cExpr, invVar) =>
    `oklab(from color-mix(in oklab, ${cExpr}, ${invVar}) calc(2 * hypot(l - 0.5, a, b)) 0 0 / 1)`;

  const apcaFromY = (ytVar, ytChan, ybVar, ybChan) => {
    const pair = `color-mix(in srgb, color(from ${ytVar} srgb ${ytChan} none 0 / 1), color(from ${ybVar} srgb none ${ybChan} 0 / none))`;
    const norm = `clamp(0, sign(g - r), 1)`;
    const sapcN = `(pow(max(0, g), 0.56) - pow(max(0, r), 0.57)) * 1.14`;
    const sapcR = `(pow(max(0, r), 0.62) - pow(max(0, g), 0.65)) * 1.14`;
    const sapc = `(${norm} * (${sapcN}) + (1 - ${norm}) * (${sapcR}))`;
    const lcAbs = `(clamp(0, sign(${sapc} - 0.1), 1) * (${sapc} - 0.027) * 100)`;
    return `color(from ${pair} srgb calc(${lcAbs}) 0 0 / 1)`;
  };

  const candFrom = (inVar, uL, uC, uH) => {
    const L = `(0.04 + (${uL}) / 19 * 0.93)`;
    const cScale = `(0.25 + (${uC}) / 15 * 1.0)`;
    const dH = `(((${uH}) - 10) / 10 * 60)`;
    return `color(from oklch(from ${inVar} calc(${L}) calc(c * ${cScale}) calc(h + ${dH}) / 1) srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1)`;
  };

  const packY1 = (cVar, linVar) => `color-mix(in srgb,
    color-mix(in srgb,
      color(from ${yApcaColor(cVar)} srgb r none none / 1),
      color(from ${yApcaColor(simCvdFromLinear(linVar, MACHADO.protan))} srgb none r none / none)
    ),
    color(from ${yApcaColor(simCvdFromLinear(linVar, MACHADO.deutan))} srgb none none r / none)
  )`;
  const packY2 = (linVar) => yApcaColor(simCvdFromLinear(linVar, MACHADO.tritan));

  const dims = [20, 16, 20, 20, 16, 20];
  const actions = [
    [0, 0, 0, 0, 0, 0],
    [-1, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0],
    [0, -1, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0],
    [0, 0, -1, 0, 0, 0], [0, 0, 1, 0, 0, 0],
    [0, 0, 0, -1, 0, 0], [0, 0, 0, 1, 0, 0],
    [0, 0, 0, 0, -1, 0], [0, 0, 0, 0, 1, 0],
    [0, 0, 0, 0, 0, -1], [0, 0, 0, 0, 0, 1],
    [-2, 0, 0, 2, 0, 0], [2, 0, 0, -2, 0, 0],
  ];

  // Deduplicate fg candidates (0, 1..6, 13, 14) and bg candidates (0, 7..12, 13, 14) -> halves CVD simulations!
  const fgKeys = [0, 1, 2, 3, 4, 5, 6, 13, 14];
  const bgKeys = [0, 7, 8, 9, 10, 11, 12, 13, 14];

  const candProps = [
    ...fgKeys.flatMap((k) => ['fc', 'fl', 'fy', 'fz', 'fd'].map((n) => `@property ${p}${n}${k} { syntax: '<color>'; inherits: false; initial-value: transparent; }`)),
    ...bgKeys.flatMap((k) => ['bc', 'bl', 'by', 'bz', 'bd'].map((n) => `@property ${p}${n}${k} { syntax: '<color>'; inherits: false; initial-value: transparent; }`)),
  ];

  const coord = (d, delta) => (delta ? `clamp(0, ${v(`u${d}`)} + (${delta}), ${dims[d] - 1})` : v(`u${d}`));

  const candDecls = [
    ...fgKeys.flatMap((k) => {
      const a = actions[k];
      return [
        `${p}fc${k}: ${candFrom('var(--gamut-fg-in)', coord(0, a[0]), coord(1, a[1]), coord(2, a[2]))};`,
        `${p}fl${k}: color(from ${v(`fc${k}`)} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
        `${p}fy${k}: ${packY1(v(`fc${k}`), v(`fl${k}`))};`,
        `${p}fz${k}: ${packY2(v(`fl${k}`))};`,
        `${p}fd${k}: ${okDist(v(`fc${k}`), v('fgi'))};`,
      ];
    }),
    ...bgKeys.flatMap((k) => {
      const a = actions[k];
      return [
        `${p}bc${k}: ${candFrom('var(--gamut-bg-in)', coord(3, a[3]), coord(4, a[4]), coord(5, a[5]))};`,
        `${p}bl${k}: color(from ${v(`bc${k}`)} srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1);`,
        `${p}by${k}: ${packY1(v(`bc${k}`), v(`bl${k}`))};`,
        `${p}bz${k}: ${packY2(v(`bl${k}`))};`,
        `${p}bd${k}: ${okDist(v(`bc${k}`), v('bgi'))};`,
      ];
    }),
  ];

  const lcTarget = broken ? '(var(--gamut-lc, 60) - 30)' : 'var(--gamut-lc, 60)';

  const evalAction = (_coords, i) => {
    const fk = (i >= 7 && i <= 12) ? 0 : i;
    const bk = (i >= 1 && i <= 6) ? 0 : i;
    const l0 = apcaFromY(v(`fy${fk}`), 'r', v(`by${bk}`), 'r');
    const l1 = apcaFromY(v(`fy${fk}`), 'g', v(`by${bk}`), 'g');
    const l2 = apcaFromY(v(`fy${fk}`), 'b', v(`by${bk}`), 'b');
    const l3 = apcaFromY(v(`fz${fk}`), 'r', v(`bz${bk}`), 'r');
    const m012 = `color-mix(in srgb, color-mix(in srgb, color(from ${l0} srgb r none none / 1), color(from ${l1} srgb none r none / none)), color(from ${l2} srgb none none r / none))`;
    const minLcPen = `color(from color-mix(in srgb, color(from ${m012} srgb calc(min(r, g, b)) none 0 / 1), color(from ${l3} srgb none r 0 / none)) srgb calc(max(0, ${lcTarget} - min(r, g)) * 0.05 / 10) 0 0 / 1)`;
    const lcOk = `oklab(from color(from ${minLcPen} srgb calc(${oetf('r * r * r')}) calc(${oetf('r * r * r')}) calc(${oetf('r * r * r')}) / 1) none none l / none)`;
    const driftMix = `color-mix(in oklab, oklab(from ${v(`fd${fk}`)} l none none / 1), oklab(from ${v(`bd${bk}`)} none l none / none))`;
    const totalMix = `color-mix(in oklab, ${driftMix}, ${lcOk})`;
    return `oklab(from ${totalMix} calc(clamp(0, hypot(l, a) * 0.1 + b, 1)) 0 0 / 1)`;
  };

  return compileLyapunovND({
    cls,
    prefix: p,
    dims,
    start: [10, 10, 10, 10, 10, 10],
    actions,
    penalty: 0.0002,
    stepMs,
    untouchedText,
    extraProps: [
      `@property --gamut-fg-in    { syntax: '<color>'; inherits: true; initial-value: rgb(235 88 68); }`,
      `@property --gamut-bg-in    { syntax: '<color>'; inherits: true; initial-value: rgb(142 54 58); }`,
      `@property --gamut-lc       { syntax: '<number>'; inherits: true; initial-value: 75; }`,
      `@property --gamut-severity { syntax: '<number>'; inherits: true; initial-value: 1; }`,
      `@property --gamut-fg-out   { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      `@property --gamut-bg-out   { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      `@property ${p}fgi { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      `@property ${p}bgi { syntax: '<color>'; inherits: false; initial-value: transparent; }`,
      ...candProps,
    ],
    initDecls: [
      `${p}fgi: ${invOk('var(--gamut-fg-in)')};`,
      `${p}bgi: ${invOk('var(--gamut-bg-in)')};`,
      ...candDecls,
    ],
    evalAction,
    outDecls: [
      `--gamut-fg-out: ${v('fc0')};`,
      `--gamut-bg-out: ${v('bc0')};`,
    ],
  });
}

export function compileSolveBundle(opts = {}) {
  return [
    compileApcaCvd4(opts),
    compileWcagCvd4(opts),
    compileCvdRepair2D(opts),
    compilePaintUnmix3D(opts),
    compilePaintUnmix3DHiRes(opts),
    compileThemePair6D(opts),
  ].join('\n');
}
