# gamutant: tutorial

You build one page: a vivid green fitted to the screen, text that reads on it, and five tones of it, lighter and darker.

## Before you start

- A browser. This page is checked in Chrome 158, WebKit 26.4 and Firefox 161.
- `gamutant.css`, `dist/contrast.css` and `dist/mix.css` from this repository, in a new folder: the core fits colors, the second picks text colors, the third has the tones.
- A new file in that folder, `page.html`.

## 1. Link the sheets

Write the page's start, with the sheets linked and a few styles of your own:

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>A green that fits</title>
<link rel="stylesheet" href="gamutant.css">
<link rel="stylesheet" href="dist/contrast.css">
<link rel="stylesheet" href="dist/mix.css">
<style>
  body { font: 18px/1.5 system-ui, sans-serif; margin: 2rem; }
</style>
```

Open it in the browser. The page is empty: the sheets do nothing until an element asks for a part by its class.

## 2. Fit a vivid color to the screen

`oklch(0.7 0.3 150)` is a green past what most screens show. A browser paints it by clipping each channel, which moves
its hue: on an sRGB screen it paints `#00CB00`. The class `.gamut-fit-screen` maps it the way CSS Color 4's text describes: it lowers
the chroma at the color's own lightness and hue until a clip would move it less than the eye can tell, then clips, and
writes the result to `--gamut-out`.

Add a style for the box, and the box:

```html
<style>
  .gamut-fit-screen { background: var(--gamut-out); padding: 1.5rem; border-radius: 12px; }
</style>
<div class="gamut-fit-screen" style="--gamut-in: oklch(0.7 0.3 150)">
</div>
```

Reload. On an sRGB screen the box is `#00C248`, a little darker and bluer than the clipped green, and nearer the hue you asked for (147°
against the clip's 142°, for 150°). On a Display P3 screen it is mapped to P3, which holds more of it.

## 3. Add text that reads on it

The class `.gamut-readable-text` makes a text color from a background: the background's own green, mixed toward black or white
until it reaches a WCAG 2 contrast ratio. It reads `--gamut-bg` and `--gamut-ratio` (4.5 unless you set it: set it on an ancestor,
as a page's `prefers-contrast` rule does, and every `.gamut-readable-text` below takes it) and writes `--gamut-text`.

Put a paragraph inside the box, so it inherits the box's `--gamut-out`:

```html
<style>
  .gamut-readable-text { color: var(--gamut-text); margin: 0; }
</style>
<div class="gamut-fit-screen" style="--gamut-in: oklch(0.7 0.3 150)">
  <p class="gamut-readable-text" style="--gamut-bg: var(--gamut-out)">A green past sRGB, fitted to the screen.</p>
</div>
```

Reload. The text is a dark green, `#004815`, at 4.55:1 on the box. The paragraph reads the box's `--gamut-out`, which it
inherits. The two parts could also share the box, `class="gamut-fit-screen gamut-readable-text"`, since they write different results.

## 4. Make five tones

The class `.gamut-palette-step` makes one tone per element, from light to dark down a list: Material 3's tonal palette of the
color. Each step reads the list's `--gamut-in` and its own place in the list, and writes `--gamut-out`.

```html
<style>
  ul { display: flex; gap: 6px; padding: 0; list-style: none; }
  .gamut-palette-step { flex: 1; height: 48px; border-radius: 6px; background: var(--gamut-out); }
</style>
<ul style="--gamut-in: oklch(0.7 0.3 150)">
  <li class="gamut-palette-step"></li><li class="gamut-palette-step"></li><li class="gamut-palette-step"></li><li class="gamut-palette-step"></li><li class="gamut-palette-step"></li>
</ul>
```

Reload. Five greens run from `#C6FFC5` to `#002107`, tones 95, 73.75, 52.5, 31.25 and 10 of the green's HCT hue (Material's, not OkLCh's), each with the
green's chroma or the most sRGB holds at its tone. Add or remove an item and the steps spread again over the new count. To
give a step a tone of your own, Material's 40 or a tone you print on it, set `--gamut-tone: 40` on that item.

## 5. Keep the same hex on every screen

The box maps to the screen it is on, so a Display P3 screen shows a different green than an sRGB one. To get the
same `#00C248` everywhere, name the target gamut on an ancestor, here the root:

```html
<style>
  :root { --gamut-target: srgb; }
</style>
```

The whole page, as it ends:

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>A green that fits</title>
<link rel="stylesheet" href="gamutant.css">
<link rel="stylesheet" href="dist/contrast.css">
<link rel="stylesheet" href="dist/mix.css">
<style>
  :root { --gamut-target: srgb; }
  body { font: 18px/1.5 system-ui, sans-serif; margin: 2rem; }
  .gamut-fit-screen { background: var(--gamut-out); padding: 1.5rem; border-radius: 12px; }
  .gamut-readable-text { color: var(--gamut-text); margin: 0; }
  ul { display: flex; gap: 6px; padding: 0; list-style: none; }
  .gamut-palette-step { flex: 1; height: 48px; border-radius: 6px; background: var(--gamut-out); }
</style>
<div class="gamut-fit-screen" style="--gamut-in: oklch(0.7 0.3 150)">
  <p class="gamut-readable-text" style="--gamut-bg: var(--gamut-out)">A green past sRGB, fitted to the screen.</p>
</div>
<ul style="--gamut-in: oklch(0.7 0.3 150)">
  <li class="gamut-palette-step"></li><li class="gamut-palette-step"></li><li class="gamut-palette-step"></li><li class="gamut-palette-step"></li><li class="gamut-palette-step"></li>
</ul>
</html>
```

Reload. The box is `#00C248` and the five tones the same on every screen. Read in script, `getComputedStyle()` gives the box's color in linear light, `color(srgb-linear …)`: the same color, written another way, not a hex. The text is worked out for the screen it is on, so it could differ on a wide-gamut one; here it is `#004815` on an sRGB screen and on a Display P3 one alike.

## 6. Read a color channel as a number in 0 frames

`.gamut-color-extract` reads every channel of a color to 24 bits in style alone (`dist/parts/color-extract.css`, 7.2 KB gzipped). When you only need one channel as a number (for a bar width, an opacity, or a layout rule) and want a ~20-line companion with zero `@container style()` rules, `shape-outside` + anchor positioning + `100cqw / 1px` extracts any channel to 13 bits in 0 frames and updates synchronously when `--c` changes (checked in Chrome 158, WebKit 26.4 and Firefox 161):

```html
<style>
  @property --c  { syntax: '<color>';  inherits: true; initial-value: #00C248; }
  @property --hi { syntax: '<number>'; inherits: true; initial-value: -1; }
  @property --l  { syntax: '<number>'; inherits: true; initial-value: -1; }
  .bit { position: relative; width: 300px; height: 20px; }
  .src { position: relative; width: 300px; height: 20px; font-size: 0; line-height: 20px; }
  .src::before { content: ""; float: left; width: 256px; height: 20px; shape-image-threshold: 0.5; }
  .hi > .src::before {
    shape-outside: linear-gradient(to right,
      oklab(from var(--c) 0 0 0 / calc(0.5 + 0.5 * (round(down, l * 32) + 0.5) / 32)),
      oklab(from var(--c) 0 0 0 / calc(0.5 * (round(down, l * 32) + 0.5) / 32)));
  }
  .lo > .src::before {
    shape-outside: linear-gradient(to right,
      oklab(from var(--c) 0 0 0 / calc(0.5 + 0.5 * mod(l * 32, 1))),
      oklab(from var(--c) 0 0 0 / calc(0.5 * mod(l * 32, 1))));
  }
  .hi > .src::after { content: ""; display: inline-block; width: 1px; height: 1px; vertical-align: top; anchor-name: --tok-h; }
  .lo > .src::after { content: ""; display: inline-block; width: 1px; height: 1px; vertical-align: top; anchor-name: --tok-l; }
  .pos { position: absolute; position-area: left; width: 100%; height: 1px; }
  .hi > .pos { position-anchor: --tok-h; }
  .lo > .pos { position-anchor: --tok-l; }
  .cq { width: 100%; height: 1px; container-type: inline-size; }
  .hi-val { --hi: calc(100cqw / 1px); }
  .l-out { --l: calc((round(down, round(var(--hi)) / 8) + round(100cqw / 1px) / 256) / 32); }
</style>
<div style="--c: #00C248">
  <div class="bit hi"><div class="src"></div><div class="pos"><div class="cq"><div class="hi-val">
    <div class="bit lo"><div class="src"></div><div class="pos"><div class="cq"><i class="l-out"></i></div></div></div>
  </div></div></div></div>
</div>
```

On `#00C248`, `.l-out` computes `--l` to `0.709` (OkLab lightness); changing `--c` to `#004815` updates `--l` synchronously to `0.350` in the same frame.

## 7. Compose stages on one element, call `@function`s, or grade an image

`gamutant.css` also includes `.gamut-pipe`, a 2-stage runtime mux (`--gamut-op-1`, `--gamut-op-2` across 8 built-in operations, 64 combinations, `--gamut-in` to `--gamut-out`) that composes on one element with any Bank `t` text or contrast part such as `.gamut-readable-text` with zero wrapper markup and zero `@function` calls:

```html
<button class="gamut-pipe gamut-readable-text"
        style="--gamut-in: oklch(0.75 0.35 145); --gamut-op-1: adapt-d50; --gamut-op-2: fit-srgb; --gamut-bg: var(--gamut-out); background: var(--gamut-out); color: var(--gamut-text)">
  Adapted, fitted, readable
</button>
```

Where native CSS `@function` parses, link `dist/fn.css` (`import "gamutant.css/fn"`) to call any of the 47 `--gamut-*()` functions directly without class markup (`background: --gamut-fit-screen(oklch(0.75 0.35 145), srgb)`). For pure-CSS image grading with zero `<svg>` sprites, link `dist/filters/shaders.css` (`import "gamutant.css/shaders"`), set `--gamut-img: url(...)`, and add a shader class such as `.gamut-css-grade` or `.gamut-css-split-tone`.

### Keeping hover and layout restyles fast

Heavy solvers compute their custom properties during style recalculation. Two layout patterns keep unrelated hover, `opacity`, or state updates near zero cost across Chrome 158, WebKit 26.4, and Firefox 161:

- **Prefer stylesheet rules over inline `style=""` for inputs on elements whose `opacity` changes.** Moving `--gamut-in` from inline `style` to a class or attribute selector keeps the matched-properties cache warm on `opacity` toggles (measured at 1.04 µs/element against 69.53 µs inline on a 12-stage color chain).
- **Split compute parent from interactive child when mutating unrelated custom properties or `z-index`.** Because `--gamut-out` and `--gamut-text` inherit, placing the gamutant class on a wrapper and applying hover classes or unrelated `--*` mutations on its child avoids recomputing the color chain (measured at 2.08–2.60 µs per element across all three engines).

When updating 200 swatches from script, a class toggle gave Chrome 158 all 200 matched-properties cache hits on the warmed update. Replacing each complete inline style with `setAttribute('style', text)` gave 199 hits. Changing one property with `style.setProperty()` gave zero. The attribute replacement used 4.53 million tracked style instructions, compared with 3.58 million for the property change. Preserve the other declarations when replacing the inline style. 200-swatch measurements

Keep repeated swatches off a container with many valued style queries when a class can select the same rules. In Chrome 158, increasing both sibling count (1–64) and rule count (1–16) added about 8,154 tracked instructions per extra sibling–rule pair in the measured grid. Style-query measurements

## Next

- [CSS Color 4 §14: Gamut Mapping](https://drafts.csswg.org/css-color-4/#gamut-mapping)
