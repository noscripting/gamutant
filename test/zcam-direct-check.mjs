// 3-engine verification of zero-child direct-<color> ZCAM (Safdar et al. 2021),
// viewing-condition surround transfer (Hunt + Stevens + Bartleson-Breneman),
// automatic prefers-color-scheme: dark compensation (.gamut-dark-adapt),
// Helmholtz-Kohlrausch (H-K) brightness-matched synthesis (.gamut-hk-match),
// and viewing-condition-aware CIECAM16 / HCT (.gamut-cam16-vc, .gamut-hct-vc).
//
// Usage: node test/zcam-direct-check.mjs [--engines=Chrome,WebKit,Firefox]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { brotliCompressSync, constants as zlib } from 'node:zlib';
import { open, pick, runEngines } from './engines.mjs';
import { COLOR_MATRICES } from '../src/modules/color-constants.mjs';
import { inv, mul } from '../src/vendor/v19-cam.mjs';
import { evalPool } from '../src/modules/functions.mjs';
import {
  ZCAM_WHITES,
  buildStandaloneZcamSuite,
  evalCam16VcForwardJs,
  evalCam16VcInverseJs,
  evalHctVcJs,
  evalHkLightnessJs,
  evalHkMatchJs,
  evalZcamForwardJs,
  evalZcamInverseJs,
  evalZcamTransferJs,
  zcamPart,
  zcamViewingJs,
} from '../src/modules/zcam.mjs';
import { cie, safdar, scale } from './ref/zcam-hdr-cases.mjs';

const Color = createRequire(import.meta.url)('colorjs.io').default;
const SRGB_TO_XYZ = inv(COLOR_MATRICES['srgb-linear']);

// Diverse CSS color syntaxes (hex, rgb with alpha, hsl, oklch, display-p3) to prove live multi-space --gamut-in
const LIVE_SYNTAX_INPUTS = [
  '#3b82f6',
  'rgb(220 38 38 / 0.5)',
  'hsl(142 71% 45%)',
  'oklch(0.65 0.22 250)',
  'color(display-p3 0.95 0.3 0.1)',
];
const XYZ_TO_SRGB = COLOR_MATRICES['srgb-linear'];
const srgbOetf = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const srgbEotf = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

const br11 = (s) => brotliCompressSync(s, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11 } }).length;
const regMatches = (s) => [...s.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]+)\}/g)].map((m) => ({
  name: m[1],
  syntax: /syntax:\s*['"]([^'"]+)['"]/.exec(m[2])?.[1] ?? '?',
}));

// ---- 1. Static Size, Register & CSS Caps Gates ----
const coreOnlyCss = zcamPart({ includeCat02: false });
const pool = evalPool();
const suite = buildStandaloneZcamSuite({ includeCat02: true, includeFunctions: true, pool });
const prodSuite = buildStandaloneZcamSuite({ includeCat02: false, includeFunctions: false });

const coreRegs = regMatches(coreOnlyCss);
const prodRegs = regMatches(prodSuite.css);
assert.equal(prodRegs.filter((r) => r.syntax === '<number>').length, 0, 'must use 0 <number> @property registers');
assert.ok(prodRegs.length <= 8, `expected <= 8 <color> registers, got ${prodRegs.length}`);
assert.equal((prodSuite.css.match(/@font-face/g) || []).length, 0, '0 @font-face');
assert.equal((prodSuite.css.match(/@keyframes/g) || []).length, 0, '0 @keyframes');

console.log(
  `Static: zcam+dark+hk=${Buffer.byteLength(prodSuite.zcamCss)} B (${br11(prodSuite.zcamCss)} B br11, ${coreRegs.length} <color> regs, 0 <number> regs); ` +
  `cam16+hct=${Buffer.byteLength(prodSuite.cam16Css)} B (${br11(prodSuite.cam16Css)} B br11); ` +
  `full 6-part suite=${Buffer.byteLength(prodSuite.css)} B (${br11(prodSuite.css)} B br11, ${prodRegs.length} <color> regs)`,
);

// ---- 2. Build 100 SDR + HDR Test Corpus ----
const CORPUS = [];
// 70 SDR colors (black, white, mid-grey, primaries, secondaries, darks, pastels, pseudo-random grid)
const fixedSdr = [
  [0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.15, 0.15, 0.15], [0.85, 0.85, 0.85],
  [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [0, 1, 1], [1, 0, 1],
  [0.2, 0.05, 0.05], [0.05, 0.2, 0.05], [0.05, 0.05, 0.2], [0.95, 0.85, 0.75],
  [0.231, 0.510, 0.965], [0.863, 0.149, 0.149], [0.086, 0.639, 0.290], [0.918, 0.702, 0.031], [0.576, 0.200, 0.918],
];
for (const srgb of fixedSdr) {
  const xyz = mul(SRGB_TO_XYZ, srgb.map(srgbEotf));
  CORPUS.push({ kind: 'sdr', css: `color(xyz-d65 ${xyz.map((x) => +x.toFixed(7)).join(' ')})`, xyz });
}
for (let i = fixedSdr.length; i < 70; i++) {
  const srgb = [((i * 73 + 13) % 100) / 99, ((i * 37 + 29) % 100) / 99, ((i * 53 + 47) % 100) / 99];
  const xyz = mul(SRGB_TO_XYZ, srgb.map(srgbEotf));
  CORPUS.push({ kind: 'sdr', css: `color(xyz-d65 ${xyz.map((x) => +x.toFixed(7)).join(' ')})`, xyz });
}
// 30 HDR colors (1.3x to 10x media white = 264..2030 cd/m^2, plus wide-gamut chromaticity)
for (let i = 0; i < 30; i++) {
  const boost = 1.3 + (i % 6) * 1.7;
  const lin = [(((i * 29 + 11) % 97) / 96) * boost, (((i * 61 + 17) % 97) / 96) * boost, (((i * 43 + 31) % 97) / 96) * boost];
  const xyz = mul(SRGB_TO_XYZ, lin);
  CORPUS.push({ kind: 'hdr', css: `color(xyz-d65 ${xyz.map((x) => +x.toFixed(7)).join(' ')})`, xyz });
}
assert.equal(CORPUS.length, 100);

// Error metric: for SDR colors, exact sRGB OETF 0..255 channel error (clamped to [0,1]);
// for HDR colors (or out-of-sRGB-gamut transfers), normalized XYZ 0..255 error (|dXYZ| / max(1, |XYZ|) * 255).
function err255(gotXyz, wantXyz, kind = 'sdr') {
  if (kind === 'sdr') {
    const a = mul(XYZ_TO_SRGB, gotXyz);
    const b = mul(XYZ_TO_SRGB, wantXyz);
    if (b.every((v) => v >= -1e-4 && v <= 1.0001)) {
      const sa = a.map((v) => srgbOetf(Math.max(0, Math.min(1, v))));
      const sb = b.map((v) => srgbOetf(Math.max(0, Math.min(1, v))));
      return Math.max(...sa.map((v, k) => Math.abs(v - sb[k]) * 255));
    }
  }
  const denom = Math.max(1, ...wantXyz.map(Math.abs));
  return (Math.max(...gotXyz.map((v, k) => Math.abs(v - wantXyz[k]))) / denom) * 255;
}

const parseColor = (s) => {
  const m = /^color\((?:xyz(?:-d65|-d50)?|srgb(?:-linear)?)\s+([^/)]+)(?:\/\s*([^)]+))?\)$/i.exec(s.trim());
  assert.ok(m, `unexpected color string: ${s}`);
  const coords = m[1].trim().split(/\s+/).map(Number);
  const alpha = m[2] != null ? Number(m[2].trim()) : 1;
  return { coords, alpha };
};

// ---- 3. Build Test Scenarios ----
const TRANSFERS = [
  { id: 'rt-d65-avg', cls: 'gamut-zcam', style: '', from: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, to: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, mode: 'relative' },
  { id: 'avg-to-dark-rel', cls: 'gamut-surround gamut-to-dark', style: '--gamut-to-la:15;--gamut-to-background:20.3;', from: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, to: { white: 'd65', surround: 'dark', la: 15, whiteNits: 203, background: 20.3 }, mode: 'relative' },
  { id: 'avg-to-dim-rel', cls: 'gamut-surround gamut-to-dim', style: '--gamut-to-la:30;', from: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, to: { white: 'd65', surround: 'dim', la: 30, whiteNits: 203, background: 40.6 }, mode: 'relative' },
  { id: 'avg-to-dark-hunt', cls: 'gamut-surround gamut-to-dark gamut-zcam-hunt', style: '--gamut-to-la:15;--gamut-to-background:20.3;', from: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, to: { white: 'd65', surround: 'dark', la: 15, whiteNits: 203, background: 20.3 }, mode: 'hunt' },
  { id: 'avg-to-dark-abs', cls: 'gamut-surround gamut-to-dark gamut-zcam-absolute', style: '--gamut-to-la:15;--gamut-to-background:20.3;', from: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, to: { white: 'd65', surround: 'dark', la: 15, whiteNits: 203, background: 20.3 }, mode: 'absolute' },
  { id: 'd65-to-d50', cls: 'gamut-surround gamut-to-d50', style: '', from: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, to: { white: 'd50', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, mode: 'relative' },
  { id: 'd65-to-a', cls: 'gamut-surround gamut-to-a', style: '', from: { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, to: { white: 'a', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, mode: 'relative' },
];

// Direct edits, synthesis, alpha preservation
const EDIT_CASES = [
  { id: 'ed-dj', inXyz: CORPUS[15].xyz, style: '--gamut-zcam-dj:12;', edits: { dj: 12 }, alpha: 1 },
  { id: 'ed-dc', inXyz: CORPUS[15].xyz, style: '--gamut-zcam-dc:-8;', edits: { dc: -8 }, alpha: 1 },
  { id: 'ed-dh', inXyz: CORPUS[15].xyz, style: '--gamut-zcam-dh:45;', edits: { dh: 45 }, alpha: 1 },
  { id: 'ed-scale', inXyz: CORPUS[16].xyz, style: '--gamut-zcam-j-scale:0.85;--gamut-zcam-c-scale:1.2;', edits: { jScale: 0.85, cScale: 1.2 }, alpha: 1 },
  { id: 'ed-synth', inXyz: [0, 0, 0], style: '--gamut-zcam-j:62;--gamut-zcam-c:22;--gamut-zcam-h:210;', edits: { j: 62, c: 22, h: 210 }, alpha: 1 },
  { id: 'ed-alpha0', inXyz: CORPUS[15].xyz, style: '', edits: {}, alpha: 0 },
  { id: 'ed-alpha375', inXyz: CORPUS[16].xyz, style: '', edits: {}, alpha: 0.375 },
];

// H-K brightness-matched synthesis cases (12-hue constant J_HK wheel + live ref color matching)
const HK_WHEEL = Array.from({ length: 12 }, (_, i) => ({ h: i * 30, c: 18, targetJhk: 65 }));
const HK_REF_CASES = [
  { inXyz: CORPUS[15].xyz, refXyz: CORPUS[2].xyz, label: 'blue-to-grey50' },
  { inXyz: CORPUS[16].xyz, refXyz: CORPUS[2].xyz, label: 'red-to-grey50' },
  { inXyz: CORPUS[18].xyz, refXyz: CORPUS[2].xyz, label: 'yellow-to-grey50' },
  { inXyz: CORPUS[19].xyz, refXyz: CORPUS[17].xyz, label: 'purple-to-green' },
];

// Viewing-condition HCT cases across surrounds, La, whites
const HCT_VC_CASES = [
  { h: 260, c: 45, t: 45, surround: 'average', la: 11.725678, white: 'd65' },
  { h: 25, c: 60, t: 50, surround: 'dark', la: 15, white: 'd65' },
  { h: 142, c: 48, t: 70, surround: 'dim', la: 40, white: 'd65' },
  { h: 320, c: 40, t: 35, surround: 'average', la: 200, white: 'd50' },
  { h: 60, c: 35, t: 80, surround: 'dark', la: 20, white: 'a' },
];

// Dark-adapt palette tokens (light mode = identity, dark mode = automatic ZCAM Bartleson-Breneman + Hunt!)
const DARK_PALETTE = [CORPUS[2], CORPUS[15], CORPUS[16], CORPUS[17], CORPUS[18], CORPUS[19], CORPUS[1], CORPUS[12]];

const buildHtml = () => {
  const parts = [];
  // 100-color corpus x all 7 transfer scenarios (re-used live elements via JS batching? No, 700 tiny <i> elements is instant!)
  for (const tr of TRANSFERS) {
    CORPUS.forEach((c, i) => {
      parts.push(`<i id="t_${tr.id}_${i}" class="${tr.cls}" style="--gamut-in:${c.css};${tr.style}color:var(--gamut-out)"></i>`);
    });
  }
  // Ancestor @container style() query test
  parts.push(`<div style="--gamut-surround:average;--gamut-to-surround:dark;--gamut-to-white:d50"><i id="cq_zcam" class="gamut-surround" style="--gamut-in:${CORPUS[15].css};--gamut-to-la:15;color:var(--gamut-out)"></i></div>`);
  // Direct edits + synthesis + alpha
  for (const e of EDIT_CASES) {
    const colCss = `color(xyz-d65 ${e.inXyz.map((x) => +x.toFixed(7)).join(' ')} / ${e.alpha})`;
    parts.push(`<i id="${e.id}" class="gamut-zcam" style="--gamut-in:${colCss};${e.style}color:var(--gamut-out)"></i>`);
  }
  // Safdar Table S1 (all 5 worked examples, CAT02, custom whites)
  safdar.forEach(([xyz, white, surround, la, yb], i) => {
    const rel = scale(xyz, 1 / white[1]);
    const wx = white[0] / white[1], wz = white[2] / white[1];
    parts.push(
      `<i id="s1_${i}" class="gamut-zcam gamut-zcam-cat02 gamut-surround-${surround}" ` +
      `style="--gamut-in:color(xyz-d65 ${rel.join(' ')});--gamut-hdr-white-nits:${white[1]};--gamut-hdr-la:${la};--gamut-hdr-background:${yb};--gamut-white-x:${wx};--gamut-white-z:${wz};color:var(--gamut-out);background-color:var(--gamut-zcam-jch)"></i>`,
    );
  });
  // Dark-adapt automatic media query test (+ explicit .gamut-dark-adapt-on toggle verified in all 3 engines)
  DARK_PALETTE.forEach((c, i) => {
    parts.push(`<i id="da_${i}" class="gamut-dark-adapt" style="--gamut-in:${c.css};color:var(--gamut-out)"></i>`);
    parts.push(`<i id="daon_${i}" class="gamut-dark-adapt gamut-dark-adapt-on" style="--gamut-in:${c.css};color:var(--gamut-out)"></i>`);
  });
  // H-K brightness-matched wheel + ref matching
  HK_WHEEL.forEach(({ h, c, targetJhk }, i) => {
    parts.push(`<i id="hkw_${i}" class="gamut-hk-match" style="--gamut-hk-j:${targetJhk};--gamut-zcam-c:${c};--gamut-zcam-h:${h};color:var(--gamut-out)"></i>`);
  });
  HK_REF_CASES.forEach((rc, i) => {
    parts.push(`<i id="hkr_${i}" class="gamut-hk-match" style="--gamut-in:color(xyz-d65 ${rc.inXyz.join(' ')});--gamut-hk-ref:color(xyz-d65 ${rc.refXyz.join(' ')});color:var(--gamut-out)"></i>`);
  });
  // CIE 248:2022 CIECAM16-VC (all 5 reference cases + surround transfer)
  cie.forEach(([xyz, white, la, yb], i) => {
    const rel = scale(xyz, 1 / white[1]);
    const wx = white[0] / white[1], wz = white[2] / white[1];
    parts.push(
      `<i id="cie_${i}" class="gamut-cam16-vc" ` +
      `style="--gamut-in:color(xyz-d65 ${rel.join(' ')});--gamut-hdr-white-nits:${white[1]};--gamut-hdr-la:${la};--gamut-hdr-background:${yb};--gamut-white-x:${wx};--gamut-white-z:${wz};color:var(--gamut-out);background-color:var(--gamut-cam16-jch)"></i>`,
    );
  });
  parts.push(`<i id="c16_tr" class="gamut-cam16-vc gamut-to-dark gamut-to-a" style="--gamut-in:${CORPUS[15].css};--gamut-hdr-la:100;--gamut-to-la:15;color:var(--gamut-out)"></i>`);
  // Viewing-condition HCT (.gamut-hct-vc)
  HCT_VC_CASES.forEach((hc, i) => {
    parts.push(
      `<i id="hct_${i}" class="gamut-hct-vc gamut-surround-${hc.surround} gamut-white-${hc.white}" ` +
      `style="--gamut-hct-h:${hc.h};--gamut-hct-c:${hc.c};--gamut-hct-t:${hc.t};--gamut-hdr-la:${hc.la};color:var(--gamut-out)"></i>`,
    );
  });
  // Live multi-space CSS color syntax inputs (hex, rgb/alpha, hsl, oklch, display-p3)
  LIVE_SYNTAX_INPUTS.forEach((cssIn, i) => {
    parts.push(`<i id="syn_${i}" class="gamut-surround gamut-to-dark gamut-zcam-hunt" style="--gamut-in:${cssIn};--gamut-to-la:15;--gamut-to-background:20.3;color:var(--gamut-out)"></i>`);
  });
  // Native 1-hop xyz-d65 -> xyz-d50 Bradford test
  parts.push(`<i id="brad_native" style="color:color(from ${CORPUS[15].css} xyz-d50 x y z)"></i>`);
  // Chrome @function tests (evaluated only when CSS.supports('color', '--gamut-zcam(red)'))
  parts.push(`<i id="fn_zcam" style="color:--gamut-zcam(${CORPUS[15].css}, 10, -5, 20)"></i>`);
  parts.push(`<i id="fn_sur" style="color:--gamut-surround(${CORPUS[15].css}, dark, 15, d65, hunt)"></i>`);
  parts.push(`<i id="fn_hk" style="color:--gamut-hk-match(${CORPUS[15].css}, ${CORPUS[2].css})"></i>`);
  parts.push(`<i id="fn_c16" style="color:--gamut-cam16-vc(${CORPUS[15].css}, dark, 15, a)"></i>`);
  parts.push(`<i id="fn_hct" style="color:--gamut-hct-vc(260, 45, 45, dark, 15, d65)"></i>`);

  return `<!doctype html><meta charset="utf-8"><style>${suite.css}</style><body>${parts.join('')}</body>`;
};

const html = buildHtml();

await runEngines(pick(), async (eng) => {
  const [name] = eng;
  const session = await open(eng);
  try {
    const { page } = session;
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setContent(html, { waitUntil: 'load' });

    const lightData = await page.evaluate(({ transfers, nCorpus, editIds, nS1, nDa, nHkw, nHkr, nCie, nHct, nSyn }) => {
      const col = (id) => getComputedStyle(document.getElementById(id)).color;
      const bg = (id) => getComputedStyle(document.getElementById(id)).backgroundColor;
      const trOut = {};
      for (const id of transfers) trOut[id] = Array.from({ length: nCorpus }, (_, i) => col(`t_${id}_${i}`));
      return {
        trOut,
        cqZcam: col('cq_zcam'),
        edits: Object.fromEntries(editIds.map((id) => [id, col(id)])),
        s1: Array.from({ length: nS1 }, (_, i) => ({ out: col(`s1_${i}`), jch: bg(`s1_${i}`) })),
        daLight: Array.from({ length: nDa }, (_, i) => col(`da_${i}`)),
        daOn: Array.from({ length: nDa }, (_, i) => col(`daon_${i}`)),
        hkw: Array.from({ length: nHkw }, (_, i) => col(`hkw_${i}`)),
        hkr: Array.from({ length: nHkr }, (_, i) => col(`hkr_${i}`)),
        cie: Array.from({ length: nCie }, (_, i) => ({ out: col(`cie_${i}`), jch: bg(`cie_${i}`) })),
        c16Tr: col('c16_tr'),
        hct: Array.from({ length: nHct }, (_, i) => col(`hct_${i}`)),
        syn: Array.from({ length: nSyn }, (_, i) => col(`syn_${i}`)),
        bradNative: col('brad_native'),
        hasFn: CSS.supports('color', '--gamut-zcam(red)'),
        fn: {
          zcam: col('fn_zcam'),
          sur: col('fn_sur'),
          hk: col('fn_hk'),
          c16: col('fn_c16'),
          hct: col('fn_hct'),
        },
        anims: document.getAnimations({ subtree: true }).length,
        fonts: document.fonts.size,
      };
    }, {
      transfers: TRANSFERS.map((t) => t.id),
      nCorpus: CORPUS.length,
      editIds: EDIT_CASES.map((e) => e.id),
      nS1: safdar.length,
      nDa: DARK_PALETTE.length,
      nHkw: HK_WHEEL.length,
      nHkr: HK_REF_CASES.length,
      nCie: cie.length,
      nHct: HCT_VC_CASES.length,
      nSyn: LIVE_SYNTAX_INPUTS.length,
    });

    // Switch live prefers-color-scheme to dark and re-read .gamut-dark-adapt!
    const mqLight = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
    await page.emulateMedia({ colorScheme: 'dark' });
    const { mqDark, daDark } = await page.evaluate((nDa) => ({
      mqDark: matchMedia('(prefers-color-scheme: dark)').matches,
      daDark: Array.from({ length: nDa }, (_, i) => getComputedStyle(document.getElementById(`da_${i}`)).color),
    }), DARK_PALETTE.length);

    assert.equal(lightData.anims, 0, `${name}: expected 0 animations`);
    assert.equal(lightData.fonts, 0, `${name}: expected 0 fonts`);

    const bad = [];
    const summary = {};

    // 1. Check 100 SDR + HDR colors across all 7 ZCAM transfers
    for (const tr of TRANSFERS) {
      let worst = 0, worstSdr = 0, worstHdr = 0;
      const v1 = zcamViewingJs(tr.from), v2 = zcamViewingJs(tr.to);
      for (let i = 0; i < CORPUS.length; i++) {
        const c = CORPUS[i];
        const want = evalZcamTransferJs(c.xyz, v1, v2, { mode: tr.mode }).xyz;
        const got = parseColor(lightData.trOut[tr.id][i]).coords;
        const e = err255(got, want, c.kind);
        worst = Math.max(worst, e);
        if (c.kind === 'sdr') worstSdr = Math.max(worstSdr, e);
        else worstHdr = Math.max(worstHdr, e);
        if (!(e <= 0.25)) bad.push(`${tr.id}[${i}] (${c.kind}): err=${e.toFixed(4)}/255`);
      }
      summary[tr.id] = `${worst.toFixed(4)}/255 (sdr ${worstSdr.toFixed(4)}, hdr ${worstHdr.toFixed(4)})`;
    }

    // 2. Check @container style() query
    {
      const want = evalZcamTransferJs(
        CORPUS[15].xyz,
        { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 },
        { white: 'd50', surround: 'dark', la: 15, whiteNits: 203, background: 40.6 },
      ).xyz;
      const e = err255(parseColor(lightData.cqZcam).coords, want, 'sdr');
      if (!(e <= 0.25)) bad.push(`cq_zcam: err=${e.toFixed(4)}/255`);
    }

    // 3. Check edits, synthesis, and alpha preservation
    let worstEdit = 0, worstAlpha = 0;
    for (const ed of EDIT_CASES) {
      const want = evalZcamTransferJs(ed.inXyz, {}, {}, { edits: ed.edits }).xyz;
      const got = parseColor(lightData.edits[ed.id]);
      const e = err255(got.coords, want, 'sdr');
      const ea = Math.abs(got.alpha - ed.alpha);
      worstEdit = Math.max(worstEdit, e);
      worstAlpha = Math.max(worstAlpha, ea);
      if (!(e <= 0.25)) bad.push(`${ed.id}: err=${e.toFixed(4)}/255`);
      if (!(ea <= 0.002)) bad.push(`${ed.id}: alpha err=${ea.toFixed(4)} (got ${got.alpha}, want ${ed.alpha})`);
    }

    // 4. Check all 5 Safdar Table S1 worked examples (forward J/C/h + round-trip)
    let worstS1Pct = 0, worstS1Rt = 0;
    safdar.forEach(([xyz, white, surround, la, yb, expected], i) => {
      const gotJch = parseColor(lightData.s1[i].jch).coords;
      const gotOut = parseColor(lightData.s1[i].out).coords;
      const rel = scale(xyz, 1 / white[1]);
      const eJ = (Math.abs(gotJch[0] - expected[0]) / expected[0]) * 100;
      const eC = (Math.abs(gotJch[1] - expected[1]) / expected[1]) * 100;
      const eH = Math.abs((((gotJch[2] - expected[2]) % 360) + 540) % 360 - 180) / 3.6;
      const rt = err255(gotOut, rel, 'hdr');
      worstS1Pct = Math.max(worstS1Pct, eJ, eC, eH);
      worstS1Rt = Math.max(worstS1Rt, rt);
      if (!(Math.max(eJ, eC, eH) <= 0.2)) bad.push(`S1.${i + 1}: J/C/h pct=${Math.max(eJ, eC, eH).toFixed(4)}%`);
      if (!(rt <= 0.25)) bad.push(`S1.${i + 1}: rt=${rt.toFixed(4)}/255`);
    });

    // 5. Follow-Up #1: Automatic prefers-color-scheme: dark (.gamut-dark-adapt) + .gamut-dark-adapt-on
    let worstDaLight = 0, worstDaDark = 0, maxHuntBoost = 0;
    const daV1 = zcamViewingJs({ white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 });
    const daV2 = zcamViewingJs({ white: 'd65', surround: 'dark', la: 15, whiteNits: 203, background: 20.3 });
    DARK_PALETTE.forEach((c, i) => {
      const gotL = parseColor(lightData.daLight[i]).coords;
      const gotOn = parseColor(lightData.daOn[i]).coords;
      const gotD = mqDark ? parseColor(daDark[i]).coords : gotOn;
      const wantL = evalZcamTransferJs(c.xyz, daV1, daV1).xyz;
      const wantD = evalZcamTransferJs(c.xyz, daV1, daV2, { mode: 'hunt' }).xyz;
      const eL = err255(gotL, wantL, 'sdr');
      const eD = Math.max(err255(gotD, wantD, 'sdr'), err255(gotOn, wantD, 'sdr'));
      worstDaLight = Math.max(worstDaLight, eL);
      worstDaDark = Math.max(worstDaDark, eD);
      if (!(eL <= 0.25)) bad.push(`dark-adapt light[${i}]: err=${eL.toFixed(4)}/255`);
      if (!(eD <= 0.25)) bad.push(`dark-adapt dark[${i}]: err=${eD.toFixed(4)}/255`);
      const shift = Math.hypot(...gotD.map((v, k) => v - gotL[k]));
      maxHuntBoost = Math.max(maxHuntBoost, shift);
    });
    if (name !== 'Firefox' && !mqDark) bad.push(`emulateMedia(dark) did not activate prefers-color-scheme: dark`);
    if (!(maxHuntBoost > 0.05)) bad.push(`dark-adapt shift=${maxHuntBoost.toFixed(4)} (mqLight=${mqLight}, mqDark=${mqDark})`);

    // 6. Follow-Up #2: Helmholtz-Kohlrausch (H-K) brightness-matched synthesis (.gamut-hk-match)
    let worstHk = 0, worstHkClosure = 0;
    const wheelYs = [];
    HK_WHEEL.forEach(({ h, c, targetJhk }, i) => {
      const got = parseColor(lightData.hkw[i]).coords;
      const want = evalHkMatchJs([0, 0, 0], { targetJhk, edits: { c, h } }).xyz;
      const e = err255(got, want, 'sdr');
      const gotJhk = evalHkLightnessJs(evalZcamForwardJs(got));
      worstHk = Math.max(worstHk, e);
      worstHkClosure = Math.max(worstHkClosure, Math.abs(gotJhk - targetJhk));
      wheelYs.push(got[1]);
      if (!(e <= 0.25)) bad.push(`hk-wheel[${i}]: err=${e.toFixed(4)}/255`);
      if (!(Math.abs(gotJhk - targetJhk) <= 0.05)) bad.push(`hk-wheel[${i}] closure: got J_HK=${gotJhk.toFixed(4)} want ${targetJhk}`);
    });
    // Psychophysical check: at equal J_HK, yellow (h=90, idx 3) MUST have strictly higher physical Y than magenta/purple (h=300, idx 10)!
    assert.ok(wheelYs[3] > wheelYs[10] + 0.05, `${name}: H-K yellow Y (${wheelYs[3].toFixed(4)}) should exceed magenta Y (${wheelYs[10].toFixed(4)})`);
    HK_REF_CASES.forEach((rc, i) => {
      const got = parseColor(lightData.hkr[i]).coords;
      const want = evalHkMatchJs(rc.inXyz, { refXyz: rc.refXyz });
      const e = err255(got, want.xyz, 'sdr');
      const gotJhk = evalHkLightnessJs(evalZcamForwardJs(got));
      worstHk = Math.max(worstHk, e);
      worstHkClosure = Math.max(worstHkClosure, Math.abs(gotJhk - want.jhkTarget));
      if (!(e <= 0.25)) bad.push(`hk-ref ${rc.label}: err=${e.toFixed(4)}/255`);
    });

    // 7. Follow-Up #3: Viewing-Condition CIECAM16 (.gamut-cam16-vc) & HCT (.gamut-hct-vc)
    let worstCiePct = 0, worstCieRt = 0;
    cie.forEach(([xyz, white, la, yb, want], i) => {
      const gotJch = parseColor(lightData.cie[i].jch).coords;
      const gotOut = parseColor(lightData.cie[i].out).coords;
      const rel = scale(xyz, 1 / white[1]);
      const eJ = (Math.abs(gotJch[0] - want[0]) / want[0]) * 100;
      const eC = (Math.abs(gotJch[1] - want[1]) / want[1]) * 100;
      const eH = Math.abs((((gotJch[2] - want[2]) % 360) + 540) % 360 - 180) / 3.6;
      const rt = err255(gotOut, rel, 'sdr');
      worstCiePct = Math.max(worstCiePct, eJ, eC, eH);
      worstCieRt = Math.max(worstCieRt, rt);
      if (!(Math.max(eJ, eC, eH) <= 0.15)) bad.push(`CIE.${i + 1}: pct=${Math.max(eJ, eC, eH).toFixed(4)}%`);
      if (!(rt <= 0.1)) bad.push(`CIE.${i + 1}: rt=${rt.toFixed(4)}/255`);
    });
    {
      const fwd = evalCam16VcForwardJs(CORPUS[15].xyz, { white: 'd65', surround: 'average', la: 100, whiteNits: 100, background: 20 });
      const want = evalCam16VcInverseJs(fwd, { white: 'a', surround: 'dark', la: 15, whiteNits: 100, background: 20 });
      const e = err255(parseColor(lightData.c16Tr).coords, want, 'sdr');
      if (!(e <= 0.25)) bad.push(`cam16-vc transfer: err=${e.toFixed(4)}/255`);
    }
    let worstHct = 0, worstHctY = 0;
    HCT_VC_CASES.forEach((hc, i) => {
      const got = parseColor(lightData.hct[i]).coords;
      const want = evalHctVcJs(hc.h, hc.c, hc.t, { surround: hc.surround, la: hc.la, white: hc.white });
      const e = err255(got, want, 'sdr');
      const yTarget = hc.t > 8 ? ((hc.t + 16) / 116) ** 3 : hc.t * (27 / 24389);
      worstHct = Math.max(worstHct, e);
      worstHctY = Math.max(worstHctY, Math.abs(got[1] - yTarget));
      if (!(e <= 0.25)) bad.push(`hct-vc[${i}]: err=${e.toFixed(4)}/255`);
      if (!(Math.abs(got[1] - yTarget) <= 1e-4)) bad.push(`hct-vc[${i}] Y: got=${got[1]} want=${yTarget}`);
    });

    // 7b. Live multi-space CSS color syntax inputs (hex, rgb/alpha, hsl, oklch, display-p3)
    let worstSyn = 0;
    LIVE_SYNTAX_INPUTS.forEach((cssIn, i) => {
      const c = new Color(cssIn);
      const wantXyz = evalZcamTransferJs(c.to('xyz-d65').coords, daV1, daV2, { mode: 'hunt' }).xyz;
      const got = parseColor(lightData.syn[i]);
      const e = err255(got.coords, wantXyz, 'sdr');
      const ea = Math.abs(got.alpha - (c.alpha ?? 1));
      worstSyn = Math.max(worstSyn, e);
      if (!(e <= 0.25)) bad.push(`syntax[${i}] ${cssIn}: err=${e.toFixed(4)}/255`);
      if (!(ea <= 0.002)) bad.push(`syntax[${i}] ${cssIn}: alpha err=${ea.toFixed(4)}`);
    });

    // 8. Native 1-hop xyz-d65 -> xyz-d50 Bradford accuracy
    const bradCoords = parseColor(lightData.bradNative).coords;
    // CSS Color 4 D65->D50 Bradford matrix applied to CORPUS[15].xyz
    const BRAD_D65_D50 = [
      [1.0479298208405488, 0.022946793341019088, -0.05019222954313557],
      [0.029627815688159344, 0.990434484573249, -0.01707382502938514],
      [-0.009243058152591178, 0.015055144896577895, 0.7518742899580008],
    ];
    const bradWant = mul(BRAD_D65_D50, CORPUS[15].xyz);
    const bradErr = Math.max(...bradCoords.map((v, k) => Math.abs(v - bradWant[k])));
    if (!(bradErr <= 2e-4)) bad.push(`bradford 1-hop: err=${bradErr}`);

    // 9. Chrome @function checks
    let fnSummary = 'n/a';
    if (lightData.hasFn) {
      const eFnZ = err255(parseColor(lightData.fn.zcam).coords, evalZcamTransferJs(CORPUS[15].xyz, {}, {}, { edits: { dj: 10, dc: -5, dh: 20 } }).xyz, 'sdr');
      const eFnS = err255(parseColor(lightData.fn.sur).coords, evalZcamTransferJs(CORPUS[15].xyz, { white: 'd65', surround: 'average', la: 100, whiteNits: 203, background: 40.6 }, { white: 'd65', surround: 'dark', la: 15, whiteNits: 203, background: 40.6 }, { mode: 'hunt' }).xyz, 'sdr');
      const eFnH = err255(parseColor(lightData.fn.hk).coords, evalHkMatchJs(CORPUS[15].xyz, { refXyz: CORPUS[2].xyz }).xyz, 'sdr');
      const c16Want = evalCam16VcInverseJs(evalCam16VcForwardJs(CORPUS[15].xyz, { white: 'd65', surround: 'average', la: 31.830989, whiteNits: 100, background: 20 }), { white: 'a', surround: 'dark', la: 15, whiteNits: 100, background: 20 });
      const eFnC = err255(parseColor(lightData.fn.c16).coords, c16Want, 'sdr');
      const eFnHct = err255(parseColor(lightData.fn.hct).coords, evalHctVcJs(260, 45, 45, { surround: 'dark', la: 15, white: 'd65' }), 'sdr');
      const worstFn = Math.max(eFnZ, eFnS, eFnH, eFnC, eFnHct);
      if (!(worstFn <= 0.25)) bad.push(`@function worst=${worstFn.toFixed(4)}/255 (z=${eFnZ}, s=${eFnS}, hk=${eFnH}, c16=${eFnC}, hct=${eFnHct})`);
      fnSummary = `max=${worstFn.toFixed(4)}/255`;
    }

    console.log(
      `${name}: PASS=${bad.length === 0} | ` +
      `RT=${summary['rt-d65-avg']} | dark=${summary['avg-to-dark-rel']} | hunt=${summary['avg-to-dark-hunt']} | ` +
      `d50=${summary['d65-to-d50']} | a=${summary['d65-to-a']} | ` +
      `S1=${worstS1Pct.toFixed(4)}% (rt ${worstS1Rt.toFixed(4)}/255) | ` +
      `dark-adapt(L/D)=${worstDaLight.toFixed(4)}/${worstDaDark.toFixed(4)}/255 (shift ${maxHuntBoost.toFixed(3)}) | ` +
      `HK=${worstHk.toFixed(4)}/255 (closure ${worstHkClosure.toFixed(4)} J, Y90=${wheelYs[3].toFixed(3)}>Y300=${wheelYs[10].toFixed(3)}) | ` +
      `CIE16=${worstCiePct.toFixed(4)}% (rt ${worstCieRt.toFixed(4)}/255) | ` +
      `HCT-VC=${worstHct.toFixed(4)}/255 (|dY|=${worstHctY.toExponential(1)}) | ` +
      `liveSyntax=${worstSyn.toFixed(4)}/255 | ` +
      `brad1hop=${bradErr.toExponential(2)} | @fn=${fnSummary}`,
    );
    if (bad.length) {
      console.error(`${name} failures (${bad.length}):\n  ${bad.slice(0, 20).join('\n  ')}`);
      process.exitCode = 1;
    }
  } finally {
    await session.close();
  }
});
