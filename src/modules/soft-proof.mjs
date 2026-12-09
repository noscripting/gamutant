// Direct-<color> Bidirectional FOGRA39 (and Multi-Substrate) CMYK Separation & Press Soft-Proofing Engine:
//   - 0 runtime JS, 0 @font-face, 0 resting animations, 0 <number> @property registers, 0 Firefox Q77 alpha loss.
//   - Core softProofPart(): pure <color> SIMD registers (14 Bank-o regs, 16 total @property, 6 pow()).
//   - Stage 1: Hyperbolic K-bracketing (xA:2, xB:2) + hyperbolic-interpolated 2-step YN warm start via unified
//     single-reference YN evaluation.
//   - Stage 2: Native C++ CIE Lab D50 (lab(from ...)) 2-block Active-Set Gauss-Newton with fused CIEDE2000
//     metric Q = W^T W (qab packed in W1 alpha), unclamped -0.03 ink perturbations, and frozen Block-1 curvatures.
//   - Outputs:
//       --gamut-out       True press soft-proof color (exact round-trip <= 0.5/255 on in-gamut press colors; true
//                         perceptual projection onto the curved 4D ink polyhedron for out-of-gamut sRGB/Display P3)
//       --gamut-cmyk-cmy  Exact float32 nominal (C, M, Y) ink plate coverages in color(srgb-linear C M Y / 1)
//       --gamut-cmyk-k    Exact float32 (K, C+M+Y+K, 0) in color(srgb-linear K SUM 0 / 1)
//   - Original Follow-Ups:
//       1. Live press out-of-gamut warning / DeltaE00 heatmap & CMYK plate previews (.soft-proof-alarm,
//          .soft-proof-heatmap, .cmyk-plate-{c,m,y,k}; 0 extra @property registers)
//       2. Multi-substrate press profiles (--gamut-press: fogra39 | uncoated | newsprint via @container style() &
//          .press-* modifier classes) + paper-white simulation (--gamut-paper-sim) & black-point compensation (--gamut-bpc)
//       3. 5th-ink Extended Color Gamut (ECG) spot overprint & automatic 5th-ink separation (CMYK + Orange/Green/Violet)
import { NOT_ALPHA_SUPPORTS } from './common.mjs';
import { compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';
import { demoteBarriers } from './css-linker.mjs';
import { PRESS_PROFILES, ECG_INKS, evalPressCmykJs, evalEcgOverprintJs, whitenerOfLab, solveSoftProofJs } from './soft-proof-eval.mjs';
export { PRESS_PROFILES, ECG_INKS, evalPressCmykJs, evalEcgOverprintJs, whitenerOfLab, solveSoftProofJs };

const fmt = (x, p = 4) => {
  if (Object.is(x, -0) || Math.abs(x) < 1e-10) return '0';
  let s = String(+x.toPrecision(p));
  if (s.includes('e')) s = x.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
  return s.replace(/^(-?)0\./, '$1.');
};

// ---------------------------------------------------------------------------
// 3. Native-Lab Direct-<color> Pure-CSS SIMD Compiler
//    0 <number> regs, 14 Bank-o <color> regs (16 total @property), 6 pow()!
// ---------------------------------------------------------------------------
const polyExpr = (row, p = 3) => {
  const [a0, ac, am, ay, acm, acy, amy, acmy] = row;
  const t = (c, e) => (Math.abs(c) < 1e-9 ? '' : ` + ${fmt(c, p)}*${e}`);
  return `${fmt(a0, p)} + r*(${fmt(ac, p)} + g*(${fmt(acm, p)}${t(acmy, 'b')})${t(acy, 'b')}) + g*(${fmt(am, p)}${t(amy, 'b')})${t(ay, 'b')}`
    .replace(/\+ -/g, '- ');
};
const polyRestExpr = (row, p = 3) => {
  const [, ac, am, ay, acm, acy, amy, acmy] = row;
  const t = (c, e) => (Math.abs(c) < 1e-9 ? '' : ` + ${fmt(c, p)}*${e}`);
  return `r*(${fmt(ac, p)} + g*(${fmt(acm, p)}${t(acmy, 'b')})${t(acy, 'b')}) + g*(${fmt(am, p)}${t(amy, 'b')})${t(ay, 'b')}`
    .replace(/\+ -/g, '- ');
};
const matRowExpr = (row, vars = ['r', 'g', 'b'], p = 4) =>
  row.map((k, i) => (Math.abs(k) < 1e-9 ? '' : `${fmt(k, p)}*${vars[i]}`)).filter(Boolean).join(' + ').replace(/\+ -/g, '- ');

// Shared FOGRA39 base evaluator templates (emitted ONCE and parameterized across FOGRA39/Uncoated/Newsprint via ps = 1 - lift!)
// Since C0[i][0] === 1 and pf + ps === 1: pf + ps*(1 + rest) === 1 + ps*rest (0 pf variable needed!)
function sharedYnDecls(pre, p = 3) {
  const PN = (n) => `${pre}${n}`;
  const V = (n) => `var(${PN(n)})`;
  const F = PRESS_PROFILES.fogra39;
  const tYn = F.C0.map((row, i) => `calc(1 + ${V('ps')}*(${polyRestExpr(row, p)} + (2*alpha - 1)*(${polyExpr(F.D1[i], p)})))`).join(' ') + '/1';
  const tMi = F.Minv.map((row) => `calc((${matRowExpr(row, ['r', 'g', 'b'], p)})/${V('ps')})`).join(' ') + '/none';
  return [
    { name: PN('yn'), expr: tYn },
    { name: PN('mi'), expr: tMi },
  ];
}

function profileScalarDecls(P, pre) {
  const PN = (n) => `${pre}${n}`;
  return [
    { name: PN('ps'), expr: fmt(1 - P.lift, 2) },
    { name: PN('pn'), expr: fmt(P.n, 3) },
    { name: PN('pt'), expr: fmt(P.tvi, 3) },
    { name: PN('pb'), expr: fmt(P.bpLin, 2) },
    { name: PN('pr'), expr: fmt(P.paperLin[0] - 1, 3) },
    { name: PN('pg'), expr: fmt(P.paperLin[1] - 1, 3) },
    { name: PN('po'), expr: fmt(P.paperLin[2] - 1, 3) },
    { name: PN('dt'), expr: fmt(P.tac, 3) },
  ];
}

export function buildSoftProofSpec({
  prefix = '--gamut--p',
  sweeps = 2,
  input = '--gamut-in',
  profiles = ['uncoated', 'newsprint'],
} = {}) {
  const PN = (n) => `${prefix}${n}`;
  const V = (n) => `var(${PN(n)})`;
  const VF = (n, fb = 'red') => `var(${PN(n)},${fb})`;
  const col = (src, R, G, B, al = '1') => `color(from ${src} srgb-linear ${R} ${G} ${B}/${al})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const lab = (src, L, A, B, al = '1') => `lab(from ${src} ${L} ${A} ${B}/${al})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mixL = (A, B) => `color-mix(in lab,${A},${B})`;

  const seen = new Set();
  const registers = [];
  const publicRegisters = [];
  const decls = [];
  const pushDecl = (full, expr) => {
    if (seen.has(full)) throw new Error(`Duplicate soft-proof property: ${full}`);
    seen.add(full);
    decls.push({ name: full, expr });
  };
  const reg = (name, expr, rawName = false) => {
    const full = rawName ? name : PN(name);
    if (rawName) publicRegisters.push({ name: full, syntax: '<color>', inherits: true, initial: 'transparent' });
    else registers.push({ name: full, syntax: '<color>', initial: 'transparent' });
    pushDecl(full, expr);
    return `var(${full})`;
  };
  const loc = (name, expr, keep = false) => { pushDecl(PN(name), expr); return keep ? VF(name) : V(name); };
  const T = (name, expr, keep = false) => { pushDecl(PN(name), expr); return keep ? VF(name, '0') : V(name); };

  for (const d of sharedYnDecls(prefix, 3)) pushDecl(d.name, d.expr);
  for (const d of profileScalarDecls(PRESS_PROFILES.fogra39, prefix)) pushDecl(d.name, d.expr);

  // Shared parameterized press templates emitted ONCE (ONLY 6 pow() total!)
  const tPn = T('p2', ['r', 'g', 'b'].map((ch) => `pow(max(0,${ch}),${V('pn')})`).join(' ') + '/1', true);
  const tIn = T('iv', ['r', 'g', 'b'].map((ch) => `pow(clamp(0,${ch},1),1/${V('pn')})`).join(' ') + '/1', true);
  const tTv = T('tv', ['r', 'g', 'b'].map((ch) => `clamp(0,2*${ch}/(1 + ${V('pt')} + sqrt(1 + ${V('pt')}*(2 + ${V('pt')} - 4*${ch}))),1)`).join(' ') + '/1', true);
  const tEf = T('ef', ['r', 'g', 'b'].map((ch) => `calc(${ch}*(1 + ${V('pt')} - ${V('pt')}*${ch}))`).join(' ') + '/1', true);
  const tPa = T('pa', [['r', 'pr'], ['g', 'pg'], ['b', 'po']].map(([ch, k]) => `calc(${ch}*(1 + var(--gamut-paper-sim,0)*${V(k)}))`).join(' ') + '/1');
  const tBp = T('bp', ['r', 'g', 'b'].map((ch) => `calc(${ch} + var(--gamut-bpc,0)*${V('pb')}*(1 - ${ch}))`).join(' ') + '/1');
  const tYn = VF('yn', '0'), tMi = VF('mi', '0'), vDt = V('dt');
  const kScaleConst = fmt(PRESS_PROFILES.fogra39.kScale, 3);
  const kMaxDivExpr = `${V('ps')}*${fmt(PRESS_PROFILES.fogra39.kMaxDiv, 3)}`;
  const tacExpr = loc('tc', `clamp(.5,var(--gamut-tac,${vDt}),4)`);

  // Minimal srgb-linear & native-Lab SIMD algebra templates
  const tNg = T('ng', 'calc(-1*r) calc(-1*g) calc(-1*b)/1');
  const tX2 = T('x2', 'calc(2*r) calc(2*g) calc(2*b)/1');
  const tCl = T('cl', 'clamp(0,r,.98) clamp(0,g,.98) clamp(0,b,.98)/1');
  const tS2 = T('s2', 'calc(-2*r) calc(-2*g) calc(-2*b)/1');
  const tMa = T('ma', 'calc(r*alpha) calc(g*alpha) calc(b*alpha)/1');
  const tDv = T('dv', 'calc(2*r/alpha) calc(2*g/alpha) calc(2*b/alpha)/1');
  const tD2 = T('d2', 'calc(-2*r/alpha) calc(-2*g/alpha) calc(-2*b/alpha)/1');
  const tD1 = T('d1', 'calc(-2.24*r/alpha) calc(-2.24*g/alpha) calc(-2.24*b/alpha)/1');

  // Native Lab centered arithmetic templates (L centered at 50, a/b centered at 0)
  const tLn = T('ln', 'calc(100 - l) calc(-1*a) calc(-1*b)/1');
  const tLs = T('ls', 'calc(50 + (l - 50)*(l - 50)) calc(a*a) calc(b*b)/1');
  const tLu = T('lu', 'calc(50 - (l - 50)*(l - 50)) calc(-1*a*a) calc(-1*b*b)/1');
  const tL4 = T('l4', 'calc(50 + 4*(l - 50)) calc(4*a) calc(4*b)/1');
  const tLm = T('lm', 'calc(50 + (l - 50)*(.8*alpha - .4)) calc(a*(.8*alpha - .4)) calc(b*(.8*alpha - .4))/1');
  const tL1 = T('l1', 'calc(50 + .1*(l - 50)) calc(.1*a) calc(.1*b)/1');
  const tNm = T('nm', '50 calc(2*((l - 50) + a + b)) 0/1');
  const tDm = T('dm', '50 0 calc(4*((l - 50) + a + b))/1');
  const tS8 = T('s6', '50 0 0/calc(.5 + clamp(-.351,.1716*a/max(.000121,b + .000121),.351))');

  const divS = (A, sAl, tpl = tDv) => colT(mix(A, sAl), tpl);
  const kToAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(.5 + .5*r))`;
  const kToSAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(max(.045,1 - ${kScaleConst}*r)))`;
  const evalYNSingle = (cmy, kAl, stripAlpha = true) => colT(mix(stripAlpha ? `color(from ${cmy} srgb-linear r g b/none)` : cmy, kAl), tYn);
  const evalLab = (cmy, kAl, stripAlpha = true) => lab(colT(evalYNSingle(cmy, kAl, stripAlpha), tPn), 'l', 'a', 'b');

  const mulLabHalf = (A, B, nB = labT(B, tLn)) => mixL(labT(mixL(A, B), tLs), labT(mixL(A, nB), tLu));
  const mulLabK2 = (A, kAl) => labT(mixL(A, kAl), tLm);

  // Input + BPC (registered so invalid --gamut-in falls back to black across both YN and Lab paths!) + target YN + native CIE Lab D50 target
  const inLin = reg('i', colT(`var(${input},#808080)`, tBp));
  const yT = reg('y', colT(inLin, tIn));
  const nYT = loc('ny', colT(yT, tNg));
  const lT = loc('l', lab(inLin, 'l', 'a', 'b'), true);
  const nlT = loc('nl', labT(lT, tLn));

  // Fused CIEDE2000 symmetric Lab metric tensor Q = W^T W packed directly in ONE Lab register W1 in 2 hops (0 pow(), 0 trig, 0 cRt, 0 q1L/mixL!):
  //   Hop 1: L = C/2 (full float32!), a = u = cos(h), b = v = sin(h), alpha = 1/sL^2 (linear, in [0.32, 1])
  //   Hop 2: exact Q_aa, Q_bb, Q_ab = u^2/sC^2 + v^2/sH^2 +- R_T*u*v/(sC*sH)
  const sC = '(1 + .0585*l)', sH = '(1 + .0195*l)', hD = '(1 + 7*max(0,1 - .087*a + .996*b))', lC = 'max(.5,l)';
  const rtHalf = `(-.94/(${hD}*${hD})/(1 + 7112/(${lC}*${lC}*${lC})))`;
  const wt0 = lab(
    lT,
    'calc(.5*hypot(a + 1e-6,b))',
    'calc((a + 1e-6)/max(1e-6,hypot(a + 1e-6,b)))',
    'calc(b/max(1e-6,hypot(a + 1e-6,b)))',
    'calc(1/((1 + .015*abs(l - 50))*(1 + .015*abs(l - 50))))',
  );
  const Q1reg = reg('W1', lab(
    wt0,
    'calc(50 + alpha)',
    `calc(a*a/(${sC}*${sC}) + b*b/(${sH}*${sH}) - 2*${rtHalf}*a*b/(${sC}*${sH}))`,
    `calc(b*b/(${sC}*${sC}) + a*a/(${sH}*${sH}) + 2*${rtHalf}*a*b/(${sC}*${sH}))`,
    `clamp(0,.5 + 2.5*(a*b*(1/(${sC}*${sC}) - 1/(${sH}*${sH})) + ${rtHalf}*(a*a - b*b)/(${sC}*${sH})),1)`,
  ));
  const Q1 = loc('q1c', lab(Q1reg, 'l', 'a', 'b'), true);
  const nQ1 = loc('n1', labT(Q1reg, tLn), true);
  const w1Al = loc('wa', `lab(from ${Q1reg} none none none/alpha)`);

  // -------------------------------------------------------------------------
  // Stage 1: Hyperbolic K-Bracket (xA:2, xB:2 with b1 barrier!) + 2-Step YN Warm Start (y1 barrier!)
  //   Fused tMi (/none) + tDv/tD2/tD1 cuts 12+ color(from) hops; b1 & y1 barriers eliminate 2x-4x YN re-eval!
  // -------------------------------------------------------------------------
  const ynSolveAtK = (kCol, stepTpls, clampTpl, tag, regSteps, xInit = null, zeroK = false) => {
    if (zeroK) {
      let cur = loc(`${tag}0`, col(colT(col(yT, 'calc(r - 1)', 'calc(g - 1)', 'calc(b - 1)'), tMi), 'r', 'g', 'b'));
      for (let i = 0; i < stepTpls.length; i++) {
        const rH = mix(colT(col(cur, 'r', 'g', 'b', '.5'), tYn), nYT);
        const next = colT(mix(cur, colT(colT(rH, tMi), stepTpls[i])), tX2);
        cur = regSteps.includes(i + 1) ? reg(`${tag}${i + 1}`, next) : loc(`${tag}${i + 1}`, next);
      }
      return cur;
    }
    const kAl = loc(`ka${tag}`, kToAl(kCol));
    const sAl = loc(`sa${tag}`, kToSAl(kCol));
    const wrap = (e) => (clampTpl ? colT(e, clampTpl) : e);
    let cur;
    if (xInit) {
      cur = xInit;
    } else {
      const diff0 = mix(yT, col(kCol, `calc(${kMaxDivExpr}*r - 1)`, `calc(${kMaxDivExpr}*r - 1)`, `calc(${kMaxDivExpr}*r - 1)`));
      cur = loc(`${tag}0`, wrap(divS(colT(diff0, tMi), sAl, tDv)));
    }
    for (let i = 0; i < stepTpls.length; i++) {
      const rH = colT(mix(evalYNSingle(cur, kAl), nYT), tMi);
      const next = wrap(colT(mix(cur, divS(rH, sAl, stepTpls[i])), tX2));
      cur = regSteps.includes(i + 1) ? reg(`${tag}${i + 1}`, next) : loc(`${tag}${i + 1}`, next);
    }
    return { cur, kAl };
  };

  const xA = ynSolveAtK('black', [tS2, tS2], null, 'a', [2], null, true);
  const kB = loc('B', col(yT, 'clamp(.08,1 - max(r,g,b),.88)', '0', '0'));
  const xB = ynSolveAtK(kB, [tD2, tD2], null, 'b', [1, 2]).cur;

  // Log-ratio hyperbolic K-bracket (0 mulVec, evaluates xA - xB once!)
  const sB1Al = `color(from ${kB} srgb-linear none none none/calc(.2125*r/(1 - .85*r)))`;
  const lnDx = loc('rt', col(mix(xA, colT(xB, tNg)), 'calc(-1*log(max(1e-4,2*r)))', 'calc(-1*log(max(1e-4,2*g)))', 'calc(-1*log(max(1e-4,2*b)))'), true);
  const lnSMin = mix(col(xA, 'log(max(1e-8,r - 1))', 'log(max(1e-8,g - 1))', 'log(max(1e-8,b - 1))'), lnDx);
  const lnSMax = mix(col(xA, 'log(max(1e-8,r))', 'log(max(1e-8,g))', 'log(max(1e-8,b))'), lnDx);
  const rPack = col(mix(col(lnSMin, 'exp(2*max(r,g,b))', '0', '0'), col(lnSMax, '0', 'exp(2*min(r,g,b))', '0')), 'r', 'g', 'b', 'none');
  const ekBounds = col(mix(rPack, sB1Al), 'clamp(0,1.1765*(1 - 1/(1 + 8*r*alpha)),1)', 'clamp(0,1.1765*(1 - 1/(1 + 8*g*alpha)),1)', '0');
  const gcrEff = `clamp(0,var(--gamut-gcr,.5) + max(0,3 - ${tacExpr})*.45 + .35*r,1)`;
  let kCur = reg('k0', col(ekBounds, `clamp(0,min(g,r) + (.04 + .9*${gcrEff})*max(0,g - r),1)`, '0', '0'));

  const tLerpPack = mix(col(kCur, 'calc(r/(1 - .85*r))', '0', '0'), col(kB, '0', 'calc(r/(1 - .85*r))', '0'));
  const tLerpAl = `color(from ${tLerpPack} srgb-linear none none none/clamp(0,.5*r/max(1e-4,g),1))`;
  const dxAB = col(mix(xB, colT(xA, tNg)), 'r', 'g', 'b', 'none');
  const xInit = loc('y0', colT(colT(mix(xA, col(mix(dxAB, tLerpAl), 'calc(4*r*alpha)', 'calc(4*g*alpha)', 'calc(4*b*alpha)')), tX2), tCl));
  const ySolved = ynSolveAtK(kCur, [tD1, tD2], tCl, 'y', [1, 2], xInit);
  let cmyCur = ySolved.cur;
  const kAlY = ySolved.kAl;

  // -------------------------------------------------------------------------
  // Stage 2: Native-Lab 2-Block Secant Gauss-Newton (ALWAYS -0.22 secant, packed q1 den register!)
  //   Packs (denC, denM, denY) into ONE Lab register q1 -> frees 2 registers for b1 & d2c (6 fewer pow()!)
  // -------------------------------------------------------------------------
  const qMulExpr = (d) => mixL(labT(mulLabHalf(d, Q1, nQ1), tL4), mulLabK2(lab(d, '50', 'b', 'a', 'none'), w1Al));
  const denOf = (A) => mixL(
    labT(mulLabHalf(labT(A, tLs), Q1, nQ1), tDm),
    mulLabK2(lab(A, '50', '0', 'calc(2*a*b)', 'none'), w1Al),
  );
  const stepCh = (A, g, nG, denExpr, ch) => {
    const al = labT(mixL(labT(mulLabHalf(A, g, nG), tNm), denExpr), tS8);
    if (ch === 0) return col(al, 'calc(4*(alpha - .5))', '0', '0');
    if (ch === 1) return col(al, '0', 'calc(4*(alpha - .5))', '0');
    if (ch === 2) return col(al, '0', '0', 'calc(2*(alpha - .5))');
    return col(al, 'calc(1.28205*(alpha - .5))', '0', '0');
  };

  // Block 1: base Lab d00 + registered g0 (d0k) + 3 registered secant columns d1c, d1m, d1y + packed q1 + K + CMY
  const L0 = reg('d00', evalLab(cmyCur, kAlY));
  const nL0 = loc('n0', labT(L0, tLn), true);
  const d0 = loc('d0', labT(mixL(L0, nlT), tL1));
  const g0 = reg('d0k', qMulExpr(d0));
  const nG0 = loc('ng0', labT(g0, tLn), true);

  const d1c = reg('d1c', labT(mixL(evalLab(col(cmyCur, 'calc(r - .22)', 'g', 'b', 'none'), kAlY, false), nL0), tL1));
  const d1m = reg('d1m', labT(mixL(evalLab(col(cmyCur, 'r', 'calc(g - .22)', 'b', 'none'), kAlY, false), nL0), tL1));
  const d1y = reg('d1y', labT(mixL(evalLab(col(cmyCur, 'r', 'g', 'calc(b - .22)', 'none'), kAlY, false), nL0), tL1));
  const qDen = reg('q1', mixL(
    mixL(lab(denOf(d1c), 'calc(4*b)', '0', '0'), lab(denOf(d1m), '0', 'calc(4*b)', '0')),
    lab(denOf(d1y), '0', '0', 'calc(2*b)'),
  ));
  const denC = lab(qDen, '50', '0', 'l');
  const denM = lab(qDen, '50', '0', 'a');
  const denY = lab(qDen, '50', '0', 'b');

  const kAlM = `color(from ${kCur} srgb-linear none none none/calc(.39 + .5*r))`;
  const Ak = reg('ak', labT(mixL(evalLab(cmyCur, kAlM), nL0), tL1));
  kCur = reg('c0k', col(mix(kCur, stepCh(Ak, g0, nG0, denOf(Ak), 3)), 'clamp(0,2*r,1)', '0', '0'));
  const kAl1 = loc('j0', kToAl(kCur));

  const st1 = mix(mix(stepCh(d1c, g0, nG0, denC, 0), stepCh(d1m, g0, nG0, denM, 1)), stepCh(d1y, g0, nG0, denY, 2));
  cmyCur = reg('c1m', col(mix(cmyCur, st1), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)'));

  if (sweeps > 1) {
    // Block 2: register d2c = 0.05*(L2 - Lt) so evalLab(cmyCur, kAl1) evaluates ONCE (3 pow() instead of 9!)
    const d2 = reg('d2c', labT(mixL(evalLab(cmyCur, kAl1), nlT), tL1));
    const g2 = reg('d20', qMulExpr(d2));
    const nG2 = loc('ng2', labT(g2, tLn), true);
    const st2 = mix(mix(stepCh(d1c, g2, nG2, denC, 0), stepCh(d1m, g2, nG2, denM, 1)), stepCh(d1y, g2, nG2, denY, 2));
    cmyCur = loc('c2m', col(mix(cmyCur, st2), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)'));
  }

  // -------------------------------------------------------------------------
  // Final Exact Single-Reference TAC Enforcement (evaluates cmyNomRaw ONCE!) & Reconstruction
  // -------------------------------------------------------------------------
  const cmyNomRaw = loc('cn', colT(cmyCur, tTv));
  const kNom = loc('kn', colT(kCur, tTv));
  const tacRemAl = `color(from ${kNom} srgb-linear none none none/clamp(0,(${tacExpr} - r)/4,1))`;
  const cmyFinalNom = reg('--gamut-cmyk-cmy', col(
    mix(`color(from ${cmyNomRaw} srgb-linear r g b/none)`, tacRemAl),
    'calc(r*min(1,4*alpha/max(1e-6,r + g + b)))',
    'calc(g*min(1,4*alpha/max(1e-6,r + g + b)))',
    'calc(b*min(1,4*alpha/max(1e-6,r + g + b)))',
  ), true);
  const cmyFinalEff = colT(cmyFinalNom, tEf);
  const finalLin = loc('fl', colT(evalYNSingle(cmyFinalEff, kAl1), tPn), true);
  const finalPaper = colT(finalLin, tPa);

  const cmykKExpr = mix(col(kNom, 'calc(2*r)', 'calc(2*r)', '0'), col(cmyFinalNom, '0', 'calc(2*(r + g + b))', '0'));
  const outExpr = finalPaper;

  const targetContainers = profiles.map((id) => ({
    cond: `style(--gamut-press:${id})`,
    steps: profileScalarDecls(PRESS_PROFILES[id], prefix),
  }));

  return {
    registers,
    publicRegisters,
    steps: decls,
    outExpr,
    cmyExpr: cmyFinalNom,
    kExpr: cmykKExpr,
    targetContainers,
    profileModifierRules: profiles.map((id) => ({
      selector: `.soft-proof.press-${id},.cmyk-from.press-${id}`,
      decls: profileScalarDecls(PRESS_PROFILES[id], prefix),
    })),
  };
}

export function softProofPart({ sweeps = 2, includeProfiles = false, demote = true } = {}) {
  const spec = buildSoftProofSpec({ sweeps, input: '--gamut--sp-in', profiles: includeProfiles ? ['uncoated', 'newsprint'] : [] });
  const spWebkitIn = 'oklab(from color-mix(in oklab, oklab(from oklch(from var(--gamut-in, #808080) l c calc(h) / clamp(0, sign(c - 0.000001), 1)) l a b / alpha), oklab(from lch(from var(--gamut-in, #808080) l min(c, 400) calc(h)) l a b / 0.000001)) l a b / 1)';
  const raw = compilePartClass({
    name: 'soft-proof',
    selector: '.soft-proof,.cmyk-from',
    publicRegisters: spec.publicRegisters,
    registers: spec.registers,
    steps: [
      { name: '--gamut--sp-in', expr: 'var(--gamut-in, #808080)' },
      ...spec.steps,
      { name: '--gamut-cmyk-k', expr: spec.kExpr },
    ],
    outExpr: spec.outExpr,
    modifiers: includeProfiles ? spec.profileModifierRules : [],
    containers: [
      ...(includeProfiles ? spec.targetContainers : []),
    ],
    blocks: [
      { at: NOT_ALPHA_SUPPORTS, rules: [{ selector: '.soft-proof,.cmyk-from', decls: [{ name: '--gamut--sp-in', expr: spWebkitIn }] }] },
    ],
  });
  const spPin = (n) => /^--gamut--p(?:i|y|l|W1|a[12]|b[12]|k0|y[012]|d0[0k]|d1[cmy]|q1|ak|c0k|c1m|d2[0c])$/.test(n);
  return demote ? demoteBarriers(raw, { varBudget: 52000, calcDepthBudget: 50, maxDupBytes: 6000, pin: spPin }).css : raw;
}

// Follow-Up 1: Live Press Out-of-Gamut Warning, DeltaE00 Heatmap & CMYK Separation Plate Previews (0 @property!)
export function softProofAlarmPart({ prefix = '--gamut--p' } = {}) {
  const V = (n) => `var(${prefix}${n})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const lab = (src, L, A, B, al = '1') => `lab(from ${src} ${L} ${A} ${B}/${al})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mixL = (A, B) => `color-mix(in lab,${A},${B})`;
  const mulLabHalf = (A, B, nB = labT(B, V('ln'))) => mixL(labT(mixL(A, B), V('ls')), labT(mixL(A, nB), V('lu')));
  const mulLabK2 = (A, kAl) => labT(mixL(A, kAl), V('lm'));

  // Live press DeltaE00 directly from core's --gamut--pfl and fused native-Lab metric Q = W^T W (reuses core's dm & ma!)
  const dLabExpr = labT(mixL(lab(V('fl'), 'l', 'a', 'b'), V('nl')), V('l1'));
  const qd = labT(mulLabHalf(labT(V('ad'), V('ls')), V('q1c'), V('n1')), V('dm'));
  const qo = mulLabK2(lab(V('ad'), '50', '0', 'calc(2*a*b)', 'none'), V('wa'));
  const deLab = lab(mixL(qd, qo), '50', '0', '0', 'clamp(0,sqrt(max(0,b))/10,1)');
  const deExpr = `color(from ${deLab} srgb-linear calc(200*alpha) 0 0/1)`;

  const thr = 'var(--gamut-alarm-threshold,1.5)';
  const oogT = `clamp(0,(r - ${thr})/max(.5,var(--gamut-alarm-scale,15)),1)`;
  const alarmAl = `color(from var(--gamut-press-de) srgb-linear none none none/${oogT})`;
  const diffHalf = mix('var(--gamut-alarm-color,#ff00cc)', colT('var(--gamut-out)', V('ng')));
  const tDiff = colT(colT(mix(`color(from ${diffHalf} srgb-linear r g b/none)`, alarmAl), V('ma')), V('x2'));
  const alarmOut = colT(mix('var(--gamut-out)', tDiff), V('x2'));

  const heatExpr = `color(from var(--gamut-press-de) srgb-linear `
    + `clamp(.01,(r - 6)/8,1) `
    + `clamp(.01,min((r - 1)/5,(18 - r)/8),.9) `
    + `clamp(.01,max(.08*(1 - r/4),max(1 - abs(r - 3)/4,(r - 16)/8)),1)/1)`;

  return compileFamilyClass({
    rules: [
      {
        selector: '.soft-proof-alarm,.soft-proof-heatmap',
        decls: [
          { name: `${prefix}ad`, expr: dLabExpr },
          { name: '--gamut-press-de', expr: deExpr },
        ],
      },
      { selector: '.soft-proof-alarm', decls: [{ name: '--gamut-press-oog', expr: alarmOut }] },
      { selector: '.soft-proof-heatmap', decls: [{ name: '--gamut-press-heatmap', expr: heatExpr }] },
      { selector: '.cmyk-plate-c', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-cmy) srgb-linear calc(1 - r) calc(1 - .658*r) calc(1 - .234*r)/1)' }] },
      { selector: '.cmyk-plate-m', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-cmy) srgb-linear calc(1 - .206*g) calc(1 - g) calc(1 - .791*g)/1)' }] },
      { selector: '.cmyk-plate-y', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-cmy) srgb-linear 1 calc(1 - .152*b) calc(1 - b)/1)' }] },
      { selector: '.cmyk-plate-k', decls: [{ name: '--gamut-plate', expr: 'color(from var(--gamut-cmyk-k) srgb-linear calc(1 - .983*r) calc(1 - .986*r) calc(1 - .985*r)/1)' }] },
    ],
  });
}

// Follow-Up 2: Multi-Substrate Press Profiles (uncoated FOGRA47 & newsprint ISOnewspaper26v4)
export function softProofPressProfilesPart({ prefix = '--gamut--p' } = {}) {
  const blocks = ['uncoated', 'newsprint'].map((id) => ({
    at: `@container style(--gamut-press:${id})`,
    rules: [{ selector: '.soft-proof,.cmyk-from', decls: profileScalarDecls(PRESS_PROFILES[id], prefix) }],
  }));
  const rules = ['uncoated', 'newsprint'].map((id) => ({
    selector: `.soft-proof.press-${id},.cmyk-from.press-${id}`,
    decls: profileScalarDecls(PRESS_PROFILES[id], prefix),
  }));
  return compileFamilyClass({ rules, blocks });
}

// Follow-Up 3: 5th-Ink Extended-Gamut Spot Overprint & Closed-Form 0-Register Automatic 5th-Ink ECG Separation
export function softProofEcgPart({ prefix = '--gamut--p' } = {}) {
  const PN = (n) => `${prefix}${n}`;
  const V = (n) => `var(${PN(n)})`;
  const col = (src, R, G, B) => `color(from ${src} srgb-linear ${R} ${G} ${B}/1)`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;

  const tNg = V('ng'), tX2 = V('x2'), tMa = V('ma');
  const tPn = V('p2'), tIn = V('iv'), tEf = V('ef'), tTv = V('tv'), tPa = V('pa');
  const baseLin = V('fl'), yT = V('y');

  const decls = [];
  const loc = (name, expr, keep = false) => { decls.push({ name: PN(`e${name}`), expr }); return keep ? `var(${PN(`e${name}`)},red)` : V(`e${name}`); };
  const tSq = loc('sq', 'calc(r*r) calc(g*g) calc(b*b)/1');
  const tNs = loc('ns', 'calc(-1*r*r) calc(-1*g*g) calc(-1*b*b)/1');

  const mulHalf = (A, B, nB = colT(B, tNg)) => mix(colT(mix(A, B), tSq), colT(mix(A, nB), tNs));
  const mulVec = (A, B, nB) => colT(mulHalf(A, B, nB), tX2);
  const mulAl = (A, sAl) => colT(mix(`color(from ${A} srgb-linear r g b/none)`, sAl), tMa);

  const spotColor = loc('sc', `var(--gamut-spot-color,${V('esi')})`);
  const baseYN = loc('by', colT(baseLin, tIn), true);
  const nBaseYN = loc('nb', colT(baseYN, tNg));
  const spotYN = loc('sy', colT(spotColor, tIn));
  const overYN = loc('oy', mulVec(spotYN, col(baseYN, 'calc(.85*r + .15)', 'calc(.85*g + .15)', 'calc(.85*b + .15)')));
  const dSub = loc('ds', colT(mix(spotYN, nBaseYN), tX2), true);

  const resYN = loc('ry', mix(yT, nBaseYN));
  const numDot = col(mulHalf(resYN, dSub), 'calc(8*(r + g + b))', '0', '0');
  const denDot = col(dSub, '0', 'calc(2*(r*r + g*g + b*b))', '0');
  const sMaxEff = loc('sm', colT(col('var(--gamut-cmyk-k)', `clamp(0,${V('tc')} - g,1)`, '0', '0'), tEf));
  const projPack = mix(numDot, mix(denDot, col(sMaxEff, '0', '0', 'calc(4*r)')));
  const sCur = loc('s1', col(projPack, 'clamp(0,r/max(1e-4,g),b)', '0', '0'));

  const evalLin = (delta, sCol) => colT(colT(mix(baseYN, mulAl(delta, `color(from ${sCol} srgb-linear none none none/r)`)), tX2), tPn);
  const sManCol = loc('mf', colT('color(srgb-linear clamp(0,var(--gamut-spot,0),1) 0 0/1)', tEf));
  const sPct = loc('sf', 'calc(100%*max(0,sign(var(--gamut-spot,-1) + .0001)))', true);
  const dChoice = colT(mix(`color-mix(in srgb-linear,${overYN} ${sPct},${spotYN})`, nBaseYN), tX2);
  const sChoice = loc('sc2', `color-mix(in srgb-linear,${sManCol} ${sPct},${sCur})`, true);
  const ecgPaper = colT(evalLin(dChoice, sChoice), tPa);
  const spotNom = colT(sChoice, tTv);

  const inkPresets = Object.entries(ECG_INKS).map(([k, v]) => ({
    k,
    hex: '#' + v.srgb.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join(''),
  }));

  return compileFamilyClass({
    registers: [],
    rules: [
      {
        selector: '.soft-proof-ecg',
        decls: [
          { name: PN('esi'), expr: '#ff7000' },
          ...decls,
          { name: '--gamut-cmyk-spot', expr: spotNom },
          { name: '--gamut-out', expr: ecgPaper },
        ],
      },
      ...inkPresets.map(({ k, hex }) => ({
        selector: `.soft-proof-ecg.ecg-${k}`,
        decls: [{ name: PN('esi'), expr: hex }],
      })),
    ],
    blocks: inkPresets.map(({ k, hex }) => ({
      at: `@container style(--gamut-spot-ink:${k})`,
      rules: [{ selector: '.soft-proof-ecg', decls: [{ name: PN('esi'), expr: hex }] }],
    })),
  });
}

// Chrome @function --gamut-soft-proof() & --gamut-cmyk-from(): Exact 1-to-1 CPS parity with class!
export function softProofDirectFunctions(pool, { prefix = '--gamut--p' } = {}) {
  const PN = (n) => `${prefix}${n}`;
  const V = (n) => `var(${PN(n)})`;
  const col = (src, R, G, B, al = '1') => `color(from ${src} srgb-linear ${R} ${G} ${B}/${al})`;
  const colT = (src, tpl) => `color(from ${src} srgb-linear ${tpl})`;
  const mix = (A, B) => `color-mix(in srgb-linear,${A},${B})`;
  const lab = (src, L, A, B, al = '1') => `lab(from ${src} ${L} ${A} ${B}/${al})`;
  const labT = (src, tpl) => `lab(from ${src} ${tpl})`;
  const mixL = (A, B) => `color-mix(in lab,${A},${B})`;

  const profs = ['fogra39', 'uncoated', 'newsprint'];
  const byName = new Map();
  for (const id of profs) {
    for (const d of profileScalarDecls(PRESS_PROFILES[id], prefix)) {
      if (!byName.has(d.name)) byName.set(d.name, []);
      byName.get(d.name).push([id, d.expr]);
    }
  }
  const profDecls = [
    ...sharedYnDecls(prefix, 3),
    ...[...byName.entries()].map(([name, entries]) => ({
      name,
      expr: selectIf('--gamut-press', entries, 'fogra39'),
    })),
  ];

  const tplDecls = [
    ...profDecls,
    { name: PN('p2'), expr: ['r', 'g', 'b'].map((ch) => `pow(max(0,${ch}),${V('pn')})`).join(' ') + '/1' },
    { name: PN('iv'), expr: ['r', 'g', 'b'].map((ch) => `pow(clamp(0,${ch},1),1/${V('pn')})`).join(' ') + '/1' },
    { name: PN('tv'), expr: ['r', 'g', 'b'].map((ch) => `clamp(0,2*${ch}/(1 + ${V('pt')} + sqrt(1 + ${V('pt')}*(2 + ${V('pt')} - 4*${ch}))),1)`).join(' ') + '/1' },
    { name: PN('ef'), expr: ['r', 'g', 'b'].map((ch) => `calc(${ch}*(1 + ${V('pt')} - ${V('pt')}*${ch}))`).join(' ') + '/1' },
    { name: PN('pa'), expr: [['r', 'pr'], ['g', 'pg'], ['b', 'po']].map(([ch, k]) => `calc(${ch}*(1 + var(--gamut-paper-sim,0)*${V(k)}))`).join(' ') + '/1' },
    { name: PN('bp'), expr: ['r', 'g', 'b'].map((ch) => `calc(${ch} + var(--gamut-bpc,0)*${V('pb')}*(1 - ${ch}))`).join(' ') + '/1' },
    { name: PN('tc'), expr: `clamp(.5,var(--gamut-tac,${V('dt')}),4)` },
    { name: PN('ng'), expr: 'calc(-1*r) calc(-1*g) calc(-1*b)/1' },
    { name: PN('x2'), expr: 'calc(2*r) calc(2*g) calc(2*b)/1' },
    { name: PN('br'), expr: 'r r r/1' },
    { name: PN('cl'), expr: 'clamp(0,r,.98) clamp(0,g,.98) clamp(0,b,.98)/1' },
    { name: PN('s2'), expr: 'calc(-2*r) calc(-2*g) calc(-2*b)/1' },
    { name: PN('s1'), expr: 'calc(-2.24*r) calc(-2.24*g) calc(-2.24*b)/1' },
    { name: PN('dv'), expr: 'calc(r/alpha) calc(g/alpha) calc(b/alpha)/1' },
    { name: PN('ln'), expr: 'calc(100 - l) calc(-1*a) calc(-1*b)/1' },
    { name: PN('ls'), expr: 'calc(50 + (l - 50)*(l - 50)) calc(a*a) calc(b*b)/1' },
    { name: PN('lu'), expr: 'calc(50 - (l - 50)*(l - 50)) calc(-1*a*a) calc(-1*b*b)/1' },
    { name: PN('l4'), expr: 'calc(50 + 4*(l - 50)) calc(4*a) calc(4*b)/1' },
    { name: PN('lm'), expr: 'calc(50 + (l - 50)*(.8*alpha - .4)) calc(a*(.8*alpha - .4)) calc(b*(.8*alpha - .4))/1' },
    { name: PN('l1'), expr: 'calc(50 + .1*(l - 50)) calc(.1*a) calc(.1*b)/1' },
  ];

  const divS = (A, sAl) => colT(mix(A, sAl), V('dv'));
  const kScaleConst = fmt(PRESS_PROFILES.fogra39.kScale, 3);
  const kMaxDivExpr = `${V('ps')}*${fmt(PRESS_PROFILES.fogra39.kMaxDiv, 3)}`;
  const kToAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(.5 + .5*r))`;
  const kToSAl = (kCol) => `color(from ${kCol} srgb-linear none none none/calc(max(.045,1 - ${kScaleConst}*r)))`;
  const evalYNSingle = (cmy, kAl) => colT(mix(`color(from ${cmy} srgb-linear r g b/none)`, kAl), V('yn'));
  const evalLab = (cmy, kAl) => lab(colT(evalYNSingle(cmy, kAl), V('p2')), 'l', 'a', 'b');
  const mulLabHalf = (A, B, nB = labT(B, V('ln'))) => mixL(labT(mixL(A, B), V('ls')), labT(mixL(A, nB), V('lu')));
  const mulLabK2 = (A, kAl) => labT(mixL(lab(A, 'l', 'a', 'b', 'none'), kAl), V('lm'));

  const fnY0 = compileHelperFunction({
    fnName: PN('y0'),
    args: [`${PN('x')} <color>: transparent`],
    result: colT(mix(V('x'), colT(colT(mix(colT(col(V('x'), 'r', 'g', 'b', '.5'), V('yn')), V('ny')), V('mi')), V('s2'))), V('x2')),
    returnType: '<color>',
  });
  const fnYk = compileHelperFunction({
    fnName: PN('yk'),
    args: [`${PN('x')} <color>: transparent`, PN('ka'), PN('sa')],
    result: colT(mix(V('x'), colT(divS(colT(mix(evalYNSingle(V('x'), V('ka')), V('ny')), V('mi')), V('sa')), V('s2'))), V('x2')),
    returnType: '<color>',
  });
  const fnYc = compileHelperFunction({
    fnName: PN('yc'),
    args: [`${PN('x')} <color>: transparent`, PN('ka'), PN('sa'), PN('st')],
    result: colT(colT(mix(V('x'), colT(divS(colT(mix(evalYNSingle(V('x'), V('ka')), V('ny')), V('mi')), V('sa')), V('st'))), V('x2')), V('cl')),
    returnType: '<color>',
  });
  const fnSt = compileHelperFunction({
    fnName: PN('st'),
    args: [`${PN('a')} <color>: transparent`, `${PN('g')} <color>: transparent`, `${PN('ng')} <color>: transparent`, PN('om')],
    steps: [
      { name: PN('nm'), expr: lab(mulLabHalf(V('a'), V('g'), V('ng')), '50', 'calc(2*((l - 50) + a + b))', '0') },
      { name: PN('dn'), expr: mixL(lab(mulLabHalf(labT(V('a'), V('ls')), V('q1c'), V('n1')), '50', '0', 'calc(4*((l - 50) + a + b))'), mulLabK2(lab(V('a'), '50', '0', 'calc(2*a*b)'), V('wa'))) },
    ],
    result: lab(mixL(V('nm'), V('dn')), '50', '0', '0', `clamp(.05,.5 + ${V('om')}*clamp(-.45,.22*a/max(.000121,b + .000121),.45),.95)`),
    returnType: '<color>',
  });

  const fnFin3 = compileHelperFunction({
    fnName: PN('fn3'),
    args: [`${PN('cm')} <color>: transparent`, `${PN('k')} <color>: transparent`],
    steps: [{ name: PN('ka'), expr: kToAl(V('k')) }],
    result: `if(style(${PN('md')}: cmyk): ${V('cm')}; else: ${colT(colT(evalYNSingle(colT(V('cm'), V('ef')), V('ka')), V('p2')), V('pa'))})`,
    returnType: '<color>',
  });
  const fnFin = compileHelperFunction({
    fnName: PN('fn1'),
    args: [`${PN('cn')} <color>: transparent`, `${PN('k')} <color>: transparent`],
    steps: [
      { name: PN('kn'), expr: colT(V('k'), V('tv')) },
      { name: PN('tr'), expr: `color(from ${V('kn')} srgb-linear none none none/clamp(0,(${V('tc')} - r)/4,1))` },
    ],
    result: `${PN('fn3')}(${col(mix(`color(from ${V('cn')} srgb-linear r g b/none)`, V('tr')), 'calc(r*min(1,4*alpha/max(1e-6,r + g + b)))', 'calc(g*min(1,4*alpha/max(1e-6,r + g + b)))', 'calc(b*min(1,4*alpha/max(1e-6,r + g + b)))')},${V('k')})`,
    returnType: '<color>',
  });

  const fnB2b = compileHelperFunction({
    fnName: PN('b2b'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, `${PN('g2')} <color>: transparent`],
    steps: [
      { name: PN('ng2'), expr: labT(V('g2'), V('ln')) },
      { name: PN('s0'), expr: col(`${PN('st')}(${V('d1c')},${V('g2')},${V('ng2')},.78)`, 'calc(4*(alpha - .5))', '0', '0') },
      { name: PN('s1'), expr: col(`${PN('st')}(${V('d1m')},${V('g2')},${V('ng2')},.78)`, '0', 'calc(4*(alpha - .5))', '0') },
      { name: PN('s2'), expr: col(`${PN('st')}(${V('d1y')},${V('g2')},${V('ng2')},.78)`, '0', '0', 'calc(2*(alpha - .5))') },
    ],
    result: `${PN('fn1')}(${colT(col(mix(V('x'), mix(mix(V('s0'), V('s1')), V('s2'))), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)'), V('tv'))},${V('k')})`,
    returnType: '<color>',
  });
  const fnB2m = compileHelperFunction({
    fnName: PN('b2m'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, `${PN('d2')} <color>: transparent`],
    result: `${PN('b2b')}(${V('x')},${V('k')},${mixL(labT(mulLabHalf(V('d2'), V('q1c'), V('n1')), V('l4')), mulLabK2(lab(V('d2'), '50', 'b', 'a'), V('wa')))})`,
    returnType: '<color>',
  });
  const fnB2a = compileHelperFunction({
    fnName: PN('b2a'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`],
    steps: [
      { name: PN('ka'), expr: kToAl(V('k')) },
    ],
    result: `${PN('b2m')}(${V('x')},${V('k')},${labT(mixL(evalLab(V('x'), V('ka')), V('nl')), V('l1'))})`,
    returnType: '<color>',
  });

  const fnB1c = compileHelperFunction({
    fnName: PN('b1c'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, `${PN('g0')} <color>: transparent`, `${PN('d1c')} <color>: transparent`, `${PN('d1m')} <color>: transparent`, `${PN('d1y')} <color>: transparent`],
    steps: [
      { name: PN('ng0'), expr: labT(V('g0'), V('ln')) },
      { name: PN('ak'), expr: labT(mixL(evalLab(V('x'), `color(from ${V('k')} srgb-linear none none none/calc(.39 + .5*r))`), V('n0')), V('l1')) },
      { name: PN('sk'), expr: col(`${PN('st')}(${V('ak')},${V('g0')},${V('ng0')},1)`, 'calc(alpha - .5)', '0', '0') },
      { name: PN('s0'), expr: col(`${PN('st')}(${V('d1c')},${V('g0')},${V('ng0')},.78)`, 'calc(4*(alpha - .5))', '0', '0') },
      { name: PN('s1'), expr: col(`${PN('st')}(${V('d1m')},${V('g0')},${V('ng0')},.78)`, '0', 'calc(4*(alpha - .5))', '0') },
      { name: PN('s2'), expr: col(`${PN('st')}(${V('d1y')},${V('g0')},${V('ng0')},.78)`, '0', '0', 'calc(2*(alpha - .5))') },
    ],
    result: `${PN('b2a')}(${col(mix(V('x'), mix(mix(V('s0'), V('s1')), V('s2'))), 'clamp(0,2*r,1)', 'clamp(0,2*g,1)', 'clamp(0,2*b,1)')},${col(mix(V('k'), V('sk')), 'clamp(0,2*r,1)', '0', '0')})`,
    returnType: '<color>',
  });
  const fnB1b = compileHelperFunction({
    fnName: PN('b1b'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, `${PN('l0')} <color>: transparent`, PN('ka')],
    steps: [
      { name: PN('n0'), expr: labT(V('l0'), V('ln')) },
      { name: PN('d0'), expr: labT(mixL(V('l0'), V('nl')), V('l1')) },
    ],
    result: `${PN('b1c')}(${V('x')},${V('k')},${mixL(labT(mulLabHalf(V('d0'), V('q1c'), V('n1')), V('l4')), mulLabK2(lab(V('d0'), '50', 'b', 'a'), V('wa')))},${labT(mixL(evalLab(col(V('x'), 'calc(r - .22)', 'g', 'b'), V('ka')), V('n0')), V('l1'))},${labT(mixL(evalLab(col(V('x'), 'r', 'calc(g - .22)', 'b'), V('ka')), V('n0')), V('l1'))},${labT(mixL(evalLab(col(V('x'), 'r', 'g', 'calc(b - .22)'), V('ka')), V('n0')), V('l1'))})`,
    returnType: '<color>',
  });
  const fnB1a = compileHelperFunction({
    fnName: PN('b1a'),
    args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, PN('ka')],
    result: `${PN('b1b')}(${V('x')},${V('k')},${evalLab(V('x'), V('ka'))},${V('ka')})`,
    returnType: '<color>',
  });

  const fnSy2 = compileHelperFunction({ fnName: PN('sy2'), args: [`${PN('x')} <color>: transparent`, `${PN('k')} <color>: transparent`, PN('ka'), PN('sa')], result: `${PN('b1a')}(${PN('yc')}(${V('x')},${V('ka')},${V('sa')},${V('s2')}),${V('k')},${V('ka')})`, returnType: '<color>' });
  const fnSy1 = compileHelperFunction({
    fnName: PN('sy1'),
    args: [`${PN('k')} <color>: transparent`],
    steps: [
      { name: PN('ka'), expr: kToAl(V('k')) },
      { name: PN('sa'), expr: kToSAl(V('k')) },
      { name: PN('tlp'), expr: mix(col(V('k'), 'calc(1.7*r/(1 - .85*r))', '0', '0'), col(V('B'), '0', 'calc(1.7*r/(1 - .85*r))', '0')) },
      { name: PN('tla'), expr: `color(from ${V('tlp')} srgb-linear none none none/clamp(0,.5*r/max(1e-4,g),1))` },
      { name: PN('y0'), expr: colT(colT(mix(V('xa'), col(mix(col(mix(V('xb'), colT(V('xa'), V('ng'))), 'r', 'g', 'b', 'none'), V('tla')), 'calc(4*r*alpha)', 'calc(4*g*alpha)', 'calc(4*b*alpha)')), V('x2')), V('cl')) },
    ],
    result: `${PN('sy2')}(${PN('yc')}(${V('y0')},${V('ka')},${V('sa')},${V('s1')}),${V('k')},${V('ka')},${V('sa')})`,
    returnType: '<color>',
  });

  const sB1Al = `color(from ${V('B')} srgb-linear none none none/calc(.2125*r/(1 - .85*r)))`;
  const lnDx = col(mix(V('xa'), colT(V('xb'), V('ng'))), 'calc(-1*log(max(1e-4,2*r)))', 'calc(-1*log(max(1e-4,2*g)))', 'calc(-1*log(max(1e-4,2*b)))');
  const lnSMin = mix(col(V('xa'), 'log(max(1e-8,r - 1))', 'log(max(1e-8,g - 1))', 'log(max(1e-8,b - 1))'), V('rt'));
  const lnSMax = mix(col(V('xa'), 'log(max(1e-8,r))', 'log(max(1e-8,g))', 'log(max(1e-8,b))'), V('rt'));
  const rPack = col(mix(col(lnSMin, 'exp(2*max(r,g,b))', '0', '0'), col(lnSMax, '0', 'exp(2*min(r,g,b))', '0')), 'r', 'g', 'b', 'none');
  const ekBounds = col(mix(rPack, sB1Al), 'clamp(0,1.1765*(1 - 1/(1 + 8*r*alpha)),1)', 'clamp(0,1.1765*(1 - 1/(1 + 8*g*alpha)),1)', '0');
  const gcrEff = `clamp(0,var(--gamut-gcr,.5) + max(0,3 - ${V('tc')})*.45 + .35*r,1)`;
  const fnSk0 = compileHelperFunction({
    fnName: PN('sk0'),
    args: [`${PN('xa')} <color>: transparent`, `${PN('xb')} <color>: transparent`],
    steps: [{ name: PN('rt'), expr: lnDx }],
    result: `${PN('sy1')}(${col(ekBounds, `clamp(0,min(g,r) + (.04 + .9*${gcrEff})*max(0,g - r),1)`, '0', '0')})`,
    returnType: '<color>',
  });
  const fnSb2 = compileHelperFunction({ fnName: PN('sb2'), args: [`${PN('xa')} <color>: transparent`, `${PN('x')} <color>: transparent`, PN('ka'), PN('sa')], result: `${PN('sk0')}(${V('xa')},${PN('yk')}(${V('x')},${V('ka')},${V('sa')}))`, returnType: '<color>' });
  const fnSb1 = compileHelperFunction({
    fnName: PN('sb1'),
    args: [`${PN('xa')} <color>: transparent`],
    steps: [
      { name: PN('ka'), expr: kToAl(V('B')) },
      { name: PN('sa'), expr: kToSAl(V('B')) },
      { name: PN('kb'), expr: colT(V('B'), V('br')) },
      { name: PN('d0'), expr: colT(mix(V('y'), col(V('kb'), `calc(${kMaxDivExpr}*r - 1)`, `calc(${kMaxDivExpr}*g - 1)`, `calc(${kMaxDivExpr}*b - 1)`)), V('x2')) },
      { name: PN('b0'), expr: divS(colT(V('d0'), V('mi')), V('sa')) },
    ],
    result: `${PN('sb2')}(${V('xa')},${PN('yk')}(${V('b0')},${V('ka')},${V('sa')}),${V('ka')},${V('sa')})`,
    returnType: '<color>',
  });
  const fnSa2 = compileHelperFunction({ fnName: PN('sa2'), args: [`${PN('x')} <color>: transparent`], result: `${PN('sb1')}(${PN('y0')}(${V('x')}))`, returnType: '<color>' });

  const fnRun2 = compileHelperFunction({
    fnName: PN('rn2'),
    args: [`${PN('W1')} <color>: transparent`],
    steps: [
      { name: PN('q1c'), expr: lab(V('W1'), 'l', 'a', 'b') },
      { name: PN('n1'), expr: labT(V('W1'), V('ln')) },
      { name: PN('wa'), expr: `lab(from ${V('W1')} none none none/alpha)` },
      { name: PN('ny'), expr: colT(V('y'), V('ng')) },
      { name: PN('nl'), expr: labT(V('l'), V('ln')) },
      { name: PN('B'), expr: col(V('y'), 'clamp(.08,1 - max(r,g,b),.88)', '0', '0') },
      { name: PN('a0'), expr: col(colT(col(V('y'), 'calc(r - 1)', 'calc(g - 1)', 'calc(b - 1)'), V('mi')), 'r', 'g', 'b') },
    ],
    result: `${PN('sa2')}(${PN('y0')}(${V('a0')}))`,
    returnType: '<color>',
  });

  const sC = '(1 + .0585*l)', sH = '(1 + .0195*l)', hD = '(1 + 7*max(0,1 - .087*a + .996*b))', lC = 'max(.5,l)';
  const rtHalf = `(-.94/(${hD}*${hD})/(1 + 7112/(${lC}*${lC}*${lC})))`;
  const wt0 = lab(
    V('l'),
    'calc(.5*hypot(a + 1e-6,b))',
    'calc((a + 1e-6)/max(1e-6,hypot(a + 1e-6,b)))',
    'calc(b/max(1e-6,hypot(a + 1e-6,b)))',
    'calc(1/((1 + .015*abs(l - 50))*(1 + .015*abs(l - 50))))',
  );
  const fnRun1 = compileHelperFunction({
    fnName: PN('rn1'),
    args: [`${PN('y')} <color>: transparent`, `${PN('l')} <color>: transparent`],
    steps: [{ name: PN('wd'), expr: wt0 }],
    result: `${PN('rn2')}(${lab(
      V('wd'),
      'calc(50 + alpha)',
      `calc(a*a/(${sC}*${sC}) + b*b/(${sH}*${sH}) - 2*${rtHalf}*a*b/(${sC}*${sH}))`,
      `calc(b*b/(${sC}*${sC}) + a*a/(${sH}*${sH}) + 2*${rtHalf}*a*b/(${sC}*${sH}))`,
      `clamp(0,.5 + 2.5*(a*b*(1/(${sC}*${sC}) - 1/(${sH}*${sH})) + ${rtHalf}*(a*a - b*b)/(${sC}*${sH})),1)`,
    )})`,
    returnType: '<color>',
  });

  const coreHelper = compileHelperFunction({
    fnName: PN('core'),
    args: [`${PN('md')}: proof`],
    steps: [
      ...tplDecls,
      { name: PN('i'), expr: colT('var(--gamut-in,#808080)', V('bp')) },
    ],
    result: `${PN('rn1')}(${colT(V('i'), V('iv'))},${lab(V('i'), 'l', 'a', 'b')})`,
    returnType: '<color>',
  });

  const softProofFn = compilePartFunction({
    name: 'soft-proof',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-paper-sim none', '--gamut-press: fogra39'],
    fnResult: `${PN('core')}()`,
  }, pool);
  const cmykFromFn = compilePartFunction({
    name: 'cmyk-from',
    fallback: 'transparent',
    args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-press: fogra39'],
    fnResult: `${PN('core')}(cmyk)`,
  }, pool);

  const helpers = [fnY0, fnYk, fnYc, fnSt, fnFin3, fnFin, fnB2b, fnB2m, fnB2a, fnB1c, fnB1b, fnB1a, fnSy2, fnSy1, fnSk0, fnSb2, fnSb1, fnSa2, fnRun2, fnRun1, coreHelper].join('\n');
  return { softProofFn: `${helpers}\n${softProofFn}`, cmykFromFn };
}
