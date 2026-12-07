// Checks the sheet's matrices against their sources: every sum of three products in it (a * r + b * g + c * b, in any
// variables) is a row of a published matrix to the digits it is written with (within a unit of the last, or 1e-12), or that row times a power of 10 (or by 203, the HDR media white): the
// conversions between CSS Color 4's linear spaces (sRGB, Display P3, Rec. 2020, A98 RGB, ProPhoto RGB, XYZ D65 and D50,
// as Color.js 0.7.1 converts), OkLab's four matrices, Jzazbz's and ICtCp's (Color.js 0.7.1's, CSS Color 4's and CSS
// Color HDR's), and Compositing 1's Lum() weights. .gamut-palette-step's rows, which the build works out from CAM16's
// matrix and MCU's viewing conditions, are counted apart: test/material-check.mjs tests them by their colors. A changed
// digit fails here, however little it moves a color (mutation testing, 2026-10-29: a rec2020 coefficient 2% off at
// every place it is written moved colors by 2e-3, inside the color checks' 1/255 and 2/255).
// Usage: node test/constants-check.mjs   (SHEET= another sheet)
import { readFileSync } from 'node:fs';
import { spectralBands, spectralLights, NEURAL_BANDS, NEURAL_LIGHTS } from '../build/modules/spectral-upsample.mjs';
import { RELIGHT_MATRICES } from '../build/modules/relight.mjs';
import { bradfordMatrix } from '../build/modules/rcs-macros.mjs';
import { inv } from './vendor/v10-cam.mjs';
import { polynomial } from './vendor/v03-train-color-mlp.mjs';
import { spaces } from './ref/methods.mjs';
import { labSpace } from '../build/modules/ciede2000-collapse.mjs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const req = createRequire(import.meta.url), C0 = req('colorjs.io'), Color = C0.default ?? C0;
const src = path.join(path.dirname(req.resolve('colorjs.io')), '../build/spaces/');
const [{ M: OK }, { M: JZ }, { M: IC }] = await Promise.all(['oklab.js', 'jzazbz.js', 'ictcp.js'].map((f) => import(pathToFileURL(path.join(src, f)).href)));
const sheet = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8');
// the references, row by row
const SPACES = ['srgb-linear', 'p3-linear', 'rec2020-linear', 'a98rgb-linear', 'prophoto-linear', 'xyz-d65', 'xyz-d50'];
const REF = [];
for (const a of SPACES) for (const b of SPACES) if (a !== b) { const cols = [0, 1, 2].map((k) => new Color(a, [0, 1, 2].map((j) => +(j === k))).to(b).coords);
  for (let i = 0; i < 3; i++) REF.push([`${a} to ${b}, row ${i + 1}`, cols.map((c) => c[i])]); }
for (const [name, m] of [...Object.entries(OK).map(([k, v]) => [`OkLab ${k}`, v]), ...Object.entries(JZ).map(([k, v]) => [`Jzazbz ${k}`, v]), ...Object.entries(IC).map(([k, v]) => [`ICtCp ${k}`, v])])
  m.forEach((r, i) => REF.push([`${name}, row ${i + 1}`, r]));
REF.push(['Compositing 1 Lum()', [0.3, 0.59, 0.11]]);
// Ottosson's direct sRGB-linear -> LMS matrix (and its transpose + OKLab Jacobian rows used in .gamut-minde-3d)
const SRGB_TO_LMS = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
const LMS_TO_OK = [
  [0.2104542553, 0.7936177850, -0.0040720468],
  [1.9779984951, -2.4285922050, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.8086757660],
];
SRGB_TO_LMS.forEach((r, i) => REF.push([`Ottosson sRGB->LMS, row ${i + 1}`, r]));
for (let j = 0; j < 3; j++) REF.push([`Ottosson sRGB->LMS^T, row ${j + 1}`, [SRGB_TO_LMS[0][j], SRGB_TO_LMS[1][j], SRGB_TO_LMS[2][j]]]);
for (let m = 0; m < 3; m++) REF.push([`2 * Ottosson LMS->OKLab^T, row ${m + 1}`, [2 * LMS_TO_OK[0][m], 2 * LMS_TO_OK[1][m], 2 * LMS_TO_OK[2][m]]]);
for (let m = 0; m < 3; m++) REF.push([`3 * Ottosson LMS->OKLab^T, row ${m + 1}`, [3 * LMS_TO_OK[0][m], 3 * LMS_TO_OK[1][m], 3 * LMS_TO_OK[2][m]]]);
const LAB_SRGB = labSpace('srgb');
LAB_SRGB.M.forEach((r, i) => REF.push([`CIELAB sRGB->XYZ_D50/W, row ${i + 1}`, r]));
for (let j = 0; j < 3; j++) REF.push([`CIELAB sRGB->XYZ_D50/W^T, row ${j + 1}`, [LAB_SRGB.M[0][j], LAB_SRGB.M[1][j], LAB_SRGB.M[2][j]]]);
LAB_SRGB.N.forEach((r, i) => REF.push([`CIELAB XYZ_D50/W->sRGB, row ${i + 1}`, r]));
REF.push(['CIELAB M2^T A0 M2 hyy weights (25, -20, 4)', [25, -20, 4]]);
for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) REF.push([`OKLab Jacobian d(ok${i})/d(rgb${j})`, [LMS_TO_OK[i][0] * SRGB_TO_LMS[0][j], LMS_TO_OK[i][1] * SRGB_TO_LMS[1][j], LMS_TO_OK[i][2] * SRGB_TO_LMS[2][j]]]);
LMS_TO_OK.forEach((r,i)=>REF.push(['Ottosson LMS->OkLab, row '+i,r]));
inv(SRGB_TO_LMS).forEach((r, i) => REF.push([`Ottosson LMS->sRGB, row ${i + 1}`, r]));
const opponent = [[0,1,0],[3.524,-4.066708,0.542708],[0.199076,1.096799,-1.295875]];
inv(opponent).forEach((r,i)=>REF.push(['Safdar et al. inverse opponent matrix, row '+i,r]));
// The spectral integrator groups three successive wavelengths per color, then
// halves the terms in a balanced mix tree. Recover its rows from CIE weights.
const groupCount=Math.ceil(spectralBands.length/3), leaves=2**Math.ceil(Math.log2(groupCount));
const cieRows=Object.entries(spectralLights).flatMap(([light,weights])=>
  Array.from({length:groupCount},(_,i)=>[0,1,2].map(ch=>[
    'CIE '+light+', band '+spectralBands[3*i]+', channel '+ch,
    [0,1,2].map(j=>leaves*(weights[3*i+j]?.[ch]??0))
  ])).flat());
// Fitted 9-band Kubelka-Munk quadrature weights (3 groups, exact 3-way mix average -> scaled by 3).
for (const [light, rows] of Object.entries(NEURAL_LIGHTS)) {
  for (let k = 0; k < rows.length; k += 3) for (const c of [0, 1, 2])
    cieRows.push(['CIE ' + light + ' 9-band quadrature at ' + NEURAL_BANDS[k], [0, 1, 2].map(j => 3 * (rows[k + j]?.[c] ?? 0))]);
}
const networkRows = [];
const weightsFor = name => JSON.parse(readFileSync(new URL('../build/'+name+'-mlp.json',import.meta.url)));
for (const name of ['spectral','print','repair']) {
  for (const {weights} of weightsFor(name)) for (const row of weights) {
    for (let j=0; j<row.length; j+=3) for (const scale of [1,2,4,8])
      networkRows.push([name+' weights × '+scale, row.slice(j,j+3).map(v=>v*scale)]);
  }
}
const combine = (a,b) => a.map(row => [0,1,2].map(k=>row.reduce((sum,x,j)=>sum+x*b[j][k],0)));
const samples = weightsFor('quadrature');
for (let k=0; k<samples.length; k+=3) {
  const group=samples.slice(k,k+3);
  for(const row of combine(group.map(({t})=>[t*t,t,1]),polynomial))
    networkRows.push(['inverse spectral sigmoid basis',row]);
  for(const c of [0,1,2])networkRows.push(['trained D65 quadrature',group.map(({w})=>-1.4*w[c])]);
}
for(const row of combine(spaces.srgb.fromXYZ,polynomial))
  networkRows.push(['spectral coefficients in linear sRGB',row]);
networkRows.push(['WCAG 2 relative luminance',[.2126,.7152,.0722]]);
// APCA W3 0.0.98G-4g luminance weights scaled by 1000^-2.4 for the 0-pow() scaled sRGB transfer in contrast-score
networkRows.push(['APCA W3 0.0.98G-4g luminance / 1000^2.4',[0.2126729,0.7151522,0.072175].map((w)=>w/(1000**2.4))]);
// Machado, Oliveira & Fernandes (2009) severity-1.0 linear-sRGB CVD simulation matrices
for (const [kind, mat] of [
  ['Machado 2009 protan', [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]]],
  ['Machado 2009 deutan', [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]]],
  ['Machado 2009 tritan', [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]]],
]) mat.forEach((r, i) => {
  REF.push([`${kind}, row ${i + 1}`, r]);
  // the solvers blend by severity as c + s (M - I) c, so they write the row less the identity's
  REF.push([`${kind}, row ${i + 1} less the identity's`, r.map((x, j) => +(x - (i === j ? 1 : 0)).toFixed(6))]);
});
// Bradford chromatic adaptation cone matrix, inverse, and composed D65->D50 / D65->A XYZ matrices (CSS Color 4 §19 / Lindbloom)
for (const [kind, mat] of [
  ['Bradford XYZ->LMS', [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]]],
  ['Bradford LMS->XYZ', [[0.9869929055, -0.1470542564, 0.1599626517], [0.4323052697, 0.5183602715, 0.0492912282], [-0.0085286646, 0.0400428217, 0.9684866958]]],
  ['Bradford D65->D50', bradfordMatrix('d65', 'd50')],
  ['Bradford D65->A', bradfordMatrix('d65', 'a')],
]) mat.forEach((r, i) => REF.push([`${kind}, row ${i + 1}`, r]));
// Mallett & Yuksel (EGSR 2019) + CIE illuminants + Bradford pre-integrated relight matrices
for (const [ill, modes] of Object.entries(RELIGHT_MATRICES))
  for (const [mode, mat] of Object.entries(modes))
    mat.forEach((r, i) => {
      REF.push([`Relight ${ill} ${mode}, row ${i + 1}`, r]);
      REF.push([`Relight ${ill} ${mode} (5-sig), row ${i + 1}`, r.map((x) => +x.toPrecision(5))]);
    });
// the rows: three products, each a number times a variable (a channel name or a var()), not a call
const N = String.raw`(-?\d*\.?\d+(?:e-?\d+)?)`, V = String.raw`([a-z]\w*(?![\w(])|var\(--[\w-]+\))`;
const ROW = new RegExp(`${N}\\s*\\*\\s*${V} ([+-]) ${N}\\s*\\*\\s*${V} ([+-]) ${N}\\s*\\*\\s*${V}`, 'g');
const owner = (at) => { const before = sheet.slice(0, at), f = before.lastIndexOf('@function'), r = before.lastIndexOf('}\n'); return f > r ? sheet.slice(f, f + 60) : sheet.slice(r, r + 200); };
const rows = new Map(), derivedRows = [...cieRows, ...networkRows];
for (const x of sheet.matchAll(ROW)) {
  const firstSign=sheet.slice(Math.max(0,x.index-3),x.index)==='-1*'?-1:1;
  const lit = [x[1], x[4], x[7]], v = [firstSign * +x[1], (x[3] === '-' ? -1 : 1) * x[4], (x[6] === '-' ? -1 : 1) * x[7]], key = v.join(' ');
  if (rows.has(key)) { rows.get(key).n++; continue; }
  // a unit of the last digit written (some are cut, not rounded), or 1e-12 where a double is written whole
  // (a whole number, 0 or 1, is exact: a 0 in a row is no wildcard)
  const tol = lit.map((t) => { const [m, e] = t.split('e'); if (!m.includes('.') && !e) return 1e-12; return Math.max(10 ** (-((m.split('.')[1] ?? '').length) + (+e || 0)) * 1.0001, 1e-12); });
  // (or by 203, CSS Color HDR's media white in cd/m2, either way)
  let hit=derivedRows.find(([,row])=>row.every((v0,j)=>Math.abs(v[j]-v0)<=tol[j]))?.[0];
  for (const [name, w] of REF) for (let k = -6; k <= 6 && !hit; k++) for (const [f, fn] of [[1, ''], [1 / 203, ' / 203'], [203, ' x 203']]) { const s = 10 ** k * f;
    if (!hit && w.every((y, j) => Math.abs(v[j] - s * y) <= tol[j])) hit = `${name}${k ? `, times 1e${k}` : ''}${fn}`; }
  const own = owner(x.index);
  rows.set(key, { n: 1, hit, line: sheet.slice(0, x.index).split('\n').length, palette: /(?:palette-step|gamut-hct)/.test(own), lut: /gamut-lut-(?:filmic|cine|kodak)/.test(own) });
}
const all = [...rows.values()], matched = all.filter((r) => r.hit), palette = all.filter((r) => !r.hit && r.palette), lut = all.filter((r) => !r.hit && r.lut), bad = [...rows].filter(([, r]) => !r.hit && !r.palette && !r.lut);
console.log(`${matched.length} of ${all.length} distinct rows (${all.reduce((s, r) => s + r.n, 0)} written) match reference matrices, observer weights or trained rows to their digits; ${palette.length} are .gamut-palette-step's own (material-check.mjs); ${lut.length} are the LUT formulas' own (lut-crush-check.mjs)`);
for (const [k, r] of bad) console.log(`  FAIL line ${r.line}: ${k} is no published row`);
// and the rows it found: a sheet that lost its matrices (or none at all) is no pass (51 matched, 6 palette-step's;
// 2026-11-28: okhsl + okhsl-from run in native oklab; 2026-12-07: post-inline hop fusion folds palette-step's Y row)
const MATCHED = 51, PALETTE = 6, few = matched.length < MATCHED || palette.length < PALETTE;
if (few) console.log(`  FAIL ${matched.length} matched rows and ${palette.length} of palette-step's, at least ${MATCHED} and ${PALETTE} known`);
console.log(bad.length || few ? 'FAIL' : 'PASS');
process.exit(bad.length || few ? 1 : 0);
