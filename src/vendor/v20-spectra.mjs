// A color as a surface with a reflectance spectrum, and that surface under other lights, in CSS alone.
// The surface: Mallett & Yuksel 2019's sRGB basis (EGSR 2019, doi:10.2312/SR.20191216; data/spectra/mallett2019-srgb.csv,
// 380 to 780 nm a 5 nm), a reflectance that is the color's linear sRGB channels times three basis spectra, so a surface
// of that color under D65 and the CIE 1931 2° observer. Under a CIE illuminant (A, D50, D65, FL2, FL11, LED-B1;
// data/spectra/illuminants.csv) its tristimulus values are the reflectance times the illuminant times the observer
// (lab/kelvin/data/cie1931-2deg.csv, the same table colour-science ships), summed and scaled so the illuminant's own
// white has Y = 1 (colour-science's sd_to_XYZ, method Integration), then adapted to the display's white, CSS Color 4's
// D65 (x 0.3127, y 0.3290), by the Bradford transform: all of it linear in the three channels, so one 3 x 3 matrix an
// illuminant, compiled here. A second surface of the same D65 color comes from Otsu, Yamamoto & Hachisuka 2018
// (Computer Graphics Forum 37(6), doi:10.1111/cgf.13332; data/spectra/otsu2018.json): a cluster picked by the color's xy
// through their selector tree, the cluster's mean plus three basis spectra weighted to give the color's XYZ exactly
// (380 to 730 nm a 10 nm, put on the 5 nm grid as colour-science aligns them, Sprague interpolation and constant past
// 730, and summed the same way; not clipped to 0..1), affine in XYZ within a cluster. How far the two surfaces part under
// each light is the metamerism index of ISO 18314-4 (CIE 15's special metamerism index, change in illuminant) as
// colour-science computes it: the second surface's XYZ under the test light corrected multiplicatively by the two
// surfaces' ratio under D65, both to CIE L*a*b* against the test light's white, their CIE 1976 color difference.
//   .color-spectra reads .gamut-color-extract's --gamut-srgb-linear-r/-g/-b (extract-srgb-linear) and --gamut-x/-y/-z, and
//   writes, for each illuminant <i> in a, d50, d65, fl2, fl11, led-b1:
//     --spectra-<i>-x, -y, -z         the surface's color under it, adapted to D65 (for color(xyz-d65 …))
//     --spectra-<i>-ix, -iy, -iz      its tristimulus values under it, unadapted, white Y = 1
//     --spectra-otsu-<i>-x … -iz      the same for the Otsu surface
//     --spectra-<i>-mi                the metamerism index between the two surfaces, D65 the reference

//   name as text that adds them up, so it reaches var() as the double calc() worked out; constants are full doubles
//   markup() prints the reflectance curves' elements: .color-spectra-bars (81 masks over a spectrum, each as tall as 1
//   minus the Mallett reflectance at its wavelength, clamped to 0..1) and .color-spectra-dots (36 dots, each as high as
//   the Otsu reflectance at its wavelength, clamped), each filling the positioned box they are placed in.
//   spectra() -> { css, markup, ILL, WL, WL10, M, A, WHITE, otsu, quality, ... }: the compiled numbers for a check
// Usage: node reference spectra > spectra.css
import { readFileSync } from 'node:fs';
import { keep } from './v06-keep.mjs';
const here = new URL('./data/dir04-spectra/', import.meta.url);
const csv = (f) => readFileSync(new URL(f, here), 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').map(Number));
export const ILL = ['A', 'D50', 'D65', 'FL2', 'FL11', 'LED-B1'], key = (n) => n.toLowerCase();
export const BASIS = csv('mallett2019-srgb.csv'), SPD = csv('illuminants.csv');
export const WL = BASIS.map((r) => r[0]), WL10 = WL.filter((nm) => nm % 10 === 0 && nm <= 730);
const CMF1 = readFileSync(new URL('./data/d02-cie1931-2deg.csv', import.meta.url), 'utf8').trim().split('\n').map((l) => l.split(',').map(Number));
const cmfAt = (nm) => CMF1.find((r) => r[0] === nm).slice(1);
export const OTSU = JSON.parse(readFileSync(new URL('otsu2018.json', here), 'utf8'));
export const quality = JSON.parse(readFileSync(new URL('quality.json', here), 'utf8'));
// CSS Color 4's D65 white, the white of xyz-d65, and the Bradford transform (Lam 1985, as CSS Color 4 and colour-science use it)
export const WHITE = [0.3127 / 0.3290, 1, (1 - 0.3127 - 0.3290) / 0.3290];
const BRADFORD = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
const mul = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, v, k) => s + v * B[k][j], 0)));
const mulv = (A, v) => A.map((r) => r.reduce((s, x, k) => s + x * v[k], 0));
const T = (A) => A[0].map((_, j) => A.map((r) => r[j]));
const inv3 = (m) => { const [[a, b, c], [d, e, f], [g, h, i]] = m, D = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [[(e * i - f * h) / D, (c * h - b * i) / D, (b * f - c * e) / D], [(f * g - d * i) / D, (a * i - c * g) / D, (c * d - a * f) / D], [(d * h - e * g) / D, (b * g - a * h) / D, (a * e - b * d) / D]]; };
// the Bradford adaptation from a white to CSS's D65, as a matrix on XYZ
export const bradford = (from) => { const s = mulv(BRADFORD, from), d = mulv(BRADFORD, WHITE); return mul(inv3(BRADFORD), mul([[d[0] / s[0], 0, 0], [0, d[1] / s[1], 0], [0, 0, d[2] / s[2]]], BRADFORD)); };
// an illuminant's integration on a grid: T (3 x n), XYZ = T . reflectance, with the illuminant's white at Y = 1
const integrate = (nms, S) => { const cmf = nms.map(cmfAt), k = 1 / S.reduce((s, v, i) => s + v * cmf[i][1], 0); return [0, 1, 2].map((j) => S.map((v, i) => k * v * cmf[i][j])); };
export const M = {}, A = {}, WHITES = {}, TI = {}, otsu = {};
ILL.forEach((n, c) => {
  const S5 = SPD.map((r) => r[c + 1]), T5 = integrate(WL, S5);
  TI[n] = T5;                                                // 3 x 81: XYZ under n of a 5 nm reflectance
  M[n] = mul(T5, BASIS.map((r) => r.slice(1)));              // linear sRGB -> XYZ under n (Mallett)
  WHITES[n] = T5.map((r) => r.reduce((s, v) => s + v, 0));   // a reflectance of 1
  A[n] = bradford(WHITES[n]);
});
// Otsu: per cluster, the D65 solve with its 10 nm samples put on the 5 nm grid (OTSU.to5nm, colour-science's alignment),
// then each illuminant's affine map on the color's XYZ, all on the one grid the Mallett surface uses
{
  const T5 = Object.fromEntries(ILL.map((n, c) => [n, mul(integrate(WL, SPD.map((r) => r[c + 1])), OTSU.to5nm)]));   // 3 x 36 on the 10 nm samples
  otsu.T5 = T5;
  otsu.clusters = OTSU.means.map((mean, c) => {
    const B = OTSU.basis[c], Mc = T(B.map((b) => mulv(T5.D65, b))), Minv = inv3(Mc), mu = mulv(T5.D65, mean);
    const K = mul(T(B), Minv);                                   // 36 x 3: reflectance = mean + K (XYZ - mu)
    const alpha = mean.map((m, k) => m - K[k].reduce((s, v, j) => s + v * mu[j], 0));
    const per = Object.fromEntries(ILL.map((n) => { const N = mul(T5[n], K), a = mulv(T5[n], mean).map((v, j) => v - N[j].reduce((s, x, i) => s + x * mu[i], 0)); return [n, { N, a, NA: mul(A[n], N), aA: mulv(A[n], a) }]; }));
    return { Mc, Minv, mu, K, alpha, per };
  });
  // the selector tree's leaves as products of 0-or-1 indicators over x (direction 0) and y (1)
  const leaves = [], walk = (row, path) => { const [o, d, lo, hi] = OTSU.selector[row]; for (const [idx, less] of [[lo, true], [hi, false]]) { const p = [...path, [o, d, less]]; if (idx < 0) walk(-idx, p); else leaves[idx] = p; } };
  walk(0, []); otsu.leaves = leaves;
  otsu.select = (x, y) => { let i = 0; for (;;) { const [o, d, lo, hi] = OTSU.selector[i], idx = (d ? y : x) <= o ? lo : hi; if (idx < 0) i = -idx; else return idx; } };
}
// a constant as the double JS holds, every digit
const N = (x) => String(+x);
export function spectra() {
  // the cluster flags stay registered numbers (0 or 1, read by the dots below); every other number is kept (./keep.mjs)
  const reg = (n) => `@property ${n} { syntax: '<number>'; inherits: true; initial-value: 0; }`;
  const R = 'var(--gamut-srgb-linear-r, 0)', G = 'var(--gamut-srgb-linear-g, 0)', Bl = 'var(--gamut-srgb-linear-b, 0)';
  const X = 'var(--gamut-x, 0)', Y = 'var(--gamut-y, 0)', Z = 'var(--gamut-z, 0)';
  const lin = (row, vars) => row.map((v, k) => `${N(v)} * ${vars[k]}`).join(' + ');
  const props = [], decl = [], kept = [];
  const K = (name, expr) => { const k = keep(name, expr); kept.push(...k.props); decl.push(...k.decls); };
  // the Otsu cluster's weights: 1 on the leaf the color's xy reaches, 0 elsewhere
  const sum = `max(1e-9, ${X} + ${Y} + ${Z})`, xy = [`var(--_sp-cx)`, `var(--_sp-cy)`];
  decl.push(`--_sp-cx: calc(${X} / ${sum}); --_sp-cy: calc(${Y} / ${sum});`);
  otsu.leaves.forEach((path, c) => { props.push(`--_sp-w${c}`); decl.push(`--_sp-w${c}: calc(${path.map(([o, d, less]) => (less ? `clamp(0, 1 + (${N(o)} - ${xy[d]}) * 1e9, 1)` : `(1 - clamp(0, 1 + (${N(o)} - ${xy[d]}) * 1e9, 1))`)).join(' * ')});`); });
  const W = otsu.leaves.map((_, c) => `var(--_sp-w${c})`);

  const E = N(216 / 24389), KAPPA = N(24389 / 27);
  const f = (t) => `(clamp(0, sign(${t} - ${E}), 1) * pow(max(${t}, ${E}), 1 / 3) + (1 - clamp(0, sign(${t} - ${E}), 1)) * (${KAPPA} * ${t} + 16) / 116)`;
  for (const n of ILL) {
    const k = key(n), AM = mul(A[n], M[n]), w = WHITES[n];
    for (const [suffix, mat] of [['', AM], ['i', M[n]]]) ['x', 'y', 'z'].forEach((ch, j) => K(`--spectra-${k}-${suffix}${ch}`, `(${lin(mat[j], [R, G, Bl])})`));
    for (const [suffix, NA, aA] of [['', 'NA', 'aA'], ['i', 'N', 'a']]) ['x', 'y', 'z'].forEach((ch, j) => { const v = `--_sp-otsu-${k}-${suffix}${ch}`;
      decl.push(`${v}: calc(${otsu.clusters.map((cl, c) => `${W[c]} * (${N(cl.per[n][aA][j])} + ${lin(cl.per[n][NA][j], [X, Y, Z])})`).join(' + ')});`); K(`--spectra-otsu-${k}-${suffix}${ch}`, `var(${v})`); });
    // the metamerism index: the Otsu surface under n, corrected by the surfaces' ratio under D65, against the Mallett surface, Lab against n's white
    const std = ['x', 'y', 'z'].map((ch) => `var(--spectra-${k}-i${ch})`), spl = ['x', 'y', 'z'].map((ch) => `var(--spectra-otsu-${k}-i${ch})`);
    const stdR = ['x', 'y', 'z'].map((ch) => `var(--spectra-d65-i${ch})`), splR = ['x', 'y', 'z'].map((ch) => `var(--spectra-otsu-d65-i${ch})`);
    const corr = spl.map((v, j) => `(${v} * ${stdR[j]} / max(${splR[j]}, 1e-30))`);   // the guard only for a black color
    const F = (v, s) => [0, 1, 2].map((j) => { const h = `--_sp-${k}-f${s}${'xyz'[j]}`; decl.push(`${h}: calc(${f(`${v[j]} / ${N(w[j])}`)});`); return `var(${h})`; });
    const f1 = F(std, 1), f2 = F(corr, 2), dL = `116 * (${f1[1]} - ${f2[1]})`, da = `500 * ((${f1[0]} - ${f2[0]}) - (${f1[1]} - ${f2[1]}))`, db = `200 * ((${f1[1]} - ${f2[1]}) - (${f1[2]} - ${f2[2]}))`;
    K(`--spectra-${k}-mi`, `hypot(${dL}, ${da}, ${db})`);
  }
  const bars = BASIS.map((r, k) => `.color-spectra-bars > i:nth-child(${k + 1}) { height: calc((1 - clamp(0, ${lin(r.slice(1), [R, G, Bl])}, 1)) * 100%); }`);
  const dots = WL10.map((nm, k) => `.color-spectra-dots > i:nth-child(${k + 1}) { bottom: calc(clamp(0, ${otsu.clusters.map((cl, c) => `${W[c]} * (${N(cl.alpha[k])} + ${lin(cl.K[k], [X, Y, Z])})`).join(' + ')}, 1) * 100%); }`);
  const css = `/* .color-spectra: the color as a reflecting surface (Mallett & Yuksel 2019's sRGB basis, and Otsu, Yamamoto & Hachisuka 2018's
   clusters) under CIE illuminants ${ILL.join(', ')}, Bradford-adapted to D65, and the two surfaces' metamerism index
   (ISO 18314-4, CIE 1976), written by gamut's reference spectra. In: .gamut-color-extract's --gamut-srgb-linear-r/-g/-b
   and --gamut-x/-y/-z. Out: --spectra-<illuminant>-x/-y/-z (adapted), -ix/-iy/-iz (under the light), --spectra-otsu-… the
   same, --spectra-<illuminant>-mi. */
${props.map(reg).join('\n')}
${kept.join('\n')}
.color-spectra { ${decl.join('\n  ')} }
.color-spectra-bars, .color-spectra-dots { position: absolute; inset: 0; display: flex; align-items: flex-start; }
.color-spectra-bars > i { flex: 1; display: block; } .color-spectra-dots > i { position: absolute; display: block; }
${WL10.map((nm, k) => `.color-spectra-dots > i:nth-child(${k + 1}) { left: ${N((nm - WL[0]) / (WL.at(-1) - WL[0]) * 100)}%; }`).join('\n')}
${bars.join('\n')}
${dots.join('\n')}
`;
  const markup = () => `<span class="color-spectra-bars">${'<i></i>'.repeat(WL.length)}</span><span class="color-spectra-dots">${'<i></i>'.repeat(WL10.length)}</span>`;
  return { css, markup, ILL, WL, WL10, M, A, WHITES, WHITE, TI, BASIS, SPD, otsu, quality };
}
// the same numbers in JS, for a check: the surfaces of linear sRGB rgb (xyz: the color's XYZ) under each illuminant
export function surfaces(rgb, xyz) {
  const sum = Math.max(1e-9, xyz[0] + xyz[1] + xyz[2]), c = otsu.select(xyz[0] / sum, xyz[1] / sum), cl = otsu.clusters[c];
  const out = { cluster: c, mallett: BASIS.map((r) => r[1] * rgb[0] + r[2] * rgb[1] + r[3] * rgb[2]), otsu: cl.alpha.map((a, k) => a + cl.K[k].reduce((s, v, j) => s + v * xyz[j], 0)), ill: {} };
  for (const n of ILL) { const raw = mulv(M[n], rgb), oraw = cl.per[n].a.map((a, j) => a + cl.per[n].N[j].reduce((s, v, i) => s + v * xyz[i], 0)); out.ill[n] = { raw, adapted: mulv(A[n], raw), oraw, oadapted: mulv(A[n], oraw) }; }
  return out;
}
if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(process.argv[2] === '--markup' ? `<div class="color-spectra">${spectra().markup()}</div>\n` : spectra().css);
