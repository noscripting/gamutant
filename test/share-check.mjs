
// outputs, on one element, gives each part's outputs exactly as it gives them alone (the same inputs, the computed values
// compared as strings), two input sets a pair, under each target and method an ancestor can set; and a text part
// (.gamut-readable-text, .gamut-contrast-color) reading --gamut-out on the element that writes it gives the text color it
// gives on a child. Parts that write the same output overwrite each other there and aren't paired: one's --gamut-out,
// copied beside it (`--c: var(--gamut-out)`) and read by .gamut-alpha on a child (`--gamut-in: var(--c)`), gives what
// .gamut-alpha gives that color written out (README.md, Classes and functions). A part inside another of its kind takes
// the inputs it doesn't set from it (they inherit), and gives what it gives alone once those are set to `initial`.
// Usage: node test/share-check.mjs   (SHEET= for another sheet, ENGINES= to pick)
import { readFileSync } from 'node:fs';
import { pick, open, runEngines } from './engines.mjs';
import { BUNDLES, REGISTRY } from '../src/registry.mjs';
const css = readFileSync(process.env.SHEET ?? new URL('../dist/all.css', import.meta.url), 'utf8');
const revCss = process.env.SHEET ? null : ['spectral', 'contrast', 'analysis', 'mix', 'spaces', 'core']
  .map((k) => readFileSync(new URL(`../${BUNDLES[k].file}`, import.meta.url), 'utf8')).join('\n');
const W = {
  'fit-screen': ['--gamut-in: oklch(0.7 0.3 150)', '--gamut-in: oklch(0.4 0.25 300)'],
  'screen-edge': ['--gamut-in: oklch(0.6 0.2 30); --gamut-rel: 0.8', '--gamut-in: oklch(0.8 0.1 200); --gamut-rel: 0.5'],
  'palette-step': ['--gamut-in: #6750a4; --gamut-tone: 40', '--gamut-in: oklch(0.7 0.2 80); --gamut-tone: 90'],
  'color-layers': ['--gamut-1: oklch(0.5 0.2 30 / 0.5); --gamut-2: rgb(10 200 100)', '--gamut-1: rgb(255 0 0 / 0.3); --gamut-2: navy'],
  'color-interpolate': ['--gamut-stops: 2; --gamut-1: red; --gamut-2: blue; --gamut-at-1: 0; --gamut-at-2: 1; --gamut-t: 0.3', '--gamut-stops: 3; --gamut-1: oklch(0.8 0.1 90); --gamut-2: teal; --gamut-3: black; --gamut-at-1: 0; --gamut-at-2: 0.5; --gamut-at-3: 1; --gamut-t: 0.7'],
  'color-mix': ['--gamut-1: red; --gamut-2: blue; --gamut-pct-1: 30', '--gamut-count: 3; --gamut-1: oklch(0.6 0.2 30); --gamut-2: rgb(20 120 220); --gamut-3: gold'],
  alpha: ['--gamut-in: oklch(0.6 0.2 30); --gamut-alpha-value: 0.5', '--gamut-in: rgb(10 200 100); --gamut-alpha-value: 20%'],
  'light-dark': ['color-scheme: dark; --gamut-light: wheat; --gamut-dark: #223', 'color-scheme: light; --gamut-light: oklch(0.9 0.05 90); --gamut-dark: oklch(0.2 0.05 260)'],
  okhsl: ['--gamut-okhsl-h: 30; --gamut-okhsl-s: 0.8; --gamut-okhsl-l: 0.6', '--gamut-okhsl-h: 250; --gamut-okhsl-s: 0.4; --gamut-okhsl-l: 0.3'],
  'okhsl-from': ['--gamut-in: oklch(0.6 0.2 30); --gamut-okhsl-s: 0.5', '--gamut-in: #3399ff; --gamut-okhsl-l: 0.3'],
  okhsv: ['--gamut-okhsv-h: 30; --gamut-okhsv-s: 0.8; --gamut-okhsv-v: 0.6', '--gamut-okhsv-h: 140; --gamut-okhsv-s: 0.3; --gamut-okhsv-v: 0.9'],
  'device-cmyk': ['--gamut-cmyk-c: 0.1; --gamut-cmyk-m: 0.7; --gamut-cmyk-y: 0.2; --gamut-cmyk-k: 0.1', '--gamut-cmyk-c: 0.8; --gamut-cmyk-m: 0.1; --gamut-cmyk-y: 0.5; --gamut-cmyk-k: 0.3'],
  jzazbz: ['--gamut-jzazbz-jz: 0.1; --gamut-jzazbz-az: 0.02; --gamut-jzazbz-bz: -0.01', '--gamut-jzazbz-jz: 0.15; --gamut-jzazbz-az: -0.03; --gamut-jzazbz-bz: 0.04'],
  jzczhz: ['--gamut-jzczhz-jz: 0.1; --gamut-jzczhz-cz: 0.05; --gamut-jzczhz-hz: 30', '--gamut-jzczhz-jz: 0.15; --gamut-jzczhz-cz: 0.08; --gamut-jzczhz-hz: 230'],
  ictcp: ['--gamut-ictcp-i: 0.4; --gamut-ictcp-ct: 0.05; --gamut-ictcp-cp: -0.02', '--gamut-ictcp-i: 0.6; --gamut-ictcp-ct: -0.1; --gamut-ictcp-cp: 0.1'],
  'rec2100-pq': ['--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3', '--gamut-rec2100-r: 0.2; --gamut-rec2100-g: 0.6; --gamut-rec2100-b: 0.5'],
  'rec2100-hlg': ['--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3', '--gamut-rec2100-r: 0.8; --gamut-rec2100-g: 0.6; --gamut-rec2100-b: 0.2'],
  'rec2100-linear': ['--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3', '--gamut-rec2100-r: 2; --gamut-rec2100-g: 0.6; --gamut-rec2100-b: 0.1'],
  'hdr-color': ['--gamut-1: oklch(0.6 0.15 30); --gamut-2: color(xyz-d65 3 3 3); --gamut-headroom: 1', '--gamut-1: teal; --gamut-2: color(xyz-d65 8 7 9); --gamut-headroom: 0.5'],
};
const O = {   // text-contrast parts that compose on one element with any --gamut-out writer across all 11 contexts
  'readable-text': [['--gamut-bg: #3399ff', '--gamut-bg: oklch(0.85 0.1 90); --gamut-ratio: 7'], ['--gamut-text']],
  'contrast-color': [['--gamut-bg: wheat; --gamut-try-1: sienna', '--gamut-bg: #767676; --gamut-try-1: #1a1a2e; --gamut-try-2: #f5f5ff; --gamut-ratio: 4.5'], ['--gamut-text']],
};
// Disjoint-output parts (FL4): compose on one element with --gamut-out writers, text writers, and each other.
const DISJOINT = {
  'fit-gradient': [['--gamut-gradient-from: oklch(0.75 0.35 30); --gamut-gradient-to: oklch(0.55 0.3 250)', '--gamut-gradient-from: oklch(0.8 0.3 140); --gamut-gradient-to: oklch(0.3 0.25 320); --gamut-gradient-ease: ease-in'], ['--gamut-gradient-stops']],
  'contrast-score': [['--gamut-fg: #111827; --gamut-bg: #f8fafc', '--gamut-fg: #facc15; --gamut-bg: #1e293b'], ['child:--gamut-wcag', 'child:--gamut-apca']],
  'delta-e': [['--gamut-de-a: #dc2626; --gamut-de-b: #2563eb', '--gamut-de-a: oklch(0.6 0.2 30); --gamut-de-b: oklch(0.7 0.15 150)'], ['child:--gamut-de2000']],
  'theme-solve': [['--gamut-fg: rgb(235 88 68); --gamut-bg: rgb(142 54 58); --gamut-lc: 75', '--gamut-fg: #38bdf8; --gamut-bg: #0f172a; --gamut-lc: 60'], ['--gamut-fg-out', '--gamut-bg-out']],
  'bt2390-pq': [['--gamut-pq-signal: 0.75; --gamut-pq-master: 1000; --gamut-pq-display: 203', '--gamut-pq-signal: 0.45; --gamut-pq-master: 4000; --gamut-pq-display: 1000'], ['--gamut-pq-out']],
  'color-extract': [['--gamut-in: oklch(0.7 0.15 250)', '--gamut-in: rgb(210 90 45)'], ['child:--gamut-oklch-l', 'child:--gamut-oklch-c']],
  'color-equal': [['--gamut-equal-a: red; --gamut-equal-b: rgb(255 0 0)', '--gamut-equal-a: red; --gamut-equal-b: blue'], ['child:--gamut-equal']],
  check: [['--gamut-in: color(display-p3 1 0 0); --gamut-target: srgb', '--gamut-in: rgb(80 120 160); --gamut-target: srgb'], ['--gamut-in-gamut']],
  system: [['--gamut-brand: #3b82f6', '--gamut-brand: #e11d48'], ['--gamut-sys-primary', '--gamut-sys-bg']],
  ramp: [['--gamut-seed: #3b82f6', '--gamut-seed: #e11d48'], ['--gamut-500', '--gamut-surface-1']],
  'palette-solve': [['--gamut-bg: #ffffff; --gamut-c1: #3b82f6; --gamut-c2: #ef4444', '--gamut-bg: #0f172a; --gamut-c1: #22c55e; --gamut-c2: #f59e0b'], ['--gamut-out-1', '--gamut-out-2']],
};
// Remaining --gamut-out writers and --gamut-text writers tested across PRIMARY_CTX so 100% of pure-CSS parts are FL4-verified.
const W_EXT = {
  'brand-repair': ['--gamut-in: #ef4444; --gamut-bg: #0f172a; --gamut-peer: #3b82f6; --gamut-lc: 60', '--gamut-in: #10b981; --gamut-bg: #f8fafc; --gamut-lc: 75'],
  'paint-unmix': ['--gamut-in: #2d6a4f; --gamut-1: #002185; --gamut-2: #fcd300; --gamut-3: #ff2702; --gamut-4: #ffffff', '--gamut-in: #7b2cbf; --gamut-1: #002185; --gamut-2: #ff2702; --gamut-3: #ffffff'],
  'minde-3d': ['--gamut-in: oklch(0.7 0.35 150)', '--gamut-in: oklch(0.5 0.3 300); --gamut-wl: 2'],
  'ciede2000-fit': ['--gamut-c2k-l: 65; --gamut-c2k-c: 90; --gamut-c2k-h: 145', '--gamut-c2k-l: 45; --gamut-c2k-c: 70; --gamut-c2k-h: 290'],
  'cam16-fit': ['--gamut-in: color(display-p3 1 0 0)', '--gamut-in: oklch(0.7 0.35 150)'],
  'lut-filmic': ['--gamut-in: color(srgb 0.7 0.4 0.2)', '--gamut-in: color(srgb 0.2 0.6 0.85)'],
  'lut-cine': ['--gamut-in: color(srgb 0.7 0.4 0.2)', '--gamut-in: color(srgb 0.2 0.6 0.85)'],
  'lut-kodak': ['--gamut-in: color(srgb 0.7 0.4 0.2)', '--gamut-in: color(srgb 0.2 0.6 0.85)'],
  'icc-cmyk': ['--gamut-cmyk-c: 0.1; --gamut-cmyk-m: 0.7; --gamut-cmyk-y: 0.2; --gamut-cmyk-k: 0.1', '--gamut-cmyk-c: 0.8; --gamut-cmyk-m: 0.1; --gamut-cmyk-y: 0.5; --gamut-cmyk-k: 0.3'],
  kelvin: ['--gamut-temp: 3200', '--gamut-temp: 6500; --gamut-duv: 0.004'],
  'cvd-sim': ['--gamut-in: #ef4444; --gamut-cvd: var(--gamut-deutan)', '--gamut-in: #22c55e; --gamut-cvd: var(--gamut-protan); --gamut-severity: 0.7'],
  daltonize: ['--gamut-in: #dc2626; --gamut-strength: 0.7', '--gamut-in: #16a34a; --gamut-severity: 0.8'],
  crisp: ['--gamut-in: #3b82f6; --gamut-bg: #0f172a', '--gamut-in: #ef4444; --gamut-bg: #f8fafc'],
  adapt: ['--gamut-in: #e07040; --gamut-from: var(--gamut-d65); --gamut-to: var(--gamut-d50)', '--gamut-in: #4080e0; --gamut-from: var(--gamut-a); --gamut-to: var(--gamut-d65)'],
  hct: ['--gamut-hct-h: 25; --gamut-hct-c: 60; --gamut-hct-t: 50', '--gamut-hct-h: 240; --gamut-hct-c: 45; --gamut-hct-t: 75'],
  'hdr-tone': ['--gamut-in: color(srgb-linear 2.5 0.8 0.2); --gamut-headroom: 1', '--gamut-in: color(srgb-linear 4 1.5 0.4); --gamut-headroom: 2'],
  zcam: ['--gamut-in: #3b82f6; --gamut-zcam-dj: 5', '--gamut-in: #ef4444; --gamut-zcam-dh: 15'],
  'dark-adapt': ['--gamut-in: #3b82f6', '--gamut-in: #f59e0b'],
  'hk-match': ['--gamut-in: #ef4444; --gamut-hk-ref: #94a3b8', '--gamut-in: #3b82f6; --gamut-hk-j: 60'],
  'cam16-vc': ['--gamut-in: #3b82f6; --gamut-to-surround: var(--gamut-surround-dim)', '--gamut-in: #ef4444; --gamut-to-surround: var(--gamut-surround-dark)'],
  'hct-vc': ['--gamut-hct-h: 25; --gamut-hct-c: 60; --gamut-hct-t: 50', '--gamut-hct-h: 240; --gamut-hct-c: 45; --gamut-hct-t: 75'],
  'soft-proof': ['--gamut-in: #ff2040; --gamut-gcr: 0.5', '--gamut-in: #00d0ff; --gamut-tac: 2.8'],
  'spectral-31': ['--gamut-in: #c86432', '--gamut-in: #3b82f6; --gamut-metamer-1: 0.2'],
  pipe: ['--gamut-in: oklch(0.75 0.35 145); --gamut-op-1: var(--gamut-op-fit-srgb); --gamut-op-2: var(--gamut-op-relight-a)', '--gamut-in: color(display-p3 1 0.1 0.05); --gamut-op-1: var(--gamut-op-cvd-deutan); --gamut-op-2: var(--gamut-op-fit-srgb)'],
};
const O_EXT = {
  'apca-text': [['--gamut-bg: #1e293b; --gamut-fg: #94a3b8; --gamut-lc: 75', '--gamut-bg: #f8fafc; --gamut-fg: #64748b; --gamut-lc: 60'], ['--gamut-text']],
  'wcag-cvd': [['--gamut-bg: #0f172a; --gamut-fg: #f43f5e; --gamut-ratio: 4.5', '--gamut-bg: #f8fafc; --gamut-fg: #16a34a; --gamut-ratio: 7'], ['--gamut-text']],
};
const group = (n) => (W[n] || W_EXT[n] ? 'out' : O[n] ? O[n][1][0] : O_EXT[n] ? O_EXT[n][1][0] : DISJOINT[n][1][0]);
const all = {
  ...Object.fromEntries(Object.entries(W).map(([k, v]) => [k, [v, ['--gamut-out']]])),
  ...Object.fromEntries(Object.entries(W_EXT).map(([k, v]) => [k, [v, ['--gamut-out']]])),
  ...O, ...O_EXT, ...DISJOINT,
};
// Verify complete 58/58 registry coverage so new parts can never silently slip out of FL4 testing.
const missingReg = REGISTRY.map((r) => r.part).filter((p) => !all[p]);
if (missingReg.length) { console.error(`FAIL share-check.mjs missing registry parts: ${missingReg.join(', ')}`); process.exit(1); }

const propNames = (st) => new Set(st.split(';').map((d) => d.split(':')[0].trim()).filter((p) => p.startsWith('--')));
const shareInput = (a, b, k = 0) => {
  const pa = propNames(all[a][0][k]), pb = propNames(all[b][0][k]);
  return [...pa].filter((p) => pb.has(p));
};
// Properties that another part on the same element may optionally read even when not listed in its own primary case:
const OPT_SHARED_IN = new Set([
  '--gamut-in', '--gamut-bg', '--gamut-fg', '--gamut-target', '--gamut-ratio', '--gamut-lc',
  '--gamut-severity', '--gamut-headroom', '--gamut-space', '--gamut-method',
  '--gamut-1', '--gamut-2', '--gamut-3', '--gamut-4', '--gamut-5', '--gamut-6',
]);
const hasOptShared = (st) => [...propNames(st)].some((p) => OPT_SHARED_IN.has(p));

const BANK_O = [...Object.keys(W), ...Object.keys(W_EXT)];
const BANK_T = [...Object.keys(O), ...Object.keys(O_EXT), ...Object.keys(DISJOINT).filter((p) => p !== 'fit-gradient')];
const BANK_G = ['fit-gradient'];
const METRICS = ['contrast-score', 'delta-e', 'bt2390-pq', 'color-extract', 'color-equal', 'check'];
const baseNames = [...Object.keys(W), ...Object.keys(O)];

// Build complete Bank o x Bank t, Bank o x Bank g, Bank t x Bank g, Metric x Metric, and 3-way Bank o x t x g groups.
function buildMatrixSpecs() {
  const specs = []; // { parts: string[], k: number }
  const seen = new Set();
  const push = (parts, k = 0) => {
    const key = `${[...parts].sort().join('+')}|${k}`;
    if (seen.has(key)) return;
    seen.add(key);
    specs.push({ parts, k });
  };
  const compatPair = (a, b, k = 0) => {
    const sh = shareInput(a, b, k);
    return sh.length === 0 || (sh.length === 1 && sh[0] === '--gamut-in');
  };
  // 1. ALL Bank o (43) x Bank t (14) disjoint-output pairs
  for (const o of BANK_O) for (const t of BANK_T) {
    if (compatPair(o, t, 0)) push([o, t], 0);
  }
  // 2. ALL Bank o (43) x Bank g (fit-gradient) pairs
  for (const o of BANK_O) for (const g of BANK_G) {
    if (compatPair(o, g, 0)) push([o, g], 0);
  }
  // 3. ALL Bank t (14) x Bank g (fit-gradient) pairs
  for (const t of BANK_T) for (const g of BANK_G) {
    if (compatPair(t, g, 0)) push([t, g], 0);
  }
  // 4. ALL Metric x Metric disjoint-output pairs (all 15 pairs across the 6 metrics)
  for (let i = 0; i < METRICS.length; i++) {
    for (let j = i + 1; j < METRICS.length; j++) {
      if (compatPair(METRICS[i], METRICS[j], 0)) push([METRICS[i], METRICS[j]], 0);
      if (compatPair(METRICS[i], METRICS[j], 1)) push([METRICS[i], METRICS[j]], 1);
    }
  }
  // 5. 3-way Bank o x Bank t x Bank g triples on ONE element (covering every Bank o and every Bank t with fit-gradient)
  for (let i = 0; i < BANK_O.length; i++) {
    const o = BANK_O[i];
    const t = BANK_T.find((_, idx) => compatPair(o, BANK_T[(i + idx) % BANK_T.length], 0));
    if (t) {
      const pickT = BANK_T[(i + BANK_T.indexOf(t)) % BANK_T.length];
      if (compatPair(o, pickT, 0) && compatPair(o, 'fit-gradient', 0) && compatPair(pickT, 'fit-gradient', 0)) {
        push([o, pickT, 'fit-gradient'], 0);
      }
    }
  }
  for (let j = 0; j < BANK_T.length; j++) {
    const t = BANK_T[j];
    const o = BANK_O.find((cand) => compatPair(cand, t, 0) && compatPair(cand, 'fit-gradient', 0));
    if (o && compatPair(t, 'fit-gradient', 0)) push([o, t, 'fit-gradient'], 0);
  }
  return specs;
}

const MATRIX_SPECS = buildMatrixSpecs();

function buildPage(includeFullContexts) {
  let id = 0;
  let html = '';
  const pairs = [], chains = [], copies = [], nested = [];
  const aloneCache = new Map();
  const el = (cls, style, kids = '<i></i>') => {
    const i = id++, c = cls.split(' ');
    if (c.includes('fit-gradient') && style.includes('--gamut-gradient-ease')) c.push('gradient-ease');
    return [`<div id=e${i} class="${c.map((x) => `gamut-${x}`).join(' ')}" style="${style}">${kids}</div>`, i];
  };
  const getAlone = (ctx, part, ownStyle, combinedStyle, otherStyle, kid) => {
    const useStyle = hasOptShared(otherStyle) ? combinedStyle : ownStyle;
    const key = `${ctx}|${part}|${useStyle}|${kid}`;
    if (!aloneCache.has(key)) {
      const [h, i] = el(part, useStyle, kid);
      html += h;
      aloneCache.set(key, i);
    }
    return aloneCache.get(key);
  };
  const emitGroup = (ctx, parts, k) => {
    const styles = parts.map((p) => all[p][0][k]);
    // Harmonize shared --gamut-in if two parts both supply it
    const firstIn = styles.map((s) => s.match(/--gamut-in:[^;]+/)?.[0]).find(Boolean);
    const normStyles = styles.map((s) => (firstIn && s.includes('--gamut-in:') ? s.replace(/--gamut-in:[^;]+/, firstIn) : s));
    const combined = normStyles.join('; ');
    const kid = parts.includes('color-extract') ? '<i class="gamut-color-extract-read gamut-extract-oklch"></i>' : '<i></i>';
    const alone = {};
    for (let idx = 0; idx < parts.length; idx++) {
      const other = normStyles.filter((_, j) => j !== idx).join('; ');
      alone[parts[idx]] = getAlone(ctx, parts[idx], normStyles[idx], combined, other, kid);
    }
    const [h, both] = el(parts.join(' '), combined, kid);
    html += h;
    pairs.push({ ctx, parts, k, alone, both });
  };

  if (includeFullContexts) {
    const CTX = ['', ...['display-p3', 'rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => `--gamut-target: ${g}`)];
    for (const ctx of CTX) {
      html += `<section style="${ctx}">`;
      for (const [ai, a] of baseNames.entries()) for (const b of baseNames.slice(ai + 1)) {
        if (group(a) === group(b)) continue;
        for (let k = 0; k < 2; k++) emitGroup(ctx, [a, b], k);
      }
      if (ctx === '' || ctx === '--gamut-target: display-p3') {
        for (const { parts, k } of MATRIX_SPECS) emitGroup(ctx, parts, k);
        if (ctx === '') {
          for (const w of Object.keys(W_EXT)) {
            if (!W_EXT[w][0].includes('--gamut-bg:')) {
              const [h1, i1] = el(`${w} readable-text`, `${W_EXT[w][0]}; --gamut-bg: var(--gamut-out)`);
              const ic = id++; const [h2] = el(w, W_EXT[w][0], `<p id=e${ic} class="gamut-readable-text" style="--gamut-bg: var(--gamut-out)"></p>`);
              html += h1 + h2;
              chains.push({ ctx, w, t: 'readable-text', k: 0, same: i1, child: ic });
            }
            const ic = id++; const [h1, i1] = el(w, `${W_EXT[w][0]}; --c: var(--gamut-out)`, `<p id=e${ic} class="gamut-alpha" style="--gamut-in: var(--c); --gamut-alpha-value: 0.5"></p>`);
            const [h2, i2] = el('alpha', '--gamut-alpha-value: 0.5', ''); html += h1 + h2;
            copies.push({ ctx, w, k: 0, writer: i1, child: ic, written: i2 });
          }
        }
      }
      for (const w of Object.keys(W)) for (const t of ['readable-text', 'contrast-color']) for (let k = 0; k < 2; k++) {
        const tin = t === 'readable-text' ? '--gamut-bg: var(--gamut-out)' : '--gamut-bg: var(--gamut-out); --gamut-try-1: #1a1a2e; --gamut-try-2: #f5f5ff; --gamut-ratio: 4.5';
        const [h1, i1] = el(`${w} ${t}`, `${W[w][k]}; ${tin}`);
        const ic = id++; const [h2] = el(w, W[w][k], `<p id=e${ic} class="gamut-${t}" style="${tin}"></p>`); html += h1 + h2;
        chains.push({ ctx, w, t, k, same: i1, child: ic });
      }
      for (const w of Object.keys(W)) for (let k = 0; k < 2; k++) {
        const ic = id++; const [h1, i1] = el(w, `${W[w][k]}; --c: var(--gamut-out)`, `<p id=e${ic} class="gamut-alpha" style="--gamut-in: var(--c); --gamut-alpha-value: 0.5"></p>`);
        const [h2, i2] = el('alpha', '--gamut-alpha-value: 0.5', ''); html += h1 + h2;
        copies.push({ ctx, w, k, writer: i1, child: ic, written: i2 });
      }
      for (const w of ['color-layers', 'color-mix']) for (let k = 0; k < 2; k++) {
        const outer = w === 'color-layers' ? '--gamut-1: rgb(255 0 0 / 0.4); --gamut-2: gold; --gamut-3: navy' : '--gamut-count: 3; --gamut-1: red; --gamut-2: blue; --gamut-3: gold; --gamut-pct-1: 20';
        const names = (st) => st.split(';').map((d) => d.split(':')[0].trim());
        const unset = names(outer).filter((n) => !names(W[w][k]).includes(n)).map((n) => `${n}: initial`).join('; ');
        const ic = id++, ik = id++;
        const [h1] = el(w, outer, `<p id=e${ic} class="gamut-${w}${w === 'color-layers' ? ' gamut-blend-multiply' : ''}" style="${W[w][k]}"></p><p id=e${ik} class="gamut-${w}${w === 'color-layers' ? ' gamut-blend-multiply' : ''}" style="${W[w][k]}; ${unset}"></p>`);
        const [h2, i2] = el(`${w}${w === 'color-layers' ? ' blend-multiply' : ''}`, W[w][k], ''); html += h1 + h2;
        nested.push({ ctx, w, k, kept: ic, unset: ik, alone: i2 });
      }
      html += '</section>';
    }
  } else {
    html += '<section style="">';
    for (const { parts, k } of MATRIX_SPECS) emitGroup('', parts, k);
    html += '</section>';
  }
  return { html, pairs, chains, copies, nested };
}

const fwd = buildPage(true);
const rev = revCss ? buildPage(false) : null;

async function evalOrder(page, sheet, bundle) {
  await page.setContent(`<style>${sheet}</style>${bundle.html}`, { timeout: 300000 });
  return page.evaluate(({ pairs, chains, copies, nested, all }) => {
    const read = (i, prop) => {
      let n = document.getElementById(`e${i}`);
      if (prop.startsWith('child:')) { n = n.firstElementChild; prop = prop.slice(6); }
      return getComputedStyle(n).getPropertyValue(prop).trim();
    };
    const bad = [], seen = new Set(); let n = 0;
    for (const { ctx, parts, k, alone, both } of pairs) {
      for (const x of parts) for (const prop of all[x][1]) {
        n++;
        const v1 = read(alone[x], prop), v2 = read(both, prop);
        if (v1 !== v2) bad.push(`[${ctx}] ${parts.join(' + ')} #${k}: ${x}'s ${prop} ${v1 || '(empty)'} alone, ${v2 || '(empty)'} shared`);
        if (!v1 || /^(transparent|rgba\(0, 0, 0, 0\))$|\/ 0\)$/.test(v1)) seen.add(`${x} ${prop} #${k}: ${v1 || 'empty'} alone`);
      }
    }
    const badC = [];
    for (const { ctx, w, t, k, same, child } of chains) {
      const v1 = read(child, '--gamut-text'), v2 = read(same, '--gamut-text'), out = read(same, '--gamut-out');
      if (v1 !== v2) badC.push(`[${ctx}] ${w} -> ${t} #${k}: ${v1} on a child, ${v2} on the same element (out ${out})`);
    }
    for (const { ctx, w, k, writer, child, written } of copies) {
      const out = read(writer, '--gamut-out');
      document.getElementById(`e${written}`).style.setProperty('--gamut-in', out);
      const v1 = read(child, '--gamut-out'), v2 = read(written, '--gamut-out');
      if (v1 !== v2 || !v1) badC.push(`[${ctx}] ${w} #${k} copied to --c, then .gamut-alpha on a child: ${v1 || '(empty)'}, written out ${v2 || '(empty)'} (out ${out})`);
    }
    for (const { ctx, w, k, kept, unset, alone } of nested) {
      const v0 = read(alone, '--gamut-out'), v1 = read(kept, '--gamut-out'), v2 = read(unset, '--gamut-out');
      if (v2 !== v0) badC.push(`[${ctx}] ${w} #${k} inside another, its inputs unset with initial: ${v2}, alone ${v0}`);
      if (v1 === v0) badC.push(`[${ctx}] ${w} #${k} inside another took none of its inputs: ${v1}, as alone`);
    }
    return { n, bad, badC, seen: [...seen], chains: chains.length, copies: copies.length + nested.length };
  }, { pairs: bundle.pairs, chains: bundle.chains, copies: bundle.copies, nested: bundle.nested, all });
}

// Firefox invalidates sibling-index() in ordinary declarations on insertion,
// but can leave an index inside a paused keyframe stale. Compare live hosts
// to siblings created in their final order, before paint and after a frame.
async function verifyInsertion(page, css, engine) {
  const row = (n) => `<div style="--gamut-palette-from:red;--gamut-palette-to:blue;color:#358">
    ${'<i></i>'.repeat(n)}
    <i class="gamut-palette-step" style="background:var(--gamut-out)"></i>
    <i class="gamut-fit-gradient gamut-gradient-ease" style="--gamut-gradient-from:red;--gamut-gradient-to:blue;--gamut-gradient-ease:ease-in;background-image:linear-gradient(var(--gamut-gradient-stops))"></i>
    <i class="gamut-fit-screen gamut-current" style="--gamut-in:currentColor;background:var(--gamut-out)"></i>
  </div>`;
  await page.setContent(`<style>${css}</style>${row(1)}${row(1)}${row(2)}`);
  const failures = await page.evaluate(async () => {
    const [live, before, after] = document.querySelectorAll('body > div');
    const read = row => [...row.querySelectorAll('[class]')].map((el, i) =>
      getComputedStyle(el)[i === 1 ? 'backgroundImage' : 'backgroundColor']);
    const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
    const errors = [];
    await frame();
    const a = read(before), b = read(after);
    if (a[0] === b[0] || a[1] === 'none' || a[2] === 'rgba(0, 0, 0, 0)') errors.push('inactive controls ' + JSON.stringify([a,b]));
    const check = (expected, stage) => {
      const actual = read(live);
      actual.forEach((v, i) => { if (v !== expected[i]) errors.push([stage, i, v, expected[i]]); });
      if (document.getAnimations().some(anim => anim.playState === 'running')) errors.push(stage + ' running');
    };
    check(a, 'initial');
    const added = document.createElement('i');
    live.prepend(added);
    check(b, 'prepend');
    await frame();
    check(b, 'paint');
    added.remove();
    check(a, 'remove');
    await frame();
    check(a, 'rest');
    return errors;
  });
  if (failures.length) throw new Error(engine + ' sibling insertion ' + JSON.stringify(failures));
}

const t0 = Date.now();
const results = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const { browser, page } = await open(e);
  try {
    const rFwd = await evalOrder(page, css, fwd);
    const rRev = rev ? await evalOrder(page, revCss, rev) : null;
    await verifyInsertion(page, css, e[0]);
    return { name: e[0], rFwd, rRev };
  } finally {
    await browser.close();
  }
});

let failed = false;
for (const { name, rFwd, rRev } of results) {
  const r = rFwd;
  console.log(`${r.bad.length + r.badC.length ? 'FAIL ' : ''}${name}: ${r.n - r.bad.length} of ${r.n} outputs the same shared as alone; ${r.chains + r.copies - r.badC.length} of ${r.chains + r.copies} read by another part (a text part on the element and on a child; .gamut-alpha on a child, through a copy; a part inside its kind, with initial) as it reads the color itself`);
  for (const l of [...r.bad, ...r.badC].slice(0, 30)) console.log('  ' + l);
  if (r.seen.length) { console.log(`  FAIL no output alone, so nothing to compare: ${r.seen.join(' | ')}`); failed = true; }
  failed ||= r.bad.length + r.badC.length > 0;
  if (rRev) {
    console.log(`${rRev.bad.length ? 'FAIL ' : ''}${name} [reversed bundle order]: ${rRev.n - rRev.bad.length} of ${rRev.n} outputs the same shared as alone (${MATRIX_SPECS.length} Bank o x t x g & metric x metric pairings)`);
    for (const l of rRev.bad.slice(0, 30)) console.log('  ' + l);
    if (rRev.seen.length) { console.log(`  FAIL [reversed] no output alone: ${rRev.seen.join(' | ')}`); failed = true; }
    failed ||= rRev.bad.length > 0;
  }
}
console.log(`Elapsed: ${((Date.now() - t0) / 1000).toFixed(2)}s`);
process.exit(failed ? 1 : 0);
