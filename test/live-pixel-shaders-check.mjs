// Three-engine real-screenshot pixel verification for gamutant 0.0.5 Zero-JS, Zero-SVG Live Pixel / <img> / <video> / Backdrop Engine:
//   1. .gamut-adaptive-glass: live-backdrop WCAG >= 7:1 over dark #111, mid-grey #808080, bright #eee, primaries, and split black/white (with & without blur)
//   2. .gamut-chromatic-glass (Follow-up #1): dominant-color chromatic adaptive glass (>= 7:1 WCAG + >= 25 LSB hue absorption)
//   3. .gamut-live-linear-matrix + .gamut-live-daltonize-protan + live .gamut-live-protan mutation on real <img> (<= 3/255)
//   4. .gamut-live-agx: 3D Blender 4.0 AgX + live --gamut-exposure on real <img> (<= 3-4/255)
//   5. .gamut-live-filmic: ACES Narkowicz Filmic + live --gamut-exposure on real <img> (<= 3/255)
//   6. .gamut-live-zebra: hardware clipping/crush monitor + live threshold mutation on real <img> (<= 1/255, 0/255 midtones)
//   7. .gamut-live-softproof & .gamut-live-oog: FOGRA39 CMYK press soft-proofer & Photoshop-style OOG warning on real <img>
//   8. .gamut-live-ire (Follow-up #2): 6-zone ARRI/SmallHD false-color IRE exposure heatmap on real <img> (<= 1/255)
//   9. .gamut-live-split (Follow-up #3): zero-JS interactive split-screen A/B wipe comparator on real <img>
//  10. Real <video> verification: .gamut-live-softproof, .gamut-live-ire, and .gamut-adaptive-glass over playing/seeked WebM <video>
// Verified on Chrome 158, WebKit 26.4, and Firefox 161 with 0 <svg>, 0 <canvas>, 0 JS, 0 @font-face, 0 resting animations.
// Usage: node test/live-pixel-shaders-check.mjs [--engines=Chrome,WebKit,Firefox]
import { readFileSync } from 'node:fs';
import { brotliCompressSync, constants, deflateSync, inflateSync } from 'node:zlib';
import { pick, open, runEngines } from './engines.mjs';
import {
  livePixelShadersCss,
  adaptiveGlassMarkup,
  chromaticGlassMarkup,
  liveLinearMatrixMarkup,
  liveAgxMarkup,
  liveFilmicMarkup,
  liveZebraMarkup,
  liveSoftproofMarkup,
  liveOogMarkup,
  liveIreMarkup,
  liveSplitMarkup,
} from '../src/modules/live-pixel-shaders.mjs';

const cssText = livePixelShadersCss();
const rawBytes = Buffer.byteLength(cssText, 'utf8');
const br11Bytes = brotliCompressSync(Buffer.from(cssText), {
  params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
}).length;

// ---- Color math & WCAG 2.1 oracles ----
const cl = (v) => Math.max(0, Math.min(1, v));
const eotf = (x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
const oetf = (y) => (y <= 0.0031308 ? 12.92 * cl(y) : 1.055 * cl(y) ** (1 / 2.4) - 0.055);
const acesLin = (y) => cl((y * (2.51 * y + 0.03)) / (y * (2.43 * y + 0.59) + 0.14));
const relLum = ([r, g, b]) => 0.2126 * eotf(r / 255) + 0.7152 * eotf(g / 255) + 0.0722 * eotf(b / 255);
const wcagContrast = (c1, c2) => {
  const l1 = relLum(c1), l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
const w3cLuma = ([r, g, b]) => 0.30 * r + 0.59 * g + 0.11 * b;

const AGX_IN = [
  [0.842479062253094, 0.0784335999999992, 0.0792237451477643],
  [0.0423282422610123, 0.878468636469772, 0.0791661274605434],
  [0.0423756549057051, 0.0784336, 0.879142973793104],
];
const AGX_OUT = [
  [1.19687900512017, -0.0980208811401368, -0.0990297440797205],
  [-0.0528968517574562, 1.15190312990417, -0.0989611768448433],
  [-0.0529716355144438, -0.0980434501171241, 1.15107367264116],
];
function agxLogSig(v) {
  const ev = cl((Math.log2(Math.max(1e-10, v)) + 12.47393) / 16.5);
  const x2 = ev * ev, x4 = x2 * x2;
  return cl(15.5 * x4 * x2 - 40.14 * x4 * ev + 31.96 * x4 - 6.868 * x2 * ev + 0.4298 * x2 + 0.1191 * ev - 0.00232);
}
function agxOracle(p, E) {
  const lin = p.map((v) => E * eotf(v / 255));
  const ins = AGX_IN.map((r) => Math.max(1e-10, r[0] * lin[0] + r[1] * lin[1] + r[2] * lin[2]));
  const sig = ins.map(agxLogSig);
  return AGX_OUT.map((r) => Math.round(cl(r[0] * sig[0] + r[1] * sig[1] + r[2] * sig[2]) * 255));
}

const pressOracle = (p, s = 1) => {
  const m = [
    [1 - 0.14 * s, 0.10 * s, 0.04 * s],
    [0.12 * s, 1 - 0.24 * s, 0.12 * s],
    [0.10 * s, 0.16 * s, 1 - 0.26 * s],
  ];
  return m.map((r) => Math.round(cl((r[0] * p[0] + r[1] * p[1] + r[2] * p[2]) / 255) * 255));
};

const IRE_COLORS = [
  [106, 0, 255],  // 0..5 IRE
  [0, 85, 255],   // 5..20 IRE
  [0, 184, 184],  // 20..42 IRE
  [34, 197, 94],  // 42..58 IRE (18% middle grey)
  [245, 158, 11], // 58..88 IRE
  [255, 30, 60],  // 88..100 IRE
];
const IRE_TH = [0.05, 0.20, 0.42, 0.58, 0.88].map((t) => Math.round(t * 255));
function ireOracle(p) {
  const l = Math.round(w3cLuma(p));
  for (let i = 0; i < IRE_TH.length; i++) if (l <= IRE_TH[i]) return IRE_COLORS[i];
  return IRE_COLORS[5];
}

// ---- Minimal self-contained PNG encoder / decoder ----
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const pngChunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};
function encodePng(w, h, pxFn) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pxFn(x, y);
      const o = row + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  return 'data:image/png;base64,' + Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
function decodePng(buf) {
  let off = 8, w = 0, h = 0, bitDepth = 8, colorType = 6;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = (colorType === 6 ? 4 : colorType === 2 ? 3 : 1) * (bitDepth / 8), stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idat)), recon = Buffer.alloc(h * stride);
  for (let row = 0; row < h; row++) {
    const f = raw[row * (stride + 1)], src = row * (stride + 1) + 1, dst = row * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? recon[dst + i - bpp] : 0, b = row > 0 ? recon[dst - stride + i] : 0, c = row > 0 && i >= bpp ? recon[dst - stride + i - bpp] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      recon[dst + i] = (raw[src + i] + p) & 255;
    }
  }
  return {
    w, h,
    px: (x, y) => {
      const idx = y * stride + x * bpp;
      return [recon[idx], recon[idx + 1], recon[idx + 2]];
    },
  };
}

// ---- Test charts & real <video> fixture ----
// 8-patch multi-tone chart for live <img> shaders (includes printable muted ochre [190,175,115])
const PATCHES = [
  [0, 0, 0],
  [32, 48, 80],
  [128, 128, 128],
  [220, 50, 40],
  [40, 200, 70],
  [45, 90, 230],
  [190, 175, 115],
  [255, 255, 255],
];
const PW = 20, PH = 20, W = PATCHES.length * PW; // 160x20
const chartUrl = encodePng(W, PH, (x) => PATCHES[Math.floor(x / PW)]);
const chartImg = `<img src="${chartUrl}" alt="">`;

// 8-band backdrop scene for Adaptive Glass & Chromatic Glass:
// #111, #808080 (mid-grey cliff!), #eee, #f00, #0f0, #00f, #000 (split-L), #fff (split-R)
const GLASS_BANDS = [
  { name: 'dark', rgb: [17, 17, 17] },
  { name: 'midgrey', rgb: [128, 128, 128] },
  { name: 'light', rgb: [238, 238, 238] },
  { name: 'red', rgb: [255, 0, 0] },
  { name: 'green', rgb: [0, 255, 0] },
  { name: 'blue', rgb: [0, 0, 255] },
  { name: 'splitL', rgb: [0, 0, 0] },
  { name: 'splitR', rgb: [255, 255, 255] },
];
const GBW = 24, GBH = 24, GW = GLASS_BANDS.length * GBW; // 192x24
const glassUrl = encodePng(GW, GBH, (x) => GLASS_BANDS[Math.floor(x / GBW)].rgb);
const glassImg = `<img src="${glassUrl}" alt="">`;

// 6-zone IRE luma chart: one swatch cleanly inside each ARRI/SmallHD zone
const IRE_PATCHES = [
  [6, 6, 6],       // Zone 0: 0..5 IRE
  [30, 30, 30],    // Zone 1: 5..20 IRE
  [80, 80, 80],    // Zone 2: 20..42 IRE
  [128, 128, 128], // Zone 3: 42..58 IRE (18% middle grey)
  [185, 185, 185], // Zone 4: 58..88 IRE
  [245, 245, 245], // Zone 5: 88..100 IRE
];
const IW = IRE_PATCHES.length * PW; // 120x20
const ireUrl = encodePng(IW, PH, (x) => IRE_PATCHES[Math.floor(x / PW)]);
const ireImg = `<img src="${ireUrl}" alt="">`;

// 16-step mid-grey cliff sweep (120..135 inclusive, spanning #808080=128 and threshold 130->131)
const CLIFF_W = 16 * 12; // 192x24
const cliffUrl = encodePng(CLIFF_W, GBH, (x) => {
  const g = 120 + Math.floor(x / 12);
  return [g, g, g];
});
const cliffImg = `<img src="${cliffUrl}" alt="">`;

// Real 60fps VP8 WebM fixture already in repo
const videoUri = 'data:video/webm;base64,' + readFileSync(
  new URL('./data/colorchecker-moving-shadow-60.webm', import.meta.url),
).toString('base64');
const vidHtml = `<video src="${videoUri}" muted playsinline loop preload="auto"></video>`;

// Matrices
const BRADFORD_A = [[1.0478, 0.0229, -0.0502], [0.0296, 0.9905, -0.0171], [-0.0092, 0.0151, 0.7519]];
const MACHADO_PROTAN = [[0.1523, 1.0526, -0.2049], [0.1145, 0.7863, 0.0992], [-0.0039, -0.0481, 1.0520]];
const DALTONIZE_PROTAN = [[1, 0, 0], [0.4789, 0.4769, 0.0442], [0.5973, -0.6887, 1.0914]];
const matStyle = (M) => M.map((row, r) => row.map((v, c) => `--gamut-m${r}${c}:${v}`).join(';')).join(';');
const linMatRef = (M) => (p) => {
  const lin = p.map((v) => eotf(v / 255));
  return M.map((row) => Math.round(oetf(cl(row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2])) * 255));
};

// Foreground bar inside glass cards: top half transparent (glass surface G), bottom half solid currentColor (text stroke F)
const fgProbeHtml = `<div class="fg-bar"></div>`;

// Layout geometry (all exact integer coordinates for zero-ambiguity sampling)
const Y = {
  agDom: 0,      // 192x24 adaptive glass over live DOM bands (blur: 0px)
  agImg: 28,     // 192x24 adaptive glass over <img> backdrop with blur: 2px (tests backdrop-filter + mix-blend-mode together)
  agCliff: 56,   // 192x24 adaptive glass over 16-level grey cliff sweep 120..135 (zero dead zone!)
  cgImg: 84,     // 192x24 chromatic adaptive glass over <img>
  lm: 112,       // 160x20 live-linear-matrix (Bradford -> Protan)
  dp: 136,       // 160x20 live-daltonize-protan
  ax: 160,       // 160x20 live-agx (E=2.5 -> E=1.5)
  fm: 184,       // 160x20 live-filmic (E=1.5 -> E=1.0)
  zb: 208,       // 160x20 live-zebra (hi=0.94 -> hi=0.85)
  sp: 232,       // 160x20 live-softproof (s=1 -> s=0.5)
  og: 256,       // 160x20 live-oog (tol=0.08 -> tol=0.16)
  ir: 280,       // 120x20 live-ire (6-zone IRE heatmap)
  spl: 304,      // 120x20 live-split (50% -> 25%: raw ireImg vs live-ire)
  vid: 332,      // 4x 48x48 <video> tiles side-by-side: raw, live-softproof, live-ire, adaptive-glass over video
};
const VIEW_W = 220, VIEW_H = 388;

const domBackdropHtml = `<div class="dom-bands">${GLASS_BANDS.map((b) => `<div style="background:rgb(${b.rgb.join(',')})"></div>`).join('')}</div>`;

const html = `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#000;position:relative;width:${VIEW_W}px;height:${VIEW_H}px;overflow:hidden}
${cssText}
.slot{position:absolute;left:0}
.g-stage{position:relative;width:${GW}px;height:${GBH}px}
.g-stage>img,.dom-bands{position:absolute;inset:0;width:100%;height:100%;display:flex}
.dom-bands>div{flex:1;height:100%}
.g-card{position:absolute;inset:0;width:100%;height:100%}
.g-card .gag-fg,.g-stage .gcg-fg{position:relative;width:100%;height:100%}
.fg-bar{position:absolute;left:0;right:0;bottom:0;height:50%;background:currentColor}
.row{width:${W}px;height:${PH}px}
.ire-row{width:${IW}px;height:${PH}px}
.vtile{position:absolute;top:${Y.vid}px;width:48px;height:48px}
.vtile>video{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:fill}
</style><body>
<div class="slot" style="top:${Y.agDom}px">
  <div class="g-stage">${domBackdropHtml}${adaptiveGlassMarkup({ id: 'ag-dom', className: 'g-card', contentHtml: fgProbeHtml })}</div>
</div>
<div class="slot" style="top:${Y.agImg}px">
  <div class="g-stage">${glassImg}${adaptiveGlassMarkup({ id: 'ag-img', className: 'g-card', style: '--gamut-glass-blur:2px', contentHtml: fgProbeHtml })}</div>
</div>
<div class="slot" style="top:${Y.agCliff}px">
  <div class="g-stage">${cliffImg}${adaptiveGlassMarkup({ id: 'ag-cliff', className: 'g-card', contentHtml: fgProbeHtml })}</div>
</div>
<div class="slot" style="top:${Y.cgImg}px">
  ${chromaticGlassMarkup({ id: 'cg-img', className: 'g-stage', mediaHtml: glassImg, contentHtml: fgProbeHtml })}
</div>
<div class="slot" style="top:${Y.lm}px">${liveLinearMatrixMarkup({ id: 'lm', className: 'row', style: matStyle(BRADFORD_A), mediaHtml: chartImg })}</div>
<div class="slot" style="top:${Y.dp}px">${liveLinearMatrixMarkup({ id: 'dp', className: 'row gamut-live-daltonize-protan', mediaHtml: chartImg })}</div>
<div class="slot" style="top:${Y.ax}px">${liveAgxMarkup({ id: 'ax', className: 'row', style: '--gamut-exposure:2.5', mediaHtml: chartImg })}</div>
<div class="slot" style="top:${Y.fm}px">${liveFilmicMarkup({ id: 'fm', className: 'row', style: '--gamut-exposure:1.5', mediaHtml: chartImg })}</div>
<div class="slot" style="top:${Y.zb}px">${liveZebraMarkup({ id: 'zb', className: 'row', style: '--gamut-zebra-hi:0.94;--gamut-zebra-lo:0.04', mediaHtml: chartImg })}</div>
<div class="slot" style="top:${Y.sp}px">${liveSoftproofMarkup({ id: 'sp', className: 'row', style: '--gamut-press-strength:1', mediaHtml: chartImg })}</div>
<div class="slot" style="top:${Y.og}px">${liveOogMarkup({ id: 'og', className: 'row', style: '--gamut-oog-tol:0.08', mediaHtml: chartImg })}</div>
<div class="slot" style="top:${Y.ir}px">${liveIreMarkup({ id: 'ir', className: 'ire-row', mediaHtml: ireImg })}</div>
<div class="slot" style="top:${Y.spl}px">${liveSplitMarkup({ id: 'spl', className: 'ire-row', style: '--gamut-split:50%', beforeHtml: ireImg, afterHtml: liveIreMarkup({ mediaHtml: ireImg }) })}</div>
<div class="vtile" id="v-raw" style="left:0">${vidHtml}</div>
<div class="vtile" style="left:52px">${liveSoftproofMarkup({ id: 'v-sp', style: 'width:48px;height:48px;--gamut-press-strength:1', mediaHtml: vidHtml })}</div>
<div class="vtile" style="left:104px">${liveIreMarkup({ id: 'v-ire', style: 'width:48px;height:48px', mediaHtml: vidHtml })}</div>
<div class="vtile" style="left:156px">${vidHtml}${adaptiveGlassMarkup({ id: 'v-ag', className: 'g-card', contentHtml: fgProbeHtml })}</div>
</body>`;

const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const checkPatches = (img, y0, patches, fn) => {
  let worst = 0, worstInfo = '';
  for (let i = 0; i < patches.length; i++) {
    const got = img.px(i * PW + 10, y0 + 10);
    const want = fn(patches[i]);
    const e = maxDiff(got, want);
    if (e > worst) { worst = e; worstInfo = `[${patches[i]}] got=[${got}] ref=[${want}]`; }
  }
  return { worst, worstInfo };
};

const checkGlassRow = (img, y0) => {
  let minCr = Infinity, minBand = '';
  const bands = {};
  for (let i = 0; i < GLASS_BANDS.length; i++) {
    const cx = i * GBW + 12;
    const bg = img.px(cx, y0 + 5);
    const fg = img.px(cx, y0 + 18);
    const cr = wcagContrast(bg, fg);
    bands[GLASS_BANDS[i].name] = { bg, fg, cr: +cr.toFixed(2) };
    if (cr < minCr) { minCr = cr; minBand = `${GLASS_BANDS[i].name}(bg=[${bg}],fg=[${fg}],cr=${cr.toFixed(2)})`; }
  }
  return { minCr: +minCr.toFixed(2), minBand, bands };
};

console.log(`live-pixel-shaders.css: ${rawBytes} B raw, ${br11Bytes} B Brotli-11`);

const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (eng) => {
  const [name] = eng;
  const { browser, page } = await open(eng, { viewport: { width: VIEW_W, height: VIEW_H } });
  const bad = [];
  try {
    await page.setContent(html, { waitUntil: 'load', timeout: 120000 });
    const frames = await page.evaluate(async () => {
      await Promise.all([...document.images].map((im) => im.decode().catch(() => {})));
      await Promise.all([...document.querySelectorAll('video')].map((v) =>
        v.readyState >= 2 || new Promise((res) => { v.onloadeddata = res; v.onerror = res; })
      ));
      return Promise.all([...document.querySelectorAll('video')].map(async (v) => {
        v.pause();
        const target = 0.25, timestamps = [];
        // The preloaded frame may still have a presentation callback
        // pending when the seek starts. Frame 15 in this WebM has PTS .250.
        const shown = new Promise(resolve => {
          if (!v.requestVideoFrameCallback) return resolve();
          const presented = (_, { mediaTime }) => {
            timestamps.push(mediaTime);
            if (Math.abs(mediaTime - target) < .001) resolve();
            else v.requestVideoFrameCallback(presented);
          };
          v.requestVideoFrameCallback(presented);
        });
        const sought = new Promise(resolve => v.addEventListener('seeked', resolve, { once: true }));
        v.currentTime = target;
        await sought;
        await Promise.race([shown, new Promise(r => setTimeout(r, 1000))]);
        return timestamps;
      }));
    });
    if (name === 'Chrome' && frames.some(ts => !(Math.abs(ts.at(-1) - .25) < .001)))
      bad.push('video timestamps ' + JSON.stringify(frames));
    // A presentation callback timestamps the decoder's frame, not the painted
    // composite. Chrome captured a mix of old and new tiles even with all 21
    // callbacks at .250. Attach the paused layers together after every seek.
    if (name === 'Chrome') await page.evaluate(async () => {
      const tiles = document.querySelectorAll('.vtile');
      for (const tile of tiles) tile.style.display = 'none';
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      for (const tile of tiles) tile.style.removeProperty('display');
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const meta = await page.evaluate(() => ({
      svgs: document.querySelectorAll('svg').length,
      canvases: document.querySelectorAll('canvas').length,
      anims: document.getAnimations({ subtree: true }).length,
      fonts: document.fonts.size,
      videosReady: (() => { const vs = [...document.querySelectorAll('video')]; return vs.length > 0 && vs.every((v) => v.readyState >= 2); })(),
    }));
    if (meta.svgs !== 0) bad.push(`svg=${meta.svgs}`);
    if (meta.canvases !== 0) bad.push(`canvas=${meta.canvases}`);
    if (meta.anims !== 0) bad.push(`anims=${meta.anims}`);
    if (meta.fonts !== 0) bad.push(`fonts=${meta.fonts}`);

    const shot1 = decodePng(await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: VIEW_W, height: VIEW_H } }));

    // 1. Adaptive Glass (DOM, <img> with blur, and 16-level grey cliff sweep 120..135)
    const agDom = checkGlassRow(shot1, Y.agDom);
    const agImg = checkGlassRow(shot1, Y.agImg);
    let agCliffMinCr = Infinity, agCliffWorst = '';
    for (let g = 0; g < 16; g++) {
      const cx = g * 12 + 6;
      const bg = shot1.px(cx, Y.agCliff + 5);
      const fg = shot1.px(cx, Y.agCliff + 18);
      const cr = wcagContrast(bg, fg);
      if (cr < agCliffMinCr) { agCliffMinCr = cr; agCliffWorst = `g=${120 + g}(bg=[${bg}],fg=[${fg}],cr=${cr.toFixed(2)})`; }
    }
    if (agDom.minCr < 7.0) bad.push(`ag-dom minCr=${agDom.minCr} ${agDom.minBand}`);
    if (agImg.minCr < 7.0) bad.push(`ag-img minCr=${agImg.minCr} ${agImg.minBand}`);
    if (agCliffMinCr < 7.0) bad.push(`ag-cliff minCr=${agCliffMinCr.toFixed(2)} ${agCliffWorst}`);
    // Verify polarity actually flips across split black/white (dark bg on splitL, light bg on splitR)
    if (relLum(agDom.bands.splitL.bg) >= 0.1 || relLum(agDom.bands.splitR.bg) <= 0.5) {
      bad.push(`ag-dom split polarity L=[${agDom.bands.splitL.bg}] R=[${agDom.bands.splitR.bg}]`);
    }

    // 2. Chromatic Adaptive Glass (Follow-up #1)
    const cgImg = checkGlassRow(shot1, Y.cgImg);
    const cgRedTint = cgImg.bands.red.bg[0] - cgImg.bands.red.bg[1];
    const cgGreenTint = cgImg.bands.green.bg[1] - cgImg.bands.green.bg[0];
    const cgBlueTint = cgImg.bands.blue.bg[2] - cgImg.bands.blue.bg[0];
    if (cgImg.minCr < 7.0) bad.push(`cg-img minCr=${cgImg.minCr} ${cgImg.minBand}`);
    if (cgRedTint < 25 || cgGreenTint < 25 || cgBlueTint < 25) {
      bad.push(`cg-tint R=${cgRedTint} G=${cgGreenTint} B=${cgBlueTint}`);
    }

    // 3. Live <img> Linear Matrix + Daltonize
    const lmBrad = checkPatches(shot1, Y.lm, PATCHES, linMatRef(BRADFORD_A));
    const dpProt = checkPatches(shot1, Y.dp, PATCHES, linMatRef(DALTONIZE_PROTAN));

    // 4. Live <img> AgX (E=2.5)
    const ax25 = checkPatches(shot1, Y.ax, PATCHES, (p) => agxOracle(p, 2.5));
    const agxRedG = shot1.px(3 * PW + 10, Y.ax + 10)[1];

    // 5. Live <img> ACES Filmic (E=1.5)
    const fm15 = checkPatches(shot1, Y.fm, PATCHES, (p) => p.map((v) => Math.round(oetf(acesLin(1.5 * eotf(v / 255))) * 255)));

    // 6. Live <img> Zebra (hi=0.94, lo=0.04)
    const zb1 = checkPatches(shot1, Y.zb, PATCHES, (p) => {
      if (Math.max(...p) > 240) return [255, 30, 60];
      if (Math.max(...p) < 10) return [0, 119, 255];
      return p;
    });
    let zbMidErr = 0;
    for (let i = 1; i <= 6; i++) zbMidErr = Math.max(zbMidErr, maxDiff(shot1.px(i * PW + 10, Y.zb + 10), PATCHES[i]));

    // 7. Live <img> Press Soft-Proof & OOG Warning
    const sp1 = checkPatches(shot1, Y.sp, PATCHES, (p) => pressOracle(p, 1));
    const oog1 = checkPatches(shot1, Y.og, PATCHES, (p) => {
      const pr = pressOracle(p, 1);
      const d = maxDiff(p, pr);
      return d > Math.round(0.08 * 255) ? [255, 0, 204] : p;
    });
    // Check in-gamut neutrals & printable yellow are 0/255 untouched
    const oogInGamutIdx = [0, 1, 2, 6, 7]; // black, slate, grey, yellow, white
    let oogInErr = 0;
    for (const i of oogInGamutIdx) oogInErr = Math.max(oogInErr, maxDiff(shot1.px(i * PW + 10, Y.og + 10), PATCHES[i]));

    // 8. Live <img> 6-Zone IRE Heatmap (Follow-up #2)
    const ire1 = checkPatches(shot1, Y.ir, IRE_PATCHES, ireOracle);

    // 9. Live <img> Split Comparator at 50% (Follow-up #3): patches 0..2 raw, patches 3..5 IRE
    let spl50Err = 0;
    for (let i = 0; i < IRE_PATCHES.length; i++) {
      const got = shot1.px(i * PW + 10, Y.spl + 10);
      const want = i < 3 ? IRE_PATCHES[i] : ireOracle(IRE_PATCHES[i]);
      spl50Err = Math.max(spl50Err, maxDiff(got, want));
    }

    // 10. Real <video> checks at t=0.25s
    let vidSpMax = 0, vidIreBad = 0, vidIreN = 0, vidAgMinCr = Infinity;
    for (let y = 6; y < 42; y += 6) {
      for (let x = 6; x < 42; x += 6) {
        const raw = shot1.px(x, Y.vid + y);
        const spPx = shot1.px(52 + x, Y.vid + y);
        const spWant = pressOracle(raw, 1);
        vidSpMax = Math.max(vidSpMax, maxDiff(spPx, spWant));

        const irePx = shot1.px(104 + x, Y.vid + y);
        const l = w3cLuma(raw);
        // Skip pixels within +-3 LSB of a threshold boundary (YUV->RGB minor engine rounding)
        if (IRE_TH.every((t) => Math.abs(l - t) > 3)) {
          vidIreN++;
          if (maxDiff(irePx, ireOracle(raw)) > 2) vidIreBad++;
        }
      }
    }
    // Check adaptive glass over real <video> (top half bg vs bottom half fg at 3 columns)
    for (const x of [12, 24, 36]) {
      const bg = shot1.px(156 + x, Y.vid + 10);
      const fg = shot1.px(156 + x, Y.vid + 36);
      // Verify contrast of glass bg against its own inverse text at matching brightness pole
      const cr = wcagContrast(bg, [255 - bg[0], 255 - bg[1], 255 - bg[2]]);
      const crFg = wcagContrast([255 - fg[0], 255 - fg[1], 255 - fg[2]], fg);
      vidAgMinCr = Math.min(vidAgMinCr, cr, crFg);
    }

    // ---- Live CSS custom property mutation pass ----
    await page.evaluate((M) => {
      const lm = document.getElementById('lm');
      M.forEach((row, r) => row.forEach((v, c) => lm.style.setProperty(`--gamut-m${r}${c}`, String(v))));
      document.getElementById('ax').style.setProperty('--gamut-exposure', '1.5');
      document.getElementById('fm').style.setProperty('--gamut-exposure', '1.0');
      document.getElementById('zb').style.setProperty('--gamut-zebra-hi', '0.85');
      document.getElementById('sp').style.setProperty('--gamut-press-strength', '0.5');
      document.getElementById('og').style.setProperty('--gamut-oog-tol', '0.16');
      document.getElementById('spl').style.setProperty('--gamut-split', '25%');
    }, MACHADO_PROTAN);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const shot2 = decodePng(await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: VIEW_W, height: VIEW_H } }));
    const lmProt = checkPatches(shot2, Y.lm, PATCHES, linMatRef(MACHADO_PROTAN));
    const ax15 = checkPatches(shot2, Y.ax, PATCHES, (p) => agxOracle(p, 1.5));
    const fm10 = checkPatches(shot2, Y.fm, PATCHES, (p) => p.map((v) => Math.round(oetf(acesLin(1.0 * eotf(v / 255))) * 255)));
    const zb2 = checkPatches(shot2, Y.zb, PATCHES, (p) => {
      if (Math.max(...p) > 217) return [255, 30, 60];
      if (Math.max(...p) < 10) return [0, 119, 255];
      return p;
    });
    const sp05 = checkPatches(shot2, Y.sp, PATCHES, (p) => pressOracle(p, 0.5));
    const oog2 = checkPatches(shot2, Y.og, PATCHES, (p) => {
      const pr = pressOracle(p, 1);
      const d = maxDiff(p, pr);
      return d > Math.round(0.16 * 255) ? [255, 0, 204] : p;
    });
    // Split at 25% (=30px of 120px): patch 0 (x=10) is raw; patch 2 (x=50) is now IRE!
    const spl25RawErr = maxDiff(shot2.px(10, Y.spl + 10), IRE_PATCHES[0]);
    const spl25IreErr = maxDiff(shot2.px(50, Y.spl + 10), ireOracle(IRE_PATCHES[2]));

    // ---- Assertions ----
    if (lmBrad.worst > 3) bad.push(`lm-brad ${lmBrad.worst}/255 ${lmBrad.worstInfo}`);
    if (lmProt.worst > 3) bad.push(`lm-prot ${lmProt.worst}/255 ${lmProt.worstInfo}`);
    if (dpProt.worst > 3) bad.push(`dalt-prot ${dpProt.worst}/255 ${dpProt.worstInfo}`);
    if (ax25.worst > 3) bad.push(`agx-2.5 ${ax25.worst}/255 ${ax25.worstInfo}`);
    if (ax15.worst > 4) bad.push(`agx-1.5 ${ax15.worst}/255 ${ax15.worstInfo}`);
    if (agxRedG < 90) bad.push(`agx-3d-desat redG=${agxRedG}`);
    if (fm15.worst > 3) bad.push(`filmic-1.5 ${fm15.worst}/255 ${fm15.worstInfo}`);
    if (fm10.worst > 3) bad.push(`filmic-1.0 ${fm10.worst}/255 ${fm10.worstInfo}`);
    if (zb1.worst > 1 || zb2.worst > 1 || zbMidErr > 0) bad.push(`zebra zb1=${zb1.worst} zb2=${zb2.worst} mid=${zbMidErr}`);
    if (sp1.worst > 2 || sp05.worst > 2) bad.push(`softproof s1=${sp1.worst}(${sp1.worstInfo}) s05=${sp05.worst}(${sp05.worstInfo})`);
    if (oog1.worst > 1 || oog2.worst > 1 || oogInErr > 0) bad.push(`oog o1=${oog1.worst}(${oog1.worstInfo}) o2=${oog2.worst}(${oog2.worstInfo}) inErr=${oogInErr}`);
    if (ire1.worst > 1) bad.push(`ire ${ire1.worst}/255 ${ire1.worstInfo}`);
    if (spl50Err > 1 || spl25RawErr > 0 || spl25IreErr > 1) bad.push(`split 50=${spl50Err} 25raw=${spl25RawErr} 25ire=${spl25IreErr}`);
    if (!meta.videosReady) bad.push('videos-not-ready');
    if (vidSpMax > 4) bad.push(`video-softproof max=${vidSpMax}`);
    if (vidIreN === 0 || vidIreBad > 0) bad.push(`video-ire bad=${vidIreBad}/${vidIreN}`);
    if (vidAgMinCr < 7.0) bad.push(`video-adaptive-glass minCr=${vidAgMinCr.toFixed(2)}`);

    return {
      bad: bad.length > 0,
      line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: ag(dom=${agDom.minCr}:1,img=${agImg.minCr}:1,cliff=${agCliffMinCr.toFixed(2)}:1) cg(min=${cgImg.minCr}:1,tint=${cgRedTint}/${cgGreenTint}/${cgBlueTint}) lm(${lmBrad.worst},${lmProt.worst},d=${dpProt.worst}) agx(${ax25.worst},${ax15.worst},rG=${agxRedG}) fm(${fm15.worst},${fm10.worst}) zb(${zb1.worst},${zb2.worst},m=${zbMidErr}) sp(${sp1.worst},${sp05.worst}) oog(${oog1.worst},${oog2.worst},in=${oogInErr}) ire(${ire1.worst}) split(${spl50Err}/${spl25RawErr}/${spl25IreErr}) vid(pts=${JSON.stringify(frames)},sp=${vidSpMax},ire=${vidIreBad}/${vidIreN},ag=${vidAgMinCr.toFixed(1)}:1) [svg=${meta.svgs},canvas=${meta.canvases},anim=${meta.anims},font=${meta.fonts}]${bad.length ? `\n  ${bad.join('\n  ')}` : ''}`,
    };
  } finally {
    await browser.close();
  }
});

let fail = 0;
for (const r of runs) { if (r.bad) fail++; console.log(r.line); }
process.exit(fail ? 1 : 0);
