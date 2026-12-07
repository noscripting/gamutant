// Zero-wrapper single-element color stage mux, same-element --gamut-target keyword dispatcher,
// and zero-child ::before/::after self-readback prototype (Chrome 158 + WebKit 26.4 + Firefox 161).
// Pure core color tech: 0 runtime JS, 0 @font-face, 0 resting animations, 0 @container / 0 if() in muxes.
import { MACHADO_MATRICES as MACHADO } from './common.mjs';
import { RELIGHT_MATRICES } from './relight.mjs';
import { xyzMatrixRows } from './rcs-macros.mjs';
import { compilePartClass } from './part-ir.mjs';

const NOT = (a) => `contrast-color(${a})`;
const NOR2 = (a, b) => `contrast-color(color-mix(in srgb-linear, ${a} 50%, ${b} 50%))`;
const NOR3 = (a, b, c) =>
  `contrast-color(color-mix(in srgb-linear, color-mix(in srgb-linear, ${a} 50%, ${b} 50%) 66.67%, ${c} 33.33%))`;
const NOR4 = (a, b, c, d) =>
  `contrast-color(color-mix(in srgb-linear, color-mix(in srgb-linear, ${a} 50%, ${b} 50%) 50%, color-mix(in srgb-linear, ${c} 50%, ${d} 50%) 50%))`;

export const gateRgb = (cExpr, wVar) =>
  `color-mix(in srgb-linear, color(from ${cExpr} srgb-linear r g b / none), color(from ${wVar} srgb-linear none none none / r))`;
export const gateAlpha = (cExpr, wVar) =>
  `color-mix(in srgb-linear, color(from ${cExpr} srgb-linear alpha 0 0 / none), color(from ${wVar} srgb-linear none none none / r))`;

export function opToken(idx) {
  const b0 = idx & 1;
  const b1 = (idx >> 1) & 1;
  const b2 = (idx >> 2) & 1;
  const b3 = (idx >> 3) & 1 ? 1 : 0.1;
  return `color(srgb-linear ${b0} ${b1} ${b2} / ${b3})`;
}

function reduceTreeSteps(vars, prefix) {
  const steps = [];
  let cur = vars;
  let lvl = 0;
  while (cur.length > 1) {
    const next = [];
    for (let i = 0; i < cur.length; i += 2) {
      if (i + 1 < cur.length) {
        const name = `--gamut--${prefix}l${lvl}i${i >> 1}`;
        steps.push({ name, expr: `color-mix(in srgb-linear, ${cur[i]} 50%, ${cur[i + 1]} 50%)` });
        next.push(`var(${name})`);
      } else {
        next.push(cur[i]);
      }
    }
    cur = next;
    lvl++;
  }
  return { steps, root: cur[0] };
}

// Generic zero-if(), zero-@container N-way live color mux (N = 4, 8, or 16) preserving wide-gamut RGB and alpha.
export function buildStageMuxSteps({ prefix, bits, opVar, defaultOp = opToken(0), stageExprs, outProp, withAlpha = true }) {
  const n = 1 << bits;
  if (stageExprs.length !== n) throw new Error(`buildStageMuxSteps: expected ${n} stages, got ${stageExprs.length}`);
  const steps = [];
  const chMap = ['r', 'g', 'b', 'alpha'];
  const opSrc = `var(${opVar}, ${defaultOp})`;
  for (let j = 0; j < bits; j++) {
    const ch = chMap[j];
    steps.push({ name: `--gamut--${prefix}nb${j}`, expr: `contrast-color(color(from ${opSrc} srgb-linear ${ch} ${ch} ${ch} / 1))` });
    steps.push({ name: `--gamut--${prefix}b${j}`, expr: NOT(`var(--gamut--${prefix}nb${j})`) });
  }
  const rgbLeaves = [];
  const aLeaves = [];
  for (let i = 0; i < n; i++) {
    const args = [];
    for (let j = 0; j < bits; j++) {
      args.push(((i >> j) & 1) ? `var(--gamut--${prefix}nb${j})` : `var(--gamut--${prefix}b${j})`);
    }
    const nor = bits === 2 ? NOR2(...args) : bits === 3 ? NOR3(...args) : NOR4(...args);
    const wName = `--gamut--${prefix}w${i}`;
    const gName = `--gamut--${prefix}g${i}`;
    steps.push({ name: wName, expr: nor });
    steps.push({ name: gName, expr: gateRgb(stageExprs[i], `var(${wName})`) });
    rgbLeaves.push(`var(${gName})`);
    if (withAlpha) {
      const aName = `--gamut--${prefix}a${i}`;
      steps.push({ name: aName, expr: gateAlpha(stageExprs[i], `var(${wName})`) });
      aLeaves.push(`var(${aName})`);
    }
  }
  const rgbTree = reduceTreeSteps(rgbLeaves, `${prefix}r`);
  steps.push(...rgbTree.steps);
  if (withAlpha) {
    const aTree = reduceTreeSteps(aLeaves, `${prefix}a`);
    steps.push(...aTree.steps);
    steps.push({
      name: outProp,
      expr: `color-mix(in srgb-linear, color(from ${rgbTree.root} srgb-linear r g b / none), color(from ${aTree.root} srgb-linear none none none / r))`,
    });
  } else {
    steps.push({ name: outProp, expr: `color(from ${rgbTree.root} srgb-linear r g b / 1)` });
  }
  return steps;
}

// Same-element --gamut-target keyword dispatcher (ZERO @container, ZERO if(), ZERO calc() in decoder!):
// Decodes `screen | srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb` directly on the element itself
// (while remaining 100% compatible with ancestor inheritance!) via color(var(--gamut-target) 1 0 0).
const TARGET_BIASES = [0.22273, 0.15473, 0.13251, 0.10840, 0.07307];

export function sameElementTargetFitPart() {
  const src = 'var(--gamut-in, transparent)';
  const clipIn = (space) => `color(from ${src} ${space} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha)`;
  const targetExprs = [
    clipIn('var(--gamut--tg-scr, srgb)'), // 0: screen (tracks @media (color-gamut: p3|rec2020))
    clipIn('srgb'),                       // 1: srgb
    clipIn('display-p3'),                 // 2: display-p3
    clipIn('a98-rgb'),                    // 3: a98-rgb
    clipIn('rec2020'),                    // 4: rec2020
    clipIn('prophoto-rgb'),               // 5: prophoto-rgb
  ];
  const steps = [
    { name: '--gamut--tg-probe', expr: 'color(var(--gamut-target) 1 0 0)' },
  ];
  for (let k = 0; k < 5; k++) {
    steps.push({
      name: `--gamut--tg-t${k}`,
      expr: `contrast-color(color-mix(in srgb-linear, color(from var(--gamut--tg-probe) srgb-linear 0 r 0 / 1) 10%, color(srgb-linear 0 ${TARGET_BIASES[k]} 0) 90%))`,
    });
    if (k >= 1) steps.push({ name: `--gamut--tg-g${k}`, expr: NOT(`var(--gamut--tg-t${k})`) });
  }
  steps.push(
    { name: '--gamut--tg-w0', expr: 'var(--gamut--tg-t0)' },
    { name: '--gamut--tg-w1', expr: NOR2('var(--gamut--tg-t0)', 'var(--gamut--tg-g1)') },
    { name: '--gamut--tg-w2', expr: NOR2('var(--gamut--tg-t1)', 'var(--gamut--tg-g2)') },
    { name: '--gamut--tg-w3', expr: NOR2('var(--gamut--tg-t2)', 'var(--gamut--tg-g3)') },
    { name: '--gamut--tg-w4', expr: NOR2('var(--gamut--tg-t3)', 'var(--gamut--tg-g4)') },
    { name: '--gamut--tg-w5', expr: 'var(--gamut--tg-g4)' },
  );
  const rgbLeaves = [];
  const aLeaves = [];
  for (let i = 0; i < 6; i++) {
    steps.push({ name: `--gamut--tg-c${i}`, expr: gateRgb(targetExprs[i], `var(--gamut--tg-w${i})`) });
    steps.push({ name: `--gamut--tg-a${i}`, expr: gateAlpha(targetExprs[i], `var(--gamut--tg-w${i})`) });
    rgbLeaves.push(`var(--gamut--tg-c${i})`);
    aLeaves.push(`var(--gamut--tg-a${i})`);
  }
  rgbLeaves.push('color(srgb-linear 0 0 0 / 0)', 'color(srgb-linear 0 0 0 / 0)');
  aLeaves.push('color(srgb-linear 0 0 0 / 0)', 'color(srgb-linear 0 0 0 / 0)');
  const rgbTree = reduceTreeSteps(rgbLeaves, 'tgr');
  const aTree = reduceTreeSteps(aLeaves, 'tga');
  steps.push(...rgbTree.steps, ...aTree.steps);
  return compilePartClass({
    name: 'target-fit',
    publicRegisters: [
      { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
    ],
    registers: [
      { name: '--gamut--tg-probe', syntax: '<color>', initial: 'rgb(0 0 0)', pin: true },
    ],
    outProp: '--gamut-out',
    steps,
    outExpr: `color-mix(in srgb-linear, color(from ${rgbTree.root} srgb-linear r g b / none), color(from ${aTree.root} srgb-linear none none none / r))`,
    blocks: [
      { at: '@media (color-gamut: p3)', rules: [{ selector: '.target-fit', decls: [{ name: '--gamut--tg-scr', expr: 'display-p3' }] }] },
      { at: '@media (color-gamut: rec2020)', rules: [{ selector: '.target-fit', decls: [{ name: '--gamut--tg-scr', expr: 'rec2020' }] }] },
    ],
  });
}

// Real gamutant color operations for .pipe-v2 (runtime-programmable 2-stage 64-combo pipeline on ONE element!)
const CH_RGB = ['r', 'g', 'b'];
const cvdExpr = (src, kind) => `color(from ${src} srgb-linear ${MACHADO[kind].map((row, i) => {
  const ci = CH_RGB[i];
  const terms = row.map((v, j) => [j, +v.toPrecision(4)]).filter(([j]) => j !== i).map(([j, v], idx) => {
    const abs = String(Math.abs(v));
    const diff = `(${CH_RGB[j]} - ${ci})`;
    return idx === 0 ? `${v < 0 ? '-' : ''}${abs} * ${diff}` : `${v < 0 ? ' - ' : ' + '}${abs} * ${diff}`;
  }).join('');
  return `clamp(0, ${ci} + clamp(0, var(--gamut-severity, 1), 1) * (${terms}), 1)`;
}).join(' ')} / alpha)`;

// 8 real gamutant operations available in EVERY slot of .pipe-v2 (8 x 8 = 64 live runtime combinations on ONE element!)
export const PIPE_V2_OPS = [
  'pass',           // 0: passthrough identity
  'fit-srgb',       // 1: sRGB gamut clip (preserves alpha)
  'fit-p3',         // 2: Display-P3 gamut clip (preserves alpha)
  'hdr-reinhard',   // 3: HDR luminance Reinhard tone-map: c / (1 + max(0, Y))
  'cvd-deutan',     // 4: Machado 2009 deuteranomaly simulation
  'relight-a',      // 5: CIE Illuminant A warm chromatic relighting
  'tint',           // 6: OkLab perceptual tint (var(--gamut-pipe-amount, 25%))
  'contrast-text',  // 7: WCAG contrast-color() text repair (preserves alpha)
];

function pipeV2StageExprs(src) {
  const relightA = `color(from ${src} xyz-d65 ${xyzMatrixRows(RELIGHT_MATRICES.a.eye, { prec: 5 })} / alpha)`;
  const hdrReinhard = `color(from ${src} srgb-linear calc(r / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) calc(g / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) calc(b / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) / alpha)`;
  const contrastRepair = `color-mix(in srgb-linear, color(from contrast-color(${src}) srgb-linear r g b / none), color(from ${src} srgb-linear none none none / alpha))`;
  return [
    src,
    `color(from ${src} srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha)`,
    `color(from ${src} display-p3 clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha)`,
    hdrReinhard,
    cvdExpr(src, 'deutan'),
    relightA,
    `color-mix(in oklab, white var(--gamut-pipe-amount, 25%), ${src})`,
    contrastRepair,
  ];
}

// .pipe-v2: Zero-wrapper, zero-@container, zero-if(), runtime-programmable 2-stage (8x8 = 64 combos) color pipeline!
// Usage:
//   <div class="gamut-pipe-v2" style="--gamut-in: color(display-p3 1 0.2 0.1); --gamut-op-1: var(--gamut-op-cvd-deutan); --gamut-op-2: var(--gamut-op-fit-srgb)">
export function pipeV2Part() {
  const tokenDecls = PIPE_V2_OPS.map((name, i) => ({
    name: `--gamut-op-${name}`,
    expr: opToken(i),
  }));
  const stage1 = buildStageMuxSteps({
    prefix: 'pv1',
    bits: 3,
    opVar: '--gamut-op-1',
    stageExprs: pipeV2StageExprs('var(--gamut--pv0)'),
    outProp: '--gamut--pv1',
    withAlpha: true,
  });
  const stage2 = buildStageMuxSteps({
    prefix: 'pv2',
    bits: 3,
    opVar: '--gamut-op-2',
    stageExprs: pipeV2StageExprs('var(--gamut--pv1)'),
    outProp: '--gamut-pipe-out',
    withAlpha: true,
  });
  return compilePartClass({
    name: 'pipe-v2',
    publicRegisters: [
      { name: '--gamut-pipe-out', syntax: '<color>', inherits: true, initial: 'transparent' },
    ],
    registers: [
      { name: '--gamut--pv1', syntax: '<color>', initial: 'transparent', pin: true },
    ],
    outProp: '--gamut-pipe-out',
    steps: [
      ...tokenDecls,
      { name: '--gamut--pv0', expr: 'var(--gamut-pipe-in, var(--gamut-in, var(--gamut-out)))' },
      ...stage1,
      ...stage2,
    ],
    skipOutDecl: true,
  });
}

// Zero-child single-element ::before self-readback helper for metrics/extract parts (Chrome 158 + WebKit 26.4 + Firefox 161):
// Emits ::before @container style() bit readback (content: "", no var() in counter-reset so Firefox stays live)
// plus ::after { position: absolute; width: anchor-size(--none width, 0px); } so WebKit 26.4 resolves live in 0 frames.
export function emitZeroChildSelfReadbackCss({ cls, resProp, space = 'srgb', specs }) {
  const bitRules = [];
  const sumDecls = [];
  const chs = space.startsWith('xyz') ? 'x y z' : 'r g b';
  let slot = 0;
  for (const { outProp, bits, min = 0, max, chExpr } of specs) {
    const levels = (1 << bits) - 1;
    const scale = max !== undefined ? (max - min) / levels : 1;
    const scaleStr = scale === 1 ? '' : `${+scale.toPrecision(7)} * `;
    const terms = [];
    for (let k = 0; k < bits; k++) {
      const w = 1 << k;
      const bit = k === 0 ? `mod(${chExpr}, 2)`
        : k === bits - 1 ? `calc(${chExpr} - ${w - 1})`
          : `calc(mod(${chExpr}, ${w * 2}) - ${w - 1})`;
      const bitVar = `--gamut--sr-b${slot++}`;
      bitRules.push(`@container style(${resProp}: color(from var(${resProp}) ${space} ${chs} / ${bit})) { ${cls}::before { ${bitVar}: ${w}; } }`);
      terms.push(`var(${bitVar}, 0)`);
    }
    const base = min === 0 ? '' : `${min} + `;
    sumDecls.push(`${outProp}: calc(${base}${scaleStr}(${terms.join(' + ')}));`);
  }
  return [
    `${cls}::before { content: ""; ${sumDecls.join(' ')} }`,
    `${cls}::after { content: ""; position: absolute; width: anchor-size(--none width, 0px); pointer-events: none; visibility: hidden; }`,
    ...bitRules,
  ].join('\n');
}
