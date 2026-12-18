
// outputs, on one element, gives each part's outputs exactly as it gives them alone (the same inputs, the computed values
// compared as strings), two input sets a pair, under each target and method an ancestor can set; and a text part
// (.gamut-readable-text, .gamut-contrast-color) reading --gamut-out on the element that writes it gives the text color it
// gives on a child. Parts that write the same output overwrite each other there and aren't paired: one's --gamut-out,
// copied beside it (`--c: var(--gamut-out)`) and read by .gamut-alpha on a child (`--gamut-in: var(--c)`), gives what
// .gamut-alpha gives that color written out (README.md, Classes and functions). A part inside another of its kind takes
// the inputs it doesn't set from it (they inherit), and gives what it gives alone once those are set to `initial`.
// Usage: node test/share-check.mjs   (SHEET= for another sheet, ENGINES= to pick)
import { readFileSync } from 'node:fs';
import { pick, open, runEngines } from './engines.mjs';
import { BUNDLES, REGISTRY } from '../src/registry.mjs';
import { W, W_EXT, O, O_EXT, DISJOINT, all } from './ref/part-inputs.mjs';
const css = readFileSync(process.env.SHEET ?? new URL('../dist/all.css', import.meta.url), 'utf8');
const revCss = process.env.SHEET ? null : ['spectral', 'contrast', 'analysis', 'mix', 'spaces', 'core']
  .map((k) => readFileSync(new URL(`../${BUNDLES[k].file}`, import.meta.url), 'utf8')).join('\n');
const group = (n) => (W[n] || W_EXT[n] ? 'out' : O[n] ? O[n][1][0] : O_EXT[n] ? O_EXT[n][1][0] : DISJOINT[n][1][0]);
// Verify complete 58/58 registry coverage so new parts can never silently slip out of FL4 testing.
const missingReg = REGISTRY.map((r) => r.part).filter((p) => !all[p]);
if (missingReg.length) { console.error(`FAIL share-check.mjs missing registry parts: ${missingReg.join(', ')}`); process.exit(1); }

const propNames = (st) => new Set(st.split(';').map((d) => d.split(':')[0].trim()).filter((p) => p.startsWith('--')));
const shareInput = (a, b, k = 0) => {
  const pa = propNames(all[a][0][k]), pb = propNames(all[b][0][k]);
  return [...pa].filter((p) => pb.has(p));
};
// Properties that another part on the same element may optionally read even when not listed in its own primary case:
const OPT_SHARED_IN = new Set([
  '--gamut-in', '--gamut-bg', '--gamut-fg', '--gamut-target', '--gamut-ratio', '--gamut-lc',
  '--gamut-severity', '--gamut-headroom', '--gamut-space', '--gamut-method',
  '--gamut-1', '--gamut-2', '--gamut-3', '--gamut-4', '--gamut-5', '--gamut-6',
]);
const hasOptShared = (st) => [...propNames(st)].some((p) => OPT_SHARED_IN.has(p));

const BANK_O = [...Object.keys(W), ...Object.keys(W_EXT)];
const BANK_T = [...Object.keys(O), ...Object.keys(O_EXT), ...Object.keys(DISJOINT).filter((p) => p !== 'fit-gradient')];
const BANK_G = ['fit-gradient'];
const METRICS = ['contrast-score', 'delta-e', 'bt2390-pq', 'color-extract', 'color-equal', 'check'];
const baseNames = [...Object.keys(W), ...Object.keys(O)];

// Build complete Bank o x Bank t, Bank o x Bank g, Bank t x Bank g, Metric x Metric, and 3-way Bank o x t x g groups.
function buildMatrixSpecs() {
  const specs = []; // { parts: string[], k: number }
  const seen = new Set();
  const push = (parts, k = 0) => {
    const key = `${[...parts].sort().join('+')}|${k}`;
    if (seen.has(key)) return;
    seen.add(key);
    specs.push({ parts, k });
  };
  const compatPair = (a, b, k = 0) => {
    const sh = shareInput(a, b, k);
    return sh.length === 0 || (sh.length === 1 && sh[0] === '--gamut-in');
  };
  // 1. ALL Bank o (43) x Bank t (14) disjoint-output pairs
  for (const o of BANK_O) for (const t of BANK_T) {
    if (compatPair(o, t, 0)) push([o, t], 0);
  }
  // 2. ALL Bank o (43) x Bank g (fit-gradient) pairs
  for (const o of BANK_O) for (const g of BANK_G) {
    if (compatPair(o, g, 0)) push([o, g], 0);
  }
  // 3. ALL Bank t (14) x Bank g (fit-gradient) pairs
  for (const t of BANK_T) for (const g of BANK_G) {
    if (compatPair(t, g, 0)) push([t, g], 0);
  }
  // 4. ALL Metric x Metric disjoint-output pairs (all 15 pairs across the 6 metrics)
  for (let i = 0; i < METRICS.length; i++) {
    for (let j = i + 1; j < METRICS.length; j++) {
      if (compatPair(METRICS[i], METRICS[j], 0)) push([METRICS[i], METRICS[j]], 0);
      if (compatPair(METRICS[i], METRICS[j], 1)) push([METRICS[i], METRICS[j]], 1);
    }
  }
  // 5. 3-way Bank o x Bank t x Bank g triples on ONE element (covering every Bank o and every Bank t with fit-gradient)
  for (let i = 0; i < BANK_O.length; i++) {
    const o = BANK_O[i];
    const t = BANK_T.find((_, idx) => compatPair(o, BANK_T[(i + idx) % BANK_T.length], 0));
    if (t) {
      const pickT = BANK_T[(i + BANK_T.indexOf(t)) % BANK_T.length];
      if (compatPair(o, pickT, 0) && compatPair(o, 'fit-gradient', 0) && compatPair(pickT, 'fit-gradient', 0)) {
        push([o, pickT, 'fit-gradient'], 0);
      }
    }
  }
  for (let j = 0; j < BANK_T.length; j++) {
    const t = BANK_T[j];
    const o = BANK_O.find((cand) => compatPair(cand, t, 0) && compatPair(cand, 'fit-gradient', 0));
    if (o && compatPair(t, 'fit-gradient', 0)) push([o, t, 'fit-gradient'], 0);
  }
  return specs;
}

const MATRIX_SPECS = buildMatrixSpecs();

function buildPage(includeFullContexts) {
  let id = 0;
  let html = '';
  const pairs = [], chains = [], copies = [], nested = [];
  const aloneCache = new Map();
  const el = (cls, style, kids = '<i></i>') => {
    const i = id++, c = cls.split(' ');
    if (c.includes('fit-gradient') && style.includes('--gamut-gradient-ease')) c.push('gradient-ease');
    return [`<div id=e${i} class="${c.map((x) => `gamut-${x}`).join(' ')}" style="${style}">${kids}</div>`, i];
  };
  const getAlone = (ctx, part, ownStyle, combinedStyle, otherStyle, kid) => {
    const useStyle = hasOptShared(otherStyle) ? combinedStyle : ownStyle;
    const key = `${ctx}|${part}|${useStyle}|${kid}`;
    if (!aloneCache.has(key)) {
      const [h, i] = el(part, useStyle, kid);
      html += h;
      aloneCache.set(key, i);
    }
    return aloneCache.get(key);
  };
  const emitGroup = (ctx, parts, k) => {
    const styles = parts.map((p) => all[p][0][k]);
    // Harmonize shared --gamut-in if two parts both supply it
    const firstIn = styles.map((s) => s.match(/--gamut-in:[^;]+/)?.[0]).find(Boolean);
    const normStyles = styles.map((s) => (firstIn && s.includes('--gamut-in:') ? s.replace(/--gamut-in:[^;]+/, firstIn) : s));
    const combined = normStyles.join('; ');
    const kid = parts.includes('color-extract') ? '<i class="gamut-color-extract-read gamut-extract-oklch"></i>' : '<i></i>';
    const alone = {};
    for (let idx = 0; idx < parts.length; idx++) {
      const other = normStyles.filter((_, j) => j !== idx).join('; ');
      alone[parts[idx]] = getAlone(ctx, parts[idx], normStyles[idx], combined, other, kid);
    }
    const [h, both] = el(parts.join(' '), combined, kid);
    html += h;
    pairs.push({ ctx, parts, k, alone, both });
  };

  if (includeFullContexts) {
    const CTX = ['', ...['display-p3', 'rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => `--gamut-target: ${g}`)];
    for (const ctx of CTX) {
      html += `<section style="${ctx}">`;
      for (const [ai, a] of baseNames.entries()) for (const b of baseNames.slice(ai + 1)) {
        if (group(a) === group(b)) continue;
        for (let k = 0; k < 2; k++) emitGroup(ctx, [a, b], k);
      }
      if (ctx === '' || ctx === '--gamut-target: display-p3') {
        for (const { parts, k } of MATRIX_SPECS) emitGroup(ctx, parts, k);
        if (ctx === '') {
          for (const w of Object.keys(W_EXT)) {
            if (!W_EXT[w][0].includes('--gamut-bg:')) {
              const [h1, i1] = el(`${w} readable-text`, `${W_EXT[w][0]}; --gamut-bg: var(--gamut-out)`);
              const ic = id++; const [h2] = el(w, W_EXT[w][0], `<p id=e${ic} class="gamut-readable-text" style="--gamut-bg: var(--gamut-out)"></p>`);
              html += h1 + h2;
              chains.push({ ctx, w, t: 'readable-text', k: 0, same: i1, child: ic });
            }
            const ic = id++; const [h1, i1] = el(w, `${W_EXT[w][0]}; --c: var(--gamut-out)`, `<p id=e${ic} class="gamut-alpha" style="--gamut-in: var(--c); --gamut-alpha-value: 0.5"></p>`);
            const [h2, i2] = el('alpha', '--gamut-alpha-value: 0.5', ''); html += h1 + h2;
            copies.push({ ctx, w, k: 0, writer: i1, child: ic, written: i2 });
          }
        }
      }
      for (const w of Object.keys(W)) for (const t of ['readable-text', 'contrast-color']) for (let k = 0; k < 2; k++) {
        const tin = t === 'readable-text' ? '--gamut-bg: var(--gamut-out)' : '--gamut-bg: var(--gamut-out); --gamut-try-1: #1a1a2e; --gamut-try-2: #f5f5ff; --gamut-ratio: 4.5';
        const [h1, i1] = el(`${w} ${t}`, `${W[w][k]}; ${tin}`);
        const ic = id++; const [h2] = el(w, W[w][k], `<p id=e${ic} class="gamut-${t}" style="${tin}"></p>`); html += h1 + h2;
        chains.push({ ctx, w, t, k, same: i1, child: ic });
      }
      for (const w of Object.keys(W)) for (let k = 0; k < 2; k++) {
        const ic = id++; const [h1, i1] = el(w, `${W[w][k]}; --c: var(--gamut-out)`, `<p id=e${ic} class="gamut-alpha" style="--gamut-in: var(--c); --gamut-alpha-value: 0.5"></p>`);
        const [h2, i2] = el('alpha', '--gamut-alpha-value: 0.5', ''); html += h1 + h2;
        copies.push({ ctx, w, k, writer: i1, child: ic, written: i2 });
      }
      for (const w of ['color-layers', 'color-mix']) for (let k = 0; k < 2; k++) {
        const outer = w === 'color-layers' ? '--gamut-1: rgb(255 0 0 / 0.4); --gamut-2: gold; --gamut-3: navy' : '--gamut-count: 3; --gamut-1: red; --gamut-2: blue; --gamut-3: gold; --gamut-pct-1: 20';
        const names = (st) => st.split(';').map((d) => d.split(':')[0].trim());
        const unset = names(outer).filter((n) => !names(W[w][k]).includes(n)).map((n) => `${n}: initial`).join('; ');
        const ic = id++, ik = id++;
        const [h1] = el(w, outer, `<p id=e${ic} class="gamut-${w}${w === 'color-layers' ? ' gamut-blend-multiply' : ''}" style="${W[w][k]}"></p><p id=e${ik} class="gamut-${w}${w === 'color-layers' ? ' gamut-blend-multiply' : ''}" style="${W[w][k]}; ${unset}"></p>`);
        const [h2, i2] = el(`${w}${w === 'color-layers' ? ' blend-multiply' : ''}`, W[w][k], ''); html += h1 + h2;
        nested.push({ ctx, w, k, kept: ic, unset: ik, alone: i2 });
      }
      html += '</section>';
    }
  } else {
    html += '<section style="">';
    for (const { parts, k } of MATRIX_SPECS) emitGroup('', parts, k);
    html += '</section>';
  }
  return { html, pairs, chains, copies, nested };
}

const fwd = buildPage(true);
const rev = revCss ? buildPage(false) : null;

async function evalOrder(page, sheet, bundle) {
  await page.setContent(`<style>${sheet}</style>${bundle.html}`, { timeout: 300000 });
  return page.evaluate(({ pairs, chains, copies, nested, all }) => {
    const read = (i, prop) => {
      let n = document.getElementById(`e${i}`);
      if (prop.startsWith('child:')) { n = n.firstElementChild; prop = prop.slice(6); }
      return getComputedStyle(n).getPropertyValue(prop).trim();
    };
    const bad = [], seen = new Set(); let n = 0;
    for (const { ctx, parts, k, alone, both } of pairs) {
      for (const x of parts) for (const prop of all[x][1]) {
        n++;
        const v1 = read(alone[x], prop), v2 = read(both, prop);
        if (v1 !== v2) bad.push(`[${ctx}] ${parts.join(' + ')} #${k}: ${x}'s ${prop} ${v1 || '(empty)'} alone, ${v2 || '(empty)'} shared`);
        if (!v1 || /^(transparent|rgba\(0, 0, 0, 0\))$|\/ 0\)$/.test(v1)) seen.add(`${x} ${prop} #${k}: ${v1 || 'empty'} alone`);
      }
    }
    const badC = [];
    for (const { ctx, w, t, k, same, child } of chains) {
      const v1 = read(child, '--gamut-text'), v2 = read(same, '--gamut-text'), out = read(same, '--gamut-out');
      if (v1 !== v2) badC.push(`[${ctx}] ${w} -> ${t} #${k}: ${v1} on a child, ${v2} on the same element (out ${out})`);
    }
    for (const { ctx, w, k, writer, child, written } of copies) {
      const out = read(writer, '--gamut-out');
      document.getElementById(`e${written}`).style.setProperty('--gamut-in', out);
      const v1 = read(child, '--gamut-out'), v2 = read(written, '--gamut-out');
      if (v1 !== v2 || !v1) badC.push(`[${ctx}] ${w} #${k} copied to --c, then .gamut-alpha on a child: ${v1 || '(empty)'}, written out ${v2 || '(empty)'} (out ${out})`);
    }
    for (const { ctx, w, k, kept, unset, alone } of nested) {
      const v0 = read(alone, '--gamut-out'), v1 = read(kept, '--gamut-out'), v2 = read(unset, '--gamut-out');
      if (v2 !== v0) badC.push(`[${ctx}] ${w} #${k} inside another, its inputs unset with initial: ${v2}, alone ${v0}`);
      if (v1 === v0) badC.push(`[${ctx}] ${w} #${k} inside another took none of its inputs: ${v1}, as alone`);
    }
    return { n, bad, badC, seen: [...seen], chains: chains.length, copies: copies.length + nested.length };
  }, { pairs: bundle.pairs, chains: bundle.chains, copies: bundle.copies, nested: bundle.nested, all });
}

// Firefox invalidates sibling-index() in ordinary declarations on insertion,
// but can leave an index inside a paused keyframe stale. Compare live hosts
// to siblings created in their final order, before paint and after a frame.
async function verifyInsertion(page, css, engine) {
  const row = (n) => `<div style="--gamut-palette-from:red;--gamut-palette-to:blue;color:#358">
    ${'<i></i>'.repeat(n)}
    <i class="gamut-palette-step" style="background:var(--gamut-out)"></i>
    <i class="gamut-fit-gradient gamut-gradient-ease" style="--gamut-gradient-from:red;--gamut-gradient-to:blue;--gamut-gradient-ease:ease-in;background-image:linear-gradient(var(--gamut-gradient-stops))"></i>
    <i class="gamut-fit-screen gamut-current" style="--gamut-in:currentColor;background:var(--gamut-out)"></i>
  </div>`;
  await page.setContent(`<style>${css}</style>${row(1)}${row(1)}${row(2)}`);
  const failures = await page.evaluate(async () => {
    const [live, before, after] = document.querySelectorAll('body > div');
    const read = row => [...row.querySelectorAll('[class]')].map((el, i) =>
      getComputedStyle(el)[i === 1 ? 'backgroundImage' : 'backgroundColor']);
    const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
    const errors = [];
    await frame();
    const a = read(before), b = read(after);
    if (a[0] === b[0] || a[1] === 'none' || a[2] === 'rgba(0, 0, 0, 0)') errors.push('inactive controls ' + JSON.stringify([a,b]));
    const check = (expected, stage) => {
      const actual = read(live);
      actual.forEach((v, i) => { if (v !== expected[i]) errors.push([stage, i, v, expected[i]]); });
      if (document.getAnimations().some(anim => anim.playState === 'running')) errors.push(stage + ' running');
    };
    check(a, 'initial');
    const added = document.createElement('i');
    live.prepend(added);
    check(b, 'prepend');
    await frame();
    check(b, 'paint');
    added.remove();
    check(a, 'remove');
    await frame();
    check(a, 'rest');
    return errors;
  });
  if (failures.length) throw new Error(engine + ' sibling insertion ' + JSON.stringify(failures));
}

const t0 = Date.now();
const results = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const { browser, page } = await open(e);
  try {
    const rFwd = await evalOrder(page, css, fwd);
    const rRev = rev ? await evalOrder(page, revCss, rev) : null;
    await verifyInsertion(page, css, e[0]);
    return { name: e[0], rFwd, rRev };
  } finally {
    await browser.close();
  }
});

let failed = false;
for (const { name, rFwd, rRev } of results) {
  const r = rFwd;
  console.log(`${r.bad.length + r.badC.length ? 'FAIL ' : ''}${name}: ${r.n - r.bad.length} of ${r.n} outputs the same shared as alone; ${r.chains + r.copies - r.badC.length} of ${r.chains + r.copies} read by another part (a text part on the element and on a child; .gamut-alpha on a child, through a copy; a part inside its kind, with initial) as it reads the color itself`);
  for (const l of [...r.bad, ...r.badC].slice(0, 30)) console.log('  ' + l);
  if (r.seen.length) { console.log(`  FAIL no output alone, so nothing to compare: ${r.seen.join(' | ')}`); failed = true; }
  failed ||= r.bad.length + r.badC.length > 0;
  if (rRev) {
    console.log(`${rRev.bad.length ? 'FAIL ' : ''}${name} [reversed bundle order]: ${rRev.n - rRev.bad.length} of ${rRev.n} outputs the same shared as alone (${MATRIX_SPECS.length} Bank o x t x g & metric x metric pairings)`);
    for (const l of rRev.bad.slice(0, 30)) console.log('  ' + l);
    if (rRev.seen.length) { console.log(`  FAIL [reversed] no output alone: ${rRev.seen.join(' | ')}`); failed = true; }
    failed ||= rRev.bad.length > 0;
  }
}
console.log(`Elapsed: ${((Date.now() - t0) / 1000).toFixed(2)}s`);
process.exit(failed ? 1 : 0);
