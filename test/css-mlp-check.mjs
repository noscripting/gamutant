// Independent 1 nm integration, trilinear cube interpolation and WCAG 2
// luminance on live colors. Timings include the forced computed-color read.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Color from 'colorjs.io';
import {open,pick,runEngines} from './engines.mjs';
import {compileColorMlp} from '../build/modules/css-mlp.mjs';
import {neuralLutPart,neuralRepairPart} from '../build/modules/neural-color.mjs';
import {compileSpectralUpsample,spectralUpsampleMarkup} from '../build/modules/spectral-upsample.mjs';
import {evalCube,parseCube,mMulV} from './vendor/v01-icc.mjs';
import {makeCubeText} from './vendor/v02-tensor-lut.mjs';
import {chart} from './ref/colorchecker.mjs';
import {daylight,observer} from './ref/daylight.mjs';
import {spaces,gam,ungam} from './ref/methods.mjs';
import {evaluateNet,printFeatures,invSig,polynomial,random,ok} from './vendor/v03-train-color-mlp.mjs';

const axes=[0,1,2],clip=x=>Math.min(1,Math.max(0,x));
const cssColor=(space,v)=>'color('+space+' '+v.join(' ')+')';
const diff=(a,b)=>a.map((x,i)=>x-b[i]);
const Y=c=>c[0]*.2126+c[1]*.7152+c[2]*.0722;
const ratio=(a,b)=>(Math.max(Y(a),Y(b))+.05)/(Math.min(Y(a),Y(b))+.05);
const cube=parseCube(makeCubeText('kodak',17)),rng=random(0x90fc7);
const print=Array.from({length:500},(_,i)=>{
  const triple=axes.map(()=>rng()),space=i%2?'display-p3':'srgb';
  const input=new Color(space==='display-p3'?'p3':'srgb',triple),encoded=input.to('srgb').coords.map(clip);
  return {css:cssColor(space,triple),encoded,want:evalCube(cube,encoded)};
});
const pairs=Array.from({length:320},(_,i)=>{
  const brand=axes.map(()=>rng()**2),bg=i%4===0?brand.slice():axes.map(()=>i%2?rng()**3:1-rng()**3);
  return {css:cssColor('srgb-linear',brand),bg:cssColor('srgb-linear',bg),brand,back:bg};
});
const lightY=observer.reduce((acc,row,i)=>acc+daylight[i]*row[2],0);
function spectrum(coeff){
  const xyz=[0,0,0];
  observer.forEach(([nm,...cmf],i)=>{
    const t=(nm-550)/150,x=(coeff[0]*t+coeff[1])*t+coeff[2];
    const power=(.5+.5*x/Math.hypot(1,x))*daylight[i]/lightY;
    cmf.forEach((w,c)=>xyz[c]+=w*power);
  });
  return xyz;
}
const load=name=>JSON.parse(readFileSync(new URL('../build/'+name+'-mlp.json',import.meta.url)));
function nodeSpectrum(rgb) {
  const encoded=rgb.map(gam), res=evaluateNet(load('spectral'),encoded.map(v=>2*v-1));
  const r=res.map((v,c)=>ungam(clip(v+encoded[c]))),c=mMulV(polynomial,r.map(invSig));
  const predicted=[0,0,0];
  for(const {t,w} of load('quadrature')){
    const v=(c[0]*t+c[1])*t+c[2],f=.5+.5*v/Math.hypot(1,v);
    w.forEach((wc,j)=>predicted[j]+=wc*f);
  }
  return mMulV(polynomial,r.map((v,c)=>invSig(v+.35*(rgb[c]-predicted[c]))));
}
function nodePrint(encoded){
  const v=evaluateNet(load('print'),printFeatures(encoded));
  const soften=x=>Math.max(0,x)+.00225*Math.max(0,1-Math.abs(x)/.009)**2;
  return v.map((d,c)=>c===1?clip(d+encoded[c]):1-soften(1-soften(d+encoded[c])));
}
function nodeRepair({brand,back}){
  if(ratio(brand,back)>4.5)return brand;
  const c=evaluateNet(load('repair'),[...brand,...back]).map((x,i)=>clip(x+brand[i])),y=Y(c);
  const dark=(Y(back)+.05)/4.5-.05,light=4.5*(Y(back)+.05)-.05;
  const t=clip(light>1 || dark>0 && light+dark>2*y?dark-.00002:light+.00002);
  const scale=Math.min(1,t/Math.max(1e-6,y),(1-t)/Math.max(1e-6,1-y));
  return c.map(x=>x*scale+t-y*scale);
}
const patches=chart.map(p=>({...p,css:cssColor('xyz-d65',p.D65),rgb:mMulV(spaces.srgb.fromXYZ,p.D65)}));
function score(name,coeffs,grades,repairs){
  const de=Math.max(...coeffs.map((c,i)=>Math.hypot(...diff(ok(spectrum(c)),ok(patches[i].D65)))));
  const error=Math.max(...grades.flatMap((rgb,i)=>diff(rgb,print[i].want).map(v=>255*Math.abs(v))));
  const passed=repairs.filter((rgb,i)=>ratio(rgb,pairs[i].back)>=4.5).length;
  const moved=Math.max(0,...repairs.flatMap((rgb,i)=>ratio(pairs[i].brand,pairs[i].back)>4.5?diff(rgb,pairs[i].brand).map(Math.abs):[]));
  console.log(name+': spectral max ΔE_OK '+de.toFixed(7)+'/24, print max '+error.toFixed(5)+'/255 on 500, contrast '+passed+'/320, feasible brand drift '+moved.toPrecision(3));
  return de<=.008 && error<=1 && passed>=.98*pairs.length && moved<.0001;
}
const node=score('Node',patches.map(p=>nodeSpectrum(p.rgb)),print.map(p=>nodePrint(p.encoded)),pairs.map(nodeRepair));
assert.ok(node,'Node transform oracles');
const gate=[[1,0,0],[0,1,0],[0,0,1]];
const gated=compileColorMlp({name:'gamut-gated-check',inputs:['var(--a)','var(--b)'],
 layers:[{weights:gate.map(row=>[...row,0,0,0]),swiglu:{weights:gate.map(row=>[0,0,0,...row])}}],residual:true});
assert.throws(()=>compileColorMlp({layers:[{weights:[[NaN],[0],[0]]}]}),RangeError);
if (!process.argv.includes('--node')) {
 const source=process.argv.includes('--source');
 const compiledMlps = neuralLutPart().replaceAll('.neural-lut{','.gamut-neural-lut{')+'\n'+neuralRepairPart().replaceAll('.neural-repair{','.gamut-neural-repair{');
 const css=(source?compileSpectralUpsample({neural:true}).css:readFileSync(process.env.SHEET??new URL('../dist/gamutant-all.css',import.meta.url),'utf8'))+'\n'+compiledMlps;
 const markup=spectralUpsampleMarkup(2,{neural:true});
 const legacy=spectralUpsampleMarkup(2,{tensor:true});
 const grays=['black','#141414','#808080','color(display-p3 .5 .5 .5)','#f0f0f0','white'];
 const jobs=[['gamut-spectral-mix-lookup','--gamut-pigment','--gamut-out','xyz-d65',patches],
   ['gamut-neural-lut','--gamut-in','--gamut-out','srgb',print],['gamut-neural-repair','--gamut-brand','--gamut-out','srgb-linear',pairs]];
 await runEngines(pick(),async engine=>{
   const s=await open(engine);
   try{
     await s.page.setContent('<style>'+css+gated.css+'</style><section></section><i class="gamut-gated-check" style="--a:color(srgb-linear .3 -.2 .1);--b:color(srgb-linear -.5 .7 .4);color:var(--gamut-out)"></i>');
     const readings=[],costs=[];
     for(const [cls,input,out,space,data] of jobs){
       const read=await s.page.evaluate(({cls,input,out,space,data})=>{
         const el = document.querySelector('section'), active = 48;
         el.innerHTML = ('<b class="'+cls+'" style="color:color(from var('+out+') '+space+' '+(space==='xyz-d65'?'x y z':'r g b')+' / 1)"></b>').repeat(active);
         const nodes = [...el.children], values = [];
         const change = (node, sample) => {
           node.style.setProperty(input, sample.css);
           if (sample.bg) node.style.setProperty('--gamut-bg', sample.bg);
         };
         for (let i=0; i<data.length; i+=active) {
           const batch = data.slice(i,i+active);
           batch.forEach((sample,k) => change(nodes[k],sample));
           values.push(...batch.map((_,k) => getComputedStyle(nodes[k]).color));
         }
         // Keep the same number of attached elements and clock intervals for each
         // transform. All elements change on every flush, including on the 24-patch chart.
         const times = [];
         for (let group=0; group<6; group++) {
           let elapsed = 0;
           for (let pass=0; pass<5; pass++) {
             const offset = 1+(group*5+pass)*17;
             nodes.forEach((node,k) => change(node,data[(offset+k)%data.length]));
             const start = performance.now();
             for (const node of nodes) getComputedStyle(node).color;
             elapsed += performance.now()-start;
           }
           if (group) times.push(1000*elapsed/(5*active));
         }
         return {values,us:times.sort((a,b)=>a-b)[2]};
       },{cls,input,out,space,data});
       readings.push(read.values.map(v=>new Color(v).to(space==='xyz-d65'?'xyz-d65':space).coords));costs.push(read.us);
     }
     const {chartColors,neutrals}=await s.page.evaluate(({markup,patches,grays})=>{
       const sheet=document.querySelector('section');
       const read=(html,colors)=>{
         sheet.innerHTML=colors.map(color=>'<div style="--gamut-in:'+color+'">'+html+'</div>').join('');
         return Array.from(sheet.querySelectorAll('.gamut-spectral-mix'),el=>{
           el.style.color='color(from var(--gamut-out) xyz-d65 x y z / alpha)';
           return getComputedStyle(el).color;
         });
       };
       const current=read(markup,[...patches,...grays]);
       return {chartColors:current.slice(0,patches.length),neutrals:current.slice(patches.length)};
     },{markup,patches:patches.map(p=>p.css),grays});
     assert.equal(chartColors.length,patches.length);
     const error=Math.max(...chartColors.map((v,i)=>Math.hypot(...diff(ok(new Color(v).to('xyz-d65').coords),ok(patches[i].D65)))));
     console.log(engine[0]+': single-element spectral-mix on 24 chart patches, max ΔE_OK '+error.toFixed(7));
     assert.ok(error<=.008,'distributed pigment mixture '+error);
     for(const [i,pixel] of neutrals.entries()){
       const actual=new Color(pixel).to('srgb'),expected=new Color(grays[i]).to('srgb');
       assert.ok(actual.alpha===1 && diff(actual.coords,expected.coords).every(d=>Math.abs(d)<=.004),grays[i]+' gave '+pixel);
     }
     const value=await s.page.locator('.gamut-gated-check').evaluate(el=>getComputedStyle(el).color);
     const product=new Color(value).to('srgb-linear').coords;
     const a=[.3,-.2,.1],b=[-.5,.7,.4];
     assert.ok(product.every((v,c)=>Math.abs(v-(a[c]+a[c]*b[c]/(1+Math.exp(-b[c]))))<.00003),'SwiGLU and residual: '+value);
     const passed=score(engine[0],...readings);
     console.log(engine[0]+': coefficient / print / repair '+costs.map(v=>v.toFixed(1)).join(' / ')+' µs per changed element and read');
     assert.ok(passed,engine[0]+' transform oracles');
     if (process.argv.includes('--timing')) assert.ok(costs.every(us=>us<=350),
       engine[0]+' exceeds 350 µs per changed element: '+costs.join(' / '));
   }finally{await s.close()}
 });
}
