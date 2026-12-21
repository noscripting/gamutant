// Compare the packaged compiler with the original graph in the same
// browser, using separate registrations. Never infer class controls from HTML.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import postcss from 'postcss';
import { pick, open } from './engines.mjs';
import { PIPE_V2_OPS } from '../src/modules/stage-mux.mjs';
import { compileSheet, gamutantPostcss, gamutantVite } from '../dist/compiler/index.mjs';

const C = createRequire(import.meta.url)('colorjs.io'), Color = C.default ?? C;
const read = p => readFileSync(new URL('../dist/' + p + '.css', import.meta.url), 'utf8');
let failed = false;
function check(ok, msg) {
  if (!ok) failed = true;
  console.log((ok ? 'PASS ' : 'FAIL ') + msg);
}
const chip = call => '.chip{background-color:' + call + '}';
const opts = { specialize: {pipe:['tint','fit-srgb']}, bundleCss:read('all'), html:'<i class="gamut-pipe"></i>' };
const raw = compileSheet('',{...opts,specialize:undefined}).css;
const bound = compileSheet('',opts).css;
const vite = gamutantVite({...opts, prefix:'site-',html:opts.html.replace('gamut-', 'site-')});
check(raw.includes('var(--gamut-op-1,') && !bound.includes('var(--gamut-op-') &&
  bound.length < raw.length / 4 && vite.transform('', 'a.css').code === bound.replaceAll('.gamut-', '.site-'),
  'bind the full bundle before trimming and prefixing, ' + raw.length + ' to ' + bound.length + ' bytes');
for (const specialize of [true, [], {pipe:['typo','pass']}, {pipe:['tint']}, {other:1}, {'color-layers':7},
    {'color-mix':[10,-1]}, {adapt:['d50','sky']}, {daltonize:'red'}]) {
  let rejected = false;
  try { compileSheet('',{...opts,specialize}); } catch (e) { rejected = /specialization|operation/.test(e.message); }
  check(rejected, 'reject ' + JSON.stringify(specialize));
}
for (const call of ['--gamut-adapt(var(--in),var(--white))','--gamut-cvd-sim(var(--in),var(--weight))',
    '--gamut-color-mix(srgb,var(--in),var(--p),blue)','--gamut-color-mix(srgb,var(--in),101,blue)']) {
  const src = chip(call);
  check(compileSheet(src).css === compileSheet(src,{staticFold:false}).css, 'keep live controls ' + call);
}
const src = chip('--gamut-cvd-sim(var(--in),var(--gamut-tritan),var(--level))');
const plugin = await postcss([gamutantPostcss()]).process(src, {from:'a.css'});
const auto = compileSheet(src,{from:'a.css'}).css;
check(auto === plugin.css && auto === gamutantVite().transform(src, 'a.css').code &&
  !auto.includes('var(--gamut-cvd_'), 'same selected observer through both plugins');

const inputs = ['oklch(.61 .21 none)','color(display-p3 .83 .33 .2/.37123)','rgb(20 150 52/0)',
  'lch(60 50 none)','rgb(none 12 230)','hsl(none 50% 25%)','color(srgb-linear 2.4 .8 -.3/.7)',
  'transparent','gray','black','white','color(srgb-linear .179127 .179127 .179127)',
  'rgb(80 none 120)','color(srgb-linear .3 -.1 none)','color(display-p3 none .12 .32)',
  'color(xyz none .2 .5)','color(srgb .3 .4 .2/none)','color(srgb none .4 .5)','color(srgb 0 .003 1)'];
let seed = 619;
const random = () => ((seed = (Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
while (inputs.length < 128) inputs.push('color(' + ['srgb','display-p3','rec2020'][inputs.length%3] +
  ' ' + [random(),random(),random()].join(' ') + '/' + random() + ')');

const groups = [];
const separate = css => css.replaceAll('--gamut--','--ref--').replaceAll('--gamut-out','--ref-out').replaceAll('--gamut-text','--ref-text');
function classes(part, profiles, count=32) {
  const bundleCss = read('parts/' + part);
  const sel = '.gamut-' + part;
  let css = separate(bundleCss) + '.live{background-color:var(--ref-out)}.fixed{background-color:var(--gamut-out)}';
  if (part === 'contrast-color') css = css.replaceAll('--ref-out','--ref-text').replaceAll('--gamut-out','--gamut-text');
  const rows = [];
  for (const [i, [profile, values]] of profiles.entries()) {
    css += compileSheet('', {bundleCss, specialize:{[part]:profile}}).css.replaceAll(sel,'.b'+i);
    for (const [style, extra=''] of values) rows.push([sel.slice(1)+' live '+extra, 'b'+i+' fixed '+extra, style]);
  }
  groups.push({part,css,rows,count});
}
function calls(part, list, count=32) {
  const source = list.map(([expr], i) => chip(expr).replace('.chip', '.c'+i)).join('');
  const a = compileSheet(source,{staticFold:false}), b = compileSheet(source);
  const single = (staticFold) => list.map(([expr], i) =>
    compileSheet(chip(expr).replace('.chip', '.c'+i),{staticFold}).css).join('');
  const before = single(false), after = single(true);
  check(!a.syntax.refused.length && !b.syntax.refused.length && after.length < before.length && b.css.length <= a.css.length,
    part + ' single calls ' + before.length + ' to ' + after.length + ', shared sheet ' +
    a.css.length + ' to ' + b.css.length + ' bytes, ' + b.syntax.refused.join());
  const css = separate(before).replaceAll('.c', '.a') + after;
  groups.push({part:'call-'+part,css,count,rows:list.flatMap(([,styles=['']],i) => styles.map(s => ['a'+i,'c'+i,s]))});
  groups.push({part:'shared-'+part,css:separate(a.css).replaceAll('.c','.a') + b.css,
    count:8,rows:groups.at(-1).rows});
}
const val = '--gamut-in:var(--in);';
const op = (a,b) => val+'--gamut-op-1:var(--gamut-op-'+a+');--gamut-op-2:var(--gamut-op-'+b+');--gamut-pipe-amount:var(--amount)';
const ops = PIPE_V2_OPS;
classes('pipe',ops.flatMap(a => ops.map(b => [[a,b],[[op(a,b)]]])),128);
classes('pipe',[[[null,'tint'],ops.map(a=>[op(a,'tint')])],[['fit-p3',null],ops.map(b=>[op('fit-p3',b)])]]);
const observers = ['protan','deutan','tritan'];
for (const part of ['cvd-sim','daltonize']) classes(part, observers.map(o => [o,
  [-.1,0,.33,1,2].map(x => [val+'--gamut-cvd:var(--gamut-'+o+');--gamut-severity:'+x+';--gamut-strength:'+x])]));
calls('cvd-sim', [...observers.map(o=>['--gamut-cvd-sim(var(--in),var(--gamut-'+o+'),var(--level))']),
  ['--gamut-cvd-sim(var(--in))'],['--gamut-cvd-sim(var(--in),var(--weight))']],128);
const whites = ['d65','a','fl2','d50','d75','e'];
const pairs = whites.flatMap(a=>whites.map(b=>[a,b]));
classes('adapt',pairs.map(([a,b])=>[[a,b],[[val+'--gamut-from:var(--gamut-'+a+');--gamut-to:var(--gamut-'+b+')']]]),128);
calls('adapt',pairs.map(([a,b])=>['--gamut-adapt(var(--in),var(--gamut-'+a+'),var(--gamut-'+b+'))'])
  .concat([['--gamut-adapt(var(--in))'],['--gamut-adapt(var(--in),var(--gamut-d75))']]),128);
const colors = ['var(--in)','#3377994a','#a92f2871','#032af454','#99e2de36','#ffcc0042'];
const fill = n => colors.slice(0,n).map((v,i)=>'--gamut-'+(i+1)+':'+v+';').join('');
const counts = [1,2,3,4,5,6];
const tries = [[],['#2268'],['black','white'],['#1119','#f338'],['var(--missing)','blue'],
  ['color(display-p3 1 0 .45)','lime'],['transparent','red'],['color(srgb .2 none .3)','tan']];
const ratios = ['none','-2','bogus',0,1.3,4.5,7,21];
classes('contrast-color', [[2,tries.flatMap(colors=>ratios.flatMap(r=>['dark','light'].map(s=>[
  'color-scheme:'+s+';--gamut-bg:var(--in);--gamut-ratio:'+r+';'+
  colors.map((v,i)=>'--gamut-try-'+(i+1)+':'+v+';').join('')])))]]);
calls('contrast-color',tries.map(cs=>['--gamut-contrast-color('+['var(--in)','var(--ratio)',...cs]+')',
  ratios.map(r=>'--ratio:'+r)]).concat([['contrast-color(var(--in) tbd-bg wcag2(aa),red,white)']]));
const blends = ['','multiply','screen','overlay','darken','lighten','color-dodge','color-burn','hard-light',
  'soft-light','difference','exclusion','hue','saturation','color','luminosity'];
classes('color-layers', counts.map(n=>[n,blends.map(b=>[fill(n), b && 'gamut-blend-'+b])]));
calls('color-layers',counts.map(n=>['--gamut-color-layers('+colors.slice(0,n)+')'])
  .concat([['--gamut-color-layers(var(--in),none,blue)'],['--gamut-color-layers(var(--in),none,none,none,#ffa6)']]));
const spaces = ['srgb','oklab','oklch longer hue','hsl shorter hue','display-p3'];
const shares = [[null],[null,null],[37,null],[0,0],[23.5,12],[85,70],[null,null,null],
  [0,0,20],[100,0,null,0],[20,10,10,10,null],[2,4,6,8,10,70],[.1,.2,99.7],
  [1,2,3,4,null,null],[0,0,0,0,0,0],[0,0,.01,34.84,1,32]];
classes('color-mix', shares.map(s=>[s,[...spaces,'paint'].map(space=>[
  fill(s.length)+'--gamut-count:'+s.length+';--gamut-space:'+space+';'+
    s.map((v,i)=>v==null?'':'--gamut-pct-'+(i+1)+':'+v+';').join(''),space==='paint'?'gamut-mix-paint':''])]));
calls('color-mix',shares.map(s=>['--gamut-color-mix(var(--space),'+s.flatMap((p,i)=>[colors[i],p??'none'])+')',
  spaces.map(sp=>'--space:'+sp)]).concat([['color-mix(in srgb,var(--in),blue 10%,red)'],
  ['--gamut-color-mix(paint,var(--in),37,blue)']]));
const stops = [...colors,'#ace','olive'];
const t = spaces.flatMap(sp=>[-1,0,.25,.5,1,1.1].map(v=>'--t:'+v+';--space:'+sp));
calls('interpolate', [...counts,7,8].map(n=>['--gamut-color-interpolate(var(--space),var(--t),'+
  stops.slice(0,n).flatMap((c,i)=>[c,i/Math.max(n-1,1)])+')',t]).concat([
  ['--gamut-color-interpolate(srgb,var(--t),var(--in),0,color(srgb none .3 .2),1)',t],
  ['--gamut-color-interpolate(srgb,var(--t),var(--in),0,red,none)',t],
  ['--gamut-color-interpolate(srgb,var(--t),var(--in),0,red,var(--at))',['--at:.3','--at:bad','--at:0']],
]),20);

// Exercise the package entry and the fixed class independently. Unit

// measured cards when available. The exported checks carry no lab data.
import { brotliCompressSync } from 'node:zlib';
import { SIZE_LIMITS } from '../src/registry.mjs';
import { existsSync } from 'node:fs';
import { compileSpectralPresets } from '../dist/compiler/spectral.mjs';
import { SPECTRAL_31_ILLUMINANT_IDS as lamps, evalSpectral31Js } from '../src/modules/spectral-31.mjs';
const band = Array.from({ length: 31 }, (_, i) => i);
const cardsFile = new URL('./vendor/data/d01-measured.json', import.meta.url);
const cards = existsSync(cardsFile)
  ? JSON.parse(readFileSync(cardsFile, 'utf8')).samples.map(s =>
    band.map(i => s.reflectance[(400 + 10*i - s.firstNm) / s.stepNm]))
  : [band.map(i => i/30), band.map(i => 1-i/30), band.map(() => .5)];
const spectra = [...cards, band.map(i => +(i === 15)), ...band.map(j => band.map(i => +(i === j)))];
const packed = spectra.map(v => Array.from({ length: 11 }, (_, k) =>
  '--gamut-s' + k + ':color(srgb-linear ' + [0,1,2].map(j => v[k*3+j] ?? .9).join(' ') + ')').join(';'));
const reference = lamps.map(illuminant => spectra.map(v => evalSpectral31Js(v, { illuminant }).lin));
const liveLight = compileSpectralPresets();
const budget = SIZE_LIMITS.spectralPresets;
check(Buffer.byteLength(liveLight) <= budget.raw && brotliCompressSync(liveLight).length <= budget.brotli
  && liveLight.split('@property').length - 1 <= budget.registers, 'seven lamps within budget');
const fixedLights = lamps.map(illuminant => compileSheet('', {
  html:'<i class="gamut-spectral-31"></i>', bundleCss:read('all'),
  specialize:{'spectral-31':{banks:11, illuminant}},
}).css);
check(fixedLights.every(s => s.includes('--gamut-s10') && !s.includes('--gamut-kelvin') && s.length < 4000),
  'fixed bank sheets cut the general light integration');
async function measureLights(page, engine) {
  const byte = v => 255 * Math.min(1, Math.max(0, v <= .0031308 ? 12.92*v : 1.055*v**(1/2.4)-.055));
  await page.setContent('<!doctype html><style></style><style>i{color:color(from var(--gamut-out) srgb-linear r g b)}</style><main><i class="gamut-spectral-31"></i></main>');
  for (const sheet of [liveLight, fixedLights]) {
    const got = await page.evaluate(({ sheet, lamps, packed }) => {
      const style = document.querySelector('style'), el = document.querySelector('i');
      if (typeof sheet === 'string') style.textContent = sheet;
      return lamps.map((lamp,i) => {
        if (Array.isArray(sheet)) style.textContent = sheet[i];
        el.parentNode.style.setProperty('--gamut-illuminant',Array.isArray(sheet) ? 'kelvin' : lamp);
        return packed.map(s => {
          el.style.cssText = s;
          return getComputedStyle(el).color;
        });
      });
    }, {sheet, lamps, packed});
    const errors = got.flatMap((row,i) => row.map((color,j) => {
      const m = /^color\(srgb-linear ([^/)]+)\)$/.exec(color);
      if (!m) return Infinity;
      const rgb = m[1].trim().split(/\s+/).map(Number);
      return Math.max(...reference[i][j].map((x,k) => Math.abs(byte(x)-byte(rgb[k]))));
    }));
    const count = errors.filter(e => e < .002).length;
    check(errors.length === 245 && count === 245, engine+' '+(sheet===liveLight?'live':'fixed')+
      ' packed spectra '+count+'/245 max '+Math.max(...errors).toFixed(7)+'/255');
  }
}

function difference(x,y) {
  if (x===y) return 0;
  const rgb = v => { const c = new Color(v).to('srgb'); return [...c.coords.map(n=>n??0),c.alpha]; };
  const a=rgb(x), b=rgb(y);
  return Math.max(...a.map((v,i)=>255*Math.abs(v-b[i])));
}
for (const [part,bad] of Object.entries({
  'apca-text':[{severity:1},{severity:'0'},{severity:0,target:'srgb'}],
  'theme-solve':[{},null], 'color-extract':[{space:'p3',alpha:false,hdr:false},{space:'srgb',hdr:false}],
  zcam:[{white:'a',surround:1,la:-1}], 'cam16-vc':[{white:'d65',surround:'dim',la:1,toWhite:'d55'}],
  'fit-screen':[{target:'screen'},{target:'srgb',method:'clip'},{target:'srgb',fastInside:1}],
  'soft-proof':[{press:'swop',gcr:.5,tac:3,bpc:0,paperSim:0},{press:'newsprint',gcr:NaN,tac:2,bpc:0,paperSim:0}],
})) for(const profile of bad) {
  let caught=false;
  try { compileSheet('',{specialize:{[part]:profile},bundleCss:read('parts/'+part)}); }
  catch(e) { caught=/Invalid gamutant specialization/.test(e.message); }
  check(caught,'reject '+part+' '+JSON.stringify(profile));
}
for(const expr of ['--gamut-apca-text(var(--in))','--gamut-wcag-cvd(var(--in),red,4.5,var(--s))',
    '--gamut-brand-repair(var(--in),#fff,blue,60,.2,.8)']) {
  check(compileSheet(chip(expr)).css===compileSheet(chip(expr),{staticFold:false}).css,'keep observers '+expr);
}
import { boundCases } from './ref/bound-cases.mjs';
for (const [part,max] of Object.entries(SIZE_LIMITS.bound)) {
  const sizes=boundCases.filter(r=>r.part+(r.name?.endsWith('-byte')?'-byte':'')===part)
    .map(r=>Buffer.byteLength(r.sheets[1]));
  check(sizes.length && Math.max(...sizes)<=max,part+' bound '+Math.max(...sizes)+' / '+max+' B');
}
async function measureProfiles(page,engine,check,difference) {
  const issues=[], groups=new Map();
  for (const r of boundCases) {
    const results=await page.evaluate(({sheets,html,inputs,reader,props,controls,read})=>{
      document.head.innerHTML='<style></style>';
      const style=document.querySelector('style');
      return sheets.map((sheet,i)=>{
        style.textContent=sheet+read+(props[2]==='--gamut-cmyk-k'?'i{background-color:var(--gamut-cmyk-k)}':'');
        document.body.innerHTML=html;
        const input=document.querySelector('i'), output=document.querySelector(reader);
        input.parentElement.style.cssText=i ? (controls.match(/--gamut-target:[^;]+/)?.[0] ?? '') : controls;
        return inputs.map(s=>{
          input.style.cssText=s;
          const st=getComputedStyle(output);
          return props.map(p=>p==='--gamut-cmyk-k'?st.backgroundColor:st.getPropertyValue(p).trim());
        });
      });
    },r);
    const name=r.name??r.part;
    const data=groups.get(r.part)??{total:0,failed:0,max:0,tac:0};
    groups.set(r.part,data);
    let bad=0;
    for(const [i,a] of results[0].entries()) {
      const b=results[1][i];
      const error=Math.max(...a.map((s,j)=>{
        if (!s||!b[j]||s==='-999'||b[j]==='-999') return Infinity;
        if(r.child)return Math.abs(Number(s)-Number(b[j]));
        if(s===b[j])return 0;
        if(r.props[0]==='--gamut-text') {
          const bytes=c=>new Color(c).to('srgb').coords.map(x=>Math.round(x*255));
          return Math.max(...bytes(s).map((x,k)=>Math.abs(x-bytes(b[j])[k])));
        }
        try { return difference(s,b[j]); } catch { return Infinity; }
      }));
      const sum=r.tac ? Number(/^color\(srgb-linear [^ ]+ ([^ ]+)/.exec(b[2])?.[1]??Infinity) : 0;
      const excess=r.tac?sum-r.tac:0;
      data.total++;
      data.max=Math.max(data.max,error);
      data.tac=Math.max(data.tac,excess);
      if (!(error<=(r.appearance ? .05 : r.child ? 1e-6 : 0) && excess<=.001)) {
        data.failed++;
        if (!bad++) issues.push([name,i,error,excess,a,b]);
      }
    }
    if (bad) console.log('MISMATCH',engine,bad,JSON.stringify(issues.at(-1)));
  }
  for(const [name,data] of groups)check(!data.failed,engine+' '+name+' '+JSON.stringify(data));
}
// Compile each leg on its own as the reference. Keep the caller's
// one source guard even when the first hue or alpha is missing.
const adaptCall=(v,a,b)=>'--gamut-adapt('+v+',var(--gamut-'+a+'),var(--gamut-'+b+'))';
const lens=['d65','d50','a','fl2'];
const series=(ids,source='var(--in)')=>ids.slice(1).reduce((s,b,i)=>adaptCall(s,ids[i],b),source);
const allSteps=series(lens);
const chained=compileSheet(chip(allSteps));
const metrics=[Buffer.byteLength(chained.css),brotliCompressSync(chained.css).length,
  (chained.css.match(/@property /g)??[]).length];
check(chained.syntax.calls===3 && !chained.syntax.refused.length &&
  metrics.every((x,i)=>x<=SIZE_LIMITS.boundChain[i]),'white point chain '+metrics);
const unknown=allSteps.replace('var(--gamut-d50)','var(--source)');
check((compileSheet(chip(unknown)).css.match(/@property /g)??[]).length>1,
  'a dynamic white point is a real computation boundary');
function legs(ids,i) {
  return ids.slice(1).map((b,j)=>{
    const step='--leg'+i;
    const expr=adaptCall(j?'var('+step+(j-1)+')':'var(--in)',ids[j],b);
    return compileSheet('.chip{'+step+j+':'+expr+'}',{from:step+j+'.css'}).css;
  }).join('');
}
import { mixedCases } from './ref/mixed-chains.mjs';
const mixed=mixedCases();
const hdrFit=(h,target='srgb')=>'--gamut-fit-screen(--gamut-hdr-tone(var(--in),aces,'+h+','+target+'),srgb)';
for(const value of [hdrFit(2),hdrFit('var(--h)'),hdrFit(1,'display-p3')])
  check(compileSheet(chip(value)).css.includes('--_b_'),'keep search for '+value);
const sharedFits=compileSheet(chip(hdrFit(1))+'.other{background-color:'+hdrFit(2)+'}').css;
check((sharedFits.match(/@property --_b_/g)??[]).length===1,'separate bounded and unrestricted fits');
import { gradientPairs, TARGETS, colorsIn } from './ref/gradient-cases.mjs';

const gradient=read('parts/fit-gradient');
const profile={target:'srgb',hue:'shorter',easing:false};
const specializeGradient=(p,bundleCss=gradient)=>compileSheet('',{bundleCss,specialize:{'fit-gradient':p}}).css;
for (const [p,sheet] of [[{...profile,hue:'short'}],[{...profile,target:'screen'}],
  [{...profile,easing:true}],[profile,gradient.replace('shorter hue','longer hue')]]) {
  let threw=false;
  try { specializeGradient(p,sheet); } catch { threw=true; }
  check(threw,'reject open or modified gradient');
}
const countRegs=css=>css.split('@property').length-1;
for (const bundle of [gradient,read('mix'),read('all')]) {
  const css=specializeGradient(profile,bundle);
  check(countRegs(css)<=countRegs(bundle)-1 && css.length<bundle.length &&
    !/--gamut-gradient-hue|--gamut-gradient-ease|--gamut--fg-tgt/.test(css),
    'fixed gradient '+bundle.length+' to '+css.length+' B, '+countRegs(bundle)+' to '+countRegs(css)+' registrations');
}
const arcPairs=[...gradientPairs(100),['oklch(.6 .2 none)','blue'],['red','oklch(.7 0 270)']];
async function checkArcs(page,label) {
  let peak=0, changed=0;
  for (const hue of ['shorter','longer','increasing','decreasing']) for (const target of TARGETS) {
    const css=specializeGradient({hue,target,easing:false})
      .replaceAll('--gamut--','--fixed--').replaceAll('.gamut-fit-gradient','.fixed');
    await page.setContent('<style>'+gradient+css+'i{background:linear-gradient(90deg,var(--gamut-gradient-stops))}</style>'+
      '<i class="gamut-fit-gradient"></i><i class="fixed"></i>');
    const diff=await page.evaluate(({arcPairs,hue,target})=>{
      const style=document.body.style, els=[...document.querySelectorAll('i')];
      style.setProperty('--gamut-target',target);
      style.setProperty('--gamut-gradient-hue',hue + ' hue');
      const result=[],seen=new Set();
      for (const [a,b] of arcPairs) {
        style.setProperty('--gamut-gradient-from',a);
        style.setProperty('--gamut-gradient-to',b);
        const [live,fixed]=els.map(el=>getComputedStyle(el).backgroundImage);
        seen.add(live);
        if (live!==fixed || live==='none') result.push([live,fixed,a,b]);
      }
      return {result,distinct:seen.size};
    },{arcPairs,hue,target});
    if (diff.distinct<100) peak=Infinity;
    for (const [a,b,x,y] of diff.result) {
      const aa=colorsIn(a),bb=colorsIn(b);
      const error=aa.length!==5 || bb.length!==5 ? Infinity : Math.max(...aa.map((c,i)=>{
        const p=new Color(c),q=new Color(bb[i]).to(p.space);
        return 255*Math.max(...[...p.coords,p.alpha].map((v,j)=>Math.abs(v-[...q.coords,q.alpha][j])));
      }));
      if(error>.05 && !changed++) console.log('first difference',hue,target,x,y,error);
      peak=Math.max(peak,error);
    }
  }
  check(peak<=.05,label+' '+arcPairs.length+' pairs x 4 arcs x 5 targets, peak '+peak+'/255');
  for (const reverse of [false,true]) {
    const ends=['#336699','var(--end)'];
    if (reverse) ends.reverse();
    const source='.chip{background:linear-gradient(90deg,--gamut-fit-gradient('+ends.join(',')+',longer,srgb))}';
    const a=compileSheet(source,{staticFold:false}).css,b=compileSheet(source).css;
    const get=async css=>{
      await page.setContent('<style>'+css+'</style><i class="chip"></i>');
      return page.evaluate(()=>['red','blue'].map(color=>{
        document.body.style.setProperty('--end',color);
        return getComputedStyle(document.querySelector('i')).backgroundImage;
      }));
    };
    const before=await get(a),after=await get(b);
    check(b.length<a.length && countRegs(b)<countRegs(a) && after[0]!==after[1] && before.every((s,i)=>{
      const p=colorsIn(s),q=colorsIn(after[i]);
      return p.length===5 && q.length===5 && p.every((c,k)=>new Color(c).to('srgb').coords.every((v,j)=>
        255*Math.abs(v-new Color(q[k]).to('srgb').coords[j])<=.05));
    }),label+' one literal endpoint '+reverse+' '+a.length+' to '+b.length+' B');
  }
}

import {themes,liveTheme,paths,guarded,bundleCss,bind as fastPart} from './ref/dual-theme.mjs';
import {evalPressCmykJs,PRESS_PROFILES} from '../src/modules/soft-proof-eval.mjs';

const darkPair=(v,i)=>v.replace('light-dark(light-dark(#123,#456),#ace)',i?'#ace':'#123')
  .replace(/light-dark\((oklch\([^)]+\)|#[\da-f]+),(oklch\([^)]+\)|#[\da-f]+)\)/g,(_,a,b)=>i?b:a);
const themeRows=[...themes,liveTheme].map((v,i)=>{
  const rule=s=>'.case'+i+'{color:'+s+'}';
  const css=compileSheet(rule(v),{paths}).css;
  check(css.includes('light-dark(') && !/@property|@keyframes|@container/.test(css),'native theme '+v);
  return {css,refs:[0,1].map(side=>compileSheet(rule(darkPair(v,side)),{paths}).css)};
});
for(const v of ['--gamut-zcam(#123,light-dark(2,4))','--gamut-zcam(light-dark(currentcolor,#ace),2)',
  '--gamut-zcam(light-dark(#123,var(--brand)),2)']) check(!compileSheet(chip(v)).syntax.folded,'dynamic or invalid '+v);
for (const part of guarded) {
  const sheet=compileSheet('',{bundleCss:read('all'),specialize:{[part]:{fastInside:true}}}).css;
  check(sheet.includes('--gamut--inside-'+part),'guard in all '+part);
}
check(fastPart('soft-proof',{press:'fogra39',tac:3,gcr:.5,bpc:0,paperSim:0}).includes('--gamut--inside-soft-proof'),'fixed press + guard');

async function checkDual(page,label) {
  await page.setContent('<style>'+themeRows.map(r=>r.css+r.refs.map((x,i)=>x.replace('.case','.ref'+i+'-')).join('')).join('')+'</style>'+
    themeRows.map((_,i)=>'<i class="case'+i+'"></i><i class="ref0-'+i+'"></i><i class="ref1-'+i+'"></i>').join(''));
  const ok=await page.evaluate(()=>[0,1,0,1].every((mode,t)=>{
    document.body.style.cssText='color-scheme:'+(mode?'dark':'light')+';--t:'+(t-2);
    return Array.from(document.querySelectorAll('i')).every((el,i,a)=>i%3 ||
      getComputedStyle(el).color===getComputedStyle(a[i+mode+1]).color && getComputedStyle(el).color!==getComputedStyle(a[i+2-mode]).color);
  }));
  check(ok,label+' dual colors match separate programs on four live changes');
  let seed=99;
  const rand=()=>((seed=(1664525*seed+1013904223)>>>0)/4294967296);
  for(const part of guarded) {
    const press=part==='soft-proof';
    for(const dest of press?Object.keys(PRESS_PROFILES):['srgb','display-p3','rec2020','a98-rgb','prophoto-rgb']) {
      const cases=Array.from({length:press?600:256},(_,i)=>{
        if (!press) return [(part==='hct'?'--gamut-hct-h:'+360*rand()+';--gamut-hct-c:'+150*rand()+';--gamut-hct-t:':
          '--gamut-in:color(srgb '+[rand(),rand(),rand()].join(' ')+');--gamut-chroma-scale:'+(i%2?1.8:.5)+';--gamut-tone:')+(5+6*(i%16))];
        const limit=PRESS_PROFILES[dest].tac;
        let lin;
        if(i<400) {
          let q;
          do {q=[rand(),rand(),rand(),.92*rand()];} while(q.reduce((a,b)=>a+b)>limit-.02);
          lin=evalPressCmykJs(...q,{press:dest}).lin;
        } else lin=i%2?[rand(),0,rand()]:[0,.03*rand(),.01*rand()];
        const tac=i<400?limit:2.2;
        return ['--gamut-in:color(srgb-linear '+lin.join(' ')+');--gamut-gcr:'+([0,.5,1][i%3])+';--gamut-tac:'+tac,tac];
      });
      const read=async css=>{
        await page.setContent('<style>'+css+'i{color:color(from var(--gamut-out) srgb r g b);background-color:var(--gamut-cmyk-k)}</style><div style="--gamut-'+(press?'press':'target')+':'+dest+'"><i class="gamut-'+part+'"></i></div>');
        return page.evaluate(cases=>{
          const el=document.querySelector('i');
          return cases.map(([input,tac])=>{
            el.style.cssText=input;
            const s=getComputedStyle(el);
            return [...s.color.slice(11,-1).split(/\s+/).map(Number),tac?Number(s.backgroundColor.split(' ')[2])-tac:0];
          });
        },cases);
      };
      const a=await read(bundleCss(part)),b=await read(fastPart(part));
      const peak=Math.max(...b.map((v,i)=>v.length!==4?Infinity:255*Math.max(...v.slice(0,3).map((x,k)=>Math.abs(x-a[i][k])))));
      const ink=Math.max(...b.map(v=>v[3]));
      check(peak<=(press?.5:.01) && ink<=.001,label+' '+part+' '+dest+' '+cases.length+' peak vs live '+peak+' /255, total ink excess '+ink);
    }
  }
}

async function measureChains(page,label) {
  const reverse=[...lens].reverse();
  const css=compileSheet('.chip{color:'+allSteps+';background-color:'+series(reverse)+'}').css;
  const ref=legs(lens,0)+legs(reverse,1)+'.chip{color:var(--leg02);background-color:var(--leg12)}';
  const grid=['oklch(.6 .18 none)','lch(54 41 none)','rgb(none 44 52)','transparent',
    'rgb(8 42 219/none)','color(srgb .3 .4 .7/0)','black','white','#777','oklab(.5 none .12)'];
  for(let i=0;i<256;i++)grid.push('color(display-p3 '+[31,57,71].map(x=>(i*x%127)/127).join(' ')+' / '+((i*43%100)+.2)/100+')');
  const [a,b]=await page.evaluate(({css,ref,grid})=>{
    document.head.innerHTML='<style></style>';
    document.body.innerHTML='<i class="chip"></i>';
    const el=document.querySelector('i');
    return [css,ref].map(s=>{
      document.querySelector('style').textContent=s;
      return grid.flatMap(c=>{
        el.style.setProperty('--in',c);
        const st=getComputedStyle(el);
        return [st.color,st.backgroundColor];
      });
    });
  },{css,ref,grid});
  const rgba=s=>{const v=new Color(s).to('srgb');return [...v.coords.map(x=>Math.max(0,Math.min(1,x??0))),v.alpha??0]};
  // Use two separate rules for the independent reference, so the
  // compiler cannot infer the bound from the input to the second call.
  const extremes=['color(srgb-linear 6 .05 .1)','color(srgb-linear .1 5 .01)',
    'color(srgb-linear .1 .01 7)','color(srgb-linear 8 1.5 .2)'];
  const outer=compileSheet(chip('--gamut-fit-screen(var(--paint),srgb)')).css;
  for (const expr of ['--gamut-cvd-sim(var(--in),var(--gamut-deutan),.75)',
      '--gamut-hdr-tone(var(--in),aces,1,srgb)']) {
    const single=compileSheet(chip(expr)).css;
    const css=compileSheet(chip('--gamut-fit-screen('+expr+',srgb)')).css;
    const prior=postcss.parse(single);
    prior.walkDecls('background-color',d=>{ d.prop='--paint'; });
    const [got,want]=await page.evaluate(({styles,inputs})=>{
      const el=document.querySelector('i');
      return styles.map(s=>{
        document.querySelector('style').textContent=s;
        return inputs.map(c=>{
          el.style.setProperty('--in',c);
          return getComputedStyle(el).backgroundColor;
        });
      });
    },{styles:[css,prior.toString()+outer], inputs:[...grid,...extremes]});
    const delta=Math.max(...got.flatMap((s,i)=>rgba(s).map((v,j)=>Math.abs(v-rgba(want[i])[j])*255)));
    const pins=s=>(s.match(/@property /g)??[]).length;
    check(delta<=.1 && new Set(got).size>150 && pins(css)===pins(single)+2 && !css.includes('--_b_'),
      label+' bounded '+expr+' '+pins(css)+' regs '+css.length+' B '+delta+'/255');
  }
  for (const {expr,css,ref,regs} of mixed) {
    const [p,q]=await page.evaluate(({css,ref,grid})=>{
      const el=document.querySelector('i');
      return [css,ref].map(s=>{
        document.querySelector('style').textContent=s;
        return grid.map((c,i)=>{el.style.setProperty('--in',c);el.style.setProperty('--g',i);return getComputedStyle(el).backgroundColor});
      });
    },{css,ref,grid});
    const errors=p.map((s,i)=>Math.max(...rgba(s).map((v,j)=>Math.abs(v-rgba(q[i])[j])*255)));
    const peak=Math.max(...errors), j=errors.indexOf(peak);
    check(peak<=.05 && regs===1 && css.length<=(expr.includes('rgb(10') ? 980 : 2600) && new Set(p).size>120,label+' mixed '+expr+' '+regs+' regs '+css.length+' B '+peak+' '+grid[j]+' '+p[j]+' '+q[j]);
  }
  const peak=Math.max(...a.flatMap((s,i)=>rgba(s).map((v,j)=>Math.abs(v-rgba(b[i])[j])*255)));
  check(new Set(a).size>256 && peak<=.25,label+' '+a.length+' white point chains, peak '+peak+'/255');
}

import {toSrgb,min4Apca} from './ref/apca-projection.mjs';

function solverRows(){
  const profiles=[2,3,4,5].map(colors=>['palette-solve',{bg:'#fff',lc:60,colors}]);
  profiles.push(['theme-solve',{fg:'oklab(var(--u) 0 0)',bg:'oklab(.97 0 0)',severity:0,lc:45}]);
  const paths={'--u':[.71,.75]};
  const rows=profiles.map(([part,profile])=>{
    const theme=part==='theme-solve', n=profile.colors??2;
    const outputs=theme?['fg-out','bg-out']:Array.from({length:n},(_,i)=>'out-'+(i+1));
    const props=['color','background-color','outline-color','border-top-color','border-bottom-color'];
    const sink='i{'+outputs.map((x,i)=>props[i]+':var(--gamut-'+x+')').join(';')+'}';
    const bundleCss=read('parts/'+part),specialize={[part]:profile};
    const css=compileSheet('',{bundleCss,specialize,paths}).css;
    const trimmed=compileSheet('',{bundleCss:read('all'),specialize,paths,html:'<i class="gamut-'+part+'"></i>'}).css;
    const regs=css.split('@property').length-1;
    check(regs<=(theme?0:n===3?8:19) && [css,trimmed].every(s=>
      outputs.every(key=>s.includes('--gamut-'+key+':')) &&
      (theme ? !s.includes('--gamut--t9:') : !s.includes('--gamut-c'+(n+1)+',')) &&
      [...s.matchAll(/var\(--gamut--t(\d+)/g)].every(m=>s.includes('--gamut--t'+m[1]+':'))),
      part+' active '+n+' '+regs+' registrations, '+css.length+' B');
    // Black keeps unused slots outside the two active colors' conflict radius.
    const cases=Array.from({length:128},(_,i)=>theme?
      '--gamut-fg:oklab(var(--u) 0 0);--gamut-bg:oklab(.97 0 0);--gamut-lc:45;--gamut-severity:0;--u:'+(.71+.04*i/127):
      '--gamut-bg:#fff;--gamut-lc:60;--gamut-c1:oklch(.6 .18 '+i*360/128+');--gamut-c2:#2ca453;--gamut-c3:'+(n===2?'#000;--gamut-c4:#000;--gamut-c5:#000;--gamut-c6:#000':'#bf5429'));
    return {part,theme,n,cases,props:props.slice(0,n),sheets:[bundleCss+sink,css+sink]};
  });
  for(const [part,profile] of profiles.slice(-2)){
    const bundleCss=read('parts/'+part);
    for(const invalid of [{...profile,extra:0},profile.fg?{...profile,severity:.5}:{...profile,colors:1}]){
      let rejected=false;
      try {compileSheet('',{bundleCss,paths,specialize:{[part]:invalid}});}
      catch(e){rejected=/specialization/.test(e.message);}
      check(rejected,part+' refuses '+JSON.stringify(invalid));
    }
  }
  return rows;
}
const activeSolvers=solverRows();
async function checkSolvers(page,engine){
  for(const {part,theme,n,cases,props,sheets} of activeSolvers){
    const outputs=[];
    for(const css of sheets){
      await page.setContent('<style>'+css+'</style><i class="gamut-'+part+'"></i>');
      if(!theme && n===2) {
        // Unused default colors can conflict with active inputs. Binding
        // two slots makes their presence or absence immaterial.
        const changed=await page.evaluate(rows=>{
          const el=document.querySelector('i');
          const color=()=>getComputedStyle(el).color;
          return rows.some(v=>{
            el.style.cssText=v;
            const a=color();
            el.style.cssText=v.split(';--gamut-c3:')[0]+';--gamut-c3:#bf5429';
            return a!==color();
          });
        },cases);
        check(changed===(css===sheets[0]),engine+' inactive colors '+(changed?'affect six':'ignored by two'));
      }
      outputs.push(await page.evaluate(({cases,props})=>{
        const el=document.querySelector('i');
        return cases.map(row=>{
          el.style.cssText=row;
          const st=getComputedStyle(el);
          return props.map(p=>st.getPropertyValue(p));
        });
      },{cases,props}));
    }
    const lin=s=>new Color(s).to('srgb-linear').coords;
    const peak=Math.max(...outputs[1].flatMap((a,i)=>a.flatMap((s,j)=>{
      const ref=lin(outputs[0][i][j]);
      return lin(s).map((v,k)=>Math.abs(v-ref[k])*255);
    })));
    const floor=Math.min(...outputs[1].map(row=>theme?min4Apca(toSrgb(row[0]),toSrgb(row[1]),0):
      Math.min(...row.map(s=>min4Apca(toSrgb(s),[1,1,1],1)))));
    // Firefox rounds color-mix(in oklab) alpha to 3 decimals,
    // giving up to ~0.27/255 linear difference against the exact quadratic bindTheme at L ~ 0.65.
    check(peak<=(theme && engine==='Firefox' ? .35 : .05) && floor>=(theme?45:60) && new Set(outputs[1].map(r=>r[0])).size>80,
      engine+' '+part+' '+n+' slots peak '+peak+'/255 floor '+floor);
  }
}


const defaults={scheme:'light',contrast:'normal',target:'srgb',harmony:'complementary'};
const system=read('parts/system');
const fixed=(p,bundleCss=system)=>compileSheet('',{bundleCss,specialize:{system:p}}).css;
for(const bad of [{scheme:'auto'},{target:'p3'},{contrast:'more'},{harmony:'none'},{brand:'var(--seed)'},{seed:'red'}]){
  let rejected=false;
  try{fixed({...defaults,...bad})}catch(e){rejected=/specialization|literal/.test(e.message)}
  check(rejected,'reject system '+JSON.stringify(bad));
}
const dual={...defaults,scheme:'light-dark',brand:'#2563eb'};
check(!/@property|@media|@container|if\(|\.gamut-system-/.test(fixed(dual)) &&
  fixed(dual).includes('light-dark(') && fixed(dual).includes('.gamut-card'), 'static dual system without runtime dispatch');
check(fixed(defaults).length<.6*system.length && !/@media|@container|if\(|\.gamut-system-/.test(fixed(defaults)),
  'fixed system '+system.length+' to '+fixed(defaults).length+' bytes');
for(const key of ['contrast','all']){
  const out=fixed(dual,read(key));
  check(out.includes('.gamut-palette-solve') && out.includes('@property --gamut--t1{') && out.includes('light-dark('),
    'keep shared system registers in '+key);
}

async function checkSystem(page,engine) {
  const props=[...system.matchAll(/(--gamut-sys-[\w-]+):/g)].map(m=>m[1]);
  const names=[...new Set(props)];
  const brand='#2563eb';
  const rows=[];
  for(const harmony of ['complementary','analogous','triadic','split'])
    for(const target of ['srgb','display-p3','rec2020'])
      for(const contrast of ['normal','high']){
        const p={target,harmony,contrast};
        rows.push({...p,css:['light','dark','light-dark'].map(scheme=>fixed({...p,scheme})),
          literal:[brand,'#c73b29','color(display-p3 .7 .1 .82)','gray'].map(color=>fixed({...p,scheme:'light-dark',brand:color}))});
      }
  let worst=0, count=0, first;
  for(const {target,harmony,contrast,css,literal} of rows){
    const classes=['gamut-system','gamut-system-'+(target==='display-p3'?'p3':target)].join(' ');
    const outputs=[];
    for(const [i,sheet] of [system,...css,...literal].entries()){
      await page.setContent('<style>'+sheet+'</style><main><div class="'+classes+'">'+
        names.map(p=>'<i style="background-color:var('+p+')"></i>').join('')+'</div></main>');
      outputs.push(await page.evaluate(({brand,harmony,contrast,i})=>{
        const root=document.querySelector('main'),el=root.firstElementChild;
        const results=[];
        const palette=[brand,'#c73b29','color(display-p3 .7 .1 .82)','gray'];
        for(const color of i>=4?[palette[i-4]]:palette){
          for(const scheme of ['light','dark','light']){
            root.style.cssText='color-scheme:'+scheme+';--gamut-brand:'+color+';--gamut-harmony:'+harmony+
              ';--gamut-contrast:'+contrast+';--gamut-scheme:'+scheme;
            results.push([...el.children].map(c=>getComputedStyle(c).backgroundColor));
          }
        }
        return results;
      },{brand,harmony,contrast,i}));
    }
    for(const [i,refs] of outputs[0].entries()) for(const mode of [i%3===1?2:1,3,4+Math.floor(i/3)])
      for(const [j,s] of refs.entries()){
        const test=outputs[mode][mode>=4?i%3:i][j];
        const rgb=v=>{const c=new Color(v).to('srgb-linear');return [...c.coords,c.alpha]};
        const ref=rgb(s);
        const diff=Math.max(...rgb(test).map((x,k)=>255*Math.abs(x-ref[k])));
        if(diff>worst || !Number.isFinite(diff)) first=[target,harmony,contrast,i,mode,names[j],s,test];
        worst=Math.max(worst,diff);
        count++;
      }
  }
  check(names.length===28 && worst<=.05,engine+' '+count+' system roles and ramp samples peak '+worst+'/255 '+JSON.stringify(first));
}

const comparisons = [];
for (const engine of pick()) {
  const {browser,page} = await open(engine);
  try {
    await checkSystem(page,engine[0]);
    if(process.argv.includes('--system-only'))continue;
    await checkSolvers(page,engine[0]);
    await checkDual(page,engine[0]);
    await checkArcs(page,engine[0]);
    await measureChains(page,engine[0]);
    if (process.argv.includes('--chains-only')) continue;
    await measureProfiles(page,engine[0],check,difference);
    if (process.argv.includes('--controls-only')) continue;
    await measureLights(page, engine[0]);
    for (const {part,css,rows,count} of groups) {
      await page.setContent('<!doctype html><style>'+css+'</style><main><i></i><i></i></main>');
      const results = await page.evaluate(({rows,colors})=>{
        const parent = document.querySelector('main'), [a,b] = parent.children;
        const values = [];
        for (const [live,fixed,style] of rows) {
          a.className=live; b.className=fixed;
          a.style.cssText=b.style.cssText=style;
          for (const [i,input] of colors.entries()) {
            parent.style.cssText='--in:'+input+';--level:'+(i%5)/4+';--amount:'+(i%3?25:68)+'%;--weight:color(srgb-linear .2 .5 .3)';
            values.push([getComputedStyle(a).backgroundColor,getComputedStyle(b).backgroundColor]);
          }
        }
        return values;
      },{rows,colors:inputs.slice(0,count)});
      const diffs=results.map(v=>difference(...v)), worst=Math.max(...diffs), index=diffs.indexOf(worst);
      const distinct=new Set(results.map(v=>v[0])).size;
      comparisons.push([worst<=.12 && distinct>1,engine[0]+' '+part+' '+diffs.length+' comparisons, '+distinct+
        ' results, max '+worst.toFixed(6)+'/255'+(worst>.12?' '+JSON.stringify([rows[Math.floor(index/count)],
          inputs[index%count],...results[index]])+' misses '+diffs.filter(d=>d>.12).length:'')]);
    }
  } finally { await browser.close(); }
}
for (const result of comparisons) check(...result);
if (failed) process.exitCode=1;
