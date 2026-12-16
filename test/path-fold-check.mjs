// The published compiler, including its lazy modules. Check the whole chain
// against literal folding at settings the compiler never saw.
import { createRequire } from 'node:module';
import { brotliCompressSync } from 'node:zlib';
import { pick, open } from './engines.mjs';
const { compileSheet, compileSyntax, gamutantVite, gamutantPostcss } =
  await import(new URL('../dist/compiler/index.mjs', import.meta.url));
const req = createRequire(import.meta.url);
const C = req('colorjs.io'), Color = C.default ?? C;
const postcss = req('postcss');
const opts = { paths: { '--t': [0, 1], '--s': [.15, .85] } };
const input = 'color(display-p3-linear 1 var(--t) 0)';
const cam = '--gamut-cam16-fit(' + input + ')';
const chain = '--gamut-soft-proof(' + cam + ')';
const paint = expr => '.chip{background:' + expr + '}';
const ok = '--gamut-okhsl(260, var(--s), 0.6)';
const spectral = '--gamut-spectral-31(' + input + ')';
const br = s => brotliCompressSync(s).length;
let failed = false;
function check(pass, title) {
  if (!pass) failed = true;
  console.log((pass ? 'PASS ' : 'FAIL ') + title);
}
const gradient = start => 'linear-gradient(to right, --gamut-fit-gradient(' + start + ', blue, longer, srgb))';
const pair = '.one{background:' + gradient('red') + '}.two{background-image:' + gradient('red') + '}';
const literals = compileSheet(pair, opts).css;
const reused = compileSheet(pair + paint(chain), opts);
check(reused.syntax.folded === 2 && reused.syntax.paths.some(p => p.reason === 'compiled') &&
  reused.css.replace(/\s/g, '').startsWith(literals.replace(/\s/g, '')) && (literals.match(/color\(srgb /g) ?? []).length === 18 && !reused.css.includes('--gamut-') &&
  literals === compileSheet(pair).css && !literals.includes('@property'),
  'two nine-stop lists survive path compilation without live gradient registers');
const dynamic = compileSheet('.ramp{background:' + gradient('var(--start)') + '}', opts);
check(!dynamic.syntax.folded && !dynamic.syntax.refused.length && dynamic.css.includes('var(--start)'),
  'a variable endpoint stays live');
const live = compileSheet(paint(chain));
const folded = compileSheet(paint(chain), opts);
const [info] = folded.syntax.paths;
check(info?.reason === 'compiled' && info.calls.length === 2 && info.samples >= 257 &&
  info.maxError255 <= .1 && folded.syntax.calls === 2 && !folded.syntax.folded &&
  folded.css.length <= 2000 && br(folded.css) <= 700 && br(folded.css) * 5 < br(live.css) &&
  !folded.css.includes('--gamut-') && !live.css.includes('@keyframes'),
  'CAM16 and soft proof as one result, ' + br(live.css) + ' to ' + br(folded.css) + ' B br11');

const three={paths:{'--t':[-3,3],'--s':[-2,2],'--h':[-4,4]}};
const declined = [];
for (const [css, options = opts] of [
  [paint('--gamut-palette-step(#edcf17,.5,none,var(--t))'),{paths:{'--t':[98,100]}}], [paint(cam), { paths: {} }], [paint(cam), { ...opts, staticFold: false }],
  [paint('--gamut-zcam(currentColor,var(--t),var(--s),var(--h))'),three],
  [paint('--gamut-soft-proof(#251428,var(--t),var(--s),var(--h))'),three],
  [paint('--gamut-okhsl(var(--t),var(--s),var(--h))'),{paths:{'--t':[0,360],'--s':[0,1],'--h':[0,1]}}],
  [paint('--gamut-apca-text(--gamut-zcam(#888,var(--t)),#1a73e8,90,0)'),{contrastPaths:true,paths:{'--t':[-30,30]}}],
  [paint('--gamut-apca-text(--gamut-zcam(#888,var(--t)),#1a73e8,45,1)'),{contrastPaths:true,paths:{'--t':[-30,30]}}],
  [paint(cam.replace(' 0)', ' var(--s))'))], [paint(cam.replace('--t', '--unknown'))],
  [paint(cam.replace('--t', '--t, .5'))], [paint(cam.replace('var(--t)', 'calc(1 - var(--t))'))],
  [paint('--gamut-fit-screen(' + input + ')')], [paint('--gamut-alpha(' + input + ', .25)')],
  [paint('--gamut-wcag-cvd(' + input + ', #eb2d2d, 4.5, 1)')],
  [paint('--gamut-cam16-fit(oklch(.68 .34 var(--t)))'), { paths: { '--t': [0, 360] } }],
  [paint('--gamut-soft-proof(currentColor, var(--t))')],
  [paint('--gamut-cam16-fit(color(srgb .3 var(--t) 0 / .5))')],
  [paint(cam) + '.chip{color:red}'], ['.chip{animation:spin 2s;background:' + cam + '}'],
  ['@media (width>0px){' + paint(cam) + '}'], [':root{--gamut-target:display-p3}' + paint(cam)],
  [paint(cam) + '.bad{color:--gamut-fit-screen(red, invalid)}'],
  [paint('--gamut-color-layers(rgb(0 0 255 / 0.5), ' + input + ')')],
]) {
  const before = compileSheet(css, { staticFold: options.staticFold });
  const after = compileSheet(css, options);
  if (before.css !== after.css || JSON.stringify(before.syntax.refused) !== JSON.stringify(after.syntax.refused)) declined.push(css);
}
check(!declined.length, 'live CSS and refusals preserved for unsafe or unprofitable calls ' + declined.join(' '));
const invalid = [null, [], { x: [1, 2] }, { '--t': [0, Infinity] }, { '--t': [1, 1] }, { '--t': [1, 0] }];
check(invalid.every(paths => {
  try { compileSheet(paint(cam), { paths }); } catch (e) { return e instanceof TypeError && /path/.test(e.message); }
  return false;
}), 'invalid ranges rejected');

const demo = paint(ok);
const syntax = compileSyntax(demo, { ...opts, staticFold: true });
const vite = gamutantVite(opts);
const js = await vite.transform(demo, 'ramp.css');
const plugin = await postcss([gamutantPostcss(opts)]).process(demo, { from: 'ramp.css' });
check(syntax.css.includes('@keyframes') && js?.code === syntax.css && plugin.css === syntax.css &&
  vite.stats.paths[0]?.reason === 'compiled' && plugin.messages.some(m => m.paths?.[0]?.reason === 'compiled'),
  'Vite and PostCSS use the same curves as compileSyntax and report the choice');
vite.buildStart();
check(!vite.stats.paths.length, 'Vite drops previous build reports');
const liveRule = '.live{color:--gamut-alpha(red,var(--a))}';
const original = '.many{background:' + chain + ';color:' + ok + ';border-color:' + ok + '}' +
  '.other{color:' + ok + '}.signed{color:' + spectral + '}' + liveRule;
const result = compileSheet(original, opts);
const count = s => (s.match(/@keyframes/g) ?? []).length;
const n = count(folded.css) + count(syntax.css) + count(compileSheet(paint(spectral), opts).css);
check(result.syntax.paths.filter(p => p.reason === 'compiled').length === 5 &&
  count(result.css) === n && n === 9 && result.css.includes('var(--a)') &&
  result.css.length - compileSheet(liveRule).css.length < 6000,
  'two controls in one rule, three uses of a single table, a signed path and a live call');
const conflict = folded.css.match(/@keyframes (\w+)/)?.[1];
const used = paint(chain) + '@keyframes ' + conflict + '{to{color:red}}';
check(compileSheet(used, opts).css === compileSheet(used).css, 'existing animation names are reserved');

function rgb(value) {
  const c = new Color(value).to('srgb');
  if (c.alpha !== 1 || c.coords.some(x => !Number.isFinite(x))) throw Error('invalid path color ' + value);
  return c.coords;
}
const xs = [0, 1, .35, .77, ...Array.from({ length: 127 }, (_, i) => (i + .13) / 127)];
const grid = xs.map((t, i) => [t, .15 + .7 * xs[(i * 13) % xs.length]]);
const refs = grid.map(([t, s]) => {
  const literal = '.chip{background:' + chain + ';color:' + ok + ';outline-color:' + spectral + '}';
  const r = compileSheet(literal.replaceAll('var(--t)', String(t)).replaceAll('var(--s)', String(s)));
  if (r.syntax.folded !== 4) throw Error('incomplete literal reference');
  const values = postcss.parse(r.css).first.nodes.map(n => rgb(n.value));
  return [values[0], values[1], values[1], values[1], values[2]];
});
// Independent interior settings. Exercise the published entry and compare
// against a fresh literal fold instead of reusing the fitted samples.
import { programs } from './ref/bound-paths.mjs';
import { SIZE_LIMITS } from '../src/registry.mjs';
const singleControls = Object.entries(programs).map(([key,[name,args,lo,hi]])=>{
  const [maxRaw,maxBr]=SIZE_LIMITS.boundPaths[key];
  const call=x=>paint('--gamut-'+name+'('+args.replace('?',x)+')');
  const sheet=compileSheet(call('var(--t)'),{paths:{'--t':[lo,hi]}});
  const report=sheet.syntax.paths[0];
  check(Buffer.byteLength(sheet.css)<=maxRaw && br(sheet.css)<=maxBr && report?.reason==='compiled' && !/@property|@keyframes|animation:/.test(sheet.css) &&
    report.maxError255<=.065 && !sheet.syntax.refused.length,
    key+' direct path '+sheet.css.length+' B / '+br(sheet.css)+' B br11 '+JSON.stringify(report));
  const values=Array.from({length:258},(_,i)=>i===0 ? lo : i===257 ? hi : lo+(hi-lo)*(i-.629)/256);
  const refs=values.map(x=>{
    const folded=compileSheet(call(String(x)));
    if (folded.syntax.folded!==1) throw Error('Missing literal '+name);
    return new Color(postcss.parse(folded.css).first.first.value);
  });
  return {name:key,css:sheet.css,values,refs};
});
async function checkDirect(page,engine) {
  for(const {name,css,values,refs} of singleControls) {
    await page.setContent('<style>'+css+'</style><i class="chip"></i>');
    const actual=await page.evaluate(xs=>{
      const el=document.querySelector('i');
      return xs.map(x=>{
        document.body.style.setProperty('--t',x);
        return getComputedStyle(el).backgroundColor;
      });
    },values);
    const errors=actual.map((s,i)=>{
      const color=new Color(s), ref=refs[i];
      return color.alpha===1 ? Math.max(...color.to(ref.space).coords.map((v,j)=>255*Math.abs(v-ref.coords[j]))) : Infinity;
    });
    check(errors.every(e=>e<=.065),engine+' '+name+' '+errors.length+' direct samples, peak '+Math.max(...errors)+'/255');
  }
}


// Pairs exercise independent, inherited changes in both directions.
// The check values never coincide with the interpolation lattice.
import { readFileSync } from 'node:fs';
import { solveSoftProofJs } from '../src/modules/soft-proof-eval.mjs';
const pairGrid = (a,b) => {
  const at=([lo,hi],t)=>lo+(hi-lo)*t;
  return [[0,0],[1,0],[0,1],[1,1],...Array.from({length:256},(_,i)=>
    [((i%16)+.317)/16,((i>>4)+.741)/16])].map(([u,v])=>[at(a,u),at(b,v)]);
};
import { smoothPaths } from './ref/smooth-paths.mjs';

const smooth = smoothPaths.flatMap(([name,raw,a,b])=>[1,2].map(dim=>{
  const call=(x,y)=>paint('--gamut-'+name+'('+raw.replace('?',x).replace('!',y)+')');
  const mid=(a[0]+a[1])/2;
  const src=call(dim===1 ? mid : 'var(--u)','var(--v)');
  const sheet=compileSheet(src,{paths:{'--u':a,'--v':b}});
  const [report]=sheet.syntax.paths;
  check(report?.reason==='compiled' && !/@property|@keyframes|animation:/.test(sheet.css),
    raw+' '+dim+'D '+sheet.css.length+' B / '+br(sheet.css)+' B br11 '+JSON.stringify(report));
  const points=dim===2 ? pairGrid(a,b) : [0,1,...Array.from({length:256},(_,i)=>(i+.723)/256)]
    .map(t=>[mid,b[0]+(b[1]-b[0])*t]);
  const refs=points.map(([x,y])=>{
    const literal=compileSheet(call(x,y));
    if(literal.syntax.folded!==1) throw Error('Missing literal '+name);
    const c=new Color(postcss.parse(literal.css).first.first.value);
    return [c.space.id,c.coords];
  });
  return {limit:.10,name:name+' '+dim+'D '+raw.split(',')[0],points,refs,css:sheet.css};
}));
const paired = [
  ['zcam','#a65153',[-5,5],[-4,4]],
  ['soft-proof','#251428',[.35,.58],[2.25,2.55]],
  ['okhsl','205',[.4,.65],[.48,.62]],
].map(([name,input,a,b])=>{
  const call=(x,y)=>paint('--gamut-'+name+'('+input+','+x+','+y+')');
  const sheet=compileSheet(call('var(--u)','var(--v)'),{paths:{'--u':a,'--v':b}});
  const [report]=sheet.syntax.paths;
  check(report?.inputs?.join(',')==='--u,--v' && report.reason==='compiled' &&
    !/@property|@keyframes|animation:/.test(sheet.css) && br(sheet.css)<=1500 && report.maxError255<=.12,
    name+' surface '+sheet.css.length+' B / '+br(sheet.css)+' B br11 '+JSON.stringify(report));
  const points=pairGrid(a,b);
  const refs=points.map(([x,y])=>{
    const literal=compileSheet(call(x,y));
    if(literal.syntax.folded!==1) throw Error('Missing literal '+name);
    const c=new Color(postcss.parse(literal.css).first.first.value);
    return [c.space.id,c.coords];
  });
  return {name,points,refs,css:sheet.css};
});
const pairOpts={paths:{'--u':[.35,.58],'--v':[2.25,2.55],'--w':[0,1]}};
for (const expr of ['--gamut-cmyk-from(#251428,var(--u),var(--v))',
  '--gamut-soft-proof(#251428,var(--u),var(--v),var(--w))',
  '--gamut-okhsl(200,var(--u,1),var(--v))',
  '--gamut-apca-text(--gamut-okhsl(200,var(--u),var(--v)),#fff,60,0)',
  '--gamut-soft-proof(#11223380,var(--u),var(--v))']) {
  check(compileSheet(paint(expr),pairOpts).css===compileSheet(paint(expr)).css,'decline '+expr);
}
const bindInk=(input,paths,full=false)=>{
  const bundleCss=readFileSync(new URL(full?'../dist/all.css':'../dist/parts/soft-proof.css',import.meta.url),'utf8');
  const specialize={'soft-proof':{input,press:'fogra39',bpc:0,paperSim:0,gcr:'var(--u)',tac:'var(--v)'}};
  return compileSheet('.gamut-soft-proof{background:var(--gamut-out);color:var(--gamut-cmyk-cmy);outline-color:var(--gamut-cmyk-k)}',
    {paths,specialize,bundleCss}).css;
};
for (const [input,ranges] of [['#874642',{'--u':[0,1]}],['#874642',{'--u':[0,2],'--v':[2,3]}],
    ['var(--seed)',pairOpts.paths]]) {
  let rejected=false;
  try { bindInk(input,ranges); } catch (e) { rejected=/declared|specialization/.test(e.message); }
  check(rejected,'require two declared ink intervals and a literal swatch');
}
const paper={'--u':[.35,.52],'--v':[2.55,2.8]};
const multi=bindInk('#874642',paper);
const assembled=bindInk('#874642',paper,true);
const liveInk=bindInk('#251428',pairOpts.paths);
const registrations=s=>(s.match(/@property /g)??[]).length;
check(registrations(multi)<=4 && registrations(liveInk)>10 && br(multi)<br(liveInk) &&
  !multi.includes('var(--gamut-in,') && liveInk.includes('#251428') && liveInk.includes('var(--v)'),
  'press surfaces '+registrations(multi)+' registrations, '+multi.length+' B / '+br(multi)+' B br11, sharp interval keeps live solver');
const target=new Color('#874642').to('srgb-linear').coords;
import { toSrgb, eotf, min4Apca } from './ref/apca-projection.mjs';

const contrastSource=(name,goal,sev=0,seed='#1a73e8',h=250)=>paint('--gamut-'+name+'(oklch(var(--t) .12 '+h+'),'+seed+','+goal+','+sev+')');
const optContrast={paths:{'--t':[0,1]},contrastPaths:true};
for(const source of [
  contrastSource('apca-text',75),contrastSource('wcag-cvd',4.5,.4),
  contrastSource('wcag-cvd',4.5,0,'var(--brand)'),contrastSource('wcag-cvd',7),
  contrastSource('apca-text',45,0,'#1234'),contrastSource('wcag-cvd',4.5,0,'#eee','var(--h)'),
]) check(compileSheet(source,optContrast).css===compileSheet(source).css,'preserve contrast refusal '+source);
const splits=[['apca-text',45],['wcag-cvd',4.5]].map(([name,goal])=>{
  const source=contrastSource(name,goal), live=compileSheet(source);
  const {css,syntax}=compileSheet(source,optContrast);
  const {flip,contrast}=syntax.paths[0];
  check(compileSheet(source,{paths:optContrast.paths}).css===live.css &&
    contrast===goal && flip>0 && flip<1 && !/@property|animation/.test(css) && css.length<live.css.length,
    name+' opt-in '+css.length+' B, flip '+flip);
  return {name,goal,css,flip};
});

// Check held-out locations and box vertices against literal evaluation,
// independently of the grids used by the compiler.
const pipelines=[["zfit","--gamut-fit-screen(--gamut-zcam(#a65153,var(--u),var(--v)),display-p3)",[-4,4],[-3,3]],
  ["press","--gamut-fit-screen(--gamut-soft-proof(#251428,var(--u),var(--v)),display-p3)",[0.38,0.48],[2.32,2.47]],
  ["spectrum","--gamut-cam16-fit(--gamut-zcam(--gamut-spectral-31(#805bab,fl11),var(--u),var(--v)))",[-3,3],[-2,2]],
  ["spectrum1","--gamut-cam16-fit(--gamut-zcam(--gamut-spectral-31(#805bab,fl11),var(--u)))",[-5,5]],
  ["zcam","--gamut-zcam(#a65153,var(--u),var(--v),var(--w))",[-3,3],[-2,2],[-4,4]],
  ["press3","--gamut-soft-proof(#251428,var(--u),var(--v),0,var(--w))",[0.39,0.47],[2.35,2.45],[0.1,0.3]],
  ["hsl","--gamut-okhsl(var(--u),var(--v),var(--w))",[201,209],[0.45,0.55],[0.51,0.59]],
  ["contrast","--gamut-apca-text(--gamut-zcam(#888,var(--u)),#1a73e8,45,0)",[-30,30]],
  ["tac","--gamut-soft-proof(#251428,.45,var(--u))",[2.2,3]],
  ["paint","--gamut-color-mix(paint,#002185,var(--u),#fcd200,50)",[50,95]]].map(([name,call,...axes])=>{
  const vars=axes.map((_,k)=>'--'+'uvw'[k]);
  const paths=Object.fromEntries(vars.map((x,k)=>[x,axes[k]]));
  const {css,syntax}=compileSheet(paint(call),{paths,contrastPaths:true,branchPaths:true});
  const report=syntax.paths[0];
  const contrast=name==='contrast', branch=['tac','paint'].includes(name);
  check(!syntax.refused.length && report?.reason==='compiled' && !/@property|animation/.test(css) &&
    (branch ? report.segments>=8 && css.includes('@supports') && css.split('@supports')[0].includes('max(0,r - ') : br(css)<=2000),
    name+' '+br(css)+' B br11 '+JSON.stringify(report));
  const cnt=axes.length===2?256:512;
  let state=348745;
  const points=contrast ? [...Array.from({length:447},(_,i)=>[-30+60*i/446]),
    ...Array.from({length:65},(_,i)=>[report.flip+(i-32)*.0001/32])] :
    Array.from({length:cnt+2**axes.length},(_,i)=>axes.map(([lo,hi],k)=>{
      const u=i<cnt ? ((state=Math.imul(state,1664525)+1013904223>>>0)/2**32) : ((i-cnt)>>k)&1;
      return lo+(hi-lo)*u;
    }));
  const refs=points.map(cols=>{
    const src=contrast?'--gamut-zcam(#888,var(--u))':call;
    const literal=compileSheet(paint(vars.reduce((s,x,k)=>s.replace('var('+x+')',String(cols[k])),src)));
    if(literal.syntax.refused.length || !literal.syntax.folded || literal.syntax.folded!==literal.syntax.calls)
      throw Error('Expected literal '+src);
    const v=postcss.parse(literal.css).first.first.value;
    return contrast?toSrgb(v):new Color(v).to('srgb-linear').coords;
  });
  return {name,css,points,refs,vars,contrast};
});
const gradients=[
  ['light','oklch(var(--l) .35 150)','#002185',.6,.68],
  ['interior','oklch(var(--l) .04 150)','oklch(.58 .06 230)',.54,.61],
  ['wide','oklch(.63 .35 var(--l))','oklch(.42 .18 var(--h))',149.5,150.5,229.5,230.5],
];
const gradientSource=(a,b)=>'.chip{background-image:linear-gradient(in srgb,--gamut-fit-gradient('+a+','+b+',shorter,srgb))}';
const stopCases=gradients.map(([key,a,b,x,y,u=0,v=0])=>{
  const source=gradientSource(a,b);
  const paths={'--l':[x,y],...(u?{'--h':[u,v]}:{})};
  const live=compileSheet(source).css;
  const {css,syntax}=compileSheet(source,{paths});
  check(!/@property|animation|--gamut-/.test(css) && syntax.paths[0]?.reason==='compiled' && br(css)<br(live),
    key+' stop list '+live.length+' to '+css.length+' B '+br(css)+' B br11 '+JSON.stringify(syntax.paths));
  let seed=1337133;
  const rng=()=>((seed=seed*16807%2147483647)/2147483647);
  const points=Array.from({length:128},()=>[x+(y-x)*rng(),u+(v-u)*rng()]);
  return {key,live,css,points};
});
const dynamicSource=gradientSource('oklch(var(--l) .35 150)','#002185');
for(const css of [dynamicSource,dynamicSource.replace('srgb))','screen))'),dynamicSource.replace('#002185','currentcolor'),
  dynamicSource.replace('#002185','var(--open)'),dynamicSource.replace('150)','150/.2)'),dynamicSource.replace('--l)','--l)px)'),
  dynamicSource+'.chip{width:3px}',dynamicSource+'i{transition:color 1s}']){
  check(compileSheet(css,{paths:{'--l':[0,1]}}).css===compileSheet(css).css,'preserve gradient '+css);
}
async function checkStops(page,engine) {
  for(const {key,live,css,points} of stopCases){
    await page.setContent('<style>'+live+css.replaceAll('.chip','.fit')+'</style><main><i class="chip"></i><i class="fit"></i></main>');
    const peak=await page.evaluate(points=>{
      const parent=document.querySelector('main'),[a,b]=parent.children;
      const values=el=>[...getComputedStyle(el).backgroundImage.matchAll(/color\(srgb ([^)]+)\)/g)]
        .flatMap(m=>m[1].trim().split(/\s+/).map(Number));
      let err=0;
      for(const [x,y] of points){
        parent.style.cssText='--l:'+x+';--h:'+y;
        const left=values(a),right=values(b);
        if(left.length!==27 || right.length!==27)return 255;
        err=Math.max(err,...left.map((v,i)=>255*Math.abs(v-right[i])));
      }
      return err;
    },points);
    check(peak<=.15,engine+' '+key+' 1152 stops peak '+peak+'/255');
  }
}

async function checkPipelines(page,engine) {
  for(const {name,css,points,refs,vars,contrast} of pipelines){
    await page.setContent('<style>'+css+'</style><i class="chip"></i>');
    const values=await page.evaluate(({points,vars})=>{
      const el=document.querySelector('i');
      return points.map(row=>{
        vars.forEach((prop,i)=>el.style.setProperty(prop,row[i]));
        return getComputedStyle(el).backgroundColor;
      });
    },{points,vars});
    if(contrast){
      const floor=Math.min(...values.map((s,i)=>min4Apca(toSrgb(s),refs[i],0)));
      check(floor>=45 && new Set(values).size>300,engine+' ZCAM APCA '+points.length+' floor '+floor);
    } else {
      const peak=Math.max(...values.map((s,i)=>{
        const c=new Color(s).to('srgb-linear');
        return c.alpha===1 ? Math.max(...c.coords.map((v,k)=>255*Math.abs(v-refs[i][k]))) : Infinity;
      }));
      check(peak<=(['paint','tac'].includes(name)?.03:vars.length===3?.15:.1),engine+' '+name+' '+values.length+' peak '+peak+'/255');
    }
  }
}

async function checkContrast(page,engine){
  const y=rgb=>rgb.map(eotf).reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0);
  for(const {name,goal,css,flip} of splits){
    const points=[...Array.from({length:447},(_,i)=>i/446),...Array.from({length:65},(_,i)=>flip+(i-32)*.0001/32)];
    await page.setContent('<style>'+css+'</style><i class="chip"></i>');
    const values=await page.evaluate(points=>{
      const el=document.querySelector('i');
      return points.map(t=>{
        el.style.setProperty('--t',t);
        return getComputedStyle(el).backgroundColor;
      });
    },points);
    const scores=points.map((t,i)=>{
      const a=toSrgb(values[i]),b=toSrgb('oklch('+t+' .12 250)');
      return name==='apca-text'?min4Apca(a,b,0):(Math.max(y(a),y(b))+.05)/(Math.min(y(a),y(b))+.05);
    });
    check(Math.min(...scores)>=goal && new Set(values).size>300,
      engine+' '+name+' '+scores.length+' floor '+Math.min(...scores));
  }
}

async function checkPaired(page,engine) {
  const read=async (css,points)=>{
    await page.setContent('<style>'+css+'</style><i class="chip gamut-soft-proof gamut-soft-proof-alarm gamut-soft-proof-heatmap"></i>');
    return page.evaluate(points=>{
      const el=document.querySelector('i');
      el.style.borderColor='var(--gamut-press-de) var(--gamut-press-oog) var(--gamut-press-heatmap)';
      return points.map(([x,y])=>{
        document.body.style.setProperty('--u',x);
        document.body.style.setProperty('--v',y);
        const s=getComputedStyle(el);
        return [s.backgroundColor,s.color,s.outlineColor,s.borderTopColor,s.borderRightColor,s.borderBottomColor];
      });
    },points);
  };
  function delta(text,space,expected) {
    const c=new Color(text);
    return c.alpha===1 ? 255*Math.max(...c.to(space).coords.map((x,i)=>Math.abs(x-expected[i]))) : Infinity;
  }
  for (const {name,points,refs,css,limit=.15} of [...paired,...smooth]) {
    const actual=await read(css,points);
    const peak=Math.max(...actual.map(([s],i)=>delta(s,...refs[i])));
    check(peak<=limit,engine+' '+name+' '+points.length+' paired inputs peak '+peak+'/255');
  }
  const points=pairGrid(paper['--u'],paper['--v']);
  for(const [source,css] of [['part',multi],['all',assembled]]) {
    const actual=await read(css,points);
    const peak=[0,0,0];
    let valid=true;
    for (const [i,[gcr,tac]] of points.entries()) {
      const {lin,cmyk,sum}=solveSoftProofJs(target,{gcr,tac});
      const want=[lin,cmyk.slice(0,3),[cmyk[3],sum,0]];
      want.forEach((v,j)=>peak[j]=Math.max(peak[j],delta(actual[i][j],'srgb-linear',v)));
      const [black,total]=new Color(actual[i][2]).to('srgb-linear').coords;
      const plates=new Color(actual[i][1]).to('srgb-linear').coords;
      valid &&= total<=tac && Math.abs(black+plates[0]+plates[1]+plates[2]-total)<.15/255 && actual[i].slice(3).every(value=>value!==actual[i][1] && new Color(value).alpha===1);
    }
    check(valid && Math.max(...peak)<=.15,engine+' '+source+' press proof, CMY, K and total ink '+points.length+' peaks '+peak.join('/')+' per 255');
  }
}


// Guarded paths keep controls local, including nested instances of the same rule.
// Compare with the actual endpoint paint, including all nine stops.
const guardedPaths = [
  ['--gamut-okhsl(var(--u),var(--v),var(--w))', { '--u':[201,209], '--v':[.45,.55], '--w':[.51,.59] }],
  ['--gamut-fit-screen(--gamut-zcam(#a65153,var(--u),var(--v)),display-p3)', { '--u':[-4,4], '--v':[-3,3] }],
  ['linear-gradient(in srgb,--gamut-fit-gradient(oklch(var(--u) .35 150),#002185,shorter,srgb))', { '--u':[.6,.68] }],
  ['--gamut-soft-proof(#251428,.45,var(--u))', { '--u':[2.2,3] }],
].map(([expr, paths]) => {
  const src = paint(expr), opts = { paths, guardPaths:true, branchPaths:true };
  const result = compileSheet(src, opts);
  check(result.syntax.paths[0]?.reason === 'compiled' && registrations(result.css) === Object.keys(paths).length,
    'one private numeric input per guarded axis ' + expr);
  return { css:result.css, paths, gradient:expr.startsWith('linear-gradient') };
});

async function checkGuards(page, engine) {
  for (const row of guardedPaths) {
    await page.setContent('<style>' + row.css + '</style><div class="chip"><div class="chip"></div></div>');
    const result = await page.evaluate(({ paths, gradient }) => {
      const [outer, inner] = document.querySelectorAll('.chip');
      const prop = gradient ? 'backgroundImage' : 'backgroundColor';
      const get = el => getComputedStyle(el)[prop];
      const read = t => {
        for (const [key, [lo, hi]] of Object.entries(paths)) {
          outer.style.setProperty(key, typeof t === 'string' ? t : String(lo + t * (hi - lo)));
          inner.style.setProperty(key, String(lo + .4 * (hi - lo)));
        }
        return [get(outer), get(inner)];
      };
      return [0, 1, 'calc(infinity)', 'calc(-infinity)', 'foo', 'calc(NaN)', .5].map(read);
    }, row);
    const [lo, hi, inf, neg, invalid] = result.map(r => r[0]);
    check(lo !== hi && inf === hi && neg === lo && invalid === lo &&
      result.every(([v, child]) => !/nan|infinity|^none$|^rgba\(0, 0, 0, 0\)/i.test(v) && child === result[0][1]),
      engine + ' typed and clamped path, ' + Object.keys(row.paths).length + ' axes ' + JSON.stringify(result.map(r=>r[0].slice(0,36))));
  }
}

for (const engine of pick()) {
  const { browser, page } = await open(engine);
  try {
    await checkGuards(page, engine[0]);
    await checkStops(page,engine[0]);
    await checkPipelines(page,engine[0]);
    await checkContrast(page,engine[0]);
    await checkPaired(page,engine[0]);
    await checkDirect(page,engine[0]);
    await page.setContent('<!doctype html><style>' + result.css +
      '</style><i class="many"></i><i class="other"></i><i class="signed"></i>');
    const changed = await page.evaluate(css => {
      const sheet = document.createElement('style'), ramp = document.createElement('div');
      sheet.textContent = css;
      ramp.className = 'ramp';
      document.body.append(sheet, ramp);
      const images = ['red', 'green', 'red'].map(start => {
        ramp.style.setProperty('--start', start);
        return getComputedStyle(ramp).backgroundImage;
      });
      sheet.remove();
      ramp.remove();
      return images.every(s => s.startsWith('linear-gradient(')) && images[0] !== images[1] && images[0] === images[2];
    }, dynamic.css);
    check(changed, engine[0] + ' gradient responds in both directions');
    const rows = await page.evaluate(grid => {
      const [many, other, signed] = [...document.querySelectorAll('i')].map(n => getComputedStyle(n));
      return grid.map(([t, s]) => {
        document.body.style.setProperty('--t', t);
        document.body.style.setProperty('--s', s);
        return [many.backgroundColor, many.color, many.borderTopColor, other.color, signed.color];
      });
    }, grid);
    const errors = rows.flatMap((row, i) => row.map((value, j) =>
      Math.max(...rgb(value).map((x, k) => 255 * Math.abs(x - refs[i][j][k])))));
    const misses = errors.filter(e => !(e <= .12)).length;
    check(!misses, engine[0] + ' ' + (errors.length - misses) + '/' + errors.length +
      ' inherited changes vs literal folding, worst ' + Math.max(...errors).toFixed(6) + '/255');
  } finally { await browser.close(); }
}
if (failed) process.exitCode = 1;
