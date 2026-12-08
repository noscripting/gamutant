// The part files (parts/<part>.css, written by parts.mjs) against gamutant.css, so a part can never drift from the whole:
// 1. text: every rule, registration, keyframes and @function in a part file is the whole sheet's own text, under the
//    same @supports / @container; every rule of the whole that names the part's classes is in its file; every
//    registered name a file reads or sets is registered in it; every function a file calls is defined in it.
// 2. order: every part file on one page, in order, reversed, each twice, and beside the whole sheet, gives the whole
//    sheet's colors on one element of each part, in Chrome, WebKit and Firefox.
// Exits 1 on a fail. Usage: node test/parts-check.mjs [text|order|classes|suite|cut|bundles]   (ENGINES= narrows 2)
import { rmSync, readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { pick, open, runEngines } from './engines.mjs';
import { PARTS } from '../src/parts.mjs';
import { BUNDLES, ALL } from '../src/registry.mjs';
import { ENV, hung } from './hung.mjs';
const here = path.dirname(fileURLToPath(import.meta.url)), dir = path.join(here, '../dist/parts');
const postcss = createRequire(import.meta.url)('postcss');
const whole = readFileSync(path.join(here, '../dist/all.css'), 'utf8');
const fnSheet = readFileSync(path.join(here, '../dist/fn.css'), 'utf8');
const files = Object.fromEntries(Object.keys(PARTS).map((p) => [p, readFileSync(path.join(dir, `${p}.css`), 'utf8')]));
const want = process.argv[2];
let fails = 0; const say = (ok, line) => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'} ${line}`); };

// each leaf (a rule, @property, @keyframes, @function) as its text and the at-rules around it
const leaves = (css) => { const out = []; postcss.parse(css).walk((n) => {
  if (n.type === 'decl' || n.type === 'comment' || (n.type === 'atrule' && !['property', 'keyframes', 'function', 'font-face'].includes(n.name) && n.nodes)) return;
  if (n.parent.type === 'atrule' && ['keyframes', 'function', 'font-face'].includes(n.parent.name)) return;
  if (n.type === 'rule' && n.parent.type === 'rule') return;
  const at = []; for (let p = n.parent; p && p.type !== 'root'; p = p.parent) at.unshift(`@${p.name} ${p.params}`);
  // a rule as one piece a selector: the trimmer keeps a shared rule's list cut to the selectors that match
  const texts = n.type === 'rule' ? n.selectors.map((s) => `${s} {${n.nodes.map(String).join(';')}}`) : [n.toString()];
  for (const t of texts) out.push(`${at.join(' / ')} | ${t}`); }); return out; };

// 1. text
const extra = readdirSync(dir).filter((f) => (f.endsWith('.css') && !(f.slice(0, -4) in PARTS)) || f.endsWith('.html'));
if (!want || want === 'text') {
  say(!extra.length, `parts/ holds the ${Object.keys(PARTS).length} part files and nothing else${extra.length ? `: ${extra.join(', ')}` : ''}`);
  // the banner's version is package.json's: on 2026-10-31 all 24 still said 1.0.0, written before 0.0.1 and never rewritten
  const { version } = JSON.parse(readFileSync(path.join(here, '../package.json'), 'utf8'));
  const stale = Object.entries(files).filter(([p, css]) => !css.startsWith(`/*! gamutant.css ${version}, ${p}.css:`)).map(([p]) => p);
  say(!stale.length, `every part file's first line names version ${version}, package.json's${stale.length ? `; not ${stale.length}: ${stale.slice(0, 5).join(', ')} (run node parts.mjs)` : ''}`);
  const all = new Set(leaves(whole)), regs = (css) => new Set([...css.matchAll(/@property (--[\w-]+)/g)].map((m) => m[1]));
  const wholeRegs = regs(whole);
  for (const [part, css] of Object.entries(files)) {
    const mine = leaves(css), own = new Set(mine), classes = [part, ...PARTS[part]];
    const foreign = mine.filter((l) => !all.has(l));
    // a modifier several parts share (.gamut-current): a rule that names it with another part's class is that part's
    const names = (sel, c) => new RegExp(`\\.gamut-${c}(?![\\w-])`).test(sel), others = Object.keys(files).filter((p) => p !== part);
    const named = [...all].filter((l) => { if (l.includes('@function')) return false; const sel = l.split(' | ')[1].split('{')[0];
      return names(sel, part) || (PARTS[part].some((c) => names(sel, c)) && !others.some((p) => names(sel, p))); });
    const missing = named.filter((l) => !own.has(l));
    const body = postcss.parse(css), myRegs = regs(css); body.walkAtRules((a) => { if (a.name === 'property' || a.name === 'function') a.remove(); });
    const used = [...new Set([...body.toString().matchAll(/(--gamut[\w-]*)(?=\s*[:,)])/g)].map((m) => m[1]))].filter((n) => wholeRegs.has(n) && !myRegs.has(n));
    const defined = new Set([...css.matchAll(/@function (--[\w-]+)/g)].map((m) => m[1]));
    const called = [...new Set([...css.matchAll(/(--gamut[\w-]*)\(/g)].map((m) => m[1]))].filter((f) => !defined.has(f) && /@function/.test(whole) && whole.includes(`@function ${f}(`));
    const twice = mine.filter((l, i) => l.startsWith(' | @property') && mine.indexOf(l) !== i);
    say(!foreign.length && !missing.length && !used.length && !called.length && !twice.length,
      `${part}.css: ${mine.length} pieces, all the whole's own text; the ${named.length} rules naming .${part}${PARTS[part].length ? ` and its ${PARTS[part].length} modifiers` : ''} all in it${
        foreign.length ? `; not in the whole: ${foreign[0].slice(0, 120)}` : ''}${missing.length ? `; missing ${missing.length}: ${missing[0].slice(0, 120)}` : ''}${
        used.length ? `; reads unregistered ${used.slice(0, 5).join(' ')}` : ''}${called.length ? `; calls undefined ${called.slice(0, 5).join(' ')}` : ''}${twice.length ? '; a registration twice' : ''}`);
  }
}

// 2. order: one element of each part with inputs set, and fit-screen under every method and target
const CASES = {
  'fit-screen': '--gamut-in: oklch(0.75 0.4 60); background: var(--gamut-out)',
  'screen-edge': '--gamut-in: oklch(0.6 0.1 250); --gamut-rel: 0.8; background: var(--gamut-out)',
  pipe: '--gamut-in: oklch(0.75 0.35 145); background: var(--gamut-pipe-out); color: var(--gamut-text)',
  'palette-step': '--gamut-in: oklch(0.6 0.2 150); --gamut-step: 300; background: var(--gamut-out)',
  'fit-gradient': '--gamut-gradient-from: oklch(0.7 0.35 30); --gamut-gradient-to: oklch(0.6 0.3 260); background: linear-gradient(var(--gamut-gradient-stops))',
  'readable-text': '--gamut-bg: wheat; --gamut-readable-from: tan; color: var(--gamut-text)',
  'contrast-color': '--gamut-bg: #fdf6e3; --gamut-try-1: #cb4b16; --gamut-try-2: #268bd2; color: var(--gamut-text)',
  'color-layers': '--gamut-layer-1: rgb(0 0 0 / 0.3); --gamut-layer-2: tomato; background: var(--gamut-out)',
  'color-interpolate': '--gamut-stop-1: red; --gamut-stop-2: blue; --gamut-at-1: 0; --gamut-at-2: 1; --gamut-t: 0.3; background: var(--gamut-out)',
  'color-mix': '--gamut-mix-1: red; --gamut-mix-2: blue; --gamut-mix-3: lime; background: var(--gamut-out)',
  alpha: '--gamut-in: red; --gamut-alpha-value: 0.5; background: var(--gamut-out)',
  'device-cmyk': '--gamut-cmyk-c: 0.1; --gamut-cmyk-m: 0.5; --gamut-cmyk-y: 0.9; --gamut-cmyk-k: 0.1; background: var(--gamut-out)',
  'light-dark': '--gamut-light: yellow; --gamut-dark: blue; background: var(--gamut-out)',
  'color-equal': '--gamut-equal-a: red; --gamut-equal-b: color(srgb-linear 0 0 1)',
  okhsl: '--gamut-okhsl-h: 145; --gamut-okhsl-s: 0.9; --gamut-okhsl-l: 0.7; background: var(--gamut-out)',
  'okhsl-from': '--gamut-in: oklch(0.6 0.15 30); --gamut-okhsl-l: 0.8; background: var(--gamut-out)',
  okhsv: '--gamut-okhsv-h: 200; --gamut-okhsv-s: 0.8; --gamut-okhsv-v: 0.9; background: var(--gamut-out)',
  jzazbz: '--gamut-jzazbz-jz: 0.1; --gamut-jzazbz-az: 0.01; --gamut-jzazbz-bz: -0.02; background: var(--gamut-out)',
  jzczhz: '--gamut-jzczhz-jz: 0.1; --gamut-jzczhz-cz: 0.02; --gamut-jzczhz-hz: 250; background: var(--gamut-out)',
  ictcp: '--gamut-ictcp-i: 0.4; --gamut-ictcp-ct: 0.02; --gamut-ictcp-cp: -0.03; background: var(--gamut-out)',
  'rec2100-pq': '--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3; background: var(--gamut-out)',
  'rec2100-hlg': '--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3; background: var(--gamut-out)',
  'rec2100-linear': '--gamut-rec2100-r: 0.5; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3; background: var(--gamut-out)',
  'hdr-color': '--gamut-hdr-1: color(display-p3 1 1 0.33); --gamut-hdr-2: color(xyz-d65 18.6 21.5 7.8); --gamut-hdr-h1: 0.5; --gamut-hdr-h2: 4; --gamut-headroom: 2; background: var(--gamut-out)',
  'bt2390-pq': '--gamut-pq-signal: 0.75; --gamut-pq-master: 1000; --gamut-pq-display: 203',
  'color-extract': '--gamut-in: oklch(0.7 0.1 250)',
  'minde-3d': '--gamut-in: oklch(0.75 0.4 60); --gamut-wl: 1; background: var(--gamut-out)',
  'ciede2000-fit': '--gamut-c2k-l: 55; --gamut-c2k-c: 110; --gamut-c2k-h: 40; background: var(--gamut-out)',
  'cam16-fit': '--gamut-in: color(display-p3 1 0 0); background: var(--gamut-out)',
  'extract-24': '--gamut-in: rgb(210 90 45)',
  'apca-text': '--gamut-bg: #12161e; --gamut-fg: #eb2d2d; --gamut-lc: 75; color: var(--gamut-text)',
  'wcag-cvd': '--gamut-bg: #12161e; --gamut-fg: #eb2d2d; --gamut-ratio: 4.5; color: var(--gamut-text)',
  'spectral-mix': '--gamut-pigment-1: #002185; --gamut-pigment-2: #fcd200; --gamut-weight-1: 1; --gamut-weight-2: 1; background: var(--gamut-out)',
  'icc-cmyk': '--gamut-cmyk-c: 0.2; --gamut-cmyk-m: 0.6; --gamut-cmyk-y: 0.85; --gamut-cmyk-k: 0.1; background: var(--gamut-out)',
  relight: '--gamut-in: #c86432; background: var(--gamut-out)',
  kelvin: '--gamut-temp: 3200; --gamut-duv: 0.005; background: var(--gamut-out)',
  'cvd-sim': '--gamut-in: #dc2626; --gamut-severity: 1; background: var(--gamut-out)',
  daltonize: '--gamut-in: #dc2626; --gamut-severity: 1; --gamut-strength: 0.7; background: var(--gamut-out)',
  crisp: '--gamut-in: #3b82f6; --gamut-bg: #0f172a; background: var(--gamut-out)',
  ramp: '--gamut-seed: #3b82f6; background: var(--gamut-500)',
  adapt: '--gamut-in: #3b82f6; background: var(--gamut-out)',
  hct: '--gamut-hct-h: 260; --gamut-hct-c: 55; --gamut-hct-t: 45; background: var(--gamut-out)',
  'delta-e': '--gamut-de-a: #dc2626; --gamut-de-b: #2563eb',
  'contrast-score': '--gamut-fg: #111827; --gamut-bg: #f8fafc',
  'brand-repair': '--gamut-bg: #ffffff; --gamut-in: #22c55e; --gamut-peer: #eab308; --gamut-lc: 60; --gamut-sep: 0.16; background: var(--gamut-out)',
  'theme-solve': '--gamut-fg: rgb(235 88 68); --gamut-bg: rgb(142 54 58); --gamut-lc: 75; color: var(--gamut-fg-out); background: var(--gamut-bg-out)',
  'paint-unmix': '--gamut-in: rgb(126 62 128); background: var(--gamut-out)',
  'lut-filmic': '--gamut-lut-r: 0.75; --gamut-lut-g: 0.4; --gamut-lut-b: 0.2',
  'lut-cine': '--gamut-lut-r: 0.75; --gamut-lut-g: 0.4; --gamut-lut-b: 0.2',
  'lut-kodak': '--gamut-lut-r: 0.75; --gamut-lut-g: 0.4; --gamut-lut-b: 0.2',
  'pipe-v2': '--gamut-in: color(display-p3 1 0.2 0.1); --gamut-op-1: var(--gamut-op-cvd-deutan); --gamut-op-2: var(--gamut-op-fit-srgb); background: var(--gamut-pipe-out)',
  'target-fit': '--gamut-in: oklch(0.75 0.35 145); --gamut-target: srgb; background: var(--gamut-out)',
  'hdr-tone': '--gamut-in: color(srgb-linear 2.5 0.8 0.2); --gamut-headroom: 1; background: var(--gamut-out)',
  zcam: '--gamut-in: #3b82f6; --gamut-zcam-dj: 5; background: var(--gamut-out)',
  surround: '--gamut-in: #3b82f6; --gamut-to-surround: dark; background: var(--gamut-out)',
  'dark-adapt': '--gamut-in: #3b82f6; background: var(--gamut-out)',
  'hk-match': '--gamut-in: #ef4444; --gamut-hk-ref: #94a3b8; background: var(--gamut-out)',
  'cam16-vc': '--gamut-in: #3b82f6; --gamut-to-surround: dim; background: var(--gamut-out)',
  'hct-vc': '--gamut-hct-h: 260; --gamut-hct-c: 55; --gamut-hct-t: 45; background: var(--gamut-out)',
  'soft-proof': '--gamut-in: #ff2040; --gamut-gcr: 0.5; --gamut-tac: 3; background: var(--gamut-out)',
  check: '--gamut-in: color(display-p3 1 0 0); --gamut-target: srgb; background: var(--gamut-in-gamut)',
  'chroma-boost': '--gamut-in: oklch(0.6 0.14 145); --gamut-boost: 1.35; background: var(--gamut-out)',
  system: '--gamut-brand: #3b82f6; background: var(--gamut-sys-primary); color: var(--gamut-sys-on-primary)',
  'palette-solve': '--gamut-bg: #ffffff; --gamut-c1: #3b82f6; --gamut-c2: #ef4444; background: var(--gamut-out-1)',
  'spectral-31': '--gamut-in: #c86432; background: var(--gamut-out)',
};
const missingCase = Object.keys(PARTS).filter((p) => !CASES[p]);
if (missingCase.length) say(false, `order: no case for ${missingCase.join(', ')}`);
const lutEl = (name, st) => `<div class="gamut-lut-${name}" style="${st};display:block;background:var(--gamut-out)"></div>`;
const element = (p) => p === 'bt2390-pq' ? `<div class="gamut-bt2390-pq" style="${CASES[p]};opacity:var(--gamut-pq-out)"></div>`
  : p === 'color-equal' ? `<div class="gamut-color-equal" style="${CASES[p]}"><i style="display:block;opacity:calc(0.2 + 0.8 * var(--gamut-equal))"></i></div>`
  : p === 'extract-24' ? `<div class="gamut-extract-24" style="${CASES[p]}"><i style="display:block;background:rgb(var(--gamut-r) var(--gamut-g) var(--gamut-b))"></i></div>`
  : p === 'delta-e' ? `<div class="gamut-delta-e" style="${CASES[p]}"><i style="display:block;opacity:calc(0.2 + var(--gamut-de2000) / 200)"></i></div>`
  : p === 'contrast-score' ? `<div class="gamut-contrast-score" style="${CASES[p]}"><i style="display:block;opacity:calc(0.2 + var(--gamut-wcag) / 30)"></i></div>`
  : p === 'color-extract' ? `<div class="gamut-color-extract" style="${CASES[p]}"><i class="gamut-color-extract-read gamut-extract-lch" style="display:block;background:lch(from red var(--gamut-lch-l) c h)"></i></div>`
  : p === 'lut-filmic' ? lutEl('filmic', CASES[p])
  : p === 'lut-cine' ? lutEl('cine', CASES[p])
  : p === 'lut-kodak' ? lutEl('kodak', CASES[p])
  : p === 'pipe' ? `<i class="gamut-pipe gamut-s1-fit-srgb gamut-s2-readable-text" style="display:block;${CASES[p]}"></i>`
  : `<i class="gamut-${p}" style="display:block;${CASES[p]}"></i>`;
const settle = (p) => p.evaluate(async () => {
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
});
const body = [...['srgb', 'display-p3', 'rec2020'].map((t) =>
  `<div style="--gamut-target: ${t}">${element('fit-screen')}</div>`), ...Object.keys(PARTS).map(element)].join('');
const read = () => [...document.querySelectorAll('body *:not(svg,svg *)')].map((e) => { const s = getComputedStyle(e); return `${s.backgroundColor} ${s.backgroundImage} ${s.color} ${s.opacity}`; });
if (!want || want === 'order') {
  const list = Object.keys(PARTS).map((p) => files[p]);
  const sets = { 'every part in order': list, 'every part reversed': [...list].reverse(), 'every part twice': [...list, ...list],
    'every part, then the whole': [...list, whole], 'the whole, then every part': [whole, ...list] };
  const orderRuns = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
    const { browser, page } = await open(e), name = e[0] ?? e.name, out = [];
    const at = async (sheets) => { await page.setContent(`${sheets.map((s) => `<style>${s}</style>`).join('')}${body}`); await settle(page); return page.evaluate(read); };
    try {
      const ref = await at([whole]);
      for (const [label, sheets] of Object.entries(sets)) { const got = await at(sheets), diff = got.map((v, i) => [i, v]).filter(([i, v]) => v !== ref[i]);
        out.push([!diff.length, `${name} ${label}: ${got.length - diff.length} of ${got.length} elements as the whole sheet paints them${diff.length ? ` (element ${diff[0][0]}: ${diff[0][1]} for ${ref[diff[0][0]]})` : ''}`]); }
    } finally { await browser.close(); }
    return out;
  });
  for (const out of orderRuns) for (const [ok, msg] of out) say(ok, msg);
}

// 5. bundles
if (want === 'bundles') {
  const sheets = Object.fromEntries(Object.entries(BUNDLES).map(([k, b]) => [k, readFileSync(path.join(here, '..', b.file), 'utf8')]));
  const all = new Set(leaves(whole)), keys = Object.keys(BUNDLES), named = {};
  for (const [k, css] of Object.entries(sheets)) {
    const mine = leaves(css), own = new Set(mine), list = BUNDLES[k].parts;
    const foreign = mine.filter((l) => !all.has(l)), missing = list.flatMap((p) => leaves(files[p]).filter((l) => !own.has(l)).map((l) => `${p}: ${l.slice(0, 100)}`));
    const body = postcss.parse(css), regs = new Set([...css.matchAll(/@property (--[\w-]+)/g)].map((m) => m[1])), wholeRegs = new Set([...whole.matchAll(/@property (--[\w-]+)/g)].map((m) => m[1]));
    body.walkAtRules((n) => { if (n.name === 'property' || n.name === 'function') n.remove(); });
    const used = [...new Set([...body.toString().matchAll(/(--gamut[\w-]*)(?=\s*[:,)])/g)].map((m) => m[1]))].filter((n) => wholeRegs.has(n) && !regs.has(n));
    const defined = new Set([...css.matchAll(/@function (--[\w-]+)/g)].map((m) => m[1])), called = [...new Set([...css.matchAll(/(--gamut[\w-]*)\(/g)].map((m) => m[1]))].filter((f) => !defined.has(f) && whole.includes(`@function ${f}(`));
    const twice = mine.filter((l, i) => l.startsWith(' | @property') && mine.indexOf(l) !== i), fonts = (css.match(/@font-face\b/g) ?? []).length;
    say(!foreign.length && !missing.length && !used.length && !called.length && !twice.length && !(k === 'core' && fonts),
      `${BUNDLES[k].file}: ${mine.length} pieces, all the whole's own text, with every piece of its ${list.length} parts' files; ${regs.size} registrations, ${fonts} fonts${
        foreign.length ? `; not in the whole: ${foreign[0].slice(0, 120)}` : ''}${missing.length ? `; missing ${missing.length}: ${missing[0]}` : ''}${used.length ? `; reads unregistered ${used.slice(0, 5).join(' ')}` : ''}${
        called.length ? `; calls undefined ${called.slice(0, 5).join(' ')}` : ''}${twice.length ? '; a registration twice' : ''}${k === 'core' && fonts ? '; the core holds a font' : ''}`);
    // every rule a sheet names by a name of its own: a registration, a function, a keyframes rule, a font face
    named[k] = new Map(); postcss.parse(css).walkAtRules((n) => { if (['property', 'function', 'keyframes', 'font-face'].includes(n.name)) { const id = n.name === 'font-face' ? `@font-face ${n.nodes.find((d) => d.prop === 'font-family')?.value}` : `@${n.name} ${n.params.split('(')[0].trim()}`;
      const at = []; for (let p = n.parent; p && p.type !== 'root'; p = p.parent) at.unshift(`@${p.name} ${p.params}`); (named[k].get(id) ?? named[k].set(id, new Set()).get(id)).add(`${at.join(' / ')} | ${n.toString()}`); } });
  }
  // 0 collisions: a name in two sheets is written the same way in both
  let shared = 0; const clash = [];
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) for (const [id, texts] of named[keys[i]]) { const other = named[keys[j]].get(id); if (!other) continue; shared++;
    if ([...texts].sort().join('\n') !== [...other].sort().join('\n')) clash.push(`${id} in ${BUNDLES[keys[i]].file} and ${BUNDLES[keys[j]].file}`); }
  say(!clash.length, `the ${keys.length} sheets: ${shared} names two of them hold (registrations, functions, keyframes, fonts), each the same rule in both${clash.length ? `; ${clash.length} differ: ${clash.slice(0, 4).join('; ')}` : ''}`);
  const placed = keys.flatMap((k) => BUNDLES[k].parts);
  say(placed.length === Object.keys(PARTS).length && new Set(placed).size === placed.length, `${placed.length} parts, each in one of the ${keys.length} sheets; ${ALL} holds all ${Object.keys(PARTS).length}`);
  // in the engines: a page of the parts the loaded sheets hold, against the whole sheet
  const matrix = ['srgb', 'display-p3', 'rec2020'].map((g) => `<div style="--gamut-target: ${g}">${element('fit-screen')}</div>`).join('');
  // Each group has its own parent so :nth-child() sees the same siblings when
  // another bundle is removed. Compare to a single fully linked reference page.
  const pageOf = groups => groups.map(group=>'<section data-bundle="'+group+'">'+
    (group==='core'?matrix:'')+BUNDLES[group].parts.map(element).join('')+'</section>').join('');
  const capture = () => Object.fromEntries([...document.querySelectorAll('[data-bundle]')].map(group=>
    [group.dataset.bundle,[...group.querySelectorAll('*:not(svg,svg *)')].map(el=>{
      const c=getComputedStyle(el);
      const filter=c.filter.replace(/url\(["']?[^#)]*#([^"')]+)["']?\)/g,'url(#$1)');
      return [el.className||el.localName,c.backgroundColor,c.backgroundImage,c.color,c.opacity,filter].join(' ');
    })]));
  const sets = [], withAll = [];
  // Cover every individual bundle, every pairwise combination in forward and reverse order, and all bundles together
  // (plus loading each bundle and all bundles before/after dist/all.css).
  for (const k of keys) {
    sets.push([k, [k], [k]]);
    withAll.push([`${k} then all`, [k], true], [`all then ${k}`, [k], false]);
  }
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) {
    const pair = [keys[i], keys[j]];
    sets.push([pair.join('+'), pair, pair], [`${pair.join('+')} reversed`, [...pair].reverse(), pair]);
  }
  sets.push([keys.join('+'), keys, keys], [`${keys.join('+')} reversed`, [...keys].reverse(), keys]);
  withAll.push([`${keys.join('+')} then all`, keys, true], [`all then ${keys.join('+')}`, [...keys].reverse(), false]);
  const bundleUrl = k => pathToFileURL(path.join(here,'..',k?BUNDLES[k].file:ALL)).href;
  const directory = mkdtempSync(path.join(tmpdir(),'gamutant-bundles-'));
  const pageFile = (name, linked, groups) => {
    const file = path.join(directory,name+'.html');
    const links = linked.map(k=>'<link rel="stylesheet" href="'+bundleUrl(k)+'">');
    writeFileSync(file,'<!doctype html><meta charset="utf-8">'+links.join('')+pageOf(groups));
    return pathToFileURL(file).href;
  };
  const reference = pageFile('reference',[null],keys);
  const pages = (process.argv.includes('--with-all') ? [] : sets).map(([label,linked,groups],i)=>[label,pageFile('load-'+i,linked,groups),groups]);
  try {
    const results = await runEngines(pick(['Chrome','WebKit','Firefox']),async engine=>{
      const {browser,page}=await open(engine), name=engine[0]??engine.name;
      const at=async url=>{
        await page.goto(url);
        const loaded=await page.locator('link[rel=stylesheet]').evaluateAll(nodes=>nodes.length>0 && nodes.every(link=>link.sheet));
        if(!loaded) throw new Error('Unloaded bundle at '+url);
        await settle(page);
        return page.evaluate(capture);
      };
      try {
        const expected=await at(reference), off=[];
        const lutRef=await page.locator('.gamut-lut-filmic').evaluate(el=>getComputedStyle(el).backgroundColor);
        if(!lutRef || lutRef==='rgba(0, 0, 0, 0)' || lutRef==='transparent') throw new Error('Whole-sheet reference lut-filmic: '+lutRef);
        let count=Object.values(expected).reduce((n,values)=>n+values.length,0);
        const compare=(actual,groups)=>{
          const differences=[];
          for(const group of groups){
            const got=actual[group], wanted=expected[group];
            if(got.length!==wanted.length) differences.push(group+' element count '+got.length+' for '+wanted.length);
            got.forEach((v,i)=>{if(v!==wanted[i]) differences.push(v+' for '+wanted[i]);});
          }
          return differences;
        };
        const report=(label,actual,groups)=>{
          count+=groups.reduce((n,g)=>n+actual[g].length,0);
          const differences=compare(actual,groups);
          if(differences.length) off.push(label+': '+differences.slice(0,3).join(', '));
        };
        // The complete sheet stays linked while each possible subset of companions is
        // inserted before or after it. Removing the previous links also tests live recomposition.
        for(const [label,extra,before] of withAll){
          await page.evaluate(async ({urls,before})=>{
            const whole=document.querySelector('link[rel=stylesheet]:not([data-extra])');
            const old=[...document.querySelectorAll('link[data-extra]')], fragment=document.createDocumentFragment();
            const loaded=urls.map(url=>new Promise((resolve,reject)=>{
              const link=document.createElement('link');
              link.rel='stylesheet'; link.href=url; link.dataset.extra='';
              link.onload=resolve; link.onerror=()=>reject(new Error('Unloaded stylesheet '+url));
              fragment.append(link);
            }));
            if(before) whole.before(fragment); else whole.after(fragment);
            await Promise.all(loaded);
            old.forEach(link=>link.remove());
            await document.fonts.ready;
          },{urls:extra.map(bundleUrl),before});
          let actual=await page.evaluate(capture);
          if(compare(actual,keys).length){await settle(page); actual=await page.evaluate(capture);}
          report(label,actual,keys);
        }
        for(const [label,url,groups] of pages) report(label,await at(url),groups);
        const configurations=1+withAll.length+pages.length;
        say(!off.length,name+': '+(configurations-off.length)+' of '+configurations+' ways of loading the sheets paint as the whole sheet does ('+count+' elements read)'+(off.length?'\n  '+off.join('\n  '):''));
        return {engine:name};
      } finally {await browser.close();}
    });
    for(const result of results) if(result.failure) say(false,result.failure);
  } finally {rmSync(directory,{recursive:true,force:true});}
}

// 2b. pure 3-engine parts & fontless invariant: zero public @function --gamut-*() in class part files (split to gamutant-fn.css), and zero @font-face.
if (!want || want === 'order' || want === 'classes') {
  const withPubFn = Object.entries(files).filter(([, t]) => /@function\s+--gamut-[^-]/.test(t)).map(([p]) => p);
  const withFont = Object.entries(files).filter(([, t]) => /@font-face\b/.test(t)).map(([p]) => p);
  say(!withPubFn.length && !withFont.length, `pure 3-engine & fontless parts: 0 public @function in part files (split to gamutant-fn.css) and 0 @font-face${withPubFn.length ? ` (pub fn: ${withPubFn.join(', ')})` : ''}${withFont.length ? ` (fonts: ${withFont.join(', ')})` : ''}`);
}

console.log(fails ? `FAIL: ${fails}` : 'PASS'); process.exit(fails ? 1 : 0);
