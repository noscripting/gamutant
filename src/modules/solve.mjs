// Single-element color extraction and nonlinear solver parts:
//   .extract-24    24-bit bit-exact RGB extractor via Dual-Wedge 2D Conic Bus (lab/conic2d)
//   .apca-text     0-frame 4-observer APCA W3 + Machado 2009 CVD-safe contrast solver (lab/solve)
//   .wcag-cvd      0-frame 4-observer WCAG 2.1 + Machado 2009 CVD-safe contrast solver (lab/solve)
//   .brand-repair  1-element 2D (L, H) APCA + mutual CVD peer-separation brand repair (lab/solve)
//   .theme-solve   0-frame coupled foreground and background APCA repair
//   .paint-unmix   1-element 24-bit 3D 4-pigment physical Kubelka-Munk inverse paint unmixer (lab/solve)
import { stageColor, dot3, mix4Channel } from './color-ir.mjs';
import { IF_SUPPORTS, NOT_ALPHA_SUPPORTS, MACHADO_MATRICES as MACHADO, WCAG_WEIGHTS, APCA_WEIGHTS, APCA_SOFT_CLAMP } from './common.mjs';
import { LINEAR_TO_XYZ } from './active-set-gma.mjs';
import { emitBitReadback } from './metrics.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, schedulePartIr, selectIf } from './part-ir.mjs';

// 0-animation, 0-frame, 0-timeline 24-bit RGB extractor using self-masked bit readback (zero sentinel @property).
export function extract24Part() {
  const res = '--gamut--e24-c';
  const rb = emitBitReadback({
    cls: '.extract-24',
    resVar: `var(${res})`,
    space: 'srgb',
    specs: [
      { outProp: '--gamut-r', bits: 8, chExpr: 'r', rawInt: true },
      { outProp: '--gamut-g', bits: 8, chExpr: 'g', rawInt: true },
      { outProp: '--gamut-b', bits: 8, chExpr: 'b', rawInt: true },
    ],
  });
  return compileFamilyClass({
    registers: [
      { name: '--gamut-r', syntax: '<integer>', inherits: true, initial: '0' },
      { name: '--gamut-g', syntax: '<integer>', inherits: true, initial: '0' },
      { name: '--gamut-b', syntax: '<integer>', inherits: true, initial: '0' },
      { name: res, syntax: '<color>', initial: 'color(srgb 0 0 0 / 1)', pin: true },
    ],
    rules: [
      {
        selector: '.extract-24',
        decls: [
          { name: res, expr: 'color(from var(--gamut-in, rgb(0 0 0)) srgb round(clamp(0, r, 1) * 255, 1) round(clamp(0, g, 1) * 255, 1) round(clamp(0, b, 1) * 255, 1) / 1)' },
        ],
      },
    ],
    blocks: [
      { at: IF_SUPPORTS, rules: [{ selector: '.extract-24', decls: rb.ifDecls }] },
      ...rb.fallbackBlocks,
    ],
  });
}

const RGB = ['r', 'g', 'b'];
const OBSERVERS = [null, MACHADO.protan, MACHADO.deutan, MACHADO.tritan];
const WIDE_TARGETS = ['display-p3', 'rec2020'];
const mul3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const inv3 = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};
const X2S = inv3(LINEAR_TO_XYZ.srgb);
const r6 = (x) => (Math.abs(x) < 1e-12 ? 0 : +x.toFixed(6));
function wideContrastSpec(dest, sevExpr = severity) {
  const isSrgb = dest === 'srgb';
  const D2X = LINEAR_TO_XYZ[dest];
  const OUT = isSrgb ? null : mul3(X2S, D2X);
  const IN = isSrgb ? null : inv3(OUT);
  const Y = isSrgb ? WCAG_WEIGHTS : D2X[1].map(r6);
  const YAP = isSrgb ? APCA_WEIGHTS : D2X[1];
  const apSc = YAP.map((w) => +(w / (1000 ** 2.4)).toPrecision(6));
  const obsMats = OBSERVERS.map((m) => (m ? (isSrgb ? m : mul3(IN, mul3(m, OUT))) : null));
  const c01 = isSrgb
    ? 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1'
    : `${IN.map((row) => `clamp(0, ${dot3(row.map(r6), RGB)}, 1)`).join(' ')} / 1`;
  const dout = isSrgb
    ? 'srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1'
    : `srgb-linear ${OUT.map((row) => `calc(${dot3(row.map(r6), RGB)})`).join(' ')} / 1`;
  const lin = isSrgb
    ? 'r g b / alpha'
    : `${OUT.map((row) => `calc(${dot3(row.map(r6), RGB)})`).join(' ')} / alpha`;
  const apw = `calc(${dot3(apSc, RGB)})`;
  const wy = `calc(${dot3(Y, RGB)})`;
  const wab0 = `calc(${dot3(Y, RGB, { dropZero: true })}) calc(${dot3([0, Y[1], Y[2]], RGB, { dropZero: true })}) none / 1`;
  const wf0 = `clamp(0, max(b / max(0.000001, 2 * r), (b - ${Y[0]}) / max(0.000001, 2 * g)), 1)`;
  const obs = obsMats.map((m) => (m ? `${observedChannels(m, true, sevExpr).map((e) => (e.startsWith('clamp(') ? e : `calc(${e})`)).join(' ')} / alpha` : null));
  return { dest, Y, IN, OUT, obsMats, decls: { c01, dout, lin, apw, wy, wab0, wf0, obs1: obs[1], obs2: obs[2], obs3: obs[3] } };
}
const BLACK_Y = APCA_SOFT_CLAMP.blackY;
const BLACK_POW57 = +(BLACK_Y ** 0.57).toFixed(10);
const BLACK_POW65 = +(BLACK_Y ** 0.65).toFixed(10);
const severity = 'clamp(0, var(--gamut-severity, 1), 1)';
const positive = (x) => `max(0, sign(${x}))`;
const select = (p, a, b) => `((${b}) + ${p} * ((${a}) - (${b})))`;
const rgb = (src, channels, space = 'srgb-linear', alpha = '1') => stageColor(src, channels, { space, alpha });
const mix = (a, b, space) => `color-mix(in ${space}, ${a}, ${b})`;
const destOut = (src, rule) => `color(from ${src} ${rule.tpl('dout', 'srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1')})`;
const destLin = (src, rule) => `color(from ${src} srgb-linear ${rule.tpl('lin', 'r g b / alpha')})`;
const linear = (src, rule = null) => (rule ? rgbTpl(rule, 'c01', src, RGB.map((ch) => `clamp(0, ${ch}, 1)`)) : rgb(src, RGB.map((ch) => `clamp(0, ${ch}, 1)`)));
// Zero-pow, zero-sqrt 2-tangent convex envelope of APCA soft black clamp y + max(0, 0.022 - y)^1.414
// (max |ΔY| = 1.0e-4, max |ΔLc| = 0.036 across [0, 1]; strictly >= 0.00448 so downstream pow() is interval-safe).
const soften = (y) => `max(0.00448, ${y}, 0.00448 + 0.741 * ${y}, 0.00348 + 0.83 * ${y})`;

const apcaPow = (x, p) => `exp(${p} * log(${x}))`;
const warpCbrt = (ch, scale = 1) => (scale === 1 ? `exp(log(${ch}) / 3)` : `${scale} * exp(log(${ch}) / 3)`);
// Exact linear toe inverse of APCA soft black clamp clamped >= 0 (raw(0.022)=0.022, raw(<=BLACK_Y)=0).
const linRaw = (y) => `max(0, ${y} - 0.26183 * max(0, 0.022 - ${y}))`;
const warpSgnc = (ch) => `sign(${ch}) * exp(log(abs(${ch})) / 3)`;
function observedChannels(m, upper = true, sevExpr = severity) {
  return m ? m.map((row, i) => {
    const delta = row.map((v, j) => +(v - Number(i === j)).toFixed(6));
    const expr = `${RGB[i]} + ${sevExpr} * ${dot3(delta, RGB)}`;
    return upper ? `clamp(0, ${expr}, 1)` : `max(0, ${expr})`;
  }) : RGB;
}
const observer = (rule, src, m, upper = true, key = null) => (m
  ? (key ? rgbTpl(rule, key, src, observedChannels(m, upper, rule.sev()), 'srgb-linear', 'alpha') : rgb(src, observedChannels(m, upper, rule.sev()), 'srgb-linear', 'alpha'))
  : src);

const SHARED_APCA_KEYS = new Set([
  'sev', 'q', 'c01', 'dout', 'lin', 'obs1', 'obs2', 'obs3', 'apenc', 'apw', 'wy', 'apy0', 'apy1', 'apy2', 'apy3',
  'soft', 'aimb', 'aimb1', 'rawb', 'rng', 'pass',
  'p56', 'p57', 'p62', 'p65', 'q56', 'q57', 'q62', 'q65',
  'wflp', 'wab0', 'wf0',
  'ray-in', 'ray-bg', 'ray-pd', 'ray-offx', 'ray-q0', 'ray-q1', 'ray-q2', 'ray-q3', 'ray-u', 'ray-ub', 'ray-out',
]);

function solverRule(cls, stem, shared = null, { apcaFn = false, aggressive = true } = {}) {
  const helpers = new Map();
  const pubDefs = [], regDefs = [], helperSteps = [], writeSteps = [];
  const property = (name, syntax, init, inherits) => {
    const def = { name, syntax, initial: String(init), inherits };
    if (inherits) pubDefs.push(def);
    else regDefs.push(def);
  };
  const write = (name, value) => {
    writeSteps.push({ name, expr: value });
  };
  const tpl = (key, body) => {
    if (shared && SHARED_APCA_KEYS.has(key)) {
      const name = `--gamut--sv-${key}`;
      const cur = shared.get(name);
      if (!cur) shared.set(name, { body, classes: new Set([cls]) });
      else if (cur.body === body) cur.classes.add(cls);
      else throw new Error(`solve: shared macro ${name} mismatch across ${cls}`);
      return `var(${name})`;
    }
    const name = `--gamut--${stem}-${key}`;
    if (!helpers.has(name)) {
      helpers.set(name, body);
      helperSteps.push({ name, expr: body });
    }
    return `var(${name})`;
  };
  const reg = (name, value, init = 'transparent') => {
    const key = `--gamut--${stem}-${name}`;
    property(key, '<color>', init, false);
    write(key, value);
    return `var(${key})`;
  };

  const pin = (name, value) => {
    const key = `--gamut--${stem}-${name}`;
    regDefs.push({ name: key, syntax: '<color>', initial: 'transparent', pin: true });
    write(key, value);
    return `var(${key})`;
  };
  const regNum = (name, value) => {
    const key = `--gamut--${stem}-${name}`;
    property(key, '<number>', '0', false);
    write(key, value);
    return `var(${key})`;
  };
  let sevRef = null;
  const sev = () => (sevRef ??= shared ? tpl('sev', severity) : unreg('sev', severity));
  const unreg = (name, value) => {
    const key = `--gamut--${stem}-${name}`;
    write(key, value);
    return `var(${key})`;
  };
  const toIr = ({ name, args, outProp = '--gamut-out', drop = [], noEval = [], fallback = 'transparent' }) => {
    const dropSet = new Set(drop);
    const noEvalSet = new Set(noEval);
    let outExpr = fallback;
    const steps = [...helperSteps];
    for (const s of writeSteps) {
      if (s.name === outProp) outExpr = s.expr;
      else if (!dropSet.has(s.name)) steps.push(s);
    }
    return {
      name,
      args,
      outProp,
      fallback,
      publicRegisters: pubDefs,
      registers: regDefs.filter((r) => !dropSet.has(r.name)).map((r) => (noEvalSet.has(r.name) ? { ...r, fnEval: false } : r)),
      steps,
      outExpr,
    };
  };
  const css = (blocks = []) => compilePartClass(schedulePartIr({
    name: cls.slice(1),
    selector: cls,
    publicRegisters: pubDefs,
    registers: regDefs,
    steps: [...helperSteps, ...writeSteps],
    skipOutDecl: true,
    blocks,
  }, { aggressive }));
  return { reg, pin, regNum, sev, unreg, write, property, tpl, apcaFn, shared, toIr, css };
}

function rgbTpl(rule, key, src, channels, space = 'srgb-linear', alpha = '1') {
  const sample = rgb('__S__', channels, space, alpha);
  const pre = space === 'oklab' || space === 'oklch' ? `${space}(from __S__ ` : `color(from __S__ ${space} `;
  const ref = rule.tpl(key, sample.slice(pre.length, -1));
  return space === 'oklab' || space === 'oklch' ? `${space}(from ${src} ${ref})` : `color(from ${src} ${space} ${ref})`;
}

// The first two lanes come from a nested mix. Its third lane must be a
// literal zero, since Firefox can turn a missing inner channel into zero.
function packTriple(values, space) {
  const masks = [
    [values[0].value, 'none', '0'],
    ['none', values[1].value, '0'],
    ['none', 'none', `2 * (${values[2].value})`],
  ];
  const [a, b, c] = values.slice(0, 3).map(({ src }, i) => rgb(src, masks[i], space));
  return mix(mix(a, b, space), c, space);
}

function joinLanes(a, aLanes, b, bLanes, space) {
  return mix(rgb(a, aLanes, space), rgb(b, bLanes, space), space);
}

// Only the 0/1 direction rides in mix alpha. Continuous values always
// cross a mix in its unbounded numeric channels. Hoist each rule's pole
// direction color once (unregistered) instead of repeating it at every mix.
const poleDirMap = new WeakMap();
function poleDirOf(rule, direction, space) {
  const expr = space === 'srgb-linear'
    ? rgb(direction, ['none', 'none', 'none'], space, 'calc(0.5 + 0.5 * r)')
    : rgb(rgb(direction, [0, 0, 0], 'srgb-linear', 'calc(0.5 + 0.5 * r)'), ['none', 'none', 'none'], space, 'alpha');
  if (!rule) return expr;
  let cache = poleDirMap.get(rule);
  if (!cache) { cache = new Map(); poleDirMap.set(rule, cache); }
  const k = `${direction}\0${space}`;
  if (!cache.has(k)) cache.set(k, rule.unreg(`pd${cache.size || ''}`, expr));
  return cache.get(k);
}
function withDirection(src, direction, space, rule = null) {
  return mix(rgb(src, RGB, space, 'none'), poleDirOf(rule, direction, space), space);
}
const readDirection = '(2 * alpha - 1)';

const APCA_SCALED = APCA_WEIGHTS.map((w) => +(w / (1000 ** 2.4)).toPrecision(6));
const APCA_DOT = dot3(APCA_SCALED, RGB);
const APCA_ENC_CHANNELS = RGB.map((ch) => `clamp(0, 1055 * ${ch} - 0.055, 1054.945)`);
const APCA_Y_MASKS = [
  [APCA_DOT, 'none', '0'],
  ['none', APCA_DOT, '0'],
  ['none', 'none', `2 * ${APCA_DOT}`],
  [APCA_DOT, '0', '0'],
];

// Shared APCA luminance (--sv-la0/1) helpers for fn/gamutant-fn.css (supports --gamut-target: srgb | display-p3 | rec2020).
export function apcaSharedFunctions() {
  const space = 'srgb-linear';
  const specs = ['srgb', ...WIDE_TARGETS].map((d) => wideContrastSpec(d, 'var(--gamut--sv-s)'));
  const selKey = (k) => selectIf('--gamut-target', specs.map((s) => [s.dest, s.decls[k]]), 'srgb');
  const apw = 'var(--gamut--sv-apw)';
  const masks = [[apw, 'none', '0'], ['none', apw, '0'], ['none', 'none', `2 * ${apw}`], [apw, '0', '0']];
  const yObs = OBSERVERS.map((m, i) => {
    const o = m ? `color(from var(--gamut--sv-c) ${space} var(--gamut--sv-obs${i}))` : 'var(--gamut--sv-c)';
    const enc = rgb(o, APCA_ENC_CHANNELS, 'srgb');
    return rgb(enc, masks[i], space);
  });
  const la0 = mix(mix(yObs[0], yObs[1], space), yObs[2], space);
  const la1 = yObs[3];
  return [
    compileHelperFunction({
      fnName: '--gamut--sv-la0',
      args: ['--gamut--sv-c <color>: transparent', '--gamut--sv-s <number>: 1'],
      steps: [
        { name: '--gamut--sv-apw', expr: selKey('apw') },
        { name: '--gamut--sv-obs1', expr: selKey('obs1') },
        { name: '--gamut--sv-obs2', expr: selKey('obs2') },
      ],
      result: la0,
    }),
    compileHelperFunction({
      fnName: '--gamut--sv-la1',
      args: ['--gamut--sv-c <color>: transparent', '--gamut--sv-s <number>: 1'],
      steps: [
        { name: '--gamut--sv-apw', expr: selKey('apw') },
        { name: '--gamut--sv-obs3', expr: selKey('obs3') },
      ],
      result: la1,
    }),
  ].join('\n');
}

// Evaluate 4-observer luminance across normal + Machado CVD views. For APCA, use native 3-lane
// srgb-linear -> srgb -> srgb-linear with 1055*c - 0.055 scaling (exact s^2.4 * 1000^2.4, 0 pow()).
function luminances(rule, name, src, apca, { soft = false, root = false, register = true, obs = null, useFn = rule.apcaFn } = {}) {
  const space = 'srgb-linear';
  const wrap = (raw, i) => {
    let expr = soft ? rgbTpl(rule, 'soft', raw, RGB.map(soften), space, 'none') : raw;
    if (root) expr = rgbTpl(rule, 'cbrt2', expr, RGB.map((ch) => warpCbrt(ch, 2)), space);
    const regHere = Array.isArray(register) ? register[i] : register;
    return regHere === 'pin' ? rule.pin(name + i, expr)
      : regHere === 'unreg' ? rule.unreg(name + i, expr)
      : regHere ? rule.reg(name + i, expr) : expr;
  };
  if (apca && useFn) {
    const s = rule.sev();
    return [0, 1].map((i) => wrap(`--gamut--sv-la${i}(${src}, ${s})`, i));
  }
  if (apca) {
    const apw = rule.tpl('apw', `calc(${APCA_DOT})`);
    const masks = [
      [apw, 'none', '0'],
      ['none', apw, '0'],
      ['none', 'none', `2 * ${apw}`],
      [apw, '0', '0'],
    ];
    const yObs = OBSERVERS.map((m, i) => {
      const o = obs ? obs[i] : (m ? observer(rule, src, m, true, `obs${i}`) : src);
      const enc = rgbTpl(rule, 'apenc', o, APCA_ENC_CHANNELS, 'srgb');
      return rgbTpl(rule, `apy${i}`, enc, masks[i], space);
    });
    return [mix(mix(yObs[0], yObs[1], space), yObs[2], space), yObs[3]].map(wrap);
  }
  const wDot = rule.tpl('wy', `calc(${dot3(WCAG_WEIGHTS, RGB)})`);
  const wMasks = [[wDot, 'none', '0'], ['none', wDot, '0'], ['none', 'none', `2 * ${wDot}`], [wDot, '0', '0']];
  const wObs = OBSERVERS.map((m, i) => {
    const o = m ? observer(rule, src, m, true, `obs${i}`) : src;
    return rgb(o, wMasks[i], space);
  });
  return [mix(mix(wObs[0], wObs[1], space), wObs[2], space), wObs[3]].map(wrap);
}

function rangeOf([three, one], space, rule = null) {
  const a = rule
    ? rgbTpl(rule, 'rng', three, ['min(r, g, b)', 'max(r, g, b)', 'none'], space)
    : rgb(three, ['min(r, g, b)', 'max(r, g, b)', 'none'], space);
  const b = rgb(one, ['none', 'none', 'r'], space);
  return mix(a, b, space);
}

function worst([three, one], space) {
  return joinLanes(three, [`min(r, g, b)`, 'none', '0'], one, ['none', 'r', '0'], space);
}

const apcaBar = (target) => `(max(0.1, ${target} / 100 + 0.027) / 1.14)`;
const apcaBarRef = (rule, target) => (target === 'var(--gamut-lc, 60)' ? rule.tpl('q', `calc(${apcaBar(target)})`) : apcaBar(target));

// Shared 4-observer APCA polarity vectors [3-lane obs 0..2, 1-lane obs 3] for dark (yB^0.56 - yF^0.57)
// and light (yF^0.62 - yB^0.65), using 1-lane macros on obs 3 to avoid 8 dead pow() evaluations per solver.
function apcaPolarityVecs(rule, yF, yB, space) {
  const fwd = (src, key, exp, scale) => rgbTpl(rule, key, src, RGB.map((ch) => `${scale} * ${apcaPow(ch, exp)}`), space);
  const fwd1 = (src, key, exp, scale) => rgbTpl(rule, key, src, [`${scale} * ${apcaPow('r', exp)}`, '0', '0'], space);
  const d3 = mix(fwd(yB[0], 'p56', '0.56', '2'), fwd(yF[0], 'p57', '0.57', '-2'), space);
  const l3 = mix(fwd(yF[0], 'p62', '0.62', '2'), fwd(yB[0], 'p65', '0.65', '-2'), space);
  const d1 = mix(fwd1(yB[1], 'q56', '0.56', '2'), fwd1(yF[1], 'q57', '0.57', '-2'), space);
  const l1 = mix(fwd1(yF[1], 'q62', '0.62', '2'), fwd1(yB[1], 'q65', '0.65', '-2'), space);
  return { d3, d1, l3, l1 };
}

// Vectorized 4-observer APCA preserve check: 1 iff want <= 0 or every observer reaches max(dark, light) >= q.
// Evaluates the 3-observer lanes in 2 vectorized passes instead of 3 scalar joinLanes + packTriple.
function apcaPreserveFromVecs(rule, { d3, d1, l3, l1 }, q, want, space) {
  const pass = (ch) => `min(1, sign(${ch} - ${q}) + 1)`;
  const both3 = mix(rgbTpl(rule, 'pass', d3, RGB.map(pass), space), rgbTpl(rule, 'pass', l3, RGB.map(pass), space), space);
  const both1 = mix(rgbTpl(rule, 'pass', d1, RGB.map(pass), space), rgbTpl(rule, 'pass', l1, RGB.map(pass), space), space);
  return rgb(joinLanes(both3, ['sign(min(r, g, b))', 'none', 0], both1, ['none', 'sign(r)', 0], space),
    [`1 - (1 - min(r, g)) * ${positive(want)}`, 0, 0], space);
}
function apcaPreserve(rule, yF, yB, q, want, space) {
  return apcaPreserveFromVecs(rule, apcaPolarityVecs(rule, yF, yB, space), q, want, space);
}

function apcaPole(rule, ys, target, { pinPole = false, wantHard = false } = {}) {
  const space = 'srgb-linear';
  const q = apcaBarRef(rule, target);
  const ext = rgb(rangeOf(ys, space, rule), ['min(r, b)', 'max(g, b)', 0], space);
  const p = positive(`${+(1 + BLACK_POW57).toPrecision(6)} - ${apcaPow('g', '0.65')} - ${apcaPow('r', '0.56')}`);
  if (!wantHard) return (pinPole ? rule.pin : rule.unreg)('pole', rgb(ext, [p, 0, 0], space));
  const hardIn = rgb(rgb(ext, ['r', 'g', p], space), ['r + b * (g - r)', 0, 0], space, 'calc(0.5 + 0.5 * b)');
  const bounds = (y) => `exp((1.895869 - 0.282966 * alpha) * log(max(0, exp((0.47 + 0.18 * alpha) * log(${y})) + (4 * alpha - 3) * ${q})))`;
  const aim = rgbTpl(rule, 'aimb1', hardIn, [bounds('r'), '0', '0'], space, 'alpha');
  const raw = rgbTpl(rule, 'rawb', aim, RGB.map(linRaw), space, 'alpha');
  // Hardware oklab cbrt(r) on neutral gray (r, r, r) replaces exp(log(r) / 3) with 0 pow()/exp()/log().
  return (pinPole ? rule.pin : rule.reg)('pole', rgb(rgb(raw, ['r', 'r', 'r'], space, 'alpha'), ['l', '2 * alpha - 1', 0], 'oklab'));
}

// Shared 4-observer srgb-linear ray solver kernel used by BOTH .apca-text and .wcag-cvd.
// From the neutral pole an observed channel is clamp(u * q, 0, 1); single-cap (red) exact piecewise-linear inverse
// covers all 4 observers (normal, protan, deutan, tritan: 0.00 undershoot across 5,000 random cases) with ONE template pair.
function invertWcagRay(rule, yq, bound, lane) {
  const space = 'srgb-linear';
  const bLane = rgb(bound, ['none', 'none', lane], space);
  const both = mix(yq, bLane, space);
  const first = rule.tpl('wf0', `clamp(0, max(b / max(0.000001, 2 * r), (b - ${WCAG_WEIGHTS[0]}) / max(0.000001, 2 * g)), 1)`);
  return { src: both, value: first };
}

const flipCh = (ch) => `${ch} + ${readDirection} * (1 - 2 * ${ch})`;

function fromNeutral(halfSeedOffset, retain, pole, rule, { shared = false } = {}) {
  const space = 'srgb-linear';
  const uB = shared ? rule.tpl('ray-ub', rgb(retain, ['none', 'none', 'r'], space)) : rule.unreg('ub', rgb(retain, ['none', 'none', 'r'], space));
  const rg = rgb(mix(rgb(halfSeedOffset, ['r', 'g', 'none'], space), uB, space), ['2 * r * b', '2 * g * b', 'none'], space);
  const bl = rgb(mix(rgb(halfSeedOffset, ['b', 'none', 'none'], space), uB, space), ['none', 'none', '2 * r * b'], space);
  const scaled = mix(rg, bl, space);
  const pd = shared ? 'var(--gamut--sv-ray-pd)' : poleDirOf(rule, pole, space);
  return destOut(rgbTpl(rule, 'wflp', mix(rgb(scaled, RGB, space, 'none'), pd, space), RGB.map(flipCh), space), rule);
}

function solveLinearRay(rule, seed, pole, limits, keep, uRegName = 'off') {
  const space = 'srgb-linear';
  const aSlope = dot3(WCAG_WEIGHTS, RGB, { dropZero: true });
  const bSlope = dot3([0, WCAG_WEIGHTS[1], WCAG_WEIGHTS[2]], RGB, { dropZero: true });
  const mkYq = (src, m, i) => rgbTpl(rule, 'wab0', observer(rule, src, m, true, i ? `obs${i}` : null), [aSlope, bSlope, 'none'], space);
  if (rule.shared) {
    // Share the ENTIRE 4-observer linear-ray inverter + neutral interpolator across .apca-text and .wcag-cvd!
    // Pin u (ap-t0 / wc-off) rather than offRef so fromNeutral's rg+bl branches don't evaluate invertWcagRay+keep twice!
    rule.write('--gamut--sv-pole', pole);
    rule.write('--gamut--sv-lim0', limits[0]);
    rule.write('--gamut--sv-lim1', limits[1]);
    const pd = rule.tpl('ray-pd', rgb('var(--gamut--sv-pole)', ['none', 'none', 'none'], space, 'calc(0.5 + 0.5 * r)'));
    const seedFlipped = rgbTpl(rule, 'wflp', mix(rgb(seed, RGB, space, 'none'), pd, space), RGB.map(flipCh), space);
    const offRef = rule.tpl('ray-offx', rgb(seedFlipped, ['0.5 * r', '0.5 * g', '0.5 * b'], space));
    const yqs = OBSERVERS.map((m, i) => rule.tpl(`ray-q${i}`, mkYq(offRef, m, i)));
    const keepExpr = typeof keep === 'function' ? keep(yqs) : keep;
    rule.write('--gamut--sv-keep', keepExpr);
    const candidates = yqs.map((yq, i) => {
      const [src, lane] = i < 3 ? ['var(--gamut--sv-lim0)', RGB[i]] : ['var(--gamut--sv-lim1)', 'r'];
      return invertWcagRay(rule, yq, src, lane);
    });
    const retained = reduceScores(candidates, space);
    const uExpr = rule.tpl('ray-u', rgb(joinLanes(retained, ['r', 'none', 0], 'var(--gamut--sv-keep)', ['none', 'r', 0], space),
      ['r + g * (1 - r)', 0, 0], space));
    const pinnedU = rule.pin(uRegName, uExpr);
    rule.write('--gamut--sv-off', pinnedU);
    return rule.tpl('ray-out', fromNeutral(offRef, 'var(--gamut--sv-off)', 'var(--gamut--sv-pole)', rule, { shared: true }));
  }
  const seedFlipped = rgbTpl(rule, 'wflp', withDirection(seed, pole, space, rule), RGB.map(flipCh), space);
  const halfSeedOffset = rule.unreg('offx', rgb(seedFlipped, ['0.5 * r', '0.5 * g', '0.5 * b'], space));
  const yqs = OBSERVERS.map((m, i) => rule.unreg('y' + i, mkYq(halfSeedOffset, m, i)));
  const keepExpr = typeof keep === 'function' ? keep(yqs) : keep;
  const candidates = yqs.map((yq, i) => {
    const [src, lane] = i < 3 ? [limits[0], RGB[i]] : [limits[1], 'r'];
    return invertWcagRay(rule, yq, src, lane);
  });
  const retained = reduceScores(candidates, space);
  const u = rule.pin(uRegName, rgb(joinLanes(retained, ['r', 'none', 0], keepExpr, ['none', 'r', 0], space),
    ['r + g * (1 - r)', 0, 0], space));
  return fromNeutral(halfSeedOffset, u, pole, rule);
}

// 0-sample Jensen-exact srgb-linear ray APCA + 4-observer CVD solver sharing solveLinearRay() with .wcag-cvd.
export function apcaTextPart({ sampleFn = false, shared = null } = {}) {
  const space = 'srgb-linear';
  const rule = solverRule('.apca-text', 'ap', shared, { apcaFn: sampleFn });
  const { unreg } = rule;
  const target = 'var(--gamut-lc, 60)';
  const q = apcaBarRef(rule, target);
  const seed = shared ? rule.tpl('ray-in', linear('var(--gamut-fg, #eb2d2d)', rule)) : unreg('in', linear('var(--gamut-fg, #eb2d2d)', rule));
  const bg = shared ? rule.tpl('ray-bg', linear('var(--gamut-bg, #12161e)', rule)) : unreg('bg', linear('var(--gamut-bg, #12161e)', rule));
  const ys = luminances(rule, 'b', bg, true, { soft: true, register: sampleFn ? true : 'unreg' });
  const pole = apcaPole(rule, ys, target, { pinPole: !sampleFn, wantHard: false });
  const pd = shared ? 'var(--gamut--sv-ray-pd)' : poleDirOf(rule, pole, space);
  const bounds = (y) => `exp((1.895869 - 0.282966 * alpha) * log(max(0, exp((0.47 + 0.18 * alpha) * log(${y})) + (4 * alpha - 3) * ${q})))`;
  // Negative limit when raw > 1 (unreachable white) is clamped to u=0 by invertWcagRay's clamp(0, ..., 1), so min(1, ...) is dead.
  const limCh = (ch) => `(2 * alpha - 1) * (1 - 0.88 * ${ch} - 0.12 * sqrt(${ch})) + (2 - 2 * alpha) * ${ch}`;
  const limits = ys.map((v, i) => {
    const aim = i === 1
      ? rgbTpl(rule, 'aimb1', mix(sampleFn ? rgb(v, RGB, space, 'none') : v, pd, space), [bounds('r'), '0', '0'], space, 'alpha')
      : rgbTpl(rule, 'aimb', mix(sampleFn ? rgb(v, RGB, space, 'none') : v, pd, space), RGB.map(bounds), space, 'alpha');
    const raw = rgbTpl(rule, 'rawb', aim, RGB.map(linRaw), space, 'alpha');
    const limExpr = i === 1 ? rgb(raw, [limCh('r'), '0', '0'], space) : rgbTpl(rule, 'alim', raw, RGB.map(limCh), space);
    return (i === 0 && !sampleFn ? rule.pin : unreg)(i === 0 ? 'bound0' : 'limit1', limExpr);
  });
  const sSoft = luminances(rule, 'f', seed, true, { soft: true, register: sampleFn ? true : 'unreg' });
  const keep = apcaPreserve(rule, sSoft, ys, q, target, space);
  // Pinning pole/bound0/t0 catches invalid --gamut-bg (transparent fallback), so mix --gamut-bg at 0% for FL5 IACVT.
  rule.write('--gamut-text', `color-mix(in srgb-linear, ${solveLinearRay(rule, seed, pole, limits, keep, 't0')} 100%, var(--gamut-bg, #12161e) 0%)`);
  return sampleFn ? { css: rule.css(), fn: null, rule } : rule.css();
}

export function wcagCvdPart({ shared = null, returnRule = false } = {}) {
  const space = 'srgb-linear';
  const rule = solverRule('.wcag-cvd', 'wc', shared);
  const { unreg } = rule;
  const ratio = unreg('rat', 'max(1, var(--gamut-ratio, 4.5))');
  const seed = shared ? rule.tpl('ray-in', linear('var(--gamut-fg, #eb2d2d)', rule)) : unreg('in', linear('var(--gamut-fg, #eb2d2d)', rule));
  const bg = shared ? rule.tpl('ray-bg', linear('var(--gamut-bg, #12161e)', rule)) : unreg('bg', linear('var(--gamut-bg, #12161e)', rule));
  const b = luminances(rule, 'b', bg, false, { register: 'pin' });
  const pole = unreg('pole', rgb(rangeOf(b, space, rule), [
    positive('1.05 / (max(g, b) + 0.05) - 20 * min(r, b) - 1'), 0, 0,
  ], space));
  const pd = shared ? 'var(--gamut--sv-ray-pd)' : poleDirOf(rule, pole, space);
  const limCh = (ch) => `${readDirection} * (1.05 - (${ch} + 0.05) * ${ratio}) + (2 - 2 * alpha) * ((${ch} + 0.05) / ${ratio} - 0.05)`;
  const mkLim = (src, dir, name) => unreg(name, rgbTpl(rule, 'wlim', mix(rgb(src, RGB, space, 'none'), dir, space), RGB.map(limCh), space));
  const limits = b.map((src, i) => mkLim(src, pd, 'limit' + i));
  // Dual-limit identity: oppLimit(pole) = 1 - limit(1 - pole), and 2*Y(q_i) = seed distance from pole across all 4 CVD observers
  // (Machado rows sum to 1), reusing ray-q0..3, wab0, and wlim to eliminate seed luminances + wopp template completely!
  const revDir = unreg('rpd', rgb(pole, ['none', 'none', 'none'], space, 'calc(1 - 0.5 * r)'));
  const revLimits = b.map((src, i) => mkLim(src, revDir, 'rlim' + i));
  const keepFn = (yqs) => {
    const qY0 = packTriple([0, 1, 2].map((i) => ({ src: yqs[i], value: '2 * r' })), space);
    const m012 = mix(qY0, revLimits[0], space);
    const m3 = mix(rgb(yqs[3], ['2 * r', 0, 0], space), revLimits[1], space);
    return rgb(joinLanes(m012, ['min(r, g, b)', 'none', 0], m3, ['none', 'r', 0], space),
      ['min(1, sign(min(r, g) - 0.5) + 1)', 0, 0], space);
  };
  rule.write('--gamut-text', solveLinearRay(rule, seed, pole, limits, keepFn, 'off'));
  return returnRule ? rule : rule.css();
}

const brandL = (level) => `(0.05 + ${level} * 0.062)`;
const brandLevel = (l) => `clamp(0, (${l} - 0.05) / 0.062, 15)`;
const taper = (l) => `min(1, 2.2 * min(${l}, 1 - ${l}))`;
const brandHue = (i) => `16.875 * (${i})`;

// Pose carries the lightness (r) and 1-bit hue index (g in {0, 1}).
// Fractional L rides through neutral linear RGB and the engine's own conversion to OKLCh.
function brandAt(rule, chroma, pose, outSpace = 'srgb-linear') {
  const gray = rgbTpl(rule, 'gry', pose, RGB.map(() => 'r * r * r'), 'srgb-linear', 'calc(0.5 + 0.5 * g)');
  const focus = rgb(gray, ['l', 'none', 'none'], 'oklch', 'alpha');
  const poseColor = rgbTpl(rule, 'bat', mix(focus, chroma, 'oklch'), ['l', `c * ${taper('l')}`, `h + ${brandHue('2 * alpha - 1')}`], 'oklch', '1');
  const clamped = linear(poseColor, rule);
  return outSpace === 'srgb' ? destOut(clamped, rule) : clamped;
}

// Publish the four lightness bits and one hue bit synchronously on the host (where if() parses)
// and on direct children via @container style(), with zero animations, zero layout reads, and zero ::before pollution.
function brandReadback(rule, pose, { brandL, brandHue }) {
  rule.property('--gamut-dl', '<number>', '0.5', true);
  rule.property('--gamut-dh', '<number>', '0', true);
  const rb = emitBitReadback({
    cls: '.brand-repair',
    resVar: pose,
    bitPrefix: '--gamut--rbo',
    specs: [
      { outProp: '--gamut-dl', bits: 4, chExpr: 'r', rawInt: true, formatExpr: brandL },
      { outProp: '--gamut-dh', bits: 1, chExpr: 'g', rawInt: true, formatExpr: brandHue },
    ],
  });
  return [
    { at: IF_SUPPORTS, rules: [{ selector: '.brand-repair', decls: rb.ifDecls }] },
    ...rb.fallbackBlocks,
  ];
}

export function brandRepairPart(readback = brandReadback, { projFn = false, shared = null } = {}) {
  const space = 'srgb-linear';
  const rule = solverRule('.brand-repair', 'br', shared, { apcaFn: projFn });
  const { reg, unreg } = rule;
  const target = 'var(--gamut-lc, 60)', separation = 'max(0, var(--gamut-sep, 0.16))';
  const seed = unreg('in', rgb('var(--gamut-in, #22c55e)', ['l', 'c', 'h + 0'], 'oklch'));
  const bg = unreg('bg', linear('var(--gamut-bg, #fff)', rule));
  const peer = unreg('peer', linear('var(--gamut-peer, #eab308)', rule));
  const pole = apcaPole(rule, luminances(rule, 'bgY', bg, true, { soft: true, register: projFn ? true : 'unreg' }), target, { pinPole: !projFn, wantHard: true });
  const invPeer = OBSERVERS.map((m, i) => unreg('peer' + i, rgbTpl(rule, 'invp', destLin(observer(rule, peer, m, true, i ? `obs${i}` : null), rule), ['1 - l', '-1 * a', '-1 * b'], 'oklab', 'none')));
  const seedChr = unreg('chr', rgb(seed, ['none', 'c', 'h'], 'oklch', 'none'));
  // Pick hue bit (0 or +16.875 deg) directly in oklch via mod(h_seed - h_peer + 1, 1) < 0.5 (no sin/deg or srgb-linear bounce).
  const hS = rgb(seed, ['h / 360', 'none', 0], 'oklch');
  const hP = rgb(peer, ['none', 'calc((h + 0) / 360)', 0], 'oklch');
  const hBit = rgb(rgb(mix(hS, hP, 'oklch'), [0, 0, 0], 'oklch', positive('0.5 - mod(l - c + 1, 1)')), ['none', 'alpha', 0], space);
  // pole is oklab(l=cbrt(raw(aim)), a=poleDir, b=0); mix directly in oklab with seed L, then transfer lStart via alpha.
  const grayE = '(0.016 + 0.08 * a + 0.944 * b)';
  const lStartOk = rgb(mix(rgb(seed, ['l', 'none', 'none'], 'oklab'), rgb(pole, ['none', 'a', 'l'], 'oklab'), 'oklab'),
    [0, 0, 0], 'oklab', `clamp(0.05, l + ${positive(target)} * (2 * a - 1) * max(0, (2 * a - 1) * (${grayE} - l)), 0.98)`);
  const lStartOnly = rgb(lStartOk, ['alpha', 'none', 0], space);
  const pose0 = unreg('ls', mix(lStartOnly, hBit, space));
  const poleDir = unreg('pd', rgb(rgb(pole, [0, 0, 0], 'oklab', 'calc(0.5 + 0.5 * a)'), ['none', 'none', 'none'], space, 'alpha'));
  const withPoleDir = (src) => mix(rgb(src, RGB, space, 'none'), poleDir, space);

  const sepVal = unreg('sp', `calc(${separation} + 0.003)`);
  const peerOff = (cand) => {
    const l = '(2 * l - 1)', rem = rule.tpl('rm', `(${sepVal} * ${sepVal} - 4 * (a * a + b * b))`);
    const needed = `sqrt(max(0, ${rem}))`;
    const violates = positive(`${rem} - ${l} * ${l}`);
    // When violates=1, rem > l^2 => sqrt(rem) > |l| >= s*l, so the product is strictly >= 0 (no clamp needed).
    const exVal = rule.tpl('exv', `calc(${violates} * (${needed} - (4 * alpha - 3) * ${l}))`);
    const exit = OBSERVERS.map((m, i) => {
      const o = destLin(m ? observer(rule, cand, m, true, `obs${i}`) : cand, rule);
      const d = mix(o, invPeer[i], 'oklab');
      return rgb(d, i % 2 ? ['none', exVal, 0] : [exVal, 'none', 0], 'oklab');
    });
    const ex01 = rgb(mix(exit[0], exit[1], 'oklab'), ['max(l, a)', 'none', 0], 'oklab');
    const ex23 = rgb(mix(exit[2], exit[3], 'oklab'), ['none', 'max(l, a)', 0], 'oklab');
    return rgb(mix(ex01, ex23, 'oklab'), [0, 0, 0], 'oklab', 'max(l, a)');
  };

  // Evaluate 4-observer peer-separation shift ONCE at pose0 = (lStart, pickH), then snap to the 4-bit L / 1-bit hue grid.
  const cand = unreg('ch0', withPoleDir(brandAt(rule, seedChr, pose0)));
  const off = peerOff(cand);
  const pick = withPoleDir(joinLanes(pose0, ['r', 'g', 'none'], off, ['none', 'none', 'alpha'], space));
  const settledExpr = rgb(pick, [`clamp(0, round(down, (r + (4 * alpha - 3) * 1.06 * b - 0.05) / 0.062, 1) + ${readDirection}, 15)`, 'g', 0], space);
  let settled;
  if (projFn) {
    settled = reg('out', settledExpr);
  } else {
    rule.property('--gamut--rb-o', '<color>', 'color(srgb-linear 0 0 0 / 1)', false);
    rule.write('--gamut--rb-o', settledExpr);
    settled = 'var(--gamut--rb-o)';
  }
  rule.write('--gamut-out', brandAt(rule, seedChr, rgb(settled, [brandL('r'), 'g', 'b'], space), 'srgb'));
  if (projFn) return { css: rule.css(), fn: null, rule };
  const bridge = readback(rule, settled, { brandL, brandLevel, brandHue });
  return rule.css(Array.isArray(bridge) ? bridge : [bridge]);
}

function reduceScores(entries, space) {
  if (entries.length === 2) {
    return rgb(joinLanes(entries[0].src, [entries[0].value, 'none', 0], entries[1].src, ['none', entries[1].value, 0], space), ['min(r, g)', 0, 0], space);
  }
  const a = packTriple(entries, space);
  if (entries.length === 3) return rgb(a, ['min(r, g, b)', 0, 0], space);
  const b = rgb(entries[3].src, [entries[3].value, 0, 0], space);
  return rgb(worst([a, b], space), ['min(r, g)', 0, 0], space);
}

export function themeSolvePart({ shared = null } = {}) {
  const space = 'srgb-linear';
  const rule = solverRule('.theme-solve', 'th', shared);
  const { pin, unreg } = rule;
  const want = 'var(--gamut-lc, 60)';
  const target = apcaBarRef(rule, want);
  const fg = unreg('fg', 'var(--gamut-fg, #eb5844)');
  const bg = unreg('bg', 'var(--gamut-bg, #8e363a)');
  const fgLin = unreg('fgl', linear(fg, rule));
  const bgLin = unreg('bgl', linear(bg, rule));
  const fp = unreg('fp', rgb(fg, ['l', 'a', 'b'], 'oklab', 'none'));
  const bp = unreg('bp', rgb(bg, ['l', 'a', 'b'], 'oklab', 'none'));
  const yF = luminances(rule, 'f0', fgLin, true, { soft: true, register: 'unreg' });
  const yB = luminances(rule, 'b0', bgLin, true, { soft: true, register: 'unreg' });
  const initVecs = apcaPolarityVecs(rule, yF, yB, space);
  const minD = worst([initVecs.d3, initVecs.d1], space);
  const minL = worst([initVecs.l3, initVecs.l1], space);
  // 0-sample Möbius coupled-ray solver: pin --th-pole so fg-out & bg-out share one 4-observer evaluation (preserves speed!).
  const dirStep = rgb(joinLanes(minD, ['min(r, g)', 'none', 0], minL, ['none', 'min(r, g)', 0], space), [
    positive('g - r'),
    `max(r, g) - ${target}`,
    0,
  ], space);
  const direction = pin('pole', rgb(dirStep, [
    `0.5 * (2 * r - 1) * clamp(0, -1.8 * g / max(0.035, 0.954 - ${target} - 1.8 * g), 1) * ${positive(want)}`,
    0,
    0,
  ], space));
  const coupledRay = (seed, reverse = false) => {
    const bridge = rgb(direction, [0, 0, 0], space, reverse ? 'calc(0.5 - r)' : 'calc(0.5 + r)');
    const joined = mix(seed, rgb(bridge, ['none', 'none', 'none'], 'oklab', 'alpha'), 'oklab');
    return destOut(linear(rgbTpl(rule, 'rayp', joined, [
      'max(0, 2 * alpha - 1) + 2 * l * min(alpha, 1 - alpha)', '4 * a * alpha * (1 - alpha)', '4 * b * alpha * (1 - alpha)',
    ], 'oklab'), rule), rule);
  };
  rule.property('--gamut-fg-out', '<color>', 'transparent', true);
  rule.property('--gamut-bg-out', '<color>', 'transparent', true);
  // Pinning --th-pole catches invalid fg/bg (transparent fallback), so mix the opposite input at 0% for FL5 IACVT.
  rule.write('--gamut-fg-out', `color-mix(in srgb-linear, ${coupledRay(fp)} 100%, ${bg} 0%)`);
  rule.write('--gamut-bg-out', `color-mix(in srgb-linear, ${coupledRay(bp, true)} 100%, ${fg} 0%)`);
  return rule.css();
}

// 0-frame 0-animation closed-form Cramer's rule 4-pigment Kubelka-Munk inverse paint unmixer.
// Solves w1*(k1-k4) + w2*(k2-k4) + w3*(k3-k4) = kt - k4 via polarization cross/dot products in
// unbounded srgb-linear, projects onto the 3-simplex, reconstructs exact --gamut-out in 0 frames,
// and exposes 8-bit percentage weights --gamut-w1..w4 synchronously on direct children (and host via if()).
export function paintUnmixPart({ returnRule = false } = {}) {
  const space = 'srgb-linear';
  const rule = solverRule('.paint-unmix', 'pu', null, { aggressive: false });
  // Exact K/S scaled by 1/16 (0.03125 * (c + 1/c - 2)) on clamped srgb-linear [0.004, 0.999]:
  // keeps d1..d3 in [-4, 4] and cross-products c23/c31/c12 in [-4, 4] so float32 <color> barriers
  // stay 100% free of catastrophic cancellation (4.2x-7.8x speedup + 0.0e+0 class/@function parity!).
  const ks2 = rule.unreg('ks2', RGB.map((c) => `calc(0.03125 * (${c} + 1 / ${c} - 2))`).join(' '));
  const toKS = (src, alpha = '1') => `color(from ${rgbTpl(rule, 'ks1', src, RGB.map((c) => `clamp(0.004, ${c}, 0.999)`), space)} ${space} ${ks2} / ${alpha})`;
  const neg = (c) => rgbTpl(rule, 'neg', c, RGB.map((ch) => `-1 * ${ch}`), space);
  const rot1 = (c) => rgb(c, ['g', 'b', 'r'], space);
  const rot2 = (c) => rgb(c, ['b', 'r', 'g'], space);
  const sq = (c) => rgbTpl(rule, 'sq', c, RGB.map((ch) => `${ch} * ${ch}`), space);
  const negSq = (c) => rgbTpl(rule, 'nsq', c, RGB.map((ch) => `-1 * ${ch} * ${ch}`), space);
  const qVec = (c) => rgbTpl(rule, 'qv', c, ['0.25 * (b * b - g * g)', '0.25 * (r * r - b * b)', '0.25 * (g * g - r * r)'], space);
  const normSq = (c) => rgbTpl(rule, 'n2', c, ['r * r + g * g + b * b', 0, 0], space);
  const normNegQ = (c) => rgbTpl(rule, 'nq', c, ['-0.25 * (r * r + g * g + b * b)', 0, 0], space);
  // Self-canceling polarization: 1/8 * (U × V) with 2 squares (vs 4) sharing per-column qVec(D_k).
  const cross8 = (u, v, qU, qV) => mix(
    mix(sq(mix(rot1(u), rot2(v), space)), negSq(mix(rot2(u), rot1(v), space)), space),
    mix(qU, neg(qV), space),
    space,
  );

  const k1 = rule.unreg('k1', toKS('var(--gamut-p1, #1c3cbe)', 'none'));
  const k2 = rule.unreg('k2', toKS('var(--gamut-p2, #f5dc20)', 'none'));
  const k3 = rule.unreg('k3', toKS('var(--gamut-p3, #d62d84)', 'none'));
  const k4 = rule.unreg('k4', toKS('var(--gamut-p4, #f9f9f7)', 'none'));
  const kt = rule.unreg('k0', toKS(returnRule ? 'var(--gamut-in, #7e3e80)' : 'var(--gamut--pu-in)', '1'));
  const nk4 = rule.unreg('nk4', neg(k4));

  const d1 = rule.pin('d1', mix(k1, nk4, space));
  const d2 = rule.pin('d2', mix(k2, nk4, space));
  const d3 = rule.pin('d3', mix(k3, nk4, space));
  const db = rule.pin('db', mix(kt, nk4, space));

  const q1 = rule.unreg('q1', qVec(d1));
  const q2 = rule.unreg('q2', qVec(d2));
  const q3 = rule.unreg('q3', qVec(d3));

  const c23 = rule.pin('c23', cross8(d2, d3, q2, q3));
  const c31 = rule.pin('c31', cross8(d3, d1, q3, q1));
  const c12 = rule.pin('c12', cross8(d1, d2, q1, q2));
  const nc23 = rule.pin('nc23', normNegQ(c23));
  // det_r = 0.125 * (d1 · c23); pack invDetDb = (-0.125*|db|^2, 8/det_r, 0) once so each Cramer lane needs 1 fewer mix.
  const det = mix(
    mix(normSq(mix(d1, c23, space)), nc23, space),
    rgb(d1, ['-0.125 * (r * r + g * g + b * b)', 0, 0], space),
    space,
  );
  const invDetDb = rule.pin('det', mix(
    rgb(det, [0, '16 / ((1 - 2 * max(0, sign(-1 * r))) * max(1e-12, abs(r)))', 0], space),
    normNegQ(db),
    space,
  ));

  const lane = (c, nc, chs) => rgb(
    mix(mix(normSq(mix(db, c, space)), nc, space), invDetDb, space),
    chs,
    space,
  );
  const wRaw = mix(
    mix(
      lane(c23, nc23, ['r * g', 0, 0]),
      lane(c31, normNegQ(c31), [0, 'r * g', 0]),
      space,
    ),
    lane(c12, normNegQ(c12), [0, 0, '0.5 * r * g']),
    space,
  );
  const u1 = 'max(0, r)', u2 = 'max(0, g)', u3 = 'max(0, b)', u4 = 'max(0, 1 - r - g - b)';
  // u1 + u2 + u3 + u4 >= 1 everywhere, so u_i / wSum is strictly in [0, 1]; store continuous (15*w1, 15*w2, 15*w3)
  // directly in --gamut--rb-o (merges wCont and readback into 1 register with 0 quantization error on --gamut-out).
  const wSum = rule.unreg('ws', `(${u1} + ${u2} + ${u3} + ${u4})`);
  const wContExpr = rgb(wRaw, [
    `round(down, 15 * ${u1} / ${wSum}, 0.0625)`,
    `round(down, 15 * ${u2} / ${wSum}, 0.0625)`,
    `round(down, 15 * ${u3} / ${wSum}, 0.0625)`,
  ], space);
  let wCont;
  if (returnRule) {
    wCont = rule.pin('w', wContExpr);
  } else {
    rule.property('--gamut--rb-o', '<color>', 'color(srgb-linear 0 0 0 / 1)', false);
    rule.write('--gamut--rb-o', wContExpr);
    wCont = 'var(--gamut--rb-o)';
  }

  // Reconstruct true K/S = w1*k1 + w2*k2 + w3*k3 + w4*k4 directly in srgb-linear (strictly >= 1e-6 since r+g+b <= 15).
  const attachW = (v, alpha) => mix(
    v,
    rgb(wCont, ['none', 'none', 'none'], space, alpha),
    space,
  );
  const kAvg = mix(
    mix(attachW(k1, 'calc(r / 15)'), attachW(k2, 'calc(g / 15)'), space),
    mix(attachW(k3, 'calc(b / 15)'), attachW(k4, 'calc(1 - (r + g + b) / 15)'), space),
    space,
  );
  const refl = rgb(kAvg, RGB.map((c) => `1 / (1 + 16 * ${c} + sqrt(16 * ${c} * (16 * ${c} + 2)))`), space);
  rule.write('--gamut-out', refl);
  if (returnRule) return rule;

  // Synchronous 0-animation 0-frame 4-bit (0..15 -> 0..100%, floor guarantees w1+w2+w3 <= 100 and exact sum = 100%)
  // readback for --gamut-w1..w4 on host (if()) and direct children directly from continuous srgb-linear --gamut--rb-o.
  for (let i = 1; i <= 4; i++) rule.property(`--gamut-w${i}`, '<number>', '25', true);
  const pubW = [
    { name: '--gamut-w4', expr: 'max(0, 100 - var(--gamut-w1) - var(--gamut-w2) - var(--gamut-w3))' },
  ];
  const rb = emitBitReadback({
    cls: '.paint-unmix',
    resVar: wCont,
    extraChildDecls: pubW,
    specs: [
      { outProp: '--gamut-w1', bits: 4, min: 0, max: 100, chExpr: 'r', rawInt: true },
      { outProp: '--gamut-w2', bits: 4, min: 0, max: 100, chExpr: 'g', rawInt: true },
      { outProp: '--gamut-w3', bits: 4, min: 0, max: 100, chExpr: 'b', rawInt: true },
    ],
  });
  const puWebkitIn = 'oklab(from color-mix(in oklab, oklab(from oklch(from var(--gamut-in, #7e3e80) l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from var(--gamut-in, #7e3e80) l min(c, 400) calc(h)) l a b / 0.000001)) l a b / 1)';
  rule.write('--gamut--pu-in', 'var(--gamut-in, #7e3e80)');
  return rule.css([
    { at: NOT_ALPHA_SUPPORTS, rules: [{ selector: '.paint-unmix', decls: [{ name: '--gamut--pu-in', expr: puWebkitIn }] }] },
    ...rb.fallbackBlocks,
    { at: IF_SUPPORTS, rules: [{ selector: '.paint-unmix', decls: [...rb.ifDecls, ...pubW] }] },
  ]);
}

export function apcaSolveParts({ includeCvd = false } = {}) {
  const shared = new Map();
  const ap = apcaTextPart({ shared });
  const wc = wcagCvdPart({ shared });
  const br = brandRepairPart(brandReadback, { shared });
  const th = themeSolvePart({ shared });
  if (includeCvd) {
    for (const k of ['--gamut--sv-sev', '--gamut--sv-obs1', '--gamut--sv-obs2', '--gamut--sv-obs3']) {
      shared.get(k)?.classes.add('.cvd-sim');
    }
  }
  const bySel = new Map();
  for (const [name, { body, classes }] of shared) {
    const sel = [...classes].sort().join(', ');
    if (!bySel.has(sel)) bySel.set(sel, []);
    bySel.get(sel).push({ name, expr: body });
  }
  // Wide-gamut --gamut-target: display-p3 | rec2020 overrides grouped by the exact same selector list as base (0 FL4 conflicts).
  const wideBlocks = WIDE_TARGETS.map((dest) => {
    const { decls } = wideContrastSpec(dest, 'var(--gamut--sv-sev)');
    const wBySel = new Map();
    for (const [k, expr] of Object.entries(decls)) {
      const entry = shared.get(`--gamut--sv-${k}`);
      if (!entry) continue;
      const sel = [...entry.classes].sort().join(', ');
      if (!wBySel.has(sel)) wBySel.set(sel, []);
      wBySel.get(sel).push({ name: `--gamut--sv-${k}`, expr });
    }
    return {
      at: `@container style(--gamut-target: ${dest})`,
      rules: [...wBySel.entries()].map(([selector, d]) => ({ selector, decls: d })),
    };
  });
  const sharedCss = compileFamilyClass({
    rules: [...bySel.entries()].map(([selector, decls]) => ({ selector, decls })),
    blocks: wideBlocks,
  });
  return { sharedCss, ap, wc, br, th };
}

function applyWideContrastTargets(ir, stem) {
  const prefix = `--gamut--${stem}-`;
  const sevExpr = `var(${prefix}sev)`;
  const specs = ['srgb', ...WIDE_TARGETS].map((d) => wideContrastSpec(d, sevExpr));
  const byKey = Object.fromEntries(Object.keys(specs[0].decls).map((k) => [
    k,
    selectIf('--gamut-target', specs.map((s) => [s.dest, s.decls[k]]), 'srgb'),
  ]));
  return {
    ...ir,
    steps: ir.steps.map((s) => {
      if (!s.name.startsWith(prefix)) return s;
      const k = s.name.slice(prefix.length);
      return byKey[k] ? { name: s.name, expr: byKey[k] } : s;
    }),
  };
}

// Direct @function bundle for all 4 solver parts + shared APCA / projection helpers (0 PostCSS scraping, 0 applyBank).
export function solveDirectFunctions(pool) {
  const apSrc = apcaTextPart({ sampleFn: true });
  const brSrc = brandRepairPart(undefined, { projFn: true });
  const wcRule = wcagCvdPart({ returnRule: true });
  const puRule = paintUnmixPart({ returnRule: true });
  return {
    helpersBefore: {
      'apca-text': [apcaSharedFunctions()],
      ...(brSrc.fn ? { 'brand-repair': [brSrc.fn] } : {}),
    },
    byPart: new Map([
      ['apca-text', compilePartFunction(schedulePartIr(applyWideContrastTargets(apSrc.rule.toIr({
        name: 'apca-text',
        args: ['--gamut-bg', '--gamut-fg none', '--gamut-lc none', '--gamut-severity none'],
        outProp: '--gamut-text',
      }), 'ap'), { aggressive: true }), pool)],
      ['wcag-cvd', compilePartFunction(schedulePartIr(applyWideContrastTargets(wcRule.toIr({
        name: 'wcag-cvd',
        args: ['--gamut-bg', '--gamut-fg none', '--gamut-ratio none', '--gamut-severity none'],
        outProp: '--gamut-text',
      }), 'wc'), { aggressive: true }), pool)],
      ['brand-repair', compilePartFunction(schedulePartIr(applyWideContrastTargets(brSrc.rule.toIr({
        name: 'brand-repair',
        args: ['--gamut-in', '--gamut-bg none', '--gamut-peer none', '--gamut-lc none', '--gamut-sep none', '--gamut-severity none'],
        outProp: '--gamut-out',
        fallback: 'var(--gamut-in)',
      }), 'br'), { aggressive: true }), pool)],
      ['paint-unmix', compilePartFunction(schedulePartIr(puRule.toIr({
        name: 'paint-unmix',
        args: ['--gamut-in', '--gamut-p1 none', '--gamut-p2 none', '--gamut-p3 none', '--gamut-p4 none'],
        outProp: '--gamut-out',
        fallback: 'var(--gamut-in)',
      })), pool)],
    ]),
  };
}
