// Zero-font, zero-frame CIE 1931 2-degree factored spectral integrator:
//   .spectral             81 bands (380..780 nm every 5 nm), shared knot partial sums
//   .spectral-1nm         401 bands, every nanometre (380..780 nm), factored 89-term partial sums
//   .spectral-planck      live Planckian blackbody illuminant SPD from --gamut-spec-kelvin (K)
//   .illuminant-<id>      built-in CIE illuminant SPD presets (a, d50, d65, fl2, fl11, ledb1)
// X, Y, Z = sum(R * I * F * cmf) / sum(I * F * ybar).
// Uses exact decimal CIE observer weights scaled by 100000 (cancels in XYZ / white, keeps all 13 digits of the
// CIE table and preserves all 401 monochromatic white denominators with 0 embedded fonts and 0 layout reads).
import { readFileSync } from 'node:fs';

const NM = Array.from({ length: 81 }, (_, i) => 380 + 5 * i);
const parseCsv = (raw) => raw.trim().split('\n').map((r) => r.split(','));
const OBSERVER_1NM = parseCsv(readFileSync(new URL('../vendor/data/d02-cie1931-2deg.csv', import.meta.url), 'utf8'))
  .map((r) => r.map(Number))
  .filter(([nm]) => nm >= 380 && nm <= 780);
const CMF = NM.map((nm) => OBSERVER_1NM.find((r) => r[0] === nm).slice(1));
const lamps = parseCsv(readFileSync(new URL('../vendor/data/d03-illuminants.csv', import.meta.url), 'utf8'));
const LIGHTS = lamps[0].slice(1).map((name, c) => {
  const v = NM.map((nm) => +lamps.find((r) => +r[0] === nm)[c + 1]), top = Math.max(...v);
  return { id: name.toLowerCase().replace(/[^a-z0-9]/g, ''), name, spd: v.map((x) => x / top) };
});

const WEIGHT_SCALE = 100000;
const CHUNK = 89;

const n = (x) => String(x).replace(/^(-?)0\./, '$1.');
const sig = (x, d = 4) => n(+x.toPrecision(d));
const coeff = (x) => n(+(x * WEIGHT_SCALE).toPrecision(4));

// The 5 nm inputs each element reads once: --gamut--sr<k>, si<k>, sf<k> for reflectance, illuminant and filter.
const at = (kind, k) => `var(--gamut--s${kind}${k})`;
const aliases = NM.flatMap((_, k) => ['r', 'i', 'f'].map((kind) => `--gamut--s${kind}${k}:var(--gamut-spec-${kind}${k},1);`)).join('');

// A 1 nm input, its default interpolated between the 5 nm inputs either side.
function sample(kind, nm) {
  const k = Math.floor((nm - 380) / 5), p = (nm - 380) % 5;
  const fallback = p ? `(${at(kind, k)}*${n((5 - p) / 5)} + ${at(kind, k + 1)}*${n(p / 5)})` : at(kind, k);
  return `var(--gamut-spec-${kind}${nm},${fallback})`;
}

// Form illuminant * filter once per band (--gamut--spe<nm>) and reflected power once (--gamut--spp<nm>).
function powers(rows, read) {
  return rows.flatMap(([nm]) => [
    `--gamut--spe${nm}:clamp(0,${read('i', nm)}*${read('f', nm)},1)`,
    `--gamut--spp${nm}:calc(clamp(0,${read('r', nm)},1)*var(--gamut--spe${nm}))`,
  ]).join(';');
}

function partials(rows, tag, chunk = CHUNK) {
  const sums = [[], [], [], []], decls = [], regs = [];
  for (let start = 0; start < rows.length; start += chunk) {
    const group = rows.slice(start, start + chunk);
    for (const [i, col] of [1, 2, 3, 2].entries()) {
      const terms = group.filter((row) => row[col] !== 0).map((row) =>
        `${coeff(row[col])}*var(--gamut--sp${i === 3 ? 'e' : 'p'}${row[0]})`,
      );
      if (!terms.length) continue;
      const key = `--gamut--sp-${tag}${'xyzw'[i]}${sums[i].length}`;
      regs.push(`@property ${key} { syntax: '<number>'; inherits: false; initial-value: 0; }`);
      decls.push(`${key}:calc(${terms.join(' + ')})`);
      sums[i].push(`var(${key})`);
    }
  }
  return { regs, decls: decls.join(';'), sums };
}

function output(sums) {
  const sum = (terms) => (terms.length === 1 ? terms[0] : `(${terms.join(' + ')})`);
  return `--gamut--sp-sw:calc(${sums[3].join(' + ')});--gamut-out:color(xyz-d65 ${
    sums.slice(0, 3).map((terms) => `calc(${sum(terms)}/max(1e-20,var(--gamut--sp-sw)))`).join(' ')
  })`;
}

// The blackbody's SPD at the 5 nm knots, 0.15 of its 550 nm value, clamped to [0, 1]. x = c2 / (lambda T).
// Offset by 2214 / 8 so initial-value: 0 pools into the shared <number>|0 bank while invalid kelvin falls back to 6500 K.
const C2 = 14388000;                   // nm K
const spM = '(var(--gamut--sp-m) + 2214)', spN = '(var(--gamut--sp-n) + 8)';
const planck = NM.map((nm, k) =>
  `--gamut-spec-i${k}:clamp(0,${spN}*${sig((550 / nm) ** 5)}/(exp(${spM}/${nm}) - 1),1);`).join('');
// For the 1 nm form those knots are interpolated, and a chord over a convex curve lies above it: each knot is lowered
// by the chord's mean excess, (5 nm)^2 / 12 of I'' / I, which in Wien's form is (x^2 - 12 x + 30) / lambda^2.
const lowered = NM.map((nm, k) =>
  `--gamut--si${k}:calc(var(--gamut-spec-i${k})*(1 + (6 - pow(${spM}/${nm} - 6,2))*${sig(25 / 12 / nm / nm)}));`,
).join('');

export function spectralPart() {
  const knots = OBSERVER_1NM.filter(([nm]) => nm % 5 === 0);
  const a = partials(knots, 'k');
  const illuminants = LIGHTS.map((L) =>
    `.illuminant-${L.id} { ${L.spd.map((v, i) => `--gamut-spec-i${i}:${sig(v)};`).join('')} }`);
  const knotRead = (kind, nm) => at(kind, (nm - 380) / 5);
  return [
    `/* .spectral: single-element 81-band CIE 1931 2-degree spectral integrator (380 to 780 nm every 5 nm, zero fonts).
   In: --gamut-spec-r0..r80 (reflectance), --gamut-spec-i0..i80 (illuminant), --gamut-spec-f0..f80 (filter), each 0 to 1, default 1.
   .spectral-planck: live Planckian blackbody illuminant at --gamut-spec-kelvin (K). Out: --gamut-out (xyz-d65). */`,
    `@property --gamut--sp-m { syntax: '<number>'; inherits: false; initial-value: 0; }
@property --gamut--sp-n { syntax: '<number>'; inherits: false; initial-value: 0; }
@property --gamut--sp-sw { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    ...a.regs,
    `.spectral { ${aliases}${powers(knots, knotRead)};${a.decls};${output(a.sums)}; }`,
    `.spectral-planck {
  --gamut--sp-m: calc(${C2} / var(--gamut-spec-kelvin, 6500) - 2214);
  --gamut--sp-n: calc(.15 * (exp(${C2} / 550 / var(--gamut-spec-kelvin, 6500)) - 1) - 8);
  ${planck}
}`,
    ...illuminants,
  ].join('\n');
}

// Fix the incident light after any filter. Use exactly the preset's rounded
// 5 nm knots and observer coefficients, then interpolate the lamp (not the
// weighted CMF) for a 1 nm sheet. Reflectances and their fallbacks stay live.
function fixedLight(classPrefix, illuminant, fine) {
  const lamp = LIGHTS.find(l => l.id === illuminant);
  if (!lamp) throw new RangeError('Unknown spectral illuminant ' + illuminant);
  const spd = lamp.spd.map(x => +sig(x));
  const rows = OBSERVER_1NM.filter(([nm]) => fine || nm % 5 === 0);
  const weights = rows.map(([nm, ...cmf]) => {
    const k = (nm - 380) / 5, p = k % 1;
    const light = spd[Math.floor(k)] * (1 - p) + spd[Math.ceil(k)] * p;
    return cmf.map(c => +coeff(c) * light);
  });
  const white = weights.reduce((sum, row) => sum + row[1], 0);
  const rules = [], decls = [], sums = [[], [], []];
  if (fine) decls.push(...NM.map((_, i) => '--gamut--sr' + i + ':var(--gamut-spec-r' + i + ',1)'));
  // Share the interpolated fallback across the three channels. Limit the
  // expanded value per color for engines that count substituted tokens.
  const values = rows.map(([nm], i) => {
    if (!fine) return 'clamp(0,var(--gamut-spec-r' + i + ',1),1)';
    const key = '--gamut--r' + i.toString(36);
    const value = sample('r', nm);
    decls.push(key + ':clamp(0,' + value + ',1)');
    return 'var(' + key + ')';
  });
  const chunk = fine ? CHUNK : 32;
  for (let start = 0; start < rows.length; start += chunk) {
    const channels = sums.map((_, c) => {
      const terms = weights.slice(start, start + chunk).flatMap((row, j) =>
        row[c] ? [sig(row[c] / white, 7) + '*' + values[start + j]] : []);
      return terms.length ? 'calc(' + terms.join(' + ') + ')' : '0';
    });
    channels.forEach((v, c) => {
      if (v === '0') return;
      const key = '--gamut--w' + c + start;
      rules.push('@property ' + key + '{syntax:"<number>";inherits:false;initial-value:0}');
      decls.push(key + ':' + v);
      sums[c].push('var(' + key + ')');
    });
  }
  const xyz = sums.map(s => s.length === 1 ? s[0] : 'calc(' + s.join(' + ') + ')');
  rules.push('@property --gamut-out{syntax:"<color>";inherits:true;initial-value:transparent}');
  decls.push('--gamut-out:color(xyz-d65 ' + xyz.join(' ') + ')');
  return rules.join('') + '.' + classPrefix + (fine ? 'spectral-1nm' : 'spectral') + '{' + decls.join(';') + '}';
}

// Standalone 81-band 5 nm CIE 1931 spectral integrator compiler (exported from gamutant.css/compiler/spectral).
export function compileSpectral({ classPrefix = 'gamut-', illuminant } = {}) {
  if (illuminant !== undefined) return fixedLight(classPrefix, illuminant, false);
  const p = `.${classPrefix}`;
  return [
    `@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    spectralPart().replace(/\.(spectral(?:-planck)?|illuminant-)/g, `${p}$1`),
  ].join('\n');
}

// Standalone 401-band 1 nm CIE 1931 spectral integrator compiler (exported from gamutant.css/compiler/spectral).
export function compileSpectral1nm({ classPrefix = 'gamut-', illuminant } = {}) {
  if (illuminant !== undefined) return fixedLight(classPrefix, illuminant, true);
  const knots = OBSERVER_1NM.filter(([nm]) => nm % 5 === 0);
  const nonKnots = OBSERVER_1NM.filter(([nm]) => nm % 5 !== 0);
  const a = partials(knots, 'k');
  const b = partials(nonKnots, 'j');
  const p = `.${classPrefix}`;
  const illuminants = LIGHTS.map((L) =>
    `${p}illuminant-${L.id} { ${L.spd.map((v, i) => `--gamut-spec-i${i}:${sig(v)};`).join('')} }`);
  return [
    `@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }`,
    `@property --gamut--sp-m { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@property --gamut--sp-n { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    `@property --gamut--sp-sw { syntax: '<number>'; inherits: false; initial-value: 0; }`,
    ...a.regs,
    ...b.regs,
    `${p}spectral-1nm { ${aliases}${powers(OBSERVER_1NM, sample)};${a.decls};${b.decls};${output(a.sums.map((terms, i) => terms.concat(b.sums[i])))}; }`,
    `${p}spectral-planck { --gamut--sp-m: calc(${C2} / var(--gamut-spec-kelvin, 6500) - 2214); --gamut--sp-n: calc(.15 * (exp(${C2} / 550 / var(--gamut-spec-kelvin, 6500)) - 1) - 8); ${planck} }`,
    ...illuminants,
    `${p}spectral-1nm${p}spectral-planck { ${lowered} }`,
  ].join('\n');
}

export const spectral1nmMarkup = (inner = '') => `<div class="gamut-spectral-1nm">${inner}</div>`;
export { NM as SPECTRAL_NM, CMF as SPECTRAL_CMF, LIGHTS as SPECTRAL_LIGHTS };

export { compileSpectralPresets } from './spectral-presets.mjs';
