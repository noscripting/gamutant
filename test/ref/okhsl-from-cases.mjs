// Shared seeded Okhsl inverse fixtures, including the original extrapolation cases.
import { createRequire } from 'node:module';
import { okhslToOklab, oklabToOkhsl } from './okhsl.mjs';
const Color = createRequire(import.meta.url)('colorjs.io').default;
export function okhslFromCases(N) {
  let seed = 10110;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const cases = [];
  for (
    const hex of [
      '#ff0000',
      '#00ff00',
      '#0000ff',
      '#336699',
      '#ff3366',
      '#808080',
      '#ffffff',
      '#000000',
      '#ffcc00',
      '#7c3aed',
    ]
  ) for (const o of [{}, { l: 0.9 }, { s: 0.5 }, { l: 0.3, s: 1 }]) cases.push({ c: hex, ...o });
  // white and black at s 1: okhsl_to_srgb's own white and black, chroma under 1e-6 (a review, 2026-10-28: white
  // at s 1 kept chroma 2.8e-6 in Chrome)
  const ENDS = [{ c: 'white', s: 1, end: true }, { c: 'black', s: 1, end: true }, {
    c: '#ffffff',
    l: 1,
    s: 1,
    end: true,
  }];
  cases.push(...ENDS);
  while (cases.length < N) {
    const a = rnd() < 0.1 ? ` / ${(0.2 + 0.8 * rnd()).toFixed(3)}` : '';
    const c = rnd() < 0.85
      ? `rgb(${[0, 0, 0].map(() => Math.floor(rnd() * 256)).join(' ')}${a})`
      : `color(display-p3 ${[0, 0, 0].map(() => rnd().toFixed(4)).join(' ')}${a})`;
    const k = rnd();
    cases.push({
      c,
      ...(k < 0.3
        ? {}
        : k < 0.55
        ? { l: +rnd().toFixed(4) }
        : k < 0.8
        ? { s: +rnd().toFixed(4) }
        : { l: +rnd().toFixed(4), s: +rnd().toFixed(4) }),
    });
  }
  for (const t of cases) {
    const col = new Color(t.c), [h, s, l] = oklabToOkhsl(...col.to('oklab').coords);
    t.want = [...new Color('oklab', okhslToOklab(h, t.s ?? s, t.l ?? l)).to('srgb').coords, col.alpha ?? 1];
    t.past = !col.inGamut('srgb', { epsilon: 1e-6 }) || (t.s ?? s) > 1.000001;
  }
  return cases;
}
