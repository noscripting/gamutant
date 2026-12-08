
// outputs, on one element, gives each part's outputs exactly as it gives them alone (the same inputs, the computed values
// compared as strings), two input sets a pair, under each target and method an ancestor can set; and a text part
// (.gamut-readable-text, .gamut-contrast-color) reading --gamut-out on the element that writes it gives the text color it
// gives on a child. Parts that write the same output overwrite each other there and aren't paired: one's --gamut-out,
// copied beside it (`--c: var(--gamut-out)`) and read by .gamut-alpha on a child (`--gamut-in: var(--c)`), gives what
// .gamut-alpha gives that color written out (README.md, Classes and functions). A part inside another of its kind takes
// the inputs it doesn't set from it (they inherit), and gives what it gives alone once those are set to `initial`.
// Usage: node test/share-check.mjs   (SHEET= for another sheet, ENGINES= to pick)
import { readFileSync } from 'node:fs';
import { pick, open } from './engines.mjs';
import { REGISTRY } from '../src/registry.mjs';
const css = readFileSync(process.env.SHEET ?? new URL('../dist/all.css', import.meta.url), 'utf8');
const W = {
  'fit-screen': ['--gamut-in: oklch(0.7 0.3 150)', '--gamut-in: oklch(0.4 0.25 300)'],
  'screen-edge': ['--gamut-in: oklch(0.6 0.2 30); --gamut-rel: 0.8', '--gamut-in: oklch(0.8 0.1 200); --gamut-rel: 0.5'],
  'palette-step': ['--gamut-in: #6750a4; --gamut-tone: 40', '--gamut-in: oklch(0.7 0.2 80); --gamut-tone: 90'],
  'color-layers': ['--gamut-layer-1: oklch(0.5 0.2 30 / 0.5); --gamut-layer-2: rgb(10 200 100)', '--gamut-layer-1: rgb(255 0 0 / 0.3); --gamut-layer-2: navy'],
  'color-interpolate': ['--gamut-stops: 2; --gamut-stop-1: red; --gamut-stop-2: blue; --gamut-at-1: 0; --gamut-at-2: 1; --gamut-t: 0.3', '--gamut-stops: 3; --gamut-stop-1: oklch(0.8 0.1 90); --gamut-stop-2: teal; --gamut-stop-3: black; --gamut-at-1: 0; --gamut-at-2: 0.5; --gamut-at-3: 1; --gamut-t: 0.7'],
  'color-mix': ['--gamut-mix-1: red; --gamut-mix-2: blue; --gamut-mix-pct-1: 30', '--gamut-mix-count: 3; --gamut-mix-1: oklch(0.6 0.2 30); --gamut-mix-2: rgb(20 120 220); --gamut-mix-3: gold'],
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
  'hdr-color': ['--gamut-hdr-1: oklch(0.6 0.15 30); --gamut-hdr-2: color(xyz-d65 3 3 3); --gamut-headroom: 1', '--gamut-hdr-1: teal; --gamut-hdr-2: color(xyz-d65 8 7 9); --gamut-headroom: 0.5'],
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
  'extract-24': [['--gamut-in: rgb(210 90 45)', '--gamut-in: rgb(30 140 220)'], ['child:--gamut-r', 'child:--gamut-g', 'child:--gamut-b']],
  'color-equal': [['--gamut-equal-a: red; --gamut-equal-b: rgb(255 0 0)', '--gamut-equal-a: red; --gamut-equal-b: blue'], ['child:--gamut-equal']],
  pipe: [['--gamut-pipe-in: oklch(0.75 0.35 145)', '--gamut-pipe-in: color(display-p3 1 0.1 0.05)'], ['--gamut-pipe-out']],
  'pipe-v2': [['--gamut-pipe-in: oklch(0.75 0.35 145); --gamut-op-1: var(--gamut-op-fit-srgb); --gamut-op-2: var(--gamut-op-relight-a)', '--gamut-pipe-in: color(display-p3 1 0.1 0.05); --gamut-op-1: var(--gamut-op-cvd-deutan); --gamut-op-2: var(--gamut-op-fit-srgb)'], ['--gamut-pipe-out']],
  check: [['--gamut-in: color(display-p3 1 0 0); --gamut-target: srgb', '--gamut-in: rgb(80 120 160); --gamut-target: srgb'], ['--gamut-in-gamut']],
  system: [['--gamut-brand: #3b82f6', '--gamut-brand: #e11d48'], ['--gamut-sys-primary', '--gamut-sys-bg']],
  ramp: [['--gamut-seed: #3b82f6', '--gamut-seed: #e11d48'], ['--gamut-500', '--gamut-surface-1']],
  'palette-solve': [['--gamut-bg: #ffffff; --gamut-c1: #3b82f6; --gamut-c2: #ef4444', '--gamut-bg: #0f172a; --gamut-c1: #22c55e; --gamut-c2: #f59e0b'], ['--gamut-out-1', '--gamut-out-2']],
};
// Remaining --gamut-out writers and --gamut-text writers tested across PRIMARY_CTX so 100% of pure-CSS parts are FL4-verified.
const W_EXT = {
  'brand-repair': ['--gamut-in: #ef4444; --gamut-bg: #0f172a; --gamut-peer: #3b82f6; --gamut-lc: 60', '--gamut-in: #10b981; --gamut-bg: #f8fafc; --gamut-lc: 75'],
  'paint-unmix': ['--gamut-in: #2d6a4f; --gamut-p1: #002185; --gamut-p2: #fcd300; --gamut-p3: #ff2702; --gamut-p4: #ffffff', '--gamut-in: #7b2cbf; --gamut-p1: #002185; --gamut-p2: #ff2702; --gamut-p3: #ffffff'],
  'minde-3d': ['--gamut-in: oklch(0.7 0.35 150)', '--gamut-in: oklch(0.5 0.3 300); --gamut-wl: 2'],
  'ciede2000-fit': ['--gamut-c2k-l: 65; --gamut-c2k-c: 90; --gamut-c2k-h: 145', '--gamut-c2k-l: 45; --gamut-c2k-c: 70; --gamut-c2k-h: 290'],
  'cam16-fit': ['--gamut-in: color(display-p3 1 0 0)', '--gamut-in: oklch(0.7 0.35 150)'],
  'lut-filmic': ['--gamut-lut-r: 0.7; --gamut-lut-g: 0.4; --gamut-lut-b: 0.2', '--gamut-lut-r: 0.2; --gamut-lut-g: 0.6; --gamut-lut-b: 0.85'],
  'lut-cine': ['--gamut-lut-r: 0.7; --gamut-lut-g: 0.4; --gamut-lut-b: 0.2', '--gamut-lut-r: 0.2; --gamut-lut-g: 0.6; --gamut-lut-b: 0.85'],
  'lut-kodak': ['--gamut-lut-r: 0.7; --gamut-lut-g: 0.4; --gamut-lut-b: 0.2', '--gamut-lut-r: 0.2; --gamut-lut-g: 0.6; --gamut-lut-b: 0.85'],
  'spectral-mix': ['--gamut-pigment-1: #002185; --gamut-pigment-2: #fcd300; --gamut-weight-1: 0.5; --gamut-weight-2: 0.5', '--gamut-pigment-1: #cc2936; --gamut-pigment-2: #ffffff; --gamut-weight-1: 0.3; --gamut-weight-2: 0.7'],
  'icc-cmyk': ['--gamut-cmyk-c: 0.1; --gamut-cmyk-m: 0.7; --gamut-cmyk-y: 0.2; --gamut-cmyk-k: 0.1', '--gamut-cmyk-c: 0.8; --gamut-cmyk-m: 0.1; --gamut-cmyk-y: 0.5; --gamut-cmyk-k: 0.3'],
  relight: ['--gamut-in: #c86432; --gamut-illuminant: a', '--gamut-in: #3b82f6; --gamut-illuminant: f11'],
  kelvin: ['--gamut-temp: 3200', '--gamut-temp: 6500; --gamut-duv: 0.004'],
  'cvd-sim': ['--gamut-in: #ef4444; --gamut-cvd: deutan', '--gamut-in: #22c55e; --gamut-cvd: protan; --gamut-severity: 0.7'],
  daltonize: ['--gamut-in: #dc2626; --gamut-strength: 0.7', '--gamut-in: #16a34a; --gamut-severity: 0.8'],
  crisp: ['--gamut-in: #3b82f6; --gamut-bg: #0f172a', '--gamut-in: #ef4444; --gamut-bg: #f8fafc'],
  adapt: ['--gamut-in: #e07040; --gamut-from: d65; --gamut-to: d50', '--gamut-in: #4080e0; --gamut-from: a; --gamut-to: d65'],
  hct: ['--gamut-hct-h: 25; --gamut-hct-c: 60; --gamut-hct-t: 50', '--gamut-hct-h: 240; --gamut-hct-c: 45; --gamut-hct-t: 75'],
  'target-fit': ['--gamut-in: oklch(0.75 0.35 145); --gamut-target: srgb', '--gamut-in: color(rec2020 0.9 0.2 0.1); --gamut-target: display-p3'],
  'hdr-tone': ['--gamut-in: color(srgb-linear 2.5 0.8 0.2); --gamut-headroom: 1', '--gamut-in: color(srgb-linear 4 1.5 0.4); --gamut-headroom: 2'],
  zcam: ['--gamut-in: #3b82f6; --gamut-zcam-dj: 5', '--gamut-in: #ef4444; --gamut-zcam-dh: 15'],
  surround: ['--gamut-in: #3b82f6; --gamut-to-surround: dark', '--gamut-in: #10b981; --gamut-to-surround: dim'],
  'dark-adapt': ['--gamut-in: #3b82f6', '--gamut-in: #f59e0b'],
  'hk-match': ['--gamut-in: #ef4444; --gamut-hk-ref: #94a3b8', '--gamut-in: #3b82f6; --gamut-hk-j: 60'],
  'cam16-vc': ['--gamut-in: #3b82f6; --gamut-to-surround: dim', '--gamut-in: #ef4444; --gamut-to-surround: dark'],
  'hct-vc': ['--gamut-hct-h: 25; --gamut-hct-c: 60; --gamut-hct-t: 50', '--gamut-hct-h: 240; --gamut-hct-c: 45; --gamut-hct-t: 75'],
  'soft-proof': ['--gamut-in: #ff2040; --gamut-gcr: 0.5', '--gamut-in: #00d0ff; --gamut-tac: 2.8'],
  'chroma-boost': ['--gamut-in: oklch(0.6 0.14 145); --gamut-boost: 1.35', '--gamut-in: oklch(0.55 0.12 260); --gamut-boost: 1.5'],
  'spectral-31': ['--gamut-in: #c86432', '--gamut-in: #3b82f6; --gamut-metamer-1: 0.2'],
};
const O_EXT = {
  'apca-text': [['--gamut-bg: #1e293b; --gamut-fg: #94a3b8; --gamut-lc: 75', '--gamut-bg: #f8fafc; --gamut-fg: #64748b; --gamut-lc: 60'], ['--gamut-text']],
  'wcag-cvd': [['--gamut-bg: #0f172a; --gamut-fg: #f43f5e; --gamut-ratio: 4.5', '--gamut-bg: #f8fafc; --gamut-fg: #16a34a; --gamut-ratio: 7'], ['--gamut-text']],
};
const group = (n) => (W[n] || W_EXT[n] ? 'out' : O[n] ? O[n][1][0] : O_EXT[n] ? O_EXT[n][1][0] : DISJOINT[n][1][0]);
const cases = [];   // {html, reads: [[sel, prop, againstSel, againstProp]]}
// an eased gradient takes .gradient-ease beside .fit-gradient (its animation is opt-in)
let id = 0; const el = (cls, style, kids = '<i></i>') => { const i = id++, c = cls.split(' ');
  if (c.includes('fit-gradient') && style.includes('--gamut-gradient-ease')) c.push('gradient-ease');
  if (c.includes('pipe')) c.push('s1-fit-srgb');
  return [`<div id=e${i} class="${c.map((x) => `gamut-${x}`).join(' ')}" style="${style}">${kids}</div>`, i]; };
const all = {
  ...Object.fromEntries(Object.entries(W).map(([k, v]) => [k, [v, ['--gamut-out']]])),
  ...Object.fromEntries(Object.entries(W_EXT).map(([k, v]) => [k, [v, ['--gamut-out']]])),
  ...O, ...O_EXT, ...DISJOINT,
};
// Verify complete 45/45 registry coverage so new parts can never silently slip out of FL4 testing.
const missingReg = REGISTRY.map((r) => r.part).filter((p) => !all[p]);
if (missingReg.length) { console.error(`FAIL share-check.mjs missing registry parts: ${missingReg.join(', ')}`); process.exit(1); }
const propNames = (st) => new Set(st.split(';').map((d) => d.split(':')[0].trim()).filter((p) => p.startsWith('--')));
const shareInput = (a, b) => {
  const pa = propNames(all[a][0][0]), pb = propNames(all[b][0][0]);
  return [...pa].filter((p) => pb.has(p));
};
const baseNames = [...Object.keys(W), ...Object.keys(O)];
const disjointNames = Object.keys(DISJOINT);
const primaryWriters = ['fit-screen', 'screen-edge', 'palette-step', 'readable-text', 'contrast-color'];
const PRIMARY_CTX = new Set(['', '--gamut-target: display-p3']);
let html = ''; const pairs = [], chains = [], copies = [], nested = [];
const CTX = ['', ...['display-p3', 'rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => `--gamut-target: ${g}`)];
for (const ctx of CTX) {
html += `<section style="${ctx}">`;
for (const [ai, a] of baseNames.entries()) for (const b of baseNames.slice(ai + 1)) { if (group(a) === group(b)) continue;
  for (let k = 0; k < 2; k++) { const style = `${all[a][0][k]}; ${all[b][0][k]}`;
    const [h1, i1] = el(a, style), [h2, i2] = el(b, style), [h3, i3] = el(`${a} ${b}`, style); html += h1 + h2 + h3;
    pairs.push({ ctx, a, b, k, alone: { [a]: i1, [b]: i2 }, both: i3 }); } }
if (PRIMARY_CTX.has(ctx)) {
  const djPairs = [];
  for (const a of primaryWriters) for (const b of disjointNames) if (!(b === 'ramp' && (a === 'readable-text' || a === 'contrast-color'))) djPairs.push([a, b]);
  for (let i = 0; i < disjointNames.length; i++) for (let j = i + 1; j < disjointNames.length; j++) if (group(disjointNames[i]) !== group(disjointNames[j])) djPairs.push([disjointNames[i], disjointNames[j]]);
  // Pair every extended --gamut-out writer with readable-text, contrast-color, fit-gradient, bt2390-pq, delta-e
  // and every extended --gamut-text writer (apca-text, wcag-cvd) with primary --gamut-out writers + disjoint parts.
  for (const w of Object.keys(W_EXT)) {
    for (const b of ['readable-text', 'contrast-color', 'fit-gradient', 'bt2390-pq', 'delta-e']) {
      if (shareInput(w, b).length === 0) djPairs.push([w, b]);
    }
  }
  for (const t of Object.keys(O_EXT)) {
    for (const a of ['fit-screen', 'screen-edge', 'palette-step', 'fit-gradient', 'bt2390-pq', 'delta-e', 'color-equal']) {
      if (shareInput(a, t).length === 0) djPairs.push([a, t]);
    }
  }
  for (const [a, b] of djPairs) {
    // Skip pairing two parts that both take --gamut-in with different input strings on one element.
    const inA = all[a][0][0].includes('--gamut-in:'), inB = all[b][0][0].includes('--gamut-in:');
    for (let k = 0; k < (inA && inB ? 1 : 2); k++) {
      const styleA = inA && inB ? all[a][0][0] : all[a][0][k];
      const styleB = inA && inB ? all[b][0][0].replace(/--gamut-in:[^;]+/, all[a][0][0].match(/--gamut-in:[^;]+/)[0]) : all[b][0][k];
      const style = `${styleA}; ${styleB}`;
      const kid = [a, b].includes('color-extract') ? '<i class="gamut-color-extract-read gamut-extract-oklch"></i>' : undefined;
      const [h1, i1] = el(a, style, kid), [h2, i2] = el(b, style, kid), [h3, i3] = el(`${a} ${b}`, style, kid); html += h1 + h2 + h3;
      pairs.push({ ctx, a, b, k, alone: { [a]: i1, [b]: i2 }, both: i3 });
    }
  }
  for (const w of Object.keys(W_EXT)) {
    // Skip brand-repair same-element --gamut-bg overwrite (brand-repair takes --gamut-bg itself); test via child copy.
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
// a text part reading a writer's --gamut-out: on the same element, and on a child
for (const w of Object.keys(W)) for (const t of ['readable-text', 'contrast-color']) for (let k = 0; k < 2; k++) {
  const tin = t === 'readable-text' ? '--gamut-bg: var(--gamut-out)' : '--gamut-bg: var(--gamut-out); --gamut-try-1: #1a1a2e; --gamut-try-2: #f5f5ff; --gamut-ratio: 4.5';
  const [h1, i1] = el(`${w} ${t}`, `${W[w][k]}; ${tin}`);
  const ic = id++; const [h2, i2] = el(w, W[w][k], `<p id=e${ic} class="gamut-${t}" style="${tin}"></p>`); html += h1 + h2;
  chains.push({ ctx, w, t, k, same: i1, child: ic }); }
for (const w of Object.keys(W)) for (let k = 0; k < 2; k++) {
  const ic = id++; const [h1, i1] = el(w, `${W[w][k]}; --c: var(--gamut-out)`, `<p id=e${ic} class="gamut-alpha" style="--gamut-in: var(--c); --gamut-alpha-value: 0.5"></p>`);
  const [h2, i2] = el('alpha', '--gamut-alpha-value: 0.5', ''); html += h1 + h2;
  copies.push({ ctx, w, k, writer: i1, child: ic, written: i2 }); }
for (const w of ['color-layers', 'color-mix']) for (let k = 0; k < 2; k++) {
  const outer = w === 'color-layers' ? '--gamut-layer-1: rgb(255 0 0 / 0.4); --gamut-layer-2: gold; --gamut-layer-3: navy' : '--gamut-mix-count: 3; --gamut-mix-1: red; --gamut-mix-2: blue; --gamut-mix-3: gold; --gamut-mix-pct-1: 20';
  const names = (st) => st.split(';').map((d) => d.split(':')[0].trim()), unset = names(outer).filter((n) => !names(W[w][k]).includes(n)).map((n) => `${n}: initial`).join('; ');
  const ic = id++, ik = id++; const [h1] = el(w, outer, `<p id=e${ic} class="gamut-${w}${w === 'color-layers' ? ' gamut-blend-multiply' : ''}" style="${W[w][k]}"></p><p id=e${ik} class="gamut-${w}${w === 'color-layers' ? ' gamut-blend-multiply' : ''}" style="${W[w][k]}; ${unset}"></p>`);
  const [h2, i2] = el(`${w}${w === 'color-layers' ? ' blend-multiply' : ''}`, W[w][k], ''); html += h1 + h2;
  nested.push({ ctx, w, k, kept: ic, unset: ik, alone: i2 }); }
html += '</section>'; }
let failed = false;
// a values check, not a time one: the page (330 .gamut-fit-screen among the rest) took Firefox 159 20 to 30 s with the
// flag lane and 42 to 69 s with 'once-nested:10' at load average 32 to 48 on 14 cores (2026-11-23), past the default 30
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) { const { browser, page: p } = await open(e); await p.setContent(`<style>${css}</style>${html}`, { timeout: 300000 });
  const r = await p.evaluate(({ pairs, chains, copies, nested, all }) => { const read = (i, prop) => { let n = document.getElementById(`e${i}`); if (prop.startsWith('child:')) { n = n.firstElementChild; prop = prop.slice(6); } return getComputedStyle(n).getPropertyValue(prop).trim(); };
    const bad = [], seen = new Set(); let n = 0;
    for (const { ctx, a, b, k, alone, both } of pairs) for (const x of [a, b]) for (const prop of all[x][1]) { n++; const v1 = read(alone[x], prop), v2 = read(both, prop);
      if (v1 !== v2) bad.push(`[${ctx}] ${a} + ${b} #${k}: ${x}'s ${prop} ${v1 || '(empty)'} alone, ${v2 || '(empty)'} shared`); if (!v1 || /^(transparent|rgba\(0, 0, 0, 0\))$|\/ 0\)$/.test(v1)) seen.add(`${x} ${prop} #${k}: ${v1 || 'empty'} alone`); }
    const badC = []; for (const { ctx, w, t, k, same, child } of chains) { const v1 = read(child, '--gamut-text'), v2 = read(same, '--gamut-text'), out = read(same, '--gamut-out');
      if (v1 !== v2) badC.push(`[${ctx}] ${w} -> ${t} #${k}: ${v1} on a child, ${v2} on the same element (out ${out})`); }
    for (const { ctx, w, k, writer, child, written } of copies) { const out = read(writer, '--gamut-out'); document.getElementById(`e${written}`).style.setProperty('--gamut-in', out);
      const v1 = read(child, '--gamut-out'), v2 = read(written, '--gamut-out'); if (v1 !== v2 || !v1) badC.push(`[${ctx}] ${w} #${k} copied to --c, then .gamut-alpha on a child: ${v1 || '(empty)'}, written out ${v2 || '(empty)'} (out ${out})`); }
    for (const { ctx, w, k, kept, unset, alone } of nested) { const v0 = read(alone, '--gamut-out'), v1 = read(kept, '--gamut-out'), v2 = read(unset, '--gamut-out');
      if (v2 !== v0) badC.push(`[${ctx}] ${w} #${k} inside another, its inputs unset with initial: ${v2}, alone ${v0}`);
      if (v1 === v0) badC.push(`[${ctx}] ${w} #${k} inside another took none of its inputs: ${v1}, as alone`); }
    return { n, bad, badC, seen: [...seen], chains: chains.length, copies: copies.length + nested.length }; }, { pairs, chains, copies, nested, all });
  console.log(`${r.bad.length + r.badC.length ? 'FAIL ' : ''}${e[0]}: ${r.n - r.bad.length} of ${r.n} outputs the same shared as alone; ${r.chains + r.copies - r.badC.length} of ${r.chains + r.copies} read by another part (a text part on the element and on a child; .gamut-alpha on a child, through a copy; a part inside its kind, with initial) as it reads the color itself`);
  for (const l of [...r.bad, ...r.badC].slice(0, 30)) console.log('  ' + l);
  if (r.seen.length) { console.log(`  FAIL no output alone, so nothing to compare: ${r.seen.join(' | ')}`); failed = true; }
  failed ||= r.bad.length + r.badC.length > 0; await browser.close(); }
process.exit(failed ? 1 : 0);
