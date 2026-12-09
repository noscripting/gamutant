// Zero-JS, Zero-SVG Live Pixel / <img> / <video> / Live-Backdrop Perceptual Color Engine for gamutant.
// 0 <svg>, 0 <canvas>, 0 JS, 0 @font-face, 0 resting animations.

import { DALTONIZE_DELTA } from './daltonize.mjs';
import { linearMatrixRootDecls, agxRootDecls, filmicRootDecls } from './css-shaders.mjs';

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

const g3 = (expr) => `color(from color(srgb calc(${expr}) 0 0) srgb r r r)`;
const MASK_HEX = { r: '#f00', g: '#0f0', b: '#00f' };

// Shared root layout + universal blend-mode utility classes for all live multi-layer shaders.
function sharedLiveRules(p) {
  const mediaRoots = [
    'live-linear-matrix', 'live-agx', 'live-filmic',
    'live-zebra', 'live-softproof', 'live-oog', 'live-ire',
  ].map((n) => `${p}${n}`).join(',');
  return [
    `${p}chromatic-glass,${mediaRoots}{position:relative;isolation:isolate;overflow:hidden;background:#000;`
      + `& .g-iso{isolation:isolate;background:#000}`
      + `& .g-add{mix-blend-mode:plus-lighter}`
      + `& .g-mul{mix-blend-mode:multiply}`
      + `& .g-ddg{mix-blend-mode:color-dodge}`
      + `& .g-scr{mix-blend-mode:screen}`
      + `& .g-lgt{mix-blend-mode:lighten}`
      + `& .g-dif{mix-blend-mode:difference}`
      + `& .g-sat{mix-blend-mode:saturation}`
      + `}`,
    `${mediaRoots}{& i,& div,& img,& video{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:fill}}`,
  ].join('\n');
}

// 1. Live-Backdrop Adaptive Glass (.gamut-adaptive-glass)
// IMPORTANT: no isolation, transform, filter, opacity<1, or non-auto z-index on root so children blend with live backdrop.
function adaptiveGlassRules(p) {
  const ag = `${p}adaptive-glass`;
  return [
    `${ag}{position:relative;--_t:${g3('clamp(.02,var(--gamut-glass-threshold,.51),.98)')};`
      + `&>i{position:absolute;inset:0;display:block;border-radius:inherit;pointer-events:none}`
      + `& .gag-blur{-webkit-backdrop-filter:blur(var(--gamut-glass-blur,0px));backdrop-filter:blur(var(--gamut-glass-blur,0px))}`
      + `& .g-sat{mix-blend-mode:saturation}`
      + `& .g-lgt{mix-blend-mode:lighten}`
      + `& .g-dif{mix-blend-mode:difference}`
      + `& .g-ddg{mix-blend-mode:color-dodge}`
      + `& .g-drk{mix-blend-mode:darken}`
      + `& .gag-fg{position:relative;color:#fff;mix-blend-mode:difference}`
      + `}`,
  ].join('\n');
}

export function adaptiveGlassMarkup({ id = '', style = '', className = '', contentHtml = '' } = {}) {
  return `<div${wrapAttrs({ id, style, className }, 'gamut-adaptive-glass')}>`
    + `<i class="gag-blur" aria-hidden="true"></i>`
    + `<i class="g-sat" style="background:#808080" aria-hidden="true"></i>`
    + `<i class="g-lgt" style="background:var(--_t)" aria-hidden="true"></i>`
    + `<i class="g-dif" style="background:var(--_t)" aria-hidden="true"></i>`
    + `<i class="g-ddg" style="background:#fefefe" aria-hidden="true"></i>`
    + `<i class="g-drk" style="background:var(--gamut-glass-light,#eef1f6)" aria-hidden="true"></i>`
    + `<i class="g-lgt" style="background:var(--gamut-glass-dark,#12141a)" aria-hidden="true"></i>`
    + `<div class="gag-fg">${contentHtml}</div></div>`;
}

// 2. Dominant-Color Chromatic Adaptive Glass (.gamut-chromatic-glass)
function chromaticGlassRules(p) {
  const cg = `${p}chromatic-glass`;
  return [
    `${cg}{--_t:${g3('clamp(.02,var(--gamut-glass-threshold,.51),.98)')};`
      + `& .gcg-bg,& .gcg-bg :is(i,div,img,video){position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover}`
      + `& .gcg-blur{filter:blur(var(--gamut-glass-blur,0px)) saturate(var(--gamut-glass-chroma,1.6))}`
      + `& .gcg-fg{position:relative;color:#fff;mix-blend-mode:difference}`
      + `}`,
  ].join('\n');
}

export function chromaticGlassMarkup({ id = '', style = '', className = '', mediaHtml = '', contentHtml = '' } = {}) {
  const blurred = addClassToMedia(mediaHtml, 'gcg-blur');
  const polHi = `<div class="g-iso g-mul">${blurred}<i class="g-sat" style="background:#808080"></i><i class="g-lgt" style="background:var(--_t)"></i><i class="g-dif" style="background:var(--_t)"></i><i class="g-ddg" style="background:#fefefe"></i></div>`;
  const polLo = `<div class="g-iso g-mul">${blurred}<i class="g-sat" style="background:#808080"></i><i class="g-lgt" style="background:var(--_t)"></i><i class="g-dif" style="background:var(--_t)"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-dif" style="background:#fff"></i></div>`;
  const darkBranch = `<div class="g-iso">${blurred}<i class="g-mul" style="background:#2d2d2d"></i><i class="g-scr" style="background:#0a0a0a"></i>${polLo}</div>`;
  const lightBranch = `<div class="g-iso g-add">${blurred}<i class="g-scr" style="background:#d4d4d4"></i><i class="g-mul" style="background:#f8f8f8"></i>${polHi}</div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-chromatic-glass')}>`
    + `<div class="gcg-bg" aria-hidden="true">${darkBranch}${lightBranch}</div>`
    + `<div class="gcg-fg">${contentHtml}</div></div>`;
}

// 3. Live <img> & <video> Linear-Light 3x3 Color Matrix, CVD Simulation & Daltonization (.gamut-live-linear-matrix)
function liveLinearMatrixRules(p) {
  const lm = `${p}live-linear-matrix`;
  return [
    `${lm}{${linearMatrixRootDecls()}}`,
    `${lm}{& .g-wy{background:color(from var(--c) var(--_ty));mix-blend-mode:multiply}& .g-wza{background:color(from var(--c) var(--_tza));mix-blend-mode:multiply}& .g-wzm{background:color(from var(--c) var(--_tzm));mix-blend-mode:multiply}& .g-wzd{background:color(from var(--c) var(--_tzd));mix-blend-mode:color-dodge}}`,
    `${p}live-protan{--gamut-m00:.1523;--gamut-m01:1.0526;--gamut-m02:-.2049;--gamut-m10:.1145;--gamut-m11:.7863;--gamut-m12:.0992;--gamut-m20:-.0039;--gamut-m21:-.0481;--gamut-m22:1.0520}`,
    `${p}live-deutan{--gamut-m00:.3673;--gamut-m01:.8606;--gamut-m02:-.2280;--gamut-m10:.2801;--gamut-m11:.6725;--gamut-m12:.0474;--gamut-m20:-.0118;--gamut-m21:.0429;--gamut-m22:.9689}`,
    `${p}live-tritan{--gamut-m00:1.2555;--gamut-m01:-.0767;--gamut-m02:-.1788;--gamut-m10:-.0784;--gamut-m11:.9308;--gamut-m12:.1476;--gamut-m20:.0047;--gamut-m21:.6914;--gamut-m22:.3039}`,
    `${p}live-daltonize-protan{--gamut-m00:1;--gamut-m01:0;--gamut-m02:0;--gamut-m10:.4789;--gamut-m11:.4769;--gamut-m12:.0442;--gamut-m20:.5973;--gamut-m21:-.6887;--gamut-m22:1.0914}`,
    `${p}live-daltonize-deutan{--gamut-m00:1.4429;--gamut-m01:-.6024;--gamut-m02:.1596;--gamut-m10:0;--gamut-m11:1;--gamut-m12:0;--gamut-m20:.2511;--gamut-m21:-.3037;--gamut-m22:1.0526}`,
    `${p}live-daltonize-tritan{--gamut-m00:.8212;--gamut-m01:.0537;--gamut-m02:.1252;--gamut-m10:.0549;--gamut-m11:1.0484;--gamut-m12:-.1033;--gamut-m20:0;--gamut-m21:0;--gamut-m22:1}`,
  ].join('\n');
}

export function liveLinearMatrixMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const mulM = addClassToMedia(mediaHtml, 'g-mul');
  const chSrc = (tag, ch, satCls = '') => {
    const mk = `<i class="g-mul" style="background:${MASK_HEX[ch]}"></i>`;
    if (tag === '1') return `<div class="g-iso ${satCls}">${mediaHtml}<i class="g-scr" style="background:#aeaeae"></i>${mulM}<i class="g-scr" style="background:#040404"></i>${mulM}${mk}</div>`;
    if (tag === '4') return `<div class="g-iso ${satCls}">${mediaHtml}<i class="g-scr" style="background:#909090"></i>${mulM}<i class="g-scr" style="background:#0d0d0d"></i><i class="g-ddg" style="background:#878787"></i>${mulM}<i class="g-ddg" style="background:#787878"></i>${mk}</div>`;
    return `<div class="g-iso ${satCls}">${mediaHtml}<i class="g-scr" style="background:#aeaeae"></i>${mulM}<i class="g-scr" style="background:#040404"></i>${mulM}<i class="g-lgt" style="background:#404040"></i><i class="g-dif" style="background:#404040"></i>${mk}</div>`;
  };
  const bcast = (tag, ch) => {
    const rPart = ch === 'r' ? chSrc(tag, ch) : `<div class="g-iso" style="background:#f00">${chSrc(tag, ch, 'g-sat')}<i class="g-lgt" style="background:#4d4d4d"></i><i class="g-dif" style="background:#4d4d4d"></i><i class="g-ddg" style="background:#4d0000"></i></div>`;
    const gPart = ch === 'g' ? chSrc(tag, ch, 'g-add') : `<div class="g-iso g-add" style="background:#0f0">${chSrc(tag, ch, 'g-sat')}<i class="g-lgt" style="background:#969696"></i><i class="g-dif" style="background:#969696"></i><i class="g-ddg" style="background:#009600"></i></div>`;
    const bPart = ch === 'b' ? chSrc(tag, ch, 'g-add') : `<div class="g-iso g-add" style="background:#00f">${chSrc(tag, ch, 'g-sat')}<i class="g-lgt" style="background:#1c1c1c"></i><i class="g-dif" style="background:#1c1c1c"></i><i class="g-ddg" style="background:#00001c"></i></div>`;
    return `${rPart}${gPart}${bPart}`;
  };
  const colY = (ch, v, add = '') => `<div class="g-iso ${add}">${bcast('1', ch)}<i class="g-wy" style="--c:var(--_${v})"></i></div>`;
  const colZA = (ch, v, add = '') => `<div class="g-iso ${add}">${bcast('4', ch)}<i class="g-wza" style="--c:var(--_${v})"></i></div>`;
  const colZB = (ch, v, add = '') => `<div class="g-iso ${add}">${bcast('b', ch)}<i class="g-wzm" style="--c:var(--_${v})"></i><i class="g-wzd" style="--c:var(--_${v})"></i></div>`;
  const Y = (extra = '') => `<div class="g-iso ${extra}">`
    + `<div class="g-iso">${colY('r', 'pr')}${colY('g', 'pg', 'g-add')}${colY('b', 'pb', 'g-add')}<i class="g-dif" style="background:#fff"></i></div>`
    + `${colY('r', 'nr', 'g-add')}${colY('g', 'ng', 'g-add')}${colY('b', 'nb', 'g-add')}<i class="g-dif" style="background:#fff"></i>`
    + `<i class="g-ddg" style="background:var(--_yd)"></i></div>`;
  const Z = (extra = '') => `<div class="g-iso ${extra}">`
    + `<div class="g-iso"><div class="g-iso">${colZA('r', 'pr')}${colZA('g', 'pg', 'g-add')}${colZA('b', 'pb', 'g-add')}`
    + `${colZB('r', 'pr', 'g-add')}${colZB('g', 'pg', 'g-add')}${colZB('b', 'pb', 'g-add')}<i class="g-dif" style="background:#fff"></i></div>`
    + `${colZA('r', 'nr', 'g-add')}${colZA('g', 'ng', 'g-add')}${colZA('b', 'nb', 'g-add')}`
    + `${colZB('r', 'nr', 'g-add')}${colZB('g', 'ng', 'g-add')}${colZB('b', 'nb', 'g-add')}<i class="g-dif" style="background:#fff"></i>`
    + `<i class="g-ddg" style="background:var(--_zd)"></i></div>`
    + `<div class="g-iso g-lgt">${Y()}<i class="g-lgt" style="background:#404040"></i><i class="g-dif" style="background:#404040"></i><i class="g-ddg" style="background:#fefefe"></i></div></div>`;
  const padeZ = `<div class="g-iso g-add">${Z()}<div class="g-iso g-ddg">${Z()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#ededed"></i></div><i class="g-mul" style="background:#373737"></i></div>`;
  const padeY = `<div class="g-iso g-add">${Y()}<div class="g-iso g-ddg">${Y()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#a4a4a4"></i></div><i class="g-mul" style="background:#888"></i></div>`;
  const linY = `<div class="g-iso">${Y()}<i class="g-mul" style="background:#404040"></i></div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-linear-matrix')}>${linY}${padeZ}${padeY}</div>`;
}

// 4. Live <img> & <video> 3D Blender 4.0 AgX Tone Mapper (.gamut-live-agx)
function liveAgxRules(p) {
  return `${p}live-agx{${agxRootDecls()}}`;
}

export function liveAgxMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const mulM = addClassToMedia(mediaHtml, 'g-mul');
  const e1 = () => `${mediaHtml}<i class="g-scr" style="background:#b6b6b6"></i>${mulM}${mulM}`;
  const e4 = () => `${mediaHtml}<i class="g-scr" style="background:#b6b6b6"></i>${mulM}<i class="g-ddg" style="background:#808080"></i>${mulM}<i class="g-ddg" style="background:#808080"></i>`;
  const bRes = () => `${e1()}<i class="g-lgt" style="background:#404040"></i><i class="g-dif" style="background:#404040"></i>`;
  const U = () => `<div class="g-iso">`
    + `<div class="g-iso">${e1()}<i class="g-mul" style="background:#ccc"></i></div>`
    + `<div class="g-iso g-add">${e1()}<i class="g-mul" style="background:#f00"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#242424"></i></div>`
    + `<div class="g-iso g-add">${e1()}<i class="g-mul" style="background:#0f0"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#232323"></i></div>`
    + `<div class="g-iso g-add">${e1()}<i class="g-mul" style="background:#00f"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#b8b8b8"></i></div></div>`;
  const Z = () => `<div class="g-iso">`
    + `<div class="g-iso">${e4()}<i class="g-mul" style="background:#ccc"></i></div>`
    + `<div class="g-iso g-add">${bRes()}<i class="g-ddg" style="background:#afafaf"></i></div>`
    + `<div class="g-iso g-add">${e1()}<i class="g-mul" style="background:#f00"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#909090"></i></div>`
    + `<div class="g-iso g-add">${e1()}<i class="g-mul" style="background:#0f0"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#888"></i></div>`
    + `<div class="g-iso g-add">${e4()}<i class="g-mul" style="background:#00f"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#b8b8b8"></i></div>`
    + `<div class="g-iso g-add">${bRes()}<i class="g-mul" style="background:#00f"></i><i class="g-sat" style="background:#808080"></i><i class="g-ddg" style="background:#a5a5a5"></i></div></div>`;
  const pade = (srcFn, kVar, wVar, add = '') =>
    `<div class="g-iso ${add}">${srcFn()}<div class="g-iso g-ddg">${srcFn()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:var(--_${kVar})"></i></div><i class="g-mul" style="background:var(--_${wVar})"></i></div>`;
  const sig = () => `<div class="g-iso">${pade(Z, 'k1', 'w1')}${pade(U, 'k2', 'w2', 'g-add')}${pade(U, 'k3', 'w3', 'g-add')}</div>`;
  const outDotR = `<div class="g-iso g-add">${sig()}<i class="g-mul" style="background:#f00"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#242424"></i></div>`;
  const outDotG = `<div class="g-iso g-add">${sig()}<i class="g-mul" style="background:#0f0"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#222"></i></div>`;
  const outDotB = `<div class="g-iso g-add">${sig()}<i class="g-mul" style="background:#00f"></i><i class="g-sat" style="background:#808080"></i><i class="g-mul" style="background:#b8b8b8"></i></div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-agx')}><div class="g-iso">${sig()}<i class="g-dif" style="background:#fff"></i></div>${outDotR}${outDotG}${outDotB}<i class="g-dif" style="background:#fff"></i><i class="g-ddg" style="background:#333"></i></div>`;
}

// 5. Live <img> & <video> ACES Narkowicz Filmic Tone Mapper (.gamut-live-filmic)
function liveFilmicRules(p) {
  return `${p}live-filmic{${filmicRootDecls()}}`;
}

export function liveFilmicMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const mulM = addClassToMedia(mediaHtml, 'g-mul');
  const l1 = (extra = '') => `<div class="g-iso ${extra}">${mediaHtml}<i class="g-scr" style="background:#aeaeae"></i>${mulM}<i class="g-scr" style="background:#040404"></i>${mulM}</div>`;
  const l4 = (extra = '') => `<div class="g-iso ${extra}">${mediaHtml}<i class="g-scr" style="background:#a8a8a8"></i>${mulM}<i class="g-scr" style="background:#050505"></i><i class="g-ddg" style="background:#808080"></i>${mulM}<i class="g-ddg" style="background:#808080"></i></div>`;
  const mask = `<div class="g-iso g-mul">${mediaHtml}<i class="g-scr" style="background:#aeaeae"></i>${mulM}<i class="g-scr" style="background:#040404"></i>${mulM}<i class="g-lgt" style="background:#404040"></i><i class="g-dif" style="background:#404040"></i><i class="g-ddg" style="background:#fefefe"></i></div>`;
  const imask = `<div class="g-iso g-mul">${mediaHtml}<i class="g-scr" style="background:#aeaeae"></i>${mulM}<i class="g-scr" style="background:#040404"></i>${mulM}<i class="g-lgt" style="background:#404040"></i><i class="g-dif" style="background:#404040"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-dif" style="background:#fff"></i></div>`;
  const yHi = () => `<div class="g-iso">`
    + `<div class="g-iso">${l1()}<i class="g-scr" style="background:var(--_pyc)"></i>${l1('g-mul')}<i class="g-mul" style="background:var(--_pys)"></i></div>`
    + `<div class="g-iso g-ddg">${l1()}<i class="g-scr" style="background:var(--_qy1)"></i>${l1('g-mul')}<i class="g-scr" style="background:var(--_qy0)"></i><i class="g-dif" style="background:#fff"></i></div>`
    + `<i class="g-ddg" style="background:var(--_pyd)"></i></div>`;
  const bandLo = (ntVar, mdVar) => `<div class="g-iso">`
    + `<div class="g-iso">${l4()}<i class="g-scr" style="background:var(--_nc)"></i><i class="g-mul" style="background:var(--_${ntVar})"></i></div>`
    + `<div class="g-iso g-ddg">${l4()}<i class="g-scr" style="background:var(--_qz1)"></i>${l4('g-mul')}<i class="g-scr" style="background:var(--_qz0)"></i><i class="g-dif" style="background:#fff"></i></div>`
    + `${l4('g-mul')}<i class="g-ddg" style="background:var(--_${mdVar})"></i></div>`;
  const Y = () => `<div class="g-iso"><div class="g-iso">${bandLo('nyt', 'myd')}${imask}</div><div class="g-iso g-add">${yHi()}${mask}</div></div>`;
  const Z = () => `<div class="g-iso"><div class="g-iso">${bandLo('nzt', 'mzd')}${imask}</div><div class="g-iso g-add">${yHi()}<i class="g-ddg" style="background:#bfbfbf"></i>${mask}</div></div>`;
  const linY = `<div class="g-iso">${Y()}<i class="g-mul" style="background:#404040"></i></div>`;
  const padeZ = `<div class="g-iso g-add">${Z()}<div class="g-iso g-ddg">${Z()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#ededed"></i></div><i class="g-mul" style="background:#373737"></i></div>`;
  const padeY = `<div class="g-iso g-add">${Y()}<div class="g-iso g-ddg">${Y()}<i class="g-dif" style="background:#fff"></i><i class="g-mul" style="background:#a4a4a4"></i></div><i class="g-mul" style="background:#888"></i></div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-filmic')}>${linY}${padeZ}${padeY}</div>`;
}

// 6. Live <img> & <video> False-Color Exposure / Clipping Zebra Monitor (.gamut-live-zebra)
function liveZebraRules(p) {
  const zb = `${p}live-zebra`;
  return [
    `${zb}{--_hc:${g3('clamp(.02,var(--gamut-zebra-hi,var(--gamut-clip-hi,.94)),.996)')};--_lc:${g3('1 - clamp(.004,var(--gamut-zebra-lo,var(--gamut-clip-lo,.04)),.98)')};`
      + `& .lz-chi{background:var(--gamut-zebra-hi-color,#ff1e3c)}`
      + `& .lz-clo{background:var(--gamut-zebra-lo-color,#0077ff)}`
      + `}`,
    `${p}live-zebra-striped .lz-chi{background:repeating-linear-gradient(-45deg,var(--gamut-zebra-hi-color,#ff1e3c) 0 4px,#1a0006 4px 8px)}`,
    `${p}live-zebra-striped .lz-clo{background:repeating-linear-gradient(45deg,var(--gamut-zebra-lo-color,#0077ff) 0 4px,#000d1f 4px 8px)}`,
  ].join('\n');
}

export function liveZebraMarkup({ id = '', style = '', className = '', mediaHtml = '', striped = false } = {}) {
  const hiM = `<div class="g-iso">${mediaHtml}<i class="g-lgt" style="background:var(--_hc)"></i><i class="g-dif" style="background:var(--_hc)"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-sat" style="background:#808080"></i><i class="g-ddg" style="background:#fefefe"></i></div>`;
  const loM = `<div class="g-iso">${mediaHtml}<i class="g-dif" style="background:#fff"></i><i class="g-lgt" style="background:var(--_lc)"></i><i class="g-dif" style="background:var(--_lc)"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-dif" style="background:#fff"></i><i class="g-sat" style="background:#808080"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-dif" style="background:#fff"></i></div>`;
  const cls = ['gamut-live-zebra', striped ? 'gamut-live-zebra-striped' : '', className].filter(Boolean).join(' ');
  const idAttr = id ? ` id="${id}"` : '';
  const stAttr = style ? ` style="${style}"` : '';
  return `<div${idAttr} class="${cls}"${stAttr}>`
    + `<div class="g-iso">${mediaHtml}<div class="g-iso g-mul">${hiM}<i class="g-dif" style="background:#fff"></i></div><div class="g-iso g-mul">${loM}<i class="g-dif" style="background:#fff"></i></div></div>`
    + `<div class="g-iso g-add">${hiM}<i class="lz-chi g-mul"></i></div>`
    + `<div class="g-iso g-add">${loM}<i class="lz-clo g-mul"></i></div></div>`;
}

// 7. Live <img> & <video> Press Gamut Soft-Proof (.gamut-live-softproof) & OOG Warning (.gamut-live-oog)
function livePressRules(p) {
  const sp = `${p}live-softproof`, og = `${p}live-oog`, s = 'var(--_s)';
  return [
    `${sp},${og}{--_s:clamp(0,var(--gamut-press-strength,1),1);--_wr:color(srgb calc(1 - .14*${s}) calc(.12*${s}) calc(.1*${s}));--_wg:color(srgb calc(.1*${s}) calc(1 - .24*${s}) calc(.16*${s}));--_wb:color(srgb calc(.04*${s}) calc(.12*${s}) calc(1 - .26*${s}))}`,
    `${og}{--_tl:${g3('clamp(.008,var(--gamut-oog-tol,.08),.95)')}}`,
  ].join('\n');
}

function pressMatrixCore(mediaHtml, extraCls = '') {
  const chSrc = (ch, satCls = '') => `<div class="g-iso ${satCls}">${mediaHtml}<i class="g-mul" style="background:${MASK_HEX[ch]}"></i></div>`;
  const bcast = (ch) => {
    const rPart = ch === 'r' ? chSrc(ch) : `<div class="g-iso" style="background:#f00">${chSrc(ch, 'g-sat')}<i class="g-lgt" style="background:#4d4d4d"></i><i class="g-dif" style="background:#4d4d4d"></i><i class="g-ddg" style="background:#4d0000"></i></div>`;
    const gPart = ch === 'g' ? chSrc(ch, 'g-add') : `<div class="g-iso g-add" style="background:#0f0">${chSrc(ch, 'g-sat')}<i class="g-lgt" style="background:#969696"></i><i class="g-dif" style="background:#969696"></i><i class="g-ddg" style="background:#009600"></i></div>`;
    const bPart = ch === 'b' ? chSrc(ch, 'g-add') : `<div class="g-iso g-add" style="background:#00f">${chSrc(ch, 'g-sat')}<i class="g-lgt" style="background:#1c1c1c"></i><i class="g-dif" style="background:#1c1c1c"></i><i class="g-ddg" style="background:#00001c"></i></div>`;
    return `${rPart}${gPart}${bPart}`;
  };
  return `<div class="g-iso ${extraCls}">`
    + `<div class="g-iso">${bcast('r')}<i class="g-mul" style="background:var(--_wr)"></i></div>`
    + `<div class="g-iso g-add">${bcast('g')}<i class="g-mul" style="background:var(--_wg)"></i></div>`
    + `<div class="g-iso g-add">${bcast('b')}<i class="g-mul" style="background:var(--_wb)"></i></div></div>`;
}

export function liveSoftproofMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-softproof')}>${pressMatrixCore(mediaHtml)}<i class="g-mul" style="background:var(--gamut-paper-white,#fff)"></i><i class="g-scr" style="background:var(--gamut-ink-black,#000)"></i></div>`;
}

export function liveOogMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const oogMask = `<div class="g-iso">${mediaHtml}${pressMatrixCore(mediaHtml, 'g-dif')}<i class="g-lgt" style="background:var(--_tl)"></i><i class="g-dif" style="background:var(--_tl)"></i><i class="g-ddg" style="background:#fefefe"></i><i class="g-sat" style="background:#808080"></i><i class="g-ddg" style="background:#fefefe"></i></div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-oog')}>`
    + `<div class="g-iso">${mediaHtml}<div class="g-iso g-mul">${oogMask}<i class="g-dif" style="background:#fff"></i></div></div>`
    + `<div class="g-iso g-add">${oogMask}<i class="g-mul" style="background:var(--gamut-oog-color,#ff00cc)"></i></div></div>`;
}

// 8. 6-Zone Cinematographer False-Color IRE Exposure Heatmap (.gamut-live-ire)
const IRE_C = ['#6a00ff', '#0055ff', '#00b8b8', '#22c55e', '#f59e0b', '#ff1e3c'];
function liveIreRules(p) {
  const tDecls = [['t1', '.05'], ['t2', '.2'], ['t3', '.42'], ['t4', '.58'], ['t5', '.88']]
    .map(([k, d]) => `--_${k}:${g3(`clamp(.008,var(--gamut-ire-${k},${d}),.992)`)}`);
  return `${p}live-ire{${tDecls.join(';')}}`;
}

export function liveIreMarkup({ id = '', style = '', className = '', mediaHtml = '' } = {}) {
  const step = (k) => `${mediaHtml}<i class="g-sat" style="background:#808080"></i><i class="g-lgt" style="background:var(--_t${k})"></i><i class="g-dif" style="background:var(--_t${k})"></i><i class="g-ddg" style="background:#fefefe"></i>`;
  const band = (k) =>
    `<div class="g-iso g-mul">${step(k)}<i class="g-dif" style="background:#fff"></i></div>`
    + `<div class="g-iso g-add">${step(k)}<i class="g-mul" style="background:var(--gamut-ire-c${k},${IRE_C[k]})"></i></div>`;
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-ire')}><i style="background:var(--gamut-ire-c0,${IRE_C[0]})"></i>${[1, 2, 3, 4, 5].map(band).join('')}</div>`;
}

// 9. Zero-JS Interactive Split-Screen A/B Wipe Comparator (.gamut-live-split)
function liveSplitRules(p) {
  const sp = `${p}live-split`;
  return `${sp}{position:relative;container-type:inline-size;overflow:hidden;isolation:isolate;background:#000;`
    + `& .ls-after,& .ls-before-inner{position:absolute;inset:0;width:100%;height:100%}`
    + `& :is(.ls-after,.ls-before-inner)>*{position:absolute;inset:0;width:100%;height:100%;object-fit:fill}`
    + `& .ls-curtain{position:absolute;inset:0 auto 0 0;width:var(--gamut-split,50%);min-width:0;max-width:100%;overflow:hidden;resize:horizontal;border-right:2px solid var(--gamut-split-line,rgb(255 255 255/.9));box-sizing:border-box}`
    + `& .ls-before-inner{width:100cqw}`
    + `}`;
}

export function liveSplitMarkup({ id = '', style = '', className = '', beforeHtml = '', afterHtml = '' } = {}) {
  return `<div${wrapAttrs({ id, style, className }, 'gamut-live-split')}>`
    + `<div class="ls-after">${afterHtml}</div>`
    + `<div class="ls-curtain"><div class="ls-before-inner">${beforeHtml}</div></div></div>`;
}

// 10. Zero-SVG Live <img>/<video> Daltonization Shaders (.gamut-shader-daltonize-protan/deutan/tritan)
function shaderDaltonizeRules(p) {
  const n4 = (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(4)).replace(/^(-?)0\./, '$1.'));
  const matDecls = (type) => {
    const D = DALTONIZE_DELTA[type], decls = [];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      const d = +D[r][c].toFixed(4), base = r === c ? 1 : 0;
      if (Math.abs(d) < 1e-6) decls.push(`--gamut-m${r}${c}:${base}`);
      else if (base === 0) decls.push(`--gamut-m${r}${c}:calc(var(--_dk)*${n4(d)})`);
      else decls.push(`--gamut-m${r}${c}:calc(1 ${d < 0 ? '-' : '+'} var(--_dk)*${n4(Math.abs(d))})`);
    }
    return decls.join(';');
  };
  const types = ['protan', 'deutan', 'tritan'];
  const degs = [55, -90, 90];
  return [
    `${types.map((t) => `${p}shader-daltonize-${t}`).join(',')}{--_ds:clamp(0,var(--gamut-strength,1),1);filter:hue-rotate(calc(var(--_dh)*var(--_ds))) saturate(calc(1 + .45*var(--_ds))) contrast(calc(1 + .08*var(--_ds)))}`,
    ...types.map((t, i) => `${p}shader-daltonize-${t}{--_dh:${degs[i]}deg}`),
    `${types.map((t) => `${p}live-linear-matrix${p}shader-daltonize-${t}`).join(',')}{filter:none;--_dk:calc(clamp(0,var(--gamut-severity,1),1)*clamp(0,var(--gamut-strength,.7),1))}`,
    ...types.map((t) => `${p}live-linear-matrix${p}shader-daltonize-${t}{${matDecls(t)}}`),
  ].join('\n');
}

export function liveShaderDaltonizeMarkup({ id = '', style = '', className = '', type = 'protan', mediaHtml = '' } = {}) {
  const cls = [`gamut-shader-daltonize-${type}`, className].filter(Boolean).join(' ');
  return liveLinearMatrixMarkup({ id, style, className: cls, mediaHtml });
}

export function livePixelShadersCss({ classPrefix = 'gamut-', layer = 'gamutant' } = {}) {
  const pre = `.${classPrefix}`;
  const rules = [
    sharedLiveRules(pre),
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
