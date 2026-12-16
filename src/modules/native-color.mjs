export { inlineOpaqueHue, inlineAlphaHue } from './dag/lower-class.mjs';
// Output one parsed CSS color instead of a graph of custom properties.
// currentColor stays live in a relative color. Any remaining var() in the
// tree would force reparsing the whole expression each time the color changes.
import { varsOf } from './amplify.mjs';

// Small fan-out only. Inlining a solver's registers can grow exponentially.
// A missing custom property may select a fallback. Exceeding the work budget
// or encountering a dynamic branch must abandon the entire specialization.
function flatten(decls, changed, output, limit) {
  const memo = new Map();
  let failed = false;
  function expand(value, depth) {
    if (value == null || value === 'initial') return null;
    if (depth > 60 || failed) { failed = true; return null; }
    let s = '', last = 0;
    for (const { at, end, name, fallback } of varsOf(value)) {
      if (changed.has(name)) { failed = true; return null; }
      if (!memo.has(name)) memo.set(name, expand(decls.get(name), depth + 1));
      const arg = memo.get(name) ?? expand(fallback, depth + 1);
      if (arg == null) return null;
      s += value.slice(last, at) + arg;
      if (s.length > limit) { failed = true; return null; }
      last = end;
    }
    return s + value.slice(last);
  }
  const value = expand(decls.get(output), 0);
  if (failed || !value || value.length > limit || /\b(?:var|if|attr|env)\(/i.test(value)) return null;
  return value;
}

export function nativeColor(name, got, f, slice) {
  const { decls, atRules, outProp, childBase, childAt } = slice;
  if (f.ambient?.length || childBase.length || childAt.length || outProp !== '--gamut-out') return null;
  const inputs = new Map(got.set);
  if (inputs.get('--gamut-in')?.toLowerCase() !== 'currentcolor') return null;
  // Keep the measured settings. A different viewing condition, white point
  // or solver can change both precision and the cost of repeated reads.
  if (name === '--gamut-hdr-tone') {
    if (got.variants?.join() !== 'method-aces,target-srgb' ||
        !/^(?:\d*\.)?\d+$/.test(inputs.get('--gamut-headroom'))) return null;
  } else if (inputs.size !== 1 || got.variant ||
      // ZCAM's single white-point variant depends on register rounding.
      (got.variants && got.variants.join() !== 'white-d65,to-d65')) return null;
  inputs.set('--gamut-in', 'currentcolor');
  const local = new Map([...decls, ...inputs]), changed = new Set();
  let correction;
  for (const rule of atRules) {
    if (rule.chain.length !== 1) return null;
    const [[type, test]] = rule.chain;
    if (type === 'supports' && test.includes('font:-apple-system-body')) {
      correction = correction ? [...correction, ...rule.decls] : [...rule.decls];
    } else for (const [key] of rule.decls) changed.add(key);
  }
  if (!correction?.length) return null;
  const value = flatten(local, changed, outProp, 7800);
  const copies = value?.match(/currentcolor/g)?.length;
  // The linked filmic rule is now one short channel-wise interpolation.
  // Cine and Kodak read four vertices, four weights and one validity guard.
  // Keep both size ceilings and the usual fan-out limit on other graphs.
  const cell = name === '--gamut-lut-cine' || name === '--gamut-lut-kodak';
  if (!copies || copies > (cell ? 9 : 4)) return null;
  if (!slice.key && name !== '--gamut-lut-filmic' && value.length < 800) return null;
  // Preserve the part's missing-hue correction (WebKit Q3) on that engine.
  for (const [key, v] of correction) local.set(key, v);
  const guarded = flatten(local, changed, outProp, 9000);
  return guarded ? { value, guarded } : null;
}
