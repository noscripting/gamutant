// Three-engine verification for BT.2390 PQ EETF, single-child 20-bit ZCAM+CAM16,
// and the seven 60 fps live GPU media filters in gamutant-all.css:
//   .gamut-bt2390-pq     ITU-R BT.2390-8 / BT.2408 PQ Hermite EETF (0 animations)
//   .gamut-zcam          single-child 20-bit ZCAM + CAM16 forward & inverse
//   .gamut-photoreceptor Reinhard & Devlin (2005) local photoreceptor adaptation
//   .gamut-detail-pyramid 3-scale edge-preserving self-guided detail pyramid
//   .gamut-film-kodak    4-projection Ridge-Spline Kodak 2383 print film emulation
//   .gamut-scielab-diff  Spatial-CIELAB perceptual error Viridis heatmap
//   .gamut-video-caption WCAG AAA adaptive video/image caption polarity
//   .gamut-daltonize     Linear-RGB Machado 2009 protan/deutan/tritan daltonization
//   .gamut-pigment-glaze Sharpened Bradford 3-primary Kubelka-Munk pigment glazing
// Usage: node test/live-media-check.mjs   (SHEET=, ENGINES=)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { need, open, pick, runEngines } from './engines.mjs';
import { eetf, pqInv } from './vendor/v05-hdr.mjs';
import { png } from './vendor/v04-paint.mjs';
import {
  evalAcesToneJs,
  evalDaltonizeJs,
  evalDehazeUniformJs,
  evalFalseColorJs,
  evalFilmKodakJs,
  evalLumaCurveJs,
  evalPigmentGlazeJs,
  evalShadowLiftJs,
  evalSoftProofJs,
  evalSplitToneJs,
  evalTintLumaJs,
  evalVibranceJs,
  evalWhiteBalanceJs,
  viridisPalette,
} from '../build/modules/live-media.mjs';
import { zcamV4Part } from '../build/modules/zcam-v4.mjs';
import { cases as zcamCases, deltaE, errors as zcamErrors } from './ref/zcam-hdr-cases.mjs';

const { PNG } = need('pngjs');
const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const zcamBuilt = zcamV4Part();
const css = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8') + '\n' + read('dist/filters/filters.css');
const maxCh = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

// BT.2390 PQ test cases spanning SDR/HDR mastering and display peaks + black floors.
const PQ_CASES = [
  [0.5807, 1000, 203, 0, 0],
  [0.75, 1000, 203, 0, 0],
  [0.9, 4000, 600, 0, 0],
  [0.65, 4000, 1000, 0.001, 0.005],
  [0.3, 1000, 100, 0, 0.005],
  [0.5, 1000, 1000, 0, 0],
  [pqInv(1000), 1000, 203, 0, 0],
  [0.08, 2000, 400, 0.001, 0.005],
];

// Stratified sample of 24 ZCAM+CAM16 cases covering standard whites (d65, d50, a), surrounds, spaces, and CAT16/CAT02.
const STANDARD_ZCAM = zcamCases.filter((c) => ['d65', 'd50', 'a'].includes(c.whiteKey));
const ZCAM_SAMPLE = Array.from({ length: 24 }, (_, i) => STANDARD_ZCAM[Math.floor((i * STANDARD_ZCAM.length) / 24)]);

const FILM_INPUTS = [[32, 64, 96], [200, 140, 80], [90, 190, 110], [180, 60, 160], [128, 128, 128]];
const DALTON_INPUTS = [[200, 48, 42], [40, 175, 58], [60, 100, 220], [128, 128, 128]];
const GLAZE_INPUTS = [[0, 120, 220], [20, 80, 200], [220, 60, 40], [128, 128, 128]];
const encodeRec2020Legacy = (x) => {
  const s = Math.sign(x), a = Math.abs(x) ** 2.4;
  return s * (a < 0.018053968510807 ? 4.5 * a : 1.09929682680944 * a ** 0.45 - 0.09929682680944);
};

const solidUrl = (rgb, w = 24, h = 24) => png(w, h, Uint8Array.from(Array.from({ length: w * h }, () => [...rgb, 255]).flat()));

const results = await runEngines(pick(), async (engine) => {
  const name = engine[0];
  const handle = await open(engine);
  const { page } = handle;
  const bad = [];
  try {
    // 1. BT.2390 PQ Hermite EETF + ZCAM v4 (single-child 20-bit ZCAM + CAM16 from compiler)
    const zcamHtml = zcamBuilt.wrap('<span style="background:var(--gamut-out)">Color</span>');
    await page.setContent(`<!doctype html><style>body{margin:0}${css}\n${zcamBuilt.css}
      #transfer{background-color:color(from color(rec2020 .5 .5 .5) xyz-d65 x y z / 1)}</style>
      <div id="transfer"></div>
      <div id="pq-box">${PQ_CASES.map(([s, m, d, mb, db], i) =>
        `<i id="pq${i}" class="gamut-bt2390-pq" style="--gamut-pq-signal:${s};--gamut-pq-master:${m};--gamut-pq-display:${d};--gamut-pq-master-black:${mb};--gamut-pq-display-black:${db}"></i>`,
      ).join('')}</div>
      <div id="zc-box">${ZCAM_SAMPLE.map(() => zcamHtml).join('')}</div>`);

    const transfer = await page.evaluate(() => getComputedStyle(document.getElementById('transfer')).backgroundColor);
    const legacy2020 = Number(/^color\(xyz(?:-d65)?\s+\S+\s+([-\d.e+]+)/i.exec(transfer)?.[1]) > 0.22;

    const pqGot = await page.evaluate((n) => ({
      vals: Array.from({ length: n }, (_, i) => Number(getComputedStyle(document.getElementById(`pq${i}`)).getPropertyValue('--gamut-pq-out'))),
      anims: document.getAnimations({ subtree: true }).length,
      fonts: document.fonts.size,
    }), PQ_CASES.length);
    if (pqGot.anims !== 0) bad.push(`bt2390-pq anims=${pqGot.anims}`);
    if (pqGot.fonts !== 0) bad.push(`fonts=${pqGot.fonts}`);
    let worstPq = 0;
    PQ_CASES.forEach(([s, m, d, mb, db], i) => {
      const want = d === m && s >= pqInv(m) - 1e-12 ? pqInv(m) : eetf(s, d, db, mb, m);
      const err = Math.abs(pqGot.vals[i] - want);
      worstPq = Math.max(worstPq, err);
      if (!Number.isFinite(err) || err > 1e-4) bad.push(`bt2390-pq[${i}] got ${pqGot.vals[i]} want ${want} err=${err}`);
    });

    // Check ZCAM v4 sample (both ZCAM and CAM16 + inverse)
    const zcRes = await page.evaluate((sample) => {
      const roots = [...document.querySelectorAll('#zc-box .gamut-zcam')];
      const zNames = ['j', 'c', 'h', 'q', 'm', 's'].map((k) => `--gamut-zcam-${k}`);
      const cNames = ['j', 'c', 'h', 'q', 'm', 's'].map((k) => `--gamut-cam16-${k}`);
      const hNames = ['x', 'y', 'z'].map((k) => `--gamut-hdr-${k}`);
      roots.forEach((el, i) => {
        const c = sample[i];
        el.setAttribute('data-gamut-space', c.space);
        el.setAttribute('data-gamut-white', c.whiteKey);
        el.setAttribute('data-gamut-cat', c.cat);
        el.setAttribute('data-gamut-surround', c.surround);
        el.style.setProperty('--gamut-hdr-la', c.la);
        el.style.setProperty('--gamut-hdr-background', c.yb);
        el.style.setProperty('--gamut-hdr-white-nits', c.whiteY);
        el.style.setProperty('--gamut-in', `color(${c.space} ${c.code.join(' ')} / ${c.alpha})`);
      });
      return roots.map((el) => {
        const s = getComputedStyle(el.querySelector('.gamut-zcam-hdr-read'));
        const num = (ks) => ks.map((k) => Number(s.getPropertyValue(k)));
        return { z: num(zNames), cam: num(cNames), back: num(hNames) };
      });
    }, ZCAM_SAMPLE.map((c) => ({
      space: c.space, whiteKey: c.whiteKey, cat: c.cat, surround: c.surround, la: c.la, yb: c.yb, whiteY: c.whiteY,
      code: legacy2020 && c.space === 'rec2020' ? c.code.map(encodeRec2020Legacy) : c.code, alpha: c.alpha,
    })));
    let worstZ = 0, worstCam = 0;
    ZCAM_SAMPLE.forEach((c, i) => {
      const got = zcRes[i];
      const ze = Math.max(...zcamErrors(got.z, c.want));
      const ceArr = zcamErrors(got.cam, c.cam);
      if (got.cam.every(Number.isFinite) && c.cam[1] < 1e-8 && Math.max(Math.abs(got.cam[1]), Math.abs(got.cam[4]), Math.abs(got.cam[5])) < 1e-4) {
        for (const k of [1, 2, 4, 5]) ceArr[k] = 0;
      }
      const ce = Math.max(...ceArr);
      const de = deltaE(c.xyz, got.back.map((x) => x * c.whiteY), c.whiteY);
      worstZ = Math.max(worstZ, ze);
      worstCam = Math.max(worstCam, ce);
      if (!Number.isFinite(ze) || ze > 0.5) bad.push(`zcam ${c.id} z=${ze.toFixed(3)}%`);
      if (!Number.isFinite(ce) || ce > 0.5) bad.push(`zcam ${c.id} cam=${ce.toFixed(3)}%`);
      if (!Number.isFinite(de) || de > 0.005) bad.push(`zcam ${c.id} inv=${de.toFixed(5)}`);
    });

    // 2. Live 60 fps GPU media filters (rendered pixel checks against JS reference oracles)
    const svgs = read('dist/filters/photo.svg') + read('dist/filters/dither.svg');
    const PROOF_INPUTS = [[128, 128, 128], [0, 255, 0], [0, 0, 255], [180, 140, 110]];
    const WB_INPUTS = [[220, 160, 100], [128, 128, 128], [80, 130, 200]];
    const ACES_INPUTS = [[32, 32, 32], [128, 96, 64], [220, 180, 140], [250, 250, 250]];
    const SPLIT_INPUTS = [[28, 36, 48], [128, 128, 128], [228, 216, 196]];
    const SHADOW_INPUTS = [[24, 30, 38], [128, 128, 128], [220, 224, 232]];
    const VIB_INPUTS = [[110, 128, 152], [196, 136, 108], [220, 32, 32], [128, 128, 128]];
    const DEHAZE_INPUTS = [[206, 150, 149], [141, 189, 156], [142, 161, 223], [190, 196, 204]];
    const DITHER_INPUTS = [[64, 192, 128], [210, 90, 45]];
    const LUMA_INPUTS = [[0, 0, 255], [255, 255, 0], [20, 180, 90], [128, 128, 128], [0, 0, 0], [255, 255, 255]];
    const FALSE_INPUTS = [[5, 5, 5], [26, 26, 26], [72, 72, 72], [115, 115, 115], [140, 140, 140], [166, 166, 166], [198, 198, 198], [230, 230, 230], [250, 250, 250]];
    const cells = [
      ...FILM_INPUTS.map((rgb, i) => `<img id="fk${i}" class="gamut-film-kodak" src="${solidUrl(rgb)}">`),
      ...['deutan', 'protan', 'tritan'].flatMap((kind) =>
        DALTON_INPUTS.map((rgb, i) => `<img id="dl-${kind}-${i}" class="gamut-daltonize-${kind}" src="${solidUrl(rgb)}">`),
      ),
      ...GLAZE_INPUTS.map((rgb, i) => `<img id="pg${i}" class="gamut-pigment-glaze" style="--gamut-glaze:#ff0" src="${solidUrl(rgb)}">`),
      ...PROOF_INPUTS.map((rgb, i) => `<img id="sp${i}" class="gamut-soft-proof" src="${solidUrl(rgb)}">`),
      ...PROOF_INPUTS.map((rgb, i) => `<img id="spw${i}" class="gamut-soft-proof-warn" style="--gamut-proof-warn:#ff00cc" src="${solidUrl(rgb)}">`),
      ...['tungsten', 'warm', 'cloudy', 'shade'].flatMap((k) =>
        WB_INPUTS.map((rgb, i) => `<img id="wb-${k}-${i}" class="gamut-white-balance-${k}" src="${solidUrl(rgb)}">`),
      ),
      ...[['mid', 'gamut-aces-tone'], ['low', 'gamut-aces-tone-low'], ['high', 'gamut-aces-tone-high']].flatMap(([k, cls]) =>
        ACES_INPUTS.map((rgb, i) => `<img id="ac-${k}-${i}" class="${cls}" src="${solidUrl(rgb)}">`),
      ),
      ...SPLIT_INPUTS.map((rgb, i) => `<img id="st${i}" class="gamut-split-tone" src="${solidUrl(rgb)}">`),
      ...[['shadow', 'gamut-shadow-lift'], ['highlight', 'gamut-shadow-lift-highlight']].flatMap(([k, cls]) =>
        SHADOW_INPUTS.map((rgb, i) => `<img id="sh-${k}-${i}" class="${cls}" src="${solidUrl(rgb)}">`),
      ),
      ...[['mid', 'gamut-vibrance'], ['strong', 'gamut-vibrance-strong'], ['muted', 'gamut-vibrance-muted']].flatMap(([k, cls]) =>
        VIB_INPUTS.map((rgb, i) => `<img id="vb-${k}-${i}" class="${cls}" src="${solidUrl(rgb)}">`),
      ),
      ...DEHAZE_INPUTS.map((rgb, i) => `<img id="dh${i}" class="gamut-dehaze" src="${solidUrl(rgb, 32, 32)}">`),
      ...DITHER_INPUTS.map((rgb, i) => `<img id="dt${i}" class="gamut-dither" src="${solidUrl(rgb, 64, 64)}">`),
      ...DITHER_INPUTS.map((rgb, i) => `<img id="ht${i}" class="gamut-dither-halftone" src="${solidUrl(rgb, 64, 64)}">`),
      ...LUMA_INPUTS.map((rgb, i) => `<img id="lc${i}" class="gamut-luma-curve" src="${solidUrl(rgb)}">`),
      ...LUMA_INPUTS.map((rgb, i) => `<img id="tl${i}" class="gamut-luma-curve-tint" style="--gamut-tint:#d69a58" src="${solidUrl(rgb)}">`),
      ...FALSE_INPUTS.map((rgb, i) => `<img id="fc${i}" class="gamut-false-color" src="${solidUrl(rgb)}">`),
      `<img id="pr0" class="gamut-photoreceptor" src="${solidUrl([180, 120, 60], 64, 64)}">`,
      `<img id="dp0" class="gamut-detail-pyramid" src="${solidUrl([128, 128, 128], 64, 64)}">`,
      `<div id="sc-same" class="gamut-scielab-diff" style="width:32px;height:32px"><img src="${solidUrl([80, 130, 190], 32, 32)}"><img src="${solidUrl([80, 130, 190], 32, 32)}"></div>`,
      `<div id="sc-diff" class="gamut-scielab-diff" style="width:32px;height:32px"><img src="${solidUrl([20, 20, 20], 32, 32)}"><img src="${solidUrl([235, 235, 235], 32, 32)}"></div>`,
      `<div id="vc-light" class="gamut-video-caption"><img src="${solidUrl([240, 240, 240], 64, 64)}"><strong class="gamut-video-caption-ink"></strong></div>`,
      `<div id="vc-dark" class="gamut-video-caption"><img src="${solidUrl([15, 15, 15], 64, 64)}"><strong class="gamut-video-caption-ink"></strong></div>`,
      `<div id="vc-hd-light" class="gamut-video-caption"><img src="${solidUrl([240, 240, 240], 240, 135)}"><strong class="gamut-video-caption-ink"></strong></div>`,
      `<div id="vc-hd-dark" class="gamut-video-caption"><img src="${solidUrl([15, 15, 15], 240, 135)}"><strong class="gamut-video-caption-ink"></strong></div>`,
    ].join('');
    await page.setViewportSize({ width: 560, height: 1800 });
    await page.setContent(`<!doctype html><style>body{margin:0;display:flex;flex-wrap:wrap;align-items:flex-start;gap:4px}img{display:block}</style><style>${css}</style>${svgs}${cells}`);
    await page.evaluate(async () => {
      await Promise.all([...document.images].map((img) => img.decode()));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const sample = async (sel) => {
      const buf = await page.locator(sel).screenshot();
      const img = PNG.sync.read(buf);
      const cx = img.width >> 1, cy = img.height >> 1, k = (cy * img.width + cx) * 4;
      return [img.data[k], img.data[k + 1], img.data[k + 2]];
    };

    let worstFilm = 0, worstDalton = 0, worstGlaze = 0;
    const filmLim = name === 'WebKit' ? 6 : 3;
    const linLim = name === 'Chrome' ? 3 : 10;
    for (let i = 0; i < FILM_INPUTS.length; i++) {
      const got = await sample(`#fk${i}`);
      const want = evalFilmKodakJs(FILM_INPUTS[i].map((v) => v / 255)).map((v) => Math.round(v * 255));
      const d = maxCh(got, want);
      worstFilm = Math.max(worstFilm, d);
      if (d > filmLim) bad.push(`film-kodak[${i}] got [${got}] want [${want}] err=${d}/255`);
    }
    for (const kind of ['deutan', 'protan', 'tritan']) {
      for (let i = 0; i < DALTON_INPUTS.length; i++) {
        const got = await sample(`#dl-${kind}-${i}`);
        const want = evalDaltonizeJs(DALTON_INPUTS[i], kind);
        const d = maxCh(got, want);
        worstDalton = Math.max(worstDalton, d);
        if (d > linLim) bad.push(`daltonize-${kind}[${i}] got [${got}] want [${want}] err=${d}/255`);
      }
    }
    for (let i = 0; i < GLAZE_INPUTS.length; i++) {
      const got = await sample(`#pg${i}`);
      const want = evalPigmentGlazeJs(GLAZE_INPUTS[i], [255, 255, 0], 0.5);
      const d = maxCh(got, want);
      worstGlaze = Math.max(worstGlaze, d);
      if (d > linLim) bad.push(`pigment-glaze[${i}] got [${got}] want [${want}] err=${d}/255`);
    }
    // Cerulean [0, 120, 220] + yellow #ff0 physical glaze must produce subtractive green (G > R + 20 and G > B + 15).
    const blueYellow = await sample('#pg0');
    if (!(blueYellow[1] > blueYellow[0] + 20 && blueYellow[1] > blueYellow[2] + 15)) {
      bad.push(`pigment-glaze cerulean+yellow not green: [${blueYellow}]`);
    }
    // Photoreceptor must neutralize a strong warm color cast on a uniform field.
    const prPix = await sample('#pr0');
    if (Math.max(...prPix) - Math.min(...prPix) > 8) bad.push(`photoreceptor uniform cast not neutralized: [${prPix}]`);
    // Detail pyramid must produce valid non-black mid-grey on uniform mid-tone.
    const dpPix = await sample('#dp0');
    if (dpPix[0] < 30 || Math.max(...dpPix) - Math.min(...dpPix) > 3) bad.push(`detail-pyramid uniform mid-grey off: [${dpPix}]`);
    // SCIELAB heatmap: identical images -> Viridis 0 ([68, 1, 84]), dark vs bright -> bright yellow-green (Viridis ~0.88).
    const scSame = await sample('#sc-same');
    const scDiff = await sample('#sc-diff');
    const v0 = viridisPalette(0);
    if (maxCh(scSame, v0) > 6) bad.push(`scielab-diff identical got [${scSame}] want [${v0}]`);
    if (scDiff[0] < 140 || scDiff[1] < 200 || scDiff[2] > 80) bad.push(`scielab-diff black vs white not hot: [${scDiff}]`);
    // Video caption plate: light video -> white plate (255), dark video -> black plate (0), at both 64x64 and 240x135.
    const vcLight = await sample('#vc-light');
    const vcDark = await sample('#vc-dark');
    const vcHdLight = await sample('#vc-hd-light');
    const vcHdDark = await sample('#vc-hd-dark');
    if (vcLight[0] < 245) bad.push(`video-caption light plate not white: [${vcLight}]`);
    if (vcDark[0] > 10) bad.push(`video-caption dark plate not black: [${vcDark}]`);
    if (vcHdLight[0] < 245) bad.push(`video-caption 240x135 light plate not white: [${vcHdLight}]`);
    if (vcHdDark[0] > 10) bad.push(`video-caption 240x135 dark plate not black: [${vcHdDark}]`);
    // Soft-proof + out-of-gamut warning overlay
    let worstProof = 0, worstWb = 0, worstAces = 0;
    for (let i = 0; i < PROOF_INPUTS.length; i++) {
      const got = await sample(`#sp${i}`);
      const want = evalSoftProofJs(PROOF_INPUTS[i]);
      const d = maxCh(got, want);
      worstProof = Math.max(worstProof, d);
      if (d > linLim) bad.push(`soft-proof[${i}] got [${got}] want [${want}] err=${d}/255`);
      const gotW = await sample(`#spw${i}`);
      const wantW = evalSoftProofJs(PROOF_INPUTS[i], { warn: true });
      const dw = maxCh(gotW, wantW);
      worstProof = Math.max(worstProof, dw);
      if (dw > linLim) bad.push(`soft-proof-warn[${i}] got [${gotW}] want [${wantW}] err=${dw}/255`);
    }
    // White-balance Bradford adaptation presets
    for (const k of ['tungsten', 'warm', 'cloudy', 'shade']) {
      for (let i = 0; i < WB_INPUTS.length; i++) {
        const got = await sample(`#wb-${k}-${i}`);
        const want = evalWhiteBalanceJs(WB_INPUTS[i], k);
        const d = maxCh(got, want);
        worstWb = Math.max(worstWb, d);
        if (d > linLim) bad.push(`wb-${k}[${i}] got [${got}] want [${want}] err=${d}/255`);
      }
    }
    // ACES Filmic tone mapping stops
    for (const k of ['mid', 'low', 'high']) {
      for (let i = 0; i < ACES_INPUTS.length; i++) {
        const got = await sample(`#ac-${k}-${i}`);
        const want = evalAcesToneJs(ACES_INPUTS[i], k);
        const d = maxCh(got, want);
        worstAces = Math.max(worstAces, d);
        if (d > filmLim) bad.push(`aces-${k}[${i}] got [${got}] want [${want}] err=${d}/255`);
      }
    }
    // Split-tone, shadow-lift / highlight-recover, and saturation-adaptive vibrance
    let worstSplit = 0, worstShadow = 0, worstVib = 0;
    for (let i = 0; i < SPLIT_INPUTS.length; i++) {
      const got = await sample(`#st${i}`);
      const want = evalSplitToneJs(SPLIT_INPUTS[i]);
      const d = maxCh(got, want);
      worstSplit = Math.max(worstSplit, d);
      if (d > filmLim + 2) bad.push(`split-tone[${i}] got [${got}] want [${want}] err=${d}/255`);
    }
    for (const k of ['shadow', 'highlight']) {
      for (let i = 0; i < SHADOW_INPUTS.length; i++) {
        const got = await sample(`#sh-${k}-${i}`);
        const want = evalShadowLiftJs(SHADOW_INPUTS[i], k);
        const d = maxCh(got, want);
        worstShadow = Math.max(worstShadow, d);
        if (d > filmLim) bad.push(`shadow-${k}[${i}] got [${got}] want [${want}] err=${d}/255`);
      }
    }
    for (const k of ['mid', 'strong', 'muted']) {
      for (let i = 0; i < VIB_INPUTS.length; i++) {
        const got = await sample(`#vb-${k}-${i}`);
        const want = evalVibranceJs(VIB_INPUTS[i], k);
        const d = maxCh(got, want);
        worstVib = Math.max(worstVib, d);
        if (d > linLim) bad.push(`vibrance-${k}[${i}] got [${got}] want [${want}] err=${d}/255`);
      }
    }
    // Dark-Channel Dehaze, Bayer Dither + CMY Halftone, W3C Luma Curve + Tint, IRE False Color
    let worstDehaze = 0, worstDither = 0, worstLuma = 0, worstTint = 0, worstFalse = 0;
    for (let i = 0; i < DEHAZE_INPUTS.length; i++) {
      const got = await sample(`#dh${i}`);
      const want = evalDehazeUniformJs(DEHAZE_INPUTS[i]);
      const d = maxCh(got, want);
      worstDehaze = Math.max(worstDehaze, d);
      if (d > 8) bad.push(`dehaze[${i}] got [${got}] want [${want}] err=${d}/255`);
    }
    for (const [pref, label] of [['dt', 'dither'], ['ht', 'halftone']]) {
      for (let i = 0; i < DITHER_INPUTS.length; i++) {
        const buf = await page.locator(`#${pref}${i}`).screenshot();
        const img = PNG.sync.read(buf);
        const sum = [0, 0, 0];
        let nonBin = 0;
        const nPix = img.width * img.height;
        for (let k = 0; k < img.data.length; k += 4) {
          for (let c = 0; c < 3; c++) {
            const v = img.data[k + c];
            if (v !== 0 && v !== 255) nonBin++;
            sum[c] += v;
          }
        }
        const mean = sum.map((s) => Math.round(s / nPix));
        const d = maxCh(mean, DITHER_INPUTS[i]);
        worstDither = Math.max(worstDither, d);
        if (nonBin > 0) bad.push(`${label}[${i}] non-binary channels=${nonBin}`);
        if (d > 6) bad.push(`${label}[${i}] mean [${mean}] want [${DITHER_INPUTS[i]}] err=${d}/255`);
      }
    }
    for (let i = 0; i < LUMA_INPUTS.length; i++) {
      const gotL = await sample(`#lc${i}`);
      const wantL = evalLumaCurveJs(LUMA_INPUTS[i]);
      const dL = maxCh(gotL, wantL);
      worstLuma = Math.max(worstLuma, dL);
      if (dL > filmLim) bad.push(`luma-curve[${i}] got [${gotL}] want [${wantL}] err=${dL}/255`);
      const gotT = await sample(`#tl${i}`);
      const wantT = evalTintLumaJs(LUMA_INPUTS[i], [214, 154, 88]);
      const dT = maxCh(gotT, wantT);
      worstTint = Math.max(worstTint, dT);
      if (dT > filmLim) bad.push(`tint-luma[${i}] got [${gotT}] want [${wantT}] err=${dT}/255`);
    }
    for (let i = 0; i < FALSE_INPUTS.length; i++) {
      const got = await sample(`#fc${i}`);
      const want = evalFalseColorJs(FALSE_INPUTS[i]);
      const d = maxCh(got, want);
      worstFalse = Math.max(worstFalse, d);
      if (d > 2) bad.push(`false-color[${i}] got [${got}] want [${want}] err=${d}/255`);
    }

    return {
      name,
      bad,
      summary: `bt2390-pq ${worstPq.toExponential(2)}, zcam(24) z=${worstZ.toFixed(3)}% cam=${worstCam.toFixed(3)}%, film ${worstFilm}/255, dalton ${worstDalton}/255, glaze ${worstGlaze}/255, proof ${worstProof}/255, wb ${worstWb}/255, aces ${worstAces}/255, split ${worstSplit}/255, shadow ${worstShadow}/255, vib ${worstVib}/255, dehaze ${worstDehaze}/255, dither ${worstDither}/255, luma ${worstLuma}/255, tint ${worstTint}/255, false ${worstFalse}/255, anims=${pqGot.anims}, fonts=${pqGot.fonts}`,
    };
  } finally {
    await handle.close();
  }
});

let fail = 0;
for (const r of results) {
  if (r.bad.length) fail++;
  console.log(`${r.bad.length ? 'FAIL' : 'PASS'} ${r.name}: ${r.summary}${r.bad.length ? '\n  ' + r.bad.join('\n  ') : ''}`);
}
process.exit(fail ? 1 : 0);
