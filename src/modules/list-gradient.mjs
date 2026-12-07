// Compile a multi-stop gradient morph.
// - 2 rows [fromStops, toStops]: animates a registered <number> into color-mix(in oklab, ...)
//   so Chrome, WebKit, and Firefox all interpolate stops in OKLab (~30x smaller than baking 65 frames).
// - 65 rows: each literal list is one keyframe with an exact binary row offset (1/64 steps).
export function compileListGradient(rows, { name = 'gamut-gradient-morph', selector = '.' + name, mixSpace = 'oklab' } = {}) {
  if (!/^[a-z][\w-]*$/i.test(name) || !Array.isArray(rows) || (rows.length !== 2 && rows.length !== 65))
    throw new RangeError('expected a name and 2 or 65 gradient rows');
  const n = rows[0]?.length;
  if (!Number.isInteger(n) || n < 2 || !rows.every(row => Array.isArray(row) && row.length === n &&
    row.every(c => typeof c === 'string' && c.trim() && !/var\s*\(|[;{}]/i.test(c))))
    throw new TypeError('expected equally sized lists of literal colors');
  const stops = '--' + name + '-stops';
  if (rows.length === 2) {
    const tProp = '--' + name + '-t';
    const mixed = rows[0].map((a, i) => `color-mix(in ${mixSpace},${a.trim()},${rows[1][i].trim()} calc(var(${tProp}) * 100%))`).join(',');
    return `@property ${tProp}{syntax:"<number>";inherits:false;initial-value:0}
@property ${stops}{syntax:"<color>#";inherits:false;initial-value:black,white}
@keyframes ${name}{from{${tProp}:0}to{${tProp}:1}}
${selector}{animation:${name} 64s linear calc(-64s * clamp(0,var(--gamut-progress,0),1)) paused both;${stops}:${mixed};background-image:linear-gradient(in oklch,var(${stops}))}`;
  }
  const frames = rows.map((row,i) => `${100 * i / 64}%{${stops}:${row.join(',')}}`).join('');
  return `@property ${stops}{syntax:"<color>#";inherits:false;initial-value:black,white}
@keyframes ${name}{${frames}}
${selector}{animation:${name} 64s linear calc(-64s * clamp(0,var(--gamut-progress,0),1)) paused both;background-image:linear-gradient(in oklch,var(${stops}))}`;
}

// Eight stops through blue, violet, orange and gold. A page can compile any
// other 65-row table once and select its progress live in the same way.
const ramp = Array.from({length: 93}, (_, i) => {
  const t = i / 92;
  const rgb = [28 + Math.round(209*t), 44 + Math.round(139*t*t), 190 - Math.round(154*t)];
  return '#' + rgb.map(c => c.toString(16).padStart(2, '0')).join('');
});
export const gradientMorphRows = Array.from({length:65}, (_, r) => Array.from({length:8}, (_, k) => ramp[r + 4*k]));
export const gradientMorphPart = () => compileListGradient(gradientMorphRows, {selector:'.gradient-morph'});
