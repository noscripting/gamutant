// Checks the 3D LUTs and 81-band spectral integrator in gamutant.css across Chrome, WebKit, and Firefox:
//   .gamut-lut-filmic / .gamut-lut-cine / .gamut-lut-kodak  0-frame 3D LUTs, trilinear in the input's cell, no font
//   .gamut-spectral (+ .gamut-illuminant-*, .gamut-spectral-planck)  0-frame 81-band CIE 1931 integrator
// Usage: node test/lut-spectral-photo-check.mjs   (SHEET=, ENGINES=)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pick, open } from './engines.mjs';
import { lutMarkup, LUT_FORMULAS } from '../build/modules/lut.mjs';
import { compileSpectral } from '../build/modules/spectral.mjs';
import { LIGHTS, MATERIALS, xyz, bytes } from './vendor/v09-model.mjs';

const req = createRequire(import.meta.url);
const Color = req('colorjs.io').default;
const css = readFileSync(process.env.SHEET ?? new URL('../dist/gamutant-all.css', import.meta.url), 'utf8') + '\n' + compileSpectral();

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const toRgb255 = (s) => new Color(s).to('srgb').coords.map((x) => clamp01(x) * 255);
const maxCh = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

const LUT_NAMES = ['filmic', 'cine', 'kodak'];
const LUT_INPUTS = [
  [0.0, 0.0, 0.0], [1.0, 1.0, 1.0], [0.75, 0.4, 0.2], [0.2, 0.65, 0.85], [0.5, 0.5, 0.5], [0.9, 0.15, 0.6],
];

const n6 = (x) => String(+x.toFixed(6)).replace(/^(-?)0\./, '$1.');
const [matA, matB, matY] = MATERIALS;
const lightById = (id) => LIGHTS.find((L) => L.id === id);
const SPEC_CASES = [
  { id: 'sp0', mat: matA, light: 'd65' },
  { id: 'sp1', mat: matB, light: 'fl11' },
  { id: 'sp2', mat: matY, light: 'a' },
];

const html = [
  ...LUT_NAMES.flatMap((name) => LUT_INPUTS.map(([r, g, b], i) =>
    lutMarkup(name, { id: `lut-${name}-${i}`, r, g, b, inner: `<i class="read" style="display:block;background:var(--gamut-out)"></i>` }),
  )),
  ...SPEC_CASES.map(({ id, mat, light }) =>
    `<div id="${id}" class="gamut-spectral gamut-illuminant-${light}" style="background:var(--gamut-out);${mat.r.map((v, i) => `--gamut-spec-r${i}:${n6(v)}`).join(';')}"></div>`,
  ),
  `<div id="sp-planck" class="gamut-spectral gamut-spectral-planck" style="background:var(--gamut-out);--gamut-spec-kelvin:3200;${matA.r.map((v, i) => `--gamut-spec-r${i}:${n6(v)}`).join(';')}"></div>`,
].join('');

let fail = 0;
for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const { browser, page } = await open(e);
  const name = e[0];
  try {
    await page.setContent(`<style>body{margin:0}${css}</style>${html}`, { timeout: 120000 });
    await page.evaluate(async () => { await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
    const got = await page.evaluate(({ lutNames, nLut, specIds }) => {
      const lut = {};
      for (const n of lutNames) for (let i = 0; i < nLut; i++) {
        lut[`${n}:${i}`] = getComputedStyle(document.querySelector(`#lut-${n}-${i} .read`)).backgroundColor;
      }
      const spec = {};
      for (const id of [...specIds, 'sp-planck']) {
        spec[id] = getComputedStyle(document.querySelector(`#${id}`)).backgroundColor;
      }
      const anims = document.getAnimations({ subtree: true }).length;
      return { lut, spec, anims };
    }, { lutNames: LUT_NAMES, nLut: LUT_INPUTS.length, specIds: SPEC_CASES.map((s) => s.id) });

    const bad = [];
    let worstLut = 0, worstSpec = 0;
    for (const ln of LUT_NAMES) LUT_INPUTS.forEach((rgb, i) => {
      const exp = LUT_FORMULAS[ln](rgb).map((x) => x * 255);
      const d = maxCh(toRgb255(got.lut[`${ln}:${i}`]), exp);
      worstLut = Math.max(worstLut, d);
      if (d > 2.0) bad.push(`lut-${ln}[${i}] ${d.toFixed(2)}/255`);
    });
    for (const { id, mat, light } of SPEC_CASES) {
      const exp = bytes(xyz(mat.r, lightById(light).spd));
      const d = maxCh(toRgb255(got.spec[id]), exp);
      worstSpec = Math.max(worstSpec, d);
      if (d > 1.5) bad.push(`spectral ${id} (${light}) ${d.toFixed(2)}/255`);
    }
    const planckRgb = toRgb255(got.spec['sp-planck']);
    if (!(planckRgb[0] > planckRgb[2] + 40)) bad.push(`spectral-planck 3200K not warm: [${planckRgb.map((x) => x.toFixed(1))}]`);
    if (got.anims !== 0) bad.push(`expected 0 animations, got ${got.anims}`);

    if (bad.length) fail++;
    console.log(`${bad.length ? 'FAIL' : 'PASS'} ${name}: lut(3x6) ${worstLut.toFixed(2)}/255, spectral ${worstSpec.toFixed(2)}/255, anims=${got.anims}${bad.length ? `\n  ${bad.join('\n  ')}` : ''}`);
  } finally {
    await browser.close();
  }
}
process.exit(fail ? 1 : 0);
