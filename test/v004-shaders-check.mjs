// Three-engine pixel-verified check for gamutant 0.0.4 zero-SVG pure-CSS linear-light, filmic & follow-up shaders:
//   1. .gamut-css-linear-matrix: Bradford D65->A + live mutation to Machado Protanopia & Deuteranopia (<= 3/255)
//   2. .gamut-css-daltonize-protan: linear-light CVD error-feedback Daltonization preset (<= 3/255)
//   3. .gamut-css-agx: Full 3D Blender 4.0 AgX (Rank-1 Inset + 16.5-stop log-sigmoid + Rank-1 Outset) + live --gamut-exposure
//   4. .gamut-css-filmic: Live-exposure ACES Narkowicz Filmic (E=1.5 + live mutation to E=1.0, <= 3/255)
//   5. .gamut-css-zebra: Per-pixel hardware false-color clipping/crush monitor + live threshold mutation (<= 1/255, 0/255 midtones)
//   6. .gamut-css-cdl: Live ASC CDL 1.2 (slope/offset/power across concave 0.7, convex 1.5, gamma 2.2, <= 3/255)
//   7. .gamut-css-unsharp: Live spatial unsharp mask (filter: blur() + signed high-pass, 0/255 flat + crisp edge halos)
// Verified on Chrome 158, WebKit 26.4, and Firefox 161 with 0 <svg>, 0 animations, 0 @font-face.
// Usage: node test/v004-shaders-check.mjs [--engines=Chrome,WebKit,Firefox]
import { readFileSync } from 'node:fs';
import { brotliCompressSync, constants, deflateSync, inflateSync } from 'node:zlib';
import { pick, open, runEngines } from './engines.mjs';
import {
  cssLinearMatrixMarkup,
  cssAgxMarkup,
  cssFilmicMarkup,
  cssZebraMarkup,
  cssCdlMarkup,
  cssUnsharpMarkup,
} from '../src/modules/css-shaders.mjs';

const shadersCss = readFileSync(new URL('../dist/filters/shaders.css', import.meta.url), 'utf8');
const br11Bytes = brotliCompressSync(Buffer.from(shadersCss), {
  params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
}).length;

const cl = (v) => Math.max(0, Math.min(1, v));
const eotf = (x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
const oetf = (y) => (y <= 0.0031308 ? 12.92 * cl(y) : 1.055 * cl(y) ** (1 / 2.4) - 0.055);
const acesLin = (y) => cl((y * (2.51 * y + 0.03)) / (y * (2.43 * y + 0.59) + 0.14));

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
function agxOracleG22(p, E) {
  const lin = p.map((v) => E * eotf(v / 255));
  const ins = AGX_IN.map((r) => Math.max(1e-10, r[0] * lin[0] + r[1] * lin[1] + r[2] * lin[2]));
  const sig = ins.map(agxLogSig);
  return AGX_OUT.map((r) => Math.round(cl(r[0] * sig[0] + r[1] * sig[1] + r[2] * sig[2]) * 255));
}

// Minimal PNG encoder/decoder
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
function readPngRgb(buf, x, y) {
  let off = 8, w = 0, bitDepth = 8, colorType = 6;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = (colorType === 6 ? 4 : colorType === 2 ? 3 : 1) * (bitDepth / 8), stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idat)), recon = Buffer.alloc((y + 1) * stride);
  for (let row = 0; row <= y; row++) {
    const f = raw[row * (stride + 1)], src = row * (stride + 1) + 1, dst = row * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? recon[dst + i - bpp] : 0, b = row > 0 ? recon[dst - stride + i] : 0, c = row > 0 && i >= bpp ? recon[dst - stride + i - bpp] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      recon[dst + i] = (raw[src + i] + p) & 255;
    }
  }
  const idx = y * stride + x * bpp;
  return [recon[idx], recon[idx + 1], recon[idx + 2]];
}

const PATCHES = [[0, 0, 0], [32, 48, 80], [128, 128, 128], [220, 50, 40], [40, 200, 70], [45, 90, 230], [255, 255, 255]];
const PW = 16, PH = 16, W = PATCHES.length * PW;
const chartUrl = encodePng(W, PH, (x) => PATCHES[Math.floor(x / PW)]);
// Step-edge image for spatial unsharp mask: left half [80,80,80], right half [180,180,180]
const edgeUrl = encodePng(W, 32, (x) => (x < W / 2 ? [80, 80, 80] : [180, 180, 180]));

const BRADFORD_A = [[1.0478, 0.0229, -0.0502], [0.0296, 0.9905, -0.0171], [-0.0092, 0.0151, 0.7519]];
const MACHADO_PROTAN = [[0.1523, 1.0526, -0.2049], [0.1145, 0.7863, 0.0992], [-0.0039, -0.0481, 1.0520]];
const MACHADO_DEUTAN = [[0.3673, 0.8606, -0.2280], [0.2801, 0.6725, 0.0474], [-0.0118, 0.0429, 0.9689]];
const DALTONIZE_PROTAN = [[1, 0, 0], [0.4789, 0.4769, 0.0442], [0.5973, -0.6887, 1.0914]];
const matStyle = (M) => M.map((row, r) => row.map((v, c) => `--gamut-m${r}${c}:${v}`).join(';')).join(';');
const linMatRef = (M) => (p) => {
  const lin = p.map((v) => eotf(v / 255));
  return M.map((row) => Math.round(oetf(cl(row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2])) * 255));
};

const html = `<!doctype html><style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#000}
${shadersCss}
.row{width:${W}px;height:${PH}px;background-size:100% 100%;background-repeat:no-repeat;--gamut-img:url("${chartUrl}")}
.edge{width:${W}px;height:32px;background-size:100% 100%;background-repeat:no-repeat;--gamut-img:url("${edgeUrl}")}
</style><body>
${cssLinearMatrixMarkup({ id: 'lm', className: 'row', style: matStyle(BRADFORD_A) })}
${cssLinearMatrixMarkup({ id: 'dp', className: 'row gamut-css-daltonize-protan' })}
${cssAgxMarkup({ id: 'ax', className: 'row', style: '--gamut-exposure:2.5' })}
${cssFilmicMarkup({ id: 'fm', className: 'row', style: '--gamut-exposure:1.5' })}
${cssZebraMarkup({ id: 'zb', className: 'row', style: '--gamut-clip-hi:0.94;--gamut-clip-lo:0.04' })}
${cssCdlMarkup({ id: 'cd', className: 'row', style: '--gamut-slope:1.15;--gamut-offset:-0.05;--gamut-power:1.5' })}
${cssUnsharpMarkup({ id: 'us', className: 'edge', style: '--gamut-radius:3px;--gamut-amount:1.5' })}
</body>`;

const checkRow = (buf, rowIdx, fn) => {
  let worst = 0, worstInfo = '';
  for (let i = 0; i < PATCHES.length; i++) {
    const got = readPngRgb(buf, i * PW + 8, rowIdx * PH + 8);
    const want = fn(PATCHES[i]);
    const e = Math.max(...got.map((v, j) => Math.abs(v - want[j])));
    if (e > worst) { worst = e; worstInfo = `[${PATCHES[i]}] got=[${got}] ref=[${want}]`; }
  }
  return { worst, worstInfo };
};

console.log(`dist/filters/shaders.css: ${Buffer.byteLength(shadersCss)} B raw, ${br11Bytes} B Brotli-11`);

const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (eng) => {
  const [name] = eng;
  const { browser, page } = await open(eng);
  const bad = [];
  try {
    await page.setViewportSize({ width: W + 16, height: PH * 6 + 48 });
    await page.setContent(html, { timeout: 120000 });
    const meta = await page.evaluate(() => ({
      svgs: document.querySelectorAll('svg').length,
      anims: document.getAnimations({ subtree: true }).length,
      fonts: document.fonts.size,
      dom: {
        lm: document.getElementById('lm').querySelectorAll('*').length,
        ax: document.getElementById('ax').querySelectorAll('*').length,
        fm: document.getElementById('fm').querySelectorAll('*').length,
        zb: document.getElementById('zb').querySelectorAll('*').length,
        cd: document.getElementById('cd').querySelectorAll('*').length,
        us: document.getElementById('us').querySelectorAll('*').length,
      },
    }));
    if (meta.svgs !== 0) bad.push(`svg=${meta.svgs}`);
    if (meta.anims !== 0) bad.push(`anims=${meta.anims}`);
    if (meta.fonts !== 0) bad.push(`fonts=${meta.fonts}`);

    const shot1 = await page.screenshot({ type: 'png' });
    const lmBrad = checkRow(shot1, 0, linMatRef(BRADFORD_A));
    const dpProt = checkRow(shot1, 1, linMatRef(DALTONIZE_PROTAN));
    const ax25 = checkRow(shot1, 2, (p) => agxOracleG22(p, 2.5));
    const fm15 = checkRow(shot1, 3, (p) => p.map((v) => Math.round(oetf(acesLin(1.5 * eotf(v / 255))) * 255)));
    const zb1 = checkRow(shot1, 4, (p) => {
      if (Math.max(...p) > 240) return [255, 30, 60];
      if (Math.max(...p) < 10) return [0, 119, 255];
      return p;
    });
    // Also check zebra midtone exactness (0/255 untouched on patches 1..5!)
    let zbMidErr = 0;
    for (let i = 1; i <= 5; i++) {
      const got = readPngRgb(shot1, i * PW + 8, 4 * PH + 8);
      zbMidErr = Math.max(zbMidErr, ...got.map((v, j) => Math.abs(v - PATCHES[i][j])));
    }
    const cd15 = checkRow(shot1, 5, (p) => p.map((v) => Math.round((cl((v / 255) * 1.15 - 0.05) ** 1.5) * 255)));

    // Unsharp mask check on step edge (row 6, height 32px -> y = 6*PH + 16, >= 5*sigma from borders):
    const usY = 6 * PH + 16;
    const usFlatL = readPngRgb(shot1, 16, usY)[0];
    const usFlatR = readPngRgb(shot1, W - 16, usY)[0];
    const usEdgeL = readPngRgb(shot1, W / 2 - 2, usY)[0]; // dark side next to edge -> negative halo (< 80)
    const usEdgeR = readPngRgb(shot1, W / 2 + 1, usY)[0]; // bright side next to edge -> positive halo (> 180)
    const usFlatErr = Math.max(Math.abs(usFlatL - 80), Math.abs(usFlatR - 180));
    // Verify 3D AgX highlight desaturation on bright red [220,50,40]: G channel jumps from 50 -> ~102!
    const agxRedPx = readPngRgb(shot1, 3 * PW + 8, 2 * PH + 8);

    // ---- Live CSS custom property mutation pass 1 ----
    await page.evaluate((M) => {
      const lm = document.getElementById('lm');
      M.forEach((row, r) => row.forEach((v, c) => lm.style.setProperty(`--gamut-m${r}${c}`, String(v))));
      document.getElementById('ax').style.setProperty('--gamut-exposure', '1.5');
      document.getElementById('fm').style.setProperty('--gamut-exposure', '1.0');
      document.getElementById('zb').style.setProperty('--gamut-clip-hi', '0.85');
      const cd = document.getElementById('cd');
      cd.style.setProperty('--gamut-slope', '0.95');
      cd.style.setProperty('--gamut-offset', '0.05');
      cd.style.setProperty('--gamut-power', '0.7');
      document.getElementById('us').style.setProperty('--gamut-amount', '0');
    }, MACHADO_PROTAN);
    const shot2 = await page.screenshot({ type: 'png' });
    const lmProt = checkRow(shot2, 0, linMatRef(MACHADO_PROTAN));
    const ax15 = checkRow(shot2, 2, (p) => agxOracleG22(p, 1.5));
    const fm10 = checkRow(shot2, 3, (p) => p.map((v) => Math.round(oetf(acesLin(1.0 * eotf(v / 255))) * 255)));
    const zb2 = checkRow(shot2, 4, (p) => {
      if (Math.max(...p) > 217) return [255, 30, 60]; // catches [220,50,40], [45,90,230], [255,255,255]!
      if (Math.max(...p) < 10) return [0, 119, 255];
      return p;
    });
    const cd07 = checkRow(shot2, 5, (p) => p.map((v) => Math.round((cl((v / 255) * 0.95 + 0.05) ** 0.7) * 255)));
    const usZeroErr = Math.max(
      Math.abs(readPngRgb(shot2, W / 2 - 2, usY)[0] - 80),
      Math.abs(readPngRgb(shot2, W / 2 + 1, usY)[0] - 180),
    );

    // ---- Live CSS custom property mutation pass 2 ----
    await page.evaluate((M) => {
      const lm = document.getElementById('lm');
      M.forEach((row, r) => row.forEach((v, c) => lm.style.setProperty(`--gamut-m${r}${c}`, String(v))));
      const cd = document.getElementById('cd');
      cd.style.setProperty('--gamut-slope', '1');
      cd.style.setProperty('--gamut-offset', '0');
      cd.style.setProperty('--gamut-power', '2.2');
    }, MACHADO_DEUTAN);
    const shot3 = await page.screenshot({ type: 'png' });
    const lmDeut = checkRow(shot3, 0, linMatRef(MACHADO_DEUTAN));
    const cd22 = checkRow(shot3, 5, (p) => p.map((v) => Math.round(((v / 255) ** 2.2) * 255)));

    if (lmBrad.worst > 3) bad.push(`lm-bradford ${lmBrad.worst}/255 ${lmBrad.worstInfo}`);
    if (lmProt.worst > 3) bad.push(`lm-protan ${lmProt.worst}/255 ${lmProt.worstInfo}`);
    if (lmDeut.worst > 3) bad.push(`lm-deutan ${lmDeut.worst}/255 ${lmDeut.worstInfo}`);
    if (dpProt.worst > 3) bad.push(`daltonize-protan ${dpProt.worst}/255 ${dpProt.worstInfo}`);
    if (ax25.worst > 3) bad.push(`agx-2.5 ${ax25.worst}/255 ${ax25.worstInfo}`);
    if (ax15.worst > 4) bad.push(`agx-1.5 ${ax15.worst}/255 ${ax15.worstInfo}`);
    if (agxRedPx[1] < 90) bad.push(`agx-3d-desat red->[${agxRedPx}]`);
    if (fm15.worst > 3) bad.push(`filmic-1.5 ${fm15.worst}/255 ${fm15.worstInfo}`);
    if (fm10.worst > 3) bad.push(`filmic-1.0 ${fm10.worst}/255 ${fm10.worstInfo}`);
    if (zb1.worst > 1 || zb2.worst > 1 || zbMidErr > 0) bad.push(`zebra zb1=${zb1.worst} zb2=${zb2.worst} mid=${zbMidErr} (${zb1.worstInfo} / ${zb2.worstInfo})`);
    if (cd15.worst > 3) bad.push(`cdl-1.5 ${cd15.worst}/255 ${cd15.worstInfo}`);
    if (cd07.worst > 3) bad.push(`cdl-0.7 ${cd07.worst}/255 ${cd07.worstInfo}`);
    if (cd22.worst > 3) bad.push(`cdl-2.2 ${cd22.worst}/255 ${cd22.worstInfo}`);
    if (usFlatErr > 0 || usZeroErr > 0 || usEdgeL >= 65 || usEdgeR <= 195) {
      bad.push(`unsharp flat=${usFlatErr} zero=${usZeroErr} edgeL=${usEdgeL} edgeR=${usEdgeR}`);
    }

    return {
      bad: bad.length > 0,
      meta,
      line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: lm(brad=${lmBrad.worst},prot=${lmProt.worst},deut=${lmDeut.worst}) dalt=${dpProt.worst} agx(2.5=${ax25.worst},1.5=${ax15.worst},redG=${agxRedPx[1]}) filmic(1.5=${fm15.worst},1.0=${fm10.worst}) zebra(hi94=${zb1.worst},hi85=${zb2.worst},mid=${zbMidErr}) cdl(1.5=${cd15.worst},0.7=${cd07.worst},2.2=${cd22.worst}) unsharp(flat=${usFlatErr},zero=${usZeroErr},halos=${usEdgeL}/${usEdgeR}) [svg=${meta.svgs},anim=${meta.anims},font=${meta.fonts}]${bad.length ? `\n  ${bad.join('\n  ')}` : ''}`,
    };
  } finally {
    await browser.close();
  }
});

console.log(`DOM counts: ${JSON.stringify(runs[0]?.meta?.dom)}`);
let fail = 0;
for (const r of runs) { if (r.bad) fail++; console.log(r.line); }
process.exit(fail ? 1 : 0);
