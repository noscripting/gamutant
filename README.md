# gamutant

A CSS-only color polyfill. Gamutant is a stylesheet that fits colors into what the screen can show (its gamut), picks readable text colors and works in Okhsl, Okhsv and the HDR color spaces. Use it as classes, or as CSS functions where `@function` runs. No JavaScript needed.

## License

MIT, see LICENSE. Math comes from Color.js by Lea Verou and Chris Lilley, Björn Ottosson’s Okhsl and gamut clipping code, spectral.js by Ronald van Wijnen, Google’s material-color-utilities and the CSS Color drafts’ sample code. The 1 nm spectral weights adapt CIE 1931 observer data under CC BY-SA 4.0 (see LICENSE-THIRD-PARTY).

## Installation

```sh
npm install gamutant.css
```

Or link it from a CDN. This page fits an orange to the screen:

```html
<!doctype html>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/gamutant.css@0.0.2/gamutant.css">
<div class="gamut-fit-screen" style="
  --gamut-in: oklch(0.8 0.2 55);
  width: 200px;
  height: 100px;
  background: var(--gamut-out);
"></div>
```

`gamutant.css` is the core (`.gamut-fit-screen`, `.gamut-screen-edge`, `.gamut-pipe`). Five other sheets hold the rest, `dist/gamutant-all.css` holds all 46 parts in one file, and `dist/fn/gamutant-fn.css` adds the `@function` forms:

| Sheet | Parts | Bytes | Brotli 11 | `@property` | Fonts | gzip -9 |
| --- | --- | --: | --: | --: | --: | --: |
| `gamutant.css` | `.gamut-fit-screen`, `.gamut-screen-edge`, `.gamut-pipe` | 45,914 | 5,997 | 14 | 0 | 6,957 |
| `dist/gamutant-spaces.css` | `.gamut-okhsl`, `.gamut-okhsv`, `.gamut-okhsl-from`, `.gamut-device-cmyk`, `.gamut-icc-cmyk`, `.gamut-adapt`, `.gamut-hdr-color`, `.gamut-bt2390-pq`, `.gamut-rec2100-pq`, `.gamut-rec2100-hlg`, `.gamut-rec2100-linear`, `.gamut-jzazbz`, `.gamut-jzczhz`, `.gamut-ictcp`, `.gamut-alpha`, `.gamut-color-equal`, `.gamut-light-dark` | 33,678 | 5,304 | 17 | 0 | 5,979 |
| `dist/gamutant-mix.css` | `.gamut-fit-gradient`, `.gamut-color-mix`, `.gamut-color-interpolate`, `.gamut-color-layers`, `.gamut-palette-step`, `.gamut-hct` | 75,032 | 7,775 | 39 | 0 | 9,415 |
| `dist/gamutant-analysis.css` | `.gamut-minde-3d`, `.gamut-ciede2000-fit`, `.gamut-color-extract`, `.gamut-extract-24`, `.gamut-delta-e` | 74,455 | 8,256 | 27 | 0 | 10,175 |
| `dist/gamutant-contrast.css` | `.gamut-readable-text`, `.gamut-contrast-color`, `.gamut-contrast-score`, `.gamut-apca-text`, `.gamut-wcag-cvd`, `.gamut-theme-solve`, `.gamut-brand-repair`, `.gamut-cvd-sim` | 40,661 | 4,479 | 17 | 0 | 5,050 |
| `dist/gamutant-spectral.css` | `.gamut-paint-unmix`, `.gamut-spectral-mix`, `.gamut-relight`, `.gamut-kelvin`, `.gamut-lut-filmic`, `.gamut-lut-cine`, `.gamut-lut-kodak` | 31,161 | 3,784 | 14 | 0 | 4,458 |
| `dist/gamutant-all.css` | every part | 292,514 | 30,448 | 87 | 0 | 37,670 |
| `dist/fn/gamutant-fn.css` | opt-in CSS `@function` add-on (`--gamut-*()`) | 165,430 | 19,922 | 0 | 0 | 23,679 |

A page with text that must read on a fitted color links two:

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/gamutant.css@0.0.2/gamutant.css">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/gamutant.css@0.0.2/gamutant-contrast.css">
```

In a bundler: `import "gamutant.css";` for the core, and `import "gamutant.css/spaces";`, `/mix`, `/analysis`, `/contrast`, `/spectral`, `/all`, `/fn`, `/filters`, or `/shaders` for the others.

Each of the 46 parts is also its own file in `dist/parts/`, named after its class, at most 6 KB gzipped. Link the ones a page uses:

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/gamutant.css@0.0.2/parts/fit-screen.css">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/gamutant.css@0.0.2/parts/readable-text.css">
```

Or in a bundler: `import "gamutant.css/parts/fit-screen.css";`.

[TUTORIAL.md](TUTORIAL.md) builds a first page step by step.

## Classes and functions

Each part is a class inside `@layer gamutant`. Its inputs are custom properties, which inherit: a part inside another takes those it doesn't set, unless set to `initial`. Most write `--gamut-out`, which the element and its children read with `var()`; the text parts write `--gamut-text`. To chain up to four steps on one element, add `.gamut-pipe` with `.gamut-s1-*` through `.gamut-s4-*` and read `--gamut-pipe-out`.

Where `@function` runs, link `dist/fn/gamutant-fn.css` (`import "gamutant.css/fn"`) to call 41 parts as functions named after their class, their arguments the class's inputs in order. Wrap a call with `var()` arguments in `@supports at-rule(@function)`.

```css
.badge { background: --gamut-fit-screen(oklch(0.8 0.2 55)); }
.paint { background: --gamut-color-mix(paint, blue, 50%, yellow, 50%); }

--gamut-fit-screen(in, target, method)
--gamut-screen-edge(in, rel, target)
--gamut-palette-step(in, chroma-scale, step, tone)
--gamut-alpha(in, value)
--gamut-color-equal(equal-a, equal-b)
--gamut-readable-text(bg, ratio, from, to)
--gamut-contrast-color(bg, ratio, try-1, try-2, try-3, try-4, try-5, try-6)
--gamut-color-mix(space, mix-1, mix-pct-1, mix-2, mix-pct-2, mix-3, mix-pct-3, mix-4, mix-pct-4, mix-5, mix-pct-5, mix-6, mix-pct-6)
--gamut-color-interpolate(space, t, stop-1, at-1, stop-2, at-2, stop-3, at-3, stop-4, at-4, stop-5, at-5, stop-6, at-6, stop-7, at-7, stop-8, at-8)
--gamut-color-layers(layer-1, layer-2, layer-3, layer-4, layer-5, layer-6)
--gamut-fit-gradient(gradient-from, gradient-to, gradient-hue, target, method)
--gamut-okhsl(h, s, l)
--gamut-okhsl-from(in, s, l)
--gamut-okhsv(h, s, v)
--gamut-device-cmyk(cmyk-c, cmyk-m, cmyk-y, cmyk-k, cmyk-alpha)
--gamut-rec2100-pq(r, g, b, alpha)
--gamut-rec2100-hlg(r, g, b, alpha)
--gamut-rec2100-linear(r, g, b, alpha)
--gamut-jzazbz(jz, az, bz, alpha)
--gamut-jzczhz(jz, cz, hz, alpha)
--gamut-ictcp(i, ct, cp, alpha)
--gamut-hdr-color(hdr-1, hdr-h1, hdr-2, hdr-h2, headroom)
--gamut-bt2390-pq(pq-signal, pq-master, pq-display, pq-master-black, pq-display-black)
--gamut-minde-3d(in, wl)
--gamut-ciede2000-fit(c2k-l, c2k-c, c2k-h)
--gamut-apca-text(bg, fg, lc, severity)
--gamut-wcag-cvd(bg, fg, ratio, severity)
--gamut-brand-repair(in, bg, peer, lc, sep, severity)
--gamut-paint-unmix(in, p1, p2, p3, p4)
--gamut-lut-filmic(r, g, b)
--gamut-lut-cine(r, g, b)
--gamut-lut-kodak(r, g, b)
--gamut-spectral-mix(pigment-1, pigment-2, weight-1, weight-2)
--gamut-icc-cmyk(cmyk-c, cmyk-m, cmyk-y, cmyk-k, cmyk-alpha)
--gamut-relight(in, illuminant)
--gamut-kelvin(temp, duv)
--gamut-cvd-sim(in, cvd, severity)
--gamut-adapt(in, from, to)
--gamut-hct(h, c, t)
--gamut-delta-e(de-a, de-b, metric)
--gamut-contrast-score(fg, bg, metric)
```

## Reference

### `.gamut-fit-screen`

Brings a color the screen can't show into its gamut, as [CSS Color 4](https://drafts.csswg.org/css-color-4/#gamut-mapping) describes and [Color.js](https://colorjs.io) does. In `gamutant.css`.

```html
<div class="gamut-fit-screen" style="
  --gamut-in: oklch(0.8 0.2 55);
  background: var(--gamut-out);
"></div>
```

- Set `--gamut-target` on an ancestor to fit to another gamut: `srgb`, `display-p3`, `rec2020`, `a98-rgb` or `prophoto-rgb`. A `rec2020` color is encoded as all three engines decode it, by BT.2020's curve, not by the 2.4 power CSS Color 4 §10.8 now gives ([#12574](https://github.com/w3c/csswg-drafts/issues/12574)).
- `--gamut-method` on an ancestor picks the method. The default, `css`, turns the hue up to 6° at chroma 0.2; `edge-seeker` ([Alexey Ardov's](https://drafts.csswg.org/css-color-4/#GMA-EdgeSeeker), first written for Color.js, its lookup table replaced by a search of the cube's edges), `ray-trace` ([Isaac Muse's](https://drafts.csswg.org/css-color-4/#GMA-Raytrace), first written for ColorAide) and `adaptive` ([Ottosson's](https://bottosson.github.io/posts/gamutclipping/), its sRGB cusp found on each target's own cube) keep it within 2°, 5° and 2° at chroma 0.05 and up, but not to `prophoto-rgb`. `adaptive` gives up lightness toward the hue's most colorful color; the other three hold it.
- Add `.gamut-current` beside `.gamut-fit-screen` when `--gamut-in` uses `currentColor` (`currentColor` itself, `oklch(from currentColor …)`, a `color-mix()` with it). It resolves the input through a paused animation in `@layer gamutant-anim` so the output follows later `color` changes; put your own `animation` on a parent or child, and leave `.gamut-current` off literal colors. A `--gamut-method` other than `css` takes precedence. Beside `.gamut-screen-edge`, `.gamut-palette-step` and `.gamut-okhsl-from` it does the same where the engine supports it (SPEC.md, G16).

### `.gamut-screen-edge`

The most colorful version of a color the screen can show, or a fraction of it ([#11946](https://github.com/w3c/csswg-drafts/issues/11946)). In `gamutant.css`.

```html
<div class="gamut-screen-edge" style="
  --gamut-in: oklch(0.7 0.3 250);
  --gamut-rel: 0.8;
  background: var(--gamut-out);
"></div>
```

### `.gamut-pipe`

Chains up to four color steps on one element using `.gamut-s1-*` through `.gamut-s4-*` (`fit-srgb`, `readable-text`, `alpha`, `tint`, `shade`, `cvd-deutan`, `cvd-protan`, `cvd-tritan`, `adapt-d50`, `adapt-a`, `relight-a`, `relight-fl11`), writing `--gamut-pipe-out`. In `gamutant.css`.

```html
<div class="gamut-pipe gamut-s1-fit-srgb gamut-s2-readable-text" style="
  --gamut-in: oklch(0.75 0.35 145);
  background: var(--gamut-pipe-out);
  color: var(--gamut-text);
">Text</div>
```

- Reads `--gamut-pipe-in` (else `--gamut-in`, else `--gamut-out` from another part on the same element; add `.gamut-pipe-from-out` when that part also reads `--gamut-in`). `--gamut-pipe-amount` sets the `tint`/`shade` share (default 20%); a `readable-text` step also writes `--gamut-text`.

### `.gamut-bt2390-pq`

Tone-maps a PQ signal (`--gamut-pq-signal`) from `--gamut-pq-master-black`..`--gamut-pq-master` cd/m² to `--gamut-pq-display-black`..`--gamut-pq-display` cd/m² by ITU-R BT.2390-8 / BT.2408, writing `--gamut-pq-out`. In `dist/gamutant-spaces.css`.

```html
<div class="gamut-bt2390-pq" style="
  --gamut-pq-signal: 0.75;
  --gamut-pq-master: 1000;
  --gamut-pq-display: 203;
  opacity: var(--gamut-pq-out);
"></div>
```

### `.gamut-alpha`

A color with a new alpha, as `alpha()` does ([CSS Color 5](https://drafts.csswg.org/css-color-5/#relative-alpha)). In `dist/gamutant-spaces.css`.

```html
<div class="gamut-alpha" style="
  --gamut-in: teal;
  --gamut-alpha-value: calc(alpha * 0.5);
  background: var(--gamut-out);
"></div>
```

### `.gamut-device-cmyk`

A color from CMYK, by `device-cmyk()`'s naive conversion ([CSS Color 5](https://drafts.csswg.org/css-color-5/#device-cmyk)). In `dist/gamutant-spaces.css`.

```html
<div class="gamut-device-cmyk" style="
  --gamut-cmyk-c: 0;
  --gamut-cmyk-m: 0.5;
  --gamut-cmyk-y: 1;
  --gamut-cmyk-k: 0;
  background: var(--gamut-out);
"></div>
```

### `.gamut-icc-cmyk`

Colorimetric ISO Coated v2 (FOGRA39) CMYK to sRGB conversion using the 16-primary Demichel and Yule-Nielsen optical model with dot gain and ink trapping, reading `--gamut-cmyk-c`, `--gamut-cmyk-m`, `--gamut-cmyk-y`, `--gamut-cmyk-k` and `--gamut-cmyk-alpha`. In `dist/gamutant-spaces.css`.

```html
<div class="gamut-icc-cmyk" style="
  --gamut-cmyk-c: 0.15;
  --gamut-cmyk-m: 0.65;
  --gamut-cmyk-y: 0.9;
  --gamut-cmyk-k: 0.05;
  background: var(--gamut-out);
"></div>
```

### `.gamut-light-dark`

A light and a dark color set once, picked by the color scheme of the element with the class; its children inherit the pick. For tokens registered as `<color>`: a workaround for [#13836](https://github.com/w3c/csswg-drafts/issues/13836), which asks `light-dark()` to resolve at used-value time. In `dist/gamutant-spaces.css`.

```html
<body style="
  color-scheme: light dark;
  --gamut-light: yellow;
  --gamut-dark: blue;
">
  <div class="gamut-light-dark" style="
    color-scheme: dark;
    background: var(--gamut-out);
  ">Blue</div>
</body>
```

### `.gamut-color-equal`

Whether two colors are equal, as 1 or 0 for its children: compared in OkLab within 0.00001, as [CSS Color 4](https://drafts.csswg.org/css-color-4/#comparing-color-values) compares two colors of different spaces, not as painted. A stylesheet can't read which space a color was written in, so two of one space are compared that way too, and §12's rules for missing and powerless components aren't followed. In `dist/gamutant-spaces.css`.

```html
<div class="gamut-color-equal" style="
  --gamut-equal-a: red;
  --gamut-equal-b: color(srgb-linear 1 0 0);
">
  <p style="color: rgb(calc(255 * var(--gamut-equal)) 0 0)">Red when the two are one color</p>
</div>
```

### `.gamut-okhsl`, `.gamut-okhsl-from`, `.gamut-okhsv`

Colors picked in Okhsl and Okhsv ([Ottosson's color picker spaces](https://bottosson.github.io/posts/colorpicker/)), and a color's own Okhsl changed. One `--gamut-okhsl-l` is one OkLab lightness at every hue. In `dist/gamutant-spaces.css`.

```html
<div class="gamut-okhsl" style="
  --gamut-okhsl-h: 260;
  --gamut-okhsl-s: 0.9;
  --gamut-okhsl-l: 0.6;
  background: var(--gamut-out);
"></div>
```

```html
<div class="gamut-okhsl-from" style="
  --gamut-in: #ff3366;
  --gamut-okhsl-l: 0.9;
  background: var(--gamut-out);
"></div>
```

- Set `--gamut-target: display-p3`, `rec2020` or `a98-rgb` on an ancestor to pick in that gamut (P3 constants: Isaac Muse's, [#8659](https://github.com/w3c/csswg-drafts/issues/8659); Rec. 2020 and a98-rgb are this library's own fits of Ottosson's polynomials, up to 35/255 off his exact model near Rec. 2020's blue primary and 2.3/255 near a98-rgb's).

### `.gamut-rec2100-pq`, `.gamut-rec2100-hlg`, `.gamut-rec2100-linear`

Colors in the HDR video encodings ([CSS Color HDR](https://drafts.csswg.org/css-color-hdr-1/#predefined-HDR)), reading `--gamut-rec2100-r`, `--gamut-rec2100-g`, `--gamut-rec2100-b` and optional `--gamut-rec2100-alpha`. In `dist/gamutant-spaces.css`.

```html
<div class="gamut-rec2100-pq" style="
  --gamut-rec2100-r: 0.55;
  --gamut-rec2100-g: 0.5;
  --gamut-rec2100-b: 0.4;
  background: var(--gamut-out);
"></div>
```

### `.gamut-jzazbz`, `.gamut-jzczhz`, `.gamut-ictcp`

Colors in the HDR spaces Jzazbz, JzCzhz and ICtCp ([CSS Color HDR](https://drafts.csswg.org/css-color-hdr-1/#DI-HDR)), which can lie past the screen's gamut: `.gamut-fit-screen` fits them. In `dist/gamutant-spaces.css`.

```html
<div class="gamut-jzczhz" style="
  --gamut-jzczhz-jz: 0.1571;
  --gamut-jzczhz-cz: 0.0944;
  --gamut-jzczhz-hz: 69.57;
  background: var(--gamut-out);
"></div>
```

### `.gamut-hdr-color`

A color between a standard and a bright version, by `--gamut-headroom`, which you set to how far past white the screen goes: `hdr-color()`'s interpolation at a headroom you give it, since CSS exposes no screen's ([CSS Color HDR](https://drafts.csswg.org/css-color-hdr-1/#hdr-color-function)). In `dist/gamutant-spaces.css`.

```html
<div class="gamut-hdr-color" style="
  --gamut-hdr-1: color(display-p3 1 1 0.33);
  --gamut-hdr-2: color(xyz-d65 18.6 21.5 7.8);
  --gamut-hdr-h1: 0.5;
  --gamut-hdr-h2: 4;
  --gamut-headroom: 2;
  background: var(--gamut-out);
"></div>
```

- Headrooms are in stops: 1 is twice SDR white. No CSS gives the screen's; `(dynamic-range: high)` only says it has one.

### `.gamut-adapt`

Bradford chromatic adaptation of `--gamut-in` across six CIE illuminants (`d65`, `d50`, `a`, `fl2`, `e`, `d75`) using `.gamut-adapt-from-<id>` and `.gamut-adapt-to-<id>` (or `--gamut-from` and `--gamut-to` on an ancestor), writing `--gamut-out` in `xyz-d65`. In `dist/gamutant-spaces.css`.

```html
<div class="gamut-adapt gamut-adapt-from-d65 gamut-adapt-to-a" style="
  --gamut-in: #cc6633;
  background: var(--gamut-out);
"></div>
```

### `.gamut-palette-step`

Material 3's tones of one color, spread evenly from tone 95 to 10 over a list's items ([material-color-utilities](https://github.com/material-foundation/material-color-utilities)). They hold its HCT hue; for one OkLCh hue, set only `--gamut-okhsl-l` on `.gamut-okhsl-from`. In `dist/gamutant-mix.css`.

```html
<ul style="--gamut-in: #6750a4">
  <li class="gamut-palette-step" style="background: var(--gamut-out)"></li>
  <li class="gamut-palette-step" style="background: var(--gamut-out)"></li>
  <li class="gamut-palette-step" style="
    --gamut-tone: 40;
    background: var(--gamut-out);
  "></li>
</ul>
```

- For a two-color range, set `--gamut-palette-from` and `--gamut-palette-to` on the list. The steps mix opaque endpoints in OkLab. Every element child counts, including children added after load.
- `--gamut-chroma-scale` makes every step more or less colorful, within what sRGB holds.

### `.gamut-fit-gradient`

A gradient between two colors with every stop fitted to the screen ([CSS Color 4](https://drafts.csswg.org/css-color-4/#interpolation)). In `dist/gamutant-mix.css`.

```html
<div class="gamut-fit-gradient" style="
  --gamut-gradient-from: oklch(0.5 0.16 0);
  --gamut-gradient-to: oklch(0.5 0.16 180);
  background: linear-gradient(in var(--gamut-gradient-space) to right, var(--gamut-gradient-stops));
"></div>
```

- The default returns nine mapped stops. Set `--gamut-gradient-interpolation` on the parent to use the endpoints directly in `oklab`, `oklch`, `srgb-linear`, `lab`, `lch` or `xyz-d50`. In `srgb` and `display-p3`, engines that clip the stops use the mapped colors. Read the selected space from `--gamut-gradient-space`.
- `--gamut-gradient-hue` sets the way round the hue wheel: `longer`, `increasing` or `decreasing`.
- Set `--gamut-target` on an ancestor, as for `.gamut-fit-screen`.
- Add `.gamut-gradient-ease` and set `--gamut-gradient-ease` to an easing, such as `ease-in` ([#1332](https://github.com/w3c/csswg-drafts/issues/1332)). It takes the element's `animation`: put yours on a parent or child.

### `.gamut-color-mix`

Mixes up to six colors, as `color-mix()` does with any number ([CSS Color 5](https://drafts.csswg.org/css-color-5/#color-mix)). Colors with no share split what is left. In `dist/gamutant-mix.css`.

```html
<div class="gamut-color-mix" style="
  --gamut-mix-count: 3;
  --gamut-mix-1: red;
  --gamut-mix-2: blue;
  --gamut-mix-3: lime;
  --gamut-mix-pct-1: 50;
  background: var(--gamut-out);
"></div>
```

- `--gamut-mix-count` says how many, 2 if unset; `--gamut-space` their space, `oklab` if unset, as `color-mix()` takes it.
- A color set in a slot past the count takes no share but fills a component every counted color leaves missing (`none`), as a color at 0% does in `color-mix()`: leave unused slots unset.
- Add `.gamut-mix-paint` to mix two colors by Kubelka-Munk as Ronald van Wijnen's [spectral.js](https://github.com/rvanwijnen/spectral.js) models pigments (as a function, space `paint`) ([#8715](https://github.com/w3c/csswg-drafts/issues/8715)).

### `.gamut-color-interpolate`

The color at a point along up to eight stops, like `color-interpolate()` ([CSS Values 5](https://drafts.csswg.org/css-values-5/#color-interpolate)). Positions and `--gamut-t` are numbers, not percentages. In `dist/gamutant-mix.css`.

```html
<div class="gamut-color-interpolate" style="
  --gamut-stops: 3;
  --gamut-stop-1: #e11d48;
  --gamut-at-1: 0;
  --gamut-stop-2: #f59e0b;
  --gamut-at-2: 0.5;
  --gamut-stop-3: #16a34a;
  --gamut-at-3: 1;
  --gamut-t: 0.4;
  background: var(--gamut-out);
"></div>
```

- `--gamut-space` sets their space, `oklab` if unset; `--gamut-to-k` gives stop k a second position, its color held to there.
- A component missing (`none`) in both stops of a segment takes the next stop's value (in the last segment, the one before's), where CSS Color 4 keeps it missing; so does one missing in a color before the first stop, in a stop's own stretch or after the last.

### `.gamut-color-layers`

Stacks up to six colors into one, as `color-layers()` does ([CSS Color 6](https://drafts.csswg.org/css-color-6/#color-layers)). `--gamut-layer-1` is on top. The blend mode is a class, one of Compositing 1's 15: `.gamut-blend-multiply` to `.gamut-blend-luminosity`. In `dist/gamutant-mix.css`.

```html
<div class="gamut-color-layers gamut-blend-multiply" style="
  --gamut-layer-1: rgb(0 0 255 / 0.5);
  --gamut-layer-2: gold;
  background: var(--gamut-out);
"></div>
```

### `.gamut-hct`

Material Color Utilities HCT color from `--gamut-hct-h` (hue), `--gamut-hct-c` (chroma) and `--gamut-hct-t` (tone 0 to 100), writing `--gamut-out`. In `dist/gamutant-mix.css`.

```html
<div class="gamut-hct" style="
  --gamut-hct-h: 255;
  --gamut-hct-c: 48;
  --gamut-hct-t: 45;
  background: var(--gamut-out);
"></div>
```

### `.gamut-color-extract`

A color's channels as numbers, for CSS that needs them ([#6937](https://github.com/w3c/csswg-drafts/issues/6937)), on a child `.gamut-color-extract-read` and everything inside it. In `dist/gamutant-analysis.css`.

```html
<div class="gamut-color-extract" style="--gamut-in: #ff3366">
  <div class="gamut-color-extract-read gamut-extract-oklch" style="width: calc(var(--gamut-oklch-l) * 100%)"></div>
</div>
```

- A class `.gamut-extract-<space>` beside `.gamut-color-extract-read` adds that space's channels as `--gamut-<space>-<channel>`, for `srgb`, `srgb-linear`, `display-p3`, `a98-rgb`, `prophoto-rgb`, `rec2020`, `xyz-d50`, `lab`, `lch`, `oklab`, `oklch`, `hsl` and `hwb`. `rec2020`'s channels are encoded by the 2.4 power CSS Color 4 gives; the three engines decode `color(rec2020 …)` by BT.2020's curve, so a color built from them there comes out lighter in the mid-tones (`#808080` extracts 0.5279, where they read 0.4521).

### `.gamut-minde-3d`

Nearest sRGB color by weighted OkLab distance (`--gamut-wl * dL² + da² + db²`, default `--gamut-wl` 1). Within 0.02/255 of the exact minimum on Display P3 colors; colors far past Rec. 2020 can stay 1.3/255 away. In `dist/gamutant-analysis.css`.

```html
<div class="gamut-minde-3d" style="
  --gamut-in: oklch(0.75 0.4 60);
  --gamut-wl: 1;
  background: var(--gamut-out);
"></div>
```

### `.gamut-ciede2000-fit`

Nearest sRGB color by CIEDE2000 from `--gamut-c2k-l`, `--gamut-c2k-c` and `--gamut-c2k-h`, hue free to turn. Within 0.1/255 of the exact minimum on Display P3 colors; far past Display P3 it can rest on a local minimum (`lch(62 95 260)`: 2.9/255 away). In `dist/gamutant-analysis.css`.

```html
<div class="gamut-ciede2000-fit" style="
  --gamut-c2k-l: 55;
  --gamut-c2k-c: 110;
  --gamut-c2k-h: 40;
  background: var(--gamut-out);
"></div>
```

- Writes `--gamut-out` only; read the mapped L and C with `lch(from var(--gamut-out) l c h)`.

### `.gamut-extract-24`

Reads `--gamut-in` and writes 0 to 255 integers `--gamut-r`, `--gamut-g` and `--gamut-b` on children (and on the element where `if()` parses). In `dist/gamutant-analysis.css`.

```html
<div class="gamut-extract-24" style="--gamut-in: rgb(210 90 45)">
  <span style="background: rgb(var(--gamut-r) var(--gamut-g) var(--gamut-b))"></span>
</div>
```

### `.gamut-delta-e`

Color difference between `--gamut-de-a` and `--gamut-de-b`, writing CIEDE2000 (`--gamut-de2000`), OkLab ΔE (`--gamut-deok`) and CIE76 (`--gamut-de76`) on children (and on the element where `if()` parses). As a function, `--gamut-delta-e(a, b, metric)` picks `de2000`, `ok` or `76`. In `dist/gamutant-analysis.css`.

```html
<div class="gamut-delta-e" style="
  --gamut-de-a: #1a73e8;
  --gamut-de-b: #e11d48;
"><div style="width: calc(var(--gamut-de2000) * 1px)"></div></div>
```

### `.gamut-readable-text`

A text color that reads on an opaque background: the background's color mixed toward black or white to a WCAG 2 contrast ratio of 4.5, the continuous adjustment [#5153](https://github.com/w3c/csswg-drafts/issues/5153) asked for (deferred), as a tint or shade: its OkLCh chroma falls, and toward white its hue turns too (pure blue's by 20°). Beside another part on one element, `--gamut-bg: var(--gamut-out)` reads that part's color. On a gradient of light colors read its darkest end, of dark ones its lightest; colors between can contrast less. In `dist/gamutant-contrast.css`.

```html
<p class="gamut-readable-text" style="
  --gamut-bg: #3399ff;
  background: var(--gamut-bg);
  color: var(--gamut-text);
">Text</p>
```

- `--gamut-ratio` sets another ratio. Where no color reaches it, the text is white or black, whichever contrasts more, or with the inputs below, their start or end.
- `--gamut-readable-from` starts from your text color instead, and `--gamut-readable-to` ends at another than white or black.

### `.gamut-contrast-color`

Picks a background's text color from up to six, as `contrast-color()` does ([CSS Color 6](https://drafts.csswg.org/css-color-6/#colorcontrast)): the first to reach `--gamut-ratio`, else white or black; with no ratio, the one that contrasts most. The ratio is WCAG 2's, as Color 6's `wcag2` names it. With one color in, CSS Color 5's own `contrast-color()` already ships in all three engines (it picks by WCAG 2's ratio there too, though [CSS Color 5 §8](https://drafts.csswg.org/css-color-5/#contrast-color) advises against that ratio alone). In `dist/gamutant-contrast.css`.

```html
<p class="gamut-contrast-color" style="
  --gamut-bg: wheat;
  --gamut-try-1: sienna;
  --gamut-try-2: darkgreen;
  --gamut-ratio: 4.5;
  background: var(--gamut-bg);
  color: var(--gamut-text);
">Text</p>
```

### `.gamut-apca-text`

Adjusts `--gamut-fg` against `--gamut-bg` to reach APCA `--gamut-lc` (default 60) under Machado 2009 color-vision deficiency at `--gamut-severity` (0 to 1), writing `--gamut-text`. In `dist/gamutant-contrast.css`.

```html
<p class="gamut-apca-text" style="
  --gamut-bg: #12161e;
  --gamut-fg: #eb2d2d;
  --gamut-lc: 75;
  --gamut-severity: 1;
  background: var(--gamut-bg);
  color: var(--gamut-text);
">Text</p>
```

### `.gamut-wcag-cvd`

Adjusts `--gamut-fg` against `--gamut-bg` to reach WCAG 2.1 `--gamut-ratio` (default 4.5) under Machado 2009 color-vision deficiency at `--gamut-severity` (0 to 1), writing `--gamut-text`. In `dist/gamutant-contrast.css`.

```html
<p class="gamut-wcag-cvd" style="
  --gamut-bg: #12161e;
  --gamut-fg: #eb2d2d;
  --gamut-ratio: 4.5;
  --gamut-severity: 1;
  background: var(--gamut-bg);
  color: var(--gamut-text);
">Text</p>
```

### `.gamut-brand-repair`

Shifts `--gamut-in` in lightness and hue to meet APCA `--gamut-lc` against `--gamut-bg` and stay at least `--gamut-sep` apart from `--gamut-peer` in OkLab under `--gamut-severity`. Writes `--gamut-out`, plus `--gamut-dl` and `--gamut-dh` on children (and on the element where `if()` parses). In `dist/gamutant-contrast.css`.

```html
<div class="gamut-brand-repair" style="
  --gamut-bg: #ffffff;
  --gamut-in: #22c55e;
  --gamut-peer: #eab308;
  --gamut-lc: 60;
  --gamut-sep: 0.16;
  background: var(--gamut-out);
"></div>
```

### `.gamut-theme-solve`

Adjusts `--gamut-fg` and `--gamut-bg` together to reach APCA `--gamut-lc` under `--gamut-severity`, writing `--gamut-fg-out` and `--gamut-bg-out`. In `dist/gamutant-contrast.css`.

```html
<div class="gamut-theme-solve" style="
  --gamut-fg: rgb(235 88 68);
  --gamut-bg: rgb(142 54 58);
  --gamut-lc: 75;
  color: var(--gamut-fg-out);
  background: var(--gamut-bg-out);
">Pair</div>
```

### `.gamut-cvd-sim`

Simulates color-vision deficiency (Machado, Oliveira and Fernandes 2009) on `--gamut-in` using `.gamut-cvd-sim-deutan`, `.gamut-cvd-sim-protan`, `.gamut-cvd-sim-tritan` (or `--gamut-cvd` on an ancestor) at `--gamut-severity` (0 to 1), writing `--gamut-out`. In `dist/gamutant-contrast.css`.

```html
<div class="gamut-cvd-sim gamut-cvd-sim-protan" style="
  --gamut-in: #ff3344;
  --gamut-severity: 1;
  background: var(--gamut-out);
"></div>
```

### `.gamut-contrast-score`

Contrast between `--gamut-fg` and `--gamut-bg`, writing WCAG 2.2 ratio (`--gamut-wcag`, 1 to 21) and APCA W3 score (`--gamut-apca`, -108 to 106) on children (and on the element where `if()` parses). As a function, `--gamut-contrast-score(fg, bg, metric)` picks `wcag` or `apca`. In `dist/gamutant-contrast.css`.

```html
<div class="gamut-contrast-score" style="
  --gamut-fg: #1a73e8;
  --gamut-bg: #ffffff;
"><div style="width: calc(var(--gamut-wcag) * 10px)"></div></div>
```

### `.gamut-spectral-mix`

Mixes two pigments (`--gamut-pigment-1`, `--gamut-pigment-2`, weights `--gamut-weight-1`, `--gamut-weight-2`) through Jakob and Hanika spectral upsampling and Kubelka-Munk, writing `--gamut-out`. In `dist/gamutant-spectral.css`.

```html
<div class="gamut-spectral-mix" style="
  --gamut-pigment-1: #002185;
  --gamut-pigment-2: #fcd200;
  --gamut-weight-1: 1;
  --gamut-weight-2: 1;
  background: var(--gamut-out);
"></div>
```

### `.gamut-paint-unmix`

Finds Kubelka-Munk pigment weights for `--gamut-in` from four base paints `--gamut-p1` to `--gamut-p4`, writing `--gamut-out` and `--gamut-w1` to `--gamut-w4` on children (and on the element where `if()` parses). In `dist/gamutant-spectral.css`.

```html
<div class="gamut-paint-unmix" style="
  --gamut-in: rgb(126 62 128);
  background: var(--gamut-out);
"></div>
```

### `.gamut-lut-filmic`, `.gamut-lut-cine`, `.gamut-lut-kodak`

3D `.cube` LUTs (ACES Filmic, Cinematic Teal-Orange, Cinema Print) by tetrahedral interpolation. Reads `--gamut-lut-r`, `--gamut-lut-g`, `--gamut-lut-b` and writes `--gamut-out` plus `--gamut-lut-out-r`, `--gamut-lut-out-g`, `--gamut-lut-out-b`. In `dist/gamutant-spectral.css`.

```html
<div class="gamut-lut-filmic" style="
  --gamut-lut-r: 0.75;
  --gamut-lut-g: 0.4;
  --gamut-lut-b: 0.2;
  background: var(--gamut-out);
"></div>
```

- For the 65 × 65 × 65 cine table, use `.gamut-lut-cine-65`. For custom `.cube` files, use `compileCubeLut` from `gamutant.css/compiler/icc`.

### `.gamut-relight`

Relights `--gamut-in` under six CIE illuminants (`.gamut-relight-a`, `.gamut-relight-d50`, `.gamut-relight-d65`, `.gamut-relight-fl2`, `.gamut-relight-fl11`, `.gamut-relight-ledb1`, or `--gamut-illuminant` on an ancestor) using Mallett and Yuksel 2019 reflectance spectra. In `dist/gamutant-spectral.css`.

```html
<div class="gamut-relight gamut-relight-fl11" style="
  --gamut-in: #c86432;
  background: var(--gamut-out);
"></div>
```

- Eye-adapted to D65 by default; add `.gamut-relight-camera` for an unadapted camera view.

### `.gamut-kelvin`

Color of a blackbody at `--gamut-temp` (1,000 to 25,000 K, default 6500) with `--gamut-duv` tint (-0.05 to 0.05, default 0), writing `--gamut-out` in `xyz-d65`. In `dist/gamutant-spectral.css`.

```html
<div class="gamut-kelvin" style="
  --gamut-temp: 3200;
  --gamut-duv: 0.005;
  background: var(--gamut-out);
"></div>
```

### SVG and CSS filters (`filters/`)

Filters for images and video live under `filters/` (`import "gamutant.css/filters";` or link `dist/filters/filters.css`) with three `<svg>` sprites: [dist/filters/photo.svg](dist/filters/photo.svg), [dist/filters/dither.svg](dist/filters/dither.svg) and [dist/filters/grade-live.svg](dist/filters/grade-live.svg).

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/gamutant.css@0.0.2/filters/filters.css">
```

- **Photo and accessibility (`dist/filters/photo.svg`)**: `.gamut-photoreceptor`, `.gamut-detail-pyramid`, `.gamut-film-kodak`, `.gamut-scielab-diff`, `.gamut-video-caption` (with `.gamut-video-caption-ink`), `.gamut-daltonize` (`.gamut-daltonize-protan`, `.gamut-daltonize-tritan`), `.gamut-pigment-glaze` (`--gamut-glaze`), `.gamut-soft-proof` / `.gamut-soft-proof-warn` (`--gamut-proof-warn`), `.gamut-white-balance` (`.gamut-white-balance-tungsten`, `.gamut-white-balance-warm`, `.gamut-white-balance-cloudy`, `.gamut-white-balance-shade`), `.gamut-aces-tone` (`.gamut-aces-tone-low`, `.gamut-aces-tone-high`), `.gamut-split-tone` (`--gamut-shadows`, `--gamut-highlights`), `.gamut-shadow-lift` / `.gamut-shadow-lift-highlight`, `.gamut-vibrance` (`.gamut-vibrance-strong`, `.gamut-vibrance-muted`), `.gamut-dehaze`, `.gamut-luma-curve` / `.gamut-luma-curve-tint` (`--gamut-tint`), `.gamut-false-color`.
- **Halftone and dithering (`dist/filters/dither.svg`)**: `.gamut-dither` (8×8 Bayer dither) and `.gamut-dither-halftone` (CMY halftone).
- **Live matrix grading and relighting (`dist/filters/grade-live.svg`)**: `.gamut-grade-live` (`--gamut-grade-row-r`, `--gamut-grade-row-g`, `--gamut-grade-row-b`, `--gamut-gain`), `.gamut-affine-live` (`--gamut-m00`, `--gamut-m01`, `--gamut-m02`, `--gamut-m10`, `--gamut-m11`, `--gamut-m12`, `--gamut-m20`, `--gamut-m21`, `--gamut-m22`, `--gamut-b0`, `--gamut-b1`, `--gamut-b2`), and `.gamut-relight-live` (`--gamut-light-az`, `--gamut-light-el`, `--gamut-light-r`, `--gamut-light-g`, `--gamut-light-b`).
- **CSS shaders without SVG (`dist/filters/shaders.css`)**: link `dist/filters/shaders.css` (`import "gamutant.css/shaders"`), set `--gamut-img` to an image URL, and add `.gamut-css-gain` (`--gamut-gain`, `--gamut-gain-r`, `--gamut-gain-g`, `--gamut-gain-b`), `.gamut-css-grade` (`--gamut-bias`, `--gamut-bias-r`, `--gamut-bias-g`, `--gamut-bias-b`), `.gamut-css-split-tone` (`--gamut-shadows`, `--gamut-highlights`, `--gamut-split-amt`), `.gamut-css-tint` (`--gamut-tint`), `.gamut-css-vibrance` (`--gamut-vibrance`), `.gamut-css-desat` (`--gamut-desat`), `.gamut-css-hue`, `.gamut-css-overlay`, `.gamut-css-hard-light`, `.gamut-css-grade-full` (`--gamut-mask-alpha`), or `.gamut-css-swizzle-g`.
- **Scoping**: set filter inputs on an ancestor shared by the `<svg>` sprite and the filtered element so `<feFlood>` inherits them. To namespace filter IDs across multiple roots or Shadow DOM, generate matching pairs with `filtersSvg({ group, idPrefix })` and `filtersCss({ group, idPrefix })` from `gamutant.css/compiler/filters`.

## Browsers

Measured 2026-12-03, headless: Chrome 158, WebKit 26.4, Firefox 161.

The classes run in all three, the functions only in Chrome 158. Firefox 161 doesn't read a percentage in `--gamut-mix-pct-1` to `--gamut-mix-pct-6`: write `40`, not `40%`. Some colors follow an engine's bugs: `.gamut-color-mix` in Chrome 158; `.gamut-color-layers` in WebKit 26.4; `.gamut-color-mix` in Firefox 161. `currentColor` as the input of `.gamut-okhsl-from`, `.gamut-color-extract` and `.gamut-color-equal` doesn't work in any of the three (transparent; every channel 0; 0 for two equal colors), nor of `.gamut-palette-step` in Chrome 158 and WebKit 26.4: write the color out. Given `currentColor` itself, `.gamut-okhsl-from`, `--gamut-okhsl-from()` and `--gamut-palette-step()` give transparent at once in Chrome 158; in Firefox 161, and given a color built from `currentColor`, they slow the page's load. `npm run browsers` fetches all but Firefox 161, the machine's own.

In WebKit 26.4 and Firefox 161, `.gamut-palette-step` at tone 99 tells a yellow seed by its parent's `--gamut-in`, so a step with a seed of its own under a parent with another can be 41/255 off: set the seed on the parent.

WebKit 26.4 decodes a negative channel in `rec2020` or `prophoto-rgb` as zero. Use XYZ or linear sRGB when the input can leave the gamut.

## Build

The optional build-time compiler lives under `gamutant.css/compiler` (subpaths: `syntax`, `sheet`, `icc`, `spectral`, `filters`, `ir` and `experimental`). The stylesheets it writes run with no JavaScript at runtime.

A color network takes coefficient rows in output order. Each row has one weight per input channel. This example swaps red and blue in linear sRGB; put the returned CSS in your stylesheet and read `--gamut-out` on `.swap`.

```js
import { compileColorMlp } from "gamutant.css/compiler/ir";

const { css } = compileColorMlp({
  name: "swap",
  layers: [{ weights: [[0, 0, 1], [0, 1, 0], [1, 0, 0]] }]
});
```

### Running the checks

```sh
git clone https://github.com/noscripting/gamutant
cd gamutant
npm install
npm run browsers
npm test
```

`npm run browsers` downloads the builds in [Browsers](#browsers), once. `npm test` runs every check, four at a time, in a few minutes, and ends with `77 of 77 checks pass`; a check that fails prints its last lines and the run exits 1. A line marked `FAIL (known: …)` inside a passing check is a limit [Browsers](#browsers) states.

To run some checks, name them as the run prints them: `node test/run.mjs material okhsl`. `ENGINES=` with one or more engine names as the run prints them, comma-separated, runs them in those engines only.

Each of the 75 browser checks reads what the builds in [Browsers](#browsers) compute from the sheets and compares it with a reference written apart from the sheet: Color.js for CSS Color 4's conversions and gamut mapping, the drafts' own pseudocode and sample code, Björn Ottosson's `ok_color.h` for Okhsl and Okhsv, material-color-utilities for palette steps and spectral.js for paint mixing. Each prints its worst error. A web-platform-tests reftest for each part runs beside them. [test/README.md](test/README.md) lists every reference and its version. Two more run without a browser: `test/build-check.mjs` builds the sheet and its parts again in memory and fails on any byte that differs from the files committed, and `test/constants-check.mjs` checks published matrices, observer weights and trained coefficient rows to their printed digits.

### Building the sheet

`npm run build` writes `gamutant.css`, the split sheets, `dist/fn/gamutant-fn.css`, `dist/parts/`, `filters/` and `dist/compiler/` from `build/`, the same bytes as published: `src/build.mjs` builds the sheets from `src/modules/`, `src/parts.mjs` cuts them into parts and writes `filters/`, and `src/build-compiler.mjs` bundles the compiler. `build/registry.mjs` lists every part with its source, function form, credits and checks. The modules' comments say how each part computes in CSS: a gamut test held in a color's alpha, a distance as a mix with a color's negation, the searches' steps written out one after another.
