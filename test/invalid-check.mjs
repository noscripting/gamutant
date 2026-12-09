
// one case an input, under a parent whose --gamut-out and --gamut-text are teal. Each gives the parent's output, a
// transparent one, or exactly what the same part gives with that input's default in its place (a number its table's
// default, a background or seed black, a tone 0), the computed values compared as strings. And each input set to a
// CSS-wide keyword (initial, unset, inherit with nothing to inherit, revert, revert-layer) gives what the same element
// gives with that declaration left out, each first in a list of its own (a part may read its position).
// Usage: node test/invalid-check.mjs   (SHEET= for another sheet, ENGINES= to pick)
import { readFileSync } from 'node:fs';
import { pick, open, runEngines } from './engines.mjs';
import { REGISTRY } from '../src/registry.mjs';
import { withFunctions } from './ref/classes.mjs';
const css = withFunctions(readFileSync(process.env.SHEET ?? new URL('../dist/all.css', import.meta.url), 'utf8'));
const P = 'parent', T = 'transparent';
// [part, its inputs with one unreadable, what it gives: P, T, or the inputs whose output it is]
const CASES = [
  ['fit-screen', '--gamut-in: foo', P],
  ['screen-edge', '--gamut-in: foo', P],
  ['screen-edge', '--gamut-in: red; --gamut-rel: foo', '--gamut-in: red; --gamut-rel: 1'],
  ['palette-step', '--gamut-in: foo; --gamut-tone: 40', '--gamut-in: black; --gamut-tone: 40'],
  ['palette-step', '--gamut-in: red; --gamut-tone: foo', '--gamut-in: red; --gamut-tone: 0'],
  ['color-mix', '--gamut-1: foo; --gamut-2: blue', P],
  ['color-mix', '--gamut-1: red; --gamut-2: blue; --gamut-pct-1: foo', P],
  ['color-layers', '--gamut-1: foo; --gamut-2: blue', T],
  // an unreadable layer under a readable one counts as transparent: the stack is the readable one's (a review, 2026-10-30)
  ['color-layers', '--gamut-1: red; --gamut-2: foo', '--gamut-1: red; --gamut-2: transparent'],
  // in the middle, it ends the stack there: the layers below it go too (a review, 2026-10-30)
  ['color-layers', '--gamut-1: rgb(255 0 0 / 0.5); --gamut-2: foo; --gamut-3: green', '--gamut-1: rgb(255 0 0 / 0.5)'],
  ['color-interpolate', '--gamut-stops: 2; --gamut-1: foo; --gamut-2: blue; --gamut-at-1: 0; --gamut-at-2: 1; --gamut-t: 0.5', T],
  ['color-interpolate', '--gamut-stops: 2; --gamut-1: red; --gamut-2: blue; --gamut-at-1: 0; --gamut-at-2: 1; --gamut-t: foo', T],
  ['color-interpolate', '--gamut-space: foo; --gamut-stops: 2; --gamut-1: red; --gamut-2: blue; --gamut-at-1: 0; --gamut-at-2: 1; --gamut-t: 0.5', P],
  ['color-interpolate', '--gamut-stops: 2; --gamut-1: red; --gamut-2: blue; --gamut-at-1: 0; --gamut-at-2: foo; --gamut-t: 0.5', T],
  ['alpha', '--gamut-in: foo; --gamut-alpha-value: 0.5', P],
  ['alpha', '--gamut-in: red; --gamut-alpha-value: foo', P],
  ['light-dark', '--gamut-light: foo; --gamut-dark: blue', T],
  ['okhsl', '--gamut-okhsl-h: foo; --gamut-okhsl-s: 0.5; --gamut-okhsl-l: 0.5', '--gamut-okhsl-h: 0; --gamut-okhsl-s: 0.5; --gamut-okhsl-l: 0.5'],
  ['okhsl-from', '--gamut-in: foo', P],
  ['okhsv', '--gamut-okhsv-h: 30; --gamut-okhsv-s: foo; --gamut-okhsv-v: 0.5', '--gamut-okhsv-h: 30; --gamut-okhsv-s: 0; --gamut-okhsv-v: 0.5'],
  ['device-cmyk', '--gamut-cmyk-c: foo; --gamut-cmyk-m: 0.2; --gamut-cmyk-y: 0.2; --gamut-cmyk-k: 0.2', P],
  ...['pq', 'hlg', 'linear'].map((s) => [`rec2100-${s}`, '--gamut-rec2100-r: foo; --gamut-rec2100-g: 0.4; --gamut-rec2100-b: 0.3', T]),
  ['jzazbz', '--gamut-jzazbz-jz: foo; --gamut-jzazbz-az: 0.01; --gamut-jzazbz-bz: 0', '--gamut-jzazbz-jz: 0; --gamut-jzazbz-az: 0.01; --gamut-jzazbz-bz: 0'],
  ['jzczhz', '--gamut-jzczhz-jz: 0.1; --gamut-jzczhz-cz: foo; --gamut-jzczhz-hz: 30', '--gamut-jzczhz-jz: 0.1; --gamut-jzczhz-cz: 0; --gamut-jzczhz-hz: 30'],
  ['ictcp', '--gamut-ictcp-i: foo; --gamut-ictcp-ct: 0.05; --gamut-ictcp-cp: 0', '--gamut-ictcp-i: 0; --gamut-ictcp-ct: 0.05; --gamut-ictcp-cp: 0'],
  ['hdr-color', '--gamut-1: foo; --gamut-2: blue; --gamut-headroom: 1', P],
  ['hdr-color', '--gamut-1: red; --gamut-2: blue; --gamut-headroom: foo', '--gamut-1: red; --gamut-2: blue; --gamut-headroom: 0'],
  // a color's own headroom: the first color, not the input's default
  ['hdr-color', '--gamut-1: red; --gamut-2: white; --gamut-h1: foo; --gamut-h2: 1; --gamut-headroom: 1', '--gamut-1: red; --gamut-2: white; --gamut-h1: 0; --gamut-h2: 1; --gamut-headroom: 0'],
  ['hdr-color', '--gamut-1: red; --gamut-2: white; --gamut-h1: 0; --gamut-h2: foo; --gamut-headroom: 0.5', '--gamut-1: red; --gamut-2: white; --gamut-h1: 0; --gamut-h2: 1; --gamut-headroom: 0'],
  ['readable-text', '--gamut-bg: foo', '--gamut-bg: black'],
  ['contrast-color', '--gamut-bg: foo; --gamut-try-1: red', '--gamut-bg: black; --gamut-try-1: red'],
  // Remaining 17 color/text/number-output parts so all color-value parts have explicit FL5 coverage:
  ['apca-text', '--gamut-bg: foo; --gamut-fg: #94a3b8', P],
  ['wcag-cvd', '--gamut-bg: foo; --gamut-fg: #f43f5e', '--gamut-bg: black; --gamut-fg: #f43f5e'],
  ['brand-repair', '--gamut-in: foo; --gamut-bg: #0f172a', P],
  ['paint-unmix', '--gamut-in: foo; --gamut-1: #002185; --gamut-2: #fcd300', '--gamut-in: white; --gamut-1: #002185; --gamut-2: #fcd300'],
  ['minde-3d', '--gamut-in: foo', P],
  ['minde-3d', '--gamut-in: oklch(0.7 0.35 150); --gamut-wl: foo', P],
  ['cam16-fit', '--gamut-in: foo', P],
  ['lut-filmic', '--gamut-in: foo', P],
  ['lut-cine', '--gamut-in: foo', P],
  ['lut-kodak', '--gamut-in: foo', P],
  ['icc-cmyk', '--gamut-cmyk-c: foo; --gamut-cmyk-m: 0.2; --gamut-cmyk-y: 0.2; --gamut-cmyk-k: 0.2', '--gamut-cmyk-c: 0; --gamut-cmyk-m: 0.2; --gamut-cmyk-y: 0.2; --gamut-cmyk-k: 0.2'],
  ['cvd-sim', '--gamut-in: foo; --gamut-cvd: var(--gamut-deutan)', P],
  ['daltonize', '--gamut-in: foo', P],
  ['crisp', '--gamut-in: foo', P],
  ['adapt', '--gamut-in: foo; --gamut-from: var(--gamut-d65); --gamut-to: var(--gamut-d50)', P],
  ['hct', '--gamut-hct-h: foo; --gamut-hct-c: 60; --gamut-hct-t: 50', '--gamut-hct-h: 0; --gamut-hct-c: 0; --gamut-hct-t: 50'],
  ['theme-solve', '--gamut-fg: foo; --gamut-bg: #0f172a', P],
  ['bt2390-pq', '--gamut-pq-signal: foo', P],
  ['hdr-tone', '--gamut-in: foo', P],
  ['zcam', '--gamut-in: foo', P],
  ['dark-adapt', '--gamut-in: foo', P],
  ['hk-match', '--gamut-in: foo', P],
  ['cam16-vc', '--gamut-in: foo', P],
  ['soft-proof', '--gamut-in: foo', '--gamut-in: black'],
  ['spectral-31', '--gamut-in: foo', '--gamut-in: black'],
];
// Extra CSS-wide-keyword-only parts (disjoint / child-readback / asymptotic-0 outputs) so 100% of REGISTRY is covered for FL5 keywords.
const KW_EXTRA = [
  ['kelvin', '--gamut-temp: foo', '--gamut-out'],
  ['fit-gradient', '--gamut-gradient-from: foo; --gamut-gradient-to: blue', '--gamut-gradient-stops'],
  ['ciede2000-fit', '--gamut-c2k-l: foo; --gamut-c2k-c: 90; --gamut-c2k-h: 145', '--gamut-out'],
  ['contrast-score', '--gamut-fg: foo; --gamut-bg: #f8fafc', 'child:--gamut-wcag'],
  ['delta-e', '--gamut-de-a: foo; --gamut-de-b: #2563eb', 'child:--gamut-de2000'],
  ['color-extract', '--gamut-in: foo', 'child:--gamut-oklch-l'],
  ['color-equal', '--gamut-equal-a: foo; --gamut-equal-b: blue', 'child:--gamut-equal'],
  ['pipe', '--gamut-in: foo', '--gamut-out'],
  ['hct-vc', '--gamut-hct-h: foo; --gamut-hct-c: 60; --gamut-hct-t: 50', '--gamut-out'],
  ['check', '--gamut-in: foo', '--gamut-in-gamut'],
  ['system', '--gamut-brand: foo', '--gamut-sys-primary'],
  ['ramp', '--gamut-seed: foo', '--gamut-500'],
  ['palette-solve', '--gamut-c1: foo; --gamut-bg: #ffffff', '--gamut-out-1'],
];
const covered = new Set([...CASES.map(([p]) => p), ...KW_EXTRA.map(([p]) => p)]);
const missingReg = REGISTRY.map((r) => r.part).filter((p) => !covered.has(p));
if (missingReg.length) { console.error(`FAIL invalid-check.mjs missing registry parts: ${missingReg.join(', ')}`); process.exit(1); }
// each case with three unreadable values: a word, a length and a broken hex, which must give the same
const VALUES = ['foo', '10px', '#zzz'];
const ALL = CASES.flatMap(([p, bad, want]) => VALUES.map((x) => [p, bad.replace(/\bfoo\b/, x), want, x]));
const out = (part) => (/readable-text|contrast-color|apca-text|wcag-cvd/.test(part) ? '--gamut-text'
  : part === 'theme-solve' ? '--gamut-fg-out'
  : part === 'bt2390-pq' ? '--gamut-pq-out'
  : '--gamut-out');
const KW = ['initial', 'unset', 'inherit', 'revert', 'revert-layer'];
const KEYED = [
  ...CASES.map(([p, bad]) => [p, bad, out(p)]),
  ...KW_EXTRA,
].flatMap(([p, bad, prop]) => KW.map((k) => [p, bad.replace(/\bfoo\b/, k), bad.split('; ').filter((d) => !/\bfoo\b/.test(d)).join('; '), prop]));
// Chrome @function FL5 checks: unreadable arguments yield either IACVT (parent's inherited color) or the exact same fallback as default input.
const FN_CASES = [
  ['--gamut-fit-screen(foo)', 'parent'],
  ['--gamut-color-mix(oklch, foo, none, blue, none)', 'parent'],
  ['--gamut-brand-repair(foo)', 'parent'],
  ['--gamut-cvd-sim(foo, deutan)', 'parent'],
  ['--gamut-readable-text(foo)', '--gamut-readable-text(black)'],
  ['--gamut-palette-step(foo, 1, none, 40)', '--gamut-palette-step(black, 1, none, 40)'],
  ['--gamut-hct(foo, 60, 50)', '--gamut-hct(0, 0, 50)'],
  ['--gamut-minde-3d(foo)', 'parent'],
  ['--gamut-ciede2000-fit(foo)', 'parent'],
  ['--gamut-cam16-fit(foo)', 'parent'],
  ['--gamut-lut-filmic(foo)', 'parent'],
];
// All-58-parts currentColor non-crash & valid-resolution sweep (guards against Chrome currentColor renderer crashes).
const CC_COLOR_IN = new Set([
  '--gamut-in', '--gamut-bg', '--gamut-fg', '--gamut-1', '--gamut-light',
  '--gamut-de-a', '--gamut-equal-a', '--gamut-gradient-from', '--gamut-brand',
  '--gamut-seed', '--gamut-c1',
]);
const PART_META = new Map();
for (const [p, bad] of CASES) {
  if (!PART_META.has(p)) PART_META.set(p, { bad, prop: out(p) });
}
for (const [p, bad, prop] of KW_EXTRA) {
  if (!PART_META.has(p)) PART_META.set(p, { bad, prop });
}
const CC_CASES = REGISTRY.map(({ part }) => {
  const { bad, prop } = PART_META.get(part);
  const firstProp = bad.split(';')[0].split(':')[0].trim();
  const baseStyle = CC_COLOR_IN.has(firstProp)
    ? `${bad.replace(/\bfoo\b/, 'currentColor')}; --gamut-in: currentColor`
    : '--gamut-in: currentColor';
  // Force full color resolution through a real painted property on color-output parts (catches Chrome currentColor resolver crashes).
  const isColorOut = !prop.startsWith('child:') && prop !== '--gamut-pq-out' && prop !== '--gamut-in-gamut' && prop !== '--gamut-gradient-stops';
  const style = isColorOut ? `${baseStyle}; background-color: var(${prop})` : baseStyle;
  return [part, style, prop, isColorOut];
});

const liKid = (p) => (p === 'color-extract' ? '<b class="gamut-color-extract-read gamut-extract-oklch"></b>' : '<b></b>');
const html = `<div style="color: teal; --gamut-out: teal; --gamut-text: teal; --gamut-fg-out: teal; --gamut-pq-out: 99"><b></b>${
  ALL.map(([p, bad, want]) => `<i class="gamut-${p}" style="${bad}"></i><i class="gamut-${p}" style="${want === P || want === T ? bad : want}"></i>`).join('')
}${KEYED.map(([p, a, b]) => `<ul><li class="gamut-${p}" style="${a}">${liKid(p)}</li></ul><ul><li class="gamut-${p}" style="${b}">${liKid(p)}</li></ul>`).join('')
}${FN_CASES.map(([expr, ref]) => `<span style="color: ${expr}"></span><span style="color: ${ref === 'parent' ? 'inherit' : ref}"></span>`).join('')}</div>`
  + `<section id="cc-sweep" style="color: #2563eb; --gamut-out: #0f766e; --gamut-text: #0f766e; --gamut-fg-out: #0f766e; --gamut-pq-out: 99">${
    CC_CASES.map(([p, st]) => `<em class="gamut-${p}" style="${st}">${liKid(p)}</em>`).join('')
  }</section>`;

const allProps = ALL.map(([p]) => out(p));
const keyProps = KEYED.map(([, , , prop]) => prop);
const ccProps = CC_CASES.map(([, , prop, isColorOut]) => [prop, isColorOut]);

const results = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const { browser, page } = await open(e);
  try {
    await page.setContent(`<style>${css}</style>${html}`);
    const v = await page.evaluate(([props, kprops, cprops]) => {
      const els = [...document.querySelectorAll('i')], b = getComputedStyle(document.querySelector('b'));
      const readK = (el, prop) => {
        if (prop.startsWith('child:')) return getComputedStyle(el.firstElementChild).getPropertyValue(prop.slice(6)).trim();
        return getComputedStyle(el).getPropertyValue(prop).trim();
      };
      const parentMap = {
        '--gamut-out': b.getPropertyValue('--gamut-out').trim(),
        '--gamut-text': b.getPropertyValue('--gamut-text').trim(),
        '--gamut-fg-out': b.getPropertyValue('--gamut-fg-out').trim(),
        '--gamut-pq-out': b.getPropertyValue('--gamut-pq-out').trim(),
      };
      const spans = [...document.querySelectorAll('span')].map((s) => getComputedStyle(s).color);
      const cc = [...document.querySelectorAll('#cc-sweep > em')].map((x, i) => [
        readK(x, cprops[i][0]),
        cprops[i][1] ? getComputedStyle(x).backgroundColor : 'n/a',
      ]);
      return {
        parentMap,
        got: els.map((x, i) => getComputedStyle(x).getPropertyValue(props[i >> 1]).trim()),
        keyed: [...document.querySelectorAll('li')].map((x, i) => readK(x, kprops[i >> 1])),
        fns: spans,
        cc,
        hasFn: CSS.supports('color: if(style(--a: b): red)'),
      };
    }, [allProps, keyProps, ccProps]);
    return { name: e[0], v };
  } finally {
    await browser.close();
  }
});

let fail = 0;
for (const { name, v } of results) {
  const bad = ALL.flatMap(([p, s, want, x], k) => { const got = v.got[2 * k], ref = v.got[2 * k + 1];
    const clear = (val) => /^(transparent|rgba\(0, 0, 0, 0\))$|\/ 0\)$/.test(val);
    const parent = v.parentMap[out(p)];
    // the default's own output must be one the part computed: neither the parent's nor transparent
    const ok = want === P ? got === parent : want === T ? clear(got) : got === ref && ref !== parent && !clear(ref);
    return ok ? [] : [`.gamut-${p} {${s.split('; ').find((d) => d.includes(x))}}: ${got}, want ${want === P ? `the parent's ${parent}` : want === T ? 'transparent' : `${ref} (${want})`}`]; });
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'PASS'} ${name}: ${ALL.length - bad.length} of ${ALL.length} unreadable inputs (${CASES.length}, each as ${VALUES.join(', ')}) give what FL5 says${bad.length ? `\n  ${bad.join('\n  ')}` : ''}`);
  const kbad = KEYED.map(([p, a], k) => (v.keyed[2 * k] === v.keyed[2 * k + 1] ? null : `.gamut-${p} {${a}}: ${v.keyed[2 * k]}, left out ${v.keyed[2 * k + 1]}`)).filter(Boolean);
  if (kbad.length) fail++;
  console.log(`${kbad.length ? 'FAIL' : 'PASS'} ${name}: ${KEYED.length - kbad.length} of ${KEYED.length} inputs set to a CSS-wide keyword (${KW.join(', ')}, all ${covered.size}/${REGISTRY.length} parts) give what the input left out gives${kbad.length ? `\n  ${kbad.join('\n  ')}` : ''}`);
  const cbad = CC_CASES.map(([p, st, prop, isColorOut], k) => {
    const [val, bg] = v.cc[k];
    const okVal = Boolean(val) && !/\bNaN\b/i.test(val) && !/\bInfinity\b/i.test(val);
    const okBg = !isColorOut || (Boolean(bg) && !/\bNaN\b/i.test(bg) && !/\bInfinity\b/i.test(bg));
    return okVal && okBg ? null : `.gamut-${p} (${prop}, ${st}): val=${val || '(empty)'}, bg=${bg || '(empty)'}`;
  }).filter(Boolean);
  if (cbad.length) fail++;
  console.log(`${cbad.length ? 'FAIL' : 'PASS'} ${name}: ${CC_CASES.length - cbad.length} of ${CC_CASES.length} parts resolve currentColor cleanly without crash or NaN${cbad.length ? `\n  ${cbad.join('\n  ')}` : ''}`);
  if (v.hasFn) {
    const fbad = FN_CASES.map(([expr, ref], k) => (v.fns[2 * k] === v.fns[2 * k + 1] ? null : `${expr}: ${v.fns[2 * k]}, want ${v.fns[2 * k + 1]} (${ref})`)).filter(Boolean);
    if (fbad.length) fail++;
    console.log(`${fbad.length ? 'FAIL' : 'PASS'} ${name}: ${FN_CASES.length - fbad.length} of ${FN_CASES.length} @function FL5 unreadable-arg cases match${fbad.length ? `\n  ${fbad.join('\n  ')}` : ''}`);
  }
}
process.exit(fail ? 1 : 0);
