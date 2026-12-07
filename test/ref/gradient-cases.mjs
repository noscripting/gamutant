import { createRequire } from 'node:module';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;

export function gradientPairs(N = 60) {
  let seed = 9449;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const HUES = ['shorter', 'longer', 'increasing', 'decreasing'];
  const romain = new Color('color(srgb 1 -0.01 0)').to('oklch').toString({ precision: 8 });
  const oklch = () =>
    `oklch(${(rnd() < 0.1 ? Math.round(rnd()) : rnd()).toFixed(4)} ${(0.45 * rnd()).toFixed(4)} ${
      (360 * rnd()).toFixed(2)
    }${rnd() < 0.1 ? ` / ${rnd().toFixed(2)}` : ''})`;
  return [
    ['oklch(50% 0.16 0)', 'oklch(50% 0.16 180)', 'shorter'], // facelessuser
    ['oklch(90% 0.4 250)', 'oklch(40% 0.1 20)', 'shorter'], // Lea Verou's gradients page
    [romain, 'oklch(62.8% 0.2577 29.23)', 'longer'], // romainmenke
    ['oklch(90% 0.36 0)', 'oklch(90% 0.036 0)', 'shorter'], // the issue's opening color toward grey
    ['#ff0000', 'oklch(0.7 0.37 145)', 'shorter'],
    ...Array.from({ length: N }, () => [oklch(), oklch(), HUES[Math.floor(4 * rnd())]]),
    // a mutation run (2026-10-30): one of Firefox's search steps doubled sent this pair's stop 6 2.64/255 off, unseen
    ['oklch(0.98649 0.27673 3.098)', 'oklch(0.77355 0.49638 76.680)', 'shorter'],
    ...Array.from(
      { length: 20 },
      () => [
        `oklch(${(rnd() < 0.5 ? 0.95 + 0.049 * rnd() : 0.002 + 0.05 * rnd()).toFixed(4)} ${
          (0.2 + 0.3 * rnd()).toFixed(4)
        } ${(360 * rnd()).toFixed(2)})`,
        oklch(),
        HUES[Math.floor(4 * rnd())],
      ],
    ),
  ];
}
// the wider targets compared in linear light, as test/targets-check.mjs does
export const SP = {
    srgb: 'srgb',
    'display-p3': 'p3',
    rec2020: 'rec2020-linear',
    'a98-rgb': 'a98rgb-linear',
    'prophoto-rgb': 'prophoto-linear',
  },
  TARGETS = Object.keys(SP);
export const want = ([a, b, hue], t) => {
  const r = new Color(a).range(new Color(b), { space: 'oklch', hue, premultiplied: true });
  return Array.from({ length: 9 }, (_, k) => {
    const c = r(k / 8).toGamut({ space: SP[t], method: 'css' }).to(SP[t]);
    return [...c.coords, c.alpha];
  });
};
// the colors a computed gradient lists, in order
export const colorsIn = (text) => {
  const out = [], re = /\b(rgba?|oklch|oklab|lab|lch|color)\(/g;
  let m;
  while ((m = re.exec(text))) {
    let d = 0, j = m.index + m[0].length - 1;
    for (; j < text.length; j++) {
      if (text[j] === '(') d++;
      else if (text[j] === ')' && --d === 0) break;
    }
    out.push(text.slice(m.index, j + 1));
    re.lastIndex = j + 1;
  }
  return out;
};
// an engine's color(rec2020 ...) is BT.2020-encoded in all three engines, not Color.js 0.7.1's gamma 2.4
export const off = (s, w, t) => {
  try {
    const c = new Color(s.replace(/^color\(rec2020 /, 'color(--rec2020-oetf ')).to(SP[t]);
    return Math.max(...[...c.coords, c.alpha].map((v, k) => Math.abs((Number.isNaN(v) ? 0 : v) - w[k]))) * 255;
  } catch {
    return NaN;
  }
};
