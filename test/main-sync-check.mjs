// 3-Engine Verification for main-sync pass:
//   1. WebKit 6-decimal currentColor floor scaling (mapping.mjs screen-edge/ray-trace + currentcolor-pipe.mjs)
//   2. Exact pow-corrected log() floor in slp-vectorize.mjs at power-of-2 boundaries
//   3. compilePoisson14 zero-PNG single-tile 14-bit V-cycle (0 LSB error across 1,024 pixels)
//   4. compileSpatialCnn (Conv2D+ReLU+MaxPool) & compileWhtDenoise (2D 4x4 WHT spectral shrinkage)
//   5. compileListGradient 2-row OKLab interpolation parity + compileOklab14().htmlBg() Firefox feOffset safety
// Usage: node test/main-sync-check.mjs [--engines=Chrome,WebKit,Firefox]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pick, open, runEngines } from './engines.mjs';
import { colorGraph } from '../build/modules/autodiff-color.mjs';
import { slpVectorize } from '../build/modules/slp-vectorize.mjs';
import { compileListGradient } from '../build/modules/list-gradient.mjs';
import { compileOklab14, evalOklab14Js } from '../build/modules/oklab-gpu.mjs';
import {
  compilePoisson14, evalPoisson14Js, encodeField14Svg,
  compileSpatialCnn, evalSpatialCnnJs,
  compileWhtDenoise, evalWhtDenoiseJs,
} from '../build/modules/spatial-gpu.mjs';
import { compileCurrentColorMinde3D, compileCurrentColorToneCurve } from '../build/modules/currentcolor-pipe.mjs';

const req = createRequire(import.meta.url);
const C0 = req('colorjs.io');
const Color = C0.default ?? C0;
const { PNG } = req('pngjs');

const allCss = readFileSync(new URL('../dist/gamutant-all.css', import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// Build fixtures for all 5 checks
// ---------------------------------------------------------------------------

// 1. currentColor scaled floor fixture (currentcolor-pipe Minde3D + PQ tone curve on #000 + vivid P3)
const pipeCss = compileCurrentColorMinde3D('ms-pipe', { steps: 2 });
const pqCss = compileCurrentColorToneCurve('ms-pq', { transfer: 'pq' });

// 2. slp-vectorize power-of-2 boundary fixture (values right below & on powers of 2)
const cg = colorGraph();
const [cR, cG, cB] = cg.color('--in-c');
// Chain enough ops to trigger binary32 checkpoint spilling across channels
let tR = cg.add(cg.mul(cR, 1.0), 0);
let tG = cg.add(cg.mul(cG, 1.0), 0);
let tB = cg.add(cg.mul(cB, 1.0), 0);
for (let i = 0; i < 4; i++) {
  tR = cg.add(cg.mul(tR, 0.5), cg.mul(tR, 0.5));
  tG = cg.add(cg.mul(tG, 0.5), cg.mul(tG, 0.5));
  tB = cg.add(cg.mul(tB, 0.5), cg.mul(tB, 0.5));
}
const slpProg = slpVectorize([tR, tG, tB], { prefix: '--ms-slp', selector: '.ms-slp', output: '--ms-out', inline: false });
const SLP_TESTS = [
  [0.99999, 1.0, 1.00001],
  [0.49999, 0.5, 0.24999],
  [1.99999, 2.0, 0.12499],
];

// 3. compilePoisson14 (32x32 0-PNG 14-bit V-cycle with non-zero forcing crossing BIAS14 = 8192)
const PW = 32, PH = 32, BIAS14 = 8192;
const u0 = new Uint16Array(PW * PH);
const rhs = new Int16Array(PW * PH);
for (let y = 0; y < PH; y++) {
  for (let x = 0; x < PW; x++) {
    const i = y * PW + x;
    const onBorder = x === 0 || x === PW - 1 || y === 0 || y === PH - 1;
    if (onBorder) {
      u0[i] = BIAS14;
      rhs[i] = 0;
    } else {
      u0[i] = ((x + y) & 1) ? BIAS14 + 500 : BIAS14 - 500;
      const bx = (x >> 2) * 4 + 2, by = (y >> 2) * 4 + 2;
      rhs[i] = Math.round(28 * Math.sin((2 * Math.PI * bx) / PW) * Math.sin((2 * Math.PI * by) / PH));
    }
  }
}
const poissonRef = evalPoisson14Js(u0, rhs, { width: PW, height: PH, vcycles: 1 });
const poisson = compilePoisson14({ id: 'ms-p14', width: PW, height: PH, rhs });
const poissonSvgUri = 'data:image/svg+xml,' + encodeURIComponent(poisson.renderSvg(u0));

// 4a. compileSpatialCnn (12x12 multi-block RGB -> 3x3 Laplacian Conv2D + ReLU + MaxPool)
const CW = 12, CH = 12;
const cnnPixels = Array.from({ length: CW * CH }, () => [120, 110, 130]);
const fillCnn = (x0, y0, w, h, rgb) => {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) cnnPixels[y * CW + x] = rgb;
};
fillCnn(1, 1, 4, 4, [190, 195, 180]);
fillCnn(6, 2, 4, 5, [210, 100, 210]);
fillCnn(0, 7, 5, 5, [65, 65, 70]);
fillCnn(0, 9, 3, 3, [10, 10, 10]);
fillCnn(8, 8, 2, 2, [220, 175, 200]);
const cnnSvgSrc = 'data:image/svg+xml,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${CW}" height="${CH}" shape-rendering="crispEdges">`
  + '<rect width="12" height="12" fill="rgb(120,110,130)"/>'
  + '<rect x="1" y="1" width="4" height="4" fill="rgb(190,195,180)"/>'
  + '<rect x="6" y="2" width="4" height="5" fill="rgb(210,100,210)"/>'
  + '<rect x="0" y="7" width="5" height="5" fill="rgb(65,65,70)"/>'
  + '<rect x="0" y="9" width="3" height="3" fill="rgb(10,10,10)"/>'
  + '<rect x="8" y="8" width="2" height="2" fill="rgb(220,175,200)"/></svg>',
);
const cnn = compileSpatialCnn({ id: 'ms-cnn' });
const cnnRef = evalSpatialCnnJs(cnnPixels, CW, CH);

// 4b. compileWhtDenoise (32x32 4x4 noisy 3-mode block -> hard-threshold suppresses W_{3,3} noise)
const W4 = [[1, 1, 1, 1], [1, -1, 1, -1], [1, 1, -1, -1], [1, -1, -1, 1]];
const whtBlock = Array.from({ length: 4 }, (_, by) =>
  Array.from({ length: 4 }, (_, bx) => 128 + 64 * W4[2][bx] * W4[0][by] - 40 * W4[0][bx] * W4[2][by] + 16 * W4[3][bx] * W4[3][by]),
);
const whtRef = evalWhtDenoiseJs(whtBlock, { threshold: 24 });
const whtRects = whtBlock.flatMap((row, by) =>
  row.map((v, bx) => `<rect x="${bx * 8}" y="${by * 8}" width="8" height="8" fill="rgb(${v},${v},${v})"/>`),
).join('');
const wht = compileWhtDenoise({ id: 'ms-wht', threshold: 24, mode: 'gray' });
const whtSvgUri = 'data:image/svg+xml,' + encodeURIComponent(wht.renderSvg(whtRects));

// 5a. compileListGradient 2-row OKLab morph
const grad2Css = compileListGradient(
  [['color(srgb-linear 0 0 0)', 'rgb(0 0 255)'], ['color(srgb-linear 1 0 0)', 'rgb(255 255 0)']],
  { name: 'ms-g2', selector: '.ms-g2' },
);
assert.ok(grad2Css.includes('color-mix(in oklab,'), '2-row compileListGradient emits color-mix(in oklab)');
assert.ok(grad2Css.length < 600, `2-row compileListGradient compact (${grad2Css.length} B)`);

// 5b. compileOklab14().htmlBg() CSS background container (Firefox feOffset-safe)
const okColors = [[220, 60, 40], [40, 200, 90], [50, 80, 230], [240, 210, 50]];
const okSrcUri = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" shape-rendering="crispEdges">'
  + okColors.map(([r, g, b], i) => `<rect x="${(i % 2) * 8}" y="${(i >> 1) * 8}" width="8" height="8" fill="rgb(${r},${g},${b})"/>`).join('')
  + '</svg>',
);
const ok14 = compileOklab14({ width: 16, height: 16, space: 'srgb', hueDeg: 28, chromaScale: 1.15, prefix: 'ms-ok' });
const okRef = okColors.map(([r, g, b]) => evalOklab14Js(r, g, b, { space: 'srgb', hueDeg: 28, chromaScale: 1.15 }));

const html = `<!doctype html><meta charset="utf-8"><style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { background: #000; position: relative; width: 256px; height: 128px; }
${allCss}
${pipeCss.css}
${pqCss.css}
${slpProg.css}
${grad2Css}
${poisson.css}
${cnn.css}
${wht.css}
${ok14.css}
.ms-g2-ref { --ref-0: color-mix(in oklab, color(srgb-linear 0 0 0), color(srgb-linear 1 0 0) calc(var(--t) * 100%));
             --ref-1: color-mix(in oklab, rgb(0 0 255), rgb(255 255 0) calc(var(--t) * 100%)); }
@property --ref-0 { syntax: '<color>'; inherits: false; initial-value: black; }
@property --ref-1 { syntax: '<color>'; inherits: false; initial-value: black; }
#box-p14 { position: absolute; left: 0; top: 0; width: ${PW}px; height: ${PH}px; display: block; image-rendering: pixelated; }
#box-cnn { position: absolute; left: 40px; top: 0; width: ${CW}px; height: ${CH}px; background: url("${cnnSvgSrc}") 0 0/100% 100% no-repeat; }
#box-wht { position: absolute; left: 64px; top: 0; width: 128px; height: 128px; display: block; image-rendering: pixelated; }
#box-ok  { position: absolute; left: 104px; top: 0; }
</style>
${cnn.svg}
${wht.svg}
${ok14.svg}
<img id="box-p14" src="${poissonSvgUri}" width="${PW}" height="${PH}">
<div id="box-cnn" class="${cnn.id}"></div>
<img id="box-wht" src="${whtSvgUri}" width="128" height="128">
<div id="box-ok">${ok14.htmlBg(okSrcUri)}</div>

<!-- Pure-CSS checks -->
<div id="cc-wrap" style="--gamut-target: srgb">
  <i id="cc-se-0" class="gamut-screen-edge" style="color: rgb(0 0 0); --gamut-in: currentColor; background: var(--gamut-out)"></i>
  <i id="cc-se-0-lit" class="gamut-screen-edge" style="--gamut-in: rgb(0 0 0); background: var(--gamut-out)"></i>
  <i id="cc-se-p3" class="gamut-screen-edge" style="color: oklch(0.7 0.3 140); --gamut-in: currentColor; background: var(--gamut-out)"></i>
  <i id="cc-se-p3-lit" class="gamut-screen-edge" style="--gamut-in: oklch(0.7 0.3 140); background: var(--gamut-out)"></i>
</div>
<div id="rt-wrap" style="--gamut-target: srgb; --gamut-method: ray-trace">
  <i id="cc-rt-0" class="gamut-fit-screen" style="color: rgb(0 0 0); --gamut-in: currentColor; background: var(--gamut-out)"></i>
  <i id="cc-rt-0-lit" class="gamut-fit-screen" style="--gamut-in: rgb(0 0 0); background: var(--gamut-out)"></i>
  <i id="cc-rt-p3" class="gamut-fit-screen" style="color: oklch(0.7 0.3 140); --gamut-in: currentColor; background: var(--gamut-out)"></i>
  <i id="cc-rt-p3-lit" class="gamut-fit-screen" style="--gamut-in: oklch(0.7 0.3 140); background: var(--gamut-out)"></i>
</div>
<div id="pipe-zero">${pipeCss.html('rgb(0 0 0)')}</div>
<div id="pipe-p3">${pipeCss.html('oklch(0.7 0.3 140)')}</div>
<div id="pq-zero">${pqCss.html('rgb(0 0 0)')}</div>
${SLP_TESTS.map(([r, g, b], i) => `<i id="slp-${i}" class="ms-slp" style="--in-c: color(srgb-linear ${r} ${g} ${b}); color: var(--ms-out)"></i>`).join('')}
<div id="g2" class="ms-g2 ms-g2-ref" style="--gamut-progress: 0.25; --t: 0.25"></div>
`;

const colorDiff255 = (a, b) => {
  try {
    const ca = new Color(a).to('srgb'), cb = new Color(b).to('srgb');
    return Math.max(...[0, 1, 2].map((k) => Math.abs((ca.coords[k] ?? 0) - (cb.coords[k] ?? 0)))) * 255;
  } catch { return Infinity; }
};

let failed = false;
await runEngines(pick(), async (eng) => {
  const { browser, page } = await open(eng);
  try {
    await page.setViewportSize({ width: 256, height: 128 });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(async () => {
      for (const id of ['box-p14', 'box-wht']) {
        const im = document.getElementById(id);
        if (im && im.decode) await im.decode().catch(() => {});
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
    });

    const dom = await page.evaluate(async () => {
      const bg = (id) => getComputedStyle(document.getElementById(id)).backgroundColor;
      const col = (id) => getComputedStyle(document.getElementById(id)).color;
      const ccPairs = [
        ['se-0', bg('cc-se-0'), bg('cc-se-0-lit')],
        ['se-p3', bg('cc-se-p3'), bg('cc-se-p3-lit')],
        ['rt-0', bg('cc-rt-0'), bg('cc-rt-0-lit')],
        ['rt-p3', bg('cc-rt-p3'), bg('cc-rt-p3-lit')],
      ];
      const pipeZero = getComputedStyle(document.querySelector('#pipe-zero .ms-pipe-o')).color;
      const pipeP3 = getComputedStyle(document.querySelector('#pipe-p3 .ms-pipe-o')).color;
      const pqZero = getComputedStyle(document.querySelector('#pq-zero .ms-pq-o')).color;
      const slpOut = [0, 1, 2].map((i) => col(`slp-${i}`));

      // 2-row OKLab gradient morph across 3 intermediate progress values
      const g2 = document.getElementById('g2');
      const g2Rows = [];
      for (const t of [0.25, 0.5, 0.75]) {
        g2.style.setProperty('--gamut-progress', String(t));
        g2.style.setProperty('--t', String(t));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const cs = getComputedStyle(g2);
        g2Rows.push({
          t,
          stops: cs.getPropertyValue('--ms-g2-stops').trim(),
          ref0: cs.getPropertyValue('--ref-0').trim(),
          ref1: cs.getPropertyValue('--ref-1').trim(),
        });
      }
      // Rasterize self-contained 0-PNG Poisson14 & WHT SVGs via Image.decode + canvas
      const raster = async (id, w, h) => {
        const im = document.getElementById(id);
        await im.decode();
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(im, 0, 0, w, h);
        return Array.from(ctx.getImageData(0, 0, w, h).data);
      };
      const p14Data = await raster('box-p14', 32, 32);
      const whtData = await raster('box-wht', 128, 128);
      return { ccPairs, pipeZero, pipeP3, pqZero, slpOut, g2Rows, p14Data, whtData };
    });

    const shot = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: 160, height: 48 } }));
    const sx = shot.width / 160, sy = shot.height / 48;
    const px = (x, y) => {
      const ix = Math.min(shot.width - 1, Math.floor((x + 0.5) * sx));
      const iy = Math.min(shot.height - 1, Math.floor((y + 0.5) * sy));
      const o = (iy * shot.width + ix) * 4;
      return [shot.data[o], shot.data[o + 1], shot.data[o + 2]];
    };

    const errs = [];

    // Check 1: currentColor floor scaling
    for (const [label, got, lit] of dom.ccPairs) {
      if (/infinity|nan/i.test(got)) errs.push(`cc ${label}: non-finite ${got}`);
      const d = colorDiff255(got, lit);
      if (!(d <= 2)) errs.push(`cc ${label}: ${got} vs ${lit} (d=${d.toFixed(2)}/255)`);
    }
    if (/infinity|nan/i.test(dom.pipeZero) || colorDiff255(dom.pipeZero, 'rgb(0 0 0)') > 2) {
      errs.push(`pipeZero: ${dom.pipeZero}`);
    }
    if (/infinity|nan/i.test(dom.pipeP3)) errs.push(`pipeP3: ${dom.pipeP3}`);
    if (/infinity|nan/i.test(dom.pqZero) || colorDiff255(dom.pqZero, 'rgb(0 0 0)') > 2) {
      errs.push(`pqZero: ${dom.pqZero}`);
    }

    // Check 2: slp-vectorize exact log floor at power-of-2 boundaries
    let slpMaxErr = 0;
    dom.slpOut.forEach((got, i) => {
      const c = new Color(got).to('srgb-linear').coords;
      const want = SLP_TESTS[i];
      for (let k = 0; k < 3; k++) slpMaxErr = Math.max(slpMaxErr, Math.abs(c[k] - want[k]));
    });
    if (!(slpMaxErr <= 1e-4)) errs.push(`slp log-floor maxErr=${slpMaxErr.toExponential(2)}`);

    // Check 3: compilePoisson14 exact 14-bit V-cycle across all 1,024 pixels
    let p14MaxErr = 0, p14Errs = 0, p14Sample = null;
    for (let y = 0; y < PH; y++) {
      for (let x = 0; x < PW; x++) {
        const o = (y * PW + x) * 4;
        const r = dom.p14Data[o], g = dom.p14Data[o + 1];
        const got = r * 128 + g;
        const want = poissonRef[y * PW + x];
        const e = Math.abs(got - want);
        if (e > 0) p14Errs++;
        if (e > p14MaxErr) { p14MaxErr = e; p14Sample = `(${x},${y}) got=[${r},${g}]=${got} want=[${want>>7},${want&127}]=${want}`; }
      }
    }
    if (p14MaxErr > 0) errs.push(`poisson14 maxErr=${p14MaxErr} (${p14Errs}px ${p14Sample})`);

    // Check 4a: compileSpatialCnn (Conv2D + ReLU + MaxPool) at the 16 non-overlapping 3x3 centers
    let cnnMaxErr = 0;
    for (const cy of [1, 4, 7, 10]) {
      for (const cx of [1, 4, 7, 10]) {
        const got = px(40 + cx, cy);
        const want = cnnRef[cy * CW + cx];
        for (let ch = 0; ch < 3; ch++) cnnMaxErr = Math.max(cnnMaxErr, Math.abs(got[ch] - want[ch]));
      }
    }
    if (cnnMaxErr > 2) errs.push(`spatialCnn maxErr=${cnnMaxErr}`);

    // Check 4b: compileWhtDenoise (2D 4x4 WHT hard-threshold)
    let whtMaxErr = 0, whtSample = null;
    for (let by = 0; by < 4; by++) {
      for (let bx = 0; bx < 4; bx++) {
        const x = bx * 8 + 4, y = by * 8 + 4;
        const got = dom.whtData[(y * 128 + x) * 4];
        const want = whtRef.recon[by][bx];
        const e = Math.abs(got - want);
        if (e > whtMaxErr) { whtMaxErr = e; whtSample = `(${bx},${by}) got=${got} want=${want}`; }
      }
    }
    if (whtMaxErr > 2) errs.push(`whtDenoise maxErr=${whtMaxErr} (${whtSample})`);

    // Check 5a: compileListGradient 2-row OKLab parity (all 3 engines match OKLab color-mix)
    let g2MaxDiff = 0;
    for (const row of dom.g2Rows) {
      const parts = [];
      let depth = 0, cur = '';
      for (const ch of row.stops) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch;
      }
      if (cur.trim()) parts.push(cur.trim());
      if (parts.length !== 2) { errs.push(`list-gradient-2 t=${row.t}: expected 2 stops, got "${row.stops}"`); continue; }
      g2MaxDiff = Math.max(g2MaxDiff, colorDiff255(parts[0], row.ref0), colorDiff255(parts[1], row.ref1));
    }
    if (!(g2MaxDiff <= 1)) errs.push(`list-gradient-2 OKLab diff=${g2MaxDiff.toFixed(2)}/255`);

    // Check 5b: compileOklab14().htmlBg() Firefox-safe CSS background container
    let okBgMaxErr = 0;
    okRef.forEach((want, i) => {
      const got = px(104 + (i % 2) * 8 + 4, (i >> 1) * 8 + 4);
      for (let ch = 0; ch < 3; ch++) okBgMaxErr = Math.max(okBgMaxErr, Math.abs(got[ch] - want[ch]));
    });
    if (okBgMaxErr > 2) errs.push(`oklab14 htmlBg maxErr=${okBgMaxErr}`);

    if (errs.length) {
      failed = true;
      console.log(`${eng[0]}: FAIL (${errs.join('; ')})`);
    } else {
      console.log(`${eng[0]}: PASS (cc floors ok, slp log-floor err=${slpMaxErr.toExponential(1)}, poisson14=${p14MaxErr} LSB, cnn=${cnnMaxErr} LSB, wht=${whtMaxErr} LSB, list-grad2 OKLab=${g2MaxDiff.toFixed(2)}/255, oklab14-bg=${okBgMaxErr} LSB)`);
    }
  } finally {
    await browser.close();
  }
});
process.exit(failed ? 1 : 0);
