// The test suite: every check against dist/all.css (every part) or gamutant.css (the core, where a check's parts
// are all gamut mapping), each in Chrome for Testing, WebKit and release Firefox (Playwright,
// through test/engines.mjs), four at a time (JOBS=n; 8 took 793 s against 433 s, and failed two timed checks). Prints each check's verdict lines and exits 1 when any check fails.
// Usage: npm test   (or node test/run.mjs [--node | --fast | name ...])
//   --node: zero-browser static & Node checks (~15 s)
//   --fast: high-signal static + 3-engine checks (plumb-gate, docs, build, arithmetic, constants, functions, syntax; ~35 s)
import { combinedScores } from './vendor/v01-oracle.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ENV, hung } from './hung.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const CHECKS = [
  ['gate', 'gate-check.mjs', [process.env.SHEET ?? '../gamutant.css', '--oracle', 'css', '--no-time', '--engine', 'all'], '.gamut-fit-screen: 2,857 colors, CSS Color 4 gamut mapping (Color.js 0.7.1)'],
  ['mapper', 'mapper-check.mjs', [], '.gamut-fit-screen and .gamut-screen-edge: WPT\'s 29, random colors, alpha, system colors', { QUICK: '1' }],
  ['fit-screen()', 'function-check.mjs', [], '--gamut-fit-screen(): .gamut-fit-screen as one CSS function, where @function parses'],
  ['functions', 'functions-check.mjs', [], 'every other part\'s function form against its class, where @function parses'],
  ['currentColor', 'current-color-check.mjs', [], '.gamut-fit-screen and --gamut-fit-screen() on inputs built from currentColor, against Color.js, and their load time'],
  ['current-bare', 'current-bare-check.mjs', [], 'every part that takes --gamut-in on a bare currentColor: no page goes down, and all but the parts that need .gamut-current give the color written out'],
  ['targets', 'targets-check.mjs', [], '.gamut-fit-screen and .gamut-screen-edge to rec2020, a98-rgb and prophoto-rgb (CSS Color 4 §14), against Color.js and the edge in doubles'],
  ['mappers', 'mappers-check.mjs', [], '.gamut-fit-screen, .gamut-screen-edge and .gamut-palette-step to rec2020, a98-rgb and prophoto-rgb, plus nesting and P3 screen emulation'],
  ['fit-gradient', 'fit-gradient-check.mjs', [], '.gamut-fit-gradient and --gamut-fit-gradient(): 9 OkLCh gradient stops, each mapped, against Color.js'],
  ['material', 'material-check.mjs', [], '.gamut-palette-step: Material 3\'s tonal palette (material-color-utilities 0.4.0), 983 steps'],
  ['readable-text', 'contrast-check.mjs', [], '.gamut-readable-text: WCAG 2 in the 8-bit paint'],
  ['scale', 'scale-check.mjs', [], '.gamut-color-interpolate: Color.js mix()'],
  ['hdr-color', 'hdr-color-check.mjs', [], '.gamut-hdr-color against CSS Color HDR §5.1 and its examples'],
  ['contrast-color', 'contrast-color-check.mjs', [], '.gamut-contrast-color: CSS Color 6 §2'],
  ['color-layers', 'layers-check.mjs', [], '.gamut-color-layers: Compositing 1, and the browser\'s own paint'],
  ['okhsl', 'okhsl-check.mjs', [], '.gamut-okhsl: ok_color.h'],
  ['alpha', 'alpha-check.mjs', [], '.gamut-alpha: CSS Color 5 §4.10 on the spec model'],
  ['color-mix', 'color-mix-check.mjs', [], '.gamut-color-mix: CSS Color 5 §3.3, and Firefox\'s own; .gamut-device-cmyk: §6.1'],
  ['wpt-mix', 'wpt-mix-check.mjs', [], '.gamut-color-mix and syntax.mjs\'s color-mix() on WPT\'s color-computed-color-mix-function.html, 983 cases'],
  ['syntax', 'syntax-check.mjs', [], 'syntax.mjs: contrast-color(), color-mix() of 3 to 6, device-cmyk() and color-hdr() as the drafts write them, compiled onto the parts'],
  ['paint', 'paint-check.mjs', [], '.gamut-color-mix.gamut-mix-paint, and its function: spectral.js 3.0.0\'s mix() (#8715)'],
  ['rec2100', 'rec2100-check.mjs', [], '.gamut-rec2100-pq, -hlg, -linear: CSS Color HDR\'s sample code'],
  ['hdr-spaces', 'hdr-spaces-check.mjs', [], '.gamut-jzazbz, .gamut-jzczhz, .gamut-ictcp: round trip through CSS Color HDR\'s encoders'],
  ['invalid', 'invalid-check.mjs', [], 'an input a part can\'t read: the parent\'s output, transparent, or its default, as SPEC.md\'s FL5 says'],
  ['share', 'share-check.mjs', [], 'two parts on one element: each part\'s outputs as alone, under every target and method; a text part reading --gamut-out on its own element'],
  ['small-parts', 'small-parts-check.mjs', [], '.gamut-light-dark: the element\'s own light-dark(); .gamut-color-equal: CSS Color 4 §12 (#13157) on Color.js; #11533\'s recipe on .gamut-color-extract'],
  ['extract', 'extract-check.mjs', [], '.gamut-color-extract: the engine\'s own x y z, and CSS Color 4\'s conversions'],
  ['live-lut-filter', 'live-lut-filter-check.mjs', [], 'compileLiveLut(): a 16-point table applied by an SVG filter to one live color or two, within 2/255 of the table in the pixels', {}],
  ['font-solver', 'font-solver-check.mjs', [], 'compileFontSolver(): a .cube and the soft-proof preset in one variable font each, read back by layout in the frame of a change; the 4- and 5-number presets in two fonts with no container', { TIME: '0' }],
  ['image-diff', 'image-diff-check.mjs', [], 'compileImageDiff(): one SVG filter diffs two images into a false-color heatmap, every pixel the byte arithmetic in all three engines, and after B changes', {}],
  ['hdr-tone', 'hdr-tone-check.mjs', [], '.gamut-hdr-tone: live 3-channel HDR tone mapping (agx, bt2390, pbr-neutral, aces, ictcp, inv-pbr) across sRGB, Display P3 and Rec. 2020'],
  ['soft-proof', 'soft-proof-check.mjs', [], '.gamut-soft-proof: direct-<color> inverse FOGRA39/uncoated/newsprint CMYK separation, press soft-proofing, OOG alarm and 5th-ink ECG'],
  ['stage-mux', 'stage-mux-check.mjs', [], '.gamut-pipe 2-stage 64-combo runtime mux, same-element --gamut-target keyword dispatcher and zero-child ::before 24-bit readback'],
  ['hw-alu', 'hw-alu-check.mjs', [], 'hardware color-space ALU primitives, zero-packing Chord-6 GMA, .gamut-check and collapsed 3D solvers'],
  ['design-system', 'design-system-check.mjs', [], '.gamut-system whole-design-system :root constraint solver, .gamut-card auto-inversion, P3/Rec.2020 boost and 4-observer CVD avoidance'],
  ['live-pixel-shaders', 'live-pixel-shaders-check.mjs', [], 'zero-SVG live-backdrop .gamut-adaptive-glass, .gamut-chromatic-glass and live <img>/<video> shaders'],
  ['spectral-31', 'spectral-31-check.mjs', [], '.gamut-spectral-31 31-band CIE 1931 relighting, metamerism, Kubelka-Munk mixing, hyperbolic glazing, thin-film and fluorescence'],
  ['palette-solve', 'palette-solve-check.mjs', [], '.gamut-palette-solve simultaneous 6-color 4-observer CVD + APCA solver, 60-way audit and .gamut-palette-lock'],
  ['native-color', 'native-color-check.mjs', [], 'preparsed live currentColor expressions against the register graph'],
  ['live-range', 'live-range-check.mjs', [], 'live hue and RGB ranges against Color.js and the 31-band integral'],
  ['linear-chain', 'linear-chain-check.mjs', [], 'live color chains, signed clipping, gamut proofs and text decisions'],
  ['frontier', 'frontier-check.mjs', [], 'overrides, live metamers and severity, linear mixtures and selector sharing'],
  ['branches', 'branches-check.mjs', [], '448 light combinations, mix trees, metamer boundaries and cascade reuse'],
  ['specialize', 'specialize-check.mjs', [], 'fixed class controls and function arguments against the original graphs'],
  ['specialize-sheet', 'specialize-sheet-check.mjs', [], 'trimmed seven-class sheet, inherited inputs and local overrides'],
  ['path-fold', 'path-fold-check.mjs', [], 'one live numeric input, sampled chains, fallback and plugin parity'],
  ['build', 'build-check.mjs', [], 'the build: dist/all.css, the six sheets cut from it, parts/, filters/ and functions.json written again in memory, byte for byte as committed'],
  ['lut-crush', 'lut-crush-check.mjs', [], '.gamut-lut-filmic, -cine, -cine-65 and -kodak with no font: live inputs against tetrahedral interpolation of each .cube text'],
  ['constants', 'constants-check.mjs', [], 'the sheet\'s matrices: each row of three products a row of a published matrix (Color.js 0.7.1\'s conversions, OkLab, Jzazbz, ICtCp, Compositing 1) to its digits'],
  ['tutorial', 'tutorial-check.mjs', [], 'TUTORIAL.md: every color and ratio it states, measured on its final page'],
  ['reftests', 'wpt-check.mjs', [], 'wpt/: every part as a WPT reftest'],
  ['bundles', 'parts-check.mjs', ['bundles'], 'the six sheets cut from dist/all.css: each the whole\'s own text with its parts, no name two of them hold written two ways, and every single, pair, and full-set combination painting as the whole sheet does'],
  ['parts', 'parts-check.mjs', [], 'dist/parts/: each part file the whole sheet\'s own text, and any order beside the others'],
];
const PRESETS = {
  '--node': ['build', 'constants'],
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
const gate = results.find((r) => r.name === 'gate');
if (gate?.code === 0) console.log(combinedScores([gate.out]));
const failed = results.filter((r) => r.code !== 0);
console.log(`\n${results.length - failed.length} of ${results.length} checks pass in ${((Date.now() - tAll) / 1000).toFixed(1)} s${failed.length ? `; failing: ${failed.map((r) => r.name).join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
