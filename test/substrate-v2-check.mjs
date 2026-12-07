// Three-engine check for the composable color substrate additions:
//   1. .gamut-pipe 4-slot @layer same-element composition (okhsl -> fit-srgb -> readable-text, 4-stage tint/cvd/fit/text,
//      omitted-slot pass-through, .gamut-pipe-from-out chaining, and standalone gamutant-fn.css)
//   2. filters/shaders.css zero-SVG 1-<div> GPU color shaders (gain, affine grade, split-tone, WebKit-safe tint on #fff,
//      grade-full with luminance mask, and green broadcast swizzle) within <= 2 LSB across all 3 engines
//   3. compilePixelFeedback() (67-prim 0-diamond GPU stats + 64-bit Mask-First DAC -> live WCAG ink & OKLCH accent in 0 frames)
// Usage: node test/substrate-v2-check.mjs [--engines=Chrome,WebKit,Firefox]
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { pick, open } from './engines.mjs';
import { compilePixelFeedback } from '../dist/compiler/filters.mjs';
import { evalPixelFeedbackJs } from '../src/modules/pixel-feedback.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const allCss = read('dist/gamutant-all.css');
const fnCss = read('dist/fn/gamutant-fn.css');
const shadersCss = read('dist/filters/shaders.css');

// ---- Minimal PNG encode/decode helpers (node:zlib only) for zero-SVG shader pixel verification ----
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
function readPngRgb(buf, x, y) {
  let off = 8, w = 0, bitDepth = 8, colorType = 6;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = (colorType === 6 ? 4 : colorType === 2 ? 3 : 1) * (bitDepth / 8);
  const stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const recon = Buffer.alloc((y + 1) * stride);
  for (let row = 0; row <= y; row++) {
    const f = raw[row * (stride + 1)], src = row * (stride + 1) + 1, dst = row * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? recon[dst + i - bpp] : 0;
      const b = row > 0 ? recon[dst - stride + i] : 0;
      const c = row > 0 && i >= bpp ? recon[dst - stride + i - bpp] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      recon[dst + i] = (raw[src + i] + p) & 255;
    }
  }
  const idx = y * stride + x * bpp;
  return [recon[idx], recon[idx + 1], recon[idx + 2]];
}

const PATCHES = [[0, 0, 0], [32, 48, 80], [128, 128, 128], [220, 50, 40], [40, 200, 70], [45, 90, 230], [255, 255, 255]];
const PW = 16, PH = 16, W = PATCHES.length * PW;
function makeChartPng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(PH, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((W * 4 + 1) * PH);
  for (let y = 0; y < PH; y++) {
    const row = y * (W * 4 + 1); raw[row] = 0;
    for (let x = 0; x < W; x++) {
      const [r, g, b] = PATCHES[Math.floor(x / PW)], o = row + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  return 'data:image/png;base64,' + Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
const CHART_URI = makeChartPng();

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const toByte = (v) => Math.round(255 * clamp01(v));
const norm = (c) => c.map((v) => v / 255);
const lum = ([r, g, b]) => 0.3 * r + 0.59 * g + 0.11 * b;
const lum709 = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const clipColor = (c) => {
  const l = lum(c), n = Math.min(...c), x = Math.max(...c);
  let [r, g, b] = c;
  if (n < 0) { r = l + ((r - l) * l) / (l - n); g = l + ((g - l) * l) / (l - n); b = l + ((b - l) * l) / (l - n); }
  if (x > 1) { r = l + ((r - l) * (1 - l)) / (x - l); g = l + ((g - l) * (1 - l)) / (x - l); b = l + ((b - l) * (1 - l)) / (x - l); }
  return [clamp01(r), clamp01(g), clamp01(b)];
};
const setLum = (c, l) => { const d = l - lum(c); return clipColor([c[0] + d, c[1] + d, c[2] + d]); };

const parseSrgb = (s) => {
  const m = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/);
  if (m) return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255, m[4] === undefined ? 1 : Number(m[4])];
  const c = s.match(/color\(\s*srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)(?:\s*\/\s*([-\d.e]+))?/);
  return c ? [Number(c[1]), Number(c[2]), Number(c[3]), c[4] === undefined ? 1 : Number(c[4])] : null;
};
const wcagRatio = (a, b) => {
  const lin = (u) => (u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
  const ya = 0.2126 * lin(clamp01(a[0])) + 0.7152 * lin(clamp01(a[1])) + 0.0722 * lin(clamp01(a[2]));
  const yb = 0.2126 * lin(clamp01(b[0])) + 0.7152 * lin(clamp01(b[1])) + 0.0722 * lin(clamp01(b[2]));
  return (Math.max(ya, yb) + 0.05) / (Math.min(ya, yb) + 0.05);
};

// Default 4-corner scenes of compilePixelFeedback()
const PF_SCENES = [
  { name: 'dark-blue', sx: 0, sy: 0, blocks: [[16, 28, 64], [24, 48, 96], [12, 20, 48], [56, 84, 152]] },
  { name: 'warm-sand', sx: 1, sy: 0, blocks: [[232, 204, 160], [248, 228, 192], [208, 168, 112], [176, 132, 88]] },
  { name: 'emerald-magenta', sx: 0, sy: 1, blocks: [[0, 232, 136], [232, 24, 200], [16, 252, 184], [248, 40, 168]] },
  { name: 'high-contrast-bw', sx: 1, sy: 1, blocks: [[8, 8, 8], [12, 12, 12], [248, 248, 248], [16, 16, 16]] },
];
function sceneOracle({ blocks }) {
  const rgba = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    let c = blocks[0];
    if (x >= 8 && y < 8) c = blocks[1];
    else if (x >= 8 && y >= 8) c = blocks[2];
    else if (x < 8 && y >= 12) c = blocks[3];
    const i = (y * 16 + x) * 4;
    rgba[i] = c[0]; rgba[i + 1] = c[1]; rgba[i + 2] = c[2]; rgba[i + 3] = 255;
  }
  return evalPixelFeedbackJs(rgba, 16, 16);
}

const pf = compilePixelFeedback({ id: 'pf' });
let fail = 0;
const check = (ok, msg) => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); };
check(pf.primitives <= 67 && pf.outProps.length === 8, `compilePixelFeedback(): ${pf.primitives} prims, ${pf.outProps.length} props, ${pf.bytes} B`);

for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const { browser, page } = await open(e);
  try {
    // ---- 1. .gamut-pipe 4-slot @layer same-element composition + standalone gamutant-fn.css ----
    await page.setContent(`<!doctype html><style>${allCss}</style>
      <div style="--gamut-target: display-p3">
        <button id="p1" class="gamut-okhsl gamut-pipe gamut-s1-fit-srgb gamut-s2-readable-text"
          style="--gamut-okhsl-h:145;--gamut-okhsl-s:0.95;--gamut-okhsl-l:0.65;background:var(--gamut-pipe-out);color:var(--gamut-text)">A</button>
        <button id="p2" class="gamut-okhsl gamut-pipe gamut-s1-tint gamut-s2-cvd-deutan gamut-s3-fit-srgb gamut-s4-readable-text"
          style="--gamut-okhsl-h:20;--gamut-okhsl-s:0.95;--gamut-okhsl-l:0.55;--gamut-pipe-amount:15%;--gamut-severity:1;--gamut-ratio:7;background:var(--gamut-pipe-out);color:var(--gamut-text)">B</button>
      </div>
      <div id="p3" class="gamut-pipe gamut-s1-fit-srgb gamut-s3-readable-text"
        style="--gamut-in:color(display-p3 1 0.1 0.05);background:var(--gamut-pipe-out);color:var(--gamut-text)">C</div>
      <div id="p4" class="gamut-fit-screen gamut-pipe gamut-pipe-from-out gamut-s1-alpha gamut-s2-readable-text"
        style="--gamut-in:oklch(0.72 0.35 145);--gamut-alpha-value:0.5;background:var(--gamut-pipe-out);color:var(--gamut-text)">D</div>
      <div id="p5" class="gamut-pipe gamut-s1-adapt-d50 gamut-s2-relight-a gamut-s3-fit-srgb gamut-s4-readable-text"
        style="--gamut-in:rgb(60 120 210);background:var(--gamut-pipe-out);color:var(--gamut-text)">E</div>
      <div id="p5-ad" class="gamut-pipe gamut-s1-adapt-d50" style="--gamut-in:rgb(60 120 210);background:var(--gamut-pipe-out)"></div>
      <div id="ref-ad" class="gamut-adapt" style="--gamut-in:rgb(60 120 210);background:var(--gamut-out)"></div>
      <div id="p5-ada" class="gamut-pipe gamut-s1-adapt-a" style="--gamut-in:rgb(60 120 210);background:var(--gamut-pipe-out)"></div>
      <div id="ref-ada" class="gamut-adapt gamut-adapt-to-a" style="--gamut-in:rgb(60 120 210);background:var(--gamut-out)"></div>
      <div id="p5-rl" class="gamut-pipe gamut-s1-relight-a" style="--gamut-in:rgb(60 120 210);background:var(--gamut-pipe-out)"></div>
      <div id="ref-rl" class="gamut-relight gamut-relight-a" style="--gamut-in:rgb(60 120 210);background:var(--gamut-out)"></div>
      <div id="p5-rlf" class="gamut-pipe gamut-s1-relight-fl11" style="--gamut-in:rgb(60 120 210);background:var(--gamut-pipe-out)"></div>
      <div id="ref-rlf" class="gamut-relight gamut-relight-fl11" style="--gamut-in:rgb(60 120 210);background:var(--gamut-out)"></div>
      <div id="p5-cp" class="gamut-pipe gamut-s1-cvd-protan" style="--gamut-in:rgb(210 60 40);background:var(--gamut-pipe-out)"></div>
      <div id="ref-cp" class="gamut-cvd-sim gamut-cvd-sim-protan" style="--gamut-in:rgb(210 60 40);background:var(--gamut-out)"></div>
      <div id="p5-ct" class="gamut-pipe gamut-s1-cvd-tritan" style="--gamut-in:rgb(60 180 210);background:var(--gamut-pipe-out)"></div>
      <div id="ref-ct" class="gamut-cvd-sim gamut-cvd-sim-tritan" style="--gamut-in:rgb(60 180 210);background:var(--gamut-out)"></div>
      <div id="p5-sh" class="gamut-pipe gamut-s1-shade" style="--gamut-in:rgb(200 120 60);--gamut-pipe-amount:30%;background:var(--gamut-pipe-out)"></div>
      <div id="ref-sh" style="background:color-mix(in oklab,black 30%,rgb(200 120 60))"></div>
      <div id="p6-a5" class="gamut-pipe gamut-s1-fit-srgb" style="--gamut-in:oklch(0.75 0.35 145 / 0.5);background:var(--gamut-pipe-out)"></div>
      <div id="p6-a0" class="gamut-pipe gamut-s1-fit-srgb" style="--gamut-in:oklch(0.75 0.35 145 / 0);background:var(--gamut-pipe-out)"></div>
      <div id="p6-outer" class="gamut-pipe gamut-s1-tint" style="--gamut-in:rgb(20 60 220);background:var(--gamut-pipe-out)">
        <div id="p6-inner" class="gamut-pipe gamut-s1-fit-srgb" style="--gamut-in:color(display-p3 1 0.1 0.05);background:var(--gamut-pipe-out)"></div>
      </div>
      <div id="ref-fit" class="gamut-fit-screen" style="--gamut-in:oklch(0.72 0.35 145);background:var(--gamut-out)"></div>
      <i id="pr"></i>`);
    const pipeRes = await page.evaluate(() => {
      const p = document.getElementById('pr');
      const toSrgb = (c) => { p.style.color = `color(from ${c} srgb r g b / alpha)`; return getComputedStyle(p).color; };
      const rd = (id) => {
        const cs = getComputedStyle(document.getElementById(id));
        return { bg: toSrgb(cs.backgroundColor), fg: toSrgb(cs.color) };
      };
      return {
        p1: rd('p1'), p2: rd('p2'), p3: rd('p3'), p4: rd('p4'), p5: rd('p5'),
        pairs: [
          ['adapt-d50', rd('p5-ad').bg, rd('ref-ad').bg],
          ['adapt-a', rd('p5-ada').bg, rd('ref-ada').bg],
          ['relight-a', rd('p5-rl').bg, rd('ref-rl').bg],
          ['relight-fl11', rd('p5-rlf').bg, rd('ref-rlf').bg],
          ['cvd-protan', rd('p5-cp').bg, rd('ref-cp').bg],
          ['cvd-tritan', rd('p5-ct').bg, rd('ref-ct').bg],
          ['shade', rd('p5-sh').bg, rd('ref-sh').bg],
        ],
        p6a5: rd('p6-a5').bg, p6a0: rd('p6-a0').bg, p6in: rd('p6-inner').bg,
        refFit: rd('ref-fit').bg,
      };
    });
    const r1bg = parseSrgb(pipeRes.p1.bg), r1fg = parseSrgb(pipeRes.p1.fg);
    const r2bg = parseSrgb(pipeRes.p2.bg), r2fg = parseSrgb(pipeRes.p2.fg);
    const r3bg = parseSrgb(pipeRes.p3.bg), r3fg = parseSrgb(pipeRes.p3.fg);
    const r4bg = parseSrgb(pipeRes.p4.bg), rRef = parseSrgb(pipeRes.refFit);
    const r5bg = parseSrgb(pipeRes.p5.bg), r5fg = parseSrgb(pipeRes.p5.fg);
    const r6a5 = parseSrgb(pipeRes.p6a5), r6a0 = parseSrgb(pipeRes.p6a0), r6in = parseSrgb(pipeRes.p6in);
    const inSrgb = (c) => c && c.slice(0, 3).every((v) => v >= -0.002 && v <= 1.002);
    const c1 = wcagRatio(r1bg, r1fg), c2 = wcagRatio(r2bg, r2fg), c3 = wcagRatio(r3bg, r3fg), c5 = wcagRatio(r5bg, r5fg);
    const d4 = Math.max(...[0, 1, 2].map((i) => Math.abs(r4bg[i] - rRef[i]) * 255));
    const pairErrs = pipeRes.pairs.map(([name, a, b]) => {
      const pa = parseSrgb(a), pb = parseSrgb(b);
      return [name, Math.max(...[0, 1, 2].map((i) => Math.abs(pa[i] - pb[i]) * 255))];
    });
    const worstPair = Math.max(...pairErrs.map(([, d]) => d));
    const dNest = Math.max(...[0, 1, 2].map((i) => Math.abs(r6in[i] - r3bg[i]) * 255));
    check(inSrgb(r1bg) && c1 >= 4.45 && inSrgb(r2bg) && c2 >= 6.95 && inSrgb(r3bg) && c3 >= 4.45
      && inSrgb(r5bg) && c5 >= 4.45 && d4 <= 1.0 && Math.abs(r4bg[3] - 0.5) < 0.02
      && worstPair <= 1.0 && inSrgb(r6a5) && Math.abs(r6a5[3] - 0.5) < 0.02 && r6a0[3] <= 0.01 && dNest <= 0.5,
      `${e[0]}: .gamut-pipe all 12 stages + alpha + nesting (WCAG ${c1.toFixed(2)}/${c2.toFixed(2)}/${c3.toFixed(2)}/${c5.toFixed(2)}, parity<=${worstPair.toFixed(2)}/255, a5=${r6a5[3].toFixed(2)}, a0=${r6a0[3].toFixed(2)}, nest=${dNest.toFixed(2)}/255)`);

    // Standalone gamutant-fn.css (no gamutant-all.css loaded)
    await page.setContent(`<!doctype html><style>${fnCss}</style>
      <div id="f1" style="background:rgb(1 2 3);background:--gamut-fit-screen(oklch(0.75 0.35 145), srgb)"></div>
      <div id="f2" style="opacity:0.25;opacity:calc(--gamut-delta-e(#1a73e8, #e11d48) / 100)"></div>`);
    const fnRes = await page.evaluate(() => ({
      hasFn: [...document.styleSheets[0].cssRules].some((r) => r.constructor.name === 'CSSFunctionRule'),
      f1: getComputedStyle(document.getElementById('f1')).backgroundColor,
      f2: parseFloat(getComputedStyle(document.getElementById('f2')).opacity),
    }));
    if (fnRes.hasFn) {
      check(fnRes.f1 !== 'rgb(1, 2, 3)' && fnRes.f2 > 0.35 && fnRes.f2 < 0.75,
        `${e[0]}: standalone gamutant-fn.css evaluates --gamut-fit-screen (${fnRes.f1}) and --gamut-delta-e (${(fnRes.f2 * 100).toFixed(2)}) with 0 class sheet`);
    } else {
      check(fnRes.f1 === 'rgb(1, 2, 3)' && Math.abs(fnRes.f2 - 0.25) < 0.01,
        `${e[0]}: standalone gamutant-fn.css preserves fallback cleanly where @function does not parse`);
    }

    // ---- 2. filters/shaders.css zero-SVG 1-<div> GPU color shaders ----
    await page.setViewportSize({ width: 200, height: 200 });
    const shaderHtml = `<!doctype html><style>
      *{margin:0;padding:0;box-sizing:border-box}
      body{background:#000}
      ${shadersCss}
      .sh{width:${W}px;height:${PH}px;background-size:${W}px ${PH}px;background-repeat:no-repeat;mask-size:${W}px ${PH}px;mask-repeat:no-repeat;--gamut-img:url("${CHART_URI}")}
    </style>
    <div id="s-gain" class="sh gamut-css-gain" style="--gamut-gain-r:1.35;--gamut-gain-g:0.85;--gamut-gain-b:0.6"></div>
    <div id="s-grade" class="sh gamut-css-grade" style="--gamut-gain:1.4;--gamut-bias:-0.2"></div>
    <div id="s-split" class="sh gamut-css-split-tone" style="--gamut-shadows:#1e3a5f;--gamut-highlights:#f59e0b;--gamut-split-amt:0.45"></div>
    <div id="s-tint" class="sh gamut-css-tint" style="--gamut-tint:rgb(100 180 240)"></div>
    <div id="s-full" class="sh gamut-css-grade-full" style="--gamut-gain:1.15;--gamut-bias:0.08;--gamut-shadows:#1e3a5f;--gamut-highlights:#f59e0b;--gamut-split-amt:0.4;--gamut-mask-alpha:0.85"></div>
    <div id="s-swiz" class="sh gamut-css-swizzle-g"></div>`;
    await page.setContent(shaderHtml);
    const svgCount = await page.evaluate(() => document.querySelectorAll('svg').length);
    const shot = await page.screenshot({ clip: { x: 0, y: 0, width: W, height: PH * 6 } });
    const oracles = [
      (rgb) => norm(rgb).map((v, i) => toByte(v * [1.35, 0.85, 0.6][i])),
      (rgb) => norm(rgb).map((v) => toByte(v * 1.4 - 0.2)),
      (rgb) => {
        const b = norm(rgb), lo = norm([0x1e, 0x3a, 0x5f]).map((c) => 0.45 * c), hi = norm([0xf5, 0x9e, 0x0b]).map((c) => 1 - 0.45 * (1 - c));
        return b.map((v, i) => toByte((v + lo[i] - v * lo[i]) * hi[i]));
      },
      (rgb) => setLum(norm([100, 180, 240]), lum(norm(rgb))).map(toByte),
      (rgb) => {
        const aff = norm(rgb).map((v) => clamp01(v * 1.15 + 0.08));
        const lo = norm([0x1e, 0x3a, 0x5f]).map((c) => 0.4 * c), hi = norm([0xf5, 0x9e, 0x0b]).map((c) => 1 - 0.4 * (1 - c));
        const y = lum709(norm(rgb)) * 0.85;
        return aff.map((v, i) => toByte(clamp01((v + lo[i] - v * lo[i]) * hi[i]) * y));
      },
      (rgb) => [rgb[1], rgb[1], rgb[1]],
    ];
    let maxShaderErr = 0;
    for (let row = 0; row < oracles.length; row++) {
      for (let pi = 0; pi < PATCHES.length; pi++) {
        const got = readPngRgb(shot, pi * PW + 8, row * PH + 8);
        const exp = oracles[row](PATCHES[pi]);
        for (let c = 0; c < 3; c++) maxShaderErr = Math.max(maxShaderErr, Math.abs(got[c] - exp[c]));
      }
    }
    check(svgCount === 0 && maxShaderErr <= 2,
      `${e[0]}: filters/shaders.css 6 zero-SVG shaders x ${PATCHES.length} patches (svg=${svgCount}, maxErr=${maxShaderErr} LSB <= 2)`);

    // ---- 3. compilePixelFeedback() 0-frame GPU stats + 64-bit DAC -> CSS tokens ----
    await page.setViewportSize({ width: 400, height: 120 });
    await page.setContent(`<!doctype html><style>*{margin:0;padding:0;box-sizing:border-box}${pf.css}</style>${pf.wrap('<span id="t">T</span>')}`);
    let maxRgbErr = 0, maxLumaErr = 0, maxCdfErr = 0, inkOk = 0, medOk = 0;
    for (const sc of PF_SCENES) {
      const exp = sceneOracle(sc);
      const got = await page.evaluate(({ sx, sy }) => {
        const host = document.querySelector('.pf-host');
        host.style.setProperty('--pf-sx', String(sx));
        host.style.setProperty('--pf-sy', String(sy));
        const cs = getComputedStyle(document.querySelector('.pf-out'));
        const num = (p) => parseFloat(cs.getPropertyValue(p));
        return {
          r: num('--gamut-img-r'), g: num('--gamut-img-g'), b: num('--gamut-img-b'),
          minY: num('--gamut-img-min-y'), maxY: num('--gamut-img-max-y'),
          cdf64: num('--gamut-img-cdf64'), cdf128: num('--gamut-img-cdf128'), cdf192: num('--gamut-img-cdf192'),
          dark: num('--gamut-wcag-dark'), med: num('--gamut-median-bright'),
          anims: document.getAnimations().length,
        };
      }, { sx: sc.sx, sy: sc.sy });
      maxRgbErr = Math.max(maxRgbErr, Math.abs(got.r - exp.r), Math.abs(got.g - exp.g), Math.abs(got.b - exp.b));
      maxLumaErr = Math.max(maxLumaErr, Math.abs(got.minY - exp.minY), Math.abs(got.maxY - exp.maxY));
      maxCdfErr = Math.max(maxCdfErr, Math.abs(got.cdf64 - exp.cdf64), Math.abs(got.cdf128 - exp.cdf128), Math.abs(got.cdf192 - exp.cdf192));
      if ((got.dark === 1) === exp.inkIsWhite) inkOk++;
      if ((got.med === 1) === (exp.cdf128 >= 128)) medOk++;
    }
    check(maxRgbErr === 0 && maxLumaErr <= 2 && maxCdfErr <= 2 && inkOk === 4 && medOk === 4,
      `${e[0]}: compilePixelFeedback() 4/4 live scenes in 0 frames (rgbErr=${maxRgbErr}, lumaErr=${maxLumaErr}, cdfErr=${maxCdfErr}, ink=${inkOk}/4, med=${medOk}/4)`);
  } finally {
    await browser.close();
  }
}

process.exit(fail ? 1 : 0);
