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
import { RELIGHT_MATRICES } from '../src/modules/relight.mjs';
import { bradfordMatrix } from '../src/modules/rcs-macros.mjs';
import { M16 as CAM_M16, inv, mmul as camMmul } from '../src/modules/color-constants.mjs';
import { spaces } from './ref/methods.mjs';
import { labSpace } from '../src/modules/ciede2000-collapse.mjs';
import { LINEAR_TO_XYZ } from '../src/modules/active-set-gma.mjs';
import { AGX_IN, AGX_OUT, ACES_IN, ACES_OUT } from '../src/modules/hdr-tone.mjs';
import { PRESS_PROFILES } from '../src/modules/soft-proof.mjs';
import { SPECTRAL_31_CMF, SPECTRAL_31_BASIS, SPECTRAL_31_METAMERS, SPECTRAL_31_ILLUMINANTS } from '../src/modules/spectral-31.mjs';
import { ZCAM_WHITES } from '../src/modules/zcam.mjs';
import { DALTONIZE_DELTA } from '../src/modules/daltonize.mjs';
const polynomial = inv([610, 550, 452].map((nm) => { const t = (nm - 550) / 150; return [t * t, t, 1]; }));
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const req = createRequire(import.meta.url), C0 = req('colorjs.io'), Color = C0.default ?? C0;
const src = path.join(path.dirname(req.resolve('colorjs.io')), '../src/spaces/');
const [{ M: OK }, { M: JZ }, { M: IC }] = await Promise.all(['oklab.js', 'jzazbz.js', 'ictcp.js'].map((f) => import(pathToFileURL(path.join(src, f)).href)));
const sheet = readFileSync(process.env.SHEET ?? new URL('../dist/all.css', import.meta.url), 'utf8');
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
for (const sp of ['srgb', 'display-p3', 'rec2020']) {
  const { M, N } = labSpace(sp);
  M.forEach((r, i) => REF.push([`CIELAB ${sp}->XYZ_D50/W, row ${i + 1}`, r]));
  for (let j = 0; j < 3; j++) REF.push([`CIELAB ${sp}->XYZ_D50/W^T, row ${j + 1}`, [M[0][j], M[1][j], M[2][j]]]);
  N.forEach((r, i) => REF.push([`CIELAB XYZ_D50/W->${sp}, row ${i + 1}`, r]));
  // Quadratic-form metric rows [N[x][0]*N[y][0], N[x][0]*N[y][2] + N[x][2]*N[y][0], N[x][2]*N[y][2]] for active-set CIEDE2000
  for (const [x, y] of [[0, 0], [1, 1], [2, 2], [0, 1], [0, 2], [1, 2]]) {
    REF.push([`CIELAB ${sp} metric N[${x}]xN[${y}]`, [N[x][0] * N[y][0], N[x][0] * N[y][2] + N[x][2] * N[y][0], N[x][2] * N[y][2]]]);
  }
}
// Multi-gamut OKLab linear-RGB -> LMS matrices (XYZ_TO_LMS * LINEAR_TO_XYZ[dest]), transposes, and inverses
const XYZ_TO_LMS_OK = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
for (const sp of ['display-p3', 'rec2020']) {
  const L2X = LINEAR_TO_XYZ[sp];
  const M = XYZ_TO_LMS_OK.map((r) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * L2X[k][j], 0)));
  M.forEach((r, i) => REF.push([`OkLab ${sp}->LMS, row ${i + 1}`, r]));
  for (let j = 0; j < 3; j++) REF.push([`OkLab ${sp}->LMS^T, row ${j + 1}`, [M[0][j], M[1][j], M[2][j]]]);
  inv(M).forEach((r, i) => REF.push([`OkLab LMS->${sp}, row ${i + 1}`, r]));
}
// CAM16 adapted cone matrices (M16 * diag(rgbD * fl) * LINEAR_TO_XYZ[dest] * 100), transposes, and inverses for .gamut-cam16-fit
const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
const wp16 = [95.047, 100, 108.883];
const y50 = 100 * ((50 + 16) / 116) ** 3;
const La16 = (200 / Math.PI) * y50 / 100;
const W16 = M16.map((r) => r[0] * wp16[0] + r[1] * wp16[1] + r[2] * wp16[2]);
const dAd16 = Math.min(1, Math.max(0, 1 - Math.exp((-La16 - 42) / 92) / 3.6));
const rgbD16 = W16.map((w) => dAd16 * (100 / w) + 1 - dAd16);
const k4_16 = (1 / (5 * La16 + 1)) ** 4, fl16 = k4_16 * La16 + 0.1 * (1 - k4_16) ** 2 * Math.cbrt(5 * La16);
// Direct xyz-d65 -> CAM16 adapted cone matrix (M16 * diag(rgbD16 * fl16) * 100) for hardware-ALU .gamut-cam16-fit
M16.map((r, i) => r.map((x) => x * rgbD16[i] * fl16 * 100)).forEach((r, i) => REF.push([`CAM16 xyz-d65->cone, row ${i + 1}`, r]));
for (const sp of ['srgb', 'display-p3', 'rec2020']) {
  const L2X = LINEAR_TO_XYZ[sp];
  const M = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * rgbD16[i] * fl16 * L2X[k][j], 0) * 100));
  M.forEach((r, i) => REF.push([`CAM16 ${sp}->cone, row ${i + 1}`, r]));
  for (let j = 0; j < 3; j++) REF.push([`CAM16 ${sp}->cone^T, row ${j + 1}`, [M[0][j], M[1][j], M[2][j]]]);
  inv(M).forEach((r, i) => REF.push([`CAM16 cone->${sp}, row ${i + 1}`, r]));
}
// CAM16 opponent basis B = [[2, 1, 0.05], [1, -12/11, 1/11], [1/9, 1/9, -2/9]], transpose and inverse
const CAM16_B = [[2, 1, 0.05], [1, -12 / 11, 1 / 11], [1 / 9, 1 / 9, -2 / 9]];
REF.push(['CAM16 opponent a times nine', CAM16_B[1].map(v => 9 * v)]);
CAM16_B.forEach((r, i) => REF.push([`CAM16 opponent basis, row ${i + 1}`, r]));
for (let j = 0; j < 3; j++) REF.push([`CAM16 opponent basis^T, row ${j + 1}`, [CAM16_B[0][j], CAM16_B[1][j], CAM16_B[2][j]]]);
inv(CAM16_B).forEach((r, i) => REF.push([`CAM16 opponent basis^-1, row ${i + 1}`, r]));
REF.push(['CIELAB M2^T A0 M2 hyy weights (25, -20, 4)', [25, -20, 4]]);
for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) REF.push([`OKLab Jacobian d(ok${i})/d(rgb${j})`, [LMS_TO_OK[i][0] * SRGB_TO_LMS[0][j], LMS_TO_OK[i][1] * SRGB_TO_LMS[1][j], LMS_TO_OK[i][2] * SRGB_TO_LMS[2][j]]]);
LMS_TO_OK.forEach((r,i)=>REF.push(['Ottosson LMS->OkLab, row '+i,r]));
inv(SRGB_TO_LMS).forEach((r, i) => REF.push([`Ottosson LMS->sRGB, row ${i + 1}`, r]));
const NS_OK = inv(SRGB_TO_LMS), V_OK = inv(LMS_TO_OK);
for (let k = 0; k < 3; k++) for (let i = 0; i < 3; i++) REF.push([`OkLab 3-vector Gram W${k} row ${i + 1}`, [0, 1, 2].map((m) => NS_OK[i][m] * V_OK[m][k])]);
const opponent = [[0,1,0],[3.524,-4.066708,0.542708],[0.199076,1.096799,-1.295875]];
inv(opponent).forEach((r,i)=>REF.push(['Safdar et al. inverse opponent matrix, row '+i,r]));
// Blender 4.0 AgX & Stephen Hill ACES RRT+ODT tone-mapping matrices (.gamut-hdr-tone)
for (const [name, m] of [['AgX inset', AGX_IN], ['AgX outset', AGX_OUT], ['ACES inset', ACES_IN], ['ACES outset', ACES_OUT]])
  m.forEach((r, i) => REF.push([`${name}, row ${i + 1}`, r]));
// CIECAM16 M16, M16^-1 & Safdar ZCAM fused CONE * M16^-1 / M16 * CONE^-1 (.gamut-zcam, .gamut-cam16-vc, .gamut-hct-vc)
const ZCAM_CONE = camMmul(
  [[0.41478972, 0.579999, 0.0146480], [-0.2015100, 1.120649, 0.0531008], [-0.0166008, 0.264800, 0.6684799]],
  [[1.15, 0, -0.15], [0.34, 0.66, 0], [0, 0, 1]],
);
for (const [name, m] of [
  ['CAM16 M16', CAM_M16],
  ['CAM16 M16^-1', inv(CAM_M16)],
  ['Jzazbz CONE^-1', inv(ZCAM_CONE)],
  ['ZCAM CONE * M16^-1', camMmul(ZCAM_CONE, inv(CAM_M16))],
  ['ZCAM M16 * CONE^-1', camMmul(CAM_M16, inv(ZCAM_CONE))],
]) m.forEach((r, i) => REF.push([`${name}, row ${i + 1}`, r]));
// Default D65 / La=100 / F=1 / Yw=203 fused 1-hop ZCAM forward cone matrix: 203 * CONE * M16^-1 * diag(g_D65) * M16
{
  const d65T = [0.950429, 1, 1.0889], d65W = ZCAM_WHITES.d65;
  const mul3 = (m, v) => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
  const mt = mul3(CAM_M16, d65T), mw = mul3(CAM_M16, d65W);
  const d100 = 1 - Math.exp(-142 / 92) / 3.6;
  const gD65 = [0, 1, 2].map((i) => 1 - d100 + (d100 * mt[i]) / mw[i]);
  const zcD65 = camMmul(camMmul(ZCAM_CONE, inv(CAM_M16)), CAM_M16.map((r, i) => r.map((x) => x * gD65[i])));
  zcD65.forEach((r, i) => REF.push([`ZCAM D65 default 1-hop cone, row ${i + 1}`, r]));
  inv(zcD65).forEach((r, i) => REF.push([`ZCAM D65 default 1-hop cone^-1, row ${i + 1}`, r]));
}
// JzCzhz oklab(0.99, +-0.002 cos/sin) -> xyz-d65 inverse Jacobian: 1/(3 * 0.99^2 * 0.002) * LMS_TO_OK * XYZ_TO_LMS_OK
{
  const jzHueScale = 1 / (3 * 0.99 * 0.99 * 0.002);
  const jzHueM = camMmul(LMS_TO_OK, XYZ_TO_LMS_OK);
  for (const i of [1, 2]) REF.push([`JzCzhz oklab(0.99, +-0.002) hue Jacobian, row ${i + 1}`, jzHueM[i].map((v) => v * jzHueScale)]);
}
// Multi-substrate FOGRA39 / Uncoated / Newsprint Yule-Nielsen Neugebauer Jacobian warm-start inverses (.gamut-soft-proof)
for (const [id, prof] of Object.entries(PRESS_PROFILES)) {
  prof.Minv.forEach((r, i) => {
    REF.push([`Press ${id} YN Minv, row ${i + 1}`, r]);
    REF.push([`Press ${id} YN Minv (2-sig), row ${i + 1}`, r.map((x) => +x.toPrecision(2))]);
  });
}
// Hardware xyz-d50 -> oklab 3-lane cbrt() matrices derived from Color.js Bradford D65->D50 and OkLab M1^-1 / M2^-1 (.gamut-soft-proof)
{
  const brad65to50 = [0, 1, 2].map((k) => new Color('xyz-d65', [0, 1, 2].map((j) => +(j === k))).to('xyz-d50').coords);
  const bradM = [0, 1, 2].map((i) => [0, 1, 2].map((j) => brad65to50[j][i]));
  const okM1Inv = inv(XYZ_TO_LMS_OK);
  const okM1Inv8 = camMmul(okM1Inv, bradM).map((r) => r.map((v) => 0.125 * v));
  okM1Inv8.forEach((r, i) => REF.push([`OkLab 0.125 * M1^-1 * Bradford(D65->D50), row ${i + 1}`, r]));
  const okM2Inv2 = inv(LMS_TO_OK).map((r) => r.map((v) => 2 * v));
  REF.push(['OkLab -> Lab L* (0.001 * 116 * 2 * M2^-1 row 2)', okM2Inv2[1].map((v) => 0.116 * v)]);
  REF.push(['OkLab -> Lab a* (500 * 2 * (M2^-1 row 1 - row 2))', [0, 1, 2].map((j) => 500 * (okM2Inv2[0][j] - okM2Inv2[1][j]))]);
  REF.push(['OkLab -> Lab b* (200 * 2 * (M2^-1 row 2 - row 3))', [0, 1, 2].map((j) => 200 * (okM2Inv2[1][j] - okM2Inv2[2][j]))]);
}
// Machado 2009 opponent-channel Daltonization error projection matrices E_proj * (I - M_cvd) (.gamut-daltonize)
for (const [kind, mat] of Object.entries(DALTONIZE_DELTA)) {
  mat.forEach((r, i) => REF.push([`Daltonize ${kind} delta, row ${i + 1}`, r]));
}
// Illuminant A relight eye matrix conjugated into srgb-linear: inv(LINEAR_TO_XYZ.srgb) * RELIGHT_MATRICES.a.eye * LINEAR_TO_XYZ.srgb (.gamut-pipe)
camMmul(inv(LINEAR_TO_XYZ.srgb), camMmul(RELIGHT_MATRICES.a.eye, LINEAR_TO_XYZ.srgb))
  .forEach((r, i) => REF.push([`Relight A eye srgb-linear, row ${i + 1}`, r]));
const cieRows = [];
const networkRows = [];
// The zero-GN direct face-map MLPs (cam16-fit, ciede2000-fit) store W1, U, V, Ws rows in src/{cam16,c2k}-face.json.
for (const name of ['cam16', 'c2k']) {
  const mlp = JSON.parse(readFileSync(new URL(`../src/${name}-face.json`, import.meta.url)));
  for (const mat of [mlp.W1, mlp.U, mlp.V, mlp.Ws].filter(Boolean)) {
    for (const row of mat) {
      for (let j = 0; j + 2 < row.length; j += 3) {
        for (const scale of [0.5, 1, 2, 4, 8, 16]) {
          networkRows.push([`${name}-face weights × ${scale}`, row.slice(j, j + 3).map(v => v * scale)]);
        }
      }
    }
  }
}
const faceRows = [];
const weightsFor = name => JSON.parse(readFileSync(new URL('../src/'+name+'-mlp.json',import.meta.url)));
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
// Pre-scaled 2x ray-slope luminance and 4-digit APCA 1000^-2.4 luminance rows for sRGB, Display P3, and Rec. 2020
for (const [sp, row] of [['srgb', [0.2126, 0.7152, 0.0722]], ['display-p3', [0.229, 0.6917, 0.0793]], ['rec2020', [0.2627, 0.678, 0.0593]]]) {
  networkRows.push([`WCAG ${sp} 2x ray luminance`, row.map((w) => 2 * w)]);
  networkRows.push([`APCA ${sp} 4-digit luminance / 1000^2.4`, row.map((w) => w / (1000 ** 2.4))]);
}
// APCA W3 0.0.98G-4g luminance weights scaled by 1000^-2.4 for sRGB, Display P3, and Rec. 2020
networkRows.push(['APCA W3 0.0.98G-4g luminance / 1000^2.4',[0.2126729,0.7151522,0.072175].map((w)=>w/(1000**2.4))]);
for (const sp of ['display-p3', 'rec2020']) {
  networkRows.push([`APCA ${sp} luminance / 1000^2.4`, LINEAR_TO_XYZ[sp][1].map((w) => w / (1000 ** 2.4))]);
}
// Machado, Oliveira & Fernandes (2009) severity-1.0 linear-sRGB CVD simulation matrices (and basis-transformed P3 / Rec. 2020)
const X2S_M = inv(LINEAR_TO_XYZ.srgb);
const MACHADO_LIST = [
  ['Machado 2009 protan', [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]]],
  ['Machado 2009 deutan', [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]]],
  ['Machado 2009 tritan', [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]]],
];
const WCAG_W = [0.2126, 0.7152, 0.0722];
for (const [kind, mat] of MACHADO_LIST) {
  mat.forEach((r, i) => {
    REF.push([`${kind}, row ${i + 1}`, r]);
    REF.push([`${kind}, row ${i + 1} less the identity's`, r.map((x, j) => +(x - (i === j ? 1 : 0)).toFixed(6))]);
  });
  // Exact sev=1 WCAG luminance dot combinations WCAG_W^T · diag(u) · M_cvd (1-hop Machado ray folding in .gamut-apca-text)
  for (const [u0, u1, u2] of [[1, 1, 1], [0, 1, 1], [1, 1, 0], [1, 0, 1], [0, 1, 0], [0, 0, 1]]) {
    const row = [0, 1, 2].map((j) => (u0 ? WCAG_W[0] * mat[0][j] : 0) + (u1 ? WCAG_W[1] * mat[1][j] : 0) + (u2 ? WCAG_W[2] * mat[2][j] : 0));
    REF.push([`${kind} WCAG dot (${u0}${u1}${u2})`, row]);
    REF.push([`${kind} 2x WCAG dot (${u0}${u1}${u2})`, row.map((v) => 2 * v)]);
  }
  for (const sp of ['display-p3', 'rec2020']) {
    const OUT = combine(X2S_M, LINEAR_TO_XYZ[sp]), IN = inv(OUT);
    const MD = combine(IN, combine(mat, OUT));
    MD.forEach((r, i) => {
      REF.push([`${kind} (${sp}), row ${i + 1}`, r]);
      REF.push([`${kind} (${sp}), row ${i + 1} less the identity's`, r.map((x, j) => +(x - (i === j ? 1 : 0)).toFixed(6))]);
    });
  }
}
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
// CIE 1931 2-deg 31-band Bradford-fused observer banks, D65 sRGB reflectance basis, and Bradford LMS->sRGB (.gamut-spectral-31)
const BRAD31 = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
const CMF31_B = SPECTRAL_31_CMF.map((c) => BRAD31.map((r) => (r[0] * c[0] + r[1] * c[1] + r[2] * c[2]) / 10.68));
const BANK31_MULT = [16, 16, 16, 16, 16, 16, 16, 16, 8, 8, 4];
for (let k = 0; k < 10; k++) {
  for (let c = 0; c < 3; c++) {
    cieRows.push([`CIE 1931 31-band Bradford bank ${k} ch ${c}`, [0, 1, 2].map((j) => CMF31_B[3 * k + j][c] * BANK31_MULT[k])]);
  }
}
// Fused D65 SPD + Bradford CIE 1931 quadrature banks and .spectral-km 4-term D65 flat-band matrix
{
  const d65Raw = SPECTRAL_31_ILLUMINANTS.d65, mx = Math.max(...d65Raw);
  const d65Q = d65Raw.map((v, i) => {
    const u = v / mx, k = Math.floor(i / 3);
    if (k === 0 || k === 9) return +u.toPrecision(1);
    if (k === 2) return 0.98;
    if (k === 3) return 0.92;
    if (k === 4) return 0.9;
    if (k === 8) return 0.69;
    if (k === 10) return 0.6;
    return +u.toPrecision(2);
  });
  for (let k = 0; k < 10; k++) {
    for (let c = 0; c < 3; c++) {
      cieRows.push([`CIE 1931 31-band D65-fused Bradford bank ${k} ch ${c}`, [0, 1, 2].map((j) => CMF31_B[3 * k + j][c] * d65Q[3 * k + j] * BANK31_MULT[k])]);
    }
  }
  for (const k of [2, 3, 6]) {
    for (let c = 0; c < 3; c++) {
      cieRows.push([`CIE 1931 31-band D65 KM bank ${k} ch ${c}`, [0, 1, 2].map((j) => CMF31_B[3 * k + j][c] * d65Q[3 * k + j] * 4)]);
    }
  }
  const flatW = (ks) => [0, 1, 2].map((c) => 4 * ks.reduce((s, k) => {
    const i0 = 3 * k, n = k < 10 ? 3 : 1;
    for (let j = 0; j < n; j++) s += CMF31_B[i0 + j][c] * d65Q[i0 + j];
    return s;
  }, 0));
  const fR = flatW([7, 8, 9, 10]), fG = flatW([4, 5]), fB = flatW([0, 1]);
  for (let c = 0; c < 3; c++) cieRows.push([`CIE 1931 31-band D65 KM flat banks ch ${c}`, [fR[c], fG[c], fB[c]]]);
  const lmsD65 = BRAD31.map((r) => r[0] * (0.3127 / 0.3290) + r[1] * 1 + r[2] * ((1 - 0.3127 - 0.3290) / 0.3290));
  const lwD65 = [0, 1, 2].map((c) => CMF31_B.reduce((s, row, i) => s + row[c] * d65Q[i], 0));
  const gnD65 = [0, 1, 2].map((c) => lmsD65[c] / lwD65[c]);
  const lmsD65ToSrgb = combine(X2S_M, inv(BRAD31)).map((r) => r.map((v, c) => v * gnD65[c]));
  for (const [i, r] of lmsD65ToSrgb.entries()) {
    REF.push([`Bradford D65-adapted LMS->sRGB-linear, row ${i + 1}`, r]);
  }
  const d65Exact = SPECTRAL_31_ILLUMINANTS.d65;
  const lwD65Exact = [0, 1, 2].map((c) => CMF31_B.reduce((s, row, i) => s + row[c] * d65Exact[i], 0));
  const gnD65Exact = [0, 1, 2].map((c) => lmsD65[c] / lwD65Exact[c]);
  const lmsD65ExactToSrgb = combine(X2S_M, inv(BRAD31)).map((r) => r.map((v, c) => v * gnD65Exact[c]));
  const transIdx = [7, 10, 18];
  const transSet = new Set(transIdx);
  const flatW2 = (pred) => [0, 1, 2].map((c) => 2 * CMF31_B.reduce((s, row, i) => s + (!transSet.has(i) && pred(i) ? row[c] * d65Exact[i] : 0), 0));
  const flatLmsMat2 = [0, 1, 2].map((c) => [flatW2((i) => i >= 20)[c], flatW2((i) => i >= 9 && i < 20)[c], flatW2((i) => i < 9)[c]]);
  const transLmsMat2 = [0, 1, 2].map((c) => transIdx.map((i) => 2 * CMF31_B[i][c] * d65Exact[i]));
  for (const [c, r] of combine(lmsD65ExactToSrgb, flatLmsMat2).entries()) {
    cieRows.push([`CIE 1931 31-band D65 KM 28-flat->sRGB-linear ch ${c}`, r]);
  }
  for (const [c, r] of combine(lmsD65ExactToSrgb, transLmsMat2).entries()) {
    cieRows.push([`CIE 1931 31-band D65 KM 3-trans->sRGB-linear ch ${c}`, r]);
  }
  const flatLmsMat = [0, 1, 2].map((c) => [fR[c], fG[c], fB[c]]);
  for (const [c, r] of combine(lmsD65ToSrgb, flatLmsMat).entries()) {
    cieRows.push([`CIE 1931 31-band D65 KM flat banks->sRGB-linear ch ${c}`, r]);
  }
  for (const k of [2, 3, 6]) {
    const bankLmsMat = [0, 1, 2].map((c) => [0, 1, 2].map((j) => CMF31_B[3 * k + j][c] * d65Q[3 * k + j] * 4));
    for (const [c, r] of combine(lmsD65ToSrgb, bankLmsMat).entries()) {
      cieRows.push([`CIE 1931 31-band D65 KM bank ${k}->sRGB-linear ch ${c}`, r]);
    }
  }
}
for (let i = 0; i < 31; i++) {
  cieRows.push([`CIE 31-band D65 sRGB basis at ${400 + 10 * i} nm`, [SPECTRAL_31_BASIS[0][i], SPECTRAL_31_BASIS[1][i], SPECTRAL_31_BASIS[2][i]]]);
  cieRows.push([`CIE 31-band D65 metamer null-space at ${400 + 10 * i} nm`, [SPECTRAL_31_METAMERS[0][i], SPECTRAL_31_METAMERS[1][i], SPECTRAL_31_METAMERS[2][i]]]);
}
for (const [i, r] of combine(X2S_M, inv(BRAD31)).entries()) {
  REF.push([`Bradford LMS->sRGB-linear, row ${i + 1}`, r]);
  REF.push([`2 * Bradford LMS->sRGB-linear, row ${i + 1}`, r.map((v) => v * 2)]);
}
// CSS Color 4 exact rational XYZ-D65->sRGB-linear numerator rows (denominators 7918, 878810, 12673 in extract.mjs)
const SRGB_RAT_DEN = [7918, 878810, 12673];
X2S_M.forEach((r, i) => REF.push([`CSS Color 4 XYZ->sRGB-linear x ${SRGB_RAT_DEN[i]}, row ${i + 1}`, r.map((x) => Math.round(x * SRGB_RAT_DEN[i]))]));
// the rows: three products, each a number times a variable (a channel name or a var()), not a call
const N = String.raw`(-?\d*\.?\d+(?:e-?\d+)?)`, V = String.raw`([a-z]\w*(?![\w(])|var\(--[\w-]+\))`;
const ROW = new RegExp(`${N}\\s*\\*\\s*${V} ([+-]) ${N}\\s*\\*\\s*${V} ([+-]) ${N}\\s*\\*\\s*${V}`, 'g');
const owner = (at) => { const before = sheet.slice(0, at), f = before.lastIndexOf('@function'), o = before.lastIndexOf('{'); if (f > o) return sheet.slice(f, f + 60); const s = Math.max(before.lastIndexOf('}', o), before.lastIndexOf('\n', o)); return sheet.slice(Math.max(0, s), o + 1); };
const rows = new Map(), derivedRows = [...cieRows, ...networkRows];
// the build moves a channel keyword to the front of a row (`x*1.4166 - .32532*y - .064881*z`, src/modules/build-passes.mjs
// channelKeywordFirst): read that first product number first. A row written all keyword first is no matrix row, as
// before. The swap keeps the text's length, so an index into it is one into the sheet.
const rowText = sheet.replace(new RegExp(`${V}\\*${N}(?= [+-] -?\\d*\\.?\\d+(?:e-?\\d+)?\\s*\\*)`, 'g'), (m, v, n) => `${n}*${v}`);
for (const x of rowText.matchAll(ROW)) {
  const firstSign = sheet.slice(Math.max(0, x.index - 3), x.index) === '-1*' || sheet.slice(Math.max(0, x.index - 2), x.index) === '- ' ? -1 : 1;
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
  if (!hit && own.includes('gamut-cam16-fit') && faceRows.some(row => row.every((c, j) => c === v[j])))
    hit = 'CAM16 fitted seed';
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
