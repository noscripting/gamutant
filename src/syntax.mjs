// Compile CSS Color 5/6/HDR drafts and gamutant @function calls onto pure-CSS custom-property rules. A sheet that writes
//   color: contrast-color(wheat tbd-bg wcag2(aa), bisque, olive, var(--accent));          CSS Color 6 §2
//   background: color-mix(in oklch, red 50%, var(--brand), lime);                         CSS Color 5 §3, 3 to 6 colors
//   border-color: device-cmyk(0 81% 81% 30% / 0.5);                                       CSS Color 5 §6
//   outline-color: color-hdr(color(display-p3 1 1 0.33) 0.5, color(xyz-d65 18 21 7) 4);   CSS Color HDR §5
//   background: --gamut-fit-screen(oklch(0.7 0.35 150), display-p3, css);                 gamutant gamut mapping
//   color: --gamut-readable-text(#1a73e8, 4.5);                                           gamutant contrast
//   background: --gamut-palette-step(#1a73e8, 1, none, 40);                               gamutant Material 3 palette
//   background: --gamut-color-mix(paint, #002185, none, #fcd200, none);                   gamutant mix / Kubelka-Munk
//   background: linear-gradient(to right, --gamut-fit-gradient(oklch(90% .4 250), oklch(40% .1 20), shorter, srgb));
// comes out with each call replaced by var() of an output (or 9 comma-separated var()s for --gamut-fit-gradient()), and
// its part's declarations and registrations either hoisted & deduplicated on :root (when element-independent) or placed
// under the author's own selector, with the inputs set from the call's arguments. The arguments stay as written, so a
// var() in one is followed at run time.
// Every call gets its own names (a suffix on each --gamut- name; deterministic hash for hoisted :root tokens so
// separately compiled sheets never collide), so calls on one element, in one rule or several, share nothing; a call in
// another's arguments is compiled first and read as its output.
// Chrome, WebKit and Firefox get the same text, with no @function.
//   node syntax.mjs in.css > out.css        refusals on stderr, exit 1 on any
// import { compile } from './syntax.mjs'  → { css, calls, hoisted, deduped, by: { <function>: n }, refused, bytes: { in, out } }
// compile(css, { all: true }) takes an outermost color-mix() of one or two colors too (test/wpt-mix-check.mjs holds the
// part to WPT that way)
// Left as written: CSS Color 5's contrast-color(<color>) and color-mix() of one or two colors, which engines have.
// Refused, each with its reason, its declaration left as written: see each reader below.
// color-hdr() reads the page's --gamut-headroom (no CSS gives the screen's), which is not suffixed.
import postcss from 'postcss';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { REGISTRY } from './registry.mjs';
import { ALPHA_SUPPORTS, GUARD, IF_SUPPORTS, IN0, NOT_ALPHA_SUPPORTS, SEED } from './modules/common.mjs';
import { A75, ADAPTIVE_TARGETS, ES_ENC, RAY_FAR, STEPS, adaptive, adaptiveConstants, edgeSeeker, hexBody, rayTrace, secRows, secVals } from './modules/mapping.mjs';
import { gradientMinde } from './modules/mix.mjs';

// Read dist/parts/*.css lazily on demand (works from dist/compiler/, scripts/, and src/).
const PARTS_DIR = ['../parts/', '../dist/parts/', '../../dist/parts/']
  .map((p) => new URL(p, import.meta.url))
  .find((u) => existsSync(new URL('fit-screen.css', u))) ?? new URL('../parts/', import.meta.url);
const readPartCss = (file) => readFileSync(new URL(`${file}.css`, PARTS_DIR), 'utf8');

// Load static-fold evaluators lazily on first staticFold / tone-99 yellow check (zero cold-import cost).
const __req = createRequire(import.meta.url);
let _staticFold;
function loadStaticFold() {
  if (_staticFold) return _staticFold;
  const spec = existsSync(new URL('./static-fold.mjs', import.meta.url))
    ? './static-fold.mjs'
    : existsSync(new URL('./modules/static-fold.mjs', import.meta.url))
      ? './modules/static-fold.mjs'
      : '../modules/static-fold.mjs';
  return (_staticFold = __req(spec));
}

// Compact token/key tables for dynamic argument parsing (keeps scientific evaluator modules out of the main chunk).
const CVD_TOKENS = {
  '--gamut-protan': 'color(srgb-linear 1 0 0)',
  '--gamut-deutan': 'color(srgb-linear 0 1 0)',
  '--gamut-tritan': 'color(srgb-linear 0 0 1)',
};
const WHITE_POINT_TOKENS = {
  '--gamut-d65': 'color(xyz-d65 .95046 1 1.08906)',
  '--gamut-d50': 'color(xyz-d65 .9643 1 .8251)',
  '--gamut-a': 'color(xyz-d65 1.0985 1 .35585)',
  '--gamut-fl2': 'color(xyz-d65 .99186 1 .67393)',
  '--gamut-e': 'color(xyz-d65 1 1 1)',
  '--gamut-d75': 'color(xyz-d65 .94972 1 1.22638)',
};
const WHITE_POINT_IDS = ['d65', 'd50', 'a', 'fl2', 'e', 'd75'];
const HDR_TONE_METHODS = ['agx', 'bt2390', 'pbr-neutral', 'aces', 'ictcp', 'inv-pbr'];
const HDR_TONE_TARGETS = ['srgb', 'display-p3', 'rec2020'];
const SURROUND_TOKENS = {
  '--gamut-surround-average': '1',
  '--gamut-surround-dim': '.9',
  '--gamut-surround-dark': '.8',
};
const VC_WHITE_IDS = ['d65', 'd50', 'a'];
const PRESS_IDS = ['fogra39', 'uncoated', 'newsprint'];
const SPECTRAL_31_ILLUMINANT_IDS = ['d65', 'a', 'd50', 'fl2', 'fl11', 'led-b1', 'sodium-hps'];


// CSS Syntax Level 3 function-call tokenizer: skips comments, strings, and unquoted url(...) tokens,
// decodes CSS escapes (\HEX / \<char>), preserves case-sensitivity for dashed names (--*), and balances parens.
const isHexDigit = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isIdentChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95 || c >= 128;

function skipCssString(s, i) {
  const q = s.charCodeAt(i++);
  while (i < s.length) {
    const c = s.charCodeAt(i++);
    if (c === 92) { if (i < s.length) i++; continue; }
    if (c === q) return i;
  }
  return i;
}

function readCssEscape(s, i) {
  if (i >= s.length) return { ch: '\uFFFD', next: i };
  const c = s.charCodeAt(i);
  if (isHexDigit(c)) {
    let j = i, hex = '';
    while (j < s.length && hex.length < 6 && isHexDigit(s.charCodeAt(j))) hex += s[j++];
    if (j < s.length && isWs(s.charCodeAt(j))) {
      if (s.charCodeAt(j) === 13 && s.charCodeAt(j + 1) === 10) j += 2;
      else j++;
    }
    const cp = parseInt(hex, 16);
    const ch = (cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) ? '\uFFFD' : String.fromCodePoint(cp);
    return { ch, next: j };
  }
  return { ch: s[i], next: i + 1 };
}

function skipUnquotedUrl(s, openIdx) {
  let i = openIdx + 1;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 92) { i += 2; continue; }
    if (c === 41) return i + 1;
    i++;
  }
  return i;
}

export function scanCssFunctionCalls(value, matchFn) {
  const out = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    const c = value.charCodeAt(i);
    if (c === 47 && value.charCodeAt(i + 1) === 42) {
      const end = value.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === 34 || c === 39) { i = skipCssString(value, i); continue; }
    if (isIdentChar(c) || c === 92) {
      const start = i;
      let decoded = '';
      while (i < n) {
        const ch = value.charCodeAt(i);
        if (ch === 92) {
          const esc = readCssEscape(value, i + 1);
          decoded += esc.ch;
          i = esc.next;
        } else if (isIdentChar(ch)) {
          decoded += value[i++];
        } else break;
      }
      if (i < n && value.charCodeAt(i) === 40) {
        const openIdx = i;
        if (decoded.toLowerCase() === 'url') {
          let k = openIdx + 1;
          while (k < n && isWs(value.charCodeAt(k))) k++;
          const q = value.charCodeAt(k);
          if (q !== 34 && q !== 39) { i = skipUnquotedUrl(value, openIdx); continue; }
        }
        const key = decoded.startsWith('--') ? decoded : decoded.toLowerCase();
        if (matchFn(key)) out.push([start, key, openIdx]);
        i = openIdx + 1;
      }
      continue;
    }
    i++;
  }
  return out;
}

export function hasGamutFnCall(css) {
  return scanCssFunctionCalls(css, (name) => name.startsWith('--gamut-')).length > 0;
}

export function hasCompilerCall(css) {
  return scanCssFunctionCalls(css, (key) => Object.prototype.hasOwnProperty.call(FUNCTIONS, key)).length > 0;
}

// "a, f(b, c) d" cut at its top-level commas, spaces or slashes (skipping comments & strings)
const cut = (s, at) => { const out = []; let depth = 0, cur = '';
  const sep = (ch) => (at === ' ' ? /\s/.test(ch) : ch === at), keep = at !== ' ';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      const next = end < 0 ? s.length : end + 2;
      cur += s.slice(i, next);
      i = next - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = skipCssString(s, i);
      cur += s.slice(i, next);
      i = next - 1;
      continue;
    }
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (!depth && sep(ch)) { if (cur.trim() || keep) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim() || keep) out.push(cur.trim());
  return out; };
// the call whose name starts at value[i] (with opening paren at openIdx): its end and its arguments' text
const callAt = (value, i, openIdx = value.indexOf('(', i)) => {
  if (openIdx < 0) return null;
  let depth = 0;
  for (let j = openIdx; j < value.length; j++) {
    const ch = value[j];
    if (ch === '/' && value[j + 1] === '*') { const end = value.indexOf('*/', j + 2); j = end < 0 ? value.length - 1 : end + 1; continue; }
    if (ch === '"' || ch === "'") { j = skipCssString(value, j) - 1; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && !--depth) return { end: j + 1, args: value.slice(openIdx + 1, j) };
  }
  return null;
};
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i, PERCENT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?%$/i;
const computed = (t) => /^(calc|var|min|max|clamp)\(/i.test(t); // a value the page works out: passed on as written
const isOmitted = (t) => t === undefined || /^(none|initial)$/i.test(t.trim());
const normText = (s) => s.replace(/\s+/g, ' ').trim();
const hashKey = (s) => {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `h${h1.toString(36)}${h2.toString(36).slice(0, 4)}`;
};

// --- contrast-color( [ <color> && [ tbd-fg | tbd-bg ] && <target-contrast>? ] [, <color>#]? ) ----------------------
// <wcag2> = wcag2 | wcag2([<number> | [ aa | aaa ] && large? ]): its ratio, null for none, undefined when it isn't one
const LEVEL = { aa: 4.5, 'aa large': 3, aaa: 7, 'aaa large': 4.5 };
const wcag2 = (t) => { const s = t.toLowerCase();
  if (s === 'wcag2') return null;
  const m = /^wcag2\((.*)\)$/s.exec(s); if (!m) return undefined;
  const inner = m[1].trim(), words = inner.split(/\s+/).sort().join(' '); // "large aa" → "aa large"
  return words in LEVEL ? LEVEL[words] : NUMBER.test(inner) || computed(inner) ? inner : undefined; };
// Refused: tbd-fg (the part composites each candidate over the base, not the base over each), over six candidates.
function contrastColor(args) {
  const [head, ...tries] = cut(args, ','), words = cut(head, ' ');
  let base, role, ratio, target = false;
  for (const w of words) {
    const lw = w.toLowerCase(), r = wcag2(w);
    if (lw === 'tbd-bg' || lw === 'tbd-fg') { if (role) return { refuse: 'two role keywords' }; role = lw; }
    else if (r !== undefined) { if (target) return { refuse: 'two targets' }; target = true; ratio = r; }
    else if (/^wcag2\(/i.test(w)) return { refuse: `${w} is not a <wcag2>` };
    else { if (base) return { refuse: `two base colors, ${base} and ${w}` }; base = w; }
  }
  if (!base) return { refuse: 'no base color' };
  if (!role) return target || tries.length ? { refuse: 'a target or candidates with neither tbd-bg nor tbd-fg' } : null;
  if (role === 'tbd-fg') return { refuse: 'tbd-fg: the part takes the base as the background' };
  if (tries.length && !target) return { refuse: 'candidates with no <target-contrast>' };
  if (tries.some((t) => !t)) return { refuse: 'an empty candidate' };
  if (tries.length > 6) return { refuse: `${tries.length} candidates, the part holds 6` };
  return { set: [['--gamut-bg', base], ...(ratio != null ? [['--gamut-ratio', String(ratio)]] : []), ...tries.map((t, i) => [`--gamut-try-${i + 1}`, t])] };
}

// a calc() of written percentages, numbers and + - * / alone, folded to its percentage and clamped to 0% to 100% as a
// calc() share is (css-color-5 §3.1: "calc(60%)" -> "60%", "calc(-10%)" -> "0%"); else as written
const fold = (t) => { const m = /^calc\((.*)\)$/is.exec(t); if (!m || !/%/.test(m[1]) || !/^[\d.\s%+*\/()-]+$/.test(m[1])) return t;
  const js = m[1].replace(/(\d*\.?\d+)%/g, '($1)'); if (/%/.test(js)) return t;
  try { const v = Function(`"use strict"; return (${js});`)(); return Number.isFinite(v) ? `${+Math.min(100, Math.max(0, v)).toFixed(6)}%` : t; } catch { return t; } };
// --- color-mix( <color-interpolation-method>? , [ <color> && <percentage [0,100]>? ]# ) ----------------------------
// Refused: over six colors; a share that isn't a written percentage (or a calc() of written ones, folded) (beside a var() the compiler can't tell which of
// the two is the color); a share outside 0% to 100%. One or two colors: left as written.
function colorMix(args, { all = false } = {}) {
  const items = cut(args, ','); let space;
  if (/^in\s/i.test(items[0] ?? '')) space = items.shift().replace(/^in\s+/i, '');
  if (items.some((t) => !t)) return { refuse: 'an empty color' };
  if (items.length < 3 && !all) return null;
  if (items.length > 6) return { refuse: `${items.length} colors, the part holds 6` };
  const set = [['--gamut-count', String(items.length)]]; if (space) set.push(['--gamut-space', space]);
  for (const [i, item] of items.entries()) {
    // (a calc() of a percentage the compiler can't fold, one with a length in it, goes to the part as written: Chrome
    // and WebKit read it, Firefox 159 doesn't divide a percentage by 1% there, SPEC M1)
    const isPct = (w) => PERCENT.test(w) || (/^calc\(/i.test(w) && /%/.test(w));
    const words = cut(item, ' ').map(fold), pct = words.filter(isPct), rest = words.filter((w) => !isPct(w));
    if (pct.length > 1) return { refuse: `two percentages in "${item}"` };
    if (rest.length !== 1) return { refuse: `"${item}": a color and at most one written percentage` };
    set.push([`--gamut-${i + 1}`, rest[0]]);
    const pctCalcToNum = (e) => e.replace(/(\d+(?:\.\d+)?|\.\d+)%/g, '$1');
    if (pct.length && !PERCENT.test(pct[0])) set.push([`--gamut-pct-${i + 1}`, `clamp(0, ${pctCalcToNum(pct[0])}, 100)`]);
    else if (pct.length) { const p = parseFloat(pct[0]); if (!(p >= 0 && p <= 100)) return { refuse: `${pct[0]} is outside 0% to 100%` };
      set.push([`--gamut-pct-${i + 1}`, String(p)]); }   // a number: Firefox doesn't read a percentage here
  }
  return { set, variant: 'light' };
}

// --- --gamut-color-mix( <space>, <c1> [, <p1> [, <c2> [, <p2> ...]]] ) ---------------------------------------------
// Compiles gamutant's color-mix function form (including Kubelka-Munk `paint`) onto pure CSS (no @function).
function gamutColorMix(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 13) return { refuse: `${items.length} arguments, --gamut-color-mix() takes a space and 1 to 6 colors` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const space = items[0], rest = items.slice(1);
  const paint = space.toLowerCase() === 'paint';
  const count = Math.ceil(rest.length / 2);
  const set = [['--gamut-count', String(count)]];
  if (!paint) set.push(['--gamut-space', space]);
  for (let i = 0; i < count; i++) {
    const col = rest[2 * i], rawP = rest[2 * i + 1];
    set.push([`--gamut-${i + 1}`, col]);
    if (!isOmitted(rawP)) {
      const folded = fold(rawP);
      if (PERCENT.test(folded)) {
        const p = parseFloat(folded);
        if (!(p >= 0 && p <= 100)) return { refuse: `${rawP} is outside 0% to 100%` };
        set.push([`--gamut-pct-${i + 1}`, String(p)]);
      } else {
        set.push([`--gamut-pct-${i + 1}`, folded]);
      }
    }
  }
  return { set, variant: paint ? 'paint' : 'light' };
}

// --- device-cmyk( <number>#{4} ) | device-cmyk( <cmyk-component>{4} [ / [ <alpha-value> | none ] ]? ) ---------------
// A written percentage becomes its number; none is 0, as a missing component is. Refused: an alpha of none.
const unit = (t) => (PERCENT.test(t) ? String(parseFloat(t) / 100) : t.toLowerCase() === 'none' ? '0' : NUMBER.test(t) || computed(t) ? t : undefined);
function deviceCmyk(args) {
  let parts, alpha;
  if (cut(args, ',').length > 1) { parts = cut(args, ','); if (parts.some((t) => !NUMBER.test(t) && !computed(t))) return { refuse: 'the legacy syntax takes four numbers' }; }
  else { const [body, a, ...more] = cut(args, '/'); if (more.length) return { refuse: 'two slashes' }; parts = cut(body, ' '); alpha = a; }
  if (parts.length !== 4) return { refuse: `${parts.length} components, device-cmyk() takes 4` };
  const got = parts.map(unit); if (got.includes(undefined)) return { refuse: `"${parts[got.indexOf(undefined)]}" is not a <cmyk-component>` };
  const set = ['c', 'm', 'y', 'k'].map((k, i) => [`--gamut-cmyk-${k}`, got[i]]);
  if (alpha !== undefined) { if (alpha.toLowerCase() === 'none') return { refuse: 'an alpha of none' };
    const a = unit(alpha); if (a === undefined) return { refuse: `"${alpha}" is not an <alpha-value>` }; set.push(['--gamut-cmyk-alpha', a]); }
  return { set };
}

// --- color-hdr( [ <color> && <number [0,∞]>? ]#{2} ), the draft's heading names it hdr-color() ----------------------
// A headroom left out is left to the part (0 for the first, 1 for the second). Refused: a pair with two colors or none.
function colorHdr(args) {
  const items = cut(args, ','); if (items.length !== 2) return { refuse: `${items.length} colors, color-hdr() takes 2` };
  const set = [];
  for (const [i, item] of items.entries()) {
    const words = cut(item, ' '), n = words.filter((w) => NUMBER.test(w)), rest = words.filter((w) => !NUMBER.test(w));
    if (n.length > 1 || rest.length !== 1) return { refuse: `"${item}": a color and at most one written headroom` };
    set.push([`--gamut-${i + 1}`, rest[0]]); if (n.length) set.push([`--gamut-h${i + 1}`, n[0]]);
  }
  return { set };
}

// --- --gamut-readable-text( <bg> [, <ratio> [, <from> [, <to>]]] ) ------------------------------------------------
function readableText(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 4) return { refuse: `${items.length} arguments, --gamut-readable-text() takes 1 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-bg', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-ratio', items[1]]);
  if (!isOmitted(items[2])) set.push(['--gamut-readable-from', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-readable-to', items[3]]);
  return { set };
}

// --- --gamut-palette-step( <color> [, <chroma-scale> [, <step> [, <tone>]]] ) -------------------------------------
// Compile-time CAM16 yellow-hue test ([105, 125) deg, matching modules/palette.mjs) delegated lazily to static-fold.
function paletteYellow(color, step, tone) {
  if (tone !== undefined && NUMBER.test(tone) && Math.abs(parseFloat(tone) - 99) >= 1e-4) return 0;
  if (tone === undefined && step !== undefined && NUMBER.test(step)) return 0; // 95 - 85 * clamp(0, step, 1) <= 95
  return loadStaticFold().paletteYellow(color, step, tone);
}
function paletteStep(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 4) return { refuse: `${items.length} arguments, --gamut-palette-step() takes 1 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const rawColor = items[0];
  const color = /^currentcolor$/i.test(rawColor.trim()) ? 'transparent' : rawColor;
  const scale = isOmitted(items[1]) ? undefined : items[1];
  const step = isOmitted(items[2]) ? undefined : items[2];
  const tone = isOmitted(items[3]) ? undefined : items[3];
  return { palette: { color, scale, step, tone, yellow: paletteYellow(color, step, tone) } };
}
let palCache;
function paletteData() {
  if (palCache) return palCache;
  const root = postcss.parse(readPartCss('palette-step'));
  const props = []; let yfProp = '';
  root.walkAtRules('property', (a) => {
    if (a.params.trim() === '--gamut--mt-yf') yfProp = a.toString();
    else props.push(a.toString());
  });
  const bodyDecls = [], noScrollIn0Decls = [], scrollIn0Decls = [], rawNotIfEdgeDecls = [], yesIfEdgeDecls = [], onStepIfDecls = [], parentYfDecls = [], rootDecls = [];
  let inVar = '', yellowVar = '--gamut--mt-yellow';
  root.walkRules((r) => {
    // Skip rules inside @function / @keyframes.
    for (let a = r.parent; a && a.type !== 'root'; a = a.parent) {
      if (a.type === 'atrule' && (a.name === 'function' || a.name === 'keyframes')) return;
    }
    // The function takes a Material seed, so read the seeded branch inside
    // the class's endpoint switch as if it were in its enclosing @supports.
    const scope = r.parent;
    const p = scope.name === 'container' && scope.params === 'not (style(--gamut-palette-from) and style(--gamut-palette-to))'
      ? scope.parent : scope;
    const isTop = p?.type === 'root' || (p?.type === 'atrule' && p.name === 'layer');
    const isStep = r.selectors.includes('.gamut-palette-step');
    if (r.selector.includes(':has(> .gamut-palette-step)')) {
      r.each((d) => {
        if (d.type !== 'decl') return;
        if (d.value.startsWith('var(--gamut-in,')) inVar = d.prop;
        else parentYfDecls.push([d.prop, d.value]);
      });
    }
    if (p?.type === 'atrule' && p.name === 'supports' && p.params.includes('atan2') && isStep) {
      r.each((d) => { if (d.type === 'decl' && d.prop !== '--gamut--step-t') bodyDecls.push([d.prop, d.value]); });
    } else if (p?.type === 'atrule' && p.name === 'supports' && (p.params.includes('scroll-state') || p.params.includes('alpha(from red')) && isStep) {
      const dst = /^\s*\(?not\b/i.test(p.params) ? noScrollIn0Decls : scrollIn0Decls;
      r.each((d) => { if (d.type === 'decl') dst.push([d.prop, d.value]); });
    } else if (p?.type === 'atrule' && p.name === 'container' && p.params.includes('--gamut--mt-yf') && isStep) {
      r.each((d) => { if (d.type === 'decl' && d.prop.startsWith('--gamut--') && d.value.trim() === '1') yellowVar = d.prop; });
    } else if (p?.type === 'atrule' && p.name === 'supports' && p.params.includes('if(') && !p.params.includes('apple-system-body') && isStep) {
      const isNot = /^\s*not\b/i.test(p.params);
      r.each((d) => {
        if (d.type !== 'decl') return;
        if (!isNot && yellowVar === '--gamut--mt-yellow' && d.value.includes('--gamut--mt-yf')) yellowVar = d.prop;
        const dst = isNot ? rawNotIfEdgeDecls : (d.prop === '--gamut--mt-yf' || d.prop === yellowVar) ? onStepIfDecls : yesIfEdgeDecls;
        dst.push([d.prop, d.value]);
      });
    } else if (isTop && isStep) {
      r.each((d) => {
        if (d.type !== 'decl') return;
        if (d.prop === '--gamut-out') bodyDecls.push([d.prop, d.value]);
        else if (d.prop.startsWith('--gamut--') && d.value !== 'initial') {
          if (d.prop === '--gamut--mt-yf') onStepIfDecls.push([d.prop, d.value]);
          else rootDecls.push([d.prop, d.value]);
        }
      });
    }
  });
  // Modern DAG palette-step emits its main declarations unwrapped at top level (no @supports (scale: atan2(1,1)) shell).
  if (!bodyDecls.length && rootDecls.length) {
    bodyDecls.push(...rootDecls.splice(0, rootDecls.length));
  }
  // Keep `yellowVar` (e.g. `--gamut--mt-yellow` / `--gamut--n3`) out of unconditional `bodyDecls` / `yesIfEdgeDecls`
  // so static `yellow === 0 || yellow === 1` overrides emitted in `emitPaletteGroup` are never clobbered!
  const dynYellowProps = new Set([yellowVar]);
  for (let i = yesIfEdgeDecls.length - 1; i >= 0; i--) {
    if (yesIfEdgeDecls[i][1].includes('--gamut--mt-yf')) {
      dynYellowProps.add(yesIfEdgeDecls[i][0]);
      onStepIfDecls.push(yesIfEdgeDecls.splice(i, 1)[0]);
    }
  }
  const notIfEdgeDecls = rawNotIfEdgeDecls.filter(([prop]) => !dynYellowProps.has(prop));
  const notIfYellowDecls = rawNotIfEdgeDecls.filter(([prop]) => dynYellowProps.has(prop));
  for (let i = bodyDecls.length - 1; i >= 0; i--) {
    if (bodyDecls[i][0] === yellowVar || bodyDecls[i][1].includes('--gamut--mt-yellow')) {
      const pair = bodyDecls.splice(i, 1)[0];
      if (pair[0] !== yellowVar) {
        // E.g. `--gamut--vn3: min(var(--gamut--mt-yellow, 0), ...)`: keep in bodyDecls only when yellowVar is `--gamut--mt-yellow`!
        bodyDecls.splice(i, 0, pair);
      }
    }
  }
  if (!bodyDecls.length || (!noScrollIn0Decls.length && !rootDecls.length && !yesIfEdgeDecls.length)) throw new Error('parts/palette-step.css structure changed');
  return (palCache = { props, yfProp, bodyDecls, noScrollIn0Decls, scrollIn0Decls, notIfEdgeDecls, notIfYellowDecls, yesIfEdgeDecls, inVar, yellowVar, rootDecls, parentYfDecls, onStepIfDecls });
}
const resolveFullSelector = (rule) => {
  const chain = [];
  for (let p = rule; p && p.type !== 'root'; p = p.parent) {
    if (p.type === 'rule') chain.unshift(p.selector.trim());
  }
  if (chain.length <= 1) return rule.selector.trim();
  return chain.reduce((parentSel, childSel) => {
    const ps = cut(parentSel, ','), cs = cut(childSel, ',');
    return ps.flatMap((a) => cs.map((b) => (b.includes('&') ? b.replace(/&/g, a) : `${a} ${b}`))).join(', ');
  });
};
function emitPaletteGroup(sel, items, propsOut, isRoot, fullSel = sel) {
  const { props, yfProp, bodyDecls, noScrollIn0Decls, scrollIn0Decls, notIfEdgeDecls, notIfYellowDecls, yesIfEdgeDecls, inVar, yellowVar, rootDecls, parentYfDecls, onStepIfDecls } = paletteData();
  const ren = (t, k) => t.replace(/--gamut-[a-zA-Z0-9_-]+/g, (n) => `${n}_${k}`);
  const mainDecls = [], noScrollDecls = [], scrollDecls = [], notIfDecls = [], ifDecls = [], parentDecls = [], contBlocks = [], nthBlocks = [];
  for (const { k, color, scale, step, tone, yellow } of items) {
    for (const p of props) propsOut.push(ren(p, k));
    if (yellow === 'dynamic' && yfProp) propsOut.push(ren(yfProp, k));
    mainDecls.push(`--gamut-in_${k}: ${color};`);
    if (inVar) mainDecls.push(`${inVar}_${k}: var(--gamut-in_${k});`);
    for (const [p, v] of rootDecls) mainDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    if (scale !== undefined) mainDecls.push(`--gamut-chroma-scale_${k}: ${scale};`);
    if (step !== undefined) mainDecls.push(`--gamut-step_${k}: ${step};`);
    if (tone !== undefined) mainDecls.push(`--gamut-tone_${k}: ${tone};`);
    if (step !== undefined) mainDecls.push(`--gamut--step-t_${k}: clamp(0, var(--gamut-step_${k}), 1);`);
    else if (tone !== undefined) mainDecls.push(`--gamut--step-t_${k}: 0;`);
    else {
      mainDecls.push(`--gamut--step-t_${k}: clamp(0, calc((sibling-index() - 1) / max(1, sibling-count() - 1)), 1);`);
      const nth = [
        Array.from({ length: STEPS }, (_, j) => `${sel}:nth-child(${j + 1}) { --gamut--i_${k}: ${j + 1}; }`).join(' '),
        Array.from({ length: STEPS }, (_, j) => `${sel}:nth-last-child(${j + 1}) { --gamut--m_${k}: ${j + 1}; }`).join(' '),
        `${sel} { --gamut--step-t_${k}: clamp(0, calc((var(--gamut--i_${k}) - 1) / max(1, var(--gamut--i_${k}) + var(--gamut--m_${k}) - 2)), 1); }`,
      ].join('\n');
      nthBlocks.push(nth);
    }
    if (yellow === 0 || yellow === 1) mainDecls.push(`${yellowVar}_${k}: ${yellow};`);
    for (const [p, v] of bodyDecls) mainDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of noScrollIn0Decls) noScrollDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of scrollIn0Decls) scrollDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of notIfEdgeDecls) notIfDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    for (const [p, v] of yesIfEdgeDecls) ifDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
    if (yellow === 'dynamic') {
      for (const [p, v] of notIfYellowDecls) notIfDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
      for (const [p, v] of onStepIfDecls) ifDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
      if (!isRoot && !fullSel.includes('&')) {
        parentDecls.push(`--gamut-in_${k}: ${color};`);
        if (inVar) parentDecls.push(`${inVar}_${k}: var(--gamut-in_${k});`);
        for (const [p, v] of parentYfDecls) parentDecls.push(`${ren(p, k)}: ${ren(v, k)};`);
        contBlocks.push(`@container style(--gamut--mt-yf_${k}: color(srgb-linear 1 0 0)) { ${fullSel} { ${yellowVar}_${k}: 1; } }`);
      }
    }
  }
  const inner = [`${sel} { ${mainDecls.join(' ')} }`];
  if (nthBlocks.length) inner.push(`@supports not (order: sibling-index()) {\n${nthBlocks.join('\n')}\n}`);
  const outer = parentDecls.length ? [`@supports ${GUARD} {\n:where(:has(> ${fullSel})) { ${parentDecls.join(' ')} }\n${contBlocks.join('\n')}\n}`] : [];
  if (noScrollDecls.length) inner.push(`${NOT_ALPHA_SUPPORTS} { ${sel} { ${noScrollDecls.join(' ')} } }`);
  if (scrollDecls.length) inner.push(`${ALPHA_SUPPORTS} { ${sel} { ${scrollDecls.join(' ')} } }`);
  if (notIfDecls.length) inner.push(`@supports not ${IF_SUPPORTS.slice(10)} { ${sel} { ${notIfDecls.join(' ')} } }`);
  if (ifDecls.length) inner.push(`${IF_SUPPORTS} { ${sel} { ${ifDecls.join(' ')} } }`);
  return { local: [`@supports ${GUARD} {\n${inner.join('\n')}\n}`], outer };
}

// --- --gamut-fit-screen( <color> [, <target> [, <method>]] ) & --gamut-fit-gradient( <from>, <to> [, <hue> [, <target>]] )
// Compiles gamutant's gamut mapper & gradient stops onto pure CSS (no @function, works in Chrome, WebKit and Firefox).
// Element-independent calls (no var() outside hoisted outputs, no currentColor, no light-dark(), no color-scheme
// system colors, no element-relative units, top-level / @layer rule) are hoisted onto :root and deduplicated so N consumers pay O(palette).
const FIT_TARGETS = new Set(['screen', 'srgb', 'display-p3', 'rec2020', 'a98-rgb', 'prophoto-rgb']);
const FIT_METHODS = new Set(['css', 'adaptive', 'ray-trace', 'edge-seeker']);
const GRAD_HUES = new Set(['shorter', 'longer', 'increasing', 'decreasing']);
const FIT_TAG = { screen: 'scr', srgb: 'srgb', 'display-p3': 'p3', rec2020: 'r20', 'a98-rgb': 'a98', 'prophoto-rgb': 'pp' };
const FIT_MCH = { css: 'c', grad: 'g', adaptive: 'a', 'ray-trace': 'r', 'edge-seeker': 'e' };
const SCHEME_COLOR = /\b(canvas|canvastext|linktext|visitedtext|activetext|buttonface|buttontext|buttonborder|field|fieldtext|highlight|highlighttext|selecteditem|selecteditemtext|mark|marktext|graytext|accentcolor|accentcolortext)\b/i;
const REL_UNIT = /(?:^|[\s(+-])(?:\d+\.?\d*|\.\d+)(?:em|ex|cap|ch|ic|lh|rlh|cq[whib]|cqmin|cqmax)\b/i;
function fitScreen(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-fit-screen() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const input = items[0];
  const target = isOmitted(items[1]) ? 'screen' : items[1].toLowerCase();
  if (!FIT_TARGETS.has(target)) return { refuse: `"${items[1]}" is not a gamut target` };
  const rawMethod = isOmitted(items[2]) ? 'css' : items[2].toLowerCase();
  if (!FIT_METHODS.has(rawMethod)) return { refuse: `"${items[2]}" is not a gamut method` };
  // CSS Color 4 §14.2.4: edge-seeker on prophoto-rgb falls back to css
  const method = rawMethod === 'edge-seeker' && target === 'prophoto-rgb' ? 'css' : rawMethod;
  return { fit: { input, target, method } };
}
function fitGradient(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 4) return { refuse: `${items.length} arguments, --gamut-fit-gradient() takes 2 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const from = items[0], to = items[1];
  const hue = isOmitted(items[2]) ? 'shorter' : items[2].trim().toLowerCase().replace(/\s+hue$/, '');
  if (!GRAD_HUES.has(hue)) return { refuse: `"${items[2]}" is not a hue interpolation method` };
  const target = isOmitted(items[3]) ? 'screen' : items[3].trim().toLowerCase();
  if (!FIT_TARGETS.has(target)) return { refuse: `"${items[3]}" is not a gamut target` };
  // Fill missing/powerless hue from the other end (matches modules/mix.mjs stopsPart() and avoids WebKit Q71 on `longer`)
  const ga = `color-mix(in oklch, ${from} 100%, ${to} 0%)`;
  const gb = `color-mix(in oklch, ${to} 100%, ${from} 0%)`;
  const stops = Array.from({ length: 9 }, (_, k) => (k === 0 ? ga : k === 8 ? gb : `color-mix(in oklch ${hue} hue, ${ga}, ${gb} ${k * 12.5}%)`));
  return { gradient: { from, to, hue, target, stops } };
}
// Hardware-ALU Chord-7 OKLab MINDE emitter for dynamic --gamut-fit-screen() (matches modules/hw-alu.mjs
// hwCoreMappersPart() bit-for-bit: 6 halvings + e + b1 secant + t2 Chord-Newton + inFlag directly in var(--_t),
// 5 @property total, 0 CAP_SC, 0 ProPhoto split; ~4.2 KB raw / ~900 B gzipped vs 7,773 B legacy minde()).
function hwFitMinde() {
  const AIM = 0.019945, BAND = 0.0001, INV_U = 256, N = 7;
  const w2 = +(1 / 2 ** N).toPrecision(9);
  const T = 'var(--_t)';
  const helperDecls = [
    '--_a:l calc(a*alpha) calc(b*alpha)/alpha;',
    `--_c:${T} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/alpha;`,
    `--_s:calc(l/alpha/${INV_U}) calc(a/(alpha*alpha)) calc(b/(alpha*alpha))/alpha;`,
    `--_l:hypot(${2 * INV_U}*alpha*l - 1,(4*alpha - 2)*alpha*a,(4*alpha - 2)*alpha*b);`,
    `--_d:sign(round(to-zero,${+(2 * AIM / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)}*var(--_l)));`,
  ];
  const atLab = (t) => `oklab(from color-mix(in oklab,var(--_r),${t}) var(--_a))`;
  const testLab = (p) => `color-mix(in oklab,oklab(from color(from ${p} var(--_c)) var(--_s)),var(--_n))`;
  let cur = 'oklab(from var(--_r) l calc(a*.5) calc(b*.5)/.5)';
  for (let k = 0; k < N - 1; k++) {
    const stepW = String(+(0.5 / 2 ** (k + 1)).toPrecision(9)).replace(/^0\./, '.');
    cur = `oklab(from ${testLab(k ? atLab(cur) : cur)} none none none/calc(2*alpha - 1 + ${stepW}*var(--_d)))`;
  }
  const nDecl = `--_n:oklab(from var(--_r) calc((1 - l)/${INV_U}) calc(-1*a) calc(-1*b)/1);`;
  const eDecl = `--_e:oklab(from ${testLab(atLab(cur))} calc(var(--_l)/2) calc(2*alpha - 1) none/1);`;
  const other = atLab(`oklab(from var(--_e) none none none/clamp(.004,a + ${w2}*sign(${AIM / 2} - l),1))`);
  const mixB1 = `color-mix(in oklab,var(--_e),oklab(from ${testLab(other)} none none calc(var(--_l)/2)/none))`;
  const t1Expr = `round(clamp(.002,a + ${w2}*clamp(-1,(${AIM / 2} - l)/max(1e-6,abs(b - l)),1),1),.002)`;
  const invSlope = `${w2}/max(1e-6,2*abs(b - l))`;
  const b1Decl = `--_b:oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none/1);`;
  const p1 = atLab('oklab(from var(--_b) none none none/l)');
  const mixB2 = `color-mix(in oklab,var(--_b),oklab(from ${testLab(p1)} none none calc(var(--_l))/none))`;
  const fitT2 = `oklab(from ${mixB2} none none clamp(.001,l + clamp(${-w2},(${AIM} - b)*a,${w2}),1)/none)`;
  const inFlag = `oklab(from ${testLab('oklab(from var(--_r) l a b/1)')} none none none/calc(.5 + .5*max(0,sign(${AIM} - var(--_l)))))`;
  const fitTFinal = `oklab(from color-mix(in oklab,${fitT2},${inFlag}) none 0 0/calc(.001/max(b,2*alpha - 1) - .001))`;
  const mappedOpaque = `color(from oklab(from color-mix(in oklab,oklab(from var(--_r) l a b/.001),${fitTFinal}) l a b/1) ${T} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/none)`;
  const out = `color(from color-mix(in ${T},${mappedOpaque},color(from ${SEED} ${T} none none none/calc(.5 + alpha/2))) ${T} r g b/calc(2*alpha - 1))`;
  const srcExpr = `oklab(from oklab(from color-mix(in oklab,oklab(from oklch(from ${SEED} l c calc(h)/clamp(0,sign(c - 1e-6),1)) l a b/alpha),oklab(from lch(from ${SEED} l min(c,400) calc(h)) l a b/1e-6)) l a b/calc(max(0,sign(round(l,1e-6)*(1 - round(l,1e-6))))*min(1,4/max(4,hypot(a,b))))) round(l,1e-6) calc(a*alpha) calc(b*alpha)/none)`;
  return {
    regs: ['--_r', '--_n', '--_e', '--_b'],
    noIn0: true,
    srcExpr,
    helperDecls,
    decls: [nDecl, eDecl, b1Decl],
    out,
  };
}

let fitCache;
function fitData() {
  if (fitCache) return fitCache;
  const m = hwFitMinde(), gm = gradientMinde({ halvings: 5 }), ad = adaptive(), rt = rayTrace(), es = edgeSeeker();
  const n9 = (x) => +x.toPrecision(9);
  const adHx0 = hexBody(0, 0.5, null), adHxA98 = hexBody(0, 0.5, ES_ENC['a98-rgb'].p);
  const esHx0 = hexBody(`var(--gamut--es-a, ${n9(A75)})`, 0.75, null), esHxA98 = hexBody(`var(--gamut--es-a, ${n9(A75)})`, 0.75, ES_ENC['a98-rgb'].p);
  const kc = Object.fromEntries(Object.keys(ADAPTIVE_TARGETS).map((g) => [g, adaptiveConstants(g, g === 'a98-rgb' ? ES_ENC[g].p : 1)]));
  const sv = Object.fromEntries(['rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => [g, secVals(g)]));
  const kcDecls = (g) => {
    const kg = g === 'display-p3' ? 'srgb' : g;
    const prec = ['display-p3', 'rec2020', 'a98-rgb'].includes(g) ? 4 : 5;
    return `--gamut--ad-s: ${kc[kg].s}; --gamut--ad-h0: ${kc[kg].h0}; --gamut--ad-hx: ${g === 'a98-rgb' ? adHxA98 : adHx0}; --gamut--ad-p: ${kc[g].p}; ${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => `--gamut--oc${i}: ${+kc[g][`m${i}`].toPrecision(prec)};`).join(' ')}`;
  };
  return (fitCache = { m, gm, ad, rt, es, kc, sv, kcDecls, adHx0, adHxA98, esHx0, esHxA98 });
}
const inTopScope = (decl) => {
  for (let p = decl.parent?.parent; p && p.type !== 'root'; p = p.parent) {
    if (p.type !== 'atrule' || p.name !== 'layer') return false;
  }
  return true;
};
const canHoist = (inputs, decl, hoistedOuts, pendingOuts) => {
  if (!inTopScope(decl)) return false;
  for (const input of inputs) {
    if (!input) continue;
    if (/\bcurrentcolor\b/i.test(input) || /\blight-dark\s*\(/i.test(input) || SCHEME_COLOR.test(input) || REL_UNIT.test(input)) return false;
    for (const [, name] of input.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (!hoistedOuts.has(name) && !pendingOuts.has(name)) return false;
    }
  }
  return true;
};
const isRootRule = (rule) => rule.type === 'rule' && /^(:root|html)$/i.test(rule.selector.trim());
const fitLinOf = (g) => (g === 'srgb' ? 'srgb-linear' : g === 'display-p3' ? 'display-p3-linear' : g);

function emitFitTagSetup(method, target, tag, data, { mainDecls, p3Decls, r20Decls, ffDecls }) {
  const { m, gm, ad, rt, kc, sv, kcDecls, adHx0, adHxA98, esHx0, esHxA98 } = data;
  const renT = (t) => t.replace(/--(?:gamut-[a-zA-Z0-9_-]+|_[a-z0-9]+)/g, (n) => `${n}_${tag}`);
  const g = target === 'screen' ? 'srgb' : target;
  if (method === 'grad') {
    mainDecls.push(renT(`--gamut--tgt: ${g};`));
    for (const d of gm.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--gamut--tgt: display-p3;'));
      r20Decls.push(renT('--gamut--tgt: rec2020;'));
    }
    return;
  }
  if (method === 'css') {
    mainDecls.push(renT(`--_t:${g};`));
    for (const d of m.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--_t:display-p3;'));
      r20Decls.push(renT('--_t:rec2020;'));
    }
    return;
  }
  if (method === 'adaptive') {
    mainDecls.push(renT(`--gamut--lin: ${fitLinOf(g)}; ${kcDecls(g)}`));
    for (const d of ad.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT(`--gamut--lin: display-p3-linear; ${kcDecls('display-p3')}`));
      r20Decls.push(renT(`--gamut--lin: rec2020; ${kcDecls('rec2020')}`));
    }
    return;
  }
  if (method === 'ray-trace') {
    const lin = g === 'display-p3' ? 'display-p3-linear' : 'srgb-linear';
    const extra = ['rec2020', 'a98-rgb', 'prophoto-rgb'].includes(g) ? ` ${secRows(g)} --gamut--clip: ${g}; --gamut--rk: ${RAY_FAR};` : '';
    mainDecls.push(renT(`--gamut--lin: ${lin};${extra}`));
    for (const d of rt.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--gamut--lin: display-p3-linear;'));
      r20Decls.push(renT(`--gamut--lin: srgb-linear; ${secRows('rec2020')} --gamut--clip: rec2020; --gamut--rk: ${RAY_FAR};`));
    }
    return;
  }
  const kg = g === 'display-p3' ? 'srgb' : g;
  const hx = g === 'a98-rgb' ? `--gamut--ad-hx: ${adHxA98}; --gamut--es-hx: ${esHxA98};` : `--gamut--ad-hx: ${adHx0}; --gamut--es-hx: ${esHx0};`;
  const extra = ['rec2020', 'a98-rgb'].includes(g) ? ` --gamut--fl: srgb-linear; --gamut--dist: ${sv[g].dist}; --gamut--es-a: ${ES_ENC[g].a}; --gamut--es-p: ${ES_ENC[g].p};` : '';
  mainDecls.push(renT(`--gamut--lin: ${fitLinOf(g)}; --gamut--ad-s: ${kc[kg].s}; --gamut--ad-h0: ${kc[kg].h0}; ${hx}${extra}`));
  if (target === 'screen') {
    p3Decls.push(renT('--gamut--lin: display-p3-linear;'));
    r20Decls.push(renT(`--gamut--lin: rec2020; --gamut--ad-s: ${kc.rec2020.s}; --gamut--ad-h0: ${kc.rec2020.h0}; --gamut--fl: srgb-linear; --gamut--dist: ${sv.rec2020.dist}; --gamut--es-a: ${ES_ENC.rec2020.a}; --gamut--es-p: ${ES_ENC.rec2020.p};`));
  }
}

function emitFitItem(method, { k, input, target, externalInput = false }, ren, { m, gm, ad, rt, es }, { mainDecls, r20Decls, ffDecls }) {
  if (method === 'css') {
    if (!externalInput) mainDecls.push(`--_i_${k}:${input};`);
    mainDecls.push(ren(`--_r:${m.srcExpr};`));
    for (const d of m.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}:${ren(m.out)};`);
    return;
  }
  if (!externalInput) mainDecls.push(`--gamut-in_${k}: ${input};`);
  mainDecls.push(`--gamut--in0_${k}: ${ren(IN0)};`);
  if (method === 'grad') {
    mainDecls.push(ren('--gamut--src: oklch(from var(--gamut--in0) round(l, 0.000001) calc(min(c, 4) * max(0, sign(l * (1 - l)))) h / none);'));
    for (const d of gm.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}: ${ren(gm.out)};`);
    return;
  }
  if (method === 'adaptive') {
    mainDecls.push(ren('--gamut--src: oklch(from var(--gamut--in0) l c h / none);'));
    for (const d of ad.decls) mainDecls.push(ren(d));
    const wideDecls = [ren(`--gamut--ad-p2: ${ad.p2Expr};`), ren(`--gamut--ad-p3: ${ad.p3Expr};`), ren('--gamut--ad-pf: var(--gamut--ad-p3);')];
    if (['rec2020', 'a98-rgb', 'prophoto-rgb'].includes(target)) mainDecls.push(...wideDecls);
    else if (target === 'screen') r20Decls.push(...wideDecls);
    if (target === 'a98-rgb') mainDecls.push(ren(`--gamut--ad-lpf: ${ad.a98Lp};`), ren(`--gamut--ad-ex: ${ad.a98Exit};`));
    mainDecls.push(`--gamut-out_${k}: ${ren(ad.out)};`);
    return;
  }
  if (method === 'ray-trace') {
    mainDecls.push(ren(rt.src));
    for (const d of rt.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}: ${ren(rt.out)};`);
    if (rt.ff?.length) ffDecls.push(...rt.ff.map(ren));
    return;
  }
  mainDecls.push(ren(es.src));
  for (const d of es.decls) mainDecls.push(ren(d));
  if (target === 'rec2020') mainDecls.push(ren(es.s2Decl), ren('--gamut--es-sf: var(--gamut--es-s2);'));
  else if (target === 'screen') r20Decls.push(ren(es.s2Decl), ren('--gamut--es-sf: var(--gamut--es-s2);'));
  mainDecls.push(`--gamut-out_${k}: ${ren(es.out)};`);
}

const fitTagOf = (method, target) => (method === 'css' ? FIT_TAG[target].slice(0, 2) : `${FIT_MCH[method]}_${FIT_TAG[target]}`);

function emitFitGroup(sel, items, propsOut, { hoistedTags = null } = {}) {
  const data = fitData();
  const objs = { css: data.m, grad: { ...data.gm, regs: data.gm.fused }, adaptive: data.ad, 'ray-trace': data.rt, 'edge-seeker': data.es };
  const regColor = (name, inh = false) => `@property ${name}{syntax:'<color>';inherits:${inh};initial-value:${inh ? 'transparent' : 'black'}}`;
  const rename = (text, k, regSet, tag, seedVar = 'var(--gamut-in)') => text
    .replaceAll(SEED, seedVar)
    .replace(/--(?:gamut-[a-zA-Z0-9_-]+|_[a-z0-9]+)/g, (name) => (regSet.has(name) ? `${name}_${k}` : `${name}_${tag}`));
  const byMethod = new Map();
  for (const it of items) {
    if (!byMethod.has(it.method)) byMethod.set(it.method, []);
    byMethod.get(it.method).push(it);
  }
  const blocks = [];
  const P3_SUP = '@supports (color: color(display-p3-linear 1 0 0))';
  for (const [method, list] of byMethod) {
    const obj = objs[method];
    const declVars = [...(obj.decls ?? []), ...(obj.ff ?? [])].map((d) => d.match(/^(--[\w-]+):/)?.[1]).filter(Boolean);
    const regSet = new Set(['--gamut-in', '--gamut-out', '--gamut--in0', '--gamut--src', '--gamut--t2', '--gamut--ad-ex', '--gamut--ad-lpf', '--gamut--ad-pf', '--gamut--es-sf', '--_i', '--_r', '--_m', ...declVars, ...obj.regs]);
    const buckets = { mainDecls: [], p3Decls: [], r20Decls: [], ffDecls: [] };
    const seenTags = new Set();
    for (const item of list) {
      propsOut.push(regColor(`--gamut-out_${item.k}`, true));
      const baseRegs = obj.noIn0 ? obj.regs : ['--gamut--in0', '--gamut--src', ...obj.regs];
      for (const r of baseRegs) propsOut.push(regColor(`${r}_${item.k}`, false));
      const tag = fitTagOf(method, item.target);
      if (!seenTags.has(tag) && !hoistedTags?.has(tag)) { seenTags.add(tag); emitFitTagSetup(method, item.target, tag, data, buckets); }
      const seedVar = method === 'css' ? 'var(--_i)' : 'var(--gamut-in)';
      emitFitItem(method, item, (t) => rename(t, item.k, regSet, tag, seedVar), data, buckets);
    }
    const parts = [`${sel} { ${buckets.mainDecls.join(' ')} }`];
    if (buckets.p3Decls.length) parts.push(method === 'css' || method === 'grad' ? `@media (color-gamut: p3) { ${sel} { ${buckets.p3Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: p3) { ${sel} { ${buckets.p3Decls.join(' ')} } } }`);
    if (buckets.r20Decls.length) parts.push(method === 'css' || method === 'grad' ? `@media (color-gamut: rec2020) { ${sel} { ${buckets.r20Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: rec2020) { ${sel} { ${buckets.r20Decls.join(' ')} } } }`);
    if (buckets.ffDecls.length) parts.push(`@supports (-moz-orient: inline) { ${sel} { ${buckets.ffDecls.join(' ')} } }`);
    blocks.push(`@supports ${GUARD} {\n${parts.join('\n')}\n}`);
  }
  return blocks;
}

// a part loaded from parts/<file>.css: its base declarations, nested @supports/@media/@container overrides,
// optional modifier variants (such as .gamut-mix-paint or .gamut-hdr-aces), optional child readback rules for
// :root -> body / :has(> sel) @container style() numeric outputs on non-if() engines, and @property registrations
const part = (file, cls, out, read, { ambient = [], hoistable = false, paintCls = null, variants = null, targetVariants = false, drop = [], childReadback = false, outs = null, dropIfOnVariant = false } = {}) => { let got;
  const dropSet = new Set(drop);
  const allOuts = outs ?? [out];
  const outSet = new Set(allOuts);
  return { out, outs: allOuts, read, ambient, hoistable, dropIfOnVariant, get text() { return got ??= (() => {
    const root = postcss.parse(readPartCss(file));
    const decls = [], paintBase = [], paintDecls = [], atRules = [], variantDecls = {}, variantAt = {};
    const childBase = [], childAtRaw = [];
    root.walkRules((r) => {
      const chain = [];
      let skip = false;
      for (let p = r.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && p.name === 'layer') continue;
        if (p.type !== 'atrule' || !['supports', 'media', 'container'].includes(p.name)) { skip = true; break; }
        chain.unshift([p.name, p.params]);
      }
      if (skip) return;
      const list = [];
      const nestedContainers = [];
      r.each((d) => {
        if (d.type === 'decl' && d.prop.startsWith('--') && !dropSet.has(d.prop) && !(dropSet.size && d.value.trim() === 'initial')) {
          list.push([d.prop, d.value]);
        } else if (childReadback && d.type === 'atrule' && d.name === 'container') {
          const nDecls = [];
          d.each((nd) => { if (nd.type === 'decl' && nd.prop.startsWith('--') && !dropSet.has(nd.prop)) nDecls.push([nd.prop, nd.value]); });
          if (nDecls.length) nestedContainers.push({ params: d.params, decls: nDecls });
        }
      });
      if (!list.length && !nestedContainers.length) return;
      const sels = r.selectors.map((s) => s.trim());
      if (sels.includes(cls)) {
        if (!chain.length) {
          decls.push(...list);
          if (paintCls && !list.some(([p]) => p === '--gamut--mx-c1')) paintBase.push(...list);
        } else {
          if (targetVariants) {
            const cIdx = chain.findIndex(([n, p]) => n === 'container' && /style\(\s*--gamut-target\s*:/.test(p));
            if (cIdx >= 0) {
              const tm = chain[cIdx][1].match(/style\(\s*--gamut-target\s*:\s*([a-z0-9-]+)\s*\)/i);
              if (tm) {
                const tk = tm[1].toLowerCase();
                const stripped = chain.filter((_, i) => i !== cIdx);
                (variantAt[tk] ??= []).push({ chain: stripped, decls: list });
              }
            }
          }
          atRules.push({ chain, decls: list });
        }
      } else if (childReadback && sels.some((s) => s.startsWith(`${cls} >`))) {
        const innerChain = chain.filter(([n, p]) => !(n === 'supports' && /\bnot\s*\(\s*color:\s*if\(/i.test(p)));
        if (!innerChain.length) {
          for (const [p, v] of list) if (outSet.has(p)) childBase.push([p, v]);
        } else if (list.length) {
          childAtRaw.push({ chain: innerChain, decls: list });
        }
        for (const nc of nestedContainers) {
          childAtRaw.push({ chain: [...innerChain, ['container', nc.params]], decls: nc.decls });
        }
      } else if (paintCls && !chain.length && sels.includes(paintCls)) {
        paintDecls.push(...list);
      } else if (variants && !chain.length) {
        for (const [vk, vSel] of Object.entries(variants)) {
          const targets = Array.isArray(vSel) ? vSel : [vSel];
          if (targets.some((ts) => sels.includes(ts))) (variantDecls[vk] ??= []).push(...list);
        }
      }
    });
    const childByOut = {};
    if (childReadback) {
      for (const o of allOuts) {
        const base = childBase.filter(([p]) => p === o);
        const usedVars = new Set([o]);
        for (const [, v] of base) for (const m of v.matchAll(/--gamut-[a-zA-Z0-9_-]+/g)) usedVars.add(m[0]);
        const at = childAtRaw
          .map((a) => ({ chain: a.chain, decls: a.decls.filter(([p]) => usedVars.has(p)) }))
          .filter((a) => a.decls.length);
        childByOut[o] = { childBase: base, childAt: at };
      }
    }
    const props = [];
    root.walkAtRules('property', (a) => {
      const n = a.params.trim();
      if (ambient.includes(n) || dropSet.has(n)) return;
      let text = a.toString();
      let mediaGamut = false;
      for (let p = a.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && (p.name === 'media' || p.name === 'supports')) {
          if (p.name === 'media' && /color-gamut/i.test(p.params)) mediaGamut = true;
          text = `@${p.name} ${p.params} { ${text} }`;
        }
      }
      props.push({ name: n, text, mediaGamut });
    });
    // If a childReadback part's Chrome if() branch delegates to a private @function (e.g. nibble readback),
    // drop that branch in zero-@function syntax.mjs output and run the universal @container readback in all 3 engines.
    const dropFnIf = childReadback && atRules.some((a) => a.decls.some(([, v]) => /--gamut--[\w-]+\(/.test(v)));
    const cleanAtRules = dropFnIf ? atRules.filter((a) => !a.decls.some(([, v]) => /--gamut--[\w-]+\(/.test(v))) : atRules;
    if (!decls.length && !cleanAtRules.length) throw new Error(`parts/${file}.css has no ${cls} rule`);
    return { decls, paintDecls: paintCls ? [...paintBase, ...paintDecls] : null, variantDecls, variantAt, atRules: cleanAtRules, childByOut, childAllEngines: dropFnIf, props };
  })(); } }; };

// Positional argument reader for gamutant's @function forms: specs are [prop, flag?] where flag is 'none' or 'gate'.
function positional(fnName, specs, minArgs = 1, extra = null) {
  const parsed = specs.map((s) => (Array.isArray(s) ? { prop: s[0], flag: s[1] } : { prop: s, flag: null }));
  return (args) => {
    const raw = args.trim() === '' ? [] : cut(args, ',');
    if (raw.length < minArgs || raw.length > parsed.length) {
      return { refuse: `${raw.length} arguments, ${fnName}() takes ${minArgs === parsed.length ? minArgs : `${minArgs} to ${parsed.length}`}` };
    }
    if (raw.some((t) => !t)) return { refuse: 'an empty argument' };
    const set = [];
    raw.forEach((v, i) => {
      const { prop, flag } = parsed[i];
      if (flag === 'none' && isOmitted(v)) return;
      if (flag === 'gate' && /^currentcolor$/i.test(v.trim())) { set.push([prop, 'transparent']); return; }
      set.push([prop, v]);
    });
    return extra ? extra(raw, set) : { set };
  };
}

function gamutScreenEdge(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-screen-edge() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-rel', items[1]]);
  if (isOmitted(items[2]) || items[2].trim().toLowerCase() === 'screen') return { set };
  const t = items[2].trim().toLowerCase();
  if (!FIT_TARGETS.has(t)) return { refuse: `"${items[2]}" is not a gamut target` };
  set.push(['--gamut-target', t]);
  return { set, targetVariant: t, hoistable: true };
}

function gamutColorInterpolate(args) {
  const items = cut(args, ',');
  if (items.length < 4 || items.length > 18) return { refuse: `${items.length} arguments, --gamut-color-interpolate() takes space, t, and 1 to 8 stop/position pairs` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const space = items[0], t = items[1], rest = items.slice(2);
  const count = Math.ceil(rest.length / 2);
  const set = [['--gamut-space', space], ['--gamut-t', t], ['--gamut-stops', String(count)]];
  for (let i = 0; i < count; i++) {
    set.push([`--gamut-${i + 1}`, rest[2 * i]]);
    if (!isOmitted(rest[2 * i + 1])) set.push([`--gamut-at-${i + 1}`, rest[2 * i + 1]]);
  }
  return { set };
}

function gamutHdrColor(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 5) return { refuse: `${items.length} arguments, --gamut-hdr-color() takes 1 to 5` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const names = ['--gamut-1', '--gamut-h1', '--gamut-2', '--gamut-h2', '--gamut-headroom'];
  const set = [];
  items.forEach((v, i) => { if (!isOmitted(v)) set.push([names[i], v]); });
  const hasRoom = !isOmitted(items[4]);
  if (!hasRoom) set.push(['--gamut-headroom', 'var(--gamut-headroom, 0)']);
  return { set, hoistable: hasRoom };
}

const CVD_TOKEN_MAP = { 'var(--gamut-protan)': 'protan', 'var(--gamut-deutan)': 'deutan', 'var(--gamut-tritan)': 'tritan' };
const WHITE_TOKEN_MAP = Object.fromEntries(WHITE_POINT_IDS.map((id) => [`var(--gamut-${id})`, id]));
const SURROUND_TOKEN_MAP = { 'var(--gamut-surround-average)': 'average', 'var(--gamut-surround-dim)': 'dim', 'var(--gamut-surround-dark)': 'dark' };
const SURROUND_NUM_TO_KEY = { 1: 'average', 0.9: 'dim', 0.8: 'dark' };
const normTok = (s) => s.trim().replace(/\s+/g, '').toLowerCase();

function gamutCvdSim(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-cvd-sim() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  let kind = 'deutan';
  if (!isOmitted(items[1])) {
    const raw = items[1].trim(), n = normTok(raw);
    if (CVD_TOKEN_MAP[n]) {
      kind = CVD_TOKEN_MAP[n];
      set.push(['--gamut-cvd', CVD_TOKENS[`--gamut-${kind}`]]);
    } else if (/^(?:color|rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|var)\(|^#/i.test(raw)) {
      kind = null;
      set.push(['--gamut-cvd', raw]);
    } else {
      return { refuse: `"${items[1]}" is not a CVD token (var(--gamut-deutan), var(--gamut-protan), var(--gamut-tritan)) or color` };
    }
  }
  if (!isOmitted(items[2])) set.push(['--gamut-severity', items[2]]);
  return { set, meta: { cvd: kind } };
}

function gamutAdapt(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 3) return { refuse: `${items.length} arguments, --gamut-adapt() takes 1 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const parseWp = (raw, defId) => {
    if (isOmitted(raw)) return { id: defId, css: null };
    const t = raw.trim(), n = normTok(t);
    if (WHITE_TOKEN_MAP[n]) return { id: WHITE_TOKEN_MAP[n], css: WHITE_POINT_TOKENS[`--gamut-${WHITE_TOKEN_MAP[n]}`] };
    if (/^(?:color|rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|var)\(|^#/i.test(t) || (/^[a-z]+$/.test(n) && loadStaticFold().CSS4_NAMED[n])) return { id: null, css: t };
    return null;
  };
  const f = parseWp(items[1], 'd65');
  const t = parseWp(items[2], 'd50');
  if (!f) return { refuse: `"${items[1]}" is not a white-point token (var(--gamut-d65..d75)) or color` };
  if (!t) return { refuse: `"${items[2]}" is not a white-point token (var(--gamut-d65..d75)) or color` };
  if (f.css) set.push(['--gamut-from', f.css]);
  if (t.css) set.push(['--gamut-to', t.css]);
  return { set, meta: { from: f.id, to: t.id, fromCss: f.css, toCss: t.css } };
}

const DELTA_E_METRICS = { de2000: '--gamut-de2000', ok: '--gamut-deok', 76: '--gamut-de76' };
function gamutDeltaE(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 3) return { refuse: `${items.length} arguments, --gamut-delta-e() takes 2 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-de-a', items[0]], ['--gamut-de-b', items[1]]];
  if (isOmitted(items[2])) return { set, out: '--gamut-de2000' };
  const m = items[2].trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(DELTA_E_METRICS, m)) return { refuse: `"${items[2]}" is not a delta-e metric (de2000, ok, 76)` };
  return { set, out: DELTA_E_METRICS[m] };
}
const CONTRAST_METRICS = { wcag: '--gamut-wcag', apca: '--gamut-apca' };
function gamutContrastScore(args) {
  const items = cut(args, ',');
  if (items.length < 2 || items.length > 3) return { refuse: `${items.length} arguments, --gamut-contrast-score() takes 2 to 3` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-fg', items[0]], ['--gamut-bg', items[1]]];
  if (isOmitted(items[2])) return { set, out: '--gamut-wcag' };
  const m = items[2].trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(CONTRAST_METRICS, m)) return { refuse: `"${items[2]}" is not a contrast-score metric (wcag, apca)` };
  return { set, out: CONTRAST_METRICS[m] };
}

const HDR_TONE_METHOD_SET = new Set(HDR_TONE_METHODS);
const HDR_TONE_TARGET_SET = new Set(HDR_TONE_TARGETS);
function gamutHdrTone(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 4) return { refuse: `${items.length} arguments, --gamut-hdr-tone() takes 1 to 4` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const method = isOmitted(items[1]) ? 'agx' : items[1].trim().toLowerCase();
  if (!HDR_TONE_METHOD_SET.has(method)) return { refuse: `"${items[1]}" is not an HDR tone method (${HDR_TONE_METHODS.join(', ')})` };
  const hasRoom = !isOmitted(items[2]);
  if (hasRoom) set.push(['--gamut-headroom', items[2]]);
  const target = isOmitted(items[3]) ? 'srgb' : items[3].trim().toLowerCase();
  if (!HDR_TONE_TARGET_SET.has(target)) return { refuse: `"${items[3]}" is not an HDR tone target (${HDR_TONE_TARGETS.join(', ')})` };
  return { set, variants: [`method-${method}`, `target-${target}`], meta: { method, target, hasRoom } };
}

const VC_WHITE_SET = new Set(VC_WHITE_IDS);
function parseSurroundArg(raw, defKey = 'average') {
  if (isOmitted(raw)) return { key: defKey, css: null };
  const t = raw.trim(), n = normTok(t);
  if (SURROUND_TOKEN_MAP[n]) {
    const key = SURROUND_TOKEN_MAP[n];
    return { key, css: SURROUND_TOKENS[`--gamut-surround-${key}`] };
  }
  if (NUMBER.test(t)) {
    const num = parseFloat(t);
    return { key: SURROUND_NUM_TO_KEY[num] ?? null, css: t };
  }
  if (/^var\(/i.test(t)) return { key: null, css: t };
  return null;
}

function gamutZcam(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 7) return { refuse: `${items.length} arguments, --gamut-zcam() takes 1 to 7` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-zcam-dj', items[1]]);
  if (!isOmitted(items[2])) set.push(['--gamut-zcam-dc', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-zcam-dh', items[3]]);
  const sur = parseSurroundArg(items[4], 'average');
  if (!sur) return { refuse: `"${items[4]}" is not a ZCAM surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (sur.css) set.push(['--gamut-surround', sur.css]);
  if (!isOmitted(items[5])) set.push(['--gamut-hdr-la', items[5]]);
  const white = isOmitted(items[6]) ? 'd65' : items[6].trim().toLowerCase();
  if (!VC_WHITE_SET.has(white)) return { refuse: `"${items[6]}" is not a ZCAM white (d65, d50, a)` };
  return { set, variants: [`white-${white}`], meta: { surround: sur.key, white } };
}

function gamutCam16Vc(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 7) return { refuse: `${items.length} arguments, --gamut-cam16-vc() takes 1 to 7` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const sur = parseSurroundArg(items[4], 'average');
  if (!sur) return { refuse: `"${items[4]}" is not a CAM16 surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (sur.css) set.push(['--gamut-surround', sur.css]);
  const white = isOmitted(items[6]) ? 'd65' : items[6].trim().toLowerCase();
  if (!VC_WHITE_SET.has(white)) return { refuse: `"${items[6]}" is not a CAM16 white (d65, d50, a)` };
  const toSur = isOmitted(items[1]) ? { key: sur.key, css: null } : parseSurroundArg(items[1], sur.key);
  if (!toSur) return { refuse: `"${items[1]}" is not a CAM16 surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (toSur.css) set.push(['--gamut-to-surround', toSur.css]);
  if (!isOmitted(items[2])) set.push(['--gamut-to-la', items[2]]);
  const toWhite = isOmitted(items[3]) ? white : items[3].trim().toLowerCase();
  if (!VC_WHITE_SET.has(toWhite)) return { refuse: `"${items[3]}" is not a CAM16 white (d65, d50, a)` };
  if (!isOmitted(items[5])) set.push(['--gamut-hdr-la', items[5]]);
  return {
    set,
    variants: [`white-${white}`, `to-${toWhite}`],
    meta: { surround: sur.key, white, toSurround: toSur.key, toWhite },
  };
}

function gamutHctVc(args) {
  const raw = args.trim() === '' ? [] : cut(args, ',');
  if (raw.length > 6) return { refuse: `${raw.length} arguments, --gamut-hct-vc() takes 0 to 6` };
  if (raw.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [];
  if (!isOmitted(raw[0])) set.push(['--gamut-hct-h', raw[0]]);
  if (!isOmitted(raw[1])) set.push(['--gamut-hct-c', raw[1]]);
  if (!isOmitted(raw[2])) set.push(['--gamut-hct-t', raw[2]]);
  const sur = parseSurroundArg(raw[3], 'average');
  if (!sur) return { refuse: `"${raw[3]}" is not an HCT surround (var(--gamut-surround-average|dim|dark) or number)` };
  if (sur.css) set.push(['--gamut-surround', sur.css]);
  if (!isOmitted(raw[4])) set.push(['--gamut-hdr-la', raw[4]]);
  const white = isOmitted(raw[5]) ? 'd65' : raw[5].trim().toLowerCase();
  if (!VC_WHITE_SET.has(white)) return { refuse: `"${raw[5]}" is not an HCT white (d65, d50, a)` };
  return { set, variants: [`white-${white}`], meta: { surround: sur.key, white } };
}

const PRESS_SET = new Set(PRESS_IDS);
function gamutSoftProof(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 6) return { refuse: `${items.length} arguments, --gamut-soft-proof() takes 1 to 6` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  if (!isOmitted(items[1])) set.push(['--gamut-gcr', items[1]]);
  if (!isOmitted(items[2])) set.push(['--gamut-tac', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-bpc', items[3]]);
  if (!isOmitted(items[4])) set.push(['--gamut-paper-sim', items[4]]);
  const press = isOmitted(items[5]) ? 'fogra39' : items[5].trim().toLowerCase();
  if (!PRESS_SET.has(press)) return { refuse: `"${items[5]}" is not a press profile (fogra39, uncoated, newsprint)` };
  return { set, variants: press === 'fogra39' ? ['fogra39'] : [press], meta: { press } };
}

const SPECTRAL_ILL_ALIAS = { ledb1: 'led-b1', hps: 'sodium-hps' };
const SPECTRAL_ILL_SET = new Set([...SPECTRAL_31_ILLUMINANT_IDS, 'ledb1', 'hps', 'kelvin', 'uv']);
function gamutSpectral31(args) {
  const items = cut(args, ',');
  if (!items.length || items.length > 5) return { refuse: `${items.length} arguments, --gamut-spectral-31() takes 1 to 5` };
  if (items.some((t) => !t)) return { refuse: 'an empty argument' };
  const set = [['--gamut-in', items[0]]];
  const rawIll = isOmitted(items[1]) ? 'd65' : items[1].trim().toLowerCase();
  if (!SPECTRAL_ILL_SET.has(rawIll)) return { refuse: `"${items[1]}" is not a spectral illuminant (${[...SPECTRAL_31_ILLUMINANT_IDS, 'kelvin', 'uv'].join(', ')})` };
  const illuminant = SPECTRAL_ILL_ALIAS[rawIll] ?? rawIll;
  if (!isOmitted(items[2])) set.push(['--gamut-metamer-1', items[2]]);
  if (!isOmitted(items[3])) set.push(['--gamut-metamer-2', items[3]]);
  if (!isOmitted(items[4])) set.push(['--gamut-metamer-3', items[4]]);
  return { set, variant: illuminant, hoistable: illuminant !== 'kelvin', meta: { illuminant } };
}

const hdr = part('hdr-color', '.gamut-hdr-color', '--gamut-out', colorHdr, { ambient: ['--gamut-headroom'], hoistable: false });
const mixPartSpec = (read) => part('color-mix', '.gamut-color-mix', '--gamut-out', read, { hoistable: true, paintCls: '.gamut-color-mix.gamut-mix-paint' });
const hdrToneVariants = {
  ...Object.fromEntries(HDR_TONE_METHODS.map((m) => [`method-${m}`, `.gamut-hdr-${m}`])),
  'target-srgb': '.gamut-hdr-target-srgb',
  'target-display-p3': '.gamut-hdr-target-p3',
  'target-rec2020': '.gamut-hdr-target-rec2020',
};
const vcSurroundWhiteVariants = {
  ...Object.fromEntries([...VC_WHITE_SET].map((w) => [`white-${w}`, `.gamut-white-${w}`])),
};
const vcFullVariants = {
  ...vcSurroundWhiteVariants,
  ...Object.fromEntries([...VC_WHITE_SET].map((w) => [`to-${w}`, `.gamut-to-${w}`])),
};
const softProofVariants = {
  fogra39: [],
  uncoated: '.gamut-soft-proof.gamut-press-uncoated',
  newsprint: '.gamut-soft-proof.gamut-press-newsprint',
};
const spectralVariants = {
  d65: '.gamut-illuminant-d65',
  a: '.gamut-illuminant-a',
  d50: '.gamut-illuminant-d50',
  fl2: '.gamut-illuminant-fl2',
  fl11: '.gamut-illuminant-fl11',
  'led-b1': '.gamut-illuminant-led-b1',
  'sodium-hps': '.gamut-illuminant-sodium-hps',
  kelvin: '.gamut-illuminant-kelvin',
  uv: '.gamut-illuminant-uv',
};

// Parse a REGISTRY fn.args array into a positional() reader automatically (respecting `none`, `gate`, and `: default`).
const ZERO_ARG_PARTS = new Set(['hct', 'okhsl', 'okhsv', 'device-cmyk', 'icc-cmyk', 'rec2100-pq', 'rec2100-hlg', 'rec2100-linear', 'jzazbz', 'jzczhz', 'ictcp', 'kelvin', 'hct-vc']);
const TWO_ARG_PARTS = new Set(['color-equal']);
function registryReader(entry) {
  const fnName = `--gamut-${entry.part}`;
  const minArgs = ZERO_ARG_PARTS.has(entry.part) ? 0 : TWO_ARG_PARTS.has(entry.part) ? 2 : 1;
  const specs = entry.fn.args.map((raw, i) => {
    const bare = raw.split(':')[0].trim();
    const [prop, flag] = bare.split(/\s+/);
    if (flag === 'gate' || flag === 'none') return [prop, flag];
    if (i >= minArgs) return [prop, 'none'];
    return prop;
  });
  return positional(fnName, specs, minArgs);
}

// Per-part behavioral overrides layered on top of REGISTRY metadata (custom parsers, modifier variants, ambient inputs).
const REGISTRY_OVERRIDES = {
  'screen-edge': { read: gamutScreenEdge, ambient: ['--gamut-target'], hoistable: false, targetVariants: true },
  'palette-step': { custom: { out: '--gamut-out', read: paletteStep, ambient: [], hoistable: true } },
  'color-equal': { hoistable: true, childReadback: true },
  'readable-text': { read: readableText, hoistable: true },
  'contrast-color': { hoistable: false },
  'color-mix': { custom: mixPartSpec(gamutColorMix) },
  'color-interpolate': { read: gamutColorInterpolate, hoistable: true },
  okhsl: { ambient: ['--gamut-target'], hoistable: false },
  'okhsl-from': { ambient: ['--gamut-target'], hoistable: false },
  okhsv: { ambient: ['--gamut-target'], hoistable: false },
  'hdr-color': { read: gamutHdrColor, hoistable: false },
  'hdr-tone': { read: gamutHdrTone, hoistable: true, variants: hdrToneVariants },
  zcam: { read: gamutZcam, hoistable: true, variants: vcSurroundWhiteVariants, dropIfOnVariant: true },
  'hk-match': { ambient: ['--gamut-surround', '--gamut-white', '--gamut-hdr-la'], hoistable: false },
  'cam16-vc': { read: gamutCam16Vc, hoistable: true, variants: vcFullVariants, dropIfOnVariant: true },
  'hct-vc': { read: gamutHctVc, hoistable: true, variants: vcSurroundWhiteVariants, dropIfOnVariant: true },
  'cam16-fit': { ambient: ['--gamut-target'], hoistable: false },
  'minde-3d': { ambient: ['--gamut-target'], hoistable: false },
  'ciede2000-fit': { ambient: ['--gamut-target'], hoistable: false },
  'cvd-sim': { read: gamutCvdSim, hoistable: true },
  adapt: { read: gamutAdapt, hoistable: true },
  'delta-e': { read: gamutDeltaE, hoistable: true, outs: ['--gamut-de2000', '--gamut-deok', '--gamut-de76'], childReadback: true },
  'contrast-score': { read: gamutContrastScore, ambient: ['--gamut-target'], hoistable: true, outs: ['--gamut-wcag', '--gamut-apca'], childReadback: true },
  'soft-proof': { read: gamutSoftProof, hoistable: true, variants: softProofVariants },
  'spectral-31': { read: gamutSpectral31, ambient: ['--gamut-kelvin'], hoistable: true, variants: spectralVariants },
};
export const CUSTOM_READER_PARTS = new Set(
  Object.entries(REGISTRY_OVERRIDES).filter(([, v]) => v.read || v.custom).map(([k]) => k).concat(['fit-screen', 'fit-gradient']),
);

// Build FUNCTIONS data-driven from REGISTRY (every fn part + fit-screen + fit-gradient + 5 CSS Color 5/6/HDR drafts).
export const FUNCTIONS = {
  'contrast-color': part('contrast-color', '.gamut-contrast-color', '--gamut-text', contrastColor, { hoistable: false }),
  'color-mix': mixPartSpec(colorMix),
  'device-cmyk': part('device-cmyk', '.gamut-device-cmyk', '--gamut-out', deviceCmyk, { hoistable: true }),
  'color-hdr': hdr, 'hdr-color': hdr,
  '--gamut-fit-screen': { out: '--gamut-out', read: fitScreen, ambient: [], hoistable: true },
  '--gamut-fit-gradient': { out: '--gamut-out', read: fitGradient, ambient: [], hoistable: true },
};
for (const entry of REGISTRY) {
  if (!entry.fn) continue;
  const ov = REGISTRY_OVERRIDES[entry.part] ?? {};
  const fnName = `--gamut-${entry.part}`;
  if (ov.custom) {
    FUNCTIONS[fnName] = ov.custom;
    continue;
  }
  FUNCTIONS[fnName] = part(
    entry.part,
    `.gamut-${entry.part}`,
    entry.fn.out ?? '--gamut-out',
    ov.read ?? registryReader(entry),
    {
      ambient: ov.ambient ?? [],
      hoistable: ov.hoistable ?? true,
      variants: ov.variants ?? null,
      targetVariants: ov.targetVariants ?? false,
      drop: ov.drop ?? entry.fn.drop ?? [],
      childReadback: ov.childReadback ?? false,
      outs: ov.outs ?? null,
      dropIfOnVariant: ov.dropIfOnVariant ?? false,
    },
  );
}
const IF_COND = IF_SUPPORTS.replace(/^@supports\s+/, '');
const CALL = new RegExp(`(?<![\\w-])(${Object.keys(FUNCTIONS).sort((a, b) => b.length - a.length).join('|')})\\(`, 'gi');
const named = (text, k, keep) => text.replace(/--gamut-[a-zA-Z0-9_-]+/g, (n) => (keep.includes(n) ? n : `${n}_${k}`));
const namedWithMacros = (text, k, keep, macroMap) => text.replace(/--gamut-[a-zA-Z0-9_-]+/g, (n) => (
  keep.includes(n) ? n : macroMap?.has(n) ? macroMap.get(n) : `${n}_${k}`
));

const chainKey = (chain) => chain.map(([n, p]) => `${n}\0${p}`).join('\x01');
const PROFILE_TGT_SET = new Set(['srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb']);
const PROFILE_TGT_SYNTAX = 'srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb';
const HAS_PSEUDO_EL = /::|:(?:before|after|first-line|first-letter|-webkit-|-moz-)\b/i;

function enclosingNonLayerAt(rule) {
  const chain = [];
  for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
    if (p.type === 'rule') continue;
    if (p.type === 'atrule' && p.name === 'layer') continue;
    if (p.type === 'atrule' && ['supports', 'media', 'container'].includes(p.name)) {
      chain.unshift([p.name, p.params]);
      continue;
    }
    return null;
  }
  return chain;
}

function canShareRule(d) {
  if (d.important) return null;
  const fullSel = resolveFullSelector(d.parent);
  if (fullSel.includes('&') || /:scope\b/i.test(fullSel) || HAS_PSEUDO_EL.test(fullSel)) return null;
  const enclosingAt = enclosingNonLayerAt(d.parent);
  if (enclosingAt === null) return null;
  return { fullSel, enclosingAt, atKey: chainKey(enclosingAt) };
}

function sameRuleLiteralTarget(rule) {
  let val = null;
  rule.each((n) => {
    if (n.type === 'decl' && n.prop === '--gamut-target') val = n.value.trim().toLowerCase();
  });
  return val && PROFILE_TGT_SET.has(val) ? val : null;
}

function profileTgtProps(tgtProp, needsMediaScreen) {
  const base = `@property ${tgtProp}{syntax:'${PROFILE_TGT_SYNTAX}';inherits:false;initial-value:srgb}`;
  if (!needsMediaScreen) return [base];
  return [
    base,
    `@media (color-gamut:p3){@property ${tgtProp}{syntax:'${PROFILE_TGT_SYNTAX}';inherits:false;initial-value:display-p3}}`,
    `@media (color-gamut:rec2020){@property ${tgtProp}{syntax:'${PROFILE_TGT_SYNTAX}';inherits:false;initial-value:rec2020}}`,
  ];
}

// Compute pure invariant --gamut--* token macros in a part slice that never depend on slot inputs or @property regs.
function computeInvariantMacros(slice, ambient) {
  const regNames = new Set();
  for (const r of slice.reg) {
    const m = /@property\s+(--[a-zA-Z0-9_-]+)/.exec(r);
    if (m) regNames.add(m[1]);
  }
  const atWritten = new Set();
  for (const a of slice.atRules) for (const [p] of a.decls) atWritten.add(p);
  const declMap = new Map();
  const multiWritten = new Set();
  for (const [p, v] of slice.decls) {
    if (declMap.has(p)) multiWritten.add(p);
    declMap.set(p, v);
  }
  const cand = new Set();
  for (const [p] of slice.decls) {
    if (p.startsWith('--gamut--') && !regNames.has(p) && p !== slice.outProp && !ambient.includes(p) && !atWritten.has(p) && !multiWritten.has(p)) {
      cand.add(p);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of [...cand]) {
      const v = declMap.get(p);
      if (/\b(?:currentcolor|light-dark)\b/i.test(v)) { cand.delete(p); changed = true; continue; }
      for (const m of v.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
        if (!cand.has(m[1])) { cand.delete(p); changed = true; break; }
      }
    }
  }
  return cand;
}

function allocPendingHoist(ctx, st, key) {
  const base = hashKey(key);
  let k = base, n = 2;
  while (ctx.usedHoistIds.has(k) || st.pendingIds.has(k)) k = `${base}_${n++}`;
  st.pendingIds.add(k);
  return k;
}

function ensureFitStop(ctx, d, st, input, target, method, hoist, fromGrad = false) {
  const normKey = `fit\0${normText(input)}\0${target}\0${method}`;
  if (hoist) {
    const hit = ctx.hoistFitMap.get(normKey) ?? st.pendingHoistFits.find((x) => x.key === normKey)?.k;
    if (hit) return { k: hit, reused: true };
    const k = allocPendingHoist(ctx, st, normKey);
    st.pendingHoistFits.push({ key: normKey, k, input, target, method, fromGrad, outVar: `--gamut-out_${k}` });
    st.pendingOuts.add(`--gamut-out_${k}`);
    return { k, reused: false };
  }
  const rKeys = ctx.localFitKeys.get(d.parent);
  const lHit = rKeys?.get(normKey) ?? st.pendingLocalFits.find((x) => x.key === normKey)?.k;
  if (lHit) return { k: lHit, reused: true };

  // Cross-rule shared template lowering for dynamic --gamut-fit-screen() calls across multiple rules.
  const shareInfo = !fromGrad ? canShareRule(d) : null;
  if (shareInfo) {
    const exactKey = `fit\0${shareInfo.atKey}\0${method}\0${target}\0${normText(input)}`;
    const isCustomProp = d.prop.startsWith('--');
    const propKey = !isCustomProp ? `fitp\0${shareInfo.atKey}\0${method}\0${target}\0prop:${d.prop.toLowerCase()}` : null;
    const exactHit = ctx.sharedFitExact.get(exactKey) ?? st.pendingSharedFitNew.find((g) => g.exactKey === exactKey);
    if (exactHit) {
      st.pendingSharedFitJoins.push({
        group: exactHit, via: 'exact', decl: d, rule: d.parent, fullSel: shareInfo.fullSel,
        input, normIn: normText(input), prop: d.prop.toLowerCase(),
      });
      return { k: exactHit.k, reused: true };
    }
    if (propKey) {
      const propHit = ctx.sharedFitProp.get(propKey) ?? st.pendingSharedFitNew.find((g) => g.propKey === propKey);
      if (propHit && !propHit.usedPropRules.has(d.parent) && !st.pendingFitPropRuleUses.has(propHit)) {
        st.pendingFitPropRuleUses.add(propHit);
        st.pendingSharedFitJoins.push({
          group: propHit, via: 'prop', decl: d, rule: d.parent, fullSel: shareInfo.fullSel,
          input, normIn: normText(input), prop: d.prop.toLowerCase(),
        });
        return { k: propHit.k, reused: true };
      }
    }
    const k = `${ctx.scope}${++st.sid}`;
    const group = {
      k, target, method, enclosingAt: shareInfo.enclosingAt,
      exactKey, propKey,
      firstProp: d.prop.toLowerCase(),
      firstNormIn: normText(input),
      mode: 'open',
      usedPropRules: new Set(),
      entries: [],
    };
    if (propKey) st.pendingFitPropRuleUses.add(group);
    st.pendingSharedFitNew.push(group);
    st.pendingSharedFitJoins.push({
      group, via: 'new', decl: d, rule: d.parent, fullSel: shareInfo.fullSel,
      input, normIn: normText(input), prop: d.prop.toLowerCase(),
    });
    return { k, reused: false };
  }

  const k = `${ctx.scope}${++st.sid}`;
  st.pendingLocalFits.push({ key: normKey, k, input, target, method });
  st.add.push([`--gamut-out_${k}`, input]);
  return { k, reused: false };
}

function rewriteFitOrGradientCall(ctx, d, st, got, onRoot) {
  if (got.fit) {
    const { input, target, method } = got.fit;
    const hoist = onRoot || canHoist([input], d, ctx.hoistedOuts, st.pendingOuts);
    const res = ensureFitStop(ctx, d, st, input, target, method, hoist);
    if (res.reused) st.dDeduped++;
    return `var(--gamut-out_${res.k})`;
  }
  const { from: gFrom, to: gTo, hue, target, stops } = got.gradient;
  const hoist = onRoot || canHoist([gFrom, gTo], d, ctx.hoistedOuts, st.pendingOuts);
  if (hoist) {
    const gradKey = `grad\0${normText(gFrom)}\0${normText(gTo)}\0${hue}\0${target}`;
    const hit = ctx.hoistGradMap.get(gradKey) ?? st.pendingHoistGrads.find((x) => x.key === gradKey)?.ks;
    if (hit) {
      st.dDeduped++;
      return hit.map((k) => `var(--gamut-out_${k})`).join(', ');
    }
    const ks = stops.map((s) => ensureFitStop(ctx, d, st, s, target, 'grad', true, true).k);
    st.pendingHoistGrads.push({ key: gradKey, ks });
    return ks.map((k) => `var(--gamut-out_${k})`).join(', ');
  }
  const ks = stops.map((s) => ensureFitStop(ctx, d, st, s, target, 'grad', false, true).k);
  return ks.map((k) => `var(--gamut-out_${k})`).join(', ');
}

function rewritePaletteCall(ctx, d, st, got, onRoot) {
  const { color, scale, step, tone, yellow } = got.palette;
  const hasPos = step !== undefined || tone !== undefined;
  // Never hoist dynamic yellow tone-99 calls to :root because :root has no parent for the non-if() @container probe.
  const hoist = onRoot || (hasPos && yellow !== 'dynamic' && canHoist([color, scale, step, tone], d, ctx.hoistedOuts, st.pendingOuts));
  const normKey = `pal\0${normText(color)}\0${scale === undefined ? '' : normText(scale)}\0${step === undefined ? '' : normText(step)}\0${tone === undefined ? '' : normText(tone)}`;
  if (hoist) {
    const hit = ctx.hoistPalMap.get(normKey) ?? st.pendingHoistPals.find((x) => x.key === normKey)?.k;
    if (hit) { st.dDeduped++; return `var(--gamut-out_${hit})`; }
    const k = allocPendingHoist(ctx, st, normKey);
    st.pendingHoistPals.push({ key: normKey, k, color, scale, step, tone, yellow, outVar: `--gamut-out_${k}` });
    st.pendingOuts.add(`--gamut-out_${k}`);
    return `var(--gamut-out_${k})`;
  }
  const rKeys = ctx.localPalKeys.get(d.parent);
  const lHit = hasPos ? (rKeys?.get(normKey) ?? st.pendingLocalPals.find((x) => x.key === normKey)?.k) : null;
  if (lHit) { st.dDeduped++; return `var(--gamut-out_${lHit})`; }
  const k = `${ctx.scope}${++st.sid}`;
  st.pendingLocalPals.push({ key: normKey, k, color, scale, step, tone, yellow, hasPos });
  st.add.push([`--gamut-out_${k}`, color]);
  return `var(--gamut-out_${k})`;
}

function selectPartSlice(f, got) {
  const outProp = got.out ?? f.out;
  const otherOuts = new Set((f.outs ?? [outProp]).filter((o) => o !== outProp));
  const { decls: baseDecls, paintDecls, variantDecls, variantAt, atRules: rawAtRules, childByOut = {}, childAllEngines = false, props: rawReg } = f.text;
  const { childBase = [], childAt = [] } = childByOut[outProp] ?? {};
  let decls = got.variant === 'paint' && paintDecls ? paintDecls
    : got.variants?.length ? [...baseDecls, ...got.variants.flatMap((v) => variantDecls?.[v] ?? [])]
    : got.variant && variantDecls?.[got.variant] ? [...baseDecls, ...variantDecls[got.variant]] : baseDecls;
  if (otherOuts.size) decls = decls.filter(([p]) => !otherOuts.has(p));
  let atRules = otherOuts.size
    ? rawAtRules.map((a) => ({ chain: a.chain, decls: a.decls.filter(([p]) => !otherOuts.has(p)) })).filter((a) => a.decls.length)
    : rawAtRules;
  const hasExplicitVariant = (got.variant && got.variant !== 'paint' && (variantDecls?.[got.variant] !== undefined || got.variant === 'fogra39')) || Boolean(got.variants?.length);
  if (hasExplicitVariant) {
    // Explicit preset (e.g. --gamut-hdr-tone(c, aces), --gamut-zcam(..., dim, ..., d50), --gamut-soft-proof(..., uncoated)):
    // drop ambient @container queries (and Chrome inline if() VC switches when dropIfOnVariant is set).
    atRules = atRules.filter((a) => !a.chain.some(([n, p]) => n === 'container' || (f.dropIfOnVariant && n === 'supports' && /\bif\(/i.test(p))));
  } else if (got.targetVariant) {
    // Explicit target (e.g. --gamut-screen-edge(c, 0.8, display-p3)): drop @media/@container target switches and apply target's rules
    atRules = [
      ...atRules.filter((a) => !a.chain.some(([n, p]) => (n === 'media' && /color-gamut/i.test(p)) || (n === 'container' && /--gamut-target/i.test(p)))),
      ...(variantAt?.[got.targetVariant] ?? []),
    ];
  }
  // Collect custom properties actually referenced by this slice so multi-class parts emit zero dead @property rules.
  const used = new Set([outProp]);
  const scan = (s) => { for (const m of s.matchAll(/--gamut-[a-zA-Z0-9_-]+/g)) used.add(m[0]); };
  for (const [p, v] of decls) { used.add(p); scan(v); }
  for (const a of atRules) {
    for (const [, pr] of a.chain) scan(pr);
    for (const [p, v] of a.decls) { used.add(p); scan(v); }
  }
  for (const [p, v] of childBase) { used.add(p); scan(v); }
  for (const a of childAt) {
    for (const [, pr] of a.chain) scan(pr);
    for (const [p, v] of a.decls) { used.add(p); scan(v); }
  }
  const reg = rawReg
    .filter((entry) => !otherOuts.has(entry.name) && used.has(entry.name) && !(got.targetVariant && entry.mediaGamut))
    .map((entry) => entry.text);
  return { outProp, reg, decls, atRules, childBase, childAt, childAllEngines };
}

function rewriteGenericPartCall(ctx, d, st, name, f, got, onRoot, where) {
  const slice = selectPartSlice(f, got);
  const { outProp, reg, decls, atRules, childBase, childAt, childAllEngines } = slice;
  const ambient = got.targetVariant ? f.ambient.filter((a) => a !== '--gamut-target') : f.ambient;
  const mapChain = (chain, k, macroMap = null) => chain.map(([n, p]) => [n, n === 'container' ? namedWithMacros(p, k, ambient, macroMap) : p]);
  const vTag = got.variants?.length ? got.variants.join(',') : got.variant ?? got.targetVariant ?? '';
  const partKind = vTag ? `${name}:${outProp}:${vTag}` : `${name}:${outProp}`;
  const normSet = got.set.map(([p, v]) => `${p}=${normText(v)}`).join('\0');
  const normKey = `part\0${partKind}\0${normSet}`;
  const blocksHoistByAmbient = (ctx.hasAmbientTarget && ambient.includes('--gamut-target'))
    || (ctx.hasAmbientHeadroom && ambient.includes('--gamut-headroom'));
  const allowHoist = (got.hoistable ?? f.hoistable) && !blocksHoistByAmbient;
  const hoist = allowHoist && (onRoot || canHoist(got.set.map(([, v]) => v), d, ctx.hoistedOuts, st.pendingOuts));
  if (hoist) {
    const hit = ctx.hoistPartMap.get(normKey) ?? st.pendingHoistParts.find((x) => x.key === normKey)?.k;
    if (hit) { st.dDeduped++; return { rep: `var(${outProp}_${hit})` }; }
    const k = allocPendingHoist(ctx, st, normKey);
    const outVar = `${outProp}_${k}`;
    const hDecls = [...got.set.map(([p, v]) => `${p}_${k}: ${v};`), ...decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`)];
    const hAt = atRules.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    const bDecls = childBase.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`);
    const bAt = childAt.map((a) => ({ chain: childAllEngines ? mapChain(a.chain, k) : [['supports', `not ${IF_COND}`], ...mapChain(a.chain, k)], decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    st.props.push(...reg.map((p) => named(p, k, ambient)));
    st.pendingHoistParts.push({ key: normKey, k, outVar, hDecls, hAt, bDecls, bAt, bAll: childAllEngines });
    st.pendingOuts.add(outVar);
    return { rep: `var(${outVar})` };
  }
  // Intra-rule local reuse: share one emitted computation across repeated identical calls in the same rule & declaration epoch.
  const localKey = `${ctx.ruleEpoch.get(d.parent) ?? 0}\0${normKey}`;
  const rKeys = ctx.localPartKeys.get(d.parent);
  const lHit = rKeys?.get(localKey) ?? st.pendingLocalParts.find((x) => x.key === localKey)?.outVar;
  if (lHit) { st.dDeduped++; return { rep: `var(${lHit})` }; }
  if (childBase.length || childAt.length) {
    const fullSel = resolveFullSelector(d.parent);
    if (fullSel.includes('&')) {
      return { refuse: `${where}: ${name}() with dynamic element-dependent arguments requires CSS if() or hoisting; use static inputs or the .gamut-${name.slice(8)} class with a child element for WebKit/Firefox` };
    }
    const k = `${ctx.scope}${++st.sid}`;
    const outVar = `${outProp}_${k}`;
    const pDecls = [...got.set.map(([p, v]) => `${p}_${k}: ${v};`), ...decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`)];
    const pAt = atRules.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    const cDecls = childBase.map(([p, v]) => [named(p, k, ambient), named(v, k, ambient)]);
    const cAt = childAt.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) }));
    st.add.push(...cDecls);
    if (cAt.length) st.pendingLocalAt.push(...cAt);
    st.pendingLocalParent.push({ parentSel: `:where(:has(> ${fullSel}))`, pDecls, pAt });
    st.pendingLocalParts.push({ key: localKey, outVar });
    st.props.push(...reg.map((p) => named(p, k, ambient)));
    return { rep: `var(${outVar})` };
  }

  // Cross-rule shared template lowering for dynamic part calls across rules:
  //   - Exact-arg calls share one template & input binding across ANY properties (`exactKey`).
  //   - Different-arg calls to the same part/variant on the SAME single non-custom CSS property share one
  //     template (`propKey`), with each rule supplying only its own input declarations in its cascade slot.
  const shareInfo = canShareRule(d);
  if (shareInfo) {
    const exactKey = `part\0${shareInfo.atKey}\0${partKind}\0${normSet}`;
    const isCustomProp = d.prop.startsWith('--');
    const propKey = !isCustomProp ? `partp\0${shareInfo.atKey}\0${partKind}\0prop:${d.prop.toLowerCase()}` : null;
    const exactHit = ctx.sharedPartExact.get(exactKey) ?? st.pendingSharedPartNew.find((g) => g.exactKey === exactKey);
    if (exactHit) {
      st.dDeduped++;
      st.pendingSharedPartJoins.push({
        group: exactHit, via: 'exact', decl: d, rule: d.parent, fullSel: shareInfo.fullSel,
        set: got.set, normSet, prop: d.prop.toLowerCase(),
      });
      st.pendingLocalParts.push({ key: localKey, outVar: exactHit.outVar });
      return { rep: `var(${exactHit.outVar})` };
    }
    if (propKey) {
      const propHit = ctx.sharedPartProp.get(propKey) ?? st.pendingSharedPartNew.find((g) => g.propKey === propKey);
      if (propHit && !propHit.usedPropRules.has(d.parent) && !st.pendingPartPropRuleUses.has(propHit)) {
        st.dDeduped++;
        st.pendingPartPropRuleUses.add(propHit);
        st.pendingSharedPartJoins.push({
          group: propHit, via: 'prop', decl: d, rule: d.parent, fullSel: shareInfo.fullSel,
          set: got.set, normSet, prop: d.prop.toLowerCase(),
        });
        st.pendingLocalParts.push({ key: localKey, outVar: propHit.outVar });
        return { rep: `var(${propHit.outVar})` };
      }
    }
    const k = `${ctx.scope}${++st.sid}`;
    const outVar = `${outProp}_${k}`;
    const group = {
      k, outVar, outProp, name, partKind, slice, ambient,
      enclosingAt: shareInfo.enclosingAt,
      exactKey, propKey,
      firstProp: d.prop.toLowerCase(),
      firstNormSet: normSet,
      mode: 'open',
      usedPropRules: new Set(),
      entries: [],
    };
    if (propKey) st.pendingPartPropRuleUses.add(group);
    st.pendingSharedPartNew.push(group);
    st.pendingSharedPartJoins.push({
      group, via: 'new', decl: d, rule: d.parent, fullSel: shareInfo.fullSel,
      set: got.set, normSet, prop: d.prop.toLowerCase(),
    });
    st.pendingLocalParts.push({ key: localKey, outVar });
    return { rep: `var(${outVar})` };
  }

  const k = `${ctx.scope}${++st.sid}`;
  const outVar = `${outProp}_${k}`;
  st.add.push(...got.set.map(([p, v]) => [`${p}_${k}`, v]), ...decls.map(([p, v]) => [named(p, k, ambient), named(v, k, ambient)]));
  if (atRules.length) st.pendingLocalAt.push(...atRules.map((a) => ({ chain: mapChain(a.chain, k), decls: a.decls.map(([p, v]) => `${named(p, k, ambient)}: ${named(v, k, ambient)};`) })));
  st.pendingLocalParts.push({ key: localKey, outVar });
  st.props.push(...reg.map((p) => named(p, k, ambient)));
  return { rep: `var(${outVar})` };
}

function commitDeclState(ctx, d, st) {
  for (const [prop, v] of st.add) d.before({ prop, value: v });
  for (const tgtProp of st.profileTgtProps) {
    if (!ctx.ruleProfileTgts.has(d.parent)) ctx.ruleProfileTgts.set(d.parent, new Set());
    const set = ctx.ruleProfileTgts.get(d.parent);
    if (!set.has(tgtProp)) {
      set.add(tgtProp);
      d.before({ prop: tgtProp, value: 'var(--gamut-target)' });
    }
  }
  for (const id of st.pendingIds) ctx.usedHoistIds.add(id);
  for (const h of st.pendingHoistFits) {
    ctx.hoistFitMap.set(h.key, h.k); ctx.hoistedOuts.add(h.outVar); ctx.hoistFitList.push(h);
    if (!h.fromGrad) ctx.hoisted++;
  }
  for (const g of st.pendingHoistGrads) { ctx.hoistGradMap.set(g.key, g.ks); ctx.hoisted++; }
  for (const h of st.pendingHoistPals) { ctx.hoistPalMap.set(h.key, h.k); ctx.hoistedOuts.add(h.outVar); ctx.hoistPalList.push(h); ctx.hoisted++; }
  const pushAt = (map, list) => {
    for (const a of list) {
      const ak = chainKey(a.chain);
      if (!map.has(ak)) map.set(ak, { chain: a.chain, decls: [] });
      map.get(ak).decls.push(...a.decls);
    }
  };
  for (const h of st.pendingHoistParts) {
    ctx.hoistPartMap.set(h.key, h.k); ctx.hoistedOuts.add(h.outVar); ctx.hoisted++;
    ctx.hoistPartDecls.push(...h.hDecls);
    pushAt(ctx.hoistPartAt, h.hAt);
    if (h.bDecls?.length) (h.bAll ? ctx.hoistBodyAllDecls : ctx.hoistBodyDecls).push(...h.bDecls);
    if (h.bAt?.length) pushAt(ctx.hoistBodyAt, h.bAt);
  }
  for (const g of st.pendingSharedFitNew) {
    ctx.sharedFitGroups.push(g);
    ctx.sharedFitExact.set(g.exactKey, g);
    if (g.propKey) ctx.sharedFitProp.set(g.propKey, g);
  }
  for (const j of st.pendingSharedFitJoins) {
    const g = j.group;
    g.entries.push(j);
    if (j.via === 'new') {
      if (g.propKey) g.usedPropRules.add(j.rule);
    } else if (j.via === 'exact') {
      if (j.prop !== g.firstProp) {
        g.mode = 'exact';
        if (g.propKey && ctx.sharedFitProp.get(g.propKey) === g) ctx.sharedFitProp.delete(g.propKey);
      } else if (g.propKey) {
        g.usedPropRules.add(j.rule);
      }
    } else if (j.via === 'prop') {
      g.usedPropRules.add(j.rule);
      if (j.normIn !== g.firstNormIn) {
        g.mode = 'prop';
        if (ctx.sharedFitExact.get(g.exactKey) === g) ctx.sharedFitExact.delete(g.exactKey);
      }
    }
  }
  for (const g of st.pendingSharedPartNew) {
    ctx.sharedPartGroups.push(g);
    ctx.sharedPartExact.set(g.exactKey, g);
    if (g.propKey) ctx.sharedPartProp.set(g.propKey, g);
  }
  for (const j of st.pendingSharedPartJoins) {
    const g = j.group;
    g.entries.push(j);
    if (j.via === 'new') {
      if (g.propKey) g.usedPropRules.add(j.rule);
    } else if (j.via === 'exact') {
      if (j.prop !== g.firstProp) {
        g.mode = 'exact';
        if (g.propKey && ctx.sharedPartProp.get(g.propKey) === g) ctx.sharedPartProp.delete(g.propKey);
      } else if (g.propKey) {
        g.usedPropRules.add(j.rule);
      }
    } else if (j.via === 'prop') {
      g.usedPropRules.add(j.rule);
      if (j.normSet !== g.firstNormSet) {
        g.mode = 'prop';
        if (ctx.sharedPartExact.get(g.exactKey) === g) ctx.sharedPartExact.delete(g.exactKey);
      }
    }
  }
  if (st.pendingLocalFits.length) {
    if (!ctx.localFit.has(d.parent)) { ctx.localFit.set(d.parent, []); ctx.localFitKeys.set(d.parent, new Map()); }
    for (const l of st.pendingLocalFits) { ctx.localFit.get(d.parent).push(l); ctx.localFitKeys.get(d.parent).set(l.key, l.k); }
  }
  if (st.pendingLocalPals.length) {
    if (!ctx.localPal.has(d.parent)) { ctx.localPal.set(d.parent, []); ctx.localPalKeys.set(d.parent, new Map()); }
    for (const l of st.pendingLocalPals) { ctx.localPal.get(d.parent).push(l); if (l.hasPos) ctx.localPalKeys.get(d.parent).set(l.key, l.k); }
  }
  if (st.pendingLocalParts.length) {
    if (!ctx.localPartKeys.has(d.parent)) ctx.localPartKeys.set(d.parent, new Map());
    for (const l of st.pendingLocalParts) ctx.localPartKeys.get(d.parent).set(l.key, l.outVar);
  }
  if (st.pendingLocalAt.length) {
    if (!ctx.localAt.has(d.parent)) ctx.localAt.set(d.parent, new Map());
    pushAt(ctx.localAt.get(d.parent), st.pendingLocalAt);
  }
  if (st.pendingLocalParent.length) {
    if (!ctx.localParent.has(d.parent)) ctx.localParent.set(d.parent, []);
    ctx.localParent.get(d.parent).push(...st.pendingLocalParent);
  }
  d.value = st.value; ctx.head.push(...st.props); ctx.slotId = st.sid; ctx.calls += st.dCalls; ctx.deduped += st.dDeduped;
  for (const [name, c] of Object.entries(st.count)) ctx.by[name] = (ctx.by[name] ?? 0) + c;
}

export function compile(css, { from, all = false, staticFold = false } = {}) {
  const root = postcss.parse(css, { from });
  const sheetHash = hashKey((from ? `${from}\0` : '') + css);
  const scopeN = parseInt(sheetHash.slice(0, 5), 36);
  const scope = String.fromCharCode(97 + (scopeN % 26), 97 + (Math.floor(scopeN / 26) % 26));
  const sharedScope = sheetHash.slice(1, 5);
  const hasAmbientTarget = /--gamut-target\s*:/.test(css);
  const hasAmbientHeadroom = /--gamut-headroom\s*:/.test(css);
  const ctx = {
    scope, sharedScope, hasAmbientTarget, hasAmbientHeadroom,
    refused: [], head: [], by: {}, calls: 0, folded: 0, slotId: 0, hoisted: 0, deduped: 0,
    usedHoistIds: new Set(), hoistFitMap: new Map(), hoistFitList: [],
    hoistGradMap: new Map(), hoistPalMap: new Map(), hoistPalList: [],
    hoistPartMap: new Map(), hoistPartDecls: [], hoistPartAt: new Map(),
    hoistBodyDecls: [], hoistBodyAllDecls: [], hoistBodyAt: new Map(),
    hoistedOuts: new Set(), localFit: new Map(), localFitKeys: new Map(),
    localPal: new Map(), localPalKeys: new Map(), localPartKeys: new Map(), ruleEpoch: new Map(),
    localAt: new Map(), localParent: new Map(),
    ruleProfileTgts: new Map(),
    sharedFitGroups: [], sharedFitExact: new Map(), sharedFitProp: new Map(),
    sharedPartGroups: [], sharedPartExact: new Map(), sharedPartProp: new Map(),
  };

  root.walkDecls((d) => {
    if (d.prop.startsWith('--') && !d.prop.startsWith('--gamut--')) {
      ctx.ruleEpoch.set(d.parent, (ctx.ruleEpoch.get(d.parent) ?? 0) + 1);
    }
    const starts = scanCssFunctionCalls(d.value, (key) => Object.prototype.hasOwnProperty.call(FUNCTIONS, key));
    if (!starts.length) return;
    const where = `${d.source?.input.file ? d.source.input.file + ':' : ''}${d.source?.start?.line ?? '?'}`;
    const st = {
      value: d.value, sid: ctx.slotId, dCalls: 0, dFolded: 0, dDeduped: 0,
      add: [], props: [], count: {}, pendingOuts: new Set(), pendingIds: new Set(),
      profileTgtProps: new Set(),
      pendingHoistFits: [], pendingHoistGrads: [], pendingHoistPals: [], pendingHoistParts: [],
      pendingLocalFits: [], pendingLocalPals: [], pendingLocalParts: [], pendingLocalAt: [], pendingLocalParent: [],
      pendingSharedFitNew: [], pendingSharedFitJoins: [], pendingFitPropRuleUses: new Set(),
      pendingSharedPartNew: [], pendingSharedPartJoins: [], pendingPartPropRuleUses: new Set(),
    };
    const spans = starts.map(([at, , openIdx]) => [at, callAt(st.value, at, openIdx)?.end ?? at]);
    for (const [at, name, openIdx] of starts.reverse()) {
      const c = callAt(st.value, at, openIdx); if (!c) { ctx.refused.push(`${where}: an unclosed ${name}(`); return; }
      const inner = spans.some(([a, e]) => a < at && e > at);
      const f = FUNCTIONS[name], got = f.read(c.args, { all: all && !inner });
      if (got === null) continue;
      if (got.refuse) { ctx.refused.push(`${where}: ${name}(${c.args}): ${got.refuse}`); return; }
      if (d.parent.type !== 'rule') { ctx.refused.push(`${where}: ${name}() outside a style rule`); return; }
      const amb = got.targetVariant ? (f.ambient ?? []).filter((a) => a !== '--gamut-target') : (f.ambient ?? []);
      const targetBlocked = ctx.hasAmbientTarget && amb.includes('--gamut-target');
      const headroomBlocked = ctx.hasAmbientHeadroom && amb.includes('--gamut-headroom');
      let rep = null;
      if (staticFold && !targetBlocked && !headroomBlocked) {
        rep = loadStaticFold().tryStaticFold(name, got);
        if (rep !== null) st.dFolded++;
      } else if (staticFold && targetBlocked && !headroomBlocked) {
        const pf = loadStaticFold().tryProfileFold(name, got, { sameRuleTarget: sameRuleLiteralTarget(d.parent) });
        if (pf?.kind === 'const') {
          rep = pf.value;
          st.dFolded++;
        } else if (pf?.kind === 'color-profile') {
          st.props.push(...profileTgtProps(pf.tgtProp, pf.needsMediaScreen));
          st.profileTgtProps.add(pf.tgtProp);
          rep = pf.expr;
          st.dFolded++;
        } else if (pf?.kind === 'num-profile') {
          const k = `${ctx.scope}${++st.sid}`;
          const outVar = `--gamut-out_${k}`;
          const baseV = pf.values.srgb;
          const diffEntries = Object.entries(pf.values).filter(([t, v]) => t !== 'srgb' && v !== baseV);
          st.add.push([outVar, baseV]);
          const ifBranches = diffEntries.map(([t, v]) => `style(--gamut-target:${t}):${v}`).join(';');
          st.pendingLocalAt.push({
            chain: [['supports', IF_COND]],
            decls: [`${outVar}:if(${ifBranches};else:${baseV});`],
          });
          for (const [t, v] of diffEntries) {
            st.pendingLocalAt.push({
              chain: [['supports', `not ${IF_COND}`], ['container', `style(--gamut-target:${t})`]],
              decls: [`${outVar}:${v};`],
            });
          }
          rep = `var(${outVar})`;
          st.dFolded++;
        }
      }
      if (rep === null) {
        const onRoot = isRootRule(d.parent) && inTopScope(d);
        if (got.fit || got.gradient) rep = rewriteFitOrGradientCall(ctx, d, st, got, onRoot);
        else if (got.palette) rep = rewritePaletteCall(ctx, d, st, got, onRoot);
        else {
          const res = rewriteGenericPartCall(ctx, d, st, name, f, got, onRoot, where);
          if (res.refuse) { ctx.refused.push(res.refuse); return; }
          rep = res.rep;
        }
      }
      st.dCalls++;
      st.count[name] = (st.count[name] ?? 0) + 1;
      st.value = `${st.value.slice(0, at)}${rep}${st.value.slice(c.end)}`;
    }
    if (st.dCalls) {
      ctx.folded += st.dFolded;
      commitDeclState(ctx, d, st);
    }
  });

  const {
    refused, head, by, calls, folded, hoisted, deduped,
    hoistFitList, hoistPalList, hoistPartDecls, hoistPartAt,
    hoistBodyDecls, hoistBodyAllDecls, hoistBodyAt,
    localFit, localPal, localAt, localParent,
    sharedFitGroups, sharedPartGroups,
  } = ctx;

  const wrapChain = (chain, sel, decls) => chain.reduceRight((inner, [n, p]) => `@${n} ${p} { ${inner} }`, `${sel} { ${decls.join(' ')} }`);
  const wrapBlocks = (chain, blocks) => (!chain.length ? blocks : blocks.map((b) => chain.reduceRight((inner, [n, p]) => `@${n} ${p} { ${inner} }`, b)));
  const pushAt = (map, list) => {
    for (const a of list) {
      const ak = chainKey(a.chain);
      if (!map.has(ak)) map.set(ak, { chain: a.chain, decls: [] });
      map.get(ak).decls.push(...a.decls);
    }
  };

  // Finalize cross-rule shared fit groups: single-rule groups stay inline (0 overhead), multi-rule groups share 1 template.
  const multiFitGroups = [];
  for (const g of sharedFitGroups) {
    const uniqRules = new Set(g.entries.map((e) => e.rule));
    if (uniqRules.size === 1) {
      const e0 = g.entries[0];
      e0.decl.before({ prop: `--gamut-out_${g.k}`, value: e0.input });
      if (!localFit.has(e0.rule)) localFit.set(e0.rule, []);
      localFit.get(e0.rule).push({ key: g.exactKey, k: g.k, input: e0.input, target: g.target, method: g.method });
    } else {
      multiFitGroups.push(g);
    }
  }

  // Hoist fit-screen tag setup macros onto :root when 2+ emitted fit buckets share the same (method, target) tag.
  const fitTagUses = new Map();
  const countTag = (method, target) => {
    const tag = fitTagOf(method, target);
    fitTagUses.set(tag, (fitTagUses.get(tag) ?? 0) + 1);
  };
  for (const list of localFit.values()) {
    const seen = new Set();
    for (const it of list) { const tag = fitTagOf(it.method, it.target); if (!seen.has(tag)) { seen.add(tag); countTag(it.method, it.target); } }
  }
  for (const g of multiFitGroups) countTag(g.method, g.target);
  if (hoistFitList.length) {
    const seen = new Set();
    for (const it of hoistFitList) { const tag = fitTagOf(it.method, it.target); if (!seen.has(tag)) { seen.add(tag); countTag(it.method, it.target); } }
  }
  const hoistedFitTags = new Set([...fitTagUses.entries()].filter(([, n]) => n >= 2).map(([t]) => t));
  const sharedRootFitBlocks = [];
  if (hoistedFitTags.size) {
    const data = fitData();
    const emittedTags = new Set();
    const P3_SUP = '@supports (color: color(display-p3-linear 1 0 0))';
    const rootFitItems = [
      ...[...localFit.values()].flat(),
      ...multiFitGroups.map((g) => ({ method: g.method, target: g.target })),
      ...hoistFitList,
    ];
    for (const it of rootFitItems) {
      const tag = fitTagOf(it.method, it.target);
      if (!hoistedFitTags.has(tag) || emittedTags.has(tag)) continue;
      emittedTags.add(tag);
      const b = { mainDecls: [], p3Decls: [], r20Decls: [], ffDecls: [] };
      emitFitTagSetup(it.method, it.target, tag, data, b);
      const parts = [`:root { ${b.mainDecls.join(' ')} }`];
      if (b.p3Decls.length) parts.push(it.method === 'css' || it.method === 'grad' ? `@media (color-gamut: p3) { :root { ${b.p3Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: p3) { :root { ${b.p3Decls.join(' ')} } } }`);
      if (b.r20Decls.length) parts.push(it.method === 'css' || it.method === 'grad' ? `@media (color-gamut: rec2020) { :root { ${b.r20Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: rec2020) { :root { ${b.r20Decls.join(' ')} } } }`);
      sharedRootFitBlocks.push(`@supports ${GUARD} {\n${parts.join('\n')}\n}`);
    }
  }

  // Finalize cross-rule shared generic part groups + hoist invariant --gamut--* macros across 2+ distinct slots.
  const partKindCounts = new Map();
  for (const g of sharedPartGroups) {
    partKindCounts.set(g.partKind, (partKindCounts.get(g.partKind) ?? 0) + 1);
  }
  const hoistedPartMacros = new Map(); // partKind -> { macroMap: Map<orig, rootName>, rootDecls: string[] }
  for (const g of sharedPartGroups) {
    if ((partKindCounts.get(g.partKind) ?? 0) < 2 || hoistedPartMacros.has(g.partKind)) continue;
    const inv = computeInvariantMacros(g.slice, g.ambient);
    if (!inv.size) continue;
    const mTag = `m${hashKey(g.partKind).slice(1, 6)}`;
    const macroMap = new Map([...inv].map((p) => [p, `${p}_${mTag}`]));
    const rootDecls = [];
    for (const [p, v] of g.slice.decls) {
      if (inv.has(p)) rootDecls.push(`${macroMap.get(p)}: ${namedWithMacros(v, g.k, g.ambient, macroMap)};`);
    }
    hoistedPartMacros.set(g.partKind, { inv, macroMap, rootDecls });
  }

  const sharedBlocks = [];
  for (const g of multiFitGroups) {
    const uniqSels = [...new Set(g.entries.map((e) => e.fullSel))];
    const sharedSel = uniqSels.length === 1 ? uniqSels[0] : `:where(${uniqSels.join(', ')})`;
    const allSameInput = g.entries.every((e) => e.normIn === g.firstNormIn);
    if (allSameInput) {
      const fb = `${sharedSel} { --gamut-out_${g.k}: ${g.entries[0].input}; }`;
      const fitBlks = emitFitGroup(sharedSel, [{ k: g.k, input: g.entries[0].input, target: g.target, method: g.method }], head, { hoistedTags: hoistedFitTags });
      sharedBlocks.push(...wrapBlocks(g.enclosingAt, [fb, ...fitBlks]));
    } else {
      const inVar = g.method === 'css' ? '--_i' : '--gamut-in';
      const seenRule = new Set();
      for (const e of g.entries) {
        if (seenRule.has(e.rule)) continue;
        seenRule.add(e.rule);
        e.decl.before({ prop: `${inVar}_${g.k}`, value: e.input });
      }
      const fb = `${sharedSel} { --gamut-out_${g.k}: var(${inVar}_${g.k}); }`;
      const fitBlks = emitFitGroup(sharedSel, [{ k: g.k, input: null, target: g.target, method: g.method, externalInput: true }], head, { hoistedTags: hoistedFitTags });
      sharedBlocks.push(...wrapBlocks(g.enclosingAt, [fb, ...fitBlks]));
    }
  }

  for (const g of sharedPartGroups) {
    const hm = hoistedPartMacros.get(g.partKind);
    const inv = hm?.inv ?? null;
    const macroMap = hm?.macroMap ?? null;
    const mapChain = (chain, k) => chain.map(([n, p]) => [n, n === 'container' ? namedWithMacros(p, k, g.ambient, macroMap) : p]);
    const uniqRules = new Set(g.entries.map((e) => e.rule));
    head.push(...g.slice.reg.map((p) => namedWithMacros(p, g.k, g.ambient, macroMap)));
    if (uniqRules.size === 1) {
      const e0 = g.entries[0];
      for (const [p, v] of e0.set) e0.decl.before({ prop: `${p}_${g.k}`, value: v });
      for (const [p, v] of g.slice.decls) {
        if (inv?.has(p)) continue;
        e0.decl.before({ prop: namedWithMacros(p, g.k, g.ambient, macroMap), value: namedWithMacros(v, g.k, g.ambient, macroMap) });
      }
      if (g.slice.atRules.length) {
        if (!localAt.has(e0.rule)) localAt.set(e0.rule, new Map());
        pushAt(localAt.get(e0.rule), g.slice.atRules.map((a) => ({
          chain: mapChain(a.chain, g.k),
          decls: a.decls.map(([p, v]) => `${namedWithMacros(p, g.k, g.ambient, macroMap)}: ${namedWithMacros(v, g.k, g.ambient, macroMap)};`),
        })));
      }
      continue;
    }
    const uniqSels = [...new Set(g.entries.map((e) => e.fullSel))];
    const sharedSel = uniqSels.length === 1 ? uniqSels[0] : `:where(${uniqSels.join(', ')})`;
    const allSameArgs = g.entries.every((e) => e.normSet === g.firstNormSet);
    const bodyDecls = g.slice.decls
      .filter(([p]) => !inv?.has(p))
      .map(([p, v]) => `${namedWithMacros(p, g.k, g.ambient, macroMap)}: ${namedWithMacros(v, g.k, g.ambient, macroMap)};`);
    if (allSameArgs) {
      const inputDecls = g.entries[0].set.map(([p, v]) => `${p}_${g.k}: ${v};`);
      sharedBlocks.push(wrapChain(g.enclosingAt, sharedSel, [...inputDecls, ...bodyDecls]));
    } else {
      const unionInputs = [...new Set(g.entries.flatMap((e) => e.set.map(([p]) => p)))];
      const seenRule = new Set();
      for (const e of g.entries) {
        if (seenRule.has(e.rule)) continue;
        seenRule.add(e.rule);
        const setMap = new Map(e.set);
        for (const p of unionInputs) {
          e.decl.before({ prop: `${p}_${g.k}`, value: setMap.has(p) ? setMap.get(p) : 'initial' });
        }
      }
      sharedBlocks.push(wrapChain(g.enclosingAt, sharedSel, bodyDecls));
    }
    for (const a of g.slice.atRules) {
      const aDecls = a.decls.map(([p, v]) => `${namedWithMacros(p, g.k, g.ambient, macroMap)}: ${namedWithMacros(v, g.k, g.ambient, macroMap)};`);
      sharedBlocks.push(wrapChain([...g.enclosingAt, ...mapChain(a.chain, g.k)], sharedSel, aDecls));
    }
  }

  // Local follow-up blocks (in reverse insertion order via rule.after so source order matches)
  for (const [rule, am] of localAt) {
    const blocks = [...am.values()].map((a) => wrapChain(a.chain, rule.selector, a.decls));
    for (const b of blocks.reverse()) rule.after(postcss.parse(b));
  }
  for (const [rule, list] of localParent) {
    let anchor = rule;
    while (anchor.parent && anchor.parent.type === 'rule') anchor = anchor.parent;
    const pBlocks = [];
    for (const { parentSel, pDecls, pAt } of list) {
      pBlocks.push(`${parentSel} { ${pDecls.join(' ')} }`);
      for (const a of pAt) pBlocks.push(wrapChain(a.chain, parentSel, a.decls));
    }
    for (const b of pBlocks.reverse()) anchor.after(postcss.parse(b));
  }
  for (const [rule, list] of localPal) {
    const fullSel = resolveFullSelector(rule);
    const { local: blocks, outer } = emitPaletteGroup(rule.selector, list, head, false, fullSel);
    let after = rule;
    for (const b of blocks) {
      const parsed = postcss.parse(b);
      const last = parsed.last;
      after.after(parsed);
      if (last) after = last;
    }
    if (outer.length) {
      let anchor = rule;
      while (anchor.parent && anchor.parent.type === 'rule') anchor = anchor.parent;
      const target = anchor === rule ? after : anchor;
      for (const b of outer.reverse()) target.after(postcss.parse(b));
    }
  }
  for (const [rule, list] of localFit) {
    const blocks = emitFitGroup(rule.selector, list, head, { hoistedTags: hoistedFitTags });
    for (const b of blocks.reverse()) rule.after(postcss.parse(b));
  }

  // Hoisted :root blocks: invariant macros + hoisted base decls + shared template rules + @supports/@media overrides + palette & fit groups
  const hoistBlocks = [];
  const rootBase = [
    ...[...hoistedPartMacros.values()].flatMap((hm) => hm.rootDecls),
    ...hoistPartDecls,
    ...hoistPalList.map((h) => `--gamut-out_${h.k}: ${h.color};`),
    ...hoistFitList.map((h) => `--gamut-out_${h.k}: ${h.input};`),
  ];
  if (rootBase.length) hoistBlocks.push(`:root { ${rootBase.join(' ')} }`);
  hoistBlocks.push(...sharedRootFitBlocks, ...sharedBlocks);
  for (const a of hoistPartAt.values()) hoistBlocks.push(wrapChain(a.chain, ':root', a.decls));
  if (hoistBodyAllDecls.length) hoistBlocks.push(`body { ${hoistBodyAllDecls.join(' ')} }`);
  if (hoistBodyDecls.length) hoistBlocks.push(`@supports not ${IF_COND} { body { ${hoistBodyDecls.join(' ')} } }`);
  for (const a of hoistBodyAt.values()) hoistBlocks.push(wrapChain(a.chain, 'body', a.decls));
  if (hoistPalList.length) hoistBlocks.push(...emitPaletteGroup(':root', hoistPalList, head, true).local);
  if (hoistFitList.length) hoistBlocks.push(...emitFitGroup(':root', hoistFitList, head, { hoistedTags: hoistedFitTags }));

  const uniqueHead = [...new Set(head)];
  const out = (uniqueHead.length ? uniqueHead.join('\n') + '\n' : '') + (hoistBlocks.length ? hoistBlocks.join('\n') + '\n' : '') + root.toString();
  return { css: out, calls, folded, hoisted, deduped, by, refused, bytes: { in: css.length, out: out.length } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const staticFold = args.includes('--fold') || !args.includes('--no-fold') && args.includes('--static-fold');
  const file = args.find((a) => !a.startsWith('-'));
  if (!file) { console.error('usage: node syntax.mjs [--fold] in.css > out.css'); process.exit(2); }
  const r = compile(readFileSync(file, 'utf8'), { from: file, staticFold });
  for (const line of r.refused) console.error(`refused ${line}`);
  process.stdout.write(r.css);
  console.error(`${r.calls} call(s) (${Object.entries(r.by).map(([k, v]) => `${k} ${v}`).join(', ')})${r.folded ? `, ${r.folded} folded` : ''}${r.hoisted ? `, ${r.hoisted} hoisted` : ''}${r.deduped ? `, ${r.deduped} deduped` : ''}: ${r.bytes.in} bytes in, ${r.bytes.out} out`);
  process.exit(r.refused.length ? 1 : 0);
}
