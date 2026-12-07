// Read the real font/layout output after each same-task mutation. The reference
// integrates the unrounded 1 nm CIE table and measured Munsell reflectances.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, pick, runEngines } from './engines.mjs';
import { MEASURED, OBSERVER_1NM } from './vendor/v09-model.mjs';
import { compileSpectral1nm } from '../build/modules/spectral.mjs';

const css = compileSpectral1nm();
const nm = OBSERVER_1NM.map((r) => r[0]);
const one = nm.map(() => 1);
const measured = MEASURED.samples.map((s) => nm.map((n) => s.reflectance[(n - s.firstNm) / s.stepNm]));
const blackbody = (k) => nm.map((n) => Math.min(1, 0.15 * (550 / n) ** 5 * Math.expm1(14388000 / 550 / k) / Math.expm1(14388000 / n / k)));
const cases = [
  { label: 'perfect reflector' }, { label: 'zero illuminant', i: one.map(() => 0) },
  ...measured.map((r, j) => ({ label: `measured ${j} in equal-energy light`, r })),
  ...[2400, 6500, 11000].map((kelvin, j) => ({ label: `measured ${j} under ${kelvin} K`, r: measured[j], kelvin })),
  { label: 'arbitrary SPD and filter', r: measured[1], i: nm.map((n) => 0.4 + 0.3 * Math.cos(n / 11)), f: nm.map((n) => 0.7 + 0.2 * Math.sin(n / 13)) },
  ...[0, 1, 2, 3].map((face) => ({ label: `face ${face} only`, r: nm.map((_, i) => +(i % 4 === face)) })),
  ...[550, 551, 552, 553].map((line) => ({ label: `single reflectance line ${line} nm`, r: nm.map((n) => +(n === line)) })),
];

function oracle({ r = one, i = one, f = one, kelvin }) {
  const light = kelvin ? blackbody(kelvin) : i;
  const xyzw = [0, 0, 0, 0];
  for (const [index, row] of OBSERVER_1NM.entries()) {
    const power = light[index] * f[index];
    for (let c = 0; c < 3; c++) xyzw[c] += r[index] * power * row[1 + c];
    xyzw[3] += power * row[2];
  }
  return xyzw.slice(0, 3).map((v) => xyzw[3] === 0 ? 0 : v / xyzw[3]);
}

await runEngines(pick(), async (engine) => {
  const session = await open(engine);
  try {
    await session.page.setContent(`<style>${css}\n.gamut-spectral-1nm{background-color:var(--gamut-out)}</style><div id="sample" class="gamut-spectral-1nm"></div>`);
    const n = await session.page.evaluate(async () => {
      await document.fonts.ready;
      return document.fonts.size;
    });
    assert.equal(n, 0);
    let worst = 0;
    for (const entry of cases) {
      const style = ['r', 'i', 'f'].flatMap((k) => (entry[k] ?? []).map((v, j) => `--gamut-spec-${k}${nm[j]}:${v}`));
      if (entry.kelvin) style.push(`--gamut-spec-kelvin:${entry.kelvin}`);
      const result = await session.page.evaluate(({ style, planck }) => {
        const el = document.querySelector('#sample');
        el.style.cssText = style;
        el.classList.toggle('gamut-spectral-planck', planck);
        const out = getComputedStyle(el);
        return [out.backgroundColor, document.getAnimations().length];
      }, { style: style.join(';'), planck: !!entry.kelvin });
      const coords = /^color\(xyz-d65 ([^)]+)\)$/.exec(result[0])?.[1].split(/\s+/).map(Number);
      assert.equal(coords?.length, 3, `${entry.label}: ${result[0]}`);
      const want = oracle(entry);
      const error = Math.max(...coords.map((v, i) => Math.abs(v - want[i])));
      assert.ok(error <= 5e-4, `${engine[0]} ${entry.label}: XYZ ${coords}, expected ${want}, error ${error}`);
      assert.equal(result[1], 0);
      worst = Math.max(worst, error);
    }
    console.log(`PASS ${engine[0]}: ${cases.length} CIE spectra, 401 bands, 0 fonts, max XYZ error ${worst.toExponential(3)}`);
  } finally { await session.close(); }
});
