// Compare the emitted color to independent evaluations of the original
// stages. For a retained CAM search, feed the exact spectrum through the
// same public mapper separately, including inputs outside the target.
import { brotliCompressSync } from 'node:zlib';
import { open, pick } from './engines.mjs';
import { compileSheet, compileSyntax, gamutantVite, gamutantPostcss } from '../dist/compiler/index.mjs';
import { evalSpectral31Js, upsampleSpectral31Js, SPECTRAL_31_ILLUMINANT_IDS } from '../src/modules/spectral-31.mjs';
import { evalCvdSimJs } from '../src/modules/cvd-sim.mjs';
import { evalAdaptJs } from '../src/modules/adapt.mjs';
import { SP, TARGETS, rec2020ReferenceSpace } from './ref/gradient-cases.mjs';
import { SIZE_LIMITS } from '../src/registry.mjs';
import Color from 'colorjs.io';
import postcss from 'postcss';

const errors = [];
function check(ok,msg) { if (!ok) errors.push(msg); }
const mix = 'color-mix(in srgb,#456 clamp(0%,var(--p,45%),100%),#678)';
const spec = (x,l) => '--gamut-spectral-31('+x+','+l+')';
const cam = x => '--gamut-cam16-fit('+x+')';
const pair = x => spec(spec(x,'fl11'),'a');
const cv = (type,s='var(--s,.7)') => cam('--gamut-cvd-sim(--gamut-adapt('+mix+'),var(--gamut-'+type+'),'+s+')');
const shifts = [1,2,3].map(i=>'clamp(-.05,var(--m'+i+',0),.05)').join(',');
const shifted = (x,l) => spec(x,l+','+shifts);
const blend = (x=mix) => cam('color-mix(in srgb-linear,'+spec(mix,'fl11')+' clamp(0%,var(--q,40%),100%),'+spec(x,'a')+')');
const rule = (x,n='chip',pre='') => '.'+n+'{'+pre+'background:'+x+'}';
const list = Array.from({length:64},(_,i)=>rule(cam(pair(mix)),'c'+i));
const sources = {
  alias: rule(cam(pair('var(--base)')),'chip','--base:'+mix+';'),
  observer: rule(cv('protan')), blend: rule(blend()), other: rule(blend(mix.replace('--p','--other'))),
  shared: list.join(''), fixed: rule(cam(shifted('#567','fl11'))),
  spectral: rule(shifted(mix,'fl11')), offsets: rule(cam(shifted(mix,'fl11'))),
};
const size = css => [Buffer.byteLength(css),brotliCompressSync(css).length,(css.match(/@property/g)??[]).length];
const sheets = {};
for (const [key,source] of Object.entries(sources)) {
  const {css,syntax} = compileSheet(source);
  const bytes = size(css);
  console.log(key,bytes);
  check(!syntax.refused.length && bytes.every((x,i)=>x<=SIZE_LIMITS.frontier[key][i]),'budget '+key+' '+bytes);
  check(!compileSheet(source,{staticFold:false}).css.includes('--gamut--pin_'),'staticFold '+key);
  if (key==='shared') check(syntax.calls===192 && syntax.deduped===189 && css.includes('.c62,.c63{'),'sharing');
  sheets[key] = css;
}
for (const x of [cv('tritan','calc(var(--s) + .1)'),cv('protan').replace('#456','#f00'),
  blend().replace('srgb-linear','oklab'),blend().replace('#456','#ff0'),blend().replace('a)))','a) 40%))'),
  cam(shifted('#000','a')),cam(shifted('#567','a').replace('clamp(-.05,var(--m1,0),.05)','var(--m1)'))]) {
  const {css,syntax} = compileSheet(rule(x));
  check(css.length>1500 && !syntax.refused.length,'lost guard '+x);
}
for (const src of [list[0]+'.c1{background:red}'+list[1],list[0]+list[1].replace('--p','--other'),
  list[0]+list[1].replace('background','color'),list[0]+list[1].replace('}', '!important}'),
  '@media screen{'+list[0]+list[1]+'}',list[0]+list[1].replace('.c1','.c1:unsupported')])
  check(!compileSheet(src).css.includes('.c0,.c1'),'unsafe selectors '+src);
const from = 'theme.css', src = Object.values(sources).join('');
const syntax = compileSyntax(src,{from,staticFold:true});
const vite = await gamutantVite({}).transform(src,from);
const plugin = await postcss([gamutantPostcss({})]).process(src,{from});
check(vite?.code===syntax.css && plugin.css===syntax.css,'plugin parity');

const zero = [0,0,0];
const linear = css => new Color(css).to('srgb-linear').coords;
const clamp = t => Math.min(1,Math.max(t,0));
const fraction = (s,f) => s ? clamp(parseFloat(s)/100) : f;
const rgb = p => p==='foo' ? zero : new Color('#678').mix(new Color('#456'),fraction(p,.45),{space:'srgb'}).to('srgb-linear').coords;
const adapt = x => new Color('xyz-d65',evalAdaptJs(new Color('srgb-linear',x).to('xyz-d65').coords)).to('srgb-linear').coords;
const light = (x,illuminant,[m1,m2,m3]=zero) => evalSpectral31Js(upsampleSpectral31Js(x,{m1,m2,m3}),{illuminant}).lin;
const tests = [];
const add = (name,css,rows,fn,options={}) => tests.push({name,css,rows:rows.map(v=>({v,x:fn(v)})),...options});
const ps = ['','0%','15.5%','35%','50%','77%','100%','125%','foo'];
const seeds = ps.map(p=>({p}));
const cases = Array.from({length:8},(_,i)=>Object.fromEntries([1,2,3].map(j=>['m'+j,i>>(j-1)&1?'.05':'-.05'])));
cases.push({},{m1:'1',m2:'-.021',m3:'-.035'},{m1:'foo'},{m3:'r'});
const triples = seeds.flatMap(v=>cases.map(c=>({...v,...c})));
const offsets = (x,l,v) => {
  const m = [v.m1,v.m2,v.m3].map(s=>Math.min(.05,Math.max(-.05,+(s??0))));
  return m.some(Number.isNaN) ? zero : light(x,l,m);
};
const both = x => light(light(x,'fl11'),'a');
const overrides = ['#123','#808080','black','white','color(display-p3 1 0 .1)','color(srgb-linear -.04 .4 .5)','oklch(60% .1 none)'];
add('alias',sheets.alias,[...seeds,...overrides.map(base=>({base}))],v=>
  both(v.base?linear(v.base.replace(' none',' 0')):rgb(v.p)),{mapper:true});
add('shared',sheets.shared,seeds,v=>both(rgb(v.p)),{shared:true});
for (const type of ['protan','deutan','tritan']) {
  const rows = seeds.flatMap(v=>['','-.1','0','.1','.7','1','1.3','foo'].map(s=>({...v,s})));
  add(type,compileSheet(rule(cv(type))).css,rows,v=>v.s==='foo'?null:evalCvdSimJs(adapt(rgb(v.p)),type,+(v.s||'.7')),
    {alpha:v=>v.s==='foo'||v.p==='foo'?0:1});
}
const observer=cv('protan').slice('--gamut-cam16-fit('.length,-1);
add('afterSeverity',compileSheet(rule(cam(spec(observer,'fl11')))).css,
  seeds.flatMap(v=>['.2','.9','foo'].map(s=>({...v,s}))),
  v=>v.s==='foo'?zero:light(evalCvdSimJs(adapt(rgb(v.p)),'protan',+v.s),'fl11'));
for (const name of ['blend','other']) {
  const rows = seeds.flatMap((v,i)=>ps.map((q,j)=>({...v,q,other:ps[(i+j+1)%ps.length]})));
  add(name,sheets[name],rows,v=>{
    if (v.q==='foo') return null;
    const a = light(rgb(v.p),'fl11'), b = light(rgb(name==='other'?v.other:v.p),'a');
    return a.map((x,i)=>b[i]+fraction(v.q,.4)*(x-b[i]));
  });
}
for (const lamp of [...SPECTRAL_31_ILLUMINANT_IDS,'uv']) {
  add('fixed',compileSheet(rule(cam(shifted('#567',lamp)))).css,cases,v=>offsets(linear('#567'),lamp,v));
  add('spectral',compileSheet(rule(shifted(mix,lamp))).css,triples,v=>offsets(rgb(v.p),lamp,v),{unmapped:true});
}
add('offsets',sheets.offsets,triples,v=>offsets(rgb(v.p),'fl11',v),{mapper:true});

const reference = compileSheet(rule(cam('var(--expected)'),'ref'),{from:'reference.css'}).css;
const encode = x=>clamp(x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055);
for (const e of process.argv.includes('--node')?[]:pick()) {
  const {browser,page}=await open(e);
  try {
    const rec=await rec2020ReferenceSpace(page);
    const parse=s=>new Color(s.replace(/^color\(rec2020 /,'color('+rec+' ')).to('srgb-linear');
    const report={};
    for(const t of tests) {
      const targets=t.unmapped?['srgb']:TARGETS;
      const markup=t.shared?list.map((_,i)=>'<i class="c'+i+'"></i>').join(''):'<i class="chip"></i>';
      // Q45. Chrome uses a pure power at the foot of ProPhoto. Read
      // linear light back through the engine that encoded the channels.
      const withReadback=css=>css.replace(/background:(var\(--gamut-out_[\w-]+\))/g,
        'background:$1;color:color(from $1 srgb-linear r g b)');
      await page.setContent('<!doctype html><style>'+withReadback(t.css+(t.mapper?reference:''))+'</style><main>'+markup+'<b class="ref"></b></main>');
      const rows=await page.evaluate(({rows,targets,mapper,shared})=>{
        const parent=document.querySelector('main'),ref=parent.lastChild,cs=getComputedStyle(ref);
        const chips=[...parent.querySelectorAll('i')];
        return targets.flatMap(target=>{
          parent.style.setProperty('--gamut-target',target);
          return Array.from({length:shared?64:rows.length},(_,j)=>{
            const i=j%rows.length,{v,x}=rows[i],el=chips[shared?j:0];
            el.removeAttribute('style');
            for(const [k,value] of Object.entries(v))el.style.setProperty('--'+k,value);
            if(mapper)ref.style.setProperty('--expected','color(srgb-linear '+x.join(' ')+')');
            const style=getComputedStyle(el),native=target==='prophoto-rgb';
            return {target,i,actual:style.backgroundColor,linear:native?style.color:null,
              expected:mapper?(native?cs.color:cs.backgroundColor):null};
          });
        });
      },{rows:t.rows,targets,mapper:t.mapper,shared:t.shared});
      const m=report[t.name]??={n:0,linear:0,encoded:0,failed:0};
      for (const {target,i,actual,expected,linear} of rows) {
        const {v,x}=t.rows[i],color=parse(linear??actual);
        if(linear)check(linear.startsWith('color(srgb-linear '),'readback '+linear);
        // Inside the cube the exact CAM16 minimum is zero at the input.
        // The unmodified search can move it, so compare to the full
        // 31-band integral directly. Use the search only outside.
        const inGamut=expected && new Color('srgb-linear',x).to(SP[target]).coords.every(y=>y>=-1e-7 && y<=1+1e-7);
        const want=expected && !inGamut ? parse(expected).coords : x??zero;
        const diff=f=>255*Math.max(...want.map((y,j)=>Math.abs(f(y)-f(color.coords[j]))));
        const lin=diff(y=>y),enc=diff(encode);
        const alpha=t.alpha?t.alpha(v):x?1:0;
        m.n++;m.linear=Math.max(lin,m.linear);m.encoded=Math.max(enc,m.encoded);
        const space=t.unmapped?'srgb-linear':target;
        if (!(lin<=.12 && enc<=.5 && color.alpha===alpha && (alpha===0 || actual.startsWith('color('+space+' ')))) {
          if(m.failed++<8)errors.push([e[0],t.name,target,JSON.stringify(v),actual,want,lin,enc].join(' '));
        }
      }
    }
    console.log(e[0],JSON.stringify(report));
  } finally {await browser.close();}
}
if(errors.length){console.error(errors.join('\n'));process.exitCode=1;}
