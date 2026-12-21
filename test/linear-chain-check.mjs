// Whole declarations, with independent stage-by-stage references. Verify
// both an unbroken linear chain and the transitions where clamps matter.
import { brotliCompressSync } from 'node:zlib';
import { open, pick } from './engines.mjs';
import { compileSheet, compileSyntax, gamutantVite, gamutantPostcss } from '../dist/compiler/index.mjs';
import { evalSpectral31Js, upsampleSpectral31Js, SPECTRAL_31_ILLUMINANT_IDS } from '../src/modules/spectral-31.mjs';
import { evalCvdSimJs } from '../src/modules/cvd-sim.mjs';
import { evalAdaptJs } from '../src/modules/adapt.mjs';
import { TARGETS, rec2020ReferenceSpace } from './ref/gradient-cases.mjs';
import { winner } from './contrast-color-check.mjs';
import { SIZE_LIMITS } from '../src/registry.mjs';
import Color from 'colorjs.io';
import postcss from 'postcss';

const errors = [];
function check(ok,msg) { if (!ok) errors.push(msg); }
const mix = 'color-mix(in srgb,#456 clamp(0%,var(--p,45%),100%),#678)';
const lamps = [...SPECTRAL_31_ILLUMINANT_IDS,'uv'];
const spec = (c,l) => '--gamut-spectral-31('+c+','+l+')';
const cam = c => '--gamut-cam16-fit('+c+')';
const light = (c,l) => evalSpectral31Js(upsampleSpectral31Js(c),{illuminant:l}).lin;
const adapt = (rgb,from,to) => new Color('xyz-d65',evalAdaptJs(new Color('srgb-linear',rgb).to('xyz-d65').coords,from,to)).to('srgb-linear').coords;
const first = spec(mix,'fl11'), pair = spec(first,'a');
const dark = first.replace('#456','#123').replace('#678','#345');
const choices = 'none,#532,#396,#f00,#456,#fff,#000';
const choose = x => '--gamut-contrast-color('+x+','+choices+')';
const size = s => [Buffer.byteLength(s),brotliCompressSync(s).length,(s.match(/@property/g)??[]).length];
const rule = (x,name='chip') => '.'+name+'{background-color:'+x+'}';
const tests = [];
const add = (name,x,oracle,flags={}) => {
  const source = rule(x);
  const r = compileSheet(source);
  const bytes = size(r.css);
  const limit = SIZE_LIMITS.linearChain[name] ?? SIZE_LIMITS.linearChain.pair;
  check(r.syntax.calls >= 2 && !r.syntax.refused.length && bytes.every((n,i)=>n<=limit[i]),name+' '+bytes+' '+r.syntax.refused);
  tests.push({name,css:r.css,oracle,...flags});
};
for (const a of lamps) for (const b of lamps)
  add(a+'-'+b,cam(spec(spec(mix,a),b)),c=>light(light(c,a),b),{targets:true});
for (const op of ['ciede2000-fit','minde-3d','fit-screen'])
  add(op,'--gamut-'+op+'('+pair+(op==='fit-screen'?',srgb':'')+')',c=>light(light(c,'fl11'),'a'));
add('four',cam(spec(spec(pair,'d50'),'led-b1')),c=>['fl11','a','d50','led-b1'].reduce(light,c));
for (const type of ['protan','deutan','tritan']) {
  const input = '--gamut-adapt('+first+',var(--gamut-d65),var(--gamut-d50))';
  add(type,cam('--gamut-cvd-sim('+input+',var(--gamut-'+type+'),.7)'),
    c=>evalCvdSimJs(adapt(light(c,'fl11'),'d65','d50'),type,.7));
}
add('hue',cam(spec('oklch(60% .03 var(--h,45))','a')),c=>light(c,'a'),{hue:true});
add('missing',cam(pair.replace(',45%','')),c=>light(light(c,'fl11'),'a'),{missing:true});
add('adapt',cam('--gamut-adapt('+mix+')'),c=>adapt(c),{alpha:true});
add('observer',cam('--gamut-cvd-sim('+mix+')'),c=>evalCvdSimJs(c),{alpha:true});
add('both',cam('--gamut-cvd-sim(--gamut-adapt('+mix+'),var(--gamut-protan),.7)'),
  c=>evalCvdSimJs(adapt(c),'protan',.7),{alpha:true});
add('reordered',cam(spec('--gamut-adapt('+mix+')','a')),c=>light(adapt(c),'a'));
const channels = 'color(srgb-linear clamp(.12,var(--r,.15),.18) clamp(.13,var(--g,.15),.18) clamp(.13,var(--b,.14),.17))';
add('channels',spec(spec(channels,'fl11'),'a'),c=>light(light(c,'fl11'),'a'),{channels:true});
add('clipped',spec(first.replace('#456','#f00').replace('#678','#ff0'),'a'),
  c=>light(light(c,'fl11'),'a'),{red:true});
for(const l of lamps)
  add('signed','--gamut-adapt('+spec('color(srgb-linear var(--rgb))',l)+')',c=>adapt(light(c,l)),{signed:true});
const text = [choose(first),'--gamut-contrast-color('+dark+',4.5,#222,#fff,#000)',
  '--gamut-readable-text('+dark+',4.5,#fff)','contrast-color('+first+' tbd-bg wcag2(4.5),#fff,#000)'];
for (const x of text) {
  const result=compileSheet(rule(x));
  check(result.css===rule('#fff') && result.syntax.folded===1 && result.syntax.calls===2,'decision '+x+' '+size(result.css));
}
const zero = compileSheet(rule('--gamut-contrast-color('+first+',0,#222,#fff)'));
check(zero.css===rule('#222'),'ratio zero must choose the first candidate');
for (const x of [0,25,50,75,100]) {
  const bg = new Color('srgb-linear',light(new Color('#678').mix(new Color('#456'),x/100,
    {space:'srgb'}).to('srgb-linear').coords,'fl11')).toString({inGamut:false});
  check(winner(bg,choices.split(',').slice(1),null)==='#fff','winner '+x);
  check(winner(bg,['#fff','#000'],4.5)==='#fff','ratio '+x);
}
for(const x of [
  choose(first.replace('#678','#abc')), choose(first).replace('#396','var(--ink)'),
  choose(first).replace('#f00','#f008'), choose(first).replace('none','var(--ratio)'),
  '--gamut-readable-text('+first+',7,#fff)', cam(first.replace('#456','#f00')),
  cam(first.replace('fl11','kelvin')),cam(first.replace('fl11','a,.2')),
  cam(first.replace('fl11','a,var(--k)')),cam('--gamut-cvd-sim('+first+',var(--c))'),
  cam(spec(channels,'fl11')),
  cam('--gamut-adapt('+first+',var(--wp))'),cam(first.replace(mix,'var(--unknown)')),
  '--gamut-fit-screen('+first+',srgb,ray-trace)', '--gamut-minde-3d('+first+',.7)',
]) {
  const {css,syntax} = compileSheet(rule(x));
  check(css.length>1500 && !syntax.refused.length && !syntax.folded,'lost guard '+x+' '+size(css));
}
const raw = rule(cam(pair));
const before = compileSheet(raw,{staticFold:false});
check(before.css.length>30000 && !before.syntax.folded,'staticFold escape');
const from = 'theme.css', syntax = compileSyntax(raw,{staticFold:true,from});
const vite = await gamutantVite({}).transform(raw,from);
const plugin = await postcss([gamutantPostcss({})]).process(raw,{from});
check(vite?.code===syntax.css && plugin.css===syntax.css,'plugin parity');
const score = (x,y) => '.chip{opacity:calc(--gamut-contrast-score('+x+','+y+')/21)}';
const scores = [score('#fff',pair),score(pair,'#fff')].map(x=>compileSheet(x).css);
for (const css of scores) check(css.includes('--gamut--y-row') && !css.includes('pow(') &&
  size(css).every((v,i)=>v<=SIZE_LIMITS.linearChain.score[i]),'score '+size(css));
for (const x of [score('#abc8',pair),score('var(--x)',pair),score('#fff',pair.replace('#456','#f00')),
  score('#fff',pair).replace(')/21',',apca)/21')])
  check(!compileSheet(x).css.includes('--gamut--y-row'),'unsafe score '+x);
const group = lamps.flatMap((a,i)=>lamps.map((b,j)=>rule(cam(spec(spec(mix.replace('--p','--p'+i+j),a),b)),'c'+i+j))).join('');
const batch = compileSheet(group);
check(batch.syntax.calls===192 && !batch.syntax.refused.length && size(batch.css).every((x,i)=>x<=SIZE_LIMITS.linearChain.sheet[i]),
  '64 rules '+size(batch.css));
console.log(tests.length,'live chains, 64 rules', size(batch.css), 'scores', size(scores[0]), 'decisions',text.length);
const blend = (x,red=false) => new Color(red?'#ff0':'#678').mix(new Color(red?'#f00':'#456'),
  Math.max(0,Math.min(1,x/100)),{space:'srgb'}).to('srgb-linear').coords;
const encode = x => Math.max(0,Math.min(1,x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055));
const vals = [-1,0,2,15.5,25,35,49.99,50,50.01,67.21,75,90,100,102,'','foo'];
const signed = Array.from({length:49},(_,i)=>[(i%7)/3-.5,Math.floor(i/7)/3-.5,(i*11%23)/10-.6]);
const lit = x => new Color('oklch(60% .03 '+x+')').to('srgb-linear').coords;
const linear = (x,t) => t.channels?x.map((v,j)=>Math.min(j===2 ? .17 : .18,Math.max(j===0 ? .12 : .13,v))):
  x==='foo'?[0,0,0]:x==='' && t.missing?new Color('#808080').to('srgb-linear').coords:
  t.hue?lit(x===''?45:x):t.signed?x:blend(x===''?45:x,t.red);
const doc = css => '<!doctype html><style>'+css+'</style><main><i class="chip"></i></main>';
for (const e of process.argv.includes('--node')?[]:pick()) {
  const {browser,page}=await open(e);
  try {
    const rec=await rec2020ReferenceSpace(page);
    const report={};
    for (const t of tests) {
      const xs=t.signed||t.channels?signed:vals, targets=t.targets?TARGETS:['srgb'];
      await page.setContent(doc(t.css));
      const rows=await page.evaluate(({xs,targets})=>{
        const parent=document.querySelector('main'),cs=getComputedStyle(parent.firstChild);
        return targets.flatMap(target=>{
          parent.style.setProperty('--gamut-target',target);
          return xs.map(x=>{
            if(Array.isArray(x)) {
              parent.style.setProperty('--rgb',x.join(' '));
              x.forEach((v,j)=>parent.style.setProperty('--'+'rgb'[j],String(v)));
            }
            else {
              parent.style.setProperty('--p',typeof x==='number'?x+'%':x);
              parent.style.setProperty('--h',String(x));
            }
            return cs.backgroundColor;
          });
        });
      },{xs,targets});
      const group=t.targets?'pairs':t.name;
      const m=report[group]??={n:0,linear:0,encoded:0,failed:0};
      for(const [i,s] of rows.entries()) {
        const x=xs[i%xs.length],target=targets[Math.floor(i/xs.length)];
        const color=new Color(s.replace(/^color\(rec2020 /,'color('+rec+' ')).to('srgb-linear');
        const v=t.oracle(linear(x,t)),diff=f=>255*Math.max(...v.map((y,j)=>Math.abs(f(y)-f(color.coords[j]))));
        const lin=diff(y=>y),enc=diff(encode);
        m.n++;m.linear=Math.max(lin,m.linear);m.encoded=Math.max(enc,m.encoded);
        const wrongSpace=t.targets && !s.startsWith('color('+target+' ');
        const alpha=t.alpha && x==='foo'?0:1;
        if (!(lin<=.12 && enc<=.5 && color.alpha===alpha && !wrongSpace)) {
          if(m.failed++<3) errors.push([e[0],t.name,x,target,s,lin,enc].join(' '));
        }
      }
    }
    for(const css of scores) {
      await page.setContent(doc(css));
      const rows=await page.evaluate(xs=>{
        const parent=document.querySelector('main'),style=getComputedStyle(parent.firstChild);
        return xs.map(x=>{
          parent.style.setProperty('--p',typeof x==='number'?x+'%':x);
          return +style.opacity;
        });
      },vals);
      for (const [i,actual] of rows.entries()) {
        const c=light(light(linear(vals[i],{}),'fl11'),'a');
        const y=new Color('srgb-linear',c).to('xyz-d65').coords[1];
        const expected=(1+20*Math.round((1.05/(y+.05)-1)*1023/20)/1023)/21;
        check(Math.abs(actual-expected)<.00001,e[0]+' WCAG '+vals[i]+' '+actual+' vs '+expected);
      }
    }
    console.log(e[0],JSON.stringify(report));
  } finally {await browser.close();}
}
if(errors.length) {console.error(errors.join('\n'));process.exitCode=1;}
