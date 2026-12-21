// Fixtures shared by the correctness check and the paired instruction census.
// node test/ref/bound-cases.mjs > /tmp/gamutant-bound.json
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compileSheet } from '../../dist/compiler/sheet.mjs';
import { PRESS_PROFILES, evalPressCmykJs } from '../../src/modules/soft-proof-eval.mjs';

const bundleCss=readFileSync(new URL('../../dist/all.css',import.meta.url),'utf8');
const styles=new Map();
function trimmed(part,html,opts) {
  const key=JSON.stringify([html,opts]);
  if (!styles.has(key)) styles.set(key,compileSheet('',{html,bundleCss,specialize:opts && {[part]:opts}}).css);
  return styles.get(key);
}
const rows = [];
let seed=99;
const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
const rgb=()=> 'rgb('+[0,1,2].map(()=>Math.floor(256*rnd())).join(' ')+')';
const colors=Array.from({length:256},()=>[rgb(),rgb()]);
const input=(a,b)=>'--gamut-in:'+a+';--gamut-bg:'+b+';--gamut-fg:'+a+';--gamut-peer:'+a+';--gamut-c1:'+a+';--gamut-c2:'+b;
const palette=Array.from({length:6},(_,i)=>'out-'+(i+1));
function add(part,opts,controls,props,inputs,settings={}) {
  const hostCls = settings.hdr ? 'gamut-'+part+' gamut-color-extract-hdr' : 'gamut-'+part;
  const childCls = settings.child ? 'gamut-color-extract-read '+(settings.hdr?'gamut-color-extract-hdr ':'')+settings.child : '';
  const html='<main><i class="'+hostCls+'">'+(childCls?'<b class="'+childCls+'"></b>':'')+'</i></main>';
  const sheets=[trimmed(part,html),trimmed(part,html,opts)];
  const outputs=props.map(p=>'--gamut-'+p);
  const sinks=outputs.map((p,i)=>'--result'+i);
  const reader=settings.child?'b':'i';
  const read=settings.child?sinks.map(p=>'@property '+p+'{syntax:"<number>";inherits:false;initial-value:-999}').join('')+
    reader+'{'+outputs.map((p,i)=>sinks[i]+':var('+p+')').join(';')+'}':'';
  rows.push({part,html,controls,inputs,sheets,props:settings.child?sinks:outputs,reader,read,...settings});
}
for (const p of ['apca-text','wcag-cvd','brand-repair','theme-solve','palette-solve']) {
  const props=p==='theme-solve'?['bg-out','fg-out']:p==='brand-repair'?['out']:p==='palette-solve'?palette:['text'];
  add(p,{severity:0},'--gamut-severity:0',props,colors.map(([a,b])=>input(a,b)));
}
for(const space of ['srgb','srgb-linear','xyz-d65','oklab','oklch']) {
  const props=space==='xyz-d65'?[...'xyz']:[...(space==='oklab'?'lab':space==='oklch'?'lch':'rgb')].map(k=>space+'-'+k);
  for(const bytes of [true,false]) add('color-extract',{space,alpha:false,hdr:false,bytes},'',props,
    colors.slice(0,128).map(([a],i)=>'--gamut-in:'+(!bytes && i%2?'color(srgb '+[rnd(),rnd(),rnd()].join(' ')+')':a)),
    {name:space+(bytes?'-byte':'-float'),child:'gamut-extract-'+space,hdr:!bytes});
}
for (const p of ['zcam','cam16-vc','hct-vc']) {
  const la=p==='zcam'?100:p==='cam16-vc'?31.831:11.726;
  for (const [white,surround,v] of [['d65','average',1],['d50','dim',.9],['a','dark',.8]]) {
    add(p,{surround,la,white},'--gamut-white:'+white+';--gamut-hdr-la:'+la+';--gamut-surround:'+v,
      ['out'],colors.slice(0,128).map(([a],i)=>'--gamut-in:'+a+';--gamut-zcam-dj:'+(i%20)+';--gamut-hct-h:'+i*3+';--gamut-hct-c:24;--gamut-hct-t:'+(i%97+2)),
      {name:p+'-'+white,appearance:true});
  }
}
for(const target of ['srgb','display-p3','a98-rgb','prophoto-rgb','rec2020']) {
  add('fit-screen',{target,method:'css',fastInside:true},'--gamut-target:'+target,['out'],
    ['#6587a1','oklch(.7 .35 150)','oklch(.61 .21 none / .65)','transparent',...colors.slice(0,124).map(([a])=>a)].map(s=>'--gamut-in:'+s),
    {name:'fit-'+target,appearance:true});
}
for(const [press,model] of Object.entries(PRESS_PROFILES)) {
  const batches=new Map();
  for (let i=0;i<600;i++) {
    const gcr=[0,.5,1][i%3], tac=i<400?model.tac:2.2;
    let lin;
    if (i<400) {
      let q;
      do { q=[rnd(),rnd(),rnd(),.92*rnd()]; } while(q.reduce((a,b)=>a+b)>model.tac-.02);
      lin=evalPressCmykJs(...q,{press}).lin;
    } else lin=i%2?[rnd(),0,rnd()]:[0,.03*rnd(),.01*rnd()];
    const key=[gcr,tac].join(',');
    if (!batches.has(key)) batches.set(key,[]);
    batches.get(key).push('--gamut-in:color(srgb-linear '+lin.join(' ')+')');
  }
  for(const [key,inputs] of batches) {
    const [gcr,tac]=key.split(',').map(Number);
    add('soft-proof',{press,tac,gcr,bpc:0,paperSim:0},'--gamut-press:'+press+';--gamut-gcr:'+gcr+';--gamut-tac:'+tac,
      ['out','cmyk-cmy','cmyk-k'],inputs,{name:press+'-'+gcr+'-'+tac,tac});
  }
}

// The source with static folding disabled gives the unspecialized call.
// Compare both outputs after input changes, including two different
// white points, a second press and a dynamic severity next to a fixed one.
const fixedCalls=[
  '--gamut-apca-text(var(--in),#384,60,0)',
  '--gamut-wcag-cvd(var(--in),#384,4.5,0)',
  '--gamut-brand-repair(var(--in),#fff,#877,60,.06,0)',
  '--gamut-zcam(var(--in),8,0,0,.9,55,d50)',
  '--gamut-cam16-vc(var(--in),.8,30,a,1,55,d50)',
  '--gamut-hct-vc(var(--h),20,45,.9,40,d50)',
  '--gamut-fit-screen(var(--in),display-p3,css)',
  '--gamut-soft-proof(var(--in),.3,2.2,0,0,newsprint)',
  '--gamut-soft-proof(var(--in),.45,2.6,1,1,uncoated)',
  '--gamut-cmyk-from(var(--in),.5,3,0,fogra39)',
];
for(const expr of fixedCalls) {
  const code='.chip{background-color:'+expr+'}';
  const built=compileSheet(code), base=compileSheet(code,{staticFold:false});
  if (built.syntax.refused.length || base.syntax.refused.length || base.css===built.css)
    throw Error('Missing specialization for '+expr);
  rows.push({part:'calls',name:expr,sheets:[base.css,built.css],html:'<main><i class="chip"></i></main>',
    controls:'',props:['background-color'],reader:'i',read:'',appearance:true,
    inputs:colors.slice(0,128).map(([a],i)=>'--in:'+a+';--h:'+3*i)});
}
for(const p of ['apca-text','wcag-cvd'])for(const target of ['display-p3','rec2020']) {
  add(p,{severity:0},'--gamut-severity:0;--gamut-target:'+target,['text'],colors.map(([a,b])=>input(a,b)),
    {name:p+'-'+target,wide:true});
}
for(const method of ['ray-trace','adaptive','edge-seeker']) {
  const o={target:'display-p3',method,fastInside:true};
  const p='fit-screen', html='<main><i class="gamut-fit-screen"></i></main>';
  const base=compileSheet('i{--output:--gamut-fit-screen(var(--gamut-in),display-p3,'+method+')}');
  rows.push({part:'methods',name:method,controls:'',html,props:['background-color'],reader:'i',read:'',appearance:true,
    sheets:[base.css+'i{background-color:var(--output)}',trimmed(p,html,o)+'i{background-color:var(--gamut-out)}'],
    inputs:colors.slice(0,32).map(([a],i)=>'--gamut-in:'+(i%2?a:'oklch(.7 .35 '+i*10+')'))});
}

export const boundCases=rows;
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const fixtures={};
  for(const r of rows) {
    if (r.part==="calls" || r.part==="methods" || r.wide) continue;
    if (r.tac && (r.name!==r.name.split('-')[0]+'-0.5-'+PRESS_PROFILES[r.name.split('-')[0]].tac)) continue;
    if (r.appearance && !['fit-srgb','fit-display-p3'].includes(r.name) && !r.name.endsWith('-d65')) continue;
    for (const i of [0,1]) for(const idx of r.part==='fit-screen'?[0,1]:[0]) {
      const name=(r.name??r.part)+(idx?'-outside':'')+(i?'-fixed':'-linked');
      fixtures[name]={css:r.sheets[i]+r.read+'main{'+r.controls+'}i{'+r.inputs[idx]+'}',
        html:r.html,sel:r.reader,props:r.props,phases:['style']};
    }
  }
  console.log(JSON.stringify({fixtures}));
}
