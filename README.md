# gamutant

A CSS-only color library. Fit wide-gamut colors to the screen, pick readable text colors, mix pigments, and work in Okhsl, Okhsv, HCT, CMYK and HDR spaces. No JavaScript at runtime.

## License

MIT, see LICENSE. Math comes from Color.js by Lea Verou and Chris Lilley, Björn Ottosson’s Okhsl and gamut clipping code, spectral.js by Ronald van Wijnen, Google’s material-color-utilities and the CSS Color drafts’ sample code. The 1 nm spectral weights adapt CIE 1931 observer data under CC BY-SA 4.0 (see LICENSE-THIRD-PARTY).

## Installation

```sh
npm install gamutant.css
```

Or link it from a CDN:

```html
<!doctype html>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/gamutant.css@0.0.9/gamutant.css">
<div class="gamut-fit-screen" style="
  --gamut-in: oklch(0.8 0.2 55);
  width: 200px;
  height: 100px;
  background: var(--gamut-out);
"></div>
```

- `gamutant.css`: core (`.gamut-fit-screen`, `.gamut-screen-edge`, `.gamut-pipe`, `.gamut-pipe-v2`, `.gamut-target-fit`, `.gamut-check`, `.gamut-chroma-boost`, `.gamut-alpha`, `.gamut-color-equal`, `.gamut-light-dark`, `.gamut-adapt`, `.gamut-kelvin`).
- `dist/spaces.css`, `dist/mix.css`, `dist/analysis.css`, `dist/contrast.css`, `dist/spectral.css`: split bundles.
- `dist/all.css`: all 65 parts in one file.
- `dist/fn.css`: opt-in CSS `@function` forms.
- `dist/parts/`: individual part sheets (for example `dist/parts/fit-screen.css`).
- `dist/filters/filters.css`, `dist/filters/shaders.css`: SVG and CSS image filters.

In a bundler: `import "gamutant.css";` or `import "gamutant.css/contrast";` (subpaths: `/spaces`, `/mix`, `/analysis`, `/spectral`, `/all`, `/fn`, `/filters`, `/shaders`, `/parts/fit-screen.css`, `/vite`, `/postcss`).

See [TUTORIAL.md](TUTORIAL.md) for a step-by-step walkthrough.

## Usage

Each part is a CSS class inside `@layer gamutant`. Set its inputs as custom properties and read `--gamut-out` (or `--gamut-text` for text parts):

```html
<p class="gamut-readable-text" style="
  --gamut-bg: #3399ff;
  background: var(--gamut-bg);
  color: var(--gamut-text);
">Text</p>
```

Where `@function` runs, link `dist/fn.css` to call parts directly in declarations:

```css
.badge { background: --gamut-fit-screen(oklch(0.8 0.2 55)); }
.paint { background: --gamut-color-mix(paint, blue, 50%, yellow, 50%); }
```

## Reference

### Core (`gamutant.css`)

- `.gamut-fit-screen`: maps `--gamut-in` into `--gamut-target` (`srgb`, `display-p3`, `rec2020`, `a98-rgb`, `prophoto-rgb`) with CSS Color 4 §14.2.1 gamut mapping.
- `.gamut-screen-edge`: max-chroma color at the same lightness and hue (scaled by `--gamut-rel`).
- `.gamut-pipe`, `.gamut-pipe-v2`, `.gamut-target-fit`, `.gamut-check`, `.gamut-chroma-boost`: 4-slot `@layer` pipeline, 64-combo runtime stage mux, hardware-dispatched `--gamut-target`, zero-`calc()` gamut detector and 1-hop chroma booster.
- `.gamut-alpha`, `.gamut-color-equal`, `.gamut-light-dark`, `.gamut-adapt`, `.gamut-kelvin`: relative alpha, color equality, used-value `light-dark()`, Bradford chromatic adaptation and Planckian blackbody colors.

### Color spaces (`dist/spaces.css`)

- `.gamut-okhsl`, `.gamut-okhsl-from`, `.gamut-okhsv`: Okhsl and Okhsv color pickers.
- `.gamut-device-cmyk`, `.gamut-icc-cmyk`: naive and FOGRA39 CMYK conversions.
- `.gamut-rec2100-pq`, `.gamut-rec2100-hlg`, `.gamut-rec2100-linear`, `.gamut-jzazbz`, `.gamut-jzczhz`, `.gamut-ictcp`, `.gamut-hdr-color`, `.gamut-bt2390-pq`, `.gamut-hdr-tone`: HDR spaces and 3-channel live HDR tone mapping via `--gamut-method` (`agx`, `bt2390`, `pbr-neutral`, `aces`, `ictcp`, `inv-pbr`).
- `.gamut-zcam`, `.gamut-surround`, `.gamut-dark-adapt`, `.gamut-hk-match`, `.gamut-cam16-vc`, `.gamut-hct-vc`: zero-child ZCAM/CAM16 viewing-condition appearance, dark-mode surround compensation and Helmholtz-Kohlrausch brightness matching.
- `.gamut-relight`: spectral relighting under CIE illuminants.
- `.gamut-lut-filmic`, `.gamut-lut-cine`, `.gamut-lut-kodak`: 3D `.cube` film LUTs (live `--gamut-in` or RGB channels).

### Mixing and palettes (`dist/mix.css`)

- `.gamut-color-mix`: mixes up to six colors in any space, or up to six paints with `.gamut-mix-paint`.
- `.gamut-color-interpolate`: multi-stop color interpolation (up to eight stops).
- `.gamut-color-layers`: composites up to six layers with Compositing 1 blend modes.
- `.gamut-fit-gradient`: gamut-mapped gradient stops (optional `.gamut-gradient-ease`).
- `.gamut-palette-step`, `.gamut-hct`: Material 3 tonal palettes and 5-gamut HCT colors.
- `.gamut-cam16-fit`: 5-gamut 3D CAM16-UCS gamut mapping.

### Contrast and accessibility (`dist/contrast.css`)

- `.gamut-readable-text`: adjusts a color to meet WCAG 2 `--gamut-ratio` on `--gamut-bg`.
- `.gamut-contrast-color`: picks the best contrasting candidate from up to six colors.
- `.gamut-contrast-score`: wide-gamut WCAG 2.2 (`--gamut-wcag`) and APCA (`--gamut-apca`) scores.
- `.gamut-apca-text`, `.gamut-wcag-cvd`, `.gamut-brand-repair`, `.gamut-theme-solve`: wide-gamut APCA and CVD-safe contrast solvers.
- `.gamut-palette-solve`, `.gamut-palette-lock`: simultaneous 4-observer (trichromat + protan/deutan/tritan) multi-color palette solver.
- `.gamut-system`, `.gamut-card`: single-root simultaneous design-system constraint solver (surfaces, brand, accents, semantic states and contrast-locked inks).
- `.gamut-ramp`, `.gamut-ramp-dark`: single-element 11-step perceptual gamut-fitted ramp (`--gamut-50`..`--gamut-950`) from `--gamut-seed`, optional `--gamut-surface` and `--gamut-ramp-dark` polarity, plus 8 APCA/CVD-safe semantic tokens.
- `.gamut-cvd-sim`, `.gamut-daltonize`, `.gamut-crisp`: Machado CVD simulation, opponent-channel Daltonization error projection (`--gamut-strength`) and Helmholtz-Kohlrausch crispness compensation.

### Analysis (`dist/analysis.css`)

- `.gamut-color-extract`: extracts numeric channels across color spaces onto a `.gamut-color-extract-read` child.
- `.gamut-extract-24`: extracts 0 to 255 RGB integers (`--gamut-r`, `--gamut-g`, `--gamut-b`).
- `.gamut-delta-e`: computes CIEDE2000, OkLab and CIE76 color difference.
- `.gamut-minde-3d`, `.gamut-ciede2000-fit`: direct-`<color>` 5-gamut 3D OkLab and CIEDE2000 gamut mapping.
- `.gamut-paint-unmix`: Kubelka-Munk 4-pigment closed-form inverse paint unmixer.

### Spectral (`dist/spectral.css`)

- `.gamut-spectral-mix`: spectral Kubelka-Munk pigment mixing.
- `.gamut-spectral-31`: 31-band visible-spectrum SIMD synthesis, metamerism, hyperbolic KM glazes, thin-film iridescence and fluorescence.
- `.gamut-soft-proof`: inverse FOGRA39, Uncoated and Newsprint CMYK separation, press soft-proofing, OOG alarms and 5th-ink spot overprint.

### Filters (`dist/filters/`)

- `dist/filters/filters.css` with SVG sprites ([dist/filters/photo.svg](dist/filters/photo.svg), [dist/filters/dither.svg](dist/filters/dither.svg), [dist/filters/grade-live.svg](dist/filters/grade-live.svg)): tone mapping, white balance, daltonization, dithering and live matrix grading.
- `dist/filters/shaders.css`: pure-CSS image and live-backdrop shaders with no SVG, including adaptive glass, linear-light 3×3 matrix, AgX, ACES filmic, zebra, ASC CDL, unsharp mask, wide-gamut soft-proofing and live Daltonization.

## Browsers

Measured 2026-12-08, headless: Chrome 158, WebKit 26.4, Firefox 161.

Classes run in Chrome 158, WebKit 26.4 and Firefox 161. CSS `@function` (`dist/fn.css`) runs in Chrome 158.

## Build

Optional zero-runtime static-folding compilers and bundler plugins live under `gamutant.css/compiler` (`syntax`, `sheet`, `icc`, `spectral`, `shaders`), `gamutant.css/vite`, and `gamutant.css/postcss`.

```sh
npm install
npm run build
npm run browsers
npm test
```
