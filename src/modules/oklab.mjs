// ok_color.h's constants (Björn Ottosson, MIT): the Oklab matrices, each gamut's cusp fit, and the cusp search they
// feed, shared by .okhsl, .okhsv and .okhsl-from (spaces.mjs).
import { OKHSL_GAMUTS } from '../okhsl-fit.mjs';

const OK_RGB = [[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.7076147010]];
// The constants ok_color.h fits to sRGB (its matrix to linear sRGB, compute_max_saturation's branch lines and
// polynomials), for #8659's Display P3 and Rec. 2020 variants: the parts read them by name, as unregistered custom
// properties (substituted as text, every digit), ok_color.h's own on the classes and okhsl-fit.mjs's under
// @container style(--gamut-target: display-p3 | rec2020). get_ST_mid stays ok_color.h's for all three.
const OK_SETS = { srgb: { rgb: OK_RGB, rt: [[-1.8817, -0.80936], [1.8144, -1.1945]],
  k: [[1.19, 1.77, 0.597, 0.755, 0.568], [0.74, -0.46, 0.0829, 0.125, 0.145], [1.36, -0.00916, -1.15, -0.506, 0.00692]] }, ...OKHSL_GAMUTS };
const fmtOk = (x, p) => Number(x.toPrecision(p));
const OK_TRIM = Object.fromEntries(Object.entries(OK_SETS).map(([g, s]) => [g, {
  rgb: s.rgb.map((r) => r.map((x) => fmtOk(x, 6))),
  rt: s.rt.map((r) => r.map((x) => fmtOk(x, 5))),
  k: s.k.map((r) => r.map((x) => fmtOk(x, 3))),
}]));
// Cross-gamut shared cusp seed polynomials (exact within <= 1.0/255 across all 4 gamuts after 1 Halley step):
// - k0 shared by srgb, display-p3 & rec2020 (*2.4); k1u shared by ALL 4 gamuts; 3-term k2s shared by ALL 4 gamuts!
// - rgb at 6 sig figs on srgb & a98-rgb (5 on P3/Rec2020) keeps a98-rgb's no-toe gamma within tolerance and drops its row-1 override.
const OK_K0_SRGB = [1.19, 1.77, 0.6, 0.76, 0.57];
const OK_K1_UNI = [0.74, -0.46, 0.08, 0.12, -0.14];
const OK_K2_SRGB = [1.36, 0, -1.15, -0.5, 0];
const trimRgb = (rgb, p) => rgb.map((r) => r.map((x) => fmtOk(x, p)));
const trimRt = (rt, p) => rt.map((r) => r.map((x) => fmtOk(x, p)));
const OK_SHARED = {
  srgb: { rgb: trimRgb(OK_SETS.srgb.rgb, 6), rt: trimRt(OK_SETS.srgb.rt, 5), k: [OK_K0_SRGB, OK_K1_UNI, OK_K2_SRGB], s0: 1, s: 1 },
  'display-p3': { rgb: trimRgb(OK_SETS['display-p3'].rgb, 5), rt: trimRt(OK_SETS['display-p3'].rt, 5), k: [OK_K0_SRGB, OK_K1_UNI, OK_K2_SRGB], s0: 1, s: 1 },
  rec2020: { rgb: trimRgb(OK_SETS.rec2020.rgb, 5), rt: trimRt(OK_SETS.rec2020.rt, 5), k: [OK_K0_SRGB, OK_K1_UNI, OK_K2_SRGB], s0: 2.4, s: 1.15 },
  'a98-rgb': { rgb: trimRgb(OK_SETS['a98-rgb'].rgb, 6), rt: [trimRt(OK_SETS['a98-rgb'].rt, 5)[0], trimRt(OK_SETS.srgb.rt, 5)[1]], k: [[1.62, 2.05, 0.84, 0.75, 0.72], OK_K1_UNI, OK_K2_SRGB], s0: 1, s: 1.04 },
};
const OKN = { rgb: (i, j) => `--gamut--oc${3 * i + j}`, rt: (i, j) => `--gamut--oc${9 + 2 * i + j}`, k: (i, j) => `--gamut--oc${13 + 5 * i + j}` };
export const OKC = Object.fromEntries(Object.entries(OKN).map(([x, f]) => [x, OK_TRIM.srgb[x].map((r, i) => r.map((_, j) => `var(${f(i, j)})`))]));
const OK_LIT = new Map(Object.entries(OKN).flatMap(([x, f]) => OK_TRIM.srgb[x].flatMap((r, i) => r.map((v, j) => [`var(${f(i, j)})`, `${v}`]))));
export const okLit = (e) => e.replace(/var\(--gamut--oc\d+\)/g, (m) => OK_LIT.get(m));
const OK_CLASSES = '.okhsl, .okhsv, .okhsl-from';
const okConstSteps = (set, base = null) => Object.entries(OKN).flatMap(([x, f]) => set[x].flatMap((r, i) => r.flatMap((v, j) => (base && base[x][i][j] === v ? [] : [{ name: f(i, j), expr: String(v) }]))));
const eqArr = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const okPolyLit = (c) => {
  if (c[1] === 0 && c[4] === 0) return `(${c[0]} + ${c[2]} * b + ${c[3]} * a * a)`.replace(/\+ -/g, '- ');
  if (c[4] === 0) return `(${c[0]} + a * (${c[1]} + ${c[3]} * a) + ${c[2]} * b)`.replace(/\+ -/g, '- ');
  return `(${c[0]} + a * (${c[1]} + ${c[3]} * a + ${c[4]} * b) + ${c[2]} * b)`.replace(/\+ -/g, '- ');
};
const okRt = (r) => `calc(0.4 + ${fmtOk(0.1 * r[0], 5)} * a + ${fmtOk(0.1 * r[1], 5)} * b)`.replace(/\+ -/g, '- ');
const okCompactSteps = (set, base = null) => [
  // White-point row-sum identity (sum_j rgb[i][j] === 1 across all 4 gamuts) drops oc0, oc3, oc6.
  ...set.rgb.flatMap((r, i) => r.flatMap((v, j) => (j === 0 || (base && base.rgb[i][j] === v) ? [] : [{ name: OKN.rgb(i, j), expr: String(v) }]))),
  ...[0, 1].flatMap((i) => (base && eqArr(base.rt[i], set.rt[i]) ? [] : [{ name: `--gamut--ok-rt${i}`, expr: okRt(set.rt[i]) }])),
  ...[0, 1, 2].flatMap((i) => (base && eqArr(base.k[i], set.k[i]) ? [] : [{ name: `--gamut--ok-k${i}`, expr: okPolyLit(set.k[i]) }])),
  ...(base && base.s0 === set.s0 ? [] : [{ name: '--gamut--ok-s0', expr: String(set.s0) }]),
  ...(base && base.s === set.s ? [] : [{ name: '--gamut--ok-s', expr: String(set.s) }]),
];
export const okGamutsIr = () => ({
  base: okCompactSteps(OK_SHARED.srgb),
  containers: Object.keys(OKHSL_GAMUTS).map((g) => ({
    cond: `style(--gamut-target: ${g})`,
    steps: okCompactSteps(OK_SHARED[g], OK_SHARED.srgb),
  })),
});
export const okGamutsBlocks = () => {
  const { base, containers } = okGamutsIr();
  return [
    { selector: OK_CLASSES, decls: base },
    ...containers.map((c) => ({ at: `@container ${c.cond}`, rules: [{ selector: OK_CLASSES, decls: c.steps }] })),
  ];
};
export const okGamuts = () => {
  const fmt = (decls) => decls.map((d) => `${d.name}: ${d.expr};`).join(' ');
  const legacy = [
    { selector: OK_CLASSES, decls: okConstSteps(OK_TRIM.srgb) },
    ...Object.keys(OKHSL_GAMUTS).map((g) => ({ at: `@container style(--gamut-target: ${g})`, rules: [{ selector: OK_CLASSES, decls: okConstSteps(OK_TRIM[g], OK_TRIM.srgb) }] })),
  ];
  return legacy.map((b) => (b.at
    ? `${b.at} { ${b.rules.map((r) => `${r.selector} { ${fmt(r.decls)} }`).join(' ')} }`
    : `${b.selector} { ${fmt(b.decls)} }`)).join('\n');
};
export const okSel = (x) => `clamp(0, sign(${x}), 1)`; // 1 when x > 0
export const okDot = (w, x, y, z) => `${w[0]} * ${x} + ${w[1]} * ${y} + ${w[2]} * ${z}`;
export const okSafe = (d) => `(${d} + 1e-30)`; // never 0 (matches okhslFromPart)
// ok_color.h's find_cusp for the hue's unit vector (steps a and b), as steps of registered <number>s: Okhsl and Okhsv
// share it. Gives kl, km, ks (the hue's LMS directions), Lc and Cc (the cusp)
// ok_color.h's Lab to LMS rows (M2's inverse), the a and b columns, as compute_max_saturation() writes them (10 digits;
// okhsl-fit.mjs LAB_LMS has them to 16), and its toe: k1, k2, k3 = (1 + k1) / (1 + k2), and 4 k2 k3 (toe(), toe_inv()),
// as text, the digits the sheet writes
export const OK_AB = [['0.3963377774', '0.2158037573'], ['-0.1055613458', '-0.0638541728'], ['-0.0894841775', '-1.2914855480']];
export const TOE = { k1: '0.206', k2: '0.03', k3: '1.1708737864077670', k4: '0.1405048543689320' };
const abDot = (r, a, b) => `${r[0]} * ${a} ${r[1].startsWith('-') ? `- ${r[1].slice(1)}` : `+ ${r[1]}`} * ${b}`;
export function okCusp(n) {
  const RGB = OKC.rgb, sel = okSel, dot = okDot, safe = okSafe, [KR, KG, KB] = OKC.k, T = OKC.rt;
  const poly = (k) => `(${k[0]} + ${k[1]} * ${n('a')} + ${k[2]} * ${n('b')} + ${k[3]} * ${n('a')} * ${n('a')} + ${k[4]} * ${n('a')} * ${n('b')})`;
  const pick = (r, g, b) => `(${n('R')} * ${r} + ${n('G')} * ${g} + (1 - ${n('R')} - ${n('G')}) * ${b})`;
  return [
    // compute_max_saturation: which of r, g, b reaches zero first; a polynomial; one Halley step
    // at the blue corner (both tests within 1e-4 of 1) the green branch, as ok_color.h takes it (okhsl.mjs maxSaturation)
    ['Rt', `${T[0][0]} * ${n('a')} + ${T[0][1]} * ${n('b')}`], ['Gt', `${T[1][0]} * ${n('a')} + ${T[1][1]} * ${n('b')}`],
    ['corner', `${sel(`0.0001 - abs(${n('Rt')} - 1)`)} * ${sel(`0.0001 - abs(${n('Gt')} - 1)`)}`],
    ['R', `(1 - ${n('corner')}) * ${sel(`${n('Rt')} - 1`)}`],
    ['G', `(1 - ${n('R')}) * max(${n('corner')}, ${sel(`${n('Gt')} - 1`)})`],
    ['S0', pick(poly(KR), poly(KG), poly(KB))],
    ['wl', pick(RGB[0][0], RGB[1][0], RGB[2][0])], ['wm', pick(RGB[0][1], RGB[1][1], RGB[2][1])], ['ws', pick(RGB[0][2], RGB[1][2], RGB[2][2])],
    ['kl', abDot(OK_AB[0], n('a'), n('b'))], ['km', abDot(OK_AB[1], n('a'), n('b'))],
    ['ks', abDot(OK_AB[2], n('a'), n('b'))],
    ['l1', `1 + ${n('S0')} * ${n('kl')}`], ['m1', `1 + ${n('S0')} * ${n('km')}`], ['s1', `1 + ${n('S0')} * ${n('ks')}`],
    ['f', `${n('wl')} * ${n('l1')} * ${n('l1')} * ${n('l1')} + ${n('wm')} * ${n('m1')} * ${n('m1')} * ${n('m1')} + ${n('ws')} * ${n('s1')} * ${n('s1')} * ${n('s1')}`],
    ['f1', `3 * (${n('wl')} * ${n('kl')} * ${n('l1')} * ${n('l1')} + ${n('wm')} * ${n('km')} * ${n('m1')} * ${n('m1')} + ${n('ws')} * ${n('ks')} * ${n('s1')} * ${n('s1')})`],
    ['f2', `6 * (${n('wl')} * ${n('kl')} * ${n('kl')} * ${n('l1')} + ${n('wm')} * ${n('km')} * ${n('km')} * ${n('m1')} + ${n('ws')} * ${n('ks')} * ${n('ks')} * ${n('s1')})`],
    ['S', `${n('S0')} - ${n('f')} * ${n('f1')} / ${safe(`${n('f1')} * ${n('f1')} - 0.5 * ${n('f')} * ${n('f2')}`)}`],
    // find_cusp: the cube of each LMS at L = 1, chroma S
    ['cl', `pow(1 + ${n('S')} * ${n('kl')}, 3)`], ['cm', `pow(1 + ${n('S')} * ${n('km')}, 3)`], ['cs', `pow(1 + ${n('S')} * ${n('ks')}, 3)`],
    ['Lc', `pow(1 / max(${dot(RGB[0], n('cl'), n('cm'), n('cs'))}, ${dot(RGB[1], n('cl'), n('cm'), n('cs'))}, ${dot(RGB[2], n('cl'), n('cm'), n('cs'))}), 1 / 3)`],
    ['Cc', `${n('Lc')} * ${n('S')}`],
  ];
}
