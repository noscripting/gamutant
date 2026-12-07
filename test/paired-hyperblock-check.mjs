// Read the two signed state registers after live seed, input and halt changes.
import assert from 'node:assert/strict';
import { open, pick, runEngines } from './engines.mjs';
import { compileColorHyperblock, simColorHyperblock } from '../build/modules/hyperblock.mjs';

const state = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 };
const cases = [4, 5, 6].flatMap((count) => ['xyz-d65', 'srgb-linear'].map((space, variant) => {
  const program = { state: Object.fromEntries(Object.entries(state).slice(0, count)), inputs: ['k', 'stop'], maxIter: 6,
    body: [
      { halt: 'iter >= stop' },
      { set: 'a', expr: 'a + d + k' }, { set: 'b', expr: 'select(d, b + k, b - 1)' },
      { set: 'c', expr: 'max(c, a, b, d) % 9' }, { set: 'd', expr: 'd - a' },
      ...(count >= 5 ? [{ set: 'e', expr: 'atan2(b, max(1, abs(d))) + k' }] : []),
      ...(count === 6 ? [{ set: 'f', expr: 'f + c - iter' }] : []),
    ] };
  const stem = 'pair-' + count + '-' + variant;
  const compiled = compileColorHyperblock(program, { stem, space, outputProp: null, inputProps: { k: 'var(--k)', stop: 'var(--stop)' },
    seedExpr: { a: `color(${space} var(--a) 2 3)`, b: `color(${space} var(--d) 5 6)` } });
  assert.equal(compiled.paired, true);
  assert.equal(compiled.lastPair.length, 2);
  const [first, second] = compiled.lastPair;
  return { program, stem, space, css: compiled.css + `\n.${stem}{color:${first};background-color:${second}}` };
}));
const phases = [{ a: 1, d: 4, k: 1, stop: 2 }, { a: -7, d: -2, k: -3, stop: 4 },
  { a: -3, d: 0, k: 2, stop: 1 }, { a: 2, d: 13, k: 4, stop: 0 }];
assert.throws(() => compileColorHyperblock({ state }, { unroll: 0 }), RangeError);
await runEngines(pick(), async (engine) => {
  const s = await open(engine);
  try {
    await s.page.setContent('<style>' + cases.map((c) => c.css).join('\n') + '</style>' + cases.map((c) => `<i class="${c.stem}"></i>`).join(''));
    let worst = 0;
    for (const inputs of phases) {
      const values = await s.page.evaluate((inputs) => {
        return [...document.querySelectorAll('i')].map((el) => {
          for (const [k, v] of Object.entries(inputs)) el.style.setProperty('--' + k, v);
          const cs = getComputedStyle(el);
          return [cs.color, cs.backgroundColor];
        });
      }, inputs);
      for (const [i, c] of cases.entries()) {
        const expected = simColorHyperblock(c.program, { init: { ...state, a: inputs.a, d: inputs.d }, inputs, f32: true });
        const channels = values[i].flatMap((color) => {
          const m = new RegExp('^color\\(' + c.space + ' ([^/)]+)\\)$').exec(color);
          assert.ok(m, `${engine[0]} ${c.stem}: expected opaque registers, got ${color}`);
          return m[1].trim().split(/\s+/).map(Number);
        });
        const want = Object.values(expected.state);
        const err = Math.max(...want.map((value, j) => Math.abs(value - channels[j])));
        assert.ok(err < 1e-4, `${engine[0]} ${c.stem} ${JSON.stringify(inputs)}: ${channels} vs ${want}`);
        worst = Math.max(worst, err);
      }
    }
    assert.equal(await s.page.evaluate(() => document.getAnimations().length), 0);
    console.log(`PASS ${engine[0]}: 24 live 4/5/6-value solves in XYZ and linear sRGB, max absolute error ${worst}`);
  } finally { await s.close(); }
});
