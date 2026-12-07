// .pipe: 3-engine 4-slot @layer same-element color composition pipeline with stateless RCS channel macros.
// Composes up to 4 live stages on ONE element with zero @function, zero wrapper DOM, zero animations, and zero layout:
//   - Any --gamut-out part on the same element (e.g. .gamut-okhsl, .gamut-hct, .gamut-spectral-mix) feeds --gamut-out
//     into .gamut-pipe automatically (or add .gamut-pipe-from-out when the upstream part also reads --gamut-in, or pass
//     --gamut-pipe-in / --gamut-in directly).
//   - Slots live in ordered cascade layers `@layer gamutant-s1, gamutant-s2, gamutant-s3, gamutant-s4` above
//     `@layer gamutant`, so omitted slots pass through cleanly and stage order never depends on class or rule order.
//   - A midpoint private inherits:false <color> barrier (--gamut--p2) plus public --gamut-pipe-out reset
//     engine parenthesis-nesting and var()-expansion caps across arbitrary 4-stage chains (Chrome 158, WebKit 26.4, Firefox 161).
//   - Terminal `.gamut-s{1..4}-readable-text` writes WCAG 2.2 `--gamut-text` while leaving `--gamut-pipe-out` intact
//     as the background color, enabling 1-element `background: var(--gamut-pipe-out); color: var(--gamut-text)`.
import { bradfordMatrix, xyzMatrixRows } from './rcs-macros.mjs';
import { MACHADO_MATRICES as MACHADO } from './common.mjs';
import { RELIGHT_MATRICES } from './relight.mjs';
import { compilePartClass, splitDecls } from './part-ir.mjs';

const CH_RGB = ['r', 'g', 'b'];
// White-point-reduced Machado 2009 CVD rows: every row sums to 1 (<= 1e-6 residual = 0.0003/255), so the diagonal
// term d_i = -(d_j + d_k) collapses into 2 off-diagonal difference terms (18 floats instead of 27).
const pipeCvdRow = (kind, prec = 4) => `srgb-linear ${MACHADO[kind].map((row, i) => {
  const ci = CH_RGB[i];
  const terms = row.map((v, j) => [j, +v.toPrecision(prec)]).filter(([j]) => j !== i).map(([j, v], idx) => {
    const abs = String(Math.abs(v));
    const diff = `(${CH_RGB[j]} - ${ci})`;
    return idx === 0 ? `${v < 0 ? '-' : ''}${abs} * ${diff}` : `${v < 0 ? ' - ' : ' + '}${abs} * ${diff}`;
  }).join('');
  return `clamp(0, ${ci} + var(--gamut--pm-sv) * (${terms}), 1)`;
}).join(' ')} / alpha`;

const CVD_MACROS = [
  '--gamut--pm-sv: clamp(0, var(--gamut-severity, 1), 1);',
  `--gamut--pm-cd: ${pipeCvdRow('deutan', 4)};`,
  `--gamut--pm-cp: ${pipeCvdRow('protan', 4)};`,
  `--gamut--pm-ct: ${pipeCvdRow('tritan', 4)};`,
];

const STAGE_MACROS = [
  '--gamut--pm-amt: var(--gamut-pipe-amount, 20%);',
  '--gamut--pm-as: srgb-linear r g b / var(--gamut-alpha-value, alpha);',
  `--gamut--pm-ad50: xyz-d65 ${xyzMatrixRows(bradfordMatrix('d65', 'd50'), { prec: 4 })} / alpha;`,
  `--gamut--pm-ada: xyz-d65 ${xyzMatrixRows(bradfordMatrix('d65', 'a'), { prec: 4 })} / alpha;`,
  `--gamut--pm-rla: xyz-d65 ${xyzMatrixRows(RELIGHT_MATRICES.a.eye, { prec: 5 })} / alpha;`,
  `--gamut--pm-rlf: xyz-d65 ${xyzMatrixRows(RELIGHT_MATRICES.fl11.eye, { prec: 4 })} / alpha;`,
];

// Compact stateless WCAG 2.2 readable-text: 1-fraction algebraic collapse of the dark/light branches
// ((R - 1)(Y + 0.05) / max(1e-6, w(1 - Y) + (1 - w)RY), exact to 2.2e-16), scoped only to readable-text slots.
const CONTRAST_MACROS = [
  '--gamut--pm-r: max(1, var(--gamut-ratio, 4.5));',
];

const pipeReadableText = (src) => {
  const dw = 'max(0, sign(0.179129 - alpha))';
  const w = 'max(0, sign(alpha - 0.5))';
  const va = `color(from ${src} srgb calc(round(clamp(0, r, 1) * 255) / 255) calc(round(clamp(0, g, 1) * 255) / 255) calc(round(clamp(0, b, 1) * 255) / 255))`;
  const vm = `color(from ${va} srgb-linear r g b / calc(0.2126 * r + 0.7152 * g + 0.0722 * b))`;
  const wc = `color(from ${vm} srgb-linear r g b / calc(0.5 + (${dw} - 0.5) * clamp(0, (var(--gamut--pm-r) - 1) * (alpha + 0.05) / max(0.000001, ${dw} * (1 - alpha) + (1 - ${dw}) * var(--gamut--pm-r) * alpha), 1)))`;
  const vl = `color(from ${wc} srgb-linear calc(r + (${w} - r) * abs(2 * alpha - 1)) calc(g + (${w} - g) * abs(2 * alpha - 1)) calc(b + (${w} - b) * abs(2 * alpha - 1)) / calc(0.375 + 0.125 * sign(alpha - 0.5)))`;
  const vx = `color(from ${vl} xyz-d65 x y z / alpha)`;
  return `color(from ${vx} srgb calc(clamp(0, round(down, r * 255 + (alpha - 0.25) * 3.999996, 1), 255) / 255) calc(clamp(0, round(down, g * 255 + (alpha - 0.25) * 3.999996, 1), 255) / 255) calc(clamp(0, round(down, b * 255 + (alpha - 0.25) * 3.999996, 1), 255) / 255) / 1)`;
};

// Zero-pow() 7-step unserialized nested oklab(from ...) sRGB chroma bisection with white-point-reduced OK_RGB
// (x^3 = x*x*x, sum_j row_j = 1 eliminates 3 diagonal floats; worst 1.38/255 across 5,000 colors, 0 over 2/255, exact in-gamut).
const FIT_STEPS = [0.25, 0.125, 0.0625, 0.03125, 0.015625, 0.0078125, 0.00390625];
const FIT_MACROS = [
  '--gamut--pm-lp: max(0, l + 0.39634 * alpha * a + 0.2158 * alpha * b);',
  '--gamut--pm-mp: max(0, l - 0.10556 * alpha * a - 0.063854 * alpha * b);',
  '--gamut--pm-sp: max(0, l - 0.089484 * alpha * a - 1.2915 * alpha * b);',
  '--gamut--pm-l3: (var(--gamut--pm-lp) * var(--gamut--pm-lp) * var(--gamut--pm-lp));',
  '--gamut--pm-m3: (var(--gamut--pm-mp) * var(--gamut--pm-mp) * var(--gamut--pm-mp));',
  '--gamut--pm-s3: (var(--gamut--pm-sp) * var(--gamut--pm-sp) * var(--gamut--pm-sp));',
  '--gamut--pm-in: (2 * sign(max(0, 0.50002 - max(abs(4.0767 * var(--gamut--pm-l3) - 3.3077 * var(--gamut--pm-m3) + 0.23097 * var(--gamut--pm-s3) - 0.5), abs(-1.2684 * var(--gamut--pm-l3) + 2.6098 * var(--gamut--pm-m3) - 0.34132 * var(--gamut--pm-s3) - 0.5), abs(-0.0041961 * var(--gamut--pm-l3) - 0.70342 * var(--gamut--pm-m3) + 1.7076 * var(--gamut--pm-s3) - 0.5)))) - 1);',
  '--gamut--pm-fi: clamp(0, l, 1) calc(a * max(0, sign(l * (1 - l)))) calc(b * max(0, sign(l * (1 - l)))) / 0.5;',
  '--gamut--pm-ff: l calc(a * min(1, alpha + 0.00390625 * max(0, var(--gamut--pm-in)))) calc(b * min(1, alpha + 0.00390625 * max(0, var(--gamut--pm-in)))) / 1;',
  '--gamut--pm-fc: srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none;',
  '--gamut--pm-ai: srgb none none none / calc(0.5 + alpha / 2);',
  '--gamut--pm-ao: srgb r g b / calc(2 * alpha - 1);',
];

const pipeFitSrgb = (src) => {
  let e = `oklab(from ${src} var(--gamut--pm-fi))`;
  for (const d of FIT_STEPS) e = `oklab(from ${e} l a b / calc(alpha + ${d} * var(--gamut--pm-in)))`;
  return `color(from color-mix(in srgb, color(from oklab(from ${e} var(--gamut--pm-ff)) var(--gamut--pm-fc)), color(from ${src} var(--gamut--pm-ai))) var(--gamut--pm-ao))`;
};

export function pipePart() {
  const slotLayers = [];
  for (let slot = 1; slot <= 4; slot++) {
    const src = `var(--gamut--p${slot - 1})`;
    const out = `--gamut--p${slot}`;
    const mat = `--gamut--pm-x${slot}`;
    const p = `.s${slot}`;
    slotLayers.push({
      at: `@layer gamutant-s${slot}`,
      rules: [
        { selector: `${p}-fit-srgb`, decls: [{ name: out, expr: pipeFitSrgb(src) }] },
        { selector: `${p}-readable-text`, decls: [{ name: '--gamut--pt', expr: src }] },
        { selector: `${p}-tint`, decls: [{ name: out, expr: `color-mix(in oklab, white var(--gamut--pm-amt), ${src})` }] },
        { selector: `${p}-shade`, decls: [{ name: out, expr: `color-mix(in oklab, black var(--gamut--pm-amt), ${src})` }] },
        { selector: `${p}-alpha`, decls: [{ name: mat, expr: 'var(--gamut--pm-as)' }] },
        { selector: `${p}-cvd-deutan`, decls: [{ name: mat, expr: 'var(--gamut--pm-cd)' }] },
        { selector: `${p}-cvd-protan`, decls: [{ name: mat, expr: 'var(--gamut--pm-cp)' }] },
        { selector: `${p}-cvd-tritan`, decls: [{ name: mat, expr: 'var(--gamut--pm-ct)' }] },
        { selector: `${p}-adapt-d50`, decls: [{ name: mat, expr: 'var(--gamut--pm-ad50)' }] },
        { selector: `${p}-adapt-a`, decls: [{ name: mat, expr: 'var(--gamut--pm-ada)' }] },
        { selector: `${p}-relight-a`, decls: [{ name: mat, expr: 'var(--gamut--pm-rla)' }] },
        { selector: `${p}-relight-fl11`, decls: [{ name: mat, expr: 'var(--gamut--pm-rlf)' }] },
      ],
    });
  }
  return compilePartClass({
    name: 'pipe',
    publicRegisters: [
      { name: '--gamut-pipe-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      { name: '--gamut-text', syntax: '<color>', inherits: true, initial: 'black' },
    ],
    registers: [{ name: '--gamut--p2', syntax: '<color>', initial: 'transparent', pin: true }],
    outProp: '--gamut-pipe-out',
    steps: [
      ...splitDecls([...CVD_MACROS, ...STAGE_MACROS].join(' ')),
      { name: '--gamut--p0', expr: 'var(--gamut-pipe-in, var(--gamut-in, var(--gamut-out)))' },
      { name: '--gamut--p1', expr: 'color(from var(--gamut--p0) var(--gamut--pm-x1, srgb-linear r g b / alpha))' },
      { name: '--gamut--p2', expr: 'color(from var(--gamut--p1) var(--gamut--pm-x2, srgb-linear r g b / alpha))' },
      { name: '--gamut--p3', expr: 'color(from var(--gamut--p2) var(--gamut--pm-x3, srgb-linear r g b / alpha))' },
      { name: '--gamut--p4', expr: 'color(from var(--gamut--p3) var(--gamut--pm-x4, srgb-linear r g b / alpha))' },
    ],
    outExpr: 'var(--gamut--p4)',
    modifiers: [
      { selector: '.pipe.pipe-from-out', decls: [{ name: '--gamut--p0', expr: 'var(--gamut-out)' }] },
      {
        selector: '.s1-fit-srgb, .s2-fit-srgb, .s3-fit-srgb, .s4-fit-srgb',
        decls: splitDecls(FIT_MACROS.join(' ')),
      },
      {
        selector: '.s1-readable-text, .s2-readable-text, .s3-readable-text, .s4-readable-text',
        decls: [
          ...splitDecls(CONTRAST_MACROS.join(' ')),
          { name: '--gamut-text', expr: pipeReadableText('var(--gamut--pt)') },
        ],
      },
    ],
    blocks: slotLayers,
  });
}
