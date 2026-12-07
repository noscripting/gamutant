let seed = 20261027;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const byte = () => Math.floor(rnd() * 256), rgb = () => [byte(), byte(), byte()];
export const css8 = (c) => `rgb(${c.join(' ')})`;
// cases: [bg, seed, end, R, label]; seed or end undefined: not set
export const cases = [];
for (const R of [3, 4.5, 7]) {
  for (let i = 0; i < 128; i++) {
    const bg = rgb(), s = rgb();
    cases.push([bg, s, undefined, R, 'seed'], [bg, s, [255, 255, 255], R, 'seed to white'], [
      bg,
      s,
      [0, 0, 0],
      R,
      'seed to black',
    ], [bg, s, rgb(), R, 'range']);
  }
}
const named = {
  wheat: [245, 222, 179],
  rebeccapurple: [102, 51, 153],
  tan: [210, 180, 140],
  white: [255, 255, 255],
  black: [0, 0, 0],
  '#3399ff': [51, 153, 255],
  '#808080': [128, 128, 128],
  gold: [255, 215, 0],
  navy: [0, 0, 128],
};
const N = (k) => named[k];
for (
  const [bg, s, e, R, what] of [
    [
      'wheat',
      'rebeccapurple',
      'white',
      3,
      "#5153's example: lighten rebeccapurple on wheat to 3:1 (it already reaches 3)",
    ],
    ['wheat', 'tan', 'black', 4.5, 'darken tan on wheat to 4.5:1'],
    [
      'wheat',
      'tan',
      'white',
      4.5,
      'lighten tan on wheat: nothing in the range reaches, the seed contrasts more than white',
    ],
    ['wheat', 'tan', undefined, 4.5, 'tan on wheat, no end: darker'],
    ['#808080', 'white', undefined, 3, 'white on grey reaches 3: kept'],
    ['#808080', '#3399ff', undefined, 3, 'a seed lighter than the background, both ends reach 3: lighter'],
    ['navy', 'rebeccapurple', undefined, 7, 'rebeccapurple on navy at 7: lighter'],
    ['#3399ff', 'gold', 'navy', 4.5, 'a range from gold to navy on #3399ff'],
    ['#3399ff', undefined, undefined, 4.5, "no seed: the background's own shade"],
    [
      'wheat',
      undefined,
      'white',
      3,
      'no seed, the end white on wheat: nothing reaches, white contrasts more than wheat',
    ],
  ]
) cases.push([N(bg), s && N(s), e && N(e), R, what, [bg, s, e]]);

export const style = ([bg, s, e, R]) =>
  `--gamut-bg: ${css8(bg)}; --gamut-ratio: ${R}${s ? `; --gamut-readable-from: ${css8(s)}` : ''}${
    e ? `; --gamut-readable-to: ${css8(e)}` : ''
  }`;
