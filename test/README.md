# The checks

Each check loads `gamutant-all.css` (every part; `gamutant.css`, the core, where a check's parts are all gamut mapping) in headless Chrome for Testing, WebKit and Firefox, reads what the browser computes, and compares
it with a reference written apart from the sheet:

- CSS Color 4's conversions and gamut mapping: Color.js 0.7.1, and the draft's own pseudocode for Ray Trace and
  EdgeSeeker (`ref/methods.mjs`, `vendor/edge-seeker.mjs`);
- CSS Color 4's gamut mapping as an engine paints it: Firefox with `layout.css.gamut-mapping.method` set to 1 (the
  binary search) and 2 (Ray Trace), off by default there and absent from Chrome and WebKit (`firefox-mapper-check.mjs`);
- the drafts' algorithms, written apart from the sheet: CSS Color 5's `color-mix()` and `alpha()` (`vendor/css-color/`),
  CSS Color 6's `contrast-color()`, CSS Easing 1 and 2, and Compositing 1's blend formulas; CSS Color HDR's sample code and
  its §5.1 examples;
- Okhsl and Okhsv: Björn Ottosson's `ok_color.h`, ported in doubles (`ref/okhsl.mjs`); the adaptive mapping: his gamut clipping code, transcribed (`ref/ottosson.mjs`);
- palette steps: material-color-utilities 0.4.0's tonal palettes (`data/material-palettes.json`);
- paint mixing: spectral.js 3.0.0;
- live transforms: 24 BabelColor chart patches integrated with the 1 nm CIE observer, the repository’s 17³ print-film emulation sampled by trilinear interpolation, and WCAG 2 relative luminance;
- live SVG grading: 256 sRGB byte triples under seven gain and matrix settings, compared in screenshots;
- the sheet's matrices, digit by digit, against their published values (`constants-check.mjs`).

Each check prints its cases and their worst error, and exits 1 on a fail. A known engine failure, counted in the check
itself, is printed as such and fails only when it gets worse. `wpt-check.mjs` writes `wpt/` with `wpt.mjs`,
a web-platform-tests reftest for each part, and runs them as WPT's runner does.

From a clone of this repository (the npm package holds the sheet and its part files, not `test/`):

```sh
npm install
npm run browsers
npm test
```

`npm run browsers` fetches Chrome for Testing 158 (with `curl`, and `unzip` on Linux) and Playwright's WebKit 26.4; Firefox is the machine's release
Firefox, which the checks need (on a machine without it, `ENGINES=Chrome,WebKit`). These are the builds the results
in README.md were measured in. Playwright's own Chromium (148) and Firefox
(150) are older, and some checks fail there.

`node test/cost.mjs gamutant-all.css gamutant-all.css fit-screen` measures a part's style cost (the two sheets side by side; any part it lists). `node test/fuzz-engines.mjs` runs a cross-engine fuzz: the same seeded inputs in
the three engines, compared with each other. `parts-check.mjs` holds each part file to the whole sheet's own text and
runs them all on one page in any order, twice, beside the sheet; `build-check.mjs` builds the sheet and its parts again
and fails on any byte that differs. Two results come from the source repository's own tools, not these: every check
run on each part's file alone, and the tally of requirements in compat.json.

A check's comment that names `QUIRKS.md` and an entry (Q3) means that engine bug, with its repro in `quirks/wpt/`. Some name files of the library's source repository that are not here: its requirements (`SPEC.md`, as G16 or H3, the ids `compat.json` carries), and the probes and tools a comment cites as where a number was measured.

`npm test` runs every check, four at a time. `node test/mapper-check.mjs` runs one; `ENGINES=WebKit` (or
`ENGINES=Chrome,Firefox`) narrows the engines, and `SHEET=` names another sheet to check (the reftests in `wpt/`
link `gamutant-all.css` itself). `CHROME=` and `FIREFOX=` name other
executables.
