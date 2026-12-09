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
  const B = +(process.env.EXTRACT_BITS ?? 1);
  if (!Number.isInteger(B) || B < 1 || B > 8) throw new Error(`EXTRACT_BITS: a whole number of bits, 1 to 8, not ${process.env.EXTRACT_BITS}`);
  const digitTest = (src, kw, j, w, space, isMsb) => {
    const unit = 2 ** j;
    const bit = j === 0 ? `mod(${kw}, 2)`
      : isMsb ? `calc(${kw} - ${unit - 1})`
        : `mod(round(down, ${kw} / ${unit}, 1), 2)`;
    const qSrc = src === '--gamut--cx-p1' ? '--gamut--cx-q1' : '--gamut--cx-q2';
    return `style(${src}:color(from var(${qSrc}) / ${bit}))`;
  };
  const digit = (name, src, kw, j, w, space, isMsb = false, scale = 1) => {
    const unit = 2 ** j, radix = 2 ** w;
    bitResets.push({ name: `--gamut--cx-b${name}`, expr: '0' });
    const ifBranches = [];
    for (let d = 1; d < radix; d++) {
      const val = String(d * unit * scale);
      if (w === 1) {
        const cond = digitTest(src, kw, j, w, space, isMsb);
        containerRules.push({
          at: `@container ${cond}`,
          decls: [{ name: `--gamut--cx-b${name}`, expr: val }],
        });
        ifBranches.push(`${cond}: ${val}`);
      } else {
        const replace = j === 0
          ? `calc(${kw} - mod(${kw}, ${radix}) + ${d})`
          : `calc(${kw} - mod(${kw}, ${unit * radix}) + mod(${kw}, ${unit}) + ${d * unit})`;
        const channels = ['x', 'y', 'z'].map((c) => (c === kw ? replace : c)).join(' ');
        const cond = `style(${src}:color(from var(${src}) ${space} ${channels} / 1))`;
        containerRules.push({
          at: `@container ${cond}`,
          decls: [{ name: `--gamut--cx-b${name}`, expr: val }],
        });
        ifBranches.push(`${cond}: ${val}`);
      }
    }
    return {
      varExpr: `var(--gamut--cx-b${name},0)`,
      ifExpr: `if(${ifBranches.join('; ')}; else: 0)`,
    };
  };
  const digitsRange = (prefix, src, kw, lo, hi, space = 'xyz', topIsMsb = true, scale = 1) => {
    const varTerms = [], ifTerms = [];
    for (let j = lo; j < hi; j += B) {
      const w = Math.min(B, hi - j);
      const d = digit(`${prefix}${j}`, src, kw, j, w, space, topIsMsb && j + w === hi, scale);
      varTerms.push(d.varExpr);
      ifTerms.push(d.ifExpr);
    }
    return { varSum: varTerms.join(' + '), ifSum: ifTerms.join(' + ') };
  };

  // Pack 95 extraction bits (3 x 25b rounded float17 XYZ + 19b alpha + 1b s8 flag) into TWO <color> registers:
  //   --gamut--cx-p1: (se_x + 256*ql5_x, se_y + 256*ql5_y, se_z + 256*ql5_z)  [13b each <= 8,191; low 8b = sRGB byte when s8 = 1]
  //   --gamut--cx-p2: (qh_x + 4096*a_lo6, qh_y + 4096*a_mid7, qh_z + 4096*a_hi6 + 262144*s8)  [18..19b each <= 524,287]
  const s8Cond = 'style(--gamut--cx-p2: color(from var(--gamut--cx-q2) / calc(z - 262143)))';
  const S8 = ['r', 'g', 'b'];
  const mul = (M, v) => M.map((r) => `(${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')})`);
  // Factored common-denominator matrix rows: `(n0*v0 + n1*v1 + n2*v2) / d` (exact to < 1e-15 in f64 & < 1e-6 in Firefox f32)
  const mulDiv = (rows, v) => rows.map(([r, d]) => `((${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')}) / ${d})`);
  const expAll = (c) => `sign(var(--gamut--cx-E${c},0)) * (1 - 2 * var(--gamut--cx-sg${c},0)) * pow(2, var(--gamut--cx-E${c},0) - 64)`;
  const X24 = ['x', 'y', 'z'].map((c) => `(${expAll(c)} * (1 + (var(--gamut--cx-qh${c},0) * 2048 + var(--gamut--cx-ql${c},0)) / 8388608))`);
  const l8Decls = S8.map((c) => {
    const n = `var(--gamut--cx-8${c},0)`;
    return { name: `--gamut--cx-e8${c}`, expr: `max(0, min(${n}, 10.314300250662363) / 3294.6 + pow((max(${n}, 10.314300250662363) + 14.025) / 269.025, 2.4) - 0.0031306684425005658)` };
  });
  const SRGB_XYZ_D = [
    [[506752, 439405, 221777.5], 1228815],
    [[87098, 292936.6666666667, 29570.333333333332], 409605],
    [[7918, 48822.777777777774, 389342.72222222225], 409605],
  ];
  const SRGB_XYZ = [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]];
  const xyz8Raw = mul(SRGB_XYZ, S8.map((c) => `var(--gamut--cx-e8${c},0)`));
  void SRGB_XYZ_D;

  // Pack the 18 upper qh bits (6 bits x 3 channels = hx + 64*hy + 4096*hz <= 262,143 < 10^6) into 1 <number> register
  // so repeated XYZ -> LMS -> OKLab reads never re-expand 18 bit branches (cuts analysis.css varBytes 64,889 -> ~42 KB).
  reg('--gamut--cx-qhi', '<number>', false, 0);
  const qhHiVar = [], qhHiIf = [];
  const qhiScales = { x: 1 / 64, y: 1, z: 64 };
  const qhiUnpack = {
    x: '64 * mod(var(--gamut--cx-qhi), 64)',
    y: '64 * mod(round(down, var(--gamut--cx-qhi) / 64, 1), 64)',
    z: '64 * round(down, var(--gamut--cx-qhi) / 4096, 1)',
  };
  for (const c of ['x', 'y', 'z']) {
    reg(`--gamut--cx-p2${c}`, '<number>', false, 0);
    const seBits = digitsRange(`${c}s`, '--gamut--cx-p1', c, 0, 8, 'xyz', false, 1);
    const qhLo = digitsRange(`${c}h`, '--gamut--cx-p2', c, 0, 6, 'xyz', false, 8192);
    const qhHi = digitsRange(`${c}h`, '--gamut--cx-p2', c, 6, 12, 'xyz', false, qhiScales[c]);
    const qlBits = digitsRange(`${c}l`, '--gamut--cx-p1', c, 8, 13, 'xyz', true, 1);
    qhHiVar.push(qhHi.varSum);
    qhHiIf.push(qhHi.ifSum);
    const unpackCommon = [
      { name: `--gamut--cx-E${c}`, expr: `mod(var(--gamut--cx-p2${c}), 128)` },
      { name: `--gamut--cx-sg${c}`, expr: `mod(round(down, var(--gamut--cx-p2${c}) / 128, 1), 2)` },
      { name: `--gamut--cx-ql${c}`, expr: `calc(64 * mod(round(down, var(--gamut--cx-p2${c}) / 256, 1), 32))` },
      { name: `--gamut--cx-qh${c}`, expr: `calc(round(down, var(--gamut--cx-p2${c}) / 8192, 1) + ${qhiUnpack[c]})` },
    ];
    readNoIf.push(
      { name: `--gamut--cx-p2${c}`, expr: `calc(${seBits.varSum} + ${qlBits.varSum} + ${qhLo.varSum})` },
      ...unpackCommon,
    );
    readIf.push(
      { name: `--gamut--cx-p2${c}`, expr: `calc(${seBits.ifSum} + ${qlBits.ifSum} + ${qhLo.ifSum})` },
      ...unpackCommon,
    );
  }
  readNoIf.push({ name: '--gamut--cx-qhi', expr: `calc(${qhHiVar.join(' + ')})` });
  readIf.push({ name: '--gamut--cx-qhi', expr: `calc(${qhHiIf.join(' + ')})` });
  const al0Bits = digitsRange('a0', '--gamut--cx-p2', 'x', 12, 18, 'xyz', true, 1 / 4096);
  const al1Bits = digitsRange('a1', '--gamut--cx-p2', 'y', 12, 19, 'xyz', true, 1 / 64);
  const al2Bits = digitsRange('a2', '--gamut--cx-p2', 'z', 12, 18, 'xyz', false, 2);
  readNoIf.push(
    { name: '--gamut-alpha', expr: `calc((${al0Bits.varSum} + ${al1Bits.varSum} + ${al2Bits.varSum}) / ${P})` },
    ...['x', 'y', 'z'].map((c) => ({ name: `--gamut--cx-x0${c}`, expr: `var(--gamut--cx-xf${c},0)` })),
    ...['x', 'y', 'z'].map((c) => ({ name: `--gamut-${c}`, expr: `calc(var(--gamut--cx-x0${c},0))` })),
  );
  readIf.push(
    { name: '--gamut-alpha', expr: `calc((${al0Bits.ifSum} + ${al1Bits.ifSum} + ${al2Bits.ifSum}) / ${P})` },
    { name: '--gamut--cx-s8', expr: `if(${s8Cond}: 1; else: 0)` },
    ...['x', 'y', 'z'].map((c, i) => ({ name: `--gamut--cx-8${S8[i]}`, expr: `mod(var(--gamut--cx-p2${c}), 256)` })),
    ...['x', 'y', 'z'].map((c) => ({
      name: `--gamut--cx-x0${c}`,
      expr: `if(style(--gamut--cx-s8: 1): var(--gamut--cx-x8${c},0); else: var(--gamut--cx-xf${c},0))`,
    })),
    ...['x', 'y', 'z'].map((c) => ({ name: `--gamut-${c}`, expr: `calc(var(--gamut--cx-x0${c},0))` })),
  );

  // 8-bit sRGB detection (exact 0..255 bytes in --gamut--cx-s; s8 flag in alpha)
  const s8Flag = `max(0, sign(0.0001 - max(${S8.map((c) => `abs(${c} * 255 - round(${c} * 255)), abs(${c} - 0.5) - 0.5`).join(', ')})))`;
  const sDecls = [
    { name: '--gamut--cx-s', expr: `color(from var(--gamut--cx-in,red) srgb ${S8.map((c) => `clamp(0, round(${c} * 255), 255)`).join(' ')} / ${s8Flag})` },
  ];

  // Continuous join at exact intersection x = 0.003130668442500563 (12.92 * x === 1.055 * x^(5/12) - 0.055)
  const gamExp = (v) => `(sign(${v}) * (12.92 * min(abs(${v}), 0.003130668442500563) + 1.055 * pow(max(0.003130668442500563, abs(${v})), 5 / 12) - 0.09544823627710727))`;
  const hue = (b, a) => `mod(atan2(${b}, ${a}) / 1deg + 360, 360)`;
  // Factored rational matrices (exact Color 4 constants, every numerator/denominator < 2^24 for Firefox f32)
  const LIN_SRGB = [[[25662, -12173, -3948], 7918], [[-851781, 1648619, 36519], 878810], [[705, -2585, 13395], 12673]];
  const LIN_P3 = [[[892248, -333277, -144102], 357830], [[-29704, 63121, 846], 35810], [[23688, -50337, 632338], 660830]];
  const LIN_2020 = [[[307574.11, -63725.89, -45395.89], 179171], [[-197659.91, 479257.59, 4675.09], 296482], [[7925.61, -19216.89, 423288.11], 449301.25]];
  const LIN_A98 = [[1829569 / 896150, -506331 / 896150, -308931 / 896150], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], [16779 / 1248040, -147721 / 1248040, 1266979 / 1248040]];
  const TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
  const TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const D65_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
  const D50 = ['(3457 / 3585)', 1, '(2958 / 3585)'];
  const LIN_PROPHOTO = [[1.3457868816472, -0.25557208737979, -0.051101864975545], [-0.5446307051249, 1.5082477428451, 0.020527447436421], [0, 0, 1.2119675456389]];
  const expPow = (v, p) => `(sign(${v}) * pow(max(1e-30, abs(${v})), ${p}))`;
  const gamPro = (v) => `(sign(${v}) * (pow(max(1 / 512, abs(${v})), 5 / 9) + 16 * min(1 / 512, abs(${v})) - 1 / 32))`;

  const subSel = (cs) => (cs.length === 1 ? `&.extract-${cs[0]}` : `&:is(${cs.map((c) => `.extract-${c}`).join(', ')})`);
  const srgbSub = subSel(['srgb', 'hsl', 'hwb']);
  const srgbLinSub = subSel(['srgb', 'srgb-linear', 'hsl', 'hwb']);
  const hslHwbSub = subSel(['hsl', 'hwb']);

  const X = ['var(--gamut--cx-x0x,0)', 'var(--gamut--cx-x0y,0)', 'var(--gamut--cx-x0z,0)'];
  const XF = ['var(--gamut--cx-xfx,0)', 'var(--gamut--cx-xfy,0)', 'var(--gamut--cx-xfz,0)'];
  const linRaw = mulDiv(LIN_SRGB, XF);
  const SL = ['var(--gamut--cx-slr,0)', 'var(--gamut--cx-slg,0)', 'var(--gamut--cx-slb,0)'];
  const lin = ['var(--gamut-srgb-linear-r)', 'var(--gamut-srgb-linear-g)', 'var(--gamut-srgb-linear-b)'];
  const rgb = ['var(--gamut-srgb-r)', 'var(--gamut-srgb-g)', 'var(--gamut-srgb-b)'];
  const [rc, gc, bc] = ['var(--gamut--cx-hr,0)', rgb[1], rgb[2]];
  const mx = 'var(--gamut--cx-mx,0)', mn = 'var(--gamut--cx-mn,0)';
  // Exact 1-register branch flags (hf: 0..87 = dR + 2*dB + 4*hasD + 8*(kMx+1) + 32*(kMn+1)):
  // gam() is strictly monotone so dR/dB/hasD compare linear lr/lg/lb; kMx/kMn in {-1,0,+1} classify linear vs gamma
  // branch with 1 read of lmx/lmn each, cutting mx/mn var expansion 3x while preserving full double precision.
  reg('--gamut--cx-hf', '<number>', false, 0);
  const dR = 'var(--gamut--cx-dr,0)', dB = 'var(--gamut--cx-dg,0)';
  const hasD = 'mod(round(down, var(--gamut--cx-hf) / 4, 1), 2)';
  const turn = `max(0, sign(abs(${mx} + ${mn} - 1) - 1))`;
  const gam1 = (v, k) => {
    const a = `abs(${k})`, s = `(${k} + 1 - ${a})`;
    return `(${s} * ((12.92 - 11.865 * ${a}) * (pow(${s} * ${v} + (1 - ${a}) * 0.0078125, 1 - ${a} * 7 / 12) - (1 - ${a}) * 0.0078125) - 0.055 * ${a}))`;
  };
  const hNum = `((2 * ${dB} - ${dR}) * ${rc} + (1 - ${dR} - ${dB}) * ${gc} + (2 * ${dR} - 1 - ${dB}) * ${bc})`;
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
  const proRaw = mul(LIN_PROPHOTO, d50);
  const proLin = ['var(--gamut--cx-prr,0)', 'var(--gamut--cx-prg,0)', 'var(--gamut--cx-prb,0)'];
  const t = d50.map((n, i) => (D50[i] === 1 ? `${n}` : `(${n} / ${D50[i]})`));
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
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-a9${c}`, expr: `calc(${a98Raw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-a98-rgb-${c}`, expr: `calc(${expPow(a98Lin[i], '256 / 563')})` })),
      ],
    },
    {
      selector: subSel(['rec2020']),
      decls: [
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-r2${c}`, expr: `calc(${r20Raw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-rec2020-${c}`, expr: `calc(${expPow(r20Lin[i], '5 / 12')})` })),
      ],
    },
    {
      selector: srgbLinSub,
      decls: [
        ...S8.map((c, i) => ({ name: `--gamut--cx-sl${c}`, expr: `calc(${linRaw[i]})` })),
        ...S8.map((c) => ({ name: `--gamut-srgb-linear-${c}`, expr: `var(--gamut--cx-sl${c},0)` })),
      ],
    },
    {
      selector: srgbSub,
      decls: [
        ...S8.map((c, i) => ({ name: `--gamut--cx-sg${c}`, expr: `calc(${gamExp(SL[i])})` })),
        ...S8.map((c) => ({ name: `--gamut-srgb-${c}`, expr: `var(--gamut--cx-sg${c},0)` })),
      ],
    },
    {
      selector: subSel(['display-p3']),
      decls: [
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-p3${c}`, expr: `calc(${p3Raw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-display-p3-${c}`, expr: `calc(${gamExp(p3Lin[i])})` })),
      ],
    },
    {
      selector: hslHwbSub,
      decls: [
        { name: '--gamut--cx-lmx', expr: `max(${SL[0]}, ${SL[1]}, ${SL[2]})` },
        { name: '--gamut--cx-lmn', expr: `min(${SL[0]}, ${SL[1]}, ${SL[2]})` },
        { name: '--gamut--cx-hf', expr: `calc(max(0, sign(max(${lin[1]}, ${lin[2]}) - ${lin[0]})) + 2 * max(0, sign(${lin[2]} - max(${lin[0]}, ${lin[1]}))) + 4 * sign(max(${lin[0]}, ${lin[1]}, ${lin[2]}) - min(${lin[0]}, ${lin[1]}, ${lin[2]})) + 8 * (sign(round(to-zero, var(--gamut--cx-lmx,0) / 0.0031308, 1)) + 1) + 32 * (sign(round(to-zero, var(--gamut--cx-lmn,0) / 0.0031308, 1)) + 1) + 128 * (sign(round(to-zero, ${SL[0]} / 0.0031308, 1)) + 1))` },
        { name: '--gamut--cx-kmx', expr: 'calc(mod(round(down, var(--gamut--cx-hf) / 8, 1), 4) - 1)' },
        { name: '--gamut--cx-kmn', expr: 'calc(mod(round(down, var(--gamut--cx-hf) / 32, 1), 4) - 1)' },
        { name: '--gamut--cx-kr', expr: 'calc(round(down, var(--gamut--cx-hf) / 128, 1) - 1)' },
        { name: '--gamut--cx-h1r', expr: `calc(${gam1(SL[0], 'var(--gamut--cx-kr,0)')})` },
        { name: '--gamut--cx-hr', expr: 'var(--gamut--cx-h1r,0)' },
        { name: '--gamut--cx-mgx', expr: `calc(${gam1('var(--gamut--cx-lmx,0)', 'var(--gamut--cx-kmx,0)')})` },
        { name: '--gamut--cx-mgn', expr: `calc(${gam1('var(--gamut--cx-lmn,0)', 'var(--gamut--cx-kmn,0)')})` },
        { name: '--gamut--cx-mx', expr: 'var(--gamut--cx-mgx,0)' },
        { name: '--gamut--cx-mn', expr: 'var(--gamut--cx-mgn,0)' },
        { name: '--gamut--cx-dr', expr: 'mod(var(--gamut--cx-hf), 2)' },
        { name: '--gamut--cx-dg', expr: 'mod(round(down, var(--gamut--cx-hf) / 2, 1), 2)' },
        { name: '--gamut--cx-h6', expr: `calc(${h6})` },
      ],
    },
    {
      selector: subSel(['xyz-d50', 'prophoto-rgb', 'lab', 'lch']),
      decls: ['x', 'y', 'z'].map((c, i) => ({ name: `--gamut-xyz-d50-${c}`, expr: `calc(${d50Raw[i]})` })),
    },
    {
      selector: subSel(['prophoto-rgb']),
      decls: [
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-pr${c}`, expr: `calc(${proRaw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-prophoto-rgb-${c}`, expr: `calc(${gamPro(proLin[i])})` })),
      ],
    },
    {
      selector: subSel(['lab', 'lch']),
      decls: [
        ...['x', 'y', 'z'].map((c, i) => ({ name: `--gamut--cx-f${c}`, expr: `calc(${fRaw[i]})` })),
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

  // Chrome same-element + child-compatible 8-bit sRGB overrides via if() (0 @container!)
  const ifBlock = {
    at: IF_SUPPORTS,
    rules: [
      {
        selector: '.color-extract',
        decls: readIf,
      },
      {
        selector: ':is(.color-extract, .color-extract-read)',
        blocks: [
          {
            selector: subSel(['srgb-linear', 'hsl', 'hwb']),
            decls: S8.map((c) => ({
              name: `--gamut-srgb-linear-${c}`,
              expr: `if(style(--gamut--cx-s8: 1): var(--gamut--cx-e8${c},0); else: var(--gamut--cx-sl${c},0))`,
            })),
          },
          {
            selector: srgbSub,
            decls: S8.map((c) => ({
              name: `--gamut-srgb-${c}`,
              expr: `if(style(--gamut--cx-s8: 1): calc(var(--gamut--cx-8${c},0) / 255); else: var(--gamut--cx-sg${c},0))`,
            })),
          },
          {
            selector: hslHwbSub,
            decls: [
              { name: '--gamut--cx-hr', expr: 'if(style(--gamut--cx-s8: 1): calc(var(--gamut--cx-8r,0) / 255); else: var(--gamut--cx-h1r,0))' },
              { name: '--gamut--cx-mx', expr: `if(style(--gamut--cx-s8: 1): calc(max(var(--gamut--cx-8r,0), var(--gamut--cx-8g,0), var(--gamut--cx-8b,0)) / 255); else: var(--gamut--cx-mgx,0))` },
              { name: '--gamut--cx-mn', expr: `if(style(--gamut--cx-s8: 1): calc(min(var(--gamut--cx-8r,0), var(--gamut--cx-8g,0), var(--gamut--cx-8b,0)) / 255); else: var(--gamut--cx-mgn,0))` },
            ],
          },
        ],
      },
    ],
  };

  // WebKit & Firefox @container fallback on .color-extract-read
  const noIfBlock = {
    at: NOT_IF_SUPPORTS,
    rules: [
      {
        selector: '.color-extract-read',
        decls: [
          ...S8.map((c) => ({ name: `--gamut--cx-8${c}`, expr: '0' })),
          ...bitResets,
          ...readNoIf,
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
            decls: [
              ...['x', 'y', 'z'].map((c, i) => ({ name: `--gamut--cx-8${S8[i]}`, expr: `mod(var(--gamut--cx-p2${c}), 256)` })),
              ...['x', 'y', 'z'].map((c) => ({ name: `--gamut--cx-x0${c}`, expr: `var(--gamut--cx-x8${c},0)` })),
            ],
          },
          {
            selector: '.color-extract-read:is(.extract-srgb-linear, .extract-hsl, .extract-hwb)',
            decls: S8.map((c) => ({ name: `--gamut-srgb-linear-${c}`, expr: `var(--gamut--cx-e8${c},0)` })),
          },
          {
            selector: '.color-extract-read:is(.extract-srgb, .extract-hsl, .extract-hwb)',
            decls: S8.map((c) => ({ name: `--gamut-srgb-${c}`, expr: `calc(var(--gamut--cx-8${c},0) / 255)` })),
          },
          {
            selector: '.color-extract-read:is(.extract-hsl, .extract-hwb)',
            decls: [
              { name: '--gamut--cx-hr', expr: 'calc(var(--gamut--cx-8r,0) / 255)' },
              { name: '--gamut--cx-mx', expr: 'calc(max(var(--gamut--cx-8r,0), var(--gamut--cx-8g,0), var(--gamut--cx-8b,0)) / 255)' },
              { name: '--gamut--cx-mn', expr: 'calc(min(var(--gamut--cx-8r,0), var(--gamut--cx-8g,0), var(--gamut--cx-8b,0)) / 255)' },
            ],
          },
        ],
      },
    ],
  };

  // Staged 4-step per-channel float17 decomposition (x=se, y=qh, z=ql5) in one color: stages 2..4 are shared across x/y/z
  const hi = 'clamp(0, sign(z - 2) + 1, 1)', lo = 'clamp(0, sign(1 - z), 1)';
  const packMacros = [
    { name: '--gamut--cx-f2', expr: 'x y calc(abs(x) * pow(2, -1 * y)) / 1' },
    { name: '--gamut--cx-f3', expr: `calc(clamp(0, round(nearest, (z * (1 - 0.5 * ${hi} + ${lo}) - 1) * 131072, 1), 131071)) calc(clamp(0, sign(-1 * x), 1) * 128 + (clamp(-63, y + ${hi} - ${lo}, 63) + 64) * clamp(0, sign(abs(x) - 1.0842e-19) + 1, 1)) 0 / 1` },
    { name: '--gamut--cx-f4', expr: 'y calc(round(down, x / 32, 1)) calc(mod(x, 32)) / 1' },
    { name: '--gamut--cx-q8', expr: 'calc(alpha * (round(y * 180657) * 1024 + 512)) none none / 1' },
    { name: '--gamut--cx-pc', expr: 'calc(round(2 * x) + clamp(0, sign(x - 200), 1) * (round(down, (x - 256) / 512, 1) - round(2 * x))) y z / 1' },
  ];
  const packFloat = (kw) => `color(from color(from color(from color(from var(--gamut--cx-in,red) xyz ${kw} calc(round(nearest, log(max(abs(${kw}), 1e-30), 2), 1)) 0 / 1) xyz var(--gamut--cx-f2,0)) xyz var(--gamut--cx-f3,0)) xyz var(--gamut--cx-f4,0))`;
  const scToeOf = (sc) => `color(from var(--gamut--cx-s,red) srgb 0 calc(${sc} * 0.0001) 0 / alpha)`;
  const packChan = (kw) => `color(from color-mix(in xyz, var(--gamut--cx-pf${kw},red), color(from var(--gamut--cx-t${kw},red) xyz var(--gamut--cx-q8,0))) xyz var(--gamut--cx-pc,0))`;
  // Compact 0-@property WebKit Q3 none-hue bypass
  const nhDecls = [
    { name: '--gamut--cxn-a', expr: 'oklch(from var(--gamut-in) l c calc(h) / 1)' },
    { name: '--gamut--cxn-b', expr: 'lch(from var(--gamut-in) l c calc(h))' },
    { name: '--gamut--cxn-g', expr: 'color-mix(in oklch, color-mix(in oklch, oklch(from color(from var(--gamut-in) xyz x y z) c none none / none), oklch(from var(--gamut--cxn-a,red) none c none / none)), oklch(from var(--gamut--cxn-b,red) none none c / none))' },
    { name: '--gamut--cxn-h', expr: 'color-mix(in xyz, color-mix(in xyz, color(from var(--gamut--cxn-a,red) xyz x y z / none), oklch(from var(--gamut--cxn-g,red) none none none / min(1, sign(c - h) + 1)) 0%), color-mix(in xyz, color(from var(--gamut--cxn-b,red) xyz x y z / none), oklch(from var(--gamut--cxn-g,red) none none none / max(0, sign(h - c))) 0%))' },
    { name: '--gamut--cxn-o', expr: 'oklch(from var(--gamut--cxn-g,red) none none none / max(0, sign(min(0.001, max(c, h) - 0.001) - l)))' },
    { name: '--gamut--cxn-x', expr: 'oklch(from var(--gamut--cxn-o,red) none none none / calc(1 - alpha))' },
  ];
  const nhPick = (space, kw) => `color-mix(in ${space}, color-mix(in ${space}, color(from var(--gamut-in) ${space} ${kw} / none), var(--gamut--cxn-x,red) 0%), color-mix(in ${space}, color(from var(--gamut--cxn-h,red) ${space} ${kw} / none), var(--gamut--cxn-o,red) 0%))`;
  return compilePartClass({
    name: 'color-extract',
    doc: `/* color-extract() (resolved for CSS Color in #6937, not yet in a draft): a color's channels as numbers; #6937 and #5782 (the getters:
   red(), hue(), lightness() and the rest). .color-extract: In: --gamut-in. On Chrome (CSS if()), Out is published directly on
   .color-extract itself (no child needed) and inherited by descendants; on WebKit and Firefox its child .color-extract-read
   publishes Out via @container style(): --gamut-x, --gamut-y, --gamut-z
   (xyz-d65, white's Y 1; 17-bit rounded mantissa + 7-bit exponent + sign, any size from 2^-63 to 2^63, so HDR colors too)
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
      ...packMacros,
      ...['x', 'y', 'z'].flatMap((c, i) => [
        { name: `--gamut--cx-pf${c}`, expr: packFloat(c) },
        { name: `--gamut--cx-t${c}`, expr: scToeOf(S8[i]) },
      ]),
      ...sDecls,
      ...['x', 'y', 'z'].map((c) => ({ name: `--gamut--cx-pc${c}`, expr: packChan(c) })),
      {
        name: '--gamut--cx-p1',
        expr: 'color-mix(in xyz, color(from var(--gamut--cx-pcx,red) xyz calc(x + 256 * z) none none / 1), color-mix(in xyz, color(from var(--gamut--cx-pcy,red) xyz none calc(x + 256 * z) none / 1), color(from var(--gamut--cx-pcz,red) xyz none none calc(x + 256 * z) / 1)))',
      },
      {
        name: '--gamut--cx-qh',
        expr: 'color-mix(in xyz, color(from var(--gamut--cx-pcx,red) xyz y none none / 1), color-mix(in xyz, color(from var(--gamut--cx-pcy,red) xyz none y none / 1), color(from var(--gamut--cx-pcz,red) xyz none none y / 1)))',
      },
      {
        name: '--gamut--cx-na',
        expr: `color(from var(--gamut-in) xyz round(alpha * ${P}) 0 0 / 1)`,
      },
      {
        name: '--gamut--cx-as8',
        expr: 'color-mix(in xyz, color(from var(--gamut--cx-na,red) xyz calc(4096 * mod(x, 64)) calc(4096 * mod(round(down, x / 64, 1), 128)) none / 1), color(from color-mix(in xyz, color(from var(--gamut--cx-na,red) xyz calc(4096 * round(down, x / 8192, 1)) none none / 1), color(from var(--gamut--cx-s,red) xyz none calc(262144 * alpha) none / 1)) xyz none none calc(x + y) / 1))',
      },
      {
        name: '--gamut--cx-p2',
        expr: 'color(from color-mix(in xyz, var(--gamut--cx-qh,red), var(--gamut--cx-as8,red)) xyz calc(2 * x) calc(2 * y) calc(2 * z) / 1)',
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
          ...X24.map((e, i) => ({ name: `--gamut--cx-xf${'xyz'[i]}`, expr: `calc(${e})` })),
          ...xyz8Raw.map((e, i) => ({ name: `--gamut--cx-x8${'xyz'[i]}`, expr: `calc(${e})` })),
        ],
        blocks: sharedSpaceRules,
      },
      ifBlock,
      noIfBlock,
    ],
  });
}
