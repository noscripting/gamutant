// Every part that takes --gamut-in, given a bare currentColor with no .gamut-current: the page must stay up, and the part
// must give what it gives for the color written out, within 1/255 of a channel (2 units of the larger CAM numbers).

// a change that breaks them (0.3.0 nearly shipped twelve that painted black in WebKit, and two that crashed Chrome's tab).
// The parts of KNOWN double an unresolved color at every step and run past the engines' limits: they need .gamut-current

// Usage: node test/current-bare-check.mjs   (--engines=)
import { readFileSync, readdirSync } from 'node:fs';
import { pick, open } from './engines.mjs';
const dir = new URL('../dist/parts/', import.meta.url);
const KNOWN = {
  Chrome: ['cam16-fit', 'ciede2000-fit', 'minde-3d', 'okhsl-from', 'palette-step', 'soft-proof'],
  WebKit: ['cam16-fit', 'ciede2000-fit', 'minde-3d', 'okhsl-from', 'palette-step', 'soft-proof'],
  Firefox: ['cam16-fit', 'ciede2000-fit', 'minde-3d', 'okhsl-from', 'palette-step', 'screen-edge', 'soft-proof', 'zcam'],
};
const COLORS = ['rgb(200 100 50)', 'rgb(128 128 128)', 'hsl(none 0% 40%)'];
const PARTS = readdirSync(dir).filter((f) => f.endsWith('.css')).map((f) => {
  const css = readFileSync(new URL(f, dir), 'utf8');
  const named = (re) => [...new Set([...css.matchAll(re)].map((m) => m[1]))];
  return {
    name: f.slice(0, -4), css, cls: css.match(/\.(gamut-[\w-]+)/)?.[1], takes: /var\(--gamut-in\b/.test(css),
    outs: named(/@property (--gamut-(?!-)[\w-]+)/g).filter((n) => n !== '--gamut-in'),
  };
}).filter((p) => p.takes && p.cls && p.outs.length);
const read = (outs) => [...document.querySelectorAll('div')].map((d) => outs.map((o) => [...d.children].map((el) => {
  const b = el.appendChild(document.createElement('b'));
  b.style.backgroundColor = `color(from var(${o}) xyz-d65 x y z / alpha)`;
  const v = getComputedStyle(b).backgroundColor;
  b.remove();
  return v;
})));
const nums = (s) => (s.startsWith('color(') ? s.replace(/^color\([\w-]+/, '') : '0 0 0 / 0').match(/-?[\d.]+(?:e[-+]?\d+)?/g).map(Number);
let fails = 0;
for (const e of pick()) {
  let { browser, page } = await open(e);
  const bad = [], known = KNOWN[e[0]] ?? [];
  let held = 0;
  for (const p of PARTS) {
    try {
      await page.setContent(`<!doctype html><style>${p.css}</style>${COLORS.map((c) => `<div style="color:${c}">${['currentColor', c]
        .map((v) => `<i class="${p.cls}" style="--gamut-in:${v}"></i>`).join('')}</div>`).join('')}`, { timeout: 20000 });
      const rows = await page.evaluate(read, p.outs);
      if (known.includes(p.name)) continue;
      held++;
      rows.forEach((row, i) => row.forEach(([a, b], k) => {
        const A = nums(a), B = nums(b);
        const off = A.length !== B.length ? Infinity : Math.max(...A.map((x, j) => Math.abs(x - B[j]) / Math.max(1, Math.abs(B[j]))));
        if (!(off <= 1 / 255)) bad.push(`${p.name} ${p.outs[k]} at ${COLORS[i]}: ${a} for ${b}`);
      }));
    } catch (err) {
      bad.push(`${p.name}: ${String(err).split('\n')[0]}`);
      await browser.close().catch(() => {});
      ({ browser, page } = await open(e));
    }
  }
  if (bad.length) fails++;
  console.log(`${e[0]}: ${bad.length ? 'FAIL' : 'PASS'} ${PARTS.length} parts load on a bare currentColor, ${held} of them give the color written out`
    + ` (${known.length} need .gamut-current)${bad.length ? '\n  ' + bad.slice(0, 30).join('\n  ') : ''}`);
  await browser.close();
}
process.exit(fails ? 1 : 0);
