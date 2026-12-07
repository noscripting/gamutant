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
  // alpha: 20 bits over [0, 1] (two 10-bit halves; 0 and 1 exact, worst rounding 0.5 / 1048575 = 4.77e-7 < 1e-6)
  const P = 2 ** 20 - 1, H = 2 ** 10, NA = `round(alpha * ${P})`;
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
    // The packed register has three exact integers of at most 12 bits and alpha = 1 (including initial-value).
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
  // Pack all 114 extraction bits (3 x 31b XYZ float32 + 20b alpha + 1b s8 flag) into TWO 57-bit <color> registers
  // (3 x 19-bit exact integers <= 524,287 each, lossless across Chrome, WebKit, and Firefox; halves <color> regs 4 -> 2):
  //   --gamut--cx-p1: (se_x + 256*ql_x, se_y + 256*ql_y, se_z + 256*ql_z)  [19b each; low 8b = sRGB byte when s8 = 1]
  //   --gamut--cx-p2: (qh_x + 4096*a_lo7, qh_y + 4096*a_mid7, qh_z + 4096*a_hi6 + 262144*s8)  [19b each]
  // Readback packs all 93 channel bits into 5 exact <number> registers (<= 524,287):
  //   p2{x,y,z} = se + 256 * ql (19b each), qa = qhx + 4096 * qhy_lo6 (18b), qb = qhz + 4096 * qhy_hi6 (18b).
  reg('--gamut--cx-qa', '<number>', false, 0);
  reg('--gamut--cx-qb', '<number>', false, 0);
  const qhBits = {};
  for (const c of ['x', 'y', 'z']) {
    reg(`--gamut--cx-p2${c}`, '<number>', false, 0);
    const seTerms = [];
    for (let j = 0; j < 8; j++) {
      const ref = digit(`${c}s${j}`, '--gamut--cx-p1', c, j, 1, 'xyz', false, 1 / (2 ** j));
      seTerms.push(j === 0 ? ref : `${2 ** j} * ${ref}`);
    }
    const seBits = seTerms.join(' + ');
    qhBits[c] = c === 'y'
      ? [digitsRange('yh', '--gamut--cx-p2', 'y', 0, 6, 'xyz', false), digitsRange('yh', '--gamut--cx-p2', 'y', 6, 12, 'xyz', false)]
      : digitsRange(`${c}h`, '--gamut--cx-p2', c, 0, 12, 'xyz', false);
    const qlBits = digitsRange(`${c}l`, '--gamut--cx-p1', c, 8, 19, 'xyz', true, 1);
    readNoIf.push(
      { name: `--gamut--cx-p2${c}`, expr: `calc(${seBits} + ${qlBits})` },
      { name: `--gamut--cx-E${c}`, expr: `mod(var(--gamut--cx-p2${c}), 128)` },
      { name: `--gamut--cx-sg${c}`, expr: `var(--gamut--cx-b${c}s7, 0)` },
      { name: `--gamut--cx-ql${c}`, expr: `round(down, var(--gamut--cx-p2${c}) / 256, 1)` },
    );
  }
  readNoIf.push(
    { name: '--gamut--cx-qa', expr: `calc(${qhBits.x} + 4096 * (${qhBits.y[0]}))` },
    { name: '--gamut--cx-qb', expr: `calc(${qhBits.z} + 64 * (${qhBits.y[1]}))` },
    { name: '--gamut--cx-qhx', expr: 'mod(var(--gamut--cx-qa), 4096)' },
    { name: '--gamut--cx-qhy', expr: '(round(down, var(--gamut--cx-qa) / 4096, 1) + 64 * round(down, var(--gamut--cx-qb) / 4096, 1))' },
    { name: '--gamut--cx-qhz', expr: 'mod(var(--gamut--cx-qb), 4096)' },
  );
  const al0Bits = digitsRange('a0', '--gamut--cx-p2', 'x', 12, 19, 'xyz', true, 1 / 4096);
  const al1Bits = digitsRange('a1', '--gamut--cx-p2', 'y', 12, 19, 'xyz', true, 1 / 32);
  const al2Bits = digitsRange('a2', '--gamut--cx-p2', 'z', 12, 18, 'xyz', false, 4);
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
    { name: '--gamut--cx-s', expr: `color(from var(--gamut--cx-in-s) srgb ${S8.map((c) => `clamp(0, round(${c} * 255), 255)`).join(' ')} / ${s8Flag})` },
  ];
  // the numbers' spaces, from x, y, z (raw expressions, so each output is one calc() in doubles)
  // --gamut-x/y/z and --gamut--cx-x0{x,y,z}: exact 2^(2^j) bit-weight products on existing b{c}s0..b{c}s7 (0 ULP, 0 pow(), 0 extra @property).
  const expAll = (c) => `sign(var(--gamut--cx-E${c})) * (1 - 2 * var(--gamut--cx-sg${c})) * (1 + var(--gamut--cx-b${c}s0, 0)) * (1 + 3 * var(--gamut--cx-b${c}s1, 0)) * (1 + 15 * var(--gamut--cx-b${c}s2, 0)) * (1 + 255 * var(--gamut--cx-b${c}s3, 0)) * (1 + 65535 * var(--gamut--cx-b${c}s4, 0)) * (1 + 4294967295 * var(--gamut--cx-b${c}s5, 0)) * (5.421010862427522e-20 + var(--gamut--cx-b${c}s6, 0))`;
  const X24 = ['x', 'y', 'z'].map((c) => `(${expAll(c)} * (1 + (var(--gamut--cx-qh${c}) * 2048 + var(--gamut--cx-ql${c})) / 8388608))`);
  // 8-bit sRGB linear light (t^2.4 = t^2 * t^0.4):
  //   - --gamut--cx-e8{r,g,b} uses native exp(2.4 * log(...)) for all 13 space outputs (tiny varBytes);
  //   - --gamut--cx-l8{r,g,b} packs 0..9999 seeds y0 = (e8 / t^2 - 0.38) * 16127 into existing qa/qb (<= 999,999, exact
  //     6-digit <number> serialization, 0 extra @property) and refines by 1 pure-arithmetic Halley step (maxAbs <= 4.8e-14).
  const l8Y0 = {
    r: '(0.38 + mod(var(--gamut--cx-qa), 10000) / 16127)',
    g: '(0.38 + (round(down, var(--gamut--cx-qa) / 10000, 1) + 100 * round(down, var(--gamut--cx-qb) / 10000, 1)) / 16127)',
    b: '(0.38 + mod(var(--gamut--cx-qb), 10000) / 16127)',
  };
  const l8Decls = [
    ...S8.flatMap((c) => {
      const n = `var(--gamut--cx-8${c})`, t = `var(--gamut--cx-t8${c})`, e = `var(--gamut--cx-e8${c})`;
      return [
        { name: `--gamut--cx-t8${c}`, expr: `((${n} + 14.025) / 269.025)` },
        { name: `--gamut--cx-e8${c}`, expr: `calc(clamp(0, 11 - ${n}, 1) * ${n} / 3294.6 + clamp(0, ${n} - 10, 1) * exp(2.4 * log(${t})))` },
        { name: `--gamut--cx-q8${c}`, expr: `clamp(0, round((${e} / (${t} * ${t}) - 0.38) * 16127, 1), 9999)` },
      ];
    }),
    { name: '--gamut--cx-qa', expr: 'calc(var(--gamut--cx-q8r) + 10000 * mod(var(--gamut--cx-q8g), 100))' },
    { name: '--gamut--cx-qb', expr: 'calc(var(--gamut--cx-q8b) + 10000 * round(down, var(--gamut--cx-q8g) / 100, 1))' },
    ...S8.flatMap((c) => {
      const n = `var(--gamut--cx-8${c})`, t = `var(--gamut--cx-t8${c})`, y = `var(--gamut--cx-y8${c})`;
      return [
        { name: `--gamut--cx-y8${c}`, expr: l8Y0[c] },
        { name: `--gamut--cx-l8${c}`, expr: `calc(clamp(0, 11 - ${n}, 1) * ${n} / 3294.6 + clamp(0, ${n} - 10, 1) * ${t} * ${t} * ${y} * (1.5 - 2.5 / (3 + 2 * ${t} * ${t} / (${y} * ${y} * ${y} * ${y} * ${y}))))` },
      ];
    }),
  ];
  // a matrix's zero terms left out and its ones written as the value alone
  const mul = (M, v) => M.map((r) => `(${r.flatMap((m, i) => (m === 0 ? [] : [m === 1 ? v[i] : `${m} * ${v[i]}`])).join(' + ').replace(/\+ -/g, '- ')})`);
  // Continuous join at exact intersection x = 0.003130668442500563 (12.92 * x === 1.055 * x^(5/12) - 0.055):
  // exact (0 jump) for all |v| <= 0.003130668 and all |v| >= 0.0031308, dropping 1 abs(v) ref (-25% varBytes) and 0 sign().
  const gamExp = (v) => `(sign(${v}) * (12.92 * min(abs(${v}), 0.003130668442500563) + 1.055 * exp(5 / 12 * log(max(0.003130668442500563, abs(${v})))) - 0.09544823627710727))`;
  const hue = (b, a) => `mod(atan2(${b}, ${a}) / 1deg + 360, 360)`;
  const LIN_SRGB = [['25662 / 7918', '-12173 / 7918', '-3948 / 7918'], ['-851781 / 878810', '1648619 / 878810', '36519 / 878810'], ['705 / 12673', '-2585 / 12673', '13395 / 12673']];
  const LIN_P3 = [['892248 / 357830', '-333277 / 357830', '-144102 / 357830'], ['-29704 / 35810', '63121 / 35810', '846 / 35810'], ['23688 / 660830', '-50337 / 660830', '632338 / 660830']];
  const TO_LMS = [[0.8190224379967030, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
  const TO_OKLAB = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const D65_D50 = [[1.0479297925449969, 0.022946870601609652, -0.05019226628920524], [0.02962780877005599, 0.9904344267538799, -0.017073799063418826], [-0.009243040646204504, 0.015055191490298152, 0.7518742814281371]];
  const D50 = ['(3457 / 3585)', 1, '(2958 / 3585)'];
  // Keep every numerator/denominator < 2^24 (exact in Firefox f32) via /100 common scaling.
  const LIN_2020 = [['307574.11 / 179171', '-63725.89 / 179171', '-45395.89 / 179171'], ['-197659.91 / 296482', '479257.59 / 296482', '4675.09 / 296482'], ['7925.61 / 449301.25', '-19216.89 / 449301.25', '423288.11 / 449301.25']];
  const LIN_A98 = [['1829569 / 896150', '-506331 / 896150', '-308931 / 896150'], [-851781 / 878810, 1648619 / 878810, 36519 / 878810], ['16779 / 1248040', '-147721 / 1248040', '1266979 / 1248040']];
  const LIN_PROPHOTO = [[1.3457868816472, -0.25557208737979, -0.051101864975545], [-0.5446307051249, 1.5082477428451, 0.020527447436421], [0, 0, 1.2119675456389]];
  // the spec's other transfer curves, extended past 0 by sign: rec2020 (BT.1886, 2.4), a98-rgb, prophoto-rgb (linear below 1/512)
  const expPow = (v, p) => `(sign(${v}) * exp(${p} * log(max(1e-30, abs(${v})))))`;
  // Continuous join at 1/512 is exact (0 jump, max diff < 1e-17) with 0 sign() / clamp()
  const gamPro = (v) => `(sign(${v}) * (exp(5 / 9 * log(max(1 / 512, abs(${v})))) + 16 * min(1 / 512, abs(${v})) - 1 / 32))`;
  const SRGB_XYZ = [[506752 / 1228815, 87881 / 245763, 12673 / 70218], [87098 / 409605, 175762 / 245763, 12673 / 175545], [7918 / 409605, 87881 / 737289, 1001167 / 1053270]];
  read.push(
    ...X24.map((e, i) => ({ name: `--gamut--cx-x0${'xyz'[i]}`, expr: e })),
    ...['x', 'y', 'z'].map((c) => ({ name: `--gamut--cx-s${c}`, expr: `var(--gamut--cx-x0${c})` })),
    ...['x', 'y', 'z'].map((c) => ({ name: `--gamut-${c}`, expr: `calc(var(--gamut--cx-x0${c}))` })),
  );
  // Keep .color-extract-read in selectors so build-passes.mjs preserves full double precision on all Color 4 matrices.
  const isSel = (cs) => (cs.length === 1 ? `.color-extract-read.extract-${cs[0]}` : `.color-extract-read:is(${cs.map((c) => `.extract-${c}`).join(', ')})`);
  const srgbSel = isSel(['srgb', 'hsl', 'hwb']);
  const hslHwbSel = isSel(['hsl', 'hwb']);
  const xyz8Base = mul(SRGB_XYZ, S8.map((c) => `var(--gamut--cx-l8${c})`)).map((e, i) => ({ name: `--gamut-${'xyz'[i]}`, expr: `calc(${e})` }));
  const xyz8Sp = mul(SRGB_XYZ, S8.map((c) => `var(--gamut--cx-e8${c})`)).map((e, i) => ({ name: `--gamut--cx-s${'xyz'[i]}`, expr: `calc(${e})` }));
  // On exact 8-bit sRGB inputs (s8 = 1):
  //   - --gamut-x/y/z = SRGB_XYZ * l8 (pure-arithmetic 12-bit Halley for bare read)
  //   - --gamut--cx-sx/sy/sz = SRGB_XYZ * e8 (native exp(2.4*log) for all 13 space outputs, tiny varBytes)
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
          ...xyz8Base,
          ...xyz8Sp,
        ],
      },
      {
        selector: isSel(['srgb-linear', 'hsl', 'hwb']),
        decls: [
          { name: '--gamut-srgb-linear-r', expr: 'var(--gamut--cx-e8r)' },
          { name: '--gamut-srgb-linear-g', expr: 'var(--gamut--cx-e8g)' },
          { name: '--gamut-srgb-linear-b', expr: 'var(--gamut--cx-e8b)' },
        ],
      },
      {
        selector: srgbSel,
        decls: [
          { name: '--gamut-srgb-r', expr: 'calc(var(--gamut--cx-8r) / 255)' },
          { name: '--gamut-srgb-g', expr: 'calc(var(--gamut--cx-8g) / 255)' },
          { name: '--gamut-srgb-b', expr: 'calc(var(--gamut--cx-8b) / 255)' },
        ],
      },
    ],
  };
  const X = ['var(--gamut--cx-sx)', 'var(--gamut--cx-sy)', 'var(--gamut--cx-sz)'];
  const X0 = ['var(--gamut--cx-x0x)', 'var(--gamut--cx-x0y)', 'var(--gamut--cx-x0z)'];
  const linRaw = mul(LIN_SRGB, X0);
  const lin = ['var(--gamut-srgb-linear-r)', 'var(--gamut-srgb-linear-g)', 'var(--gamut-srgb-linear-b)'];
  const rgb = ['var(--gamut-srgb-r)', 'var(--gamut-srgb-g)', 'var(--gamut-srgb-b)'];
  const [rc, gc, bc] = rgb;
  const mx = 'var(--gamut--cx-mx)', mn = 'var(--gamut--cx-mn)';
  // Exact 1-register branch flags (hf: 0..15 = dR + 2*dB + 4*hasD + 8*turn); gam() is strictly monotone so
  // dR/dB/hasD compare linear lr/lg/lb while turn uses gamma mx/mn.
  reg('--gamut--cx-hf', '<number>', false, 0);
  const dR = 'var(--gamut--cx-dr)', dB = 'var(--gamut--cx-dg)';
  const hasD = 'mod(round(down, var(--gamut--cx-hf) / 4, 1), 2)';
  const turn = 'round(down, var(--gamut--cx-hf) / 8, 1)';
  const hNum = `((2 * ${dB} - ${dR}) * ${rc} + (1 - ${dR} - ${dB}) * ${gc} + (2 * ${dR} - 1 - ${dB}) * ${bc})`;
  const h6 = `(${hNum} / max(${mx} - ${mn}, 1e-30) + 2 * (${dR} + ${dB}))`;
  const lmsRaw = mul(TO_LMS, X);
  const lmsLin = ['var(--gamut--cx-ll)', 'var(--gamut--cx-ml)', 'var(--gamut--cx-sl)'];
  const lms = ['var(--gamut--cx-lc)', 'var(--gamut--cx-mc)', 'var(--gamut--cx-sc)'];
  const okRaw = mul(TO_OKLAB, lms);
  const ok = ['var(--gamut-oklab-l)', 'var(--gamut-oklab-a)', 'var(--gamut-oklab-b)'];
  const p3Raw = mul(LIN_P3, X);
  const p3Lin = ['var(--gamut--cx-p3r)', 'var(--gamut--cx-p3g)', 'var(--gamut--cx-p3b)'];
  const a98Raw = mul(LIN_A98, X);
  const a98Lin = ['var(--gamut--cx-a9r)', 'var(--gamut--cx-a9g)', 'var(--gamut--cx-a9b)'];
  const r20Raw = mul(LIN_2020, X);
  const r20Lin = ['var(--gamut--cx-r2r)', 'var(--gamut--cx-r2g)', 'var(--gamut--cx-r2b)'];
  const d50Raw = mul(D65_D50, X), d50 = ['var(--gamut-xyz-d50-x)', 'var(--gamut-xyz-d50-y)', 'var(--gamut-xyz-d50-z)'];
  const proRaw = mul(LIN_PROPHOTO, d50);
  const proLin = ['var(--gamut--cx-prr)', 'var(--gamut--cx-prg)', 'var(--gamut--cx-prb)'];
  const t = d50.map((n, i) => (D50[i] === 1 ? `${n}` : `(${n} / ${D50[i]})`));
  // Continuous join at 216/24389 is exact (0 jump, max diff < 1e-15) with 0 sign() / clamp() / pow()
  const fRaw = t.map((x) => `(exp(1 / 3 * log(max(216 / 24389, ${x}))) + 841 / 108 * min(216 / 24389, ${x}) - 2 / 29)`);
  const f = ['var(--gamut--cx-fx)', 'var(--gamut--cx-fy)', 'var(--gamut--cx-fz)'];
  const satAbs = `((${mx} - ${mn}) / (abs(1 - abs(${mx} + ${mn} - 1)) + 1e-30))`;
  const hueOnly = `mod(60 * var(--gamut--cx-h6) * ${hasD}, 360)`;
  const hslH = `mod(${hasD} * (60 * var(--gamut--cx-h6) + 180 * ${turn}), 360)`;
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
        { name: '--gamut--cx-mx', expr: `max(${rc}, ${gc}, ${bc})` },
        { name: '--gamut--cx-mn', expr: `min(${rc}, ${gc}, ${bc})` },
        { name: '--gamut--cx-hf', expr: `calc(max(0, sign(max(${lin[1]}, ${lin[2]}) - ${lin[0]})) + 2 * max(0, sign(${lin[2]} - max(${lin[0]}, ${lin[1]}))) + 4 * sign(max(${lin[0]}, ${lin[1]}, ${lin[2]}) - min(${lin[0]}, ${lin[1]}, ${lin[2]})) + 8 * max(0, sign(abs(${mx} + ${mn} - 1) - 1)))` },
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
  // Staged 4-step per-channel float decomposition (x=se, y=qh, z=ql) in one color: stages 2..4 are shared across x/y/z
  // via lexical RCS macros (--gamut--cx-f2..f4) and s8 toe probes via --gamut--cx-t{x,y,z}.
  const hi = 'clamp(0, sign(z - 2) + 1, 1)', lo = 'clamp(0, sign(1 - z), 1)';
  const packMacros = [
    { name: '--gamut--cx-f2', expr: 'x y calc(abs(x) * exp(-1 * y * log(2))) / 1' },
    { name: '--gamut--cx-f3', expr: `calc(clamp(0, round(down, (z * (1 - 0.5 * ${hi} + ${lo}) - 1) * 8388608, 1), 8388607)) calc(clamp(0, sign(-1 * x), 1) * 128 + (clamp(-63, y + ${hi} - ${lo}, 63) + 64) * clamp(0, sign(abs(x) - 1.0842e-19) + 1, 1)) 0 / 1` },
    { name: '--gamut--cx-f4', expr: 'y calc(round(down, x / 2048, 1)) calc(mod(x, 2048)) / 1' },
    { name: '--gamut--cx-q8', expr: 'calc(alpha * (round(y * 180657) * 1024 + 512)) none none / 1' },
    { name: '--gamut--cx-pc', expr: 'calc(round(2 * x) + clamp(0, sign(x - 200), 1) * (round(down, (x - 256) / 512, 1) - round(2 * x))) y z / 1' },
  ];
  const packFloat = (kw) => `color(from color(from color(from color(from var(--gamut--cx-in-x) xyz ${kw} calc(round(nearest, log(max(abs(${kw}), 1e-30), 2), 1)) 0 / 1) xyz var(--gamut--cx-f2)) xyz var(--gamut--cx-f3)) xyz var(--gamut--cx-f4))`;
  const scToeOf = (sc) => `color(from var(--gamut--cx-s) srgb 0 calc(${sc} * 0.0001) 0 / alpha)`;
  const packChan = (kw) => `color(from color-mix(in xyz, var(--gamut--cx-pf${kw}), color(from var(--gamut--cx-t${kw}) xyz var(--gamut--cx-q8))) xyz var(--gamut--cx-pc))`;
  // Compact 0-@property WebKit Q3 none-hue bypass (same math as common.mjs noneHue, using local macros & xyz alias)
  const nhDecls = [
    { name: '--gamut--cxn-a', expr: 'oklch(from var(--gamut-in) l c calc(h) / 1)' },
    { name: '--gamut--cxn-b', expr: 'lch(from var(--gamut-in) l c calc(h))' },
    { name: '--gamut--cxn-g', expr: 'color-mix(in oklch, color-mix(in oklch, oklch(from color(from var(--gamut-in) xyz x y z) c none none / none), oklch(from var(--gamut--cxn-a) none c none / none)), oklch(from var(--gamut--cxn-b) none none c / none))' },
    { name: '--gamut--cxn-h', expr: 'color-mix(in xyz, color-mix(in xyz, color(from var(--gamut--cxn-a) xyz x y z / none), oklch(from var(--gamut--cxn-g) none none none / min(1, sign(c - h) + 1)) 0%), color-mix(in xyz, color(from var(--gamut--cxn-b) xyz x y z / none), oklch(from var(--gamut--cxn-g) none none none / max(0, sign(h - c))) 0%))' },
    { name: '--gamut--cxn-o', expr: 'oklch(from var(--gamut--cxn-g) none none none / max(0, sign(min(0.001, max(c, h) - 0.001) - l)))' },
    { name: '--gamut--cxn-x', expr: 'oklch(from var(--gamut--cxn-o) none none none / calc(1 - alpha))' },
  ];
  const nhPick = (space, kw) => `color-mix(in ${space}, color-mix(in ${space}, color(from var(--gamut-in) ${space} ${kw} / none), var(--gamut--cxn-x) 0%), color-mix(in ${space}, color(from var(--gamut--cxn-h) ${space} ${kw} / none), var(--gamut--cxn-o) 0%))`;
  return compilePartClass({
    name: 'color-extract',
    doc: `/* color-extract() (resolved for CSS Color in #6937, not yet in a draft): a color's channels as numbers; #6937 and #5782 (the getters:
   red(), hue(), lightness() and the rest). .color-extract: In: --gamut-in. Its child .color-extract-read (one element:
   an element can't query its own style) Out, inherited by everything inside it: --gamut-x, --gamut-y, --gamut-z
   (xyz-d65, white's Y 1; read as the 32-bit float the engine holds, any size from 2^-63 to 2^63, so HDR colors too)
   and --gamut-alpha (20 bits over [0, 1]; as whole halves, internal: alpha = (hi 1024 + lo) / 1048575), as text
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
        expr: 'color-mix(in xyz, color(from var(--gamut--cx-pcx) xyz calc(x + 256 * z) none none / 1), color-mix(in xyz, color(from var(--gamut--cx-pcy) xyz none calc(x + 256 * z) none / 1), color(from var(--gamut--cx-pcz) xyz none none calc(x + 256 * z) / 1)))',
      },
      {
        name: '--gamut--cx-qh',
        expr: 'color-mix(in xyz, color(from var(--gamut--cx-pcx) xyz y none none / 1), color-mix(in xyz, color(from var(--gamut--cx-pcy) xyz none y none / 1), color(from var(--gamut--cx-pcz) xyz none none y / 1)))',
      },
      {
        name: '--gamut--cx-as8',
        expr: `color-mix(in xyz, color(from var(--gamut-in) xyz calc(4096 * mod(${NA}, 128)) calc(4096 * mod(round(down, ${NA} / 128, 1), 128)) none / 1), color(from color-mix(in xyz, color(from var(--gamut-in) xyz calc(4096 * round(down, ${NA} / 16384, 1)) none none / 1), color(from var(--gamut--cx-s) xyz none calc(262144 * alpha) none / 1)) xyz none none calc(x + y) / 1))`,
      },
      {
        name: '--gamut--cx-p2',
        expr: 'color(from color-mix(in xyz, var(--gamut--cx-qh), var(--gamut--cx-as8)) xyz calc(2 * x) calc(2 * y) calc(2 * z) / 1)',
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
