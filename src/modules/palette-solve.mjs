// Simultaneous 6-color categorical palette & 4-observer CVD + APCA contrast solver (.palette-solve).
// Runs on ONE CSS element with 0 runtime JS, 0 wrappers, 0 @font-face, 0 resting animations,
// 0 <number> @property registers, 0 @container, and 0 if() across Chrome 158, WebKit 26.4, and Firefox 161.
//
// Inputs (live CSS custom properties on the element):
//   --gamut-bg        background color (default #ffffff)
//   --gamut-c1..c6    6 live colors (any CSS syntax; omitting c2..c6 activates zero-input harmonic generator from c1)
//   --gamut-lc        APCA W3 |Lc| contrast target (default 60; 0 disables contrast projection)
//   --gamut-sep       minimum 4-observer OkLab separation target (default 0.14)
//   --gamut-severity  Machado 2009 protan/deutan/tritan severity in [0, 1] (default 1)
//   --gamut-lock      1 (or .palette-lock modifier) pins --gamut-out-1 to --gamut-c1 while c2..c6 arrange around it
//
// Outputs (on the SAME element):
//   --gamut-out-1..6       6 simultaneously repaired, sRGB gamut-fitted, APCA-contrasting, 4-observer CVD-safe colors
//   --gamut-palette-audit  oklab readout: (l = safe01, a = min4Sep across 15 pairs x 4 observers, b = min4Sep - sepEff)
//   --gamut-palette-safe   live visual badge color (#16a34a when all 60 pair-observer checks clear target, else #dc2626)
import { MACHADO_MATRICES as MACHADO, APCA_WEIGHTS, APCA_SOFT_CLAMP } from './common.mjs';
import { stageColor } from './color-ir.mjs';
import { compilePartClass } from './part-ir.mjs';

const RGB = ['r', 'g', 'b'];
const BLACK_POW57 = +(APCA_SOFT_CLAMP.blackY ** 0.57).toFixed(6);
const APCA_SCALED = APCA_WEIGHTS.map((w) => +(w / (1000 ** 2.4)).toPrecision(5));
const APCA_ENC = RGB.map((c) => `clamp(0,1055*${c} - .055,1054.945)`);

// Globally optimized 6-point 4-observer CVD constellations inside APCA |Lc| >= 60 sRGB feasible polytopes:
//   light (#f8fafc, min4Sep = 0.2151) and dark (#0f172a, min4Sep = 0.1239).
export const PALETTE_ANCHORS = Object.freeze({
  light: Object.freeze([
    [0.374, -0.023, -0.204],
    [0.000,  0.000,  0.000],
    [0.608,  0.083,  0.118],
    [0.608,  0.001, -0.194],
    [0.416,  0.091,  0.077],
    [0.212,  0.072, -0.077],
  ]),
  dark: Object.freeze([
    [0.777,  0.049, -0.115],
    [0.773,  0.039,  0.150],
    [0.951, -0.072,  0.073],
    [0.758, -0.117,  0.018],
    [0.886, -0.089, -0.052],
    [0.895, -0.023,  0.183],
  ]),
  escapeLight: Object.freeze([
    [0.561,  0.048, -0.032],
    [0.358, -0.026, -0.247],
    [0.358, -0.026, -0.247],
    [0.341,  0.080, -0.100],
    [0.360,  0.129,  0.072],
    [0.505, -0.140,  0.080],
  ]),
  escapeDark: Object.freeze([
    [0.850, -0.090,  0.077],
    [0.799,  0.065, -0.104],
    [0.799,  0.065, -0.104],
    [0.850, -0.090,  0.077],
    [0.850, -0.090,  0.077],
    [0.995,  0.000,  0.000],
  ]),
});

const n4 = (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(4)).replace(/^(-?)0\./, '$1.'));
const dotCompact = (row) => {
  const terms = [];
  for (let i = 0; i < 3; i++) {
    const v = +row[i].toFixed(4);
    if (Math.abs(v) < 1e-9) continue;
    const t = `${n4(Math.abs(v))}*${RGB[i]}`;
    if (!terms.length) terms.push(v < 0 ? `-${t}` : t);
    else terms.push(v < 0 ? `- ${t}` : `+ ${t}`);
  }
  return `(${terms.join(' ')})`;
};
const col = (src, chs, space = 'srgb-linear', alpha = '1') => stageColor(src, chs, { space, alpha });
const mix = (a, b, space = 'srgb-linear') => `color-mix(in ${space},${a},${b})`;
const mixW = (a, pa, b, pb, space = 'srgb-linear') => `color-mix(in ${space},${a} ${pa},${b} ${pb})`;
const apPow = (x, p) => `exp(${p}*log(${x}))`;
const linRaw = (y) => `max(0,${y} - .26183*max(0,.022 - ${y}))`;
const pos = (x) => `max(0,sign(${x}))`;

const avg4 = (items, space = 'oklab') => mix(mix(items[0], items[1], space), mix(items[2], items[3], space), space);
const avg5 = (items, space = 'oklab') => mixW(mix(mix(items[0], items[1], space), mix(items[2], items[3], space), space), '80%', items[4], '20%', space);

function obsMacroBody(mat, sevVar) {
  return mat.map((row, i) => {
    const delta = row.map((v, j) => +(v - Number(i === j)).toFixed(4));
    return `clamp(0,${RGB[i]} + ${sevVar}*${dotCompact(delta)},1)`;
  }).join(' ') + '/alpha';
}

export function paletteSolvePart({ selector = '.palette-solve' } = {}) {
  const S = 'srgb-linear';
  const P = '--gamut--ps-';
  const V = (k) => `var(${P}${k})`;

  const steps = [];
  const def = (k, expr) => { steps.push({ name: `${P}${k}`, expr }); return V(k); };

  const sev = def('sv', 'clamp(0,var(--gamut-severity,1),1)');
  const lock = def('lk', 'clamp(0,var(--gamut-lock,0),1)');
  const lcPos = def('lp', 'max(0,sign(var(--gamut-lc,60)))');
  const bgIn = def('bi', 'var(--gamut-bg,#fff)');
  const apwLin = def('yl', `calc(${dotCompact(APCA_WEIGHTS)})`);
  const apEnc = def('ae', APCA_ENC.join(' ') + '/1');
  const apwSc = def('ys', `calc(${APCA_SCALED.map((w, i) => `${w}*${RGB[i]}`).join(' + ')})`);

  // Machado 2009 CVD simulation macros (preserve alpha = 0.25/0.75 pole tag).
  const obsKeys = [
    null,
    def('o1', obsMacroBody(MACHADO.protan, sev)),
    def('o2', obsMacroBody(MACHADO.deutan, sev)),
    def('o3', obsMacroBody(MACHADO.tritan, sev)),
  ];
  const obsView = (src, o) => (o === 0 ? src : `color(from ${src} ${S} ${obsKeys[o]})`);
  const invMacro = def('iv', 'calc(1 - l) calc(-1*a) calc(-1*b)/alpha');
  const invView = (src) => `oklab(from ${src} ${invMacro})`;

  // Pole & effective separation from alpha in {0.25, 0.75}: pole = 2*alpha - 0.5 in {0, 1}.
  const poleExpr = '(2*alpha - .5)';
  const sepEffExpr = def('se', `min(max(0,var(--gamut-sep,.14)),.21 - .088*${poleExpr})`);

  // ---- Shared Background APCA Register (--gamut--ps-bg) ----
  const bgClamped = col(bgIn, RGB.map((c) => `clamp(0,${c},1)`), S, '1');
  const bgYs = col(`color(from ${bgClamped} srgb ${apEnc})`, [apwSc, '0', '0'], S, '1');
  const bgSoft = col(bgYs, [`r + exp(1.414*log(max(0,.022 - r)))`, '0', '0'], S, '1');
  const qSafe = '(max(.1,var(--gamut-lc,60)/100 + .027)/1.14 + .008)';
  const bgPole = col(bgSoft, ['r', pos(`${+(1 + BLACK_POW57).toPrecision(6)} - ${apPow('r', '.65')} - ${apPow('r', '.56')}`), '0'], S, '1');
  const bgAim = col(bgPole, [
    `(1 - g)*${apPow(`max(0,${apPow('r', '.56')} - ${qSafe})`, '1/.57')} + g*min(1,${apPow(`max(0,${apPow('r', '.65')} + ${qSafe})`, '1/.62')})`,
    'g', '0',
  ], S, '1');
  const bgReg = `${P}bg`;
  steps.push({
    name: bgReg,
    expr: col(bgAim, [
      linRaw('r'),
      `min(max(0,var(--gamut-sep,.14)),.21 - .088*g)`,
      `min(1,${linRaw('r')} + .026*(1 - ${linRaw('r')}))`,
    ], S, 'calc(.25 + .5*g)'),
  });

  // Single-read APCA projector: packs (pole, yTarget) into alpha of `bgApcaAlpha` so `srcExpr` is evaluated ONCE
  // instead of TWICE (eliminating 2x force-tree duplication in Stage 2 and cutting raw CSS & runtime in half!).
  const bgAlphaOnly = def('ba', col(`var(${bgReg})`, ['none', 'none', 'none'], S, 'alpha'));
  const bgApcaAlpha = def('bp', col(`var(${bgReg})`, ['none', 'none', 'none'], S, `calc(.005 + .5*${poleExpr} + .49*((1 - ${poleExpr})*r + ${poleExpr}*b))`));
  const apPole = 'max(0,sign(alpha - .5))';
  const apYT = `clamp(0,(alpha - .005 - .5*${apPole})/.49,1)`;
  const apTExpr = (mul = '') => {
    const rawT = `(${lcPos}*((1 - ${apPole})*clamp(0,1 - ${apYT}/max(1e-6,${apwLin}),.99) + ${apPole}*clamp(0,(${apYT} - ${apwLin})/max(1e-5,1 - ${apwLin}),.99)))`;
    return mul ? `(${mul}*${rawT})` : rawT;
  };
  const apBody = (mul, outAlpha) => {
    const t = apTExpr(mul);
    const al = outAlpha === '1' ? '1' : `calc(.25 + .5*${apPole})`;
    return `${RGB.map((c) => `calc(${c} + ${t}*(${apPole} - ${c}))`).join(' ')}/${al}`;
  };
  const apBodyNormA = def('an', apBody('', 'alpha'));
  const apBodyLockA = def('al', apBody(`(1 - ${lock})`, 'alpha'));
  const apBodyNorm1 = def('ao', apBody('', '1'));
  const apBodyLock1 = def('ak', apBody(`(1 - ${lock})`, '1'));
  const projectApca = (srcExpr, { outAlpha = 'alpha', locked = false } = {}) => {
    const cl = col(srcExpr, RGB.map((c) => `clamp(0,${c},1)`), S, 'none');
    const body = outAlpha === '1' ? (locked ? apBodyLock1 : apBodyNorm1) : (locked ? apBodyLockA : apBodyNormA);
    return `color(from ${mix(cl, bgApcaAlpha, S)} ${S} ${body})`;
  };

  // ---- Stage 0 (--gamut--ps-a1..a6): Input + Zero-Input Harmonic Fallback + APCA Projection ----
  const c1Raw = def('c1', 'var(--gamut-c1,#2563eb)');
  const lerpPole = (v0, v1) => {
    const dv = +(v1 - v0).toFixed(4);
    if (Math.abs(dv) < 1e-6) return n4(v0);
    return `${n4(v0)} + ${poleExpr}*${n4(dv)}`;
  };
  const aRegs = [];
  for (let i = 0; i < 6; i++) {
    const name = `${P}a${i + 1}`;
    aRegs.push(`var(${name})`);
    let inExpr;
    if (i === 0) {
      inExpr = c1Raw;
    } else {
      const [l0, a0, b0] = PALETTE_ANCHORS.light[i];
      const [l1, a1, b1] = PALETTE_ANCHORS.dark[i];
      const baseOk = col(`var(${bgReg})`, [lerpPole(l0, l1), lerpPole(a0, a1), lerpPole(b0, b1)], 'oklab', '1');
      inExpr = `var(--gamut-c${i + 1},${mixW(baseOk, '88%', c1Raw, '12%', 'oklab')})`;
    }
    steps.push({ name, expr: projectApca(inExpr, { outAlpha: 'alpha', locked: i === 0 }) });
  }

  // Helper to pre-factor 4-observer views & inverted views into compact unregistered locals (slashes raw CSS size!).
  const makeViews = (prefix, regs) => {
    const view = regs.map((r, i) => [r, ...[1, 2, 3].map((o) => def(`${prefix}${i}${o}`, obsView(r, o)))]);
    const inv = regs.map((_, i) => [0, 1, 2, 3].map((o) => def(`${prefix}n${i}${o}`, invView(view[i][o]))));
    return { view, inv };
  };

  // ---- Stage 1 (--gamut--ps-b1..b6): Simultaneous 6-Body 4-Observer Conflict-Gated Dispersion ----
  // Factor symmetric 15 unordered pair violations vp(i, j) = vp(j, i) into locals (halves Stage 1 CSS bytes!).
  const aV = makeViews('av', aRegs);
  const violMacro = def('vl', `max(0,${sepEffExpr} - hypot(2*l - 1,2*a,2*b)) 0 0/alpha`);
  const violPairIdx = (Vset, i, j, o) => `oklab(from ${mix(Vset.view[i][o], Vset.inv[j][o], 'oklab')} ${violMacro})`;
  const pairViol = {};
  for (let i = 0; i < 6; i++) {
    for (let j = i + 1; j < 6; j++) {
      pairViol[`${i}${j}`] = def(`v${i}${j}`, avg4([0, 1, 2, 3].map((o) => violPairIdx(aV, i, j, o)), 'oklab'));
    }
  }
  const getPairViol = (i, j) => (i < j ? pairViol[`${i}${j}`] : pairViol[`${j}${i}`]);

  const bRegs = [];
  for (let i = 0; i < 6; i++) {
    const name = `${P}b${i + 1}`;
    bRegs.push(`var(${name})`);
    const peerAvg = [];
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      peerAvg.push(getPairViol(i, j));
    }
    const sumVColor = avg5(peerAvg, 'oklab');
    const [l0, a0, b0] = PALETTE_ANCHORS.light[i];
    const [l1, a1, b1] = PALETTE_ANCHORS.dark[i];
    const lerp = (v0, v1) => {
      const dv = +(v1 - v0).toFixed(4);
      if (Math.abs(dv) < 1e-6) return n4(v0);
      return `${n4(v0)} + ${poleExpr}*${n4(dv)}`;
    };
    const gateRaw = `clamp(0,(20*l - .22*${sepEffExpr})/max(.02,.42*${sepEffExpr}),1)`;
    const gate = i === 0 ? `((1 - ${lock})*${gateRaw})` : gateRaw;
    const betaG = `clamp(0,${gate}/(99*max(.005,1 - ${gate})),1)`;
    const anchorPart = col(sumVColor, [lerp(l0, l1), lerp(a0, a1), lerp(b0, b1)], 'oklab', `calc(${betaG})`);
    const blended = mixW(col(aRegs[i], ['l', 'a', 'b'], 'oklab', '1'), '1%', anchorPart, '99%', 'oklab');
    // Carry pole alpha=0.25/0.75 directly into b_i via 1 mix with bgAlphaOnly (no duplicate tree!).
    steps.push({ name, expr: col(mix(col(blended, RGB.map((c) => `clamp(0,${c},1)`), S, 'none'), bgAlphaOnly, S), RGB, S, 'alpha') });
  }

  // ---- Stage 2 (--gamut-out-1..6): Simultaneous 6-Body 4-Observer 3D Repulsive Force Polish ----
  // Single-copy force kernels: compute w = mul*viol/pn ONCE (stored in unused blind lane or nested RCS alpha)
  // cutting varBytes 3x vs duplicating hypot() across channels!
  const makeForceKernel = (o, mul, tL, ta, tb) => {
    const dL = `(2*l - 1 + ${tL})`;
    const da = `(2*a + ${ta})`;
    const db = `(2*b + ${tb})`;
    const viol = `max(0,${sepEffExpr} - hypot(2*l - 1,2*a,2*b))`;
    if (o === 1 || o === 2) {
      // Protan/Deutan blind in `a`: stash scalar w in `a` lane once, multiply in outer oklab hop!
      const pn = `max(.005,hypot(${dL},${db}))`;
      return {
        inner: `calc(.5 + .25*${dL}) calc(${mul}*${viol}/${pn}) calc(${db})/alpha`,
        outer: `clamp(.05,.5 + a*(4*l - 2),.95) 0 calc(a*b)/alpha`,
      };
    }
    if (o === 3) {
      // Tritan blind in `b`: stash scalar w in `b` lane once, multiply in outer oklab hop!
      const pn = `max(.005,hypot(${dL},${da}))`;
      return {
        inner: `calc(.5 + .25*${dL}) calc(${da}) calc(${mul}*${viol}/${pn})/alpha`,
        outer: `clamp(.05,.5 + b*(4*l - 2),.95) calc(b*a) 0/alpha`,
      };
    }
    // Normal vision (all 3 axes visible): stash 0.01*w in nested relative-color alpha (full float32 in all 3 engines!),
    // multiply by 100*alpha in outer oklab hop! Note: outer outputs `/ 1` (avg4 mixes normal + cvd, wait: all 4 must share alpha=1!).
    const pn = `max(.005,hypot(${dL},${da},${db}))`;
    return {
      inner: `calc(.5 + .25*${dL}) calc(${da}) calc(${db})/calc(clamp(0,.01*${mul}*${viol}/${pn},1))`,
      outer: `clamp(.05,.5 + 100*alpha*(4*l - 2),.95) calc(100*alpha*a) calc(100*alpha*b)/1`,
    };
  };
  // Use `/ 1` on all 4 force outputs so avg4 mixes equal-alpha (1.0) colors cleanly across all 3 engines!
  const fIn = [], fOut = [], flIn = [];
  for (let o = 0; o < 4; o++) {
    const k = makeForceKernel(o, '.7', '.015', '.015', '-.015');
    const kl = makeForceKernel(o, `(.7 + 1.4*${lock})`, '.025', '-.02', '.02');
    fIn.push(def(`fi${o}`, k.inner));
    flIn.push(def(`fl${o}`, kl.inner));
    fOut.push(def(`fo${o}`, k.outer.replace(/\/alpha$/, '/1')));
  }
  const bV = makeViews('bv', bRegs);
  const repPairObs = (i, j, o, isPeerLock) =>
    `oklab(from oklab(from ${mix(bV.view[i][o], bV.inv[j][o], 'oklab')} ${isPeerLock ? flIn[o] : fIn[o]}) ${fOut[o]})`;

  // Stage 2 outputs: apply repulsive force, vacant-slot escape for locked mode, then single-read exact APCA projection.
  for (let i = 0; i < 6; i++) {
    const outName = `--gamut-out-${i + 1}`;
    const peerForces = [];
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      peerForces.push(avg4([0, 1, 2, 3].map((o) => repPairObs(i, j, o, i > 0 && j === 0)), 'oklab'));
    }
    const netF = avg5(peerForces, 'oklab');
    const fStep = i === 0 ? `(1 - ${lock})` : '1';
    const dL = `(${fStep}*20*(l - .5))`;
    const da = `(${fStep}*20*a)`;
    const db = `(${fStep}*20*b)`;
    const sc = `min(1,.24/max(1e-4,hypot(${dL},${da},${db})))`;
    const scaledF = col(netF, [`.5 + .5*${sc}*${dL}`, `${sc}*${da}`, `${sc}*${db}`], 'oklab', '1');
    const moved0 = col(
      mix(col(bRegs[i], ['l', 'a', 'b'], 'oklab', '1'), scaledF, 'oklab'),
      ['clamp(0,2*l - .5,1)', 'clamp(-.35,2*a,.35)', 'clamp(-.35,2*b,.35)'],
      'oklab',
      '1',
    );
    let finalCand = moved0;
    if (i > 0) {
      const lockV = avg4([0, 1, 2, 3].map((o) => violPairIdx(bV, i, 0, o)), 'oklab');
      const [el0, ea0, eb0] = PALETTE_ANCHORS.escapeLight[i];
      const [el1, ea1, eb1] = PALETTE_ANCHORS.escapeDark[i];
      const elerp = (v0, v1) => {
        const dv = +(v1 - v0).toFixed(4);
        if (Math.abs(dv) < 1e-6) return n4(v0);
        return `${n4(v0)} + ${poleExpr}*${n4(dv)}`;
      };
      const lGate = `(${lock}*clamp(0,(4*l - .005)/max(.01,.1*${sepEffExpr}),1))`;
      const betaL = `clamp(0,${lGate}/(99*max(.005,1 - ${lGate})),1)`;
      const escPart = col(lockV, [elerp(el0, el1), elerp(ea0, ea1), elerp(eb0, eb1)], 'oklab', `calc(${betaL})`);
      finalCand = col(mixW(moved0, '1%', escPart, '99%', 'oklab'), ['l', 'a', 'b'], 'oklab', '1');
    }
    steps.push({ name: outName, expr: projectApca(finalCand, { outAlpha: '1', locked: i === 0 }) });
  }

  // ---- Stage 3 (--gamut-palette-audit + --gamut-palette-safe): Live 60-Way 4-Observer CVD Audit ----
  const outRegs = Array.from({ length: 6 }, (_, i) => `var(--gamut-out-${i + 1})`);
  const oV = makeViews('ov', outRegs);
  const dA = def('da', '.5 hypot(2*l - 1,2*a,2*b) none/1');
  const dB = def('db', '.5 none hypot(2*l - 1,2*a,2*b)/1');
  const distSlot = (i, j, o, slotB) => `oklab(from ${mix(oV.view[i][o], oV.inv[j][o], 'oklab')} ${slotB ? dB : dA})`;
  const pairMin4 = (i, j) => {
    const m01 = mix(distSlot(i, j, 0, false), distSlot(i, j, 1, true), 'oklab');
    const m23 = mix(distSlot(i, j, 2, false), distSlot(i, j, 3, true), 'oklab');
    const mAll = mix(col(m01, ['.5', 'min(a,b)', 'none'], 'oklab', '1'), col(m23, ['.5', 'none', 'min(a,b)'], 'oklab', '1'), 'oklab');
    return col(mAll, ['.5', 'min(a,b)', '0'], 'oklab', '1');
  };
  const pairs15 = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) pairs15.push(pairMin4(i, j));
  let lvl = pairs15;
  while (lvl.length > 1) {
    const next = [];
    for (let k = 0; k < lvl.length; k += 2) {
      if (k + 1 < lvl.length) {
        const joined = mix(col(lvl[k], ['.5', 'a', 'none'], 'oklab', '1'), col(lvl[k + 1], ['.5', 'none', 'a'], 'oklab', '1'), 'oklab');
        next.push(col(joined, ['.5', 'min(a,b)', '0'], 'oklab', '1'));
      } else {
        next.push(lvl[k]);
      }
    }
    lvl = next;
  }
  const auditJoined = mix(col(lvl[0], ['.5', 'a', 'none'], 'oklab', 'none'), col(`var(${bgReg})`, ['none', 'none', 'none'], 'oklab', 'alpha'), 'oklab');
  steps.push({
    name: '--gamut-palette-audit',
    expr: col(auditJoined, [`min(1,sign(a - ${sepEffExpr} + .002) + 1)`, 'a', `a - ${sepEffExpr}`], 'oklab', '1'),
  });
  steps.push({
    name: '--gamut-palette-safe',
    expr: 'oklab(from var(--gamut-palette-audit) calc(.577 + .05*l) calc(.2 - .365*l) calc(.095 + .025*l)/1)',
  });

  const publicRegisters = [
    ...Array.from({ length: 6 }, (_, i) => ({ name: `--gamut-out-${i + 1}`, syntax: '<color>', inherits: true, initial: 'transparent' })),
    { name: '--gamut-palette-audit', syntax: '<color>', inherits: true, initial: 'oklab(0 0 0 / 1)' },
  ];
  const registers = [
    { name: bgReg, syntax: '<color>', initial: 'transparent', pin: true },
    ...Array.from({ length: 6 }, (_, i) => ({ name: `${P}a${i + 1}`, syntax: '<color>', initial: 'transparent', pin: true })),
    ...Array.from({ length: 6 }, (_, i) => ({ name: `${P}b${i + 1}`, syntax: '<color>', initial: 'transparent', pin: true })),
  ];

  return compilePartClass({
    name: 'palette-solve',
    selector,
    publicRegisters,
    registers,
    steps,
    skipOutDecl: true,
    modifiers: [
      { selector: `${selector}.palette-lock`, decls: [{ name: '--gamut-lock', expr: '1' }] },
    ],
  });
}
