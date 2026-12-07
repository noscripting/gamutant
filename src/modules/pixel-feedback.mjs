// Zero-frame GPU pixel-to-token feedback compiler (0 frames, 0 animations, 0 JS, 0 PNGs).
// Compiles a single 67-primitive 0-diamond SVG GPU statistics filter (separable <feConvolveMatrix> mean,
// 1-primitive <feMorphology dilate> on (Y, 1-Y, Y) for global min/max luma & dynamic range,
// and 1-primitive 3-threshold <feComponentTransfer> + separable mean for 3-bin luminance CDF)
// chained into an 8-stage Mask-First barrel-shifter DAC (exact 2^(8-bit) discrete tables, tight 2^bit
// mask subregions, 258px float width avoiding WebKit 26.4 right-edge clipping at V=255) and nested
// position:fixed anchor-size() joiners hoisting live CSS custom properties (and WCAG 2.1 ink + OKLCH
// range-modulated accent tokens) in 0 frames.

const ALL_STATS = ['r', 'g', 'b', 'minY', 'maxY', 'cdf64', 'cdf128', 'cdf192'];
const STAT_SUFFIX = {
  r: 'r',
  g: 'g',
  b: 'b',
  minY: 'min-y',
  maxY: 'max-y',
  cdf64: 'cdf64',
  cdf128: 'cdf128',
  cdf192: 'cdf192',
};

// Minimal cross-engine SVG data-URI escaping for single-quoted CSS url('data:image/svg+xml,...'):
// encodes only URL/CSS/markup delimiters (# % ' < > ? \ CR LF) and non-ASCII, keeping spaces and
// double-quoted SVG attributes unencoded (~2.5x smaller than encodeURIComponent).
const cssSvgUrl = (svg) => `url('data:image/svg+xml,${svg.replace(/[%#'<>?\\\r\n]|[^\x20-\x7e]/gu, (c) => (
  c.charCodeAt(0) < 128 ? `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}` : encodeURIComponent(c)
))}')`;

// Exact power-of-2 discrete step LUT: for n = 256 / step dividing 256, k = min(n-1, floor(V*n/255))
// equals floor(V / step) for all 256 bytes V in 0..255 across int, f64, and f32 (Metal/CoreImage).
function discreteStepTable(t, inv = false) {
  const ti = Math.ceil(t);
  if (ti <= 0) return '1';
  if (ti >= 256) return '0';
  let step = 256;
  while (step > 1 && ti % step !== 0) step >>= 1;
  const n = 256 / step;
  return Array.from({ length: n }, (_, k) => (inv ? (255 - k * step >= ti ? '1' : '0') : (k * step >= ti ? '1' : '0'))).join(' ');
}
const stepTable = (t) => discreteStepTable(t, false);
const invStepTable = (t) => discreteStepTable(t, true);

function defaultScene(size, floatBaseWidth, floatBaseHeight) {
  const half = size >> 1;
  const q = Math.max(1, size >> 2);
  const svgStyle = [
    `:root{--sx:calc((100vw - ${floatBaseWidth}px)/1px);--sy:calc((100vh - ${floatBaseHeight}px)/1px);}`,
    '#bg{flood-color:rgb(calc(16 + 216*var(--sx) - 16*var(--sy) - 208*var(--sx)*var(--sy)),calc(28 + 176*var(--sx) + 204*var(--sy) - 400*var(--sx)*var(--sy)),calc(64 + 96*var(--sx) + 72*var(--sy) - 224*var(--sx)*var(--sy)));}',
    '#r1{flood-color:rgb(calc(24 + 224*var(--sx) + 208*var(--sy) - 444*var(--sx)*var(--sy)),calc(48 + 180*var(--sx) - 24*var(--sy) - 192*var(--sx)*var(--sy)),calc(96 + 96*var(--sx) + 104*var(--sy) - 284*var(--sx)*var(--sy)));}',
    '#r2{flood-color:rgb(calc(12 + 196*var(--sx) + 4*var(--sy) + 36*var(--sx)*var(--sy)),calc(20 + 148*var(--sx) + 232*var(--sy) - 152*var(--sx)*var(--sy)),calc(48 + 64*var(--sx) + 136*var(--sy)));}',
    '#r3{flood-color:rgb(calc(56 + 120*var(--sx) + 192*var(--sy) - 352*var(--sx)*var(--sy)),calc(84 + 48*var(--sx) - 44*var(--sy) - 72*var(--sx)*var(--sy)),calc(152 - 64*var(--sx) + 16*var(--sy) - 88*var(--sx)*var(--sy)));}',
  ].join('');
  const source = [
    `<feFlood id="bg" x="0" y="0" width="${size}" height="${size}" result="s0"/>`,
    `<feFlood id="r1" x="${half}" y="0" width="${half}" height="${half}" result="s1"/>`,
    `<feFlood id="r2" x="${half}" y="${half}" width="${half}" height="${half}" result="s2"/>`,
    `<feFlood id="r3" x="0" y="${size - q}" width="${half}" height="${q}" result="s3"/>`,
    `<feMerge x="0" y="0" width="${size}" height="${size}" result="scene"><feMergeNode in="s0"/><feMergeNode in="s1"/><feMergeNode in="s2"/><feMergeNode in="s3"/></feMerge>`,
  ].join('');
  return { source, svgStyle };
}

export function evalPixelFeedbackJs(rgba, width, height, { thresholds = [64, 128, 192] } = {}) {
  const n = width * height;
  let sr = 0, sg = 0, sb = 0;
  let minY = 255, maxY = 0;
  let c0 = 0, c1 = 0, c2 = 0;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    sr += r; sg += g; sb += b;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (y >= thresholds[0]) c0++;
    if (y >= thresholds[1]) c1++;
    if (y >= thresholds[2]) c2++;
  }
  const r = Math.round(sr / n), g = Math.round(sg / n), b = Math.round(sb / n);
  const toLin = (u) => { const s = u / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const lum = 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  const inkIsWhite = lum < 0.1791287847;
  const wcagRatio = inkIsWhite ? 1.05 / (lum + 0.05) : (lum + 0.05) / 0.05;
  return {
    r, g, b,
    minY: Math.round(minY),
    maxY: Math.round(maxY),
    range: Math.round(maxY) - Math.round(minY),
    cdf64: Math.round((c0 / n) * 255),
    cdf128: Math.round((c1 / n) * 255),
    cdf192: Math.round((c2 / n) * 255),
    inkIsWhite,
    wcagRatio,
  };
}

// 8-stage Mask-First binary barrel-shifter DAC (40 prims, 256 x H, exact 0-LSB alpha -> x = V + 1).
// Each bit b uses an exact 2^(8-b)-entry discrete table (510 entries total vs 2,048) and tight width 2^b
// (255 mask px/row vs 1,024); bit 0 offsets m0 directly (-1 prim) and bit 7 merges d0/c7/b7 in one <feMerge> (-1 prim).
function buildBarrelMaskFirst8(srcId, H) {
  const prims = [];
  for (let bit = 0; bit < 8; bit++) {
    const S = 1 << bit;
    const n = 1 << (8 - bit);
    const tbl = Array.from({ length: n }, (_, k) => (k & 1)).join(' ');
    prims.push(`<feComponentTransfer in="${srcId}" x="0" y="0" width="${S}" height="${H}" result="m${bit}"><feFuncA type="discrete" tableValues="${tbl}"/></feComponentTransfer>`);
  }
  prims.push(`<feFlood x="0" y="0" width="1" height="${H}" flood-color="#fff" result="d0"/>`);
  for (let bit = 0; bit < 8; bit++) {
    const S = 1 << bit;
    const W = S * 2;
    const mask = `m${bit}`;
    if (bit === 0) {
      prims.push(`<feOffset in="${mask}" dx="1" dy="0" x="1" y="0" width="1" height="${H}" result="b0"/>`);
    } else {
      prims.push(`<feComposite in="d${bit}" in2="${mask}" operator="in" x="0" y="0" width="${S}" height="${H}" result="a${bit}"/>`);
      prims.push(`<feOffset in="a${bit}" dx="${S}" dy="0" x="${S}" y="0" width="${S}" height="${H}" result="b${bit}"/>`);
    }
    prims.push(`<feComposite in="d${bit}" in2="${mask}" operator="out" x="0" y="0" width="${S}" height="${H}" result="c${bit}"/>`);
    if (bit === 7) {
      prims.push(`<feMerge x="0" y="0" width="${W}" height="${H}"><feMergeNode in="d0"/><feMergeNode in="c7"/><feMergeNode in="b7"/></feMerge>`);
    } else {
      prims.push(`<feComposite in="b${bit}" in2="c${bit}" operator="over" x="0" y="0" width="${W}" height="${H}" result="d${bit + 1}"/>`);
    }
  }
  return prims.join('');
}

export function compilePixelFeedback({
  id = 'gamut-pixel-feedback',
  size = 16,
  source = null,
  svgStyle = '',
  stats = ['r', 'g', 'b', 'minY', 'maxY', 'cdf64', 'cdf128', 'cdf192'],
  prefix = '--gamut-img-',
  emitTokens = true,
  thresholds = [64, 128, 192],
  floatBaseWidth = 258,
  floatBaseHeight = 16,
} = {}) {
  if (!Number.isInteger(size) || size < 2 || size > 64 || size % 2 !== 0) {
    throw new Error(`compilePixelFeedback: size must be an even integer in 2..64 (got ${size})`);
  }
  const chosen = [...new Set(stats)];
  if (!chosen.length || chosen.some((s) => !ALL_STATS.includes(s))) {
    throw new Error(`compilePixelFeedback: invalid stats (${chosen.join(', ')})`);
  }
  const def = source ? { source, svgStyle } : defaultScene(size, floatBaseWidth, floatBaseHeight);
  const needRgb = chosen.some((s) => s === 'r' || s === 'g' || s === 'b');
  const needExtrema = chosen.some((s) => s === 'minY' || s === 'maxY');
  const needCdf = chosen.some((s) => s === 'cdf64' || s === 'cdf128' || s === 'cdf192');
  const kernelOnes = Array(size).fill('1').join(' ');
  const half = size >> 1;
  const B = `x="0" y="0" width="${size}" height="${size}"`;

  const prims = [def.source];
  // 1. 0-diamond separable RGB mean (2 prims)
  if (needRgb) {
    prims.push(
      `<feConvolveMatrix in="scene" order="${size} 1" kernelMatrix="${kernelOnes}" divisor="${size}" targetX="0" targetY="0" edgeMode="duplicate" preserveAlpha="true" ${B} result="mh"/>`,
      `<feConvolveMatrix in="mh" order="1 ${size}" kernelMatrix="${kernelOnes}" divisor="${size}" targetX="0" targetY="0" edgeMode="duplicate" preserveAlpha="true" ${B} result="mr"/>`,
    );
  }
  // 2. Shared luma pack (R=Y, G=1-Y, B=Y) for extrema and/or CDF (1 prim)
  if (needExtrema || needCdf) {
    prims.push(
      `<feColorMatrix in="scene" ${B} values="0.2126 0.7152 0.0722 0 0 -0.2126 -0.7152 -0.0722 0 1 0.2126 0.7152 0.0722 0 0 0 0 0 1 0" result="yp"/>`,
    );
  }
  // 3. Global min/max luma via 1-prim <feMorphology dilate> on (Y, 1-Y, Y) (1 prim)
  if (needExtrema) {
    prims.push(
      `<feMorphology in="yp" operator="dilate" radius="${half}" ${B} result="ep"/>`,
    );
  }
  // 4. 3-bin luminance histogram CDF via 1-prim <feComponentTransfer> + 2-prim separable mean (3 prims)
  if (needCdf) {
    prims.push(
      `<feComponentTransfer in="yp" ${B} result="cm">`
      + `<feFuncR type="discrete" tableValues="${stepTable(thresholds[0])}"/>`
      + `<feFuncG type="discrete" tableValues="${invStepTable(thresholds[1])}"/>`
      + `<feFuncB type="discrete" tableValues="${stepTable(thresholds[2])}"/>`
      + `<feFuncA type="identity"/></feComponentTransfer>`,
      `<feConvolveMatrix in="cm" order="${size} 1" kernelMatrix="${kernelOnes}" divisor="${size}" targetX="0" targetY="0" edgeMode="duplicate" preserveAlpha="true" ${B} result="ch"/>`,
      `<feConvolveMatrix in="ch" order="1 ${size}" kernelMatrix="${kernelOnes}" divisor="${size}" targetX="0" targetY="0" edgeMode="duplicate" preserveAlpha="true" ${B} result="cf"/>`,
    );
  }

  // 5. Pack selected stats into K rows (128 x K) of alpha
  const K = chosen.length;
  const mergeNodes = [];
  let hasTileRgb = false, hasTileExt = false, hasTileCdf = false;
  const ensureTile = (key, srcIn, ox, oy) => {
    if (key === 'r' && !hasTileRgb) {
      hasTileRgb = true;
      prims.push(
        `<feOffset in="${srcIn}" dx="0" dy="0" x="0" y="0" width="1" height="1" result="pr"/>`,
        `<feTile in="pr" x="0" y="0" width="128" height="${K}" result="tr"/>`,
      );
    } else if (key === 'e' && !hasTileExt) {
      hasTileExt = true;
      prims.push(
        `<feOffset in="${srcIn}" dx="${-ox}" dy="${-oy}" x="0" y="0" width="1" height="1" result="pe"/>`,
        `<feTile in="pe" x="0" y="0" width="128" height="${K}" result="te"/>`,
      );
    } else if (key === 'c' && !hasTileCdf) {
      hasTileCdf = true;
      prims.push(
        `<feOffset in="${srcIn}" dx="0" dy="0" x="0" y="0" width="1" height="1" result="pc"/>`,
        `<feTile in="pc" x="0" y="0" width="128" height="${K}" result="tc"/>`,
      );
    }
  };

  const ROW_MAT = {
    r: ['r', 'mr', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0'],
    g: ['r', 'mr', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0'],
    b: ['r', 'mr', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0'],
    minY: ['e', 'ep', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -1 0 0 1'],
    maxY: ['e', 'ep', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0'],
    cdf64: ['c', 'cf', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0'],
    cdf128: ['c', 'cf', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0'],
    cdf192: ['c', 'cf', '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0'],
  };

  chosen.forEach((stat, rowIdx) => {
    const [tileKey, srcIn, mat] = ROW_MAT[stat];
    ensureTile(tileKey, srcIn, half - 1, half - 1);
    prims.push(`<feColorMatrix in="t${tileKey}" values="${mat}" x="0" y="${rowIdx}" width="128" height="1" result="r${rowIdx}"/>`);
    mergeNodes.push(`<feMergeNode in="r${rowIdx}"/>`);
  });
  prims.push(`<feMerge x="0" y="0" width="128" height="${K}" result="k">${mergeNodes.join('')}</feMerge>`);

  // 6. 8-stage Mask-First barrel-shifter DAC (40 prims, 256 x K)
  prims.push(buildBarrelMaskFirst8('k', K));

  const filterH = Math.max(size, K);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">`
    + (def.svgStyle ? `<style>${def.svgStyle}</style>` : '')
    + `<defs><filter id="f" x="0" y="0" width="256" height="${filterH}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">`
    + prims.join('')
    + `</filter></defs><rect x="0" y="0" width="256" height="${filterH}" fill="transparent" filter="url(#f)"/></svg>`;

  const primCount = (svg.match(/<fe(?!MergeNode|Func)[A-Z][a-zA-Z]*\b/g) ?? []).length;
  const outProps = chosen.map((s) => `${prefix}${STAT_SUFFIX[s]}`);

  // 7. Zero-frame multi-row shape-outside host (inline-block tokens + position-area: left + nested anchor-size() joiners)
  const pairCount = Math.ceil(K / 2);
  const propRegs = outProps.map((n) => `@property ${n}{syntax:'<number>';inherits:true;initial-value:-1;}`);
  const cssLines = [
    ...propRegs,
    `.${id}-host{display:flow-root;position:relative;width:300px;min-height:20px;font:0/1px monospace;}`,
    `.${id}-host::before{content:"";float:left;width:calc(${floatBaseWidth}px + var(--${id}-sx,0) * 1px);height:calc(${floatBaseHeight}px + var(--${id}-sy,0) * 1px);shape-outside:${cssSvgUrl(svg)};shape-image-threshold:.5;}`,
    `.${id}-host>.${id}-tk{display:inline-block;width:1px;height:1px;vertical-align:top;}`,
    `.${id}-host>.${id}-mp{position:absolute;position-area:left;width:100%;height:1px;}`,
    `.${id}-host .${id}-cq{position:absolute;inset:0;container-type:size;}`,
  ];
  for (let i = 0; i < K; i++) {
    cssLines.push(`.${id}-host>.${id}-tk${i}{anchor-name:--${id}-t${i};}`);
    cssLines.push(`.${id}-host>.${id}-mp${i}{position-anchor:--${id}-t${i};anchor-name:--${id}-w${i};}`);
  }
  for (let p = 0; p < pairCount; p++) {
    const a = p * 2, b = p * 2 + 1;
    const hDecl = b < K ? `height:anchor-size(--${id}-w${b} width);` : 'height:1px;';
    cssLines.push(
      `.${id}-host .${id}-j${p}{position:fixed;width:anchor-size(--${id}-w${a} width);${hDecl}}`,
      `.${id}-host .${id}-r${p}{${outProps[a]}:calc(round(100cqw / 1px) - 1);${b < K ? `${outProps[b]}:calc(round(100cqh / 1px) - 1);` : ''}}`,
    );
  }

  if (emitTokens) {
    const hasRgb = chosen.includes('r') && chosen.includes('g') && chosen.includes('b');
    const hasRange = chosen.includes('minY') && chosen.includes('maxY');
    const hasCdf128 = chosen.includes('cdf128');
    const tokDecls = [];
    if (hasRgb) {
      cssLines.unshift(
        "@property --gamut-bg{syntax:'<color>';inherits:true;initial-value:rgb(0 0 0);}",
        "@property --gamut-ink{syntax:'<color>';inherits:true;initial-value:rgb(255 255 255);}",
        "@property --gamut-wcag-dark{syntax:'<number>';inherits:true;initial-value:0;}",
      );
      tokDecls.push(
        `--gamut-bg:rgb(var(${prefix}r) var(${prefix}g) var(${prefix}b));`,
        `--gamut-wcag-dark:clamp(0,sign(0.179129 - (0.2126 * (var(${prefix}r) / 3294.6 + max(0,sign(var(${prefix}r) - 10.31475)) * (pow((var(${prefix}r) / 255 + 0.055) / 1.055,2.4) - var(${prefix}r) / 3294.6)) + 0.7152 * (var(${prefix}g) / 3294.6 + max(0,sign(var(${prefix}g) - 10.31475)) * (pow((var(${prefix}g) / 255 + 0.055) / 1.055,2.4) - var(${prefix}g) / 3294.6)) + 0.0722 * (var(${prefix}b) / 3294.6 + max(0,sign(var(${prefix}b) - 10.31475)) * (pow((var(${prefix}b) / 255 + 0.055) / 1.055,2.4) - var(${prefix}b) / 3294.6)))),1);`,
        '--gamut-ink:color(from var(--gamut-bg) xyz-d65 calc(max(0,sign(0.179129 - y)) * 0.95047) calc(max(0,sign(0.179129 - y))) calc(max(0,sign(0.179129 - y)) * 1.08883) / 1);',
      );
    }
    if (hasRange) {
      cssLines.unshift("@property --gamut-range{syntax:'<number>';inherits:true;initial-value:0;}");
      tokDecls.push(`--gamut-range:calc(var(${prefix}max-y) - var(${prefix}min-y));`);
    }
    if (hasRgb && hasRange) {
      cssLines.unshift("@property --gamut-accent{syntax:'<color>';inherits:true;initial-value:rgb(128 128 128);}");
      tokDecls.push(
        '--gamut-accent:oklch(from var(--gamut-bg) calc(0.28 + 0.56 * var(--gamut-wcag-dark)) calc(0.10 + 0.14 * clamp(0,var(--gamut-range) / 255,1)) calc(h + 180));',
      );
    }
    if (hasCdf128) {
      cssLines.unshift("@property --gamut-median-bright{syntax:'<number>';inherits:true;initial-value:0;}");
      tokDecls.push(`--gamut-median-bright:clamp(0,sign(var(${prefix}cdf128) - 127.5),1);`);
    }
    if (tokDecls.length) {
      cssLines.push(`.${id}-out{${tokDecls.join('')}}`);
    }
  }

  const css = cssLines.join('\n');
  const tokensHtml = Array.from({ length: K }, (_, i) => `<i class="${id}-tk ${id}-tk${i}"></i>`).join('<br>');
  const measurersHtml = Array.from({ length: K }, (_, i) => `<div class="${id}-mp ${id}-mp${i}"></div>`).join('');
  const wrap = (innerHtml = '') => {
    let nested = `<div class="${id}-out">${innerHtml}</div>`;
    for (let p = pairCount - 1; p >= 0; p--) {
      nested = `<div class="${id}-j${p}"><div class="${id}-cq"><div class="${id}-r${p}">${nested}</div></div></div>`;
    }
    return `<div class="${id}-host">${tokensHtml}${measurersHtml}${nested}</div>`;
  };

  return {
    id,
    svg,
    css,
    wrap,
    outProps,
    primitives: primCount,
    bytes: Buffer.byteLength(css, 'utf8'),
  };
}
