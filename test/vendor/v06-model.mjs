// lab/spectral's tables and its reference in JS: 81 bands, 380 to 780 nm every 5 nm.
// The observer is the CIE 1931 2 degree table (../science/cie1931-2deg.csv), the lights the six CIE illuminants of
// ../science/data/spectra/illuminants.csv, each scaled so its largest band is 1, and the surfaces the three measured
// Munsell chips of ../metamers/measured.json (University of Eastern Finland, 1 nm samples, read here at every 5th).
// The reference is the tabular sum the CIE defines: X = sum R S xbar / sum S ybar, and so Y and Z; no fit, no adaptation.
import { readFileSync } from 'node:fs';
const csv = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').trim().split('\n').map((r) => r.split(','));
export const NM = Array.from({ length: 81 }, (_, i) => 380 + 5 * i), N = NM.length;
const observer = csv('../../src/vendor/data/d02-cie1931-2deg.csv').map((r) => r.map(Number));
export const OBSERVER_1NM = observer.filter(([nm]) => nm >= 380 && nm <= 780);
export const CMF = NM.map((nm) => observer.find((r) => r[0] === nm).slice(1));
const lamps = csv('../../src/vendor/data/d03-illuminants.csv');
export const LIGHTS = lamps[0].slice(1).map((name, c) => { const v = NM.map((nm) => +lamps.find((r) => +r[0] === nm)[c + 1]), top = Math.max(...v);
  return { id: name.toLowerCase().replace(/[^a-z0-9]/g, ''), name, spd: v.map((x) => x / top) }; });
export const MEASURED = JSON.parse(readFileSync(new URL('./data/d01-measured.json', import.meta.url), 'utf8'));
export const MATERIALS = MEASURED.samples.map((s) => ({ id: s.id, name: s.name, finish: s.finish, r: NM.map((nm) => s.reflectance[(nm - s.firstNm) / s.stepNm]) }));
export const SHARES = [0, 0.25, 0.5, 0.75, 1];
// Kubelka-Munk for an opaque layer, both paints scattering alike: K/S of a reflectance, the shares' mean, and back
export const ks = (r) => (1 - r) ** 2 / (2 * r);
export const mix = (r, other, t) => r.map((v, i) => { const k = (1 - t) * ks(v) + t * ks(other[i]); return 1 / (1 + k + Math.sqrt(k * k + 2 * k)); });
export const xyz = (R, S) => { let X = 0, Y = 0, Z = 0, W = 0; for (let i = 0; i < N; i++) { const e = R[i] * S[i]; X += e * CMF[i][0]; Y += e * CMF[i][1]; Z += e * CMF[i][2]; W += S[i] * CMF[i][1]; } return [X / W, Y / W, Z / W]; };
const TO_SRGB = [[3.2409699419045213, -1.5373831775700935, -0.4986107602930033], [-0.9692436362808798, 1.8759675015077206, 0.0415550574071756], [0.0556300796969936, -0.2039769588889765, 1.0569715142428786]];
// sRGB bytes, unrounded, of an XYZ (clipped to the screen)
export const bytes = (v) => TO_SRGB.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]).map((x) => { const c = Math.min(1, Math.max(0, x)); return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055); });
