// Direct-<color> multi-gamut 3D perceptual gamut mappers (0 <number> @property, 0 atan2(), 0 animations):
//   - buildDirectC2KSpec(): pure-<color> lab()-space 4-step active-set 3D CIEDE2000 mapper (srgb, display-p3, rec2020),
//     accepting live `--gamut-in` or fallback `lch(--gamut-c2k-l, --gamut-c2k-c, --gamut-c2k-h)`.
//   - buildCam16UcsSpec(): pure-<color> srgb-linear 4-step active-set 3D CAM16-UCS (J'a'b') mapper (srgb, display-p3,
//     rec2020), exploiting the block-triangular Jacobian J_cam = C * B_const (0 trig, 0 3x3 inversion).
import { LINEAR_TO_XYZ } from './active-set-gma.mjs';
import { labSpace } from './ciede2000-collapse.mjs';

const DEG = Math.PI / 180;
const EPS = 216 / 24389, KAPPA = 24389 / 27, F_KNEE = 6 / 29;
const MAG_FLOOR = 0.000001, METRIC_UNIT = 10000;

const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const tr = (m) => m[0].map((_, j) => m.map((r) => r[j]));
const mul3 = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, a, k) => s + a * B[k][j], 0)));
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

// ---------------------------------------------------------------------------
// 1. Direct-<color> Multi-Gamut 3D CIEDE2000 (lab()-space, 0 <number> regs)
// ---------------------------------------------------------------------------
const T_K = (() => {
  const c = (d) => Math.cos(d * DEG), s = (d) => Math.sin(d * DEG);
  return {
    k0: 1 - 0.24 - 0.20 * c(63), c1: -0.17 * c(30) - 0.96 * c(6), s1: -0.17 * s(30) - 0.96 * s(6), c2: 0.48 + 1.6 * c(63),
    c3: 1.28 * c(6), s3: 1.28 * s(6), c4: -1.6 * c(63), sc: 0.8 * s(63), sc3: -1.6 * s(63),
  };
})();
const TP_K = (() => {
  const c = (d) => Math.cos(d * DEG), s = (d) => Math.sin(d * DEG);
  return {
    k0: -0.8 * s(63), c1: -0.17 * s(30) + 2.88 * s(6), c2: 6.4 * s(63), c3: -3.84 * s(6), c4: -6.4 * s(63),
    s1: 0.17 * c(30) - 2.88 * c(6), s3: 3.84 * c(6), sc: -0.96 - 3.2 * c(63), sc3: 6.4 * s(63),
  };
})();
const RHO_K = (360 / (25 * Math.PI)) ** 2;
const C275 = fmtN(Math.cos(275 * DEG)), S275 = fmtN(Math.sin(275 * DEG));
const polyStr = (K, c, s) => `(${fmtN(K.k0, 4)} + ${c} * (${fmtN(K.k1 ?? K.c1, 4)} + ${c} * (${fmtN(K.c2, 4)} + ${c} * (${fmtN(K.c3, 4)} + ${fmtN(K.c4, 4)} * ${c}))) + ${s} * (${fmtN(K.s1, 4)} + ${fmtN(K.s3, 4)} * ${s} * ${s} + ${c} * (${fmtN(K.sc, 4)} + ${fmtN(K.sc3, 4)} * ${c} * ${c})))`;
const rcStr = (sum) => `(2 / sqrt(1 + exp(7 * log(50 / max(.002, ${sum})))))`;
const slStr = (q) => `(1 + .015 * ${q} * ${q} / sqrt(20 + ${q} * ${q}))`;

export function buildDirectC2KSpec({
  prefix = '--gamut--c2-',
  steps = 4,
  relax = 0.75,
  inExpr = 'var(--gamut-in, lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40)))',
  targets = ['display-p3', 'rec2020'],
} = {}) {
  const P = (n) => `${prefix}${n}`, V = (n) => `var(${P(n)})`;
  const ch = (x) => (x === null ? 'none' : typeof x === 'number' ? fmtN(x) : /^(l|a|b|alpha|-?\d|\.\d)/.test(x) && !/[+\-*/(), ]/.test(x) ? x : `calc(${x})`);
  const lab = (src, L, A, B, al) => `lab(from ${src} ${ch(L)} ${ch(A)} ${ch(B)}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mix = (A, B) => `color-mix(in lab,${A},${B})`;

  const registers = [];
  const decls = [];
  const reg = (name, expr) => {
    registers.push({ name: P(name), syntax: '<color>', initial: 'transparent' });
    decls.push({ name: P(name), expr });
    return V(name);
  };
  const loc = (name, expr) => { decls.push({ name: P(name), expr }); return V(name); };
  const T = (n, body) => { decls.push({ name: P(`t-${n}`), expr: body }); return V(`t-${n}`); };

  const SIGN_A = 60, SIGN_D = 120, BAND_AT = 45, TINY = 1e-12, QSC = 0.01;
  const mulPair = (A, eA, B, eB) => lab(mix(lab(A, 0, `2 * (${eA})`, 0, 1), lab(B, 0, 0, `2 * (${eB})`, 1)), 0, 'a * b', 0, 1);
  const encABBody = (off, eA, eB) => {
    const fl = off === SIGN_A ? MAG_FLOOR : TINY;
    return `50 calc(log(max(${fl},abs(${eA}))) + ${off} * max(0,-1 * sign(${eA}))) calc(log(max(${fl},abs(${eB}))) + ${off} * max(0,-1 * sign(${eB}))) / 1`;
  };
  const encAB = (src, off, eA, eB) => labT(src, encABBody(off, eA, eB));

  const fLabCss = (c) => `(exp(log(max(${c}, ${fmtN(EPS)})) / 3) + ${fmtN(KAPPA / 116)} * min(${c} - ${fmtN(EPS)}, 0))`;
  const freeAlphaCss = '(.5 + (max(0, sign(l * (1 - l))) + 2 * max(0, sign(a * (1 - a))) + 4 * max(0, sign(b * (1 - b)))) / 16)';
  const aCodeCss = 'round(16 * (alpha - .5), 1)';
  const aFr = [`mod(${aCodeCss}, 2)`, `mod(round(down, ${aCodeCss} / 2, 1), 2)`, `round(down, ${aCodeCss} / 4, 1)`];
  const aHd = aFr.map((f) => `(1 - ${f})`);
  const knee2 = F_KNEE * F_KNEE;

  const targetDecls = (dest) => {
    const { M, N } = labSpace(dest);
    const detN2 = det3(N) ** 2;
    const sigN = [0, 1, 2].map((w) => linStr(N[w], ['l', 'a', 'b'], 4));
    const qForm = (x, y) => `(${fmtN(N[x][0] * N[y][0], 4)} * l + ${fmtN(N[x][0] * N[y][2] + N[x][2] * N[y][0], 4)} * a + ${fmtN(N[x][2] * N[y][2], 4)} * b)`;
    return [
      { name: P('t-x0'), expr: `clamp(0, ${linStr(N[0], ['(l - 50)', 'a', 'b'], 4)}, 1) clamp(0, ${linStr(N[1], ['(l - 50)', 'a', 'b'], 4)}, 1) clamp(0, ${linStr(N[2], ['(l - 50)', 'a', 'b'], 4)}, 1) / 1` },
      { name: P('t-f'), expr: `${[0, 1, 2].map((m) => ch(fLabCss(linStr(M[m], ['l', 'a', 'b'], 6)))).join(' ')} / ${ch(freeAlphaCss)}` },
      { name: P('t-dxm'), expr: `calc(10 + ${fmtN(-6 * relax, 4)} * ${linStr(N[0], ['(l - 50)', 'a', 'b'], 4)}) calc(${fmtN(-6 * relax, 4)} * ${linStr(N[1], ['(l - 50)', 'a', 'b'], 4)}) calc(${fmtN(-6 * relax, 4)} * ${linStr(N[2], ['(l - 50)', 'a', 'b'], 4)})` },
      { name: P('t-gm'), expr: `calc(50 + ${fmtN(6 * relax, 4)} * ${linStr([M[0][0], M[1][0], M[2][0]], ['(l - 50)', 'a', 'b'], 4)}) calc(${fmtN(6 * relax, 4)} * ${linStr([M[0][1], M[1][1], M[2][1]], ['(l - 50)', 'a', 'b'], 4)}) calc(${fmtN(6 * relax, 4)} * ${linStr([M[0][2], M[1][2], M[2][2]], ['(l - 50)', 'a', 'b'], 4)})` },
      { name: P('t-d1'), expr: `${[0, 1, 2].map((w) => `calc(${QSC} * ${sigN[w]} * ${sigN[w]})`).join(' ')}` },
      { name: P('t-d2'), expr: `${[0, 1, 2].map((w) => `calc(${qForm(w, w)})`).join(' ')} / none` },
      { name: P('t-o1'), expr: `calc(1 + ${QSC} * ${sigN[0]} * ${sigN[1]}) calc(${QSC} * ${sigN[0]} * ${sigN[2]}) calc(${QSC} * ${sigN[1]} * ${sigN[2]}) / 1` },
      { name: P('t-o2'), expr: `calc(1 + ${qForm(0, 1)}) calc(${qForm(0, 2)}) calc(${qForm(1, 2)}) / 1` },
      { name: P('dn'), expr: fmtN(0.25 * QSC * QSC * detN2, 4) },
      { name: P('t-out'), expr: dest === 'srgb' ? 'srgb-linear clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1' : 'srgb-linear r g b / 1' },
    ];
  };

  // Hoisted shared Lab-space arithmetic & stage templates (evaluated once per rule, reused across all 4 steps)
  const tDecAB = T('dab', `50 calc(exp(mod(2 * a + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(a - 45) - 30)) calc(exp(mod(2 * b + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(b - 45) - 30)) / 1`);
  const tDecUS = T('dus', 'calc(50 + sign(38 - l) * exp(2 * l - 82 + 26 * sign(38 - l))) calc(sign(38 - a) * exp(2 * a - 82 + 26 * sign(38 - a))) calc(sign(38 - b) * exp(2 * b - 82 + 26 * sign(38 - b)))');
  const tDecSS2 = T('dss', 'calc(50 + 2 * exp(12.5 * (mod(l + 6,12) - 6)) * sign(abs(l - 30) - 12)) calc(2 * exp(12.5 * (mod(a + 6,12) - 6)) * sign(abs(a - 30) - 12)) calc(2 * exp(12.5 * (mod(b + 6,12) - 6)) * sign(abs(b - 30) - 12)) / 1');
  const tEa = T('ea', encABBody(SIGN_A, 'a', 'b'));
  const tEd = T('ed', encABBody(SIGN_D, 'a', 'b'));
  const tEdSw = T('edw', encABBody(SIGN_D, 'b', 'a'));
  const tEaQ = T('eaq', encABBody(SIGN_A, `${QSC} * a`, `${QSC} * b`));
  const tEdQ = T('edq', encABBody(SIGN_D, 'l * l', 'l * b'));
  const tUl = T('ul', 'calc(28 + log(max(1e-9,l))) calc(28 + log(max(1e-9,a))) calc(28 + log(max(1e-9,b)))');
  const tUli = T('uli', 'calc(28 + log(max(1e-9,1 / l))) calc(28 + log(max(1e-9,1 / a))) calc(28 + log(max(1e-9,1 / b)))');
  const tSl10 = T('sl1', 'calc(28 + log(max(1e-9,abs(.1 * (l - 50)))) + 52 * max(0,-1 * sign(l - 50))) calc(28 + log(max(1e-9,abs(a))) + 52 * max(0,-1 * sign(a))) calc(28 + log(max(1e-9,abs(b))) + 52 * max(0,-1 * sign(b))) / none');
  const tSl50 = T('sl5', 'calc(28 + log(max(1e-9,abs(l - 50))) + 52 * max(0,-1 * sign(l - 50))) calc(28 + log(max(1e-9,abs(a))) + 52 * max(0,-1 * sign(a))) calc(28 + log(max(1e-9,abs(b))) + 52 * max(0,-1 * sign(b))) / none');
  const tEsa = T('esa', `calc(12 + .16 * log(max(${MAG_FLOOR},abs(l - 50))) + 24 * max(0,-1 * sign(l - 50))) calc(12 + .16 * log(max(${MAG_FLOOR},abs(a))) + 24 * max(0,-1 * sign(a))) calc(12 + .16 * log(max(${MAG_FLOOR},abs(b))) + 24 * max(0,-1 * sign(b))) / 1`);
  const tEsd = T('esd', 'calc(12 + .16 * log(max(1e-10,abs(l - 50))) + 48 * max(0,-1 * sign(l - 50))) calc(12 + .16 * log(max(1e-10,abs(a))) + 48 * max(0,-1 * sign(a))) calc(12 + .16 * log(max(1e-10,abs(b))) + 48 * max(0,-1 * sign(b))) / 1');
  const tUfh = T('ufh', 'calc(28 + log(max(1e-9,1 / b))) calc(28 + log(max(1e-9,1 / b))) calc(28 + log(max(1e-9,1 / a)))');
  const tUhf = T('uhf', 'calc(28 + log(max(1e-9,1 / a))) calc(28 + log(max(1e-9,1 / l))) calc(28 + log(max(1e-9,1 / l)))');
  const tUhh = T('uhh', 'calc(28 + log(max(1e-9,1 / max(1e-12,l)))) calc(28 + log(max(1e-9,1 / max(1e-12,a)))) calc(28 + log(max(1e-9,1 / max(1e-12,b))))');
  const tSfh = T('sfh', 'calc(28 + log(max(1e-9,abs(a))) + 52 * max(0,-1 * sign(a))) calc(28 + log(max(1e-9,abs(b))) + 52 * max(0,-1 * sign(b))) calc(28 + log(max(1e-9,abs(b))) + 52 * max(0,-1 * sign(b))) / none');
  const tShf = T('shf', 'calc(28 + log(max(1e-9,abs(l - 1))) + 52 * max(0,-1 * sign(l - 1))) calc(28 + log(max(1e-9,abs(l - 1))) + 52 * max(0,-1 * sign(l - 1))) calc(28 + log(max(1e-9,abs(a))) + 52 * max(0,-1 * sign(a))) / none');
  const tShh = T('shh', 'calc(28 + log(max(1e-9,abs(.5 * a))) + 52 * max(0,-1 * sign(.5 * a))) calc(28 + log(max(1e-9,abs(.5 * a))) + 52 * max(0,-1 * sign(.5 * a))) calc(28 + log(max(1e-9,abs(.5 * a))) + 52 * max(0,-1 * sign(.5 * a))) / none');
  const tScFH = T('cfh', `calc(50 + -2 * ${aFr[1]} * ${aHd[2]} * (l - 50)) calc(-2 * ${aFr[0]} * ${aHd[2]} * a) calc(-2 * ${aFr[0]} * ${aHd[1]} * b) / 1`);
  const tScHF = T('chf', `calc(50 + -4 * ${aHd[1]} * ${aFr[2]} * (l - 50)) calc(-4 * ${aHd[0]} * ${aFr[2]} * a) calc(-4 * ${aHd[0]} * ${aFr[1]} * b) / 1`);
  const tScHH = T('chh', `calc(50 + -4 * ${aHd[1]} * ${aHd[2]} * (l - 50)) calc(-4 * ${aHd[0]} * ${aHd[2]} * a) calc(-4 * ${aHd[0]} * ${aHd[1]} * b) / 1`);

  // Source Lab & CIEDE2000 preconditioner in pure <color> lanes (0 <number> regs)
  const src = reg('src', lab(inExpr, 'l', 'a', 'b', 1));
  const C1_s = 'hypot(a, b)';
  const g0_s = `(1 + .25 * (2 - ${rcStr(`2 * ${C1_s}`)}))`;
  const ap0_s = `(${g0_s} * a + ${MAG_FLOOR})`;
  const cp0_s = `max(${MAG_FLOOR}, hypot(${ap0_s}, b))`;
  const sh = reg('sh', lab(src, g0_s, `${ap0_s} / ${cp0_s}`, `b / ${cp0_s}`, 1));
  const sg = loc('sg', lab(src, `${cp0_s} / 8`, `${fmtN(METRIC_UNIT / (116 * 116))} * ${slStr('(l - 50)')} * ${slStr('(l - 50)')}`, g0_s, 1));

  const smetIn = mix(lab(sg, '2 * l', 0, 0, 1), lab(sh, 0, '2 * a', '2 * b', 1));
  const cp8 = '(8 * l)';
  const sc0_s = `(1 + .045 * ${cp8})`;
  const sh0_s = `(1 + .015 * ${cp8} * ${polyStr(T_K, 'a', 'b')})`;
  const cd0_s = `(${C275} * a + ${S275} * b)`;
  const u0_s = `clamp(0, (1 - ${cd0_s}) / max(${MAG_FLOOR}, 1 + ${cd0_s}), 1)`;
  const rt0_s = `(sin(${fmtN(60 * DEG)} * exp(-1 * ${fmtN(RHO_K)} * ${u0_s} / (1 + .66 * ${u0_s}))) * ${rcStr(`2 * ${cp8}`)})`;
  const kR_s = `(1 / max(.1, 1 - .25 * ${rt0_s} * ${rt0_s}))`;
  const rawA_s = `(${kR_s} * (${sc0_s} * ${sc0_s} * a * a - ${rt0_s} * ${sc0_s} * ${sh0_s} * a * b + ${sh0_s} * ${sh0_s} * b * b) / 25)`;
  const rawX_s = `(-1 * ${kR_s} * ((${sc0_s} * ${sc0_s} - ${sh0_s} * ${sh0_s}) * a * b + .5 * ${rt0_s} * ${sc0_s} * ${sh0_s} * (a * a - b * b)) / 10)`;
  const rawB_s = `(${kR_s} * (${sc0_s} * ${sc0_s} * b * b + ${rt0_s} * ${sc0_s} * ${sh0_s} * a * b + ${sh0_s} * ${sh0_s} * a * a) / 4)`;
  const damp_s = `(1 + .12 * ${rt0_s})`;
  const sr1 = loc('sr1', lab(smetIn, damp_s, rawA_s, rawX_s, 1));
  const sr2 = loc('sr2', lab(smetIn, damp_s, rawX_s, rawB_s, 1));
  const lamNode = lab(mix(lab(sg, 0, '2 * a', 0, 1), lab(sr1, 0, 0, '2 * l', 1)), 'a / b', 0, 0, 1);
  const iaNode = mulPair(sr1, 'a', sg, '1 / (a * b * b)');
  const ixNode = mulPair(sr1, 'b', sg, '1 / (a * b)');
  const ibNode = mulPair(sr2, 'b', sg, '1 / a');
  const sm1 = reg('sm1', mix(lab(lamNode, '2 * l', 0, 0, 1), mix(lab(iaNode, 0, '4 * a', 0, 1), lab(ixNode, 0, 0, '4 * a', 1))));
  const smB = reg('smB', mix(lab(sm1, '2 * l', '2 * b', 0, 1), lab(ibNode, 0, 0, '2 * a', 1)));
  const iaib = mulPair(sm1, 'a', smB, 'b');
  const smI = loc('smI', lab(mix(lab(iaib, 0, '2 * a', 0, 1), lab(sm1, 0, 0, '2 * b * b', 1)), 50, 'max(1e-12, a - b)', '1 / max(1e-12, a - b)', 1));
  const sh1 = loc('sh1', labT(mix(encAB(smB, SIGN_A, 'b', 'a'), encAB(smI, SIGN_D, 'b', 'b')), tDecAB));
  const sh2 = loc('sh2', labT(mix(encAB(sm1, SIGN_A, 'b', 'a'), encAB(smI, SIGN_D, 'b', 'b')), tDecAB));

  // Target-specific templates (default sRGB)
  decls.push(...targetDecls('srgb'));
  const tX0 = V('t-x0'), tF = V('t-f'), tDxM = V('t-dxm'), tGM = V('t-gm');
  const tD1 = V('t-d1'), tD2 = V('t-d2'), tO1 = V('t-o1'), tO2 = V('t-o2'), dnVar = V('dn'), tOut = V('t-out');

  const fInvCss = (c) => `(pow(max(${c}, ${fmtN(F_KNEE)}), 3) + ${fmtN(116 / KAPPA)} * min(${c} - ${fmtN(F_KNEE)}, 0))`;
  const x0a = lab(src, `50 + ${fInvCss('(l + 16) / 116 + a / 500')}`, fInvCss('(l + 16) / 116'), fInvCss('(l + 16) / 116 - b / 200'), 1);
  let curX = reg('x0', labT(x0a, tX0));

  // Target-independent gradient & Schur templates
  const tGL = T('gl', `0 calc(((b - a) / (${slStr('(.5 * (a + b) - 50)')} * ${slStr('(.5 * (a + b) - 50)')})) * (1 - (b - a) * .0075 * (.5 * (a + b) - 50) * (40 + (.5 * (a + b) - 50) * (.5 * (a + b) - 50)) / (${slStr('(.5 * (a + b) - 50)')} * (20 + (.5 * (a + b) - 50) * (.5 * (a + b) - 50)) * sqrt(20 + (.5 * (a + b) - 50) * (.5 * (a + b) - 50))))) 0 / 1`);
  const tP2 = T('p2', `calc(max(${MAG_FLOOR}, hypot(l * a, b)) / 8) calc(l * a / max(${MAG_FLOOR}, hypot(l * a, b))) calc(b / max(${MAG_FLOOR}, hypot(l * a, b))) / 1`);
  const hAB = `max(${MAG_FLOOR}, hypot(a, b))`;
  const dW3 = `(${C275} * a + ${S275} * b)`;
  const uW3 = `clamp(0, (${hAB} - ${dW3}) / max(${MAG_FLOOR}, ${hAB} + ${dW3}), 1)`;
  const tW3 = T('w3', `l calc(a / ${hAB}) calc(b / ${hAB}) / calc(exp(-1 * ${fmtN(RHO_K)} * ${uW3} / (1 + .66 * ${uW3})))`);
  const tTw3 = T('tw3', `0 0 calc(2 * ${polyStr(T_K, 'a', 'b')}) / 1`);
  const tTpw3 = T('tpw', `0 0 calc(2 * ${polyStr(TP_K, 'a', 'b')}) / 1`);
  const tRotW3 = T('rw3', `0 0 calc(2.4 * cos(${fmtN(60 * DEG)} * alpha) * alpha * sign(${C275} * b - ${S275} * a) * sqrt(max(0,-1 * log(max(${MAG_FLOOR},alpha))))) / 1`);
  const tOf = T('of', `calc(50 + 2 * (${aFr[1]} * ${aHd[2]} * b + ${aHd[1]} * ${aFr[2]} * a)) calc(2 * (${aFr[0]} * ${aHd[2]} * b + ${aHd[0]} * ${aFr[2]} * (l - 10))) calc(2 * (${aFr[0]} * ${aHd[1]} * a + ${aHd[0]} * ${aFr[1]} * (l - 10))) / 1`);
  const tOe = T('oe', `calc(50 + 2 * ${aHd[1]} * ${aHd[2]} * (l - 50)) calc(2 * ${aHd[0]} * ${aHd[2]} * a) calc(2 * ${aHd[0]} * ${aHd[1]} * b) / 1`);
  const tDk = T('dk', `calc(50 + 2 * (1 - ${aHd[1]} * ${aHd[2]}) * (l - 10)) calc(2 * (1 - ${aHd[0]} * ${aHd[2]}) * a) calc(2 * (1 - ${aHd[0]} * ${aHd[1]}) * b) / 1`);
  const tS = T('s', `calc(max(l * l, ${fmtN(knee2)})) calc(max(a * a, ${fmtN(knee2)})) calc(max(b * b, ${fmtN(knee2)}))`);
  const tJ = T('j', 'clamp(0, 2 * (l - 25), 1) clamp(0, 2 * a, 1) clamp(0, 2 * b, 1) / 1');

  const sum1_s = '(a + 8 * l)';
  const sc1_s = `(1 + .0225 * ${sum1_s})`;
  const p1_s = `((8 * l - a) / ${sc1_s})`;
  const dp1_s = `((1 + .045 * a) / (${sc1_s} * ${sc1_s}))`;
  const rc1_s = rcStr(sum1_s);
  const tGc1 = T('gc1', `0 calc(${p1_s} * ${dp1_s}) 0 / 1`);
  const tHpB = T('hpb', `0 0 calc(2 * ${p1_s}) / 1`);
  const tKcB = T('kcb', '0 0 calc(2 * (.5 / (8 * l) - (1 - 1 / (1 + .0075 * a * b)) / a)) / 1');
  const tGc3B = T('g3b', `0 0 calc(2 * (${dp1_s} + ${p1_s} * 3.5 * (1 - .25 * ${rc1_s} * ${rc1_s}) / ${sum1_s})) / 1`);
  const tRcA = T('rca', `0 calc(${rcStr('(a + 8 * l)')}) 0 / 1`);
  const tDq1A = T('dq1', '0 calc(2 * sqrt(a * 8 * l) * sqrt(max(0,1 - b * b))) 0 / 1');
  const tInvSh = T('ish', '0 0 calc(2 / (1 + .0075 * a * b)) / 1');
  const tGt2A = T('gt2', `0 calc(2 * ${rc1_s} * ${p1_s}) 0 / 1`);
  const tMul = T('ml', '0 calc(a * b) 0 / 1');

  for (let k = 0; k < steps; k++) {
    const F = reg(`f${k}`, labT(curX, tF));
    const gL = labT(mix(lab(src, 0, '2 * l', 0, 1), lab(F, 0, 0, '2 * (116 * a - 16)', 1)), tGL);
    const p2 = reg(`p${k}`, labT(mix(lab(sh, '2 * l', 0, 0, 1), lab(F, 0, '1000 * (l - a)', '400 * (a - b)', 1)), tP2));
    const w3 = loc(`w${k}`, labT(mix(lab(p2, '2 * l', 'a', 'b', 1), lab(sh, 0, 'a', 'b', 1)), tW3));
    const sinH = lab(mix(lab(sh, 0, 'a', 'b', 1), lab(w3, 0, 'b', '-1 * a', 1)), 0, '2 * (a * a + b * b) - 1', 0, 1);
    const U1 = reg(`u${k}`, mix(lab(p2, '2 * l', 0, 0, 1), mix(lab(sg, 0, '32 * l', 0, 1), lab(sinH, 0, 0, '4 * a', 1))));
    const U2 = loc(`v${k}`, mix(lab(U1, '2 * l', '2 * (a + 8 * l)', 0, 1), labT(w3, tTw3)));
    const qVal = labT(mix(lab(U1, 0, '4 * sqrt(a * 8 * l) * b', 0, 1), labT(U2, tInvSh)), tMul);
    const halfRt = labT(mix(labT(U1, tRcA), lab(w3, 0, 0, `2 * sin(${fmtN(60 * DEG)} * alpha)`, 1)), tMul);
    const Q = reg(`q${k}`, mix(lab(p2, '2 * l', 0, 0, 1), mix(lab(qVal, 0, '4 * a', 0, 1), lab(halfRt, 0, 0, '4 * a', 1))));
    const gC2_1 = labT(U1, tGc1);
    const hp = labT(mix(lab(Q, 0, '2 * b', 0, 1), labT(U1, tHpB)), tMul);
    const qEff = lab(mix(lab(Q, 0, '2 * a', 0, 1), lab(hp, 0, '-2 * a', 0, 1)), 0, 'a', 0, 1);
    const gC2_2 = labT(mix(lab(mulPair(Q, 'a', qEff, 'a'), 0, '2 * a', 0, 1), labT(U2, tKcB)), tMul);
    const gC2_3 = labT(mix(lab(Q, 0, '-2 * a * b', 0, 1), labT(U1, tGc3B)), tMul);
    const gC2 = lab(mix(lab(gC2_1, 0, '2 * a', 0, 1), mix(lab(gC2_2, 0, '4 * a', 0, 1), lab(gC2_3, 0, '4 * a', 0, 1))), 0, 'a', 0, 1);
    const dq1 = labT(mix(labT(U1, tDq1A), labT(U2, tInvSh)), tMul);
    const dq2 = mulPair(labT(mix(lab(U2, 0, '-0.0075 * a / (1 + .0075 * a * b)', 0, 1), labT(w3, tTpw3)), tMul), 'a', Q, 'a');
    const gth1 = mulPair(qEff, 'a', lab(mix(lab(dq1, 0, '2 * a', 0, 1), lab(dq2, 0, '2 * a', 0, 1)), 0, 'a', 0, 1), 'a');
    const gth2 = labT(mix(lab(labT(mix(labT(U1, tGt2A), lab(Q, 0, 0, '2 * a', 1)), tMul), 0, '2 * a', 0, 1), labT(w3, tRotW3)), tMul);
    const gthOverC = mulPair(lab(mix(lab(gth1, 0, '2 * a', 0, 1), lab(gth2, 0, '2 * a', 0, 1)), 0, 'a', 0, 1), 'a', p2, '1 / (8 * l)');
    const gp = loc(`gp${k}`, mix(lab(gC2, 50, '2 * a', 0, 1), lab(gthOverC, 50, 0, '2 * a', 1)));
    const rot1 = labT(mix(labT(gp, tEa), labT(p2, tEd)), tDecAB);
    const rot2 = labT(mix(labT(gp, tEa), labT(p2, tEdSw)), tDecAB);
    const gA = mulPair(lab(rot1, 0, 'a - b', 0, 1), 'a', sh, 'l');
    const gB = lab(rot2, 0, 'a + b', 0, 1);
    const gAB = loc(`ga${k}`, mix(lab(gA, 50, '2 * a', 0, 1), lab(gB, 50, 0, '2 * a', 1)));
    const dL = mulPair(gL, `${fmtN(58 / METRIC_UNIT)} * a`, sm1, 'l');
    const pIA = labT(mix(labT(sm1, tEa), labT(gAB, tEd)), tDecAB);
    const pIB = labT(mix(labT(smB, tEa), labT(gAB, tEd)), tDecAB);
    const offU = mix(lab(pIA, 50, '2 * (.025 * a - .01 * b)', 0, 1), lab(pIB, 50, 0, '2 * (.025 * a - .01 * b)', 1));
    const offS = lab(mix(lab(sm1, '2 * l', 0, 0, 1), lab(offU, 0, '2 * a', '2 * b', 1)), 50, 'l * a', 'l * b', 1);
    const D = reg(`d${k}`, lab(mix(lab(dL, '2 * a + 10', 0, 0, 1), lab(offS, 10, '2 * a', '2 * b', 1)), '50 + 10 * ((l - 10) + a)', 'l - 10', '(l - 10) + b', 1));

    const Sk = loc(`s${k}`, labT(F, tS));
    const dxFree = reg(`dx${k}`, labT(labT(mix(labT(Sk, tUl), labT(D, tSl10)), tDecUS), tDxM));
    const dUV = lab(D, 50, '.1 * (l - 50) - a', 'a - b', 1);
    const hd0p = labT(mix(labT(sh1, tEa), labT(dUV, tEd)), tDecAB);
    const hd2p = labT(mix(labT(sh2, tEa), labT(dUV, tEd)), tDecAB);
    const hd02 = mix(lab(hd0p, 50, '2 * (a + b)', 0, 1), lab(hd2p, 50, 0, '-2 * (a + b)', 1));
    const hdN = lab(mix(lab(D, '50 + 2 * a', 0, 0, 1), lab(hd02, 50, '2 * a', '2 * b', 1)), '50 + a', '(l - 50) - a - b', 'b', 1);
    const gVec = labT(labT(mix(labT(Sk, tUli), labT(hdN, tSl50)), tDecUS), tGM);
    const op = mix(labT(dxFree, tOf), labT(gVec, tOe));

    const qRR_RB = labT(mix(labT(sm1, tEaQ), labT(Sk, tEdQ)), tDecAB);
    const qBB = mulPair(smB, `${QSC} * b`, Sk, 'b * b');
    const qVec = loc(`qv${k}`, mix(lab(qRR_RB, '2 * a', '2 * b', 0, 1), lab(qBB, 0, 0, '2 * a', 1)));
    const diag = loc(`dg${k}`, mix(labT(Sk, tD1), labT(qVec, tD2)));
    const off = loc(`of${k}`, mix(labT(Sk, tO1), labT(qVec, tO2)));
    const fhRat = labT(mix(labT(diag, tUfh), labT(off, tSfh)), tDecUS);
    const hfRat = labT(mix(labT(diag, tUhf), labT(off, tShf)), tDecUS);
    const detSN = mulPair(smI, `${dnVar} * a`, Sk, '(l * a * b) * (l * a * b)');
    const minors = mix(lab(diag, 'a * b', 'l * b', 'l * a'), lab(off, '-1 * b * b', '-1 * a * a', '-1 * (l - 1) * (l - 1)', null));
    const hhRat = labT(mix(labT(minors, tUhh), labT(detSN, tShh)), tDecUS);
    const sc = mix(labT(fhRat, tScFH), mix(labT(hfRat, tScHF), labT(hhRat, tScHH)));
    const corr2 = labT(mix(labT(sc, tEsa), labT(op, tEsd)), tDecSS2);
    const dxKeep = labT(dxFree, tDk);
    curX = reg(`x${k + 1}`, labT(mix(curX, mix(dxKeep, corr2)), tJ));
  }

  const labOut = lab(labT(curX, tF), '116 * a - 16', '500 * (l - a)', '200 * (a - b)', 1);
  const outExpr = `color-mix(in srgb-linear, color(from ${labOut} ${tOut}) 100%, ${inExpr} 0%)`;
  const targetContainers = targets.map((dest) => ({
    cond: `style(--gamut-target: ${dest})`,
    steps: targetDecls(dest),
  }));
  return { registers, steps: decls, outExpr, targetContainers };
}

// ---------------------------------------------------------------------------
// 2. Direct-<color> Multi-Gamut 3D CAM16-UCS (J'a'b') Active-Set GMA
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

export function buildCam16UcsSpec({
  prefix = '--gamut--uc-',
  steps = 4,
  input = '--gamut-in',
  targets = ['display-p3', 'rec2020'],
} = {}) {
  const S2X = LINEAR_TO_XYZ.srgb;
  const M_S = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * RGB_D[i] * FL16 * S2X[k][j], 0) * 100));
  const P = (n) => `${prefix}${n}`, V = (n) => `var(${P(n)})`;
  const ch = (x) => (x === null ? 'none' : typeof x === 'number' ? fmtN(x) : /^(r|g|b|alpha|-?\d|\.\d)/.test(x) && !/[+\-*/(), ]/.test(x) ? x : `calc(${x})`);
  const col = (src, R, G, B, al) => `color(from ${src} srgb-linear ${ch(R)} ${ch(G)} ${ch(B)}${al === undefined ? '' : ` / ${ch(al)}`})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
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
  const M_ = (n, e) => { decls.push({ name: P(`m-${n}`), expr: `calc(${e})` }); return V(`m-${n}`); };

  const SIGN_A = 60, SIGN_D = 120, BAND_AT = 45, TINY = 1e-12, USC = 100;
  const mulPair = (A, eA, B, eB) => col(mix(col(A, `2 * (${eA})`, 0, 0, 1), col(B, 0, `2 * (${eB})`, 0, 1)), 'r * g', 0, 0, 1);

  // Hoisted srgb-linear log/projection bodies (reused across all 4 steps)
  const tDecUS = T('dus', 'calc(sign(20 - r) * exp(2 * r - 60 + 60 * sign(20 - r))) calc(sign(20 - g) * exp(2 * g - 60 + 60 * sign(20 - g))) calc(sign(20 - b) * exp(2 * b - 60 + 60 * sign(20 - b)))');
  const tDecSS = T('dss', `calc(exp(mod(2 * r + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(r - 45) - 30)) calc(exp(mod(2 * g + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(g - 45) - 30)) calc(exp(mod(2 * b + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(b - 45) - 30)) / 1`);
  const tDecSS2 = T('dss2', `calc(2 * exp(mod(2 * r + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(r - 45) - 30)) calc(2 * exp(mod(2 * g + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(g - 45) - 30)) calc(2 * exp(mod(2 * b + ${BAND_AT},${SIGN_A}) - ${BAND_AT}) * sign(abs(b - 45) - 30)) / 1`);
  const tUl = T('ul', 'calc(log(max(1e-9,r))) calc(log(max(1e-9,g))) calc(log(max(1e-9,b)))');
  const tUli = T('uli', 'calc(log(max(1e-9,1 / r))) calc(log(max(1e-9,1 / g))) calc(log(max(1e-9,1 / b)))');
  const tSl = T('sl', `calc(log(max(${TINY},abs(r))) + ${SIGN_D} * max(0,-1 * sign(r))) calc(log(max(${TINY},abs(g))) + ${SIGN_D} * max(0,-1 * sign(g))) calc(log(max(${TINY},abs(b))) + ${SIGN_D} * max(0,-1 * sign(b))) / none`);
  const tEa = T('ea', `calc(log(max(${MAG_FLOOR},abs(r))) + ${SIGN_A} * max(0,-1 * sign(r))) calc(log(max(${MAG_FLOOR},abs(g))) + ${SIGN_A} * max(0,-1 * sign(g))) calc(log(max(${MAG_FLOOR},abs(b))) + ${SIGN_A} * max(0,-1 * sign(b))) / 1`);
  const tEd = T('ed', `calc(log(max(${TINY},abs(r))) + ${SIGN_D} * max(0,-1 * sign(r))) calc(log(max(${TINY},abs(g))) + ${SIGN_D} * max(0,-1 * sign(g))) calc(log(max(${TINY},abs(b))) + ${SIGN_D} * max(0,-1 * sign(b))) / 1`);
  const tUfh = T('ufh', 'calc(log(max(1e-9,1 / b))) calc(log(max(1e-9,1 / b))) calc(log(max(1e-9,1 / g)))');
  const tUhf = T('uhf', 'calc(log(max(1e-9,1 / g))) calc(log(max(1e-9,1 / r))) calc(log(max(1e-9,1 / r)))');
  const tUhh = T('uhh', 'calc(log(max(1e-9,1 / max(1e-12,r)))) calc(log(max(1e-9,1 / max(1e-12,g)))) calc(log(max(1e-9,1 / max(1e-12,b))))');
  const tSfh = T('sfh', `calc(log(max(${TINY},abs(g))) + ${SIGN_D} * max(0,-1 * sign(g))) calc(log(max(${TINY},abs(b))) + ${SIGN_D} * max(0,-1 * sign(b))) calc(log(max(${TINY},abs(b))) + ${SIGN_D} * max(0,-1 * sign(b))) / none`);
  const tShf = T('shf', `calc(log(max(${TINY},abs(r))) + ${SIGN_D} * max(0,-1 * sign(r))) calc(log(max(${TINY},abs(r))) + ${SIGN_D} * max(0,-1 * sign(r))) calc(log(max(${TINY},abs(g))) + ${SIGN_D} * max(0,-1 * sign(g))) / none`);
  const tShh = T('shh', `calc(log(max(${TINY},abs(.5 * r))) + ${SIGN_D} * max(0,-1 * sign(.5 * r))) calc(log(max(${TINY},abs(.5 * r))) + ${SIGN_D} * max(0,-1 * sign(.5 * r))) calc(log(max(${TINY},abs(.5 * r))) + ${SIGN_D} * max(0,-1 * sign(.5 * r))) / none`);

  const adapt = (c) => `(sign(${c}) * 400 / (1 + 27.13 * exp(-.42 * log(max(1e-9, abs(${c}))))))`;
  const tAd = T('ad', `${['r', 'g', 'b'].map((c) => ch(adapt(c))).join(' ')}`);
  const tU1 = T('u1', 'calc(max(1e-9, 2 * r + g + .05 * b - .305)) calc((11 * r - 12 * g + b) / 11) calc((r + g - 2 * b) / 9) / calc(clamp(1e-9, (r + g + 1.05 * b + .305) / 2000, 1))');
  const J_s = `(100 * exp(${fmtN(CZ16)} * log(r / ${fmtN(AWN16)})))`;
  const rad_s = 'max(1e-6, hypot(g, b))';
  const ch_s = `(g / ${rad_s})`, sh_s = `(b / ${rad_s})`;
  const eh_s = `(.25 * (${fmtN(COS2)} * ${ch_s} - ${fmtN(SIN2)} * ${sh_s} + 3.8))`;
  const M_s = `(${fmtN(FL25_16 * K73_16)} * exp(.9 * log(max(1e-12, ${fmtN(P1K16)} * ${eh_s} * ${rad_s} / (2000 * alpha)))) * sqrt(${J_s} / 100))`;
  const Mp_s = `(log(1 + .0228 * ${M_s}) / .0228)`;
  const tU2 = T('u2', `calc(1.7 * ${J_s} / (1 + .007 * ${J_s})) calc(${Mp_s} * ${ch_s}) calc(${Mp_s} * ${sh_s}) / 1`);
  const tNegU2 = T('nu2', `calc(-1.7 * ${J_s} / (1 + .007 * ${J_s})) calc(-1 * ${Mp_s} * ${ch_s}) calc(-1 * ${Mp_s} * ${sh_s}) / 1`);

  const freeAlpha = '(.5 + (max(0, sign(r * (1 - r))) + 2 * max(0, sign(g * (1 - g))) + 4 * max(0, sign(b * (1 - b)))) / 16)';
  const aCode = 'round(16 * (alpha - .5), 1)';
  const aFr = [`mod(${aCode}, 2)`, `mod(round(down, ${aCode} / 2, 1), 2)`, `round(down, ${aCode} / 4, 1)`];
  const aHd = aFr.map((f) => `(1 - ${f})`);

  const u_s = '(2000 * alpha)';
  const mJ = M_('J', J_s);
  const mRd = M_('rd', rad_s);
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
  const mC10 = M_('c10', `${mCh} * ${mM0}`);
  const mC20 = M_('c20', `${mSh} * ${mM0}`);
  const mC11 = M_('c11', `${mCh} * ${mM1} + ${mMp} * ${mSh} * ${mSh} / ${mRd}`);
  const mC12 = M_('c12', `${mCh} * ${mM2} - ${mMp} * ${mSh} * ${mCh} / ${mRd}`);
  const mC21 = M_('c21', `${mSh} * ${mM1} - ${mMp} * ${mCh} * ${mSh} / ${mRd}`);
  const mC22 = M_('c22', `${mSh} * ${mM2} + ${mMp} * ${mCh} * ${mCh} / ${mRd}`);
  const mDet = M_('dt', `${mC11} * ${mC22} - ${mC12} * ${mC21}`);

  const mI00 = M_('i00', `1 / ${mC00}`);
  const mI10 = M_('i10', `(-1 * ${mC22} * ${mC10} + ${mC12} * ${mC20}) / (${mC00} * ${mDet})`);
  const mI11 = M_('i11', `${mC22} / ${mDet}`);
  const mI12 = M_('i12', `-1 * ${mC12} / ${mDet}`);
  const mI20 = M_('i20', `(${mC21} * ${mC10} - ${mC11} * ${mC20}) / (${mC00} * ${mDet})`);
  const mI21 = M_('i21', `-1 * ${mC21} / ${mDet}`);
  const mI22 = M_('i22', `${mC11} / ${mDet}`);

  const tCi0 = T('ci0', `${mI00} 0 0 / 1`);
  const tCi1 = T('ci1', `${mI10} ${mI11} ${mI12} / 1`);
  const tCi2 = T('ci2', `${mI20} ${mI21} ${mI22} / 1`);
  const tCt0 = T('ct0', `${mC00} ${mC10} ${mC20} / 1`);
  const tCt1 = T('ct1', `0 ${mC11} ${mC21} / 1`);
  const tCt2 = T('ct2', `0 ${mC12} ${mC22} / 1`);
  const tVc0 = T('vc0', [0, 1, 2].map((m) => ch(`${fmtN(B_INV[m][0], 4)} * ${mI00} + ${fmtN(B_INV[m][1], 4)} * ${mI10} + ${fmtN(B_INV[m][2], 4)} * ${mI20}`)).join(' ') + ' / 1');
  const tVc1 = T('vc1', [0, 1, 2].map((m) => ch(`${fmtN(B_INV[m][1], 4)} * ${mI11} + ${fmtN(B_INV[m][2], 4)} * ${mI21}`)).join(' ') + ' / 1');
  const tVc2 = T('vc2', [0, 1, 2].map((m) => ch(`${fmtN(B_INV[m][1], 4)} * ${mI12} + ${fmtN(B_INV[m][2], 4)} * ${mI22}`)).join(' ') + ' / 1');
  const tBI = T('bi', [0, 1, 2].map((i) => ch(linStr(B_INV[i], ['r', 'g', 'b'], 4))).join(' ') + ' / 1');
  const tBT = T('bt', [0, 1, 2].map((i) => ch(linStr(B_TR[i], ['r', 'g', 'b'], 4))).join(' ') + ' / 1');

  const sOfY = (c) => `(${c} / (.42 * ${adapt(c)} * (1 - ${adapt(c)} / 400)))`;
  const tS = T('s', `${['r', 'g', 'b'].map((c) => ch(sOfY(c))).join(' ')}`);
  const tOf = T('of', `calc(2 * (${aFr[1]} * ${aHd[2]} * b + ${aHd[1]} * ${aFr[2]} * g)) calc(2 * (${aFr[0]} * ${aHd[2]} * b + ${aHd[0]} * ${aFr[2]} * r)) calc(2 * (${aFr[0]} * ${aHd[1]} * g + ${aHd[0]} * ${aFr[1]} * r)) / 1`);
  const tOe = T('oe', `calc(2 * ${aHd[1]} * ${aHd[2]} * r) calc(2 * ${aHd[0]} * ${aHd[2]} * g) calc(2 * ${aHd[0]} * ${aHd[1]} * b) / 1`);
  const tDk = T('dk', `calc(2 * (1 - ${aHd[1]} * ${aHd[2]}) * r) calc(2 * (1 - ${aHd[0]} * ${aHd[2]}) * g) calc(2 * (1 - ${aHd[0]} * ${aHd[1]}) * b) / 1`);
  const tSq = T('sq', 'calc(r * r) calc(g * g) calc(b * b)');
  const tOfP = T('ofp', 'calc(r * g) calc(r * b) calc(g * b) / 1');
  const tJ = T('j', 'clamp(0, 2 * r, 1) clamp(0, 2 * g, 1) clamp(0, 2 * b, 1) / 1');
  const tScFH = T('cfh', `calc(-2 * ${aFr[1]} * ${aHd[2]} * r) calc(-2 * ${aFr[0]} * ${aHd[2]} * g) calc(-2 * ${aFr[0]} * ${aHd[1]} * b) / 1`);
  const tScHF = T('chf', `calc(-4 * ${aHd[1]} * ${aFr[2]} * r) calc(-4 * ${aHd[0]} * ${aFr[2]} * g) calc(-4 * ${aHd[0]} * ${aFr[1]} * b) / 1`);
  const tScHH = T('chh', `calc(-4 * ${aHd[1]} * ${aHd[2]} * r) calc(-4 * ${aHd[0]} * ${aHd[2]} * g) calc(-4 * ${aHd[0]} * ${aHd[1]} * b) / 1`);
  const tDsum = T('dsm', 'calc(r + g + b) 0 0 / 1');

  const targetDecls = (dest) => {
    const D2X = LINEAR_TO_XYZ[dest];
    const IN = mul3(inv3(D2X), S2X);
    const OUT = mul3(inv3(S2X), D2X);
    const M = M16.map((r, i) => [0, 1, 2].map((j) => r.reduce((s, x, k) => s + x * RGB_D[i] * FL16 * D2X[k][j], 0) * 100));
    const N = inv3(M);
    const detN2 = det3(N) ** 2;
    return [
      { name: P('t-x0'), expr: dest === 'srgb' ? 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / 1' : `clamp(0, ${linStr(IN[0], ['r', 'g', 'b'], 4)}, 1) clamp(0, ${linStr(IN[1], ['r', 'g', 'b'], 4)}, 1) clamp(0, ${linStr(IN[2], ['r', 'g', 'b'], 4)}, 1) / 1` },
      { name: P('t-y'), expr: `${[0, 1, 2].map((m) => `calc(max(1e-5, ${linStr(M[m], ['r', 'g', 'b'], 5)}))`).join(' ')} / calc(${freeAlpha})` },
      { name: P('t-id2'), expr: `calc(${fmtN(detN2 * DET_BINV2 * USC ** 4, 4)} / ((${mC00} * ${mDet}) * (${mC00} * ${mDet}))) 0 0 / 1` },
      { name: P('t-N'), expr: [0, 1, 2].map((i) => ch(`${USC} * ${linStr(N[i], ['r', 'g', 'b'], 4)}`)).join(' ') },
      { name: P('t-dxm'), expr: [0, 1, 2].map((i) => ch(`-2 * ${linStr(N[i], ['r', 'g', 'b'], 4)}`)).join(' ') },
      { name: P('t-gm'), expr: [0, 1, 2].map((i) => ch(`2 * ${linStr([M[0][i], M[1][i], M[2][i]], ['r', 'g', 'b'], 4)}`)).join(' ') },
      { name: P('t-out'), expr: dest === 'srgb' ? 'r g b / 1' : `${[0, 1, 2].map((i) => ch(linStr(OUT[i], ['r', 'g', 'b'], 6))).join(' ')} / 1` },
    ];
  };

  decls.push(...targetDecls('srgb'));
  const tX0 = V('t-x0'), tY = V('t-y'), tInvDet2 = V('t-id2'), tN = V('t-N'), tDxM = V('t-dxm'), tGM = V('t-gm'), tOut = V('t-out');

  const yIn = col(`var(${input})`, linStr(M_S[0], ['r', 'g', 'b']), linStr(M_S[1], ['r', 'g', 'b']), linStr(M_S[2], ['r', 'g', 'b']), 1);
  const tTarget = reg('t', colT(colT(colT(yIn, tAd), tU1), tNegU2));
  let curX = reg('x0', colT(`var(${input})`, tX0));

  const sum3 = (c0, c1, c2) => mix(col(c0, '2 * r', '2 * g', '2 * b'), mix(col(c1, '4 * r', '4 * g', '4 * b', null), col(c2, '4 * r', '4 * g', '4 * b', null)));
  const dot3 = (rowColor, vecColor) => colT(colT(mix(colT(rowColor, tEa), colT(vecColor, tEd)), tDecSS), tDsum);

  for (let k = 0; k < steps; k++) {
    const Yk = loc(`y${k}`, colT(curX, tY));
    const Sk = reg(`s${k}`, colT(Yk, tS));
    const Ak = reg(`a${k}`, colT(Yk, tAd));
    const U1 = loc(`u${k}`, colT(Ak, tU1));
    const Rk = reg(`r${k}`, mix(colT(U1, tU2), tTarget));

    const db0 = dot3(colT(U1, tCi0), Rk);
    const db1 = dot3(colT(U1, tCi1), Rk);
    const db2 = dot3(colT(U1, tCi2), Rk);
    const db = mix(col(db0, '2 * r', 0, 0, 1), mix(col(db1, 0, '4 * r', 0, 1), col(db2, 0, 0, '4 * r', 1)));
    const da = colT(db, tBI);

    const gb0 = dot3(colT(U1, tCt0), Rk);
    const gb1 = dot3(colT(U1, tCt1), Rk);
    const gb2 = dot3(colT(U1, tCt2), Rk);
    const gb = mix(col(gb0, '2 * r', 0, 0, 1), mix(col(gb1, 0, '4 * r', 0, 1), col(gb2, 0, 0, '4 * r', 1)));
    const ga = colT(gb, tBT);

    const dxFree = reg(`dx${k}`, colT(colT(mix(colT(Sk, tUl), colT(da, tSl)), tDecUS), tDxM));
    const gVec = colT(colT(mix(colT(Sk, tUli), colT(ga, tSl)), tDecUS), tGM);
    const op = mix(colT(dxFree, tOf), colT(gVec, tOe));

    const U0 = loc(`w0_${k}`, colT(colT(mix(colT(Sk, tUl), colT(colT(U1, tVc0), tSl)), tDecUS), tN));
    const U1c = loc(`w1_${k}`, colT(colT(mix(colT(Sk, tUl), colT(colT(U1, tVc1), tSl)), tDecUS), tN));
    const U2c = loc(`w2_${k}`, colT(colT(mix(colT(Sk, tUl), colT(colT(U1, tVc2), tSl)), tDecUS), tN));
    const diag = reg(`dg${k}`, sum3(colT(U0, tSq), colT(U1c, tSq), colT(U2c, tSq)));
    const off = reg(`of${k}`, sum3(colT(U0, tOfP), colT(U1c, tOfP), colT(U2c, tOfP)));

    const fhRat = colT(mix(colT(diag, tUfh), colT(off, tSfh)), tDecUS);
    const hfRat = colT(mix(colT(diag, tUhf), colT(off, tShf)), tDecUS);
    const detSN = mulPair(colT(U1, tInvDet2), 'r', Sk, '(r * g * b) * (r * g * b)');
    const minors = mix(col(diag, 'g * b', 'r * b', 'r * g'), col(off, '-1 * b * b', '-1 * g * g', '-1 * r * r', null));
    const hhRat = colT(mix(colT(minors, tUhh), colT(detSN, tShh)), tDecUS);
    const sc = mix(colT(fhRat, tScFH), mix(colT(hfRat, tScHF), colT(hhRat, tScHH)));
    const corr2 = colT(mix(colT(sc, tEa), colT(op, tEd)), tDecSS2);
    const dxKeep = colT(dxFree, tDk);
    curX = reg(`x${k + 1}`, colT(mix(curX, mix(dxKeep, corr2)), tJ));
  }

  const outExpr = `color-mix(in srgb-linear, ${colT(curX, tOut)} 100%, var(${input}) 0%)`;
  const targetContainers = targets.map((dest) => ({
    cond: `style(--gamut-target: ${dest})`,
    steps: targetDecls(dest),
  }));
  return { registers, steps: decls, outExpr, targetContainers };
}
