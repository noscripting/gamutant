// Unified direct-<color> multi-gamut 3D perceptual gamut mappers in unbounded srgb-linear
// (0 <number> @property, 0 atan2(), 0 animations; 5 targets: srgb, display-p3, rec2020, a98-rgb, prophoto-rgb):
//   - buildDirectC2KSpec(): 4-step active-set 3D CIEDE2000 mapper using central-difference E_ab/E_L and shared
//     IN/OUT/di target matrices + Schur templates (--gamut--as-*) with .minde-3d.
//   - buildCam16UcsSpec(): 3-step active-set 3D CAM16-UCS (J'a'b') mapper using the exact polar rank-1 + orthogonal
//     Jacobian collapse and shared IN/OUT/di + tAd templates (--gamut--gt-*) with .hct / .palette-step.
import { LINEAR_TO_XYZ, gamutTransformDecls } from './active-set-gma.mjs';
import { labSpace } from './ciede2000-collapse.mjs';

const DEG = Math.PI / 180;
const EPS = 216 / 24389, KAPPA = 24389 / 27, F_KNEE = 6 / 29;
const MAG_FLOOR = 0.000001, METRIC_UNIT = 10000;
const SIGN_A = 60, SIGN_D = 120, BAND_AT = 45, TINY = '1e-12';
export const ALL_GMA_TARGETS = ['display-p3', 'rec2020', 'a98-rgb', 'prophoto-rgb'];

const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const tr = (m) => m[0].map((_, j) => m.map((r) => r[j]));
const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
const inv3 = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};

const fmtN = (x, p = 5) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-13) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(12).replace(/0+$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};
const linStr = (row, v, p = 5) => `(${row.map((k, i) => `${fmtN(k, p)} * ${v[i]}`).join(' + ').replace(/\+ -/g, '- ')})`;

// Emit shared IN/OUT/di target matrix templates (`i00..i22, dt, di, o00..o22, in, ot, ott, x0t`) under `prefix`.
// Derives OUT = inv(IN) and di = det(IN)^2 algebraically from the 9 i00..i22 scalars so each target overrides <= 9 floats.
export function gamutTransformTemplates(prefix = '--gamut--gt-') {
  const V = (n) => `var(${prefix}${n})`;
  const decls = gamutTransformDecls('srgb', prefix);
  const cof = [
    [[1, 1, 2, 2], [1, 2, 2, 1]], [[0, 2, 2, 1], [0, 1, 2, 2]], [[0, 1, 1, 2], [0, 2, 1, 1]],
    [[1, 2, 2, 0], [1, 0, 2, 2]], [[0, 0, 2, 2], [0, 2, 2, 0]], [[0, 2, 1, 0], [0, 0, 1, 2]],
    [[1, 0, 2, 1], [1, 1, 2, 0]], [[0, 1, 2, 0], [0, 0, 2, 1]], [[0, 0, 1, 1], [0, 1, 1, 0]],
  ];
  const m2 = ([[a, b, c, d], [e, f, g, h]]) => `(${V(`i${a}${b}`)} * ${V(`i${c}${d}`)} - ${V(`i${e}${f}`)} * ${V(`i${g}${h}`)})`;
  decls.push(
    { name: `${prefix}dt`, expr: `(${V('i00')} * ${m2(cof[0])} + ${V('i01')} * ${m2(cof[3])} + ${V('i02')} * ${m2(cof[6])})` },
    { name: `${prefix}di`, expr: `(${V('dt')} * ${V('dt')})` },
  );
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    decls.push({ name: `${prefix}o${i}${j}`, expr: `(${m2(cof[i * 3 + j])} / ${V('dt')})` });
  }
  const row = (p, i, transpose = false) =>
    `(${V(`${p}${transpose ? 0 : i}${transpose ? i : 0}`)} * r + ${V(`${p}${transpose ? 1 : i}${transpose ? i : 1}`)} * g + ${V(`${p}${transpose ? 2 : i}${transpose ? i : 2}`)} * b)`;
  decls.push(
    { name: `${prefix}in`, expr: [0, 1, 2].map((i) => `calc(${row('i', i)})`).join(' ') },
    { name: `${prefix}ot`, expr: [0, 1, 2].map((i) => `calc(${row('o', i)})`).join(' ') },
    { name: `${prefix}ott`, expr: [0, 1, 2].map((i) => `calc(${row('o', i, true)})`).join(' ') },
    { name: `${prefix}x0t`, expr: `${[0, 1, 2].map((i) => `clamp(0, ${row('i', i)}, 1)`).join(' ')} / 1` },
  );
  return decls;
}

// Shared srgb-linear active-set / Schur-complement / log-product template builder.
function createSrgbLinearKernel({ prefix, sharedPrefix = null, targetPrefix = null }) {
  const P = (n) => `${prefix}${n}`, V = (n) => `var(${P(n)})`;
  const ch = (x) => (x === null ? 'none' : typeof x === 'number' ? fmtN(x) : /^(r|g|b|alpha|-?\d|\.\d)/.test(x) && !/[+\-*/(), ]/.test(x) ? x : `calc(${x})`);
  const col = (src, R, G, B, al) => `color(from ${src} srgb-linear ${ch(R)} ${ch(G)} ${ch(B)}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const colT = (src, tpl, al) => `color(from ${src} srgb-linear ${tpl}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;

  const registers = [];
  const decls = [];
  const reg = (n, expr) => {
    registers.push({ name: P(n), syntax: '<color>', initial: 'transparent' });
    decls.push({ name: P(n), expr });
    return V(n);
  };
  const loc = (n, expr) => { decls.push({ name: P(n), expr }); return V(n); };
  const T = (n, expr) => { decls.push({ name: P(`t-${n}`), expr }); return V(`t-${n}`); };
  const sharedOrLocal = (asName, localName, expr) => (sharedPrefix ? `var(${sharedPrefix}${asName})` : T(localName, expr));

  // Target matrix transforms (either inherited from sharedPrefix/targetPrefix or emitted locally)
  const tp = targetPrefix ?? sharedPrefix ?? prefix;
  if (!targetPrefix && !sharedPrefix) decls.push(...gamutTransformTemplates(prefix));
  const tIn = `var(${tp}in)`, tOut = `var(${tp}ot)`, tOutT = `var(${tp}ott)`, tX0 = `var(${tp}x0t)`, tDi = `var(${tp}di)`;
  const iVar = (r, c) => `var(${tp}i${r}${c})`;

  const freeAlpha = sharedPrefix
    ? `var(${sharedPrefix}fx)`
    : '(.5 + (max(0, sign(r * (1 - r))) + 2 * max(0, sign(g * (1 - g))) + 4 * max(0, sign(b * (1 - b)))) / 16)';
  const aCode = sharedPrefix ? `var(${sharedPrefix}ac)` : 'round(16 * (alpha - .5), 1)';
  const aFr = sharedPrefix
    ? [`var(${sharedPrefix}af0)`, `var(${sharedPrefix}af1)`, `var(${sharedPrefix}af2)`]
    : [`mod(${aCode}, 2)`, `mod(round(down, ${aCode} / 2, 1), 2)`, `round(down, ${aCode} / 4, 1)`];
  const aHd = aFr.map((f) => `(1 - ${f})`);

  const tDecUS = sharedOrLocal('eh', 'dus', 'calc(sign(20 - r) * exp(2 * r - 60 + 60 * sign(20 - r))) calc(sign(20 - g) * exp(2 * g - 60 + 60 * sign(20 - g))) calc(sign(20 - b) * exp(2 * b - 60 + 60 * sign(20 - b)))');
  const tDecSS2 = sharedOrLocal('cr', 'dss2', `calc(2 * exp(mod(2 * r + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(r - 45) - 30)) calc(2 * exp(mod(2 * g + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(g - 45) - 30)) calc(2 * exp(mod(2 * b + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(b - 45) - 30)) / 1`);
  const tSl = sharedOrLocal('ld', 'sl', `calc(log(max(${TINY},abs(r))) + ${SIGN_D} * max(0,-1 * sign(r))) calc(log(max(${TINY},abs(g))) + ${SIGN_D} * max(0,-1 * sign(g))) calc(log(max(${TINY},abs(b))) + ${SIGN_D} * max(0,-1 * sign(b))) / none`);
  const tEa = sharedOrLocal('la', 'ea', `calc(log(max(${MAG_FLOOR},abs(r))) + ${SIGN_A} * max(0,-1 * sign(r))) calc(log(max(${MAG_FLOOR},abs(g))) + ${SIGN_A} * max(0,-1 * sign(g))) calc(log(max(${MAG_FLOOR},abs(b))) + ${SIGN_A} * max(0,-1 * sign(b))) / 1`);
  const tOf = sharedOrLocal('of', 'of', `calc(2 * (${aFr[1]} * ${aHd[2]} * b + ${aHd[1]} * ${aFr[2]} * g)) calc(2 * (${aFr[0]} * ${aHd[2]} * b + ${aHd[0]} * ${aFr[2]} * r)) calc(2 * (${aFr[0]} * ${aHd[1]} * g + ${aHd[0]} * ${aFr[1]} * r)) / 1`);
  const tOe = sharedOrLocal('oe', 'oe', `calc(2 * ${aHd[1]} * ${aHd[2]} * r) calc(2 * ${aHd[0]} * ${aHd[2]} * g) calc(2 * ${aHd[0]} * ${aHd[1]} * b) / 1`);
  const tDk = sharedOrLocal('dk', 'dk', `calc(2 * (1 - ${aHd[1]} * ${aHd[2]}) * r) calc(2 * (1 - ${aHd[0]} * ${aHd[2]}) * g) calc(2 * (1 - ${aHd[0]} * ${aHd[1]}) * b) / 1`);
  const tJ = sharedOrLocal('j', 'j', 'clamp(0, 2 * r, 1) clamp(0, 2 * g, 1) clamp(0, 2 * b, 1) / 1');

  const tUl = T('ul', 'calc(log(max(1e-9,r))) calc(log(max(1e-9,g))) calc(log(max(1e-9,b)))');
  const tUli = T('uli', 'calc(-1 * log(clamp(1e-12,r,1e9))) calc(-1 * log(clamp(1e-12,g,1e9))) calc(-1 * log(clamp(1e-12,b,1e9)))');
  const tScFH = T('cfh', `calc(-2 * ${aFr[1]} * ${aHd[2]} * r) calc(-2 * ${aFr[0]} * ${aHd[2]} * g) calc(-2 * ${aFr[0]} * ${aHd[1]} * b) / 1`);
  const tScHF = T('chf', `calc(-4 * ${aHd[1]} * ${aFr[2]} * r) calc(-4 * ${aHd[0]} * ${aFr[2]} * g) calc(-4 * ${aHd[0]} * ${aFr[1]} * b) / 1`);
  const tScHH = T('chh', `calc(-4 * ${aHd[1]} * ${aHd[2]} * r) calc(-4 * ${aHd[0]} * ${aHd[2]} * g) calc(-4 * ${aHd[0]} * ${aHd[1]} * b) / 1`);

  // Minimal-template Schur complement reusing tUli, tSl, tDecUS, tDecSS2 (deletes 8 templates: tUfh..tShh, tEd, tDecSS)
  const schurFinish = (diag, off, detSN, dxFree, op, curX) => {
    const fhRat = colT(mix(colT(col(diag, 'b', 'b', 'g'), tUli), colT(col(off, 'g', 'b', 'b', null), tSl)), tDecUS);
    const hfRat = colT(mix(colT(col(diag, 'g', 'r', 'r'), tUli), colT(col(off, 'r', 'r', 'g', null), tSl)), tDecUS);
    const minors = mix(col(diag, 'g * b', 'r * b', 'r * g'), col(off, '-1 * b * b', '-1 * g * g', '-1 * r * r', null));
    const hhRat = colT(mix(colT(minors, tUli), colT(col(detSN, '.5 * r', '.5 * r', '.5 * r', null), tSl)), tDecUS);
    const sc = mix(colT(fhRat, tScFH), mix(colT(hfRat, tScHF), colT(hhRat, tScHH)));
    const corr2 = colT(mix(colT(sc, tEa), colT(op, tSl)), tDecSS2);
    const dxKeep = colT(dxFree, tDk);
    return colT(mix(curX, mix(dxKeep, corr2)), tJ);
  };

  return {
    P, V, ch, col, colT, mix, registers, decls, reg, loc, T,
    tIn, tOut, tOutT, tX0, tDi, iVar,
    freeAlpha, aFr, aHd,
    tDecUS, tDecSS2, tUl, tUli, tSl, tEa, tOf, tOe, tDk, tJ,
    schurFinish,
  };
}

// ---------------------------------------------------------------------------
// 1. Direct-<color> Multi-Gamut 3D CIEDE2000 (srgb-linear, central-diff E_ab)
// ---------------------------------------------------------------------------
const T_K = (() => {
  const c = (d) => Math.cos(d * DEG), s = (d) => Math.sin(d * DEG);
  return {
    k0: 1 - 0.24 - 0.20 * c(63), c1: -0.17 * c(30) - 0.96 * c(6), s1: -0.17 * s(30) - 0.96 * s(6), c2: 0.48 + 1.6 * c(63),
    c3: 1.28 * c(6), s3: 1.28 * s(6), c4: -1.6 * c(63), sc: 0.8 * s(63), sc3: -1.6 * s(63),
  };
})();
const RHO_K = (360 / (25 * Math.PI)) ** 2;
const C275 = fmtN(Math.cos(275 * DEG)), S275 = fmtN(Math.sin(275 * DEG));
const polyStr = (K, c, s) => `(${fmtN(K.k0, 4)} + ${c} * (${fmtN(K.c1, 4)} + ${c} * (${fmtN(K.c2, 4)} + ${c} * (${fmtN(K.c3, 4)} + ${fmtN(K.c4, 4)} * ${c}))) + ${s} * (${fmtN(K.s1, 4)} + ${fmtN(K.s3, 4)} * ${s} * ${s} + ${c} * (${fmtN(K.sc, 4)} + ${fmtN(K.sc3, 4)} * ${c} * ${c})))`;
const rcStr = (sum) => `(2 / sqrt(1 + exp(7 * log(50 / max(.002, ${sum})))))`;
const slStr = (q) => `(1 + .015 * ${q} * ${q} / sqrt(20 + ${q} * ${q}))`;

export function buildDirectC2KSpec({
  prefix = '--gamut--c2-',
  sharedPrefix = null,
  steps = 4,
  relax = 0.75,
  inExpr = 'var(--gamut-in, lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40)))',
  targets = ALL_GMA_TARGETS,
} = {}) {
  const K = createSrgbLinearKernel({ prefix, sharedPrefix });
  const { P, V, ch, col, colT, mix, registers, decls, reg, loc, T,
    tIn, tOut, tOutT, tX0, tDi, iVar, freeAlpha,
    tDecUS, tDecSS2, tUl, tUli, tSl, tEa, tOf, tOe, schurFinish } = K;

  const QSC = 0.01;
  const mulPair = (A, eA, B, eB) => col(mix(col(A, 0, `2 * (${eA})`, 0, 1), col(B, 0, 0, `2 * (${eB})`, 1)), 0, 'g * b', 0, 1);
  const encGBBody = (off, eG, eB, al = '1') => {
    const fl = off === SIGN_A ? MAG_FLOOR : TINY;
    return `0 calc(log(max(${fl},abs(${eG}))) + ${off} * max(0,-1 * sign(${eG}))) calc(log(max(${fl},abs(${eB}))) + ${off} * max(0,-1 * sign(${eB}))) / ${al}`;
  };

  const fLabCss = (c) => `(exp(log(max(${c}, ${fmtN(EPS)})) / 3) + ${fmtN(KAPPA / 116)} * min(${c} - ${fmtN(EPS)}, 0))`;
  const knee2 = F_KNEE * F_KNEE;

  // Fixed sRGB Lab matrices; destination gamuts ride entirely on shared IN / OUT / di!
  const { M: M_S, N: N_S } = labSpace('srgb');
  const detNS2 = det3(N_S) ** 2;
  const tMS = T('ms', [0, 1, 2].map((i) => ch(linStr(M_S[i], ['r', 'g', 'b'], 6))).join(' '));
  const tFL = T('fl', ['r', 'g', 'b'].map((c) => ch(fLabCss(c))).join(' '));
  const tNS = T('ns', [0, 1, 2].map((i) => ch(linStr(N_S[i], ['r', 'g', 'b'], 4))).join(' '));
  const tDxS = T('dxs', `calc(${fmtN(-6 * relax, 4)} * r) calc(${fmtN(-6 * relax, 4)} * g) calc(${fmtN(-6 * relax, 4)} * b)`);
  const tGM = T('gm', [0, 1, 2].map((i) => ch(`${fmtN(6 * relax, 4)} * ${linStr([M_S[0][i], M_S[1][i], M_S[2][i]], ['r', 'g', 'b'], 4)}`)).join(' '));
  const tD1 = T('d1', `calc(${QSC} * r * r) calc(${QSC} * g * g) calc(${QSC} * b * b)`);
  const tO1 = T('o1', `calc(${QSC} * r * g) calc(${QSC} * r * b) calc(${QSC} * g * b) / 1`);
  // Rank-2 Cholesky of Q = r*n0*n0^T + g*(n0*n2^T + n2*n0^T) + b*n2*n2^T (scaled by sqrt(2) so nested mix matches 0.5*QSC):
  // reuses tIn, tD1, tO1, and shared tEa — deletes nu0..2, nv0..2, tD2, tO2, tEaQ!
  const SQ2 = Math.SQRT2;
  const tQc = T('qc', 'calc(sqrt(max(1e-30, r))) calc(g / sqrt(max(1e-30, r))) calc(sqrt(max(0, b - g * g / max(1e-30, r)))) / none');
  const tW1 = T('w1', [0, 1, 2].map((i) => ch(linStr([SQ2 * N_S[i][0], SQ2 * N_S[i][2]], ['r', 'g'], 4))).join(' '));
  const tW2 = T('w2', [0, 1, 2].map((i) => ch(`${fmtN(SQ2 * N_S[i][2], 4)} * b`)).join(' '));
  const dnExpr = `(${fmtN(0.25 * QSC * QSC * detNS2, 4)} * ${tDi})`;

  const tEdQ = T('edq', encGBBody(SIGN_D, 'r * r', 'r * b', 'none'));

  // Shared CIEDE2000 templates (tTp & tEw reused in BOTH preconditioner and central-diff E_ab!)
  const tTp = T('tp', polyStr(T_K, 'g', 'b'));
  const tHg = T('hg', `max(${MAG_FLOOR}, hypot(g, b))`);
  const dW = `(${C275} * g + ${S275} * b)`;
  const tUw = T('uw', `clamp(0, (${tHg} - ${dW}) / max(${MAG_FLOOR}, ${tHg} + ${dW}), 1)`);
  const tEw = T('ew', `r calc(g / ${tHg}) calc(b / ${tHg}) / calc(sin(${fmtN(60 * DEG)} * exp(-1 * ${fmtN(RHO_K)} * ${tUw} / (1 + .66 * ${tUw}))))`);

  // Closed-form CIEDE2000 preconditioner reusing tMS/tFL/tTp/tEw (0 duplicate T_K, 0 duplicate tEw, 0 sh1/sh2!)
  const inC = loc('inc', inExpr);
  const src = reg('src', col(colT(colT(inC, tMS, 1), tFL), '116 * g - 16', '500 * (r - g)', '200 * (g - b)', 1));
  const pG0 = T('pg', `(1 + .25 * (2 - ${rcStr('2 * hypot(g, b)')}))`);
  const pCp = T('pc', `max(${MAG_FLOOR}, hypot(${pG0} * g + ${MAG_FLOOR}, b))`);
  const sh = reg('sh', col(src, pG0, `(${pG0} * g + ${MAG_FLOOR}) / ${pCp}`, `b / ${pCp}`, 1));
  const sg = loc('sg', col(src, pCp, `${fmtN(METRIC_UNIT / (116 * 116))} * ${slStr('(r - 50)')} * ${slStr('(r - 50)')}`, pG0, 1));
  const sgR = loc('sgr', col(sg, 0, '4 * r', 0, 1));
  const shGB = loc('shgb', col(sh, 0, 'g', 'b', 1));
  const smetW = loc('smw', colT(mix(col(sg, '2 * r', 0, 0, 1), col(sh, 0, '2 * g', '2 * b', 1)), tEw));
  const pSc = T('psc', '(1 + .045 * r)');
  const pSh = T('psh', `(1 + .015 * r * ${tTp})`);
  const pRt = T('prt', `(alpha * ${rcStr('2 * r')})`);
  const pKr = T('pkr', `(1 / max(.1, 1 - .25 * ${pRt} * ${pRt}))`);
  const sr1 = loc('sr1', col(smetW, `1 + .12 * ${pRt}`, `${pKr} * (${pSc} * ${pSc} * g * g - ${pRt} * ${pSc} * ${pSh} * g * b + ${pSh} * ${pSh} * b * b) / 25`, `-1 * ${pKr} * ((${pSc} * ${pSc} - ${pSh} * ${pSh}) * g * b + .5 * ${pRt} * ${pSc} * ${pSh} * (g * g - b * b)) / 10`, 1));
  const sr2 = loc('sr2', col(smetW, `${pKr} * ${pSc} * ${pSc} * ${pSh} * ${pSh} / 100`, `${pKr} * (${pSc} * ${pSc} * b * b + ${pRt} * ${pSc} * ${pSh} * g * b + ${pSh} * ${pSh} * g * g) / 4`, 0, 1));
  const lamNode = col(mix(col(sg, 0, '2 * g', 0, 1), col(sr1, 0, 0, '2 * r', 1)), 'g / b', 0, 0, 1);
  const iaNode = mulPair(sr1, 'g', sg, '1 / (g * b * b)');
  const ixNode = mulPair(sr1, 'b', sg, '1 / (g * b)');
  const ibNode = mulPair(sr2, 'g', sg, '1 / g');
  const sm1 = reg('sm1', mix(col(lamNode, '2 * r', 0, 0, 1), mix(col(iaNode, 0, '4 * g', 0, 1), col(ixNode, 0, 0, '4 * g', 1))));
  const smB = reg('smB', mix(col(sm1, '2 * r', '2 * b', 0, 1), col(ibNode, 0, 0, '2 * g', 1)));
  const smI = loc('smI', mulPair(sr2, 'r', sg, '1 / (g * g * b * b)'));

  let curX = loc('x0', colT(inC, tX0));

  // Central-difference L* + 3-probe forward-difference CIEDE2000 E_ab (h = 0.01 -> 1 / (2h) = 50)
  const eLp = T('elp', `((b + .125 - g) / ${slStr('(.5 * (g + b + .125) - 50)')})`);
  const eLm = T('elm', `((b - .125 - g) / ${slStr('(.5 * (g + b - .125) - 50)')})`);
  const tGL = T('gl', `0 calc(2 * (${eLp} * ${eLp} - ${eLm} * ${eLm})) 0 / 1`);
  const tEp = T('ep', `calc(max(${MAG_FLOOR}, hypot(r, g))) calc(r / max(${MAG_FLOOR}, hypot(r, g))) calc(g / max(${MAG_FLOOR}, hypot(r, g))) / 1`);
  const tTw = T('tw', `0 calc(2 * ${tTp}) 0 / 1`);
  const tRc = T('rc', `calc(2 * ${rcStr('(r + g)')}) 0 0 / 1`);
  const tYc = T('yc', 'calc(2 * (r - g) / (1 + .0225 * (r + g))) 0 0 / 1');
  const tEsum = T('es', '0 calc(r * r + g * g + b * r * g) 0 / 1');
  const tS = T('s', `calc(max(r * r, ${fmtN(knee2)})) calc(max(g * g, ${fmtN(knee2)})) calc(max(b * b, ${fmtN(knee2)}))`);
  const tLabBase = T('lb', '0 calc(1000 * (r - g)) calc(400 * (g - b)) / 1');

  // Evaluate E_ab(ap2, b2) with only ONE local per probe
  const evalEab = (tag, pr) => {
    const pC = colT(pr, tEp);
    const wC = colT(mix(col(pC, '2 * r', 'g', 'b', 1), shGB), tEw);
    const sinH = col(mix(shGB, col(wC, 0, 'b', '-1 * g', 1)), 0, 0, '4 * (2 * (g * g + b * b) - 1)', 1);
    const u1 = loc(`eu${tag}`, mix(col(pC, '2 * r', 0, 0, 1), mix(sgR, sinH)));
    const shDen = col(mix(col(u1, '2 * (r + g)', 0, 0, 1), colT(wC, tTw)), 0, '1 + .0075 * r * g', 0, 1);
    const yH = col(mix(col(u1, '4 * sqrt(r * g) * b', 0, 0, 1), col(shDen, 0, '2 * g', 0, 1)), 0, '4 * r / g', 0, 1);
    const rt = col(mix(colT(u1, tRc), col(wC, 0, '2 * alpha', 0, 1)), 0, 0, '-4 * r * g', 1);
    return colT(mix(colT(u1, tYc), mix(yH, rt)), tEsum);
  };

  for (let k = 0; k < steps; k++) {
    const F = reg(`f${k}`, colT(colT(colT(curX, tOut, freeAlpha), tMS), tFL));
    const gL = colT(mix(col(src, 0, '2 * r', 0, 1), col(F, 0, 0, '2 * (116 * g - 16)', 1)), tGL);
    const base = loc(`bs${k}`, mix(col(sh, '2 * r', 0, 0, 1), colT(F, tLabBase)));
    const e0 = loc(`e0${k}`, evalEab(`${k}0`, col(base, 'r * g', 'b', 0, 1)));
    const eAp = evalEab(`${k}1`, col(base, 'r * (g + .01)', 'b', 0, 1));
    const eBp = evalEab(`${k}2`, col(base, 'r * g', 'b + .01', 0, 1));
    const gAB = reg(`ga${k}`, mix(
      col(mix(col(eAp, 0, '100 * g', 0, 1), col(e0, 0, '-100 * g', 0, 1)), 0, '2 * g', 0, 1),
      col(mix(col(eBp, 0, 0, '100 * g', 1), col(e0, 0, 0, '-100 * g', 1)), 0, 0, '2 * b', 1),
    ));
    const dL = mulPair(gL, `${fmtN(58 / METRIC_UNIT)} * g`, sm1, 'r');
    const pIA = colT(mix(colT(sm1, tEa), colT(gAB, tSl)), tDecSS2);
    const pIB = colT(mix(colT(smB, tEa), colT(gAB, tSl)), tDecSS2);
    const offU = mix(col(pIA, 0, '.025 * g - .01 * b', 0, 1), col(pIB, 0, 0, '.025 * g - .01 * b', 1));
    const offS = col(mix(col(sm1, '2 * r', 0, 0, 1), col(offU, 0, '2 * g', '2 * b', 1)), 0, 'r * g', 'r * b', 1);
    const D = reg(`d${k}`, col(mix(col(dL, '2 * g', 0, 0, 1), col(offS, 0, '2 * g', '2 * b', 1)), 'r + g', 'r', 'r + b', 1));

    const Sk = loc(`s${k}`, colT(F, tS));
    const dxFree = loc(`dx${k}`, colT(colT(colT(colT(mix(colT(Sk, tUl), colT(D, tSl)), tDecUS), tNS), tDxS), tIn));
    // Exact cancellation: A0 * D = A0 * (A0^-1 * g) = g => hdN = lam * (0.025*g_a, 0.0058*g_L - 0.025*g_a + 0.01*g_b, -0.01*g_b)!
    const gABLam = col(mix(col(sm1, '2 * r', 0, 0, 1), col(gAB, 0, '2 * g', '2 * b', 1)), 0, '.025 * r * g', '-.01 * r * b', 1);
    const hdN = col(mix(col(D, '2 * g', 0, 0, 1), col(gABLam, 0, '2 * g', '2 * b', 1)), 'g', 'r - g - b', 'b', 1);
    const gVec = colT(colT(colT(mix(colT(Sk, tUli), colT(hdN, tSl)), tDecUS), tGM), tOutT);
    const op = mix(colT(dxFree, tOf), colT(gVec, tOe));

    const v1 = loc(`v1_${k}`, colT(colT(Sk, tNS), tIn));
    const qRR_RB = colT(mix(colT(sm1, tEa), colT(Sk, tEdQ)), tDecSS2);
    const qBB = mulPair(smB, 'b', Sk, 'b * b');
    const qCh = loc(`qc${k}`, colT(mix(col(qRR_RB, 'g', 'b', 0, 1), col(qBB, 0, 0, '2 * g', 1)), tQc));
    const u1 = loc(`u1_${k}`, colT(colT(qCh, tW1), tIn));
    const u2 = loc(`u2_${k}`, colT(colT(qCh, tW2), tIn));
    const diag = loc(`dg${k}`, mix(colT(v1, tD1), mix(colT(u1, tD1), colT(u2, tD1))));
    const off = loc(`of${k}`, mix(colT(v1, tO1), mix(colT(u1, tO1), colT(u2, tO1))));
    const detSN = col(mix(col(smI, `2 * ${dnExpr} * g`, 0, 0, 1), col(Sk, 0, '2 * (r * g * b) * (r * g * b)', 0, 1)), 'r * g', 0, 0, 1);
    const nextX = schurFinish(diag, off, detSN, dxFree, op, curX);
    curX = k < steps - 1 ? reg(`x${k + 1}`, nextX) : loc(`x${k + 1}`, nextX);
  }

  const outExpr = `color-mix(in srgb-linear, ${colT(curX, tOut, 1)} 100%, ${inC} 0%)`;
  // When sharing --gamut--as-* with .minde-3d, targetContainers are emitted once on `.minde-3d, .ciede2000-fit`.
  const targetContainers = sharedPrefix ? [] : targets.map((dest) => ({
    cond: `style(--gamut-target: ${dest})`,
    steps: gamutTransformDecls(dest, prefix),
  }));
  return { registers, steps: decls, outExpr, targetContainers };
}

// ---------------------------------------------------------------------------
// 2. Direct-<color> Multi-Gamut 3D CAM16-UCS (J'a'b') Active-Set GMA (3 steps)
// ---------------------------------------------------------------------------
const M16 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
const WP16 = [95.047, 100, 108.883];
const yFromL16 = (l) => { const f = (l + 16) / 116; return 100 * (f ** 3 > 216 / 24389 ? f ** 3 : l / (24389 / 27)); };
const LA16 = (200 / Math.PI) * yFromL16(50) / 100;
const W16 = M16.map((r) => r[0] * WP16[0] + r[1] * WP16[1] + r[2] * WP16[2]);
const D_AD = Math.min(1, Math.max(0, 1 - Math.exp((-LA16 - 42) / 92) / 3.6));
const RGB_D = W16.map((w) => D_AD * (100 / w) + 1 - D_AD);
const K4_16 = (1 / (5 * LA16 + 1)) ** 4, FL16 = K4_16 * LA16 + 0.1 * (1 - K4_16) ** 2 * Math.cbrt(5 * LA16);
const NC16 = yFromL16(50) / 100, CZ16 = 0.69 * (1.48 + Math.sqrt(NC16)), NBB16 = 0.725 / NC16 ** 0.2;
const RGB_AW = W16.map((w, i) => { const f = (FL16 * RGB_D[i] * w / 100) ** 0.42; return 400 * f / (f + 27.13); });
const AWN16 = 2 * RGB_AW[0] + RGB_AW[1] + 0.05 * RGB_AW[2];
const P1K16 = (50000 / 13) * NBB16, K73_16 = (1.64 - 0.29 ** NC16) ** 0.73;
const FL25_16 = Math.pow(FL16, 0.25), COS2 = Math.cos(2), SIN2 = Math.sin(2);
const B_MAT = [[2, 1, 0.05], [1, -12 / 11, 1 / 11], [1 / 9, 1 / 9, -2 / 9]];
const B_INV = inv3(B_MAT), B_TR = tr(B_MAT);
const W_U = mv(tr(B_INV), [1, 1, 1.05]);
const DET_BINV2 = det3(B_INV) ** 2;

export const CAM16_ADAPT_BODY = `srgb-linear ${['r', 'g', 'b'].map((c) => `calc(sign(${c}) * 400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, abs(${c}))))))`).join(' ')} / 1`;

export function buildCam16UcsSpec({
  prefix = '--gamut--uc-',
  targetPrefix = null,
  sharedAd = null,
  steps = 3,
  input = '--gamut-in',
  targets = ALL_GMA_TARGETS,
} = {}) {
  const S2X = LINEAR_TO_XYZ.srgb;
  const M_S = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * RGB_D[i] * FL16 * S2X[k][j], 0) * 100));
  const N_S = inv3(M_S);
  const detNS2 = det3(N_S) ** 2;
  const K = createSrgbLinearKernel({ prefix, targetPrefix });
  const { P, V, ch, col, colT, mix, registers, decls, reg, loc, T,
    tIn, tOut, tOutT, tX0, tDi, freeAlpha,
    tDecUS, tDecSS2, tUl, tUli, tSl, tEa, tOf, tOe, schurFinish } = K;

  const M_ = (n, e) => { decls.push({ name: P(`m-${n}`), expr: `calc(${e})` }); return V(`m-${n}`); };
  const USC = 100;
  const mulPair = (A, eA, B, eB) => col(mix(col(A, `2 * (${eA})`, 0, 0, 1), col(B, 0, `2 * (${eB})`, 0, 1)), 'r * g', 0, 0, 1);

  const adapt = (c) => `(sign(${c}) * 400 / (1 + 27.13 * exp(-.42 * log(max(1e-30, abs(${c}))))))`;
  const tAd = sharedAd ? null : T('ad', `${['r', 'g', 'b'].map((c) => ch(adapt(c))).join(' ')}`);
  const applyAd = (src) => (sharedAd ? `color(from ${src} var(${sharedAd}))` : colT(src, tAd));
  const tU1 = T('u1', 'calc(max(1e-9, 2 * r + g + .05 * b - .305)) calc((11 * r - 12 * g + b) / 11) calc((r + g - 2 * b) / 9) / calc(clamp(1e-9, (r + g + 1.05 * b + .305) / 2000, 1))');

  // Exact polar rank-1 + orthogonal Jacobian collapse (zero tNegU2, zero tVc0..2, single-exp tS!)
  const u_s = '(2000 * alpha)';
  const mJ = M_('J', `100 * exp(${fmtN(CZ16)} * log(r / ${fmtN(AWN16)}))`);
  const mRd = M_('rd', 'max(1e-6, hypot(g, b))');
  const mCh = M_('ch', `g / ${mRd}`);
  const mSh = M_('sh', `b / ${mRd}`);
  const mEh = M_('eh', `.25 * (${fmtN(COS2)} * ${mCh} - ${fmtN(SIN2)} * ${mSh} + 3.8)`);
  const mDeh = M_('deh', `.25 * (${fmtN(-COS2)} * ${mSh} - ${fmtN(SIN2)} * ${mCh})`);
  const mM = M_('M', `${fmtN(FL25_16 * K73_16)} * exp(.9 * log(max(1e-12, ${fmtN(P1K16)} * ${mEh} * ${mRd} / ${u_s}))) * sqrt(${mJ} / 100)`);
  const mMp = M_('Mp', `log(1 + .0228 * ${mM}) / .0228`);
  const mKM = M_('KM', `${mM} / (1 + .0228 * ${mM})`);
  const mC00 = M_('c00', `(1.7 / ((1 + .007 * ${mJ}) * (1 + .007 * ${mJ}))) * (${fmtN(CZ16)} * ${mJ} / r)`);
  const mM0 = M_('m0', `${mKM} * (${fmtN(0.5 * CZ16)} / r - ${fmtN(0.9 * W_U[0])} / ${u_s})`);
  const mM1 = M_('m1', `${mKM} * .9 * (${mCh} / ${mRd} - (${mDeh} / ${mEh}) * ${mSh} / ${mRd} - ${fmtN(W_U[1])} / ${u_s})`);
  const mM2 = M_('m2', `${mKM} * .9 * (${mSh} / ${mRd} + (${mDeh} / ${mEh}) * ${mCh} / ${mRd} - ${fmtN(W_U[2])} / ${u_s})`);
  const mMr = M_('mr', `${mKM} * .9 * (1 / ${mRd} - (${fmtN(W_U[1])} * ${mCh} + ${fmtN(W_U[2])} * ${mSh}) / ${u_s})`);
  const mDet = M_('dt', `(${mMp} / ${mRd}) * ${mMr}`);
  const mK0 = M_('k0', `(${fmtN(0.5 * CZ16)} / r - ${fmtN(0.9 * W_U[0])} / ${u_s}) / (.9 * (1 / ${mRd} - (${fmtN(W_U[1])} * ${mCh} + ${fmtN(W_U[2])} * ${mSh}) / ${u_s}))`);

  const mC11 = M_('c11', `${mCh} * ${mM1} + ${mMp} * ${mSh} * ${mSh} / ${mRd}`);
  const mC12 = M_('c12', `${mCh} * ${mM2} - ${mMp} * ${mSh} * ${mCh} / ${mRd}`);
  const mC21 = M_('c21', `${mSh} * ${mM1} - ${mMp} * ${mCh} * ${mSh} / ${mRd}`);
  const mC22 = M_('c22', `${mSh} * ${mM2} + ${mMp} * ${mCh} * ${mCh} / ${mRd}`);

  const mI00 = M_('i00', `1 / ${mC00}`);
  const mI10 = M_('i10', `-1 * ${mK0} * ${mCh} / ${mC00}`);
  const mI20 = M_('i20', `-1 * ${mK0} * ${mSh} / ${mC00}`);
  const mI11 = M_('i11', `${mC22} / ${mDet}`);
  const mI12 = M_('i12', `-1 * ${mC12} / ${mDet}`);
  const mI21 = M_('i21', `-1 * ${mC21} / ${mDet}`);
  const mI22 = M_('i22', `${mC11} / ${mDet}`);

  const tU2 = T('u2', `calc(1.7 * ${mJ} / (1 + .007 * ${mJ})) calc(${mMp} * ${mCh}) calc(${mMp} * ${mSh}) / 1`);
  const tCi0 = T('ci0', `${mI00} 0 0 / 1`);
  const tCi1 = T('ci1', `${mI10} ${mI11} ${mI12} / 1`);
  const tCi2 = T('ci2', `${mI20} ${mI21} ${mI22} / 1`);
  const tCc0 = T('cc0', `${mI00} ${mI10} ${mI20} / 1`);
  const tCc1 = T('cc1', `0 ${mI11} ${mI21} / 1`);
  const tCc2 = T('cc2', `0 ${mI12} ${mI22} / 1`);
  const tCt0 = T('ct0', `${mC00} calc(${mCh} * ${mM0}) calc(${mSh} * ${mM0}) / 1`);
  const tCt1 = T('ct1', `0 ${mC11} ${mC21} / 1`);
  const tCt2 = T('ct2', `0 ${mC12} ${mC22} / 1`);
  const tBI = T('bi', [0, 1, 2].map((i) => ch(linStr(B_INV[i], ['r', 'g', 'b'], 4))).join(' ') + ' / 1');
  const tBT = T('bt', [0, 1, 2].map((i) => ch(linStr(B_TR[i], ['r', 'g', 'b'], 4))).join(' ') + ' / 1');

  const sOfY = (c) => `(${c} * (2 + 27.13 * pow(${c}, -.42) + .03686 * pow(${c}, .42)) / 168)`;
  const tS = T('s', `${['r', 'g', 'b'].map((c) => ch(sOfY(c))).join(' ')}`);
  const tSq = T('sq', 'calc(r * r) calc(g * g) calc(b * b)');
  const tOfP = T('ofp', 'calc(r * g) calc(r * b) calc(g * b) / 1');
  const tDsum = T('dsm', 'calc(r + g + b) 0 0 / 1');

  // Fixed sRGB CAM16 linear matrices; share M_S rows between tY & tYIn and N_S between tN & tDxM!
  const mr = [0, 1, 2].map((i) => T(`mr${i}`, linStr(M_S[i], ['r', 'g', 'b'], 5)));
  const tY = T('y', mr.map((e) => `max(1e-5, ${e})`).join(' '));
  const tYIn = T('yi', `${mr.map((e) => `calc(${e})`).join(' ')} / 1`);
  const dkBase = fmtN(detNS2 * DET_BINV2 * USC ** 4, 4);
  const tInvDet2 = T('id2', `calc(${dkBase} * ${tDi} / ((${mC00} * ${mDet}) * (${mC00} * ${mDet}))) 0 0 / 1`);
  const tN = T('N', [0, 1, 2].map((i) => ch(`${USC} * ${linStr(N_S[i], ['r', 'g', 'b'], 4)}`)).join(' '));
  const tDxS = T('dxs', 'calc(-.02 * r) calc(-.02 * g) calc(-.02 * b)');
  const tGM = T('gm', [0, 1, 2].map((i) => ch(`2 * ${linStr([M_S[0][i], M_S[1][i], M_S[2][i]], ['r', 'g', 'b'], 4)}`)).join(' '));

  const tTarget = reg('t', col(colT(colT(applyAd(colT(`var(${input})`, tYIn)), tU1), tU2), '-1 * r', '-1 * g', '-1 * b', 1));
  let curX = loc('x0', colT(`var(${input})`, tX0));

  const sum3 = (c0, c1, c2) => mix(col(c0, '2 * r', '2 * g', '2 * b'), mix(col(c1, '4 * r', '4 * g', '4 * b', null), col(c2, '4 * r', '4 * g', '4 * b', null)));
  // Returns 2 * (row . vec) via shared tDecSS2 (cancelled in db/gb mix scales below)
  const dot3x2 = (rowColor, vecColor) => colT(colT(mix(colT(rowColor, tEa), colT(vecColor, tSl)), tDecSS2), tDsum);

  for (let k = 0; k < steps; k++) {
    const Yk = loc(`y${k}`, colT(colT(curX, tOut, freeAlpha), tY));
    const Sk = reg(`s${k}`, colT(Yk, tS));
    const Ak = reg(`a${k}`, applyAd(Yk));
    const U1 = loc(`u${k}`, colT(Ak, tU1));
    const Rk = loc(`r${k}`, mix(colT(U1, tU2), tTarget));

    const db0 = mulPair(colT(U1, tCi0), 'r', Rk, 'r');
    const db1 = dot3x2(colT(U1, tCi1), Rk);
    const db2 = dot3x2(colT(U1, tCi2), Rk);
    const db = mix(col(db0, '2 * r', 0, 0, 1), mix(col(db1, 0, '2 * r', 0, 1), col(db2, 0, 0, '2 * r', 1)));
    const da = colT(db, tBI);

    const gb0 = dot3x2(colT(U1, tCt0), Rk);
    const gb1 = dot3x2(colT(U1, tCt1), Rk);
    const gb2 = dot3x2(colT(U1, tCt2), Rk);
    const gb = mix(col(gb0, 'r', 0, 0, 1), mix(col(gb1, 0, '2 * r', 0, 1), col(gb2, 0, 0, '2 * r', 1)));
    const ga = colT(gb, tBT);

    const dxFree = loc(`dx${k}`, colT(colT(colT(colT(mix(colT(Sk, tUl), colT(da, tSl)), tDecUS), tN), tDxS), tIn));
    const gVec = colT(colT(colT(mix(colT(Sk, tUli), colT(ga, tSl)), tDecUS), tGM), tOutT);
    const op = mix(colT(dxFree, tOf), colT(gVec, tOe));

    const U0 = loc(`w0_${k}`, colT(colT(colT(mix(colT(Sk, tUl), colT(colT(colT(U1, tCc0), tBI), tSl)), tDecUS), tN), tIn));
    const U1c = loc(`w1_${k}`, colT(colT(colT(mix(colT(Sk, tUl), colT(colT(colT(U1, tCc1), tBI), tSl)), tDecUS), tN), tIn));
    const U2c = loc(`w2_${k}`, colT(colT(colT(mix(colT(Sk, tUl), colT(colT(colT(U1, tCc2), tBI), tSl)), tDecUS), tN), tIn));
    const diag = loc(`dg${k}`, sum3(colT(U0, tSq), colT(U1c, tSq), colT(U2c, tSq)));
    const off = loc(`of${k}`, sum3(colT(U0, tOfP), colT(U1c, tOfP), colT(U2c, tOfP)));

    const detSN = mulPair(colT(U1, tInvDet2), 'r', Sk, '(r * g * b) * (r * g * b)');
    const nextX = schurFinish(diag, off, detSN, dxFree, op, curX);
    curX = k < steps - 1 ? reg(`x${k + 1}`, nextX) : loc(`x${k + 1}`, nextX);
  }

  const outExpr = `color-mix(in srgb-linear, ${colT(curX, tOut, 1)} 100%, var(${input}) 0%)`;
  const targetContainers = targetPrefix ? [] : targets.map((dest) => ({
    cond: `style(--gamut-target: ${dest})`,
    steps: gamutTransformDecls(dest, prefix),
  }));
  return { registers, steps: decls, outExpr, targetContainers };
}
