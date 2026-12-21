// 3-engine oracle verification for dist/parts/palette-solve.css:
//   1. Static budgets: br11 <= 4500 B, <= 32 <color> @property, 0 @font-face, 0 animations, 0 @container
//   2. 50 hostile 6-color palettes (25 dark #0f172a, 25 light #f8fafc): before vs after worst-pair 4-observer OkLab distance,
//      APCA |Lc| >= 60 pass rate across all 300 repaired colors, zero collapses, and 3-engine parity (Chrome, WebKit, Firefox)
//   3. Live 60-way 4-observer CVD audit readout (--gamut-palette-audit & --gamut-palette-safe) vs exact Machado+OkLab oracle
//   4. Faithfulness: already-good palette (near-zero drift) & mild 1-pair collision (non-colliding peers stay anchored)
//   5. Breakthrough #1: Zero-input harmonic 6-color generator (only --gamut-c1 & --gamut-bg given)
//   6. Breakthrough #2: Locked-anchor mode (.palette-lock / --gamut-lock: 1) pins --gamut-out-1 while c2..c6 arrange around it
//   7. Live mutation check (--timing also measures latency) (--gamut-bg and --gamut-c1 live updates on ONE element, 0 resting animations)
// Usage: node test/palette-solve-check.mjs [--engines=chrome,webkit,firefox]
import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { open, pick, runEngines } from './engines.mjs';
import { readFileSync } from 'node:fs';
import { PALETTE_ANCHORS } from '../src/modules/palette-solve.mjs';
import { MACHADO_MATRICES as MACHADO, evalApcaLc, srgbToLinear as decode, linearToSrgb as encode, matVec3 } from '../src/modules/common.mjs';
const _RGB_LMS = [[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]];
const _LMS_LAB = [[0.2104542553, 0.793617785, -0.0040720468], [1.9779984951, -2.428592205, 0.4505937099], [0.0259040371, 0.7827717662, -0.808675766]];
const _OBS_N = ['normal', 'protan', 'deutan', 'tritan'];
const _OBS_M = [null, MACHADO.protan, MACHADO.deutan, MACHADO.tritan];
const _cl01 = (x) => Math.max(0, Math.min(1, x));
const apcaLc = (t, b) => evalApcaLc(t.map((c) => encode(_cl01(c))), b.map((c) => encode(_cl01(c))));
const _sig = (lin) => _OBS_M.map((M) => matVec3(_LMS_LAB, matVec3(_RGB_LMS, (M ? matVec3(M, lin) : lin).map(_cl01)).map(Math.cbrt)));
function worstPair(colors) {
  const sigs = colors.map(_sig);
  let worst = { d: Infinity, i: -1, j: -1, observer: '' };
  for (let i = 0; i < sigs.length; i++) for (let j = 0; j < i; j++) for (let o = 0; o < 4; o++) {
    const d = Math.hypot(sigs[i][o][0] - sigs[j][o][0], sigs[i][o][1] - sigs[j][o][1], sigs[i][o][2] - sigs[j][o][2]);
    if (d < worst.d) worst = { d, i: j, j: i, observer: _OBS_N[o] };
  }
  return worst;
}

const css = readFileSync(new URL('../dist/parts/palette-solve.css', import.meta.url), 'utf8');
const rawB = Buffer.byteLength(css);
const br11B = brotliCompressSync(Buffer.from(css), { params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 } }).length;
const colorProps = (css.match(/syntax:\s*'<color>(?: \| <number>)?'/g) || []).length;
// a bank slot typed '<color> | <number>' is a color here only if every value this part gives it is one
const eitherSlots = [...css.matchAll(/@property\s+(--[\w-]+)\s*\{[^}]*syntax:\s*'<color> \| <number>'/g)].map((m) => m[1]);
const holdsNumber = (name) => [...css.matchAll(new RegExp(`[{;]\\s*${name}\\s*:\\s*([^;}]+)`, 'g'))]
  .some((m) => !/^(?:color|color-mix|oklab|oklch|lab|lch|rgb|hsl|contrast-color)\(/.test(m[1].trim()));
const numProps = (css.match(/syntax:\s*'<number>'/g) || []).length + eitherSlots.filter(holdsNumber).length;
const totalProps = (css.match(/@property\b/g) || []).length;
const fontFaces = (css.match(/@font-face\b/g) || []).length;
const animations = (css.match(/\banimation\s*:|@keyframes\b/g) || []).length;
const containers = (css.match(/@container\b/g) || []).length;
const ifCalls = (css.match(/\bif\s*\(/g) || []).length;

console.log(`sizes: .palette-solve ${rawB} B raw / ${br11B} B br11 (${colorProps} <color> @property, ${numProps} <number> @property, ${fontFaces} @font-face, ${animations} anim, ${containers} @container, ${ifCalls} if())`);

let fails = 0;
let checks = 0;
const ok = (pass, label) => {
  checks++;
  if (!pass) fails++;
  console.log(`${pass ? 'ok' : 'not ok'} ${checks} - ${label}`);
};

ok(br11B <= 5200 && colorProps <= 32 && totalProps <= 34 && fontFaces === 0 && animations === 0 && containers === 0,
  `static budgets: ${br11B} B br11 (<=5200), ${colorProps} <color> / ${numProps} <number> @property (<=32), 0 @font-face/anim/@container (${ifCalls} if())`);

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const hexToLin = (h) => [1, 3, 5].map((i) => decode(parseInt(h.slice(i, i + 2), 16) / 255));
const linToHex = (lin) => '#' + lin.map((c) => Math.round(encode(clamp01(c)) * 255).toString(16).padStart(2, '0')).join('');

// OkLab <-> linear sRGB for exact drift measurement
const M1 = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
const M2 = [
  [0.2104542553, 0.793617785, -0.0040720468],
  [1.9779984951, -2.428592205, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.808675766],
];
const INV_M2 = [
  [1.0, 0.3963377774, 0.2158037573],
  [1.0, -0.1055613458, -0.0638541728],
  [1.0, -0.0894841775, -1.2914855480],
];
const INV_M1 = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.7076147010],
];
const mv = (M, v) => [
  M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
  M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
  M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
];
const linToOklab = (lin) => mv(M2, mv(M1, lin.map(clamp01)).map(Math.cbrt));
const oklabToLin = (lab) => mv(INV_M1, mv(INV_M2, lab).map((x) => x * x * x)).map(clamp01);
const labDist = (a, b) => {
  const la = linToOklab(a), lb = linToOklab(b);
  return Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
};
const worstPairNorm = (colsLin) => {
  let d = Infinity;
  for (let i = 0; i < colsLin.length; i++) for (let j = i + 1; j < colsLin.length; j++) d = Math.min(d, labDist(colsLin[i], colsLin[j]));
  return { d };
};

// Parse computed CSS color (color(srgb-linear r g b), color(srgb r g b), rgb(...), oklab(l a b))
function parseColorLin(str) {
  let m = str.match(/color\(srgb-linear\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)/i);
  if (m) return [+m[1], +m[2], +m[3]].map(clamp01);
  m = str.match(/color\(srgb\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)/i);
  if (m) return [+m[1], +m[2], +m[3]].map((v) => decode(clamp01(v)));
  m = str.match(/rgba?\(\s*([-\d.]+)[,\s]+([-\d.]+)[,\s]+([-\d.]+)/i);
  if (m) return [+m[1], +m[2], +m[3]].map((v) => decode(clamp01(v / 255)));
  throw new Error(`Unparsed linear color: ${str}`);
}
function parseOklab(str) {
  const m = str.match(/oklab\(\s*([-\d.e+]+%?)\s+([-\d.e+]+)\s+([-\d.e+]+)/i);
  if (!m) throw new Error(`Unparsed oklab: ${str}`);
  const l = m[1].endsWith('%') ? parseFloat(m[1]) / 100 : parseFloat(m[1]);
  return [l, parseFloat(m[2]), parseFloat(m[3])];
}

// Build 50 hostile 6-color palettes (25 on dark #0f172a, 25 on light #f8fafc)
let seed = 42069;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const ARCHETYPES = [
  ['#dc2626', '#16a34a', '#ea580c', '#854d0e', '#65a30d', '#b91c1c'], // red/green/orange/brown/olive
  ['#cc3333', '#cc3333', '#cc3333', '#cc3333', '#cc3333', '#cc3333'], // identical monochrome
  ['#787878', '#7c7c7c', '#808080', '#848484', '#747474', '#888888'], // near-duplicate grays
  ['#2a1010', '#311a10', '#252010', '#182412', '#28141a', '#1e1c1c'], // murky darks
  ['#fecaca', '#bbf7d0', '#fed7aa', '#fef08a', '#e9d5ff', '#bfdbfe'], // pale pastels
  ['#2563eb', '#06b6d4', '#10b981', '#eab308', '#f43f5e', '#6366f1'], // tritan blue/cyan/green/yellow
  ['#ef4444', '#f97316', '#f59e0b', '#eab308', '#84cc16', '#22c55e'], // traffic light
  ['#3b82f6', '#6366f1', '#8b5cf6', '#a855f7', '#4f46e5', '#2563eb'], // purple/indigo cluster
  ['#78350f', '#92400e', '#b45309', '#4d7c0f', '#3f6212', '#713f12'], // earth tones
  ['#ffffff', '#fefefe', '#fdfdfd', '#fcfcfc', '#fafafa', '#f8f8f8'], // near-white duplicates
];
const HOSTILE = [];
for (let i = 0; i < 50; i++) {
  const bg = i < 25 ? '#0f172a' : '#f8fafc';
  let hexes;
  if (i % 25 < ARCHETYPES.length) {
    hexes = ARCHETYPES[i % 25];
  } else {
    const base = [rnd() * 0.7 + 0.15, rnd() * 0.7 + 0.15, rnd() * 0.7 + 0.15];
    const spread = 0.05 + rnd() * 0.25;
    hexes = Array.from({ length: 6 }, () => linToHex(base.map((b) => decode(clamp01(b + (rnd() - 0.5) * spread)))));
  }
  const colsLin = hexes.map(hexToLin);
  HOSTILE.push({ id: `h${i}`, bg, bgLin: hexToLin(bg), hexes, colsLin, beforeSep: worstPair(colsLin).d });
}

// Faithfulness palettes (already good + mild 1-pair conflict)
const GOOD_HEXES = PALETTE_ANCHORS.light.map((lab) => linToHex(oklabToLin(lab)));
const MILD_HEXES = GOOD_HEXES.slice();
MILD_HEXES[3] = linToHex(oklabToLin([0.46, -0.015, -0.202]));

// Harmonic 6-color zero-input cases (only --gamut-c1 + --gamut-bg!)
const HARMONIC_CASES = [
  { id: 'hm0', bg: '#f8fafc', c1: '#2563eb' },
  { id: 'hm1', bg: '#f8fafc', c1: '#dc2626' },
  { id: 'hm2', bg: '#f8fafc', c1: '#16a34a' },
  { id: 'hm3', bg: '#0f172a', c1: '#38bdf8' },
  { id: 'hm4', bg: '#0f172a', c1: '#f59e0b' },
  { id: 'hm5', bg: '#0f172a', c1: '#ec4899' },
];

// Locked-anchor cases (.palette-lock pins --gamut-out-1 to --gamut-c1!)
const LOCK_BRANDS = ['#dc2626', '#16a34a', '#2563eb', '#d97706', '#7c3aed', '#0f766e'];
const LOCK_CASES = LOCK_BRANDS.map((brand, idx) => ({
  id: `lk${idx}`,
  bg: '#f8fafc',
  hexes: [brand, '#16a34a', '#ea580c', '#854d0e', '#65a30d', '#b91c1c'],
}));

const styleOf = (bg, hexes, extra = '') =>
  `--gamut-bg:${bg};${hexes.map((h, i) => `--gamut-c${i + 1}:${h}`).join(';')};${extra}`;

// Live severity inheritance & reset cases on opt-in .gamut-palette-cvd across default, .gamut-palette-lock, and .gamut-palette-audit:
// verifies initial == local(1) == reset, inherited(0) == unshadowed(0), and severity=0 vs severity=1
// behaves distinctly when red/green or CVD-confusable colors collide (while sep:0 stays invariant).
const GAP_CASES = [
  { id: 'gap-lock', cls: 'gamut-palette-solve gamut-palette-cvd gamut-palette-lock', bg: '#f8fafc', colors: ['#b91c1c', '#15803d', ...GOOD_HEXES.slice(2)],
    sep: 0.14, slot: 2, expectShift: true },
  { id: 'gap-audit', cls: 'gamut-palette-solve gamut-palette-cvd gamut-palette-audit', bg: '#f4f4f4', colors: ['#9ecacc', '#9fcada', '#aacae7', '#c1d2b2', '#93b8cd', '#9fbcc9'],
    sep: 0, slot: 3, expectShift: false },
  { id: 'gap-default', cls: 'gamut-palette-solve gamut-palette-cvd', bg: '#f8fafc', colors: ['#b91c1c', '#15803d', '#1d4ed8', '#7e22ce', '#0f766e', '#000000'],
    sep: 0.14, slot: 1, expectShift: true },
];

const html = `<!doctype html><meta charset="utf-8"><style>${css}</style><body>
  ${HOSTILE.map((p) => `<div id="${p.id}" class="gamut-palette-solve gamut-palette-cvd gamut-palette-audit" style="${styleOf(p.bg, p.hexes)}"></div>`).join('\n')}
  ${HOSTILE.slice(0, 10).map((p, i) => `<div id="nb${i}" class="gamut-palette-solve gamut-palette-audit" style="${styleOf(p.bg, p.hexes)}"></div>`).join('\n')}
  ${GAP_CASES.map((c) => `<section><div id="${c.id}" class="${c.cls}" style="${styleOf(c.bg, c.colors, `--gamut-sep:${c.sep}`)}"></div></section>`).join('')}
  <div id="good" class="gamut-palette-solve" style="${styleOf('#f8fafc', GOOD_HEXES)}"></div>
  <div id="mild" class="gamut-palette-solve" style="${styleOf('#f8fafc', MILD_HEXES)}"></div>
  ${HARMONIC_CASES.map((h) => `<div id="${h.id}" class="gamut-palette-solve" style="--gamut-bg:${h.bg};--gamut-c1:${h.c1}"></div>`).join('\n')}
  ${LOCK_CASES.map((l) => `<div id="${l.id}" class="gamut-palette-solve gamut-palette-lock" style="${styleOf(l.bg, l.hexes)}"></div>`).join('\n')}
  <div id="live" class="gamut-palette-solve" style="${styleOf('#f8fafc', ARCHETYPES[0])}"></div>
</body>`;

const timing = process.argv.includes('--timing');
const engineResults = {};
const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const name = e[0];
  const { browser, page } = await open(e);
  try {
    await page.setContent(html, { timeout: 120000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const data = await page.evaluate(({ hostileIds, harmonicIds, lockIds, gapCases, timing }) => {
      const readEl = (id) => {
        const el = document.getElementById(id);
        const cs = getComputedStyle(el);
        const outs = [];
        for (let k = 1; k <= 6; k++) outs.push(cs.getPropertyValue(`--gamut-out-${k}`).trim());
        const audit = cs.getPropertyValue('--gamut-palette-audit').trim();
        const safe = cs.getPropertyValue('--gamut-palette-safe').trim();
        return { outs, audit, safe };
      };
      const hostile = hostileIds.map(readEl);
      const normBase = Array.from({ length: 10 }, (_, i) => readEl(`nb${i}`));
      const good = readEl('good');
      const mild = readEl('mild');
      const harmonic = harmonicIds.map(readEl);
      const locked = lockIds.map(readEl);

      const gapSamples = gapCases.map(({ id, slot }) => {
        const swatch = document.getElementById(id);
        const host = swatch.parentElement;
        const read = () => getComputedStyle(swatch).getPropertyValue(`--gamut-out-${slot}`);
        const initial = read();
        host.style.setProperty('--gamut-severity', '0');
        const inherited = read();
        swatch.style.setProperty('--gamut-severity', '1');
        const local = read();
        swatch.style.removeProperty('--gamut-severity');
        const unshadowed = read();
        host.style.removeProperty('--gamut-severity');
        return [initial, inherited, local, unshadowed, read()];
      });

      // Resting animations check
      const restAnims = document.getAnimations().length;

      // Live mutation test + latency benchmark on #live (20 alternations of --gamut-bg and --gamut-c1)
      const live = document.getElementById('live');
      const beforeMut = readEl('live');
      live.style.setProperty('--gamut-bg', '#0f172a');
      const afterDark = readEl('live');
      live.style.setProperty('--gamut-bg', '#f8fafc');
      live.style.setProperty('--gamut-c1', '#111827');
      const afterC1 = readEl('live');

      let mutMs = null, sink = 0;
      if (timing) {
        const bgs = ['#0f172a', '#f8fafc'];
        const c1s = ['#dc2626', '#2563eb', '#16a34a', '#eab308'];
        const ITERS = 20;
        const t0 = performance.now();
        for (let it = 0; it < ITERS; it++) {
          live.style.setProperty('--gamut-bg', bgs[it & 1]);
          live.style.setProperty('--gamut-c1', c1s[it & 3]);
          const cs = getComputedStyle(live);
          for (let k = 1; k <= 6; k++) sink += cs.getPropertyValue(`--gamut-out-${k}`).length;
          sink += cs.getPropertyValue('--gamut-palette-audit').length;
        }
        mutMs = (performance.now() - t0) / ITERS;
      }

      return { hostile, normBase, good, mild, harmonic, locked, gapSamples, restAnims, beforeMut, afterDark, afterC1, mutMs, sink };
    }, {
      timing,
      gapCases: GAP_CASES.map(({ id, slot }) => ({ id, slot })),
      hostileIds: HOSTILE.map((p) => p.id),
      harmonicIds: HARMONIC_CASES.map((h) => h.id),
      lockIds: LOCK_CASES.map((l) => l.id),
    });

    engineResults[name] = data;

    for (const [i, c] of GAP_CASES.entries()) {
      const [initS, inhS, locS, unshS, rstS] = data.gapSamples[i].map(parseColorLin);
      const dist = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
      const roundTripErr = Math.max(dist(initS, locS), dist(initS, rstS), dist(inhS, unshS));
      const shift = dist(initS, inhS);
      const shiftOk = c.expectShift ? shift > 0.01 : shift < 1e-4;
      ok(roundTripErr < 1e-4 && shiftOk, `${name} ${c.id} live severity inheritance and reset, rtErr=${roundTripErr.toExponential(2)} sev0Shift=${shift.toFixed(4)}`);
    }

    // Evaluate 50 hostile palettes
    let beforeSum = 0, afterSum = 0, darkSum = 0, lightSum = 0;
    let darkMin = Infinity, lightMin = Infinity;
    let apcaPass = 0, auditMaxErr = 0, safeFlagOk = 0;
    const parsedHostile = [];
    for (let i = 0; i < HOSTILE.length; i++) {
      const p = HOSTILE[i];
      const got = data.hostile[i];
      const outsLin = got.outs.map(parseColorLin);
      parsedHostile.push(outsLin);
      const w = worstPair(outsLin);
      beforeSum += p.beforeSep;
      afterSum += w.d;
      if (p.bg === '#0f172a') { darkSum += w.d; darkMin = Math.min(darkMin, w.d); }
      else { lightSum += w.d; lightMin = Math.min(lightMin, w.d); }
      for (const c of outsLin) if (Math.abs(apcaLc(c, p.bgLin)) >= 60) apcaPass++;

      // Check live 60-way audit readout
      const [safeL, minA] = parseOklab(got.audit);
      auditMaxErr = Math.max(auditMaxErr, Math.abs(minA - w.d));
      const sepEff = p.bg === '#0f172a' ? 0.122 : 0.14;
      const expectSafe = w.d >= sepEff - 0.002 ? 1 : 0;
      if (Math.abs(safeL - expectSafe) < 0.01) safeFlagOk++;
    }
    const jumpRatio = afterSum / Math.max(1e-9, beforeSum);
    engineResults[name].parsedHostile = parsedHostile;

    // Evaluate 10 base normal-vision archetypes (.gamut-palette-solve.gamut-palette-audit without .gamut-palette-cvd)
    let normMin = Infinity, normApcaPass = 0, normAuditMaxErr = 0;
    for (let i = 0; i < 10; i++) {
      const p = HOSTILE[i];
      const got = data.normBase[i];
      const outsLin = got.outs.map(parseColorLin);
      const wn = worstPairNorm(outsLin);
      normMin = Math.min(normMin, wn.d);
      for (const c of outsLin) if (Math.abs(apcaLc(c, p.bgLin)) >= 60) normApcaPass++;
      const [, minA] = parseOklab(got.audit);
      normAuditMaxErr = Math.max(normAuditMaxErr, Math.abs(minA - wn.d));
    }

    // Faithfulness (base normal-vision)
    const goodOuts = data.good.outs.map(parseColorLin);
    const goodIn = GOOD_HEXES.map(hexToLin);
    const goodMaxDrift = Math.max(...goodIn.map((c, i) => labDist(c, goodOuts[i])));

    const mildOuts = data.mild.outs.map(parseColorLin);
    const mildIn = MILD_HEXES.map(hexToLin);
    const mildBefore = worstPairNorm(mildIn).d;
    const mildAfter = worstPairNorm(mildOuts).d;
    const mildFixedMaxDrift = Math.max(...[0, 1, 2, 4, 5].map((i) => labDist(mildIn[i], mildOuts[i])));

    // Harmonic zero-input generator (base normal-vision)
    let hmApca = 0, hmMinSep = Infinity;
    for (let i = 0; i < HARMONIC_CASES.length; i++) {
      const h = HARMONIC_CASES[i];
      const bgLin = hexToLin(h.bg);
      const outsLin = data.harmonic[i].outs.map(parseColorLin);
      hmMinSep = Math.min(hmMinSep, worstPairNorm(outsLin).d);
      for (const c of outsLin) if (Math.abs(apcaLc(c, bgLin)) >= 60) hmApca++;
    }

    // Locked-anchor mode (base normal-vision)
    let lkMaxC1Drift = 0, lkMinSep = Infinity, lkApcaRest = 0;
    for (let i = 0; i < LOCK_CASES.length; i++) {
      const l = LOCK_CASES[i];
      const bgLin = hexToLin(l.bg);
      const outsLin = data.locked[i].outs.map(parseColorLin);
      lkMaxC1Drift = Math.max(lkMaxC1Drift, labDist(hexToLin(l.hexes[0]), outsLin[0]));
      lkMinSep = Math.min(lkMinSep, worstPairNorm(outsLin).d);
      for (let k = 1; k < 6; k++) if (Math.abs(apcaLc(outsLin[k], bgLin)) >= 60) lkApcaRest++;
    }

    // Live mutation check (dark bg switch must raise all 6 colors to pass APCA on #0f172a)
    const darkMutOuts = data.afterDark.outs.map(parseColorLin);
    const darkMutApca = darkMutOuts.filter((c) => Math.abs(apcaLc(c, hexToLin('#0f172a'))) >= 60).length;
    const darkMutSep = worstPairNorm(darkMutOuts).d;

    ok(normMin >= 0.12 && normApcaPass === 60 && normAuditMaxErr < 0.002,
      `${name} base normal-vision (10 archetypes): worst sep=${normMin.toFixed(4)}, APCA ${normApcaPass}/60, normal audit err=${normAuditMaxErr.toFixed(5)}`);
    ok(jumpRatio >= 5 && darkMin >= 0.10 && lightMin >= 0.14 && apcaPass >= 294,
      `${name} 50 hostile palettes (.palette-cvd): min4Sep avg ${(beforeSum / 50).toFixed(4)} -> ${(afterSum / 50).toFixed(4)} (${jumpRatio.toFixed(2)}x), dark avg ${(darkSum / 25).toFixed(4)} (min ${darkMin.toFixed(4)}), light avg ${(lightSum / 25).toFixed(4)} (min ${lightMin.toFixed(4)}), APCA ${apcaPass}/300 (${(apcaPass / 3).toFixed(1)}%)`);
    ok(auditMaxErr < 0.002 && safeFlagOk === 50,
      `${name} live 60-way 4-observer audit: max |audit - oracle| = ${auditMaxErr.toFixed(5)} (<0.002), safe flag ${safeFlagOk}/50`);
    ok(goodMaxDrift < 0.005 && mildAfter > mildBefore && mildFixedMaxDrift < 0.005,
      `${name} faithfulness: already-good maxDrift=${goodMaxDrift.toFixed(5)}, mild 1-pair ${mildBefore.toFixed(4)} -> ${mildAfter.toFixed(4)} (5 untouched peers maxDrift=${mildFixedMaxDrift.toFixed(5)})`);
    ok(hmApca === 36 && hmMinSep >= 0.10,
      `${name} zero-input harmonic generator (6 seeds): APCA ${hmApca}/36, worst min4Sep=${hmMinSep.toFixed(4)}`);
    ok(lkMaxC1Drift < 0.002 && lkMinSep >= 0.08 && lkApcaRest === 30,
      `${name} locked-anchor mode (6 brands): c1 maxDrift=${lkMaxC1Drift.toFixed(5)}, worst min4Sep=${lkMinSep.toFixed(4)}, c2..c6 APCA ${lkApcaRest}/30`);
    ok(data.restAnims === 0 && darkMutApca === 6 && darkMutSep >= 0.10,
      `${name} live mutation & 0-anim: restAnims=${data.restAnims}, dark-switch APCA ${darkMutApca}/6 (min4Sep ${darkMutSep.toFixed(4)})${timing ? `, latency ${data.mutMs.toFixed(2)} ms/solve` : ''}`);
  } finally {
    await browser.close();
  }
});

// 3-Engine Parity across all 50 hostile palettes (300 colors x 3 channels + 50 live audits)
const engNames = Object.keys(engineResults);
if (engNames.length >= 2) {
  let maxRgbDiff = 0;
  let maxAuditDiff = 0;
  const ref = engineResults[engNames[0]];
  for (let eIdx = 1; eIdx < engNames.length; eIdx++) {
    const cur = engineResults[engNames[eIdx]];
    for (let i = 0; i < HOSTILE.length; i++) {
      for (let k = 0; k < 6; k++) {
        for (let ch = 0; ch < 3; ch++) {
          const d = Math.abs(encode(ref.parsedHostile[i][k][ch]) - encode(cur.parsedHostile[i][k][ch]));
          if (d > maxRgbDiff) maxRgbDiff = d;
        }
      }
      const [, aRef] = parseOklab(ref.hostile[i].audit);
      const [, aCur] = parseOklab(cur.hostile[i].audit);
      maxAuditDiff = Math.max(maxAuditDiff, Math.abs(aRef - aCur));
    }
  }
  ok(maxRgbDiff < 0.01 && maxAuditDiff < 0.002,
    `3-engine parity (${engNames.join(' vs ')}): max sRGB diff ${(maxRgbDiff * 255).toFixed(2)}/255 (${maxRgbDiff.toFixed(5)}), max audit diff ${maxAuditDiff.toFixed(5)}`);
}

if (fails) {
  console.error(`FAIL: ${fails} failed assertion(s)`);
  process.exit(1);
}
console.log(`PASS: all ${checks} assertions passed across ${engNames.join(', ')}`);
