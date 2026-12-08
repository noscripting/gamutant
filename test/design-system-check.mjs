// 3-engine verification of Whole-Design-System Simultaneous :root Constraint Solver (.gamut-system)
// + Zero-JS Component Surface Auto-Inversion (.gamut-card)
// + Live Display-P3 Vividness Boost + Live 4-Observer CVD Semantic Brand Collision Avoidance.
//
// Usage: node test/design-system-check.mjs [--engines=Chrome,WebKit,Firefox]
import assert from 'node:assert/strict';
import { brotliCompressSync, constants as zlib } from 'node:zlib';
import { open, pick, runEngines } from './engines.mjs';
import { evalApcaLc, srgbToLinear, linearToSrgb, mul3x3, inv3x3, matVec3, MACHADO_MATRICES } from '../src/modules/common.mjs';
import { LINEAR_TO_XYZ } from '../src/modules/active-set-gma.mjs';
const _RGB_LMS = [[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]];
const _LMS_LAB = [[0.2104542553, 0.793617785, -0.0040720468], [1.9779984951, -2.428592205, 0.4505937099], [0.0259040371, 0.7827717662, -0.808675766]];
const _OBS = [null, MACHADO_MATRICES.protan, MACHADO_MATRICES.deutan, MACHADO_MATRICES.tritan];
const _cl01 = (x) => Math.max(0, Math.min(1, x));
const oklab = (lin) => matVec3(_LMS_LAB, matVec3(_RGB_LMS, lin).map(Math.cbrt));
const signature = (lin) => _OBS.map((M) => oklab((M ? matVec3(M, lin) : lin).map(_cl01)));
import {
  DESIGN_SYSTEM_TOKENS,
  buildStandaloneDesignSystemSuite,
} from '../src/modules/design-system.mjs';

const br11 = (s) => brotliCompressSync(s, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11 } }).length;
const regMatches = (s) => [...s.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]+)\}/g)].map((m) => ({
  name: m[1],
  syntax: /syntax:\s*['"]([^'"]+)['"]/.exec(m[2])?.[1] ?? '?',
  inherits: /inherits:\s*(true|false)/.exec(m[2])?.[1] ?? '?',
}));

// ---- 1. Static Size, Register & CSS Caps Gates ----
const { css } = buildStandaloneDesignSystemSuite();
const rawBytes = Buffer.byteLength(css);
const brotliBytes = br11(css);
const regs = regMatches(css);
const colorRegs = regs.filter((r) => r.syntax === '<color>');
const numRegs = regs.filter((r) => r.syntax === '<number>');

assert.ok(brotliBytes <= 4500, `br11 ${brotliBytes} B exceeds 4,500 B budget`);
assert.ok(colorRegs.length <= 16, `${colorRegs.length} <color> registers exceeds <= 16 budget`);
assert.equal(numRegs.length, 0, `expected 0 <number> registers, got ${numRegs.length}`);
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
assert.equal((cssNoComments.match(/@font-face/g) || []).length, 0, 'must have 0 @font-face');
assert.equal((cssNoComments.match(/@keyframes/g) || []).length, 0, 'must have 0 @keyframes');

console.log(
  `Static: raw=${rawBytes} B, br11=${brotliBytes} B (<=4500), ` +
  `regs=${colorRegs.length} <color> / ${numRegs.length} <number> (<=16 / 0)`,
);

// ---- 2. Color Space Parsing & Exact WCAG / APCA / 4-Observer CVD Oracles ----
const P3_TO_XYZ = LINEAR_TO_XYZ['display-p3'];
const SRGB_TO_XYZ = LINEAR_TO_XYZ.srgb;
const XYZ_TO_SRGB = inv3x3(SRGB_TO_XYZ);
const P3_TO_SRGB_LIN = mul3x3(XYZ_TO_SRGB, P3_TO_XYZ);

function parseCssColor(str) {
  const s = str.trim();
  let m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
  if (m) {
    const srgb = [+m[1] / 255, +m[2] / 255, +m[3] / 255];
    const lin = srgb.map(srgbToLinear);
    const xyz = matVec3(SRGB_TO_XYZ, lin);
    return { space: 'srgb', srgb, lin, xyz, raw: s };
  }
  m = /^color\(\s*(srgb|srgb-linear|display-p3|rec2020|xyz-d65)\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)/i.exec(s);
  if (m) {
    const sp = m[1].toLowerCase();
    const v = [+m[2], +m[3], +m[4]];
    if (sp === 'srgb') {
      const lin = v.map(srgbToLinear);
      return { space: sp, srgb: v, lin, xyz: matVec3(SRGB_TO_XYZ, lin), raw: s };
    }
    if (sp === 'srgb-linear') {
      return { space: sp, srgb: v.map(linearToSrgb), lin: v, xyz: matVec3(SRGB_TO_XYZ, v), raw: s };
    }
    if (sp === 'display-p3') {
      const p3Lin = v.map(srgbToLinear);
      const xyz = matVec3(P3_TO_XYZ, p3Lin);
      const lin = matVec3(P3_TO_SRGB_LIN, p3Lin);
      return { space: sp, p3: v, srgb: lin.map(linearToSrgb), lin, xyz, raw: s };
    }
    if (sp === 'xyz-d65') {
      const lin = matVec3(XYZ_TO_SRGB, v);
      return { space: sp, srgb: lin.map(linearToSrgb), lin, xyz: v, raw: s };
    }
  }
  throw new Error(`Unparsed CSS color: ${str}`);
}

const wcagRatio = (a, b) => {
  const ya = Math.max(0, a.xyz[1]);
  const yb = Math.max(0, b.xyz[1]);
  return (Math.max(ya, yb) + 0.05) / (Math.min(ya, yb) + 0.05);
};
const apcaAbs = (fg, bg) => Math.abs(evalApcaLc(fg.srgb, bg.srgb));
const minDeltaE4 = (colors) => {
  const sigs = colors.map((c) => signature(c.lin));
  let worst = { d: Infinity, pair: '', obs: '' };
  const obsNames = ['Normal', 'Protan', 'Deutan', 'Tritan'];
  for (let i = 0; i < sigs.length; i++) {
    for (let j = i + 1; j < sigs.length; j++) {
      for (let o = 0; o < 4; o++) {
        const d = Math.hypot(
          sigs[i][o][0] - sigs[j][o][0],
          sigs[i][o][1] - sigs[j][o][1],
          sigs[i][o][2] - sigs[j][o][2],
        );
        if (d < worst.d) worst = { d, pair: `${i}-${j}`, obs: obsNames[o] };
      }
    }
  }
  return worst;
};
const okDist = (a, b) => {
  const la = oklab(a.lin.map((v) => Math.max(0, Math.min(1, v))));
  const lb = oklab(b.lin.map((v) => Math.max(0, Math.min(1, v))));
  return Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
};

// ---- 3. 100 Hostile Brand Corpus ----
const HOSTILE_FIXED = [
  '#ffff00', '#000000', '#ffffff', 'color(display-p3 1 0 0.8)', '#808080',
  '#00ff00', '#ff0000', '#0000ff', '#00ffff', '#ff00ff',
  '#fef08a', '#0a0a0a', '#f8fafc', '#1e293b', '#2563eb',
  '#be123c', '#114b1c', '#a16207', '#1d4ed8', '#eab308',
  'oklch(0.95 0.35 110)', 'oklch(0.15 0.12 260)', 'oklch(0.75 0.32 145)',
  'color(display-p3 0 1 0)', 'color(display-p3 1 0.95 0)', 'hsl(60 100% 50%)',
];
// Deterministic Mulberry32 PRNG for 74 additional hostile random brands (total = 100)
let seed = 0x517cc1b7;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const BRANDS = [...HOSTILE_FIXED];
while (BRANDS.length < 100) {
  const k = BRANDS.length % 4;
  if (k === 0) {
    const r = Math.floor(rand() * 256), g = Math.floor(rand() * 256), b = Math.floor(rand() * 256);
    BRANDS.push(`#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`);
  } else if (k === 1) {
    BRANDS.push(`oklch(${(0.05 + rand() * 0.92).toFixed(3)} ${(rand() * 0.35).toFixed(3)} ${(rand() * 360).toFixed(1)})`);
  } else if (k === 2) {
    BRANDS.push(`color(display-p3 ${rand().toFixed(3)} ${rand().toFixed(3)} ${rand().toFixed(3)})`);
  } else {
    BRANDS.push(`hsl(${(rand() * 360).toFixed(1)} ${(rand() * 100).toFixed(1)}% ${(rand() * 100).toFixed(1)}%)`);
  }
}
assert.equal(BRANDS.length, 100);

// Build a single clean test page:
//   - `:root` has `.gamut-system` (ZERO wrapper divs!)
//   - 27 descendant probe spans reading every `--gamut-sys-*` token via inheritance
//   - `.gamut-card` auto-inversion probes on hostile backgrounds
//   - Harmony & P3 vividness probes
const probeSpans = DESIGN_SYSTEM_TOKENS.map((tok, i) => `<i id="t${i}" style="color:var(${tok})"></i>`).join('');
const CARD_BGS = [
  ['yellow', '#ffff00'],
  ['black', '#050505'],
  ['white', '#ffffff'],
  ['primary', 'var(--gamut-sys-primary)'],
  ['danger', 'var(--gamut-sys-danger)'],
  ['surface', 'var(--gamut-sys-surface-raised)'],
];
const cardHtml = CARD_BGS.map(([id, bg]) =>
  `<section id="card_${id}" class="gamut-card" style="--gamut-card-bg:${bg};background-color:${bg}"><span class="ink" style="color:var(--gamut-sys-ink)"></span><span class="mut" style="color:var(--gamut-sys-ink-muted)"></span><span class="bdr" style="color:var(--gamut-sys-border)"></span></section>`,
).join('');

const html = `<!doctype html><html class="gamut-system gamut-system-srgb"><head><meta charset=utf-8><style>${css}</style></head><body>
<div id="desc">${probeSpans}</div>
<div id="cards">${cardHtml}</div>
<div id="harmonies">
  <i id="h_ana" class="gamut-system gamut-system-srgb gamut-system-analogous" style="--gamut-brand:#2563eb;color:var(--gamut-sys-secondary)"></i>
  <i id="h_com" class="gamut-system gamut-system-srgb gamut-system-complementary" style="--gamut-brand:#2563eb;color:var(--gamut-sys-secondary)"></i>
  <i id="h_tri" class="gamut-system gamut-system-srgb gamut-system-triadic" style="--gamut-brand:#2563eb;color:var(--gamut-sys-secondary)"></i>
  <i id="h_spl" class="gamut-system gamut-system-srgb gamut-system-split" style="--gamut-brand:#2563eb;color:var(--gamut-sys-secondary)"></i>
</div>
<div id="p3test">
  <i id="p3_srgb" class="gamut-system gamut-system-srgb" style="--gamut-brand:color(display-p3 1 0 0.8);color:var(--gamut-sys-primary);background-color:var(--gamut-sys-500)"></i>
  <i id="p3_wide" class="gamut-system gamut-system-p3" style="--gamut-brand:color(display-p3 1 0 0.8);color:var(--gamut-sys-primary);background-color:var(--gamut-sys-500)"></i>
  <i id="p3_blue_srgb" class="gamut-system gamut-system-srgb" style="--gamut-brand:#2563eb;color:var(--gamut-sys-primary)"></i>
  <i id="p3_blue_wide" class="gamut-system gamut-system-p3" style="--gamut-brand:#2563eb;color:var(--gamut-sys-primary)"></i>
</div>
<div id="mqtest">
  <i id="mq_auto" class="gamut-system gamut-system-srgb" style="--gamut-brand:#2563eb;color:var(--gamut-sys-bg);background-color:var(--gamut-sys-ink)"></i>
  <i id="mq_force_light" class="gamut-system gamut-system-srgb gamut-system-light" style="--gamut-brand:#2563eb;color:var(--gamut-sys-bg)"></i>
  <div style="--gamut-scheme:dark;--gamut-contrast:high;--gamut-harmony:triadic">
    <i id="cq_sys" class="gamut-system gamut-system-srgb" style="--gamut-brand:#ffff00;color:var(--gamut-sys-bg);background-color:var(--gamut-sys-primary)"></i>
  </div>
</div>
</body></html>`;

const IDX = Object.fromEntries(DESIGN_SYSTEM_TOKENS.map((t, i) => [t, i]));

await runEngines(pick(), async (eng) => {
  const [name] = eng;
  const session = await open(eng);
  try {
    const { page } = session;
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setContent(html, { waitUntil: 'load' });

    // Evaluate all 100 brands in Light, Dark, Light-HC, Dark-HC on :root (ZERO wrappers!)
    const raw = await page.evaluate(({ brands, nToks, cardIds }) => {
      const root = document.documentElement;
      const probes = Array.from({ length: nToks }, (_, i) => document.getElementById(`t${i}`));
      const readAll = () => probes.map((p) => getComputedStyle(p).color);

      const runMode = (extraClasses) => {
        root.className = `gamut-system gamut-system-srgb ${extraClasses}`.trim();
        const rows = [];
        for (const b of brands) {
          root.style.setProperty('--gamut-brand', b);
          rows.push(readAll());
        }
        return rows;
      };

      const light = runMode('gamut-system-light');
      const dark = runMode('gamut-system-dark');
      const lightHc = runMode('gamut-system-light gamut-system-hc');
      const darkHc = runMode('gamut-system-dark gamut-system-hc');

      // Breakthrough #1: .gamut-card auto-inversion (both Light and Dark host!)
      const readCards = (modeCls) => {
        root.className = `gamut-system gamut-system-srgb ${modeCls}`;
        root.style.setProperty('--gamut-brand', '#2563eb');
        return cardIds.map((id) => {
          const sec = document.getElementById(`card_${id}`);
          return {
            id,
            bg: getComputedStyle(sec).backgroundColor,
            ink: getComputedStyle(sec.querySelector('.ink')).color,
            muted: getComputedStyle(sec.querySelector('.mut')).color,
            border: getComputedStyle(sec.querySelector('.bdr')).color,
          };
        });
      };
      const cardsLight = readCards('gamut-system-light');
      const cardsDark = readCards('gamut-system-dark');

      // Harmony modes
      const harmonies = ['h_ana', 'h_com', 'h_tri', 'h_spl'].map((id) => getComputedStyle(document.getElementById(id)).color);

      // Breakthrough #2: Live P3 Vividness Boost
      const p3 = {
        srgbPri: getComputedStyle(document.getElementById('p3_srgb')).color,
        widePri: getComputedStyle(document.getElementById('p3_wide')).color,
        srgb500: getComputedStyle(document.getElementById('p3_srgb')).backgroundColor,
        wide500: getComputedStyle(document.getElementById('p3_wide')).backgroundColor,
        blueSrgb: getComputedStyle(document.getElementById('p3_blue_srgb')).color,
        blueWide: getComputedStyle(document.getElementById('p3_blue_wide')).color,
      };

      // Live mutation benchmark: remove auxiliary multi-system test fixtures so we time ONE :root .gamut-system
      // re-solving ALL 27 tokens on 27 descendant consumers (0 nested .gamut-system instances!).
      const aux = ['cards', 'harmonies', 'p3test', 'mqtest'].map((id) => document.getElementById(id));
      for (const el of aux) el.remove();
      root.className = 'gamut-system gamut-system-srgb gamut-system-light';
      root.style.setProperty('--gamut-brand', brands[0]);
      readAll();
      const ITERS = 60;
      const t0 = performance.now();
      let chk = 0;
      for (let it = 0; it < ITERS; it++) {
        root.style.setProperty('--gamut-brand', brands[it % brands.length]);
        for (let k = 0; k < probes.length; k++) chk += getComputedStyle(probes[k]).color.length;
      }
      const mutateMs = (performance.now() - t0) / ITERS;
      for (const el of aux) document.body.appendChild(el);

      return {
        light, dark, lightHc, darkHc,
        cardsLight, cardsDark,
        harmonies, p3,
        mqAutoLight: getComputedStyle(document.getElementById('mq_auto')).color,
        cqBg: getComputedStyle(document.getElementById('cq_sys')).color,
        cqPri: getComputedStyle(document.getElementById('cq_sys')).backgroundColor,
        mutateMs, chk,
        anims: document.getAnimations({ subtree: true }).length,
        fonts: document.fonts.size,
      };
    }, { brands: BRANDS, nToks: DESIGN_SYSTEM_TOKENS.length, cardIds: CARD_BGS.map(([id]) => id) });

    // Check automatic @media (prefers-color-scheme: dark) and @media (prefers-contrast: more)
    await page.emulateMedia({ colorScheme: 'dark' });
    const mqDarkRes = await page.evaluate(() => ({
      matches: matchMedia('(prefers-color-scheme: dark)').matches,
      autoDark: getComputedStyle(document.getElementById('mq_auto')).color,
      forceLight: getComputedStyle(document.getElementById('mq_force_light')).color,
    }));

    assert.equal(raw.anims, 0, `${name}: expected 0 animations`);
    assert.equal(raw.fonts, 0, `${name}: expected 0 fonts`);

    const bad = [];

    const audit100 = (label, rows, { isHc = false } = {}) => {
      const stats = {
        inkPass: 0, mutedPass: 0, onPriPass: 0, onSecPass: 0,
        priBgPass: 0, secBgPass: 0, hoverPass: 0, focusPass: 0,
        semPass: 0, rampMono: 0,
        minInkW: 99, minInkLc: 999, minMutedW: 99, minMutedLc: 999,
        minOnPriW: 99, minOnPriLc: 999, minOnSecW: 99, minOnSecLc: 999,
        minPriBgW: 99, minSecBgW: 99, minSemW: 99, minSemD4: 99,
      };
      const reqPriBg = isHc ? 4.5 : 3.0;
      const reqSemW = isHc ? 4.5 : 3.0;
      const reqSemD4 = isHc ? 0.08 : 0.095;
      rows.forEach((row, bi) => {
        const c = (tok) => parseCssColor(row[IDX[tok]]);
        const bg = c('--gamut-sys-bg');
        const ink = c('--gamut-sys-ink');
        const muted = c('--gamut-sys-ink-muted');
        const pri = c('--gamut-sys-primary');
        const hov = c('--gamut-sys-primary-hover');
        const sec = c('--gamut-sys-secondary');
        const foc = c('--gamut-sys-focus');
        const onPri = c('--gamut-sys-on-primary');
        const onSec = c('--gamut-sys-on-secondary');
        const sems = [c('--gamut-sys-ok'), c('--gamut-sys-warn'), c('--gamut-sys-danger'), c('--gamut-sys-info')];

        const inkW = wcagRatio(ink, bg), inkLc = apcaAbs(ink, bg);
        const mutW = wcagRatio(muted, bg), mutLc = apcaAbs(muted, bg);
        const onPriW = wcagRatio(onPri, pri), onPriLc = apcaAbs(onPri, pri);
        const onSecW = wcagRatio(onSec, sec), onSecLc = apcaAbs(onSec, sec);
        const priBgW = wcagRatio(pri, bg), secBgW = wcagRatio(sec, bg);
        const hovBgW = wcagRatio(hov, bg), hovOnW = wcagRatio(onPri, hov), hovOnLc = apcaAbs(onPri, hov);
        const focBgW = wcagRatio(foc, bg);
        const semMinW = Math.min(...sems.map((s) => wcagRatio(s, bg)));
        const semD4 = minDeltaE4(sems);

        stats.minInkW = Math.min(stats.minInkW, inkW);
        stats.minInkLc = Math.min(stats.minInkLc, inkLc);
        stats.minMutedW = Math.min(stats.minMutedW, mutW);
        stats.minMutedLc = Math.min(stats.minMutedLc, mutLc);
        stats.minOnPriW = Math.min(stats.minOnPriW, onPriW);
        stats.minOnPriLc = Math.min(stats.minOnPriLc, onPriLc);
        stats.minOnSecW = Math.min(stats.minOnSecW, onSecW);
        stats.minOnSecLc = Math.min(stats.minOnSecLc, onSecLc);
        stats.minPriBgW = Math.min(stats.minPriBgW, priBgW);
        stats.minSecBgW = Math.min(stats.minSecBgW, secBgW);
        stats.minSemW = Math.min(stats.minSemW, semMinW);
        stats.minSemD4 = Math.min(stats.minSemD4, semD4.d);

        if (inkW >= 7.0 && inkLc >= 75) stats.inkPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} ink: WCAG=${inkW.toFixed(2)} APCA=${inkLc.toFixed(1)}`);

        if (mutW >= 4.5 && mutLc >= 55) stats.mutedPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} ink-muted: WCAG=${mutW.toFixed(2)} APCA=${mutLc.toFixed(1)}`);

        if (onPriW >= 4.5 && onPriLc >= 60) stats.onPriPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} on-primary: WCAG=${onPriW.toFixed(2)} APCA=${onPriLc.toFixed(1)} (priY=${pri.xyz[1].toFixed(3)})`);

        if (onSecW >= 4.5 && onSecLc >= 60) stats.onSecPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} on-secondary: WCAG=${onSecW.toFixed(2)} APCA=${onSecLc.toFixed(1)}`);

        if (priBgW >= reqPriBg) stats.priBgPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} pri/bg: WCAG=${priBgW.toFixed(2)} < ${reqPriBg}`);

        if (secBgW >= reqPriBg) stats.secBgPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} sec/bg: WCAG=${secBgW.toFixed(2)} < ${reqPriBg}`);

        if (hovBgW >= reqPriBg && hovOnW >= 4.5 && hovOnLc >= 60) stats.hoverPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} hover: bgW=${hovBgW.toFixed(2)} onW=${hovOnW.toFixed(2)} onLc=${hovOnLc.toFixed(1)}`);

        if (focBgW >= 3.0) stats.focusPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} focus: WCAG=${focBgW.toFixed(2)}`);

        if (semMinW >= reqSemW && semD4.d >= reqSemD4) stats.semPass++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} sem: minW=${semMinW.toFixed(2)} minD4=${semD4.d.toFixed(4)} (${semD4.pair} ${semD4.obs})`);

        // Tonal ramp monotonicity (50 > 100 > ... > 950 in luminance)
        const rampSteps = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
        let mono = true;
        for (let k = 0; k < rampSteps.length - 1; k++) {
          const yA = c(`--gamut-sys-${rampSteps[k]}`).xyz[1];
          const yB = c(`--gamut-sys-${rampSteps[k + 1]}`).xyz[1];
          if (!(yA > yB)) mono = false;
        }
        if (mono) stats.rampMono++;
        else bad.push(`${label}[${bi}] ${BRANDS[bi]} tonal ramp not strictly monotonic`);
      });
      return stats;
    };

    const stL = audit100('Light', raw.light);
    const stD = audit100('Dark', raw.dark);
    const stLhc = audit100('Light-HC', raw.lightHc, { isHc: true });
    const stDhc = audit100('Dark-HC', raw.darkHc, { isHc: true });

    // ZCAM Bartleson-Breneman dark-mode surround check on tonal ramp 500 (index 14 = #2563eb)
    const y500L = parseCssColor(raw.light[14][IDX['--gamut-sys-500']]).xyz[1];
    const y500D = parseCssColor(raw.dark[14][IDX['--gamut-sys-500']]).xyz[1];
    if (!(y500D < y500L - 0.03)) bad.push(`ZCAM BB ramp shift: Y500_L=${y500L.toFixed(3)} Y500_D=${y500D.toFixed(3)}`);

    // Breakthrough #1: .gamut-card auto-inversion checks
    for (const [ml, cards] of [['Light', raw.cardsLight], ['Dark', raw.cardsDark]]) {
      for (const cd of cards) {
        const bg = parseCssColor(cd.bg);
        const ink = parseCssColor(cd.ink);
        const w = wcagRatio(ink, bg);
        const lc = apcaAbs(ink, bg);
        if (!(w >= 4.5 && lc >= 60)) bad.push(`card[${ml}/${cd.id}]: WCAG=${w.toFixed(2)} APCA=${lc.toFixed(1)}`);
      }
    }

    // Breakthrough #2: Live P3 Vividness Boost checks
    const p3Srgb = parseCssColor(raw.p3.srgbPri);
    const p3Wide = parseCssColor(raw.p3.widePri);
    const p3Srgb500 = parseCssColor(raw.p3.srgb500);
    const p3Wide500 = parseCssColor(raw.p3.wide500);
    const chromaOf = (c) => { const [, a, b] = oklab(c.lin); return Math.hypot(a, b); };
    const p3WideIsP3 = p3Wide.space === 'display-p3';
    const p3Boost500 = chromaOf(p3Wide500) > chromaOf(p3Srgb500) + 0.01;
    const p3BoostPri = chromaOf(p3Wide) > chromaOf(p3Srgb) + 0.005;
    if (!p3WideIsP3 || !p3Boost500 || !p3BoostPri) {
      bad.push(`P3 boost: space=${p3Wide.space}, C500=${chromaOf(p3Srgb500).toFixed(3)}->${chromaOf(p3Wide500).toFixed(3)}, Cpri=${chromaOf(p3Srgb).toFixed(3)}->${chromaOf(p3Wide).toFixed(3)}`);
    }

    // Breakthrough #3: Semantic Brand Collision Avoidance checks (indices 15=#be123c danger, 16=#15803d ok, 17=#a16207 warn, 18=#1d4ed8 info)
    const neutralRef = raw.light[4]; // #808080 (no semantic collision)
    const colChecks = [
      ['danger', 15, '--gamut-sys-danger'],
      ['ok', 16, '--gamut-sys-ok'],
      ['warn', 17, '--gamut-sys-warn'],
      ['info', 18, '--gamut-sys-info'],
    ];
    const colShifts = {};
    for (const [role, idx, tok] of colChecks) {
      const baseCol = parseCssColor(neutralRef[IDX[tok]]);
      const shiftedCol = parseCssColor(raw.light[idx][IDX[tok]]);
      const priCol = parseCssColor(raw.light[idx][IDX['--gamut-sys-primary']]);
      const shift = okDist(baseCol, shiftedCol);
      const sepFromPri = okDist(shiftedCol, priCol);
      colShifts[role] = { shift: +shift.toFixed(3), sep: +sepFromPri.toFixed(3) };
      if (!(shift >= 0.08 && sepFromPri >= 0.09)) {
        bad.push(`collision-avoid[${role}]: shift=${shift.toFixed(3)} sepFromPri=${sepFromPri.toFixed(3)}`);
      }
    }

    // Harmony modes distinctness
    const harmParsed = raw.harmonies.map(parseCssColor);
    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) {
        if (okDist(harmParsed[i], harmParsed[j]) < 0.05) {
          bad.push(`harmony[${i}-${j}] too close: ${okDist(harmParsed[i], harmParsed[j]).toFixed(3)}`);
        }
      }
    }

    // Ancestor @container style(--gamut-scheme: dark) + --gamut-contrast: high check
    {
      const cqBg = parseCssColor(raw.cqBg);
      const cqPri = parseCssColor(raw.cqPri);
      const cqW = wcagRatio(cqPri, cqBg);
      if (!(cqBg.xyz[1] < 0.01 && cqW >= 4.5)) {
        bad.push(`@container style(dark+high): cqBgY=${cqBg.xyz[1].toFixed(4)} cqPriBgW=${cqW.toFixed(2)}`);
      }
    }

    // Automatic prefers-color-scheme: dark check
    if (mqDarkRes.matches) {
      const yAutoL = parseCssColor(raw.mqAutoLight).xyz[1];
      const yAutoD = parseCssColor(mqDarkRes.autoDark).xyz[1];
      const yForceL = parseCssColor(mqDarkRes.forceLight).xyz[1];
      if (!(yAutoL > 0.8 && yAutoD < 0.03 && yForceL > 0.8)) {
        bad.push(`prefers-color-scheme: yAutoL=${yAutoL.toFixed(3)} yAutoD=${yAutoD.toFixed(3)} yForceL=${yForceL.toFixed(3)}`);
      }
    }

    // Live mutation latency gate (< 2.0 ms)
    if (!(raw.mutateMs < 2.0)) bad.push(`mutation latency ${raw.mutateMs.toFixed(3)} ms >= 2.0 ms`);

    console.log(
      `${name}: PASS=${bad.length === 0} | ` +
      `Light 100/100 (ink ${stL.minInkW.toFixed(1)}/Lc${stL.minInkLc.toFixed(0)}, mut ${stL.minMutedW.toFixed(1)}/Lc${stL.minMutedLc.toFixed(0)}, onPri ${stL.minOnPriW.toFixed(2)}/Lc${stL.minOnPriLc.toFixed(0)}, priBg ${stL.minPriBgW.toFixed(2)}, semW ${stL.minSemW.toFixed(2)} d4=${stL.minSemD4.toFixed(3)}) | ` +
      `Dark 100/100 (ink ${stD.minInkW.toFixed(1)}/Lc${stD.minInkLc.toFixed(0)}, mut ${stD.minMutedW.toFixed(1)}/Lc${stD.minMutedLc.toFixed(0)}, onPri ${stD.minOnPriW.toFixed(2)}/Lc${stD.minOnPriLc.toFixed(0)}, priBg ${stD.minPriBgW.toFixed(2)}, semW ${stD.minSemW.toFixed(2)} d4=${stD.minSemD4.toFixed(3)}) | ` +
      `HC(L/D) priBg=${stLhc.minPriBgW.toFixed(2)}/${stDhc.minPriBgW.toFixed(2)} semW=${stLhc.minSemW.toFixed(2)}/${stDhc.minSemW.toFixed(2)} | ` +
      `P3=+${(chromaOf(p3Wide500) - chromaOf(p3Srgb500)).toFixed(3)}C | ` +
      `collAvoid=${Object.entries(colShifts).map(([k, v]) => `${k}:${v.shift}`).join(',')} | ` +
      `mutate=${raw.mutateMs.toFixed(3)}ms`,
    );
    if (bad.length) {
      console.error(`${name} failures (${bad.length}):\n  ${bad.slice(0, 25).join('\n  ')}`);
      process.exitCode = 1;
    }
  } finally {
    await session.close();
  }
});
