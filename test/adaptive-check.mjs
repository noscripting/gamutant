// Checks --gamut-method: adaptive on .gamut-fit-screen (Chrome, WebKit, Firefox) and --gamut-fit-screen() (Chrome), to every
// --gamut-target (srgb, display-p3, rec2020, a98-rgb, prophoto-rgb): Björn Ottosson's gamut_clip_adaptive_L0_L_cusp,
// alpha 0.05 (bottosson.github.io/posts/gamutclipping/), for that gamut. The reference, in Color.js 0.7.1: a color inside
// the gamut is unchanged; L >= 1 is white and L <= 0 black; else, in OKLab at the color's hue, the point where the segment
// from (L0, 0) to (L, C) leaves the gamut (bisected 50 times), L0 = Lcusp + 0.5 sgn(Ld) (e1 - sqrt(e1^2 - 2 k |Ld|)),
// Ld = L - Lcusp, k = 2 (Ld > 0 ? 1 - Lcusp : Lcusp), e1 = k / 2 + |Ld| + alpha C / k, the cusp (the most chroma at that
// hue) found numerically, independent of the sheet's hexagon. Within 2/255 a channel in the target's encoded channels
// (rec2020 by BT.2020's curve, as the engines encode it); the input's alpha kept within 1/255. Random colors out of and
// in each gamut, and the ends.
// The cusp's notches are reported apart (see hexChroma below).
// Usage: node test/adaptive-check.mjs [colors=60]   (SHEET= another sheet, ENGINES= some engines)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pick, open, runEngines } from './engines.mjs';
import { withFunctions } from './ref/classes.mjs';
const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
const css = withFunctions(readFileSync(process.env.SHEET ?? new URL('../gamutant.css', import.meta.url), 'utf8'));
const N = +(process.argv[2] ?? (process.env.QUICK ? 20 : 60));
// a target: the space its gamut is tested in (linear light) and the one compared (its encoding)
const TARGETS = { srgb: ['srgb-linear', 'srgb'], 'display-p3': ['p3-linear', 'p3'], rec2020: ['rec2020-linear', '--rec2020-oetf'], 'a98-rgb': ['a98rgb-linear', 'a98rgb'], 'prophoto-rgb': ['prophoto-linear', 'prophoto'] };
const engine = (s) => s.replace(/^color\(rec2020 /, 'color(--rec2020-oetf ');
// Precompute Color.js 0.7.1's exact linear-RGB <-> LMS matrices once to avoid ~8M Color object allocations in bisections
const mm3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const OK_LMS = Color.Space.get('oklab').M.LabtoLMS, LMS_OK = Color.Space.get('oklab').M.LMStoLab;
const LMS_XYZ = Color.Space.get('oklab').M.LMStoXYZ, XYZ_LMS = Color.Space.get('oklab').M.XYZtoLMS;
const basisMat = (fn) => {
  const cols = [0, 1, 2].map((k) => fn([+(k === 0), +(k === 1), +(k === 2)]));
  return [0, 1, 2].map((r) => [cols[0][r], cols[1][r], cols[2][r]]);
};
const M_LIN = Object.fromEntries(Object.entries(TARGETS).map(([t, [linSp]]) => {
  const fromXYZ = basisMat((v) => new Color('xyz-d65', v).to(linSp).coords);
  const toXYZ = basisMat((v) => new Color(linSp, v).to('xyz-d65').coords);
  return [t, { lmsToLin: mm3(fromXYZ, LMS_XYZ), linToLms: mm3(XYZ_LMS, toXYZ) }];
}));
const lin = (L, a, b, t) => {
  const m = M_LIN[t].lmsToLin;
  const l = (OK_LMS[0][0] * L + OK_LMS[0][1] * a + OK_LMS[0][2] * b) ** 3;
  const mv = (OK_LMS[1][0] * L + OK_LMS[1][1] * a + OK_LMS[1][2] * b) ** 3;
  const s = (OK_LMS[2][0] * L + OK_LMS[2][1] * a + OK_LMS[2][2] * b) ** 3;
  return [m[0][0] * l + m[0][1] * mv + m[0][2] * s, m[1][0] * l + m[1][1] * mv + m[1][2] * s, m[2][0] * l + m[2][1] * mv + m[2][2] * s];
};
const linToOklch = (rgb, t) => {
  const m = M_LIN[t].linToLms;
  const l = Math.cbrt(m[0][0] * rgb[0] + m[0][1] * rgb[1] + m[0][2] * rgb[2]);
  const mv = Math.cbrt(m[1][0] * rgb[0] + m[1][1] * rgb[1] + m[1][2] * rgb[2]);
  const s = Math.cbrt(m[2][0] * rgb[0] + m[2][1] * rgb[1] + m[2][2] * rgb[2]);
  const L = LMS_OK[0][0] * l + LMS_OK[0][1] * mv + LMS_OK[0][2] * s;
  const a = LMS_OK[1][0] * l + LMS_OK[1][1] * mv + LMS_OK[1][2] * s;
  const b = LMS_OK[2][0] * l + LMS_OK[2][1] * mv + LMS_OK[2][2] * s;
  return [L, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360];
};
const inside = (L, a, b, t, eps = 1e-7) => {
  const m = M_LIN[t].lmsToLin;
  const l = (OK_LMS[0][0] * L + OK_LMS[0][1] * a + OK_LMS[0][2] * b) ** 3;
  const mv = (OK_LMS[1][0] * L + OK_LMS[1][1] * a + OK_LMS[1][2] * b) ** 3;
  const s = (OK_LMS[2][0] * L + OK_LMS[2][1] * a + OK_LMS[2][2] * b) ** 3;
  const r = m[0][0] * l + m[0][1] * mv + m[0][2] * s; if (r < -eps || r > 1 + eps) return false;
  const g = m[1][0] * l + m[1][1] * mv + m[1][2] * s; if (g < -eps || g > 1 + eps) return false;
  const bl = m[2][0] * l + m[2][1] * mv + m[2][2] * s; return bl >= -eps && bl <= 1 + eps;
};
const maxC = (L, a_, b_, t) => { let lo = 0, hi = 1.5; for (let k = 0; k < 50; k++) { const m = (lo + hi) / 2; inside(L, m * a_, m * b_, t) ? (lo = m) : (hi = m); } return lo; };
function cusp(a_, b_, t) {
  let best = [0, 0]; for (let L = 0.01; L < 1; L += 0.01) { const c = maxC(L, a_, b_, t); if (c > best[1]) best = [L, c]; }
  let lo = Math.max(0, best[0] - 0.01), hi = Math.min(1, best[0] + 0.01);
  for (let k = 0; k < 60; k++) { const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3; maxC(m1, a_, b_, t) < maxC(m2, a_, b_, t) ? (lo = m1) : (hi = m2); }
  return [(lo + hi) / 2, maxC((lo + hi) / 2, a_, b_, t)];
}
// Where a hue's slice of the gamut has a notch (near blue: sRGB 264.05-264.21deg, rec2020 near 245deg), the most
// chroma found from the grey axis (the reference's cusp) is less than the most chroma of the slice (its point on the
// cube's hexagon of edges, Ottosson's cusp and the sheet's): there the two cusps differ and so do the maps. Such colors
// are counted apart and not failed: their hue's hexagon chroma (the most, of the hexagon's points within 0.3deg) is more
// than 0.01 over the reference's. So are prophoto-rgb's hues from 192.5 to 225deg, past the visible, where a hue meets
// its hexagon up to three times (to 206deg), the reference's cusp jumps from one part to another between nearby hues,
// and on its blue-magenta edge the hue turns about 1,000deg a unit of s, more than the sheet's hexagon Newton steps
// resolve (oklch(0.1405 0.4032 212.31): the sheet's cusp at hue 206.4, 13.5/255 off in WebKit, whose prophoto-rgb
// conversion gives negative channels as 0, so its exit can't correct for it).
const hexS = (s) => [Math.min(1, Math.max(0, Math.abs(s - 3) - 1)), Math.min(1, Math.max(0, 2 - Math.abs(s - 2))), Math.min(1, Math.max(0, 2 - Math.abs(s - 4)))];
const HEX = {};
const hexChroma = (h, t) => { const pts = (HEX[t] ??= Array.from({ length: 12000 }, (_, i) => linToOklch(hexS(i / 2000), t)));
  let c = 0; for (const [, pc, ph] of pts) if (Math.abs(((ph - h + 540) % 360) - 180) < 0.3) c = Math.max(c, pc); return c; };
const notch = {};
// The hue's crossing of the hexagon with the most chroma (the cached points, then 50 halvings in s). Where it holds
// more chroma than the scan from the grey axis but under the notch's 0.01 more, the reference takes it: at prophoto-rgb's
// L 0.99 and hues about 100 to 110 the cusp is the tip of a sliver the axis's bisection misses (2026-11-22: at 105deg
// L 0.985885 C 0.263414 for the scan's L 0.985570 C 0.263330, which moved L0 and the exit by up to 5/255)
const hexCuspAt = (h, t) => { hexChroma(h, t); const pts = HEX[t], at = (s) => linToOklch(hexS(s), t), d = (s) => ((at(s)[2] - h + 540) % 360) - 180;
  let best = null;
  for (let i = 0; i < pts.length; i++) { const p0 = pts[i][2], p1 = pts[(i + 1) % pts.length][2], d0 = ((p0 - h + 540) % 360) - 180, d1 = ((p1 - h + 540) % 360) - 180;
    if (!(d0 * d1 <= 0) || Math.abs(d0 - d1) > 20) continue;
    let lo = i / 2000, hi = (i + 1) / 2000; for (let k = 0; k < 50; k++) { const m = (lo + hi) / 2; d(lo) * d(m) <= 0 ? (hi = m) : (lo = m); }
    const [L, C] = at(lo); if (!best || C > best[1]) best = [L, C]; }
  return best; };
function adaptive(input, t) {
  const sp = TARGETS[t][1], [L, a, b] = new Color(input).to('oklab').coords.map((v) => v || 0);
  if (L >= 1) return new Color('white').to(sp).coords;
  if (L <= 0) return new Color('black').to(sp).coords;
  if (inside(L, a, b, t, 0)) return null; // the engine's own conversion of the input
  const C = Math.max(1e-5, Math.hypot(a, b)), a_ = a / C, b_ = b / C; let [Lc, Cc] = cusp(a_, b_, t);
  const h = (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;
  if (hexChroma(h, t) > Cc + 0.01 || (t === 'prophoto-rgb' && h >= 192.5 && h <= 225)) notch[`${t} ${input}`] = true;
  else { const x = hexCuspAt(h, t); if (x && x[1] > Cc) [Lc, Cc] = x; }
  const Ld = L - Lc, k = 2 * (Ld > 0 ? 1 - Lc : Lc), e1 = 0.5 * k + Math.abs(Ld) + 0.05 * C / k;
  const L0 = Lc + 0.5 * Math.sign(Ld) * (e1 - Math.sqrt(e1 * e1 - 2 * k * Math.abs(Ld)));
  let lo = 0, hi = 1; for (let n = 0; n < 50; n++) { const m = (lo + hi) / 2, Lm = L0 * (1 - m) + m * L; inside(Lm, m * C * a_, m * C * b_, t) ? (lo = m) : (hi = m); }
  return new Color('oklab', [L0 * (1 - lo) + lo * L, lo * C * a_, lo * C * b_]).to(sp).coords;
}
let seed = 9449; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, f = (x, d = 4) => (+x).toFixed(d);
const INS = Array.from({ length: N }, (_, i) => `oklch(${f(0.02 + rnd() * 0.96)} ${f(i % 6 === 5 ? rnd() * 0.08 : rnd() * (i % 3 ? 0.45 : 0.9))} ${f(rnd() * 360, 2)}${i % 10 === 9 ? ` / ${f(0.2 + rnd() * 0.7, 2)}` : ''})`)
  .concat(['oklch(1 0.3 30)', 'oklch(0 0.3 30)', 'oklch(0.99 0.12 182.55)', 'oklch(0.3 0.3 264)', 'color(display-p3 0 1 0)', 'oklch(0.52 1.2 220)', 'oklch(0.7 0.4 200)', 'oklch(0.45 0.5 264.1)', 'oklch(0.3 0.4 200)', 'oklch(0.9 2 30)', 'oklch(0.9 2 150)', 'oklch(0.7 0.8 30)']);
// near prophoto-rgb's yellow cusp, lightness 0.9 to 0.97 (a review, 2026-11-01: WebKit 26.4 gave oklch(0.95 0.25 100)
// 141/255 off, its prophoto-rgb conversion dropping blue under 0)
for (const L of [0.9, 0.93, 0.95, 0.97]) for (let h = 75; h <= 115; h += 10) for (const C of [0.25, 0.4]) INS.push(`oklch(${L} ${C} ${h})`);
// and at lightness 0.99, hues 95 to 115, where to prophoto-rgb the segment leaves a sliver of the gamut and comes back:
// two Newton steps from the triangle fell short there, up to 43.6/255 (2026-11-22; SPEC G17 set them apart until
// 2026-11-23)
for (let h = 95; h <= 115; h += 5) for (const C of [0.25, 0.4, 0.7, 1, 2, 4]) INS.push(`oklch(0.99 ${C} ${h})`);
const want = {}; for (const t of Object.keys(TARGETS)) want[t] = INS.map((c) => adaptive(c, t));
// The cusp as the most chroma where a hue meets prophoto-rgb's hexagon three times (192.6 to 206deg): a color at the
// cusp's lightness, chroma 2, exits at the cusp itself (a review, 2026-10-28: the sheet took the first
// meeting, chroma 0.44 at 195deg for 1.47, and its steps carried chroma through alpha, clamped at 1, 198deg)
const hexCusp = (h, t) => { const at = (s) => linToOklch(hexS(s), t), d = (s) => ((at(s)[2] - h + 540) % 360) - 180;
  let best = null; for (let i = 0; i < 60000; i++) { let lo = i / 10000, hi = (i + 1) / 10000; if (d(lo) * d(hi) > 0 || Math.abs(d(lo) - d(hi)) > 20) continue;
    for (let k = 0; k < 50; k++) { const m = (lo + hi) / 2; d(lo) * d(m) <= 0 ? (hi = m) : (lo = m); }
    const [L, C] = at(lo); if (!best || C > best.C) best = { L, C, want: new Color(TARGETS[t][0], hexS(lo)).to(TARGETS[t][1]).coords }; }
  return best; };
const CUSPS = [195, 198].map((h) => { const c = hexCusp(h, 'prophoto-rgb'); return { input: `oklch(${c.L.toFixed(9)} 2 ${h})`, want: c.want }; });
const INS_META = INS.map((c) => { const k = new Color(c); return { alpha: k.alpha, cIn: k.to('oklch').coords[1] }; });
// the class reads --gamut-method and --gamut-target from the parent; the function reads them from the element (every
// other color), or takes them as arguments where the element's own say otherwise
const html = (fn) => `<!doctype html><style>${css}</style><body>${Object.keys(TARGETS).map((t) => `<div style="--gamut-target: ${t}; --gamut-method: adaptive">${INS.map((c, i) => `${fn
  ? `<i data-t="${t}" data-i="${i}" style="${i % 2 ? `--gamut-target: srgb; --gamut-method: css; background: --gamut-fit-screen(${c}, ${t}, adaptive)` : `background: --gamut-fit-screen(${c})`}"></i>`
  : `<i class="gamut-fit-screen" data-t="${t}" data-i="${i}" style="--gamut-in: ${c}; background: var(--gamut-out)"></i>`}<s data-t="${t}" data-i="${i}" style="background: color(from ${c} ${t} r g b / alpha)"></s>`).join('')}</div>`).join('')}
<div style="--gamut-target: prophoto-rgb; --gamut-method: adaptive">${CUSPS.map((c) => (fn ? `<u style="background: --gamut-fit-screen(${c.input})"></u>` : `<u class="gamut-fit-screen" style="--gamut-in: ${c.input}; background: var(--gamut-out)"></u>`)).join('')}</div></body>`;
const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (eng) => {
  const lines = []; let badAny = false;
  const runForm = async (fn) => {
    const { browser, page } = await open(eng);
    let got, cusps;
    try {
      await page.setContent(html(fn), { timeout: 300000 });
      got = await page.evaluate(() => [...document.querySelectorAll('i, s')].map((e) => [e.tagName, e.dataset.t, +e.dataset.i, getComputedStyle(e).backgroundColor]));
      cusps = await page.evaluate(() => [...document.querySelectorAll('u')].map((e) => getComputedStyle(e).backgroundColor));
    } finally { await browser.close(); }
    const fLines = []; let fBad = false;
    const offC = CUSPS.map((c, k) => { const have = new Color(cusps[k]).to('prophoto').coords, d = Math.max(...have.map((v, j) => Math.abs((v ?? 0) - c.want[j]))) * 255;
      return d <= 2 ? null : `${c.input}: ${cusps[k]} want ${c.want.map((v) => (v * 255).toFixed(1)).join(' ')} (${d.toFixed(1)}/255)`; }).filter(Boolean);
    fBad ||= offC.length > 0;
    fLines.push(`${eng[0]} ${fn ? 'function' : 'class'} prophoto-rgb at the cusp, 192.6 to 206deg: ${CUSPS.length - offC.length} of ${CUSPS.length} within 2/255${offC.length ? `; off: ${offC.join(' | ')}` : ''}`);
    const own = Object.fromEntries(got.filter(([tag]) => tag === 'S').map(([, t, i, bg]) => [`${t} ${i}`, bg]));
    const res = {};
    for (const [tag, t, i, bg] of got) {
      if (tag !== 'I') continue;
      const r = (res[t] ??= { n: 0, bad: [], worst: 0, notch: [], more: [] }), sp = TARGETS[t][1], { alpha, cIn } = INS_META[i];
      const w = want[t][i] ?? new Color(engine(own[`${t} ${i}`])).to(sp).coords;
      let have, a, cObj; try { cObj = new Color(engine(bg)); have = cObj.to(sp).coords; a = cObj.alpha; } catch { r.n++; r.bad.push(`${INS[i]}: ${bg}`); continue; }
      const d = Math.max(...have.map((v, k) => Math.abs((v ?? 0) - w[k]))) * 255, da = Math.abs(a - alpha) * 255;
      // the method moves a color along the segment to its anchor: never to more chroma than its own, notches included
      // (to prophoto-rgb oklch(0.3 0.4 200) came out at chroma 1, a review, 2026-10-28)
      const cOut = cObj.to('oklch').coords[1];
      // (by more than 0.01, half OKLab's 0.02 noticeable difference: Chrome 155 gives a near-black 0.005 more to prophoto-rgb)
      if (want[t][i] !== null && cOut > cIn + 0.01) r.more.push(`${INS[i]}: chroma ${cOut.toFixed(4)}`);
      // a notch excuses the channels only: alpha and finite channels still hold there
      if (notch[`${t} ${INS[i]}`]) { if (!(da <= 1) || !have.every((v) => Number.isFinite(v ?? 0))) r.bad.push(`${INS[i]}: ${bg}, alpha or channels lost in a notch`); r.notch.push(`${INS[i]} ${d.toFixed(1)}/255`); continue; }
      r.n++; r.worst = Math.max(r.worst, d);
      if (!(d <= 2 && da <= 1)) r.bad.push(`${INS[i]}: ${bg} want ${w.map((v) => (v * 255).toFixed(1)).join(' ')}`);
    }
    for (const [t, r] of Object.entries(res)) {
      fBad ||= r.bad.length > 0 || r.more.length > 0;
      if (r.more.length) fLines.push(`FAIL ${eng[0]} ${fn ? 'function' : 'class'} ${t}: more chroma than the input: ${r.more.join(', ')}`);
      fLines.push(`${eng[0]} ${fn ? 'function' : 'class'} ${t}: ${r.n - r.bad.length} of ${r.n} within 2/255 (worst ${r.worst.toFixed(2)})${r.notch.length ? `; in a notch, apart: ${r.notch.join(', ')}` : ''}${r.bad.length ? `; off: ${r.bad.slice(0, 8).join(' | ')}` : ''}`);
    }
    return { fBad, fLines };
  };
  const forms = await Promise.all((eng[0] === 'Chrome' ? [false, true] : [false]).map(runForm));
  for (const { fBad, fLines } of forms) { badAny ||= fBad; lines.push(...fLines); }
  return { badAny, lines };
});
let failed = false;
for (const r of runs) { failed ||= r.badAny; for (const l of r.lines) console.log(l); }
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
