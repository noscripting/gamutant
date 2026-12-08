// The parts, one row each, in the sheet's order: what each is, where its CSS is written, what it borrows and from whom,
// its function form, and the checks that test it. build.mjs reads the function forms (FUNCTIONS), parts.mjs the extra
// classes a part's selectors pair it with and the credits each part file carries, test/build-check.mjs the checks.
//   part     the class, bare (the sheet ships it as .gamut-<part>, build.mjs CLASS_PREFIX)
//   module   the group it ships in (build.mjs MODULES; core first); file, the file that writes it, from this one's folder
//   more     the classes its selectors pair it with: blend modes, the channels a read takes (read from the sheet)
//   from     [holder, what was taken and changed, SPDX id] for each source it ports (LICENSE-THIRD-PARTY has the notices)
//   fn       its function form, read from its class's own rules as the sheet ships them (modules/functions.mjs
//            asFunction()). An argument names the input it sets, in order, and any may be left off from the end. Each
//            is untyped, read as text as the class reads its input (a typed <color> holds a legacy rgb() in whole bytes:
//            rgb(207.4 0 0) arrives as 207). ` none` makes `none` leave the input unset, so the class's own default
//            applies (an argument can't be skipped: Chrome 155 gives the invalid value for an empty one; `initial` acts as `none`).
//            ` gate` gives transparent for a `currentColor` argument (common.mjs CURRENT), where the steps would stall.
//            `container` reads a style query on an ancestor's property from an argument instead; `locals` are inputs
//            the arguments give another way. .fit-screen's own, --gamut-fit-screen(), is written apart (core.mjs).
//   checks   the checks in test/ that test it, besides functions-check.mjs (every function form) and the reftests

const OTTOSSON = '2021 Björn Ottosson', COLORJS = '2021 Lea Verou, Chris Lilley';
const OKHSL = [OTTOSSON, "Okhsl and Okhsv ported to CSS from ok_color.h (MIT); Display P3's constants from Isaac Muse's okhsl_p3.py"];
const ADAPTIVE = [OTTOSSON, "Its adaptive method is gamut_clip_adaptive_L0_L_cusp from Björn Ottosson's gamut clipping code (MIT), ported to CSS"];
const MAPPING = [COLORJS, "Its css and ray-trace methods follow Color.js 0.7.1's (MIT), and its targets' constants are computed with it"];
// W3C's notice of changes names its copyright itself
const W3C_CODE = (title, url) => [null, `Includes material derived from ${title} (${url}). Copyright © 2026 World Wide Web Consortium. https://www.w3.org/copyright/software-license-2023/`, 'W3C-20150513'];
const COLOR4 = W3C_CODE('CSS Color Module Level 4', 'https://drafts.csswg.org/css-color-4/'), HDR = W3C_CODE('CSS Color HDR Module Level 1', 'https://drafts.csswg.org/css-color-hdr-1/');
const all = (re) => (sheet, p = 'gamut-') => {
  const r = p === 'gamut-' ? re : new RegExp(re.source.replace(/\\\.gamut-/g, '\\.' + p), re.flags);
  return [...new Set([...sheet.matchAll(r)].map((m) => m[1]))];
};
const rec2100 = (s) => ({ part: `rec2100-${s}`, module: 'spaces', file: 'modules/hdr.mjs', from: [HDR], fn: { args: ['r', 'g', 'b', 'alpha'].map((c) => `--gamut-rec2100-${c}`) }, checks: ['rec2100-check.mjs'] });
const hdrSpace = (s, c) => ({ part: s, module: 'spaces', file: 'modules/hdr.mjs', from: [HDR], fn: { args: [...c.split(' '), 'alpha'].map((x) => `--gamut-${s}-${x}`) }, checks: ['hdr-spaces-check.mjs'] });

export const REGISTRY = [
  { part: 'fit-screen', module: 'core', file: 'modules/hw-alu.mjs', more: ['current'], from: [MAPPING],
    checks: ['gate-check.mjs', 'mapper-check.mjs', 'function-check.mjs', 'ends-check.mjs', 'issue-9449-check.mjs', 'firefox-mapper-check.mjs', 'current-color-check.mjs', 'targets-check.mjs', 'mappers-check.mjs'] },
  { part: 'screen-edge', module: 'core', file: 'modules/hw-alu.mjs', more: ['current'], from: [MAPPING],
    fn: { args: ['--gamut-in', '--gamut-rel', '--gamut: var(--gamut-target, screen)'], container: { '--gamut-target': '--gamut' }, defer: true }, checks: ['mapper-check.mjs', 'targets-check.mjs', 'mappers-check.mjs', 'current-parts-check.mjs'] },
  { part: 'pipe', module: 'core', file: 'modules/pipe.mjs', more: all(/\.gamut-(pipe-from-out|s[1-4]-[a-z0-9-]+)\b/g), from: [MAPPING],
    checks: ['substrate-v2-check.mjs'] },
  { part: 'pipe-v2', module: 'core', file: 'modules/stage-mux.mjs', checks: ['stage-mux-check.mjs'] },
  { part: 'target-fit', module: 'core', file: 'modules/hw-alu.mjs', checks: ['stage-mux-check.mjs', 'hw-alu-check.mjs'] },
  { part: 'check', module: 'core', file: 'modules/hw-alu.mjs', checks: ['hw-alu-check.mjs'] },
  { part: 'chroma-boost', module: 'core', file: 'modules/hw-alu.mjs', checks: ['hw-alu-check.mjs'] },
  { part: 'system', module: 'contrast', file: 'modules/design-system.mjs', more: ['card', 'system-dark', 'system-light', 'system-hc', 'system-srgb', 'system-p3', 'system-rec2020', 'system-analogous', 'system-complementary', 'system-triadic', 'system-split'], checks: ['design-system-check.mjs'] },
  { part: 'palette-solve', module: 'contrast', file: 'modules/palette-solve.mjs', more: ['palette-lock'], checks: ['palette-solve-check.mjs'] },
  { part: 'palette-step', module: 'mix', file: 'modules/palette.mjs', more: ['current'], from: [['2021 Google LLC', 'Ported to CSS from material-color-utilities 0.4.0 (Apache-2.0) and changed: TonalPalette.tone(), HctSolver, Cam16', 'Apache-2.0']],
    fn: { args: ['--gamut-in gate', '--gamut-chroma-scale', '--gamut-step none', '--gamut-tone none'], defer: true }, checks: ['material-check.mjs', 'mappers-check.mjs', 'current-parts-check.mjs'] },
  { part: 'alpha', module: 'core', file: 'modules/core.mjs', fn: { args: ['--gamut-in', '--gamut-alpha-value none'] }, checks: ['alpha-check.mjs'] },
  { part: 'light-dark', module: 'core', file: 'modules/core.mjs', checks: ['small-parts-check.mjs'] },
  { part: 'color-equal', module: 'core', file: 'modules/core.mjs', fn: { out: '--gamut-equal', args: ['--gamut-equal-a', '--gamut-equal-b'], number: true }, checks: ['small-parts-check.mjs'] },
  { part: 'readable-text', module: 'contrast', file: 'modules/contrast.mjs',
    fn: { out: '--gamut-text', args: ['--gamut-bg', '--gamut-ratio', '--gamut-readable-from none', '--gamut-readable-to none'], defer: { prop: '--gamut--rt-range', cond: '(not style(--gamut-readable-from)) and (not style(--gamut-readable-to))', fast: 'initial' } }, checks: ['contrast-check.mjs', 'contrast-seed-check.mjs', 'readable-wide-check.mjs', 'contrast-hostile-check.mjs'] },
  { part: 'contrast-color', module: 'contrast', file: 'modules/contrast.mjs',
    fn: { out: '--gamut-text', args: ['--gamut-bg', '--gamut-ratio none', ...Array.from({ length: 6 }, (_, i) => `--gamut-try-${i + 1}`)] }, checks: ['contrast-color-check.mjs', 'contrast-hostile-check.mjs'] },
  { part: 'color-mix', module: 'mix', file: 'modules/mix.mjs', more: ['mix-paint'], from: [['2025 Ronald van Wijnen', 'Its paint mix follows spectral.js 3.0.0 (MIT) and carries its tables, cut to 30 samples']],
    fn: { args: ['--gamut-space', ...Array.from({ length: 6 }, (_, i) => [`--gamut-mix-${i + 1}`, `--gamut-mix-pct-${i + 1} none`]).flat()],
      locals: [`--gamut-mix-count: calc(${Array.from({ length: 6 }, (_, i) => `if(style(--gamut-mix-${i + 1}): 1; else: 0)`).join(' + ')});`], container: { '--gamut-space': '--gamut-space' }, hoist: true },
    checks: ['color-mix-check.mjs', 'paint-check.mjs', 'mix-hostile-check.mjs'] },
  { part: 'color-interpolate', module: 'mix', file: 'modules/mix.mjs',
    fn: { args: ['--gamut-space', '--gamut-t', ...Array.from({ length: 8 }, (_, i) => [`--gamut-stop-${i + 1}`, `--gamut-at-${i + 1} none`]).flat()],
      locals: [`--gamut-stops: calc(${Array.from({ length: 8 }, (_, i) => `if(style(--gamut-stop-${i + 1}): 1; else: 0)`).join(' + ')});`] },
    checks: ['scale-check.mjs', 'scale-none-check.mjs', 'stops-check.mjs'] },
  { part: 'color-layers', module: 'mix', file: 'modules/mix.mjs', more: all(/\.gamut-(blend-[a-z-]+)/g),
    fn: { args: Array.from({ length: 6 }, (_, i) => `--gamut-layer-${i + 1}`) }, checks: ['layers-check.mjs'] },
  { part: 'fit-gradient', module: 'mix', file: 'modules/mix.mjs', more: ['gradient-ease'], from: [MAPPING], checks: ['fit-gradient-check.mjs', 'gradient-ease-check.mjs', 'gradient-space-check.mjs'] },
  { part: 'okhsl', module: 'spaces', file: 'modules/spaces.mjs', from: [OKHSL], fn: { args: ['--gamut-okhsl-h', '--gamut-okhsl-s', '--gamut-okhsl-l'] }, checks: ['okhsl-check.mjs', 'okhsl-coloraide-check.mjs', 'okhsl-gamuts-check.mjs'] },
  { part: 'okhsl-from', module: 'spaces', file: 'modules/spaces.mjs', more: ['current'], from: [OKHSL, COLOR4], fn: { args: ['--gamut-in gate', '--gamut-okhsl-s none', '--gamut-okhsl-l none'], defer: true }, checks: ['okhsl-from-check.mjs', 'okhsl-gamuts-check.mjs', 'current-parts-check.mjs'] },
  { part: 'okhsv', module: 'spaces', file: 'modules/spaces.mjs', from: [OKHSL], fn: { args: ['--gamut-okhsv-h', '--gamut-okhsv-s', '--gamut-okhsv-v'] }, checks: ['okhsv-check.mjs', 'okhsl-coloraide-check.mjs', 'okhsl-gamuts-check.mjs'] },
  { part: 'device-cmyk', module: 'spaces', file: 'modules/spaces.mjs', fn: { args: ['c', 'm', 'y', 'k', 'alpha'].map((c) => `--gamut-cmyk-${c}`) }, checks: ['color-mix-check.mjs'] },
  rec2100('pq'), rec2100('hlg'), rec2100('linear'),
  hdrSpace('jzazbz', 'jz az bz'), hdrSpace('jzczhz', 'jz cz hz'), hdrSpace('ictcp', 'i ct cp'),
  { part: 'hdr-color', module: 'spaces', file: 'modules/hdr.mjs', fn: { args: ['--gamut-hdr-1', '--gamut-hdr-h1', '--gamut-hdr-2', '--gamut-hdr-h2', '--gamut-headroom'] }, checks: ['hdr-color-check.mjs'] },   // the draft's pairs, then the screen's headroom
  { part: 'bt2390-pq', module: 'spaces', file: 'modules/hdr.mjs', fn: { out: '--gamut-pq-out', args: ['--gamut-pq-signal', '--gamut-pq-master none', '--gamut-pq-display none', '--gamut-pq-master-black none', '--gamut-pq-display-black none'], number: true }, checks: ['live-media-check.mjs'] },
  { part: 'hdr-tone', module: 'spaces', file: 'modules/hdr-tone.mjs', more: ['hdr-agx', 'hdr-bt2390', 'hdr-pbr-neutral', 'hdr-aces', 'hdr-ictcp', 'hdr-inv-pbr', 'hdr-target-srgb', 'hdr-target-p3', 'hdr-target-rec2020'], fn: { args: ['--gamut-in', '--gamut-method none', '--gamut-headroom none', '--gamut-target none'], container: { '--gamut-method': '--gamut-method', '--gamut-target': '--gamut-target' } }, checks: ['hdr-tone-check.mjs'] },
  { part: 'zcam', module: 'spaces', file: 'modules/zcam.mjs', more: all(/\.gamut-(zcam-[a-z0-9-]+|surround-[a-z0-9-]+|to-(?:average|dim|dark|d65|d50|a)|white-[a-z0-9-]+)\b/g), fn: { args: ['--gamut-in', '--gamut-zcam-dj none', '--gamut-zcam-dc none', '--gamut-zcam-dh none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'] }, checks: ['zcam-direct-check.mjs'] },
  { part: 'surround', module: 'spaces', file: 'modules/zcam.mjs', more: all(/\.gamut-(surround-[a-z0-9-]+|to-(?:average|dim|dark|d65|d50|a)|white-[a-z0-9-]+)\b/g), fn: { args: ['--gamut-in', '--gamut-to-surround none', '--gamut-to-la none', '--gamut-to-white none', '--gamut-zcam-mode none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'] }, checks: ['zcam-direct-check.mjs'] },
  { part: 'dark-adapt', module: 'spaces', file: 'modules/zcam.mjs', more: ['dark-adapt-on', 'dark-adapt-dim', 'dark-adapt-relative'], checks: ['zcam-direct-check.mjs'] },
  { part: 'hk-match', module: 'spaces', file: 'modules/zcam.mjs', fn: { args: ['--gamut-in', '--gamut-hk-ref none', '--gamut-hk-j none', '--gamut-hk-strength none'] }, checks: ['zcam-direct-check.mjs'] },
  { part: 'cam16-vc', module: 'spaces', file: 'modules/zcam.mjs', more: all(/\.gamut-(surround-[a-z0-9-]+|to-(?:average|dim|dark|d65|d50|a)|white-[a-z0-9-]+)\b/g), fn: { args: ['--gamut-in', '--gamut-to-surround none', '--gamut-to-la none', '--gamut-to-white none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'] }, checks: ['zcam-direct-check.mjs'] },
  { part: 'hct-vc', module: 'spaces', file: 'modules/zcam.mjs', more: all(/\.gamut-(surround-[a-z0-9-]+|white-[a-z0-9-]+)\b/g), fn: { args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none', '--gamut-surround none', '--gamut-hdr-la none', '--gamut-white none'] }, checks: ['zcam-direct-check.mjs'] },
  { part: 'color-extract', module: 'analysis', file: 'modules/extract.mjs', more: (sheet) => ['color-extract-read', ...all(/\.gamut-(extract-(?!24\b)[a-z0-9-]+)/g)(sheet)], from: [COLOR4], checks: ['extract-check.mjs'] },
  { part: 'minde-3d', module: 'analysis', file: 'modules/gma.mjs', from: [MAPPING], fn: { args: ['--gamut-in', '--gamut-wl none'] }, checks: ['gma-parts-check.mjs'] },
  { part: 'ciede2000-fit', module: 'analysis', file: 'modules/ciede2000-hw.mjs', fn: { args: ['--gamut-in'] }, checks: ['gma-parts-check.mjs'] },
  { part: 'cam16-fit', module: 'mix', file: 'modules/cam16-fit-hw.mjs', fn: { args: ['--gamut-in'] }, checks: ['v003-core-check.mjs'] },
  { part: 'extract-24', module: 'analysis', file: 'modules/solve.mjs', checks: ['solve-parts-check.mjs'] },
  { part: 'apca-text', module: 'contrast', file: 'modules/solve.mjs', fn: { out: '--gamut-text', args: ['--gamut-bg', '--gamut-fg none', '--gamut-lc none', '--gamut-severity none'] }, checks: ['solve-parts-check.mjs', 'solve-projection-check.mjs'] },
  { part: 'wcag-cvd', module: 'contrast', file: 'modules/solve.mjs', fn: { out: '--gamut-text', args: ['--gamut-bg', '--gamut-fg none', '--gamut-ratio none', '--gamut-severity none'] }, checks: ['solve-parts-check.mjs', 'solve-projection-check.mjs'] },
  { part: 'brand-repair', module: 'contrast', file: 'modules/solve.mjs', fn: { args: ['--gamut-in', '--gamut-bg none', '--gamut-peer none', '--gamut-lc none', '--gamut-sep none', '--gamut-severity none'], drop: ['--gamut-dl', '--gamut-dh'] }, checks: ['solve-parts-check.mjs', 'solve-projection-check.mjs'] },
  { part: 'theme-solve', module: 'contrast', file: 'modules/solve.mjs', checks: ['solve-parts-check.mjs', 'solve-projection-check.mjs'] },
  { part: 'paint-unmix', module: 'analysis', file: 'modules/solve.mjs', fn: { args: ['--gamut-in', '--gamut-p1 none', '--gamut-p2 none', '--gamut-p3 none', '--gamut-p4 none'], drop: ['--gamut-w1', '--gamut-w2', '--gamut-w3', '--gamut-w4'] }, checks: ['solve-parts-check.mjs'] },
  { part: 'lut-filmic', module: 'spaces', file: 'modules/lut.mjs', fn: { args: ['--gamut-in'] }, checks: ['lut-spectral-photo-check.mjs', 'lut-crush-check.mjs'] },
  { part: 'lut-cine', module: 'spaces', file: 'modules/lut.mjs', more: ['lut-cine-65'], fn: { args: ['--gamut-in'] }, checks: ['lut-spectral-photo-check.mjs', 'residual-lut-check.mjs', 'lut-crush-check.mjs'] },
  { part: 'lut-kodak', module: 'spaces', file: 'modules/lut.mjs', fn: { args: ['--gamut-in'] }, checks: ['lut-spectral-photo-check.mjs', 'lut-crush-check.mjs'] },
  { part: 'spectral-mix', module: 'spectral', file: 'modules/spectral-mix.mjs', more: all(/\.gamut-(spectral-mix-[a-z0-9-]+|illuminant-(?:d65|a|f11|fl11))\b/g), from: [['2019 International Commission on Illumination (CIE)', 'CIE observer weights, DOI 10.25039/CIE.DS.xvudnb9b', 'CC-BY-SA-4.0']], fn: { args: ['--gamut-pigment-1', '--gamut-pigment-2 none', '--gamut-weight-1 none', '--gamut-weight-2 none'], drop: ['--gamut-spectral-reflectance'] }, checks: ['companions-check.mjs', 'css-mlp-check.mjs'] },
  { part: 'icc-cmyk', module: 'spaces', file: 'modules/icc-cmyk.mjs', fn: { args: ['c', 'm', 'y', 'k', 'alpha'].map((c) => `--gamut-cmyk-${c}`) }, checks: ['colorimetry-parts-check.mjs'] },
  { part: 'relight', module: 'spaces', file: 'modules/relight.mjs', more: all(/\.gamut-(relight-[a-z0-9-]+)\b/g), fn: { args: ['--gamut-in', '--gamut-illuminant none'], container: { '--gamut-illuminant': '--gamut-illuminant' } }, checks: ['colorimetry-parts-check.mjs'] },
  { part: 'kelvin', module: 'core', file: 'modules/kelvin.mjs', fn: { args: ['--gamut-temp none', '--gamut-duv none'] }, checks: ['colorimetry-parts-check.mjs'] },
  { part: 'cvd-sim', module: 'contrast', file: 'modules/cvd-sim.mjs', more: all(/\.gamut-(cvd-sim-[a-z0-9-]+)\b/g), fn: { args: ['--gamut-in', '--gamut-cvd none', '--gamut-severity none'], container: { '--gamut-cvd': '--gamut-cvd' } }, checks: ['v004-api-check.mjs'] },
  { part: 'daltonize', module: 'contrast', file: 'modules/daltonize.mjs', more: ['daltonize-protan', 'daltonize-deutan', 'daltonize-tritan'], checks: ['v007-track4-check.mjs'] },
  { part: 'crisp', module: 'contrast', file: 'modules/daltonize.mjs', checks: ['v007-track4-check.mjs'] },
  { part: 'ramp', module: 'contrast', file: 'modules/ramp.mjs', more: ['ramp-dark', 'ramp-light'], checks: ['v007-track4-check.mjs'] },
  { part: 'adapt', module: 'core', file: 'modules/adapt.mjs', more: all(/\.gamut-(adapt-(?:from|to)-[a-z0-9-]+)\b/g), fn: { args: ['--gamut-in', '--gamut-from none', '--gamut-to none'], container: { '--gamut-from': '--gamut-from', '--gamut-to': '--gamut-to' } }, checks: ['v004-api-check.mjs'] },
  { part: 'hct', module: 'mix', file: 'modules/palette.mjs', from: [['2021 Google LLC', 'Ported to CSS from material-color-utilities 0.4.0 (Apache-2.0) and changed: HctSolver, Cam16', 'Apache-2.0']], fn: { args: ['--gamut-hct-h none', '--gamut-hct-c none', '--gamut-hct-t none'], defer: true }, checks: ['v004-api-check.mjs'] },
  { part: 'delta-e', module: 'analysis', file: 'modules/metrics.mjs', fn: { out: '--gamut-de2000', args: ['--gamut-de-a', '--gamut-de-b', '--gamut-metric: de2000'], result: 'if(style(--gamut-metric: ok): var(--gamut-deok); style(--gamut-metric: 76): var(--gamut-de76); else: var(--gamut-de2000))', number: true }, checks: ['v004-api-check.mjs'] },
  { part: 'contrast-score', module: 'contrast', file: 'modules/metrics.mjs', fn: { out: '--gamut-wcag', args: ['--gamut-fg', '--gamut-bg', '--gamut-metric: wcag'], result: 'if(style(--gamut-metric: apca): var(--gamut-apca); else: var(--gamut-wcag))', number: true }, checks: ['v004-api-check.mjs'] },
  { part: 'soft-proof', module: 'spectral', file: 'modules/soft-proof.mjs', more: ['cmyk-from', 'press-uncoated', 'press-newsprint', 'soft-proof-alarm', 'soft-proof-heatmap', 'cmyk-plate-c', 'cmyk-plate-m', 'cmyk-plate-y', 'cmyk-plate-k', 'soft-proof-ecg', 'ecg-orange', 'ecg-green', 'ecg-violet'], fn: { args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-paper-sim none', '--gamut-press: fogra39'], container: { '--gamut-press': '--gamut-press' } }, checks: ['soft-proof-check.mjs'] },
  { part: 'spectral-31', module: 'spectral', file: 'modules/spectral-31.mjs', more: all(/\.gamut-(metamer[a-z0-9-]*|spectral-(?:km|glaze|thin-film|fluoresce|camera|kelvin)|pigment2?-[a-z0-9-]+|illuminant-[a-z0-9-]+)\b/g), from: [['2019 International Commission on Illumination (CIE)', 'CIE 1931 2-deg 31-band observer & illuminant weights, DOI 10.25039/CIE.DS.xvudnb9b', 'CC-BY-SA-4.0']], fn: { args: ['--gamut-in', '--gamut-illuminant: d65', '--gamut-metamer-1 none', '--gamut-metamer-2 none', '--gamut-metamer-3 none'] }, checks: ['spectral-31-check.mjs'] },
];

// Standalone SVG GPU pixel filter kit (dist/filters/filters.css + dist/filters/*.svg), kept separate from pure-CSS color-value parts.
export const SVG_FILTERS = [
  'grade-live', 'affine-live', 'relight-live', 'photoreceptor', 'detail-pyramid', 'film-kodak', 'scielab-diff',
  'video-caption', 'daltonize', 'pigment-glaze', 'soft-proof', 'white-balance',
  'aces-tone', 'split-tone', 'shadow-lift', 'vibrance', 'dehaze', 'dither',
  'luma-curve', 'false-color',
];

// The sheets the build writes from the parts. Each of the six themed bundles (BUNDLES) compiles independently against
// a shared fixed output-class register ABI, and dist/all.css is composed directly from them so every bundle loads
// beside any other in any order with zero collisions. gamutant.css, the package's default entry, is the core.
export const ALL = 'dist/all.css';
export const FN_SHEET = 'dist/fn.css';
export const SIZE_LIMITS = { coreBrotli: 5600, coreRegisters: 22, allRegisters: 125, maxBundleBrotli: 11000 };
export const BUNDLES = {
  core: { file: 'gamutant.css', what: 'the core, gamut mapping, same-element target dispatch, gamut check, chroma boost, white-point adaptation, kelvin, pipelines and utilities', parts: ['fit-screen', 'screen-edge', 'pipe', 'pipe-v2', 'target-fit', 'check', 'chroma-boost', 'alpha', 'color-equal', 'light-dark', 'adapt', 'kelvin'] },
  spaces: { file: 'dist/spaces.css', what: 'color spaces, 3D LUTs, illuminant relighting, HDR tone mapping and ZCAM viewing-condition appearance', parts: ['okhsl', 'okhsv', 'okhsl-from', 'device-cmyk', 'icc-cmyk', 'relight', 'lut-filmic', 'lut-cine', 'lut-kodak', 'hdr-color', 'bt2390-pq', 'hdr-tone', 'rec2100-pq', 'rec2100-hlg', 'rec2100-linear', 'jzazbz', 'jzczhz', 'ictcp', 'zcam', 'surround', 'dark-adapt', 'hk-match', 'cam16-vc', 'hct-vc'] },
  mix: { file: 'dist/mix.css', what: 'mixing, gradients, palettes and CAM16-UCS mapping', parts: ['fit-gradient', 'color-mix', 'color-interpolate', 'color-layers', 'palette-step', 'hct', 'cam16-fit'] },
  analysis: { file: 'dist/analysis.css', what: '3D gamut solvers, inverse paint unmixing, channel extraction and color difference', parts: ['minde-3d', 'ciede2000-fit', 'paint-unmix', 'color-extract', 'extract-24', 'delta-e'] },
  contrast: { file: 'dist/contrast.css', what: 'readable text, wide-gamut contrast, CVD daltonization, H-K crispness, 11-step accessible ramps, whole-system :root solver and 6-color 4-observer CVD palette solvers', parts: ['readable-text', 'contrast-color', 'contrast-score', 'apca-text', 'wcag-cvd', 'theme-solve', 'brand-repair', 'cvd-sim', 'daltonize', 'crisp', 'palette-solve', 'system', 'ramp'] },
  spectral: { file: 'dist/spectral.css', what: '31-band physical spectra, metamerism, pigments and press soft-proofing', parts: ['spectral-mix', 'spectral-31', 'soft-proof'] },
};
export const BUNDLE_OF = Object.fromEntries(Object.entries(BUNDLES).flatMap(([k, b]) => b.parts.map((p) => [p, k])));
{ const placed = Object.values(BUNDLES).flatMap((b) => b.parts), names = REGISTRY.map((r) => r.part);
  const lost = names.filter((p) => !placed.includes(p)), twice = placed.filter((p, i) => placed.indexOf(p) !== i || !names.includes(p));
  const wrongMod = REGISTRY.filter((r) => r.module !== BUNDLE_OF[r.part]).map((r) => `${r.part}: ${r.module} != ${BUNDLE_OF[r.part]}`);
  if (lost.length || twice.length || wrongMod.length) throw new Error(`registry.mjs BUNDLES: ${lost.length ? `${lost.join(', ')} in no bundle` : ''}${twice.length ? ` ${twice.join(', ')} twice or no part` : ''}${wrongMod.length ? ` module mismatch: ${wrongMod.join(', ')}` : ''}`); }
