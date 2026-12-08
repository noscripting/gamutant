// Checks .gamut-fit-screen, .gamut-screen-edge and .gamut-palette-step to rec2020, a98-rgb and prophoto-rgb,
// nesting isolation under wide targets, and P3 screen emulation (class and function forms), across Chrome, WebKit and Firefox.
// Usage: node test/mappers-check.mjs [colors=60]   (SHEET= another sheet, ENGINES= some engines)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pick, open, runEngines } from './engines.mjs';
import { toLin, edgeExits } from './ref/methods.mjs';
import { hctOf, tone } from './ref/hct.mjs';
import { withFunctions } from './ref/classes.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const baseCss = process.env.SHEET
  ? readFileSync(process.env.SHEET, 'utf8')
  : `${readFileSync(new URL('../gamutant.css', import.meta.url), 'utf8')}\n${readFileSync(new URL('../dist/parts/palette-step.css', import.meta.url), 'utf8')}`;
const fnCss = withFunctions(baseCss);
const N = +(process.argv[2] ?? (process.env.QUICK ? 20 : 60));
let seed = 10579; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const f = (x, d = 4) => +(+x).toFixed(d);
const T = { srgb: ['srgb', 'srgb', 'srgb-linear'], 'display-p3': ['p3', 'p3', 'p3-linear'], rec2020: ['rec2020', '--rec2020-oetf', 'rec2020-linear'],
  'a98-rgb': ['a98', 'a98rgb', 'a98rgb-linear'], 'prophoto-rgb': ['prophoto', 'prophoto', 'prophoto-linear'] };
const engine = (s) => s.replace(/^color\(rec2020 /, 'color(--rec2020-oetf ');
const read = (s, t) => { try { const c = new Color(engine(s)); return [...c.to(T[t][1]).coords.map((v) => v || 0), c.alpha ?? 1]; } catch { return null; } };
const lchOf = (s) => { const c = new Color(s).to('oklch'); return [c.coords[0] || 0, c.coords[1] || 0, c.coords[2] || 0]; };
const linOf = (t, lch) => toLin(T[t][0], lch), readLin = (s, t) => { try { return toLin(T[t][0], lchOf(engine(s))); } catch { return null; } };
const LINEAR = new Set(['rec2020', 'a98-rgb', 'prophoto-rgb']);
const readIn = (s, t) => { if (!LINEAR.has(t)) return read(s, t); try { const c = new Color(engine(s)); return [...c.to(T[t][2]).coords.map((v) => v || 0), c.alpha ?? 1]; } catch { return null; } };

const edge = (sp, lch) => edgeExits(sp, lch, 2);
const EDGE = [];
for (const t of ['rec2020', 'a98-rgb', 'prophoto-rgb']) for (let i = 0; i < N; i++) {
  const lch = [0.03 + rnd() * 0.94, rnd() * (i % 4 ? (t === 'prophoto-rgb' ? 1.6 : 0.6) : 0.15), rnd() * 360].map((x) => f(x, 5)), rel = i % 3 === 2 ? 0.5 : 1;
  const { L, H, exits } = edge(T[t][0], lch);
  EDGE.push({ t, input: `oklch(${lch.join(' ')})`, rel, wants: exits.map((C) => linOf(t, [L, rel * C, H])) });
}
for (const [t, lch] of [['prophoto-rgb', [0.96, 0.1, 95]], ['rec2020', [0.96, 0.1, 95]], ['a98-rgb', [0.97, 0.1, 100]]]) {
  const { L, H, exits } = edge(T[t][0], lch);
  EDGE.push({ t, input: `oklch(${lch.join(' ')})`, rel: 1, wants: exits.map((C) => linOf(t, [L, C, H])) });
}
const SEEDS = ['oklch(0.637 0.237 25.331)', 'oklch(0.723 0.219 149.579)', 'oklch(0.623 0.214 259.815)', 'oklch(0.795 0.184 86.047)', 'oklch(0.715 0.143 215.221)', 'oklch(0.667 0.295 322.15)'];
const STEPS = 6, PAL = [];
for (const t of ['rec2020', 'a98-rgb', 'prophoto-rgb']) for (const s of SEEDS) {
  const h = hctOf(new Color(s).to('srgb-linear').coords);
  PAL.push({ t, input: s, want: Array.from({ length: STEPS }, (_, k) => tone(h.hue, h.chroma, 95 - 85 * (k / (STEPS - 1))).map((v) => v / 255)) });
}

const html = `<!doctype html><style>${baseCss}</style><body>
${EDGE.map((c, i) => `<div style="--gamut-target: ${c.t}"><i class="gamut-screen-edge" data-k="edge" data-i="${i}" style="--gamut-in: ${c.input}; --gamut-rel: ${c.rel}"></i></div>`).join('')}
${PAL.map((c, i) => `<ol style="--gamut-target: ${c.t}; --gamut-in: ${c.input}">${`<li class="gamut-palette-step" data-k="pal" data-i="${i}"></li>`.repeat(STEPS)}</ol>`).join('')}
</body>`;
const fhtml = `<!doctype html><style>${fnCss}</style><body>
${EDGE.map((c, i) => `<div style="--gamut-target: ${c.t}"><i class="gamut-screen-edge" data-i="e${i}" style="--gamut-in: ${c.input}; --gamut-rel: ${c.rel}"></i><b style="background: --gamut-screen-edge(${c.input}, ${c.rel}, ${c.t})"></b></div>`).join('')}
${PAL.map((c, i) => `<ol style="--gamut-target: ${c.t}; --gamut-in: ${c.input}">${Array.from({ length: STEPS }, (_, k) => { const x = f(k / (STEPS - 1), 6);
  return `<li class="gamut-palette-step" data-i="p${i}" style="--gamut-step: ${x}"></li><li style="background: --gamut-palette-step(${c.input}, 1, ${x})"></li>`; }).join('')}</ol>`).join('')}
</body>`;

const dist = (a, b) => Math.max(...a.map((v, k) => Math.abs(v - b[k]))) * 255;
const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const { browser, page } = await open(e);
  const lines = [e[0]]; let badAny = false;
  const report = (label, n, bad, worst) => { badAny ||= bad.length > 0;
    lines.push(`  ${label}: ${n - bad.length} of ${n}${worst !== undefined ? ` (worst ${worst.toFixed(2)}/255)` : ''}${bad.length ? `; off: ${bad.slice(0, 4).join(' | ')}` : ''}`); };
  try {
    await page.setContent(html, { timeout: 300000 });
    const got = await page.evaluate(() => [...document.querySelectorAll('[data-k]')].map((x) => [x.dataset.k, +x.dataset.i, getComputedStyle(x).getPropertyValue('--gamut-out').trim()]));
    for (const t of ['rec2020', 'a98-rgb', 'prophoto-rgb']) {
      const bad = []; let n = 0, worst = 0, early = 0;
      for (const [k, i, s] of got) { if (k !== 'edge' || EDGE[i].t !== t) continue; n++; const have = readLin(s, t), ds = EDGE[i].wants.map((w) => (have ? dist(have, w) : Infinity)), d = Math.min(...ds);
        if (d <= 1 && ds.at(-1) > 1) early++;
        worst = Math.max(worst, d); if (!(d <= 1)) bad.push(`${EDGE[i].input} rel ${EDGE[i].rel}: ${s} (${d.toFixed(2)})`);
        else if (have.some((x) => x < -1e-4 || x > 1 + 1e-4)) bad.push(`${EDGE[i].input} rel ${EDGE[i].rel}: ${s} (outside the gamut)`); }
      report(`.gamut-screen-edge ${t}${early ? ` (${early} at an earlier exit than the most chroma)` : ''}`, n, bad, worst);
      const pbad = []; let pn = 0, pworst = 0; const seen = {};
      for (const [k, i, s] of got) { if (k !== 'pal' || PAL[i].t !== t) continue; const j = (seen[i] = (seen[i] ?? -1) + 1), w = PAL[i].want[j]; pn++;
        const have = read(s, 'srgb'), d = have ? dist(have.slice(0, 3), w) : Infinity;
        pworst = Math.max(pworst, d); if (!(d <= 1)) pbad.push(`${PAL[i].input} step ${j}: ${s} (${d.toFixed(2)})`); }
      report(`.gamut-palette-step ${t}`, pn, pbad, pworst);
    }
    { const NEST = ['oklch(0.7 0.1 30)', 'oklch(0.5 0.3 250)', 'oklch(0.85 0.25 140)'], kinds = ['screen-edge', 'fit-screen'];
      const one = (k, c, t) => `<div style="--gamut-target: ${t}"><i class="gamut-${k}" style="--gamut-in: ${c}; --gamut-rel: 1"></i></div>`;
      const nhtml = kinds.flatMap((k) => NEST.flatMap((c) => [one(k, c, 'srgb'), ...['rec2020', 'a98-rgb', 'prophoto-rgb'].map((t) => `<div style="--gamut-target: ${t}"><b class="gamut-${k}" style="--gamut-in: oklch(0.6 0.4 200); --gamut-rel: 1">${one(k, c, 'srgb')}</b></div>`)])).join('');
      await page.setContent(`<!doctype html><style>${baseCss}</style><body>${nhtml}</body>`);
      const ngot = await page.evaluate(() => [...document.querySelectorAll('i')].map((x) => getComputedStyle(x).getPropertyValue('--gamut-out').trim()));
      const bad = []; let n = 0;
      for (let i = 0; i < ngot.length; i += 4) for (let j = 1; j < 4; j++) { n++; const a = read(ngot[i], 'srgb'), b = read(ngot[i + j], 'srgb');
        if (!(a && b && dist(a.slice(0, 3), b.slice(0, 3)) <= 0.01)) bad.push(`${ngot[i]} alone, ${ngot[i + j]} nested`); }
      report('nested in its kind under another target, as alone', n, bad); }
    if (e[0] === 'Chrome') {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'color-gamut', value: 'p3' }] });
      { const SW = []; for (let h = 0; h < 360; h += 4) for (const l of [0.45, 0.7, 0.88]) SW.push(`oklch(${l} 0.4 ${h})`);
        const cell = (c) => `<i class="gamut-fit-screen" style="--gamut-in: ${c}"></i><b style="background: --gamut-fit-screen(${c})"></b>`;
        await page.setContent(`<!doctype html><style>${fnCss}</style><body><div>${SW.map(cell).join('')}</div><div style="--gamut-target: display-p3">${SW.map(cell).join('')}</div></body>`, { timeout: 300000 });
        const v = await page.evaluate(() => [...document.body.children].map((d) => [...d.children].map((x) => (x.localName === 'i' ? getComputedStyle(x).getPropertyValue('--gamut-out').trim() : getComputedStyle(x).backgroundColor))));
        for (const [form, off] of [['.gamut-fit-screen', 0], ['--gamut-fit-screen()', 1]]) { const bad = []; let n = 0;
          for (let i = off; i < v[0].length; i += 2) { n++; const a = read(v[0][i], 'display-p3'), b = read(v[1][i], 'display-p3');
            if (!(a && b && dist(a.slice(0, 3), b.slice(0, 3)) <= 255e-5)) bad.push(`${SW[(i - off) / 2]}: ${v[0][i]} vs ${v[1][i]}`); }
          report(`${form} css, no --gamut-target on a P3 screen (emulated) as --gamut-target: display-p3, within 1e-5`, n, bad); } }
      await cdp.send('Emulation.setEmulatedMedia', { features: [] });
      await page.setContent(fhtml, { timeout: 300000 });
      const pairs = await page.evaluate(() => [...document.querySelectorAll('[data-i]')].map((x) => [x.dataset.i, getComputedStyle(x).getPropertyValue('--gamut-out').trim(), getComputedStyle(x.nextElementSibling).backgroundColor]));
      const bad = { edge: [], pal: [] }, n = { edge: 0, pal: 0 };
      for (const [i, cls, fn] of pairs) {
        const key = i[0] === 'e' ? 'edge' : 'pal', t = key === 'edge' ? EDGE[+i.slice(1)].t : PAL[+i.slice(1)].t;
        n[key]++; const a = readIn(cls, t), b = readIn(fn, t), d = a && b ? dist(a, b) / 255 : Infinity;
        if (!(d <= 1e-4)) bad[key].push(`${i}: ${cls} vs ${fn}`);
      }
      for (const k of ['edge', 'pal']) report(`${{ edge: '--gamut-screen-edge() rec2020, a98-rgb, prophoto-rgb', pal: '--gamut-palette-step() rec2020, a98-rgb, prophoto-rgb' }[k]} against the class within 1e-4`, n[k], bad[k]);
    }
  } finally { await browser.close(); }
  return { badAny, lines };
});
let failed = false;
for (const r of runs) { failed ||= r.badAny; for (const l of r.lines) console.log(l); }
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
