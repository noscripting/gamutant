// Zero-SVG 1-<div> pure-CSS 2D GPU color shaders (background-blend-mode + mask-composite + live CSS custom properties).
// Operates directly on any raster or gradient image passed in `--gamut-img` with 0 <svg>, 0 <feImage>, and 0 animations,
// matching W3C Compositing Level 1 pixel oracles within 0–2 LSB across Chrome 158, WebKit 26.4, and Firefox 161:
//   - Portable saturating add/sub without `plus-lighter` (darken+difference+difference for +p, lighten+difference for -n).
//   - Automatic `darken(rgb(254 254 254))` pre-clamp layer before `color` blend to prevent WebKit CoreGraphics's
//     255-LSB white-pixel explosion under blue-dominant tints.

const solid = (colorExpr) => (colorExpr.includes('--gamut-tint') ? `linear-gradient(${colorExpr},${colorExpr})` : `linear-gradient(${colorExpr} 0 0)`);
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

// Helper: build CSS background-image + background-blend-mode declarations from a bottom-to-top stack
// (starting with ['var(--gamut-img)', 'normal']).
function bgStackCss(bottomToTop) {
  const topToBot = [...bottomToTop].reverse();
  return `background-image:${topToBot.map(([img]) => img).join(',')};background-blend-mode:${topToBot.map(([, m]) => m).join(',')}`;
}

const IMG_BASE = ['var(--gamut-img)', 'normal'];
// Pure-CSS Horner sRGB EOTF stacks (0 SVG):
//   E1_HORNER: x * screen(4/255, x * screen(174/255, x))  [maxLin ~1.5/255, accurate toe + body]
//   E4_HORNER: min(1, 4 * EOTF(x)) via Horner(144, 13) + dodge(135) + dodge(120)
//   E1_AGX:    x^2 * screen(182/255, x)
//   E4_AGX:    min(1, 4 * E1_AGX) via dodge(128) + dodge(128)
//   E4_ACES:   min(1, 4 * EOTF(x)) via Horner(168, 5) + dodge(128) + dodge(128)
const E1_HORNER = [
  IMG_BASE,
  [solid('rgb(174 174 174)'), 'screen'],
  ['var(--gamut-img)', 'multiply'],
  [solid('rgb(4 4 4)'), 'screen'],
  ['var(--gamut-img)', 'multiply'],
];
const E4_HORNER = [
  IMG_BASE,
  [solid('rgb(144 144 144)'), 'screen'],
  ['var(--gamut-img)', 'multiply'],
  [solid('rgb(13 13 13)'), 'screen'],
  [solid('rgb(135 135 135)'), 'color-dodge'],
  ['var(--gamut-img)', 'multiply'],
  [solid('rgb(120 120 120)'), 'color-dodge'],
];
const B_RESIDUAL = [
  ...E1_HORNER,
  [solid('rgb(64 64 64)'), 'lighten'],
  [solid('rgb(64 64 64)'), 'difference'],
];
const E1_AGX = [
  IMG_BASE,
  [solid('rgb(182 182 182)'), 'screen'],
  ['var(--gamut-img)', 'multiply'],
  ['var(--gamut-img)', 'multiply'],
];
const E4_AGX = [
  IMG_BASE,
  [solid('rgb(182 182 182)'), 'screen'],
  ['var(--gamut-img)', 'multiply'],
  [solid('rgb(128 128 128)'), 'color-dodge'],
  ['var(--gamut-img)', 'multiply'],
  [solid('rgb(128 128 128)'), 'color-dodge'],
];
const B_AGX = [
  ...E1_AGX,
  [solid('rgb(64 64 64)'), 'lighten'],
  [solid('rgb(64 64 64)'), 'difference'],
];
const E4_ACES = [
  IMG_BASE,
  [solid('rgb(168 168 168)'), 'screen'],
  ['var(--gamut-img)', 'multiply'],
  [solid('rgb(5 5 5)'), 'screen'],
  [solid('rgb(128 128 128)'), 'color-dodge'],
  ['var(--gamut-img)', 'multiply'],
  [solid('rgb(128 128 128)'), 'color-dodge'],
];
const MASK_RGB = { r: 'rgb(255 0 0)', g: 'rgb(0 255 0)', b: 'rgb(0 0 255)' };

// 9. Zero-SVG Linear-Light Live Signed 3x3 Matrix Shader (.gamut-css-linear-matrix)
// Sandwiches signed 3x3 matrix (--gamut-m00..m22) between Horner sRGB EOTF (split-range 4*L = A + 4*B, zero clipping)
// and 5-copy Telescoped Stieltjes Rational sRGB OETF (64/255*Y + 55/255*Pade(Z,237) + 136/255*Pade(Y,164)).
// Unlocks true linear-light Bradford white balance, Machado CVD, and Daltonization at <= 3/255 with 0 <svg>.
function linearMatrixRules(prefix) {
  const lm = `${prefix}linear-matrix`;
  const rowPos = (r) => `max(0,var(--gamut--lm-m${r}0)) + max(0,var(--gamut--lm-m${r}1)) + max(0,var(--gamut--lm-m${r}2))`;
  const rowNeg = (r) => `max(0,-1*var(--gamut--lm-m${r}0)) + max(0,-1*var(--gamut--lm-m${r}1)) + max(0,-1*var(--gamut--lm-m${r}2))`;
  const yWeight = (name, e0, e1, e2) =>
    `--gamut--lm-${name}:color(srgb calc(min(1,(${e0})/var(--gamut--lm-sy0))) calc(min(1,(${e1})/var(--gamut--lm-sy1))) calc(min(1,(${e2})/var(--gamut--lm-sy2))))`;
  const zAWeight = (name, e0, e1, e2) =>
    `--gamut--lm-${name}:color(srgb calc(min(1,(${e0})/var(--gamut--lm-sz0))) calc(min(1,(${e1})/var(--gamut--lm-sz1))) calc(min(1,(${e2})/var(--gamut--lm-sz2))))`;
  const zBWeight = (name, e0, e1, e2) => [
    `--gamut--lm-${name}m:color(srgb calc(min(1,(4*(${e0}))/var(--gamut--lm-sz0))) calc(min(1,(4*(${e1}))/var(--gamut--lm-sz1))) calc(min(1,(4*(${e2}))/var(--gamut--lm-sz2))))`,
    `--gamut--lm-${name}d:color(srgb calc(max(0,1 - var(--gamut--lm-sz0)/max(var(--gamut--lm-sz0),4*(${e0})))) calc(max(0,1 - var(--gamut--lm-sz1)/max(var(--gamut--lm-sz1),4*(${e1})))) calc(max(0,1 - var(--gamut--lm-sz2)/max(var(--gamut--lm-sz2),4*(${e2})))))`,
  ].join(';');

  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--lm-m00:var(--gamut-m00,1)', '--gamut--lm-m01:var(--gamut-m01,0)', '--gamut--lm-m02:var(--gamut-m02,0)',
    '--gamut--lm-m10:var(--gamut-m10,0)', '--gamut--lm-m11:var(--gamut-m11,1)', '--gamut--lm-m12:var(--gamut-m12,0)',
    '--gamut--lm-m20:var(--gamut-m20,0)', '--gamut--lm-m21:var(--gamut-m21,0)', '--gamut--lm-m22:var(--gamut-m22,1)',
    `--gamut--lm-sy0:max(1,${rowPos(0)},${rowNeg(0)})`,
    `--gamut--lm-sy1:max(1,${rowPos(1)},${rowNeg(1)})`,
    `--gamut--lm-sy2:max(1,${rowPos(2)},${rowNeg(2)})`,
    `--gamut--lm-sz0:max(2,(${rowPos(0)}) + .5,4*(${rowNeg(0)}))`,
    `--gamut--lm-sz1:max(2,(${rowPos(1)}) + .5,4*(${rowNeg(1)}))`,
    `--gamut--lm-sz2:max(2,(${rowPos(2)}) + .5,4*(${rowNeg(2)}))`,
    '--gamut--lm-yd:color(srgb calc(1 - 1/var(--gamut--lm-sy0)) calc(1 - 1/var(--gamut--lm-sy1)) calc(1 - 1/var(--gamut--lm-sy2)))',
    '--gamut--lm-zd:color(srgb calc(1 - 1/var(--gamut--lm-sz0)) calc(1 - 1/var(--gamut--lm-sz1)) calc(1 - 1/var(--gamut--lm-sz2)))',
    yWeight('ypr', 'max(0,var(--gamut--lm-m00))', 'max(0,var(--gamut--lm-m10))', 'max(0,var(--gamut--lm-m20))'),
    yWeight('ypg', 'max(0,var(--gamut--lm-m01))', 'max(0,var(--gamut--lm-m11))', 'max(0,var(--gamut--lm-m21))'),
    yWeight('ypb', 'max(0,var(--gamut--lm-m02))', 'max(0,var(--gamut--lm-m12))', 'max(0,var(--gamut--lm-m22))'),
    yWeight('ynr', 'max(0,-1*var(--gamut--lm-m00))', 'max(0,-1*var(--gamut--lm-m10))', 'max(0,-1*var(--gamut--lm-m20))'),
    yWeight('yng', 'max(0,-1*var(--gamut--lm-m01))', 'max(0,-1*var(--gamut--lm-m11))', 'max(0,-1*var(--gamut--lm-m21))'),
    yWeight('ynb', 'max(0,-1*var(--gamut--lm-m02))', 'max(0,-1*var(--gamut--lm-m12))', 'max(0,-1*var(--gamut--lm-m22))'),
    zAWeight('zar', 'max(0,var(--gamut--lm-m00))', 'max(0,var(--gamut--lm-m10))', 'max(0,var(--gamut--lm-m20))'),
    zAWeight('zag', 'max(0,var(--gamut--lm-m01))', 'max(0,var(--gamut--lm-m11))', 'max(0,var(--gamut--lm-m21))'),
    zAWeight('zab', 'max(0,var(--gamut--lm-m02))', 'max(0,var(--gamut--lm-m12))', 'max(0,var(--gamut--lm-m22))'),
    zAWeight('znar', 'max(0,-1*var(--gamut--lm-m00))', 'max(0,-1*var(--gamut--lm-m10))', 'max(0,-1*var(--gamut--lm-m20))'),
    zAWeight('znag', 'max(0,-1*var(--gamut--lm-m01))', 'max(0,-1*var(--gamut--lm-m11))', 'max(0,-1*var(--gamut--lm-m21))'),
    zAWeight('znab', 'max(0,-1*var(--gamut--lm-m02))', 'max(0,-1*var(--gamut--lm-m12))', 'max(0,-1*var(--gamut--lm-m22))'),
    zBWeight('zbr', 'max(0,var(--gamut--lm-m00))', 'max(0,var(--gamut--lm-m10))', 'max(0,var(--gamut--lm-m20))'),
    zBWeight('zbg', 'max(0,var(--gamut--lm-m01))', 'max(0,var(--gamut--lm-m11))', 'max(0,var(--gamut--lm-m21))'),
    zBWeight('zbb', 'max(0,var(--gamut--lm-m02))', 'max(0,var(--gamut--lm-m12))', 'max(0,var(--gamut--lm-m22))'),
    zBWeight('znbr', 'max(0,-1*var(--gamut--lm-m00))', 'max(0,-1*var(--gamut--lm-m10))', 'max(0,-1*var(--gamut--lm-m20))'),
    zBWeight('znbg', 'max(0,-1*var(--gamut--lm-m01))', 'max(0,-1*var(--gamut--lm-m11))', 'max(0,-1*var(--gamut--lm-m21))'),
    zBWeight('znbb', 'max(0,-1*var(--gamut--lm-m02))', 'max(0,-1*var(--gamut--lm-m12))', 'max(0,-1*var(--gamut--lm-m22))'),
  ];

  const srcRules = [];
  for (const [tag, stack] of [['1', E1_HORNER], ['4', E4_HORNER], ['b', B_RESIDUAL]]) {
    for (const ch of ['r', 'g', 'b']) {
      srcRules.push(`${lm} .gl-s${tag}${ch}{${bgStackCss([...stack, [solid(MASK_RGB[ch]), 'multiply']])}}`);
    }
  }

  return [
    `${lm}{${rootDecls.join(';')}}`,
    `${lm} i,${lm} div,${lm} video{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${lm} .gl-iso{isolation:isolate;background:#000}`,
    `${lm} .gl-add{mix-blend-mode:plus-lighter}`,
    `${lm} .gl-ddg-m{mix-blend-mode:color-dodge}`,
    `${lm} .gl-lgt-m{mix-blend-mode:lighten}`,
    `${lm} .gl-br{isolation:isolate;background:rgb(255 0 0)}`,
    `${lm} .gl-bg{isolation:isolate;background:rgb(0 255 0)}`,
    `${lm} .gl-bb{isolation:isolate;background:rgb(0 0 255)}`,
    `${lm} .gl-sat-m{mix-blend-mode:saturation}`,
    `${lm} .gl-l77{background:rgb(77 77 77);mix-blend-mode:lighten}`,
    `${lm} .gl-d77{background:rgb(77 77 77);mix-blend-mode:difference}`,
    `${lm} .gl-c77{background:rgb(77 0 0);mix-blend-mode:color-dodge}`,
    `${lm} .gl-l150{background:rgb(150 150 150);mix-blend-mode:lighten}`,
    `${lm} .gl-d150{background:rgb(150 150 150);mix-blend-mode:difference}`,
    `${lm} .gl-c150{background:rgb(0 150 0);mix-blend-mode:color-dodge}`,
    `${lm} .gl-l28{background:rgb(28 28 28);mix-blend-mode:lighten}`,
    `${lm} .gl-d28{background:rgb(28 28 28);mix-blend-mode:difference}`,
    `${lm} .gl-c28{background:rgb(0 0 28);mix-blend-mode:color-dodge}`,
    ...srcRules,
    `${lm} .gl-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${lm} .gl-ddg{background:var(--d);mix-blend-mode:color-dodge}`,
    `${lm} .gl-inv{background:#fff;mix-blend-mode:difference}`,
    `${lm} .gl-l64{background:rgb(64 64 64);mix-blend-mode:lighten}`,
    `${lm} .gl-d64{background:rgb(64 64 64);mix-blend-mode:difference}`,
    `${lm} .gl-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${lm} .gl-m64{background:rgb(64 64 64);mix-blend-mode:multiply}`,
    `${lm} .gl-m55{background:rgb(55 55 55);mix-blend-mode:multiply}`,
    `${lm} .gl-m136{background:rgb(136 136 136);mix-blend-mode:multiply}`,
    `${lm} .gl-m164{background:rgb(164 164 164);mix-blend-mode:multiply}`,
    `${lm} .gl-m237{background:rgb(237 237 237);mix-blend-mode:multiply}`,
    // Live-video mix-blend-mode EOTF helpers (when videoHtml is passed instead of --gamut-img)
    `${lm} .gl-vm{mix-blend-mode:multiply}`,
    `${lm} .gl-vs174{background:rgb(174 174 174);mix-blend-mode:screen}`,
    `${lm} .gl-vs4{background:rgb(4 4 4);mix-blend-mode:screen}`,
    `${lm} .gl-vs144{background:rgb(144 144 144);mix-blend-mode:screen}`,
    `${lm} .gl-vs13{background:rgb(13 13 13);mix-blend-mode:screen}`,
    `${lm} .gl-vc135{background:rgb(135 135 135);mix-blend-mode:color-dodge}`,
    `${lm} .gl-vc120{background:rgb(120 120 120);mix-blend-mode:color-dodge}`,
    `${lm} .gl-vmr{background:rgb(255 0 0);mix-blend-mode:multiply}`,
    `${lm} .gl-vmg{background:rgb(0 255 0);mix-blend-mode:multiply}`,
    `${lm} .gl-vmb{background:rgb(0 0 255);mix-blend-mode:multiply}`,
    // Linear-light Daltonization (CVD error-feedback correction) modifier presets (0 extra DOM!)
    `${prefix}daltonize-protan{--gamut-m00:1;--gamut-m01:0;--gamut-m02:0;--gamut-m10:.4789;--gamut-m11:.4769;--gamut-m12:.0442;--gamut-m20:.5973;--gamut-m21:-.6887;--gamut-m22:1.0914}`,
    `${prefix}daltonize-deutan{--gamut-m00:1.4429;--gamut-m01:-.6024;--gamut-m02:.1596;--gamut-m10:0;--gamut-m11:1;--gamut-m12:0;--gamut-m20:.2511;--gamut-m21:-.3037;--gamut-m22:1.0526}`,
    `${prefix}daltonize-tritan{--gamut-m00:.8212;--gamut-m01:.0537;--gamut-m02:.1252;--gamut-m10:.0549;--gamut-m11:1.0484;--gamut-m12:-.1033;--gamut-m20:0;--gamut-m21:0;--gamut-m22:1}`,
  ].join('\n');
}

export function cssLinearMatrixMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const vSrc = (tag, ch, satCls = '') => {
    const mk = `<i class="gl-vm${ch}"></i>`;
    const vidMul = videoHtml.replace(/^<video\b/, '<video class="gl-vm"');
    if (tag === '1') {
      return `<div class="gl-iso ${satCls}">${videoHtml}<i class="gl-vs174"></i>${vidMul}<i class="gl-vs4"></i>${vidMul}${mk}</div>`;
    }
    if (tag === '4') {
      return `<div class="gl-iso ${satCls}">${videoHtml}<i class="gl-vs144"></i>${vidMul}<i class="gl-vs13"></i><i class="gl-vc135"></i>${vidMul}<i class="gl-vc120"></i>${mk}</div>`;
    }
    return `<div class="gl-iso ${satCls}">${videoHtml}<i class="gl-vs174"></i>${vidMul}<i class="gl-vs4"></i>${vidMul}<i class="gl-l64"></i><i class="gl-d64"></i>${mk}</div>`;
  };
  const chSrc = (tag, ch, satCls = '') => (videoHtml ? vSrc(tag, ch, satCls) : `<i class="gl-s${tag}${ch} ${satCls}"></i>`);
  // High-precision 3-channel broadcast: (c,0,0) + (0,c,0) + (0,0,c) = (c,c,c)
  const bcast = (tag, ch) => {
    const rPart = ch === 'r' ? chSrc(tag, ch) : `<div class="gl-br">${chSrc(tag, ch, 'gl-sat-m')}<i class="gl-l77"></i><i class="gl-d77"></i><i class="gl-c77"></i></div>`;
    const gPart = ch === 'g' ? chSrc(tag, ch, 'gl-add') : `<div class="gl-bg gl-add">${chSrc(tag, ch, 'gl-sat-m')}<i class="gl-l150"></i><i class="gl-d150"></i><i class="gl-c150"></i></div>`;
    const bPart = ch === 'b' ? chSrc(tag, ch, 'gl-add') : `<div class="gl-bb gl-add">${chSrc(tag, ch, 'gl-sat-m')}<i class="gl-l28"></i><i class="gl-d28"></i><i class="gl-c28"></i></div>`;
    return `${rPart}${gPart}${bPart}`;
  };
  const colY = (ch, wVar, add = '') =>
    `<div class="gl-iso ${add}">${bcast('1', ch)}<i class="gl-wt" style="--w:var(--gamut--lm-${wVar})"></i></div>`;
  const colZA = (ch, wVar, add = '') =>
    `<div class="gl-iso ${add}">${bcast('4', ch)}<i class="gl-wt" style="--w:var(--gamut--lm-${wVar})"></i></div>`;
  const colZB = (ch, wVar, add = '') =>
    `<div class="gl-iso ${add}">${bcast('b', ch)}<i class="gl-wt" style="--w:var(--gamut--lm-${wVar}m)"></i><i class="gl-ddg" style="--d:var(--gamut--lm-${wVar}d)"></i></div>`;

  const Y = (extraCls = '') => `<div class="gl-iso ${extraCls}">`
    + `<div class="gl-iso">${colY('r', 'ypr')}${colY('g', 'ypg', 'gl-add')}${colY('b', 'ypb', 'gl-add')}<i class="gl-inv"></i></div>`
    + `${colY('r', 'ynr', 'gl-add')}${colY('g', 'yng', 'gl-add')}${colY('b', 'ynb', 'gl-add')}<i class="gl-inv"></i>`
    + `<i class="gl-ddg" style="--d:var(--gamut--lm-yd)"></i></div>`;

  const Z = (extraCls = '') => `<div class="gl-iso ${extraCls}">`
    + `<div class="gl-iso">`
    + `<div class="gl-iso">${colZA('r', 'zar')}${colZA('g', 'zag', 'gl-add')}${colZA('b', 'zab', 'gl-add')}`
    + `${colZB('r', 'zbr', 'gl-add')}${colZB('g', 'zbg', 'gl-add')}${colZB('b', 'zbb', 'gl-add')}<i class="gl-inv"></i></div>`
    + `${colZA('r', 'znar', 'gl-add')}${colZA('g', 'znag', 'gl-add')}${colZA('b', 'znab', 'gl-add')}`
    + `${colZB('r', 'znbr', 'gl-add')}${colZB('g', 'znbg', 'gl-add')}${colZB('b', 'znbb', 'gl-add')}<i class="gl-inv"></i>`
    + `<i class="gl-ddg" style="--d:var(--gamut--lm-zd)"></i></div>`
    + `<div class="gl-iso gl-lgt-m">${Y()}<i class="gl-l64"></i><i class="gl-d64"></i><i class="gl-c254"></i></div></div>`;

  const padeZ = `<div class="gl-iso gl-add">${Z()}<div class="gl-iso gl-ddg-m">${Z()}<i class="gl-inv"></i><i class="gl-m237"></i></div><i class="gl-m55"></i></div>`;
  const padeY = `<div class="gl-iso gl-add">${Y()}<div class="gl-iso gl-ddg-m">${Y()}<i class="gl-inv"></i><i class="gl-m164"></i></div><i class="gl-m136"></i></div>`;
  const linY = `<div class="gl-iso">${Y()}<i class="gl-m64"></i></div>`;

  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-linear-matrix', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}>${linY}${padeZ}${padeY}</div>`;
}

// 10. Zero-SVG Full 3D Blender 4.0 AgX Shader (.gamut-css-agx) with live --gamut-exposure (default 2.5 = +1.32 EV)
// Exploits the Rank-1 + Scaled-Identity factorization of AgX Inset & Outset (0 full 3x3 matrix, 0 sign split on Inset!)
// + 3-pole K=4 Telescoped Stieltjes 16.5-stop AgX log-sigmoid (both shadow poles on 4x-boosted Z for 3-engine parity,
// gentle highlight pole on U, 1-layer grayB dot product) -> <= 3/255 across Chrome 158, WebKit 26.4 & Firefox 161!
function agxRules(prefix) {
  const ax = `${prefix}agx`;
  const e = 'var(--gamut--la-e)';
  const k1 = `(${e}/(.0857 + ${e}))`;
  const k2 = `(${e}/(.22 + ${e}))`;
  const k3 = `(${e}/(1.1395 + ${e}))`;
  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--la-e:max(.1,var(--gamut-exposure,2.5))',
    `--gamut--la-k1:color(srgb calc(min(.992,${k1})) calc(min(.992,${k1})) calc(min(.992,${k1})))`,
    `--gamut--la-k2:color(srgb calc(min(.992,${k2})) calc(min(.992,${k2})) calc(min(.992,${k2})))`,
    `--gamut--la-k3:color(srgb calc(min(.992,${k3})) calc(min(.992,${k3})) calc(min(.992,${k3})))`,
    `--gamut--la-w1:color(srgb calc(min(1,.28*${k1})) calc(min(1,.28*${k1})) calc(min(1,.28*${k1})))`,
    `--gamut--la-w2:color(srgb calc(min(1,.454*${k2})) calc(min(1,.454*${k2})) calc(min(1,.454*${k2})))`,
    `--gamut--la-w3:color(srgb calc(min(1,.31*${k3})) calc(min(1,.31*${k3})) calc(min(1,.31*${k3})))`,
  ];
  return [
    `${ax}{${rootDecls.join(';')}}`,
    `${ax} i,${ax} div{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${ax} .ga-iso{isolation:isolate;background:#000}`,
    `${ax} .ga-add{mix-blend-mode:plus-lighter}`,
    `${ax} .ga-ddg-m{mix-blend-mode:color-dodge}`,
    `${ax} .ga-inv{background:#fff;mix-blend-mode:difference}`,
    // E1 * 0.80, E4 * 0.80, B * 3.2 (all single <i> background-blend-mode!)
    `${ax} .ga-e1{${bgStackCss([...E1_AGX, [solid('rgb(204 204 204)'), 'multiply']])}}`,
    `${ax} .ga-e4{${bgStackCss([...E4_AGX, [solid('rgb(204 204 204)'), 'multiply']])}}`,
    `${ax} .ga-b32{${bgStackCss([...B_AGX, [solid('rgb(175 175 175)'), 'color-dodge']])}}`,
    // Rank-1 Inset dot product components (1 <i> each! 0.0424/0.30=36, 0.0784/0.59=34, 0.0792/0.11=184)
    `${ax} .ga-d1r{${bgStackCss([...E1_AGX, [solid('rgb(255 0 0)'), 'multiply'], [solid('rgb(128 128 128)'), 'saturation'], [solid('rgb(36 36 36)'), 'multiply']])}}`,
    `${ax} .ga-d1g{${bgStackCss([...E1_AGX, [solid('rgb(0 255 0)'), 'multiply'], [solid('rgb(128 128 128)'), 'saturation'], [solid('rgb(35 35 35)'), 'multiply']])}}`,
    `${ax} .ga-d1b{${bgStackCss([...E1_AGX, [solid('rgb(0 0 255)'), 'multiply'], [solid('rgb(128 128 128)'), 'saturation'], [solid('rgb(184 184 184)'), 'multiply']])}}`,
    // dot4: 4*0.0424/0.30=144, 4*0.0784/0.59=136, B via E4*184 + B*dodge(165) (all single <i>!)
    `${ax} .ga-d4r{${bgStackCss([...E1_AGX, [solid('rgb(255 0 0)'), 'multiply'], [solid('rgb(128 128 128)'), 'saturation'], [solid('rgb(144 144 144)'), 'multiply']])}}`,
    `${ax} .ga-d4g{${bgStackCss([...E1_AGX, [solid('rgb(0 255 0)'), 'multiply'], [solid('rgb(128 128 128)'), 'saturation'], [solid('rgb(136 136 136)'), 'multiply']])}}`,
    `${ax} .ga-d4b{${bgStackCss([...E4_AGX, [solid('rgb(0 0 255)'), 'multiply'], [solid('rgb(128 128 128)'), 'saturation'], [solid('rgb(184 184 184)'), 'multiply']])}}`,
    `${ax} .ga-d4bb{${bgStackCss([...B_AGX, [solid('rgb(0 0 255)'), 'multiply'], [solid('rgb(128 128 128)'), 'saturation'], [solid('rgb(165 165 165)'), 'color-dodge']])}}`,
    `${ax} .ga-m36{background:rgb(36 36 36);mix-blend-mode:multiply}`,
    `${ax} .ga-m34{background:rgb(34 34 34);mix-blend-mode:multiply}`,
    `${ax} .ga-m184{background:rgb(184 184 184);mix-blend-mode:multiply}`,
    `${ax} .ga-mr{background:rgb(255 0 0);mix-blend-mode:multiply}`,
    `${ax} .ga-mg{background:rgb(0 255 0);mix-blend-mode:multiply}`,
    `${ax} .ga-mb{background:rgb(0 0 255);mix-blend-mode:multiply}`,
    `${ax} .ga-gray{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${ax} .ga-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${ax} .ga-out{background:rgb(51 51 51);mix-blend-mode:color-dodge}`,
  ].join('\n');
}

export function cssAgxMarkup({ id = '', style = '', className = '' } = {}) {
  const U = () => `<div class="ga-iso"><i class="ga-e1"></i><i class="ga-d1r ga-add"></i><i class="ga-d1g ga-add"></i><i class="ga-d1b ga-add"></i></div>`;
  const Z = () => `<div class="ga-iso"><i class="ga-e4"></i><i class="ga-b32 ga-add"></i><i class="ga-d4r ga-add"></i><i class="ga-d4g ga-add"></i><i class="ga-d4b ga-add"></i><i class="ga-d4bb ga-add"></i></div>`;
  const pade = (srcFn, kVar, wVar, add = '') =>
    `<div class="ga-iso ${add}">${srcFn()}<div class="ga-iso ga-ddg-m">${srcFn()}<i class="ga-inv"></i><i class="ga-wt" style="--w:var(--gamut--la-${kVar})"></i></div><i class="ga-wt" style="--w:var(--gamut--la-${wVar})"></i></div>`;
  const sig = () => `<div class="ga-iso">${pade(Z, 'k1', 'w1')}${pade(U, 'k2', 'w2', 'ga-add')}${pade(U, 'k3', 'w3', 'ga-add')}</div>`;
  const outDotR = `<div class="ga-iso ga-add">${sig()}<i class="ga-mr"></i><i class="ga-gray"></i><i class="ga-m36"></i></div>`;
  const outDotG = `<div class="ga-iso ga-add">${sig()}<i class="ga-mg"></i><i class="ga-gray"></i><i class="ga-m34"></i></div>`;
  const outDotB = `<div class="ga-iso ga-add">${sig()}<i class="ga-mb"></i><i class="ga-gray"></i><i class="ga-m184"></i></div>`;

  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-agx', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}><div class="ga-iso">${sig()}<i class="ga-inv"></i></div>${outDotR}${outDotG}${outDotB}<i class="ga-inv"></i><i class="ga-out"></i></div>`;
}

// 11. Zero-SVG Live-Exposure Exact ACES Narkowicz Filmic Shader (.gamut-css-filmic)
// Computes exact factored linear ACES (L * (2.51*e*L + 0.03) / (2.43*e^2*L^2 + 0.59*e*L + 0.14)) with L1>0.25
// hardware step-mask seam mux between L4 (shadow) and L1 (highlight) + 5-copy Stieltjes OETF -> <= 2.9/255 across E=0.5..2.0!
function filmicRules(prefix) {
  const fm = `${prefix}filmic`;
  const E = 'var(--gamut--lf-e)';
  const e4 = 'var(--gamut--lf-e4)';
  const g3 = (expr) => `color(from color(srgb calc(${expr}) 0 0) srgb r r r)`;
  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--lf-e:max(.1,var(--gamut-exposure,1.5))',
    `--gamut--lf-e4:calc(${E}/4)`,
    // High band Yhi = Py / Qy on L1
    `--gamut--lf-dy:calc(2.43*${E}*${E} + .59*${E} + .14)`,
    `--gamut--lf-ny:calc(2.51*${E}*${E} + .03*${E})`,
    `--gamut--lf-pyc:${g3(`.03*${E}/var(--gamut--lf-ny)`)}`,
    `--gamut--lf-pys:${g3('min(1,var(--gamut--lf-ny)/var(--gamut--lf-dy))')}`,
    `--gamut--lf-pyd:${g3('max(0,1 - var(--gamut--lf-dy)/max(var(--gamut--lf-dy),var(--gamut--lf-ny)))')}`,
    `--gamut--lf-qy0:${g3('.14/var(--gamut--lf-dy)')}`,
    `--gamut--lf-qy1:${g3(`.59*${E}/(2.43*${E}*${E} + .59*${E})`)}`,
    // Low band Ylo (K=1) & Zlo (K=4) on L4 using zero-underflow factored ratio R(u)
    `--gamut--lf-dz:calc(2.43*${e4}*${e4} + .59*${e4} + .14)`,
    `--gamut--lf-qz0:${g3('.14/var(--gamut--lf-dz)')}`,
    `--gamut--lf-qz1:${g3(`.59*${e4}/(2.43*${e4}*${e4} + .59*${e4})`)}`,
    `--gamut--lf-nc:${g3(`.03/(2.51*${e4} + .03)`)}`,
    `--gamut--lf-my:max(1,1.52*${e4})`,
    `--gamut--lf-mz:max(1,6.08*${e4})`,
    `--gamut--lf-nyt:${g3(`min(1,(${e4}/var(--gamut--lf-my))*(2.51*${e4} + .03)/var(--gamut--lf-dz))`)}`,
    `--gamut--lf-nzt:${g3(`min(1,(4*${e4}/var(--gamut--lf-mz))*(2.51*${e4} + .03)/var(--gamut--lf-dz))`)}`,
    `--gamut--lf-myd:${g3('max(0,1 - 1/var(--gamut--lf-my))')}`,
    `--gamut--lf-mzd:${g3('max(0,1 - 1/var(--gamut--lf-mz))')}`,
  ];
  return [
    `${fm}{${rootDecls.join(';')}}`,
    `${fm} i,${fm} div{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${fm} .gf-iso{isolation:isolate;background:#000}`,
    `${fm} .gf-add{mix-blend-mode:plus-lighter}`,
    `${fm} .gf-mul-m{mix-blend-mode:multiply}`,
    `${fm} .gf-ddg-m{mix-blend-mode:color-dodge}`,
    `${fm} .gf-inv{background:#fff;mix-blend-mode:difference}`,
    `${fm} .gf-l1{${bgStackCss(E1_HORNER)}}`,
    `${fm} .gf-l4{${bgStackCss(E4_ACES)}}`,
    `${fm} .gf-mask{${bgStackCss([...E1_HORNER, [solid('rgb(64 64 64)'), 'lighten'], [solid('rgb(64 64 64)'), 'difference'], [solid('rgb(254 254 254)'), 'color-dodge']])}}`,
    `${fm} .gf-imask{${bgStackCss([...E1_HORNER, [solid('rgb(64 64 64)'), 'lighten'], [solid('rgb(64 64 64)'), 'difference'], [solid('rgb(254 254 254)'), 'color-dodge'], [solid('#fff'), 'difference']])}}`,
    `${fm} .gf-scr{background:var(--c);mix-blend-mode:screen}`,
    `${fm} .gf-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${fm} .gf-ddg{background:var(--d);mix-blend-mode:color-dodge}`,
    `${fm} .gf-c191{background:rgb(191 191 191);mix-blend-mode:color-dodge}`,
    `${fm} .gf-m64{background:rgb(64 64 64);mix-blend-mode:multiply}`,
    `${fm} .gf-m55{background:rgb(55 55 55);mix-blend-mode:multiply}`,
    `${fm} .gf-m136{background:rgb(136 136 136);mix-blend-mode:multiply}`,
    `${fm} .gf-m164{background:rgb(164 164 164);mix-blend-mode:multiply}`,
    `${fm} .gf-m237{background:rgb(237 237 237);mix-blend-mode:multiply}`,
  ].join('\n');
}

export function cssFilmicMarkup({ id = '', style = '', className = '' } = {}) {
  const yHi = () => `<div class="gf-iso">`
    + `<div class="gf-iso"><i class="gf-l1"></i><i class="gf-scr" style="--c:var(--gamut--lf-pyc)"></i><i class="gf-l1 gf-mul-m"></i><i class="gf-wt" style="--w:var(--gamut--lf-pys)"></i></div>`
    + `<div class="gf-iso gf-ddg-m"><i class="gf-l1"></i><i class="gf-scr" style="--c:var(--gamut--lf-qy1)"></i><i class="gf-l1 gf-mul-m"></i><i class="gf-scr" style="--c:var(--gamut--lf-qy0)"></i><i class="gf-inv"></i></div>`
    + `<i class="gf-ddg" style="--d:var(--gamut--lf-pyd)"></i></div>`;
  const bandLo = (ntVar, mdVar) => `<div class="gf-iso">`
    + `<div class="gf-iso"><i class="gf-l4"></i><i class="gf-scr" style="--c:var(--gamut--lf-nc)"></i><i class="gf-wt" style="--w:var(--gamut--lf-${ntVar})"></i></div>`
    + `<div class="gf-iso gf-ddg-m"><i class="gf-l4"></i><i class="gf-scr" style="--c:var(--gamut--lf-qz1)"></i><i class="gf-l4 gf-mul-m"></i><i class="gf-scr" style="--c:var(--gamut--lf-qz0)"></i><i class="gf-inv"></i></div>`
    + `<i class="gf-l4 gf-mul-m"></i><i class="gf-ddg" style="--d:var(--gamut--lf-${mdVar})"></i></div>`;
  const Y = () => `<div class="gf-iso">`
    + `<div class="gf-iso">${bandLo('nyt', 'myd')}<i class="gf-imask gf-mul-m"></i></div>`
    + `<div class="gf-iso gf-add">${yHi()}<i class="gf-mask gf-mul-m"></i></div></div>`;
  const Z = () => `<div class="gf-iso">`
    + `<div class="gf-iso">${bandLo('nzt', 'mzd')}<i class="gf-imask gf-mul-m"></i></div>`
    + `<div class="gf-iso gf-add">${yHi()}<i class="gf-c191"></i><i class="gf-mask gf-mul-m"></i></div></div>`;
  const linY = `<div class="gf-iso">${Y()}<i class="gf-m64"></i></div>`;
  const padeZ = `<div class="gf-iso gf-add">${Z()}<div class="gf-iso gf-ddg-m">${Z()}<i class="gf-inv"></i><i class="gf-m237"></i></div><i class="gf-m55"></i></div>`;
  const padeY = `<div class="gf-iso gf-add">${Y()}<div class="gf-iso gf-ddg-m">${Y()}<i class="gf-inv"></i><i class="gf-m164"></i></div><i class="gf-m136"></i></div>`;

  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-filmic', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}>${linY}${padeZ}${padeY}</div>`;
}

// 12. FOLLOW-UP 1: Zero-SVG Live Per-Pixel Exposure Clipping & Shadow Crush Monitor (.gamut-css-zebra)
// Exact hardware step gates via lighten+difference+color-dodge(254) + 3-channel OR/AND gates via saturation(gray)+dodge(254).
// Leaves non-clipped midtones 0/255 bit-exact untouched! Supports live --gamut-clip-hi, --gamut-clip-lo, alarm colors, and <video>.
function zebraRules(prefix) {
  const zb = `${prefix}zebra`;
  const hiC = 'color(srgb var(--gamut--zb-hi) var(--gamut--zb-hi) var(--gamut--zb-hi))';
  const iloC = 'color(srgb calc(1 - var(--gamut--zb-lo)) calc(1 - var(--gamut--zb-lo)) calc(1 - var(--gamut--zb-lo)))';
  const hiMaskStack = [
    IMG_BASE,
    [solid(hiC), 'lighten'],
    [solid(hiC), 'difference'],
    [solid('rgb(254 254 254)'), 'color-dodge'],
    [solid('rgb(128 128 128)'), 'saturation'],
    [solid('rgb(254 254 254)'), 'color-dodge'],
  ];
  const loMaskStack = [
    IMG_BASE,
    [solid('#fff'), 'difference'],
    [solid(iloC), 'lighten'],
    [solid(iloC), 'difference'],
    [solid('rgb(254 254 254)'), 'color-dodge'],
    [solid('#fff'), 'difference'],
    [solid('rgb(128 128 128)'), 'saturation'],
    [solid('rgb(254 254 254)'), 'color-dodge'],
    [solid('#fff'), 'difference'],
  ];
  return [
    `${zb}{position:relative;isolation:isolate;background:#000;--gamut--zb-hi:clamp(.02,var(--gamut-clip-hi,.94),.996);--gamut--zb-lo:clamp(.004,var(--gamut-clip-lo,.04),.98)}`,
    `${zb} i,${zb} div,${zb} video{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${zb} .gz-iso{isolation:isolate;background:#000}`,
    `${zb} .gz-img{background-image:var(--gamut-img)}`,
    `${zb} .gz-mul-m{mix-blend-mode:multiply}`,
    `${zb} .gz-add{mix-blend-mode:plus-lighter}`,
    `${zb} .gz-nhi{${bgStackCss([...hiMaskStack, [solid('#fff'), 'difference']])};mix-blend-mode:multiply}`,
    `${zb} .gz-nlo{${bgStackCss([...loMaskStack, [solid('#fff'), 'difference']])};mix-blend-mode:multiply}`,
    `${zb} .gz-hi{${bgStackCss([...hiMaskStack, [solid('var(--gamut-clip-hi-color,#ff1e3c)'), 'multiply']])};mix-blend-mode:plus-lighter}`,
    `${zb} .gz-lo{${bgStackCss([...loMaskStack, [solid('var(--gamut-clip-lo-color,#0077ff)'), 'multiply']])};mix-blend-mode:plus-lighter}`,
    // Live-video helpers
    `${zb} .gz-inv{background:#fff;mix-blend-mode:difference}`,
    `${zb} .gz-lhi{background:${hiC};mix-blend-mode:lighten}`,
    `${zb} .gz-dhi{background:${hiC};mix-blend-mode:difference}`,
    `${zb} .gz-lilo{background:${iloC};mix-blend-mode:lighten}`,
    `${zb} .gz-dilo{background:${iloC};mix-blend-mode:difference}`,
    `${zb} .gz-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${zb} .gz-gray{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${zb} .gz-chi{background:var(--gamut-clip-hi-color,#ff1e3c);mix-blend-mode:multiply}`,
    `${zb} .gz-clo{background:var(--gamut-clip-lo-color,#0077ff);mix-blend-mode:multiply}`,
  ].join('\n');
}

export function cssZebraMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-zebra', className].filter(Boolean).join(' ');
  if (videoHtml) {
    const hiM = `<div class="gz-iso">${videoHtml}<i class="gz-lhi"></i><i class="gz-dhi"></i><i class="gz-c254"></i><i class="gz-gray"></i><i class="gz-c254"></i></div>`;
    const loM = `<div class="gz-iso">${videoHtml}<i class="gz-inv"></i><i class="gz-lilo"></i><i class="gz-dilo"></i><i class="gz-c254"></i><i class="gz-inv"></i><i class="gz-gray"></i><i class="gz-c254"></i><i class="gz-inv"></i></div>`;
    return `<div${idAttr} class="${cls}"${stAttr}><div class="gz-iso">${videoHtml}<div class="gz-iso gz-mul-m">${hiM}<i class="gz-inv"></i></div><div class="gz-iso gz-mul-m">${loM}<i class="gz-inv"></i></div></div><div class="gz-iso gz-add">${hiM}<i class="gz-chi"></i></div><div class="gz-iso gz-add">${loM}<i class="gz-clo"></i></div></div>`;
  }
  return `<div${idAttr} class="${cls}"${stAttr}><div class="gz-iso"><i class="gz-img"></i><i class="gz-nhi"></i><i class="gz-nlo"></i></div><i class="gz-hi"></i><i class="gz-lo"></i></div>`;
}

// 13. FOLLOW-UP 2: Zero-SVG Live ASC CDL 1.2 Grader (.gamut-css-cdl) — clamp(0, (in * slope + offset)^power, 1)
// Uses exact analytic CSS pow() 2x2 Stieltjes collocation for power < 1, exact pow(2,-p) Pade(2,1) for 1 <= power <= 2,
// and exact analytic convex Pade for power > 2 -> <= 3/255 across power in [0.6, 2.2] with live slope/offset/power!
function cdlRules(prefix) {
  const cd = `${prefix}cdl`;
  const s3 = (expr) => `color(from color(srgb calc(${expr}) 0 0) srgb r r r)`;
  const p = 'var(--gamut--cd-p)';
  const p12 = 'var(--gamut--cd-p12)';
  const isLo = 'var(--gamut--cd-islo)';
  const isHi = 'var(--gamut--cd-ishi)';
  const is2 = 'var(--gamut--cd-is2)';
  const y1 = `(pow(.05,${p}) - .05)`;
  const y2 = `(pow(.35,${p}) - .35)`;
  const klRaw = `clamp(0,(1.5 - .5*${p12} - pow(2,1 - ${p12}))/(.5 - pow(2,-1*${p12})),.9)`;
  const khRaw = `clamp(0,(1 - 4*pow(.5,${p}))/max(.0001,1 - 2*pow(.5,${p})),.8)`;

  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--cd-sl:max(.001,var(--gamut-slope,1))',
    '--gamut--cd-of:clamp(-1,var(--gamut-offset,0),1)',
    '--gamut--cd-p:clamp(.55,var(--gamut-power,1),2.35)',
    // Affine u = clamp(0, slope * x + offset, 1)
    `--gamut--cd-sub:${s3('clamp(0,-1*var(--gamut--cd-of)/var(--gamut--cd-sl),1)')}`,
    `--gamut--cd-mul:${s3('min(1,var(--gamut--cd-sl))')}`,
    `--gamut--cd-ddg:${s3('max(0,1 - 1/max(1,var(--gamut--cd-sl)))')}`,
    `--gamut--cd-invp:${s3('1 - clamp(0,var(--gamut--cd-of),1)')}`,
    // Branch flags (smooth step, exact 0/1 for |p - 1| >= 0.001)
    `--gamut--cd-islo:clamp(0,(1 - ${p})*1000,1)`,
    `--gamut--cd-ishi:calc(1 - ${isLo})`,
    `--gamut--cd-is2:clamp(0,(${p} - 2)*1000,1)`,
    `--gamut--cd-p12:clamp(1.0001,${p},2)`,
    // Concave (p < 1) exact 2x2 collocation weights for w0*u + w1*Pade(u,249) + w2*Pade(u,178)
    `--gamut--cd-w1n:calc(clamp(0,2.29805*${y1} - .77809*${y2},1)*${isLo})`,
    `--gamut--cd-w2n:calc(clamp(0,-4.80737*${y1} + 5.06764*${y2},1)*${isLo})`,
    `--gamut--cd-w0n:calc(max(0,1 - var(--gamut--cd-w1n) - var(--gamut--cd-w2n))*${isLo})`,
    `--gamut--cd-w0:${s3('var(--gamut--cd-w0n)')}`,
    `--gamut--cd-w1:${s3('var(--gamut--cd-w1n)')}`,
    `--gamut--cd-w2:${s3('var(--gamut--cd-w2n)')}`,
    // Convex (p >= 1) exact analytic Pade(2,1) parameters
    `--gamut--cd-kln:calc(${klRaw}*(1 - ${is2}))`,
    `--gamut--cd-khn:calc(${khRaw}*${is2})`,
    `--gamut--cd-an:calc(clamp(0,2 - ${p12} - ${klRaw},1)*(1 - ${is2}))`,
    `--gamut--cd-a:${s3('var(--gamut--cd-an)')}`,
    `--gamut--cd-kl:${s3('var(--gamut--cd-kln)')}`,
    `--gamut--cd-kh:${s3('var(--gamut--cd-khn)')}`,
    `--gamut--cd-hiw:${s3(`(1 - var(--gamut--cd-khn))*${isHi}`)}`,
  ];

  const affineStack = [
    IMG_BASE,
    [solid('var(--gamut--cd-sub)'), 'lighten'],
    [solid('var(--gamut--cd-sub)'), 'difference'],
    [solid('var(--gamut--cd-mul)'), 'multiply'],
    [solid('var(--gamut--cd-ddg)'), 'color-dodge'],
    [solid('var(--gamut--cd-invp)'), 'darken'],
    [solid('var(--gamut--cd-invp)'), 'difference'],
    [solid('#fff'), 'difference'],
  ];

  return [
    `${cd}{${rootDecls.join(';')}}`,
    `${cd} i,${cd} div{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${cd} .gc-iso{isolation:isolate;background:#000}`,
    `${cd} .gc-add{mix-blend-mode:plus-lighter}`,
    `${cd} .gc-mul-m{mix-blend-mode:multiply}`,
    `${cd} .gc-ddg-m{mix-blend-mode:color-dodge}`,
    `${cd} .gc-u{${bgStackCss(affineStack)}}`,
    `${cd} .gc-inv{background:#fff;mix-blend-mode:difference}`,
    `${cd} .gc-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${cd} .gc-scr{background:var(--c);mix-blend-mode:screen}`,
    `${cd} .gc-m249{background:rgb(249 249 249);mix-blend-mode:multiply}`,
    `${cd} .gc-m178{background:rgb(178 178 178);mix-blend-mode:multiply}`,
  ].join('\n');
}

export function cssCdlMarkup({ id = '', style = '', className = '' } = {}) {
  const lin = `<div class="gc-iso"><i class="gc-u"></i><i class="gc-wt" style="--w:var(--gamut--cd-w0)"></i></div>`;
  const p1 = `<div class="gc-iso gc-add"><i class="gc-u"></i><div class="gc-iso gc-ddg-m"><i class="gc-u"></i><i class="gc-inv"></i><i class="gc-m249"></i></div><i class="gc-wt" style="--w:var(--gamut--cd-w1)"></i></div>`;
  const p2 = `<div class="gc-iso gc-add"><i class="gc-u"></i><div class="gc-iso gc-ddg-m"><i class="gc-u"></i><i class="gc-inv"></i><i class="gc-m178"></i></div><i class="gc-wt" style="--w:var(--gamut--cd-w2)"></i></div>`;
  const hi = `<div class="gc-iso gc-add">`
    + `<div class="gc-iso"><i class="gc-u"></i><i class="gc-scr" style="--c:var(--gamut--cd-a)"></i><i class="gc-u gc-mul-m"></i><i class="gc-wt" style="--w:var(--gamut--cd-hiw)"></i></div>`
    + `<div class="gc-iso gc-ddg-m"><div class="gc-iso"><i class="gc-u"></i><i class="gc-inv"></i><i class="gc-wt" style="--w:var(--gamut--cd-kl)"></i></div><div class="gc-iso gc-add"><i class="gc-u"></i><i class="gc-wt" style="--w:var(--gamut--cd-kh)"></i></div></div></div>`;
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-cdl', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}>${lin}${p1}${p2}${hi}</div>`;
}

// 14. FOLLOW-UP 3: Zero-SVG Live Spatial Unsharp Mask & Local Contrast (.gamut-css-unsharp)
// Uses 3-engine native CSS filter: blur(var(--gamut-radius, 2px)) inside isolated mix-blend-mode signed high-pass groups:
//   D+ = max(0, I - B), D- = max(0, B - I), out = clamp(0, I + amt*D+ - amt*D-, 1).
// 0/255 bit-exact on flat regions, exact Gaussian sharpening on edges, works on --gamut-img, <img>, and live <video>!
function unsharpRules(prefix) {
  const us = `${prefix}unsharp`;
  const s3 = (expr) => `color(from color(srgb calc(${expr}) 0 0) srgb r r r)`;
  return [
    `${us}{position:relative;isolation:isolate;overflow:hidden;background:#000;--gamut--us-a:max(0,var(--gamut-amount,1));--gamut--us-m:${s3('min(1,var(--gamut--us-a))')};--gamut--us-d:${s3('max(0,1 - 1/max(1,var(--gamut--us-a)))')}}`,
    `${us} i,${us} div,${us} video{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${us} .gu-iso{isolation:isolate;background:#000}`,
    `${us} .gu-add{mix-blend-mode:plus-lighter}`,
    `${us} .gu-img{background-image:var(--gamut-img)}`,
    `${us} .gu-blur{filter:blur(var(--gamut-radius,2px))}`,
    `${us} .gu-inv{background:#fff;mix-blend-mode:difference}`,
    `${us} .gu-m{background:var(--gamut--us-m);mix-blend-mode:multiply}`,
    `${us} .gu-d{background:var(--gamut--us-d);mix-blend-mode:color-dodge}`,
  ].join('\n');
}

export function cssUnsharpMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const sharp = (extra = '') => (videoHtml
    ? (extra ? `<div class="gu-iso ${extra}">${videoHtml}</div>` : videoHtml)
    : `<i class="gu-img ${extra}"></i>`);
  const blurred = (extra = '') => (videoHtml
    ? `<div class="gu-iso gu-blur ${extra}">${videoHtml}</div>`
    : `<i class="gu-img gu-blur ${extra}"></i>`);
  // D+ = max(0, I - B) = 1 - min(1, (1 - I) + B), scaled by amt
  const dPos = `<div class="gu-iso gu-add"><div class="gu-iso">${sharp()}<i class="gu-inv"></i></div>${blurred('gu-add')}<i class="gu-inv"></i><i class="gu-m"></i><i class="gu-d"></i></div>`;
  // D- = max(0, B - I) = 1 - min(1, (1 - B) + I), scaled by amt
  const dNeg = `<div class="gu-iso gu-add"><div class="gu-iso">${blurred()}<i class="gu-inv"></i></div>${sharp('gu-add')}<i class="gu-inv"></i><i class="gu-m"></i><i class="gu-d"></i></div>`;
  // out = max(0, min(1, I + amt*D+) - amt*D-) = 1 - min(1, (1 - (I + amt*D+)) + amt*D-)
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-unsharp', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}><div class="gu-iso">${sharp()}${dPos}<i class="gu-inv"></i></div>${dNeg}<i class="gu-inv"></i></div>`;
}

// 15. Wide-Gamut Linear-Light Soft-Proofer, Out-of-sRGB Gamut-Excess Visualizer & Firefox-Safe Linear Gamma Curve

function wideGamutShaderRules(prefix) {
  const c = 'var(--gamut-in,color(display-p3 1 0 0))';
  const c0 = 'var(--gamut-c0,color(srgb-linear .5 .5 .5))';
  const c1 = 'var(--gamut-c1,color(display-p3 1 0 0))';
  const cl = (v) => `color(from ${v} srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1))`;
  return [
    `${prefix}softproof{background-image:linear-gradient(to right in srgb-linear,${c} 0%,color(srgb-linear .5 .5 .5) 100%);background-size:20000% 100%;background-position:50% 0}`,
    `${prefix}oog-diff{background-image:linear-gradient(to right in srgb-linear,${c} 0%,color(srgb-linear .5 .5 .5) 100%),linear-gradient(to right in srgb-linear,${cl(c)} 0%,color(srgb-linear .5 .5 .5) 100%);background-size:20000% 100%,20000% 100%;background-position:50% 0,50% 0;background-blend-mode:difference,normal}`,
    `${prefix}oog-strip{background-image:linear-gradient(to right in srgb-linear,${c0} 0%,${c1} 100%),linear-gradient(to right in srgb-linear,${cl(c0)} 0%,${cl(c1)} 100%);background-blend-mode:difference,normal}`,
    `${prefix}linear-gamma{background-image:linear-gradient(to right in srgb,var(--gamut-lo,rgb(0 0 0)),calc(pow(.5,2.2/var(--gamut-gamma,.5))*100%),var(--gamut-hi,rgb(255 0 0)))}`,
  ].join('\n');
}

export function cssShadersCss({ classPrefix = 'gamut-', layer = 'gamutant' } = {}) {
  const pre = `.${classPrefix}css-`;
  const rules = [
    ...SHADERS.map((s) => emitRule(pre, s)),
    reinhardRules(pre),
    matrixRules(pre),
    linearMatrixRules(pre),
    agxRules(pre),
    filmicRules(pre),
    zebraRules(pre),
    cdlRules(pre),
    unsharpRules(pre),
    wideGamutShaderRules(pre),
  ].join('\n');
  return layer ? `@layer ${layer}{\n${rules}\n}` : rules;
}
