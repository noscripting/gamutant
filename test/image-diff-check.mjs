// Checks compileImageDiff() (src/modules/image-diff.mjs) in Chrome, WebKit and Firefox: the filter's pixels against the
// byte arithmetic it describes (its model), 0 off by any byte, and the same pixels in every engine (one hash):
// - the default filter (gain 10, clip 252, 8 colors) on two 64x64 images: B is A with a 1 to 2 byte dither, a byte of
//   drift every 12 pixels and a block 40 off, and A clips in its top right corner;
// - after B's href changes twice in one task (the second is painted), then back;
// - gain 3 with no stripes and a palette of 13; gain 40 at a threshold of 200 on a palette of 4;
// - no animation and nothing waiting on the page.
// Throws on what it refuses: a gain that is no whole number, a palette whose length shares a factor with 255, a
// threshold out of 1 to 255.
// Usage: node test/image-diff-check.mjs [--engines=chrome,webkit,firefox]
import { PNG } from 'pngjs';
import { pick, open } from './engines.mjs';
import { compileImageDiff } from '../src/modules/image-diff.mjs';

const W = 64, H = 64;
const c8 = (v) => Math.max(0, Math.min(255, Math.round(v)));
const A = (x, y) => [c8(40 + 4.2 * x + 0.8 * y), c8(30 + 1.5 * x + 3.4 * y), c8(200 - 2.1 * y + 0.6 * x)];
const B = (x, y) => { const a = A(x, y);
  if (x >= 40 && y >= 40 && x < 56 && y < 56) return a.map((v, i) => c8(v + (i === 1 ? -40 : 40)));
  if (x < 32 && y < 32) return a.map((v, i) => c8(v + (((x * 7 + y * 13 + i * 5) % 5) - 2)));
  if (y >= 32 && x < 32) return a.map((v, i) => c8(v + Math.floor((x + y - 32) / 12) * (i === 2 ? -1 : 1)));
  return a; };
const C = (x, y) => A(x, y).map((v, i) => c8(v + ((x * 3 + y * 5 + i) % 23) - 11)); // B's stand-in for the live change
const bmp = (at) => { const row = (W * 3 + 3) & ~3, b = Buffer.alloc(54 + row * H);
  b.write('BM', 0); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(W, 18); b.writeInt32LE(H, 22);
  b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(row * H, 34);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [r, g, bl] = at(x, y), o = 54 + (H - 1 - y) * row + x * 3; b[o] = bl; b[o + 1] = g; b[o + 2] = r; }
  return `data:image/bmp;base64,${b.toString('base64')}`; };
const uA = bmp(A), uB = bmp(B), uC = bmp(C);
const P13 = Array.from({ length: 13 }, (_, i) => [i / 12, 1 - i / 12, (i % 3) / 2]);
const P4 = [[0, 0, 0], [0.2, 0.2, 0.2], [0.6, 0.6, 0.6], [1, 1, 1]];
const filters = {
  base: compileImageDiff({ a: uA, b: uB, width: W, height: H, id: 'd-base' }),
  soft: compileImageDiff({ a: uA, b: uB, width: W, height: H, gain: 3, clip: false, palette: P13, id: 'd-soft' }),
  hard: compileImageDiff({ a: uA, b: uB, width: W, height: H, gain: 40, clip: 200, palette: P4, id: 'd-hard' }),
};
let fail = 0; const say = (ok, line) => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${line}`); };

// refusals, in Node
const bad = [{ gain: 2.5 }, { gain: 0 }, { palette: P13.slice(0, 3) }, { palette: P13.slice(0, 5) }, { clip: 0 }, { clip: 256 }, { width: 0 }, { a: '' }]
  .filter((o) => { try { compileImageDiff({ a: uA, b: uB, width: W, height: H, ...o }); return true; } catch { return false; } });
say(!bad.length, `compileImageDiff refuses a fractional or zero gain, a palette of 3 or 5, a threshold of 0 or 256, a width of 0, no image${bad.length ? `: kept ${bad.map((o) => JSON.stringify(o)).join(' ')}` : ''}`);

const page = `<!doctype html><style>body { margin: 0; background: #000; } div { position: absolute; top: 0; }
${Object.values(filters).map((f) => f.css).join('\n')}
.d-soft { left: ${W}px; } .d-hard { left: ${2 * W}px; }</style>
${Object.values(filters).map((f) => f.svg + f.markup()).join('')}`;
const hashes = {};
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const name = e[0], { browser, page: p } = await open(e, { viewport: { width: 3 * W, height: H } });
  try {
    await p.setContent(page);
    const frame = () => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const shot = async () => { await frame(); await frame(); const png = PNG.sync.read(await p.screenshot({ clip: { x: 0, y: 0, width: 3 * W, height: H } }));
      const sc = png.width / (3 * W); return (x, y) => { const o = (Math.floor(y * sc) * png.width + Math.floor(x * sc)) * 4; return [png.data[o], png.data[o + 1], png.data[o + 2]]; }; };
    const judge = (px, f, k, a, b) => { let off = 0, lsb = 0, h = 2166136261, first = null;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const got = px(k * W + x, y), want = f.model(a(x, y), b(x, y), x, y), d = Math.max(...got.map((v, i) => Math.abs(v - want[i])));
        if (d) { off++; first ??= `(${x}, ${y}) ${got} want ${want}`; } lsb = Math.max(lsb, d); for (const v of got) h = Math.imul(h ^ v, 16777619) >>> 0; }
      return { off, lsb, hash: h.toString(16), first }; };
    const px = await shot();
    Object.values(filters).forEach((f, k) => { const r = judge(px, f, k, A, B), label = Object.keys(filters)[k];
      (hashes[label] ??= {})[name] = r.hash;
      say(!r.off, `${name} ${label} (${f.primitives} primitives): ${W * H - r.off} of ${W * H} pixels the model's bytes, worst ${r.lsb} off${r.first ? `, first ${r.first}` : ''}, hash ${r.hash}`); });
    // B swapped twice in one task, then painted; then back
    await p.evaluate(([b1, b2]) => { const im = document.querySelector('#d-base feImage[result="b"]'); im.setAttribute('href', b1); im.setAttribute('href', b2); }, [uB, uC]);
    const r1 = judge(await shot(), filters.base, 0, A, C);
    await p.evaluate((b) => document.querySelector('#d-base feImage[result="b"]').setAttribute('href', b), uB);
    const r2 = judge(await shot(), filters.base, 0, A, B);
    say(!r1.off && !r2.off, `${name} base after B changes twice in one task, then back: ${W * H - r1.off} and ${W * H - r2.off} of ${W * H}${r1.first || r2.first ? `, first ${r1.first ?? r2.first}` : ''}`);
    const idle = await p.evaluate(() => document.getAnimations().length);
    say(idle === 0, `${name}: ${idle} animations on the page`);
  } finally { await browser.close(); }
}
for (const [label, h] of Object.entries(hashes)) { const set = new Set(Object.values(h)); say(set.size === 1, `${label}: ${set.size === 1 ? 'one hash' : 'different hashes'} across ${Object.keys(h).join(', ')} (${[...set].join(' ')})`); }
process.exit(fail ? 1 : 0);
