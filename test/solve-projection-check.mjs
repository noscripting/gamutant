// Exercises the rebuilt solvers on one element each. Run against the newly
// generated gamutant.css (SHEET= overrides its path), or use --source.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pick, open } from './engines.mjs';
import { MACHADO } from './vendor/v08-solver.mjs';

const Color = createRequire(import.meta.url)('colorjs.io').default;
const css = process.argv.includes('--source') ? await sourceSheet()
  : readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8');

async function sourceSheet() {
  const { apcaTextPart, wcagCvdPart, brandRepairPart, themeSolvePart } = await import('../build/modules/solve.mjs');
  return [apcaTextPart, wcagCvdPart, brandRepairPart, themeSolvePart].map((emit) => emit())
    .join('\n').replace(/\.(apca-text|wcag-cvd|brand-repair|theme-solve)\b/g, '.gamut-$1');
}

import { min4Apca, simCvd, eotf, toSrgb, clamp01, APCA_CASES } from './ref/apca-projection.mjs';
const wcagRatio = (fg, bg) => {
  const y = (c) => { const [r, g, b] = c.map(eotf); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const l1 = y(fg), l2 = y(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
const min4Wcag = (fg, bg, sev = 1) => Math.min(
  wcagRatio(fg, bg),
  ...['protan', 'deutan', 'tritan'].map((k) => wcagRatio(simCvd(fg, MACHADO[k], sev), simCvd(bg, MACHADO[k], sev))),
);
const okDist = (a, b) => {
  const pa = new Color('srgb', a).to('oklab').coords, pb = new Color('srgb', b).to('oklab').coords;
  return Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
};
const min4Sep = (a, b, sev = 1) => Math.min(
  okDist(a, b),
  ...['protan', 'deutan', 'tritan'].map((k) => okDist(simCvd(a, MACHADO[k], sev), simCvd(b, MACHADO[k], sev))),
);

const WCAG_CASES = [
  ['#12161e', '#eb2d2d', 4.5, 1], ['#ffffff', '#22c55e', 4.5, 1], ['#0f172a', '#3b82f6', 7, 1], ['#f8fafc', '#d97706', 4.5, 0.5],
  ['#ffffff', '#eab308', 7, 1], ['#12161e', '#eb2d2d', 7, 1],
];
const BRAND_CASES = [
  ['#ffffff', '#22c55e', '#eab308', 60, 0.16, 1], ['#0f172a', '#3b82f6', '#8b5cf6', 60, 0.14, 1],
];
const THEME_CASES = [
  ['#8e363a', '#eb5844', 75, 1], ['#7a8e3a', '#a8c440', 75, 1],
];

const apInputs = ([bg, fg, lc, sev]) => `--gamut-bg:${bg};--gamut-fg:${fg};--gamut-lc:${lc};--gamut-severity:${sev};color:var(--gamut-text)`;
const wcInputs = ([bg, fg, ratio, sev]) => `--gamut-bg:${bg};--gamut-fg:${fg};--gamut-ratio:${ratio};--gamut-severity:${sev};color:var(--gamut-text)`;
const brInputs = ([bg, fg, peer, lc, sep, sev]) => `--gamut-bg:${bg};--gamut-in:${fg};--gamut-peer:${peer};--gamut-lc:${lc};--gamut-sep:${sep};--gamut-severity:${sev};background:var(--gamut-out)`;
const thInputs = ([bg, fg, lc, sev]) => `--gamut-bg:${bg};--gamut-fg:${fg};--gamut-lc:${lc};--gamut-severity:${sev};color:var(--gamut-fg-out);background:var(--gamut-bg-out)`;
const html = [
  ...APCA_CASES.map((c, i) => `<p id="ap${i}" class="gamut-apca-text" style="${apInputs(c)}">A</p>`),
  ...WCAG_CASES.map((c, i) => `<p id="wc${i}" class="gamut-wcag-cvd" style="${wcInputs(c)}">W</p>`),
  ...BRAND_CASES.map((c, i) => `<div id="br${i}" class="gamut-brand-repair" style="${brInputs(c)}"><i></i></div>`),
  ...THEME_CASES.map((c, i) => `<div id="th${i}" class="gamut-theme-solve" style="${thInputs(c)}">T</div>`),
].join('');

const frame = (page) => page.evaluate(() => new Promise((resolve) =>
  requestAnimationFrame(() => requestAnimationFrame(resolve))));

const readSolvers = (page, updates = {}) => page.evaluate((updates) => {
  for (const [id, style] of Object.entries(updates)) document.getElementById(id).setAttribute('style', style);
  const read = (part, fn) => [...document.querySelectorAll('.gamut-' + part)].map(el =>
    fn(getComputedStyle(el), el.getAnimations({ subtree: true }).map(a => a.animationName ?? a.constructor.name), el));
  return {
    ap: read('apca-text', (s, anim) => ({ fg: s.color, anim })),
    wc: read('wcag-cvd', (s, anim) => ({ fg: s.color, anim })),
    br: read('brand-repair', (s, anim, el) => {
      const ch = getComputedStyle(el.firstElementChild);
      return {
        fg: s.backgroundColor, l: +ch.getPropertyValue('--gamut-dl'), h: +ch.getPropertyValue('--gamut-dh'), anim,
      };
    }),
    th: read('theme-solve', (s, anim) => ({ fg: s.color, bg: s.backgroundColor, anim })),
  };
}, updates);

function verify(out, cases, bad, label, { pose = true } = {}) {
  const scores = { ap: [], wc: [], br: [], th: [] };
  for (const [key, rows] of Object.entries(cases)) rows.forEach((row, i) => {
    const { fg, bg, l, h, anim } = out[key][i];
    const err = message => bad.push(`${label}${key}[${i}] ${message}`);
    const allowed = [];
    if (anim.some(a => !allowed.includes(a)) || anim.length > allowed.length) err(`animations ${anim.join(', ')}`);
    const color = toSrgb(fg);
    if (key === 'ap') {
      const [back, , aim, severity] = row;
      const m = min4Apca(color, toSrgb(back), severity);
      scores.ap.push(m - aim);
      if (m < aim - 0.25 || (i >= 4 && m > aim + 1.5)) err(`min4Lc=${m.toFixed(3)} target=${aim}`);
    } else if (key === 'wc') {
      const [back, , aim, severity] = row;
      const m = min4Wcag(color, toSrgb(back), severity);
      scores.wc.push(m - aim);
      if (m < aim - 0.02 || (i >= 4 && m > aim + 0.25)) err(`min4Ratio=${m.toFixed(4)} target=${aim}`);
    } else if (key === 'br') {
      const [back, seed, peer, aim, sep, severity] = row;
      const lc = min4Apca(color, toSrgb(back), severity);
      const d = min4Sep(color, toSrgb(peer), severity);
      scores.br.push([lc, d]);
      if (lc < aim - 0.5 || d < sep - 0.005) err(`min4Lc=${lc.toFixed(3)} min4Sep=${d.toFixed(5)}`);
      if (pose) {
        const [, c, a] = new Color(seed).to('oklch').coords;
        const reconstructed = new Color('oklch', [l, c * Math.min(1, 2.2 * Math.min(l, 1 - l)), a + h]).to('srgb').coords.map(clamp01);
        if (!(l >= 0.04999 && l <= 0.98001) || !Number.isFinite(h) || okDist(color, reconstructed) > 0.001) {
          err(`--gamut-dl=${l}, --gamut-dh=${h} do not reproduce ${fg}`);
        }
        if (seed === '#22c55e' && Math.abs(h) < 5) err(`expected hue rotation, got ${h} degrees`);
      }
    } else {
      const [, , aim, severity] = row;
      const lc = min4Apca(color, toSrgb(bg), severity);
      scores.th.push(lc - aim);
      if (lc < aim - 0.25) err(`min4Lc=${lc.toFixed(3)} target=${aim}`);
      if (row[0] === '#7a8e3a' && okDist(toSrgb(bg), toSrgb(row[0])) < 0.05) err('coupled repair did not move the background');
    }
  });
  return scores;
}

const cases = { ap: APCA_CASES, wc: WCAG_CASES, br: BRAND_CASES, th: THEME_CASES };
const changed = {
  ap: [['#ffffff', '#eab308', 75, 1]], wc: [['#12161e', '#eb2d2d', 7, 1]],
  br: [BRAND_CASES[1]], th: [['#8e363a', '#eb5844', 65, 1]],
};
let fail = 0;
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const { browser, page } = await open(e);
  const name = e[0];
  try {
    await page.setContent(`<style>${css}</style>${html}`, { timeout: 120000 });
    const bad = [];
    verify(await readSolvers(page), cases, bad, 'initial ', { pose: true });
    await frame(page);
    const scores = verify(await readSolvers(page), cases, bad, '');
    const updates = { ap0: apInputs(changed.ap[0]), wc0: wcInputs(changed.wc[0]), br0: brInputs(changed.br[0]), th0: thInputs(changed.th[0]) };
    const live = verify(await readSolvers(page, updates), changed, bad, 'live ', { pose: true });
    await frame(page);
    verify(await readSolvers(page), changed, bad, 'settled live ');
    const gap = (key, digits) => {
      const a = [...scores[key], ...live[key]];
      return `[${Math.min(...a).toFixed(digits)}, ${Math.max(...a).toFixed(digits)}]`;
    };
    const brand = [...scores.br, ...live.br].map(([lc, sep]) => `${lc.toFixed(2)}/${sep.toFixed(4)}`).join(',');
    const verdict = bad.length ? 'FAIL' : 'PASS';
    console.log(`${verdict} ${name}: APCA Lc gaps ${gap('ap', 3)}, WCAG ratio gaps ${gap('wc', 4)}, brand Lc/sep ${brand}, theme Lc gaps ${gap('th', 3)}`);
    if (bad.length) {
      fail++;
      console.log(bad.map(s => '  ' + s).join('\n'));
    }
  } finally {
    await browser.close();
  }
}
process.exit(fail ? 1 : 0);
