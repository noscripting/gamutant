// Three-engine verification for .gamut-affine-live (26-prim signed +-2.0 + bias + alpha-preserving),
// .gamut-relight-live (19-prim 2x HDR 360-deg relighter), and compileOklab14 (6-stage 14-bit OKLab sRGB/P3 + live var).
// Usage: node test/gpu-filters-v2-check.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { need, open, pick, runEngines } from './engines.mjs';
import { compileOklab14, evalOklab14Js } from '../build/modules/oklab-gpu.mjs';

const { PNG } = need('pngjs');
const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const gradeSvg = read('dist/filters/grade-live.svg');
const filtersCss = read('dist/filters/filters.css');

function makeBmp(w, h, at) {
  const row = (w * 3 + 3) & ~3;
  const b = Buffer.alloc(54 + row * h);
  b.write('BM'); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, bl] = at(x, y);
      const o = 54 + (h - 1 - y) * row + x * 3;
      b[o] = bl; b[o + 1] = g; b[o + 2] = r;
    }
  }
  return `data:image/bmp;base64,${b.toString('base64')}`;
}

function makeHeightBmp(S) {
  return makeBmp(S, S, (x, y) => {
    let a;
    if (x < S / 2 && y < S / 2) a = 128; // flat: N=(0,0,1)
    else if (x >= S / 2 && y < S / 2) a = Math.min(255, 8 * (x - S / 2)); // X-ramp
    else if (x < S / 2 && y >= S / 2) a = Math.min(255, 8 * (y - S / 2)); // Y-ramp
    else a = Math.min(255, 8 * (x - S / 2) + 8 * (y - S / 2)); // XY-ramp
    return [a, a, a];
  });
}

// 16 diverse sRGB swatches for .gamut-affine-live (signed Machado deutan daltonize + bias)
const AFF_COLORS = [
  [220, 40, 40], [40, 200, 60], [50, 90, 230], [200, 180, 40],
  [180, 60, 190], [40, 190, 200], [128, 128, 128], [240, 220, 200],
  [20, 30, 50], [160, 110, 70], [90, 140, 110], [255, 128, 0],
  [0, 0, 0], [255, 255, 255], [100, 20, 80], [30, 120, 160],
];
const AFF_M = [
  [1.089098, -0.148935, 0.059837],
  [0.228390, 0.562135, 0.209475],
  [0.260292, -0.449546, 1.189254],
];
const AFF_B = [0.04, -0.02, 0.03];
const evalAffine = ([r, g, b]) => AFF_M.map((row, i) => {
  const v = row[0] * (r / 255) + row[1] * (g / 255) + row[2] * (b / 255) + AFF_B[i];
  return Math.round(Math.max(0, Math.min(1, v)) * 255);
});

// 27 colors (3x3x3 cube) for compileOklab14 sRGB + P3 + liveGainVar
const LEVELS = [0, 96, 224];
const OK_COLORS = [];
for (const r of LEVELS) for (const g of LEVELS) for (const b of LEVELS) OK_COLORS.push([r, g, b]);
const CELL = 4, COLS = 9, ROWS = 3, OK_W = COLS * CELL, OK_H = ROWS * CELL;
const OK_BMP = makeBmp(OK_W, OK_H, (x, y) => OK_COLORS[Math.floor(y / CELL) * COLS + Math.floor(x / CELL)]);
const HEIGHT_BMP = makeHeightBmp(32);

const okSrgb = compileOklab14({ width: OK_W, height: OK_H, space: 'srgb', hueDeg: 28, chromaScale: 1.15, prefix: 'ok-sr' });
const okP3 = compileOklab14({ width: OK_W, height: OK_H, space: 'display-p3', hueDeg: 0, chromaScale: 0.92, prefix: 'ok-p3' });
const okLive = compileOklab14({ width: OK_W, height: OK_H, space: 'srgb', hueDeg: 28, chromaScale: 1.15, liveGainVar: '--gamut-ok-gain', prefix: 'ok-lv' });

const affVars = AFF_M.flatMap((row, r) => row.map((v, c) => `--gamut-m${r}${c}:${v}`)).concat(AFF_B.map((v, i) => `--gamut-b${i}:${v}`)).join(';');

const html = `<!doctype html><style>
* { margin: 0; padding: 0; box-sizing: border-box; }
:root { ${affVars}; --gamut-light-az: 180deg; --gamut-light-el: 45deg; --gamut-light-r: 1.6; --gamut-light-g: 0.8; --gamut-light-b: 0.4; --gamut-ok-gain: 192; }
body { background: #000; }
${filtersCss}
${okSrgb.css}
${okP3.css}
${okLive.css}
#aff { display: grid; grid-template-columns: repeat(4, 8px); width: 32px; height: 32px; }
#aff > i { width: 8px; height: 8px; display: block; }
#aff-alpha-bg { position: relative; width: 32px; height: 16px; background: rgb(32 64 96); }
#aff-alpha { width: 32px; height: 16px; background: rgb(200 100 50 / 0.5); }
#rel { width: 32px; height: 32px; background: url("${HEIGHT_BMP}") 0 0 / 32px 32px no-repeat; image-rendering: pixelated; }
.ok-src { width: ${OK_W}px; height: ${OK_H}px; background: url("${OK_BMP}") 0 0 / ${OK_W}px ${OK_H}px no-repeat; image-rendering: pixelated; }
</style>
${gradeSvg}${okSrgb.svg}${okP3.svg}${okLive.svg}
<div id="aff" class="gamut-affine-live">${AFF_COLORS.map((c) => `<i style="background:rgb(${c.join(' ')})"></i>`).join('')}</div>
<div id="aff-alpha-bg"><div id="aff-alpha" class="gamut-affine-live"></div></div>
<div id="rel" class="gamut-relight-live"></div>
<div id="ok-sr">${okSrgb.wrap('<div class="ok-src"></div>')}</div>
<div id="ok-p3">${okP3.wrap('<div class="ok-src"></div>')}</div>
<div id="ok-lv">${okLive.wrap('<div class="ok-src"></div>')}</div>`;

await runEngines(pick(), async (eng) => {
  const s = await open(eng, { deviceScaleFactor: 1 });
  try {
    await s.page.setViewportSize({ width: 160, height: 220 });
    await s.page.setContent(html, { waitUntil: 'load' });
    await s.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const box = async (sel) => s.page.locator(sel).boundingBox();
    const snap = async (sel, w, h) => {
      const b = await box(sel);
      return PNG.sync.read(await s.page.screenshot({ clip: { x: Math.round(b.x), y: Math.round(b.y), width: w ?? Math.round(b.width), height: h ?? Math.round(b.height) } }));
    };

    // 1. .gamut-affine-live signed matrix + bias
    const affImg = await snap('#aff', 32, 32);
    let affMax = 0;
    for (let i = 0; i < AFF_COLORS.length; i++) {
      const x = (i % 4) * 8 + 4, y = Math.floor(i / 4) * 8 + 4;
      const o = (y * affImg.width + x) * 4;
      const want = evalAffine(AFF_COLORS[i]);
      affMax = Math.max(affMax, Math.abs(affImg.data[o] - want[0]), Math.abs(affImg.data[o + 1] - want[1]), Math.abs(affImg.data[o + 2] - want[2]));
    }
    // Translucent alpha preservation over rgb(32 64 96)
    const alphaImg = await snap('#aff-alpha-bg', 32, 16);
    const aO = (8 * alphaImg.width + 16) * 4;
    const fgWant = evalAffine([200, 100, 50]);
    const compWant = [32, 64, 96].map((bg, c) => Math.round(0.5 * fgWant[c] + 0.5 * bg));
    const alphaErr = Math.max(Math.abs(alphaImg.data[aO] - compWant[0]), Math.abs(alphaImg.data[aO + 1] - compWant[1]), Math.abs(alphaImg.data[aO + 2] - compWant[2]));

    // 2. .gamut-relight-live 2x HDR flat normal N=(0,0,1), L=(-0.5, 0, sqrt(0.5)) -> dot = sqrt(0.5) = 0.7071
    // R = clamp(0, 1.6 * 0.7071, 1) = 1.0 -> 255; G = 0.8 * 0.7071 = 0.5657 -> 144; B = 0.4 * 0.7071 = 0.2828 -> 72
    const relImg = await snap('#rel', 32, 32);
    const rO = (8 * relImg.width + 8) * 4;
    const relGot = [relImg.data[rO], relImg.data[rO + 1], relImg.data[rO + 2]];
    const relWant = [1.6, 0.8, 0.4].map((v) => Math.round(Math.min(1, v * Math.SQRT1_2) * 255));
    const relErr = Math.max(Math.abs(relGot[0] - relWant[0]), Math.abs(relGot[1] - relWant[1]), Math.abs(relGot[2] - relWant[2]));

    // 3. compileOklab14 sRGB, Display-P3, and live --gamut-ok-gain: 192 (192/256 = 0.75)
    const checkOk = async (sel, opts) => {
      const img = await snap(sel, OK_W, OK_H);
      let mx = 0;
      for (let i = 0; i < OK_COLORS.length; i++) {
        const cx = (i % COLS) * CELL + 2, cy = Math.floor(i / COLS) * CELL + 2;
        const o = (cy * img.width + cx) * 4;
        const want = evalOklab14Js(OK_COLORS[i][0], OK_COLORS[i][1], OK_COLORS[i][2], opts);
        mx = Math.max(mx, Math.abs(img.data[o] - want[0]), Math.abs(img.data[o + 1] - want[1]), Math.abs(img.data[o + 2] - want[2]));
      }
      return mx;
    };
    const srMax = await checkOk('#ok-sr', { space: 'srgb', hueDeg: 28, chromaScale: 1.15 });
    const p3Max = await checkOk('#ok-p3', { space: 'display-p3', hueDeg: 0, chromaScale: 0.92 });
    const lvMax = await checkOk('#ok-lv', { space: 'srgb', hueDeg: 28, chromaScale: 1.15, lmsScale: 192 / 256 });

    console.log(`PASS ${eng[0]}: affine-live=${affMax}/255 alpha=${alphaErr}/255 relight-live=${relErr}/255 oklab14(srgb=${srMax}, p3=${p3Max}, live=${lvMax})/255`);
    assert.ok(affMax <= 5, `${eng[0]} affine-live max ${affMax} > 5`);
    assert.ok(alphaErr <= 2, `${eng[0]} affine-live alpha ${alphaErr} > 2`);
    assert.ok(relErr <= 4, `${eng[0]} relight-live max ${relErr} > 4`);
    assert.ok(srMax <= 2, `${eng[0]} oklab14 srgb max ${srMax} > 2`);
    assert.ok(p3Max <= 2, `${eng[0]} oklab14 p3 max ${p3Max} > 2`);
    assert.ok(lvMax <= 3, `${eng[0]} oklab14 live max ${lvMax} > 3`);
  } finally {
    await s.close();
  }
});
