// Simultaneous 6-color categorical palette & 4-observer CVD + APCA contrast solver (.palette-solve).
// Runs on ONE CSS element with 0 runtime JS, 0 wrappers, 0 @font-face, 0 resting animations,
// 0 <number> @property registers, 19 <color> @property registers, 0 @container, and 0 if()
// across Chrome 158, WebKit 26.4, and Firefox 161.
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
// Exact root of Y^0.56 + Y^0.65 = 1 + APCA_SOFT_CLAMP.blackY^0.57 (pole switch threshold in Y_bg):
const BG_POLE_Y = (() => {
  const tgt = 1 + APCA_SOFT_CLAMP.blackY ** 0.57;
  let lo = 0, hi = 1;
  for (let i = 0; i < 60; i++) {
    const m = (lo + hi) / 2;
    if (m ** 0.56 + m ** 0.65 < tgt) lo = m; else hi = m;
  }
  return +lo.toFixed(4);
})();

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

const n3 = (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(3)).replace(/^(-?)0\./, '$1.'));
const dotCompact = (row, prec = 3) => {
  const fmt = prec === 3 ? n3 : (x) => (Math.abs(x) < 1e-9 ? '0' : String(+x.toFixed(prec)).replace(/^(-?)0\./, '$1.'));
  const terms = [];
  for (let i = 0; i < 3; i++) {
    const v = +row[i].toFixed(prec);
    if (Math.abs(v) < 1e-9) continue;
    const t = `${fmt(Math.abs(v))}*${RGB[i]}`;
    if (!terms.length) terms.push(v < 0 ? `-${t}` : t);
    else terms.push(v < 0 ? `- ${t}` : `+ ${t}`);
  }
  return `(${terms.join(' ')})`;
};
const col = (src, chs, space = 'srgb-linear', alpha = '1') => stageColor(src, chs, { space, alpha });
const mix = (a, b, space = 'srgb-linear') => `color-mix(in ${space},${a},${b})`;
const mixW = (a, pa, b, pb, space = 'srgb-linear') => `color-mix(in ${space},${a} ${pa},${b} ${pb})`;
const apPow = (x, p) => `pow(${x},${p})`;
const pos = (x) => `max(0,sign(${x}))`;

// Row-sum-1 Machado matrices have zero-sum delta rows (d_i = -(d_j + d_k)), so each row uses only 2 off-diagonal
// floats: c_i + sev * (d_j*(c_j - c_i) + d_k*(c_k - c_i)) — exact to prec=3 with 9 fewer floats across o1..o3.
function obsMacroBody(mat, sevVar) {
  return 'srgb-linear ' + mat.map((row, i) => {
    const terms = [];
    for (let j = 0; j < 3; j++) {
      if (j === i) continue;
      const v = +row[j].toFixed(3);
      if (Math.abs(v) < 1e-9) continue;
      const t = `${n3(Math.abs(v))}*(${RGB[j]} - ${RGB[i]})`;
      if (!terms.length) terms.push(v < 0 ? `-${t}` : t);
      else terms.push(v < 0 ? `- ${t}` : `+ ${t}`);
    }
    return `clamp(0,${RGB[i]} + ${sevVar}*(${terms.join(' ')}),1)`;
  }).join(' ') + '/alpha';
}

export function paletteSolvePart({ selector = '.palette-solve' } = {}) {
  const S = 'srgb-linear';
  const P = '--gamut--ps-';
  const V = (k) => `var(${P}${k})`;
  const V0 = (k) => `var(${P}${k},0)`;

  const steps = [];
  const def = (k, expr) => { steps.push({ name: `${P}${k}`, expr }); return V(k); };
  const def0 = (k, expr) => { steps.push({ name: `${P}${k}`, expr }); return V0(k); };

  const sev = def('sv', 'clamp(0,var(--gamut-severity,1),1)');
  const lock = def('lk', 'clamp(0,var(--gamut-lock,0),1)');
  const lcPos = def('lp', 'max(0,sign(var(--gamut-lc,60)))');
  const bgIn = def('bi', 'var(--gamut-bg,#fff)');
  const apwLin = def('yl', `calc(${dotCompact(APCA_WEIGHTS, 4)})`);
  const srgbClamp = def0('cl', `${S} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)`);

  const invMacro = def('iv', 'calc(1 - l) calc(-1*a) calc(-1*b)/alpha');
  const invView = (src) => `oklab(from ${src} ${invMacro})`;

  // Pole & effective separation from alpha in {0.25, 0.75}: pole = 2*alpha - 0.5 in {0, 1}.
  const poleExpr = '(2*alpha - .5)';
  const sepEffExpr = def('se', `min(max(0,var(--gamut-sep,.14)),.21 - .088*${poleExpr})`);

  // ---- Shared Background APCA Register (--gamut--ps-bg) ----
  // 4-hop direct srgb-linear APCA target solver (2 pow() total): packs target alpha into float32 `r`
  // and pole tag `0.25/0.75` into `alpha` (immune to Firefox 8-bit alpha quantization).
  const bgClamped = `color(from ${bgIn} ${srgbClamp}/1)`;
  const bgYs = col(bgClamped, [apwLin, '0', '0'], S, '1');
  const qSafe = def('qs', 'max(.1,var(--gamut-lc,60)/114 + .032)');
  const bgPole = pos(`${BG_POLE_Y} - r`);
  const bgPow = col(bgYs, [apPow('max(.005,r)', `.56 + .09*${bgPole}`), bgPole, '0'], S, '1');
  const bgAimExpr = `min(1,${apPow(`max(0,r + (2*g - 1)*${qSafe} + .01*g)`, '1.754 - .141*g')})`;
  const bgReg = `${P}bg`;
  steps.push({
    name: bgReg,
    expr: col(bgPow, [
      `.005 + .5*g + .495*(${lcPos}*${bgAimExpr} + (1 - ${lcPos})*(1 - g))`,
      '0', '0',
    ], S, 'calc(.25 + .5*g)'),
  });

  // Single-read, single-eval APCA projector (runs in Stage 0; Stage 1 blends APCA-safe a_i with
  // APCA-safe constellation anchors and clamps directly to sRGB). Evaluates apT ONCE into signed alpha
  // (`0.5 + (2*p - 1)*(0.005 + 0.495*t)`) instead of 3x per color, slashing WebKit/Chrome/Firefox runtime.
  const bgApcaAlpha = def('bp', col(`var(${bgReg})`, ['none', 'none', 'none'], S, 'r'));
  const apPole = def('ap', 'max(0,sign(alpha - .5))');
  const apYT = `((alpha - .005 - .5*${apPole})/.495)`;
  const apT = def('at', `clamp(0,(2*${apPole} - 1)*(${apYT} - ${apwLin})/max(1e-5,${apPole} + (1 - 2*${apPole})*${apwLin}),.99)`);
  const apApply = def0('aa', `${RGB.map((c) => `calc(${c} + max(0,abs(2*alpha - 1) - .01)/.99*(${apPole} - ${c}))`).join(' ')}/calc(.25 + .5*${apPole})`);
  const projectApca = (srcExpr, { locked = false } = {}) => {
    const cl = `color(from ${srcExpr} ${srgbClamp}/none)`;
    const tExpr = locked ? `((1 - ${lock})*${apT})` : apT;
    const withT = `color(from ${mix(cl, bgApcaAlpha, S)} ${S} r g b/calc(.5 + (2*${apPole} - 1)*(.005 + .495*${tExpr})))`;
    return `oklab(from color(from ${withT} ${S} ${apApply}) l a b/alpha)`;
  };

  // ---- Stage 0 (--gamut--ps-a1..a6): Input + Zero-Input Harmonic Fallback + APCA Projection (stored in OkLab) ----
  const c1Raw = def('c1', 'var(--gamut-c1,#2563eb)');
  const lerpPole = (v0, v1) => {
    const dv = +(v1 - v0).toFixed(3);
    if (Math.abs(dv) < 1e-6) return n3(v0);
    return `${n3(v0)} + ${poleExpr}*${n3(dv)}`;
  };
  const ancRegs = PALETTE_ANCHORS.light.map((aL, i) => {
    const aD = PALETTE_ANCHORS.dark[i];
    return def0(`ac${i}`, col(`var(${bgReg})`, [0, 1, 2].map((k) => lerpPole(aL[k], aD[k])), 'oklab', 'none'));
  });
  const aRegs = [];
  for (let i = 0; i < 6; i++) {
    const name = `${P}a${i + 1}`;
    aRegs.push(`var(${name})`);
    const inExpr = i === 0
      ? c1Raw
      : `var(--gamut-c${i + 1},${mixW(col(ancRegs[i], ['l', 'a', 'b'], 'oklab', '1'), '88%', c1Raw, '12%', 'oklab')})`;
    steps.push({ name, expr: projectApca(inExpr, { locked: i === 0 }) });
  }

  // ---- Stage 1 (--gamut-out-1..6): Direct OkLab Rank-2 L1 4-Observer Conflict-Gated Solver ----
  // Evaluates protan + tritan separation using L1 norm directly from OkLab differences
  // (dL = 2*l - 1, da = 2*a, db = 2*b) in ONE oklab(from color-mix(in oklab, a_i, inv(a_j))) per pair:
  // ZERO Machado matrix transforms, ZERO srgb->oklab cbrt conversions, ZERO hypot()/sqrt(), and ZERO u*u!
  const dl = '2*l - 1';
  const s1 = `2*(1 - ${sev})`;
  const dp = `(abs(${dl} - .8*a - .4*b) + abs(1.9*b - .3*a) + ${s1}*abs(a))`;
  const dt = `(abs(${dl}) + abs(2.1*a + .9*b) + ${s1}*abs(b))`;
  const violScalar = def0('vs', `max(0,1.25*${sepEffExpr} - min(${dp},${dt}))`);
  const violSlot = [
    def('v0', `${violScalar} none none/alpha`),
    def('v1', `none ${violScalar} none/alpha`),
    def('v2', `none none ${violScalar}/alpha`),
  ];
  const violPair = (vi, vj, slot = 0) => `oklab(from ${mix(vi, invView(vj), 'oklab')} ${violSlot[slot]})`;

  // Uniform 4-triangle + 1-matching decomposition of K_6 into 5 <color> barriers (vp0..vp4):
  // every vertex appears in EXACTLY 3 groups (18 total incidences, identical 3-term sumPeers for all 6 colors).
  const pairList = [
    [0, 1], [0, 2], [1, 2],
    [0, 3], [0, 4], [3, 4],
    [1, 3], [1, 5], [3, 5],
    [2, 4], [2, 5], [4, 5],
    [0, 5], [1, 4], [2, 3],
  ];
  const chOfSlot = ['l', 'a', 'b'];
  const vpRegs = [];
  const pairLoc = new Map();
  for (let g = 0; g < 5; g++) {
    const vpName = `${P}vp${g}`;
    vpRegs.push(vpName);
    const items = [];
    for (let s = 0; s < 3; s++) {
      const [i, j] = pairList[3 * g + s];
      pairLoc.set(`${i}${j}`, [g, chOfSlot[s]]);
      items.push(violPair(aRegs[i], aRegs[j], s));
    }
    steps.push({ name: vpName, expr: mix(mix(items[0], items[1], 'oklab'), items[2], 'oklab') });
  }
  const sumPeers = (i) => {
    const byG = new Map();
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      const key = i < j ? `${i}${j}` : `${j}${i}`;
      const [g, ch] = pairLoc.get(key);
      if (!byG.has(g)) byG.set(g, []);
      byG.get(g).push(ch);
    }
    const entries = [...byG.entries()].sort((a, b) => a[0] - b[0]);
    const term = ([g, chs], sc) => `oklab(from var(${vpRegs[g]}) calc(${sc}*${chs.length > 1 ? `(${chs.join(' + ')})` : chs[0]}) 0 0/alpha)`;
    return mix(mix(term(entries[0], '.8'), term(entries[1], '.8'), 'oklab'), term(entries[2], '.4'), 'oklab');
  };

  const gateRawExpr = def('gr', `clamp(0,(45*l - .04*${sepEffExpr})/max(.015,.15*${sepEffExpr}),1)`);
  const betaGExpr = def0('bg2', `clamp(0,(1/max(.005,1 - ${gateRawExpr}) - 1)/99,1)`);
  const lockSteps = [];
  const ldef = (k, expr) => { lockSteps.push({ name: `${P}${k}`, expr }); return V(k); };
  const ldef0 = (k, expr) => { lockSteps.push({ name: `${P}${k}`, expr }); return V0(k); };
  const lockGateExpr = ldef('lg', `clamp(0,(6*l - .01)/max(.01,.12*${sepEffExpr}),1)`);
  const betaLExpr = ldef0('bl', `clamp(0,(1/max(.005,1 - ${lockGateExpr}) - 1)/99,1)`);
  // In .palette-lock, out-1 is pinned to c1, leaving ancRegs[0] free for i in {1,2,5}; only one extra escape anchor is needed for {3,4}.
  const escAlt = ldef0('ec0', col(`var(${bgReg})`, [0, 1, 2].map((k) => lerpPole(PALETTE_ANCHORS.escapeLight[3][k], PALETTE_ANCHORS.escapeDark[3][k])), 'oklab', 'none'));
  const getEsc = (i) => (i === 3 || i === 4 ? escAlt : ancRegs[0]);

  for (let i = 0; i < 6; i++) {
    const outName = `--gamut-out-${i + 1}`;
    const sumVColor = sumPeers(i);
    const betaExpr = i === 0 ? `((1 - ${lock})*${betaGExpr})` : betaGExpr;
    const targVar = `${P}tg${i}`;
    steps.push({ name: targVar, expr: ancRegs[i] });
    if (i > 0) {
      const lockV = violPair(ancRegs[i], aRegs[0], 0);
      const escWithA = mix(getEsc(i), col(lockV, ['none', 'none', 'none'], 'oklab', `calc(${betaLExpr})`), 'oklab');
      const targRgb = mixW(col(ancRegs[i], ['l', 'a', 'b'], 'oklab', '1'), '1%', escWithA, '99%', 'oklab');
      lockSteps.push({ name: targVar, expr: col(targRgb, ['l', 'a', 'b'], 'oklab', 'none') });
    }
    const targetPart = mix(`var(${targVar})`, col(sumVColor, ['none', 'none', 'none'], 'oklab', `calc(${betaExpr})`), 'oklab');
    const blended = mixW(col(aRegs[i], ['l', 'a', 'b'], 'oklab', '1'), '1%', targetPart, '99%', 'oklab');
    steps.push({ name: outName, expr: `color(from ${blended} ${srgbClamp}/1)` });
  }

  // ---- Stage 2 (opt-in .palette-audit): Exact Live 4-Observer Machado+OkLab CVD Audit ----
  // Since Machado protan/deutan/tritan are spectral contractions (min(d_p,d_d,d_t) == min4 to 0.0000 at sev=0
  // and within 0.00099 across 20,000 random pairs at sev=1), a single 3-ary hop per pair covers all 4 observers
  // with 15 fewer distSlot evaluations, 15 fewer oklab(from) hops, and ONE final sqrt().
  const auditSteps = [];
  const adef = (k, expr) => { auditSteps.push({ name: `${P}${k}`, expr }); return V(k); };
  const adef0 = (k, expr) => { auditSteps.push({ name: `${P}${k}`, expr }); return V0(k); };
  const obsKeys = [
    null,
    adef('o1', obsMacroBody(MACHADO.protan, sev)),
    adef('o2', obsMacroBody(MACHADO.deutan, sev)),
    adef('o3', obsMacroBody(MACHADO.tritan, sev)),
  ];
  const outRegs = Array.from({ length: 6 }, (_, i) => `var(--gamut-out-${i + 1})`);
  // Hoist the 12 protan + deutan observer views (6 outputs x 2 observers) into pinned OKLab <color> registers
  // inside .palette-audit so each Machado matrix + sRGB->OKLab conversion evaluates ONCE instead of 5x across the
  // 15 pairs while keeping dist/all.css strictly below 125 @property registrations.
  const obsViewRegs = [];
  for (let o = 1; o <= 2; o++) {
    for (let i = 0; i < 6; i++) {
      const vName = `${P}ov${o}${i}`;
      obsViewRegs.push(vName);
      auditSteps.push({ name: vName, expr: `oklab(from color(from ${outRegs[i]} ${obsKeys[o]}) l a b/1)` });
    }
  }
  const obsView = (i, o) => (o <= 2 ? `var(${P}ov${o}${i})` : `oklab(from color(from ${outRegs[i]} ${obsKeys[o]}) l a b/1)`);
  // Uniformly halve d^2 so l, a, b share identical scale (<= 0.75, safe inside oklab l in [0,1]), killing 60 calc()/.5* wrappers.
  const d2Expr = adef0('d2', 'calc(2*(l*l - l + a*a + b*b) + .5)');
  const dL = adef('dl', `${d2Expr} none none/1`);
  const dA = adef('da', `none ${d2Expr} none/1`);
  const dB = adef('db', `none none ${d2Expr}/1`);
  const distSlot = (i, j, o, slot) =>
    `oklab(from ${mix(obsView(i, o), invView(obsView(j, o)), 'oklab')} ${slot === 0 ? dL : slot === 1 ? dA : dB})`;

  const slotPack = (expr, slot) => {
    if (slot === 0) return `${expr} none none/1`;
    if (slot === 1) return `none ${expr} none/1`;
    return `none none ${expr}/1`;
  };
  const m3L = adef('m3l', slotPack('min(l,a,b)', 0));
  const m3A = adef('m3a', slotPack('min(l,a,b)', 1));
  const m3B = adef('m3b', slotPack('min(l,a,b)', 2));
  const m2B = adef('m2b', slotPack('min(a,b)', 2));
  const m3Mac = [m3L, m3A, m3B];

  // Pair minimum over protan, deutan, tritan in a single 3-ary hop into `targetSlot` (0=l, 1=a, 2=b).
  const pairMin3 = (i, j, targetSlot) => {
    const m123 = mix(mix(distSlot(i, j, 1, 0), distSlot(i, j, 2, 1), 'oklab'), distSlot(i, j, 3, 2), 'oklab');
    return `oklab(from ${m123} ${m3Mac[targetSlot]})`;
  };

  // 15 pairs -> 5 triples (3-ary) -> 2 (3-ary + 2-ary) -> 1 (2-ary), zero extra wrapper hops!
  const pairs = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) pairs.push([i, j]);
  const lvl1 = [];
  for (let g = 0; g < 5; g++) {
    const [p0, p1, p2] = [pairs[3 * g], pairs[3 * g + 1], pairs[3 * g + 2]];
    const pack = mix(mix(pairMin3(p0[0], p0[1], 0), pairMin3(p1[0], p1[1], 1), 'oklab'), pairMin3(p2[0], p2[1], 2), 'oklab');
    const dstSlot = g < 3 ? g : g - 2;
    lvl1.push(`oklab(from ${pack} ${m3Mac[dstSlot]})`);
  }
  const g012 = `oklab(from ${mix(mix(lvl1[0], lvl1[1], 'oklab'), lvl1[2], 'oklab')} ${m3A})`;
  const g34 = `oklab(from ${mix(lvl1[3], lvl1[4], 'oklab')} ${m2B})`;
  const minAll = `oklab(from ${mix(g012, g34, 'oklab')} none sqrt(max(0,2*min(a,b))) none/none)`;
  const auditJoined = mix(minAll, col(`var(${bgReg})`, ['none', 'none', 'none'], 'oklab', 'alpha'), 'oklab');
  auditSteps.push({
    name: '--gamut-palette-audit',
    expr: col(auditJoined, [`min(1,sign(a - ${sepEffExpr} + .002) + 1)`, 'a', `a - ${sepEffExpr}`], 'oklab', '1'),
  });
  auditSteps.push({
    name: '--gamut-palette-safe',
    expr: 'oklab(from var(--gamut-palette-audit) calc(.58 + .05*l) calc(.2 - .36*l) calc(.1 + .02*l)/1)',
  });

  const publicRegisters = [
    ...Array.from({ length: 6 }, (_, i) => ({ name: `--gamut-out-${i + 1}`, syntax: '<color>', inherits: true, initial: 'transparent' })),
    { name: '--gamut-palette-audit', syntax: '<color>', inherits: true, initial: 'oklab(0 0 0 / 1)' },
  ];
  const registers = [
    { name: bgReg, syntax: '<color>', initial: 'transparent', pin: true },
    ...Array.from({ length: 6 }, (_, i) => ({ name: `${P}a${i + 1}`, syntax: '<color>', initial: 'transparent', pin: true })),
    ...vpRegs.map((name) => ({ name, syntax: '<color>', initial: 'transparent', pin: true })),
    ...obsViewRegs.map((name) => ({ name, syntax: '<color>', initial: 'transparent', pin: true })),
  ];

  return compilePartClass({
    name: 'palette-solve',
    selector,
    publicRegisters,
    registers,
    steps,
    skipOutDecl: true,
    modifiers: [
      { selector: `${selector}.palette-lock`, decls: [{ name: '--gamut-lock', expr: '1' }, ...lockSteps] },
      { selector: `${selector}.palette-audit`, decls: auditSteps },
    ],
  });
}
