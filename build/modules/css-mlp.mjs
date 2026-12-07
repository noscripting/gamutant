// One color holds three signed numbers. Missing channels pack disjoint
// projections, while an opaque binary mix sums overlapping projections.
const rgb = ['r', 'g', 'b'];
const linear = 'srgb-linear';
const relIn = (sp) => (source, channels) => `color(from ${source} ${sp} ${channels.join(' ')} / 1)`;
const mixIn = (sp) => (a, b) => `color-mix(in ${sp},${a},${b})`;
const number = (n, sf = 12) => String(sf === 3 ? (Math.abs(n) >= 1 ? +n.toPrecision(3) : +n.toFixed(3)) : +n.toPrecision(sf));
const chunks = (a, n = 3) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

function dot(row, offset, scale, bias, sf = 12) {
  const terms = rgb.flatMap((c, i) => {
    const w = (row[offset + i] ?? 0) * scale;
    return w === 0 ? [] : [w === 1 ? c : `${number(w, sf)} * ${c}`];
  });
  if (bias || !terms.length) terms.push(number(bias * scale, sf));
  return terms.length === 1 && !terms[0].includes(' ') ? terms[0] : `calc(${terms.join(' + ').replaceAll('+ -', '- ')})`;
}

function projection(rows, bias, sources, share = null, sp = linear, sf = 12) {
  const rel = relIn(sp), mix = mixIn(sp);
  const uses = rows.map(row => sources.map((_, i) => row.slice(3 * i, 3 * i + 3).some(w => w !== 0)));
  const active = sources.map((_, i) => i).filter(i => uses.some(row => row[i]));
  if (!active.length) return `color(${sp} ${rgb.map((_, i) => number(bias[i] ?? 0, sf)).join(' ')})`;
  const disjoint = uses.every(row => row.filter(Boolean).length <= 1);
  // Each level in the mix tree halves its terms. Scale each leaf according
  // to its depth, including an odd leaf in a non-power-of-two group.
  function tree(indices, scale) {
    if (indices.length === 1) {
      const i = indices[0];
      const channels = rgb.map((_, c) => {
        if (!rows[c]) return '0';
        if (disjoint && !uses[c][i] && (uses[c].some(Boolean) || i !== active[0])) return 'none';
        const includeBias = disjoint || i === active[0];
        return dot(rows[c], 3 * i, scale, includeBias ? bias[c] : 0, sf);
      });
      if (share) {
        const key = `${share.prefix}${share.tag}-${i}`;
        if (share.emit) share.decls.push(`${key}:${channels.join(' ')} / 1`);
        return `color(from ${sources[i]} ${sp} var(${key}))`;
      }
      return rel(sources[i], channels);
    }
    const split = Math.ceil(indices.length / 2), next = disjoint ? scale : scale * 2;
    return mix(tree(indices.slice(0, split), next), tree(indices.slice(split), next));
  }
  return tree(active, 1);
}

const activations = {
  linear: null,
  softsign: c => `calc(${c} / (1 + abs(${c})))`,
  relu: c => `max(0,${c})`,
  silu: c => `calc(${c} / (1 + exp(-1 * ${c})))`,
};
function checkMatrix(weights, bias, width) {
  if (!Array.isArray(weights) || !weights.length || !weights.every(row =>
    Array.isArray(row) && row.length === width && row.every(Number.isFinite))) throw new RangeError('invalid layer weights or input width');
  if (!Array.isArray(bias) || bias.length !== weights.length || !bias.every(Number.isFinite)) throw new RangeError('invalid layer bias');
}

/** layers are {weights: output-by-input rows, bias?, activation?}.
 * A SwiGLU layer multiplies the linear projection by SiLU(gate(input)).
 * Supply its independent {weights,bias} as layer.swiglu, or as swiglu on
 * the final layer. residual adds the first input color to the three outputs.
 * Each input is a CSS color expression. Names scope a network's registers.
 */
export function compileColorMlp({ layers, name = 'gamut-mlp', selector = '.' + name,
  inputs = ['var(--gamut-in,currentColor)'], output = '--gamut-out', residual = false, swiglu, space = linear,
  weightPrefix = null, emitWeights = true, unreg = false, sigFigs = 12 }) {
  if ((space !== linear && space !== 'srgb') || !/^[a-z][\w-]*$/i.test(name) || !/^--[\w-]+$/.test(output)) throw new TypeError('invalid color space or name');
  if (!Array.isArray(inputs) || !inputs.length || !inputs.every(s => typeof s === 'string' && s.length)) throw new TypeError('expected input colors');
  if (!Array.isArray(layers) || !layers.length || layers.at(-1).weights?.length !== 3) throw new RangeError('expected a three-channel output layer');
  const rel = relIn(space), mix = mixIn(space);
  const regs = [], decls = [], actShared = new Set();
  let saveIdx = 0;
  const save = value => {
    const key = `--${name}-${saveIdx++}`;
    if (key === output) throw new RangeError('output collides with a network register');
    if (!unreg) regs.push(`@property ${key}{syntax:"<color>";inherits:false;initial-value:transparent}`);
    decls.push(`${key}:${value}`);
    return `var(${key})`;
  };
  let sources = inputs, width = inputs.length * 3, inlineDepth = 0;
  layers.forEach((layer, l) => {
    const gate = layer.swiglu ?? (l === layers.length - 1 ? swiglu : null);
    const { weights, bias = weights.map(() => 0), activation = gate || l === layers.length - 1 ? 'linear' : 'softsign' } = layer;
    if (!Object.hasOwn(activations, activation) || (gate && activation !== 'linear')) throw new TypeError('unsupported layer activation');
    checkMatrix(weights, bias, width);
    const gateBias = gate && (gate.bias ?? weights.map(() => 0));
    if (gate) {
      checkMatrix(gate.weights, gateBias, width);
      if (gate.weights.length !== weights.length) throw new RangeError('gate width differs from layer width');
    }
    const nextLayer = layers[l + 1];
    const nextGate = nextLayer && (nextLayer.swiglu ?? (l + 1 === layers.length - 1 ? swiglu : null));
    const groups = chunks(weights);
    const elideSave = l === layers.length - 1
      || (!gate && !nextGate && Array.isArray(nextLayer?.weights) && nextLayer.weights.length <= 3 && groups.length <= 8 && inlineDepth < 4);
    const next = groups.map((rows, g) => {
      const k = g * 3, slice = a => a.slice(k, k + rows.length);
      const share = weightPrefix ? { prefix: weightPrefix, emit: emitWeights, decls, tag: `${l}-${g}` } : null;
      let value = projection(rows, slice(bias), sources, share, space, sigFigs);
      if (gate) {
        const gShare = weightPrefix ? { prefix: weightPrefix, emit: emitWeights, decls, tag: `g${l}-${g}` } : null;
        const a = save(value), b = save(rel(projection(slice(gate.weights), slice(gateBias), sources, gShare, space, sigFigs), rgb.map(activations.silu)));
        const plus = save(mix(a, b)), minus = save(mix(a, rel(b, rgb.map(c => `calc(-1 * ${c})`))));
        value = mix(rel(plus, rgb.map(c => `calc(2 * ${c} * ${c})`)), rel(minus, rgb.map(c => `calc(-2 * ${c} * ${c})`)));
      } else if (activations[activation]) {
        if (weightPrefix) {
          const aKey = `${weightPrefix}act-${activation}`;
          if (emitWeights && !actShared.has(aKey)) {
            actShared.add(aKey);
            decls.push(`${aKey}:${rgb.map(activations[activation]).join(' ')} / 1`);
          }
          value = `color(from ${value} ${space} var(${aKey}))`;
        } else value = rel(value, rgb.map(activations[activation]));
      }
      return elideSave ? value : save(value);
    });
    inlineDepth = elideSave ? inlineDepth + (activations[activation] ? 2 : 1) : 0;
    sources = next;
    width = weights.length;
  });
  let result = sources[0];
  if (residual) result = rel(mix(result, rel(inputs[0], rgb)), rgb.map(c => `calc(2 * ${c})`));
  decls.push(`${output}:${result}`);
  const css = (regs.length ? regs.join('\n') + '\n' : '') + `${selector}{${decls.join(';')}}`;
  const declPairs = decls.map((d) => {
    const i = d.indexOf(':');
    return { name: d.slice(0, i), expr: d.slice(i + 1) };
  });
  return { css, registers: regs.length, gathers: (css.match(/color-mix\(/g) ?? []).length, declPairs };
}
