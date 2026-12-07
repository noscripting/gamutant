// Deterministic regression of color transformations. The chart is held out.
import { fitSpectralInverse } from './v07-fit-spectral-inverse.mjs';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
import { spectralBands, spectralLights } from '../../src/modules/spectral-upsample.mjs';
import { spaces, XYZ_LMS, LMS_OK, gam } from '../ref/methods.mjs';
import { mMulV, mInv3, evalCube, parseCube } from '../../src/vendor/v01-icc.mjs';
import { makeCubeText, LUT_FORMULAS } from '../../src/vendor/v06-tensor-lut.mjs';
import { colorTask } from '../../src/modules/autodiff-color.mjs';

export const random = seed => () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
const axes = [0, 1, 2];
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const soft = x => x / (1 + Math.abs(x));
const rounded = v => Number(v.toPrecision(8));
export const ok = xyz => mMulV(LMS_OK, mMulV(XYZ_LMS, xyz).map(Math.cbrt));
export const sigmoid = x => 0.5 + 0.5 * x / Math.hypot(1, x);
export const invSig = v => { const u = 2 * Math.max(.00001, Math.min(.99999, v)) - 1; return u / Math.sqrt(1 - u*u); };
const bandT = spectralBands.map(nm => (nm - 550) / 150);
const rgbLight = spectralLights.d65.map(w => mMulV(spaces.srgb.fromXYZ, w));
export function spectrumRgb(coeff) {
  const rgb = [0, 0, 0];
  for (let i = 0; i < bandT.length; i++) {
    const t = bandT[i], v = sigmoid((coeff[0] * t + coeff[1]) * t + coeff[2]);
    for (const c of axes) rgb[c] += v * rgbLight[i][c];
  }
  return rgb;
}
export const basis = [610, 550, 452].map(nm => { const t = (nm-550)/150; return [t*t,t,1]; });
export const polynomial = mInv3(basis);
export function evaluateNet(layers, x) {
  for (const {weights, bias, activation} of layers) x = weights.map((row,i) => {
    const v = dot(row,x) + bias[i]; return activation === 'softsign' ? soft(v) : activation === 'relu' ? Math.max(0,v) : v;
  });
  return x;
}

// Fit all three output projections by ridge regression on the same features.
// Partial pivoting keeps the normal equations usable for near-linear features.
function fitOutput(hidden, data, ridge = 0.000002) {
  const useBias = hidden !== null;
  const n = useBias ? hidden.weights.length + 1 : data[0][0].length;
  const normal = Array.from({length:n},()=>new Float64Array(n+3));
  for (const [x,target] of data) {
    const h = useBias ? [...evaluateNet([hidden], x), 1] : x;
    for(let i=0;i<n;i++) {
      const a = normal[i];
      for(let j=0;j<=i;j++) a[j] += h[i]*h[j];
      for(const c of axes) a[n+c] += h[i]*target[c];
    }
  }
  for(let i=0;i<n;i++){ normal[i][i] += ridge; for(let j=i+1;j<n;j++)normal[i][j]=normal[j][i]; }
  for(let i=0;i<n;i++){
    let p=i;
    for(let j=i+1;j<n;j++)if(Math.abs(normal[j][i])>Math.abs(normal[p][i]))p=j;
    [normal[i],normal[p]]=[normal[p],normal[i]];
    for(let j=0;j<n;j++)if(j!==i){
      const a = normal[j], b=normal[i], f=a[i]/b[i];
      for(let k=i;k<n+3;k++)a[k]-=f*b[k];
    }
  }
  const coeff = axes.map(c=>normal.map((r,i)=>rounded(r[n+c]/r[i])));
  if (!useBias) return coeff;
  return [hidden, {weights:coeff.map(x=>x.slice(0,-1)),bias:coeff.map(x=>x.at(-1)),activation:'linear'}];
}

function softFeatures(n, width, rng) {
  const weights=[],bias=[];
  for(let j=0;j<n;j++){
    const v=Array.from({length:width},(_,i)=> j<width ? Number(i===j)*.125 : (rng()-.5)*10);
    weights.push(v.map(rounded));
    bias.push(rounded(j<width?0:-dot(v,v.map(()=>rng()))));
  }
  return {weights,bias,activation:'softsign'};
}

export function trainSpectral() {
  return fitSpectralInverse({random,spectrumRgb,invSig,polynomial,mul:mMulV,gamma:gam});
}

// Fit the D65 integration weights at six wavelengths, independently of the chart.
export function trainQuadrature() {
  const rng=random(834750), nm=[435,465,520,570,605,640];
  const waves=nm.map(w=>(w-550)/150), data=[];
  for(let i=0;i<2800;i++){
    const reflectance=axes.map(()=>.0001+.9998*rng()**2);
    const q=mMulV(polynomial,reflectance.map(invSig)),rgb=spectrumRgb(q);
    if(rgb.some(v=>v<-.02||v>1.02))continue;
    data.push([waves.map(t=>sigmoid((q[0]*t+q[1])*t+q[2])),rgb]);
  }
  const matrix=fitOutput(null,data,0);
  return waves.map((t,i)=>({t,w:matrix.map(row=>row[i])}));
}

// Linear interpolation of the cubic primary feature on a 17-point axis.
// Its deviation from a straight line is signed about the midpoint.
export function printFeatures(encoded) {
  return [...encoded,...encoded.map(x=>{
    const u=16*x-Math.floor(16*x), e=u*(1-u)/256;
    return x*x*(3-2*x)-x+e*(3-6*x-(1-2*u)/8);
  })];
}

export function trainPrint() {
  const cube=parseCube(makeCubeText('kodak',17)), rng=random(4913);
  const weights=[],bias=[];
  const add=(row,b)=>{weights.push(row);bias.push(b)};
  for(const [offset,sign] of [[0,1],[3,1],[3,-1]]) for(const c of axes)
    add(Array.from({length:6},(_,i)=>i===offset+c?sign:0),0);
  for(let k=0;k<6;k++) add([.299,.587,.114,0,0,0],-k/6);
  const hidden={weights,bias,activation:'relu'},data=[];
  for(let i=0;i<6000;i++){
    const x=axes.map(()=>rng()), y=LUT_FORMULAS.kodak(x);
    if(y.some(v=>v===0||v===1))continue;
    const want=evalCube(cube,x);
    data.push([printFeatures(x),want.map((v,c)=>v-x[c])]);
  }
  return fitOutput(hidden,data);
}

export function trainRepair() {
  const teacher=colorTask('contrast'), rng=random(4501), data=[];
  for(let i=0;i<900;i++){
    const color=axes.map(()=>rng()**2), bg=axes.map(()=>rng()**2);
    const result=teacher.evaluate({'--gamut-in':color,'--gamut-bg':bg},'f32');
    data.push([[...color,...bg],result.map((v,c)=>v-color[c])]);
  }
  return fitOutput(softFeatures(15,6,rng),data);
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const modes={spectral:trainSpectral,quadrature:trainQuadrature,print:trainPrint,repair:trainRepair};
  for(const [name,train] of Object.entries(modes)){
    if(process.argv[2] && process.argv[2]!==name)continue;
    const layers=train();
    writeFileSync(new URL('../../src/'+name+'-mlp.json',import.meta.url),JSON.stringify(layers,(_key,v)=>typeof v==='number' && name!=='quadrature' ? +v.toPrecision(name==='repair'?3:4) : v)+'\n');
    console.log(name,name==='quadrature' ? layers.length+' wavelengths' : layers.map(l=>l.weights.length).join(' → '));
  }
}
