// A sparse Tucker approximation of the Jakob–Hanika coefficient lookup.
// The default fit is qualified on ColorChecker 24 under D65. On the separate
// 5×5×5 P3 grid, dark green (0, 0.25, 0) differs by 0.152 ΔE_OK.
// compileTensorLut() supplies CSS and static markup. Set color on its parent.
// The result's inherited XYZ channels contain (a,b,c) in the polynomial
// (a*t+b)*t+c, with t=(wavelength_nm-550)/150. Input is encoded Display P3.
// Kolda & Bader (2009), https://doi.org/10.1137/07070111X, §4.2.
import { svdTruncated, tuckerFactorize } from '../vendor/v15-tensor.mjs';
import { cat, pack, toBase64 } from '../vendor/v10-binary.mjs';
import { buildBaseTables, packSfnt } from '../vendor/v11-sfnt.mjs';
import { toWoff2 } from '../vendor/v12-woff2.mjs';
import { buildAvar2, buildFvar, buildIvs } from '../vendor/v18-var.mjs';
import { allocate4 } from './ir.mjs';
import { compileCurrentColorPipeline } from './currentcolor-pipe.mjs';

const range = (n) => Array.from({ length: n }, (_, i) => i);
const family = 'gamut-tensor-jh';

// Build-side input is the native homogeneous tensor (a,b,c,1)/hypot(a,b,c,1),
// blue fastest. Integration weights account for the unevenly spaced P3 knots.
// A mild smooth taper retains nonzero weight at every cube boundary.
export function fitSpectralTensor(knots, source, rank = 10) {
  if (
    !Array.isArray(knots) ||
    knots.length !== 3 ||
    !Number.isInteger(rank) ||
    rank < 2 ||
    rank > 10 ||
    !knots.every(
      (ks) =>
        (Array.isArray(ks) || ArrayBuffer.isView(ks)) &&
        ks.length >= rank &&
        ks[0] === 0 &&
        ks.at(-1) === 1 &&
        ks.every((v, i) => Number.isFinite(v) && (!i || v > ks[i - 1]) && Number.isInteger(v * 8192)),
    )
  ) {
    throw new RangeError('expected three increasing 1/8192 knot grids on [0,1] and rank 2 through 10');
  }
  if (!source || source.length !== 4 * knots.reduce((n, k) => n * k.length, 1) || !source.every(Number.isFinite)) {
    throw new RangeError('expected four finite homogeneous values per spectral knot');
  }
  knots = knots.map((ks) => Array.from(ks));
  const dims = knots.map((ks) => ks.length);
  const weights = knots.map((ks) =>
    ks.map((x, i) =>
      Math.sqrt(
        (ks[Math.min(i + 1, ks.length - 1)] - ks[Math.max(0, i - 1)]) * 8 * Math.sqrt(0.0625 + 4 * x * (1 - x)),
      ),
    ),
  );
  const data = Float64Array.from(source, (v, i) => {
    const j = Math.floor(i / 4);
    return (
      v *
      weights[0][Math.floor(j / (dims[1] * dims[2]))] *
      weights[1][Math.floor(j / dims[2]) % dims[1]] *
      weights[2][j % dims[2]]
    );
  });
  const fit = tuckerFactorize(data, [...dims, 4], { ranks: [rank, rank, rank, 4], maxIter: 4 });
  // Fold the output mode into four weights per retained product. Capping the
  // core at 80R products also caps the expanded font regions at 7 * 80R.
  const terms = range(rank ** 3)
    .map((i) => {
      const v = fit.core.subarray(i * 4, i * 4 + 4);
      return {
        idx: [Math.floor(i / (rank * rank)), Math.floor(i / rank) % rank, i % rank],
        norm: Math.hypot(...v),
        h: fit.factors[3].map((row) => row.reduce((s, w, j) => s + w * v[j], 0)),
      };
    })
    .sort((a, b) => b.norm - a.norm)
    .slice(0, 80 * rank);
  const curves = knots.map((ks, a) => range(rank).map((k) => ks.map((_, i) => fit.factors[a][i][k] / weights[a][i])));
  // Interpolate the six chromatic corners and preserve the fit along the
  // neutral axis. All constraints use source knots in the existing factor
  // space. The pseudoinverse changes the retained core by the least amount.
  const corners = range(6).map((i) => dims.map((n, a) => ((i + 1) & (1 << a) ? n - 1 : 0)));
  const neutral = knots[0]
    .filter((x) => knots[1].includes(x) && knots[2].includes(x))
    .map((x) => knots.map((ks) => ks.indexOf(x)));
  const points = [...corners, ...neutral];
  const rows = points.map((point) => terms.map(({ idx }) => idx.reduce((v, k, a) => v * curves[a][k][point[a]], 1)));
  const residual = points.map(([r, g, b], i) =>
    range(4).map((c) => {
      if (i >= corners.length) return 0;
      const fitted = rows[i].reduce((s, v, k) => s + v * terms[k].h[c], 0);
      return source[4 * ((r * dims[1] + g) * dims[2] + b) + c] - fitted;
    }),
  );
  const { U, S, V } = svdTruncated(rows, { relTol: 1e-12 });
  const correction = S.map((s, j) => range(4).map((c) => residual.reduce((v, row, i) => v + U[i][j] * row[c], 0) / s));
  terms.forEach(({ h }, k) => {
    for (let c = 0; c < 4; c++) h[c] += correction.reduce((v, row, j) => v + V[k][j] * row[c], 0);
  });
  return { rank, knots, terms, curves };
}

const tag = (a, k) => 'RGB'[a] + String(k).padStart(3, '0');
const fmt = (x) => String(+x.toFixed(9));
function splineSegments(ks, ys) {
  const slopes = ys.map((_, i) => {
    const a = Math.max(0, i - 1),
      b = Math.min(i + 1, ys.length - 1);
    return (ys[b] - ys[a]) / (ks[b] - ks[a]);
  });
  let lo = Math.min(...ys),
    hi = Math.max(...ys);
  const segments = ys.slice(1).map((y1, j) => {
    const dx = ks[j + 1] - ks[j],
      dy = y1 - ys[j],
      s = dx * slopes[j],
      t = dx * slopes[j + 1];
    const handles = [ys[j] + s / 3, y1 - t / 3];
    lo = Math.min(lo, ...handles);
    hi = Math.max(hi, ...handles);
    return [s - dy, dy - t];
  });
  return { lo, span: hi - lo || 1, segments };
}

// A cubic Hermite segment equals its chord plus two corrections proportional
// to t(1-t)^2 and t^2(1-t). Adjacent tent functions overlap only on this
// segment. Three copies of the same input coordinate multiply their weights
// in an OpenType variation region, evaluating the cubic exactly before rounding.
function splineMap(fit, splines, axes) {
  const regions = [],
    items = axes.map(() => []);
  for (let a = 0; a < 3; a++) {
    const ks = fit.knots[a].map((v) => 4096 + Math.round(8192 * v));
    const hats = ks.map((v, i) => [ks[i - 1] ?? 0, v, ks[i + 1] ?? 16384]);
    function add(indices, coeff) {
      const region = axes.map(() => [0, 0, 0]);
      indices.forEach((k, j) => {
        region[3 * a + j] = hats[k];
      });
      regions.push(region);
      items.forEach((row, i) => {
        const k = i - 9 - a * fit.rank;
        const delta = k >= 0 && k < fit.rank ? Math.round((16384 * coeff(k)) / splines[a][k].span) : 0;
        if (Math.abs(delta) > 32767) throw new RangeError('cubic variation delta overflow');
        row.push(delta);
      });
    }
    for (let i = 0; i < ks.length; i++) {
      add([i], (k) => fit.curves[a][k][i] - splines[a][k].lo);
      if (i + 1 === ks.length) continue;
      add([i, i, i + 1], (k) => splines[a][k].segments[i][0]);
      add([i, i + 1, i + 1], (k) => splines[a][k].segments[i][1]);
    }
  }
  return buildAvar2(axes.length, buildIvs(axes.length, regions, items));
}

function contractionFont(stem, fit, splines) {
  // For f = lo + span*t, expand the three affine factors and collect equal
  // products. Each HVAR region multiplies at most three nonnegative axes.
  const R = fit.rank,
    tags = [...range(9).map((i) => 'I00' + i), ...splines.flatMap((row, a) => row.map((_, k) => tag(a, k)))];
  const axes = tags.map((tag) => ({ tag, min: 0, def: 0, max: 16384 }));
  const coeff = new Map();
  for (const { idx, h } of fit.terms)
    for (let mask = 0; mask < 8; mask++) {
      let key = 0,
        w = 1;
      for (let a = 0; a < 3; a++) {
        const s = splines[a][idx[a]],
          on = mask & (1 << a);
        key = key * (R + 1) + (on ? idx[a] + 1 : 0);
        w *= on ? s.span : s.lo;
      }
      if (!coeff.has(key)) coeff.set(key, [0, 0, 0, 0]);
      const row = coeff.get(key);
      for (let c = 0; c < 4; c++) row[c] += w * h[c];
    }
  const base = coeff.get(0);
  coeff.delete(0);
  const rows = [...coeff].sort(([a], [b]) => a - b);
  const scale = range(4).map((c) =>
    Math.min(15000, Math.floor(32000 / Math.max(...rows.map(([, v]) => Math.abs(v[c]))))),
  );
  if (scale.some((v) => !(v > 0))) throw new RangeError('spectral tensor exceeds font delta range');
  const bias = 16000;
  const regions = [],
    items = [[], [], [], [], []];
  for (const [key, v] of rows) {
    const k = [Math.floor(key / (R + 1) ** 2), Math.floor(key / (R + 1)) % (R + 1), key % (R + 1)];
    regions.push(
      axes.map((_, j) => (j >= 9 && k[Math.floor((j - 9) / R)] === ((j - 9) % R) + 1 ? [0, 16384, 16384] : [0, 0, 0])),
    );
    items[0].push(0);
    v.forEach((x, c) => items[c + 1].push(Math.round(x * scale[c])));
  }
  const extra = {
    fvar: buildFvar(axes),
    avar: splineMap(fit, splines, axes),
    HVAR: cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(axes.length, regions, items)]),
  };
  const bytes = toWoff2(
    packSfnt(
      buildBaseTables({
        family: stem,
        variable: true,
        upm: 1000,
        axisNames: tags,
        advances: [0, bias, bias, bias, bias],
        segments: [[0xe100, 0xe103, 1 - 0xe100]],
        extra,
      }),
    ),
  );
  return { bytes, scale, base, bias, regions: rows.length, rank: R, terms: fit.terms.length };
}

function inputBridge(stem) {
  const cl = (k) => '.' + stem + '-' + k,
    anchor = (k) => '--' + stem + '-' + k;
  const shapes = [],
    css = [];
  const sizer =
    '<svg width="300" height="0" aria-hidden="true"><animate attributeName="width" begin="transitionrun" values="296;300" dur="100ms"/></svg>';
  const word = (ch) => 'round(clamp(0,' + ch + ',1)*4095,1)';
  const colored = 'sign(' + word('max(r,g,b)') + ' - ' + word('min(r,g,b)') + ')';
  for (const key of ['r0', 'r1', 'g0', 'g1', 'b0', 'b1', 'n']) {
    const w = word(key[0]);
    const digit = key[1] === '1' ? 'mod(' + w + ',64)' : 'round(down,' + w + '/64,1)';
    const f = key === 'n' ? '(.0625 + .125*' + colored + ')' : '((' + digit + ' + .5)/64)',
      color = (a) => 'color(from currentColor display-p3 0 0 0 / calc(' + a + '))';
    css.push(
      cl(key) +
        ' ' +
        cl('src') +
        '::before{shape-outside:linear-gradient(to right,' +
        color('.5 + .5*' + f) +
        ',' +
        color('.5*' + f) +
        ')}',
      cl(key) + ' ' + cl('src') + '::after{anchor-name:' + anchor(key) + '}',
      cl(key) + ' ' + cl('w') + '{position-anchor:' + anchor(key) + ';anchor-name:' + anchor('w' + key) + '}',
    );
    shapes.push(
      '<div class="' +
        stem +
        '-shape ' +
        stem +
        '-' +
        key +
        '">' +
        sizer +
        '<span class="' +
        stem +
        '-src"></span><i class="' +
        stem +
        '-w"></i></div>',
    );
  }
  const value = (ch) =>
    'calc(16px + 16*round(down,anchor-size(' +
    anchor('w' + ch + '0') +
    ' width),4px) + round(down,anchor-size(' +
    anchor('w' + ch + '1') +
    ' width),4px)/4)';
  css.push(
    cl('root') + '{position:relative;anchor-scope:all;writing-mode:horizontal-tb;direction:ltr}',
    cl('shape') + '{position:absolute;top:0;left:0;width:300px;height:2px;opacity:0;pointer-events:none}',
    cl('shape') + '>svg{display:none}',
    '@supports (-moz-orient:inline){' +
      cl('shape') +
      '{width:max-content}' +
      cl('shape') +
      '>svg{display:block;color:inherit;transition:color 1ms linear}}',
    cl('src') + '{display:block;width:100%;height:2px;font:0/2px sans-serif}',
    cl('src') + '::before{content:"";float:left;width:256px;height:2px;shape-image-threshold:.5}',
    cl('src') + '::after{content:"";display:inline-block;width:1px;height:1px;vertical-align:top}',
    cl('w') + '{position:absolute;position-area:left;width:100%;height:1px}',
    cl('rg') + '{position:absolute;width:' + value('r') + ';height:' + value('g') + '}',
    cl('size') + '{position:absolute;inset:0;container-type:size}',
    cl('rgfont') + '{font-size:100cqw;line-height:100cqh}',
    cl('blue') +
      '{position:absolute;width:' +
      value('b') +
      ';height:calc(1px + 1px*round(down,anchor-size(' +
      anchor('wn') +
      ' width)/32px,1))}',
    cl('bcq') + '{width:100%;height:100%;container-type:size}',
  );
  return { css, rg: shapes.slice(0, 4).join(''), blue: shapes.slice(4).join('') };
}

// The default is the precomputed 24-patch-qualified P3 fit. Supplying a fit
// repacks the spline factors and sparse core entirely at build time.
export function compileTensorLut(fit, { name = family, coefficientProperty } = {}) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError('expected a lowercase CSS identifier');
  let packed;
  if (fit) {
    const splines = fit.curves.map((row, a) => row.map((curve) => splineSegments(fit.knots[a], curve)));
    packed = contractionFont(family, fit, splines);
  } else {
    packed = { ...preset, bytes: Buffer.from(preset.font, 'base64') };
  }
  const { bytes, scale, base, bias, regions, rank, terms } = packed;
  const cl = (k) => '.' + name + '-' + k,
    an = (k) => '--' + name + '-' + k;
  const units = ['1em', '1lh', '100cqw'];
  const fvs = range(9)
    .map((i) => '"I00' + i + '" clamp(4096,4096 + (' + units[Math.floor(i / 3)] + ' / 1px - 16)*8192/4095,12288)')
    .join(',');
  const bridge = inputBridge(name);
  // The exact neutral solution has a=b=0. A seventh shape compares all three
  // input channels before layout can round a font-relative length. Its size
  // container carries one pixel for neutral or two for chromatic in line-height.
  const colored = '(1lh / 1px - 1)';
  const r = 'progress(1em / 1px,16,4111)',
    line = '(' + r + '/12.92)';
  const linear = '(' + line + ' + max(0,sign(' + r + ' - .04045))*(pow((' + r + ' + .055)/1.055,2.4) - ' + line + '))';
  const grey = '(2*' + linear + ' - 1)',
    neutral = '(' + grey + '/max(.000066666667,sqrt(max(0,1 - pow(' + grey + ',2)))))';
  const width = (j, unit) => '((' + unit + ' / .25px - ' + bias + ') / ' + scale[j] + ' + ' + fmt(base[j]) + ')';
  const plane = (k, i, j) =>
    cl(k) +
    '{position:absolute;width:anchor-size(' +
    an('m' + i) +
    ' width);height:anchor-size(' +
    an('m' + j) +
    ' width)}';
  // Keep each layout read in an absolute color. An inherited color carries
  // the first two numbers between the two size containers. The last gather
  // places the third quotient without carrying a numeric value in alpha.
  const steps = [
    ['pair', [], ['a', 'b']],
    ['divisor', [], ['d']],
    [
      'divide',
      [
        ['pair', 0],
        ['pair', 1],
        ['divisor', 0],
      ],
      ['a/d', 'b/d'],
    ],
    ['third', [], ['c/d']],
    [
      'coeff',
      [
        ['divide', 0],
        ['divide', 1],
        ['third', 0],
      ],
      ['a/d', 'b/d', 'c/d', 'valid'],
    ],
  ];
  const channels = ['x', 'y', 'z'];
  const source = (n) => {
    const lanes = ['none', 'none', 'none'],
      slots = plan.place(n);
    if (n === 'pair' || n === 'divide') {
      for (const slot of slots) lanes[slot] = channels[slot];
      return 'color(from currentColor xyz-d65 ' + lanes.join(' ') + ' / 1)';
    }
    const numerator = width(2, '100cqw'),
      denominator = width(3, '100cqh');
    lanes[slots[0]] =
      n === 'divisor'
        ? 'calc(' + denominator + ')'
        : 'calc(' +
          colored +
          '*' +
          numerator +
          ' / max(.000066667,' +
          denominator +
          ') + (1 - ' +
          colored +
          ')*' +
          neutral +
          ')';
    return 'color(xyz-d65 ' + lanes.join(' ') + ')';
  };
  const plan = allocate4(steps, source, ['pair', 'divide', 'coeff']);
  const first = plan.gather('divide'),
    last = plan.gather('coeff');
  const [x, y, den] = first.chan;
  const pipe = compileCurrentColorPipeline(name + '-decode', {
    space: 'xyz-d65',
    seedExpr: 'currentColor',
    emitInputProp: false,
    stages: [
      first.css,
      'color(from currentColor xyz-d65 calc(' +
        x +
        ' / max(.000066667,' +
        den +
        ')) calc(' +
        y +
        ' / max(.000066667,' +
        den +
        ')) none / 1)',
      last.css,
    ],
    paint: false,
    contain: null,
  });
  const face =
    '@font-face{font-family:' + name + ';src:url(data:font/woff2;base64,' + toBase64(bytes) + ') format("woff2")}';
  const css = [
    face,
    ...bridge.css,
    cl('axis') + '{font-variation-settings:' + fvs + '}',
    cl('flag') + '{line-height:100cqh}',
    cl('metric') +
      '{display:block;position:relative;width:max-content;height:0;overflow:hidden;font-family:' +
      name +
      ';font-size:250px;line-height:1;font-weight:normal;font-synthesis:none;letter-spacing:0;word-spacing:0;white-space:pre}',
    ...range(4).map((j) => cl('m' + j) + '{anchor-name:' + an('m' + j) + '}'),
    plane('ab', 0, 1),
    plane('cd', 2, 3),
    cl('pair') + '{' + (coefficientProperty ? an('pair-value') : 'color') + ':color(xyz-d65 calc(' +
      colored + '*' + width(0, '100cqw') + ') calc(' + colored + '*' + width(1, '100cqh') + ') 0)}',
    // An ordinary color may carry currentColor until paint. A second pigment
    // would then read its own coefficients in the first pigment's stored K/S.
    // Resolve the first plane in its own size container before descending into the second.
    ...(coefficientProperty ? [
      '@property '+an('pair-value')+'{syntax:"<color>";inherits:true;initial-value:color(xyz-d65 0 0 0)}',
      '@property '+an('den')+'{syntax:"<number>";inherits:false;initial-value:1}',
      cl('coeff')+'{'+an('den')+':max(.000066667,'+width(3,'100cqh')+');'+coefficientProperty+
        ':color(from var('+an('pair-value')+') xyz-d65 calc(x / var('+an('den')+')) calc(y / var('+an('den')+
        ')) calc('+colored+' * '+width(2,'100cqw')+' / var('+an('den')+') + (1 - '+colored+') * '+neutral+') / 1)}',
    ] : [pipe.css]),
  ].join('\n');
  const div = (k, child) => '<div class="' + name + '-' + k + '">' + child + '</div>';
  const metrics = (first) =>
    [first, first + 1]
      .map(
        (j) =>
          '<span aria-hidden="true" class="' +
          name +
          '-metric ' +
          name +
          '-m' +
          j +
          '">' +
          String.fromCodePoint(0xe100 + j) +
          '</span>',
      )
      .join('');
  const wrap = (keys, child) => keys.reduceRight((body, k) => div(k, body), child);
  const markup = (inner = '') => {
    const output = coefficientProperty ? div('coeff',inner) : pipe.buildItemHtml({ inner });
    const cd = metrics(2) + wrap(['cd', 'size'], output);
    const ab = metrics(0) + wrap(['ab', 'size', 'pair'], cd);
    const blue = bridge.blue + wrap(['blue', 'bcq', 'axis', 'flag'], ab);
    return div('root', bridge.rg + wrap(['rg', 'size', 'rgfont'], blue));
  };
  return {
    css,
    markup,
    fontBytes: bytes.length,
    rank,
    terms,
    regions,
    scale,
    base,
    leafSelector: coefficientProperty ? cl('coeff') : pipe.leafSelector,
    registers: coefficientProperty ? 2 : 0,
    gathers: (css.match(/color-mix\(/g) ?? []).length,
    metricReads: 4,
  };
}
// Precomputed by test/tensor-lut-check.mjs --preset-source from the native P3 lattice.
const preset = {
  rank: 10,
  terms: 800,
  regions: 1122,
  bias: 16000,
  scale: [12587, 15000, 15000, 15000],
  base: [-0.6237116455455067, -0.058987512161542514, 0.019406942488622972, 0.0464736162044309],
  font: `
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
pNPS0TNknH/UZEg9DKUPQ7phyDBo8jnJAAAAAA==
`,
};
