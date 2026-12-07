// Next-gen single-child 20-bit ZCAM + CAM16 HDR color appearance model.
// Safdar et al., Optics Express 29 (2021), eqs. 1–16, 20 and Li et al.,
// Color Research & Application 42 (2017), Appendix A.
//
// Put --gamut-in on .gamut-zcam. Select data-gamut-space (srgb, display-p3,
// rec2020, xyz-d65), data-gamut-white (d65, d50, a), data-gamut-surround
// (average, dim, dark) and data-gamut-cat (cat16, cat02). --gamut-hdr-la,
// --gamut-hdr-white-nits and --gamut-hdr-background are in cd/m^2 (defaults
// 100, 203 and 20% of white). One child (.gamut-zcam-hdr-read) exposes
// --gamut-zcam-{j,c,h,q,m,s}, --gamut-cam16-{j,c,h,q,m,s}, --gamut-hdr-{x,y,z}
// and --gamut-out (encoding and source alpha preserved). Supply
// --gamut-zcam-{j,c,h}-in to synthesize another color.
import { CAT02, D65, ILLUMINANT_A, M16, SURROUNDS, inv, mmul, mul } from '../vendor/v19-cam.mjs';
import { COLOR_MATRICES, JZAZBZ, ST2084_PQ } from './color-constants.mjs';

const ROOT = '.gamut-zcam';
const READ = '.gamut-zcam-hdr-read';
const P = '--gamut--zv-';
const pv = (k) => `var(${P}${k})`;
const lit = (x) => (typeof x === 'number' ? String(+x.toPrecision(9)) : x);
const regNum = (n, inherit = false) => `@property ${n}{syntax:"<number>";inherits:${inherit};initial-value:0}`;
const regCol = (n, iv) => `@property ${n}{syntax:"<color>";inherits:false;initial-value:${iv}}`;
const dot = (row, vec) => row.map((z, i) => `${typeof z === 'number' ? lit(z) : z} * ${vec[i]}`).join(' + ');
const choice = (attr, key, def) => (key === def
  ? `:is(:not([data-gamut-${attr}]),[data-gamut-${attr}="${key}"])`
  : `[data-gamut-${attr}="${key}"]`);

const EYE = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const P3 = [
  [608311 / 1250200, 189793 / 714400, 198249 / 1000160],
  [35783 / 156275, 247089 / 357200, 198249 / 2500400],
  [0, 32229 / 714400, 5220557 / 5000800],
];
const SPACES = {
  srgb: inv(COLOR_MATRICES['srgb-linear']),
  'display-p3': P3,
  rec2020: inv(COLOR_MATRICES['rec2020-linear']),
  'xyz-d65': EYE,
};
const WHITES = { d65: D65, d50: [3457 / 3585, 1, 2958 / 3585], a: ILLUMINANT_A };
const TARGET = [0.950429, 1, 1.0889];
const CONE = mmul([
  [0.41478972, 0.579999, 0.014648],
  [-0.20151, 1.120649, 0.0531008],
  [-0.0166008, 0.2648, 0.6684799],
], [
  [1.15, 0, -0.15],
  [0.34, 0.66, 0],
  [0, 0, 1],
]);
const CONE_INV = inv(CONE);
const OPP = [[0, 1, 0], [3.524, -4.066708, 0.542708], [0.199076, 1.096799, -1.295875]];
const OPP_INV = inv(OPP);
const EPS = 3.7035226210190005e-11;
const { c1, c2, c3, m1, m2 } = ST2084_PQ;
const RHO = JZAZBZ.pqScale * m2;
const X = ['x', 'y', 'z'];
const RGB = ['r', 'g', 'b'];

// Signed square-root 20-bit single-child channel reader: packs 3 x 20-bit integers into
// two 10-bit-per-channel <color> registers (<= 4 sig digits/channel, lossless in all 3 engines)
// and shares --gamut--bit-black and --gamut--bit0..59 with the library's bit-readback pool.
function zReader(rootSel) {
  const black = '--gamut--bit-black';
  const css = [
    regCol(black, 'color(srgb-linear 0 0 0)'),
    regCol(`${P}lo`, 'transparent'),
    regCol(`${P}hi`, 'transparent'),
  ];
  const host = [
    'container-name:gamut-zv',
    `${black}:color(srgb-linear 0 0 0)`,
  ];
  const child = [];
  const queries = [
    `@container gamut-zv style(${black}:color(from color(rec2020 .5 .5 .5) srgb-linear 0 0 0/calc(max(0,sign(g - .22))))){${READ}{${P}leg:1}}`,
  ];
  for (let c = 0; c < 3; c++) {
    const axis = pv(`k${c}`);
    host.push(`${P}e${c}:round(clamp(0,262144 + 524288 * sign(${axis}) * sqrt(abs(${axis})),1048575))`);
  }
  host.push(
    `${P}lo:color(from var(--gamut-in,black) ${pv('sp')} calc(mod(${pv('e0')},1024)) calc(mod(${pv('e1')},1024)) calc(mod(${pv('e2')},1024))/1)`,
    `${P}hi:color(from var(--gamut-in,black) ${pv('sp')} calc(round(down,${pv('e0')} / 1024)) calc(round(down,${pv('e1')} / 1024)) calc(round(down,${pv('e2')} / 1024))/1)`,
  );
  for (let c = 0; c < 3; c++) {
    for (let j = 0; j < 10; j++) {
      const q = j === 0 ? pv(`k${c}`) : `round(down,${pv(`k${c}`)} / ${2 ** j})`;
      host.push(`${P}j${c}_${j}:${pv('sp')} ${pv('k0')} ${pv('k1')} ${pv('k2')}/calc(mod(${q},2))`);
    }
    const bits = [];
    for (let b = 0; b < 20; b++) {
      const flag = `--gamut--bit${20 * c + b}`;
      const src = b < 10 ? `${P}lo` : `${P}hi`;
      bits.push(`var(${flag},0)`);
      queries.push(
        `@container gamut-zv style(${src}:color(from var(${src}) ${pv(`j${c}_${b % 10}`)})){${READ}{${flag}:${2 ** b}}}`,
      );
    }
    css.push(regNum(`${P}v${c}`));
    child.push(`${P}v${c}:calc((${bits.join(' + ')} - 262144) / 524288)`);
  }
  return {
    css: css.join('') + `${rootSel}{${host.join(';')}}`,
    child,
    queries: queries.join(''),
  };
}

export function zcamV4Part({ whites: customWhites = {}, rootSel = ROOT, varBudget = 32000 } = {}) {
  const reader = zReader(rootSel);
  const defs = [], decl = [...reader.child], selects = [];
  let count = 0;

  function set(expr, typed = false, key, inherit = false) {
    const name = key || `${P}n${(count++).toString(36)}`;
    if (typed) defs.push(regNum(name, inherit));
    decl.push(`${name}:calc(${expr})`);
    return `var(${name})`;
  }
  const shared = (name, values, selector) =>
    selects.push(`${selector}{${values.map((v, i) => `${P}${name}${i}:${lit(v)}`).join(';')}}`);
  const mvars = (name) => X.map((_, i) => X.map((_, j) => pv(`${name}${3 * i + j}`)));

  for (const [sp, M] of Object.entries(SPACES)) {
    const sel = rootSel + choice('space', sp, 'srgb');
    const ks = sp === 'xyz-d65' ? X : RGB;
    selects.push(
      `${sel}{${P}sp:${sp};${P}k0:${ks[0]};${P}k1:${ks[1]};${P}k2:${ks[2]};${P}rgb:${sp === 'xyz-d65' ? 0 : 1};${P}rec:${sp === 'rec2020' ? 1 : 0}}`,
    );
    shared('x', M.flatMap((r) => [r[0], r[2]]), sel);
  }
  for (const [key, input] of Object.entries({ ...WHITES, ...customWhites })) {
    if (!/^[a-z][a-z0-9-]*$/.test(key) || !Array.isArray(input) || input.length !== 3 ||
        !input.every((x) => Number.isFinite(x) && x > 0)) {
      throw new RangeError('Expected a named positive XYZ white');
    }
    const w = input.map((x) => x / input[1]);
    const mw = mul(M16, w);
    const sel = rootSel + choice('white', key, 'd65');
    selects.push(
      `${sel}{${P}wx:${lit(w[0])};${P}wz:${lit(w[2])};${P}w0:${lit(mw[0])};${P}w1:${lit(mw[1])};${P}w2:${lit(mw[2])}}`,
    );
  }
  for (const [cat, T] of [['cat16', M16], ['cat02', CAT02]]) {
    const sel = rootSel + choice('cat', cat, 'cat16');
    shared('a', T.flat(), sel);
    shared('b', inv(T).flat(), sel);
  }
  for (const [s, v] of Object.entries(SURROUNDS)) {
    selects.push(`${rootSel}${choice('surround', s, 'average')}{${P}fs:${v.c};${P}surF:${v.F};${P}surNc:${v.Nc}}`);
  }

  const white = [pv('wx'), '1', pv('wz')];
  const Y = set('max(1e-6,var(--gamut-hdr-white-nits,203))', true);
  const la = set('max(1e-6,var(--gamut-hdr-la,100))', true);
  const yb = set(`max(1e-6,var(--gamut-hdr-background,${Y} * .2))`, true);
  const fs = pv('fs');
  const leg = `var(${P}leg,0)`;

  // Undo signed-sqrt encoding and apply space EOTF in scalar arithmetic.
  const v = X.map((_, i) => set(`${pv(`v${i}`)} * abs(${pv(`v${i}`)})`));
  const rgb = v.map((x) => {
    const u = `abs(${x})`;
    const decSrgb = `(min(${u},.04045) / 12.92 + max(0,pow((${u} + .055) / 1.055,2.4) - .00313080728306768))`;
    const decLegacy = `(min(${u},.08124285829863) / 4.5 + max(0,pow((${u} + .09929682680944) / 1.09929682680944,2.2222222222222223) - .018053968510807))`;
    const decRec = `((1 - ${leg}) * pow(${u},2.4) + ${leg} * ${decLegacy})`;
    return set(
      `10000 * (${x} * (1 - ${pv('rgb')}) + sign(${x}) * ${pv('rgb')} * ((1 - ${pv('rec')}) * ${decSrgb} + ${pv('rec')} * ${decRec}))`,
      true,
    );
  });

  // Centered XYZ preserves exact neutral RGB cancellation.
  const centered = [set(`${rgb[0]} - ${rgb[1]}`, true), set(`${rgb[2]} - ${rgb[1]}`, true)];
  const unitWhite = SPACES.srgb.map((r) => r.reduce((a, b) => a + b));
  const diff = X.map((_, i) => set(dot([0, 1].map((j) => pv(`x${2 * i + j}`)), centered), true));
  const xyz = diff.map((d, i) => set(`${d} + ${rgb[1]} * (1 + ${pv('rgb')} * ${lit(unitWhite[i] - 1)})`, true));
  const D = set(`${pv('surF')} * (1 - exp((-42 - ${la}) / 92) / 3.6)`, true);

  // ---- ZCAM forward (Safdar et al. 2021) ----
  const T = mvars('a');
  const ratios = T.map((r) =>
    set(`10000 * ${D} * (${r[0]} * (${TARGET[0]} - ${white[0]}) + ${r[2]} * (${TARGET[2]} - ${white[2]})) / (${dot(r, white)})`, true),
  );
  const corrections = T.map((r, i) => set(`(${dot(r, xyz)}) * ${ratios[i]}`, true));
  const offset = mvars('b').map((r, i) => set(`${diff[i]} + (${dot(r, corrections)}) / 10000`, true));
  const coneRows = [CONE[1], CONE[0].map((x, i) => x - CONE[1][i]), CONE[2].map((x, i) => x - CONE[1][i])];
  const [G, dr, db] = coneRows.map((r) => {
    const sum = r.reduce((a, b) => a + b);
    const slope = r.reduce((a, b, i) => a + b * (unitWhite[i] - 1), 0);
    return set(`${Y} / 10000 * (${rgb[1]} * (${lit(sum)} + ${pv('rgb')} * ${lit(slope)}) + ${dot(r, offset)})`, true);
  });
  function encodePQ(lum, power = RHO) {
    const t = set(`pow(max(0,${lum}) / 10000,${m1})`, true);
    return set(`pow((${c1} + ${c2} * ${t}) / (1 + ${c3} * ${t}),${power})`, true);
  }
  const pg = encodePQ(G);
  function pqDelta(deltaCone) {
    const mid = set(`max(1e-12,${G} + .5 * ${deltaCone})`, true);
    const t = set(`pow(${mid} / 10000,${m1})`);
    const near = set(`max(0,sign(.01 * ${G} - abs(${deltaCone})))`, true);
    const ratio = `(${c1} + ${c2} * ${t})`, b = `(1 + ${c3} * ${t})`;
    const deriv = `${RHO * m1 * (c2 - c1 * c3)} * ${t} * pow(${ratio} / ${b},${RHO}) / (${mid} * ${b} * ${ratio})`;
    return set(`10000 * (${near} * ${deltaCone} * ${deriv} + (1 - ${near}) * (${encodePQ(`(${G} + ${deltaCone})`)} - ${pg}))`, true);
  }
  const pr = pqDelta(dr), pb = pqDelta(db);
  const za = set(`3.524 * ${pr} + .542708 * ${pb}`, true);
  const zb = set(`.199076 * ${pr} - 1.295875 * ${pb}`, true);
  const W = encodePQ(`(${Y} * (${dot(CONE[1], white)}))`);
  const Iw = set(`${W} - ${EPS}`, true);
  const Iz = set(`max(0,${pg} - ${EPS})`, true);
  const fb = set(`sqrt(${yb} / ${Y})`, true);
  const la3 = set(`pow(${la},1 / 3)`, true);
  const fl = set(`.171 * ${la3} * (1 - exp(-48 * ${la} / 9))`, true);
  const fl2 = set(`pow(${fl},.2)`, true);
  const fb1 = set(`pow(${fb},.1)`, true);
  const zn = set(`1.6 * ${fs} / pow(${fb},.12)`, true);
  const zF = set(`2700 * pow(${fs},2.2) * sqrt(${fb}) * ${fl2}`, true);
  const qw = set(`${zF} * pow(${Iw},${zn})`, true);
  const cf = set(`100 * ${fl2} / (${fb1} * pow(${Iw},.78))`, true);
  const live = set(`max(0,sign(max(${rgb})))`, true);
  const ecc = (h) => `pow(1.015 + cos((${h} + 89.038) * 1deg),.068)`;

  const zh = set(`${live} * mod(atan2(${zb},${za}) / 1deg + 360,360)`, true, '--gamut-zcam-h', true);
  const zq = set(`${live} * ${zF} * pow(${Iz},${zn})`, true, '--gamut-zcam-q', true);
  const zj = set(`100 * ${zq} / ${qw}`, true, '--gamut-zcam-j', true);
  const zm = set(`${live} * ${cf} * pow(hypot(${za},${zb}) / 10000,.74) * ${ecc(zh)}`, true, '--gamut-zcam-m', true);
  const zc = set(`100 * ${zm} / ${qw}`, true, '--gamut-zcam-c', true);
  set(`100 * ${fl2} * ${fl2} * ${fl2} * sqrt(${zm} / max(1e-25,${zq}))`, true, '--gamut-zcam-s', true);

  // ---- ZCAM inverse + painted output (preserving encoding and source alpha) ----
  const J = `var(--gamut-zcam-j-in,${zj})`;
  const C = `var(--gamut-zcam-c-in,${zc})`;
  const H = `var(--gamut-zcam-h-in,${zh})`;
  const izInv = set(`${Iw} * pow(max(0,${J} / 100),1 / ${zn}) + ${EPS}`, true);
  const radius = set(`pow(max(0,${C} * ${qw} / (100 * ${cf} * ${ecc(H)})),1 / .74)`, true);
  const polar = [izInv, set(`${radius} * cos(${H} * 1deg)`, true), set(`${radius} * sin(${H} * 1deg)`, true)];
  const light = OPP_INV.map((w) => {
    const u = set(`pow(max(0,${dot(w, polar)}),${1 / RHO})`, true);
    return set(`10000 * pow(max(0,(${u} - ${c1}) / max(1e-15,${c2} - ${c3} * ${u})),${1 / m1}) / ${Y}`, true);
  });
  const back = CONE_INV.map((r) => set(dot(r, light), true));
  const sensor = T.map((r, i) => set(`(${dot(r, back)}) / (1 + ${ratios[i]} / 10000)`, true));
  const on = set(`max(0,sign(max(${J},${C})))`, true);
  const outCoords = mvars('b').map((r, i) => set(`${on} * (${dot(r, sensor)})`, true, `--gamut-hdr-${X[i]}`, true));

  // ---- CAM16 forward (Li et al. 2017, Appendix A) ----
  const camRatio = set(`${yb} / ${Y}`, true);
  const k1 = set(`1 / (5 * ${la} + 1)`, true);
  const k2 = set(`${k1} * ${k1}`, true);
  const k4 = set(`${k2} * ${k2}`, true);
  const cfl = set(`${k4} * ${la} + .1 * (1 - ${k4}) * (1 - ${k4}) * 1.70997595 * ${la3}`, true);
  const cfl4 = set(`sqrt(sqrt(max(0,${cfl})))`, true);
  // Direct deficit scaled by 100000 avoids both 1 - D cancellation and WebKit 6-decimal truncation at L_A=1000.
  const deficitU = set(`100000 * (1 - ${pv('surF')} + ${pv('surF')} * exp((-42 - ${la}) / 92) / 3.6)`, true);
  const deficit = `(${deficitU} / 100000)`;
  // Factor neutral rgb[1] before dividing by w_i so d65_i / w_i === 1.0 bit-for-bit even in binary32.
  const m16D65 = mul(M16, unitWhite);
  const m16Sum = M16.map((row) => row.reduce((a, b) => a + b));
  const m16Neut = (i) => `((1 - ${pv('rgb')}) * ${lit(m16Sum[i])} + ${pv('rgb')} * ${lit(m16D65[i])})`;
  const m16Diff = (i) => `(${dot(M16[i], diff)})`;
  const m16Raw = [0, 1, 2].map((i) => `((${rgb[1]} * ${m16Neut(i)} + ${m16Diff(i)}) / 10000)`);
  // Scale adapted cones by 100000 so dark HDR colors and neutral opponent residuals survive 6-decimal WebKit registers.
  const camGUnits = set(`100000 * (${D} / ${pv('w1')} + ${deficit}) * ${m16Raw[1]}`, true);
  const camG = `(${camGUnits} / 100000)`;
  const camDelta = (i) => set(
    `10 * (${D} * (${rgb[1]} * (${m16Neut(i)} / ${pv(`w${i}`)} - ${m16Neut(1)} / ${pv('w1')}) + (${m16Diff(i)} / ${pv(`w${i}`)} - ${m16Diff(1)} / ${pv('w1')})) + ${deficit} * (${rgb[1]} * (${m16Neut(i)} - ${m16Neut(1)}) + (${m16Diff(i)} - ${m16Diff(1)})))`,
    true,
  );
  const camDr = camDelta(0), camDb = camDelta(2);
  const camComp = (val) => {
    const p = set(`pow(${cfl} * abs(${val}),.42)`);
    return `(sign(${val}) * 400 * ${p} / (${p} + 27.13))`;
  };
  const cg = set(camComp(camG), true);
  function camDiff(dUnits) {
    const d = `(${dUnits} / 100000)`;
    const other = camComp(`(${camG} + ${d})`);
    const midU = set(`${camGUnits} + .5 * ${dUnits}`, true);
    const mid = `(${midU} / 100000)`;
    const pm = set(`pow(${cfl} * abs(${mid}),.42)`, true);
    const wide = set(`max(0,sign(abs(${dUnits}) - .01 * abs(${camGUnits})))`, true);
    const deriv = `${400 * 0.42 * 27.13} * ${pm} * ${dUnits} / (max(1e-30,abs(${mid})) * (${pm} + 27.13) * (${pm} + 27.13))`;
    return set(`${wide} * 100000 * (${other} - ${cg}) + (1 - ${wide}) * ${deriv}`, true);
  }
  const cr = camDiff(camDr), cb = camDiff(camDb);
  const ca = set(`${cr} + ${cb} / 11`, true);
  const cy = set(`(${cr} - 2 * ${cb}) / 9`, true);
  const fb2 = set(`${fb1} * ${fb1}`, true);
  const nb = set(`.725 / (${fb2} * ${fb2})`, true);
  const wc = [0, 1, 2].map((i) => set(camComp(`(1 + ${deficit} * (${pv(`w${i}`)} - 1))`), true));
  const aw = set(`(2 * ${wc[0]} + ${wc[1]} + .05 * ${wc[2]}) * ${nb}`, true);
  const ach = set(`(3.05 * ${cg} + (2 * ${cr} + .05 * ${cb}) / 100000) * ${nb}`);
  const ch = set(`mod(atan2(${cy},${ca}) / 1deg + 360,360)`, true, '--gamut-cam16-h', true);
  const cj = set(`100 * pow(max(0,${ach} / max(1e-20,${aw})),${fs} * (1.48 + sqrt(max(0,${camRatio}))))`, true, '--gamut-cam16-j', true);
  const cq = set(`4 / ${fs} * sqrt(max(0,${cj}) / 100) * (${aw} + 4) * ${cfl4}`, true, '--gamut-cam16-q', true);
  const ct = set(`100000 * (50000 / 13) * ${pv('surNc')} * ${nb} * (cos(${ch} * pi / 180 + 2) + 3.8) / 4 * hypot(${ca},${cy}) / max(1e-25,100000 * (3.05 * ${cg} + .305) + ${cr} + 1.05 * ${cb})`, true);
  const chromaU = set(`100000 * pow(max(0,${ct} / 100000),.9) * pow(max(0,1.64 - pow(.29,${camRatio})),.73) * sqrt(max(0,${cj}) / 100)`, true);
  set(`${chromaU} / 100000`, true, '--gamut-cam16-c', true);
  const cmU = set(`${chromaU} * ${cfl4}`, true);
  set(`${cmU} / 100000`, true, '--gamut-cam16-m', true);
  set(`100 * sqrt(max(0,${cmU} / 100000) / max(1e-30,${cq}))`, true, '--gamut-cam16-s', true);

  // Paint output color preserving requested encoding space and source alpha.
  decl.push(`--gamut-out:color(from color(from var(--gamut-in,black) xyz-d65 ${outCoords.join(' ')} / alpha) ${pv('sp')} ${pv('k0')} ${pv('k1')} ${pv('k2')} / alpha)`);

  // Inline single-use scalar temporaries, then pick the smallest barrier set of registered <number>
  // temporaries that keeps every expanded declaration inside WebKit's 65,535 B var() cap.
  const uses = new Map();
  const local = new RegExp(`var\\((${P}n[0-9a-z]+)\\)`, 'g');
  for (const line of decl) {
    for (const m of line.matchAll(local)) uses.set(m[1], (uses.get(m[1]) || 0) + 1);
  }
  const inline = new Map(), emitted = [], candRegs = [];
  const declMap = new Map();
  for (const line of decl) {
    const m = new RegExp(`^(${P}n[0-9a-z]+):calc\\((.*)\\)$`).exec(line);
    const rewritten = line.replace(local, (match, key) => inline.get(key) || match);
    if (m && uses.get(m[1]) === 1) {
      inline.set(m[1], '(' + rewritten.slice(rewritten.indexOf('calc(') + 5, -1) + ')');
    } else {
      emitted.push(rewritten);
      const colon = rewritten.indexOf(':');
      declMap.set(rewritten.slice(0, colon), rewritten.slice(colon + 1));
      if (m) candRegs.push(m[1]);
    }
  }
  const fixedRegs = new Set(defs.filter((s) => !s.startsWith(`@property ${P}n`)).map((s) => s.slice(10, s.indexOf('{'))));
  const evalBudget = (barriers) => {
    const memo = new Map();
    const expLen = (prop) => {
      if (memo.has(prop)) return memo.get(prop);
      const expr = declMap.get(prop) || '';
      let total = expr.length;
      for (const rm of expr.matchAll(/var\((--[\w-]+)(?:,[^)]+)?\)/g)) {
        const k = rm[1];
        if (fixedRegs.has(k) || barriers.has(k) || !declMap.has(k)) continue;
        total += expLen(k) - rm[0].length;
      }
      memo.set(prop, total);
      return total;
    };
    let maxLen = 0, sumOver = 0;
    for (const p of declMap.keys()) {
      const l = expLen(p);
      if (l > maxLen) maxLen = l;
      if (l > varBudget) sumOver += l - varBudget;
    }
    return { maxLen, sumOver };
  };
  const keep = new Set();
  while (evalBudget(keep).maxLen > varBudget) {
    let best = null, bestScore = Infinity;
    for (const p of candRegs) {
      if (keep.has(p)) continue;
      keep.add(p);
      const { sumOver } = evalBudget(keep);
      keep.delete(p);
      if (sumOver < bestScore) { bestScore = sumOver; best = p; }
    }
    if (!best) break;
    keep.add(best);
  }
  for (const p of [...keep]) {
    keep.delete(p);
    if (evalBudget(keep).maxLen > varBudget) keep.add(p);
  }
  const regs = defs.filter((s) => !s.startsWith(`@property ${P}n`) || keep.has(s.slice(10, s.indexOf('{'))));
  const css = (
    reader.css +
    regs.join('') +
    selects.join('') +
    `${READ}{${emitted.join(';')}}` +
    reader.queries
  ).replaceAll(' * ', '*').replaceAll(' / ', '/').replace(/(?<![\w.])0\.(\d)/g, '.$1');

  const wrap = (content = '') => `<div class="gamut-zcam"><div class="gamut-zcam-hdr-read">${content}</div></div>`;
  return {
    css,
    wrap,
    cssBytes: Buffer.byteLength(css),
    registers: (css.match(/@property\s/g) || []).length,
    gathers: (css.match(/color-mix\(/g) || []).length,
  };
}
