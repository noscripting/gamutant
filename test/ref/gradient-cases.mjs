import { createRequire } from 'node:module';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;

export function gradientPairs(N = 60) {
  let seed = 9449;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const HUES = ['shorter hue', 'longer hue', 'increasing hue', 'decreasing hue'];
  const romain = new Color('color(srgb 1 -0.01 0)').to('oklch').toString({ precision: 8 });
  const oklch = () =>
    `oklch(${(rnd() < 0.1 ? Math.round(rnd()) : rnd()).toFixed(4)} ${(0.45 * rnd()).toFixed(4)} ${
      (360 * rnd()).toFixed(2)
    }${rnd() < 0.1 ? ` / ${rnd().toFixed(2)}` : ''})`;
  return [
    ['oklch(50% 0.16 0)', 'oklch(50% 0.16 180)', 'shorter hue'], // facelessuser
    ['oklch(90% 0.4 250)', 'oklch(40% 0.1 20)', 'shorter hue'], // Lea Verou's gradients page
    [romain, 'oklch(62.8% 0.2577 29.23)', 'longer hue'], // romainmenke
    ['oklch(90% 0.36 0)', 'oklch(90% 0.036 0)', 'shorter hue'], // the issue's opening color toward grey
    ['#ff0000', 'oklch(0.7 0.37 145)', 'shorter hue'],
    ...Array.from({ length: N }, () => [oklch(), oklch(), HUES[Math.floor(4 * rnd())]]),
    // a mutation run (2026-10-30): one of Firefox's search steps doubled sent this pair's stop 6 2.64/255 off, unseen
    ['oklch(0.98649 0.27673 3.098)', 'oklch(0.77355 0.49638 76.680)', 'shorter hue'],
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
export const GRADIENT_STOPS = 5;
export const want = ([a, b, hue], t) => {
  const r = new Color(a).range(new Color(b), { space: 'oklch', hue: hue.replace(/\s+hue$/i, ''), premultiplied: true });
  return Array.from({ length: GRADIENT_STOPS }, (_, k) => {
    const c = r(k / (GRADIENT_STOPS - 1)).toGamut({ space: SP[t], method: 'css' }).to(SP[t]);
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
// Identify the encoding with a fixed gray independent of the stops under test.
// WebKit 27.2 uses gamma 2.4. WebKit 26.4, Chrome 159 and Firefox 162 use BT.2020.
export async function rec2020ReferenceSpace(page) {
  const css = await page.evaluate(() => {
    const sample = document.createElement('span');
    sample.style.color = 'color(from color(rec2020 .5 .5 .5) srgb-linear r g b)';
    document.body.append(sample);
    const result = getComputedStyle(sample).color;
    sample.remove();
    return result;
  });
  const linear = new Color(css).to('srgb-linear').coords[0];
  for (const space of ['rec2020', '--rec2020-oetf']) {
    const expected = new Color(space, [0.5, 0.5, 0.5]).to('srgb-linear').coords[0];
    if (Math.abs(linear - expected) < 0.001) return space;
  }
  throw new Error(`Unrecognized Rec.2020 gray: ${css}`);
}

// Offline compiler fixtures use the BT.2020 curve implemented by evalDag.
export function stopChannels(s, target, rec2020 = '--rec2020-oetf') {
  const c = new Color(s.replace(/^color\(rec2020 /, `color(${rec2020} `)).to(SP[target]);
  return [...c.coords, c.alpha];
}
export const off = (s, w, t, rec2020) => {
  try {
    return Math.max(...stopChannels(s, t, rec2020).map((v, k) => Math.abs((Number.isNaN(v) ? 0 : v) - w[k]))) * 255;
  } catch {
    return NaN;
  }
};

// Same colors, markup and channel errors on SafariDriver and the three test engines.
export function gradientFixture(N = 60) {
  // At exactly 180 degrees, increasing and decreasing can disagree with
  // shorter. An explicit zero chroma can still have a hue. A missing hue
  // borrows the other endpoint before choosing the arc.
  const pairs = gradientPairs(N).concat([
    ['oklch(.5 .1 180)', 'oklch(.4 .1 0)', 'increasing hue'],
    ['oklch(.5 .1 0)', 'oklch(.4 .1 180)', 'decreasing hue'],
    ['oklch(.4 0 100)', '#f00', 'increasing hue'],
    ['oklch(.4 .12 none)', '#f00', 'longer hue'],
    ['oklch(.4 .12 none)', '#f00', 'decreasing hue'],
    ['oklch(.5 .1 0)', 'oklch(.4 .1 0)', 'longer hue'],
  ]);
  const row = (style) => `<i style="display:block;height:2px;${style}"></i>`;
  const html = (fn = false) => TARGETS.map((t) => `<div style="--gamut-target: ${t}">${pairs.map(([a, b, h]) => (fn
    ? row(`background-image: linear-gradient(to right, --gamut-fit-gradient(${a}, ${b}, ${h}))`)
    : row(`--gamut-gradient-from: ${a}; --gamut-gradient-to: ${b}; --gamut-gradient-hue: ${h}; background-image: linear-gradient(to right, var(--gamut-gradient-stops))`).replace('<i', '<i class="gamut-fit-gradient"'))).join('')}</div>`).join('');
  const total = pairs.length * TARGETS.length * GRADIENT_STOPS;
  function check(images, rec2020) {
    const bad = []; let worst = 0, good = 0;
    images.forEach((img, i) => {
      const t = TARGETS[Math.floor(i / pairs.length)], p = pairs[i % pairs.length], stops = colorsIn(img), w = want(p, t);
      if (stops.length !== GRADIENT_STOPS) return bad.push(`${t} ${p.join(' ')}: ${stops.length} stops in ${img.slice(0, 80)}`);
      stops.forEach((s, k) => { const o = off(s, w[k], t, rec2020); worst = Math.max(worst, o || 0);
        if (o <= 2) good++; else bad.push(`${t} ${p.join(' ')} stop ${k}: ${s}, want ${w[k].map((x) => (x * 255).toFixed(1)).join(' ')} (${o.toFixed(2)}/255)`); });
    });
    if (images.length * GRADIENT_STOPS !== total) bad.push(`Read ${images.length} gradients, expected ${total / GRADIENT_STOPS}`);
    return { bad, worst, good, total };
  }
  return { pairs, html, check };
}
