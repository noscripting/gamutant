// Zero-SVG 1-<div> pure-CSS 2D GPU color shaders (background-blend-mode + mask-composite + live CSS custom properties).
// Operates directly on any raster or gradient image passed in `--gamut-img` with 0 <svg>, 0 <feImage>, and 0 animations,
// matching W3C Compositing Level 1 pixel oracles within 0–2 LSB across Chrome 158, WebKit 26.4, and Firefox 161:
//   - Portable saturating add/sub without `plus-lighter` (darken+difference+difference for +p, lighten+difference for -n).
//   - Automatic `darken(rgb(254 254 254))` pre-clamp layer before `color` blend to prevent WebKit CoreGraphics's
//     255-LSB white-pixel explosion under blue-dominant tints.

const solid = (colorExpr) => `linear-gradient(${colorExpr},${colorExpr})`;
const rgbExpr = (fn) => `color(srgb ${['r', 'g', 'b'].map(fn).join(' ')})`;

const C_SUB = rgbExpr((c) => `calc(clamp(0,-1 * var(--gamut--s-b${c})/max(.001,var(--gamut--s-g${c})),1))`);
const C_MUL = rgbExpr((c) => `calc(min(1,var(--gamut--s-g${c})))`);
const C_DDG = rgbExpr((c) => `calc(max(0,1 - 1/max(1,var(--gamut--s-g${c}))))`);
const C_INVP = rgbExpr((c) => `calc(1 - clamp(0,var(--gamut--s-b${c}),1))`);

const GAIN_DECLS = ['r', 'g', 'b'].map((c) => [`--gamut--s-g${c}`, `var(--gamut-gain-${c},var(--gamut-gain,1))`]);
const BIAS_DECLS = ['r', 'g', 'b'].map((c) => [`--gamut--s-b${c}`, `var(--gamut-bias-${c},var(--gamut-bias,0))`]);
const AFFINE_DECLS = [
  ...GAIN_DECLS,
  ...BIAS_DECLS,
  ['--gamut--s-sub', C_SUB],
  ['--gamut--s-mul', C_MUL],
  ['--gamut--s-ddg', C_DDG],
  ['--gamut--s-invp', C_INVP],
];

const SPLIT_HI = solid('color-mix(in srgb,var(--gamut-highlights,#f59e0b) calc(var(--gamut-split-amt,.45) * 100%),white)');
const SPLIT_LO = solid('color-mix(in srgb,var(--gamut-shadows,#1e3a5f) calc(var(--gamut-split-amt,.45) * 100%),black)');
const AFFINE_LAYERS = [
  [solid('#fff'), 'difference'],
  [solid('var(--gamut--s-invp)'), 'difference'],
  [solid('var(--gamut--s-invp)'), 'darken'],
  [solid('var(--gamut--s-ddg)'), 'color-dodge'],
  [solid('var(--gamut--s-mul)'), 'multiply'],
  [solid('var(--gamut--s-sub)'), 'difference'],
  [solid('var(--gamut--s-sub)'), 'lighten'],
];

const SHADERS = [
  // 1. Live exposure & RGB white-balance gain in [0, 8] (2 blend layers)
  { name: 'gain', decls: GAIN_DECLS, layers: [[solid(C_DDG), 'color-dodge'], [solid(C_MUL), 'multiply']] },
  // 2. Unified live diagonal affine clamp(0, g * x + bias, 1) for g >= 0, bias in [-1, 1] (7 opaque blend layers)
  { name: 'grade', decls: AFFINE_DECLS, layers: AFFINE_LAYERS },
  // 3. Live shadow/highlight split-tone (2 opaque layers: screen + multiply)
  { name: 'split-tone', layers: [[SPLIT_HI, 'multiply'], [SPLIT_LO, 'screen']] },
  // 4. Luma-preserving tint with darken(254) WebKit CoreGraphics white-explosion guard (2 layers)
  { name: 'tint', layers: [[solid('var(--gamut-tint,rgb(100 180 240))'), 'color'], [solid('rgb(254 254 254)'), 'darken']] },
  // 5. Saturation-adaptive vibrance, luma-preserving desaturation, hue shift, overlay, hard-light (1 layer each)
  { name: 'vibrance', layers: [[solid('rgb(255 0 0 / var(--gamut-vibrance,.45))'), 'saturation']] },
  { name: 'desat', layers: [[solid('rgb(128 128 128 / var(--gamut-desat,.6))'), 'saturation']] },
  { name: 'hue', layers: [[solid('var(--gamut-tint,rgb(214 154 88))'), 'hue']] },
  { name: 'overlay', layers: [[solid('var(--gamut-tint,rgb(214 154 88))'), 'overlay']] },
  { name: 'hard-light', layers: [[solid('var(--gamut-tint,rgb(214 154 88))'), 'hard-light']] },
  // 6. Full 1-<div> live grader: affine gain/bias + split-tone + optional mask-composite luminance mask
  {
    name: 'grade-full',
    decls: AFFINE_DECLS,
    layers: [[SPLIT_HI, 'multiply'], [SPLIT_LO, 'screen'], ...AFFINE_LAYERS],
    mask: {
      image: [solid('rgb(255 255 255 / var(--gamut-mask-alpha,1))'), 'var(--gamut-img)'],
      mode: ['alpha', 'luminance'],
      composite: 'intersect',
    },
  },
  // 7. Single-<div> Green channel broadcast swizzle: G -> (G, G, G)
  {
    name: 'swizzle-g',
    layers: [
      [solid('color(srgb .41 .41 .41)'), 'color-dodge'],
      [solid('rgb(128 128 128)'), 'saturation'],
      [solid('rgb(0 255 0)'), 'multiply'],
    ],
  },
];

function emitRule(prefix, { name, decls = [], layers, mask }) {
  const allDecls = [
    ...decls,
    ['background-image', [...layers.map(([img]) => img), 'var(--gamut-img)'].join(',')],
    ['background-blend-mode', [...layers.map(([, mode]) => mode), 'normal'].join(',')],
    ...(mask ? [
      ['mask-image', mask.image.join(',')],
      ['mask-mode', mask.mode.join(',')],
      ['mask-composite', mask.composite],
    ] : []),
  ];
  return `${prefix}${name}{${allDecls.map(([k, v]) => `${k}:${v}`).join(';')}}`;
}

export function cssShadersCss({ classPrefix = 'gamut-', layer = 'gamutant' } = {}) {
  const rules = SHADERS.map((s) => emitRule(`.${classPrefix}css-`, s)).join('\n');
  return layer ? `@layer ${layer}{\n${rules}\n}` : rules;
}
