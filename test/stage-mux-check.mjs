// 3-engine oracle verification for src/modules/stage-mux.mjs:
//   1. .target-fit  : zero-@container, zero-if(), same-element --gamut-target keyword dispatcher
//                     (screen | srgb | display-p3 | a98-rgb | rec2020 | prophoto-rgb) + inherit/override + live mutations
//   2. .pipe-v2     : zero-wrapper, zero-@container, zero-if() runtime-programmable 2-stage (8x8 = 64 combos)
//                     color pipeline driven purely by --gamut-op-1 / --gamut-op-2 custom properties
//   3. Closed-loop  : .pipe-v2 + zero-child ::before 24-bit self-readback (::after anchor-size() resume) on ONE element
import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { open, pick, runEngines } from './engines.mjs';
import {
  sameElementTargetFitPart,
  pipeV2Part,
  PIPE_V2_OPS,
  emitZeroChildSelfReadbackCss,
} from '../src/modules/stage-mux.mjs';
import { MACHADO_MATRICES as MACHADO } from '../src/modules/common.mjs';
import { RELIGHT_MATRICES } from '../src/modules/relight.mjs';
import { xyzMatrixRows } from '../src/modules/rcs-macros.mjs';

const targetCss = sameElementTargetFitPart();
const pipeV2Css = pipeV2Part();
const selfRbCss = [
  `@property --gamut--loop-c { syntax: '<color>'; inherits: false; initial-value: color(srgb 0 0 0 / 1); }`,
  `@property --gamut-r { syntax: '<integer>'; inherits: true; initial-value: 0; }`,
  `@property --gamut-g { syntax: '<integer>'; inherits: true; initial-value: 0; }`,
  `@property --gamut-b { syntax: '<integer>'; inherits: true; initial-value: 0; }`,
  `.loop-el { position: relative; --gamut--loop-c: color(from var(--gamut-pipe-out) srgb round(clamp(0, r, 1) * 255, 1) round(clamp(0, g, 1) * 255, 1) round(clamp(0, b, 1) * 255, 1) / 1); }`,
  emitZeroChildSelfReadbackCss({
    cls: '.loop-el',
    resProp: '--gamut--loop-c',
    space: 'srgb',
    specs: [
      { outProp: '--gamut-r', bits: 8, min: 0, max: 255, chExpr: 'r' },
      { outProp: '--gamut-g', bits: 8, min: 0, max: 255, chExpr: 'g' },
      { outProp: '--gamut-b', bits: 8, min: 0, max: 255, chExpr: 'b' },
    ],
  }),
].join('\n');

const br11 = (s) => brotliCompressSync(Buffer.from(s), {
  params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 },
}).length;

const stats = (name, css) => ({
  name,
  rawB: Buffer.byteLength(css),
  br11B: br11(css),
  atProps: (css.match(/@property\b/g) || []).length,
  atContainers: (css.match(/@container\b/g) || []).length,
  ifCalls: (css.match(/\bif\s*\(/g) || []).length,
});

const sTarget = stats('target-fit', targetCss);
const sPipe = stats('pipe-v2', pipeV2Css);
console.log(`sizes: target-fit ${sTarget.rawB} B raw / ${sTarget.br11B} B br11 (${sTarget.atProps} @property, ${sTarget.atContainers} @container, ${sTarget.ifCalls} if())`);
console.log(`sizes: pipe-v2    ${sPipe.rawB} B raw / ${sPipe.br11B} B br11 (${sPipe.atProps} @property, ${sPipe.atContainers} @container, ${sPipe.ifCalls} if())`);

if (sTarget.atContainers !== 0 || sTarget.ifCalls !== 0 || sPipe.atContainers !== 0 || sPipe.ifCalls !== 0) {
  console.error('FAIL: mux modules must emit 0 @container and 0 if()');
  process.exit(1);
}

// Reference standalone expressions matching pipeV2StageExprs (evaluated natively by each engine as ground truth)
const CH_RGB = ['r', 'g', 'b'];
const cvdExpr = (src, kind) => `color(from ${src} srgb-linear ${MACHADO[kind].map((row, i) => {
  const ci = CH_RGB[i];
  const terms = row.map((v, j) => [j, +v.toPrecision(4)]).filter(([j]) => j !== i).map(([j, v], idx) => {
    const abs = String(Math.abs(v));
    const diff = `(${CH_RGB[j]} - ${ci})`;
    return idx === 0 ? `${v < 0 ? '-' : ''}${abs} * ${diff}` : `${v < 0 ? ' - ' : ' + '}${abs} * ${diff}`;
  }).join('');
  return `clamp(0, ${ci} + (${terms}), 1)`;
}).join(' ')} / alpha)`;

const refStage = (opName, src) => {
  switch (opName) {
    case 'pass': return src;
    case 'fit-srgb': return `color(from ${src} srgb clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha)`;
    case 'fit-p3': return `color(from ${src} display-p3 clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha)`;
    case 'hdr-reinhard': return `color(from ${src} srgb-linear calc(r / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) calc(g / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) calc(b / (1 + max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b))) / alpha)`;
    case 'cvd-deutan': return cvdExpr(src, 'deutan');
    case 'relight-a': return `color(from ${src} xyz-d65 ${xyzMatrixRows(RELIGHT_MATRICES.a.eye, { prec: 5 })} / alpha)`;
    case 'tint': return `color-mix(in oklab, white 25%, ${src})`;
    case 'contrast-text': return `color-mix(in srgb-linear, color(from contrast-color(${src}) srgb-linear r g b / none), color(from ${src} srgb-linear none none none / alpha))`;
    default: throw new Error(`unknown op ${opName}`);
  }
};

const TARGETS = ['screen', 'srgb', 'display-p3', 'a98-rgb', 'rec2020', 'prophoto-rgb'];
const WIDE_IN = 'oklch(0.70 0.30 145 / 0.65)';
const HDR_IN = 'color(srgb-linear 2.4 0.8 0.3 / 0.7)';

const PIPE_PAIRS = [
  ['pass', 'pass', WIDE_IN],
  ['fit-srgb', 'pass', WIDE_IN],
  ['fit-p3', 'pass', WIDE_IN],
  ['hdr-reinhard', 'pass', HDR_IN],
  ['cvd-deutan', 'pass', WIDE_IN],
  ['relight-a', 'pass', WIDE_IN],
  ['tint', 'pass', WIDE_IN],
  ['contrast-text', 'pass', WIDE_IN],
  // Chained 2-stage live pipelines
  ['hdr-reinhard', 'fit-srgb', HDR_IN],
  ['hdr-reinhard', 'relight-a', HDR_IN],
  ['cvd-deutan', 'fit-srgb', WIDE_IN],
  ['relight-a', 'fit-p3', WIDE_IN],
  ['tint', 'cvd-deutan', WIDE_IN],
  ['fit-p3', 'contrast-text', WIDE_IN],
  ['fit-srgb', 'tint', WIDE_IN],
  ['relight-a', 'tint', WIDE_IN],
  ['cvd-deutan', 'relight-a', WIDE_IN],
  ['hdr-reinhard', 'tint', HDR_IN],
  ['fit-p3', 'relight-a', WIDE_IN],
  ['tint', 'contrast-text', WIDE_IN],
];

const LOOP_CASES = [
  ['pass', 'fit-srgb', 'color(display-p3 0.95 0.25 0.15)'],
  ['cvd-deutan', 'fit-srgb', 'rgb(220 40 60)'],
  ['tint', 'fit-srgb', 'rgb(30 90 180)'],
  ['relight-a', 'fit-srgb', 'rgb(120 190 210)'],
];

const html = `<!doctype html><meta charset="utf-8"><style>
${targetCss}
${pipeV2Css}
${selfRbCss}
.read-out { color: color(from var(--gamut-out) srgb-linear r g b / alpha); }
.read-pipe { color: color(from var(--gamut-pipe-out) srgb-linear r g b / alpha); }
</style><body>
  <!-- 1. Same-element --gamut-target tests -->
  ${TARGETS.map((t, k) => `<i id="tf-${k}" class="target-fit read-out" style="--gamut-in:${WIDE_IN}; --gamut-target:${t}"></i>`).join('')}
  ${TARGETS.slice(1).map((t, k) => `<i id="rtf-${k + 1}" style="color: color(from color(from ${WIDE_IN} ${t} clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1) / alpha) srgb-linear r g b / alpha)"></i>`).join('')}
  <div style="--gamut-target: rec2020"><i id="tf-inh" class="target-fit read-out" style="--gamut-in:${WIDE_IN}"></i></div>
  <div style="--gamut-target: srgb"><i id="tf-ovr" class="target-fit read-out" style="--gamut-in:${WIDE_IN}; --gamut-target: display-p3"></i></div>
  <i id="tf-live" class="target-fit read-out" style="--gamut-in:${WIDE_IN}; --gamut-target: srgb"></i>

  <!-- 2. Runtime-programmable .pipe-v2 tests (8 single + 12 chained = 20 live pipelines) -->
  ${PIPE_PAIRS.map(([o1, o2, inp], i) =>
    `<i id="pv-${i}" class="pipe-v2 read-pipe" style="--gamut-in:${inp}; --gamut-op-1:var(--gamut-op-${o1}); --gamut-op-2:var(--gamut-op-${o2})"></i>`
  ).join('')}
  ${PIPE_PAIRS.map(([o1, o2, inp], i) => {
    const s1 = refStage(o1, inp);
    const s2 = refStage(o2, s1);
    return `<i id="rpv-${i}" style="color: color(from ${s2} srgb-linear r g b / alpha)"></i>`;
  }).join('')}
  <i id="pv-live" class="pipe-v2 read-pipe" style="--gamut-in:${WIDE_IN}; --gamut-op-1:var(--gamut-op-pass); --gamut-op-2:var(--gamut-op-pass)"></i>

  <!-- 3. Closed-loop zero-child .pipe-v2 + ::before 24-bit self-readback -->
  <div id="loop" class="pipe-v2 loop-el read-pipe" style="--gamut-in:${LOOP_CASES[0][2]}; --gamut-op-1:var(--gamut-op-${LOOP_CASES[0][0]}); --gamut-op-2:var(--gamut-op-${LOOP_CASES[0][1]})"></div>
</body>`;

let failures = 0;
await runEngines(pick(), async (eng) => {
  const [name] = eng;
  const session = await open(eng);
  try {
    const page = session.page;
    await page.setContent(html);
    const res = await page.evaluate(({ targets, pipePairs, pipeOps, loopCases }) => {
      const parseLin = (str) => {
        const m = str.match(/srgb-linear\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)(?:\s*\/\s*([-\d.e+]+))?/i);
        if (!m) return null;
        return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), m[4] !== undefined ? parseFloat(m[4]) : 1];
      };
      const diff4 = (a, b) => (!a || !b ? 999 : Math.max(...a.map((v, i) => Math.abs(v - b[i]))));
      const errs = [];

      const anims = document.getAnimations().length;
      const fonts = document.fonts.size;
      if (anims !== 0) errs.push(`animations=${anims}`);
      if (fonts !== 0) errs.push(`fonts=${fonts}`);

      // Screen gamut check (screen matches @media (color-gamut: rec2020|p3) else srgb)
      const screenSpace = matchMedia('(color-gamut: rec2020)').matches ? 'rec2020'
        : matchMedia('(color-gamut: p3)').matches ? 'display-p3' : 'srgb';
      const screenIdx = targets.indexOf(screenSpace);
      const scrGot = parseLin(getComputedStyle(document.getElementById('tf-0')).color);
      const scrRef = parseLin(getComputedStyle(document.getElementById(`rtf-${screenIdx}`)).color);
      if (diff4(scrGot, scrRef) > 1e-3) errs.push(`target-fit screen (${screenSpace}) diff=${diff4(scrGot, scrRef)}`);

      let targetWorst = diff4(scrGot, scrRef);
      for (let k = 1; k < targets.length; k++) {
        const g = parseLin(getComputedStyle(document.getElementById(`tf-${k}`)).color);
        const r = parseLin(getComputedStyle(document.getElementById(`rtf-${k}`)).color);
        const d = diff4(g, r);
        if (d > targetWorst) targetWorst = d;
        if (d > 1e-3) errs.push(`target-fit ${targets[k]} diff=${d}`);
      }
      const inhD = diff4(parseLin(getComputedStyle(document.getElementById('tf-inh')).color), parseLin(getComputedStyle(document.getElementById('rtf-4')).color));
      const ovrD = diff4(parseLin(getComputedStyle(document.getElementById('tf-ovr')).color), parseLin(getComputedStyle(document.getElementById('rtf-2')).color));
      if (inhD > 1e-3) errs.push(`target-fit inherit diff=${inhD}`);
      if (ovrD > 1e-3) errs.push(`target-fit override diff=${ovrD}`);

      const tfLive = document.getElementById('tf-live');
      for (let k = 1; k < targets.length; k++) {
        tfLive.style.setProperty('--gamut-target', targets[k]);
        const g = parseLin(getComputedStyle(tfLive).color);
        const r = parseLin(getComputedStyle(document.getElementById(`rtf-${k}`)).color);
        if (diff4(g, r) > 1e-3) errs.push(`target-fit live mut ${targets[k]} diff=${diff4(g, r)}`);
      }

      // Pipe v2: 20 combinations
      let pipeWorst = 0;
      for (let i = 0; i < pipePairs.length; i++) {
        const g = parseLin(getComputedStyle(document.getElementById(`pv-${i}`)).color);
        const r = parseLin(getComputedStyle(document.getElementById(`rpv-${i}`)).color);
        const d = diff4(g, r);
        if (d > pipeWorst) pipeWorst = d;
        if (d > 2e-3) errs.push(`pipe-v2 [${pipePairs[i][0]}->${pipePairs[i][1]}] diff=${d}`);
      }
      // Pipe v2 live op switching on ONE element across ops
      const pvLive = document.getElementById('pv-live');
      for (let k = 0; k < pipeOps.length; k++) {
        if (pipeOps[k] === 'hdr-reinhard') continue;
        pvLive.style.setProperty('--gamut-op-1', `var(--gamut-op-${pipeOps[k]})`);
        const g = parseLin(getComputedStyle(pvLive).color);
        const r = parseLin(getComputedStyle(document.getElementById(`rpv-${k}`)).color);
        if (diff4(g, r) > 2e-3) errs.push(`pipe-v2 live op ${pipeOps[k]} diff=${diff4(g, r)}`);
      }

      // Closed-loop zero-child .pipe-v2 + ::before 24-bit self-readback
      const loopEl = document.getElementById('loop');
      const loopChildren = loopEl.childElementCount;
      if (loopChildren !== 0) errs.push(`loop-el childElementCount=${loopChildren}`);
      let loopPass = 0;
      for (const [o1, o2, inp] of loopCases) {
        loopEl.style.setProperty('--gamut-in', inp);
        loopEl.style.setProperty('--gamut-op-1', `var(--gamut-op-${o1})`);
        loopEl.style.setProperty('--gamut-op-2', `var(--gamut-op-${o2})`);
        const pipeColor = getComputedStyle(loopEl).getPropertyValue('--gamut-pipe-out').trim();
        const probe = document.createElement('i');
        probe.style.color = `color(from ${pipeColor} srgb round(clamp(0, r, 1) * 255, 1) round(clamp(0, g, 1) * 255, 1) round(clamp(0, b, 1) * 255, 1) / 1)`;
        document.body.appendChild(probe);
        const s = getComputedStyle(probe).color;
        probe.remove();
        const m = s.match(/srgb\s+([-\d.e+]+)\s+([-\d.e+]+)\s+([-\d.e+]+)/i);
        const wantRgb = m ? m.slice(1, 4).map((x) => Math.round(+x)) : null;
        const before = getComputedStyle(loopEl, '::before');
        const gotRgb = [+before.getPropertyValue('--gamut-r'), +before.getPropertyValue('--gamut-g'), +before.getPropertyValue('--gamut-b')];
        if (!wantRgb || gotRgb[0] !== wantRgb[0] || gotRgb[1] !== wantRgb[1] || gotRgb[2] !== wantRgb[2]) {
          errs.push(`loop [${o1}->${o2}] got=${JSON.stringify(gotRgb)} want=${JSON.stringify(wantRgb)}`);
        } else {
          loopPass++;
        }
      }

      return {
        ok: errs.length === 0,
        errs,
        anims,
        fonts,
        screenSpace,
        targetWorst: +targetWorst.toExponential(2),
        pipeWorst: +pipeWorst.toExponential(2),
        loopPass,
        loopTotal: loopCases.length,
      };
    }, { targets: TARGETS, pipePairs: PIPE_PAIRS, pipeOps: PIPE_V2_OPS, loopCases: LOOP_CASES });

    if (!res.ok) {
      failures++;
      console.error(`FAIL ${name}:`, res.errs);
    } else {
      console.log(`PASS ${name}: target-fit 6/6 + inherit/override + live-mut (worst=${res.targetWorst}, screen=${res.screenSpace}), pipe-v2 20/20 + live-op-switch (worst=${res.pipeWorst}), closed-loop 0-child ::before 24-bit readback ${res.loopPass}/${res.loopTotal}, anims=${res.anims}, fonts=${res.fonts}`);
    }
  } finally {
    await session.close();
  }
});

if (failures) process.exit(1);
