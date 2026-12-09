// .color-extract: a color's channels in any space as numbers, CSS Color 4's conversions on registered properties.
// Chrome (IF_SUPPORTS): same-element extraction directly on .color-extract via CSS if(style()) (0 child needed;
//   .color-extract-read children also inherit the extracted values seamlessly).
// WebKit & Firefox (NOT_IF_SUPPORTS): 0-frame synchronous @container style() bit readback on .color-extract-read.
import { IF_SUPPORTS, NOT_IF_SUPPORTS } from './common.mjs';
import { compilePartClass } from './part-ir.mjs';

// a channel as a float's parts, each a whole number under 4096 (extractPart() below):
// e its power of two (log() can land a step either side: the mantissa corrects it), E = e + 64 from 1 to 127 (0 for a
// channel under 2^-63) and q the mantissa's 23 bits: qh its top 12, ql its low 11, se E plus 128 for a negative channel
export const e0 = (kw) => `round(nearest, log(max(abs(${kw}), 1e-30), 2), 1)`, m0 = (kw) => `(abs(${kw}) / pow(2, ${e0(kw)}))`;
const ex = (kw) => `clamp(-63, ${e0(kw)} + clamp(0, sign(${m0(kw)} - 2) + 1, 1) - clamp(0, sign(1 - ${m0(kw)}), 1), 63)`;
export const q = (kw) => `clamp(0, round(down, (abs(${kw}) / pow(2, ${ex(kw)}) - 1) * 8388608, 1), 8388607)`;
export const FLOAT = { qh: (kw) => `calc(round(down, ${q(kw)} / 2048, 1))`, ql: (kw) => `calc(mod(${q(kw)}, 2048))`,
  se: (kw) => `calc(clamp(0, sign(-1 * ${kw}), 1) * 128 + (${ex(kw)} + 64) * clamp(0, sign(abs(${kw}) - pow(2, -63)) + 1, 1))` };
// a channel back from its parts (E, sign, qh, ql), as text that adds up whole numbers: the 32-bit float, exactly
export const unfloat = ({ E, sg, qh, ql }) => `(sign(${E}) * (1 - 2 * ${sg}) * (1 + (${qh} * 2048 + ${ql}) / 8388608) * pow(2, ${E} - 64))`;

// color-extract() (#6937, resolved for CSS Color, not yet in a draft; #5782's getters): a color's channels as numbers.
export function extractPart() {
  const seenReg = new Set(), regSpecs = [];
  const reg = (name, syntax, inherits, initial) => {
    if (seenReg.has(name)) return;
    seenReg.add(name);
    regSpecs.push({ name, syntax, inherits, initial: String(initial) });
  };
  // alpha: 19 bits over [0, 1] (0 and 1 exact, worst rounding 0.5 / 524287 = 9.54e-7 < 1e-6)
  const P = 2 ** 19 - 1;
  const containerRules = [], bitResets = [], readNoIf = [], readIf = [];
  // Zero-division self-masked bit predicate reusing power-of-2 bit weights (`1 + mod(ch, 2u) - u`, MSB `1 + ch - u`)
  const bitCond = (src, kw, j, isMsb) => {
    const u = 2 ** j;
    const bit = j === 0 ? `mod(${kw}, 2)`
      : isMsb ? `calc(1 + ${kw} - ${u})`
        : `calc(1 + mod(${kw}, ${u * 2}) - ${u})`;
    const qSrc = src === '--gamut--cx-p1' ? '--gamut--cx-q1' : '--gamut--cx-q2';
    return `style(${src}:color(from var(${qSrc}) / ${bit}))`;
  };
  const bitsRange = (prefix, src, kw, count, scale = 1) => {
    const varTerms = [], ifTerms = [];
    for (let j = 0; j < count; j++) {
      const name = `--gamut--cx-b${prefix}${j}`;
      const val = String(2 ** j * scale);
      const cond = bitCond(src, kw, j, j === count - 1);
      bitResets.push({ name, expr: '0' });
      containerRules.push({ at: `@container ${cond}`, decls: [{ name, expr: val }] });
      varTerms.push(`var(${name})`);
      ifTerms.push(`if(${cond}: ${val}; else: 0)`);
    }
    return { varSum: varTerms.join(' + '), ifSum: ifTerms.join(' + ') };
  };

  // Shared-exponent RGBE + implicit E=0 exact 8-bit sRGB encoding (83 bits total in TWO <color> registers):
  //   --gamut--cx-p1: (mx, my, mz) [18b each <= 262,143; equals (r8, g8, b8) in 0..255 when E = 0]
  //   --gamut--cx-p2: (E + 128*sgx + 256*sgy + 512*sgz, a_lo10, a_hi9) [10b, 10b, 9b]
  //     E = 0 iff input is on the 8-bit sRGB grid (within 0.0001/255, which includes M < 2^-63 black).
  //     E = e + 64 in 1..127 otherwise, with m_c = min(262143, round(|c| * 2^(17 - e))) (max rel error 3.81e-6).
  for (const c of ['x', 'y', 'z']) {
    reg(`--gamut--cx-p1${c}`, '<number>', false, 0);
    const bits = bitsRange(`1${c}`, '--gamut--cx-p1', c, 18);
    readNoIf.push(
      { name: `--gamut--cx-p1${c}`, expr: `calc(${bits.varSum})` },
      { name: `--gamut--cx-r${c}`, expr: `var(--gamut--cx-p1${c})` },
    );
    readIf.push(
      { name: `--gamut--cx-p1${c}`, expr: `calc(${bits.ifSum})` },
      { name: `--gamut--cx-r${c}`, expr: `var(--gamut--cx-p1${c})` },
    );
  }
  reg('--gamut--cx-p2e', '<number>', false, 0);
  const eBits = bitsRange('2e', '--gamut--cx-p2', 'x', 10);
  const al0Bits = bitsRange('a0', '--gamut--cx-p2', 'y', 10);
  const al1Bits = bitsRange('a1', '--gamut--cx-p2', 'z', 9);
  readNoIf.push(
    { name: '--gamut--cx-p2e', expr: `calc(${eBits.varSum})` },
    { name: '--gamut--cx-re', expr: 'var(--gamut--cx-p2e)' },
    { name: '--gamut-alpha', expr: `calc((${al0Bits.varSum} + 1024 * (${al1Bits.varSum})) / ${P})` },
  );
  readIf.push(
    { name: '--gamut--cx-p2e', expr: `calc(${eBits.ifSum})` },
    { name: '--gamut--cx-re', expr: 'var(--gamut--cx-p2e)' },
    { name: '--gamut-alpha', expr: `calc((${al0Bits.ifSum} + 1024 * (${al1Bits.ifSum})) / ${P})` },
  );

  const S8 = ['r', 'g', 'b'];
  const XYZ = ['x', 'y', 'z'];
  const mul = (M, v) => M.map((r) => `(${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')})`);
  const mulDiv = (rows, v) => rows.map(([r, d]) => `((${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')}) / ${d})`);

  // Exact sRGB 8-bit decode (continuous join at c = 10.3143002506624 where e8(0) === 0.0 and max err <= 5.6e-16)
  const C8 = '10.3143002506624';
  const l8Decls = S8.map((c, i) => {
    const r = `var(--gamut--cx-r${XYZ[i]},0)`;
    return { name: `--gamut--cx-e8${c}`, expr: `max(0, (min(${r}, ${C8}) - ${C8}) / 3294.6 + pow((clamp(${C8}, ${r}, 255) + 14.025) / 269.025, 2.4))` };
  });
  // Exact CSS Color 4 lin_sRGB_to_XYZ (evaluated as float64 quotients to match WebKit/Chrome 0-ULP on a98-rgb red/blue)
  const SRGB_XYZ = [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]];
  const xyz8Raw = mul(SRGB_XYZ, S8.map((c) => `var(--gamut--cx-e8${c},0)`));

  // Unpack RGBE once on :is(.color-extract, .color-extract-read) via inherited forwarding locals rx/ry/rz/re.
  // Factor shared positive scale scl = 2^(E - 81) out of signed integer mantissas u{x,y,z} so linear matrices
  // execute with 1 pow() per row instead of 3 and minimal varBytes.
  const re = 'var(--gamut--cx-re,0)';
  const Esh = 'var(--gamut--cx-Ex,0)';
  const isF = `sign(${Esh})`;
  const is8 = 'var(--gamut--cx-i8,0)';
  const sgExprs = [
    `mod(round(down, ${re} / 128, 1), 2)`,
    `mod(round(down, ${re} / 256, 1), 2)`,
    `round(down, ${re} / 512, 1)`,
  ];
  const partsDecls = [
    { name: '--gamut--cx-i8', expr: `calc(1 - ${isF})` },
    { name: '--gamut--cx-scl', expr: `calc(${isF} * pow(2, ${Esh} - 81))` },
    ...XYZ.flatMap((c, i) => [
      { name: `--gamut--cx-E${c}`, expr: c === 'x' ? `mod(${re}, 128)` : 'var(--gamut--cx-Ex,0)' },
      { name: `--gamut--cx-sg${c}`, expr: sgExprs[i] },
      { name: `--gamut--cx-qh${c}`, expr: '0' },
      { name: `--gamut--cx-ql${c}`, expr: `calc(64 * var(--gamut--cx-r${c},0) - 8388608)` },
      { name: `--gamut--cx-u${c}`, expr: `calc((1 - 2 * var(--gamut--cx-sg${c},0)) * var(--gamut--cx-r${c},0))` },
      { name: `--gamut--cx-xf${c}`, expr: `calc(var(--gamut--cx-u${c},0) * var(--gamut--cx-scl,0))` },
      { name: `--gamut--cx-x8${c}`, expr: `calc(${xyz8Raw[i]})` },
      // Reference pinned parts on leaf --gamut-{x,y,z} (0 * (ql + E) === 0, never expanded into any derived space)
      { name: `--gamut-${c}`, expr: `calc(var(--gamut--cx-x0${c},0) + var(--gamut--cx-qh${c},0) * (var(--gamut--cx-ql${c},0) + var(--gamut--cx-E${c},0)))` },
    ]),
  ];

  // 8-bit sRGB detection (0..255 bytes pre-scaled by 1e-4 into sRGB linear toe <= 0.0255 < 0.04045; s8 flag in alpha)
  const s8Flag = `max(0, sign(0.0001 - max(${S8.map((c) => `abs(${c} * 255 - round(${c} * 255)), abs(${c} - 0.5) - 0.5`).join(', ')})))`;
  const sDecls = [
    { name: '--gamut--cx-s', expr: `color(from var(--gamut--cx-in,red) srgb ${S8.map((c) => `calc(clamp(0, round(${c} * 255), 255) * 0.0001)`).join(' ')} / ${s8Flag})` },
    // Transport (r8, g8, b8) from srgb linear toe into xyz in one hop reusing LIN_SRGB constants
    { name: '--gamut--cx-s8x', expr: 'color(from var(--gamut--cx-s,red) xyz round(129200 * (25662 * x - 12173 * y - 3948 * z) / 7918) round(129200 * (-851781 * x + 1648619 * y + 36519 * z) / 878810) round(129200 * (705 * x - 2585 * y + 13395 * z) / 12673) / alpha)' },
  ];

  // Continuous join at exact intersection k = 0.003130668442500563 (12.92 * k === 1.055 * k^(5/12) - 0.055)
  const K_SRGB = '0.003130668442500563';
  const gamExp = (v) => `(sign(${v}) * (12.92 * (min(abs(${v}), ${K_SRGB}) - ${K_SRGB}) + 1.055 * pow(max(${K_SRGB}, abs(${v})), 5 / 12) - 0.055))`;
  const hue = (b, a) => `mod(atan2(${b}, ${a}) / 1deg + 360, 360)`;
  // Factored rational matrices (exact Color 4 constants, every numerator/denominator < 2^24 for Firefox f32)
  const LIN_SRGB = [[[25662, -12173, -3948], 7918], [[-851781, 1648619, 36519], 878810], [[705, -2585, 13395], 12673]];
  const LIN_P3 = [[[892248, -333277, -144102], 357830], [[-29704, 63121, 846], 35810], [[23688, -50337, 632338], 660830]];
  const LIN_2020 = [[[307574.11, -63725.89, -45395.89], 179171], [[-197659.91, 479257.59, 4675.09], 296482], [[7925.61, -19216.89, 423288.11], 449301.25]];
  const LIN_A98 = [[1829569 / 896150, -506331 / 896150, -308931 / 896150], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], [16779 / 1248040, -147721 / 1248040, 1266979 / 1248040]];
  const TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
  const TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const D65_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
  const LIN_PROPHOTO = [[1.3457868816472, -0.25557208737979, -0.051101864975545], [-0.5446307051249, 1.5082477428451, 0.020527447436421], [0, 0, '1195 / 986']];
  const expPow = (v, p) => `(sign(${v}) * pow(max(1e-30, abs(${v})), ${p}))`;
  const gamPro = (v) => `(sign(${v}) * (pow(max(1 / 512, abs(${v})), 5 / 9) + 16 * min(1 / 512, abs(${v})) - 1 / 32))`;

  const subSel = (cs) => (cs.length === 1 ? `&.extract-${cs[0]}` : `&:is(${cs.map((c) => `.extract-${c}`).join(', ')})`);
  const srgbSub = subSel(['srgb', 'hsl', 'hwb']);
  const srgbLinSub = subSel(['srgb', 'srgb-linear', 'hsl', 'hwb']);
  const hslHwbSub = subSel(['hsl', 'hwb']);

  const X = XYZ.map((c) => `var(--gamut--cx-x0${c},0)`);
  const U = XYZ.map((c) => `var(--gamut--cx-u${c},0)`);
  const uLinRaw = mulDiv(LIN_SRGB, U);
  const UL = S8.map((c) => `var(--gamut--cx-ul${c},0)`);
  const SL = S8.map((c) => `var(--gamut--cx-sl${c},0)`);
  const lin = S8.map((c) => `var(--gamut-srgb-linear-${c})`);
  const rgb = S8.map((c) => `var(--gamut-srgb-${c})`);
  const mx = 'var(--gamut--cx-mx,0)', mn = 'var(--gamut--cx-mn,0)';
  reg('--gamut--cx-hf', '<number>', false, 0);
  const dR = 'var(--gamut--cx-dr,0)', dB = 'var(--gamut--cx-db,0)';
  const hasD = 'mod(round(down, var(--gamut--cx-hf) / 4, 1), 2)';
  const turn = 'round(down, var(--gamut--cx-hf) / 8, 1)';
  const hNum = `((2 * ${dB} - ${dR}) * ${rgb[0]} + (1 - ${dR} - ${dB}) * ${rgb[1]} + (2 * ${dR} - 1 - ${dB}) * ${rgb[2]})`;
  const h6 = `(${hNum} / max(${mx} - ${mn}, 1e-30) + 2 * (${dR} + ${dB}))`;
  const lmsRaw = mul(TO_LMS, X);
  const lmsLin = ['var(--gamut--cx-ll,0)', 'var(--gamut--cx-ml,0)', 'var(--gamut--cx-sl,0)'];
  const lms = ['var(--gamut--cx-lc,0)', 'var(--gamut--cx-mc,0)', 'var(--gamut--cx-sc,0)'];
  const okRaw = mul(TO_OKLAB, lms);
  const ok = ['var(--gamut-oklab-l)', 'var(--gamut-oklab-a)', 'var(--gamut-oklab-b)'];
  const p3Raw = mulDiv(LIN_P3, X);
  const p3Lin = ['var(--gamut--cx-p3r,0)', 'var(--gamut--cx-p3g,0)', 'var(--gamut--cx-p3b,0)'];
  const a98Raw = mul(LIN_A98, X);
  const a98Lin = ['var(--gamut--cx-a9r,0)', 'var(--gamut--cx-a9g,0)', 'var(--gamut--cx-a9b,0)'];
  const r20Raw = mulDiv(LIN_2020, X);
  const r20Lin = ['var(--gamut--cx-r2r,0)', 'var(--gamut--cx-r2g,0)', 'var(--gamut--cx-r2b,0)'];
  const d50Raw = mul(D65_D50, X), d50 = ['var(--gamut-xyz-d50-x)', 'var(--gamut-xyz-d50-y)', 'var(--gamut-xyz-d50-z)'];
  const proRaw = [
    ...mul(LIN_PROPHOTO.slice(0, 2), d50),
    `(${d50[2]} * 1195 / 986)`,
  ];
  const proLin = ['var(--gamut--cx-prr,0)', 'var(--gamut--cx-prg,0)', 'var(--gamut--cx-prb,0)'];
  const t = [`(${d50[0]} * 3585 / 3457)`, d50[1], `(${d50[2]} * 1195 / 986)`];
  const fRaw = t.map((x) => `(pow(max(216 / 24389, ${x}), 1 / 3) + 841 / 108 * min(216 / 24389, ${x}) - 2 / 29)`);
  const f = ['var(--gamut--cx-fx,0)', 'var(--gamut--cx-fy,0)', 'var(--gamut--cx-fz,0)'];
  const satAbs = `((${mx} - ${mn}) / (abs(1 - abs(${mx} + ${mn} - 1)) + 1e-30))`;
  const hueOnly = `mod(60 * var(--gamut--cx-h6,0) * ${hasD}, 360)`;
  const hslH = `mod(${hasD} * (60 * var(--gamut--cx-h6,0) + 180 * ${turn}), 360)`;

  const sharedSpaceRules = [
    {
      selector: subSel(['oklab', 'oklch']),
      decls: [
        ...['l', 'm', 's'].map((c, i) => ({ name: `--gamut--cx-${c}l`, expr: `calc(${lmsRaw[i]})` })),
        ...['l', 'm', 's'].map((c, i) => ({ name: `--gamut--cx-${c}c`, expr: `calc(${expPow(lmsLin[i], '1 / 3')})` })),
        ...['l', 'a', 'b'].map((c, i) => ({ name: `--gamut-oklab-${c}`, expr: `calc(${okRaw[i]})` })),
      ],
    },
    {
      selector: subSel(['a98-rgb']),
      decls: [
        ...S8.map((c, i) => ({ name: `--gamut--cx-a9${c}`, expr: `calc(${a98Raw[i]})` })),
        ...S8.map((c, i) => ({ name: `--gamut-a98-rgb-${c}`, expr: `calc(${expPow(a98Lin[i], '256 / 563')})` })),
      ],
    },
    {
      selector: subSel(['rec2020']),
      decls: [
        ...S8.map((c, i) => ({ name: `--gamut--cx-r2${c}`, expr: `calc(${r20Raw[i]})` })),
        ...S8.map((c, i) => ({ name: `--gamut-rec2020-${c}`, expr: `calc(${expPow(r20Lin[i], '5 / 12')})` })),
      ],
    },
    {
      selector: srgbLinSub,
      decls: [
        ...S8.map((c, i) => ({ name: `--gamut--cx-ul${c}`, expr: `calc(${uLinRaw[i]})` })),
        ...S8.map((c) => ({ name: `--gamut--cx-sl${c}`, expr: `calc(var(--gamut--cx-ul${c},0) * var(--gamut--cx-scl,0))` })),
        ...S8.map((c) => ({ name: `--gamut-srgb-linear-${c}`, expr: `var(--gamut--cx-sl${c},0)` })),
      ],
    },
    {
      selector: srgbSub,
      decls: S8.map((c, i) => ({
        name: `--gamut-srgb-${c}`,
        expr: `calc(${gamExp(SL[i])} + ${is8} * var(--gamut--cx-r${XYZ[i]},0) / 255)`,
      })),
    },
    {
      selector: subSel(['display-p3']),
      decls: [
        ...S8.map((c, i) => ({ name: `--gamut--cx-p3${c}`, expr: `calc(${p3Raw[i]})` })),
        ...S8.map((c, i) => ({ name: `--gamut-display-p3-${c}`, expr: `calc(${gamExp(p3Lin[i])})` })),
      ],
    },
    {
      selector: hslHwbSub,
      decls: [
        { name: '--gamut--cx-lmx', expr: `calc(max(${UL[0]}, ${UL[1]}, ${UL[2]}) * var(--gamut--cx-scl,0))` },
        { name: '--gamut--cx-lmn', expr: `calc(min(${UL[0]}, ${UL[1]}, ${UL[2]}) * var(--gamut--cx-scl,0))` },
        { name: '--gamut--cx-mx', expr: `calc(${gamExp('var(--gamut--cx-lmx,0)')} + ${is8} * max(var(--gamut--cx-rx,0), var(--gamut--cx-ry,0), var(--gamut--cx-rz,0)) / 255)` },
        { name: '--gamut--cx-mn', expr: `calc(${gamExp('var(--gamut--cx-lmn,0)')} + ${is8} * min(var(--gamut--cx-rx,0), var(--gamut--cx-ry,0), var(--gamut--cx-rz,0)) / 255)` },
        { name: '--gamut--cx-hf', expr: `calc(max(0, sign(max(${lin[1]}, ${lin[2]}) - ${lin[0]})) + 2 * max(0, sign(${lin[2]} - max(${lin[0]}, ${lin[1]}))) + 4 * sign(max(${lin[0]}, ${lin[1]}, ${lin[2]}) - min(${lin[0]}, ${lin[1]}, ${lin[2]})) + 8 * max(0, sign(abs(${mx} + ${mn} - 1) - 1)))` },
        { name: '--gamut--cx-dr', expr: 'mod(var(--gamut--cx-hf), 2)' },
        { name: '--gamut--cx-db', expr: 'mod(round(down, var(--gamut--cx-hf) / 2, 1), 2)' },
        { name: '--gamut--cx-h6', expr: `calc(${h6})` },
      ],
    },
    {
      selector: subSel(['xyz-d50', 'prophoto-rgb', 'lab', 'lch']),
      decls: XYZ.map((c, i) => ({ name: `--gamut-xyz-d50-${c}`, expr: `calc(${d50Raw[i]})` })),
    },
    {
      selector: subSel(['prophoto-rgb']),
      decls: [
        ...S8.map((c, i) => ({ name: `--gamut--cx-pr${c}`, expr: `calc(${proRaw[i]})` })),
        ...S8.map((c, i) => ({ name: `--gamut-prophoto-rgb-${c}`, expr: `calc(${gamPro(proLin[i])})` })),
      ],
    },
    {
      selector: subSel(['lab', 'lch']),
      decls: [
        ...XYZ.map((c, i) => ({ name: `--gamut--cx-f${c}`, expr: `calc(${fRaw[i]})` })),
        { name: '--gamut-lab-l', expr: `calc(116 * ${f[1]} - 16)` },
        { name: '--gamut-lab-a', expr: `calc(500 * (${f[0]} - ${f[1]}))` },
        { name: '--gamut-lab-b', expr: `calc(200 * (${f[1]} - ${f[2]}))` },
      ],
    },
    {
      selector: subSel(['oklch']),
      decls: [
        { name: '--gamut-oklch-l', expr: ok[0] },
        { name: '--gamut-oklch-c', expr: `hypot(${ok[1]}, ${ok[2]})` },
        { name: '--gamut-oklch-h', expr: hue(ok[2], ok[1]) },
      ],
    },
    {
      selector: subSel(['lch']),
      decls: [
        { name: '--gamut-lch-l', expr: 'var(--gamut-lab-l)' },
        { name: '--gamut-lch-c', expr: 'hypot(var(--gamut-lab-a), var(--gamut-lab-b))' },
        { name: '--gamut-lch-h', expr: hue('var(--gamut-lab-b)', 'var(--gamut-lab-a)') },
      ],
    },
    {
      selector: subSel(['hsl']),
      decls: [
        { name: '--gamut-hsl-h', expr: hslH },
        { name: '--gamut-hsl-s', expr: `calc(100 * ${satAbs})` },
        { name: '--gamut-hsl-l', expr: `calc(50 * (${mx} + ${mn}))` },
      ],
    },
    {
      selector: subSel(['hwb']),
      decls: [
        { name: '--gamut-hwb-h', expr: hueOnly },
        { name: '--gamut-hwb-w', expr: `calc(100 * ${mn})` },
        { name: '--gamut-hwb-b', expr: `calc(100 * (1 - ${mx}))` },
      ],
    },
  ];

  // Chrome same-element + child-compatible readback via if() (0 @container!)
  // Lazy s8 switch on x0 and srgb-linear only (avoids evaluating e8 pow() on non-8-bit colors)
  const ifBlock = {
    at: IF_SUPPORTS,
    rules: [
      {
        selector: '.color-extract',
        decls: [
          ...readIf,
          ...XYZ.map((c) => ({
            name: `--gamut--cx-x0${c}`,
            expr: `if(style(--gamut--cx-re: 0): var(--gamut--cx-x8${c},0); else: var(--gamut--cx-xf${c},0))`,
          })),
        ],
      },
      {
        selector: ':is(.color-extract, .color-extract-read)',
        blocks: [
          {
            selector: subSel(['srgb-linear', 'hsl', 'hwb']),
            decls: S8.map((c) => ({
              name: `--gamut-srgb-linear-${c}`,
              expr: `if(style(--gamut--cx-re: 0): var(--gamut--cx-e8${c},0); else: var(--gamut--cx-sl${c},0))`,
            })),
          },
        ],
      },
    ],
  };

  // WebKit & Firefox @container fallback on .color-extract-read (self-masked s8 query: p2.x === 0 iff E = 0)
  const s8Cond = 'style(--gamut--cx-p2:color(from var(--gamut--cx-q2) / calc(1 - x)))';
  const noIfBlock = {
    at: NOT_IF_SUPPORTS,
    rules: [
      {
        selector: '.color-extract-read',
        decls: [
          ...bitResets,
          ...readNoIf,
          ...XYZ.map((c) => ({ name: `--gamut--cx-x0${c}`, expr: `var(--gamut--cx-xf${c},0)` })),
          ...containerRules,
        ],
      },
    ],
    blocks: [
      {
        at: `@container ${s8Cond}`,
        rules: [
          {
            selector: '.color-extract-read',
            decls: XYZ.map((c) => ({ name: `--gamut--cx-x0${c}`, expr: `var(--gamut--cx-x8${c},0)` })),
          },
          {
            selector: '.color-extract-read:is(.extract-srgb-linear, .extract-hsl, .extract-hwb)',
            decls: S8.map((c) => ({ name: `--gamut-srgb-linear-${c}`, expr: `var(--gamut--cx-e8${c},0)` })),
          },
        ],
      },
    ],
  };

  // Shared-exponent RGBE host packing: 1 log() + 1 pow() for E (always 1..127; M < 2^-63 hits s8 = 1 which zeroes p2.x),
  // 1 hop for (mx, my, mz), 1 hop for 8-bit sRGB toe
  const hi = 'min(1, sign(z - 2) + 1)', lo = 'max(0, sign(1 - z))';
  const eStep = `color(from color(from color(from color(from var(--gamut--cx-in,red) xyz max(abs(x), abs(y), abs(z)) round(nearest, log(max(max(abs(x), abs(y), abs(z)), 1e-30), 2), 1) calc(max(0, sign(-1 * x)) * 128 + max(0, sign(-1 * y)) * 256 + max(0, sign(-1 * z)) * 512) / 1) xyz x y calc(x * pow(2, -1 * y)) / calc(0.5 + z / 2048)) xyz calc(clamp(-63, y + ${hi} - ${lo}, 63) + 64) calc(round((alpha - 0.5) * 2048)) 0 / 1) xyz calc(x + y) 0 0 / calc((128 + x) / 255))`;
  const fltScale = 'pow(2, 209 - round(alpha * 255))';
  const fltStep = `color(from color-mix(in xyz, color(from var(--gamut--cx-in,red) xyz x y z / none), color(from var(--gamut--cx-e,red) xyz none none none / alpha) 0%) xyz ${XYZ.map((c) => `min(262143, round(abs(${c}) * ${fltScale}))`).join(' ')} / none)`;
  // Compact 0-@property WebKit Q3 none-hue bypass
  const nhDecls = [
    { name: '--gamut--cxn-a', expr: 'oklch(from var(--gamut-in) l c calc(h) / 1)' },
    { name: '--gamut--cxn-b', expr: 'lch(from var(--gamut-in) l c calc(h))' },
    { name: '--gamut--cxn-g', expr: 'color-mix(in oklch, color-mix(in oklch, oklch(from color(from var(--gamut-in) xyz x y z) c none none / none), oklch(from var(--gamut--cxn-a,red) none c none / none)), oklch(from var(--gamut--cxn-b,red) none none c / none))' },
    { name: '--gamut--cxn-h', expr: 'color-mix(in xyz, color-mix(in xyz, color(from var(--gamut--cxn-a,red) xyz x y z / none), oklch(from var(--gamut--cxn-g,red) none none none / min(1, sign(c - h) + 1)) 0%), color-mix(in xyz, color(from var(--gamut--cxn-b,red) xyz x y z / none), oklch(from var(--gamut--cxn-g,red) none none none / max(0, sign(h - c))) 0%))' },
    { name: '--gamut--cxn-o', expr: 'oklch(from var(--gamut--cxn-g,red) none none none / max(0, sign(min(0.001, max(c, h) - 0.001) - l)))' },
  ];
  const nhPick = (space, kw) => `color-mix(in ${space}, color-mix(in ${space}, color(from var(--gamut-in) ${space} ${kw} / none), oklch(from var(--gamut--cxn-o,red) none none none / calc(1 - alpha)) 0%), color-mix(in ${space}, color(from var(--gamut--cxn-h,red) ${space} ${kw} / none), var(--gamut--cxn-o,red) 0%))`;
  return compilePartClass({
    name: 'color-extract',
    doc: `/* color-extract() (resolved for CSS Color in #6937, not yet in a draft): a color's channels as numbers; #6937 and #5782 (the getters:
   red(), hue(), lightness() and the rest). .color-extract: In: --gamut-in. On Chrome (CSS if()), Out is published directly on
   .color-extract itself (no child needed) and inherited by descendants; on WebKit and Firefox its child .color-extract-read
   publishes Out via @container style(): --gamut-x, --gamut-y, --gamut-z
   (xyz-d65, white's Y 1; 18-bit shared-exponent RGBE across 2^-63 to 2^63, so HDR colors too, plus exact 8-bit sRGB)
   and --gamut-alpha (19 bits over [0, 1], worst rounding < 1e-6), as text
   that adds up whole numbers, so each reaches var() as an exact double; with a class extract-<space> also that
   space's channels, as its relative color's keywords: extract-srgb --gamut-srgb-r/-g/-b, extract-srgb-linear,
   extract-display-p3, extract-a98-rgb, extract-prophoto-rgb, extract-rec2020, extract-xyz-d50 (-x/-y/-z), extract-oklab --gamut-oklab-l/-a/-b, extract-oklch --gamut-oklch-l/-c/-h, extract-lab, extract-lch,
   extract-hsl --gamut-hsl-h/-s/-l, extract-hwb --gamut-hwb-h/-w/-b (hue 0 where it would be none), each an exact
   double too. */`,
    registers: [
      ...['p1', 'p2'].map((n) => ({ name: `--gamut--cx-${n}`, syntax: '<color>', initial: 'color(xyz 0 0 0 / 1)', pin: true })),
      ...regSpecs,
    ],
    steps: [
      ...sDecls,
      { name: '--gamut--cx-e', expr: eStep },
      { name: '--gamut--cx-flt', expr: fltStep },
      {
        name: '--gamut--cx-p1',
        expr: 'color(from color-mix(in xyz, color-mix(in xyz, var(--gamut--cx-flt,red), color(from var(--gamut--cx-s,red) xyz none none none / calc(1 - alpha)) 0%), var(--gamut--cx-s8x,red)) xyz x y z / 1)',
      },
      {
        name: '--gamut--cx-p2',
        expr: `color-mix(in xyz, color(from color-mix(in xyz, color(from var(--gamut--cx-e,red) xyz x 0 0 / none), color(from var(--gamut--cx-s,red) xyz none none none / calc(1 - alpha)) 0%) xyz calc(x * alpha) none none / 1), color(from var(--gamut-in) xyz none mod(round(alpha * ${P}), 1024) round(down, round(alpha * ${P}) / 1024, 1) / 1))`,
      },
      { name: '--gamut--cx-q1', expr: 'var(--gamut--cx-p1) xyz x y z' },
      { name: '--gamut--cx-q2', expr: 'var(--gamut--cx-p2) xyz x y z' },
      ...nhDecls.map((s) => ({ ...s, when: 'not-alpha' })),
      { name: '--gamut--cx-in', expr: nhPick('xyz', 'x y z'), when: 'not-alpha' },
      { name: '--gamut--cx-in', expr: 'var(--gamut-in)', when: 'alpha' },
    ],
    skipOutDecl: true,
    blocks: [
      {
        selector: ':is(.color-extract, .color-extract-read)',
        decls: [
          ...l8Decls,
          ...partsDecls,
        ],
        blocks: sharedSpaceRules,
      },
      ifBlock,
      noIfBlock,
    ],
  });
}
