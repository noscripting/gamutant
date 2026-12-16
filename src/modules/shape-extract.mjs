// compileShapeExtract(): a color's x, y, z (xyz-d65) and alpha as numbers, read back by layout in 0 frames with no
// @container style() rule, no animation and no @function. Where .gamut-color-extract (extract.mjs) keeps an 18-bit
// mantissa on a shared exponent, this reads every bit of the 32-bit float the engine holds for each channel.
//
// A channel is cut into four 8-bit digits (the mantissa's 23 bits as 8 + 8 + 7, then sign and exponent), alpha into
// three (round(alpha * 16777215)). Each digit d sets a 1024px shape-outside linear-gradient() of five stops whose alpha
// crosses shape-image-threshold: 0.5 at 4 * d + 2 px: four segments, each a full 8-bit alpha ramp, so 256 digits are

// anchor, a position-area: left box spans from the edge to it, and a container inside reads its width as 100cqw.
//
// The reader is nested in all fifteen containers, so its subtree is laid out at the root's top left corner and takes
// no part in the page's layout: give the root the size the content needs.
//   const { css, markup } = compileShapeExtract();
//   `<style>${css}</style><div class="gamut-shape-extract" style="--gamut-in: oklch(0.7 0.2 40)">${markup('<p>…</p>')}</div>`
//   the <p> gets --gamut-x, --gamut-y, --gamut-z and --gamut-alpha
import { q, FLOAT } from './extract.mjs';

const W = 1024, STEP = 4, M = 4, RADIX = 256, ALPHA_MAX = 16777215, H = 1;
// a channel's digits, high to low, as whole numbers a <color>'s channel carries exactly
const PARTS = {
  a: (kw) => `calc(round(down, ${q(kw)} / 32768, 1))`,
  b: (kw) => `calc(mod(round(down, ${q(kw)} / 128, 1), 256))`,
  c: (kw) => `calc(mod(${q(kw)}, 128))`,
  se: FLOAT.se,
};
const ALPHA = `round(nearest, alpha * ${ALPHA_MAX}, 1)`;
const ALPHA_PARTS = [`calc(round(down, ${ALPHA} / 65536, 1))`, `calc(mod(round(down, ${ALPHA} / 256, 1), 256))`, `calc(mod(${ALPHA}, 256))`];
export const SHAPE_EXTRACT_LANES = [
  ...Object.keys(PARTS).flatMap((p) => ['x', 'y', 'z'].map((c) => ({ reg: p, kw: c, id: `${p}${c}` }))),
  ...['x', 'y', 'z'].map((c, j) => ({ reg: 'al', kw: c, id: `al${j}` })),
];

// five stops: alpha_k = 0.5 + 2u - k / 2 at k / 4, u = (d + 0.5) / 256; the engine clamps each to 0..1
function gradient(reg, kw) {
  const stops = [];
  for (let k = 0; k <= M; k++) {
    const off = 0.5 - k / 2, u = `${M / 2} * (${kw} + 0.5) / ${RADIX}`;
    stops.push(`color(from var(${reg}) xyz-d65 0 0 0 / calc(${off === 0 ? u : off > 0 ? `${off} + ${u}` : `${u} - ${-off}`}))${k === 0 || k === M ? '' : ` ${(100 * k) / M}%`}`);
  }
  return `linear-gradient(to right, ${stops.join(', ')})`;
}

export function compileShapeExtract({ classPrefix = 'gamut-' } = {}) {
  const root = `${classPrefix}shape-extract`, sx = `${classPrefix}sx`, lanes = SHAPE_EXTRACT_LANES;
  const regName = (p) => `--gamut--sx-${p}`, d = (id) => `--gamut--sx-d-${id}`;
  const prop = (n, s, init) => `@property ${n} { syntax: '${s}'; inherits: true; initial-value: ${init}; }`;
  const mant = (c) => `(var(${d(`a${c}`)}) * 32768 + var(${d(`b${c}`)}) * 128 + var(${d(`c${c}`)}))`;
  const chan = (c) => { const se = `var(${d(`se${c}`)})`, E = `mod(${se}, 128)`;
    return `calc(sign(${E}) * (1 - 2 * round(down, ${se} / 128, 1)) * (1 + ${mant(c)} / 8388608) * pow(2, ${E} - 64))`; };
  const css = [
    ...[...Object.keys(PARTS), 'al'].map((p) => prop(regName(p), '<color>', 'transparent')),
    ...lanes.map((l) => prop(d(l.id), '<integer>', 0)),
    ...['x', 'y', 'z', 'alpha'].map((c) => prop(`--gamut-${c}`, '<number>', 0)),
    `.${root} {
  position: relative;
  ${Object.entries(PARTS).map(([p, f]) => `${regName(p)}: color(from var(--gamut-in) xyz-d65 ${['x', 'y', 'z'].map(f).join(' ')} / 1);`).join('\n  ')}
  ${regName('al')}: color(from var(--gamut-in) xyz-d65 ${ALPHA_PARTS.join(' ')} / 1);
}`,
    `.${sx} { position: relative; width: ${W + 44}px; height: ${H}px; anchor-scope: --gamut--sx; }
.${sx}-s { position: relative; width: ${W + 44}px; height: ${H}px; font-size: 0; line-height: ${H}px; }
.${sx}-s::before { content: ""; float: left; width: ${W}px; height: ${H}px; shape-image-threshold: 0.5; }
.${sx}-s::after { content: ""; display: inline-block; width: 1px; height: 1px; vertical-align: top; anchor-name: --gamut--sx; }
.${sx}-p { position: absolute; position-anchor: --gamut--sx; position-area: left; width: 100%; height: 1px; }
.${sx}-q { width: 100%; height: 1px; container-type: inline-size; }`,
    ...lanes.map((l, k) => `.${sx}-${k} > .${sx}-s::before { shape-outside: ${gradient(regName(l.reg), l.kw)}; }
.${sx}-${k} > .${sx}-p > .${sx}-q > .${sx}-v { ${d(l.id)}: round(down, round(100cqw / 1px) / ${STEP}); }`),
    `.${root}-read {
  ${['x', 'y', 'z'].map((c) => `--gamut-${c}: ${chan(c)};`).join('\n  ')}
  --gamut-alpha: calc((var(${d('al0')}) * 65536 + var(${d('al1')}) * 256 + var(${d('al2')})) / ${ALPHA_MAX});
}`,
  ].join('\n');
  const markup = (inner = '') => {
    const nest = (k) => (k === lanes.length
      ? `<div class="${root}-read">${inner}</div>`
      : `<div class="${sx} ${sx}-${k}"><div class="${sx}-s"></div><div class="${sx}-p"><div class="${sx}-q"><div class="${sx}-v">${nest(k + 1)}</div></div></div></div>`);
    return nest(0);
  };
  return { css, markup, lanes: lanes.length };
}
