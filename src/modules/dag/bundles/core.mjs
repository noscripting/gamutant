// Typed Color-Math DAG Definitions for the Entire `core` Bundle (`modules/dag/bundles/core.mjs`).
//
// Ports all 9 parts of `gamutant.css` (`BUNDLES.core`) onto the clean-sheet Typed Color-Math DAG:
//   1. `fit-screen`  — 6-step chord + secant hardware-ALU GMA, same-element `--gamut-target`, `.current`, `--gamut-fit-screen()`
//   2. `screen-edge` — first crossing by bisection, outer crossing by fitted RGB faces, FL5 `--gamut-rel`, Chrome none-hue guard, `.current`, `--gamut-screen-edge()`
//   3. `pipe`        — 64-combo (8x8) zero-@container zero-if() 2-stage runtime stage mux
//   4. `check`       — 0-calc() same-element 6-target perceptual in-gamut detector (`--gamut-in-gamut`)
//   5. `alpha`       — CSS Color 5 `alpha()` via `select(supports: 'not-alpha')` + HDR-safe Q3 guard, `--gamut-alpha()`
//   6. `color-equal` — CSS Color 4 §12 equality with Firefox 10-arg `mixN` + Chrome `if()` / `@container` `readback`, `--gamut-color-equal()`
//   7. `light-dark`  — Native `light-dark()` token resolver with registered `--gamut-light` / `--gamut-dark`
//   8. `adapt`       — Any-to-any CIE Bradford chromatic adaptation + `:root` illuminants, `--gamut-adapt()`
//   9. `kelvin`      — CIE 1931 Planckian locus (1,000–25,000 K) + Ohno (2014) Duv tint, `--gamut-kelvin()`
//
// SPDX-License-Identifier: MIT

import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { edgeFaces } from '../edge-faces.mjs';
import { Dag, SPACE_CHANNELS } from '../ir.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { evalDag, parseColor, convertColor, mixColors } from '../eval-js.mjs';
import { ADAPT_ILLUMINANTS, BRADFORD_FWD, BRADFORD_INV, WHITE_POINTS_XYZ } from '../../adapt.mjs';
import { IF_SUPPORTS, MACHADO_MATRICES, NOT_FIREFOX_SUPPORTS, SEED, APPLE_SYSTEM_FONT, restoreMissingHue } from '../../common.mjs';
import { hwTargetDispatch } from '../../hw-alu.mjs';
import { RELIGHT_MATRICES } from '../../relight.mjs';
import { PIPE_V2_OPS, opToken } from '../../stage-mux.mjs';
import { FIREFOX_SUPPORTS, WEBKIT_WITHOUT_IF } from '../../capabilities.mjs';
import { chromaStep, INSIDE_RGB } from './chroma-step.mjs';

export const CORE_PARTS = Object.freeze([
  'fit-screen',
  'screen-edge',
  'pipe',
  'check',
  'alpha',
  'color-equal',
  'light-dark',
  'adapt',
  'kelvin',
]);

// Shared `.current` keyframe & registers (resolved on element in Chrome/WebKit; Firefox handles currentColor natively).
const CURRENT_KEYFRAME = [
  '@keyframes gamut-current-in {',
  `  from { --gamut--res: ${SEED}; --gamut--rb-o: currentcolor; }`,
  '  to { --gamut--res: oklch(0 0 0); --gamut--rb-o: currentcolor; }',
  '}',
].join('\n');

const CURRENT_REGISTERS = [
  { name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' },
  // WebKit runs the keyframes again when the text color changes only if a registered color in them is currentcolor.
  // brand-repair's and paint-unmix's readback color does it: neither can be on an element with these parts.
  { name: '--gamut--rb-o', syntax: '<color>', inherits: false, initial: 'transparent' },
];

const PUBLIC_OUT = { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' };

const TARGET_SPACES = ['srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb'];

// WCAG 2 contrast-color() luminance flip threshold: (Y + 0.05)^2 = 1.05 * 0.05 -> Y = sqrt(0.0525) - 0.05.
const CONTRAST_Y_FLIP = Math.sqrt(0.0525) - 0.05;

function evalContrastColorJs(col) {
  if (!col) return null;
  const lin = convertColor(col, 'srgb-linear');
  const r = lin.coords[0] ?? 0, g = lin.coords[1] ?? 0, b = lin.coords[2] ?? 0;
  const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const v = Y < CONTRAST_Y_FLIP ? 1 : 0;
  return { space: 'srgb-linear', coords: [v, v, v], alpha: 1 };
}

function resolveTargetSpaceJs(env) {
  const raw = String(env?.inputs?.['--gamut-target'] ?? '').trim().toLowerCase();
  if (TARGET_SPACES.includes(raw)) return raw;
  const media = env?.media ?? {};
  if (media['(color-gamut: rec2020)']) return 'rec2020';
  if (media['(color-gamut: p3)']) return 'display-p3';
  return 'srgb';
}

// Build a DAG node selecting `--gamut-target` across all 3 backends:
//   - class CSS & evalDag: `var(--gamut--tgt)` backed by typed `@property --gamut--tgt` + `@media (color-gamut)`
//     (works natively in Chrome, WebKit and Firefox with 0 @container and 0 if()!)
//   - Chrome @function (`forFn: true`): canonical `style(--_t: ...)` + `media(color-gamut: ...)` fallback
function buildTargetSelect(d, targetProp = '--gamut-target', forFn = false) {
  if (!forFn) {
    return d.raw('var(--gamut--tgt)', { kind: 'kw', ambient: ['--gamut-target'], jsEval: resolveTargetSpaceJs });
  }
  const screenSp = d.select([
    { cond: { kind: 'media', query: '(color-gamut: rec2020)' }, value: d.kw('rec2020') },
    { cond: { kind: 'media', query: '(color-gamut: p3)' }, value: d.kw('display-p3') },
  ], d.kw('srgb'));
  return d.select(
    TARGET_SPACES.map((sp) => ({ cond: { kind: 'style', prop: targetProp, value: sp }, value: d.kw(sp) })),
    screenSp,
  );
}

// Build the shared seed input `--gamut-in` with `oklch(--gamut-l, --gamut-c, --gamut-h)` fallback.
// Class mode reads through `--gamut--sd` so `.gamut-current` overrides the seed cleanly without cycles or SSA names.
function buildSeedInput(d, { forFn = false } = {}) {
  const inL = d.input('--gamut-l', { kind: 'num', defaultVal: 0.5 });
  const inC = d.input('--gamut-c', { kind: 'num', defaultVal: 0 });
  const inH = d.input('--gamut-h', { kind: 'num', defaultVal: 0 });
  const lchFb = d.color('oklch', [inL, inC, inH], 1);
  const raw = d.input('--gamut-in', { kind: 'color', fallback: lchFb, noneSafe: false, symbolic: true });
  return forFn ? raw : d.input('--gamut--sd', { kind: 'color', fallback: raw, noneSafe: false, symbolic: true });
}

// ---------------------------------------------------------------------------
// 1. fit-screen — Hybrid oklab hsc + equal-alpha deltaE_OK solver
// ---------------------------------------------------------------------------
// Uses 1x-fanout oklab hsc for the coarse bisections (keeping bare currentColor
// symbolic expansion under budget) and equal-alpha color-mix(in oklab, clip, neg)
// for the fine/secant/Newton evaluations where alpha = t_k cancels identically out
// of (L, a, b) -> ΔE_OK / 2 = hypot(l - .5, a, b) with zero hsc divisions, zero
// L/256 scaling, zero trig (sin/cos/atan2), and zero WebKit precision workaround.
// Extract the balanced call starting at `prefix` that encloses the match of `needleRe` inside `str`.
function extractEnclosingCall(str, needleRe, prefix) {
  const m = needleRe.exec(str);
  if (!m) return null;
  let pos = m.index;
  while (pos >= 0) {
    pos = str.lastIndexOf(prefix, pos);
    if (pos < 0) return null;
    let depth = 0, end = -1;
    for (let i = pos; i < str.length; i++) {
      if (str[i] === '(') depth++;
      else if (str[i] === ')') {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (end > m.index) return { start: pos, end, text: str.slice(pos, end) };
    pos--;
  }
  return null;
}

export function shareScreen(sheet, postcss) {
  const root = postcss.parse(sheet);
  const p1Re = /color-mix\(color\(from oklch\(from color-mix\(in oklch,var\(--gamut--v0\),oklch\(from var\(--gamut--v3\) none none none\/l\)\) l calc\(c\*alpha\) h\) var\(--gamut--tgt\) clamp\(0,r,1\) clamp\(0,g,1\) clamp\(0,b,1\)\),oklch\(from color-mix\(in oklch,var\(--gamut--v0\),oklch\(from var\(--gamut--v3\) none none none\/l\)\) calc\(1 - l\) calc\(c\*alpha\) calc\(h \+ 180\)\)\)/g;
  const seedRe = /var\(--gamut--[a-z0-9]+,var\(--gamut-in,oklch\(var\(--gamut-l,\.5\) var\(--gamut-c,0\) var\(--gamut-h,0\)\)\)\)/;
  let p1Expr = null;
  let seedRef = null;
  let baseFitRule = null;
  let ifFitRule = null;
  let p1Count = 0;
  let seedCount = 0;
  root.walkRules((r) => {
    if (r.selector !== '.gamut-fit-screen') return;
    if (r.parent?.type === 'atrule' && r.parent.name === 'layer') baseFitRule = r;
    if (r.parent?.type === 'atrule' && r.parent.name === 'supports' && r.parent.params.includes('if(') && !r.parent.params.includes('-apple-system-body')) {
      ifFitRule = r;
    }
    r.walkDecls((d) => {
      const m = d.value.match(p1Re);
      if (m) {
        p1Expr ??= m[0];
        p1Count += m.length;
      }
      const sm = d.value.match(seedRe);
      if (sm) {
        seedRef ??= sm[0];
        seedCount += d.value.split(sm[0]).length - 1;
      }
    });
  });
  if (baseFitRule && p1Expr && p1Count >= 2) {
    root.walkRules((r) => {
      if (r.selector !== '.gamut-fit-screen') return;
      r.walkDecls((d) => {
        if (p1Re.test(d.value)) d.value = d.value.replace(p1Re, 'var(--gamut--cs1)');
      });
    });
    baseFitRule.prepend({ prop: '--gamut--cs1', value: p1Expr });
  }
  if (baseFitRule && seedRef && seedCount >= 4) {
    root.walkRules((r) => {
      if (r.selector !== '.gamut-fit-screen') return;
      r.walkDecls((d) => {
        if (d.value.includes(seedRef)) d.value = d.value.replaceAll(seedRef, 'var(--gamut--cs2)');
      });
    });
    baseFitRule.prepend({ prop: '--gamut--cs2', value: seedRef });
  }
  // On Chrome & WebKit:
  // Dimensionless slope gate (`fLo > 1e-4 && df / (0.032 * C) > 0.70`, stored as literal `oklch(0 0 0)` vs
  // `oklch(0 0 0 / 0)` in Bank-O `--gamut--v5`, avoiding FL4 collision with `.gamut-color-equal`'s `--gamut--c3`):
  // skips `p1Test` on 86-96% of out-of-gamut colors with 0 new failures and zero `oklch(from ...)` inside `style()`.
  if (baseFitRule && ifFitRule) {
    const wrapPrefix = 'oklch(from color-mix(in oklch,var(--gamut--v0),';
    const wrapSuffix = ') l calc(c*alpha) h/1)';
    let mappedDecl = null;
    let b1Prop = null;
    baseFitRule.walkDecls((d) => {
      if (!d.value.startsWith(wrapPrefix) || !d.value.endsWith(wrapSuffix)) return;
      const mB1 = /^oklch\(from color-mix\(in oklch,var\((--gamut--v\d+)\),oklch\(from /.exec(d.value.slice(wrapPrefix.length));
      if (mB1) {
        mappedDecl = d;
        b1Prop = mB1[1];
      }
    });
    if (mappedDecl && b1Prop) {
      const origMapped = mappedDecl.value;
      const usedV = new Set();
      root.walkRules((r) => {
        if (r.selector !== '.gamut-fit-screen') return;
        r.walkDecls((d) => {
          if (/^--gamut--v\d+$/.test(d.prop)) usedV.add(d.prop);
          for (const m of d.value.matchAll(/--gamut--v\d+/g)) usedV.add(m[0]);
        });
      });
      let slopeProp = '--gamut--v5';
      for (let i = 0; i < 20; i++) {
        const cand = `--gamut--v${i}`;
        if (!usedV.has(cand)) { slopeProp = cand; break; }
      }
      let hasSlope = false;
      let lastV = null;
      root.walkAtRules('property', (at) => {
        const p = at.params.trim();
        if (p === slopeProp) hasSlope = true;
        if (/^--gamut--v\d+$/.test(p)) lastV = at;
      });
      if (!hasSlope) {
        const propNode = postcss.parse(`@property ${slopeProp}{syntax:'<color>';inherits:false;initial-value:transparent}`);
        if (lastV) lastV.after(propNode);
        else root.prepend(propNode);
      }
      let gateProp = null;
      ifFitRule.walkDecls((d) => {
        if (/^if\(style\(--gamut--[\w-]+\):initial;\s*else:\)$/.test(d.value.trim())) gateProp = d.prop;
      });
      if (!gateProp) {
        baseFitRule.walkDecls('--gamut--v0', (d) => {
          const m = /^var\((--gamut--[\w-]+)\)\s+/.exec(d.value.trim());
          if (m) gateProp = m[1];
        });
      }
      if (!gateProp) throw new Error('shareScreen: could not locate fit-screen in-gamut gate property');
      ifFitRule.append({
        prop: slopeProp,
        value: `var(${gateProp}) oklch(from color-mix(in oklch,var(--gamut--v0),oklch(from var(${b1Prop}) none none none/calc(sign(.00999 - h)/c/2))) 0 0 0/sign(alpha - .175*c))`,
      });
      const mappedProp = mappedDecl.prop;
      mappedDecl.remove();
      const inner = origMapped.slice(wrapPrefix.length, -wrapSuffix.length);
      ifFitRule.append({
        prop: mappedProp,
        value: `${wrapPrefix}if(style(${slopeProp}:oklch(0 0 0)):oklch(from var(${b1Prop}) none none none/l);else:${inner})${wrapSuffix}`,
      });
      // On Firefox and Real Safari (without `if()`): move `hsc` solver barriers (`v1..v4`) out of the base rule
      // into `ffFitRule` (`@supports (-moz-orient:inline) or ((font:-apple-system-body) and (not (color:if(...))))`),
      // split `step2 (.064)` out of `--gamut--v2` into idle `--gamut--v6`, and hoist `p1Pt` (`--gamut--v5`) and
      // `ffFitT` (`--gamut--v7`) so Chrome & Playwright WebKit never cascade `hsc` and Firefox/Real Safari have 0 duplicate `v2`.
      // On Chrome & Playwright WebKit (`@supports (color:if(style(--a:b):red))`): run the unified 2-tier zero-mix
      // 8-step edge (`FLOOR = 0.021`, `min(c, .32)`, `[.16..0.00125]`) + 1-ΔE_OK linear secant (85.4% OOG hit rate,
      // worst <= 1.00/255) + 10-step local `hsc` Tier-2 (`INV_U = 1024`, `[cE - 0.032, cE + 0.256]`, 0/3,869 failures).
      // On Playwright WebKit (`(color:if(...)) and (font:-apple-system-body)`): swap `--gamut--v2` to `chromaStep`
      // ONLY when `--gamut--tgt` is `rec2020` or `prophoto-rgb` (immune to WebKit negative-channel clipping).
      let clipProp = null;
      ifFitRule.walkDecls((d) => {
        if (/^--gamut--v\d+$/.test(d.prop) && d.prop !== slopeProp && d.value.startsWith('color(from var(--gamut--cs2)')) {
          clipProp = d.prop;
        }
      });
      let ffFitRule = null;
      root.walkRules((r) => {
        if (r.selector !== '.gamut-fit-screen') return;
        if (r.parent?.type === 'atrule' && r.parent.name === 'supports' && r.parent.params.includes('-moz-orient:inline')) {
          ffFitRule = r;
        }
      });
      if (ffFitRule && clipProp) {
        const p1MixExpr = `color-mix(in oklch,var(--gamut--v0),oklch(from var(${b1Prop}) none none none/l))`;
        const p1Arm1 = `oklch(from ${p1MixExpr} l calc(c*alpha) h)`;
        const p1Arm2 = `oklch(from ${p1MixExpr} calc(1 - l) calc(c*alpha) calc(h + 180))`;
        let ffMappedDecl = null;
        ffFitRule.walkDecls((d) => {
          if (d.prop === mappedProp && d.value.includes(p1Arm1) && d.value.includes(p1Arm2)) ffMappedDecl = d;
        });
        if (ffMappedDecl) {
          const p1PtExpr = `oklch(from ${p1MixExpr} l calc(c*alpha) h/1)`;
          let val = ffMappedDecl.value
            .replace(p1Arm1, `var(${clipProp})`)
            .replace(p1Arm2, `oklch(from var(${clipProp}) calc(1 - l) c calc(h + 180))`);
          const ffFitTNeedle = `oklch(from color-mix(in oklch,color-mix(in oklch,oklch(from var(${b1Prop})`;
          const ffFitTStart = val.indexOf(ffFitTNeedle);
          if (ffFitTStart >= 0) {
            let depth = 0, end = -1;
            for (let i = ffFitTStart; i < val.length; i++) {
              if (val[i] === '(') depth++;
              else if (val[i] === ')') { depth--; if (depth === 0) { end = i + 1; break; } }
            }
            if (end > ffFitTStart) {
              const ffFitTExpr = val.slice(ffFitTStart, end);
              val = val.slice(0, ffFitTStart) + `var(${slopeProp})` + val.slice(end);
              ffFitRule.prepend({ prop: slopeProp, value: ffFitTExpr });
            }
          }
          ffFitRule.prepend({ prop: clipProp, value: p1PtExpr });
          ffMappedDecl.value = val;
        }
        // Move `v1, v2 (v6-split), v3, v4` directly into `ffFitRule` (stripping `var(--gamut--c4) ` guard since
        // Firefox/Real Safari have no `if()` in-gamut gate) so zero bytes are duplicated and Chrome/WebKit skip them!
        const gatePrefixRe = new RegExp(`^var\\(${gateProp}\\)\\s+`);
        for (const p of ['--gamut--v1', '--gamut--v2', '--gamut--v3', '--gamut--v4']) {
          baseFitRule.walkDecls(p, (d) => {
            const rawVal = d.value.replace(gatePrefixRe, '');
            d.remove();
            if (p === '--gamut--v2') {
              const hscNeedle = 'oklch(from color-mix(oklab(';
              const i0 = rawVal.indexOf(hscNeedle);
              const i1 = i0 >= 0 ? rawVal.indexOf(hscNeedle, i0 + 1) : -1;
              const i2 = i1 >= 0 ? rawVal.indexOf(hscNeedle, i1 + 1) : -1;
              if (i2 >= 0) {
                let dep = 0, end = -1;
                for (let i = i2; i < rawVal.length; i++) {
                  if (rawVal[i] === '(') dep++;
                  else if (rawVal[i] === ')') { dep--; if (dep === 0) { end = i + 1; break; } }
                }
                if (end > i2) {
                  ffFitRule.prepend({ prop: '--gamut--v2', value: rawVal.slice(0, i2) + 'var(--gamut--v6)' + rawVal.slice(end) });
                  ffFitRule.prepend({ prop: '--gamut--v6', value: rawVal.slice(i2, end) });
                  return;
                }
              }
            }
            ffFitRule.prepend({ prop: p, value: rawVal });
          });
        }
        // Keep Firefox/Safari peer rule custom properties in canonical sorted order (`firefox-custom-prop-order`).
        const ffDecls = [];
        ffFitRule.walkDecls((d) => { ffDecls.push({ prop: d.prop, value: d.value }); });
        ffDecls.sort((a, b) => a.prop.localeCompare(b.prop));
        ffFitRule.removeAll();
        for (const d of ffDecls) ffFitRule.append(d);

        // Build unified Chrome & Playwright WebKit 2-tier zero-mix 8-step edge + 1-ΔE_OK + 10-step local `hsc` inside `ifFitRule`.
        const edgeWidths = [0.16, 0.08, 0.04, 0.02, 0.01, 0.005, 0.0025, 0.00125];
        let edgeExpr = 'oklch(from var(--gamut--v0) l max(.021,min(c,.32)) h/1)';
        for (const w of edgeWidths) {
          const w2 = +(w * 2).toPrecision(6);
          edgeExpr = `oklch(from color(from ${edgeExpr} var(--gamut--fm5)) l max(.021,c + alpha*${w2} - ${w}) h/1)`;
        }
        const deMixV2 = 'color-mix(color(from oklch(from var(--gamut--v2) l calc(c + .027) h/1) var(--gamut--fm1)/none),oklch(from var(--gamut--v2) calc(1 - l) calc(c + .027) calc(h + 180)/c))';
        const v4Fast = `var(${gateProp}) oklch(from ${deMixV2} hypot(l - .5,c) alpha 0/1)`;
        const v7Fast = `var(${gateProp}) oklch(from var(--gamut--v4) 0 0 0/sign(min(l - .0075,.015 - l,c - .022)))`;
        const t1Fast = 'oklch(from color-mix(in oklch,var(--gamut--v0),oklch(from var(--gamut--v4) none none none/calc(c + .000269325/max(1e-5,l)))) l min(c,alpha) h/1)';
        let cur10 = 'oklch(from var(--gamut--v4) none none none/max(.001,c*.5 + .056))';
        let wHalf = 0.036;
        for (let k = 0; k < 10; k++) {
          const s = +wHalf.toPrecision(6);
          cur10 = `oklch(from color-mix(oklab(from color(from oklch(from color-mix(in oklch,var(--gamut--fm0),${cur10}) l calc(2*alpha) h) var(--gamut--fm1)) var(--gamut--fm2)),var(--gamut--fm3)) none none none/max(.001,2*alpha - 1 + ${s}*var(--gamut--fm4)))`;
          wHalf *= 0.5;
        }
        const t2Fast = `oklch(from color-mix(in oklch,var(--gamut--v0),${cur10}) l min(c,2*alpha) h/1)`;
        let outGateProp = '--gamut--c8';
        ifFitRule.walkDecls(gateProp, (d) => {
          const mg = /style\((--gamut--[\w-]+)\)/.exec(d.value);
          if (mg) outGateProp = mg[1];
        });
        // Replace old `hsc` `slopeProp` and `mappedProp` in `ifFitRule` with the unified 2-tier fast path.
        const ifMap = new Map();
        ifFitRule.walkDecls((d) => { ifMap.set(d.prop, d.value); });
        ifMap.set(mappedProp, `if(style(${outGateProp}):;style(${slopeProp}:oklch(0 0 0)):${t1Fast};else:${t2Fast})`);
        ifMap.set('--gamut--fm0', 'oklch(from var(--gamut--v0) l 2 h/none)');
        ifMap.set('--gamut--fm1', 'var(--gamut--tgt) clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)');
        ifMap.set('--gamut--fm2', 'calc(l/alpha/1024) calc(a/alpha/alpha) calc(b/alpha/alpha)');
        ifMap.set('--gamut--fm3', 'oklab(from var(--gamut--fm0) calc((1 - l)/1024) calc(a*-1) calc(b*-1)/1)');
        ifMap.set('--gamut--fm4', 'sign(.01998 - hypot(2048*alpha*l - 1,(4*alpha - 2)*alpha*c))');
        ifMap.set('--gamut--fm5', 'var(--gamut--tgt) r g b/sign(min(r,g,b,1 - max(r,g,b)) - 1e-6)');
        ifMap.set('--gamut--v2', `var(${gateProp}) ${edgeExpr}`);
        ifMap.set('--gamut--v4', v4Fast);
        ifMap.set(slopeProp, v7Fast);
        ifFitRule.removeAll();
        for (const [p, v] of [...ifMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          ifFitRule.append({ prop: p, value: v });
        }
        // On Playwright WebKit (`(color:if(...)) and (font:-apple-system-body)`): swap `--gamut--v2` to `chromaStep`
        // ONLY when `--gamut--tgt` is `rec2020` or `prophoto-rgb` (sRGB/P3/a98 take the zero-mix `else:` fast path!).
        let wkTrial = 'oklch(from oklch(from var(--gamut--v0) l max(.021,min(c,.32)) h/1) l c h/calc(c*.5))';
        for (const w of edgeWidths) {
          wkTrial = chromaStep(wkTrial, 'var(--gamut--fm6)', 'var(--gamut--tgt)', 'var(--gamut--fm7)', w).replace(/\s+/g, ' ').replace(/, /g, ',').replace(/ \/ /g, '/').replace(/ \* /g, '*');
        }
        const wkEdge = `oklch(from ${wkTrial} l c h/1)`;
        const wkDecls = [
          ['--gamut--fm6', 'oklch(from var(--gamut--v0) l none h/none)'],
          ['--gamut--fm7', 'sign(min(r,g,b,1 - max(r,g,b)) - 1e-6)'],
          ['--gamut--v2', `var(${gateProp}) if(style(--gamut--tgt:rec2020) or style(--gamut--tgt:prophoto-rgb):${wkEdge};else:${edgeExpr})`],
        ];
        const wkIfSupp = postcss.parse(
          `@supports (color:if(style(--a:b):red)) and (font:-apple-system-body){.gamut-fit-screen{${wkDecls.map(([p, v]) => `${p}:${v}`).join(';')}}}`,
        );
        ifFitRule.parent.after(wkIfSupp);
      }
    }
  }
  // Post-shipSheet deduplication of Stage 1 & Stage 2 op bodies inside `.gamut-pipe`'s lazy `if()` rule.
  root.walkRules((r) => {
    if (r.selector !== '.gamut-pipe') return;
    if (!(r.parent?.type === 'atrule' && r.parent.name === 'supports' && r.parent.params.includes('if('))) return;
    const targets = [];
    r.walkDecls((d) => {
      if (d.prop === '--gamut--v0' || d.prop === '--gamut-out') targets.push(d);
    });
    if (targets.length < 2) return;
    const combined = targets.map((d) => d.value).join('\n');
    // Scan balanced `srgb-linear <body >= 35 chars> /` spans repeated across Stage 1 and Stage 2.
    const counts = new Map();
    const re = /\b(?:srgb-linear|display-p3) /g;
    let m;
    while ((m = re.exec(combined))) {
      let i = m.index + m[0].length, d = 0, end = -1;
      for (; i < combined.length; i++) {
        if (combined[i] === '(') d++;
        else if (combined[i] === ')') { if (d === 0) break; d--; }
        else if (combined[i] === '/' && d === 0) { end = i; break; }
      }
      if (end > m.index + m[0].length) {
        const body = combined.slice(m.index + m[0].length, end).trim();
        if (body.length >= 35 && !body.startsWith('var(')) counts.set(body, (counts.get(body) ?? 0) + 1);
      }
    }
    let cpIdx = 0;
    for (const [body, cnt] of [...counts.entries()].sort((a, b) => (b[1] - 1) * b[0].length - (a[1] - 1) * a[0].length)) {
      if (cnt < 2) continue;
      const prop = `--gamut--cp${cpIdx++}`;
      for (const d of targets) d.value = d.value.replaceAll(body, `var(${prop})`);
      r.prepend({ prop, value: body });
    }
  });
  return root.toString();
}

export function buildFitScreenDag({ n = 5, aim = 0.01998, forFn = false } = {}) {
  const d = new Dag('fit-screen');
  const INV_U = 64;
  const halfAim = +(aim / 2).toPrecision(9);
  // Exact multiple of 0.002 (> 1/32 + 0.001 rounding of t_e) so both `t_e` and `otherT = t_e ± w2`
  // stay exact multiples of 0.002 -> exact in Firefox's 0.001 `color-mix()` alpha quantization!
  const w2 = n === 5 ? 0.032 : +(1 / 2 ** n).toPrecision(9);

  const inCol = buildSeedInput(d, { forFn });
  const inSafe = d.guardNoneHue(inCol, { preserveAlpha: false, preserveHdr: false });
  const tgt = buildTargetSelect(d, forFn ? '--_t' : '--gamut-target', forFn);
  const l = d.ch('l'), a = d.ch('a'), b = d.ch('b'), c = d.ch('c'), h = d.ch('h'), r = d.ch('r'), g = d.ch('g'), al = d.ch('alpha');

  // Pin target binding for WebKit/Firefox `--gamut--tgt`
  d.addModifier('.gamut-fit-screen', [{ name: '--gamut--tgt', node: d.input('--gamut-target', { kind: 'kw' }) }]);
  d.addKeyframe(CURRENT_KEYFRAME);

  // Source in OKLCH with x256 OKLab pre-scaling before OKLCH conversion so Chrome never
  // triggers its c < 0.015 powerless-hue bug on low-chroma sRGB/OKLab inputs.
  // Stored with `/none` alpha so every `atLch` mixes directly with `--gamut--v0` (0 wrapper ops),
  // and chroma capped at 1.65 (strictly above ProPhoto-RGB max C_jnd = 1.4404).
  const preLab = d.rel(inSafe, 'oklab', [d.clamp(0, l, 1), d.mul(a, 256), d.mul(b, 256)], d.sign(d.sub(d.mul(l, d.sub(1, l)), d.num(1e-6, 6))));
  const src = d.pin(
    d.rel(preLab, 'oklch', ['l', d.mul(d.min(d.num(1.65, 4), d.div(c, 256)), al), d.add(h, 0)], null),
    { name: '--gamut--c0', allowMissingAlpha: true, reason: 'fit-src' },
  );
  // Pre-scaled negated OKLab `(1-L)/64, -a, -b` (INV_U=64 keeps alpha >= 1/64 unclamped across all 7 evals)
  // so every `hsc` stage reads `--gamut--v1` directly with zero per-step `negLch` or 2x fanout.
  const nCol = d.pin(
    d.rel(src, 'oklab', [d.div(d.sub(1, l), INV_U), d.neg(a), d.neg(b)], 1),
    { name: '--gamut--c1', reason: 'fit-n' },
  );

  // OKLCH point scaling (1 calc per point, zero powerless-hue risk since src is already OKLCH).
  const atLch = (t) => d.rel(d.mix('oklch', src, t), 'oklch', ['l', d.mul(c, al), 'h'], 'alpha');
  const negLch = (t) => d.rel(d.mix('oklch', src, t), 'oklch', [d.sub(1, l), d.mul(c, al), d.add(h, 180)], 'alpha');
  const clipP = (p) => d.rel(p, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], 'alpha');

  // 1x-fanout oklab hsc for steps 1..n-2, eNode, otherT (exact 0.002 multiple), and Chrome/WebKit p1Test.
  const unscale = (x) => d.div(d.div(x, al), al);
  const hsc = (col) => d.rel(col, 'oklab', [d.div(d.div(l, al), INV_U), unscale(a), unscale(b)], 'alpha');
  const testHsc = (p) => d.mix('oklab', hsc(clipP(p)), nCol);
  const helHsc = d.hypot(d.sub(d.mul(2 * INV_U, al, l), 1), d.mul(d.sub(d.mul(4, al), 2), al, c));
  const hstHsc = d.sign(d.sub(d.num(aim, 9), helHsc));

  // Equal-alpha ΔE_OK / 2 = hypot(l - .5, c) for literal t = 0.5 step 0 and Firefox p1Test (immune to 0.001 alpha quant)
  const testLab = (t) => d.mix('oklab', clipP(atLch(t)), negLch(t));
  const halfDe = d.hypot(d.sub(l, 0.5), c);
  const hstA1 = d.sign(d.sub(d.num(halfAim, 9), halfDe));

  // Step 0 at literal t = 0.5 uses alpha = 1 deltaE_OK directly (`n0` reads `oklab` nCol -> 0 oklch->oklab conversion)
  const p0 = d.rel(src, 'oklch', ['l', d.mul(c, 0.5), 'h'], 1);
  const n0 = d.rel(nCol, 'oklab', [d.mul(l, INV_U), d.mul(a, 0.5), d.mul(b, 0.5)], 1);
  const step0 = d.rel(d.mix('oklab', clipP(p0), n0), 'oklch', [null, null, null], d.add(0.5, d.mul(0.25, hstA1)));

  // Steps 1..n-2 (3 x 1x-fanout hsc steps) with a midpoint barrier after step 1 (depth 28 -> 14,
  // collapsing WebKit consumeBlock() and Firefox consume_until_end_of_block() O(D^2) re-scans)
  // + bracket endpoint eNode (pinned --gamut--c2: l = fe/2, c = t_4, h = none).
  const stepWs = n === 5 ? [0.124, 0.064, 0.032] : Array.from({ length: n - 2 }, (_, k) => +(0.5 / 2 ** (k + 2)).toPrecision(9));
  let midNode = null;
  const coarse = d.loop(step0, (cur, k) => {
    const stepW = stepWs[k];
    const next = d.rel(testHsc(atLch(cur)), 'oklch', [null, null, null], d.add(d.sub(d.mul(2, al), 1), d.mul(d.num(stepW, 9), hstHsc)));
    if (k === 0 && n >= 5) {
      midNode = d.pin(next, { name: '--gamut--c1m', reason: 'fit-mid' });
      return midNode;
    }
    return next;
  }, n - 2);

  const halfHelHsc = d.hypot(d.sub(d.mul(INV_U, al, l), 0.5), d.mul(d.sub(d.mul(2, al), 1), al, c));
  const eNode = d.pin(
    d.rel(testHsc(atLch(coarse)), 'oklch', [halfHelHsc, d.sub(d.mul(2, al), 1), null], 1),
    { name: '--gamut--c2', reason: 'fit-e' },
  );

  // Adjacent bracket point + secant estimate b1 (l = t1, c = invChordHalf = w2/absHL, h = fRef/2, alpha = none).
  const otherT = d.rel(
    eNode,
    'oklch',
    [null, null, null],
    d.clamp(d.num(0.002, 4), d.add(c, d.mul(d.num(w2, 9), d.sign(d.sub(d.num(halfAim, 9), l)))), 1),
  );
  const mixB1 = d.mix('oklch', eNode, d.rel(testHsc(atLch(otherT)), 'oklch', [null, null, halfHelHsc], null));
  const absHL = d.max(d.num(1e-6, 6), d.abs(d.sub(h, l)));
  const t1Expr = d.round(
    d.max(d.num(0.002, 4), d.add(c, d.mul(d.num(w2, 9), d.clamp(-1, d.div(d.sub(d.num(halfAim, 9), l), absHL), 1)))),
    d.num(0.001, 4),
  );
  const invChordHalf = d.div(d.num(w2, 9), absHL);
  const fLoHalf = d.min(l, h);
  const fRefHue = d.add(fLoHalf, d.mul(d.pos(d.sub(d.num(0.00005, 5), fLoHalf)), d.abs(d.sub(h, l))));
  const b1Node = d.pin(
    d.rel(mixB1, 'oklch', [t1Expr, invChordHalf, fRefHue], null),
    { name: '--gamut--c3', allowMissingAlpha: true, reason: 'fit-b1' },
  );

  const p1T = d.rel(b1Node, 'oklch', [null, null, null], 'l');
  // Chrome & WebKit have full 24-bit float32 alpha: use 1x-fanout `testHsc(atLch(p1T))` (reusing `nCol`,
  // zero `negLch`, zero `--gamut--cs1` base cascade tax). Firefox/Safari-without-if keep `testLab(p1T)`
  // (immune to Firefox's 0.001 color-mix alpha quantization).
  const p1TestStd = testHsc(atLch(p1T));
  const p1TestFf = forFn ? null : testLab(p1T);

  const clip = (v, alpha = 1) => d.rel(v, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], alpha);
  const clipped = d.pin(forFn ? clip(inSafe) : clip(inCol, d.zeroNone('alpha')),
    { name: 'clip', reason: 'fit-target-clip' });

  // Chrome & WebKit: full 24-bit float32 in alpha -> carry `0.5 + f1/2` in alpha of `mixB2Std`,
  // compute `t2 = l + dt` directly into `stdFitT` alpha, and map in 1 `color-mix` with `src`.
  const mixB2Std = d.mix('oklch', b1Node, d.rel(p1TestStd, 'oklch', [null, null, null], d.add(0.5, halfHelHsc)));
  const multStd = d.clamp(d.num(0.2, 4), d.div(d.abs(d.sub(d.num(halfAim, 9), h)), d.max(d.num(1e-6, 6), d.abs(d.sub(d.sub(al, 0.5), h)))), 3);
  const dtStd = d.clamp(d.num(-w2, 9), d.mul(d.sub(d.num(+(0.5 + halfAim).toPrecision(9), 9), al), c, multStd), d.num(w2, 9));
  const stdFitT = d.rel(mixB2Std, 'oklch', [null, null, null], d.clamp(d.num(0.0001, 4), d.add(l, dtStd), 1));
  const stdFitMapped = d.rel(d.mix('oklch', src, stdFitT), 'oklch', ['l', d.mul(c, al), 'h'], 1);

  let fitMapped;
  if (forFn) {
    fitMapped = stdFitMapped;
  } else {
    const mixB2Ff = d.mix(
      'oklch',
      d.rel(b1Node, 'oklch', [null, 'c', 'h'], 1),
      d.rel(p1TestFf, 'oklch', [halfDe, null, null], null),
    );
    const multFf = d.clamp(d.num(0.2, 4), d.div(d.abs(d.sub(d.num(halfAim, 9), h)), d.max(d.num(1e-6, 6), d.abs(d.sub(l, h)))), 3);
    const dtFf = d.clamp(d.num(-w2, 9), d.mul(d.sub(d.num(halfAim, 9), l), c, multFf), d.num(w2, 9));
    const t2MixFf = d.mix(
      'oklch',
      d.rel(b1Node, 'oklch', ['l', null, null], 1),
      d.rel(mixB2Ff, 'oklch', [null, d.add(1, dtFf), null], null),
    );
    const ffInG = d.min(r, g, b, d.sub(1, d.max(r, g, b)));
    // ProPhoto rays can leave the gamut and re-enter it. Both engines
    // without the if() shortcut need to keep an in-gamut source intact.
    // Safari clips negative channels to zero. Require a positive interior.
    const margin = d.input('--gamut--fs-margin', { kind: 'num', defaultVal: 1e-5 });
    const ffInFlag = d.rel(
      d.rel(src, tgt, [0, 0, 0], d.sign(d.add(ffInG, margin))),
      'oklch',
      [null, null, null],
      'alpha',
    );
    const ffFitT = d.rel(
      d.mix('oklch', t2MixFf, ffInFlag),
      'oklch',
      [d.max(d.num(0.0001, 4), d.sub(d.add(l, c), 1), d.sub(d.mul(2, al), 1)), null, null],
      1,
    );
    const ffFitC = d.rel(
      d.mix('oklch', d.rel(src, 'oklch', [null, 'c', 'h'], 'alpha'), ffFitT),
      'oklch',
      [null, d.mul(c, l), 'h'],
      1,
    );
    const ffFitMapped = d.mix('oklch', d.rel(src, 'oklch', ['l', null, null], 'alpha'), ffFitC);
    const branch = `${FIREFOX_SUPPORTS} or (${WEBKIT_WITHOUT_IF})`;
    fitMapped = d.select([{ cond: { kind: 'supports', feature: branch }, value: ffFitMapped }], stdFitMapped);
  }

  const fitOpaque = d.rel(fitMapped, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null);
  const fitAlphaCarry = d.rel(inCol, tgt, [null, null, null], d.add(0.5, d.mul(0.5, al)));
  const fitOut = d.rel(d.mix(tgt, fitOpaque, fitAlphaCarry), tgt, ['r', 'g', 'b'], d.sub(d.mul(2, al), 1));

  d.meta.projection = {
    first: clipped, input: d.rel(inSafe, tgt, ['r', 'g', 'b'], forFn ? 1 : d.zeroNone('alpha')),
    solution: forFn ? fitMapped : fitOut, shared: midNode ? [src, nCol, midNode, eNode, b1Node] : [src, nCol, eNode, b1Node],
  };
  d.output('--gamut-out', fitOut);
  return d;
}

// ---------------------------------------------------------------------------
// 2. screen-edge. Static evaluation keeps the two bisections. The class
// and function emitters replace the outer search with edgeFaces().
// ---------------------------------------------------------------------------
const EDGE_WIDTHS = Array.from({ length: 14 }, (_, k) => 0.768 / 2 ** (k + 1));
const EDGE_COARSE = EDGE_WIDTHS.slice(0, 7);
const EDGE_FINE = [0.0128, 0.0064, 0.0032, 0.0016, 0.0008, 0.0004, 0.0002, 0.0001];

export function buildScreenEdgeDag({ edgeL = 0.15, forFn = false } = {}) {
  const d = new Dag('screen-edge');
  const W0 = 1.5, NC = 7, NF2 = 6;
  const span2 = 0.05, padLo2 = 0.03086;

  const inCol = buildSeedInput(d, { forFn });
  const inGuard = d.guardNoneHue(inCol, { preserveAlpha: false, preserveHdr: false });
  const tgt = buildTargetSelect(d, forFn ? '--_t' : '--gamut-target', forFn);
  const l = d.ch('l'), a = d.ch('a'), b = d.ch('b'), c = d.ch('c'), h = d.ch('h'), al = d.ch('alpha');
  const r = d.ch('r'), g = d.ch('g');

  // Chrome 158 none-hue normalization on achromatic/low-chroma inputs (0 cost on WebKit/Firefox)
  const chromeCleanLab = d.rel(inCol, 'oklab', [
    'l',
    d.mul(a, d.pos(d.sub(d.hypot(a, b), d.num(0.0001, 4)))),
    d.mul(b, d.pos(d.sub(d.hypot(a, b), d.num(0.0001, 4)))),
  ], 1);
  const chromeSeSd = d.mix(
    'oklch',
    d.rel(inCol, 'oklch', ['l', 'c', 'h'], 1),
    d.rel(chromeCleanLab, 'oklch', ['l', 'c', 'h'], 1),
    { pA: 1, pB: 0 },
  );
  const seSd = d.select([
    { cond: { kind: 'supports', feature: 'alpha-not-firefox' }, value: chromeSeSd },
  ], inGuard);

  // FL5 <number> register for --gamut-rel (initial-value: 0 -> shifted by -1 so invalid falls back to 1 + 0 = 1)
  const relIn = d.input('--gamut-rel', { kind: 'num', defaultVal: 1 });
  const relM1 = d.pin(d.sub(relIn, 1), { name: '--gamut--n0', reason: 'fl5-rel-guard' });
  const relVal = d.add(1, relM1);

  d.addModifier('.gamut-screen-edge', [{ name: '--gamut--tgt', node: d.input('--gamut-target', { kind: 'kw' }) }]);
  d.addKeyframe(CURRENT_KEYFRAME);

  // Non-folded hue read `min(1e9, h)` resolves `none` hue to 0 per CSS Color 4 §4.4
  const resolvedH = d.min(d.num(1e9), h);

  // Equivalent min/max gamut signed-distance predicates (0 abs(), 5 ops vs 9 ops):
  //   0.5 - max(|r-.5|, |g-.5|, |b-.5|) === min(r, g, b, 1 - max(r, g, b))
  //   0.5 - max(r-.5, |g-.5|, |b-.5|)   === min(g, b, 1 - max(r, g, b))
  const inCube = d.min(r, g, b, d.sub(1, d.max(r, g, b)));
  const inSliver = d.min(g, b, d.sub(1, d.max(r, g, b)));
  const s1 = d.sign(d.sub(inCube, d.num(1e-6, 1)));
  const s2 = d.sign(d.add(inSliver, d.num(0.004, 1)));
  const s2f = d.sign(d.sub(inSliver, d.num(1e-6, 1)));

  // Zero-mix OKLCh state-in-color step with binary `sign(gExpr)` in `alpha` (0 or 1 after [0,1] clamp ->
  // immune to WebKit/Firefox alpha quantization and deletes 22 `sign()` calls in `oklch`).
  const inG = d.sub(inCube, d.num(1e-6, 1));
  const inS2 = d.add(inSliver, d.num(0.004, 1));
  const inS2f = d.sub(inSliver, d.num(1e-6, 1));
  const sicOklchStep = (cur, w, gExpr = inG, oneSided = false) => {
    const test = d.rel(cur, tgt, ['r', 'g', 'b'], d.sign(gExpr));
    const delta = oneSided
      ? d.mul(d.sub(al, 1), d.num(+(2 * w).toPrecision(6), 6))
      : d.sub(d.mul(al, d.num(+(2 * w).toPrecision(6), 6)), d.num(+w.toPrecision(6), 6));
    return d.rel(test, 'oklch', ['l', d.max(d.num(0.021, 3), d.add(c, delta)), 'h'], 1);
  };

  // Pin search origin (--gamut--c0) with `/none` alpha
  const src = d.pin(
    d.rel(seSd, 'oklch', [d.max(l, d.num(edgeL, 4)), 0, resolvedH], null),
    { name: '--gamut--c0', allowMissingAlpha: true, reason: 'se-src' },
  );

  // Exit 1 (full cube s1): 14 zero-mix OKLCh SIC steps (0.768 -> 0.0000469, 0 color-mix()) with 1 mid-way (l, h)
  // reset from src after step 6 (eliminates float32 transfer-function drift in WebKit) + tiny white-roof secant
  // for c <= 0.021. Because 0.768 - 0.384 - 0.192 = 0.192 spans [0.021, 0.384] which covers 100% of sRGB (max C
  // 0.3225) and Display P3 (max C 0.3685), both screenEdgeConcaveGateCss (class) and `forFn` (--gamut-screen-edge())
  // skip the first 2 wide-gamut prefix steps on sRGB & Display P3 with 0.0e+0 bit-exact parity!
  let c1Sic = d.rel(src, 'oklch', ['l', d.num(0.768, 4), 'h'], 1);
  for (const [k, width] of EDGE_WIDTHS.entries()) {
    c1Sic = sicOklchStep(c1Sic, width, inG);
    if (k === 1 && forFn) {
      const fast192 = d.rel(src, 'oklch', ['l', d.num(0.192, 4), 'h'], 1);
      c1Sic = d.select([
        { cond: { kind: 'style', prop: '--_t', value: 'srgb' }, value: fast192 },
        { cond: { kind: 'style', prop: '--_t', value: 'display-p3' }, value: fast192 },
        { cond: { kind: 'style', prop: '--_t', value: 'a98-rgb' }, value: c1Sic },
        { cond: { kind: 'style', prop: '--_t', value: 'rec2020' }, value: c1Sic },
        { cond: { kind: 'style', prop: '--_t', value: 'prophoto-rgb' }, value: c1Sic },
        { cond: { kind: 'media', query: '(color-gamut: rec2020)' }, value: c1Sic },
      ], fast192);
    }
    if (k === 6) {
      c1Sic = d.mix('oklch', d.rel(src, 'oklch', ['l', null, 'h'], 1), d.rel(c1Sic, 'oklch', [null, 'c', null], 1));
    }
  }
  const c1Mid = d.pin(
    d.mix('oklch', d.rel(src, 'oklch', ['l', null, 'h'], 1), d.rel(c1Sic, 'oklch', [null, 'c', null], 1)),
    { name: '--gamut--c1', reason: 'se-c1' },
  );
  const g0Roof = d.rel(
    d.rel(src, tgt, [0, 0, 0], d.add(0.5, d.mul(4, inCube))),
    'oklch',
    ['alpha', null, null],
    1,
  );
  const g1Roof = d.rel(
    d.rel(c1Mid, tgt, [0, 0, 0], d.add(0.5, d.mul(4, inCube))),
    'oklch',
    [null, 'alpha', null],
    1,
  );
  const roofFrac = d.rel(
    d.mix('oklch', g0Roof, g1Roof),
    'oklch',
    [d.clamp(0, d.div(d.sub(l, 0.5), d.max(d.num(1e-6, 6), d.sub(l, c))), 1), null, null],
    1,
  );
  const c1 = d.rel(
    d.mix('oklch', d.rel(c1Mid, 'oklch', [null, 'c', null], 1), roofFrac),
    'oklch',
    [null, d.mul(c, d.add(1, d.mul(d.sub(l, 1), d.pos(d.sub(d.num(0.02101, 5), c))))), null],
    null,
  );

  // Exit 2 (concave blue & ProPhoto sliver s2 -> s2f): 7 coarse + 8 fine (0.0128 -> 0.0001) zero-mix OKLCh SIC steps.
  let eSic = d.rel(src, 'oklch', ['l', d.num(0.768, 4), 'h'], 1);
  for (const w of EDGE_COARSE) {
    eSic = sicOklchStep(eSic, w, inS2);
  }
  const eNode = d.pin(
    d.mix('oklch', d.rel(src, 'oklch', ['l', null, 'h'], 1), d.rel(eSic, 'oklch', [null, d.max(0, d.sub(c, d.num(0.03, 3))), null], 1)),
    { name: '--gamut--c2', reason: 'se-e' },
  );
  let c2Fine = d.rel(eNode, 'oklch', ['l', d.add(c, d.num(0.0256, 4)), 'h'], 1);
  EDGE_FINE.forEach((w, idx) => {
    c2Fine = sicOklchStep(c2Fine, w, inS2f, idx === EDGE_FINE.length - 1);
  });
  const c2Pt = d.rel(
    c2Fine,
    'oklch',
    ['l', d.max(0, d.sub(c, d.num(0.00004, 5))), 'h'],
    d.div(d.mul(d.max(0, d.sub(c, d.num(0.00004, 5))), d.pos(d.sub(c, d.num(0.0211, 4)))), d.num(W0, 4)),
  );
  const c2Res = d.rel(
    d.rel(c2Pt, tgt, [0, 0, 0], d.mul(al, d.max(0, s1))),
    'oklch',
    ['alpha', null, null],
    1,
  );
  const b1Node = d.pin(d.mix('oklch', c2Res, c1), { name: '--gamut--c3', reason: 'se-b1' });

  // In-gamut lower bound (alpha in {0.5, 1} -> 2*al - 1 in {0, 1}: never alpha=0, never negative hue wrap!)
  const margin = d.num(0.0002, 1);
  const inFlag = d.rel(
    d.rel(seSd, tgt, [0, 0, 0], d.add(0.75, d.mul(0.25, d.sign(d.add(inCube, margin))))),
    'oklch',
    [null, null, null],
    'alpha',
  );
  const inTest = d.rel(
    d.mix('oklch', d.rel(seSd, 'oklch', ['l', 'c', null], null), inFlag),
    'oklch',
    [null, null, d.min(150, d.mul(d.div(d.mul(c, d.max(l, d.num(edgeL, 4))), d.max(l, d.num(1e-6, 6))), d.sub(d.mul(2, al), 1), 100))],
    null,
  );
  const edgeC = d.rel(
    d.mix('oklch', b1Node, inTest),
    'oklch',
    [null, d.max(c, d.mul(l, d.num(W0, 4)), d.div(h, 100)), null],
    null,
  );
  const edgeRaw = d.rel(
    d.mix('oklch', d.rel(seSd, 'oklch', ['l', null, resolvedH], 1), edgeC),
    'oklch',
    ['l', d.mul(relVal, c, d.min(1, d.div(l, d.num(edgeL, 4))), d.pos(d.sub(d.mul(l, d.sub(1, l)), d.num(1e-6, 6)))), 'h'],
    1,
  );
  const edgeOpaque = d.rel(
    d.rel(
      d.rel(edgeRaw, tgt, [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null),
      'oklab',
      ['l', d.mul(1000, a), d.mul(1000, b)],
      null,
    ),
    'oklch',
    ['l', d.div(c, 1000), 'h'],
    null,
  );
  const edgeOut = d.rel(
    d.mix('oklch', edgeOpaque, d.rel(inCol, 'oklch', [null, null, null], d.add(0.5, d.mul(0.5, al)))),
    'oklch',
    ['l', 'c', 'h'],
    d.sub(d.mul(2, al), 1),
  );
  d.output('--gamut-out', edgeOut);
  return d;
}

// ---------------------------------------------------------------------------
// 3. pipe — 64-combo (8x8) zero-@container zero-if() 2-stage runtime stage mux
// ---------------------------------------------------------------------------
function parsePipeOpIndex(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const s = String(raw).trim();
  const namedIdx = PIPE_V2_OPS.indexOf(s.replace(/^--gamut-op-/, ''));
  if (namedIdx >= 0) return namedIdx;
  const col = parseColor(s);
  if (!col) return 0;
  const lin = convertColor(col, 'srgb-linear');
  const b0 = (lin.coords[0] ?? 0) >= CONTRAST_Y_FLIP ? 1 : 0;
  const b1 = (lin.coords[1] ?? 0) >= CONTRAST_Y_FLIP ? 1 : 0;
  const b2 = (lin.coords[2] ?? 0) >= CONTRAST_Y_FLIP ? 1 : 0;
  return b0 | (b1 << 1) | (b2 << 2);
}

function parsePipeAmountPct(raw) {
  if (raw === undefined || raw === null || raw === '') return 0.25;
  const s = String(raw).trim();
  if (s.endsWith('%')) {
    const v = parseFloat(s);
    return Number.isFinite(v) ? v / 100 : 0.25;
  }
  const v = Number(s);
  return Number.isFinite(v) ? v : 0.25;
}

export function buildPipeDag() {
  const d = new Dag('pipe');
  const inCol = d.input('--gamut-in', { kind: 'color', defaultVal: 'transparent', noneSafe: true, symbolic: true });
  const sev = d.input('--gamut-severity', { kind: 'num', defaultVal: 1 });
  const r = d.ch('r'), g = d.ch('g'), b = d.ch('b');

  // Public op-token declarations on `.gamut-pipe` (matching stage-mux.mjs PIPE_V2_OPS)
  const modDecls = PIPE_V2_OPS.map((opName, i) => ({
    name: `--gamut-op-${opName}`,
    node: d.raw(opToken(i), { kind: 'color' }),
  }));

  const gateRgb = (cRef, mask) => {
    const cNode = d.nodes[cRef.id];
    const noA = (cNode.op === 'rel' && cNode.alpha === null)
      ? cRef
      : d.rel(cRef, 'srgb-linear', ['r', 'g', 'b'], null);
    return d.mix('srgb-linear', noA, mask);
  };
  const gateAlpha = (cRef, mask) => d.mix(
    'srgb-linear',
    d.rel(cRef, 'srgb-linear', ['alpha', 0, 0], null),
    mask,
  );

  const reduceTree = (leaves) => {
    let cur = leaves;
    while (cur.length > 1) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) {
        next.push(i + 1 < cur.length ? d.mix('srgb-linear', cur[i], cur[i + 1]) : cur[i]);
      }
      cur = next;
    }
    return cur[0];
  };

  // Build 8 stage operations in DAG IR for a given stage source node
  const buildStageOps = (srcRef, srcCssStr, evalSrcJs) => {
    const al = d.ch('alpha');
    const lum = d.add(d.mul(d.num(0.2126, 4), r), d.mul(d.num(0.7152, 4), g), d.mul(d.num(0.0722, 4), b));
    const rhScale = d.rel(srcRef, 'srgb-linear', ['r', 'g', 'b'], d.div(1, d.add(1, d.max(0, lum))));
    const sevCl = d.clamp(0, sev, 1);
    const deutanSrc = d.rel(srcRef, 'srgb-linear', ['r', 'g', 'b'], sevCl);
    const chRgb = [r, g, b];
    const deutanChs = MACHADO_MATRICES.deutan.map((row, i) => {
      const terms = [];
      for (let j = 0; j < 3; j++) {
        if (j === i) continue;
        terms.push(d.mul(d.num(+row[j].toPrecision(4), 4), d.sub(chRgb[j], chRgb[i])));
      }
      return d.clamp(0, d.add(chRgb[i], d.mul(al, d.add(...terms))), 1);
    });

    return [
      srcRef, // 0: pass
      d.rel(srcRef, 'srgb-linear', [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null), // 1: fit-srgb (monotone transfer -> identical to srgb clamp, 0 powf!)
      d.rel(srcRef, 'display-p3', [d.clamp(0, r, 1), d.clamp(0, g, 1), d.clamp(0, b, 1)], null), // 2: fit-p3
      d.rel(rhScale, 'srgb-linear', [d.mul(r, al), d.mul(g, al), d.mul(b, al)], null), // 3: hdr-reinhard (1 lum eval via alpha)
      d.rel(deutanSrc, 'srgb-linear', deutanChs, null), // 4: cvd-deutan (1 severity clamp via alpha)
      d.mat3(srcRef, [[1.23514, -0.207727, -0.0274057], [0.0119371, 0.977782, 0.0102793], [0.000801953, 0.0121565, 0.987042]], { space: 'srgb-linear', alpha: null, minSf: 6 }), // 5: relight-a (conjugated to srgb-linear)
      // 6: tint (reads percentage --gamut-pipe-amount, default 25%)
      d.raw(`color-mix(in oklab, white var(--gamut-pipe-amount, 25%), ${srcCssStr})`, {
        kind: 'color',
        symbolic: true,
        jsEval: (env) => {
          const sCol = evalSrcJs(env);
          if (!sCol) return null;
          const p = parsePipeAmountPct(env?.inputs?.['--gamut-pipe-amount']);
          return mixColors('oklab', { space: 'srgb', coords: [1, 1, 1], alpha: 1 }, sCol, p, null);
        },
      }),
      // 7: contrast-text
      d.raw(`contrast-color(${srcCssStr})`, {
        kind: 'color',
        symbolic: true,
        jsEval: (env) => evalContrastColorJs(evalSrcJs(env)),
      }),
    ];
  };

  const buildStage = (stage, opProp, srcRef, srcCssStr, evalSrcJs) => {
    // Decode the 3-bit operation code in a single relative-color evaluation matching contrast-color()'s
    // exact luminance flip threshold (CONTRAST_Y_FLIP), packing 7 - op into r.
    const token = d.input(opProp, { kind: 'color', defaultVal: 'black', noneSafe: true });
    const bitOf = (ch) => d.max(0, d.sign(d.sub(ch, d.num(CONTRAST_Y_FLIP, 8))));
    const code = d.pin(
      d.rel(token, 'srgb-linear', [d.sub(7, d.add(bitOf(r), d.mul(2, bitOf(g)), d.mul(4, bitOf(b)))), 0, 0], 1),
      { name: `--gamut--c${stage}`, reason: 'pipe-operation' },
    );
    // An invalid operation must still invalidate the stage even when
    // the registered code falls back to transparent. Validate it once.
    const guarded = d.mix('srgb-linear', code, token, { pB: 0 });
    // Relative alpha clamps to [0,1]. Only distance zero passes the gate.
    const distance = i => d.abs(d.sub(r, 7 - i));
    const ops = buildStageOps(srcRef, srcCssStr, evalSrcJs);
    const weights = ops.map((_, i) =>
      d.rel(i ? code : guarded, 'srgb-linear', [null, null, null], d.sub(1, distance(i))));
    const gated = ops.map((opRef, i) => gateRgb(opRef, weights[i]));
    const rgbRoot = d.mix('srgb-linear', d.mixN('srgb-linear', gated.slice(0, 4)), d.mixN('srgb-linear', gated.slice(4)));
    const notW6 = d.rel(code, 'srgb-linear', [null, null, null], distance(6));
    // Fast alpha mux: only op 6 (tint) alters alpha, and CSS Color 5 alpha mixing is identical in srgb-linear (0 OKLab conversion!)
    const tintAlpha = d.raw(`color-mix(in srgb-linear, white var(--gamut-pipe-amount, 25%), ${srcCssStr})`, {
      kind: 'color',
      symbolic: true,
      jsEval: (env) => {
        const sCol = evalSrcJs(env);
        if (!sCol) return null;
        const p = parsePipeAmountPct(env?.inputs?.['--gamut-pipe-amount']);
        return mixColors('srgb-linear', { space: 'srgb-linear', coords: [1, 1, 1], alpha: 1 }, { space: 'srgb-linear', coords: [0, 0, 0], alpha: sCol.alpha }, p, null);
      },
    });
    const aMux = d.mix('srgb-linear', gateAlpha(srcRef, notW6), gateAlpha(tintAlpha, weights[6]));
    return d.mix(
      'srgb-linear',
      d.rel(rgbRoot, 'srgb-linear', ['r', 'g', 'b'], null),
      d.rel(aMux, 'srgb-linear', [null, null, null], 'r'),
    );
  };

  const evalInJs = (env) => {
    const res = evalDag(d, inCol.id, env);
    return res.ok ? res.value : null;
  };
  const stage1Raw = buildStage('1', '--gamut-op-1', inCol, 'var(--gamut-in, transparent)', evalInJs);
  const pv1 = d.pin(stage1Raw, { name: '--gamut--c0', reason: 'pipe-stage1' });

  const evalPv1Js = (env) => {
    const res = evalDag(d, pv1.id, env);
    return res.ok ? res.value : null;
  };
  const stage2Out = buildStage('2', '--gamut-op-2', pv1, 'var(--gamut--c0)', evalPv1Js);

  d.addModifier('.gamut-pipe', modDecls);
  d.output('--gamut-out', stage2Out);
  return d;
}

// ---------------------------------------------------------------------------
// 4. check — 0-calc() same-element 6-target perceptual in-gamut detector
// ---------------------------------------------------------------------------
export function buildCheckDag() {
  const d = new Dag('check');
  d.addModifier('.gamut-check', [{ name: '--gamut--tgt', node: d.input('--gamut-target', { kind: 'kw' }) }]);

  const faceLoCss = (ch) =>
    `contrast-color(color-mix(in srgb-linear, color(from var(--gamut-in) var(--gamut--tgt) ${ch} ${ch} ${ch} / 1) 10%, color(srgb-linear .201 .201 .201) 90%))`;
  const faceHiCss = (ch) =>
    `contrast-color(color-mix(in srgb-linear, color(from var(--gamut-in) var(--gamut--tgt) ${ch} ${ch} ${ch} / 1) 10%, color(srgb-linear .085 .085 .085) 90%))`;

  const mloCss = `color-mix(in srgb-linear, color-mix(in srgb-linear, ${faceLoCss('r')} 50%, ${faceLoCss('g')} 50%) 66.67%, ${faceLoCss('b')} 33.33%)`;
  const mhiCss = `color-mix(in srgb-linear, color-mix(in srgb-linear, ${faceHiCss('r')} 50%, ${faceHiCss('g')} 50%) 66.67%, ${faceHiCss('b')} 33.33%)`;
  const lokCss = `contrast-color(${mloCss})`;
  const hfCss = `contrast-color(color-mix(in srgb-linear, ${mhiCss} 22%, black 78%))`;
  const excCss = `color-mix(in srgb-linear, ${lokCss} 25%, black 75%)`;
  const inhCss = `color(from ${hfCss} srgb-linear 0 0 0 / r)`;
  const outCss = `contrast-color(color-mix(in srgb-linear, ${excCss} 50%, ${inhCss} 50%))`;

  const evalCheckJs = (env) => {
    const rawIn = env?.inputs?.['--gamut-in'];
    const src = parseColor(rawIn);
    if (!src) return null;
    const sp = resolveTargetSpaceJs(env);
    const inTgt = convertColor(src, sp);
    const chProj = (v) => {
      const grayTgt = { space: sp, coords: [v ?? 0, v ?? 0, v ?? 0], alpha: 1 };
      return convertColor(grayTgt, 'srgb-linear');
    };
    const biasLo = { space: 'srgb-linear', coords: [0.201, 0.201, 0.201], alpha: 1 };
    const biasHi = { space: 'srgb-linear', coords: [0.085, 0.085, 0.085], alpha: 1 };
    const black = { space: 'srgb-linear', coords: [0, 0, 0], alpha: 1 };

    const lo = inTgt.coords.map((v) => evalContrastColorJs(mixColors('srgb-linear', chProj(v), biasLo, 0.1, 0.9)));
    const hi = inTgt.coords.map((v) => evalContrastColorJs(mixColors('srgb-linear', chProj(v), biasHi, 0.1, 0.9)));
    const mlo = mixColors('srgb-linear', mixColors('srgb-linear', lo[0], lo[1], 0.5, 0.5), lo[2], 0.6667, 0.3333);
    const mhi = mixColors('srgb-linear', mixColors('srgb-linear', hi[0], hi[1], 0.5, 0.5), hi[2], 0.6667, 0.3333);
    const lok = evalContrastColorJs(mlo);
    const hf = evalContrastColorJs(mixColors('srgb-linear', mhi, black, 0.22, 0.78));
    const exc = mixColors('srgb-linear', lok, black, 0.25, 0.75);
    const inh = { space: 'srgb-linear', coords: [0, 0, 0], alpha: hf.coords[0] ?? 0 };
    const res = evalContrastColorJs(mixColors('srgb-linear', exc, inh, 0.5, 0.5));
    return convertColor(res, 'srgb');
  };

  const out = d.raw(outCss, {
    kind: 'color',
    ambient: ['--gamut-target'],
    symbolic: true,
    jsEval: evalCheckJs,
  });
  d.output('--gamut-in-gamut', out);
  return d;
}

// ---------------------------------------------------------------------------
// 5. alpha — CSS Color 5 alpha() + HDR-safe WebKit Q3 guard
// ---------------------------------------------------------------------------
export function buildAlphaDag({ forFn = false } = {}) {
  const d = new Dag('alpha');
  const rawIn = d.input('--gamut-in', { kind: 'color', noneSafe: false, symbolic: true });
  if (!forFn) {
    d.addModifier('.gamut-alpha', [{ name: '--gamut--cq-in', node: rawIn }]);
  }
  const inForGuard = forFn ? rawIn : d.input('--gamut--cq-in', { kind: 'color', fallback: rawIn, noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(inForGuard, { preserveAlpha: true, preserveHdr: true });
  const alphaVal = d.input('--gamut-alpha-value', { kind: 'num', fallback: d.ch('alpha') });

  const nativeIn = forFn
    ? d.guardNoneHue(rawIn, { preserveAlpha: true, preserveHdr: true })
    : d.input('--gamut--al-in', { kind: 'color', fallback: rawIn, noneSafe: false, symbolic: true });
  const nativeAlpha = d.alphaFn(nativeIn, alphaVal);
  const webkitFallback = d.rel(inSafe, 'srgb', ['r', 'g', 'b'], alphaVal);
  const out = d.select([{ cond: { kind: 'supports', feature: 'not-native-alpha' }, value: webkitFallback }], nativeAlpha);
  d.output('--gamut-out', out);
  return d;
}

// ---------------------------------------------------------------------------
// 6. color-equal — CSS Color 4 §12 equality with Firefox 10-arg mixN + readback
// ---------------------------------------------------------------------------
const EQ_PROBES = [
  ['srgb', [7, 7, 7]],
  ['hsl', [77, 77, 77]],
  ['hwb', [77, 31, 18]],
];

const FF_EQ_PROBES = [
  ['srgb', [7, 7, 7]],
  ['display-p3', [7, 7, 7]],
  ['srgb-linear', [7, 7, 7]],
  ['rec2020', [7, 7, 7]],
  ['a98-rgb', [7, 7, 7]],
  ['prophoto-rgb', [7, 7, 7]],
  ['xyz-d65', [7, 7, 7]],
  ['xyz-d50', [7, 7, 7]],
  ['hsl', [77, 77, 77]],
  ['hwb', [77, 31, 18]],
];

export function buildColorEqualDag() {
  const d = new Dag('color-equal');
  const eqA = d.input('--gamut-equal-a', { kind: 'color', noneSafe: true, symbolic: true });
  const eqB = d.input('--gamut-equal-b', { kind: 'color', noneSafe: true, symbolic: true });
  const l = d.ch('l'), a = d.ch('a'), b = d.ch('b'), al = d.ch('alpha');

  const probeQ = (sp) => d.color(sp, [null, null, null], d.num(0.314, 4));
  const probeP = (sp, coords) => d.color(sp, coords.map((v) => d.num(v, 4)), sp === 'oklab' ? d.num(0.314, 4) : 1);
  const fill2 = (x, sp, coords) => d.mix(sp, d.mix(sp, x, probeQ(sp)), probeP(sp, coords), { pB: 0 });
  const fill3 = (x, sp, coords) => d.mixN(sp, [x, probeQ(sp), { color: probeP(sp, coords), pct: 0 }]);

  const andFlags = (fs) => {
    let cur = fs;
    while (cur.length > 1) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) {
        next.push(i + 1 < cur.length ? d.mix('oklab', cur[i], cur[i + 1]) : cur[i]);
      }
      cur = next;
    }
    return cur[0];
  };

  const pOk = [0.314, 7, 7];
  const oa2 = fill2(eqA, 'oklab', pOk);
  const ob2 = fill2(eqB, 'oklab', pOk);
  const pa2 = andFlags(EQ_PROBES.map(([sp, cs]) => fill2(eqA, sp, cs)));
  const pb2 = andFlags(EQ_PROBES.map(([sp, cs]) => fill2(eqB, sp, cs)));
  const selectFf = (ffVal, stdVal) => d.select([
    { cond: { kind: 'supports', feature: 'firefox' }, value: ffVal },
  ], stdVal);
  const oa = selectFf(fill3(eqA, 'oklab', pOk), oa2);
  const ob = selectFf(fill3(eqB, 'oklab', pOk), ob2);
  const pa = selectFf(d.mixN('oklab', FF_EQ_PROBES.map(([sp, cs]) => fill3(eqA, sp, cs))), pa2);
  const pb = selectFf(d.mixN('oklab', FF_EQ_PROBES.map(([sp, cs]) => fill3(eqB, sp, cs))), pb2);

  const diffLab = (x, y) => d.mix(
    'oklab',
    d.rel(x, 'oklab', ['l', 'a', 'b'], 1),
    d.rel(y, 'oklab', [d.sub(1, l), d.neg(a), d.neg(b)], 1),
  );
  const diffAl = (x, y, chs) => d.rel(
    d.mix('oklab', d.rel(x, 'oklab', [0, 'alpha', 0], 1), d.rel(y, 'oklab', [0, d.neg(al), 0], 1)),
    'oklab',
    chs,
    1,
  );

  const maxDiff = d.max(d.abs(d.sub(l, 0.5)), d.abs(a), d.abs(b));
  const chL = d.rel(diffLab(oa, ob), 'oklab', [d.mul(4, maxDiff), 0, 0], 1);
  const chA = d.rel(diffLab(pa, pb), 'oklab', [0, d.mul(d.num(0.04, 4), maxDiff), 0], 1);
  const dAO = diffAl(oa, ob, [0, 0, d.mul(8, d.abs(a))]);
  const dA = diffAl(eqA, eqB, [0, d.mul(8, d.abs(a)), 0]);
  // Unclamped XYZ difference: WebKit and Firefox pre-clamp HDR L > 1 in color-mix(in oklab),
  // which otherwise collapses distinct HDR colors (e.g. srgb-linear 1 vs 2 vs 4) to oklab(1 0 0).
  const diffXyz = d.mix(
    'xyz-d65',
    d.rel(eqA, 'xyz-d65', ['x', 'y', 'z'], 1),
    d.rel(eqB, 'xyz-d65', [d.neg('x'), d.neg('y'), d.neg('z')], 1),
  );
  const hdrFlag = d.max(0, d.sign(d.sub(d.max(d.abs('x'), d.abs('y'), d.abs('z')), d.num(0.0001, 5))));
  const chX = d.rel(diffXyz, 'xyz-d65', [hdrFlag, hdrFlag, hdrFlag], 1);

  const eqRaw = d.rel(
    d.mix('oklab', d.mix('oklab', chL, chA), d.mix('oklab', d.mix('oklab', dAO, dA), chX)),
    'oklab',
    [d.clamp(0, d.add(d.sign(d.sub(d.num(0.000005, 6), d.max(l, a, b))), 1), 1), 0, 0],
    1,
  );
  const eq0 = d.pin(eqRaw, { name: '--gamut--ce0', reason: 'color-equal-readback' });
  d.output('--gamut-equal', d.readback(eq0, 'oklab(1 0 0)', d.num(1), d.num(0)));
  return d;
}

// ---------------------------------------------------------------------------
// 7. light-dark — native light-dark() with registered inherited tokens
// ---------------------------------------------------------------------------
export function buildLightDarkDag() {
  const d = new Dag('light-dark');
  const light = d.input('--gamut-light', { kind: 'color', noneSafe: true, symbolic: true });
  const dark = d.input('--gamut-dark', { kind: 'color', noneSafe: true, symbolic: true });
  d.output('--gamut-out', d.lightDark(light, dark));
  return d;
}

// ---------------------------------------------------------------------------
// 8. adapt — CIE Bradford chromatic adaptation (with optional shared WebKit guard)
// ---------------------------------------------------------------------------
export function buildAdaptDag({ sharedGuard = false, forFn = false } = {}) {
  const d = new Dag('adapt');

  const wpNodes = {};
  for (const id of ADAPT_ILLUMINANTS) {
    const [x, y, z] = WHITE_POINTS_XYZ[id];
    const tok = d.color('xyz-d65', [d.num(x, 5), d.num(y, 5), d.num(z, 5)], 1);
    d.addRootToken(`--gamut-${id}`, tok);
    wpNodes[id] = tok;
  }

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: 'black', noneSafe: false, symbolic: true });
  if (!forFn) {
    d.addModifier('.gamut-adapt', [{ name: '--gamut--cq-in', node: rawIn }]);
  }
  const inForGuard = forFn ? rawIn : d.input('--gamut--cq-in', { kind: 'color', fallback: d.input('--gamut-in', { kind: 'color', noneSafe: false, symbolic: true }), noneSafe: false, symbolic: true });
  const inSafe = sharedGuard
    ? d.select([{ cond: { kind: 'supports', feature: 'not-alpha' }, value: d.raw('var(--gamut--cq-in)', { kind: 'color', symbolic: true }) }], rawIn)
    : d.guardNoneHue(inForGuard, { preserveAlpha: true, preserveHdr: true });
  const fromIn = d.input('--gamut-from', { kind: 'color', fallback: wpNodes.d65, noneSafe: true, symbolic: false });
  const toIn = d.input('--gamut-to', { kind: 'color', fallback: wpNodes.d50, noneSafe: true, symbolic: false });

  const cone = d.pin(
    d.mat3(inSafe, BRADFORD_FWD, { space: 'xyz-d65', alpha: 1, minSf: 6 }),
    { name: '--gamut--c1', reason: 'adapt-cone' },
  );

  const coneRow = (row) => {
    const kw = SPACE_CHANNELS['xyz-d65'];
    return d.add(...row.map((k, j) => d.mul(d.num(k, 6), d.ch(kw[j]))));
  };
  const toLog = d.rel(toIn, 'xyz-d65', BRADFORD_FWD.map((r) => d.log(d.max(d.num(1e-30), coneRow(r)))), 1);
  const fromLog = d.rel(fromIn, 'xyz-d65', BRADFORD_FWD.map((r) => d.neg(d.log(d.max(d.num(1e-30), coneRow(r))))), 1);
  const gain = d.pin(
    d.rel(d.mix('xyz-d65', toLog, fromLog), 'xyz-d65', [
      d.exp(d.mul(2, d.ch('x'))),
      d.exp(d.mul(2, d.ch('y'))),
      d.exp(d.mul(2, d.ch('z'))),
    ], 1),
    { name: '--gamut--c0', reason: 'adapt-gain' },
  );

  const negGain = d.rel(gain, 'xyz-d65', [d.neg(d.ch('x')), d.neg(d.ch('y')), d.neg(d.ch('z'))], 1);
  const sp = d.rel(d.mix('xyz-d65', cone, gain), 'xyz-d65', [
    d.mul(2, d.ch('x'), d.ch('x')),
    d.mul(2, d.ch('y'), d.ch('y')),
    d.mul(2, d.ch('z'), d.ch('z')),
  ], 1);
  const sm = d.rel(d.mix('xyz-d65', cone, negGain), 'xyz-d65', [
    d.mul(-2, d.ch('x'), d.ch('x')),
    d.mul(-2, d.ch('y'), d.ch('y')),
    d.mul(-2, d.ch('z'), d.ch('z')),
  ], 1);

  const xyzOut = d.mat3(d.mix('xyz-d65', sp, sm), BRADFORD_INV, { space: 'xyz-d65', alpha: null, minSf: 6 });
  const alphaCarry = d.rel(rawIn, 'xyz-d65', [null, null, null], d.add(0.5, d.mul(0.5, d.ch('alpha'))));
  d.output('--gamut-out', d.rel(d.mix('xyz-d65', xyzOut, alphaCarry), 'xyz-d65', ['x', 'y', 'z'], d.sub(d.mul(2, d.ch('alpha')), 1)));
  return d;
}

// ---------------------------------------------------------------------------
// 9. kelvin — CIE 1931 Planckian locus (1,000–25,000 K) + Ohno (2014) Duv tint
// ---------------------------------------------------------------------------
// 2-hop [3/3] rational unit-normal formulation: 0 @property, 0 pow(), 0 hypot(), 0 color-mix(), 0 if().
// Exact 0 error at Duv = 0; max XYZ error 3.98e-4 across 1,000–25,000 K x [-0.05, 0.05] (gate: 1e-3).
const KELVIN_U = Object.freeze([0.1813, 0.207, 1.17, 1.09, 1.39]);
const KELVIN_V = Object.freeze([0.2617, 0.1937, 2.109, -0.3595, 6.586]);
const KELVIN_NU = Object.freeze([-1.02, 1.739, -1.625, 2.483, -0.5006, -1.019, 20.15]);
const KELVIN_NV = Object.freeze([0.03366, 6.334, -23.08, 70.66, 2.587, -18.6, 69.12]);

export function buildKelvinDag() {
  const d = new Dag('kelvin');
  const tempIn = d.input('--gamut-temp', { kind: 'num', defaultVal: 6500 });
  const duvIn = d.input('--gamut-duv', { kind: 'num', defaultVal: 0 });
  const x = d.ch('x'), y = d.ch('y');

  const mired = d.div(1000, d.clamp(1000, tempIn, 25000));
  const duv = d.clamp(d.num(-0.05, 4), duvIn, d.num(0.05, 4));
  const kvIn = d.color('xyz-d65', [mired, duv, 0], 1);
  const rat2 = (c) => d.div(
    d.add(d.num(c[0], 4), d.mul(x, d.add(d.num(c[1], 4), d.mul(x, d.num(c[2], 4))))),
    d.add(1, d.mul(x, d.add(d.num(c[3], 4), d.mul(x, d.num(c[4], 4))))),
  );
  const rat3 = (c) => d.div(
    d.add(d.num(c[0], 5), d.mul(x, d.add(d.num(c[1], 5), d.mul(x, d.add(d.num(c[2], 5), d.mul(x, d.num(c[3], 5))))))),
    d.add(1, d.mul(x, d.add(d.num(c[4], 5), d.mul(x, d.add(d.num(c[5], 5), d.mul(x, d.num(c[6], 5))))))),
  );
  const uv = d.rel(kvIn, 'xyz-d65', [
    d.add(rat2(KELVIN_U), d.mul(y, rat3(KELVIN_NU))),
    d.add(rat2(KELVIN_V), d.mul(y, rat3(KELVIN_NV))),
    0,
  ], 1);
  const safeY = d.max(d.num(0.025, 4), y);
  const out = d.rel(uv, 'xyz-d65', [
    d.div(d.mul(1.5, x), safeY),
    1,
    d.sub(d.div(d.sub(4, x), d.mul(2, safeY)), 5),
  ], 1);
  d.output('--gamut-out', out);
  return d;
}

// Helper for compact CSS formatting of 3x3 matrix rows in fast-path rules.
const fmtMatRows = (m, chs = 'xyz') => m.map((row) =>
  `calc(${row.map((v, j) => `${j ? (v < 0 ? ' - ' : ' + ') : (v < 0 ? '-' : '')}${Math.abs(v)} * ${chs[j]}`).join('')})`,
).join(' ');

const RELIGHT_A_LIN = [[1.23514, -0.207727, -0.0274057], [0.0119371, 0.977782, 0.0102793], [0.000801953, 0.0121565, 0.987042]];

// Lazy if(style()) 2-stage dispatch for .gamut-pipe on Chrome 159 / WebKit 27.2:
// 1. Dispatches directly on `--gamut-op-1`/`--gamut-op-2` tokens (deleting both 3-bit op decoders `--gamut--c1`/`--gamut--c2`).
// 2. Keeps 1 lazy Stage-1 `aKeep` (`--gamut--dp-a1`, exact Chrome & WebKit parity on `alpha = none`, flat if()
//    with no nested if()-inside-color-mix() WebKit penalty) and deletes Stage-2 `aKeep` + 6 Stage-2 color-mix()
//    completely (Stage 1 `--gamut--c0` always outputs a finite alpha, so Stage 2 preserves `/ alpha` in srgb-linear).
function pipeLazyIfCss() {
  const relightRows = fmtMatRows(RELIGHT_A_LIN, 'rgb');
  const deutanRows = MACHADO_MATRICES.deutan.map((row, i) => {
    const ch = 'rgb'[i];
    const terms = row.map((v, j) => (j === i ? null : `${v < 0 ? '- ' : '+ '}${Math.abs(+v.toPrecision(4))} * (${'rgb'[j]} - ${ch})`)).filter(Boolean).join(' ').replace(/^\+\s*/, '');
    return `clamp(0, ${ch} + clamp(0, var(--gamut-severity, 1), 1) * (${terms}), 1)`;
  }).join(' ');
  const reinhardRows = 'r g b'.split(' ').map((c) => `calc(${c} / (1 + max(0, .2126 * r + .7152 * g + .0722 * b)))`).join(' ');
  const a1Expr = 'color(from color-mix(in srgb-linear, color-mix(in srgb-linear, color(from var(--gamut-in, transparent) srgb-linear alpha 0 0 / none), color(srgb-linear none none none / 1)), color-mix(in srgb-linear, color(srgb-linear 1 0 0 / none), color(srgb-linear none none none / 0))) srgb-linear none none none / r)';
  const s1Src = 'var(--gamut-in, transparent)';
  const s2Src = 'var(--gamut--c0)';
  const stage1Ops = [
    ['color(srgb-linear 0 0 0 / 0.1)', `color-mix(in srgb-linear, color(from ${s1Src} srgb-linear calc(r + 0) calc(g + 0) calc(b + 0) / none), var(--gamut--se-s0))`],
    ['color(srgb-linear 1 0 0 / 0.1)', `color-mix(in srgb-linear, color(from ${s1Src} srgb-linear var(--gamut--dp-c) / none), var(--gamut--se-s0))`],
    ['color(srgb-linear 0 1 0 / 0.1)', `color-mix(in srgb-linear, color(from ${s1Src} display-p3 var(--gamut--dp-c) / none), var(--gamut--se-s0))`],
    ['color(srgb-linear 1 1 0 / 0.1)', `color-mix(in srgb-linear, color(from ${s1Src} srgb-linear var(--gamut--dp-h) / none), var(--gamut--se-s0))`],
    ['color(srgb-linear 0 0 1 / 0.1)', `color-mix(in srgb-linear, color(from ${s1Src} srgb-linear var(--gamut--dp-d) / none), var(--gamut--se-s0))`],
    ['color(srgb-linear 1 0 1 / 0.1)', `color-mix(in srgb-linear, color(from ${s1Src} srgb-linear var(--gamut--dp-r) / none), var(--gamut--se-s0))`],
    ['color(srgb-linear 0 1 1 / 0.1)', `color(from color-mix(in oklab, white var(--gamut-pipe-amount, 25%), ${s1Src}) srgb-linear r g b / alpha)`],
    ['color(srgb-linear 1 1 1 / 0.1)', `color-mix(in srgb-linear, color(from contrast-color(${s1Src}) srgb-linear r g b / none), var(--gamut--se-s0))`],
  ];
  const stage2Ops = [
    ['color(srgb-linear 0 0 0 / 0.1)', `color(from ${s2Src} srgb-linear calc(r + 0) calc(g + 0) calc(b + 0) / alpha)`],
    ['color(srgb-linear 1 0 0 / 0.1)', `color(from ${s2Src} srgb-linear var(--gamut--dp-c) / alpha)`],
    ['color(srgb-linear 0 1 0 / 0.1)', `color(from color(from ${s2Src} display-p3 var(--gamut--dp-c) / alpha) srgb-linear r g b / alpha)`],
    ['color(srgb-linear 1 1 0 / 0.1)', `color(from ${s2Src} srgb-linear var(--gamut--dp-h) / alpha)`],
    ['color(srgb-linear 0 0 1 / 0.1)', `color(from ${s2Src} srgb-linear var(--gamut--dp-d) / alpha)`],
    ['color(srgb-linear 1 0 1 / 0.1)', `color(from ${s2Src} srgb-linear var(--gamut--dp-r) / alpha)`],
    ['color(srgb-linear 0 1 1 / 0.1)', `color(from color-mix(in oklab, white var(--gamut-pipe-amount, 25%), ${s2Src}) srgb-linear r g b / alpha)`],
    ['color(srgb-linear 1 1 1 / 0.1)', `color-mix(in srgb-linear, color(from contrast-color(${s2Src}) srgb-linear r g b / none), color(from ${s2Src} srgb-linear none none none / alpha))`],
  ];
  const mkIf = (opProp, ops) => {
    const branches = ops.map(([tok, expr], i) => {
      const cond = i === 0
        ? `(not style(${opProp})) or style(${opProp}: ${tok})`
        : `style(${opProp}: ${tok})`;
      return `${cond}: ${expr}`;
    }).join('; ');
    return `if(${branches}; else: var(${opProp}))`;
  };
  return `${IF_SUPPORTS} {\n  .gamut-pipe {\n    --gamut--c1: initial;\n    --gamut--c2: initial;\n    --gamut--dp-c: clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1);\n    --gamut--dp-h: ${reinhardRows};\n    --gamut--dp-d: ${deutanRows};\n    --gamut--dp-r: ${relightRows};\n    --gamut--se-s0: ${a1Expr};\n    --gamut--c0: ${mkIf('--gamut-op-1', stage1Ops)};\n    --gamut-out: ${mkIf('--gamut-op-2', stage2Ops)};\n  }\n}`;
}

// Build 12-step HWB sRGB SIC loop for WebKit (zero min/max(r,g,b,1-max(r,g,b)), 1 mid-way (l,h) reset at k=6).
function buildHwbC1Expr(srcRef, resetLhRef) {
  let hwbStep = `oklch(from ${srcRef} l 0.192 h / 1)`;
  for (let k = 2; k < 14; k++) {
    const w = +(0.768 / 2 ** (k + 1)).toPrecision(6);
    const w2 = +(2 * w).toPrecision(6);
    hwbStep = `oklch(from hwb(from ${hwbStep} h w b / sign(min(w, b) - 1e-4)) l max(0.021, c + alpha * ${w2} - ${w}) h / 1)`;
    if (k === 6) {
      hwbStep = `color-mix(in oklch, ${resetLhRef}, oklch(from ${hwbStep} none c none / 1))`;
    }
  }
  return `color-mix(in oklch, ${resetLhRef}, oklch(from ${hwbStep} none c none / 1))`;
}

// 3-thunk call-by-need splitting for `--gamut-fit-screen()` (Chrome & WebKit):
// 1. `--gamut--k-fit-screen()` holds ONLY `--_clip` and `--_ptgt`, returning `var(--_clip)` directly on
//    in-gamut colors (zero solver params evaluated, zero trailing alpha-carry `color-mix()`!).
// 2. Out-of-gamut enters `--gamut--k-fit-screen-t1()` (zero-mix 8-step edge + 1-ΔE_OK linear secant,
//    85.4% OOG hit rate, worst <= 1.00/255; on WebKit `rec2020`/`prophoto-rgb`, enters `--gamut--k-fit-screen-wk()`
//    using `chromaStep` for negative-channel safety).
// 3. On the remaining 14.6%, lazily enters `--gamut--k-fit-screen-t2()` (10-step local `hsc` with `INV_U = 1024`,
//    bit-identical 0.0e+0 to `.gamut-fit-screen`, 0 tokens on Tier 0/1; eliminates `--gamut--k-fit-screen-slow()`!).
function fitScreenFnFastCss(fnCss) {
  const clipNeedle = ', --_clip <color>: color(from var(--_u0) var(--_u1) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1), --_ptgt <color>: color(from var(--_u0) var(--_u1) r g b / 1)';
  const resNeedle = 'style(--_clip: var(--_ptgt)): var(--_clip); else:';
  const kMatch = /^@function --gamut--k-fit-screen\(([\s\S]*?)\) returns <color> \{\n  result: ([\s\S]*?);\n\}\n([\s\S]*)$/.exec(fnCss);
  if (!kMatch || !kMatch[1].includes(clipNeedle) || !kMatch[2].includes(resNeedle)) {
    throw new Error(`fitScreenFnFastCss: pattern mismatch (k=${Boolean(kMatch)}, clip=${fnCss.includes(clipNeedle)}, res=${fnCss.includes(resNeedle)})`);
  }
  const [, , , rest] = kMatch;
  let cleanRest = rest;
  for (const re of [
    /\n    (--_r\d+): ([^;]+);/g,
    /\n    (--_u\d+): (sign\(\.01998[^;]+);/g,
  ]) {
    cleanRest = cleanRest.replace(re, '');
  }
  const edgeWidths = [0.16, 0.08, 0.04, 0.02, 0.01, 0.005, 0.0025, 0.00125];
  let edgeFnExpr = 'oklch(from var(--_a) l max(.021, min(c, .32)) h / 1)';
  for (const w of edgeWidths) {
    const w2 = +(w * 2).toPrecision(6);
    edgeFnExpr = `oklch(from color(from ${edgeFnExpr} var(--_u1) r g b / sign(min(r, g, b, 1 - max(r, g, b)) - 1e-6)) l max(.021, c + alpha * ${w2} - ${w}) h / 1)`;
  }
  let wkFnTrial = 'oklch(from oklch(from var(--_a) l max(.021, min(c, .32)) h / 1) l c h / calc(c * .5))';
  for (const w of edgeWidths) {
    wkFnTrial = chromaStep(wkFnTrial, 'var(--_ax)', 'var(--_u1)', 'var(--_in)', w);
  }
  const wkFnEdge = `oklch(from ${wkFnTrial} l c h / 1)`;
  const t1Src = 'oklch(from oklab(from var(--_u0) clamp(0, l, 1) calc(a * 256) calc(b * 256) / sign(l * (1 - l) - 1e-6)) l calc(min(1.65, c / 256) * alpha) h / none)';
  const t1De = 'oklch(from color-mix(color(from oklch(from var(--_b) l calc(c + .027) h / 1) var(--_u1) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none), oklch(from var(--_b) calc(1 - l) calc(c + .027) calc(h + 180) / c)) hypot(l - .5, c) alpha 0 / 1)';
  const t1Gate = 'oklch(from var(--_c) 0 0 0 / sign(min(l - .0075, .015 - l, c - .022)))';
  const t1Mapped = 'oklch(from color-mix(in oklch, var(--_a), oklch(from var(--_c) none none none / calc(c + .000269325 / max(1e-5, l)))) l min(c, alpha) h / 1)';
  const wrapFnAlpha = (mapped) => `color(from color-mix(in var(--_u1), color(from ${mapped} var(--_u1) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / none), color(from var(--_clip) var(--_u1) none none none / calc(.5 + .5 * alpha))) var(--_u1) r g b / calc(2 * alpha - 1))`;
  const t1Out = wrapFnAlpha(t1Mapped);
  let cur10Fn = 'oklch(from var(--_c) none none none / max(.001, c * .5 + .056))';
  let wHalfFn = 0.036;
  for (let k = 0; k < 10; k++) {
    const s = +wHalfFn.toPrecision(6);
    cur10Fn = `oklch(from color-mix(oklab(from color(from oklch(from color-mix(in oklch, var(--_m0), ${cur10Fn}) l calc(2 * alpha) h) var(--_m1)) var(--_m2)), var(--_m3)) none none none / max(.001, 2 * alpha - 1 + ${s} * var(--_m4)))`;
    wHalfFn *= 0.5;
  }
  const t2Out = wrapFnAlpha(`oklch(from color-mix(in oklch, var(--_a), ${cur10Fn}) l min(c, 2 * alpha) h / 1)`);
  const t2Fn = [
    '@function --gamut--k-fit-screen-t2(--_m0: oklch(from var(--_a) l 2 h / none), --_m1: var(--_u1) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1), --_m2: calc(l / alpha / 1024) calc(a / alpha / alpha) calc(b / alpha / alpha), --_m3: oklab(from var(--_m0) calc((1 - l) / 1024) calc(a * -1) calc(b * -1) / 1), --_m4: sign(.01998 - hypot(2048 * alpha * l - 1, (4 * alpha - 2) * alpha * c))) returns <color> {',
    `  result: ${t2Out};`,
    '}',
  ].join('\n');
  const t1Fn = [
    `@function --gamut--k-fit-screen-t1(--_a <color>: ${t1Src}, --_b <color>: ${edgeFnExpr}, --_c <color>: ${t1De}, --_d <color>: ${t1Gate}) returns <color> {`,
    `  result: if(style(--_d: oklch(0 0 0)): ${t1Out}; else: --gamut--k-fit-screen-t2());`,
    '}',
  ].join('\n');
  const wkFn = [
    `@function --gamut--k-fit-screen-wk(--_a <color>: ${t1Src}, --_ax: oklch(from var(--_a) l none h / none), --_in: ${INSIDE_RGB}, --_b <color>: ${wkFnEdge}, --_c <color>: ${t1De}, --_d <color>: ${t1Gate}) returns <color> {`,
    `  result: if(style(--_d: oklch(0 0 0)): ${t1Out}; else: --gamut--k-fit-screen-t2());`,
    '}',
  ].join('\n');
  const gateFn = [
    '@function --gamut--k-fit-screen(--_clip <color>: color(from var(--_u0) var(--_u1) clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / calc(alpha + 0)), --_ptgt <color>: color(from var(--_u0) var(--_u1) r g b / calc(alpha + 0))) returns <color> {',
    '  result: if(style(--_clip: var(--_ptgt)): var(--_clip); else: --gamut--k-fit-screen-t1());',
    `  @supports ${APPLE_SYSTEM_FONT} {`,
    '    result: if(style(--_clip: var(--_ptgt)): var(--_clip); style(--_u1: rec2020) or style(--_u1: prophoto-rgb): --gamut--k-fit-screen-wk(); else: --gamut--k-fit-screen-t1());',
    '  }',
    '}',
  ].join('\n');
  return `${gateFn}\n${t1Fn}\n${wkFn}\n${t2Fn}\n${cleanRest}`;
}

// Mirror the WebKit-only sRGB `hwb()` 12-step SIC loop into `--gamut-screen-edge()` so class & @function stay bit-identical.
function screenEdgeFnHwbCss(fnCss) {
  const hwbFnC1 = buildHwbC1Expr('var(--_b0)', 'var(--_u2)');
  const mOld = fnCss.match(/(\n    --_b2:\s*)(--gamut--dc1\([^\n]+\))(;)/);
  if (mOld) {
    return fnCss.replace(
      mOld[0],
      `${mOld[0]}\n    @supports ${APPLE_SYSTEM_FONT} { --_b2: if(style(--_u4: srgb): --gamut--dc1(${hwbFnC1}); else: ${mOld[2]}); }`,
    );
  }
  const mParam = fnCss.match(/(--_b2 <color>: )([\s\S]*?)(, --_b4 <number>:)/);
  const mCall = fnCss.match(/(\n    result: --gamut--k-screen-edge\(\);)/);
  if (!mParam || !mCall) throw new Error('screenEdgeFnHwbCss: missing --_b2 in --gamut-screen-edge()');
  return fnCss
    .replace(mParam[0], `${mParam[1]}if(style(--_wk: 1) and style(--_u3: srgb): ${hwbFnC1}; else: ${mParam[2]})${mParam[3]}`)
    .replace(mCall[0], `\n    @supports ${APPLE_SYSTEM_FONT} { --_wk: 1; }${mCall[0]}`);
}

// Replace the second search in the function with the same fitted faces.
// The first search remains live for the high-lightness yellow sliver.
function screenEdgeFnFaces(css) {
  const faces = edgeFaces(SEED, '--_u3', 'var(--_edge-h,264.05201)');
  const outer = /color-mix\(in oklch, (oklch\(from color\(from oklch\(from oklch\(from color\(from [^;]+?alpha none none \/ 1\)), oklch\(from color-mix\(in oklch, oklch\(from var\(--_b2\)/;
  const old = css.match(outer)?.[1];
  if (!old || !old.includes('var(--_u5)')) throw Error('Missing screen-edge function outer exit');
  // A coarse first search can cross the gap. Ignore that result whenever
  // the outer point was accepted, except next to the white roof.
  const start = css.indexOf('color-mix(in oklch, ' + old);
  const end = css.indexOf(', oklch(from color-mix(in oklch, oklch(from var(--_u1) l c none', start);
  if (end < 0) throw Error('Missing screen-edge function input guard');
  const pair = css.slice(start, end).replace(old, 'var(--_outer)');
  return (css.slice(0, start) + 'var(--_pair)' + css.slice(end))
    .replace('max(c, l * 1.5, h / 100)', 'max(c * if(style(--_tag: oklch(.5 1 0)): 1; else: (1 - sign(l))), l * 1.5, h / 100)')
    .replace('--_b4 <number>:', `--_pair <color>: ${pair}, --_axis <color>: var(--_u1), --_b4 <number>:`)
    // Match the class's storage boundary. Rounding the axis an extra
    // time in WebKit, or one time less in Blink, moves the cyan root.
    .replace(/^  result: oklch.*$/m, line => line.replaceAll('var(--_u1)', 'if(style(--_wk: 1): var(--_u1); else: var(--_axis))'))
    .replace('--_b2 <color>: ', `--_tag <color>: ${faces.flag('var(--_b0)')}, --_outer <color>: ${faces.fn}, --_b2 <color>: `)
    .replace('--_wk: 1;', '--_wk: 1; --_edge-h: 264.05204;')
    .replace(/^    --_u[45]: [^;]+;\n/gm, '');
}

// Safari can clip negative RGB channels. Keep its first search on the
// original hue and lightness axis. The outer fit uses the unrounded input.
function safariEdgeCss(out) {
  // A zero channel can mean either clipping or a true boundary color such
  // as #00f. Compare the clipped target against the original in XYZ.
  // The mix stores half the difference. Test all three coordinates.
  const axis = 'var(--gamut--se-m0)';
  const clipped = `color(from ${axis} var(--gamut--tgt) clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/1)`;
  const negated = `color(from ${axis} xyz-d65 calc(-1*x) calc(-1*y) calc(-1*z)/1)`;
  const half = `color-mix(in xyz-d65,${clipped},${negated})`;
  const same = `color(from ${half} xyz-d65 0 0 0/calc(.75 + .25*sign(1e-6 - max(abs(x),abs(y),abs(z)))))`;
  const test = /color\(from var\(--gamut--se-m0\) var\(--gamut--tgt\) 0 0 0 \/ calc\([^;]*?\)\)(?= none none none\))/;
  if (!test.test(out)) throw Error('Missing screen-edge in-gamut check');
  const first = EDGE_WIDTHS.reduce((trial, width) =>
    chromaStep(trial, 'var(--gamut--se-axis)', 'var(--gamut--tgt)', 'var(--gamut--se-in)', width),
    'oklch(from var(--gamut--c0) l .768 h / .384)');
  return `@supports ${WEBKIT_WITHOUT_IF} {
  .gamut-screen-edge {
    --gamut--se-axis: oklch(from var(--gamut--c0) l none h / none);
    --gamut--se-in: ${INSIDE_RGB};
    --gamut--se-pack: min(.499999,c/3) + .5*max(0,sign(h - 240));
    --gamut--se-accept: mod(2*alpha,1)*max(0,sign(min(r + .0001*round(alpha),g,b,1 - max(r,g,b)) - 1e-6));
    --gamut-out: ${out.replace(test, same)};
    --gamut--c1: oklch(from ${first} l c h / 1);
  }
}`;
}

function screenEdgeConcaveGateCss(partCss) {
  const mC1 = partCss.match(/--gamut--c1:\s*([^;]+);/);
  const mC2 = partCss.match(/--gamut--c2:\s*([^;]+);/);
  const mC3 = partCss.match(/--gamut--c3:\s*([^;]+);/);
  if (!mC1 || !mC2 || !mC3) throw new Error('screenEdgeConcaveGateCss: missing --gamut--c1, --gamut--c2, or --gamut--c3');
  const c1Decl = mC1[0];
  const c1ExprFull = mC1[1].trim();
  const c3Expr = mC3[1].trim();
  const splitMarker = ', oklch(from color-mix(in oklch, oklch(from var(--gamut--c1)';
  const idx = c3Expr.indexOf(splitMarker);
  if (idx < 0 || !c3Expr.startsWith('color-mix(in oklch, ') || !c3Expr.endsWith(')')) {
    throw new Error('screenEdgeConcaveGateCss: unexpected --gamut--c3 shape');
  }
  const c1Expr = c3Expr.slice(idx + 2, -1);
  // Splice 2-step 0.768->0.192 wide-gamut prefix in --gamut--c1 behind var(--gamut--se-s0, <prefix>) with zero duplication
  const mStart = c1Decl.match(/oklch\(from color\(from oklch\(from color\(from oklch\(from var\(--gamut--c0\) l 0?\.768 h/);
  const preStart = mStart ? mStart.index : -1;
  const preEndRe = /- 0?\.192\) h(?: \/ 1)?\)/g;
  preEndRe.lastIndex = Math.max(0, preStart);
  const mEnd = preStart >= 0 ? preEndRe.exec(c1Decl) : null;
  if (preStart < 0 || !mEnd) {
    const i768 = c1Decl.indexOf('768');
    throw new Error(`screenEdgeConcaveGateCss: missing 2-step 0.768->0.192 prefix in --gamut--c1 (${c1Decl.slice(Math.max(0, i768 - 80), i768 + 260)})`);
  }
  const preSub = c1Decl.slice(preStart, mEnd.index + mEnd[0].length);
  const hwbC1 = buildHwbC1Expr('var(--gamut--c0)', 'oklch(from var(--gamut--c0) l none h / 1)');
  const c1Patched = c1ExprFull.replace(preSub, `var(--gamut--se-s0, ${preSub})`);
  const faces = edgeFaces(`var(--gamut--sd, ${SEED})`, '--gamut--tgt', 'var(--gamut--edge-h,264.05204)');
  const out = partCss.match(/--gamut-out:\s*([^;]+);/)[1];
  const patched = partCss
    .replace(mC1[0], `--gamut--c1: var(--gamut--edge-first, var(--gamut--se-hwb, ${c1Patched}));`)
    .replace(mC2[0], `--gamut--c2: ${faces.eager};`)
    .replace(mC3[0], `--gamut--c3: color-mix(in oklch, var(--gamut--c2), var(--gamut--se-rf, ${c1Expr}));`);
  // The base rule also serves Firefox and shipping Safari. With if(),
  // evaluate only the relevant face. Blink can store the normalized
  // input once for three reads. WebKit needs the original near grey.
  // A second OKLab rounding moves hue 140 to 140.2677 at C=.0001.
  const skipRoof = ['0', '.75', '.5', '1'].map(l => `style(--gamut--c4: oklch(${l} .5 0))`).join(' or ');
  // An unresolved currentColor matches no literal tag. Only skip the
  // first crossing on a positive match for a resolved split interval.
  const split = ['.75', '1', '.5'].map(l => `style(--gamut--c4: oklch(${l} .5 0))`).join(' or ');
  const gate = `${IF_SUPPORTS} {
  .gamut-screen-edge {
    --gamut--c4: ${faces.flag('var(--gamut--c0)')};
    --gamut--se-s0: if(style(--gamut--tgt: srgb) or style(--gamut--tgt: display-p3): oklch(from var(--gamut--c0) l 0.192 h / 1); else: initial);
    --gamut--gma-pass: ${faces.dispatch('--gamut--c4', 'initial')};
    --gamut--c2: var(--gamut--gma-pass, ${faces.lazy});
    --gamut--edge-first: if(style(--gamut--c2: oklch(0 none none)): initial; ${split}: oklch(0 0 0); else: initial);
    --gamut--se-rf: if(${skipRoof}: oklch(from var(--gamut--c1) none c none / none); else: initial);
  }
}
@supports ${APPLE_SYSTEM_FONT} and ${IF_SUPPORTS.replace(/^@supports\s*/, '')} {
  .gamut-screen-edge { --gamut--se-hwb: if(style(--gamut--tgt: srgb): ${hwbC1}; else: initial); }
}
@supports (not ${APPLE_SYSTEM_FONT}) and ${IF_SUPPORTS.replace(/^@supports\s*/, '')} {
  .gamut-screen-edge {
    --gamut--edge-h: 264.05201;
    --gamut--c5: var(--gamut--se-m0);
    --gamut-out: ${out.replaceAll('var(--gamut--se-m0)', 'var(--gamut--c5)')};
  }
}`;
  return `${patched}\n${gate}\n${safariEdgeCss(out)}`;
}

// Single-register zero-duplication two-stage fast-path for .gamut-color-equal on Chrome 159 / WebKit 27.2:
// Reuses `--gamut--ce0` (`--gamut--c3`) exclusively (0 extra @property; vacates `--gamut--t0`!).
// 1. Identical valid CSS color tokens -> `--gamut--ce0 = oklab(1 0 0)` -> return 1 (0 color-mix() probes).
// 2. Clearly distinct OKLab colors (max channel diff > 0.0001 with `none -> 0` normalization) -> `oklab(0 0 0)` -> return 0 (1 color-mix()).
// 3. Close colors (`maxDiff <= 0.0001`) -> `oklab(0 0 0 / 0)` -> 3rd flat if() branch reads `--gamut--eq-s` lazily inside style()!
function colorEqualFastIfCss(partCss) {
  const mCe0 = partCss.match(/--gamut--ce0:\s*([^;]+);/);
  if (!mCe0) throw new Error('colorEqualFastIfCss: missing --gamut--ce0');
  const ce0Val = mCe0[1].trim();
  const flagIdx = ce0Val.lastIndexOf(' clamp(');
  const tailIdx = ce0Val.lastIndexOf(' 0 0');
  if (!ce0Val.startsWith('oklab(from ') || flagIdx < 0 || tailIdx < flagIdx) {
    throw new Error(`colorEqualFastIfCss: unexpected --gamut--ce0 shape: ${ce0Val.slice(-120)}`);
  }
  const slowMix = ce0Val.slice('oklab(from '.length, flagIdx);
  const slowFlag = ce0Val.slice(flagIdx + 1, tailIdx);
  return partCss
    .replace(mCe0[0], `--gamut--eq-s: ${slowMix}; --gamut--ce0: oklab(from var(--gamut--eq-s) ${slowFlag} 0 0 / 1);`)
    .replace(
      /--gamut-equal:\s*if\(style\(--gamut--ce0:\s*oklab\(1 0 0\)\):\s*1;\s*else:\s*0\);/,
      `--gamut--ce0: if(style(--gamut-equal-a: var(--gamut-equal-b)): oklab(from var(--gamut-equal-a) 1 0 0 / 1); else: oklab(from color-mix(in oklab, oklab(from var(--gamut-equal-a) calc(l + 0) calc(a + 0) calc(b + 0) / 1), oklab(from var(--gamut-equal-b) calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)) 0 0 0 / sign(max(abs(l - 0.5), abs(a), abs(b)) - 0.0001))); --gamut-equal: if(style(--gamut--ce0: oklab(1 0 0)): 1; not style(--gamut--ce0: oklab(0 0 0 / 0)): 0; style(--gamut--ce0: oklab(from var(--gamut--eq-s) 0 0 0 / calc(1 - ${slowFlag}))): 1; else: 0);`,
    );
}

// Fast 2-hop Duv=0 Planckian path for .gamut-kelvin on Chrome 159 / WebKit 27.2 (0 @property, 0 orphan base props;
// outer (u,v)->XYZ hop factored outside if() so only the inner uv hop switches on Duv=0).
function kelvinFastIfCss(baseCss) {
  const [u0, u1, u2, ud1, ud2] = KELVIN_U;
  const [v0, v1, v2, vd1, vd2] = KELVIN_V;
  const uExpr = `calc((${u0} + x * (${u1} + x * ${u2})) / (1 + x * (${ud1} + x * ${ud2})))`;
  const vExpr = `calc((${v0} + x * (${v1} + x * ${v2})) / (1 + x * (${vd1} + x * ${vd2})))`;
  const fastUv = `color(from color(xyz-d65 calc(1000 / clamp(1000, var(--gamut-temp, 6500), 25000)) 0 0) xyz-d65 ${uExpr} ${vExpr} 0)`;
  const mOut = baseCss.match(/--gamut-out:\s*([^;]+);/);
  if (!mOut) throw new Error('kelvinFastIfCss: missing --gamut-out');
  const outVal = mOut[1].trim();
  const mSplit = outVal.match(/^color\(from ([\s\S]+\)) (xyz(?:-d65)?) ([\s\S]+)\)$/);
  if (!mSplit) throw new Error(`kelvinFastIfCss: unexpected --gamut-out shape: ${outVal.slice(0, 120)}`);
  const [, slowUv, sp, xyzTail] = mSplit;
  const notIfSupports = `@supports not ${IF_SUPPORTS.replace(/^@supports\s*/, '')}`;
  const stripped = baseCss.replace(/\.gamut-kelvin\s*\{[^}]*\}\n?/, '');
  return `${stripped}\n${notIfSupports} {\n  .gamut-kelvin { --gamut-out: color(from ${slowUv} ${sp} ${xyzTail}); }\n}\n${IF_SUPPORTS} {\n  .gamut-kelvin {\n    --gamut-out: color(from if((not style(--gamut-duv)) or style(--gamut-duv: 0): ${fastUv}; else: ${slowUv}) ${sp} ${xyzTail});\n  }\n}`;
}

// Fast 1-hop D65<->D50 Bradford matrix path for .gamut-adapt on Chrome 159 / WebKit 27.2:
// 0 orphan base alias properties + 1-register 1-style() WebKit Q3 gray-flag guard (replaces 2-register 3-style() guard).
const ADAPT_D65_D50 = [[1.04793, 0.022947, -0.050192], [0.029628, 0.990434, -0.017074], [-0.009243, 0.015055, 0.751874]];
const ADAPT_D50_D65 = [[0.955473, -0.023098, 0.063259], [-0.02837, 1.009995, 0.021041], [0.012314, -0.020508, 1.330366]];

function adaptFastIfCss(baseCss) {
  const m6550 = fmtMatRows(ADAPT_D65_D50);
  const mC0 = baseCss.match(/--gamut--c0:\s*([^;]+);/);
  const mC1 = baseCss.match(/--gamut--c1:\s*([^;]+);/);
  const mOut = baseCss.match(/--gamut-out:\s*([^;]+);/);
  if (!mC0 || !mC1 || !mOut) return baseCss;
  const d65 = 'color(xyz-d65 0.95046 1 1.0891)';
  const d50 = 'color(xyz-d65 0.9643 1 0.8251)';
  const fD65 = `((not style(--gamut-from)) or style(--gamut-from: ${d65}))`;
  const tD50 = `((not style(--gamut-to)) or style(--gamut-to: ${d50}))`;
  const modeExpr = `if(${fD65} and ${tD50}: initial; (${fD65} and style(--gamut-to: ${d65})) or (style(--gamut-from: ${d50}) and ${tD50}): same; else: custom)`;
  const fast6550 = `color(from var(--gamut--ad-qg0) xyz-d65 ${m6550} / alpha)`;
  const fastSame = 'color(from var(--gamut--ad-qg0) xyz-d65 x y z / alpha)';
  const q3Re = /(@supports \(not \(color: alpha\(from red \/ 0\.5\)\)\) or \(font: -apple-system-body\) \{\n  \.gamut-adapt \{ )(--gamut--ad-qg0:\s*)([^;]+)/;
  const q3M = baseCss.match(q3Re);
  let wkTypedGuard = '';
  if (q3M) {
    const q3Expr = q3M[3].trim();
    const wkCond = 'style(--gamut--c2: color(from var(--gamut-in, black) xyz-d65 calc(x) calc(y) calc(z) / calc(alpha))) and (not style(--gamut--c2: color(from oklch(from var(--gamut-in, black) l 0 none / alpha) xyz-d65 x y z / alpha))) and (not style(--gamut--c2: color(from lch(from var(--gamut-in, black) l 0 none / alpha) xyz-d65 x y z / alpha)))';
    wkTypedGuard = `@supports ${APPLE_SYSTEM_FONT} and ${IF_SUPPORTS.replace(/^@supports\s*/, '')} {\n  .gamut-adapt {\n    --gamut--c2: color(from var(--gamut-in, black) xyz-d65 x y z / alpha);\n    --gamut--ad-qg0: if(${wkCond}: var(--gamut--c2); else: ${q3Expr});\n  }\n}`;
  }
  const fastBlock = `${IF_SUPPORTS} {\n  .gamut-adapt {\n    --gamut--se-rf: ${modeExpr};\n    --gamut--c0: if(style(--gamut--se-rf: custom): ${mC0[1].trim()}; else: initial);\n    --gamut--c1: if(style(--gamut--se-rf: custom): ${mC1[1].trim()}; else: initial);\n    --gamut-out: if(not style(--gamut--se-rf): ${fast6550}; style(--gamut--se-rf: same): ${fastSame}; else: ${mOut[1].trim()});\n  }\n}`;
  return `${baseCss}\n${wkTypedGuard}\n${fastBlock}`;
}

// ---------------------------------------------------------------------------
// Bundle Registry & Compiler Entry Points
// ---------------------------------------------------------------------------
export function buildCoreDags({ sharedGuard = false } = {}) {
  const td = hwTargetDispatch();
  const entries = [
    [
      'fit-screen',
      {
        dag: buildFitScreenDag(),
        scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 5 },
        clsOpts: {
          selector: '.gamut-fit-screen',
          // Use the same seed for the hue test and its repair, including
          // gamut-current. That animation already owns --gamut--res.
          hueRegister: { name: '--gamut--v6', source: `var(--gamut--sd, ${SEED})`, opaqueFallback: true },
          prefix: '--gamut--fs-',
          publicRegisters: [PUBLIC_OUT],
          extraRegisters: CURRENT_REGISTERS,
          targetDispatchCss: td.cssHead,
          extraRules: [
            `@supports ${WEBKIT_WITHOUT_IF} { .gamut-fit-screen { --gamut--fs-margin: -1e-6; } }`,
            `${NOT_FIREFOX_SUPPORTS} {\n  .gamut-fit-screen.gamut-current { animation: gamut-current-in 1s linear paused; --gamut--sd: var(--gamut--res); }\n  :where(.gamut-fit-screen.gamut-current) { color: inherit; }\n}`,
          ],
        },
        fnOpts: {
          fnName: '--gamut-fit-screen',
          normalizeHue: APPLE_SYSTEM_FONT,
          args: ['--gamut-in', '--_t: var(--gamut-target, screen)'],
          fallback: 'var(--gamut-in)',
          fnDag: buildFitScreenDag({ forFn: true }),
        },
      },
    ],
    [
      'screen-edge',
      {
        dag: buildScreenEdgeDag(),
        scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 5 },
        clsOpts: {
          selector: '.gamut-screen-edge',
          hueRegister: { name: '--gamut--res', source: SEED, normalizeLab: true, opaqueFallback: true },
          prefix: '--gamut--se-',
          publicRegisters: [PUBLIC_OUT],
          extraRegisters: [
            ...CURRENT_REGISTERS,
            { name: '--gamut--c5', syntax: '<color>', inherits: false, initial: 'transparent' },
            { name: '--gamut--c4', syntax: '<color>', inherits: false, initial: 'transparent' },
          ],
          targetDispatchCss: td.cssHead,
          extraRules: [
            `${NOT_FIREFOX_SUPPORTS} {\n  .gamut-screen-edge.gamut-current { animation: gamut-current-in 1s linear paused; --gamut--sd: var(--gamut--res); }\n  :where(.gamut-screen-edge.gamut-current) { color: inherit; }\n}`,
          ],
        },
        fnOpts: {
          fnName: '--gamut-screen-edge',
          normalizeHue: APPLE_SYSTEM_FONT,
          normalizeLab: true,
          args: ['--gamut-in', '--gamut-rel: 1', '--_t: var(--gamut-target, screen)'],
          fallback: 'var(--gamut-in)',
          fnDag: buildScreenEdgeDag({ forFn: true }),
        },
      },
    ],
    [
      'pipe',
      {
        dag: buildPipeDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 3 },
        clsOpts: {
          selector: '.gamut-pipe',
          prefix: '--gamut--dp-',
          publicRegisters: [PUBLIC_OUT],
          extraRules: [pipeLazyIfCss()],
        },
        fnOpts: null,
      },
    ],
    [
      'check',
      {
        dag: buildCheckDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
        clsOpts: {
          selector: '.gamut-check',
          prefix: '--gamut--ck-',
          publicRegisters: [{ name: '--gamut-in-gamut', syntax: '<color>', inherits: true, initial: 'rgb(0 0 0)' }],
          targetDispatchCss: td.cssHead,
        },
        fnOpts: null,
      },
    ],
    [
      'alpha',
      {
        dag: buildAlphaDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
        clsOpts: {
          selector: '.gamut-alpha',
          prefix: '--gamut--al-',
          publicRegisters: [PUBLIC_OUT],
          extraRegisters: [
            { name: '--gamut--c2', syntax: '<color>', inherits: false, initial: 'transparent' },
            { name: '--gamut--c3', syntax: '<color>', inherits: false, initial: 'transparent' },
          ],
          extraRules: [
            `${IF_SUPPORTS} and ${APPLE_SYSTEM_FONT} { .gamut-alpha { --gamut--rb-o: var(--gamut-in); --gamut--al-in: ${restoreMissingHue('--gamut--rb-o', 'var(--gamut-in)')}; } }`,
          ],
        },
        fnOpts: {
          fnName: '--gamut-alpha',
          normalizeHue: APPLE_SYSTEM_FONT,
          args: ['--gamut-in', '--gamut-alpha-value none'],
          fallback: 'var(--gamut-in)',
          fnDag: buildAlphaDag({ forFn: true }),
        },
      },
    ],
    [
      'color-equal',
      {
        dag: buildColorEqualDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 1 },
        clsOpts: {
          selector: '.gamut-color-equal',
          prefix: '--gamut--eq-',
          publicRegisters: [{ name: '--gamut-equal', syntax: '<number>', inherits: true, initial: '0' }],
        },
        fnOpts: {
          fnName: '--gamut-color-equal',
          outProp: '--gamut-equal',
          returnType: '<number>',
          args: ['--gamut-equal-a', '--gamut-equal-b'],
          fallback: '0',
        },
      },
    ],
    [
      'light-dark',
      {
        dag: buildLightDarkDag(),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 0 },
        clsOpts: {
          selector: '.gamut-light-dark',
          prefix: '--gamut--ld-',
          publicRegisters: [
            { name: '--gamut-light', syntax: '<color>', inherits: true, initial: 'transparent' },
            { name: '--gamut-dark', syntax: '<color>', inherits: true, initial: 'transparent' },
            PUBLIC_OUT,
          ],
        },
        fnOpts: null,
      },
    ],
    [
      'adapt',
      {
        dag: buildAdaptDag({ sharedGuard }),
        scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 2 },
        clsOpts: {
          selector: '.gamut-adapt',
          prefix: '--gamut--ad-',
          publicRegisters: [PUBLIC_OUT],
          extraRegisters: [
            { name: '--gamut--c2', syntax: '<color>', inherits: false, initial: 'transparent' },
          ],
        },
        fnOpts: {
          fnName: '--gamut-adapt',
          args: ['--gamut-in', '--gamut-from none', '--gamut-to none'],
          fallback: 'var(--gamut-in)',
          fnDag: buildAdaptDag({ forFn: true }),
        },
      },
    ],
    [
      'kelvin',
      {
        dag: buildKelvinDag(),
        scheduleOpts: { strictIntervals: false, strictSymbolic: true, maxBarriers: 0 },
        clsOpts: {
          selector: '.gamut-kelvin',
          prefix: '--gamut--kv-',
          publicRegisters: [PUBLIC_OUT],
        },
        fnOpts: {
          fnName: '--gamut-kelvin',
          args: ['--gamut-temp none', '--gamut-duv none'],
          fallback: 'transparent',
        },
      },
    ],
  ];
  return new Map(entries);
}

// Deduplicate shared @property, @media { @property }, and @keyframes blocks across parts in a bundle.
function assembleBundleCss(partCssList) {
  const topProps = [];
  const topMediaProps = [];
  const topKeyframes = [];
  const seenProp = new Set();
  const seenMediaProp = new Set();
  const seenKf = new Set();
  const bodies = [];

  for (const rawCss of partCssList) {
    let s = rawCss;
    s = s.replace(/^@media\s*\([^)]*\)\s*\{\s*@property\s+(--[\w-]+)\s*\{[^}]*\}\s*\}\n?/gm, (m) => {
      const k = m.replace(/\s+/g, ' ').trim();
      if (!seenMediaProp.has(k)) {
        seenMediaProp.add(k);
        topMediaProps.push(m.trim());
      }
      return '';
    });
    s = s.replace(/^@property\s+(--[\w-]+)\s*\{[^}]*\}\n?/gm, (m, name) => {
      if (!seenProp.has(name)) {
        seenProp.add(name);
        topProps.push(m.trim());
      }
      return '';
    });
    s = s.replace(/^@keyframes\s+([\w-]+)\s*\{[\s\S]*?\n\}\n?/gm, (m, name) => {
      if (!seenKf.has(name)) {
        seenKf.add(name);
        topKeyframes.push(m.trim());
      }
      return '';
    });
    const trimmed = s.trim();
    if (trimmed) bodies.push(trimmed);
  }

  // Share `.gamut-fit-screen` + `.gamut-screen-edge` `.gamut-current` rules
  // and `.gamut-alpha` + `.gamut-adapt` HDR-safe WebKit Q3 guard into single comma-separated rules.
  const q3Norm = (s) => s
    .replace(/--gamut--(?:al|ad)-qg0/g, '--gamut--cq-hg0')
    .replace(/var\(--gamut--wq3\)/g, 'sign(1e-5 - max(abs(r - g), abs(g - b), abs(r - .5) - .5))')
    .replace(/\s*--gamut--wq3:\s*[^;]+;/g, '');

  let merged = [...topProps, ...topMediaProps, ...topKeyframes, ...bodies.map(q3Norm)].join('\n')
    // Merge identical `.gamut-fit-screen.gamut-current` and `.gamut-screen-edge.gamut-current` blocks
    .replace(
      /(@supports not \(-moz-orient: inline\) \{\n  )\.gamut-fit-screen\.gamut-current( \{ animation: gamut-current-in 1s linear paused; --gamut--sd: var\(--gamut--res\); \}\n  :where\()\.gamut-fit-screen\.gamut-current(\) \{ color: inherit; \}\n\})/,
      '$1.gamut-fit-screen.gamut-current, .gamut-screen-edge.gamut-current$2.gamut-fit-screen.gamut-current, .gamut-screen-edge.gamut-current$3',
    )
    .replace(
      /@supports not \(-moz-orient: inline\) \{\n  \.gamut-screen-edge\.gamut-current \{ animation: gamut-current-in 1s linear paused; --gamut--sd: var\(--gamut--res\); \}\n  :where\(\.gamut-screen-edge\.gamut-current\) \{ color: inherit; \}\n\}\n?/,
      '',
    );
  // Merge identical WebKit Q3 guard for (alpha, adapt) at adapt's position (after both base rules)
  if (/@supports \(not \(color: alpha\(from red \/ 0\.5\)\)\) or \(font: -apple-system-body\) \{\n  \.gamut-adapt \{ --gamut--cq-hg0: /.test(merged)) {
    merged = merged
      .replace(
        /@supports \(not \(color: alpha\(from red \/ 0\.5\)\)\) or \(font: -apple-system-body\) \{\n  \.gamut-alpha \{ --gamut--cq-hg0: [^}]+\}\n\}\n?/,
        '',
      )
      .replace(
        /(@supports \(not \(color: alpha\(from red \/ 0\.5\)\)\) or \(font: -apple-system-body\) \{\n  )\.gamut-adapt( \{ --gamut--cq-hg0: [^}]+\}\n\})/,
        '$1.gamut-alpha, .gamut-adapt$2',
      );
  }
  return merged;
}

export function compileCoreBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildCoreDags();
  const partCssList = [];
  const fnByPart = new Map();
  const byPart = {};

  for (const [partName, { dag, scheduleOpts, clsOpts, fnOpts }] of dags) {
    const sched = scheduleDag(dag, scheduleOpts);
    const classOut = lowerClass(dag, sched, clsOpts);
    let partCss = classOut.css;
    if (partName === 'screen-edge') partCss = screenEdgeConcaveGateCss(partCss);
    else if (partName === 'color-equal') partCss = colorEqualFastIfCss(partCss);
    else if (partName === 'adapt') partCss = adaptFastIfCss(partCss);
    partCssList.push(partCss);

    let fnOut = null;
    if (fnOpts) {
      const fDag = fnOpts.fnDag ?? dag;
      const fSched = fnOpts.fnDag ? scheduleDag(fDag, scheduleOpts) : sched;
      fnOut = lowerFn(fDag, fSched, pool, fnOpts);
      const fnCss = partName === 'screen-edge'
        ? screenEdgeFnFaces(screenEdgeFnHwbCss(fnOut.css))
        : partName === 'fit-screen'
          ? fitScreenFnFastCss(fnOut.css)
          : fnOut.css;
      fnByPart.set(partName, fnCss);
    }

    byPart[partName] = {
      rawBytes: Buffer.byteLength(classOut.css),
      ...sched.stats,
      hasFn: Boolean(fnOut),
      maxBarrierDepth: fnOut ? fnOut.maxBarrierDepth : -1,
    };
  }

  const classCss = assembleBundleCss(partCssList);
  const rawBytes = Buffer.byteLength(classCss);
  const br11Bytes = brotliCompressSync(Buffer.from(classCss), {
    params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 },
  }).length;
  const atProps = [...classCss.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]);
  const stats = {
    rawBytes,
    br11Bytes,
    atPropertyCount: atProps.length,
    distinctPropertyCount: new Set(atProps).size,
    fnCount: fnByPart.size,
    byPart,
  };

  const extraFns = [`@function --gamut--missing-hue(--raw, --probe <color>: var(--raw)) { result: ${restoreMissingHue('--probe', 'var(--raw)', 'var(--probe)')}; }`];
  return { classCss, fnByPart, pool, dags, stats, extraFns };
}
