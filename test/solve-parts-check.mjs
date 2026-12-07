// Checks the six 1-element extractor & nonlinear solver parts in gamutant.css across Chrome, WebKit, and Firefox:
//   .gamut-extract-24    24-bit bit-exact RGB extractor (0/255 error + live mutation + 0 rest transitions)
//   .gamut-apca-text     0-frame 4-observer APCA W3 + Machado 2009 CVD-safe contrast
//   .gamut-wcag-cvd      0-frame 4-observer WCAG 2.1 + Machado 2009 CVD-safe contrast
//   .gamut-brand-repair  2D (L, H) APCA + mutual CVD peer-separation brand repair
//   .gamut-theme-solve   6D coupled foreground+background APCA + CVD theme optimizer
//   .gamut-paint-unmix   24-bit 3D 4-pigment physical Kubelka-Munk inverse paint unmixer
// Usage: node test/solve-parts-check.mjs   (SHEET=, ENGINES=)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pick, open, runEngines } from './engines.mjs';
import { MACHADO } from './vendor/v05-solver.mjs';
import { LINEAR_TO_XYZ } from '../src/modules/active-set-gma.mjs';

const Color = createRequire(import.meta.url)('colorjs.io').default;
const css = readFileSync(process.env.SHEET ?? new URL('../dist/all.css', import.meta.url), 'utf8');

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const mul3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const inv3 = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
  return [[A / det, (c * h - b * i) / det, (b * f - c * e) / det], [B / det, (a * i - c * g) / det, (c * d - a * f) / det], [C / det, (b * g - a * h) / det, (a * e - b * d) / det]];
};
const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const eotf = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const oetf = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * clamp01(c) ** (1 / 2.4) - 0.055);
const toSrgb = (s) => new Color(s).to('srgb').coords.map(clamp01);
const toSrgbLin = (s) => new Color(s).to('srgb-linear').coords;
const X2S = inv3(LINEAR_TO_XYZ.srgb);
const wideMetrics = (dest) => {
  const OUT = mul3(X2S, LINEAR_TO_XYZ[dest]), IN = inv3(OUT), Yw = LINEAR_TO_XYZ[dest][1];
  const toDestLin = (s) => mv(IN, toSrgbLin(s)).map(clamp01);
  const simDestLin = (lin, mat, sev = 1) => {
    const M = mul3(IN, mul3(mat, OUT));
    return [0, 1, 2].map((i) => clamp01((1 - sev) * lin[i] + sev * (M[i][0] * lin[0] + M[i][1] * lin[1] + M[i][2] * lin[2])));
  };
  const yAp = (lin) => { const y = Yw[0] * lin[0] + Yw[1] * lin[1] + Yw[2] * lin[2]; return y < 0.022 ? y + (0.022 - y) ** 1.414 : y; };
  const apca = (fgL, bgL) => {
    const yt = yAp(fgL), yb = yAp(bgL);
    const s = yb >= yt ? (yb ** 0.56 - yt ** 0.57) * 1.14 : (yt ** 0.62 - yb ** 0.65) * 1.14;
    return s < 0.1 ? 0 : (s - 0.027) * 100;
  };
  const wcag = (fgL, bgL) => {
    const l1 = Yw[0] * fgL[0] + Yw[1] * fgL[1] + Yw[2] * fgL[2], l2 = Yw[0] * bgL[0] + Yw[1] * bgL[1] + Yw[2] * bgL[2];
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  return {
    toDestLin,
    min4Apca: (fg, bg, sev = 1) => {
      const f = toDestLin(fg), b = toDestLin(bg);
      return Math.min(apca(f, b), ...['protan', 'deutan', 'tritan'].map((k) => apca(simDestLin(f, MACHADO[k], sev), simDestLin(b, MACHADO[k], sev))));
    },
    min4Wcag: (fg, bg, sev = 1) => {
      const f = toDestLin(fg), b = toDestLin(bg);
      return Math.min(wcag(f, b), ...['protan', 'deutan', 'tritan'].map((k) => wcag(simDestLin(f, MACHADO[k], sev), simDestLin(b, MACHADO[k], sev))));
    },
    wcagExact: (fg, bg) => wcag(toDestLin(fg), toDestLin(bg)),
    apcaSigned: (fg, bg) => {
      const yt = yAp(toDestLin(fg)), yb = yAp(toDestLin(bg));
      const s = yb >= yt ? (yb ** 0.56 - yt ** 0.57) * 1.14 : (yb ** 0.65 - yt ** 0.62) * 1.14;
      return Math.abs(s) < 0.1 ? 0 : (s > 0 ? (s - 0.027) : (s + 0.027)) * 100;
    },
  };
};
const P3M = wideMetrics('display-p3'), REC20M = wideMetrics('rec2020');
const outOfSrgbMargin = (s) => {
  const c = new Color(s).to('srgb').coords;
  return Math.max(...c.map((v) => Math.max(-v, v - 1)));
};
const simCvd = (srgb, mat, sev = 1) => {
  const lin = srgb.map(eotf);
  const out = [0, 1, 2].map((i) => clamp01((1 - sev) * lin[i] + sev * (mat[i][0] * lin[0] + mat[i][1] * lin[1] + mat[i][2] * lin[2])));
  return out.map(oetf);
};
const yApca = ([r, g, b]) => {
  const y = 0.2126729 * r ** 2.4 + 0.7151522 * g ** 2.4 + 0.072175 * b ** 2.4;
  return y < 0.022 ? y + (0.022 - y) ** 1.414 : y;
};
const apcaAbs = (fg, bg) => {
  const yt = yApca(fg), yb = yApca(bg);
  const s = yb >= yt ? (yb ** 0.56 - yt ** 0.57) * 1.14 : (yt ** 0.62 - yb ** 0.65) * 1.14;
  return s < 0.1 ? 0 : (s - 0.027) * 100;
};
const wcagRatio = (fg, bg) => {
  const y = (c) => { const [r, g, b] = c.map(eotf); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const l1 = y(fg), l2 = y(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
const min4Apca = (fg, bg, sev = 1) => Math.min(
  apcaAbs(fg, bg),
  ...['protan', 'deutan', 'tritan'].map((k) => apcaAbs(simCvd(fg, MACHADO[k], sev), simCvd(bg, MACHADO[k], sev))),
);
const min4Wcag = (fg, bg, sev = 1) => Math.min(
  wcagRatio(fg, bg),
  ...['protan', 'deutan', 'tritan'].map((k) => wcagRatio(simCvd(fg, MACHADO[k], sev), simCvd(bg, MACHADO[k], sev))),
);
const okDist = (a, b) => {
  const pa = new Color('srgb', a).to('oklab').coords, pb = new Color('srgb', b).to('oklab').coords;
  return Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
};
const min4Sep = (a, b, sev = 1) => Math.min(
  okDist(a, b),
  ...['protan', 'deutan', 'tritan'].map((k) => okDist(simCvd(a, MACHADO[k], sev), simCvd(b, MACHADO[k], sev))),
);

const EX24_CASES = [
  [210, 90, 45], [0, 0, 0], [255, 255, 255], [17, 134, 243], [128, 64, 192], [250, 12, 99],
];
const APCA_CASES = [
  ['#12161e', '#eb2d2d', 75, 1], ['#ffffff', '#22c55e', 60, 1], ['#0f172a', '#3b82f6', 70, 0.7], ['#f8fafc', '#d97706', 65, 1],
];
const WCAG_CASES = [
  ['#12161e', '#eb2d2d', 4.5, 1], ['#ffffff', '#22c55e', 4.5, 1], ['#0f172a', '#3b82f6', 7.0, 1], ['#f8fafc', '#d97706', 4.5, 0.5],
];

const html = [
  ...EX24_CASES.map(([r, g, b], i) => `<div id="ex${i}" class="gamut-extract-24" style="--gamut-in:rgb(${r} ${g} ${b})"><i></i></div>`),
  ...APCA_CASES.map(([bg, fg, lc, sev], i) => `<p id="ap${i}" class="gamut-apca-text" style="--gamut-bg:${bg};--gamut-fg:${fg};--gamut-lc:${lc};--gamut-severity:${sev};color:var(--gamut-text)">A</p>`),
  ...WCAG_CASES.map(([bg, fg, ratio, sev], i) => `<p id="wc${i}" class="gamut-wcag-cvd" style="--gamut-bg:${bg};--gamut-fg:${fg};--gamut-ratio:${ratio};--gamut-severity:${sev};color:var(--gamut-text)">W</p>`),
  `<div id="br0" class="gamut-brand-repair" style="--gamut-bg:#ffffff;--gamut-in:#22c55e;--gamut-peer:#eab308;--gamut-lc:60;--gamut-sep:0.16;--gamut-severity:1;background:var(--gamut-out)"><i></i></div>`,
  `<div id="th0" class="gamut-theme-solve" style="--gamut-fg:rgb(235 88 68);--gamut-bg:rgb(142 54 58);--gamut-lc:75;--gamut-severity:1;color:var(--gamut-fg-out);background:var(--gamut-bg-out)">T</div>`,
  `<div id="pu0" class="gamut-paint-unmix" style="--gamut-in:rgb(126 62 128);background:var(--gamut-out)"><i></i><div id="pu1" class="gamut-paint-unmix" style="--gamut-in:rgb(220 200 40);background:var(--gamut-out)"><i></i></div></div>`,
  // Wide-gamut contrast solvers + contrast-score under Display P3 & Rec. 2020 (vivid P3 brand must stay outside sRGB!)
  `<div style="--gamut-target:display-p3">
    <p id="apP3" class="gamut-apca-text" style="--gamut-bg:#0a0c10;--gamut-fg:color(display-p3 0 0.92 0.12);--gamut-lc:70;--gamut-severity:1;color:var(--gamut-text)">P3</p>
    <p id="wcP3" class="gamut-wcag-cvd" style="--gamut-bg:#0a0c10;--gamut-fg:color(display-p3 0 0.92 0.12);--gamut-ratio:7;--gamut-severity:1;color:var(--gamut-text)">P3</p>
    <div id="brP3" class="gamut-brand-repair" style="--gamut-bg:#0a0c10;--gamut-in:color(display-p3 0.96 0.08 0.14);--gamut-peer:color(display-p3 0.1 0.85 0.2);--gamut-lc:50;--gamut-sep:0.16;--gamut-severity:1;background:var(--gamut-out)"></div>
    <div id="thP3" class="gamut-theme-solve" style="--gamut-fg:color(display-p3 0.98 0.25 0.15);--gamut-bg:color(display-p3 0.45 0.08 0.12);--gamut-lc:75;--gamut-severity:1;color:var(--gamut-fg-out);background:var(--gamut-bg-out)">T</div>
    <div id="csP3" class="gamut-contrast-score" style="--gamut-fg:color(display-p3 0 1 0);--gamut-bg:#000000"><i></i></div>
  </div>`,
  `<div style="--gamut-target:rec2020">
    <p id="apR2" class="gamut-apca-text" style="--gamut-bg:#0a0c10;--gamut-fg:color(rec2020 0 0.85 0.1);--gamut-lc:70;--gamut-severity:1;color:var(--gamut-text)">R2</p>
    <p id="wcR2" class="gamut-wcag-cvd" style="--gamut-bg:#0a0c10;--gamut-fg:color(rec2020 0 0.85 0.1);--gamut-ratio:7;--gamut-severity:1;color:var(--gamut-text)">R2</p>
    <div id="csR2" class="gamut-contrast-score" style="--gamut-fg:color(rec2020 0 1 0);--gamut-bg:#000000"><i></i></div>
  </div>`,
].join('');

const settle = (page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
});

const runs = await runEngines(pick(['Chrome', 'WebKit', 'Firefox']), async (e) => {
  const { browser, page } = await open(e);
  const name = e[0];
  try {
    await page.setContent(`<style>${css}</style>${html}`, { timeout: 120000 });
    await settle(page);
    const got = await page.evaluate(({ nEx, nAp, nWc }) => {
      const st = (id) => getComputedStyle(document.getElementById(id));
      const ex = Array.from({ length: nEx }, (_, i) => {
        const s = getComputedStyle(document.getElementById(`ex${i}`).firstElementChild);
        return [+s.getPropertyValue('--gamut-r'), +s.getPropertyValue('--gamut-g'), +s.getPropertyValue('--gamut-b')];
      });
      const exAnims = document.getElementById('ex0').getAnimations({ subtree: true }).length;
      const ap = Array.from({ length: nAp }, (_, i) => st(`ap${i}`).color);
      const wc = Array.from({ length: nWc }, (_, i) => st(`wc${i}`).color);
      const brEl = document.getElementById('br0'), br = getComputedStyle(brEl).backgroundColor;
      const brCh = getComputedStyle(brEl.firstElementChild);
      const brPose = { dl: +brCh.getPropertyValue('--gamut-dl'), dh: +brCh.getPropertyValue('--gamut-dh') };
      const thS = st('th0'), th = { fg: thS.color, bg: thS.backgroundColor };
      const puEl = document.getElementById('pu0'), puS = getComputedStyle(puEl), puP = getComputedStyle(puEl.firstElementChild);
      const pu1El = document.getElementById('pu1'), pu1P = getComputedStyle(pu1El.firstElementChild);
      const pu = {
        out: puS.backgroundColor,
        w: [1, 2, 3, 4].map((k) => +puP.getPropertyValue(`--gamut-w${k}`)),
        wNested: [1, 2, 3, 4].map((k) => +pu1P.getPropertyValue(`--gamut-w${k}`)),
        anims: puEl.getAnimations({ subtree: true }).length,
      };
      const restTrans = document.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition && a.playState === 'running').length;
      const csRead = (id) => {
        const s = getComputedStyle(document.getElementById(id).firstElementChild);
        return { wcag: +s.getPropertyValue('--gamut-wcag'), apca: +s.getPropertyValue('--gamut-apca') };
      };
      const wide = {
        apP3: st('apP3').color,
        wcP3: st('wcP3').color,
        brP3: st('brP3').backgroundColor,
        thP3: { fg: st('thP3').color, bg: st('thP3').backgroundColor },
        csP3: csRead('csP3'),
        apR2: st('apR2').color,
        wcR2: st('wcR2').color,
        csR2: csRead('csR2'),
      };
      return { ex, exAnims, ap, wc, br, brPose, th, pu, restTrans, wide };
    }, { nEx: EX24_CASES.length, nAp: APCA_CASES.length, nWc: WCAG_CASES.length });

    const bad = [];
    let exErr = 0;
    if (got.exAnims !== 0) bad.push(`extract-24 anims=${got.exAnims}`);
    got.ex.forEach((rgb, i) => {
      const exp = EX24_CASES[i];
      const d = Math.max(Math.abs(rgb[0] - exp[0]), Math.abs(rgb[1] - exp[1]), Math.abs(rgb[2] - exp[2]));
      exErr = Math.max(exErr, d);
      if (d !== 0) bad.push(`extract-24[${i}] got [${rgb}] expected [${exp}]`);
    });
    got.ap.forEach((col, i) => {
      const [bg, , lc, sev] = APCA_CASES[i];
      const m = min4Apca(toSrgb(col), toSrgb(bg), sev);
      if (m < lc - 1.5) bad.push(`apca-text[${i}] min4Lc=${m.toFixed(1)} < ${lc}`);
    });
    got.wc.forEach((col, i) => {
      const [bg, , ratio, sev] = WCAG_CASES[i];
      const m = min4Wcag(toSrgb(col), toSrgb(bg), sev);
      if (m < ratio - 0.15) bad.push(`wcag-cvd[${i}] min4Wcag=${m.toFixed(2)} < ${ratio}`);
    });
    const brLc = min4Apca(toSrgb(got.br), toSrgb('#ffffff'), 1);
    const brSep = min4Sep(toSrgb(got.br), toSrgb('#eab308'), 1);
    if (brLc < 58 || brSep < 0.14) bad.push(`brand-repair min4Lc=${brLc.toFixed(1)} min4Sep=${brSep.toFixed(3)}`);
    const thLc = min4Apca(toSrgb(got.th.fg), toSrgb(got.th.bg), 1);
    if (thLc < 72) bad.push(`theme-solve min4Lc=${thLc.toFixed(1)} < 75`);
    const puSum = got.pu.w.reduce((a, b) => a + b, 0);
    const puNestedSum = got.pu.wNested.reduce((a, b) => a + b, 0);
    const puNestedDiff = Math.max(...got.pu.w.map((v, i) => Math.abs(v - got.pu.wNested[i])));
    const puDe = okDist(toSrgb(got.pu.out), toSrgb('rgb(126 62 128)'));
    if (Math.abs(puSum - 100) > 1.5 || Math.abs(puNestedSum - 100) > 1.5 || puNestedDiff < 5 || puDe > 0.03 || got.pu.anims !== 0) bad.push(`paint-unmix sum=${puSum.toFixed(1)} nestedSum=${puNestedSum.toFixed(1)} diff=${puNestedDiff.toFixed(1)} dE_OK=${puDe.toFixed(4)} anims=${got.pu.anims}`);
    if (!(got.brPose.dl > 0 && got.brPose.dl < 1)) bad.push(`brand-repair child pose dl=${got.brPose.dl} dh=${got.brPose.dh}`);

    // Wide-gamut contrast assertions (Display P3 & Rec. 2020 luminance + vivid P3 preservation outside sRGB!)
    const apP3Lc = P3M.min4Apca(got.wide.apP3, '#0a0c10', 1);
    const apP3Vivid = outOfSrgbMargin(got.wide.apP3);
    if (apP3Lc < 68 || apP3Vivid < 0.05) bad.push(`apca-text[P3] min4Lc=${apP3Lc.toFixed(1)} outOfSrgb=${apP3Vivid.toFixed(3)} (${got.wide.apP3})`);
    const wcP3R = P3M.min4Wcag(got.wide.wcP3, '#0a0c10', 1);
    const wcP3Vivid = outOfSrgbMargin(got.wide.wcP3);
    if (wcP3R < 6.8 || wcP3Vivid < 0.05) bad.push(`wcag-cvd[P3] min4Wcag=${wcP3R.toFixed(2)} outOfSrgb=${wcP3Vivid.toFixed(3)} (${got.wide.wcP3})`);
    const brP3Lc = P3M.min4Apca(got.wide.brP3, '#0a0c10', 1);
    const brP3Vivid = outOfSrgbMargin(got.wide.brP3);
    if (brP3Lc < 48 || brP3Vivid < 0.01) bad.push(`brand-repair[P3] min4Lc=${brP3Lc.toFixed(1)} outOfSrgb=${brP3Vivid.toFixed(3)} (${got.wide.brP3})`);
    const thP3Lc = P3M.min4Apca(got.wide.thP3.fg, got.wide.thP3.bg, 1);
    if (thP3Lc < 72) bad.push(`theme-solve[P3] min4Lc=${thP3Lc.toFixed(1)} < 75`);
    const apR2Lc = REC20M.min4Apca(got.wide.apR2, '#0a0c10', 1);
    const wcR2R = REC20M.min4Wcag(got.wide.wcR2, '#0a0c10', 1);
    if (apR2Lc < 68 || wcR2R < 6.8) bad.push(`rec2020 contrast apLc=${apR2Lc.toFixed(1)} wcR=${wcR2R.toFixed(2)}`);
    const csP3WantW = P3M.wcagExact('color(display-p3 0 1 0)', '#000000');
    const csR2WantW = REC20M.wcagExact('color(rec2020 0 1 0)', '#000000');
    if (Math.abs(got.wide.csP3.wcag - csP3WantW) > 0.35 || Math.abs(got.wide.csR2.wcag - csR2WantW) > 0.45) {
      bad.push(`contrast-score wide P3=${got.wide.csP3.wcag.toFixed(2)} (want ${csP3WantW.toFixed(2)}) R2=${got.wide.csR2.wcag.toFixed(2)} (want ${csR2WantW.toFixed(2)})`);
    }

    // Live mutation check on extract-24, apca-text, brand-repair, and paint-unmix
    await page.evaluate(() => {
      document.getElementById('ex0').style.setProperty('--gamut-in', 'rgb(42 199 123)');
      document.getElementById('ap0').style.setProperty('--gamut-bg', '#ffffff');
      document.getElementById('br0').style.setProperty('--gamut-bg', '#0b0f19');
      document.getElementById('pu0').style.setProperty('--gamut-in', 'rgb(245 220 32)');
    });
    await settle(page);
    const mut = await page.evaluate(() => {
      const s = getComputedStyle(document.getElementById('ex0').firstElementChild);
      const brCh = getComputedStyle(document.getElementById('br0').firstElementChild);
      const puP = getComputedStyle(document.getElementById('pu0').firstElementChild);
      return {
        ex: [+s.getPropertyValue('--gamut-r'), +s.getPropertyValue('--gamut-g'), +s.getPropertyValue('--gamut-b')],
        ap: getComputedStyle(document.getElementById('ap0')).color,
        brDl: +brCh.getPropertyValue('--gamut-dl'),
        puW: [1, 2, 3, 4].map((k) => +puP.getPropertyValue(`--gamut-w${k}`)),
        restTrans: document.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition && a.playState === 'running').length,
      };
    });
    if (mut.ex.join(',') !== '42,199,123') bad.push(`mut extract-24 got [${mut.ex}]`);
    const mutApLc = min4Apca(toSrgb(mut.ap), toSrgb('#ffffff'), 1);
    if (mutApLc < 73) bad.push(`mut apca-text min4Lc=${mutApLc.toFixed(1)}`);
    if (Math.abs(mut.brDl - got.brPose.dl) < 0.05) bad.push(`mut brand-repair dl stayed ${mut.brDl} (was ${got.brPose.dl})`);
    const mutPuDiff = Math.max(...mut.puW.map((v, i) => Math.abs(v - got.pu.w[i])));
    if (mutPuDiff < 20 || mut.puW[1] < 70) bad.push(`mut paint-unmix w=[${mut.puW}] (was [${got.pu.w}])`);
    if (got.restTrans !== 0 || mut.restTrans !== 0) bad.push(`restTrans ${got.restTrans}/${mut.restTrans}`);

    return { bad: bad.length > 0, line: `${bad.length ? 'FAIL' : 'PASS'} ${name}: extract-24 err=${exErr}/255, apca-text 4/4, wcag-cvd 4/4, brand-repair Lc=${brLc.toFixed(1)} sep=${brSep.toFixed(3)}, theme-solve Lc=${thLc.toFixed(1)}, paint-unmix dE_OK=${puDe.toFixed(4)}, restTrans=${mut.restTrans}${bad.length ? `\n  ${bad.join('\n  ')}` : ''}` };
  } finally {
    await browser.close();
  }
});
let fail = 0;
for (const r of runs) { if (r.bad) fail++; console.log(r.line); }
process.exit(fail ? 1 : 0);
