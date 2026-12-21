// A live interval must stay inside every reachable target. Measure actual
// colors independently of the compiler and exercise the old graph on refusal.
import { brotliCompressSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { open, pick } from './engines.mjs';
import { compileSheet, compileSyntax, gamutantVite, gamutantPostcss } from '../dist/compiler/index.mjs';
import { colorsIn, want, off, TARGETS, rec2020ReferenceSpace } from './ref/gradient-cases.mjs';
import { evalSpectral31Js, upsampleSpectral31Js, SPECTRAL_31_BASIS, SPECTRAL_31_ILLUMINANT_IDS } from '../src/modules/spectral-31.mjs';
import { SIZE_LIMITS } from '../src/registry.mjs';

const req = createRequire(import.meta.url);
const C = req('colorjs.io'), Color = C.default ?? C, postcss = req('postcss');
const bad = [];
const check = (pass, msg) => { if (!pass) bad.push(msg); };
const call = expr => '.chip{background-color:--gamut-' + expr + '}';
const a = 'oklch(60% .03 var(--t))', b = 'oklch(70% .04 60)';
const grad = (hue, target, start=a, end=b) =>
  '.chip{background-image:linear-gradient(to right,--gamut-fit-gradient(' + [start,end,hue,target].join(',') + '))}';
const spec = (color, lamp) => call('spectral-31(' + color + ',' + lamp + ')');
const paint = 'rgb(92 var(--t) 118)';
const lamps = [...SPECTRAL_31_ILLUMINANT_IDS, 'uv'];
const mix = 'color-mix(in srgb,#369 clamp(0%,var(--p,45%),100%),#c83)';
const cases = [];
const sizeOf = s => [Buffer.byteLength(s),brotliCompressSync(s).length,(s.match(/@property/g)??[]).length];
function fast(src, kind, data, budget) {
  const r = compileSheet(src);
  const control = compileSheet(src,{staticFold:false});
  check(!r.syntax.refused.length && r.syntax.calls > 0 && !r.syntax.folded && r.css.length < control.css.length / 3, 'missed '+src);
  const size = sizeOf(r.css);
  if (budget) check(size.every((x,i)=>x<=budget[i]),'budget '+size+' '+src);
  cases.push({kind,data,css:r.css});
}
for (const target of TARGETS) for (const hue of ['shorter','longer','increasing','decreasing'])
  fast(grad(hue,target),'gradient',{hue,target},SIZE_LIMITS.liveRange.gradient);
fast(grad('increasing','screen'),'gradient',{hue:'increasing',target:'screen'});
fast(call('fit-screen('+a+')'),'single',{input:a});
for (const name of ['cam16-fit','minde-3d','ciede2000-fit','fit-screen']) {
  const input = name === 'ciede2000-fit' ? a.replace('--t)','--t,45)') : a;
  fast(call(name+'('+input+(name==='fit-screen'?',srgb':'')+')'),'single',{input});
  fast(call(name+'('+mix+(name==='fit-screen'?',srgb':'')+')'),'single',{input:mix});
}
for (const lamp of lamps) fast(spec(paint,lamp),'spectral',{lamp,input:paint},SIZE_LIMITS.liveRange.spectral);
fast(spec(a,'fl11'),'spectral',{lamp:'fl11',input:a});
fast(spec(mix,'a'),'spectral',{lamp:'a',input:mix});
fast(spec('--gamut-fit-screen('+a+',srgb)','d50'),'spectral',{lamp:'d50',input:a});
const signed = 'color(display-p3 1 var(--t) .1)';
const unbounded = spec('var(--ink)','a').replace('.chip','.open');
const bounded = spec(paint,'a');
for (const source of [unbounded+bounded,bounded+unbounded,spec('--gamut-fit-screen(var(--paint),srgb)','d50')]) {
  const old = compileSheet(source,{staticFold:false}), next = compileSheet(source);
  check(old.css===next.css && !old.syntax.refused.length && old.syntax.calls===2,'unproved shared input '+source);
}
const no = [
  grad('shorter','srgb',a.replace('.03','.34')), grad('longer','srgb',a,b.replace('.04','.35')),
  grad('shorter','srgb',a.replace('60%','var(--l)')), grad('shorter','srgb',a.replace('.03','none')),
  grad('shorter','srgb',a.replace('60%','60px')), grad('shorter','srgb',a.replace('var(--t)','var(--t) / .5')),
  grad('longer','screen',a.replace('60%','1%')), grad('increasing','screen',a,b.replace('70%','99%')),
  call('fit-screen('+a+',srgb,ray-trace)'), call('ciede2000-fit('+a+')'), call('minde-3d('+a+',var(--w))'),
  call('cam16-fit('+a.replace('.03','.3')+')'), call('cam16-fit('+mix.replace('srgb','oklch')+')'),
  spec('var(--ink)','a'), spec(signed,'d65'), spec('rgb(var(--start) 1 2)','d65'),
  spec('rgb(from var(--ink) r g b)','a'), spec(paint,'kelvin'), spec(paint,'d50,.2'), spec(paint,'a,var(--m)'),
];
for (const source of no) {
  const old = compileSheet(source,{staticFold:false}), next = compileSheet(source);
  check(old.css===next.css && !old.syntax.refused.length && old.syntax.calls===1,'unsafe '+source);
}
for(let i=0;i<31;i++){
  const row=SPECTRAL_31_BASIS.map(xs=>xs[i]);
  check(row.every(x=>x>=0) && Math.abs(row.reduce((x,y)=>x+y)-1)<1e-14,'basis row '+i);
}
const src = grad('shorter','srgb') + spec(paint,'a').replace('.chip','.press');
const syntax = compileSyntax(src,{staticFold:true,from:'colors.css'});
const vite = await gamutantVite({}).transform(src,'colors.css');
const plugin = await postcss([gamutantPostcss({})]).process(src,{from:'colors.css'});
check(vite?.code===syntax.css && plugin.css===syntax.css,'plugin parity');
// The full compiler shares some of the old graph across rules. Measure
// both complete sheets, including the cost of distinct live inputs.
const ops = ['fit-screen','fit-gradient','cam16-fit','minde-3d','ciede2000-fit','spectral-31'];
const combined = Array.from({length:60},(_,i)=>{
  const f=ops[i%ops.length], x='oklch(60% .03 var(--h'+i+',45))';
  const args=f==='fit-screen'?',srgb':f==='spectral-31'?',fl11':'';
  const value=f==='fit-gradient'?'linear-gradient(--gamut-fit-gradient('+x+','+b+',shorter,srgb))':'--gamut-'+f+'('+x+args+')';
  return '.s'+i+'{background:'+value+'}';
}).join('');
const original=compileSheet(combined,{staticFold:false}), output=compileSheet(combined);
const whole=sizeOf(output.css);
check(output.syntax.calls===60 && !output.syntax.refused.length && original.syntax.calls===60 &&
  whole.every((v,i)=>v<=SIZE_LIMITS.liveRange.sheet[i]),'shared sheet '+whole);
console.log('60 calls',sizeOf(original.css),whole);
console.log('Range checks',cases.length,'fast',no.length,'unchanged',bad);

const values = [0,1,45,60,120,180,240,239.999,240.001,-120,360,721,
  ...Array.from({length:31},(_,i)=>(i+.143)*360/31)];
// Same channel metric as spectral-31-check, in addition to the linear check.
const encode = x => {
  const v=Math.max(0,Math.min(1,x));
  return v<=.0031308 ? 12.92*v : 1.055*v**(1/2.4)-.055;
};
const render = (expr,x) => expr===mix
  ? new Color('#369').mix(new Color('#c83'),1-Math.max(0,Math.min(1,x/100)),{space:'srgb'})
  : new Color(expr.replace(/var\(--t(?:,45)?\)/g,String(x)));

for (const e of process.argv.includes('--node') ? [] : pick()) {
  const {browser,page} = await open(e);
  try {
    const rec = await rec2020ReferenceSpace(page);
    await page.setContent('<!doctype html><style>'+output.css+'</style>'+
      Array.from({length:60},(_,i)=>'<i class="s'+i+'"></i>').join(''));
    const combinedRows=await page.evaluate(()=>{
      const nodes=[...document.querySelectorAll('i')];
      const read=()=>nodes.map((el,i)=>i%6===1?getComputedStyle(el).backgroundImage:getComputedStyle(el).backgroundColor);
      const before=read();
      nodes.forEach((_,i)=>document.body.style.setProperty('--h'+i,110+i));
      const after=read();
      document.body.style.setProperty('--h7',240);
      const one=read();
      return before.map((v,i)=>v!==after[i] && (after[i]!==one[i])===(i===7));
    });
    check(combinedRows.length===60 && combinedRows.every(Boolean),e[0]+' inert or coupled inputs '+combinedRows.map((v,i)=>v?'':i).filter(String));
    const media = await page.evaluate(()=>matchMedia('(color-gamut: rec2020)').matches?'rec2020':
      matchMedia('(color-gamut: p3)').matches?'display-p3':'srgb');
    const groups = Object.fromEntries(['gradient','single','spectral'].map(k=>[k,{count:0,fail:0,max:0}]));
    let spectralMax = 0;
    for (const {kind,data,css} of cases) {
      const {hue,input,lamp} = data;
      const target = data.target === 'screen' ? media : data.target;
      await page.setContent('<!doctype html><style>'+css+'</style><main><i class="chip"></i></main>');
      const rgb = input===paint;
      const xs = rgb ? [...Array.from({length:256},(_,i)=>i),-8,256,.35*255,.77*255] : values;
      const rows = await page.evaluate(({xs,targets,kind,rgb})=>{
        const node=document.querySelector('i'), root=node.parentElement, style=getComputedStyle(node);
        if (rgb) node.style.color='color(from rgb(92 var(--t) 118) srgb-linear r g b)';
        return xs.map((x,i)=>{
          const el=i%2?root:node;
          for (const p of ['--t','--p','--gamut-target']) node.style.removeProperty(p);
          el.style.setProperty('--t',x);
          el.style.setProperty('--p',x+'%');
          el.style.setProperty('--gamut-target',targets[i%targets.length]);
          return kind==='gradient'?style.backgroundImage:[style.backgroundColor,style.color];
        });
      },{xs,targets:TARGETS,kind,rgb});
      const g=groups[kind];
      const record=(d,limit,i)=>{
        g.count++;
        if (!(d<=limit)) {
          if (!g.fail) bad.push(e[0]+' '+JSON.stringify(data)+' at '+xs[i]+': '+d+' '+rows[i]);
          g.fail++;
        }
        g.max=Math.max(g.max,d);
      };
      for (const [i,x] of xs.entries()) {
        if (kind==='gradient') {
          const expected=want([a.replace('var(--t)',x),b,hue],target), stops=colorsIn(rows[i]);
          if (stops.length!==5) record(Infinity,2,i);
          else stops.forEach((s,j)=>record(off(s,expected[j],target,rec),2,i));
        } else {
          // Fractional absolute rgb() can be rounded before the input
          // reaches the graph. Read the engine's input for those two cases.
          const src=rgb && !Number.isInteger(x) ? new Color(rows[i][1]).coords :
            render(input,rgb?Math.max(0,Math.min(x,255)):x).to('srgb-linear').coords;
          const wantRGB=kind==='single'?src:evalSpectral31Js(upsampleSpectral31Js(src),{illuminant:lamp}).lin;
          const got = new Color(rows[i][0].replace(/^color\(rec2020 /,'color('+rec+' ')).to('srgb-linear');
          record(255*Math.max(Math.abs(got.alpha-1),...got.coords.map((v,j)=>Math.abs(v-wantRGB[j]))),.12,i);
          if (kind==='spectral') spectralMax=Math.max(spectralMax,
            ...got.coords.map((v,j)=>255*Math.abs(encode(v)-encode(wantRGB[j]))));
        }
      }
    }
    check(spectralMax<=.5,e[0]+' encoded spectral '+spectralMax);
    console.log(e[0],JSON.stringify(groups),'encoded spectral',spectralMax);
    // Compare the invalid-value path and missing components with the
    // unspecialized output. Isolate private declarations of the control.
    const edge = [grad('longer','screen'),call('fit-screen('+a+',srgb)'),call('cam16-fit('+a+')'),
      call('ciede2000-fit('+a.replace('--t)','--t,45)')+')'),call('minde-3d('+a+')'),spec(paint,'a')];
    for (const [j,source] of edge.entries()) {
      const css=compileSheet(source).css;
      const control=compileSheet(source,{staticFold:false}).css.replaceAll('.chip','.old').replaceAll('--gamut-','--ctrl-');
      await page.setContent('<!doctype html><style>'+css+control+'</style><i class="chip"></i><i class="old"></i>');
      const rows=await page.evaluate(gradient=>{
        const styles=[...document.querySelectorAll('i')].map(x=>getComputedStyle(x));
        return ['','foo','none','60 / .5','calc(2 * 4deg)','42'].map(t=>{
          document.body.style.setProperty('--t',t);
          return styles.map(s=>gradient?s.backgroundImage:s.backgroundColor);
        });
      },j===0);
      const channels=s=>{
        const color=new Color(s.replace(/^color\(rec2020 /,'color('+rec+' ')).to('srgb-linear');
        return [...color.coords,color.alpha];
      };
      for (const [i,row] of rows.entries()) {
        if (row[0]===row[1]) continue;
        const [v,w]=row.map(s=>(j?[s]:colorsIn(s)).flatMap(channels));
        const delta=Math.max(...v.map((x,k)=>Math.abs(x-w[k])*255));
        check(v.length===(j?4:20) && delta<=(j ? .5 : 2),e[0]+' edge '+j+'/'+i+' '+delta+' '+row.map(s=>s.slice(0,100)));
      }
    }
  } finally {await browser.close();}
}
if(bad.length){console.error(bad.join('\n'));process.exitCode=1;}
