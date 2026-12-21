import { cat, pack, toBase64 } from './v01-binary.mjs';
import { buildBaseTables, packSfnt } from './v05-sfnt.mjs';
import { toWoff2 } from './v06-woff2.mjs';
import { buildIvs, buildFvar } from './v08-var.mjs';

const F2 = 16384;
const MAX_AXES = 8;
const MAX_ADVANCE = 32767; // HarfBuzz clamps an advance past 32768
export const TENT_CHARS = Object.freeze([
  0x30, 0x6c34,
  ...Array.from({ length: 26 }, (_, i) => 0x41 + i),
  ...Array.from({ length: 26 }, (_, i) => 0x61 + i),
  ...Array.from({ length: 12 }, (_, i) => 0xa1 + i),
  ...Array.from({ length: 68 }, (_, i) => 0xae + i),
]);
export const TENT_UPM = 1000;
const fmt = (n) => (Object.is(n, -0) ? '0' : String(+Number(n).toFixed(9)));
const clamp01 = (v) => Math.min(1, Math.max(0, v));

function axisTags(axes) {
  const tags = typeof axes === 'number' ? Array.from({ length: axes }, (_, i) => `TN${String(i).padStart(2, '0')}`) : axes;
  if (!Array.isArray(tags) || tags.length < 1 || tags.length > MAX_AXES || tags.some((t) => typeof t !== 'string' || !/^[A-Z][A-Z0-9]{3}$/.test(t)) || new Set(tags).size !== tags.length)
    throw new RangeError(`buildHvarTentFont: axes is a count from 1 to ${MAX_AXES} or as many distinct four-character uppercase tags`);
  return tags;
}

function knotGrid(knots, D) {
  const even = (n) => { if (!Number.isInteger(n) || n < 2 || n > 257) throw new RangeError('buildHvarTentFont: a knot count is a whole number from 2 to 257'); return Array.from({ length: n }, (_, i) => i / (n - 1)); };
  const lists = typeof knots === 'number' ? Array.from({ length: D }, () => even(knots))
    : Array.isArray(knots) && knots.length === D ? knots.map((k) => (typeof k === 'number' ? even(k) : k)) : null;
  if (!lists) throw new RangeError(`buildHvarTentFont: knots is a count or ${D} entries, one an axis`);
  return lists.map((k, a) => {
    if (!Array.isArray(k) || k.length < 2 || k[0] !== 0 || k.at(-1) !== 1) throw new RangeError(`buildHvarTentFont: axis ${a}'s knots are an ascending list from 0 to 1`);
    const q = k.map((t) => Math.round(t * F2));
    if (q.some((v, i) => !Number.isFinite(v) || (i && !(v > q[i - 1])))) throw new RangeError(`buildHvarTentFont: axis ${a}'s knots are not ascending, or two are closer than 1/16384`);
    return q;
  });
}

function axisScalar(q, [s, p, e]) {
  if (p === 0) return 1;
  if (q === p) return 1;
  if (q <= s || q >= e) return 0;
  return q < p ? (q - s) / (p - s) : (e - q) / (e - p);
}

/**
 * Build a variable font whose glyph advances are the multilinear interpolation of `evalFn` on a grid.
 * @param {object} o
 * @param {number|string[]} o.axes  a count (1..8; tags TN00, TN01, ...) or the axis tags
 * @param {number|Array<number|number[]>} o.knots  per axis: a count of even knots or an ascending list from 0 to 1
 * @param {(p:number[])=>number[]} o.evalFn  the map, given a point in `domain`
 * @param {number} [o.outputs]  how many numbers evalFn returns (read from it when left out)
 * @param {number[]} [o.select]  which of them this font carries, in channel order (all of them by default)
 * @param {number[][]} [o.domain]  [[min a axis], [max a axis]]; [0..1] on every axis by default
 * @param {number[]|number[][]} [o.range]  [lo, hi] of the outputs, or one pair an output; values are clamped to it
 * @param {number} [o.scale]  font units across a range (lowered when a delta would not fit an int16)
 * @param {number} [o.baseAdvance]  the advance that stands for the low end of the range
 * @param {number} [o.sparseThreshold]  a region whose deltas are all under this (font units) is dropped
 * @param {'hierarchical'|'nodal'} [o.basis]  hierarchical surpluses (sparse for smooth maps) or nodal mixed differences
 * @param {number|((axes:number[])=>boolean)} [o.interactions]  the most axes a region may vary on (ANOVA order), or a
 *   test given the axes a region varies on; regions it refuses are dropped
 */
export function buildHvarTentFont({
  axes, knots = 9, evalFn, outputs, select, domain, range = [0, 1], scale = 2040, baseAdvance = 100, sparseThreshold = 0, family = 'Tent',
  basis = 'hierarchical', interactions = null,
} = {}) {
  if (basis !== 'nodal' && basis !== 'hierarchical') throw new RangeError("buildHvarTentFont: basis is 'nodal' or 'hierarchical'");
  const tags = axisTags(axes), D = tags.length;
  if (typeof evalFn !== 'function') throw new TypeError('buildHvarTentFont: evalFn is a function from a point to a list of numbers');
  const K = knotGrid(knots, D), n = K.map((k) => k.length);
  domain ??= [Array(D).fill(0), Array(D).fill(1)];
  if (domain.length !== 2 || domain.some((p) => p?.length !== D || !p.every(Number.isFinite)) || domain[1].some((v, a) => !(v > domain[0][a])))
    throw new RangeError(`buildHvarTentFont: domain is [[min x${D}], [max x${D}]], each max above its min`);
  const total = n.reduce((a, b) => a * b, 1);
  if (total > 1 << 20) throw new RangeError(`buildHvarTentFont: ${total} grid nodes; at most ${1 << 20}`);
  const stride = n.map((_, a) => n.slice(a + 1).reduce((x, y) => x * y, 1));
  const idx = (node, a) => Math.floor(node / stride[a]) % n[a];
  const at = (node) => K.map((k, a) => domain[0][a] + (k[idx(node, a)] / F2) * (domain[1][a] - domain[0][a]));
  const first = evalFn(at(0));
  if (!Array.isArray(first) && !ArrayBuffer.isView(first)) throw new TypeError('buildHvarTentFont: evalFn returns a list of numbers');
  outputs ??= first.length;
  select ??= Array.from({ length: outputs }, (_, i) => i);
  const C = select.length;
  if (C < 1 || C > TENT_CHARS.length || select.some((s) => !Number.isInteger(s) || s < 0 || s >= outputs)) throw new RangeError(`buildHvarTentFont: select is 1 to ${TENT_CHARS.length} output indices below ${outputs}`);
  const ranges = typeof range[0] === 'number' ? select.map(() => range) : select.map((s) => range[s]);
  if (ranges.some((r) => !r || !(r[1] > r[0]))) throw new RangeError('buildHvarTentFont: range is [lo, hi] with hi above lo, or one such pair an output');
  if (!(baseAdvance >= 0) || !(scale >= 1) || baseAdvance + scale > MAX_ADVANCE) throw new RangeError(`buildHvarTentFont: baseAdvance + scale is at most ${MAX_ADVANCE}`);
  const unit = new Float64Array(total * C);
  let clipped = 0;
  for (let node = 0; node < total; node++) {
    const v = node ? evalFn(at(node)) : first;
    for (let c = 0; c < C; c++) {
      const [lo, hi] = ranges[c], u = (v[select[c]] - lo) / (hi - lo);
      if (!Number.isFinite(u)) throw new RangeError(`buildHvarTentFont: evalFn gave ${v[select[c]]} at ${at(node)}`);
      if (u < -1e-9 || u > 1 + 1e-9) clipped++;
      unit[node * C + c] = clamp01(u);
    }
  }
  const parent = n.map((m) => { const pr = Array(m).fill(null);
    if (basis === 'hierarchical') { const split = (a, b, d) => { if (b - a < 2) return; const mid = (a + b) >> 1; pr[mid] = [a, b, d]; split(a, mid, d + 1); split(mid, b, d + 1); }; split(0, m - 1, 0); }
    return pr; });
  const finestFirst = parent.map((pr) => pr.map((p, i) => [p, i]).filter(([p]) => p).sort((x, y) => y[0][2] - x[0][2]).map(([, i]) => i));
  const transform = (S) => {
    const W = new Float64Array(total * C);
    for (let i = 0; i < W.length; i++) W[i] = basis === 'nodal' ? Math.round(unit[i] * S) : unit[i] * S;
    for (let a = 0; a < D; a++) {
      if (basis === 'nodal') {
        for (let node = total - 1; node >= 0; node--) if (idx(node, a)) { const base = node - idx(node, a) * stride[a]; for (let c = 0; c < C; c++) W[node * C + c] -= W[base * C + c]; }
        continue;
      }
      const k = K[a], last = n[a] - 1;
      for (const i of finestFirst[a]) for (let node = 0; node < total; node++) {
        if (idx(node, a) !== i) continue;
        const [lo, hi] = parent[a][i], wl = (k[hi] - k[i]) / (k[hi] - k[lo]), nl = node + (lo - i) * stride[a], nh = node + (hi - i) * stride[a];
        for (let c = 0; c < C; c++) W[node * C + c] -= wl * W[nl * C + c] + (1 - wl) * W[nh * C + c];
      }
      for (let node = 0; node < total; node++) if (idx(node, a) === last) { const base = node - last * stride[a]; for (let c = 0; c < C; c++) W[node * C + c] -= W[base * C + c]; }
    }
    if (basis === 'hierarchical') for (let i = 0; i < W.length; i++) W[i] = Math.round(W[i]);
    return W;
  };
  let S = Math.min(scale, MAX_ADVANCE - baseAdvance), W = transform(S), worst = 0;
  for (let node = 1; node < total; node++) for (let c = 0; c < C; c++) worst = Math.max(worst, Math.abs(W[node * C + c]));
  if (worst > 32767) { S = Math.floor((S * 32767) / worst); W = transform(S); }
  const tent = basis === 'nodal'
    ? (a, i) => (i === 0 ? [0, 0, 0] : [K[a][i - 1], K[a][i], i + 1 < n[a] ? K[a][i + 1] : K[a][i]])
    : (a, i) => (i === 0 ? [0, 0, 0] : i === n[a] - 1 ? [0, F2, F2] : [K[a][parent[a][i][0]], K[a][i], K[a][parent[a][i][1]]]);
  const regions = [], deltas = Array.from({ length: C }, () => []);
  const allow = interactions == null ? () => true : typeof interactions === 'number' ? (ax) => ax.length <= interactions : interactions;
  let dropped = 0, droppedMass = 0, refused = 0;
  for (let node = 1; node < total; node++) {
    if (!allow(K.map((_, a) => a).filter((a) => idx(node, a)))) { refused++; continue; }
    let m = 0;
    for (let c = 0; c < C; c++) m = Math.max(m, Math.abs(W[node * C + c]));
    if (m === 0) continue;
    if (m < sparseThreshold) { dropped++; droppedMass += m; continue; }
    regions.push(K.map((_, a) => tent(a, idx(node, a))));
    for (let c = 0; c < C; c++) deltas[c].push(W[node * C + c]);
  }
  const origin = Array.from({ length: C }, (_, c) => W[c]);
  const chars = select.map((_, c) => TENT_CHARS[c]);
  const order = chars.map((cp, c) => [cp, c]).sort((x, y) => x[0] - y[0]);
  const tables = buildBaseTables({
    family, upm: TENT_UPM, variable: true, axisNames: tags,
    advances: [0, ...order.map(([, c]) => baseAdvance + origin[c])],
    segments: order.map(([cp], g) => [cp, cp, 1 + g - cp]),
    extra: {
      fvar: buildFvar(tags, 1000),
      HVAR: cat([pack('HHIIII', 1, 0, 20, 0, 0, 0), buildIvs(D, regions, [regions.map(() => 0), ...order.map(([, c]) => deltas[c])])]),
    },
  });
  const sfnt = packSfnt(tables), font = toWoff2(sfnt);

  const coords = (p, rule = 'f2dot14') => p.map((x, a) => { const u = clamp01((x - domain[0][a]) / (domain[1][a] - domain[0][a]));
    return rule === 'fixed1616' ? Math.floor(Math.round(u * 65536) / 4 + 0.5) : Math.round(u * F2); });
  const units = (p, rule) => { const q = coords(p, rule), s = origin.slice();
    for (let r = 0; r < regions.length; r++) { let f = 1; for (let a = 0; a < D && f; a++) f *= axisScalar(q[a], regions[r][a]); if (f) for (let c = 0; c < C; c++) s[c] += f * deltas[c][r]; }
    return s.map((v) => baseAdvance + Math.round(v)); };
  const evaluate = (p, rule) => units(p, rule).map((u, c) => ranges[c][0] + ((u - baseAdvance) * (ranges[c][1] - ranges[c][0])) / S);
  return {
    font, sfnt, bytes: font.length, family, tags, domain, knots: K.map((k) => k.map((v) => v / F2)), chars, channels: select.slice(), ranges,
    basis, scale: S, baseAdvance, regions: regions.length, nodes: total, dropped, droppedMass, refused, clipped,
    coords, units, evaluate,
  };
}

/**
 * CSS and markup that read one or two tent fonts' channels 0 and 1 (`1ch`, `1ic`) with no container and no layout.
 * Every font must share the axes and domain. A font is set on two levels, the element that reads it and its parent:
 * Firefox resolves `1ch` against the parent's font and ignores font-variation-settings set on the reading element
 *, Chrome and WebKit against its own.
 * @param {object} o
 * @param {object[]} o.fonts  buildHvarTentFont results, 1 to 4, each carrying 1 or 2 channels
 * @param {string[]} o.inputs  custom property names, one an axis, holding numbers in the fonts' domain
 * @param {string[]} [o.outputs]  custom property names for the outputs (registered <number>), in font then channel order
 * @param {string} [o.prefix]  class and property prefix
 * @param {string|null} [o.contentFont]  font-family for what sits inside the reader (null keeps the last tent font)
 */
export function buildZeroContainerTentCss({ fonts, inputs, outputs, prefix = 'tent', contentFont = 'system-ui, sans-serif' } = {}) {
  if (!Array.isArray(fonts) || fonts.length < 1 || fonts.length > 4) throw new RangeError('buildZeroContainerTentCss: fonts is 1 to 4 tent fonts');
  const { tags, domain } = fonts[0];
  if (fonts.some((f) => f.tags.join() !== tags.join() || f.domain.flat().join() !== domain.flat().join())) throw new RangeError('buildZeroContainerTentCss: every font shares the axes and the domain');
  if (fonts.some((f) => f.chars.length > 2)) throw new RangeError('buildZeroContainerTentCss: a font read with no container carries 1 or 2 channels (1ch, 1ic)');
  if (!Array.isArray(inputs) || inputs.length !== tags.length || inputs.some((p) => !/^--[\w-]+$/.test(p))) throw new TypeError(`buildZeroContainerTentCss: inputs are ${tags.length} custom property names`);
  if (!/^[a-z][a-z0-9-]*$/.test(prefix)) throw new TypeError('buildZeroContainerTentCss: prefix is lowercase letters, digits and hyphens');
  const slots = fonts.flatMap((f, i) => f.chars.map((_, c) => ({ f, i, c })));
  outputs ??= slots.map((_, k) => `--${prefix}-out-${k}`);
  if (outputs.length !== slots.length || outputs.some((p) => !/^--[\w-]+$/.test(p))) throw new TypeError(`buildZeroContainerTentCss: outputs are ${slots.length} custom property names`);
  const P = (s) => `--${prefix}--${s}`, fam = (i) => `${prefix}-${i}`;
  const prop = (nm, syntax, init) => `@property ${nm} { syntax: '${syntax}'; inherits: true; initial-value: ${init}; }`;
  const axis = (a) => `calc(clamp(0, (var(${inputs[a]}) - ${fmt(domain[0][a])}) / ${fmt(domain[1][a] - domain[0][a])}, 1) * 1000)`;
  const unitRead = ['round(1ch / 1px)', 'round(1ic / 1px)'];
  const css = [
    ...fonts.map((f, i) => `@font-face { font-family: '${fam(i)}'; font-weight: 1 1000; font-style: normal; src: url(data:font/woff2;base64,${toBase64(f.font)}) format('woff2'); }`),
    ...slots.map((_, k) => prop(P(`u${k}`), '<integer>', 0)),
    ...outputs.map((o) => prop(o, '<number>', 0)),
    prop(P('em'), '<length>', '16px'),
    `.${prefix} { ${P('em')}: 1em; }`,
    `.${prefix}-f0 { font-size: ${TENT_UPM}px; font-synthesis: none; font-variation-settings: ${tags.map((t, a) => `"${t}" ${axis(a)}`).join(', ')}; }`,
    ...fonts.map((_, i) => `.${prefix}-f${i}, .${prefix}-r${i} { display: block; font-family: '${fam(i)}'; }`),
    ...fonts.map((f, i) => `.${prefix}-r${i} { ${slots.map((s, k) => [s, k]).filter(([s]) => s.i === i).map(([s, k]) => `${P(`u${k}`)}: ${unitRead[s.c]};`).join(' ')} }`),
    `.${prefix}-out { display: block; font-size: var(${P('em')}); font-variation-settings: normal; font-synthesis: initial;${contentFont ? ` font-family: ${contentFont};` : ''} ${slots.map(({ f, c }, k) => {
      const [lo, hi] = f.ranges[c];
      return `${outputs[k]}: calc(${fmt(lo)} + (var(${P(`u${k}`)}) - ${f.baseAdvance}) * ${fmt((hi - lo) / f.scale)});`;
    }).join(' ')} }`,
  ].join('\n');
  const markup = (inner = '', attrs = '') => `<div class="${prefix}"${attrs ? ` ${attrs}` : ''}>${fonts.map((_, i) => `<div class="${prefix}-f${i}"><div class="${prefix}-r${i}">`).join('')}<div class="${prefix}-out">${inner}</div>${'</div></div>'.repeat(fonts.length)}</div>`;
  const evaluate = (p, rule) => fonts.flatMap((f) => f.evaluate(p, rule));
  return { css, markup, outputs, evaluate, bytes: fonts.reduce((s, f) => s + f.bytes, 0), containers: 0, elements: 2 * fonts.length + 2 };
}
