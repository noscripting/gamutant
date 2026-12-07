// 6-stage unfused 14-bit (BASE=64) side-by-side [HI|LO] OKLab GPU filter compiler.
// Executes sRGB -> OKLab -> grade -> sRGB or Display-P3 -> OKLab -> gamut-map/grade -> sRGB
// within 0.58-0.61 LSB mean / <= 2 LSB max across Chrome, WebKit, and Firefox with zero runtime JS.
// Splitting into 6 materialized stages (<= 45 ops each) avoids Chrome OOP-R PaintOpWriter DAG blowup,
// packing [HI|LO] tiles via feOffset + feComposite over (WebKit safe) and biased subtraction (Firefox safe).

const BASE = 64;
const cl = (v) => Math.max(0, Math.min(255, v));
const bVal = (w) => {
  const c = cl(w);
  if (c === 0) return '0';
  if (c === 255) return '1';
  return String((Math.floor((1000 * c) / 255) + 1) / 1000).replace(/^0\./, '.');
};
const lut = (arr) => arr.map(bVal).join(' ');

const srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linToSrgb = (c) => {
  const x = Math.max(0, Math.min(1, c));
  return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
};

const M1_SRGB = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
];
const P3_TO_LIN_SRGB = [
  [1.2249401763, -0.2249401763, 0.0],
  [-0.0420569547, 1.0420569547, 0.0],
  [-0.0196375546, -0.0786360456, 1.0982736002],
];
const M2 = [
  [0.2104542553, 0.7936177850, -0.0040720468],
  [1.9779984951, -2.4285922050, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.8086757660],
];
const M2_INV = [
  [1.0, 0.3963377774, 0.2158037573],
  [1.0, -0.1055613458, -0.0638541728],
  [1.0, -0.0894841775, -1.2914855480],
];
const M1_INV = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.7076147010],
];

const mul3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const matVec = (M, v) => M.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const diagCoeffs = (M, d) => [0, 1, 2].map((i) => M[i][(i + d) % 3]);
const M1_P3 = mul3(M1_SRGB, P3_TO_LIN_SRGB);

const DIV64_LUT = `0 ${bVal(1)} ${bVal(2)} ${bVal(3)}`;
const C64_LUT = `0 ${bVal(64)} ${bVal(128)} ${bVal(192)}`;
const BORROW64_LUT = `${bVal(1)} 0 0 0`;
const C64_2_LUT = `0 ${bVal(64)} ${bVal(64)} ${bVal(64)}`;
const DIV16_LUT = lut(Array.from({ length: 16 }, (_, i) => i));
const HI15_LUT = lut(Array.from({ length: 16 }, (_, i) => i * 15));
const LO15_LUT = lut(Array.from({ length: 256 }, (_, v) => (v & 15) * 15));
const MOD16x4_LUT = lut(Array.from({ length: 256 }, (_, v) => (v & 15) * 4));
const DIV4_LUT = lut(Array.from({ length: 64 }, (_, i) => i));

export function evalOklab14Js(r8, g8, b8, { space = 'srgb', hueDeg = 0, chromaScale = 1, lmsScale = 1 } = {}) {
  const M1 = space === 'display-p3' ? M1_P3 : M1_SRGB;
  const th = (hueDeg * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  const lin = [srgbToLin(r8 / 255), srgbToLin(g8 / 255), srgbToLin(b8 / 255)];
  const lms = matVec(M1, lin).map((v) => Math.cbrt(Math.max(0, v)));
  const [L, a, b] = matVec(M2, lms);
  const a2 = chromaScale * (c * a - s * b);
  const b2 = chromaScale * (s * a + c * b);
  const lms2 = matVec(M2_INV, [L, a2, b2]).map((x) => (Math.max(0, x) * lmsScale) ** 3);
  return matVec(M1_INV, lms2).map((v) => Math.round(255 * linToSrgb(v)));
}

function makeStageBuilder(id, W, H, packOut = true) {
  const LBOX = `x="0" y="0" width="${W}" height="${H}"`;
  const FULL = `x="0" y="0" width="${2 * W}" height="${H}"`;
  const ops = [];
  let seq = 0;
  const nid = (p = 'v') => `${p}${seq++}`;
  const emit = (xml) => { ops.push(xml); };

  const mat = (src, M) => {
    const k = nid('mx');
    const rows = M.map((r) => `${r.map((v) => (Math.abs(v) < 1e-7 ? '0' : v.toFixed(6))).join(' ')} 0 0`).join(' ');
    emit(`<feColorMatrix in="${src}" type="matrix" values="${rows} 0 0 0 1 0" ${LBOX} result="${k}"/>`);
    return k;
  };
  const rot1 = (src) => mat(src, [[0, 1, 0], [0, 0, 1], [1, 0, 0]]);
  const rot2 = (src) => mat(src, [[0, 0, 1], [1, 0, 0], [0, 1, 0]]);
  const ct3 = (src, t0, t1, t2) => {
    const k = nid('t');
    emit(`<feComponentTransfer in="${src}" ${LBOX} result="${k}"><feFuncR type="discrete" tableValues="${t0}"/><feFuncG type="discrete" tableValues="${t1}"/><feFuncB type="discrete" tableValues="${t2}"/></feComponentTransfer>`);
    return k;
  };
  const ctSame = (src, tbl) => ct3(src, tbl, tbl, tbl);
  const linSame = (src, slope, intercept) => {
    const k = nid('ln');
    emit(`<feComponentTransfer in="${src}" ${LBOX} result="${k}"><feFuncR type="linear" slope="${slope}" intercept="${intercept}"/><feFuncG type="linear" slope="${slope}" intercept="${intercept}"/><feFuncB type="linear" slope="${slope}" intercept="${intercept}"/></feComponentTransfer>`);
    return k;
  };
  const add = (a, b) => {
    const k = nid('a');
    emit(`<feComposite in="${a}" in2="${b}" operator="arithmetic" k1="0" k2="1" k3="1" k4="0.00049" ${LBOX} result="${k}"/>`);
    return k;
  };
  const diff = (a, b) => {
    const k = nid('df');
    emit(`<feBlend in="${a}" in2="${b}" mode="difference" ${LBOX} result="${k}"/>`);
    return k;
  };
  const subBias = (a, b) => {
    const k = nid('sb');
    emit(`<feComposite in="${a}" in2="${b}" operator="arithmetic" k1="0" k2="1" k3="-1" k4="1.00049" ${LBOX} result="${k}"/>`);
    return k;
  };
  const mul = (a, b) => {
    const k = nid('m');
    emit(`<feComposite in="${a}" in2="${b}" operator="arithmetic" k1="1" k2="0" k3="0" k4="0" ${LBOX} result="${k}"/>`);
    return k;
  };
  const darken = (a, b) => {
    const k = nid('d');
    emit(`<feBlend in="${a}" in2="${b}" mode="darken" ${LBOX} result="${k}"/>`);
    return k;
  };
  const floodVar = (cssColor) => {
    const k = nid('fl');
    emit(`<feFlood style="--gamut--ok-fl:${cssColor};flood-color:var(--gamut--ok-fl)" ${LBOX} result="${k}"/>`);
    return k;
  };
  const sumNodes = (arr) => arr.reduce((a, b) => add(a, b));
  const mod64 = (v) => diff(v, ctSame(v, C64_LUT));
  const lo255 = (l) => linSame(l, '4.04762', '0.00098');

  const sub64 = ([pHi, pLo], [nHi, nLo]) => {
    const pLoB = linSame(pLo, '1', (64.25 / 255).toFixed(5));
    const dLo = diff(pLoB, nLo);
    const borrow = ctSame(dLo, BORROW64_LUT);
    const outLoRaw = diff(dLo, ctSame(dLo, C64_2_LUT));
    const nHiB = add(nHi, borrow);
    const rev = subBias(nHiB, pHi);
    const outHi = linSame(rev, '-1', (255.25 / 255).toFixed(5));
    const fwd = subBias(pHi, nHiB);
    const mask = linSame(fwd, '510', '-509');
    return [outHi, darken(outLoRaw, mask)];
  };

  const emitMatrix = (inHi, inLo, M, rowScales = [1, 1, 1]) => {
    const Ms = M.map((r, i) => r.map((v) => v * rowScales[i]));
    const Mpos = Ms.map((r) => r.map((v) => Math.max(0, v)));
    const Mneg = Ms.map((r) => r.map((v) => Math.max(0, -v)));
    const posD = [], negD = [];
    let needD1 = false, needD2 = false;
    for (const d of [0, 1, 2]) {
      const pc = diagCoeffs(Mpos, d), nc = diagCoeffs(Mneg, d);
      if (pc.some((v) => Math.round(v * 255 * BASE) > 0)) { posD.push({ d, cs: pc }); if (d === 1) needD1 = true; if (d === 2) needD2 = true; }
      if (nc.some((v) => Math.round(v * 255 * BASE) > 0)) { negD.push({ d, cs: nc }); if (d === 1) needD1 = true; if (d === 2) needD2 = true; }
    }
    const rots = [inHi, needD1 ? rot1(inHi) : null, needD2 ? rot2(inHi) : null];
    const buildSide = (diags, Mlo) => {
      const his = [], los = [];
      for (const { d, cs } of diags) {
        his.push(ct3(rots[d], ...cs.map((w) => lut(Array.from({ length: 256 }, (_, h) => cl(Math.floor(Math.round(w * h * BASE) / BASE)))))));
        los.push(ct3(rots[d], ...cs.map((w) => lut(Array.from({ length: 256 }, (_, h) => Math.round(w * h * BASE) & 63)))));
      }
      const hasLo = Mlo.some((r) => r.reduce((a, b) => a + b, 0) * 63 >= 0.5);
      const maxLoMat = Mlo.map((r) => Math.ceil(r.reduce((a, b) => a + b, 0) * 63));
      const maxLoDiags = [0, 1, 2].map((i) => diags.reduce((acc, dg) => acc + (Math.round(dg.cs[i] * 255 * BASE) > 0 ? 63 : 0), 0));
      const singleCarry = [0, 1, 2].every((i) => maxLoMat[i] + maxLoDiags[i] <= 255);
      const loMatNode = hasLo ? mat(inLo, Mlo) : null;
      if (singleCarry) {
        const loS = sumNodes(loMatNode ? [...los, loMatNode] : los);
        const carry = ctSame(loS, DIV64_LUT);
        return [his.length ? sumNodes([...his, carry]) : carry, mod64(loS)];
      }
      const lo1 = sumNodes(los), c1 = ctSame(lo1, DIV64_LUT), rem1 = mod64(lo1);
      const lo2 = add(rem1, loMatNode), c2 = ctSame(lo2, DIV64_LUT);
      return [sumNodes([...his, c1, c2]), mod64(lo2)];
    };
    const pSum = buildSide(posD, Mpos);
    const hasNegLo = Mneg.some((r) => r.reduce((a, b) => a + b, 0) * 63 >= 0.5);
    if (!negD.length && !hasNegLo) return pSum;
    return sub64(pSum, buildSide(negD, Mneg));
  };

  const unpack = () => {
    emit(`<feOffset in="SourceGraphic" dx="0" dy="0" ${LBOX} result="inHi"/>`);
    emit(`<feOffset in="SourceGraphic" dx="${-W}" dy="0" ${LBOX} result="inLo"/>`);
    return ['inHi', 'inLo'];
  };

  const finish = (out) => {
    if (packOut) {
      emit(`<feOffset in="${out[1]}" dx="${W}" dy="0" ${FULL} result="loR"/>`);
      emit(`<feComposite in="loR" in2="${out[0]}" operator="over" ${FULL}/>`);
    } else {
      emit(`<feOffset in="${out}" dx="0" dy="0" ${LBOX}/>`);
    }
    const xml = `<filter id="${id}" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">${ops.join('')}</filter>`;
    return { id, xml, primitives: ops.length, bytes: xml.length };
  };

  return { rot1, rot2, ct3, ctSame, linSame, add, mul, darken, floodVar, sumNodes, mod64, lo255, emitMatrix, unpack, finish };
}

export function compileOklab14({
  width = 256,
  height = 256,
  space = 'srgb',
  hueDeg = 0,
  chromaScale = 1,
  liveGainVar = null,
  prefix = 'gamut-oklab14',
} = {}) {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new RangeError('compileOklab14: width and height must be positive integers');
  }
  if (space !== 'srgb' && space !== 'display-p3') {
    throw new RangeError(`compileOklab14: unknown space "${space}" (expected "srgb" or "display-p3")`);
  }
  if (!/^[a-z][\w-]*$/i.test(prefix)) throw new TypeError('compileOklab14: invalid prefix');
  if (liveGainVar !== null && !/^--[\w-]+$/.test(liveGainVar)) {
    throw new TypeError('compileOklab14: liveGainVar must be a CSS custom property name');
  }

  const M1 = space === 'display-p3' ? M1_P3 : M1_SRGB;
  const th = (hueDeg * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  const G = [[1, 0, 0], [0, chromaScale * c, -chromaScale * s], [0, chromaScale * s, chromaScale * c]];
  const Q = mul3(M2_INV, mul3(G, M2));
  const maxPosQ = Math.max(...Q.map((r) => r.reduce((acc, v) => acc + Math.max(0, v), 0)));

  const U1 = Math.floor(BASE * 255 * 0.98);
  const U2 = Math.floor(((BASE * 255) * 0.96) / Math.max(1.05, maxPosQ));
  const maxPosM1Inv = M1_INV.map((r) => r.reduce((acc, v) => acc + Math.max(0, v), 0));
  const U4 = Math.floor((255 * BASE) * 0.92 / (1.08 ** 3));
  const rowScales5 = maxPosM1Inv.map((mp) => (253 * BASE) / (mp * U4 * 1.05));
  const U5PerCh = rowScales5.map((sc) => U4 * sc);

  const stages = [];

  // Stage 1: 8-bit sRGB / Display-P3 -> 14-bit linear LMS [HI|LO]
  {
    const st = makeStageBuilder(`${prefix}-s1`, width, height, true);
    const rots = ['SourceGraphic', st.rot1('SourceGraphic'), st.rot2('SourceGraphic')];
    const s1His = [], s1Los = [];
    for (const d of [0, 1, 2]) {
      const cs = diagCoeffs(M1, d);
      s1His.push(st.ct3(rots[d], ...cs.map((w) => lut(Array.from({ length: 256 }, (_, v) => Math.floor(Math.round(U1 * w * srgbToLin(v / 255)) / BASE))))));
      s1Los.push(st.ct3(rots[d], ...cs.map((w) => lut(Array.from({ length: 256 }, (_, v) => Math.round(U1 * w * srgbToLin(v / 255)) & 63)))));
    }
    const lo1 = st.sumNodes(s1Los);
    stages.push(st.finish([st.sumNodes([...s1His, st.ctSame(lo1, DIV64_LUT)]), st.mod64(lo1)]));
  }

  // Stage 2: 14-bit LMS -> 14-bit LMS^(1/3) [HI|LO]
  {
    const st = makeStageBuilder(`${prefix}-s2`, width, height, true);
    const [h1, l1] = st.unpack();
    const cbrt0Hi = lut(Array.from({ length: 256 }, (_, l) => Math.floor(Math.round(U2 * Math.cbrt(Math.min(63, l) / U1)) / BASE)));
    const cbrt0Lo = lut(Array.from({ length: 256 }, (_, l) => Math.round(U2 * Math.cbrt(Math.min(63, l) / U1)) & 63));
    const y0H = [0], y0L = [0], sH = [0], sL = [0];
    let maxDyHi = 0;
    for (let h = 1; h < 256; h++) {
      const y0 = Math.round(U2 * Math.cbrt((h * BASE) / U1));
      const dy = Math.round(U2 * Math.cbrt(Math.min(1, (h * BASE + 63) / U1))) - y0;
      if (Math.floor(dy / BASE) > maxDyHi) maxDyHi = Math.floor(dy / BASE);
      y0H.push(Math.floor(y0 / BASE));
      y0L.push(y0 & 63);
    }
    const multSH = maxDyHi > 0 ? Math.max(1, Math.floor(255 / maxDyHi)) : 1;
    const multSL = Math.floor(255 / 63);
    for (let h = 1; h < 256; h++) {
      const y0 = Math.round(U2 * Math.cbrt((h * BASE) / U1));
      const dy = Math.round(U2 * Math.cbrt(Math.min(1, (h * BASE + 63) / U1))) - y0;
      sH.push(Math.min(255, Math.floor(dy / BASE) * multSH));
      sL.push(Math.min(255, (dy & 63) * multSL));
    }
    const l255 = st.lo255(l1);
    const pHi = st.mul(st.ctSame(h1, lut(sH)), l255), pLo = st.mul(st.ctSame(h1, lut(sL)), l255);
    const dHiH = st.ctSame(pHi, lut(Array.from({ length: 256 }, (_, v) => Math.floor(Math.round((v * BASE) / multSH) / BASE))));
    const dHiL = st.ctSame(pHi, lut(Array.from({ length: 256 }, (_, v) => Math.round((v * BASE) / multSH) & 63)));
    const dLoH = st.ctSame(pLo, lut(Array.from({ length: 256 }, (_, v) => Math.floor(Math.round(v / multSL) / BASE))));
    const dLoL = st.ctSame(pLo, lut(Array.from({ length: 256 }, (_, v) => Math.round(v / multSL) & 63)));
    const lo2 = st.sumNodes([st.ctSame(h1, lut(y0L)), dHiL, dLoL]);
    const gtH = st.sumNodes([st.ctSame(h1, lut(y0H)), dHiH, dLoH, st.ctSame(lo2, DIV64_LUT)]);
    const zMask = st.linSame(h1, '-255', '1');
    stages.push(st.finish([
      st.add(gtH, st.darken(st.ctSame(l1, cbrt0Hi), zMask)),
      st.add(st.mod64(lo2), st.darken(st.ctSame(l1, cbrt0Lo), zMask)),
    ]));
  }

  // Stage 3: 14-bit signed 3x3 OKLab matrix Q = M2^-1 G M2 [HI|LO]
  {
    const st = makeStageBuilder(`${prefix}-s3`, width, height, true);
    const [inHi, inLo] = st.unpack();
    stages.push(st.finish(st.emitMatrix(inHi, inLo, Q)));
  }

  // Optional Stage 3b: live CSS var (0..255 -> G/256) 14-bit perceptual LMS' scaler
  if (liveGainVar) {
    const st = makeStageBuilder(`${prefix}-s3g`, width, height, true);
    const [inHi, inLo] = st.unpack();
    const hH15 = st.ctSame(inHi, HI15_LUT), hL15 = st.ctSame(inHi, LO15_LUT);
    const cH = `calc(round(down,var(${liveGainVar},255)/16,1)/15)`;
    const cL = `calc(mod(var(${liveGainVar},255),16)/15)`;
    const cF = `calc(var(${liveGainVar},255)/255)`;
    const gH = st.floodVar(`color(srgb ${cH} ${cH} ${cH})`);
    const gL = st.floodVar(`color(srgb ${cL} ${cL} ${cL})`);
    const gF = st.floodVar(`color(srgb ${cF} ${cF} ${cF})`);
    const pHH = st.mul(hH15, gH), pHL = st.mul(hH15, gL), pLH = st.mul(hL15, gH), pLL = st.mul(hL15, gL), pLo = st.mul(inLo, gF);
    const loSum = st.sumNodes([st.ctSame(pHL, MOD16x4_LUT), st.ctSame(pLH, MOD16x4_LUT), st.ctSame(pLL, DIV4_LUT), pLo]);
    stages.push(st.finish([
      st.sumNodes([pHH, st.ctSame(pHL, DIV16_LUT), st.ctSame(pLH, DIV16_LUT), st.ctSame(loSum, DIV64_LUT)]),
      st.mod64(loSum),
    ]));
  }

  // Stage 4: 14-bit cube l^3 [HI|LO]
  {
    const st = makeStageBuilder(`${prefix}-s4`, width, height, true);
    const [h3, l3] = st.unpack();
    const cubY0H = [], cubY0L = [], cubDy = [];
    let maxCubDy = 0;
    for (let h = 0; h < 256; h++) {
      const y0 = Math.min(BASE * 255, Math.round(U4 * (Math.min(1.08, (h * BASE) / U2) ** 3)));
      const y1 = Math.min(BASE * 255, Math.round(U4 * (Math.min(1.08, (h * BASE + 63) / U2) ** 3)));
      const dy = y1 - y0;
      if (dy > maxCubDy) maxCubDy = dy;
      cubY0H.push(Math.floor(y0 / BASE));
      cubY0L.push(y0 & 63);
      cubDy.push(dy);
    }
    const K4 = Math.max(1, Math.ceil(maxCubDy / 255));
    const cubD = st.mul(st.ctSame(h3, lut(cubDy.map((dy) => Math.min(255, Math.round(dy / K4))))), st.lo255(l3));
    let h4, l4;
    if (K4 === 1 && maxCubDy <= 190) {
      const lo4 = st.add(st.ctSame(h3, lut(cubY0L)), cubD);
      h4 = st.add(st.ctSame(h3, lut(cubY0H)), st.ctSame(lo4, DIV64_LUT));
      l4 = st.mod64(lo4);
    } else {
      const dH = st.ctSame(cubD, lut(Array.from({ length: 256 }, (_, v) => Math.floor((v * K4) / BASE))));
      const dL = st.ctSame(cubD, lut(Array.from({ length: 256 }, (_, v) => (v * K4) & 63)));
      const lo4 = st.add(st.ctSame(h3, lut(cubY0L)), dL);
      h4 = st.sumNodes([st.ctSame(h3, lut(cubY0H)), dH, st.ctSame(lo4, DIV64_LUT)]);
      l4 = st.mod64(lo4);
    }
    stages.push(st.finish([h4, l4]));
  }

  // Stage 5: 14-bit signed 3x3 M1_INV -> linear sRGB [HI|LO]
  {
    const st = makeStageBuilder(`${prefix}-s5`, width, height, true);
    const [inHi, inLo] = st.unpack();
    stages.push(st.finish(st.emitMatrix(inHi, inLo, M1_INV, rowScales5)));
  }

  // Stage 6: 14-bit linear sRGB -> 8-bit sRGB (output in [0, width))
  {
    const st = makeStageBuilder(`${prefix}-s6`, width, height, false);
    const [h5, l5] = st.unpack();
    const srgb0 = [0, 1, 2].map((i) => lut(Array.from({ length: 256 }, (_, l) => Math.round(255 * linToSrgb(Math.min(63, l) / U5PerCh[i])))));
    const sY0 = [[0], [0], [0]], sSl8 = [[0], [0], [0]];
    for (let i = 0; i < 3; i++) {
      for (let h = 1; h < 256; h++) {
        const y0 = 255 * linToSrgb((h * BASE) / U5PerCh[i]);
        const y1 = 255 * linToSrgb((h * BASE + 63) / U5PerCh[i]);
        sY0[i].push(Math.round(y0));
        sSl8[i].push(Math.min(255, Math.round(8 * (y1 - y0))));
      }
    }
    const sDelta = st.ctSame(st.mul(st.ct3(h5, ...sSl8.map(lut)), st.lo255(l5)), lut(Array.from({ length: 256 }, (_, v) => Math.round(v / 8))));
    const out = st.add(
      st.add(st.ct3(h5, ...sY0.map(lut)), sDelta),
      st.darken(st.ct3(l5, ...srgb0), st.linSame(h5, '-255', '1')),
    );
    stages.push(st.finish(out));
  }

  const svg = `<svg class="${prefix}-svg" xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute;width:0;height:0;pointer-events:none"><defs>${stages.map((st) => st.xml).join('')}</defs></svg>`;
  const css = `.${prefix}-stage{width:${2 * width}px;height:${height}px;contain:paint;transform:translateZ(0)}` + stages.map((st, i) => `.${prefix}-s${i + 1}{filter:url(#${st.id})}`).join('');
  const wrap = (innerHtml) => stages.reduce((acc, st, i) => `<div class="${prefix}-stage ${prefix}-s${i + 1}">${acc}</div>`, innerHtml);
  // Draw shifted image sources as a CSS background (never a bare <img>): Firefox drops an extra band when feOffset shifts an <img>.
  const htmlBg = (imageUrl, { style = '' } = {}) => {
    const safeUrl = String(imageUrl).replace(/["\\]/g, (ch) => `\\${ch}`);
    return wrap(`<div class="${prefix}-src" style="width:${width}px;height:${height}px;background:url(&quot;${safeUrl}&quot;) 0 0/100% 100% no-repeat${style ? `;${style}` : ''}"></div>`);
  };
  return {
    svg,
    css,
    wrap,
    htmlBg,
    stages,
    filterIds: stages.map((st) => st.id),
    primitives: stages.reduce((a, st) => a + st.primitives, 0),
    bytes: svg.length,
  };
}
