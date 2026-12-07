
// `filter: url(#id)` to a PNG <img> (the input), screenshotted at device pixel ratio 1, and computed by the numpy
// oracle (oracle.py) from the same chain, compared byte for byte.
//   import { svg, png, Engine, oracle, compare } from './v02-paint.mjs'
//   const e = await Engine.open(['Chrome', ...]); const got = await e.run(cases); await e.close();
// A case: { id, w, h, input: Uint8Array RGBA (opaque), chain: [primitive], attrs?: filter element attributes,
// quant?: 'round', css?: the img's style (default filter:url(#f)), filters?: [[id, chain, attrs]] in place of chain }. A primitive: { type: 'convolve' | 'transfer' | 'matrix' | 'arithmetic' | 'morphology' |
// 'offset', in?, in2?, result?, ...its attributes as numbers and arrays }.
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, need } from '../engines.mjs';
import { encodeRgbaPng } from './v08-png.mjs';
import {
  primitive,
  filter,
  svg,
  compileFilter,
  ADD_GUARD,
  SUB1_GUARD,
  nzMaskOp,
  eqZeroOp,
  scaleMaskOp,
  topKOps,
  popcountOps,
} from '../../src/vendor/v21-compile.mjs';

export {
  primitive,
  filter,
  svg,
  compileFilter,
  ADD_GUARD,
  SUB1_GUARD,
  nzMaskOp,
  eqZeroOp,
  scaleMaskOp,
  topKOps,
  popcountOps,
};

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../..');
let _PNG;
const getPNG = () => (_PNG ??= need('pngjs').PNG);

export function png(w, h, rgba) {
  const bytes = rgba instanceof Uint8Array ? rgba : Uint8Array.from(rgba);
  return `data:image/png;base64,${Buffer.from(encodeRgbaPng(w, h, bytes)).toString('base64')}`;
}
// deterministic bytes (mulberry32)
export { rng } from './v09-rng.mjs';
export function image(w, h, f) { const d = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = f(x, y); d.set([v[0], v[1], v[2], 255], (y * w + x) * 4); } return d; }

// the cases' pages, laid out in a column at device pixel ratio dpr; each returns its RGBA bytes
export class Engine {
  static async open(e, { dpr = 1 } = {}) {
    const x = new Engine(); x.name = e[0]; x.dpr = dpr; x.browser = await launch(e);
    x.page = await (await x.browser.newContext({ viewport: { width: 1200, height: 1200 }, deviceScaleFactor: dpr })).newPage();
    return x;
  }
  async close() { await this.browser.close(); }
  async version() { return this.browser.version(); }
  // one case at a time: its page, its screenshot (the img's box, in device pixels)
  async run(c) {
    const style = c.css ?? `filter:url(#f)`;
    const defs = c.filters ? c.filters.map(([id, chain, attrs]) => filter(id, chain, attrs)) : [filter('f', c.chain, c.attrs)];
    const html = `<!doctype html><body style="margin:0;background:#000">${svg(defs)}`
      + `<img src="${png(c.w, c.h, c.input)}" width="${c.w}" height="${c.h}" style="display:block;image-rendering:pixelated;${style}">`;
    await this.page.setContent(html);
    await this.page.evaluate(async () => { await Promise.all([...document.images].map((i) => i.decode())); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
    const s = getPNG().sync.read(await this.page.screenshot({ clip: { x: 0, y: 0, width: c.w, height: c.h }, animations: 'allow' }));
    return { w: s.width, h: s.height, data: new Uint8Array(s.data) };
  }
}

// the oracle's answers for the cases: { id: Uint8Array RGBA }
export function oracle(cases) {
  const py = `${root}/python3`;
  const input = JSON.stringify(cases.map((c) => ({ id: c.id, w: c.w, h: c.h, chain: c.chain, quant: c.quant === undefined ? 'round' : c.quant, input: Buffer.from(c.input).toString('base64') })));
  const out = JSON.parse(execFileSync(py, ['-I', `${here}/oracle.py`], { input, maxBuffer: 1 << 30 }).toString());
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, new Uint8Array(Buffer.from(v, 'base64'))]));
}

// RGB against the oracle (alpha is the screenshot's, always 255): { n, exact, share, max, hist: { error: count } }
export function compare(got, want, w, h) {
  let exact = 0, max = 0; const hist = {};
  for (let i = 0; i < w * h; i++) {
    let e = 0; for (let c = 0; c < 3; c++) e = Math.max(e, Math.abs(got[i * 4 + c] - want[i * 4 + c]));
    if (!e) exact++; max = Math.max(max, e); hist[e] = (hist[e] || 0) + 1;
  }
  return { n: w * h, exact, share: exact / (w * h), max, hist };
}
// the screenshot cut to w x h CSS pixels at dpr 1 (the device pixel at each CSS pixel's top left)
export const sample = (s, w, h, dpr = 1) => { const d = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(s.data.subarray(((y * dpr) * s.w + x * dpr) * 4, ((y * dpr) * s.w + x * dpr) * 4 + 4), (y * w + x) * 4); return d; };
