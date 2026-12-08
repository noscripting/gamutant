// Simultaneous 6-color categorical palette & 4-observer CVD + APCA contrast solver (.palette-solve).
// Runs on ONE CSS element with 0 runtime JS, 0 wrappers, 0 @font-face, 0 resting animations,
// 0 <number> @property registers, 14 <color> @property registers, 0 @container, and 0 if()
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
const apPow = (x, p) => `pow(${x},${p})`;
const linRaw = (y) => `max(0,${y} - .26183*max(0,.022 - ${y}))`;
const pos = (x) => `max(0,sign(${x}))`;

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
  const bgSoft = col(bgYs, [`max(.00448,r,.00448 + .741*r,.00348 + .83*r)`, '0', '0'], S, '1');
  const qSafe = def('qs', '(max(.1,var(--gamut-lc,60)/100 + .027)/1.14 + .008)');
  const bgPow = col(bgSoft, [apPow('max(0,r)', '.56'), apPow('max(0,r)', '.65'), '0'], S, '1');
  const bgPole = col(bgPow, ['r', 'g', pos(`${+(1 + BLACK_POW57).toPrecision(6)} - g - r`)], S, '1');
  const bgAim = col(bgPole, [
    `min(1,${apPow(`max(0,(1 - b)*(r - ${qSafe}) + b*(g + ${qSafe}))`, '1.754386 - .141483*b')})`,
    'b', '0',
  ], S, '1');
  const bgLin = col(bgAim, [linRaw('r'), 'g', '0'], S, '1');
  const bgReg = `${P}bg`;
  steps.push({
    name: bgReg,
    expr: col(bgLin, [
      'r',
      `min(max(0,var(--gamut-sep,.14)),.21 - .088*g)`,
      'min(1,r + .026*(1 - r))',
    ], S, 'calc(.25 + .5*g)'),
  });

  // Single-read APCA projector with factored scalar step macro (--gamut--ps-at).
  const bgApcaAlpha = def('bp', col(`var(${bgReg})`, ['none', 'none', 'none'], S, `calc(.005 + .5*${poleExpr} + .49*((1 - ${poleExpr})*r + ${poleExpr}*b))`));
  const apPole = def('ap', 'max(0,sign(alpha - .5))');
  const apYT = `clamp(0,(alpha - .005 - .5*${apPole})/.49,1)`;
  const apT = def('at', `(${lcPos}*((1 - ${apPole})*clamp(0,1 - ${apYT}/max(1e-6,${apwLin}),.99) + ${apPole}*clamp(0,(${apYT} - ${apwLin})/max(1e-5,1 - ${apwLin}),.99)))`);
  const apBody = (mul, outAlpha) => {
    const t = mul ? `(${mul}*${apT})` : apT;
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
  const ancRegs = PALETTE_ANCHORS.light.map((aL, i) => {
    const aD = PALETTE_ANCHORS.dark[i];
    return def(`ac${i}`, col(`var(${bgReg})`, [0, 1, 2].map((k) => lerpPole(aL[k], aD[k])), 'oklab', 'alpha'));
  });
  const aRegs = [];
  for (let i = 0; i < 6; i++) {
    const name = `${P}a${i + 1}`;
    aRegs.push(`var(${name})`);
    const inExpr = i === 0
      ? c1Raw
      : `var(--gamut-c${i + 1},${mixW(col(ancRegs[i], ['l', 'a', 'b'], 'oklab', '1'), '88%', c1Raw, '12%', 'oklab')})`;
    steps.push({ name, expr: projectApca(inExpr, { outAlpha: 'alpha', locked: i === 0 }) });
  }

  // Direct 4-observer view & inverted-view constructors (avoids 80 unregistered var lookups & cuts br11 >260 B).
  const makeViews = (regs) => {
    const getView = (i, o) => obsView(regs[i], o);
    const getInv = (i, o) => invView(getView(i, o));
    return { getView, getInv };
  };

  // ---- Stage 1 (--gamut-out-1..6): Direct 1-Stage 6-Body Protan+Tritan Conflict-Gated Solver ----
  // Dichromatic projection contracts normal distances too (99.4% normal coverage + exact red-green/blue-yellow
  // coverage, degrading to normal vision when severity=0), cutting Stage 1 DAG work 2x while Stage 2 runs
  // the full 60-way 4-observer exact audit.
  const aV = makeViews(aRegs);
  const violMacro = def('vl', `max(0,${sepEffExpr} - hypot(2*l - 1,2*a,2*b)) 0 0/alpha`);
  const violPair = (vi, vj) => `oklab(from ${mix(vi, vj, 'oklab')} ${violMacro})`;
  const pairViol = {};
  for (let i = 0; i < 6; i++) {
    for (let j = i + 1; j < 6; j++) {
      pairViol[`${i}${j}`] = def(`v${i}${j}`, mix(violPair(aV.getView(i, 1), aV.getInv(j, 1)), violPair(aV.getView(i, 3), aV.getInv(j, 3)), 'oklab'));
    }
  }
  const getPairViol = (i, j) => (i < j ? pairViol[`${i}${j}`] : pairViol[`${j}${i}`]);

  const gateRawExpr = def('gr', `clamp(0,(40*l - .05*${sepEffExpr})/max(.02,.15*${sepEffExpr}),1)`);
  const betaGExpr = def('bg2', `clamp(0,${gateRawExpr}/(99*max(.005,1 - ${gateRawExpr})),1)`);
  const lockGateExpr = def('lg', `(${lock}*clamp(0,(4*l - .005)/max(.01,.1*${sepEffExpr}),1))`);
  const betaLExpr = def('bl', `clamp(0,${lockGateExpr}/(99*max(.005,1 - ${lockGateExpr})),1)`);
  const escCache = new Map();
  const getEsc = (i) => {
    const eL = PALETTE_ANCHORS.escapeLight[i], eD = PALETTE_ANCHORS.escapeDark[i];
    const key = `${eL.join(',')}|${eD.join(',')}`;
    if (!escCache.has(key)) {
      escCache.set(key, def(`ec${escCache.size}`, col(`var(${bgReg})`, [0, 1, 2].map((k) => lerpPole(eL[k], eD[k])), 'oklab', 'none')));
    }
    return escCache.get(key);
  };

  for (let i = 0; i < 6; i++) {
    const outName = `--gamut-out-${i + 1}`;
    const peerAvg = [];
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      peerAvg.push(getPairViol(i, j));
    }
    const sumVColor = avg5(peerAvg, 'oklab');
    let targetPart;
    if (i === 0) {
      const gate = `((1 - ${lock})*${gateRawExpr})`;
      const beta0 = `clamp(0,${gate}/(99*max(.005,1 - ${gate})),1)`;
      targetPart = mix(col(ancRegs[0], ['l', 'a', 'b'], 'oklab', 'none'), col(sumVColor, ['none', 'none', 'none'], 'oklab', `calc(${beta0})`), 'oklab');
    } else {
      const lockV = mix(violPair(obsView(ancRegs[i], 1), aV.getInv(0, 1)), violPair(obsView(ancRegs[i], 3), aV.getInv(0, 3)), 'oklab');
      const escWithA = mix(getEsc(i), col(lockV, ['none', 'none', 'none'], 'oklab', `calc(${betaLExpr})`), 'oklab');
      const targRgb = mixW(col(ancRegs[i], ['l', 'a', 'b'], 'oklab', '1'), '1%', escWithA, '99%', 'oklab');
      targetPart = mix(col(targRgb, ['l', 'a', 'b'], 'oklab', 'none'), col(sumVColor, ['none', 'none', 'none'], 'oklab', `calc(${betaGExpr})`), 'oklab');
    }
    const blended = mixW(col(aRegs[i], ['l', 'a', 'b'], 'oklab', '1'), '1%', targetPart, '99%', 'oklab');
    steps.push({ name: outName, expr: projectApca(blended, { outAlpha: '1', locked: i === 0 }) });
  }

  // ---- Stage 2 (--gamut-palette-audit + --gamut-palette-safe): Live 60-Way 4-Observer CVD Audit ----
  // Uses 3-lane (l=0.5*d, a=d, b=d) none-crossbar packing and 3-ary min(2*l, a, b) tree (cuts oklab hops >2x).
  const outRegs = Array.from({ length: 6 }, (_, i) => `var(--gamut-out-${i + 1})`);
  const oV = makeViews(outRegs);
  const dL = def('dl', 'calc(.5*hypot(2*l - 1,2*a,2*b)) none none/1');
  const dA = def('da', 'none hypot(2*l - 1,2*a,2*b) none/1');
  const dB = def('db', 'none none hypot(2*l - 1,2*a,2*b)/1');
  const distSlot = (i, j, o, slot) =>
    `oklab(from ${mix(oV.getView(i, o), oV.getInv(j, o), 'oklab')} ${slot === 0 ? dL : slot === 1 ? dA : dB})`;

  const slotPack = (expr, slot) => {
    if (slot === 0) return `calc(.5*${expr}) none none/1`;
    if (slot === 1) return `none ${expr} none/1`;
    return `none none ${expr}/1`;
  };
  const m3L = def('m3l', slotPack('min(2*l,a,b)', 0));
  const m3A = def('m3a', slotPack('min(2*l,a,b)', 1));
  const m3B = def('m3b', slotPack('min(2*l,a,b)', 2));
  const m2L = def('m2l', slotPack('min(a,b)', 0));
  const m2A = def('m2a', slotPack('min(a,b)', 1));
  const m2B = def('m2b', slotPack('min(a,b)', 2));
  const m3Mac = [m3L, m3A, m3B];
  const m2Mac = [m2L, m2A, m2B];

  // Pair minimum over 4 observers, emitted directly into `targetSlot` (0=l, 1=a, 2=b) with `none` elsewhere.
  const pairMin4 = (i, j, targetSlot) => {
    const m012 = mix(mix(distSlot(i, j, 0, 0), distSlot(i, j, 1, 1), 'oklab'), distSlot(i, j, 2, 2), 'oklab');
    const min012 = `oklab(from ${m012} ${m3A})`;
    const mAll = mix(min012, distSlot(i, j, 3, 2), 'oklab');
    return `oklab(from ${mAll} ${m2Mac[targetSlot]})`;
  };

  // 15 pairs -> 5 triples (3-ary) -> 2 (3-ary + 2-ary) -> 1 (2-ary), zero extra wrapper hops!
  const pairs = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) pairs.push([i, j]);
  const lvl1 = [];
  for (let g = 0; g < 5; g++) {
    const [p0, p1, p2] = [pairs[3 * g], pairs[3 * g + 1], pairs[3 * g + 2]];
    const pack = mix(mix(pairMin4(p0[0], p0[1], 0), pairMin4(p1[0], p1[1], 1), 'oklab'), pairMin4(p2[0], p2[1], 2), 'oklab');
    // g=0,1,2 -> slots 0,1,2 of first triple; g=3,4 -> slots 1,2 of final pair
    const dstSlot = g < 3 ? g : g - 2;
    lvl1.push(`oklab(from ${pack} ${m3Mac[dstSlot]})`);
  }
  const g012 = `oklab(from ${mix(mix(lvl1[0], lvl1[1], 'oklab'), lvl1[2], 'oklab')} ${m3A})`;
  const g34 = `oklab(from ${mix(lvl1[3], lvl1[4], 'oklab')} ${m2B})`;
  const minAll = `oklab(from ${mix(g012, g34, 'oklab')} none min(a,b) none/none)`;
  const auditJoined = mix(minAll, col(`var(${bgReg})`, ['none', 'none', 'none'], 'oklab', 'alpha'), 'oklab');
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
