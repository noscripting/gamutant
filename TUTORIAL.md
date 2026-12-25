# gamutant: tutorial

You build one page: a vivid green fitted to the screen, text that reads on it, and five tones of it, lighter and darker.

## Before you start

- A browser. This page is checked in Chrome 159, WebKit 27.2 and Firefox 162.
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

`.gamut-color-extract` reads x, y and z to 18 bits of the largest one (3.9e-6 of it; an 8-bit sRGB color exactly) in style alone (`dist/parts/color-extract.css`, 7.2 KB gzipped). When you only need one channel as a number (for a bar width, an opacity, or a layout rule) and want a ~20-line companion with zero `@container style()` rules, `shape-outside` + anchor positioning + `100cqw / 1px` extracts any channel to 13 bits in 0 frames and updates synchronously when `--c` changes (checked in Chrome 159, WebKit 27.2 and Firefox 162):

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

When you need all the bits of x, y and z in the supported range, build the reader once.
`compileShapeExtract()` returns a sheet and its markup. Fifteen CSS floats read the
three coordinates at 32-bit precision for exponents from −63 through 63.
Alpha uses 24-bit fixed point, so it can differ in the last digits.
The reader uses no `@container` rule (17,274 B, 1,175 B Brotli).

```js
import { compileShapeExtract } from 'gamutant.css/compiler/sheet';
const { css, markup } = compileShapeExtract();
const html = `<style>${css}</style>
<div class="gamut-shape-extract" style="--gamut-in: oklch(0.7 0.2 40)">${markup('<p>…</p>')}</div>`;
```

The `<p>` gets `--gamut-x`, `--gamut-y`, `--gamut-z` and `--gamut-alpha`. Two costs come with the bits. A distinct color takes 1.4 ms against 0.5 for `.gamut-color-extract` in Chrome 159, 8.4 against 1.0 in WebKit 27.2 and 1.4 against 0.14 in Firefox 162. And the `<p>` is laid out at the root's top left corner, outside the page's flow, so give the root the size its content needs.

### A table in a font

When the numbers are already on the page and the map is a table (a `.cube`, an ICC profile, or a solver you can afford to sample), `compileFontSolver()` puts the table in one variable font and lets the font engine interpolate it. Each output channel is one glyph whose advance varies over three axes, with one region a grid point; two advances are read as `1ch` and `1ic`, the third as the width of one glyph of text.

```js
import { compileFontSolver } from 'gamutant.css/compiler/font';
const { css, markup, bytes } = compileFontSolver({ cube: cubeText, name: 'film' });
const html = `<style>${css}</style>
<div style="--gamut-srgb-r: 0.2; --gamut-srgb-g: 0.5; --gamut-srgb-b: 0.8">${markup('<p>…</p>')}</div>`;
```

The `<p>` gets `--gamut-out`. The inputs are three numbers, since a font takes no color: by default the ones `.gamut-color-extract-read.gamut-extract-srgb` publishes, so the markup can sit inside that element, or name your own with `inputs`. A `.cube` comes out as its own trilinear value within a step of the font's scale (1/2040). `icc: bytes` samples a binary ICC profile's proof of sRGB. `preset: 'soft-proof'`, `'soft-proof-uncoated'` and `'soft-proof-newsprint'` sample `.gamut-soft-proof`'s solver, and there the table is the limit: the `soft-proof` preset, 13 points an axis on knots fitted to that press, is an 11.4 KB font and 0.8 of an 8-bit step from the solver on average, 10 at worst, where the solver creases at the press's gamut edge. `size` sets an even grid (9 points: 4.7 KB, 1.9 on average; 17: 24 KB, 0.6) and `knots` three lists of your own. What it buys is time: a distinct input costs 106 µs in Chrome 159, 156 in WebKit 27.2 and 78 in Firefox 162, against 1,386, 2,267 and 412 for `.gamut-soft-proof`. Use it for a swatch wall where a step or two is fine, and the part where the proof must hold. Two things to know. The read waits for the font: until `document.fonts.ready` the output is the fallback font's width. And what you put inside the reader descends from the element that carries the solver's font, so it keeps the page's font size, weight and style but not its family: pass `font: "'Your Family', sans-serif"` (the default is `system-ui, sans-serif`).

### A table in a filter

`compileLiveLut()` does the same for pixels instead of values: a 16-point table applied by an SVG filter whose input is `flood-color: var(--gamut-in)`, so the color is live and the style system computes nothing for it.

```js
import { compileLiveLut } from 'gamutant.css/compiler/shaders';
const proof = compileLiveLut({ preset: 'soft-proof' });   // or cube: cubeText, or lutFn: ([r, g, b]) => [r, g, b]
const html = proof.markup({ id: 'p1', style: '--gamut-in: rgb(200 60 40)' });
```

The `<svg>` paints a 128 px swatch of the table's value for that color, and repaints when `--gamut-in` changes on it. The swatch is always opaque: a color past sRGB is clipped to it first, a translucent color is read without its alpha, and a fully transparent one reads as black. `inputs: ['--a', '--b']` paints the table applied along a gradient between two colors. In Chrome 159, WebKit 27.2 and Firefox 162 the pixels are the table's trilinear value within 1.5 of an 8-bit step, the same bytes in all three. The table is the limit here too: 16 points of the soft-proof solver are 0.7 of a step from it on average and 5.6 at worst. Each swatch carries its own filter (a flood reads `var()` where the filter is, not where it is used), about 75 KB of markup, so this is for a handful of large previews, not a wall of chips.

The table can also come from a binary ICC profile (`icc: bytes`, with `intent` and `direction`), and two presets draw what the press cannot print instead of the proof: `soft-proof-alarm` lays a flag color over the input where the press's ΔE passes 1.5 (`alarm: { threshold, scale, color }`; `scale: 0` makes it a hard edge), and `soft-proof-heatmap` paints ΔE through a colormap. For a picture instead of a color there are two ways. `source: 'photo.png'` makes the filter read a still picture by address and `markup()` paints it graded, in all three engines. `source: true` grades the element the filter is put on, a live `<img>` or `<video>` of 128 px or less: put `filter()` in an `<svg width="0" height="0">` and `filter: url(#id); transform: translateZ(0)` on the element. The live filter uses a larger table so Firefox 162 can read the element too. The alarm, heatmap and Generic CMYK image checks used 262 to 296 KB of SVG before compression.

## 7. Compose stages on one element, call `@function`s, or grade an image

`.gamut-pipe` takes a color, applies two operations and writes `--gamut-out`. The same button
can read that result to pick its text color. Each stage takes one of eight colors that name
the operations. Use `var()` to read them.

```html
<button class="gamut-pipe gamut-readable-text"
        style="--gamut-in: oklch(0.75 0.35 145); --gamut-op-1: var(--gamut-op-tint); --gamut-op-2: var(--gamut-op-fit-srgb); --gamut-bg: var(--gamut-out); background: var(--gamut-out); color: var(--gamut-text)">
  Tinted, fitted, readable
</button>
```

Where native CSS `@function` parses, link `dist/fn.css` (`import "gamutant.css/fn"`) to call any of the 47 `--gamut-*()` functions directly without class markup (`background: --gamut-fit-screen(oklch(0.75 0.35 145), srgb)`). For pure-CSS image grading with zero `<svg>` sprites, link `dist/filters/shaders.css` (`import "gamutant.css/shaders"`), set `--gamut-img: url(...)`, and add a shader class such as `.gamut-css-grade` or `.gamut-css-split-tone`.

### Pick the operations when you build the sheet

If every pipe tints and then fits to sRGB, pick those two operations once. You can still change
`--gamut-in` and `--gamut-pipe-amount` on each button, on a parent or on hover.

```js
import { readFileSync } from 'node:fs'
import { compileSheet } from 'gamutant.css/compiler/sheet'

const bundleCss = readFileSync(new URL(import.meta.resolve('gamutant.css/all')), 'utf8')
const { css } = compileSheet('', {
  bundleCss,
  html: '<button class="gamut-pipe gamut-readable-text"></button>',
  specialize: { pipe: ['tint', 'fit-srgb'] }
})
```

Save `css` and link it on the page. You can drop both `--gamut-op-1` and `--gamut-op-2` from the
button. Changing them has no effect on this sheet. If only the first stage is fixed, use
`pipe: ['tint', null]`. The second stage still follows `--gamut-op-2` in the cascade.
Leave out `specialize` to keep both live. Vite takes the same option.

| Key in `specialize` | Example | What you fix across the sheet |
| --- | --- | --- |
| `pipe` | `['tint', 'fit-srgb']` | Each stage takes `pass`, `fit-srgb`, `fit-p3`, `hdr-reinhard`, `cvd-deutan`, `relight-a`, `tint`, `contrast-text` or a live `null` |
| `cvd-sim`, `daltonize` | `'protan'` | One of `protan`, `deutan`, `tritan`. Leave the key out for mixed weights |
| `adapt` | `['a', 'd75']` | Source and destination whites from `a`, `d50`, `d65`, `d75`, `e`, `fl2` |
| `color-mix` | `[37, null]` | One to six shares from 0 to 100. A `null` share takes its part of the remainder |
| `color-layers` | `2` | Last layer in use. Leave all later slots empty, including on ancestors |
| `contrast-color` | `2` | Only the first two candidate slots are in use. The background and contrast target still change |

When you write a function call in the CSS you compile, the arguments already tell the compiler
which choices are fixed. For example, `--gamut-cvd-sim(var(--ink), var(--gamut-protan), var(--level))`
keeps both the ink and severity live. It needs no entry in `specialize`.

### Keep a whole color live

If the color itself can change, put it in `color` and use `currentColor` as the input.
For example, give `compileSheet` this rule.

```css
.photo {
  color: var(--ink);
  background-color: --gamut-lut-filmic(currentColor);
}
```

Change `--ink` to any color. The browser has already parsed the filmic curve, and the only variable
it needs to read is `--ink`. This also works with the default calls for Cine, Kodak, adaptation, CVD
simulation and CAM16 viewing conditions, and with `--gamut-hdr-tone(currentColor, aces, 2, srgb)`.

### Change one number in a chain of colors

Let's take a red in Display P3, add some green, fit the color to sRGB with CAM16 and see how it would look in print.
We can do all that work when we build the stylesheet and still change the amount of green on the page.

```js
import { compileSheet } from 'gamutant.css/compiler/sheet'

const source = `
  .chip {
    --t: .35;
    background: --gamut-soft-proof(--gamut-cam16-fit(color(display-p3-linear 1 var(--t) 0)));
  }
  .chip:hover { --t: .77 }
`
const { css, syntax } = compileSheet(source, { paths: { '--t': [0, 1] } })
console.log(syntax.paths)
```

Save `css` as your stylesheet and give a button the class `chip`. Hover over it. The browser moves three
paused animations to a different point on their curves, one for each channel of the **final** color.
The page needs no JavaScript. To try another green, change the value of `--t` in the inspector.

Use a dedicated element. One rule owns its animations. Give `--t` a number in the declared range.
If the value can fall outside that range, set `guardPaths: true` beside `paths`.
This registers a private number for the input, clamps it to the interval and uses
the low end for invalid tokens. Keep the other inputs fixed, including the target gamut.
The curves approximate the colors you'd get
by compiling literal numbers. They can differ from the live solver. The compiler checks samples along the
range, so a very narrow change between samples can escape the check.

Look for `reason: 'compiled'` in the report. It gives the number of samples and the largest sampled channel
error in units of 1/255. If the expression needs another variable, changes too abruptly or costs less to
keep as is, you get the usual CSS. The same `paths` option works in the Vite and PostCSS plugins.

### Keeping hover and layout restyles fast

Heavy solvers compute their custom properties during style recalculation. Two layout patterns keep unrelated hover, `opacity`, or state updates near zero cost across Chrome 158, WebKit 26.4, and Firefox 161:

- **Prefer stylesheet rules over inline `style=""` for inputs on elements whose `opacity` or `transform` changes.** In Chrome 159, toggling a pre-seeded inline `opacity` or `transform` hits the incremental inline-style fast path and skips the element's registered property chain (measured at 0.3 ms across 400 elements on a 48-stage registered chain, against 1 ms in WebKit 27.2 and 11 ms in Firefox 162). Putting `--gamut-in` or any other `--*:` declaration inline on that element kills that fast path in Chrome 159 (16.3 ms, 54× slower). So do a dormant `transition` rule on the `.gamut-*` element (17 ms, 57× slower), an `<a href>` ancestor (16.1 ms), or mutating `z-index` instead of `opacity` (16 ms); WebKit 27.2 stays at 1 ms across all five. Put `--gamut-in` in a class or on a parent rule, and keep dormant `transition` declarations off heavy `.gamut-*` nodes.
- **Split compute parent from interactive child when mutating unrelated custom properties or `z-index`.** Because `--gamut-out` and `--gamut-text` inherit, placing the gamutant class on a wrapper and applying hover classes, `transition`, or unrelated `--*` mutations on its child avoids recomputing the color chain (measured at 2.08–2.60 µs per element across all three engines).

When updating 200 swatches from script, a class toggle gave Chrome 158 all 200 matched-properties cache hits on the warmed update. Replacing each complete inline style with `setAttribute('style', text)` gave 199 hits. Changing one property with `style.setProperty()` gave zero. The attribute replacement used 4.53 million tracked style instructions, compared with 3.58 million for the property change. Preserve the other declarations when replacing the inline style.

When many elements take the same input, write it once. One `--gamut-in` on their parent, or a class rule in a `<style>` whose text you replace, lets the engine work the chain out once and share the result. On 100 `.gamut-fit-screen` siblings a write costs 2.5 µs a sibling from the parent against 189 µs inline in Chrome 159, 5 against 343 in WebKit 27.2 and 5 against 80 in Firefox 162; on `.gamut-soft-proof`, 13 against 1,374, 25 against 2,190 and 18 against 393. Every part whose chain costs enough to measure shares this way. `.gamut-palette-step` does once its siblings take one `--gamut-tone` or `--gamut-step` in place of their position. Editing the rule in place through the CSSOM does not share in Chrome 159, which works every sibling out again (measured on a 40-step color chain).

#### Broadcasting inputs over large passive subtrees

When a wrapper sets `--gamut-in` or `--gamut-target` above a large block of passive children that never read it (a grid of cards, table cells, or decorative markup beside a few `.gamut-*` leaves), Chrome 159 walks and re-matches every direct child on each write. Wrap the passive subtree in one clean `display: contents` element with no `var()` reads and no `--*:` declarations of its own:

```html
<style>
  .theme-root { display: grid; grid-template-columns: repeat(20, 20px); --gamut-in: oklch(0.7 0.3 150); }
  .shim { display: contents; } /* no var() reads and no --*: declarations */
</style>
<div class="theme-root">
  <div class="shim">
    <!-- passive grid items + .gamut-* leaves -->
  </div>
</div>
```

Because `display: contents` generates no box, the grid layout stays identical and `--gamut-in` still reaches the `.gamut-*` leaves, while Chrome 159 drops the subtree onto its independent-inherited propagation path and skips selector matching on the passive nodes. On a 2,000-item grid, Chrome 159 dropped from 2,009 styled elements to 10 (533× fewer cascade instructions, ~5× faster updates). Do not put even a single unrelated `inherits: false` custom property on `.shim`: one inert `--tag: 1` reverts Chrome 159 to restyling all 2,010 elements. WebKit 27.2 and Firefox 162 produce the same colors and layout with no shim speedup.

Keep repeated swatches off a container with many valued style queries when a class can select the same rules. In Chrome 158, increasing both sibling count (1–64) and rule count (1–16) added about 8,154 tracked instructions per extra sibling–rule pair in the measured grid.

## Next

- [CSS Color 4 §14: Gamut Mapping](https://drafts.csswg.org/css-color-4/#gamut-mapping)
