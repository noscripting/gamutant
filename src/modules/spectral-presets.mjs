// At a fixed lamp, integration and white adaptation are a single
// linear map. Its columns are the responses of unit reflectances.
import { SPECTRAL_31_ILLUMINANT_IDS as lamps, evalSpectral31Js } from './spectral-31.mjs';

const bands = Array.from({length: 31}, (_, i) => i);
const maps = new Map();
export function packedLight(illuminant) {
  if (!lamps.includes(illuminant)) throw Error('Unknown spectral preset ' + illuminant);
  if (maps.has(illuminant)) return maps.get(illuminant);
  const columns = bands.map(i => evalSpectral31Js(bands.map(j => +(i === j)), { illuminant }).lin);
  function sum(lo, hi, scale) {
    if (hi > lo + 1) {
      // Each half mix divides both subtrees by two. Compensate
      // separately at each leaf since the eleven depths differ.
      const mid = (lo + hi) >> 1;
      return 'color-mix(in srgb-linear,' + sum(lo, mid, scale * 2) + ',' + sum(mid, hi, scale * 2) + ')';
    }
    const rows = [0, 1, 2].map(c => 'calc(' + columns.slice(3 * lo, 3 * lo + 3)
      .map((v, j) => 'rgb'[j] + ' * ' + +(v[c] * scale).toFixed(9)).join(' + ') + ')');
    return 'color(from var(--gamut-s' + lo + ') srgb-linear ' + rows.join(' ') + '/1)';
  }
  const value = sum(0, 11, 1);
  maps.set(illuminant, value);
  return value;
}

export function compileSpectralPresets({ classPrefix = 'gamut-', illuminant } = {}) {
  const rule = id => '.' + classPrefix + 'spectral-31{--gamut-out:' + packedLight(id) + '}';
  const header = '@property --gamut-out{syntax:"<color>";inherits:true;initial-value:transparent}';
  if (illuminant !== undefined) return header + rule(illuminant);
  return header + lamps.map(id => id === 'd65' ? rule(id)
    : '@container style(--gamut-illuminant:' + id + '){' + rule(id) + '}').join('');
}
