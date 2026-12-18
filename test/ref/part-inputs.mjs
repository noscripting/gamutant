// Two input sets per class and the outputs consumed by the sharing and Safari checks.
export const W = {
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
export const O = {   // text-contrast parts that compose on one element with any --gamut-out writer across all 11 contexts
  'readable-text': [['--gamut-bg: #3399ff', '--gamut-bg: oklch(0.85 0.1 90); --gamut-ratio: 7'], ['--gamut-text']],
  'contrast-color': [['--gamut-bg: wheat; --gamut-try-1: sienna', '--gamut-bg: #767676; --gamut-try-1: #1a1a2e; --gamut-try-2: #f5f5ff; --gamut-ratio: 4.5'], ['--gamut-text']],
};
// Disjoint-output parts (FL4): compose on one element with --gamut-out writers, text writers, and each other.
export const DISJOINT = {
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
export const W_EXT = {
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
export const O_EXT = {
  'apca-text': [['--gamut-bg: #1e293b; --gamut-fg: #94a3b8; --gamut-lc: 75', '--gamut-bg: #f8fafc; --gamut-fg: #64748b; --gamut-lc: 60'], ['--gamut-text']],
  'wcag-cvd': [['--gamut-bg: #0f172a; --gamut-fg: #f43f5e; --gamut-ratio: 4.5', '--gamut-bg: #f8fafc; --gamut-fg: #16a34a; --gamut-ratio: 7'], ['--gamut-text']],
};
export const all = {
  ...Object.fromEntries(Object.entries(W).map(([k, v]) => [k, [v, ['--gamut-out']]])),
  ...Object.fromEntries(Object.entries(W_EXT).map(([k, v]) => [k, [v, ['--gamut-out']]])),
  ...O, ...O_EXT, ...DISJOINT,
};
