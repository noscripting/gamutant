// The picked color as HDR, in absolute terms: .hdr-abs reads .gamut-color-extract's --gamut-x, --gamut-y and --gamut-z

// parts, and the name as text that adds them up to the exact double), for its children to inherit:
//   --hdr-nits                    its luminance in cd/m² with HDR Reference White at 203 cd/m² (BT.2100-3 Table 10 Note 10a,
//                                 BT.2408-9 Table 1); --hdr-white (default 203) is that white
//   --hdr-r, -g, -b               its linear BT.2020 R, G, B in cd/m² (BT.2124-0 Annex 2 Conversion 1's matrix)
//   --hdr-pq-r, -g, -b, --hdr-pq-y    PQ non-linear values 0 to 1, each channel and the luminance (BT.2100-3 Table 4, the
//                                 OETF written as EOTF⁻¹, channels below 0 taken as 0)
//   --hdr-hlg-r, -g, -b, --hdr-hlg-y  HLG non-linear values for a 1 000 cd/m² display: the OOTF inverted at γ 1.2 (Table 5,
//                                 Note 5i), then the OETF (Table 5)
//   --hdr-tm-<peak>               the luminance it displays at, in cd/m², after BT.2408-9 Annex 5's EETF (BT.2390-8 §5.4.1)
//                                 on the luminance (its option 3, YRGB), from the whole PQ range (LB 0, LW 10 000) to a display
//                                 of that peak and 0.005 cd/m² black, for the peaks in DISPLAYS
//   --hdr-de-<peak>               ΔE_ITP (BT.2124-0 Annex 1) between the color and that displayed version
//   --hdr-hd-<peak>               the luminance an HLG display of that peak shows it at: BT.2100-3 Table 5's OOTF with the
//                                 system gamma of Note 5f (its extended formula outside 400 to 2 000 cd/m²)
//   --hdr-amb-<n>                 the same on a 1 000 cd/m² display in BT.2408-9 Table 5's rooms (ROOMS), the gamma
//                                 reduced for the surround by BT.2390-12 §6.2's line of best fit, 0.076 log10(L_amb / 5)
//   --hdr-a-r, -g, -b, --hdr-a-y, --hdr-a-x, --hdr-a-z, --hdr-a-de   BT.2446-1 §4.1 Method A, HDR (1 000 cd/m²) to SDR (100): the
//                                 SDR display's linear BT.2020 R, G, B and its luminance in cd/m², its XYZ in cd/m², and
//                                 ΔE_ITP from the color
//   --hdr-i, --hdr-t, --hdr-p     the color's ITP (BT.2124-0 Annex 1 steps 1 to 4; L, M, S below 0 taken as 0)

//   import { css, hdr, DISPLAYS, ROOMS } from './v03-hdr.mjs'
// Sources: Rec. ITU-R BT.2100-3 (02/2025), BT.2124-0 (01/2019); Rep. ITU-R BT.2408-9 (2026), BT.2390-8 (2020) and -12
// (2025), BT.2446-1 (2021), all from itu.int.

import { keep } from './keep.mjs';

// BT.2100-3 Table 4
export const PQ = { m1: 2610 / 16384, m2: 2523 / 4096 * 128, c1: 3424 / 4096, c2: 2413 / 4096 * 32, c3: 2392 / 4096 * 32 };
// E' from a luminance in cd/m² (EOTF⁻¹, Table 4 end) and back (the EOTF)
export const pqInv = (L) => { const y = Math.max(0, L) / 10000, p = y ** PQ.m1; return ((PQ.c1 + PQ.c2 * p) / (1 + PQ.c3 * p)) ** PQ.m2; };
export const pqEotf = (E) => { const p = E ** (1 / PQ.m2); return 10000 * (Math.max(p - PQ.c1, 0) / (PQ.c2 - PQ.c3 * p)) ** (1 / PQ.m1); };
// BT.2100-3 Table 5: a, b = 1 − 4a, c = 0.5 − a ln(4a) (Note 5c rounds them to 0.28466892 and 0.55991073)
export const HLG = { a: 0.17883277, b: 1 - 4 * 0.17883277, c: 0.5 - 0.17883277 * Math.log(4 * 0.17883277) };
export const hlgOetf = (E) => E <= 1 / 12 ? Math.sqrt(3 * E) : HLG.a * Math.log(12 * E - HLG.b) + HLG.c;
export const hlgOetfInv = (Ep) => Ep <= 0.5 ? Ep * Ep / 3 : (Math.exp((Ep - HLG.c) / HLG.a) + HLG.b) / 12;
// Note 5f: the system gamma for a display's nominal peak, the extended formula outside 400 to 2 000 cd/m²
export const hlgGamma = (Lw) => Lw >= 400 && Lw <= 2000 ? 1.2 + 0.42 * Math.log10(Lw / 1000) : 1.2 * 1.111 ** Math.log2(Lw / 1000);
// BT.2390-12 §6.2, the line of best fit: the gamma for a surround brighter than the reference 5 cd/m²
export const surroundGamma = (gammaRef, Lamb) => gammaRef - 0.076 * Math.log10(Lamb / 5);

export const WHITE = 203; // cd/m², HDR Reference White (BT.2100-3 Table 10 Note 10a; BT.2408-9 Table 1)
export const HLG_PEAK = 1000; // cd/m², the nominal display HLG levels are quoted for (BT.2100-3 Table 5; BT.2408-9 §3.2)
export const DISPLAYS = [1000, 600, 400, 100]; // target peaks, cd/m² (BT.2390-8 Fig. 20: "display white level as low as 100")
export const LMIN = 0.005, LB = 0, LW = 10000; // target black (BT.2390-12 §5.4's reference black); the whole PQ range (Annex 5)
export const ROOMS = [[25, 'office, sunny day'], [15, 'office, cloudy day'], [10, 'edit suite'], [5, 'grading suite'], [0.5, 'production gallery']]; // BT.2408-9 Table 5, cd/m²

// BT.2124-0 Annex 2 Conversion 1: XYZ (D65) to linear BT.2020 RGB
export const XYZ_TO_RGB = [[1.716651187971268, -0.355670783776392, -0.253366281373660], [-0.666684351832489, 1.616481236634939, 0.015768545813911], [0.017639857445311, -0.042770613257809, 0.942103121235474]];
// BT.2020's primaries and D65 as CSS Color 4's lin_2020_to_XYZ writes them (exact rationals)
export const RGB_TO_XYZ = [[63426534 / 99577255, 20160776 / 139408157, 47086771 / 278816314], [26158966 / 99577255, 472592308 / 697040785, 8267143 / 139408157], [0, 19567812 / 697040785, 295819943 / 278816314]];
// BT.2100-3 Table 7 (PQ): RGB to LMS, L'M'S' to I, CT, CP; Table 5's luminance weights; Table 6's color difference divisors
export const LMS = [[1688, 2146, 262], [683, 2951, 462], [99, 309, 3688]].map((r) => r.map((v) => v / 4096));
export const ICTCP = [[0.5, 0.5, 0], [6610 / 4096, -13613 / 4096, 7003 / 4096], [17933 / 4096, -17390 / 4096, -543 / 4096]];
export const YW = [0.2627, 0.6780, 0.0593], CB = 1.8814, CR = 1.4746;
const mm = (M, v) => M.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);

// BT.2408-9 Annex 5 (BT.2390-8 §5.4.1): the EETF on one PQ value, from LB..LW to Lmin..Lmax
export function eetf(Ep, Lmax, Lmin = LMIN, lb = LB, lw = LW) {
  const n = (L) => (pqInv(L) - pqInv(lb)) / (pqInv(lw) - pqInv(lb));
  const E1 = (Ep - pqInv(lb)) / (pqInv(lw) - pqInv(lb)), minLum = n(Lmin), maxLum = n(Lmax), KS = 1.5 * maxLum - 0.5, b = minLum;
  const T = (E1 - KS) / (1 - KS), P = (2 * T ** 3 - 3 * T ** 2 + 1) * KS + (T ** 3 - 2 * T ** 2 + T) * (1 - KS) + (-2 * T ** 3 + 3 * T ** 2) * maxLum;
  const E2 = E1 < KS ? E1 : P, E3 = E2 + b * (1 - E2) ** 4;
  return E3 * (pqInv(lw) - pqInv(lb)) + pqInv(lb);
}
// BT.2124-0 Annex 1 steps 1 to 4: ITP from linear BT.2020 RGB in cd/m²; step 5: ΔE_ITP
export const itp = (rgb) => { const [I, Ct, Cp] = mm(ICTCP, mm(LMS, rgb).map((v) => pqInv(Math.max(0, v)))); return [I, 0.5 * Ct, Cp]; };
export const deltaE = (a, b) => 720 * Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
// BT.2446-1 §4.1 Method A (Tables 2 and 3): linear BT.2020 RGB normalized to 1 000 cd/m² in, the SDR display's linear
// RGB in cd/m² out (its 100 cd/m² peak, the signal's 2.4 power undone, R'G'B' clamped to the SDR range)
export const RHO_HDR = 1 + 32 * (1000 / 10000) ** (1 / 2.4), RHO_SDR = 1 + 32 * (100 / 10000) ** (1 / 2.4);
export function methodA(rgb) {
  const [Rp, Gp, Bp] = rgb.map((v) => Math.max(0, v) ** (1 / 2.4)), Yp = YW[0] * Rp + YW[1] * Gp + YW[2] * Bp;
  const Ypp = Math.log(1 + (RHO_HDR - 1) * Yp) / Math.log(RHO_HDR);
  const Yc = Ypp <= 0.7399 ? 1.0770 * Ypp : Ypp < 0.9909 ? -1.1510 * Ypp ** 2 + 2.7811 * Ypp - 0.6302 : 0.5 * Ypp + 0.5;
  const Ysdr = (RHO_SDR ** Yc - 1) / (RHO_SDR - 1), f = Yp > 0 ? Ysdr / (1.1 * Yp) : 0;
  const Cb = f * (Bp - Yp) / CB, Cr = f * (Rp - Yp) / CR, Yt = Ysdr - Math.max(0.1 * Cr, 0);
  const Rt = Yt + CR * Cr, Bt = Yt + CB * Cb, Gt = (Yt - YW[0] * Rt - YW[2] * Bt) / YW[1];
  return { Yp, Ysdr, Cb, Cr, Yt, rgb: [Rt, Gt, Bt].map((v) => 100 * Math.min(1, Math.max(0, v)) ** 2.4) };
}

// everything the sheet writes, from a color's xyz-d65 (white's Y 1), as a flat object keyed like the properties
export function hdr([X, Y, Z], white = WHITE) {
  const o = {}, nits = Y * white, rgb = mm(XYZ_TO_RGB, [X, Y, Z]).map((v) => v * white);
  o.nits = nits; [o.r, o.g, o.b] = rgb;
  [o['pq-r'], o['pq-g'], o['pq-b']] = rgb.map(pqInv); o['pq-y'] = pqInv(nits);
  const Ys = (nits / HLG_PEAK) ** (1 / 1.2), scale = HLG_PEAK * Ys ** 0.2; // Note 5i: Y_S from Y_D at α 1 000, γ 1.2
  [o['hlg-r'], o['hlg-g'], o['hlg-b']] = rgb.map((v) => hlgOetf(Math.max(0, v) / Math.max(1e-9, scale))); o['hlg-y'] = hlgOetf(Ys);
  const I1 = itp(rgb); [o.i, o.t, o.p] = I1;
  for (const d of DISPLAYS) {
    const L = pqEotf(eetf(o['pq-y'], d)), k = L / Math.max(nits, LMIN);
    o[`tm-${d}`] = L; o[`de-${d}`] = deltaE(I1, itp(rgb.map((v) => v * k)));
    o[`hd-${d}`] = d * Ys ** hlgGamma(d);
  }
  ROOMS.forEach(([Lamb], n) => { o[`amb-${n}`] = HLG_PEAK * Ys ** surroundGamma(1.2, Lamb); });
  const a = methodA(rgb.map((v) => v / 1000));
  [o['a-r'], o['a-g'], o['a-b']] = a.rgb; o['a-y'] = YW[0] * a.rgb[0] + YW[1] * a.rgb[1] + YW[2] * a.rgb[2];
  [o['a-x'], , o['a-z']] = mm(RGB_TO_XYZ, a.rgb); o['a-de'] = deltaE(I1, itp(a.rgb));
  return o;
}

// ---- the sheet
const f = (x) => String(x); // every constant as the double JS worked out (CSS reads 1e-7 as a number)
const pqInvCSS = (L) => `pow((${f(PQ.c1)} + ${f(PQ.c2)} * pow(max(0, ${L}) / 10000, ${f(PQ.m1)})) / (1 + ${f(PQ.c3)} * pow(max(0, ${L}) / 10000, ${f(PQ.m1)})), ${f(PQ.m2)})`;
const pqEotfCSS = (E) => `10000 * pow(max(pow(${E}, ${f(1 / PQ.m2)}) - ${f(PQ.c1)}, 0) / (${f(PQ.c2)} - ${f(PQ.c3)} * pow(${E}, ${f(1 / PQ.m2)})), ${f(1 / PQ.m1)})`;
// the OETF's log branch is evaluated below 1/12 too, where 12E − b can be negative: floored at 0.7 there, under the
// branch's own minimum 1 − b = 0.71533108, so the floor never changes a value the branch uses
const hlgOetfCSS = (E) => `((1 - clamp(0, sign(${E} - ${f(1 / 12)}), 1)) * sqrt(3 * max(0, ${E})) + clamp(0, sign(${E} - ${f(1 / 12)}), 1) * (${f(HLG.a)} * log(max(12 * ${E} - ${f(HLG.b)}, 0.7)) + ${f(HLG.c)}))`;
const row = (M, k, v = ['var(--hdr-r)', 'var(--hdr-g)', 'var(--hdr-b)']) => `(${f(M[k][0])} * ${v[0]} + ${f(M[k][1])} * ${v[1]} + ${f(M[k][2])} * ${v[2]})`;

export function css() {
  const props = [], decls = [];

  // that adds them up, so the next step and the children read the double calc() worked out, not a 6-digit print
  const put = (name, value) => { const k = keep(`--hdr-${name}`, `(${value})`); props.push(...k.props); decls.push(...k.decls); };
  const NITS = 'var(--hdr-nits)', YS = 'var(--hdr-ys)', RGB = ['var(--hdr-r)', 'var(--hdr-g)', 'var(--hdr-b)'];
  put('nits', 'var(--gamut-y) * var(--hdr-white, 203)');
  ['r', 'g', 'b'].forEach((c, k) => put(c, `${row(XYZ_TO_RGB, k, ['var(--gamut-x)', 'var(--gamut-y)', 'var(--gamut-z)'])} * var(--hdr-white, 203)`));
  put('ys', `pow(max(0, ${NITS}) / ${HLG_PEAK}, ${f(1 / 1.2)})`); // Note 5i: Y_S from Y_D at α 1 000, γ 1.2
  ['r', 'g', 'b'].forEach((c, k) => put(`pq-${c}`, pqInvCSS(RGB[k])));
  put('pq-y', pqInvCSS(NITS));
  ['r', 'g', 'b'].forEach((c, k) => put(`hlg-${c}`, hlgOetfCSS(`(max(0, ${RGB[k]}) / max(1e-9, ${HLG_PEAK} * pow(${YS}, 0.2)))`)));
  put('hlg-y', hlgOetfCSS(YS));
  // ITP of the color
  ['l', 'm', 's'].forEach((c, k) => put(c, row(LMS, k, RGB)));
  const LMSC = ['var(--hdr-l)', 'var(--hdr-m)', 'var(--hdr-s)'];
  ['l', 'm', 's'].forEach((c, k) => put(`${c}p`, pqInvCSS(LMSC[k])));
  const LP = ['var(--hdr-lp)', 'var(--hdr-mp)', 'var(--hdr-sp)'];
  put('i', row(ICTCP, 0, LP)); put('t', `0.5 * ${row(ICTCP, 1, LP)}`); put('p', row(ICTCP, 2, LP));
  // the EETF to each display, on the luminance; ΔE_ITP from the color (its LMS scaled by the luminance ratio, taken
  // at the display's black for a color darker than it); HLG displays
  // E1, the PQ value normalized to LB..LW (Annex 5: PQ(LB) is the EOTF⁻¹ of 0, c1^m2, not 0)
  const PB = pqInv(LB), PR = pqInv(LW) - PB, norm = (L) => (pqInv(L) - PB) / PR, B = norm(LMIN);
  put('e1', `(var(--hdr-pq-y) - ${f(PB)}) / ${f(PR)}`);
  for (const d of DISPLAYS) {
    const ML = norm(d), KS = 1.5 * ML - 0.5, T = `((var(--hdr-e1) - ${f(KS)}) / ${f(1 - KS)})`;
    const P = `((2 * pow(${T}, 3) - 3 * pow(${T}, 2) + 1) * ${f(KS)} + (pow(${T}, 3) - 2 * pow(${T}, 2) + ${T}) * ${f(1 - KS)} + (-2 * pow(${T}, 3) + 3 * pow(${T}, 2)) * ${f(ML)})`;
    const S = `clamp(0, sign(var(--hdr-e1) - ${f(KS)}), 1)`;
    put(`e2-${d}`, `(1 - ${S}) * var(--hdr-e1) + ${S} * ${P}`);
    put(`tm-${d}`, pqEotfCSS(`((var(--hdr-e2-${d}) + ${f(B)} * pow(1 - var(--hdr-e2-${d}), 4)) * ${f(PR)} + ${f(PB)})`));
    const K = `(var(--hdr-tm-${d}) / max(${NITS}, ${LMIN}))`;
    ['l', 'm', 's'].forEach((c, k) => put(`${c}p-${d}`, pqInvCSS(`${LMSC[k]} * ${K}`)));
    const L2 = ['l', 'm', 's'].map((c) => `var(--hdr-${c}p-${d})`);
    put(`de-${d}`, `720 * hypot(var(--hdr-i) - ${row(ICTCP, 0, L2)}, var(--hdr-t) - 0.5 * ${row(ICTCP, 1, L2)}, var(--hdr-p) - ${row(ICTCP, 2, L2)})`);
    put(`hd-${d}`, `${d} * pow(${YS}, ${f(hlgGamma(d))})`);
  }
  ROOMS.forEach(([Lamb], n) => put(`amb-${n}`, `${HLG_PEAK} * pow(${YS}, ${f(surroundGamma(1.2, Lamb))})`));
  // BT.2446-1 Method A
  ['r', 'g', 'b'].forEach((c, k) => put(`a-${c}p`, `pow(max(0, ${RGB[k]}) / 1000, ${f(1 / 2.4)})`));
  put('a-yp', row([YW], 0, ['var(--hdr-a-rp)', 'var(--hdr-a-gp)', 'var(--hdr-a-bp)']));
  put('a-ypp', `log(1 + ${f(RHO_HDR - 1)} * var(--hdr-a-yp)) / ${f(Math.log(RHO_HDR))}`);
  const Y = 'var(--hdr-a-ypp)', S1 = `(1 - clamp(0, sign(${Y} - 0.7399), 1))`, S3 = `clamp(0, sign(${Y} - 0.9909) + 1, 1)`;
  put('a-yc', `${S1} * 1.0770 * ${Y} + (1 - ${S1} - ${S3}) * (2.7811 * ${Y} - 1.1510 * pow(${Y}, 2) - 0.6302) + ${S3} * (0.5 * ${Y} + 0.5)`);
  put('a-ysdr', `(pow(${f(RHO_SDR)}, var(--hdr-a-yc)) - 1) / ${f(RHO_SDR - 1)}`);
  const F = `(var(--hdr-a-ysdr) / max(1e-9, 1.1 * var(--hdr-a-yp)))`;
  put('a-cb', `${F} * (var(--hdr-a-bp) - var(--hdr-a-yp)) / ${f(CB)}`); put('a-cr', `${F} * (var(--hdr-a-rp) - var(--hdr-a-yp)) / ${f(CR)}`);
  put('a-yt', 'var(--hdr-a-ysdr) - max(0.1 * var(--hdr-a-cr), 0)');
  const RT = `(var(--hdr-a-yt) + ${f(CR)} * var(--hdr-a-cr))`, BT = `(var(--hdr-a-yt) + ${f(CB)} * var(--hdr-a-cb))`;
  put('a-r', `100 * pow(clamp(0, ${RT}, 1), 2.4)`); put('a-b', `100 * pow(clamp(0, ${BT}, 1), 2.4)`);
  put('a-g', `100 * pow(clamp(0, (var(--hdr-a-yt) - ${f(YW[0])} * ${RT} - ${f(YW[2])} * ${BT}) / ${f(YW[1])}, 1), 2.4)`);
  const A = ['var(--hdr-a-r)', 'var(--hdr-a-g)', 'var(--hdr-a-b)'];
  put('a-y', row([YW], 0, A)); put('a-x', row(RGB_TO_XYZ, 0, A)); put('a-z', row(RGB_TO_XYZ, 2, A));
  for (const [k, c] of [[0, 'l'], [1, 'm'], [2, 's']]) put(`a-${c}p`, pqInvCSS(row(LMS, k, A)));
  const LA = ['var(--hdr-a-lp)', 'var(--hdr-a-mp)', 'var(--hdr-a-sp)'];
  put('a-de', `720 * hypot(var(--hdr-i) - ${row(ICTCP, 0, LA)}, var(--hdr-t) - 0.5 * ${row(ICTCP, 1, LA)}, var(--hdr-p) - ${row(ICTCP, 2, LA)})`);
  return `/* .hdr-abs: the color as HDR in absolute terms, from .gamut-color-extract's --gamut-x, -y, -z (hdr reference: BT.2100-3,
   BT.2124-0, BT.2408-9 Annex 5, BT.2390-12 §6.2, BT.2446-1 §4.1). Every number kept as unround.css keeps one: children
   inherit --hdr-<name> as text that holds the exact double. */
${props.join('\n')}
.hdr-abs {
  ${decls.join('\n  ')}
}
`;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) process.stdout.write(css());
