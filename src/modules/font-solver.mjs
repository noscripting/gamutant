// compileFontSolver(): a map from three numbers to three numbers, sampled on a grid into one variable font that the
// engine interpolates. A page links nothing from it; it is a build-time generator in the shape of
// compileShapeExtract(): a sheet and the markup that goes with it.
//
// How it works. Each output channel is one glyph ('0', U+6C34 and 'A') whose advance varies over three axes by HVAR:
// one tent region a grid node (start, peak and end at the node's neighbours on each axis), so the advance at any
// point of the axes is the trilinear interpolation of the node values. No GSUB, no cell to pick: the knots can sit
// anywhere on an axis. font-variation-settings on one element carries the three inputs; its child reads the first two
// advances as round(1ch / 1px) and round(1ic / 1px), which need no layout, and the third as the width of one
// glyph of text through one inline-size container. No @container rule, no animation, nothing to wait for but the
// font. (Until 0.3.0 a channel was size^3 cell glyphs picked by three GSUB lookups and read through three nested
// containers: twice the bytes and about twice the time, LOG.md 2026-12-11.)
//
// What sits inside the reader is a descendant of the element that carries the font, and CSS has no way to hand it
// back the page's font-family: the reader sets `font` (an option, 'system-ui, sans-serif' unless told otherwise; null
// leaves the solver's family, in which 0, A and U+6C34 are blank). The page's font size is kept (saved as a length
// on the root and set again on the reader), and so are its weight and style.
//
// The inputs are numbers (font-variation-settings takes no color), by default --gamut-srgb-r, -g and -b, which
// .gamut-color-extract-read.gamut-extract-srgb publishes; any three custom properties holding a number work.
//
// What it is good for: a table that is the definition (a .cube) is reproduced to the table's own trilinear value
// within 1 / scale. A solver sampled into a table is only as good as trilinear interpolation of it: the soft-proof
// preset is 0.78 of an 8-bit step off .gamut-soft-proof on average at its 13 fitted knots and 10.1 at worst (1,000
// colors, lab/solver-sweeps/font-knots.mjs), because the solver has creases a grid cuts across.
//
// icc: the bytes of an ICC profile in place of map, cube or preset; the table is the profile's proof of sRGB
// (modules/icc-eval.mjs: intent 0, 1 or 2, direction 'proof' or 'device').
import { toBase64 } from '../vendor/v01-binary.mjs';
import { buildHvarTentFont, buildZeroContainerTentCss } from '../vendor/v02-tent.mjs';
import { solveSoftProofJs, evalPressCmykJs, PRESS_PROFILES } from './soft-proof-eval.mjs';
import { iccSrgbMap } from './icc-eval.mjs';

import { filmCurves, rawFilm } from './film-curves.mjs';
import { filmic } from './filmic.mjs';

// For separable curves HVAR's single-axis regions already express
// the residuals. No hidden variation axes or mixed products are needed.
// At scale 2564 the worst adjacent knot rounding error plus the interval
// slope times 5/131072 input rounding plus half a unit is .961 units.
const filmicLut = rgb => rgb.map(x => {
  const u = Math.min(1, Math.max(0, x)) * 16;
  const i = Math.min(15, Math.floor(u));
  return filmic(i / 16) * (1 - (u - i)) + filmic((i + 1) / 16) * (u - i);
});
const toLin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const softProof = (press) => (rgb) => solveSoftProofJs(rgb.map(toLin), { press }).srgb;
// sRGB in, the press's proof of it in sRGB out, as .gamut-soft-proof solves it at its defaults
export const FONT_SOLVER_PRESETS = Object.freeze({ 'lut-filmic': filmicLut, 'lut-cine': filmCurves.cine, 'lut-kodak': filmCurves.kodak, ...Object.fromEntries(Object.keys(PRESS_PROFILES).map((p) => [p === 'fogra39' ? 'soft-proof' : `soft-proof-${p}`, softProof(p)])) });
export const FONT_SOLVER_MAX_SIZE = 17; // 17^3 - 1 = 4,912 regions a glyph; an engine walks them all for one advance
const BASE = 100, UPM = 1000, AXES = ['SLVX', 'SLVY', 'SLVZ'];
// Maps of four and five numbers, each sampled into two tent fonts of two channels read by 1ch and 1ic: no container

// sRGB and its L* / 100; the soft proof of an sRGB color at a GCR (0 to 1) and a total ink limit (2.4 to 4), as sRGB and
// its black ink.
const lstar = (lin) => { const y = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]; return (y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (24389 / 27) * y) / 100; };
export const FONT_SOLVER_ND_PRESETS = Object.freeze({
  'cmyk-srgb-lstar': Object.freeze({ map: (p) => { const o = evalPressCmykJs(...p); return [...o.srgb, lstar(o.lin)]; }, knots: 9, sparseThreshold: 2,
    domain: [[0, 0, 0, 0], [1, 1, 1, 1]], inputs: ['--gamut-cmyk-c', '--gamut-cmyk-m', '--gamut-cmyk-y', '--gamut-cmyk-k'], extra: '--gamut-lstar' }),
  'soft-proof-5d': Object.freeze({ map: ([r, g, b, gcr, tac]) => { const o = solveSoftProofJs([r, g, b].map(toLin), { gcr, tac }); return [...o.srgb, o.cmyk[3]]; }, knots: [9, 9, 9, 3, 2], sparseThreshold: 3,
    domain: [[0, 0, 0, 0, 2.4], [1, 1, 1, 1, 4]], inputs: ['--gamut-srgb-r', '--gamut-srgb-g', '--gamut-srgb-b', '--gamut-gcr', '--gamut-tac'], extra: '--gamut-ink-k' }),
});

// The N-D presets: two fonts of two channels, read with no container; --gamut-out the first three outputs as a color
// in sRGB, the fourth a number. markup(inner) is the reader; inputs and the font-size are kept as in the 3D form.
function compileTentPreset(preset, { name, classPrefix, inputs, font: contentFont }) {
  const P = FONT_SOLVER_ND_PRESETS[preset];
  inputs ??= P.inputs;
  if (inputs.length !== P.inputs.length || inputs.some((p) => !/^--[\w-]+$/.test(p))) throw new TypeError(`compileFontSolver: preset ${preset} takes ${P.inputs.length} inputs, custom property names`);
  const family = `${classPrefix}${name}`, o = { axes: P.domain[0].length, knots: P.knots, evalFn: P.map, domain: P.domain, sparseThreshold: P.sparseThreshold };
  const fonts = [buildHvarTentFont({ ...o, select: [0, 1], family: `${family}-0` }), buildHvarTentFont({ ...o, select: [2, 3], family: `${family}-1` })];
  const cls = `${classPrefix}font-solver-${name}`, outs = [0, 1, 2].map((k) => `--gamut--fs-${name}-o${k}`);
  const sheet = buildZeroContainerTentCss({ fonts, inputs, prefix: cls, outputs: [...outs, P.extra], contentFont });
  const css = [sheet.css, `@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    `.${cls}-out { --gamut-out: color(srgb ${outs.map((o) => `var(${o})`).join(' ')}); }`].join('\n');
  return {
    css, markup: (inner = '') => sheet.markup(inner), fonts: fonts.map((x) => x.font), font: fonts[0].font, bytes: sheet.bytes, glyphs: 6, containers: 0,
    regions: fonts.reduce((n, x) => n + x.regions, 0), knots: fonts[0].knots, scale: Math.min(...fonts.map((x) => x.scale)), scales: fonts.map((x) => x.scale), steps: fonts.flatMap((x) => x.ranges.map(([lo, hi]) => (hi - lo) / x.scale)), family, class: cls,
    inputs, outputs: ['--gamut-out', P.extra], eval: (p, rule) => sheet.evaluate(p, rule), map: P.map,
  };
}
// knots fitted to the fogra39 proof (coordinate descent on 6,000 colors, lab/solver-sweeps/font-knots.mjs --fit): 13 an
// axis read 0.78 of an 8-bit step off the solver on average where 13 even ones read 0.99
const SOFT_PROOF_KNOTS = [
  [0, 0.0517, 0.1352, 0.2172, 0.3004, 0.3889, 0.4792, 0.5624, 0.6728, 0.7682, 0.9015, 0.9467, 1],
  [0, 0.0625, 0.1359, 0.2085, 0.3139, 0.4365, 0.5425, 0.625, 0.6875, 0.76, 0.8383, 0.9167, 1],
  [0, 0.0625, 0.1313, 0.2117, 0.3057, 0.4219, 0.5264, 0.6142, 0.6972, 0.7708, 0.8442, 0.9167, 1],
];

// a .cube as a function: its own trilinear value (red varies fastest in the file)
function parseCube(text) {
  let size = 0, domMin = [0, 0, 0], domMax = [1, 1, 1]; const grid = [];
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    const line = raw.split('#', 1)[0].trim(); if (!line) continue;
    const fields = line.split(/\s+/), key = fields[0], v = fields.slice(1).map(Number);
    if (key === 'LUT_3D_SIZE') { size = v[0]; continue; }
    if (key === 'DOMAIN_MIN' || key === 'DOMAIN_MAX') { if (v.length !== 3 || !v.every(Number.isFinite)) throw new SyntaxError(`compileFontSolver: ${key} takes three numbers`); if (key === 'DOMAIN_MIN') domMin = v; else domMax = v; continue; }
    if (key === 'TITLE' || key === 'LUT_3D_INPUT_RANGE') continue;
    if (/^[A-Z_]+$/.test(key)) throw new SyntaxError(`compileFontSolver: a .cube with ${key} is not a 3D table this reads`);
    const row = fields.map(Number); if (row.length !== 3 || !row.every(Number.isFinite)) throw new SyntaxError(`compileFontSolver: not a .cube row: ${line}`);
    grid.push(...row);
  }
  if (!Number.isInteger(size) || size < 2) throw new SyntaxError('compileFontSolver: the .cube has no LUT_3D_SIZE of 2 or more');
  if (grid.length !== size ** 3 * 3) throw new SyntaxError(`compileFontSolver: the .cube has ${grid.length / 3} rows, LUT_3D_SIZE ${size} needs ${size ** 3}`);
  if (domMax.some((v, i) => !(v > domMin[i]))) throw new SyntaxError(`compileFontSolver: the .cube's DOMAIN_MAX ${domMax.join(' ')} is not above its DOMAIN_MIN ${domMin.join(' ')} on every axis`);
  return { size, grid, domMin, domMax };
}
function cubeMap(text) {
  const { size, grid, domMin, domMax } = parseCube(text), M = size - 1;
  const at = (r, g, b, k) => grid[((b * size + g) * size + r) * 3 + k];
  const map = (p) => {
    const q = p.map((v, i) => Math.min(M, Math.max(0, ((v - domMin[i]) / (domMax[i] - domMin[i])) * M))), i = q.map((v) => Math.min(M - 1, Math.floor(v))), f = q.map((v, k) => v - i[k]);
    return [0, 1, 2].map((k) => { let s = 0;
      for (let m = 0; m < 8; m++) s += ((m & 1) ? f[0] : 1 - f[0]) * ((m & 2) ? f[1] : 1 - f[1]) * ((m & 4) ? f[2] : 1 - f[2]) * at(i[0] + (m & 1), i[1] + ((m >> 1) & 1), i[2] + ((m >> 2) & 1), k);
      return s; });
  };
  return { map, size, domain: [domMin, domMax] };
}

export function compileFontSolver({
  map, cube, preset, icc, intent = 1, direction = 'proof', size, knots, prime = false, name = 'solver', classPrefix = 'gamut-',
  inputs = ['--gamut-srgb-r', '--gamut-srgb-g', '--gamut-srgb-b'], domain = [[0, 0, 0], [1, 1, 1]],
  space = 'srgb', range = [0, 1], scale = preset === 'lut-filmic' ? 2564 : 2040, font: contentFont = 'system-ui, sans-serif',
} = {}) {
  if ([map, cube, preset, icc].filter((x) => x != null).length !== 1) throw new TypeError('compileFontSolver: give one of map, cube, preset or icc');
  if(typeof prime!=='boolean' || prime && FONT_SOLVER_ND_PRESETS[preset])
    throw new TypeError('compileFontSolver: prime is a boolean for a single three-axis face');
  // Only invert the clipping order on the native unit-domain presets.
  // Custom domains, explicit grids and external tables keep nodal semantics.
  const film = (preset==='lut-cine' || preset==='lut-kodak') && size==null && knots==null &&
    arguments[0]?.scale===undefined && arguments[0]?.domain===undefined && arguments[0]?.range===undefined
      ? preset.slice(4) : null;
  if (icc != null) { map = iccSrgbMap(icc, { intent, direction }); if (size == null && knots == null) size = 13; }
  if (cube != null) { const c = cubeMap(cube); map = c.map; domain = c.domain; size ??= Math.min(c.size, FONT_SOLVER_MAX_SIZE); }
  if (preset != null && FONT_SOLVER_ND_PRESETS[preset]) {
    if ([size, knots].some((x) => x != null)) throw new TypeError(`compileFontSolver: preset ${preset} keeps its own knots`);
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError('compileFontSolver: name is lowercase letters, digits and hyphens');
    return compileTentPreset(preset, { name, classPrefix, inputs: arguments[0]?.inputs, font: contentFont });
  }
  if (preset != null) { map = FONT_SOLVER_PRESETS[preset]; if (!map) throw new RangeError(`compileFontSolver: no preset ${preset}; there are ${[...Object.keys(FONT_SOLVER_PRESETS), ...Object.keys(FONT_SOLVER_ND_PRESETS)].join(', ')}`);
    if (size == null && knots == null) { if (preset === 'soft-proof') knots = SOFT_PROOF_KNOTS; else size = preset === 'lut-filmic' ? 17 : 13; } }
  if (knots != null) {
    if (!Array.isArray(knots) || knots.length !== 3 || knots.some((k) => !Array.isArray(k) || k.length < 2 || k.length > FONT_SOLVER_MAX_SIZE || k[0] !== 0 || k.at(-1) !== 1 || k.some((v, i) => !Number.isFinite(v) || (i && !(Math.round(v * 16384) > Math.round(k[i - 1] * 16384))))))
      throw new RangeError(`compileFontSolver: knots are three ascending lists from 0 to 1, 2 to ${FONT_SOLVER_MAX_SIZE} numbers each, no two closer than 1/16384`);
    if (size != null && knots.some((k) => k.length !== size)) throw new RangeError('compileFontSolver: size and knots disagree; give one');
  } else {
    size ??= 9;
    if (!Number.isInteger(size) || size < 2 || size > FONT_SOLVER_MAX_SIZE) throw new RangeError(`compileFontSolver: size is a whole number from 2 to ${FONT_SOLVER_MAX_SIZE} (size^3 - 1 regions a glyph in one font)`);
    knots = [0, 1, 2].map(() => Array.from({ length: size }, (_, i) => i / (size - 1)));
  }
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError('compileFontSolver: name is lowercase letters, digits and hyphens');
  if (inputs.length !== 3 || inputs.some((p) => !/^--[\w-]+$/.test(p))) throw new TypeError('compileFontSolver: inputs are three custom property names');
  if (domain.length !== 2 || domain.some((p) => p?.length !== 3 || !p.every(Number.isFinite)) || domain[1].some((v, i) => !(v > domain[0][i]))) throw new RangeError('compileFontSolver: domain is [[min x3], [max x3]], each max above its min');
  if (!(range[1] > range[0])) throw new RangeError('compileFontSolver: range is [low, high], high above low');
  // One glyph a channel ('0', U+6C34, 'A': channels 0, 1, 2) whose advance HVAR varies by one tent region a grid
  // node (punchcut's buildHvarTentFont, the nodal basis: the regions sum to the trilinear interpolation). HVAR keeps a
  // delta as int16, so the scale gives way if one is too big.
  const [lo, hi] = range, span = hi - lo, family = `${classPrefix}${name}`;
  const tent = film ? buildHvarTentFont({axes:AXES,knots:film==='cine'?17:33,
    evalFn:rawFilm[film],range:[-1,2],scale:3*8192,baseAdvance:BASE,family,basis:'hierarchical'}) :
    buildHvarTentFont({ axes: AXES, knots, evalFn: map, outputs: 3, domain, range, scale, baseAdvance: BASE, family, basis: 'nodal',
    interactions: preset === 'lut-filmic' ? 1 : null });
  const { font, scale: S } = tent, K = tent.knots;
  const root = `${classPrefix}font-solver`, cls = `${root}-${name}`, p = (id) => `--gamut--fs-${id}`;
  const prop = (nm, syntax, init) => `@property ${nm} { syntax: '${syntax}'; inherits: true; initial-value: ${init}; }`;
  const axis = (i) => `calc(clamp(0, (var(${inputs[i]}) - ${domain[0][i]}) / ${domain[1][i] - domain[0][i]}, 1) * 1000)`;
  const out = (c) => film ? 'clamp(0,-1 + (var('+p('o'+c)+') - '+BASE+')*'+3/S+',1)' : `calc(${lo} + (var(${p(`o${c}`)}) - ${BASE}) * ${span / S})`;
  const css = [
    // every weight is this face's, so a bold page asks for no synthetic one (it would widen the advances)
    `@font-face { font-family: '${family}'; font-weight: 1 1000; src: url(data:font/woff2;base64,${toBase64(font)}) format('woff2'); }`,
    ...[0, 1, 2].map((i) => prop(p(`o${i}`), '<integer>', BASE)), prop(p('em'), '<length>', '16px'),
    prop('--gamut-out', '<color>', 'transparent'),
    // the page's font size, kept for what sits inside the reader
    `.${cls} { ${p('em')}: 1em; }`,
    // the inputs, on the parent of the element that reads them: Firefox resolves 1ch against the parent's font
    `.${cls} > .${root}-f { font-family: '${family}'; font-size: ${UPM}px; font-variation-settings: ${AXES.map((a, i) => `"${a}" ${axis(i)}`).join(', ')}; }`,
    `.${root}-c { display: block; width: max-content; ${p('o0')}: round(1ch / 1px); ${p('o1')}: round(1ic / 1px); }`,
    `.${root}-g { display: block; white-space: pre; line-height: 0; letter-spacing: 0; text-transform: none; visibility: hidden; }`,
    `.${root}-q { width: 100%; container-type: inline-size; }`,
    `.${root}-read { ${p('o2')}: round(100cqw / 1px); --gamut-out: color(${space} ${[0, 1, 2].map(out).join(' ')}); font-size: var(${p('em')}); font-variation-settings: normal;${contentFont ? ` font-family: ${contentFont};` : ''} }`,
  ].join('\n');
  const markup = (inner = '') => `<div class="${cls}"><div class="${root}-f"><div class="${root}-c"><div class="${root}-g">A</div><div class="${root}-q"><div class="${root}-read">${inner}</div></div></div></div></div>`;
  // what the font computes, in doubles, on its own knots: the reference a check holds the engines to
  const evaluate = (rgb, rule) => {
    const v=tent.evaluate(rgb, rule);
    return film ? v.map(x=>Math.max(0,Math.min(1,x))) : v;
  };
  // Reserve the root pseudo only by request. An early use of the
  // glyph starts loading the face while the palette is still absent.
  const early=prime?`html::before{content:"A";font:1px '${family}';position:absolute;visibility:hidden}`:'';
  return { css:css+early, markup, font, bytes: font.length, glyphs: 4, regions: tent.regions, size: Math.max(...K.map((k) => k.length)), knots: K, scale: film ? S/3 : S, family, class: cls, eval: evaluate, map };
}
