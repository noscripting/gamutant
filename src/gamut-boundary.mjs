// SPDX-License-Identifier: MIT
const seq = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const matrices = [
  [
    [4.0767416621, -3.3077115913, 0.2309699292],
    [-1.2684380046, 2.6097574011, -0.3413193965],
    [-0.0041960863, -0.7034186147, 1.707614701],
  ],
  [
    [3.1277689714, -2.2571357626, 0.1293667912],
    [-1.0910090184, 2.4133317103, -0.3223226919],
    [-0.0260108019, -0.5080413317, 1.5340521336],
  ],
];
const uv = [
  [0.3963377774, 0.2158037573],
  [-0.1055613458, -0.0638541728],
  [-0.0894841775, -1.291485548],
];
// Lightness is a number in [0,1], hue an angle. The search range is [0,0.4].
export function gamutBoundaryBisectCss({name='gamut-ray'}={}) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new RangeError('Expected a lowercase CSS identifier');
  const selector = '.' + name;
  let props = '',
    body = '',
    id = 0;
  const reg = (expr) => {
    const p = '--' + name + '-r' + id++;
    props += `@property ${p}{syntax:"<number>";inherits:false;initial-value:-1}`;
    body += `${p}:calc(${expr});`;
    return 'var(' + p + ')';
  };
  const slope = uv.map(([a, b]) => reg(`${a} * cos(var(--${name}-hue)) + ${b} * sin(var(--${name}-hue))`));
  for (const [idx, mat] of matrices.entries()) {
    const inside = (c) => {
      const lms = slope.map((x) => reg(`pow(var(--${name}-lightness) + ${c} * ${x},3)`));
      const rgb = mat.map((row) => reg(row.map((v, i) => v + ' * ' + lms[i]).join(' + ')));
      return reg(`1 - max(0,sign(max(0 - min(${rgb}),max(${rgb}) - 1)))`);
    };
    // Seven coarse samples bracket the last in-gamut sample.
    let lo = reg('.05 * (' + seq(7, (i) => inside((i + 1) * 0.05)).join(' + ') + ')');
    for (let i = 1; i <= 7; i++) {
      const delta = 0.05 / 2 ** i;
      lo = reg(lo + ' + ' + delta + ' * ' + inside(reg(lo + ' + ' + delta)));
    }
    body += '--' + name + '-edge' + idx + ':' + lo + ';';
  }
  return {css: props + selector + '{' + body + '}',
    srgb:'--'+name+'-edge0', p3:'--'+name+'-edge1'};
}
