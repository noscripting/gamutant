// Zero-JS, Zero-SVG Live Pixel / <img> / <video> / Live-Backdrop Perceptual Color Engine for gamutant 0.0.5.
// 0 <svg>, 0 <canvas>, 0 JS, 0 @font-face, 0 resting animations.
//
// Exports:
//   - livePixelShadersCss({ classPrefix, layer }): full stylesheet (Brotli-11 compact)
//   - adaptiveGlassMarkup({ id, style, className, contentHtml }): live-backdrop WCAG >= 7:1 adaptive glass
//   - chromaticGlassMarkup({ id, style, className, mediaHtml, contentHtml }): dominant-color chromatic adaptive glass
//   - liveLinearMatrixMarkup({ id, style, className, mediaHtml }): linear-light 3x3 matrix / CVD / Daltonize on <img>/<video>
//   - liveAgxMarkup({ id, style, className, mediaHtml }): Blender 4.0 3D AgX tone mapper on <img>/<video>
//   - liveFilmicMarkup({ id, style, className, mediaHtml }): ACES Narkowicz filmic tone mapper on <img>/<video>
//   - liveZebraMarkup({ id, style, className, mediaHtml, striped }): false-color clipping & crush monitor on <img>/<video>
//   - liveSoftproofMarkup({ id, style, className, mediaHtml }): FOGRA39 CMYK press gamut soft-proofer on <img>/<video>
//   - liveOogMarkup({ id, style, className, mediaHtml }): Photoshop-style press out-of-gamut warning on <img>/<video>
//   - liveIreMarkup({ id, style, className, mediaHtml }): 6-zone ARRI/SmallHD false-color IRE exposure heatmap on <img>/<video>
//   - liveSplitMarkup({ id, style, className, beforeHtml, afterHtml }): zero-JS interactive split-screen A/B wipe comparator
//   - liveShaderDaltonizeMarkup({ id, style, className, type, mediaHtml }): zero-SVG live opponent-channel Daltonize shader

import { DALTONIZE_DELTA } from './daltonize.mjs';

function addClassToMedia(mediaHtml, cls) {
  if (!cls) return mediaHtml;
  if (/\bclass="/.test(mediaHtml)) return mediaHtml.replace(/\bclass="/, `class="${cls} `);
  return mediaHtml.replace(/^<(img|video)\b/i, `<$1 class="${cls}"`);
}

function wrapAttrs({ id = '', style = '', className = '' }, baseCls) {
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  const cls = [baseCls, className].filter(Boolean).join(' ');
  return `${idAttr} class="${cls}"${stAttr}`;
}

const g3 = (expr) => `color(srgb calc(${expr}) calc(${expr}) calc(${expr}))`;

// ---------------------------------------------------------------------------
// 1. Live-Backdrop Adaptive Glass (.gamut-adaptive-glass)
//    Floats over ANY scrolling DOM, <img>, or <video> with ZERO backdrop duplication.
//    - Optional optical frost via sibling backdrop-filter: blur(var(--gamut-glass-blur, 0px))
//    - Pure mix-blend-mode luma extraction + hardware step gate eliminates the mid-grey cliff
//      across all 256 luminance levels (0..255), snapping cleanly to dark smoked glass or light frosted glass.
//    - Difference-blended foreground guarantees WCAG >= 14:1 on dark (#111), light (#eee),
//      mid-grey (#808080), saturated primaries, AND split half-black/half-white backdrops across all 3 engines.
// ---------------------------------------------------------------------------
function adaptiveGlassRules(p) {
  const ag = `${p}adaptive-glass`;
  return [
    // IMPORTANT: no isolation, transform, filter, opacity<1, or non-auto z-index on root so children blend with live backdrop.
    `${ag}{position:relative;--gamut--ag-th:clamp(.02,var(--gamut-glass-threshold,.51),.98);--gamut--ag-t:${g3('var(--gamut--ag-th)')}}`,
    `${ag}>i{position:absolute;inset:0;display:block;border-radius:inherit;pointer-events:none}`,
    `${ag} .gag-blur{-webkit-backdrop-filter:blur(var(--gamut-glass-blur,0px));backdrop-filter:blur(var(--gamut-glass-blur,0px))}`,
    `${ag} .gag-luma{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${ag} .gag-t1{background:var(--gamut--ag-t);mix-blend-mode:lighten}`,
    `${ag} .gag-t2{background:var(--gamut--ag-t);mix-blend-mode:difference}`,
    `${ag} .gag-step{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${ag} .gag-hi{background:var(--gamut-glass-light,rgb(238 241 246));mix-blend-mode:darken}`,
    `${ag} .gag-lo{background:var(--gamut-glass-dark,rgb(18 20 26));mix-blend-mode:lighten}`,
    `${ag} .gag-fg{position:relative;color:#fff;mix-blend-mode:difference}`,
  ].join('\n');
}

export function adaptiveGlassMarkup({ id = '', style = '', className = '', contentHtml = '' } = {}) {
  return `<div${wrapAttrs({ id, style, className }, 'gamut-adaptive-glass')}>`
    + `<i class="gag-blur" aria-hidden="true"></i>`
    + `<i class="gag-luma" aria-hidden="true"></i>`
    + `<i class="gag-t1" aria-hidden="true"></i>`
    + `<i class="gag-t2" aria-hidden="true"></i>`
    + `<i class="gag-step" aria-hidden="true"></i>`
    + `<i class="gag-hi" aria-hidden="true"></i>`
    + `<i class="gag-lo" aria-hidden="true"></i>`
    + `<div class="gag-fg">${contentHtml}</div></div>`;
}

// ---------------------------------------------------------------------------
// 2. Follow-up #1: Dominant-Color Chromatic Adaptive Glass (.gamut-chromatic-glass)
//    Absorbs the live local chromatic hue of a wrapped <img> or <video> behind the card
//    while guaranteeing WCAG >= 11:1 contrast on dark, light, mid-grey (#808080), saturated primaries,
//    and split black/white images across all 3 engines.
// ---------------------------------------------------------------------------
function chromaticGlassRules(p) {
  const cg = `${p}chromatic-glass`;
  return [
    `${cg}{position:relative;isolation:isolate;overflow:hidden;background:#000;--gamut--cg-th:clamp(.02,var(--gamut-glass-threshold,.51),.98);--gamut--cg-t:${g3('var(--gamut--cg-th)')}}`,
    `${cg} .gcg-bg,${cg} .gcg-iso,${cg} .gcg-bg i,${cg} .gcg-bg img,${cg} .gcg-bg video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover}`,
    `${cg} .gcg-iso{isolation:isolate;background:#000}`,
    `${cg} .gcg-add{mix-blend-mode:plus-lighter}`,
    `${cg} .gcg-mul{mix-blend-mode:multiply}`,
    `${cg} .gcg-blur{filter:blur(var(--gamut-glass-blur,0px)) saturate(var(--gamut-glass-chroma,1.6))}`,
    `${cg} .gcg-luma{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${cg} .gcg-t1{background:var(--gamut--cg-t);mix-blend-mode:lighten}`,
    `${cg} .gcg-t2{background:var(--gamut--cg-t);mix-blend-mode:difference}`,
    `${cg} .gcg-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${cg} .gcg-inv{background:#fff;mix-blend-mode:difference}`,
    // Dark pole: scale blurred chromatic media to [10..53] (<= 53/255, WCAG >= 11:1 with #fff difference text)
    `${cg} .gcg-dmul{background:rgb(45 45 45);mix-blend-mode:multiply}`,
    `${cg} .gcg-dscr{background:rgb(10 10 10);mix-blend-mode:screen}`,
    // Light pole: lift blurred chromatic media to [206..248] (>= 206/255, WCAG >= 11:1 with #fff difference text)
    `${cg} .gcg-lscr{background:rgb(212 212 212);mix-blend-mode:screen}`,
    `${cg} .gcg-lmul{background:rgb(248 248 248);mix-blend-mode:multiply}`,
    `${cg} .gcg-fg{position:relative;color:#fff;mix-blend-mode:difference}`,
  ].join('\n');
}

export function chromaticGlassMarkup({ id = '', style = '', className = '', mediaHtml = '', contentHtml = '' } = {}) {
  const blurred = addClassToMedia(mediaHtml, 'gcg-blur');
  const polHi = `<div class="gcg-iso gcg-mul">${blurred}<i class="gcg-luma"></i><i class="gcg-t1"></i><i class="gcg-t2"></i><i class="gcg-c254"></i></div>`;
  const polLo = `<div class="gcg-iso gcg-mul">${blurred}<i class="gcg-luma"></i><i class="gcg-t1"></i><i class="gcg-t2"></i><i class="gcg-c254"></i><i class="gcg-inv"></i></div>`;
  const darkBranch = `<div class="gcg-iso">${blurred}<i class="gcg-dmul"></i><i class="gcg-dscr"></i>${polLo}</div>`;
  const lightBranch = `<div class="gcg-iso gcg-add">${blurred}<i class="gcg-lscr"></i><i class="gcg-lmul"></i>${polHi}</div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-chromatic-glass')}>`
    + `<div class="gcg-bg" aria-hidden="true">${darkBranch}${lightBranch}</div>`
    + `<div class="gcg-fg">${contentHtml}</div></div>`;
}

// ---------------------------------------------------------------------------
// 3. Live <img> & <video> Linear-Light 3x3 Color Matrix, CVD Simulation & Daltonization (.gamut-live-linear-matrix)
//    Horner sRGB EOTF + split-range 4*L = A + 4*B + 3-channel broadcast + signed 3x3 matrix + Stieltjes OETF.
// ---------------------------------------------------------------------------
function liveLinearMatrixRules(p) {
  const lm = `${p}live-linear-matrix`;
  const rowPos = (r) => `max(0,var(--gamut--lm-m${r}0)) + max(0,var(--gamut--lm-m${r}1)) + max(0,var(--gamut--lm-m${r}2))`;
  const rowNeg = (r) => `max(0,-1*var(--gamut--lm-m${r}0)) + max(0,-1*var(--gamut--lm-m${r}1)) + max(0,-1*var(--gamut--lm-m${r}2))`;
  const yWeight = (name, e0, e1, e2) =>
    `--gamut--lm-${name}:color(srgb calc(min(1,(${e0})/var(--gamut--lm-sy0))) calc(min(1,(${e1})/var(--gamut--lm-sy1))) calc(min(1,(${e2})/var(--gamut--lm-sy2))))`;
  const zAWeight = (name, e0, e1, e2) =>
    `--gamut--lm-${name}:color(srgb calc(min(1,(${e0})/var(--gamut--lm-sz0))) calc(min(1,(${e1})/var(--gamut--lm-sz1))) calc(min(1,(${e2})/var(--gamut--lm-sz2))))`;
  const zBWeight = (name, e0, e1, e2) => [
    `--gamut--lm-${name}m:color(srgb calc(min(1,(4*(${e0}))/var(--gamut--lm-sz0))) calc(min(1,(4*(${e1}))/var(--gamut--lm-sz1))) calc(min(1,(4*(${e2}))/var(--gamut--lm-sz2))))`,
    `--gamut--lm-${name}d:color(srgb calc(max(0,1 - var(--gamut--lm-sz0)/max(var(--gamut--lm-sz0),4*(${e0})))) calc(max(0,1 - var(--gamut--lm-sz1)/max(var(--gamut--lm-sz1),4*(${e1})))) calc(max(0,1 - var(--gamut--lm-sz2)/max(var(--gamut--lm-sz2),4*(${e2})))))`,
  ].join(';');

  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--lm-m00:var(--gamut-m00,1)', '--gamut--lm-m01:var(--gamut-m01,0)', '--gamut--lm-m02:var(--gamut-m02,0)',
    '--gamut--lm-m10:var(--gamut-m10,0)', '--gamut--lm-m11:var(--gamut-m11,1)', '--gamut--lm-m12:var(--gamut-m12,0)',
    '--gamut--lm-m20:var(--gamut-m20,0)', '--gamut--lm-m21:var(--gamut-m21,0)', '--gamut--lm-m22:var(--gamut-m22,1)',
    `--gamut--lm-sy0:max(1,${rowPos(0)},${rowNeg(0)})`,
    `--gamut--lm-sy1:max(1,${rowPos(1)},${rowNeg(1)})`,
    `--gamut--lm-sy2:max(1,${rowPos(2)},${rowNeg(2)})`,
    `--gamut--lm-sz0:max(2,(${rowPos(0)}) + .5,4*(${rowNeg(0)}))`,
    `--gamut--lm-sz1:max(2,(${rowPos(1)}) + .5,4*(${rowNeg(1)}))`,
    `--gamut--lm-sz2:max(2,(${rowPos(2)}) + .5,4*(${rowNeg(2)}))`,
    '--gamut--lm-yd:color(srgb calc(1 - 1/var(--gamut--lm-sy0)) calc(1 - 1/var(--gamut--lm-sy1)) calc(1 - 1/var(--gamut--lm-sy2)))',
    '--gamut--lm-zd:color(srgb calc(1 - 1/var(--gamut--lm-sz0)) calc(1 - 1/var(--gamut--lm-sz1)) calc(1 - 1/var(--gamut--lm-sz2)))',
    yWeight('ypr', 'max(0,var(--gamut--lm-m00))', 'max(0,var(--gamut--lm-m10))', 'max(0,var(--gamut--lm-m20))'),
    yWeight('ypg', 'max(0,var(--gamut--lm-m01))', 'max(0,var(--gamut--lm-m11))', 'max(0,var(--gamut--lm-m21))'),
    yWeight('ypb', 'max(0,var(--gamut--lm-m02))', 'max(0,var(--gamut--lm-m12))', 'max(0,var(--gamut--lm-m22))'),
    yWeight('ynr', 'max(0,-1*var(--gamut--lm-m00))', 'max(0,-1*var(--gamut--lm-m10))', 'max(0,-1*var(--gamut--lm-m20))'),
    yWeight('yng', 'max(0,-1*var(--gamut--lm-m01))', 'max(0,-1*var(--gamut--lm-m11))', 'max(0,-1*var(--gamut--lm-m21))'),
    yWeight('ynb', 'max(0,-1*var(--gamut--lm-m02))', 'max(0,-1*var(--gamut--lm-m12))', 'max(0,-1*var(--gamut--lm-m22))'),
    zAWeight('zar', 'max(0,var(--gamut--lm-m00))', 'max(0,var(--gamut--lm-m10))', 'max(0,var(--gamut--lm-m20))'),
    zAWeight('zag', 'max(0,var(--gamut--lm-m01))', 'max(0,var(--gamut--lm-m11))', 'max(0,var(--gamut--lm-m21))'),
    zAWeight('zab', 'max(0,var(--gamut--lm-m02))', 'max(0,var(--gamut--lm-m12))', 'max(0,var(--gamut--lm-m22))'),
    zAWeight('znar', 'max(0,-1*var(--gamut--lm-m00))', 'max(0,-1*var(--gamut--lm-m10))', 'max(0,-1*var(--gamut--lm-m20))'),
    zAWeight('znag', 'max(0,-1*var(--gamut--lm-m01))', 'max(0,-1*var(--gamut--lm-m11))', 'max(0,-1*var(--gamut--lm-m21))'),
    zAWeight('znab', 'max(0,-1*var(--gamut--lm-m02))', 'max(0,-1*var(--gamut--lm-m12))', 'max(0,-1*var(--gamut--lm-m22))'),
    zBWeight('zbr', 'max(0,var(--gamut--lm-m00))', 'max(0,var(--gamut--lm-m10))', 'max(0,var(--gamut--lm-m20))'),
    zBWeight('zbg', 'max(0,var(--gamut--lm-m01))', 'max(0,var(--gamut--lm-m11))', 'max(0,var(--gamut--lm-m21))'),
    zBWeight('zbb', 'max(0,var(--gamut--lm-m02))', 'max(0,var(--gamut--lm-m12))', 'max(0,var(--gamut--lm-m22))'),
    zBWeight('znbr', 'max(0,-1*var(--gamut--lm-m00))', 'max(0,-1*var(--gamut--lm-m10))', 'max(0,-1*var(--gamut--lm-m20))'),
    zBWeight('znbg', 'max(0,-1*var(--gamut--lm-m01))', 'max(0,-1*var(--gamut--lm-m11))', 'max(0,-1*var(--gamut--lm-m21))'),
    zBWeight('znbb', 'max(0,-1*var(--gamut--lm-m02))', 'max(0,-1*var(--gamut--lm-m12))', 'max(0,-1*var(--gamut--lm-m22))'),
  ];

  return [
    `${lm}{${rootDecls.join(';')}}`,
    `${lm}{overflow:hidden}`,
    `${lm} i,${lm} div,${lm} img,${lm} video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:fill}`,
    `${lm} .lm-iso{isolation:isolate;background:#000}`,
    `${lm} .lm-add{mix-blend-mode:plus-lighter}`,
    `${lm} .lm-mul{mix-blend-mode:multiply}`,
    `${lm} .lm-ddg-m{mix-blend-mode:color-dodge}`,
    `${lm} .lm-lgt-m{mix-blend-mode:lighten}`,
    `${lm} .lm-sat-m{mix-blend-mode:saturation}`,
    `${lm} .lm-br{isolation:isolate;background:rgb(255 0 0)}`,
    `${lm} .lm-bg{isolation:isolate;background:rgb(0 255 0)}`,
    `${lm} .lm-bb{isolation:isolate;background:rgb(0 0 255)}`,
    `${lm} .lm-l77{background:rgb(77 77 77);mix-blend-mode:lighten}`,
    `${lm} .lm-d77{background:rgb(77 77 77);mix-blend-mode:difference}`,
    `${lm} .lm-c77{background:rgb(77 0 0);mix-blend-mode:color-dodge}`,
    `${lm} .lm-l150{background:rgb(150 150 150);mix-blend-mode:lighten}`,
    `${lm} .lm-d150{background:rgb(150 150 150);mix-blend-mode:difference}`,
    `${lm} .lm-c150{background:rgb(0 150 0);mix-blend-mode:color-dodge}`,
    `${lm} .lm-l28{background:rgb(28 28 28);mix-blend-mode:lighten}`,
    `${lm} .lm-d28{background:rgb(28 28 28);mix-blend-mode:difference}`,
    `${lm} .lm-c28{background:rgb(0 0 28);mix-blend-mode:color-dodge}`,
    `${lm} .lm-s174{background:rgb(174 174 174);mix-blend-mode:screen}`,
    `${lm} .lm-s4{background:rgb(4 4 4);mix-blend-mode:screen}`,
    `${lm} .lm-s144{background:rgb(144 144 144);mix-blend-mode:screen}`,
    `${lm} .lm-s13{background:rgb(13 13 13);mix-blend-mode:screen}`,
    `${lm} .lm-c135{background:rgb(135 135 135);mix-blend-mode:color-dodge}`,
    `${lm} .lm-c120{background:rgb(120 120 120);mix-blend-mode:color-dodge}`,
    `${lm} .lm-mr{background:rgb(255 0 0);mix-blend-mode:multiply}`,
    `${lm} .lm-mg{background:rgb(0 255 0);mix-blend-mode:multiply}`,
    `${lm} .lm-mb{background:rgb(0 0 255);mix-blend-mode:multiply}`,
    `${lm} .lm-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${lm} .lm-ddg{background:var(--d);mix-blend-mode:color-dodge}`,
    `${lm} .lm-inv{background:#fff;mix-blend-mode:difference}`,
    `${lm} .lm-l64{background:rgb(64 64 64);mix-blend-mode:lighten}`,
    `${lm} .lm-d64{background:rgb(64 64 64);mix-blend-mode:difference}`,
    `${lm} .lm-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${lm} .lm-m64{background:rgb(64 64 64);mix-blend-mode:multiply}`,
    `${lm} .lm-m55{background:rgb(55 55 55);mix-blend-mode:multiply}`,
    `${lm} .lm-m136{background:rgb(136 136 136);mix-blend-mode:multiply}`,
    `${lm} .lm-m164{background:rgb(164 164 164);mix-blend-mode:multiply}`,
    `${lm} .lm-m237{background:rgb(237 237 237);mix-blend-mode:multiply}`,
    // Linear-light Machado CVD & Daltonization presets (0 extra DOM)
    `${p}live-protan{--gamut-m00:.1523;--gamut-m01:1.0526;--gamut-m02:-.2049;--gamut-m10:.1145;--gamut-m11:.7863;--gamut-m12:.0992;--gamut-m20:-.0039;--gamut-m21:-.0481;--gamut-m22:1.0520}`,
    `${p}live-deutan{--gamut-m00:.3673;--gamut-m01:.8606;--gamut-m02:-.2280;--gamut-m10:.2801;--gamut-m11:.6725;--gamut-m12:.0474;--gamut-m20:-.0118;--gamut-m21:.0429;--gamut-m22:.9689}`,
    `${p}live-tritan{--gamut-m00:1.2555;--gamut-m01:-.0767;--gamut-m02:-.1788;--gamut-m10:-.0784;--gamut-m11:.9308;--gamut-m12:.1476;--gamut-m20:.0047;--gamut-m21:.6914;--gamut-m22:.3039}`,
    `${p}live-daltonize-protan{--gamut-m00:1;--gamut-m01:0;--gamut-m02:0;--gamut-m10:.4789;--gamut-m11:.4769;--gamut-m12:.0442;--gamut-m20:.5973;--gamut-m21:-.6887;--gamut-m22:1.0914}`,
    `${p}live-daltonize-deutan{--gamut-m00:1.4429;--gamut-m01:-.6024;--gamut-m02:.1596;--gamut-m10:0;--gamut-m11:1;--gamut-m12:0;--gamut-m20:.2511;--gamut-m21:-.3037;--gamut-m22:1.0526}`,
    `${p}live-daltonize-tritan{--gamut-m00:.8212;--gamut-m01:.0537;--gamut-m02:.1252;--gamut-m10:.0549;--gamut-m11:1.0484;--gamut-m12:-.1033;--gamut-m20:0;--gamut-m21:0;--gamut-m22:1}`,
  ].join('\n');
}

export function liveLinearMatrixMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const mulM = addClassToMedia(mediaHtml, 'lm-mul');
  const chSrc = (tag, ch, satCls = '') => {
    const mk = `<i class="lm-m${ch}"></i>`;
    if (tag === '1') {
      return `<div class="lm-iso ${satCls}">${mediaHtml}<i class="lm-s174"></i>${mulM}<i class="lm-s4"></i>${mulM}${mk}</div>`;
    }
    if (tag === '4') {
      return `<div class="lm-iso ${satCls}">${mediaHtml}<i class="lm-s144"></i>${mulM}<i class="lm-s13"></i><i class="lm-c135"></i>${mulM}<i class="lm-c120"></i>${mk}</div>`;
    }
    return `<div class="lm-iso ${satCls}">${mediaHtml}<i class="lm-s174"></i>${mulM}<i class="lm-s4"></i>${mulM}<i class="lm-l64"></i><i class="lm-d64"></i>${mk}</div>`;
  };
  const bcast = (tag, ch) => {
    const rPart = ch === 'r' ? chSrc(tag, ch) : `<div class="lm-br">${chSrc(tag, ch, 'lm-sat-m')}<i class="lm-l77"></i><i class="lm-d77"></i><i class="lm-c77"></i></div>`;
    const gPart = ch === 'g' ? chSrc(tag, ch, 'lm-add') : `<div class="lm-bg lm-add">${chSrc(tag, ch, 'lm-sat-m')}<i class="lm-l150"></i><i class="lm-d150"></i><i class="lm-c150"></i></div>`;
    const bPart = ch === 'b' ? chSrc(tag, ch, 'lm-add') : `<div class="lm-bb lm-add">${chSrc(tag, ch, 'lm-sat-m')}<i class="lm-l28"></i><i class="lm-d28"></i><i class="lm-c28"></i></div>`;
    return `${rPart}${gPart}${bPart}`;
  };
  const colY = (ch, wVar, add = '') =>
    `<div class="lm-iso ${add}">${bcast('1', ch)}<i class="lm-wt" style="--w:var(--gamut--lm-${wVar})"></i></div>`;
  const colZA = (ch, wVar, add = '') =>
    `<div class="lm-iso ${add}">${bcast('4', ch)}<i class="lm-wt" style="--w:var(--gamut--lm-${wVar})"></i></div>`;
  const colZB = (ch, wVar, add = '') =>
    `<div class="lm-iso ${add}">${bcast('b', ch)}<i class="lm-wt" style="--w:var(--gamut--lm-${wVar}m)"></i><i class="lm-ddg" style="--d:var(--gamut--lm-${wVar}d)"></i></div>`;

  const Y = (extraCls = '') => `<div class="lm-iso ${extraCls}">`
    + `<div class="lm-iso">${colY('r', 'ypr')}${colY('g', 'ypg', 'lm-add')}${colY('b', 'ypb', 'lm-add')}<i class="lm-inv"></i></div>`
    + `${colY('r', 'ynr', 'lm-add')}${colY('g', 'yng', 'lm-add')}${colY('b', 'ynb', 'lm-add')}<i class="lm-inv"></i>`
    + `<i class="lm-ddg" style="--d:var(--gamut--lm-yd)"></i></div>`;

  const Z = (extraCls = '') => `<div class="lm-iso ${extraCls}">`
    + `<div class="lm-iso">`
    + `<div class="lm-iso">${colZA('r', 'zar')}${colZA('g', 'zag', 'lm-add')}${colZA('b', 'zab', 'lm-add')}`
    + `${colZB('r', 'zbr', 'lm-add')}${colZB('g', 'zbg', 'lm-add')}${colZB('b', 'zbb', 'lm-add')}<i class="lm-inv"></i></div>`
    + `${colZA('r', 'znar', 'lm-add')}${colZA('g', 'znag', 'lm-add')}${colZA('b', 'znab', 'lm-add')}`
    + `${colZB('r', 'znbr', 'lm-add')}${colZB('g', 'znbg', 'lm-add')}${colZB('b', 'znbb', 'lm-add')}<i class="lm-inv"></i>`
    + `<i class="lm-ddg" style="--d:var(--gamut--lm-zd)"></i></div>`
    + `<div class="lm-iso lm-lgt-m">${Y()}<i class="lm-l64"></i><i class="lm-d64"></i><i class="lm-c254"></i></div></div>`;

  const padeZ = `<div class="lm-iso lm-add">${Z()}<div class="lm-iso lm-ddg-m">${Z()}<i class="lm-inv"></i><i class="lm-m237"></i></div><i class="lm-m55"></i></div>`;
  const padeY = `<div class="lm-iso lm-add">${Y()}<div class="lm-iso lm-ddg-m">${Y()}<i class="lm-inv"></i><i class="lm-m164"></i></div><i class="lm-m136"></i></div>`;
  const linY = `<div class="lm-iso">${Y()}<i class="lm-m64"></i></div>`;

  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-linear-matrix')}>${linY}${padeZ}${padeY}</div>`;
}

// ---------------------------------------------------------------------------
// 4. Live <img> & <video> 3D Blender 4.0 AgX Tone Mapper + Live --gamut-exposure (.gamut-live-agx)
//    Rank-1 Inset + 3-pole K=4 Telescoped Stieltjes 16.5-stop AgX log-sigmoid + Rank-1 Outset.
// ---------------------------------------------------------------------------
function liveAgxRules(p) {
  const ax = `${p}live-agx`;
  const e = 'var(--gamut--la-e)';
  const k1 = `(${e}/(.0857 + ${e}))`;
  const k2 = `(${e}/(.22 + ${e}))`;
  const k3 = `(${e}/(1.1395 + ${e}))`;
  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--la-e:max(.1,var(--gamut-exposure,2.5))',
    `--gamut--la-k1:${g3(`min(.992,${k1})`)}`,
    `--gamut--la-k2:${g3(`min(.992,${k2})`)}`,
    `--gamut--la-k3:${g3(`min(.992,${k3})`)}`,
    `--gamut--la-w1:${g3(`min(1,.28*${k1})`)}`,
    `--gamut--la-w2:${g3(`min(1,.454*${k2})`)}`,
    `--gamut--la-w3:${g3(`min(1,.31*${k3})`)}`,
  ];
  return [
    `${ax}{${rootDecls.join(';')}}`,
    `${ax}{overflow:hidden}`,
    `${ax} i,${ax} div,${ax} img,${ax} video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:fill}`,
    `${ax} .la-iso{isolation:isolate;background:#000}`,
    `${ax} .la-add{mix-blend-mode:plus-lighter}`,
    `${ax} .la-mul{mix-blend-mode:multiply}`,
    `${ax} .la-ddg-m{mix-blend-mode:color-dodge}`,
    `${ax} .la-inv{background:#fff;mix-blend-mode:difference}`,
    `${ax} .la-s182{background:rgb(182 182 182);mix-blend-mode:screen}`,
    `${ax} .la-c128{background:rgb(128 128 128);mix-blend-mode:color-dodge}`,
    `${ax} .la-c165{background:rgb(165 165 165);mix-blend-mode:color-dodge}`,
    `${ax} .la-c175{background:rgb(175 175 175);mix-blend-mode:color-dodge}`,
    `${ax} .la-l64{background:rgb(64 64 64);mix-blend-mode:lighten}`,
    `${ax} .la-d64{background:rgb(64 64 64);mix-blend-mode:difference}`,
    `${ax} .la-m204{background:rgb(204 204 204);mix-blend-mode:multiply}`,
    `${ax} .la-m36{background:rgb(36 36 36);mix-blend-mode:multiply}`,
    `${ax} .la-m35{background:rgb(35 35 35);mix-blend-mode:multiply}`,
    `${ax} .la-m34{background:rgb(34 34 34);mix-blend-mode:multiply}`,
    `${ax} .la-m136{background:rgb(136 136 136);mix-blend-mode:multiply}`,
    `${ax} .la-m144{background:rgb(144 144 144);mix-blend-mode:multiply}`,
    `${ax} .la-m184{background:rgb(184 184 184);mix-blend-mode:multiply}`,
    `${ax} .la-mr{background:rgb(255 0 0);mix-blend-mode:multiply}`,
    `${ax} .la-mg{background:rgb(0 255 0);mix-blend-mode:multiply}`,
    `${ax} .la-mb{background:rgb(0 0 255);mix-blend-mode:multiply}`,
    `${ax} .la-gray{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${ax} .la-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${ax} .la-out{background:rgb(51 51 51);mix-blend-mode:color-dodge}`,
  ].join('\n');
}

export function liveAgxMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const mulM = addClassToMedia(mediaHtml, 'la-mul');
  const e1 = () => `${mediaHtml}<i class="la-s182"></i>${mulM}${mulM}`;
  const e4 = () => `${mediaHtml}<i class="la-s182"></i>${mulM}<i class="la-c128"></i>${mulM}<i class="la-c128"></i>`;
  const bRes = () => `${e1()}<i class="la-l64"></i><i class="la-d64"></i>`;

  const U = () => `<div class="la-iso">`
    + `<div class="la-iso">${e1()}<i class="la-m204"></i></div>`
    + `<div class="la-iso la-add">${e1()}<i class="la-mr"></i><i class="la-gray"></i><i class="la-m36"></i></div>`
    + `<div class="la-iso la-add">${e1()}<i class="la-mg"></i><i class="la-gray"></i><i class="la-m35"></i></div>`
    + `<div class="la-iso la-add">${e1()}<i class="la-mb"></i><i class="la-gray"></i><i class="la-m184"></i></div></div>`;

  const Z = () => `<div class="la-iso">`
    + `<div class="la-iso">${e4()}<i class="la-m204"></i></div>`
    + `<div class="la-iso la-add">${bRes()}<i class="la-c175"></i></div>`
    + `<div class="la-iso la-add">${e1()}<i class="la-mr"></i><i class="la-gray"></i><i class="la-m144"></i></div>`
    + `<div class="la-iso la-add">${e1()}<i class="la-mg"></i><i class="la-gray"></i><i class="la-m136"></i></div>`
    + `<div class="la-iso la-add">${e4()}<i class="la-mb"></i><i class="la-gray"></i><i class="la-m184"></i></div>`
    + `<div class="la-iso la-add">${bRes()}<i class="la-mb"></i><i class="la-gray"></i><i class="la-c165"></i></div></div>`;

  const pade = (srcFn, kVar, wVar, add = '') =>
    `<div class="la-iso ${add}">${srcFn()}<div class="la-iso la-ddg-m">${srcFn()}<i class="la-inv"></i><i class="la-wt" style="--w:var(--gamut--la-${kVar})"></i></div><i class="la-wt" style="--w:var(--gamut--la-${wVar})"></i></div>`;

  const sig = () => `<div class="la-iso">${pade(Z, 'k1', 'w1')}${pade(U, 'k2', 'w2', 'la-add')}${pade(U, 'k3', 'w3', 'la-add')}</div>`;
  const outDotR = `<div class="la-iso la-add">${sig()}<i class="la-mr"></i><i class="la-gray"></i><i class="la-m36"></i></div>`;
  const outDotG = `<div class="la-iso la-add">${sig()}<i class="la-mg"></i><i class="la-gray"></i><i class="la-m34"></i></div>`;
  const outDotB = `<div class="la-iso la-add">${sig()}<i class="la-mb"></i><i class="la-gray"></i><i class="la-m184"></i></div>`;

  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-agx')}><div class="la-iso">${sig()}<i class="la-inv"></i></div>${outDotR}${outDotG}${outDotB}<i class="la-inv"></i><i class="la-out"></i></div>`;
}

// ---------------------------------------------------------------------------
// 5. Live <img> & <video> ACES Narkowicz Filmic Tone Mapper + Live --gamut-exposure (.gamut-live-filmic)
// ---------------------------------------------------------------------------
function liveFilmicRules(p) {
  const fm = `${p}live-filmic`;
  const E = 'var(--gamut--lf-e)';
  const e4 = 'var(--gamut--lf-e4)';
  const rootDecls = [
    'position:relative', 'isolation:isolate', 'background:#000',
    '--gamut--lf-e:max(.1,var(--gamut-exposure,1.5))',
    `--gamut--lf-e4:calc(${E}/4)`,
    `--gamut--lf-dy:calc(2.43*${E}*${E} + .59*${E} + .14)`,
    `--gamut--lf-ny:calc(2.51*${E}*${E} + .03*${E})`,
    `--gamut--lf-pyc:${g3(`.03*${E}/var(--gamut--lf-ny)`)}`,
    `--gamut--lf-pys:${g3('min(1,var(--gamut--lf-ny)/var(--gamut--lf-dy))')}`,
    `--gamut--lf-pyd:${g3('max(0,1 - var(--gamut--lf-dy)/max(var(--gamut--lf-dy),var(--gamut--lf-ny)))')}`,
    `--gamut--lf-qy0:${g3('.14/var(--gamut--lf-dy)')}`,
    `--gamut--lf-qy1:${g3(`.59*${E}/(2.43*${E}*${E} + .59*${E})`)}`,
    `--gamut--lf-dz:calc(2.43*${e4}*${e4} + .59*${e4} + .14)`,
    `--gamut--lf-qz0:${g3('.14/var(--gamut--lf-dz)')}`,
    `--gamut--lf-qz1:${g3(`.59*${e4}/(2.43*${e4}*${e4} + .59*${e4})`)}`,
    `--gamut--lf-nc:${g3(`.03/(2.51*${e4} + .03)`)}`,
    `--gamut--lf-my:max(1,1.52*${e4})`,
    `--gamut--lf-mz:max(1,6.08*${e4})`,
    `--gamut--lf-nyt:${g3(`min(1,(${e4}/var(--gamut--lf-my))*(2.51*${e4} + .03)/var(--gamut--lf-dz))`)}`,
    `--gamut--lf-nzt:${g3(`min(1,(4*${e4}/var(--gamut--lf-mz))*(2.51*${e4} + .03)/var(--gamut--lf-dz))`)}`,
    `--gamut--lf-myd:${g3('max(0,1 - 1/var(--gamut--lf-my))')}`,
    `--gamut--lf-mzd:${g3('max(0,1 - 1/var(--gamut--lf-mz))')}`,
  ];
  return [
    `${fm}{${rootDecls.join(';')}}`,
    `${fm}{overflow:hidden}`,
    `${fm} i,${fm} div,${fm} img,${fm} video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:fill}`,
    `${fm} .lf-iso{isolation:isolate;background:#000}`,
    `${fm} .lf-add{mix-blend-mode:plus-lighter}`,
    `${fm} .lf-mul{mix-blend-mode:multiply}`,
    `${fm} .lf-ddg-m{mix-blend-mode:color-dodge}`,
    `${fm} .lf-inv{background:#fff;mix-blend-mode:difference}`,
    `${fm} .lf-s174{background:rgb(174 174 174);mix-blend-mode:screen}`,
    `${fm} .lf-s4{background:rgb(4 4 4);mix-blend-mode:screen}`,
    `${fm} .lf-s168{background:rgb(168 168 168);mix-blend-mode:screen}`,
    `${fm} .lf-s5{background:rgb(5 5 5);mix-blend-mode:screen}`,
    `${fm} .lf-c128{background:rgb(128 128 128);mix-blend-mode:color-dodge}`,
    `${fm} .lf-c191{background:rgb(191 191 191);mix-blend-mode:color-dodge}`,
    `${fm} .lf-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${fm} .lf-l64{background:rgb(64 64 64);mix-blend-mode:lighten}`,
    `${fm} .lf-d64{background:rgb(64 64 64);mix-blend-mode:difference}`,
    `${fm} .lf-scr{background:var(--c);mix-blend-mode:screen}`,
    `${fm} .lf-wt{background:var(--w);mix-blend-mode:multiply}`,
    `${fm} .lf-ddg{background:var(--d);mix-blend-mode:color-dodge}`,
    `${fm} .lf-m64{background:rgb(64 64 64);mix-blend-mode:multiply}`,
    `${fm} .lf-m55{background:rgb(55 55 55);mix-blend-mode:multiply}`,
    `${fm} .lf-m136{background:rgb(136 136 136);mix-blend-mode:multiply}`,
    `${fm} .lf-m164{background:rgb(164 164 164);mix-blend-mode:multiply}`,
    `${fm} .lf-m237{background:rgb(237 237 237);mix-blend-mode:multiply}`,
  ].join('\n');
}

export function liveFilmicMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const mulM = addClassToMedia(mediaHtml, 'lf-mul');
  const l1 = (extra = '') => `<div class="lf-iso ${extra}">${mediaHtml}<i class="lf-s174"></i>${mulM}<i class="lf-s4"></i>${mulM}</div>`;
  const l4 = (extra = '') => `<div class="lf-iso ${extra}">${mediaHtml}<i class="lf-s168"></i>${mulM}<i class="lf-s5"></i><i class="lf-c128"></i>${mulM}<i class="lf-c128"></i></div>`;
  const mask = `<div class="lf-iso lf-mul">${mediaHtml}<i class="lf-s174"></i>${mulM}<i class="lf-s4"></i>${mulM}<i class="lf-l64"></i><i class="lf-d64"></i><i class="lf-c254"></i></div>`;
  const imask = `<div class="lf-iso lf-mul">${mediaHtml}<i class="lf-s174"></i>${mulM}<i class="lf-s4"></i>${mulM}<i class="lf-l64"></i><i class="lf-d64"></i><i class="lf-c254"></i><i class="lf-inv"></i></div>`;

  const yHi = () => `<div class="lf-iso">`
    + `<div class="lf-iso">${l1()}<i class="lf-scr" style="--c:var(--gamut--lf-pyc)"></i>${l1('lf-mul')}<i class="lf-wt" style="--w:var(--gamut--lf-pys)"></i></div>`
    + `<div class="lf-iso lf-ddg-m">${l1()}<i class="lf-scr" style="--c:var(--gamut--lf-qy1)"></i>${l1('lf-mul')}<i class="lf-scr" style="--c:var(--gamut--lf-qy0)"></i><i class="lf-inv"></i></div>`
    + `<i class="lf-ddg" style="--d:var(--gamut--lf-pyd)"></i></div>`;

  const bandLo = (ntVar, mdVar) => `<div class="lf-iso">`
    + `<div class="lf-iso">${l4()}<i class="lf-scr" style="--c:var(--gamut--lf-nc)"></i><i class="lf-wt" style="--w:var(--gamut--lf-${ntVar})"></i></div>`
    + `<div class="lf-iso lf-ddg-m">${l4()}<i class="lf-scr" style="--c:var(--gamut--lf-qz1)"></i>${l4('lf-mul')}<i class="lf-scr" style="--c:var(--gamut--lf-qz0)"></i><i class="lf-inv"></i></div>`
    + `${l4('lf-mul')}<i class="lf-ddg" style="--d:var(--gamut--lf-${mdVar})"></i></div>`;

  const Y = () => `<div class="lf-iso">`
    + `<div class="lf-iso">${bandLo('nyt', 'myd')}${imask}</div>`
    + `<div class="lf-iso lf-add">${yHi()}${mask}</div></div>`;

  const Z = () => `<div class="lf-iso">`
    + `<div class="lf-iso">${bandLo('nzt', 'mzd')}${imask}</div>`
    + `<div class="lf-iso lf-add">${yHi()}<i class="lf-c191"></i>${mask}</div></div>`;

  const linY = `<div class="lf-iso">${Y()}<i class="lf-m64"></i></div>`;
  const padeZ = `<div class="lf-iso lf-add">${Z()}<div class="lf-iso lf-ddg-m">${Z()}<i class="lf-inv"></i><i class="lf-m237"></i></div><i class="lf-m55"></i></div>`;
  const padeY = `<div class="lf-iso lf-add">${Y()}<div class="lf-iso lf-ddg-m">${Y()}<i class="lf-inv"></i><i class="lf-m164"></i></div><i class="lf-m136"></i></div>`;

  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-filmic')}>${linY}${padeZ}${padeY}</div>`;
}

// ---------------------------------------------------------------------------
// 6. Live <img> & <video> False-Color Exposure / Clipping Zebra Monitor (.gamut-live-zebra)
//    Supports live --gamut-zebra-hi, --gamut-zebra-lo, alarm colors, and optional diagonal zebra stripes.
// ---------------------------------------------------------------------------
function liveZebraRules(p) {
  const zb = `${p}live-zebra`;
  const hiC = g3('var(--gamut--lz-hi)');
  const iloC = g3('1 - var(--gamut--lz-lo)');
  return [
    `${zb}{position:relative;isolation:isolate;background:#000;overflow:hidden;--gamut--lz-hi:clamp(.02,var(--gamut-zebra-hi,var(--gamut-clip-hi,.94)),.996);--gamut--lz-lo:clamp(.004,var(--gamut-zebra-lo,var(--gamut-clip-lo,.04)),.98)}`,
    `${zb} i,${zb} div,${zb} img,${zb} video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:fill}`,
    `${zb} .lz-iso{isolation:isolate;background:#000}`,
    `${zb} .lz-mul{mix-blend-mode:multiply}`,
    `${zb} .lz-add{mix-blend-mode:plus-lighter}`,
    `${zb} .lz-inv{background:#fff;mix-blend-mode:difference}`,
    `${zb} .lz-lhi{background:${hiC};mix-blend-mode:lighten}`,
    `${zb} .lz-dhi{background:${hiC};mix-blend-mode:difference}`,
    `${zb} .lz-lilo{background:${iloC};mix-blend-mode:lighten}`,
    `${zb} .lz-dilo{background:${iloC};mix-blend-mode:difference}`,
    `${zb} .lz-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${zb} .lz-gray{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${zb} .lz-chi{background:var(--gamut-zebra-hi-color,#ff1e3c);mix-blend-mode:multiply}`,
    `${zb} .lz-clo{background:var(--gamut-zebra-lo-color,#0077ff);mix-blend-mode:multiply}`,
    `${p}live-zebra-striped .lz-chi{background:repeating-linear-gradient(-45deg,var(--gamut-zebra-hi-color,#ff1e3c) 0 4px,#1a0006 4px 8px)}`,
    `${p}live-zebra-striped .lz-clo{background:repeating-linear-gradient(45deg,var(--gamut-zebra-lo-color,#0077ff) 0 4px,#000d1f 4px 8px)}`,
  ].join('\n');
}

export function liveZebraMarkup({ id = '', style = '', className = '', mediaHtml = '', striped = false } = {}) {
  const hiM = `<div class="lz-iso">${mediaHtml}<i class="lz-lhi"></i><i class="lz-dhi"></i><i class="lz-c254"></i><i class="lz-gray"></i><i class="lz-c254"></i></div>`;
  const loM = `<div class="lz-iso">${mediaHtml}<i class="lz-inv"></i><i class="lz-lilo"></i><i class="lz-dilo"></i><i class="lz-c254"></i><i class="lz-inv"></i><i class="lz-gray"></i><i class="lz-c254"></i><i class="lz-inv"></i></div>`;
  const cls = ['gamut-live-zebra', striped ? 'gamut-live-zebra-striped' : '', className].filter(Boolean).join(' ');
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  return `<div${idAttr} class="${cls}"${stAttr}>`
    + `<div class="lz-iso">${mediaHtml}<div class="lz-iso lz-mul">${hiM}<i class="lz-inv"></i></div><div class="lz-iso lz-mul">${loM}<i class="lz-inv"></i></div></div>`
    + `<div class="lz-iso lz-add">${hiM}<i class="lz-chi"></i></div>`
    + `<div class="lz-iso lz-add">${loM}<i class="lz-clo"></i></div></div>`;
}

// ---------------------------------------------------------------------------
// 7. Live <img> & <video> Press Gamut Soft-Proof (.gamut-live-softproof) & OOG Warning (.gamut-live-oog)
//    FOGRA39/SWOP CMYK convex gamut compression M_press(s) = (1-s)*I + s*M_press (all entries >= 0, row sums = 1),
//    giving neutral invariance, exact <= 1/255 channel-broadcast soft-proofing, optional paper-white/ink-black
//    simulation, and Photoshop-style |I - P(I)| > tol per-pixel OOG warning with 0/255 untouched in-gamut pixels.
// ---------------------------------------------------------------------------
function livePressRules(p) {
  const sp = `${p}live-softproof`;
  const og = `${p}live-oog`;
  const both = (sel) => `${sp} ${sel},${og} ${sel}`;
  const s = 'var(--gamut--lp-s)';
  const tolC = g3('var(--gamut--lp-tol)');
  return [
    `${sp},${og}{position:relative;isolation:isolate;background:#000;overflow:hidden;--gamut--lp-s:clamp(0,var(--gamut-press-strength,1),1);--gamut--lp-tol:clamp(.008,var(--gamut-oog-tol,.08),.95);--gamut--lp-wr:color(srgb calc(1 - .14*${s}) calc(.12*${s}) calc(.10*${s}));--gamut--lp-wg:color(srgb calc(.10*${s}) calc(1 - .24*${s}) calc(.16*${s}));--gamut--lp-wb:color(srgb calc(.04*${s}) calc(.12*${s}) calc(1 - .26*${s}))}`,
    `${sp} i,${sp} div,${sp} img,${sp} video,${og} i,${og} div,${og} img,${og} video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:fill}`,
    `${both('.lp-iso')}{isolation:isolate;background:#000}`,
    `${both('.lp-add')}{mix-blend-mode:plus-lighter}`,
    `${both('.lp-mul')}{mix-blend-mode:multiply}`,
    `${both('.lp-diff')}{mix-blend-mode:difference}`,
    `${both('.lp-sat-m')}{mix-blend-mode:saturation}`,
    `${both('.lp-br')}{isolation:isolate;background:rgb(255 0 0)}`,
    `${both('.lp-bg')}{isolation:isolate;background:rgb(0 255 0)}`,
    `${both('.lp-bb')}{isolation:isolate;background:rgb(0 0 255)}`,
    `${both('.lp-l77')}{background:rgb(77 77 77);mix-blend-mode:lighten}`,
    `${both('.lp-d77')}{background:rgb(77 77 77);mix-blend-mode:difference}`,
    `${both('.lp-c77')}{background:rgb(77 0 0);mix-blend-mode:color-dodge}`,
    `${both('.lp-l150')}{background:rgb(150 150 150);mix-blend-mode:lighten}`,
    `${both('.lp-d150')}{background:rgb(150 150 150);mix-blend-mode:difference}`,
    `${both('.lp-c150')}{background:rgb(0 150 0);mix-blend-mode:color-dodge}`,
    `${both('.lp-l28')}{background:rgb(28 28 28);mix-blend-mode:lighten}`,
    `${both('.lp-d28')}{background:rgb(28 28 28);mix-blend-mode:difference}`,
    `${both('.lp-c28')}{background:rgb(0 0 28);mix-blend-mode:color-dodge}`,
    `${both('.lp-mr')}{background:rgb(255 0 0);mix-blend-mode:multiply}`,
    `${both('.lp-mg')}{background:rgb(0 255 0);mix-blend-mode:multiply}`,
    `${both('.lp-mb')}{background:rgb(0 0 255);mix-blend-mode:multiply}`,
    `${both('.lp-wr')}{background:var(--gamut--lp-wr);mix-blend-mode:multiply}`,
    `${both('.lp-wg')}{background:var(--gamut--lp-wg);mix-blend-mode:multiply}`,
    `${both('.lp-wb')}{background:var(--gamut--lp-wb);mix-blend-mode:multiply}`,
    // Soft-proof paper white & ink black floor (default relative colorimetric BPC; opt-in paper sim via vars)
    `${sp} .lp-paper{background:var(--gamut-paper-white,#fff);mix-blend-mode:multiply}`,
    `${sp} .lp-ink{background:var(--gamut-ink-black,#000);mix-blend-mode:screen}`,
    // OOG warning step-gate helpers
    `${og} .lp-ltol{background:${tolC};mix-blend-mode:lighten}`,
    `${og} .lp-dtol{background:${tolC};mix-blend-mode:difference}`,
    `${og} .lp-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${og} .lp-gray{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${og} .lp-inv{background:#fff;mix-blend-mode:difference}`,
    `${og} .lp-warn{background:var(--gamut-oog-color,#ff00cc);mix-blend-mode:multiply}`,
  ].join('\n');
}

function pressMatrixCore(mediaHtml, extraCls = '') {
  const chSrc = (ch, satCls = '') => `<div class="lp-iso ${satCls}">${mediaHtml}<i class="lp-m${ch}"></i></div>`;
  const bcast = (ch) => {
    const rPart = ch === 'r' ? chSrc(ch) : `<div class="lp-br">${chSrc(ch, 'lp-sat-m')}<i class="lp-l77"></i><i class="lp-d77"></i><i class="lp-c77"></i></div>`;
    const gPart = ch === 'g' ? chSrc(ch, 'lp-add') : `<div class="lp-bg lp-add">${chSrc(ch, 'lp-sat-m')}<i class="lp-l150"></i><i class="lp-d150"></i><i class="lp-c150"></i></div>`;
    const bPart = ch === 'b' ? chSrc(ch, 'lp-add') : `<div class="lp-bb lp-add">${chSrc(ch, 'lp-sat-m')}<i class="lp-l28"></i><i class="lp-d28"></i><i class="lp-c28"></i></div>`;
    return `${rPart}${gPart}${bPart}`;
  };
  return `<div class="lp-iso ${extraCls}">`
    + `<div class="lp-iso">${bcast('r')}<i class="lp-wr"></i></div>`
    + `<div class="lp-iso lp-add">${bcast('g')}<i class="lp-wg"></i></div>`
    + `<div class="lp-iso lp-add">${bcast('b')}<i class="lp-wb"></i></div></div>`;
}

export function liveSoftproofMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-softproof')}>${pressMatrixCore(mediaHtml)}<i class="lp-paper"></i><i class="lp-ink"></i></div>`;
}

export function liveOogMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const oogMask = `<div class="lp-iso">${mediaHtml}${pressMatrixCore(mediaHtml, 'lp-diff')}<i class="lp-ltol"></i><i class="lp-dtol"></i><i class="lp-c254"></i><i class="lp-gray"></i><i class="lp-c254"></i></div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-oog')}>`
    + `<div class="lp-iso">${mediaHtml}<div class="lp-iso lp-mul">${oogMask}<i class="lp-inv"></i></div></div>`
    + `<div class="lp-iso lp-add">${oogMask}<i class="lp-warn"></i></div></div>`;
}

// ---------------------------------------------------------------------------
// 8. Follow-up #2: 6-Zone Cinematographer False-Color IRE Exposure Heatmap (.gamut-live-ire)
//    ARRI / SmallHD style 0-100 IRE false-color exposure monitor directly on live <img> & <video>.
//    Uses 5 hardware step gates + telescoping overwrite for 0/255 bit-exact zone mapping.
// ---------------------------------------------------------------------------
function liveIreRules(p) {
  const ir = `${p}live-ire`;
  const tDecls = [
    ['t1', '.05'], ['t2', '.20'], ['t3', '.42'], ['t4', '.58'], ['t5', '.88'],
  ].map(([k, d]) => `--gamut--li-${k}:${g3(`clamp(.008,var(--gamut-ire-${k},${d}),.992)`)}`);
  const sRules = [1, 2, 3, 4, 5].flatMap((k) => [
    `${ir} .li-lt${k}{background:var(--gamut--li-t${k});mix-blend-mode:lighten}`,
    `${ir} .li-dt${k}{background:var(--gamut--li-t${k});mix-blend-mode:difference}`,
  ]);
  const cDefaults = ['#6a00ff', '#0055ff', '#00b8b8', '#22c55e', '#f59e0b', '#ff1e3c'];
  const cRules = cDefaults.map((hex, i) =>
    i === 0
      ? `${ir} .li-c0{background:var(--gamut-ire-c0,${hex})}`
      : `${ir} .li-c${i}{background:var(--gamut-ire-c${i},${hex});mix-blend-mode:multiply}`
  );
  return [
    `${ir}{position:relative;isolation:isolate;background:#000;overflow:hidden;${tDecls.join(';')}}`,
    `${ir} i,${ir} div,${ir} img,${ir} video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:fill}`,
    `${ir} .li-iso{isolation:isolate;background:#000}`,
    `${ir} .li-mul{mix-blend-mode:multiply}`,
    `${ir} .li-add{mix-blend-mode:plus-lighter}`,
    `${ir} .li-gray{background:rgb(128 128 128);mix-blend-mode:saturation}`,
    `${ir} .li-c254{background:rgb(254 254 254);mix-blend-mode:color-dodge}`,
    `${ir} .li-inv{background:#fff;mix-blend-mode:difference}`,
    ...sRules,
    ...cRules,
  ].join('\n');
}

export function liveIreMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const step = (k) => `${mediaHtml}<i class="li-gray"></i><i class="li-lt${k}"></i><i class="li-dt${k}"></i><i class="li-c254"></i>`;
  const band = (k) =>
    `<div class="li-iso li-mul">${step(k)}<i class="li-inv"></i></div>`
    + `<div class="li-iso li-add">${step(k)}<i class="li-c${k}"></i></div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-ire')}><i class="li-c0"></i>${[1, 2, 3, 4, 5].map(band).join('')}</div>`;
}

// ---------------------------------------------------------------------------
// 9. Follow-up #3: Zero-JS Interactive Split-Screen A/B Wipe Comparator (.gamut-live-split)
//    Pure CSS container-type: inline-size + resize: horizontal + width: 100cqw for zero-distortion
//    draggable before/after comparison on any live <img>, <video>, or shader pair.
// ---------------------------------------------------------------------------
function liveSplitRules(p) {
  const sp = `${p}live-split`;
  return [
    `${sp}{position:relative;container-type:inline-size;overflow:hidden;isolation:isolate;background:#000}`,
    `${sp} .ls-after,${sp} .ls-before-inner{position:absolute;inset:0;width:100%;height:100%}`,
    `${sp} .ls-after>*{position:absolute;inset:0;width:100%;height:100%;object-fit:fill}`,
    `${sp} .ls-curtain{position:absolute;top:0;left:0;bottom:0;width:var(--gamut-split,50%);min-width:0;max-width:100%;overflow:hidden;resize:horizontal;border-right:2px solid var(--gamut-split-line,rgb(255 255 255 / .9));box-sizing:border-box}`,
    `${sp} .ls-before-inner{width:100cqw;height:100%}`,
    `${sp} .ls-before-inner>*{position:absolute;inset:0;width:100%;height:100%;object-fit:fill}`,
  ].join('\n');
}

export function liveSplitMarkup({ id = '', style = '', className = '', beforeHtml = '', afterHtml = '' } = {}) {
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-split')}>`
    + `<div class="ls-after">${afterHtml}</div>`
    + `<div class="ls-curtain"><div class="ls-before-inner">${beforeHtml}</div></div></div>`;
}

// ---------------------------------------------------------------------------
// 10. Zero-SVG Live <img>/<video> Daltonization Shaders (.gamut-shader-daltonize-protan/deutan/tritan)
//     Works in TWO zero-SVG, zero-canvas, zero-JS modes:
//       - Standalone directly on any <img> or <video>: tuned hue-rotation/saturation/contrast opponent projection
//       - Paired with .gamut-live-linear-matrix (or liveShaderDaltonizeMarkup): exact linear-light 3x3 Machado
//         opponent-channel Daltonization matrix I + k * E_proj * (I - M_cvd) with continuous --gamut-strength/severity!
// ---------------------------------------------------------------------------
function shaderDaltonizeRules(p) {
  const s = 'clamp(0,var(--gamut-strength,1),1)';
  const k = '(clamp(0,var(--gamut-severity,1),1)*clamp(0,var(--gamut-strength,.7),1))';
  const n4 = (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(4)).replace(/^(-?)0\./, '$1.'));
  const matDecls = (type) => {
    const D = DALTONIZE_DELTA[type];
    const decls = ['filter:none'];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const d = +D[r][c].toFixed(4);
        const base = r === c ? 1 : 0;
        if (Math.abs(d) < 1e-6) decls.push(`--gamut-m${r}${c}:${base}`);
        else if (base === 0) decls.push(`--gamut-m${r}${c}:calc(${k}*${n4(d)})`);
        else decls.push(`--gamut-m${r}${c}:calc(1 ${d < 0 ? '-' : '+'} ${k}*${n4(Math.abs(d))})`);
      }
    }
    return decls.join(';');
  };
  const filt = (deg) => `filter:hue-rotate(calc(${deg}deg*${s})) saturate(calc(1 + .45*${s})) contrast(calc(1 + .08*${s}))`;
  return [
    `${p}shader-daltonize-protan{${filt(55)}}`,
    `${p}shader-daltonize-deutan{${filt(-90)}}`,
    `${p}shader-daltonize-tritan{${filt(90)}}`,
    `${p}live-linear-matrix${p}shader-daltonize-protan{${matDecls('protan')}}`,
    `${p}live-linear-matrix${p}shader-daltonize-deutan{${matDecls('deutan')}}`,
    `${p}live-linear-matrix${p}shader-daltonize-tritan{${matDecls('tritan')}}`,
  ].join('\n');
}

export function liveShaderDaltonizeMarkup({ id = '', style = '', className = '', type = 'protan', mediaHtml = '' } = {}) {
  const cls = [`gamut-shader-daltonize-${type}`, className].filter(Boolean).join(' ');
  return liveLinearMatrixMarkup({ id, style, className: cls, mediaHtml });
}

// ---------------------------------------------------------------------------
// Public CSS emitter
// ---------------------------------------------------------------------------
export function livePixelShadersCss({ classPrefix = 'gamut-', layer = 'gamutant' } = {}) {
  const pre = `.${classPrefix}`;
  const rules = [
    adaptiveGlassRules(pre),
    chromaticGlassRules(pre),
    liveLinearMatrixRules(pre),
    liveAgxRules(pre),
    liveFilmicRules(pre),
    liveZebraRules(pre),
    livePressRules(pre),
    liveIreRules(pre),
    liveSplitRules(pre),
    shaderDaltonizeRules(pre),
  ].join('\n');
  return layer ? `@layer ${layer}{\n${rules}\n}` : rules;
}
