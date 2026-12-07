// The test suite: every check against dist/all.css (every part) or gamutant.css (the core, where a check's parts
// are all gamut mapping), each in Chrome for Testing, WebKit and release Firefox (Playwright,
// through test/engines.mjs), four at a time (JOBS=n; 8 took 793 s against 433 s, and failed two timed checks). Prints each check's verdict lines and exits 1 when any check fails.
// Usage: npm test   (or node test/run.mjs [--node | --fast | name ...])
//   --node: zero-browser static & Node checks (~15 s)
//   --fast: high-signal static + 3-engine checks (plumb-gate, docs, build, arithmetic, constants, functions, syntax; ~35 s)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ENV, hung } from './hung.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const CHECKS = [
  ['gate', 'gate-check.mjs', [process.env.SHEET ?? '../gamutant.css', '--oracle', 'css', '--no-time', '--engine', 'all'], '.gamut-fit-screen: 2,855 colors, CSS Color 4 gamut mapping (Color.js 0.7.1)'],
  ['mapper', 'mapper-check.mjs', [], '.gamut-fit-screen and .gamut-screen-edge: WPT\'s 29, random colors, alpha, system colors', { QUICK: '1' }],
  ['fit-screen()', 'function-check.mjs', [], '--gamut-fit-screen(): .gamut-fit-screen as one CSS function, where @function parses'],
  ['functions', 'functions-check.mjs', [], 'every other part\'s function form against its class, where @function parses'],
  ['hard-colors', 'hard-colors-check.mjs', [], '.gamut-fit-screen on the colors that left 2/255 on 2026-11-27: dark blues, lightness 0 with chroma, Display P3\'s yellow-green cliff'],
  ['ends', 'ends-check.mjs', [], '.gamut-fit-screen at lightness 1 and 0 with chroma (CSS Color 4 §14.2.2), and just inside'],
  ['9449', 'issue-9449-check.mjs', [], '.gamut-fit-screen on the colors posted in csswg-drafts #9449, against Color.js'],
  ['firefox-mapper', 'firefox-mapper-check.mjs', [], '.gamut-fit-screen against Firefox\'s own CSS gamut mapping (layout.css.gamut-mapping.method = 1), painted; Firefox only'],
  ['currentColor', 'current-color-check.mjs', [], '.gamut-fit-screen and --gamut-fit-screen() on inputs built from currentColor, against Color.js, and their load time'],
  ['current parts', 'current-parts-check.mjs', [], '.gamut-current beside .gamut-screen-edge, .gamut-palette-step and .gamut-okhsl-from: an input built from currentColor against the part given the color written out, and after the color changes'],
  ['ottosson', 'ottosson-check.mjs', [], '.gamut-fit-screen\'s adaptive method to sRGB: Ottosson\'s own code, transcribed'],
  ['adaptive', 'adaptive-check.mjs', [], '.gamut-fit-screen and --gamut-fit-screen() with --gamut-method: adaptive (Ottosson\'s adaptive L0) to all five gamuts, against Color.js'],
  ['targets', 'targets-check.mjs', [], '.gamut-fit-screen and .gamut-screen-edge to rec2020, a98-rgb and prophoto-rgb (CSS Color 4 §14), against Color.js and the edge in doubles'],
  ['mappers', 'mappers-check.mjs', [], '--gamut-method: ray-trace and edge-seeker (Color.js raytrace, the spec\'s EdgeSeeker), and .gamut-screen-edge and .gamut-palette-step to rec2020, a98-rgb and prophoto-rgb'],
  ['drift', 'drift-check.mjs', [], '--gamut-method: how far each method moves the hue and lightness, as README.md says, to all five targets'],
  ['fit-gradient', 'fit-gradient-check.mjs', [], '.gamut-fit-gradient and --gamut-fit-gradient(): 9 OkLCh gradient stops, each mapped, against Color.js'],
  ['gradient-ease', 'gradient-ease-check.mjs', [], '.gamut-fit-gradient with --gamut-gradient-ease: stops at the eased fraction, against CSS Easing 1 and 2 in JS and Color.js'],
  ['gradient-space', 'gradient-space-check.mjs', [], '.gamut-fit-gradient\'s --gamut-gradient-space: the target\'s RGB space, the colors between stops inside the target there'],
  ['material', 'material-check.mjs', [], '.gamut-palette-step: Material 3\'s tonal palette (material-color-utilities 0.4.0), 983 steps'],
  ['mapping-hostile', 'mapping-hostile-check.mjs', [], 'the mapping parts on hostile inputs: currentColor under adaptive, none and powerless hues, grey seeds, hue keywords, huge chroma, --gamut-rel, --gamut-chroma-scale and --gamut-step'],
  ['readable-text', 'contrast-check.mjs', [], '.gamut-readable-text: WCAG 2 in the 8-bit paint'],
  ['readable-from', 'contrast-seed-check.mjs', [], '.gamut-readable-text with --gamut-readable-from and --gamut-readable-to: the search along the range, WCAG 2 in the 8-bit paint'],
  ['readable-wide', 'readable-wide-check.mjs', [], '.gamut-readable-text on a P3 screen: the ratio on the background as painted; on an sRGB screen, the results before the fix'],
  ['recipes', 'recipes-check.mjs', [], 'three recipes from the parts: --gamut-bg as the background color (#5292), semantic color pairs (#11199), a background that animates'],
  ['scale', 'scale-check.mjs', [], '.gamut-color-interpolate: Color.js mix()'],
  ['scale-none', 'scale-none-check.mjs', [], '.gamut-color-interpolate: none against the browser\'s color-mix()'],
  ['stops', 'stops-check.mjs', [], '.gamut-color-interpolate: two positions a stop and fixup against the browser\'s color-mix()'],
  ['hdr-color', 'hdr-color-check.mjs', [], '.gamut-hdr-color against CSS Color HDR §5.1 and its examples'],
  ['contrast-color', 'contrast-color-check.mjs', [], '.gamut-contrast-color: CSS Color 6 §2'],
  ['color-layers', 'layers-check.mjs', [], '.gamut-color-layers: Compositing 1, and the browser\'s own paint'],
  ['contrast-hostile', 'contrast-hostile-check.mjs', [], '.gamut-readable-text, .gamut-contrast-color, .gamut-color-layers: none, transparent, unset slots and ratios that aren\'t numbers'],
  ['okhsl', 'okhsl-check.mjs', [], '.gamut-okhsl: ok_color.h'],
  ['okhsl-from', 'okhsl-from-check.mjs', [], '.gamut-okhsl-from: ok_color.h both ways'],
  ['okhsv', 'okhsv-check.mjs', [], '.gamut-okhsv: ok_color.h\'s okhsv_to_srgb'],
  ['okhsl-coloraide', 'okhsl-coloraide-check.mjs', [], '.gamut-okhsl and .gamut-okhsv under --gamut-target: display-p3: ColorAide with #8659\'s published P3 constants'],
  ['okhsl-gamuts', 'okhsl-gamuts-check.mjs', [], '.gamut-okhsl, .gamut-okhsv, .gamut-okhsl-from and their functions under --gamut-target: display-p3 and rec2020: Ottosson\'s model run numerically for that gamut'],
  ['alpha', 'alpha-check.mjs', [], '.gamut-alpha: CSS Color 5 §4.10 on the spec model'],
  ['color-mix', 'color-mix-check.mjs', [], '.gamut-color-mix: CSS Color 5 §3.3, and Firefox\'s own; .gamut-device-cmyk: §6.1'],
  ['wpt-mix', 'wpt-mix-check.mjs', [], '.gamut-color-mix and syntax.mjs\'s color-mix() on WPT\'s color-computed-color-mix-function.html, 983 cases'],
  ['syntax', 'syntax-check.mjs', [], 'syntax.mjs: contrast-color(), color-mix() of 3 to 6, device-cmyk() and color-hdr() as the drafts write them, compiled onto the parts'],
  ['paint', 'paint-check.mjs', [], '.gamut-color-mix.gamut-mix-paint, and its function: spectral.js 3.0.0\'s mix() (#8715)'],
  ['mix-hostile', 'mix-hostile-check.mjs', [], '.gamut-color-mix, .gamut-color-interpolate, .gamut-alpha, .gamut-device-cmyk and their functions: hostile inputs (clamps, invalid percentages) and what the docs say they give'],
  ['rec2100', 'rec2100-check.mjs', [], '.gamut-rec2100-pq, -hlg, -linear: CSS Color HDR\'s sample code'],
  ['hdr-spaces', 'hdr-spaces-check.mjs', [], '.gamut-jzazbz, .gamut-jzczhz, .gamut-ictcp: round trip through CSS Color HDR\'s encoders'],
  ['two backgrounds', 'two-bg-check.mjs', [], 'a recipe for text over two stops: 4.5:1 on both, painted'],
  ['invalid', 'invalid-check.mjs', [], 'an input a part can\'t read: the parent\'s output, transparent, or its default, as SPEC.md\'s FL5 says'],
  ['share', 'share-check.mjs', [], 'two parts on one element: each part\'s outputs as alone, under every target and method; a text part reading --gamut-out on its own element'],
  ['small-parts', 'small-parts-check.mjs', [], '.gamut-light-dark: the element\'s own light-dark(); .gamut-color-equal: CSS Color 4 §12 (#13157) on Color.js; #11533\'s recipe on .gamut-color-extract'],
  ['extract', 'extract-check.mjs', [], '.gamut-color-extract: the engine\'s own x y z, and CSS Color 4\'s conversions'],
  ['color-mlp', 'css-mlp-check.mjs', [], 'three live color transforms against colorimetric, cube and WCAG references'],
  ['palette-gradient', 'palette-gradient-check.mjs', [], 'dynamic palettes, list-valued gradients and Hermite splines'],
  ['live-grade', 'live-grade-gpu-check.mjs', [], 'live sRGB gain and matrix pixels'],
  ['linear-lut', 'linear-lut-check.mjs', [], 'exact RGB and OkLab sample tables and split 2D addressing'],
  ['companions', 'companions-check.mjs', [], 'five promoted parts in the distributed sheets'],
  ['live-media', 'live-media-check.mjs', [], 'BT.2390 PQ EETF, single-child 20-bit ZCAM+CAM16, and seventeen 60 fps live GPU photo/video/accessibility filters'],
  ['colorimetry-parts', 'colorimetry-parts-check.mjs', [], '.gamut-icc-cmyk (FOGRA39 16-primary Demichel/Yule-Nielsen), .gamut-relight (Mallett-Yuksel 2019 6 illuminants + camera), and .gamut-kelvin (Planckian 1,000-25,000 K + Ohno Duv)'],
  ['v004-api', 'v004-api-check.mjs', [], '.gamut-cvd-sim, .gamut-adapt, .gamut-hct, .gamut-delta-e and .gamut-contrast-score across Chrome, WebKit and Firefox'],
  ['v003-core', 'v003-core-check.mjs', [], '0.0.3 core color: live-<color> LUTs, 6-paint KM, multi-gamut 3D GMA, .gamut-cam16-fit, wide-gamut HCT, and zero-SVG pure-CSS 3x3 shaders'],
  ['hdr-tone', 'hdr-tone-check.mjs', [], '.gamut-hdr-tone: live 3-channel HDR tone mapping (agx, bt2390, pbr-neutral, aces, ictcp, inv-pbr) across sRGB, Display P3 and Rec. 2020'],
  ['zcam-direct', 'zcam-direct-check.mjs', [], '.gamut-zcam, .gamut-surround, .gamut-dark-adapt, .gamut-hk-match, .gamut-cam16-vc and .gamut-hct-vc zero-child appearance models'],
  ['soft-proof', 'soft-proof-check.mjs', [], '.gamut-soft-proof: direct-<color> inverse FOGRA39/uncoated/newsprint CMYK separation, press soft-proofing, OOG alarm and 5th-ink ECG'],
  ['v004-shaders', 'v004-shaders-check.mjs', [], 'dist/filters/shaders.css: zero-SVG linear-light 3x3 matrix, Blender AgX, ACES filmic, zebra, ASC CDL, unsharp mask and daltonization'],
  ['stage-mux', 'stage-mux-check.mjs', [], '.gamut-target-fit same-element --gamut-target keyword dispatcher, .gamut-pipe-v2 64-combo stage mux and zero-child ::before 24-bit readback'],
  ['build', 'build-check.mjs', [], 'the build: dist/all.css, the six sheets cut from it, parts/, filters/ and functions.json written again in memory, byte for byte as committed'],
  ['gma-parts', 'gma-parts-check.mjs', [], '.gamut-minde-3d and .gamut-ciede2000-fit (0-frame 3D gamut mappers)'],
  ['solve-parts', 'solve-parts-check.mjs', [], '.gamut-extract-24, .gamut-apca-text, .gamut-wcag-cvd, .gamut-brand-repair, .gamut-theme-solve and .gamut-paint-unmix'],
  ['solve-projection', 'solve-projection-check.mjs', [], '.gamut-apca-text, .gamut-wcag-cvd, .gamut-brand-repair and .gamut-theme-solve on one element each, at load and after a change in place: APCA Lc, WCAG ratio and OkLab separation for the worst of four observers'],
  ['lut-spectral-photo', 'lut-spectral-photo-check.mjs', [], '.gamut-lut-filmic/-cine/-kodak and .gamut-spectral (+ Planckian & illuminants)'],
  ['lut-crush', 'lut-crush-check.mjs', [], '.gamut-lut-filmic, -cine, -cine-65 and -kodak with no font: live inputs against tetrahedral interpolation of each .cube text'],
  ['spectral-1nm', 'spectral-1nm-check.mjs', [], '401 measured wavelengths with zero fonts against the CIE sum'],
  ['paired-hyperblock', 'paired-hyperblock-check.mjs', [], 'two signed state registers with live inputs and a shared halt'],
  ['residual-lut', 'residual-lut-check.mjs', [], '65-cube cine trilinear interpolation and correction tile boundaries'],
  ['gpu-filters-v2', 'gpu-filters-v2-check.mjs', [], '.gamut-affine-live (26-prim signed +-2.0), .gamut-relight-live (19-prim 2x HDR), and compileOklab14 (14-bit sRGB/P3 + live gain)'],
  ['main-sync', 'main-sync-check.mjs', [], 'WebKit currentColor floor scaling, exact pow-corrected log floor, zero-PNG 14-bit Poisson/CNN/WHT filters, 2-row OKLab list-gradient, and oklab14 htmlBg'],
  ['substrate-v2', 'substrate-v2-check.mjs', [], '.gamut-pipe 4-slot @layer composition, standalone gamutant-fn.css, zero-SVG filters/shaders.css, and 69-prim 0-frame compilePixelFeedback()'],
  ['constants', 'constants-check.mjs', [], 'the sheet\'s matrices: each row of three products a row of a published matrix (Color.js 0.7.1\'s conversions, OkLab, Jzazbz, ICtCp, Compositing 1) to its digits'],
  ['spaces-hostile', 'spaces-hostile-check.mjs', [], 'the spaces parts on hostile inputs: none hues, alpha 0, angle hues, none and percentages, negative HDR channels'],
  ['twin-calibration', 'twin-calibration-check.mjs', [], 'test/ref/engine-twin.mjs + twin-eval.mjs: 40 cross-space, transfer, color-mix, math and @property hop expressions calibrated against live Chrome, WebKit and Firefox'],
  ['twin-shrink-node', 'twin-shrink.mjs', ['--self-test'], '3-engine twin guard, clamp, digit-precision shrinker and part fuzzer self-test (Node)'],
  ['tutorial', 'tutorial-check.mjs', [], 'TUTORIAL.md: every color and ratio it states, measured on its final page'],
  ['reftests', 'wpt-check.mjs', [], 'wpt/: every part as a WPT reftest'],
  ['bundles', 'parts-check.mjs', ['bundles'], 'the six sheets cut from dist/all.css: each the whole\'s own text with its parts, no name two of them hold written two ways, and every single, pair, and full-set combination painting as the whole sheet does'],
  ['parts', 'parts-check.mjs', [], 'dist/parts/: each part file the whole sheet\'s own text, and any order beside the others'],
];
const PRESETS = {
  '--node': ['build', 'constants', 'twin-shrink-node'],
  '--fast': ['build', 'constants', 'functions', 'syntax'],
};
const rawArgs = process.argv.slice(2);
const extraEnv = {};
let jobsOverride = 0;
const positionalArgs = [];
for (const a of rawArgs) {
  if (a.startsWith('--engines=')) extraEnv.ENGINES = a.slice('--engines='.length);
  else if (a.startsWith('--jobs=')) jobsOverride = +a.slice('--jobs='.length);
  else if (a === '--quick') extraEnv.QUICK = '1';
  else if (a === '--isolated') extraEnv.NOSCRIPTING_SHARED = '0';
  else if (a.startsWith('--sheet=')) extraEnv.SHEET = a.slice('--sheet='.length);
  else positionalArgs.push(a);
}
const only = positionalArgs.flatMap((a) => PRESETS[a] ?? [a]);
const todo = CHECKS.filter(([n]) => !only.length || only.includes(n));
const unknown = only.filter((n) => !CHECKS.some(([c]) => c === n));
if (unknown.length) { console.log(`FAIL no check named ${unknown.join(', ')}: presets are --node, --fast; flags are --engines=, --jobs=, --quick, --isolated, --sheet=; names are ${CHECKS.map(([n]) => n).join(', ')}`); process.exit(1); }
// a check past LIMIT seconds is stopped with its browsers (its own process group) and run once more: a browser can hang
// under load (paint, 6 s alone, sat 7 minutes in Chrome in a fresh copy's run, 2026-10-30). The slowest checks run alone,
// 2026-11-25 at a load average of 9 to 40: parts 796 s, gamut.fyi 260 s (at 300 both were stopped on every run that day)
const LIMIT = +(process.env.LIMIT ?? 1200);
// QUIRKS.md's checks read specs/css-color/, which a worktree holds as a link to the shared copy: Node resolves a link

const flags = (file) => (file.startsWith('../quirks/') ? ['--preserve-symlinks'] : []);
const once = ([name, file, args, what, env]) => new Promise((done) => {
  const t0 = Date.now(), p = spawn(process.execPath, [...flags(file), file, ...args], { cwd: here, detached: true, env: { ...process.env, ...ENV, ...extraEnv, ...(typeof env === 'function' ? env() : env) } });
  let out = '', late = false; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  const timer = setTimeout(() => { late = true; try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, LIMIT * 1000);
  p.on('close', (code) => { clearTimeout(timer); done({ name, what, code: late ? 1 : code, late, hung: !late && code !== 0 && hung(p.pid), out: late ? `${out}\nstopped after ${LIMIT} s` : out, s: (Date.now() - t0) / 1000 }); });
});
// run again, once: a check stopped at LIMIT, or one whose browser the watchdog ended idle (hung.mjs)
const run = async (c) => { const r = await once(c); return r.late || r.hung ? { ...(await once(c)), retried: r.late ? `after ${LIMIT} s` : 'its browser sat idle' } : r; };
const tAll = Date.now(), results = [], queue = [...todo];
const jobs = jobsOverride || +(process.env.JOBS || process.env.CHECK_JOBS) || 4;
await Promise.all(Array.from({ length: jobs }, async () => { while (queue.length) { const r = await run(queue.shift()); results.push(r);
  // a pass shows its verdict lines; a fail shows its last 60 lines whole, so the reason is there (a check's tallies
  // need not name an engine)
  const lines = r.out.trim().split('\n'), shown = r.code === 0 ? lines.filter((l) => /Chrome|WebKit|Firefox|PASS|FAIL|Error/.test(l)).slice(0, 40) : lines.slice(-60);
  console.log(`${r.code === 0 ? 'PASS' : 'FAIL'} ${r.name} (${r.s.toFixed(0)} s${r.retried ? `, run again: ${r.retried}` : ''}): ${r.what}\n${shown.map((l) => `  ${l}`).join('\n')}`); } }));
const failed = results.filter((r) => r.code !== 0);
console.log(`\n${results.length - failed.length} of ${results.length} checks pass in ${((Date.now() - tAll) / 1000).toFixed(1)} s${failed.length ? `; failing: ${failed.map((r) => r.name).join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
