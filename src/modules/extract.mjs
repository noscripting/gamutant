// .color-extract: a color's channels in any space as numbers, CSS Color 4's conversions on registered properties.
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
// Register the four packed colors once. A child tests their base-four digits with style() and
// reconstructs XYZ and alpha. All thirteen output spaces share the same extraction.
export function extractPart() {
  const seenReg = new Set(), regSpecs = [];
  const reg = (name, syntax, inherits, initial) => {
    if (seenReg.has(name)) return;
    seenReg.add(name);
    regSpecs.push({ name, syntax, inherits, initial: String(initial) });
  };
  // a channel's parts (FLOAT, above), kept in three colors of whole numbers under 4096, since a registered color reaches
  // var() at 6 significant digits
  // alpha: 19 bits over [0, 1] (0 and 1 exact, worst rounding 0.5 / 524287 = 9.54e-7 < 1e-6)
  const P = 2 ** 19 - 1, NA = `round(alpha * ${P})`;
  const containerRules = [], read = [], readNoIf = [];
  // Each style query replaces one digit of its packed color. Equality means the digit was
  // already that value. EXTRACT_BITS sets how many bits each digit carries.
  const B = +(process.env.EXTRACT_BITS ?? 1);
  if (!Number.isInteger(B) || B < 1 || B > 8) throw new Error(`EXTRACT_BITS: a whole number of bits, 1 to 8, not ${process.env.EXTRACT_BITS}`);
  const digitTest = (src, kw, j, w, space, isMsb) => {
    const unit = 2 ** j;
    const bit = j === 0 ? `mod(${kw}, 2)`
      : isMsb ? `calc(${kw} - ${unit - 1})`
        : `calc(mod(${kw}, ${unit * 2}) - ${unit - 1})`;
    return `style(${src}:color(from var(${src}) ${space} x y z / ${bit}))`;
  };
  const digit = (name, src, kw, j, w, space, isMsb = false, scale = 1) => {
    // The packed register has three exact integers and alpha = 1 (including initial-value).
    // Replacing alpha with the 0/1 bit (or replacing one multi-bit digit) matches the original color iff that bit/digit matches.
    const unit = 2 ** j, radix = 2 ** w;
    for (let d = 1; d < radix; d++) {
      if (w === 1) {
        containerRules.push({
          at: `@container ${digitTest(src, kw, j, w, space, isMsb)}`,
          decls: [{ name: `--gamut--cx-b${name}`, expr: String(unit * scale) }],
        });
      } else {
        const replace = j === 0
          ? `calc(${kw} - mod(${kw}, ${radix}) + ${d})`
          : `calc(${kw} - mod(${kw}, ${unit * radix}) + mod(${kw}, ${unit}) + ${d * unit})`;
        const channels = ['x', 'y', 'z'].map(c => c === kw ? replace : c).join(' ');
        containerRules.push({
          at: `@container style(${src}:color(from var(${src}) ${space} ${channels} / 1))`,
          decls: [{ name: `--gamut--cx-b${name}`, expr: String(d * unit * scale) }],
        });
      }
    }
    return `var(--gamut--cx-b${name}, 0)`;
  };
  const digits = (prefix, src, kw, bits, space = 'xyz', topIsMsb = true, scale = 1) => {
    const terms = [];
    for (let j = 0; j < bits; j += B) {
      const w = Math.min(B, bits - j);
      terms.push(digit(`${prefix}${j}`, src, kw, j, w, space, topIsMsb && j + w === bits, scale));
    }
    return terms.join(' + ');
  };
  const digitsRange = (prefix, src, kw, lo, hi, space = 'xyz', topIsMsb = true, scale = 1) => {
    const terms = [];
    for (let j = lo; j < hi; j += B) {
      const w = Math.min(B, hi - j);
      terms.push(digit(`${prefix}${j}`, src, kw, j, w, space, topIsMsb && j + w === hi, scale));
    }
    return terms.join(' + ');
  };
  // Pack 95 extraction bits (3 x 25b rounded float17 XYZ + 19b alpha + 1b s8 flag) into TWO <color> registers
  // (exact Shannon floor for 3-engine tolN=1e-5, tolA=1e-6, exact 8-bit sRGB):
  //   --gamut--cx-p1: (se_x + 256*ql5_x, se_y + 256*ql5_y, se_z + 256*ql5_z)  [13b each <= 8,191; low 8b = sRGB byte when s8 = 1]
  //   --gamut--cx-p2: (qh_x + 4096*a_lo6, qh_y + 4096*a_mid7, qh_z + 4096*a_hi6 + 262144*s8)  [18..19b each <= 524,287]
  // Readback packs all 75 channel bits into 5 exact <number> registers:
  //   p2{x,y,z} = se + 256 * ql5 (13b each), qa = qhx + 4096 * qhy_lo6 (18b), qb = qhz + 4096 * qhy_hi6 (18b).
  const qhBits = {};
  for (const c of ['x', 'y', 'z']) {
    reg(`--gamut--cx-p2${c}`, '<number>', false, 0);
    const seBits = digitsRange(`${c}s`, '--gamut--cx-p1', c, 0, 8, 'xyz', false, 1);
    const qhLo = digitsRange(`${c}h`, '--gamut--cx-p2', c, 0, 6, 'xyz', false, 8192);
    qhBits[c] = digitsRange(`${c}h`, '--gamut--cx-p2', c, 6, 12, 'xyz', false, 1);
    const qlBits = digitsRange(`${c}l`, '--gamut--cx-p1', c, 8, 13, 'xyz', true, 1);
    readNoIf.push(
      { name: `--gamut--cx-p2${c}`, expr: `calc(${seBits} + ${qlBits} + ${qhLo})` },
      { name: `--gamut--cx-E${c}`, expr: `mod(var(--gamut--cx-p2${c}), 128)` },
      { name: `--gamut--cx-sg${c}`, expr: `mod(round(down, var(--gamut--cx-p2${c}) / 128, 1), 2)` },
      { name: `--gamut--cx-ql${c}`, expr: `calc(64 * mod(round(down, var(--gamut--cx-p2${c}) / 256, 1), 32))` },
      { name: `--gamut--cx-qh${c}`, expr: `calc(round(down, var(--gamut--cx-p2${c}) / 8192, 1) + ${qhBits[c]})` },
    );
  }
  const al0Bits = digitsRange('a0', '--gamut--cx-p2', 'x', 12, 18, 'xyz', true, 1 / 4096);
  const al1Bits = digitsRange('a1', '--gamut--cx-p2', 'y', 12, 19, 'xyz', true, 1 / 64);
  const al2Bits = digitsRange('a2', '--gamut--cx-p2', 'z', 12, 18, 'xyz', false, 2);
  readNoIf.push(
    { name: '--gamut-alpha', expr: `calc((${al0Bits} + ${al1Bits} + ${al2Bits}) / ${P})` },
  );
  // 8-bit sRGB: Chrome converts a hex, rgb() or named color to xyz-d65 up to 1.6e-4 off, but holds it in srgb exactly

  // (1 when every channel is within 1e-4 of a 255th in [0, 1], else 0) in alpha; packChan() multiplexes r, g, b onto
  // the 8-bit z slot of --gamut--cx-p{x,y,z} (decoded into --gamut--cx-S{x,y,z}) whenever s8 = 1, saving 15 @property
  // registrations and 36 @container rules (se and 8-bit sRGB are mutually exclusive on .color-extract-read).
  const S8 = ['r', 'g', 'b'];
  const s8Flag = `max(0, sign(0.0001 - max(${S8.map((c) => `abs(${c} * 255 - round(${c} * 255)), abs(${c} - 0.5) - 0.5`).join(', ')})))`;
  const sDecls = [
    { name: '--gamut--cx-s', expr: `color(from var(--gamut--cx-in-s,red) srgb ${S8.map((c) => `clamp(0, round(${c} * 255), 255)`).join(' ')} / ${s8Flag})` },
  ];
  // the numbers' spaces, from x, y, z (raw expressions, so each output is one calc() in doubles)
  const expAll = (c) => `sign(var(--gamut--cx-E${c},0)) * (1 - 2 * var(--gamut--cx-sg${c},0)) * pow(2, var(--gamut--cx-E${c},0) - 64)`;
  const X24 = ['x', 'y', 'z'].map((c) => `(${expAll(c)} * (1 + (var(--gamut--cx-qh${c},0) * 2048 + var(--gamut--cx-ql${c},0)) / 8388608))`);
  // 8-bit sRGB linear light via exact native pow((n + 14.025) / 269.025, 2.4) (strictly positive base >= 0.052 -> exact across all 3 engines + CSSMATH).
  const l8Decls = S8.map((c) => {
    const n = `var(--gamut--cx-8${c},0)`;
    return { name: `--gamut--cx-e8${c}`, expr: `calc(clamp(0, 11 - ${n}, 1) * ${n} / 3294.6 + clamp(0, ${n} - 10, 1) * pow((${n} + 14.025) / 269.025, 2.4))` };
  });
  // a matrix's zero terms left out and its ones written as the value alone
  const mul = (M, v) => M.map((r) => `(${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')})`);
  // Continuous join at exact intersection x = 0.003130668442500563 (12.92 * x === 1.055 * x^(5/12) - 0.055)
  const gamExp = (v) => `(sign(${v}) * (12.92 * min(abs(${v}), 0.003130668442500563) + 1.055 * pow(max(0.003130668442500563, abs(${v})), 5 / 12) - 0.09544823627710727))`;
  const hue = (b, a) => `mod(atan2(${b}, ${a}) / 1deg + 360, 360)`;
  const LIN_SRGB = [['25662 / 7918', '-12173 / 7918', '-3948 / 7918'], ['-851781 / 878810', '1648619 / 878810', '36519 / 878810'], ['705 / 12673', '-2585 / 12673', '13395 / 12673']];
  const LIN_P3 = [['892248 / 357830', '-333277 / 357830', '-144102 / 357830'], ['-29704 / 35810', '63121 / 35810', '846 / 35810'], ['23688 / 660830', '-50337 / 660830', '632338 / 660830']];
  const TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
  const TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const D65_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
  const D50 = ['(3457 / 3585)', 1, '(2958 / 3585)'];
  // Keep every numerator/denominator < 2^24 (exact in Firefox f32) via /100 common scaling.
  const LIN_2020 = [['307574.11 / 179171', '-63725.89 / 179171', '-45395.89 / 179171'], ['-197659.91 / 296482', '479257.59 / 296482', '4675.09 / 296482'], ['7925.61 / 449301.25', '-19216.89 / 449301.25', '423288.11 / 449301.25']];
  const LIN_A98 = [[1829569 / 896150, -506331 / 896150, -308931 / 896150], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], [16779 / 1248040, -147721 / 1248040, 1266979 / 1248040]];
  const LIN_PROPHOTO = [[1.3457868816472, -0.25557208737979, -0.051101864975545], [-0.5446307051249, 1.5082477428451, 0.020527447436421], [0, 0, 1.2119675456389]];
  // the spec's other transfer curves, extended past 0 by sign: rec2020 (BT.1886, 2.4), a98-rgb, prophoto-rgb (linear below 1/512)
  const expPow = (v, p) => `(sign(${v}) * pow(max(1e-30, abs(${v})), ${p}))`;
  // Continuous join at 1/512 is exact (0 jump, max diff < 1e-17) with 0 sign() / clamp()
  const gamPro = (v) => `(sign(${v}) * (pow(max(1 / 512, abs(${v})), 5 / 9) + 16 * min(1 / 512, abs(${v})) - 1 / 32))`;
  const SRGB_XYZ = [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]];
  read.push(
    ...X24.map((e, i) => ({ name: `--gamut--cx-x0${'xyz'[i]}`, expr: e })),
    ...['x', 'y', 'z'].map((c) => ({ name: `--gamut-${c}`, expr: `calc(var(--gamut--cx-x0${c},0))` })),
  );
  // Keep .color-extract-read in selectors so build-passes.mjs preserves full double precision on all Color 4 matrices.
  const isSel = (cs) => (cs.length === 1 ? `.color-extract-read.extract-${cs[0]}` : `.color-extract-read:is(${cs.map((c) => `.extract-${c}`).join(', ')})`);
  const srgbSel = isSel(['srgb', 'hsl', 'hwb']);
  const hslHwbSel = isSel(['hsl', 'hwb']);
  const xyz8 = mul(SRGB_XYZ, S8.map((c) => `var(--gamut--cx-e8${c},0)`)).map((e, i) => ({ name: `--gamut--cx-x0${'xyz'[i]}`, expr: `calc(${e})` }));
  // On exact 8-bit sRGB inputs (s8 = 1):
  //   - --gamut--cx-x0{x,y,z} = SRGB_XYZ * e8 feeds both --gamut-x/y/z and all 13 space outputs
  //   - --gamut-srgb-linear-r/g/b = e8 directly (LIN_SRGB * SRGB_XYZ = I)
  //   - --gamut-srgb-r/g/b = S8 / 255 directly
  const eightBlock = {
    at: '@container style(--gamut--cx-p2: color(from var(--gamut--cx-p2) xyz x y z / calc(z - 262143)))',
    rules: [
      {
        selector: '.color-extract-read',
        decls: [
          ...['x', 'y', 'z'].map((c, i) => ({ name: `--gamut--cx-8${S8[i]}`, expr: `mod(var(--gamut--cx-p2${c}), 256)` })),
          ...l8Decls,
          ...xyz8,
        ],
      },
      {
        selector: isSel(['srgb-linear', 'hsl', 'hwb']),
        decls: [
          { name: '--gamut-srgb-linear-r', expr: 'var(--gamut--cx-e8r,0)' },
          { name: '--gamut-srgb-linear-g', expr: 'var(--gamut--cx-e8g,0)' },
          { name: '--gamut-srgb-linear-b', expr: 'var(--gamut--cx-e8b,0)' },
        ],
      },
      {
        selector: srgbSel,
        decls: [
          { name: '--gamut-srgb-r', expr: 'calc(var(--gamut--cx-8r,0) / 255)' },
          { name: '--gamut-srgb-g', expr: 'calc(var(--gamut--cx-8g,0) / 255)' },
          { name: '--gamut-srgb-b', expr: 'calc(var(--gamut--cx-8b,0) / 255)' },
        ],
      },
      {
        selector: hslHwbSel,
        decls: [
          { name: '--gamut--cx-mx', expr: 'calc(max(var(--gamut--cx-8r,0), var(--gamut--cx-8g,0), var(--gamut--cx-8b,0)) / 255)' },
          { name: '--gamut--cx-mn', expr: 'calc(min(var(--gamut--cx-8r,0), var(--gamut--cx-8g,0), var(--gamut--cx-8b,0)) / 255)' },
        ],
      },
    ],
  };
  const X = ['var(--gamut--cx-x0x,0)', 'var(--gamut--cx-x0y,0)', 'var(--gamut--cx-x0z,0)'];
  const linRaw = mul(LIN_SRGB, X);
  const lin = ['var(--gamut-srgb-linear-r)', 'var(--gamut-srgb-linear-g)', 'var(--gamut-srgb-linear-b)'];
  const rgb = ['var(--gamut-srgb-r)', 'var(--gamut-srgb-g)', 'var(--gamut-srgb-b)'];
  const [rc, gc, bc] = rgb;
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
  const p3Raw = mul(LIN_P3, X);
  const p3Lin = ['var(--gamut--cx-p3r,0)', 'var(--gamut--cx-p3g,0)', 'var(--gamut--cx-p3b,0)'];
  const a98Raw = mul(LIN_A98, X);
  const a98Lin = ['var(--gamut--cx-a9r,0)', 'var(--gamut--cx-a9g,0)', 'var(--gamut--cx-a9b,0)'];
  const r20Raw = mul(LIN_2020, X);
  const r20Lin = ['var(--gamut--cx-r2r,0)', 'var(--gamut--cx-r2g,0)', 'var(--gamut--cx-r2b,0)'];
  const d50Raw = mul(D65_D50, X), d50 = ['var(--gamut-xyz-d50-x)', 'var(--gamut-xyz-d50-y)', 'var(--gamut-xyz-d50-z)'];
  const proRaw = mul(LIN_PROPHOTO, d50);
  const proLin = ['var(--gamut--cx-prr,0)', 'var(--gamut--cx-prg,0)', 'var(--gamut--cx-prb,0)'];
  const t = d50.map((n, i) => (D50[i] === 1 ? `${n}` : `(${n} / ${D50[i]})`));
  // Continuous join at 216/24389 is exact (0 jump, max diff < 1e-15) with 0 sign() / clamp()
  const fRaw = t.map((x) => `(pow(max(216 / 24389, ${x}), 1 / 3) + 841 / 108 * min(216 / 24389, ${x}) - 2 / 29)`);
  const f = ['var(--gamut--cx-fx,0)', 'var(--gamut--cx-fy,0)', 'var(--gamut--cx-fz,0)'];
  const satAbs = `((${mx} - ${mn}) / (abs(1 - abs(${mx} + ${mn} - 1)) + 1e-30))`;
  const hueOnly = `mod(60 * var(--gamut--cx-h6,0) * ${hasD}, 360)`;
  const hslH = `mod(${hasD} * (60 * var(--gamut--cx-h6,0) + 180 * ${turn}), 360)`;
  const spaceBlocks = [
    {
      selector: isSel(['oklab', 'oklch']),
      decls: [
        ...['l', 'm', 's'].map((c, i) => ({ name: `--gamut--cx-${c}l`, expr: `calc(${lmsRaw[i]})` })),
        ...['l', 'm', 's'].map((c, i) => ({ name: `--gamut--cx-${c}c`, expr: `calc(${expPow(lmsLin[i], '1 / 3')})` })),
        ...['l', 'a', 'b'].map((c, i) => ({ name: `--gamut-oklab-${c}`, expr: `calc(${okRaw[i]})` })),
      ],
    },
    {
      selector: isSel(['a98-rgb']),
      decls: [
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-a9${c}`, expr: `calc(${a98Raw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-a98-rgb-${c}`, expr: `calc(${expPow(a98Lin[i], '256 / 563')})` })),
      ],
    },
    {
      selector: isSel(['rec2020']),
      decls: [
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-r2${c}`, expr: `calc(${r20Raw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-rec2020-${c}`, expr: `calc(${expPow(r20Lin[i], '5 / 12')})` })),
      ],
    },
    {
      selector: isSel(['srgb', 'srgb-linear', 'hsl', 'hwb']),
      decls: [
        { name: '--gamut-srgb-linear-r', expr: `calc(${linRaw[0]})` },
        { name: '--gamut-srgb-linear-g', expr: `calc(${linRaw[1]})` },
        { name: '--gamut-srgb-linear-b', expr: `calc(${linRaw[2]})` },
      ],
    },
    {
      selector: srgbSel,
      decls: [
        { name: '--gamut-srgb-r', expr: `calc(${gamExp(lin[0])})` },
        { name: '--gamut-srgb-g', expr: `calc(${gamExp(lin[1])})` },
        { name: '--gamut-srgb-b', expr: `calc(${gamExp(lin[2])})` },
      ],
    },
    {
      selector: isSel(['display-p3']),
      decls: [
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-p3${c}`, expr: `calc(${p3Raw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-display-p3-${c}`, expr: `calc(${gamExp(p3Lin[i])})` })),
      ],
    },
    {
      selector: hslHwbSel,
      decls: [
        // gamExp() is strictly monotone; kMx/kMn in hf cut gam1() to 1 read of lmx/lmn each (3x smaller var expansion, full f64!)
        { name: '--gamut--cx-lmx', expr: `max(${lin[0]}, ${lin[1]}, ${lin[2]})` },
        { name: '--gamut--cx-lmn', expr: `min(${lin[0]}, ${lin[1]}, ${lin[2]})` },
        { name: '--gamut--cx-hf', expr: `calc(max(0, sign(max(${lin[1]}, ${lin[2]}) - ${lin[0]})) + 2 * max(0, sign(${lin[2]} - max(${lin[0]}, ${lin[1]}))) + 4 * sign(var(--gamut--cx-lmx,0) - var(--gamut--cx-lmn,0)) + 8 * (sign(round(to-zero, var(--gamut--cx-lmx,0) / 0.0031308, 1)) + 1) + 32 * (sign(round(to-zero, var(--gamut--cx-lmn,0) / 0.0031308, 1)) + 1))` },
        { name: '--gamut--cx-kmx', expr: 'calc(mod(round(down, var(--gamut--cx-hf) / 8, 1), 4) - 1)' },
        { name: '--gamut--cx-kmn', expr: 'calc(round(down, var(--gamut--cx-hf) / 32, 1) - 1)' },
        { name: '--gamut--cx-mx', expr: `calc(${gam1('var(--gamut--cx-lmx,0)', 'var(--gamut--cx-kmx,0)')})` },
        { name: '--gamut--cx-mn', expr: `calc(${gam1('var(--gamut--cx-lmn,0)', 'var(--gamut--cx-kmn,0)')})` },
        { name: '--gamut--cx-dr', expr: 'mod(var(--gamut--cx-hf), 2)' },
        { name: '--gamut--cx-dg', expr: 'mod(round(down, var(--gamut--cx-hf) / 2, 1), 2)' },
        { name: '--gamut--cx-h6', expr: `calc(${h6})` },
      ],
    },
    {
      selector: isSel(['xyz-d50', 'prophoto-rgb', 'lab', 'lch']),
      decls: ['x', 'y', 'z'].map((c, i) => ({ name: `--gamut-xyz-d50-${c}`, expr: `calc(${d50Raw[i]})` })),
    },
    {
      selector: isSel(['prophoto-rgb']),
      decls: [
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut--cx-pr${c}`, expr: `calc(${proRaw[i]})` })),
        ...['r', 'g', 'b'].map((c, i) => ({ name: `--gamut-prophoto-rgb-${c}`, expr: `calc(${gamPro(proLin[i])})` })),
      ],
    },
    {
      selector: isSel(['lab', 'lch']),
      decls: [
        ...['x', 'y', 'z'].map((c, i) => ({ name: `--gamut--cx-f${c}`, expr: `calc(${fRaw[i]})` })),
        { name: '--gamut-lab-l', expr: `calc(116 * ${f[1]} - 16)` },
        { name: '--gamut-lab-a', expr: `calc(500 * (${f[0]} - ${f[1]}))` },
        { name: '--gamut-lab-b', expr: `calc(200 * (${f[1]} - ${f[2]}))` },
      ],
    },
    {
      selector: isSel(['oklch']),
      decls: [
        { name: '--gamut-oklch-l', expr: ok[0] },
        { name: '--gamut-oklch-c', expr: `hypot(${ok[1]}, ${ok[2]})` },
        { name: '--gamut-oklch-h', expr: hue(ok[2], ok[1]) },
      ],
    },
    {
      selector: isSel(['lch']),
      decls: [
        { name: '--gamut-lch-l', expr: 'var(--gamut-lab-l)' },
        { name: '--gamut-lch-c', expr: 'hypot(var(--gamut-lab-a), var(--gamut-lab-b))' },
        { name: '--gamut-lch-h', expr: hue('var(--gamut-lab-b)', 'var(--gamut-lab-a)') },
      ],
    },
    {
      selector: isSel(['hsl']),
      decls: [
        { name: '--gamut-hsl-h', expr: hslH },
        { name: '--gamut-hsl-s', expr: `calc(100 * ${satAbs})` },
        { name: '--gamut-hsl-l', expr: `calc(50 * (${mx} + ${mn}))` },
      ],
    },
    {
      selector: isSel(['hwb']),
      decls: [
        { name: '--gamut-hwb-h', expr: hueOnly },
        { name: '--gamut-hwb-w', expr: `calc(100 * ${mn})` },
        { name: '--gamut-hwb-b', expr: `calc(100 * (1 - ${mx}))` },
      ],
    },
    eightBlock,
  ];
  // Staged 4-step per-channel float17 decomposition (x=se, y=qh, z=ql5) in one color: stages 2..4 are shared across x/y/z
  // via lexical RCS macros (--gamut--cx-f2..f4) and s8 toe probes via --gamut--cx-t{x,y,z}.
  const hi = 'clamp(0, sign(z - 2) + 1, 1)', lo = 'clamp(0, sign(1 - z), 1)';
  const packMacros = [
    { name: '--gamut--cx-f2', expr: 'x y calc(abs(x) * pow(2, -1 * y)) / 1' },
    { name: '--gamut--cx-f3', expr: `calc(clamp(0, round(nearest, (z * (1 - 0.5 * ${hi} + ${lo}) - 1) * 131072, 1), 131071)) calc(clamp(0, sign(-1 * x), 1) * 128 + (clamp(-63, y + ${hi} - ${lo}, 63) + 64) * clamp(0, sign(abs(x) - 1.0842e-19) + 1, 1)) 0 / 1` },
    { name: '--gamut--cx-f4', expr: 'y calc(round(down, x / 32, 1)) calc(mod(x, 32)) / 1' },
    { name: '--gamut--cx-q8', expr: 'calc(alpha * (round(y * 180657) * 1024 + 512)) none none / 1' },
    { name: '--gamut--cx-pc', expr: 'calc(round(2 * x) + clamp(0, sign(x - 200), 1) * (round(down, (x - 256) / 512, 1) - round(2 * x))) y z / 1' },
  ];
  const packFloat = (kw) => `color(from color(from color(from color(from var(--gamut--cx-in-x,red) xyz ${kw} calc(round(nearest, log(max(abs(${kw}), 1e-30), 2), 1)) 0 / 1) xyz var(--gamut--cx-f2,0)) xyz var(--gamut--cx-f3,0)) xyz var(--gamut--cx-f4,0))`;
  const scToeOf = (sc) => `color(from var(--gamut--cx-s,red) srgb 0 calc(${sc} * 0.0001) 0 / alpha)`;
  const packChan = (kw) => `color(from color-mix(in xyz, var(--gamut--cx-pf${kw},red), color(from var(--gamut--cx-t${kw},red) xyz var(--gamut--cx-q8,0))) xyz var(--gamut--cx-pc,0))`;
  // Compact 0-@property WebKit Q3 none-hue bypass (same math as common.mjs noneHue, using local macros & xyz alias)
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
   red(), hue(), lightness() and the rest). .color-extract: In: --gamut-in. Its child .color-extract-read (one element:
   an element can't query its own style) Out, inherited by everything inside it: --gamut-x, --gamut-y, --gamut-z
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
        name: '--gamut--cx-as8',
        expr: `color-mix(in xyz, color(from var(--gamut-in) xyz calc(4096 * mod(${NA}, 64)) calc(4096 * mod(round(down, ${NA} / 64, 1), 128)) none / 1), color(from color-mix(in xyz, color(from var(--gamut-in) xyz calc(4096 * round(down, ${NA} / 8192, 1)) none none / 1), color(from var(--gamut--cx-s,red) xyz none calc(262144 * alpha) none / 1)) xyz none none calc(x + y) / 1))`,
      },
      {
        name: '--gamut--cx-p2',
        expr: 'color(from color-mix(in xyz, var(--gamut--cx-qh,red), var(--gamut--cx-as8,red)) xyz calc(2 * x) calc(2 * y) calc(2 * z) / 1)',
      },
      ...nhDecls.map((s) => ({ ...s, when: 'not-alpha' })),
      { name: '--gamut--cx-in-x', expr: nhPick('xyz', 'x y z'), when: 'not-alpha' },
      { name: '--gamut--cx-in-s', expr: nhPick('srgb', 'r g b'), when: 'not-alpha' },
      { name: '--gamut--cx-in-x', expr: 'var(--gamut-in)', when: 'alpha' },
      { name: '--gamut--cx-in-s', expr: 'var(--gamut-in)', when: 'alpha' },
    ],
    skipOutDecl: true,
    blocks: [
      {
        selector: '.color-extract-read',
        decls: [...readNoIf, ...read, ...containerRules],
      },
      ...spaceBlocks,
    ],
  });
}
