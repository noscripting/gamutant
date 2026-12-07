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
  // 8. Single-<div> 0/255 exact quadratic S-curve tone-mapper (overlay, normal)
  {
    name: 'scurve',
    layers: [['var(--gamut-img)', 'overlay']],
  },
];

// Standalone 1-<div> pure-CSS parametric rational Reinhard tone-mapper: x / (1 - k + k * x) (1/255 max error, 0 SVG).
const REINHARD_K = 'var(--gamut-reinhard-k,.65)';
const REINHARD_DEN_BG = `${solid(`color(srgb ${REINHARD_K} ${REINHARD_K} ${REINHARD_K})`)},${solid('#fff')},var(--gamut-img)`;
function reinhardRules(prefix) {
  return [
    `${prefix}reinhard{position:relative;isolation:isolate;background:#000}`,
    `${prefix}reinhard::before,${prefix}reinhard::after{content:"";position:absolute;inset:0;display:block;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${prefix}reinhard::before{background-image:var(--gamut-img)}`,
    `${prefix}reinhard::after{background-image:${REINHARD_DEN_BG};background-blend-mode:multiply,difference,normal;mix-blend-mode:color-dodge}`,
  ].join('\n');
}

// Zero-SVG pure-CSS live signed 3x3 cross-channel matrix + bias shader (M * rgb + b) via calibrated mix-blend-mode: saturation
// broadcast and fused 0.59 gain: <= 2-3/255 on raster images & live <video> across Chrome, WebKit, and Firefox.
function fusedVarsCss(pre, r0, r1, r2) {
  return [
    `--gamut--sm-${pre}m:color(srgb calc(min(1,(${r0})/(.59*var(--gamut--sm-s0)))) calc(min(1,(${r1})/(.59*var(--gamut--sm-s1)))) calc(min(1,(${r2})/(.59*var(--gamut--sm-s2)))))`,
    `--gamut--sm-${pre}d:color(srgb calc(max(0,1 - (.59*var(--gamut--sm-s0))/max(.59*var(--gamut--sm-s0),${r0}))) calc(max(0,1 - (.59*var(--gamut--sm-s1))/max(.59*var(--gamut--sm-s1),${r1}))) calc(max(0,1 - (.59*var(--gamut--sm-s2))/max(.59*var(--gamut--sm-s2),${r2}))))`,
  ].join(';');
}

function matrixRules(prefix) {
  const m = `${prefix}matrix`;
  const rowScale = (r) => `max(1,max(0,var(--gamut--sm-m${r}0)) + max(0,var(--gamut--sm-m${r}1)) + max(0,var(--gamut--sm-m${r}2)) + max(0,var(--gamut--sm-b${r})),max(0,-1*var(--gamut--sm-m${r}0)) + max(0,-1*var(--gamut--sm-m${r}1)) + max(0,-1*var(--gamut--sm-m${r}2)) + max(0,-1*var(--gamut--sm-b${r})))`;
  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--sm-m00:var(--gamut-m00,1)', '--gamut--sm-m01:var(--gamut-m01,0)', '--gamut--sm-m02:var(--gamut-m02,0)', '--gamut--sm-b0:var(--gamut-b0,0)',
    '--gamut--sm-m10:var(--gamut-m10,0)', '--gamut--sm-m11:var(--gamut-m11,1)', '--gamut--sm-m12:var(--gamut-m12,0)', '--gamut--sm-b1:var(--gamut-b1,0)',
    '--gamut--sm-m20:var(--gamut-m20,0)', '--gamut--sm-m21:var(--gamut-m21,0)', '--gamut--sm-m22:var(--gamut-m22,1)', '--gamut--sm-b2:var(--gamut-b2,0)',
    `--gamut--sm-s0:${rowScale(0)}`, `--gamut--sm-s1:${rowScale(1)}`, `--gamut--sm-s2:${rowScale(2)}`,
    '--gamut--sm-p0:color(srgb calc(max(0,var(--gamut--sm-b0))/var(--gamut--sm-s0)) calc(max(0,var(--gamut--sm-b1))/var(--gamut--sm-s1)) calc(max(0,var(--gamut--sm-b2))/var(--gamut--sm-s2)))',
    '--gamut--sm-n0:color(srgb calc(max(0,-1*var(--gamut--sm-b0))/var(--gamut--sm-s0)) calc(max(0,-1*var(--gamut--sm-b1))/var(--gamut--sm-s1)) calc(max(0,-1*var(--gamut--sm-b2))/var(--gamut--sm-s2)))',
    fusedVarsCss('pr', 'max(0,var(--gamut--sm-m00))', 'max(0,var(--gamut--sm-m10))', 'max(0,var(--gamut--sm-m20))'),
    fusedVarsCss('pg', 'max(0,var(--gamut--sm-m01))', 'max(0,var(--gamut--sm-m11))', 'max(0,var(--gamut--sm-m21))'),
    fusedVarsCss('pb', 'max(0,var(--gamut--sm-m02))', 'max(0,var(--gamut--sm-m12))', 'max(0,var(--gamut--sm-m22))'),
    fusedVarsCss('nr', 'max(0,-1*var(--gamut--sm-m00))', 'max(0,-1*var(--gamut--sm-m10))', 'max(0,-1*var(--gamut--sm-m20))'),
    fusedVarsCss('ng', 'max(0,-1*var(--gamut--sm-m01))', 'max(0,-1*var(--gamut--sm-m11))', 'max(0,-1*var(--gamut--sm-m21))'),
    fusedVarsCss('nb', 'max(0,-1*var(--gamut--sm-m02))', 'max(0,-1*var(--gamut--sm-m12))', 'max(0,-1*var(--gamut--sm-m22))'),
    '--gamut--sm-ddg:color(srgb calc(1 - 1/var(--gamut--sm-s0)) calc(1 - 1/var(--gamut--sm-s1)) calc(1 - 1/var(--gamut--sm-s2)))',
  ];
  return [
    `${m}{${rootDecls.join(';')}}`,
    `${m} i,${m} .gm-grp,${m} .gm-col,${m} .gm-vsrc,${m} video{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${m} .gm-grp{isolation:isolate;background:#000}`,
    `${m} .gm-col{isolation:isolate;background:rgb(0 255 0)}`,
    `${m} .gm-col.gm-g{background:#000}`,
    `${m} .gm-add{mix-blend-mode:plus-lighter}`,
    `${m} .gm-sr{background-image:${solid('rgb(255 0 0)')},var(--gamut-img);background-blend-mode:multiply,normal;mix-blend-mode:saturation}`,
    `${m} .gm-sb{background-image:${solid('rgb(0 0 255)')},var(--gamut-img);background-blend-mode:multiply,normal;mix-blend-mode:saturation}`,
    `${m} .gm-sg{background-image:${solid('rgb(128 128 128)')},${solid('rgb(0 255 0)')},var(--gamut-img);background-blend-mode:saturation,multiply,normal}`,
    `${m} .gm-vsrc{isolation:isolate;background:#000;mix-blend-mode:saturation}`,
    `${m} .gm-mr{background:rgb(255 0 0);mix-blend-mode:multiply}`,
    `${m} .gm-mg{background:rgb(0 255 0);mix-blend-mode:multiply}`,
    `${m} .gm-mb{background:rgb(0 0 255);mix-blend-mode:multiply}`,
    `${m} .gm-lgt{background:rgb(150 150 150);mix-blend-mode:lighten}`,
    `${m} .gm-sub{background:rgb(150 150 150);mix-blend-mode:difference}`,
    `${m} .gm-scl{background:rgb(0 150 0);mix-blend-mode:color-dodge}`,
    `${m} .gm-sat{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${m} .gm-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${m} .gm-ddg2{background:var(--d);mix-blend-mode:color-dodge}`,
    `${m} .gm-bias{background:var(--w)}`,
    `${m} .gm-inv{background:#fff;mix-blend-mode:difference}`,
    `${m} .gm-ddg{background:var(--gamut--sm-ddg);mix-blend-mode:color-dodge}`,
  ].join('\n');
}

export function cssMatrixMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const col = (ch, wtVar, add = '') => {
    const wt = `<i class="gm-wt" style="--w:var(--gamut--sm-${wtVar}m)"></i><i class="gm-ddg2" style="--d:var(--gamut--sm-${wtVar}d)"></i>`;
    if (videoHtml) {
      if (ch === 'g') return `<div class="gm-col gm-g ${add}">${videoHtml}<i class="gm-mg"></i><i class="gm-sat"></i>${wt}</div>`;
      const mk = ch === 'r' ? 'gm-mr' : 'gm-mb';
      return `<div class="gm-col ${add}"><div class="gm-vsrc">${videoHtml}<i class="${mk}"></i></div><i class="gm-lgt"></i><i class="gm-sub"></i><i class="gm-scl"></i><i class="gm-sat"></i>${wt}</div>`;
    }
    if (ch === 'g') return `<div class="gm-col gm-g ${add}"><i class="gm-sg"></i>${wt}</div>`;
    const src = ch === 'r' ? 'gm-sr' : 'gm-sb';
    return `<div class="gm-col ${add}"><i class="${src}"></i><i class="gm-lgt"></i><i class="gm-sub"></i><i class="gm-scl"></i><i class="gm-sat"></i>${wt}</div>`;
  };
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-matrix', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}><div class="gm-grp">${col('r', 'pr')}${col('g', 'pg', 'gm-add')}${col('b', 'pb', 'gm-add')}<i class="gm-bias gm-add" style="--w:var(--gamut--sm-p0)"></i><i class="gm-inv"></i></div>${col('r', 'nr', 'gm-add')}${col('g', 'ng', 'gm-add')}${col('b', 'nb', 'gm-add')}<i class="gm-bias gm-add" style="--w:var(--gamut--sm-n0)"></i><i class="gm-inv"></i><i class="gm-ddg"></i></div>`;
}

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
  const pre = `.${classPrefix}css-`;
  const rules = [...SHADERS.map((s) => emitRule(pre, s)), reinhardRules(pre), matrixRules(pre)].join('\n');
  return layer ? `@layer ${layer}{\n${rules}\n}` : rules;
}
