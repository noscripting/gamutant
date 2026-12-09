// Zero-SVG 1-<div> pure-CSS 2D GPU color shaders (background-blend-mode + mask-composite + live CSS custom properties).
// Operates directly on any raster or gradient image passed in `--gamut-img` with 0 <svg>, 0 <feImage>, and 0 animations,
// matching W3C Compositing Level 1 pixel oracles within 0–2 LSB across Chrome 158, WebKit 26.4, and Firefox 161:
//   - Portable saturating add/sub without `plus-lighter` (darken+difference+difference for +p, lighten+difference for -n).
//   - Automatic `darken(#fefefe)` pre-clamp layer before `color` blend to prevent WebKit CoreGraphics's
//     255-LSB white-pixel explosion under blue-dominant tints.

const solid = (c) => (c.includes('--gamut-tint') ? `linear-gradient(${c},${c})` : `linear-gradient(${c} 0 0)`);
const rgbExpr = (fn) => `color(srgb ${['r', 'g', 'b'].map(fn).join(' ')})`;
const g3 = (expr) => `color(from color(srgb calc(${expr}) 0 0) srgb r r r)`;
const hexG = (n) => {
  const h = n.toString(16).padStart(2, '0');
  return h[0] === h[1] ? `#${h[0].repeat(3)}` : `#${h.repeat(3)}`;
};

const C_SUB = rgbExpr((c) => `clamp(0,-1*var(--_b${c})/max(.001,var(--_g${c})),1)`);
const C_MUL = rgbExpr((c) => `min(1,var(--_g${c}))`);
const C_DDG = rgbExpr((c) => `max(0,1 - 1/max(1,var(--_g${c})))`);
const C_INVP = rgbExpr((c) => `calc(1 - clamp(0,var(--_b${c}),1))`);

const GAIN_DECLS = ['r', 'g', 'b'].map((c) => [`--_g${c}`, `var(--gamut-gain-${c},var(--gamut-gain,1))`]);
const BIAS_DECLS = ['r', 'g', 'b'].map((c) => [`--_b${c}`, `var(--gamut-bias-${c},var(--gamut-bias,0))`]);

const SPLIT_HI = solid('color-mix(in srgb,var(--gamut-highlights,#f59e0b) calc(var(--gamut-split-amt,.45)*100%),#fff)');
const SPLIT_LO = solid('color-mix(in srgb,var(--gamut-shadows,#1e3a5f) calc(var(--gamut-split-amt,.45)*100%),#000)');

const AFFINE_IMGS = [
  solid('#fff'), solid('var(--_ip)'), solid('var(--_ip)'),
  solid('var(--_dg)'), solid('var(--_ml)'), solid('var(--_sb)'), solid('var(--_sb)'),
  'var(--gamut-img)',
].join(',');
const AFFINE_MODES = 'difference,difference,darken,color-dodge,multiply,difference,lighten,normal';

const SIMPLE_SHADERS = [
  { name: 'gain', layers: [[solid(C_DDG), 'color-dodge'], [solid(C_MUL), 'multiply']] },
  { name: 'split-tone', layers: [[SPLIT_HI, 'multiply'], [SPLIT_LO, 'screen']] },
  { name: 'tint', layers: [[solid('var(--gamut-tint,rgb(100 180 240))'), 'color'], [solid('#fefefe'), 'darken']] },
  { name: 'vibrance', layers: [[solid('rgb(255 0 0/var(--gamut-vibrance,.45))'), 'saturation']] },
  { name: 'desat', layers: [[solid('rgb(128 128 128/var(--gamut-desat,.6))'), 'saturation']] },
  { name: 'hue', layers: [[solid('var(--gamut-tint,rgb(214 154 88))'), 'hue']] },
  { name: 'overlay', layers: [[solid('var(--gamut-tint,rgb(214 154 88))'), 'overlay']] },
  { name: 'hard-light', layers: [[solid('var(--gamut-tint,rgb(214 154 88))'), 'hard-light']] },
  { name: 'swizzle-g', layers: [[solid('color(srgb .41 .41 .41)'), 'color-dodge'], [solid('#808080'), 'saturation'], [solid('#0f0'), 'multiply']] },
  { name: 'scurve', layers: [['var(--gamut-img)', 'overlay']] },
];

function bgStackCss(bottomToTop) {
  const topToBot = [...bottomToTop].reverse();
  return `background-image:${topToBot.map(([img]) => img).join(',')};background-blend-mode:${topToBot.map(([, m]) => m).join(',')}`;
}

const stackPair = (bottomToTop) => {
  const topToBot = [...bottomToTop].reverse();
  return [topToBot.map(([img]) => img).join(','), topToBot.map(([, m]) => m).join(',')];
};

const IMG_BASE = ['var(--gamut-img)', 'normal'];
const E1_HORNER = [IMG_BASE, [solid(hexG(174)), 'screen'], ['var(--gamut-img)', 'multiply'], [solid(hexG(4)), 'screen'], ['var(--gamut-img)', 'multiply']];
const E4_HORNER = [IMG_BASE, [solid(hexG(144)), 'screen'], ['var(--gamut-img)', 'multiply'], [solid(hexG(13)), 'screen'], [solid(hexG(135)), 'color-dodge'], ['var(--gamut-img)', 'multiply'], [solid(hexG(120)), 'color-dodge']];
const E1_AGX = [IMG_BASE, [solid(hexG(182)), 'screen'], ['var(--gamut-img)', 'multiply'], ['var(--gamut-img)', 'multiply']];
const E4_AGX = [IMG_BASE, [solid(hexG(182)), 'screen'], ['var(--gamut-img)', 'multiply'], [solid(hexG(128)), 'color-dodge'], ['var(--gamut-img)', 'multiply'], [solid(hexG(128)), 'color-dodge']];
const E4_ACES = [IMG_BASE, [solid(hexG(168)), 'screen'], ['var(--gamut-img)', 'multiply'], [solid(hexG(5)), 'screen'], [solid(hexG(128)), 'color-dodge'], ['var(--gamut-img)', 'multiply'], [solid(hexG(128)), 'color-dodge']];
const MASK_HEX = { r: '#f00', g: '#0f0', b: '#00f' };

function emitSimple(pre, { name, layers }) {
  return `${pre}${name}{background-image:${[...layers.map(([i]) => i), 'var(--gamut-img)'].join(',')};background-blend-mode:${[...layers.map(([, m]) => m), 'normal'].join(',')}}`;
}

function affineRules(pre) {
  const gStr = GAIN_DECLS.map(([k, v]) => `${k}:${v}`).join(';');
  const bStr = [
    ...BIAS_DECLS.map(([k, v]) => `${k}:${v}`),
    `--_sb:${C_SUB}`, `--_ml:${C_MUL}`, `--_dg:${C_DDG}`, `--_ip:${C_INVP}`,
    `--_ai:${AFFINE_IMGS}`, `--_am:${AFFINE_MODES}`,
  ].join(';');
  return [
    `${pre}gain,${pre}grade,${pre}grade-full{${gStr}}`,
    `${pre}grade,${pre}grade-full{${bStr}}`,
    `${pre}grade{background-image:var(--_ai);background-blend-mode:var(--_am)}`,
    `${pre}grade-full{background-image:${SPLIT_HI},${SPLIT_LO},var(--_ai);background-blend-mode:multiply,screen,var(--_am);mask-image:${solid('rgb(255 255 255/var(--gamut-mask-alpha,1))')},var(--gamut-img);mask-mode:alpha,luminance;mask-composite:intersect}`,
  ].join('\n');
}

// Standalone 1-<div> pure-CSS parametric rational Reinhard tone-mapper: x / (1 - k + k * x) (1/255 max error, 0 SVG).
function reinhardRules(pre) {
  const rk = 'var(--gamut-reinhard-k,.65)';
  return [
    `${pre}reinhard{position:relative;isolation:isolate;background:#000}`,
    `${pre}reinhard::before,${pre}reinhard::after{content:"";position:absolute;inset:0;display:block;background-size:inherit;background-position:inherit;background-repeat:inherit}`,
    `${pre}reinhard::before{background-image:var(--gamut-img)}`,
    `${pre}reinhard::after{background-image:${solid(`color(srgb ${rk} ${rk} ${rk})`)},${solid('#fff')},var(--gamut-img);background-blend-mode:multiply,difference,normal;mix-blend-mode:color-dodge}`,
  ].join('\n');
}

// Shared root layout + universal blend-mode utility classes for all multi-layer CSS shaders.
function sharedMultiLayerRules(pre) {
  const roots = ['matrix', 'linear-matrix', 'agx', 'filmic', 'zebra', 'cdl', 'unsharp'].map((n) => `${pre}${n}`).join(',');
  return [
    `${roots}{position:relative;isolation:isolate;background:#000;`
      + `& i,& div,& video{position:absolute;inset:0;display:block;width:100%;height:100%;background-size:inherit;background-position:inherit;background-repeat:inherit}`
      + `& .g-iso{isolation:isolate;background:#000}`
      + `& .g-add{mix-blend-mode:plus-lighter}`
      + `& .g-mul{mix-blend-mode:multiply}`
      + `& .g-ddg{mix-blend-mode:color-dodge}`
      + `& .g-scr{mix-blend-mode:screen}`
      + `& .g-lgt{mix-blend-mode:lighten}`
      + `& .g-dif{mix-blend-mode:difference}`
      + `& .g-sat{mix-blend-mode:saturation}`
      + `}`,
  ].join('\n');
}

// Shared linear-matrix root declarations (identical across .gamut-css-linear-matrix and .gamut-live-linear-matrix so dedupShadersCss merges them).
export function linearMatrixRootDecls() {
  const rowPos = (r) => `max(0,var(--_m${r}0)) + max(0,var(--_m${r}1)) + max(0,var(--_m${r}2))`;
  const rowNeg = (r) => `max(0,-1*var(--_m${r}0)) + max(0,-1*var(--_m${r}1)) + max(0,-1*var(--_m${r}2))`;
  const col = (c, neg) => `color(srgb ${[0, 1, 2].map((r) => `max(0,${neg ? '-1*' : ''}var(--_m${r}${c}))`).join(' ')})`;
  return [
    '--_m00:var(--gamut-m00,1)', '--_m01:var(--gamut-m01,0)', '--_m02:var(--gamut-m02,0)',
    '--_m10:var(--gamut-m10,0)', '--_m11:var(--gamut-m11,1)', '--_m12:var(--gamut-m12,0)',
    '--_m20:var(--gamut-m20,0)', '--_m21:var(--gamut-m21,0)', '--_m22:var(--gamut-m22,1)',
    ...[0, 1, 2].flatMap((r) => [`--_rp${r}:calc(${rowPos(r)})`, `--_rn${r}:calc(${rowNeg(r)})`]),
    ...[0, 1, 2].map((r) => `--_sy${r}:max(1,var(--_rp${r}),var(--_rn${r}))`),
    ...[0, 1, 2].map((r) => `--_sz${r}:max(2,var(--_rp${r}) + .5,4*var(--_rn${r}))`),
    '--_yd:color(srgb calc(1 - 1/var(--_sy0)) calc(1 - 1/var(--_sy1)) calc(1 - 1/var(--_sy2)))',
    '--_zd:color(srgb calc(1 - 1/var(--_sz0)) calc(1 - 1/var(--_sz1)) calc(1 - 1/var(--_sz2)))',
    `--_pr:${col(0, 0)}`, `--_pg:${col(1, 0)}`, `--_pb:${col(2, 0)}`,
    `--_nr:${col(0, 1)}`, `--_ng:${col(1, 1)}`, `--_nb:${col(2, 1)}`,
    '--_ty:srgb min(1,r/var(--_sy0)) min(1,g/var(--_sy1)) min(1,b/var(--_sy2))',
    '--_tza:srgb min(1,r/var(--_sz0)) min(1,g/var(--_sz1)) min(1,b/var(--_sz2))',
    '--_tzm:srgb min(1,4*r/var(--_sz0)) min(1,4*g/var(--_sz1)) min(1,4*b/var(--_sz2))',
    '--_tzd:srgb max(0,1 - var(--_sz0)/max(var(--_sz0),4*r)) max(0,1 - var(--_sz1)/max(var(--_sz1),4*g)) max(0,1 - var(--_sz2)/max(var(--_sz2),4*b))',
  ].join(';');
}

export function agxRootDecls() {
  const e = 'var(--_e)';
  return [
    '--_e:max(.1,var(--gamut-exposure,2.5))',
    `--_a1:calc(${e}/(.0857 + ${e}))`,
    `--_a2:calc(${e}/(.22 + ${e}))`,
    `--_a3:calc(${e}/(1.1395 + ${e}))`,
    `--_k1:${g3('min(.992,var(--_a1))')}`,
    `--_k2:${g3('min(.992,var(--_a2))')}`,
    `--_k3:${g3('min(.992,var(--_a3))')}`,
    `--_w1:${g3('min(1,.28*var(--_a1))')}`,
    `--_w2:${g3('min(1,.454*var(--_a2))')}`,
    `--_w3:${g3('min(1,.31*var(--_a3))')}`,
  ].join(';');
}

export function filmicRootDecls() {
  const e = 'var(--_e)', e4 = 'var(--_e4)';
  return [
    '--_e:max(.1,var(--gamut-exposure,1.5))',
    `--_e4:calc(${e}/4)`,
    `--_q1:calc(2.43*${e}*${e} + .59*${e})`,
    '--_dy:calc(var(--_q1) + .14)',
    `--_ny:calc(2.51*${e}*${e} + .03*${e})`,
    `--_pyc:${g3(`.03*${e}/var(--_ny)`)}`,
    `--_pys:${g3('min(1,var(--_ny)/var(--_dy))')}`,
    `--_pyd:${g3('max(0,1 - var(--_dy)/max(var(--_dy),var(--_ny)))')}`,
    `--_qy0:${g3('.14/var(--_dy)')}`,
    `--_qy1:${g3(`.59*${e}/var(--_q1)`)}`,
    `--_qz:calc(2.43*${e4}*${e4} + .59*${e4})`,
    '--_dz:calc(var(--_qz) + .14)',
    `--_qz0:${g3('.14/var(--_dz)')}`,
    `--_qz1:${g3(`.59*${e4}/var(--_qz)`)}`,
    `--_n4:calc(2.51*${e4} + .03)`,
    `--_nc:${g3('.03/var(--_n4)')}`,
    `--_my:max(1,1.52*${e4})`,
    `--_mz:max(1,6.08*${e4})`,
    `--_nyt:${g3(`min(1,(${e4}/var(--_my))*var(--_n4)/var(--_dz))`)}`,
    `--_nzt:${g3(`min(1,(4*${e4}/var(--_mz))*var(--_n4)/var(--_dz))`)}`,
    `--_myd:${g3('max(0,1 - 1/var(--_my))')}`,
    `--_mzd:${g3('max(0,1 - 1/var(--_mz))')}`,
  ].join(';');
}

// Zero-SVG pure-CSS live signed 3x3 cross-channel matrix + bias shader (M * rgb + b).
function matrixRules(pre) {
  const m = `${pre}matrix`;
  const rowScale = (r) => `max(1,max(0,var(--_m${r}0)) + max(0,var(--_m${r}1)) + max(0,var(--_m${r}2)) + max(0,var(--_b${r})),max(0,-1*var(--_m${r}0)) + max(0,-1*var(--_m${r}1)) + max(0,-1*var(--_m${r}2)) + max(0,-1*var(--_b${r})))`;
  const col = (c, neg) => `color(srgb ${[0, 1, 2].map((r) => `max(0,${neg ? '-1*' : ''}var(--_m${r}${c}))`).join(' ')})`;
  const rootDecls = [
    '--_m00:var(--gamut-m00,1)', '--_m01:var(--gamut-m01,0)', '--_m02:var(--gamut-m02,0)', '--_b0:var(--gamut-b0,0)',
    '--_m10:var(--gamut-m10,0)', '--_m11:var(--gamut-m11,1)', '--_m12:var(--gamut-m12,0)', '--_b1:var(--gamut-b1,0)',
    '--_m20:var(--gamut-m20,0)', '--_m21:var(--gamut-m21,0)', '--_m22:var(--gamut-m22,1)', '--_b2:var(--gamut-b2,0)',
    `--_s0:${rowScale(0)}`, `--_s1:${rowScale(1)}`, `--_s2:${rowScale(2)}`,
    '--_p0:color(srgb calc(max(0,var(--_b0))/var(--_s0)) calc(max(0,var(--_b1))/var(--_s1)) calc(max(0,var(--_b2))/var(--_s2)))',
    '--_n0:color(srgb calc(max(0,-1*var(--_b0))/var(--_s0)) calc(max(0,-1*var(--_b1))/var(--_s1)) calc(max(0,-1*var(--_b2))/var(--_s2)))',
    `--_pr:${col(0, 0)}`, `--_pg:${col(1, 0)}`, `--_pb:${col(2, 0)}`,
    `--_nr:${col(0, 1)}`, `--_ng:${col(1, 1)}`, `--_nb:${col(2, 1)}`,
    '--_tm:srgb min(1,r/(.59*var(--_s0))) min(1,g/(.59*var(--_s1))) min(1,b/(.59*var(--_s2)))',
    '--_td:srgb max(0,1 - .59*var(--_s0)/max(.59*var(--_s0),r)) max(0,1 - .59*var(--_s1)/max(.59*var(--_s1),g)) max(0,1 - .59*var(--_s2)/max(.59*var(--_s2),b))',
    '--_dd:color(srgb calc(1 - 1/var(--_s0)) calc(1 - 1/var(--_s1)) calc(1 - 1/var(--_s2)))',
  ];
  return [
    `${m}{${rootDecls.join(';')};`
      + `& .g-sr{background-image:${solid('#f00')},var(--gamut-img);background-blend-mode:multiply,normal;mix-blend-mode:saturation}`
      + `& .g-sb{background-image:${solid('#00f')},var(--gamut-img);background-blend-mode:multiply,normal;mix-blend-mode:saturation}`
      + `& .g-sg{background-image:${solid('#808080')},${solid('#0f0')},var(--gamut-img);background-blend-mode:saturation,multiply,normal}`
      + `& .g-wm{background:color(from var(--c) var(--_tm));mix-blend-mode:multiply}`
      + `& .g-wd{background:color(from var(--c) var(--_td));mix-blend-mode:color-dodge}`
      + `}`,
  ].join('\n');
}

export function cssMatrixMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const col = (ch, wtVar, add = '') => {
    const wt = `<i class="g-wm" style="--c:var(--_${wtVar})"></i><i class="g-wd" style="--c:var(--_${wtVar})"></i>`;
    if (videoHtml) {
      if (ch === 'g') return `<div class="g-iso ${add}">${videoHtml}<i class="g-mul" style="background:#0f0"></i><i class="g-sat" style="background:#808080"></i>${wt}</div>`;
      const mk = ch === 'r' ? '#f00' : '#00f';
      return `<div class="g-iso ${add}" style="background:#0f0"><div class="g-iso g-sat">${videoHtml}<i class="g-mul" style="background:${mk}"></i></div><i class="g-lgt" style="background:#969696"></i><i class="g-dif" style="background:#969696"></i><i class="g-ddg" style="background:#009600"></i><i class="g-sat" style="background:#808080"></i>${wt}</div>`;
    }
    if (ch === 'g') return `<div class="g-iso ${add}"><i class="g-sg"></i>${wt}</div>`;
    const src = ch === 'r' ? 'g-sr' : 'g-sb';
    return `<div class="g-iso ${add}" style="background:#0f0"><i class="${src}"></i><i class="g-lgt" style="background:#969696"></i><i class="g-dif" style="background:#969696"></i><i class="g-ddg" style="background:#009600"></i><i class="g-sat" style="background:#808080"></i>${wt}</div>`;
  };
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-matrix', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}><div class="g-iso">${col('r', 'pr')}${col('g', 'pg', 'g-add')}${col('b', 'pb', 'g-add')}<i class="g-add" style="background:var(--_p0)"></i><i class="g-dif" style="background:#fff"></i></div>${col('r', 'nr', 'g-add')}${col('g', 'ng', 'g-add')}${col('b', 'nb', 'g-add')}<i class="g-add" style="background:var(--_n0)"></i><i class="g-dif" style="background:#fff"></i><i class="g-ddg" style="background:var(--_dd)"></i></div>`;
}

// 9. Zero-SVG Linear-Light Live Signed 3x3 Matrix Shader (.gamut-css-linear-matrix)
function linearMatrixRules(pre) {
  const lm = `${pre}linear-matrix`;
  const [e1i, e1m] = stackPair(E1_HORNER);
  const [e4i, e4m] = stackPair(E4_HORNER);
  const srcRules = [];
  for (const [tag, iv, mv] of [['1', 'var(--_e1)', 'var(--_m1)'], ['4', 'var(--_e4)', 'var(--_m4)'], ['b', 'var(--_eb)', 'var(--_mb)']]) {
    for (const ch of ['r', 'g', 'b']) {
      srcRules.push(`& .gl-s${tag}${ch}{background-image:${solid(MASK_HEX[ch])},${iv};background-blend-mode:multiply,${mv}}`);
    }
  }
  return [
    `${lm}{${linearMatrixRootDecls()}}`,
    `${lm}{--_e1:${e1i};--_m1:${e1m};--_e4:${e4i};--_m4:${e4m};--_eb:${solid('#404040')},${solid('#404040')},var(--_e1);--_mb:difference,lighten,var(--_m1);`
      + `${srcRules.join('')}`
      + `& .g-wy{background:color(from var(--c) var(--_ty));mix-blend-mode:multiply}`
      + `& .g-wza{background:color(from var(--c) var(--_tza));mix-blend-mode:multiply}`
      + `& .g-wzm{background:color(from var(--c) var(--_tzm));mix-blend-mode:multiply}`
      + `& .g-wzd{background:color(from var(--c) var(--_tzd));mix-blend-mode:color-dodge}`
      + `}`,
    `${pre}daltonize-protan{--gamut-m00:1;--gamut-m01:0;--gamut-m02:0;--gamut-m10:.4789;--gamut-m11:.4769;--gamut-m12:.0442;--gamut-m20:.5973;--gamut-m21:-.6887;--gamut-m22:1.0914}`,
    `${pre}daltonize-deutan{--gamut-m00:1.4429;--gamut-m01:-.6024;--gamut-m02:.1596;--gamut-m10:0;--gamut-m11:1;--gamut-m12:0;--gamut-m20:.2511;--gamut-m21:-.3037;--gamut-m22:1.0526}`,
    `${pre}daltonize-tritan{--gamut-m00:.8212;--gamut-m01:.0537;--gamut-m02:.1252;--gamut-m10:.0549;--gamut-m11:1.0484;--gamut-m12:-.1033;--gamut-m20:0;--gamut-m21:0;--gamut-m22:1}`,
  ].join('\n');
}

export function cssLinearMatrixMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const vSrc = (tag, ch, satCls = '') => {
    const mk = `<i class="g-mul" style="background:${MASK_HEX[ch]}"></i>`;
    const vidMul = videoHtml.replace(/^<video\b/, '<video class="g-mul"');
    if (tag === '1') return `<div class="g-iso ${satCls}">${videoHtml}<i class="g-scr" style="background:#aeaeae"></i>${vidMul}<i class="g-scr" style="background:#040404"></i>${vidMul}${mk}</div>`;
    if (tag === '4') return `<div class="g-iso ${satCls}">${videoHtml}<i class="g-scr" style="background:#909090"></i>${vidMul}<i class="g-scr" style="background:#0d0d0d"></i><i class="g-ddg" style="background:#878787"></i>${vidMul}<i class="g-ddg" style="background:#787878"></i>${mk}</div>`;
    return `<div class="g-iso ${satCls}">${videoHtml}<i class="g-scr" style="background:#aeaeae"></i>${vidMul}<i class="g-scr" style="background:#040404"></i>${vidMul}<i class="g-lgt" style="background:#404040"></i><i class="g-dif" style="background:#404040"></i>${mk}</div>`;
  };
  const chSrc = (tag, ch, satCls = '') => (videoHtml ? vSrc(tag, ch, satCls) : `<i class="gl-s${tag}${ch} ${satCls}"></i>`);
  const bcast = (tag, ch) => {
    const rPart = ch === 'r' ? chSrc(tag, ch) : `<div class="g-iso" style="background:#f00">${chSrc(tag, ch, 'g-sat')}<i class="g-lgt" style="background:#4d4d4d"></i><i class="g-dif" style="background:#4d4d4d"></i><i class="g-ddg" style="background:#4d0000"></i></div>`;
    const gPart = ch === 'g' ? chSrc(tag, ch, 'g-add') : `<div class="g-iso g-add" style="background:#0f0">${chSrc(tag, ch, 'g-sat')}<i class="g-lgt" style="background:#969696"></i><i class="g-dif" style="background:#969696"></i><i class="g-ddg" style="background:#009600"></i></div>`;
    const bPart = ch === 'b' ? chSrc(tag, ch, 'g-add') : `<div class="g-iso g-add" style="background:#00f">${chSrc(tag, ch, 'g-sat')}<i class="g-lgt" style="background:#1c1c1c"></i><i class="g-dif" style="background:#1c1c1c"></i><i class="g-ddg" style="background:#00001c"></i></div>`;
    return `${rPart}${gPart}${bPart}`;
  };
  const colY = (ch, v, add = '') => `<div class="g-iso ${add}">${bcast('1', ch)}<i class="g-wy" style="--c:var(--_${v})"></i></div>`;
  const colZA = (ch, v, add = '') => `<div class="g-iso ${add}">${bcast('4', ch)}<i class="g-wza" style="--c:var(--_${v})"></i></div>`;
  const colZB = (ch, v, add = '') => `<div class="g-iso ${add}">${bcast('b', ch)}<i class="g-wzm" style="--c:var(--_${v})"></i><i class="g-wzd" style="--c:var(--_${v})"></i></div>`;
  const Y = (extra = '') => `<div class="g-iso ${extra}">`
    + `<div class="g-iso">${colY('r', 'pr')}${colY('g', 'pg', 'g-add')}${colY('b', 'pb', 'g-add')}<i class="g-dif" style="background:#fff"></i></div>`
    + `${colY('r', 'nr', 'g-add')}${colY('g', 'ng', 'g-add')}${colY('b', 'nb', 'g-add')}<i class="g-dif" style="background:#fff"></i>`
    + `<i class="g-ddg" style="background:var(--_yd)"></i></div>`;
  const Z = (extra = '') => `<div class="g-iso ${extra}">`
    + `<div class="g-iso"><div class="g-iso">${colZA('r', 'pr')}${colZA('g', 'pg', 'g-add')}${colZA('b', 'pb', 'g-add')}`
    + `${colZB('r', 'pr', 'g-add')}${colZB('g', 'pg', 'g-add')}${colZB('b', 'pb', 'g-add')}<i class="g-dif" style="background:#fff"></i></div>`
    + `${colZA('r', 'nr', 'g-add')}${colZA('g', 'ng', 'g-add')}${colZA('b', 'nb', 'g-add')}`
    + `${colZB('r', 'nr', 'g-add')}${colZB('g', 'ng', 'g-add')}${colZB('b', 'nb', 'g-add')}<i class="g-dif" style="background:#fff"></i>`
    + `<i class="g-ddg" style="background:var(--_zd)"></i></div>`
    + `<div class="g-iso g-lgt">${Y()}<i class="g-lgt" style="background:#404040"></i><i class="g-dif" style="background:#404040"></i><i class="g-ddg" style="background:#fefefe"></i></div></div>`;
  const padeZ = `<div class="g-iso g-add">${Z()}<div class="g-iso g-ddg">${Z()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#ededed"></i></div><i class="g-mul" style="background:#373737"></i></div>`;
  const padeY = `<div class="g-iso g-add">${Y()}<div class="g-iso g-ddg">${Y()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#a4a4a4"></i></div><i class="g-mul" style="background:#888"></i></div>`;
  const linY = `<div class="g-iso">${Y()}<i class="g-mul" style="background:#404040"></i></div>`;
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-linear-matrix', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}>${linY}${padeZ}${padeY}</div>`;
}

// 10. Zero-SVG Full 3D Blender 4.0 AgX Shader (.gamut-css-agx)
function agxRules(pre) {
  const ax = `${pre}agx`;
  const [e1i, e1m] = stackPair(E1_AGX);
  const [e4i, e4m] = stackPair(E4_AGX);
  const dot = (cls, gHex, chHex, baseI = 'var(--_e1)', baseM = 'var(--_m1)', m = 'multiply') =>
    `& .${cls}{background-image:${solid(gHex)},${solid('#808080')},${solid(chHex)},${baseI};background-blend-mode:${m},saturation,multiply,${baseM}}`;
  return [
    `${ax}{${agxRootDecls()}}`,
    `${ax}{--_e1:${e1i};--_m1:${e1m};--_e4:${e4i};--_m4:${e4m};--_eb:${solid('#404040')},${solid('#404040')},var(--_e1);--_mb:difference,lighten,var(--_m1);`
      + `& .ga-e1{background-image:${solid('#ccc')},var(--_e1);background-blend-mode:multiply,var(--_m1)}`
      + `& .ga-e4{background-image:${solid('#ccc')},var(--_e4);background-blend-mode:multiply,var(--_m4)}`
      + `& .ga-b32{background-image:${solid('#afafaf')},var(--_eb);background-blend-mode:color-dodge,var(--_mb)}`
      + dot('ga-d1r', '#242424', '#f00')
      + dot('ga-d1g', '#232323', '#0f0')
      + dot('ga-d1b', '#b8b8b8', '#00f')
      + dot('ga-d4r', '#909090', '#f00')
      + dot('ga-d4g', '#888', '#0f0')
      + dot('ga-d4b', '#b8b8b8', '#00f', 'var(--_e4)', 'var(--_m4)')
      + dot('ga-d4bb', '#a5a5a5', '#00f', 'var(--_eb)', 'var(--_mb)', 'color-dodge')
      + `}`,
  ].join('\n');
}

export function cssAgxMarkup({ id = '', style = '', className = '' } = {}) {
  const U = () => `<div class="g-iso"><i class="ga-e1"></i><i class="ga-d1r g-add"></i><i class="ga-d1g g-add"></i><i class="ga-d1b g-add"></i></div>`;
  const Z = () => `<div class="g-iso"><i class="ga-e4"></i><i class="ga-b32 g-add"></i><i class="ga-d4r g-add"></i><i class="ga-d4g g-add"></i><i class="ga-d4b g-add"></i><i class="ga-d4bb g-add"></i></div>`;
  const pade = (srcFn, kVar, wVar, add = '') =>
    `<div class="g-iso ${add}">${srcFn()}<div class="g-iso g-ddg">${srcFn()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:var(--_${kVar})"></i></div><i class="g-mul" style="background:var(--_${wVar})"></i></div>`;
  const sig = () => `<div class="g-iso">${pade(Z, 'k1', 'w1')}${pade(U, 'k2', 'w2', 'g-add')}${pade(U, 'k3', 'w3', 'g-add')}</div>`;
  const outDotR = `<div class="g-iso g-add">${sig()}<i class="g-mul" style="background:#f00"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#242424"></i></div>`;
  const outDotG = `<div class="g-iso g-add">${sig()}<i class="g-mul" style="background:#0f0"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#222"></i></div>`;
  const outDotB = `<div class="g-iso g-add">${sig()}<i class="g-mul" style="background:#00f"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#b8b8b8"></i></div>`;
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-agx', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}><div class="g-iso">${sig()}<i class="g-dif" style="background:#fff"></i></div>${outDotR}${outDotG}${outDotB}<i class="g-dif" style="background:#fff"></i><i class="g-ddg" style="background:#333"></i></div>`;
}

// 11. Zero-SVG Live-Exposure Exact ACES Narkowicz Filmic Shader (.gamut-css-filmic)
function filmicRules(pre) {
  const fm = `${pre}filmic`;
  const [e1i, e1m] = stackPair(E1_HORNER);
  const [e4i, e4m] = stackPair(E4_ACES);
  return [
    `${fm}{${filmicRootDecls()}}`,
    `${fm}{--_e1:${e1i};--_m1:${e1m};--_mk:${solid('#fefefe')},${solid('#404040')},${solid('#404040')},var(--_e1);--_mm:color-dodge,difference,lighten,var(--_m1);`
      + `& .gf-l1{background-image:var(--_e1);background-blend-mode:var(--_m1)}`
      + `& .gf-l4{background-image:${e4i};background-blend-mode:${e4m}}`
      + `& .gf-mask{background-image:var(--_mk);background-blend-mode:var(--_mm)}`
      + `& .gf-imask{background-image:${solid('#fff')},var(--_mk);background-blend-mode:difference,var(--_mm)}`
      + `}`,
  ].join('\n');
}

export function cssFilmicMarkup({ id = '', style = '', className = '' } = {}) {
  const yHi = () => `<div class="g-iso">`
    + `<div class="g-iso"><i class="gf-l1"></i><i class="g-scr" style="background:var(--_pyc)"></i><i class="gf-l1 g-mul"></i><i class="g-mul" style="background:var(--_pys)"></i></div>`
    + `<div class="g-iso g-ddg"><i class="gf-l1"></i><i class="g-scr" style="background:var(--_qy1)"></i><i class="gf-l1 g-mul"></i><i class="g-scr" style="background:var(--_qy0)"></i><i class="g-dif" style="background:#fff"></i></div>`
    + `<i class="g-ddg" style="background:var(--_pyd)"></i></div>`;
  const bandLo = (ntVar, mdVar) => `<div class="g-iso">`
    + `<div class="g-iso"><i class="gf-l4"></i><i class="g-scr" style="background:var(--_nc)"></i><i class="g-mul" style="background:var(--_${ntVar})"></i></div>`
    + `<div class="g-iso g-ddg"><i class="gf-l4"></i><i class="g-scr" style="background:var(--_qz1)"></i><i class="gf-l4 g-mul"></i><i class="g-scr" style="background:var(--_qz0)"></i><i class="g-dif" style="background:#fff"></i></div>`
    + `<i class="gf-l4 g-mul"></i><i class="g-ddg" style="background:var(--_${mdVar})"></i></div>`;
  const Y = () => `<div class="g-iso"><div class="g-iso">${bandLo('nyt', 'myd')}<i class="gf-imask g-mul"></i></div><div class="g-iso g-add">${yHi()}<i class="gf-mask g-mul"></i></div></div>`;
  const Z = () => `<div class="g-iso"><div class="g-iso">${bandLo('nzt', 'mzd')}<i class="gf-imask g-mul"></i></div><div class="g-iso g-add">${yHi()}<i class="g-ddg" style="background:#bfbfbf"></i><i class="gf-mask g-mul"></i></div></div>`;
  const linY = `<div class="g-iso">${Y()}<i class="g-mul" style="background:#404040"></i></div>`;
  const padeZ = `<div class="g-iso g-add">${Z()}<div class="g-iso g-ddg">${Z()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#ededed"></i></div><i class="g-mul" style="background:#373737"></i></div>`;
  const padeY = `<div class="g-iso g-add">${Y()}<div class="g-iso g-ddg">${Y()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#a4a4a4"></i></div><i class="g-mul" style="background:#888"></i></div>`;
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-filmic', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}>${linY}${padeZ}${padeY}</div>`;
}

// 12. Zero-SVG Live Per-Pixel Exposure Clipping & Shadow Crush Monitor (.gamut-css-zebra)
function zebraRules(pre) {
  const zb = `${pre}zebra`;
  const [hiI, hiM] = stackPair([
    IMG_BASE, [solid('var(--_hc)'), 'lighten'], [solid('var(--_hc)'), 'difference'],
    [solid('#fefefe'), 'color-dodge'], [solid('#808080'), 'saturation'], [solid('#fefefe'), 'color-dodge'],
  ]);
  const [loI, loM] = stackPair([
    IMG_BASE, [solid('#fff'), 'difference'], [solid('var(--_lc)'), 'lighten'], [solid('var(--_lc)'), 'difference'],
    [solid('#fefefe'), 'color-dodge'], [solid('#fff'), 'difference'], [solid('#808080'), 'saturation'],
    [solid('#fefefe'), 'color-dodge'], [solid('#fff'), 'difference'],
  ]);
  return [
    `${zb}{--_hc:${g3('clamp(.02,var(--gamut-clip-hi,.94),.996)')};--_lc:${g3('1 - clamp(.004,var(--gamut-clip-lo,.04),.98)')};--_hi:${hiI};--_hm:${hiM};--_li:${loI};--_lm:${loM};`
      + `& .gz-img{background-image:var(--gamut-img)}`
      + `& .gz-nhi{background-image:${solid('#fff')},var(--_hi);background-blend-mode:difference,var(--_hm);mix-blend-mode:multiply}`
      + `& .gz-nlo{background-image:${solid('#fff')},var(--_li);background-blend-mode:difference,var(--_lm);mix-blend-mode:multiply}`
      + `& .gz-hi{background-image:${solid('var(--gamut-clip-hi-color,#ff1e3c)')},var(--_hi);background-blend-mode:multiply,var(--_hm);mix-blend-mode:plus-lighter}`
      + `& .gz-lo{background-image:${solid('var(--gamut-clip-lo-color,#0077ff)')},var(--_li);background-blend-mode:multiply,var(--_lm);mix-blend-mode:plus-lighter}`
      + `}`,
  ].join('\n');
}

export function cssZebraMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-zebra', className].filter(Boolean).join(' ');
  if (videoHtml) {
    const hiM = `<div class="g-iso">${videoHtml}<i class="g-lgt" style="background:var(--_hc)"></i><i class="g-dif" style="background:var(--_hc)"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-sat" style="background:#808080"></i><i class="g-ddg" style="background:#fefefe"></i></div>`;
    const loM = `<div class="g-iso">${videoHtml}<i class="g-dif" style="background:#fff"></i><i class="g-lgt" style="background:var(--_lc)"></i><i class="g-dif" style="background:var(--_lc)"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-dif" style="background:#fff"></i><i class="g-sat" style="background:#808080"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-dif" style="background:#fff"></i></div>`;
    return `<div${idAttr} class="${cls}"${stAttr}><div class="g-iso">${videoHtml}<div class="g-iso g-mul">${hiM}<i class="g-dif" style="background:#fff"></i></div><div class="g-iso g-mul">${loM}<i class="g-dif" style="background:#fff"></i></div></div><div class="g-iso g-add">${hiM}<i class="g-mul" style="background:var(--gamut-clip-hi-color,#ff1e3c)"></i></div><div class="g-iso g-add">${loM}<i class="g-mul" style="background:var(--gamut-clip-lo-color,#0077ff)"></i></div></div>`;
  }
  return `<div${idAttr} class="${cls}"${stAttr}><div class="g-iso"><i class="gz-img"></i><i class="gz-nhi"></i><i class="gz-nlo"></i></div><i class="gz-hi"></i><i class="gz-lo"></i></div>`;
}

// 13. Zero-SVG Live ASC CDL 1.2 Grader (.gamut-css-cdl)
function cdlRules(pre) {
  const cd = `${pre}cdl`;
  const p = 'var(--_p)', p12 = 'var(--_p2)', lo = 'var(--_lo)', i2 = 'var(--_i2)';
  const rootDecls = [
    '--_sl:max(.001,var(--gamut-slope,1))',
    '--_of:clamp(-1,var(--gamut-offset,0),1)',
    '--_p:clamp(.55,var(--gamut-power,1),2.35)',
    `--_sb:${g3('clamp(0,-1*var(--_of)/var(--_sl),1)')}`,
    `--_ml:${g3('min(1,var(--_sl))')}`,
    `--_dg:${g3('max(0,1 - 1/max(1,var(--_sl)))')}`,
    `--_ip:${g3('1 - clamp(0,var(--_of),1)')}`,
    `--_lo:clamp(0,(1 - ${p})*1000,1)`,
    `--_i2:clamp(0,(${p} - 2)*1000,1)`,
    `--_p2:clamp(1.0001,${p},2)`,
    `--_y1:calc(pow(.05,${p}) - .05)`,
    `--_y2:calc(pow(.35,${p}) - .35)`,
    `--_w1n:calc(clamp(0,2.29805*var(--_y1) - .77809*var(--_y2),1)*${lo})`,
    `--_w2n:calc(clamp(0,-4.80737*var(--_y1) + 5.06764*var(--_y2),1)*${lo})`,
    `--_w0:${g3(`max(0,1 - var(--_w1n) - var(--_w2n))*${lo}`)}`,
    `--_w1:${g3('var(--_w1n)')}`,
    `--_w2:${g3('var(--_w2n)')}`,
    `--_q2:pow(2,-1*${p12})`,
    `--_kl0:clamp(0,(1.5 - .5*${p12} - 2*var(--_q2))/(.5 - var(--_q2)),.9)`,
    `--_p5:pow(.5,${p})`,
    `--_khn:calc(clamp(0,(1 - 4*var(--_p5))/max(.0001,1 - 2*var(--_p5)),.8)*${i2})`,
    `--_a:${g3(`clamp(0,2 - ${p12} - var(--_kl0),1)*(1 - ${i2})`)}`,
    `--_kl:${g3(`var(--_kl0)*(1 - ${i2})`)}`,
    `--_kh:${g3('var(--_khn)')}`,
    `--_hw:${g3(`(1 - var(--_khn))*(1 - ${lo})`)}`,
  ];
  return [
    `${cd}{${rootDecls.join(';')};& .gc-u{background-image:${AFFINE_IMGS};background-blend-mode:${AFFINE_MODES}}}`,
  ].join('\n');
}

export function cssCdlMarkup({ id = '', style = '', className = '' } = {}) {
  const lin = `<div class="g-iso"><i class="gc-u"></i><i class="g-mul" style="background:var(--_w0)"></i></div>`;
  const p1 = `<div class="g-iso g-add"><i class="gc-u"></i><div class="g-iso g-ddg"><i class="gc-u"></i><i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#f9f9f9"></i></div><i class="g-mul" style="background:var(--_w1)"></i></div>`;
  const p2 = `<div class="g-iso g-add"><i class="gc-u"></i><div class="g-iso g-ddg"><i class="gc-u"></i><i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#b2b2b2"></i></div><i class="g-mul" style="background:var(--_w2)"></i></div>`;
  const hi = `<div class="g-iso g-add"><div class="g-iso"><i class="gc-u"></i><i class="g-scr" style="background:var(--_a)"></i><i class="gc-u g-mul"></i><i class="g-mul" style="background:var(--_hw)"></i></div><div class="g-iso g-ddg"><div class="g-iso"><i class="gc-u"></i><i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:var(--_kl)"></i></div><div class="g-iso g-add"><i class="gc-u"></i><i class="g-mul" style="background:var(--_kh)"></i></div></div></div>`;
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-cdl', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}>${lin}${p1}${p2}${hi}</div>`;
}

// 14. Zero-SVG Live Spatial Unsharp Mask & Local Contrast (.gamut-css-unsharp)
function unsharpRules(pre) {
  const us = `${pre}unsharp`;
  return [
    `${us}{overflow:hidden;--_a:max(0,var(--gamut-amount,1));--_m:${g3('min(1,var(--_a))')};--_d:${g3('max(0,1 - 1/max(1,var(--_a)))')};`
      + `& .gu-img{background-image:var(--gamut-img)}`
      + `& .gu-blur{filter:blur(var(--gamut-radius,2px))}`
      + `}`,
  ].join('\n');
}

export function cssUnsharpMarkup({ id = '', style = '', className = '', videoHtml = '' } = {}) {
  const sharp = (extra = '') => (videoHtml ? (extra ? `<div class="g-iso ${extra}">${videoHtml}</div>` : videoHtml) : `<i class="gu-img ${extra}"></i>`);
  const blurred = (extra = '') => (videoHtml ? `<div class="g-iso gu-blur ${extra}">${videoHtml}</div>` : `<i class="gu-img gu-blur ${extra}"></i>`);
  const dPos = `<div class="g-iso g-add"><div class="g-iso">${sharp()}<i class="g-dif" style="background:#fff"></i></div>${blurred('g-add')}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:var(--_m)"></i><i class="g-ddg" style="background:var(--_d)"></i></div>`;
  const dNeg = `<div class="g-iso g-add"><div class="g-iso">${blurred()}<i class="g-dif" style="background:#fff"></i></div>${sharp('g-add')}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:var(--_m)"></i><i class="g-ddg" style="background:var(--_d)"></i></div>`;
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = ['gamut-css-unsharp', className].filter(Boolean).join(' ');
  return `<div${idAttr} class="${cls}"${stAttr}><div class="g-iso">${sharp()}${dPos}<i class="g-dif" style="background:#fff"></i></div>${dNeg}<i class="g-dif" style="background:#fff"></i></div>`;
}

// 15. Wide-Gamut Linear-Light Soft-Proofer, Out-of-sRGB Gamut-Excess Visualizer & Firefox-Safe Linear Gamma Curve
function wideGamutShaderRules(pre) {
  const c = 'var(--gamut-in,color(display-p3 1 0 0))';
  const c0 = 'var(--gamut-c0,color(srgb-linear .5 .5 .5))';
  const c1 = 'var(--gamut-c1,color(display-p3 1 0 0))';
  const cl = (v) => `color(from ${v} srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1))`;
  const grad = (a) => `linear-gradient(to right in srgb-linear,${a} 0%,color(srgb-linear .5 .5 .5) 100%)`;
  return [
    `${pre}softproof,${pre}oog-diff{background-size:20000% 100%;background-position:50% 0}`,
    `${pre}softproof{background-image:${grad(c)}}`,
    `${pre}oog-diff{background-image:${grad(c)},${grad(cl(c))};background-blend-mode:difference,normal}`,
    `${pre}oog-strip{background-image:linear-gradient(to right in srgb-linear,${c0} 0%,${c1} 100%),linear-gradient(to right in srgb-linear,${cl(c0)} 0%,${cl(c1)} 100%);background-blend-mode:difference,normal}`,
    `${pre}linear-gamma{background-image:linear-gradient(to right in srgb,var(--gamut-lo,#000),calc(pow(.5,2.2/var(--gamut-gamma,.5))*100%),var(--gamut-hi,#f00))}`,
  ].join('\n');
}

export function cssShadersCss({ classPrefix = 'gamut-', layer = 'gamutant' } = {}) {
  const pre = `.${classPrefix}css-`;
  const rules = [
    affineRules(pre),
    ...SIMPLE_SHADERS.map((s) => emitSimple(pre, s)),
    reinhardRules(pre),
    sharedMultiLayerRules(pre),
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
